import { CopilotError, copilotTurn } from "../copilot-sdk.js";
import { COPILOT_ENDPOINT, type NormalizedModelResponse, type ProviderName } from "../types.js";
import { HTTPStatusError, type ProviderSendContext } from "./base.js";
import { OpenAIChatProvider } from "./openai-chat.js";

export const COPILOT_CONNECTION = {
	provider: "copilot",
	model: "auto",
	auth: "auto",
	api_base: COPILOT_ENDPOINT,
	api_key_env: "COPILOT_GITHUB_TOKEN",
} as const;

export class CopilotProvider extends OpenAIChatProvider {
	public override readonly name: ProviderName = "copilot";
	public override readonly defaultApiBase: string = COPILOT_ENDPOINT;
	public override readonly defaultApiKeyEnv: string = "COPILOT_GITHUB_TOKEN";

	public override async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		ctx.recordSending(
			{
				model: ctx.cfg.model,
				prompt: ctx.prompt,
				items: [...ctx.items],
				tools: ctx.tools.map((tool) => ({ ...tool })),
				effort: ctx.cfg.reasoning_effort,
			},
			"items",
		);
		ctx.setTransport?.("copilot-sdk");
		try {
			return await copilotTurn(ctx);
		} catch (err) {
			if (err instanceof CopilotError) {
				// Surface CopilotError as HTTPStatusError so
				// transient 408 / 429 / 5xx failures enter the standard retry loop.
				throw new HTTPStatusError(err.status, err.message);
			}
			throw err;
		}
	}
}
