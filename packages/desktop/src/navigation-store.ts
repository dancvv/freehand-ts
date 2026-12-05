import { mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { isJsonObject, type SessionId } from "@freehandts/core";
import { sessionInfo } from "@freehandts/host";
import { atomicWrite, content as parseContent } from "./composer-store.js";
import { desktopSessionId, sessionPath } from "./paths.js";
import { canonicalExistingDirectory } from "./project-workbench-main.js";
import type { FollowUp } from "./protocol.js";
import {
	isFollowUpOrigin,
	isFollowUpReason,
	reconcileSessionFollowUps,
	withSyncFileLock,
	type PersistedFollowUpRecord,
	type PersistedWindowState,
} from "./window-state.js";

export const NAVIGATION_STATE_VERSION = 3;

export interface NavigationMergeBase {
	readonly projects: readonly string[];
	readonly draftKeys: readonly string[];
}

export interface PersistedNavigationState {
	readonly project: string | null;
	readonly projects: readonly string[];
	readonly selected: SessionId | null;
	readonly tabs: readonly SessionId[];
	readonly recentTabs: readonly SessionId[];
	readonly windows: readonly PersistedWindowState[];
	readonly drafts: Map<SessionId, FollowUp[]>;
	readonly base: NavigationMergeBase;
}

export interface LoadNavigationOptions {
	readonly stateFile: string;
	readonly sessionsRoot: string;
}

export interface ExtraPersistedDraft {
	readonly sessionId: SessionId;
	readonly item: FollowUp;
	readonly ownerPid?: number;
	readonly journalBytes?: number;
}

export interface SaveNavigationOptions {
	readonly stateFile: string;
	readonly project: string | null;
	readonly projects: readonly string[];
	readonly selected: SessionId | null;
	readonly tabs: readonly SessionId[];
	readonly recentTabs?: readonly SessionId[];
	readonly windows?: readonly PersistedWindowState[];
	readonly drafts: ReadonlyMap<SessionId, readonly FollowUp[]>;
	readonly extraDrafts?: readonly ExtraPersistedDraft[];
	readonly base?: NavigationMergeBase;
}

export function normalizeSavedProjectPath(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || value.includes("\0") || !isAbsolute(value)) {
		return null;
	}
	return canonicalExistingDirectory(value) ?? resolve(value);
}

export function projectMatchKeys(value: string): Set<string> {
	const keys = new Set<string>([value, resolve(value)]);
	const canonical = canonicalExistingDirectory(value);
	if (canonical) keys.add(canonical);
	return keys;
}

export function registerProjectPath(projects: readonly string[], canonicalPath: string): string[] {
	const targetKeys = projectMatchKeys(canonicalPath);
	const next: string[] = [];
	let inserted = false;
	for (const entry of projects) {
		const entryKeys = projectMatchKeys(entry);
		const matches = [...entryKeys].some((key) => targetKeys.has(key));
		if (matches) {
			if (!inserted) {
				next.push(canonicalPath);
				inserted = true;
			}
			continue;
		}
		next.push(entry);
	}
	if (!inserted) next.push(canonicalPath);
	return next;
}

export function removeProjectPath(
	projects: readonly string[],
	target: unknown,
): { readonly projects: string[]; readonly removedKeys: ReadonlySet<string> } {
	if (typeof target !== "string" || target.length === 0 || target.includes("\0") || !isAbsolute(target)) {
		throw new Error("Invalid project path.");
	}
	const targetKeys = projectMatchKeys(target);
	const removedKeys = new Set<string>(targetKeys);
	const remaining: string[] = [];
	for (const entry of projects) {
		const entryKeys = projectMatchKeys(entry);
		const matches = [...entryKeys].some((key) => targetKeys.has(key));
		if (matches) {
			for (const key of entryKeys) removedKeys.add(key);
			continue;
		}
		remaining.push(entry);
	}
	return { projects: remaining, removedKeys };
}

export function openTabId(tabs: readonly SessionId[], id: SessionId): SessionId[] {
	return tabs.includes(id) ? [...tabs] : [...tabs, id];
}

