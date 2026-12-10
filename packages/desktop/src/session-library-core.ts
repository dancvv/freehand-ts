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
	isJsonObject,
	type JsonObject,
	type MutableJsonObject,
	type SessionId,
} from "@freehandts/core";
import {
	buildRewindAwareTimeline,
	renderSessionHtmlExport,
	renderSessionMarkdownExport,
	sessionInfo,
	sessionsRootDir,
	trashSession,
} from "@freehandts/host";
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
			// Quick raw pre-check before parsing JSONL / transcript when the journal fits in the fast bound.
			const journalFile = join(dir, "log", "journal.jsonl");
			let journalOversized = false;
			try {
				const jst = lstatSync(journalFile);
				journalOversized = jst.isFile() && !jst.isSymbolicLink() && jst.size > MAX_JOURNAL_SEARCH_BYTES;
			} catch {
				journalOversized = false;
			}
			if (!journalOversized) {
				const journalRaw = readBoundedText(journalFile, MAX_JOURNAL_SEARCH_BYTES);
				const transcriptRaw = journalRaw === null ? readBoundedText(join(dir, "transcript.json"), MAX_TRANSCRIPT_BYTES) : null;
				const rawCandidate = journalRaw ?? transcriptRaw;
				if (!rawCandidate) continue;
				const rawLower = rawCandidate.toLowerCase();
				if (!terms.every((term) => rawLower.includes(term))) continue;
			}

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
	const title = info.title || id;
	const defaultFilename = sanitizeExportFilename(title, id, options.format);
	const content = options.format === "md" ? renderSessionMarkdownExport(dir) : renderSessionHtmlExport(dir);
	return {
		sessionId: id,
		format: options.format,
		defaultFilename,
		content,
		bytes: Buffer.byteLength(content, "utf8"),
	};
}

export function isPathInsideRoot(candidate: string, root: string): boolean {
	const rel = relative(canonicalOrResolved(root), canonicalOrResolved(candidate));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
