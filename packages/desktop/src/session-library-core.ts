import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	convertTranscript,
	imageMime,
	isJsonObject,
	isProviderName,
	normalizePersistedCost,
	type JsonObject,
	type MutableJsonObject,
	type ProviderName,
	type SessionId,
} from "@freehandts/core";
import { normalizeTranscriptItems, sessionInfo, sessionsRootDir, trashSession } from "@freehandts/host";
import { readMessageRecords } from "@freehandts/sdk";
import { atomicWrite } from "./composer-store.js";
import { liveOwner } from "./history.js";
import { desktopSessionId } from "./paths.js";
import { canonicalExistingDirectory, isScratchWorkspaceDir, resolveSessionRoot } from "./project-workbench-main.js";
import { ProjectFolderScope } from "./workspace-project-group.js";
import {
	EMPTY_TRASH_CONFIRM,
	type SessionExportFormat,
	type SessionLibraryFlag,
	type SessionLibraryItem,
	type SessionLibraryProject,
	type SessionLibrarySnapshot,
	type SessionLibraryTrashItem,
	type SessionSearchHit,
	type SessionSearchResponse,
} from "./session-library-protocol.js";

const MAX_TITLE_LENGTH = 200;
const MAX_JOURNAL_SEARCH_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EXPORT_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_EXPORT_MD_OUTPUT_LINES = 60;
const MAX_EXPORT_HTML_OUTPUT_LINES = 400;
const MAX_SEARCH_HITS = 40;
const MAX_SEARCH_PROJECTS = 12;

export interface SessionLibraryContext {
	readonly homeDir: string;
	readonly activeSessionId: string | null;
	readonly openTabIds: readonly string[];
	readonly registeredProjects: readonly string[];
	readonly runningSessionIds: ReadonlySet<string>;
}

export interface SessionOwnerState {
	readonly localRunning: boolean;
	readonly hasRunningTerminal?: boolean;
}

export type SessionMutationKind = "rename" | "pin" | "unpin" | "archive" | "unarchive" | "trash";

interface RawSessionRecord {
	readonly id: SessionId;
	readonly dir: string;
	readonly title: string;
	readonly cwd: string;
	readonly project: string | null;
	readonly noProject: boolean;
	readonly missingCwd: boolean;
	readonly legacy: boolean;
	readonly pinned: boolean;
	readonly archived: boolean;
	readonly updated: number;
	readonly turns: number;
	readonly created: string;
	readonly meta: JsonObject;
	readonly externalOwnerPid: number | null;
}

interface ExportTimelineEntry {
	readonly kind: "user" | "shared" | "assistant" | "bash" | "edit" | "compaction" | "compaction_failed" | "interrupt" | "refusal";
	readonly text?: string;
	readonly rawText?: string;
	readonly ts?: number | null;
	readonly queued?: boolean;
	readonly images?: number;
	readonly imageStart?: number;
	readonly command?: string;
	readonly description?: string;
	readonly exitCode?: number | null;
	readonly killed?: boolean;
	readonly durationS?: number | null;
	readonly output?: string;
	readonly error?: string;
	readonly you?: boolean;
	readonly itemsBefore?: number;
	readonly itemsAfter?: number;
	readonly tokensBefore?: number;
	readonly tokensAfterEst?: number;
	readonly fallback?: boolean;
}

export interface RenderedSessionExport {
	readonly sessionId: SessionId;
	readonly format: SessionExportFormat;
	readonly defaultFilename: string;
	readonly content: string;
	readonly bytes: number;
}

function canonicalOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function readBoundedFile(filePath: string, maxBytes: number): Buffer | null {
	try {
		const lst = lstatSync(filePath);
		if (!lst.isFile() || lst.isSymbolicLink()) return null;
		const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const st = fstatSync(fd);
			if (!st.isFile()) return null;
			const length = Math.min(st.size, maxBytes);
			const buf = Buffer.alloc(length);
			let offset = 0;
			while (offset < length) {
				const read = readSync(fd, buf, offset, length - offset, offset);
				if (read <= 0) break;
				offset += read;
			}
			return offset === length ? buf : buf.subarray(0, offset);
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function readBoundedText(filePath: string, maxBytes: number): string | null {
	const buf = readBoundedFile(filePath, maxBytes);
	return buf ? buf.toString("utf8") : null;
}

function readSafeJsonObject(filePath: string, maxBytes = 2 * 1024 * 1024): MutableJsonObject | null {
	const raw = readBoundedText(filePath, maxBytes);
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? { ...parsed } : null;
	} catch {
		return null;
	}
}

function safeDirectChildSessionDir(rootDir: string, id: SessionId): string {
	if (!existsSync(rootDir)) {
		throw new Error("This session is unavailable.");
	}
	const realRoot = realpathSync(rootDir);
	const candidate = join(realRoot, id);
	let dirStat: ReturnType<typeof lstatSync>;
	try {
		dirStat = lstatSync(candidate);
	} catch {
		throw new Error("This session could not be found.");
	}
	if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
		throw new Error("This session contains an unsafe directory path.");
	}
	const realCandidate = realpathSync(candidate);
	if (dirname(realCandidate) !== realRoot) {
		throw new Error("This session is outside the FreeHandTS data directory.");
	}
	const sessionFile = join(realCandidate, "session.json");
	let fileStat: ReturnType<typeof lstatSync>;
	try {
		fileStat = lstatSync(sessionFile);
	} catch {
		throw new Error("This directory does not contain a valid session.");
	}
	if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
		throw new Error("This session metadata file is invalid.");
	}
	return realCandidate;
}

export function trashRootDir(homeDir: string): string {
	return join(homeDir, "trash");
}

export function workspacesRootDir(homeDir: string): string {
	return join(homeDir, "workspaces");
}

export function normalizeSessionTitle(raw: unknown): string {
	if (typeof raw !== "string") {
		throw new Error("Enter a title for this session.");
	}
	const collapsed = raw.trim().replace(/\s+/g, " ").slice(0, MAX_TITLE_LENGTH).trim();
	if (!collapsed) {
		throw new Error("Enter a title for this session.");
	}
	return collapsed;
}

export function readSessionFlags(sessionDir: string): { readonly pinned: boolean; readonly archived: boolean } {
	const data = readSafeJsonObject(join(sessionDir, "session.json"));
	if (!data) return { pinned: false, archived: false };
	const archived = data["archived"] === true;
	const pinned = !archived && data["pinned"] === true;
	return { pinned, archived };
}

export function disambiguateProjectNames(paths: readonly string[]): ReadonlyMap<string, string> {
	const unique = [...new Set(paths.filter(Boolean))];
	const segments = new Map<string, string[]>();
	for (const full of unique) {
		const parts = full.split(/[\\/]+/).filter(Boolean);
		segments.set(full, parts.length > 0 ? parts : [full]);
	}

	const depth = new Map<string, number>();
	for (const full of unique) depth.set(full, 1);

	for (let round = 0; round < 8; round++) {
		const counts = new Map<string, string[]>();
		for (const full of unique) {
			const parts = segments.get(full) ?? [full];
			const d = Math.min(depth.get(full) ?? 1, parts.length);
			const label = parts.slice(-d).join("/");
			const list = counts.get(label) ?? [];
			list.push(full);
			counts.set(label, list);
		}
		let changed = false;
		for (const group of counts.values()) {
			if (group.length <= 1) continue;
			for (const full of group) {
				const parts = segments.get(full) ?? [full];
				const current = depth.get(full) ?? 1;
				if (current < parts.length) {
					depth.set(full, current + 1);
					changed = true;
				}
			}
		}
		if (!changed) break;
	}

	const names = new Map<string, string>();
	for (const full of unique) {
		const parts = segments.get(full) ?? [full];
		const d = Math.min(depth.get(full) ?? 1, parts.length);
		names.set(full, parts.slice(-d).join("/") || basename(full) || full);
	}
	return names;
}

