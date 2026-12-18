// Portions of the agent loop and model notices are adapted from Microsoft FreeHand (runtime/agent.py).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthError, AuthStore, NeedLoginError, USAGE_URL, withFileLock } from "./auth.js";
import { CallTrace, traceDir } from "./calltrace.js";
import { resolveConnectionCredentials, resolveProviderKeyEnv, type CredentialKind } from "./connection-auth.js";
import {
	buildCompactionPrompt,
	COMPACTION_PREFIX,
	COMPACTION_SUFFIX,
	COMPACTION_SYSTEM,
	compactionThreshold,
	estimateTokensForValue,
	fallbackCompactionSettings,
	fingerprintJson,
	isContextOverflowError,
	matchesFingerprint,
	prepareCompaction,
	resolvedCompactionSettings,
} from "./compaction.js";
import { HostBashExecutor, readOutputWithMiddleCap } from "./executor.js";
import { captureLocalImages } from "./image-files.js";
import { estimateTokensAfterEdit, truncateMiddle, viewedImages } from "./media.js";
import { computeUsageCost, normalizePersistedCost, resolveTokenRate } from "./pricing.js";
import { PROGRESS_PROMPT, ProgressReminder } from "./progress.js";
import { renderPrompt, toolSpecs, VERBATIM_PROMPT, type ToolSpec } from "./prompt.js";
import {
	CancelledError,
	CORE_VERSION,
	convertTranscript,
	extractErrorCode,
	FORMAT_NAMES,
	formatModelJson,
	getProvider,
	HTTPStatusError,
	ModelError,
	SessionBusyError,
	StreamFailure,
	StreamInterrupted,
	TimeoutError,
	USER_AGENT,
	type ModelProvider,
	type ProviderSendContext,
	type CacheKeepaliveSendOptions,
} from "./providers/index.js";
import {
	appendBatchCheckpointResult,
	BATCH_CHECKPOINT_FILENAME,
	BatchCheckpointRecoveryError,
	clearBatchCheckpoint as removeBatchCheckpoint,
	loadBatchCheckpoint,
	readFailedRequest,
	recordedCallIds,
	retainNewCalls,
	writeBatchCheckpointStart,
	type BatchCheckpointMeta,
	type BatchCheckpointResult,
	type BatchCheckpointStart,
} from "./recovery.js";
import { filterEnv } from "./shellenv.js";
import {
	DEFAULT_CONFIG,
	isJsonObject,
	parseAgentConfig,
	type AgentConfig,
	type AgentMeta,
	type BashExecutionResult,
	type BashExecutor,
	type CacheKeepaliveWire,
	type JsonObject,
	type JsonValue,
	type NormalizedModelResponse,
	type ObserverEvent,
	type ProviderName,
	type ResponseImagePart,
	type StreamEvent,
	type TurnResult,
	type UsageDetails,
} from "./types.js";

export { CORE_VERSION, USER_AGENT };
const RETRY_DELAY_S = 0.2;
const CONNECTION_RETRY_DELAY_S = 5.0;
const LOCAL_REFUSED_TRIES = 3;
const USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";

const NON_RETRYABLE_CODES = new Set([
	"subscription_sharing_usage_limit_exceeded",
	"subscription_sharing_user_not_eligible",
	"subscription_sharing_unsupported_capability",
	"subscription_sharing_route_not_supported",
	"subscription_sharing_invalid_user",
	"chatpass_v2_scope_not_authorized",
	"chatpass_v2_invalid_authorization_context",
	"insufficient_quota",
	"quota_exceeded",
	"usage_limit_reached",
	"billing_hard_limit_reached",
	"invalid_api_key",
	"authentication_error",
	"permission_error",
	"invalid_request_error",
	"context_length_exceeded",
	"model_not_found",
	"content_policy_violation",
]);

const SUMMARY_REQUEST_FIELDS = new Set([
	"tools", "tool_choice", "parallel_tool_calls", "messages", "input", "system",
	"instructions", "max_tokens", "max_completion_tokens", "max_output_tokens", "response_format", "text",
]);

const NO_RESULT_TEXT =
	"[harness] this tool call has no result: the agent process stopped before it returned";

const UNPAIRED_TOOL_RE =
	/`tool_use` ids were found without `tool_result` blocks|No tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses/i;

let runtimeHash: string | undefined;
function runtimeSourceHash(): string {
	if (runtimeHash !== undefined) return runtimeHash;
	const entry = fileURLToPath(import.meta.url);
	const root = dirname(entry);
	const hash = createHash("sha256");
	if (basename(entry) === "agent.js") {
		const files = readdirSync(root, { recursive: true, withFileTypes: true })
			.filter(item => item.isFile() && item.name.endsWith(".js"))
			.map(item => relative(root, join(item.parentPath, item.name)).replaceAll("\\", "/")).sort();
		for (const file of files) hash.update(file).update(readFileSync(join(root, file)));
	} else {
		hash.update(readFileSync(entry)); // The standalone runtime ships as one file.
	}
	runtimeHash = hash.digest("hex");
	return runtimeHash;
}

