import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { freehandHome } from "./pricing.js";
import type { ToolSpec } from "./prompt.js";
import {
	CancelledError,
	finiteNumber,
	ModelError,
	parseDataUrl,
	type ProviderSendContext,
} from "./providers/base.js";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	type MutableJsonObject,
	type NormalizedModelResponse,
	type UsageDetails,
} from "./types.js";

export const COPILOT_SDK_VERSION = "2.0.8";

const COPILOT_PACKAGE_NAME = "@microsoft/copilot-sdk";
const COPILOT_STATUS_FILENAME = "copilot-status.json";
const DEFAULT_OPERATION_TIMEOUT_MS = 60_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 5_000;
const EXPECTED_DEVICE_URI = "https://github.com/login/device";
const GITHUB_HOST = "https://github.com";

const COPILOT_ENV_TOKEN_VARS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;

const MANAGED_POLICY_ERROR_MESSAGE =
	"This Copilot connection has managed settings or unresolved policy. " +
	"Freehand's external tool loop cannot enforce those controls; use an approved Copilot client instead.";

const GENERIC_TURN_ERROR_MESSAGE =
	"Copilot could not complete the request. Check the selected model, subscription, organization policies and network.";

const GENERIC_OPERATION_ERROR_MESSAGE =
	"The Copilot SDK could not complete this operation. Check its runtime installation, sign-in, model access and network.";

const AUTH_REQUIRED_ERROR_MESSAGE =
	"GitHub Copilot authentication failed or is missing. Run `fht login copilot` or check your GitHub token.";

const PERMISSION_DENIED_ERROR_MESSAGE =
	"GitHub Copilot denied access to this account or model. Check your Copilot subscription, organization policies, or switch accounts with `fht login copilot --new-account`.";

const ENV_ALLOWLIST = new Set<string>([
	// Core POSIX / user / temp / locale
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	// Linux / POSIX XDG and keychain integration
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"GNOME_KEYRING_CONTROL",
	"SSH_AUTH_SOCK",
	// Windows system and profile paths
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"COMMONPROGRAMFILES",
	"SYSTEMDRIVE",
	"OS",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	// Proxy and TLS CA bundles
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"REQUESTS_CA_BUNDLE",
	"CURL_CA_BUNDLE",
	// Official GitHub Copilot token environment variables
	...COPILOT_ENV_TOKEN_VARS,
]);

const ENV_ALLOWLIST_UPPER = new Set<string>([...ENV_ALLOWLIST].map((k) => k.toUpperCase()));

export interface CopilotStatus {
	readonly authenticated: boolean;
	readonly login: string;
}

export interface CopilotModelEntry {
	readonly slug: string;
	readonly name: string;
}

export interface CopilotLoginOptions {
	readonly allowPlaintext?: boolean;
	readonly signal?: AbortSignal;
}

export type CopilotHistoryAttachment = {
	readonly type: "blob";
	readonly mimeType: string;
	readonly data: string;
	readonly displayName: string;
};

export type CopilotHistoryToolRequest = {
	readonly toolCallId: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
};

export type CopilotHistoryEvent =
	| {
			readonly type: "user.message";
			readonly data: {
				readonly content: string;
				readonly attachments: readonly CopilotHistoryAttachment[];
			};
	  }
	| {
			readonly type: "assistant.message";
			readonly data: {
				readonly messageId: string;
				readonly content: string;
				readonly toolRequests: readonly CopilotHistoryToolRequest[];
			};
	  }
	| {
			readonly type: "tool.execution_start";
			readonly data: {
				readonly toolCallId: string;
				readonly toolName: string;
				readonly arguments: Record<string, unknown>;
			};
	  }
	| {
			readonly type: "tool.execution_complete";
			readonly data: {
				readonly toolCallId: string;
				readonly success: boolean;
				readonly result: { readonly content: string };
			};
	  };

export class CopilotError extends ModelError {
	public constructor(message: string, status: number = 400) {
		super(status, message, null);
		this.name = "CopilotError";
		this.message = message;
	}
}

// Self-contained structural interfaces matching @microsoft/copilot-sdk@2.0.8.
// Keeping these internal prevents published .d.ts files from depending on the optional SDK package.
interface SdkPermissionResult {
	readonly kind: "denied-by-rules";
	readonly rules: readonly unknown[];
}

interface SdkToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly handler?: undefined;
	readonly defer: "never";
	readonly overridesBuiltInTool: true;
}

interface SdkModelInfo {
	readonly id: string;
	readonly name: string;
	readonly capabilities?: {
		readonly supports?: {
			readonly reasoningEffort?: boolean;
		};
	};
}

interface SdkAuthStatusResponse {
	readonly isAuthenticated?: boolean;
	readonly login?: string | null;
}

interface SdkLoginResultDto {
	readonly status?: "completed" | "needs-plaintext-consent" | "needs-account-selection" | "declined" | string;
}

interface SdkLoginStep {
	readonly kind: string;
	readonly verificationUri?: string;
	readonly userCode?: string;
	readonly result?: SdkLoginResultDto;
	readonly message?: string;
}

interface SdkDeviceCodeLoginApi {
	begin(params: { readonly host: string }): Promise<{ readonly flowId: string; readonly step: SdkLoginStep }>;
	advance(params: { readonly flowId: string; readonly allowPlaintext?: boolean }): Promise<SdkLoginStep>;
	cancel(params: { readonly flowId: string }): Promise<unknown>;
}

interface SdkAssistantToolRequest {
	readonly toolCallId: string;
	readonly name: string;
	readonly arguments?: unknown;
}

interface SdkAssistantMessageData {
	readonly messageId?: string;
	readonly apiCallId?: string;
	readonly chunkIndex?: number;
	readonly chunkCount?: number;
	readonly content?: string;
	readonly toolRequests?: readonly SdkAssistantToolRequest[];
}

interface SdkAssistantUsageData {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cacheReadTokens?: number;
	readonly cacheWriteTokens?: number;
	readonly reasoningTokens?: number;
	readonly finishReason?: string;
	readonly contentFilterTriggered?: boolean;
}

interface SdkErrorData {
	readonly errorType?: string;
	readonly statusCode?: number;
	readonly message?: string;
}

interface SdkSessionEvent {
	readonly type: string;
	readonly agentId?: unknown;
	readonly data?: unknown;
}

