import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject, JsonValue, ResponseImagePart, TurnStatus } from "@freehandts/core";
import { isJsonObject } from "@freehandts/core/runtime-info";
import type { SessionEvent } from "@freehandts/sdk";

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const ACP_REQUEST_CANCELLED = -32800;
export const ACP_AUTH_REQUIRED = -32000;
export const ACP_RESOURCE_NOT_FOUND = -32002;
export const ACP_PROTOCOL_VERSION = 1;
export const ACP_RESOURCE_BLOB_MAX_BYTES = 1024 * 1024;
const STANDARD_TOOL_OUTPUT_MAX_CHARS = 20_000;
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BINARY_MIME_TYPES = new Set([
	"application/pdf",
	"application/zip",
	"application/gzip",
	"application/x-gzip",
	"application/wasm",
	"application/x-tar",
	"application/x-bzip2",
	"application/x-7z-compressed",
]);

export type AcpRequestId = string | number;

export class AcpError extends Error {
	constructor(readonly code: number, message: string, readonly data?: JsonValue) {
		super(message);
		this.name = "AcpError";
	}
}

export type ParsedJsonRpcMessage =
	| { kind: "request"; id: AcpRequestId; method: string; params: JsonObject }
	| { kind: "notification"; method: string; params: JsonObject; invalidParams?: true }
	| { kind: "response"; id: AcpRequestId | null; result?: JsonValue; error?: JsonObject }
	| { kind: "error"; id: AcpRequestId | null; code: number; message: string; data?: JsonValue };

function isRequestId(value: unknown): value is AcpRequestId {
	return typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
}

export function parseJsonRpcMessage(line: string): ParsedJsonRpcMessage {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return { kind: "error", id: null, code: JSONRPC_PARSE_ERROR, message: "Parse error" };
	}
	const id = isJsonObject(raw) && isRequestId(raw.id) ? raw.id : null;
	const invalid: ParsedJsonRpcMessage = { kind: "error", id, code: JSONRPC_INVALID_REQUEST, message: "Invalid Request" };
	if (!isJsonObject(raw) || raw.jsonrpc !== "2.0") return invalid;
	if (raw.method === undefined) {
		if ((id !== null || raw.id === null) && (raw.result !== undefined || isJsonObject(raw.error))) {
			return { kind: "response", id, ...(raw.result !== undefined ? { result: raw.result } : {}),
				...(isJsonObject(raw.error) ? { error: raw.error } : {}) };
		}
		return invalid;
	}
	if (typeof raw.method !== "string" || (raw.id !== undefined && id === null)) return invalid;
	const params = raw.params ?? {};
	if (!isJsonObject(params)) {
		// A malformed notification is still silent; the transport can skip dispatch.
		return id === null
			? { kind: "notification", method: raw.method, params: {}, invalidParams: true }
			: { kind: "error", id, code: JSONRPC_INVALID_PARAMS, message: "Invalid params" };
	}
	return id === null
		? { kind: "notification", method: raw.method, params }
		: { kind: "request", id, method: raw.method, params };
}

export function encodeJsonRpcResult(id: AcpRequestId, result: JsonValue): string {
	return JSON.stringify({ jsonrpc: "2.0", id, result });
}

export function encodeJsonRpcError(id: AcpRequestId | null, code: number, message: string, data?: JsonValue): string {
	return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } });
}

export function encodeJsonRpcNotification(method: string, params: JsonObject): string {
	return JSON.stringify({ jsonrpc: "2.0", method, params });
}

export function encodeSessionUpdate(sessionId: string, update: JsonObject): string {
	return encodeJsonRpcNotification("session/update", { sessionId, update });
}

export interface AcpClientCapabilities {
	terminalOutput: boolean;
	sessionCompaction: boolean;
	fsReadTextFile: boolean;
	fsWriteTextFile: boolean;
	terminal: boolean;
}

function object(value: JsonValue | undefined): JsonObject {
	return isJsonObject(value) ? value : {};
}

function invalidParam(field: string, expected: string): never {
	throw new AcpError(JSONRPC_INVALID_PARAMS, `${field} must be ${expected}`);
}

