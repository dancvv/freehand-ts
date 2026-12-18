import { emptyContent, maxImages, messageFor, type ComposerContent, type ComposerDraft } from "./composer-types.js";
import { content as parseContent, listWindowDraftSlots, needsImageConversion, prepareAttachedImages, prepareAttachedImagesAsync, readDraft, readDraftImage, recoverDraft, saveDraft, storeImageAsync, takeWindowDraft, type PreparedAttachedImage } from "./composer-store.js";
import { countUniqueFileAttachments, MAX_FILE_ATTACHMENTS, mergeFileAttachments, splitMessageFiles } from "./composer-files-format.js";
import { expandSlashCommand, type ComposerSessionContext } from "./composer-files-main.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { AuthStore, effectiveContextWindow, freehandHome, isJsonObject, normalizePersistedCost, parseAgentConfig, readFailedRequest, type JsonObject, type SessionId } from "@freehandts/core";
import { autoTitleSession, autoTitlesEnabled, configuredSandboxMode, createSession, fitEffort, folderTrust, gatewaySetting, invalidatePlanLimitsCache, modelEfforts, readChatgptPlanLimits, readSessionConfig, readSettings, readTranscriptItems, resolveImageMaxBytes, sessionInfo, sessionSandboxMode, sessionsRootDir, setFolderTrust, type ExternalEditorLauncher, type NativeImageOptimizer, type WorkspaceFileResults } from "@freehandts/host";
import { FreehandSession, type SessionEdit, type SessionEvent } from "@freehandts/sdk";
import { installedMcpCommand, installedResumeCommand, type InstalledCli } from "./handoff.js";
import {
	TOOL_OUTPUT_PREVIEW_LIMIT,
	clearPendingFileAttachments,
	findUserJournalOccurrenceAtOrAfter,
	liveOwner,
	normalizeToolDescription,
	readHistory,
	readHistoryReplay,
	readSentFileAttachmentsForFollowUp,
	recordSentFileAttachments,
	readStoredSessionImage,
	readToolOutputLog,
	readToolOutputPreview,
	readTranscriptSessionImage,
	validOutputFileName,
} from "./history.js";
import { buildContextSnapshot, readModelContext } from "./model-context.js";
import {
	closeTabId,
	loadNavigationState,
	openTabId,
	projectMatchKeys,
	registerProjectPath,
	removeProjectPath,
	reorderTabIds,
	saveNavigationState,
	type ExtraPersistedDraft,
	type NavigationMergeBase,
} from "./navigation-store.js";
import {
	DEFAULT_WINDOW_ID,
	WindowRegistry,
	draftSlotForWindow,
	journalByteSize,
	type PersistedWindowState,
	type WindowNavigation,
} from "./window-state.js";
import { desktopSessionId, projectPath, sessionPath } from "./paths.js";
import type { ArtifactRoots } from "./project-artifact.js";
import type { HistoryActionsHost } from "./history-actions-main.js";
import {
	buildWorkbenchContext,
	canonicalExistingDirectory,
	isScratchWorkspaceDir,
	parseScopedSessionTarget,
	resolveSessionRoot,
	runWorkspaceInstructions,
	runWorkspaceList,
	runWorkspaceOpenInEditor,
	runWorkspacePreview,
	runWorkspaceReadRule,
	runWorkspaceSaveRule,
	runWorkspaceSearch,
	type AuthoritativeSessionRoot,
	type WorkbenchStateSnapshot,
} from "./project-workbench-main.js";
import { CopilotAuthController } from "./copilot-auth.js";
import { applySessionSettings, parseSettingsChange, probeDesktopConnection, readDefaultConnectionSummary, readDesktopSettings, requireBash, requireCredentials, resolveSessionConnectionName, resolveSessionConnectionScope, saveDefaults } from "./settings.js";
import { readSuggestionTurn, SuggestionManager, writeSuggestionTurn } from "./suggestions.js";
import type { SessionLibraryContext } from "./session-library-core.js";
import type { UserShellSessionTarget } from "./user-shell-main.js";
import { checkoutRef, ProjectFolderScope } from "./workspace-project-group.js";
import { NavigationSessionCache, type ScannedSession } from "./navigation-session-cache.js";
import type { ConnectionProbeResult, CopilotAuthState, DefaultConnectionSummary, DesktopUpdate, Entry, FollowUp, HistoryPreview, Meter, OpenInEditorResult, PlanLimitsResponse, ProjectGroup, ProjectPreview, ProjectRule, ProjectWorkbenchTarget, RecentSession, SessionImageData, SessionImageRef, Settings, SuggestionResult, ToolOutputLog, ToolState, Update, Workspace, WorkspaceInstructions } from "./protocol.js";

const externalDraftNotice = "This session is already running in another FreeHandTS process. Your message is saved as a draft.";

type LiveUpdate = Exclude<Update, { kind: "settled" } | { kind: "title" }>;

type TurnRequest = { readonly kind: "submit"; readonly text: string; readonly content: ComposerContent } |
	{ readonly kind: "retry"; readonly failureId: string };

interface TurnAdmission {
	admitted: boolean;
	settled: boolean;
	readonly resolve: () => void;
	readonly reject: (error: unknown) => void;
}

interface LiveTurn {
	readonly id: SessionId;
	readonly session: FreehandSession;
	readonly entries: Entry[];
	readonly queued: FollowUp[];
	readonly queuedOffsets: Map<string, number>;
	startingFollowUp: FollowUp | undefined;
	startingOffset: number;
	readonly attemptIndices: number[];
	phase: string;
	deltaIndex: number | null;
	toolIndex: number | null;
	activeTool: { readonly command: string; readonly description?: string; readonly outputFile?: string } | null;
	stopping: boolean;
	accepting: boolean;
	streamStarted?: boolean;
	result: "pending" | "failure" | "finished";
	readonly admission?: TurnAdmission;
	preAdmissionError?: unknown;
}

interface NavigationSnapshot {
	readonly project: string | null;
	readonly projects: readonly string[];
	readonly selected: SessionId | null;
	readonly tabs: readonly SessionId[];
}

export class DesktopWorkspace {
	private readonly home = resolve(freehandHome());
	private readonly root = sessionsRootDir(this.home);
	private readonly windowScope = new AsyncLocalStorage<string>();
	private readonly windows: WindowRegistry;
	private projects: string[] = [];
	private navigationBase: NavigationMergeBase;
	private readonly activeTurns = new Map<SessionId, LiveTurn>();
	private readonly restoringFollowUps = new Set<string>();
	private readonly drafts = new Map<SessionId, FollowUp[]>();
	private readonly sessionErrors = new Map<SessionId, string>();
	private readonly snapshotFailures = new Map<SessionId, string>();
	private readonly activated = new Set<SessionId>();
	private readonly autoTitledSessions = new Set<SessionId>();
	private titleAbort = new AbortController();
	private readonly suggestions: SuggestionManager;
	private readonly copilotAuthController: CopilotAuthController;
	private reconciling: Promise<void> = Promise.resolve();
	private editing = false;
	private savingRule = false;
	private stoppingAll = false;
	private revision = 0;
	private chatgptAuthGeneration = 0;
	private lastChatgptAuthFingerprint: string | null = null;
	private lastPlanLimitsCacheKey: string | null = null;

	public constructor(
		private readonly stateFile: string,
		private readonly send: (event: DesktopUpdate) => void = () => {},
		private readonly installation?: InstalledCli,
		private readonly nativeImage: NativeImageOptimizer | null = null,
	) {
		// Decide the first-install default before a trust or credential action writes the first config.
		if (!existsSync(join(this.home, "config.json"))) configuredSandboxMode(this.home);
		const loaded = loadNavigationState({ stateFile, sessionsRoot: this.root });
		this.windows = new WindowRegistry({
			project: loaded.project,
			selected: loaded.selected,
			tabs: loaded.tabs,
			recentTabs: loaded.selected ? [loaded.selected, ...loaded.recentTabs.filter(id => id !== loaded.selected)] : loaded.recentTabs,
		});
		this.projects = [...loaded.projects];
		this.navigationBase = loaded.base;
		const scope = new ProjectFolderScope(this.projects, this.home);
		this.restoreSelection(this.windowNav(), id => scope.ownerOf(this.sessionRoot(id)));
		for (const [id, items] of loaded.drafts) {
			this.drafts.set(id, items);
		}
		this.suggestions = new SuggestionManager(this.home, (sessionId, suggestion) => {
			const sid = desktopSessionId(sessionId);
			if (this.activeTurns.has(sid)) return;
			const directory = sessionPath(this.root, sid);
			if (readSuggestionTurn(directory) !== suggestion.turn) return;
			if (readSessionConfig(directory)["next_question"] !== true) return;
			this.send({ revision: ++this.revision, sessionId: sid, change: { kind: "suggestion", suggestion } });
		});
		this.copilotAuthController = new CopilotAuthController(this.home);
		void this.reconcileOrphanedWindowDrafts(loaded.windows);
	}

	public runInWindow<T>(windowId: string, action: () => T): T {
		return this.windowScope.run(windowId, action);
	}

	public registerWindow(seedFromWindowId?: string): string {
		const id = this.windows.register(seedFromWindowId);
		try {
			this.saveState();
		} catch {
			// Window state still remains valid in memory.
		}
		return id;
	}

	public focusWindow(windowId: string): void {
		this.windows.focus(windowId);
	}

	public selectedSession(windowId?: string): SessionId | null {
		return this.windowNav(windowId).selected;
	}

	public activeWindowId(): string {
		return this.currentWindowId();
	}

	public beginBackgroundClose(preferredWindowId?: string | null): void {
		this.windows.beginBackgroundClose(preferredWindowId);
	}

	public async unregisterWindow(windowId: string): Promise<void> {
		const { wasPrimary, draftPromotion, draftSessions, closedNav } = this.windows.unregister(windowId);
		const slot = draftSlotForWindow(windowId);
		const touchedSessions = new Set<SessionId>(draftSessions);
		if (closedNav?.selected) touchedSessions.add(closedNav.selected);
		for (const tab of closedNav?.tabs ?? []) touchedSessions.add(tab);
		if (!wasPrimary && slot) {
			const changedSessions = new Set<SessionId>();
			for (const sessionId of touchedSessions) {
				try {
					const directory = sessionPath(this.root, sessionId);
					await takeWindowDraft(directory, this.home, slot, draftPromotion, (taken) => {
						let persisted = false;
						if (taken.displacedPrimary) {
							const id = taken.transferId ? `win-primary-${taken.transferId}` : undefined;
							if (this.appendRecoveredWindowDraft(sessionId, taken.displacedPrimary, id)) {
								changedSessions.add(sessionId);
								persisted = true;
							}
						}
						if (taken.content && !taken.promoted) {
							const id = taken.transferId ? `win-slot-${taken.transferId}` : undefined;
							if (this.appendRecoveredWindowDraft(sessionId, taken.content, id)) {
								changedSessions.add(sessionId);
								persisted = true;
							}
						}
						if (persisted) this.saveState();
					});
				} catch {
					// Ignore deleted or unreadable sessions during teardown.
				}
			}
			try {
				this.saveState();
			} catch {
				// Best-effort persistence on close.
			}
			for (const sessionId of changedSessions) {
				this.send({ revision: ++this.revision, sessionId, change: { kind: "follow-ups", items: this.followUps(sessionId) } });
			}
			return;
		}
		try {
			this.saveState();
		} catch {
			// Best-effort persistence on close.
		}
	}

	public reconcileOrphanedWindowDrafts(savedWindows: readonly PersistedWindowState[] = []): Promise<void> {
		const run = this.reconciling.then(() => this.runReconcileOrphanedWindowDrafts(savedWindows));
		this.reconciling = run.catch(() => {});
		return run;
	}

