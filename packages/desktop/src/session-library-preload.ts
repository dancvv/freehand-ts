import type { IpcRenderer } from "electron";
import {
	sessionLibraryChannels as channels,
	type SessionExportFormat,
	type SessionLibraryBridge,
	type SessionLibraryFlag,
} from "./session-library-protocol.js";

export function createSessionLibraryBridge(ipc: Pick<IpcRenderer, "invoke">): SessionLibraryBridge {
	return {
		sessionLibrarySnapshot: () => ipc.invoke(channels.snapshot),
		sessionLibrarySearch: (query: string) => ipc.invoke(channels.search, { query }),
		sessionLibraryNewNoProject: () => ipc.invoke(channels.newNoProject),
		sessionLibraryRename: (sessionId: string, title: string) => ipc.invoke(channels.rename, { sessionId, title }),
		sessionLibrarySetFlag: (sessionId: string, flag: SessionLibraryFlag, on: boolean) =>
			ipc.invoke(channels.setFlag, { sessionId, flag, on }),
		sessionLibraryTrash: (sessionId: string) => ipc.invoke(channels.trash, { sessionId }),
		sessionLibraryRestore: (trashId: string) => ipc.invoke(channels.restore, { trashId }),
		sessionLibraryPurgeTrash: (trashId: string, confirm: string) =>
			ipc.invoke(channels.purgeTrash, { trashId, confirm }),
		sessionLibraryEmptyTrash: (confirm: string) => ipc.invoke(channels.emptyTrash, { confirm }),
		sessionLibraryExport: (sessionId: string, format: SessionExportFormat) =>
			ipc.invoke(channels.exportSession, { sessionId, format }),
	};
}
