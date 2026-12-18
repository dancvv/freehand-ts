import { randomUUID } from "node:crypto";
import { expandOutgoingImages, IMAGE_SNAPSHOT_PREFIX } from "../image-files.js";
import type { ToolSpec } from "../prompt.js";
import { proxyFetch } from "../proxy.js";
import {
	deploymentName,
	finiteNumber,
	HTTPStatusError,
	IMAGE_REMOVED_NOTE,
	iterModelSse,
	parseDataUrl,
	parseRetryAfter,
	StreamFailure,
	StreamInterrupted,
	withDefaultUserAgent,
	type DigestResult,
	type ModelProvider,
	type ProviderSendContext,
} from "./base.js";
import {
	DEFAULT_CONFIG,
	isJsonObject,
	type AgentConfig,
	type JsonObject,
	type JsonValue,
	type NormalizedModelResponse,
	type ReasoningEffort,
	type ParsedToolCall,
	type UserInputPart,
} from "../types.js";

type ThinkingLevel = "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
const lowHigh = ["LOW", "HIGH"] as const;
const throughHigh = ["LOW", "MEDIUM", "HIGH"] as const;
const throughXhigh = ["LOW", "MEDIUM", "HIGH", "XHIGH"] as const;
const thinkingLevels = new Map<string, readonly ThinkingLevel[]>([
	["gemini-4-neon", throughXhigh],
	["gemini-4-hydrogen", throughXhigh],
	["gemini-4-carbon", throughHigh],
	["gemini-4-argon", throughHigh],
	["gemini-3.8-flash", throughHigh],
	["gemini-3.7-flash", throughHigh],
	["gemini-3.6-flash", throughHigh],
	["gemini-3.5-flash", throughHigh],
	["gemini-3.5-flash-lite", throughHigh],
	["gemini-3.1-pro-preview", throughHigh],
	["gemini-3.1-flash-lite", throughHigh],
	["gemini-3-flash-preview", throughHigh],
	["gemini-3-pro-preview", lowHigh],
]);
const thinkingBudgets = new Map<string, { readonly max: number; readonly canDisable: boolean }>([
	["gemini-2.5-pro", { max: 32_768, canDisable: false }],
	["gemini-2.5-flash", { max: 24_576, canDisable: true }],
	["gemini-2.5-flash-lite", { max: 24_576, canDisable: true }],
]);

function geminiThinking(model: string, effort: ReasoningEffort, includeThoughts: boolean): JsonObject | null {
	const off = effort === "off" || effort === "none";
	const levels = thinkingLevels.get(model);
	const budget = thinkingBudgets.get(model);
	if (levels) {
		const level = effort === "max" ? levels.at(-1) : levels.find((value) => value.toLowerCase() === effort);
		if (level) return { includeThoughts, thinkingLevel: level };
	} else if (budget) {
		if (off && budget.canDisable) return { includeThoughts: false, thinkingBudget: 0 };
		if (effort === "high") return { includeThoughts, thinkingBudget: -1 };
		if (effort === "max") return { includeThoughts, thinkingBudget: budget.max };
	} else if (effort === DEFAULT_CONFIG.reasoning_effort) {
		return includeThoughts ? { includeThoughts } : null;
	}
	const supported = levels ? levels.map((value) => value.toLowerCase()).concat("max").join(", ")
		: budget ? (budget.canDisable ? "off, none, high (dynamic), max" : "high (dynamic), max") : "";
	const detail = supported ? " Supported values: " + supported + "."
		: ` This model has no verified GenerateContent thinking mapping in FreeHandTS. The default ${DEFAULT_CONFIG.reasoning_effort} leaves effort to the model.`;
	throw new HTTPStatusError(400, JSON.stringify({ error: {
		message: "Gemini model " + model + " does not support reasoning_effort " + effort + "." + detail,
	} }));
}

const BLOCKED_FINISH_REASONS = new Set([
	"SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT",
]);

