import type { Reply } from "./protocol.js";

export const webPreviewChannels = {
	config: "freehand:web-preview-config",
	openExternal: "freehand:web-preview-open-external",
};

export interface WebPreviewConfig {
	readonly blockedPorts: readonly number[];
}

export interface WebPreviewBridge {
	webPreviewConfig(): Promise<Reply<WebPreviewConfig>>;
	webPreviewOpenExternal(url: string): Promise<Reply<void>>;
}
