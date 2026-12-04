import type { Reply } from "./protocol.js";

export const workspaceDataChannels = {
	snapshot: "freehand:workspace-data-snapshot",
	pickDestination: "freehand:workspace-data-pick-destination",
	promote: "freehand:workspace-data-promote",
	cleanup: "freehand:workspace-data-cleanup",
	openFolder: "freehand:workspace-data-open-folder",
	exportDrafts: "freehand:workspace-data-export-drafts",
	repairConfig: "freehand:workspace-data-repair-config",
} as const;

export type ConfigRepairTarget = "settings" | "desktopState";

export interface WorkspaceOwnerRef {
	readonly id: string;
	readonly title: string;
	readonly trash: boolean;
	readonly archived: boolean;
	readonly running: boolean;
	readonly externalLocked: boolean;
	readonly matchKind: "exact" | "subdir" | "alias";
}

export interface WorkspaceOwnershipEntry {
	readonly id: string;
	readonly path: string;
	readonly bytes: number;
	readonly files: number;
	readonly partial: boolean;
	readonly updatedAt: number;
	readonly owners: readonly WorkspaceOwnerRef[];
	readonly ownershipUncertain: boolean;
	readonly hasRunningTerminal: boolean;
	readonly linkedWorktree: boolean;
	readonly canCopy: boolean;
	readonly canMove: boolean;
	readonly moveBlockedReason: string | null;
	readonly canClean: boolean;
	readonly cleanBlockedReason: string | null;
}

export interface ConfigHealthEntry {
	readonly target: ConfigRepairTarget;
	readonly label: string;
	readonly path: string;
	readonly status: "ok" | "missing" | "corrupt";
	readonly error: string | null;
	readonly canRepair: boolean;
}

export interface DiagnosticRecord {
	readonly at: string;
	readonly area: string;
	readonly message: string;
}

export interface WorkspaceDataHealth {
	readonly appVersion: string;
	readonly nodeVersion: string;
	readonly platform: string;
	readonly pid: number;
	readonly uptimeSeconds: number;
	readonly homeDir: string;
	readonly stateFile: string;
	readonly workspacesRoot: string;
	readonly diskFreeBytes: number | null;
	readonly gitAvailable: boolean;
	readonly sessionsCount: number;
	readonly archivedCount: number;
	readonly trashCount: number;
	readonly workspacesCount: number;
	readonly unownedWorkspacesCount: number;
	readonly draftsCount: number;
	readonly unreadableDraftsCount: number;
	readonly runningSessionsCount: number;
	readonly runningTerminalsCount: number;
	readonly configs: readonly ConfigHealthEntry[];
	readonly ownershipWarnings: readonly string[];
	readonly diagnostics: readonly DiagnosticRecord[];
	readonly copyableSummary: string;
}

export interface WorkspaceDataSnapshot {
	readonly workspaces: readonly WorkspaceOwnershipEntry[];
	readonly health: WorkspaceDataHealth;
}

export interface PromoteWorkspaceRequest {
	readonly workspaceId: string;
	readonly destination: string;
	readonly mode: "copy" | "move";
	readonly confirm?: boolean;
}

export interface PromoteWorkspaceResult {
	readonly workspaceId: string;
	readonly mode: "copy" | "move";
	readonly destination: string;
	readonly originalKept: boolean;
	readonly copiedFiles: number;
	readonly skippedSymlinks: number;
	readonly needsTrust: boolean;
}

export interface CleanupWorkspaceRequest {
	readonly workspaceId: string;
	readonly confirm: string;
}

export interface CleanupWorkspaceResult {
	readonly workspaceId: string;
	readonly removedPath: string;
}

export interface DraftExportEntry {
	readonly source: "session" | "pending-followup";
	readonly sessionId: string;
	readonly sessionTitle: string;
	readonly slot: string;
	readonly version: number | null;
	readonly text: string;
	readonly imageNames: readonly string[];
	readonly commentCount: number;
	readonly fileNames: readonly string[];
}

export interface UnreadableDraftEntry {
	readonly sessionId: string;
	readonly fileName: string;
	readonly reason: string;
}

export interface DraftExportBundle {
	readonly exportedAt: string;
	readonly formatVersion: 1;
	readonly homeDir: string;
	readonly drafts: readonly DraftExportEntry[];
	readonly unreadableDrafts: readonly UnreadableDraftEntry[];
}

export type DraftExportResult =
	| { readonly kind: "canceled" }
	| {
		readonly kind: "saved";
		readonly path: string;
		readonly draftsCount: number;
		readonly unreadableCount: number;
	};

export interface RepairConfigRequest {
	readonly target: ConfigRepairTarget;
	readonly confirm: boolean;
}

export interface RepairConfigResult {
	readonly target: ConfigRepairTarget;
	readonly backupPath: string;
	readonly repairedPath: string;
}

export interface WorkspaceDataBridge {
	workspaceDataSnapshot(): Promise<Reply<WorkspaceDataSnapshot>>;
	workspaceDataPickDestination(defaultPath?: string): Promise<Reply<string | null>>;
	workspaceDataPromote(request: PromoteWorkspaceRequest): Promise<Reply<PromoteWorkspaceResult>>;
	workspaceDataCleanup(request: CleanupWorkspaceRequest): Promise<Reply<CleanupWorkspaceResult>>;
	workspaceDataOpenFolder(workspaceId: string): Promise<Reply<string>>;
	workspaceDataExportDrafts(): Promise<Reply<DraftExportResult>>;
	workspaceDataRepairConfig(request: RepairConfigRequest): Promise<Reply<RepairConfigResult>>;
}
