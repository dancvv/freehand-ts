import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	type BigIntStats,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readlinkSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isJsonObject, type JsonObject, type SessionId } from "@freehandts/core";
import { readSettings, safeRemove, sessionInfo, sessionsRootDir, sessionUiDirectory, settingsPath } from "@freehandts/host";
import { content as parseComposerContent, hasDraftContent } from "./composer-store.js";
import { liveOwner } from "./history.js";
import { desktopSessionId } from "./paths.js";
import type {
	CleanupWorkspaceRequest,
	CleanupWorkspaceResult,
	ConfigHealthEntry,
	DiagnosticRecord,
	DraftExportBundle,
	DraftExportEntry,
	PromoteWorkspaceRequest,
	PromoteWorkspaceResult,
	RepairConfigRequest,
	RepairConfigResult,
	UnreadableDraftEntry,
	WorkspaceDataHealth,
	WorkspaceDataSnapshot,
	WorkspaceOwnerRef,
	WorkspaceOwnershipEntry,
} from "./workspace-data-protocol.js";

const INVENTORY_FILE_CAP = 5_000;
const INVENTORY_DEPTH_CAP = 32;
const MOVE_DEPTH_CAP = 128;
const MAX_JSON_READ_BYTES = 16 * 1024 * 1024;
const MAX_DRAFT_FILE_BYTES = 9 * 1024 * 1024;
const MAX_DIAGNOSTICS = 40;
const COPY_BUFFER_BYTES = 64 * 1024;

const diagnosticLog: DiagnosticRecord[] = [];
const startedAtMs = Date.now();

export function recordWorkspaceDataDiagnostic(area: string, message: string): void {
	const clean = message.replace(/\s+/g, " ").trim().slice(0, 300);
	if (!clean) return;
	diagnosticLog.push({
		at: new Date().toISOString(),
		area: area.slice(0, 48),
		message: clean,
	});
	if (diagnosticLog.length > MAX_DIAGNOSTICS) {
		diagnosticLog.splice(0, diagnosticLog.length - MAX_DIAGNOSTICS);
	}
}

export interface WorkspaceDataContext {
	readonly homeDir: string;
	readonly stateFile: string;
	readonly appVersion: string;
	readonly isSessionRunning: (id: SessionId) => boolean;
	readonly runningSessionsCount: () => number;
	readonly hasRunningTerminalInDir: (dir: string) => boolean;
	readonly runningTerminalsCount: () => number;
}

interface ScannedSessionRef {
	readonly id: string;
	readonly dir: string;
	readonly title: string;
	readonly trash: boolean;
	readonly archived: boolean;
	readonly running: boolean;
	readonly externalLocked: boolean;
	readonly rawPaths: readonly string[];
	readonly canonicalPaths: readonly string[];
}

interface OwnershipUncertainty {
	readonly scope: "sessions" | "trash";
	readonly entryName: string | null;
	readonly reason: string;
}

export interface PromoteWorkspaceHooks {
	readonly renameDir?: (source: string, target: string) => void;
	readonly onCopyEntry?: (relativePath: string) => void;
	readonly onBeforeClaimTarget?: (target: string) => void;
	readonly platformOverride?: NodeJS.Platform;
	readonly destinationFsTypeOverride?: string | null;
	readonly copyCrossVolumeNative?: (source: string, target: string) => void;
	readonly onAfterCrossVolumeCopy?: (source: string, target: string) => void;
}

export function workspacesRootDir(homeDir: string): string {
	return join(homeDir, "workspaces");
}

export function trashRootDir(homeDir: string): string {
	return join(homeDir, "trash");
}

function canonicalOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function isSameOrChildPath(candidate: string, parent: string): boolean {
	if (candidate === parent) return true;
	const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
	return candidate.startsWith(prefix);
}

function readBoundedFileNoFollow(filePath: string, maxBytes: number): Buffer {
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error("Path is a symlink or not a regular file.");
	}
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile()) throw new Error("Path is not a regular file.");
		if (fdStat.size > maxBytes) throw new Error("File exceeds safe inspection size limit.");
		const buffer = Buffer.allocUnsafe(fdStat.size);
		let offset = 0;
		while (offset < fdStat.size) {
			const n = readSync(fd, buffer, offset, fdStat.size - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		return offset === fdStat.size ? buffer : buffer.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

type JsonReadState =
	| { readonly kind: "ok"; readonly data: JsonObject }
	| { readonly kind: "missing" }
	| { readonly kind: "damaged"; readonly reason: string };

function readJsonObjectStateNoFollow(filePath: string, maxBytes = MAX_JSON_READ_BYTES): JsonReadState {
	let st;
	try {
		st = lstatSync(filePath);
	} catch (error) {
		const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
		if (code === "ENOENT") return { kind: "missing" };
		return { kind: "damaged", reason: `unreadable (${code || "I/O error"})` };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { kind: "damaged", reason: "symlink or non-regular file" };
	}
	try {
		const raw = readBoundedFileNoFollow(filePath, maxBytes).toString("utf8");
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed)
			? { kind: "ok", data: parsed }
			: { kind: "damaged", reason: "not a JSON object" };
	} catch (error) {
		const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
		if (code === "EACCES" || code === "EPERM") return { kind: "damaged", reason: "permission denied" };
		return { kind: "damaged", reason: "invalid or unreadable JSON" };
	}
}

function readJsonObjectNoFollow(filePath: string, maxBytes = MAX_JSON_READ_BYTES): JsonObject | null {
	const state = readJsonObjectStateNoFollow(filePath, maxBytes);
	return state.kind === "ok" ? state.data : null;
}

function scanAllSessionRefs(ctx: WorkspaceDataContext): {
	readonly all: readonly ScannedSessionRef[];
	readonly activeCount: number;
	readonly archivedCount: number;
	readonly trashCount: number;
	readonly uncertainties: readonly OwnershipUncertainty[];
} {
	const all: ScannedSessionRef[] = [];
	const uncertainties: OwnershipUncertainty[] = [];
	let activeCount = 0;
	let archivedCount = 0;
	let trashCount = 0;

	const scanDir = (rootDir: string, inTrash: boolean): void => {
		const scope: "sessions" | "trash" = inTrash ? "trash" : "sessions";
		const scopeLabel = inTrash ? "Trash" : "sessions";
		let rootStat;
		try {
			rootStat = lstatSync(rootDir);
		} catch (error) {
			const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
			if (code === "ENOENT") return;
			uncertainties.push({
				scope,
				entryName: null,
				reason: `The ${scopeLabel} folder could not be inspected (${code || "access error"}).`,
			});
			return;
		}
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			uncertainties.push({
				scope,
				entryName: null,
				reason: `The ${scopeLabel} folder is a symlink or not a regular directory.`,
			});
			return;
		}
		let entries: string[];
		try {
			entries = readdirSync(rootDir).sort();
		} catch (error) {
			const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
			uncertainties.push({
				scope,
				entryName: null,
				reason: `The ${scopeLabel} folder could not be read (${code || "permission denied"}).`,
			});
			return;
		}
		for (const name of entries) {
			const dir = join(rootDir, name);
			let st;
			try {
				st = lstatSync(dir);
			} catch (error) {
				const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
				uncertainties.push({
					scope,
					entryName: name,
					reason: `Entry "${name}" in ${scopeLabel}/ could not be inspected (${code || "access error"}).`,
				});
				continue;
			}
			if (st.isSymbolicLink()) {
				uncertainties.push({
					scope,
					entryName: name,
					reason: `Symlink entry "${name}" in ${scopeLabel}/ cannot be verified for workspace ownership.`,
				});
				continue;
			}
			if (!st.isDirectory()) continue;

			const sessionState = readJsonObjectStateNoFollow(join(dir, "session.json"));
			const configState = readJsonObjectStateNoFollow(join(dir, "config.json"));
			const sessionJson = sessionState.kind === "ok" ? sessionState.data : null;
			const configJson = configState.kind === "ok" ? configState.data : null;

			if (sessionState.kind === "damaged" || configState.kind === "damaged") {
				const detail = [
					sessionState.kind === "damaged" ? `session.json (${sessionState.reason})` : "",
					configState.kind === "damaged" ? `config.json (${configState.reason})` : "",
				].filter(Boolean).join(", ");
				uncertainties.push({
					scope,
					entryName: name,
					reason: `Session record "${name}" in ${scopeLabel}/ has damaged metadata: ${detail}.`,
				});
			} else if (!sessionJson && !configJson) {
				uncertainties.push({
					scope,
					entryName: name,
					reason: `Directory "${name}" in ${scopeLabel}/ is missing both session.json and config.json.`,
				});
				continue;
			}

			if (!sessionJson && !configJson) continue;

			const info = sessionInfo(dir);
			const rawId = typeof sessionJson?.["id"] === "string" && sessionJson["id"] ? sessionJson["id"] : name;
			const archived = Boolean(sessionJson?.["archived"]);
			const title = (typeof sessionJson?.["title"] === "string" && sessionJson["title"])
				|| info?.title
				|| rawId;

			const rawSet = new Set<string>();
			const canonicalSet = new Set<string>();
			const addCandidate = (value: unknown): void => {
				if (typeof value !== "string" || !value.trim() || value.includes("\0")) return;
				const resolved = resolve(value);
				rawSet.add(resolved);
				canonicalSet.add(canonicalOrResolved(resolved));
			};
			addCandidate(sessionJson?.["cwd"]);
			addCandidate(configJson?.["workdir"]);
			addCandidate(info?.cwd);

			if (rawSet.size === 0) {
				uncertainties.push({
					scope,
					entryName: name,
					reason: `Session record "${name}" in ${scopeLabel}/ has no readable working directory path.`,
				});
			}

			let running = false;
			if (!inTrash) {
				try {
					running = ctx.isSessionRunning(desktopSessionId(name));
				} catch {
					running = false;
				}
			}
			const externalLocked = !inTrash && liveOwner(dir) !== null && !running;

			if (inTrash) trashCount++;
			else if (archived) archivedCount++;
			else activeCount++;

			all.push({
				id: rawId,
				dir,
				title,
				trash: inTrash,
				archived,
				running,
				externalLocked,
				rawPaths: [...rawSet],
				canonicalPaths: [...canonicalSet],
			});
		}
	};

	scanDir(sessionsRootDir(ctx.homeDir), false);
	scanDir(trashRootDir(ctx.homeDir), true);

	return { all, activeCount, archivedCount, trashCount, uncertainties };
}

