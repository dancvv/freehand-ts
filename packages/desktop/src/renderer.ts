import {
	CLIENT_COMMAND_CATALOG,
	CORE_SLASH_COMMANDS,
	nextToolMode,
	parseSlashInput,
	parseToolMode,
	TOOL_LABELS,
} from "@freehandts/host/client-ux";
import { bindImageThumbnail, createImageLoader } from "./message-image-loader.js";
import type { ExternalEditorId } from "@freehandts/host";
import { AttentionStore } from "./attention.js";
import { activeUiLanguage, applyUiLanguage, localizePhrase, parseUiLanguage, t, type UiLanguage } from "./i18n.js";
import { renderSidebarPlanLimits, SidebarPlanLimitsController } from "./plan-limits-ui.js";
import { bindWorkbench } from "./workbench-renderer.js";
import type { TerminalCapability } from "./workbench-protocol.js";
import { bindHistoryActions, refreshHistoryActionCopy } from "./history-actions-renderer.js";
import { ContextDrawer } from "./context-drawer.js";
import { ConversationFind } from "./conversation-find.js";
import { ExternalPanel } from "./external-panel.js";
import { ComposerEditor, type ComposerImagePreviewRequest, type DraftPreviewRequest } from "./composer-editor.js";
import { fileExtensionLabel, splitMessageFiles, type ComposerFileAttachment } from "./composer-files-format.js";
import type { ComposerContent } from "./composer-types.js";
import { ComposerFilesPopup } from "./composer-files-popup.js";
import type { ComposerSlashCommand } from "./composer-files-protocol.js";
import {
	applyComposerShiftEnterList,
	composerHints,
	loadKeymapScheme,
	resolveGlobalShortcut,
	resolvePromptEnter,
	saveKeymapScheme,
	type KeymapScheme,
} from "./composer-keymap.js";
import {
	extractMessageSelection,
	fingerprintSourceText,
	formatQuoteBlock,
	insertQuoteIntoDraft,
	leadingQuotePrefix,
	LocalQuoteStore,
	normalizeExcerpt,
	orderQuotesByDraft,
	removeQuoteFromDraft,
	resolveQuotedEntry,
	type DraftQuoteOrigin,
	type QuotedEntryCandidate,
} from "./quote-draft.js";
import { pathBasename, ProjectRail } from "./project-rail.js";
import { ProjectWorkbench, type ProjectWorkbenchState } from "./project-workbench.js";
import { GitWorkbenchPanel } from "./git-workbench-panel.js";
import { SessionLibraryPanel } from "./session-library-panel.js";
import type {
	AppUpdateCheckResult,
	DesktopBridge,
	DesktopUpdate,
	Entry,
	FollowUp,
	Meter,
	ProjectGroup,
	ProjectWorkbenchTarget,
	RecentSession,
	Reply,
	SessionImageRef,
	SettingsChange,
	SseResyncEvent,
	ToolVisibilityMode,
	Workspace,
} from "./protocol.js";
import {
	assistantContent,
	hasTextSelection,
	messageSource,
	openImageLightbox,
	renderMessageTimeline,
	renderSafeMarkdown,
	type MessageActions,
} from "./message-content.js";
import { PreviewPanel } from "./preview-panel.js";
import { parseUserShellInput } from "./user-shell-protocol.js";
import { UserShellFeed } from "./user-shell-renderer.js";
import { WebPreviewPanel } from "./web-preview-panel.js";
import { reorderTabIds, routeDesktopUpdate, SessionUiStore } from "./session-state.js";
import { ModelPicker } from "./model-picker.js";
import { SettingsPanel } from "./settings-panel.js";
import { SuggestionGhost } from "./suggestion-ghost.js";
import { TurnActivity } from "./turn-activity.js";
import { ToolTrace } from "./tool-trace.js";
import { TimelineCache, type TimelineSnapshotMeta } from "./timeline-cache.js";
import { bindAppearance, WorkbenchPanels } from "./workbench-panels.js";

declare global {
	interface Window {
		saveBeforeExternalNavigation?: () => Promise<void>;
		readonly freehand: DesktopBridge;
	}
}

const api = window.freehand;
const isMac = navigator.platform.startsWith("Mac");
const layout = {
	phase: element("phase", HTMLElement),
	runningTasks: element("running-tasks", HTMLButtonElement),
	runningTasksLabel: element("running-tasks-label", HTMLElement),
	pick: element("pick-project", HTMLButtonElement),
	trust: element("project-trust", HTMLButtonElement),
	clear: element("clear-project", HTMLButtonElement),
	newSession: element("new-session", HTMLButtonElement),
	newSessionTarget: element("new-session-target", HTMLElement),
	jumpPalette: element("jump-palette", HTMLButtonElement),
	jumpKbd: element("jump-kbd", HTMLElement),
	menuFindKbd: element("menu-find-kbd", HTMLElement),
	sidebarScopeLabel: element("sidebar-scope-label", HTMLElement),
	sidebarListHeading: element("sidebar-list-heading", HTMLElement),
	projectTools: element("project-tools", HTMLElement),
	sidebarFilterWrap: element("rail-filter-wrap", HTMLElement),
	sidebarFilterToggle: element("toggle-sidebar-filter", HTMLButtonElement),
	sidebarFilter: element("sidebar-filter", HTMLInputElement),
	railMore: element("rail-more", HTMLDetailsElement),
	railMoreSummary: element("rail-more-summary", HTMLElement),
	railMoreActions: element("rail-more-actions", HTMLElement),
	sidebarPlanLimits: element("sidebar-plan-limits", HTMLElement),
	refresh: element("refresh", HTMLButtonElement),
	project: element("project-name", HTMLElement),
	projectPath: element("project-path", HTMLElement),
	list: element("sessions", HTMLElement),
	tabbar: element("tabbar", HTMLElement),
	tabs: element("tabs", HTMLElement),
	title: element("conversation-title", HTMLElement),
	folder: element("conversation-folder", HTMLElement),
	notice: element("notice", HTMLElement),
	error: element("notice-text", HTMLElement),
	errorSettings: element("notice-settings", HTMLButtonElement),
	settings: element("open-settings", HTMLButtonElement),
	keymapSelect: element("keymap-scheme", HTMLSelectElement),
	toolVisibilitySelect: element("tool-visibility", HTMLSelectElement),
	languageSelect: element("ui-language", HTMLSelectElement),
	preferredEditorSelect: element("preferred-editor", HTMLSelectElement),
	activityStrip: element("activity-strip", HTMLElement),
	activityToggle: element("activity-toggle", HTMLButtonElement),
	activitySummary: element("activity-summary", HTMLElement),
	activityInbox: element("activity-inbox", HTMLElement),
	toggleSplitPane: element("toggle-split-pane", HTMLButtonElement),
	workbenchResizer: element("workbench-resizer", HTMLElement),
	empty: element("empty", HTMLElement),
	emptyTitle: element("empty-title", HTMLElement),
	viewFiles: element("view-files", HTMLButtonElement),
	viewInstructions: element("view-instructions", HTMLButtonElement),
	viewGit: element("view-git", HTMLButtonElement),
	viewReview: element("view-review", HTMLButtonElement),
	viewTerminal: element("view-terminal", HTMLButtonElement),
	viewWebPreview: element("view-web-preview", HTMLButtonElement),
	viewOpenEditor: element("view-open-editor", HTMLButtonElement),
	filesPanel: element("project-files-panel", HTMLElement),
	instructionsPanel: element("project-instructions-panel", HTMLElement),
	gitPanel: element("git-workbench-panel", HTMLElement),
	webPreviewPanel: element("web-preview-panel", HTMLElement),
	scroll: element("scroll", HTMLElement),
	timeline: element("timeline", HTMLElement),
	userShellFeed: element("user-shell-feed", HTMLElement),
	selectionQuoteBar: element("selection-quote-bar", HTMLElement),
	selectionQuoteBtn: element("selection-quote-btn", HTMLButtonElement),
	form: element("composer", HTMLFormElement),
	composerQuotes: element("composer-quotes", HTMLElement),
	composerChips: element("composer-chips", HTMLElement),
	composerPopup: element("composer-popup", HTMLElement),
	prompt: element("prompt", HTMLTextAreaElement),
	shortcuts: element("compose-shortcuts", HTMLElement),
	attachImage: element("attach-image", HTMLButtonElement),
	send: element("send", HTMLButtonElement),
	stop: element("stop", HTMLButtonElement),
	sidebar: element("sidebar", HTMLElement),
	toggleSidebar: element("toggle-sidebar", HTMLButtonElement),
	workbench: element("workbench", HTMLElement),
	scrim: element("panel-scrim", HTMLElement),
	inspector: element("inspector", HTMLElement),
	toggle: element("toggle-meter", HTMLButtonElement),
	meterEmpty: element("meter-empty", HTMLElement),
	meterData: element("meter-data", HTMLElement),
	context: element("context", HTMLElement),
	contextBar: element("context-bar", HTMLProgressElement),
	usage: element("usage", HTMLDListElement),
	runtime: element("runtime", HTMLElement),
	readings: element("runtime-readings", HTMLDListElement),
	handoff: element("handoff", HTMLElement),
	copy: element("copy-resume", HTMLButtonElement),
	model: element("compose-model", HTMLButtonElement),
	modelPickerPopover: element("model-picker-popover", HTMLElement),
	composeEnv: element("compose-env", HTMLButtonElement),
	composeMeter: element("compose-meter", HTMLElement),
	composeMeterSummary: element("compose-meter-summary", HTMLElement),
	quickContext: element("compose-context", HTMLElement),
	quickCost: element("compose-cost", HTMLElement),
	quickBash: element("compose-bash", HTMLElement),
	jumpDialog: element("jump-dialog", HTMLDialogElement),
	jumpClose: element("jump-close", HTMLButtonElement),
	jumpInput: element("jump-input", HTMLInputElement),
	jumpList: element("jump-list", HTMLElement),
	runsDialog: element("runs-dialog", HTMLDialogElement),
	runsClose: element("runs-close", HTMLButtonElement),
	runsBody: element("runs-body", HTMLElement),
	closeTabDialog: element("close-tab-dialog", HTMLDialogElement),
	closeTabCopy: element("close-tab-copy", HTMLElement),
	closeTabX: element("close-tab-x", HTMLButtonElement),
	closeTabCancel: element("close-tab-cancel", HTMLButtonElement),
	closeTabStop: element("close-tab-stop", HTMLButtonElement),
	closeTabKeep: element("close-tab-keep", HTMLButtonElement),
	toolLogDialog: element("tool-log-dialog", HTMLDialogElement),
	toolLogOrigin: element("tool-log-origin", HTMLElement),
	toolLogStatus: element("tool-log-status", HTMLElement),
	toolLogContent: element("tool-log-content", HTMLElement),
	toolLogCopy: element("tool-log-copy", HTMLButtonElement),
	toolLogClose: element("tool-log-close", HTMLButtonElement),
	toolLogDone: element("tool-log-done", HTMLButtonElement),
};

let view: Workspace = {
	revision: 0,
	project: null,
	projects: [],
	projectGroups: [],
	projectTrust: null,
	recent: [],
	tabs: [],
	runningSessionIds: [],
	session: null,
	running: null,
};
let revision = 0;
const buffered: DesktopUpdate[] = [];
let pendingResync: SseResyncEvent | null = null;
let changing = false;
let switchSeq = 0;
let running = false;
let stopping = false;
let sending = false;
let startingFromHero = false;
let composing = false;
function isNavLocked(): boolean {
	return changing || startingFromHero;
}
let keymapScheme: KeymapScheme = loadKeymapScheme();
let recovery: SettingsChange["scope"] | undefined;
let activeDelta: { readonly role: "assistant"; readonly text: Text } | null = null;
let activeTool: HTMLDetailsElement | null = null;
let liveEntryCount = 0;
let attemptEntries: { readonly node: HTMLElement; readonly entryIndex: number }[] = [];
let toolLogSeq = 0;
let toolLogText = "";
let toolLogOrigin: HTMLElement | null = null;
let liveRunningIds = new Set<string>();
const runningPhases = new Map<string, string>();
const inferredTitles = new Map<string, string>();
let draggedTabId: string | null = null;
let pendingCloseTabId: string | null = null;
let dialogOrigin: HTMLElement | null = null;
let selectionQuoteTarget: {
	readonly entryIndex: number;
	readonly role: "user" | "assistant";
	readonly text: string;
	readonly sourceFingerprint?: string;
} | null = null;

const number = new Intl.NumberFormat();
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const tools = new ToolTrace({
	onOpenFullLog: (outputFile, trigger) => {
		void openFullToolLog(outputFile, trigger);
	},
});
const timelineCache = new TimelineCache();
const sessionUi = new SessionUiStore(undefined, null);
const quoteStore = new LocalQuoteStore(undefined, null);
let editingQuoteSource = false;
let expectedProgrammaticScrollTop: number | null = null;
let scrollPersistTimer: ReturnType<typeof setTimeout> | null = null;

const panels = new WorkbenchPanels(
	{ body: layout.sidebar, toggle: layout.toggleSidebar },
	{ body: layout.inspector, toggle: layout.toggle },
	layout.workbench,
	layout.scrim,
);
const previewHost = element("preview-inspector", HTMLElement);
let previewPanelOpen = false;
const previewPanel = new PreviewPanel({
	api,
	host: previewHost,
	onOpenChange: (open) => {
		previewPanelOpen = open;
		if (open && activeViewId === "turn-review") selectView("scroll");
		if (open && contextDrawer.isOpen()) contextDrawer.close(false);
		panels.setDrawerOpen(open || contextDrawer.isOpen());
	},
	onOpenInEditor: async (path, line) => {
		const target = view.projectWorkbench?.target;
		if (!target) throw new Error(t("No active workspace is open.", "当前未打开工作区。"));
		const reply = await api.openInEditor({
			target,
			path,
			...(typeof line === "number" ? { line } : {}),
			editor: preferredEditor,
		});
		if (!reply.ok) throw new Error(reply.error);
		return reply.data.line
			? t(`Opened in ${reply.data.editorName} (:${reply.data.line})`, `已在 ${reply.data.editorName} 中打开 (:${reply.data.line})`)
			: t(`Opened in ${reply.data.editorName}`, `已在 ${reply.data.editorName} 中打开`);
	},
});
const contextDrawer = new ContextDrawer({
	api,
	menuWrap: element("session-menu-wrap", HTMLElement),
	menuButton: element("session-menu-button", HTMLButtonElement),
	menu: element("session-menu", HTMLElement),
	menuSummary: element("session-menu-summary", HTMLElement),
	menuFindConversation: element("menu-find-conversation", HTMLButtonElement),
	menuOpenContext: element("menu-open-context", HTMLButtonElement),
	menuCopyResume: element("menu-copy-resume", HTMLButtonElement),
	inspectButton: element("inspect-context", HTMLButtonElement),
	drawer: element("context-drawer", HTMLElement),
	body: element("context-drawer-body", HTMLElement),
	copyPathButton: element("context-copy-path", HTMLButtonElement),
	refreshButton: element("context-refresh", HTMLButtonElement),
	closeButton: element("context-close", HTMLButtonElement),
	onOpenChange: (open) => {
		if (open && activeViewId === "turn-review") selectView("scroll");
		if (open && previewPanelOpen) previewPanel.closeAll();
		panels.setDrawerOpen(open || previewPanelOpen);
	},
	onCopyResume: () => layout.copy.click(),
	onFindConversation: () => conversationFind.open(layout.prompt),
	onMenuOpen: () => sessionLibrary.populateSessionMenu(),
});
const conversationFind = new ConversationFind({
	workbench: layout.workbench,
	scrollContainer: layout.scroll,
	timeline: layout.timeline,
	fallbackFocus: layout.prompt,
	mac: isMac,
	hasActiveSession: () => view.session !== null,
	ensureConversationView: () => {
		if (layout.scroll.hidden) selectView("scroll");
	},
});
panels.setDrawerHandler(
	() => {
		if (contextDrawer.isOpen()) contextDrawer.close(true);
		if (previewPanelOpen) previewPanel.closeAll();
	},
	() => conversationFind.handleEscape() || contextDrawer.handleEscape() || previewPanel.handleEscape(),
);
document.querySelector(".windowbar")?.classList.toggle("mac", isMac && document.documentElement.dataset.freehandClient !== "web");
const applyAppearance = bindAppearance(element("theme", HTMLSelectElement), (theme) => {
	void api.saveSettings({ scope: "defaults", model: "", theme }).catch(() => {});
});
let toolVisibility: ToolVisibilityMode = "show_all";
function applyToolVisibility(mode: ToolVisibilityMode): void {
	toolVisibility = mode;
	layout.toolVisibilitySelect.value = mode;
	layout.timeline.dataset.toolVisibility = mode;
}
applyToolVisibility("show_all");
layout.toolVisibilitySelect.addEventListener("change", () => {
	const raw = layout.toolVisibilitySelect.value;
	const mode: ToolVisibilityMode =
		raw === "hide_successful" || raw === "hide_all" || raw === "zen" ? raw : "show_all";
	applyToolVisibility(mode);
	void api.saveSettings({ scope: "defaults", model: "", toolVisibility: mode }).catch(() => {});
});
let preferredEditor: ExternalEditorId = "code";
function parsePreferredEditor(raw: unknown): ExternalEditorId {
	return raw === "cursor" || raw === "windsurf" || raw === "zed" ? raw : "code";
}
function applyPreferredEditor(editorId: ExternalEditorId): void {
	preferredEditor = editorId;
	layout.preferredEditorSelect.value = editorId;
	try { localStorage.setItem("freehand:editor", editorId); } catch {}
}
try {
	applyPreferredEditor(parsePreferredEditor(localStorage.getItem("freehand:editor")));
} catch {
	applyPreferredEditor("code");
}
layout.preferredEditorSelect.addEventListener("change", () => {
	const editorId = parsePreferredEditor(layout.preferredEditorSelect.value);
	applyPreferredEditor(editorId);
	void api.saveSettings({ scope: "defaults", model: "", editor: editorId }).catch(() => {});
});
async function openWorkspaceInEditor(target: ProjectWorkbenchTarget, path = ".", line?: number): Promise<void> {
	try {
		const reply = await api.openInEditor({
			target,
			path,
			...(typeof line === "number" ? { line } : {}),
			editor: preferredEditor,
		});
		if (!reply.ok) {
			notice(reply.error);
			return;
		}
		noticeInfo(
			reply.data.line
				? t(`Opened in ${reply.data.editorName} (:${reply.data.line})`, `已在 ${reply.data.editorName} 中打开 (:${reply.data.line})`)
				: t(`Opened in ${reply.data.editorName}`, `已在 ${reply.data.editorName} 中打开`),
		);
	} catch (error) {
		showError(error);
	}
}
layout.viewOpenEditor.addEventListener("click", () => {
	closeViewMoreMenu(false);
	const target = view.projectWorkbench?.target;
	if (!target) return;
	void openWorkspaceInEditor(target, ".");
});

const sidebarPlanLimits = new SidebarPlanLimitsController(
	(opts) => api.planLimits(opts),
	(state) => {
		renderSidebarPlanLimits(layout.sidebarPlanLimits, state.item, {
			visible: state.visible,
			loading: state.loading,
			onRefresh: () => void syncSidebarPlanLimits(true),
			onOpenSettings: () => {
				void settings.show("defaults", { section: "settings-workspace-data" });
			},
		});
	},
);
function paintSidebarPlanLimits(): void {
	sidebarPlanLimits.repaint();
}
function currentPlanLimitsContext(): { readonly active: boolean; readonly scopeKey: string } {
	const active = Boolean(view.chatgptAuthScope || view.chatgptSignedIn || view.defaultConnection?.auth === "chatgpt");
	if (!active) return { active: false, scopeKey: "" };
	const effectiveConnectionId = view.session?.meter.connectionId || view.defaultConnection?.connectionId || "";
	const scopeKey = view.chatgptAuthScope
		|| `${view.chatgptSignedIn ? "signedin" : "conn"}|${view.defaultConnection?.connectionId ?? ""}|${view.defaultConnection?.auth ?? ""}|${effectiveConnectionId}`;
	return { active: true, scopeKey };
}
function syncSidebarPlanLimits(fresh = false): Promise<void> {
	return sidebarPlanLimits.sync(currentPlanLimitsContext(), fresh);
}

let lastPhaseEnglish = "Loading workspace";
function applyLanguage(lang: UiLanguage): void {
	const changed = activeUiLanguage() !== lang;
	applyUiLanguage(lang);
	if (changed) {
		timelineCache.clear();
		for (const header of layout.timeline.querySelectorAll<HTMLElement>(".message-bar")) {
			const role = header.closest(".message.user") ? "user" : "assistant";
			if (role === "user") header.parentElement?.querySelector("h2.sr-only")?.replaceChildren(localizePhrase("You"));
			header.replaceWith(createMessageHeader(role));
		}
		for (const button of layout.timeline.querySelectorAll<HTMLButtonElement>("[data-history-action]")) {
			refreshHistoryActionCopy(button);
		}
	}
	layout.languageSelect.value = lang;
	try { localStorage.setItem("freehand:language", lang); } catch {}
	phase(lastPhaseEnglish);
	renderEmptyState();
	renderNewSessionMeta(view);
	renderEnvChip(view);
	modelPicker.refreshCopy();
	projectRail.render(view, { busy: isNavLocked() });
	sessionLibrary.refreshRailCopy();
	renderTabs();
	renderRunningIndicator();
	renderAttentionUi();
	renderQuotePills();
	if (view.session) renderMeter(view.session.meter, view.session.elapsedSeconds);
	paintSidebarPlanLimits();
	syncViewMoreButton();
	syncControls();
}
layout.languageSelect.addEventListener("change", () => {
	const lang = parseUiLanguage(layout.languageSelect.value);
	applyLanguage(lang);
	void api.saveSettings({ scope: "defaults", model: "", language: lang }).catch(() => {});
});
void api.settings().then((reply) => {
	if (!reply.ok) return;
	if (reply.data.theme) applyAppearance(reply.data.theme);
	if (reply.data.toolVisibility) applyToolVisibility(reply.data.toolVisibility);
	if (reply.data.language) applyLanguage(reply.data.language);
	if (reply.data.editor) applyPreferredEditor(reply.data.editor);
}).catch(() => {});

