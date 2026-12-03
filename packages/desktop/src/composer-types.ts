import type { ReviewComment } from "./workbench-protocol.js";
export type { ReviewComment } from "./workbench-protocol.js";

export interface ImageReference {
	readonly hash: string;
	readonly name: string;
}

export interface ComposerContent {
	readonly text: string;
	readonly images: readonly ImageReference[];
	readonly comments: readonly ReviewComment[];
}

export interface ComposerDraft extends ComposerContent {
	readonly version: number;
}

export const maxImages = 8;
export const maxImageBytes = 8 * 1024 * 1024;
export const emptyContent: ComposerContent = { text: "", images: [], comments: [] };
export type DraftSaved = { readonly kind: "saved"; readonly version: number } |
	{ readonly kind: "conflict"; readonly current: ComposerDraft };

export function messageFor(content: ComposerContent): string {
	return [content.text, ...content.comments.map((comment) =>
		`${comment.path}:${comment.startLine}-${comment.endLine} (${comment.side})\n${comment.text}`)]
		.filter(Boolean).join("\n\n");
}