function classifySessionDirectory(dir: string, id: SessionId, homeDir: string, scope: ProjectFolderScope, includeOwner: boolean): RawSessionRecord | null {
	const data = readSafeJsonObject(join(dir, "session.json"));
	if (!data) return null;
	const summary = sessionInfo(dir);
	if (!summary) return null;

	const root = resolveSessionRoot(dir, homeDir);
	const rawCwd = typeof data["cwd"] === "string" ? data["cwd"] : summary.cwd;
	const resolvedCwd = root?.cwd ?? (rawCwd && isAbsolute(rawCwd) ? resolve(rawCwd) : dir);
	const missingCwd = !root;
	const hasProjectField = Object.hasOwn(data, "project");
	const legacy = !hasProjectField || !Object.hasOwn(data, "surface");
	const noProject = data["project"] === null || isScratchWorkspaceDir(resolvedCwd, homeDir);
	// The Library also indexes unregistered and missing folders. Keep their working
	// paths for discovery, even when an old session names a different parent repo.
	const project = noProject ? null : scope.ownerOf(root) ?? resolvedCwd;

	const archived = data["archived"] === true;
	const pinned = !archived && data["pinned"] === true;
	const owner = includeOwner ? liveOwner(dir) : null;
	const externalOwnerPid = owner !== null && owner !== process.pid ? owner : null;

	return {
		id,
		dir,
		title: summary.title || "New session",
		cwd: resolvedCwd,
		project,
		noProject,
		missingCwd,
		legacy,
		pinned,
		archived,
		updated: summary.asked || summary.updated,
		turns: summary.turns,
		created: summary.created,
		meta: summary.meta,
		externalOwnerPid,
	};
}

function scanDirectoryRecords(rootDir: string, homeDir: string, scope: ProjectFolderScope, includeOwner: boolean): RawSessionRecord[] {
	if (!existsSync(rootDir)) return [];
	let realRoot: string;
	try {
		const st = lstatSync(rootDir);
		if (!st.isDirectory() || st.isSymbolicLink()) return [];
		realRoot = realpathSync(rootDir);
	} catch {
		return [];
	}

	let names: string[];
	try {
		names = readdirSync(realRoot);
	} catch {
		return [];
	}

	const records: RawSessionRecord[] = [];
	for (const name of names) {
		try {
			const id = desktopSessionId(name);
			const dir = safeDirectChildSessionDir(realRoot, id);
			const record = classifySessionDirectory(dir, id, homeDir, scope, includeOwner);
			if (record) records.push(record);
		} catch {
			continue;
		}
	}
	return records.sort((a, b) => b.updated - a.updated);
}

function canonicalProjectKey(path: string): string {
	return canonicalExistingDirectory(path) ?? resolve(path);
}

function toLibraryItem(
	record: RawSessionRecord,
	projectNames: ReadonlyMap<string, string>,
	openSet: ReadonlySet<string>,
	runningSet: ReadonlySet<string>,
): SessionLibraryItem {
	const projectName = record.project ? (projectNames.get(record.project) ?? (basename(record.project) || record.project)) : "No project";
	return {
		id: record.id,
		title: record.title,
		project: record.project,
		projectName,
		cwd: record.cwd,
		updated: record.updated,
		turns: record.turns,
		pinned: record.pinned,
		archived: record.archived,
		open: openSet.has(record.id),
		running: runningSet.has(record.id),
		externalOwnerPid: record.externalOwnerPid,
		missingCwd: record.missingCwd,
		legacy: record.legacy,
		noProject: record.noProject,
	};
}

export function buildSessionLibrarySnapshot(context: SessionLibraryContext): SessionLibrarySnapshot {
	const homeDir = resolve(context.homeDir);
	const sessionsRoot = sessionsRootDir(homeDir);
	const trashRoot = trashRootDir(homeDir);
	const workspaceRoot = workspacesRootDir(homeDir);

	const scope = new ProjectFolderScope(context.registeredProjects.map(canonicalProjectKey), homeDir);
	const liveRecords = scanDirectoryRecords(sessionsRoot, homeDir, scope, true);
	const trashRecords = scanDirectoryRecords(trashRoot, homeDir, scope, false);

	const projectSet = new Set<string>();
	for (const registered of context.registeredProjects) {
		projectSet.add(canonicalProjectKey(registered));
	}
	for (const record of liveRecords) {
		if (record.project) projectSet.add(canonicalProjectKey(record.project));
	}
	for (const record of trashRecords) {
		if (record.project) projectSet.add(canonicalProjectKey(record.project));
	}

	const allProjectPaths = [...projectSet];
	const projectNames = disambiguateProjectNames(allProjectPaths);
	const openSet = new Set<string>(context.openTabIds);
	const byId = new Map<string, SessionLibraryItem>();

	const projectSessionsMap = new Map<string, SessionLibraryItem[]>();
	const archivedCountByProject = new Map<string, number>();
	for (const p of allProjectPaths) {
		projectSessionsMap.set(p, []);
		archivedCountByProject.set(p, 0);
	}

	const pinned: SessionLibraryItem[] = [];
	const noProject: SessionLibraryItem[] = [];
	const archived: SessionLibraryItem[] = [];
	let noProjectArchivedCount = 0;

	for (const raw of liveRecords) {
		const normalizedProject = raw.project ? canonicalProjectKey(raw.project) : null;
		const normalizedRaw = normalizedProject === raw.project ? raw : { ...raw, project: normalizedProject };
		const item = toLibraryItem(normalizedRaw, projectNames, openSet, context.runningSessionIds);
		byId.set(item.id, item);

		if (item.archived) {
			archived.push(item);
			if (item.noProject || item.project === null) {
				noProjectArchivedCount++;
			} else {
				archivedCountByProject.set(item.project, (archivedCountByProject.get(item.project) ?? 0) + 1);
			}
			continue;
		}

		if (item.pinned) {
			pinned.push(item);
		}
		if (item.noProject || item.project === null) {
			noProject.push(item);
		} else {
			const bucket = projectSessionsMap.get(item.project) ?? [];
			bucket.push(item);
			projectSessionsMap.set(item.project, bucket);
		}
	}

	const sortPinnedFirst = (items: SessionLibraryItem[]): SessionLibraryItem[] =>
		items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated);

	sortPinnedFirst(noProject);
	const projectSessions: Record<string, readonly SessionLibraryItem[]> = {};
	const projects: SessionLibraryProject[] = [];

	// Keep registered projects + projects that have live or archived sessions; order projects with recent sessions first.
	const registeredKeys = new Set(context.registeredProjects.map(canonicalProjectKey));
	const visibleProjects = allProjectPaths.filter((p) => {
		const count = (projectSessionsMap.get(p) ?? []).length;
		const archCount = archivedCountByProject.get(p) ?? 0;
		return registeredKeys.has(p) || count > 0 || archCount > 0;
	});

	for (const p of visibleProjects) {
		const list = sortPinnedFirst(projectSessionsMap.get(p) ?? []);
		projectSessions[p] = list;
		projects.push({
			path: p,
			name: projectNames.get(p) ?? (basename(p) || p),
			missing: canonicalExistingDirectory(p) === null,
			count: list.length,
			archivedCount: archivedCountByProject.get(p) ?? 0,
		});
	}

	projects.sort((a, b) => {
		const aTop = projectSessions[a.path]?.[0]?.updated ?? 0;
		const bTop = projectSessions[b.path]?.[0]?.updated ?? 0;
		if (aTop !== bTop) return bTop - aTop;
		return a.name.localeCompare(b.name);
	});

	const open: SessionLibraryItem[] = [];
	for (const id of context.openTabIds) {
		const item = byId.get(id);
		if (item) open.push(item);
	}

	const trash: SessionLibraryTrashItem[] = trashRecords.map((raw) => {
		const proj = raw.project ? canonicalProjectKey(raw.project) : null;
		return {
			id: raw.id,
			title: raw.title,
			project: proj,
			projectName: proj ? (projectNames.get(proj) ?? (basename(proj) || proj)) : "No project",
			cwd: raw.cwd,
			updated: raw.updated,
			noProject: raw.noProject,
		};
	});

	return {
		activeSessionId: context.activeSessionId,
		open,
		pinned,
		noProject,
		noProjectArchivedCount,
		projects,
		projectSessions,
		archived,
		trash,
		workspaceRoot,
		sessionsRoot,
		trashRoot,
	};
}

