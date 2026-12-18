// Portions of the session prompts, model presets and settings are adapted from Microsoft FreeHand (session.py).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	type BigIntStats,
	closeSync,
	copyFileSync,
	cpSync,
	lstatSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, machine, release, tmpdir, type as osType } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	Agent,
	AuthStore,
	baseModel,
	cachedPricing,
	CLOUD_PRESETS,
	cloudEndpoint,
	connectionApiKey,
	resolveProviderKeyEnv,
	COPILOT_ENDPOINT,
	copilotAvailable,
	copilotInstallHint,
	copilotModels,
	DEFAULT_CONFIG,
	DISPLAY_NOTE,
	ensurePrivateHome,
	INTERACTIVE_NOTE,
	freehandHome,
	getProvider,
	hasCloudModelCatalog,
	IMAGE_SNAPSHOT_DIRECTORY,
	isJsonObject,
	isProviderName,
	normalizePersistedCost,
	parseAgentConfig,
	parseCompactionSettings,
	parseSessionId,
	PRICING,
	proxyFetch,
	resolveConnectionCredentials,
	validateCredentialTarget,
	VERBATIM_PROMPT,
	withDefaultUserAgent,
	withoutContextPrefix,
	withFileLock,
	type AgentConfig,
	type AuthMode,
	type JsonObject,
	type JsonValue,
	type MutableJsonObject,
	type ProviderName,
	type ReasoningEffort,
	type SessionId,
} from "@freehandts/core";
import { linkedWorktree } from "./linked-worktree.js";
import { configuredMcpServers, mcpFirstMessageNote } from "./mcp.js";
import {
	buildModelEffortsCatalog,
	bundledModelEfforts,
	cleanEffortsTable,
	DEFAULT_EFFORTS,
	EFFORT_LEVELS,
	lookupEffortsFromTables,
	lookupModelMetadata,
	type CanonicalEffort,
} from "./model-metadata.js";
import { checkWithinRoot, makeParentsWithinRoot, OutsideRootError, safeRemove } from "./safepath.js";
import {
	defaultDeniedReadPaths,
	dockerBindMounts,
	dockerImageEnvironment,
	removeDockerSession,
	type SandboxConfig,
	type SandboxMode,
} from "./sandbox.js";

export const DEFAULT_SESSION_MODEL = "gpt-6.1-sol";
export const DEFAULT_CATALOG_URL = "https://models.dev/api.json";
export const TRASHED_AT = ".trashed-at";
export const MAX_SAVED_CONNECTIONS = 100;
const MODELS_TTL_S = 24 * 3600;

export { DISPLAY_NOTE, INTERACTIVE_NOTE };

const DEFAULT_MODELS_BY_PROVIDER: Readonly<Record<ProviderName, string | null>> = {
	"openai-responses": DEFAULT_SESSION_MODEL,
	anthropic: "claude-opus-5-5",
	gemini: "gemini-4-neon",
	"openai-chat": null,
	copilot: "auto",
};

export function defaultModelForProvider(provider: ProviderName): string | null {
	return DEFAULT_MODELS_BY_PROVIDER[provider];
}

const USER_SETTINGS_KEYS = new Set([
	"model",
	"reasoning_effort",
	"api_base",
	"auth",
	"api_key_env",
	"bash_timeout_s",
	"request_extra",
	"shell_environment_policy",
	"retry_budget_s",
	"request_max_retries",
	"stream_max_retries",
	"unbounded_connection_retries",
	"stream_idle_timeout_ms",
	"compaction",
	"progress_updates",
	"next_question",
	"send_reasoning",
	"context_window",
	"max_output_tokens",
	"max_turns",
	"max_session_turns",
	"max_cost_usd",
	"max_session_cost_usd",
	"model_options",
	"image_max_bytes",
	"service_tier",
	"cache_control_mode",
	"cache_keepalive_s",
	"cache_keepalive_max",
	"session_titles",
]);

const PROVIDER_SETTINGS_KEYS = new Set([
	"model",
	"api_base",
	"auth",
	"api_key_env",
	"request_extra",
	"context_window",
	"max_output_tokens",
	"model_options",
	"image_max_bytes",
	"service_tier",
	"cache_control_mode",
	"send_reasoning",
]);

const CONNECTION_SETTINGS_KEYS = new Set([
	"provider",
	"gateway",
	"reasoning_effort",
	...PROVIDER_SETTINGS_KEYS,
]);

const PROJECT_INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface ServicePreset {
	readonly label: string;
	readonly provider: ProviderName;
	readonly api_key_env: string;
	readonly api_base?: string;
	readonly model?: string;
}

export const SERVICES: Readonly<Record<string, ServicePreset>> = {
	openai: { label: "OpenAI", provider: "openai-responses", api_key_env: "OPENAI_API_KEY" },
	anthropic: { label: "Anthropic", provider: "anthropic", api_key_env: "ANTHROPIC_API_KEY" },
	"gemini-native": {
		label: "Google Gemini (Native)",
		provider: "gemini",
		api_key_env: "GEMINI_API_KEY",
		api_base: "https://generativelanguage.googleapis.com/v1beta",
		model: "gemini-3.5-flash-lite",
	},
	openrouter: {
		label: "OpenRouter",
		provider: "openai-chat",
		api_key_env: "OPENROUTER_API_KEY",
		api_base: "https://openrouter.ai/api/v1",
		model: "anthropic/claude-opus-5.5",
	},
	aimlapi: {
		label: "AI/ML API",
		provider: "openai-chat",
		api_key_env: "AIMLAPI_API_KEY",
		api_base: "https://api.aimlapi.com/v1",
		model: "anthropic/claude-opus-5.5",
	},
	gemini: {
		label: "Google Gemini",
		provider: "openai-chat",
		api_key_env: "GEMINI_API_KEY",
		api_base: "https://generativelanguage.googleapis.com/v1beta/openai",
		model: "gemini-4-neon",
	},
	deepseek: {
		label: "DeepSeek",
		provider: "openai-chat",
		api_key_env: "DEEPSEEK_API_KEY",
		api_base: "https://api.deepseek.com/v1",
		model: "deepseek-v4-pro",
	},
	kimi: {
		label: "Moonshot Kimi",
		provider: "openai-chat",
		api_key_env: "MOONSHOT_API_KEY",
		api_base: "https://api.moonshot.ai/v1",
		model: "kimi-k3.1-pro",
	},
	"kimi-cn": {
		label: "Moonshot Kimi (CN)",
		provider: "openai-chat",
		api_key_env: "MOONSHOT_API_KEY",
		api_base: "https://api.moonshot.cn/v1",
		model: "kimi-k3.1-pro",
	},
	qwen: {
		label: "Alibaba Qwen",
		provider: "openai-chat",
		api_key_env: "DASHSCOPE_API_KEY",
		api_base: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
		model: "qwen3.8-max",
	},
	"qwen-cn": {
		label: "Alibaba Qwen (CN)",
		provider: "openai-chat",
		api_key_env: "DASHSCOPE_API_KEY",
		api_base: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		model: "qwen3.8-max",
	},
	zai: {
		label: "Z.ai GLM",
		provider: "openai-chat",
		api_key_env: "ZAI_API_KEY",
		api_base: "https://api.z.ai/api/paas/v4",
		model: "glm-5.3",
	},
	zhipu: {
		label: "Zhipu GLM (CN)",
		provider: "openai-chat",
		api_key_env: "ZHIPU_API_KEY",
		api_base: "https://open.bigmodel.cn/api/paas/v4",
		model: "glm-5.3",
	},
	minimax: {
		label: "MiniMax",
		provider: "openai-chat",
		api_key_env: "MINIMAX_API_KEY",
		api_base: "https://api.minimax.io/v1",
		model: "MiniMax-M3",
	},
	"minimax-cn": {
		label: "MiniMax (CN)",
		provider: "openai-chat",
		api_key_env: "MINIMAX_API_KEY",
		api_base: "https://api.minimax.cn/v1",
		model: "MiniMax-M3",
	},
	xai: {
		label: "xAI",
		provider: "openai-chat",
		api_key_env: "XAI_API_KEY",
		api_base: "https://api.x.ai/v1",
		model: "grok-4.7",
	},
	groq: {
		label: "Groq",
		provider: "openai-chat",
		api_key_env: "GROQ_API_KEY",
		api_base: "https://api.groq.com/openai/v1",
		model: "openai/gpt-oss-120b",
	},
	mistral: {
		label: "Mistral",
		provider: "openai-chat",
		api_key_env: "MISTRAL_API_KEY",
		api_base: "https://api.mistral.ai/v1",
		model: "mistral-large-4",
	},
};

/** Presets shown by login clients. Template addresses are resolved only by cloudConnection. */
export const LOGIN_SERVICES = {
	...SERVICES,
	...Object.fromEntries(
		Object.entries(CLOUD_PRESETS).map(([id, { label, provider, key, api_base, model, place }]) => [
			id,
			{
				label,
				provider,
				api_base,
				model,
				...(key ? { api_key_env: key } : { auth: "google" as const }),
				...(place === "region" ? { region: "us-east-1" } : place === "resource" ? { deployment: true } : {}),
			},
		]),
	),
};

export function fixedServiceConfig(spec: ServicePreset, keyName: string = spec.api_key_env) {
	return {
		provider: spec.provider,
		api_base: spec.api_base ?? getProvider(spec.provider).defaultApiBase,
		api_key_env: keyName,
		auth: "api_key" as const,
		model: spec.model ?? DEFAULT_MODELS_BY_PROVIDER[spec.provider] ?? "",
	};
}

export const CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
	"gpt-6.2-astra": 1_050_000,
	"gpt-6.2-sol": 1_050_000,
	"gpt-6.1-terra": 1_050_000,
	"gpt-6.1-sol": 500_000,
	"gpt-6-astra": 272_000,
	"gpt-6-sol": 272_000,
	"gpt-6-luna": 272_000,
	"gpt-5.6-sol": 272_000,
	"gpt-5.6-terra": 272_000,
	"gpt-5.6-luna": 272_000,
	"gpt-5.5": 400_000,
	"gpt-5.4": 400_000,
	"gpt-5.4-mini": 400_000,
	"claude-fable-5-2": 1_000_000,
	"claude-fable-5-1": 1_000_000,
	"claude-fable-5": 1_000_000,
	"claude-opus-5-5": 1_000_000,
	"claude-opus-5": 1_000_000,
	"claude-opus-4-8": 1_000_000,
	"claude-opus-4-7": 1_000_000,
	"claude-opus-4-6": 1_000_000,
	"claude-sonnet-4-6": 1_000_000,
	"claude-sonnet-5-5": 1_000_000,
	"claude-sonnet-5": 1_000_000,
	"claude-haiku-5-5": 1_000_000,
	"claude-haiku-4-5": 200_000,
	"claude-sonnet-4-5": 200_000,
	"claude-opus-4-5": 200_000,
	"gemini-4-neon": 1_048_576,
	"gemini-4-hydrogen": 1_048_576,
	"gemini-4-carbon": 1_048_576,
	"gemini-4-argon": 1_048_576,
	"gemini-3.8-flash": 1_048_576,
	"gemini-3.7-flash": 1_048_576,
	"gemini-3.6-flash": 1_048_576,
	"gemini-3.5-flash": 1_048_576,
	"gemini-3.5-flash-lite": 1_048_576,
	"gemini-3.1-flash-lite": 1_048_576,
	"gemini-3.1-pro-preview": 1_048_576,
	"gemini-2.5-pro": 1_048_576,
	"gemini-2.5-flash": 1_048_576,
	"deepseek-v4-pro": 1_048_576,
	"deepseek-flash": 1_048_576,
	"deepseek-v4.1-flash": 1_048_576,
	"deepseek-v4-flash": 1_048_576,
	"deepseek-chat": 128_000,
	"deepseek-reasoner": 128_000,
	"kimi-k3.1-pro": 1_048_576,
	"kimi-k3": 1_048_576,
	"kimi-k2.7-code": 262_144,
	"kimi-k2.6": 262_144,
	"qwen4-max": 1_000_000,
	"qwen3.8-max": 1_000_000,
	"qwen3.8-flash": 1_000_000,
	"glm-5.3": 1_048_576,
	"glm-5.3-flash": 1_048_576,
	"glm-5": 200_000,
	"glm-4.7": 200_000,
	"MiniMax-M3": 1_000_000,
	"MiniMax-M3.1-Flash": 1_048_576,
	"minimax-m3": 1_000_000,
	"minimax-m3.1-flash": 1_048_576,
	"mistral-large-4": 1_048_576,
	"mistral-large-4-0": 1_048_576,
	"devstral-2512": 262_144,
	"gpt-oss-120b": 131_072,
	"grok-4.7": 500_000,
	"grok-4.6": 500_000,
	"grok-4.5": 500_000,
	"grok-4": 256_000,
};

export class SettingsError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "SettingsError";
	}
}

export function sessionsRootDir(homeDir: string = freehandHome()): string {
	return join(homeDir, "sessions");
}

/** UI state belongs to the host, outside the model-editable session directory. */
export function sessionUiDirectory(sessionDir: string, area: "drafts" | "observations", homeDir?: string, create = false): string {
	const resolvedSession = resolve(sessionDir);
	const parent = dirname(resolvedSession);
	const home = homeDir ?? (basename(parent) === "sessions" ? dirname(parent) : freehandHome());
	const expectedSessions = resolve(sessionsRootDir(home));
	const realParent = (() => {
		try { return realpathSync(parent); } catch { return parent; }
	})();
	const realExpected = (() => {
		try { return realpathSync(expectedSessions); } catch { return expectedSessions; }
	})();
	const local = expectedSessions === parent || realExpected === realParent;
	const key = createHash("sha256").update(local ? basename(resolvedSession) : resolvedSession).digest("hex");
	let directory = home;
	for (const component of ["ui", area, key]) {
		directory = join(directory, component);
		if (create) {
			try { mkdirSync(directory, { mode: 0o700 }); }
			catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
		}
		if (!lstatSync(directory).isDirectory()) throw new Error("Invalid session UI directory.");
	}
	return directory;
}

export function sessionObservationDirectory(sessionDir: string, homeDir?: string, create = false): string {
	return sessionUiDirectory(sessionDir, "observations", homeDir, create);
}

export function settingsPath(homeDir: string = freehandHome()): string {
	return join(homeDir, "config.json");
}

export function atomicWriteJson(filePath: string, data: JsonValue): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, `${JSON.stringify(data, null, 1)}\n`, "utf8");
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, filePath);
	} finally {
		rmSync(tmp, { force: true });
	}
}