interface SdkCreateSessionOptions {
	readonly workingDirectory: string;
	readonly model?: string;
	readonly systemMessage?: { readonly mode: "replace"; readonly content: string };
	readonly enableConfigDiscovery: false;
	readonly instructions: {
		readonly skipCustomInstructions: true;
		readonly onDemandDiscovery: false;
		readonly directories: readonly [];
	};
	readonly hooks: {
		readonly enableRepositoryHooks: false;
		readonly enableHostHooks: false;
		readonly directories: readonly [];
	};
	readonly state: {
		readonly infiniteSessions: { readonly enabled: false };
		readonly memory: { readonly enabled: false };
		readonly enableCrossSessionStore: false;
		readonly skipEmbeddingRetrieval: true;
		readonly embeddingCacheStorage: "in-memory";
	};
	readonly skills: {
		readonly enabled: false;
		readonly includedBuiltinSkills: readonly [];
		readonly directories: readonly [];
	};
	readonly plugins: { readonly directories: readonly [] };
	readonly extensions: { readonly enabled: false };
	readonly extensionPaths: readonly [];
	readonly mcp: {
		readonly enableApps: false;
		readonly oauthTokenStorage: "in-memory";
		readonly servers: Readonly<Record<string, never>>;
	};
	readonly agents: {
		readonly localDiscoveryOnly: true;
		readonly includedBuiltinAgents: readonly [];
		readonly definitions: readonly [];
		readonly directories: readonly [];
	};
	readonly git: {
		readonly enableHostGitOperations: false;
		readonly coauthorEnabled: false;
	};
	readonly canvases: {
		readonly requestRenderer: false;
		readonly definitions: readonly [];
	};
	readonly filesystem: {
		readonly trackFileChanges: false;
		readonly additionalDirectories: readonly [];
	};
	readonly permissions: {
		readonly onRequest: () => SdkPermissionResult;
	};
	readonly execution: {
		readonly maxToolTurns: number;
		readonly autopilot: {
			readonly continuationEnabled: false;
			readonly maxContinues: 0;
		};
	};
	readonly github: {
		readonly fetchManagedSettings: boolean;
		readonly telemetryEnabled: false;
	};
	readonly events: {
		readonly streaming: true;
		readonly includeSubAgentStreamingEvents: false;
	};
	readonly tools?: {
		readonly definitions?: readonly SdkToolDefinition[];
		readonly availableTools: readonly string[];
		readonly manageScheduleEnabled: false;
	};
	readonly inference?: {
		allowMultipleToolCalls?: boolean;
		reasoningEffort?: string;
	};
}

interface SdkSessionLike {
	readonly sessionId: string;
	on(handler: (event: SdkSessionEvent) => void): () => void;
	abort(): Promise<unknown>;
	readonly rpc: {
		readonly managedSettings: {
			refresh(): Promise<unknown>;
		};
		readonly history: {
			importConversation(params: { readonly events: readonly CopilotHistoryEvent[] }): Promise<unknown>;
		};
		readonly metadata?: {
			getContextAttribution?(params?: unknown): Promise<unknown>;
			get_context_attribution?(params?: unknown): Promise<unknown>;
		};
		sendMessages(params: { readonly messages: readonly []; readonly maxToolTurns: 1 }): Promise<unknown>;
	};
}

interface SdkClientLike {
	start(): Promise<unknown>;
	getAuthStatus(): Promise<SdkAuthStatusResponse>;
	listModels(): Promise<readonly SdkModelInfo[]>;
	createSession(options: SdkCreateSessionOptions): Promise<SdkSessionLike>;
	deleteSession(sessionId: string): Promise<unknown>;
	stop(): Promise<readonly unknown[]>;
	forceStop(): Promise<unknown>;
	readonly rpc: {
		readonly account: {
			logoutCurrent(): Promise<unknown>;
			readonly deviceCodeLogin?: SdkDeviceCodeLoginApi;
		};
	};
	readonly internalRpc?: {
		readonly account?: {
			readonly deviceCodeLogin?: SdkDeviceCodeLoginApi;
		};
	};
}

interface SdkClientOptions {
	readonly mode: "empty";
	readonly runtime: unknown;
	readonly observability: { readonly logLevel: "none" };
}