export function closeTabId(
	tabs: readonly SessionId[],
	selected: SessionId | null,
	id: SessionId,
): { readonly tabs: SessionId[]; readonly selected: SessionId | null } {
	const index = tabs.indexOf(id);
	const nextTabs = index === -1 ? [...tabs] : [...tabs.slice(0, index), ...tabs.slice(index + 1)];
	if (selected !== id) {
		return { tabs: nextTabs, selected };
	}
	const fallback = index !== -1 ? (nextTabs[index] ?? nextTabs[index - 1] ?? null) : (nextTabs[0] ?? null);
	return { tabs: nextTabs, selected: fallback };
}

export function reorderTabIds(currentTabs: readonly SessionId[], value: unknown): SessionId[] {
	if (!Array.isArray(value)) throw new Error("Invalid tab order.");
	const currentSet = new Set<SessionId>(currentTabs);
	const seen = new Set<SessionId>();
	const next: SessionId[] = [];
	for (const item of value) {
		const id = desktopSessionId(item);
		if (!currentSet.has(id) || seen.has(id)) continue;
		seen.add(id);
		next.push(id);
	}
	for (const id of currentTabs) {
		if (!seen.has(id)) {
			seen.add(id);
			next.push(id);
		}
	}
	return next;
}

function isReadableSession(sessionsRoot: string, id: SessionId): boolean {
	try {
		const directory = sessionPath(sessionsRoot, id);
		return sessionInfo(directory) !== null;
	} catch {
		return false;
	}
}

function parsePersistedState(value: unknown): FollowUp["state"] | undefined {
	if (value === "draft" || value === "next" || value === "queued" || value === "unconfirmed" || value === "started") {
		return value;
	}
	return undefined;
}

function parseRawDraftRecords(raw: unknown): PersistedFollowUpRecord[] {
	if (!Array.isArray(raw)) return [];
	const records: PersistedFollowUpRecord[] = [];
	for (const item of raw) {
		if (!isJsonObject(item) || typeof item["id"] !== "string" || typeof item["text"] !== "string") continue;
		try {
			const sessionId = desktopSessionId(item["sessionId"]);
			const content = item["content"] ? parseContent(item["content"]) : undefined;
			const state = parsePersistedState(item["state"]);
			const reason = isFollowUpReason(item["reason"]) ? item["reason"] : undefined;
			const origin = isFollowUpOrigin(item["origin"]) ? item["origin"] : undefined;
			const ownerPid = typeof item["ownerPid"] === "number" && Number.isSafeInteger(item["ownerPid"]) && item["ownerPid"] > 0
				? item["ownerPid"]
				: undefined;
			const journalBytes = typeof item["journalBytes"] === "number" && Number.isSafeInteger(item["journalBytes"]) && item["journalBytes"] >= 0
				? item["journalBytes"]
				: undefined;
			records.push({
				sessionId,
				id: item["id"],
				text: item["text"],
				...(content ? { content } : {}),
				...(state ? { state } : {}),
				...(reason ? { reason } : {}),
				...(origin ? { origin } : {}),
				...(ownerPid !== undefined ? { ownerPid } : {}),
				...(journalBytes !== undefined ? { journalBytes } : {}),
			});
		} catch {
			// Other saved drafts can still be restored.
		}
	}
	return records;
}

function draftRecordKey(sessionId: string, id: string): string {
	return `${sessionId}:${id}`;
}

function readRecentTabs(raw: unknown, valid: ReadonlySet<SessionId>): SessionId[] {
	if (!Array.isArray(raw)) return [];
	const knownIds = new Map<string, SessionId>([...valid].map(id => [id, id]));
	const ids = new Set<SessionId>();
	for (const value of raw) {
		const id = typeof value === "string" ? knownIds.get(value) : undefined;
		if (id) ids.add(id);
	}
	return [...ids];
}