export function readSettings(homeDir: string = freehandHome()): MutableJsonObject {
	const file = settingsPath(homeDir);
	if (!existsSync(file)) {
		return {};
	}
	let rawText: string;
	try {
		rawText = readFileSync(file, "utf8");
	} catch (err) {
		throw new SettingsError(`${file} cannot be read (${err instanceof Error ? err.message : String(err)}).`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		throw new SettingsError(
			`${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}). Fix it, or move the file away to start from defaults.`,
		);
	}
	if (!isJsonObject(parsed)) {
		throw new SettingsError(`${file} must hold a JSON object ({...}).`);
	}
	try {
		parseCompactionSettings(parsed["compaction"]);
	} catch (err) {
		throw new SettingsError(`${file}: ${err instanceof Error ? err.message : String(err)}`);
	}
	return { ...parsed };
}

export function loadSettings(homeDir: string = freehandHome()): MutableJsonObject {
	try {
		return readSettings(homeDir);
	} catch {
		return {};
	}
}

export async function withSettingsLock<T>(
	fn: () => Promise<T> | T,
	homeDir: string = freehandHome(),
): Promise<T> {
	ensurePrivateHome(homeDir);
	return await withFileLock(join(homeDir, "config.lock"), async () => await fn());
}

export function writeSettings(data: JsonObject, homeDir: string = freehandHome()): void {
	ensurePrivateHome(homeDir);
	atomicWriteJson(settingsPath(homeDir), data);
}

export function applyProfileToTopLevel(data: MutableJsonObject, config: JsonObject): void {
	for (const key of CONNECTION_SETTINGS_KEYS) {
		delete data[key];
	}
	for (const key of CONNECTION_SETTINGS_KEYS) {
		if (Object.hasOwn(config, key) && config[key] !== undefined) {
			data[key] = structuredClone(config[key]);
		}
	}
	if (!gatewaySetting(data) && !isProviderName(data["provider"])) {
		data["provider"] = "openai-responses";
	}
}

export function syncConnection(data: MutableJsonObject): void {
	const cid = data["active_connection"];
	const profiles = data["connections"];
	if (typeof cid === "string" && cid && isJsonObject(profiles) && isJsonObject(profiles[cid])) {
		const profile = profiles[cid];
		const flat = extractConnectionConfig(data);
		if (Object.keys(flat).length === 0) return;
		const oldConfig = profile["config"];
		const baseConfig: MutableJsonObject = isJsonObject(oldConfig) ? { ...oldConfig } : {};
		if (hasConfiguredFlatConnection(flat)) {
			for (const key of CONNECTION_SETTINGS_KEYS) delete baseConfig[key];
		}
		const config: MutableJsonObject = { ...baseConfig, ...flat };
		const nextProfile: MutableJsonObject = { ...profile, config };
		if (
			Object.hasOwn(nextProfile, "models") &&
			(!isJsonObject(oldConfig) || !sameConnectionService(oldConfig, config))
		) {
			delete nextProfile["models"];
		}
		data["connections"] = {
			...profiles,
			[cid]: nextProfile,
		};
	}
}

interface StoredConnectionProfile extends JsonObject {
	readonly name: string;
	readonly config: JsonObject;
}

export interface ConnectionSwitchPlan {
	readonly connectionId: string | null;
	readonly profileConfig: MutableJsonObject;
	readonly nextSettings: MutableJsonObject;
}

export interface SwitchProviderTarget {
	readonly provider: ProviderName;
	readonly apiBase?: string | null;
	readonly apiKeyEnv?: string | null;
	readonly auth?: AuthMode;
	readonly model?: string | null;
	readonly overrideExistingModel?: boolean;
	readonly label?: string;
}

const FLAT_CONNECTION_IDENTITY_KEYS = [
	"provider",
	"gateway",
	"model",
	"api_base",
	"auth",
	"api_key_env",
	"request_extra",
	"model_options",
	"service_tier",
	"cache_control_mode",
] as const;

function extractConnectionConfig(settings: JsonObject): MutableJsonObject {
	const out: MutableJsonObject = {};
	for (const key of CONNECTION_SETTINGS_KEYS) {
		if (Object.hasOwn(settings, key) && settings[key] !== undefined) {
			out[key] = structuredClone(settings[key]);
		}
	}
	return out;
}

function hasConfiguredFlatConnection(flat: JsonObject): boolean {
	return FLAT_CONNECTION_IDENTITY_KEYS.some((key) => Object.hasOwn(flat, key) && flat[key] !== undefined);
}

/**
 * Resolve effective settings for reading/writing connection defaults.
 * Preserves flat-first precedence when top-level connection identity keys exist,
 * while hydrating saved `connections[active_connection].config` when top-level keys are absent.
 */
export function resolveActiveConnectionSettings(rawSettings: JsonObject): MutableJsonObject {
	const resolved: MutableJsonObject = { ...rawSettings };
	const flat = extractConnectionConfig(rawSettings);
	if (hasConfiguredFlatConnection(flat)) {
		return resolved;
	}
	const cid = rawSettings["active_connection"];
	const profiles = rawSettings["connections"];
	if (
		typeof cid === "string" &&
		cid &&
		isJsonObject(profiles) &&
		isJsonObject(profiles[cid]) &&
		isJsonObject(profiles[cid]["config"])
	) {
		const profileConfig = profiles[cid]["config"];
		for (const key of CONNECTION_SETTINGS_KEYS) {
			if (
				!Object.hasOwn(resolved, key) &&
				Object.hasOwn(profileConfig, key) &&
				profileConfig[key] !== undefined
			) {
				resolved[key] = structuredClone(profileConfig[key]);
			}
		}
	}
	return resolved;
}

function profileLabelForConfig(config: JsonObject): string {
	if (gatewaySetting(config)) return "Gateway";
	const [prov, base, env] = connectionIdentityBase(config);
	const cloud = cloudEndpoint(base, prov);
	if (cloud) return cloud.spec.label;
	for (const spec of Object.values(SERVICES)) {
		const specBase = normalizeEndpointUrl(spec.api_base ?? getProvider(spec.provider).defaultApiBase);
		if (spec.provider === prov && specBase === base && spec.api_key_env === env) {
			return spec.label;
		}
	}
	return "Current connection";
}

function generateProfileId(profiles: ReadonlyMap<string, StoredConnectionProfile>): string {
	let cid: string;
	do {
		cid = randomUUID().replaceAll("-", "").slice(0, 12);
	} while (profiles.has(cid));
	return cid;
}

function materializeConnectionProfiles(settings: JsonObject) {
	const profiles = new Map<string, StoredConnectionProfile>();
	const rawProfiles = settings["connections"];
	if (rawProfiles !== undefined) {
		if (!isJsonObject(rawProfiles) || Object.keys(rawProfiles).length > MAX_SAVED_CONNECTIONS) {
			throw new SettingsError("Invalid connection profiles.");
		}
		for (const [cid, entry] of Object.entries(rawProfiles)) {
			if (!isJsonObject(entry) || typeof entry["name"] !== "string" || !isJsonObject(entry["config"])) {
				throw new SettingsError("Each saved connection needs an ID, a name and a configuration object.");
			}
			profiles.set(cid, { ...entry, name: entry["name"], config: entry["config"] });
		}
	}
	let active = typeof settings["active_connection"] === "string" ? settings["active_connection"] : "";
	const existing = active ? profiles.get(active) : undefined;
	const flat = extractConnectionConfig(settings);
	if (!existing) {
		if (profiles.size >= MAX_SAVED_CONNECTIONS) {
			throw new SettingsError("Choose an active connection in config.json before adding another.");
		}
		active = profiles.has("current") ? generateProfileId(profiles) : "current";
		profiles.set(active, { name: profileLabelForConfig(flat), config: flat });
	} else if (Object.keys(flat).length > 0) {
		const config = { ...existing.config };
		if (hasConfiguredFlatConnection(flat)) {
			for (const key of CONNECTION_SETTINGS_KEYS) delete config[key];
		}
		const mergedConfig: MutableJsonObject = { ...config, ...flat };
		const profile: StoredConnectionProfile & MutableJsonObject = { ...existing, config: mergedConfig };
		if (!sameConnectionService(existing.config, mergedConfig)) delete profile["models"];
		profiles.set(active, profile);
	}
	return { active, profiles };
}

function validateTargetProfileConfig(profileConfig: JsonObject): void {
	const gw = gatewaySetting(profileConfig);
	if (profileConfig["auth"] !== undefined && !isAuthMode(profileConfig["auth"])) {
		throw new SettingsError(`Unsupported auth mode: ${String(profileConfig["auth"])}`);
	}
	if (gw !== null) {
		const model =
			typeof profileConfig["model"] === "string" && profileConfig["model"].trim()
				? profileConfig["model"].trim()
				: DEFAULT_SESSION_MODEL;
		const route = gatewayRoute(model, gw);
		try {
			parseAgentConfig({
				...structuredClone(profileConfig),
				...route,
				model,
				gateway: gw,
			});
		} catch (err) {
			throw err instanceof SettingsError ? err : new SettingsError(err instanceof Error ? err.message : String(err));
		}
		return;
	}
	if (profileConfig["provider"] !== undefined && !isProviderName(profileConfig["provider"])) {
		throw new SettingsError(`Unsupported provider: ${String(profileConfig["provider"])}`);
	}
	const provName: ProviderName = isProviderName(profileConfig["provider"]) ? profileConfig["provider"] : "openai-responses";
	const prov = getProvider(provName);
	const apiBase =
		typeof profileConfig["api_base"] === "string" && profileConfig["api_base"].trim()
			? profileConfig["api_base"].trim()
			: prov.defaultApiBase;
	if (!apiBase) {
		throw new SettingsError(`Provide an API base for ${provName} in a new session or use a configured gateway.`);
	}
	const model =
		(typeof profileConfig["model"] === "string" && profileConfig["model"].trim()
			? profileConfig["model"].trim()
			: null) ?? DEFAULT_MODELS_BY_PROVIDER[provName];
	if (!model) {
		throw new SettingsError("Choose a default model before using this connection.");
	}
	try {
		const parsed = parseAgentConfig({
			...structuredClone(profileConfig),
			provider: provName,
			api_base: apiBase,
			model,
		});
		validateCredentialTarget(parsed);
	} catch (err) {
		throw err instanceof SettingsError ? err : new SettingsError(err instanceof Error ? err.message : String(err));
	}
}

function connectionSwitchPlan(
	data: JsonObject,
	config: JsonObject,
	connectionId: string | null,
	profiles?: ReadonlyMap<string, StoredConnectionProfile>,
): ConnectionSwitchPlan {
	validateTargetProfileConfig(config);
	const nextSettings = structuredClone(data) as MutableJsonObject;
	applyProfileToTopLevel(nextSettings, config);
	if (connectionId !== null && profiles) {
		nextSettings["active_connection"] = connectionId;
		nextSettings["connections"] = structuredClone(Object.fromEntries(profiles));
	} else {
		delete nextSettings["active_connection"];
	}
	return { connectionId, profileConfig: structuredClone(config), nextSettings };
}

export function planActivateConnection(data: JsonObject, connectionId: string): ConnectionSwitchPlan {
	const rawProfiles = data["connections"];
	if (!connectionId || !isJsonObject(rawProfiles) || !Object.hasOwn(rawProfiles, connectionId)) {
		throw new SettingsError(`Connection ${connectionId || "(empty)"} not found.`);
	}
	const { profiles } = materializeConnectionProfiles(data);
	return connectionSwitchPlan(data, profiles.get(connectionId)!.config, connectionId, profiles);
}

export function planSwitchProviderProfile(data: JsonObject, target: SwitchProviderTarget): ConnectionSwitchPlan {
	if (!isProviderName(target.provider)) {
		throw new SettingsError(`Unsupported provider: ${String(target.provider)}`);
	}
	if (target.auth !== undefined && !isAuthMode(target.auth)) {
		throw new SettingsError(`Unsupported auth mode: ${String(target.auth)}`);
	}
	const provider = getProvider(target.provider);
	const apiBase = target.apiBase?.trim() || provider.defaultApiBase;
	const apiKeyEnv = target.auth === "google" ? null : resolveProviderKeyEnv({ provider: target.provider, api_base: apiBase, api_key_env: target.apiKeyEnv });
	const identity: JsonObject = {
		provider: target.provider,
		...(apiBase ? { api_base: apiBase } : {}),
		api_key_env: apiKeyEnv,
		auth: target.auth ?? "api_key",
	};
	const requestedModel = target.model?.trim() || null;
	const flat = extractConnectionConfig(data);
	const named = data["connections"] !== undefined;
	const flatMatches = sameConnectionService(flat, identity);
	const inherited: MutableJsonObject = {};
	if (!named) {
		for (const key of ["context_window", "max_output_tokens", "reasoning_effort"]) {
			if (flat[key] !== undefined) inherited[key] = flat[key];
		}
	}

	let profiles: Map<string, StoredConnectionProfile> | undefined;
	let connectionId: string | null = null;
	let existing: StoredConnectionProfile | undefined;
	let config: MutableJsonObject = { ...inherited, ...identity };
	if (named || (hasConfiguredFlatConnection(flat) && !flatMatches)) {
		const materialized = materializeConnectionProfiles(data);
		profiles = materialized.profiles;
		const { active } = materialized;
		const matchedId = sameConnectionService(profiles.get(active)!.config, identity)
			? active
			: Array.from(profiles).find(([, profile]) => sameConnectionService(profile.config, identity))?.[0];
		if (matchedId !== undefined) {
			connectionId = matchedId;
			existing = profiles.get(matchedId)!;
			config = { ...existing.config };
		} else {
			if (profiles.size >= MAX_SAVED_CONNECTIONS) {
				throw new SettingsError(`At most ${MAX_SAVED_CONNECTIONS} connections may be saved.`);
			}
			connectionId = generateProfileId(profiles);
		}
	} else if (flatMatches) {
		config = { ...flat, ...identity };
		delete config["gateway"];
	}

	const existingModel = typeof config["model"] === "string" ? config["model"].trim() || null : null;
	const model = (target.overrideExistingModel ? requestedModel : null)
		?? existingModel ?? requestedModel ?? DEFAULT_MODELS_BY_PROVIDER[target.provider];
	if (model) config["model"] = model;
	if (profiles && connectionId !== null) {
		const name = existing?.name ?? target.label ?? profileLabelForConfig(config);
		profiles.set(connectionId, { ...existing, name, config });
	}
	return connectionSwitchPlan(data, config, connectionId, profiles);
}

export async function saveSetting(
	key: string,
	value: JsonValue | undefined,
	homeDir: string = freehandHome(),
): Promise<void> {
	await withSettingsLock(() => {
		const raw = readSettings(homeDir);
		const data = CONNECTION_SETTINGS_KEYS.has(key) ? resolveActiveConnectionSettings(raw) : raw;
		if (value === undefined) {
			delete data[key];
		} else {
			data[key] = value;
		}
		syncConnection(data);
		writeSettings(data, homeDir);
	}, homeDir);
}

export interface LoginConnectionTarget {
	readonly id: string;
	readonly name: string;
	readonly config: JsonObject;
	readonly makeDefault: boolean;
}

export interface LoginConnectionPlan extends ConnectionSwitchPlan {
	readonly savedConnectionId: string;
}

function uniqueProfileId(preferred: string, profiles: ReadonlyMap<string, StoredConnectionProfile>): string {
	const clean = preferred
		.trim()
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
	if (clean && !profiles.has(clean)) return clean;
	const base = (clean || "connection").slice(0, 67);
	for (let n = 2; n <= MAX_SAVED_CONNECTIONS + 2; n += 1) {
		const candidate = `${base}-${n}`;
		if (!profiles.has(candidate)) return candidate;
	}
	return generateProfileId(profiles);
}

export function planSaveLoginConnection(data: JsonObject, target: LoginConnectionTarget): LoginConnectionPlan {
	validateTargetProfileConfig(target.config);
	const flat = extractConnectionConfig(data);
	const rawProfiles = data["connections"];
	if (rawProfiles !== undefined && (!isJsonObject(rawProfiles) || Object.keys(rawProfiles).length > MAX_SAVED_CONNECTIONS)) {
		throw new SettingsError("Invalid connection profiles.");
	}
	const hasRawProfiles = isJsonObject(rawProfiles) && Object.keys(rawProfiles).length > 0;
	const hadExisting = hasRawProfiles || Object.keys(flat).length > 0;
	let active = "";
	let profiles = new Map<string, StoredConnectionProfile>();
	if (hadExisting) {
		const materialized = materializeConnectionProfiles(data);
		active = materialized.active;
		profiles = materialized.profiles;
	}

	const activeProfile = active ? profiles.get(active) : undefined;
	const matchedId = activeProfile && sameConnectionService(activeProfile.config, target.config)
		? active
		: Array.from(profiles).find(([, profile]) => sameConnectionService(profile.config, target.config))?.[0];

	let targetId: string;
	let existing: StoredConnectionProfile | undefined;
	if (matchedId !== undefined) {
		targetId = matchedId;
		existing = profiles.get(matchedId)!;
	} else {
		if (profiles.size >= MAX_SAVED_CONNECTIONS) {
			throw new SettingsError(`At most ${MAX_SAVED_CONNECTIONS} connections may be saved.`);
		}
		targetId = uniqueProfileId(target.id, profiles);
	}

	const savedConfig: MutableJsonObject = existing
		? { ...structuredClone(existing.config), ...structuredClone(target.config) }
		: (structuredClone(target.config) as MutableJsonObject);
	const previousModel = existing?.config["model"];
	if (target.config["provider"] === "copilot" && target.config["model"] === DEFAULT_MODELS_BY_PROVIDER.copilot &&
		typeof previousModel === "string" && previousModel.trim()) {
		savedConfig["model"] = previousModel;
	}
	validateTargetProfileConfig(savedConfig);
	const parsed = parseAgentConfig(savedConfig);
	const previousModels = existing ? readSavedModelsArray(existing["models"]) : null;
	const models = cloudEndpoint(parsed.api_base, parsed.provider)
		? [...new Set([...(previousModels ?? []), parsed.model])]
		: previousModels;

	const nextProfile: StoredConnectionProfile & MutableJsonObject = {
		...(existing ? structuredClone(existing) : {}),
		name: existing?.name ?? target.name,
		config: savedConfig,
	};
	if (models !== null) {
		nextProfile["models"] = models;
	}
	profiles.set(targetId, nextProfile);

	const activateTarget = target.makeDefault || !hadExisting || active === targetId;
	if (activateTarget) {
		return {
			...connectionSwitchPlan(data, savedConfig, targetId, profiles),
			savedConnectionId: targetId,
		};
	}

	const nextSettings = structuredClone(data) as MutableJsonObject;
	nextSettings["active_connection"] = active;
	nextSettings["connections"] = structuredClone(Object.fromEntries(profiles));
	return {
		connectionId: active,
		profileConfig: structuredClone(profiles.get(active)!.config),
		nextSettings,
		savedConnectionId: targetId,
	};
}

export function saveLoginConnection(id: string, name: string, config: JsonObject, makeDefault: boolean, homeDir?: string): Promise<string>;
export function saveLoginConnection(
	id: string, name: string, config: JsonObject, makeDefault: boolean, homeDir: string,
	options: { readonly shouldCommit: () => boolean },
): Promise<string | null>;
export async function saveLoginConnection(
	id: string,
	name: string,
	config: JsonObject,
	makeDefault: boolean,
	homeDir: string = freehandHome(),
	options?: { readonly shouldCommit: () => boolean },
): Promise<string | null> {
	validateTargetProfileConfig(config);
	return await withSettingsLock(() => {
		if (options && !options.shouldCommit()) return null;
		const settings = readSettings(homeDir);
		const plan = planSaveLoginConnection(settings, { id, name, config, makeDefault });
		writeSettings(plan.nextSettings, homeDir);
		return plan.savedConnectionId;
	}, homeDir);
}

export function gatewaySetting(settings: JsonObject): JsonObject | null {
	const gw = settings["gateway"];
	return isJsonObject(gw) && typeof gw["api_base"] === "string" && gw["api_base"] ? gw : null;
}

export function gatewayRoute(model: string, gw: JsonObject): MutableJsonObject {
	const base = String(gw["api_base"] ?? "").replace(/\/+$/, "");
	const provider = model.includes("claude-") ? "anthropic" : model.includes("gemini-") ? "openai-chat" : "openai-responses";
	const anthropicBase = typeof gw["anthropic_api_base"] === "string" && gw["anthropic_api_base"]
		? gw["anthropic_api_base"]
		: base.replace(/\/v1$/, "");
	const api_base = provider === "anthropic" ? anthropicBase : base;
	const key = gw["api_key_env"];
	return {
		provider,
		api_base,
		auth: "api_key",
		api_key_env: resolveProviderKeyEnv({ provider, api_base, api_key_env: typeof key === "string" || key === null ? key : undefined }),
		...(isJsonObject(gw["accounts"]) ? { accounts: gw["accounts"] } : {}),
	};
}

function isAuthMode(value: unknown): value is AuthMode {
	return value === "google" || value === "auto" || value === "api_key" || value === "none" || value === "chatgpt";
}

export function effectiveAuthMode(config: JsonObject): AuthMode {
	return isAuthMode(config["auth"]) ? config["auth"] : "auto";
}

export function connectionIdentityBase(config: JsonObject): readonly [ProviderName, string, string] {
	const provName: ProviderName = isProviderName(config["provider"]) ? config["provider"] : "openai-responses";
	const prov = getProvider(provName);
	const base = normalizeEndpointUrl(
		typeof config["api_base"] === "string" && config["api_base"] ? config["api_base"] : prov.defaultApiBase,
	);
	const key = config["api_key_env"];
	const env = config["auth"] === "google" ? "" : resolveProviderKeyEnv({
		provider: provName, api_base: base, api_key_env: typeof key === "string" || key === null ? key : undefined,
	}) ?? "";
	return [provName, base, env];
}

function effectiveAccounts(raw: unknown): Map<string, string> {
	const out = new Map<string, string>();
	if (!isJsonObject(raw)) return out;
	for (const [prefix, account] of Object.entries(raw)) {
		if (!prefix || typeof account !== "string" || !account) continue;
		let shadowed = false;
		for (const existing of out.keys()) {
			if (prefix.startsWith(existing)) {
				shadowed = true;
				break;
			}
		}
		if (!shadowed) out.set(prefix, account);
	}
	return out;
}

export function sameGatewayIdentity(left: JsonObject, right: JsonObject): boolean {
	const leftBase = normalizeEndpointUrl(String(left["api_base"] ?? ""));
	const rightBase = normalizeEndpointUrl(String(right["api_base"] ?? ""));
	const leftAnthropic = normalizeEndpointUrl(String(gatewayRoute("claude-", left)["api_base"] ?? ""));
	const rightAnthropic = normalizeEndpointUrl(String(gatewayRoute("claude-", right)["api_base"] ?? ""));
	const leftEnv = typeof left["api_key_env"] === "string" ? left["api_key_env"] : "";
	const rightEnv = typeof right["api_key_env"] === "string" ? right["api_key_env"] : "";
	if (leftBase !== rightBase || leftAnthropic !== rightAnthropic || leftEnv !== rightEnv) return false;
	const leftAccounts = effectiveAccounts(left["accounts"]);
	const rightAccounts = effectiveAccounts(right["accounts"]);
	if (leftAccounts.size !== rightAccounts.size) return false;
	for (const [prefix, account] of leftAccounts) {
		if (rightAccounts.get(prefix) !== account) return false;
	}
	return true;
}

export function sameConnectionIdentity(sessionCfg: JsonObject, profileConfig: JsonObject): boolean {
	const sessionGw = gatewaySetting(sessionCfg);
	const profileGw = gatewaySetting(profileConfig);
	if ((sessionGw !== null) !== (profileGw !== null)) return false;
	if (sessionGw !== null && profileGw !== null) {
		if (!sameGatewayIdentity(sessionGw, profileGw)) return false;
		const sessionModel =
			typeof sessionCfg["model"] === "string" && sessionCfg["model"] ? sessionCfg["model"] : DEFAULT_SESSION_MODEL;
		const expected: JsonObject = {
			...profileConfig,
			model: sessionModel,
			...gatewayRoute(sessionModel, sessionGw),
			gateway: sessionGw,
		};
		const [sProv, sBase, sEnv] = connectionIdentityBase(sessionCfg);
		const [eProv, eBase, eEnv] = connectionIdentityBase(expected);
		return (
			sProv === eProv &&
			sBase === eBase &&
			sEnv === eEnv &&
			effectiveAuthMode(sessionCfg) === effectiveAuthMode(expected)
		);
	}
	const [sProv, sBase, sEnv] = connectionIdentityBase(sessionCfg);
	const [pProv, pBase, pEnv] = connectionIdentityBase(profileConfig);
	return (
		sProv === pProv &&
		sBase === pBase &&
		sEnv === pEnv &&
		effectiveAuthMode(sessionCfg) === effectiveAuthMode(profileConfig)
	);
}

export function sameConnectionService(left: JsonObject, right: JsonObject): boolean {
	const leftGw = gatewaySetting(left);
	const rightGw = gatewaySetting(right);
	if ((leftGw !== null) !== (rightGw !== null)) return false;
	if (leftGw !== null && rightGw !== null) return sameGatewayIdentity(leftGw, rightGw);
	const leftProvider = left["provider"] === undefined ? "openai-responses" : left["provider"];
	const rightProvider = right["provider"] === undefined ? "openai-responses" : right["provider"];
	if (leftProvider !== rightProvider) return false;
	return sameConnectionIdentity(left, right);
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function cleanSavedModels(models: unknown): string[] {
	if (!Array.isArray(models)) {
		throw new Error("models is a list of model IDs.");
	}
	const clean: string[] = [];
	const seen = new Set<string>();
	for (const item of models) {
		if (typeof item !== "string") {
			throw new Error("models is a list of model IDs.");
		}
		const name = item.trim();
		if (!name) continue;
		if (name.length > 1000) {
			throw new Error(`Each model ID is 1-1000 characters (got ${name.length}).`);
		}
		if (CONTROL_CHAR_RE.test(name)) {
			throw new Error("Each model ID must be a single line without control characters.");
		}
		if (!seen.has(name)) {
			seen.add(name);
			clean.push(name);
		}
	}
	if (clean.length > 1000) {
		throw new Error(`models is a list of up to 1000 model IDs (got ${clean.length}).`);
	}
	const serializedLen = JSON.stringify(clean).length;
	if (serializedLen > 100_000) {
		throw new Error(`models is a list whose JSON is up to 100000 characters (got ${serializedLen}).`);
	}
	return clean;
}

export function readSavedModelsArray(raw: unknown): string[] | null {
	if (!Array.isArray(raw) || raw.length === 0) return null;
	if (!raw.every((item): item is string => typeof item === "string" && item.trim().length > 0)) {
		return null;
	}
	try {
		const cleaned = cleanSavedModels(raw);
		return cleaned.length > 0 ? cleaned : null;
	} catch {
		return null;
	}
}

export function savedModelsForConfig(
	cfg: JsonObject,
	homeDir: string = freehandHome(),
	rawSettings?: JsonObject,
): string[] | null {
	const settings = rawSettings ?? loadSettings(homeDir);
	const cid = typeof cfg["connection_id"] === "string" ? cfg["connection_id"] : "";
	const profiles = settings["connections"];
	if (!cid || !isJsonObject(profiles)) return null;
	const profile = profiles[cid];
	if (!isJsonObject(profile)) return null;
	const models = readSavedModelsArray(profile["models"]);
	if (!models) return null;
	const profileConfig = profile["config"];
	if (!isJsonObject(profileConfig)) return null;
	if (!sameConnectionIdentity(cfg, profileConfig)) return null;
	return [...models];
}

export function sessionMatchesActiveConnection(
	sessionCfg: JsonObject,
	rawSettings?: JsonObject,
	homeDir: string = freehandHome(),
): boolean {
	const settings = rawSettings ?? loadSettings(homeDir);
	const sessionCid = typeof sessionCfg["connection_id"] === "string" ? sessionCfg["connection_id"] : "";
	if (!sessionCid) return false;
	const profiles = settings["connections"];
	const activeCid = typeof settings["active_connection"] === "string" && settings["active_connection"]
		? settings["active_connection"]
		: "current";
	if (sessionCid !== activeCid) return false;
	if (isJsonObject(profiles) && isJsonObject(profiles[activeCid]) && isJsonObject(profiles[activeCid]["config"])) {
		return sameConnectionIdentity(sessionCfg, profiles[activeCid]["config"]);
	}
	return sameConnectionIdentity(sessionCfg, settings);
}

export function effectiveApiBase(config: JsonObject, model?: string | null): string {
	if (typeof config["api_base"] === "string" && config["api_base"].trim()) {
		return config["api_base"];
	}
	const gw = gatewaySetting(config);
	if (gw) {
		const route = gatewayRoute(String(model ?? config["model"] ?? DEFAULT_SESSION_MODEL), gw);
		return typeof route["api_base"] === "string" ? route["api_base"] : "";
	}
	const provName: ProviderName = isProviderName(config["provider"]) ? config["provider"] : "openai-responses";
	return getProvider(provName).defaultApiBase;
}

export function modelEfforts(
	config: JsonObject,
	model?: string | null,
	homeDir: string = freehandHome(),
): CanonicalEffort[] {
	const name = String(model !== undefined && model !== null ? model : (config["model"] ?? "")).trim();
	if (config["provider"] === "copilot" && name === "auto") {
		return [...DEFAULT_EFFORTS];
	}
	const apiBase = effectiveApiBase(config, name);
	const cached = cleanEffortsTable(readModelsCache(homeDir)["efforts"]);
	const found = lookupEffortsFromTables([cached, bundledModelEfforts()], apiBase, name);
	return found === null ? [...DEFAULT_EFFORTS] : found;
}

function isReasoningEffortValue(value: unknown): value is ReasoningEffort {
	return (
		value === "none" ||
		value === "off" ||
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
	);
}

export function fitEffort(effort: unknown, offered: readonly CanonicalEffort[]): ReasoningEffort {
	if (offered.length === 0) {
		return isReasoningEffortValue(effort) ? effort : DEFAULT_CONFIG.reasoning_effort;
	}
	const canonical = effort === "off" ? "none" : effort;
	if (typeof canonical === "string" && (offered as readonly string[]).includes(canonical)) {
		return canonical as CanonicalEffort;
	}
	const at =
		typeof canonical === "string" && (EFFORT_LEVELS as readonly string[]).includes(canonical)
			? EFFORT_LEVELS.indexOf(canonical as CanonicalEffort)
			: EFFORT_LEVELS.indexOf(DEFAULT_CONFIG.reasoning_effort as CanonicalEffort);
	const on = offered.filter((e) => e !== "none");
	const choices = on.length > 0 ? on : offered;
	let best = choices[0]!;
	let bestDist = Math.abs(EFFORT_LEVELS.indexOf(best) - at);
	let bestIdx = EFFORT_LEVELS.indexOf(best);
	for (let i = 1; i < choices.length; i += 1) {
		const candidate = choices[i]!;
		const idx = EFFORT_LEVELS.indexOf(candidate);
		const dist = Math.abs(idx - at);
		if (dist < bestDist || (dist === bestDist && idx > bestIdx)) {
			best = candidate;
			bestDist = dist;
			bestIdx = idx;
		}
	}
	return best;
}

export function normalizeEffortInput(raw: string, offered?: readonly CanonicalEffort[]): CanonicalEffort | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return null;
	if (trimmed === "off") return "none";
	if (trimmed === "on" && offered && offered.length === 2 && offered[0] === "none" && offered[1] === "high") {
		return "high";
	}
	if ((EFFORT_LEVELS as readonly string[]).includes(trimmed)) {
		return trimmed as CanonicalEffort;
	}
	return null;
}

export function effortLabel(
	effort: unknown,
	offered: readonly CanonicalEffort[],
	style: "cli" | "ui" = "cli",
): string {
	const val = effort === "off" ? "none" : String(effort ?? "");
	const isToggle = offered.length === 2 && offered[0] === "none" && offered[1] === "high";
	if (style === "ui") {
		if (val === "none") return "Off";
		if (val === "high" && isToggle) return "On";
		if (val === "xhigh") return "Extra high";
		return val ? `${val[0]!.toUpperCase()}${val.slice(1)}` : "";
	}
	if (val === "none") return "off";
	if (val === "high" && isToggle) return "on";
	return val;
}

export function effortsText(offered: readonly CanonicalEffort[], style: "cli" | "ui" = "cli"): string {
	const names = offered.map((e) => effortLabel(e, offered, style));
	if (names.length === 0) return "";
	if (style === "ui") return names.join(", ");
	if (names.length === 1) return names[0]!;
	return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

export function readModelsCache(homeDir: string = freehandHome()): JsonObject {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(homeDir, "models.json"), "utf8"));
		return isJsonObject(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function modelsCacheStale(homeDir: string = freehandHome()): boolean {
	const fetched = readModelsCache(homeDir)["fetched"];
	return Date.now() / 1000 - (typeof fetched === "number" ? fetched : 0) > MODELS_TTL_S;
}

export function contextWindowForModel(model: string, homeDir: string = freehandHome()): number | null {
	const models = readModelsCache(homeDir)["models"];
	if (isJsonObject(models) && isJsonObject(models[model])) {
		const cw = models[model]["context_window"];
		if (typeof cw === "number" && cw > 0) return cw;
	}
	const bm = baseModel(model);
	const curated = CONTEXT_WINDOWS[model] ?? CONTEXT_WINDOWS[bm] ?? CONTEXT_WINDOWS[bm.toLowerCase()];
	if (curated !== undefined) return curated;
	return lookupModelMetadata(model)?.context_window ?? null;
}

const MAX_REMOTE_REDIRECTS = 5;

export function normalizeEndpointUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		const pathname = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`;
	} catch {
		return trimmed.replace(/\/+$/, "");
	}
}

function redactUrlForError(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		const authPrefix = parsed.username || parsed.password ? "[redacted]@" : "";
		return `${parsed.protocol}//${authPrefix}${parsed.host}${parsed.pathname}`;
	} catch {
		return rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
	}
}

