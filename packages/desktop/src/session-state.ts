export interface PerSessionUiState {
	scrollTop: number;
	followBottom: boolean;
	anchorEntryIndex: number | null;
	activeViewId: string;
	terminalOpen: boolean;
	promptSelection: readonly [number, number] | null;
	unread: boolean;
}

const LEGACY_STORAGE_KEY = "freehand.workbench-ui.v1";
const STORAGE_KEY_PREFIX = "freehand.workbench-ui.v2:";
const DEFAULT_WINDOW_ID = "main";
const MAX_SESSIONS = 80;

export function sessionUiStorageKey(windowId: string = DEFAULT_WINDOW_ID): string {
	return `${STORAGE_KEY_PREFIX}${windowId || DEFAULT_WINDOW_ID}`;
}

export type UpdateRouting = "ignore-stale" | "apply-active" | "apply-background";

export function routeDesktopUpdate(options: {
	readonly updateRevision: number;
	readonly currentRevision: number;
	readonly updateSessionId: string | null;
	readonly activeSessionId: string | null;
}): UpdateRouting {
	if (options.updateRevision <= options.currentRevision) return "ignore-stale";
	if (options.updateSessionId === null || options.updateSessionId === options.activeSessionId) {
		return "apply-active";
	}
	return "apply-background";
}

export function reorderTabIds(currentIds: readonly string[], draggedId: string, targetId: string): string[] | null {
	const from = currentIds.indexOf(draggedId);
	const to = currentIds.indexOf(targetId);
	if (from < 0 || to < 0 || from === to) return null;
	const next = [...currentIds];
	next.splice(from, 1);
	next.splice(to, 0, draggedId);
	return next;
}

interface PersistedUi {
	readonly collapsedProjects: string[];
	readonly mru: string[];
	readonly sessions: Record<string, {
		readonly scrollTop: number;
		readonly followBottom: boolean;
		readonly activeViewId: string;
		readonly terminalOpen?: boolean;
	}>;
}

export class SessionUiStore {
	private readonly states = new Map<string, PerSessionUiState>();
	private readonly collapsedProjects = new Set<string>();
	private mru: string[] = [];
	private windowId: string | null = null;
	private lastSavedJson: string | null = null;

	public constructor(
		private readonly storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage(),
		initialWindowId: string | null = DEFAULT_WINDOW_ID,
	) {
		if (initialWindowId !== null) {
			this.bindWindow(initialWindowId);
		}
	}

	public bindWindow(windowId: string): void {
		const normalized = windowId || DEFAULT_WINDOW_ID;
		if (this.windowId === normalized) return;
		this.windowId = normalized;
		this.states.clear();
		this.collapsedProjects.clear();
		this.mru = [];
		this.lastSavedJson = null;
		this.load();
	}

	public get boundWindowId(): string | null {
		return this.windowId;
	}

	public peek(sessionId: string): PerSessionUiState | null {
		return this.states.get(sessionId) ?? null;
	}

	public get(sessionId: string): PerSessionUiState {
		let state = this.states.get(sessionId);
		if (!state) {
			state = {
				scrollTop: 0,
				followBottom: true,
				anchorEntryIndex: null,
				activeViewId: "scroll",
				terminalOpen: false,
				promptSelection: null,
				unread: false,
			};
			this.states.set(sessionId, state);
		}
		return state;
	}

	public capture(
		sessionId: string,
		patch: Partial<PerSessionUiState>,
		options?: { readonly persist?: boolean },
	): void {
		const current = this.get(sessionId);
		Object.assign(current, patch);
		this.prune();
		if (options?.persist !== false) {
			this.save();
		}
	}

	public flush(): void {
		this.save();
	}

	public markUnread(sessionId: string, unread: boolean): void {
		const current = this.get(sessionId);
		current.unread = unread;
	}

	public isUnread(sessionId: string): boolean {
		return this.states.get(sessionId)?.unread ?? false;
	}

	public recordMru(sessionId: string, openTabIds: readonly string[]): void {
		this.syncMru(openTabIds, sessionId);
		this.save();
	}