function sha256Bytes(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function writeJsonAtomic(filePath: string, data: JsonValue | AgentConfig | AgentMeta): Buffer {
	const raw = Buffer.from(`${JSON.stringify(data, null, 1)}\n`, "utf8");
	const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
	writeFileSync(tmp, raw);
	renameSync(tmp, filePath);
	return raw;
}

function readJsonOrNull(filePath: string): unknown {
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

function transcriptItems(value: unknown): JsonObject[] | null {
	const items = isJsonObject(value) ? value["items"] : value;
	return Array.isArray(items) && items.every(isJsonObject) ? items : null;
}

function refusalDetails(resp: NormalizedModelResponse): JsonObject | null {
	if (resp.refusal) return resp.refusal;
	if (Array.isArray(resp.output) && resp.output.some((item) =>
		item["type"] === "message" && Array.isArray(item["content"]) &&
		item["content"].some((part) => isJsonObject(part) && part["type"] === "refusal"),
	)) {
		return { type: "refusal" };
	}
	return null;
}

function isImageInputError(body: string): boolean {
	return /input_image image_url normalization error|\binvalid_image(?:_[a-z]+)?\b|\binvalid image\b|\bimage data\b.*\b(?:invalid|valid image|decode)\b/i.test(
		body,
	);
}

const PYDANTIC_SCHEMA_ERROR_TYPE_RE =
	/^(?:missing|extra_forbidden|enum|literal_error|value_error(?:\.|$)|assertion_error|none_required|json_invalid|invalid_key|finite_number|multiple_of|too_short|too_long|is_instance_of|is_subclass_of|recursion_loop|no_such_attribute|set_item_not_hashable|greater_than(?:_equal)?|less_than(?:_equal)?|type_error(?:\.|$)|union_tag_|url_|uuid_|date_|time_delta_|datetime_|timezone_|decimal_|bytes_|string_|int_|float_|bool_|list_|dict_|set_|tuple_|frozen_)|_(?:type|parsing|too_short|too_long|pattern_mismatch|scheme|syntax|format|length|argument|invalid)$/i;

const TEXT_422_PATH_FIRST_RE =
	/\b(?:messages|input)(?:\[\d+\]|\.\d+)(?:\.[a-z0-9_]+|\[\d+\])*\s*:\s*(?:missing field|invalid type|unknown variant|unknown field)\b/i;
const TEXT_422_ERR_FIRST_RE =
	/\b(?:missing field|invalid type|unknown variant|unknown field)\b[^;,\n]{0,80}\b(?:at|in|for|on)\s+[`"']?(?:messages|input)(?:\[\d+\]|\.\d+)(?:\.[a-z0-9_]+|\[\d+\])*(?![a-z0-9_])/i;

export function rejectsTranscriptEdit(error: ModelError): boolean {
	if (error.status === 400) return true;
	if (error.status === 422) {
		try {
			const parsed: unknown = JSON.parse(error.body);
			const detail = isJsonObject(parsed) ? parsed["detail"] : null;
			if (Array.isArray(detail) && detail.length > 0) {
				const isHistoryIssue = (entry: unknown): boolean => {
					if (!isJsonObject(entry) || !Array.isArray(entry["loc"])) return false;
					const loc = entry["loc"];
					const start = loc[0] === "body" ? 1 : 0;
					if ((loc[start] !== "messages" && loc[start] !== "input") || typeof loc[start + 1] !== "number") {
						return false;
					}
					const errType = typeof entry["type"] === "string" ? entry["type"].trim() : "";
					if (errType) return PYDANTIC_SCHEMA_ERROR_TYPE_RE.test(errType);
					return typeof entry["msg"] === "string" &&
						/\b(?:field required|missing field|invalid type|unknown variant|unknown field)\b/i.test(entry["msg"]);
				};
				return detail.some(isHistoryIssue);
			}
		} catch {
			// Fall through to plain-text / Serde diagnostic matching.
		}
		const message = extractErrorDetail(error.body);
		return TEXT_422_PATH_FIRST_RE.test(message) || TEXT_422_ERR_FIRST_RE.test(message);
	}
	if (error.status !== 200 || (error.code !== "validation_error" && error.code !== "invalid_request_error")) {
		return false;
	}
	const message = extractErrorDetail(error.body);
	return message.toLowerCase().includes("no tool call found for function call output") || UNPAIRED_TOOL_RE.test(message);
}

function rejectedModelInput(error: ModelError): boolean {
	if (error.status === 400 || error.status === 422) return true;
	if (error.status !== 200) return false;
	return error.code === "invalid_request_error" || error.code === "INVALID_ARGUMENT" ||
		((error.code === null || error.code.startsWith("invalid_image")) && isImageInputError(error.body));
}

function extractInnermostDetail(message: string): string {
	const start = message.indexOf("{");
	if (start >= 0) {
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < message.length; i += 1) {
			const ch = message[i]!;
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === "\"") inString = false;
				continue;
			}
			if (ch === "\"") inString = true;
			else if (ch === "{") depth += 1;
			else if (ch === "}") {
				depth -= 1;
				if (depth === 0) {
					try {
						const inner: unknown = JSON.parse(message.slice(start, i + 1));
						if (isJsonObject(inner) || Array.isArray(inner)) {
							const deeper = extractErrorDetail(JSON.stringify(inner));
							if (deeper !== "no details" && !deeper.startsWith("{")) {
								return deeper;
							}
						}
					} catch {}
					break;
				}
			}
		}
	}
	return message.replace(/\s+/g, " ").trim().slice(0, 400);
}

export function extractErrorDetail(body: string): string {
	const text = body.trim();
	try {
		let data: unknown = JSON.parse(text);
		if (Array.isArray(data) && data.length > 0) data = data[0];
		if (isJsonObject(data)) {
			const inner = data["error"] !== undefined ? data["error"] : data;
			if (typeof inner === "string") return extractInnermostDetail(inner);
			if (isJsonObject(inner)) {
				for (const key of ["message", "detail", "error_description"]) {
					if (typeof inner[key] === "string" && inner[key].trim()) {
						return extractInnermostDetail(inner[key]);
					}
				}
			}
			if (typeof data["detail"] === "string" && data["detail"].trim()) {
				return extractInnermostDetail(data["detail"]);
			}
		}
	} catch {
		// Fall through to plain-text stripping.
	}
	const titleMatch = /<title>(.*?)<\/title>/is.exec(text);
	if (titleMatch?.[1]) {
		return titleMatch[1].trim().slice(0, 200);
	}
	const stripped = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
	return stripped.slice(0, 400) || "no details";
}

const DNS_ERROR_CODES = new Set([
	"ENOTFOUND",
	"EAI_AGAIN",
	"EAI_FAIL",
	"EAI_NODATA",
	"EAI_NONAME",
	"EAI_ADDRFAMILY",
	"EAI_MEMORY",
	"EAI_SERVICE",
	"EAI_SOCKTYPE",
	"EAI_SYSTEM",
]);

// Upstream runtime/agent.py:662-665: ConnectionError, socket.gaierror, ENETDOWN/ENETUNREACH/EHOSTUNREACH.
const CONNECTION_FAILURE_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ECONNABORTED",
	"EPIPE",
	"ESHUTDOWN",
	"ENETDOWN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"UND_ERR_SOCKET",
	...DNS_ERROR_CODES,
]);

const TIMEOUT_ERROR_CODES = new Set([
	"ETIMEDOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
]);

const OTHER_NETWORK_ERROR_CODES = new Set([
	...TIMEOUT_ERROR_CODES,
	"EHOSTDOWN",
	"ENOTCONN",
	"ENOBUFS",
	"EPROTO",
	"UND_ERR_CLOSED",
	"UND_ERR_DESTROYED",
	"UND_ERR_ABORTED",
	"UND_ERR_RESPONSE_STATUS_CODE",
	"UND_ERR_CONTENT_LENGTH_MISMATCH",
	"UND_ERR_INVALID_RETURN_VALUE",
	"UND_ERR_DATA_RECEIVED_AFTER_END",
	"UND_ERR_RES_EXCEEDED_MAX_SIZE",
]);

const SSL_CERT_CODE_RE =
	/^(?:CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_DECRYPT_CERT_|UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_|ERR_SSL_CERTIFICATE_VERIFY_FAILED|HOSTNAME_MISMATCH|INVALID_CA|PATH_LENGTH_EXCEEDED|INVALID_PURPOSE|CRL_|ERROR_IN_CERT_|ERROR_IN_CRL_)/;

const SSL_CERT_MSG_RE =
	/certificate verify failed|self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|certificate is not yet valid|hostname\/ip does not match certificate/i;

const NETWORK_CODE_PREFIX_RE = /^(?:UND_ERR_|ERR_SSL_|ERR_TLS_|ERR_SOCKET_|HPE_)/;

function errorChain(err: unknown): Error[] {
	const out: Error[] = [];
	const seen = new Set<unknown>();
	const stack: unknown[] = [err];
	while (stack.length > 0) {
		const cur = stack.pop();
		if (!(cur instanceof Error) || seen.has(cur)) continue;
		seen.add(cur);
		out.push(cur);
		const details = cur as Error & { readonly cause?: unknown; readonly errors?: unknown };
		if (Array.isArray(details.errors)) {
			for (let i = details.errors.length - 1; i >= 0; i -= 1) {
				stack.push(details.errors[i]);
			}
		}
		if (details.cause !== undefined) {
			stack.push(details.cause);
		}
	}
	return out;
}

function errorCode(err: Error): string | null {
	const code = (err as Error & { readonly code?: unknown }).code;
	return typeof code === "string" && code ? code : null;
}

function isJsonDecodeError(err: unknown): err is SyntaxError {
	return err instanceof SyntaxError;
}

function isTimeoutError(err: unknown): boolean {
	if (err instanceof TimeoutError) return true;
	return errorChain(err).some((item) => {
		const code = errorCode(item);
		return item.name === "TimeoutError" || (code !== null && TIMEOUT_ERROR_CODES.has(code));
	});
}

function isSslCertVerificationError(err: unknown): boolean {
	return errorChain(err).some((item) => {
		const code = errorCode(item);
		return (code !== null && SSL_CERT_CODE_RE.test(code)) || SSL_CERT_MSG_RE.test(item.message);
	});
}

function isConnectionFailure(err: unknown): boolean {
	if (isSslCertVerificationError(err) || isTimeoutError(err)) return false;
	return errorChain(err).some((item) => {
		const code = errorCode(item);
		return code !== null && CONNECTION_FAILURE_CODES.has(code);
	});
}

function isNetworkError(err: unknown): boolean {
	if (isTimeoutError(err) || isSslCertVerificationError(err) || isConnectionFailure(err)) {
		return true;
	}
	if (err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated")) {
		return true;
	}
	return errorChain(err).some((item) => {
		const code = errorCode(item);
		return code !== null && (OTHER_NETWORK_ERROR_CODES.has(code) || NETWORK_CODE_PREFIX_RE.test(code));
	});
}

// Upstream runtime/agent.py:581-598
function connectionProblem(err: unknown): string {
	if (err instanceof StreamInterrupted) {
		return "the connection was cut before the reply was finished";
	}
	if (isTimeoutError(err)) {
		return "the service did not answer in time";
	}
	const chain = errorChain(err);
	const codes = chain.map(errorCode).filter((code): code is string => code !== null);
	if (codes.includes("ECONNREFUSED") || chain.some((item) => /ECONNREFUSED|connection refused/i.test(item.message))) {
		return "the connection was refused (is the service running at that address?)";
	}
	if (codes.some((code) => DNS_ERROR_CODES.has(code))) {
		return "the service's address could not be found (DNS); check the network or api_base";
	}
	const root = chain.length > 1 ? (chain.findLast((item) => item.message.length > 0) ?? chain[0]!) : chain[0];
	if (err instanceof TypeError && err.message === "fetch failed" && root && root !== err) {
		return `could not reach the service: ${root.message}`;
	}
	if (root) {
		return root.message || root.name || "the connection failed";
	}
	return err ? String(err) : "no answer";
}

function isLocalRefusedError(err: unknown, apiBase: string): boolean {
	const refused = errorChain(err).some((item) =>
		errorCode(item) === "ECONNREFUSED" ||
		/ECONNREFUSED|connection refused|errno 61|errno 111/i.test(item.message),
	);
	if (!refused) return false;
	try {
		const host = new URL(apiBase).hostname.toLowerCase();
		return host === "localhost" || host === "::1" || host === "0.0.0.0" || host.startsWith("127.");
	} catch {
		return false;
	}
}

function retryDelaySec(attempt: number): number {
	return RETRY_DELAY_S * Math.pow(2, Math.min(attempt, 32)) * (0.9 + Math.random() * 0.2);
}

function validateBashArguments(name: string, args: unknown): string | null {
	if (!isJsonObject(args)) {
		return `${name}: arguments must be a JSON object; nothing was run`;
	}
	if (name === "bash") {
		if (typeof args["command"] !== "string") {
			return `bash: missing or invalid argument(s) command; nothing was run. Received: ${formatModelJson(args).slice(0, 500)}`;
		}
		const t = args["timeout_s"];
		if (
			t !== undefined &&
			t !== null &&
			typeof t !== "number" &&
			!(typeof t === "string" && /^\d+$/.test(t.trim()))
		) {
			return "bash: timeout_s must be a number of seconds; nothing was run";
		}
	}
	return null;
}

export { planSignsConfig } from "./connection-auth.js";

export interface AgentOptions {
	readonly sessionDir?: string;
	readonly homeDir?: string;
	readonly bashExecutor?: BashExecutor;
	readonly providerFactory?: (name: ProviderName) => ModelProvider;
	readonly logToStderr?: boolean;
	readonly steerable?: boolean;
}

interface InteractiveTurnHooks {
	readonly onCancel?: () => void | Promise<void>;
	readonly onAccepted?: () => void;
	readonly onSettled?: (result: TurnResult | null) => Promise<void>;
}

interface PendingMessage {
	readonly text: string;
	readonly images: readonly ResponseImagePart[];
	readonly id?: string;
}

interface AccountedResponseState {
	callCounted: boolean;
	usageCounted: boolean;
	costKnown: boolean;
}

const MAX_ACCOUNTED_RESPONSES = 1024;

export class Agent {
	public readonly sessionDir: string;
	public readonly logDir: string;
	public readonly stateDir: string;
	public readonly outDir: string;
	public readonly authStore: AuthStore;
	public readonly trace: CallTrace;

	public cfg: AgentConfig = { ...DEFAULT_CONFIG };
	public prompt = "";
	private rawPrompt = "";
	public items: JsonObject[] = [];
	public transcriptSha = "";
	public savedLen = 0;
	public savedBytes = 0;
	public editedPending = false;
	public contextEst: number | null = null;
	public notes: string[] = [];
	public meta: AgentMeta;
	private readonly initialMeta: AgentMeta;

	public observer: ((event: ObserverEvent) => void) | null = null;
	public preBashHook: ((command: string) => Promise<string | null> | string | null) | null = null;
	public postBashHook:
		| ((command: string, exitCode: number, durationSec: number) => Promise<void> | void)
		| null = null;
	public onBashStart: (() => void) | null = null;
	public toolsGate: (() => Promise<void>) | null = null;
	public interruptedReply: (() => { readonly text: string; readonly item: JsonObject } | null) | null = null;
	public logToStderr: boolean;
	public steerable: boolean;
	public loginHint = "`freehandts login`";

	private readonly bashExecutor: BashExecutor;
	private readonly providerFactory: (name: ProviderName) => ModelProvider;
	private provider: ModelProvider;
	private abortController = new AbortController();
	private steerFn: ((text: string) => boolean) | null = null;
	private wsDisabled = false;
	private responseStarted = false;
	private lastTransport: "http" | "websocket" | "copilot-sdk" = "http";
	private noStreamOptions = false;
	private inbox: PendingMessage[] = [];
	private activeReqNum: number | null = null;
	private readonly accountedResponses = new Map<string, AccountedResponseState>();
	private unknownCostPermanent = false;
	private lastResponseId: string | null = null;
	private summaryAcc = "";
	private pendingSummaries: string[] = [];
	private compacting = false;
	private summaryOverride: {
		readonly prompt: string;
		readonly items: readonly JsonObject[];
		readonly cfg: AgentConfig;
		requestEnds: number[];
	} | null = null;
	private requestEnds: number[] = [];
	private lastCacheWire: CacheKeepaliveWire | null = null;
	private cacheStartedAtSec = 0;
	private lastCacheTokens = 0;
	private keepaliveCountOnWire = 0;
	private keepaliveSpentOnWireUsd = 0;
	private keepaliveDisabled = false;
	public configuredContextWindow: number | null | undefined;
	private retryWaitedSec = 0;
	private failedRequestHistory: string | null = null;
	private readonly user: string;
	private configSource: string | null = null;
	private savedMeta: string | null = null;
	private diskMetaBeforeReplay: AgentMeta | null = null;
	private diskTranscriptLen = 0;

	public constructor(options?: AgentOptions) {
		this.sessionDir = options?.sessionDir ?? process.env["FREEHANDTS_SESSION"] ?? "/freehandts";
		this.logDir = join(this.sessionDir, "log");
		this.stateDir = join(this.sessionDir, ".state");
		this.outDir = join(this.logDir, "outputs");
		for (const dir of [this.logDir, this.stateDir, this.outDir]) {
			mkdirSync(dir, { recursive: true });
		}
		this.authStore = new AuthStore(options?.homeDir);
		this.trace = new CallTrace(traceDir(this.sessionDir));
		this.bashExecutor = options?.bashExecutor ?? new HostBashExecutor();
		this.providerFactory = options?.providerFactory ?? getProvider;
		this.provider = this.providerFactory("openai-responses");
		this.logToStderr = options?.logToStderr ?? true;
		this.steerable = options?.steerable ?? false;
		try {
			this.user = userInfo().username || "root";
		} catch {
			this.user = "the current user";
		}
		this.initialMeta = {
			turn: 0,
			t0: Date.now() / 1000,
			status: "running",
			finish_summary: null,
			model_calls: 0,
			input_tokens: 0,
			cached_tokens: 0,
			cache_write_tokens: 0,
			output_tokens: 0,
			reasoning_tokens: 0,
			cost_usd: 0,
			last_context_tokens: 0,
			model_latency_s: 0,
			throttle_waits: 0,
			throttle_wait_s: 0,
			tool_calls: 0,
			bash_calls: 0,
			patches: 0,
			images: 0,
			restarts: 0,
			crashes: 0,
			transcript_edits: 0,
			config_reloads: 0,
			prompt_reloads: 0,
			src_hash: "",
			transcript_sha: "",
			version: CORE_VERSION,
			cost_known: true,
			session_id: randomUUID().replaceAll("-", ""),
			auth: null,
		};
		this.meta = { ...this.initialMeta };
	}

	public get tools(): readonly ToolSpec[] {
		if (this.summaryOverride) {
			return [];
		}
		return toolSpecs(this.user, { includeDescription: this.cfg.include_tool_description });
	}

	public log(msg: string): void {
		const stamp = new Date().toTimeString().slice(0, 8);
		const line = `${stamp} ${msg}`;
		appendFileSync(join(this.logDir, "harness.log"), `${line}\n`, "utf8");
		if (this.logToStderr) {
			process.stderr.write(`${line}\n`);
		}
		this.observe({ kind: "log", message: msg });
	}

	public observe(event: ObserverEvent): void {
		if (!this.observer) return;
		try {
			this.observer(event);
		} catch {
			// Observer failures never interrupt the agent loop.
		}
	}

	public journal(kind: string, fields: JsonObject = {}): void {
		const rec: JsonObject = {
			ts: Math.round(Date.now()) / 1000,
			turn: this.meta.turn,
			kind,
			...fields,
		};
		appendFileSync(join(this.logDir, "journal.jsonl"), `${JSON.stringify(rec)}\n`, "utf8");
	}

	public resetCancel(): void {
		if (this.abortController.signal.aborted) {
			this.abortController = new AbortController();
		}
	}

	public cancel(): void {
		this.abortController.abort();
	}

	private checkCancel(): void {
		if (this.abortController.signal.aborted) {
			throw new CancelledError();
		}
	}

	private async sleepCancelable(seconds: number): Promise<void> {
		this.checkCancel();
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.abortController.signal.removeEventListener("abort", onAbort);
				resolve();
			}, Math.max(0, seconds * 1000));
			const onAbort = () => {
				clearTimeout(timer);
				reject(new CancelledError());
			};
			this.abortController.signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	public queueMessage(text: string, images: readonly ResponseImagePart[] = [], id?: string): void {
		this.inbox.push({ text, images, ...(id === undefined ? {} : { id }) });
		const anyImagesWaiting = this.inbox.some((entry) => entry.images.length > 0);
		if (!anyImagesWaiting && this.steerFn) {
			this.steerFn(text);
		}
	}

	public unqueueMessage(text: string, id?: string): boolean {
		for (let i = this.inbox.length - 1; i >= 0; i -= 1) {
			const item = this.inbox[i]!;
			if (item.text === text && (id === undefined || item.id === id)) {
				if (this.steerFn !== null && item.images.length === 0) {
					return false;
				}
				this.inbox.splice(i, 1);
				return true;
			}
		}
		return false;
	}

	public takePending(limit?: number): PendingMessage[] {
		const count = limit ?? this.inbox.length;
		return this.inbox.splice(0, count);
	}

	private markSteered(texts: readonly string[]): void {
		for (const text of texts) {
			const idx = this.inbox.findIndex((e) => e.text === text && e.images.length === 0);
			const [entry] = idx >= 0 ? this.inbox.splice(idx, 1) : [];
			this.journal("user", { text, queued: true, steered: true });
			this.observe({ kind: "delivered", text, steered: true, ...(entry?.id === undefined ? {} : { id: entry.id }) });
		}
	}

	public loadConfig(): void {
		const configPath = join(this.sessionDir, "config.json");
		let rawText: string;
		if (!existsSync(configPath)) {
			rawText = writeJsonAtomic(configPath, DEFAULT_CONFIG).toString("utf8");
		} else {
			rawText = readFileSync(configPath, "utf8");
		}
		this.configSource = rawText;
		try {
			const parsed: unknown = JSON.parse(rawText);
			this.cfg = parseAgentConfig(parsed);
			this.configuredContextWindow = this.cfg.context_window;
		} catch (err) {
			this.notes.push(
				`[harness] config.json is not valid JSON (${err instanceof Error ? err.message : String(err)}); the previous settings stay in effect.`,
			);
		}
	}

	public loadPrompt(): void {
		const promptPath = join(this.sessionDir, "prompt.md");
		let rawPrompt: string;
		if (!existsSync(promptPath)) {
			rawPrompt = VERBATIM_PROMPT;
			writeFileSync(promptPath, rawPrompt, "utf8");
		} else {
			rawPrompt = readFileSync(promptPath, "utf8");
		}
		this.rawPrompt = rawPrompt;
		this.prompt = this.renderSessionPrompt(rawPrompt, join(this.sessionDir, "transcript.json"));
	}

	private renderSessionPrompt(rawPrompt: string, transcriptPath: string): string {
		return renderPrompt({
			rawPrompt,
			transcriptPath,
			imagePartLabel: this.provider.imagePart,
			...(this.cfg.progress_updates ? { progressPrompt: PROGRESS_PROMPT } : {}),
		});
	}

	public appendNote(text: string): void {
		this.provider.addNote(this.items, this.cfg, text);
	}

	public flushNotes(): void {
		if (this.notes.length > 0) {
			this.appendNote(this.notes.join("\n"));
			this.notes = [];
		}
	}

	private captureLocalTranscriptImages(): JsonObject[] {
		return captureLocalImages(this.items, {
			provider: this.provider.name,
			sessionDir: this.sessionDir,
			workdir: this.cfg.workdir || "/app",
			imageMaxBytes: this.cfg.image_max_bytes,
			allowLocalImage: (path) => this.bashExecutor.allowLocalImage?.(path, this.cfg.workdir, this.sessionDir) ?? true,
		});
	}

	public saveTranscript(good: boolean = true): void {
		this.items = this.captureLocalTranscriptImages();
		this.meta.transcript_edit_pending = this.editedPending;
		const transcriptPath = join(this.sessionDir, "transcript.json");
		const raw = writeJsonAtomic(transcriptPath, { items: this.items });
		this.savedBytes = raw.byteLength;
		this.transcriptSha = sha256Bytes(raw);
		this.savedLen = this.items.length;
		this.diskTranscriptLen = this.items.length;
		this.meta.transcript_sha = this.transcriptSha;
		if (good && !this.editedPending) {
			this.saveLastGood(this.items);
		}
	}

	private saveLastGood(items: JsonObject[]): void {
		writeJsonAtomic(join(this.stateDir, "transcript.last_good.json"), { items });
	}

	private readLastGood(): JsonObject[] | null {
		return transcriptItems(readJsonOrNull(join(this.stateDir, "transcript.last_good.json")));
	}

	private adoptEdit(items: JsonObject[]): void {
		if (!this.editedPending) {
			this.saveLastGood(this.items);
		}
		this.items = items;
		this.editedPending = true;
	}

	private appendUserItem(text: string, images: readonly ResponseImagePart[] = []): void {
		const rawItem = this.provider.user([{ type: "input_text", text }, ...images]);
		const item =
			images.length > 0
				? (captureLocalImages([rawItem], {
						provider: this.provider.name,
						sessionDir: this.sessionDir,
						workdir: this.cfg.workdir || "/app",
						imageMaxBytes: this.cfg.image_max_bytes,
						allowLocalImage: (path) =>
							this.bashExecutor.allowLocalImage?.(path, this.cfg.workdir, this.sessionDir) ?? true,
					})[0] ?? rawItem)
				: rawItem;
		this.items.push(item);
		if (this.editedPending) {
			const good = this.readLastGood();
			if (good) this.saveLastGood([...good, item]);
		}
	}

	public saveMeta(): void {
		this.meta.elapsed_s = Math.round((Date.now() / 1000 - this.meta.t0) * 10) / 10;
		writeJsonAtomic(join(this.stateDir, "meta.json"), this.meta);
		this.savedMeta = JSON.stringify(this.meta);
	}

	public loadState(): boolean {
		const metaRaw = readJsonOrNull(join(this.stateDir, "meta.json"));
		if (!isJsonObject(metaRaw)) {
			return false;
		}
		this.savedMeta = JSON.stringify(metaRaw);
		const { costUsd, costKnown } = normalizePersistedCost(metaRaw);
		this.meta = {
			...this.initialMeta,
			...(metaRaw as unknown as Partial<AgentMeta>),
			cost_usd: costUsd,
			cost_known: costKnown,
		};
		this.unknownCostPermanent = !costKnown;
		this.accountedResponses.clear();
		this.lastResponseId = null;
		this.editedPending = Boolean(this.meta.transcript_edit_pending);
		const transcriptPath = join(this.sessionDir, "transcript.json");
		this.transcriptSha = this.meta.transcript_sha;
		this.savedBytes = 0;
		let items: JsonObject[] | null = null;
		if (existsSync(transcriptPath)) {
			const rawBytes = readFileSync(transcriptPath);
			const sha = sha256Bytes(rawBytes);
			if (sha === this.transcriptSha || !this.transcriptSha) {
				try {
					items = transcriptItems(JSON.parse(rawBytes.toString("utf8")));
				} catch {
					// The edit reader will report the bad file.
				}
				if (items) {
					this.transcriptSha = sha;
					this.savedBytes = rawBytes.byteLength;
				}
			}
		}
		this.items = items ?? this.readLastGood() ?? [];
		this.savedLen = this.items.length;
		this.diskTranscriptLen = this.items.length;
		this.diskMetaBeforeReplay = structuredClone(this.meta);
		this.replayUnaccountedKeepalives(undefined, !existsSync(this.batchCheckpointPath()));
		return true;
	}

	private replayUnaccountedKeepalives(fromOffset?: number, persistMeta = true): boolean {
		const journalPath = join(this.logDir, "journal.jsonl");
		if (!existsSync(journalPath)) return false;
		let fileSize: number;
		try {
			const st = statSync(journalPath);
			if (!st.isFile() || st.size === 0) return false;
			fileSize = st.size;
		} catch {
			return false;
		}

		const currentSeq = this.meta.cache_keepalives ?? 0;
		const collectFromOffset = (
			startByte: number,
			alignToNewline: boolean,
		): { readonly found: Map<number, JsonObject>; readonly sawCurrentSeq: boolean } => {
			const found = new Map<number, JsonObject>();
			let sawCurrentSeq = false;
			const clampedStart = Math.max(0, Math.min(startByte, fileSize));
			if (clampedStart >= fileSize) return { found, sawCurrentSeq };
			let fd: number;
			try {
				fd = openSync(journalPath, "r");
			} catch {
				return { found, sawCurrentSeq };
			}
			try {
				const chunkSize = 64 * 1024;
				const buf = Buffer.allocUnsafe(chunkSize);
				let pos = clampedStart;
				let carry = "";
				let skipPartialFirstLine = alignToNewline && clampedStart > 0;
				const ingestLine = (line: string): void => {
					if (!line.includes('"cache_keepalive"')) return;
					try {
						const parsed: unknown = JSON.parse(line);
						if (!isJsonObject(parsed) || parsed["kind"] !== "cache_keepalive" || parsed["ok"] !== true) return;
						const seq = parsed["seq"];
						if (typeof seq === "number" && Number.isSafeInteger(seq)) {
							if (currentSeq > 0 && seq === currentSeq) {
								sawCurrentSeq = true;
							} else if (seq > currentSeq) {
								found.set(seq, parsed);
							}
						}
					} catch {
						// Ignore partial trailing line after crash.
					}
				};
				while (pos < fileSize) {
					const toRead = Math.min(chunkSize, fileSize - pos);
					const bytesRead = readSync(fd, buf, 0, toRead, pos);
					if (bytesRead <= 0) break;
					pos += bytesRead;
					carry += buf.subarray(0, bytesRead).toString("utf8");
					let nl = carry.indexOf("\n");
					while (nl >= 0) {
						const line = carry.slice(0, nl);
						carry = carry.slice(nl + 1);
						if (skipPartialFirstLine) {
							skipPartialFirstLine = false;
						} else {
							ingestLine(line);
						}
						nl = carry.indexOf("\n");
					}
				}
				if (!skipPartialFirstLine && carry.length > 0) {
					ingestLine(carry);
				}
			} finally {
				closeSync(fd);
			}
			return { found, sawCurrentSeq };
		};

		let pendingBySeq: Map<number, JsonObject>;
		if (fromOffset !== undefined) {
			pendingBySeq = collectFromOffset(fromOffset, false).found;
		} else {
			const tailWindow = 2 * 1024 * 1024;
			const tailStart = Math.max(0, fileSize - tailWindow);
			const tailScan = collectFromOffset(tailStart, tailStart > 0);
			pendingBySeq = tailScan.found;
			if (tailStart > 0) {
				const watermarkEstablished =
					pendingBySeq.has(currentSeq + 1) || (currentSeq > 0 && tailScan.sawCurrentSeq);
				if (!watermarkEstablished) {
					pendingBySeq = collectFromOffset(0, false).found;
				}
			}
		}
		if (pendingBySeq.size === 0) return false;

		let expectedSeq = currentSeq + 1;
		if (!pendingBySeq.has(expectedSeq) && fromOffset !== undefined && fromOffset > 0) {
			pendingBySeq = collectFromOffset(0, false).found;
		}
		let appliedAny = false;
		while (pendingBySeq.has(expectedSeq)) {
			const rec = pendingBySeq.get(expectedSeq)!;
			const num = (k: string): number => {
				const v = rec[k];
				return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
			};
			this.meta.input_tokens += num("input_tokens");
			this.meta.cached_tokens += num("cached_tokens");
			this.meta.cache_write_tokens += num("cache_write_tokens");
			this.meta.output_tokens += num("output_tokens");
			this.meta.reasoning_tokens += num("reasoning_tokens");
			const rawCost = rec["raw_cost_usd"] ?? rec["cost_usd"];
			const known = rec["cost_known"] !== false && typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0;
			if (!known) {
				this.unknownCostPermanent = true;
			} else {
				this.meta.cost_usd = Math.round((this.meta.cost_usd + rawCost) * 1e6) / 1e6;
				this.meta.cache_keepalive_cost_usd =
					Math.round(((this.meta.cache_keepalive_cost_usd ?? 0) + rawCost) * 1e6) / 1e6;
			}
			this.recomputeCostKnown();
			this.meta.cache_keepalives = expectedSeq;
			appliedAny = true;
			expectedSeq += 1;
		}
		if (!appliedAny) return false;
		if (persistMeta) {
			this.saveMeta();
		}
		return true;
	}

	public loadTranscriptIfEdited(when: "before the call" | "mid-turn" | "between turns" = "before the call"): void {
		const transcriptPath = join(this.sessionDir, "transcript.json");
		if (!existsSync(transcriptPath)) return;
		const rawBytes = readFileSync(transcriptPath);
		const currentSha = sha256Bytes(rawBytes);
		if (currentSha === this.transcriptSha) return;

		const tail = this.items.slice(this.savedLen);
		let parsedItems: JsonObject[];
		try {
			const items = transcriptItems(JSON.parse(rawBytes.toString("utf8")));
			if (!items) {
				throw new Error('expected {"items": [ {...}, ... ]}');
			}
			parsedItems = items;
		} catch (err) {
			this.notes.push(
				`[harness] transcript.json was edited but could not be loaded (${err instanceof Error ? err.message : String(err)}); the previous transcript is used.`,
			);
			this.transcriptSha = currentSha;
			return;
		}

		const beforeCount = this.savedLen;
		const oldItems = this.items.slice(0, beforeCount);
		const t0 = this.contextEst ?? this.meta.last_context_tokens;
		const est = estimateTokensAfterEdit(t0, oldItems, parsedItems);
		this.trace.edit(this.meta.turn, when, oldItems, parsedItems);
		this.adoptEdit([...parsedItems, ...tail]);
		this.transcriptSha = currentSha;
		this.diskTranscriptLen = parsedItems.length;
		this.meta.transcript_edits += 1;
		const keptNote =
			tail.length > 0 ? `; the ${tail.length} items of the current turn were appended after them` : "";
		this.notes.push(
			`[harness] loaded your edited transcript.json (${beforeCount} -> ${parsedItems.length} items${keptNote}).`,
		);

		this.contextEst = est.estimate;
		const viewed = when !== "between turns" ? viewedImages(oldItems, parsedItems) : null;

		this.journal("transcript_edit", {
			when,
			items_before: beforeCount,
			items_after: parsedItems.length,
			tail: tail.length,
			bytes_before: this.savedBytes,
			bytes_after: rawBytes.byteLength,
			tokens_before: t0 || null,
			tokens_after_est: est.estimate,
			images_before: est.imagesBefore,
			images_after: est.imagesAfter,
			...(viewed ? { viewed: viewed as unknown as readonly JsonValue[] } : {}),
		});
		this.observe({
			kind: "transcript_edit",
			when,
			before: beforeCount,
			after: parsedItems.length,
			bytesBefore: this.savedBytes,
			bytesAfter: rawBytes.byteLength,
			tokensBefore: t0 || null,
			tokensAfterEst: est.estimate,
			imagesBefore: est.imagesBefore,
			imagesAfter: est.imagesAfter,
			viewed,
		});
	}

	public syncFromOtherProcess(): boolean {
		const configPath = join(this.sessionDir, "config.json");
		const configChanged = existsSync(configPath) && readFileSync(configPath, "utf8") !== this.configSource;
		if (configChanged) this.loadConfig();
		const diskMeta = readJsonOrNull(join(this.stateDir, "meta.json"));
		const metaChanged = isJsonObject(diskMeta) && JSON.stringify(diskMeta) !== this.savedMeta;
		const prevProvider = this.provider.name;
		const providerChanged = prevProvider !== this.cfg.provider;
		if (providerChanged) {
			const nextProvider = this.providerFactory(this.cfg.provider);
			if (this.items.length > 0 && !metaChanged) {
				this.items = convertTranscript(this.captureLocalTranscriptImages(), prevProvider, nextProvider.name);
			}
			this.provider = nextProvider;
			this.requestEnds = [];
			this.wsDisabled = false;
			this.noStreamOptions = false;
		}
		if (configChanged || providerChanged || !this.prompt) this.loadPrompt();
		if (metaChanged) {
			this.loadState();
			if (this.provider.name === "copilot") {
				this.provider.applyWindow?.(this);
			}
			this.contextEst = null;
			this.requestEnds = [];
			return true;
		}
		if ((configChanged || providerChanged) && this.provider.name === "copilot") {
			this.provider.applyWindow?.(this);
		}
		return configChanged;
	}

	private batchCheckpointPath(): string {
		return join(this.stateDir, BATCH_CHECKPOINT_FILENAME);
	}

	private clearBatchCheckpoint(): void {
		removeBatchCheckpoint(this.batchCheckpointPath());
	}

	private batchCheckpointMeta(): BatchCheckpointMeta {
		let journalOffset: number | undefined;
		try {
			const jSt = statSync(join(this.logDir, "journal.jsonl"), { throwIfNoEntry: false });
			if (jSt?.isFile()) {
				journalOffset = jSt.size;
			}
		} catch {
			// Optional journal offset hint.
		}
		return {
			turn: this.meta.turn,
			model_calls: this.meta.model_calls,
			input_tokens: this.meta.input_tokens,
			cached_tokens: this.meta.cached_tokens,
			cache_write_tokens: this.meta.cache_write_tokens,
			output_tokens: this.meta.output_tokens,
			reasoning_tokens: this.meta.reasoning_tokens,
			cost_usd: this.meta.cost_usd,
			cost_known: this.meta.cost_known,
			last_context_tokens: this.meta.last_context_tokens,
			model_latency_s: this.meta.model_latency_s,
			tool_calls: this.meta.tool_calls,
			bash_calls: this.meta.bash_calls,
			cache_keepalives: this.meta.cache_keepalives ?? 0,
			cache_keepalive_cost_usd: this.meta.cache_keepalive_cost_usd ?? 0,
			...(journalOffset !== undefined ? { journal_offset: journalOffset } : {}),
		};
	}

	private inferLegacyCheckpointKeepaliveWatermark(
		start: BatchCheckpointStart,
	): { readonly seq: number; readonly costUsd: number } {
		const m = start.meta;
		let bestSeq = 0;
		let bestCost = 0;
		if (this.diskMetaBeforeReplay && this.diskMetaBeforeReplay.model_calls <= m.model_calls) {
			const diskSeq = this.diskMetaBeforeReplay.cache_keepalives ?? 0;
			if (diskSeq > 0) {
				bestSeq = diskSeq;
				bestCost = this.diskMetaBeforeReplay.cache_keepalive_cost_usd ?? 0;
			}
		}

		const journalPath = join(this.logDir, "journal.jsonl");
		if (!existsSync(journalPath)) {
			return { seq: bestSeq, costUsd: bestCost };
		}
		let fileSize: number;
		try {
			const st = statSync(journalPath);
			if (!st.isFile() || st.size === 0) return { seq: bestSeq, costUsd: bestCost };
			fileSize = st.size;
		} catch {
			return { seq: bestSeq, costUsd: bestCost };
		}

		const callIds = new Set(Array.isArray(start.call_ids) ? start.call_ids.filter(Boolean) : []);
		const preTurnBySeq = new Map<number, number>();
		const preToolBySeq = new Map<number, number>();
		let sawBatchToolCall = false;

		let fd: number;
		try {
			fd = openSync(journalPath, "r");
		} catch {
			return { seq: bestSeq, costUsd: bestCost };
		}
		try {
			const chunkSize = 64 * 1024;
			const buf = Buffer.allocUnsafe(chunkSize);
			let pos = 0;
			let carry = "";
			const inspectLine = (line: string): void => {
				if (!line.includes('"cache_keepalive"') && (callIds.size === 0 || sawBatchToolCall || !line.includes('"tool_call"'))) {
					return;
				}
				try {
					const parsed: unknown = JSON.parse(line);
					if (!isJsonObject(parsed)) return;
					if (!sawBatchToolCall && callIds.size > 0 && parsed["kind"] === "tool_call") {
						const cid = parsed["call_id"];
						if (typeof cid === "string" && callIds.has(cid)) {
							sawBatchToolCall = true;
						}
						return;
					}
					if (parsed["kind"] !== "cache_keepalive" || parsed["ok"] !== true) return;
					const seq = parsed["seq"];
					if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) return;
					const rawCost = parsed["raw_cost_usd"] ?? parsed["cost_usd"];
					const cost =
						parsed["cost_known"] !== false && typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
							? rawCost
							: 0;
					const turn = parsed["turn"];
					if (typeof turn === "number" && Number.isFinite(turn) && turn < m.turn) {
						preTurnBySeq.set(seq, cost);
					}
					if (!sawBatchToolCall) {
						preToolBySeq.set(seq, cost);
					}
				} catch {
					// Ignore partial trailing line.
				}
			};
			while (pos < fileSize) {
				const toRead = Math.min(chunkSize, fileSize - pos);
				const bytesRead = readSync(fd, buf, 0, toRead, pos);
				if (bytesRead <= 0) break;
				pos += bytesRead;
				carry += buf.subarray(0, bytesRead).toString("utf8");
				let nl = carry.indexOf("\n");
				while (nl >= 0) {
					inspectLine(carry.slice(0, nl));
					carry = carry.slice(nl + 1);
					nl = carry.indexOf("\n");
				}
			}
			if (carry.length > 0) {
				inspectLine(carry);
			}
		} finally {
			closeSync(fd);
		}

		const accumulateContiguous = (bySeq: ReadonlyMap<number, number>): { seq: number; cost: number } => {
			let s = 0;
			let c = 0;
			while (bySeq.has(s + 1)) {
				s += 1;
				c = Math.round((c + (bySeq.get(s) ?? 0)) * 1e6) / 1e6;
			}
			return { seq: s, cost: c };
		};

		const fromTurn = accumulateContiguous(preTurnBySeq);
		if (fromTurn.seq > bestSeq) {
			bestSeq = fromTurn.seq;
			bestCost = fromTurn.cost;
		}
		if (sawBatchToolCall) {
			const fromTool = accumulateContiguous(preToolBySeq);
			if (fromTool.seq > bestSeq) {
				bestSeq = fromTool.seq;
				bestCost = fromTool.cost;
			}
		}
		return { seq: bestSeq, costUsd: bestCost };
	}

	private applyCheckpointMeta(start: BatchCheckpointStart, results: readonly BatchCheckpointResult[]): void {
		const m = start.meta;
		const last = results.at(-1);
		const hadNewModelCall = m.model_calls > this.meta.model_calls;
		const isLegacyCheckpoint = m.cache_keepalives === undefined && m.journal_offset === undefined;
		const legacyWatermark = isLegacyCheckpoint ? this.inferLegacyCheckpointKeepaliveWatermark(start) : null;
		const cpKeepalives = m.cache_keepalives ?? legacyWatermark?.seq ?? 0;
		const cpKeepaliveCost = m.cache_keepalive_cost_usd ?? legacyWatermark?.costUsd ?? 0;
		const curKeepalives = this.meta.cache_keepalives ?? 0;
		const curKeepaliveCost = this.meta.cache_keepalive_cost_usd ?? 0;
		const postCpKeepaliveDelta = Math.max(0, curKeepaliveCost - cpKeepaliveCost);
		const expectedMinCostWithCheckpoint = Math.round((m.cost_usd + postCpKeepaliveDelta) * 1e6) / 1e6;
		const persistedAlreadyContainsCheckpointCall =
			this.meta.model_calls >= m.model_calls &&
			this.meta.input_tokens >= m.input_tokens &&
			this.meta.output_tokens >= m.output_tokens &&
			(!m.cost_known || !this.meta.cost_known || this.meta.cost_usd >= expectedMinCostWithCheckpoint);

		if (curKeepalives > cpKeepalives && !persistedAlreadyContainsCheckpointCall) {
			this.meta.turn = Math.max(this.meta.turn, m.turn);
			this.meta.model_calls = m.model_calls;
			this.meta.input_tokens = m.input_tokens;
			this.meta.cached_tokens = m.cached_tokens;
			this.meta.cache_write_tokens = m.cache_write_tokens;
			this.meta.output_tokens = m.output_tokens;
			this.meta.reasoning_tokens = m.reasoning_tokens;
			this.meta.cost_usd = m.cost_usd;
			if (cpKeepalives > 0) {
				this.meta.cache_keepalives = cpKeepalives;
				this.meta.cache_keepalive_cost_usd = cpKeepaliveCost;
			} else {
				delete this.meta.cache_keepalives;
				delete this.meta.cache_keepalive_cost_usd;
			}
		} else {
			this.meta.turn = Math.max(this.meta.turn, m.turn);
			this.meta.model_calls = Math.max(this.meta.model_calls, m.model_calls);
			this.meta.input_tokens = Math.max(this.meta.input_tokens, m.input_tokens);
			this.meta.cached_tokens = Math.max(this.meta.cached_tokens, m.cached_tokens);
			this.meta.cache_write_tokens = Math.max(this.meta.cache_write_tokens, m.cache_write_tokens);
			this.meta.output_tokens = Math.max(this.meta.output_tokens, m.output_tokens);
			this.meta.reasoning_tokens = Math.max(this.meta.reasoning_tokens, m.reasoning_tokens);
			this.meta.cost_usd = Math.max(this.meta.cost_usd, m.cost_usd);
			if (cpKeepalives > curKeepalives) {
				this.meta.cache_keepalives = cpKeepalives;
				this.meta.cache_keepalive_cost_usd = Math.max(curKeepaliveCost, cpKeepaliveCost);
			}
		}
		this.meta.model_latency_s = Math.max(this.meta.model_latency_s, m.model_latency_s);
		if (hadNewModelCall && m.last_context_tokens > 0) {
			this.meta.last_context_tokens = m.last_context_tokens;
			this.contextEst = null;
		}
		if (!m.cost_known) {
			this.meta.cost_known = false;
			this.unknownCostPermanent = true;
		}
		this.meta.tool_calls = Math.max(this.meta.tool_calls, last?.tool_calls ?? m.tool_calls);
		this.meta.bash_calls = Math.max(this.meta.bash_calls, last?.bash_calls ?? m.bash_calls);
		this.replayUnaccountedKeepalives(m.journal_offset ?? 0);
	}

	private recoverInterruptedBatch(): boolean {
		const cpPath = this.batchCheckpointPath();
		if (!existsSync(cpPath)) return false;

		const loaded = loadBatchCheckpoint(cpPath);
		if (loaded.status === "absent") {
			this.clearBatchCheckpoint();
			return false;
		}

		const transcriptPath = join(this.sessionDir, "transcript.json");
		let diskRaw: Buffer | null = null;
		let diskSha: string | null = null;
		let diskItems: JsonObject[] | null = null;
		if (existsSync(transcriptPath)) {
			try {
				diskRaw = readFileSync(transcriptPath);
				diskSha = sha256Bytes(diskRaw);
				diskItems = transcriptItems(JSON.parse(diskRaw.toString("utf8")));
			} catch {
				// Invalid JSON on disk is handled by loadTranscriptIfEdited below.
			}
		}

		if (loaded.status === "unrecoverable") {
			if (
				loaded.start &&
				diskSha !== null &&
				this.transcriptSha === diskSha &&
				this.transcriptSha !== loaded.start.base_transcript_sha
			) {
				this.clearBatchCheckpoint();
				return false;
			}
			// Preserve durable evidence on disk; never silently clear or mislabel completed calls as interrupted.
			throw new BatchCheckpointRecoveryError(cpPath, loaded.reason, loaded.lineNumber);
		}

		const { start, results } = loaded.checkpoint;

		const callIdSet = new Set(start.call_ids.filter(Boolean));
		const hasAnyCallId = (items: readonly JsonObject[]): boolean => {
			if (callIdSet.size === 0) return false;
			const recorded = recordedCallIds(start.provider, items);
			for (const id of callIdSet) {
				if (recorded.has(id)) return true;
			}
			return false;
		};

		// Stale checkpoint: meta.json was already saved for a newer transcript after batch_start.
		if (diskSha !== null && this.transcriptSha === diskSha && this.transcriptSha !== start.base_transcript_sha) {
			this.clearBatchCheckpoint();
			return false;
		}

		// Crash right after saveTranscript() committed the batch but before saveMeta()/cleanup.
		if (diskItems && hasAnyCallId(diskItems)) {
			if (hasAnyCallId(this.items) && diskSha !== null && diskRaw !== null) {
				const localSha = sha256Bytes(Buffer.from(`${JSON.stringify({ items: this.items }, null, 1)}\n`, "utf8"));
				if (localSha === diskSha) {
					this.transcriptSha = diskSha;
					this.savedBytes = diskRaw.byteLength;
					this.savedLen = this.items.length;
					this.diskTranscriptLen = this.items.length;
					this.meta.transcript_sha = diskSha;
					this.applyCheckpointMeta(start, results);
					this.saveMeta();
				}
			}
			this.clearBatchCheckpoint();
			return false;
		}

		if (hasAnyCallId(this.items)) {
			this.clearBatchCheckpoint();
			return false;
		}

		// If transcript.json already matches the accepted base of this batch (e.g. a pre-call edit
		// or progress reminder saved before meta.json was updated), restore from that base.
		if (
			diskSha !== null &&
			diskRaw !== null &&
			diskItems !== null &&
			diskSha === start.base_transcript_sha &&
			this.transcriptSha !== diskSha
		) {
			this.items = diskItems;
			this.transcriptSha = diskSha;
			this.savedBytes = diskRaw.byteLength;
			this.savedLen = diskItems.length;
			this.diskTranscriptLen = diskItems.length;
			this.editedPending = false;
		}

		const batchProvider =
			start.provider === this.provider.name ? this.provider : this.providerFactory(start.provider);
		const batchItems: JsonObject[] = [...start.digest_items, ...results.map((r) => r.item)];
		const repaired = batchProvider.pairCalls(batchItems, NO_RESULT_TEXT);

		let tailItems: JsonObject[] = [...start.prefix_items, ...batchItems];
		if (start.provider !== this.provider.name) {
			tailItems = convertTranscript(tailItems, start.provider, this.provider.name);
		}

		this.items.push(...tailItems);
		for (const note of start.notes) {
			this.notes.push(note);
		}
		this.applyCheckpointMeta(start, results);

		if (repaired > 0) {
			this.notes.push(
				`[harness] ${repaired} tool call(s) had no result because the agent process stopped before they returned; each got an error result. Re-run them if still needed.`,
			);
			this.journal("tool_result_repair", { added: repaired });
		}

		// Reconcile any mid-batch or post-crash edit to transcript.json while preserving the
		// recovered turn tail and snapshotting last_good with paired calls.
		// Any pre-batch edit had already been accepted by the model before this batch started.
		this.editedPending = false;
		this.loadTranscriptIfEdited("mid-turn");
		this.saveTranscript(!this.editedPending);
		this.saveMeta();
		this.clearBatchCheckpoint();
		return true;
	}

	public async editSession<T>(edit: (addContext: (text: string) => void) => T | Promise<T>): Promise<T> {
		return await this.withSessionLock(async () => {
			this.syncFromOtherProcess();
			this.recoverInterruptedBatch();
			let active = true;
			try {
				return await edit((text) => {
					if (!active) throw new Error("Session edit has ended.");
					this.appendUserContext(text);
				});
			} finally {
				active = false;
			}
		});
	}

	public repairToolPairs(): number {
		const added = this.provider.pairCalls(this.items, NO_RESULT_TEXT);
		if (added > 0) {
			this.notes.push(
				`[harness] ${added} tool call(s) had no result because the agent process stopped before they returned; each got an error result. Re-run them if still needed.`,
			);
			this.journal("tool_result_repair", { added });
			this.saveTranscript();
			this.saveMeta();
		}
		return added;
	}

	public switchApi(model: string, nextProvider: ProviderName, extraSettings?: Partial<AgentConfig>): void {
		this.loadTranscriptIfEdited("between turns");
		const oldName = this.provider.name;
		const converted = convertTranscript(this.captureLocalTranscriptImages(), oldName, nextProvider);
		const beforeLen = this.items.length;
		const previousModel = this.cfg.model;
		this.items = converted;
		this.cfg = {
			...this.cfg,
			...extraSettings,
			model,
			provider: nextProvider,
		};
		if (extraSettings && "context_window" in extraSettings) {
			this.configuredContextWindow = extraSettings.context_window ?? null;
		} else if (this.configuredContextWindow === undefined) {
			this.configuredContextWindow = this.cfg.context_window;
		}
		this.provider = this.providerFactory(nextProvider);
		if (this.provider.name === "copilot") {
			this.provider.applyWindow?.(this);
		}
		this.loadPrompt();
		this.requestEnds = [];
		this.lastCacheWire = null;
		this.keepaliveDisabled = false;
		this.editedPending = false;
		if (beforeLen > 0) {
			this.notes.push(
				`[harness] the person switched the model from ${previousModel} to ${model}. ` +
					`${join(this.sessionDir, "transcript.json")} was converted to the ` +
					`${FORMAT_NAMES[nextProvider]} API format; earlier reasoning could not be carried over.`,
			);
			this.journal("api_switch", {
				model,
				before: oldName,
				after: nextProvider,
				items_before: beforeLen,
				items_after: converted.length,
			});
			this.saveTranscript();
			this.saveMeta();
		} else {
			this.diskTranscriptLen = this.items.length;
		}
	}

	public statusLine(): string {
		const m = this.meta;
		const cost = m.cost_known ? ` | $${m.cost_usd.toFixed(2)}` : "";
		const windowStr =
			typeof this.cfg.context_window === "number"
				? ` / ${this.cfg.context_window.toLocaleString("en-US")}`
				: "";
		const usedTokens =
			this.cfg.provider === "copilot" && this.contextEst !== null ? this.contextEst : m.last_context_tokens;
		const elapsedMin = ((Date.now() / 1000 - m.t0) / 60).toFixed(1);
		return (
			`[harness] turn ${m.turn} | context ${usedTokens.toLocaleString("en-US")}${windowStr} tokens | ` +
			`total in ${m.input_tokens.toLocaleString("en-US")} (cached ${m.cached_tokens.toLocaleString("en-US")}) ` +
			`out ${m.output_tokens.toLocaleString("en-US")}${cost} | ${elapsedMin} min elapsed`
		);
	}

	public start(): boolean {
		const resumed = this.loadState();
		this.loadConfig();
		this.provider = this.providerFactory(this.cfg.provider);
		if (this.provider.name === "copilot") {
			this.provider.applyWindow?.(this);
		}
		this.loadPrompt();
		return resumed;
	}

	private onStreamEvent(event: StreamEvent): void {
		this.checkCancel();
		if (this.compacting) return;
		if (event.kind === "response.reasoning_summary_text.delta") {
			this.summaryAcc += event.delta;
		} else if (event.kind === "response.reasoning_summary_part.done" && this.summaryAcc) {
			this.trace.note(this.activeReqNum, "summary", { text: this.summaryAcc });
			this.pendingSummaries.push(this.summaryAcc.slice(0, 20_000));
			this.summaryAcc = "";
		}
		this.observe({ kind: "stream", event });
	}

	private fallbackHttp(detail: string): void {
		this.wsDisabled = true;
		const message = "Falling back from WebSockets to HTTPS transport.";
		this.log(`${message} ${detail}`);
		this.observe({ kind: "transport_fallback", message, detail: detail.slice(0, 2000) });
	}

	private async sendOnce(
		token: string | null,
		kind: CredentialKind,
		googleQuotaProject: string | null = null,
	): Promise<NormalizedModelResponse> {
		const startedAt = performance.now();
		let attemptStartedAt = startedAt;
		this.activeReqNum = null;
		this.summaryAcc = "";
		this.pendingSummaries = [];
		this.responseStarted = false;
		this.lastTransport = "http";
		const summary = this.summaryOverride;
		const request = summary ?? this;
		const attemptLatency = () => Math.round(performance.now() - attemptStartedAt) / 1000;
		const recordAttemptFailure = (err: unknown) => {
			if (this.activeReqNum === null) return;
			this.trace.response(this.activeReqNum, false, {
				latency_s: attemptLatency(),
				error_type: err instanceof Error ? err.name : "Error",
				status: err instanceof HTTPStatusError || err instanceof ModelError ? err.status : null,
				error: err instanceof HTTPStatusError ? err.body : err instanceof Error ? err.message : String(err),
			});
			this.activeReqNum = null;
		};

		const ctx: ProviderSendContext = {
			homeDir: this.authStore.root,
			sessionDir: this.sessionDir,
			allowLocalImage: (path) => this.bashExecutor.allowLocalImage?.(path, this.cfg.workdir, this.sessionDir) ?? true,
			...(!summary
				? {
						applyProviderWindow: (model: string, limit: number) => {
							this.meta.copilot_window = { model, limit };
							this.provider.applyWindow?.(this);
						},
					}
				: {}),
			cfg: request.cfg,
			prompt: request.prompt,
			items: request.items,
			tools: this.tools,
			sessionId: this.meta.session_id,
			token,
			credentialKind: kind,
			...(googleQuotaProject ? { googleQuotaProject } : {}),
			signal: this.abortController.signal,
			steerable: this.steerable && !this.summaryOverride,
			wsDisabled: this.wsDisabled,
			requestEnds: summary?.requestEnds ?? this.requestEnds,
			noStreamOptions: this.noStreamOptions,
			setNoStreamOptions: () => {
				this.noStreamOptions = true;
			},
			updateRequestEnds: (count: number) => {
				if (summary) {
					summary.requestEnds = [...summary.requestEnds, count].slice(-3);
				} else {
					this.requestEnds = [...this.requestEnds, count].slice(-3);
				}
			},
			registerSteer: (fn) => {
				this.steerFn = fn;
			},
			fallbackHttp: (detail: string) => this.fallbackHttp(detail),
			setTransport: (transport) => {
				this.lastTransport = transport;
			},
			markResponseStarted: () => {
				this.responseStarted = true;
			},
			resetResponseStarted: () => {
				this.responseStarted = false;
			},
			recordSending: (body, key, cachePoints) => {
				const { reqNum } = this.trace.request(body, key, this.meta.turn, cachePoints);
				this.activeReqNum = reqNum;
				attemptStartedAt = performance.now();
			},
			recordAttemptFailure,
			accountIntermediate: (intermediate) => {
				this.accountUsage(intermediate);
				this.saveMeta();
			},
			onStream: (ev) => {
				this.responseStarted = true;
				this.onStreamEvent(ev);
			},
		};

		try {
			const resp = await this.provider.send(ctx);
			this.checkCancel();
			resp._latency_s = (performance.now() - startedAt) / 1000;
			if (this.activeReqNum !== null) {
				this.trace.response(this.activeReqNum, true, {
					latency_s: attemptLatency(),
					status: resp.status,
					output: resp.output as JsonValue,
					usage: resp.usage ? { ...resp.usage } : null,
					...(resp.response_id ? { response_id: resp.response_id } : {}),
					...(resp.incomplete_details ? { incomplete_details: resp.incomplete_details } : {}),
					...(resp.refusal ? { refusal: resp.refusal } : {}),
					...(resp.stop_reason ? { stop_reason: resp.stop_reason } : {}),
				});
			}
			for (const summary of this.pendingSummaries) {
				this.journal("reasoning", { text: summary });
			}
			this.pendingSummaries = [];
			return resp;
		} catch (err) {
			recordAttemptFailure(err);
			throw err;
		} finally {
			this.steerFn = null;
		}
	}

	private async backoff(
		waitSec: number,
		reason: string,
		attempt: number,
		status: number | null,
		detail: string,
		layer: "request" | "stream" | "connection",
		maxRetries: number | null,
	): Promise<boolean> {
		const budget = this.cfg.retry_budget_s;
		if (budget !== null && this.retryWaitedSec + waitSec > budget) {
			return false;
		}
		this.log(`model call failed (${reason}); retrying in ${waitSec.toFixed(1)}s (${layer} retry ${attempt + 1})`);
		this.observe({
			kind: "retry",
			reason,
			status,
			waitS: waitSec,
			attempt: attempt + 1,
			maxRetries,
			layer,
			detail: detail.slice(0, 2000),
		});
		await this.sleepCancelable(waitSec);
		this.retryWaitedSec += waitSec;
		if (status === 429 || (status !== null && status >= 500)) {
			this.meta.throttle_waits += 1;
			this.meta.throttle_wait_s += waitSec;
		}
		return true;
	}

	// Upstream runtime/agent.py:1153-1184: request layer retries only 5xx and network errors.
	private async sendRequest(
		token: string | null,
		kind: CredentialKind,
		googleQuotaProject: string | null = null,
	): Promise<NormalizedModelResponse> {
		const reqLimit = Math.min(100, Math.max(0, this.cfg.request_max_retries));
		for (let reqAttempt = 0; reqAttempt <= reqLimit; reqAttempt += 1) {
			this.checkCancel();
			try {
				return await this.sendOnce(token, kind, googleQuotaProject);
			} catch (innerErr) {
				this.checkCancel();
				if (innerErr instanceof CancelledError) throw innerErr;
				if (innerErr instanceof HTTPStatusError) {
					const me = new ModelError(innerErr.status, innerErr.body);
					// Some servers (e.g. Apple's `fm serve`) report a context overflow as 5xx; resending cannot make it fit.
					if (
						innerErr.status < 500 ||
						(me.code && NON_RETRYABLE_CODES.has(me.code)) ||
						isContextOverflowError(me.status, me.code, me.body) ||
						reqAttempt === reqLimit
					) {
						throw innerErr;
					}
					const wait = innerErr.retryAfterSec ?? retryDelaySec(reqAttempt);
					if (
						!(await this.backoff(
							wait,
							`HTTP ${innerErr.status}`,
							reqAttempt,
							innerErr.status,
							extractErrorDetail(innerErr.body),
							"request",
							reqLimit,
						))
					) {
						throw this.gaveUp(me);
					}
					continue;
				}
				if (!isNetworkError(innerErr)) {
					throw innerErr;
				}
				if (isSslCertVerificationError(innerErr)) {
					throw new ModelError(0, connectionProblem(innerErr));
				}
				if (this.responseStarted) {
					throw new StreamInterrupted(connectionProblem(innerErr));
				}
				const local = isLocalRefusedError(innerErr, this.cfg.api_base);
				if (local && reqAttempt >= LOCAL_REFUSED_TRIES - 1) {
					throw this.gaveUp(innerErr, true);
				}
				if (reqAttempt === reqLimit) {
					throw innerErr;
				}
				if (
					!(await this.backoff(
						retryDelaySec(reqAttempt),
						connectionProblem(innerErr),
						reqAttempt,
						null,
						"",
						"request",
						local ? Math.min(reqLimit, 2) : reqLimit,
					))
				) {
					throw this.gaveUp(innerErr);
				}
			}
		}
		throw new Error("request retry loop exhausted");
	}

	// Upstream runtime/agent.py:1186-1201
	private gaveUp(last: unknown, local = false): ModelError {
		let err: ModelError;
		if (last instanceof ModelError) {
			err = new ModelError(last.status, last.body, last.code);
		} else if (local) {
			let where = this.cfg.api_base;
			try {
				const u = new URL(this.cfg.api_base);
				where = u.host || u.pathname || this.cfg.api_base;
			} catch {
				// Keep raw api_base.
			}
			err = new ModelError(
				0,
				`nothing is listening at ${where} (the connection was refused). ` +
					"That address is on this machine: start the server there (a gateway such as LiteLLM, " +
					"or Ollama), or point api_base at the right port. Not retried for longer, because " +
					"waiting does not start a server",
			);
		} else {
			err = new ModelError(0, connectionProblem(last));
		}
		err.retriedSec = this.retryWaitedSec;
		this.log(`model call failed after retrying for ${Math.round(this.retryWaitedSec)}s: ${err.message}`);
		return err;
	}

	public async callModel(): Promise<NormalizedModelResponse> {
		let forceRefresh = false;
		let refreshed = false;
		let unreadable = 0;
		let retries = 0;
		let connectionRetries = 0;
		const streamLimit = Math.min(100, Math.max(0, this.cfg.stream_max_retries));
		this.retryWaitedSec = 0;
		let lastErr: unknown = null;

		while (true) {
			this.checkCancel();
			let token: string | null;
			let kind: CredentialKind;
			let googleQuotaProject: string | null = null;
			try {
				const creds = await resolveConnectionCredentials(this.summaryOverride?.cfg ?? this.cfg, this.authStore, {
					forceRefresh,
					signal: this.abortController.signal,
				});
				token = creds.token;
				kind = creds.kind;
				googleQuotaProject = creds.quotaProjectId ?? null;
			} catch (err) {
				this.checkCancel();
				if (err instanceof NeedLoginError) throw err;
				if (err instanceof AuthError) {
					if (
						retries >= streamLimit ||
						!(await this.backoff(
							retryDelaySec(retries),
							`sign-in refresh: ${err.message}`,
							retries,
							null,
							err.message,
							"stream",
							streamLimit,
						))
					) {
						throw this.gaveUp(err);
					}
					retries += 1;
					continue;
				}
				throw err;
			}
			forceRefresh = false;
			this.meta.auth = kind;

			let retryAfter: number | null = null;
			let status: number | null = null;
			let reason = "";
			let detail = "";

			try {
				return await this.sendRequest(token, kind, googleQuotaProject);
			} catch (err) {
				this.checkCancel();
				if (err instanceof CancelledError || err instanceof ModelError) {
					throw err;
				}
				if (isJsonDecodeError(err)) {
					// Upstream runtime/agent.py:1264-1270
					unreadable += 1;
					const me = new ModelError(200, `the API returned a response that could not be parsed (${err.message})`);
					lastErr = me;
					if (unreadable > 1) {
						throw me;
					}
					reason = "the response could not be read";
					status = 200;
				} else if (err instanceof HTTPStatusError) {
					const me = new ModelError(err.status, err.body);
					lastErr = me;
					if (err.status === 401 && (kind === "chatgpt" || (kind === "google" && !this.responseStarted)) && !refreshed) {
						refreshed = true;
						forceRefresh = true;
						continue;
					}
					if ((me.code && NON_RETRYABLE_CODES.has(me.code)) || isContextOverflowError(me.status, me.code, me.body)) {
						throw me;
					}
					const isRateLimit =
						me.code === "rate_limit_exceeded" ||
						me.code === "rate_limit_error" ||
						me.code === "RESOURCE_EXHAUSTED";
					const canRetry =
						err.status === 408 ||
						err.status === 409 ||
						(err.status === 429 && isRateLimit) ||
						((err.status === 429 || err.status >= 500) && err.retryAfterSec !== null);
					if (!canRetry) {
						throw this.gaveUp(me);
					}
					retryAfter = err.retryAfterSec;
					status = err.status;
					reason = `HTTP ${err.status}`;
					detail = extractErrorDetail(err.body);
				} else if (err instanceof StreamFailure) {
					const mappedStatus = err.code === USAGE_LIMIT_CODE ? 429 : 200;
					const me = new ModelError(mappedStatus, err.body, err.code ?? extractErrorCode(err.body));
					lastErr = me;
					if (
						(me.code && NON_RETRYABLE_CODES.has(me.code)) ||
						isImageInputError(err.body) ||
						isContextOverflowError(me.status, me.code, me.body) ||
						(this.editedPending && rejectsTranscriptEdit(me))
					) {
						throw me;
					}
					retryAfter = err.retryAfterSec;
					if ((err.code === "server_overloaded" || err.code === "policy_capacity_unavailable") && retryAfter === null) {
						throw me;
					}
					status = mappedStatus;
					reason = `the stream failed (${err.code ?? "error"})`;
					detail = extractErrorDetail(err.body);
				} else if (err instanceof StreamInterrupted) {
					lastErr = err;
					reason = connectionProblem(err);
					detail = err.message;
				} else if (isNetworkError(err)) {
					// Upstream runtime/agent.py:1302-1315
					lastErr = err;
					reason = connectionProblem(err);
					if (isLocalRefusedError(err, this.cfg.api_base)) {
						throw this.gaveUp(err, true);
					}
					if (isConnectionFailure(err) && this.cfg.unbounded_connection_retries) {
						const wait = Math.min(CONNECTION_RETRY_DELAY_S * Math.pow(2, Math.min(connectionRetries, 4)), 60);
						if (
							!(await this.backoff(
								wait,
								reason,
								connectionRetries,
								null,
								reason,
								"connection",
								null,
							))
						) {
							break;
						}
						connectionRetries += 1;
						continue;
					}
				} else {
					// Upstream runtime/agent.py:1316-1318
					throw err;
				}
			}

			this.checkCancel();
			if (retries >= streamLimit) {
				// Upstream runtime/agent.py:1320-1327: fall back from WebSocket to HTTP after stream retries run out.
				if (this.lastTransport === "websocket" && !this.wsDisabled) {
					if (retryAfter !== null) {
						if (!(await this.backoff(retryAfter, reason, retries, status, detail, "stream", streamLimit))) {
							break;
						}
					}
					this.fallbackHttp(detail || reason);
					retries = 0;
					continue;
				}
				break;
			}
			const wait = retryAfter ?? retryDelaySec(retries);
			if (!(await this.backoff(wait, reason, retries, status, detail, "stream", streamLimit))) {
				break;
			}
			retries += 1;
		}

		throw this.gaveUp(lastErr);
	}

	private setAccountedResponse(key: string, state: AccountedResponseState): void {
		if (!this.accountedResponses.has(key) && this.accountedResponses.size >= MAX_ACCOUNTED_RESPONSES) {
			const oldest = this.accountedResponses.entries().next();
			if (!oldest.done) {
				const [oldKey, oldState] = oldest.value;
				this.accountedResponses.delete(oldKey);
				if (!oldState.costKnown) {
					this.unknownCostPermanent = true;
				}
			}
		}
		this.accountedResponses.set(key, state);
	}

	private recomputeCostKnown(): void {
		if (this.unknownCostPermanent) {
			this.meta.cost_known = false;
			return;
		}
		for (const entry of this.accountedResponses.values()) {
			if (!entry.costKnown) {
				this.meta.cost_known = false;
				return;
			}
		}
		this.meta.cost_known = true;
	}

	public accountKeepaliveUsage(usage: UsageDetails): void {
		const inp = usage.input_tokens;
		const cached = usage.input_tokens_details.cached_tokens;
		const written = usage.input_tokens_details.cache_write_tokens;
		const out = usage.output_tokens;
		const reasoning = usage.output_tokens_details.reasoning_tokens;
		const { costUsd, known } = computeUsageCost({
			model: this.cfg.model,
			usage,
			overridePricing: this.cfg.pricing_per_token,
			homeDir: this.authStore.root,
		});
		// Stop refreshing if the server performed even a partial rewrite or emitted output tokens.
		const hit = cached >= this.lastCacheTokens && written === 0 && out === 0;
		if (!hit) {
			this.lastCacheWire = null;
		}
		const seq = (this.meta.cache_keepalives ?? 0) + 1;
		// Record the uniquely sequenced journal entry before updating meta.json so a crash
		// between the two writes is deterministically replayed once on resume.
		this.journal("cache_keepalive", {
			ok: true,
			seq,
			hit,
			input_tokens: inp,
			cached_tokens: cached,
			cache_write_tokens: written,
			output_tokens: out,
			reasoning_tokens: reasoning,
			cost_usd: known ? Math.round(costUsd * 1e6) / 1e6 : null,
			raw_cost_usd: known ? costUsd : null,
			cost_known: known,
		});
		if (!known) {
			this.unknownCostPermanent = true;
		}
		this.recomputeCostKnown();
		this.meta.input_tokens += inp;
		this.meta.cached_tokens += cached;
		this.meta.cache_write_tokens += written;
		this.meta.output_tokens += out;
		this.meta.reasoning_tokens += reasoning;
		this.meta.cost_usd = Math.round((this.meta.cost_usd + costUsd) * 1e6) / 1e6;
		this.keepaliveCountOnWire += 1;
		this.keepaliveSpentOnWireUsd += costUsd;
		this.meta.cache_keepalives = seq;
		this.meta.cache_keepalive_cost_usd =
			Math.round(((this.meta.cache_keepalive_cost_usd ?? 0) + costUsd) * 1e6) / 1e6;
		this.saveMeta();
	}

	public accountUsage(resp: NormalizedModelResponse): void {
		const u = resp.usage;
		const key = resp.response_id
			? JSON.stringify([this.provider.name, this.cfg.api_base, resp.response_id])
			: null;
		const existing = key ? this.accountedResponses.get(key) : undefined;
		const needCall = !existing?.callCounted;
		const needUsage = u !== null && !existing?.usageCounted;
		if (!needCall && !needUsage) return;

		const latencyS = resp._latency_s ?? 0;
		if (needCall) {
			this.meta.model_calls += 1;
			this.meta.model_latency_s =
				Math.round((this.meta.model_latency_s + latencyS) * 10) / 10;
			this.lastResponseId = key;
		}

		if (needUsage && u !== null) {
			const inp = u.input_tokens;
			const cached = u.input_tokens_details.cached_tokens;
			const written = u.input_tokens_details.cache_write_tokens;
			const out = u.output_tokens;
			const reasoning = u.output_tokens_details.reasoning_tokens;

			const { costUsd, known } = computeUsageCost({
				model: this.cfg.model,
				usage: u,
				overridePricing: this.cfg.pricing_per_token,
				homeDir: this.authStore.root,
			});
			if (!known) {
				this.unknownCostPermanent = true;
			}
			if (key) {
				this.setAccountedResponse(key, { callCounted: true, usageCounted: true, costKnown: known });
			}
			this.recomputeCostKnown();

			this.meta.input_tokens += inp;
			this.meta.cached_tokens += cached;
			this.meta.cache_write_tokens += written;
			this.meta.output_tokens += out;
			this.meta.reasoning_tokens += reasoning;
			this.meta.cost_usd = Math.round((this.meta.cost_usd + costUsd) * 1e6) / 1e6;
			if (needCall || (key !== null && key === this.lastResponseId)) {
				const providerContext =
					this.cfg.provider === "copilot" &&
					typeof resp._provider_context_tokens === "number" &&
					Number.isSafeInteger(resp._provider_context_tokens) &&
					resp._provider_context_tokens > 0
						? resp._provider_context_tokens
						: null;
				this.meta.last_context_tokens = providerContext ?? inp;
				this.contextEst = null;
			}

			this.journal("model_call", {
				request: this.activeReqNum,
				...(resp.response_id ? { response_id: resp.response_id } : {}),
				model: resp.model,
				request_model: this.cfg.model,
				...(this.compacting ? { purpose: "compaction" } : {}),
				status: resp.status,
				input_tokens: inp,
				cached_tokens: cached,
				cache_write_tokens: written,
				output_tokens: out,
				reasoning_tokens: reasoning,
				cost_usd: known ? Math.round(costUsd * 1e6) / 1e6 : null,
				latency_s: Math.round((needCall ? latencyS : 0) * 10) / 10,
				...(resp.incomplete_details ? { incomplete: resp.incomplete_details } : {}),
			});
			return;
		}

		if (
			this.cfg.provider === "copilot" &&
			typeof resp._provider_context_tokens === "number" &&
			Number.isSafeInteger(resp._provider_context_tokens) &&
			resp._provider_context_tokens > 0 &&
			(needCall || (key !== null && key === this.lastResponseId))
		) {
			this.meta.last_context_tokens = resp._provider_context_tokens;
			this.contextEst = null;
		}
		if (key) {
			this.setAccountedResponse(key, { callCounted: true, usageCounted: false, costKnown: false });
		} else {
			this.unknownCostPermanent = true;
		}
		this.recomputeCostKnown();

		this.journal("model_call", {
			request: this.activeReqNum,
			...(resp.response_id ? { response_id: resp.response_id } : {}),
			model: resp.model,
			request_model: this.cfg.model,
			...(this.compacting ? { purpose: "compaction" } : {}),
			status: resp.status,
			input_tokens: null,
			cached_tokens: null,
			cache_write_tokens: null,
			output_tokens: null,
			reasoning_tokens: null,
			cost_usd: null,
			latency_s: Math.round(latencyS * 10) / 10,
			...(resp.incomplete_details ? { incomplete: resp.incomplete_details } : {}),
		});
	}

	private currentContextTokensEstimate(): number {
		const baseline = this.meta.compaction_usage;
		if (
			baseline &&
			baseline.tokens > 0 &&
			baseline.count <= this.items.length &&
			matchesFingerprint(this.items.slice(0, baseline.count), baseline.prefix) &&
			matchesFingerprint(
				[this.cfg.model, this.provider.name, this.prompt, this.tools as unknown as JsonValue],
				baseline.request,
			)
		) {
			return baseline.tokens + estimateTokensForValue(this.items.slice(baseline.count));
		}
		return (
			estimateTokensForValue(this.prompt) +
			estimateTokensForValue(this.tools as unknown as JsonValue) +
			estimateTokensForValue(this.items)
		);
	}

	public async compactContext(force: boolean = false): Promise<boolean> {
		const opts = resolvedCompactionSettings(this.cfg);
		const overhead =
			estimateTokensForValue(this.prompt) + estimateTokensForValue(this.tools as unknown as JsonValue);
		const effective = fallbackCompactionSettings(this.cfg, opts, overhead);
		const limit = compactionThreshold(this.cfg, effective);
		if (!force && limit === null) {
			return false;
		}
		const before = this.currentContextTokensEstimate();
		if (!force && limit !== null && before <= limit) {
			return false;
		}
		let prepared = prepareCompaction(this.items, effective.keep_recent_tokens);
		if (!opts.enabled) {
			const discarded = (c: ReturnType<typeof prepareCompaction>): number =>
				c ? estimateTokensForValue([...c.history, ...c.prefix]) : 0;
			if (discarded(prepared) <= 256) {
				if (!force) return false;
				const hadCut = prepared !== null;
				prepared = null;
				const itemTokens = estimateTokensForValue(this.items);
				if (hadCut || itemTokens > 512) {
					for (const keep of [Math.floor(itemTokens * 0.5), 0]) {
						const candidate = prepareCompaction(this.items, keep);
						if (discarded(candidate) > 256) {
							prepared = candidate;
							break;
						}
					}
				}
			}
		}
		if (!prepared) return false;
		this.checkCancel();

		const originalItems = [...this.items];
		const originalSha = this.transcriptSha;
		const lastContext = this.meta.last_context_tokens;
		const prevEst = this.contextEst;
		const reason = force ? "overflow" : opts.enabled ? "threshold" : "fallback";
		this.observe({ kind: "compaction_start", tokensBefore: before, reason });

		let summary = "";
		try {
			this.compacting = true;
			const tasks: Array<{ msgs: JsonObject[]; prev: string; split: boolean }> = [
				{ msgs: prepared.history, prev: prepared.previous, split: false },
			];
			if (prepared.prefix.length > 0) {
				tasks.push({ msgs: prepared.prefix, prev: "", split: true });
			}
			const requestExtra = Object.fromEntries(
				Object.entries(this.cfg.request_extra ?? {}).filter(([key]) => !SUMMARY_REQUEST_FIELDS.has(key)),
			);
			const parts: string[] = [];
			for (const task of tasks) {
				if (task.msgs.length === 0 && !task.prev) continue;
				const costStop = this.costStop();
				if (costStop) throw new Error(costStop.summary);
				const content = buildCompactionPrompt(task.msgs, this.provider, task.prev, task.split);
				const summaryItems = [this.provider.user([{ type: "input_text", text: content }])];
				let cap = this.cfg.max_output_tokens ?? 16_384;
				if (typeof this.cfg.context_window === "number" && this.cfg.context_window > 0) {
					const summaryMargin = Math.min(1024, Math.floor(this.cfg.context_window * 0.1));
					cap = Math.min(
						cap,
						this.cfg.context_window -
							estimateTokensForValue(summaryItems) -
							estimateTokensForValue(COMPACTION_SYSTEM) -
							summaryMargin,
					);
				}
				if (cap < 256) {
					throw new Error("not enough context space to generate a summary");
				}
				this.summaryOverride = {
					prompt: COMPACTION_SYSTEM,
					items: summaryItems,
					requestEnds: this.summaryOverride?.requestEnds ?? [],
					cfg: {
						...this.cfg,
						max_output_tokens: cap,
						mid_turn_steering: false,
						parallel_tool_calls: true,
						request_extra: requestExtra,
					},
				};
				const resp = await this.callModel();
				this.accountUsage(resp);
				this.meta.last_context_tokens = lastContext;
				this.contextEst = prevEst;
				const digest = this.provider.digest(resp, false);
				if (
					resp.status !== "completed" ||
					digest.calls.length > 0 ||
					!digest.reply.trim() ||
					refusalDetails(resp) ||
					resp.stop_reason === "refusal"
				) {
					throw new Error("the summary was empty, incomplete, refused, or contained tool calls");
				}
				parts.push(`${task.split ? "## Current Task (Early Messages)\n" : ""}${digest.reply.trim()}`);
			}
			summary = parts.join("\n\n");
		} catch (err) {
			if (err instanceof CancelledError) throw err;
			const errorText =
				err instanceof ModelError
					? this.failureText(err)
					: err instanceof Error
						? err.message
						: String(err);
			this.journal("compaction_failed", { error: errorText });
			this.observe({ kind: "compaction_failed", error: errorText });
			return false;
		} finally {
			this.compacting = false;
			this.summaryOverride = null;
			this.meta.last_context_tokens = lastContext;
			this.contextEst = prevEst;
			this.saveMeta();
		}

		this.checkCancel();
		const replacement: JsonObject[] = [
			this.provider.user([{ type: "input_text", text: `${COMPACTION_PREFIX}${summary}${COMPACTION_SUFFIX}` }]),
			...prepared.kept,
		];
		if (!summary || estimateTokensForValue(replacement) >= estimateTokensForValue(originalItems)) {
			const error = "the summary would not reduce the context";
			this.journal("compaction_failed", { error });
			this.observe({ kind: "compaction_failed", error });
			return false;
		}

		this.loadTranscriptIfEdited();
		if (this.transcriptSha !== originalSha) {
			const error = "the transcript changed while summarizing; kept the edit";
			this.journal("compaction_failed", { error });
			this.observe({ kind: "compaction_failed", error });
			return false;
		}

		const archive = join(
			this.outDir,
			`compaction-${String(this.meta.turn).padStart(4, "0")}-${randomUUID().slice(0, 8)}.json`,
		);
		writeJsonAtomic(archive, { items: originalItems });
		this.trace.edit(this.meta.turn, "compaction", originalItems, replacement);
		this.items = replacement;
		this.requestEnds = [];
		delete this.meta.compaction_usage;
		this.contextEst = this.currentContextTokensEstimate();
		this.editedPending = true;
		this.saveTranscript();
		this.saveMeta();
		this.journal("compaction", {
			tokens_before: before,
			estimated_tokens_after: this.contextEst,
			old_items: originalItems.length,
			new_items: replacement.length,
			archive,
			reason,
			fallback: !opts.enabled,
		});
		this.observe({
			kind: "compaction",
			tokensBefore: before,
			estimatedTokensAfter: this.contextEst,
			oldItems: originalItems.length,
			newItems: replacement.length,
			archive,
			reason,
		});
		return true;
	}

	private outPath(callIndex: number): string {
		return join(this.outDir, `t${String(this.meta.turn).padStart(3, "0")}_c${callIndex}.txt`);
	}

	private async executeBashTool(args: JsonObject, callIndex: number, callId: string): Promise<string> {
		if (this.toolsGate) {
			await this.toolsGate();
		}
		this.checkCancel();
		const cmd = typeof args["command"] === "string" ? args["command"] : "";
		const rawTimeout = args["timeout_s"] ?? this.cfg.bash_timeout_s ?? 120;
		const parsedTimeout = Number(rawTimeout);
		if (!Number.isFinite(parsedTimeout)) {
			return `bash: timeout_s must be a number of seconds, got ${JSON.stringify(rawTimeout).slice(0, 200)}; the command was not run`;
		}
		const timeoutSec = Math.trunc(parsedTimeout);
		if (timeoutSec < 1 || timeoutSec > 86_400) {
			return `bash: timeout_s must be between 1 and 86400 seconds, got ${timeoutSec}; the command was not run`;
		}

		if (this.preBashHook) {
			const blocked = await this.preBashHook(cmd);
			if (blocked) {
				return `bash: blocked by hook: ${blocked}`;
			}
		}
		this.checkCancel();

		const env = filterEnv(process.env, this.cfg.shell_environment_policy);
		env["FREEHANDTS_SESSION"] = this.sessionDir;
		const outputFilePath = this.outPath(callIndex);

		this.onBashStart?.();
		const execPromise = this.bashExecutor.execute({
			command: cmd,
			cwd: this.cfg.workdir || "/app",
			timeoutSec,
			env,
			shellEnvironmentPolicy: this.cfg.shell_environment_policy,
			outputFilePath,
			signal: this.abortController.signal,
		});
		const execResult = await this.awaitBashWithKeepalive(execPromise, timeoutSec);
		this.checkCancel();

		if (this.postBashHook) {
			try {
				await this.postBashHook(cmd, execResult.exitCode, execResult.durationSec);
			} catch {
				// Observational hook errors never fail a turn.
			}
		}

		const fullText = readOutputWithMiddleCap(outputFilePath, cmd);
		this.meta.bash_calls += 1;
		this.journal("tool_result", {
			call_id: callId,
			tool: "bash",
			exit_code: execResult.exitCode,
			killed: execResult.killedByTimeout,
			duration_s: Math.round(execResult.durationSec * 10) / 10,
			chars: fullText.length,
			output: outputFilePath,
		});
		const shown = truncateMiddle(fullText, this.cfg.tool_output_max_chars || 40_000, outputFilePath);
		const tail = execResult.killedByTimeout
			? `[killed after ${timeoutSec}s timeout]`
			: `[exit ${execResult.exitCode}, ${execResult.durationSec.toFixed(1)}s]`;
		return (shown.trim() ? `${shown.replace(/\n+$/, "")}\n` : "") + tail;
	}

	public shiftCacheKeepaliveStart(deltaSec: number): void {
		this.cacheStartedAtSec += deltaSec;
	}

	private async awaitBashWithKeepalive(
		execPromise: Promise<BashExecutionResult>,
		timeoutSec: number,
	): Promise<BashExecutionResult> {
		const interval = this.cfg.cache_keepalive_s;
		const refreshFn = this.provider.keepalive?.bind(this.provider);
		if (
			!this.lastCacheWire ||
			!refreshFn ||
			this.keepaliveDisabled ||
			typeof interval !== "number" ||
			!(interval > 0 && interval < 300)
		) {
			return await execPromise;
		}
		const rates = resolveTokenRate({
			model: this.cfg.model,
			tokens: this.meta.last_context_tokens,
			overridePricing: this.cfg.pricing_per_token,
			homeDir: this.authStore.root,
		});
		const readRate = rates?.cached_input ?? 0;
		const writeRate = rates ? (rates.cache_write ?? rates.input) : 0;
		if (!rates || !(readRate > 0 && readRate < writeRate)) {
			return await execPromise;
		}

		const nowSec = () => performance.now() / 1000;
		const deadlineSec = nowSec() + timeoutSec;
		const cap = this.cfg.cache_keepalive_max;
		const maxRefreshes =
			typeof cap === "number" && Number.isInteger(cap) ? Math.max(0, cap) : 200;
		const wireWriteSavings = this.lastCacheTokens * (writeRate - readRate);

		let commandDone = false;
		const keepaliveAbort = new AbortController();
		const onParentAbort = () => keepaliveAbort.abort();
		if (this.abortController.signal.aborted) {
			keepaliveAbort.abort();
		} else {
			this.abortController.signal.addEventListener("abort", onParentAbort, { once: true });
		}

		const trackedExec = execPromise.finally(() => {
			commandDone = true;
			keepaliveAbort.abort();
		});

		const loopPromise = (async () => {
			while (this.keepaliveCountOnWire < maxRefreshes) {
				if (!this.lastCacheWire || commandDone || keepaliveAbort.signal.aborted) {
					break;
				}
				const now = nowSec();
				const dueSec = Math.max(0, this.cacheStartedAtSec + interval - now);
				if (dueSec >= deadlineSec - now) {
					break;
				}
				if (dueSec > 0) {
					const wokeEarly = await new Promise<boolean>((resolve) => {
						if (commandDone || keepaliveAbort.signal.aborted) {
							resolve(true);
							return;
						}
						const onAbort = () => {
							clearTimeout(timer);
							resolve(true);
						};
						const timer = setTimeout(() => {
							keepaliveAbort.signal.removeEventListener("abort", onAbort);
							resolve(false);
						}, dueSec * 1000);
						timer.unref?.();
						keepaliveAbort.signal.addEventListener("abort", onAbort, { once: true });
					});
					if (wokeEarly || commandDone || keepaliveAbort.signal.aborted || !this.lastCacheWire) {
						break;
					}
				}

				const activeWire = this.lastCacheWire;
				if (!activeWire) break;
				const measuredPromptTokens = Math.max(
					this.lastCacheTokens,
					activeWire.totalInputTokens ?? 0,
				);
				const uncachedTokens = Math.max(0, measuredPromptTokens - this.lastCacheTokens);
				const expectedHitCost = this.lastCacheTokens * readRate + uncachedTokens * rates.input;
				if (this.keepaliveSpentOnWireUsd + expectedHitCost >= wireWriteSavings) {
					break;
				}
				if (this.cfg.max_cost_usd !== null || this.cfg.max_session_cost_usd !== null) {
					const wireByteEstTokens = Math.ceil(Buffer.byteLength(activeWire.body, "utf8") / 3);
					const reserveTokens = Math.max(measuredPromptTokens, this.meta.last_context_tokens);
					const probePoints = [
						0,
						measuredPromptTokens,
						reserveTokens,
						wireByteEstTokens,
						1_000_000_000,
					];
					let worstPerToken = 0;
					let anyRateMissing = false;
					for (const probeTokens of probePoints) {
						const tierRate = resolveTokenRate({
							model: this.cfg.model,
							tokens: probeTokens,
							overridePricing: this.cfg.pricing_per_token,
							homeDir: this.authStore.root,
						});
						if (!tierRate) {
							anyRateMissing = true;
							break;
						}
						const candidate = Math.max(tierRate.cache_write ?? tierRate.input, tierRate.input);
						if (candidate > worstPerToken) {
							worstPerToken = candidate;
						}
					}
					if (anyRateMissing || !(worstPerToken > 0)) {
						break;
					}
					const worstRefreshCost = reserveTokens * worstPerToken;
					const worstAfterCost = this.meta.cost_usd + worstRefreshCost;
					if (
						(this.cfg.max_cost_usd !== null && worstAfterCost > this.cfg.max_cost_usd) ||
						(this.cfg.max_session_cost_usd !== null && worstAfterCost > this.cfg.max_session_cost_usd)
					) {
						break;
					}
				}
				if (nowSec() - this.cacheStartedAtSec >= 300) {
					break;
				}
				if (commandDone || keepaliveAbort.signal.aborted || nowSec() >= deadlineSec) {
					break;
				}
				await this.refreshPromptCache(
					activeWire,
					refreshFn,
					deadlineSec,
					() => commandDone,
					keepaliveAbort.signal,
				);
			}
		})().catch((err) => {
			this.lastCacheWire = null;
			if (!commandDone && !this.abortController.signal.aborted) {
				this.log(`prompt cache keep-alive failed (${err instanceof Error ? err.name : "Error"})`);
			}
		});

		try {
			return await trackedExec;
		} finally {
			commandDone = true;
			keepaliveAbort.abort();
			this.abortController.signal.removeEventListener("abort", onParentAbort);
			await loopPromise;
		}
	}

	private async refreshPromptCache(
		wire: CacheKeepaliveWire,
		refreshFn: (wire: CacheKeepaliveWire, options: CacheKeepaliveSendOptions) => Promise<UsageDetails>,
		deadlineSec: number,
		isCommandDone: () => boolean,
		signal: AbortSignal,
	): Promise<void> {
		const nowSec = () => performance.now() / 1000;
		const leftSec = deadlineSec - nowSec();
		if (leftSec <= 0 || isCommandDone() || signal.aborted) {
			this.lastCacheWire = null;
			return;
		}

		this.cacheStartedAtSec = nowSec();
		const reqController = new AbortController();
		const abortedSentinel = Symbol("keepaliveAborted");
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		const onParentAbort = () => reqController.abort();
		if (signal.aborted) {
			reqController.abort();
		} else {
			signal.addEventListener("abort", onParentAbort, { once: true });
		}

		const abortWait = new Promise<typeof abortedSentinel>((resolve) => {
			if (reqController.signal.aborted || isCommandDone()) {
				reqController.abort();
				resolve(abortedSentinel);
				return;
			}
			const finishAbort = () => {
				if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
				reqController.abort();
				resolve(abortedSentinel);
			};
			reqController.signal.addEventListener("abort", finishAbort, { once: true });
			deadlineTimer = setTimeout(finishAbort, Math.max(1, leftSec * 1000));
			deadlineTimer.unref?.();
		});

		let status: number | null = null;
		const sendTask = (async (): Promise<UsageDetails | null> => {
			try {
				const creds = await resolveConnectionCredentials(this.cfg, this.authStore, {
					signal: reqController.signal,
				});
				if (!creds.token && creds.kind !== "none") {
					return null;
				}
				const timeoutMs = Math.min(Math.max(1_000, this.cfg.stream_idle_timeout_ms), 30_000);
				return await refreshFn(wire, {
					token: creds.token,
					credentialKind: creds.kind,
					googleQuotaProject: creds.quotaProjectId ?? null,
					timeoutMs,
					signal: reqController.signal,
				});
			} catch (err) {
				if (err instanceof HTTPStatusError || err instanceof ModelError) {
					status = err.status;
				}
				return null;
			}
		})();

		let outcome: UsageDetails | null | typeof abortedSentinel;
		try {
			outcome = await Promise.race([sendTask, abortWait]);
		} finally {
			if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
			signal.removeEventListener("abort", onParentAbort);
			reqController.abort();
			void sendTask.catch(() => {});
		}

		if (outcome === abortedSentinel || isCommandDone() || signal.aborted || nowSec() >= deadlineSec) {
			this.lastCacheWire = null;
			return;
		}
		if (outcome === null) {
			this.lastCacheWire = null;
			if (status === 400 || status === 404 || status === 422) {
				this.keepaliveDisabled = true;
			}
			this.journal("cache_keepalive", { ok: false, status });
			return;
		}
		this.accountKeepaliveUsage(outcome);
	}

	private handleRefusal(resp: NormalizedModelResponse): string | null {
		const details = refusalDetails(resp);
		if (!details) return null;
		const category = typeof details["category"] === "string" ? details["category"] : null;
		const discarded = Array.isArray(resp.output) ? resp.output.length : 1;
		this.journal("refusal", { details, discarded_blocks: discarded });
		this.trace.note(this.activeReqNum, "refusal", { category, discarded_blocks: discarded });
		this.log(`classifier refusal [${category ?? "unknown"}] on ${this.cfg.model}: stopped`);
		return (
			`the model's safety classifier declined this turn${category ? ` (${category})` : ""}; ` +
			"nothing from that response was kept or run"
		);
	}

	private failureText(exc: ModelError): string {
		let host = "the service";
		try {
			host = new URL(this.cfg.api_base).hostname || host;
		} catch {
			// Keep default host label.
		}
		const rawDetail = exc.status ? extractErrorDetail(exc.body) : exc.body;
		const detail = /[.!?]$|https?:\/\/\S+$/.test(rawDetail) ? rawDetail : `${rawDetail}.`;
		const retried = exc.retriedSec > 0 ? `, still after retrying for ${Math.round(exc.retriedSec)}s` : "";
		if (exc.status === 0) return `No answer from ${host}${retried}: ${detail}`;
		if (exc.status === 401 && this.cfg.provider === "copilot") {
			return "GitHub Copilot sign-in expired. Run `fht login copilot`.";
		}
		if (exc.status === 401) {
			if (this.meta.auth === "google") {
				return `${host} did not accept the Google Cloud sign-in (HTTP 401): ${detail} Run gcloud auth application-default login or check workload identity permissions.`;
			}
			const isChatGpt = this.meta.auth === "chatgpt";
			const envName = resolveProviderKeyEnv(this.cfg);
			if (!envName && !isChatGpt) {
				return `No API key was sent to ${host} (HTTP 401): ${detail} Pass --api-key-env <VAR> or set "api_key_env" in config.json.`;
			}
			const fix = isChatGpt
				? `Run ${this.loginHint} to sign in again.`
				: `Check the key in $${envName}, or save a new one with ${this.loginHint}.`;
			return `${host} did not accept the ${isChatGpt ? "ChatGPT sign-in" : "API key"} (HTTP 401): ${detail} ${fix}`;
		}
		if (exc.status === 402 || exc.code === "insufficient_quota") {
			return `${host} says the account has no credit or quota left (HTTP ${exc.status}): ${detail}`;
		}
		if (exc.status === 404) {
			return `${host} does not know the model ${this.cfg.model} or the address (HTTP 404): ${detail} Pick another model with /model, or check api_base.`;
		}
		if (exc.status === 429) {
			return `${host} is limiting requests from this account (HTTP 429)${retried}: ${detail}`;
		}
		if (exc.status === 200) {
			return `${host} sent a reply that could not be read${retried}: ${detail}`;
		}
		return `${host} answered HTTP ${exc.status}${retried}: ${detail}`;
	}

	public interrupted(): void {
		const kept = this.interruptedReply?.() ?? null;
		if (kept) {
			this.journal("assistant", { text: kept.text });
		}
		this.loadTranscriptIfEdited("mid-turn");
		this.provider.pairCalls(this.items, "[interrupted by the user before this finished]");
		this.notes.push("[harness] the user interrupted your previous turn.");
		this.journal("interrupt");
		if (kept) {
			this.items.push(kept.item);
		}
		this.meta.status = "idle";
		this.lastCacheWire = null;
		this.abortController = new AbortController();
		this.saveTranscript();
		this.saveMeta();
		this.clearBatchCheckpoint();
	}

	private costStop(): TurnResult | null {
		const cost = this.meta.cost_usd;
		if (this.cfg.max_cost_usd !== null && cost >= this.cfg.max_cost_usd) {
			return { status: "stopped_max_cost", summary: `max_cost_usd=${this.cfg.max_cost_usd} reached` };
		}
		if (this.cfg.max_session_cost_usd !== null && cost >= this.cfg.max_session_cost_usd) {
			return {
				status: "stopped_max_cost",
				summary: `max_session_cost_usd=${this.cfg.max_session_cost_usd} reached`,
			};
		}
		return null;
	}

	public async runTurn(interactive: boolean = false, knownCalls?: Set<string>): Promise<TurnResult> {
		const startTurn = this.meta.turn;
		this.meta.src_hash = runtimeSourceHash();
		let emptyReplies = 0;
		const progress = this.cfg.progress_updates ? new ProgressReminder() : null;
		let overflowCompacted = false;

		while (true) {
			if (this.cfg.max_turns && this.meta.turn - startTurn >= this.cfg.max_turns) {
				return { status: "stopped_max_turns", summary: `max_turns=${this.cfg.max_turns} reached` };
			}
			if (this.cfg.max_session_turns !== null && this.meta.turn >= this.cfg.max_session_turns) {
				return {
					status: "stopped_max_turns",
					summary: `max_session_turns=${this.cfg.max_session_turns} reached`,
				};
			}
			const costStop = this.costStop();
			if (costStop) return costStop;

			this.checkCancel();
			this.loadTranscriptIfEdited();
			const frozen = this.captureLocalTranscriptImages();
			if (frozen !== this.items) {
				this.items = frozen;
				this.saveTranscript();
			}
			this.flushNotes();

			const drained = this.takePending();
			for (const pending of drained) {
				this.appendUserItem(pending.text, pending.images);
				this.journal("user", { text: pending.text, queued: true, images: pending.images.length });
				this.observe({ kind: "delivered", text: pending.text, images: pending.images.length, ...(pending.id === undefined ? {} : { id: pending.id }) });
			}
			if (drained.length > 0) {
				this.saveTranscript();
			}

			this.meta.turn += 1;
			let compactedThisTurn = false;
			if (!overflowCompacted) {
				compactedThisTurn = await this.compactContext(false);
				const costStop = this.costStop();
				if (costStop) return costStop;
			}

			if (progress !== null) {
				const reminderNote = progress.note();
				if (reminderNote) {
					this.appendNote(reminderNote);
					this.journal("progress_reminder", { count: progress.sentCount });
					this.saveTranscript();
				}
			}

			this.observe({ kind: "model_call", turn: this.meta.turn });
			const compactionEnabled = resolvedCompactionSettings(this.cfg).enabled;
			const trackCompactionUsage =
				compactionEnabled ||
				(this.items.length >= 2 && typeof this.cfg.context_window === "number" && this.cfg.context_window > 0);
			const usageCheckpoint = trackCompactionUsage
				? {
						count: this.items.length,
						prefix: fingerprintJson(this.items),
						request: fingerprintJson([
							this.cfg.model,
							this.provider.name,
							this.prompt,
							this.tools as unknown as JsonValue,
						]),
					}
				: null;

			this.failedRequestHistory = null;
			this.lastCacheWire = null;
			let resp: NormalizedModelResponse;
			try {
				resp = await this.callModel();
			} catch (err) {
				if (err instanceof CancelledError) throw err;
				if (err instanceof NeedLoginError) {
					return { status: "error", summary: err.message, authRequired: true };
				}
				if (!(err instanceof ModelError)) {
					throw err;
				}
				this.failedRequestHistory = fingerprintJson(this.items);
				const rejectedInput = rejectedModelInput(err);
				if (rejectedInput && /\beffort\b|\breasoning_effort\b/i.test(err.body)) {
					return { status: "error", summary: this.failureText(err) };
				}
				const isOverflow = isContextOverflowError(err.status, err.code, err.body);
				if (isOverflow) {
					if (!overflowCompacted && (await this.compactContext(true))) {
						overflowCompacted = true;
						continue;
					}
					const costStop = this.costStop();
					if (costStop) return costStop;
					const win = this.cfg.context_window ? ` of ${this.cfg.context_window.toLocaleString("en-US")}` : "";
					return {
						status: "context_full",
						summary: `the context no longer fits the model's window${win} tokens (last request: ${this.meta.last_context_tokens.toLocaleString("en-US")} tokens before this turn)`,
					};
				}
				if (this.editedPending && rejectsTranscriptEdit(err)) {
					const good = this.readLastGood();
					if (good) {
						this.items = good;
						const reason = err.status === 400 || err.status === 422 ? `HTTP ${err.status}` : "stream validation";
						this.appendNote(
							`[harness] the API rejected your edited transcript (${reason}); the last accepted transcript was restored. Error: ${err.body.slice(0, 1500)}`,
						);
						this.journal("transcript_revert", { error: err.body.slice(0, 1500) });
						this.editedPending = false;
						this.contextEst = null;
						this.saveTranscript();
						this.saveMeta();
						continue;
					}
				}
				if (err.status === 400 && UNPAIRED_TOOL_RE.test(err.body) && this.repairToolPairs() > 0) {
					continue;
				}
				if (
					((err.status === 400 || err.status === 422)
						? /image|vision|multimodal|inlineData/i.test(err.body)
						: err.status === 200 && isImageInputError(err.body)) &&
					this.provider.stripImages(this.items) > 0
				) {
					if (err.status === 400 || err.status === 422) {
						this.appendNote(
							`[harness] the API rejected an attached image (HTTP ${err.status}), so every image attached so far was removed from your transcript. Inspect such files with bash before viewing them. Error: ${err.body.slice(0, 1000)}`,
						);
					}
					this.journal("image_strip", { error: err.body.slice(0, 1000) });
					this.saveTranscript();
					this.saveMeta();
					continue;
				}
				if (
					(err.status === 400 || err.status === 422) &&
					/reasoning|encrypted|thinking|signature|thought/i.test(err.body) &&
					this.provider.stripReasoning(this.items) > 0
				) {
					this.appendNote(
						`[harness] the API rejected earlier reasoning items (HTTP ${err.status}), so they were removed from your transcript. Error: ${err.body.slice(0, 1000)}`,
					);
					this.journal("reasoning_strip", { error: err.body.slice(0, 1000) });
					this.saveTranscript();
					this.saveMeta();
					continue;
				}
				if (err.code === USAGE_LIMIT_CODE) {
					return {
						status: "stopped_usage_limit",
						summary: `Usage limit reached on your ChatGPT plan (or on FreeHandTS's share of it). Manage usage: ${USAGE_URL}`,
					};
				}
				return { status: "error", summary: this.failureText(err) };
			}

			this.editedPending = false;
			if (resp._steered && resp._steered.length > 0) {
				this.markSteered(resp._steered);
			}
			this.accountUsage(resp);
			if (
				resp._cache_keepalive &&
				!this.keepaliveDisabled &&
				typeof this.cfg.cache_keepalive_s === "number" &&
				this.cfg.cache_keepalive_s > 0
			) {
				this.lastCacheWire = resp._cache_keepalive;
				this.cacheStartedAtSec = resp._cache_keepalive.startedAtSec;
				this.lastCacheTokens = resp._cache_keepalive.cachedTokens;
				this.keepaliveCountOnWire = 0;
				this.keepaliveSpentOnWireUsd = 0;
			}
			overflowCompacted = false;
			if (usageCheckpoint && resp.usage !== null) {
				this.meta.compaction_usage = { ...usageCheckpoint, tokens: this.meta.last_context_tokens };
			}

			const refused = this.handleRefusal(resp);
			if (refused) {
				this.saveTranscript();
				this.saveMeta();
				return { status: "stopped_refusal", summary: refused };
			}

			const response = this.provider.digest(resp, this.cfg.keep_reasoning_items);
			const digest = knownCalls ? retainNewCalls(this.provider.name, response, knownCalls) : response;
			if (!digest) {
				return { status: "error", summary: "The provider returned duplicate tool call IDs without a usable reply. No commands from that response were run." };
			}
			if (digest.calls.length === 0 && !digest.reply.trim() && resp.status !== "incomplete") {
				emptyReplies += 1;
				for (const item of digest.items) {
					if (item["role"] === "user") this.items.push(item);
				}
				this.saveTranscript();
				this.saveMeta();
				if (emptyReplies >= 3) {
					return {
						status: "error",
						summary:
							"the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received",
					};
				}
				this.observe({
					kind: "retry",
					reason: "the model sent an empty reply",
					status: null,
					waitS: RETRY_DELAY_S,
					attempt: emptyReplies,
					maxRetries: 2,
					layer: "empty",
					detail: "",
				});
				await this.sleepCancelable(RETRY_DELAY_S);
				continue;
			}
			emptyReplies = 0;

			if (progress !== null) {
				progress.observe(digest.reply);
			}
			const digestStartIdx = this.items.length;
			this.items.push(...digest.items);
			if (resp.status === "incomplete") {
				this.notes.push(
					`[harness] the model response was cut off: ${formatModelJson(resp.incomplete_details ?? null)}`,
				);
			}
			if (digest.reply) {
				this.journal("assistant", { text: digest.reply });
			}
			if (digest.calls.length > 0 || resp.status === "incomplete") {
				this.observe({ kind: "assistant_part", text: digest.reply });
			}
			if (resp.input_transformations !== undefined) {
				this.journal("input_transformations", { entries: resp.input_transformations });
			}

			let batchId: string | null = null;
			if (digest.calls.length > 0) {
				batchId = randomUUID();
				const baseLen = Math.min(this.diskTranscriptLen, digestStartIdx);
				writeBatchCheckpointStart(this.batchCheckpointPath(), {
					v: 1,
					kind: "batch_start",
					batch_id: batchId,
					provider: this.provider.name,
					base_transcript_sha: this.transcriptSha,
					prefix_items: this.items.slice(baseLen, digestStartIdx),
					digest_items: digest.items,
					call_ids: digest.calls.map((call) => call.call_id),
					notes: [...this.notes],
					meta: this.batchCheckpointMeta(),
				});
			}

			for (let k = 1; k <= digest.calls.length; k += 1) {
				this.checkCancel();
				const call = digest.calls[k - 1]!;
				let parsedArgs: JsonObject = {};
				let toolResultText: string | null = null;
				try {
					const rawArgs: unknown = JSON.parse(call.arguments || "{}");
					const validationErr = call.invalid ?? validateBashArguments(call.name, rawArgs);
					if (validationErr) {
						toolResultText = validationErr;
					} else if (isJsonObject(rawArgs)) {
						parsedArgs = rawArgs;
					}
				} catch (err) {
					toolResultText = `${call.name}: arguments are not valid JSON (${err instanceof Error ? err.message : String(err)})`;
				}

				this.meta.tool_calls += 1;
				this.journal("tool_call", {
					call_id: call.call_id,
					tool: call.name,
					args: JSON.stringify(parsedArgs),
				});
				this.observe({
					kind: "tool_start",
					name: call.name,
					callId: call.call_id,
					args: parsedArgs,
					outputPath: call.name === "bash" && toolResultText === null ? this.outPath(k) : null,
				});

				if (toolResultText === null) {
					try {
						if (call.name === "bash") {
							toolResultText = await this.executeBashTool(parsedArgs, k, call.call_id);
						} else {
							toolResultText = `unknown tool ${call.name}`;
						}
					} catch (err) {
						if (err instanceof CancelledError) throw err;
						toolResultText = `${call.name}: the tool call failed (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)})`;
						this.journal("tool_error", { call_id: call.call_id, tool: call.name, error: toolResultText.slice(0, 3000) });
					}
				}

				const resultItem = this.provider.toolResult(call.call_id, toolResultText);
				this.items.push(resultItem);
				if (batchId !== null) {
					appendBatchCheckpointResult(this.batchCheckpointPath(), {
						v: 1,
						kind: "tool_result",
						batch_id: batchId,
						call_id: call.call_id,
						item: resultItem,
						tool_calls: this.meta.tool_calls,
						bash_calls: this.meta.bash_calls,
					});
				}
				this.observe({
					kind: "tool_end",
					name: call.name,
					callId: call.call_id,
					args: parsedArgs,
					result: toolResultText,
				});
			}

			if (digest.calls.length > 0 && this.cfg.provider === "copilot") {
				this.contextEst = this.meta.last_context_tokens + estimateTokensForValue(this.items.slice(digestStartIdx));
			}

			this.loadTranscriptIfEdited("mid-turn");
			this.flushNotes();
			if (this.cfg.status_line) {
				this.appendNote(this.statusLine());
			}
			this.saveTranscript();
			this.saveMeta();
			if (batchId !== null) {
				this.clearBatchCheckpoint();
			}
			this.log(
				`${this.statusLine().slice(10)} | ${digest.calls.length} tool calls | ${this.items.length} items`,
			);

			if (digest.calls.length === 0 && resp.status !== "incomplete") {
				return {
					status: interactive ? "replied" : "done",
					summary: digest.reply,
				};
			}
		}
	}

	private async withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
		const lockPath = join(this.stateDir, "session.lock");
		try {
			return await withFileLock(lockPath, fn, { nonBlocking: true });
		} catch (err) {
			if (err instanceof Error && err.message.startsWith("LOCK_HELD:")) {
				throw new SessionBusyError(
					`session ${basename(this.sessionDir)} is already running in another FreeHandTS process`,
				);
			}
			throw err;
		}
	}

	public finish(status: string, summary: string): void {
		this.lastCacheWire = null;
		this.meta.status = status;
		this.meta.finish_summary = summary;
		writeFileSync(join(this.logDir, "result.md"), `# ${status}\n\n${summary}\n`, "utf8");
		this.journal("finish", { status, summary: summary.slice(0, 2000) });
		this.saveTranscript();
		this.saveMeta();
		this.clearBatchCheckpoint();
		const costStr = this.meta.cost_known ? `$${this.meta.cost_usd.toFixed(2)}` : "cost unknown";
		this.log(`finished: ${status} after ${this.meta.turn} turns, ${costStr}`);
	}

	public async runHeadless(): Promise<number> {
		return await this.withSessionLock(async () => {
			const resumed = this.start();
			if (!resumed) {
				const taskFile = join(this.sessionDir, "task.md");
				const taskText = existsSync(taskFile) ? readFileSync(taskFile, "utf8") : "No task given.";
				this.items = [this.provider.user([{ type: "input_text", text: taskText }])];
				this.saveTranscript();
				this.saveMeta();
				this.log(
					`start: model=${this.cfg.model} effort=${this.cfg.reasoning_effort} api=${this.cfg.api_base}`,
				);
			} else {
				this.recoverInterruptedBatch();
				this.loadTranscriptIfEdited("between turns");
				if (!this.editedPending) this.repairToolPairs();
				this.log(`resumed at turn ${this.meta.turn} (${this.items.length} items)`);
			}
			try {
				const result = await this.runTurn(false);
				this.finish(result.status, result.summary);
				return result.status === "error" || result.status === "stopped_usage_limit" ? 1 : 0;
			} catch (err) {
				if (err instanceof CancelledError) {
					this.interrupted();
					this.finish("interrupted", "interrupted by the user");
				} else {
					this.saveCrash(err);
				}
				throw err;
			}
		});
	}

	private crashSummary(err: unknown): string {
		const fallback = "harness process crashed; see .state/last_error.txt";
		const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
		const singleLine = raw.replace(/\s+/g, " ").trim();
		return singleLine ? singleLine.slice(0, 500) : fallback;
	}

	private saveCrash(err: unknown, interactive: boolean = false): void {
		const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
		const summary = interactive
			? this.crashSummary(err)
			: "harness process crashed; see .state/last_error.txt";
		this.meta.status = "error";
		this.meta.crashes += 1;
		this.meta.finish_summary = summary;
		delete this.meta.failed_request;
		this.failedRequestHistory = null;
		this.lastCacheWire = null;
		try {
			writeFileSync(join(this.stateDir, "last_error.txt"), stack, "utf8");
			this.loadTranscriptIfEdited("mid-turn");
			this.saveTranscript(false);
			if (interactive) {
				this.journal("turn_end", { status: "error", summary });
			}
			this.saveMeta();
			this.clearBatchCheckpoint();
		} catch {
			// Keep the original error when the session files cannot be saved.
		}
	}

	public async addUserContext(text: string): Promise<boolean> {
		try {
			await this.editSession((addContext) => addContext(text));
			return true;
		} catch (err) {
			if (err instanceof SessionBusyError) return false;
			throw err;
		}
	}

	private appendUserContext(text: string): void {
		this.loadTranscriptIfEdited("between turns");
		this.appendUserItem(text);
		this.journal("user", { text, context_only: true });
		this.saveTranscript();
		this.saveMeta();
	}

	public async submit(
		text: string,
		images: readonly ResponseImagePart[] = [],
		clearCancel: boolean = true,
		options?: InteractiveTurnHooks & {
			readonly headless?: boolean;
			readonly prepare?: (text: string) => string;
		},
	): Promise<TurnResult> {
		return await this.runInteractive(options, () => {
			if (clearCancel) {
				this.resetCancel();
			}
			this.checkCancel();
			this.recoverInterruptedBatch();
			this.loadTranscriptIfEdited("between turns");
			if (!this.editedPending) this.repairToolPairs();
			text = options?.prepare?.(text) ?? text;
			this.flushNotes();
			this.appendUserItem(text, images);
			this.journal("user", { text, images: images.length });
			return undefined;
		});
	}

	public async retryFailedRequest(id: string, hooks?: InteractiveTurnHooks): Promise<TurnResult> {
		return await this.runInteractive(hooks, () => {
			this.resetCancel();
			this.checkCancel();
			this.recoverInterruptedBatch();
			this.loadPrompt();
			const failure = readFailedRequest(this.meta);
			const transcript = join(this.sessionDir, "transcript.json");
			const legacyEnvPrompt =
				failure !== undefined && failure.prompt_path_env && this.rawPrompt.includes("{transcript_path}")
					? this.renderSessionPrompt(this.rawPrompt, "$FREEHANDTS_SESSION/transcript.json")
					: null;
			const requestMatches =
				failure !== undefined &&
				(failure.request === this.requestIdentity() ||
					(legacyEnvPrompt !== null && failure.request === this.requestIdentity(legacyEnvPrompt)));
			if (!failure || failure.id !== id || !requestMatches ||
				this.editedPending || !existsSync(transcript) ||
				sha256Bytes(readFileSync(transcript)) !== failure.transcript_sha || this.provider.openCalls(this.items).length) {
				throw new Error("This failed request can no longer be resumed. Review the session or send a new message.");
			}
			return recordedCallIds(this.provider.name, this.items);
		});
	}

	private requestIdentity(prompt: string = this.prompt): string {
		return sha256Bytes(JSON.stringify([this.cfg, prompt]));
	}

	private async runInteractive(
		hooks: (InteractiveTurnHooks & { readonly headless?: boolean }) | undefined,
		prepare: () => Set<string> | undefined,
	): Promise<TurnResult> {
		return await this.withSessionLock(async () => {
			this.syncFromOtherProcess();
			let accepted = false;
			let result: TurnResult | null = null;
			try {
				const knownCalls = prepare();
				this.meta.status = "running";
				delete this.meta.failed_request;
				this.failedRequestHistory = null;
				this.saveTranscript();
				this.saveMeta();
				accepted = true;
				hooks?.onAccepted?.();
				result = await this.runTurn(true, knownCalls);
				const isNormalEnd = result.status === "replied" || result.status === "done";
				this.meta.status = isNormalEnd ? "idle" : result.status;
				this.meta.finish_summary = isNormalEnd ? null : result.summary;
				if (result.status === "error") {
					this.journal("turn_end", { status: result.status, summary: result.summary });
				}
				this.loadTranscriptIfEdited("between turns");
				this.saveTranscript();
				if (result.status === "error" && this.failedRequestHistory !== null && !this.editedPending && this.inbox.length === 0 &&
					this.failedRequestHistory === fingerprintJson(this.items) && this.provider.openCalls(this.items).length === 0) {
					this.meta.failed_request = {
						id: randomUUID(),
						turn: this.meta.turn,
						transcript_sha: this.transcriptSha,
						request: this.requestIdentity(),
					};
				}
				this.saveMeta();
				return result;
			} catch (err) {
				if (err instanceof CancelledError) {
					if (hooks?.onCancel) await hooks.onCancel();
					else this.interrupted();
					if (hooks?.headless) this.finish("interrupted", "interrupted by the user");
				} else if (accepted) {
					this.saveCrash(err, true);
				}
				throw err;
			} finally {
				if (accepted) await hooks?.onSettled?.(result);
			}
		});
	}
}
