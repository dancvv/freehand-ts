import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isJsonObject, isProcessAlive, type SessionId } from "@freehandts/core";
import type { ComposerContent } from "./composer-types.js";
import type { WindowDraftPromoteMode } from "./composer-store.js";
import { desktopSessionId } from "./paths.js";
import type { FollowUp, FollowUpOrigin } from "./protocol.js";

export interface IpcFrameAuthCheck {
	readonly registered: boolean;
	readonly destroyed: boolean;
	readonly senderMatches: boolean;
	readonly hasMainFrame: boolean;
	readonly frameIsMain: boolean;
	readonly frameUrl: string;
	readonly expectedUrl: string;
}

export function authorizeIpcFrame(check: IpcFrameAuthCheck): boolean {
	return (
		check.registered &&
		!check.destroyed &&
		check.senderMatches &&
		check.hasMainFrame &&
		check.frameIsMain &&
		check.frameUrl === check.expectedUrl
	);
}

export function assertWindowSelectedSession(
	selected: SessionId | null,
	requested: unknown,
): SessionId {
	const id = desktopSessionId(requested);
	if (selected === null || id !== selected) {
		throw new Error("The selected session changed. Select it again to continue.");
	}
	return id;
}

export function assertSessionTargetField(
	selected: SessionId | null,
	value: unknown,
	field: string = "sessionId",
): SessionId {
	if (!isJsonObject(value)) {
		throw new Error("Invalid session request.");
	}
	return assertWindowSelectedSession(selected, value[field]);
}

export const DEFAULT_WINDOW_ID = "main";
const WINDOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const JOURNAL_SCAN_LIMIT = 4 * 1024 * 1024;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 10;

export type FollowUpReason = NonNullable<FollowUp["reason"]>;

export interface PersistedWindowState {
	readonly id: string;
	readonly project: string | null;
	readonly selected: SessionId | null;
	readonly tabs: readonly SessionId[];
	readonly recentTabs?: readonly SessionId[];
}

export interface PersistedFollowUpRecord {
	readonly sessionId: SessionId;
	readonly id: string;
	readonly text: string;
	readonly content?: ComposerContent;
	readonly state?: FollowUp["state"];
	readonly reason?: FollowUpReason;
	readonly origin?: FollowUpOrigin;
	readonly ownerPid?: number;
	readonly journalBytes?: number;
}

export interface WindowNavigation {
	readonly id: string;
	project: string | null;
	selected: SessionId | null;
	tabOrder: SessionId[];
	recentTabs: SessionId[];
	selection: number;
	attached: boolean;
	readonly draftSessions: Set<SessionId>;
}

export function normalizeWindowId(value: unknown): string {
	if (typeof value !== "string" || !WINDOW_ID_PATTERN.test(value)) {
		throw new Error("Invalid window ID.");
	}
	return value;
}

export function draftSlotForWindow(windowId: string): string | undefined {
	const normalized = normalizeWindowId(windowId);
	return normalized === DEFAULT_WINDOW_ID ? undefined : normalized;
}

function snapshotNavigation(nav: WindowNavigation): PersistedWindowState {
	return { id: nav.id, project: nav.project, selected: nav.selected, tabs: [...nav.tabOrder], recentTabs: [...nav.recentTabs] };
}

export class WindowRegistry {
	private readonly windows = new Map<string, WindowNavigation>();
	private focusedId: string = DEFAULT_WINDOW_ID;
	private nextSecondaryIndex = 2;
	private backgroundPreferredId: string | null = null;
	private backgroundPreferredNav: PersistedWindowState | null = null;

	public constructor(initial: {
		readonly project: string | null;
		readonly selected: SessionId | null;
		readonly tabs: readonly SessionId[];
		readonly recentTabs: readonly SessionId[];
	}) {
		this.windows.set(DEFAULT_WINDOW_ID, {
			id: DEFAULT_WINDOW_ID,
			project: initial.project,
			selected: initial.selected,
			tabOrder: [...initial.tabs],
			recentTabs: [...initial.recentTabs],
			selection: 1,
			attached: false,
			draftSessions: new Set(),
		});
	}

