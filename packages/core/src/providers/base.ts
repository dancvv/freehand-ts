import { execFileSync } from "node:child_process";
import type { ToolSpec } from "../prompt.js";
import {
	isJsonObject,
	type AgentConfig,
	type AgentMeta,
	type CacheKeepaliveWire,
	type JsonObject,
	type NormalizedModelResponse,
	type ParsedToolCall,
	type ProviderName,
	type StreamEvent,
	type UsageDetails,
	type UserInputPart,
} from "../types.js";

export interface SystemProxyConfig {
	readonly httpProxy: string | null;
	readonly httpsProxy: string | null;
	readonly noProxy: string | null;
}

function formatProxyHost(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function parseDarwinSystemProxy(scutilOutput: string): SystemProxyConfig {
	const field = (key: string): string | null => {
		const match = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m").exec(scutilOutput);
		return match?.[1]?.trim() || null;
	};
	const makeUrl = (enableKey: string, hostKey: string, portKey: string): string | null => {
		if (field(enableKey) !== "1") return null;
		const host = field(hostKey);
		const port = field(portKey);
		if (!host || !port || !/^\d+$/.test(port)) return null;
		return `http://${formatProxyHost(host)}:${port}`;
	};
	const httpProxy = makeUrl("HTTPEnable", "HTTPProxy", "HTTPPort");
	const httpsProxy = makeUrl("HTTPSEnable", "HTTPSProxy", "HTTPSPort");
	const exceptions = new Set<string>(["localhost", "127.0.0.1", "::1"]);
	const excBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(scutilOutput);
	if (excBlock?.[1]) {
		for (const line of excBlock[1].split(/\r?\n/)) {
			const item = /^\s*\d+\s*:\s*(.+)$/.exec(line)?.[1]?.trim();
			if (!item || item === "<local>") continue;
			exceptions.add(item);
		}
	}
	return {
		httpProxy,
		httpsProxy,
		noProxy: httpProxy || httpsProxy ? [...exceptions].join(",") : null,
	};
}

let envProxyApplied = false;

export function ensureEnvProxy(): void {
	if (envProxyApplied) return;
	envProxyApplied = true;
	const hasExplicitProxy = Boolean(
		process.env["HTTP_PROXY"]?.trim() ||
		process.env["HTTPS_PROXY"]?.trim() ||
		process.env["http_proxy"]?.trim() ||
		process.env["https_proxy"]?.trim(),
	);
	if (!hasExplicitProxy && process.platform === "darwin" && process.env["FREEHANDTS_NO_SYSTEM_PROXY"] !== "1") {
		try {
			const raw = execFileSync("scutil", ["--proxy"], {
				encoding: "utf8",
				timeout: 500,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const sys = parseDarwinSystemProxy(raw);
			if (sys.httpProxy) process.env["HTTP_PROXY"] = sys.httpProxy;
			if (sys.httpsProxy) process.env["HTTPS_PROXY"] = sys.httpsProxy;
			if (sys.noProxy && !process.env["NO_PROXY"]?.trim() && !process.env["no_proxy"]?.trim()) {
				process.env["NO_PROXY"] = sys.noProxy;
			}
		} catch {
			// Ignore if scutil is unavailable or times out.
		}
	}
	// Do not call Node 24.5+ http.setGlobalProxyFromEnv(): undici's EnvHttpProxyAgent uses
	// CONNECT for plain http:// targets, throws UND_ERR_INVALID_ARG on caller Proxy-Authorization,
	// ignores port-scoped and CIDR NO_PROXY rules (hijacking direct NO_PROXY hops and WebSockets),
	// and forwards x-api-key / x-goog-api-key across cross-origin redirects. All runtime HTTP
	// call sites share proxyFetch() directly across Node 22.12+ and Node 24.x.
}

ensureEnvProxy();

export { CORE_VERSION } from "../runtime-info.js";
// Match the upstream runtime pinned by check-reference independently of npm releases.
export const USER_AGENT = "freehand/0.1.2";

export const IMAGE_REMOVED_NOTE =
	"[harness] an attached image was removed because the API rejected it as invalid image data]";

export function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function withDefaultUserAgent(headers: Readonly<Record<string, string>>): Record<string, string> {
	if (Object.keys(headers).some((key) => key.toLowerCase() === "user-agent")) {
		return { ...headers };
	}
	return { ...headers, "User-Agent": USER_AGENT };
}

export function isValidAnthropicImageSource(
	source: unknown,
): source is
	| { readonly type: "url"; readonly url: string }
	| { readonly type: "base64"; readonly media_type: string; readonly data: string } {
	if (!isJsonObject(source)) return false;
	if (source["type"] === "url") {
		return typeof source["url"] === "string" && source["url"].length > 0;
	}
	if (source["type"] === "base64") {
		return (
			["image/png", "image/jpeg", "image/gif", "image/webp"].includes(String(source["media_type"])) &&
			typeof source["data"] === "string" &&
			source["data"].length > 0
		);
	}
	return false;
}

export async function responseErrorBody(response: Response, token: string | null): Promise<string> {
	const body = await response.text();
	return token ? body.replaceAll(token, "[redacted]").replaceAll(encodeURIComponent(token), "[redacted]") : body;
}

export class HTTPStatusError extends Error {
	public readonly status: number;
	public readonly body: string;
	public readonly retryAfterSec: number | null;

	public constructor(status: number, body: string, retryAfterSec: number | null = null) {
		super(`HTTP ${status}`);
		this.name = "HTTPStatusError";
		this.status = status;
		this.body = body;
		this.retryAfterSec = retryAfterSec ?? parseRetryAfterFromBody(body);
	}
}

export class StreamFailure extends Error {
	public readonly code: string | null;
	public readonly body: string;
	public retryAfterSec: number | null;

	public constructor(code: string | null, body: string, retryAfterSec: number | null = null) {
		super(`${code ?? "error"}: ${body.slice(0, 2000)}`);
		this.name = "StreamFailure";
		this.code = code;
		this.body = body;
		this.retryAfterSec = retryAfterSec;
		if (this.retryAfterSec === null) {
			try {
				const parsed: unknown = JSON.parse(body);
				if (isJsonObject(parsed)) {
					const err = isJsonObject(parsed["error"]) ? parsed["error"] : parsed;
					if (typeof err["retry_after_ms"] === "number") {
						this.retryAfterSec = Math.max(0, err["retry_after_ms"] / 1000);
					}
				}
			} catch {
				// Leave retryAfterSec null.
			}
		}
	}
}

export class StreamInterrupted extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "StreamInterrupted";
	}
}

export class ModelError extends Error {
	public readonly status: number;
	public readonly body: string;
	public readonly code: string | null;
	public retriedSec = 0;

	public constructor(status: number, body: string, code: string | null = extractErrorCode(body)) {
		super(status ? `HTTP ${status}: ${body.slice(0, 2000)}` : body.slice(0, 2000));
		this.name = "ModelError";
		this.status = status;
		this.body = body;
		this.code = code;
	}
}

export class CancelledError extends Error {
	public constructor() {
		super("Turn cancelled");
		this.name = "CancelledError";
	}
}

export class SessionBusyError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "SessionBusyError";
	}
}

