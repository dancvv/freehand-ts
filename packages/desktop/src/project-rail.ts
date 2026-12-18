import { localizePhrase, t } from "./i18n.js";
import type { ProjectGroup, RecentSession, Reply, Workspace } from "./protocol.js";
import { renderHighlightedText } from "./search-highlight.js";
import type { SessionSearchResponse } from "./session-library-protocol.js";

export interface ProjectLabel {
	readonly name: string;
	readonly parent: string;
	readonly fullLabel: string;
	readonly isDuplicate: boolean;
	readonly depth: number;
}

export interface SplitDisplayPath {
	readonly display: string;
	readonly prefix: string;
	readonly tail: string;
}

export const UNGROUPED_RAIL_KEY = "__ungrouped__";

export interface RailFolderModel {
	readonly path: string;
	readonly label: ProjectLabel;
	readonly displayPath: SplitDisplayPath;
	readonly expanded: boolean;
	readonly isActiveProject: boolean;
	readonly hasActiveSession: boolean;
	readonly hasRunningSession: boolean;
	readonly hasUnreadSession: boolean;
	readonly runningCount: number;
	readonly unreadCount: number;
	readonly totalCount: number;
	readonly sessions: readonly RecentSession[];
}

export interface RailModel {
	readonly folders: readonly RailFolderModel[];
	readonly ungrouped: readonly RecentSession[];
	readonly ungroupedHeading: string;
	readonly ungroupedExpanded: boolean;
	readonly ungroupedHasActiveSession: boolean;
	readonly ungroupedRunningCount: number;
	readonly ungroupedUnreadCount: number;
	readonly hasQuery: boolean;
	readonly isEmpty: boolean;
}

export interface RailModelInput {
	readonly project: string | null;
	readonly projectGroups: readonly ProjectGroup[];
	readonly recent: readonly RecentSession[];
	readonly activeSessionId: string | null;
	readonly query: string;
	readonly searchSnippets?: ReadonlyMap<string, string>;
	readonly isProjectExpanded: (path: string) => boolean;
	readonly filterCollapsedPaths?: ReadonlySet<string>;
	readonly isRunning: (sessionId: string) => boolean;
	readonly isUnread: (sessionId: string) => boolean;
	readonly displayTitle: (sessionId: string, rawTitle: string) => string;
}

export interface ProjectRailOptions {
	readonly sidebar: HTMLElement;
	readonly filterInput: HTMLInputElement;
	readonly filterWrap?: HTMLElement;
	readonly filterToggle?: HTMLButtonElement;
	readonly list: HTMLElement;
	readonly scopeLabel: HTMLElement;
	readonly listHeading: HTMLElement;
	readonly projectName: HTMLElement;
	readonly projectPath: HTMLElement;
	readonly projectTools: HTMLElement;
	readonly projectTrust: HTMLButtonElement;
	readonly clearProject: HTMLButtonElement;
	readonly isProjectExpanded: (path: string) => boolean;
	readonly setProjectExpanded: (path: string, expanded: boolean) => void;
	readonly isRunning: (sessionId: string) => boolean;
	readonly isUnread: (sessionId: string) => boolean;
	readonly displayTitle: (sessionId: string, rawTitle: string) => string;
	readonly formatHint: (path: string, depth: number, maxChars: number) => string;
	readonly computePathDepths: (paths: readonly string[], minDepth: number) => Map<string, number>;
	readonly collectPaths: (workspace: Workspace) => string[];
	readonly onOpenSession: (sessionId: string) => void;
	readonly onCreateSessionInProject: (path: string) => void;
	readonly onSelectProject: (path: string) => void;
	readonly onTrustProject: (path: string) => void;
	readonly onRemoveProject: (path: string) => void;
	readonly onCopyPath: (path: string) => void;
	readonly searchSessions?: (query: string) => Promise<Reply<SessionSearchResponse>>;
}

type FocusDescriptor =
	| { readonly kind: "toggle" | "select"; readonly path: string }
	| { readonly kind: "overflow"; readonly path: string }
	| { readonly kind: "add"; readonly path: string }
	| { readonly kind: "session"; readonly id: string; readonly parentPath: string | null };