	private async runReconcileOrphanedWindowDrafts(savedWindows: readonly PersistedWindowState[] = []): Promise<void> {
		const candidateSessions = new Set<SessionId>();
		for (const win of savedWindows) {
			if (win.selected) candidateSessions.add(win.selected);
			for (const tab of win.tabs) candidateSessions.add(tab);
		}
		for (const id of this.tabOrder) candidateSessions.add(id);
		if (this.selected) candidateSessions.add(this.selected);
		const activeSlots = new Set(this.windows.attachedIds());
		let changed = false;
		const changedSessions = new Set<SessionId>();
		for (const sessionId of candidateSessions) {
			let directory: string;
			try {
				directory = sessionPath(this.root, sessionId);
			} catch {
				continue;
			}
			for (const slot of listWindowDraftSlots(directory, this.home)) {
				if (activeSlots.has(slot)) continue;
				try {
					await takeWindowDraft(directory, this.home, slot, true, (taken) => {
						if (taken.content && !taken.promoted) {
							const id = taken.transferId ? `win-slot-${taken.transferId}` : undefined;
							if (this.appendRecoveredWindowDraft(sessionId, taken.content, id)) {
								this.saveState();
								changed = true;
								changedSessions.add(sessionId);
							}
						}
					});
				} catch {
					// Keep going for other sessions.
				}
			}
		}
		if (changed) {
			try {
				this.saveState();
			} catch {
				// Keep recovered drafts in memory.
			}
			for (const sessionId of changedSessions) {
				this.send({ revision: ++this.revision, sessionId, change: { kind: "follow-ups", items: this.followUps(sessionId) } });
			}
		}
	}

	private appendRecoveredWindowDraft(sessionId: SessionId, content: ComposerContent, stableId?: string): boolean {
		const existing = this.drafts.get(sessionId) ?? [];
		const id = stableId ?? randomUUID();
		if (existing.some((item) => item.id === id)) return false;
		const text = messageFor(content) || content.images.map(({ name }) => `[Image: ${name}]`).join("\n");
		this.drafts.set(sessionId, [
			...existing,
			{ id, text, content, state: "draft", reason: "closed-window", origin: "closed-window" },
		]);
		return true;
	}

	private currentWindowId(explicit?: string): string {
		return explicit ?? this.windowScope.getStore() ?? DEFAULT_WINDOW_ID;
	}

	private windowNav(explicit?: string): WindowNavigation {
		return this.windows.get(this.currentWindowId(explicit));
	}

	private draftSlot(explicit?: string): string | undefined {
		return draftSlotForWindow(this.currentWindowId(explicit));
	}

	private get project(): string | null {
		return this.windowNav().project;
	}

	private get selected(): SessionId | null {
		return this.windowNav().selected;
	}

	private get tabOrder(): SessionId[] {
		return this.windowNav().tabOrder;
	}

	private get selection(): number {
		return this.windowNav().selection;
	}

	public view(windowId?: string): Workspace {
		if (windowId !== undefined) {
			return this.runInWindow(windowId, () => this.view());
		}
		const { byId, owners, groups, buckets } = this.navigationView();
		const nav = this.windowNav();
		if (nav.project !== null && !buckets.has(nav.project)) {
			nav.project = null;
			nav.selection++;
		}
		this.restoreSelection(nav, id => owners.get(id));
		const live = this.selected ? this.activeTurns.get(this.selected) ?? null : null;
		const result: Workspace["session"] = live ? {
			title: sessionInfo(live.session.sessionDir)?.title || "New session",
			meter: meterFor(live.session, this.home),
			elapsedSeconds: live.session.agent.meta.elapsed_s ?? 0,
			entries: [...live.entries],
		} : this.selected ? this.readSession(this.selected) : null;
		const history = result?.entries ?? [];
		if (this.selected && this.sessionErrors.get(this.selected) === externalDraftNotice && this.externalWork(this.selected).owner === null) {
			this.sessionErrors.delete(this.selected);
		}
		const failure = this.selected ? this.sessionErrors.get(this.selected) : undefined;
		const finalEntry = history.at(-1);
		const appendFailure = failure !== undefined && (finalEntry?.kind !== "failure" || finalEntry.text !== failure);
		const projectWorkbench = buildWorkbenchContext(this.workbenchState());
		const followUps = this.selected ? this.followUps(this.selected) : [];
		const hasUnsettledRecovery = followUps.some((item) => item.state === "started" || item.state === "unconfirmed");
		let defaultConnection: DefaultConnectionSummary | undefined;
		try {
			defaultConnection = readDefaultConnectionSummary(this.home);
		} catch {
			defaultConnection = undefined;
		}
		const chatgptAuth = this.resolveChatgptAuthContext();
		return {
			windowId: this.currentWindowId(),
			revision: this.revision,
			...(defaultConnection !== undefined ? { defaultConnection } : {}),
			chatgptSignedIn: chatgptAuth.signedIn,
			chatgptAuthScope: chatgptAuth.scopeKey,
			project: this.project,
			projects: [...this.projects],
			projectGroups: groups,
			projectTrust: this.project === null ? null : this.trustFor(this.project),
			...(projectWorkbench ? { projectWorkbench: { ...projectWorkbench, checkoutRef: checkoutRef(projectWorkbench.cwd) } } : {}),
			recent: buckets.get(nav.project) ?? [],
			tabs: this.tabOrder.flatMap(id => owners.get(id) === this.project ? byId.get(id) ?? [] : []),
			runningSessionIds: [...this.activeTurns.keys()],
			running: live ? {
				phase: live.phase,
				deltaIndex: live.deltaIndex,
				attemptIndices: [...live.attemptIndices],
				stopping: live.stopping,
			} : null,
			followUps,
			session: result ? {
				...result,
				...(this.selected ? this.composerDraft(this.selected) : {}),
				entries: appendFailure ? [...history, { kind: "failure", text: failure }] : history,
				interrupted: !live && (result.interrupted === true || hasUnsettledRecovery),
				retryFailureId: live || appendFailure || finalEntry?.kind !== "failure" ? undefined : result.retryFailureId,
			} : null,
		};
	}

	public setProject(path: string | null): Workspace {
		this.requireEditable();
		const nextProject = path === null ? null : projectPath(path);
		const nextProjects = nextProject === null ? this.projects : registerProjectPath(this.projects, nextProject);
		this.commitNavigation({
			project: nextProject,
			projects: nextProjects,
			selected: null,
			tabs: this.tabOrder,
		});
		return this.view();
	}

