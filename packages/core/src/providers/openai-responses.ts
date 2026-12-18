import { cloudEndpoint } from "../cloud-presets.js";
import { expandOutgoingImages } from "../image-files.js";
import { proxyFetch, resolveProxyForUrl } from "../proxy.js";
import { ProxiedWebSocket, type WebSocketLike } from "../ws-proxy.js";
import {
	CancelledError,
	deploymentName,
	finiteNumber,
	HTTPStatusError,
	IMAGE_REMOVED_NOTE,
	createStreamStallWatchdog,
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
	type NormalizedModelResponse,
	type ParsedToolCall,
	type UserInputPart,
} from "../types.js";

function sessionCacheKey(sessionId: string): string {
	return /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(sessionId)
		? sessionUuid(sessionId) : sessionId;
}

function extractOutputText(parts: JsonValue | undefined): string {
	if (typeof parts === "string") return parts;
	if (!Array.isArray(parts)) return "";
	let out = "";
	for (const p of parts) {
		if (isJsonObject(p) && (p["type"] === "text" || p["type"] === "output_text") && typeof p["text"] === "string") {
			out += p["text"];
		}
	}
	return out;
}

const UNSENT_ID_TYPES = new Set(["message", "reasoning", "function_call"]);

class WebSocketConnectError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "WebSocketConnectError";
	}
}

function sendableItems(items: readonly JsonObject[]): JsonObject[] {
	const out: JsonObject[] = [];
	for (const it of items) {
		if (it["type"] === "reasoning" && !it["encrypted_content"]) {
			continue;
		}
		if (typeof it["type"] === "string" && UNSENT_ID_TYPES.has(it["type"]) && "id" in it) {
			const copy: Record<string, JsonValue> = {};
			for (const [k, v] of Object.entries(it)) {
				if (k !== "id" && v !== undefined) {
					copy[k] = v;
				}
			}
			out.push(copy);
		} else {
			out.push(it);
		}
	}
	return out;
}

function parseResponsesUsage(rawUsage: JsonValue | undefined): NormalizedModelResponse["usage"] {
	if (!isJsonObject(rawUsage)) return null;
	const u = rawUsage;
	const inp = finiteNumber(u["input_tokens"]);
	const out = finiteNumber(u["output_tokens"]);
	const cost = finiteNumber(u["cost_usd"]);
	if (inp === null && out === null && cost === null) return null;
	const inpDetails = isJsonObject(u["input_tokens_details"]) ? u["input_tokens_details"] : {};
	const outDetails = isJsonObject(u["output_tokens_details"]) ? u["output_tokens_details"] : {};
	return {
		input_tokens: inp ?? 0,
		input_tokens_details: {
			cached_tokens: finiteNumber(inpDetails["cached_tokens"]) ?? 0,
			cache_write_tokens: finiteNumber(inpDetails["cache_write_tokens"]) ?? 0,
		},
		output_tokens: out ?? 0,
		output_tokens_details: {
			reasoning_tokens: finiteNumber(outDetails["reasoning_tokens"]) ?? 0,
		},
		...(cost !== null ? { cost_usd: cost } : {}),
	};
}

function isReplyEvent(kind: string): boolean {
	return kind.startsWith("response.") && (
		kind === "response.created" || kind === "response.completed" || kind === "response.incomplete" ||
		kind.endsWith(".added") || kind.endsWith(".delta") || kind.endsWith(".done")
	);
}