function promptBlockReason(value: JsonValue | undefined): string | null {
	const reason = isJsonObject(value) ? value["blockReason"] : null;
	return typeof reason === "string" && reason !== "BLOCK_REASON_UNSPECIFIED" ? reason : null;
}

export class GeminiProvider implements ModelProvider {
	public readonly name = "gemini" as const;
	public readonly defaultApiBase = "https://generativelanguage.googleapis.com/v1beta";
	public readonly defaultApiKeyEnv = "GEMINI_API_KEY";
	public readonly imagePart = "an inlineData part";

	public user(parts: readonly UserInputPart[]): JsonObject {
		const geminiParts: JsonObject[] = [];
		for (const p of parts) {
			if (p.type === "input_image") {
				const parsed = parseDataUrl(p.image_url);
				if (parsed) {
					geminiParts.push({
						inlineData: { mimeType: parsed.mediaType, data: parsed.data },
					});
					continue;
				}
				if (p.image_url) {
					geminiParts.push({
						fileData: { fileUri: p.image_url },
					});
					continue;
				}
			}
			geminiParts.push({ text: p.type === "input_text" ? p.text : "" });
		}
		return { role: "user", parts: geminiParts };
	}

	public note(text: string): JsonObject {
		return { role: "user", parts: [{ text }] };
	}

	public addNote(items: JsonObject[], _cfg: AgentConfig, text: string): void {
		items.push(this.note(text));
	}

	public toolResult(callId: string, output: string): JsonObject {
		const sep = callId.indexOf(":");
		const fnName = sep >= 0 ? callId.slice(0, sep) : "bash";
		return {
			role: "user",
			parts: [
				{
					functionResponse: {
						id: callId,
						name: fnName,
						response: { output },
					},
				},
			],
		};
	}