function stripLeadingContext(raw: string): string {
	if (raw.startsWith("<context>")) {
		const closeIndex = raw.indexOf("</context>");
		if (closeIndex >= 0) {
			return raw.slice(closeIndex + "</context>".length).trim();
		}
		return "";
	}
	return raw.trim();
}

type StoredMessageRecord = ReturnType<typeof readMessageRecords>[number];

function recordMatchesUser(entry: ExportTimelineEntry, record: StoredMessageRecord): boolean {
	if (entry.images !== undefined && (record.pictures?.length ?? 0) > entry.images) return false;
	const raw = entry.rawText;
	if (raw !== undefined) {
		if (raw.slice(0, 4000) === record.text) return true;
		if (raw.startsWith("<context>")) {
			const close = raw.indexOf("</context>");
			if (close >= 0) {
				const body = raw.slice(close + "</context>".length);
				if (body.slice(0, 4000) === record.text) return true;
				if (body.startsWith("\n\n") && body.slice(2, 4002) === record.text) return true;
				if (body.trimStart().slice(0, 4000) === record.text) return true;
			}
		}
	}
	const entryText = entry.text ?? "";
	const recText = record.text.trim();
	return entryText === recText || (recText.length > 0 && record.text.length === 4000 && entryText.startsWith(recText));
}

function recordTimeDelta(entry: ExportTimelineEntry, record: StoredMessageRecord): number {
	return entry.ts !== null && entry.ts !== undefined && Number.isFinite(record.time)
		? Math.abs(entry.ts - record.time)
		: 0;
}

function matchRecordsBanded(
	shortLen: number,
	longLen: number,
	matches: (shortIdx: number, longIdx: number) => boolean,
	delta: (shortIdx: number, longIdx: number) => number,
	preferLater: boolean,
): Int32Array | null {
	const k = longLen - shortLen;
	if (shortLen * (k + 1) > 2_000_000) return null;
	const cols = k + 1;
	const dp = new Float64Array((shortLen + 1) * cols);
	dp.fill(Number.POSITIVE_INFINITY);
	for (let s = 0; s <= k; s++) dp[s] = 0;
	const take = new Uint8Array((shortLen + 1) * cols);
	for (let a = 1; a <= shortLen; a++) {
		for (let s = 0; s <= k; s++) {
			const b = a - 1 + s;
			const idx = a * cols + s;
			let best = Number.POSITIVE_INFINITY;
			let choice = 0;
			if (s > 0 && dp[idx - 1]! < best) {
				best = dp[idx - 1]!;
				choice = 1;
			}
			if (matches(a - 1, b)) {
				const prev = dp[(a - 1) * cols + s]!;
				if (prev < Number.POSITIVE_INFINITY) {
					const cand = prev + delta(a - 1, b);
					if (preferLater ? cand <= best : cand < best) {
						best = cand;
						choice = 2;
					}
				}
			}
			dp[idx] = best;
			take[idx] = choice;
		}
	}
	if (dp[shortLen * cols + k]! === Number.POSITIVE_INFINITY) return null;
	const map = new Int32Array(shortLen);
	let a = shortLen;
	let s = k;
	while (a > 0) {
		if (take[a * cols + s] === 2) {
			map[a - 1] = a - 1 + s;
			a--;
		} else {
			s--;
		}
	}
	return map;
}

function matchMessageRecords(
	users: readonly ExportTimelineEntry[],
	records: readonly StoredMessageRecord[],
): Array<StoredMessageRecord | null> {
	const n = users.length;
	const m = records.length;
	const matched: Array<StoredMessageRecord | null> = new Array(n).fill(null);
	if (n === 0 || m === 0) return matched;
	if (m <= n) {
		const map = matchRecordsBanded(
			m,
			n,
			(j, i) => recordMatchesUser(users[i]!, records[j]!),
			(j, i) => recordTimeDelta(users[i]!, records[j]!),
			true,
		);
		if (map) {
			for (let j = 0; j < m; j++) matched[map[j]!] = records[j]!;
			return matched;
		}
	} else {
		const map = matchRecordsBanded(
			n,
			m,
			(i, j) => recordMatchesUser(users[i]!, records[j]!),
			(i, j) => recordTimeDelta(users[i]!, records[j]!),
			false,
		);
		if (map) {
			for (let i = 0; i < n; i++) matched[i] = records[map[i]!]!;
			return matched;
		}
	}
	if (n * m > 2_000_000) {
		let u = 0;
		for (let j = 0; j < m && u < n; j++) {
			const rec = records[j]!;
			const limit = m <= n ? Math.max(u, n - (m - j)) : n - 1;
			let bestIdx = -1;
			let bestDelta = Number.POSITIVE_INFINITY;
			for (let i = u; i <= limit; i++) {
				if (!recordMatchesUser(users[i]!, rec)) continue;
				const d = recordTimeDelta(users[i]!, rec);
				if (d < bestDelta) {
					bestDelta = d;
					bestIdx = i;
					if (d === 0) break;
				}
			}
			if (bestIdx >= 0) {
				matched[bestIdx] = rec;
				u = bestIdx + 1;
			}
		}
		return matched;
	}
	const cols = m + 1;
	const count = new Int32Array((n + 1) * cols);
	const cost = new Float64Array((n + 1) * cols);
	const take = new Uint8Array((n + 1) * cols);
	for (let i = 1; i <= n; i++) {
		const entry = users[i - 1]!;
		for (let j = 1; j <= m; j++) {
			const rec = records[j - 1]!;
			const idx = i * cols + j;
			const up = (i - 1) * cols + j;
			const left = i * cols + (j - 1);
			let bestCount = count[up]!;
			let bestCost = cost[up]!;
			let choice = 1;
			if (count[left]! > bestCount || (count[left]! === bestCount && cost[left]! < bestCost)) {
				bestCount = count[left]!;
				bestCost = cost[left]!;
				choice = 2;
			}
			if (recordMatchesUser(entry, rec)) {
				const diag = (i - 1) * cols + (j - 1);
				const candCount = count[diag]! + 1;
				const candCost = cost[diag]! + recordTimeDelta(entry, rec);
				if (candCount > bestCount || (candCount === bestCount && candCost <= bestCost)) {
					bestCount = candCount;
					bestCost = candCost;
					choice = 3;
				}
			}
			count[idx] = bestCount;
			cost[idx] = bestCost;
			take[idx] = choice;
		}
	}
	let i = n;
	let j = m;
	while (i > 0 && j > 0) {
		const choice = take[i * cols + j]!;
		if (choice === 3) {
			matched[i - 1] = records[j - 1]!;
			i--;
			j--;
		} else if (choice === 1) {
			i--;
		} else {
			j--;
		}
	}
	return matched;
}