	public get(windowId: string = DEFAULT_WINDOW_ID): WindowNavigation {
		const id = normalizeWindowId(windowId);
		let nav = this.windows.get(id);
		if (!nav) {
			nav = {
				id,
				project: null,
				selected: null,
				tabOrder: [],
				recentTabs: [],
				selection: 1,
				attached: false,
				draftSessions: new Set(),
			};
			this.windows.set(id, nav);
		}
		return nav;
	}

	public has(windowId: string): boolean {
		return this.windows.has(windowId);
	}

	public isAttached(windowId: string): boolean {
		return this.windows.get(windowId)?.attached ?? false;
	}

	public attachedIds(): string[] {
		const ids: string[] = [];
		for (const nav of this.windows.values()) {
			if (nav.attached) ids.push(nav.id);
		}
		return ids;
	}

	public register(seedFromWindowId?: string): string {
		this.backgroundPreferredId = null;
		this.backgroundPreferredNav = null;
		const main = this.get(DEFAULT_WINDOW_ID);
		if (!main.attached) {
			main.attached = true;
			this.focusedId = DEFAULT_WINDOW_ID;
			return DEFAULT_WINDOW_ID;
		}
		let id = `window-${this.nextSecondaryIndex++}`;
		while (this.windows.has(id)) {
			id = `window-${this.nextSecondaryIndex++}`;
		}
		const seed = seedFromWindowId && this.windows.has(seedFromWindowId)
			? this.windows.get(seedFromWindowId)
			: this.windows.get(this.focusedId) ?? main;
		this.windows.set(id, {
			id,
			project: seed?.project ?? null,
			selected: null,
			tabOrder: [],
			recentTabs: [],
			selection: 1,
			attached: true,
			draftSessions: new Set(),
		});
		this.focusedId = id;
		return id;
	}

	public focus(windowId: string): void {
		const nav = this.windows.get(windowId);
		if (nav?.attached) {
			this.focusedId = windowId;
		}
	}

	public recordDraftSession(windowId: string, sessionId: SessionId): void {
		this.get(windowId).draftSessions.add(sessionId);
	}

	public beginBackgroundClose(preferredWindowId?: string | null): void {
		const candidate = preferredWindowId ? this.windows.get(preferredWindowId) : undefined;
		const focused = this.windows.get(this.focusedId);
		const target = candidate?.attached ? candidate : focused?.attached ? focused : null;
		if (!target) {
			this.backgroundPreferredId = null;
			this.backgroundPreferredNav = null;
			return;
		}
		this.backgroundPreferredId = target.id;
		this.backgroundPreferredNav = snapshotNavigation(target);
	}

	public unregister(windowId: string): {
		readonly isLastWindow: boolean;
		readonly wasPrimary: boolean;
		readonly draftPromotion: WindowDraftPromoteMode;
		readonly draftSessions: readonly SessionId[];
		readonly closedNav: PersistedWindowState | null;
	} {
		const nav = this.windows.get(windowId);
		if (!nav) {
			return {
				isLastWindow: this.attachedIds().length === 0,
				wasPrimary: windowId === DEFAULT_WINDOW_ID,
				draftPromotion: "never",
				draftSessions: [],
				closedNav: null,
			};
		}
		nav.attached = false;
		const draftSessions = [...nav.draftSessions];
		nav.draftSessions.clear();
		const closedNav = snapshotNavigation(nav);
		if (this.backgroundPreferredId === windowId) {
			this.backgroundPreferredNav = closedNav;
		}
		const remaining = this.attachedIds();
		const isLastWindow = remaining.length === 0;
		const wasPrimary = windowId === DEFAULT_WINDOW_ID;
		let draftPromotion: WindowDraftPromoteMode = "never";
		if (!wasPrimary) {
			if (this.backgroundPreferredId !== null) {
				draftPromotion = windowId === this.backgroundPreferredId ? "replace-primary" : "never";
			} else if (isLastWindow) {
				draftPromotion = "replace-primary";
			}
			this.windows.delete(windowId);
		}

		if (isLastWindow) {
			const preferred = this.backgroundPreferredNav;
			this.backgroundPreferredId = null;
			this.backgroundPreferredNav = null;
			const targetNav = preferred ?? (!wasPrimary ? closedNav : null);
			if (targetNav) {
				const main = this.get(DEFAULT_WINDOW_ID);
				main.project = targetNav.project;
				main.selected = targetNav.selected;
				main.tabOrder = [...targetNav.tabs];
				main.recentTabs = [...(targetNav.recentTabs ?? [])];
				main.selection++;
			}
		}

		if (this.focusedId === windowId) {
			this.focusedId = remaining.at(-1) ?? DEFAULT_WINDOW_ID;
		}

		return { isLastWindow, wasPrimary, draftPromotion, draftSessions, closedNav };
	}

