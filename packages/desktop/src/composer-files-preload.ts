import type { IpcRenderer, WebUtils } from "electron";
import { composerFilesChannels as channels, type ComposerFilesBridge } from "./composer-files-protocol.js";

export function createComposerFilesBridge(
	ipc: Pick<IpcRenderer, "invoke">,
	webUtils: Pick<WebUtils, "getPathForFile">,
): ComposerFilesBridge {
	const pathFor = (file: File): string => {
		try {
			return webUtils.getPathForFile(file) || "";
		} catch {
			return "";
		}
	};
	return {
		composerFiles: (sessionId, query) => ipc.invoke(channels.files, { sessionId, query }),
		composerCommands: (sessionId) => ipc.invoke(channels.commands, { sessionId }),
		composerPickFiles: (sessionId, _options) => ipc.invoke(channels.pickFiles, { sessionId }),
		composerFilePath: pathFor,
		composerFileThumbnail: async (file) => {
			const filePath = pathFor(file);
			if (!filePath) return { ok: true, data: "" };
			return ipc.invoke(channels.thumbnail, filePath);
		},
		composerInspectDroppedPath: (sessionId, filePath) => ipc.invoke(channels.inspectPath, { sessionId, filePath }),
	};
}
