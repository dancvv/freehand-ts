import type { WorkbenchBridge } from "./workbench-protocol.js";
import type { WindowBridge } from "./window-protocol.js";
import type { WorkspaceDataBridge } from "./workspace-data-protocol.js";
import type { GitWorkbenchBridge } from "./git-workbench-protocol.js";
import type { SessionLibraryBridge } from "./session-library-protocol.js";
import type { HistoryActionsBridge } from "./history-actions-protocol.js";
import type { ComposerFilesBridge } from "./composer-files-protocol.js";
import type { UserShellBridge } from "./user-shell-protocol.js";
import type { WebPreviewBridge } from "./web-preview-protocol.js";
import type { ComposerContent, ComposerDraft, DraftSaved, ImageReference } from "./composer-types.js";
import type { ObservationCursor, ObservationFrame, ObservationOwner, SessionStatusSnapshot } from "@freehandts/sdk";
import type { AuthMode, CompactionSettings, ProviderName, ReasoningEffort, SessionId } from "@freehandts/core";
import type {
	CanonicalEffort,
	ExternalEditorId,
	InstructionEntry,
	NativeSandbox,
	OpenInExternalEditorResult,
	PlanLimitsItem,
	SandboxMode,
	UpdateChannel,
	WorkspaceFileResults,
	readWorkspaceRule,
} from "@freehandts/host";

export const channels = {
	view: "freehand:view",
	pickProject: "freehand:pick-project",
	addProjectPath: "freehand:add-project-path",
	cloneProject: "freehand:clone-project",
	selectProject: "freehand:select-project",
	removeProject: "freehand:remove-project",
	projectTrust: "freehand:project-trust",
	clearProject: "freehand:clear-project",
	newSession: "freehand:new-session",
	newSessionForTarget: "freehand:new-session-for-target",
	openSession: "freehand:open-session",
	closeTab: "freehand:close-tab",
	reorderTabs: "freehand:reorder-tabs",
	submit: "freehand:submit",
	saveDraft: "freehand:save-draft",
	recoverDraft: "freehand:recover-draft",
	externalOwner: "freehand:external-owner",
	watchExternal: "freehand:watch-external",
	externalUpdate: "freehand:external-update",
	addImage: "freehand:add-image",
	sessionImage: "freehand:session-image",
	steer: "freehand:steer",
	promoteFollowUp: "freehand:promote-follow-up",
	updateFollowUp: "freehand:update-follow-up",
	resumeFollowUps: "freehand:resume-follow-ups",
	restoreDraft: "freehand:restore-draft",
	retryReply: "freehand:retry-reply",
	previewSession: "freehand:preview-session",
	stop: "freehand:stop",
	copyResume: "freehand:copy-resume",
	copyCode: "freehand:copy-code",
	copyImage: "freehand:copy-image",
	projectPreview: "freehand:project-preview",
	artifactImage: "freehand:artifact-image",
	artifactPreview: "freehand:artifact-preview",
	artifactAction: "freehand:artifact-action",
	workspaceList: "freehand:workspace-list",
	workspaceSearch: "freehand:workspace-search",
	workspacePreview: "freehand:workspace-preview",
	workspaceInstructions: "freehand:workspace-instructions",
	workspaceReadRule: "freehand:workspace-read-rule",
	workspaceSaveRule: "freehand:workspace-save-rule",
	openInEditor: "freehand:open-in-editor",
	planLimits: "freehand:plan-limits",
	modelContext: "freehand:model-context",
	toolOutput: "freehand:tool-output",
	settings: "freehand:settings",
	saveSettings: "freehand:save-settings",
	probeConnection: "freehand:probe-connection",
	copilotAuth: "freehand:copilot-auth",
	suggest: "freehand:suggest",
	checkUpdates: "freehand:check-updates",
	openReleaseUrl: "freehand:open-release-url",
	update: "freehand:update",
	sseResync: "freehand:sse-resync",
};