interface LoadedCopilotSdk {
	readonly CopilotClient: new (options: SdkClientOptions) => SdkClientLike;
	readonly RuntimeConnection: {
		forSpawnedStdio(options: {
			readonly baseDirectory: string;
			readonly workingDirectory: string;
			readonly env: Record<string, string>;
		}): unknown;
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integrationPrefix(home: string): string {
	return join(resolve(home), "integrations", "copilot");
}

function statusFilePath(home: string): string {
	return join(resolve(home), COPILOT_STATUS_FILENAME);
}

export function copilotStoragePath(home: string = freehandHome()): string {
	return join(resolve(home), "copilot-sdk");
}

export function copilotHasSavedState(home: string = freehandHome()): boolean {
	const dir = copilotStoragePath(home);
	try {
		const entries = readdirSync(dir);
		return entries.some((name) => name !== "cwd") ||
			(entries.includes("cwd") && readdirSync(join(dir, "cwd")).length > 0);
	} catch {
		return false;
	}
}

export function copilotStorageNotice(home: string = freehandHome()): string {
	return (
		"FreeHand runs the official Copilot runtime with its system keychain turned off, so your GitHub sign-in " +
		`is kept in a file under ${copilotStoragePath(home)} instead of the keychain.`
	);
}

export function hasCopilotEnvToken(sourceEnv: Readonly<Record<string, string | undefined>> = process.env): boolean {
	return COPILOT_ENV_TOKEN_VARS.some((key) => {
		const val = sourceEnv[key];
		return typeof val === "string" && val.trim().length > 0;
	});
}

export function readCachedCopilotStatus(home: string = freehandHome()): CopilotStatus | null {
	try {
		const raw: unknown = JSON.parse(readFileSync(statusFilePath(home), "utf8"));
		if (!isRecord(raw)) return null;
		return {
			authenticated: Boolean(raw["authenticated"]),
			login: typeof raw["login"] === "string" ? raw["login"] : "",
		};
	} catch {
		return null;
	}
}

export function writeCachedCopilotStatus(home: string, status: CopilotStatus): void {
	// Only display metadata lives here. Credentials remain in the official runtime's credential store.
	const resolvedHome = resolve(home);
	const target = statusFilePath(resolvedHome);
	mkdirSync(resolvedHome, { recursive: true, mode: 0o700 });
	const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
	const payload = JSON.stringify({
		authenticated: Boolean(status.authenticated),
		login: typeof status.login === "string" ? status.login : "",
	});
	try {
		writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
		if (process.platform !== "win32") {
			try {
				chmodSync(tmp, 0o600);
			} catch {
				// Best effort on platforms that reject chmod.
			}
		}
		renameSync(tmp, target);
	} catch {
		try {
			unlinkSync(tmp);
		} catch {
			// Ignore cleanup failure.
		}
	}
}

export function copilotReady(
	home: string = freehandHome(),
	sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	if (!copilotAvailable(home)) return false;
	return hasCopilotEnvToken(sourceEnv) || (copilotHasSavedState(home) && Boolean(readCachedCopilotStatus(home)?.authenticated));
}

function isWithinDir(parentReal: string, childReal: string): boolean {
	if (childReal === parentReal) return true;
	const prefix = parentReal.endsWith(sep) ? parentReal : `${parentReal}${sep}`;
	return childReal.startsWith(prefix);
}

function resolveExportEntry(target: unknown): string | null {
	if (typeof target === "string" && target.length > 0) {
		return target;
	}
	if (!isRecord(target)) return null;
	if ("import" in target) {
		const resolved = resolveExportEntry(target["import"]);
		if (resolved) return resolved;
	}
	if ("default" in target) {
		const resolved = resolveExportEntry(target["default"]);
		if (resolved) return resolved;
	}
	return null;
}

function isCompatibleCopilotSdkVersion(version: unknown): boolean {
	if (typeof version !== "string") return false;
	const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	return major === 2 && (minor > 0 || patch >= 8);
}

function resolveTrustedPackageEntry(home: string): string | null {
	const root = integrationPrefix(home);
	const pkgDir = join(root, "node_modules", "@microsoft", "copilot-sdk");
	const pkgJsonPath = join(pkgDir, "package.json");
	try {
		const realRoot = realpathSync(root);
		const realPkgDir = realpathSync(pkgDir);
		if (!isWithinDir(realRoot, realPkgDir)) {
			return null;
		}
		const realPkgJson = realpathSync(pkgJsonPath);
		if (!isWithinDir(realPkgDir, realPkgJson)) {
			return null;
		}
		const raw: unknown = JSON.parse(readFileSync(realPkgJson, "utf8"));
		if (!isRecord(raw)) return null;
		if (raw["name"] !== COPILOT_PACKAGE_NAME) return null;
		if (!isCompatibleCopilotSdkVersion(raw["version"])) return null;

		let relEntry: string | null = null;
		if (isRecord(raw["exports"]) && "." in raw["exports"]) {
			relEntry = resolveExportEntry(raw["exports"]["."]);
		} else if (typeof raw["exports"] === "string") {
			relEntry = raw["exports"];
		}
		if (!relEntry && typeof raw["module"] === "string" && raw["module"].length > 0) {
			relEntry = raw["module"];
		}
		if (!relEntry && typeof raw["main"] === "string" && raw["main"].length > 0) {
			relEntry = raw["main"];
		}
		if (!relEntry) return null;

		const candidate = resolve(realPkgDir, relEntry);
		const realEntry = realpathSync(candidate);
		if (!isWithinDir(realPkgDir, realEntry)) {
			return null;
		}
		if (!statSync(realEntry).isFile()) {
			return null;
		}
		return realEntry;
	} catch {
		return null;
	}
}

export function copilotInstallHint(home: string): string {
	const prefix = integrationPrefix(home);
	const quoted = "'" + prefix.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
	return `Install Copilot support with: npm install --prefix ${quoted} ${COPILOT_PACKAGE_NAME}@${COPILOT_SDK_VERSION}`;
}

export function copilotAvailable(home: string): boolean {
	return resolveTrustedPackageEntry(home) !== null;
}

async function loadTrustedCopilotSdk(home: string): Promise<LoadedCopilotSdk> {
	const entry = resolveTrustedPackageEntry(home);
	if (!entry) {
		throw new CopilotError(copilotInstallHint(home), 400);
	}
	let mod: unknown;
	try {
		mod = await import(pathToFileURL(entry).href);
	} catch {
		throw new CopilotError(`Could not load the Copilot SDK package. ${copilotInstallHint(home)}`, 400);
	}
	if (!isRecord(mod)) {
		throw new CopilotError(`Invalid Copilot SDK package exports. ${copilotInstallHint(home)}`, 400);
	}
	const clientCtor = mod["CopilotClient"];
	const runtimeConn = mod["RuntimeConnection"];
	if (
		typeof clientCtor !== "function" ||
		!isRecord(runtimeConn) ||
		typeof runtimeConn["forSpawnedStdio"] !== "function"
	) {
		throw new CopilotError(`Invalid Copilot SDK package exports. ${copilotInstallHint(home)}`, 400);
	}
	return mod as unknown as LoadedCopilotSdk;
}

export function buildCopilotEnv(
	sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
	options?: { readonly platform?: NodeJS.Platform; readonly isElectron?: boolean },
): Record<string, string> {
	const platform = options?.platform ?? process.platform;
	const isElectron = options?.isElectron ?? ("electron" in process.versions && Boolean(process.versions["electron"]));
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (value === undefined) continue;
		const allowed = platform === "win32" ? ENV_ALLOWLIST_UPPER.has(key.toUpperCase()) : ENV_ALLOWLIST.has(key);
		if (allowed) {
			out[key] = value;
		}
	}
	if (isElectron) {
		// In Electron hosts, process.execPath is the Electron binary; force Node mode for spawned JS runtimes.
		out["ELECTRON_RUN_AS_NODE"] = "1";
	}
	return out;
}

function prepareCopilotDirs(home: string): { readonly baseDirectory: string; readonly workingDirectory: string } {
	const resolvedHome = resolve(home);
	const baseDirectory = join(resolvedHome, "copilot-sdk");
	const workingDirectory = join(baseDirectory, "cwd");
	mkdirSync(resolvedHome, { recursive: true, mode: 0o700 });
	mkdirSync(baseDirectory, { recursive: true, mode: 0o700 });
	mkdirSync(workingDirectory, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") {
		try {
			chmodSync(baseDirectory, 0o700);
		} catch {
			// Best effort on filesystems without POSIX mode bits.
		}
		try {
			chmodSync(workingDirectory, 0o700);
		} catch {
			// Best effort on filesystems without POSIX mode bits.
		}
	}
	return { baseDirectory, workingDirectory };
}

function createEphemeralCopilotDirs(): {
	readonly baseDirectory: string;
	readonly workingDirectory: string;
	readonly cleanup: () => void;
} {
	const baseDirectory = mkdtempSync(join(tmpdir(), "fht-copilot-run-"));
	const workingDirectory = join(baseDirectory, "cwd");
	mkdirSync(workingDirectory, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") {
		try {
			chmodSync(baseDirectory, 0o700);
		} catch {
			// Best effort on filesystems without POSIX mode bits.
		}
		try {
			chmodSync(workingDirectory, 0o700);
		} catch {
			// Best effort on filesystems without POSIX mode bits.
		}
	}
	return {
		baseDirectory,
		workingDirectory,
		cleanup: () => {
			try {
				rmSync(baseDirectory, { recursive: true, force: true });
			} catch {
				// Ignore scratch cleanup errors.
			}
		},
	};
}

function createIsolatedClient(
	sdk: LoadedCopilotSdk,
	home: string,
	options?: { readonly createPersistentState?: boolean },
): {
	readonly client: SdkClientLike;
	readonly workingDirectory: string;
	readonly cleanup: () => void;
} {
	const usePersistent = options?.createPersistentState === true || copilotHasSavedState(home);
	const dirs = usePersistent ? { ...prepareCopilotDirs(home), cleanup: () => {} } : createEphemeralCopilotDirs();
	const client = new sdk.CopilotClient({
		mode: "empty",
		runtime: sdk.RuntimeConnection.forSpawnedStdio({
			baseDirectory: dirs.baseDirectory,
			workingDirectory: dirs.workingDirectory,
			env: buildCopilotEnv(process.env),
		}),
		observability: { logLevel: "none" },
	});
	return { client, workingDirectory: dirs.workingDirectory, cleanup: dirs.cleanup };
}

function denyAllPermissions(): SdkPermissionResult {
	return { kind: "denied-by-rules", rules: [] };
}

function isolatedSessionOptions(
	workingDirectory: string,
	overrides: Partial<SdkCreateSessionOptions> = {},
): SdkCreateSessionOptions {
	return {
		workingDirectory,
		enableConfigDiscovery: false,
		instructions: {
			skipCustomInstructions: true,
			onDemandDiscovery: false,
			directories: [],
		},
		hooks: {
			enableRepositoryHooks: false,
			enableHostHooks: false,
			directories: [],
		},
		state: {
			infiniteSessions: { enabled: false },
			memory: { enabled: false },
			enableCrossSessionStore: false,
			skipEmbeddingRetrieval: true,
			embeddingCacheStorage: "in-memory",
		},
		skills: {
			enabled: false,
			includedBuiltinSkills: [],
			directories: [],
		},
		plugins: {
			directories: [],
		},
		extensions: {
			enabled: false,
		},
		extensionPaths: [],
		mcp: {
			enableApps: false,
			oauthTokenStorage: "in-memory",
			servers: {},
		},
		agents: {
			localDiscoveryOnly: true,
			includedBuiltinAgents: [],
			definitions: [],
			directories: [],
		},
		git: {
			enableHostGitOperations: false,
			coauthorEnabled: false,
		},
		canvases: {
			requestRenderer: false,
			definitions: [],
		},
		filesystem: {
			trackFileChanges: false,
			additionalDirectories: [],
		},
		permissions: {
			onRequest: denyAllPermissions,
		},
		execution: {
			maxToolTurns: 1,
			autopilot: {
				continuationEnabled: false,
				maxContinues: 0,
			},
		},
		github: {
			fetchManagedSettings: true,
			telemetryEnabled: false,
		},
		events: {
			streaming: true,
			includeSubAgentStreamingEvents: false,
		},
		...overrides,
	};
}

async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(onTimeout()), Math.max(10, ms));
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function withAbortAndTimeout<T>(
	promiseOrFactory: Promise<T> | (() => Promise<T>),
	signal: AbortSignal | undefined,
	ms: number,
	timeoutMessage: string,
): Promise<T> {
	if (signal?.aborted) {
		throw new CancelledError();
	}
	const promise = typeof promiseOrFactory === "function" ? promiseOrFactory() : promiseOrFactory;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	let racedEarly = false;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				if (signal) {
					onAbort = () => {
						racedEarly = true;
						reject(new CancelledError());
					};
					signal.addEventListener("abort", onAbort, { once: true });
				}
				timer = setTimeout(() => {
					racedEarly = true;
					reject(new CopilotError(timeoutMessage, 408));
				}, Math.max(10, ms));
			}),
		]);
	} finally {
		if (racedEarly) {
			promise.catch(() => {});
		}
		if (timer !== undefined) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

async function settleBounded(fn: () => Promise<unknown>, ms: number = CLEANUP_TIMEOUT_MS): Promise<void> {
	try {
		await withTimeout(fn(), ms, () => new Error("cleanup timeout"));
	} catch {
		// Best-effort bounded teardown must not hang or mask primary errors.
	}
}

async function stopClientBounded(client: SdkClientLike): Promise<void> {
	try {
		const errors = await withTimeout(client.stop(), CLEANUP_TIMEOUT_MS, () => new Error("stop timeout"));
		if (Array.isArray(errors) && errors.length === 0) return;
	} catch {
		/* Continue to forced shutdown when graceful shutdown fails. */
	}
	await settleBounded(() => client.forceStop(), CLEANUP_TIMEOUT_MS);
}

function extractAllowlistedHttpStatus(value: unknown): number | null {
	const n = finiteNumber(value);
	if (n === null || !Number.isInteger(n) || n < 400 || n > 599) return null;
	return n;
}

function classifyCopilotErrorData(data: unknown, fallbackMessage: string): CopilotError {
	if (!isRecord(data)) {
		return new CopilotError(fallbackMessage, 400);
	}
	const statusCode = extractAllowlistedHttpStatus(data["statusCode"]);
	const errorType = typeof data["errorType"] === "string" ? data["errorType"] : "";
	const errorCode = typeof data["errorCode"] === "string" ? data["errorCode"] : "";
	const remediation = typeof data["remediation"] === "string" ? data["remediation"] : "";

	if (
		statusCode === 401 ||
		errorType === "authentication" ||
		errorCode === "no_account" ||
		remediation === "sign_in"
	) {
		return new CopilotError(AUTH_REQUIRED_ERROR_MESSAGE, 401);
	}
	if (
		statusCode === 403 ||
		errorType === "authorization" ||
		errorType === "policy" ||
		remediation === "switch_account"
	) {
		return new CopilotError(PERMISSION_DENIED_ERROR_MESSAGE, 403);
	}
	return new CopilotError(fallbackMessage, statusCode ?? 400);
}

function sanitizeError(err: unknown, fallbackMessage: string = GENERIC_OPERATION_ERROR_MESSAGE): Error {
	if (err instanceof CancelledError || err instanceof CopilotError) {
		return err;
	}
	if (isRecord(err) && isRecord(err["data"])) {
		return classifyCopilotErrorData(err["data"], fallbackMessage);
	}
	return new CopilotError(fallbackMessage, 400);
}

export function checkManagedPolicy(snapshot: unknown): void {
	if (!isRecord(snapshot)) {
		throw new CopilotError(MANAGED_POLICY_ERROR_MESSAGE, 403);
	}
	const failClosed = snapshot["failClosed"];
	const managedKeys = snapshot["managedKeys"];
	const hasManagedKeys = !Array.isArray(managedKeys) || managedKeys.length > 0;
	const bypassDisabled = snapshot["bypassPermissionsDisabled"] !== false;
	const policyHelperFailure = Boolean(snapshot["policyHelperFailure"]);
	const sandboxUndetermined = Boolean(snapshot["sandboxEnabledByUndeterminedPolicy"]);
	const source = snapshot["source"];
	const hasManagedSource =
		Boolean(snapshot["deviceManaged"]) ||
		Boolean(snapshot["serverManaged"]) ||
		Boolean(snapshot["clientManaged"]) ||
		Boolean(snapshot["policyHelperManaged"]) ||
		source !== "none";

	if (
		failClosed !== false ||
		hasManagedKeys ||
		bypassDisabled ||
		policyHelperFailure ||
		sandboxUndetermined ||
		hasManagedSource
	) {
		throw new CopilotError(MANAGED_POLICY_ERROR_MESSAGE, 403);
	}
}

async function verifySessionManagedPolicy(session: SdkSessionLike, signal: AbortSignal): Promise<void> {
	let snapshot: unknown;
	try {
		snapshot = await withAbortAndTimeout(
			() => session.rpc.managedSettings.refresh(),
			signal,
			DEFAULT_OPERATION_TIMEOUT_MS,
			"Copilot timed out while verifying managed policy.",
		);
	} catch (err) {
		if (err instanceof CancelledError || signal.aborted) {
			throw err instanceof CancelledError ? err : new CancelledError();
		}
		throw new CopilotError(MANAGED_POLICY_ERROR_MESSAGE, 403);
	}
	checkManagedPolicy(snapshot);
}

function extractImageUrlFromPart(part: JsonObject): string | null {
	if (part["type"] === "image_url") {
		const img = part["image_url"];
		if (isJsonObject(img) && typeof img["url"] === "string") return img["url"];
		if (typeof img === "string") return img;
		return null;
	}
	if (part["type"] === "input_image" && typeof part["image_url"] === "string") {
		return part["image_url"];
	}
	return null;
}

function parseToolCallArgs(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null || raw === "") {
		return {};
	}
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw);
			return isRecord(parsed) ? parsed : { value: parsed };
		} catch {
			throw new CopilotError("Invalid tool call arguments in Copilot transcript.", 400);
		}
	}
	if (isRecord(raw)) {
		return raw;
	}
	return {};
}