const attention = new AttentionStore(() => renderAttentionUi());
let activityInboxOpen = false;
layout.activityToggle.addEventListener("click", () => {
	activityInboxOpen = !activityInboxOpen;
	layout.activityToggle.setAttribute("aria-expanded", String(activityInboxOpen));
	layout.activityInbox.hidden = !activityInboxOpen;
});
window.addEventListener("focus", () => attention.setViewportFocus(activeSessionId(), true));
window.addEventListener("blur", () => attention.setViewportFocus(activeSessionId(), false));

function renderAttentionUi(): void {
	const summary = attention.summary();
	const total = summary.blocked + summary.working + summary.done;
	layout.activityStrip.hidden = total === 0;
	if (total === 0) {
		activityInboxOpen = false;
		layout.activityToggle.setAttribute("aria-expanded", "false");
		layout.activityInbox.hidden = true;
		layout.activityInbox.replaceChildren();
	} else {
		const pills: HTMLElement[] = [];
		if (summary.blocked > 0) pills.push(node("span", t(`${summary.blocked} needs you`, `${summary.blocked} 项待处理`), "activity-pill is-blocked"));
		if (summary.working > 0) pills.push(node("span", t(`${summary.working} working`, `${summary.working} 项运行中`), "activity-pill is-working"));
		if (summary.done > 0) pills.push(node("span", t(`${summary.done} done`, `${summary.done} 项已完成`), "activity-pill is-done"));
		layout.activitySummary.replaceChildren(...pills);
		layout.activityInbox.replaceChildren(...summary.entries.map((entry) => {
			const row = node("button", undefined, "activity-row");
			row.type = "button";
			row.disabled = isNavLocked();
			row.dataset.attentionSession = entry.sessionId;
			row.append(node("span", undefined, `activity-row-dot is-${entry.state}`));
			const body = node("span", undefined, "activity-row-body");
			body.append(node("span", entry.title, "activity-row-title"), node("span", entry.detail, "activity-row-detail"));
			row.append(body);
			row.addEventListener("click", () => {
				activityInboxOpen = false;
				layout.activityToggle.setAttribute("aria-expanded", "false");
				layout.activityInbox.hidden = true;
				attention.acknowledge(entry.sessionId);
				void change(() => api.openSession(entry.sessionId), "prompt");
			});
			return row;
		}));
	}
	for (const btn of layout.list.querySelectorAll<HTMLElement>(".session-item[data-session-id]")) {
		const sid = btn.dataset.sessionId;
		if (!sid) continue;
		const st = attention.stateOf(sid);
		if (st === "blocked" || st === "done") btn.dataset.attention = st;
		else delete btn.dataset.attention;
	}
	const baseTitle = view.session?.title?.trim() || "FreeHandTS";
	document.title = `${attention.windowTitlePrefix()}${baseTitle === "FreeHandTS" ? baseTitle : `${baseTitle} — FreeHandTS`}`;
}
layout.keymapSelect.value = keymapScheme;
layout.keymapSelect.addEventListener("change", () => {
	keymapScheme = layout.keymapSelect.value === "orca" ? "orca" : "freehand";
	saveKeymapScheme(keymapScheme);
	showFollowUps(view.followUps ?? []);
	syncControls();
});

const aboutCheckUpdates = element("about-check-updates", HTMLButtonElement);
const aboutUpdateStatus = element("about-update-status", HTMLElement);
let aboutUpdateChecking = false;

function renderAboutUpdateError(message: string): void {
	aboutUpdateStatus.dataset.state = "error";
	aboutUpdateStatus.replaceChildren(node("span", message, "about-update-status-text"));
	aboutUpdateStatus.hidden = false;
}

function renderAboutUpdateResult(result: AppUpdateCheckResult): void {
	aboutUpdateStatus.dataset.state = result.status;
	const text = node("span", result.message, "about-update-status-text");
	if (result.status === "update-available" && result.url) {
		const targetUrl = result.url;
		const actions = node("div", undefined, "about-update-status-actions");
		const openBtn = node("button", localizePhrase(result.actionLabel), "outline");
		openBtn.type = "button";
		openBtn.addEventListener("click", () => {
			openBtn.disabled = true;
			void api.openReleaseUrl(targetUrl).then((reply) => {
				if (!reply.ok) {
					renderAboutUpdateError(reply.error);
					return;
				}
				openBtn.disabled = false;
			}).catch((error: unknown) => {
				renderAboutUpdateError(error instanceof Error ? error.message : localizePhrase("Could not check for updates."));
			});
		});
		actions.append(openBtn);
		aboutUpdateStatus.replaceChildren(text, actions);
	} else {
		aboutUpdateStatus.replaceChildren(text);
	}
	aboutUpdateStatus.hidden = false;
}

aboutCheckUpdates.addEventListener("click", () => {
	if (aboutUpdateChecking) return;
	aboutUpdateChecking = true;
	aboutCheckUpdates.disabled = true;
	aboutCheckUpdates.textContent = localizePhrase("Checking…");
	aboutUpdateStatus.dataset.state = "checking";
	aboutUpdateStatus.replaceChildren(node("span", localizePhrase("Checking…"), "about-update-status-text"));
	aboutUpdateStatus.hidden = false;
	void api.checkUpdates().then((reply) => {
		if (!reply.ok) {
			renderAboutUpdateError(reply.error || localizePhrase("Could not check for updates."));
			return;
		}
		renderAboutUpdateResult(reply.data);
	}).catch((error: unknown) => {
		renderAboutUpdateError(error instanceof Error ? error.message : localizePhrase("Could not check for updates."));
	}).finally(() => {
		aboutUpdateChecking = false;
		aboutCheckUpdates.disabled = false;
		aboutCheckUpdates.textContent = localizePhrase("Check for updates");
	});
});

const chipPreviewDialog = element("chip-preview-dialog", HTMLDialogElement);
const chipPreviewTitle = element("chip-preview-title", HTMLElement);
const chipPreviewMeta = element("chip-preview-meta", HTMLElement);
const chipPreviewImage = element("chip-preview-image", HTMLImageElement);
const chipPreviewText = element("chip-preview-text", HTMLElement);
element("chip-preview-close", HTMLButtonElement).addEventListener("click", () => chipPreviewDialog.close());
element("chip-preview-done", HTMLButtonElement).addEventListener("click", () => chipPreviewDialog.close());

function openComposerImagePreview(request: ComposerImagePreviewRequest): void {
	openImageLightbox({
		images: request.images.map((item) => ({
			...(item.dataUrl ? { dataUrl: item.dataUrl } : {}),
			load: item.load,
			label: item.name,
		})),
		initialIndex: request.initialIndex,
		returnFocusTo: request.returnFocusTo,
	});
}

function openChipPreview(item: DraftPreviewRequest): void {
	chipPreviewTitle.textContent = item.name;
	if (item.kind === "image") {
		chipPreviewMeta.textContent = "Image attachment";
		chipPreviewText.hidden = true;
		chipPreviewText.textContent = "";
		chipPreviewImage.src = item.dataUrl;
		chipPreviewImage.alt = item.name;
		chipPreviewImage.hidden = false;
	} else {
		chipPreviewMeta.textContent = `Text attachment · ${item.text.length.toLocaleString()} characters`;
		chipPreviewImage.hidden = true;
		chipPreviewImage.removeAttribute("src");
		chipPreviewText.textContent = item.text;
		chipPreviewText.hidden = false;
	}
	openModalDialog(chipPreviewDialog);
}

interface HeldSendTicket {
	readonly sessionId: string;
	readonly generation: number;
	readonly editSeq: number;
	readonly readCancelSeq: number;
	readonly runningAtHold: boolean;
	readonly nextTurn: boolean;
}
let heldSendTicket: HeldSendTicket | null = null;
const heldSendBanner = element("composer-held-send", HTMLElement);
const heldSendCancel = element("held-send-cancel", HTMLButtonElement);
function cancelHeldSend(): void {
	heldSendTicket = null;
	heldSendBanner.hidden = true;
}
heldSendCancel.addEventListener("click", () => {
	cancelHeldSend();
	layout.prompt.focus();
});

interface EditingFollowUpState {
	readonly sessionId: string;
	readonly followUpId: string;
	readonly stashedContent: ComposerContent;
	readonly stashedSelection: readonly [number, number] | null;
	readonly stashedDirty: boolean;
	readonly quotes: LocalQuoteStore;
}
let editingFollowUp: EditingFollowUpState | null = null;
function draftQuotes(): LocalQuoteStore { return editingFollowUp?.quotes ?? quoteStore; }
const editBanner = element("composer-edit-banner", HTMLElement);
const editQueueSave = element("edit-queue-save", HTMLButtonElement);
const editQueueCancel = element("edit-queue-cancel", HTMLButtonElement);

function cancelEditingFollowUp(restoreStash = true): void {
	const current = editingFollowUp;
	editingFollowUp = null;
	editingQuoteSource = false;
	editBanner.hidden = true;
	editor.setPersistSuspended(false);
	if (current && restoreStash && activeSessionId() === current.sessionId) {
		editor.applyContent(current.stashedContent, current.sessionId, current.stashedDirty);
		editor.restoreSelection(current.stashedSelection);
		draftQuotes().reconcile(current.sessionId, editor.text);
		renderQuotePills();
	}
	syncControls();
}

function beginEditingFollowUp(item: FollowUp): void {
	const sessionId = activeSessionId();
	if (!sessionId || sending || isNavLocked()) return;
	if (item.state === "started" || item.state === "unconfirmed") return;
	cancelHeldSend();
	const stashedContent = editingFollowUp ? editingFollowUp.stashedContent : editor.value();
	const stashedSelection = editingFollowUp ? editingFollowUp.stashedSelection : editor.selectionRange();
	const stashedDirty = editingFollowUp ? editingFollowUp.stashedDirty : editor.unsettled;
	editingFollowUp = { sessionId, followUpId: item.id, stashedContent, stashedSelection, stashedDirty, quotes: new LocalQuoteStore(null) };
	editingQuoteSource = false;
	editBanner.hidden = false;
	editor.setPersistSuspended(true);
	const body: ComposerContent = item.content ?? { text: item.text, images: [], comments: [] };
	editor.applyContent(body, sessionId, false);
	draftQuotes().reconcile(sessionId, editor.text);
	renderQuotePills();
	syncControls();
	layout.prompt.focus();
}

async function saveEditingFollowUp(): Promise<void> {
	const current = editingFollowUp;
	if (!current || activeSessionId() !== current.sessionId || sending || isNavLocked()) return;
	if (!editor.hasMessage) {
		notice("Pending message cannot be empty. Cancel or remove it instead.");
		return;
	}
	sending = true;
	syncControls();
	try {
		const updatedContent = editor.value();
		await request(() => api.updateFollowUp({ sessionId: current.sessionId, id: current.followUpId, content: updatedContent }));
		editingFollowUp = null;
		editingQuoteSource = false;
		editBanner.hidden = true;
		editor.setPersistSuspended(false);
		sending = false;
		syncControls();
		if (activeSessionId() === current.sessionId) {
			editor.applyContent(current.stashedContent, current.sessionId, current.stashedDirty);
			editor.restoreSelection(current.stashedSelection);
			draftQuotes().reconcile(current.sessionId, editor.text);
			renderQuotePills();
			layout.prompt.focus();
		}
	} catch (error) {
		showError(error);
	} finally {
		sending = false;
		syncControls();
	}
}
editQueueCancel.addEventListener("click", () => {
	cancelEditingFollowUp(true);
	layout.prompt.focus();
});
editQueueSave.addEventListener("click", () => {
	void saveEditingFollowUp();
});

const editor = new ComposerEditor(api, layout.prompt, layout.composerChips, () => {
	const sessionId = activeSessionId();
	if (!sessionId) {
		persistStartDraft(layout.prompt.value, view.windowId);
		syncControls();
		return;
	}
	draftQuotes().reconcile(sessionId, editor.text);
	renderQuotePills();
	if (heldSendTicket) {
		if (
			heldSendTicket.sessionId !== sessionId ||
			heldSendTicket.generation !== editor.identity ||
			heldSendTicket.editSeq !== editor.editSeq ||
			heldSendTicket.readCancelSeq !== editor.readCancelSeq ||
			heldSendTicket.runningAtHold !== running ||
			editor.hasAttachmentError
		) {
			cancelHeldSend();
		} else if (!editor.importing) {
			const ticket = heldSendTicket;
			cancelHeldSend();
			void submit(ticket.nextTurn);
			return;
		}
	}
	suggestionGhost.onDraftChanged();
	syncControls();
}, showError, {
	onNotice: (text) => noticeInfo(text),
	onPreview: openChipPreview,
	onImagePreview: openComposerImagePreview,
});
// Keep ComposerEditor persistence suspended until an active session is selected.
editor.setPersistSuspended(true);
const suggestionGhost = new SuggestionGhost(
	api,
	layout.prompt,
	editor,
	element("next-question", HTMLElement),
	element("next-question-text", HTMLElement),
);

const views = element("workbench-views", HTMLElement);
const viewMoreWrap = element("view-more-wrap", HTMLElement);
const viewMoreButton = element("view-more-button", HTMLButtonElement);
const viewMoreLabel = element("view-more-label", HTMLElement);
const viewMoreMenu = element("view-more-menu", HTMLElement);
const viewMoreSep = element("view-more-sep", HTMLElement);
const viewTerminalKbd = element("view-terminal-kbd", HTMLElement);
const terminalDrawerEl = element("human-terminal-panel", HTMLElement);
const terminalDrawerResizer = element("terminal-drawer-resizer", HTMLElement);
let activeViewId = "scroll";
let terminalDrawerOpen = false;
let terminalCapability: TerminalCapability | null = null;
let lastTerminalShortcut: string | undefined;
let focusBeforeTerminal: HTMLElement | null = null;
const wideReview = matchMedia("(min-width: 1050px)");
const workbench = bindWorkbench({
	bridge: api,
	terminal: terminalDrawerEl,
	review: element("turn-review", HTMLElement),
	insertText: (text, sessionId) => {
		if (sessionId && sessionId === activeSessionId()) editor.insertText(text, sessionId);
	},
	addComment: (comment) => {
		const sessionId = activeSessionId();
		if (sessionId) editor.addComment(comment, sessionId);
	},
	shouldPassTerminalKey: (event) =>
		event.key === "F6" ||
		resolveGlobalShortcut({
			key: event.key,
			code: event.code,
			ctrlKey: event.ctrlKey,
			metaKey: event.metaKey,
			shiftKey: event.shiftKey,
			altKey: event.altKey,
			scheme: keymapScheme,
		}) === "terminal",
	onHideTerminal: () => {
		hideTerminalDrawer(true);
	},
	onTerminalCapabilityChange: (capability) => {
		terminalCapability = capability;
		syncTerminalMenuItem();
	},
	onOpenInEditor: (path, line) => {
		const target = view.projectWorkbench?.target;
		if (!target) return;
		void openWorkspaceInEditor(target, path, line);
	},
});
function focusChatComposer(): void {
	selectView("scroll");
	layout.prompt.focus();
}
const projectWorkbench = new ProjectWorkbench({
	api,
	filesPanel: layout.filesPanel,
	instructionsPanel: layout.instructionsPanel,
	insertPath: (path, target) => insertWorkbenchPath(path, target),
	onNewSession: () => {
		panels.leaveSidebar();
		void change(() => api.newSession(), "prompt");
	},
	onBackToDraft: focusChatComposer,
	onOpenInEditor: (target, path, line) => {
		void openWorkspaceInEditor(target, path, line);
	},
});
const gitWorkbench = new GitWorkbenchPanel({
	api,
	panel: layout.gitPanel,
	insertPath: (path, target) => insertWorkbenchPath(path, target),
	onNewSession: () => {
		panels.leaveSidebar();
		void change(() => api.newSession(), "prompt");
	},
	onBackToDraft: focusChatComposer,
	onReviewChanges: () => {
		if (view.session) selectView("turn-review");
	},
	onOpenInEditor: (target, path, line) => {
		void openWorkspaceInEditor(target, path, line);
	},
	onWorkspaceChanged: (next) => {
		notice();
		render(next);
	},
});
const userShellFeed = new UserShellFeed({
	api,
	host: layout.userShellFeed,
	onStateChange: () => syncControls(),
	onScrollToEnd: () => {
		layout.empty.hidden = true;
		scrollToEnd();
	},
});
const webPreviewPanel = new WebPreviewPanel({
	host: layout.webPreviewPanel,
	api,
	onOpenTerminal: () => { void openWorkbenchView("terminal", true); },
});

function activeSessionId(): string | null {
	return view.session?.meter.sessionId ?? null;
}

function deriveTitleFromPrompt(text: string): string {
	const lines = text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith(">"));
	const source = (lines[0] ?? text).replace(/\s+/g, " ").trim();
	if (!source) return "";
	return source.length > 64 ? `${source.slice(0, 63)}…` : source;
}

function rememberSessionTitle(sessionId: string, promptText: string): boolean {
	if (inferredTitles.has(sessionId)) return false;
	const derived = deriveTitleFromPrompt(promptText);
	if (!derived) return false;
	inferredTitles.set(sessionId, derived);
	return true;
}

function displaySessionTitle(sessionId: string, rawTitle: string): string {
	if (rawTitle && rawTitle !== "New session") {
		inferredTitles.delete(sessionId);
		return rawTitle;
	}
	return inferredTitles.get(sessionId) ?? rawTitle;
}

function collectVisiblePaths(workspace: Workspace, groups: readonly ProjectGroup[] = workspace.projectGroups): string[] {
	const paths: string[] = [];
	if (workspace.project) paths.push(workspace.project);
	for (const group of groups) {
		paths.push(group.path);
		for (const item of group.sessions) {
			if (item.cwd) paths.push(item.cwd);
			if (item.project) paths.push(item.project);
		}
	}
	for (const item of [...workspace.recent, ...workspace.tabs]) {
		if (item.cwd) paths.push(item.cwd);
		if (item.project) paths.push(item.project);
	}
	const cwd = workspace.projectWorkbench?.cwd ?? workspace.session?.meter.workdir;
	if (cwd) paths.push(cwd);
	return paths;
}

const SPLIT_PREF_KEY = "freehand.splitPane";
const SPLIT_WIDTH_KEY = "freehand.splitWidth";
let splitPaneEnabled = localStorage.getItem(SPLIT_PREF_KEY) !== "false";

function applySplitWidth(px: number | null): void {
	if (px === null) {
		layout.workbench.style.removeProperty("--split-pane-width");
		localStorage.removeItem(SPLIT_WIDTH_KEY);
		return;
	}
	const clamped = Math.max(300, Math.min(Math.floor(window.innerWidth * 0.62), Math.round(px)));
	layout.workbench.style.setProperty("--split-pane-width", `${clamped}px`);
	localStorage.setItem(SPLIT_WIDTH_KEY, String(clamped));
}

const storedSplitWidth = Number(localStorage.getItem(SPLIT_WIDTH_KEY));
if (Number.isFinite(storedSplitWidth) && storedSplitWidth >= 300) {
	applySplitWidth(storedSplitWidth);
}
layout.toggleSplitPane.setAttribute("aria-pressed", String(splitPaneEnabled));
layout.toggleSplitPane.addEventListener("click", () => {
	splitPaneEnabled = !splitPaneEnabled;
	localStorage.setItem(SPLIT_PREF_KEY, String(splitPaneEnabled));
	layout.toggleSplitPane.setAttribute("aria-pressed", String(splitPaneEnabled));
	selectView(activeViewId);
});

layout.workbenchResizer.addEventListener("dblclick", () => applySplitWidth(null));
layout.workbenchResizer.addEventListener("keydown", (event) => {
	const currentWidth = layout.workbench.querySelector<HTMLElement>(":scope > .session-panel:not([hidden])")?.getBoundingClientRect().width ?? 440;
	if (event.key === "ArrowLeft") {
		event.preventDefault();
		applySplitWidth(currentWidth + 20);
	} else if (event.key === "ArrowRight") {
		event.preventDefault();
		applySplitWidth(currentWidth - 20);
	} else if (event.key === "Home") {
		event.preventDefault();
		applySplitWidth(300);
	} else if (event.key === "End") {
		event.preventDefault();
		applySplitWidth(window.innerWidth * 0.62);
	}
});
function bindPointerResize(handle: HTMLElement, onDrag: (rect: DOMRect, event: PointerEvent) => void): void {
	handle.addEventListener("pointerdown", (startEvent) => {
		if (startEvent.button !== 0) return;
		startEvent.preventDefault();
		handle.setPointerCapture(startEvent.pointerId);
		handle.classList.add("dragging");
		const wbRect = layout.workbench.getBoundingClientRect();
		const onMove = (moveEvent: PointerEvent) => onDrag(wbRect, moveEvent);
		const onUp = () => {
			handle.classList.remove("dragging");
			handle.removeEventListener("pointermove", onMove);
			handle.removeEventListener("pointerup", onUp);
			handle.removeEventListener("pointercancel", onUp);
		};
		handle.addEventListener("pointermove", onMove);
		handle.addEventListener("pointerup", onUp);
		handle.addEventListener("pointercancel", onUp);
	});
}
bindPointerResize(layout.workbenchResizer, (wbRect, moveEvent) => {
	applySplitWidth(wbRect.right - moveEvent.clientX);
});