export type AppUpdateCheckResult =
	| {
			readonly status: "up-to-date";
			readonly source: "github" | "npm";
			readonly channel: UpdateChannel;
			readonly currentVersion: string;
			readonly message: string;
	  }
	| {
			readonly status: "update-available";
			readonly source: "github" | "npm";
			readonly channel: UpdateChannel;
			readonly currentVersion: string;
			readonly latestVersion: string;
			readonly reason: string;
			readonly actionLabel: string;
			readonly url: string | null;
			readonly commandDisplay: string | null;
			readonly message: string;
	  }
	| {
			readonly status: "opened";
			readonly source: "github";
			readonly channel: UpdateChannel;
			readonly currentVersion: string;
			readonly latestVersion: string;
			readonly url: string;
			readonly message: string;
	  }
	| {
			readonly status: "postponed";
			readonly source: "github";
			readonly channel: UpdateChannel;
			readonly currentVersion: string;
			readonly latestVersion: string;
			readonly url: string;
			readonly message: string;
	  }
	| {
			readonly status: "error";
			readonly source: "github" | "npm";
			readonly channel: UpdateChannel;
			readonly currentVersion: string;
			readonly message: string;
	  };

export type Reply<T> = { readonly ok: true; readonly data: T } |
	{ readonly ok: false; readonly error: string; readonly recovery?: SettingsChange["scope"] };

export type ProjectPreview =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "image"; readonly dataUrl: string };

export type ArtifactRootKind = "project" | "session" | "temp";

export interface ArtifactMeta {
	readonly path: string;
	readonly displayPath: string;
	readonly name: string;
	readonly rootKind: ArtifactRootKind;
	readonly size: number;
	readonly canOpen: boolean;
	readonly canPreview: boolean;
	readonly revealLabel: string;
}

export interface ArtifactImage extends ArtifactMeta {
	readonly kind: "image";
	readonly mime: string;
	readonly dataUrl: string;
}

export type ArtifactPreview =
	| (ArtifactMeta & { readonly kind: "image"; readonly mime: string; readonly dataUrl: string })
	| (ArtifactMeta & { readonly kind: "markdown"; readonly text: string })
	| (ArtifactMeta & {
			readonly kind: "table";
			readonly delimiter: "," | "\t";
			readonly rows: readonly (readonly string[])[];
			readonly truncated: boolean;
			readonly text: string;
	  })
	| (ArtifactMeta & { readonly kind: "pdf"; readonly bytes: Uint8Array; readonly pdfUrl?: string })
	| (ArtifactMeta & { readonly kind: "text"; readonly text: string; readonly sourceOnly: boolean; readonly previewUrl?: string })
	| (ArtifactMeta & { readonly kind: "unsupported"; readonly reason: string });

export type ArtifactAction = "open" | "reveal" | "save-as" | "copy-path";

export type ArtifactActionResult =
	| { readonly kind: "done"; readonly detail?: string }
	| { readonly kind: "saved"; readonly path: string }
	| { readonly kind: "canceled" };

export type ProjectWorkbenchTarget =
	| { readonly kind: "session"; readonly sessionId: string; readonly selection: number }
	| { readonly kind: "folder"; readonly selection: number };

export interface ProjectWorkbenchContext {
	readonly target: ProjectWorkbenchTarget;
	readonly cwd: string;
	readonly project: string | null;
	readonly checkoutRef?: string | null;
}

export type ProjectRule = Awaited<ReturnType<typeof readWorkspaceRule>>;

export interface OpenInEditorRequest {
	readonly target: ProjectWorkbenchTarget;
	readonly path?: string;
	readonly line?: number;
	readonly editor?: ExternalEditorId;
}

export type OpenInEditorResult = OpenInExternalEditorResult;

export interface PlanLimitsResponse {
	readonly items: readonly PlanLimitsItem[];
	readonly scopeKey?: string;
	readonly stale?: boolean;
}

export interface WorkspaceInstructions {
	readonly entries: readonly InstructionEntry[];
	readonly projectEnabled: boolean;
	readonly folderTrust: boolean | null;
	readonly canEdit: boolean;
}

export interface ModelOptionView {
	readonly serviceTier?: string | null;
}

export interface Connection {
	readonly connectionId?: string | null;
	readonly connectionName?: string | null;
	readonly connectionScope?: string;
	readonly provider: ProviderName;
	readonly model: string;
	readonly endpoint: string;
	readonly endpointHidden: boolean;
	readonly keyName: string;
	readonly auth: AuthMode;
	readonly keySource: "environment" | "saved" | "missing";
	readonly gateway: boolean;
	readonly serviceTier: string | null;
	readonly modelOptions: Readonly<Record<string, ModelOptionView>>;
	readonly reasoningEffort?: ReasoningEffort;
	readonly efforts?: readonly CanonicalEffort[];
}