export function extractErrorCode(body: string): string | null {
	try {
		let parsed: unknown = JSON.parse(body);
		if (Array.isArray(parsed) && parsed.length > 0) parsed = parsed[0];
		if (!isJsonObject(parsed)) return null;
		const err = parsed["error"];
		if (isJsonObject(err)) {
			if (typeof err["code"] === "string") return err["code"];
			if (typeof err["type"] === "string") return err["type"];
			if (typeof err["status"] === "string") return err["status"];
		}
		if (typeof err === "string") return err;
		if (typeof parsed["code"] === "string") return parsed["code"];
	} catch {
		return null;
	}
	return null;
}

export function parseRetryAfterFromBody(body: string): number | null {
	try {
		let parsed: unknown = JSON.parse(body);
		if (Array.isArray(parsed) && parsed.length > 0) parsed = parsed[0];
		if (!isJsonObject(parsed)) return null;
		const err = isJsonObject(parsed["error"]) ? parsed["error"] : parsed;
		if (typeof err["retry_after_ms"] === "number") {
			return Math.max(0, err["retry_after_ms"] / 1000);
		}
		if (typeof err["retry_after"] === "number") {
			return Math.max(0, err["retry_after"]);
		}
		if (Array.isArray(err["details"])) {
			for (const d of err["details"]) {
				if (isJsonObject(d) && typeof d["retryDelay"] === "string") {
					const m = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(d["retryDelay"].trim());
					if (m?.[1]) {
						const v = Number(m[1]);
						return m[2] === "ms" ? v / 1000 : v;
					}
				}
			}
		}
	} catch {
		return null;
	}
	return null;
}

