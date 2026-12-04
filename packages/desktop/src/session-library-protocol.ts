import type { Reply, Workspace } from "./protocol.js";

export const EMPTY_TRASH_CONFIRM = "EMPTY_TRASH";

export const sessionLibraryChannels = {
	snapshot: "freehand:session-library-snapshot",
	search: "freehand:session-library-search",
	newNoProject: "freehand:session-library-new-no-project",
	rename: "freehand:session-library-rename",
	setFlag: "freehand:session-library-set-flag",
	trash: "freehand:session-library-trash",
	restore: "freehand:session-library-restore",
	purgeTrash: "freehand:session-library-purge-trash",
	emptyTrash: "freehand:session-library-empty-trash",
	exportSession: "freehand:session-library-export",
} as const;

export type SessionLibraryFlag = "pinned" | "archived";
export type SessionExportFormat = "html" | "md";

export interface SessionLibraryItem {
	readonly id: string;
	readonly title: string;
	readonly project: string | null;
	readonly projectName: string;
	readonly cwd: string;
	readonly updated: number;
	readonly turns: number;
	readonly pinned: boolean;
	readonly archived: boolean;
	readonly open: boolean;
	readonly running: boolean;
	readonly externalOwnerPid: number | null;
	readonly missingCwd: boolean;
	readonly legacy: boolean;
	readonly noProject: boolean;
}

export interface SessionLibraryProject {
	readonly path: string;
	readonly name: string;
	readonly missing: boolean;
	readonly count: number;
	readonly archivedCount: number;
}

export interface SessionLibraryTrashItem {
	readonly id: string;
	readonly title: string;
	readonly project: string | null;
	readonly projectName: string;
	readonly cwd: string;
	readonly updated: number;
	readonly noProject: boolean;
}

export interface SessionLibrarySnapshot {
	readonly activeSessionId: string | null;
	readonly open: readonly SessionLibraryItem[];
	readonly pinned: readonly SessionLibraryItem[];
	readonly noProject: readonly SessionLibraryItem[];
	readonly noProjectArchivedCount: number;
	readonly projects: readonly SessionLibraryProject[];
	readonly projectSessions: Readonly<Record<string, readonly SessionLibraryItem[]>>;
	readonly archived: readonly SessionLibraryItem[];
	readonly trash: readonly SessionLibraryTrashItem[];
	readonly workspaceRoot: string;
	readonly sessionsRoot: string;
	readonly trashRoot: string;
}

export interface SessionSearchHit {
	readonly item: SessionLibraryItem;
	readonly matchIn: "title" | "project" | "body";
	readonly snippet: string;
}

export interface SessionSearchResponse {
	readonly query: string;
	readonly hits: readonly SessionSearchHit[];
	readonly projects: readonly SessionLibraryProject[];
}

export type SessionExportResult =
	| {
			readonly kind: "saved";
			readonly path: string;
			readonly format: SessionExportFormat;
			readonly sessionId: string;
			readonly bytes: number;
	  }
	| { readonly kind: "canceled" };

export interface EmptyTrashResult {
	readonly snapshot: SessionLibrarySnapshot;
	readonly removedIds: readonly string[];
}

export interface SessionLibraryBridge {
	sessionLibrarySnapshot(): Promise<Reply<SessionLibrarySnapshot>>;
	sessionLibrarySearch(query: string): Promise<Reply<SessionSearchResponse>>;
	sessionLibraryNewNoProject(): Promise<Reply<Workspace>>;
	sessionLibraryRename(sessionId: string, title: string): Promise<Reply<Workspace>>;
	sessionLibrarySetFlag(sessionId: string, flag: SessionLibraryFlag, on: boolean): Promise<Reply<Workspace>>;
	sessionLibraryTrash(sessionId: string): Promise<Reply<Workspace>>;
	sessionLibraryRestore(trashId: string): Promise<Reply<Workspace>>;
	sessionLibraryPurgeTrash(trashId: string, confirm: string): Promise<Reply<SessionLibrarySnapshot>>;
	sessionLibraryEmptyTrash(confirm: string): Promise<Reply<EmptyTrashResult>>;
	sessionLibraryExport(sessionId: string, format: SessionExportFormat): Promise<Reply<SessionExportResult>>;
}