	public syncMru(openTabIds: readonly string[], activeId: string | null): void {
		if (activeId === null || this.mru[0] === activeId || !openTabIds.includes(activeId)) return;
		this.mru = [activeId, ...this.mru.filter((id) => id !== activeId)].slice(0, MAX_SESSIONS);
	}

	public previousMruTab(currentId: string | null, openTabIds: readonly string[]): string | null {
		const openSet = new Set(openTabIds);
		const candidate = this.mru.find((id) => id !== currentId && openSet.has(id));
		if (candidate) return candidate;
		return openTabIds.find((id) => id !== currentId) ?? null;
	}

	public isProjectExpanded(path: string): boolean {
		return !this.collapsedProjects.has(path);
	}

	public setProjectExpanded(path: string, expanded: boolean): void {
		if (expanded) this.collapsedProjects.delete(path);
		else this.collapsedProjects.add(path);
		this.save();
	}

	private prune(): void {
		while (this.states.size > MAX_SESSIONS) {
			const oldest = this.states.keys().next().value;
			if (oldest === undefined) break;
			this.states.delete(oldest);
		}
	}

	private load(): void {
		if (!this.windowId) return;
		try {
			const key = sessionUiStorageKey(this.windowId);
			let raw = this.storage?.getItem(key) ?? null;
			let fromLegacy = false;
			if (!raw && this.windowId === DEFAULT_WINDOW_ID) {
				raw = this.storage?.getItem(LEGACY_STORAGE_KEY) ?? null;
				fromLegacy = raw !== null;
			}
			if (!raw) return;
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object") return;
			const record = parsed as Record<string, unknown>;
			if (Array.isArray(record["collapsedProjects"])) {
				for (const item of record["collapsedProjects"]) {
					if (typeof item === "string") this.collapsedProjects.add(item);
				}
			}
			if (Array.isArray(record["mru"])) {
				this.mru = record["mru"].filter((item): item is string => typeof item === "string");
			}
			const sessions = record["sessions"];
			if (sessions && typeof sessions === "object") {
				for (const [id, value] of Object.entries(sessions as Record<string, unknown>)) {
					if (!value || typeof value !== "object") continue;
					const entry = value as Record<string, unknown>;
					const scrollTop =
						typeof entry["scrollTop"] === "number" && Number.isFinite(entry["scrollTop"])
							? Math.max(0, entry["scrollTop"])
							: 0;
					const followBottom =
						typeof entry["followBottom"] === "boolean"
							? entry["followBottom"]
							: scrollTop === 0;
					const rawViewId = typeof entry["activeViewId"] === "string" ? entry["activeViewId"] : "scroll";
					const migratedFromTerminalView = rawViewId === "human-terminal-panel";
					this.states.set(id, {
						scrollTop,
						followBottom,
						anchorEntryIndex: null,
						activeViewId: migratedFromTerminalView ? "scroll" : rawViewId,
						terminalOpen: typeof entry["terminalOpen"] === "boolean" ? entry["terminalOpen"] : migratedFromTerminalView,
						promptSelection: null,
						unread: false,
					});
				}
			}
			if (!fromLegacy) {
				this.lastSavedJson = raw;
			}
		} catch {
			// Ignore corrupted local UI state.
		}
	}

	private save(): void {
		if (!this.windowId) return;
		try {
			const sessions: PersistedUi["sessions"] = {};
			for (const [id, state] of this.states) {
				sessions[id] = {
					scrollTop: state.scrollTop,
					followBottom: state.followBottom,
					activeViewId: state.activeViewId,
					terminalOpen: state.terminalOpen,
				};
			}
			const payload: PersistedUi = {
				collapsedProjects: [...this.collapsedProjects],
				mru: this.mru.slice(0, MAX_SESSIONS),
				sessions,
			};
			const json = JSON.stringify(payload);
			if (json === this.lastSavedJson) return;
			this.storage?.setItem(sessionUiStorageKey(this.windowId), json);
			this.lastSavedJson = json;
		} catch {
			// Ignore storage quota / privacy mode failures.
		}
	}
}

function safeStorage(): Storage | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null;
	}
}