export interface DefaultConnectionSummary {
	readonly connectionId: string;
	readonly connectionName: string;
	readonly provider: ProviderName;
	readonly model: string;
	readonly reasoningEffort: ReasoningEffort;
	readonly efforts: readonly CanonicalEffort[];
	readonly auth: AuthMode;
	readonly ready: boolean;
	readonly profileCount: number;
	readonly imageMaxBytes?: number;
	readonly gateway?: boolean;
}

export interface ProbeConnectionRequest {
	readonly scope: "defaults" | "session";
	readonly sessionId?: string;
	readonly connectionId?: string;
	readonly provider?: ProviderName;
	readonly endpoint?: string;
	readonly auth?: AuthMode;
	readonly keyName?: string;
	readonly apiKey?: string;
	readonly model?: string;
}

export interface ConnectionProbeResult {
	readonly ok: boolean;
	readonly count: number;
	readonly unavailable?: boolean;
	readonly models?: readonly string[];
	readonly efforts?: Readonly<Record<string, readonly CanonicalEffort[]>>;
	readonly error?: string;
}

export type CopilotAuthRequest =
	| { readonly action: "status" }
	| { readonly action: "connect"; readonly makeDefault?: boolean }
	| { readonly action: "begin-login"; readonly allowPlaintext: boolean; readonly makeDefault?: boolean }
	| { readonly action: "poll-login" }
	| { readonly action: "cancel-login" }
	| { readonly action: "logout" };

export type CopilotAuthStatusKind =
	| "unavailable"
	| "unauthenticated"
	| "unverified"
	| "authenticated"
	| "invalid"
	| "offline";

export type CopilotAuthFlow =
	| { readonly state: "idle" }
	| { readonly state: "starting" }
	| { readonly state: "device-code"; readonly url: string; readonly code: string }
	| { readonly state: "completed"; readonly login: string }
	| { readonly state: "error"; readonly message: string };

export interface CopilotSettingsSummary {
	readonly available: boolean;
	readonly authenticated: boolean;
	readonly verified: boolean;
	readonly authState: CopilotAuthStatusKind;
	readonly login: string;
	readonly envToken: boolean;
	readonly savedState: boolean;
	readonly statusError?: string;
	readonly storagePath: string;
	readonly storageNotice: string;
	readonly installHint: string;
}

export interface CopilotAuthState extends CopilotSettingsSummary {
	readonly flow: CopilotAuthFlow;
}

export interface ConnectionProfile {
	readonly id: string;
	readonly name: string;
	readonly active: boolean;
	readonly connection: Connection;
	readonly models: readonly string[] | null;
	readonly modelEfforts?: Readonly<Record<string, readonly CanonicalEffort[]>>;
}

export interface UserSkill {
	readonly name: string;
	readonly description: string;
	readonly text: string;
	readonly path: string;
}

export interface McpServerView {
	readonly name: string;
	readonly transport: "stdio" | "http";
	readonly commandLine: string;
	readonly url: string;
	readonly pairsLine: string;
	readonly persistent: boolean;
}

export type SkillMutation =
	| { readonly operation: "save"; readonly name: string; readonly text: string; readonly replace?: boolean }
	| { readonly operation: "remove"; readonly name: string; readonly confirm: boolean };

export type McpMutation =
	| {
			readonly operation: "save";
			readonly name: string;
			readonly commandLine?: string;
			readonly url?: string;
			readonly pairsLine?: string;
			readonly persistent?: boolean;
	  }
	| { readonly operation: "remove"; readonly name: string; readonly confirm: boolean };

export interface SuggestionResult {
	readonly turn: string;
	readonly status: "pending" | "ready" | "empty" | "failed" | "cancelled" | "disabled" | "stale";
	readonly text: string;
}

export interface SuggestionRequest {
	readonly sessionId: string;
	readonly turn: string;
	readonly cancel?: boolean;
}

export type ToolVisibilityMode = "show_all" | "hide_successful" | "hide_all" | "zen";
export type UiLanguage = "en" | "zh-CN";

