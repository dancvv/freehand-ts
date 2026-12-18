import { resolveProviderKeyEnv } from "./connection-auth.js";
import { isJsonObject, isProviderName } from "./runtime-info.js";

export { isJsonObject, isProviderName };

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject;
export interface JsonObject {
	readonly [key: string]: JsonValue | undefined;
}
export type MutableJsonObject = {
	[key: string]: JsonValue | undefined;
};

export type SessionId = string & { readonly __brand: "SessionId" };
export type Sha256Hex = string & { readonly __brand: "Sha256Hex" };
export type ConnectionId = string & { readonly __brand: "ConnectionId" };

export function parseSessionId(raw: string): SessionId {
	const trimmed = raw.trim();
	if (!trimmed || /[/\\\0]/.test(trimmed)) {
		throw new Error(`Invalid session id: ${raw}`);
	}
	return trimmed as SessionId;
}

export function parseSha256Hex(raw: string): Sha256Hex {
	if (!/^[a-f0-9]{64}$/i.test(raw)) {
		throw new Error(`Invalid sha256 hex: ${raw}`);
	}
	return raw.toLowerCase() as Sha256Hex;
}

export function parseConnectionId(raw: string): ConnectionId {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("Connection id cannot be empty");
	}
	return trimmed as ConnectionId;
}

export type ProviderName = "openai-responses" | "anthropic" | "gemini" | "openai-chat" | "copilot";
export const COPILOT_ENDPOINT = "https://api.githubcopilot.com";
export type AuthMode = "auto" | "chatgpt" | "google" | "api_key" | "none";
export type ReasoningEffort = "none" | "off" | "low" | "medium" | "high" | "xhigh" | "max" | (string & {});
export type ReasoningSummaryMode = "auto" | "concise" | "detailed" | null;
export type MidTurnSteeringMode = "auto" | boolean;
export type SendReasoningMode = "auto" | boolean;

export interface TokenRate {
	readonly input: number;
	readonly cached_input: number;
	readonly cache_write?: number;
	readonly output: number;
}

export interface ModelPricing extends TokenRate {
	readonly long?: TokenRate;
	readonly long_above?: number;
}

export interface CompactionBudgetOverride {
	readonly threshold_tokens?: number | null;
	readonly reserve_tokens?: number;
	readonly keep_recent_tokens?: number;
}

export interface CompactionSettings {
	readonly enabled: boolean;
	readonly threshold_tokens: number | null;
	readonly reserve_tokens: number;
	readonly keep_recent_tokens: number;
	readonly model_overrides: Readonly<Record<string, CompactionBudgetOverride>>;
}

export interface ShellEnvironmentPolicy {
	readonly inherit?: "all" | "core" | "none";
	readonly ignore_default_excludes?: boolean;
	readonly exclude?: readonly string[];
	readonly include_only?: readonly string[];
	readonly set?: Readonly<Record<string, string>>;
}

export interface AgentConfig {
	model: string;
	api_base: string;
	provider: ProviderName;
	api_key_env: string | null;
	auth: AuthMode;
	stream: boolean;
	prompt_cache_key: boolean;
	cache_control_mode: "auto" | "blocks";
	reasoning_effort: ReasoningEffort;
	reasoning_summary: ReasoningSummaryMode;
	service_tier: JsonValue;
	progress_updates: boolean;
	mid_turn_steering: MidTurnSteeringMode;
	max_output_tokens: number | null;
	parallel_tool_calls: boolean;
	keep_reasoning_items: boolean;
	compaction: CompactionSettings;
	workdir: string;
	bash_timeout_s: number;
	cache_keepalive_s: number | null;
	cache_keepalive_max: number | null;
	tool_output_max_chars: number;
	image_max_bytes: number;
	status_line: boolean;
	max_turns: number | null;
	max_session_turns: number | null;
	max_cost_usd: number | null;
	max_session_cost_usd: number | null;
	pricing_per_token: ModelPricing | null;
	context_window: number | null;
	shell_environment_policy: ShellEnvironmentPolicy | null;
	send_reasoning: SendReasoningMode;
	request_extra: JsonObject | null;
	accounts: Readonly<Record<string, string>> | null;
	retry_budget_s: number | null;
	request_max_retries: number;
	stream_max_retries: number;
	unbounded_connection_retries: boolean;
	stream_idle_timeout_ms: number;
	include_tool_description: boolean;
}

