import type { IpcRenderer } from "electron";
import { gitWorkbenchChannels as channels, type GitWorkbenchBridge } from "./git-workbench-protocol.js";

export function createGitWorkbenchBridge(ipc: Pick<IpcRenderer, "invoke">): GitWorkbenchBridge {
	return {
		gitStatus: (target) => ipc.invoke(channels.status, { target }),
		gitDiff: (target, request) => ipc.invoke(channels.diff, { target, ...request }),
		gitCommitDiff: (target, commit) => ipc.invoke(channels.commitDiff, { target, commit }),
		gitAction: (target, action) => ipc.invoke(channels.action, { target, ...action }),
		gitOpenExternalUrl: (url) => ipc.invoke(channels.openExternalUrl, { url }),
	};
}