	public selectRegisteredProject(value: unknown): Workspace {
		if (value === null) return this.setProject(null);
		if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
			throw new Error("Invalid project path.");
		}
		const keys = projectMatchKeys(value);
		const registered = this.projects.some((entry) => [...projectMatchKeys(entry)].some((key) => keys.has(key)));
		if (!registered) {
			throw new Error("Choose this folder using the project picker first.");
		}
		return this.setProject(value);
	}

	public ensureProject(path: string): Workspace {
		this.requireEditable();
		const canonical = projectPath(path);
		const nextProjects = registerProjectPath(this.projects, canonical);
		if (nextProjects.length !== this.projects.length || nextProjects.some((item, index) => item !== this.projects[index])) {
			this.commitNavigation({
				project: this.project,
				projects: nextProjects,
				selected: this.selected,
				tabs: this.tabOrder,
			});
		}
		return this.view();
	}

	public removeProject(value: unknown): Workspace {
		this.requireEditable();
		const { projects: nextProjects } = removeProjectPath(this.projects, value);
		this.commitNavigation({
			project: this.project,
			projects: nextProjects,
			selected: this.selected,
			tabs: this.tabOrder,
		});
		return this.view();
	}

	public trustFor(path: string): boolean | null {
		return folderTrust(path, this.home);
	}

	public externalWork(value: unknown) {
		const id = desktopSessionId(value);
		const directory = sessionPath(this.root, id);
		const owner = liveOwner(directory);
		return { directory, homeDir: this.home, owner: owner === process.pid ? null : owner };
	}

	public workbenchSession(value: unknown) {
		const id = desktopSessionId(value);
		const info = sessionInfo(sessionPath(this.root, id));
		if (!info) throw new Error("This session is unavailable.");
		const root = this.sessionRoot(id);
		if (!root) throw new Error("This session has no valid working folder.");
		return {
			workdir: root.cwd,
			busy: this.isSessionBusy(id) || this.externalWork(id).owner !== null,
			snapshotFailure: this.activeTurns.get(id)?.session.snapshots.disabledReason ?? this.snapshotFailures.get(id) ?? null,
			open: () => this.open(id),
			undoTurn: (commit: string, options?: { readonly force?: boolean; readonly expectedPreviewToken?: string }) =>
				this.edit(async () => {
					this.requireSessionIdle(id);
					const undone = await this.open(id).undoTurn(commit, options);
					return { overwritten: undone?.overwritten ?? [] };
				}),
			putBack: () =>
				this.edit(async () => {
					this.requireSessionIdle(id);
					return await this.open(id).putBack();
				}),
		};
	}

	public currentProject(): string | null {
		return this.project;
	}

	public historyActionsHost(): HistoryActionsHost {
		return {
			homeDir: this.home,
			resolveSession: (id) => {
				this.requireSelected(id);
				const workdir = this.sessionRoot(id)?.cwd;
				if (!workdir) throw new Error("This session has no valid working folder.");
				return {
					workdir, sessionDir: sessionPath(this.root, id),
					entries: this.previewSession(id).entries,
					busy: this.activeTurns.has(id) || this.externalWork(id).owner !== null,
					open: () => this.open(id),
				};
			},
			runningWorkdirs: (except) => [...this.activeTurns.values()]
				.filter(turn => turn.id !== except).map(turn => turn.session.workdir),
			openBranchedSession: (id) => this.selectSession(id),
			clearSessionError: (id) => { this.sessionErrors.delete(id); },
			submitTurn: async (id, content) => {
				this.requireSelected(id);
				this.requireSessionIdle(id);
				if (this.externalWork(id).owner !== null) throw new Error("This session is running in another client.");
				await this.startAndAwaitAdmission(id, this.open(id), submitRequest(content));
			},
			draftSlot: () => this.draftSlot(),
			recordDraftSession: (id) => {
				const winId = this.currentWindowId();
				if (draftSlotForWindow(winId) !== undefined) this.windows.recordDraftSession(winId, id);
			},
			view: () => this.view(),
			withEditLock: (change) => this.edit(change),
		};
	}

	public selectionGeneration(): number {
		return this.selection;
	}

	public projectForPreview(value: unknown): string {
		const id = desktopSessionId(value);
		if (id !== this.selected) throw new Error("Open this session before previewing a file.");
		const root = this.sessionRoot(id);
		if (!root) throw new Error("This session has no valid working folder.");
		return root.cwd;
	}

	public artifactRoots(
		value: unknown,
		extraProtectedPaths: readonly string[] = [],
	): ArtifactRoots & { readonly sessionId: SessionId } {
		const id = this.requireSelected(value);
		const sessionDir = sessionPath(this.root, id);
		const root = this.sessionRoot(id);
		if (!root) throw new Error("This session has no valid working folder.");
		const scanned = this.scanSessions();
		const otherProjectDirs = new Set<string>(this.projects);
		const otherSessionDirs = new Set<string>();
		for (const item of scanned) {
			if (item.resolved?.cwd) otherProjectDirs.add(item.resolved.cwd);
			if (item.summary.id !== id) {
				otherSessionDirs.add(join(this.root, item.summary.id));
			}
		}
		return {
			sessionId: id,
			cwd: root.cwd,
			sessionDir,
			homeDir: this.home,
			protectedPaths: [this.home, this.root, this.stateFile, `${this.stateFile}.lock`, ...extraProtectedPaths],
			otherProjectDirs: [...otherProjectDirs],
			otherSessionDirs: [...otherSessionDirs],
		};
	}

	public userShellSession(value: unknown): UserShellSessionTarget {
		const id = this.requireSelected(value);
		const sessionDir = sessionPath(this.root, id);
		const root = this.sessionRoot(id);
		if (!root) throw new Error("This session has no valid working folder.");
		return {
			sessionId: id,
			workdir: root.cwd,
			sessionDir,
			homeDir: this.home,
			sandboxMode: sessionSandboxMode(sessionDir, this.home),
			open: () => this.activeTurns.get(id)?.session ?? this.open(id),
			isModelRunning: () => this.activeTurns.has(id),
			externalLocked: () => this.externalWork(id).owner !== null,
		};
	}

	public workspaceList(request: unknown): Promise<WorkspaceFileResults> {
		return runWorkspaceList(() => this.workbenchState(), request);
	}

	public workspaceSearch(request: unknown): Promise<WorkspaceFileResults> {
		return runWorkspaceSearch(() => this.workbenchState(), request);
	}

	public workspacePreview(request: unknown): Promise<ProjectPreview> {
		return runWorkspacePreview(() => this.workbenchState(), request);
	}

	public workspaceInstructions(request: unknown): Promise<WorkspaceInstructions> {
		return runWorkspaceInstructions(() => this.workbenchState(), request);
	}

	public workspaceReadRule(request: unknown): Promise<ProjectRule> {
		return runWorkspaceReadRule(() => this.workbenchState(), request);
	}

	public workspaceSaveRule(request: unknown): Promise<ProjectRule> {
		return runWorkspaceSaveRule(() => this.workbenchState(), (action) => this.withRuleSave(action), request);
	}

	public async openInEditor(
		request: unknown,
		options: { readonly protectedRoots?: readonly string[]; readonly launcher?: ExternalEditorLauncher } = {},
	): Promise<OpenInEditorResult> {
		let defaultEditor: unknown;
		try {
			defaultEditor = readSettings(this.home)["editor"];
		} catch {
			defaultEditor = undefined;
		}
		return await runWorkspaceOpenInEditor(() => this.workbenchState(), request, {
			defaultEditor,
			...(options.protectedRoots ? { protectedRoots: options.protectedRoots } : {}),
			...(options.launcher ? { launcher: options.launcher } : {}),
		});
	}

	private resolveChatgptAuthContext(): {
		readonly active: boolean;
		readonly signedIn: boolean;
		readonly scopeKey: string;
		readonly cacheKey: string | null;
	} {
		let signedIn = false;
		let accountSubject = "";
		let accountEmail = "";
		let savedAt = "";
		let authFileStamp = "missing";
		try {
			const store = new AuthStore(this.home);
			try {
				const st = statSync(store.path);
				authFileStamp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
			} catch {
				authFileStamp = "missing";
			}
			const data = store.load();
			const acct = data.active ? (data.accounts[data.active] ?? null) : null;
			if (acct && acct.refresh_token && acct.plan_usage) {
				signedIn = true;
				accountSubject = (acct.subject || data.active || "").trim();
				accountEmail = typeof acct.email === "string" ? acct.email.trim() : "";
				savedAt = typeof acct.saved_at === "string" ? acct.saved_at.trim() : "";
			}
		} catch {
			signedIn = false;
		}

		let defaultConnId = "";
		let defaultConnAuth = "";
		try {
			const summary = readDefaultConnectionSummary(this.home);
			defaultConnId = summary.connectionId;
			defaultConnAuth = summary.auth;
		} catch {
			/* ignore */
		}

		let selectedSessionAuth = "";
		let selectedSessionConnId = "";
		if (this.selected) {
			try {
				const cfg = readSessionConfig(sessionPath(this.root, this.selected));
				if (typeof cfg["auth"] === "string") selectedSessionAuth = cfg["auth"];
				selectedSessionConnId = resolveSessionConnectionScope(cfg, this.home).connectionId ?? "";
			} catch {
				/* ignore */
			}
		}

		const active = signedIn || defaultConnAuth === "chatgpt" || selectedSessionAuth === "chatgpt";
		// Non-token fingerprint capturing login/logout, account switch, or auth.json rewrites.
		const authFingerprint = `${signedIn ? "1" : "0"}|${accountSubject}|${accountEmail}|${savedAt}|${authFileStamp}`;
		if (this.lastChatgptAuthFingerprint !== null && authFingerprint !== this.lastChatgptAuthFingerprint) {
			this.chatgptAuthGeneration += 1;
			if (this.lastPlanLimitsCacheKey) {
				invalidatePlanLimitsCache(this.lastPlanLimitsCacheKey);
			}
		}
		this.lastChatgptAuthFingerprint = authFingerprint;

		if (!active) {
			if (this.lastPlanLimitsCacheKey) {
				invalidatePlanLimitsCache(this.lastPlanLimitsCacheKey);
				this.lastPlanLimitsCacheKey = null;
			}
			return { active: false, signedIn: false, scopeKey: "", cacheKey: null };
		}

		const effectiveConnId = selectedSessionConnId || defaultConnId;
		const mode = signedIn ? "signedin" : "conn";
		const scopeKey = `gen=${this.chatgptAuthGeneration}|${mode}|sub=${accountSubject}|email=${accountEmail}|conn=${defaultConnId}:${defaultConnAuth}|eff=${effectiveConnId}`;
		const cacheKey = `chatgpt|home=${this.home}|${scopeKey}`;
		if (this.lastPlanLimitsCacheKey && this.lastPlanLimitsCacheKey !== cacheKey) {
			invalidatePlanLimitsCache(this.lastPlanLimitsCacheKey);
		}
		this.lastPlanLimitsCacheKey = cacheKey;
		return { active: true, signedIn, scopeKey, cacheKey };
	}

	public async planLimits(
		request?: unknown,
		options: {
			readonly codexCommand?: readonly string[] | null;
			readonly env?: NodeJS.ProcessEnv;
			readonly now?: () => number;
			readonly cacheTtlMs?: number;
			readonly timeoutMs?: number;
		} = {},
	): Promise<PlanLimitsResponse> {
		const fresh = isJsonObject(request) && request["fresh"] === true;
		const authCtx = this.resolveChatgptAuthContext();
		if (!authCtx.active || !authCtx.cacheKey) {
			return { items: [] };
		}
		const item = await readChatgptPlanLimits({
			fresh,
			cacheKey: authCtx.cacheKey,
			...(options.codexCommand !== undefined ? { codexCommand: options.codexCommand } : {}),
			...(options.env !== undefined ? { env: options.env } : {}),
			...(options.now !== undefined ? { now: options.now } : {}),
			...(options.cacheTtlMs !== undefined ? { cacheTtlMs: options.cacheTtlMs } : {}),
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		});
		// Re-check auth state after the async Codex CLI call settles so a logout or
		// account switch mid-flight never returns the old account's limits as current.
		const latestCtx = this.resolveChatgptAuthContext();
		if (!latestCtx.active || latestCtx.cacheKey !== authCtx.cacheKey) {
			return {
				items: [],
				...(latestCtx.scopeKey ? { scopeKey: latestCtx.scopeKey } : {}),
				stale: true,
			};
		}
		return { items: [item], scopeKey: authCtx.scopeKey };
	}

	public async applyTrust(path: string, trusted: boolean, selectProject: boolean): Promise<Workspace> {
		return await this.edit(async () => {
			const cwd = projectPath(path);
			await setFolderTrust(cwd, trusted, this.home);
			const nextProjects = registerProjectPath(this.projects, cwd);
			if (selectProject && cwd !== this.project) {
				this.commitNavigation({
					project: cwd,
					projects: nextProjects,
					selected: null,
					tabs: this.tabOrder,
				});
			} else if (nextProjects.length !== this.projects.length || nextProjects.some((item, index) => item !== this.projects[index])) {
				this.commitNavigation({
					project: this.project,
					projects: nextProjects,
					selected: this.selected,
					tabs: this.tabOrder,
				});
			}
			if (cwd === this.project && this.selected && !this.activeTurns.has(this.selected)) {
				const root = this.sessionRoot(this.selected);
				if (root && root.cwd === cwd) {
					await this.editSession(this.selected, (session, edit) => {
						if (canonicalExistingDirectory(session.workdir) === cwd && session.isFresh()) {
							edit.setProjectInstructions(trusted);
						}
					});
				}
			}
			return this.view();
		});
	}

	public settings(): Settings {
		return readDesktopSettings(this.home, this.selected ? readSessionConfig(sessionPath(this.root, this.selected)) : null);
	}

	public async saveSettings(value: unknown): Promise<Workspace> {
		const change = parseSettingsChange(value);
		return await this.edit(async () => {
			if (change.scope === "defaults") {
				if (this.selected) this.requireSessionIdle(this.selected);
				await saveDefaults(this.home, change);
			} else {
				const targetId = change.sessionId !== undefined ? desktopSessionId(change.sessionId) : this.selected;
				if (!targetId) throw new Error("Open a session first.");
				this.requireSessionIdle(targetId);
				await this.editSession(targetId, async (session, edit) => {
					await applySessionSettings(this.home, session, edit, change);
				});
				if (change.model || change.nextQuestion === false) {
					this.suggestions.cancel(targetId, sessionPath(this.root, targetId));
				}
			}
			this.revision++;
			return this.view();
		});
	}

	public async probeConnection(value?: unknown): Promise<ConnectionProbeResult> {
		const requestedId =
			isJsonObject(value) && value["scope"] === "session" && value["sessionId"] !== undefined
				? desktopSessionId(value["sessionId"])
				: this.selected;
		const selectedSessionCfg = requestedId ? readSessionConfig(sessionPath(this.root, requestedId)) : null;
		return await probeDesktopConnection(this.home, selectedSessionCfg, value, 5_000);
	}

	public async copilotAuth(value: unknown): Promise<CopilotAuthState> {
		return await this.copilotAuthController.handle(value, () => {
			this.revision += 1;
		});
	}

	public suggest(value: unknown): SuggestionResult {
		if (!isJsonObject(value) || typeof value["turn"] !== "string") {
			throw new Error("Invalid suggestion request.");
		}
		const id = desktopSessionId(value["sessionId"]);
		const turn = value["turn"];
		const cancel = value["cancel"] === true;
		const directory = sessionPath(this.root, id);
		const currentTurn = readSuggestionTurn(directory);
		if (!turn || turn !== currentTurn) {
			return { turn, status: "stale", text: "" };
		}
		if (cancel) {
			this.suggestions.cancel(id, directory, turn);
			return { turn, status: "cancelled", text: "" };
		}
		const rawConfig = readSessionConfig(directory);
		if (this.activeTurns.has(id) || this.externalWork(id).owner !== null || rawConfig["next_question"] !== true) {
			return { turn, status: "disabled", text: "" };
		}
		const { entries } = this.readSession(id);
		return this.suggestions.request(id, directory, turn, rawConfig, entries);
	}

	public newSession(): Workspace {
		this.requireEditable();
		readSettings(this.home);
		requireBash(this.home);
		const cwd = this.project === null ? null : projectPath(this.project);
		const { id } = createSession({ cwd, surface: "graphical", sandbox: configuredSandboxMode(this.home), homeDir: this.home });
		const nextProjects = cwd === null ? this.projects : registerProjectPath(this.projects, cwd);
		const nextTabs = openTabId(this.tabOrder, id);
		this.commitNavigation({
			project: cwd,
			projects: nextProjects,
			selected: id,
			tabs: nextTabs,
		});
		return this.view();
	}

	public resolveNewSessionTarget(value: unknown): { readonly target: ProjectWorkbenchTarget; readonly cwd: string | null } {
		const target = parseScopedSessionTarget(value);
		if (target.selection !== this.selection) {
			throw new Error("The selected workspace changed.");
		}
		if (target.kind === "folder") {
			if (this.selected !== null) {
				throw new Error("The selected workspace changed.");
			}
			if (this.project === null) {
				throw new Error("No project folder is selected.");
			}
			const cwd = projectPath(this.project);
			if (cwd !== this.project) {
				throw new Error("The selected project folder changed.");
			}
			return { target, cwd: isScratchWorkspaceDir(cwd, this.home) ? null : cwd };
		}
		if (this.selected === null || target.sessionId !== this.selected) {
			throw new Error("The selected session changed.");
		}
		const resolved = this.sessionRoot(this.selected);
		if (!resolved) {
			throw new Error("This session has no valid working folder.");
		}
		if (resolved.project === null || isScratchWorkspaceDir(resolved.cwd, this.home)) {
			return { target, cwd: null };
		}
		return { target, cwd: projectPath(resolved.cwd) };
	}

	public newSessionForTarget(value: unknown): Workspace {
		this.requireEditable();
		const { cwd } = this.resolveNewSessionTarget(value);
		readSettings(this.home);
		requireBash(this.home);
		const { id } = createSession({ cwd, surface: "graphical", sandbox: configuredSandboxMode(this.home), homeDir: this.home });
		const nextTabs = openTabId(this.tabOrder, id);
		this.commitNavigation({
			project: this.project,
			projects: this.projects,
			selected: id,
			tabs: nextTabs,
		});
		return this.view();
	}

	public newNoProjectSession(): Workspace {
		this.requireEditable();
		readSettings(this.home);
		requireBash(this.home);
		const { id } = createSession({ cwd: null, surface: "graphical", sandbox: configuredSandboxMode(this.home), homeDir: this.home });
		const nextTabs = openTabId(this.tabOrder, id);
		this.commitNavigation({
			project: null,
			projects: this.projects,
			selected: id,
			tabs: nextTabs,
		});
		return this.view();
	}

	public libraryContext(): SessionLibraryContext {
		return {
			homeDir: this.home,
			activeSessionId: this.selected,
			openTabIds: [...this.tabOrder],
			registeredProjects: [...this.projects],
			runningSessionIds: new Set<string>(this.activeTurns.keys()),
		};
	}

	public assertEditable(): void {
		this.requireEditable();
	}

	public afterSessionTrashed(id: SessionId): Workspace {
		this.drafts.delete(id);
		this.sessionErrors.delete(id);
		this.snapshotFailures.delete(id);
		this.commitNavigation({
			project: this.project, projects: this.projects, selected: this.selected, tabs: this.tabOrder,
		}, id);
		return this.view();
	}

	public afterSessionRestored(id: SessionId): Workspace {
		if (this.sessionRoot(id)) return this.selectSession(id);
		return this.view();
	}

	public openSession(value: unknown): Workspace {
		this.requireEditable();
		const id = desktopSessionId(value);
		return this.selectSession(id);
	}

	private selectSession(id: SessionId): Workspace {
		const root = this.sessionRoot(id);
		if (!root) throw new Error("The session’s working folder is unavailable.");
		const owner = new ProjectFolderScope(this.projects, this.home).ownerOf(root);
		const project = owner === undefined ? root.cwd : owner;
		const projects = owner === undefined ? registerProjectPath(this.projects, root.cwd) : this.projects;
		if (owner === undefined && new ProjectFolderScope(projects, this.home).ownerOf(root) !== project) {
			throw new Error("The session’s working folder cannot be opened as a project.");
		}
		if (!this.activeTurns.has(id)) this.readSession(id);
		this.commitNavigation({
			project, projects, selected: id, tabs: openTabId(this.tabOrder, id),
		});
		return this.view();
	}

	public closeTab(value: unknown): Workspace {
		this.requireEditable();
		const id = desktopSessionId(value);
		const visible = this.scopedTabIds();
		if (!visible.includes(id)) return this.view();
		const { selected } = closeTabId(visible, this.selected, id);
		this.commitNavigation({
			project: this.project, projects: this.projects, selected, tabs: this.tabOrder.filter(tab => tab !== id),
		});
		return this.view();
	}

	public reorderTabs(value: unknown): Workspace {
		this.requireEditable();
		const visible = this.scopedTabIds();
		const nextVisible = reorderTabIds(visible, value).values();
		const visibleIds = new Set(visible);
		const nextTabs = this.tabOrder.map(id => visibleIds.has(id) ? nextVisible.next().value ?? id : id);
		this.commitNavigation({
			project: this.project,
			projects: this.projects,
			selected: this.selected,
			tabs: nextTabs,
		});
		return this.view();
	}

	public resumeCommand(): string {
		if (!this.selected) throw new Error("Open a session first.");
		if (this.installation) return installedResumeCommand(this.installation, this.home, this.selected);
		return `freehandts --resume ${this.selected}`;
	}

	public previewSession(value: unknown): HistoryPreview {
		const id = desktopSessionId(value);
		const live = this.activeTurns.get(id);
		if (live) {
			return {
				title: sessionInfo(live.session.sessionDir)?.title || "New session",
				entries: [...live.entries],
			};
		}
		const { title, entries } = this.readSession(id);
		return { title, entries };
	}

	public async modelContext(value: unknown) {
		const id = this.requireSelected(value);
		const selection = this.selection;
		const directory = sessionPath(this.root, id);
		const live = this.activeTurns.get(id);
		if (live) {
			const { cfg, meta, items } = live.session.agent;
			return buildContextSnapshot({
				sessionId: id, directory, items, provider: cfg.provider, window: cfg.context_window,
				lastContextTokens: meta.last_context_tokens, transcriptEdits: meta.transcript_edits,
			});
		}
		const snapshot = await readModelContext({ sessionId: id, directory });
		if (selection !== this.selection || this.selected !== id) throw new Error("The selected session changed.");
		return snapshot;
	}

	public readToolOutput(value: unknown): ToolOutputLog {
		if (!isJsonObject(value)) throw new Error("Invalid Bash log request.");
		const id = this.requireSelected(value["sessionId"]);
		const directory = sessionPath(this.root, id);
		return { sessionId: id, ...readToolOutputLog(directory, value["file"]) };
	}

	private readSession(id: SessionId): NonNullable<Workspace["session"]> {
		const directory = sessionPath(this.root, id);
		const info = sessionInfo(directory);
		if (!info) throw new Error("This session could not be read.");
		const root = resolveSessionRoot(directory, this.home);
		const raw = readSessionConfig(directory);
		const config = parseAgentConfig(raw);
		const items = readTranscriptItems(directory);
		const number = (name: string) => {
			const value = info.meta[name];
			return typeof value === "number" ? value : 0;
		};
		const replay = readHistoryReplay({
			directory, items, provider: config.provider, checkInterrupted: true,
			...(typeof info.meta["status"] === "string" ? { persistedStatus: info.meta["status"] } : {}),
		});
		const connectionIdentity = resolveSessionConnectionScope(raw, this.home);
		const connectionName = resolveSessionConnectionName(raw, this.home);
		const { costUsd, costKnown } = normalizePersistedCost(info.meta);
		const offeredEfforts = modelEfforts(raw, config.model, this.home);
		const imageMaxBytes = resolveImageMaxBytes(raw, config.model);
		return {
			title: info.title || "New session",
			entries: replay.entries,
			interrupted: replay.interrupted,
			retryFailureId: readFailedRequest(info.meta)?.id,
			nextQuestion: raw["next_question"] === true,
			suggestionTurn: readSuggestionTurn(directory),
			elapsedSeconds: number("elapsed_s"),
			meter: {
				sessionId: id,
				workdir: root === null ? "" : typeof raw["workdir"] === "string" && raw["workdir"].length > 0 ? resolve(raw["workdir"]) : info.cwd,
				provider: config.provider,
				model: config.model,
				reasoningEffort: fitEffort(config.reasoning_effort, offeredEfforts),
				efforts: offeredEfforts,
				sandboxMode: sessionSandboxMode(directory, this.home),
				turn: number("turn"),
				status: typeof info.meta["status"] === "string" ? info.meta["status"] : "idle",
				inputTokens: number("input_tokens"),
				cachedTokens: number("cached_tokens"),
				outputTokens: number("output_tokens"),
				lastContextTokens: number("last_context_tokens"),
				contextWindow: effectiveContextWindow(config, info.meta),
				costUsd,
				costKnown,
				connectionId: connectionIdentity.connectionId,
				connectionName,
				connectionScope: connectionIdentity.connectionScope,
				imageMaxBytes,
				gateway: Boolean(gatewaySetting(raw)),
			},
		};
	}

	private composerDraft(id: SessionId): Pick<NonNullable<Workspace["session"]>, "draft" | "draftError"> {
		try { return { draft: readDraft(sessionPath(this.root, id), this.home, this.draftSlot()) }; }
		catch (error) { return { draftError: `Unable to read the saved draft. ${errorMessage(error)}` }; }
	}

	public recoverDraft(value: unknown): Promise<ComposerDraft> {
		return recoverDraft(sessionPath(this.root, desktopSessionId(value)), this.home, this.draftSlot());
	}

	public async saveDraft(value: unknown) {
		if (!isJsonObject(value)) throw new Error("Invalid draft.");
		const id = desktopSessionId(value["sessionId"]);
		const winId = this.currentWindowId();
		const slot = draftSlotForWindow(winId);
		const saved = await saveDraft(sessionPath(this.root, id), value["version"], value["content"], this.home, slot);
		if (slot !== undefined && saved.kind === "saved") {
			this.windows.recordDraftSession(winId, id);
		}
		return saved;
	}

	private sessionImageMaxBytes(sessionDir: string): number {
		try {
			return resolveImageMaxBytes(readSessionConfig(sessionDir));
		} catch {
			return resolveImageMaxBytes(null);
		}
	}

	public async addImage(value: unknown) {
		if (!value || typeof value !== "object" || !("sessionId" in value) || !("bytes" in value) || !("name" in value)) throw new Error("Invalid attachment.");
		const sessionDir = sessionPath(this.root, desktopSessionId(value.sessionId));
		return await storeImageAsync(sessionDir, value.name, value.bytes, this.home, {
			maxBytes: this.sessionImageMaxBytes(sessionDir),
			nativeImage: this.nativeImage,
		});
	}

	public readSessionImage(value: unknown): SessionImageData {
		if (!isJsonObject(value)) throw new Error("Invalid session image request.");
		const sessionDir = sessionPath(this.root, desktopSessionId(value["sessionId"]));
		const ref = parseSessionImageRef(value["ref"]);
		switch (ref.kind) {
			case "draft": {
				const loaded = readDraftImage(sessionDir, ref.hash, this.home);
				return { mime: loaded.mime, dataUrl: loaded.dataUrl, name: ref.name };
			}
			case "stored":
				return readStoredSessionImage(sessionDir, ref.file);
			case "transcript":
				return readTranscriptSessionImage(sessionDir, ref.itemIndex, ref.imageIndex, ref.name);
			default: {
				const _exhaustive: never = ref;
				return _exhaustive;
			}
		}
	}

	public composerSession(value: unknown): ComposerSessionContext {
		const id = desktopSessionId(value);
		const sessionDir = sessionPath(this.root, id);
		const info = sessionInfo(sessionDir);
		if (!info) throw new Error("This session is unavailable.");
		const root = this.sessionRoot(id);
		const raw = readSessionConfig(sessionDir);
		return {
			sessionDir,
			cwd: root?.cwd ?? "",
			projectTrusted: raw["project_instructions"] !== false,
			homeDir: this.home,
			imageMaxBytes: resolveImageMaxBytes(raw),
		};
	}

	private expandContentSlashCommand(id: SessionId, content: ComposerContent): ComposerContent {
		if (!content.text.startsWith("/")) return content;
		const ctx = this.composerSession(id);
		const expanded = expandSlashCommand({
			cwd: ctx.cwd,
			text: content.text,
			project: ctx.projectTrusted,
			homeDir: ctx.homeDir,
		});
		return expanded === null ? content : { ...content, text: expanded };
	}

	public submit(value: unknown): void {
		this.requireEditable();
		let id: SessionId;
		if (isJsonObject(value)) {
			id = desktopSessionId(value["sessionId"]);
		} else {
			if (!this.selected) throw new Error("Start a session before sending a message.");
			id = this.selected;
		}
		this.requireSessionIdle(id);
		const rawContent = isJsonObject(value) ? parseContent(value["content"]) : { ...emptyContent, text: messageText(value) };
		sessionPath(this.root, id);
		if ((isJsonObject(value) && value["draftOnly"] === true) || this.externalWork(id).owner !== null) {
			const request = submitRequest(rawContent);
			const earlier = this.drafts.get(id) ?? [];
			this.drafts.set(id, [...earlier, { id: randomUUID(), text: request.text, content: rawContent, state: "draft", reason: "external", origin: "external" }]);
			try { this.saveState(); }
			catch (error) { this.drafts.set(id, earlier); throw error; }
			this.sessionErrors.set(id, externalDraftNotice);
			this.revision++;
			this.send({ revision: this.revision, sessionId: id, change: { kind: "settled", view: this.view(), error: null, stopped: false } });
			return;
		}
		const content = this.expandContentSlashCommand(id, rawContent);
		const request = submitRequest(content);
		this.start(id, this.open(id), request);
	}

	public retryReply(value: unknown): void {
		this.requireEditable();
		if (!isJsonObject(value) || typeof value["failureId"] !== "string" || value["failureId"].length > 80) {
			throw new Error("Choose a failed reply to retry.");
		}
		const id = desktopSessionId(value["sessionId"]);
		this.requireSessionIdle(id);
		if (this.externalWork(id).owner !== null) throw new Error("Wait for the external turn to finish before retrying.");
		this.start(id, this.open(id), { kind: "retry", failureId: value["failureId"] });
	}

	public steer(value: unknown): void | Promise<void> {
		if (!isJsonObject(value)) throw new Error("Choose the running session before adding a message.");
		const id = desktopSessionId(value["sessionId"]);
		const rawContent = value["content"] ? parseContent(value["content"]) : { ...emptyContent, text: messageText(value["text"]) };
		const content = this.expandContentSlashCommand(id, rawContent);
		const { text } = submitRequest(content);
		const turn = this.activeTurns.get(id);
		if (!turn || turn.stopping || !turn.accepting) {
			throw new Error("This turn has ended or is stopping. Your message is still in the composer.");
		}
		const next = value["nextTurn"] === true;
		const budget = turn.session.agent.cfg.image_max_bytes;
		const applyPrepared = (prepared: readonly PreparedAttachedImage[]) => {
			if (this.activeTurns.get(id) !== turn || turn.stopping || !turn.accepting) {
				throw new Error("This turn has ended or is stopping. Your message is still in the composer.");
			}
			const preparedContent: ComposerContent =
				prepared.length > 0 ? { ...content, images: prepared.map((item) => item.ref) } : content;
			const pending: FollowUp = { id: randomUUID(), text, content: preparedContent, state: next ? "next" : "queued", origin: next ? "next-turn" : "steering" };
			const pendingEntry = userEntryForContent(preparedContent);
			if (pendingEntry.filePaths?.length) {
				recordSentFileAttachments(turn.session.sessionDir, pendingEntry.text, pendingEntry.filePaths, this.home, {
					followUpId: pending.id,
					pending: true,
				});
			}
			const offset = journalByteSize(turn.session.sessionDir);
			turn.queued.push(pending);
			turn.queuedOffsets.set(pending.id, offset);
			try { this.saveState(); }
			catch (error) {
				turn.queued.pop();
				turn.queuedOffsets.delete(pending.id);
				throw error;
			}
			if (!next) turn.session.queueFollowUp(text, prepared.map((item) => item.part), pending.id);
			this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
		};
		if (needsImageConversion(turn.session.sessionDir, content.images, this.home, budget)) {
			return prepareAttachedImagesAsync(turn.session.sessionDir, content.images, this.home, {
				maxBytes: budget,
				nativeImage: this.nativeImage,
			}).then(applyPrepared);
		}
		applyPrepared(
			prepareAttachedImages(turn.session.sessionDir, content.images, this.home, {
				maxBytes: budget,
				nativeImage: this.nativeImage,
			}),
		);
	}

	public dismissFollowUp(value: unknown): void {
		if (!isJsonObject(value) || typeof value["id"] !== "string") throw new Error("Choose a message to dismiss.");
		const id = desktopSessionId(value["sessionId"]);
		const key = value["id"];
		const turn = this.activeTurns.get(id);
		const activeQueued = turn?.queued.find((item) => item.id === key);
		if (turn && activeQueued) {
			if (activeQueued.state !== "next" && !turn.session.agent.unqueueMessage(activeQueued.text, activeQueued.id)) {
				throw new Error("This message is already being delivered.");
			}
			turn.queued.splice(turn.queued.indexOf(activeQueued), 1);
			turn.queuedOffsets.delete(activeQueued.id);
			clearPendingFileAttachments(turn.session.sessionDir, activeQueued.id, this.home);
			this.saveState();
			this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
			return;
		}
		const existing = this.drafts.get(id) ?? [];
		const target = existing.find((item) => item.id === key);
		if (!target) throw new Error("That follow-up record is unavailable.");
		const remaining = existing.filter((item) => item.id !== key);
		if (remaining.length > 0) this.drafts.set(id, remaining);
		else this.drafts.delete(id);
		clearPendingFileAttachments(sessionPath(this.root, id), key, this.home);
		this.saveState();
		this.send({ revision: ++this.revision, sessionId: id, change: { kind: "follow-ups", items: this.followUps(id) } });
	}

	public promoteFollowUp(value: unknown): void | Promise<void> {
		if (!isJsonObject(value) || typeof value["id"] !== "string") throw new Error("Choose a queued message to send now.");
		const id = desktopSessionId(value["sessionId"]);
		const key = value["id"];
		const turn = this.activeTurns.get(id);
		if (!turn || turn.stopping || !turn.accepting) {
			throw new Error("This turn is no longer running.");
		}
		const initialIdx = turn.queued.findIndex((item) => item.id === key);
		if (initialIdx < 0) throw new Error("That queued message is no longer pending.");
		const initialItem = turn.queued[initialIdx]!;
		if (initialItem.state !== "next") return;
		const itemImages = initialItem.content?.images ?? [];
		const budget = turn.session.agent.cfg.image_max_bytes;
		const applyPromote = (prepared: readonly PreparedAttachedImage[]) => {
			if (this.activeTurns.get(id) !== turn || turn.stopping || !turn.accepting) {
				throw new Error("This turn is no longer running.");
			}
			const idx = turn.queued.findIndex((entry) => entry.id === key);
			if (idx < 0 || turn.queued[idx] !== initialItem) {
				throw new Error("That queued message changed before it could be sent.");
			}
			const item = turn.queued[idx]!;
			if (item.state !== "next") return;
			const nextContent =
				item.content && prepared.length > 0
					? { ...item.content, images: prepared.map((entry) => entry.ref) }
					: item.content;
			const promoted: FollowUp = {
				...item,
				...(nextContent ? { content: nextContent } : {}),
				state: "queued",
				origin: "steering",
			};
			turn.queued[idx] = promoted;
			turn.queuedOffsets.set(promoted.id, journalByteSize(turn.session.sessionDir));
			try {
				this.saveState();
			} catch (error) {
				turn.queued[idx] = item;
				throw error;
			}
			turn.session.queueFollowUp(promoted.text, prepared.map((entry) => entry.part), promoted.id);
			this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
		};
		if (needsImageConversion(turn.session.sessionDir, itemImages, this.home, budget)) {
			return prepareAttachedImagesAsync(turn.session.sessionDir, itemImages, this.home, {
				maxBytes: budget,
				nativeImage: this.nativeImage,
			}).then(applyPromote);
		}
		applyPromote(
			prepareAttachedImages(turn.session.sessionDir, itemImages, this.home, {
				maxBytes: budget,
				nativeImage: this.nativeImage,
			}),
		);
	}

	public updateFollowUp(value: unknown): void | Promise<void> {
		if (!isJsonObject(value) || typeof value["id"] !== "string") throw new Error("Choose a queued message to update.");
		const id = desktopSessionId(value["sessionId"]);
		const key = value["id"];
		const rawContent = value["content"] ? parseContent(value["content"]) : { ...emptyContent, text: messageText(value["text"]) };
		const content = this.expandContentSlashCommand(id, rawContent);
		const { text } = submitRequest(content);

		const turn = this.activeTurns.get(id);
		if (turn) {
			const initialIdx = turn.queued.findIndex((item) => item.id === key);
			if (initialIdx >= 0) {
				const initialPrev = turn.queued[initialIdx]!;
				const budget = turn.session.agent.cfg.image_max_bytes;
				const applyUpdate = (prepared: readonly PreparedAttachedImage[]) => {
					if (this.activeTurns.get(id) !== turn || turn.stopping || !turn.accepting) {
						throw new Error("This message was already delivered to the model.");
					}
					const idx = turn.queued.findIndex((item) => item.id === key);
					if (idx < 0 || turn.queued[idx] !== initialPrev) {
						throw new Error("That queued message changed before this edit could be applied.");
					}
					const prev = turn.queued[idx]!;
					const isSteering = prev.state !== "next";
					if (isSteering && !turn.session.agent.unqueueMessage(prev.text, prev.id)) {
						throw new Error("This message was already delivered to the model.");
					}
					const nextContent: ComposerContent =
						prepared.length > 0 ? { ...content, images: prepared.map((entry) => entry.ref) } : content;
					const updated: FollowUp = { ...prev, text, content: nextContent };
					const updatedEntry = userEntryForContent(nextContent);
					recordSentFileAttachments(
						turn.session.sessionDir,
						updatedEntry.text,
						updatedEntry.filePaths ?? [],
						this.home,
						{
							followUpId: prev.id,
							pending: true,
						},
					);
					turn.queued[idx] = updated;
					try {
						this.saveState();
					} catch (error) {
						turn.queued[idx] = prev;
						if (isSteering) {
							const prevImages = prev.content
								? prepareAttachedImages(turn.session.sessionDir, prev.content.images, this.home, {
										maxBytes: budget,
										nativeImage: this.nativeImage,
									}).map((entry) => entry.part)
								: [];
							turn.session.queueFollowUp(prev.text, prevImages, prev.id);
						}
						throw error;
					}
					if (isSteering) turn.session.queueFollowUp(updated.text, prepared.map((entry) => entry.part), updated.id);
					this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
				};
				if (needsImageConversion(turn.session.sessionDir, content.images, this.home, budget)) {
					return prepareAttachedImagesAsync(turn.session.sessionDir, content.images, this.home, {
						maxBytes: budget,
						nativeImage: this.nativeImage,
					}).then(applyUpdate);
				}
				applyUpdate(
					prepareAttachedImages(turn.session.sessionDir, content.images, this.home, {
						maxBytes: budget,
						nativeImage: this.nativeImage,
					}),
				);
				return;
			}
		}

		const existing = this.drafts.get(id) ?? [];
		const idx = existing.findIndex((item) => item.id === key);
		if (idx < 0) throw new Error("That queued message is no longer available.");
		const prev = existing[idx]!;
		if (prev.state === "started" || prev.state === "unconfirmed") {
			throw new Error("Recovered delivery records cannot be edited in place. Check history or move to draft instead.");
		}
		const nextList = [...existing];
		nextList[idx] = { ...prev, text, content };
		const updatedDraftEntry = userEntryForContent(content);
		recordSentFileAttachments(
			sessionPath(this.root, id),
			updatedDraftEntry.text,
			updatedDraftEntry.filePaths ?? [],
			this.home,
			{
				followUpId: prev.id,
				pending: true,
			},
		);
		this.drafts.set(id, nextList);
		this.saveState();
		this.send({ revision: ++this.revision, sessionId: id, change: { kind: "follow-ups", items: this.followUps(id) } });
	}

	public resumeFollowUps(value: unknown): void {
		if (!isJsonObject(value)) throw new Error("Choose a session to resume queued messages.");
		const id = desktopSessionId(value["sessionId"]);
		if (this.activeTurns.has(id)) throw new Error("This session is already running.");
		const existing = this.drafts.get(id) ?? [];
		// Explicitly skip "started" and "unconfirmed" records so ambiguous crash deliveries never auto-resend.
		const resumableIdx = existing.findIndex((item) => item.state === "draft");
		if (resumableIdx < 0) throw new Error("No paused queued messages to resume.");
		const head = existing[resumableIdx]!;
		const remaining = existing.filter((_, idx) => idx !== resumableIdx);
		const body: ComposerContent = head.content ?? { ...emptyContent, text: head.text };
		const othersToQueue = remaining.filter((item) => item.state === "draft" && (item.origin === "next-turn" || item.origin === "steering"));
		const keptDrafts = remaining.filter((item) => !othersToQueue.includes(item));
		if (keptDrafts.length > 0) this.drafts.set(id, keptDrafts);
		else this.drafts.delete(id);
		this.saveState();
		try {
			this.submit({ sessionId: id, content: body, draftOnly: false });
		} catch (error) {
			this.drafts.set(id, existing);
			this.saveState();
			throw error;
		}
		const turn = this.activeTurns.get(id);
		if (turn && othersToQueue.length > 0) {
			for (const queued of othersToQueue) {
				turn.queued.push({ ...queued, state: "next", origin: "next-turn" });
				turn.queuedOffsets.set(queued.id, turn.startingOffset);
			}
			this.saveState();
			this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
		}
	}

	public async restoreDraft(value: unknown): Promise<ComposerDraft> {
		if (!isJsonObject(value) || typeof value["id"] !== "string") throw new Error("Choose a message to restore.");
		const id = desktopSessionId(value["sessionId"]);
		const directory = sessionPath(this.root, id);
		const key = value["id"];
		const claimKey = `${id}\0${key}`;
		if (this.restoringFollowUps.has(claimKey)) {
			throw new Error("Another window is already restoring that message.");
		}
		this.restoringFollowUps.add(claimKey);
		try {
			const winId = this.currentWindowId();
			const slot = draftSlotForWindow(winId);
			const turn = this.activeTurns.get(id);
			const queued = turn?.queued.find((item) => item.id === key);
			const existingDraftItem = this.drafts.get(id)?.find((item) => item.id === key);
			const candidate = queued ?? existingDraftItem;
			if (!candidate) throw new Error("That draft is unavailable.");

			const old = readDraft(directory, this.home, slot);
			const knownPaths = candidate.content
				? undefined
				: readSentFileAttachmentsForFollowUp(directory, candidate.id, this.home);
			const fallback = candidate.content ? null : splitMessageFiles(candidate.text, knownPaths);
			const body = candidate.content ?? {
				...emptyContent,
				text: fallback!.text,
				...(fallback!.files.length > 0 ? { files: fallback!.files } : {}),
			};
			const combinedImages = [...body.images, ...old.images];
			if (combinedImages.length > maxImages) {
				throw new Error(`Restoring would exceed the ${maxImages}-image draft limit. Send or clear your current draft first.`);
			}
			const combinedComments = [...body.comments, ...old.comments];
			if (combinedComments.length > 64) {
				throw new Error("Restoring would exceed the 64-comment draft limit. Send or clear your current draft first.");
			}
			if (countUniqueFileAttachments(body.files ?? [], old.files ?? []) > MAX_FILE_ATTACHMENTS) {
				throw new Error(`Restoring would exceed the ${MAX_FILE_ATTACHMENTS}-file draft limit. Send or clear your current draft first.`);
			}
			const files = mergeFileAttachments(body.files ?? [], old.files ?? []);
			const merged: ComposerContent = {
				text: [body.text, old.text].filter(Boolean).join("\n\n"),
				images: combinedImages,
				comments: combinedComments,
				...(files.length > 0 ? { files } : {}),
			};

			if (turn && queued) {
				if (queued.state !== "next" && !turn.session.agent.unqueueMessage(queued.text, queued.id)) {
					throw new Error("This message is already being delivered.");
				}
				turn.queued.splice(turn.queued.indexOf(queued), 1);
				turn.queuedOffsets.delete(queued.id);
				this.drafts.set(id, [...(this.drafts.get(id) ?? []), { ...queued, state: "draft" }]);
				this.saveState();
				this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
			}
			const saved = await saveDraft(directory, value["version"], merged, this.home, slot);
			if (saved.kind === "conflict") throw new Error("Another window saved this draft. Refresh the session before restoring the message.");
			if (slot !== undefined) this.windows.recordDraftSession(winId, id);
			this.drafts.set(id, (this.drafts.get(id) ?? []).filter((item) => item.id !== key));
			this.saveState();
			this.send({ revision: ++this.revision, sessionId: id, change: { kind: "follow-ups", items: this.followUps(id) } });
			return { ...merged, version: saved.version };
		} finally {
			this.restoringFollowUps.delete(claimKey);
		}
	}

	private startAndAwaitAdmission(id: SessionId, session: FreehandSession, request: TurnRequest): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const admission: TurnAdmission = {
				admitted: false,
				settled: false,
				resolve: () => {
					if (admission.settled) return;
					admission.settled = true;
					resolve();
				},
				reject: (error: unknown) => {
					if (admission.settled) return;
					admission.settled = true;
					reject(error);
				},
			};
			try {
				this.start(id, session, request, [], undefined, admission);
			} catch (error) {
				admission.reject(error);
			}
		});
	}

	private start(
		id: SessionId,
		session: FreehandSession,
		request: TurnRequest,
		queued: FollowUp[] = [],
		startingFollowUp?: FollowUp,
		admission?: TurnAdmission,
	): void {
		projectPath(session.workdir);
		requireBash(this.home, session.sandboxMode);
		requireCredentials(readSessionConfig(session.sessionDir), this.home);
		this.suggestions.invalidate(id, session.sessionDir, true);
		this.sessionErrors.delete(id);
		const startingOffset = journalByteSize(session.sessionDir);
		const trackedStarting: FollowUp | undefined = startingFollowUp
			? { ...startingFollowUp, state: "queued", origin: startingFollowUp.origin ?? "next-turn" }
			: request.kind === "submit" && !admission
				? { id: randomUUID(), text: request.text, content: request.content, state: "queued", origin: "submit" }
				: undefined;
		const turn: LiveTurn = {
			id,
			session,
			entries: sessionHistory(session),
			phase: "Starting turn",
			queued,
			queuedOffsets: new Map(),
			startingFollowUp: trackedStarting,
			startingOffset,
			attemptIndices: [],
			deltaIndex: null,
			toolIndex: null,
			activeTool: null,
			stopping: false,
			accepting: true,
			result: "pending",
			...(admission ? { admission } : {}),
		};
		this.activeTurns.set(id, turn);
		if (!admission) {
			try {
				this.saveState();
			} catch {
				// Turn can still start even if state persistence temporarily fails.
			}
		}
		void this.run(turn, request).then((error) => this.settle(turn, error, request));
	}

	private requireSelected(value: unknown): SessionId {
		const id = desktopSessionId(value);
		if (id !== this.selected) throw new Error("The selected session changed. Select it again to continue.");
		return id;
	}

	private followUps(id: SessionId): FollowUp[] {
		const live = this.activeTurns.get(id);
		return [...(live ? live.queued : []), ...(this.drafts.get(id) ?? [])];
	}

	public stop(sessionId?: unknown): void {
		const target = sessionId === undefined ? this.selected : desktopSessionId(sessionId);
		if (!target) return;
		const turn = this.activeTurns.get(target);
		if (!turn || turn.stopping) return;
		turn.stopping = true;
		this.publish(turn, { kind: "phase", text: "Stopping turn" });
		turn.session.cancel();
	}

	public stopAll(): void {
		this.copilotAuthController.dispose();
		this.suggestions.cancelAll();
		this.titleAbort.abort();
		this.titleAbort = new AbortController();
		if (this.activeTurns.size === 0) return;
		this.stoppingAll = true;
		for (const turn of [...this.activeTurns.values()]) {
			if (turn.stopping) continue;
			turn.stopping = true;
			this.publish(turn, { kind: "phase", text: "Stopping turn" });
			turn.session.cancel();
		}
	}

	public isRunning(sessionId?: SessionId): boolean {
		return sessionId !== undefined ? this.activeTurns.has(sessionId) : this.activeTurns.size > 0;
	}

	public runningCount(): number {
		return this.activeTurns.size;
	}

	public get busy(): boolean {
		return this.editing || this.savingRule || this.stoppingAll;
	}

	private isSessionBusy(id: SessionId): boolean {
		return this.busy || this.activeTurns.has(id);
	}

	private requireEditable(): void {
		if (this.stoppingAll) throw new Error("Wait for all running turns to stop.");
		if (this.editing) throw new Error("Wait for the current session change to finish.");
		if (this.savingRule) throw new Error("Wait for the current rule save to finish.");
	}

	private requireSessionIdle(id: SessionId): void {
		if (this.activeTurns.has(id)) throw new Error("Stop the current turn or wait for it to finish.");
	}

	private open(id: SessionId): FreehandSession {
		const directory = sessionPath(this.root, id);
		const info = sessionInfo(directory);
		if (!info) throw new Error("This session could not be read.");
		const root = resolveSessionRoot(directory, this.home);
		if (!root) throw new Error("This session has no valid working folder.");
		readSessionConfig(directory);
		return FreehandSession.open({
			sessionDir: directory, cwd: root.cwd, surface: "graphical", homeDir: this.home, notifySessionStart: false,
			...(this.installation && sessionSandboxMode(directory, this.home) !== "docker"
				? { mcpCliCommand: installedMcpCommand(this.installation) } : {}),
		});
	}

	private async edit<T>(change: () => Promise<T>): Promise<T> {
		this.requireEditable();
		this.editing = true;
		try {
			return await change();
		} finally {
			this.editing = false;
		}
	}

	private async withRuleSave<T>(action: () => Promise<T>): Promise<T> {
		this.requireEditable();
		this.savingRule = true;
		try {
			return await action();
		} finally {
			this.savingRule = false;
		}
	}

	private workbenchState(): WorkbenchStateSnapshot {
		return {
			home: this.home,
			root: this.root,
			project: this.project,
			registeredProjects: [...this.projects],
			selected: this.selected,
			selection: this.selection,
		};
	}

	private sessionRoot(id: SessionId): AuthoritativeSessionRoot | null {
		try {
			return resolveSessionRoot(sessionPath(this.root, id), this.home);
		} catch {
			return null;
		}
	}

	private async editSession(id: SessionId, change: (session: FreehandSession, edit: SessionEdit) => void | Promise<void>): Promise<void> {
		const session = this.open(id);
		await session.editSession((edit) => change(session, edit));
	}

	private scopedTabIds(): SessionId[] {
		const scope = new ProjectFolderScope(this.projects, this.home);
		return this.tabOrder.filter(id => scope.ownerOf(this.sessionRoot(id)) === this.project);
	}

	private restoreSelection(nav: WindowNavigation, owner: (id: SessionId) => string | null | undefined): void {
		if (nav.selected && owner(nav.selected) === nav.project) return;
		const selected = nav.recentTabs.find(id => owner(id) === nav.project)
			?? nav.tabOrder.find(id => owner(id) === nav.project) ?? null;
		if (selected !== nav.selected) {
			nav.selected = selected;
			nav.selection++;
		}
	}

	private commitNavigation(next: NavigationSnapshot, trashed?: SessionId): void {
		const current = this.windowNav();
		const previousProjects = this.projects;
		const scope = new ProjectFolderScope(next.projects, this.home);
		const owners = new Map<SessionId, string | null | undefined>();
		const owner = (id: SessionId) => {
			if (!owners.has(id)) owners.set(id, scope.ownerOf(this.sessionRoot(id)));
			return owners.get(id);
		};
		const before = [...this.windows.navigations()].map(nav => ({
			nav, project: nav.project, selected: nav.selected, selection: nav.selection,
			tabOrder: nav.tabOrder, recentTabs: nav.recentTabs,
		}));
		this.projects = [...next.projects];
		current.project = next.project;
		current.tabOrder = [...next.tabs];
		current.selected = next.selected;
		try {
			for (const previous of before) {
				const { nav } = previous;
				if (nav.project !== null && !this.projects.includes(nav.project)) nav.project = null;
				if (trashed) nav.tabOrder = nav.tabOrder.filter(id => id !== trashed);
				const open = new Set(nav.tabOrder);
				nav.recentTabs = nav.recentTabs.filter(id => open.has(id));
				if (nav.selected && !open.has(nav.selected)) nav.selected = null;
				this.restoreSelection(nav, owner);
				if (nav.selected && (nav === current || previous.selected !== nav.selected)) {
					nav.recentTabs = [nav.selected, ...nav.recentTabs.filter(id => id !== nav.selected)];
				}
				nav.selection = previous.selection + Number(nav.project !== previous.project || nav.selected !== previous.selected);
			}
			this.saveState();
			this.revision++;
		} catch (error) {
			this.projects = previousProjects;
			for (const { nav, ...snapshot } of before) Object.assign(nav, snapshot);
			throw error;
		}
	}

	private saveState(): void {
		const extraDrafts: ExtraPersistedDraft[] = [];
		for (const turn of this.activeTurns.values()) {
			if (turn.startingFollowUp) {
				extraDrafts.push({
					sessionId: turn.id,
					item: turn.startingFollowUp,
					ownerPid: process.pid,
					journalBytes: turn.startingOffset,
				});
			}
			for (const item of turn.queued) {
				extraDrafts.push({
					sessionId: turn.id,
					item,
					ownerPid: process.pid,
					journalBytes: turn.queuedOffsets.get(item.id) ?? turn.startingOffset,
				});
			}
		}
		const primary = this.windows.primaryNavigation();
		this.navigationBase = saveNavigationState({
			stateFile: this.stateFile,
			project: primary.project,
			projects: this.projects,
			selected: primary.selected,
			tabs: primary.tabs,
			recentTabs: primary.recentTabs ?? [],
			windows: this.windows.persistedWindows(),
			drafts: this.drafts,
			extraDrafts,
			base: this.navigationBase,
		});
	}

	private readonly navigationSessions = new NavigationSessionCache();

	private scanSessions(): ScannedSession[] {
		return this.navigationSessions.scan(this.root);
	}

	private navigationView() {
		const scope = new ProjectFolderScope(this.projects, this.home);
		const rows = this.scanSessions();
		const owners = new Map<string, string | null>();
		const byId = new Map<string, RecentSession>();
		const buckets = new Map<string | null, RecentSession[]>([...scope.paths, null].map(path => [path, []]));
		for (const { summary, resolved } of rows) {
			const owner = scope.ownerOf(resolved);
			if (owner === undefined) continue;
			const row = owner === summary.project ? summary : { ...summary, project: owner };
			owners.set(row.id, owner);
			byId.set(row.id, row);
			if (!row.archived) buckets.get(owner)?.push(row);
		}
		for (const rows of buckets.values()) {
			rows.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updated - a.updated);
		}
		const groups: ProjectGroup[] = scope.paths.map(path => ({ path, sessions: buckets.get(path) ?? [] }));
		return { owners, byId, groups, buckets };
	}

	private async run(turn: LiveTurn, request: TurnRequest): Promise<string | null> {
		const { session } = turn;
		let failure: string | null = null;
		try {
			const preparedImages =
				request.kind === "retry"
					? []
					: await prepareAttachedImagesAsync(session.sessionDir, request.content.images, this.home, {
							maxBytes: session.agent.cfg.image_max_bytes,
							nativeImage: this.nativeImage,
						});
			if (turn.stopping) {
				turn.accepting = false;
				return null;
			}
			const effectiveContent =
				request.kind === "submit" && preparedImages.length > 0
					? { ...request.content, images: preparedImages.map((item) => item.ref) }
					: request.kind === "submit"
						? request.content
						: null;
			const submitFollowUpId = randomUUID();
			let acceptedUserEntry: Extract<Entry, { kind: "user" }> | null = null;
			let userJournalCursor = turn.startingOffset;
			let boundInitialSubmitOffset = false;
			const recordPendingSubmittedAttachments = () => {
				if (acceptedUserEntry?.filePaths?.length) {
					recordSentFileAttachments(
						session.sessionDir,
						acceptedUserEntry.text,
						acceptedUserEntry.filePaths,
						this.home,
						{
							followUpId: turn.startingFollowUp?.id ?? submitFollowUpId,
							pending: true,
						},
					);
				}
			};
			const bindSubmittedFileAttachmentsInJournal = () => {
				if (boundInitialSubmitOffset || request.kind !== "submit") return;
				const expectedText = acceptedUserEntry?.text ?? request.text;
				const loc = findUserJournalOccurrenceAtOrAfter(session.sessionDir, userJournalCursor, expectedText);
				if (!loc) return;
				boundInitialSubmitOffset = true;
				userJournalCursor = loc.offset + 1;
				if (acceptedUserEntry?.filePaths?.length) {
					recordSentFileAttachments(
						session.sessionDir,
						acceptedUserEntry.text,
						acceptedUserEntry.filePaths,
						this.home,
						{
							followUpId: turn.startingFollowUp?.id ?? submitFollowUpId,
							journalOffset: loc.offset,
							...(loc.ordinal !== undefined ? { userOrdinal: loc.ordinal } : {}),
						},
					);
				}
			};
			const publishAcceptedStart = () => {
				if (effectiveContent) {
					acceptedUserEntry = userEntryForContent(effectiveContent);
					recordPendingSubmittedAttachments();
					this.publish(turn, { kind: "entry", entry: acceptedUserEntry });
				}
				this.publish(turn, { kind: "phase", text: request.kind === "retry" ? "Retrying reply" : "Starting turn" });
				this.publish(turn, { kind: "follow-ups", items: this.followUps(turn.id) });
			};
			if (!turn.admission) {
				publishAcceptedStart();
			}
			const onAccepted = turn.admission
				? () => {
					if (turn.admission && !turn.admission.admitted) {
						turn.admission.admitted = true;
						if (request.kind === "submit" && effectiveContent && !turn.startingFollowUp) {
							turn.startingFollowUp = { id: submitFollowUpId, text: request.text, content: effectiveContent, state: "queued", origin: "submit" };
							try { this.saveState(); } catch {}
						}
						publishAcceptedStart();
						turn.admission.resolve();
					}
				}
				: undefined;
			turn.streamStarted = true;
			const events = request.kind === "retry"
				? session.retryReplyStream(request.failureId)
				: session.submitStream(
					request.text,
					preparedImages.map((item) => item.part),
					onAccepted ? { onAccepted } : undefined,
				);
			try {
				for await (const event of events) {
					if (event.type === "model_call") {
						bindSubmittedFileAttachmentsInJournal();
					}
					if (event.type === "model_call" && turn.startingFollowUp && turn.startingFollowUp.state !== "started") {
						turn.startingFollowUp = { ...turn.startingFollowUp, state: "started" };
						this.saveState();
					}
					if (event.type === "model_call" && !this.activated.has(turn.id)) {
						this.activated.add(turn.id);
						session.notifySessionStart();
					}
					if (event.type === "retry" || event.type === "transport_fallback") {
						this.publish(turn, { kind: "reset-delta" });
					}
					if (event.type === "delivered") {
						bindSubmittedFileAttachmentsInJournal();
						const index = turn.queued.findIndex((item) => item.state === "queued" && item.id === event.id);
						const [delivered] = index !== -1 ? turn.queued.splice(index, 1) : [];
						if (delivered) turn.queuedOffsets.delete(delivered.id);
						this.saveState();
						this.publish(turn, { kind: "follow-ups", items: this.followUps(turn.id) });
						const deliveredEntry = delivered?.content ? userEntryForContent(delivered.content) : { kind: "user" as const, text: event.text };
						const deliveredLoc = findUserJournalOccurrenceAtOrAfter(
							session.sessionDir,
							userJournalCursor,
							deliveredEntry.text,
						);
						if (deliveredLoc) {
							userJournalCursor = deliveredLoc.offset + 1;
						}
						if (deliveredEntry.filePaths?.length) {
							const followId = delivered?.id ?? event.id;
							recordSentFileAttachments(
								session.sessionDir,
								deliveredEntry.text,
								deliveredEntry.filePaths,
								this.home,
								deliveredLoc
									? {
											...(followId !== undefined ? { followUpId: followId } : {}),
											journalOffset: deliveredLoc.offset,
											...(deliveredLoc.ordinal !== undefined ? { userOrdinal: deliveredLoc.ordinal } : {}),
										}
									: {
											...(followId !== undefined ? { followUpId: followId } : {}),
											afterJournalOffset: userJournalCursor,
										},
							);
						}
						this.publish(turn, {
							kind: "entry",
							entry: deliveredEntry,
						});
						this.publish(turn, { kind: "entry", entry: { kind: "note", text: event.steered ? "Delivered to the active response" : "Delivered at the next model request" } });
					}
					if (event.type === "turn_result") {
						turn.accepting = false;
						turn.result = event.result.status === "error" ? "failure" : "finished";
						if (event.result.status !== "replied" && event.result.status !== "done" &&
							event.result.summary !== "interrupted by the user") failure = event.result.summary || event.result.status;
					}
					const update = displayEvent(event, turn);
					if (update) this.publish(turn, update);
					if (event.type === "tool_start" || event.type === "model_call" || event.type === "turn_result") {
						this.publish(turn, { kind: "meter", meter: meterFor(session, this.home) });
					}
				}
			} finally {
				bindSubmittedFileAttachmentsInJournal();
			}
		} catch (error) {
			if (turn.admission && !turn.admission.admitted) {
				turn.preAdmissionError = error;
			}
			failure = errorMessage(error);
		}
		if (turn.admission && !turn.admission.admitted && turn.preAdmissionError === undefined) {
			turn.preAdmissionError = new Error(failure ?? "The retried message was not accepted.");
		}
		return failure;
	}

	private publish(turn: LiveTurn, change: LiveUpdate): void {
		applyUpdate(turn, change);
		this.send({ revision: ++this.revision, sessionId: turn.id, change });
	}

	private settle(turn: LiveTurn, error: string | null, request: TurnRequest): void {
		if (turn.admission && !turn.admission.admitted) {
			this.activeTurns.delete(turn.id);
			if (this.activeTurns.size === 0) this.stoppingAll = false;
			try {
				this.saveState();
			} catch {
				// Preserve the original pre-admission error for the caller.
			}
			turn.admission.reject(turn.preAdmissionError ?? new Error(error ?? "The retried message was not accepted."));
			return;
		}
		const snapshotFailure = turn.session.snapshots.disabledReason;
		if (snapshotFailure) this.snapshotFailures.set(turn.id, snapshotFailure);
		else this.snapshotFailures.delete(turn.id);
		const unsent = turn.session.agent.takePending();
		const settleReason = error ? "paused" : turn.stopping ? "stopped" : undefined;
		const drafts: FollowUp[] = unsent.map(({ id, text }) => ({
			...turn.queued.find((item) => item.state === "queued" && item.id === id),
			id: id ?? randomUUID(),
			text,
			state: "draft",
			...(settleReason ? { reason: settleReason } : {}),
		}));
		const following = turn.queued.filter((item) => item.state === "next");
		const next = !error && !turn.stopping ? following.shift() : undefined;
		if (!next) {
			drafts.push(...following.map((item): FollowUp => ({
				...item,
				state: "draft",
				...(settleReason ? { reason: settleReason } : {}),
			})));
		}
		this.activeTurns.delete(turn.id);
		if (turn.stopping && turn.toolIndex !== null) {
			const active = turn.entries[turn.toolIndex];
			if (active?.kind === "tool" && (active.state === "running" || active.status === "Running")) {
				this.publish(turn, { kind: "tool-result", entry: { ...active, status: "Stopped", state: "stopped" } });
			}
		}
		if (this.activeTurns.size === 0) this.stoppingAll = false;
		if (error) {
			this.sessionErrors.set(turn.id, error);
			if (turn.result === "pending" && request.kind === "submit") {
				drafts.unshift({ id: randomUUID(), text: request.text, content: request.content, state: "draft" });
			}
		} else if (turn.stopping && !turn.streamStarted && turn.result === "pending" && request.kind === "submit") {
			drafts.unshift({ id: randomUUID(), text: request.text, content: request.content, state: "draft", reason: "stopped" });
		}
		if (drafts.length) this.drafts.set(turn.id, [...(this.drafts.get(turn.id) ?? []), ...drafts]);
		if (next && !this.stoppingAll) {
			const body = next.content ?? { ...emptyContent, text: next.text };
			try {
				this.start(turn.id, turn.session, submitRequest(body), following, next);
				return;
			} catch (failure) {
				error = errorMessage(failure);
				this.sessionErrors.set(turn.id, error);
				this.drafts.set(turn.id, [...(this.drafts.get(turn.id) ?? []), ...[next, ...following].map((item): FollowUp => ({ ...item, state: "draft" }))]);
			}
		} else if (next && this.stoppingAll) {
			this.drafts.set(turn.id, [...(this.drafts.get(turn.id) ?? []), ...[next, ...following].map((item): FollowUp => ({ ...item, state: "draft" }))]);
		}
		try {
			this.saveState();
		} catch (failure) {
			error = [error, `Could not save unsent drafts: ${errorMessage(failure)}`].filter(Boolean).join("\n");
			this.sessionErrors.set(turn.id, error);
		}
		if (!error && !turn.stopping && turn.result === "finished") {
			writeSuggestionTurn(turn.session.sessionDir, randomUUID().replaceAll("-", "").slice(0, 12), "replied");
			if (!this.autoTitledSessions.has(turn.id) && autoTitlesEnabled(this.home)) {
				this.autoTitledSessions.add(turn.id);
				const sessionDir = turn.session.sessionDir;
				const sessionId = turn.id;
				void autoTitleSession(sessionDir, {
					homeDir: this.home,
					signal: this.titleAbort.signal,
				})
					.then((title) => {
						if (!title) return;
						let refreshed: Workspace | null = null;
						try {
							refreshed = this.view();
						} catch {
							return;
						}
						this.send({
							revision: ++this.revision,
							sessionId,
							change: { kind: "title", title, view: refreshed },
						});
					})
					.catch(() => {});
			}
		} else {
			writeSuggestionTurn(turn.session.sessionDir, null);
		}
		const revision = ++this.revision;
		let view: Workspace | null = null;
		try {
			view = this.view();
		} catch (failure) {
			error = error ? `${error}\n${errorMessage(failure)}` : errorMessage(failure);
		}
		this.send({ revision, sessionId: turn.id, change: { kind: "settled", view, error, stopped: turn.stopping } });
	}
}