export function parseInitializeRequest(params: JsonObject): { protocolVersion: typeof ACP_PROTOCOL_VERSION; clientCapabilities: AcpClientCapabilities } {
	const version = params.protocolVersion;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
		invalidParam("protocolVersion", "a positive integer");
	}
	const client = object(params.clientCapabilities);
	const fs = object(client.fs);
	const compaction = object(client.session).compaction;
	const terminalOutput = [object(client._meta), object(params._meta)].some(
		(meta) => meta.terminal_output === true || meta.terminal_output_delta === true,
	);
	return {
		protocolVersion: ACP_PROTOCOL_VERSION,
		clientCapabilities: {
			terminalOutput,
			sessionCompaction: compaction === true || isJsonObject(compaction),
			fsReadTextFile: fs.readTextFile === true,
			fsWriteTextFile: fs.writeTextFile === true,
			terminal: client.terminal === true,
		},
	};
}

export interface AcpAuthMethod {
	id: string;
	name: string;
	description?: string;
}

export function buildInitializeResponse(options: { version: string; authMethods?: readonly AcpAuthMethod[] }): JsonObject {
	return {
		protocolVersion: ACP_PROTOCOL_VERSION,
		agentCapabilities: {
			loadSession: true,
			promptCapabilities: { image: true, audio: false, embeddedContext: true },
			mcpCapabilities: { http: true, sse: false },
			sessionCapabilities: { list: {}, resume: {}, close: {} },
		},
		authMethods: (options.authMethods ?? []).map(({ id, name, description }) => ({ id, name, ...(description === undefined ? {} : { description }) })),
		agentInfo: { name: "freehandts", title: "FreeHandTS", version: options.version },
	};
}

function requiredString(params: JsonObject, field: string): string {
	const value = params[field];
	if (typeof value !== "string" || value.trim().length === 0) invalidParam(field, "a non-empty string");
	return value;
}

function optionalString(params: JsonObject, field: string): string | undefined {
	const value = params[field];
	if (value == null) return undefined;
	if (typeof value !== "string") invalidParam(field, "a string");
	return value;
}

function requiredObjects(params: JsonObject, field: string): readonly JsonObject[] {
	const value = params[field];
	if (!Array.isArray(value) || !value.every(isJsonObject)) invalidParam(field, "an array of objects");
	return value;
}

export function parseNewSessionParams(params: JsonObject) {
	const cwd = requiredString(params, "cwd");
	const mcpServers = requiredObjects(params, "mcpServers");
	const configOptions = isJsonObject(params.configOptions) ? params.configOptions : undefined;
	return { cwd, mcpServers, ...(configOptions ? { configOptions } : {}) };
}

export function parseLoadSessionParams(params: JsonObject) {
	return { sessionId: requiredString(params, "sessionId"), cwd: requiredString(params, "cwd"),
		mcpServers: requiredObjects(params, "mcpServers") };
}

export function parseResumeSessionParams(params: JsonObject) {
	return { sessionId: requiredString(params, "sessionId"), cwd: requiredString(params, "cwd"),
		...(params.mcpServers == null ? {} : { mcpServers: requiredObjects(params, "mcpServers") }) };
}

export function parseListSessionsParams(params: JsonObject): { cwd?: string; cursor?: string; archived?: boolean } {
	const cwd = optionalString(params, "cwd");
	const cursor = optionalString(params, "cursor");
	const archived = params.archived;
	if (archived != null && typeof archived !== "boolean") invalidParam("archived", "a boolean");
	return { ...(cwd !== undefined ? { cwd } : {}), ...(cursor !== undefined ? { cursor } : {}),
		...(archived != null ? { archived } : {}) };
}

export function parseCloseSessionParams(params: JsonObject) {
	return { sessionId: requiredString(params, "sessionId") };
}

export function parsePromptParams(params: JsonObject) {
	return { sessionId: requiredString(params, "sessionId"), prompt: requiredObjects(params, "prompt") };
}

export function parseCancelNotificationParams(params: JsonObject): { sessionId: string } | null {
	return typeof params.sessionId === "string" && params.sessionId.trim() ? { sessionId: params.sessionId } : null;
}