export function parseRetryAfter(headers: Headers): number | null {
	const raw = headers.get("retry-after");
	if (!raw) return null;
	const asNum = Number(raw);
	if (Number.isFinite(asNum)) {
		return Math.max(0, asNum);
	}
	const parsedMs = Date.parse(raw);
	if (Number.isFinite(parsedMs)) {
		return Math.max(0, (parsedMs - Date.now()) / 1000);
	}
	return null;
}

export function deploymentName(
	model: string,
	accounts: Readonly<Record<string, string>> | null | undefined,
): string {
	if (!accounts) return model;
	for (const [prefix, account] of Object.entries(accounts)) {
		if (prefix && account && model.startsWith(prefix) && model.length > prefix.length) {
			const cleanPrefix = prefix.replace(/-+$/, "");
			return `${cleanPrefix}/${model.slice(prefix.length)}@${account}`;
		}
	}
	return model;
}

export function sessionUuid(sessionId: string): string {
	const hex = sessionId.replace(/[^a-f0-9]/gi, "").padEnd(32, "0").slice(0, 32).toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function parseDataUrl(url: string): { readonly mediaType: string; readonly data: string } | null {
	if (!url.startsWith("data:") || !url.includes(";base64,")) {
		return null;
	}
	const idx = url.indexOf(";base64,");
	return {
		mediaType: url.slice(5, idx),
		data: url.slice(idx + 8),
	};
}

interface StreamActivityWatchdog {
	readonly signal: AbortSignal;
	touch(): void;
	isStalled(): boolean;
	dispose(): void;
}

export function createStreamStallWatchdog(idleTimeoutMs: number, parentSignal: AbortSignal): StreamActivityWatchdog {
	const stallTimeoutMs = Math.max(10, idleTimeoutMs) * 4;
	const controller = new AbortController();
	const onAbort = () => controller.abort(new CancelledError());
	if (parentSignal.aborted) onAbort();
	else parentSignal.addEventListener("abort", onAbort, { once: true });

	const timer = setTimeout(() => {
		controller.abort(new StreamInterrupted(`No model reply data for ${stallTimeoutMs}ms`));
	}, stallTimeoutMs).unref();
	return {
		signal: controller.signal,
		touch: () => { timer.refresh(); },
		isStalled: () => controller.signal.reason instanceof StreamInterrupted,
		dispose: () => {
			clearTimeout(timer);
			parentSignal.removeEventListener("abort", onAbort);
		},
	};
}

export async function* iterModelSse(stream: ReadableStream<Uint8Array>, ctx: ProviderSendContext) {
	const watchdog = createStreamStallWatchdog(ctx.cfg.stream_idle_timeout_ms, ctx.signal);
	try {
		for await (const frame of iterSse(stream, watchdog.signal, ctx.cfg.stream_idle_timeout_ms)) {
			yield { ...frame, touch: watchdog.touch };
		}
	} catch (err) {
		if (watchdog.isStalled()) throw watchdog.signal.reason;
		throw err;
	} finally {
		watchdog.dispose();
	}
}

export async function* iterSse(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	idleTimeoutMs: number,
): AsyncGenerator<{ readonly event: string | null; readonly data: string }> {
	const reader = stream.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	let currentEvent: string | null = null;
	let currentData: string[] = [];

	const readWithIdleTimeout = async (): Promise<Awaited<ReturnType<typeof reader.read>>> => {
		if (signal.aborted) {
			throw new CancelledError();
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abortRead: (() => void) | undefined;
		try {
			return await Promise.race([
				reader.read(),
				new Promise<never>((_, reject) => {
					abortRead = () => reject(new CancelledError());
					signal.addEventListener("abort", abortRead, { once: true });
					timer = setTimeout(() => {
						reject(new TimeoutError(`Stream idle for ${idleTimeoutMs}ms`));
					}, Math.max(10, idleTimeoutMs));
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
			if (abortRead) signal.removeEventListener("abort", abortRead);
		}
	};

	try {
		while (true) {
			const { done, value } = await readWithIdleTimeout();
			if (done) {
				buffer += decoder.decode();
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			let nlIdx = buffer.indexOf("\n");
			while (nlIdx >= 0) {
				const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, "");
				buffer = buffer.slice(nlIdx + 1);
				if (rawLine === "") {
					if (currentData.length > 0) {
						yield { event: currentEvent, data: currentData.join("\n") };
					}
					currentEvent = null;
					currentData = [];
				} else if (!rawLine.startsWith(":")) {
					const colon = rawLine.indexOf(":");
					const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
					let val = colon >= 0 ? rawLine.slice(colon + 1) : "";
					if (val.startsWith(" ")) val = val.slice(1);
					if (field === "event") {
						currentEvent = val;
					} else if (field === "data") {
						currentData.push(val);
					}
				}
				nlIdx = buffer.indexOf("\n");
			}
		}
		if (buffer.length > 0) {
			const tailLine = buffer.replace(/\r$/, "");
			if (tailLine.startsWith("data:")) {
				let val = tailLine.slice(5);
				if (val.startsWith(" ")) val = val.slice(1);
				currentData.push(val);
			}
		}
		if (currentData.length > 0) {
			yield { event: currentEvent, data: currentData.join("\n") };
		}
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export class TimeoutError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "TimeoutError";
	}
}

export interface ProviderSendContext {
	readonly homeDir?: string;
	readonly sessionDir?: string;
	readonly allowLocalImage?: (path: string) => boolean;
	readonly applyProviderWindow?: (model: string, limit: number) => void;
	readonly cfg: AgentConfig;
	readonly prompt: string;
	readonly items: readonly JsonObject[];
	readonly tools: readonly ToolSpec[];
	readonly sessionId: string;
	readonly token: string | null;
	readonly credentialKind: "chatgpt" | "api_key" | "google" | "none";
	readonly googleQuotaProject?: string | null;
	readonly signal: AbortSignal;
	readonly steerable: boolean;
	readonly wsDisabled: boolean;
	readonly requestEnds: readonly number[];
	readonly noStreamOptions: boolean;
	setNoStreamOptions(): void;
	updateRequestEnds(messageCount: number): void;
	registerSteer(fn: ((text: string) => boolean) | null): void;
	fallbackHttp(detail: string): void;
	setTransport?(transport: "http" | "websocket" | "copilot-sdk"): void;
	markResponseStarted?(): void;
	resetResponseStarted?(): void;
	recordSending(body: JsonObject, key: string, cachePoints?: readonly number[]): void;
	recordAttemptFailure(error: unknown): void;
	accountIntermediate(resp: NormalizedModelResponse): void;
	onStream(event: StreamEvent): void;
}

export interface DigestResult {
	readonly items: JsonObject[];
	readonly calls: ParsedToolCall[];
	readonly reply: string;
}

export interface CacheKeepaliveSendOptions {
	readonly token: string | null;
	readonly credentialKind: "chatgpt" | "api_key" | "google" | "none";
	readonly googleQuotaProject?: string | null;
	readonly timeoutMs: number;
	readonly signal: AbortSignal;
}

export interface ModelProvider {
	readonly name: ProviderName;
	readonly defaultApiBase: string;
	readonly defaultApiKeyEnv: string;
	readonly imagePart: string;

	user(parts: readonly UserInputPart[]): JsonObject;
	note(text: string): JsonObject;
	addNote(items: JsonObject[], cfg: AgentConfig, text: string): void;
	toolResult(callId: string, output: string): JsonObject;
	digest(resp: NormalizedModelResponse, keepReasoning: boolean): DigestResult;
	openCalls(items: readonly JsonObject[]): string[];
	pairCalls(items: JsonObject[], errorText: string): number;
	stripImages(items: JsonObject[]): number;
	stripReasoning(items: JsonObject[]): number;
	send(ctx: ProviderSendContext): Promise<NormalizedModelResponse>;
	keepalive?(wire: CacheKeepaliveWire, options: CacheKeepaliveSendOptions): Promise<UsageDetails>;
	applyWindow?(target: {
		cfg: AgentConfig;
		meta: AgentMeta;
		configuredContextWindow?: number | null;
	}): void;
}
