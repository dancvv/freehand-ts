import { CopilotError, copilotTurn } from "../copilot-sdk.js";
import { expandOutgoingImages } from "../image-files.js";
import {
	COPILOT_ENDPOINT,
	isJsonObject,
	type AgentConfig,
	type AgentMeta,
	type JsonObject,
	type NormalizedModelResponse,
	type ProviderName,
} from "../types.js";
import { HTTPStatusError, type ProviderSendContext } from "./base.js";
import { OpenAIChatProvider } from "./openai-chat.js";

export const COPILOT_CONNECTION = {
	provider: "copilot",
	model: "auto",
	auth: "auto",
	api_base: COPILOT_ENDPOINT,
	api_key_env: "COPILOT_GITHUB_TOKEN",
} as const;

export function effectiveContextWindow(
	cfg: Pick<AgentConfig, "provider" | "model" | "context_window">,
	meta?: JsonObject | Partial<AgentMeta> | null,
): number | null {
	const configured =
		typeof cfg.context_window === "number" && Number.isSafeInteger(cfg.context_window) && cfg.context_window > 0
			? cfg.context_window
			: null;
	if (cfg.provider !== "copilot" || !meta || typeof meta !== "object") {
		return configured;
	}
	const sample = (meta as Record<string, unknown>)["copilot_window"];
	if (!isJsonObject(sample) || sample["model"] !== cfg.model) {
		return configured;
	}
	const limit = sample["limit"];
	if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
		return configured;
	}
	return configured !== null ? Math.min(limit, configured) : limit;
}

export class CopilotProvider extends OpenAIChatProvider {
	public override readonly name: ProviderName = "copilot";
	public override readonly defaultApiBase: string = COPILOT_ENDPOINT;
	public override readonly defaultApiKeyEnv: string = "COPILOT_GITHUB_TOKEN";

	private appliedWindow: { readonly model: string; readonly window: number | null } | null = null;
	private appliedCfgRef: WeakRef<AgentConfig> | null = null;
	private configuredCeiling = 0;

	public applyWindow(target: {
		cfg: AgentConfig;
		meta: AgentMeta;
		configuredContextWindow?: number | null;
	}): void {
		const sample = target.meta.copilot_window;
		if (!sample || sample.model !== target.cfg.model) return;
		const limit = sample.limit;
		if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) return;
		if (target.configuredContextWindow !== undefined) {
			const explicit = target.configuredContextWindow;
			this.configuredCeiling =
				typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit > 0 ? explicit : 0;
		} else if (
			!this.appliedWindow ||
			this.appliedCfgRef?.deref() !== target.cfg ||
			this.appliedWindow.model !== target.cfg.model ||
			this.appliedWindow.window !== target.cfg.context_window
		) {
			const configured = target.cfg.context_window;
			this.configuredCeiling =
				typeof configured === "number" && Number.isSafeInteger(configured) && configured > 0 ? configured : 0;
		}
		target.cfg.context_window = this.configuredCeiling > 0 ? Math.min(limit, this.configuredCeiling) : limit;
		this.appliedWindow = { model: target.cfg.model, window: target.cfg.context_window };
		this.appliedCfgRef = new WeakRef(target.cfg);
	}

	public override async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
		const expandedItems = expandOutgoingImages(
			ctx.items,
			this.name,
			ctx.sessionDir,
			ctx.cfg.image_max_bytes,
		);
		const reqModel = ctx.cfg.model;
		ctx.recordSending(
			{
				model: reqModel,
				prompt: ctx.prompt,
				items: [...expandedItems],
				tools: ctx.tools.map((tool) => ({ ...tool })),
				effort: ctx.cfg.reasoning_effort,
			},
			"items",
		);
		ctx.setTransport?.("copilot-sdk");
		try {
			const result = await copilotTurn({ ...ctx, items: expandedItems });
			const limit = result._provider_context_window;
			if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 && ctx.cfg.model === reqModel) {
				ctx.applyProviderWindow?.(reqModel, limit);
			}
			return result;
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