function applyUpdate(turn: LiveTurn, change: LiveUpdate): void {
	switch (change.kind) {
		case "phase":
			if (change.text === "Waiting for model") {
				turn.deltaIndex = null;
				turn.attemptIndices.length = 0;
			}
			if (!turn.stopping || change.text === "Stopping turn") turn.phase = change.text;
			break;
		case "entry":
			turn.deltaIndex = null;
			if (change.entry.kind === "tool") {
				turn.toolIndex = turn.entries.length;
				if (!turn.stopping) turn.phase = change.entry.description || "Running Bash";
			}
			turn.entries.push(change.entry);
			break;
		case "tool-result":
			if (turn.toolIndex !== null) turn.entries[turn.toolIndex] = change.entry;
			else turn.entries.push(change.entry);
			turn.toolIndex = null;
			break;
		case "delta": {
			if (change.role === "reasoning") break;
			if (!turn.stopping) turn.phase = "Writing reply";
			const index = turn.deltaIndex;
			const entry = index === null ? undefined : turn.entries[index];
			if (index !== null && entry?.kind === change.role) {
				turn.entries[index] = { kind: change.role, text: entry.text + change.text };
			} else {
				turn.deltaIndex = turn.entries.length;
				turn.attemptIndices.push(turn.deltaIndex);
				turn.entries.push({ kind: change.role, text: change.text });
			}
			break;
		}
		case "reset-delta":
			for (const index of turn.attemptIndices.splice(0).reverse()) turn.entries.splice(index, 1);
			turn.deltaIndex = null;
			break;
		case "meter":
		case "follow-ups":
			break;
	}
}

