import { createWorkbenchBridge } from "./workbench-preload.js";
import { createWindowBridge } from "./window-preload.js";
import { createGitWorkbenchBridge } from "./git-workbench-preload.js";
import { createSessionLibraryBridge } from "./session-library-preload.js";
import { createHistoryActionsBridge } from "./history-actions-preload.js";
import { createComposerFilesBridge } from "./composer-files-preload.js";
import { createUserShellBridge } from "./user-shell-preload.js";
import { createWebPreviewBridge } from "./web-preview-preload.js";
import { createWorkspaceDataBridge } from "./workspace-data-preload.js";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { subscribeChannel } from "./ipc-schema.js";
import { channels, type DesktopBridge, type DesktopUpdate, type ExternalUpdate } from "./protocol.js";

const bridge: DesktopBridge = {
	...createWorkbenchBridge(ipcRenderer),
	...createWindowBridge(ipcRenderer),
	...createGitWorkbenchBridge(ipcRenderer),
	...createSessionLibraryBridge(ipcRenderer),
	...createHistoryActionsBridge(ipcRenderer),
	...createComposerFilesBridge(ipcRenderer, webUtils),
	...createUserShellBridge(ipcRenderer),
	...createWebPreviewBridge(ipcRenderer),
	...createWorkspaceDataBridge(ipcRenderer),
	externalOwner: (id) => ipcRenderer.invoke(channels.externalOwner, id),
	watchExternal: (target) => ipcRenderer.invoke(channels.watchExternal, target),
	onExternalUpdate: (listener) => subscribeChannel<ExternalUpdate>(ipcRenderer, channels.externalUpdate, listener),
	view: () => ipcRenderer.invoke(channels.view),
	pickProject: () => ipcRenderer.invoke(channels.pickProject),
	addProjectPath: (path) => ipcRenderer.invoke(channels.addProjectPath, path),
	cloneProject: (options) => ipcRenderer.invoke(channels.cloneProject, options),
	selectProject: (path) => ipcRenderer.invoke(channels.selectProject, path),
	removeProject: (path) => ipcRenderer.invoke(channels.removeProject, path),
	projectTrust: () => ipcRenderer.invoke(channels.projectTrust),
	clearProject: () => ipcRenderer.invoke(channels.clearProject),
	newSession: () => ipcRenderer.invoke(channels.newSession),
	newSessionForTarget: (target) => ipcRenderer.invoke(channels.newSessionForTarget, target),
	openSession: (id) => ipcRenderer.invoke(channels.openSession, id),
	closeTab: (id) => ipcRenderer.invoke(channels.closeTab, id),
	reorderTabs: (ids) => ipcRenderer.invoke(channels.reorderTabs, ids),
	previewSession: (id) => ipcRenderer.invoke(channels.previewSession, id),
	recoverDraft: (id) => ipcRenderer.invoke(channels.recoverDraft, id),
	saveDraft: (request) => ipcRenderer.invoke(channels.saveDraft, request),
	addImage: (request) => ipcRenderer.invoke(channels.addImage, request),
	sessionImage: (sessionId, ref) => ipcRenderer.invoke(channels.sessionImage, { sessionId, ref }),
	submit: (text) => ipcRenderer.invoke(channels.submit, text),
	steer: (options) => ipcRenderer.invoke(channels.steer, options),
	promoteFollowUp: (options) => ipcRenderer.invoke(channels.promoteFollowUp, options),
	updateFollowUp: (options) => ipcRenderer.invoke(channels.updateFollowUp, options),
	resumeFollowUps: (options) => ipcRenderer.invoke(channels.resumeFollowUps, options),
	restoreDraft: (options) => ipcRenderer.invoke(channels.restoreDraft, options),
	retryReply: (options) => ipcRenderer.invoke(channels.retryReply, options),
	stop: (sessionId) => ipcRenderer.invoke(channels.stop, sessionId),
	copyResume: () => ipcRenderer.invoke(channels.copyResume),
	copyCode: (text) => ipcRenderer.invoke(channels.copyCode, text),
	copyImage: (bytes) => ipcRenderer.invoke(channels.copyImage, bytes),
	projectPreview: (sessionId, path) => ipcRenderer.invoke(channels.projectPreview, { sessionId, path }),
	artifactImage: (sessionId, path) => ipcRenderer.invoke(channels.artifactImage, { sessionId, path }),
	artifactPreview: (sessionId, path) => ipcRenderer.invoke(channels.artifactPreview, { sessionId, path }),
	artifactAction: (sessionId, path, action) => ipcRenderer.invoke(channels.artifactAction, { sessionId, path, action }),
	workspaceList: (target, directory) => ipcRenderer.invoke(channels.workspaceList, { target, directory }),
	workspaceSearch: (target, query) => ipcRenderer.invoke(channels.workspaceSearch, { target, query }),
	workspacePreview: (target, path) => ipcRenderer.invoke(channels.workspacePreview, { target, path }),
	workspaceInstructions: (target) => ipcRenderer.invoke(channels.workspaceInstructions, { target }),
	workspaceReadRule: (target) => ipcRenderer.invoke(channels.workspaceReadRule, { target }),
	workspaceSaveRule: (target, expected, text) => ipcRenderer.invoke(channels.workspaceSaveRule, { target, expected, text }),
	openInEditor: (request) => ipcRenderer.invoke(channels.openInEditor, request),
	planLimits: (options) => ipcRenderer.invoke(channels.planLimits, options),
	modelContext: (sessionId) => ipcRenderer.invoke(channels.modelContext, sessionId),
	toolOutput: (sessionId, file) => ipcRenderer.invoke(channels.toolOutput, { sessionId, file }),
	settings: () => ipcRenderer.invoke(channels.settings),
	saveSettings: (change) => ipcRenderer.invoke(channels.saveSettings, change),
	probeConnection: (request) => ipcRenderer.invoke(channels.probeConnection, request),
	copilotAuth: (request) => ipcRenderer.invoke(channels.copilotAuth, request),
	suggest: (request) => ipcRenderer.invoke(channels.suggest, request),
	checkUpdates: () => ipcRenderer.invoke(channels.checkUpdates),
	openReleaseUrl: (url) => ipcRenderer.invoke(channels.openReleaseUrl, url),
	onUpdate: (listener) => subscribeChannel<DesktopUpdate>(ipcRenderer, channels.update, listener),
};

contextBridge.exposeInMainWorld("freehand", bridge);