export function loadNavigationState({ stateFile, sessionsRoot }: LoadNavigationOptions): PersistedNavigationState {
	const drafts = new Map<SessionId, FollowUp[]>();
	let project: string | null = null;
	let projects: string[] = [];
	let selected: SessionId | null = null;
	const tabs: SessionId[] = [];
	const seenTabs = new Set<SessionId>();
	const windows: PersistedWindowState[] = [];
	const draftKeys: string[] = [];

	let saved: unknown;
	try {
		saved = JSON.parse(readFileSync(stateFile, "utf8"));
	} catch {
		return { project, projects, selected, tabs, recentTabs: [], windows, drafts, base: { projects: [], draftKeys: [] } };
	}
	if (!isJsonObject(saved)) {
		return { project, projects, selected, tabs, recentTabs: [], windows, drafts, base: { projects: [], draftKeys: [] } };
	}

	const rawDrafts = parseRawDraftRecords(saved["drafts"]);
	const bySession = new Map<SessionId, PersistedFollowUpRecord[]>();
	for (const record of rawDrafts) {
		draftKeys.push(draftRecordKey(record.sessionId, record.id));
		const group = bySession.get(record.sessionId) ?? [];
		group.push(record);
		bySession.set(record.sessionId, group);
	}
	for (const [sessionId, group] of bySession) {
		let sessionDir: string | null = null;
		try {
			sessionDir = sessionPath(sessionsRoot, sessionId);
		} catch {
			sessionDir = null;
		}
		const reconciled = reconcileSessionFollowUps(group, sessionDir);
		if (reconciled.length > 0) {
			drafts.set(sessionId, reconciled);
		}
	}

	if (Array.isArray(saved["projects"])) {
		for (const item of saved["projects"]) {
			const normalized = normalizeSavedProjectPath(item);
			if (normalized) {
				projects = registerProjectPath(projects, normalized);
			}
		}
	}

	if (typeof saved["project"] === "string") {
		const existing = canonicalExistingDirectory(saved["project"]);
		if (existing) {
			project = existing;
			projects = registerProjectPath(projects, existing);
		} else {
			const preserved = normalizeSavedProjectPath(saved["project"]);
			if (preserved) {
				projects = registerProjectPath(projects, preserved);
			}
		}
	}

	if (Array.isArray(saved["tabs"])) {
		for (const item of saved["tabs"]) {
			try {
				const id = desktopSessionId(item);
				if (!seenTabs.has(id) && isReadableSession(sessionsRoot, id)) {
					seenTabs.add(id);
					tabs.push(id);
				}
			} catch {
				// Ignore invalid or deleted tabs while preserving valid ones.
			}
		}
	}

	const rawSelected = saved["selected"];
	const hadSelected = rawSelected !== undefined && rawSelected !== null;
	if (hadSelected) {
		try {
			const id = desktopSessionId(rawSelected);
			if (isReadableSession(sessionsRoot, id)) {
				selected = id;
			}
		} catch {
			selected = null;
		}
	}

	if (selected !== null && !seenTabs.has(selected)) {
		seenTabs.add(selected);
		tabs.push(selected);
	} else if (selected === null && hadSelected && tabs.length > 0) {
		selected = tabs[0] ?? null;
	}

	if (Array.isArray(saved["windows"])) {
		for (const entry of saved["windows"]) {
			if (!isJsonObject(entry) || typeof entry["id"] !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(entry["id"])) {
				continue;
			}
			const winProject = typeof entry["project"] === "string" ? canonicalExistingDirectory(entry["project"]) : null;
			const winTabs: SessionId[] = [];
			const seenWinTabs = new Set<SessionId>();
			if (Array.isArray(entry["tabs"])) {
				for (const item of entry["tabs"]) {
					try {
						const id = desktopSessionId(item);
						if (!seenWinTabs.has(id) && isReadableSession(sessionsRoot, id)) {
							seenWinTabs.add(id);
							winTabs.push(id);
						}
					} catch {
						// Ignore invalid tab entries.
					}
				}
			}
			let winSelected: SessionId | null = null;
			if (entry["selected"] !== undefined && entry["selected"] !== null) {
				try {
					const id = desktopSessionId(entry["selected"]);
					if (isReadableSession(sessionsRoot, id)) winSelected = id;
				} catch {
					winSelected = null;
				}
			}
			windows.push({ id: entry["id"], project: winProject, selected: winSelected, tabs: winTabs, recentTabs: readRecentTabs(entry["recentTabs"], seenWinTabs) });
		}
	}

	return {
		project,
		projects,
		selected,
		tabs,
		recentTabs: readRecentTabs(saved["recentTabs"], seenTabs),
		windows,
		drafts,
		base: { projects: [...projects], draftKeys },
	};
}

