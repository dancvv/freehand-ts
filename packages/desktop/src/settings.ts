import { randomUUID } from "node:crypto";
import {
	AuthStore,
	DEFAULT_COMPACTION,
	getProvider,
	isJsonObject,
	isProviderName,
	parseAgentConfig,
	parseCompactionSettings,
	parseServiceTier,
	type AuthMode,
	type CompactionSettings,
	type JsonObject,
	type MutableJsonObject,
	type ProviderName,
	type ReasoningEffort,
} from "@freehandts/core";
import {
	configuredSandboxMode,
	CONTEXT_WINDOWS,
	credentialsProblem,
	DEFAULT_SESSION_MODEL,
	gatewayRoute,
	gatewaySetting,
	nativeSandbox,
	newSessionConfig,
	readModelsCache,
	readSessionConfig,
	readSettings,
	SERVICES,
	syncConnection,
	withSettingsLock,
	writeSessionConfig,
	writeSettings,
	type SandboxMode,
} from "@freehandts/host";
import type { FreehandSession, SessionEdit } from "@freehandts/sdk";
import { applyMcpMutation, applyUserSkillMutation, listMcpServers, listUserSkills } from "./settings-extensions.js";
import type {
	Connection,
	ConnectionProfile,
	McpMutation,
	ModelOptionView,
	Settings,
	SettingsChange,
	SkillMutation,
	ToolVisibilityMode,
	UiLanguage,
} from "./protocol.js";

const providers: readonly ProviderName[] = ["openai-responses", "openai-chat", "anthropic", "gemini"];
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
	"service_tier",
] as const;

const DEFAULT_MODELS_BY_PROVIDER: Readonly<Record<ProviderName, string | null>> = {
	"openai-responses": DEFAULT_SESSION_MODEL,
	anthropic: "claude-opus-5-5",
	gemini: "gemini-4-neon",
	"openai-chat": null,
};

export class SettingsRequiredError extends Error {
	public constructor(message: string, public readonly scope: SettingsChange["scope"] = "defaults") {
		super(message);
	}
}

function cloneJsonObject(value: JsonObject): MutableJsonObject {
	return structuredClone(value) as MutableJsonObject;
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

function connectionIdentityBase(config: JsonObject): readonly [ProviderName, string, string] {
	const provName: ProviderName = isProviderName(config["provider"]) ? config["provider"] : "openai-responses";
	const prov = getProvider(provName);
	const base = (typeof config["api_base"] === "string" && config["api_base"] ? config["api_base"] : prov.defaultApiBase)
		.replace(/\/+$/, "");
	const env = typeof config["api_key_env"] === "string" && config["api_key_env"] ? config["api_key_env"] : prov.defaultApiKeyEnv;
	return [provName, base, env];
}

function profileLabel(config: JsonObject): string {
	if (gatewaySetting(config)) return "Gateway";
	const [prov, base, env] = connectionIdentityBase(config);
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
			profiles[cid] = {
				name: entry["name"],
				config: cloneJsonObject(entry["config"]),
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
			profiles[active] = {
				name: profiles[active]!.name,
				config: topLevel,
			};
		}
	}
	return { active, profiles };
}

function serializeProfiles(profiles: Record<string, StoredProfile>): MutableJsonObject {
	const out: MutableJsonObject = {};
	for (const [cid, profile] of Object.entries(profiles)) {
		out[cid] = { name: profile.name, config: profile.config };
	}
	return out;
}

function applyProfileToTopLevel(data: MutableJsonObject, config: JsonObject): void {
	for (const key of CONNECTION_CONFIG_KEYS) {
		delete data[key];
	}
	for (const key of CONNECTION_CONFIG_KEYS) {
		if (Object.hasOwn(config, key) && config[key] !== undefined) {
			data[key] = structuredClone(config[key]);
		}
	}
	if (!isProviderName(data["provider"])) {
		data["provider"] = "openai-responses";
	}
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
		api_key_env: prov.defaultApiKeyEnv,
		...(prov.defaultApiBase ? { api_base: prov.defaultApiBase } : {}),
		...profileConfig,
	};
}

