import type { IpcRenderer } from "electron";
import { workspaceDataChannels as channels, type WorkspaceDataBridge } from "./workspace-data-protocol.js";

export function createWorkspaceDataBridge(ipcRenderer: Pick<IpcRenderer, "invoke">): WorkspaceDataBridge {
	return {
		workspaceDataSnapshot: () => ipcRenderer.invoke(channels.snapshot),
		workspaceDataPickDestination: (defaultPath) => ipcRenderer.invoke(channels.pickDestination, defaultPath),
		workspaceDataPromote: (request) => ipcRenderer.invoke(channels.promote, request),
		workspaceDataCleanup: (request) => ipcRenderer.invoke(channels.cleanup, request),
		workspaceDataOpenFolder: (workspaceId) => ipcRenderer.invoke(channels.openFolder, workspaceId),
		workspaceDataExportDrafts: () => ipcRenderer.invoke(channels.exportDrafts),
		workspaceDataRepairConfig: (request) => ipcRenderer.invoke(channels.repairConfig, request),
	};
}