interface MenuAction {
	readonly id: string;
	readonly label: string;
	readonly danger?: boolean;
	readonly disabled?: boolean;
	readonly separatorBefore?: boolean;
	readonly run: () => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const dateFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function pathSegments(path: string): string[] {
	return path.split(/[/\\]/).filter(Boolean);
}

export function pathBasename(path: string): string {
	return pathSegments(path).at(-1) ?? path;
}

export function splitDisplayPath(display: string, tailSegments = 2): SplitDisplayPath {
	const sep = display.includes("\\") && !display.includes("/") ? "\\" : "/";
	const normalizedTail = Math.max(1, tailSegments);
	const indices: number[] = [];
	for (let i = 0; i < display.length; i++) {
		if (display[i] === sep) indices.push(i);
	}
	if (indices.length === 0) {
		return { display, prefix: "", tail: display };
	}
	const splitPos = indices.length >= normalizedTail
		? indices[indices.length - normalizedTail]!
		: indices[0]!;
	if (splitPos <= 0) {
		return { display, prefix: "", tail: display };
	}
	return {
		display,
		prefix: display.slice(0, splitPos),
		tail: display.slice(splitPos),
	};
}

export function computeProjectLabels(paths: readonly string[]): Map<string, ProjectLabel> {
	const unique = [...new Set(paths.filter(Boolean))];
	const segments = new Map(unique.map((p) => [p, pathSegments(p)]));
	const baseCounts = new Map<string, number>();
	for (const p of unique) {
		const base = (segments.get(p)?.at(-1) ?? p).toLowerCase();
		baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
	}
	const depths = new Map<string, number>();
	for (const p of unique) {
		depths.set(p, 1);
	}
	for (;;) {
		const collisions = new Map<string, string[]>();
		for (const p of unique) {
			const parts = segments.get(p) ?? [];
			const depth = depths.get(p) ?? 1;
			const key = (parts.length ? parts.slice(-depth).join("/") : p).toLowerCase();
			const group = collisions.get(key);
			if (group) group.push(p);
			else collisions.set(key, [p]);
		}
		let expanded = false;
		for (const group of collisions.values()) {
			if (group.length < 2) continue;
			for (const p of group) {
				const parts = segments.get(p) ?? [];
				const depth = depths.get(p) ?? 1;
				if (depth < parts.length) {
					depths.set(p, depth + 1);
					expanded = true;
				}
			}
		}
		if (!expanded) break;
	}

	const labels = new Map<string, ProjectLabel>();
	for (const p of unique) {
		const parts = segments.get(p) ?? [];
		const name = parts.at(-1) ?? p;
		const isDuplicate = (baseCounts.get(name.toLowerCase()) ?? 0) > 1;
		const depth = isDuplicate ? Math.max(1, depths.get(p) ?? 1) : 1;
		const tailParts = parts.length ? parts.slice(-depth) : [p];
		const parent = isDuplicate && tailParts.length > 1 ? tailParts.slice(0, -1).join("/") : "";
		const fullLabel = parent ? `${parent}/${name}` : name;
		labels.set(p, { name, parent, fullLabel, isDuplicate, depth });
	}
	return labels;
}

export function computeRailModel(input: RailModelInput): RailModel {
	const rawQuery = input.query.trim().toLowerCase();
	const hasQuery = rawQuery.length > 0;
	const matches = (value: string): boolean => value.toLowerCase().includes(rawQuery);

	const labels = computeProjectLabels(input.projectGroups.map((group) => group.path));

	const folders: RailFolderModel[] = [];

	for (const group of input.projectGroups) {
		const label = labels.get(group.path) ?? {
			name: pathBasename(group.path),
			parent: "",
			fullLabel: pathBasename(group.path),
			isDuplicate: false,
			depth: 1,
		};
		const displayPath = splitDisplayPath(group.path, Math.max(2, label.depth));
		const folderMatches = [label.name, label.fullLabel, displayPath.display, group.path].some(matches);

		const sessions = group.sessions;

		const filteredSessions = hasQuery
			? sessions.filter((item) => {
				if (folderMatches) return true;
				if (input.searchSnippets?.has(item.id)) return true;
				const shownTitle = input.displayTitle(item.id, item.title);
				return matches(shownTitle) || matches(item.cwd);
			})
			: sessions;

		if (hasQuery && !folderMatches && filteredSessions.length === 0) continue;

		const hasActiveSession = sessions.some((item) => item.id === input.activeSessionId);
		const runningCount = sessions.filter((item) => input.isRunning(item.id)).length;
		const unreadCount = sessions.filter(
			(item) => !input.isRunning(item.id) && item.id !== input.activeSessionId && input.isUnread(item.id),
		).length;
		const hasRunningSession = runningCount > 0;
		const hasUnreadSession = unreadCount > 0;
		const expanded = hasQuery
			? !(input.filterCollapsedPaths?.has(group.path) ?? false)
			: input.isProjectExpanded(group.path);

		folders.push({
			path: group.path,
			label,
			displayPath,
			expanded,
			isActiveProject: input.project === group.path,
			hasActiveSession,
			hasRunningSession,
			hasUnreadSession,
			runningCount,
			unreadCount,
			totalCount: sessions.length,
			sessions: filteredSessions,
		});
	}

	const allUngrouped = input.recent.filter((item) => input.project === null && item.project === null);
	const ungrouped = allUngrouped.filter((item) => {
		if (!hasQuery) return true;
		if (input.searchSnippets?.has(item.id)) return true;
		const shownTitle = input.displayTitle(item.id, item.title);
		return matches(shownTitle) || matches(item.cwd) || matches("no project");
	});
	const ungroupedExpanded = hasQuery
		? !(input.filterCollapsedPaths?.has(UNGROUPED_RAIL_KEY) ?? false)
		: input.isProjectExpanded(UNGROUPED_RAIL_KEY);
	const ungroupedHasActiveSession = allUngrouped.some((item) => item.id === input.activeSessionId);
	const ungroupedRunningCount = allUngrouped.filter((item) => input.isRunning(item.id)).length;
	const ungroupedUnreadCount = allUngrouped.filter(
		(item) => !input.isRunning(item.id) && item.id !== input.activeSessionId && input.isUnread(item.id),
	).length;

	return {
		folders,
		ungrouped,
		ungroupedHeading: "No project",
		ungroupedExpanded,
		ungroupedHasActiveSession,
		ungroupedRunningCount,
		ungroupedUnreadCount,
		hasQuery,
		isEmpty: folders.length === 0 && ungrouped.length === 0,
	};
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

function chevronSvg(expanded: boolean): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 12 12");
	svg.setAttribute("width", "12");
	svg.setAttribute("height", "12");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("class", `project-chevron${expanded ? " is-expanded" : ""}`);
	const path = document.createElementNS(SVG_NS, "path");
	path.setAttribute("d", expanded ? "M3 4.5 6 7.5 9 4.5" : "M4.5 3 7.5 6 4.5 9");
	path.setAttribute("fill", "none");
	path.setAttribute("stroke", "currentColor");
	path.setAttribute("stroke-width", "1.45");
	path.setAttribute("stroke-linecap", "round");
	path.setAttribute("stroke-linejoin", "round");
	svg.append(path);
	return svg;
}

export class ProjectRail {
	private currentView: Workspace | null = null;
	private busy = false;
	private lastQuery = "";
	private lastActiveSessionId: string | null = null;
	private searchGen = 0;
	private searchTimer: ReturnType<typeof setTimeout> | null = null;
	private searchQuery = "";
	private searchSnippets = new Map<string, string>();
	private readonly filterCollapsedPaths = new Set<string>();