export function parseCancelRequestParams(params: JsonObject): { requestId: AcpRequestId } | null {
	return isRequestId(params.requestId) ? { requestId: params.requestId } : null;
}

export function parseSetConfigOptionParams(params: JsonObject): { sessionId: string; configId: string; value: string | boolean } {
	const sessionId = requiredString(params, "sessionId");
	const configId = requiredString(params, "configId");
	const value = params.value;
	if (typeof value === "string" || (params.type === "boolean" && typeof value === "boolean")) {
		return { sessionId, configId, value };
	}
	invalidParam("value", "a string or a typed boolean");
}

export function parseAuthenticateParams(params: JsonObject) {
	return { methodId: requiredString(params, "methodId") };
}

interface ConfigChoice {
	value: string;
	name: string;
	description?: string;
}

function configSelect(id: string, name: string, currentValue: string, choices: readonly ConfigChoice[]): JsonObject {
	const options = choices.map(({ value, name, description }) => ({ value, name, ...(description === undefined ? {} : { description }) }));
	if (!options.some((option) => option.value === currentValue)) options.push({ value: currentValue, name: currentValue });
	return { id, name, category: id, type: "select", currentValue, options };
}

const DEFAULT_EFFORTS: readonly ConfigChoice[] = [
	{ value: "low", name: "Low" }, { value: "medium", name: "Medium" },
	{ value: "high", name: "High" }, { value: "xhigh", name: "Extra High" },
];

export function buildConfigOptions(options: {
	currentModel: string;
	models: readonly { id: string; name: string; description?: string }[];
	currentEffort: string;
	efforts?: readonly ConfigChoice[];
}): JsonObject[] {
	return [
		configSelect("model", "Model", options.currentModel, options.models.map(({ id, name, description }) => ({ value: id, name, description }))),
		configSelect("thought_level", "Reasoning Effort", options.currentEffort, options.efforts ?? DEFAULT_EFFORTS),
	];
}

export function buildNewSessionResponse(sessionId: string, configOptions?: readonly JsonObject[]): JsonObject {
	return { sessionId, ...buildLoadSessionResponse(configOptions) };
}

export function buildLoadSessionResponse(configOptions?: readonly JsonObject[]): JsonObject {
	return configOptions === undefined ? {} : { configOptions };
}

export function buildResumeSessionResponse(configOptions?: readonly JsonObject[]): JsonObject {
	return buildLoadSessionResponse(configOptions);
}

export interface AcpSessionSummary {
	sessionId: string;
	cwd: string;
	title?: string | null;
	updatedAt?: string | null;
}

export function buildListSessionsResponse(sessions: readonly AcpSessionSummary[], nextCursor?: string | null): JsonObject {
	return {
		sessions: sessions.map(({ sessionId, cwd, title, updatedAt }) => ({
			sessionId, cwd, ...(title ? { title } : {}), ...(updatedAt ? { updatedAt } : {}),
		})),
		...(nextCursor !== undefined ? { nextCursor } : {}),
	};
}

export function buildCloseSessionResponse(): JsonObject {
	return {};
}

export function buildSetConfigOptionResponse(configOptions: readonly JsonObject[]): JsonObject {
	return { configOptions };
}

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
export interface AcpPromptUsage {
	totalTokens: number;
	inputTokens: number;
	outputTokens: number;
	thoughtTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
}

