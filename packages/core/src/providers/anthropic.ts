import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { markCachePoints } from "../calltrace.js";
import { imageMime } from "../media.js";
import type { ToolSpec } from "../prompt.js";
import {
	deploymentName,
	HTTPStatusError,
	IMAGE_REMOVED_NOTE,
	iterSse,
	parseDataUrl,
	parseRetryAfter,
	StreamFailure,
	StreamInterrupted,
	type DigestResult,
	type ModelProvider,
	type ProviderSendContext,
} from "./base.js";
import {
	isJsonObject,
	type AgentConfig,
	type JsonObject,
	type JsonValue,
	type NormalizedModelResponse,
	type ParsedToolCall,
	type UserInputPart,
} from "../types.js";

const MAX_TOKENS_MODERN = 128_000;
const MAX_TOKENS_LEGACY = 64_000;
const CACHE_BREAKPOINTS = 4;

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

function takesMidConversationSystem(model: string, isDirectAnthropic: boolean): boolean {
	if (!isDirectAnthropic) return false;
	const name = claudeModelName(model);
	return (
		SYSTEM_MESSAGE_PREFIXES.some((p) => name.startsWith(p)) ||
		/^claude-(?:opus|sonnet|haiku|fable)-(?:[6-9]|\d{2,})/.test(name)
	);
}

function isDirectAnthropicHost(apiBase: string): boolean {
	try {
		return new URL(apiBase).hostname.toLowerCase() === "api.anthropic.com";
	} catch {
		return false;
	}
}

function materializeWireImageBlock(block: JsonObject, workdir: string): JsonObject {
	if (block["type"] !== "image") return block;
	if (isJsonObject(block["source"]) && (block["source"]["data"] || block["source"]["url"])) {
		return block;
	}
	const rawPath = typeof block["path"] === "string" ? block["path"] : null;
	if (rawPath) {
		try {
			const abs = resolve(workdir, rawPath);
			if (existsSync(abs)) {
				const bytes = readFileSync(abs);
				const mime = imageMime(bytes);
				if (mime) {
					return {
						type: "image",
						source: {
							type: "base64",
							media_type: mime,
							data: bytes.toString("base64"),
						},
					};
				}
			}
		} catch {
			// Fall through to safe text replacement on the wire.
		}
	}
	return {
		type: "text",
		text: `[harness] skipped malformed or unreadable image block on wire (${rawPath ?? "missing source"})`,
	};
}

function sendableMessages(items: readonly JsonObject[], workdir: string): JsonObject[] {
	const isBlockValid = (b: JsonValue): boolean => {
		if (!isJsonObject(b)) return true;
		const kind = b["type"];
		if (kind === "thinking") return Boolean(b["signature"]);
		if (kind === "redacted_thinking") return Boolean(b["data"]);
		if (kind === "text") return Boolean(b["text"]);
		return true;
	};

	const out: JsonObject[] = [];
	for (const m of items) {
		const c = m["content"];
		if (Array.isArray(c)) {
			const normalized: JsonValue[] = [];
			for (const rawBlock of c) {
				if (!isJsonObject(rawBlock)) {
					normalized.push(rawBlock);
					continue;
				}
				if (rawBlock["type"] === "tool_result" && Array.isArray(rawBlock["content"])) {
					const inner = rawBlock["content"].map((sub) =>
						isJsonObject(sub) ? materializeWireImageBlock(sub, workdir) : sub,
					);
					normalized.push({ ...rawBlock, content: inner });
				} else {
					const mat = materializeWireImageBlock(rawBlock, workdir);
					if (isBlockValid(mat)) {
						normalized.push(mat);
					}
				}
			}
			if (normalized.length === 0) continue;
			out.push({ ...m, content: normalized });
		} else if (typeof c === "string" && c.length > 0) {
			out.push(m);
		}
	}
	return out;
}