export function readDesktopSettings(home: string, session: JsonObject | null): Settings {
	const store = new AuthStore(home);
	const rawSettings = readSettings(home);
	const defaultsConfig = newSessionConfig(home, { interactive: true, homeDir: home });
	const { active, profiles } = materializeProfiles(rawSettings);
	const connections: ConnectionProfile[] = Object.entries(profiles).map(([id, profile]) => ({
		id,
		name: profile.name,
		active: id === active,
		connection: connectionView(resolveProfilePreviewConfig(profile.config), store, profile.config),
	}));
	const rawTheme = rawSettings["theme"];
	const theme = rawTheme === "light" ? "light" : rawTheme === "auto" ? "system" : rawTheme === "dark" ? "dark" : undefined;
	const rawToolVis = rawSettings["tool_visibility"];
	const toolVisibility: ToolVisibilityMode =
		rawToolVis === "hide_successful" || rawToolVis === "hide_all" || rawToolVis === "zen"
			? rawToolVis
			: "show_all";
	const rawLang = rawSettings["language"];
	const language: UiLanguage = rawLang === "zh-CN" ? "zh-CN" : "en";
	return {
		defaults: connectionView(defaultsConfig, store, rawSettings),
		session: session && connectionView(session, store, session),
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
		knownModels: collectKnownModels(home),
		toolVisibility,
		language,
		...(theme !== undefined ? { theme } : {}),
		providers: providers.map((name) => {
			const provider = getProvider(name);
			return { name, endpoint: provider.defaultApiBase, keyName: provider.defaultApiKeyEnv };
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
		operation,
		connectionId,
		connectionName,
		makeDefault,
		confirm,
		model,
		reasoningEffort,
		theme,
		toolVisibility,
		language,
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
	if (operation !== undefined && operation !== "save" && operation !== "activate" && operation !== "delete") {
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
	const parsedCompaction = compaction === undefined ? undefined : parseCompactionSettings(compaction);
	const parsedSkill = parseSkillMutation(skill);
	const parsedMcp = parseMcpMutation(mcp);
	if (value["scope"] === "session" && [
		operation,
		connectionId,
		connectionName,
		makeDefault,
		confirm,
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
	if (operation === "activate" || operation === "delete") {
		if (!connectionId) throw new Error("Choose a connection.");
		if (operation === "delete" && confirm !== true) throw new Error("Confirm connection removal.");
		return {
			scope: "defaults",
			operation,
			connectionId,
			...(confirm !== undefined ? { confirm } : {}),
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
	const featureOnly = (model === undefined || model === "")
		&& (parsedCompaction !== undefined || nextQuestion !== undefined || parsedEffort !== undefined || parsedTheme !== undefined || parsedToolVisibility !== undefined || parsedLanguage !== undefined)
		&& [provider, endpoint, keyName, auth, apiKey, serviceTier, modelTierOverrides, sandbox, connectionId, connectionName, makeDefault].every(
			(part) => part === undefined,
		);
	if (featureOnly) {
		return {
			scope: value["scope"],
			model: "",
			...(parsedEffort !== undefined ? { reasoningEffort: parsedEffort } : {}),
			...(parsedTheme !== undefined ? { theme: parsedTheme } : {}),
			...(parsedToolVisibility !== undefined ? { toolVisibility: parsedToolVisibility } : {}),
			...(parsedLanguage !== undefined ? { language: parsedLanguage } : {}),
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
	if (keyName !== undefined && (typeof keyName !== "string" || !keyNamePattern.test(keyName))) {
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
		...(syncDefaults !== undefined ? { syncDefaults } : {}),
		provider,
		endpoint,
		keyName,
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
	if (change.compaction !== undefined) {
		target["compaction"] = structuredClone(change.compaction) as unknown as MutableJsonObject;
	}
	if (change.nextQuestion !== undefined) {
		if (change.nextQuestion) target["next_question"] = true;
		else delete target["next_question"];
	}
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
	if (change.reasoningEffort && change.reasoningEffort !== session.agent.cfg.reasoning_effort) {
		edit.setReasoningEffort(change.reasoningEffort);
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
	if (change.syncDefaults && (change.model || change.reasoningEffort !== undefined)) {
		await withSettingsLock(() => {
			const nextSettings: MutableJsonObject = { ...readSettings(home) };
			if (change.model) nextSettings["model"] = change.model;
			if (change.reasoningEffort !== undefined) nextSettings["reasoning_effort"] = change.reasoningEffort;
			syncConnection(nextSettings);
			writeSettings(nextSettings, home);
		}, home);
	}
	await saveKey(home, readSessionConfig(session.sessionDir), change.apiKey);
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
		if (!change.model && change.operation === undefined && (change.compaction !== undefined || change.nextQuestion !== undefined || change.reasoningEffort !== undefined || change.theme !== undefined || change.toolVisibility !== undefined || change.language !== undefined)) {
			const nextSettings: MutableJsonObject = { ...settings };
			applyExtraDefaults(nextSettings, change);
			writeSettings(nextSettings, home);
			return;
		}
		const operation = change.operation ?? "save";
		if (operation === "activate") {
			const { active, profiles } = materializeProfiles(settings);
			const cid = change.connectionId ?? "";
			const target = profiles[cid];
			if (!target) throw new Error("Connection not found.");
			const provName: ProviderName = isProviderName(target.config["provider"]) ? target.config["provider"] : "openai-responses";
			const hasModel = (typeof target.config["model"] === "string" && target.config["model"].trim().length > 0)
				|| DEFAULT_MODELS_BY_PROVIDER[provName] !== null;
			if (!hasModel) {
				throw new Error("Choose a default model before using this connection for new conversations.");
			}
			const nextSettings: MutableJsonObject = { ...settings };
			profiles[active] = { name: profiles[active]!.name, config: extractConnectionConfig(nextSettings) };
			applyProfileToTopLevel(nextSettings, target.config);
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
			const changingProvider = provider !== undefined && provider !== current["provider"];
			const nextProvider = provider ?? parseAgentConfig(current).provider;
			const service = getProvider(nextProvider);
			const patch: MutableJsonObject = {
				model: change.model,
				...(provider !== undefined ? { provider } : {}),
				...(endpoint !== undefined || changingProvider ? { api_base: endpoint || service.defaultApiBase } : {}),
				...(keyName !== undefined || changingProvider ? { api_key_env: keyName ?? service.defaultApiKeyEnv } : {}),
				...(auth !== undefined ? { auth } : {}),
				...(sandbox !== undefined ? { sandbox } : {}),
			};
			const nextSettings: MutableJsonObject = { ...settings, ...patch };
			const allowTiers = gateway !== null || nextProvider === "openai-responses";
			applyTierFields(nextSettings, change, allowTiers);
			applyExtraDefaults(nextSettings, change);
			const next = {
				...current,
				...patch,
				...(gateway ? gatewayRoute(change.model, gateway) : {}),
			};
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

		baseConfig["provider"] = nextProvider;
		baseConfig["model"] = change.model;
		if (endpoint !== undefined || changingProvider) {
			const nextBase = endpoint || service.defaultApiBase;
			if (nextBase) baseConfig["api_base"] = nextBase;
			else delete baseConfig["api_base"];
		}
		if (isNew) {
			if (keyName !== undefined) baseConfig["api_key_env"] = keyName;
			else if (!profileGateway) baseConfig["api_key_env"] = `FREEHANDTS_CONNECTION_${cid.toUpperCase()}_API_KEY`;
		} else if (keyName !== undefined || changingProvider) {
			baseConfig["api_key_env"] = keyName ?? service.defaultApiKeyEnv;
		}
		if (auth !== undefined) {
			baseConfig["auth"] = auth;
		}
		const allowTiers = profileGateway !== null || nextProvider === "openai-responses";
		applyTierFields(baseConfig, change, allowTiers);

		const resolvedNext = resolveProfilePreviewConfig(baseConfig);
		checkConnection(resolvedNext);
		checkSandboxChoice(sandbox);
		await saveKey(home, resolvedNext, change.apiKey);

		const name = change.connectionName ?? existingProfile?.name ?? profileLabel(baseConfig);
		profiles[cid] = { name, config: baseConfig };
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
		applyExtraDefaults(nextSettings, change);
		syncConnection(nextSettings);
		writeSettings(nextSettings, home);
	}, home);
}

export async function saveKey(home: string, config: JsonObject, key: string | undefined): Promise<void> {
	if (!key) return;
	const connection = parseAgentConfig(config);
	const name = connection.api_key_env || getProvider(connection.provider).defaultApiKeyEnv;
	if (!keyNamePattern.test(name)) throw new Error("This connection has an invalid key variable name.");
	if (connection.auth === "none" || connection.auth === "chatgpt") {
		throw new Error("Choose API key or Automatic authentication before saving a key.");
	}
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

export function requireCredentials(config: JsonObject, home: string): void {
	const connection = parseAgentConfig(config);
	const auth = new AuthStore(home);
	const name = connection.api_key_env || getProvider(connection.provider).defaultApiKeyEnv;
	const problem = credentialsProblem(config, home);
	if (problem || (connection.auth === "api_key" && !auth.resolveApiKey(name)) ||
		(connection.auth === "chatgpt" && !auth.hasLogin())) {
		throw new SettingsRequiredError("This session needs credentials. Set its API key or open a new session with another connection.", "session");
	}
}

function checkConnection(raw: JsonObject): void {
	const config = parseAgentConfig(raw);
	if (config.provider === "openai-chat" && !raw["api_base"]) {
		throw new Error("Enter the API address for this OpenAI-compatible service.");
	}
	if (config.auth === "chatgpt" && (config.provider !== "openai-responses" ||
		config.api_base.replace(/\/+$/, "") !== getProvider("openai-responses").defaultApiBase)) {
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
	const keyName = config.api_key_env || provider.defaultApiKeyEnv;
	const rawEndpoint = typeof raw["api_base"] === "string" ? raw["api_base"] : provider.defaultApiBase;
	const key = store.resolveApiKey(keyName);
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
		keySource: process.env[keyName]?.trim() ? "environment" : key ? "saved" : "missing",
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
	return value === "auto" || value === "api_key" || value === "none" || value === "chatgpt";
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
