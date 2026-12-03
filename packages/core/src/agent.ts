import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { AuthError, AuthStore, NeedLoginError, USAGE_URL, withFileLock } from "./auth.js";
import { CallTrace, traceDir } from "./calltrace.js";
import {
	buildCompactionPrompt,
	COMPACTION_PREFIX,
	COMPACTION_SUFFIX,
	COMPACTION_SYSTEM,
	compactionThreshold,
	estimateTokensForValue,
	fingerprintJson,
	isContextOverflowError,
	prepareCompaction,
	resolvedCompactionSettings,
} from "./compaction.js";
import { HostBashExecutor, readOutputWithMiddleCap } from "./executor.js";
import { estimateTokensAfterEdit, truncateMiddle, viewedImages } from "./media.js";
import { computeUsageCost } from "./pricing.js";
import { PROGRESS_PROMPT, ProgressReminder } from "./progress.js";
import { renderPrompt, toolSpecs, VERBATIM_PROMPT, type ToolSpec } from "./prompt.js";
import {
	CancelledError,
	convertTranscript,
	FORMAT_NAMES,
	getProvider,
	HTTPStatusError,
	ModelError,
	SessionBusyError,
	StreamFailure,
	StreamInterrupted,
	TimeoutError,
	type ModelProvider,
	type ProviderSendContext,
} from "./providers/index.js";
import { filterEnv } from "./shellenv.js";
import {
	DEFAULT_CONFIG,
	isJsonObject,
	parseAgentConfig,
	type AgentConfig,
	type AgentMeta,
	type BashExecutor,
	type JsonObject,
	type JsonValue,
	type NormalizedModelResponse,
	type ObserverEvent,
	type ProviderName,
	type ResponseImagePart,
	type StreamEvent,
	type TurnResult,
} from "./types.js";

export const CORE_VERSION = "0.1.0";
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

const NO_RESULT_TEXT =
	"[harness] this tool call has no result: the agent process stopped before it returned";

const UNPAIRED_TOOL_RE =
	/`tool_use` ids were found without `tool_result` blocks|No tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses/i;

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

function isImageInputError(body: string): boolean {
	return /input_image image_url normalization error|\binvalid_image(?:_[a-z]+)?\b|\binvalid image\b|\bimage data\b.*\b(?:invalid|valid image|decode)\b/i.test(
		body,
	);
}