function parseSessionImageRef(value: unknown): SessionImageRef {
	if (!isJsonObject(value)) throw new Error("Invalid session image reference.");
	const kind = value["kind"];
	const rawName = value["name"];
	const name = typeof rawName === "string" && rawName.length <= 255 ? rawName : "";
	if (kind === "draft") {
		const hash = value["hash"];
		if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
			throw new Error("Invalid draft image reference.");
		}
		return { kind: "draft", hash, name: name || "image" };
	}
	if (kind === "stored") {
		const file = value["file"];
		if (typeof file !== "string" || !/^[0-9a-zA-Z._-]{1,120}$/.test(file) || file.includes("..")) {
			throw new Error("Invalid stored image reference.");
		}
		return { kind: "stored", file, name: name || file };
	}
	if (kind === "transcript") {
		const itemIndex = value["itemIndex"];
		const imageIndex = value["imageIndex"];
		if (
			typeof itemIndex !== "number" ||
			!Number.isSafeInteger(itemIndex) ||
			itemIndex < 0 ||
			itemIndex >= 100_000 ||
			typeof imageIndex !== "number" ||
			!Number.isSafeInteger(imageIndex) ||
			imageIndex < 0 ||
			imageIndex >= 1_000
		) {
			throw new Error("Invalid transcript image reference.");
		}
		return { kind: "transcript", itemIndex, imageIndex, name: name || `image-${imageIndex + 1}` };
	}
	throw new Error("Invalid session image reference.");
}

