import type { SnapshotDiffResult } from "@freehand/host";
import type { Reply } from "./protocol.js";

export const workbenchChannels = {
	turns: "freehand:review-turns",
	diff: "freehand:review-diff",
	undo: "freehand:review-undo",
	attach: "freehand:terminal-attach",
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
	| { readonly kind: "ready"; readonly turn: ReviewTurn; readonly diff: SnapshotDiffResult }
	| { readonly kind: "unavailable"; readonly turn: ReviewTurn };

export type TerminalSize = { readonly cols: number; readonly rows: number };

export type TerminalAttachment = {
	readonly id: string;
	readonly workdir: string;
	readonly output: string;
	readonly sequence: number;
	readonly exitCode: number | null;
};

export type TerminalEvent = { readonly sessionId: string; readonly id: string; readonly sequence: number } & (
	| { readonly kind: "data"; readonly data: string }
	| { readonly kind: "exit"; readonly exitCode: number }
);

export interface WorkbenchBridge {
	reviewTurns(sessionId: string): Promise<Reply<ReviewTurnList>>;
	reviewDiff(sessionId: string, commit: string): Promise<Reply<TurnReview>>;
	reviewUndo(sessionId: string, commit: string): Promise<Reply<void>>;
	terminalAttach(sessionId: string, size: TerminalSize, start: boolean): Promise<Reply<TerminalAttachment | null>>;
	terminalInput(sessionId: string, id: string, data: string): Promise<Reply<void>>;
	terminalResize(sessionId: string, id: string, size: TerminalSize): Promise<Reply<void>>;
	onTerminalEvent(listener: (event: TerminalEvent) => void): () => void;
}
