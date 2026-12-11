import { createHash } from "node:crypto";
import { AuthStore, NeedLoginError } from "./auth.js";
import { CLOUD_PRESETS, cloudEndpoint, isCloudKeyForEndpoint } from "./cloud-presets.js";
import { abortable, googleAdcCredentials, type GoogleAdcCredentials } from "./google-adc.js";
import { COPILOT_ENDPOINT, type AgentConfig } from "./types.js";

export type CredentialKind = "chatgpt" | "api_key" | "google" | "none";
type Connection = Pick<AgentConfig, "provider" | "api_base" | "api_key_env" | "auth">;

const providerKeys = {
	"openai-responses": { host: "api.openai.com", name: "OPENAI_API_KEY" },
	"openai-chat": { host: "api.openai.com", name: "OPENAI_API_KEY" },
	anthropic: { host: "api.anthropic.com", name: "ANTHROPIC_API_KEY" },
	gemini: { host: "generativelanguage.googleapis.com", name: "GEMINI_API_KEY" },
	copilot: { host: "api.githubcopilot.com", name: "COPILOT_GITHUB_TOKEN" },
} as const;

function matchesProviderHost(base: string, host: string): boolean {
	const url = URL.parse(base);
	return url?.protocol === "https:" && url.host === host;
}

export function resolveProviderKeyEnv(cfg: Pick<AgentConfig, "provider" | "api_base"> & {
	api_key_env?: AgentConfig["api_key_env"];
}): string | null {
	if (cfg.api_key_env !== undefined) return cfg.api_key_env || null;
	const { host, name } = providerKeys[cfg.provider];
	if (!cfg.api_base) return name;
	return matchesProviderHost(cfg.api_base, host) ? name : null;
}

export function needsScopedKey(name: string | null, cfg: Pick<AgentConfig, "provider" | "api_base">): boolean {
	if (!name) return true;
	const owner = Object.values(providerKeys).find((entry) => entry.name === name);
	if (!owner) return false;
	if (!cfg.api_base) return providerKeys[cfg.provider].name !== name;
	return !matchesProviderHost(cfg.api_base, owner.host);
}

export function planSignsConfig(cfg: Connection, store: AuthStore): boolean {
	if (
		cfg.provider !== "openai-responses" ||
		(cfg.api_base || "https://api.openai.com/v1").replace(/\/+$/, "") !== "https://api.openai.com/v1"
	) {
		return false;
	}
	if (cfg.auth !== "auto") return cfg.auth === "chatgpt";
	if (cfg.api_key_env && cfg.api_key_env !== "OPENAI_API_KEY" && store.resolveApiKey(cfg.api_key_env)) {
		return false;
	}
	return store.hasLogin();
}

export function validateCredentialTarget(cfg: Connection): void {
	if (cfg.provider === "copilot") {
		if (cfg.auth !== "auto" || (cfg.api_base || COPILOT_ENDPOINT).replace(/\/+$/, "") !== COPILOT_ENDPOINT) {
			throw new Error("GitHub Copilot uses its SDK account and endpoint.");
		}
		return;
	}
	const route = cloudEndpoint(cfg.api_base, cfg.provider);
	if (cfg.auth === "google" && route?.spec.key !== null) {
		throw new Error("Google ADC requires a Google Vertex AI project endpoint and its matching API protocol.");
	}
	if (
		cfg.auth === "chatgpt" &&
		(cfg.provider !== "openai-responses" ||
			(cfg.api_base || "https://api.openai.com/v1").replace(/\/+$/, "") !== "https://api.openai.com/v1")
	) {
		throw new Error("ChatGPT sign-in uses the official OpenAI Responses connection.");
	}
	const name = cfg.api_key_env;
	if (
		name &&
		((name.startsWith("FHT_CLOUD_") && !isCloudKeyForEndpoint(name, route?.keyName ?? null)) ||
			(Object.values(CLOUD_PRESETS).some((spec) => spec.key === name) && name !== route?.spec.key))
	) {
		throw new Error("The saved cloud key belongs to a different endpoint. Choose the key for this connection.");
	}
}

export function cloudProfileKeyName(baseKeyName: string, profileId: string): string {
	const tag = createHash("sha256").update(profileId).digest("hex").slice(0, 12).toUpperCase();
	const maxSuffix = Math.max(4, 100 - baseKeyName.length - 2);
	if (maxSuffix <= 12) {
		return `${baseKeyName}__${tag.slice(0, maxSuffix)}`;
	}
	const rawPrefix = profileId
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	const prefixBudget = Math.min(16, maxSuffix - 13);
	const prefix = rawPrefix.slice(0, prefixBudget).replace(/_+$/, "");
	return prefix ? `${baseKeyName}__${prefix}_${tag}` : `${baseKeyName}__${tag}`;
}

export function connectionApiKey(cfg: Connection, store: AuthStore): string | null {
	validateCredentialTarget(cfg);
	const name = resolveProviderKeyEnv(cfg);
	if (!name) return null;
	const local = store.resolveApiKey(name);
	if (local) return local;
	const route = cloudEndpoint(cfg.api_base, cfg.provider);
	return route?.spec.key && isCloudKeyForEndpoint(name, route.keyName) ? process.env[route.spec.key]?.trim() || null : null;
}

export async function resolveConnectionCredentials(
	cfg: Connection,
	store: AuthStore,
	options?: {
		readonly forceRefresh?: boolean;
		readonly signal?: AbortSignal;
		readonly googleToken?: (refresh: boolean) => Promise<string | GoogleAdcCredentials>;
	},
): Promise<{ readonly token: string | null; readonly kind: CredentialKind; readonly quotaProjectId?: string }> {
	options?.signal?.throwIfAborted();
	validateCredentialTarget(cfg);
	if (cfg.provider === "copilot") {
		return { token: null, kind: "none" };
	}
	if (cfg.auth === "google") {
		const refresh = options?.forceRefresh ?? false;
		if (options?.googleToken) {
			const resolved = await abortable(options.googleToken(refresh), options.signal);
			if (typeof resolved === "string") {
				return { token: resolved, kind: "google" };
			}
			return {
				token: resolved.token,
				kind: "google",
				...(resolved.quotaProjectId ? { quotaProjectId: resolved.quotaProjectId } : {}),
			};
		}
		const creds = await googleAdcCredentials(cfg.api_base, refresh, options?.signal);
		return {
			token: creds.token,
			kind: "google",
			...(creds.quotaProjectId ? { quotaProjectId: creds.quotaProjectId } : {}),
		};
	}
	if (planSignsConfig(cfg, store)) {
		return { token: await store.accessToken(options?.forceRefresh), kind: "chatgpt" };
	}
	if (cfg.auth === "api_key" || cfg.auth === "auto") {
		const token = connectionApiKey(cfg, store);
		if (token) return { token, kind: "api_key" };
		const route = cloudEndpoint(cfg.api_base, cfg.provider);
		if (route?.spec.key && cfg.auth === "api_key") {
			throw new NeedLoginError(
				`No key for ${route.spec.label}. Set ${route.spec.key} or run fht login ${route.service}.`,
			);
		}
	}
	return { token: null, kind: "none" };
}