function normalizeFinalResponse(
	finalObj: JsonObject,
	items: ReadonlyMap<number, JsonObject> = new Map(),
	fallbackId?: string,
): NormalizedModelResponse {
	const status = finalObj["status"];
	if (status !== "completed" && status !== "incomplete") {
		throw new StreamInterrupted(`Unfinished response status: ${String(status)}`);
	}
	const output = new Map<number, JsonObject>();
	const finalItems = Array.isArray(finalObj["output"]) ? finalObj["output"] : [];
	for (const [index, item] of finalItems.entries()) {
		if (isJsonObject(item)) output.set(index, item);
	}
	for (const [index, item] of items) {
		const finalItem = output.get(index);
		if (finalItem) {
			const status = finalItem["status"] ?? item["status"];
			output.set(index, { ...finalItem, ...item, ...(status !== undefined ? { status } : {}) });
		} else {
			output.set(index, item);
		}
	}
	const incompleteDetails = finalObj["incomplete_details"];
	const refused = finalItems.some(hasRefusalPart) || [...items.values()].some(hasRefusalPart);
	const id = typeof finalObj["id"] === "string" && finalObj["id"] ? finalObj["id"] : fallbackId;
	return {
		output: [...output].sort(([a], [b]) => a - b).map(([, item]) => item),
		usage: parseResponsesUsage(finalObj["usage"]),
		...(id ? { response_id: id } : {}),
		model: typeof finalObj["model"] === "string" ? finalObj["model"] : null,
		status,
		refusal: isJsonObject(finalObj["refusal"]) ? finalObj["refusal"] : refused ? { type: "refusal" } : null,
		incomplete_details: isJsonObject(incompleteDetails) ? incompleteDetails : null,
	};
}

function hasRefusalPart(item: unknown): boolean {
	return isJsonObject(item) && item["type"] === "message" && Array.isArray(item["content"]) &&
		item["content"].some((part) => isJsonObject(part) && part["type"] === "refusal");
}

function terminalEventResponse(
	event: JsonObject,
	items: ReadonlyMap<number, JsonObject>,
	fallbackId?: string,
): NormalizedModelResponse {
	if (!isJsonObject(event["response"])) {
		throw new StreamInterrupted("the stream ended without a final response object");
	}
	return normalizeFinalResponse(event["response"], items, fallbackId);
}

export class OpenAIResponsesProvider implements ModelProvider {
	public readonly name = "openai-responses" as const;
	public readonly defaultApiBase = "https://api.openai.com/v1";
	public readonly defaultApiKeyEnv = "OPENAI_API_KEY";
	public readonly imagePart = "an input_image part";

	public user(parts: readonly UserInputPart[]): JsonObject {
		return { type: "message", role: "user", content: parts as unknown as readonly JsonValue[] };
	}

	public note(text: string): JsonObject {
		return { type: "message", role: "developer", content: [{ type: "input_text", text }] };
	}

	public addNote(items: JsonObject[], _cfg: AgentConfig, text: string): void {
		items.push(this.note(text));
	}

	public toolResult(callId: string, output: string): JsonObject {
		return { type: "function_call_output", call_id: callId, output };
	}

	public openCalls(items: readonly JsonObject[]): string[] {
		const answered = new Set<string>();
		for (const it of items) {
			if (it["type"] === "function_call_output" && typeof it["call_id"] === "string") {
				answered.add(it["call_id"]);
			}
		}
		const open: string[] = [];
		for (const it of items) {
			if (
				it["type"] === "function_call" &&
				typeof it["call_id"] === "string" &&
				!answered.has(it["call_id"])
			) {
				open.push(it["call_id"]);
			}
		}
		return open;
	}

	public pairCalls(items: JsonObject[], errorText: string): number {
		const have = new Set<string>();
		for (const it of items) {
			if (it["type"] === "function_call_output" && typeof it["call_id"] === "string") {
				have.add(it["call_id"]);
			}
		}
		const out: JsonObject[] = [];
		let pending: string[] = [];
		let added = 0;
		for (const it of [...items, {} as JsonObject]) {
			const isCallOrOut = it["type"] === "function_call" || it["type"] === "function_call_output";
			if (pending.length > 0 && !isCallOrOut) {
				for (const cid of pending) {
					out.push({ type: "function_call_output", call_id: cid, output: errorText });
				}
				added += pending.length;
				pending = [];
			}
			if (Object.keys(it).length > 0) {
				out.push(it);
			}
			if (
				it["type"] === "function_call" &&
				typeof it["call_id"] === "string" &&
				!have.has(it["call_id"])
			) {
				pending.push(it["call_id"]);
			}
		}
		items.splice(0, items.length, ...out);
		return added;
	}