export interface Settings {
	readonly defaults: Connection;
	readonly session: Connection | null;
	readonly activeConnection: string;
	readonly connections: readonly ConnectionProfile[];
	readonly compactionDefaults: CompactionSettings;
	readonly sessionCompaction: CompactionSettings | null;
	readonly nextQuestionDefaults: boolean;
	readonly sessionNextQuestion: boolean | null;
	readonly skills: readonly UserSkill[];
	readonly mcpServers: readonly McpServerView[];
	readonly sandbox: SandboxMode;
	readonly nativeSandbox: NativeSandbox | null;
	readonly windows: boolean;
	readonly signedIn: boolean;
	readonly copilot?: CopilotSettingsSummary;
	readonly providers: readonly {
		readonly name: ProviderName;
		readonly endpoint: string;
		readonly keyName: string;
	}[];
	readonly knownModels?: readonly string[];
	readonly persisted?: boolean;
	readonly defaultModels?: readonly string[] | null;
	readonly defaultModelEfforts?: Readonly<Record<string, readonly CanonicalEffort[]>>;
	readonly sessionModels?: readonly string[] | null;
	readonly sessionModelEfforts?: Readonly<Record<string, readonly CanonicalEffort[]>>;
	readonly defaultEfforts?: readonly CanonicalEffort[];
	readonly theme?: "dark" | "light" | "system";
	readonly toolVisibility?: ToolVisibilityMode;
	readonly language?: UiLanguage;
	readonly editor?: ExternalEditorId;
}

export type SettingsChange = {
	readonly scope: "defaults" | "session";
	readonly sessionId?: string;
	readonly operation?: "save" | "activate" | "delete" | "models";
	readonly connectionId?: string;
	readonly connectionName?: string;
	readonly makeDefault?: boolean;
	readonly confirm?: boolean;
	readonly models?: readonly string[];
	readonly model: string;
	readonly reasoningEffort?: ReasoningEffort;
	readonly theme?: "dark" | "light" | "system";
	readonly toolVisibility?: ToolVisibilityMode;
	readonly language?: UiLanguage;
	readonly editor?: ExternalEditorId;
	readonly syncDefaults?: boolean;
	readonly provider?: ProviderName;
	readonly endpoint?: string;
	readonly keyName?: string;
	readonly auth?: AuthMode;
	readonly apiKey?: string;
	readonly serviceTier?: string | null;
	readonly modelTierOverrides?: Readonly<Record<string, string | null>>;
	readonly compaction?: CompactionSettings;
	readonly nextQuestion?: boolean;
	readonly skill?: SkillMutation;
	readonly mcp?: McpMutation;
	readonly sandbox?: SandboxMode;
};

export interface RecentSession {
	readonly id: string;
	readonly title: string;
	readonly project: string | null;
	readonly cwd: string;
	readonly updated: number;
	readonly pinned?: boolean;
	readonly archived?: boolean;
}

export interface ProjectGroup {
	readonly path: string;
	readonly sessions: readonly RecentSession[];
}

export type ToolState = "running" | "ok" | "failed" | "timed_out" | "stopped" | "no_result";

export interface ToolOutputLog {
	readonly sessionId: string;
	readonly file: string;
	readonly text: string;
	readonly bytes: number;
	readonly truncated: boolean;
}

export type SessionImageRef =
	| { readonly kind: "draft"; readonly hash: string; readonly name: string }
	| { readonly kind: "stored"; readonly file: string; readonly name: string }
	| { readonly kind: "transcript"; readonly itemIndex: number; readonly imageIndex: number; readonly name: string };

export interface SessionImageData {
	readonly mime: string;
	readonly dataUrl: string;
	readonly name: string;
}

export type Entry =
	| {
			readonly kind: "user";
			readonly text: string;
			readonly images?: readonly SessionImageRef[];
			readonly filePaths?: readonly string[];
	  }
	| { readonly kind: "assistant" | "reasoning" | "note" | "failure"; readonly text: string }
	| {
			readonly kind: "tool";
			readonly command: string;
			readonly description?: string;
			readonly output: string;
			readonly status: string;
			readonly state?: ToolState;
			readonly outputFile?: string;
			readonly truncated?: boolean;
	  };

export type FollowUpOrigin = "submit" | "steering" | "next-turn" | "external" | "closed-window";

export interface FollowUp {
	readonly id: string;
	readonly text: string;
	readonly state: "queued" | "next" | "draft" | "unconfirmed" | "started";
	readonly reason?: "paused" | "stopped" | "external" | "closed-window";
	readonly origin?: FollowUpOrigin;
	readonly content?: ComposerContent;
}

export interface HistoryPreview {
	readonly title: string;
	readonly entries: readonly Entry[];
}

export type ModelContextKind = "user" | "assistant" | "reasoning" | "call" | "result" | "note";

export interface ModelContextItem {
	readonly index: number;
	readonly kind: ModelContextKind;
	readonly role: string;
	readonly chars: number;
	readonly tokens: number;
	readonly preview: string;
	readonly images: number;
}