function safeReadBashOutput(sessionDir: string, source: unknown, command: string): string {
	if (typeof source !== "string" || !source) return "";
	const outputsDir = canonicalOrResolved(join(sessionDir, "log", "outputs"));
	const resolvedSource = resolve(source);
	if (dirname(resolvedSource) !== outputsDir || !/[/\\]t\d+_c\d+\.txt$/.test(resolvedSource)) {
		return "";
	}
	const text = readBoundedText(resolvedSource, MAX_EXPORT_OUTPUT_BYTES);
	if (text === null) return "";
	const prefix = `$ ${command}\n`;
	if (command && text.startsWith(prefix)) {
		return text.slice(prefix.length);
	}
	const nl = text.indexOf("\n");
	return nl >= 0 ? text.slice(nl + 1) : text;
}

function parseJsonLine(raw: string): JsonObject | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function extractTranscriptMessages(sessionDir: string): Array<{ readonly role: "user" | "assistant"; readonly text: string; readonly rawText?: string }> {
	const raw = readBoundedText(join(sessionDir, "transcript.json"), MAX_TRANSCRIPT_BYTES);
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	const items = normalizeTranscriptItems(parsed);
	if (!items) return [];
	const cfg = readSafeJsonObject(join(sessionDir, "config.json"));
	const provider: ProviderName = cfg && isProviderName(cfg["provider"]) ? cfg["provider"] : "openai-responses";
	let normalized: readonly JsonObject[];
	try {
		normalized = convertTranscript(items, provider, "openai-responses");
	} catch {
		normalized = items;
	}

	const messages: Array<{ readonly role: "user" | "assistant"; readonly text: string; readonly rawText?: string }> = [];
	for (const item of normalized) {
		const role = item["role"];
		if (role !== "user" && role !== "assistant") continue;
		const content = item["content"];
		let text = "";
		if (typeof content === "string") {
			text = content;
		} else if (Array.isArray(content)) {
			text = content
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.join("");
		} else if (Array.isArray(item["parts"])) {
			text = item["parts"]
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.join("");
		}
		if (role === "user" && text.trimStart().startsWith("[harness]")) continue;
		const cleaned = role === "user" ? stripLeadingContext(text) : text.trim();
		if (cleaned) messages.push(role === "user" ? { role, text: cleaned, rawText: text } : { role, text: cleaned });
	}
	return messages;
}

function buildRewindAwareTimeline(sessionDir: string): ExportTimelineEntry[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const raw = readBoundedText(journalPath, MAX_JOURNAL_SEARCH_BYTES);
	const out: ExportTimelineEntry[] = [];
	const userStartIndices: number[] = [];
	let imageCursor = 0;
	let pendingBash: {
		command: string;
		description: string;
	} | null = null;
	let sawRewind = false;

	const flushPending = (interrupted: boolean) => {
		if (!pendingBash) return;
		out.push({
			kind: "bash",
			command: pendingBash.command,
			description: pendingBash.description,
			exitCode: null,
			killed: interrupted,
			durationS: null,
			output: "",
		});
		pendingBash = null;
	};

	if (raw !== null) {
		for (const line of raw.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const ev = parseJsonLine(line);
			if (!ev) continue;
			const kind = ev["kind"];
			if ((kind === "user" || kind === "interrupt" || kind === "assistant" || kind === "rewind") && pendingBash) {
				flushPending(kind === "interrupt");
			}
			if (kind === "rewind") {
				sawRewind = true;
				const users = typeof ev["users"] === "number" && Number.isInteger(ev["users"]) && ev["users"] >= 0 ? ev["users"] : 0;
				const cut = users < userStartIndices.length ? (userStartIndices[users] ?? out.length) : out.length;
				out.length = cut;
				userStartIndices.length = Math.min(users, userStartIndices.length);
				pendingBash = null;
			} else if (kind === "user") {
				const rawText = typeof ev["text"] === "string" ? ev["text"] : "";
				if (ev["context_only"]) {
					out.push({ kind: "shared", text: rawText });
				} else {
					const queued = Boolean(ev["queued"]);
					if (!queued) userStartIndices.push(out.length);
					const images =
						!queued && typeof ev["images"] === "number" && Number.isInteger(ev["images"]) && ev["images"] > 0
							? ev["images"]
							: 0;
					const imageStart = imageCursor;
					imageCursor += images;
					out.push({
						kind: "user",
						text: stripLeadingContext(rawText),
						rawText,
						ts: typeof ev["ts"] === "number" ? ev["ts"] : null,
						queued,
						images,
						imageStart,
					});
				}
			} else if (kind === "assistant" && typeof ev["text"] === "string" && ev["text"]) {
				out.push({ kind: "assistant", text: ev["text"] });
			} else if (kind === "tool_call") {
				flushPending(false);
				if (ev["tool"] === "bash") {
					const args = parseJsonLine(typeof ev["args"] === "string" ? ev["args"] : "{}") ?? {};
					pendingBash = {
						command: typeof args["command"] === "string" ? args["command"] : "",
						description: typeof args["description"] === "string" ? args["description"] : "",
					};
				}
			} else if ((kind === "tool_result" || kind === "tool_error") && ev["tool"] === "bash" && pendingBash) {
				const output = kind === "tool_error"
					? (typeof ev["error"] === "string" ? ev["error"] : "")
					: safeReadBashOutput(sessionDir, ev["output"], pendingBash.command);
				out.push({
					kind: "bash",
					command: pendingBash.command,
					description: pendingBash.description,
					exitCode: typeof ev["exit_code"] === "number" ? ev["exit_code"] : (kind === "tool_error" ? 1 : 0),
					killed: Boolean(ev["killed"]),
					durationS: typeof ev["duration_s"] === "number" ? ev["duration_s"] : null,
					output,
					error: kind === "tool_error" && typeof ev["error"] === "string" ? ev["error"] : undefined,
				});
				pendingBash = null;
			} else if (kind === "transcript_edit") {
				out.push({
					kind: "edit",
					you: ev["when"] === "between turns",
					itemsBefore: typeof ev["items_before"] === "number" ? ev["items_before"] : undefined,
					itemsAfter: typeof ev["items_after"] === "number" ? ev["items_after"] : undefined,
				});
			} else if (kind === "compaction" || kind === "compaction_failed") {
				out.push({
					kind,
					tokensBefore: typeof ev["tokens_before"] === "number" ? ev["tokens_before"] : undefined,
					tokensAfterEst: typeof ev["estimated_tokens_after"] === "number" ? ev["estimated_tokens_after"] : undefined,
					fallback: ev["fallback"] === true ? true : undefined,
					error: typeof ev["error"] === "string" ? ev["error"] : undefined,
				});
			} else if (kind === "interrupt") {
				out.push({ kind: "interrupt" });
			} else if (kind === "refusal") {
				out.push({ kind: "refusal" });
			}
		}
		flushPending(false);
	}

	if (out.length === 0 && !sawRewind) {
		for (const msg of extractTranscriptMessages(sessionDir)) {
			out.push(msg.rawText !== undefined ? { kind: msg.role, text: msg.text, rawText: msg.rawText } : { kind: msg.role, text: msg.text });
		}
	}

	return out;
}