function ownershipUncertaintyReasonForWorkspace(
	workspaceId: string,
	uncertainties: readonly OwnershipUncertainty[],
): string | null {
	if (uncertainties.length === 0) return null;
	// Prefer a direct workspace/session ID match (including trashed timestamped suffix `${id}-...`).
	const direct = uncertainties.find(
		(u) => u.entryName === workspaceId || (u.entryName !== null && u.entryName.startsWith(`${workspaceId}-`)),
	);
	const chosen = direct ?? uncertainties[0]!;
	const extra = uncertainties.length > 1 ? ` (${uncertainties.length} unverified record/root issue(s))` : "";
	return `Cannot establish workspace ownership safely: ${chosen.reason}${extra} Repair or remove damaged session records first; Copy remains available.`;
}

function matchWorkspaceOwners(
	wsRawPath: string,
	wsCanonicalPath: string,
	sessions: readonly ScannedSessionRef[],
): WorkspaceOwnerRef[] {
	const owners: WorkspaceOwnerRef[] = [];
	const wsResolved = resolve(wsRawPath);
	for (const session of sessions) {
		let matchKind: WorkspaceOwnerRef["matchKind"] | null = null;
		for (const canonical of session.canonicalPaths) {
			if (canonical === wsCanonicalPath) {
				const exactRaw = session.rawPaths.some((p) => p === wsResolved || p === wsCanonicalPath);
				matchKind = exactRaw ? "exact" : "alias";
				break;
			}
			if (isSameOrChildPath(canonical, wsCanonicalPath)) {
				matchKind = "subdir";
			}
		}
		if (!matchKind) {
			for (const raw of session.rawPaths) {
				if (raw === wsResolved) {
					matchKind = "exact";
					break;
				}
				if (isSameOrChildPath(raw, wsResolved)) {
					matchKind = "subdir";
				}
			}
		}
		if (matchKind) {
			owners.push({
				id: session.id,
				title: session.title,
				trash: session.trash,
				archived: session.archived,
				running: session.running,
				externalLocked: session.externalLocked,
				matchKind,
			});
		}
	}
	return owners;
}

function inventoryDirectory(rootDir: string): { readonly bytes: number; readonly files: number; readonly partial: boolean; readonly updatedAt: number } {
	let bytes = 0;
	let files = 0;
	let partial = false;
	let updatedAt = 0;
	try {
		updatedAt = lstatSync(rootDir).mtimeMs;
	} catch {
		return { bytes: 0, files: 0, partial: false, updatedAt: 0 };
	}

	const walk = (dir: string, depth: number): void => {
		if (depth > INVENTORY_DEPTH_CAP || files >= INVENTORY_FILE_CAP) {
			partial = true;
			return;
		}
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			if (files >= INVENTORY_FILE_CAP) {
				partial = true;
				return;
			}
			const full = join(dir, name);
			let st;
			try {
				st = lstatSync(full);
			} catch {
				continue;
			}
			if (st.mtimeMs > updatedAt) updatedAt = st.mtimeMs;
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				walk(full, depth + 1);
			} else if (st.isFile()) {
				files += 1;
				bytes += st.size;
			}
		}
	};

	walk(rootDir, 0);
	return { bytes, files, partial, updatedAt };
}

function resolveWorkspaceDir(homeDir: string, workspaceId: unknown): {
	readonly id: SessionId;
	readonly rawPath: string;
	readonly canonicalPath: string;
	readonly canonicalRoot: string;
} {
	const id = desktopSessionId(workspaceId);
	const root = workspacesRootDir(homeDir);
	if (!existsSync(root)) throw new Error("No workspaces folder exists yet.");
	const rootStat = lstatSync(root);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error("The workspaces folder path is unsafe.");
	}
	const canonicalRoot = realpathSync(root);
	const candidate = join(root, id);
	if (!existsSync(candidate)) throw new Error("This workspace folder no longer exists.");
	const st = lstatSync(candidate);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error("Refusing to operate on a symlink or non-directory workspace.");
	}
	const canonicalPath = realpathSync(candidate);
	if (dirname(canonicalPath) !== canonicalRoot) {
		throw new Error("The workspace path escapes the workspaces directory.");
	}
	return { id, rawPath: candidate, canonicalPath, canonicalRoot };
}

export function resolveWorkspacePath(homeDir: string, workspaceId: unknown): string {
	return resolveWorkspaceDir(homeDir, workspaceId).canonicalPath;
}

function isLinkedWorktreeDir(dir: string): boolean {
	try {
		const dotGit = join(dir, ".git");
		return lstatSync(dotGit).isFile();
	} catch {
		return false;
	}
}