export interface ModelContextBase {
	readonly sessionId: string;
	readonly path: string;
	readonly tokens: number;
	readonly estimatedTokens: number;
	readonly window: number | null;
	readonly provider: ProviderName;
	readonly transcriptEdits: number;
}

export type ModelContextSnapshot =
	| (ModelContextBase & {
		readonly state: "ready";
		readonly items: readonly ModelContextItem[];
	})
	| (ModelContextBase & {
		readonly state: "empty" | "invalid" | "unreadable";
		readonly items: readonly [];
		readonly message: string;
	});

export interface TurnTarget {
	readonly sessionId: string;
	readonly id: string;
}

export interface Meter extends Omit<SessionStatusSnapshot, "sessionDir"> {
	readonly connectionId: string | null;
	readonly connectionName?: string | null;
	readonly connectionScope: string;
	readonly efforts: readonly CanonicalEffort[];
	readonly imageMaxBytes?: number;
	readonly gateway?: boolean;
}

export type Update =
	| { readonly kind: "phase"; readonly text: string }
	| { readonly kind: "entry"; readonly entry: Entry }
	| { readonly kind: "delta"; readonly role: "assistant" | "reasoning"; readonly text: string }
	| { readonly kind: "reset-delta" }
	| { readonly kind: "tool-result"; readonly entry: Extract<Entry, { kind: "tool" }> }
	| { readonly kind: "meter"; readonly meter: Meter }
	| { readonly kind: "follow-ups"; readonly items: readonly FollowUp[] }
	| { readonly kind: "suggestion"; readonly suggestion: SuggestionResult }
	| { readonly kind: "title"; readonly title: string; readonly view: Workspace | null }
	| { readonly kind: "settled"; readonly view: Workspace | null; readonly error: string | null; readonly stopped: boolean };

export interface DesktopUpdate {
	readonly revision: number;
	readonly sessionId: SessionId | string | null;
	readonly change: Update;
}

export interface Workspace {
	readonly windowId?: string;
	readonly revision: number;
	readonly defaultConnection?: DefaultConnectionSummary;
	readonly chatgptSignedIn?: boolean;
	readonly chatgptAuthScope?: string;
	readonly project: string | null;
	readonly projects: readonly string[];
	readonly projectGroups: readonly ProjectGroup[];
	readonly projectTrust: boolean | null;
	readonly projectWorkbench?: ProjectWorkbenchContext;
	readonly recent: readonly RecentSession[];
	readonly tabs: readonly RecentSession[];
	readonly runningSessionIds: readonly string[];
	readonly running: {
		readonly phase: string;
		readonly deltaIndex: number | null;
		readonly attemptIndices?: readonly number[];
		readonly stopping: boolean;
	} | null;
	readonly followUps?: readonly FollowUp[];
	readonly session: {
		readonly title: string;
		readonly draft?: ComposerDraft;
		readonly draftError?: string;
		readonly meter: Meter;
		readonly elapsedSeconds: number;
		readonly entries: readonly Entry[];
		readonly retryFailureId?: string;
		readonly interrupted?: boolean;
		readonly nextQuestion?: boolean;
		readonly suggestionTurn?: string | null;
	} | null;
}

export interface SseResyncEvent {
	readonly view: Workspace | null;
	readonly resetRevision?: boolean;
}

