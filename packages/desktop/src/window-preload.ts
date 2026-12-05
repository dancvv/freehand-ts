import type { IpcRenderer } from "electron";
import { windowChannels, type WindowBridge } from "./window-protocol.js";

export function createWindowBridge(ipcRenderer: Pick<IpcRenderer, "invoke">): WindowBridge {
	return {
		newWindow: () => ipcRenderer.invoke(windowChannels.newWindow),
		dismissFollowUp: (options) => ipcRenderer.invoke(windowChannels.dismissFollowUp, options),
	};
}