	public digest(resp: NormalizedModelResponse, keepReasoning: boolean): DigestResult {
		const rawOut = Array.isArray(resp.output) ? resp.output : [];
		const kept: JsonObject[] = [];
		const calls: ParsedToolCall[] = [];
		let text = "";

		for (const it of rawOut) {
			const typ = it["type"];
			if (typ === "reasoning") {
				if (keepReasoning && it["encrypted_content"]) {
					const picked: Record<string, JsonValue> = {};
					for (const k of ["type", "id", "summary", "encrypted_content", "content"]) {
						if (it[k] !== undefined) picked[k] = it[k] as JsonValue;
					}
					kept.push(picked);
				}
			} else if (typ === "message" && it["role"] === "user") {
				kept.push(it);
			} else if (typ === "message") {
				kept.push({
					type: "message",
					role: typeof it["role"] === "string" ? it["role"] : "assistant",
					id: it["id"] ?? null,
					content: Array.isArray(it["content"]) ? it["content"] : [],
				});
				text += extractOutputText(it["content"]);
			} else if (typ === "function_call") {
				// Upstream runtime/providers.py:258-263 keeps every function_call in kept and calls.
				const picked: Record<string, JsonValue> = {};
				for (const k of ["type", "id", "call_id", "name", "arguments"]) {
					if (it[k] !== undefined) picked[k] = it[k] as JsonValue;
				}
				kept.push(picked);
				calls.push({
					call_id: typeof it["call_id"] === "string" ? it["call_id"] : "",
					name: typeof it["name"] === "string" ? it["name"] : "",
					arguments: typeof it["arguments"] === "string" && it["arguments"] ? it["arguments"] : "{}",
				});
			} else {
				kept.push(it);
			}
		}
		return { items: kept, calls, reply: text };
	}

	public stripImages(items: JsonObject[]): number {
		let removed = 0;
		for (let i = 0; i < items.length; i += 1) {
			const it = items[i]!;
			if (!Array.isArray(it["content"])) continue;
			const nextContent: JsonValue[] = [];
			for (const part of it["content"]) {
				if (isJsonObject(part) && part["type"] === "input_image") {
					removed += 1;
					nextContent.push({ type: "input_text", text: IMAGE_REMOVED_NOTE });
				} else {
					nextContent.push(part);
				}
			}
			items[i] = { ...it, content: nextContent };
		}
		return removed;
	}

	public stripReasoning(items: JsonObject[]): number {
		const kept = items.filter((it) => it["type"] !== "reasoning");
		const removed = items.length - kept.length;
		items.splice(0, items.length, ...kept);
		return removed;
	}

	private buildBody(ctx: ProviderSendContext): JsonObject {
		const { cfg } = ctx;
		const isPlan = ctx.credentialKind === "chatgpt";
		const reasoning: Record<string, JsonValue> = { effort: cfg.reasoning_effort };
		if (cfg.reasoning_summary) {
			reasoning["summary"] = cfg.reasoning_summary;
		}
		const body: Record<string, JsonValue> = {
			model: cloudEndpoint(cfg.api_base, this.name) ? cfg.model : deploymentName(cfg.model, cfg.accounts),
			instructions: ctx.prompt,
			input: sendableItems(expandOutgoingImages(ctx.items, this.name, ctx.sessionDir, cfg.image_max_bytes)),
			tools: ctx.tools as unknown as readonly JsonValue[],
			parallel_tool_calls: cfg.parallel_tool_calls,
			reasoning,
			store: false,
			include: ["reasoning.encrypted_content"],
			stream: cfg.stream || isPlan,
		};
		if (cfg.service_tier != null) {
			body["service_tier"] = cfg.service_tier;
		}
		if (cfg.prompt_cache_key) {
			body["prompt_cache_key"] = sessionCacheKey(ctx.sessionId);
		}
		if (cfg.max_output_tokens !== null && !isPlan) {
			body["max_output_tokens"] = cfg.max_output_tokens;
		}
		return body;
	}