function visibleViewMoreItems(): HTMLButtonElement[] {
	return Array.from(viewMoreMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([hidden]):not(:disabled)'));
}
function closeViewMoreMenu(returnFocus = false): void {
	if (viewMoreMenu.hidden) return;
	viewMoreMenu.hidden = true;
	viewMoreButton.setAttribute("aria-expanded", "false");
	if (returnFocus) viewMoreButton.focus({ preventScroll: true });
}
function openViewMoreMenu(which: "first" | "last" = "first"): void {
	viewMoreMenu.hidden = false;
	viewMoreButton.setAttribute("aria-expanded", "true");
	const items = visibleViewMoreItems();
	(which === "last" ? items.at(-1) : items[0])?.focus({ preventScroll: true });
}
viewMoreButton.addEventListener("click", (event) => {
	event.stopPropagation();
	if (viewMoreMenu.hidden) openViewMoreMenu("first");
	else closeViewMoreMenu(false);
});
viewMoreButton.addEventListener("keydown", (event) => {
	if (event.key === "ArrowDown") {
		event.preventDefault();
		openViewMoreMenu("first");
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		openViewMoreMenu("last");
	}
});
document.addEventListener("pointerdown", (event) => {
	const target = event.target instanceof Node ? event.target : null;
	if (!viewMoreMenu.hidden && target && !viewMoreWrap.contains(target)) {
		closeViewMoreMenu(false);
	}
	if (layout.railMore.open && target && !layout.railMore.contains(target)) {
		layout.railMore.open = false;
	}
});
layout.railMore.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && layout.railMore.open && !event.isComposing) {
		event.preventDefault();
		event.stopPropagation();
		layout.railMore.open = false;
		layout.railMoreSummary.focus({ preventScroll: true });
	}
});
viewMoreMenu.addEventListener("keydown", (event) => {
	if (event.isComposing) return;
	if (event.key === "Escape") {
		event.preventDefault();
		event.stopPropagation();
		closeViewMoreMenu(true);
		return;
	}
	if (event.key === "Tab") {
		closeViewMoreMenu(false);
		return;
	}
	const items = visibleViewMoreItems();
	if (!items.length) return;
	const current = document.activeElement instanceof HTMLButtonElement ? items.indexOf(document.activeElement) : -1;
	if (event.key === "ArrowDown") {
		event.preventDefault();
		items[(current + 1 + items.length) % items.length]?.focus({ preventScroll: true });
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		items[(current - 1 + items.length) % items.length]?.focus({ preventScroll: true });
	} else if (event.key === "Home") {
		event.preventDefault();
		items[0]?.focus({ preventScroll: true });
	} else if (event.key === "End") {
		event.preventDefault();
		items.at(-1)?.focus({ preventScroll: true });
	}
});

const TERMINAL_DRAWER_HEIGHT_KEY = "freehand.terminal-drawer-height.v1";
function clampTerminalDrawerHeight(px: number): number {
	const max = Math.min(Math.round(window.innerHeight * 0.55), Math.max(200, window.innerHeight - 220));
	return Math.round(Math.max(148, Math.min(max, px)));
}
function applyTerminalDrawerHeight(px: number): void {
	const clamped = clampTerminalDrawerHeight(px);
	layout.workbench.style.setProperty("--terminal-drawer-height", `${clamped}px`);
	try { localStorage.setItem(TERMINAL_DRAWER_HEIGHT_KEY, String(clamped)); } catch { /* ignore */ }
}
try {
	const savedDrawer = Number(localStorage.getItem(TERMINAL_DRAWER_HEIGHT_KEY));
	if (Number.isFinite(savedDrawer) && savedDrawer >= 148) {
		layout.workbench.style.setProperty("--terminal-drawer-height", `${clampTerminalDrawerHeight(savedDrawer)}px`);
	}
} catch { /* ignore */ }
terminalDrawerResizer.addEventListener("keydown", (event) => {
	const current = terminalDrawerEl.getBoundingClientRect().height || 240;
	if (event.key === "ArrowUp") {
		event.preventDefault();
		applyTerminalDrawerHeight(current + 28);
	} else if (event.key === "ArrowDown") {
		event.preventDefault();
		applyTerminalDrawerHeight(current - 28);
	}
});
bindPointerResize(terminalDrawerResizer, (wbRect, moveEvent) => {
	applyTerminalDrawerHeight(wbRect.bottom - moveEvent.clientY);
});

const compactTools = matchMedia("(max-width: 600px)");
function syncTerminalPlacement(): void {
	const inMenu = compactTools.matches;
	if (inMenu) {
		if (layout.viewTerminal.parentElement !== viewMoreMenu) viewMoreMenu.append(layout.viewTerminal);
		layout.viewTerminal.className = "view-more-item";
		layout.viewTerminal.setAttribute("role", "menuitem");
	} else {
		if (layout.viewTerminal.parentElement !== viewMoreWrap.parentElement) viewMoreWrap.before(layout.viewTerminal);
		layout.viewTerminal.className = "quiet";
		layout.viewTerminal.removeAttribute("role");
	}
	syncViewMoreButton();
}
compactTools.addEventListener("change", syncTerminalPlacement);

function syncViewMoreButton(): void {
	const secondaryName =
		activeViewId === "project-instructions-panel" ? "Instructions"
			: activeViewId === "git-workbench-panel" ? "Git"
			: activeViewId === "web-preview-panel" ? "Preview"
			: null;
	const terminalInMenu = layout.viewTerminal.parentElement === viewMoreMenu;
	const termShown = terminalInMenu && terminalDrawerOpen && view.session !== null;
	const parts: string[] = [];
	if (secondaryName) parts.push(secondaryName);
	if (termShown) parts.push("Terminal");
	viewMoreLabel.textContent = parts.length > 0 ? parts.map((label) => localizePhrase(label)).join(" · ") : localizePhrase("Tools");
	viewMoreButton.classList.toggle("has-active", parts.length > 0);
	const upperVisible = !layout.viewInstructions.hidden || !layout.viewGit.hidden || !layout.viewWebPreview.hidden;
	viewMoreSep.hidden = !upperVisible || !terminalInMenu || layout.viewTerminal.hidden;
	viewMoreWrap.hidden = !upperVisible && (!terminalInMenu || layout.viewTerminal.hidden);
}
syncTerminalPlacement();

function syncTerminalMenuItem(): void {
	if (terminalCapability && !terminalCapability.available) {
		const reason = terminalCapability.reason ?? "Interactive terminal is unavailable in this installation.";
		layout.viewTerminal.dataset.unavailable = "true";
		layout.viewTerminal.setAttribute("aria-description", reason);
		layout.viewTerminal.title = reason;
		viewTerminalKbd.textContent = localizePhrase("Unavailable");
		return;
	}
	delete layout.viewTerminal.dataset.unavailable;
	layout.viewTerminal.removeAttribute("aria-description");
	const termName = localizePhrase("Terminal");
	layout.viewTerminal.title = lastTerminalShortcut ? `${termName} (${lastTerminalShortcut})` : termName;
	viewTerminalKbd.textContent = lastTerminalShortcut ?? "";
}

function syncTerminalDrawerUi(): void {
	const show = terminalDrawerOpen && view.session !== null;
	terminalDrawerEl.hidden = !show;
	terminalDrawerResizer.hidden = !show;
	layout.workbench.classList.toggle("has-terminal-drawer", show);
	layout.viewTerminal.setAttribute("aria-pressed", String(show));
	syncViewMoreButton();
}

async function openTerminalDrawer(autoStart = true): Promise<void> {
	if (isNavLocked()) return;
	closeViewMoreMenu(false);
	const activeEl = document.activeElement;
	if (activeEl instanceof HTMLElement && !terminalDrawerEl.contains(activeEl)) {
		focusBeforeTerminal = activeEl;
	}
	if (!view.session) {
		if (terminalCapability === null) {
			const reply = await api.terminalCapability();
			if (reply.ok) {
				terminalCapability = reply.data;
				syncTerminalMenuItem();
			}
		}
		if (terminalCapability && !terminalCapability.available) {
			showError(terminalCapability.reason ?? "Interactive terminal is unavailable in this installation.");
			return;
		}
		await change(() => api.newSession(), "none");
		if (!view.session) return;
	}
	panels.leaveSidebar();
	terminalDrawerOpen = true;
	const currentId = activeSessionId();
	if (currentId) sessionUi.capture(currentId, { terminalOpen: true });
	syncTerminalDrawerUi();
	workbench.activateTerminal(autoStart);
}

function hideTerminalDrawer(restoreFocus = true): void {
	closeViewMoreMenu(false);
	terminalDrawerOpen = false;
	const currentId = activeSessionId();
	if (currentId) sessionUi.capture(currentId, { terminalOpen: false });
	syncTerminalDrawerUi();
	if (!restoreFocus) return;
	const prev = focusBeforeTerminal;
	focusBeforeTerminal = null;
	if (prev && prev.isConnected && !prev.closest("[hidden]")) {
		prev.focus({ preventScroll: true });
	} else if (view.session && !layout.form.hidden) {
		layout.prompt.focus({ preventScroll: true });
	} else if (!layout.scroll.hidden) {
		layout.scroll.focus({ preventScroll: true });
	}
}

const MAIN_VIEW_IDS = new Set([
	"scroll",
	"turn-review",
	"project-files-panel",
	"project-instructions-panel",
	"git-workbench-panel",
	"web-preview-panel",
]);

function selectView(id: string, switchingSession = false) {
	if (!MAIN_VIEW_IDS.has(id)) id = "scroll";
	closeViewMoreMenu(false);
	const wasReading = !layout.scroll.hidden;
	const reviewing = id === "turn-review";
	const canSplit = id !== "scroll" && wideReview.matches && view.session !== null && splitPaneEnabled;
	const reading = id === "scroll" || canSplit;
	const currentId = activeSessionId();
	if (!switchingSession && currentId && wasReading && !reading) {
		sessionUi.capture(currentId, { scrollTop: layout.scroll.scrollTop, followBottom: isAtEnd() }, { persist: false });
	}
	activeViewId = id;
	layout.workbench.classList.toggle("review-split", reviewing && canSplit);
	layout.workbench.classList.toggle("side-split", canSplit);
	layout.workbenchResizer.hidden = !canSplit;
	layout.toggleSplitPane.hidden = id === "scroll" || view.session === null || !wideReview.matches;
	layout.toggleSplitPane.setAttribute("aria-pressed", String(splitPaneEnabled));
	if (canSplit) {
		if (previewPanelOpen) previewPanel.closeAll();
		if (contextDrawer.isOpen()) contextDrawer.close(false);
		panels.closeDetails();
	}
	workbench.showReview(reviewing);
	if (currentId) sessionUi.capture(currentId, { activeViewId: id });
	for (const button of views.querySelectorAll(".workbench-views-tabs button[aria-controls]")) {
		const targetId = button.getAttribute("aria-controls");
		if (!targetId || !MAIN_VIEW_IDS.has(targetId)) continue;
		const panel = element(targetId, HTMLElement);
		button.setAttribute("aria-pressed", String(panel.id === id));
		panel.hidden = panel.id === "scroll" ? !reading : panel.id !== id;
	}
	syncViewMoreButton();
	if (!switchingSession && currentId && reading && !wasReading) {
		const saved = sessionUi.peek(currentId);
		if (!saved || saved.followBottom) scrollToEnd();
		else setScrollTopProgrammatically(saved.scrollTop);
	}
	projectWorkbench.setActiveView(
		id === "project-files-panel" ? "files"
			: id === "project-instructions-panel" ? "instructions"
			: null,
	);
	gitWorkbench.setActive(id === "git-workbench-panel");
	if (!reading) {
		hideSelectionQuoteBar();
		if (conversationFind.isOpen()) conversationFind.close(false);
	}
}

wideReview.addEventListener("change", () => {
	selectView(activeViewId);
});
function leaveReview(): void {
	selectView("scroll");
	layout.viewReview.focus();
}
element("review-back", HTMLButtonElement).addEventListener("click", leaveReview);
element("turn-review", HTMLElement).addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || event.isComposing) return;
	event.preventDefault();
	event.stopPropagation();
	leaveReview();
});
layout.toggle.addEventListener("click", () => {
	if (activeViewId === "turn-review" && !layout.inspector.hidden) selectView("scroll");
});

async function openWorkbenchView(kind: "files" | "instructions" | "git" | "terminal", autoStartTerminal = true) {
	if (isNavLocked()) return;
	if (kind === "terminal") {
		await openTerminalDrawer(autoStartTerminal);
		return;
	}
	if (!view.projectWorkbench) return;
	panels.leaveSidebar();
	if (!layout.inspector.hidden && matchMedia("(max-width: 1030px)").matches) layout.toggle.click();
	if (kind === "git") {
		selectView("git-workbench-panel");
		gitWorkbench.focus();
		return;
	}
	selectView(kind === "files" ? "project-files-panel" : "project-instructions-panel");
	projectWorkbench.focusView(kind);
}

function insertWorkbenchPath(path: string, target: ProjectWorkbenchTarget): boolean {
	const current = view.projectWorkbench?.target;
	const sessionId = activeSessionId();
	if (
		isNavLocked() || sending || !sessionId || !current ||
		target.kind !== "session" || current.kind !== "session" ||
		current.sessionId !== sessionId || target.sessionId !== sessionId ||
		current.selection !== target.selection ||
		Boolean(view.session?.draftError) || layout.prompt.readOnly
	) return false;
	if (!editor.insertPath(path, sessionId)) return false;
	selectView("scroll");
	layout.prompt.focus();
	return true;
}

for (const button of views.querySelectorAll(".workbench-views-tabs button[aria-controls]")) {
	button.addEventListener("click", () => {
		const id = button.getAttribute("aria-controls");
		if (!id || id === "view-more-menu") return;
		if (id === "human-terminal-panel") {
			if (terminalDrawerOpen && view.session) hideTerminalDrawer(true);
			else void openTerminalDrawer(true);
			return;
		}
		if (!MAIN_VIEW_IDS.has(id)) return;
		selectView(id === "turn-review" && activeViewId === id ? "scroll" : id);
		if (id === "project-files-panel" && view.projectWorkbench) projectWorkbench.focusView("files");
		if (id === "project-instructions-panel" && view.projectWorkbench) projectWorkbench.focusView("instructions");
		if (id === "git-workbench-panel" && view.projectWorkbench) gitWorkbench.focus();
	});
}
window.addEventListener("pagehide", (event) => {
	captureCurrentSessionState();
	if (event.persisted) return;
	workbench.dispose();
	projectWorkbench.dispose();
	projectRail.dispose();
	gitWorkbench.dispose();
	previewPanel.dispose();
	contextDrawer.dispose();
	userShellFeed.dispose();
	webPreviewPanel.dispose();
	historyActions.dispose();
});

const external = new ExternalPanel(
	api,
	element("follow-external", HTMLButtonElement),
	element("external-dialog", HTMLDialogElement),
	element("external-log", HTMLElement),
	element("external-status", HTMLElement),
	syncControls,
);
const steerNow = element("steer-now", HTMLButtonElement);
const activity = new TurnActivity(layout.form);
const historyActions = bindHistoryActions({
	bridge: api,
	getSessionId: activeSessionId,
	getDraftVersion: () => editor.savedVersion,
	flushDraft: () => editor.flush(),
	applyView: (next) => { if (next.revision >= revision) render(next); },
	applyDraft: (id, draft) => { if (activeSessionId() === id) editor.select(id, draft); },
	focusComposer: () => layout.prompt.focus(),
	onError: notice,
	onInfo: noticeInfo,
	onNoticeClear: () => notice(),
});
const settings = new SettingsPanel(api, (next) => {
	if (isNavLocked() || next.revision < revision) return;
	notice();
	render(next);
	layout.prompt.focus();
});
let startDraftHydratedFor: string | null = null;
const modelPicker = new ModelPicker({
	trigger: layout.model,
	popover: layout.modelPickerPopover,
	scope: "defaults",
	api,
	onApplied: (next, infoNotice, applied) => {
		if (isNavLocked() || next.revision < revision) return false;
		const currentId = activeSessionId();
		if (applied?.scope === "session") {
			if (!applied.sessionId || currentId !== applied.sessionId || next.session?.meter.sessionId !== applied.sessionId) {
				return false;
			}
		} else if (applied?.scope === "defaults") {
			if (currentId !== null || next.session !== null) return false;
		}
		if (infoNotice) noticeInfo(infoNotice);
		else notice();
		render(next);
		if (applied?.shouldFocus !== false) layout.prompt.focus();
		return true;
	},
	onError: showError,
	onCloseFocus: () => {
		layout.prompt.focus();
	},
	onOpenSettings: (scope, modelListConnection) => {
		void settings.show(scope, { section: "settings-controls", modelListConnection });
	},
	isBusy: () => running || sending || isNavLocked(),
});

function startDraftStorageKey(windowId: string | undefined): string {
	return `freehand.startDraft.${windowId || "default"}`;
}

function persistStartDraft(value: string, windowId: string | undefined): void {
	try {
		const key = startDraftStorageKey(windowId);
		if (value) window.sessionStorage.setItem(key, value);
		else window.sessionStorage.removeItem(key);
	} catch {}
}

function clearStartDraft(windowId: string | undefined, clearInput = true): void {
	if (clearInput) layout.prompt.value = "";
	persistStartDraft("", windowId);
}

function hydrateStartDraft(windowId: string | undefined): void {
	const key = startDraftStorageKey(windowId);
	if (startDraftHydratedFor === key) return;
	startDraftHydratedFor = key;
	try {
		if (layout.prompt.value) {
			window.sessionStorage.setItem(key, layout.prompt.value);
		} else {
			const saved = window.sessionStorage.getItem(key);
			if (saved) layout.prompt.value = saved;
		}
	} catch {}
}

function element<T extends HTMLElement>(id: string, type: { new(): T }): T {
	const node = document.getElementById(id);
	if (node instanceof type) return node;
	throw new Error(`Missing interface element: ${id}`);
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
	const result = document.createElement(tag);
	if (text !== undefined) result.textContent = text;
	if (className) result.className = className;
	return result;
}

function phase(text: string) {
	lastPhaseEnglish = text;
	const localized = localizePhrase(text);
	layout.phase.textContent = localized;
	layout.phase.title = localized;
	layout.phase.classList.toggle("active", running);
}

let noticeTimer: number | null = null;
function notice(text = "", action?: SettingsChange["scope"], tone: "error" | "info" = "error") {
	if (noticeTimer !== null) {
		window.clearTimeout(noticeTimer);
		noticeTimer = null;
	}
	recovery = action;
	layout.error.textContent = text;
	layout.notice.dataset.tone = tone;
	layout.notice.setAttribute("role", tone === "info" ? "status" : "alert");
	layout.notice.hidden = !text;
	layout.errorSettings.hidden = action === undefined;
	if (text && tone === "info") {
		noticeTimer = window.setTimeout(() => {
			noticeTimer = null;
			if (layout.notice.dataset.tone === "info") layout.notice.hidden = true;
		}, 6000);
	}
}
function noticeInfo(text: string) {
	notice(text, undefined, "info");
}

function pathSegments(path: string): string[] {
	return path.split(/[/\\]/).filter(Boolean);
}

function capPathSuffix(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const tail = text.slice(-(maxChars - 1)).replace(/^[/\\]+/, "");
	return `…${tail}`;
}

function formatPathHint(path: string, depth: number, maxChars: number): string {
	const parts = pathSegments(path);
	if (parts.length === 0) return capPathSuffix(path, maxChars);
	const count = Math.min(parts.length, Math.max(1, depth));
	const suffix = parts.slice(-count).join("/");
	if (suffix.length <= maxChars) return suffix;
	if (count > 2) {
		const bridged = `${parts[parts.length - count]}/…/${parts[parts.length - 1]}`;
		if (bridged.length <= maxChars) return bridged;
	}
	return capPathSuffix(suffix, maxChars);
}

function pathDepths(paths: readonly string[], minDepth: number): Map<string, number> {
	const unique = [...new Set(paths.filter(Boolean))];
	const segments = new Map(unique.map((p) => [p, pathSegments(p)]));
	const depths = new Map(unique.map((p) => [p, Math.min(minDepth, Math.max(1, segments.get(p)!.length))]));
	for (;;) {
		const groups = new Map<string, string[]>();
		for (const p of unique) {
			const parts = segments.get(p)!;
			const depth = depths.get(p)!;
			const key = (parts.length ? parts.slice(-depth).join("/") : p).toLowerCase();
			const group = groups.get(key);
			if (group) group.push(p);
			else groups.set(key, [p]);
		}
		let expanded = false;
		for (const group of groups.values()) {
			if (group.length < 2) continue;
			for (const p of group) {
				const parts = segments.get(p)!;
				const depth = depths.get(p)!;
				if (depth < parts.length) {
					depths.set(p, depth + 1);
					expanded = true;
				}
			}
		}
		if (!expanded) break;
	}
	return depths;
}

function captureCurrentSessionState(): void {
	if (scrollPersistTimer !== null) {
		clearTimeout(scrollPersistTimer);
		scrollPersistTimer = null;
	}
	const currentId = activeSessionId();
	if (!currentId) return;
	const scrollVisible = !layout.scroll.hidden;
	sessionUi.capture(currentId, {
		...(scrollVisible ? { scrollTop: layout.scroll.scrollTop, followBottom: isAtEnd() } : {}),
		activeViewId,
		promptSelection: editor.currentSessionId === currentId ? editor.selectionRange() : null,
	});
}