export function buildPromptResponse(stopReason: AcpStopReason, usage?: AcpPromptUsage): JsonObject {
	return { stopReason, ...(usage ? { usage: {
		totalTokens: usage.totalTokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
		...(usage.thoughtTokens !== undefined ? { thoughtTokens: usage.thoughtTokens } : {}),
		...(usage.cachedReadTokens !== undefined ? { cachedReadTokens: usage.cachedReadTokens } : {}),
		...(usage.cachedWriteTokens !== undefined ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
	} } : {}) };
}

export function buildAvailableCommandsUpdate(commands: readonly { name: string; description: string; hint?: string }[]): JsonObject {
	return {
		sessionUpdate: "available_commands_update",
		availableCommands: commands.map(({ name, description, hint }) => ({ name, description, ...(hint ? { input: { hint } } : {}) })),
	};
}

function resourcePath(uri: JsonValue | undefined, name: JsonValue | undefined, cwd?: string): string {
	if (typeof uri !== "string" || !uri) return typeof name === "string" ? name : "";
	if (!uri.startsWith("file://")) return uri;
	try {
		const path = fileURLToPath(uri);
		if (cwd && isAbsolute(cwd)) {
			const local = relative(cwd, path);
			if (!isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep)) return local || ".";
		}
		return path;
	} catch {
		return uri;
	}
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function imagePart(data: string, mimeType: string): ResponseImagePart {
	return { type: "input_image", image_url: data.startsWith("data:") ? data : `data:${mimeType};base64,${data}`, detail: "auto" };
}

function normalizeMimeEssence(mimeType: string): string {
	return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isExplicitBinaryMime(mimeType: string): boolean {
	const normalized = normalizeMimeEssence(mimeType);
	return normalized.startsWith("audio/") || normalized.startsWith("video/") || normalized.startsWith("font/") || BINARY_MIME_TYPES.has(normalized);
}

export function decodeUtf8ResourceBlob(blob: string, mimeType: string): string | null {
	if (isExplicitBinaryMime(mimeType)) return null;
	const cleaned = blob.replace(/[\r\n \t]+/g, "");
	if (cleaned.length % 4 !== 0 || !BASE64_STRICT_RE.test(cleaned)) return null;
	const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
	const byteLength = (cleaned.length / 4) * 3 - padding;
	if (byteLength > ACP_RESOURCE_BLOB_MAX_BYTES) return null;
	const bytes = Buffer.from(cleaned, "base64");
	if (bytes.length !== byteLength || bytes.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

const ACP_MAX_IMAGES = 8;

function detectImageMimeFromBytes(bytes: Buffer): string | null {
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
		bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
		return "image/gif";
	}
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
		return "image/webp";
	}
	return null;
}

function validatedImagePart(data: string, mimeType: string): ResponseImagePart {
	const cleaned = data.replace(/\s+/g, "");
	if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
		throw new AcpError(JSONRPC_INVALID_PARAMS, "Invalid base64 image data.");
	}
	const bytes = Buffer.from(cleaned, "base64");
	const essence = normalizeMimeEssence(mimeType);
	const normalizedMime = essence === "image/jpg" ? "image/jpeg" : essence;
	const detected = detectImageMimeFromBytes(bytes);
	if (!detected || detected !== normalizedMime) {
		throw new AcpError(JSONRPC_INVALID_PARAMS, `Image bytes do not match declared mimeType ${mimeType}.`);
	}
	return imagePart(cleaned, normalizedMime);
}

export function convertAcpPromptBlocks(blocks: readonly JsonObject[], cwd?: string): { text: string; images: ResponseImagePart[]; unsupportedBlocks: string[] } {
	let text = "";
	let previousReference = false;
	const images: ResponseImagePart[] = [];
	const unsupportedBlocks: string[] = [];
	const append = (part: string, reference = false) => {
		if (!part) return;
		if ((reference || previousReference) && text && !/\s$/.test(text) && !/^\s/.test(part)) text += " ";
		text += part;
		previousReference = reference;
	};
	const pushImage = (part: ResponseImagePart) => {
		if (images.length >= ACP_MAX_IMAGES) {
			throw new AcpError(JSONRPC_INVALID_PARAMS, `At most ${ACP_MAX_IMAGES} images are allowed per prompt.`);
		}
		images.push(part);
	};
	for (const block of blocks) {
		switch (block.type) {
			case "text":
				if (typeof block.text === "string") append(block.text);
				else unsupportedBlocks.push("text");
				break;
			case "resource_link": {
				const uri = typeof block.uri === "string" ? block.uri.trim() : "";
				const name = typeof block.name === "string" ? block.name.trim() : "";
				if (name && uri) append(`${name}: ${uri}`, true);
				else if (uri || name) append(uri || name, true);
				else {
					const path = resourcePath(block.uri, block.name, cwd);
					if (path) append(path, true);
					else unsupportedBlocks.push("resource_link");
				}
				break;
			}
			case "resource": {
				const resource = object(block.resource);
				const label = (typeof resource.uri === "string" && resource.uri.trim()) || resourcePath(resource.uri, resource.name, cwd);
				if (typeof resource.text === "string") {
					append(label ? `${label}:\n${resource.text}` : resource.text, true);
				} else if (typeof resource.blob === "string") {
					const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "application/octet-stream";
					if (normalizeMimeEssence(mimeType).startsWith("image/")) pushImage(validatedImagePart(resource.blob, mimeType));
					else {
						const decoded = decodeUtf8ResourceBlob(resource.blob, mimeType);
						if (decoded !== null) append(label ? `${label}:\n${decoded}` : decoded, true);
						else throw new AcpError(JSONRPC_INVALID_PARAMS, `Unsupported binary embedded resource (${mimeType}).`);
					}
				} else unsupportedBlocks.push("resource");
				break;
			}
			case "image":
				if (typeof block.data === "string" && typeof block.mimeType === "string") {
					pushImage(validatedImagePart(block.data, block.mimeType));
				} else unsupportedBlocks.push("image");
				break;
			default:
				unsupportedBlocks.push(typeof block.type === "string" ? block.type : "unknown");
		}
	}
	return { text, images, unsupportedBlocks };
}

export type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

export function classifyTool(name: string, args: JsonObject): { kind: AcpToolKind; title: string; locations?: readonly { path: string; line?: number }[] } {
	if (name === "bash") {
		const command = typeof args.command === "string" ? args.command.replace(/\s+/g, " ").trim() : "";
		return { kind: "execute", title: command.length > 80 ? command.slice(0, 79) + "…" : command || "Run command" };
	}
	if (name === "view_image") {
		const path = args.path;
		return typeof path === "string" && path
			? { kind: "read", title: `View image: ${path}`, locations: [{ path }] }
			: { kind: "read", title: "View image" };
	}
	return { kind: "other", title: name === "finish" ? "Finish" : name.replace(/_/g, " ") };
}

export function parseBashExitCode(result: string): { exitCode: number | null; signal: string | null; output: string } {
	const exit = /(?:^|\n)\[exit (-?\d+)(?:, [\d.]+s)?\]\s*$/.exec(result);
	if (exit) return { exitCode: Number(exit[1]), signal: null, output: result.slice(0, exit.index) };
	const killed = /(?:^|\n)\[(?:killed|timed out)\b[^\]\n]*\]\s*$/i.exec(result);
	if (killed) return { exitCode: null, signal: /\bSIG[A-Z0-9]+\b/.exec(killed[0])?.[0] ?? "SIGKILL", output: result.slice(0, killed.index) };
	return { exitCode: null, signal: null, output: result };
}