	private activeMenu: {
		readonly path: string;
		readonly trigger: HTMLButtonElement;
		readonly menu: HTMLElement;
	} | null = null;

	private readonly handleDocumentPointerDown = (event: Event): void => {
		if (!this.activeMenu) return;
		const target = event.target instanceof Node ? event.target : null;
		if (!target) return;
		if (this.activeMenu.menu.contains(target) || this.activeMenu.trigger.contains(target)) return;
		this.closeMenu(false);
	};

	private readonly handleDocumentKeydown = (event: KeyboardEvent): void => {
		if (!this.activeMenu) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.closeMenu(true);
		}
	};

	private readonly handleWindowResize = (): void => {
		if (this.activeMenu) this.closeMenu(false);
	};

	private readonly handleListScroll = (): void => {
		if (this.activeMenu) this.closeMenu(false);
	};

	private readonly handleFilterToggleClick = (): void => {
		if (!this.opts.filterWrap) {
			this.openFilter(true);
			return;
		}
		if (this.opts.filterWrap.hidden) {
			this.openFilter(true);
			return;
		}
		if (this.opts.filterInput.value.length > 0) this.clearFilter();
		this.closeFilter(true);
	};

	private readonly handleFilterInput = (): void => {
		if (this.opts.filterWrap?.hidden && this.opts.filterInput.value.length > 0) {
			this.opts.filterWrap.hidden = false;
		}
		const trimmed = this.opts.filterInput.value.trim();
		const nextQuery = trimmed.toLowerCase();
		const changed = nextQuery !== this.lastQuery;
		if (changed) {
			this.lastQuery = nextQuery;
			this.filterCollapsedPaths.clear();
			this.opts.list.scrollTop = 0;
		}
		this.syncFilterUi();
		if (!nextQuery) {
			this.resetSearchState();
			if (this.currentView) {
				this.renderTree(this.currentView, { busy: this.busy });
			}
			return;
		}
		if (this.searchQuery !== nextQuery) {
			this.searchQuery = "";
			this.searchSnippets = new Map();
		}
		if (this.currentView) {
			this.renderTree(this.currentView, { busy: this.busy });
		}
		if (this.opts.searchSessions && (changed || this.searchQuery !== nextQuery)) {
			const mine = ++this.searchGen;
			if (this.searchTimer) clearTimeout(this.searchTimer);
			this.searchTimer = setTimeout(async () => {
				this.searchTimer = null;
				try {
					const reply = await this.opts.searchSessions!(trimmed);
					if (mine !== this.searchGen) return;
					if (this.opts.filterInput.value.trim().toLowerCase() !== nextQuery) return;
					if (!reply.ok) return;
					const nextSnippets = new Map<string, string>();
					for (const hit of reply.data.hits) {
						if (!hit.item.archived) {
							nextSnippets.set(hit.item.id, hit.snippet);
						}
					}
					this.searchQuery = nextQuery;
					this.searchSnippets = nextSnippets;
					if (this.currentView) {
						this.renderTree(this.currentView, { busy: this.busy });
					}
				} catch {
					// Keep local sidebar filtering usable if search fails.
				}
			}, 90);
		}
	};