function workbenchState(): ProjectWorkbenchState {
	const session = view.session;
	const context = view.projectWorkbench ?? null;
	const targetMatchesSession = Boolean(
		session && context?.target.kind === "session" && context.target.sessionId === session.meter.sessionId,
	);
	const navLocked = isNavLocked();
	const canInsertDraft = Boolean(
		targetMatchesSession && !navLocked && !sending && !session?.draftError && !layout.prompt.readOnly,
	);
	const insertDisabledReason = !session
		? "Start a session to add file paths to a draft."
		: !targetMatchesSession
			? "Open a session in this folder to add file paths to a draft."
			: navLocked || sending
				? "Wait for the current workspace update to finish."
				: session.draftError
					? "Resolve the draft warning before adding paths."
					: "";
	return {
		context,
		hasSession: session !== null,
		hasEntries: Boolean(session?.entries.length),
		projectTrust: view.projectTrust,
		sandboxMode: session?.meter.sandboxMode ?? null,
		canStartSession: !navLocked && !sending,
		canInsertDraft,
		insertDisabledReason,
		busy: navLocked,
	};
}

const projectRail = new ProjectRail({
	sidebar: layout.sidebar,
	filterInput: layout.sidebarFilter,
	filterWrap: layout.sidebarFilterWrap,
	filterToggle: layout.sidebarFilterToggle,
	list: layout.list,
	scopeLabel: layout.sidebarScopeLabel,
	listHeading: layout.sidebarListHeading,
	projectName: layout.project,
	projectPath: layout.projectPath,
	projectTools: layout.projectTools,
	projectTrust: layout.trust,
	clearProject: layout.clear,
	isProjectExpanded: (path) => sessionUi.isProjectExpanded(path),
	setProjectExpanded: (path, expanded) => sessionUi.setProjectExpanded(path, expanded),
	isRunning: (sessionId) => liveRunningIds.has(sessionId),
	isUnread: (sessionId) => sessionUi.isUnread(sessionId),
	displayTitle: displaySessionTitle,
	formatHint: formatPathHint,
	computePathDepths: pathDepths,
	collectPaths: (workspace) => collectVisiblePaths(workspace),
	onOpenSession: (sessionId) => {
		panels.leaveSidebar();
		void openSessionTab(sessionId, "prompt");
	},
	onCreateSessionInProject: (path) => {
		panels.leaveSidebar();
		void change(async () => {
			if (view.project !== path) {
				const selected = await api.selectProject(path);
				if (!selected.ok) return selected;
			}
			return await api.newSession();
		}, "prompt");
	},
	onSelectProject: (path) => { void enterFolder(path); },
	onTrustProject: (path) => {
		void change(async () => {
			let fallback: Workspace | null = null;
			if (view.project !== path) {
				const selected = await api.selectProject(path);
				if (!selected.ok) return selected;
				fallback = selected.data;
			}
			const trusted = await api.projectTrust();
			if (!trusted.ok) return trusted;
			return { ok: true, data: trusted.data ?? fallback };
		}, "none");
	},
	onRemoveProject: (path) => {
		void change(() => api.removeProject(path), "none");
	},
	onCopyPath: (path) => {
		void request(() => api.copyCode(path)).catch(showError);
	},
	searchSessions: (query) => api.sessionLibrarySearch(query),
});

function renderSidebar(): void {
	projectRail.renderTree(view, { busy: isNavLocked() });
}

function renderNavChrome(): void {
	renderSidebar();
	renderTabs();
	renderRunningIndicator();
}

function syncWorkbenches(trustChanged = false): void {
	const wbState = workbenchState();
	projectWorkbench.update(wbState, trustChanged);
	gitWorkbench.update({
		context: wbState.context,
		hasSession: wbState.hasSession,
		canStartSession: wbState.canStartSession,
		canInsertDraft: wbState.canInsertDraft,
		busy: wbState.busy,
	});
}

function renderNewSessionMeta(workspace: Workspace, depths?: Map<string, number>): void {
	const { project, projectWorkbench: wb } = workspace;
	const newSessionDepths = depths ?? pathDepths(collectVisiblePaths(workspace), 1);
	const sessionFolder = wb?.project === null ? null : wb?.cwd ?? project;
	const noProject = localizePhrase("No project");
	const sessionHint = sessionFolder ? formatPathHint(sessionFolder, newSessionDepths.get(sessionFolder) ?? 1, 22) : noProject;
	const keyLabel = isMac ? "⌘N" : "Ctrl+N";
	layout.newSessionTarget.textContent = sessionFolder ? t(`in ${sessionHint}`, sessionHint) : noProject;
	layout.newSession.title = sessionFolder
		? t(`New session in ${sessionFolder} (${keyLabel})`, `在 ${sessionFolder} 新建会话 (${keyLabel})`)
		: t(`New session in a fresh private workspace (${keyLabel})`, `在独立无项目工作区新建会话 (${keyLabel})`);
	layout.newSession.setAttribute(
		"aria-label",
		sessionFolder ? t(`New session in ${sessionHint}`, `在 ${sessionHint} 新建会话`) : t("New session (no project)", "新建无项目会话"),
	);
}

function renderEnvChip(workspace: Workspace, depths?: Map<string, number>): void {
	const { project, session, projectWorkbench: wb } = workspace;
	const cwd = wb?.cwd ?? session?.meter.workdir ?? project;
	const groupingProject = wb?.project ?? project;
	const newSessionDepths = depths ?? pathDepths(collectVisiblePaths(workspace), 1);
	const noProject = localizePhrase("No project");
	const folderLabel = cwd
		? (groupingProject && groupingProject !== cwd ? `${cwd} · ${t(`Project ${groupingProject}`, `项目 ${groupingProject}`)}` : cwd)
		: noProject;
	const folderName = cwd ? formatPathHint(cwd, newSessionDepths.get(cwd) ?? 1, 34) : noProject;
	layout.folder.textContent = wb?.checkoutRef ? `${folderName} / ${wb.checkoutRef}` : folderName;
	layout.folder.title = wb?.checkoutRef ? `${folderLabel} · ${wb.checkoutRef}` : folderLabel;
	layout.composeEnv.textContent = wb?.checkoutRef
		? `${folderName} · ${wb.checkoutRef}`
		: cwd ? t(`Local · ${folderName}`, `本地 · ${folderName}`) : noProject;
	layout.composeEnv.title = session && wb
		? t(`${folderLabel} · click for Git & worktrees`, `${folderLabel} · 点击打开 Git 与工作树`)
		: cwd
			? t(`${folderLabel} · click to add or switch folder`, `${folderLabel} · 点击添加或切换目录`)
			: t("Add or switch working folder", "添加或切换工作目录");
}

function renderTabs(): void {
	const openTabs = view.tabs;
	const currentId = activeSessionId();
	layout.tabbar.hidden = openTabs.length === 0;
	layout.tabs.setAttribute(
		"aria-label",
		view.project
			? t(`Open task tabs in ${view.project}`, `${view.project} 中已打开的任务标签页`)
			: t("Open task tabs without a project", "无项目任务标签页"),
	);
	const titleCounts = new Map<string, number>();
	for (const tab of openTabs) {
		const shown = displaySessionTitle(tab.id, tab.title);
		titleCounts.set(shown, (titleCounts.get(shown) ?? 0) + 1);
	}
	const depths = pathDepths(openTabs.map((tab) => tab.cwd || tab.project || ""), 1);
	const noProject = localizePhrase("No project");
	const runningLabel = localizePhrase("Running");
	const fragment = document.createDocumentFragment();
	for (const tab of openTabs) {
		const shownTitle = displaySessionTitle(tab.id, tab.title);
		const selected = tab.id === currentId;
		const isRunning = liveRunningIds.has(tab.id);
		const isUnread = !selected && sessionUi.isUnread(tab.id);
		const unit = node("div", undefined, `tab-unit${selected ? " active" : ""}`);
		unit.draggable = true;
		unit.dataset.tabSessionId = tab.id;

		const openBtn = node("button", undefined, "tab-button");
		openBtn.type = "button";
		openBtn.setAttribute("role", "tab");
		openBtn.setAttribute("aria-selected", String(selected));
		openBtn.tabIndex = selected ? 0 : -1;
		const dot = node("span", undefined, isRunning ? "run-dot" : isUnread ? "unread-dot" : "idle-dot");
		dot.setAttribute("aria-hidden", "true");
		const rootHint = tab.cwd || tab.project || "";
		const suffix = (titleCounts.get(shownTitle) ?? 0) > 1 && rootHint
			? ` (${formatPathHint(rootHint, depths.get(rootHint) ?? 1, 18)})`
			: "";
		openBtn.append(dot, node("span", `${shownTitle}${suffix}`, "tab-title"));
		const location = tab.cwd || tab.project || noProject;
		openBtn.title = `${shownTitle}\n${location}${isRunning ? `\n${runningLabel}` : ""}`;
		openBtn.disabled = isNavLocked();
		openBtn.addEventListener("click", () => {
			void openSessionTab(tab.id, "tab");
		});

		const closeBtn = node("button", "×", "quiet icon-button tab-close");
		closeBtn.type = "button";
		const closeLabel = t(`Close ${shownTitle}`, `关闭 ${shownTitle}`);
		closeBtn.setAttribute("aria-label", closeLabel);
		closeBtn.title = closeLabel;
		closeBtn.disabled = isNavLocked();
		closeBtn.addEventListener("click", (event) => {
			event.stopPropagation();
			requestCloseTab(tab.id);
		});

		unit.append(openBtn, closeBtn);
		fragment.append(unit);
	}
	layout.tabs.replaceChildren(fragment);
}

function renderRunningIndicator(): void {
	const count = liveRunningIds.size;
	layout.runningTasks.hidden = count === 0;
	layout.runningTasksLabel.textContent = t(`${count} running`, `${count} 运行中`);
	layout.runningTasks.title = count === 1
		? t("1 task running", "1 个任务运行中")
		: t(`${count} tasks running`, `${count} 个任务运行中`);
	if (layout.runsDialog.open) renderRunsDialogBody();
}

function findSessionSummary(id: string): RecentSession | null {
	for (const tab of view.tabs) if (tab.id === id) return tab;
	for (const item of view.recent) if (item.id === id) return item;
	for (const group of view.projectGroups) {
		for (const item of group.sessions) if (item.id === id) return item;
	}
	if (view.session?.meter.sessionId === id) {
		return {
			id,
			title: view.session.title,
			project: view.projectWorkbench?.project ?? view.project,
			cwd: view.projectWorkbench?.cwd ?? view.session.meter.workdir,
			updated: Math.floor(Date.now() / 1000),
		};
	}
	return null;
}

function renderRunsDialogBody(): void {
	const ids = [...liveRunningIds];
	if (!ids.length) {
		layout.runsBody.replaceChildren(node("p", localizePhrase("No tasks are currently running."), "aside-copy"));
		return;
	}
	const fragment = document.createDocumentFragment();
	for (const id of ids) {
		const summary = findSessionSummary(id);
		const row = node("div", undefined, "run-row");
		const info = node("div", undefined, "run-row-info");
		const title = summary ? displaySessionTitle(id, summary.title) : id;
		const location = summary?.cwd || summary?.project || localizePhrase("No project");
		const livePhase = id === activeSessionId()
			? (layout.phase.textContent ?? localizePhrase("Running"))
			: localizePhrase(runningPhases.get(id) ?? "Running");
		info.append(
			node("span", title, "run-row-title"),
			node("span", `${livePhase} · ${location}`, "run-row-meta"),
		);
		const actions = node("div", undefined, "run-row-actions");
		const openBtn = node("button", localizePhrase("Open"), "outline");
		openBtn.type = "button";
		openBtn.disabled = isNavLocked();
		openBtn.addEventListener("click", () => {
			closeModalDialog(layout.runsDialog);
			void openSessionTab(id, "prompt");
		});
		const stopBtn = node("button", localizePhrase("Stop"), "stop");
		stopBtn.type = "button";
		stopBtn.addEventListener("click", () => {
			void stopSession(id);
		});
		actions.append(openBtn, stopBtn);
		row.append(info, actions);
		fragment.append(row);
	}
	layout.runsBody.replaceChildren(fragment);
}

function openModalDialog(dialog: HTMLDialogElement): void {
	if (!dialog.open) {
		dialogOrigin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		dialog.showModal();
	}
}

function closeModalDialog(dialog: HTMLDialogElement): void {
	if (dialog.open) dialog.close();
	if (dialogOrigin?.isConnected && dialogOrigin.getClientRects().length > 0) {
		dialogOrigin.focus({ preventScroll: true });
	}
	dialogOrigin = null;
}

async function openFullToolLog(outputFile: string, trigger: HTMLButtonElement): Promise<void> {
	const sessionId = activeSessionId();
	if (!sessionId) return;
	const seq = ++toolLogSeq;
	toolLogText = "";
	toolLogOrigin = trigger;
	layout.toolLogOrigin.textContent = `Session ${sessionId} · log/outputs/${outputFile}`;
	layout.toolLogStatus.textContent = "Loading saved log…";
	layout.toolLogContent.textContent = "";
	layout.toolLogCopy.textContent = localizePhrase("Copy log");
	layout.toolLogCopy.disabled = true;
	if (!layout.toolLogDialog.open) layout.toolLogDialog.showModal();
	layout.toolLogContent.focus({ preventScroll: true });
	try {
		const log = await request(() => api.toolOutput(sessionId, outputFile));
		if (seq !== toolLogSeq || activeSessionId() !== sessionId || !layout.toolLogDialog.open) return;
		toolLogText = log.text;
		layout.toolLogOrigin.textContent = `Session ${log.sessionId} · log/outputs/${log.file}`;
		const byteLabel = `${number.format(log.bytes)} bytes`;
		layout.toolLogStatus.textContent = log.truncated ? `${byteLabel} · Display capped at 10 MB` : byteLabel;
		layout.toolLogContent.textContent = log.text || "No output.";
		layout.toolLogCopy.disabled = false;
	} catch (error) {
		if (seq !== toolLogSeq || !layout.toolLogDialog.open) return;
		layout.toolLogStatus.textContent = "Unavailable";
		layout.toolLogContent.textContent = message(error);
		layout.toolLogCopy.disabled = true;
	}
}

function requestCloseTab(id: string): void {
	if (isNavLocked()) return;
	if (!liveRunningIds.has(id)) {
		void change(() => api.closeTab(id), "tab");
		return;
	}
	pendingCloseTabId = id;
	const summary = findSessionSummary(id);
	const title = summary ? displaySessionTitle(id, summary.title) : id;
	layout.closeTabCopy.textContent = `“${title}” is still running. Keep it running in the background (reopen from the sidebar or running indicator), or stop it and close the tab.`;
	openModalDialog(layout.closeTabDialog);
	layout.closeTabKeep.focus();
}

function focusActiveTab(): void {
	const selected = layout.tabs.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
	if (selected) {
		selected.focus({ preventScroll: true });
		selected.closest(".tab-unit")?.scrollIntoView({ block: "nearest", inline: "nearest" });
	} else if (view.session) {
		layout.prompt.focus();
	}
}

function renderEmptyState(): void {
	layout.emptyTitle.textContent = localizePhrase(view.session !== null ? "What are you working on?" : "Start a conversation");
}

function render(next: Workspace) {
	const boundWindowId = next.windowId ?? "main";
	sessionUi.bindWindow(boundWindowId);
	quoteStore.bindWindow(boundWindowId);
	const previousId = activeSessionId();
	const nextId = next.session?.meter.sessionId ?? null;
	const changedSession = previousId !== nextId;
	const changedFolder = view.project !== next.project;
	const trustChanged = view.projectTrust !== next.projectTrust;
	if (changedSession && previousId) {
		captureCurrentSessionState();
		document.querySelector<HTMLDialogElement>("dialog#image-lightbox[open]")?.close();
	}

	view = next;
	revision = Math.max(revision, next.revision);
	liveRunningIds = new Set(next.runningSessionIds);
	for (const id of [...runningPhases.keys()]) {
		if (!liveRunningIds.has(id)) runningPhases.delete(id);
	}
	running = next.running !== null;
	stopping = next.running?.stopping ?? false;
	if (nextId) {
		sessionUi.markUnread(nextId, false);
		if (next.running) runningPhases.set(nextId, next.running.phase);
	}
	sessionUi.syncMru(next.tabs.map((tab) => tab.id), nextId);

	const { project, session, projectWorkbench: wb } = next;
	const cwd = wb?.cwd ?? session?.meter.workdir ?? project;
	const newSessionDepths = pathDepths(collectVisiblePaths(next), 1);

	renderNewSessionMeta(next, newSessionDepths);
	if (session && nextId) {
		if (session.title && session.title !== "New session") {
			inferredTitles.delete(nextId);
		} else {
			const firstUser = session.entries.find((entry) => entry.kind === "user");
			if (firstUser?.kind === "user") rememberSessionTitle(nextId, firstUser.text);
		}
	}
	const resolvedTitle = session && nextId
		? displaySessionTitle(nextId, session.title)
		: (cwd ? pathBasename(cwd) : localizePhrase("Sessions"));
	layout.title.textContent = resolvedTitle;
	layout.title.title = layout.title.textContent;
	renderEnvChip(next, newSessionDepths);
	layout.copy.textContent = localizePhrase("Copy resume command");

	projectRail.render(next, { busy: isNavLocked() });
	renderTabs();
	renderRunningIndicator();
	attention.setTitles([
		...next.recent.map((r) => ({ id: r.id, title: r.title })),
		...next.tabs.map((t) => ({ id: t.id, title: t.title })),
		...(session ? [{ id: session.meter.sessionId, title: session.title }] : []),
	]);
	attention.syncRunning(liveRunningIds, runningPhases);
	attention.setViewportFocus(nextId, document.hasFocus());
	renderAttentionUi();
	sessionLibrary.sync(next);

	const focused = document.activeElement;
	const focusedTrace = !changedSession && layout.timeline.contains(focused)
		? focused?.closest<HTMLDetailsElement>("details[data-trace]") : null;
	const focusKey = focusedTrace?.dataset.trace;
	const savedState = nextId ? sessionUi.peek(nextId) : null;
	const follow = changedSession ? (savedState ? savedState.followBottom : true) : isAtEnd();
	const previousScrollTop = layout.scroll.scrollTop;

	if (changedSession) conversationFind.setSession(nextId);
	const timelineMeta: TimelineSnapshotMeta | null = session && nextId ? {
		sessionId: nextId,
		entries: session.entries,
		activeIndex: next.running?.deltaIndex ?? null,
		running: next.running !== null,
		retryFailureId: session.retryFailureId,
		externalLocked: false,
	} : null;
	const cachedEntries = timelineCache.prepare({
		timeline: layout.timeline,
		next: timelineMeta,
		openTabIds: next.tabs.map((tab) => tab.id),
	});
	let entries: readonly HTMLElement[];
	if (cachedEntries !== null) {
		entries = cachedEntries;
		tools.reset(nextId ?? undefined);
	} else {
		tools.reset(nextId ?? undefined);
		tools.ungroup(layout.timeline);
		const lastEntry = session?.entries.at(-1);
		const renderedRows = renderMessageTimeline({
			timeline: layout.timeline,
			entries: session?.entries ?? [],
			activeIndex: next.running?.deltaIndex ?? null,
			changedSession,
			actions: messageActions(),
			renderEntry: (entry, streaming) => session && !next.running && entry === lastEntry && entry.kind === "failure"
				? activity.failure(entry.text, true, session.retryFailureId ? () => void retryReply(session) : undefined)
				: renderEntry(entry, streaming),
		});
		renderedRows.forEach((row, index) => {
			row.dataset.entryIndex = String(index);
			const entry = session?.entries[index];
			if (entry && (entry.kind === "user" || entry.kind === "assistant")) {
				row.dataset.entryFingerprint = fingerprintSourceText(entry.kind, entry.text);
			}
		});
		tools.group(renderedRows);
		markIntermediateAssistantRows(layout.timeline);
		entries = renderedRows;
		timelineCache.commit(timelineMeta, entries);
	}
	liveEntryCount = entries.length;
	attemptEntries = (next.running?.attemptIndices ?? []).flatMap((index) => {
		const entry = entries[index];
		return entry ? [{ node: entry, entryIndex: index }] : [];
	});
	activeDelta = null;
	activeTool = next.running
		? (entries.findLast((entry): entry is HTMLDetailsElement =>
			entry instanceof HTMLDetailsElement && entry.querySelector(".tool-state")?.textContent === "Running") ?? null)
		: null;
	const index = next.running?.deltaIndex;
	if (typeof index === "number") {
		const role = session?.entries[index]?.kind;
		const text = entries[index]?.lastElementChild?.firstChild;
		if (role === "assistant" && text instanceof Text) activeDelta = { role, text };
	}

	layout.empty.hidden = Boolean(session?.entries.length);
	renderEmptyState();
	if (changedSession) {
		lastIdleEscAt = 0;
		cancelHeldSend();
		if (editingFollowUp && editingFollowUp.sessionId !== nextId) {
			cancelEditingFollowUp(false);
		}
	}
	if (running) lastIdleEscAt = 0;
	// Unified single composer: always visible, gated cleanly by active session mode.
	layout.form.hidden = false;
	layout.form.dataset.mode = session ? "session" : "pre-session";
	layout.form.classList.toggle("is-pre-session", session === null);
	element("draft-warning", HTMLElement).hidden = !session?.draftError;
	element("draft-warning-text", HTMLElement).textContent = session?.draftError ?? "";
	layout.meterEmpty.hidden = session !== null;
	layout.meterData.hidden = session === null;
	layout.runtime.hidden = session === null;
	layout.handoff.hidden = session === null;
	panels.showSession(session !== null);
	previewPanel.setSession(nextId);
	userShellFeed.setSession(nextId);
	webPreviewPanel.setSession(nextId);
	contextDrawer.setSession(nextId, session?.meter ?? null);
	if (!changedSession) conversationFind.setSession(nextId);
	if (session) renderMeter(session.meter, session.elapsedSeconds);
	else {
		modelPicker.updateDefaultConnection(next.defaultConnection ?? null);
		editor.setImageMaxBytes(next.defaultConnection?.imageMaxBytes);
	}

	const hasWorkbench = Boolean(wb);
	views.hidden = !session && !hasWorkbench;
	layout.toggle.hidden = !session;
	layout.viewFiles.hidden = !hasWorkbench;
	layout.viewInstructions.hidden = !hasWorkbench;
	layout.viewGit.hidden = !hasWorkbench;
	layout.viewReview.hidden = !session;
	layout.viewTerminal.hidden = !session && !hasWorkbench;
	layout.viewWebPreview.hidden = !session;
	layout.viewOpenEditor.hidden = !hasWorkbench;
	void syncSidebarPlanLimits(false);
	settings.syncPlanLimits(currentPlanLimitsContext());

	let desiredView = activeViewId;
	if (changedSession || changedFolder) {
		desiredView = savedState?.activeViewId ?? "scroll";
		terminalDrawerOpen = Boolean(session && savedState?.terminalOpen);
		hideSelectionQuoteBar();
		if (layout.toolLogDialog.open) layout.toolLogDialog.close();
	} else if (!session) {
		terminalDrawerOpen = false;
	}
	if (!hasWorkbench && (desiredView === "project-files-panel" || desiredView === "project-instructions-panel" || desiredView === "git-workbench-panel")) desiredView = "scroll";
	if (!session && (desiredView === "turn-review" || desiredView === "web-preview-panel")) desiredView = "scroll";
	selectView(desiredView, changedSession || changedFolder);
	syncTerminalDrawerUi();

	external.select(nextId);
	historyActions.sync({ sessionId: nextId, running, externalLocked: external.locked, timeline: layout.timeline, entryNodes: entries });
	if (changedSession) {
		editingQuoteSource = false;
		composerPopup.hide();
		modelPicker.close(false);
	}
	if (changedSession || trustChanged) void refreshSlashCommands(nextId);
	editor.select(nextId, session?.draft);
	if (nextId === null) {
		editor.setPersistSuspended(true);
		if (changedSession) startDraftHydratedFor = null;
		hydrateStartDraft(next.windowId);
	} else {
		if (changedSession && savedState?.promptSelection) {
			editor.restoreSelection(savedState.promptSelection);
		}
		draftQuotes().reconcile(nextId, editor.text);
	}
	renderQuotePills();

	if (next.running) phase(next.running.phase);
	else ready();
	showFollowUps(nextId ? (next.followUps ?? []) : []);
	syncControls();
	if (changedSession && terminalDrawerOpen && session) {
		workbench.activateTerminal(false);
	}
	syncWorkbenches(trustChanged);

	if (changedSession) {
		if (!savedState || savedState.followBottom) scrollToEnd();
		else setScrollTopProgrammatically(savedState.scrollTop);
	} else if (follow) {
		scrollToEnd();
	} else {
		setScrollTopProgrammatically(previousScrollTop);
	}

	if (focusKey) {
		const trace = layout.timeline.querySelector(`details[data-trace="${focusKey}"]`);
		const hiddenGroup = trace?.parentElement?.closest(".tool-group:not([open])");
		const target = hiddenGroup ?? trace;
		const selector = !hiddenGroup && focused?.matches(".tool-input") ? ".tool-input"
			: !hiddenGroup && focused?.matches(".tool-output") ? ".tool-output" : ":scope > summary";
		target?.querySelector<HTMLElement>(selector)?.focus();
	}
}

