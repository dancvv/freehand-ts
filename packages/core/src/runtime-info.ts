import type { JsonObject, ProviderName } from "./types.js";

export const CORE_VERSION = "0.1.10";

export function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isProviderName(value: unknown): value is ProviderName {
	return (
		value === "openai-responses" ||
		value === "anthropic" ||
		value === "gemini" ||
		value === "openai-chat" ||
		value === "copilot"
	);
}
