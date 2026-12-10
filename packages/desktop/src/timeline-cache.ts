import type { Entry, SessionImageRef } from "./protocol.js";

function sessionImagesEqual(
	a: readonly SessionImageRef[] | undefined,
	b: readonly SessionImageRef[] | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		const left = a[i]!;
		const right = b[i]!;
		if (left.kind !== right.kind || left.name !== right.name) return false;
		if (left.kind === "draft" && right.kind === "draft") {
			if (left.hash !== right.hash) return false;
		} else if (left.kind === "stored" && right.kind === "stored") {
			if (left.file !== right.file) return false;
		} else if (left.kind === "transcript" && right.kind === "transcript") {
			if (left.itemIndex !== right.itemIndex || left.imageIndex !== right.imageIndex) return false;
		} else {
			return false;
		}
	}
	return true;
}

export interface TimelineSnapshotMeta {
	readonly sessionId: string;
	readonly entries: readonly Entry[];
	readonly activeIndex: number | null;
	readonly running: boolean;
	readonly retryFailureId: string | undefined;
	readonly externalLocked: boolean;
}

export interface TimelineCacheLimits {
	readonly maxSessions?: number;
	readonly maxEntries?: number;
	readonly maxSingleSessionEntries?: number;
}

export interface TimelineCacheStats {
	readonly sessions: number;
	readonly totalEntries: number;
	readonly hits: number;
	readonly misses: number;
	readonly sameSessionSkips: number;
	readonly evictions: number;
}

interface ActiveTimelineState {
	readonly meta: TimelineSnapshotMeta;
	readonly entryNodes: readonly HTMLElement[];
	dirty: boolean;
}

interface CachedTimelineRecord {
	readonly meta: TimelineSnapshotMeta;
	readonly fragment: DocumentFragment;
	readonly entryNodes: readonly HTMLElement[];
	readonly historyDecorationKey: string | null;
}

const DEFAULT_MAX_SESSIONS = 4;
const DEFAULT_MAX_ENTRIES = 4_000;
const DEFAULT_MAX_SINGLE_SESSION_ENTRIES = 4_000;

export function entriesEqual(a: readonly Entry[], b: readonly Entry[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i]!;
		const right = b[i]!;
		if (left === right) continue;
		if (left.kind !== right.kind) return false;
		if (left.kind === "tool" && right.kind === "tool") {
			if (
				left.command !== right.command || left.description !== right.description ||
				left.output !== right.output || left.status !== right.status || left.state !== right.state ||
				left.outputFile !== right.outputFile || left.truncated !== right.truncated
			) {
				return false;
			}
		} else if (left.kind === "user" && right.kind === "user") {
			if (left.text !== right.text || !sessionImagesEqual(left.images, right.images)) return false;
		} else if (left.kind !== "tool" && right.kind !== "tool") {
			if (left.text !== right.text) return false;
		} else {
			return false;
		}
	}
	return true;
}

function snapshotMatches(cached: TimelineSnapshotMeta, next: TimelineSnapshotMeta): boolean {
	return (
		cached.sessionId === next.sessionId &&
		cached.running === next.running &&
		cached.activeIndex === next.activeIndex &&
		cached.retryFailureId === next.retryFailureId &&
		cached.externalLocked === next.externalLocked &&
		entriesEqual(cached.entries, next.entries)
	);
}

export class TimelineCache {
	private readonly maxSessions: number;
	private readonly maxEntries: number;
	private readonly maxSingleSessionEntries: number;
	private readonly inactive = new Map<string, CachedTimelineRecord>();
	private active: ActiveTimelineState | null = null;
	private totalEntries = 0;
	private hits = 0;
	private misses = 0;
	private sameSessionSkips = 0;
	private evictions = 0;

	public constructor(limits: TimelineCacheLimits = {}) {
		this.maxSessions = Math.max(0, limits.maxSessions ?? DEFAULT_MAX_SESSIONS);
		this.maxEntries = Math.max(0, limits.maxEntries ?? DEFAULT_MAX_ENTRIES);
		this.maxSingleSessionEntries = Math.max(0, limits.maxSingleSessionEntries ?? DEFAULT_MAX_SINGLE_SESSION_ENTRIES);
	}