function renderMeter(meter: Meter, elapsed: number) {
	const n = (value: number) => number.format(value);
	const hasWindow = meter.contextWindow !== null && meter.contextWindow > 0;
	layout.context.textContent = hasWindow
		? `${n(meter.lastContextTokens)} / ${n(meter.contextWindow ?? 0)}`
		: n(meter.lastContextTokens);
	layout.contextBar.hidden = !hasWindow;
	layout.contextBar.max = Math.max(1, meter.contextWindow ?? 1);
	layout.contextBar.value = meter.lastContextTokens;
	const cost = meter.costKnown === true && typeof meter.costUsd === "number" && Number.isFinite(meter.costUsd) && meter.costUsd >= 0
		? currency.format(meter.costUsd)
		: localizePhrase("Unknown");
	modelPicker.updateMeter(meter);
	editor.setImageMaxBytes(meter.imageMaxBytes);
	layout.quickContext.textContent = hasWindow
		? t(`Context ${layout.context.textContent}`, `上下文 ${layout.context.textContent}`)
		: t(`Context ${n(meter.lastContextTokens)} tokens`, `上下文 ${n(meter.lastContextTokens)} tokens`);
	layout.quickCost.textContent = t(`Est. cost ${cost}`, `预估费用 ${cost}`);
	layout.quickBash.textContent = `Bash ${meter.sandboxMode}`;
	const contextRatio = hasWindow ? meter.lastContextTokens / (meter.contextWindow ?? 1) : 0;
	const pressure = contextRatio >= 0.9 ? "high" : contextRatio >= 0.8 ? "warn" : "";
	layout.composeMeter.dataset.pressure = pressure;
	layout.composeMeterSummary.textContent = pressure
		? t(`Usage · ${Math.min(100, Math.round(contextRatio * 100))}% context`, `用量 · 上下文 ${Math.min(100, Math.round(contextRatio * 100))}%`)
		: t("Usage", "用量");
	readings(layout.usage, [
		["Input tokens", n(meter.inputTokens)],
		["Cached input", n(meter.cachedTokens)],
		["Output tokens", n(meter.outputTokens)],
		["Estimated cost", cost],
		["Model turns", n(meter.turn)],
		["Elapsed", elapsed < 60 ? `${Math.floor(elapsed)}s` : `${Math.floor(elapsed / 60)}m ${Math.floor(elapsed % 60)}s`],
	]);
	readings(layout.readings, [
		["Model", meter.model],
		["Provider", meter.provider],
		["Bash sandbox", meter.sandboxMode],
	]);
	contextDrawer.updateMeter(meter);
}

function readings(target: HTMLElement, pairs: readonly (readonly [string, string])[]) {
	target.replaceChildren(...pairs.map(([name, value]) => {
		const row = node("div");
		row.append(node("dt", name), node("dd", value));
		return row;
	}));
}

function messageActions(): MessageActions {
	return {
		copy: (text) => api.copyCode(text),
		preview: (session, path) => api.projectPreview(session, path),
		loadImage: (session, path) => api.artifactImage(session, path),
		...(api.renewArtifactImage ? { renewImage: api.renewArtifactImage } : {}),
		openDocument: (session, path, label, line) => previewPanel.open(session, path, label, line),
		isCurrentSession: (session) => activeSessionId() === session,
		session: activeSessionId() ?? undefined,
	};
}

let streamedFindRaf: number | null = null;
function scheduleStreamedFindNotify(): void {
	if (streamedFindRaf !== null) return;
	streamedFindRaf = requestAnimationFrame(() => {
		streamedFindRaf = null;
		conversationFind.notifyTimelineChanged({ streamed: true });
	});
}
function flushStreamedFindNotify(): void {
	if (streamedFindRaf === null) return;
	cancelAnimationFrame(streamedFindRaf);
	streamedFindRaf = null;
	conversationFind.notifyTimelineChanged({ streamed: true });
}

function finishDelta(): void {
	flushStreamedFindNotify();
	const body = activeDelta?.text.parentElement;
	if (body && activeDelta?.role === "assistant") {
		assistantContent(body, activeDelta.text.data, messageActions());
		const article = body.closest<HTMLElement>("article.message");
		if (article) article.dataset.entryFingerprint = fingerprintSourceText("assistant", activeDelta.text.data);
	}
	activeDelta = null;
}

function createMessageHeader(role: "user" | "assistant"): HTMLElement {
	const bar = node("div", undefined, "message-bar");
	bar.append(node("span", role === "assistant" ? "FreeHandTS" : localizePhrase("You"), "message-role"));
	const quoteBtn = node("button", localizePhrase("Quote"), "message-quote");
	quoteBtn.type = "button";
	quoteBtn.title = localizePhrase("Quote selected text or message to draft");
	quoteBtn.setAttribute("aria-label", localizePhrase(role === "assistant" ? "Quote reply to draft" : "Quote question to draft"));
	bar.append(quoteBtn);
	return bar;
}

function markIntermediateAssistantRows(timeline: HTMLElement): void {
	const children = Array.from(timeline.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
	for (let i = 0; i < children.length; i += 1) {
		const el = children[i]!;
		if (!el.matches("article.message.assistant")) continue;
		let followedByMoreTurnWork = false;
		for (let j = i + 1; j < children.length; j += 1) {
			const next = children[j]!;
			if (next.matches("article.message.user")) break;
			if (next.matches(".tool, .tool-group, article.message.assistant")) {
				followedByMoreTurnWork = true;
				break;
			}
		}
		if (followedByMoreTurnWork) el.dataset.intermediate = "true";
		else delete el.dataset.intermediate;
	}
}

function renderUserImages(sessionId: string | undefined, images: readonly SessionImageRef[]): HTMLElement {
	const strip = node("div", undefined, "user-images");
	strip.setAttribute("aria-label", t("Attached images", "附加的图片"));
	if (!sessionId) return strip;

	const current = () => activeSessionId() === sessionId;
	const items = images.map((ref) => {
		const cached = ref.kind === "draft" ? editor.cachedImagePreview(ref.hash) : undefined;
		const load = createImageLoader(async () => {
			if (!current()) throw new Error("Session changed.");
			const reply = await api.sessionImage(sessionId, ref);
			if (!reply.ok) throw new Error(reply.error);
			return reply.data.dataUrl;
		}, cached ?? undefined);
		return { label: ref.name, ...(ref.kind === "stored" ? { displayPath: ref.file } : {}), load };
	});
	items.forEach((item, index) => {
		const trigger = document.createElement("button");
		trigger.type = "button";
		trigger.className = "user-image-trigger";
		trigger.setAttribute("aria-label", `Open image: ${item.label}`);
		trigger.title = `Open image: ${item.label}`;
		bindImageThumbnail(trigger, item.label, "user", item.load, current);
		trigger.addEventListener("click", () => {
			if (current()) openImageLightbox({ images: items, initialIndex: index, returnFocusTo: trigger });
		});
		strip.append(trigger);
	});

	return strip;
}

const IMAGE_ONLY_USER_TEXT = "(see the image)";

function renderUserFilePills(
	files: readonly Extract<ComposerFileAttachment, { readonly kind: "path" }>[],
): HTMLElement {
	const strip = node("div", undefined, "user-files");
	strip.setAttribute("aria-label", t("Attached files", "附加的文件"));
	for (const file of files) {
		const pill = node("span", undefined, "user-file-pill");
		pill.title = file.path;
		pill.dataset.filePath = file.path;
		const ext = fileExtensionLabel(file.name);
		if (ext) {
			pill.append(node("span", ext, "user-file-badge"));
		}
		pill.append(node("span", file.name, "user-file-name"));
		strip.append(pill);
	}
	return strip;
}

function renderEntry(entry: Entry, streaming = false, actions = messageActions()): HTMLElement {
	switch (entry.kind) {
		case "assistant": {
			const message = node("article", undefined, "message assistant");
			message.dataset.entryRole = "assistant";
			message.dataset.entryFingerprint = fingerprintSourceText("assistant", entry.text);
			message.tabIndex = -1;
			const body = node("div", undefined, "message-text");
			assistantContent(body, entry.text, actions, streaming);
			message.append(node("h2", "FreeHandTS", "sr-only"), createMessageHeader("assistant"), body);
			return message;
		}
		case "user": {
			const { text: cleanedText, files } = splitMessageFiles(entry.text, entry.filePaths);
			const hasImages = Boolean(entry.images?.length);
			const hasFiles = files.length > 0;
			const hasAttachments = hasImages || hasFiles;
			const visibleText = hasImages && entry.text === IMAGE_ONLY_USER_TEXT ? "" : cleanedText;
			const message = node("article", undefined, hasAttachments ? "message user has-attachments" : "message user");
			message.dataset.entryRole = "user";
			message.dataset.entryFingerprint = fingerprintSourceText("user", visibleText);
			message.tabIndex = -1;
			message.append(node("h2", localizePhrase("You"), "sr-only"), createMessageHeader("user"));
			if (hasAttachments) {
				const attachments = node("div", undefined, "user-attachments");
				attachments.dataset.findIgnore = "true";
				if (entry.images?.length) {
					attachments.append(renderUserImages(actions.session, entry.images));
				}
				if (hasFiles) {
					attachments.append(renderUserFilePills(files));
				}
				message.append(attachments);
			}
			if (visibleText || !hasAttachments) {
				const body = node("div", visibleText, "message-text");
				if (/^ {0,3}>/m.test(visibleText)) renderSafeMarkdown(body, visibleText, actions);
				message.append(body);
			}
			return message;
		}
		case "reasoning": {
			const hidden = node("div", undefined, "reasoning-hidden");
			hidden.hidden = true;
			hidden.setAttribute("aria-hidden", "true");
			hidden.dataset.findIgnore = "true";
			return hidden;
		}
		case "tool":
			return tools.row(entry);
		case "note":
			return node("p", entry.text, "note");
		case "failure":
			return activity.failure(entry.text);
	}
}

function renderQuotePills(): void {
	const sessionId = activeSessionId();
	const quotes = sessionId ? orderQuotesByDraft(draftQuotes().list(sessionId), editor.text) : [];
	if (!quotes.length) {
		editingQuoteSource = false;
		editor.foldPrefix("");
		layout.composerQuotes.replaceChildren();
		layout.composerQuotes.hidden = true;
		return;
	}
	const prefix = leadingQuotePrefix(editor.text, quotes);
	if (!prefix) editingQuoteSource = false;
	editor.foldPrefix(editingQuoteSource ? "" : prefix);
	const fragment = document.createDocumentFragment();
	for (const quote of quotes) {
		const pill = node("div", undefined, "quote-pill");
		pill.dataset.quoteId = quote.id;
		const label = localizePhrase(quote.role === "assistant" ? "Quoted reply" : "Quoted question");
		const jumpBtn = node("button", label, "quote-pill-label quote-pill-jump");
		jumpBtn.type = "button";
		jumpBtn.title = localizePhrase("Jump to original message");
		jumpBtn.addEventListener("click", () => jumpToQuotedEntry(quote));
		const removeBtn = node("button", "×", "quiet icon-button quote-pill-remove");
		removeBtn.type = "button";
		removeBtn.setAttribute("aria-label", localizePhrase("Remove quote"));
		removeBtn.title = localizePhrase("Remove quote from draft");
		removeBtn.addEventListener("click", () => removeQuotedDraft(quote));
		pill.append(jumpBtn);
		if (prefix && quote === quotes[0]) {
			const edit = node("button", localizePhrase(editingQuoteSource ? "Hide Markdown" : "Edit Markdown"), "quiet quote-source-toggle");
			edit.type = "button";
			edit.addEventListener("click", () => {
				editingQuoteSource = !editingQuoteSource;
				composerPopup.hide();
				renderQuotePills();
				layout.prompt.focus();
			});
			pill.append(edit);
		}
		pill.append(removeBtn);
		if (!editingQuoteSource) {
			const preview = node("div", undefined, "quote-pill-preview");
			renderSafeMarkdown(preview, quote.excerpt);
			pill.append(preview);
		}
		fragment.append(pill);
	}
	layout.composerQuotes.replaceChildren(fragment);
	layout.composerQuotes.hidden = false;
}

function insertQuotedExcerpt(
	entryIndex: number,
	role: "user" | "assistant",
	rawExcerpt: string,
	sourceFingerprint?: string,
): boolean {
	const sessionId = activeSessionId();
	if (!sessionId || !editor.canInsert(sessionId)) return false;
	const excerpt = normalizeExcerpt(rawExcerpt);
	const blockText = formatQuoteBlock(role, excerpt);
	if (!blockText) return false;
	const existingBlocks = draftQuotes().list(sessionId).map((item) => item.blockText);
	const { text, caret } = insertQuoteIntoDraft(editor.text, blockText, existingBlocks);
	if (!editor.replaceFullDraftText(text, caret, sessionId)) return false;
	const origin: DraftQuoteOrigin = {
		id: crypto.randomUUID(),
		sessionId,
		entryIndex,
		role,
		excerpt,
		blockText,
		...(sourceFingerprint ? { sourceFingerprint } : {}),
	};
	draftQuotes().add(origin);
	renderQuotePills();
	window.getSelection()?.removeAllRanges();
	hideSelectionQuoteBar();
	notice();
	return true;
}

function removeQuotedDraft(quote: DraftQuoteOrigin): void {
	const sessionId = activeSessionId();
	if (!sessionId || quote.sessionId !== sessionId) return;
	const ordered = orderQuotesByDraft(draftQuotes().list(sessionId), editor.text);
	let occurrence = 0;
	for (const item of ordered) {
		if (item.id === quote.id) break;
		if (item.blockText === quote.blockText) occurrence += 1;
	}
	draftQuotes().remove(sessionId, quote.id);
	let nextText = removeQuoteFromDraft(editor.text, quote.blockText, occurrence);
	const remainingBlocks = draftQuotes().list(sessionId).map((item) => item.blockText).join("\n\n");
	if (remainingBlocks && nextText === remainingBlocks) nextText += "\n\n";
	if (nextText !== editor.text) {
		editor.replaceFullDraftText(nextText, nextText.length, sessionId);
	}
	renderQuotePills();
	layout.prompt.focus();
}

function jumpToQuotedEntry(quote: DraftQuoteOrigin): void {
	const sessionId = activeSessionId();
	if (!sessionId || quote.sessionId !== sessionId) return;
	if (layout.scroll.hidden) selectView("scroll");
	const articles = Array.from(layout.timeline.querySelectorAll<HTMLElement>("article.message[data-entry-role]"));
	const candidates: QuotedEntryCandidate[] = [];
	const byIndex = new Map<number, HTMLElement>();
	for (const article of articles) {
		const index = Number(article.dataset.entryIndex);
		if (!Number.isInteger(index)) continue;
		const role = article.dataset.entryRole === "assistant" ? "assistant" : "user";
		const body = article.querySelector<HTMLElement>(".message-text");
		const visibleText = body?.innerText || body?.textContent || "";
		const fingerprint = article.dataset.entryFingerprint || fingerprintSourceText(role, visibleText);
		candidates.push({ index, role, fingerprint, visibleText });
		byIndex.set(index, article);
	}
	const matched = resolveQuotedEntry(quote, candidates);
	const target = matched ? byIndex.get(matched.index) : undefined;
	if (!target) {
		notice("Original message is no longer available; the quoted text remains in your draft.");
		return;
	}
	notice();
	target.scrollIntoView({ block: "center", behavior: "auto" });
	target.classList.remove("flash");
	void target.offsetWidth;
	target.classList.add("flash");
	target.focus({ preventScroll: true });
}

function hideSelectionQuoteBar(): void {
	selectionQuoteTarget = null;
	layout.selectionQuoteBar.hidden = true;
}

function syncSelectionQuoteBar(): void {
	const sessionId = activeSessionId();
	if (!sessionId || layout.scroll.hidden || layout.prompt.readOnly) {
		hideSelectionQuoteBar();
		return;
	}
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
		hideSelectionQuoteBar();
		return;
	}
	const range = selection.getRangeAt(0);
	const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
	const article = startEl?.closest<HTMLElement>("article.message[data-entry-role]");
	const body = article?.querySelector<HTMLElement>(".message-text");
	if (!article || !body) {
		hideSelectionQuoteBar();
		return;
	}
	const source = messageSource(body);
	const result = extractMessageSelection(body, layout.timeline, selection, source);
	if (result.kind !== "selected") {
		hideSelectionQuoteBar();
		return;
	}
	const entryIndex = Number(article.dataset.entryIndex);
	const role = article.dataset.entryRole === "assistant" ? "assistant" : "user";
	if (!Number.isInteger(entryIndex)) {
		hideSelectionQuoteBar();
		return;
	}
	selectionQuoteTarget = {
		entryIndex,
		role,
		text: result.text,
		sourceFingerprint: article.dataset.entryFingerprint || fingerprintSourceText(role, source),
	};
	layout.selectionQuoteBar.hidden = false;
}

function quoteFromArticle(article: HTMLElement): void {
	const body = article.querySelector<HTMLElement>(".message-text");
	const entryIndex = Number(article.dataset.entryIndex);
	const role = article.dataset.entryRole === "assistant" ? "assistant" : "user";
	if (!body || !Number.isInteger(entryIndex)) return;
	const source = messageSource(body);
	const selected = extractMessageSelection(body, layout.timeline, window.getSelection(), source);
	if (selected.kind === "outside") {
		notice("Select text within a single message to quote it.");
		return;
	}
	const text = selected.kind === "selected" ? selected.text : source;
	const sourceFingerprint = article.dataset.entryFingerprint || fingerprintSourceText(role, source);
	insertQuotedExcerpt(entryIndex, role, text, sourceFingerprint);
}

