import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
	AuthStore,
	cloudEndpoint,
	cloudProfileKeyName,
	connectionApiKey,
	resolveProviderKeyEnv,
	needsScopedKey,
	DEFAULT_COMPACTION,
	getProvider,
	hasCloudModelCatalog,
	isCloudKeyForEndpoint,
	isJsonObject,
	isProviderName,
	parseAgentConfig,
	parseCompactionSettings,
	parseServiceTier,
	validateCredentialTarget,
	type AuthMode,
	type CompactionSettings,
	type JsonObject,
	type MutableJsonObject,
	type ProviderName,
	type ReasoningEffort,
} from "@freehandts/core";
import {
	cleanSavedModels,
	configuredSandboxMode,
	connectionIdentityBase,
	CONTEXT_WINDOWS,
	credentialsProblem,
	cloudCatalogMessage,
	DEFAULT_EFFORTS,
	DEFAULT_SESSION_MODEL,
	effectiveAuthMode,
	effortsText,
	fitEffort,
	gatewayRoute,
	gatewaySetting,
	isExternalEditorId,
	modelEfforts,
	nativeSandbox,
	newSessionConfig,
	normalizeEffortInput,
	resolveImageMaxBytes,
	normalizeEndpointUrl,
	parseExternalEditorId,
	probeRemoteModels,
	readModelsCache,
	readSavedModelsArray,
	readSessionConfig,
	readSettings,
	resolveActiveConnectionSettings,
	safeProbeError,
	applyProfileToTopLevel,
	sameConnectionIdentity,
	sameConnectionService,
	savedModelsForConfig,
	SERVICES,
	settingsPath,
	syncConnection,
	withSettingsLock,
	writeSessionConfig,
	writeSettings,
	type CanonicalEffort,
	type ExternalEditorId,
	type SandboxMode,
} from "@freehandts/host";
import type { FreehandSession, SessionEdit } from "@freehandts/sdk";
import { buildCopilotSettingsSummary } from "./copilot-auth.js";
import { applyMcpMutation, applyUserSkillMutation, listMcpServers, listUserSkills } from "./settings-extensions.js";
import type {
	Connection,
	ConnectionProbeResult,
	ConnectionProfile,
	DefaultConnectionSummary,
	McpMutation,
	ModelOptionView,
	ProbeConnectionRequest,
	Settings,
	SettingsChange,
	SkillMutation,
	ToolVisibilityMode,
	UiLanguage,
} from "./protocol.js";

const providers: readonly ProviderName[] = ["openai-responses", "openai-chat", "anthropic", "gemini", "copilot"];
const keyNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
const connectionIdPattern = /^[A-Za-z0-9_-]{1,80}$/;

const CONNECTION_CONFIG_KEYS = [
	"provider",
	"gateway",
	"reasoning_effort",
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
] as const;

const DEFAULT_MODELS_BY_PROVIDER: Readonly<Record<ProviderName, string | null>> = {
	"openai-responses": DEFAULT_SESSION_MODEL,
	anthropic: "claude-opus-5-5",
	gemini: "gemini-4-neon",
	"openai-chat": null,
	copilot: "auto",
};

export class SettingsRequiredError extends Error {
	public constructor(message: string, public readonly scope: SettingsChange["scope"] = "defaults") {
		super(message);
	}
}