export const DEFAULT_COMPACTION: CompactionSettings = {
	enabled: false,
	threshold_tokens: null,
	reserve_tokens: 16_384,
	keep_recent_tokens: 20_000,
	model_overrides: {},
};

export const DEFAULT_CONFIG: AgentConfig = {
	model: "gpt-6-astra",
	api_base: "https://api.openai.com/v1",
	provider: "openai-responses",
	api_key_env: "OPENAI_API_KEY",
	auth: "auto",
	stream: true,
	prompt_cache_key: true,
	cache_control_mode: "auto",
	reasoning_effort: "high",
	reasoning_summary: null,
	service_tier: null,
	progress_updates: false,
	mid_turn_steering: "auto",
	max_output_tokens: null,
	parallel_tool_calls: true,
	keep_reasoning_items: true,
	compaction: DEFAULT_COMPACTION,
	workdir: "/app",
	bash_timeout_s: 120,
	cache_keepalive_s: 240,
	cache_keepalive_max: null,
	tool_output_max_chars: 40_000,
	image_max_bytes: 4_000_000,
	status_line: true,
	max_turns: 1000,
	max_session_turns: null,
	max_cost_usd: null,
	max_session_cost_usd: null,
	pricing_per_token: null,
	context_window: null,
	shell_environment_policy: null,
	send_reasoning: "auto",
	request_extra: null,
	accounts: null,
	retry_budget_s: null,
	request_max_retries: 4,
	stream_max_retries: 5,
	unbounded_connection_retries: true,
	stream_idle_timeout_ms: 300_000,
	include_tool_description: true,
};

export function isValidServiceTier(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 100 && !/\s/.test(value);
}

export function parseServiceTier(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (isValidServiceTier(value)) return value;
	throw new Error("Service tier must be a nonempty name, or null to leave it unspecified.");
}

function tokenRate(raw: unknown): TokenRate | null {
	if (!isJsonObject(raw) || Object.keys(raw).length === 0) return null;
	const input = raw["input"] ?? 0;
	const cached = raw["cached_input"] ?? 0;
	const output = raw["output"] ?? 0;
	if (typeof input !== "number" || typeof cached !== "number" || typeof output !== "number") return null;
	return {
		input,
		cached_input: cached,
		output,
		...(typeof raw["cache_write"] === "number" ? { cache_write: raw["cache_write"] } : {}),
	};
}

export function parseModelPricing(raw: unknown): ModelPricing | null {
	if (!isJsonObject(raw)) return null;
	const rate = tokenRate(raw);
	if (!rate) return null;
	const long = tokenRate(raw["long"]);
	return {
		...rate,
		...(long ? { long } : {}),
		...(typeof raw["long_above"] === "number" ? { long_above: raw["long_above"] } : {}),
	};
}

function validateSafeNonNegativeInt(value: unknown, label: string, min: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
		throw new Error(`${label} must be an integer >= ${min}`);
	}
	return value;
}

export function parseCompactionSettings(raw: unknown): CompactionSettings {
	if (raw === undefined || raw === null) {
		return { ...DEFAULT_COMPACTION };
	}
	if (!isJsonObject(raw)) {
		throw new Error("compaction must be a JSON object");
	}
	const allowed = new Set([
		"enabled",
		"threshold_tokens",
		"reserve_tokens",
		"keep_recent_tokens",
		"model_overrides",
	]);
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) {
			throw new Error(`unknown compaction setting: ${key}`);
		}
	}
	const enabled = raw["enabled"] === undefined ? DEFAULT_COMPACTION.enabled : raw["enabled"];
	if (typeof enabled !== "boolean") {
		throw new Error("compaction.enabled must be true or false");
	}
	const threshold_tokens =
		raw["threshold_tokens"] === undefined || raw["threshold_tokens"] === null
			? null
			: validateSafeNonNegativeInt(raw["threshold_tokens"], "compaction.threshold_tokens", 1);
	const reserve_tokens =
		raw["reserve_tokens"] === undefined
			? DEFAULT_COMPACTION.reserve_tokens
			: validateSafeNonNegativeInt(raw["reserve_tokens"], "compaction.reserve_tokens", 0);
	const keep_recent_tokens =
		raw["keep_recent_tokens"] === undefined
			? DEFAULT_COMPACTION.keep_recent_tokens
			: validateSafeNonNegativeInt(raw["keep_recent_tokens"], "compaction.keep_recent_tokens", 0);

	const overridesRaw = raw["model_overrides"];
	const model_overrides: Record<string, CompactionBudgetOverride> = {};
	if (overridesRaw !== undefined) {
		if (!isJsonObject(overridesRaw)) {
			throw new Error("compaction.model_overrides must be an object");
		}
		for (const [k, v] of Object.entries(overridesRaw)) {
			if (!k.includes("/") || !isJsonObject(v)) {
				throw new Error("compaction.model_overrides uses provider/model keys and object values");
			}
			for (const ek of Object.keys(v)) {
				if (ek !== "threshold_tokens" && ek !== "reserve_tokens" && ek !== "keep_recent_tokens") {
					throw new Error("model compaction overrides only accept token budgets");
				}
			}
			model_overrides[k] = {
				...(v["threshold_tokens"] !== undefined
					? {
							threshold_tokens:
								v["threshold_tokens"] === null
									? null
									: validateSafeNonNegativeInt(v["threshold_tokens"], `${k}.threshold_tokens`, 1),
						}
					: {}),
				...(v["reserve_tokens"] !== undefined
					? { reserve_tokens: validateSafeNonNegativeInt(v["reserve_tokens"], `${k}.reserve_tokens`, 0) }
					: {}),
				...(v["keep_recent_tokens"] !== undefined
					? {
							keep_recent_tokens: validateSafeNonNegativeInt(
								v["keep_recent_tokens"],
								`${k}.keep_recent_tokens`,
								0,
							),
						}
					: {}),
			};
		}
	}
	return { enabled, threshold_tokens, reserve_tokens, keep_recent_tokens, model_overrides };
}

