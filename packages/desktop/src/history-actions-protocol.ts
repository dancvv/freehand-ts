import type { SnapshotRestoreFileStat } from "@freehandts/host";
import type { RewindMode } from "@freehandts/sdk";
import type { ComposerDraft } from "./composer-types.js";
import type { Reply, SettingsChange, Workspace } from "./protocol.js";

export type { RewindMode } from "@freehandts/sdk";

export const historyActionChannels = {
	inspect: "freehand:history-inspect",
	rewindPreview: "freehand:history-rewind-preview",
	rewind: "freehand:history-rewind",
	putBack: "freehand:history-put-back",
	branch: "freehand:history-branch",
	tryAgain: "freehand:history-try-again",
} as const;

export interface HistoryAskedTarget {
	readonly n: number;
	readonly entryIndex: number;
	readonly replyEntryIndex: number | null;
	readonly text: string;
	readonly pictures: readonly string[];
	readonly hasCheckpoint: boolean;
}

export interface HistoryTryAgainTarget {
	readonly n: number;
	readonly entryIndex: number;
	readonly text: string;
	readonly pictures: readonly string[];
}

export interface HistoryInspection {
	readonly sessionId: string;
	readonly busy: boolean;
	readonly askedCount: number;
	readonly transcriptSha: string;
	readonly asked: readonly HistoryAskedTarget[];
	readonly tryAgain: HistoryTryAgainTarget | null;
	readonly overwrittenPaths: readonly string[];
}

export interface HistoryRewindPreviewRequest {
	readonly sessionId: string;
	readonly n: number;
	readonly expectedText?: string;
	readonly expectedCount?: number;
}

export interface HistoryRewindPreview {
	readonly sessionId: string;
	readonly n: number;
	readonly text: string;
	readonly pictures: readonly string[];
	readonly canRevertConversation: boolean;
	readonly canRevertFiles: boolean;
	readonly files: readonly SnapshotRestoreFileStat[];
	readonly conflicts: readonly string[];
	readonly previewToken: string | null;
	readonly off: string | null;
}

export interface HistoryRewindRequest {
	readonly sessionId: string;
	readonly n: number;
	readonly what: RewindMode;
	readonly force?: boolean;
	readonly expectedPreviewToken?: string;
	readonly draftVersion?: number;
	readonly expectedText?: string;
	readonly expectedCount?: number;
	readonly expectedTranscriptSha?: string;
}

export interface HistoryRewindResult {
	readonly sessionId: string;
	readonly n: number;
	readonly what: RewindMode;
	readonly conversation: boolean;
	readonly text: string;
	readonly fileCount: number;
	readonly files: readonly SnapshotRestoreFileStat[];
	readonly overwritten: readonly string[];
	readonly draft: ComposerDraft | null;
	readonly view: Workspace;
}

export interface HistoryPutBackRequest {
	readonly sessionId: string;
}

export interface HistoryPutBackResult {
	readonly sessionId: string;
	readonly files: ReadonlyArray<{ readonly status: string; readonly path: string }>;
	readonly view: Workspace;
}

export interface HistoryBranchRequest {
	readonly sessionId: string;
	readonly n: number;
	readonly expectedText?: string;
	readonly expectedCount?: number;
	readonly expectedTranscriptSha?: string;
}

export interface HistoryBranchResult {
	readonly sourceSessionId: string;
	readonly sessionId: string;
	readonly branchedAt: number;
	readonly view: Workspace;
}

export interface HistoryTryAgainRequest {
	readonly sessionId: string;
	readonly n: number;
	readonly draftVersion?: number;
	readonly expectedText?: string;
	readonly expectedCount?: number;
	readonly expectedTranscriptSha?: string;
}

export type HistoryTryAgainResult =
	| {
			readonly kind: "started";
			readonly sessionId: string;
			readonly n: number;
			readonly view: Workspace;
	  }
	| {
			readonly kind: "send_failed";
			readonly sessionId: string;
			readonly n: number;
			readonly error: string;
			readonly recovery?: SettingsChange["scope"];
			readonly draft: ComposerDraft | null;
			readonly view: Workspace;
	  };

export interface HistoryActionsBridge {
	historyInspect(sessionId: string): Promise<Reply<HistoryInspection>>;
	historyRewindPreview(request: HistoryRewindPreviewRequest): Promise<Reply<HistoryRewindPreview>>;
	historyRewind(request: HistoryRewindRequest): Promise<Reply<HistoryRewindResult>>;
	historyPutBack(request: HistoryPutBackRequest): Promise<Reply<HistoryPutBackResult>>;
	historyBranch(request: HistoryBranchRequest): Promise<Reply<HistoryBranchResult>>;
	historyTryAgain(request: HistoryTryAgainRequest): Promise<Reply<HistoryTryAgainResult>>;
}