async function fetchWithOriginIsolation(
	url: string,
	headers: Readonly<Record<string, string>>,
	timeoutMs: number,
	options?: { readonly blockCrossOriginRedirects?: boolean },
): Promise<Response> {
	const initialUrl = new URL(url);
	let currentUrl = initialUrl;
	const currentHeaders: Record<string, string> = { ...headers };
	const signal = AbortSignal.timeout(timeoutMs);

	for (let hop = 0; hop <= MAX_REMOTE_REDIRECTS; hop += 1) {
		const resp = await proxyFetch(currentUrl.href, {
			headers: withDefaultUserAgent(currentHeaders),
			signal,
			redirect: "manual",
		});
		if (resp.status !== 301 && resp.status !== 302 && resp.status !== 303 && resp.status !== 307 && resp.status !== 308) {
			return resp;
		}
		const location = resp.headers.get("location");
		if (!location) {
			return resp;
		}
		await resp.body?.cancel();
		if (hop === MAX_REMOTE_REDIRECTS) {
			throw new Error("Too many redirects while listing models.");
		}
		const nextUrl = new URL(location, currentUrl);
		if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
			throw new Error("Unsupported redirect protocol.");
		}
		if (nextUrl.username || nextUrl.password) {
			throw new Error("Redirect containing embedded credentials was blocked.");
		}
		if (nextUrl.origin !== initialUrl.origin) {
			if (options?.blockCrossOriginRedirects) {
				throw new Error("Redirect to a different origin was blocked during connection check.");
			}
			for (const key of Object.keys(currentHeaders)) {
				const lower = key.toLowerCase();
				if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key" || lower === "cookie") {
					delete currentHeaders[key];
				}
			}
		}
		currentUrl = nextUrl;
	}
	throw new Error("Too many redirects while listing models.");
}