interface OpenToolState {
	name: string;
	isBash: boolean;
	command: string;
	streamed: string;
	contentStreamed: string;
}

function textContent(text: string): JsonObject {
	return { type: "text", text };
}

function toolContent(text: string): JsonObject[] {
	return [{ type: "content", content: textContent(text) }];
}

function terminalContent(terminalId: string): JsonObject[] {
	return [{ type: "terminal", terminalId }];
}

function errorResult(name: string, result: string): boolean {
	return /^(?:\[(?:error|interrupted|cancelled|canceled)\b|error:|unknown tool |the response was cut off before this call was complete)/i.test(result)
		|| (result.startsWith(name + ": ") && /^(?:the tool call failed|arguments |missing or invalid argument|blocked by hook|timeout_s)/.test(result.slice(name.length + 2)));
}

function terminalTail(output: string, streamed: string, args: JsonObject): string {
	if (!streamed) return output;
	if (output.startsWith(streamed)) return output.slice(streamed.length);
	// The output file starts with a command header that the tool result omits.
	if (typeof args.command === "string") {
		const header = `$ ${args.command}\n`;
		if (streamed.startsWith(header)) {
			const body = streamed.slice(header.length);
			if (output.startsWith(body)) return output.slice(body.length);
		}
	}
	// The final result may be truncated or have its final newline stripped.
	// With no faithful prefix match, do not replay previously streamed output.
	return "";
}

export function buildUsageUpdate(used: number, size: number, cost?: { amount: number; currency: string }): JsonObject {
	return { sessionUpdate: "usage_update", used: Math.max(0, Math.round(used)), size: Math.max(0, Math.round(size)),
		...(cost ? { cost: { amount: cost.amount, currency: cost.currency } } : {}) };
}

// Tool events without call IDs use the translator's FIFO fallback.
type AcpSessionEvent = SessionEvent & { readonly callId?: string };

export class AcpTurnTranslator {
	private readonly openTools = new Map<string, OpenToolState>();
	private callSequence = 0;
	private compactionSequence = 0;
	private activeCompactionId: string | null = null;

	constructor(private readonly options: { terminalOutput: boolean; sessionCompaction: boolean; cwd?: string; idPrefix?: string }) {}

	private nextCallId(): string {
		let id: string;
		do {
			id = `${this.options.idPrefix ?? ""}call_${++this.callSequence}`;
		} while (this.openTools.has(id));
		return id;
	}

	private terminalInfo(terminalId: string): JsonObject {
		return { terminal_id: terminalId, ...(this.options.cwd ? { cwd: this.options.cwd } : {}) };
	}

	private nextCompactionId(): string {
		return `${this.options.idPrefix ?? ""}compaction_${++this.compactionSequence}`;
	}

	translate(ev: AcpSessionEvent): JsonObject[] {
		switch (ev.type) {
			case "text_delta":
			case "reasoning_delta":
				return ev.delta ? [{ sessionUpdate: ev.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk", content: textContent(ev.delta) }] : [];
			case "tool_start": {
				const toolCallId = ev.callId || this.nextCallId();
				const isBash = ev.name === "bash";
				const command = isBash && typeof ev.args.command === "string" ? ev.args.command : "";
				this.openTools.set(toolCallId, { name: ev.name, isBash, command, streamed: "", contentStreamed: "" });
				const { kind, title, locations } = classifyTool(ev.name, ev.args);
				const cwd = this.options.cwd;
				return [{
					sessionUpdate: "tool_call", toolCallId, title, kind, status: "in_progress", rawInput: ev.args,
					...(locations ? { locations: locations.map(({ path, line }) => ({ path: cwd && isAbsolute(cwd) && !isAbsolute(path) ? join(cwd, path) : path, line })) } : {}),
					...(isBash && this.options.terminalOutput ? { content: terminalContent(toolCallId), _meta: { terminal_info: this.terminalInfo(toolCallId) } } : {}),
				}];
			}
			case "tool_end":
				return this.endTool(ev);
			case "compaction_start":
				if (!this.options.sessionCompaction) return [];
				this.activeCompactionId = this.nextCompactionId();
				return [{ sessionUpdate: "compaction_update", compactionId: this.activeCompactionId, status: "in_progress" }];
			case "compaction":
			case "compaction_failed": {
				if (!this.options.sessionCompaction) return [];
				const compactionId = this.activeCompactionId ?? this.nextCompactionId();
				this.activeCompactionId = null;
				return [ev.type === "compaction"
					? { sessionUpdate: "compaction_update", compactionId, status: "completed",
						summary: [textContent(`Compacted context from ${ev.tokensBefore} to approximately ${ev.estimatedTokensAfter} tokens.`)] }
					: { sessionUpdate: "compaction_update", compactionId, status: "failed", error: ev.error }];
			}
			case "retry":
			case "transport_fallback":
				return [{ sessionUpdate: "agent_message_chunk", content: textContent("\n\n[Retrying the model request; partial output may repeat.]\n\n") }];
			default:
				return [];
		}
	}

	appendTerminalOutput(toolCallId: string, chunk: string): JsonObject | null {
		const tool = this.openTools.get(toolCallId);
		if (!this.options.terminalOutput || !tool?.isBash || !chunk) return null;
		tool.streamed += chunk;
		return { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress",
			_meta: { terminal_output: { terminal_id: toolCallId, data: chunk } } };
	}

	appendToolOutput(toolCallId: string, chunk: string): JsonObject | null {
		if (this.options.terminalOutput) return this.appendTerminalOutput(toolCallId, chunk);
		const tool = this.openTools.get(toolCallId);
		if (!tool?.isBash || !chunk) return null;
		tool.streamed += chunk;
		let visible = tool.streamed;
		if (tool.command) {
			const header = `$ ${tool.command}\n`;
			if (header.startsWith(visible)) return null;
			if (visible.startsWith(header)) visible = visible.slice(header.length);
		}
		if (visible.length > STANDARD_TOOL_OUTPUT_MAX_CHARS) {
			visible = visible.slice(0, STANDARD_TOOL_OUTPUT_MAX_CHARS);
		}
		if (!visible || visible === tool.contentStreamed) return null;
		tool.contentStreamed = visible;
		return {
			sessionUpdate: "tool_call_update",
			toolCallId,
			status: "in_progress",
			content: toolContent(visible),
		};
	}

	private endTool(ev: Extract<AcpSessionEvent, { type: "tool_end" }>): JsonObject[] {
		let toolCallId = ev.callId || undefined;
		if (!toolCallId) {
			for (const [id, tool] of this.openTools) {
				if (tool.name === ev.name) {
					toolCallId = id;
					break;
				}
			}
		}
		if (!toolCallId) return [];
		const tool = this.openTools.get(toolCallId);
		if (!tool) return [];
		this.openTools.delete(toolCallId);
		const { exitCode, signal, output } = tool.isBash ? parseBashExitCode(ev.result) : { exitCode: null, signal: null, output: ev.result };
		const failed = exitCode !== null ? exitCode !== 0 : signal !== null || errorResult(tool.name, ev.result);
		const status = failed ? "failed" : "completed";
		if (tool.isBash && this.options.terminalOutput) {
			const tail = terminalTail(output, tool.streamed, ev.args);
			return [{
				sessionUpdate: "tool_call_update", toolCallId, status,
				rawOutput: { output: ev.result, ...(exitCode !== null ? { exitCode } : {}) },
				content: terminalContent(toolCallId),
				_meta: {
					terminal_info: this.terminalInfo(toolCallId),
					terminal_output: { terminal_id: toolCallId, data: tail },
					terminal_exit: { terminal_id: toolCallId, exit_code: exitCode, signal },
				},
			}];
		}
		return [{ sessionUpdate: "tool_call_update", toolCallId, status, rawOutput: { output: ev.result }, content: toolContent(ev.result) }];
	}

	buildUsageUpdate(used: number, size: number, cost?: { amount: number; currency: string }): JsonObject {
		return buildUsageUpdate(used, size, cost);
	}

	closeOpenTools(status: "failed" | "completed" = "failed", reason?: string): JsonObject[] {
		const updates: JsonObject[] = [];
		for (const [toolCallId, tool] of this.openTools) {
			const terminal = tool.isBash && this.options.terminalOutput;
			updates.push({
				sessionUpdate: "tool_call_update", toolCallId, status,
				...(reason === undefined ? {} : { rawOutput: { output: reason } }),
				...(terminal ? { content: terminalContent(toolCallId), _meta: {
					terminal_info: this.terminalInfo(toolCallId),
					terminal_exit: { terminal_id: toolCallId, exit_code: null, signal: "SIGTERM" },
				} } : reason === undefined ? {} : { content: toolContent(reason) }),
			});
		}
		this.openTools.clear();
		this.activeCompactionId = null;
		return updates;
	}

	openToolCount(): number {
		return this.openTools.size;
	}
}

export function mapTurnStatusToStopReason(status: TurnStatus, cancelled = false): AcpStopReason {
	if (cancelled) return "cancelled";
	switch (status) {
		case "done":
		case "replied":
		case "stopped_max_cost":
		case "stopped_usage_limit":
		case "error":
			return "end_turn";
		case "stopped_max_turns":
			return "max_turn_requests";
		case "context_full":
			return "max_tokens";
		case "stopped_refusal":
			return "refusal";
	}
}
