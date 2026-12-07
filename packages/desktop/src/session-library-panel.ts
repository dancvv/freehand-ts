import type { DesktopBridge, Reply, Workspace } from "./protocol.js";
import { renderHighlightedText } from "./search-highlight.js";
import {
	EMPTY_TRASH_CONFIRM,
	type SessionExportFormat,
	type SessionLibraryFlag,
	type SessionLibraryItem,
	type SessionLibrarySnapshot,
	type SessionLibraryTrashItem,
	type SessionSearchHit,
	type SessionSearchResponse,
} from "./session-library-protocol.js";

export type SessionLibraryTab = "open" | "pinned" | "no-project" | "projects" | "archived" | "trash";

export interface SessionLibraryPanelOptions {
	readonly api: DesktopBridge;
	readonly sidebarAnchor: HTMLElement;
	readonly sessionMenuItems: HTMLElement;
	readonly sessionMenuStatus: HTMLElement;
	readonly sessionMenuTrigger: HTMLElement;
	readonly isSessionMenuOpen: () => boolean;
	readonly closeSessionMenu: (restoreFocus: boolean) => void;
	readonly jumpDialog: HTMLDialogElement;
	readonly jumpInput: HTMLInputElement;
	readonly jumpList: HTMLElement;
	readonly getView: () => Workspace;
	readonly isUnread: (sessionId: string) => boolean;
	readonly isRunning: (sessionId: string) => boolean;
	readonly isBusy: () => boolean;
	readonly onWorkspace: (workspace: Workspace) => void;
	readonly onOpenSession: (sessionId: string) => Promise<void>;
	readonly onSelectProject: (path: string) => Promise<void>;
	readonly onFocusSidebarFilter: () => void;
	readonly onOpenTerminal?: () => void;
	readonly onNotice: (message: string) => void;
	readonly onOpenModal: (dialog: HTMLDialogElement) => void;
	readonly onCloseModal: (dialog: HTMLDialogElement) => void;
}

