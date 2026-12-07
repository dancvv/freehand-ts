import type { IpcRenderer, IpcRendererEvent } from "electron";
import { workbenchChannels as channels, type TerminalEvent, type WorkbenchBridge } from "./workbench-protocol.js";

export function createWorkbenchBridge(ipc: Pick<IpcRenderer, "invoke" | "on" | "off">): WorkbenchBridge {
	return {
		reviewTurns: (sessionId) => ipc.invoke(channels.turns, { sessionId }),
		reviewDiff: (sessionId, commit) => ipc.invoke(channels.diff, { sessionId, commit }),
		reviewUndoPreview: (sessionId, commit) => ipc.invoke(channels.undoPreview, { sessionId, commit }),
		reviewUndo: (sessionId, commit, options) => ipc.invoke(channels.undo, { sessionId, commit, ...(options ?? {}) }),
		reviewPutBack: (sessionId) => ipc.invoke(channels.putBack, { sessionId }),
		terminalCapability: () => ipc.invoke(channels.terminalCapability),
		terminalList: (sessionId) => ipc.invoke(channels.terminals, { sessionId }),
		terminalAttach: (sessionId, size, start, options) => ipc.invoke(channels.attach, { sessionId, ...size, start, ...(options ?? {}) }),
		terminalClose: (sessionId, id) => ipc.invoke(channels.close, { sessionId, id }),
		terminalInput: (sessionId, id, data) => ipc.invoke(channels.input, { sessionId, id, data }),
		terminalResize: (sessionId, id, size) => ipc.invoke(channels.resize, { sessionId, id, ...size }),
		onTerminalEvent: (listener) => {
			const receive = (_event: IpcRendererEvent, event: TerminalEvent) => listener(event);
			ipc.on(channels.terminalEvent, receive);
			return () => ipc.off(channels.terminalEvent, receive);
		},
	};
}
