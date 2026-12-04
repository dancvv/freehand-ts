import type { IpcRenderer, IpcRendererEvent } from "electron";
import { userShellChannels as channels, type UserShellBridge, type UserShellEvent } from "./user-shell-protocol.js";

export function createUserShellBridge(ipc: Pick<IpcRenderer, "invoke" | "on" | "off">): UserShellBridge {
	return {
		runUserShell: (request) => ipc.invoke(channels.run, request),
		stopUserShell: (sessionId) => ipc.invoke(channels.stop, { sessionId }),
		onUserShellEvent: (listener) => {
			const receive = (_event: IpcRendererEvent, event: UserShellEvent) => listener(event);
			ipc.on(channels.event, receive);
			return () => ipc.off(channels.event, receive);
		},
	};
}