	/**
	 * Attempts to reuse either the currently mounted timeline (same session, unchanged)
	 * or a bounded cached DOM fragment for a previously visited tab.
	 * Returns the reused entryNodes array on hit, or null when a fresh render is required.
	 */
	public prepare(options: {
		readonly timeline: HTMLElement;
		readonly next: TimelineSnapshotMeta | null;
		readonly openTabIds: readonly string[];
	}): readonly HTMLElement[] | null {
		const { timeline, next, openTabIds } = options;
		const openSet = new Set(openTabIds);
		const prev = this.active;
		const changedSession = (prev?.meta.sessionId ?? null) !== (next?.sessionId ?? null);

		// Same session with identical entries and state: keep live DOM completely untouched
		// (preserves current text selection, collapsed tool groups, inline images, and avoids work).
		if (!changedSession && prev && next && !prev.dirty && snapshotMatches(prev.meta, next)) {
			if (prev.entryNodes.length === next.entries.length) {
				this.sameSessionSkips++;
				this.prune(openSet, next.sessionId);
				return prev.entryNodes;
			}
		}

		// Switching away from a clean, idle, still-open session: stash its DOM into bounded LRU.
		if (changedSession && prev) {
			this.stashActive(timeline, prev, openSet);
			this.active = null;
		}

		// Drop any cached inactive tabs that were closed or trashed.
		this.prune(openSet, next?.sessionId ?? null);

		if (!next) {
			if (timeline.childNodes.length > 0) timeline.replaceChildren();
			delete timeline.dataset.historyDecorationKey;
			this.active = null;
			return [];
		}

		if (changedSession) {
			const cached = this.inactive.get(next.sessionId);
			if (cached) {
				this.inactive.delete(next.sessionId);
				this.totalEntries -= cached.meta.entries.length;
				if (!next.running && snapshotMatches(cached.meta, next) && cached.entryNodes.length === next.entries.length) {
					timeline.replaceChildren(cached.fragment);
					if (cached.historyDecorationKey !== null) {
						timeline.dataset.historyDecorationKey = cached.historyDecorationKey;
					} else {
						delete timeline.dataset.historyDecorationKey;
					}
					this.active = { meta: next, entryNodes: cached.entryNodes, dirty: false };
					this.hits++;
					return cached.entryNodes;
				}
			}
			this.misses++;
		}

		// Fresh render required; clear stale decoration key so history actions re-decorate cleanly.
		delete timeline.dataset.historyDecorationKey;
		return null;
	}

	/** Records the freshly rendered active timeline so subsequent switches can stash it. */
	public commit(meta: TimelineSnapshotMeta | null, entryNodes: readonly HTMLElement[]): void {
		if (!meta) {
			this.active = null;
			return;
		}
		this.active = { meta, entryNodes, dirty: false };
	}

	/** Marks the active session dirty or drops an inactive session (e.g. live streaming, external update). */
	public invalidate(sessionId: string | null): void {
		if (!sessionId) return;
		if (this.active?.meta.sessionId === sessionId) {
			this.active.dirty = true;
		}
		const existing = this.inactive.get(sessionId);
		if (existing) {
			this.inactive.delete(sessionId);
			this.totalEntries -= existing.meta.entries.length;
		}
	}

	/** Releases all cached inactive sessions that are no longer open tabs. */
	public prune(openTabIds: ReadonlySet<string> | readonly string[], activeSessionId: string | null = this.active?.meta.sessionId ?? null): void {
		const openSet = openTabIds instanceof Set ? openTabIds : new Set(openTabIds);
		for (const [id, record] of this.inactive) {
			if (id !== activeSessionId && !openSet.has(id)) {
				this.inactive.delete(id);
				this.totalEntries -= record.meta.entries.length;
				this.evictions++;
			}
		}
	}

	public clear(): void {
		this.inactive.clear();
		this.active = null;
		this.totalEntries = 0;
	}

	public hasCached(sessionId: string): boolean {
		return this.inactive.has(sessionId);
	}

	public stats(): TimelineCacheStats {
		return {
			sessions: this.inactive.size,
			totalEntries: this.totalEntries,
			hits: this.hits,
			misses: this.misses,
			sameSessionSkips: this.sameSessionSkips,
			evictions: this.evictions,
		};
	}

	private stashActive(timeline: HTMLElement, prev: ActiveTimelineState, openSet: ReadonlySet<string>): void {
		const { sessionId, entries, running } = prev.meta;
		const entryCount = entries.length;
		const canCache =
			!prev.dirty &&
			!running &&
			this.maxSessions > 0 &&
			entryCount > 0 &&
			entryCount <= this.maxSingleSessionEntries &&
			entryCount <= this.maxEntries &&
			openSet.has(sessionId) &&
			timeline.childNodes.length > 0 &&
			!hasPendingInlineImages(timeline);

		if (!canCache) {
			delete timeline.dataset.historyDecorationKey;
			return;
		}

		const historyDecorationKey = timeline.dataset.historyDecorationKey ?? null;
		delete timeline.dataset.historyDecorationKey;
		const fragment = timeline.ownerDocument.createDocumentFragment();
		fragment.append(...timeline.childNodes);

		const existing = this.inactive.get(sessionId);
		if (existing) {
			this.inactive.delete(sessionId);
			this.totalEntries -= existing.meta.entries.length;
		}

		this.inactive.set(sessionId, {
			meta: prev.meta,
			fragment,
			entryNodes: prev.entryNodes,
			historyDecorationKey,
		});
		this.totalEntries += entryCount;
		this.evictToBounds();
	}

	private evictToBounds(): void {
		while (this.inactive.size > this.maxSessions || this.totalEntries > this.maxEntries) {
			const oldest = this.inactive.entries().next().value;
			if (!oldest) break;
			const [id, record] = oldest;
			this.inactive.delete(id);
			this.totalEntries -= record.meta.entries.length;
			this.evictions++;
		}
	}
}

function hasPendingInlineImages(timeline: HTMLElement): boolean {
	return (
		typeof timeline.querySelector === "function" &&
		(timeline.querySelector(".markdown-image-status") !== null || timeline.querySelector(".user-image-status") !== null)
	);
}
