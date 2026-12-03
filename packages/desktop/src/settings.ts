import { AuthStore, getProvider, isJsonObject, isProviderName, parseAgentConfig, type AuthMode, type JsonObject, type ProviderName } from "@freehand/core";
import { configuredSandboxMode, credentialsProblem, gatewayRoute, gatewaySetting, nativeSandbox, newSessionConfig, readSettings, withSettingsLock, writeSettings, type SandboxMode } from "@freehand/host";
import type { Connection, Settings, SettingsChange } from "./protocol.js";

const providers: readonly ProviderName[] = ["openai-responses", "openai-chat", "anthropic", "gemini"];
const keyNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;

export class SettingsRequiredError extends Error {
	public constructor(message: string, public readonly scope: SettingsChange["scope"] = "defaults") {
		super(message);
	}
}

export function readDesktopSettings(home: string, session: JsonObject | null): Settings {
	const store = new AuthStore(home);
	return {
		defaults: connectionView(newSessionConfig(home, { interactive: true, homeDir: home }), store),
		session: session && connectionView(session, store),
		sandbox: configuredSandboxMode(home),
		nativeSandbox: nativeSandbox(),
		windows: process.platform === "win32",
		signedIn: store.hasLogin(),
		providers: providers.map((name) => {
			const provider = getProvider(name);
			return { name, endpoint: provider.defaultApiBase, keyName: provider.defaultApiKeyEnv };
		}),
	};
}

export function parseSettingsChange(value: unknown): SettingsChange {
	if (!isJsonObject(value) || (value["scope"] !== "defaults" && value["scope"] !== "session")) {
		throw new Error("Choose which connection to edit.");
	}
	const { model, provider, endpoint, keyName, auth, apiKey, sandbox } = value;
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
	if (value["scope"] === "session" && [provider, endpoint, keyName, auth, sandbox].some((part) => part !== undefined)) {
		throw new Error("Existing sessions keep their connection settings.");
	}
	return { scope: value["scope"], model: model.trim(), provider, endpoint, keyName, auth, apiKey: apiKey?.trim(), sandbox };
}

export async function saveDefaults(home: string, change: SettingsChange): Promise<void> {
	await withSettingsLock(async () => {
		const settings = readSettings(home);
		const gateway = gatewaySetting(settings);
		const { provider, endpoint, keyName, auth, sandbox } = change;
		if (gateway && [provider, endpoint, keyName, auth].some((part) => part !== undefined)) {
			throw new Error("Freehand gateway settings control this connection.");
		}
		const current = newSessionConfig(home, { interactive: true, homeDir: home });
		const changingProvider = provider !== undefined && provider !== current["provider"];
		const service = getProvider(provider ?? parseAgentConfig(current).provider);
		const patch = {
			model: change.model,
			...(provider !== undefined ? { provider } : {}),
			...(endpoint !== undefined || changingProvider ? { api_base: endpoint || service.defaultApiBase } : {}),
			...(keyName !== undefined || changingProvider ? { api_key_env: keyName ?? service.defaultApiKeyEnv } : {}),
			...(auth !== undefined ? { auth } : {}),
			...(sandbox !== undefined ? { sandbox } : {}),
		};
		const next = {
			...current,
			...patch,
			...(gateway ? gatewayRoute(change.model, gateway) : {}),
		};
		const nextSettings = { ...settings, ...patch };
		checkConnection(next);
		checkSandboxChoice(sandbox);
		await saveKey(home, next, change.apiKey);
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
}

function connectionView(raw: JsonObject, store: AuthStore): Connection {
	const config = parseAgentConfig(raw);
	const provider = getProvider(config.provider);
	const keyName = config.api_key_env || provider.defaultApiKeyEnv;
	const rawEndpoint = typeof raw["api_base"] === "string" ? raw["api_base"] : provider.defaultApiBase;
	const key = store.resolveApiKey(keyName);
	const endpoint = (key && rawEndpoint.includes(key)) ? "" : safeEndpoint(rawEndpoint);
	return {
		provider: config.provider,
		model: typeof raw["model"] === "string" ? raw["model"] : "",
		endpoint,
		endpointHidden: Boolean(rawEndpoint && !endpoint),
		auth: config.auth,
		keyName,
		keySource: process.env[keyName]?.trim() ? "environment" : key ? "saved" : "missing",
		gateway: gatewaySetting(raw) !== null,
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

function isSandbox(value: unknown): value is SandboxMode {
	return value === "native" || value === "docker" || value === "host";
}