function isGitInPath(): boolean {
	const raw = process.env["PATH"] ?? "";
	const bin = process.platform === "win32" ? "git.exe" : "git";
	for (const entry of raw.split(delimiter)) {
		if (!entry) continue;
		const full = join(entry, bin);
		try {
			accessSync(full, constants.X_OK);
			return true;
		} catch {
			// continue searching PATH
		}
	}
	return false;
}

function readDiskFreeBytes(targetDir: string): number | null {
	let probe = targetDir;
	while (!existsSync(probe)) {
		const parent = dirname(probe);
		if (parent === probe) return null;
		probe = parent;
	}
	try {
		const fsStat = statfsSync(probe);
		return Number(fsStat.bavail) * Number(fsStat.bsize);
	} catch {
		return null;
	}
}

function inspectSettingsConfig(homeDir: string): ConfigHealthEntry {
	const filePath = settingsPath(homeDir);
	if (!existsSync(filePath)) {
		return {
			target: "settings",
			label: "FreeHandTS settings (config.json)",
			path: filePath,
			status: "missing",
			error: null,
			canRepair: false,
		};
	}
	try {
		const st = lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) {
			return {
				target: "settings",
				label: "FreeHandTS settings (config.json)",
				path: filePath,
				status: "corrupt",
				error: "Settings path is a symlink or not a regular file and cannot be reset automatically.",
				canRepair: false,
			};
		}
		readSettings(homeDir);
		return {
			target: "settings",
			label: "FreeHandTS settings (config.json)",
			path: filePath,
			status: "ok",
			error: null,
			canRepair: false,
		};
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			target: "settings",
			label: "FreeHandTS settings (config.json)",
			path: filePath,
			status: "corrupt",
			error: sanitizeConfigError(msg),
			canRepair: true,
		};
	}
}

function inspectDesktopStateConfig(stateFile: string): ConfigHealthEntry {
	if (!existsSync(stateFile)) {
		return {
			target: "desktopState",
			label: "Desktop workspace state (workspace.json)",
			path: stateFile,
			status: "missing",
			error: null,
			canRepair: false,
		};
	}
	try {
		const st = lstatSync(stateFile);
		if (st.isSymbolicLink() || !st.isFile()) {
			return {
				target: "desktopState",
				label: "Desktop workspace state (workspace.json)",
				path: stateFile,
				status: "corrupt",
				error: "Desktop state path is a symlink or not a regular file.",
				canRepair: false,
			};
		}
		const text = readBoundedFileNoFollow(stateFile, MAX_JSON_READ_BYTES).toString("utf8");
		const parsed: unknown = JSON.parse(text);
		if (!isJsonObject(parsed)) {
			throw new Error("Desktop workspace state must be a JSON object.");
		}
		return {
			target: "desktopState",
			label: "Desktop workspace state (workspace.json)",
			path: stateFile,
			status: "ok",
			error: null,
			canRepair: false,
		};
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			target: "desktopState",
			label: "Desktop workspace state (workspace.json)",
			path: stateFile,
			status: "corrupt",
			error: sanitizeConfigError(msg),
			canRepair: true,
		};
	}
}

function sanitizeConfigError(raw: string): string {
	// Never echo raw tokens/keys or huge payloads in diagnostics.
	return raw.replace(/\s+/g, " ").trim().slice(0, 240) || "Configuration file could not be parsed.";
}

export function buildDraftExportBundle(ctx: WorkspaceDataContext): DraftExportBundle {
	const drafts: DraftExportEntry[] = [];
	const unreadableDrafts: UnreadableDraftEntry[] = [];
	const sessionsRoot = sessionsRootDir(ctx.homeDir);

	if (existsSync(sessionsRoot)) {
		let sessionNames: string[] = [];
		try {
			const rootStat = lstatSync(sessionsRoot);
			if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
				sessionNames = readdirSync(sessionsRoot).sort();
			}
		} catch {
			sessionNames = [];
		}

		for (const name of sessionNames) {
			const sessionDir = join(sessionsRoot, name);
			try {
				const st = lstatSync(sessionDir);
				if (st.isSymbolicLink() || !st.isDirectory()) continue;
			} catch {
				continue;
			}
			let uiDir: string;
			try {
				uiDir = sessionUiDirectory(sessionDir, "drafts", ctx.homeDir, false);
			} catch {
				continue;
			}
			if (!existsSync(uiDir)) continue;
			let files: string[];
			try {
				files = readdirSync(uiDir).sort();
			} catch {
				continue;
			}
			const info = sessionInfo(sessionDir);
			const sessionTitle = info?.title || name;

			for (const fileName of files) {
				if (!/^ui-draft(?:\.[a-z0-9-]+)?\.json$/.test(fileName) && !fileName.startsWith("ui-draft.corrupt-")) {
					continue;
				}
				const full = join(uiDir, fileName);
				if (fileName.startsWith("ui-draft.corrupt-")) {
					unreadableDrafts.push({
						sessionId: name,
						fileName,
						reason: "Previously archived unreadable draft file.",
					});
					continue;
				}
				try {
					const raw = readBoundedFileNoFollow(full, MAX_DRAFT_FILE_BYTES).toString("utf8");
					const parsed: unknown = JSON.parse(raw);
					if (!isJsonObject(parsed)) throw new Error("Draft file is not a JSON object.");
					const body = parseComposerContent(parsed);
					if (!hasDraftContent(body)) continue;
					const slotMatch = /^ui-draft\.([a-z0-9-]+)\.json$/.exec(fileName);
					const slot = slotMatch?.[1] ?? "main";
					const version = typeof parsed["version"] === "number" && Number.isSafeInteger(parsed["version"])
						? parsed["version"]
						: null;
					drafts.push({
						source: "session",
						sessionId: name,
						sessionTitle,
						slot,
						version,
						text: body.text,
						imageNames: body.images.map((img) => img.name),
						commentCount: body.comments.length,
						fileNames: (body.files ?? []).map((f) => f.name),
					});
				} catch (error) {
					unreadableDrafts.push({
						sessionId: name,
						fileName,
						reason: sanitizeConfigError(error instanceof Error ? error.message : String(error)),
					});
				}
			}
		}
	}

	// Also include any pending follow-up drafts persisted in desktop workspace state.
	const stateObj = readJsonObjectNoFollow(ctx.stateFile);
	if (stateObj && Array.isArray(stateObj["drafts"])) {
		for (const rawItem of stateObj["drafts"]) {
			if (!isJsonObject(rawItem)) continue;
			const sessionId = typeof rawItem["sessionId"] === "string" ? rawItem["sessionId"] : "";
			const text = typeof rawItem["text"] === "string" ? rawItem["text"] : "";
			if (!sessionId || !text.trim()) continue;
			let imageNames: string[] = [];
			let commentCount = 0;
			let fileNames: string[] = [];
			if (rawItem["content"]) {
				try {
					const parsed = parseComposerContent(rawItem["content"]);
					imageNames = parsed.images.map((img) => img.name);
					commentCount = parsed.comments.length;
					fileNames = (parsed.files ?? []).map((f) => f.name);
				} catch {
					// Preserve plain text even if structured content metadata was older.
				}
			}
			drafts.push({
				source: "pending-followup",
				sessionId,
				sessionTitle: sessionId,
				slot: "pending",
				version: null,
				text,
				imageNames,
				commentCount,
				fileNames,
			});
		}
	}

	return {
		exportedAt: new Date().toISOString(),
		formatVersion: 1,
		homeDir: ctx.homeDir,
		drafts,
		unreadableDrafts,
	};
}