export function convertTranscriptToCopilotEvents(items: readonly JsonObject[]): CopilotHistoryEvent[] {
	const events: CopilotHistoryEvent[] = [];
	for (let index = 0; index < items.length; index += 1) {
		const item = items[index]!;
		const role = item["role"];
		const rawContent = item["content"];
		const attachments: CopilotHistoryAttachment[] = [];
		let content = "";

		if (typeof rawContent === "string") {
			content = rawContent;
		} else if (Array.isArray(rawContent)) {
			const textParts: string[] = [];
			for (const part of rawContent) {
				if (!isJsonObject(part)) {
					throw new CopilotError("Unsupported Copilot message content; use text or inline images.", 400);
				}
				const kind = part["type"];
				if (kind === "text" || kind === "input_text") {
					textParts.push(typeof part["text"] === "string" ? part["text"] : "");
				} else if (kind === "image_url" || kind === "input_image") {
					const url = extractImageUrlFromPart(part);
					const parsed = url ? parseDataUrl(url) : null;
					if (!parsed) {
						throw new CopilotError(
							"Copilot image inputs must be inline data URLs, not remote URLs or paths.",
							400,
						);
					}
					attachments.push({
						type: "blob",
						mimeType: parsed.mediaType,
						data: parsed.data,
						displayName: "image",
					});
				} else {
					throw new CopilotError("Unsupported Copilot message content; use text or inline images.", 400);
				}
			}
			content = textParts.join("");
		} else if (rawContent !== null && rawContent !== undefined) {
			throw new CopilotError("Unsupported Copilot message content; use text or inline images.", 400);
		}

		if (role === "user") {
			events.push({
				type: "user.message",
				data: {
					content,
					attachments,
				},
			});
		} else if (role === "assistant") {
			const rawCalls = Array.isArray(item["tool_calls"]) ? item["tool_calls"] : [];
			const toolRequests: CopilotHistoryToolRequest[] = [];
			for (const rawCall of rawCalls) {
				if (!isJsonObject(rawCall) || !isJsonObject(rawCall["function"])) {
					throw new CopilotError("Invalid assistant tool_calls entry in Copilot transcript.", 400);
				}
				const toolCallId = typeof rawCall["id"] === "string" ? rawCall["id"] : "";
				const fnName = typeof rawCall["function"]["name"] === "string" ? rawCall["function"]["name"] : "";
				if (!toolCallId || !fnName) {
					throw new CopilotError("Invalid assistant tool_calls entry in Copilot transcript.", 400);
				}
				const parsedArgs = parseToolCallArgs(rawCall["function"]["arguments"]);
				toolRequests.push({
					toolCallId,
					name: fnName,
					arguments: parsedArgs,
				});
			}
			events.push({
				type: "assistant.message",
				data: {
					messageId: `freehand-${index}`,
					content,
					toolRequests,
				},
			});
			for (const call of toolRequests) {
				events.push({
					type: "tool.execution_start",
					data: {
						toolCallId: call.toolCallId,
						toolName: call.name,
						arguments: call.arguments,
					},
				});
			}
		} else if (role === "tool") {
			const toolCallId = typeof item["tool_call_id"] === "string" ? item["tool_call_id"] : "";
			if (!toolCallId) {
				throw new CopilotError("Missing tool_call_id in Copilot transcript.", 400);
			}
			events.push({
				type: "tool.execution_complete",
				data: {
					toolCallId,
					success: true,
					result: { content },
				},
			});
		} else {
			throw new CopilotError("Unsupported Copilot transcript role; expected user, assistant or tool.", 400);
		}
	}
	return events;
}