function userEntryForContent(body: ComposerContent): Extract<Entry, { kind: "user" }> {
	const filePaths = (body.files ?? [])
		.filter((file): file is Extract<typeof file, { kind: "path" }> => file.kind === "path")
		.map((file) => file.path);
	if (body.images.length > 0) {
		return {
			kind: "user",
			text: messageFor(body) || "(see the image)",
			images: body.images.map(({ hash, name }) => ({ kind: "draft" as const, hash, name })),
			...(filePaths.length > 0 ? { filePaths } : {}),
		};
	}
	return {
		kind: "user",
		text: messageFor(body),
		...(filePaths.length > 0 ? { filePaths } : {}),
	};
}

function submitRequest(body: ComposerContent): Extract<TurnRequest, { kind: "submit" }> {
	const raw = messageFor(body);
	if ((!raw.trim() && !body.images.length && !(body.files?.length)) || raw.length > 1_000_000) {
		throw new Error("Enter a message or attach a file or image.");
	}
	// Upstream control.py:519 & web/app.js:3905: image-only message sends "(see the image)".
	const text = !raw.trim() && body.images.length > 0 ? "(see the image)" : raw;
	return { kind: "submit", text, content: body };
}

function messageText(value: unknown): string {
	if (typeof value !== "string" || value.length > 1_000_000 || !value.trim()) {
		throw new Error("Enter a message of up to 1,000,000 characters.");
	}
	return value.trim();
}