export function buildWorkspaceDataSnapshot(ctx: WorkspaceDataContext): WorkspaceDataSnapshot {
	const scanned = scanAllSessionRefs(ctx);
	const wsRoot = workspacesRootDir(ctx.homeDir);
	const workspaces: WorkspaceOwnershipEntry[] = [];

	if (existsSync(wsRoot)) {
		let rootOk = false;
		try {
			const st = lstatSync(wsRoot);
			rootOk = !st.isSymbolicLink() && st.isDirectory();
		} catch {
			rootOk = false;
		}
		if (rootOk) {
			let names: string[] = [];
			try {
				names = readdirSync(wsRoot).sort();
			} catch {
				names = [];
			}
			for (const name of names) {
				const full = join(wsRoot, name);
				let st;
				try {
					st = lstatSync(full);
				} catch {
					continue;
				}
				if (st.isSymbolicLink() || !st.isDirectory()) continue;
				const canonical = canonicalOrResolved(full);
				const inv = inventoryDirectory(full);
				const owners = matchWorkspaceOwners(full, canonical, scanned.all);
				const anyRunning = owners.some((o) => o.running || o.externalLocked);
				const hasRunningTerminal = ctx.hasRunningTerminalInDir(canonical);
				const linkedWorktree = isLinkedWorktreeDir(full);
				const hasTrashOwner = owners.some((o) => o.trash);
				const uncertaintyReason = ownershipUncertaintyReasonForWorkspace(name, scanned.uncertainties);

				let moveBlockedReason: string | null = null;
				if (anyRunning) {
					moveBlockedReason = "A conversation is currently active in this workspace.";
				} else if (hasRunningTerminal) {
					moveBlockedReason = "Close terminals running in this workspace before moving it.";
				} else if (linkedWorktree) {
					moveBlockedReason = "This folder is a linked Git worktree. Manage its location in Git instead.";
				} else if (owners.length > 1 || hasTrashOwner) {
					moveBlockedReason = "This workspace is shared with another conversation or Trash entry. Copy it instead so other sessions keep their files.";
				} else if (uncertaintyReason) {
					moveBlockedReason = uncertaintyReason;
				}

				let cleanBlockedReason: string | null = null;
				if (owners.length > 0) {
					cleanBlockedReason = "Still referenced by active, archived, forked, or trashed sessions. Permanently delete those sessions before cleaning up.";
				} else if (uncertaintyReason) {
					cleanBlockedReason = uncertaintyReason;
				} else if (hasRunningTerminal) {
					cleanBlockedReason = "Close terminals in this workspace before removing it.";
				}

				workspaces.push({
					id: name,
					path: full,
					bytes: inv.bytes,
					files: inv.files,
					partial: inv.partial,
					updatedAt: inv.updatedAt,
					owners,
					ownershipUncertain: uncertaintyReason !== null,
					hasRunningTerminal,
					linkedWorktree,
					canCopy: !anyRunning,
					canMove: moveBlockedReason === null,
					moveBlockedReason,
					canClean: cleanBlockedReason === null,
					cleanBlockedReason,
				});
			}
		}
	}

	const draftsBundle = buildDraftExportBundle(ctx);
	const configs: ConfigHealthEntry[] = [
		inspectSettingsConfig(ctx.homeDir),
		inspectDesktopStateConfig(ctx.stateFile),
	];
	const unownedWorkspacesCount = workspaces.filter((ws) => ws.owners.length === 0 && !ws.ownershipUncertain).length;
	const diskFreeBytes = readDiskFreeBytes(ctx.homeDir);
	const gitAvailable = isGitInPath();
	const uptimeSeconds = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
	const runningSessionsCount = ctx.runningSessionsCount();
	const runningTerminalsCount = ctx.runningTerminalsCount();

	const summaryLines = [
		`FreeHandTS Diagnostics`,
		`Version: ${ctx.appVersion} (Node ${process.version}, ${process.platform})`,
		`PID: ${process.pid} | Uptime: ${uptimeSeconds}s`,
		`Home: ${ctx.homeDir}`,
		`Disk free: ${diskFreeBytes === null ? "unknown" : formatBytes(diskFreeBytes)}`,
		`Git in PATH: ${gitAvailable ? "yes" : "no"}`,
		`Sessions: ${scanned.activeCount} active, ${scanned.archivedCount} archived, ${scanned.trashCount} in Trash`,
		`Workspaces: ${workspaces.length} total (${unownedWorkspacesCount} unowned)`,
		`Drafts: ${draftsBundle.drafts.length} saved (${draftsBundle.unreadableDrafts.length} unreadable)`,
		`Active runtime: ${runningSessionsCount} running sessions, ${runningTerminalsCount} running terminals`,
		...configs.map((cfg) => `Config [${cfg.target}]: ${cfg.status}${cfg.error ? ` (${cfg.error})` : ""}`),
		...scanned.uncertainties.map((u) => `Ownership warning [${u.scope}]: ${u.reason}`),
	];

	const health: WorkspaceDataHealth = {
		appVersion: ctx.appVersion,
		nodeVersion: process.version,
		platform: process.platform,
		pid: process.pid,
		uptimeSeconds,
		homeDir: ctx.homeDir,
		stateFile: ctx.stateFile,
		workspacesRoot: wsRoot,
		diskFreeBytes,
		gitAvailable,
		sessionsCount: scanned.activeCount,
		archivedCount: scanned.archivedCount,
		trashCount: scanned.trashCount,
		workspacesCount: workspaces.length,
		unownedWorkspacesCount,
		draftsCount: draftsBundle.drafts.length,
		unreadableDraftsCount: draftsBundle.unreadableDrafts.length,
		runningSessionsCount,
		runningTerminalsCount,
		configs,
		ownershipWarnings: scanned.uncertainties.map((u) => u.reason),
		diagnostics: [...diagnosticLog],
		copyableSummary: summaryLines.join("\n"),
	};

	return { workspaces, health };
}

function validateDestinationPath(options: {
	readonly rawDestination: unknown;
	readonly homeDir: string;
	readonly canonicalSource: string;
	readonly canonicalWorkspacesRoot: string;
}): string {
	const { rawDestination, homeDir, canonicalSource, canonicalWorkspacesRoot } = options;
	if (typeof rawDestination !== "string" || !rawDestination.trim() || rawDestination.includes("\0")) {
		throw new Error("Choose an absolute destination path.");
	}
	const trimmed = rawDestination.trim();
	const expanded = trimmed === "~" || trimmed.startsWith("~/")
		? join(homedir(), trimmed.slice(2))
		: trimmed;
	if (!isAbsolute(expanded)) {
		throw new Error("Choose an absolute destination path.");
	}
	const resolved = resolve(expanded);
	const leaf = basename(resolved);
	const rawParent = dirname(resolved);
	if (!leaf || leaf === "." || leaf === ".." || rawParent === resolved) {
		throw new Error("Choose a valid new destination folder name.");
	}
	if (!existsSync(rawParent)) {
		throw new Error("The destination's parent folder does not exist.");
	}
	const parentStat = lstatSync(rawParent);
	const canonicalParent = realpathSync(rawParent);
	if (parentStat.isSymbolicLink() ? !lstatSync(canonicalParent).isDirectory() : !parentStat.isDirectory()) {
		throw new Error("The destination's parent path is not a directory.");
	}
	const target = join(canonicalParent, leaf);

	// Refuse if destination ALREADY exists (including files, folders, or dangling symlinks).
	try {
		lstatSync(target);
		throw new Error("The destination already exists. Choose a new name; nothing was overwritten.");
	} catch (error) {
		const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
		if (code !== "ENOENT") throw error;
	}

	// Refuse self, nested inside source, or ancestor of source.
	if (target === canonicalSource || isSameOrChildPath(target, canonicalSource) || isSameOrChildPath(canonicalSource, target)) {
		throw new Error("Choose a destination outside the source workspace.");
	}

	// Refuse writing inside FreeHandTS's internal workspaces, sessions, or trash folders.
	const canonicalSessions = canonicalOrResolved(sessionsRootDir(homeDir));
	const canonicalTrash = canonicalOrResolved(trashRootDir(homeDir));
	for (const protectedRoot of [canonicalWorkspacesRoot, canonicalSessions, canonicalTrash]) {
		if (isSameOrChildPath(target, protectedRoot)) {
			throw new Error("Choose a destination outside FreeHandTS's internal data folders.");
		}
	}

	return target;
}