export function computeAnthropicCachePoints(
	ends: readonly number[],
	messages: readonly JsonObject[],
	extraReservedSlots: number = 1,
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

	const uniqueEnds = [...new Set(ends)].sort((a, b) => b - a);
	const points: number[] = [];
	const maxPoints = Math.max(0, CACHE_BREAKPOINTS - extraReservedSlots - used);
	for (const end of uniqueEnds) {
		if (points.length >= maxPoints) break;
		let i = Math.min(end - 1, messages.length - 2);
		while (i >= 0 && !isCacheable(messages[i]!)) {
			i -= 1;
		}
		if (i >= 0 && !points.includes(i)) {
			points.push(i);
		}
	}
	return points.sort((a, b) => a - b);
}

export class AnthropicProvider implements ModelProvider {
	public readonly name = "anthropic" as const;
	public readonly defaultApiBase = "https://api.anthropic.com";
	public readonly defaultApiKeyEnv = "ANTHROPIC_API_KEY";
	public readonly imagePart = "an image block";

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
			}
			content.push({ type: "text", text: p.type === "input_text" ? p.text : "" });
		}
		return { role: "user", content };
	}

	public note(text: string): JsonObject {
		return { role: "user", content: [{ type: "text", text }] };
	}

	public addNote(items: JsonObject[], cfg: AgentConfig, text: string): void {
		const direct = isDirectAnthropicHost(cfg.api_base || this.defaultApiBase);
		const allowSystem = takesMidConversationSystem(cfg.model, direct);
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
					items.splice(i + 1, 0, { role: "user", content: blocks });
					added += blocks.length;
					i += 1;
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
				? { cache_control: { type: "ephemeral" } }
				: {}),
		}));
	}

	public async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		const { cfg } = ctx;
		const apiBase = (cfg.api_base || this.defaultApiBase).replace(/\/+$/, "");
		const direct = isDirectAnthropicHost(apiBase);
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
		const rawSendable = sendableMessages(ctx.items, cfg.workdir);
		const allowSys = takesMidConversationSystem(cfg.model, direct);
		const messages: JsonObject[] = rawSendable.map((m, idx) => {
			if (m["role"] === "system") {
				const next = rawSendable[idx + 1];
				const validPos = allowSys && (idx + 1 === rawSendable.length || next?.["role"] === "assistant");
				if (!validPos) {
					return {
						role: "user",
						content: [{ type: "text", text: String(m["content"] ?? "") }],
					};
				}
			}
			return m;
		});

		const systemPayload: JsonValue = direct
			? ctx.prompt
			: [{ type: "text", text: ctx.prompt, cache_control: { type: "ephemeral" } }];

		const reservedSlots = direct ? 1 : 2;
		const points = computeAnthropicCachePoints(ctx.requestEnds, messages, reservedSlots);
		const tailPoints =
			!direct && messages.length > 0 && !points.includes(messages.length - 1)
				? [...points.slice(0, Math.max(0, 2 - points.length)), messages.length - 1]
				: points;

		const baseParams: Record<string, JsonValue> = {
			model: deploymentName(cfg.model, cfg.accounts),
			max_tokens: maxTokens,
			system: systemPayload,
			messages,
			tools: this.formatTools(ctx.tools, !direct),
			stream: cfg.stream,
			...(direct ? { cache_control: { type: "ephemeral" } } : {}),
		};
		if (!isOld && cfg.reasoning_effort !== "none" && cfg.reasoning_effort !== "off") {
			const thinking: Record<string, JsonValue> = { type: "adaptive" };
			if (cfg.reasoning_summary) {
				thinking["display"] = "summarized";
			}
			baseParams["thinking"] = thinking;
			baseParams["output_config"] = {
				effort: cfg.reasoning_effort === "xhigh" || cfg.reasoning_effort === "max" ? "high" : cfg.reasoning_effort,
			};
		}
		if (!cfg.parallel_tool_calls) {
			baseParams["tool_choice"] = { type: "auto", disable_parallel_tool_use: true };
		}

		ctx.recordSending(baseParams, "messages", tailPoints);
		const wireBody: JsonObject =
			tailPoints.length > 0
				? { ...baseParams, messages: markCachePoints(messages, tailPoints) }
				: baseParams;

		const url = apiBase.endsWith("/v1") ? `${apiBase}/messages` : `${apiBase}/v1/messages`;
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"anthropic-version": "2023-06-01",
			"anthropic-beta": "prompt-caching-2024-07-31,fine-grained-tool-streaming-2025-05-14",
		};
		if (ctx.token) {
			headers["x-api-key"] = ctx.token;
		}
		if (!direct && cfg.prompt_cache_key) {
			headers["x-session-id"] = ctx.sessionId;
		}

		const resp = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(wireBody),
			signal: ctx.signal,
		});
		if (!resp.ok) {
			throw new HTTPStatusError(resp.status, await resp.text(), parseRetryAfter(resp.headers));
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
		ctx.updateRequestEnds(messages.length);
		const u = isJsonObject(finalMsg["usage"]) ? finalMsg["usage"] : {};
		const readTok = typeof u["cache_read_input_tokens"] === "number" ? u["cache_read_input_tokens"] : 0;
		const writeTok = typeof u["cache_creation_input_tokens"] === "number" ? u["cache_creation_input_tokens"] : 0;
		const plainIn = typeof u["input_tokens"] === "number" ? u["input_tokens"] : 0;
		const outTok = typeof u["output_tokens"] === "number" ? u["output_tokens"] : 0;

		const isIncomplete = stopReason === "max_tokens" || stopReason === "model_context_window_exceeded";
		return {
			output: Array.isArray(finalMsg["content"]) ? finalMsg["content"].filter(isJsonObject) : [],
			model: typeof finalMsg["model"] === "string" ? finalMsg["model"] : null,
			stop_reason: stopReason,
			status: isIncomplete ? "incomplete" : "completed",
			incomplete_details:
				isIncomplete || stopReason === "refusal" ? { reason: stopReason } : null,
			refusal: stopReason === "refusal" ? { type: "refusal" } : null,
			...(finalMsg["input_transformations"] !== undefined
				? { input_transformations: finalMsg["input_transformations"] }
				: {}),
			usage: {
				input_tokens: plainIn + readTok + writeTok,
				input_tokens_details: { cached_tokens: readTok, cache_write_tokens: writeTok },
				output_tokens: outTok,
				output_tokens_details: { reasoning_tokens: 0 },
			},
		};
	}

	private async readAnthropicStream(
		stream: ReadableStream<Uint8Array>,
		ctx: ProviderSendContext,
	): Promise<JsonObject> {
		let model: string | null = null;
		let stopReason: string | null = null;
		let usage: Record<string, JsonValue> = {};
		const blocks = new Map<number, Record<string, JsonValue>>();
		const inputJsonBuf = new Map<number, string>();
		let sawMessageStop = false;

		for await (const { event, data } of iterSse(stream, ctx.signal, ctx.cfg.stream_idle_timeout_ms)) {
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
				const msg = parsed["message"];
				if (typeof msg["model"] === "string") model = msg["model"];
				if (isJsonObject(msg["usage"])) {
					usage = { ...usage, ...(msg["usage"] as Record<string, JsonValue>) };
				}
			} else if (kind === "content_block_start" && typeof parsed["index"] === "number" && isJsonObject(parsed["content_block"])) {
				const idx = parsed["index"];
				const cb = parsed["content_block"];
				blocks.set(idx, { ...(cb as Record<string, JsonValue>) });
				if (cb["type"] === "thinking") {
					ctx.onStream({ kind: "response.reasoning_summary_part.added" });
				}
			} else if (kind === "content_block_delta" && typeof parsed["index"] === "number" && isJsonObject(parsed["delta"])) {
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
				if (isJsonObject(parsed["delta"]) && typeof parsed["delta"]["stop_reason"] === "string") {
					stopReason = parsed["delta"]["stop_reason"];
				}
				if (isJsonObject(parsed["usage"])) {
					usage = { ...usage, ...(parsed["usage"] as Record<string, JsonValue>) };
				}
			} else if (kind === "message_stop") {
				sawMessageStop = true;
				ctx.onStream({ kind: "response.completed" });
			}
		}

		if (!sawMessageStop && !stopReason) {
			throw new StreamInterrupted("the stream ended before message_stop");
		}
		const orderedContent = [...blocks.entries()]
			.sort((a, b) => a[0] - b[0])
			.map(([, block]) => block as JsonObject);

		return {
			model,
			stop_reason: stopReason,
			content: orderedContent,
			usage,
		};
	}
}