	public primaryNavigation(): PersistedWindowState {
		if (this.backgroundPreferredNav) return this.backgroundPreferredNav;
		const focused = this.windows.get(this.focusedId);
		return snapshotNavigation(focused?.attached ? focused : this.get(DEFAULT_WINDOW_ID));
	}

	public persistedWindows(): readonly PersistedWindowState[] {
		const attached: PersistedWindowState[] = [];
		for (const nav of this.windows.values()) {
			if (!nav.attached) continue;
			attached.push(snapshotNavigation(nav));
		}
		if (attached.length > 0) return attached;
		return [this.primaryNavigation()];
	}

	public navigations(): Iterable<WindowNavigation> {
		return this.windows.values();
	}
}

export interface LifecycleWindowHandle {
	readonly id: string;
	readonly key: number;
	isDestroyed(): boolean;
	isWebContentsDestroyed(): boolean;
}

export interface WindowLifecycleCallbacks<W extends LifecycleWindowHandle> {
	readonly createWindow: (seedFromWindowId?: string) => W;
	readonly focusWindow: (win: W) => void;
	readonly focusedKey: () => number | null;
	readonly unregisterWindow: (id: string) => Promise<void>;
	readonly onOpened: () => void;
	readonly shouldReopen: () => boolean;
}

interface TrackedWindowEntry<W extends LifecycleWindowHandle> {
	readonly win: W;
	closing: boolean;
	closed: boolean;
}

export class WindowLifecycleCoordinator<W extends LifecycleWindowHandle> {
	private readonly windows = new Map<number, TrackedWindowEntry<W>>();
	private lastFocusedId: string | null = null;
	private inFlightUnregisters = 0;
	private pendingReopen = false;

	public constructor(private readonly callbacks: WindowLifecycleCallbacks<W>) {}

	public register(win: W): void {
		this.windows.set(win.key, { win, closing: false, closed: false });
		this.lastFocusedId = win.id;
		this.pendingReopen = false;
	}

	public getByKey(key: number): W | undefined {
		return this.windows.get(key)?.win;
	}

	public allWindows(): W[] {
		const list: W[] = [];
		for (const entry of this.windows.values()) {
			list.push(entry.win);
		}
		return list;
	}

	public size(): number {
		return this.windows.size;
	}

	public activeWindows(): W[] {
		const list: W[] = [];
		for (const entry of this.windows.values()) {
			if (!entry.closing && !entry.closed && !entry.win.isDestroyed() && !entry.win.isWebContentsDestroyed()) {
				list.push(entry.win);
			}
		}
		return list;
	}

	public hasInFlightTeardown(): boolean {
		if (this.inFlightUnregisters > 0) return true;
		for (const entry of this.windows.values()) {
			if (entry.closing || entry.closed || entry.win.isDestroyed() || entry.win.isWebContentsDestroyed()) {
				return true;
			}
		}
		return false;
	}

	public hasPendingReopen(): boolean {
		return this.pendingReopen;
	}

	public cancelPendingReopen(): void {
		this.pendingReopen = false;
	}

	public lastFocusedWindowId(): string | null {
		return this.lastFocusedId;
	}

	public noteFocused(key: number): boolean {
		const entry = this.windows.get(key);
		if (!entry || entry.closing || entry.closed) return false;
		this.lastFocusedId = entry.win.id;
		return true;
	}