const MAC_DITTO_BIN = "/usr/bin/ditto";
const MAC_XATTR_BIN = "/usr/bin/xattr";
const MAC_LS_BIN = "/bin/ls";
const MAC_MOUNT_BIN = "/sbin/mount";
const MAC_SUPPORTED_CROSS_VOLUME_FS = new Set(["apfs", "hfs"]);

function copyRegularFileNoFollowExclusive(srcFile: string, dstFile: string): void {
	const srcFd = openSync(srcFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const srcStat = fstatSync(srcFd, { bigint: true });
		if (!srcStat.isFile()) throw new Error("Source entry is not a regular file.");
		const dstFd = openSync(dstFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, Number(srcStat.mode & 0o777n));
		try {
			const buf = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
			let offset = 0;
			for (;;) {
				const n = readSync(srcFd, buf, 0, buf.length, offset);
				if (n === 0) break;
				writeFileSync(dstFd, n === buf.length ? buf : buf.subarray(0, n));
				offset += n;
			}
		} finally {
			closeSync(dstFd);
		}
	} finally {
		closeSync(srcFd);
	}
}

function hashRegularFileNoFollow(filePath: string): {
	readonly bytes: bigint;
	readonly sha256: string;
	readonly stat: BigIntStats;
} {
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isFile()) throw new Error("Path is not a regular file.");
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
		let offset = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, offset);
			if (n === 0) break;
			hash.update(n === buf.length ? buf : buf.subarray(0, n));
			offset += n;
		}
		return { bytes: BigInt(offset), sha256: hash.digest("hex"), stat };
	} finally {
		closeSync(fd);
	}
}

function removeOwnedDirectoryForce(dirPath: string): void {
	try {
		rmSync(dirPath, { recursive: true, force: true });
		return;
	} catch {
		// Fall back to restoring owner rwx permissions on directories so read-only subtrees can be removed.
	}
	const makeWritable = (cur: string, depth: number): void => {
		if (depth > MOVE_DEPTH_CAP) return;
		let st: BigIntStats;
		try {
			st = lstatSync(cur, { bigint: true });
		} catch {
			return;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) return;
		try {
			chmodSync(cur, Number((st.mode & 0o777n) | 0o700n));
		} catch {
			// Best effort before retry.
		}
		let names: string[];
		try {
			names = readdirSync(cur);
		} catch {
			return;
		}
		for (const name of names) {
			makeWritable(join(cur, name), depth + 1);
		}
	};
	makeWritable(dirPath, 0);
	rmSync(dirPath, { recursive: true, force: true });
}

interface AuditedMoveEntry {
	readonly kind: "dir" | "file" | "symlink";
	readonly dev: bigint;
	readonly ino: bigint;
	readonly nlink: bigint;
	readonly mode: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly sha256?: string;
	readonly linkTarget?: string;
	readonly xattrs: ReadonlyMap<string, string>;
	readonly acls: string;
}

interface AuditedMoveTree {
	readonly totalEntries: number;
	readonly regularFiles: number;
	readonly manifest: Map<string, AuditedMoveEntry>;
	readonly hardlinkGroups: ReadonlyMap<string, readonly string[]>;
}

