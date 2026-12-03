import type { IpcRenderer, IpcRendererEvent } from "electron";
import { workbenchChannels as channels, type TerminalEvent, type WorkbenchBridge } from "./workbench-protocol.js";

export function createWorkbenchBridge(ipc: Pick<IpcRenderer, "invoke" | "on" | "off">): WorkbenchBridge {
	return {
		reviewTurns: (sessionId) => ipc.invoke(channels.turns, { sessionId }),
		reviewDiff: (sessionId, commit) => ipc.invoke(channels.diff, { sessionId, commit }),
		reviewUndo: (sessionId, commit) => ipc.invoke(channels.undo, { sessionId, commit }),
		terminalAttach: (sessionId, size, start) => ipc.invoke(channels.attach, { sessionId, ...size, start }),
		terminalInput: (sessionId, id, data) => ipc.invoke(channels.input, { sessionId, id, data }),
		terminalResize: (sessionId, id, size) => ipc.invoke(channels.resize, { sessionId, id, ...size }),
		onTerminalEvent: (listener) => {
			const receive = (_event: IpcRendererEvent, event: TerminalEvent) => listener(event);
			ipc.on(channels.terminalEvent, receive);
			return () => ipc.off(channels.terminalEvent, receive);
		},
	};
}