function adjustSurrogateStart(line: string, index: number): number {
	if (index > 0 && index < line.length) {
		const code = line.charCodeAt(index);
		if (code >= 0xdc00 && code <= 0xdfff) return index - 1;
	}
	return index;
}

function adjustSurrogateEnd(line: string, index: number): number {
	if (index > 0 && index < line.length) {
		const prev = line.charCodeAt(index - 1);
		if (prev >= 0xd800 && prev <= 0xdbff) return index + 1;
	}
	return index;
}

function findMatchingSnippet(texts: readonly string[], needle: string, terms: readonly string[]): string | null {
	for (const text of texts) {
		for (const rawLine of text.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line) continue;
			const lower = line.toLowerCase();
			let index = lower.indexOf(needle);
			let matchedLen = needle.length;
			if (index < 0 && terms.length > 1 && terms.every((term) => lower.includes(term))) {
				const firstTerm = terms[0] ?? "";
				index = lower.indexOf(firstTerm);
				matchedLen = firstTerm.length;
			}
			if (index >= 0) {
				if (lower.length !== line.length) {
					return line.length > 240 ? `${line.slice(0, adjustSurrogateEnd(line, 240))}…` : line;
				}
				const start = adjustSurrogateStart(line, Math.max(0, index - 40));
				const end = adjustSurrogateEnd(line, Math.min(line.length, index + Math.max(80, matchedLen + 40)));
				return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
			}
		}
	}
	if (terms.length > 1) {
		const joined = texts.join("\n").toLowerCase();
		if (terms.every((term) => joined.includes(term))) {
			return findMatchingSnippet(texts, terms[0] ?? needle, [terms[0] ?? needle]);
		}
	}
	return null;
}

export function searchSessionLibrary(
	context: SessionLibraryContext,
	rawQuery: string,
	limit = MAX_SEARCH_HITS,
): SessionSearchResponse {
	const query = rawQuery.trim();
	const needle = query.toLowerCase();
	if (!needle) {
		return { query: "", hits: [], projects: [] };
	}
	const terms = needle.split(/\s+/).filter(Boolean);
	const snapshot = buildSessionLibrarySnapshot(context);
	const sessionsRoot = snapshot.sessionsRoot;

	// Search across all non-trashed sessions (active + archived), newest first.
	const allItems: SessionLibraryItem[] = [
		...snapshot.noProject,
		...Object.values(snapshot.projectSessions).flat(),
		...snapshot.archived,
	];
	const dedup = new Map<string, SessionLibraryItem>();
	for (const item of allItems) {
		if (!dedup.has(item.id)) dedup.set(item.id, item);
	}
	const sorted = [...dedup.values()].sort((a, b) => b.updated - a.updated);

	const matchesAllTerms = (haystack: string): boolean => {
		const lower = haystack.toLowerCase();
		return lower.includes(needle) || terms.every((term) => lower.includes(term));
	};

	const hits: SessionSearchHit[] = [];
	for (const item of sorted) {
		if (matchesAllTerms(item.title)) {
			hits.push({ item, matchIn: "title", snippet: "" });
		} else if (matchesAllTerms(`${item.projectName} ${item.project ?? ""} ${item.cwd}`)) {
			hits.push({ item, matchIn: "project", snippet: "" });
		} else {
			let dir: string;
			try {
				dir = safeDirectChildSessionDir(sessionsRoot, desktopSessionId(item.id));
			} catch {
				continue;
			}
			// Quick raw pre-check before parsing JSONL / transcript.
			const journalRaw = readBoundedText(join(dir, "log", "journal.jsonl"), MAX_JOURNAL_SEARCH_BYTES);
			const transcriptRaw = journalRaw === null ? readBoundedText(join(dir, "transcript.json"), MAX_TRANSCRIPT_BYTES) : null;
			const rawCandidate = journalRaw ?? transcriptRaw;
			if (!rawCandidate) continue;
			const rawLower = rawCandidate.toLowerCase();
			if (!terms.every((term) => rawLower.includes(term))) continue;

			const timeline = buildRewindAwareTimeline(dir);
			const bodyTexts = timeline
				.filter((entry) => (entry.kind === "user" || entry.kind === "assistant") && typeof entry.text === "string" && entry.text)
				.map((entry) => entry.text ?? "");
			const snippet = findMatchingSnippet(bodyTexts, needle, terms);
			if (snippet === null) continue;
			hits.push({ item, matchIn: "body", snippet });
		}
		if (hits.length >= limit) break;
	}

	const matchedProjects = snapshot.projects
		.filter((project) => !project.missing && matchesAllTerms(`${project.name} ${project.path}`))
		.slice(0, MAX_SEARCH_PROJECTS);

	return {
		query,
		hits,
		projects: matchedProjects,
	};
}

export function assertSessionMutationAllowed(
	sessionDir: string,
	mutation: SessionMutationKind,
	owner: SessionOwnerState,
): void {
	const externalPid = liveOwner(sessionDir);
	if (externalPid !== null && externalPid !== process.pid) {
		if (mutation === "trash") {
			throw new Error(`This session is active in another FreeHandTS process (PID ${externalPid}). Stop it there before moving it to Trash.`);
		}
		throw new Error(`This session is active in another FreeHandTS process (PID ${externalPid}). Wait for it to finish or stop it there first.`);
	}
	if (owner.localRunning) {
		if (mutation === "trash") {
			throw new Error("Stop this session before moving it to Trash.");
		}
		if (mutation === "archive") {
			throw new Error("Stop this session before archiving it.");
		}
	}
	if (mutation === "trash" && owner.hasRunningTerminal) {
		throw new Error("Close this session’s running terminal before moving it to Trash.");
	}
}