export type ExternalUpdate = { token: string; frame: ObservationFrame } | { token: string; error: string };
export interface DesktopBridge extends WorkbenchBridge, GitWorkbenchBridge, HistoryActionsBridge, SessionLibraryBridge, ComposerFilesBridge, WindowBridge, WorkspaceDataBridge, UserShellBridge, WebPreviewBridge {
	externalOwner(id: string): Promise<Reply<ObservationOwner | null>>;
	watchExternal(options: { id: string; token: string; cursor?: ObservationCursor; ownerKey?: string } | null): Promise<Reply<void>>;
	onExternalUpdate(listener: (event: ExternalUpdate) => void): () => void;
	view(): Promise<Reply<Workspace>>;
	pickProject(): Promise<Reply<Workspace | null>>;
	addProjectPath(path: string): Promise<Reply<Workspace>>;
	cloneProject(options: { readonly url: string; readonly parentDir?: string; readonly folderName?: string }): Promise<Reply<Workspace>>;
	selectProject(path: string | null): Promise<Reply<Workspace>>;
	removeProject(path: string): Promise<Reply<Workspace>>;
	projectTrust(): Promise<Reply<Workspace | null>>;
	clearProject(): Promise<Reply<Workspace>>;
	newSession(): Promise<Reply<Workspace>>;
	newSessionForTarget(target: ProjectWorkbenchTarget): Promise<Reply<Workspace>>;
	openSession(id: string): Promise<Reply<Workspace>>;
	closeTab(id: string): Promise<Reply<Workspace>>;
	reorderTabs(ids: readonly string[]): Promise<Reply<Workspace>>;
	previewSession(id: string): Promise<Reply<HistoryPreview>>;
	recoverDraft(sessionId: string): Promise<Reply<ComposerDraft>>;
	saveDraft(options: { sessionId: string; version: number; content: ComposerContent }): Promise<Reply<DraftSaved>>;
	addImage(options: { sessionId: string; name: string; bytes: Uint8Array }): Promise<Reply<ImageReference>>;
	sessionImage(sessionId: string, ref: SessionImageRef): Promise<Reply<SessionImageData>>;
	submit(text: string | { sessionId: string; content: ComposerContent; draftOnly?: boolean }): Promise<Reply<void>>;
	steer(options: { readonly sessionId: string; readonly content: ComposerContent; readonly nextTurn: boolean }): Promise<Reply<void>>;
	promoteFollowUp(options: { readonly sessionId: string; readonly id: string }): Promise<Reply<void>>;
	updateFollowUp(options: { readonly sessionId: string; readonly id: string; readonly content: ComposerContent }): Promise<Reply<void>>;
	resumeFollowUps(options: { readonly sessionId: string }): Promise<Reply<void>>;
	restoreDraft(options: TurnTarget & { version: number }): Promise<Reply<ComposerDraft>>;
	retryReply(options: { readonly sessionId: string; readonly failureId: string }): Promise<Reply<void>>;
	stop(sessionId?: string): Promise<Reply<void>>;
	copyResume(): Promise<Reply<void>>;
	copyCode(text: string): Promise<Reply<void>>;
	copyImage?(bytes: Uint8Array): Promise<Reply<void>>;
	projectPreview(sessionId: string, path: string): Promise<Reply<ProjectPreview>>;
	artifactImage(sessionId: string, path: string): Promise<Reply<ArtifactImage>>;
	renewArtifactImage?(sessionId: string, url: string): Promise<string>;
	artifactPreview(sessionId: string, path: string): Promise<Reply<ArtifactPreview>>;
	artifactAction(sessionId: string, path: string, action: ArtifactAction): Promise<Reply<ArtifactActionResult>>;
	workspaceList(target: ProjectWorkbenchTarget, directory: string): Promise<Reply<WorkspaceFileResults>>;
	workspaceSearch(target: ProjectWorkbenchTarget, query: string): Promise<Reply<WorkspaceFileResults>>;
	workspacePreview(target: ProjectWorkbenchTarget, path: string): Promise<Reply<ProjectPreview>>;
	workspaceInstructions(target: ProjectWorkbenchTarget): Promise<Reply<WorkspaceInstructions>>;
	workspaceReadRule(target: ProjectWorkbenchTarget): Promise<Reply<ProjectRule>>;
	workspaceSaveRule(
		target: ProjectWorkbenchTarget,
		expected: Pick<ProjectRule, "name" | "version">,
		text: string,
	): Promise<Reply<ProjectRule>>;
	openInEditor(request: OpenInEditorRequest): Promise<Reply<OpenInEditorResult>>;
	planLimits(options?: { readonly fresh?: boolean }): Promise<Reply<PlanLimitsResponse>>;
	modelContext(sessionId: string): Promise<Reply<ModelContextSnapshot>>;
	toolOutput(sessionId: string, file: string): Promise<Reply<ToolOutputLog>>;
	settings(): Promise<Reply<Settings>>;
	saveSettings(change: SettingsChange): Promise<Reply<Workspace>>;
	probeConnection(request?: ProbeConnectionRequest): Promise<Reply<ConnectionProbeResult>>;
	copilotAuth(request: CopilotAuthRequest): Promise<Reply<CopilotAuthState>>;
	suggest(request: SuggestionRequest): Promise<Reply<SuggestionResult>>;
	checkUpdates(): Promise<Reply<AppUpdateCheckResult>>;
	openReleaseUrl(url: string): Promise<Reply<void>>;
	onUpdate(listener: (update: DesktopUpdate) => void): () => void;
	onSseResync?(listener: (event: SseResyncEvent) => void): () => void;
}