function buildBashToolDefinitions(tools: readonly ToolSpec[]): {
	readonly definitions: SdkToolDefinition[];
	readonly availableTools: string[];
} {
	const bashTools = tools.filter((t) => t.name === "bash");
	const definitions: SdkToolDefinition[] = bashTools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		// Omitting handler keeps bash declaration-only so the SDK never executes tools itself.
		defer: "never",
		overridesBuiltInTool: true,
	}));
	const availableTools = bashTools.map((tool) => `custom:${tool.name}`);
	return { definitions, availableTools };
}

function parseAssistantMessageData(raw: unknown): SdkAssistantMessageData {
	if (!isRecord(raw)) return {};
	const rawReqs = Array.isArray(raw["toolRequests"]) ? raw["toolRequests"] : undefined;
	const toolRequests: SdkAssistantToolRequest[] | undefined = rawReqs
		? rawReqs
				.filter((entry): entry is Record<string, unknown> => isRecord(entry))
				.filter((entry) => typeof entry["toolCallId"] === "string" && typeof entry["name"] === "string")
				.map((entry) => ({
					toolCallId: String(entry["toolCallId"]),
					name: String(entry["name"]),
					arguments: entry["arguments"],
				}))
		: undefined;
	return {
		...(typeof raw["messageId"] === "string" ? { messageId: raw["messageId"] } : {}),
		...(typeof raw["apiCallId"] === "string" ? { apiCallId: raw["apiCallId"] } : {}),
		...(typeof raw["chunkIndex"] === "number" ? { chunkIndex: raw["chunkIndex"] } : {}),
		...(typeof raw["chunkCount"] === "number" ? { chunkCount: raw["chunkCount"] } : {}),
		...(typeof raw["content"] === "string" ? { content: raw["content"] } : {}),
		...(toolRequests !== undefined ? { toolRequests } : {}),
	};
}

class CopilotTurnCollector {
	private readonly onStream: ProviderSendContext["onStream"];
	private readonly onActivity: () => void;
	private readonly onDone: () => void;
	private readonly chunks = new Map<number, SdkAssistantMessageData>();
	private chunkCount = 0;
	private apiCallId?: string;
	private usage: UsageDetails | null = null;
	private windowLimit: number | null = null;
	private contextTokens: number | null = null;
	private error: CopilotError | null = null;
	private finish = "";
	private refusal = false;
	private reasoning = false;
	private active = false;
	private complete = false;

	public constructor(onStream: ProviderSendContext["onStream"], onActivity: () => void, onDone: () => void) {
		this.onStream = onStream;
		this.onActivity = onActivity;
		this.onDone = onDone;
	}

	public throwIfFailed(): void {
		if (this.error) throw this.error;
	}

	public setContextAttribution(promptTokenLimit: number, totalTokens?: number | null): void {
		if (typeof promptTokenLimit === "number" && Number.isSafeInteger(promptTokenLimit) && promptTokenLimit > 0) {
			this.windowLimit = promptTokenLimit;
			if (typeof totalTokens === "number" && Number.isSafeInteger(totalTokens) && totalTokens > 0) {
				this.contextTokens = totalTokens;
			}
		}
	}

