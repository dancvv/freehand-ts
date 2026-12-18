import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { cloudEndpoint } from "../cloud-presets.js";
import { expandOutgoingImages, readLocalImageBytes } from "../image-files.js";
import { imageMime } from "../media.js";
import { markCachePoints } from "../calltrace.js";
import type { ToolSpec } from "../prompt.js";
import { proxyFetch } from "../proxy.js";
import {
	deploymentName,
	finiteNumber,
	HTTPStatusError,
	IMAGE_REMOVED_NOTE,
	isValidAnthropicImageSource,
	iterModelSse,
	parseDataUrl,
	parseRetryAfter,
	responseErrorBody,
	sessionUuid,
	StreamFailure,
	StreamInterrupted,
	withDefaultUserAgent,
	type CacheKeepaliveSendOptions,
	type DigestResult,
	type ModelProvider,
	type ProviderSendContext,
} from "./base.js";
import {
	isJsonObject,
	type AgentConfig,
	type CacheKeepaliveWire,
	type JsonObject,
	type JsonValue,
	type NormalizedModelResponse,
	type ParsedToolCall,
	type UsageDetails,
	type UserInputPart,
} from "../types.js";

const MAX_TOKENS_MODERN = 128_000;
const MAX_TOKENS_LEGACY = 64_000;
const CACHE_BREAKPOINTS = 4;
const EPHEMERAL_CACHE = { type: "ephemeral" };

const SYSTEM_MESSAGE_PREFIXES = [
	"claude-opus-5-5",
	"claude-opus-5",
	"claude-opus-4-8",
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
	"claude-fable-5-2",
	"claude-fable-5-1",
	"claude-fable-5",
	"claude-mythos",
];

const NO_ADAPTIVE_THINKING_PREFIXES = [
	"claude-haiku-4-5",
	"claude-sonnet-4-5",
	"claude-opus-4-5",
	"claude-opus-4-1",
	"claude-opus-4-0",
	"claude-sonnet-4-0",
	"claude-3",
];

function claudeModelName(model: string): string {
	const idx = model.toLowerCase().indexOf("claude-");
	return idx >= 0 ? model.slice(idx).toLowerCase() : model.toLowerCase();
}

function takesMidConversationSystem(model: string): boolean {
	const name = claudeModelName(model);
	return (
		SYSTEM_MESSAGE_PREFIXES.some((p) => name.startsWith(p)) ||
		/^claude-(?:opus|sonnet|haiku|fable)-(?:[6-9]|\d{2,})/.test(name)
	);
}

