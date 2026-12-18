import { createHash } from "node:crypto";
import { cloudEndpoint } from "../cloud-presets.js";
import { extractPlainText } from "../compaction.js";
import { expandOutgoingImages } from "../image-files.js";
import type { ToolSpec } from "../prompt.js";
import { proxyFetch } from "../proxy.js";
import {
	deploymentName,
	finiteNumber,
	HTTPStatusError,
	IMAGE_REMOVED_NOTE,
	isValidAnthropicImageSource,
	iterModelSse,
	parseRetryAfter,
	responseErrorBody,
	sessionUuid,
	StreamFailure,
	StreamInterrupted,
	withDefaultUserAgent,
	type DigestResult,
	type ModelProvider,
	type ProviderSendContext,
} from "./base.js";
import {
	isJsonObject,
	type AgentConfig,
	type JsonObject,
	type JsonValue,
	type MutableJsonObject,
	type NormalizedModelResponse,
	type ParsedToolCall,
	type ProviderName,
	type ReasoningEffort,
	type SendReasoningMode,
	type UserInputPart,
} from "../types.js";

const CHAT_IMAGE_TYPES = new Set(["image_url", "input_image", "image"]);
const UNAVAILABLE_CHAT_IMAGE = "[harness] image not sent: missing or invalid image URL or source.";

export function normalizeChatImages(items: readonly JsonObject[]): JsonObject[] {
	const normalizeBlock = (block: JsonValue): JsonValue => {
		if (!isJsonObject(block) || typeof block["type"] !== "string") return block;
		const cache = block["cache_control"] !== undefined ? { cache_control: block["cache_control"] } : {};
		if ((block["type"] === "input_text" || block["type"] === "output_text") && typeof block["text"] === "string") {
			return { type: "text", text: block["text"], ...cache };
		}
		if (!CHAT_IMAGE_TYPES.has(block["type"])) {
			return block;
		}
		const kind = block["type"];
		let raw: JsonValue | undefined = block["image_url"];
		if (kind === "image_url" && isJsonObject(raw) && typeof raw["url"] === "string" && raw["url"].length > 0) {
			return block;
		}
		let detail: JsonValue | undefined = block["detail"];
		if (kind === "image") {
			const source = block["source"];
			raw = undefined;
			if (isValidAnthropicImageSource(source)) {
				raw = source.type === "url" ? source.url : `data:${source.media_type};base64,${source.data}`;
			}
		}
		while (isJsonObject(raw)) {
			detail = "detail" in raw ? raw["detail"] : detail;
			if (typeof raw["url"] === "string" && raw["url"].length > 0) {
				raw = raw["url"];
				break;
			}
			raw = raw["image_url"];
		}
		if (typeof raw === "string" && raw.length > 0) {
			const url: Record<string, JsonValue> = { url: raw };
			if (detail === "auto" || detail === "low" || detail === "high") {
				url["detail"] = detail;
			}
			return { type: "image_url", image_url: url, ...cache };
		}
		return { type: "text", text: UNAVAILABLE_CHAT_IMAGE, ...cache };
	};

	return items.map((item) =>
		Array.isArray(item["content"]) ? { ...item, content: item["content"].map(normalizeBlock) } : item,
	);
}

const INTERLEAVED_HOSTS = [
	"deepseek.com",
	"moonshot.ai",
	"moonshot.cn",
	"kimi.ai",
	"kimi.com",
	"bigmodel.cn",
	"z.ai",
	"minimax.io",
	"minimax.cn",
	"minimaxi.com",
	"aliyuncs.com",
	"qwencloud.com",
];

const INTERLEAVED_RE =
	/^(?:deepseek-(?:reasoner|r\d|v3\.2|v[4-9]|flash)|kimi-k[2-9]|glm-(?:4\.[5-9]|[5-9])|minimax-m[2-9]|qwen[3-9]|qwq)/i;

const MISTRAL_PREFIXES = ["mistral", "codestral", "devstral", "ministral", "pixtral"];