	private addChunk(message: SdkAssistantMessageData): void {
		const count = message.chunkCount ?? 1;
		const index = message.chunkIndex ?? 0;
		const old = this.chunks.get(index);
		if (
			!Number.isSafeInteger(count) ||
			!Number.isSafeInteger(index) ||
			count < 1 ||
			index < 0 ||
			index >= count ||
			(message.chunkCount === undefined) !== (message.chunkIndex === undefined) ||
			(this.chunkCount !== 0 && count !== this.chunkCount) ||
			(this.apiCallId !== undefined && message.apiCallId !== undefined && this.apiCallId !== message.apiCallId) ||
			(old !== undefined && !isDeepStrictEqual(old, message))
		) {
			this.error = new CopilotError("Copilot returned inconsistent response chunks.");
			this.onDone();
			return;
		}
		this.chunkCount = count;
		this.apiCallId ??= message.apiCallId;
		if (!old) {
			this.chunks.set(index, message);
			this.onActivity();
		}
	}

	public handleEvent(event: SdkSessionEvent): void {
		if (this.error) return;
		const rawEvent: unknown = event;
		if (!isRecord(rawEvent)) return;
		const data = isRecord(rawEvent["data"]) ? rawEvent["data"] : {};
		if (rawEvent["agentId"] || data["agentId"]) {
			return;
		}

		const kind = event.type;
		if (kind === "session.usage_info") {
			const limit = data["tokenLimit"];
			if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
				this.windowLimit = this.windowLimit !== null ? Math.min(this.windowLimit, limit) : limit;
			}
		}
		if (kind === "assistant.turn_start" && !this.active) {
			this.active = true;
			this.onActivity();
		}
		if (kind === "session.managed_settings_resolved") {
			try {
				checkManagedPolicy(data);
			} catch (err) {
				this.error = err instanceof CopilotError ? err : new CopilotError(MANAGED_POLICY_ERROR_MESSAGE, 403);
				this.onDone();
				return;
			}
		}
		if (!this.active && kind !== "session.error") {
			return;
		}

		if (kind === "assistant.message_delta") {
			const delta = typeof data["deltaContent"] === "string" ? data["deltaContent"] : "";
			if (delta) {
				this.onActivity();
				this.onStream({ kind: "response.output_text.delta", delta });
			}
		} else if (kind === "assistant.reasoning_delta") {
			const delta = typeof data["deltaContent"] === "string" ? data["deltaContent"] : "";
			if (delta) {
				this.onActivity();
				if (!this.reasoning) {
					this.onStream({ kind: "response.reasoning_summary_part.added" });
					this.reasoning = true;
				}
				this.onStream({ kind: "response.reasoning_summary_text.delta", delta });
			}
		} else if (kind === "assistant.message") {
			this.addChunk(parseAssistantMessageData(data));
		} else if (kind === "assistant.usage") {
			if (!this.usage) this.onActivity();
			const u = data as SdkAssistantUsageData;
			this.usage = {
				input_tokens: finiteNumber(u.inputTokens) ?? 0,
				input_tokens_details: {
					cached_tokens: finiteNumber(u.cacheReadTokens) ?? 0,
					cache_write_tokens: finiteNumber(u.cacheWriteTokens) ?? 0,
				},
				output_tokens: finiteNumber(u.outputTokens) ?? 0,
				output_tokens_details: {
					reasoning_tokens: finiteNumber(u.reasoningTokens) ?? 0,
				},
			};
			this.finish = typeof u.finishReason === "string" ? u.finishReason : "";
			this.refusal = Boolean(u.contentFilterTriggered) || this.finish === "content_filter";
		} else if (kind === "session.error") {
			const errData = data as SdkErrorData;
			// The deliberate one-turn SDK limit is the handoff to Freehand, not a failed model response.
			if (errData.errorType === "max_tool_turns" && this.complete) {
				return;
			}
			this.error = classifyCopilotErrorData(data, GENERIC_TURN_ERROR_MESSAGE);
			this.onDone();
			return;
		} else if (kind === "session.idle") {
			this.onDone();
			return;
		}

		if (this.chunkCount > 0 && this.chunks.size === this.chunkCount && this.usage !== null) {
			this.complete = true;
			this.onDone();
		}
	}

	public buildResult(model: string): NormalizedModelResponse {
		this.throwIfFailed();
		const extra = {
			...(this.windowLimit !== null ? { _provider_context_window: this.windowLimit } : {}),
			...(this.contextTokens !== null ? { _provider_context_tokens: this.contextTokens } : {}),
		};
		if (this.refusal) {
			return {
				output: {},
				usage: this.usage,
				model,
				status: "completed",
				refusal: { type: "content_filter" },
				incomplete_details: null,
				...extra,
			};
		}
		if (this.chunks.size === 0) {
			throw new CopilotError("Copilot ended the request without an assistant response.", 400);
		}
		if (this.chunks.size !== this.chunkCount) {
			throw new CopilotError("Copilot ended the request with missing response chunks.");
		}
		const messages = Array.from({ length: this.chunkCount }, (_, index) => this.chunks.get(index)!);
		const calls: JsonObject[] = [];
		const seen = new Set<string>();
		for (const message of messages) {
			for (const call of message.toolRequests ?? []) {
				if (seen.has(call.toolCallId)) continue;
				seen.add(call.toolCallId);
				calls.push({
					id: call.toolCallId,
					type: "function",
					function: {
						name: call.name,
						arguments: JSON.stringify(call.arguments ?? {}),
					},
				});
			}
		}
		const output: MutableJsonObject = {
			role: "assistant",
			content: messages.map((m) => m.content ?? "").join(""),
		};
		if (calls.length > 0) {
			output["tool_calls"] = calls as readonly JsonValue[];
		}
		if (this.reasoning) {
			this.onStream({ kind: "response.reasoning_summary_part.done" });
		}
		this.onStream({ kind: "response.output_item.done" });
		this.onStream({ kind: "response.completed" });

		const isIncomplete = this.finish === "length" || this.finish === "max_tokens";
		return {
			output,
			usage: this.usage,
			model,
			status: isIncomplete ? "incomplete" : "completed",
			refusal: null,
			incomplete_details: isIncomplete ? { reason: "max_output_tokens" } : null,
			...extra,
		};
	}
}

async function readAuthStatus(
	client: SdkClientLike,
	signal?: AbortSignal,
	timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS,
): Promise<CopilotStatus> {
	const info = await withAbortAndTimeout(
		() => client.getAuthStatus(),
		signal,
		timeoutMs,
		"Copilot timed out while checking authentication status.",
	);
	return {
		authenticated: Boolean(info.isAuthenticated),
		login: typeof info.login === "string" ? info.login : "",
	};
}

