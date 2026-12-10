import { AnthropicProvider } from "./anthropic.js";
import type { ModelProvider } from "./base.js";
import { CopilotProvider } from "./copilot.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAIChatProvider } from "./openai-chat.js";
import { OpenAIResponsesProvider } from "./openai-responses.js";
import type { ProviderName } from "../types.js";

const REGISTRY: Readonly<Record<ProviderName, () => ModelProvider>> = {
	"openai-responses": () => new OpenAIResponsesProvider(),
	copilot: () => new CopilotProvider(),
	anthropic: () => new AnthropicProvider(),
	gemini: () => new GeminiProvider(),
	"openai-chat": () => new OpenAIChatProvider(),
};

export function getProvider(name: ProviderName = "openai-responses"): ModelProvider {
	return REGISTRY[name]();
}

export * from "./anthropic.js";
export * from "./base.js";
export * from "./convert.js";
export * from "./copilot.js";
export * from "./gemini.js";
export * from "./openai-chat.js";
export * from "./openai-responses.js";
