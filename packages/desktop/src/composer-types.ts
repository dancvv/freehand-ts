import {
	formatFilesForModel,
	IMAGE_FILE_MAX_BYTES,
	IMAGE_INPUT_MAX_BYTES,
	type ComposerFileAttachment,
} from "./composer-files-format.js";
import type { ReviewComment } from "./workbench-protocol.js";
export type { ComposerFileAttachment } from "./composer-files-format.js";
export type { ReviewComment } from "./workbench-protocol.js";

export interface ImageReference {
	readonly hash: string;
	readonly name: string;
}

export interface ComposerContent {
	readonly text: string;
	readonly images: readonly ImageReference[];
	readonly comments: readonly ReviewComment[];
	readonly files?: readonly ComposerFileAttachment[];
}

export interface ComposerDraft extends ComposerContent {
	readonly version: number;
}

export const maxImages = 8;
export const maxImageBytes = IMAGE_FILE_MAX_BYTES;
export const maxImageInputBytes = IMAGE_INPUT_MAX_BYTES;
export const emptyContent: ComposerContent = { text: "", images: [], comments: [] };
export type DraftSaved = { readonly kind: "saved"; readonly version: number } |
	{ readonly kind: "conflict"; readonly current: ComposerDraft };

export function messageFor(content: ComposerContent): string {
	const withFiles = formatFilesForModel(content.text, content.files ?? []);
	return [withFiles, ...content.comments.map((comment) =>
		`${comment.path}:${comment.startLine}-${comment.endLine} (${comment.side})\n${comment.text}`)]
		.filter(Boolean).join("\n\n");
}
