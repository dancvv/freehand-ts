import type { IpcRenderer } from "electron";
import { historyActionChannels as channels, type HistoryActionsBridge } from "./history-actions-protocol.js";

export function createHistoryActionsBridge(ipc: Pick<IpcRenderer, "invoke">): HistoryActionsBridge {
	return {
		historyInspect: (sessionId) => ipc.invoke(channels.inspect, { sessionId }),
		historyRewindPreview: (request) => ipc.invoke(channels.rewindPreview, request),
		historyRewind: (request) => ipc.invoke(channels.rewind, request),
		historyPutBack: (request) => ipc.invoke(channels.putBack, request),
		historyBranch: (request) => ipc.invoke(channels.branch, request),
		historyTryAgain: (request) => ipc.invoke(channels.tryAgain, request),
	};
}