async function fetchJsonObject(
	url: string,
	token: string | null,
	timeoutMs: number,
	useGoogApiKey: boolean = false,
): Promise<JsonObject> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (token) {
		if (useGoogApiKey) headers["x-goog-api-key"] = token;
		else headers["Authorization"] = `Bearer ${token}`;
	}
	const resp = await fetchWithOriginIsolation(url, headers, timeoutMs, {
		blockCrossOriginRedirects: Boolean(token),
	});
	if (!resp.ok) {
		await resp.body?.cancel();
		throw new Error(`HTTP ${resp.status} from ${redactUrlForError(url)}`);
	}
	const parsed: unknown = await resp.json();
	return isJsonObject(parsed) ? parsed : {};
}

function appendModelsPath(apiBase: string, suffix: "/models" | "/v1/models"): string {
	try {
		const parsed = new URL(apiBase);
		const trimmedPath = parsed.pathname.replace(/\/+$/, "");
		parsed.pathname = suffix === "/v1/models" && trimmedPath.endsWith("/v1")
			? `${trimmedPath}/models`
			: `${trimmedPath}${suffix}`;
		return parsed.href;
	} catch {
		const base = apiBase.replace(/\/+$/, "");
		return suffix === "/v1/models" && base.endsWith("/v1") ? `${base}/models` : `${base}${suffix}`;
	}
}