interface PaletteEntry {
	readonly id?: string;
	readonly kind: "tab" | "session" | "project" | "action";
	readonly title: string;
	readonly detail: string;
	readonly snippet?: string;
	readonly running?: boolean;
	readonly archived?: boolean;
	readonly search: string;
	readonly choose: () => void;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

function unwrap<T>(reply: Reply<T>): T {
	if (!reply.ok) throw new Error(reply.error);
	return reply.data;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function shortBase(path: string): string {
	return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

export class SessionLibraryPanel {
	private snapshot: SessionLibrarySnapshot | null = null;
	private activeTab: SessionLibraryTab = "open";
	private mutating = false;

	// Mounted controls
	private readonly openLibraryBtn: HTMLButtonElement;
	private readonly newNoProjectBtn: HTMLButtonElement;
	private menuRefreshGen = 0;

	// Library dialog
	private readonly libraryDialog: HTMLDialogElement;
	private readonly librarySearch: HTMLInputElement;
	private readonly libraryTabs: HTMLElement;
	private readonly libraryBody: HTMLElement;
	private readonly libraryStatus: HTMLElement;
	private librarySearchGen = 0;
	private librarySearchTimer: ReturnType<typeof setTimeout> | null = null;
	private librarySearchResult: SessionSearchResponse | null = null;
	private libraryPointerDown = false;
	private libraryDeferredRender = false;

	// Rename dialog
	private readonly renameDialog: HTMLDialogElement;
	private readonly renameForm: HTMLFormElement;
	private readonly renameInput: HTMLInputElement;
	private readonly renameError: HTMLElement;
	private renameTargetId: string | null = null;

	// Trash confirm dialog
	private readonly trashDialog: HTMLDialogElement;
	private readonly trashCopy: HTMLElement;
	private readonly trashConfirmBtn: HTMLButtonElement;
	private trashTarget: { readonly id: string; readonly title: string } | null = null;

	// Purge / Empty trash confirm dialog
	private readonly purgeDialog: HTMLDialogElement;
	private readonly purgeTitle: HTMLElement;
	private readonly purgeCopy: HTMLElement;
	private readonly purgePathNote: HTMLElement;
	private readonly purgeInputLabel: HTMLLabelElement;
	private readonly purgeInput: HTMLInputElement;
	private readonly purgeError: HTMLElement;
	private readonly purgeConfirmBtn: HTMLButtonElement;
	private purgeMode:
		| { readonly kind: "single"; readonly id: string; readonly title: string }
		| { readonly kind: "empty"; readonly count: number }
		| null = null;

	// Toast
	private readonly toastBox: HTMLElement;
	private readonly toastText: HTMLElement;
	private readonly toastActionBtn: HTMLButtonElement;
	private toastTimer: ReturnType<typeof setTimeout> | null = null;
	private toastAction: (() => void) | null = null;

	// Jump palette state (enhances existing #jump-dialog with full-text search, archived hits & actions)
	private jumpEntries: PaletteEntry[] = [];
	private jumpSelected = -1;
	private jumpSearchGen = 0;
	private jumpSearchTimer: ReturnType<typeof setTimeout> | null = null;
	private jumpServerHits: SessionSearchResponse | null = null;
	private jumpPointerDown = false;
	private jumpDeferredRedraw = false;

	public constructor(private readonly opts: SessionLibraryPanelOptions) {
		// 1. Sidebar compact action bar (Library + New without project)
		const bar = el("div", undefined, "session-library-bar");
		this.openLibraryBtn = el("button", "Library", "quiet");
		this.openLibraryBtn.id = "open-session-library";
		this.openLibraryBtn.type = "button";
		this.openLibraryBtn.title = "Open Session Library (Open, Pinned, No project, Archived, Trash)";
		this.openLibraryBtn.addEventListener("click", () => void this.openLibrary("open"));

		this.newNoProjectBtn = el("button", "+ No project", "quiet");
		this.newNoProjectBtn.id = "new-no-project-session";
		this.newNoProjectBtn.type = "button";
		this.newNoProjectBtn.title = "Start a new conversation outside any project folder";
		this.newNoProjectBtn.addEventListener("click", () => void this.createNoProjectSession());
		bar.append(this.openLibraryBtn, this.newNoProjectBtn);
		opts.sidebarAnchor.insertAdjacentElement("afterend", bar);

		// 2. Session Library Dialog
		this.libraryDialog = el("dialog", undefined, "settings-dialog session-library-dialog");
		this.libraryDialog.id = "session-library-dialog";
		this.libraryDialog.setAttribute("aria-labelledby", "session-library-title");
		const shell = el("div", undefined, "session-library-shell");
		const header = el("header", undefined, "settings-header");
		const title = el("h2", "Session Library");
		title.id = "session-library-title";
		const headerButtons = el("div", undefined, "session-library-card-actions");
		const refreshBtn = el("button", "Refresh", "quiet");
		refreshBtn.type = "button";
		refreshBtn.id = "session-library-refresh";
		refreshBtn.addEventListener("click", () => void this.refreshSnapshot());
		const closeBtn = el("button", "×", "quiet icon-button");
		closeBtn.type = "button";
		closeBtn.id = "session-library-close";
		closeBtn.setAttribute("aria-label", "Close session library");
		closeBtn.addEventListener("click", () => opts.onCloseModal(this.libraryDialog));
		headerButtons.append(refreshBtn, closeBtn);
		header.append(title, headerButtons);

		const toolbar = el("div", undefined, "session-library-toolbar");
		this.librarySearch = el("input", undefined, "session-library-search");
		this.librarySearch.id = "session-library-search";
		this.librarySearch.type = "search";
		this.librarySearch.placeholder = "Search titles, conversation text, projects, or actions…";
		this.librarySearch.setAttribute("aria-label", "Search sessions, conversation text, projects, and actions");
		this.librarySearch.autocomplete = "off";
		this.librarySearch.addEventListener("input", () => this.onLibrarySearchInput());

		this.libraryTabs = el("div", undefined, "session-library-tabs");
		this.libraryTabs.setAttribute("role", "tablist");
		this.libraryTabs.setAttribute("aria-label", "Session library categories");
		toolbar.append(this.librarySearch, this.libraryTabs);

		this.libraryBody = el("div", undefined, "session-library-body");
		this.libraryBody.id = "session-library-body";
		this.libraryBody.addEventListener("pointerdown", () => {
			this.libraryPointerDown = true;
		});
		const releaseLibraryPointer = () => {
			this.libraryPointerDown = false;
			if (this.libraryDeferredRender) {
				this.libraryDeferredRender = false;
				setTimeout(() => {
					if (this.libraryDialog.open) this.renderLibraryBody();
				}, 0);
			}
		};
		this.libraryDialog.addEventListener("pointerup", releaseLibraryPointer);
		this.libraryDialog.addEventListener("pointercancel", releaseLibraryPointer);

		this.libraryStatus = el("p", "", "session-library-status");
		this.libraryStatus.id = "session-library-status";
		this.libraryStatus.setAttribute("role", "status");

		shell.append(header, toolbar, this.libraryBody, this.libraryStatus);
		this.libraryDialog.append(shell);
		document.body.append(this.libraryDialog);

		// 4. Rename Dialog
		this.renameDialog = el("dialog", undefined, "settings-dialog");
		this.renameDialog.id = "session-rename-dialog";
		this.renameDialog.setAttribute("aria-labelledby", "session-rename-title");
		this.renameForm = el("form");
		const renameHead = el("header", undefined, "settings-header");
		const renameTitle = el("h2", "Rename session");
		renameTitle.id = "session-rename-title";
		const renameClose = el("button", "×", "quiet icon-button");
		renameClose.type = "button";
		renameClose.setAttribute("aria-label", "Cancel rename");
		renameClose.addEventListener("click", () => opts.onCloseModal(this.renameDialog));
		renameHead.append(renameTitle, renameClose);
		const renameFields = el("div", undefined, "settings-fields");
		this.renameError = el("p", "", "settings-error");
		this.renameError.setAttribute("role", "alert");
		this.renameError.hidden = true;
		const renameLabel = el("label", "Session title");
		renameLabel.htmlFor = "session-rename-input";
		this.renameInput = el("input");
		this.renameInput.id = "session-rename-input";
		this.renameInput.type = "text";
		this.renameInput.maxLength = 200;
		this.renameInput.required = true;
		renameFields.append(this.renameError, renameLabel, this.renameInput);
		const renameFoot = el("footer", undefined, "settings-actions");
		const renameCancel = el("button", "Cancel", "quiet");
		renameCancel.type = "button";
		renameCancel.addEventListener("click", () => opts.onCloseModal(this.renameDialog));
		const renameSubmit = el("button", "Save title", "primary");
		renameSubmit.type = "submit";
		renameSubmit.id = "session-rename-save";
		renameFoot.append(renameCancel, renameSubmit);
		this.renameForm.append(renameHead, renameFields, renameFoot);
		this.renameForm.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submitRename();
		});
		this.renameDialog.append(this.renameForm);
		document.body.append(this.renameDialog);

		// 5. Move to Trash Confirm Dialog
		this.trashDialog = el("dialog", undefined, "settings-dialog");
		this.trashDialog.id = "session-trash-dialog";
		this.trashDialog.setAttribute("aria-labelledby", "session-trash-title");
		const trashHead = el("header", undefined, "settings-header");
		const trashTitle = el("h2", "Move session to Trash?");
		trashTitle.id = "session-trash-title";
		const trashX = el("button", "×", "quiet icon-button");
		trashX.type = "button";
		trashX.setAttribute("aria-label", "Cancel");
		trashX.addEventListener("click", () => opts.onCloseModal(this.trashDialog));
		trashHead.append(trashTitle, trashX);
		const trashFields = el("div", undefined, "settings-fields");
		this.trashCopy = el("p", "", "aside-copy");
		trashFields.append(this.trashCopy);
		const trashFoot = el("footer", undefined, "settings-actions");
		const trashCancel = el("button", "Cancel", "quiet");
		trashCancel.type = "button";
		trashCancel.addEventListener("click", () => opts.onCloseModal(this.trashDialog));
		this.trashConfirmBtn = el("button", "Move to Trash", "primary");
		this.trashConfirmBtn.type = "button";
		this.trashConfirmBtn.id = "session-trash-confirm";
		this.trashConfirmBtn.addEventListener("click", () => void this.confirmTrash());
		trashFoot.append(trashCancel, this.trashConfirmBtn);
		this.trashDialog.append(trashHead, trashFields, trashFoot);
		document.body.append(this.trashDialog);

		// 6. Purge / Empty Trash Confirm Dialog (explicit confirmation required!)
		this.purgeDialog = el("dialog", undefined, "settings-dialog");
		this.purgeDialog.id = "session-purge-dialog";
		this.purgeDialog.setAttribute("aria-labelledby", "session-purge-title");
		const purgeForm = el("form");
		const purgeHead = el("header", undefined, "settings-header");
		this.purgeTitle = el("h2", "Delete permanently");
		this.purgeTitle.id = "session-purge-title";
		const purgeX = el("button", "×", "quiet icon-button");
		purgeX.type = "button";
		purgeX.setAttribute("aria-label", "Cancel");
		purgeX.addEventListener("click", () => opts.onCloseModal(this.purgeDialog));
		purgeHead.append(this.purgeTitle, purgeX);
		const purgeFields = el("div", undefined, "settings-fields");
		this.purgeError = el("p", "", "settings-error");
		this.purgeError.setAttribute("role", "alert");
		this.purgeError.hidden = true;
		this.purgeCopy = el("p", "", "aside-copy");
		this.purgePathNote = el("p", "", "session-library-mono");
		this.purgeInputLabel = el("label", "Confirmation");
		this.purgeInputLabel.htmlFor = "session-purge-confirm-input";
		this.purgeInput = el("input", undefined, "session-library-confirm-input");
		this.purgeInput.id = "session-purge-confirm-input";
		this.purgeInput.type = "text";
		this.purgeInput.autocomplete = "off";
		this.purgeInput.spellcheck = false;
		this.purgeInput.addEventListener("input", () => this.syncPurgeConfirmButton());
		purgeFields.append(this.purgeError, this.purgeCopy, this.purgePathNote, this.purgeInputLabel, this.purgeInput);
		const purgeFoot = el("footer", undefined, "settings-actions");
		const purgeCancel = el("button", "Cancel", "quiet");
		purgeCancel.type = "button";
		purgeCancel.addEventListener("click", () => opts.onCloseModal(this.purgeDialog));
		this.purgeConfirmBtn = el("button", "Delete permanently", "primary");
		this.purgeConfirmBtn.type = "submit";
		this.purgeConfirmBtn.id = "session-purge-confirm";
		this.purgeConfirmBtn.disabled = true;
		purgeFoot.append(purgeCancel, this.purgeConfirmBtn);
		purgeForm.append(purgeHead, purgeFields, purgeFoot);
		purgeForm.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.submitPurgeOrEmpty();
		});
		this.purgeDialog.append(purgeForm);
		document.body.append(this.purgeDialog);