function applyBackgroundUpdate(sessionId: string, received: number, update: DesktopUpdate["change"]): void {
	revision = Math.max(revision, received);
	if (update.kind === "title") {
		if (update.view && update.view.project === view.project) {
			const incoming = update.view;
			view = {
				...view,
				revision: Math.max(view.revision, incoming.revision),
				projects: incoming.projects,
				projectGroups: incoming.projectGroups,
				recent: incoming.recent,
				tabs: incoming.tabs,
			};
		}
		renderNavChrome();
		return;
	}
	if (update.kind === "settled") {
		liveRunningIds.delete(sessionId);
		runningPhases.delete(sessionId);
		attention.recordSettled(sessionId, { error: update.error, stopped: update.stopped });
		if (!update.stopped) sessionUi.markUnread(sessionId, true);
		if (update.view && update.view.project === view.project && (update.view.session?.meter.sessionId ?? null) === activeSessionId()) {
			const incoming = update.view;
			view = {
				...view,
				revision: Math.max(view.revision, incoming.revision),
				projects: incoming.projects,
				projectGroups: incoming.projectGroups,
				recent: incoming.recent,
				tabs: incoming.tabs,
				runningSessionIds: incoming.runningSessionIds,
			};
			liveRunningIds = new Set(incoming.runningSessionIds);
		}
		renderNavChrome();
		attention.syncRunning(liveRunningIds, runningPhases);
		renderAttentionUi();
		return;
	}
	// Only active run lifecycle events mark a background session as working;
	// non-running events like follow-ups([]) or suggestions must never overwrite blocked/done states.
	const isRunEvent =
		update.kind === "phase" ||
		update.kind === "entry" ||
		update.kind === "delta" ||
		update.kind === "reset-delta" ||
		update.kind === "tool-result";
	if (!isRunEvent) return;
	const added = !liveRunningIds.has(sessionId);
	liveRunningIds.add(sessionId);
	let titleChanged = false;
	if (update.kind === "entry" && update.entry.kind === "user") {
		titleChanged = rememberSessionTitle(sessionId, update.entry.text);
	}
	if (update.kind === "phase") {
		runningPhases.set(sessionId, update.text);
		attention.syncRunning(liveRunningIds, runningPhases);
		if (layout.runsDialog.open) renderRunsDialogBody();
	}
	if (added || titleChanged) {
		renderNavChrome();
		attention.syncRunning(liveRunningIds, runningPhases);
		renderAttentionUi();
	}
}

function flushBufferedUpdates(): void {
	const resync = pendingResync;
	pendingResync = null;
	if (resync) applySseResync(resync);
	for (const update of buffered.splice(0)) onUpdate(update);
}

function applySseResync(payload: SseResyncEvent) {
	if (isNavLocked()) {
		pendingResync = payload;
		buffered.length = 0;
		return;
	}
	const next = payload.view;
	if (!next) {
		void change(() => api.view());
		return;
	}
	if (payload.resetRevision) {
		revision = next.revision;
	} else if (next.revision < revision) {
		return;
	}
	timelineCache.invalidate(activeSessionId());
	render(next);
	contextDrawer.refreshIfOpen();
}

function onUpdate(payload: DesktopUpdate) {
	if (isNavLocked()) {
		buffered.push(payload);
		return;
	}
	const activeId = activeSessionId();
	const routing = routeDesktopUpdate({
		updateRevision: payload.revision,
		currentRevision: revision,
		updateSessionId: payload.sessionId,
		activeSessionId: activeId,
	});
	if (routing === "ignore-stale") return;
	if (routing === "apply-background") {
		if (payload.sessionId) applyBackgroundUpdate(payload.sessionId, payload.revision, payload.change);
		return;
	}

	revision = payload.revision;
	const update = payload.change;
	if (update.kind === "settled") {
		running = false;
		stopping = false;
		if (activeId) {
			liveRunningIds.delete(activeId);
			runningPhases.delete(activeId);
			attention.recordSettled(activeId, { error: update.error, stopped: update.stopped });
		}
		if (update.view && (payload.sessionId === null || update.view.session?.meter.sessionId === activeId)) {
			render(update.view);
		} else {
			finishDelta();
			ready();
			renderNavChrome();
			syncControls();
		}
		contextDrawer.refreshIfOpen();
		if (update.error && !update.view) notice(update.error);
		if (document.activeElement === document.body && !hasTextSelection(layout.timeline)) layout.prompt.focus();
		return;
	}
	if (update.kind === "follow-ups") {
		view = { ...view, followUps: update.items };
		showFollowUps(update.items);
		return;
	}
	if (update.kind === "title") {
		if (update.view) {
			const incoming = update.view;
			view = {
				...view,
				revision: Math.max(view.revision, incoming.revision),
				projects: incoming.projects,
				projectGroups: incoming.projectGroups,
				recent: incoming.recent,
				tabs: incoming.tabs,
				...(view.session && incoming.session && view.session.meter.sessionId === incoming.session.meter.sessionId
					? { session: { ...view.session, title: incoming.session.title } }
					: {}),
			};
		}
		renderNavChrome();
		return;
	}
	if (update.kind === "suggestion") {
		if (payload.sessionId) suggestionGhost.receive(payload.sessionId, update.suggestion);
		return;
	}
	if (!running) {
		if (activeId) {
			beginTurn(activeId);
			syncControls();
		} else {
			return;
		}
	}
	const follow = isAtEnd();
	switch (update.kind) {
		case "phase":
			if (activeId) runningPhases.set(activeId, update.text);
			if (!stopping) phase(update.text);
			if (update.text === "Waiting for model") {
				finishDelta();
				attemptEntries = [];
			}
			break;
		case "entry": {
			if (update.entry.kind === "reasoning") break;
			timelineCache.invalidate(activeId);
			finishDelta();
			layout.empty.hidden = true;
			const entryIndex = liveEntryCount++;
			const entry = renderEntry(update.entry);
			entry.dataset.entryIndex = String(entryIndex);
			layout.timeline.append(entry);
			if (update.entry.kind === "user" && activeId && rememberSessionTitle(activeId, update.entry.text)) {
				const shown = displaySessionTitle(activeId, view.session?.title ?? "New session");
				layout.title.textContent = shown;
				layout.title.title = shown;
				renderNavChrome();
			}
			if (entry instanceof HTMLDetailsElement && update.entry.kind === "tool") {
				activeTool = entry;
				if (!stopping) phase(update.entry.description || "Running Bash");
			}
			conversationFind.notifyTimelineChanged({ streamed: true });
			break;
		}
		case "delta":
			if (update.role === "reasoning") break;
			timelineCache.invalidate(activeId);
			layout.empty.hidden = true;
			if (!stopping) phase("Writing reply");
			if (activeDelta?.role !== "assistant") {
				finishDelta();
				const entryIndex = liveEntryCount++;
				const block = renderEntry({ kind: "assistant", text: update.text }, true);
				block.dataset.entryIndex = String(entryIndex);
				const text = block.lastElementChild?.firstChild;
				layout.timeline.append(block);
				attemptEntries.push({ node: block, entryIndex });
				if (text instanceof Text) activeDelta = { role: "assistant", text };
			} else {
				activeDelta.text.appendData(update.text);
			}
			scheduleStreamedFindNotify();
			break;
		case "reset-delta": {
			flushStreamedFindNotify();
			timelineCache.invalidate(activeId);
			const removedIndices = attemptEntries.map((item) => item.entryIndex).sort((a, b) => b - a);
			for (const item of attemptEntries) item.node.remove();
			if (removedIndices.length > 0) {
				for (const item of layout.timeline.querySelectorAll<HTMLElement>("[data-entry-index]")) {
					const idx = Number(item.dataset.entryIndex);
					if (!Number.isInteger(idx)) continue;
					const shift = removedIndices.filter((removedIdx) => removedIdx < idx).length;
					if (shift > 0) item.dataset.entryIndex = String(idx - shift);
				}
				liveEntryCount = Math.max(0, liveEntryCount - removedIndices.length);
			}
			attemptEntries = [];
			activeDelta = null;
			conversationFind.notifyTimelineChanged({ streamed: true });
			break;
		}
		case "tool-result": {
			timelineCache.invalidate(activeId);
			const completed = tools.row(update.entry, activeTool);
			if (activeTool) {
				if (activeTool.dataset.entryIndex !== undefined) {
					completed.dataset.entryIndex = activeTool.dataset.entryIndex;
				}
				const focused = activeTool.contains(document.activeElement);
				activeTool.replaceWith(completed);
				if (focused) completed.querySelector("summary")?.focus();
			} else {
				completed.dataset.entryIndex = String(liveEntryCount++);
				layout.timeline.append(completed);
			}
			activeTool = null;
			conversationFind.notifyTimelineChanged({ streamed: true });
			break;
		}
		case "meter":
			renderMeter(update.meter, view.session?.elapsedSeconds ?? 0);
			break;
	}
	if (follow) scrollToEnd();
}

function setScrollTopProgrammatically(top: number) {
	layout.scroll.scrollTop = top;
	expectedProgrammaticScrollTop = layout.scroll.scrollTop;
}

function scrollToEnd() {
	setScrollTopProgrammatically(layout.scroll.scrollHeight);
}

function isAtEnd() {
	return layout.scroll.scrollHeight - layout.scroll.clientHeight - layout.scroll.scrollTop < 75;
}

function renderShortcutGuide(parts: readonly (readonly [string, string])[]): void {
	const nodes: Node[] = [];
	parts.forEach(([key, description], index) => {
		if (index > 0) {
			const sep = node("span", " · ");
			sep.setAttribute("aria-hidden", "true");
			nodes.push(sep);
		}
		nodes.push(node("kbd", key), document.createTextNode(` ${localizePhrase(description)}`));
	});
	layout.shortcuts.replaceChildren(...nodes);
}

function syncControls() {
	const currentId = activeSessionId();
	const hasSession = currentId !== null;
	const isRunning = hasSession && running;
	workbench.setContext(currentId, isRunning || external.locked);
	const navLocked = isNavLocked();
	for (const button of [layout.pick, layout.trust, layout.clear, layout.newSession, layout.refresh, layout.jumpPalette, layout.sidebarFilterToggle, layout.composeEnv]) {
		button.disabled = navLocked;
	}
	layout.settings.disabled = navLocked || sending || running;
	layout.errorSettings.disabled = navLocked || sending || running;
	projectRail.syncDisabled(navLocked);
	for (const button of layout.tabs.querySelectorAll("button")) button.disabled = navLocked;
	for (const button of layout.activityInbox.querySelectorAll("button")) button.disabled = navLocked;
	sessionLibrary.syncControls(view);

	layout.prompt.readOnly = navLocked || sending || Boolean(view.session?.draftError);
	layout.composerChips.inert = layout.prompt.readOnly;
	layout.composerQuotes.inert = layout.prompt.readOnly;

	const mod = isMac ? "⌘" : "Ctrl+";
	const hints = composerHints({
		running: isRunning,
		externalLocked: hasSession && external.locked,
		preSession: !hasSession,
		scheme: keymapScheme,
		mac: isMac,
	});
	layout.jumpKbd.textContent = hints.jumpShortcut;
	layout.menuFindKbd.textContent = `${mod}F`;
	layout.jumpPalette.title = t(`Search & jump (${hints.jumpShortcut})`, `搜索与跳转 (${hints.jumpShortcut})`);
	layout.pick.title = t(`Add folder or clone repo · ${mod}O`, `添加目录或克隆仓库 · ${mod}O`);
	layout.toggleSplitPane.title = t(`Split pane (${mod}\\)`, `分屏显示 (${mod}\\)`);
	lastTerminalShortcut = hints.terminalShortcut;
	syncTerminalMenuItem();
	layout.prompt.placeholder = localizePhrase(hints.placeholder);
	renderShortcutGuide(hints.shortcutParts);

	layout.form.classList.toggle("is-running", isRunning);
	layout.send.hidden = false;
	const sendLabel = localizePhrase(hints.sendLabel);
	layout.send.setAttribute("aria-label", sendLabel);
	layout.send.title = `${sendLabel} (Enter)`;
	if (isRunning) {
		layout.send.className = "primary label-button";
		layout.send.textContent = sendLabel;
	} else {
		layout.send.className = "primary icon-button";
		layout.send.replaceChildren(node("span", "↑"));
		layout.send.firstElementChild?.setAttribute("aria-hidden", "true");
	}
	layout.send.disabled = hasSession
		? (layout.prompt.readOnly || stopping || !editor.hasMessage || editor.importing)
		: (layout.prompt.readOnly || !layout.prompt.value.trim());

	steerNow.hidden = !isRunning;
	steerNow.textContent = localizePhrase(hints.steerLabel);
	steerNow.title = t(`Queue next turn (${mod}Enter)`, `排入下一轮 (${mod}Enter)`);
	steerNow.disabled = layout.send.disabled;
	layout.attachImage.hidden = !hasSession;
	layout.attachImage.disabled = !hasSession || layout.prompt.readOnly;
	layout.composeMeter.hidden = !hasSession;
	const shellRunning = hasSession && userShellFeed.isRunning(currentId);
	const showStop = isRunning || shellRunning;
	layout.stop.hidden = !showStop;
	layout.stop.disabled = stopping && !shellRunning;
	const stopText = localizePhrase(stopping && !shellRunning ? "Stopping…" : hints.stopLabel);
	const stopIcon = node("span", undefined, "stop-icon");
	stopIcon.setAttribute("aria-hidden", "true");
	layout.stop.replaceChildren(stopIcon, document.createTextNode(stopText));
	layout.stop.setAttribute("aria-label", stopText);
	layout.stop.title = shellRunning
		? t("Stop command (Esc)", "停止命令 (Esc)")
		: t("Stop turn (Esc)", "停止当前回复 (Esc)");
	layout.copy.disabled = navLocked;
	contextDrawer.setBusy(navLocked);
	suggestionGhost.sync({
		sessionId: currentId,
		nextQuestion: view.session?.nextQuestion === true,
		turn: view.session?.suggestionTurn ?? null,
		busy: !hasSession || running || sending || external.locked || Boolean(view.session?.draftError),
	});
	syncWorkbenches(false);
}

async function request<T>(call: () => Promise<Reply<T>>): Promise<T> {
	const result = await call();
	if (!result.ok) throw new RequestError(result.error, result.recovery);
	return result.data;
}

type FocusTarget = "none" | "prompt" | "tab" | "folder";

async function change(call: () => Promise<Reply<Workspace | null>>, focus: FocusTarget = "none") {
	if (isNavLocked()) return;
	const mySeq = ++switchSeq;
	changing = true;
	lastIdleEscAt = 0;
	modelPicker.close(false);
	if (editingFollowUp) cancelEditingFollowUp(true);
	captureCurrentSessionState();
	notice();
	syncControls();
	try {
		await editor.flushSave();
		if (mySeq !== switchSeq) return;
		const next = await request(call);
		if (mySeq !== switchSeq) return;
		if (next) render(next);
	} catch (error) {
		if (mySeq !== switchSeq) return;
		showError(error);
		if (!view.session && view.tabs.length === 0) phase("Workspace unavailable");
	} finally {
		if (mySeq === switchSeq) {
			changing = false;
			flushBufferedUpdates();
			syncControls();
			if (focus === "folder") {
				if (!layout.sidebar.hidden) layout.list.querySelector<HTMLButtonElement>(".project-group-select[aria-current=true]")?.focus({ preventScroll: true });
				else if (!layout.scroll.hidden) layout.prompt.focus();
			} else if (focus === "tab") focusActiveTab();
			else if (focus === "prompt" && view.session && !layout.scroll.hidden) layout.prompt.focus();
		}
	}
}

async function enterFolder(path: string): Promise<void> {
	if (isNavLocked()) return;
	panels.leaveSidebar();
	sessionUi.setProjectExpanded(path, true);
	await change(() => api.selectProject(path), "folder");
}

async function openSessionTab(id: string, focus: FocusTarget = "prompt"): Promise<void> {
	if (isNavLocked()) return;
	if (id === activeSessionId()) {
		if (focus === "tab") focusActiveTab();
		else if (focus === "prompt" && !layout.scroll.hidden) layout.prompt.focus();
		return;
	}
	await change(() => api.openSession(id), focus);
}

async function submitPreSession(): Promise<void> {
	const raw = layout.prompt.value;
	const text = raw.trim();
	if (!text || isNavLocked() || sending) return;
	// Dispatch non-session local slash commands without creating an orphan session.
	if (raw.startsWith("/")) {
		const parsed = parseSlashInput(raw);
		if (parsed) {
			const done = () => {
				clearStartDraft(view.windowId, true);
				syncControls();
			};
			if (parsed.token === "/settings") { done(); void settings.show("defaults"); return; }
			if (parsed.token === "/model") { done(); void modelPicker.show(); return; }
			if (parsed.token === "/resume" || parsed.token === "/sessions") { done(); openJumpDialog(); return; }
			if (parsed.token === "/help") { done(); noticeInfo(`Core commands: ${CORE_SLASH_COMMANDS.map((c) => c.cmd).join(", ")}`); return; }
			if (parsed.token === "/files" && view.projectWorkbench) { done(); void openWorkbenchView("files"); return; }
			if (parsed.token === "/instructions" && view.projectWorkbench) { done(); void openWorkbenchView("instructions"); return; }
			if (parsed.token === "/terminal") { done(); void openWorkbenchView("terminal", true); return; }
			if (parsed.token === "/tools") { done(); runDesktopToolsCommand(parsed.rawArgs); return; }
			if (parsed.token === "/new" || parsed.token === "/clear") { done(); void change(() => api.newSession(), "prompt"); return; }
		}
	}
	const startWindowId = view.windowId;
	startingFromHero = true;
	lastIdleEscAt = 0;
	modelPicker.close(false);
	composerPopup.hide();
	notice();
	phase("Starting session");
	syncControls();
	let createdSessionId: string | null = null;
	let restoreDraftToSession = false;
	try {
		if (view.defaultConnection && !view.defaultConnection.ready) {
			const latestReply = await api.view();
			if (latestReply.ok && latestReply.data.revision >= revision) render(latestReply.data);
			const readyNow = latestReply.ok
				? (latestReply.data.defaultConnection?.ready ?? true)
				: view.defaultConnection.ready;
			if (!readyNow) {
				persistStartDraft(raw, view.windowId);
				notice(localizePhrase("Configure a model connection before sending your message. Your draft has been kept."), "defaults");
				void settings.show("defaults", { section: "settings-controls" });
				return;
			}
			phase("Starting session");
		}
		const created = await request(() => api.newSession());
		switchSeq += 1;
		if (!created || created.revision < revision) return;
		render(created);
		const sid = created.session?.meter.sessionId ?? null;
		if (!sid || activeSessionId() !== sid) return;
		createdSessionId = sid;

		if (raw.startsWith("/")) {
			await refreshSlashCommands(sid);
			if (activeSessionId() !== sid) return;
			const slashOutcome = composerPopup.resolveSubmit(raw);
			if (slashOutcome === "handled") {
				clearStartDraft(startWindowId, false);
				return;
			}
			if (slashOutcome === "retainDraft" || slashOutcome === "unknown") {
				restoreDraftToSession = true;
				clearStartDraft(startWindowId, false);
				return;
			}
		}

		const userShellCmd = parseUserShellInput(text);
		if (userShellCmd) {
			sending = true;
			syncControls();
			try {
				await userShellFeed.run(sid, userShellCmd.command, userShellCmd.share);
				clearStartDraft(startWindowId, false);
			} catch (error) {
				restoreDraftToSession = true;
				clearStartDraft(startWindowId, false);
				showError(error);
			}
			return;
		}

		const content: ComposerContent = { text, images: [], comments: [] };
		beginTurn(sid);
		sending = true;
		notice();
		syncControls();
		try {
			await request(() => api.submit({ sessionId: sid, content, draftOnly: false }));
			clearStartDraft(startWindowId, false);
			if (rememberSessionTitle(sid, content.text)) {
				if (activeSessionId() === sid) {
					const shown = displaySessionTitle(sid, view.session?.title ?? "New session");
					layout.title.textContent = shown;
					layout.title.title = shown;
				}
				renderNavChrome();
			}
		} catch (error) {
			liveRunningIds.delete(sid);
			runningPhases.delete(sid);
			if (activeSessionId() === sid) resetTurn();
			renderNavChrome();
			restoreDraftToSession = true;
			clearStartDraft(startWindowId, false);
			showError(error);
		}
	} catch (error) {
		showError(error);
	} finally {
		sending = false;
		startingFromHero = false;
		flushBufferedUpdates();
		syncControls();
		if (restoreDraftToSession && createdSessionId && activeSessionId() === createdSessionId) {
			editor.replaceDraftText(raw, raw.length, createdSessionId);
		} else if (createdSessionId && activeSessionId() === createdSessionId && !layout.scroll.hidden) {
			layout.prompt.focus();
		}
	}
}

