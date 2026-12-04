import type { IpcRenderer } from "electron";
import { webPreviewChannels as channels, type WebPreviewBridge } from "./web-preview-protocol.js";

export function createWebPreviewBridge(ipc: Pick<IpcRenderer, "invoke">): WebPreviewBridge {
	return {
		webPreviewConfig: () => ipc.invoke(channels.config),
		webPreviewOpenExternal: (url) => ipc.invoke(channels.openExternal, { url }),
	};
}