export function parseAgentConfig(raw: unknown): AgentConfig {
	if (!isJsonObject(raw)) {
		throw new Error("config.json must be a JSON object");
	}
	if ("progress_updates" in raw && typeof raw["progress_updates"] !== "boolean") {
		throw new Error("progress_updates must be true or false");
	}
	const compaction = parseCompactionSettings(raw["compaction"]);
	const cfg: AgentConfig = { ...DEFAULT_CONFIG, compaction };
	if (typeof raw["model"] === "string" && raw["model"].trim()) cfg.model = raw["model"];
	if (typeof raw["api_base"] === "string") cfg.api_base = raw["api_base"];
	if (raw["provider"] !== undefined) {
		if (!isProviderName(raw["provider"])) {
			throw new Error(`Unsupported provider: ${String(raw["provider"])}`);
		}
		cfg.provider = raw["provider"];
		if (raw["api_base"] === undefined && (cfg.provider === "anthropic" || cfg.provider === "gemini")) cfg.api_base = "";
	}
	if (raw["api_key_env"] === null || typeof raw["api_key_env"] === "string") {
		cfg.api_key_env = raw["api_key_env"];
	} else {
		cfg.api_key_env = resolveProviderKeyEnv({ provider: cfg.provider, api_base: cfg.api_base });
	}
	if (
		raw["auth"] === "auto" ||
		raw["auth"] === "chatgpt" ||
		raw["auth"] === "google" ||
		raw["auth"] === "api_key" ||
		raw["auth"] === "none"
	) {
		cfg.auth = raw["auth"];
	}
	if (typeof raw["stream"] === "boolean") cfg.stream = raw["stream"];
	if (typeof raw["prompt_cache_key"] === "boolean") cfg.prompt_cache_key = raw["prompt_cache_key"];
	const cacheMode = raw["cache_control_mode"];
	const gateway = raw["gateway"];
	if (cacheMode === "auto" || cacheMode === "blocks") {
		cfg.cache_control_mode = cacheMode;
	} else if (cacheMode === undefined && isJsonObject(gateway) &&
		typeof gateway["api_base"] === "string" && gateway["api_base"]) {
		cfg.cache_control_mode = "blocks";
	}
	if (typeof raw["reasoning_effort"] === "string" && raw["reasoning_effort"].trim().length > 0) {
		cfg.reasoning_effort = raw["reasoning_effort"].trim();
	}
	if (
		raw["reasoning_summary"] === null ||
		raw["reasoning_summary"] === "auto" ||
		raw["reasoning_summary"] === "concise" ||
		raw["reasoning_summary"] === "detailed"
	) {
		cfg.reasoning_summary = raw["reasoning_summary"];
	}
	if (raw["service_tier"] !== undefined) {
		cfg.service_tier = raw["service_tier"];
	}
	if (typeof raw["progress_updates"] === "boolean") cfg.progress_updates = raw["progress_updates"];
	if (raw["mid_turn_steering"] === "auto" || typeof raw["mid_turn_steering"] === "boolean") {
		cfg.mid_turn_steering = raw["mid_turn_steering"];
	}
	if (raw["max_output_tokens"] === null || typeof raw["max_output_tokens"] === "number") {
		cfg.max_output_tokens = raw["max_output_tokens"];
	}
	if (typeof raw["parallel_tool_calls"] === "boolean") cfg.parallel_tool_calls = raw["parallel_tool_calls"];
	if (typeof raw["keep_reasoning_items"] === "boolean") cfg.keep_reasoning_items = raw["keep_reasoning_items"];
	if (typeof raw["workdir"] === "string" && raw["workdir"]) cfg.workdir = raw["workdir"];
	if (typeof raw["bash_timeout_s"] === "number") cfg.bash_timeout_s = raw["bash_timeout_s"];
	if (raw["cache_keepalive_s"] === null) {
		cfg.cache_keepalive_s = null;
	} else if (
		typeof raw["cache_keepalive_s"] === "number" &&
		Number.isFinite(raw["cache_keepalive_s"]) &&
		raw["cache_keepalive_s"] >= 0
	) {
		cfg.cache_keepalive_s = raw["cache_keepalive_s"];
	}
	if (raw["cache_keepalive_max"] === null) {
		cfg.cache_keepalive_max = null;
	} else if (
		typeof raw["cache_keepalive_max"] === "number" &&
		Number.isSafeInteger(raw["cache_keepalive_max"]) &&
		raw["cache_keepalive_max"] >= 0
	) {
		cfg.cache_keepalive_max = raw["cache_keepalive_max"];
	}
	if (typeof raw["tool_output_max_chars"] === "number") cfg.tool_output_max_chars = raw["tool_output_max_chars"];
	if (typeof raw["image_max_bytes"] === "number" && Number.isFinite(raw["image_max_bytes"]) && raw["image_max_bytes"] >= 1) {
		cfg.image_max_bytes = Math.floor(raw["image_max_bytes"]);
	}
	if (typeof raw["status_line"] === "boolean") cfg.status_line = raw["status_line"];
	if (raw["max_turns"] === null || typeof raw["max_turns"] === "number") cfg.max_turns = raw["max_turns"];
	if (raw["max_session_turns"] === null || typeof raw["max_session_turns"] === "number") {
		cfg.max_session_turns = raw["max_session_turns"];
	}
	if (raw["max_cost_usd"] === null || typeof raw["max_cost_usd"] === "number") {
		cfg.max_cost_usd = raw["max_cost_usd"];
	}
	if (raw["max_session_cost_usd"] === null || typeof raw["max_session_cost_usd"] === "number") {
		cfg.max_session_cost_usd = raw["max_session_cost_usd"];
	}
	if (raw["context_window"] === null || typeof raw["context_window"] === "number") {
		cfg.context_window = raw["context_window"];
	}
	cfg.pricing_per_token = parseModelPricing(raw["pricing_per_token"]);
	if (isJsonObject(raw["shell_environment_policy"])) {
		const pol = raw["shell_environment_policy"];
		cfg.shell_environment_policy = {
			...(pol["inherit"] === "all" || pol["inherit"] === "core" || pol["inherit"] === "none"
				? { inherit: pol["inherit"] }
				: {}),
			...(typeof pol["ignore_default_excludes"] === "boolean"
				? { ignore_default_excludes: pol["ignore_default_excludes"] }
				: {}),
			...(Array.isArray(pol["exclude"])
				? { exclude: pol["exclude"].filter((x): x is string => typeof x === "string") }
				: {}),
			...(Array.isArray(pol["include_only"])
				? { include_only: pol["include_only"].filter((x): x is string => typeof x === "string") }
				: {}),
			...(isJsonObject(pol["set"])
				? {
						set: Object.fromEntries(
							Object.entries(pol["set"]).filter((e): e is [string, string] => typeof e[1] === "string"),
						),
					}
				: {}),
		};
	}
	if (raw["send_reasoning"] === "auto" || typeof raw["send_reasoning"] === "boolean") {
		cfg.send_reasoning = raw["send_reasoning"];
	}
	if (raw["request_extra"] === null || isJsonObject(raw["request_extra"])) {
		cfg.request_extra = raw["request_extra"];
	}
	if (isJsonObject(raw["accounts"])) {
		cfg.accounts = Object.fromEntries(
			Object.entries(raw["accounts"]).filter((e): e is [string, string] => typeof e[1] === "string"),
		);
	}
	if (raw["retry_budget_s"] === null || typeof raw["retry_budget_s"] === "number") {
		cfg.retry_budget_s = raw["retry_budget_s"];
	}
	if (typeof raw["request_max_retries"] === "number") cfg.request_max_retries = raw["request_max_retries"];
	if (typeof raw["stream_max_retries"] === "number") cfg.stream_max_retries = raw["stream_max_retries"];
	if (typeof raw["unbounded_connection_retries"] === "boolean") {
		cfg.unbounded_connection_retries = raw["unbounded_connection_retries"];
	}
	if (typeof raw["stream_idle_timeout_ms"] === "number") {
		cfg.stream_idle_timeout_ms = raw["stream_idle_timeout_ms"];
	}
	if (typeof raw["include_tool_description"] === "boolean") {
		cfg.include_tool_description = raw["include_tool_description"];
	}
	if (cfg.auth === "google" && raw["gateway"]) {
		throw new Error("Google ADC requires a direct Vertex AI endpoint.");
	}
	if (cfg.provider === "copilot") {
		if (raw["api_base"] === undefined) cfg.api_base = COPILOT_ENDPOINT;
		if (raw["model"] === undefined) cfg.model = "auto";
		if (raw["api_key_env"] === undefined) cfg.api_key_env = "COPILOT_GITHUB_TOKEN";
		if (
			raw["gateway"] ||
			cfg.api_base.replace(/\/+$/, "") !== COPILOT_ENDPOINT ||
			cfg.auth !== "auto" ||
			Object.keys(cfg.request_extra ?? {}).length > 0 ||
			cfg.max_output_tokens != null
		) {
			throw new Error(
				"GitHub Copilot uses its SDK account and endpoint. Remove custom authentication, gateway, request fields and output-token limits.",
			);
		}
	}
	return cfg;
}