function cloneJsonObject(value: JsonObject): MutableJsonObject {
	return structuredClone(value) as MutableJsonObject;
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

function hasFlatConnectionIdentity(flat: JsonObject): boolean {
	return FLAT_CONNECTION_IDENTITY_KEYS.some((key) => Object.hasOwn(flat, key) && flat[key] !== undefined);
}

function allocateCloudProfileKey(
	baseKeyName: string,
	profileId: string,
	profiles: Readonly<Record<string, StoredProfile>>,
): string {
	const used = new Set<string>();
	for (const [otherId, entry] of Object.entries(profiles)) {
		if (otherId === profileId) continue;
		const existingKey = entry.config["api_key_env"];
		if (typeof existingKey === "string" && existingKey) used.add(existingKey);
	}
	let candidate = cloudProfileKeyName(baseKeyName, profileId);
	for (let attempt = 1; used.has(candidate); attempt += 1) {
		candidate = cloudProfileKeyName(baseKeyName, `${profileId}#${attempt}`);
	}
	return candidate;
}

function allocateCustomProfileKey(
	profileId: string,
	profiles: Readonly<Record<string, StoredProfile>>,
): string {
	const used = new Set<string>();
	for (const [otherId, entry] of Object.entries(profiles)) {
		if (otherId === profileId) continue;
		const existingKey = entry.config["api_key_env"];
		if (typeof existingKey === "string" && existingKey) used.add(existingKey);
	}
	const hexTag = /^[a-f0-9]{12}$/.test(profileId)
		? profileId.toUpperCase()
		: createHash("sha256").update(profileId).digest("hex").slice(0, 12).toUpperCase();
	let candidate = `FREEHANDTS_CONNECTION_${hexTag}_API_KEY`;
	for (let attempt = 1; used.has(candidate); attempt += 1) {
		const nextTag = createHash("sha256").update(`${profileId}#${attempt}`).digest("hex").slice(0, 12).toUpperCase();
		candidate = `FREEHANDTS_CONNECTION_${nextTag}_API_KEY`;
	}
	return candidate;
}

function scopedKeyPatch(
	config: JsonObject,
	key: string | undefined,
	scope: string,
	profiles: Readonly<Record<string, StoredProfile>> = {},
): MutableJsonObject {
	if (!key) return {};
	const [provider, base, name] = connectionIdentityBase(config);
	if (!needsScopedKey(name, { provider, api_base: base })) return {};
	const api_key_env = allocateCustomProfileKey(scope, profiles);
	const gateway = gatewaySetting(config);
	return { api_key_env, ...(gateway ? { gateway: { ...gateway, api_key_env } } : {}) };
}

function extractConnectionConfig(settings: JsonObject): MutableJsonObject {
	const out: MutableJsonObject = {};
	for (const key of CONNECTION_CONFIG_KEYS) {
		if (Object.hasOwn(settings, key) && settings[key] !== undefined) {
			out[key] = structuredClone(settings[key]);
		}
	}
	return out;
}

function matchSessionProfile(
	sessionCfg: JsonObject,
	profiles: Readonly<Record<string, StoredProfile>>,
): { readonly id: string; readonly name: string } | null {
	const sessionCid = typeof sessionCfg["connection_id"] === "string" && sessionCfg["connection_id"]
		? sessionCfg["connection_id"]
		: null;
	if (!sessionCid) return null;
	const profile = profiles[sessionCid];
	if (!profile) return null;
	return sameConnectionIdentity(sessionCfg, profile.config)
		? { id: sessionCid, name: profile.name }
		: null;
}

function sanitizeEndpointForScope(rawBase: string): string {
	const trimmed = rawBase.trim();
	if (!trimmed) return "";
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		// Never include embedded credentials, query strings, or fragments in scope keys.
		const path = url.pathname.replace(/\/+$/, "");
		return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${path}`;
	} catch {
		return "";
	}
}

function sanitizeKeyNameForScope(rawKeyName: string): string {
	const trimmed = rawKeyName.trim();
	return keyNamePattern.test(trimmed) ? trimmed : "";
}

export function adhocConnectionScope(config: JsonObject): string {
	const gw = gatewaySetting(config);
	let tuple: readonly string[];
	if (gw !== null) {
		const gwBase = sanitizeEndpointForScope(typeof gw["api_base"] === "string" ? gw["api_base"] : "");
		const gwAnthropic = sanitizeEndpointForScope(typeof gw["anthropic_api_base"] === "string" ? gw["anthropic_api_base"] : "");
		const gwEnv = sanitizeKeyNameForScope(typeof gw["api_key_env"] === "string" ? gw["api_key_env"] : "");
		tuple = ["gateway", gwBase, gwAnthropic, gwEnv, effectiveAuthMode(config)];
	} else {
		const [prov, rawBase, rawEnv] = connectionIdentityBase(config);
		const safeBase = sanitizeEndpointForScope(rawBase);
		const safeEnv = sanitizeKeyNameForScope(rawEnv);
		tuple = [prov, safeBase, safeEnv, effectiveAuthMode(config)];
	}
	const digest = createHash("sha256").update(JSON.stringify(tuple)).digest("hex").slice(0, 16);
	return `adhoc:${digest}`;
}

export interface SessionConnectionIdentity {
	readonly connectionId: string | null;
	readonly connectionScope: string;
}

export function resolveSessionConnectionScope(
	sessionCfg: JsonObject,
	home: string,
	rawSettings?: JsonObject,
): SessionConnectionIdentity {
	try {
		const settings = rawSettings ?? readSettings(home);
		const { profiles } = materializeProfiles(settings);
		const matched = matchSessionProfile(sessionCfg, profiles);
		if (matched) {
			return { connectionId: matched.id, connectionScope: matched.id };
		}
	} catch {
		/* fall back to deterministic adhoc scope if settings are unreadable or corrupt */
	}
	return {
		connectionId: null,
		connectionScope: adhocConnectionScope(sessionCfg),
	};
}

export function resolveSessionConnectionName(
	sessionCfg: JsonObject,
	home: string,
	rawSettings?: JsonObject,
): string | null {
	try {
		const settings = rawSettings ?? readSettings(home);
		const { profiles } = materializeProfiles(settings);
		const matched = matchSessionProfile(sessionCfg, profiles);
		if (matched) {
			return matched.name;
		}
	} catch {
		/* fall back when settings are unreadable or corrupt */
	}
	return null;
}

export function sessionMatchesActiveProfile(sessionCfg: JsonObject, settings: JsonObject): boolean {
	try {
		const { active, profiles } = materializeProfiles(settings);
		const matched = matchSessionProfile(sessionCfg, profiles);
		return matched !== null && matched.id === active;
	} catch {
		return false;
	}
}

function profileLabel(config: JsonObject): string {
	if (gatewaySetting(config)) return "Gateway";
	const [prov, base, env] = connectionIdentityBase(config);
	const cloud = cloudEndpoint(base, prov);
	if (cloud) return cloud.spec.label;
	for (const spec of Object.values(SERVICES)) {
		const specBase = (spec.api_base ?? getProvider(spec.provider).defaultApiBase).replace(/\/+$/, "");
		if (spec.provider === prov && specBase === base && spec.api_key_env === env) {
			return spec.label;
		}
	}
	return "Current connection";
}

interface StoredProfile {
	readonly name: string;
	readonly config: MutableJsonObject;
	readonly models?: readonly string[];
}

function readSavedProfileModels(raw: unknown): readonly string[] | undefined {
	return readSavedModelsArray(raw) ?? undefined;
}

function materializeProfiles(settings: JsonObject): {
	readonly active: string;
	readonly profiles: Record<string, StoredProfile>;
} {
	const profiles: Record<string, StoredProfile> = {};
	const rawProfiles = settings["connections"];
	if (rawProfiles !== undefined) {
		if (!isJsonObject(rawProfiles) || Object.keys(rawProfiles).length > 100) {
			throw new Error("Invalid connection profiles.");
		}
		for (const [cid, entry] of Object.entries(rawProfiles)) {
			if (!isJsonObject(entry) || typeof entry["name"] !== "string" || !isJsonObject(entry["config"])) {
				throw new Error("Each saved connection needs an ID, a name and a configuration object.");
			}
			const models = readSavedProfileModels(entry["models"]);
			profiles[cid] = {
				name: entry["name"],
				config: cloneJsonObject(entry["config"]),
				...(models !== undefined ? { models } : {}),
			};
		}
	}
	let active = typeof settings["active_connection"] === "string" ? settings["active_connection"] : "";
	if (!active || !(active in profiles)) {
		if (Object.keys(profiles).length >= 100) {
			throw new Error("Choose an active connection in config.json before adding another.");
		}
		const flat = extractConnectionConfig(settings);
		active = "current" in profiles ? randomUUID().replaceAll("-", "").slice(0, 12) : "current";
		profiles[active] = { name: profileLabel(flat), config: flat };
	} else {
		const topLevel = extractConnectionConfig(settings);
		if (Object.keys(topLevel).length > 0) {
			const existingActive = profiles[active]!;
			const preserved = cloneJsonObject(existingActive.config);
			if (hasFlatConnectionIdentity(topLevel)) {
				for (const key of CONNECTION_CONFIG_KEYS) delete preserved[key];
			}
			const mergedConfig: MutableJsonObject = { ...preserved, ...topLevel };
			const keepActiveModels =
				existingActive.models !== undefined && sameConnectionService(existingActive.config, mergedConfig);
			profiles[active] = {
				name: existingActive.name,
				config: mergedConfig,
				...(keepActiveModels ? { models: existingActive.models } : {}),
			};
		}
	}
	return { active, profiles };
}

function serializeProfiles(profiles: Record<string, StoredProfile>): MutableJsonObject {
	const out: MutableJsonObject = {};
	for (const [cid, profile] of Object.entries(profiles)) {
		out[cid] = {
			name: profile.name,
			config: profile.config,
			...(profile.models !== undefined && profile.models.length > 0 ? { models: [...profile.models] } : {}),
		};
	}
	return out;
}

function resolveProfilePreviewConfig(profileConfig: JsonObject): JsonObject {
	const gw = gatewaySetting(profileConfig);
	const rawModel = typeof profileConfig["model"] === "string" && profileConfig["model"] ? profileConfig["model"] : null;
	if (gw) {
		const model = rawModel ?? DEFAULT_SESSION_MODEL;
		return {
			...profileConfig,
			model,
			...gatewayRoute(model, gw),
			gateway: gw,
		};
	}
	const provName: ProviderName = isProviderName(profileConfig["provider"]) ? profileConfig["provider"] : "openai-responses";
	const prov = getProvider(provName);
	return {
		provider: provName,
		model: rawModel ?? DEFAULT_MODELS_BY_PROVIDER[provName] ?? "",
		auth: "auto",
		...(prov.defaultApiBase ? { api_base: prov.defaultApiBase } : {}),
		...profileConfig,
	};
}

function buildModelEffortsMap(
	cfg: JsonObject,
	models: readonly (string | undefined | null)[],
	home: string,
): Record<string, readonly CanonicalEffort[]> {
	const out: Record<string, readonly CanonicalEffort[]> = {};
	for (const raw of models) {
		const name = raw?.trim();
		if (!name || Object.hasOwn(out, name)) continue;
		out[name] = modelEfforts(cfg, name, home);
	}
	return out;
}

export function readDesktopSettings(home: string, session: JsonObject | null): Settings {
	const store = new AuthStore(home);
	const rawSettings = readSettings(home);
	const persisted = existsSync(settingsPath(home)) && Object.keys(rawSettings).length > 0;
	const defaultsConfig = newSessionConfig(home, { interactive: true, homeDir: home });
	const { active, profiles } = materializeProfiles(rawSettings);
	const knownModels = collectKnownModels(home);
	const connections: ConnectionProfile[] = Object.entries(profiles).map(([id, profile]) => {
		const previewCfg = resolveProfilePreviewConfig(profile.config);
		const previewModel = typeof previewCfg["model"] === "string" ? previewCfg["model"] : "";
		const previewEfforts = modelEfforts(previewCfg, previewModel, home);
		return {
			id,
			name: profile.name,
			active: id === active,
			models: profile.models ? [...profile.models] : null,
			modelEfforts: buildModelEffortsMap(previewCfg, [previewModel, ...(profile.models ?? [])], home),
			connection: {
				...connectionView(previewCfg, store, profile.config),
				connectionId: id,
				connectionName: profile.name,
				connectionScope: id,
				reasoningEffort: fitEffort(previewCfg["reasoning_effort"], previewEfforts),
				efforts: previewEfforts,
			},
		};
	});
	const activeProfile = profiles[active];
	const matchedSession = session ? matchSessionProfile(session, profiles) : null;
	const defaultModels = savedModelsForConfig(defaultsConfig, home, rawSettings);
	const defaultModelName = typeof defaultsConfig["model"] === "string" ? defaultsConfig["model"] : "";
	const defaultEffortsNow = modelEfforts(defaultsConfig, defaultModelName, home);
	const defaultModelEfforts = buildModelEffortsMap(
		defaultsConfig,
		defaultModels ?? [defaultModelName, ...knownModels],
		home,
	);
	const sessionModels = session ? savedModelsForConfig(session, home, rawSettings) : null;
	const sessionModelName = session && typeof session["model"] === "string" ? session["model"] : "";
	const sessionEffortsNow = session ? modelEfforts(session, sessionModelName, home) : undefined;
	const sessionModelEfforts = session
		? buildModelEffortsMap(session, sessionModels ?? [sessionModelName, ...knownModels], home)
		: undefined;
	const rawTheme = rawSettings["theme"];
	const theme = rawTheme === "light" ? "light" : rawTheme === "auto" ? "system" : rawTheme === "dark" ? "dark" : undefined;
	const rawToolVis = rawSettings["tool_visibility"];
	const toolVisibility: ToolVisibilityMode =
		rawToolVis === "hide_successful" || rawToolVis === "hide_all" || rawToolVis === "zen"
			? rawToolVis
			: "show_all";
	const rawLang = rawSettings["language"];
	const language: UiLanguage = rawLang === "zh-CN" ? "zh-CN" : "en";
	const editor: ExternalEditorId = parseExternalEditorId(rawSettings["editor"]);
	const effectiveDefaults = resolveActiveConnectionSettings(rawSettings);
	return {
		defaults: {
			...connectionView(defaultsConfig, store, effectiveDefaults),
			connectionId: active,
			connectionName: activeProfile?.name ?? profileLabel(rawSettings),
			connectionScope: active,
			reasoningEffort: fitEffort(defaultsConfig["reasoning_effort"], defaultEffortsNow),
			efforts: defaultEffortsNow,
		},
		session: session && {
			...connectionView(session, store, session),
			connectionId: matchedSession?.id ?? null,
			connectionName: matchedSession?.name ?? null,
			connectionScope: matchedSession?.id ?? adhocConnectionScope(session),
			reasoningEffort: fitEffort(session["reasoning_effort"], sessionEffortsNow ?? [...DEFAULT_EFFORTS]),
			efforts: sessionEffortsNow ?? [...DEFAULT_EFFORTS],
		},
		activeConnection: active,
		connections,
		compactionDefaults: safeCompaction(rawSettings["compaction"]),
		sessionCompaction: session ? safeCompaction(session["compaction"]) : null,
		nextQuestionDefaults: rawSettings["next_question"] === true,
		sessionNextQuestion: session ? session["next_question"] === true : null,
		skills: listUserSkills(home),
		mcpServers: listMcpServers(rawSettings),
		sandbox: configuredSandboxMode(home),
		nativeSandbox: nativeSandbox(),
		windows: process.platform === "win32",
		signedIn: store.hasLogin(),
		copilot: buildCopilotSettingsSummary(home),
		knownModels,
		persisted,
		defaultModels,
		defaultModelEfforts,
		...(session ? { sessionModels, sessionModelEfforts } : {}),
		defaultEfforts: [...DEFAULT_EFFORTS],
		toolVisibility,
		language,
		editor,
		...(theme !== undefined ? { theme } : {}),
		providers: providers.map((name) => {
			const provider = getProvider(name);
			return {
				name,
				endpoint: provider.defaultApiBase,
				keyName: provider.defaultApiBase
					? (resolveProviderKeyEnv({ provider: name, api_base: provider.defaultApiBase }) ?? "")
					: "",
			};
		}),
	};
}

function safeCompaction(raw: unknown): CompactionSettings {
	try {
		return parseCompactionSettings(raw);
	} catch {
		return { ...DEFAULT_COMPACTION };
	}
}

function parseSkillMutation(raw: unknown): SkillMutation | undefined {
	if (raw === undefined) return undefined;
	if (!isJsonObject(raw)) throw new Error("Invalid skill request.");
	const op = raw["operation"];
	const name = raw["name"];
	if (typeof name !== "string" || !name.trim()) throw new Error("Use letters, numbers, dots, underscores or dashes for the skill name.");
	if (op === "remove") {
		if (raw["confirm"] !== true) throw new Error("Confirm removal.");
		return { operation: "remove", name: name.trim(), confirm: true };
	}
	if (op === "save") {
		if (typeof raw["text"] !== "string") throw new Error("Skill text is empty or too large.");
		if (raw["replace"] !== undefined && typeof raw["replace"] !== "boolean") throw new Error("Invalid replace flag.");
		return { operation: "save", name: name.trim(), text: raw["text"], ...(raw["replace"] ? { replace: true } : {}) };
	}
	throw new Error("Unknown skill operation.");
}

function parseMcpMutation(raw: unknown): McpMutation | undefined {
	if (raw === undefined) return undefined;
	if (!isJsonObject(raw)) throw new Error("Invalid MCP server request.");
	const op = raw["operation"];
	const name = raw["name"];
	if (typeof name !== "string" || !name.trim()) throw new Error("A server's name is letters, digits, `_`, `.` and `-`.");
	if (op === "remove") {
		if (raw["confirm"] !== true) throw new Error("Confirm removal.");
		return { operation: "remove", name: name.trim(), confirm: true };
	}
	if (op === "save") {
		if (raw["commandLine"] !== undefined && typeof raw["commandLine"] !== "string") throw new Error("Invalid MCP command.");
		if (raw["url"] !== undefined && typeof raw["url"] !== "string") throw new Error("Invalid MCP URL.");
		if (raw["pairsLine"] !== undefined && typeof raw["pairsLine"] !== "string") throw new Error("Invalid MCP environment or header pairs.");
		if (raw["persistent"] !== undefined && typeof raw["persistent"] !== "boolean") throw new Error("Invalid persistent flag.");
		return {
			operation: "save",
			name: name.trim(),
			...(raw["commandLine"] !== undefined ? { commandLine: raw["commandLine"] } : {}),
			...(raw["url"] !== undefined ? { url: raw["url"] } : {}),
			...(raw["pairsLine"] !== undefined ? { pairsLine: raw["pairsLine"] } : {}),
			...(raw["persistent"] !== undefined ? { persistent: raw["persistent"] } : {}),
		};
	}
	throw new Error("Unknown MCP operation.");
}

function parseModelTierOverrides(raw: unknown): Readonly<Record<string, string | null>> | undefined {
	if (raw === undefined) return undefined;
	if (!isJsonObject(raw) || Object.keys(raw).length > 200) {
		throw new Error("Model options must be an object of model IDs.");
	}
	const out: Record<string, string | null> = {};
	for (const [modelId, tier] of Object.entries(raw)) {
		const trimmed = modelId.trim();
		if (!trimmed || trimmed.length > 1000 || /[\r\n\x00]/.test(trimmed)) {
			throw new Error("Each override needs a valid model ID.");
		}
		out[trimmed] = parseServiceTier(tier);
	}
	return out;
}

export function parseSettingsChange(value: unknown): SettingsChange {
	if (!isJsonObject(value) || (value["scope"] !== "defaults" && value["scope"] !== "session")) {
		throw new Error("Choose which connection to edit.");
	}
	const {
		sessionId,
		operation,
		connectionId,
		connectionName,
		makeDefault,
		confirm,
		models,
		model,
		reasoningEffort,
		theme,
		toolVisibility,
		language,
		editor,
		syncDefaults,
		provider,
		endpoint,
		keyName,
		auth,
		apiKey,
		serviceTier,
		modelTierOverrides,
		compaction,
		nextQuestion,
		skill,
		mcp,
		sandbox,
	} = value;
	if (sessionId !== undefined) {
		if (value["scope"] !== "session") {
			throw new Error("Default settings do not accept a session ID.");
		}
		if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 120 || /[\r\n\x00]/.test(sessionId)) {
			throw new Error("Invalid session ID.");
		}
	}
	const parsedSessionId = typeof sessionId === "string" ? sessionId.trim() : undefined;
	if (operation !== undefined && operation !== "save" && operation !== "activate" && operation !== "delete" && operation !== "models") {
		throw new Error("Unknown connection operation.");
	}
	if (connectionId !== undefined && (typeof connectionId !== "string" || (connectionId !== "" && !connectionIdPattern.test(connectionId)))) {
		throw new Error("Invalid connection ID.");
	}
	if (connectionName !== undefined && (typeof connectionName !== "string" || !connectionName.trim() || connectionName.trim().length > 80 || /[\r\n\x00]/.test(connectionName))) {
		throw new Error("Name the connection (1–80 characters).");
	}
	if (makeDefault !== undefined && typeof makeDefault !== "boolean") {
		throw new Error("makeDefault must be true or false.");
	}
	if (confirm !== undefined && typeof confirm !== "boolean") {
		throw new Error("confirm must be true or false.");
	}
	if (nextQuestion !== undefined && typeof nextQuestion !== "boolean") {
		throw new Error("next_question must be true or false.");
	}
	if (syncDefaults !== undefined && typeof syncDefaults !== "boolean") {
		throw new Error("syncDefaults must be true or false.");
	}
	const parsedTheme = theme === undefined
		? undefined
		: theme === "dark" || theme === "light" || theme === "system"
			? theme
			: null;
	if (parsedTheme === null) {
		throw new Error("Choose dark, light, or system theme.");
	}
	const parsedToolVisibility: ToolVisibilityMode | undefined | null = toolVisibility === undefined
		? undefined
		: toolVisibility === "show_all" || toolVisibility === "hide_successful" || toolVisibility === "hide_all" || toolVisibility === "zen"
			? toolVisibility
			: null;
	if (parsedToolVisibility === null) {
		throw new Error("Choose a supported tool visibility mode.");
	}
	const parsedLanguage: UiLanguage | undefined | null =
		language === undefined ? undefined : language === "en" || language === "zh-CN" ? language : null;
	if (parsedLanguage === null) {
		throw new Error("Choose English (en) or Simplified Chinese (zh-CN).");
	}
	const parsedEditor: ExternalEditorId | undefined | null =
		editor === undefined ? undefined : isExternalEditorId(editor) ? editor : null;
	if (parsedEditor === null) {
		throw new Error("Choose a supported editor (VS Code, Cursor, Windsurf, or Zed).");
	}
	const parsedCompaction = compaction === undefined ? undefined : parseCompactionSettings(compaction);
	const parsedSkill = parseSkillMutation(skill);
	const parsedMcp = parseMcpMutation(mcp);
	if (value["scope"] === "session" && [
		operation,
		connectionId,
		connectionName,
		makeDefault,
		confirm,
		models,
		provider,
		endpoint,
		keyName,
		auth,
		serviceTier,
		modelTierOverrides,
		skill,
		mcp,
		sandbox,
	].some((part) => part !== undefined)) {
		throw new Error("Existing sessions keep their connection settings.");
	}
	if (parsedSkill !== undefined || parsedMcp !== undefined) {
		return {
			scope: "defaults",
			model: "",
			...(parsedSkill !== undefined ? { skill: parsedSkill } : {}),
			...(parsedMcp !== undefined ? { mcp: parsedMcp } : {}),
		};
	}
	if (operation === "models") {
		if (!connectionId) throw new Error("Choose a connection.");
		const cleanedModels = cleanSavedModels(models);
		return {
			scope: "defaults",
			operation: "models",
			connectionId,
			models: cleanedModels,
			model: "",
		};
	}
	const validEfforts: readonly ReasoningEffort[] = ["none", "off", "low", "medium", "high", "xhigh", "max"];
	const parsedEffort = reasoningEffort === undefined
		? undefined
		: validEfforts.find((item) => item === reasoningEffort);
	if (reasoningEffort !== undefined && parsedEffort === undefined) {
		throw new Error("Choose a supported reasoning effort.");
	}
	if (operation === "activate" || operation === "delete") {
		if (!connectionId) throw new Error("Choose a connection.");
		if (operation === "delete") {
			if (confirm !== true) throw new Error("Confirm connection removal.");
			return {
				scope: "defaults",
				operation,
				connectionId,
				confirm,
				model: "",
			};
		}
		let nextModel = "";
		if (model !== undefined && model !== "") {
			if (typeof model !== "string" || !model.trim() || model.length > 300 || /[\r\n\x00]/.test(model)) {
				throw new Error("Enter the model ID provided by your service.");
			}
			nextModel = model.trim();
		}
		return {
			scope: "defaults",
			operation,
			connectionId,
			model: nextModel,
			...(parsedEffort !== undefined ? { reasoningEffort: parsedEffort } : {}),
		};
	}
	const featureOnly = (model === undefined || model === "")
		&& (parsedCompaction !== undefined || nextQuestion !== undefined || parsedEffort !== undefined || parsedTheme !== undefined || parsedToolVisibility !== undefined || parsedLanguage !== undefined || parsedEditor !== undefined)
		&& [provider, endpoint, keyName, auth, apiKey, serviceTier, modelTierOverrides, sandbox, connectionId, connectionName, makeDefault].every(
			(part) => part === undefined,
		);
	if (featureOnly) {
		return {
			scope: value["scope"],
			...(parsedSessionId !== undefined ? { sessionId: parsedSessionId } : {}),
			model: "",
			...(parsedEffort !== undefined ? { reasoningEffort: parsedEffort } : {}),
			...(parsedTheme !== undefined ? { theme: parsedTheme } : {}),
			...(parsedToolVisibility !== undefined ? { toolVisibility: parsedToolVisibility } : {}),
			...(parsedLanguage !== undefined ? { language: parsedLanguage } : {}),
			...(parsedEditor !== undefined ? { editor: parsedEditor } : {}),
			...(syncDefaults !== undefined ? { syncDefaults } : {}),
			...(parsedCompaction !== undefined ? { compaction: parsedCompaction } : {}),
			...(nextQuestion !== undefined ? { nextQuestion } : {}),
		};
	}
	if (typeof model !== "string" || !model.trim() || model.length > 300 || /[\r\n\x00]/.test(model)) {
		throw new Error("Enter the model ID provided by your service.");
	}
	if (provider !== undefined && !isProviderName(provider)) throw new Error("Choose a supported API protocol.");
	if (endpoint !== undefined && (typeof endpoint !== "string" || (endpoint !== "" && !safeEndpoint(endpoint)))) {
		throw new Error("Enter an HTTP or HTTPS API address without embedded credentials, query parameters, or a fragment.");
	}
	const parsedKeyName = keyName === undefined ? undefined : (typeof keyName === "string" ? keyName.trim() : null);
	if (parsedKeyName === null || (parsedKeyName !== undefined && parsedKeyName !== "" && !keyNamePattern.test(parsedKeyName))) {
		throw new Error("Use letters, digits and underscores for the key variable, starting with a letter or underscore.");
	}
	if (auth !== undefined && !isAuthentication(auth)) throw new Error("Choose an authentication method.");
	if (apiKey !== undefined && (typeof apiKey !== "string" || apiKey.length > 8192 || /[\r\n\x00]/.test(apiKey))) {
		throw new Error("Enter a single-line API key.");
	}
	if (sandbox !== undefined && !isSandbox(sandbox)) throw new Error("Choose a Bash mode.");
	const parsedServiceTier = serviceTier === undefined ? undefined : parseServiceTier(serviceTier);
	const parsedOverrides = parseModelTierOverrides(modelTierOverrides);
	return {
		scope: value["scope"],
		...(parsedSessionId !== undefined ? { sessionId: parsedSessionId } : {}),
		...(operation !== undefined ? { operation } : {}),
		...(connectionId !== undefined ? { connectionId } : {}),
		...(connectionName !== undefined ? { connectionName: connectionName.trim() } : {}),
		...(makeDefault !== undefined ? { makeDefault } : {}),
		...(confirm !== undefined ? { confirm } : {}),
		model: model.trim(),
		...(parsedEffort !== undefined ? { reasoningEffort: parsedEffort } : {}),
		...(parsedTheme !== undefined ? { theme: parsedTheme } : {}),
		...(parsedToolVisibility !== undefined ? { toolVisibility: parsedToolVisibility } : {}),
		...(parsedLanguage !== undefined ? { language: parsedLanguage } : {}),
		...(parsedEditor !== undefined ? { editor: parsedEditor } : {}),
		...(syncDefaults !== undefined ? { syncDefaults } : {}),
		provider,
		endpoint,
		keyName: parsedKeyName,
		auth,
		apiKey: apiKey?.trim(),
		...(parsedServiceTier !== undefined ? { serviceTier: parsedServiceTier } : {}),
		...(parsedOverrides !== undefined ? { modelTierOverrides: parsedOverrides } : {}),
		...(parsedCompaction !== undefined ? { compaction: parsedCompaction } : {}),
		...(nextQuestion !== undefined ? { nextQuestion } : {}),
		sandbox,
	};
}

function mergeModelTierOverrides(
	existing: unknown,
	overrides: Readonly<Record<string, string | null>> | undefined,
	allowTiers: boolean,
): MutableJsonObject | undefined {
	const base: MutableJsonObject = {};
	if (isJsonObject(existing)) {
		for (const [modelId, rawEntry] of Object.entries(existing)) {
			if (!isJsonObject(rawEntry)) continue;
			const entry = cloneJsonObject(rawEntry);
			if (!allowTiers) {
				delete entry["service_tier"];
			}
			base[modelId] = entry;
		}
	}
	if (!allowTiers) {
		return Object.keys(base).length > 0 ? base : undefined;
	}
	if (overrides === undefined) {
		return Object.keys(base).length > 0 ? base : undefined;
	}
	for (const [modelId, existingEntry] of Object.entries(base)) {
		if (!Object.hasOwn(overrides, modelId) && isJsonObject(existingEntry)) {
			const entry = cloneJsonObject(existingEntry);
			delete entry["service_tier"];
			if (Object.keys(entry).length === 0) {
				delete base[modelId];
			} else {
				base[modelId] = entry;
			}
		}
	}
	for (const [modelId, tier] of Object.entries(overrides)) {
		const prev = isJsonObject(base[modelId]) ? cloneJsonObject(base[modelId]) : {};
		if (tier === null) {
			delete prev["service_tier"];
		} else {
			prev["service_tier"] = tier;
		}
		base[modelId] = prev;
	}
	return Object.keys(base).length > 0 ? base : undefined;
}

function applyTierFields(
	target: MutableJsonObject,
	change: SettingsChange,
	allowTiers: boolean,
): void {
	if (!allowTiers) {
		delete target["service_tier"];
	} else if (change.serviceTier === null) {
		delete target["service_tier"];
	} else if (change.serviceTier !== undefined) {
		target["service_tier"] = change.serviceTier;
	}
	const mergedOptions = mergeModelTierOverrides(target["model_options"], change.modelTierOverrides, allowTiers);
	if (mergedOptions === undefined) {
		delete target["model_options"];
	} else {
		target["model_options"] = mergedOptions;
	}
}

function applyExtraDefaults(target: MutableJsonObject, change: SettingsChange): void {
	if (change.reasoningEffort !== undefined) {
		target["reasoning_effort"] = change.reasoningEffort;
	}
	if (change.theme !== undefined) {
		target["theme"] = change.theme === "system" ? "auto" : change.theme;
	}
	if (change.toolVisibility !== undefined) {
		target["tool_visibility"] = change.toolVisibility;
	}
	if (change.language !== undefined) {
		target["language"] = change.language;
	}
	if (change.editor !== undefined) {
		target["editor"] = change.editor;
	}
	if (change.compaction !== undefined) {
		target["compaction"] = structuredClone(change.compaction) as unknown as MutableJsonObject;
	}
	if (change.nextQuestion !== undefined) {
		if (change.nextQuestion) target["next_question"] = true;
		else delete target["next_question"];
	}
}

function validateEffortForConfig(
	effort: ReasoningEffort,
	cfg: JsonObject,
	model: string,
	home: string,
): CanonicalEffort {
	const offered = modelEfforts(cfg, model, home);
	if (offered.length === 0) {
		throw new Error(`The reasoning effort of ${model} cannot be set.`);
	}
	const normalized = normalizeEffortInput(effort, offered);
	if (!normalized || !offered.includes(normalized)) {
		throw new Error(`${model} takes the effort ${effortsText(offered)}.`);
	}
	return normalized;
}

export async function applySessionSettings(
	home: string,
	session: FreehandSession,
	edit: SessionEdit,
	change: SettingsChange,
): Promise<void> {
	if (change.model && change.model !== session.agent.cfg.model) {
		edit.switchModel(change.model);
	}
	let appliedEffort: CanonicalEffort | undefined;
	if (change.reasoningEffort !== undefined) {
		const currentCfg = readSessionConfig(session.sessionDir);
		appliedEffort = validateEffortForConfig(change.reasoningEffort, currentCfg, session.agent.cfg.model, home);
		if (appliedEffort !== session.agent.cfg.reasoning_effort) {
			edit.setReasoningEffort(appliedEffort);
		}
	}
	if (change.compaction !== undefined || change.nextQuestion !== undefined) {
		const saved: MutableJsonObject = { ...readSessionConfig(session.sessionDir) };
		if (change.compaction !== undefined) {
			saved["compaction"] = structuredClone(change.compaction) as unknown as MutableJsonObject;
			session.agent.cfg.compaction = change.compaction;
		}
		if (change.nextQuestion !== undefined) {
			saved["next_question"] = change.nextQuestion;
		}
		writeSessionConfig(session.sessionDir, saved);
	}
	if (change.syncDefaults && (change.model || appliedEffort !== undefined)) {
		const sessionCfg = readSessionConfig(session.sessionDir);
		await withSettingsLock(() => {
			const raw = readSettings(home);
			if (!sessionMatchesActiveProfile(sessionCfg, raw)) return;
			const nextSettings = resolveActiveConnectionSettings(raw);
			if (change.model) nextSettings["model"] = change.model;
			if (appliedEffort !== undefined) nextSettings["reasoning_effort"] = appliedEffort;
			syncConnection(nextSettings);
			writeSettings(nextSettings, home);
		}, home);
	}
	if (change.apiKey) {
		const config = readSessionConfig(session.sessionDir);
		const patch = scopedKeyPatch(config, change.apiKey, session.sessionDir);
		const next = { ...config, ...patch };
		await saveKey(home, next, change.apiKey);
		if (typeof patch["api_key_env"] === "string") {
			writeSessionConfig(session.sessionDir, next);
			session.agent.cfg.api_key_env = patch["api_key_env"];
		}
	}
}

export async function saveDefaults(home: string, change: SettingsChange): Promise<void> {
	if (change.skill !== undefined) {
		applyUserSkillMutation(home, change.skill);
		return;
	}
	if (change.mcp !== undefined) {
		await applyMcpMutation(home, change.mcp);
		return;
	}
	await withSettingsLock(async () => {
		const settings = readSettings(home);
		if (!change.model && change.operation === undefined && (change.compaction !== undefined || change.nextQuestion !== undefined || change.reasoningEffort !== undefined || change.theme !== undefined || change.toolVisibility !== undefined || change.language !== undefined || change.editor !== undefined)) {
			const nextSettings: MutableJsonObject = change.reasoningEffort !== undefined
				? resolveActiveConnectionSettings(settings)
				: { ...settings };
			let normalizedChange = change;
			if (change.reasoningEffort !== undefined) {
				const defaultsCfg = newSessionConfig(home, { interactive: true, homeDir: home });
				const defaultsModel = typeof defaultsCfg["model"] === "string" ? defaultsCfg["model"] : "";
				const validated = validateEffortForConfig(change.reasoningEffort, defaultsCfg, defaultsModel, home);
				normalizedChange = { ...change, reasoningEffort: validated };
			}
			applyExtraDefaults(nextSettings, normalizedChange);
			syncConnection(nextSettings);
			writeSettings(nextSettings, home);
			return;
		}
		const operation = change.operation ?? "save";
		if (operation === "models") {
			const { active, profiles } = materializeProfiles(settings);
			const cid = change.connectionId ?? "";
			const target = profiles[cid];
			if (!target) throw new Error("Connection not found.");
			const cleaned = cleanSavedModels(change.models ?? []);
			profiles[cid] = {
				name: target.name,
				config: target.config,
				...(cleaned.length > 0 ? { models: cleaned } : {}),
			};
			const nextSettings: MutableJsonObject = {
				...settings,
				active_connection: active,
				connections: serializeProfiles(profiles),
			};
			delete nextSettings["models"];
			writeSettings(nextSettings, home);
			return;
		}
		if (operation === "activate") {
			const { active, profiles } = materializeProfiles(settings);
			const cid = change.connectionId ?? "";
			const target = profiles[cid];
			if (!target) throw new Error("Connection not found.");
			const nextSettings: MutableJsonObject = { ...settings };
			const prevActive = profiles[active]!;
			const prevTopLevel = extractConnectionConfig(nextSettings);
			if (Object.keys(prevTopLevel).length > 0) {
				const prevPreserved = cloneJsonObject(prevActive.config);
				for (const key of CONNECTION_CONFIG_KEYS) delete prevPreserved[key];
				profiles[active] = {
					name: prevActive.name,
					config: { ...prevPreserved, ...prevTopLevel },
					...(prevActive.models !== undefined ? { models: prevActive.models } : {}),
				};
			}
			const targetConfig = cloneJsonObject(profiles[cid]!.config);
			if (change.model) {
				targetConfig["model"] = change.model;
			}
			const hasGateway = gatewaySetting(targetConfig) !== null;
			const provName: ProviderName = isProviderName(targetConfig["provider"]) ? targetConfig["provider"] : "openai-responses";
			const hasModel = (typeof targetConfig["model"] === "string" && targetConfig["model"].trim().length > 0)
				|| hasGateway
				|| DEFAULT_MODELS_BY_PROVIDER[provName] !== null;
			if (!hasModel) {
				throw new Error("Choose a default model before using this connection for new conversations.");
			}
			if (change.reasoningEffort !== undefined) {
				const preview = resolveProfilePreviewConfig(targetConfig);
				const targetModel = typeof preview["model"] === "string" ? preview["model"] : "";
				targetConfig["reasoning_effort"] = validateEffortForConfig(change.reasoningEffort, preview, targetModel, home);
			}
			profiles[cid] = {
				name: target.name,
				config: targetConfig,
				...(target.models !== undefined ? { models: target.models } : {}),
			};
			applyProfileToTopLevel(nextSettings, targetConfig);
			nextSettings["active_connection"] = cid;
			nextSettings["connections"] = serializeProfiles(profiles);
			writeSettings(nextSettings, home);
			return;
		}
		if (operation === "delete") {
			const { active, profiles } = materializeProfiles(settings);
			const cid = change.connectionId ?? "";
			if (!(cid in profiles)) throw new Error("Connection not found.");
			if (cid === active) throw new Error("Choose another default connection before deleting this one.");
			if (change.confirm !== true) throw new Error("Confirm connection removal.");
			delete profiles[cid];
			const nextSettings: MutableJsonObject = {
				...settings,
				active_connection: active,
				connections: serializeProfiles(profiles),
			};
			writeSettings(nextSettings, home);
			return;
		}

		const hasProfiles = isJsonObject(settings["connections"]);
		const explicitProfile = change.connectionId !== undefined
			|| change.connectionName !== undefined
			|| change.makeDefault !== undefined;

		if (!hasProfiles && !explicitProfile) {
			const gateway = gatewaySetting(settings);
			const { provider, endpoint, keyName, auth, sandbox } = change;
			if (gateway && [provider, endpoint, keyName, auth].some((part) => part !== undefined)) {
				throw new Error("FreeHandTS gateway settings control this connection.");
			}
			const current = newSessionConfig(home, { interactive: true, homeDir: home });
			const currentParsed = parseAgentConfig(current);
			const changingProvider = provider !== undefined && provider !== current["provider"];
			const nextProvider = provider ?? currentParsed.provider;
			const service = getProvider(nextProvider);
			const nextBase = endpoint !== undefined || changingProvider
				? (endpoint || service.defaultApiBase)
				: (typeof current["api_base"] === "string" ? current["api_base"] : service.defaultApiBase);
			const nextCloud = cloudEndpoint(nextBase, nextProvider);
			const currentCloud = cloudEndpoint(currentParsed.api_base, currentParsed.provider);
			const currentKeyName = typeof current["api_key_env"] === "string" ? current["api_key_env"] : undefined;
			const nextAuth = auth ?? currentParsed.auth;
			const defaultKey = nextCloud?.keyName ?? resolveProviderKeyEnv({ provider: nextProvider, api_base: nextBase });
			let keyEnvPatch: MutableJsonObject = {};
			if (nextAuth === "google") {
				keyEnvPatch = { api_key_env: null };
			} else if (keyName !== undefined) {
				keyEnvPatch = { api_key_env: keyName === "" ? defaultKey : keyName };
			} else if (
				(nextCloud?.keyName && !isCloudKeyForEndpoint(currentKeyName, nextCloud.keyName) &&
					(!currentKeyName || currentKeyName.startsWith("FHT_CLOUD_") || changingProvider))
				|| (!nextCloud && currentCloud && currentKeyName?.startsWith("FHT_CLOUD_"))
				|| changingProvider || (endpoint !== undefined && nextBase !== currentParsed.api_base)
			) {
				keyEnvPatch = { api_key_env: defaultKey };
			}
			const patch: MutableJsonObject = {
				model: change.model,
				...(provider !== undefined ? { provider } : {}),
				...(endpoint !== undefined || changingProvider ? { api_base: endpoint || service.defaultApiBase } : {}),
				...keyEnvPatch,
				...(auth !== undefined ? { auth } : {}),
				...(sandbox !== undefined ? { sandbox } : {}),
			};
			const next = {
				...current,
				...patch,
				...(gateway ? gatewayRoute(change.model, gateway) : {}),
			};
			const scoped = scopedKeyPatch(next, change.apiKey, nextBase);
			Object.assign(next, scoped);
			let normalizedChange = change;
			if (change.reasoningEffort !== undefined) {
				const validated = validateEffortForConfig(change.reasoningEffort, next, change.model, home);
				normalizedChange = { ...change, reasoningEffort: validated };
			}
			const nextSettings: MutableJsonObject = { ...settings, ...patch, ...scoped };
			const allowTiers = gateway !== null || nextProvider === "openai-responses";
			applyTierFields(nextSettings, normalizedChange, allowTiers);
			applyExtraDefaults(nextSettings, normalizedChange);
			checkConnection(next);
			checkSandboxChoice(sandbox);
			await saveKey(home, next, change.apiKey);
			writeSettings(nextSettings, home);
			return;
		}

		const { active, profiles } = materializeProfiles(settings);
		const isNew = change.connectionId === "";
		let cid: string;
		if (isNew) {
			if (Object.keys(profiles).length >= 100) {
				throw new Error("At most 100 connections may be saved.");
			}
			cid = randomUUID().replaceAll("-", "").slice(0, 12);
		} else {
			cid = change.connectionId ?? active;
			if (!(cid in profiles)) throw new Error("Connection not found.");
		}
		const existingProfile = isNew ? null : profiles[cid]!;
		const baseConfig: MutableJsonObject = existingProfile ? cloneJsonObject(existingProfile.config) : {};
		const profileGateway = gatewaySetting(baseConfig);
		const { provider, endpoint, keyName, auth, sandbox } = change;
		if (profileGateway && [provider, endpoint, keyName, auth].some((part) => part !== undefined)) {
			throw new Error("FreeHandTS gateway settings control this connection.");
		}
		const currentResolved = resolveProfilePreviewConfig(baseConfig);
		const currentProvider = parseAgentConfig(currentResolved).provider;
		const nextProvider = provider ?? currentProvider;
		const changingProvider = provider !== undefined && provider !== currentProvider;
		const service = getProvider(nextProvider);

		const prevBase = typeof currentResolved["api_base"] === "string" ? currentResolved["api_base"] : "";
		const prevCloud = !profileGateway && existingProfile ? cloudEndpoint(prevBase, currentProvider) : null;
		const prevKeyName = typeof baseConfig["api_key_env"] === "string" ? baseConfig["api_key_env"] : undefined;

		if (!profileGateway) {
			baseConfig["provider"] = nextProvider;
		}
		baseConfig["model"] = change.model;
		if (endpoint !== undefined || changingProvider) {
			const nextBase = endpoint || service.defaultApiBase;
			if (nextBase) baseConfig["api_base"] = nextBase;
			else delete baseConfig["api_base"];
		}
		const effectiveBase = typeof baseConfig["api_base"] === "string" && baseConfig["api_base"]
			? baseConfig["api_base"]
			: service.defaultApiBase;
		const nextCloud = !profileGateway ? cloudEndpoint(effectiveBase, nextProvider) : null;
		const effectiveAuth = auth ?? (isAuthentication(baseConfig["auth"]) ? baseConfig["auth"] : "auto");

		if (!profileGateway) {
			const isolatedCloudKey = nextCloud?.keyName ? allocateCloudProfileKey(nextCloud.keyName, cid, profiles) : null;
			const autoProfileKey = isolatedCloudKey ?? allocateCustomProfileKey(cid, profiles);
			const sharedLegacyCanonical =
				!isNew
				&& Boolean(change.apiKey)
				&& Boolean(nextCloud?.keyName)
				&& prevKeyName === nextCloud!.keyName
				&& (keyName === undefined || keyName === prevKeyName)
				&& Object.entries(profiles).some(
					([otherId, entry]) => otherId !== cid && entry.config["api_key_env"] === prevKeyName,
				);
			if (effectiveAuth === "google") {
				baseConfig["api_key_env"] = null;
			} else if (isNew) {
				if (keyName === undefined || keyName === "" || (nextCloud?.keyName && keyName === nextCloud.keyName)) {
					baseConfig["api_key_env"] = autoProfileKey;
				} else {
					baseConfig["api_key_env"] = keyName;
				}
			} else if (sharedLegacyCanonical) {
				baseConfig["api_key_env"] = isolatedCloudKey!;
			} else if (keyName !== undefined) {
				if (keyName === "" || (nextCloud?.keyName && keyName === nextCloud.keyName && keyName !== prevKeyName)) {
					baseConfig["api_key_env"] = autoProfileKey;
				} else {
					baseConfig["api_key_env"] = keyName;
				}
			} else if (
				(nextCloud?.keyName && !isCloudKeyForEndpoint(prevKeyName, nextCloud.keyName) &&
					(!prevKeyName || prevKeyName.startsWith("FHT_CLOUD_") || prevKeyName.startsWith("FREEHANDTS_CONNECTION_") || changingProvider))
				|| (!nextCloud && prevCloud && prevKeyName?.startsWith("FHT_CLOUD_"))
				|| changingProvider || (endpoint !== undefined && effectiveBase !== prevBase)
			) {
				baseConfig["api_key_env"] = isolatedCloudKey
					?? (prevKeyName?.startsWith("FREEHANDTS_CONNECTION_") ? prevKeyName : resolveProviderKeyEnv({ provider: nextProvider, api_base: effectiveBase }));
			}
		}
		if (auth !== undefined) {
			baseConfig["auth"] = auth;
			if (auth === "google") baseConfig["api_key_env"] = null;
		}
		const allowTiers = profileGateway !== null || nextProvider === "openai-responses";
		applyTierFields(baseConfig, change, allowTiers);

		const preview = resolveProfilePreviewConfig(baseConfig);
		const scoped = scopedKeyPatch(preview, change.apiKey, cid, profiles);
		Object.assign(baseConfig, scoped);
		const resolvedNext = { ...preview, ...scoped };
		if (change.reasoningEffort !== undefined) {
			baseConfig["reasoning_effort"] = validateEffortForConfig(change.reasoningEffort, resolvedNext, change.model, home);
		}
		checkConnection(resolvedNext);
		checkSandboxChoice(sandbox);
		await saveKey(home, resolvedNext, change.apiKey);

		const name = change.connectionName ?? existingProfile?.name ?? profileLabel(baseConfig);
		const keepModels =
			existingProfile?.models !== undefined && sameConnectionService(existingProfile.config, baseConfig);
		const cloud = cloudEndpoint(String(resolvedNext["api_base"] ?? ""), nextProvider);
		const models = keepModels
			? (cloud ? [...new Set([...existingProfile.models, change.model])] : existingProfile.models)
			: (cloud ? [change.model] : undefined);
		profiles[cid] = {
			name,
			config: baseConfig,
			...(models !== undefined ? { models } : {}),
		};
		const nextSettings: MutableJsonObject = { ...settings };
		nextSettings["active_connection"] = active;
		nextSettings["connections"] = serializeProfiles(profiles);
		if (change.makeDefault === true) {
			applyProfileToTopLevel(nextSettings, baseConfig);
			nextSettings["active_connection"] = cid;
		} else if (cid === active) {
			applyProfileToTopLevel(nextSettings, baseConfig);
		}
		if (sandbox !== undefined) {
			nextSettings["sandbox"] = sandbox;
		}
		const nonEffortExtras: SettingsChange = { ...change };
		delete (nonEffortExtras as { reasoningEffort?: ReasoningEffort }).reasoningEffort;
		applyExtraDefaults(nextSettings, nonEffortExtras);
		syncConnection(nextSettings);
		writeSettings(nextSettings, home);
	}, home);
}

export async function saveKey(home: string, config: JsonObject, key: string | undefined): Promise<void> {
	if (!key) return;
	const connection = parseAgentConfig(config);
	if (connection.provider === "copilot") {
		throw new Error("GitHub Copilot uses its SDK sign-in or environment token, not a saved API key.");
	}
	if (connection.auth === "none" || connection.auth === "google" || connection.auth === "chatgpt") {
		throw new Error("Choose API key or Automatic authentication before saving a key.");
	}
	const name = resolveProviderKeyEnv(connection);
	if (needsScopedKey(name, connection)) {
		throw new Error("Choose a key variable scoped to this endpoint in connection settings before saving a key.");
	}
	if (!name || !keyNamePattern.test(name)) throw new Error("This connection has an invalid key variable name.");
	await new AuthStore(home).setApiKey(name, key);
}

export function requireBash(home: string, mode = configuredSandboxMode(home)): void {
	if (mode === "native" && !nativeSandbox()) {
		throw new SettingsRequiredError("The native Bash sandbox is unavailable. Choose an available Bash mode in Settings.");
	}
}

export function checkSandboxChoice(mode: SandboxMode | undefined): void {
	if (mode === "native" && !nativeSandbox()) {
		throw new SettingsRequiredError("The native Bash sandbox is unavailable on this system. Choose Docker or Host Bash.");
	}
}

export function isConnectionReady(config: JsonObject, home: string): boolean {
	const model = typeof config["model"] === "string" ? config["model"].trim() : "";
	if (!model) return false;
	const connection = parseAgentConfig(config);
	if (connection.provider === "openai-chat" && !(typeof config["api_base"] === "string" && config["api_base"].trim())) {
		return false;
	}
	if (connection.provider === "anthropic" && connection.auth === "none") {
		return false;
	}
	const officialOpenAi = normalizeEndpointUrl(getProvider("openai-responses").defaultApiBase);
	if (
		connection.auth === "chatgpt" &&
		(connection.provider !== "openai-responses" || normalizeEndpointUrl(connection.api_base) !== officialOpenAi)
	) {
		return false;
	}
	const auth = new AuthStore(home);
	const problem = credentialsProblem(config, home);
	try {
		validateCredentialTarget(connection);
		if (
			problem ||
			(connection.auth === "api_key" && !connectionApiKey(connection, auth)) ||
			(connection.auth === "chatgpt" && !auth.hasLogin())
		) {
			return false;
		}
	} catch {
		return false;
	}
	return true;
}

export function readDefaultConnectionSummary(home: string): DefaultConnectionSummary {
	const rawSettings = readSettings(home);
	const defaultsConfig = newSessionConfig(home, { interactive: true, homeDir: home });
	const { active, profiles } = materializeProfiles(rawSettings);
	const parsed = parseAgentConfig(defaultsConfig);
	const activeProfile = profiles[active];
	const model = typeof defaultsConfig["model"] === "string" ? defaultsConfig["model"].trim() : "";
	const offered = modelEfforts(defaultsConfig, model, home);
	return {
		connectionId: active,
		connectionName: activeProfile?.name ?? profileLabel(rawSettings),
		provider: parsed.provider,
		model,
		reasoningEffort: parsed.reasoning_effort,
		efforts: offered,
		auth: parsed.auth,
		ready: isConnectionReady(defaultsConfig, home),
		profileCount: Object.keys(profiles).length,
		imageMaxBytes: resolveImageMaxBytes(defaultsConfig, model),
		gateway: Boolean(gatewaySetting(defaultsConfig)),
	};
}

export function parseProbeConnectionRequest(value: unknown): ProbeConnectionRequest | undefined {
	if (value === undefined) return undefined;
	if (!isJsonObject(value) || (value["scope"] !== "defaults" && value["scope"] !== "session")) {
		throw new Error("Choose which connection to test.");
	}
	const { scope, connectionId, provider, endpoint, auth, keyName, apiKey, model } = value;
	if (connectionId !== undefined && (typeof connectionId !== "string" || (connectionId !== "" && !connectionIdPattern.test(connectionId)))) {
		throw new Error("Invalid connection ID.");
	}
	if (provider !== undefined && !isProviderName(provider)) {
		throw new Error("Choose a supported API protocol.");
	}
	if (endpoint !== undefined) {
		if (typeof endpoint !== "string") {
			throw new Error("Enter an HTTP or HTTPS API address without embedded credentials, query parameters, or a fragment.");
		}
		const trimmedEndpoint = endpoint.trim();
		if (trimmedEndpoint !== "" && !safeEndpoint(trimmedEndpoint)) {
			throw new Error("Enter an HTTP or HTTPS API address without embedded credentials, query parameters, or a fragment.");
		}
	}
	if (auth !== undefined && !isAuthentication(auth)) {
		throw new Error("Choose an authentication method.");
	}
	if (keyName !== undefined) {
		if (typeof keyName !== "string") {
			throw new Error("Use letters, digits and underscores for the key variable, starting with a letter or underscore.");
		}
		const trimmedKeyName = keyName.trim();
		if (trimmedKeyName !== "" && !keyNamePattern.test(trimmedKeyName)) {
			throw new Error("Use letters, digits and underscores for the key variable, starting with a letter or underscore.");
		}
	}
	if (apiKey !== undefined && (typeof apiKey !== "string" || apiKey.length > 8192 || /[\r\n\x00]/.test(apiKey))) {
		throw new Error("Enter a single-line API key.");
	}
	if (model !== undefined && (typeof model !== "string" || model.length > 300 || /[\r\n\x00]/.test(model))) {
		throw new Error("Enter a valid model ID.");
	}
	if (scope === "session" && [connectionId, provider, endpoint, auth, keyName].some((part) => part !== undefined)) {
		throw new Error("Existing sessions keep their connection settings.");
	}
	return {
		scope,
		...(connectionId !== undefined ? { connectionId } : {}),
		...(provider !== undefined ? { provider } : {}),
		...(endpoint !== undefined ? { endpoint: endpoint.trim() } : {}),
		...(auth !== undefined ? { auth } : {}),
		...(keyName !== undefined ? { keyName: keyName.trim() } : {}),
		...(apiKey !== undefined ? { apiKey: apiKey.trim() } : {}),
		...(model !== undefined ? { model: model.trim() } : {}),
	};
}

export async function probeDesktopConnection(
	home: string,
	selectedSessionCfg: JsonObject | null,
	rawRequest?: unknown,
	timeoutMs: number = 5_000,
): Promise<ConnectionProbeResult> {
	const rawApiKey = isJsonObject(rawRequest) && typeof rawRequest["apiKey"] === "string"
		? rawRequest["apiKey"].trim()
		: "";
	const secrets: Array<string | null | undefined> = [rawApiKey];
	try {
		const request = parseProbeConnectionRequest(rawRequest);
		const store = new AuthStore(home);
		const officialOpenAiBase = normalizeEndpointUrl(getProvider("openai-responses").defaultApiBase);

		let baseline: JsonObject | null = null;
		let targetProvider: ProviderName;
		let targetApiBase: string;
		let targetAuth: AuthMode;
		let targetKeyName: string;
		let baselineProvider: ProviderName | null = null;
		let baselineRawBase = "";
		let baselineKeyName: string | null = null;
		let baselineAuth: AuthMode | null = null;
		let preservedHiddenEndpoint = false;
		const typedApiKey = request?.apiKey ?? "";

		if (!request) {
			baseline = newSessionConfig(home, { interactive: true, homeDir: home });
			baselineProvider = isProviderName(baseline["provider"]) ? baseline["provider"] : "openai-responses";
			const service = getProvider(baselineProvider);
			baselineRawBase = typeof baseline["api_base"] === "string" && baseline["api_base"]
				? baseline["api_base"]
				: service.defaultApiBase;
			baselineKeyName = connectionIdentityBase(baseline)[2];
			baselineAuth = effectiveAuthMode(baseline);
			targetProvider = baselineProvider;
			targetApiBase = baselineRawBase;
			targetAuth = baselineAuth;
			targetKeyName = baselineKeyName;
			preservedHiddenEndpoint = Boolean(baselineRawBase && !safeEndpoint(baselineRawBase));
		} else if (request.scope === "session") {
			if (!selectedSessionCfg) {
				return { ok: false, count: 0, error: "Open a session first." };
			}
			baseline = selectedSessionCfg;
			baselineProvider = isProviderName(baseline["provider"]) ? baseline["provider"] : "openai-responses";
			const service = getProvider(baselineProvider);
			baselineRawBase = typeof baseline["api_base"] === "string" && baseline["api_base"]
				? baseline["api_base"]
				: service.defaultApiBase;
			baselineKeyName = connectionIdentityBase(baseline)[2];
			baselineAuth = effectiveAuthMode(baseline);
			targetProvider = baselineProvider;
			targetApiBase = baselineRawBase;
			targetAuth = baselineAuth;
			targetKeyName = baselineKeyName;
			preservedHiddenEndpoint = Boolean(baselineRawBase && !safeEndpoint(baselineRawBase));
		} else {
			const rawSettings = readSettings(home);
			const { active, profiles } = materializeProfiles(rawSettings);
			const creatingProfile = request.connectionId === "";
			if (!creatingProfile) {
				const cid = request.connectionId ?? active;
				const profile = profiles[cid];
				if (!profile) {
					return { ok: false, count: 0, error: "Connection not found." };
				}
				const profileGateway = gatewaySetting(profile.config);
				if (profileGateway) {
					if ([request.provider, request.endpoint, request.auth, request.keyName].some((part) => part !== undefined)) {
						return { ok: false, count: 0, error: "FreeHandTS gateway settings control this connection." };
					}
					baseline = resolveProfilePreviewConfig({
						...profile.config,
						...(request.model ? { model: request.model } : {}),
					});
				} else {
					baseline = resolveProfilePreviewConfig(profile.config);
				}
				baselineProvider = isProviderName(baseline["provider"]) ? baseline["provider"] : "openai-responses";
				const baselineService = getProvider(baselineProvider);
				baselineRawBase = typeof baseline["api_base"] === "string" && baseline["api_base"]
					? baseline["api_base"]
					: baselineService.defaultApiBase;
				baselineKeyName = connectionIdentityBase(baseline)[2];
				baselineAuth = effectiveAuthMode(baseline);
			}

			targetProvider = request.provider ?? baselineProvider ?? "openai-responses";
			const targetService = getProvider(targetProvider);
			const baselineHidden = baseline !== null && connectionView(baseline, store, baseline).endpointHidden;
			if (request.endpoint === undefined) {
				if (baseline !== null && targetProvider === baselineProvider) {
					targetApiBase = baselineRawBase;
					preservedHiddenEndpoint = baselineHidden;
				} else {
					targetApiBase = targetService.defaultApiBase;
				}
			} else if (request.endpoint === "") {
				if (baseline !== null && baselineHidden && targetProvider === baselineProvider) {
					targetApiBase = baselineRawBase;
					preservedHiddenEndpoint = true;
				} else {
					targetApiBase = targetService.defaultApiBase;
				}
			} else {
				targetApiBase = request.endpoint;
			}
			targetAuth = request.auth ?? (baseline !== null && baselineAuth !== null ? baselineAuth : "auto");
			const probeRoute = cloudEndpoint(targetApiBase, targetProvider);
			if (request.keyName !== undefined) {
				targetKeyName = request.keyName;
			} else if (baseline !== null && targetProvider === baselineProvider && baselineKeyName !== null) {
				const endpointChanged = normalizeEndpointUrl(targetApiBase) !== normalizeEndpointUrl(baselineRawBase);
				targetKeyName = endpointChanged
					&& baselineKeyName.startsWith("FHT_CLOUD_")
					&& !isCloudKeyForEndpoint(baselineKeyName, probeRoute?.keyName)
					? ""
					: baselineKeyName;
			} else {
				targetKeyName = creatingProfile ? "" : resolveProviderKeyEnv({ provider: targetProvider, api_base: targetApiBase }) ?? "";
			}
		}

		if (baselineKeyName) {
			secrets.push(store.resolveApiKey(baselineKeyName));
		}
		if (!preservedHiddenEndpoint && targetApiBase && !safeEndpoint(targetApiBase)) {
			return {
				ok: false,
				count: 0,
				error: "Enter an HTTP or HTTPS API address without embedded credentials, query parameters, or a fragment.",
			};
		}

		const route = cloudEndpoint(targetApiBase, targetProvider);
		checkConnection({
			provider: targetProvider,
			api_base: targetApiBase,
			auth: targetAuth,
			api_key_env: targetAuth === "google" ? null : (targetKeyName || route?.keyName || null),
			model: request?.model || (typeof baseline?.["model"] === "string" && baseline["model"] ? baseline["model"] : "probe"),
		});
		if (!targetApiBase) {
			return { ok: false, count: 0, error: "Enter the API address for this connection." };
		}
		if (targetProvider === "copilot") {
			if (typedApiKey) {
				return { ok: false, count: 0, error: "Sign in with GitHub Copilot or use a supported environment token instead of an API key." };
			}
			const list = await probeRemoteModels({ provider: targetProvider, apiBase: targetApiBase, token: null, homeDir: home, timeoutMs });
			return { ok: true, count: list.length, models: list.map((item) => item.slug) };
		}
		if (route && !hasCloudModelCatalog(route.service)) {
			return { ok: false, count: 0, unavailable: true, error: cloudCatalogMessage(route.spec.label) };
		}

		const normalizedTarget = normalizeEndpointUrl(targetApiBase);
		const normalizedBaseline = baseline !== null ? normalizeEndpointUrl(baselineRawBase) : "";
		const isOfficialOpenAi = targetProvider === "openai-responses" && normalizedTarget === officialOpenAiBase;

		let token: string | null = null;
		if (targetAuth === "none") {
			if (typedApiKey) {
				return { ok: false, count: 0, error: "Choose API key or Automatic authentication before testing with an API key." };
			}
			token = null;
		} else if (targetAuth === "chatgpt") {
			if (typedApiKey) {
				return { ok: false, count: 0, error: "Choose API key or Automatic authentication before testing with an API key." };
			}
			if (!isOfficialOpenAi) {
				return { ok: false, count: 0, error: "ChatGPT sign-in uses the official OpenAI Responses connection." };
			}
			if (!store.hasLogin()) {
				return { ok: false, count: 0, error: "No ChatGPT sign-in is saved." };
			}
			token = await store.accessToken();
		} else if (typedApiKey) {
			token = typedApiKey;
		} else {
			const originChanged =
				baseline === null ||
				normalizedTarget !== normalizedBaseline ||
				targetProvider !== baselineProvider;
			const keyNameChanged = baseline !== null && targetKeyName !== baselineKeyName;
			const authEscalated = baseline !== null && baselineAuth === "none";
			const hasStoredOrEnvKey = targetKeyName !== "" && Boolean(store.resolveApiKey(targetKeyName));
			const hasOAuthLogin = store.hasLogin();

			if (originChanged) {
				if (
					targetAuth === "api_key" ||
					targetProvider === "anthropic" ||
					targetProvider === "gemini" ||
					hasStoredOrEnvKey ||
					(hasOAuthLogin && (targetProvider === "openai-responses" || baselineProvider === "openai-responses"))
				) {
					return {
						ok: false,
						count: 0,
						error: "Enter the API key for this new address before testing, or choose No authentication.",
					};
				}
				token = null;
			} else if (keyNameChanged || authEscalated) {
				if (
					targetAuth === "api_key" ||
					targetProvider === "anthropic" ||
					targetProvider === "gemini" ||
					hasStoredOrEnvKey ||
					(isOfficialOpenAi && hasOAuthLogin)
				) {
					return {
						ok: false,
						count: 0,
						error: "Enter the API key or save these connection changes before testing.",
					};
				}
				token = null;
			} else if (
				targetAuth === "auto" &&
				isOfficialOpenAi &&
				!(targetKeyName && targetKeyName !== "OPENAI_API_KEY" && hasStoredOrEnvKey) &&
				hasOAuthLogin
			) {
				token = await store.accessToken();
			} else {
				token = targetKeyName
					? connectionApiKey(
							{ provider: targetProvider, api_base: targetApiBase, auth: targetAuth, api_key_env: targetKeyName },
							store,
						)
					: null;
				if (targetAuth === "api_key" && !token) {
					return {
						ok: false,
						count: 0,
						error: `No API key found${targetKeyName ? ` for ${targetKeyName}` : ""}. Enter a key before testing.`,
					};
				}
			}
		}

		if (token) secrets.push(token);
		const listed = await probeRemoteModels({
			token,
			apiBase: targetApiBase,
			provider: targetProvider,
			timeoutMs,
		});
		const models = listed.map((item) => item.slug);
		const efforts = buildModelEffortsMap({ provider: targetProvider, api_base: targetApiBase }, models, home);
		return { ok: true, count: listed.length, models, efforts };
	} catch (err) {
		return { ok: false, count: 0, error: safeProbeError(err, secrets) };
	}
}

export function requireCredentials(config: JsonObject, home: string): void {
	const connection = parseAgentConfig(config);
	const auth = new AuthStore(home);
	const problem = credentialsProblem(config, home);
	if (problem || (connection.auth === "api_key" && !connectionApiKey(connection, auth)) ||
		(connection.auth === "chatgpt" && !auth.hasLogin())) {
		throw new SettingsRequiredError("This session needs credentials. Set its API key or open a new session with another connection.", "session");
	}
}

function checkConnection(raw: JsonObject): void {
	const config = parseAgentConfig(raw);
	validateCredentialTarget(config);
	if (config.provider === "openai-chat" && !raw["api_base"]) {
		throw new Error("Enter the API address for this OpenAI-compatible service.");
	}
	if (config.auth === "chatgpt" && (config.provider !== "openai-responses" ||
		normalizeEndpointUrl(config.api_base) !== normalizeEndpointUrl(getProvider("openai-responses").defaultApiBase))) {
		throw new Error("ChatGPT sign-in uses the official OpenAI Responses connection.");
	}
	if (config.provider === "anthropic" && config.auth === "none") {
		throw new Error("Anthropic Messages currently requires an API key; use an API-key connection.");
	}
}

function readModelOptionsView(raw: JsonObject): Readonly<Record<string, ModelOptionView>> {
	const rawOptions = raw["model_options"];
	if (!isJsonObject(rawOptions)) return {};
	const out: Record<string, ModelOptionView> = {};
	for (const [modelId, entry] of Object.entries(rawOptions)) {
		if (!isJsonObject(entry)) continue;
		out[modelId] = {
			...(typeof entry["service_tier"] === "string" ? { serviceTier: entry["service_tier"] } : {}),
		};
	}
	return out;
}

function connectionView(raw: JsonObject, store: AuthStore, tierSource: JsonObject): Connection {
	const config = parseAgentConfig(raw);
	const provider = getProvider(config.provider);
	const keyName = config.auth === "google" ? "" : resolveProviderKeyEnv(config) ?? "";
	const rawEndpoint = typeof raw["api_base"] === "string" ? raw["api_base"] : provider.defaultApiBase;
	const route = cloudEndpoint(config.api_base, config.provider);
	let key: string | null = null;
	if (config.auth !== "google") {
		if (isCloudKeyForEndpoint(keyName, route?.keyName)) {
			try {
				key = connectionApiKey(config, store);
			} catch {
				key = null;
			}
		} else {
			key = store.resolveApiKey(keyName);
		}
	}
	const endpoint = (key && rawEndpoint.includes(key)) ? "" : safeEndpoint(rawEndpoint);
	const rawTier = tierSource["service_tier"];
	const serviceTier = typeof rawTier === "string" && rawTier.length > 0 ? rawTier : null;
	return {
		provider: config.provider,
		model: typeof raw["model"] === "string" ? raw["model"] : "",
		endpoint,
		endpointHidden: Boolean(rawEndpoint && !endpoint),
		auth: config.auth,
		keyName,
		keySource: (process.env[keyName]?.trim() || (key && !store.apiKeys()[keyName])) ? "environment" : key ? "saved" : "missing",
		gateway: gatewaySetting(raw) !== null,
		serviceTier,
		modelOptions: readModelOptionsView(tierSource),
	};
}

function safeEndpoint(value: string): string {
	try {
		const url = new URL(value);
		if (value.length <= 2048 && (url.protocol === "https:" || url.protocol === "http:") &&
			!url.username && !url.password && !url.search && !url.hash && !/\s/.test(value)) {
			return value;
		}
	} catch {}
	return "";
}

function isAuthentication(value: unknown): value is AuthMode {
	return value === "google" || value === "auto" || value === "api_key" || value === "none" || value === "chatgpt";
}

function collectKnownModels(home: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	const add = (slug: string) => {
		const trimmed = slug.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		out.push(trimmed);
	};
	for (const spec of Object.values(SERVICES)) {
		if (spec.model) add(spec.model);
	}
	const cache = readModelsCache(home);
	const cached = isJsonObject(cache["models"]) ? cache["models"] : {};
	for (const slug of Object.keys(cached)) add(slug);
	for (const slug of Object.keys(CONTEXT_WINDOWS)) add(slug);
	return out;
}

function isSandbox(value: unknown): value is SandboxMode {
	return value === "native" || value === "docker" || value === "host";
}