	public focusedWindow(): W | null {
		const focusedKey = this.callbacks.focusedKey();
		if (focusedKey !== null) {
			const entry = this.windows.get(focusedKey);
			if (entry && !entry.closing && !entry.closed && !entry.win.isDestroyed() && !entry.win.isWebContentsDestroyed()) {
				return entry.win;
			}
		}
		const active = this.activeWindows();
		if (this.lastFocusedId) {
			const match = active.find((win) => win.id === this.lastFocusedId);
			if (match) return match;
		}
		return active.at(-1) ?? null;
	}

	public markClosing(key: number): void {
		const entry = this.windows.get(key);
		if (!entry || entry.closing) return;
		entry.closing = true;
		if (this.lastFocusedId === entry.win.id) {
			this.lastFocusedId = this.activeWindows().at(-1)?.id ?? null;
		}
	}

	public markAllActiveClosing(): W[] {
		const active = this.activeWindows();
		for (const win of active) {
			this.markClosing(win.key);
		}
		return active;
	}

	public finishClose(key: number): Promise<void> {
		const entry = this.windows.get(key);
		if (!entry || entry.closed) return Promise.resolve();
		entry.closing = true;
		entry.closed = true;
		this.windows.delete(key);
		if (this.lastFocusedId === entry.win.id) {
			this.lastFocusedId = this.activeWindows().at(-1)?.id ?? null;
		}
		this.inFlightUnregisters += 1;
		let unregisterPromise: Promise<void>;
		try {
			unregisterPromise = Promise.resolve(this.callbacks.unregisterWindow(entry.win.id));
		} catch {
			unregisterPromise = Promise.resolve();
		}
		return unregisterPromise
			.catch(() => {})
			.finally(() => {
				this.inFlightUnregisters -= 1;
				this.flushPendingReopen();
			});
	}

	public openOrFocus(): W | null {
		this.callbacks.onOpened();
		const target = this.focusedWindow();
		if (target) {
			this.pendingReopen = false;
			this.callbacks.focusWindow(target);
			return target;
		}
		if (this.hasInFlightTeardown()) {
			this.pendingReopen = true;
			return null;
		}
		this.pendingReopen = false;
		return this.callbacks.createWindow();
	}

	public openNewWindow(seedFromWindowId?: string): W | null {
		this.callbacks.onOpened();
		const active = this.activeWindows();
		if (active.length === 0 && this.hasInFlightTeardown()) {
			this.pendingReopen = true;
			return null;
		}
		this.pendingReopen = false;
		const seed = seedFromWindowId
			? active.find((win) => win.id === seedFromWindowId)
			: this.focusedWindow();
		return this.callbacks.createWindow(seed?.id);
	}

	private flushPendingReopen(): void {
		if (!this.pendingReopen) return;
		if (!this.callbacks.shouldReopen()) {
			this.pendingReopen = false;
			return;
		}
		if (this.hasInFlightTeardown()) return;
		this.pendingReopen = false;
		this.openOrFocus();
	}
}

export function journalByteSize(sessionDir: string): number {
	try {
		const journalPath = join(sessionDir, "log", "journal.jsonl");
		const stat = lstatSync(journalPath);
		return stat.isFile() ? stat.size : 0;
	} catch {
		return 0;
	}
}

function stripContextPrefix(text: string): string {
	return text.startsWith("<context>") && text.includes("</context>")
		? text.slice(text.indexOf("</context>") + "</context>".length).trimStart()
		: text;
}

export type JournalDeliveryOutcome = "absent" | "started" | "settled";

export function journalOutcomeAfter(
	sessionDir: string,
	offsetBytes: number,
	expectedText: string,
	expectedImages = 0,
): JournalDeliveryOutcome {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	let text: string;
	try {
		if (!lstatSync(journalPath).isFile()) return "absent";
		const fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size <= 0) return "absent";
			const start = Math.max(0, Math.min(stat.size, Number.isSafeInteger(offsetBytes) ? offsetBytes : 0));
			const length = Math.min(stat.size - start, JOURNAL_SCAN_LIMIT);
			if (length <= 0) return "absent";
			const buffer = Buffer.alloc(length);
			let read = 0;
			while (read < length) {
				const count = readSync(fd, buffer, read, length - read, start + read);
				if (!count) break;
				read += count;
			}
			text = buffer.toString("utf8", 0, read);
		} finally {
			closeSync(fd);
		}
	} catch {
		return "absent";
	}

	const normalizedExpected = expectedText.trim();
	let sawMessage = false;
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isJsonObject(parsed)) continue;
		if (!sawMessage) {
			if (parsed["kind"] !== "user" || parsed["context_only"] === true) continue;
			const rawText = typeof parsed["text"] === "string" ? parsed["text"] : "";
			const visible = stripContextPrefix(rawText).trim();
			const images = typeof parsed["images"] === "number" && Number.isInteger(parsed["images"]) ? parsed["images"] : 0;
			if (visible === normalizedExpected && images === expectedImages) {
				sawMessage = true;
			}
		} else if (parsed["kind"] === "turn_end" || parsed["kind"] === "interrupt") {
			return "settled";
		}
	}
	return sawMessage ? "started" : "absent";
}