function chatTarget(apiBase: string, model: string): { host: string; raw: string; slug: string } {
	let host = "";
	try {
		host = new URL(apiBase).hostname.toLowerCase();
	} catch {
		host = "";
	}
	const raw = model.toLowerCase();
	const afterSlash = raw.split("/").at(-1) ?? raw;
	const slug = afterSlash.split("@", 1)[0] ?? afterSlash;
	return { host, raw, slug };
}

function chatSendsReasoning(
	setting: SendReasoningMode,
	host: string,
	slug: string,
	items: readonly JsonObject[],
): { readonly sendReasoning: boolean; readonly fillEmpty: boolean } {
	const interleaved =
		INTERLEAVED_HOSTS.some((h) => host.endsWith(h)) ||
		INTERLEAVED_RE.test(slug) ||
		items.some((i) => Boolean(i["reasoning_details"]));
	const fillEmpty =
		["deepseek.com", "moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com", "bigmodel.cn", "z.ai"].some((h) =>
			host.endsWith(h),
		) || /^(?:deepseek-(?:reasoner|r\d|v[4-9])|kimi-k[2-9]|glm-)/.test(slug);
	if (setting === true) return { sendReasoning: true, fillEmpty };
	if (setting === false) return { sendReasoning: false, fillEmpty: false };
	return { sendReasoning: interleaved || host.includes("openrouter.ai"), fillEmpty };
}

function chatEffortFields(effort: ReasoningEffort, host: string, slug: string): Record<string, JsonValue> {
	if (!effort) return {};
	const off = effort === "none" || effort === "off";
	if (host.includes("openrouter.ai")) {
		return { reasoning: { effort: off ? "none" : effort } };
	}
	if (host.endsWith(".mistral.ai") && slug.startsWith("deepseek-v4")) {
		// Hosted DeepSeek takes Mistral's effort field, not the native DeepSeek thinking toggle.
		return { reasoning_effort: off ? "none" : effort };
	}
	if (host.endsWith("deepseek.com") || /^deepseek-(?:reasoner|v3\.2|v4)/.test(slug)) {
		if (off) return { thinking: { type: "disabled" } };
		const out: Record<string, JsonValue> = { thinking: { type: "enabled" } };
		if (slug.startsWith("deepseek-v4") || slug.startsWith("deepseek-flash")) {
			out["reasoning_effort"] = effort;
		}
		return out;
	}
	if (
		["moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com"].some((h) => host.endsWith(h)) ||
		slug.startsWith("kimi-k2") ||
		slug.startsWith("kimi-k3")
	) {
		if (slug.startsWith("kimi-k3")) return off ? {} : { reasoning_effort: effort };
		if (slug.startsWith("kimi-k2.7")) return { thinking: { type: "enabled" } };
		if (slug.startsWith("kimi-k2.5") || slug.startsWith("kimi-k2.6")) {
			return { thinking: { type: off ? "disabled" : "enabled" } };
		}
		return {};
	}
	if (
		host.endsWith("bigmodel.cn") ||
		host.endsWith("z.ai") ||
		/^glm-(?:4\.[567]|5)/.test(slug)
	) {
		if (/^glm-(?:5\.[3-9]|[6-9])/.test(slug)) {
			// GLM-5.3 and later always think; disabled -> error.
			return off
				? { thinking: { type: "enabled" } }
				: { thinking: { type: "enabled" }, reasoning_effort: effort };
		}
		if (slug.startsWith("glm-5.2") && !off) {
			return { thinking: { type: "enabled" }, reasoning_effort: effort };
		}
		return { thinking: { type: off ? "disabled" : "enabled" } };
	}
	if (
		slug === "minimax-m4" &&
		(host === "api.minimax.io" || host === "api.minimax.cn" || host === "api.minimaxi.com")
	) {
		// M4 always reasons adaptively; off/none are not valid effort values.
		return effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max"
			? { reasoning_effort: effort }
			: {};
	}
	if (
		["minimax.io", "minimax.cn", "minimaxi.com"].some((h) => host.endsWith(h)) ||
		/^minimax-m[23]/.test(slug)
	) {
		if (slug.startsWith("minimax-m3.1")) {
			// MiniMax-M3.1-Flash always thinks, low to max; disabled/none -> 400.
			return off ? {} : { reasoning_effort: effort };
		}
		if (slug.startsWith("minimax-m3")) {
			return { thinking: { type: off ? "disabled" : "adaptive" } };
		}
		return {};
	}
	if (host.endsWith("aliyuncs.com") || host.endsWith("qwencloud.com")) {
		if (off) return { enable_thinking: false };
		const out: Record<string, JsonValue> = { enable_thinking: true };
		if (slug.startsWith("qwen3.8") || slug.startsWith("qwen4")) {
			out["reasoning_effort"] = effort;
		}
		return out;
	}
	if (host.endsWith("mistral.ai") || /^mistral-(?:large-4|medium-26|medium-3)/.test(slug)) {
		if (slug.startsWith("mistral-large-4")) return off ? {} : { reasoning_effort: effort };
		if (/^mistral-medium-(?:26|3)/.test(slug)) return { reasoning_effort: off ? "none" : effort };
		return {};
	}
	if (host.endsWith("groq.com") && /^(?:gpt-oss|qwen3)/.test(slug)) {
		if (off) return slug.startsWith("qwen3") ? { reasoning_effort: "none" } : {};
		return { reasoning_effort: effort };
	}
	if (
		host.includes("generativelanguage.googleapis.com") ||
		/^(?:gemini-2\.5|gemini-3|gemini-4|o1|o3|o4|gpt-5|gpt-6|grok-3-mini|grok-4|qwen3|qwen4)/.test(slug)
	) {
		if (off && host.includes("generativelanguage.googleapis.com")) return {};
		return { reasoning_effort: effort };
	}
	return {};
}