export function renameSessionInLibrary(options: {
	readonly homeDir: string;
	readonly sessionId: unknown;
	readonly title: unknown;
	readonly owner: SessionOwnerState;
}): { readonly sessionId: SessionId; readonly title: string } {
	const id = desktopSessionId(options.sessionId);
	const title = normalizeSessionTitle(options.title);
	const dir = safeDirectChildSessionDir(sessionsRootDir(resolve(options.homeDir)), id);
	assertSessionMutationAllowed(dir, "rename", options.owner);

	const sessionFile = join(dir, "session.json");
	const data = readSafeJsonObject(sessionFile);
	if (!data) throw new Error("This session metadata could not be read.");
	data["title"] = title;
	atomicWrite(sessionFile, `${JSON.stringify(data, null, 1)}\n`);
	return { sessionId: id, title };
}

export function setSessionFlagInLibrary(options: {
	readonly homeDir: string;
	readonly sessionId: unknown;
	readonly flag: SessionLibraryFlag;
	readonly on: boolean;
	readonly owner: SessionOwnerState;
}): { readonly sessionId: SessionId; readonly pinned: boolean; readonly archived: boolean } {
	const id = desktopSessionId(options.sessionId);
	const dir = safeDirectChildSessionDir(sessionsRootDir(resolve(options.homeDir)), id);
	const mutation: SessionMutationKind =
		options.flag === "archived" ? (options.on ? "archive" : "unarchive") : (options.on ? "pin" : "unpin");
	assertSessionMutationAllowed(dir, mutation, options.owner);

	const sessionFile = join(dir, "session.json");
	const data = readSafeJsonObject(sessionFile);
	if (!data) throw new Error("This session metadata could not be read.");

	if (options.flag === "pinned" && options.on && data["archived"] === true) {
		throw new Error("Unarchive this session before pinning it.");
	}
	if (options.on) {
		data[options.flag] = true;
	} else {
		delete data[options.flag];
	}
	if (options.flag === "archived" && options.on) {
		delete data["pinned"];
	}
	atomicWrite(sessionFile, `${JSON.stringify(data, null, 1)}\n`);
	return {
		sessionId: id,
		pinned: data["archived"] !== true && data["pinned"] === true,
		archived: data["archived"] === true,
	};
}

export async function trashSessionInLibrary(options: {
	readonly homeDir: string;
	readonly sessionId: unknown;
	readonly owner: SessionOwnerState;
}): Promise<{ readonly sessionId: SessionId; readonly trashPath: string; readonly trashId: string }> {
	const homeDir = resolve(options.homeDir);
	const id = desktopSessionId(options.sessionId);
	const dir = safeDirectChildSessionDir(sessionsRootDir(homeDir), id);
	assertSessionMutationAllowed(dir, "trash", options.owner);

	try {
		const trashPath = await trashSession(dir, homeDir);
		return { sessionId: id, trashPath, trashId: basename(trashPath) };
	} catch (error) {
		const text = error instanceof Error ? error.message : String(error);
		if (text.startsWith("LOCK_HELD:")) {
			throw new Error("This session is active in another FreeHandTS process. Stop it there before moving it to Trash.");
		}
		throw error;
	}
}

export function restoreSessionInLibrary(options: {
	readonly homeDir: string;
	readonly trashId: unknown;
}): { readonly sessionId: SessionId; readonly sessionDir: string } {
	const homeDir = resolve(options.homeDir);
	const id = desktopSessionId(options.trashId);
	const trashRoot = trashRootDir(homeDir);
	const sourceDir = safeDirectChildSessionDir(trashRoot, id);

	const sessionsRoot = sessionsRootDir(homeDir);
	mkdirSync(sessionsRoot, { recursive: true });
	const realSessionsRoot = realpathSync(sessionsRoot);
	const targetDir = join(realSessionsRoot, id);
	if (existsSync(targetDir)) {
		throw new Error("A session with this ID already exists; nothing was overwritten.");
	}
	renameSync(sourceDir, targetDir);
	return { sessionId: id, sessionDir: targetDir };
}

export function purgeTrashEntryInLibrary(options: {
	readonly homeDir: string;
	readonly trashId: unknown;
	readonly confirm: unknown;
}): { readonly removedId: SessionId } {
	const homeDir = resolve(options.homeDir);
	const id = desktopSessionId(options.trashId);
	if (options.confirm !== id) {
		throw new Error(`Type ${id} to confirm permanently deleting this Trash entry.`);
	}
	const trashRoot = trashRootDir(homeDir);
	const targetDir = safeDirectChildSessionDir(trashRoot, id);
	rmSync(targetDir, { recursive: true, force: false });
	return { removedId: id };
}

export function emptyTrashInLibrary(options: {
	readonly homeDir: string;
	readonly confirm: unknown;
}): { readonly removedIds: readonly SessionId[] } {
	if (options.confirm !== EMPTY_TRASH_CONFIRM) {
		throw new Error("Explicit confirmation is required to empty Trash.");
	}
	const homeDir = resolve(options.homeDir);
	const trashRoot = trashRootDir(homeDir);
	if (!existsSync(trashRoot)) return { removedIds: [] };
	const st = lstatSync(trashRoot);
	if (!st.isDirectory() || st.isSymbolicLink()) {
		throw new Error("The Trash directory is invalid.");
	}
	const realTrashRoot = realpathSync(trashRoot);
	const removedIds: SessionId[] = [];
	for (const name of readdirSync(realTrashRoot)) {
		let id: SessionId;
		let targetDir: string;
		try {
			id = desktopSessionId(name);
			targetDir = safeDirectChildSessionDir(realTrashRoot, id);
		} catch {
			// Skip non-session artifacts or unsafe entries without deleting outside session records.
			continue;
		}
		rmSync(targetDir, { recursive: true, force: false });
		removedIds.push(id);
	}
	return { removedIds };
}

function escapeHtml(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function renderInlineMarkdown(raw: string): string {
	const placeholders: string[] = [];
	const withCode = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => {
		const token = `\u0000CODE${placeholders.length}\u0000`;
		placeholders.push(`<code>${escapeHtml(code)}</code>`);
		return token;
	});
	let html = escapeHtml(withCode);
	html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
		`<a href="${url}" rel="noopener noreferrer">${label}</a>`,
	);
	html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	html = html.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? "");
}

function renderSafeMarkdownHtml(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (!line.trim()) {
			i++;
			continue;
		}
		const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceMatch) {
			const fence = fenceMatch[1] ?? "```";
			const lang = (fenceMatch[2] ?? "").trim().replace(/[^A-Za-z0-9_+-]/g, "");
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !(lines[i] ?? "").startsWith(fence)) {
				codeLines.push(lines[i] ?? "");
				i++;
			}
			if (i < lines.length) i++;
			const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
			out.push(`<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
			continue;
		}
		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (heading) {
			const level = (heading[1] ?? "#").length;
			out.push(`<h${level}>${renderInlineMarkdown(heading[2] ?? "")}</h${level}>`);
			i++;
			continue;
		}
		if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
			out.push("<hr>");
			i++;
			continue;
		}
		if (line.startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
				quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
				i++;
			}
			out.push(`<blockquote>${renderSafeMarkdownHtml(quoteLines.join("\n"))}</blockquote>`);
			continue;
		}
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}
		const para: string[] = [line];
		i++;
		while (
			i < lines.length &&
			(lines[i] ?? "").trim() !== "" &&
			!/^(`{3,}|~{3,}|#{1,6}\s|>|\s*[-*+]\s+|\s*\d+\.\s+|(\*{3,}|-{3,}|_{3,})\s*$)/.test(lines[i] ?? "")
		) {
			para.push(lines[i] ?? "");
			i++;
		}
		out.push(`<p>${para.map(renderInlineMarkdown).join("<br>")}</p>`);
	}
	return out.join("\n");
}