function resolveDeviceCodeLoginApi(client: SdkClientLike): SdkDeviceCodeLoginApi {
	const api = client.internalRpc?.account?.deviceCodeLogin ?? client.rpc?.account?.deviceCodeLogin;
	if (
		!api ||
		typeof api.begin !== "function" ||
		typeof api.advance !== "function" ||
		typeof api.cancel !== "function"
	) {
		throw new CopilotError(
			`The installed Copilot SDK does not expose the pinned device-code login API. Reinstall ${COPILOT_PACKAGE_NAME}@${COPILOT_SDK_VERSION}.`,
			400,
		);
	}
	return api;
}

export async function copilotStatus(home: string): Promise<CopilotStatus> {
	const sdk = await loadTrustedCopilotSdk(home);
	const { client, cleanup } = createIsolatedClient(sdk, home, { createPersistentState: false });
	try {
		const status = await readAuthStatus(client);
		writeCachedCopilotStatus(home, status);
		return status;
	} catch (err) {
		throw sanitizeError(err);
	} finally {
		await stopClientBounded(client);
		cleanup();
	}
}

export async function copilotExistingStatus(
	home: string = freehandHome(),
	sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CopilotStatus | null> {
	if (!copilotAvailable(home)) return null;
	if (!copilotHasSavedState(home) && !hasCopilotEnvToken(sourceEnv)) return null;
	return await copilotStatus(home);
}

export async function copilotLogout(home: string): Promise<CopilotStatus> {
	const sdk = await loadTrustedCopilotSdk(home);
	const { client, cleanup } = createIsolatedClient(sdk, home, { createPersistentState: false });
	try {
		await withTimeout(
			client.start(),
			DEFAULT_OPERATION_TIMEOUT_MS,
			() => new CopilotError("Copilot timed out while starting the runtime.", 408),
		);
		await withTimeout(
			client.rpc.account.logoutCurrent(),
			DEFAULT_OPERATION_TIMEOUT_MS,
			() => new CopilotError("Copilot timed out while signing out.", 408),
		);
		const status = await readAuthStatus(client);
		writeCachedCopilotStatus(home, status);
		return status;
	} catch (err) {
		throw sanitizeError(err);
	} finally {
		await stopClientBounded(client);
		cleanup();
	}
}

export async function copilotModels(home: string): Promise<CopilotModelEntry[]> {
	const sdk = await loadTrustedCopilotSdk(home);
	const { client, cleanup } = createIsolatedClient(sdk, home, { createPersistentState: false });
	try {
		const auth = await readAuthStatus(client);
		writeCachedCopilotStatus(home, auth);
		if (!auth.authenticated) {
			throw new CopilotError("Not signed in with GitHub Copilot.", 401);
		}
		const models = await withTimeout(
			client.listModels(),
			DEFAULT_OPERATION_TIMEOUT_MS,
			() => new CopilotError("Copilot timed out while listing models.", 408),
		);
		return models.map((m) => ({ slug: m.id, name: m.name }));
	} catch (err) {
		throw sanitizeError(err);
	} finally {
		await stopClientBounded(client);
		cleanup();
	}
}

export async function copilotLogin(
	home: string,
	notify: (url: string, code: string) => void,
	options?: CopilotLoginOptions,
): Promise<CopilotStatus> {
	const signal = options?.signal;
	const allowPlaintext = options?.allowPlaintext === true;
	if (signal?.aborted) {
		throw new CancelledError();
	}
	// Require explicit plaintext storage agreement BEFORE creating copilot-sdk/ or initiating GitHub device auth.
	if (!allowPlaintext) {
		throw new CopilotError(
			`Copilot sign-in requires your agreement before starting. ${copilotStorageNotice(home)} ` +
				"Pass --allow-plaintext (or confirm in the prompt), or use a supported environment token (COPILOT_GITHUB_TOKEN, GH_TOKEN, or GITHUB_TOKEN).",
			400,
		);
	}

	const deadline = performance.now() + DEFAULT_LOGIN_TIMEOUT_MS;
	const timeoutMessage = "Copilot login timed out; retry or check your connection.";
	function remaining(limit = DEFAULT_OPERATION_TIMEOUT_MS): number {
		if (signal?.aborted) throw new CancelledError();
		const ms = deadline - performance.now();
		if (ms <= 0) throw new CopilotError(timeoutMessage, 408);
		return Math.min(ms, limit);
	}

	const sdk = await withAbortAndTimeout(() => loadTrustedCopilotSdk(home), signal, remaining(), timeoutMessage);
	const { client } = createIsolatedClient(sdk, home, { createPersistentState: true });
	let api: SdkDeviceCodeLoginApi | null = null;
	let flowId: string | null = null;
	let completed = false;
	let answeredPlaintext = false;

	try {
		await withAbortAndTimeout(
			() => client.start(),
			signal,
			remaining(),
			"Copilot timed out while starting the runtime.",
		);
		api = resolveDeviceCodeLoginApi(client);
		const loginApi = api;
		const flow = await withAbortAndTimeout(
			() => loginApi.begin({ host: GITHUB_HOST }),
			signal,
			remaining(),
			"Copilot timed out while starting GitHub device login.",
		);
		flowId = flow.flowId;
		let step: SdkLoginStep = flow.step;

		while (true) {
			if (signal?.aborted) {
				throw new CancelledError();
			}
			const outcome = step.kind === "completed" ? step.result?.status : undefined;
			if (step.kind === "completed" && outcome === "completed") {
				completed = true;
				const status = await readAuthStatus(client, signal, remaining());
				writeCachedCopilotStatus(home, status);
				return status;
			}
			let decision: boolean | undefined;
			if (outcome === "needs-plaintext-consent") {
				if (!allowPlaintext || answeredPlaintext) {
					throw new CopilotError(
						"GitHub authorized the sign-in, but it was not saved. " +
							`${copilotStorageNotice(home)} Run \`fht login copilot\` and agree, or use a supported environment token.`,
						400,
					);
				}
				decision = true;
				answeredPlaintext = true;
			} else if (step.kind === "device-code") {
				const uri = typeof step.verificationUri === "string" ? step.verificationUri : "";
				const code = typeof step.userCode === "string" ? step.userCode : "";
				const normalizedUri = uri.replace(/\/+$/, "");
				if (normalizedUri !== EXPECTED_DEVICE_URI || !code) {
					throw new CopilotError("Copilot returned an unexpected GitHub verification address.", 400);
				}
				notify(uri, code);
			} else if (step.kind !== "awaiting") {
				if (step.kind === "error") {
					throw new CopilotError("GitHub authorization failed or expired. Run Copilot login again.", 400);
				}
				if (outcome === "declined") {
					throw new CopilotError("The GitHub sign-in was declined; nothing was saved.", 400);
				}
				if (outcome === "needs-account-selection") {
					throw new CopilotError(
						"Copilot found several GitHub accounts and FreeHand cannot choose between them. Use a supported environment token instead.",
						400,
					);
				}
				throw new CopilotError(
					"Copilot sign-in stopped at a step FreeHand cannot answer. Use a supported environment token instead.",
					400,
				);
			}

			const timeLeft = remaining(DEFAULT_LOGIN_TIMEOUT_MS);
			const advanceParams = decision === undefined ? { flowId } : { flowId, allowPlaintext: decision };
			try {
				step = await withAbortAndTimeout(() => loginApi.advance(advanceParams), signal, timeLeft, timeoutMessage);
			} catch (err) {
				if (decision === undefined && err instanceof Error && err.message.toLowerCase().includes("expired")) {
					throw new CopilotError(
						"The GitHub device code expired before it was authorized. Run Copilot login again.",
						400,
					);
				}
				throw err;
			}
		}
	} catch (err) {
		throw sanitizeError(err);
	} finally {
		if (api && flowId && !completed) {
			const activeApi = api;
			const activeFlowId = flowId;
			await settleBounded(() => activeApi.cancel({ flowId: activeFlowId }));
		}
		await stopClientBounded(client);
	}
}

export async function copilotTurn(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
	if (ctx.signal.aborted) {
		throw new CancelledError();
	}
	const home = ctx.homeDir ?? freehandHome();
	const sdk = await loadTrustedCopilotSdk(home);
	const { client, workingDirectory, cleanup } = createIsolatedClient(sdk, home);
	let session: SdkSessionLike | null = null;
	let unsubscribe: (() => void) | null = null;

	try {
		const auth = await readAuthStatus(client, ctx.signal);
		writeCachedCopilotStatus(home, auth);
		if (!auth.authenticated) {
			throw new CopilotError("Not signed in with GitHub Copilot.", 401);
		}

		const { definitions, availableTools } = buildBashToolDefinitions(ctx.tools);
		const inference: NonNullable<SdkCreateSessionOptions["inference"]> = {
			allowMultipleToolCalls: ctx.cfg.parallel_tool_calls,
		};
		const effort = ctx.cfg.reasoning_effort;
		if (effort && effort !== "none" && effort !== "off") {
			const models = await withAbortAndTimeout(
				() => client.listModels(),
				ctx.signal,
				DEFAULT_OPERATION_TIMEOUT_MS,
				"Copilot timed out while checking model capabilities.",
			);
			const modelInfo = models.find((m) => m.id === ctx.cfg.model);
			if (modelInfo?.capabilities?.supports?.reasoningEffort) {
				inference.reasoningEffort = effort;
			}
		}

		const historyEvents = convertTranscriptToCopilotEvents(ctx.items);

		session = await withAbortAndTimeout(
			() =>
				client.createSession(
					isolatedSessionOptions(workingDirectory, {
						model: ctx.cfg.model,
						systemMessage: { mode: "replace", content: ctx.prompt },
						tools: {
							definitions,
							availableTools,
							manageScheduleEnabled: false,
						},
						inference,
					}),
				),
			ctx.signal,
			DEFAULT_OPERATION_TIMEOUT_MS,
			"Copilot timed out while creating session.",
		);

		const idleTimeoutMs =
			typeof ctx.cfg.stream_idle_timeout_ms === "number" && ctx.cfg.stream_idle_timeout_ms > 0
				? ctx.cfg.stream_idle_timeout_ms
				: DEFAULT_TURN_IDLE_TIMEOUT_MS;

		let resolveDone!: () => void;
		let rejectDone!: (err: Error) => void;
		let settled = false;
		const donePromise = new Promise<void>((resolveFn, rejectFn) => {
			resolveDone = () => {
				if (settled) return;
				settled = true;
				resolveFn();
			};
			rejectDone = (err: Error) => {
				if (settled) return;
				settled = true;
				rejectFn(err);
			};
		});

		// An abort may arrive during history import, before sendMessages has returned.
		void donePromise.catch(() => {});
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		const resetIdleTimer = (): void => {
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			if (settled) return;
			idleTimer = setTimeout(() => {
				rejectDone(new CopilotError("Copilot timed out; retry or check your connection.", 408));
			}, Math.max(10, idleTimeoutMs));
		};
		const onAbort = (): void => {
			rejectDone(new CancelledError());
		};
		ctx.signal.addEventListener("abort", onAbort, { once: true });

		const collector = new CopilotTurnCollector(ctx.onStream, resetIdleTimer, resolveDone);
		unsubscribe = session.on((event) => {
			if (!settled || event.type === "session.managed_settings_resolved" || event.type === "session.error") {
				collector.handleEvent(event);
			}
		});

		try {
			await verifySessionManagedPolicy(session, ctx.signal);
			collector.throwIfFailed();
			const activeTurnSession = session;
			if (historyEvents.length > 0) {
				await withAbortAndTimeout(
					() => activeTurnSession.rpc.history.importConversation({ events: historyEvents }),
					ctx.signal,
					DEFAULT_OPERATION_TIMEOUT_MS,
					"Copilot timed out while importing conversation history.",
				);
			}
			try {
				const metadataRpc = activeTurnSession.rpc.metadata;
				const getAttr = metadataRpc?.getContextAttribution ?? metadataRpc?.get_context_attribution;
				if (typeof getAttr === "function") {
					const attrRes = await withAbortAndTimeout(
						() => Promise.resolve().then(() => getAttr.call(metadataRpc)),
						ctx.signal,
						1_000,
						"Copilot context attribution timed out.",
					);
					if (isRecord(attrRes)) {
						const info = isRecord(attrRes["contextAttribution"])
							? attrRes["contextAttribution"]
							: isRecord(attrRes["context_attribution"])
								? attrRes["context_attribution"]
								: null;
						if (info) {
							const promptLimit = info["promptTokenLimit"] ?? info["prompt_token_limit"];
							const totalTokens = info["totalTokens"] ?? info["total_tokens"];
							if (typeof promptLimit === "number" && Number.isSafeInteger(promptLimit) && promptLimit > 0) {
								collector.setContextAttribution(
									promptLimit,
									typeof totalTokens === "number" && Number.isSafeInteger(totalTokens) && totalTokens > 0
										? totalTokens
										: null,
								);
							}
						}
					}
				}
			} catch (attrErr) {
				if (attrErr instanceof CancelledError || ctx.signal.aborted) {
					throw attrErr instanceof CancelledError ? attrErr : new CancelledError();
				}
				// Experimental RPC may be unavailable or time out without affecting the turn.
			}
			if (ctx.signal.aborted) {
				throw new CancelledError();
			}
			collector.throwIfFailed();
			resetIdleTimer();
			await withAbortAndTimeout(
				() => activeTurnSession.rpc.sendMessages({ messages: [], maxToolTurns: 1 }),
				ctx.signal,
				DEFAULT_OPERATION_TIMEOUT_MS,
				"Copilot timed out while sending request.",
			);
			await donePromise;
			await verifySessionManagedPolicy(session, ctx.signal);
			return collector.buildResult(ctx.cfg.model);
		} finally {
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			ctx.signal.removeEventListener("abort", onAbort);
		}
	} catch (err) {
		throw sanitizeError(err, GENERIC_TURN_ERROR_MESSAGE);
	} finally {
		if (unsubscribe) {
			unsubscribe();
		}
		if (session) {
			const activeSession = session;
			// A declaration-only tool has no handler. Abort it rather than submitting a made-up tool result.
			await settleBounded(() => activeSession.abort());
			await settleBounded(() => client.deleteSession(activeSession.sessionId));
		}
		await stopClientBounded(client);
		cleanup();
	}
}