function sessionHistory(session: FreehandSession, home?: string) {
	return readHistory({
		directory: session.sessionDir,
		items: session.agent.items,
		provider: session.agent.cfg.provider,
		...(home ? { homeDir: home } : {}),
	});
}

export function errorMessage(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 4_000);
}

function meterFor(session: FreehandSession, home: string): Meter {
	const { sessionDir, ...meter } = session.statusSnapshot();
	let raw: JsonObject;
	try {
		raw = readSessionConfig(sessionDir);
	} catch {
		raw = { provider: meter.provider, model: meter.model };
	}
	const connectionIdentity = resolveSessionConnectionScope(raw, home);
	const connectionName = resolveSessionConnectionName(raw, home);
	const offeredEfforts = modelEfforts(raw, meter.model, home);
	const imageMaxBytes = resolveImageMaxBytes(raw, meter.model);
	return {
		...meter,
		reasoningEffort: fitEffort(meter.reasoningEffort, offeredEfforts),
		efforts: offeredEfforts,
		costKnown: meter.costKnown === true && typeof meter.costUsd === "number" && Number.isFinite(meter.costUsd) && meter.costUsd >= 0,
		connectionId: connectionIdentity.connectionId,
		connectionName,
		connectionScope: connectionIdentity.connectionScope,
		imageMaxBytes,
		gateway: Boolean(gatewaySetting(raw)),
	};
}

