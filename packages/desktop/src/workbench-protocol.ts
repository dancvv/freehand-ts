import type { SnapshotDiffResult, SnapshotRestorePreview } from "@freehandts/host";
import type { Reply } from "./protocol.js";

export const workbenchChannels = {
	turns: "freehand:review-turns",
	diff: "freehand:review-diff",
	undoPreview: "freehand:review-undo-preview",
	undo: "freehand:review-undo",
	putBack: "freehand:review-put-back",
	terminalCapability: "freehand:terminal-capability",
	terminals: "freehand:terminal-list",
	attach: "freehand:terminal-attach",
	close: "freehand:terminal-close",
	input: "freehand:terminal-input",
	resize: "freehand:terminal-resize",
	terminalEvent: "freehand:terminal-event",
};

export type ReviewComment = {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly side: "old" | "new";
	readonly text: string;
};

export type ReviewTurn = {
	readonly commit: string;
	readonly label: string;
	readonly state: "ready" | "no-bash" | "incomplete" | "unknown";
	readonly canUndo: boolean;
};

export interface ReviewTurnList {
	readonly turns: readonly ReviewTurn[];
	readonly disabledReason: string | null;
}

export type TurnReview =
	| { readonly kind: "ready"; readonly turn: ReviewTurn; readonly diff: SnapshotDiffResult; readonly overlapReason: string | null }
	| { readonly kind: "unavailable"; readonly turn: ReviewTurn };

export type TerminalSize = { readonly cols: number; readonly rows: number };

export type TerminalCapability = {
	readonly available: boolean;
	readonly reason?: string;
};

export type TerminalSummary = {
	readonly id: string;
	readonly title: string;
	readonly workdir: string;
	readonly exitCode: number | null;
};

export type TerminalAttachment = TerminalSummary & {
	readonly output: string;
	readonly sequence: number;
};

export type TerminalAttachOptions = {
	readonly id?: string;
	readonly create?: boolean;
	readonly title?: string;
};

export type TerminalEvent =
	| { readonly kind: "started"; readonly sessionId: string; readonly terminal: TerminalSummary }
	| { readonly kind: "closed"; readonly sessionId: string; readonly id: string }
	| { readonly kind: "data"; readonly sessionId: string; readonly id: string; readonly sequence: number; readonly data: string }
	| { readonly kind: "exit"; readonly sessionId: string; readonly id: string; readonly sequence: number; readonly exitCode: number };

export interface ReviewUndoOptions {
	readonly force?: boolean;
	readonly expectedPreviewToken?: string;
}

export interface ReviewUndoResult {
	readonly overwritten: readonly string[];
}

export interface ReviewPutBackResult {
	readonly files: ReadonlyArray<{ readonly status: string; readonly path: string }>;
}

export interface WorkbenchBridge {
	reviewTurns(sessionId: string): Promise<Reply<ReviewTurnList>>;
	reviewDiff(sessionId: string, commit: string): Promise<Reply<TurnReview>>;
	reviewUndoPreview(sessionId: string, commit: string): Promise<Reply<SnapshotRestorePreview | null>>;
	reviewUndo(sessionId: string, commit: string, options?: ReviewUndoOptions): Promise<Reply<ReviewUndoResult>>;
	reviewPutBack(sessionId: string): Promise<Reply<ReviewPutBackResult>>;
	terminalCapability(): Promise<Reply<TerminalCapability>>;
	terminalList(sessionId: string): Promise<Reply<readonly TerminalSummary[]>>;
	terminalAttach(
		sessionId: string,
		size: TerminalSize,
		start: boolean,
		options?: TerminalAttachOptions,
	): Promise<Reply<TerminalAttachment | null>>;
	terminalClose(sessionId: string, id: string): Promise<Reply<void>>;
	terminalInput(sessionId: string, id: string, data: string): Promise<Reply<void>>;
	terminalResize(sessionId: string, id: string, size: TerminalSize): Promise<Reply<void>>;
	onTerminalEvent(listener: (event: TerminalEvent) => void): () => void;
}
