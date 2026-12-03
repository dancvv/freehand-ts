import { createWorkbenchBridge } from "./workbench-preload.js";
import { contextBridge, ipcRenderer } from "electron";
import { channels, type DesktopBridge, type DesktopUpdate, type ExternalUpdate } from "./protocol.js";

const bridge: DesktopBridge = {
	...createWorkbenchBridge(ipcRenderer),
	externalOwner: (id) => ipcRenderer.invoke(channels.externalOwner, id),
	watchExternal: (target) => ipcRenderer.invoke(channels.watchExternal, target),
	onExternalUpdate: (listener) => {
		const receive = (_event: Electron.IpcRendererEvent, update: ExternalUpdate) => listener(update);
		ipcRenderer.on(channels.externalUpdate, receive);
		return () => ipcRenderer.off(channels.externalUpdate, receive);
	},
	view: () => ipcRenderer.invoke(channels.view),
	pickProject: () => ipcRenderer.invoke(channels.pickProject),
	projectTrust: () => ipcRenderer.invoke(channels.projectTrust),
	clearProject: () => ipcRenderer.invoke(channels.clearProject),
	newSession: () => ipcRenderer.invoke(channels.newSession),
	openSession: (id) => ipcRenderer.invoke(channels.openSession, id),
	previewSession: (id) => ipcRenderer.invoke(channels.previewSession, id),
	recoverDraft: (id) => ipcRenderer.invoke(channels.recoverDraft, id),
	saveDraft: (request) => ipcRenderer.invoke(channels.saveDraft, request),
	addImage: (request) => ipcRenderer.invoke(channels.addImage, request),
	submit: (text) => ipcRenderer.invoke(channels.submit, text),
	steer: (options) => ipcRenderer.invoke(channels.steer, options),
	restoreDraft: (options) => ipcRenderer.invoke(channels.restoreDraft, options),
	retryReply: (options) => ipcRenderer.invoke(channels.retryReply, options),
	stop: () => ipcRenderer.invoke(channels.stop),
	copyResume: () => ipcRenderer.invoke(channels.copyResume),
	copyCode: (text) => ipcRenderer.invoke(channels.copyCode, text),
	projectPreview: (sessionId, path) => ipcRenderer.invoke(channels.projectPreview, { sessionId, path }),
	settings: () => ipcRenderer.invoke(channels.settings),
	saveSettings: (change) => ipcRenderer.invoke(channels.saveSettings, change),
	onUpdate: (listener) => {
		const receive = (_event: Electron.IpcRendererEvent, update: DesktopUpdate) => listener(update);
		ipcRenderer.on(channels.update, receive);
		return () => ipcRenderer.off(channels.update, receive);
	},
};

contextBridge.exposeInMainWorld("freehand", bridge);