export async function listRemoteModels(
	token: string | null,
	apiBase: string,
	timeoutMs: number = 15_000,
	provider?: ProviderName,
): Promise<Array<{ readonly slug: string; readonly name: string; readonly context_window?: number }>> {
	if (provider === "copilot") {
		if (normalizeEndpointUrl(apiBase) !== COPILOT_ENDPOINT) throw new Error("GitHub Copilot uses its SDK endpoint.");
		return copilotModels(freehandHome());
	}
	const route = provider ? cloudEndpoint(apiBase, provider) : null;
	if (route && !hasCloudModelCatalog(route.service)) {
		throw new Error(cloudCatalogMessage(route.spec.label));
	}
	const trimmedBase = apiBase.replace(/\/+$/, "");
	const isNativeGemini =
		provider === "gemini" ||
		(provider === undefined && trimmedBase.includes("generativelanguage.googleapis.com") && !trimmedBase.endsWith("/openai"));
	const data = await fetchJsonObject(appendModelsPath(apiBase, "/models"), token, timeoutMs, isNativeGemini);
	const models = data["models"];
	const rawList =
		Array.isArray(models) && models.length > 0 &&
		models.every((item) => isJsonObject(item) && typeof item["slug"] === "string")
			? models
			: Array.isArray(data["data"])
				? data["data"]
				// Native Gemini has its own name-based schema rather than an OpenAI data list.
				: isNativeGemini && Array.isArray(models)
					? models
					: [];
	const out: Array<{ slug: string; name: string; context_window?: number }> = [];
	for (const item of rawList) {
		if (!isJsonObject(item)) continue;
		const slug =
			typeof item["slug"] === "string"
				? item["slug"]
				: typeof item["id"] === "string"
					? item["id"]
					: isNativeGemini && typeof item["name"] === "string"
						? item["name"].replace(/^models\//, "")
						: "";
		if (!slug) continue;
		const name =
			typeof item["display_name"] === "string"
				? item["display_name"]
				: typeof item["displayName"] === "string"
					? item["displayName"]
					: typeof item["name"] === "string" && !isNativeGemini
						? item["name"]
						: slug;
		const topProvider = item["top_provider"];
		const meta = item["meta"];
		const cw = [
			item["context_window"],
			item["context_length"],
			item["max_model_len"],
			item["input_token_limit"],
			item["inputTokenLimit"],
			isJsonObject(topProvider) ? topProvider["context_length"] : undefined,
			isJsonObject(meta) ? meta["n_ctx"] : undefined,
		].find((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
		out.push({ slug, name, ...(cw !== undefined ? { context_window: cw } : {}) });
	}
	return out;
}

export interface RemoteModelSummary {
	readonly slug: string;
	readonly display_name: string;
	readonly context_window?: number;
}

export async function probeRemoteModels(options: {
	readonly homeDir?: string;
	readonly token: string | null;
	readonly apiBase: string;
	readonly provider?: ProviderName;
	readonly timeoutMs?: number;
}): Promise<RemoteModelSummary[]> {
	const provName = options.provider ?? "openai-responses";
	if (provName === "copilot") {
		if (normalizeEndpointUrl(options.apiBase) !== COPILOT_ENDPOINT) {
			throw new Error("GitHub Copilot uses its SDK endpoint.");
		}
		const list = await copilotModels(options.homeDir ?? freehandHome());
		return list.map(({ slug, name }) => ({ slug, display_name: name }));
	}
	const route = cloudEndpoint(options.apiBase, provName);
	if (route && !hasCloudModelCatalog(route.service)) {
		throw new Error(cloudCatalogMessage(route.spec.label));
	}
	const timeoutMs = options.timeoutMs ?? 15_000;
	if (provName === "anthropic") {
		const url = appendModelsPath(options.apiBase, "/v1/models");
		const headers: Record<string, string> = {
			"anthropic-version": "2023-06-01",
		};
		if (options.token) {
			headers["x-api-key"] = options.token;
		}
		const resp = await fetchWithOriginIsolation(url, headers, timeoutMs, {
			blockCrossOriginRedirects: Boolean(options.token),
		});
		if (!resp.ok) {
			await resp.body?.cancel();
			throw new Error(`HTTP ${resp.status} listing Anthropic models`);
		}
		const data: unknown = await resp.json();
		const arr = isJsonObject(data) && Array.isArray(data["data"]) ? data["data"] : [];
		const fetchedList: RemoteModelSummary[] = [];
		for (const m of arr) {
			if (isJsonObject(m) && typeof m["id"] === "string") {
				const maxIn = m["max_input_tokens"];
				fetchedList.push({
					slug: m["id"],
					display_name: typeof m["display_name"] === "string" ? m["display_name"] : m["id"],
					...(typeof maxIn === "number" ? { context_window: maxIn } : {}),
				});
			}
		}
		return fetchedList;
	}
	const listed = await listRemoteModels(options.token, options.apiBase, timeoutMs, provName);
	return listed.map((m) => ({
		slug: m.slug,
		display_name: m.name,
		...(m.context_window !== undefined ? { context_window: m.context_window } : {}),
	}));
}

export async function refreshModelsCache(options: {
	readonly token: string | null;
	readonly apiBase: string;
	readonly provider?: ProviderName;
	readonly homeDir?: string;
	readonly timeoutMs?: number;
}): Promise<RemoteModelSummary[]> {
	const homeDir = options.homeDir ?? freehandHome();
	const fetchedList = await probeRemoteModels({
		homeDir,
		token: options.token,
		apiBase: options.apiBase,
		...(options.provider !== undefined ? { provider: options.provider } : {}),
		...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
	});

	await withSettingsLock(() => {
		const existing = readModelsCache(homeDir);
		const known: MutableJsonObject = isJsonObject(existing["models"]) ? { ...existing["models"] } : {};
		for (const item of fetchedList) {
			const prevVal = known[item.slug];
			const prev: JsonObject = isJsonObject(prevVal) ? prevVal : {};
			const offline = lookupModelMetadata(item.slug);
			const cw = item.context_window ?? (typeof prev["context_window"] === "number" ? prev["context_window"] : offline?.context_window);
			const maxOut = typeof prev["max_output_tokens"] === "number" ? prev["max_output_tokens"] : offline?.max_output_tokens;
			const modalities = Array.isArray(prev["input_modalities"]) ? prev["input_modalities"] : offline?.input_modalities;
			const reasoning = typeof prev["reasoning"] === "boolean" ? prev["reasoning"] : offline?.reasoning;
			known[item.slug] = {
				...prev,
				display_name: item.display_name,
				...(cw !== undefined ? { context_window: cw } : {}),
				...(maxOut !== undefined ? { max_output_tokens: maxOut } : {}),
				...(modalities !== undefined ? { input_modalities: [...modalities] } : {}),
				...(reasoning !== undefined ? { reasoning } : {}),
			};
		}
		const nextCache: MutableJsonObject = {
			fetched: Date.now() / 1000,
			models: known,
		};
		if (typeof existing["catalog_synced"] === "number") {
			nextCache["catalog_synced"] = existing["catalog_synced"];
		}
		if (isJsonObject(existing["efforts"]) && Object.keys(existing["efforts"]).length > 0) {
			nextCache["efforts"] = existing["efforts"];
		}
		atomicWriteJson(join(homeDir, "models.json"), nextCache);
	}, homeDir);

	return fetchedList;
}

export function cloudCatalogMessage(label: string): string {
	return `${label} has no model-list endpoint. Choose a configured model or enter its ID. Deployment access is verified on the first request.`;
}

export interface ConnectionProbeResult {
	readonly ok: boolean;
	readonly count: number;
	readonly error?: string;
}

export function safeProbeError(err: unknown, secrets: readonly (string | null | undefined)[] = []): string {
	const raw = err instanceof Error ? err.message : String(err);
	let scrubbed = raw.replace(/\s+/g, " ").trim();
	for (const candidate of secrets) {
		const secret = candidate?.trim();
		if (!secret) continue;
		scrubbed = scrubbed.replaceAll(secret, "[redacted]");
		const encoded = encodeURIComponent(secret);
		if (encoded && encoded !== secret) {
			scrubbed = scrubbed.replaceAll(encoded, "[redacted]");
		}
	}
	scrubbed = scrubbed.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactUrlForError(match));
	if (/abort|timeout/i.test(scrubbed)) return "Request timed out while listing models.";
	const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(scrubbed);
	if (httpMatch) {
		const code = Number(httpMatch[1]);
		if (code === 401 || code === 403) return `Authentication rejected (HTTP ${code}).`;
		if (code === 404) return "Model list endpoint not found (HTTP 404).";
		return `Service returned HTTP ${code}.`;
	}
	return scrubbed.length > 140 ? `${scrubbed.slice(0, 139)}…` : (scrubbed || "Connection check failed.");
}

export async function probeConnectionModels(options?: {
	readonly homeDir?: string;
	readonly timeoutMs?: number;
	readonly writeCache?: boolean;
}): Promise<ConnectionProbeResult> {
	const homeDir = options?.homeDir ?? freehandHome();
	const timeoutMs = options?.timeoutMs ?? 5_000;
	const cfg = resolveActiveConnectionSettings(loadSettings(homeDir));
	const gw = gatewaySetting(cfg);
	const routed = gw
		? { ...cfg, ...gatewayRoute(String(cfg["model"] ?? DEFAULT_SESSION_MODEL), gw) }
		: cfg;
	const rawProv = routed["provider"];
	const provName: ProviderName = isProviderName(rawProv) ? rawProv : "openai-responses";
	const prov = getProvider(provName);
	const apiBase = typeof routed["api_base"] === "string" && routed["api_base"] ? routed["api_base"] : prov.defaultApiBase;
	const parsed = parseAgentConfig({ ...routed, provider: provName, api_base: apiBase });
	let token: string | null = null;
	try {
		const route = cloudEndpoint(apiBase, provName);
		validateCredentialTarget(parsed);
		if (route && !hasCloudModelCatalog(route.service)) {
			return { ok: false, count: 0, error: cloudCatalogMessage(route.spec.label) };
		}
		token = (
			await resolveConnectionCredentials(parsed, new AuthStore(homeDir), {
				signal: AbortSignal.timeout(timeoutMs),
			})
		).token;
		const listed =
			options?.writeCache === false
				? await probeRemoteModels({ token, apiBase, provider: provName, homeDir, timeoutMs })
				: await refreshModelsCache({
						token,
						apiBase,
						provider: provName,
						homeDir,
						timeoutMs,
					});
		return { ok: true, count: listed.length };
	} catch (err) {
		return { ok: false, count: 0, error: safeProbeError(err, [token]) };
	}
}

export async function syncModelCatalog(options?: {
	readonly url?: string | null;
	readonly timeoutMs?: number;
	readonly homeDir?: string;
}): Promise<number> {
	const homeDir = options?.homeDir ?? freehandHome();
	const settings = loadSettings(homeDir);
	const target =
		options?.url !== undefined
			? options.url
			: settings["model_catalog_url"] === null
				? null
				: typeof settings["model_catalog_url"] === "string"
					? settings["model_catalog_url"]
					: DEFAULT_CATALOG_URL;
	if (!target) return 0;

	const raw = await fetchJsonObject(target, null, options?.timeoutMs ?? 15_000);
	const updates: Record<string, JsonObject> = {};
	const efforts = buildModelEffortsCatalog(raw);

	for (const prov of Object.values(raw)) {
		if (!isJsonObject(prov) || !isJsonObject(prov["models"])) continue;
		for (const [slug, info] of Object.entries(prov["models"])) {
			if (!isJsonObject(info)) continue;
			const entry: MutableJsonObject = {};
			if (typeof info["name"] === "string" && info["name"]) {
				entry["display_name"] = info["name"];
			}
			if (isJsonObject(info["limit"]) && typeof info["limit"]["context"] === "number" && info["limit"]["context"] > 0) {
				entry["context_window"] = Math.trunc(info["limit"]["context"]);
			}
			if (
				isJsonObject(info["cost"]) &&
				typeof info["cost"]["input"] === "number" &&
				typeof info["cost"]["output"] === "number"
			) {
				const inp = info["cost"]["input"] / 1e6;
				const out = info["cost"]["output"] / 1e6;
				const cr = (typeof info["cost"]["cache_read"] === "number" ? info["cost"]["cache_read"] : 0) / 1e6;
				const cw = typeof info["cost"]["cache_write"] === "number" ? info["cost"]["cache_write"] / 1e6 : inp;
				entry["pricing"] = { input: inp, cached_input: cr, cache_write: cw, output: out };
			}
			if (Object.keys(entry).length > 0) {
				updates[slug] = entry;
				const shortSlug = slug.split("/").at(-1);
				if (shortSlug) updates[shortSlug] = entry;
			}
		}
	}

	const count = Object.keys(updates).length;
	const hasEfforts = Object.keys(efforts).length > 0;
	if (count === 0 && !hasEfforts) return 0;

	await withSettingsLock(() => {
		const cache = readModelsCache(homeDir);
		const known: MutableJsonObject = isJsonObject(cache["models"]) ? { ...cache["models"] } : {};
		for (const [slug, entry] of Object.entries(updates)) {
			const prevVal = known[slug];
			const prev: JsonObject = isJsonObject(prevVal) ? prevVal : {};
			known[slug] = { ...prev, ...entry };
		}
		const prevEfforts = isJsonObject(cache["efforts"]) ? cache["efforts"] : {};
		atomicWriteJson(join(homeDir, "models.json"), {
			fetched: Date.now() / 1000,
			catalog_synced: Date.now() / 1000,
			models: known,
			efforts: hasEfforts ? efforts : prevEfforts,
		});
	}, homeDir);

	return count;
}

export function credentialsProblem(cfg: JsonObject, homeDir: string = freehandHome()): string | null {
	const provName: ProviderName = isProviderName(cfg["provider"]) ? cfg["provider"] : "openai-responses";
	const prov = getProvider(provName);
	const mode = typeof cfg["auth"] === "string" ? cfg["auth"] : "auto";
	try {
		const parsed = parseAgentConfig(cfg);
		validateCredentialTarget(parsed);
		if (provName === "copilot") {
			if (mode !== "auto" || (cfg["api_base"] && normalizeEndpointUrl(String(cfg["api_base"])) !== COPILOT_ENDPOINT)) {
				return "GitHub Copilot uses its SDK account and endpoint.";
			}
			return copilotAvailable(homeDir) ? null : copilotInstallHint(homeDir);
		}
		const route = cloudEndpoint(parsed.api_base, provName);
		if (mode === "google") return null;
		if (route?.spec.key && mode === "api_key") {
			return connectionApiKey(parsed, new AuthStore(homeDir))
				? null
				: `No key for ${route.spec.label}. Run fht login ${route.service} or set ${route.spec.key}.`;
		}
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	const [, , envName] = connectionIdentityBase(cfg);
	if (mode === "none" || provName === "openai-chat") {
		return null;
	}
	const base = (typeof cfg["api_base"] === "string" && cfg["api_base"] ? cfg["api_base"] : prov.defaultApiBase).replace(
		/\/+$/,
		"",
	);
	if (base !== prov.defaultApiBase.replace(/\/+$/, "")) {
		return null;
	}
	const store = new AuthStore(homeDir);
	if (provName === "openai-responses" && (mode === "auto" || mode === "chatgpt") && store.hasLogin()) {
		return null;
	}
	if ((mode === "auto" || mode === "api_key") && store.resolveApiKey(envName)) {
		return null;
	}
	if (!envName && mode !== "chatgpt") {
		return 'No API key is configured. Pass --api-key-env <VAR> or set "api_key_env" in config.json.';
	}
	if (provName === "anthropic") {
		return (
			`No Anthropic API key. Save one with \`freehandts login anthropic\`, or set ${envName}.\n` +
			"(Claude subscriptions cannot be used; Claude models need an API key.)"
		);
	}
	if (provName === "gemini") {
		return `No Gemini API key. Save one with \`freehandts login gemini-native\`, or set ${envName}.`;
	}
	if (mode === "chatgpt") {
		return "Not signed in with ChatGPT. Run `freehandts login`.";
	}
	return (
		"Not signed in. Set up FreeHandTS with one of these commands:\n" +
		"  freehandts login             sign in with ChatGPT (uses your Plus or Pro plan)\n" +
		`  freehandts login openai      save an OpenAI API key (or set ${envName})\n` +
		"  freehandts login anthropic   save an Anthropic API key and use Claude models"
	);
}

export function gitRoot(cwd: string): string | null {
	try {
		const out = execFileSync("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out ? resolve(out) : null;
	} catch {
		return null;
	}
}

export function projectKey(cwd: string): string {
	const resolved = resolve(cwd);
	return gitRoot(resolved) ?? resolved;
}

export function folderTrust(cwd: string, homeDir: string = freehandHome()): boolean | null {
	const projects = loadSettings(homeDir)["projects"];
	if (!isJsonObject(projects)) return null;
	const level = projects[projectKey(cwd)];
	if (level === "trusted") return true;
	if (level === "untrusted") return false;
	return null;
}

export async function setFolderTrust(
	cwd: string,
	trusted: boolean,
	homeDir: string = freehandHome(),
): Promise<void> {
	await withSettingsLock(() => {
		const data = readSettings(homeDir);
		const projects: MutableJsonObject = isJsonObject(data["projects"]) ? { ...data["projects"] } : {};
		projects[projectKey(cwd)] = trusted ? "trusted" : "untrusted";
		data["projects"] = projects;
		writeSettings(data, homeDir);
	}, homeDir);
}

export function projectInstructionFiles(cwd: string): string[] {
	const resolved = resolve(cwd);
	const root = gitRoot(resolved) ?? resolved;
	const dirs: string[] = [];
	let cur = resolved;
	while (true) {
		dirs.push(cur);
		if (cur === root) break;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	dirs.reverse();
	const found: string[] = [];
	for (const d of dirs) {
		for (const name of PROJECT_INSTRUCTION_FILENAMES) {
			const candidate = join(d, name);
			if (existsSync(candidate) && statSync(candidate).isFile()) {
				found.push(candidate);
				break;
			}
		}
	}
	return found;
}

export function environmentSummary(
	cwd: string,
	options?: { readonly sandbox?: SandboxMode | SandboxConfig },
): string {
	const today = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
	const sandbox = options?.sandbox;
	const mode: SandboxMode = typeof sandbox === "string" ? sandbox : (sandbox?.mode ?? "host");
	if (mode === "docker") {
		const resolved = resolve(cwd);
		const mounts = dockerBindMounts(resolved, null);
		const image = typeof sandbox === "object" ? sandbox.dockerImage : undefined;
		const container = dockerImageEnvironment(image);
		const lines = [
			`cwd: ${mounts.workdir}`,
			`os: ${container.os} (${container.arch})`,
			`shell: ${container.shell} (commands run in bash -lc)`,
			`date: ${today}`,
		];
		const root = gitRoot(cwd);
		if (root) {
			const containerRoot = process.platform === "win32" ? (root === resolved ? mounts.workdir : null) : root;
			if (containerRoot) {
				lines.push(`git repository: ${containerRoot}`);
			}
		}
		return lines.join("\n");
	}
	const sys = osType();
	let osName = `${sys} ${release()}`;
	if (sys === "Darwin") {
		try {
			osName = `macOS ${execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()}`;
		} catch {
			// A minimal macOS environment may expose only the Darwin kernel version.
		}
	}
	const shellName = basename(process.env["SHELL"] || "sh");
	const lines = [
		`cwd: ${resolve(cwd)}`,
		`os: ${osName} (${machine()})`,
		`shell: ${shellName} (commands run in bash -lc)`,
		`date: ${today}`,
	];
	const root = gitRoot(cwd);
	if (root) {
		lines.push(`git repository: ${root}`);
	}
	return lines.join("\n");
}

export function parseSkillFrontMatter(text: string): Record<string, string> {
	const lines = text.split(/\r?\n/);
	if (lines.length === 0 || lines[0]?.trim() !== "---") {
		return {};
	}
	const out: Record<string, string> = {};
	let currentKey: string | null = null;
	for (const line of lines.slice(1)) {
		if (line.trim() === "---") break;
		if (currentKey && (line.startsWith(" ") || line.startsWith("\t"))) {
			out[currentKey] = `${out[currentKey] ?? ""} ${line.trim()}`.trim();
			continue;
		}
		const colonIdx = line.indexOf(":");
		if (colonIdx <= 0) continue;
		const key = line.slice(0, colonIdx).trim();
		if (!key || key.startsWith("#")) continue;
		const val = line.slice(colonIdx + 1).trim();
		currentKey = key;
		out[key] = val === ">" || val === "|" || val === ">-" || val === "|-" ? "" : val.replace(/^['"]|['"]$/g, "");
	}
	return out;
}

/**
 * Skill discovery directories from lowest to highest precedence (later entries override earlier ones).
 * Project-local directories are only included when `project !== false` (trusted workspaces).
 * Precedence within each base (git root, then cwd): `.agents/skills` < `.freehand/skills` < `.freehandts/skills`.
 */
export function skillDirs(cwd: string, options?: { readonly project?: boolean; readonly homeDir?: string }): string[] {
	const homeDir = options?.homeDir ?? freehandHome();
	const dirs = [join(homeDir, "skills")];
	if (options?.project ?? true) {
		const resolved = resolve(cwd);
		const bases = [...new Set([gitRoot(resolved) ?? resolved, resolved])];
		for (const base of bases) {
			dirs.push(
				join(base, ".agents", "skills"),
				join(base, ".freehand", "skills"),
				join(base, ".freehandts", "skills"),
			);
		}
	}
	return dirs;
}

export function isModelInvocationEnabled(rawValue: string | undefined): boolean {
	const stripped = (rawValue ?? "")
		.replace(/(?:^|\s)#.*$/, "")
		.trim()
		.replace(/^['"]+|['"]+$/g, "")
		.trim()
		.toLowerCase();
	return stripped !== "true" && stripped !== "yes" && stripped !== "1";
}

export interface DiscoveredSkill {
	readonly name: string;
	readonly description: string;
	readonly path: string;
	readonly modelInvocation: boolean;
}

export function discoverSkills(
	cwd: string,
	options?: { readonly project?: boolean; readonly homeDir?: string },
): DiscoveredSkill[] {
	const found = new Map<string, DiscoveredSkill>();
	for (const root of skillDirs(cwd, options)) {
		if (!existsSync(root) || !statSync(root).isDirectory()) continue;
		for (const child of readdirSync(root).sort()) {
			const skillFile = join(root, child, "SKILL.md");
			if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;
			try {
				const raw = readFileSync(skillFile, "utf8").slice(0, 8000);
				const meta = parseSkillFrontMatter(raw);
				const name = meta["name"] || child;
				const description = (meta["description"] ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
				const modelInvocation = isModelInvocationEnabled(meta["disable-model-invocation"]);
				found.set(name, { name, description, path: skillFile, modelInvocation });
			} catch {
				continue;
			}
		}
	}
	return [...found.values()];
}

export function buildContextBlock(
	cwd: string,
	options?: {
		readonly maxChars?: number;
		readonly project?: boolean;
		readonly homeDir?: string;
		readonly mcpCliCommand?: string;
		readonly mcpNames?: readonly string[];
		readonly sandbox?: SandboxMode | SandboxConfig;
	},
): string {
	const maxChars = options?.maxChars ?? 40_000;
	const project = options?.project ?? true;
	const homeDir = options?.homeDir ?? freehandHome();
	const sandboxMode: SandboxMode = typeof options?.sandbox === "string"
		? options.sandbox
		: (options?.sandbox?.mode ?? "host");
	const parts: string[] = [
		`<environment>\n${environmentSummary(cwd, options?.sandbox ? { sandbox: options.sandbox } : undefined)}\n</environment>`,
	];

	const userInstructions = join(homeDir, "AGENTS.md");
	const instructionEntries: Array<readonly [string, "user_instructions" | "project_instructions"]> = [];
	if (existsSync(userInstructions) && statSync(userInstructions).isFile()) {
		instructionEntries.push([userInstructions, "user_instructions"]);
	}
	if (project) {
		for (const pf of projectInstructionFiles(cwd)) {
			instructionEntries.push([pf, "project_instructions"]);
		}
	}

	for (const [filePath, tag] of instructionEntries) {
		let text = readFileSync(filePath, "utf8");
		if (text.length > maxChars) {
			text = `${text.slice(0, maxChars)}\n…[truncated; full file: ${filePath}]`;
		}
		parts.push(`<${tag} path="${filePath}">\n${text.trim()}\n</${tag}>`);
	}

	const listedSkills = discoverSkills(cwd, { project, homeDir }).filter((s) => s.modelInvocation);
	if (listedSkills.length > 0) {
		const rows = listedSkills.map((s) => `- ${s.name}: ${s.description} (${s.path})`).join("\n");
		parts.push(
			`<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a file when your task matches its description.\n${rows}\n</skills>`,
		);
	}

	const mcpNames = options?.mcpNames !== undefined
		? [...options.mcpNames]
		: Object.keys(configuredMcpServers(loadSettings(homeDir)));
	if (mcpNames.length > 0 && sandboxMode !== "docker") {
		parts.push(mcpFirstMessageNote(mcpNames, options?.mcpCliCommand ?? "freehandts mcp"));
	}

	return `<context>\n${parts.join("\n")}\n</context>\n\n`;
}

export function modelChanges(config: JsonObject, model: string, homeDir: string): MutableJsonObject {
	const defaults = isJsonObject(config["model_defaults"]) ? config["model_defaults"] : {};
	const options = config["model_options"];
	const isCopilotAuto = config["provider"] === "copilot" && model === "auto";
	const catalogWindow = () => (isCopilotAuto ? null : contextWindowForModel(model, homeDir));
	let changed: MutableJsonObject;
	const hasImageBudgetOption =
		isJsonObject(options) &&
		Object.values(options).some((entry) => isJsonObject(entry) && entry["image_max_bytes"] !== undefined);
	if (!isJsonObject(options) || Object.keys(options).length === 0) {
		changed = { context_window: defaults["context_window"] || catalogWindow() };
	} else {
		changed = {
			context_window: defaults["context_window"] ?? null,
			max_output_tokens: defaults["max_output_tokens"] ?? null,
			request_extra: defaults["request_extra"] ?? null,
			service_tier: defaults["service_tier"] ?? null,
			reasoning_effort: defaults["reasoning_effort"] ?? DEFAULT_CONFIG.reasoning_effort,
			...(hasImageBudgetOption || defaults["image_max_bytes"] !== undefined
				? { image_max_bytes: defaults["image_max_bytes"] ?? DEFAULT_CONFIG.image_max_bytes }
				: {}),
		};
		const overrides = options[model];
		if (isJsonObject(overrides)) {
			for (const [key, value] of Object.entries(overrides)) if (value != null) changed[key] = value;
		}
		if (!changed["context_window"]) changed["context_window"] = catalogWindow();
	}
	const effort = changed["reasoning_effort"] !== undefined ? changed["reasoning_effort"] : config["reasoning_effort"];
	if (effort !== undefined) {
		const offered = modelEfforts({ ...config, ...changed }, model, homeDir);
		const fitted = fitEffort(effort, offered);
		if (fitted !== effort) {
			changed["reasoning_effort"] = fitted;
		}
	}
	return changed;
}

export function newSessionConfig(
	cwd: string,
	options: {
		readonly interactive: boolean;
		readonly overrides?: JsonObject;
		readonly homeDir?: string;
		readonly settings?: JsonObject;
	},
): MutableJsonObject {
	const homeDir = options.homeDir ?? freehandHome();
	const settings = resolveActiveConnectionSettings(options.settings ?? loadSettings(homeDir));
	const overrides = options.overrides ?? {};
	const baseGw = gatewaySetting(settings);
	const [baseProv, baseApiBase, baseKeyEnv] = connectionIdentityBase(settings);
	const baseAuth = typeof settings["auth"] === "string" && settings["auth"] ? settings["auth"] : "auto";

	let gw = overrides["provider"] ? null : baseGw;
	let route: MutableJsonObject | null = null;
	if (gw) {
		const model = String(overrides["model"] ?? settings["model"] ?? DEFAULT_SESSION_MODEL);
		route = { model, ...gatewayRoute(model, gw) };
	}
	const rawProv = route?.["provider"] ?? overrides["provider"] ?? settings["provider"] ?? "openai-responses";
	const provName: ProviderName = isProviderName(rawProv) ? rawProv : "openai-responses";
	const prov = getProvider(provName);

	const config: MutableJsonObject = {
		provider: provName,
		model: DEFAULT_MODELS_BY_PROVIDER[provName],
		reasoning_effort: DEFAULT_CONFIG.reasoning_effort,
		workdir: resolve(cwd),
		auth: "auto",
		retry_budget_s: null,
		...(prov.defaultApiBase ? { api_base: prov.defaultApiBase } : {}),
	};

	const sameProvider = Boolean(route) || (settings["provider"] ?? "openai-responses") === provName;
	for (const [k, v] of Object.entries(settings)) {
		if (v !== undefined && USER_SETTINGS_KEYS.has(k) && (sameProvider || !PROVIDER_SETTINGS_KEYS.has(k))) {
			config[k] = v;
		}
	}
	if (route) {
		Object.assign(config, route);
		if (provName === "anthropic" && config["cache_control_mode"] === undefined) {
			config["cache_control_mode"] = "blocks";
		}
	}
	if (options.interactive) {
		config["max_turns"] = null;
		config["reasoning_summary"] = "auto";
		if (config["progress_updates"] === undefined) {
			config["progress_updates"] = true;
		}
	}
	config["gateway"] = gw;
	config["connection_id"] =
		typeof settings["active_connection"] === "string" && settings["active_connection"]
			? settings["active_connection"]
			: "current";

	const defaults: MutableJsonObject = {};
	for (const key of ["reasoning_effort", "context_window", "max_output_tokens", "request_extra", "service_tier"]) {
		defaults[key] = overrides[key] !== undefined ? overrides[key] : (config[key] ?? null);
	}
	if (overrides["image_max_bytes"] !== undefined || config["image_max_bytes"] !== undefined) {
		defaults["image_max_bytes"] = overrides["image_max_bytes"] !== undefined ? overrides["image_max_bytes"] : config["image_max_bytes"];
	}
	config["model_defaults"] = defaults;
	const modelChangesBase: JsonObject = {
		...config,
		...(overrides["provider"] !== undefined ? { provider: overrides["provider"] } : {}),
		...(overrides["api_base"] !== undefined ? { api_base: overrides["api_base"] } : {}),
		...(overrides["gateway"] !== undefined ? { gateway: overrides["gateway"] } : {}),
		...(overrides["model_options"] !== undefined ? { model_options: overrides["model_options"] } : {}),
	};
	Object.assign(config, modelChanges(modelChangesBase, String(overrides["model"] ?? config["model"] ?? ""), homeDir));
	const [, preOverrideApiBase, preOverrideKeyEnv] = connectionIdentityBase(config);
	const preOverrideAuth = typeof config["auth"] === "string" && config["auth"] ? config["auth"] : "auto";
	if (typeof overrides["api_base"] === "string" && overrides["api_key_env"] === undefined &&
		normalizeEndpointUrl(overrides["api_base"]) !== preOverrideApiBase) {
		delete config["api_key_env"];
	}
	for (const [k, v] of Object.entries(overrides)) {
		if (v !== undefined) config[k] = v;
	}
	if (isJsonObject(config["model_options"])) {
		const activeModel = typeof config["model"] === "string" ? config["model"].trim() : "";
		const modelEntry = activeModel ? config["model_options"][activeModel] : undefined;
		if (
			isJsonObject(modelEntry) &&
			typeof modelEntry["image_max_bytes"] === "number" &&
			Number.isFinite(modelEntry["image_max_bytes"]) &&
			modelEntry["image_max_bytes"] >= 1
		) {
			config["image_max_bytes"] = Math.floor(modelEntry["image_max_bytes"]);
		}
	}
	if (config["api_key_env"] === undefined) {
		config["api_key_env"] = connectionIdentityBase(config)[2] || null;
	}
	if (overrides["connection_id"] === undefined) {
		const finalGw = gatewaySetting(config);
		const [finalProv, finalApiBase, finalKeyEnv] = connectionIdentityBase(config);
		const finalAuth = typeof config["auth"] === "string" && config["auth"] ? config["auth"] : "auto";
		const connectionOverridden =
			baseGw !== null
				? overrides["provider"] !== undefined ||
					finalGw === null ||
					JSON.stringify(finalGw) !== JSON.stringify(baseGw) ||
					finalProv !== provName ||
					finalApiBase !== preOverrideApiBase ||
					finalKeyEnv !== preOverrideKeyEnv ||
					finalAuth !== preOverrideAuth
				: finalGw !== null ||
					finalProv !== baseProv ||
					finalApiBase !== baseApiBase ||
					finalKeyEnv !== baseKeyEnv ||
					finalAuth !== baseAuth;
		if (connectionOverridden) {
			delete config["connection_id"];
		}
	}
	if (config["context_window"] === undefined) {
		const m = typeof config["model"] === "string" ? config["model"] : "";
		config["context_window"] = m ? contextWindowForModel(m, homeDir) : null;
	}
	config["reasoning_effort"] = fitEffort(config["reasoning_effort"], modelEfforts(config, undefined, homeDir));
	return config;
}

export const SESSION_BOUND_OVERRIDES = ["provider", "api_base", "api_key_env"] as const;

export function readSessionConfig(sessionDir: string): JsonObject {
	const raw: unknown = JSON.parse(readFileSync(join(sessionDir, "config.json"), "utf8"));
	if (!isJsonObject(raw)) throw new SettingsError("Session config must be a JSON object.");
	return raw;
}

export function writeSessionConfig(sessionDir: string, config: JsonObject): void {
	atomicWriteJson(join(sessionDir, "config.json"), config);
}

export function resumeConfig(
	config: AgentConfig,
	overrides: JsonObject,
	homeDir: string = freehandHome(),
): AgentConfig {
	const keys = ["model", "reasoning_effort", "max_turns", "max_cost_usd", "max_session_turns", "max_session_cost_usd"];
	const allowed: MutableJsonObject = {};
	for (const key of keys) {
		if (overrides[key] !== undefined) {
			allowed[key] = overrides[key];
		}
	}
	if (typeof allowed["model"] === "string" && allowed["model"] && allowed["model"] !== config.model) {
		const nextCw = contextWindowForModel(allowed["model"], homeDir);
		if (nextCw !== null) {
			allowed["context_window"] = nextCw;
		}
	}
	const merged = parseAgentConfig({ ...config, ...allowed });
	const offered = modelEfforts(
		{ provider: merged.provider, api_base: merged.api_base, model: merged.model },
		merged.model,
		homeDir,
	);
	merged.reasoning_effort = fitEffort(merged.reasoning_effort, offered);
	return merged;
}

function formatSessionTimestamp(now: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return (
		`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
		`${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
	);
}

export type SessionSurface = "headless" | "tui" | "graphical";

export function configuredSandboxMode(homeDir: string, options?: { readonly initialize?: boolean }): SandboxMode {
	const mode = readSettings(homeDir)["sandbox"];
	if (mode === "host" || mode === "docker" || mode === "native") return mode;
	if (mode !== undefined) throw new SettingsError("Unknown configured sandbox.");
	void options;
	return "host";
}

function sandboxPolicyFile(sessionDir: string, homeDir: string): string {
	const key = createHash("sha256").update(realpathSync(sessionDir)).digest("hex");
	return join(homeDir, "sandbox-policies", key + ".json");
}

function parseSandboxPolicy(value: unknown, homeDir: string): SandboxConfig {
	if (!isJsonObject(value)) throw new SettingsError("Invalid saved session sandbox.");
	const mode = value["mode"];
	if (mode !== "host" && mode !== "native" && mode !== "docker") throw new SettingsError("Unknown saved session sandbox.");
	const readPaths = (key: string): string[] | undefined => {
		const items = value[key];
		if (items === undefined) return undefined;
		if (!Array.isArray(items) || !items.every((item): item is string => typeof item === "string")) {
			throw new SettingsError(`Invalid session sandbox ${key}.`);
		}
		return items.map(path => resolve(path));
	};
	const network = value["allowNetwork"];
	const image = value["dockerImage"];
	const workdir = value["boundWorkdir"];
	if ((network !== undefined && typeof network !== "boolean") || (image !== undefined && typeof image !== "string")
		|| (workdir !== undefined && typeof workdir !== "string")) throw new SettingsError("Invalid saved session sandbox.");
	return { mode, homeDir, allowNetwork: network, dockerImage: image, boundWorkdir: workdir,
		writableRoots: readPaths("writableRoots"), deniedReadPaths: readPaths("deniedReadPaths") };
}

export function sessionSandboxConfig(sessionDir: string, homeDir: string): SandboxConfig {
	const file = sandboxPolicyFile(sessionDir, homeDir);
	if (existsSync(file)) return parseSandboxPolicy(JSON.parse(readFileSync(file, "utf8")), homeDir);
	// Sessions without a saved sandbox policy inherit configured mode (host by default),
	// preserving docker if this session previously ran in docker.
	const mode: SandboxMode = existsSync(join(sessionDir, ".state", "docker-used"))
		? "docker"
		: configuredSandboxMode(homeDir, { initialize: false });
	return { mode, homeDir };
}

export function sessionSandboxMode(sessionDir: string, homeDir: string): SandboxMode {
	return sessionSandboxConfig(sessionDir, homeDir).mode;
}

export function createSession(options: {
	readonly cwd: string | null;
	readonly surface?: SessionSurface;
	readonly sandbox?: SandboxMode | SandboxConfig;
	readonly interactive?: boolean;
	readonly overrides?: JsonObject;
	readonly project?: boolean;
	readonly web?: boolean;
	readonly homeDir?: string;
}): { readonly id: SessionId; readonly dir: string; readonly cwd: string } {
	const homeDir = ensurePrivateHome(options.homeDir ?? freehandHome());
	const defaultMode = configuredSandboxMode(homeDir);
	const surface = options.surface ?? (options.web ? "graphical" : options.interactive ? "tui" : "headless");
	const interactive = surface !== "headless";
	const sid = parseSessionId(`${formatSessionTimestamp(new Date())}-${randomUUID().replaceAll("-", "").slice(0, 6)}`);
	const dir = join(sessionsRootDir(homeDir), sid);
	mkdirSync(dir, { recursive: true });

	const isProject = options.cwd !== null && (options.project ?? true);
	const effectiveCwd =
		options.cwd !== null ? resolve(options.cwd) : resolve(join(homeDir, "workspaces", sid));
	mkdirSync(effectiveCwd, { recursive: true });

	const promptText =
		VERBATIM_PROMPT + (surface === "graphical" ? DISPLAY_NOTE : "") + (interactive ? INTERACTIVE_NOTE : "");
	writeFileSync(join(dir, "prompt.md"), promptText, "utf8");

	const config = newSessionConfig(effectiveCwd, {
		interactive,
		overrides: options.overrides,
		homeDir,
	});
	if (config["project_instructions"] === undefined) {
		config["project_instructions"] = isProject && folderTrust(effectiveCwd, homeDir) === true;
	}
	if (!isProject) {
		config["workdir"] = effectiveCwd;
		config["project_instructions"] = false;
	}
	writeSessionConfig(dir, config);

	const policy = typeof options.sandbox === "object" ? options.sandbox : { mode: options.sandbox ?? defaultMode };
	const deniedReadPaths = policy.homeDir && resolve(policy.homeDir) !== resolve(homeDir)
		? [...defaultDeniedReadPaths(policy.homeDir), ...(policy.deniedReadPaths ?? [])] : policy.deniedReadPaths;
	const saved = parseSandboxPolicy({ ...policy, deniedReadPaths, boundWorkdir: realpathSync(effectiveCwd) }, homeDir);
	atomicWriteJson(sandboxPolicyFile(dir, homeDir), { ...saved, homeDir: undefined });
	const info: JsonObject = {
		id: sid,
		cwd: effectiveCwd,
		project: isProject ? (linkedWorktree(effectiveCwd)?.project ?? effectiveCwd) : null,
		created: new Date().toISOString(),
		surface,
		sandbox: saved.mode,
		interactive,
	};
	atomicWriteJson(join(dir, "session.json"), info);
	return { id: sid, dir, cwd: effectiveCwd };
}

export interface SessionSummary {
	readonly id: string;
	readonly path: string;
	readonly cwd: string;
	readonly project: string | null;
	readonly created: string;
	readonly interactive: boolean;
	readonly surface?: SessionSurface;
	readonly turns: number;
	readonly updated: number;
	readonly asked: number;
	readonly hasMessages: boolean;
	readonly title: string;
	readonly meta: JsonObject;
}

function clipTitle(line: string, limit: number = 80): string {
	if (line.length <= limit) return line;
	let cut = line.slice(0, limit - 1);
	const space = cut.lastIndexOf(" ");
	if (space > Math.floor(limit / 2)) {
		cut = cut.slice(0, space);
	}
	return `${cut.replace(/[ ,;:-]+$/, "")}…`;
}

export function normalizeTranscriptItems(
	parsed: unknown,
	options?: { readonly strict?: boolean },
): JsonObject[] | null {
	const candidate = isJsonObject(parsed) ? parsed["items"] : parsed;
	if (!Array.isArray(candidate)) return null;
	if (options?.strict) {
		return candidate.every(isJsonObject) ? [...candidate] : null;
	}
	return candidate.filter(isJsonObject);
}

export function readTranscriptItemsOrNull(
	sessionDir: string,
	options?: { readonly strict?: boolean },
): JsonObject[] | null {
	const file = join(sessionDir, "transcript.json");
	if (!existsSync(file)) return null;
	try {
		return normalizeTranscriptItems(JSON.parse(readFileSync(file, "utf8")), options);
	} catch {
		return null;
	}
}

export function readTranscriptItems(sessionDir: string): JsonObject[] {
	return readTranscriptItemsOrNull(sessionDir) ?? [];
}

const TRANSCRIPT_HEAD_BYTES = 32_768;
const TRANSCRIPT_HEAD_SCRATCH = Buffer.allocUnsafe(TRANSCRIPT_HEAD_BYTES);
const MAX_SESSION_INFO_CACHE = 4_096;

const sessionInfoCache = new Map<string, { readonly stamp: string; readonly summary: SessionSummary }>();

function sessionEntryStat(path: string): BigIntStats | undefined {
	try {
		return statSync(path, { bigint: true, throwIfNoEntry: false });
	} catch {
		// An inaccessible entry must not prevent listing the rest of the sessions.
		return undefined;
	}
}

function extractUserTitleFromItem(it: JsonObject): string | null {
	if (it["role"] !== "user") return null;
	const content = it["content"];
	let text = "";
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		text = content
			.map((c) => (isJsonObject(c) && typeof c["text"] === "string" ? c["text"] : ""))
			.join("");
	} else if (Array.isArray(it["parts"])) {
		text = it["parts"]
			.map((c) => (isJsonObject(c) && typeof c["text"] === "string" ? c["text"] : ""))
			.join("");
	}
	const trimmed = withoutContextPrefix(text).trim();
	return trimmed ? clipTitle(trimmed.split(/\r?\n/, 1)[0] ?? "") : "";
}

function skipJsonWs(text: string, from: number): number {
	let i = from;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
		i += 1;
	}
	return i;
}

function scanJsonStringEnd(text: string, start: number): number {
	let i = start + 1;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (c === 0x5c) {
			i += 2;
			if (i > text.length) return -1;
			continue;
		}
		if (c === 0x22) return i + 1;
		i += 1;
	}
	return -1;
}

function scanJsonValueEnd(text: string, start: number): number {
	if (start >= text.length) return -1;
	const first = text.charCodeAt(start);
	if (first === 0x22) return scanJsonStringEnd(text, start);
	if (first === 0x7b || first === 0x5b) {
		let depth = 1;
		let i = start + 1;
		while (i < text.length) {
			const c = text.charCodeAt(i);
			if (c === 0x22) {
				i = scanJsonStringEnd(text, i);
				if (i < 0) return -1;
				continue;
			}
			if (c === 0x7b || c === 0x5b) {
				depth += 1;
			} else if (c === 0x7d || c === 0x5d) {
				depth -= 1;
				if (depth === 0) return i + 1;
			}
			i += 1;
		}
		return -1;
	}
	let i = start;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2c || c === 0x5d || c === 0x7d) {
			return i;
		}
		i += 1;
	}
	return -1;
}

function tryExtractFirstUserTitleFromPrefix(prefix: string): string | null {
	try {
		let i = skipJsonWs(prefix, 0);
		if (i >= prefix.length) return null;
		let arrPos = -1;
		if (prefix.charCodeAt(i) === 0x5b) {
			arrPos = i + 1;
		} else if (prefix.charCodeAt(i) === 0x7b) {
			i += 1;
			while (i < prefix.length) {
				i = skipJsonWs(prefix, i);
				if (i >= prefix.length || prefix.charCodeAt(i) !== 0x22) return null;
				const keyEnd = scanJsonStringEnd(prefix, i);
				if (keyEnd < 0) return null;
				const key: unknown = JSON.parse(prefix.slice(i, keyEnd));
				i = skipJsonWs(prefix, keyEnd);
				if (i >= prefix.length || prefix.charCodeAt(i) !== 0x3a) return null;
				const valStart = skipJsonWs(prefix, i + 1);
				if (valStart >= prefix.length) return null;
				if (key === "items") {
					if (prefix.charCodeAt(valStart) !== 0x5b) return null;
					arrPos = valStart + 1;
					break;
				}
				const valEnd = scanJsonValueEnd(prefix, valStart);
				if (valEnd < 0) return null;
				i = skipJsonWs(prefix, valEnd);
				if (i >= prefix.length || prefix.charCodeAt(i) !== 0x2c) return null;
				i += 1;
			}
		}
		if (arrPos < 0) return null;
		let p = arrPos;
		while (p < prefix.length) {
			p = skipJsonWs(prefix, p);
			if (p >= prefix.length) return null;
			if (prefix.charCodeAt(p) === 0x5d) return "";
			const elemEnd = scanJsonValueEnd(prefix, p);
			if (elemEnd < 0) return null;
			const elem: unknown = JSON.parse(prefix.slice(p, elemEnd));
			if (isJsonObject(elem)) {
				const found = extractUserTitleFromItem(elem);
				if (found !== null) return found;
			}
			p = skipJsonWs(prefix, elemEnd);
			if (p >= prefix.length) return null;
			const sepCode = prefix.charCodeAt(p);
			if (sepCode === 0x2c) {
				p += 1;
				continue;
			}
			if (sepCode === 0x5d) return "";
			return null;
		}
		return null;
	} catch {
		return null;
	}
}

export function firstUserText(sessionDir: string): string {
	return readFirstUserTitle(sessionDir, sessionEntryStat(join(sessionDir, "transcript.json"))) ?? "";
}

function readFirstUserTitle(sessionDir: string, st: BigIntStats | undefined): string | null {
	if (!st?.isFile()) return "";
	if (st.size > TRANSCRIPT_HEAD_BYTES) {
		let fd = -1;
		let prefix: string | null = null;
		try {
			fd = openSync(join(sessionDir, "transcript.json"), "r");
			let total = 0;
			while (total < TRANSCRIPT_HEAD_BYTES) {
				const n = readSync(fd, TRANSCRIPT_HEAD_SCRATCH, total, TRANSCRIPT_HEAD_BYTES - total, total);
				if (n <= 0) break;
				total += n;
			}
			prefix = TRANSCRIPT_HEAD_SCRATCH.subarray(0, total).toString("utf8");
		} catch {
			prefix = null;
		} finally {
			if (fd >= 0) {
				try {
					closeSync(fd);
				} catch {}
			}
		}
		if (prefix !== null) {
			const fast = tryExtractFirstUserTitleFromPrefix(prefix);
			if (fast !== null) return fast;
		}
	}
	const items = readTranscriptItemsOrNull(sessionDir);
	if (!items) return null;
	for (const it of items) {
		const found = extractUserTitleFromItem(it);
		if (found !== null) return found;
	}
	return "";
}

function fileStatStamp(st: BigIntStats | undefined): string {
	if (!st || !st.isFile()) return "-";
	return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function mtimeSecondsFromBigInt(st: BigIntStats): number {
	const ms = Number(st.mtimeNs / 1_000_000_000n) * 1000 + Number(st.mtimeNs % 1_000_000_000n) / 1e6;
	return ms / 1000;
}

function cloneSessionSummary(summary: SessionSummary): SessionSummary {
	return {
		...summary,
		meta: structuredClone(summary.meta),
	};
}

function cacheSessionSummary(sessionDir: string, stamp: string, summary: SessionSummary): void {
	if (!sessionInfoCache.has(sessionDir) && sessionInfoCache.size >= MAX_SESSION_INFO_CACHE) {
		const oldest = sessionInfoCache.keys().next().value;
		if (oldest !== undefined) sessionInfoCache.delete(oldest);
	}
	sessionInfoCache.set(sessionDir, { stamp, summary: cloneSessionSummary(summary) });
}

export function sessionInfo(sessionDir: string): SessionSummary | null {
	const sessFile = join(sessionDir, "session.json");
	const sessSt = sessionEntryStat(sessFile);
	if (!sessSt?.isFile()) return null;
	const metaFile = join(sessionDir, ".state", "meta.json");
	const msgFile = join(sessionDir, "messages.json");
	const transFile = join(sessionDir, "transcript.json");
	const metaSt = sessionEntryStat(metaFile);
	const msgSt = sessionEntryStat(msgFile);
	const transSt = sessionEntryStat(transFile);
	const stamp = `${fileStatStamp(sessSt)}|${fileStatStamp(metaSt)}|${fileStatStamp(msgSt)}|${fileStatStamp(transSt)}`;
	const cached = sessionInfoCache.get(sessionDir);
	if (cached && cached.stamp === stamp) {
		return cloneSessionSummary(cached.summary);
	}
	try {
		const data: unknown = JSON.parse(readFileSync(sessFile, "utf8"));
		if (!isJsonObject(data)) return null;
		let cacheable = true;
		let meta: JsonObject = {};
		let updated = mtimeSecondsFromBigInt(sessSt);
		if (metaSt?.isFile()) {
			try {
				const rawMeta: unknown = JSON.parse(readFileSync(metaFile, "utf8"));
				if (isJsonObject(rawMeta)) {
					meta = rawMeta;
					updated = mtimeSecondsFromBigInt(metaSt);
				}
			} catch {
				cacheable = false;
			}
		}
		let asked = 0;
		let hasMessages = false;
		if (msgSt?.isFile()) {
			try {
				const records: unknown = JSON.parse(readFileSync(msgFile, "utf8"));
				if (Array.isArray(records) && records.length > 0) {
					const last = records.at(-1);
					if (isJsonObject(last) && typeof last["time"] === "number") {
						asked = last["time"];
					}
					hasMessages = true;
				}
			} catch {
				cacheable = false;
			}
		}
		asked = asked || updated;
		const turns = typeof meta["turn"] === "number" ? meta["turn"] : 0;
		const title =
			typeof data["title"] === "string" && data["title"] ? data["title"] : readFirstUserTitle(sessionDir, transSt);
		const summary: SessionSummary = {
			id: typeof data["id"] === "string" ? data["id"] : basename(sessionDir),
			path: sessionDir,
			cwd: typeof data["cwd"] === "string" ? data["cwd"] : sessionDir,
			project: typeof data["project"] === "string" ? data["project"] : null,
			created: typeof data["created"] === "string" ? data["created"] : "",
			interactive: Boolean(data["interactive"]),
			surface: data["surface"] === "graphical" || data["surface"] === "headless" || data["surface"] === "tui" ? data["surface"] : undefined,
			turns,
			updated,
			asked,
			hasMessages,
			title: title ?? "",
			meta,
		};
		if (cacheable && title !== null) cacheSessionSummary(sessionDir, stamp, summary);
		return summary;
	} catch {
		return null;
	}
}

function* sessionDirectories(homeDir: string, prefix = ""): Generator<string> {
	const root = sessionsRootDir(homeDir);
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.name.startsWith(prefix)) continue;
		const dir = join(root, entry.name);
		if (entry.isDirectory() || (entry.isSymbolicLink() && sessionEntryStat(dir)?.isDirectory())) yield dir;
	}
}

export function allSessions(homeDir: string = freehandHome()): SessionSummary[] {
	const out: SessionSummary[] = [];
	for (const dir of sessionDirectories(homeDir)) {
		const info = sessionInfo(dir);
		if (info && (info.turns > 0 || info.hasMessages)) {
			out.push(info);
		}
	}
	return out.sort((a, b) => b.asked - a.asked);
}

function isIdentifiableLegacyAcpSession(summary: SessionSummary): boolean {
	if (summary.interactive) return false;
	// Matches ACP_MCP_MARKER (".state/acp-mcp.json") without introducing an intra-package import cycle.
	if (existsSync(join(summary.path, ".state", "acp-mcp.json"))) return true;
	// Older 0.1.7 ACP sessions opened FreehandSession with surface "headless" and recorded messages.json
	// without creating the headless CLI's task.md file.
	return summary.surface === "headless" && summary.hasMessages && !existsSync(join(summary.path, "task.md"));
}

export function sessionsForCwd(
	cwd: string,
	options?: { readonly interactiveOnly?: boolean; readonly homeDir?: string },
): SessionSummary[] {
	const resolved = resolve(cwd);
	const interactiveOnly = options?.interactiveOnly ?? true;
	return allSessions(options?.homeDir).filter(
		(s) => resolve(s.cwd) === resolved && (s.interactive || !interactiveOnly || isIdentifiableLegacyAcpSession(s)),
	);
}

export function findSession(prefix: string, homeDir: string = freehandHome()): string | null {
	let match: string | null = null;
	for (const dir of sessionDirectories(homeDir, prefix)) {
		if (match !== null) return null;
		match = dir;
	}
	return match;
}

export function setSessionTitle(sessionDir: string, title: string): void {
	const file = join(sessionDir, "session.json");
	const data: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isJsonObject(data)) return;
	atomicWriteJson(file, { ...data, title });
}

export const TITLE_PROMPT =
	"You name conversations. Given the start of one, reply with a title for it and nothing else: at most " +
	"six words, in the language the person writes in, without quotes, Markdown or a full stop. Do not " +
	"call a tool.";

export function autoTitlesEnabled(homeDir: string = freehandHome()): boolean {
	const value = loadSettings(homeDir)["session_titles"];
	return value !== "off" && value !== false;
}

export function cleanTitle(reply: string): string {
	let line =
		(reply || "")
			.trim()
			.split(/\r?\n/)
			.find((x) => x.trim().length > 0) ?? "";
	for (let i = 0; i < 2; i += 1) {
		line = line
			.trim()
			.replace(/^#+/, "")
			.trim()
			.replace(/^[*_`"'\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]+|[*_`"'\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]+$/g, "")
			.trim();
		line = line.replace(/^(?:title|标题)\s*[:：]\s*/i, "");
	}
	return line.replace(/[.。!！]+$/, "").trim().slice(0, 80);
}

function readFirstExchangeForTitle(sessionDir: string): { readonly asked: string; readonly said: string } {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	if (!existsSync(journalPath)) return { asked: "", said: "" };
	let asked = "";
	let said = "";
	try {
		for (const rawLine of readFileSync(journalPath, "utf8").split(/\r?\n/)) {
			if (!rawLine.trim()) continue;
			let entry: unknown;
			try {
				entry = JSON.parse(rawLine);
			} catch {
				continue;
			}
			if (!isJsonObject(entry)) continue;
			const kind = entry["kind"];
			if (!asked && kind === "user" && !entry["queued"] && typeof entry["text"] === "string") {
				asked = withoutContextPrefix(entry["text"]).trim();
			} else if (!said && kind === "assistant" && typeof entry["text"] === "string") {
				said = entry["text"].trim();
			}
			if (asked && said) break;
		}
	} catch {
		// Ignore unreadable journal.
	}
	return { asked, said };
}

export async function autoTitleSession(
	sessionDir: string,
	options?: {
		readonly homeDir?: string;
		readonly providerFactory?: (name: ProviderName) => ReturnType<typeof getProvider>;
		readonly signal?: AbortSignal;
	},
): Promise<string | null> {
	const homeDir = options?.homeDir ?? freehandHome();
	if (!autoTitlesEnabled(homeDir)) return null;
	if (options?.signal?.aborted) return null;
	const sessionFile = join(sessionDir, "session.json");
	const configFile = join(sessionDir, "config.json");
	try {
		const meta: unknown = JSON.parse(readFileSync(sessionFile, "utf8"));
		if (isJsonObject(meta) && typeof meta["title"] === "string" && meta["title"].trim()) {
			return null;
		}
	} catch {
		return null;
	}
	const { asked, said } = readFirstExchangeForTitle(sessionDir);
	if (!asked) return null;
	let rawCfg: unknown;
	try {
		rawCfg = JSON.parse(readFileSync(configFile, "utf8"));
	} catch {
		return null;
	}
	if (!isJsonObject(rawCfg)) return null;

	const tempRoot = mkdtempSync(join(tmpdir(), "freehandts-title-"));
	try {
		const h = join(tempRoot, "title");
		mkdirSync(h, { recursive: true });
		const titleCfg: MutableJsonObject = {
			...rawCfg,
			workdir: tempRoot,
			reasoning_effort: "low",
			max_turns: 1,
			status_line: false,
			progress_updates: false,
			stream: false,
			request_max_retries: 0,
			stream_max_retries: 0,
			unbounded_connection_retries: false,
			retry_budget_s: 5,
			stream_idle_timeout_ms: 8_000,
		};
		atomicWriteJson(join(h, "config.json"), titleCfg);
		writeFileSync(join(h, "prompt.md"), TITLE_PROMPT, "utf8");
		const agent = new Agent({
			sessionDir: h,
			homeDir,
			logToStderr: false,
			...(options?.providerFactory ? { providerFactory: options.providerFactory } : {}),
		});
		const onAbort = () => agent.cancel();
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => agent.cancel(), 8_000);
		timer.unref();
		try {
			agent.start();
			const text =
				`The person wrote:\n${asked.slice(0, 2000)}` +
				(said ? `\n\nThe reply began:\n${said.slice(0, 1000)}` : "");
			const provider = options?.providerFactory ? options.providerFactory(agent.cfg.provider) : getProvider(agent.cfg.provider);
			agent.items = [provider.user([{ type: "input_text", text }])];
			const resp = await agent.callModel();
			const digest = provider.digest(resp, false);
			const title = cleanTitle(digest.reply);
			if (!title || digest.calls.length > 0) return null;
			// Named by the person meanwhile: theirs stays.
			const latestMeta: unknown = JSON.parse(readFileSync(sessionFile, "utf8"));
			if (isJsonObject(latestMeta) && typeof latestMeta["title"] === "string" && latestMeta["title"].trim()) {
				return null;
			}
			setSessionTitle(sessionDir, title);
			return title;
		} finally {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
		}
	} catch {
		return null;
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

export function forkSession(
	sourceDir: string,
	options?: {
		readonly items?: readonly JsonObject[];
		readonly messages?: readonly JsonObject[];
		readonly rewindUsers?: number;
		readonly homeDir?: string;
	},
): string {
	const homeDir = options?.homeDir ?? freehandHome();
	const src = sessionInfo(sourceDir);
	const sandbox = sessionSandboxConfig(sourceDir, homeDir);
	const created = createSession({
		cwd: sandbox.boundWorkdir ?? src?.cwd ?? process.cwd(),
		surface: src?.surface ?? (src?.interactive === false ? "headless" : "tui"),
		sandbox,
		project: src?.project !== null,
		homeDir,
	});
	const targetDir = created.dir;

	if (existsSync(join(sourceDir, "config.json"))) writeSessionConfig(targetDir, readSessionConfig(sourceDir));
	for (const name of ["prompt.md", "snapshots.json"]) {
		const from = join(sourceDir, name);
		if (existsSync(from)) copyFileSync(from, join(targetDir, name));
	}
	let messages = options?.messages;
	if (messages === undefined) {
		const srcMessages = join(sourceDir, "messages.json");
		let parsedMessages: JsonObject[] = [];
		if (existsSync(srcMessages)) {
			try {
				const parsed: unknown = JSON.parse(readFileSync(srcMessages, "utf8"));
				if (Array.isArray(parsed)) {
					parsedMessages = parsed.filter(isJsonObject);
				}
			} catch {
				parsedMessages = [];
			}
		}
		messages = parsedMessages;
	}
	atomicWriteJson(join(targetDir, "messages.json"), messages);
	for (const folder of ["images", IMAGE_SNAPSHOT_DIRECTORY, "snapshots.git"]) {
		const from = join(sourceDir, folder);
		const st = lstatSync(from, { throwIfNoEntry: false });
		if (st && !st.isSymbolicLink() && st.isDirectory()) {
			cpSync(from, join(targetDir, folder), { recursive: true });
		}
	}
	mkdirSync(join(targetDir, "log"), { recursive: true });
	const srcJournal = join(sourceDir, "log", "journal.jsonl");
	if (existsSync(srcJournal)) {
		copyFileSync(srcJournal, join(targetDir, "log", "journal.jsonl"));
	}
	const srcOutputs = join(sourceDir, "log", "outputs");
	if (existsSync(srcOutputs) && statSync(srcOutputs).isDirectory()) {
		cpSync(srcOutputs, join(targetDir, "log", "outputs"), { recursive: true });
	}

	const srcMeta = src?.meta ?? {};
	if (options?.rewindUsers !== undefined) {
		appendFileSync(
			join(targetDir, "log", "journal.jsonl"),
			`${JSON.stringify({
				ts: Math.round(Date.now()) / 1000,
				turn: typeof srcMeta["turn"] === "number" ? srcMeta["turn"] : 0,
				kind: "rewind",
				users: options.rewindUsers,
			})}\n`,
			"utf8",
		);
	}
	mkdirSync(join(targetDir, ".state"), { recursive: true });
	const childMeta: MutableJsonObject = {
		...srcMeta,
		status: "idle",
		finish_summary: null,
		transcript_edit_pending: false,
	};
	delete childMeta["failed_request"];
	atomicWriteJson(join(targetDir, ".state", "meta.json"), childMeta);

	const items: JsonObject[] = options?.items !== undefined ? [...options.items] : readTranscriptItems(sourceDir);

	const copyAgent = new Agent({ sessionDir: targetDir, homeDir, logToStderr: false });
	copyAgent.start();
	copyAgent.editedPending = false;
	copyAgent.items = items;
	copyAgent.saveTranscript(true);
	copyAgent.saveMeta();

	const baseTitle = src?.title || "Untitled";
	setSessionTitle(targetDir, baseTitle.endsWith("(branch)") ? baseTitle : `${baseTitle} (branch)`);
	return targetDir;
}

export async function trashSession(sessionDir: string, homeDir: string = freehandHome()): Promise<string> {
	const realHome = checkWithinRoot(homeDir, homeDir, { allowRoot: true });
	const checkedSessionsRoot = checkWithinRoot(realHome, sessionsRootDir(realHome));
	const checkedSessionDir = checkWithinRoot(realHome, sessionDir);
	if (dirname(checkedSessionDir) !== checkedSessionsRoot) {
		throw new OutsideRootError(`${sessionDir} is outside ${checkedSessionsRoot}`);
	}
	const sessionStat = lstatSync(checkedSessionDir, { throwIfNoEntry: false });
	if (!sessionStat || sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) {
		throw new OutsideRootError(`${sessionDir} is a link or not a session directory`);
	}
	const lockFile = makeParentsWithinRoot(checkedSessionDir, join(checkedSessionDir, ".state", "session.lock"));
	const lockStat = lstatSync(lockFile, { throwIfNoEntry: false });
	if (lockStat && (lockStat.isSymbolicLink() || !lockStat.isFile())) {
		throw new OutsideRootError(`${lockFile} is a link or not a regular file`);
	}
	return await withFileLock(lockFile, async () => {
		await removeDockerSession(checkedSessionDir);
		const trashProbe = checkWithinRoot(realHome, join(realHome, "trash"));
		mkdirSync(trashProbe, { recursive: true });
		const trashRoot = checkWithinRoot(realHome, join(realHome, "trash"));
		const trashStat = lstatSync(trashRoot, { throwIfNoEntry: false });
		if (!trashStat || trashStat.isSymbolicLink() || !trashStat.isDirectory()) {
			throw new OutsideRootError(`${trashRoot} is a link or not a directory`);
		}
		const name = basename(checkedSessionDir);
		const candidateTarget = existsSync(join(trashRoot, name))
			? join(trashRoot, `${name}-${Math.trunc(Date.now() / 1000)}`)
			: join(trashRoot, name);
		const target = checkWithinRoot(trashRoot, candidateTarget);
		// Write a fresh timestamp marker and rename it over any existing entry so a symbolic link
		// at TRASHED_AT is replaced rather than opened or truncated.
		const trashedAt = checkWithinRoot(checkedSessionDir, join(checkedSessionDir, TRASHED_AT));
		const tempMarker = join(checkedSessionDir, `.trashed-at-${randomUUID().slice(0, 8)}.tmp`);
		const now = new Date();
		writeFileSync(tempMarker, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
		let markerRenamed = false;
		try {
			utimesSync(tempMarker, now, now);
			const existingMarker = lstatSync(trashedAt, { throwIfNoEntry: false });
			if (existingMarker && existingMarker.isDirectory() && !existingMarker.isSymbolicLink()) {
				safeRemove(checkedSessionDir, trashedAt);
			}
			renameSync(tempMarker, trashedAt);
			markerRenamed = true;
		} finally {
			if (!markerRenamed) {
				try {
					unlinkSync(tempMarker);
				} catch {
					// Temp marker was already renamed or removed.
				}
			}
		}
		renameSync(checkedSessionDir, target);
		for (const area of ["drafts", "observations"] as const) {
			try { safeRemove(realHome, sessionUiDirectory(checkedSessionDir, area, realHome)); }
			catch { /* UI clients may never have created state for this session. */ }
		}
		try { safeRemove(trashRoot, join(target, ".state", "session.lock")); }
		catch { /* Lock file may already be gone. */ }
		return target;
	}, { nonBlocking: true });
}

export function exportSessionMarkdown(sessionDir: string, maxOutputLines: number = 60): string {
	const info = sessionInfo(sessionDir);
	const meta = info?.meta ?? {};
	let cfg: JsonObject = {};
	try {
		const rawCfg: unknown = JSON.parse(readFileSync(join(sessionDir, "config.json"), "utf8"));
		if (isJsonObject(rawCfg)) cfg = rawCfg;
	} catch {}

	const title = info?.title || basename(sessionDir);
	const out: string[] = [
		`# ${title}`,
		"",
		`FreeHandTS session \`${basename(sessionDir)}\` · ${info?.cwd ?? ""} · ${String(cfg["provider"] ?? "openai-responses")} ${String(cfg["model"] ?? "")} · started ${info?.created ?? ""}`,
		"",
	];

	const fence = "````";
	let openConsole = false;
	const userStarts: number[] = [];
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const lines = existsSync(journalPath) ? readFileSync(journalPath, "utf8").split(/\r?\n/) : [];

	for (const raw of lines) {
		if (!raw.trim()) continue;
		let ev: unknown;
		try {
			ev = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!isJsonObject(ev)) continue;
		const kind = ev["kind"];
		if (
			openConsole &&
			(kind === "user" ||
				kind === "assistant" ||
				kind === "tool_call" ||
				kind === "transcript_edit" ||
				kind === "interrupt")
		) {
			out.push(fence, "");
			openConsole = false;
		}
		if (kind === "user" && !ev["context_only"] && !ev["queued"]) {
			userStarts.push(out.length);
		}
		if (kind === "user" && !ev["context_only"]) {
			const text = withoutContextPrefix(String(ev["text"] ?? ""));
			out.push(`## You${ev["queued"] ? " (queued while the model worked)" : ""}`, "", text, "");
		} else if (kind === "user") {
			out.push("## You (shared)", "", `${fence}text`, String(ev["text"] ?? ""), fence, "");
		} else if (kind === "assistant" && typeof ev["text"] === "string" && ev["text"]) {
			out.push("## Model", "", ev["text"], "");
		} else if (kind === "tool_call") {
			let args: JsonObject = {};
			try {
				const parsed: unknown = JSON.parse(String(ev["args"] ?? "{}"));
				if (isJsonObject(parsed)) args = parsed;
			} catch {}
			if (ev["tool"] === "bash") {
				out.push(`${fence}console`, `$ ${String(args["command"] ?? "")}`);
				openConsole = true;
			} else {
				out.push(`\`${String(ev["tool"] ?? "")}\` ${JSON.stringify(args)}`, "");
			}
		} else if (kind === "tool_result" && ev["tool"] === "bash") {
			if (!openConsole) {
				out.push(`${fence}console`);
			}
			let text = "";
			if (typeof ev["output"] === "string" && existsSync(ev["output"])) {
				const full = readFileSync(ev["output"], "utf8");
				const nl = full.indexOf("\n");
				text = nl >= 0 ? full.slice(nl + 1) : full;
			}
			let body = text.replace(/\n+$/, "").split(/\r?\n/).filter((l, i, arr) => !(arr.length === 1 && l === "" && i === 0));
			if (body.length > maxOutputLines) {
				const half = Math.floor(maxOutputLines / 2);
				body = [
					...body.slice(0, half),
					`… ${body.length - maxOutputLines} lines …`,
					...body.slice(-half),
				];
			}
			const status = ev["killed"] ? "killed (timeout)" : `exit ${String(ev["exit_code"] ?? 0)}`;
			out.push(...body, `[${status}, ${String(ev["duration_s"] ?? 0)}s]`, fence, "");
			openConsole = false;
		} else if (kind === "transcript_edit") {
			const who = ev["when"] === "between turns" ? "You edited" : "The model edited";
			out.push(`> ↺ ${who} the context (${String(ev["items_before"] ?? 0)} → ${String(ev["items_after"] ?? 0)} items)`, "");
		} else if (kind === "interrupt") {
			out.push("> ⏹ interrupted", "");
		} else if (kind === "rewind") {
			const users = ev["users"];
			if (typeof users === "number" && Number.isInteger(users) && users >= 0 && users < userStarts.length) {
				out.length = userStarts[users]!;
				userStarts.length = users;
				openConsole = false;
			}
		}
	}
	if (openConsole) {
		out.push(fence, "");
	}

	if (Object.keys(meta).length > 0) {
		const inTok = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
		const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
		const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
		const cachedPct = inTok > 0 ? Math.round((100 * cachedTok) / inTok) : 0;
		const { costUsd, costKnown } = normalizePersistedCost(meta);
		const costStr = costKnown
			? `$${costUsd.toFixed(2)} at API prices`
			: "cost unknown";
		out.push(
			"---",
			"",
			`${String(meta["model_calls"] ?? 0)} model calls · ${String(meta["tool_calls"] ?? 0)} tool calls · input ${inTok.toLocaleString("en-US")} tokens (${cachedPct}% cached) · output ${outTok.toLocaleString("en-US")} · ${costStr}`,
			"",
		);
	}
	return out.join("\n");
}

export interface UsageBucket {
	sessions: Set<string>;
	calls: number;
	input: number;
	cached: number;
	written: number;
	output: number;
	cost: number;
	unpriced: number;
	unknownCost?: boolean;
}

type UsageCostInput =
	| { readonly kind: "persisted"; readonly costUsd: number; readonly costKnown: boolean }
	| { readonly kind: "estimate" };

function estimateBucketCost(
	model: string | null,
	inp: number,
	cached: number,
	written: number,
	out: number,
	homeDir: string,
): number | null {
	const name = model ?? "";
	const pr = PRICING[name] ?? PRICING[baseModel(name)] ?? cachedPricing(name, homeDir);
	if (!pr) return null;
	const plain = Math.max(inp - cached - written, 0);
	return plain * pr.input + cached * pr.cached_input + written * (pr.cache_write ?? pr.input) + out * pr.output;
}

function addUsage(
	buckets: Map<string, UsageBucket>,
	key: string,
	sid: string,
	model: string | null,
	calls: number,
	inp: number,
	cached: number,
	written: number,
	out: number,
	costInput: UsageCostInput,
	homeDir: string,
): void {
	let b = buckets.get(key);
	if (!b) {
		b = { sessions: new Set(), calls: 0, input: 0, cached: 0, written: 0, output: 0, cost: 0, unpriced: 0 };
		buckets.set(key, b);
	}
	b.sessions.add(sid);
	b.calls += calls;
	b.input += inp;
	b.cached += cached;
	b.written += written;
	b.output += out;
	if (costInput.kind === "persisted") {
		b.cost += costInput.costUsd;
		if (!costInput.costKnown) {
			b.unpriced += inp;
			b.unknownCost = true;
		}
		return;
	}
	const resolvedCost = estimateBucketCost(model, inp, cached, written, out, homeDir);
	if (resolvedCost === null) {
		b.unpriced += inp;
		if (calls > 0 || inp > 0 || cached > 0 || written > 0 || out > 0) {
			b.unknownCost = true;
		}
	} else {
		b.cost += resolvedCost;
	}
}

function walkJsonlFiles(dir: string, filterFn: (filePath: string) => boolean): string[] {
	if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
	const out: string[] = [];
	const stack = [dir];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		let entries: string[];
		try {
			entries = readdirSync(cur);
		} catch {
			continue;
		}
		for (const name of entries) {
			const full = join(cur, name);
			try {
				const st = statSync(full);
				if (st.isDirectory()) stack.push(full);
				else if (st.isFile() && filterFn(full)) out.push(full);
			} catch {
				continue;
			}
		}
	}
	return out;
}

export function collectUsageStats(options?: {
	readonly days?: number;
	readonly homeDir?: string;
	readonly codexSessionsDir?: string;
	readonly claudeProjectsDir?: string;
}): Map<string, UsageBucket> {
	const days = options?.days ?? 7;
	const homeDir = options?.homeDir ?? freehandHome();
	const sinceSec = Date.now() / 1000 - days * 86_400;
	const buckets = new Map<string, UsageBucket>();

	for (const s of allSessions(homeDir)) {
		if (s.updated < sinceSec) continue;
		const m = s.meta;
		let model: string | null = null;
		try {
			const cfg: unknown = JSON.parse(readFileSync(join(s.path, "config.json"), "utf8"));
			if (isJsonObject(cfg) && typeof cfg["model"] === "string") model = cfg["model"];
		} catch {
			model = null;
		}
		const { costUsd, costKnown } = normalizePersistedCost(m);
		addUsage(
			buckets,
			`FreeHandTS|${model ?? "unknown"}`,
			s.id,
			model,
			typeof m["model_calls"] === "number" ? m["model_calls"] : 0,
			typeof m["input_tokens"] === "number" ? m["input_tokens"] : 0,
			typeof m["cached_tokens"] === "number" ? m["cached_tokens"] : 0,
			typeof m["cache_write_tokens"] === "number" ? m["cache_write_tokens"] : 0,
			typeof m["output_tokens"] === "number" ? m["output_tokens"] : 0,
			{ kind: "persisted", costUsd, costKnown },
			homeDir,
		);
	}

	const codexRoot = options?.codexSessionsDir ?? join(homedir(), ".codex", "sessions");
	for (const file of walkJsonlFiles(codexRoot, (p) => basename(p).startsWith("rollout-") && p.endsWith(".jsonl"))) {
		if (statSync(file).mtimeMs / 1000 < sinceSec) continue;
		let model: string | null = null;
		let total: JsonObject | null = null;
		let calls = 0;
		for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const ev: unknown = JSON.parse(line);
				if (!isJsonObject(ev)) continue;
				const payload = isJsonObject(ev["payload"]) ? ev["payload"] : {};
				if (ev["type"] === "turn_context" && typeof payload["model"] === "string") {
					model = payload["model"];
				} else if (ev["type"] === "event_msg" && payload["type"] === "token_count" && isJsonObject(payload["info"])) {
					calls += 1;
					if (isJsonObject(payload["info"]["total_token_usage"])) {
						total = payload["info"]["total_token_usage"];
					}
				}
			} catch {
				continue;
			}
		}
		if (total) {
			addUsage(
				buckets,
				`Codex|${model ?? "unknown"}`,
				basename(file, ".jsonl"),
				model,
				calls,
				typeof total["input_tokens"] === "number" ? total["input_tokens"] : 0,
				typeof total["cached_input_tokens"] === "number" ? total["cached_input_tokens"] : 0,
				typeof total["cache_write_input_tokens"] === "number" ? total["cache_write_input_tokens"] : 0,
				typeof total["output_tokens"] === "number" ? total["output_tokens"] : 0,
				{ kind: "estimate" },
				homeDir,
			);
		}
	}

	const claudeRoot = options?.claudeProjectsDir ?? join(homedir(), ".claude", "projects");
	for (const file of walkJsonlFiles(claudeRoot, (p) => p.endsWith(".jsonl"))) {
		if (statSync(file).mtimeMs / 1000 < sinceSec) continue;
		const seen = new Set<string>();
		for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const ev: unknown = JSON.parse(line);
				if (!isJsonObject(ev) || ev["type"] !== "assistant" || !isJsonObject(ev["message"])) continue;
				const msg = ev["message"];
				const usage = msg["usage"];
				if (!isJsonObject(usage)) continue;
				const dedupKey = `${String(msg["id"] ?? "")}:${String(ev["requestId"] ?? "")}`;
				if (seen.has(dedupKey)) continue;
				seen.add(dedupKey);
				const readTok = typeof usage["cache_read_input_tokens"] === "number" ? usage["cache_read_input_tokens"] : 0;
				const writeTok =
					typeof usage["cache_creation_input_tokens"] === "number" ? usage["cache_creation_input_tokens"] : 0;
				const baseIn = typeof usage["input_tokens"] === "number" ? usage["input_tokens"] : 0;
				const outTok = typeof usage["output_tokens"] === "number" ? usage["output_tokens"] : 0;
				const model = typeof msg["model"] === "string" ? msg["model"] : null;
				addUsage(
					buckets,
					`Claude Code|${model ?? "unknown"}`,
					basename(file, ".jsonl"),
					model,
					1,
					baseIn + readTok + writeTok,
					readTok,
					writeTok,
					outTok,
					{ kind: "estimate" },
					homeDir,
				);
			} catch {
				continue;
			}
		}
	}

	return buckets;
}

export function formatUsageStatsReport(buckets: ReadonlyMap<string, UsageBucket>, byModel: boolean): string[] {
	const groups = new Map<string, UsageBucket>();
	for (const [key, b] of buckets.entries()) {
		const [tool, model] = key.split("|", 2);
		const name = byModel ? `${tool ?? "Unknown"} · ${model ?? "unknown"}` : (tool ?? "Unknown");
		let g = groups.get(name);
		if (!g) {
			g = { sessions: new Set(), calls: 0, input: 0, cached: 0, written: 0, output: 0, cost: 0, unpriced: 0 };
			groups.set(name, g);
		}
		for (const sid of b.sessions) g.sessions.add(sid);
		g.calls += b.calls;
		g.input += b.input;
		g.cached += b.cached;
		g.written += b.written;
		g.output += b.output;
		g.cost += b.cost;
		g.unpriced += b.unpriced;
		if (b.unknownCost || b.unpriced > 0) {
			g.unknownCost = true;
		}
	}
	const width = Math.max(8, ...[...groups.keys()].map((n) => n.length));
	const rows = [`${"".padEnd(width)}  sessions   calls     input  cached    output  est. cost at API prices`];
	const sorted = [...groups.entries()].sort((a, b) => b[1].input - a[1].input);
	for (const [name, g] of sorted) {
		const cachedStr = g.input > 0 ? `${Math.round((100 * g.cached) / g.input)}%` : "-";
		const hasUnknown = Boolean(g.unknownCost) || g.unpriced > 0;
		const costStr = hasUnknown
			? g.cost > 0
				? `$${g.cost.toFixed(2)} + unpriced`
				: "unknown"
			: `$${g.cost.toFixed(2)}`;
		rows.push(
			`${name.padEnd(width)}  ${String(g.sessions.size).padStart(8)}  ${String(g.calls).padStart(6)}  ` +
				`${(g.input / 1e6).toFixed(2).padStart(7)}M  ${cachedStr.padStart(6)}  ` +
				`${(g.output / 1e6).toFixed(3).padStart(7)}M  ${costStr}`,
		);
	}
	return rows;
}