async function submit(nextTurn = true) {
	if (editingFollowUp) {
		void saveEditingFollowUp();
		return;
	}
	const id = activeSessionId();
	if (!id) {
		await submitPreSession();
		return;
	}
	if (sending || stopping || isNavLocked()) return;
	if (editor.importing) {
		heldSendTicket = {
			sessionId: id,
			generation: editor.identity,
			editSeq: editor.editSeq,
			readCancelSeq: editor.readCancelSeq,
			runningAtHold: running,
			nextTurn,
		};
		heldSendBanner.hidden = false;
		return;
	}
	if (editor.hasAttachmentError) {
		notice("Some attachments could not be added. Remove or reattach the failed files before sending.");
		return;
	}
	if (!editor.hasMessage) return;
	const slashOutcome = composerPopup.resolveSubmit(editor.text);
	if (slashOutcome === "handled") {
		editor.replaceDraftText("", 0, id);
		return;
	}
	if (slashOutcome === "retainDraft" || slashOutcome === "unknown") return;
	composerPopup.hide();
	const currentContent = editor.value();
	const hasRefs = currentContent.images.length > 0 || currentContent.comments.length > 0 ||
		(currentContent.files?.length ?? 0) > 0 || draftQuotes().list(id).length > 0;
	const userShellCmd = !hasRefs ? parseUserShellInput(currentContent.text) : null;
	if (userShellCmd) {
		const shellGen = editor.identity;
		sending = true;
		notice();
		syncControls();
		try {
			await editor.flush();
			if (shellGen !== editor.identity || activeSessionId() !== id) return;
			await userShellFeed.run(id, userShellCmd.command, userShellCmd.share);
			if (shellGen === editor.identity && activeSessionId() === id) {
				editor.clear(id);
			}
		} catch (error) {
			showError(error);
		} finally {
			sending = false;
			syncControls();
		}
		return;
	}
	const generation = editor.identity;
	const adding = running;
	const draftOnly = external.locked;
	if (!adding) beginTurn(id);
	sending = true;
	notice();
	syncControls();
	try {
		await editor.flush();
		if (generation !== editor.identity || activeSessionId() !== id) return;
		const content = editor.value();
		await request(() => adding ? api.steer({ sessionId: id, content, nextTurn }) : api.submit({ sessionId: id, content, draftOnly }));
		if (!adding && !draftOnly && rememberSessionTitle(id, content.text)) {
			if (activeSessionId() === id) {
				const shown = displaySessionTitle(id, view.session?.title ?? "New session");
				layout.title.textContent = shown;
				layout.title.title = shown;
			}
			renderNavChrome();
		}
		if (generation === editor.identity && activeSessionId() === id) {
			draftQuotes().clear(id);
			editor.clear(id);
			renderQuotePills();
		}
	} catch (error) {
		if (!adding) {
			liveRunningIds.delete(id);
			runningPhases.delete(id);
			if (activeSessionId() === id) resetTurn();
			renderNavChrome();
		}
		showError(error);
	} finally {
		sending = false;
		syncControls();
	}
}

function beginTurn(sessionId: string) {
	running = true;
	liveRunningIds.add(sessionId);
	runningPhases.set(sessionId, "Starting turn");
	phase("Starting turn");
	renderNavChrome();
	sessionLibrary.sync(view);
}

function resetTurn() {
	running = false;
	stopping = false;
	ready();
	syncControls();
}

async function retryReply(session: NonNullable<Workspace["session"]>) {
	const { meter: { sessionId }, retryFailureId: failureId } = session;
	if (!failureId || sending || running || isNavLocked() || activeSessionId() !== sessionId) return;
	beginTurn(sessionId);
	sending = true;
	notice();
	syncControls();
	try {
		await request(() => api.retryReply({ sessionId, failureId }));
	} catch (error) {
		liveRunningIds.delete(sessionId);
		runningPhases.delete(sessionId);
		if (activeSessionId() === sessionId) resetTurn();
		renderNavChrome();
		showError(error);
	} finally {
		sending = false;
		syncControls();
	}
}

function showFollowUps(items: NonNullable<Workspace["followUps"]>) {
	const sessionId = activeSessionId();
	activity.showFollowUps(running, items, (id) => {
		if (!sessionId || sending || isNavLocked() || activeSessionId() !== sessionId) return;
		const generation = editor.identity;
		sending = true;
		syncControls();
		void (async () => {
			try {
				await editor.flush();
				if (generation !== editor.identity || activeSessionId() !== sessionId) return;
				const draft = await request(() => api.restoreDraft({ sessionId, id, version: editor.savedVersion }));
				await external.refresh();
				if (generation !== editor.identity || activeSessionId() !== sessionId) return;
				editor.select(sessionId, draft);
				draftQuotes().reconcile(sessionId, editor.text);
				renderQuotePills();
				layout.prompt.focus();
			} catch (error) {
				showError(error);
			} finally {
				sending = false;
				syncControls();
			}
		})();
	}, (id) => {
		if (!sessionId || sending || isNavLocked() || activeSessionId() !== sessionId) return;
		if (editingFollowUp?.followUpId === id) cancelEditingFollowUp(true);
		void request(() => api.dismissFollowUp({ sessionId, id })).catch(showError);
	}, {
		promote: (id) => {
			if (!sessionId || sending || isNavLocked() || activeSessionId() !== sessionId) return;
			void request(() => api.promoteFollowUp({ sessionId, id })).catch(showError);
		},
		edit: (item) => {
			beginEditingFollowUp(item);
		},
		resume: () => {
			if (!sessionId || sending || isNavLocked() || activeSessionId() !== sessionId) return;
			void request(() => api.resumeFollowUps({ sessionId })).catch(showError);
		},
		checkHistory: () => {
			selectView("scroll");
			scrollToEnd();
			layout.scroll.focus({ preventScroll: true });
		},
		phase: stopping ? "stopping" : external.locked ? "external" : running ? "accepting" : "idle",
		isMac,
	});
}

async function stopSession(targetId?: string) {
	const id = targetId ?? activeSessionId();
	if (!id || !liveRunningIds.has(id)) return;
	const isActive = id === activeSessionId();
	if (isActive) {
		if (!running || stopping) return;
		stopping = true;
		phase("Stopping turn");
		syncControls();
	}
	try {
		await request(() => api.stop(id));
	} catch (error) {
		if (isActive && activeSessionId() === id) {
			stopping = false;
			syncControls();
		}
		notice(message(error));
	}
}

function stepTab(delta: number, focus: FocusTarget): void {
	if (isNavLocked() || view.tabs.length < 2) return;
	const ids = view.tabs.map((tab) => tab.id);
	const index = ids.indexOf(activeSessionId() ?? "");
	const nextIndex = index < 0 ? 0 : (index + delta + ids.length) % ids.length;
	const nextId = ids[nextIndex];
	if (nextId) void openSessionTab(nextId, focus);
}

function moveTabByOffset(tabId: string, delta: number): void {
	if (isNavLocked() || view.tabs.length < 2) return;
	const ids = view.tabs.map((tab) => tab.id);
	const from = ids.indexOf(tabId);
	if (from < 0) return;
	const to = Math.max(0, Math.min(ids.length - 1, from + delta));
	if (from === to) return;
	const targetId = ids[to];
	if (!targetId) return;
	const nextOrder = reorderTabIds(ids, tabId, targetId);
	if (nextOrder) void change(() => api.reorderTabs(nextOrder), "tab");
}

const sessionLibrary = new SessionLibraryPanel({
	api,
	sidebarActions: layout.railMoreActions,
	sessionMenuItems: element("session-menu-library-items", HTMLElement),
	sessionMenuStatus: element("session-menu-status", HTMLElement),
	sessionMenuTrigger: element("session-menu-button", HTMLButtonElement),
	isSessionMenuOpen: () => contextDrawer.isMenuOpen(),
	closeSessionMenu: (restoreFocus) => contextDrawer.closeMenu(restoreFocus),
	jumpDialog: layout.jumpDialog,
	jumpInput: layout.jumpInput,
	jumpList: layout.jumpList,
	getView: () => view,
	isUnread: (id) => sessionUi.isUnread(id),
	isRunning: (id) => liveRunningIds.has(id),
	isBusy: () => isNavLocked(),
	onWorkspace: (next) => {
		notice("");
		render(next);
		ready();
	},
	onOpenSession: async (id) => {
		panels.leaveSidebar();
		await openSessionTab(id, "prompt");
	},
	onSelectProject: enterFolder,
	onFocusSidebarFilter: () => {
		if (layout.sidebar.hidden) layout.toggleSidebar.click();
		projectRail.openFilter(true);
	},
	onOpenTerminal: () => { void openWorkbenchView("terminal", true); },
	onNotice: (text) => noticeInfo(text),
	onOpenModal: (dialog) => openModalDialog(dialog),
	onCloseModal: (dialog) => closeModalDialog(dialog),
});

function openJumpDialog(): void {
	sessionLibrary.openJumpDialog();
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

class RequestError extends Error {
	public constructor(message: string, public readonly recovery?: SettingsChange["scope"]) { super(message); }
}

function showError(error: unknown) {
	notice(message(error), error instanceof RequestError ? error.recovery : undefined);
}

function ready() {
	if (view.session?.meter.status === "stopped_usage_limit") phase("Usage limit reached");
	else if (view.session?.interrupted) phase("Turn interrupted");
	else phase("Ready");
}

api.onUpdate(onUpdate);
api.onSseResync?.(applySseResync);
function pickNativeProjectFolder(): void {
	void change(() => api.pickProject(), "none");
}
layout.pick.addEventListener("click", () => openAddProjectDialog("local"));
layout.trust.addEventListener("click", () => void change(() => api.projectTrust(), "none"));
layout.clear.addEventListener("click", () => void change(() => api.clearProject(), "none"));
function startScopedSession(): void {
	if (isNavLocked()) return;
	panels.leaveSidebar();
	if (view.projectWorkbench) {
		const target = view.projectWorkbench.target;
		void change(() => api.newSessionForTarget(target), "prompt");
		return;
	}
	if (view.session) {
		notice("This session has no valid working folder.");
		return;
	}
	void change(() => api.newSession(), "prompt");
}

layout.newSession.addEventListener("click", startScopedSession);
layout.refresh.addEventListener("click", () => void change(() => api.view(), "none"));
layout.jumpPalette.addEventListener("click", () => openJumpDialog());
layout.runningTasks.addEventListener("click", () => {
	renderRunsDialogBody();
	openModalDialog(layout.runsDialog);
	layout.runsClose.focus();
});
layout.runsClose.addEventListener("click", () => closeModalDialog(layout.runsDialog));
layout.toolLogDialog.addEventListener("close", () => {
	toolLogSeq += 1;
	const target = toolLogOrigin;
	toolLogOrigin = null;
	if (target?.isConnected && target.getClientRects().length > 0) {
		target.focus({ preventScroll: true });
	}
});
layout.toolLogClose.addEventListener("click", () => layout.toolLogDialog.close());
layout.toolLogDone.addEventListener("click", () => layout.toolLogDialog.close());
layout.toolLogCopy.addEventListener("click", async () => {
	if (!toolLogText) return;
	try {
		await request(() => api.copyCode(toolLogText));
		layout.toolLogCopy.textContent = localizePhrase("Copied");
	} catch (error) {
		notice(message(error));
	}
});
layout.jumpClose.addEventListener("click", () => closeModalDialog(layout.jumpDialog));
layout.jumpInput.addEventListener("input", () => sessionLibrary.onJumpInput());
layout.jumpInput.addEventListener("keydown", (event) => {
	if (composing || event.isComposing || event.keyCode === 229) return;
	sessionLibrary.onJumpKeydown(event);
});
layout.closeTabX.addEventListener("click", () => {
	pendingCloseTabId = null;
	closeModalDialog(layout.closeTabDialog);
});
layout.closeTabCancel.addEventListener("click", () => {
	pendingCloseTabId = null;
	closeModalDialog(layout.closeTabDialog);
});
layout.closeTabKeep.addEventListener("click", () => {
	const id = pendingCloseTabId;
	pendingCloseTabId = null;
	closeModalDialog(layout.closeTabDialog);
	if (id) void change(() => api.closeTab(id), "tab");
});
layout.closeTabStop.addEventListener("click", () => {
	const id = pendingCloseTabId;
	pendingCloseTabId = null;
	closeModalDialog(layout.closeTabDialog);
	if (!id) return;
	void (async () => {
		await stopSession(id);
		await change(() => api.closeTab(id), "tab");
	})();
});

layout.tabs.addEventListener("keydown", (event) => {
	if (event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return;
	const target = event.target instanceof HTMLElement ? event.target : null;
	if (target?.getAttribute("role") !== "tab") return;
	const tabId = target.closest<HTMLElement>(".tab-unit")?.dataset.tabSessionId;
	if (event.altKey && event.shiftKey && tabId && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
		event.preventDefault();
		moveTabByOffset(tabId, event.key === "ArrowLeft" ? -1 : 1);
		return;
	}
	if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
	if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
		event.preventDefault();
		stepTab(event.key === "ArrowLeft" ? -1 : 1, "tab");
	} else if (event.key === "Home" || event.key === "End") {
		event.preventDefault();
		const id = view.tabs.at(event.key === "Home" ? 0 : -1)?.id;
		if (id) void openSessionTab(id, "tab");
	}
});

function clearTabDropIndicators(): void {
	layout.tabs.querySelector(".drag-over")?.classList.remove("drag-over");
}

layout.tabs.addEventListener("dragstart", (event) => {
	if (isNavLocked()) {
		event.preventDefault();
		return;
	}
	const unit = event.target instanceof Element ? event.target.closest<HTMLElement>(".tab-unit") : null;
	const id = unit?.dataset.tabSessionId;
	if (!unit || !id || !event.dataTransfer) return;
	draggedTabId = id;
	event.dataTransfer.setData("text/plain", id);
	event.dataTransfer.effectAllowed = "move";
	unit.classList.add("dragging");
});
layout.tabs.addEventListener("dragover", (event) => {
	const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".tab-unit") : null;
	if (!draggedTabId || !target) return;
	event.preventDefault();
	if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
	clearTabDropIndicators();
	if (target.dataset.tabSessionId !== draggedTabId) target.classList.add("drag-over");
});
layout.tabs.addEventListener("dragleave", (event) => {
	const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
	if (!related || !layout.tabs.contains(related)) clearTabDropIndicators();
});
layout.tabs.addEventListener("drop", (event) => {
	if (isNavLocked()) return;
	const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".tab-unit") : null;
	const targetId = target?.dataset.tabSessionId;
	if (!draggedTabId || !targetId) return;
	event.preventDefault();
	const currentIds = view.tabs.map((tab) => tab.id);
	const nextIds = reorderTabIds(currentIds, draggedTabId, targetId);
	draggedTabId = null;
	layout.tabs.querySelector(".dragging")?.classList.remove("dragging");
	clearTabDropIndicators();
	if (nextIds) void change(() => api.reorderTabs(nextIds), "tab");
});
layout.tabs.addEventListener("dragend", () => {
	draggedTabId = null;
	layout.tabs.querySelector(".dragging")?.classList.remove("dragging");
	clearTabDropIndicators();
});

layout.timeline.addEventListener("mousedown", (event) => {
	if (event.target instanceof Element && event.target.closest(".message-quote")) {
		event.preventDefault();
	}
});
layout.timeline.addEventListener("click", (event) => {
	const quoteBtn = event.target instanceof Element ? event.target.closest(".message-quote") : null;
	if (!quoteBtn) return;
	const article = quoteBtn.closest<HTMLElement>("article.message[data-entry-role]");
	if (article) quoteFromArticle(article);
});
layout.selectionQuoteBar.addEventListener("mousedown", (event) => {
	event.preventDefault();
});
layout.selectionQuoteBtn.addEventListener("click", () => {
	if (!selectionQuoteTarget) return;
	insertQuotedExcerpt(
		selectionQuoteTarget.entryIndex,
		selectionQuoteTarget.role,
		selectionQuoteTarget.text,
		selectionQuoteTarget.sourceFingerprint,
	);
});
document.addEventListener("selectionchange", () => syncSelectionQuoteBar());
layout.scroll.addEventListener("scroll", () => {
	if (expectedProgrammaticScrollTop !== null && Math.abs(layout.scroll.scrollTop - expectedProgrammaticScrollTop) <= 1) {
		expectedProgrammaticScrollTop = null;
		return;
	}
	expectedProgrammaticScrollTop = null;
	const id = activeSessionId();
	if (!id || layout.scroll.hidden) return;
	const followBottom = isAtEnd();
	const prev = sessionUi.peek(id);
	if (followBottom && (!prev || prev.followBottom)) return;
	sessionUi.capture(id, { scrollTop: layout.scroll.scrollTop, followBottom }, { persist: false });
	if (scrollPersistTimer !== null) clearTimeout(scrollPersistTimer);
	scrollPersistTimer = setTimeout(() => {
		scrollPersistTimer = null;
		sessionUi.flush();
	}, 200);
});

layout.settings.addEventListener("click", () => void settings.show("defaults"));
layout.errorSettings.addEventListener("click", () => void settings.show(recovery ?? "defaults", { section: "settings-controls" }));
layout.composeEnv.addEventListener("click", () => {
	if (isNavLocked()) return;
	if (view.session && view.projectWorkbench) void openWorkbenchView("git");
	else openAddProjectDialog("local");
});

// Unified Add Project dialog (Local path with ~ + Browse + Clone Git URL).
const addProjectDialog = element("add-project-dialog", HTMLDialogElement);
const addProjectTabLocal = element("add-project-tab-local", HTMLButtonElement);
const addProjectTabClone = element("add-project-tab-clone", HTMLButtonElement);
const addProjectLocalForm = element("add-project-local-form", HTMLFormElement);
const addProjectCloneForm = element("add-project-clone-form", HTMLFormElement);
const addProjectError = element("add-project-error", HTMLElement);
const addProjectPathInput = element("add-project-path-input", HTMLInputElement);
const addProjectUrlInput = element("add-project-url-input", HTMLInputElement);
const addProjectParentInput = element("add-project-parent-input", HTMLInputElement);
const addProjectNameInput = element("add-project-name-input", HTMLInputElement);
const addProjectCloneSubmit = element("add-project-clone-submit", HTMLButtonElement);

function setAddProjectTab(tab: "local" | "clone"): void {
	const isLocal = tab === "local";
	addProjectTabLocal.className = isLocal ? "outline is-active" : "quiet";
	addProjectTabLocal.setAttribute("aria-selected", String(isLocal));
	addProjectTabClone.className = isLocal ? "quiet" : "outline is-active";
	addProjectTabClone.setAttribute("aria-selected", String(!isLocal));
	addProjectLocalForm.hidden = !isLocal;
	addProjectCloneForm.hidden = isLocal;
	addProjectError.hidden = true;
	(isLocal ? addProjectPathInput : addProjectUrlInput).focus();
}
function openAddProjectDialog(tab: "local" | "clone" = "local"): void {
	addProjectError.hidden = true;
	openModalDialog(addProjectDialog);
	setAddProjectTab(tab);
}
element("add-project-close", HTMLButtonElement).addEventListener("click", () => addProjectDialog.close());
element("add-project-local-cancel", HTMLButtonElement).addEventListener("click", () => addProjectDialog.close());
element("add-project-clone-cancel", HTMLButtonElement).addEventListener("click", () => addProjectDialog.close());
addProjectTabLocal.addEventListener("click", () => setAddProjectTab("local"));
addProjectTabClone.addEventListener("click", () => setAddProjectTab("clone"));
element("add-project-browse", HTMLButtonElement).addEventListener("click", () => {
	addProjectDialog.close();
	pickNativeProjectFolder();
});
addProjectLocalForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	if (isNavLocked()) return;
	addProjectError.hidden = true;
	try {
		const next = await request(() => api.addProjectPath(addProjectPathInput.value));
		addProjectPathInput.value = "";
		addProjectDialog.close();
		if (!isNavLocked() && next.revision >= revision) render(next);
	} catch (error) {
		addProjectError.textContent = message(error);
		addProjectError.hidden = false;
	}
});
addProjectCloneForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	if (isNavLocked()) return;
	addProjectError.hidden = true;
	addProjectCloneSubmit.disabled = true;
	addProjectCloneSubmit.textContent = localizePhrase("Cloning…");
	try {
		const next = await request(() => api.cloneProject({
			url: addProjectUrlInput.value,
			parentDir: addProjectParentInput.value || undefined,
			folderName: addProjectNameInput.value || undefined,
		}));
		addProjectUrlInput.value = "";
		addProjectNameInput.value = "";
		addProjectDialog.close();
		if (!isNavLocked() && next.revision >= revision) render(next);
	} catch (error) {
		addProjectError.textContent = message(error);
		addProjectError.hidden = false;
	} finally {
		addProjectCloneSubmit.disabled = false;
		addProjectCloneSubmit.textContent = localizePhrase("Clone & open");
	}
});

element("dismiss", HTMLButtonElement).addEventListener("click", () => notice());
layout.form.addEventListener("submit", (event) => { event.preventDefault(); void submit(!running); });
element("recover-draft", HTMLButtonElement).addEventListener("click", async () => {
	const id = activeSessionId();
	if (!id || !view.session?.draftError) return;
	try {
		const restored = await request(() => api.recoverDraft(id));
		if (id !== activeSessionId()) return;
		editor.select(null);
		editor.select(id, restored);
		const latest = await request(() => api.view());
		if (id !== activeSessionId()) return;
		render(latest);
	} catch (error) { showError(error); }
});
let slashCommands: readonly ComposerSlashCommand[] = [];
let slashCommandsSeq = 0;

async function refreshSlashCommands(sessionId: string | null): Promise<void> {
	const seq = ++slashCommandsSeq;
	if (!sessionId) {
		slashCommands = [];
		return;
	}
	try {
		const found = await request(() => api.composerCommands(sessionId));
		if (seq !== slashCommandsSeq || activeSessionId() !== sessionId) return;
		slashCommands = found;
	} catch {
		if (seq === slashCommandsSeq && activeSessionId() === sessionId) slashCommands = [];
	}
}

function triggerLatestRewind(): "handled" | "retainDraft" {
	const buttons = Array.from(layout.timeline.querySelectorAll<HTMLButtonElement>(".history-rewind:not(:disabled)"));
	const latest = buttons.at(-1);
	if (!latest) {
		noticeInfo("No earlier turn available to rewind.");
		return "retainDraft";
	}
	latest.click();
	return "handled";
}

function triggerLatestBranch(): "handled" | "retainDraft" {
	const buttons = Array.from(layout.timeline.querySelectorAll<HTMLButtonElement>(".history-branch:not(:disabled)"));
	const latest = buttons.at(-1);
	if (!latest) {
		noticeInfo("No reply available to branch from.");
		return "retainDraft";
	}
	latest.click();
	return "handled";
}