	private isSteerable(ctx: ProviderSendContext): boolean {
		const setting = ctx.cfg.mid_turn_steering;
		if (cloudEndpoint(ctx.cfg.api_base, this.name) || setting === false || !ctx.steerable || ctx.wsDisabled) {
			return false;
		}
		if (setting === true) {
			return true;
		}
		try {
			const host = new URL(ctx.cfg.api_base).hostname.toLowerCase();
			const slug = (ctx.cfg.model.split("/").at(-1) ?? "").toLowerCase();
			return host === "api.openai.com" && /^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/.test(slug);
		} catch {
			return false;
		}
	}

	public async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		const body = this.buildBody(ctx);
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (ctx.token) {
			headers["Authorization"] = `Bearer ${ctx.token}`;
		}
		if (ctx.cfg.prompt_cache_key) {
			headers["session_id"] = sessionCacheKey(ctx.sessionId);
		}
		const baseUrl = (ctx.cfg.api_base || this.defaultApiBase).replace(/\/+$/, "");
		const url = `${baseUrl}/responses`;

		const requestHeaders = withDefaultUserAgent(headers);
		if (this.isSteerable(ctx)) {
			let parsedWsUrl: URL | null = null;
			try {
				parsedWsUrl = new URL(url.startsWith("http") ? `ws${url.slice(4)}` : url);
			} catch {
				parsedWsUrl = null;
			}
			const wsProxy = parsedWsUrl ? resolveProxyForUrl(parsedWsUrl) : null;
			ctx.setTransport?.("websocket");
			const { stream: _stream, background: _background, ...payload } = body;
			const wsBody: JsonObject = { type: "response.create", ...payload };
			ctx.recordSending(wsBody, "input");
			try {
				return await this.sendWebSocket(ctx, url, requestHeaders, wsBody, wsProxy);
			} catch (err) {
				if (ctx.signal.aborted || err instanceof CancelledError) {
					throw err;
				}
				// Fall back immediately only on handshake refusal or connect failure.
				if (err instanceof HTTPStatusError) {
					if (err.status === 401 || err.status === 429 || err.status >= 500) {
						throw err;
					}
					ctx.recordAttemptFailure(err);
					ctx.fallbackHttp(`WebSocket mode refused (HTTP ${err.status}).`);
				} else if (err instanceof WebSocketConnectError) {
					ctx.recordAttemptFailure(err);
					ctx.fallbackHttp(`WebSocket connection failed (${err.message}).`);
				} else {
					throw err;
				}
			}
		}