function mistralToolId(raw: string, mapping: Map<string, string>): string {
	const existing = mapping.get(raw);
	if (existing) return existing;
	const clean = raw.replace(/[^a-zA-Z0-9]/g, "");
	const digest = createHash("sha256").update(raw).digest("hex");
	let cand = (clean.length >= 9 ? clean.slice(0, 9) : `${clean}${digest}`.slice(0, 9)) || "call00001";
	const used = new Set(mapping.values());
	while (used.has(cand)) {
		cand = createHash("sha256").update(`${cand}x`).digest("hex").slice(0, 9);
	}
	mapping.set(raw, cand);
	return cand;
}

function markOpenRouterAnthropicCache(messages: readonly JsonObject[]): JsonObject[] {
	const out = messages.map((m) => ({ ...m }));
	const targets = out.length > 1 ? [0, out.length - 1] : out.length === 1 ? [0] : [];
	for (const idx of targets) {
		const m = out[idx]!;
		const c = m["content"];
		if (typeof c === "string" && c.length > 0) {
			out[idx] = {
				...m,
				content: [{ type: "text", text: c, cache_control: { type: "ephemeral" } }],
			};
		} else if (Array.isArray(c) && c.length > 0) {
			const last = c.at(-1);
			if (isJsonObject(last) && !("cache_control" in last)) {
				const copy = [...c];
				copy[copy.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
				out[idx] = { ...m, content: copy };
			}
		}
	}
	return out;
}

function pickReasoningText(obj: JsonObject, fallback: string): string {
	for (const key of ["reasoning_content", "reasoning"] as const) {
		const value = obj[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return fallback;
}

function splitChatContent(content: JsonValue | undefined): { readonly text: string; readonly thinking: string } {
	if (typeof content === "string") return { text: content, thinking: "" };
	if (!Array.isArray(content)) return { text: "", thinking: "" };
	let text = "";
	let thinking = "";
	for (const p of content) {
		if (typeof p === "string") {
			text += p;
		} else if (isJsonObject(p) && p["type"] === "thinking") {
			const inner = p["thinking"];
			if (typeof inner === "string") {
				thinking += inner;
			} else if (Array.isArray(inner)) {
				for (const item of inner) {
					if (isJsonObject(item) && typeof item["text"] === "string") thinking += item["text"];
				}
			}
		} else if (
			isJsonObject(p) &&
			(p["type"] === undefined || p["type"] === "text" || p["type"] === "output_text") &&
			typeof p["text"] === "string"
		) {
			text += p["text"];
		}
	}
	return { text, thinking };
}

export class OpenAIChatProvider implements ModelProvider {
	public readonly name: ProviderName = "openai-chat";
	public readonly defaultApiBase: string = "";
	public readonly defaultApiKeyEnv: string = "OPENAI_API_KEY";
	public readonly imagePart = "an image_url part";

	public user(parts: readonly UserInputPart[]): JsonObject {
		if (parts.every((p) => p.type === "input_text")) {
			return {
				role: "user",
				content: parts.map((p) => (p.type === "input_text" ? p.text : "")).join(""),
			};
		}
		const content: JsonObject[] = parts.map((p) =>
			p.type === "input_image"
				? { type: "image_url", image_url: { url: p.image_url } }
				: { type: "text", text: p.text },
		);
		return { role: "user", content };
	}

	public note(text: string): JsonObject {
		return { role: "user", content: text };
	}

	public addNote(items: JsonObject[], _cfg: AgentConfig, text: string): void {
		items.push(this.note(text));
	}

	public toolResult(callId: string, output: string): JsonObject {
		return { role: "tool", tool_call_id: callId, content: output };
	}

	public openCalls(items: readonly JsonObject[]): string[] {
		const answered = new Set<string>();
		for (const it of items) {
			if (it["role"] === "tool" && typeof it["tool_call_id"] === "string") {
				answered.add(it["tool_call_id"]);
			}
		}
		const open: string[] = [];
		for (const it of items) {
			if (it["role"] === "assistant" && Array.isArray(it["tool_calls"])) {
				for (const tc of it["tool_calls"]) {
					if (isJsonObject(tc) && typeof tc["id"] === "string" && !answered.has(tc["id"])) {
						open.push(tc["id"]);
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
			if (it["role"] === "assistant" && Array.isArray(it["tool_calls"])) {
				const inserted: JsonObject[] = [];
				for (const tc of it["tool_calls"]) {
					if (isJsonObject(tc) && typeof tc["id"] === "string" && missing.has(tc["id"])) {
						inserted.push({ role: "tool", tool_call_id: tc["id"], content: errorText });
					}
				}
				if (inserted.length > 0) {
					let insertAt = i + 1;
					while (insertAt < items.length && items[insertAt]!["role"] === "tool") {
						insertAt += 1;
					}
					items.splice(insertAt, 0, ...inserted);
					added += inserted.length;
					i = insertAt + inserted.length - 1;
				}
			}
			i += 1;
		}
		return added;
	}

	public digest(resp: NormalizedModelResponse, keepReasoning: boolean): DigestResult {
		const baseMsg: MutableJsonObject = isJsonObject(resp.output)
			? { ...resp.output }
			: { role: "assistant", content: "" };
		if (!keepReasoning) {
			delete baseMsg["reasoning_content"];
			delete baseMsg["reasoning"];
			delete baseMsg["reasoning_details"];
		}
		const calls: ParsedToolCall[] = [];
		if (Array.isArray(baseMsg["tool_calls"])) {
			for (const tc of baseMsg["tool_calls"]) {
				if (!isJsonObject(tc)) continue;
				const fn = isJsonObject(tc["function"]) ? tc["function"] : {};
				calls.push({
					call_id: typeof tc["id"] === "string" ? tc["id"] : "call_0",
					name: typeof fn["name"] === "string" ? fn["name"] : "",
					arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : "{}",
				});
			}
		}
		return {
			items: [baseMsg],
			calls,
			reply: splitChatContent(baseMsg["content"]).text,
		};
	}

	public stripImages(items: JsonObject[]): number {
		let removed = 0;
		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			if (!Array.isArray(it["content"])) continue;
			const next: JsonValue[] = [];
			for (const part of it["content"]) {
				if (isJsonObject(part) && typeof part["type"] === "string" && CHAT_IMAGE_TYPES.has(part["type"])) {
					removed += 1;
					next.push({ type: "text", text: IMAGE_REMOVED_NOTE });
				} else {
					next.push(part);
				}
			}
			items[i] = { ...it, content: next };
		}
		return removed;
	}

	public stripReasoning(items: JsonObject[]): number {
		let removed = 0;
		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			let touched = false;
			const copy: Record<string, JsonValue> = {};
			for (const [k, v] of Object.entries(it)) {
				if (k === "reasoning_content" || k === "reasoning" || k === "reasoning_details") {
					removed += 1;
					touched = true;
				} else if (v !== undefined) {
					copy[k] = v;
				}
			}
			if (touched) {
				items[i] = copy;
			}
		}
		return removed;
	}

	private formatTools(specs: readonly ToolSpec[]): JsonObject[] {
		return specs.map((t) => ({
			type: "function",
			function: {
				name: t.name,
				description: t.description,
				parameters: t.parameters,
			},
		}));
	}

	private buildBody(ctx: ProviderSendContext): JsonObject {
		const { cfg } = ctx;
		const { host, raw, slug } = chatTarget(cfg.api_base, cfg.model);
		const { sendReasoning, fillEmpty } = chatSendsReasoning(cfg.send_reasoning, host, slug, ctx.items);
		const isMistral =
			host.endsWith("mistral.ai") || MISTRAL_PREFIXES.some((p) => slug.startsWith(p));
		const idMap = new Map<string, string>();
		let messages: JsonObject[] = [{ role: "system", content: ctx.prompt }];

		for (const it of normalizeChatImages(
			expandOutgoingImages(ctx.items, this.name, ctx.sessionDir, cfg.image_max_bytes),
		)) {
			const role = it["role"];
			if (role === "assistant") {
				const m: Record<string, JsonValue> = {};
				for (const [k, v] of Object.entries(it)) {
					if (v === undefined) continue;
					if (!sendReasoning && (k === "reasoning_content" || k === "reasoning" || k === "reasoning_details")) {
						continue;
					}
					m[k] = v;
				}
				const hasReasoning = Boolean(m["reasoning_content"] || m["reasoning"] || m["reasoning_details"]);
				const hasTools = Array.isArray(m["tool_calls"]) && m["tool_calls"].length > 0;
				if (!m["content"] && !hasTools && !(sendReasoning && hasReasoning)) {
					continue;
				}
				if (m["content"] === null || m["content"] === undefined) {
					m["content"] = "";
				}
				if (sendReasoning && fillEmpty && hasTools && !("reasoning_content" in m)) {
					m["reasoning_content"] = String(m["reasoning"] ?? "");
				}
				if (isMistral && Array.isArray(m["tool_calls"])) {
					m["tool_calls"] = m["tool_calls"].map((tc) =>
						isJsonObject(tc)
							? { ...tc, id: mistralToolId(String(tc["id"] ?? ""), idMap) }
							: tc,
					);
				}
				messages.push(m);
			} else if (role === "tool") {
				// Gateways that validate tool content as a string reject array content parts;
				// stringify on the outgoing wire copy without mutating the stored transcript.
				const content = typeof it["content"] === "string" ? it["content"] : extractPlainText(it["content"]);
				messages.push(
					isMistral
						? { ...it, content, tool_call_id: mistralToolId(String(it["tool_call_id"] ?? ""), idMap) }
						: { ...it, content },
				);
			} else {
				if (isMistral && role === "user" && messages.at(-1)?.["role"] === "tool") {
					messages.push({ role: "assistant", content: "Done." });
				}
				messages.push(it);
			}
		}

		if (host.includes("openrouter.ai") && (raw.includes("anthropic/") || slug.startsWith("claude-"))) {
			messages = markOpenRouterAnthropicCache(messages);
		}

		const isCloud = cloudEndpoint(cfg.api_base, this.name) !== null;
		const body: Record<string, JsonValue> = {
			model: isCloud ? cfg.model : deploymentName(cfg.model, cfg.accounts),
			messages,
			tools: this.formatTools(ctx.tools),
			stream: cfg.stream,
		};
		if (cfg.stream && !ctx.noStreamOptions) {
			body["stream_options"] = { include_usage: true };
		}
		if (cfg.max_output_tokens !== null) {
			const maxKey = /^(?:o1|o3|o4|gpt-5|gpt-6)/.test(slug) ? "max_completion_tokens" : "max_tokens";
			body[maxKey] = cfg.max_output_tokens;
		}
		Object.assign(body, chatEffortFields(cfg.reasoning_effort, host, slug));
		if (cfg.request_extra) {
			Object.assign(body, cfg.request_extra);
			if (isCloud) body["model"] = cfg.model;
		}
		return body;
	}

	private parseUsage(rawUsage: JsonValue | undefined): NormalizedModelResponse["usage"] {
		if (!isJsonObject(rawUsage)) return null;
		const u = rawUsage;
		const promptTokens = finiteNumber(u["prompt_tokens"]);
		const completionTokens = finiteNumber(u["completion_tokens"]);
		const cost = finiteNumber(u["cost"]);
		if (promptTokens === null && completionTokens === null && cost === null) return null;
		const pDetails = isJsonObject(u["prompt_tokens_details"]) ? u["prompt_tokens_details"] : {};
		const cDetails = isJsonObject(u["completion_tokens_details"]) ? u["completion_tokens_details"] : {};
		const cached = finiteNumber(pDetails["cached_tokens"]) ?? finiteNumber(u["prompt_cache_hit_tokens"]) ?? 0;
		const written = finiteNumber(pDetails["cache_write_tokens"]) ?? 0;
		return {
			input_tokens: promptTokens ?? 0,
			input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
			output_tokens: completionTokens ?? 0,
			output_tokens_details: {
				reasoning_tokens: finiteNumber(cDetails["reasoning_tokens"]) ?? 0,
			},
			...(cost !== null ? { cost_usd: cost } : {}),
		};
	}

	public async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		if (!ctx.cfg.api_base) {
			throw new HTTPStatusError(
				400,
				JSON.stringify({
					error: { message: "openai-chat needs api_base, e.g. https://openrouter.ai/api/v1" },
				}),
			);
		}
		const url = `${ctx.cfg.api_base.replace(/\/+$/, "")}/chat/completions`;
		const cloud = cloudEndpoint(ctx.cfg.api_base, this.name);
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (ctx.token) {
			headers["Authorization"] = `Bearer ${ctx.token}`;
		}
		if (cloud?.service === "vertex" && ctx.credentialKind === "google" && ctx.googleQuotaProject) {
			headers["x-goog-user-project"] = ctx.googleQuotaProject;
		}
		let openRouter = false;
		try {
			openRouter = new URL(ctx.cfg.api_base).hostname.toLowerCase().includes("openrouter.ai");
		} catch {
			openRouter = ctx.cfg.api_base.toLowerCase().includes("openrouter.ai");
		}
		if (ctx.cfg.prompt_cache_key && ctx.sessionId && openRouter) {
			headers["x-session-id"] = sessionUuid(ctx.sessionId);
		}

		const requestHeaders = withDefaultUserAgent(headers);
		const attemptPost = async (): Promise<Response> => {
			const body = this.buildBody(ctx);
			ctx.recordSending(body, "messages");
			return await proxyFetch(url, {
				...(cloud ? { redirect: "error" as const } : {}),
				method: "POST",
				headers: requestHeaders,
				body: JSON.stringify(body),
				signal: ctx.signal,
			});
		};

		let resp = await attemptPost();
		if (!resp.ok) {
			const errBody = await responseErrorBody(resp, ctx.token);
			if (resp.status === 400 && errBody.includes("stream_options") && !ctx.noStreamOptions) {
				ctx.recordAttemptFailure(new HTTPStatusError(resp.status, errBody, parseRetryAfter(resp.headers)));
				ctx.setNoStreamOptions();
				resp = await attemptPost();
				if (!resp.ok) {
					throw new HTTPStatusError(
						resp.status,
						await responseErrorBody(resp, ctx.token),
						parseRetryAfter(resp.headers),
					);
				}
			} else {
				throw new HTTPStatusError(resp.status, errBody, parseRetryAfter(resp.headers));
			}
		}

		const ctype = resp.headers.get("content-type") ?? "";
		if ((ctype.includes("event-stream") || (ctx.cfg.stream && !ctype.includes("json"))) && resp.body) {
			return await this.readChatStream(resp.body, ctx);
		}
		const data: unknown = await resp.json();
		if (!isJsonObject(data)) {
			throw new StreamInterrupted("Chat API returned a non-object JSON payload");
		}
		if (data["error"]) {
			const errObj = isJsonObject(data["error"]) ? data["error"] : { message: String(data["error"]) };
			throw new StreamFailure(
				typeof errObj["code"] === "string" ? errObj["code"] : null,
				JSON.stringify({ error: errObj }),
			);
		}
		const choices = Array.isArray(data["choices"]) ? data["choices"] : [];
		const choice = isJsonObject(choices[0]) ? choices[0] : null;
		if (!choice || !isJsonObject(choice["message"]) || typeof choice["finish_reason"] !== "string") {
			throw new StreamInterrupted("Chat API returned an unfinished response");
		}
		const msg = choice["message"];
		const { text, thinking } = splitChatContent(msg["content"]);
		const outMsg: Record<string, JsonValue> = {
			role: "assistant",
			content: text,
		};
		if (Array.isArray(msg["tool_calls"])) outMsg["tool_calls"] = msg["tool_calls"];
		const reasoningText = pickReasoningText(msg, thinking);
		if (reasoningText || typeof msg["reasoning_content"] === "string" || typeof msg["reasoning"] === "string") {
			outMsg["reasoning_content"] = reasoningText;
		}
		if (Array.isArray(msg["reasoning_details"])) {
			outMsg["reasoning_details"] = msg["reasoning_details"];
		}
		const finish = choice["finish_reason"];
		const refused = Boolean(msg["refusal"]) || finish === "content_filter";
		return {
			output: outMsg,
			usage: this.parseUsage(data["usage"]),
			model: typeof data["model"] === "string" ? data["model"] : null,
			status: finish === "length" ? "incomplete" : "completed",
			refusal: refused ? { type: "refusal" } : null,
			incomplete_details: finish === "length" ? { reason: "length" } : null,
		};
	}

	private async readChatStream(
		stream: ReadableStream<Uint8Array>,
		ctx: ProviderSendContext,
	): Promise<NormalizedModelResponse> {
		let content = "";
		let reasoning = "";
		let model: string | null = null;
		let finish: string | null = null;
		let usage: MutableJsonObject | undefined;
		let done = false;
		let startedReasoning = false;
		let refused = false;
		const reasoningDetails: JsonObject[] = [];
		const calls = new Map<
			number,
			{ id: string | null; type: "function"; function: { name: string; arguments: string }; extra: Record<string, JsonValue> }
		>();

		for await (const { data, touch } of iterModelSse(stream, ctx)) {
			if (data.trim() === "[DONE]") {
				done = true;
				break;
			}
			let chunk: unknown;
			try {
				chunk = JSON.parse(data);
			} catch {
				continue;
			}
			if (!isJsonObject(chunk)) continue;
			if (chunk["error"]) {
				const errObj = isJsonObject(chunk["error"]) ? chunk["error"] : { message: String(chunk["error"]) };
				throw new StreamFailure(
					typeof errObj["code"] === "string" ? errObj["code"] : null,
					JSON.stringify({ error: errObj }),
				);
			}
			if (typeof chunk["model"] === "string") model = chunk["model"];
			if (isJsonObject(chunk["usage"])) {
				for (const [k, v] of Object.entries(chunk["usage"])) {
					if (v !== null && v !== undefined) {
						touch();
						usage ??= {};
						usage[k] = v;
					}
				}
			}
			const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
			for (const c of choices) {
				if (!isJsonObject(c) || (c["index"] !== undefined && c["index"] !== 0)) continue;
				const delta = isJsonObject(c["delta"]) ? c["delta"] : {};
				if (delta["refusal"]) refused = true;
				if (Array.isArray(delta["reasoning_details"])) {
					mergeReasoningDetails(reasoningDetails, delta["reasoning_details"]);
				}
				const { text: cText, thinking: cThinking } = splitChatContent(delta["content"]);
				const rPiece = pickReasoningText(delta, cThinking);
				if (cText || rPiece || delta["refusal"] || c["finish_reason"] ||
					(Array.isArray(delta["reasoning_details"]) && delta["reasoning_details"].length > 0) ||
					(Array.isArray(delta["tool_calls"]) && delta["tool_calls"].length > 0)) {
					touch();
				}
				if (rPiece.length > 0) {
					if (!startedReasoning) {
						startedReasoning = true;
						ctx.onStream({ kind: "response.reasoning_summary_part.added" });
					}
					reasoning += rPiece;
					ctx.onStream({ kind: "response.reasoning_summary_text.delta", delta: rPiece });
				}
				if (cText.length > 0) {
					content += cText;
					ctx.onStream({ kind: "response.output_text.delta", delta: cText });
				}
				if (Array.isArray(delta["tool_calls"])) {
					for (const tc of delta["tool_calls"]) {
						if (!isJsonObject(tc)) continue;
						const idx = typeof tc["index"] === "number" ? tc["index"] : calls.size;
						let slot = calls.get(idx);
						if (!slot) {
							slot = { id: null, type: "function", function: { name: "", arguments: "" }, extra: {} };
							calls.set(idx, slot);
						}
						if (typeof tc["id"] === "string") slot.id = tc["id"];
						if (isJsonObject(tc["function"])) {
							if (typeof tc["function"]["name"] === "string") slot.function.name += tc["function"]["name"];
							if (typeof tc["function"]["arguments"] === "string") {
								slot.function.arguments += tc["function"]["arguments"];
							}
						}
						for (const [k, v] of Object.entries(tc)) {
							if (k !== "index" && k !== "id" && k !== "type" && k !== "function" && v != null) {
								const previous = slot.extra[k];
								slot.extra[k] = isJsonObject(previous) && isJsonObject(v) ? { ...previous, ...v } : v;
							}
						}
					}
				}
				if (typeof c["finish_reason"] === "string") {
					finish = c["finish_reason"];
				}
			}
		}

		if (!done && finish === null) {
			throw new StreamInterrupted("the stream ended before its final chunk");
		}
		if (startedReasoning) {
			ctx.onStream({ kind: "response.reasoning_summary_part.done" });
		}
		ctx.onStream({ kind: "response.output_item.done" });
		ctx.onStream({ kind: "response.completed" });

		const outMsg: Record<string, JsonValue> = {
			role: "assistant",
			content: content || (calls.size > 0 ? "" : null),
		};
		if (calls.size > 0) {
			outMsg["tool_calls"] = [...calls.entries()]
				.sort((a, b) => a[0] - b[0])
				.map(([, slot], n) => ({
					id: slot.id ?? `call_${n}`,
					type: "function",
					function: slot.function,
					...slot.extra,
				}));
		}
		if (reasoning) {
			outMsg["reasoning_content"] = reasoning;
		}
		if (reasoningDetails.length > 0) {
			outMsg["reasoning_details"] = reasoningDetails;
		}
		return {
			output: outMsg,
			usage: this.parseUsage(usage),
			model,
			status: finish === "length" ? "incomplete" : "completed",
			refusal: refused || finish === "content_filter" ? { type: "refusal" } : null,
			incomplete_details: finish === "length" ? { reason: "length" } : null,
		};
	}
}

const REASONING_DELTA_KEYS = new Set(["text", "summary", "data", "signature"]);

function mergeReasoningDetails(details: JsonObject[], deltas: readonly JsonValue[]): void {
	for (const delta of deltas) {
		if (!isJsonObject(delta)) continue;
		const index = delta["index"];
		const previous = typeof index === "number" ? details[index] : undefined;
		if (!previous || previous["type"] !== delta["type"] || typeof index !== "number") {
			details.push(delta);
			continue;
		}
		const merged: MutableJsonObject = { ...previous };
		for (const [key, value] of Object.entries(delta)) {
			if (typeof value === "string" && REASONING_DELTA_KEYS.has(key)) {
				merged[key] = String(previous[key] ?? "") + value;
			} else if (value != null) {
				merged[key] = value;
			}
		}
		details[index] = merged;
	}
}
