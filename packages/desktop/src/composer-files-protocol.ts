import type { ImageReference } from "./composer-types.js";
import type { Reply } from "./protocol.js";

export const composerFilesChannels = {
	files: "freehand:composer-files",
	commands: "freehand:composer-commands",
	pickFiles: "freehand:composer-pick-files",
	thumbnail: "freehand:composer-file-thumbnail",
	inspectPath: "freehand:composer-inspect-path",
} as const;

export interface ComposerSlashCommand {
	readonly name: string;
	readonly description: string;
	readonly kind: "builtin" | "skill" | "file";
}

export type PickedComposerFile =
	| {
		readonly kind: "image";
		readonly name: string;
		readonly size: number;
		readonly path: string;
		readonly image: ImageReference;
		readonly preview?: string;
	  }
	| {
		readonly kind: "text";
		readonly name: string;
		readonly size: number;
		readonly path: string;
		readonly text: string;
	  }
	| {
		readonly kind: "path";
		readonly name: string;
		readonly size: number;
		readonly path: string;
		readonly preview?: string;
		readonly isDirectory?: boolean;
	  }
	| {
		readonly kind: "error";
		readonly name: string;
		readonly error: string;
	  };

export interface ComposerFilesBridge {
	composerFiles(sessionId: string, query: string): Promise<Reply<readonly string[]>>;
	composerCommands(sessionId: string): Promise<Reply<readonly ComposerSlashCommand[]>>;
	composerPickFiles(
		sessionId: string,
		options?: { readonly imageMaxBytes?: number },
	): Promise<Reply<readonly PickedComposerFile[] | null>>;
	composerFilePath(file: File): string;
	composerFileThumbnail(file: File): Promise<Reply<string>>;
	composerInspectDroppedPath(sessionId: string, filePath: string): Promise<Reply<PickedComposerFile>>;
}