	public openCalls(items: readonly JsonObject[]): string[] {
		const answered = new Set<string>();
		for (const it of items) {
			if (!Array.isArray(it["parts"])) continue;
			for (const p of it["parts"]) {
				if (isJsonObject(p) && isJsonObject(p["functionResponse"])) {
					const fr = p["functionResponse"];
					const id = typeof fr["id"] === "string" ? fr["id"] : String(fr["name"] ?? "");
					if (id) answered.add(id);
				}
			}
		}
		const open: string[] = [];
		for (const it of items) {
			if (it["role"] !== "model" || !Array.isArray(it["parts"])) continue;
			for (const p of it["parts"]) {
				if (isJsonObject(p) && isJsonObject(p["functionCall"])) {
					const fc = p["functionCall"];
					const id = typeof fc["id"] === "string" ? fc["id"] : String(fc["name"] ?? "");
					if (id && !answered.has(id)) {
						open.push(id);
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
			if (it["role"] === "model" && Array.isArray(it["parts"])) {
				const responses: JsonObject[] = [];
				for (const p of it["parts"]) {
					if (isJsonObject(p) && isJsonObject(p["functionCall"])) {
						const fc = p["functionCall"];
						const id = typeof fc["id"] === "string" ? fc["id"] : String(fc["name"] ?? "bash");
						const name = typeof fc["name"] === "string" ? fc["name"] : "bash";
						if (missing.has(id)) {
							responses.push({
								functionResponse: {
									id,
									name,
									response: { output: errorText, is_error: true },
								},
							});
						}
					}
				}
				if (responses.length > 0) {
					let insertAt = i + 1;
					while (insertAt < items.length) {
						const next = items[insertAt]!;
						const parts = next["parts"];
						if (
							next["role"] !== "user" ||
							!Array.isArray(parts) ||
							parts.length === 0 ||
							!parts.every((part) => isJsonObject(part) && isJsonObject(part["functionResponse"]))
						) {
							break;
						}
						insertAt += 1;
					}
					items.splice(insertAt, 0, { role: "user", parts: responses });
					added += responses.length;
					i = insertAt;
				}
			}
			i += 1;
		}
		return added;
	}

	public digest(resp: NormalizedModelResponse, keepReasoning: boolean): DigestResult {
		const rawParts = Array.isArray(resp.output) ? resp.output : [];
		const keptParts: JsonObject[] = [];
		const calls: ParsedToolCall[] = [];
		let text = "";

		for (const p of rawParts) {
			const isThought = p["thought"] === true;
			if (isThought && !keepReasoning) {
				continue;
			}
			if (isJsonObject(p["functionCall"])) {
				const fc = p["functionCall"];
				const name = typeof fc["name"] === "string" ? fc["name"] : "bash";
				const callId =
					typeof fc["id"] === "string" && fc["id"]
						? fc["id"]
						: `${name}:${randomUUID().slice(0, 8)}`;
				const argsObj = isJsonObject(fc["args"]) ? fc["args"] : {};
				keptParts.push({
					...p,
					functionCall: { ...fc, id: callId, name, args: argsObj },
				});
				calls.push({
					call_id: callId,
					name,
					arguments: JSON.stringify(argsObj),
				});
			} else {
				keptParts.push(p);
				if (!isThought && typeof p["text"] === "string") {
					text += p["text"];
				}
			}
		}

		return {
			items: keptParts.length > 0 ? [{ role: "model", parts: keptParts }] : [],
			calls,
			reply: text,
		};
	}

	public stripImages(items: JsonObject[]): number {
		let removed = 0;
		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			if (!Array.isArray(it["parts"])) continue;
			const nextParts: JsonValue[] = [];
			for (const p of it["parts"]) {
				if (
					isJsonObject(p) &&
					(isJsonObject(p["inlineData"]) ||
						(isJsonObject(p["fileData"]) &&
							typeof p["fileData"]["fileUri"] === "string" &&
							p["fileData"]["fileUri"].startsWith(IMAGE_SNAPSHOT_PREFIX)))
				) {
					removed += 1;
					nextParts.push({ text: IMAGE_REMOVED_NOTE });
				} else {
					nextParts.push(p);
				}
			}
			items[i] = { ...it, parts: nextParts };
		}
		return removed;
	}

	public stripReasoning(items: JsonObject[]): number {
		let removed = 0;
		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			if (!Array.isArray(it["parts"])) continue;
			const nextParts: JsonValue[] = [];
			for (const p of it["parts"]) {
				if (isJsonObject(p) && p["thought"] === true) {
					removed += 1;
					continue;
				}
				if (isJsonObject(p) && ("thoughtSignature" in p || "thought_signature" in p)) {
					const clean: Record<string, JsonValue> = {};
					for (const [k, v] of Object.entries(p)) {
						if (k !== "thoughtSignature" && k !== "thought_signature" && v !== undefined) {
							clean[k] = v;
						}
					}
					removed += 1;
					nextParts.push(clean);
					continue;
				}
				nextParts.push(p);
			}
			items[i] = { ...it, parts: nextParts };
		}
		return removed;
	}

	private formatTools(specs: readonly ToolSpec[]): JsonObject[] {
		return [
			{
				functionDeclarations: specs.map((t) => ({
					name: t.name,
					description: t.description,
					parameters: {
						type: "OBJECT",
						properties: Object.fromEntries(
							Object.entries(t.parameters.properties).map(([k, v]) => [
								k,
								{
									type: v.type.toUpperCase(),
									...(v.description ? { description: v.description } : {}),
								},
							]),
						),
						required: t.parameters.required,
					},
				})),
			},
		];
	}

	public async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		const { cfg } = ctx;
		const baseUrl = (cfg.api_base || this.defaultApiBase).replace(/\/+$/, "");
		const modelSlug = deploymentName(cfg.model, cfg.accounts).replace(/^models\//, "");
		const generationConfig: Record<string, JsonValue> = {};
		if (cfg.max_output_tokens !== null) {
			generationConfig["maxOutputTokens"] = cfg.max_output_tokens;
		}
		const thinking = geminiThinking(modelSlug, cfg.reasoning_effort, Boolean(cfg.reasoning_summary));
		if (thinking) generationConfig["thinkingConfig"] = thinking;

		const body: Record<string, JsonValue> = {
			systemInstruction: { parts: [{ text: ctx.prompt }] },
			contents: expandOutgoingImages(ctx.items, this.name, ctx.sessionDir, cfg.image_max_bytes),
			tools: this.formatTools(ctx.tools),
			...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
		};
		ctx.recordSending(body, "contents");

		const action = cfg.stream ? "streamGenerateContent?alt=sse" : "generateContent";
		const url = `${baseUrl}/models/${encodeURIComponent(modelSlug)}:${action}`;
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (ctx.token) {
			headers["x-goog-api-key"] = ctx.token;
		}

		const resp = await proxyFetch(url, {
			method: "POST",
			headers: withDefaultUserAgent(headers),
			body: JSON.stringify(body),
			signal: ctx.signal,
		});
		if (!resp.ok) {
			throw new HTTPStatusError(resp.status, await resp.text(), parseRetryAfter(resp.headers));
		}

		const ctype = resp.headers.get("content-type") ?? "";
		if (ctype.includes("event-stream") && resp.body) {
			return await this.readGeminiStream(resp.body, modelSlug, ctx);
		}
		const jsonRaw: unknown = await resp.json();
		if (!isJsonObject(jsonRaw)) {
			throw new StreamInterrupted("Gemini returned a non-object JSON payload");
		}
		return this.parseGeminiObject(jsonRaw, modelSlug);
	}

	private parseGeminiUsage(meta: JsonObject | undefined): NormalizedModelResponse["usage"] {
		if (!meta) return null;
		const prompt = finiteNumber(meta["promptTokenCount"]);
		const cached = finiteNumber(meta["cachedContentTokenCount"]);
		const candidates = finiteNumber(meta["candidatesTokenCount"]);
		const thoughts = finiteNumber(meta["thoughtsTokenCount"]);
		if (prompt === null && cached === null && candidates === null && thoughts === null) {
			return null;
		}
		return {
			input_tokens: prompt ?? 0,
			input_tokens_details: { cached_tokens: cached ?? 0, cache_write_tokens: 0 },
			output_tokens: (candidates ?? 0) + (thoughts ?? 0),
			output_tokens_details: { reasoning_tokens: thoughts ?? 0 },
		};
	}

	private parseGeminiObject(data: JsonObject, fallbackModel: string): NormalizedModelResponse {
		if (data["error"]) {
			const errObj = isJsonObject(data["error"]) ? data["error"] : { message: String(data["error"]) };
			throw new StreamFailure(
				typeof errObj["status"] === "string" ? errObj["status"] : null,
				JSON.stringify({ error: errObj }),
			);
		}
		const candidates = Array.isArray(data["candidates"]) ? data["candidates"] : [];
		const first = isJsonObject(candidates[0]) ? candidates[0] : {};
		const finishReason = typeof first["finishReason"] === "string" ? first["finishReason"] : null;
		const content = isJsonObject(first["content"]) ? first["content"] : {};
		const parts = Array.isArray(content["parts"]) ? content["parts"].filter(isJsonObject) : [];
		return this.finishResponse(
			parts,
			typeof data["modelVersion"] === "string" ? data["modelVersion"] : fallbackModel,
			isJsonObject(data["usageMetadata"]) ? data["usageMetadata"] : undefined,
			finishReason,
			promptBlockReason(data["promptFeedback"]),
		);
	}

	private async readGeminiStream(
		stream: ReadableStream<Uint8Array>,
		fallbackModel: string,
		ctx: ProviderSendContext,
	): Promise<NormalizedModelResponse> {
		const parts: JsonObject[] = [];
		let finishReason: string | null = null;
		let blocked: string | null = null;
		let usageMeta: Record<string, JsonValue> | undefined;
		let modelVersion = fallbackModel;
		let startedThought = false;

		for await (const { data, touch } of iterModelSse(stream, ctx)) {
			if (data.trim() === "[DONE]") break;
			let parsed: unknown;
			try {
				parsed = JSON.parse(data);
			} catch {
				continue;
			}
			if (!isJsonObject(parsed)) continue;
			if (parsed["error"]) {
				const errObj = isJsonObject(parsed["error"]) ? parsed["error"] : { message: String(parsed["error"]) };
				throw new StreamFailure(
					typeof errObj["status"] === "string" ? errObj["status"] : null,
					JSON.stringify({ error: errObj }),
				);
			}
			if (typeof parsed["modelVersion"] === "string") {
				modelVersion = parsed["modelVersion"];
			}
			if (isJsonObject(parsed["usageMetadata"])) {
				for (const [k, v] of Object.entries(parsed["usageMetadata"])) {
					if (v !== null && v !== undefined) {
						touch();
						usageMeta ??= {};
						usageMeta[k] = v;
					}
				}
			}
			blocked = promptBlockReason(parsed["promptFeedback"]) ?? blocked;
			const candidates = Array.isArray(parsed["candidates"]) ? parsed["candidates"] : [];
			const first = isJsonObject(candidates[0]) ? candidates[0] : null;
			if (!first) continue;
			if (typeof first["finishReason"] === "string") {
				finishReason = first["finishReason"];
			}
			const content = isJsonObject(first["content"]) ? first["content"] : null;
			const chunkParts = content && Array.isArray(content["parts"]) ? content["parts"] : [];
			if (chunkParts.length > 0 || first["finishReason"]) touch();
			for (const cp of chunkParts) {
				if (!isJsonObject(cp)) continue;
				const hasMeta =
					"thoughtSignature" in cp || "thought_signature" in cp || "functionCall" in cp || "inlineData" in cp;
				if (cp["thought"] === true && typeof cp["text"] === "string") {
					if (!startedThought) {
						startedThought = true;
						ctx.onStream({ kind: "response.reasoning_summary_part.added" });
					}
					ctx.onStream({ kind: "response.reasoning_summary_text.delta", delta: cp["text"] });
					parts.push(cp);
				} else if (typeof cp["text"] === "string" && !hasMeta) {
					if (cp["text"].length > 0) {
						ctx.onStream({ kind: "response.output_text.delta", delta: cp["text"] });
						const prev = parts.at(-1);
						if (
							prev &&
							typeof prev["text"] === "string" &&
							prev["thought"] !== true &&
							!("thoughtSignature" in prev) &&
							!("thought_signature" in prev) &&
							!("functionCall" in prev)
						) {
							parts[parts.length - 1] = { ...prev, text: `${prev["text"]}${cp["text"]}` };
						} else {
							parts.push(cp);
						}
					}
				} else {
					parts.push(cp);
				}
			}
		}

		const response = this.finishResponse(parts, modelVersion, usageMeta, finishReason, blocked);
		if (startedThought) {
			ctx.onStream({ kind: "response.reasoning_summary_part.done" });
		}
		ctx.onStream({ kind: "response.output_item.done" });
		ctx.onStream({ kind: "response.completed" });
		return response;
	}

	private finishResponse(
		parts: JsonObject[],
		model: string,
		usageMeta: JsonObject | undefined,
		finishReason: string | null,
		promptBlock: string | null,
	): NormalizedModelResponse {
		if (!promptBlock && (!finishReason || finishReason === "FINISH_REASON_UNSPECIFIED")) {
			throw new StreamInterrupted("Gemini response ended without a finish reason");
		}
		const refusal = promptBlock ?? (finishReason && BLOCKED_FINISH_REASONS.has(finishReason) ? finishReason : null);
		const incomplete = finishReason === "MAX_TOKENS";
		return {
			output: parts,
			model,
			stop_reason: finishReason ?? refusal,
			status: incomplete ? "incomplete" : "completed",
			refusal: refusal ? { type: "refusal", category: refusal } : null,
			incomplete_details: incomplete ? { reason: "max_tokens" } : null,
			usage: this.parseGeminiUsage(usageMeta),
		};
	}
}