export function wasMessageJournaledAfter(
	sessionDir: string,
	offsetBytes: number,
	expectedText: string,
	expectedImages = 0,
): boolean {
	return journalOutcomeAfter(sessionDir, offsetBytes, expectedText, expectedImages) !== "absent";
}

export function isFollowUpReason(value: unknown): value is FollowUpReason {
	return value === "paused" || value === "stopped" || value === "external" || value === "closed-window";
}

export function isFollowUpOrigin(value: unknown): value is FollowUpOrigin {
	return value === "submit" || value === "steering" || value === "next-turn" || value === "external" || value === "closed-window";
}

interface JournalDeliveryEvidence {
	readonly byteOffset: number;
	readonly visible: string;
	readonly images: number;
	settled: boolean;
	consumed: boolean;
}

function scanJournalDeliveryEvidence(sessionDir: string, startOffsetBytes: number): JournalDeliveryEvidence[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	let buffer: Buffer;
	let start = 0;
	let bytesRead = 0;
	try {
		if (!lstatSync(journalPath).isFile()) return [];
		const fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size <= 0) return [];
			start = Math.max(0, Math.min(stat.size, Number.isSafeInteger(startOffsetBytes) ? startOffsetBytes : 0));
			const length = Math.min(stat.size - start, JOURNAL_SCAN_LIMIT);
			if (length <= 0) return [];
			buffer = Buffer.alloc(length);
			while (bytesRead < length) {
				const count = readSync(fd, buffer, bytesRead, length - bytesRead, start + bytesRead);
				if (!count) break;
				bytesRead += count;
			}
		} finally {
			closeSync(fd);
		}
	} catch {
		return [];
	}

	const entries: JournalDeliveryEvidence[] = [];
	let lineStart = 0;
	while (lineStart < bytesRead) {
		let lineEnd = buffer.indexOf(0x0a, lineStart);
		if (lineEnd === -1 || lineEnd > bytesRead) lineEnd = bytesRead;
		const lineOffset = start + lineStart;
		const trimmed = buffer.toString("utf8", lineStart, lineEnd).trim();
		lineStart = lineEnd + 1;
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isJsonObject(parsed)) continue;
		if (parsed["kind"] === "user" && parsed["context_only"] !== true) {
			const rawText = typeof parsed["text"] === "string" ? parsed["text"] : "";
			const visible = stripContextPrefix(rawText).trim();
			const images = typeof parsed["images"] === "number" && Number.isInteger(parsed["images"]) ? parsed["images"] : 0;
			entries.push({ byteOffset: lineOffset, visible, images, settled: false, consumed: false });
		} else if (parsed["kind"] === "turn_end" || parsed["kind"] === "interrupt") {
			for (const pending of entries) pending.settled = true;
		}
	}
	return entries;
}

/**
 * Reconciles a session's persisted follow-ups as a batch so one journal delivery
 * can consume at most one matching queued/started record (preventing identical-text
 * follow-ups from both disappearing after a single delivery).
 */