	private readonly handleFilterKeydown = (event: KeyboardEvent): void => {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === "Escape") {
			if (this.opts.filterInput.value.length > 0) {
				event.preventDefault();
				event.stopPropagation();
				this.clearFilter();
				return;
			}
			if (this.opts.filterWrap && !this.opts.filterWrap.hidden) {
				event.preventDefault();
				event.stopPropagation();
				this.closeFilter(true);
				return;
			}
		}
		if (event.key === "ArrowDown") {
			const firstRow = this.focusableRows()[0];
			if (firstRow) {
				event.preventDefault();
				firstRow.focus({ preventScroll: true });
				firstRow.scrollIntoView({ block: "nearest" });
			}
		}
	};

	private readonly handleListKeydown = (event: KeyboardEvent): void => {
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target instanceof HTMLElement ? event.target : null;
		if (!target) return;
		const isFolder = target.matches(".project-group-select, .project-group-toggle");
		const isUngroupedHeader = target.matches(".ungrouped-heading-toggle");
		const isSession = target.matches(".session-item");
		if (!isFolder && !isUngroupedHeader && !isSession) return;

		if (event.key === "/") {
			event.preventDefault();
			this.openFilter(true);
			return;
		}

		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			const rows = this.focusableRows();
			const row = target.closest(".project-group-head")?.querySelector<HTMLElement>(".project-group-select") ?? target;
			const index = rows.indexOf(row);
			if (index < 0) return;
			event.preventDefault();
			const nextIndex = Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
			const next = rows[nextIndex];
			if (next) {
				next.focus({ preventScroll: true });
				next.scrollIntoView({ block: "nearest" });
			}
			return;
		}

		if (event.key === "Home" || event.key === "End") {
			const rows = this.focusableRows();
			const targetRow = event.key === "Home" ? rows[0] : rows.at(-1);
			if (targetRow) {
				event.preventDefault();
				targetRow.focus({ preventScroll: true });
				targetRow.scrollIntoView({ block: "nearest" });
			}
			return;
		}

		if (isFolder && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
			const section = target.closest<HTMLElement>(".project-group");
			const path = section?.dataset.projectPath;
			if (!path) return;
			const expanded = section.querySelector(".project-group-toggle")?.getAttribute("aria-expanded") === "true";
			if (event.key === "ArrowRight") {
				event.preventDefault();
				if (!expanded) {
					this.toggleProject(path, false);
				} else {
					const firstChild = section.querySelector<HTMLElement>(".session-item");
					if (firstChild) {
						firstChild.focus({ preventScroll: true });
						firstChild.scrollIntoView({ block: "nearest" });
					}
				}
			} else if (event.key === "ArrowLeft" && expanded) {
				event.preventDefault();
				this.toggleProject(path, true);
			}
			return;
		}

		if (isUngroupedHeader && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
			const expanded = target.getAttribute("aria-expanded") === "true";
			if (event.key === "ArrowRight") {
				event.preventDefault();
				if (!expanded) {
					this.toggleProject(UNGROUPED_RAIL_KEY, false);
				} else {
					const firstChild = target.closest(".ungrouped-section")?.querySelector<HTMLElement>(".session-item");
					if (firstChild) {
						firstChild.focus({ preventScroll: true });
						firstChild.scrollIntoView({ block: "nearest" });
					}
				}
			} else if (event.key === "ArrowLeft" && expanded) {
				event.preventDefault();
				this.toggleProject(UNGROUPED_RAIL_KEY, true);
			}
			return;
		}

		if (isSession && event.key === "ArrowLeft") {
			const parentToggle =
				target.closest(".project-group")?.querySelector<HTMLElement>(".project-group-select") ??
				target.closest(".ungrouped-section")?.querySelector<HTMLElement>(".ungrouped-heading-toggle");
			if (parentToggle) {
				event.preventDefault();
				parentToggle.focus({ preventScroll: true });
				parentToggle.scrollIntoView({ block: "nearest" });
			}
		}
	};

	public constructor(private readonly opts: ProjectRailOptions) {
		this.opts.filterInput.addEventListener("input", this.handleFilterInput);
		this.opts.filterInput.addEventListener("keydown", this.handleFilterKeydown);
		this.opts.filterToggle?.addEventListener("click", this.handleFilterToggleClick);
		this.opts.list.addEventListener("keydown", this.handleListKeydown);
		this.opts.list.addEventListener("scroll", this.handleListScroll, { passive: true });
		document.addEventListener("pointerdown", this.handleDocumentPointerDown, true);
		document.addEventListener("keydown", this.handleDocumentKeydown, true);
		window.addEventListener("resize", this.handleWindowResize);
		this.syncFilterUi();
	}

	public openFilter(select = true): void {
		if (this.opts.filterWrap) this.opts.filterWrap.hidden = false;
		this.syncFilterUi();
		this.opts.filterInput.focus({ preventScroll: true });
		if (select) this.opts.filterInput.select();
	}

	public closeFilter(restoreFocus = false): void {
		if (this.opts.filterWrap) this.opts.filterWrap.hidden = true;
		this.syncFilterUi();
		if (restoreFocus && this.opts.filterToggle?.isConnected && this.opts.filterToggle.getClientRects().length > 0) {
			this.opts.filterToggle.focus({ preventScroll: true });
		}
	}

	private syncFilterUi(): void {
		const toggle = this.opts.filterToggle;
		if (!toggle) return;
		const expanded = this.opts.filterWrap ? !this.opts.filterWrap.hidden : true;
		toggle.setAttribute("aria-expanded", String(expanded));
		if (this.opts.filterInput.value.trim().length > 0) toggle.dataset.active = "true";
		else delete toggle.dataset.active;
	}

	public dispose(): void {
		this.closeMenu(false);
		this.resetSearchState();
		this.opts.filterInput.removeEventListener("input", this.handleFilterInput);
		this.opts.filterInput.removeEventListener("keydown", this.handleFilterKeydown);
		this.opts.filterToggle?.removeEventListener("click", this.handleFilterToggleClick);
		this.opts.list.removeEventListener("keydown", this.handleListKeydown);
		this.opts.list.removeEventListener("scroll", this.handleListScroll);
		document.removeEventListener("pointerdown", this.handleDocumentPointerDown, true);
		document.removeEventListener("keydown", this.handleDocumentKeydown, true);
		window.removeEventListener("resize", this.handleWindowResize);
	}

	public render(workspace: Workspace, options: { readonly busy: boolean }): void {
		this.currentView = workspace;
		this.busy = options.busy;
		this.renderScopeAndActions(workspace);
		this.renderTree(workspace, options);
	}

	public renderTree(workspace: Workspace, options: { readonly busy: boolean }): void {
		this.currentView = workspace;
		this.busy = options.busy;
		const openMenuPath = this.activeMenu?.path ?? null;
		const focusSnapshot = this.captureFocus();
		if (openMenuPath) this.closeMenu(false);

		const activeId = workspace.session?.meter.sessionId ?? null;
		const activeChanged = activeId !== null && activeId !== this.lastActiveSessionId;
		this.lastActiveSessionId = activeId;
		const visiblePaths = this.opts.collectPaths(workspace);
		const itemDepths = this.opts.computePathDepths(visiblePaths, 1);
		const rawQuery = this.opts.filterInput.value.trim();
		const activeSnippets = rawQuery && this.searchQuery === rawQuery.toLowerCase()
			? this.searchSnippets
			: undefined;
		const model = computeRailModel({
			project: workspace.project,
			projectGroups: workspace.projectGroups,
			recent: workspace.recent,
			activeSessionId: activeId,
			query: this.opts.filterInput.value,
			searchSnippets: activeSnippets,
			isProjectExpanded: this.opts.isProjectExpanded,
			filterCollapsedPaths: this.filterCollapsedPaths,
			isRunning: this.opts.isRunning,
			isUnread: this.opts.isUnread,
			displayTitle: this.opts.displayTitle,
		});

		const fragment = document.createDocumentFragment();

		const noProjectLabel = localizePhrase("No project");
		const runningLabel = localizePhrase("Running");
		const updatedLabel = localizePhrase("Updated");
		const pinnedLabel = localizePhrase("Pinned");

		const createSessionRow = (item: RecentSession, groupPath?: string): HTMLButtonElement => {
			const button = el("button", undefined, "session-item");
			button.type = "button";

			button.dataset.sessionId = item.id;
			const selected = item.id === activeId;
			const isRunning = this.opts.isRunning(item.id);
			const isUnread = !selected && this.opts.isUnread(item.id);
			button.setAttribute("aria-current", String(selected));
			if (isRunning) button.dataset.running = "true";

			const dot = el("span", undefined, `session-dot ${isRunning ? "run-dot" : isUnread ? "unread-dot" : "idle-dot"}`);
			dot.setAttribute("aria-hidden", "true");

			const shownTitle = this.opts.displayTitle(item.id, item.title);
			const itemRoot = item.project === null ? null : (item.cwd || item.project);
			const itemDepth = itemRoot ? (itemDepths.get(itemRoot) ?? 1) : 1;
			const where = itemRoot ? this.opts.formatHint(itemRoot, itemDepth, 28) : noProjectLabel;
			const dateLabel = dateFormatter.format(new Date(item.updated * 1000));
			const fullRoot = item.project === null
				? noProjectLabel
				: item.cwd
					? (item.project && item.project !== item.cwd ? `${item.cwd} · ${t(`Project ${item.project}`, `项目 ${item.project}`)}` : item.cwd)
					: (item.project ?? noProjectLabel);
			const stateHint = isRunning ? runningLabel : isUnread ? updatedLabel : dateLabel;
			button.title = `${shownTitle}\n${fullRoot}\n${stateHint}`;

			const body = el("span", undefined, "session-item-body");
			const titleRow = el("span", undefined, "session-title-row");
			if (item.pinned) {
				const pin = el("span", "★", "session-pin-badge");
				pin.setAttribute("aria-label", pinnedLabel);
				titleRow.append(pin);
			}
			const titleEl = el("span", undefined, "session-title");
			if (model.hasQuery) {
				renderHighlightedText(titleEl, shownTitle, rawQuery, Infinity);
			} else {
				titleEl.textContent = shownTitle;
			}
			titleRow.append(titleEl);
			if (isRunning) {
				titleRow.append(el("span", runningLabel, "session-status-badge is-running"));
			} else if (isUnread) {
				titleRow.append(el("span", updatedLabel, "session-status-badge is-unread"));
			}
			body.append(titleRow);

			const searchSnippet = model.hasQuery ? activeSnippets?.get(item.id) : undefined;
			if (searchSnippet) {
				button.classList.add("hit");
				const lineEl = el("span", undefined, "session-search-line");
				renderHighlightedText(lineEl, searchSnippet, rawQuery, 12);
				body.append(lineEl);
			}

			const showSecondaryMeta = groupPath === undefined
				? true
				: Boolean(itemRoot && (itemRoot !== groupPath || itemDepth > 1));
			if (showSecondaryMeta) {
				const showHeading = model.folders.length > 0 || workspace.projectGroups.length > 0;
				const redundantNoProject = groupPath === undefined && item.project === null && showHeading && model.ungroupedHeading === "No project";
				const statusOrDate = isRunning ? runningLabel : isUnread ? updatedLabel : dateLabel;
				const metaText = groupPath === undefined
					? (redundantNoProject ? statusOrDate : `${where} · ${statusOrDate}`)
					: where;
				body.append(el("span", metaText, "session-meta"));
			}

			button.append(dot, body);
			button.disabled = this.busy;
			button.addEventListener("click", () => {
				this.opts.onOpenSession(item.id);
			});
			return button;
		};

		const createFoldedStatusDot = (runningCount: number, unreadCount: number): HTMLElement | null => {
			if (runningCount > 0) {
				const dot = el("span", undefined, "run-dot project-group-status-dot");
				const label = t(
					runningCount === 1 ? "1 conversation working" : `${runningCount} conversations working`,
					`${runningCount} 个会话正在运行`,
				);
				dot.title = label;
				dot.setAttribute("role", "img");
				dot.setAttribute("aria-label", label);
				return dot;
			}
			if (unreadCount > 0) {
				const dot = el("span", undefined, "unread-dot project-group-status-dot");
				const label = t(
					unreadCount === 1
						? "1 conversation finished since you last looked"
						: `${unreadCount} conversations finished since you last looked`,
					`${unreadCount} 个会话已完成，尚未查看`,
				);
				dot.title = label;
				dot.setAttribute("role", "img");
				dot.setAttribute("aria-label", label);
				return dot;
			}
			return null;
		};

		for (const folder of model.folders) {
			const classes = ["project-group"];
			if (folder.isActiveProject) classes.push("active");
			if (folder.hasActiveSession) classes.push("has-active-session");
			if (!folder.expanded) classes.push("is-collapsed");
			const section = el("section", undefined, classes.join(" "));
			section.dataset.projectPath = folder.path;

			const head = el("div", undefined, "project-group-head");
			const toggleBtn = el("button", undefined, "project-group-toggle");
			toggleBtn.type = "button";

			toggleBtn.setAttribute("aria-expanded", String(folder.expanded));
			toggleBtn.title = folder.expanded
				? t(`Collapse ${folder.label.fullLabel}`, `折叠 ${folder.label.fullLabel}`)
				: t(`Expand ${folder.label.fullLabel}`, `展开 ${folder.label.fullLabel}`);
			toggleBtn.setAttribute("aria-label", toggleBtn.title);
			toggleBtn.append(chevronSvg(folder.expanded));

			const selectBtn = el("button", undefined, "project-group-select");
			selectBtn.type = "button";

			selectBtn.title = folder.path;
			selectBtn.setAttribute("aria-label", t(`Open folder ${folder.label.fullLabel}`, `打开目录 ${folder.label.fullLabel}`));
			selectBtn.setAttribute("aria-current", String(folder.isActiveProject));

			const folderIcon = el("span", undefined, "folder-icon");
			folderIcon.setAttribute("aria-hidden", "true");

			const nameEl = el("span", undefined, "project-group-name");
			if (folder.label.parent) {
				nameEl.append(
					el("span", `${folder.label.parent}/`, "project-group-parent"),
					el("span", folder.label.name, "project-group-leaf"),
				);
			} else {
				nameEl.textContent = folder.label.name;
			}

			selectBtn.append(folderIcon, nameEl);

			if (!folder.expanded) {
				const collapsedDot = createFoldedStatusDot(folder.runningCount, folder.unreadCount);
				if (collapsedDot) selectBtn.append(collapsedDot);
			}

			selectBtn.disabled = this.busy;
			selectBtn.addEventListener("click", () => {
				this.opts.setProjectExpanded(folder.path, true);
				this.filterCollapsedPaths.delete(folder.path);
				this.opts.onSelectProject(folder.path);
			});
			toggleBtn.disabled = this.busy;
			toggleBtn.addEventListener("click", () => {
				this.toggleProject(folder.path, folder.expanded);
			});

			const actions = el("div", undefined, "project-group-actions");

			const overflowBtn = el("button", "⋯", "quiet icon-button project-group-overflow");
			overflowBtn.type = "button";

			overflowBtn.setAttribute("aria-haspopup", "menu");
			overflowBtn.setAttribute("aria-expanded", "false");
			const menuLabel = t(`Folder actions for ${folder.label.fullLabel}`, `${folder.label.fullLabel} 目录操作`);
			overflowBtn.setAttribute("aria-label", menuLabel);
			overflowBtn.title = menuLabel;
			overflowBtn.disabled = this.busy;
			overflowBtn.addEventListener("click", (event) => {
				event.stopPropagation();
				if (this.activeMenu?.path === folder.path) {
					this.closeMenu(true);
					return;
				}
				this.openFolderMenu(folder, overflowBtn);
			});

			const addSessionBtn = el("button", "+", "quiet icon-button project-group-add");
			addSessionBtn.type = "button";

			const addLabel = t(`New session in ${folder.label.fullLabel}`, `在 ${folder.label.fullLabel} 新建会话`);
			addSessionBtn.title = addLabel;
			addSessionBtn.setAttribute("aria-label", addLabel);
			addSessionBtn.disabled = this.busy;
			addSessionBtn.addEventListener("click", (event) => {
				event.stopPropagation();
				this.closeMenu(false);
				this.opts.setProjectExpanded(folder.path, true);
				this.filterCollapsedPaths.delete(folder.path);
				this.opts.onCreateSessionInProject(folder.path);
			});

			actions.append(overflowBtn, addSessionBtn);
			head.append(toggleBtn, selectBtn, actions);
			section.append(head);

			const pathEl = el("div", undefined, "project-group-path");
			pathEl.title = folder.path;
			pathEl.dataset.fullPath = folder.path;
			if (folder.displayPath.prefix) {
				pathEl.append(
					el("span", folder.displayPath.prefix, "path-prefix"),
					el("span", folder.displayPath.tail, "path-tail"),
				);
			} else {
				pathEl.textContent = folder.displayPath.display;
			}
			section.append(pathEl);

			if (folder.expanded) {
				const listWrap = el("div", undefined, "project-group-list");
				listWrap.setAttribute("role", "group");
				listWrap.setAttribute("aria-label", t(`${folder.label.fullLabel} tasks`, `${folder.label.fullLabel} 的任务`));
				if (folder.sessions.length > 0) {
					for (const item of folder.sessions) {
						listWrap.append(createSessionRow(item, folder.path));
					}
				} else {
					const emptyText = localizePhrase(model.hasQuery && folder.totalCount > 0 ? "No matching tasks." : "No sessions yet.");
					listWrap.append(el("p", emptyText, "project-group-empty"));
				}
				section.append(listWrap);
			}

			fragment.append(section);
		}

		if (model.ungrouped.length > 0) {
			const hasFolderSections = model.folders.length > 0 || workspace.projectGroups.length > 0;
			const sectionHeading = localizePhrase(hasFolderSections ? model.ungroupedHeading : "Sessions");
			const sectionClasses = ["ungrouped-section"];
			if (!model.ungroupedExpanded) sectionClasses.push("is-collapsed");
			if (model.ungroupedHasActiveSession) sectionClasses.push("has-active-session");
			const ungroupedSection = el("section", undefined, sectionClasses.join(" "));
			ungroupedSection.dataset.projectPath = UNGROUPED_RAIL_KEY;

			const headingBtn = el(
				"button",
				undefined,
				`standalone-heading ungrouped-heading-toggle${hasFolderSections ? "" : " is-top"}`,
			);
			headingBtn.type = "button";
			headingBtn.setAttribute("aria-expanded", String(model.ungroupedExpanded));
			headingBtn.title = model.ungroupedExpanded
				? t(`Collapse ${sectionHeading}`, `折叠 ${sectionHeading}`)
				: t(`Expand ${sectionHeading}`, `展开 ${sectionHeading}`);
			headingBtn.setAttribute("aria-label", headingBtn.title);
			headingBtn.append(chevronSvg(model.ungroupedExpanded), el("span", sectionHeading, "ungrouped-heading-label"));
			if (!model.ungroupedExpanded) {
				const collapsedDot = createFoldedStatusDot(model.ungroupedRunningCount, model.ungroupedUnreadCount);
				if (collapsedDot) headingBtn.append(collapsedDot);
			}
			headingBtn.disabled = this.busy;
			headingBtn.addEventListener("click", () => {
				this.toggleProject(UNGROUPED_RAIL_KEY, model.ungroupedExpanded);
			});
			ungroupedSection.append(headingBtn);

			if (model.ungroupedExpanded) {
				const listWrap = el("div", undefined, "ungrouped-list");
				listWrap.setAttribute("role", "group");
				listWrap.setAttribute("aria-label", sectionHeading);
				for (const item of model.ungrouped) {
					listWrap.append(createSessionRow(item));
				}
				ungroupedSection.append(listWrap);
			}
			fragment.append(ungroupedSection);
		}

		if (model.isEmpty) {
			const emptyBox = el("div", undefined, "rail-empty");
			emptyBox.append(
				el("p", localizePhrase(model.hasQuery ? "No matching folders or tasks." : "No folders added yet."), "empty-list"),
			);
			if (model.hasQuery) {
				const clearBtn = el("button", localizePhrase("Clear filter"), "quiet rail-empty-action");
				clearBtn.type = "button";

				clearBtn.addEventListener("click", () => {
					this.clearFilter();
					this.opts.filterInput.focus({ preventScroll: true });
				});
				emptyBox.append(clearBtn);
			}
			this.opts.list.replaceChildren(emptyBox);
		} else {
			this.opts.list.replaceChildren(fragment);
		}

		if (focusSnapshot) {
			this.restoreFocus(focusSnapshot);
		} else if (activeChanged) {
			const activeRow = this.opts.list.querySelector<HTMLElement>('.session-item[aria-current="true"]');
			activeRow?.scrollIntoView({ block: "nearest" });
		}
	}

	public syncDisabled(busy: boolean): void {
		this.busy = busy;
		if (busy && this.activeMenu) this.closeMenu(false);
		for (const button of this.opts.list.querySelectorAll("button")) {
			button.disabled = busy;
		}
	}

	private renderScopeAndActions(workspace: Workspace): void {
		const { project } = workspace;
		const visiblePaths = this.opts.collectPaths(workspace);
		const headingDepths = this.opts.computePathDepths(visiblePaths, 2);
		const newSessionDepths = this.opts.computePathDepths(visiblePaths, 1);

		this.opts.scopeLabel.textContent = localizePhrase(project ? "Current folder" : "No project");
		this.opts.projectName.textContent = project
			? this.opts.formatHint(project, newSessionDepths.get(project) ?? 1, 36)
			: localizePhrase("Choose a folder");
		this.opts.projectName.title = project ?? localizePhrase("Add project folder");

		const projectHint = project && pathSegments(project).length > 1
			? this.opts.formatHint(project, headingDepths.get(project) ?? 2, 30)
			: "";
		this.opts.projectPath.textContent = projectHint;
		this.opts.projectPath.title = project ?? "";
		this.opts.projectPath.hidden = !projectHint;

		this.opts.projectTools.hidden = project === null;
		this.opts.clearProject.hidden = project === null;
		this.opts.projectTrust.hidden = project === null;
		this.opts.projectTrust.textContent = localizePhrase(
			workspace.projectTrust === null
				? "Choose project trust"
				: workspace.projectTrust
					? "Instructions trusted"
					: "Instructions off",
		);
		this.opts.projectTrust.dataset.trust = workspace.projectTrust === null
			? "unset"
			: workspace.projectTrust
				? "trusted"
				: "off";

		this.opts.listHeading.textContent = localizePhrase(workspace.projectGroups.length > 0 ? "Projects" : "Sessions");
	}

	private resetSearchState(): void {
		this.searchGen += 1;
		if (this.searchTimer) {
			clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
		this.searchQuery = "";
		this.searchSnippets = new Map();
	}

	private clearFilter(): void {
		this.opts.filterInput.value = "";
		this.lastQuery = "";
		this.resetSearchState();
		this.filterCollapsedPaths.clear();
		this.opts.list.scrollTop = 0;
		this.syncFilterUi();
		if (this.currentView) {
			this.renderTree(this.currentView, { busy: this.busy });
		}
	}

	private toggleProject(path: string, currentlyExpanded: boolean): void {
		const hasQuery = this.opts.filterInput.value.trim().length > 0;
		if (hasQuery) {
			if (currentlyExpanded) this.filterCollapsedPaths.add(path);
			else this.filterCollapsedPaths.delete(path);
		} else {
			this.opts.setProjectExpanded(path, !currentlyExpanded);
		}
		if (this.currentView) {
			this.renderTree(this.currentView, { busy: this.busy });
		}
	}

	private openFolderMenu(folder: RailFolderModel, trigger: HTMLButtonElement): void {
		this.closeMenu(false);
		const menuId = `rail-folder-menu-${Math.random().toString(36).slice(2, 8)}`;
		const menu = el("div", undefined, "rail-folder-menu");
		menu.id = menuId;
		menu.setAttribute("role", "menu");
		menu.setAttribute("aria-label", t(`Actions for ${folder.label.fullLabel}`, `${folder.label.fullLabel} 的操作`));

		const pathNote = el("div", folder.displayPath.display, "rail-menu-path");
		pathNote.title = folder.path;
		menu.append(pathNote);

		const actions: MenuAction[] = [
			{
				id: "new-session",
				label: localizePhrase("New session"),
				run: () => {
					this.opts.setProjectExpanded(folder.path, true);
					this.filterCollapsedPaths.delete(folder.path);
					this.opts.onCreateSessionInProject(folder.path);
				},
			},
			{
				id: "trust",
				label: localizePhrase("Project trust…"),
				run: () => {
					this.opts.onTrustProject(folder.path);
				},
			},
			{
				id: "copy-path",
				label: localizePhrase("Copy folder path"),
				run: () => {
					this.opts.onCopyPath(folder.path);
				},
			},
			{
				id: "remove",
				label: localizePhrase("Remove from sidebar"),
				danger: true,
				separatorBefore: true,
				run: () => {
					this.opts.onRemoveProject(folder.path);
				},
			},
		];

		for (const action of actions) {
			if (action.separatorBefore) {
				const sep = el("div", undefined, "rail-menu-sep");
				sep.setAttribute("role", "separator");
				menu.append(sep);
			}
			const item = el("button", action.label, `rail-menu-item${action.danger ? " is-danger" : ""}`);
			item.type = "button";
			item.setAttribute("role", "menuitem");
			item.dataset.folderAction = action.id;
			item.disabled = Boolean(action.disabled) || this.busy;
			item.addEventListener("click", () => {
				this.closeMenu(false);
				action.run();
			});
			menu.append(item);
		}

		menu.addEventListener("keydown", (event) => {
			if (event.key === "Tab") {
				this.closeMenu(false);
				return;
			}
			const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
			if (!items.length) return;
			const activeEl = document.activeElement;
			const currentIndex = activeEl instanceof HTMLButtonElement ? items.indexOf(activeEl) : -1;
			if (event.key === "ArrowDown") {
				event.preventDefault();
				items[(currentIndex + 1 + items.length) % items.length]?.focus({ preventScroll: true });
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				items[(currentIndex - 1 + items.length) % items.length]?.focus({ preventScroll: true });
			} else if (event.key === "Home") {
				event.preventDefault();
				items[0]?.focus({ preventScroll: true });
			} else if (event.key === "End") {
				event.preventDefault();
				items.at(-1)?.focus({ preventScroll: true });
			}
		});

		document.body.append(menu);
		const rect = trigger.getBoundingClientRect();
		const menuRect = menu.getBoundingClientRect();
		const pad = 8;
		const left = Math.max(pad, Math.min(rect.left, window.innerWidth - menuRect.width - pad));
		const fitsBelow = rect.bottom + 4 + menuRect.height <= window.innerHeight - pad;
		const top = fitsBelow
			? rect.bottom + 4
			: Math.max(pad, rect.top - menuRect.height - 4);
		menu.style.left = `${Math.round(left)}px`;
		menu.style.top = `${Math.round(top)}px`;

		trigger.setAttribute("aria-expanded", "true");
		trigger.setAttribute("aria-controls", menuId);
		this.activeMenu = { path: folder.path, trigger, menu };

		menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
	}

	private closeMenu(restoreFocus: boolean): void {
		if (!this.activeMenu) return;
		const { trigger, menu } = this.activeMenu;
		this.activeMenu = null;
		menu.remove();
		trigger.setAttribute("aria-expanded", "false");
		trigger.removeAttribute("aria-controls");
		if (restoreFocus && trigger.isConnected && trigger.getClientRects().length > 0) {
			trigger.focus({ preventScroll: true });
		}
	}

	private focusableRows(): HTMLElement[] {
		return Array.from(
			this.opts.list.querySelectorAll<HTMLElement>(".project-group-select, .ungrouped-heading-toggle, .session-item"),
		)
			.filter((el) => !el.hidden && el.getClientRects().length > 0);
	}

	private captureFocus(): FocusDescriptor | null {
		const active = document.activeElement;
		if (!(active instanceof HTMLElement) || !this.opts.list.contains(active)) return null;
		if (active.matches(".ungrouped-heading-toggle")) return { kind: "toggle", path: UNGROUPED_RAIL_KEY };
		const section = active.closest<HTMLElement>(".project-group, .ungrouped-section");
		const path = section?.dataset.projectPath ?? null;
		if (path && active.matches(".project-group-select")) return { kind: "select", path };
		if (path && active.matches(".project-group-toggle")) return { kind: "toggle", path };
		if (path && active.matches(".project-group-overflow")) return { kind: "overflow", path };
		if (path && active.matches(".project-group-add")) return { kind: "add", path };
		if (active.matches(".session-item") && active.dataset.sessionId) {
			return { kind: "session", id: active.dataset.sessionId, parentPath: path };
		}
		return null;
	}

	private restoreFocus(descriptor: FocusDescriptor): void {
		const findSection = (path: string): HTMLElement | null => {
			for (const candidate of this.opts.list.querySelectorAll<HTMLElement>(".project-group, .ungrouped-section")) {
				if (candidate.dataset.projectPath === path) return candidate;
			}
			return null;
		};
		let target: HTMLElement | null = null;
		switch (descriptor.kind) {
			case "select":
				target = findSection(descriptor.path)?.querySelector<HTMLElement>(".project-group-select") ?? null;
				break;
			case "toggle":
				target =
					findSection(descriptor.path)?.querySelector<HTMLElement>(
						".project-group-toggle, .ungrouped-heading-toggle",
					) ?? null;
				break;
			case "overflow":
				target = findSection(descriptor.path)?.querySelector<HTMLElement>(".project-group-overflow") ?? null;
				break;
			case "add":
				target = findSection(descriptor.path)?.querySelector<HTMLElement>(".project-group-add") ?? null;
				break;
			case "session": {
				for (const candidate of this.opts.list.querySelectorAll<HTMLElement>(".session-item")) {
					if (candidate.dataset.sessionId === descriptor.id) {
						target = candidate;
						break;
					}
				}
				if (!target && descriptor.parentPath) {
					target =
						findSection(descriptor.parentPath)?.querySelector<HTMLElement>(
							".project-group-select, .ungrouped-heading-toggle",
						) ?? null;
				}
				break;
			}
		}
		if (target && target.getClientRects().length > 0) {
			target.focus({ preventScroll: true });
		}
	}
}