export type TurnStatus =
	| "done"
	| "replied"
	| "stopped_max_turns"
	| "stopped_max_cost"
	| "stopped_usage_limit"
	| "stopped_refusal"
	| "context_full"
	| "error";

export interface TurnResult {
	readonly status: TurnStatus;
	readonly summary: string;
	readonly authRequired?: boolean;
}

export interface ResponseImagePart {
	readonly type: "input_image";
	readonly image_url: string;
	readonly detail: "auto";
}

export interface ResponseTextPart {
	readonly type: "input_text";
	readonly text: string;
}

export type UserInputPart = ResponseTextPart | ResponseImagePart;

export interface UsageDetails {
	readonly input_tokens: number;
	readonly input_tokens_details: {
		readonly cached_tokens: number;
		readonly cache_write_tokens: number;
	};
	readonly output_tokens: number;
	readonly output_tokens_details: {
		readonly reasoning_tokens: number;
	};
	readonly cost_usd?: number;
}

export interface CacheKeepaliveWire {
	readonly apiBase: string;
	readonly model: string;
	readonly vertex: boolean;
	readonly cloud: boolean;
	readonly blockCache: boolean;
	readonly body: string;
	readonly startedAtSec: number;
	readonly cachedTokens: number;
	readonly totalInputTokens?: number;
}