export function reconcileSessionFollowUps(
	records: readonly PersistedFollowUpRecord[],
	sessionDir: string | null,
	currentPid: number = process.pid,
): FollowUp[] {
	if (records.length === 0) return [];
	let minOffset = Infinity;
	for (const record of records) {
		const state = record.state ?? "draft";
		if (state === "draft" || state === "unconfirmed" || state === "next") continue;
		const offset =
			typeof record.journalBytes === "number" && Number.isSafeInteger(record.journalBytes) && record.journalBytes >= 0
				? record.journalBytes
				: 0;
		if (offset < minOffset) minOffset = offset;
	}
	const evidence =
		sessionDir && Number.isFinite(minOffset)
			? scanJournalDeliveryEvidence(sessionDir, minOffset)
			: [];

	const results: FollowUp[] = [];
	for (const record of records) {
		const base = {
			id: record.id,
			text: record.text,
			...(record.content ? { content: record.content } : {}),
		};
		const state = record.state ?? "draft";
		if (state === "unconfirmed") {
			results.push({ ...base, state: "unconfirmed", ...(record.origin ? { origin: record.origin } : {}) });
			continue;
		}
		if (state === "draft") {
			results.push({
				...base,
				state: "draft",
				...(record.reason ? { reason: record.reason } : {}),
				...(record.origin ? { origin: record.origin } : {}),
			});
			continue;
		}
		const ownerPid = record.ownerPid;
		const ownedByOtherLiveProcess =
			typeof ownerPid === "number" &&
			Number.isSafeInteger(ownerPid) &&
			ownerPid > 0 &&
			ownerPid !== currentPid &&
			isProcessAlive(ownerPid);
		if (ownedByOtherLiveProcess) {
			results.push({ ...base, state, ...(record.origin ? { origin: record.origin } : {}) });
			continue;
		}
		if (state === "next") {
			results.push({
				...base,
				state: "draft",
				reason: "stopped",
				origin: record.origin ?? "next-turn",
			});
			continue;
		}

		const expectedText = record.text.trim();
		const expectedImages = record.content?.images.length ?? 0;
		const offset =
			typeof record.journalBytes === "number" && Number.isSafeInteger(record.journalBytes) && record.journalBytes >= 0
				? record.journalBytes
				: 0;
		const matched = evidence.find(
			(item) =>
				!item.consumed &&
				item.byteOffset >= offset &&
				item.visible === expectedText &&
				item.images === expectedImages,
		);
		if (matched) {
			matched.consumed = true;
			if (matched.settled) continue;
			results.push({
				...base,
				state: "started",
				origin: record.origin ?? (state === "started" ? "submit" : "steering"),
			});
			continue;
		}
		if (state === "started") {
			results.push({ ...base, state: "started", origin: record.origin ?? "submit" });
			continue;
		}
		results.push({ ...base, state: "unconfirmed", origin: record.origin ?? "steering" });
	}
	return results;
}

export function reconcilePersistedFollowUp(
	record: PersistedFollowUpRecord,
	sessionDir: string | null,
	currentPid: number = process.pid,
): FollowUp | null {
	return reconcileSessionFollowUps([record], sessionDir, currentPid)[0] ?? null;
}

function sleepSync(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		const until = Date.now() + ms;
		while (Date.now() < until) {
			// Fallback spin when SharedArrayBuffer is unavailable.
		}
	}
}

export function withSyncFileLock<T>(lockPath: string, fn: () => T, timeoutMs = 5_000): T {
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + timeoutMs;
	const payload = JSON.stringify({ pid: process.pid, ts: Date.now() });

	for (;;) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeSync(fd, Buffer.from(payload, "utf8"));
			} finally {
				closeSync(fd);
			}
			break;
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : "";
			if (code !== "EEXIST") throw error;
			try {
				const raw = readFileSync(lockPath, "utf8");
				const parsed: unknown = JSON.parse(raw);
				const holderPid = isJsonObject(parsed) && typeof parsed["pid"] === "number" ? parsed["pid"] : 0;
				if (holderPid > 0 && !isProcessAlive(holderPid)) {
					rmSync(lockPath, { force: true });
					continue;
				}
			} catch {
				try {
					const ageMs = Date.now() - statSync(lockPath).mtimeMs;
					if (ageMs > LOCK_STALE_MS) {
						rmSync(lockPath, { force: true });
						continue;
					}
				} catch {
					continue;
				}
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for lock ${lockPath}`);
			}
			sleepSync(LOCK_POLL_MS);
		}
	}

	try {
		return fn();
	} finally {
		rmSync(lockPath, { force: true });
	}
}