function readStoredImages(sessionDir: string): string[] {
	const folder = join(sessionDir, "images");
	try {
		const st = lstatSync(folder);
		if (!st.isDirectory() || st.isSymbolicLink()) return [];
		return readdirSync(folder)
			.sort()
			.map((name) => join(folder, name));
	} catch {
		return [];
	}
}

function renderEmbeddedImage(imagePath: string): string {
	const data = readBoundedFile(imagePath, MAX_EXPORT_IMAGE_BYTES + 1);
	if (!data || data.length === 0 || data.length > MAX_EXPORT_IMAGE_BYTES) return "";
	const mime = imageMime(data);
	if (!mime) return "";
	return `<img class="att" alt="${escapeHtml(basename(imagePath))}" src="data:${mime};base64,${data.toString("base64")}">`;
}

function clipOutputLines(raw: string, maxLines: number): string[] {
	const trimmed = raw.replace(/\n+$/, "");
	if (!trimmed) return [];
	const lines = trimmed.split(/\r?\n/);
	if (lines.length <= maxLines) return lines;
	const half = Math.floor(maxLines / 2);
	return [...lines.slice(0, half), `… ${lines.length - maxLines} lines …`, ...lines.slice(-half)];
}

export function sanitizeExportFilename(title: string, sessionId: string, format: SessionExportFormat): string {
	const ext = format === "md" ? "md" : "html";
	const slug = title
		.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 80);
	return `freehandts-${slug || sessionId}.${ext}`;
}

const EXPORT_HTML_CSS = `
:root { --bg:#ffffff; --fg:#1f2328; --dim:#6e7781; --card:#f6f8fa; --line:#d8dee4; --accent:#0e8a7e; --ok:#1a7f37;
  --err:#cf222e; --code:#eff1f3; --you:#eef6f5; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --fg:#e6edf3; --dim:#8b949e; --card:#161b22; --line:#30363d;
  --accent:#4fd1c5; --ok:#4eba65; --err:#ff6b6b; --code:#1f242c; --you:#122624; } }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif; }
main { max-width:880px; margin:0 auto; padding:40px 20px 80px; }
header h1 { font-size:24px; line-height:1.3; margin:0 0 8px; }
.meta { color:var(--dim); font-size:13px; overflow-wrap:anywhere; }
.stats { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0 32px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:6px 12px; font-size:13px; }
.stat b { display:block; font-size:16px; }
.entry { margin:18px 0; }
.you { background:var(--you); border-left:3px solid var(--accent); border-radius:6px; padding:10px 14px; white-space:pre-wrap; overflow-wrap:anywhere; }
.label { font-size:12px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; margin-bottom:4px; }
.reply > :first-child { margin-top:0; } .reply > :last-child { margin-bottom:0; }
.reply pre, pre.out { background:var(--code); border-radius:6px; padding:10px 12px; overflow-x:auto; font-size:13px; line-height:1.45; }
code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:.92em; }
.reply :not(pre) > code { background:var(--code); padding:1px 5px; border-radius:4px; }
details.tool { border:1px solid var(--line); border-radius:8px; background:var(--card); }
details.tool > summary { cursor:pointer; padding:8px 12px; list-style:none; display:flex; gap:8px; align-items:baseline; font-size:14px; }
details.tool > summary::-webkit-details-marker { display:none; }
details.tool[open] > summary { border-bottom:1px solid var(--line); }
.dot { color:var(--ok); } .bad .dot { color:var(--err); }
.name { font-weight:600; } .arg { font-family:ui-monospace,Menlo,monospace; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; }
.side { color:var(--dim); font-size:12px; white-space:nowrap; }
details.tool .body { padding:4px 12px 12px; }
pre.out { margin:8px 0 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.note { color:var(--dim); font-size:13px; text-align:center; margin:22px 0; }
.note::before, .note::after { content:"—"; margin:0 8px; color:var(--line); }
img.att { max-width:100%; border-radius:6px; border:1px solid var(--line); margin-top:8px; display:block; }
footer { color:var(--dim); font-size:12px; margin-top:48px; text-align:center; }
`.trim();