		// 7. Toast banner with Undo support
		this.toastBox = el("div", undefined, "session-library-toast");
		this.toastBox.id = "session-library-toast";
		this.toastBox.setAttribute("role", "status");
		this.toastBox.hidden = true;
		this.toastText = el("span");
		this.toastActionBtn = el("button", "Undo", "outline");
		this.toastActionBtn.type = "button";
		this.toastActionBtn.id = "session-library-toast-undo";
		this.toastActionBtn.hidden = true;
		this.toastActionBtn.addEventListener("click", () => {
			const action = this.toastAction;
			this.hideToast();
			action?.();
		});
		const toastDismiss = el("button", "×", "quiet icon-button");
		toastDismiss.type = "button";
		toastDismiss.setAttribute("aria-label", "Dismiss notification");
		toastDismiss.addEventListener("click", () => this.hideToast());
		this.toastBox.append(this.toastText, this.toastActionBtn, toastDismiss);
		document.body.append(this.toastBox);

		// 8. Pointer protection on #jump-list so async search results cannot remove a pressed row
		opts.jumpList.addEventListener("pointerdown", () => {
			this.jumpPointerDown = true;
		});
		const releaseJumpPointer = () => {
			this.jumpPointerDown = false;
			if (this.jumpDeferredRedraw) {
				this.jumpDeferredRedraw = false;
				setTimeout(() => {
					if (opts.jumpDialog.open) this.renderJumpList();
				}, 0);
			}
		};
		opts.jumpDialog.addEventListener("pointerup", releaseJumpPointer);
		opts.jumpDialog.addEventListener("pointercancel", releaseJumpPointer);
	}

	public sync(workspace: Workspace): void {
		this.syncControls(workspace);
		if (this.libraryDialog.open) {
			void this.refreshSnapshot();
		}
	}

	public syncControls(workspace: Workspace): void {
		const busy = this.opts.isBusy() || this.mutating;
		this.openLibraryBtn.disabled = busy;
		this.newNoProjectBtn.disabled = busy;
		if (workspace.session === null) {
			this.opts.sessionMenuStatus.textContent = "";
			this.opts.sessionMenuStatus.hidden = true;
			this.opts.sessionMenuItems.replaceChildren();
		}
	}

	public async openLibrary(tab: SessionLibraryTab = "open"): Promise<void> {
		this.opts.closeSessionMenu(false);
		this.activeTab = tab;
		this.librarySearch.value = "";
		this.librarySearchResult = null;
		this.opts.onOpenModal(this.libraryDialog);
		await this.refreshSnapshot();
		this.librarySearch.focus();
	}

	public openRenameCurrent(): void {
		const view = this.opts.getView();
		const session = view.session;
		if (!session) return;
		const id = session.meter.sessionId;
		this.openRenameDialog(id, session.title);
	}

	// ---- Enhanced Global Search (#jump-dialog) ----

	public openJumpDialog(): void {
		if (this.opts.isBusy()) return;
		this.opts.closeSessionMenu(false);
		this.opts.jumpInput.value = "";
		this.jumpServerHits = null;
		this.jumpSearchGen++;
		if (this.jumpSearchTimer) clearTimeout(this.jumpSearchTimer);
		this.opts.onOpenModal(this.opts.jumpDialog);
		this.renderJumpList();
		this.opts.jumpInput.focus();
	}

	public onJumpInput(): void {
		const query = this.opts.jumpInput.value.trim();
		const mine = ++this.jumpSearchGen;
		if (this.jumpSearchTimer) clearTimeout(this.jumpSearchTimer);
		if (!query) {
			this.jumpServerHits = null;
			this.renderJumpList();
			return;
		}
		this.renderJumpList();
		this.jumpSearchTimer = setTimeout(async () => {
			try {
				const found = unwrap(await this.opts.api.sessionLibrarySearch(query));
				if (mine !== this.jumpSearchGen || !this.opts.jumpDialog.open) return;
				this.jumpServerHits = found;
				this.renderJumpList();
			} catch {
				// Keep local jump options usable if search fails.
			}
		}, 90);
	}

	public onJumpKeydown(event: KeyboardEvent): boolean {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			this.highlightJump(this.jumpSelected + (event.key === "ArrowDown" ? 1 : -1), true);
			return true;
		}
		if (event.key === "Enter" && this.jumpSelected >= 0) {
			event.preventDefault();
			const picked = this.jumpEntries[this.jumpSelected];
			if (picked) {
				this.opts.onCloseModal(this.opts.jumpDialog);
				picked.choose();
			}
			return true;
		}
		return false;
	}

	private buildJumpEntries(query: string): PaletteEntry[] {
		const view = this.opts.getView();
		const entries: PaletteEntry[] = [];
		const seenSessionIds = new Set<string>();
		const projectNames = this.disambiguatedProjectMap(view);

		const formatLocation = (project: string | null, cwd: string): string => {
			if (project && projectNames.has(project)) return projectNames.get(project) ?? shortBase(project);
			if (project) return shortBase(project);
			if (!cwd) return "No project";
			return "No project";
		};

		const pushLocalSession = (
			item: { readonly id: string; readonly title: string; readonly project: string | null; readonly cwd: string; readonly archived?: boolean; readonly pinned?: boolean },
			kind: "tab" | "session",
		) => {
			if (seenSessionIds.has(item.id)) return;
			seenSessionIds.add(item.id);
			const loc = formatLocation(item.project, item.cwd);
			const running = this.opts.isRunning(item.id);
			const detailParts = [
				kind === "tab" ? "Open tab" : "Session",
				...(item.pinned ? ["Pinned"] : []),
				...(item.archived ? ["Archived"] : []),
				...(running ? ["Running"] : []),
				loc,
			];
			entries.push({
				id: item.id,
				kind,
				title: item.title,
				detail: detailParts.join(" · "),
				running,
				archived: Boolean(item.archived),
				search: `${item.title} ${loc} ${item.project ?? ""} ${item.cwd} ${kind} ${running ? "running" : ""} ${item.archived ? "archived" : ""}`.toLowerCase(),
				choose: () => { void this.opts.onOpenSession(item.id); },
			});
		};

		// 1. Open tabs first
		for (const tab of view.tabs) pushLocalSession(tab, "tab");

		// 2. Server full-text search hits (including archived sessions & body snippets!)
		if (query && this.jumpServerHits && this.jumpServerHits.query.toLowerCase() === query.toLowerCase()) {
			for (const hit of this.jumpServerHits.hits) {
				if (seenSessionIds.has(hit.item.id)) {
					// If an already-added open tab matched in body/project, upgrade its snippet, badges, and search terms.
					const existingIndex = entries.findIndex((e) => e.id === hit.item.id);
					if (existingIndex >= 0) {
						const existing = entries[existingIndex]!;
						const detailParts = [
							existing.kind === "tab" ? "Open tab" : "Session",
							...(hit.item.pinned ? ["Pinned"] : []),
							...(hit.item.archived ? ["Archived"] : []),
							...(hit.item.running ? ["Running"] : []),
							hit.item.projectName,
						];
						entries[existingIndex] = {
							...existing,
							detail: detailParts.join(" · "),
							snippet: hit.snippet || existing.snippet,
							archived: hit.item.archived,
							search: `${existing.search} ${query} ${hit.item.projectName} ${hit.snippet}`.toLowerCase(),
						};
					}
					continue;
				}
				seenSessionIds.add(hit.item.id);
				const detailParts = [
					hit.item.archived ? "Archived" : hit.item.pinned ? "Pinned" : "Session",
					...(hit.item.running ? ["Running"] : []),
					hit.item.projectName,
				];
				entries.push({
					id: hit.item.id,
					kind: "session",
					title: hit.item.title,
					detail: detailParts.join(" · "),
					snippet: hit.snippet || undefined,
					running: hit.item.running,
					archived: hit.item.archived,
					search: `${query} ${hit.item.title} ${hit.item.projectName} ${hit.snippet}`.toLowerCase(),
					choose: () => { void this.opts.onOpenSession(hit.item.id); },
				});
			}
		}

		// 3. Local project groups & recent sessions
		for (const group of view.projectGroups) {
			for (const s of group.sessions) pushLocalSession(s, "session");
		}
		for (const s of view.recent) pushLocalSession(s, "session");

		for (const { path } of view.projectGroups) {
			const title = projectNames.get(path) ?? shortBase(path);
			entries.push({
				kind: "project",
				title,
				detail: `Project · ${path}`,
				search: `${title} ${path} project`.toLowerCase(),
				choose: () => { void this.opts.onSelectProject(path); },
			});
		}

		// 5. Actions (official Global Search actions)
		const currentSession = view.session;
		const actions: PaletteEntry[] = [
			{
				kind: "action",
				title: "Open Session Library",
				detail: "Action · Browse Open, Pinned, No project, Archived, and Trash",
				search: "open session library archived trash pinned no project action",
				choose: () => { void this.openLibrary("open"); },
			},
			{
				kind: "action",
				title: "New conversation (No project)",
				detail: "Action · Start outside any project folder",
				search: "new conversation no project without project action",
				choose: () => { void this.createNoProjectSession(); },
			},
			{
				kind: "action",
				title: "Archived sessions",
				detail: "Action · View and restore archived conversations",
				search: "archived sessions conversations unarchive action",
				choose: () => { void this.openLibrary("archived"); },
			},
			{
				kind: "action",
				title: "Trash",
				detail: "Action · Restore or permanently delete trashed sessions",
				search: "trash deleted restore empty trash action",
				choose: () => { void this.openLibrary("trash"); },
			},
			{
				kind: "action",
				title: "Filter sidebar sessions",
				detail: "Action · Focus the sidebar filter box",
				search: "filter sidebar sessions search action",
				choose: () => { this.opts.onFocusSidebarFilter(); },
			},
			...(this.opts.onOpenTerminal
				? [{
					kind: "action" as const,
					title: "Open terminal",
					detail: currentSession
						? "Action · Open integrated terminal"
						: "Action · Create an empty session and open terminal",
					search: "open terminal shell pty console workbench action",
					choose: () => { this.opts.onOpenTerminal?.(); },
				}]
				: []),
		];
		if (currentSession) {
			const sid = currentSession.meter.sessionId;
			const currentTitle = currentSession.title;
			actions.push(
				{
					kind: "action",
					title: "Rename current session",
					detail: `Action · F2 · ${currentTitle}`,
					search: `rename session title f2 action ${currentTitle}`.toLowerCase(),
					choose: () => { this.openRenameDialog(sid, currentTitle); },
				},
				{
					kind: "action",
					title: "Export current session as HTML",
					detail: `Action · Save web page · ${currentTitle}`,
					search: `export html web page save current session action ${currentTitle}`.toLowerCase(),
					choose: () => { void this.exportSession(sid, "html"); },
				},
				{
					kind: "action",
					title: "Export current session as Markdown",
					detail: `Action · Save .md · ${currentTitle}`,
					search: `export markdown md save current session action ${currentTitle}`.toLowerCase(),
					choose: () => { void this.exportSession(sid, "md"); },
				},
			);
		}
		entries.push(...actions);

		const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
		if (!terms.length) return entries;
		return entries.filter((entry) => terms.every((term) => entry.search.includes(term)));
	}

	private renderJumpList(): void {
		if (this.jumpPointerDown) {
			this.jumpDeferredRedraw = true;
			return;
		}
		const query = this.opts.jumpInput.value.trim();
		this.jumpEntries = this.buildJumpEntries(query);
		this.jumpSelected = -1;
		this.opts.jumpInput.removeAttribute("aria-activedescendant");
		if (!this.jumpEntries.length) {
			this.opts.jumpList.replaceChildren(el("p", "No matching tabs, sessions, projects, or actions.", "aside-copy"));
			return;
		}
		const fragment = document.createDocumentFragment();
		this.jumpEntries.forEach((entry, index) => {
			const row = el("button", undefined, "palette-item");
			row.type = "button";
			row.id = `jump-option-${index}`;
			row.tabIndex = -1;
			row.setAttribute("role", "option");
			row.setAttribute("aria-selected", "false");
			row.dataset.jumpKind = entry.kind;
			const main = el("span", undefined, "palette-item-main");
			const head = el("span", undefined, "palette-item-head");
			if (entry.running) {
				const dot = el("span", undefined, "run-dot");
				dot.setAttribute("aria-hidden", "true");
				head.append(dot);
			}
			head.append(el("span", entry.title, "palette-item-title"));
			main.append(head);
			if (entry.snippet) {
				row.classList.add("hit");
				const snippetEl = el("span", undefined, "palette-item-snippet");
				renderHighlightedText(snippetEl, entry.snippet, query, 24);
				main.append(snippetEl);
			}
			row.append(main, el("span", entry.detail, "palette-item-detail"));
			row.addEventListener("mouseenter", () => this.highlightJump(index));
			row.addEventListener("click", () => {
				this.opts.onCloseModal(this.opts.jumpDialog);
				entry.choose();
			});
			fragment.append(row);
		});
		this.opts.jumpList.replaceChildren(fragment);
		this.opts.jumpList.scrollTop = 0;
		this.highlightJump(0);
	}

	private highlightJump(nextIndex: number, scrollIntoView = false): void {
		if (!this.jumpEntries.length) return;
		const prev = this.opts.jumpList.children[this.jumpSelected];
		prev?.classList.remove("active");
		prev?.setAttribute("aria-selected", "false");
		this.jumpSelected = (nextIndex + this.jumpEntries.length) % this.jumpEntries.length;
		const row = this.opts.jumpList.children[this.jumpSelected];
		if (row instanceof HTMLElement) {
			row.classList.add("active");
			row.setAttribute("aria-selected", "true");
			this.opts.jumpInput.setAttribute("aria-activedescendant", row.id);
			if (scrollIntoView) row.scrollIntoView({ block: "nearest" });
		}
	}

	private disambiguatedProjectMap(view: Workspace): Map<string, string> {
		const paths = [...new Set([
			...view.projectGroups.map((g) => g.path),
			...view.recent.map((s) => s.project).filter((p): p is string => Boolean(p)),
			...view.tabs.map((s) => s.project).filter((p): p is string => Boolean(p)),
		])];
		const baseCounts = new Map<string, number>();
		for (const p of paths) {
			const b = shortBase(p);
			baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
		}
		const map = new Map<string, string>();
		for (const p of paths) {
			const parts = p.split(/[\\/]/).filter(Boolean);
			const b = parts.at(-1) || p;
			map.set(p, (baseCounts.get(b) ?? 0) > 1 && parts.length >= 2 ? parts.slice(-2).join("/") : b);
		}
		return map;
	}

	// ---- Unified Current Session Menu Items ----

	public populateSessionMenu(): void {
		const view = this.opts.getView();
		if (!view.session) {
			this.opts.sessionMenuStatus.textContent = "";
			this.opts.sessionMenuStatus.hidden = true;
			this.opts.sessionMenuItems.replaceChildren();
			return;
		}
		const sid = view.session.meter.sessionId;
		const title = view.session.title;
		const cached = this.snapshot ? this.findItemInSnapshot(this.snapshot, sid) : null;
		const viewSummary = this.findSummaryInView(view, sid);
		this.renderUnifiedMenuItems(sid, title, cached, viewSummary);

		const gen = ++this.menuRefreshGen;
		void (async () => {
			try {
				const latest = unwrap(await this.opts.api.sessionLibrarySnapshot());
				if (gen !== this.menuRefreshGen || !this.opts.isSessionMenuOpen()) return;
				const currentView = this.opts.getView();
				if (currentView.session?.meter.sessionId !== sid) return;
				this.snapshot = latest;
				const activeAction = document.activeElement instanceof HTMLButtonElement
					&& this.opts.sessionMenuItems.contains(document.activeElement)
					? document.activeElement.dataset.sessionAction ?? null
					: null;
				this.renderUnifiedMenuItems(sid, currentView.session.title, this.findItemInSnapshot(latest, sid), this.findSummaryInView(currentView, sid));
				if (activeAction) {
					const matching = this.opts.sessionMenuItems.querySelector<HTMLButtonElement>(`button[data-session-action="${activeAction}"]:not(:disabled)`);
					matching?.focus({ preventScroll: true });
				}
			} catch {
				// Keep the synchronous menu actions usable if snapshot refresh fails.
			}
		})();
	}

	private findSummaryInView(view: Workspace, id: string): { readonly pinned?: boolean; readonly archived?: boolean } | null {
		for (const item of view.tabs) if (item.id === id) return item;
		for (const item of view.recent) if (item.id === id) return item;
		for (const group of view.projectGroups) {
			for (const item of group.sessions) if (item.id === id) return item;
		}
		return null;
	}

	private findItemInSnapshot(snap: SessionLibrarySnapshot, id: string): SessionLibraryItem | null {
		for (const list of [snap.open, snap.pinned, snap.noProject, snap.archived, ...Object.values(snap.projectSessions)]) {
			const hit = list.find((item) => item.id === id);
			if (hit) return hit;
		}
		return null;
	}

	private renderUnifiedMenuItems(
		id: string,
		title: string,
		item: SessionLibraryItem | null,
		fallback: { readonly pinned?: boolean; readonly archived?: boolean } | null,
	): void {
		const pinned = Boolean(item?.pinned ?? fallback?.pinned);
		const archived = Boolean(item?.archived ?? fallback?.archived);
		const running = Boolean(item?.running) || this.opts.isRunning(id);
		const externalPid = item?.externalOwnerPid ?? null;
		const lockedElsewhere = externalPid !== null;

		const statusEl = this.opts.sessionMenuStatus;
		if (lockedElsewhere) {
			statusEl.textContent = `Active in another process (PID ${externalPid}) · Read-only`;
			statusEl.hidden = false;
		} else if (running) {
			statusEl.textContent = "Turn running · Archive & Trash disabled";
			statusEl.hidden = false;
		} else if (archived) {
			statusEl.textContent = "Archived session · Hidden from main list";
			statusEl.hidden = false;
		} else {
			statusEl.textContent = "";
			statusEl.hidden = true;
		}

		const fragment = document.createDocumentFragment();
		const addItem = (
			label: string,
			action: string,
			handler: () => void,
			options?: { disabled?: boolean; danger?: boolean; hint?: string; opensDialog?: boolean },
		) => {
			const btn = el("button", undefined, "session-menu-item");
			btn.type = "button";
			btn.setAttribute("role", "menuitem");
			btn.dataset.sessionAction = action;
			if (options?.danger) btn.classList.add("danger");
			if (options?.disabled) btn.disabled = true;
			btn.append(el("span", label));
			if (options?.hint) btn.append(el("kbd", options.hint));
			btn.addEventListener("click", () => {
				if (options?.opensDialog) {
					this.opts.closeSessionMenu(true);
					handler();
				} else {
					this.opts.closeSessionMenu(true);
					handler();
				}
			});
			fragment.append(btn);
		};

		addItem("Rename…", "rename", () => this.openRenameDialog(id, title), { disabled: lockedElsewhere, hint: "F2", opensDialog: true });
		if (!archived) {
			addItem(pinned ? "Unpin" : "Pin to top", "pin", () => void this.setFlag(id, "pinned", !pinned), { disabled: lockedElsewhere });
		}
		addItem(archived ? "Unarchive" : "Archive", "archive", () => void this.setFlag(id, "archived", !archived), {
			disabled: lockedElsewhere || (!archived && running),
		});
		const sep1 = el("div", undefined, "session-menu-sep");
		sep1.setAttribute("role", "separator");
		fragment.append(sep1);
		addItem("Export as HTML…", "export-html", () => void this.exportSession(id, "html"));
		addItem("Export as Markdown…", "export-md", () => void this.exportSession(id, "md"));
		const sep2 = el("div", undefined, "session-menu-sep");
		sep2.setAttribute("role", "separator");
		fragment.append(sep2);
		addItem("Move to Trash…", "trash", () => this.openTrashDialog(id, title), {
			disabled: lockedElsewhere || running,
			danger: true,
			opensDialog: true,
		});
		addItem("Open Session Library…", "library", () => void this.openLibrary("open"), { opensDialog: true });

		this.opts.sessionMenuItems.replaceChildren(fragment);
	}

	// ---- Library Dialog Rendering ----

	private async refreshSnapshot(): Promise<void> {
		this.libraryStatus.textContent = "Loading sessions…";
		try {
			this.snapshot = unwrap(await this.opts.api.sessionLibrarySnapshot());
			this.renderLibraryTabs();
			this.renderLibraryBody();
			this.libraryStatus.textContent = "";
		} catch (error) {
			this.libraryStatus.textContent = errorText(error);
		}
	}

	private onLibrarySearchInput(): void {
		const query = this.librarySearch.value.trim();
		const mine = ++this.librarySearchGen;
		if (this.librarySearchTimer) clearTimeout(this.librarySearchTimer);
		if (!query) {
			this.librarySearchResult = null;
			this.libraryStatus.textContent = "";
			this.renderLibraryTabs();
			this.renderLibraryBody();
			return;
		}
		this.libraryTabs.hidden = true;
		this.libraryStatus.textContent = "Searching conversations…";
		this.librarySearchTimer = setTimeout(async () => {
			try {
				const res = unwrap(await this.opts.api.sessionLibrarySearch(query));
				if (mine !== this.librarySearchGen || !this.libraryDialog.open) return;
				this.librarySearchResult = res;
				this.libraryStatus.textContent = `${res.hits.length} session match${res.hits.length === 1 ? "" : "es"} · ${res.projects.length} project${res.projects.length === 1 ? "" : "s"}`;
				this.renderLibraryBody();
			} catch (error) {
				if (mine === this.librarySearchGen) this.libraryStatus.textContent = errorText(error);
			}
		}, 100);
	}

	private renderLibraryTabs(): void {
		const snap = this.snapshot;
		const searching = this.librarySearch.value.trim().length > 0;
		this.libraryTabs.hidden = searching;
		if (!snap) return;

		const tabs: readonly { readonly id: SessionLibraryTab; readonly label: string; readonly count: number }[] = [
			{ id: "open", label: "Open", count: snap.open.length },
			{ id: "pinned", label: "Pinned", count: snap.pinned.length },
			{ id: "no-project", label: "No project", count: snap.noProject.length },
			{ id: "projects", label: "Projects", count: snap.projects.length },
			{ id: "archived", label: "Archived", count: snap.archived.length },
			{ id: "trash", label: "Trash", count: snap.trash.length },
		];
		const fragment = document.createDocumentFragment();
		for (const tab of tabs) {
			const btn = el("button", undefined, "session-library-tab");
			btn.type = "button";
			btn.setAttribute("role", "tab");
			btn.setAttribute("aria-selected", String(this.activeTab === tab.id));
			btn.dataset.libraryTab = tab.id;
			btn.append(el("span", tab.label), el("span", String(tab.count), "session-library-count"));
			btn.addEventListener("click", () => {
				this.activeTab = tab.id;
				this.renderLibraryTabs();
				this.renderLibraryBody();
			});
			fragment.append(btn);
		}
		this.libraryTabs.replaceChildren(fragment);
	}

	private renderLibraryBody(): void {
		if (this.libraryPointerDown) {
			this.libraryDeferredRender = true;
			return;
		}
		const snap = this.snapshot;
		if (!snap) return;

		const query = this.librarySearch.value.trim();
		if (query) {
			this.renderLibrarySearchResults(query);
			return;
		}

		const fragment = document.createDocumentFragment();
		if (this.activeTab === "open") {
			if (snap.open.length === 0) {
				fragment.append(el("p", "No open session tabs. Pick a session from another category or start a new one.", "session-library-empty"));
			} else {
				for (const item of snap.open) fragment.append(this.createSessionCard(item));
			}
		} else if (this.activeTab === "pinned") {
			if (snap.pinned.length === 0) {
				fragment.append(el("p", "No pinned sessions yet. Pin any session to keep it at the top across projects.", "session-library-empty"));
			} else {
				for (const item of snap.pinned) fragment.append(this.createSessionCard(item));
			}
		} else if (this.activeTab === "no-project") {
			const banner = el("div", undefined, "session-library-banner");
			const copy = el("div");
			copy.append(
				el("p", "Sessions outside a project use isolated persistent workspaces under FreeHandTS’s data directory. Archiving or deleting a conversation never deletes its workspace files."),
				el("p", snap.workspaceRoot, "session-library-mono"),
			);
			const createBtn = el("button", "+ New without project", "primary");
			createBtn.type = "button";
			createBtn.id = "library-new-no-project";
			createBtn.addEventListener("click", () => void this.createNoProjectSession(true));
			banner.append(copy, createBtn);
			fragment.append(banner);

			if (snap.noProject.length === 0) {
				fragment.append(el("p", "No standalone conversations yet.", "session-library-empty"));
			} else {
				for (const item of snap.noProject) fragment.append(this.createSessionCard(item));
			}
		} else if (this.activeTab === "projects") {
			if (snap.projects.length === 0) {
				fragment.append(el("p", "No projects registered yet.", "session-library-empty"));
			} else {
				for (const project of snap.projects) {
					const head = el("div", undefined, "session-library-section-head");
					const label = `${project.name}${project.missing ? " (missing folder)" : ""} · ${project.count} active${project.archivedCount > 0 ? ` · ${project.archivedCount} archived` : ""}`;
					head.append(el("span", label));
					if (this.opts.getView().projectGroups.some((group) => group.path === project.path)) {
						const focusBtn = el("button", "Select project", "quiet");
						focusBtn.type = "button";
						focusBtn.addEventListener("click", () => {
							this.opts.onCloseModal(this.libraryDialog);
							void this.opts.onSelectProject(project.path);
						});
						head.append(focusBtn);
					}
					fragment.append(head);
					const pathHint = el("p", project.path, "session-library-mono");
					pathHint.style.margin = "0 0 4px";
					fragment.append(pathHint);
					const sessions = snap.projectSessions[project.path] ?? [];
					if (sessions.length === 0) {
						fragment.append(el("p", project.archivedCount > 0 ? "All sessions in this project are archived." : "No sessions in this project yet.", "session-library-empty"));
					} else {
						for (const item of sessions) fragment.append(this.createSessionCard(item));
					}
				}
			}
		} else if (this.activeTab === "archived") {
			const banner = el("div", undefined, "session-library-banner");
			banner.append(el("p", "Archived sessions stay out of the main sidebar lists while remaining searchable by title, project, and conversation text."));
			fragment.append(banner);
			if (snap.archived.length === 0) {
				fragment.append(el("p", "No archived sessions.", "session-library-empty"));
			} else {
				for (const item of snap.archived) fragment.append(this.createSessionCard(item));
			}
		} else if (this.activeTab === "trash") {
			const banner = el("div", undefined, "session-library-banner");
			const copy = el("div");
			copy.append(
				el("p", "Restoring brings back session history, attachments, and snapshots. Permanently deleting or emptying Trash only removes session records inside FreeHandTS’s Trash folder—project folders and No-project workspace files stay untouched."),
				el("p", snap.trashRoot, "session-library-mono"),
			);
			const emptyBtn = el("button", "Empty Trash…", "danger");
			emptyBtn.type = "button";
			emptyBtn.id = "library-empty-trash";
			emptyBtn.disabled = snap.trash.length === 0 || this.mutating;
			emptyBtn.addEventListener("click", () => this.openEmptyTrashDialog(snap.trash.length));
			banner.append(copy, emptyBtn);
			fragment.append(banner);

			if (snap.trash.length === 0) {
				fragment.append(el("p", "Trash is empty.", "session-library-empty"));
			} else {
				for (const item of snap.trash) fragment.append(this.createTrashCard(item));
			}
		}

		this.libraryBody.replaceChildren(fragment);
	}

	private renderLibrarySearchResults(query: string): void {
		const res = this.librarySearchResult;
		const fragment = document.createDocumentFragment();
		const qLower = query.toLowerCase();

		// Matching UI Actions
		const actionCandidates = [
			{ label: "New conversation (No project)", detail: "Start outside any project folder", run: () => void this.createNoProjectSession(true) },
			{ label: "View Archived sessions", detail: "Switch to Archived tab", run: () => { this.librarySearch.value = ""; this.activeTab = "archived"; this.renderLibraryTabs(); this.renderLibraryBody(); } },
			{ label: "View Trash", detail: "Restore or permanently delete trashed sessions", run: () => { this.librarySearch.value = ""; this.activeTab = "trash"; this.renderLibraryTabs(); this.renderLibraryBody(); } },
		];
		const matchedActions = actionCandidates.filter((a) => `${a.label} ${a.detail}`.toLowerCase().includes(qLower));

		if (res && res.hits.length > 0) {
			fragment.append(el("div", `Sessions (${res.hits.length})`, "session-library-section-head"));
			for (const hit of res.hits) {
				fragment.append(this.createSessionCard(hit.item, hit));
			}
		}
		if (res && res.projects.length > 0) {
			fragment.append(el("div", `Projects (${res.projects.length})`, "session-library-section-head"));
			for (const p of res.projects) {
				const card = el("div", undefined, "session-library-card");
				card.dataset.libraryProject = p.path;
				const main = el("div", undefined, "session-library-card-main");
				main.append(
					el("div", p.name, "session-library-card-title"),
					el("div", `${p.path} · ${p.count} active${p.archivedCount ? ` · ${p.archivedCount} archived` : ""}`, "session-library-card-meta"),
				);
				const actions = el("div", undefined, "session-library-card-actions");
				if (this.opts.getView().projectGroups.some((group) => group.path === p.path)) {
					const openBtn = el("button", "Select", "outline");
					openBtn.type = "button";
					openBtn.addEventListener("click", () => {
						this.opts.onCloseModal(this.libraryDialog);
						void this.opts.onSelectProject(p.path);
					});
					actions.append(openBtn);
				}
				card.append(main, actions);
				fragment.append(card);
			}
		}
		if (matchedActions.length > 0) {
			fragment.append(el("div", `Actions (${matchedActions.length})`, "session-library-section-head"));
			for (const act of matchedActions) {
				const card = el("div", undefined, "session-library-card");
				const main = el("div", undefined, "session-library-card-main");
				main.append(el("div", act.label, "session-library-card-title"), el("div", act.detail, "session-library-card-meta"));
				const actions = el("div", undefined, "session-library-card-actions");
				const runBtn = el("button", "Run", "outline");
				runBtn.type = "button";
				runBtn.addEventListener("click", act.run);
				actions.append(runBtn);
				card.append(main, actions);
				fragment.append(card);
			}
		}
		if (!fragment.childElementCount) {
			fragment.append(el("p", `No matching sessions, projects, or actions for “${query}”.`, "session-library-empty"));
		}
		this.libraryBody.replaceChildren(fragment);
	}

	private createSessionCard(item: SessionLibraryItem, searchHit?: SessionSearchHit): HTMLElement {
		const card = el("div", undefined, "session-library-card");
		card.dataset.librarySessionId = item.id;
		const main = el("div", undefined, "session-library-card-main");
		const titleEl = el("div", item.title, "session-library-card-title");
		const meta = el("div", undefined, "session-library-card-meta");
		meta.append(el("span", item.projectName), el("span", "·"), el("span", dateFormat.format(new Date(item.updated * 1000))));

		const addPill = (text: string, cls?: string) => {
			meta.append(el("span", text, `session-library-pill${cls ? ` ${cls}` : ""}`));
		};
		const isRunning = item.running || this.opts.isRunning(item.id);
		const isUnread = this.opts.isUnread(item.id) && this.opts.getView().session?.meter.sessionId !== item.id;
		if (item.open) addPill("Open");
		if (item.pinned) addPill("Pinned");
		if (item.archived) addPill("Archived", "archived");
		if (isRunning) addPill("Running", "running");
		else if (isUnread) addPill("Unread", "unread");
		if (item.externalOwnerPid !== null) addPill(`Active elsewhere (PID ${item.externalOwnerPid})`, "locked");
		if (item.legacy) addPill("Legacy");
		if (item.missingCwd) addPill("Missing folder");

		main.append(titleEl, meta);
		if (searchHit?.snippet) {
			const snippetEl = el("div", undefined, "session-library-snippet");
			renderHighlightedText(snippetEl, searchHit.snippet, this.librarySearch.value.trim(), 32);
			main.append(snippetEl);
		}

		const lockedElsewhere = item.externalOwnerPid !== null;
		const actions = el("div", undefined, "session-library-card-actions");
		const addBtn = (label: string, actionName: string, onClick: () => void, options?: { disabled?: boolean; danger?: boolean; title?: string }) => {
			const btn = el("button", label);
			btn.type = "button";
			btn.dataset.rowAction = actionName;
			btn.setAttribute("aria-label", `${label} ${item.title}`);
			if (options?.danger) btn.classList.add("danger");
			if (options?.disabled || this.mutating) btn.disabled = true;
			if (options?.title) btn.title = options.title;
			btn.addEventListener("click", onClick);
			actions.append(btn);
		};

		addBtn("Open", "open", () => {
			this.opts.onCloseModal(this.libraryDialog);
			void this.opts.onOpenSession(item.id);
		});
		addBtn("Rename", "rename", () => this.openRenameDialog(item.id, item.title), {
			disabled: lockedElsewhere,
			title: lockedElsewhere ? "Blocked while active in another process" : "Rename session",
		});
		if (!item.archived) {
			addBtn(item.pinned ? "Unpin" : "Pin", "pin", () => void this.setFlag(item.id, "pinned", !item.pinned), {
				disabled: lockedElsewhere,
			});
		}
		addBtn(item.archived ? "Unarchive" : "Archive", "archive", () => void this.setFlag(item.id, "archived", !item.archived), {
			disabled: lockedElsewhere || (!item.archived && isRunning),
			title: isRunning && !item.archived ? "Stop this session before archiving it" : undefined,
		});
		addBtn("HTML", "export-html", () => void this.exportSession(item.id, "html"), { title: "Export as HTML" });
		addBtn("MD", "export-md", () => void this.exportSession(item.id, "md"), { title: "Export as Markdown" });
		addBtn("Trash", "trash", () => this.openTrashDialog(item.id, item.title), {
			disabled: lockedElsewhere || isRunning,
			danger: true,
			title: lockedElsewhere || isRunning ? "Stop this session before moving it to Trash" : "Move to Trash",
		});

		card.append(main, actions);
		return card;
	}

	private createTrashCard(item: SessionLibraryTrashItem): HTMLElement {
		const card = el("div", undefined, "session-library-card");
		card.dataset.trashSessionId = item.id;
		const main = el("div", undefined, "session-library-card-main");
		main.append(
			el("div", item.title || item.id, "session-library-card-title"),
			el("div", `${item.projectName} · ${item.id} · ${dateFormat.format(new Date(item.updated * 1000))}`, "session-library-card-meta"),
		);
		const actions = el("div", undefined, "session-library-card-actions");
		const restoreBtn = el("button", "Restore");
		restoreBtn.type = "button";
		restoreBtn.dataset.rowAction = "restore";
		restoreBtn.setAttribute("aria-label", `Restore ${item.title || item.id}`);
		restoreBtn.disabled = this.mutating;
		restoreBtn.addEventListener("click", () => void this.restoreFromTrash(item.id));

		const purgeBtn = el("button", "Delete permanently…", "danger");
		purgeBtn.type = "button";
		purgeBtn.dataset.rowAction = "purge";
		purgeBtn.setAttribute("aria-label", `Delete permanently ${item.title || item.id}`);
		purgeBtn.disabled = this.mutating;
		purgeBtn.addEventListener("click", () => this.openPurgeDialog(item.id, item.title || item.id));

		actions.append(restoreBtn, purgeBtn);
		card.append(main, actions);
		return card;
	}

	// ---- Dialog Helpers & Mutations ----

	private openRenameDialog(sessionId: string, currentTitle: string): void {
		this.renameTargetId = sessionId;
		this.renameError.hidden = true;
		this.renameError.textContent = "";
		this.renameInput.value = currentTitle;
		this.opts.onOpenModal(this.renameDialog);
		this.renameInput.focus();
		this.renameInput.select();
	}

	private async submitRename(): Promise<void> {
		if (!this.renameTargetId || this.mutating) return;
		const id = this.renameTargetId;
		const nextTitle = this.renameInput.value;
		this.mutating = true;
		try {
			const workspace = unwrap(await this.opts.api.sessionLibraryRename(id, nextTitle));
			this.opts.onCloseModal(this.renameDialog);
			this.opts.onWorkspace(workspace);
			if (this.libraryDialog.open) await this.refreshSnapshot();
			this.showToast("Session renamed");
		} catch (error) {
			this.renameError.textContent = errorText(error);
			this.renameError.hidden = false;
		} finally {
			this.mutating = false;
			this.sync(this.opts.getView());
		}
	}

	private openTrashDialog(id: string, title: string): void {
		this.trashTarget = { id, title };
		this.trashCopy.textContent = `Move “${title || id}” to FreeHandTS’s Trash folder? You can restore it later from Session Library → Trash. Project files and No-project workspace files are never modified.`;
		this.opts.onOpenModal(this.trashDialog);
		this.trashConfirmBtn.focus();
	}

	private async confirmTrash(): Promise<void> {
		if (!this.trashTarget || this.mutating) return;
		const target = this.trashTarget;
		this.mutating = true;
		try {
			const workspace = unwrap(await this.opts.api.sessionLibraryTrash(target.id));
			this.opts.onCloseModal(this.trashDialog);
			this.opts.onWorkspace(workspace);
			if (this.libraryDialog.open) await this.refreshSnapshot();
			this.showToast(`Moved “${target.title || target.id}” to Trash`, () => {
				void this.restoreFromTrash(target.id);
			});
		} catch (error) {
			this.opts.onCloseModal(this.trashDialog);
			this.opts.onNotice(errorText(error));
		} finally {
			this.mutating = false;
			this.sync(this.opts.getView());
		}
	}

	private openPurgeDialog(id: string, title: string): void {
		this.purgeMode = { kind: "single", id, title };
		this.purgeTitle.textContent = "Delete trashed session permanently?";
		this.purgeCopy.textContent = `“${title}” and its saved history will be permanently removed from Trash. Your project folders and No-project workspace files will not be touched.`;
		this.purgePathNote.textContent = `Target Trash entry: ${id}`;
		this.purgeInputLabel.textContent = `Type ${id} to confirm permanent deletion`;
		this.purgeInput.value = "";
		this.purgeInput.placeholder = id;
		this.purgeError.hidden = true;
		this.purgeError.textContent = "";
		this.purgeConfirmBtn.textContent = "Delete permanently";
		this.syncPurgeConfirmButton();
		this.opts.onOpenModal(this.purgeDialog);
		this.purgeInput.focus();
	}

	private openEmptyTrashDialog(count: number): void {
		this.purgeMode = { kind: "empty", count };
		this.purgeTitle.textContent = "Empty Trash permanently?";
		this.purgeCopy.textContent = `Permanently delete ${count} trashed session${count === 1 ? "" : "s"} from FreeHandTS’s Trash directory. This cannot be undone. Your project folders and No-project workspace files will not be touched.`;
		this.purgePathNote.textContent = this.snapshot ? `Trash directory: ${this.snapshot.trashRoot}` : "";
		this.purgeInputLabel.textContent = `Type ${EMPTY_TRASH_CONFIRM} to confirm emptying Trash`;
		this.purgeInput.value = "";
		this.purgeInput.placeholder = EMPTY_TRASH_CONFIRM;
		this.purgeError.hidden = true;
		this.purgeError.textContent = "";
		this.purgeConfirmBtn.textContent = "Empty Trash";
		this.syncPurgeConfirmButton();
		this.opts.onOpenModal(this.purgeDialog);
		this.purgeInput.focus();
	}

	private syncPurgeConfirmButton(): void {
		if (!this.purgeMode) {
			this.purgeConfirmBtn.disabled = true;
			return;
		}
		const expected = this.purgeMode.kind === "single" ? this.purgeMode.id : EMPTY_TRASH_CONFIRM;
		this.purgeConfirmBtn.disabled = this.purgeInput.value.trim() !== expected || this.mutating;
	}

	private async submitPurgeOrEmpty(): Promise<void> {
		if (!this.purgeMode || this.mutating) return;
		const mode = this.purgeMode;
		const confirmValue = this.purgeInput.value.trim();
		this.mutating = true;
		this.syncPurgeConfirmButton();
		try {
			if (mode.kind === "single") {
				this.snapshot = unwrap(await this.opts.api.sessionLibraryPurgeTrash(mode.id, confirmValue));
				this.opts.onCloseModal(this.purgeDialog);
				this.renderLibraryTabs();
				this.renderLibraryBody();
				this.showToast(`Permanently deleted “${mode.title}” from Trash`);
			} else {
				const result = unwrap(await this.opts.api.sessionLibraryEmptyTrash(confirmValue));
				this.snapshot = result.snapshot;
				this.opts.onCloseModal(this.purgeDialog);
				this.renderLibraryTabs();
				this.renderLibraryBody();
				this.showToast(`Emptied Trash (${result.removedIds.length} session${result.removedIds.length === 1 ? "" : "s"} removed)`);
			}
		} catch (error) {
			this.purgeError.textContent = errorText(error);
			this.purgeError.hidden = false;
		} finally {
			this.mutating = false;
			this.syncPurgeConfirmButton();
			this.sync(this.opts.getView());
		}
	}

	private async createNoProjectSession(closeLibrary = false): Promise<void> {
		if (this.mutating) return;
		this.mutating = true;
		try {
			const workspace = unwrap(await this.opts.api.sessionLibraryNewNoProject());
			if (closeLibrary && this.libraryDialog.open) this.opts.onCloseModal(this.libraryDialog);
			this.opts.onWorkspace(workspace);
		} catch (error) {
			this.opts.onNotice(errorText(error));
		} finally {
			this.mutating = false;
			this.sync(this.opts.getView());
		}
	}

	private async setFlag(id: string, flag: SessionLibraryFlag, on: boolean): Promise<void> {
		if (this.mutating) return;
		this.mutating = true;
		try {
			const workspace = unwrap(await this.opts.api.sessionLibrarySetFlag(id, flag, on));
			this.opts.onWorkspace(workspace);
			if (this.libraryDialog.open) {
				await this.refreshSnapshot();
				if (this.librarySearch.value.trim()) this.onLibrarySearchInput();
			}
			if (flag === "archived") {
				this.showToast(
					on ? "Archived session (still searchable)" : "Restored session from archive",
					on ? () => { void this.setFlag(id, "archived", false); } : undefined,
				);
			} else {
				this.showToast(on ? "Pinned session to top" : "Unpinned session");
			}
		} catch (error) {
			this.opts.onNotice(errorText(error));
		} finally {
			this.mutating = false;
			this.sync(this.opts.getView());
		}
	}

	private async restoreFromTrash(trashId: string): Promise<void> {
		if (this.mutating) return;
		this.mutating = true;
		try {
			const workspace = unwrap(await this.opts.api.sessionLibraryRestore(trashId));
			this.opts.onWorkspace(workspace);
			if (this.libraryDialog.open) await this.refreshSnapshot();
			this.showToast("Restored session from Trash");
		} catch (error) {
			this.opts.onNotice(errorText(error));
		} finally {
			this.mutating = false;
			this.sync(this.opts.getView());
		}
	}

	private async exportSession(id: string, format: SessionExportFormat): Promise<void> {
		try {
			const res = unwrap(await this.opts.api.sessionLibraryExport(id, format));
			if (res.kind === "saved") {
				this.showToast(`Exported ${format.toUpperCase()} to ${res.path}`);
			}
		} catch (error) {
			this.opts.onNotice(errorText(error));
		}
	}

	private showToast(text: string, undo?: () => void): void {
		if (this.toastTimer) clearTimeout(this.toastTimer);
		this.toastText.textContent = text;
		this.toastAction = undo ?? null;
		this.toastActionBtn.hidden = !undo;
		this.toastBox.hidden = false;
		this.toastTimer = setTimeout(() => this.hideToast(), 6000);
	}

	private hideToast(): void {
		if (this.toastTimer) clearTimeout(this.toastTimer);
		this.toastTimer = null;
		this.toastAction = null;
		this.toastBox.hidden = true;
	}
}