function isExecutableFile(binPath: string): boolean {
	try {
		accessSync(binPath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function detectMacDestinationFsType(canonicalTargetParent: string): string | null {
	if (!isExecutableFile(MAC_MOUNT_BIN)) return null;
	try {
		const raw = execFileSync(MAC_MOUNT_BIN, [], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
		let bestMountLen = -1;
		let bestFsType: string | null = null;
		for (const line of raw.split("\n")) {
			const match = /^.+? on (.+) \(([^()]+)\)$/.exec(line);
			if (!match) continue;
			const rawMount = match[1]!;
			const fsType = match[2]!.split(",")[0]?.trim().toLowerCase() ?? "";
			if (!fsType) continue;
			const canonicalMount = canonicalOrResolved(rawMount);
			if (isSameOrChildPath(canonicalTargetParent, canonicalMount) && canonicalMount.length > bestMountLen) {
				bestMountLen = canonicalMount.length;
				bestFsType = fsType;
			}
		}
		return bestFsType;
	} catch {
		return null;
	}
}

function crossVolumeUnsupportedError(reason: string): Error {
	return new Error(
		`Cannot move this workspace across volumes because ${reason}. Your original workspace was left intact. Use Copy to project… to export files, or open the workspace folder in your system file manager to move it manually.`,
	);
}

function assertNativeCrossVolumeMoveSupported(canonicalTargetParent: string, hooks?: PromoteWorkspaceHooks): void {
	const platform = hooks?.platformOverride ?? process.platform;
	if (platform !== "darwin") {
		throw crossVolumeUnsupportedError(
			`cross-volume metadata verification (extended attributes, hardlinks, ACLs, exact modes, and timestamps) is not supported on ${platform}`,
		);
	}
	if (!isExecutableFile(MAC_DITTO_BIN) || !isExecutableFile(MAC_XATTR_BIN) || !isExecutableFile(MAC_LS_BIN)) {
		throw crossVolumeUnsupportedError("required macOS native preservation tools (/usr/bin/ditto, /usr/bin/xattr, /bin/ls) are unavailable");
	}
	const fsType = hooks && "destinationFsTypeOverride" in hooks
		? hooks.destinationFsTypeOverride ?? null
		: detectMacDestinationFsType(canonicalTargetParent);
	if (!fsType || !MAC_SUPPORTED_CROSS_VOLUME_FS.has(fsType.toLowerCase())) {
		const label = fsType ? `destination filesystem "${fsType}"` : "an unidentified destination filesystem";
		throw crossVolumeUnsupportedError(`${label} cannot be verified to preserve macOS extended attributes, resource forks, hardlinks, ACLs, exact permissions, and timestamps`);
	}
}

function readMacEntryXattrs(fullPath: string): Map<string, string> {
	const namesRaw = execFileSync(MAC_XATTR_BIN, ["-s", "--", fullPath], {
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
	});
	const names = namesRaw
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.sort();
	const xattrs = new Map<string, string>();
	for (const attrName of names) {
		const hexRaw = execFileSync(MAC_XATTR_BIN, ["-s", "-px", attrName, "--", fullPath], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		const normalizedHex = hexRaw.replace(/\s+/g, "").toLowerCase();
		const digest = createHash("sha256").update(normalizedHex).digest("hex");
		xattrs.set(attrName, digest);
	}
	return xattrs;
}

function readMacEntryAcls(fullPath: string, linkTarget?: string): string {
	const raw = execFileSync(MAC_LS_BIN, ["-led", "--", fullPath], {
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
	});
	const lines = raw.split("\n");
	const extraHeaderLines = (fullPath.split("\n").length - 1) + (linkTarget ? linkTarget.split("\n").length - 1 : 0);
	return lines
		.slice(1 + extraHeaderLines)
		.map((line) => line.trim())
		.filter((line) => /^\d+:/.test(line))
		.join("\n");
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
	if (a.size !== b.size) return false;
	for (const [k, v] of a) {
		if (b.get(k) !== v) return false;
	}
	return true;
}

function sourceChangedError(detail: string): Error {
	return new Error(
		`Source workspace changed while moving across volumes (${detail}). Aborted before removing the original so late writes are preserved; the incomplete destination copy was cleaned up.`,
	);
}

function preservationFailedError(detail: string): Error {
	return new Error(
		`Cross-volume move could not verify full preservation (${detail}). Aborted before removing the original workspace and cleaned up the destination copy. Use Copy to project… or open the workspace folder in your system file manager instead.`,
	);
}

function claimExclusiveDestination(target: string, mode = 0o700): void {
	try {
		mkdirSync(target, { mode });
	} catch (error) {
		const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
		if (code === "EEXIST") {
			throw new Error("The destination already exists. Choose a new name; nothing was overwritten.");
		}
		throw error;
	}
}

function auditWorkspaceTreeForMove(rootDir: string, checkExternalHardlinks: boolean): AuditedMoveTree {
	const rootStat = lstatSync(rootDir, { bigint: true });
	const rootDev = rootStat.dev;
	let totalEntries = 0;
	let regularFiles = 0;
	const manifest = new Map<string, AuditedMoveEntry>();
	const inodePaths = new Map<string, string[]>();

	const walk = (curDir: string, relBase: string, depth: number): void => {
		if (depth > MOVE_DEPTH_CAP) {
			throw new Error("Workspace directory nesting is too deep to move safely across volumes.");
		}
		const entries = readdirSync(curDir).sort();
		for (const name of entries) {
			const full = join(curDir, name);
			const rel = relBase ? `${relBase}/${name}` : name;
			const st = lstatSync(full, { bigint: true });
			if (st.dev !== rootDev) {
				throw new Error(
					`Cannot move workspace across volumes because "${rel}" is on a different mounted volume. Remove or unmount it first; the source workspace was left intact.`,
				);
			}
			if (st.isSymbolicLink()) {
				const linkTarget = readlinkSync(full);
				manifest.set(rel, {
					kind: "symlink",
					dev: st.dev,
					ino: st.ino,
					nlink: st.nlink,
					mode: st.mode & 0o7777n,
					size: st.size,
					mtimeNs: st.mtimeNs,
					ctimeNs: st.ctimeNs,
					linkTarget,
					xattrs: readMacEntryXattrs(full),
					acls: readMacEntryAcls(full, linkTarget),
				});
				totalEntries += 1;
			} else if (st.isDirectory()) {
				manifest.set(rel, {
					kind: "dir",
					dev: st.dev,
					ino: st.ino,
					nlink: st.nlink,
					mode: st.mode & 0o7777n,
					size: st.size,
					mtimeNs: st.mtimeNs,
					ctimeNs: st.ctimeNs,
					xattrs: readMacEntryXattrs(full),
					acls: readMacEntryAcls(full),
				});
				totalEntries += 1;
				walk(full, rel, depth + 1);
			} else if (st.isFile()) {
				const hashed = hashRegularFileNoFollow(full);
				if (
					hashed.stat.dev !== st.dev
					|| hashed.stat.ino !== st.ino
					|| hashed.stat.size !== st.size
					|| hashed.stat.mtimeNs !== st.mtimeNs
					|| hashed.stat.ctimeNs !== st.ctimeNs
					|| hashed.bytes !== st.size
				) {
					throw sourceChangedError(`file "${rel}" changed while auditing`);
				}
				const inodeKey = `${st.dev}:${st.ino}`;
				const group = inodePaths.get(inodeKey);
				if (group) group.push(rel);
				else inodePaths.set(inodeKey, [rel]);

				manifest.set(rel, {
					kind: "file",
					dev: st.dev,
					ino: st.ino,
					nlink: st.nlink,
					mode: st.mode & 0o7777n,
					size: st.size,
					mtimeNs: st.mtimeNs,
					ctimeNs: st.ctimeNs,
					sha256: hashed.sha256,
					xattrs: readMacEntryXattrs(full),
					acls: readMacEntryAcls(full),
				});
				totalEntries += 1;
				regularFiles += 1;
			} else {
				throw new Error(
					`Cannot move workspace across volumes because "${rel}" is a special filesystem node (FIFO, socket, or device). Remove or relocate it first; the source workspace was left intact.`,
				);
			}
		}
	};

	walk(rootDir, "", 0);

	const hardlinkGroups = new Map<string, readonly string[]>();
	for (const [inodeKey, paths] of inodePaths) {
		const sortedPaths = [...paths].sort();
		if (checkExternalHardlinks) {
			const first = manifest.get(sortedPaths[0]!)!;
			if (first.nlink > BigInt(sortedPaths.length)) {
				throw crossVolumeUnsupportedError(
					`file "${sortedPaths[0]!}" has hardlinks outside this workspace that cannot be preserved across volumes`,
				);
			}
		}
		if (sortedPaths.length > 1) {
			hardlinkGroups.set(inodeKey, sortedPaths);
		}
	}

	return { totalEntries, regularFiles, manifest, hardlinkGroups };
}

function verifySourceStableAndDestinationPreserved(
	srcDir: string,
	dstDir: string,
	preflight: AuditedMoveTree,
): void {
	const postSrc = auditWorkspaceTreeForMove(srcDir, true);

	// 1. Verify source did not change between pre-flight audit and post-copy verification.
	for (const rel of postSrc.manifest.keys()) {
		if (!preflight.manifest.has(rel)) {
			throw sourceChangedError(`new entry "${rel}" was written after copy started`);
		}
	}
	if (postSrc.manifest.size !== preflight.manifest.size) {
		throw sourceChangedError("entry count changed while copying");
	}
	for (const [rel, expected] of preflight.manifest) {
		const cur = postSrc.manifest.get(rel);
		if (!cur) throw sourceChangedError(`"${rel}" was removed while copying`);
		if (
			cur.kind !== expected.kind
			|| cur.dev !== expected.dev
			|| cur.ino !== expected.ino
			|| cur.nlink !== expected.nlink
			|| cur.mode !== expected.mode
			|| cur.size !== expected.size
			|| cur.mtimeNs !== expected.mtimeNs
			|| cur.ctimeNs !== expected.ctimeNs
			|| cur.sha256 !== expected.sha256
			|| cur.linkTarget !== expected.linkTarget
			|| !mapsEqual(cur.xattrs, expected.xattrs)
			|| cur.acls !== expected.acls
		) {
			throw sourceChangedError(`"${rel}" was modified while copying`);
		}
	}

	// 2. Verify destination tree matches source completely: entries, bytes, symlinks, modes, timestamps, hardlinks, xattrs/resource forks, ACLs.
	const dstAudit = auditWorkspaceTreeForMove(dstDir, false);
	for (const rel of dstAudit.manifest.keys()) {
		if (!preflight.manifest.has(rel)) {
			throw preservationFailedError(`unexpected extra destination entry "${rel}" was created`);
		}
	}
	if (dstAudit.manifest.size !== preflight.manifest.size) {
		throw preservationFailedError("destination entry count does not match source");
	}

	const srcInodeToDstInode = new Map<string, string>();
	const dstInodeToSrcInode = new Map<string, string>();

	for (const [rel, expected] of preflight.manifest) {
		const dst = dstAudit.manifest.get(rel);
		if (!dst) throw preservationFailedError(`destination entry "${rel}" is missing`);
		if (dst.kind !== expected.kind) {
			throw preservationFailedError(`"${rel}" changed type at destination`);
		}
		if (dst.mode !== expected.mode) {
			throw preservationFailedError(`"${rel}" permissions changed (${expected.mode.toString(8)} -> ${dst.mode.toString(8)})`);
		}
		if (expected.kind === "file" || expected.kind === "dir") {
			if (dst.mtimeNs !== expected.mtimeNs) {
				throw preservationFailedError(`"${rel}" modification timestamp was not preserved`);
			}
		}
		if (expected.kind === "file") {
			if (dst.size !== expected.size || dst.sha256 !== expected.sha256) {
				throw preservationFailedError(`"${rel}" file content does not match source`);
			}
			const srcKey = `${expected.dev}:${expected.ino}`;
			const dstKey = `${dst.dev}:${dst.ino}`;
			const prevDst = srcInodeToDstInode.get(srcKey);
			if (prevDst !== undefined && prevDst !== dstKey) {
				throw preservationFailedError(`hardlink relationship for "${rel}" was broken`);
			}
			const prevSrc = dstInodeToSrcInode.get(dstKey);
			if (prevSrc !== undefined && prevSrc !== srcKey) {
				throw preservationFailedError(`distinct source files collided into the same destination inode at "${rel}"`);
			}
			srcInodeToDstInode.set(srcKey, dstKey);
			dstInodeToSrcInode.set(dstKey, srcKey);
		} else if (expected.kind === "symlink") {
			if (dst.linkTarget !== expected.linkTarget) {
				throw preservationFailedError(`symlink target for "${rel}" was not preserved verbatim`);
			}
		}
		if (!mapsEqual(dst.xattrs, expected.xattrs)) {
			throw preservationFailedError(`extended attributes or resource fork on "${rel}" were not preserved`);
		}
		if (dst.acls !== expected.acls) {
			throw preservationFailedError(`ACL entries on "${rel}" were not preserved`);
		}
	}

	// Verify exact hardlink counts for every intra-workspace hardlink group.
	for (const group of preflight.hardlinkGroups.values()) {
		const expectedCount = BigInt(group.length);
		for (const rel of group) {
			const dst = dstAudit.manifest.get(rel)!;
			if (dst.nlink !== expectedCount) {
				throw preservationFailedError(`hardlink link count on "${rel}" was not preserved`);
			}
		}
	}
}

function assertMoveOwnershipAndRuntimeSafe(
	ctx: WorkspaceDataContext,
	ws: ReturnType<typeof resolveWorkspaceDir>,
	phase: "preflight" | "post-copy",
): readonly WorkspaceOwnerRef[] {
	const scanned = scanAllSessionRefs(ctx);
	const owners = matchWorkspaceOwners(ws.rawPath, ws.canonicalPath, scanned.all);
	const suffix = phase === "post-copy"
		? " Move aborted before removing the original workspace; the incomplete destination copy was cleaned up."
		: "";
	if (owners.some((o) => o.running || o.externalLocked)) {
		throw new Error(`A session is currently working in this workspace. Wait for it to finish first.${suffix}`);
	}
	if (ctx.hasRunningTerminalInDir(ws.canonicalPath)) {
		throw new Error(`Close terminals in this working folder before moving it.${suffix}`);
	}
	if (isLinkedWorktreeDir(ws.rawPath)) {
		throw new Error(`This is a linked worktree. Manage its location in Git instead.${suffix}`);
	}
	if (owners.length > 1 || owners.some((o) => o.trash)) {
		throw new Error(`This workspace is shared with another conversation or Trash entry. Copy it instead, so the other conversation keeps its files.${suffix}`);
	}
	const uncertainty = ownershipUncertaintyReasonForWorkspace(ws.id, scanned.uncertainties);
	if (uncertainty) {
		throw new Error(`${uncertainty}${suffix}`);
	}
	return owners;
}

function copyWorkspaceTreeSafe(
	srcDir: string,
	dstDir: string,
	canonicalSrcRoot: string,
	hooks?: PromoteWorkspaceHooks,
): { readonly copiedFiles: number; readonly skippedSymlinks: number } {
	hooks?.onBeforeClaimTarget?.(dstDir);
	claimExclusiveDestination(dstDir);
	let copiedFiles = 0;
	let skippedSymlinks = 0;

	try {
		const walk = (curSrc: string, curDst: string, relBase: string, depth: number): void => {
			if (depth > INVENTORY_DEPTH_CAP) {
				throw new Error("Workspace directory nesting is too deep to copy safely.");
			}
			const entries = readdirSync(curSrc).sort();
			for (const name of entries) {
				if (name === ".git") continue;
				const srcEntry = join(curSrc, name);
				const dstEntry = join(curDst, name);
				const rel = relBase ? `${relBase}/${name}` : name;
				hooks?.onCopyEntry?.(rel);
				const st = lstatSync(srcEntry);
				if (st.isSymbolicLink()) {
					// Never follow symlinks when exporting/copying a workspace tree.
					skippedSymlinks += 1;
					continue;
				}
				const realEntry = realpathSync(srcEntry);
				if (!isSameOrChildPath(realEntry, canonicalSrcRoot)) {
					skippedSymlinks += 1;
					continue;
				}
				if (st.isDirectory()) {
					mkdirSync(dstEntry);
					walk(srcEntry, dstEntry, rel, depth + 1);
				} else if (st.isFile()) {
					copyRegularFileNoFollowExclusive(srcEntry, dstEntry);
					copiedFiles += 1;
				}
			}
		};

		walk(srcDir, dstDir, "", 0);
		return { copiedFiles, skippedSymlinks };
	} catch (error) {
		// Clean up only the destination directory we exclusively created; leave source intact.
		rmSync(dstDir, { recursive: true, force: true });
		throw error;
	}
}

export function promoteWorkspace(
	ctx: WorkspaceDataContext,
	request: PromoteWorkspaceRequest,
	hooks?: PromoteWorkspaceHooks,
): PromoteWorkspaceResult {
	if (request.mode !== "copy" && request.mode !== "move") {
		throw new Error("Choose either copy or move.");
	}
	const ws = resolveWorkspaceDir(ctx.homeDir, request.workspaceId);
	const scanned = scanAllSessionRefs(ctx);
	const owners = matchWorkspaceOwners(ws.rawPath, ws.canonicalPath, scanned.all);

	if (owners.some((o) => o.running || o.externalLocked)) {
		throw new Error("A session is currently working in this workspace. Wait for it to finish first.");
	}

	const target = validateDestinationPath({
		rawDestination: request.destination,
		homeDir: ctx.homeDir,
		canonicalSource: ws.canonicalPath,
		canonicalWorkspacesRoot: ws.canonicalRoot,
	});

	if (request.mode === "move") {
		if (request.confirm !== true) {
			throw new Error("Confirm moving the files; the original conversation remains unchanged.");
		}
		let finalOwners = assertMoveOwnershipAndRuntimeSafe(ctx, ws, "preflight");

		const srcMode = lstatSync(ws.rawPath).mode & 0o777;
		const doRename = hooks?.renameDir ?? ((src: string, dst: string) => renameSync(src, dst));
		let copiedFiles = 0;
		const claim: { state: "none" | "empty" | "populated" | "released" } = { state: "none" };

		// On POSIX, atomically claim the destination via mkdir(2) before rename(2) so we can never
		// replace a concurrently created target; rename(2) atomically replaces our empty placeholder dir.
		// On Windows, renameSync fails if target exists, so claim only if falling back to EXDEV copy.
		if (process.platform !== "win32") {
			hooks?.onBeforeClaimTarget?.(target);
			claimExclusiveDestination(target, srcMode | 0o700);
			claim.state = "empty";
		} else {
			hooks?.onBeforeClaimTarget?.(target);
		}

		try {
			try {
				const inv = inventoryDirectory(ws.rawPath);
				doRename(ws.rawPath, target);
				claim.state = "released"; // target now holds the moved source directory
				copiedFiles = inv.files;
			} catch (error) {
				const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
				if (code !== "EXDEV") {
					if (process.platform === "win32" && (code === "EEXIST" || code === "EPERM") && existsSync(target)) {
						throw new Error("The destination already exists. Choose a new name; nothing was overwritten.");
					}
					throw error;
				}

				// Cross-volume move: refuse BEFORE copying or deleting if host/destination cannot verify full metadata preservation.
				assertNativeCrossVolumeMoveSupported(dirname(target), hooks);

				// Pre-flight audit records full metadata/hashes/hardlinks/xattrs/ACLs and refuses special nodes or external hardlinks.
				const audit = auditWorkspaceTreeForMove(ws.rawPath, true);
				if (claim.state === "none") {
					claimExclusiveDestination(target, srcMode | 0o700);
					claim.state = "empty";
				}
				claim.state = "populated";
				const doNativeCopy = hooks?.copyCrossVolumeNative ?? ((src: string, dst: string) => {
					execFileSync(MAC_DITTO_BIN, ["-X", "--rsrc", "--extattr", "--acl", "--qtn", "--", src, dst], {
						stdio: "pipe",
						maxBuffer: 16 * 1024 * 1024,
					});
				});
				doNativeCopy(ws.rawPath, target);
				hooks?.onAfterCrossVolumeCopy?.(ws.rawPath, target);

				// Re-verify ownership/runtime safety AND full source stability + destination metadata/content preservation BEFORE deleting source.
				finalOwners = assertMoveOwnershipAndRuntimeSafe(ctx, ws, "post-copy");
				verifySourceStableAndDestinationPreserved(ws.rawPath, target, audit);

				try {
					chmodSync(target, srcMode);
				} catch {
					// Best effort for root destination permissions.
				}
				claim.state = "released"; // verified identical copy, metadata, and stable ownership; safe to remove source
				copiedFiles = audit.regularFiles;
				removeOwnedDirectoryForce(ws.rawPath);
			}
		} catch (error) {
			// Clean up ONLY our own exclusively claimed destination; never delete a pre-existing target or source.
			if (claim.state === "empty") {
				try {
					rmdirSync(target);
				} catch {
					// Ignore if already absent or non-empty.
				}
			} else if (claim.state === "populated") {
				removeOwnedDirectoryForce(target);
			}
			const detail = error instanceof Error ? error.message : String(error);
			recordWorkspaceDataDiagnostic("workspace-move-refused", `Move aborted for ${ws.id}: ${detail}`);
			throw error;
		}

		if (finalOwners.length === 1) {
			mkdirSync(ws.rawPath, { recursive: true });
		}
		recordWorkspaceDataDiagnostic("workspace-move", `Moved workspace ${ws.id} to ${target}`);
		return {
			workspaceId: ws.id,
			mode: "move",
			destination: target,
			originalKept: false,
			copiedFiles,
			skippedSymlinks: 0,
			needsTrust: true,
		};
	}

	const copied = copyWorkspaceTreeSafe(ws.rawPath, target, ws.canonicalPath, hooks);
	recordWorkspaceDataDiagnostic("workspace-copy", `Copied workspace ${ws.id} to ${target} (${copied.copiedFiles} files)`);
	return {
		workspaceId: ws.id,
		mode: "copy",
		destination: target,
		originalKept: true,
		copiedFiles: copied.copiedFiles,
		skippedSymlinks: copied.skippedSymlinks,
		needsTrust: true,
	};
}

export function cleanupWorkspace(ctx: WorkspaceDataContext, request: CleanupWorkspaceRequest): CleanupWorkspaceResult {
	const ws = resolveWorkspaceDir(ctx.homeDir, request.workspaceId);
	if (request.confirm !== ws.id) {
		throw new Error("Type the workspace ID to confirm removal.");
	}
	const scanned = scanAllSessionRefs(ctx);
	const owners = matchWorkspaceOwners(ws.rawPath, ws.canonicalPath, scanned.all);
	if (owners.length > 0) {
		throw new Error("This workspace is still owned by sessions (including archived, forked, or Trash entries). Permanently remove them first.");
	}
	const uncertainty = ownershipUncertaintyReasonForWorkspace(ws.id, scanned.uncertainties);
	if (uncertainty) {
		throw new Error(uncertainty);
	}
	if (ctx.hasRunningTerminalInDir(ws.canonicalPath)) {
		throw new Error("Close terminals in this workspace before removing it.");
	}
	const workspacesRoot = workspacesRootDir(ctx.homeDir);
	safeRemove(workspacesRoot, join(workspacesRoot, ws.id));
	recordWorkspaceDataDiagnostic("workspace-cleanup", `Removed unowned workspace ${ws.id}`);
	return {
		workspaceId: ws.id,
		removedPath: ws.rawPath,
	};
}

export function repairCorruptConfig(ctx: WorkspaceDataContext, request: RepairConfigRequest): RepairConfigResult {
	if (request.confirm !== true) {
		throw new Error("Confirm backing up and repairing the invalid configuration file.");
	}
	if (request.target !== "settings" && request.target !== "desktopState") {
		throw new Error("Unknown configuration target.");
	}
	const entry = request.target === "settings"
		? inspectSettingsConfig(ctx.homeDir)
		: inspectDesktopStateConfig(ctx.stateFile);

	if (entry.status !== "corrupt" || !entry.canRepair) {
		throw new Error("Only an invalid regular configuration file can be repaired here.");
	}

	const sourcePath = entry.path;
	const sourceStat = lstatSync(sourcePath);
	if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
		throw new Error("Refusing to repair a symlink or non-regular file.");
	}
	const originalSize = sourceStat.size;
	const stem = request.target === "settings" ? "config" : "workspace";
	const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	const backupPath = join(dirname(sourcePath), `${stem}.recovery-${stamp}.json`);
	if (existsSync(backupPath)) {
		throw new Error("Backup path already exists; retry repair.");
	}

	// Step 1: Move corrupt file to backup path untouched and verify backup exists with original size.
	renameSync(sourcePath, backupPath);
	const backupStat = lstatSync(backupPath);
	if (!backupStat.isFile() || backupStat.size !== originalSize) {
		throw new Error("Backup verification failed before resetting configuration.");
	}

	// Step 2: Atomically write clean default JSON after backup is safely in place.
	const tmp = `${sourcePath}.${randomUUID()}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, "{}\n", "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, sourcePath);
	} finally {
		rmSync(tmp, { force: true });
	}

	recordWorkspaceDataDiagnostic("config-repair", `Backed up corrupt ${stem}.json to ${basename(backupPath)} and reset to {}`);
	return {
		target: request.target,
		backupPath,
		repairedPath: sourcePath,
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