export function renderSessionExport(options: {
	readonly homeDir: string;
	readonly sessionId: unknown;
	readonly format: SessionExportFormat;
}): RenderedSessionExport {
	const homeDir = resolve(options.homeDir);
	const id = desktopSessionId(options.sessionId);
	const dir = safeDirectChildSessionDir(sessionsRootDir(homeDir), id);
	const info = sessionInfo(dir);
	if (!info) throw new Error("This session could not be read.");
	const cfg = readSafeJsonObject(join(dir, "config.json")) ?? {};
	const meta = info.meta;
	const title = info.title || id;
	const timeline = buildRewindAwareTimeline(dir);
	const defaultFilename = sanitizeExportFilename(title, id, options.format);

	if (options.format === "md") {
		const fence = "````";
		const out: string[] = [
			`# ${title}`,
			"",
			`FreeHandTS session \`${id}\` · ${info.cwd} · ${String(cfg["provider"] ?? "openai-responses")} ${String(cfg["model"] ?? "")} · started ${info.created}`,
			"",
		];
		for (const entry of timeline) {
			if (entry.kind === "user") {
				out.push(`## You${entry.queued ? " (queued while the model worked)" : ""}`, "", entry.text ?? "", "");
			} else if (entry.kind === "shared") {
				out.push("## You (shared)", "", `${fence}text`, entry.text ?? "", fence, "");
			} else if (entry.kind === "assistant") {
				out.push("## Model", "", entry.text ?? "", "");
			} else if (entry.kind === "bash") {
				const body = clipOutputLines(entry.output ?? "", MAX_EXPORT_MD_OUTPUT_LINES);
				const status = entry.killed
					? "killed (timeout)"
					: entry.exitCode === null || entry.exitCode === undefined
						? "interrupted"
						: `exit ${entry.exitCode}`;
				const dur = entry.durationS !== null && entry.durationS !== undefined ? `, ${entry.durationS}s` : "";
				out.push(`${fence}console`, `$ ${entry.command ?? ""}`, ...body, `[${status}${dur}]`, fence, "");
			} else if (entry.kind === "edit") {
				const who = entry.you ? "You edited" : "The model edited";
				out.push(`> ↺ ${who} the context (${entry.itemsBefore ?? 0} → ${entry.itemsAfter ?? 0} items)`, "");
			} else if (entry.kind === "interrupt") {
				out.push("> ⏹ interrupted", "");
			} else if (entry.kind === "refusal") {
				out.push("> The model declined to continue", "");
			}
		}
		if (Object.keys(meta).length > 0) {
			const inTok = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
			const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
			const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
			const cachedPct = inTok > 0 ? Math.round((100 * cachedTok) / inTok) : 0;
			const { costUsd, costKnown } = normalizePersistedCost(meta);
			const costStr = costKnown
				? `$${costUsd.toFixed(2)} at API prices`
				: "cost unknown";
			out.push(
				"---",
				"",
				`${String(meta["model_calls"] ?? 0)} model calls · ${String(meta["tool_calls"] ?? 0)} tool calls · input ${inTok.toLocaleString("en-US")} tokens (${cachedPct}% cached) · output ${outTok.toLocaleString("en-US")} · ${costStr}`,
				"",
			);
		}
		const content = out.join("\n");
		return {
			sessionId: id,
			format: "md",
			defaultFilename,
			content,
			bytes: Buffer.byteLength(content, "utf8"),
		};
	}

	const storedImages = readStoredImages(dir);
	const storedSet = new Set(storedImages);
	const records = readMessageRecords(dir);
	const acceptedUsers = timeline.filter((entry) => entry.kind === "user" && !entry.queued);
	const matchedRecords = matchMessageRecords(acceptedUsers, records);
	let acceptedIndex = 0;
	const parts: string[] = [];
	for (const entry of timeline) {
		if (entry.kind === "user") {
			let pics = "";
			if (!entry.queued) {
				const record = matchedRecords[acceptedIndex++] ?? null;
				if (record && (record.pictures !== undefined || record.items !== undefined)) {
					for (const name of record.pictures ?? []) {
						const imgPath = join(dir, "images", name);
						if (storedSet.has(imgPath)) pics += renderEmbeddedImage(imgPath);
					}
				} else {
					const count = entry.images ?? 0;
					const start = entry.imageStart ?? 0;
					for (let k = 0; k < count; k++) {
						const imgPath = storedImages[start + k];
						if (imgPath) pics += renderEmbeddedImage(imgPath);
					}
				}
			}
			const label = `You${entry.queued ? " · sent while the model worked" : ""}`;
			parts.push(`<div class="entry"><div class="label">${label}</div><div class="you">${escapeHtml(entry.text ?? "")}</div>${pics}</div>`);
		} else if (entry.kind === "shared") {
			parts.push(`<div class="entry"><div class="label">You · shared output</div><pre class="out">${escapeHtml(entry.text ?? "")}</pre></div>`);
		} else if (entry.kind === "assistant") {
			parts.push(`<div class="entry reply">${renderSafeMarkdownHtml(entry.text ?? "")}</div>`);
		} else if (entry.kind === "bash") {
			const command = entry.command ?? "";
			const ok = entry.exitCode === 0 && !entry.killed;
			const side = entry.exitCode === null || entry.exitCode === undefined
				? "interrupted"
				: `${entry.killed ? "killed (timeout)" : `exit ${entry.exitCode}`}${entry.durationS !== null && entry.durationS !== undefined ? ` · ${entry.durationS}s` : ""}`;
			const lines = clipOutputLines(entry.output ?? "", MAX_EXPORT_HTML_OUTPUT_LINES);
			const summaryArg = entry.description || command.split(/\r?\n/, 1)[0] || "";
			const body =
				`<pre class="out"><code>$ ${escapeHtml(command)}</code></pre>` +
				(lines.length > 0 ? `<pre class="out">${escapeHtml(lines.join("\n"))}</pre>` : "");
			parts.push(
				`<div class="entry"><details class="tool${ok ? "" : " bad"}"><summary><span class="dot">●</span><span class="name">Bash</span><span class="arg">${escapeHtml(summaryArg)}</span><span class="side">${escapeHtml(side)}</span></summary><div class="body">${body}</div></details></div>`,
			);
		} else if (entry.kind === "edit") {
			const who = entry.you ? "You edited the context" : "The model edited its context";
			parts.push(`<div class="note">✂ ${escapeHtml(who)}: ${entry.itemsBefore ?? 0} → ${entry.itemsAfter ?? 0} items</div>`);
		} else if (entry.kind === "compaction") {
			const head = entry.fallback ? "Context nearly full, compacted as a fallback" : "Context compacted";
			parts.push(`<div class="note">${head} (${entry.tokensBefore ?? 0} → ${entry.tokensAfterEst ?? 0} est. tokens)</div>`);
		} else if (entry.kind === "compaction_failed") {
			parts.push(`<div class="note">Context compaction failed${entry.error ? `: ${escapeHtml(entry.error)}` : ""}</div>`);
		} else if (entry.kind === "interrupt") {
			parts.push('<div class="note">Interrupted</div>');
		} else if (entry.kind === "refusal") {
			parts.push('<div class="note">The model declined to continue</div>');
		}
	}

	const stats: Array<readonly [string, string]> = [];
	if (Object.keys(meta).length > 0) {
		const inp = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
		const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
		const cached = inp > 0 ? `${Math.round((100 * cachedTok) / inp)}%` : "–";
		const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
		const { costUsd, costKnown } = normalizePersistedCost(meta);
		const costPrefix = meta["auth"] === "chatgpt" ? "≈" : "";
		const cost = costKnown ? `${costPrefix}$${costUsd.toFixed(2)}` : "unknown";
		stats.push(
			["Model calls", String(meta["model_calls"] ?? 0)],
			["Tool calls", String(meta["tool_calls"] ?? 0)],
			["Input tokens", inp.toLocaleString("en-US")],
			["Cached", cached],
			["Output tokens", outTok.toLocaleString("en-US")],
			[meta["auth"] === "chatgpt" ? "Cost at API prices" : "Cost", cost],
			["Context edits", String(meta["transcript_edits"] ?? 0)],
		);
	}
	const started = info.created.replace("T", " ").slice(0, 16);
	const modelLabel = typeof cfg["model"] === "string" ? cfg["model"] : "";
	const effortLabel = typeof cfg["reasoning_effort"] === "string" ? cfg["reasoning_effort"] : "";
	const metaPieces = [modelLabel, effortLabel, info.cwd, started ? `started ${started}` : ""].filter(Boolean);
	const headerHtml =
		`<header><h1>${escapeHtml(title)}</h1><div class="meta">${escapeHtml(metaPieces.join(" · "))}</div></header>` +
		`<div class="stats">${stats.map(([label, value]) => `<div class="stat"><b>${escapeHtml(value)}</b>${escapeHtml(label)}</div>`).join("")}</div>`;
	const exportedAt = new Date().toISOString().replace("T", " ").slice(0, 16);
	const content =
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
		`<title>${escapeHtml(title)} · FreeHandTS</title><style>${EXPORT_HTML_CSS}</style></head><body><main>${headerHtml}` +
		`${parts.join("\n")}` +
		`<footer>Exported from FreeHandTS on ${escapeHtml(exportedAt)} · session ${escapeHtml(id)}</footer></main></body></html>\n`;

	return {
		sessionId: id,
		format: "html",
		defaultFilename,
		content,
		bytes: Buffer.byteLength(content, "utf8"),
	};
}

export function isPathInsideRoot(candidate: string, root: string): boolean {
	const rel = relative(canonicalOrResolved(root), canonicalOrResolved(candidate));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