		ctx.setTransport?.("http");
		ctx.resetResponseStarted?.();
		ctx.recordSending(body, "input");
		const resp = await proxyFetch(url, {
			...(cloudEndpoint(ctx.cfg.api_base, this.name) || ctx.credentialKind === "chatgpt"
				? { redirect: "error" as const }
				: {}),
			method: "POST",
			headers: requestHeaders,
			body: JSON.stringify(body),
			signal: ctx.signal,
		});
		if (!resp.ok) {
			throw new HTTPStatusError(
				resp.status,
				await responseErrorBody(resp, ctx.token),
				parseRetryAfter(resp.headers),
			);
		}
		ctx.markResponseStarted?.();
		const ctype = resp.headers.get("content-type") ?? "";
		if ((ctype.includes("event-stream") || (body["stream"] === true && !ctype.includes("json"))) && resp.body) {
			return await this.readSseResponse(resp.body, resp.headers, ctx);
		}
		const jsonRaw: unknown = await resp.json();
		if (!isJsonObject(jsonRaw)) {
			throw new StreamInterrupted("API returned a non-object JSON payload");
		}
		if (jsonRaw["error"]) {
			const errObj = isJsonObject(jsonRaw["error"])
				? jsonRaw["error"]
				: { message: String(jsonRaw["error"]) };
			throw new StreamFailure(
				typeof errObj["code"] === "string" ? errObj["code"] : null,
				JSON.stringify({ error: errObj }),
			);
		}
		return normalizeFinalResponse(jsonRaw);
	}

	private async readSseResponse(
		stream: ReadableStream<Uint8Array>,
		headers: Headers,
		ctx: ProviderSendContext,
	): Promise<NormalizedModelResponse> {
		const collected = new Map<number, JsonObject>();
		for await (const { event, data, touch } of iterModelSse(stream, ctx)) {
			if (data.trim() === "[DONE]") {
				break;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(data);
			} catch {
				continue;
			}
			if (!isJsonObject(parsed)) continue;
			const kind = typeof parsed["type"] === "string" ? parsed["type"] : (event ?? "");
			if (isReplyEvent(kind)) touch();
			this.forwardStreamEvent(ctx, kind, parsed);
			if (kind === "response.output_item.done" && isJsonObject(parsed["item"])) {
				const idx = typeof parsed["output_index"] === "number" ? parsed["output_index"] : collected.size;
				collected.set(idx, parsed["item"]);
			} else if (kind === "response.completed" || kind === "response.incomplete") {
				return terminalEventResponse(parsed, collected);
			} else if (kind === "response.failed") {
				const respObj = isJsonObject(parsed["response"]) ? parsed["response"] : {};
				const errObj = isJsonObject(respObj["error"]) ? respObj["error"] : {};
				const errCode = typeof errObj["code"] === "string"
					? errObj["code"]
					: typeof errObj["type"] === "string"
						? errObj["type"]
						: null;
				throw new StreamFailure(
					errCode,
					JSON.stringify({ error: errObj }),
					parseRetryAfter(headers),
				);
			} else if (kind === "error") {
				const errObj = isJsonObject(parsed["error"]) ? parsed["error"] : parsed;
				const errCode = typeof errObj["code"] === "string"
					? errObj["code"]
					: typeof errObj["type"] === "string" && errObj !== parsed
						? errObj["type"]
						: null;
				throw new StreamFailure(
					errCode,
					data,
					parseRetryAfter(headers),
				);
			}
		}
		throw new StreamInterrupted("the stream ended before response.completed");
	}

	private forwardStreamEvent(ctx: ProviderSendContext, kind: string, parsed: JsonObject): void {
		if (kind === "response.output_text.delta" && typeof parsed["delta"] === "string") {
			ctx.onStream({ kind: "response.output_text.delta", delta: parsed["delta"] });
		} else if (kind === "response.reasoning_summary_part.added") {
			ctx.onStream({ kind: "response.reasoning_summary_part.added" });
		} else if (kind === "response.reasoning_summary_text.delta" && typeof parsed["delta"] === "string") {
			ctx.onStream({ kind: "response.reasoning_summary_text.delta", delta: parsed["delta"] });
		} else if (kind === "response.reasoning_summary_part.done") {
			ctx.onStream({ kind: "response.reasoning_summary_part.done" });
		} else if (kind === "response.output_item.done") {
			ctx.onStream({
				kind: "response.output_item.done",
				...(isJsonObject(parsed["item"]) ? { item: parsed["item"] } : {}),
			});
		} else if (kind === "response.completed") {
			ctx.onStream({ kind: "response.completed" });
		} else {
			ctx.onStream({ kind: "other", eventType: kind, raw: parsed });
		}
	}

	private async sendWebSocket(
		ctx: ProviderSendContext,
		httpUrl: string,
		headers: Record<string, string>,
		body: JsonObject,
		proxyUrl: URL | null = null,
	): Promise<NormalizedModelResponse> {
		const wsUrl = httpUrl.startsWith("http") ? `ws${httpUrl.slice(4)}` : httpUrl;
		const watchdog = createStreamStallWatchdog(ctx.cfg.stream_idle_timeout_ms, ctx.signal);
		return await new Promise<NormalizedModelResponse>((resolve, reject) => {
			let settled = false;
			let open = true;
			let connected = false;
			let currentRespId: string | null = null;
			const pendingSteer: string[] = [];
			const acceptedSteer: string[] = [];
			const earlySteer: string[] = [];
			const output: JsonObject[] = [];
			const consumedSteer: string[] = [];
			const chainItems = new Map<number, JsonObject>();
			const completedWithUsage = new Map<string, boolean>();
			let lastFinal: NormalizedModelResponse | null = null;
			let streaming = true;
			let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

			// Use HTTP(S) CONNECT tunneling when a proxy is configured, otherwise Node 22+ global WebSocket.
			const ws: WebSocketLike = proxyUrl
				? new ProxiedWebSocket(wsUrl, headers, proxyUrl, watchdog.signal)
				: (new WebSocket(wsUrl, { headers } as unknown as string[]) as unknown as WebSocketLike);

			const cleanup = () => {
				open = false;
				clearTimeout(handshakeTimer);
				ctx.registerSteer(null);
				watchdog.signal.removeEventListener("abort", onAbort);
				try {
					ws.close();
				} catch {
					// Ignore close error.
				}
			};

			const fail = (err: Error) => {
				if (settled) return;
				settled = true;
				try {
					if (lastFinal) ctx.accountIntermediate(lastFinal);
					reject(err);
				} catch (accountError) {
					reject(accountError);
				} finally {
					cleanup();
				}
			};

			const onAbort = () => fail(watchdog.signal.reason);
			if (watchdog.signal.aborted) {
				onAbort();
				return;
			}
			watchdog.signal.addEventListener("abort", onAbort, { once: true });
			const timeoutMs = Math.min(Math.max(10, ctx.cfg.stream_idle_timeout_ms), 15_000);
			handshakeTimer = setTimeout(() => fail(new WebSocketConnectError(`WebSocket idle for ${timeoutMs}ms`)), timeoutMs);

			const sendSteerNow = (text: string): boolean => {
				try {
					ws.send(
						JSON.stringify({
							type: "response.steer",
							previous_response_id: currentRespId,
							input: text,
						}),
					);
					pendingSteer.push(text);
					return true;
				} catch {
					return false;
				}
			};

			ctx.registerSteer((text: string) => {
				if (!open) return false;
				if (currentRespId === null) {
					earlySteer.push(text);
					return true;
				}
				return sendSteerNow(text);
			});

			ws.addEventListener("open", () => {
				if (settled) return;
				connected = true;
				ctx.markResponseStarted?.();
				clearTimeout(handshakeTimer);
				try {
					ws.send(JSON.stringify(body));
				} catch (err) {
					fail(
						new StreamInterrupted(
							`the WebSocket closed before the response finished (${err instanceof Error ? err.message : String(err)})`,
						),
					);
				}
			});

			ws.addEventListener("error", (ev) => {
				const rawErr = ev && typeof ev === "object" && "error" in ev ? ev.error : undefined;
				if (!connected && rawErr instanceof HTTPStatusError) {
					fail(rawErr);
					return;
				}
				const detail =
					rawErr instanceof Error
						? rawErr.message
						: ev && typeof ev === "object" && "message" in ev && typeof ev.message === "string" && ev.message
							? ev.message
							: "WebSocket transport error";
				fail(
					connected
						? new StreamInterrupted(`the WebSocket closed before the response finished (${detail})`)
						: new WebSocketConnectError(detail),
				);
			});

			ws.addEventListener("close", () => {
				if (!settled) {
					fail(
						connected
							? new StreamInterrupted("the WebSocket closed before the response finished")
							: new WebSocketConnectError("the WebSocket closed before opening"),
					);
				}
			});

			ws.addEventListener("message", (ev) => {
				if (settled) return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(String(ev.data));
				} catch {
					return;
				}
				if (!isJsonObject(parsed)) return;
				const kind = typeof parsed["type"] === "string" ? parsed["type"] : "";
				if (isReplyEvent(kind)) watchdog.touch();
				let ended = false;

				if (kind === "response.steer.accepted") {
					const taken = pendingSteer.shift();
					if (taken !== undefined) acceptedSteer.push(taken);
				} else if (kind === "response.steer.failed") {
					pendingSteer.shift();
				} else {
					if (kind === "response.created") {
						if (currentRespId !== null) {
							for (const steeredText of acceptedSteer) {
								output.push(this.user([{ type: "input_text", text: steeredText }]));
								consumedSteer.push(steeredText);
							}
							acceptedSteer.length = 0;
						}
						const respObj = isJsonObject(parsed["response"]) ? parsed["response"] : {};
						currentRespId = typeof respObj["id"] === "string" ? respObj["id"] : null;
						const queuedEarly = earlySteer.splice(0, earlySteer.length);
						for (const text of queuedEarly) {
							sendSteerNow(text);
						}
						chainItems.clear();
						streaming = true;
					}
					if (kind === "response.completed" || kind === "response.incomplete") {
						try {
							const final = terminalEventResponse(parsed, chainItems, currentRespId ?? undefined);
							const id = final.response_id;
							if (id && completedWithUsage.has(id)) {
								if (final.usage && !completedWithUsage.get(id)) {
									completedWithUsage.set(id, true);
									if (lastFinal?.response_id === id) lastFinal = { ...lastFinal, usage: final.usage };
									else ctx.accountIntermediate(final);
								}
								return;
							}
							if (id) {
								if (completedWithUsage.size >= 256) {
									const oldest = completedWithUsage.keys().next();
									if (!oldest.done) completedWithUsage.delete(oldest.value);
								}
								completedWithUsage.set(id, final.usage !== null);
							}
							if (lastFinal) ctx.accountIntermediate(lastFinal);
							if (Array.isArray(final.output)) output.push(...final.output);
							lastFinal = final;
							streaming = false;
							ended = true;
						} catch (err) {
							fail(err instanceof Error ? err : new StreamInterrupted(String(err)));
							return;
						}
						this.forwardStreamEvent(ctx, kind, parsed);
					} else if (kind === "response.failed" || kind === "error") {
						this.forwardStreamEvent(ctx, kind, parsed);
						const respObj = isJsonObject(parsed["response"]) ? parsed["response"] : {};
						const errObj = isJsonObject(respObj["error"])
							? respObj["error"]
							: isJsonObject(parsed["error"])
								? parsed["error"]
								: parsed;
						fail(
							new StreamFailure(
								typeof errObj["code"] === "string" ? errObj["code"] : null,
								JSON.stringify({ error: errObj }),
							),
						);
						return;
					} else {
						this.forwardStreamEvent(ctx, kind, parsed);
						if (kind === "response.output_item.done" && isJsonObject(parsed["item"])) {
							const idx = typeof parsed["output_index"] === "number" ? parsed["output_index"] : chainItems.size;
							chainItems.set(idx, parsed["item"]);
						}
					}
				}

				if (!streaming && lastFinal && (ended || kind.startsWith("response.steer."))) {
					const lastOut = Array.isArray(lastFinal.output) ? lastFinal.output : [];
					const hasCalls = lastOut.some((it) => it["type"] === "function_call");
					if (lastFinal.refusal || hasCalls || (pendingSteer.length === 0 && acceptedSteer.length === 0)) {
						settled = true;
						cleanup();
						resolve({
							...lastFinal,
							output,
							_steered: consumedSteer,
						});
					}
				}
			});
		}).finally(watchdog.dispose);
	}
}