export interface NormalizedModelResponse {
	readonly output: readonly JsonObject[] | JsonObject;
	readonly usage: UsageDetails | null;
	readonly response_id?: string;
	readonly model: string | null;
	readonly status: "completed" | "incomplete";
	readonly stop_reason?: string | null;
	readonly refusal?: JsonObject | null;
	readonly incomplete_details?: JsonObject | null;
	readonly input_transformations?: JsonValue;
	readonly _steered?: readonly string[];
	readonly _cache_keepalive?: CacheKeepaliveWire;
	readonly _provider_context_window?: number;
	readonly _provider_context_tokens?: number;
	_latency_s?: number;
}

export interface ParsedToolCall {
	readonly call_id: string;
	readonly name: string;
	readonly arguments: string;
	readonly invalid?: string | null;
}

export interface ViewedImageDimension {
	readonly kb: number;
	readonly w?: number;
	readonly h?: number;
}

export type StreamEvent =
	| { readonly kind: "response.output_text.delta"; readonly delta: string }
	| { readonly kind: "response.reasoning_summary_part.added" }
	| { readonly kind: "response.reasoning_summary_text.delta"; readonly delta: string }
	| { readonly kind: "response.reasoning_summary_part.done" }
	| { readonly kind: "response.output_item.done"; readonly item?: JsonObject }
	| { readonly kind: "response.completed" }
	| { readonly kind: "other"; readonly eventType: string; readonly raw: JsonObject };