function rejectsTopLevelCacheControl(error: HTTPStatusError): boolean {
	if (error.status !== 400 && error.status !== 422) return false;
	const body = error.body;
	return /(?:^|[\s"'])cache_control\s*:\s*(?:extra inputs? (?:are|is) not permitted|not supported)/i.test(body) ||
		/\b(?:unknown|unrecognized|unsupported|unexpected) (?:parameter|field|argument)\s*:?\s*["'`]*cache_control\b/i.test(body) ||
		(/"loc"\s*:\s*\[\s*"body"\s*,\s*"cache_control"\s*\]/.test(body) && /\bextra_forbidden\b/.test(body));
}

function isDirectAnthropicHost(apiBase: string): boolean {
	try {
		return new URL(apiBase).hostname.toLowerCase() === "api.anthropic.com";
	} catch {
		return false;
	}
}

function materializeBlock(block: JsonValue, ctx: ProviderSendContext): JsonValue {
	if (!isJsonObject(block)) return block;
	if (block["type"] === "tool_result" && Array.isArray(block["content"])) {
		return { ...block, content: block["content"].map(b => materializeBlock(b, ctx)) };
	}
	if (block["type"] !== "image") return block;
	if (isValidAnthropicImageSource(block["source"])) return block;
	const cache = block["cache_control"] !== undefined ? { cache_control: block["cache_control"] } : {};
	const missing = (reason: string): JsonObject => ({ type: "text", text: "[harness] image not sent: " + reason, ...cache });
	const raw = block["path"];
	if (typeof raw !== "string" || !raw) return missing("missing or invalid source and no local image path.");
	try {
		const data = readLocalImageBytes(raw, ctx.cfg.workdir || "/app", {
			sessionDir: ctx.sessionDir ?? null,
			maxBytes: ctx.cfg.image_max_bytes,
			...(ctx.allowLocalImage ? { allowLocalImage: ctx.allowLocalImage } : {}),
		});
		const mime = imageMime(data);
		return { type: "image", source: { type: "base64", media_type: mime, data: data.toString("base64") }, ...cache };
	} catch (error) {
		return missing(error instanceof Error ? error.message : String(error));
	}
}

function clearBlockCache(block: JsonValue): JsonValue {
	if (!isJsonObject(block)) return block;
	const { cache_control: _cache, ...clean } = block;
	if (block["type"] === "tool_result" && Array.isArray(block["content"])) {
		return { ...clean, content: block["content"].map(clearBlockCache) };
	}
	return "cache_control" in block ? clean : block;
}

function toolResultBlocks(message: JsonObject): readonly JsonValue[] | undefined {
	const blocks = message["content"];
	if (message["role"] !== "user" || !Array.isArray(blocks) || !blocks.length) return undefined;
	return blocks.every(block => isJsonObject(block) && block["type"] === "tool_result") ? blocks : undefined;
}

function sendableMessages(items: readonly JsonObject[]): JsonObject[] {
	const isBlockValid = (b: JsonValue): boolean => {
		if (!isJsonObject(b)) return true;
		const kind = b["type"];
		if (kind === "thinking") return Boolean(b["signature"]);
		if (kind === "redacted_thinking") return Boolean(b["data"]);
		if (kind === "text") return Boolean(b["text"]);
		return true;
	};

	const out: JsonObject[] = [];
	let results: JsonValue[] | undefined;
	for (const m of items) {
		const c = m["content"];
		let message = m;
		if (Array.isArray(c)) {
			const blocks = c.filter(isBlockValid);
			if (!blocks.length) continue;
			if (blocks.length !== c.length) message = { ...m, content: blocks };
		} else if (typeof c !== "string" || !c) {
			continue;
		}
		const blocks = toolResultBlocks(message);
		if (!blocks) {
			results = undefined;
			out.push(message);
		} else if (results) {
			for (const block of blocks) results.push(block);
		} else {
			results = [...blocks];
			out.push({ ...message, content: results });
		}
	}
	return out;
}

export function computeAnthropicCachePoints(
	ends: readonly number[],
	messages: readonly JsonObject[],
	extraReservedSlots: number = 1,
	cacheTail = false,
): number[] {
	const isCacheable = (m: JsonObject): boolean => {
		if (m["role"] !== "user" && m["role"] !== "assistant") return false;
		const c = m["content"];
		if (!Array.isArray(c) || c.length === 0) return false;
		const last = c.at(-1);
		if (!isJsonObject(last)) return false;
		if (last["type"] === "thinking" || last["type"] === "redacted_thinking") return false;
		if (last["type"] === "text" && !last["text"]) return false;
		return !("cache_control" in last);
	};

	let used = 0;
	for (const m of messages) {
		if (!Array.isArray(m["content"])) continue;
		for (const b of m["content"]) {
			if (isJsonObject(b) && "cache_control" in b) used += 1;
		}
	}

	const uniqueEnds = [...new Set(cacheTail ? [...ends, messages.length] : ends)].sort((a, b) => b - a);
	const points: number[] = [];
	const maxPoints = Math.max(0, CACHE_BREAKPOINTS - extraReservedSlots - used);
	for (const end of uniqueEnds) {
		if (points.length >= maxPoints) break;
		let i = Math.min(end - 1, messages.length - (cacheTail ? 1 : 2));
		while (i >= 0 && !isCacheable(messages[i]!)) {
			i -= 1;
		}
		if (i >= 0 && !points.includes(i)) {
			points.push(i);
		}
	}
	return points.sort((a, b) => a - b);
}

function parseAnthropicUsage(rawUsage: JsonValue | undefined): NormalizedModelResponse["usage"] {
	if (!isJsonObject(rawUsage)) return null;
	const plainIn = finiteNumber(rawUsage["input_tokens"]);
	const readTok = finiteNumber(rawUsage["cache_read_input_tokens"]);
	const writeTok = finiteNumber(rawUsage["cache_creation_input_tokens"]);
	const outTok = finiteNumber(rawUsage["output_tokens"]);
	if (plainIn === null && readTok === null && writeTok === null && outTok === null) {
		return null;
	}
	const p = plainIn ?? 0;
	const r = readTok ?? 0;
	const w = writeTok ?? 0;
	return {
		input_tokens: p + r + w,
		input_tokens_details: { cached_tokens: r, cache_write_tokens: w },
		output_tokens: outTok ?? 0,
		output_tokens_details: { reasoning_tokens: 0 },
	};
}

export class AnthropicProvider implements ModelProvider {
	public readonly name = "anthropic" as const;
	public readonly defaultApiBase = "https://api.anthropic.com";
	public readonly defaultApiKeyEnv = "ANTHROPIC_API_KEY";
	public readonly imagePart = "an image block";
	private blockCacheApiBase: string | null = null;

	private normalizedApiBase(cfg: AgentConfig): string {
		return (cfg.api_base || this.defaultApiBase).replace(/\/+$/, "");
	}

	private usesBlockCache(cfg: AgentConfig, apiBase: string): boolean {
		return cfg.cache_control_mode === "blocks" || this.blockCacheApiBase === apiBase;
	}

	public user(parts: readonly UserInputPart[]): JsonObject {
		const content: JsonObject[] = [];
		for (const p of parts) {
			if (p.type === "input_image") {
				const parsed = parseDataUrl(p.image_url);
				if (parsed) {
					content.push({
						type: "image",
						source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
					});
					continue;
				}
				if (p.image_url) {
					content.push({
						type: "image",
						source: { type: "url", url: p.image_url },
					});
					continue;
				}
			}
			content.push({ type: "text", text: p.type === "input_text" ? p.text : "" });
		}
		return { role: "user", content };
	}

	public note(text: string): JsonObject {
		return { role: "user", content: [{ type: "text", text }] };
	}

	public addNote(items: JsonObject[], cfg: AgentConfig, text: string): void {
		const apiBase = this.normalizedApiBase(cfg);
		const allowSystem = !this.usesBlockCache(cfg, apiBase) && takesMidConversationSystem(cfg.model);
		const last = items.at(-1);
		if (allowSystem && last && last["role"] === "system" && typeof last["content"] === "string") {
			items[items.length - 1] = { ...last, content: `${last["content"]}\n${text}` };
		} else if (allowSystem && last && last["role"] === "user") {
			items.push({ role: "system", content: text });
		} else {
			items.push(this.note(text));
		}
	}

	public toolResult(callId: string, output: string): JsonObject {
		return {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: callId, content: output }],
		};
	}

	public openCalls(items: readonly JsonObject[]): string[] {
		const answered = new Set<string>();
		for (const it of items) {
			if (it["role"] === "user" && Array.isArray(it["content"])) {
				for (const b of it["content"]) {
					if (isJsonObject(b) && b["type"] === "tool_result" && typeof b["tool_use_id"] === "string") {
						answered.add(b["tool_use_id"]);
					}
				}
			}
		}
		const open: string[] = [];
		for (const it of items) {
			if (it["role"] === "assistant" && Array.isArray(it["content"])) {
				for (const b of it["content"]) {
					if (
						isJsonObject(b) &&
						b["type"] === "tool_use" &&
						typeof b["id"] === "string" &&
						!answered.has(b["id"])
					) {
						open.push(b["id"]);
					}
				}
			}
		}
		return open;
	}

	public pairCalls(items: JsonObject[], errorText: string): number {
		const missing = new Set(this.openCalls(items));
		let added = 0;
		let i = 0;
		while (i < items.length) {
			const it = items[i]!;
			if (it["role"] === "assistant" && Array.isArray(it["content"])) {
				const blocks: JsonObject[] = [];
				for (const b of it["content"]) {
					if (
						isJsonObject(b) &&
						b["type"] === "tool_use" &&
						typeof b["id"] === "string" &&
						missing.has(b["id"])
					) {
						blocks.push({
							type: "tool_result",
							tool_use_id: b["id"],
							content: errorText,
							is_error: true,
						});
					}
				}
				if (blocks.length > 0) {
					let insertAt = i + 1;
					while (insertAt < items.length && toolResultBlocks(items[insertAt]!)) {
						insertAt += 1;
					}
					items.splice(insertAt, 0, { role: "user", content: blocks });
					added += blocks.length;
					i = insertAt;
				}
			}
			i += 1;
		}
		return added;
	}

	public digest(resp: NormalizedModelResponse, keepReasoning: boolean): DigestResult {
		const rawBlocks = Array.isArray(resp.output) ? resp.output : [];
		const blocks: JsonObject[] = [];
		let text = "";
		const calls: ParsedToolCall[] = [];
		const cut = resp.stop_reason === "max_tokens" || resp.stop_reason === "refusal";

		for (const b of rawBlocks) {
			const typ = b["type"];
			if (!keepReasoning && (typ === "thinking" || typ === "redacted_thinking")) {
				continue;
			}
			const clean: Record<string, JsonValue> = {};
			for (const [k, v] of Object.entries(b as JsonObject)) {
				if (v !== undefined && v !== null) clean[k] = v;
			}
			blocks.push(clean);
			if (typ === "text" && typeof b["text"] === "string") {
				text += b["text"];
			} else if (typ === "tool_use") {
				calls.push({
					call_id: typeof b["id"] === "string" ? b["id"] : "toolu_unknown",
					name: typeof b["name"] === "string" ? b["name"] : "",
					arguments: JSON.stringify(b["input"] ?? {}),
					invalid: cut ? "the response was cut off before this call was complete; it was not run" : null,
				});
			}
		}
		return {
			items: blocks.length > 0 ? [{ role: "assistant", content: blocks }] : [],
			calls,
			reply: text,
		};
	}

	public stripImages(items: JsonObject[]): number {
		let removed = 0;
		const cleanList = (list: readonly JsonValue[]): JsonValue[] =>
			list.map((b) => {
				if (!isJsonObject(b)) return b;
				if (b["type"] === "image") {
					removed += 1;
					return { type: "text", text: IMAGE_REMOVED_NOTE };
				}
				if (b["type"] === "tool_result" && Array.isArray(b["content"])) {
					return { ...b, content: cleanList(b["content"]) };
				}
				return b;
			});

		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			if (Array.isArray(it["content"])) {
				items[i] = { ...it, content: cleanList(it["content"]) };
			}
		}
		return removed;
	}

	public stripReasoning(items: JsonObject[]): number {
		let removed = 0;
		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			if (it["role"] === "assistant" && Array.isArray(it["content"])) {
				const kept = it["content"].filter(
					(b) => !(isJsonObject(b) && (b["type"] === "thinking" || b["type"] === "redacted_thinking")),
				);
				removed += it["content"].length - kept.length;
				items[i] = { ...it, content: kept };
			}
		}
		return removed;
	}

	private formatTools(specs: readonly ToolSpec[], markLastForGateway: boolean): JsonObject[] {
		return specs.map((t, idx) => ({
			name: t.name,
			description: t.description,
			input_schema: t.parameters,
			eager_input_streaming: true,
			...(markLastForGateway && idx === specs.length - 1
				? { cache_control: EPHEMERAL_CACHE }
				: {}),
		}));
	}

	public async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		const { cfg } = ctx;
		const apiBase = this.normalizedApiBase(cfg);
		const direct = isDirectAnthropicHost(apiBase);
		const cloud = cloudEndpoint(apiBase, this.name);
		const vertex = cloud?.service === "vertex-claude";
		if (vertex && !/^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,299}$/.test(cfg.model)) {
			throw new Error("Enter a Vertex Claude model ID.");
		}
		if (!ctx.token && direct) {
			throw new HTTPStatusError(
				401,
				JSON.stringify({
					error: {
						type: "authentication_error",
						message: `set ${cfg.api_key_env ?? this.defaultApiKeyEnv}`,
					},
				}),
			);
		}

		const cName = claudeModelName(cfg.model);
		const isOld = NO_ADAPTIVE_THINKING_PREFIXES.some((p) => cName.startsWith(p));
		const maxTokens = cfg.max_output_tokens ?? (isOld ? MAX_TOKENS_LEGACY : MAX_TOKENS_MODERN);
		const rawSendable = sendableMessages(
			expandOutgoingImages(ctx.items, this.name, ctx.sessionDir, cfg.image_max_bytes),
		).map((m) =>
			m["role"] === "user" && Array.isArray(m["content"])
				? { ...m, content: m["content"].map((b) => materializeBlock(b, ctx)) }
				: m,
		);
		const modelTakesSystem = takesMidConversationSystem(cfg.model);

		const baseParams: Record<string, JsonValue> = {
			...(vertex
				? { anthropic_version: "vertex-2023-10-16" }
				: { model: cloud ? cfg.model : deploymentName(cfg.model, cfg.accounts) }),
			max_tokens: maxTokens,
			stream: cfg.stream,
		};
		if (!isOld && (cfg.reasoning_effort === "none" || cfg.reasoning_effort === "off")) {
			// Claude has no "none" effort: thinking is turned off instead.
			baseParams["thinking"] = { type: "disabled" };
		} else if (!isOld) {
			const thinking: Record<string, JsonValue> = { type: "adaptive" };
			if (cfg.reasoning_summary) {
				thinking["display"] = "summarized";
			}
			baseParams["thinking"] = thinking;
			baseParams["output_config"] = { effort: cfg.reasoning_effort };
		}
		if (!cfg.parallel_tool_calls) {
			baseParams["tool_choice"] = { type: "auto", disable_parallel_tool_use: true };
		}

		const url = vertex
			? `${apiBase}/publishers/anthropic/models/${cfg.model}:${cfg.stream ? "streamRawPredict" : "rawPredict"}`
			: apiBase.endsWith("/v1")
				? `${apiBase}/messages`
				: `${apiBase}/v1/messages`;
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...(!vertex ? { "anthropic-version": "2023-06-01" } : {}),
		};
		if (ctx.token) {
			if (vertex) headers["Authorization"] = `Bearer ${ctx.token}`;
			else headers["x-api-key"] = ctx.token;
		}
		if (vertex && ctx.credentialKind === "google" && ctx.googleQuotaProject) {
			headers["x-goog-user-project"] = ctx.googleQuotaProject;
		}
		let lastKeepaliveBody: string | null = null;
		let lastBlockCache = false;
		let lastStartedAtSec = 0;
		const post = async (blockCache: boolean): Promise<Response> => {
			const allowSys = !blockCache && modelTakesSystem;
			const messages: JsonObject[] = rawSendable.map((m, idx) =>
				m["role"] === "system" &&
				!(allowSys && (idx + 1 === rawSendable.length || rawSendable[idx + 1]?.["role"] === "assistant"))
					? { ...m, role: "user" }
					: m,
			);
			// Block mode owns all four breakpoints, including those in an edited transcript.
			const cacheMessages = blockCache ? messages.map(m => Array.isArray(m["content"])
				? { ...m, content: m["content"].map(clearBlockCache) } : m) : messages;
			const params: JsonObject = {
				...baseParams,
				messages: cacheMessages,
				system: blockCache ? [{ type: "text", text: ctx.prompt, cache_control: EPHEMERAL_CACHE }] : ctx.prompt,
				tools: this.formatTools(ctx.tools, blockCache),
				...(!blockCache ? { cache_control: EPHEMERAL_CACHE } : {}),
			};
			const points = computeAnthropicCachePoints(ctx.requestEnds, cacheMessages, blockCache ? 2 : 1, blockCache);
			ctx.recordSending(params, "messages", points);
			const body = points.length > 0 ? { ...params, messages: markCachePoints(cacheMessages, points) } : params;
			lastKeepaliveBody =
				typeof cfg.cache_keepalive_s === "number" && cfg.cache_keepalive_s > 0
					? JSON.stringify({ ...body, max_tokens: 0, stream: false })
					: null;
			lastBlockCache = blockCache;
			lastStartedAtSec = performance.now() / 1000;
			const response = await proxyFetch(cloud || blockCache ? url : `${url}?beta=true`, {
				method: "POST",
				redirect: "error",
				headers: withDefaultUserAgent(blockCache && !vertex ? {
					...headers,
					"anthropic-beta": "prompt-caching-2024-07-31,fine-grained-tool-streaming-2025-05-14",
				} : headers),
				body: JSON.stringify(body),
				signal: ctx.signal,
			});
			if (!response.ok) {
				throw new HTTPStatusError(
					response.status,
					await responseErrorBody(response, ctx.token),
					parseRetryAfter(response.headers),
				);
			}
			return response;
		};

		const blockCache = this.usesBlockCache(cfg, apiBase);
		let switchedBlockCache = false;
		let resp: Response;
		try {
			resp = await post(blockCache);
		} catch (error) {
			if (direct || blockCache || !(error instanceof HTTPStatusError) || !rejectsTopLevelCacheControl(error)) {
				throw error;
			}
			ctx.recordAttemptFailure(error);
			switchedBlockCache = true;
			resp = await post(true);
		}

		const ctype = resp.headers.get("content-type") ?? "";
		let finalMsg: JsonObject;
		if (ctype.includes("event-stream") && resp.body) {
			finalMsg = await this.readAnthropicStream(resp.body, ctx);
		} else {
			const jsonRaw: unknown = await resp.json();
			if (!isJsonObject(jsonRaw)) {
				throw new StreamInterrupted("Anthropic returned a non-object JSON body");
			}
			if (jsonRaw["type"] === "error" || jsonRaw["error"]) {
				const errObj = isJsonObject(jsonRaw["error"]) ? jsonRaw["error"] : jsonRaw;
				throw new StreamFailure(
					typeof errObj["type"] === "string" ? errObj["type"] : null,
					JSON.stringify({ error: errObj }),
				);
			}
			finalMsg = jsonRaw;
		}

		const stopReason = typeof finalMsg["stop_reason"] === "string" ? finalMsg["stop_reason"] : null;
		if (!stopReason) {
			throw new StreamInterrupted("the stream ended before message_stop (no stop_reason)");
		}
		if (switchedBlockCache) this.blockCacheApiBase = apiBase;
		ctx.updateRequestEnds(rawSendable.length);
		const isIncomplete = stopReason === "max_tokens" || stopReason === "model_context_window_exceeded";
		const stopDetails = isJsonObject(finalMsg["stop_details"]) ? finalMsg["stop_details"] : null;
		const usage = parseAnthropicUsage(finalMsg["usage"]);
		const cachedTokens = usage
			? usage.input_tokens_details.cached_tokens + usage.input_tokens_details.cache_write_tokens
			: 0;
		const totalInputTokens = Math.max(cachedTokens, usage?.input_tokens ?? 0);
		const keepaliveWire: CacheKeepaliveWire | undefined =
			stopReason === "tool_use" &&
			cachedTokens > 0 &&
			lastKeepaliveBody !== null
				? {
						apiBase,
						model: cfg.model,
						vertex,
						cloud: Boolean(cloud),
						blockCache: lastBlockCache,
						body: lastKeepaliveBody,
						startedAtSec: lastStartedAtSec,
						cachedTokens,
						totalInputTokens,
					}
				: undefined;
		return {
			output: Array.isArray(finalMsg["content"]) ? finalMsg["content"].filter(isJsonObject) : [],
			model: typeof finalMsg["model"] === "string" ? finalMsg["model"] : null,
			stop_reason: stopReason,
			status: isIncomplete ? "incomplete" : "completed",
			incomplete_details: isIncomplete || stopReason === "refusal"
				? { reason: stopReason, ...(stopDetails ? { stop_details: stopDetails } : {}) }
				: null,
			refusal: stopReason === "refusal" ? stopDetails ?? { type: "refusal" } : null,
			...(finalMsg["input_transformations"] !== undefined
				? { input_transformations: finalMsg["input_transformations"] }
				: {}),
			...(keepaliveWire ? { _cache_keepalive: keepaliveWire } : {}),
			usage,
		};
	}

	public async keepalive(wire: CacheKeepaliveWire, options: CacheKeepaliveSendOptions): Promise<UsageDetails> {
		if (!options.token && isDirectAnthropicHost(wire.apiBase)) {
			throw new HTTPStatusError(401, "missing authentication token");
		}
		const baseUrl = wire.vertex
			? `${wire.apiBase}/publishers/anthropic/models/${wire.model}:rawPredict`
			: wire.apiBase.endsWith("/v1")
				? `${wire.apiBase}/messages`
				: `${wire.apiBase}/v1/messages`;
		const fetchUrl = wire.cloud || wire.blockCache ? baseUrl : `${baseUrl}?beta=true`;
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...(!wire.vertex ? { "anthropic-version": "2023-06-01" } : {}),
			...(wire.blockCache && !wire.vertex
				? { "anthropic-beta": "prompt-caching-2024-07-31,fine-grained-tool-streaming-2025-05-14" }
				: {}),
		};
		if (options.token) {
			if (wire.vertex) headers["Authorization"] = `Bearer ${options.token}`;
			else headers["x-api-key"] = options.token;
		}
		if (wire.vertex && options.credentialKind === "google" && options.googleQuotaProject) {
			headers["x-goog-user-project"] = options.googleQuotaProject;
		}
		const response = await proxyFetch(fetchUrl, {
			method: "POST",
			redirect: "error",
			headers: withDefaultUserAgent(headers),
			body: wire.body,
			signal: AbortSignal.any([options.signal, AbortSignal.timeout(Math.max(100, options.timeoutMs))]),
		});
		if (!response.ok) {
			throw new HTTPStatusError(
				response.status,
				await responseErrorBody(response, options.token),
				parseRetryAfter(response.headers),
			);
		}
		const jsonRaw: unknown = await response.json();
		if (!isJsonObject(jsonRaw)) {
			throw new StreamInterrupted("Anthropic keep-alive returned a non-object JSON body");
		}
		if (jsonRaw["type"] === "error" || jsonRaw["error"]) {
			const errObj = isJsonObject(jsonRaw["error"]) ? jsonRaw["error"] : jsonRaw;
			throw new StreamFailure(
				typeof errObj["type"] === "string" ? errObj["type"] : null,
				JSON.stringify({ error: errObj }),
			);
		}
		const usage = parseAnthropicUsage(jsonRaw["usage"]);
		if (!usage) {
			throw new StreamInterrupted("Anthropic keep-alive returned no usage");
		}
		return usage;
	}

	private async readAnthropicStream(
		stream: ReadableStream<Uint8Array>,
		ctx: ProviderSendContext,
	): Promise<JsonObject> {
		let model: string | null = null;
		let stopReason: string | null = null;
		let stopDetails: JsonValue | undefined;
		let usage: Record<string, JsonValue> = {};
		let inputTransformations: JsonValue | undefined;
		const blocks = new Map<number, Record<string, JsonValue>>();
		const inputJsonBuf = new Map<number, string>();
		let sawMessageStop = false;

		for await (const { event, data, touch } of iterModelSse(stream, ctx)) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(data);
			} catch {
				continue;
			}
			if (!isJsonObject(parsed)) continue;
			const kind = typeof parsed["type"] === "string" ? parsed["type"] : (event ?? "");

			if (kind === "error") {
				const errObj = isJsonObject(parsed["error"]) ? parsed["error"] : parsed;
				throw new StreamFailure(
					typeof errObj["type"] === "string" ? errObj["type"] : null,
					data,
				);
			}
			if (kind === "message_start" && isJsonObject(parsed["message"])) {
				touch();
				const msg = parsed["message"];
				if (typeof msg["model"] === "string") model = msg["model"];
				inputTransformations = msg["input_transformations"];
				if (isJsonObject(msg["usage"])) {
					for (const [k, v] of Object.entries(msg["usage"])) {
						if (v !== null && v !== undefined) usage[k] = v;
					}
				}
			} else if (kind === "content_block_start" && typeof parsed["index"] === "number" && isJsonObject(parsed["content_block"])) {
				touch();
				const idx = parsed["index"];
				const cb = parsed["content_block"];
				blocks.set(idx, { ...(cb as Record<string, JsonValue>) });
				if (cb["type"] === "thinking") {
					ctx.onStream({ kind: "response.reasoning_summary_part.added" });
				}
			} else if (kind === "content_block_delta" && typeof parsed["index"] === "number" && isJsonObject(parsed["delta"])) {
				touch();
				const idx = parsed["index"];
				const delta = parsed["delta"];
				const slot = blocks.get(idx);
				if (!slot) continue;
				if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
					slot["text"] = `${String(slot["text"] ?? "")}${delta["text"]}`;
					ctx.onStream({ kind: "response.output_text.delta", delta: delta["text"] });
				} else if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
					slot["thinking"] = `${String(slot["thinking"] ?? "")}${delta["thinking"]}`;
					ctx.onStream({ kind: "response.reasoning_summary_text.delta", delta: delta["thinking"] });
				} else if (delta["type"] === "signature_delta" && typeof delta["signature"] === "string") {
					slot["signature"] = `${String(slot["signature"] ?? "")}${delta["signature"]}`;
				} else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
					inputJsonBuf.set(idx, `${inputJsonBuf.get(idx) ?? ""}${delta["partial_json"]}`);
				}
			} else if (kind === "content_block_stop" && typeof parsed["index"] === "number") {
				touch();
				const idx = parsed["index"];
				const slot = blocks.get(idx);
				const jsonAcc = inputJsonBuf.get(idx);
				if (slot && jsonAcc !== undefined) {
					try {
						const parsedInput: unknown = JSON.parse(jsonAcc || "{}");
						slot["input"] = isJsonObject(parsedInput) ? parsedInput : {};
					} catch {
						slot["input"] = {};
					}
				}
				if (slot?.["type"] === "thinking") {
					ctx.onStream({ kind: "response.reasoning_summary_part.done" });
				} else {
					ctx.onStream({ kind: "response.output_item.done" });
				}
			} else if (kind === "message_delta") {
				touch();
				const delta = parsed["delta"];
				if (isJsonObject(delta)) {
					if (typeof delta["stop_reason"] === "string") stopReason = delta["stop_reason"];
					stopDetails = delta["stop_details"] ?? stopDetails;
					inputTransformations = delta["input_transformations"] ?? inputTransformations;
				}
				if (isJsonObject(parsed["usage"])) {
					for (const [k, v] of Object.entries(parsed["usage"])) {
						if (v !== null && v !== undefined) usage[k] = v;
					}
				}
			} else if (kind === "message_stop") {
				touch();
				sawMessageStop = true;
				ctx.onStream({ kind: "response.completed" });
				break;
			}
		}

		if (!sawMessageStop || !stopReason) {
			throw new StreamInterrupted("the stream ended before message_stop");
		}
		const orderedContent = [...blocks.entries()]
			.sort((a, b) => a[0] - b[0])
			.map(([, block]) => block as JsonObject);

		return {
			model,
			stop_reason: stopReason,
			content: orderedContent,
			...(Object.keys(usage).length > 0 ? { usage } : {}),
			...(stopDetails !== undefined ? { stop_details: stopDetails } : {}),
			...(inputTransformations !== undefined ? { input_transformations: inputTransformations } : {}),
		};
	}
}
