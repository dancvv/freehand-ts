import type { Reply } from "./protocol.js";

export const windowChannels = {
	dismissFollowUp: "freehand:dismiss-follow-up",
} as const;

export interface WindowBridge {
	dismissFollowUp(options: { readonly sessionId: string; readonly id: string }): Promise<Reply<void>>;
}