function extractErrorDetail(body: string): string {
	const text = body.trim();
	try {
		let data: unknown = JSON.parse(text);
		if (Array.isArray(data) && data.length > 0) data = data[0];
		if (isJsonObject(data)) {
			const inner = data["error"] ?? data;
			if (typeof inner === "string") return inner.slice(0, 400);
			if (isJsonObject(inner)) {
				for (const key of ["message", "detail", "error_description"]) {
					if (typeof inner[key] === "string" && inner[key].trim()) {
						return inner[key].trim().slice(0, 400);
					}
				}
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

function isLocalRefusedError(err: unknown, apiBase: string): boolean {
	const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? "")}` : String(err);
	const refused = /ECONNREFUSED|connection refused|errno 61|errno 111/i.test(msg);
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
			return `bash: missing or invalid argument(s) command; nothing was run. Received: ${JSON.stringify(args).slice(0, 500)}`;
		}
		const t = args["timeout_s"];
		if (
			t !== undefined &&
			typeof t !== "number" &&
			!(typeof t === "string" && /^\d+$/.test(t.trim()))
		) {
			return "bash: timeout_s must be a number of seconds; nothing was run";
		}
	}
	return null;
}

export function planSignsConfig(cfg: AgentConfig, authStore: AuthStore): boolean {
	if (cfg.provider !== "openai-responses") return false;
	if (cfg.auth !== "auto") return cfg.auth === "chatgpt";
	const defaultBase = "https://api.openai.com/v1";
	if ((cfg.api_base || defaultBase).replace(/\/+$/, "") !== defaultBase) {
		return false;
	}
	if (cfg.api_key_env && cfg.api_key_env !== "OPENAI_API_KEY" && authStore.resolveApiKey(cfg.api_key_env)) {
		return false;
	}
	return authStore.hasLogin();
}

export interface AgentOptions {
	readonly sessionDir?: string;
	readonly homeDir?: string;
	readonly bashExecutor?: BashExecutor;
	readonly providerFactory?: (name: ProviderName) => ModelProvider;
	readonly logToStderr?: boolean;
	readonly steerable?: boolean;
}

export class Agent {
	public readonly sessionDir: string;
	public readonly logDir: string;
	public readonly stateDir: string;
	public readonly outDir: string;
	public readonly authStore: AuthStore;
	public readonly trace: CallTrace;

	public cfg: AgentConfig = { ...DEFAULT_CONFIG };
	public prompt = "";
	public items: JsonObject[] = [];
	public transcriptSha = "";
	public savedLen = 0;
	public savedBytes = 0;
	public editedPending = false;
	public contextEst: number | null = null;
	public notes: string[] = [];
	public meta: AgentMeta;

	public observer: ((event: ObserverEvent) => void) | null = null;
	public preBashHook: ((command: string) => Promise<string | null> | string | null) | null = null;
	public postBashHook:
		| ((command: string, exitCode: number, durationSec: number) => Promise<void> | void)
		| null = null;
	public toolsGate: (() => Promise<void>) | null = null;
	public logToStderr: boolean;
	public steerable: boolean;
	public loginHint = "`freehand login`";

	private readonly bashExecutor: BashExecutor;
	private readonly providerFactory: (name: ProviderName) => ModelProvider;
	private provider: ModelProvider;
	private abortController = new AbortController();
	private steerFn: ((text: string) => boolean) | null = null;
	private wsDisabled = false;
	private noStreamOptions = false;
	private inbox: Array<{ readonly text: string; readonly images: readonly ResponseImagePart[] }> = [];
	private activeReqNum: number | null = null;
	private summaryAcc = "";
	private pendingSummaries: string[] = [];
	private compacting = false;
	private summaryOverride: { readonly prompt: string; readonly items: readonly JsonObject[]; readonly cfg: AgentConfig } | null =
		null;
	private requestEnds: number[] = [];
	private retryWaitedSec = 0;
	private readonly user: string;

	public constructor(options?: AgentOptions) {
		this.sessionDir = options?.sessionDir ?? process.env["FREEHAND_SESSION"] ?? "/freehand";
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
		this.meta = {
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

	public queueMessage(text: string, images: readonly ResponseImagePart[] = []): void {
		this.inbox.push({ text, images });
		const anyImagesWaiting = this.inbox.some((entry) => entry.images.length > 0);
		if (!anyImagesWaiting && this.steerFn) {
			this.steerFn(text);
		}
	}

	public unqueueMessage(text: string): boolean {
		for (let i = this.inbox.length - 1; i >= 0; i -= 1) {
			const item = this.inbox[i]!;
			if (item.text === text) {
				if (this.steerFn !== null && item.images.length === 0) {
					return false;
				}
				this.inbox.splice(i, 1);
				return true;
			}
		}
		return false;
	}

	public takePending(limit?: number): Array<{ readonly text: string; readonly images: readonly ResponseImagePart[] }> {
		const count = limit ?? this.inbox.length;
		return this.inbox.splice(0, count);
	}

	private markSteered(texts: readonly string[]): void {
		for (const text of texts) {
			const idx = this.inbox.findIndex((e) => e.text === text && e.images.length === 0);
			if (idx >= 0) {
				this.inbox.splice(idx, 1);
			}
			this.journal("user", { text, queued: true, steered: true });
			this.observe({ kind: "delivered", text, steered: true });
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
		try {
			const parsed: unknown = JSON.parse(rawText);
			this.cfg = parseAgentConfig(parsed);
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
		this.prompt = renderPrompt({
			rawPrompt,
			transcriptPath: join(this.sessionDir, "transcript.json"),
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

	public saveTranscript(good: boolean = true): void {
		this.meta.transcript_edit_pending = this.editedPending;
		const transcriptPath = join(this.sessionDir, "transcript.json");
		const raw = writeJsonAtomic(transcriptPath, { items: this.items });
		this.savedBytes = raw.byteLength;
		this.transcriptSha = sha256Bytes(raw);
		this.savedLen = this.items.length;
		this.meta.transcript_sha = this.transcriptSha;
		if (good && !this.editedPending) {
			copyFileSync(transcriptPath, join(this.stateDir, "transcript.last_good.json"));
		}
	}

	public saveMeta(): void {
		this.meta.elapsed_s = Math.round((Date.now() / 1000 - this.meta.t0) * 10) / 10;
		writeJsonAtomic(join(this.stateDir, "meta.json"), this.meta);
	}

	public loadState(): boolean {
		const metaRaw = readJsonOrNull(join(this.stateDir, "meta.json"));
		if (!isJsonObject(metaRaw)) {
			return false;
		}
		this.meta = { ...this.meta, ...(metaRaw as unknown as Partial<AgentMeta>) };
		this.editedPending = Boolean(this.meta.transcript_edit_pending);
		const transcriptPath = join(this.sessionDir, "transcript.json");
		if (existsSync(transcriptPath)) {
			const rawBytes = readFileSync(transcriptPath);
			try {
				const parsed: unknown = JSON.parse(rawBytes.toString("utf8"));
				if (!isJsonObject(parsed) || !Array.isArray(parsed["items"])) {
					throw new Error("missing items array");
				}
				this.items = parsed["items"].filter(isJsonObject);
				this.transcriptSha = sha256Bytes(rawBytes);
			} catch {
				const goodRaw = readJsonOrNull(join(this.stateDir, "transcript.last_good.json"));
				if (isJsonObject(goodRaw) && Array.isArray(goodRaw["items"])) {
					this.items = goodRaw["items"].filter(isJsonObject);
				}
				this.transcriptSha = "";
			}
			this.savedLen = this.items.length;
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
			const data: unknown = JSON.parse(rawBytes.toString("utf8"));
			const rawList = isJsonObject(data) ? data["items"] : data;
			if (!Array.isArray(rawList) || !rawList.every(isJsonObject)) {
				throw new Error('expected {"items": [ {...}, ... ]}');
			}
			parsedItems = rawList;
		} catch (err) {
			this.notes.push(
				`[harness] transcript.json was edited but could not be loaded (${err instanceof Error ? err.message : String(err)}); the previous transcript is used.`,
			);
			this.transcriptSha = currentSha;
			return;
		}

		const beforeCount = this.savedLen;
		const oldItems = this.items.slice(0, beforeCount);
		this.trace.edit(this.meta.turn, when, oldItems, parsedItems);
		this.items = [...parsedItems, ...tail];
		this.transcriptSha = currentSha;
		this.editedPending = true;
		this.meta.transcript_edits += 1;
		const keptNote =
			tail.length > 0 ? `; the ${tail.length} items of the current turn were appended after them` : "";
		this.notes.push(
			`[harness] loaded your edited transcript.json (${beforeCount} -> ${parsedItems.length} items${keptNote}).`,
		);

		const t0 = this.contextEst ?? this.meta.last_context_tokens;
		const est = estimateTokensAfterEdit(t0, oldItems, parsedItems);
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
		const diskMeta = readJsonOrNull(join(this.stateDir, "meta.json"));
		if (!isJsonObject(diskMeta) || typeof diskMeta["transcript_sha"] !== "string") {
			return false;
		}
		const theirs = diskMeta["transcript_sha"];
		if (!theirs || theirs === this.transcriptSha) {
			return false;
		}
		const transcriptPath = join(this.sessionDir, "transcript.json");
		if (!existsSync(transcriptPath)) return false;
		if (sha256Bytes(readFileSync(transcriptPath)) !== theirs) {
			return false;
		}
		this.loadState();
		this.contextEst = null;
		return true;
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
		const converted = convertTranscript(this.items, oldName, nextProvider);
		const beforeLen = this.items.length;
		const previousModel = this.cfg.model;
		this.items = converted;
		this.cfg = {
			...this.cfg,
			...extraSettings,
			model,
			provider: nextProvider,
		};
		this.provider = this.providerFactory(nextProvider);
		this.loadPrompt();
		this.requestEnds = [];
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
		}
	}

	public statusLine(): string {
		const m = this.meta;
		const cost = m.cost_known ? ` | $${m.cost_usd.toFixed(2)}` : "";
		const windowStr =
			typeof this.cfg.context_window === "number"
				? ` / ${this.cfg.context_window.toLocaleString("en-US")}`
				: "";
		const elapsedMin = ((Date.now() / 1000 - m.t0) / 60).toFixed(1);
		return (
			`[harness] turn ${m.turn} | context ${m.last_context_tokens.toLocaleString("en-US")}${windowStr} tokens | ` +
			`total in ${m.input_tokens.toLocaleString("en-US")} (cached ${m.cached_tokens.toLocaleString("en-US")}) ` +
			`out ${m.output_tokens.toLocaleString("en-US")}${cost} | ${elapsedMin} min elapsed`
		);
	}

	public start(): boolean {
		const resumed = this.loadState();
		this.loadConfig();
		this.provider = this.providerFactory(this.cfg.provider);
		this.loadPrompt();
		if (resumed) {
			this.repairToolPairs();
		}
		return resumed;
	}

	private async resolveCredentials(
		forceRefresh: boolean = false,
	): Promise<{ readonly token: string | null; readonly kind: "chatgpt" | "api_key" | "none" }> {
		const activeCfg = this.summaryOverride ? this.summaryOverride.cfg : this.cfg;
		if (planSignsConfig(activeCfg, this.authStore)) {
			return { token: await this.authStore.accessToken(forceRefresh), kind: "chatgpt" };
		}
		if (activeCfg.auth === "auto" || activeCfg.auth === "api_key") {
			const envName = activeCfg.api_key_env ?? this.provider.defaultApiKeyEnv;
			const key = this.authStore.resolveApiKey(envName);
			if (key) {
				return { token: key, kind: "api_key" };
			}
		}
		return { token: null, kind: "none" };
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

	private async sendOnce(token: string | null, kind: "chatgpt" | "api_key" | "none"): Promise<NormalizedModelResponse> {
		const startedAt = performance.now();
		this.activeReqNum = null;
		this.summaryAcc = "";
		this.pendingSummaries = [];
		const activeCfg = this.summaryOverride ? this.summaryOverride.cfg : this.cfg;
		const activePrompt = this.summaryOverride ? this.summaryOverride.prompt : this.prompt;
		const activeItems = this.summaryOverride ? this.summaryOverride.items : this.items;

		const ctx: ProviderSendContext = {
			cfg: activeCfg,
			prompt: activePrompt,
			items: activeItems,
			tools: this.tools,
			sessionId: this.meta.session_id,
			token,
			credentialKind: kind,
			signal: this.abortController.signal,
			steerable: this.steerable && !this.summaryOverride,
			wsDisabled: this.wsDisabled,
			requestEnds: this.requestEnds,
			noStreamOptions: this.noStreamOptions,
			setNoStreamOptions: () => {
				this.noStreamOptions = true;
			},
			updateRequestEnds: (count: number) => {
				this.requestEnds = [...this.requestEnds, count].slice(-3);
			},
			registerSteer: (fn) => {
				this.steerFn = fn;
			},
			fallbackHttp: (detail: string) => {
				this.wsDisabled = true;
				const message = "Falling back from WebSockets to HTTPS transport.";
				this.log(`${message} ${detail}`);
				this.observe({ kind: "transport_fallback", message, detail: detail.slice(0, 2000) });
			},
			recordSending: (body, key, cachePoints) => {
				const { reqNum } = this.trace.request(body, key, this.meta.turn, cachePoints);
				this.activeReqNum = reqNum;
			},
			accountIntermediate: (intermediate) => {
				this.accountUsage(intermediate);
			},
			onStream: (ev) => this.onStreamEvent(ev),
		};

		try {
			const resp = await this.provider.send(ctx);
			resp._latency_s = (performance.now() - startedAt) / 1000;
			if (this.activeReqNum !== null) {
				this.trace.response(this.activeReqNum, true, {
					latency_s: Math.round(resp._latency_s * 1000) / 1000,
					status: resp.status,
					output: resp.output as JsonValue,
					usage: resp.usage as unknown as JsonObject,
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
			const latency = Math.round(((performance.now() - startedAt) / 1000) * 1000) / 1000;
			if (this.activeReqNum !== null) {
				this.trace.response(this.activeReqNum, false, {
					latency_s: latency,
					error_type: err instanceof Error ? err.name : "Error",
					status: err instanceof HTTPStatusError || err instanceof ModelError ? err.status : null,
					error: err instanceof HTTPStatusError ? err.body : err instanceof Error ? err.message : String(err),
				});
			}
			throw err;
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

	public async callModel(): Promise<NormalizedModelResponse> {
		let forceRefresh = false;
		let refreshed = false;
		let retries = 0;
		let connectionRetries = 0;
		const reqLimit = Math.min(100, Math.max(0, this.cfg.request_max_retries));
		const streamLimit = Math.min(100, Math.max(0, this.cfg.stream_max_retries));
		this.retryWaitedSec = 0;
		let lastErr: unknown = null;

		while (true) {
			this.checkCancel();
			let token: string | null;
			let kind: "chatgpt" | "api_key" | "none";
			try {
				const creds = await this.resolveCredentials(forceRefresh);
				token = creds.token;
				kind = creds.kind;
			} catch (err) {
				if (err instanceof NeedLoginError) throw err;
				if (err instanceof AuthError) {
					this.checkCancel();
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
						throw new ModelError(0, err.message);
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
				for (let reqAttempt = 0; reqAttempt <= reqLimit; reqAttempt += 1) {
					this.checkCancel();
					try {
						return await this.sendOnce(token, kind);
					} catch (innerErr) {
						this.checkCancel();
						if (innerErr instanceof CancelledError) throw innerErr;
						if (innerErr instanceof HTTPStatusError) {
							const me = new ModelError(innerErr.status, innerErr.body);
							if (innerErr.status < 500 || (me.code && NON_RETRYABLE_CODES.has(me.code)) || reqAttempt === reqLimit) {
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
								me.retriedSec = this.retryWaitedSec;
								throw me;
							}
							continue;
						}
						if (innerErr instanceof StreamFailure || innerErr instanceof StreamInterrupted) {
							throw innerErr;
						}
						if (isLocalRefusedError(innerErr, this.cfg.api_base) && reqAttempt >= LOCAL_REFUSED_TRIES - 1) {
							const me = new ModelError(0, `nothing is listening at ${this.cfg.api_base} (connection refused)`);
							me.retriedSec = this.retryWaitedSec;
							throw me;
						}
						if (reqAttempt === reqLimit) {
							throw innerErr;
						}
						if (
							!(await this.backoff(
								retryDelaySec(reqAttempt),
								innerErr instanceof Error ? innerErr.message : "network error",
								reqAttempt,
								null,
								"",
								"request",
								reqLimit,
							))
						) {
							const me = new ModelError(0, innerErr instanceof Error ? innerErr.message : String(innerErr));
							me.retriedSec = this.retryWaitedSec;
							throw me;
						}
					}
				}
			} catch (err) {
				this.checkCancel();
				if (err instanceof CancelledError || err instanceof ModelError) {
					throw err;
				}
				if (err instanceof HTTPStatusError) {
					const me = new ModelError(err.status, err.body);
					lastErr = me;
					if (err.status === 401 && kind === "chatgpt" && !refreshed) {
						refreshed = true;
						forceRefresh = true;
						continue;
					}
					if (me.code && NON_RETRYABLE_CODES.has(me.code)) {
						throw me;
					}
					const isRateLimit =
						me.code === "rate_limit_exceeded" ||
						me.code === "rate_limit_error" ||
						me.code === "RESOURCE_EXHAUSTED" ||
						err.status === 429;
					const canRetry =
						err.status === 408 ||
						err.status === 409 ||
						err.status === 503 ||
						(err.status === 429 && isRateLimit) ||
						((err.status === 429 || err.status >= 500) && err.retryAfterSec !== null);
					if (!canRetry) {
						me.retriedSec = this.retryWaitedSec;
						throw me;
					}
					retryAfter = err.retryAfterSec;
					status = err.status;
					reason = `HTTP ${err.status}`;
					detail = extractErrorDetail(err.body);
				} else if (err instanceof StreamFailure) {
					const mappedStatus = err.code === USAGE_LIMIT_CODE ? 429 : 200;
					const me = new ModelError(mappedStatus, err.body, err.code);
					lastErr = me;
					if ((err.code && NON_RETRYABLE_CODES.has(err.code)) || isImageInputError(err.body)) {
						throw me;
					}
					retryAfter = err.retryAfterSec;
					status = mappedStatus;
					reason = `the stream failed (${err.code ?? "error"})`;
					detail = extractErrorDetail(err.body);
				} else if (err instanceof StreamInterrupted || err instanceof TimeoutError) {
					lastErr = err;
					reason = err.message;
					detail = err.message;
				} else {
					lastErr = err;
					if (isLocalRefusedError(err, this.cfg.api_base)) {
						throw new ModelError(0, `nothing is listening at ${this.cfg.api_base} (connection refused)`);
					}
					if (this.cfg.unbounded_connection_retries) {
						const wait = Math.min(CONNECTION_RETRY_DELAY_S * Math.pow(2, Math.min(connectionRetries, 4)), 60);
						if (
							!(await this.backoff(
								wait,
								err instanceof Error ? err.message : "connection error",
								connectionRetries,
								null,
								"",
								"connection",
								null,
							))
						) {
							break;
						}
						connectionRetries += 1;
						continue;
					}
					reason = err instanceof Error ? err.message : String(err);
				}
			}

			if (retries >= streamLimit) {
				break;
			}
			const wait = retryAfter ?? retryDelaySec(retries);
			if (!(await this.backoff(wait, reason, retries, status, detail, "stream", streamLimit))) {
				break;
			}
			retries += 1;
		}

		if (lastErr instanceof ModelError) {
			lastErr.retriedSec = this.retryWaitedSec;
			throw lastErr;
		}
		const fallback = new ModelError(
			0,
			lastErr instanceof Error ? lastErr.message : String(lastErr ?? "model call failed"),
		);
		fallback.retriedSec = this.retryWaitedSec;
		throw fallback;
	}

	public accountUsage(resp: NormalizedModelResponse): void {
		const u = resp.usage;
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
			this.meta.cost_known = false;
		}
		this.meta.model_calls += 1;
		this.meta.input_tokens += inp;
		this.meta.cached_tokens += cached;
		this.meta.cache_write_tokens += written;
		this.meta.output_tokens += out;
		this.meta.reasoning_tokens += reasoning;
		this.meta.cost_usd = Math.round((this.meta.cost_usd + costUsd) * 1e6) / 1e6;
		this.meta.last_context_tokens = inp;
		this.contextEst = null;
		this.meta.model_latency_s =
			Math.round((this.meta.model_latency_s + (resp._latency_s ?? 0)) * 10) / 10;

		this.journal("model_call", {
			request: this.activeReqNum,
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
			latency_s: Math.round((resp._latency_s ?? 0) * 10) / 10,
			...(resp.incomplete_details ? { incomplete: resp.incomplete_details } : {}),
		});
	}

	private currentContextTokensEstimate(): number {
		const baseline = this.meta.compaction_usage;
		if (
			baseline &&
			baseline.tokens > 0 &&
			baseline.count <= this.items.length &&
			baseline.prefix === fingerprintJson(this.items.slice(0, baseline.count)) &&
			baseline.request ===
				fingerprintJson([this.cfg.model, this.provider.name, this.prompt, this.tools as unknown as JsonValue])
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
		if (!opts.enabled) return false;
		const before = this.currentContextTokensEstimate();
		const limit = compactionThreshold(this.cfg, opts);
		if (!force && (limit === null || before <= limit)) {
			return false;
		}
		const prepared = prepareCompaction(this.items, opts.keep_recent_tokens);
		if (!prepared) return false;
		this.checkCancel();

		const originalItems = [...this.items];
		const originalSha = this.transcriptSha;
		const lastContext = this.meta.last_context_tokens;
		const prevEst = this.contextEst;
		const reason = force ? "overflow" : "threshold";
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
			const parts: string[] = [];
			for (const task of tasks) {
				if (task.msgs.length === 0 && !task.prev) continue;
				const content = buildCompactionPrompt(task.msgs, this.provider, task.prev, task.split);
				const summaryItems = [this.provider.user([{ type: "input_text", text: content }])];
				let cap = this.cfg.max_output_tokens ?? 16_384;
				if (typeof this.cfg.context_window === "number" && this.cfg.context_window > 0) {
					cap = Math.min(
						cap,
						this.cfg.context_window -
							estimateTokensForValue(summaryItems) -
							estimateTokensForValue(COMPACTION_SYSTEM) -
							1024,
					);
				}
				if (cap < 256) {
					throw new Error("not enough context space to generate a summary");
				}
				this.summaryOverride = {
					prompt: COMPACTION_SYSTEM,
					items: summaryItems,
					cfg: {
						...this.cfg,
						max_output_tokens: cap,
						mid_turn_steering: false,
						parallel_tool_calls: true,
						request_extra: null,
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
					resp.refusal ||
					resp.stop_reason === "refusal"
				) {
					throw new Error("the summary was empty, incomplete, refused, or contained tool calls");
				}
				parts.push(`${task.split ? "## Current Task (Early Messages)\n" : ""}${digest.reply.trim()}`);
			}
			summary = parts.join("\n\n");
		} catch (err) {
			if (err instanceof CancelledError) throw err;
			const errorText = err instanceof Error ? err.message : String(err);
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

	private async executeBashTool(args: JsonObject, callIndex: number): Promise<string> {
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

		const env = filterEnv(process.env, this.cfg.shell_environment_policy);
		env["FREEHAND_SESSION"] = this.sessionDir;
		const outputFilePath = this.outPath(callIndex);

		const execResult = await this.bashExecutor.execute({
			command: cmd,
			cwd: this.cfg.workdir || "/app",
			timeoutSec,
			env,
			outputFilePath,
			signal: this.abortController.signal,
		});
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

	private handleRefusal(resp: NormalizedModelResponse): string | null {
		let details = resp.refusal ?? null;
		if (!details && Array.isArray(resp.output)) {
			for (const it of resp.output) {
				if (
					it["type"] === "message" &&
					Array.isArray(it["content"]) &&
					it["content"].some((p) => isJsonObject(p) && p["type"] === "refusal")
				) {
					details = { type: "refusal" };
					break;
				}
			}
		}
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
		if (exc.status === 401) {
			const isChatGpt = this.meta.auth === "chatgpt";
			const envName = this.cfg.api_key_env ?? this.provider.defaultApiKeyEnv;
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
		return `${host} answered HTTP ${exc.status}${retried}: ${detail}`;
	}

	public interrupted(): void {
		for (const callId of this.provider.openCalls(this.items)) {
			this.items.push(this.provider.toolResult(callId, "[interrupted by the user before this finished]"));
		}
		this.notes.push("[harness] the user interrupted your previous turn.");
		this.journal("interrupt");
		this.meta.status = "idle";
		this.abortController = new AbortController();
		this.saveTranscript();
		this.saveMeta();
	}

	public async runTurn(interactive: boolean = false): Promise<TurnResult> {
		let emptyReplies = 0;
		const progress = this.cfg.progress_updates ? new ProgressReminder() : null;
		let overflowCompacted = false;
		const startTurn = this.meta.turn;
		const startCost = this.meta.cost_usd;

		while (true) {
			const runTurnsElapsed = this.meta.turn - startTurn;
			if (this.cfg.max_turns !== null && runTurnsElapsed >= this.cfg.max_turns) {
				return { status: "stopped_max_turns", summary: `max_turns=${this.cfg.max_turns} reached` };
			}
			if (this.cfg.max_session_turns !== null && this.meta.turn >= this.cfg.max_session_turns) {
				return {
					status: "stopped_max_turns",
					summary: `max_session_turns=${this.cfg.max_session_turns} reached`,
				};
			}
			const runCostElapsed = this.meta.cost_usd - startCost;
			if (this.cfg.max_cost_usd !== null && runCostElapsed >= this.cfg.max_cost_usd) {
				return { status: "stopped_max_cost", summary: `max_cost_usd=${this.cfg.max_cost_usd} reached` };
			}
			if (this.cfg.max_session_cost_usd !== null && this.meta.cost_usd >= this.cfg.max_session_cost_usd) {
				return {
					status: "stopped_max_cost",
					summary: `max_session_cost_usd=${this.cfg.max_session_cost_usd} reached`,
				};
			}

			this.checkCancel();
			this.loadTranscriptIfEdited();
			this.flushNotes();

			for (const pending of this.takePending()) {
				this.items.push(this.provider.user([{ type: "input_text", text: pending.text }, ...pending.images]));
				this.journal("user", { text: pending.text, queued: true, images: pending.images.length });
				this.observe({ kind: "delivered", text: pending.text, images: pending.images.length });
			}

			this.meta.turn += 1;
			if (!overflowCompacted) {
				await this.compactContext(false);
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
			const usageCheckpoint = compactionEnabled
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

			let resp: NormalizedModelResponse;
			try {
				resp = await this.callModel();
			} catch (err) {
				if (err instanceof CancelledError) throw err;
				if (err instanceof NeedLoginError) {
					return { status: "error", summary: err.message };
				}
				if (!(err instanceof ModelError)) {
					throw err;
				}
				if (err.status === 400 && /\beffort\b|\breasoning_effort\b/i.test(err.body)) {
					return { status: "error", summary: this.failureText(err) };
				}
				if (compactionEnabled && isContextOverflowError(err.status, err.code, err.body)) {
					if (!overflowCompacted && (await this.compactContext(true))) {
						overflowCompacted = true;
						continue;
					}
					const win = this.cfg.context_window ? ` of ${this.cfg.context_window.toLocaleString("en-US")}` : "";
					return {
						status: "context_full",
						summary: `the context no longer fits the model's window${win} tokens (last request: ${this.meta.last_context_tokens.toLocaleString("en-US")} tokens before this turn)`,
					};
				}
				const lastGoodPath = join(this.stateDir, "transcript.last_good.json");
				if (
					(err.status === 400 || err.status === 422) &&
					existsSync(lastGoodPath) &&
					this.editedPending
				) {
					const goodData = readJsonOrNull(lastGoodPath);
					if (isJsonObject(goodData) && Array.isArray(goodData["items"])) {
						this.items = goodData["items"].filter(isJsonObject);
						this.appendNote(
							`[harness] the API rejected your edited transcript (HTTP ${err.status}); the last accepted transcript was restored. Error: ${err.body.slice(0, 1500)}`,
						);
						this.journal("transcript_revert", { error: err.body.slice(0, 1500) });
						this.editedPending = false;
						this.saveTranscript();
						this.saveMeta();
						continue;
					}
				}
				if (err.status === 400 && UNPAIRED_TOOL_RE.test(err.body) && this.repairToolPairs() > 0) {
					continue;
				}
				if (
					(((err.status === 400 || err.status === 422) && /image|vision|multimodal|inlineData/i.test(err.body)) ||
						(err.status === 200 && isImageInputError(err.body))) &&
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
						summary: `Usage limit reached on your ChatGPT plan (or on Freehand's share of it). Manage usage: ${USAGE_URL}`,
					};
				}
				if (isContextOverflowError(err.status, err.code, err.body)) {
					const win = this.cfg.context_window ? ` of ${this.cfg.context_window.toLocaleString("en-US")}` : "";
					return {
						status: "context_full",
						summary: `the context no longer fits the model's window${win} tokens (last request: ${this.meta.last_context_tokens.toLocaleString("en-US")} tokens before this turn)`,
					};
				}
				return { status: "error", summary: this.failureText(err) };
			}

			this.editedPending = false;
			if (resp._steered && resp._steered.length > 0) {
				this.markSteered(resp._steered);
			}
			this.accountUsage(resp);
			overflowCompacted = false;
			if (usageCheckpoint) {
				this.meta.compaction_usage = { ...usageCheckpoint, tokens: this.meta.last_context_tokens };
			}

			const refused = this.handleRefusal(resp);
			if (refused) {
				this.saveTranscript();
				this.saveMeta();
				return { status: "stopped_refusal", summary: refused };
			}

			const digest = this.provider.digest(resp, this.cfg.keep_reasoning_items);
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
			this.items.push(...digest.items);
			if (resp.status === "incomplete") {
				this.notes.push(
					`[harness] the model response was cut off: ${JSON.stringify(resp.incomplete_details)}`,
				);
			}
			if (digest.reply) {
				this.journal("assistant", { text: digest.reply });
			}
			if (resp.input_transformations !== undefined) {
				this.journal("input_transformations", { entries: resp.input_transformations });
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
					tool: call.name,
					args: JSON.stringify(parsedArgs),
				});
				this.observe({
					kind: "tool_start",
					name: call.name,
					args: parsedArgs,
					outputPath: call.name === "bash" && toolResultText === null ? this.outPath(k) : null,
				});

				if (toolResultText === null) {
					try {
						if (call.name === "bash") {
							toolResultText = await this.executeBashTool(parsedArgs, k);
						} else {
							toolResultText = `unknown tool ${call.name}`;
						}
					} catch (err) {
						if (err instanceof CancelledError) throw err;
						toolResultText = `${call.name}: the tool call failed (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)})`;
						this.journal("tool_error", { tool: call.name, error: toolResultText.slice(0, 3000) });
					}
				}

				this.items.push(this.provider.toolResult(call.call_id, toolResultText));
				this.observe({
					kind: "tool_end",
					name: call.name,
					args: parsedArgs,
					result: toolResultText,
				});
			}

			this.loadTranscriptIfEdited("mid-turn");
			this.flushNotes();
			if (this.cfg.status_line) {
				this.appendNote(this.statusLine());
			}
			this.saveTranscript();
			this.saveMeta();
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
					`session ${basename(this.sessionDir)} is already running in another Freehand process`,
				);
			}
			throw err;
		}
	}

	public finish(status: string, summary: string): void {
		this.meta.status = status;
		this.meta.finish_summary = summary;
		writeFileSync(join(this.logDir, "result.md"), `# ${status}\n\n${summary}\n`, "utf8");
		this.journal("finish", { status, summary: summary.slice(0, 2000) });
		this.saveTranscript();
		this.saveMeta();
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
				this.log(
					`start: model=${this.cfg.model} effort=${this.cfg.reasoning_effort} api=${this.cfg.api_base}`,
				);
			} else {
				this.log(`resumed at turn ${this.meta.turn} (${this.items.length} items)`);
			}
			const result = await this.runTurn(false);
			this.finish(result.status, result.summary);
			return result.status === "error" || result.status === "stopped_usage_limit" ? 1 : 0;
		});
	}

	public addUserContext(text: string): void {
		this.loadTranscriptIfEdited("between turns");
		this.items.push(this.provider.user([{ type: "input_text", text }]));
		this.journal("user", { text, context_only: true });
		this.saveTranscript();
	}

	public async submit(
		text: string,
		images: readonly ResponseImagePart[] = [],
		clearCancel: boolean = true,
	): Promise<TurnResult> {
		return await this.withSessionLock(async () => {
			if (clearCancel) {
				this.resetCancel();
			}
			this.checkCancel();
			this.syncFromOtherProcess();
			this.loadTranscriptIfEdited("between turns");
			this.flushNotes();
			this.items.push(this.provider.user([{ type: "input_text", text }, ...images]));
			this.journal("user", { text, images: images.length });
			this.meta.status = "running";
			this.saveTranscript();
			const result = await this.runTurn(true);
			const isNormalEnd = result.status === "replied" || result.status === "done";
			this.meta.status = isNormalEnd ? "idle" : result.status;
			this.meta.finish_summary = isNormalEnd ? null : result.summary;
			if (result.status === "error") {
				this.journal("turn_end", { status: result.status, summary: result.summary });
			}
			this.saveMeta();
			return result;
		});
	}
}