export type CompactionReason = "threshold" | "overflow" | "fallback";

export type ObserverEvent =
	| { readonly kind: "log"; readonly message: string }
	| { readonly kind: "model_call"; readonly turn: number }
	| { readonly kind: "assistant_part"; readonly text: string }
	| { readonly kind: "stream"; readonly event: StreamEvent }
	| {
			readonly kind: "tool_start";
			readonly callId?: string;
			readonly name: string;
			readonly args: JsonObject;
			readonly outputPath: string | null;
	  }
	| {
			readonly kind: "tool_end";
			readonly callId?: string;
			readonly name: string;
			readonly args: JsonObject;
			readonly result: string;
	  }
	| {
			readonly kind: "transcript_edit";
			readonly when: "before the call" | "mid-turn" | "between turns";
			readonly before: number;
			readonly after: number;
			readonly bytesBefore: number;
			readonly bytesAfter: number;
			readonly tokensBefore: number | null;
			readonly tokensAfterEst: number | null;
			readonly imagesBefore: number;
			readonly imagesAfter: number;
			readonly viewed: readonly ViewedImageDimension[] | null;
	  }
	| {
			readonly kind: "retry";
			readonly reason: string;
			readonly status: number | null;
			readonly waitS: number;
			readonly attempt: number;
			readonly maxRetries: number | null;
			readonly layer: "request" | "stream" | "connection" | "empty";
			readonly detail: string;
	  }
	| { readonly kind: "transport_fallback"; readonly message: string; readonly detail: string }
	| { readonly kind: "delivered"; readonly text: string; readonly id?: string; readonly steered?: boolean; readonly images?: number }
	| { readonly kind: "compaction_start"; readonly tokensBefore: number; readonly reason: CompactionReason }
	| {
			readonly kind: "compaction";
			readonly tokensBefore: number;
			readonly estimatedTokensAfter: number;
			readonly oldItems: number;
			readonly newItems: number;
			readonly archive: string;
			readonly reason: CompactionReason;
	  }
	| { readonly kind: "compaction_failed"; readonly error: string };

export interface BashExecutionRequest {
	readonly command: string;
	readonly cwd: string;
	readonly timeoutSec: number;
	readonly env: Readonly<Record<string, string>>;
	/** Agent policy for the execution host. Direct callers can omit it and supply env. */
	readonly shellEnvironmentPolicy?: ShellEnvironmentPolicy | null;
	readonly outputFilePath: string;
	readonly signal: AbortSignal;
}

export interface BashExecutionResult {
	readonly exitCode: number;
	readonly killedByTimeout: boolean;
	readonly durationSec: number;
}

export interface BashExecutor {
	allowLocalImage?(path: string, cwd: string, sessionDir: string): boolean;
	execute(req: BashExecutionRequest): Promise<BashExecutionResult>;
}

export interface AgentMeta {
	turn: number;
	t0: number;
	elapsed_s?: number;
	status: string;
	finish_summary: string | null;
	failed_request?: {
		readonly id: string;
		readonly turn: number;
		readonly transcript_sha: string;
		readonly request: string;
		readonly prompt_path_env?: boolean;
	};
	model_calls: number;
	input_tokens: number;
	cached_tokens: number;
	cache_write_tokens: number;
	output_tokens: number;
	reasoning_tokens: number;
	cost_usd: number;
	cache_keepalives?: number;
	cache_keepalive_cost_usd?: number;
	last_context_tokens: number;
	model_latency_s: number;
	throttle_waits: number;
	throttle_wait_s: number;
	tool_calls: number;
	bash_calls: number;
	patches: number;
	images: number;
	restarts: number;
	crashes: number;
	transcript_edits: number;
	config_reloads: number;
	prompt_reloads: number;
	src_hash: string;
	transcript_sha: string;
	transcript_edit_pending?: boolean;
	context_sent?: boolean;
	context_item?: number | null;
	version: string;
	cost_known: boolean;
	session_id: string;
	auth: string | null;
	copilot_window?: {
		readonly model: string;
		readonly limit: number;
	};
	compaction_usage?: {
		readonly count: number;
		readonly prefix: string;
		readonly request: string;
		readonly tokens: number;
	};
}
