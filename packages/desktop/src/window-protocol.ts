import type { Reply } from "./protocol.js";

export const windowChannels = {
	newWindow: "freehand:new-window",
	dismissFollowUp: "freehand:dismiss-follow-up",
} as const;

export interface WindowBridge {
	newWindow(): Promise<Reply<void>>;
	dismissFollowUp(options: { readonly sessionId: string; readonly id: string }): Promise<Reply<void>>;
}