function mergeProjectsWithDisk(
	diskProjects: readonly string[],
	localProjects: readonly string[],
	baseProjects: readonly string[],
): string[] {
	const localKeys = new Set<string>();
	for (const p of localProjects) {
		for (const k of projectMatchKeys(p)) localKeys.add(k);
	}
	const removedFromBase = new Set<string>();
	for (const p of baseProjects) {
		const keys = projectMatchKeys(p);
		const stillLocal = [...keys].some((k) => localKeys.has(k));
		if (!stillLocal) {
			for (const k of keys) removedFromBase.add(k);
		}
	}
	let merged: string[] = [];
	for (const entry of diskProjects) {
		const normalized = normalizeSavedProjectPath(entry);
		if (!normalized) continue;
		const keys = projectMatchKeys(normalized);
		if ([...keys].some((k) => removedFromBase.has(k))) continue;
		merged = registerProjectPath(merged, normalized);
	}
	for (const entry of localProjects) {
		merged = registerProjectPath(merged, entry);
	}
	return merged;
}

function mergeDraftsWithDisk(
	diskDrafts: readonly PersistedFollowUpRecord[],
	localDrafts: readonly PersistedFollowUpRecord[],
	baseDraftKeys: readonly string[],
): PersistedFollowUpRecord[] {
	const localMap = new Map<string, PersistedFollowUpRecord>();
	for (const item of localDrafts) {
		localMap.set(draftRecordKey(item.sessionId, item.id), item);
	}
	const baseSet = new Set(baseDraftKeys);
	const merged: PersistedFollowUpRecord[] = [];
	const emitted = new Set<string>();

	for (const item of diskDrafts) {
		const key = draftRecordKey(item.sessionId, item.id);
		const local = localMap.get(key);
		if (local) {
			merged.push(local);
			emitted.add(key);
			continue;
		}
		if (baseSet.has(key)) {
			// Explicitly removed locally since last base snapshot.
			continue;
		}
		// Added concurrently by another instance — preserve!
		merged.push(item);
		emitted.add(key);
	}
	for (const item of localDrafts) {
		const key = draftRecordKey(item.sessionId, item.id);
		if (!emitted.has(key)) {
			merged.push(item);
			emitted.add(key);
		}
	}
	return merged;
}

export function saveNavigationState(options: SaveNavigationOptions): NavigationMergeBase {
	mkdirSync(dirname(options.stateFile), { recursive: true });
	const localDrafts: PersistedFollowUpRecord[] = [
		...[...options.drafts].flatMap(([sessionId, items]) =>
			items.map(({ id, text, content, state, reason, origin }): PersistedFollowUpRecord => ({
				sessionId,
				id,
				text,
				...(content ? { content } : {}),
				...(state !== "draft" ? { state } : {}),
				...(reason ? { reason } : {}),
				...(origin ? { origin } : {}),
			})),
		),
		...(options.extraDrafts ?? []).map(({ sessionId, item: { id, text, content, state, reason, origin }, ownerPid, journalBytes }): PersistedFollowUpRecord => ({
			sessionId,
			id,
			text,
			...(content ? { content } : {}),
			state,
			...(reason ? { reason } : {}),
			...(origin ? { origin } : {}),
			ownerPid: ownerPid ?? process.pid,
			...(journalBytes !== undefined ? { journalBytes } : {}),
		})),
	];

	return withSyncFileLock(`${options.stateFile}.lock`, () => {
		let finalProjects = [...options.projects];
		let finalDrafts = localDrafts;
		if (options.base) {
			try {
				const rawDisk: unknown = JSON.parse(readFileSync(options.stateFile, "utf8"));
				if (isJsonObject(rawDisk)) {
					const diskProjects = Array.isArray(rawDisk["projects"])
						? rawDisk["projects"].filter((item): item is string => typeof item === "string")
						: [];
					const diskDrafts = parseRawDraftRecords(rawDisk["drafts"]);
					finalProjects = mergeProjectsWithDisk(diskProjects, options.projects, options.base.projects);
					finalDrafts = mergeDraftsWithDisk(diskDrafts, localDrafts, options.base.draftKeys);
				}
			} catch {
				// Missing or unreadable file: write local snapshot cleanly.
			}
		}

		atomicWrite(
			options.stateFile,
			JSON.stringify({
				version: NAVIGATION_STATE_VERSION,
				ownerPid: process.pid,
				project: options.project,
				projects: finalProjects,
				selected: options.selected,
				tabs: options.tabs,
				recentTabs: options.recentTabs ?? [],
				...(options.windows ? { windows: options.windows } : {}),
				drafts: finalDrafts,
			}),
		);
		return {
			projects: finalProjects,
			draftKeys: finalDrafts.map((item) => draftRecordKey(item.sessionId, item.id)),
		};
	});
}