function triggerQuoteSelectionOrLatest(): "handled" | "retainDraft" {
	if (selectionQuoteTarget) {
		const target = selectionQuoteTarget;
		window.getSelection()?.removeAllRanges();
		hideSelectionQuoteBar();
		insertQuotedExcerpt(target.entryIndex, target.role, target.text, target.sourceFingerprint);
		return "handled";
	}
	const articles = Array.from(layout.timeline.querySelectorAll<HTMLElement>("article.message"));
	const latest = [...articles].reverse().find((a) => a.classList.contains("assistant")) ?? articles.at(-1);
	if (!latest) {
		noticeInfo("No message to quote yet.");
		return "retainDraft";
	}
	quoteFromArticle(latest);
	return "handled";
}

function runDesktopToolsCommand(rawArgs: string): "handled" | "retainDraft" {
	const arg = rawArgs.trim();
	if (arg) {
		const parsed = parseToolMode(arg);
		if (!parsed) {
			noticeInfo(`Unknown tool mode "${arg}". Use: show_all, errors, hide_all, or zen.`);
			return "retainDraft";
		}
		applyToolVisibility(parsed);
		void api.saveSettings({ scope: "defaults", model: "", toolVisibility: parsed }).catch(() => {});
		noticeInfo(`Tool calls: ${TOOL_LABELS[parsed]}`);
		return "handled";
	}
	const next = nextToolMode(toolVisibility);
	applyToolVisibility(next);
	void api.saveSettings({ scope: "defaults", model: "", toolVisibility: next }).catch(() => {});
	noticeInfo(`Tool calls: ${TOOL_LABELS[next]} · /tools show_all | errors | hide_all | zen`);
	return "handled";
}

const composerPopup = new ComposerFilesPopup({
	prompt: layout.prompt,
	popup: layout.composerPopup,
	activeSessionId,
	getCommands: () => slashCommands,
	allowSlash: () => editor.text === layout.prompt.value,
	searchFiles: async (sessionId, query) => {
		const reply = await api.composerFiles(sessionId, query);
		return reply.ok ? reply.data : [];
	},
	uiCommands: [
		{
			key: "/new",
			aliases: CLIENT_COMMAND_CATALOG.new.aliases,
			detail: CLIENT_COMMAND_CATALOG.new.description,
			tier: "core",
			run: () => { startScopedSession(); return "handled"; },
		},
		{
			key: "/resume",
			detail: CLIENT_COMMAND_CATALOG.resume.description,
			tier: "core",
			run: () => { openJumpDialog(); return "handled"; },
		},
		{
			key: "/model",
			detail: `${CLIENT_COMMAND_CATALOG.model.description} (Alt+P)`,
			tier: "core",
			run: () => {
				if (!view.session) return "retainDraft";
				void modelPicker.show();
				return "handled";
			},
		},
		{
			key: "/diff",
			detail: CLIENT_COMMAND_CATALOG.diff.description,
			tier: "core",
			run: () => {
				if (!view.session) return "retainDraft";
				selectView("turn-review");
				return "handled";
			},
		},
		{
			key: "/files",
			detail: CLIENT_COMMAND_CATALOG.files.description,
			tier: "core",
			run: () => {
				if (!view.projectWorkbench) {
					noticeInfo("Choose a project folder first to browse files.");
					return "retainDraft";
				}
				void openWorkbenchView("files");
				return "handled";
			},
		},
		{
			key: "/rewind",
			detail: `${CLIENT_COMMAND_CATALOG.rewind.description} (Esc Esc)`,
			tier: "core",
			run: () => triggerLatestRewind(),
		},
		{
			key: "/tools",
			detail: CLIENT_COMMAND_CATALOG.tools.description,
			tier: "core",
			run: (call) => runDesktopToolsCommand(call.rawArgs),
		},
		{
			key: "/settings",
			detail: CLIENT_COMMAND_CATALOG.settings.description,
			tier: "core",
			run: () => { void settings.show("defaults"); return "handled"; },
		},
		// Shared secondary commands (searchable via /<letters>, excluded from bare / launch list).
		{
			key: "/quote",
			detail: `${CLIENT_COMMAND_CATALOG.quote.description} (Alt+Q)`,
			tier: "extra",
			run: (call) => {
				const sid = activeSessionId();
				if (!sid) return "retainDraft";
				const hadSelection = Boolean(selectionQuoteTarget);
				const hasArticle = layout.timeline.querySelector("article.message") !== null;
				if (!hadSelection && !hasArticle) {
					noticeInfo("No message to quote yet.");
					return "retainDraft";
				}
				editor.replaceDraftText(call.rawArgs, 0, sid);
				triggerQuoteSelectionOrLatest();
				return "retainDraft";
			},
		},
		{
			key: "/instructions",
			detail: CLIENT_COMMAND_CATALOG.instructions.description,
			tier: "extra",
			run: () => {
				if (!view.projectWorkbench) return "retainDraft";
				void openWorkbenchView("instructions");
				return "handled";
			},
		},
		{
			key: "/context",
			detail: "Inspect model context breakdown",
			tier: "extra",
			run: () => {
				if (!view.session) return "retainDraft";
				void contextDrawer.open();
				return "handled";
			},
		},
		{
			key: "/terminal",
			detail: "Open worktree terminal",
			tier: "extra",
			run: () => {
				void openWorkbenchView("terminal", true);
				return "handled";
			},
		},
		{
			key: "/fork",
			aliases: ["/branch"],
			detail: "Branch conversation into a new chat",
			tier: "extra",
			run: () => triggerLatestBranch(),
		},
		{
			key: "/queue",
			detail: CLIENT_COMMAND_CATALOG.queue.description,
			selection: "insertWithSpace",
			tier: "extra",
			run: (call) => {
				const sid = activeSessionId();
				const msg = call.rawArgs.trim();
				if (!msg) {
					const items = view.followUps ?? [];
					noticeInfo(items.length === 0 ? "No pending messages." : `${items.length} pending message${items.length === 1 ? "" : "s"} in queue.`);
					return "handled";
				}
				if (!running || !sid) {
					noticeInfo("No turn is running. Send normally or wait for an active turn to queue.");
					return "retainDraft";
				}
				editor.replaceDraftText(call.rawArgs, call.rawArgs.length, sid);
				void submit(true);
				return "retainDraft";
			},
		},
		{
			key: "/steer",
			detail: CLIENT_COMMAND_CATALOG.steer.description,
			selection: "insertWithSpace",
			tier: "extra",
			run: (call) => {
				const sid = activeSessionId();
				if (!call.rawArgs.trim() || !sid) {
					noticeInfo("Usage: /steer <message>");
					return "retainDraft";
				}
				editor.replaceDraftText(call.rawArgs, call.rawArgs.length, sid);
				void submit(false);
				return "retainDraft";
			},
		},
		{
			key: "/promote",
			detail: CLIENT_COMMAND_CATALOG.promote.description,
			tier: "extra",
			run: () => {
				const sid = activeSessionId();
				const oldestNext = (view.followUps ?? []).find((item) => item.state === "next");
				if (!running || !sid || !oldestNext) {
					noticeInfo("No next-turn message to move to this turn.");
					return "retainDraft";
				}
				void request(() => api.promoteFollowUp({ sessionId: sid, id: oldestNext.id })).catch(showError);
				return "handled";
			},
		},
		{
			key: "/help",
			detail: CLIENT_COMMAND_CATALOG.help.description,
			tier: "extra",
			run: () => {
				const core = CORE_SLASH_COMMANDS.map((c) => c.cmd).join(", ");
				const modelCmds = slashCommands.map((c) => `/${c.name}`).join(", ");
				noticeInfo(`Core: ${core} · More: /quote, /instructions, /context, /terminal, /fork, /queue, /steer, /promote${modelCmds ? ` · Custom: ${modelCmds}` : ""}`);
				return "handled";
			},
		},
	],
	replaceText: (text, caret, sessionId) => editor.replaceDraftText(text, caret, sessionId),
	onNotice: (text) => noticeInfo(text),
});

const imagePicker = element("image-picker", HTMLInputElement);
layout.attachImage.onclick = async () => {
	const id = activeSessionId();
	if (!id || layout.prompt.readOnly) return;
	if (typeof api.composerPickFiles === "function") {
		try {
			const picked = await request(() => api.composerPickFiles(id, { imageMaxBytes: editor.currentImageMaxBytes }));
			if (picked && picked.length > 0) editor.attachPicked(picked, id);
		} catch (error) {
			showError(error);
		}
		return;
	}
	imagePicker.click();
};
imagePicker.onchange = () => { editor.attach(Array.from(imagePicker.files ?? [])); imagePicker.value = ""; };

let dragDepth = 0;
const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
document.addEventListener("dragenter", (event) => {
	if (!carriesFiles(event) || !activeSessionId()) return;
	event.preventDefault();
	dragDepth += 1;
	layout.form.classList.add("drop");
});
document.addEventListener("dragover", (event) => {
	if (carriesFiles(event) && activeSessionId()) event.preventDefault();
});
document.addEventListener("dragleave", (event) => {
	if (!carriesFiles(event)) return;
	dragDepth = Math.max(dragDepth - 1, 0);
	if (dragDepth === 0) layout.form.classList.remove("drop");
});
document.addEventListener("drop", (event) => {
	if (!carriesFiles(event)) return;
	event.preventDefault();
	dragDepth = 0;
	layout.form.classList.remove("drop");
	if (!activeSessionId()) return;
	const files = Array.from(event.dataTransfer?.files ?? []);
	if (files.length > 0) {
		editor.attach(files, { asPaths: event.shiftKey });
		layout.prompt.focus();
	}
});
steerNow.onclick = () => void submit(true);

document.addEventListener("compositionstart", () => { composing = true; });
document.addEventListener("compositionend", () => { composing = false; });
document.addEventListener("focusout", () => { composing = false; });

const isWebClient = document.documentElement.dataset.freehandClient === "web";
if (isWebClient) {
	window.saveBeforeExternalNavigation = async () => {
		if (editingFollowUp) cancelEditingFollowUp(true);
		captureCurrentSessionState();
		if (editor.unsettled) await editor.flush();
	};
}
window.addEventListener("beforeunload", (event) => {
	if (editingFollowUp) cancelEditingFollowUp(true);
	captureCurrentSessionState();
	if (!activeSessionId() || !editor.unsettled) return;
	event.preventDefault();
	event.returnValue = false;
	const flushed = editor.flush();
	void (isWebClient ? flushed : flushed.then(() => window.close())).catch(showError);
});
layout.prompt.addEventListener("keydown", (event) => {
	if (composerPopup.handleKeydown(event, composing)) return;
	if (suggestionGhost.handleKeydown(event, composing)) return;
	const sid = activeSessionId();
	// Cmd/Ctrl+Shift+Enter promotes oldest queued next-turn message to immediate steer.
	if (sid && (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key === "Enter" && running) {
		const oldestNext = (view.followUps ?? []).find((item) => item.state === "next");
		if (oldestNext) {
			event.preventDefault();
			void request(() => api.promoteFollowUp({ sessionId: sid, id: oldestNext.id })).catch(showError);
			return;
		}
	}
	// Alt+Up opens non-destructive edit on the most recently queued/paused follow-up.
	if (sid && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "ArrowUp") {
		const items = (view.followUps ?? []).filter((item) => item.state === "next" || item.state === "queued" || item.state === "draft");
		const latest = items.at(-1);
		if (latest) {
			event.preventDefault();
			beginEditingFollowUp(latest);
			return;
		}
	}
	const isComposing = composing || event.isComposing || event.keyCode === 229;
	if (
		event.key === "Enter" &&
		event.shiftKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.altKey &&
		!isComposing &&
		applyComposerShiftEnterList(layout.prompt)
	) {
		event.preventDefault();
		return;
	}
	const action = resolvePromptEnter({
		key: event.key,
		shiftKey: event.shiftKey,
		ctrlKey: event.ctrlKey,
		metaKey: event.metaKey,
		altKey: event.altKey,
		composing: isComposing,
		running: Boolean(sid && running),
	});
	if (action === "none") return;
	event.preventDefault();
	void submit(action !== "steer");
});
layout.stop.addEventListener("click", () => {
	const currentId = activeSessionId();
	if (currentId && userShellFeed.isRunning(currentId)) {
		void userShellFeed.stop(currentId).catch(showError);
		return;
	}
	void stopSession();
});
layout.copy.addEventListener("click", async () => {
	try {
		await request(() => api.copyResume());
		layout.copy.textContent = localizePhrase("Command copied");
	} catch (error) {
		notice(message(error));
	}
});
let lastIdleEscAt = 0;
window.addEventListener("pointerdown", () => { lastIdleEscAt = 0; });
window.addEventListener("keydown", (event) => {
	if (event.key !== "Escape") lastIdleEscAt = 0;
	if (event.defaultPrevented || document.querySelector("dialog[open]")) {
		lastIdleEscAt = 0;
		return;
	}
	const inTerminal = Boolean(
		terminalDrawerOpen &&
		event.target instanceof Node &&
		terminalDrawerEl.contains(event.target),
	);
	if (conversationFind.handleGlobalKeydown(event, {
		hasSession: view.session !== null,
		inTerminal,
		changing: isNavLocked(),
		composing,
	})) {
		lastIdleEscAt = 0;
		return;
	}
	if (composing || event.isComposing || event.keyCode === 229) {
		lastIdleEscAt = 0;
		return;
	}
	if (event.key === "Escape") {
		if (heldSendTicket) {
			lastIdleEscAt = 0;
			event.preventDefault();
			cancelHeldSend();
			layout.prompt.focus();
			return;
		}
		if (editingFollowUp) {
			lastIdleEscAt = 0;
			event.preventDefault();
			cancelEditingFollowUp(true);
			layout.prompt.focus();
			return;
		}
		if (!viewMoreMenu.hidden) {
			lastIdleEscAt = 0;
			event.preventDefault();
			closeViewMoreMenu(true);
			return;
		}
		if (layout.railMore.open) {
			lastIdleEscAt = 0;
			event.preventDefault();
			layout.railMore.open = false;
			layout.railMoreSummary.focus({ preventScroll: true });
			return;
		}
		if (modelPicker.isOpen()) {
			lastIdleEscAt = 0;
			event.preventDefault();
			modelPicker.close(true);
			return;
		}
		if (!layout.selectionQuoteBar.hidden) {
			lastIdleEscAt = 0;
			window.getSelection()?.removeAllRanges();
			hideSelectionQuoteBar();
			return;
		}
		const currentId = activeSessionId();
		if (currentId && userShellFeed.isRunning(currentId)) {
			lastIdleEscAt = 0;
			event.preventDefault();
			void userShellFeed.stop(currentId).catch(showError);
			return;
		}
		if (running && !startingFromHero) {
			lastIdleEscAt = 0;
			void stopSession();
			return;
		}
		// Idle Esc Esc rewind: armed only on idle, empty composer, Conversation view, no popovers/selection/inputs.
		const sessionMenuOpen = document.getElementById("session-menu")?.hidden === false;
		const targetEl = event.target instanceof HTMLElement ? event.target : null;
		const inOtherInput = Boolean(
			targetEl &&
				targetEl !== layout.prompt &&
				(targetEl instanceof HTMLInputElement ||
					targetEl instanceof HTMLTextAreaElement ||
					targetEl instanceof HTMLSelectElement ||
					targetEl.isContentEditable),
		);
		const hasSelection = Boolean(window.getSelection()?.toString().trim());
		const canArmRewind =
			!stopping &&
			!sending &&
			!isNavLocked() &&
			view.session !== null &&
			!external.locked &&
			!inTerminal &&
			activeViewId === "scroll" &&
			!composerPopup.isOpen &&
			!contextDrawer.isOpen() &&
			!previewPanelOpen &&
			!sessionMenuOpen &&
			!inOtherInput &&
			!editor.hasMessage &&
			!hasSelection &&
			layout.timeline.querySelector(".history-rewind:not(:disabled)") !== null;
		if (!canArmRewind) {
			lastIdleEscAt = 0;
			return;
		}
		const now = Date.now();
		if (lastIdleEscAt > 0 && now - lastIdleEscAt <= 450) {
			lastIdleEscAt = 0;
			event.preventDefault();
			notice();
			triggerLatestRewind();
		} else {
			lastIdleEscAt = now;
			noticeInfo("Press Esc again to rewind to a previous turn");
		}
		return;
	}
	// Deterministic F6 / Shift+F6 landmark focus cycle across visible workspace regions.
	if (event.key === "F6" && !event.ctrlKey && !event.metaKey && !event.altKey) {
		const candidates: HTMLElement[] = [];
		if (!layout.sidebar.hidden) candidates.push(layout.sidebar);
		if (!layout.scroll.hidden) candidates.push(layout.scroll);
		if (!layout.form.hidden) candidates.push(layout.prompt);
		const activePanel = activeViewId !== "scroll" ? document.getElementById(activeViewId) : null;
		if (activePanel && !activePanel.hidden) candidates.push(activePanel);
		if (!terminalDrawerEl.hidden) candidates.push(terminalDrawerEl);
		if (candidates.length > 0) {
			event.preventDefault();
			const activeEl = document.activeElement;
			const currentIdx = candidates.findIndex((el) => el === activeEl || (activeEl instanceof Node && el.contains(activeEl)));
			const delta = event.shiftKey ? -1 : 1;
			const nextIdx = currentIdx < 0 ? 0 : (currentIdx + delta + candidates.length) % candidates.length;
			const target = candidates[nextIdx]!;
			if (target === terminalDrawerEl) {
				const xtermInput = terminalDrawerEl.querySelector<HTMLElement>(".xterm-helper-textarea");
				if (xtermInput) {
					xtermInput.focus({ preventScroll: true });
					return;
				}
			}
			if (!target.hasAttribute("tabindex") && !(target instanceof HTMLTextAreaElement)) target.tabIndex = -1;
			target.focus({ preventScroll: true });
			return;
		}
	}
	if (
		(event.metaKey || event.ctrlKey) &&
		!event.altKey &&
		!event.shiftKey &&
		event.code === "Backslash" &&
		!inTerminal &&
		!isNavLocked() &&
		view.session &&
		activeViewId !== "scroll" &&
		wideReview.matches
	) {
		event.preventDefault();
		layout.toggleSplitPane.click();
		return;
	}
	if (
		event.altKey &&
		event.shiftKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		event.code === "KeyA" &&
		!inTerminal &&
		!isNavLocked()
	) {
		const target = attention.nextActionable(activeSessionId());
		if (target) {
			event.preventDefault();
			attention.acknowledge(target.sessionId);
			void change(() => api.openSession(target.sessionId), "prompt");
		}
		return;
	}
	if (
		event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.shiftKey &&
		!event.getModifierState?.("AltGraph") &&
		event.code === "KeyQ" &&
		!inTerminal &&
		!isNavLocked() &&
		view.session
	) {
		event.preventDefault();
		triggerQuoteSelectionOrLatest();
		return;
	}
	if (
		event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.shiftKey &&
		(event.code === "KeyP" || event.key.toLowerCase() === "p") &&
		!inTerminal &&
		!isNavLocked() &&
		!document.querySelector("dialog[open]")
	) {
		event.preventDefault();
		if (modelPicker.isOpen()) modelPicker.close(true);
		else void modelPicker.show();
		return;
	}
	if (
		event.key === "F2" &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.altKey &&
		!inTerminal &&
		!isNavLocked() &&
		view.session &&
		!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)
	) {
		event.preventDefault();
		sessionLibrary.openRenameCurrent();
		return;
	}
	const action = resolveGlobalShortcut({
		key: event.key,
		code: event.code,
		ctrlKey: event.ctrlKey,
		metaKey: event.metaKey,
		shiftKey: event.shiftKey,
		altKey: event.altKey,
		scheme: keymapScheme,
	});
	if (action === "none") return;
	const focusTarget: FocusTarget = layout.tabs.contains(document.activeElement) ? "tab" : "prompt";
	switch (action) {
		case "pick-project":
			event.preventDefault();
			pickNativeProjectFolder();
			break;
		case "new-session":
			event.preventDefault();
			layout.newSession.click();
			break;
		case "files":
			if (!view.projectWorkbench || isNavLocked() || inTerminal) return;
			event.preventDefault();
			openWorkbenchView("files");
			break;
		case "terminal":
			if (isNavLocked()) return;
			event.preventDefault();
			if (view.session && terminalDrawerOpen) {
				hideTerminalDrawer(true);
			} else {
				void openTerminalDrawer(true);
			}
			break;
		case "jump":
			if (isNavLocked() || inTerminal) return;
			event.preventDefault();
			openJumpDialog();
			break;
		case "close-tab": {
			const id = activeSessionId();
			if (!id || isNavLocked() || inTerminal) return;
			event.preventDefault();
			requestCloseTab(id);
			break;
		}
		case "tab-prev":
			if (isNavLocked() || view.tabs.length < 2) return;
			event.preventDefault();
			stepTab(-1, focusTarget);
			break;
		case "tab-next":
			if (isNavLocked() || view.tabs.length < 2) return;
			event.preventDefault();
			stepTab(1, focusTarget);
			break;
		case "tab-mru": {
			if (isNavLocked() || view.tabs.length < 2) return;
			const prevId = sessionUi.previousMruTab(activeSessionId(), view.tabs.map((tab) => tab.id));
			if (!prevId) return;
			event.preventDefault();
			void openSessionTab(prevId, focusTarget);
			break;
		}
		case "quote-selection":
			if (!selectionQuoteTarget) return;
			event.preventDefault();
			insertQuotedExcerpt(
				selectionQuoteTarget.entryIndex,
				selectionQuoteTarget.role,
				selectionQuoteTarget.text,
				selectionQuoteTarget.sourceFingerprint,
			);
			break;
	}
});
void change(() => api.view(), "none");