function displayEvent(event: SessionEvent, turn: LiveTurn): LiveUpdate | null {
	switch (event.type) {
		case "text_delta":
			return { kind: "delta", role: "assistant", text: event.delta };
		case "reasoning_delta":
			// Official FreeHand web/app.js keeps reasoning in session data, not in the conversation UI.
			return null;
		case "model_call":
			return { kind: "phase", text: "Waiting for model" };
		case "tool_start": {
			const command = typeof event.args["command"] === "string" ? event.args["command"] : event.name;
			const description = normalizeToolDescription(event.args["description"]);
			const outputFile = validOutputFileName(turn.session.sessionDir, event.outputPath);
			turn.activeTool = {
				command,
				...(description ? { description } : {}),
				...(outputFile ? { outputFile } : {}),
			};
			return {
				kind: "entry",
				entry: {
					kind: "tool",
					command,
					...(description ? { description } : {}),
					output: "",
					status: "Running",
					state: "running",
					...(outputFile ? { outputFile } : {}),
				},
			};
		}
		case "tool_end": {
			const command = typeof event.args["command"] === "string" ? event.args["command"] : (turn.activeTool?.command ?? event.name);
			const description = normalizeToolDescription(event.args["description"]) || turn.activeTool?.description || "";
			const outputFile = turn.activeTool?.outputFile;
			turn.activeTool = null;
			return {
				kind: "tool-result",
				entry: liveToolResultEntry({
					sessionDir: turn.session.sessionDir,
					command,
					description,
					outputFile,
					result: event.result,
				}),
			};
		}
		case "context_edit":
			return { kind: "entry", entry: { kind: "note", text: `Context edited · ${event.before} → ${event.after} items` } };
		case "retry":
			return { kind: "phase", text: `Retrying in ${Number(event.waitS.toFixed(1))}s · ${event.reason}` };
		case "transport_fallback":
			return { kind: "phase", text: "Reconnecting to model" };
		case "turn_result":
			return { kind: "phase", text: "Saving session" };
		default:
			return null;
	}
}

function liveToolResultEntry(options: {
	readonly sessionDir: string;
	readonly command: string;
	readonly description: string;
	readonly outputFile: string | undefined;
	readonly result: string;
}): Extract<Entry, { kind: "tool" }> {
	const { sessionDir, command, description, outputFile, result } = options;
	let state: ToolState = "ok";
	let status = "Finished";
	const exitMatch = /\[exit (-?\d+), ([\d.]+)s\]\s*$/.exec(result);
	const timeoutMatch = /\[killed after \d+s timeout\]\s*$/.exec(result);
	if (timeoutMatch) {
		state = "timed_out";
		status = "Timed out";
	} else if (exitMatch) {
		const code = exitMatch[1] ?? "0";
		const duration = exitMatch[2] ?? "0.0";
		state = code === "0" ? "ok" : "failed";
		status = `Exit ${code} · ${duration}s`;
	} else if (/^bash: (?:the tool call failed|arguments are not valid JSON|timeout_s must be|blocked by hook|command failed)/.test(result)) {
		state = "failed";
		status = "Failed";
	}

	const preview = outputFile
		? readToolOutputPreview(sessionDir, join(sessionDir, "log", "outputs", outputFile), command)
		: { text: "", truncated: false, found: false };

	if (preview.found) {
		return {
			kind: "tool",
			command,
			...(description ? { description } : {}),
			output: preview.text,
			status,
			state,
			...(preview.outputFile ? { outputFile: preview.outputFile } : {}),
			...(preview.truncated ? { truncated: true } : {}),
		};
	}

	const cleaned = result
		.replace(/\n?\[(?:exit -?\d+, [\d.]+s|killed after \d+s timeout)\]\s*$/, "")
		.trimEnd();
	const clipped = cleaned.length > TOOL_OUTPUT_PREVIEW_LIMIT;
	const truncated = clipped || /chars truncated; full output:/.test(result);
	return {
		kind: "tool",
		command,
		...(description ? { description } : {}),
		output: clipped ? `${cleaned.slice(0, TOOL_OUTPUT_PREVIEW_LIMIT)}\n… Output shortened` : cleaned,
		status,
		state,
		...(truncated ? { truncated: true } : {}),
	};
}
