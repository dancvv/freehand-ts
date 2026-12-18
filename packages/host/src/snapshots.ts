import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	type BigIntStats,
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { ensurePrivateHome, freehandHome, isJsonObject, withFileLock } from "@freehandts/core";

import { resolveSystemGitBinary } from "./linked-worktree.js";
import { readRegularFileSlice } from "./session-log.js";
import {
	checkWithinRoot,
	disposeRegisteredPendingCleanup,
	getVaultWrapperOnlyCleanupId,
	inspectNativeDirectoryIdentity,
	OutsideRootError,
	type PersistedSafeWriteCleanup,
	probeDirectoryCaseInsensitive,
	retrySafeWriteCleanup,
	SafeWriteAbortCleanupError,
	safeRemove,
	safeWriteBytes,
} from "./safepath.js";

const execFileAsync = promisify(execFile);
const SNAPSHOT_TIMEOUT_MS = 30_000;
const MAX_FILE_BYTES = 1024 * 1024;
const ALWAYS_LEFT_OUT = [
	"node_modules/",
	".venv/",
	"venv/",
	"__pycache__/",
	"*.pyc",
	".mypy_cache/",
	".pytest_cache/",
	".ruff_cache/",
	".tox/",
	".DS_Store",
];

// Git for Windows maps this spelling to NUL in its own file APIs.
const GIT_NULL_DEVICE = "/dev/null";
const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", "advice.addEmbeddedRepo=false", "-c", `core.hooksPath=${GIT_NULL_DEVICE}`] as const;
const GIT_IDENTITY_ARGS = [
	"-c",
	"user.name=freehandts",
	"-c",
	"user.email=freehandts@localhost",
	"-c",
	"commit.gpgsign=false",
] as const;

export interface SnapshotErrorOptions {
	readonly cause?: unknown;
	readonly pendingCleanupPath?: string;
	readonly cleanupError?: Error;
}

export class SnapshotError extends Error {
	public readonly pendingCleanupPath?: string;
	public readonly cleanupError?: Error;

	public constructor(message: string, options?: SnapshotErrorOptions) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SnapshotError";
		if (options?.pendingCleanupPath !== undefined) {
			this.pendingCleanupPath = options.pendingCleanupPath;
		}
		if (options?.cleanupError !== undefined) {
			this.cleanupError = options.cleanupError;
		}
	}
}

export class SnapshotTimeout extends SnapshotError {
	public constructor(message: string) {
		super(message);
		this.name = "SnapshotTimeout";
	}
}

export class SnapshotConflict extends SnapshotError {
	public readonly paths: readonly string[];

	public constructor(paths: readonly string[], message?: string) {
		const shown =
			paths.slice(0, 10).join(", ") +
			(paths.length > 10 ? ` and ${paths.length - 10} more` : "");
		super(
			message ??
				`${shown} changed after the agent edited ${paths.length > 1 ? "them" : "it"}, in the same places. Nothing was restored, so those changes are kept.`,
		);
		this.name = "SnapshotConflict";
		this.paths = [...paths];
	}
}

export class SnapshotStalePreviewError extends SnapshotError {
	public readonly paths: readonly string[];

	public constructor(paths: readonly string[]) {
		const detail = paths.length > 0
			? ` (${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ` and ${paths.length - 10} more` : ""})`
			: "";
		super(`Files changed since the preview was loaded${detail}. Refresh the preview before overwriting.`);
		this.name = "SnapshotStalePreviewError";
		this.paths = [...paths];
	}
}

export interface SnapshotCaseRename {
	readonly path?: string;
	readonly from: string;
	readonly to: string;
}

export interface SnapshotCheckpoint {
	commit: string;
	label: string;
	time: number;
	owner?: string;
	end?: string;
	end_time?: number;
	hadBash?: boolean;
	nestedRepoAdded?: boolean;
	workdir?: string;
	caseMismatches?: Record<string, string>;
	caseRenames?: SnapshotCaseRename[];
}

export interface SnapshotFileStat {
	readonly path: string;
	readonly status: string;
	readonly binary: boolean;
	readonly added: number;
	readonly deleted: number;
	readonly kept?: boolean;
	readonly conflict?: boolean;
}

export interface SnapshotRestoreFileStat extends SnapshotFileStat {
	readonly kept: boolean;
	readonly conflict: boolean;
}

export interface SnapshotRestorePreview {
	readonly files: readonly SnapshotRestoreFileStat[];
	readonly conflicts: readonly string[];
	readonly token: string;
}

export interface OverwrittenBackup {
	readonly commit: string;
	readonly baseCommit?: string;
	readonly paths: readonly string[];
	readonly backupCases?: Readonly<Record<string, string>>;
	readonly baseCases?: Readonly<Record<string, string>>;
}

export interface SnapshotDiffResult {
	readonly commit: string;
	readonly to: string;
	readonly files: readonly SnapshotFileStat[];
	readonly patch: string;
	readonly cut: boolean;
}

function isCheckpoint(entry: unknown): entry is SnapshotCheckpoint {
	if (!isJsonObject(entry)) return false;
	const validHash = (value: unknown) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
	const validCaseMismatches = (value: unknown) =>
		value === undefined ||
		(isJsonObject(value) && Object.values(value).every((v) => typeof v === "string"));
	const validCaseRenames = (value: unknown) =>
		value === undefined ||
		(Array.isArray(value) &&
			value.every(
				(item) =>
					isJsonObject(item) &&
					(item["path"] === undefined || typeof item["path"] === "string") &&
					typeof item["from"] === "string" &&
					typeof item["to"] === "string",
			));
	return validHash(entry["commit"]) && typeof entry["time"] === "number" && typeof entry["label"] === "string"
		&& (entry["owner"] === undefined || typeof entry["owner"] === "string")
		&& (entry["end"] === undefined || validHash(entry["end"]))
		&& (entry["end_time"] === undefined || typeof entry["end_time"] === "number")
		&& (entry["workdir"] === undefined || typeof entry["workdir"] === "string")
		&& (entry["hadBash"] === undefined || typeof entry["hadBash"] === "boolean")
		&& (entry["nestedRepoAdded"] === undefined || typeof entry["nestedRepoAdded"] === "boolean")
		&& validCaseMismatches(entry["caseMismatches"])
		&& validCaseRenames(entry["caseRenames"]);
}

function readCheckpoints(file: string): SnapshotCheckpoint[] {
	if (!existsSync(file)) return [];
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (Array.isArray(value) && value.every(isCheckpoint)) return value;
	} catch { /* Keep an unreadable index rather than overwrite the turn history. */ }
	throw new SnapshotError(`Cannot read the snapshot index at ${file}. Existing checkpoints were kept.`);
}

function cleanGitEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined && !k.startsWith("GIT_")) {
			out[k] = v;
		}
	}
	return { ...out, GIT_CONFIG_GLOBAL: GIT_NULL_DEVICE, GIT_CONFIG_NOSYSTEM: "1", ...extra };
}

function escapeGitignoreLiteral(filePath: string): string {
	let out = "";
	for (const ch of filePath) {
		if ("*?[]\\!#".includes(ch)) out += `\\${ch}`;
		else out += ch;
	}
	return out.endsWith(" ") ? `${out.slice(0, -1)}\\ ` : out;
}

function nativeRealpath(target: string): string {
	return typeof realpathSync.native === "function" ? realpathSync.native(target) : realpathSync(target);
}

/**
 * Resolves a physical filesystem path WITHOUT lexically collapsing `..` across symlinks
 * (unlike `path.resolve`, which turns `A/link/../target` into `A/target` instead of `B/target`).
 */
function physicalPath(rawPath: string): string {
	const anchored = isAbsolute(rawPath) ? rawPath : `${process.cwd()}${sep}${rawPath}`;
	// First ask the OS directly so existing symlinks + `..` resolve in exact kernel order.
	try {
		return nativeRealpath(anchored);
	} catch {
		// Fall through to component-by-component resolution for not-yet-created paths.
	}
	const isWin = process.platform === "win32";
	const splitRe = isWin ? /[\\/]+/ : /\/+/;
	const rootPrefix = anchored.match(/^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/]|\/)/)?.[0] ?? "";
	const tail = anchored.slice(rootPrefix.length);
	const parts = tail.split(splitRe).filter((p) => p.length > 0 && p !== ".");
	let current = rootPrefix || sep;
	try {
		current = nativeRealpath(current);
	} catch {
		// Keep lexical root if unavailable.
	}
	for (const part of parts) {
		if (part === "..") {
			current = dirname(current);
			try {
				current = nativeRealpath(current);
			} catch {
				// Keep lexical parent if unavailable.
			}
			continue;
		}
		const next = join(current, part);
		try {
			current = nativeRealpath(next);
		} catch {
			current = next;
		}
	}
	return current;
}

function sameExistingLstatInode(left: string, right: string): boolean | null {
	try {
		const a = lstatSync(left, { bigint: true });
		const b = lstatSync(right, { bigint: true });
		return a.dev === b.dev && a.ino === b.ino;
	} catch {
		return null;
	}
}

function sameExistingInode(left: string, right: string): boolean | null {
	try {
		const a = statSync(left, { bigint: true });
		const b = statSync(right, { bigint: true });
		return a.dev === b.dev && a.ino === b.ino;
	} catch {
		return null;
	}
}

function swapCase(name: string): string {
	let out = "";
	for (let i = 0; i < name.length; i += 1) {
		const code = name.charCodeAt(i);
		if (code >= 0x41 && code <= 0x5a) {
			out += String.fromCharCode(code + 0x20);
		} else if (code >= 0x61 && code <= 0x7a) {
			out += String.fromCharCode(code - 0x20);
		} else {
			out += name[i]!;
		}
	}
	return out;
}

/**
 * Whether names in `folder` ignore case (e.g. macOS APFS/HFS+, Windows, or a Windows drive in WSL).
 * Checks up to 200 entries by looking up each entry under its case-swapped name, falling back to `folder` itself.
 */
export function ignoresCase(folder: string): boolean {
	const folderSt = statSync(folder, { bigint: true, throwIfNoEntry: false });
	if (!folderSt || !folderSt.isDirectory()) {
		return false;
	}
	let entries: string[];
	try {
		entries = readdirSync(folder).slice(0, 200).map((name) => join(folder, name));
	} catch {
		return false;
	}
	const isLinuxHost = process.platform === "linux" || existsSync("/proc/self/fd");
	const parentSt = lstatSync(dirname(folder), { bigint: true, throwIfNoEntry: false });
	const canCheckFolderInParent =
		!isLinuxHost &&
		Boolean(parentSt && !parentSt.isSymbolicLink() && parentSt.isDirectory() && parentSt.dev === folderSt.dev);
	const candidates = canCheckFolderInParent ? [...entries, folder] : entries;
	for (const candidate of candidates) {
		const base = basename(candidate);
		const swapped = swapCase(base);
		if (swapped === base) continue;
		let own: ReturnType<typeof lstatSync>;
		try {
			own = lstatSync(candidate, { bigint: true });
		} catch {
			continue;
		}
		try {
			const other = lstatSync(join(dirname(candidate), swapped), { bigint: true });
			if (own.dev === other.dev && own.ino === other.ino) {
				if (own.isDirectory() || own.nlink === 1n) return true;
				continue;
			}
		} catch {}
		const again = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
		if (again && again.dev === own.dev && again.ino === own.ino) return false;
	}
	return probeDirectoryCaseInsensitive(folder);
}

function writeAtomicExclusiveUtf8(targetPath: string, content: string): void {
	const temp = `${targetPath}.${randomUUID()}.tmp`;
	const fd = openSync(
		temp,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
		0o600,
	);
	let fdOpen = true;
	let renamed = false;
	try {
		writeFileSync(fd, content, "utf8");
		closeSync(fd);
		fdOpen = false;
		renameSync(temp, targetPath);
		renamed = true;
	} finally {
		if (fdOpen) {
			try {
				closeSync(fd);
			} catch {
				// Already closed.
			}
		}
		if (!renamed) {
			try {
				unlinkSync(temp);
			} catch {
				// Already renamed or removed.
			}
		}
	}
}

// Git treats a nested checkout as a gitlink. Its files and index are separate
// even when two linked worktrees share the same Git object store.
export function workspacesOverlap(leftPath: string, rightPath: string): boolean {
	const left = physicalPath(leftPath);
	const right = physicalPath(rightPath);
	if (left === right) return true;
	const exactSame = sameExistingInode(left, right);
	if (exactSame === true) return true;

	let cmpLeft = left;
	let cmpRight = right;
	// Only fold case for non-existent path tails when the existing physical ancestor is actually case-insensitive.
	if (exactSame === null) {
		const probeDir = existsSync(left) ? left : existsSync(right) ? right : existsSync(dirname(left)) ? dirname(left) : dirname(right);
		if (existsSync(probeDir) && ignoresCase(probeDir)) {
			cmpLeft = left.toLowerCase();
			cmpRight = right.toLowerCase();
		}
	}

	const [parentCmp, childCmp, parentPhys] =
		cmpLeft.length < cmpRight.length ? [cmpLeft, cmpRight, left] : [cmpRight, cmpLeft, right];
	const rel = relative(parentCmp, childCmp);
	if (!rel) return true;
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
	let dir = parentPhys;
	for (const component of rel.split(sep)) {
		dir = join(dir, component);
		if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return false;
	}
	return true;
}

type FileChange = readonly [status: string, path: string];

interface TreeEntry {
	readonly mode: string;
	readonly oid: string;
}

type PlannedContent = TreeEntry | Uint8Array | null;
type PlanKind = "restore" | "kept" | "conflict";

interface PlanStep {
	readonly path: string;
	readonly how: PlanKind;
	readonly result: PlannedContent;
	readonly source: string;
	readonly sourcePath?: string;
	readonly removeDiskPath?: string;
	readonly targetCase?: string;
}

interface RestorePlan {
	readonly nowTree: string;
	readonly current: ReadonlyMap<string, TreeEntry>;
	readonly currentTreePath: ReadonlyMap<string, string>;
	readonly currentDiskCase: ReadonlyMap<string, string | null>;
	readonly steps: readonly PlanStep[];
	readonly token: string;
}

function isTreeEntry(value: PlannedContent): value is TreeEntry {
	return value !== null && !(value instanceof Uint8Array);
}

function sameTreeEntry(a: TreeEntry | null, b: TreeEntry | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.mode === b.mode && a.oid === b.oid;
}

function samePlannedContent(a: PlannedContent, b: PlannedContent): boolean {
	if (a === b) return true;
	if (a === null || b === null) return false;
	if (a instanceof Uint8Array && b instanceof Uint8Array) {
		return Buffer.compare(a, b) === 0;
	}
	if (isTreeEntry(a) && isTreeEntry(b)) {
		return a.mode === b.mode && a.oid === b.oid;
	}
	return false;
}

/** Matches changes_since / diff semantics: A (file exists now and will be deleted), D (absent now and will be restored), M. */
function statusForPlan(now: TreeEntry | null, result: PlannedContent): string {
	if (now === null) return "D";
	if (result === null) return "A";
	return "M";
}

function computeLineCounts(oldBytes: Uint8Array, newBytes: Uint8Array): { readonly added: number; readonly deleted: number } {
	const tmp = mkdtempSync(join(tmpdir(), "freehand-counts-"));
	try {
		const oldFile = join(tmp, "old");
		const newFile = join(tmp, "new");
		writeFileSync(oldFile, oldBytes);
		writeFileSync(newFile, newBytes);
		const res = spawnSync(
			resolveSystemGitBinary(),
			[...SAFE_GIT_ARGS, "diff", "--no-index", "--numstat", "--", oldFile, newFile],
			{
				env: cleanGitEnv(),
				encoding: "utf8",
				timeout: SNAPSHOT_TIMEOUT_MS,
				maxBuffer: 4 * 1024 * 1024,
			},
		);
		if (res.error || (res.status !== 0 && res.status !== 1)) {
			return { added: 0, deleted: 0 };
		}
		const first = res.stdout.trim().split(/\r?\n/, 1)[0] ?? "";
		const [addedRaw, deletedRaw] = first.split("\t");
		return {
			added: addedRaw && /^\d+$/.test(addedRaw) ? Number(addedRaw) : 0,
			deleted: deletedRaw && /^\d+$/.test(deletedRaw) ? Number(deletedRaw) : 0,
		};
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

function checkRestorePaths(workdir: string, changes: readonly FileChange[]): void {
	const checked = new Set<string>();
	const additions = new Set(changes.filter(([status]) => status === "A").map(([, path]) => join(workdir, path)));
	const checkDirectory = (directory: string) => {
		if (checked.has(directory)) return;
		if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false })) {
			throw new SnapshotError(`Cannot restore files: nested Git repository at ${relative(workdir, directory)}. No files were changed; checkpoints were kept.`);
		}
		checked.add(directory);
	};
	try {
		for (const [status, path] of changes) {
			const target = join(workdir, path);
			const relTarget = relative(workdir, resolve(target));
			if (
				!relTarget ||
				relTarget === ".." ||
				relTarget.startsWith(`..${sep}`) ||
				isAbsolute(relTarget) ||
				path.split("/").some((part) => part === "" || part === "." || part === "..")
			) {
				throw new SnapshotError(`Cannot restore files: ${path} lies outside ${workdir}. No files were changed; checkpoints were kept.`);
			}
			let directory = workdir;
			for (const component of path.split("/").slice(0, -1)) {
				directory = join(directory, component);
				if (checked.has(directory)) continue;
				const entry = lstatSync(directory, { throwIfNoEntry: false });
				if (!entry?.isDirectory()) {
					// A directory may have become a file or symlink. Its old children
					// can be checked out after this plan removes the replacement.
					if (entry?.isSymbolicLink() && (!additions.has(directory) || status === "A")) {
						throw new SnapshotError(`Cannot restore ${path} through a symbolic link. No files were changed; checkpoints were kept.`);
					}
					if (entry && !entry.isSymbolicLink() && !additions.has(directory)) {
						throw new SnapshotError(`Cannot restore ${path}: ${relative(workdir, directory)} is outside the restore plan. No files were changed; checkpoints were kept.`);
					}
					break;
				}
				checkDirectory(directory);
			}
			if (directory !== workdir && !checked.has(directory)) continue;
			// Directory replacements can erase untracked repositories several levels down.
			// Never follow a symlink when inspecting the tree to be removed.
			const pending = lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ? [target] : [];
			while (pending.length) {
				const directory = pending.pop()!;
				checkDirectory(directory);
				for (const child of readdirSync(directory, { withFileTypes: true })) {
					const childPath = join(directory, child.name);
					if (child.isDirectory()) pending.push(childPath);
					else if (!additions.has(childPath)) {
						throw new SnapshotError(`Cannot replace ${path}: ${relative(workdir, childPath)} is outside the restore plan. No files were changed; checkpoints were kept.`);
					}
				}
			}
		}
	} catch (error) {
		if (error instanceof SnapshotError) throw error;
		throw new SnapshotError(`Cannot check restore paths: ${error instanceof Error ? error.message : String(error)}. No files were changed; checkpoints were kept.`);
	}
}

function storePath(path: string, homeDir: string): string {
	const key = createHash("sha256").update(path).digest("hex").slice(0, 16);
	return join(homeDir, "snapshots", `${basename(path) || "root"}-${key}`);
}

export function snapshotStoreForWorkdir(workdir: string, homeDir: string = freehandHome()): string {
	return storePath(physicalPath(workdir), homeDir);
}

function hasCheckpoint(
	repo: string,
	commit: string,
	gitBin: string = resolveSystemGitBinary(),
	timeoutMs: number = SNAPSHOT_TIMEOUT_MS,
): boolean {
	if (!existsSync(join(repo, "HEAD"))) return false;
	try {
		execFileSync(gitBin, [...SAFE_GIT_ARGS, `--git-dir=${repo}`, "cat-file", "-e", `${commit}^{commit}`],
			{ stdio: "ignore", env: cleanGitEnv(), timeout: timeoutMs });
		return true;
	} catch (err) {
		const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
		const killed = err && typeof err === "object" && "killed" in err ? (err as { killed?: unknown }).killed : undefined;
		const signal = err && typeof err === "object" && "signal" in err ? (err as { signal?: unknown }).signal : undefined;
		if (code === "ETIMEDOUT" || (killed === true && signal === "SIGTERM")) {
			const secs = Math.max(1, Math.round(timeoutMs / 1000));
			throw new SnapshotTimeout(`snapshot took longer than ${secs}s (too many files?)`);
		}
		return false;
	}
}

const PENDING_CLEANUP_EXCLUDE_START = "# --- pending-safe-write-cleanups-start ---";
const PENDING_CLEANUP_EXCLUDE_END = "# --- pending-safe-write-cleanups-end ---";

interface PersistedSnapshotCleanupRecord {
	readonly relPath: string;
	readonly txRelPath: string | null;
	readonly entryName: string;
	readonly txName: string | null;
	readonly markerOnly?: boolean;
	readonly parentDev?: string;
	readonly parentIno?: string;
	readonly txParentDev?: string;
	readonly txParentIno?: string;
	readonly winParentId?: string;
	readonly txWinParentId?: string;
	readonly winEntryId?: string | null;
	readonly winTxEntryId?: string | null;
	readonly entryDev?: string | null;
	readonly entryIno?: string | null;
	readonly txEntryDev?: string | null;
	readonly txEntryIno?: string | null;
}

function isTxOnlyRemainingCleanupError(err: unknown): boolean {
	return Boolean(
		err &&
			typeof err === "object" &&
			"txOnlyRemaining" in err &&
			(err as { txOnlyRemaining?: unknown }).txOnlyRemaining === true,
	);
}

function isPersistedSnapshotCleanupRecord(value: unknown): value is PersistedSnapshotCleanupRecord {
	if (!isJsonObject(value)) return false;
	return (
		typeof value["relPath"] === "string" &&
		value["relPath"].length > 0 &&
		(value["txRelPath"] === null || typeof value["txRelPath"] === "string") &&
		typeof value["entryName"] === "string" &&
		value["entryName"].length > 0 &&
		(value["txName"] === null || typeof value["txName"] === "string")
	);
}

export class Snapshots {
	public readonly gitDir: string;
	public readonly indexPath: string;
	private readonly overwrittenPath: string;
	private readonly sharedStore: string;
	private readonly homeDir: string;
	private readonly customGitBin: string | undefined;
	private readonly timeoutMs: number;
	private readonly lockTimeoutMs: number;
	private permanentDisabled = false;
	private consecutiveTimeouts = 0;
	private repoLockHeld = 0;
	private ignoreCase: boolean | null = null;
	private cachedProjectExclusion: {
		readonly dotGitStamp: string;
		readonly kind: "standalone" | "subdir" | "root";
		readonly excludeSource: string | null;
		readonly anchorPath: string | null;
		excludeStamp: string;
	} | null = null;
	public readonly workdir: string;
	public disabledReason: string | null = null;

	public constructor(options: {
		readonly sessionDir: string;
		readonly workdir: string;
		readonly homeDir?: string;
		readonly gitBin?: string;
		readonly timeoutMs?: number;
		readonly lockTimeoutMs?: number;
	}) {
		const session = physicalPath(options.sessionDir);
		const home = options.homeDir ?? freehandHome();
		this.homeDir = home;
		this.customGitBin = options.gitBin;
		this.timeoutMs = options.timeoutMs ?? SNAPSHOT_TIMEOUT_MS;
		this.lockTimeoutMs = options.lockTimeoutMs ?? 15_000;
		this.workdir = physicalPath(options.workdir);
		this.sharedStore = storePath(this.workdir, home);
		this.indexPath = join(session, "snapshots.json");
		this.overwrittenPath = join(session, ".state", "snapshot-overwritten.json");
		const own = join(session, "snapshots.git");
		this.gitDir = existsSync(join(own, "HEAD")) ? own : this.previousStore(options.workdir, home);
		if (this.workdir === physicalPath(homedir()) || dirname(this.workdir) === this.workdir) {
			this.disabledReason = `undo is off when working directly in ${this.workdir}`;
			this.permanentDisabled = true;
		}
	}

	public get overwritten(): OverwrittenBackup | null {
		return this.readOverwritten();
	}

	private overwrittenRefName(): string {
		const owner = basename(dirname(this.indexPath)).replace(/[^A-Za-z0-9._-]/g, "_") || "session";
		return `refs/freehand/overwritten/${owner}`;
	}

	private readOverwritten(): OverwrittenBackup | null {
		if (!existsSync(this.overwrittenPath)) return null;
		try {
			const raw: unknown = JSON.parse(readFileSync(this.overwrittenPath, "utf8"));
			if (!isJsonObject(raw)) return null;
			const commit = raw["commit"];
			const baseCommitRaw = raw["baseCommit"];
			const paths = raw["paths"];
			const workdir = raw["workdir"];
			const hashRe = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
			if (typeof commit !== "string" || !hashRe.test(commit)) return null;
			if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p): p is string => typeof p === "string" && p.length > 0)) {
				return null;
			}
			if (typeof workdir === "string" && workdir !== this.workdir) return null;
			const baseCommit = typeof baseCommitRaw === "string" && hashRe.test(baseCommitRaw) ? baseCommitRaw : undefined;
			const parseCaseRecord = (value: unknown): Record<string, string> | undefined => {
				if (!isJsonObject(value)) return undefined;
				const out: Record<string, string> = {};
				for (const [k, v] of Object.entries(value)) {
					if (typeof v === "string" && v.length > 0) out[k] = v;
				}
				return Object.keys(out).length > 0 ? out : undefined;
			};
			const backupCases = parseCaseRecord(raw["backupCases"]);
			const baseCases = parseCaseRecord(raw["baseCases"]);
			return {
				commit,
				...(baseCommit ? { baseCommit } : {}),
				paths: [...paths],
				...(backupCases ? { backupCases } : {}),
				...(baseCases ? { baseCases } : {}),
			};
		} catch {
			return null;
		}
	}

	private setOverwritten(backup: OverwrittenBackup | null): void {
		if (!backup || backup.paths.length === 0) {
			rmSync(this.overwrittenPath, { force: true });
			if (existsSync(join(this.gitDir, "HEAD"))) {
				try {
					this.runGit(["update-ref", "-d", this.overwrittenRefName()]);
				} catch {
					/* Ref may not exist. */
				}
			}
			return;
		}
		mkdirSync(dirname(this.overwrittenPath), { recursive: true });
		writeAtomicExclusiveUtf8(
			this.overwrittenPath,
			`${JSON.stringify({
				commit: backup.commit,
				...(backup.baseCommit ? { baseCommit: backup.baseCommit } : {}),
				paths: [...backup.paths],
				...(backup.backupCases && Object.keys(backup.backupCases).length > 0 ? { backupCases: backup.backupCases } : {}),
				...(backup.baseCases && Object.keys(backup.baseCases).length > 0 ? { baseCases: backup.baseCases } : {}),
				workdir: this.workdir,
			}, null, 1)}\n`,
		);
	}

	private createCommitFromTree(treeSha: string, message: string, parentCommit?: string): string {
		const args = ["commit-tree", treeSha, "-m", message];
		if (parentCommit) {
			args.push("-p", parentCommit);
		} else {
			try {
				const head = this.runGit(["rev-parse", "--verify", "HEAD"]).trim();
				if (head) args.push("-p", head);
			} catch {
				/* Root commit is valid if HEAD is absent. */
			}
		}
		return this.runGit(args).trim();
	}

	private createBackupCommit(treeSha: string, message: string, parentCommit?: string): string {
		const commit = this.createCommitFromTree(treeSha, message, parentCommit);
		try {
			this.runGit(["update-ref", this.overwrittenRefName(), commit]);
		} catch {
			/* Commit still exists in the object store even if ref update fails. */
		}
		return commit;
	}

	private previousStore(workdir: string, home: string): string {
		if (!existsSync(this.indexPath)) return this.sharedStore;
		let first: string | undefined;
		try {
			first = this.entries()[0]?.commit;
		} catch (error) {
			if (!(error instanceof SnapshotError)) throw error;
			this.disabledReason = error.message;
			return this.sharedStore;
		}
		if (!first) return this.sharedStore;
		// Old TS stores used the path spelling in the session config, including symlinks.
		const paths = new Set([resolve(workdir)]);
		const cfgPath = join(dirname(this.indexPath), "config.json");
		if (existsSync(cfgPath)) {
			const cfg: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
			if (isJsonObject(cfg) && typeof cfg["workdir"] === "string") paths.add(resolve(cfg["workdir"]));
		}
		if ((paths.size === 1 && paths.has(this.workdir)) || hasCheckpoint(this.sharedStore, first)) return this.sharedStore;
		for (const path of paths) {
			const repo = storePath(path, home);
			if (path !== this.workdir && physicalPath(path) === this.workdir && hasCheckpoint(repo, first)) return repo;
		}
		return this.sharedStore;
	}

	private get gitBin(): string {
		return this.customGitBin ?? resolveSystemGitBinary();
	}

	private isCaseInsensitive(): boolean {
		if (this.ignoreCase === null) {
			this.ignoreCase = ignoresCase(this.workdir);
		}
		return this.ignoreCase;
	}

	private clearStaleIndexLock(): void {
		if (this.repoLockHeld <= 0) return;
		try {
			rmSync(join(this.gitDir, "index.lock"), { force: true });
		} catch {
			// Best-effort cleanup while freehand.lock is exclusively held.
		}
	}

	private buildGitArgs(args: readonly string[]): string[] {
		// Pass core.ignorecase=true when the work tree ignores case (e.g. macOS, Windows, or Windows drive in WSL),
		// even if the snapshot repository itself sits on a case-sensitive filesystem or had core.ignorecase=false.
		const caseArgs = this.isCaseInsensitive() ? (["-c", "core.ignorecase=true"] as const) : ([] as const);
		return [
			...SAFE_GIT_ARGS,
			...caseArgs,
			`--git-dir=${this.gitDir}`,
			`--work-tree=${this.workdir}`,
			...GIT_IDENTITY_ARGS,
			...args,
		];
	}

	private mapGitError(err: unknown): never {
		const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
		const killed = err && typeof err === "object" && "killed" in err ? (err as { killed?: unknown }).killed : undefined;
		const signal = err && typeof err === "object" && "signal" in err ? (err as { signal?: unknown }).signal : undefined;
		if (code === "ENOENT") {
			this.permanentDisabled = true;
			throw new SnapshotError("git is not installed");
		}
		if (code === "ETIMEDOUT" || (killed === true && signal === "SIGTERM")) {
			this.clearStaleIndexLock();
			const secs = Math.max(1, Math.round(this.timeoutMs / 1000));
			throw new SnapshotTimeout(`snapshot took longer than ${secs}s (too many files?)`);
		}
		const msg =
			err && typeof err === "object" && "stderr" in err
				? String((err as { stderr?: unknown }).stderr ?? "")
				: err instanceof Error
					? err.message
					: String(err);
		const errors = msg.split(/\r?\n/).filter((line) => /^(?:error|fatal):/.test(line));
		throw new SnapshotError((errors.length ? errors.join("\n") : msg).trim().slice(0, 500) || "git snapshot command failed");
	}

	private runGit(args: readonly string[], extraEnv?: Readonly<Record<string, string>>): string {
		try {
			return execFileSync(this.gitBin, this.buildGitArgs(args), {
				cwd: this.workdir,
				env: cleanGitEnv(extraEnv),
				encoding: "utf8",
				timeout: this.timeoutMs,
				maxBuffer: 32 * 1024 * 1024,
			});
		} catch (err) {
			return this.mapGitError(err);
		}
	}

	private async runGitAsync(args: readonly string[], extraEnv?: Readonly<Record<string, string>>): Promise<string> {
		try {
			const { stdout } = await execFileAsync(this.gitBin, this.buildGitArgs(args), {
				cwd: this.workdir,
				env: cleanGitEnv(extraEnv),
				encoding: "utf8",
				timeout: this.timeoutMs,
				maxBuffer: 32 * 1024 * 1024,
				windowsHide: true,
			});
			return stdout;
		} catch (err) {
			return this.mapGitError(err);
		}
	}

	private async withRepoLock<T>(fn: () => Promise<T> | T): Promise<T> {
		const lockOpts = { timeoutMs: this.lockTimeoutMs };
		const enter = async (): Promise<T> => {
			this.repoLockHeld += 1;
			try {
				this.clearStaleIndexLock();
				return await fn();
			} finally {
				this.repoLockHeld -= 1;
			}
		};
		return await withFileLock(
			join(this.sharedStore, "freehand.lock"),
			async () => {
				if (this.gitDir === this.sharedStore) return await enter();
				return await withFileLock(join(this.gitDir, "freehand.lock"), enter, lockOpts);
			},
			lockOpts,
		);
	}

	private actualDiskRelPath(relPath: string, dirCache: Map<string, ReadonlyMap<string, string>>): string | null {
		const segments = relPath.split("/");
		let dir = this.workdir;
		const actual: string[] = [];
		for (let i = 0; i < segments.length; i += 1) {
			const seg = segments[i]!;
			let entries = dirCache.get(dir);
			if (!entries) {
				const map = new Map<string, string>();
				try {
					for (const name of readdirSync(dir)) {
						map.set(name.toLowerCase(), name);
					}
				} catch {
					return null;
				}
				entries = map;
				dirCache.set(dir, entries);
			}
			const match = entries.get(seg.toLowerCase());
			if (!match) return null;
			const nextPath = join(dir, match);
			if (i < segments.length - 1) {
				const st = lstatSync(nextPath, { throwIfNoEntry: false });
				if (!st?.isDirectory() || st.isSymbolicLink()) return null;
			}
			actual.push(match);
			dir = nextPath;
		}
		return actual.join("/");
	}

	private captureTrackedCasesFromPaths(paths: readonly string[]): Record<string, string> {
		const out: Record<string, string> = {};
		const dirCache = new Map<string, ReadonlyMap<string, string>>();
		for (const treePath of paths) {
			const actual = this.actualDiskRelPath(treePath, dirCache);
			if (actual && actual !== treePath && actual.toLowerCase() === treePath.toLowerCase()) {
				out[treePath] = actual;
			}
		}
		return out;
	}

	private captureTrackedCases(commit: string): Record<string, string> {
		const paths = this.runGit(["ls-tree", "-r", "--name-only", "-z", commit]).split("\0").filter(Boolean);
		return this.captureTrackedCasesFromPaths(paths);
	}

	private async captureTrackedCasesAsync(commit: string): Promise<Record<string, string>> {
		const paths = (await this.runGitAsync(["ls-tree", "-r", "--name-only", "-z", commit])).split("\0").filter(Boolean);
		return this.captureTrackedCasesFromPaths(paths);
	}

	private detectCaseRenames(commit: string, beforeMismatches?: Readonly<Record<string, string>>): SnapshotCaseRename[] {
		const renames: SnapshotCaseRename[] = [];
		const dirCache = new Map<string, ReadonlyMap<string, string>>();
		const paths = this.runGit(["ls-tree", "-r", "--name-only", "-z", commit]).split("\0").filter(Boolean);
		for (const treePath of paths) {
			const before = beforeMismatches?.[treePath] ?? treePath;
			const after = this.actualDiskRelPath(treePath, dirCache);
			if (after && after !== before && after.toLowerCase() === before.toLowerCase()) {
				renames.push({ path: treePath, from: before, to: after });
			}
		}
		return renames;
	}

	private renameCaseOnly(targetRel: string): boolean {
		const toSegs = targetRel.split("/");
		let changed = false;
		let parent = this.workdir;
		for (let i = 0; i < toSegs.length; i += 1) {
			const toSeg = toSegs[i]!;
			const parentStat = lstatSync(parent, { throwIfNoEntry: false });
			if (!parentStat?.isDirectory() || parentStat.isSymbolicLink()) {
				throw new SnapshotError(`Cannot restore ${targetRel} through a symbolic link. No files were changed; checkpoints were kept.`);
			}
			if (parent !== this.workdir && lstatSync(join(parent, ".git"), { throwIfNoEntry: false })) {
				throw new SnapshotError(`Cannot restore files: nested Git repository at ${relative(this.workdir, parent)}. No files were changed; checkpoints were kept.`);
			}
			let entries: string[];
			try {
				entries = readdirSync(parent);
			} catch {
				return changed;
			}
			const actualSeg = entries.find((name) => name.toLowerCase() === toSeg.toLowerCase());
			if (!actualSeg) return changed;
			const src = join(parent, actualSeg);
			const srcStat = lstatSync(src, { throwIfNoEntry: false });
			if (!srcStat) return changed;
			const isDirSegment = i < toSegs.length - 1;
			if (isDirSegment) {
				if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
					throw new SnapshotError(`Cannot restore ${targetRel} through a symbolic link. No files were changed; checkpoints were kept.`);
				}
				if (lstatSync(join(src, ".git"), { throwIfNoEntry: false })) {
					throw new SnapshotError(`Cannot restore files: nested Git repository at ${relative(this.workdir, src)}. No files were changed; checkpoints were kept.`);
				}
			}
			if (actualSeg !== toSeg) {
				const dst = join(parent, toSeg);
				if (sameExistingLstatInode(src, dst) !== true) return changed;
				try {
					renameSync(src, dst);
				} catch {
					const temp = join(parent, `.freehand-case-${randomUUID().slice(0, 8)}`);
					renameSync(src, temp);
					try {
						renameSync(temp, dst);
					} catch (err) {
						try { renameSync(temp, src); } catch {}
						throw err;
					}
				}
				changed = true;
			}
			parent = join(parent, toSeg);
		}
		return changed;
	}

	private captureDiskCasesForPaths(paths: readonly string[]): Map<string, string | null> {
		const out = new Map<string, string | null>();
		if (!this.isCaseInsensitive()) return out;
		const dirCache = new Map<string, ReadonlyMap<string, string>>();
		for (const p of paths) {
			out.set(p, this.actualDiskRelPath(p, dirCache));
		}
		return out;
	}

	public entries(): SnapshotCheckpoint[] {
		return readCheckpoints(this.indexPath);
	}

	private saveEntries(entries: readonly SnapshotCheckpoint[]): void {
		writeAtomicExclusiveUtf8(this.indexPath, `${JSON.stringify(entries, null, 1)}\n`);
	}

	private ensureRepoInitialized(): void {
		if (existsSync(join(this.gitDir, "HEAD"))) return;
		if (this.gitDir === this.sharedStore) {
			ensurePrivateHome(this.homeDir);
		}
		mkdirSync(this.gitDir, { recursive: true });
		this.runGit(["init", "-q"]);
		mkdirSync(join(this.gitDir, "info"), { recursive: true });
		appendFileSync(join(this.gitDir, "info", "exclude"), `${ALWAYS_LEFT_OUT.join("\n")}\n`, "utf8");
		writeFileSync(join(this.gitDir, "workdir"), `${this.workdir}\n`, "utf8");
		this.borrowProjectObjects();
	}

	private borrowProjectObjects(): void {
		try {
			const common = execFileSync(resolveSystemGitBinary(), [...SAFE_GIT_ARGS, "rev-parse", "--git-common-dir"], {
				cwd: this.workdir,
				env: cleanGitEnv(),
				encoding: "utf8",
				timeout: 5_000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			if (!common) return;
			const objectsDir = join(resolve(this.workdir, common), "objects");
			if (existsSync(objectsDir) && resolve(objectsDir) !== resolve(join(this.gitDir, "objects"))) {
				const infoDir = join(this.gitDir, "objects", "info");
				mkdirSync(infoDir, { recursive: true });
				writeFileSync(join(infoDir, "alternates"), `${objectsDir}\n`, "utf8");
			}
		} catch {
			// Workdir is not inside a Git repository; standalone objects store is used.
		}
	}

	private appendExclusions(rules: readonly string[]): boolean {
		const path = join(this.gitDir, "info", "exclude");
		const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
		const known = new Set(existing.split(/\r?\n/));
		const missing = [...new Set(rules)].filter(rule => rule && !known.has(rule));
		if (missing.length) {
			appendFileSync(path, `${existing && !existing.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, "utf8");
		}
		return missing.length > 0;
	}

	private static statEntryStamp(st: BigIntStats | undefined): string {
		if (!st) return "-";
		return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
	}

	private hasAncestorDotGit(): boolean {
		let cur = dirname(this.workdir);
		while (true) {
			if (lstatSync(join(cur, ".git"), { throwIfNoEntry: false }) !== undefined) {
				return true;
			}
			const parent = dirname(cur);
			if (parent === cur) return false;
			cur = parent;
		}
	}

	private checkCachedProjectExclusion(dotGitStamp: string): boolean | null {
		const cached = this.cachedProjectExclusion;
		if (!cached || cached.dotGitStamp !== dotGitStamp) return null;
		if (cached.kind === "standalone") {
			return this.hasAncestorDotGit() ? null : false;
		}
		if (!cached.anchorPath || !existsSync(cached.anchorPath)) return null;
		if (cached.kind === "subdir") return true;
		if (cached.excludeSource) {
			const exSt = statSync(cached.excludeSource, { bigint: true, throwIfNoEntry: false });
			const nextStamp = Snapshots.statEntryStamp(exSt);
			if (nextStamp !== cached.excludeStamp) {
				if (exSt?.isFile()) {
					this.appendExclusions(readFileSync(cached.excludeSource, "utf8").split(/\r?\n/));
				}
				cached.excludeStamp = nextStamp;
			}
		}
		return false;
	}

	private recordProjectExclusionOutput(dotGitStamp: string, output: string): boolean {
		const lines = output.replace(/\r?\n$/, "").split(/\r?\n/);
		const prefix = lines[0] ?? "";
		const excludeRel = lines[1] ?? "";
		const gitDirRel = lines[2] ?? "";
		const anchorPath = gitDirRel ? resolve(this.workdir, gitDirRel) : null;
		if (prefix) {
			this.cachedProjectExclusion = {
				dotGitStamp,
				kind: "subdir",
				excludeSource: null,
				anchorPath,
				excludeStamp: "-",
			};
			return true;
		}
		const source = excludeRel ? resolve(this.workdir, excludeRel) : null;
		let excludeStamp = "-";
		if (source) {
			const exSt = statSync(source, { bigint: true, throwIfNoEntry: false });
			excludeStamp = Snapshots.statEntryStamp(exSt);
			if (exSt?.isFile()) {
				this.appendExclusions(readFileSync(source, "utf8").split(/\r?\n/));
			}
		}
		this.cachedProjectExclusion = {
			dotGitStamp,
			kind: "root",
			excludeSource: source,
			anchorPath,
			excludeStamp,
		};
		return false;
	}

	private syncProjectExclusions(): boolean {
		const dotGitStamp = Snapshots.statEntryStamp(
			lstatSync(join(this.workdir, ".git"), { bigint: true, throwIfNoEntry: false }),
		);
		const cached = this.checkCachedProjectExclusion(dotGitStamp);
		if (cached !== null) return cached;
		let output: string;
		try {
			output = execFileSync(
				resolveSystemGitBinary(),
				[...SAFE_GIT_ARGS, "rev-parse", "--show-prefix", "--git-path", "info/exclude", "--git-dir"],
				{
					cwd: this.workdir,
					env: cleanGitEnv(),
					encoding: "utf8",
					timeout: 5_000,
					stdio: ["ignore", "pipe", "ignore"],
				},
			);
		} catch {
			if (dotGitStamp === "-" && !this.hasAncestorDotGit()) {
				this.cachedProjectExclusion = {
					dotGitStamp,
					kind: "standalone",
					excludeSource: null,
					anchorPath: null,
					excludeStamp: "-",
				};
			}
			return false;
		}
		return this.recordProjectExclusionOutput(dotGitStamp, output);
	}

	private async syncProjectExclusionsAsync(): Promise<boolean> {
		const dotGitStamp = Snapshots.statEntryStamp(
			lstatSync(join(this.workdir, ".git"), { bigint: true, throwIfNoEntry: false }),
		);
		const cached = this.checkCachedProjectExclusion(dotGitStamp);
		if (cached !== null) return cached;
		let output: string;
		try {
			const res = await execFileAsync(
				resolveSystemGitBinary(),
				[...SAFE_GIT_ARGS, "rev-parse", "--show-prefix", "--git-path", "info/exclude", "--git-dir"],
				{
					cwd: this.workdir,
					env: cleanGitEnv(),
					encoding: "utf8",
					timeout: 5_000,
					windowsHide: true,
				},
			);
			output = res.stdout;
		} catch {
			if (dotGitStamp === "-" && !this.hasAncestorDotGit()) {
				this.cachedProjectExclusion = {
					dotGitStamp,
					kind: "standalone",
					excludeSource: null,
					anchorPath: null,
					excludeStamp: "-",
				};
			}
			return false;
		}
		return this.recordProjectExclusionOutput(dotGitStamp, output);
	}

	private excludeProjectIgnoredPaths(paths: readonly string[]): Set<string> {
		if (!paths.length) return new Set();
		// When working in a subdirectory, root-relative patterns need Git's original
		// worktree context. Ask Git which visible paths match instead of copying them.
		const result = spawnSync(resolveSystemGitBinary(), [...SAFE_GIT_ARGS, "check-ignore", "--no-index", "--stdin", "-z"], {
			cwd: this.workdir, env: cleanGitEnv(), encoding: "utf8", timeout: 5_000,
			input: `${paths.join("\0")}\0`, maxBuffer: 32 * 1024 * 1024,
		});
		if (result.status !== 0) return new Set();
		const ignored = new Set(result.stdout.split("\0").filter(Boolean));
		this.appendExclusions([...ignored].map(path => `/${escapeGitignoreLiteral(path)}`));
		return ignored;
	}

	/** Git lists untracked checkouts as directories, and the index identifies previously tracked paths. */
	private excludeNestedGitRepos(paths: readonly string[]): boolean {
		const nestedPaths: string[] = [];
		const checked = new Set<string>();
		for (const path of paths) {
			for (let candidate = path.replace(/\/$/, ""); candidate !== "."; candidate = dirname(candidate)) {
				if (checked.has(candidate)) break;
				checked.add(candidate);
				try {
					const directory = join(this.workdir, candidate);
					if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
					const marker = lstatSync(join(directory, ".git"), { throwIfNoEntry: false });
					if (marker?.isDirectory() || marker?.isFile()) {
						nestedPaths.push(candidate);
					}
				} catch {
					// A tracked ancestor may have been replaced with a file.
				}
			}
		}
		return this.appendExclusions(nestedPaths.map(path => `/${escapeGitignoreLiteral(path)}/`));
	}

	private finalizeExcludedUntrackedPaths(rawLsFiles: string, projectSubdir: boolean): boolean {
		let paths = rawLsFiles.split("\0").filter(Boolean);
		if (projectSubdir) {
			const ignored = this.excludeProjectIgnoredPaths(paths.filter(path => path.startsWith("? ")).map(path => path.slice(2)));
			paths = paths.filter(path => !path.startsWith("? ") || !ignored.has(path.slice(2)));
		}
		const nestedRepoAdded = this.excludeNestedGitRepos(paths.map(path => path.slice(2)));
		const big: string[] = [];
		for (const path of paths) {
			if (!path.startsWith("? ")) continue;
			const relPath = path.slice(2);
			if (relPath.endsWith("/")) continue;
			try {
				if (statSync(join(this.workdir, relPath)).size > MAX_FILE_BYTES) {
					big.push(`/${escapeGitignoreLiteral(relPath)}`);
				}
			} catch {
				continue;
			}
		}
		this.appendExclusions(big);
		return nestedRepoAdded;
	}

	private excludeUntrackedFiles(): boolean {
		const projectSubdir = this.syncProjectExclusions();
		const rawLsFiles = this.runGit(["ls-files", "--cached", "--others", "--exclude-standard", "-t", "-z"]);
		return this.finalizeExcludedUntrackedPaths(rawLsFiles, projectSubdir);
	}

	private async excludeUntrackedFilesAsync(): Promise<boolean> {
		const projectSubdir = await this.syncProjectExclusionsAsync();
		const rawLsFiles = await this.runGitAsync(["ls-files", "--cached", "--others", "--exclude-standard", "-t", "-z"]);
		return this.finalizeExcludedUntrackedPaths(rawLsFiles, projectSubdir);
	}

	private get pendingCleanupsPath(): string {
		return join(this.gitDir, "pending-cleanups.json");
	}

	private readPendingCleanupRecords(): PersistedSnapshotCleanupRecord[] {
		if (!existsSync(this.pendingCleanupsPath)) return [];
		try {
			const raw: unknown = JSON.parse(readFileSync(this.pendingCleanupsPath, "utf8"));
			if (!Array.isArray(raw)) return [];
			return raw.filter(isPersistedSnapshotCleanupRecord);
		} catch {
			return [];
		}
	}

	private isVerifiedVaultHoldingOriginal(
		vaultFullPath: string,
		vaultLstat: BigIntStats,
		expOrigDev: string,
		expOrigIno: string,
	): boolean {
		if (vaultLstat.isSymbolicLink() || !vaultLstat.isDirectory()) {
			return false;
		}
		let vfd = -1;
		try {
			vfd = openSync(
				vaultFullPath,
				constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
			);
			const vst = fstatSync(vfd, { bigint: true });
			const myUid = typeof process.geteuid === "function" ? BigInt(process.geteuid()) : vst.uid;
			if (!vst.isDirectory() || vst.dev !== vaultLstat.dev || vst.ino !== vaultLstat.ino || vst.uid !== myUid) {
				return false;
			}
			const listTarget = process.platform === "linux" ? `/proc/self/fd/${vfd}` : vaultFullPath;
			const kids = readdirSync(listTarget).filter((n) => n && n !== "." && n !== "..");
			if (kids.length !== 1) {
				return false;
			}
			const inner = kids[0]!;
			if (!inner.startsWith(".fht-safe-") || !inner.endsWith(".tmp")) {
				return false;
			}
			const innerTarget =
				process.platform === "linux" ? `/proc/self/fd/${vfd}/${inner}` : join(vaultFullPath, inner);
			const ist = lstatSync(innerTarget, { bigint: true, throwIfNoEntry: false });
			if (!ist) {
				return false;
			}
			const postVst = lstatSync(vaultFullPath, { bigint: true, throwIfNoEntry: false });
			if (
				!postVst ||
				postVst.isSymbolicLink() ||
				!postVst.isDirectory() ||
				postVst.dev !== vst.dev ||
				postVst.ino !== vst.ino
			) {
				return false;
			}
			return String(ist.dev) === expOrigDev && String(ist.ino) === expOrigIno;
		} catch {
			return false;
		} finally {
			if (vfd >= 0) {
				try {
					closeSync(vfd);
				} catch {
					// Already closed.
				}
			}
		}
	}

	private isVerifiedPrimaryCleanupEntryAtPath(
		entryFullPath: string,
		est: BigIntStats | undefined,
		rec: PersistedSnapshotCleanupRecord,
	): boolean {
		if (est === undefined) {
			return false;
		}
		if (rec.markerOnly && (est.isSymbolicLink() || !est.isFile())) {
			return false;
		}
		if (!rec.entryDev || !rec.entryIno) {
			return true;
		}
		if (String(est.dev) === rec.entryDev && String(est.ino) === rec.entryIno) {
			return true;
		}
		if (!rec.markerOnly && rec.entryName.startsWith(".fht-vlt-") && rec.entryName.endsWith(".d")) {
			return this.isVerifiedVaultHoldingOriginal(entryFullPath, est, rec.entryDev, rec.entryIno);
		}
		return false;
	}

	private collectVerifiedPendingArtifactRelPaths(rec: PersistedSnapshotCleanupRecord): readonly string[] {
		const out: string[] = [];
		const slashIdx = rec.relPath.lastIndexOf("/");
		const recDir = slashIdx >= 0 ? rec.relPath.slice(0, slashIdx) : "";
		const recParentFull = recDir ? join(this.workdir, ...recDir.split("/")) : this.workdir;
		const recEntryFull = join(this.workdir, ...rec.relPath.split("/"));
		const est = lstatSync(recEntryFull, { bigint: true, throwIfNoEntry: false });
		if (est !== undefined) {
			let parentOk = true;
			if (rec.parentDev && rec.parentIno) {
				const pst = lstatSync(recParentFull, { bigint: true, throwIfNoEntry: false });
				parentOk = Boolean(
					pst &&
						!pst.isSymbolicLink() &&
						pst.isDirectory() &&
						String(pst.dev) === rec.parentDev &&
						String(pst.ino) === rec.parentIno,
				);
			}
			const hasId = Boolean(rec.entryDev && rec.entryIno);
			const verifiedPrimary = hasId
				? this.isVerifiedPrimaryCleanupEntryAtPath(recEntryFull, est, rec)
				: parentOk && (!rec.markerOnly || (!est.isSymbolicLink() && est.isFile()));
			if (parentOk && verifiedPrimary) {
				out.push(rec.relPath);
			}
		}

		if (rec.txName && rec.txRelPath) {
			const txSlash = rec.txRelPath.lastIndexOf("/");
			const txDir = txSlash >= 0 ? rec.txRelPath.slice(0, txSlash) : "";
			const txParentFull = txDir ? join(this.workdir, ...txDir.split("/")) : this.workdir;
			const txFull = join(this.workdir, ...rec.txRelPath.split("/"));
			const tst = lstatSync(txFull, { bigint: true, throwIfNoEntry: false });
			if (tst !== undefined && !tst.isSymbolicLink() && tst.isFile()) {
				const effTxParentDev = rec.txParentDev ?? rec.parentDev;
				const effTxParentIno = rec.txParentIno ?? rec.parentIno;
				let txParentOk = true;
				if (effTxParentDev && effTxParentIno) {
					const tpst = lstatSync(txParentFull, { bigint: true, throwIfNoEntry: false });
					txParentOk = Boolean(
						tpst &&
							!tpst.isSymbolicLink() &&
							tpst.isDirectory() &&
							String(tpst.dev) === effTxParentDev &&
							String(tpst.ino) === effTxParentIno,
					);
				}
				const txIdOk =
					!rec.txEntryDev ||
					!rec.txEntryIno ||
					(String(tst.dev) === rec.txEntryDev && String(tst.ino) === rec.txEntryIno);
				if (txParentOk && txIdOk) {
					out.push(rec.txRelPath);
				}
			}
		}
		return out;
	}

	private writePendingCleanupRecords(records: readonly PersistedSnapshotCleanupRecord[]): void {
		if (records.length === 0) {
			rmSync(this.pendingCleanupsPath, { force: true });
			this.syncPendingCleanupExcludeBlock([]);
			return;
		}
		if (this.gitDir === this.sharedStore) {
			ensurePrivateHome(this.homeDir);
		}
		mkdirSync(this.gitDir, { recursive: true });
		writeAtomicExclusiveUtf8(this.pendingCleanupsPath, `${JSON.stringify(records, null, 1)}\n`);
		const rules: string[] = [];
		for (const rec of records) {
			for (const verifiedRel of this.collectVerifiedPendingArtifactRelPaths(rec)) {
				if (!/[\r\n]/.test(verifiedRel)) {
					rules.push(`/${escapeGitignoreLiteral(verifiedRel)}`);
				}
			}
		}
		this.syncPendingCleanupExcludeBlock(rules);
	}

	private syncPendingCleanupExcludeBlock(rules: readonly string[]): void {
		const infoDir = join(this.gitDir, "info");
		if (!existsSync(join(this.gitDir, "HEAD")) && !existsSync(infoDir) && rules.length === 0) {
			return;
		}
		mkdirSync(infoDir, { recursive: true });
		const excludePath = join(infoDir, "exclude");
		const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
		const lines = existing === "" ? [] : existing.replace(/\r\n/g, "\n").split("\n");
		if (lines.length > 0 && lines.at(-1) === "") {
			lines.pop();
		}
		const kept: string[] = [];
		let insideBlock = false;
		for (const line of lines) {
			if (line === PENDING_CLEANUP_EXCLUDE_START) {
				insideBlock = true;
				continue;
			}
			if (line === PENDING_CLEANUP_EXCLUDE_END) {
				insideBlock = false;
				continue;
			}
			if (!insideBlock) {
				kept.push(line);
			}
		}
		const uniqueRules = [...new Set(rules)].filter(Boolean);
		if (uniqueRules.length > 0) {
			kept.push(PENDING_CLEANUP_EXCLUDE_START, ...uniqueRules, PENDING_CLEANUP_EXCLUDE_END);
		}
		const nextContent = kept.length > 0 ? `${kept.join("\n")}\n` : "";
		if (nextContent === existing) return;
		writeAtomicExclusiveUtf8(excludePath, nextContent);
	}

	private toWorkdirRelPath(targetPath: string, entryName: string): string | null {
		let parentPhys: string;
		try {
			parentPhys = physicalPath(dirname(targetPath));
		} catch {
			parentPhys = resolve(dirname(targetPath));
		}
		const candidate = join(parentPhys, entryName);
		const rel = relative(this.workdir, candidate);
		if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			return null;
		}
		const normalized = rel.split(sep).join("/");
		if (normalized.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
			return null;
		}
		return normalized;
	}

	private pendingCleanupSearchBudget = 65_536;

	private searchWorktreeForPendingCleanup(rec: {
		readonly entryName: string;
		readonly txName: string | null;
		readonly txRelPath?: string | null;
		readonly markerOnly?: boolean;
		readonly parentDev?: string;
		readonly parentIno?: string;
		readonly txParentDev?: string;
		readonly txParentIno?: string;
		readonly entryDev?: string | null;
		readonly entryIno?: string | null;
		readonly txEntryDev?: string | null;
		readonly txEntryIno?: string | null;
	}): {
		readonly status: "completed" | "inconclusive";
		readonly parentRelDir: string | null;
		readonly txParentRelDir: string | null;
		readonly matchedEntry: {
			readonly relPath: string;
			readonly entryName: string;
			readonly parentDev: string;
			readonly parentIno: string;
		} | null;
		readonly matchedTxEntry: {
			readonly relPath: string;
			readonly entryName: string;
			readonly parentDev: string;
			readonly parentIno: string;
		} | null;
		readonly matchedArtifactRelPaths: readonly string[];
	} {
		const rootSt = lstatSync(this.workdir, { bigint: true, throwIfNoEntry: false });
		if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
			return {
				status: "inconclusive",
				parentRelDir: null,
				txParentRelDir: null,
				matchedEntry: null,
				matchedTxEntry: null,
				matchedArtifactRelPaths: [],
			};
		}
		const rootDev = String(rootSt.dev);
		const rootIno = String(rootSt.ino);
		const wantParent = Boolean(rec.parentDev && rec.parentIno);
		const effTxParentDev = rec.txParentDev ?? rec.parentDev;
		const effTxParentIno = rec.txParentIno ?? rec.parentIno;
		const wantTxParent = Boolean(effTxParentDev && effTxParentIno);
		let parentRelDir: string | null =
			wantParent && rootDev === rec.parentDev && rootIno === rec.parentIno ? "" : null;
		let txParentRelDir: string | null =
			wantTxParent && rootDev === effTxParentDev && rootIno === effTxParentIno ? "" : null;
		let matchedEntry: {
			readonly relPath: string;
			readonly entryName: string;
			readonly parentDev: string;
			readonly parentIno: string;
		} | null = null;
		let matchedTxEntry: {
			readonly relPath: string;
			readonly entryName: string;
			readonly parentDev: string;
			readonly parentIno: string;
		} | null = null;
		const matchedArtifactRelPaths = new Set<string>();
		const seenDirs = new Set<string>([`${rootDev}:${rootIno}`]);
		const queue: Array<{
			readonly dirPath: string;
			readonly relDir: string;
			readonly dev: string;
			readonly ino: string;
			readonly dirName?: string;
			readonly parentDev?: string;
			readonly parentIno?: string;
		}> = [{ dirPath: this.workdir, relDir: "", dev: rootDev, ino: rootIno }];
		let visited = 0;
		let exhausted = false;
		let hadReadError = false;
		const budget = Math.max(1, this.pendingCleanupSearchBudget);

		while (queue.length > 0) {
			if (visited >= budget) {
				exhausted = true;
				break;
			}
			const cur = queue.shift()!;
			visited += 1;
			let names: string[];
			try {
				names = readdirSync(cur.dirPath);
			} catch {
				hadReadError = true;
				continue;
			}
			const nonDotCount = names.filter((n) => n && n !== "." && n !== "..").length;
			for (const name of names) {
				if (!name || name === "." || name === ".." || name === ".git") continue;
				const subPath = join(cur.dirPath, name);
				const nextRel = cur.relDir ? `${cur.relDir}/${name}` : name;
				let st: ReturnType<typeof lstatSync>;
				try {
					st = lstatSync(subPath, { bigint: true, throwIfNoEntry: false });
				} catch {
					hadReadError = true;
					continue;
				}
				if (!st) continue;
				const stDev = String(st.dev);
				const stIno = String(st.ino);
				if (
					rec.entryDev &&
					rec.entryIno &&
					stDev === rec.entryDev &&
					stIno === rec.entryIno &&
					(!rec.markerOnly || (!st.isSymbolicLink() && st.isFile()))
				) {
					const insideOwnedVaultWrapper =
						!rec.markerOnly &&
						cur.dirName !== undefined &&
						cur.parentDev !== undefined &&
						cur.parentIno !== undefined &&
						cur.dirName.startsWith(".fht-vlt-") &&
						cur.dirName.endsWith(".d") &&
						name.startsWith(".fht-safe-") &&
						name.endsWith(".tmp") &&
						nonDotCount === 1;
					if (insideOwnedVaultWrapper) {
						matchedArtifactRelPaths.add(cur.relDir);
						matchedArtifactRelPaths.add(nextRel);
						if (matchedEntry === null) {
							matchedEntry = {
								relPath: cur.relDir,
								entryName: cur.dirName!,
								parentDev: cur.parentDev!,
								parentIno: cur.parentIno!,
							};
						}
					} else {
						matchedArtifactRelPaths.add(nextRel);
						if (matchedEntry === null) {
							matchedEntry = {
								relPath: nextRel,
								entryName: name,
								parentDev: cur.dev,
								parentIno: cur.ino,
							};
						}
					}
				} else if (
					!rec.entryDev &&
					!rec.entryIno &&
					rec.entryName.length > 0 &&
					name === rec.entryName &&
					(!rec.markerOnly || (!st.isSymbolicLink() && st.isFile())) &&
					(!wantParent || (cur.dev === rec.parentDev && cur.ino === rec.parentIno))
				) {
					matchedArtifactRelPaths.add(nextRel);
				}
				if (rec.txEntryDev && rec.txEntryIno) {
					if (!st.isSymbolicLink() && st.isFile() && stDev === rec.txEntryDev && stIno === rec.txEntryIno) {
						matchedArtifactRelPaths.add(nextRel);
						if (matchedTxEntry === null || nextRel === rec.txRelPath) {
							matchedTxEntry = {
								relPath: nextRel,
								entryName: name,
								parentDev: cur.dev,
								parentIno: cur.ino,
							};
						}
					}
				} else if (
					rec.txName &&
					name === rec.txName &&
					!st.isSymbolicLink() &&
					st.isFile() &&
					(!wantTxParent || (cur.dev === effTxParentDev && cur.ino === effTxParentIno))
				) {
					matchedArtifactRelPaths.add(nextRel);
					if (matchedTxEntry === null || nextRel === rec.txRelPath) {
						matchedTxEntry = {
							relPath: nextRel,
							entryName: name,
							parentDev: cur.dev,
							parentIno: cur.ino,
						};
					}
				}
				if (st.isSymbolicLink() || !st.isDirectory()) continue;
				if (parentRelDir === null && wantParent && stDev === rec.parentDev && stIno === rec.parentIno) {
					parentRelDir = nextRel;
				}
				if (txParentRelDir === null && wantTxParent && stDev === effTxParentDev && stIno === effTxParentIno) {
					txParentRelDir = nextRel;
				}
				const dirId = `${stDev}:${stIno}`;
				if (seenDirs.has(dirId)) continue;
				seenDirs.add(dirId);
				queue.push({
					dirPath: subPath,
					relDir: nextRel,
					dev: stDev,
					ino: stIno,
					dirName: name,
					parentDev: cur.dev,
					parentIno: cur.ino,
				});
			}
		}

		return {
			status: exhausted || hadReadError ? "inconclusive" : "completed",
			parentRelDir,
			txParentRelDir,
			matchedEntry,
			matchedTxEntry,
			matchedArtifactRelPaths: [...matchedArtifactRelPaths],
		};
	}

	private locateParentRelDirByIdentity(
		parentDev: string,
		parentIno: string,
	): { readonly status: "found"; readonly relDir: string } | { readonly status: "absent_verified" } | { readonly status: "inconclusive" } {
		const res = this.searchWorktreeForPendingCleanup({
			entryName: "",
			txName: null,
			parentDev,
			parentIno,
		});
		if (res.parentRelDir !== null) {
			return { status: "found", relDir: res.parentRelDir };
		}
		return res.status === "completed" ? { status: "absent_verified" } : { status: "inconclusive" };
	}

	private recordPendingCleanup(item: PersistedSafeWriteCleanup): void {
		const entryName = item.entryName || basename(item.path);
		let relPath = this.toWorkdirRelPath(item.path, entryName);
		if (!relPath && item.parentDev && item.parentIno) {
			const located = this.locateParentRelDirByIdentity(item.parentDev, item.parentIno);
			if (located.status === "found") {
				relPath = located.relDir ? `${located.relDir}/${entryName}` : entryName;
			}
		}
		if (!relPath) return;
		const slashIdx = relPath.lastIndexOf("/");
		const relDir = slashIdx >= 0 ? relPath.slice(0, slashIdx) : "";
		const txName = item.txName && item.txName.length > 0 ? item.txName : null;
		const txRelPath = txName ? (relDir ? `${relDir}/${txName}` : txName) : null;
		const record: PersistedSnapshotCleanupRecord = {
			relPath,
			txRelPath,
			entryName,
			txName,
			...(item.markerOnly ? { markerOnly: true } : {}),
			...(item.parentDev ? { parentDev: item.parentDev } : {}),
			...(item.parentIno ? { parentIno: item.parentIno } : {}),
			...(txName && item.parentDev ? { txParentDev: item.parentDev } : {}),
			...(txName && item.parentIno ? { txParentIno: item.parentIno } : {}),
			...(item.winParentId ? { winParentId: item.winParentId } : {}),
			...(txName && item.winParentId ? { txWinParentId: item.winParentId } : {}),
			...(item.winEntryId !== undefined ? { winEntryId: item.winEntryId } : {}),
			...(item.winTxEntryId !== undefined ? { winTxEntryId: item.winTxEntryId } : {}),
			...(item.entryDev !== undefined ? { entryDev: item.entryDev } : {}),
			...(item.entryIno !== undefined ? { entryIno: item.entryIno } : {}),
			...(item.txEntryDev !== undefined ? { txEntryDev: item.txEntryDev } : {}),
			...(item.txEntryIno !== undefined ? { txEntryIno: item.txEntryIno } : {}),
		};
		const list = this.readPendingCleanupRecords();
		const idx = list.findIndex((existing) => existing.relPath === record.relPath);
		if (idx >= 0) {
			list[idx] = record;
		} else {
			list.push(record);
		}
		this.writePendingCleanupRecords(list);
	}

	private runGitWithStdin(
		args: readonly string[],
		input: string,
		extraEnv?: Readonly<Record<string, string>>,
	): string {
		const res = spawnSync(this.gitBin, this.buildGitArgs(args), {
			cwd: this.workdir,
			env: cleanGitEnv(extraEnv),
			input,
			encoding: "utf8",
			timeout: this.timeoutMs,
			maxBuffer: 32 * 1024 * 1024,
		});
		if (res.error) {
			return this.mapGitError(res.error);
		}
		if (res.signal === "SIGTERM" && res.status === null) {
			return this.mapGitError({ killed: true, signal: "SIGTERM" });
		}
		if (res.status !== 0) {
			return this.mapGitError({ stderr: res.stderr });
		}
		return String(res.stdout ?? "");
	}

	private async runGitWithStdinAsync(
		args: readonly string[],
		input: string,
		extraEnv?: Readonly<Record<string, string>>,
	): Promise<string> {
		return await new Promise<string>((resolvePromise, rejectPromise) => {
			const child = spawn(this.gitBin, this.buildGitArgs(args), {
				cwd: this.workdir,
				env: cleanGitEnv(extraEnv),
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				fn();
			};
			const timer = setTimeout(() => {
				timedOut = true;
				try {
					child.kill("SIGTERM");
				} catch {}
			}, this.timeoutMs);
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.on("error", (err) => {
				finish(() => {
					try {
						this.mapGitError(err);
					} catch (mapped) {
						rejectPromise(mapped);
					}
				});
			});
			child.on("close", (code, signal) => {
				finish(() => {
					if (timedOut || (signal === "SIGTERM" && code === null)) {
						try {
							this.mapGitError({ killed: true, signal: "SIGTERM" });
						} catch (mapped) {
							rejectPromise(mapped);
						}
						return;
					}
					if (code !== 0) {
						try {
							this.mapGitError({ stderr });
						} catch (mapped) {
							rejectPromise(mapped);
						}
						return;
					}
					resolvePromise(stdout);
				});
			});
			child.stdin.on("error", () => {});
			child.stdin.end(input, "utf8");
		});
	}

	private inspectWinDirectoryIdentity(targetDir: string): string | null {
		return inspectNativeDirectoryIdentity(this.workdir, targetDir);
	}

	private buildRelocatedCleanupRecord(
		rec: PersistedSnapshotCleanupRecord,
		matchedEntry: {
			readonly relPath: string;
			readonly entryName: string;
			readonly parentDev: string;
			readonly parentIno: string;
		},
		nextTxRelPath: string | null,
	): PersistedSnapshotCleanupRecord {
		const effTxParentDev = rec.txParentDev ?? rec.parentDev;
		const effTxParentIno = rec.txParentIno ?? rec.parentIno;
		const effTxWinParentId = rec.txWinParentId ?? rec.winParentId;
		const parentChanged =
			matchedEntry.parentDev !== rec.parentDev || matchedEntry.parentIno !== rec.parentIno;
		let nextWinParentId: string | undefined = rec.winParentId;
		if (parentChanged) {
			nextWinParentId = undefined;
			if (rec.winParentId || process.platform === "win32") {
				const slashIdx = matchedEntry.relPath.lastIndexOf("/");
				const newParentRel = slashIdx >= 0 ? matchedEntry.relPath.slice(0, slashIdx) : "";
				const newParentFull = newParentRel ? join(this.workdir, ...newParentRel.split("/")) : this.workdir;
				const inspected = this.inspectWinDirectoryIdentity(newParentFull);
				if (inspected) {
					const postSt = lstatSync(newParentFull, { bigint: true, throwIfNoEntry: false });
					const postEst = lstatSync(join(newParentFull, matchedEntry.entryName), {
						bigint: true,
						throwIfNoEntry: false,
					});
					const parentMatches = Boolean(
						postSt &&
							!postSt.isSymbolicLink() &&
							postSt.isDirectory() &&
							String(postSt.dev) === matchedEntry.parentDev &&
							String(postSt.ino) === matchedEntry.parentIno,
					);
					const entryMatches = Boolean(
						postEst &&
							(!rec.entryDev ||
								!rec.entryIno ||
								(String(postEst.dev) === rec.entryDev && String(postEst.ino) === rec.entryIno)),
					);
					if (parentMatches && entryMatches) {
						nextWinParentId = inspected;
					}
				}
			}
		}
		const {
			winParentId: _oldWinParentId,
			txWinParentId: _oldTxWinParentId,
			txParentDev: _oldTxParentDev,
			txParentIno: _oldTxParentIno,
			...baseRec
		} = rec;
		return {
			...baseRec,
			relPath: matchedEntry.relPath,
			entryName: matchedEntry.entryName,
			parentDev: matchedEntry.parentDev,
			parentIno: matchedEntry.parentIno,
			...(nextWinParentId ? { winParentId: nextWinParentId } : {}),
			...(rec.txName && effTxParentDev ? { txParentDev: effTxParentDev } : {}),
			...(rec.txName && effTxParentIno ? { txParentIno: effTxParentIno } : {}),
			...(rec.txName && effTxWinParentId ? { txWinParentId: effTxWinParentId } : {}),
			txRelPath: nextTxRelPath,
		};
	}

	private isTxVerifiedAtRecordedPath(rec: PersistedSnapshotCleanupRecord): boolean {
		if (!rec.txName) return true;
		if (!rec.txRelPath) return false;
		const txSlash = rec.txRelPath.lastIndexOf("/");
		const txDir = txSlash >= 0 ? rec.txRelPath.slice(0, txSlash) : "";
		const txParentFull = txDir ? join(this.workdir, ...txDir.split("/")) : this.workdir;
		const effTxParentDev = rec.txParentDev ?? rec.parentDev;
		const effTxParentIno = rec.txParentIno ?? rec.parentIno;
		if (effTxParentDev && effTxParentIno) {
			const tpst = lstatSync(txParentFull, { bigint: true, throwIfNoEntry: false });
			if (
				!tpst ||
				tpst.isSymbolicLink() ||
				!tpst.isDirectory() ||
				String(tpst.dev) !== effTxParentDev ||
				String(tpst.ino) !== effTxParentIno
			) {
				return false;
			}
		}
		const txFull = join(this.workdir, ...rec.txRelPath.split("/"));
		const tst = lstatSync(txFull, { bigint: true, throwIfNoEntry: false });
		if (!tst || tst.isSymbolicLink() || !tst.isFile()) {
			return false;
		}
		if (rec.txEntryDev && rec.txEntryIno) {
			if (String(tst.dev) !== rec.txEntryDev || String(tst.ino) !== rec.txEntryIno) {
				return false;
			}
		}
		return true;
	}

	private applyRelocatedTxMatch(
		rec: PersistedSnapshotCleanupRecord,
		matchedTxEntry: {
			readonly relPath: string;
			readonly entryName: string;
			readonly parentDev: string;
			readonly parentIno: string;
		} | null,
		txParentRelDir: string | null,
	): PersistedSnapshotCleanupRecord {
		if (!rec.txName && !(rec.txEntryDev && rec.txEntryIno)) {
			return rec;
		}
		if (matchedTxEntry !== null) {
			const effTxParentDev = rec.txParentDev ?? rec.parentDev;
			const effTxParentIno = rec.txParentIno ?? rec.parentIno;
			const effTxWinParentId = rec.txWinParentId ?? rec.winParentId;
			const txParentChanged =
				matchedTxEntry.parentDev !== effTxParentDev || matchedTxEntry.parentIno !== effTxParentIno;
			let nextTxWinParentId: string | undefined = effTxWinParentId;
			if (txParentChanged) {
				nextTxWinParentId = undefined;
				if (effTxWinParentId || process.platform === "win32") {
					const slashIdx = matchedTxEntry.relPath.lastIndexOf("/");
					const newParentRel = slashIdx >= 0 ? matchedTxEntry.relPath.slice(0, slashIdx) : "";
					const newParentFull = newParentRel ? join(this.workdir, ...newParentRel.split("/")) : this.workdir;
					const inspected = this.inspectWinDirectoryIdentity(newParentFull);
					if (inspected) {
						const postSt = lstatSync(newParentFull, { bigint: true, throwIfNoEntry: false });
						const postEst = lstatSync(join(newParentFull, matchedTxEntry.entryName), {
							bigint: true,
							throwIfNoEntry: false,
						});
						const parentMatches = Boolean(
							postSt &&
								!postSt.isSymbolicLink() &&
								postSt.isDirectory() &&
								String(postSt.dev) === matchedTxEntry.parentDev &&
								String(postSt.ino) === matchedTxEntry.parentIno,
						);
						const entryMatches = Boolean(
							postEst &&
								!postEst.isSymbolicLink() &&
								postEst.isFile() &&
								(!rec.txEntryDev ||
									!rec.txEntryIno ||
									(String(postEst.dev) === rec.txEntryDev && String(postEst.ino) === rec.txEntryIno)),
						);
						if (parentMatches && entryMatches) {
							nextTxWinParentId = inspected;
						}
					}
				}
			}
			const {
				txWinParentId: _oldTxWinParentId,
				txParentDev: _oldTxParentDev,
				txParentIno: _oldTxParentIno,
				...baseRec
			} = rec;
			return {
				...baseRec,
				txName: matchedTxEntry.entryName,
				txRelPath: matchedTxEntry.relPath,
				txParentDev: matchedTxEntry.parentDev,
				txParentIno: matchedTxEntry.parentIno,
				...(nextTxWinParentId ? { txWinParentId: nextTxWinParentId } : {}),
			};
		}
		if (rec.txName && txParentRelDir !== null) {
			const nextTxRelPath = txParentRelDir ? `${txParentRelDir}/${rec.txName}` : rec.txName;
			if (nextTxRelPath !== rec.txRelPath) {
				return {
					...rec,
					txRelPath: nextTxRelPath,
				};
			}
		}
		return rec;
	}

	private buildMarkerOnlyCleanupRecord(
		rec: PersistedSnapshotCleanupRecord,
		txRelOverride?: string,
	): PersistedSnapshotCleanupRecord {
		const txName = rec.txName!;
		const effTxParentDev = rec.txParentDev ?? rec.parentDev;
		const effTxParentIno = rec.txParentIno ?? rec.parentIno;
		const effTxWinParentId = rec.txWinParentId ?? rec.winParentId;
		const fallbackDir = rec.relPath.includes("/") ? rec.relPath.slice(0, rec.relPath.lastIndexOf("/")) : "";
		const txRel = txRelOverride ?? rec.txRelPath ?? (fallbackDir ? `${fallbackDir}/${txName}` : txName);
		const txEntryDev: string | null = rec.txEntryDev ?? null;
		const txEntryIno: string | null = rec.txEntryIno ?? null;
		return {
			relPath: txRel,
			txRelPath: null,
			entryName: txName,
			txName: null,
			markerOnly: true,
			...(effTxParentDev ? { parentDev: effTxParentDev } : {}),
			...(effTxParentIno ? { parentIno: effTxParentIno } : {}),
			...(effTxWinParentId ? { winParentId: effTxWinParentId } : {}),
			winEntryId: rec.winTxEntryId ?? null,
			winTxEntryId: rec.winTxEntryId ?? null,
			entryDev: txEntryDev,
			entryIno: txEntryIno,
			txEntryDev,
			txEntryIno,
		};
	}

	private verifyAndRefreshPendingCleanupPathsBeforeStage(): {
		readonly activeRecords: readonly PersistedSnapshotCleanupRecord[];
		readonly allExcludedRelPaths: readonly string[];
	} {
		const records = this.readPendingCleanupRecords();
		if (records.length === 0) {
			return { activeRecords: [], allExcludedRelPaths: [] };
		}
		let recordsChanged = false;
		const refreshed: PersistedSnapshotCleanupRecord[] = [];
		const excludedSet = new Set<string>();

		for (const rec of records) {
			let cur = rec;
			const slashIdx = cur.relPath.lastIndexOf("/");
			const recDir = slashIdx >= 0 ? cur.relPath.slice(0, slashIdx) : "";
			const recParentFull = recDir ? join(this.workdir, ...recDir.split("/")) : this.workdir;
			const recEntryFull = join(this.workdir, ...cur.relPath.split("/"));

			let verifiedAtRecordedPath = false;
			if (cur.parentDev && cur.parentIno) {
				const pst = lstatSync(recParentFull, { bigint: true, throwIfNoEntry: false });
				if (
					pst &&
					!pst.isSymbolicLink() &&
					pst.isDirectory() &&
					String(pst.dev) === cur.parentDev &&
					String(pst.ino) === cur.parentIno
				) {
					const est = lstatSync(recEntryFull, { bigint: true, throwIfNoEntry: false });
					const entryMatches = this.isVerifiedPrimaryCleanupEntryAtPath(recEntryFull, est, cur);
					if (entryMatches && this.isTxVerifiedAtRecordedPath(cur)) {
						verifiedAtRecordedPath = true;
					}
				}
			} else {
				const est = lstatSync(recEntryFull, { bigint: true, throwIfNoEntry: false });
				const entryMatches = this.isVerifiedPrimaryCleanupEntryAtPath(recEntryFull, est, cur);
				if (entryMatches && this.isTxVerifiedAtRecordedPath(cur)) {
					verifiedAtRecordedPath = true;
				}
			}

			if (!verifiedAtRecordedPath) {
				const scan = this.searchWorktreeForPendingCleanup(cur);
				let candidate = cur;
				if (scan.matchedEntry !== null) {
					candidate = this.buildRelocatedCleanupRecord(candidate, scan.matchedEntry, candidate.txRelPath);
					for (const extra of scan.matchedArtifactRelPaths) {
						excludedSet.add(extra);
					}
				} else if (scan.parentRelDir !== null) {
					const nextRelPath = scan.parentRelDir ? `${scan.parentRelDir}/${candidate.entryName}` : candidate.entryName;
					if (nextRelPath !== candidate.relPath) {
						candidate = {
							...candidate,
							relPath: nextRelPath,
						};
					}
					for (const extra of scan.matchedArtifactRelPaths) {
						excludedSet.add(extra);
					}
					const locatedEntryFull = join(this.workdir, ...candidate.relPath.split("/"));
					const locatedEst = lstatSync(locatedEntryFull, { bigint: true, throwIfNoEntry: false });
					const entryConfirmedHere = this.isVerifiedPrimaryCleanupEntryAtPath(
						locatedEntryFull,
						locatedEst,
						candidate,
					);
					if (!entryConfirmedHere && scan.status === "inconclusive") {
						throw new SnapshotError(
							"Cannot capture snapshot while relocated pending cleanup artifacts could not be exhaustively verified.",
						);
					}
				} else if (scan.status === "inconclusive") {
					throw new SnapshotError(
						"Cannot capture snapshot while unlocated pending cleanup artifacts could not be proven absent from worktree.",
					);
				} else {
					for (const extra of scan.matchedArtifactRelPaths) {
						excludedSet.add(extra);
					}
				}
				if (cur.txEntryDev && cur.txEntryIno && scan.matchedTxEntry === null && scan.status === "inconclusive") {
					throw new SnapshotError(
						"Cannot capture snapshot while relocated pending cleanup artifacts could not be exhaustively verified.",
					);
				}
				candidate = this.applyRelocatedTxMatch(candidate, scan.matchedTxEntry, scan.txParentRelDir);
				if (
					candidate.relPath !== cur.relPath ||
					candidate.entryName !== cur.entryName ||
					candidate.parentDev !== cur.parentDev ||
					candidate.parentIno !== cur.parentIno ||
					candidate.winParentId !== cur.winParentId ||
					candidate.txName !== cur.txName ||
					candidate.txRelPath !== cur.txRelPath ||
					candidate.txParentDev !== cur.txParentDev ||
					candidate.txParentIno !== cur.txParentIno ||
					candidate.txWinParentId !== cur.txWinParentId
				) {
					cur = candidate;
					recordsChanged = true;
				}
			}

			refreshed.push(cur);
			for (const verifiedRel of this.collectVerifiedPendingArtifactRelPaths(cur)) {
				excludedSet.add(verifiedRel);
			}
		}

		if (recordsChanged) {
			this.writePendingCleanupRecords(refreshed);
		} else {
			const verifiedRules: string[] = [];
			for (const rel of excludedSet) {
				if (!/[\r\n]/.test(rel)) {
					verifiedRules.push(`/${escapeGitignoreLiteral(rel)}`);
				}
			}
			this.syncPendingCleanupExcludeBlock(verifiedRules);
		}
		return {
			activeRecords: refreshed,
			allExcludedRelPaths: [...excludedSet],
		};
	}

	private preparePendingCleanupStagePlan(extraEnv?: Readonly<Record<string, string>>): {
		readonly literalSpecs: readonly string[];
		readonly dynamicExcludeSpecs: readonly string[];
	} | null {
		const { allExcludedRelPaths } = this.verifyAndRefreshPendingCleanupPathsBeforeStage();
		if (allExcludedRelPaths.length === 0) return null;
		const excludeBlockSet = new Set<string>();
		for (const relPath of allExcludedRelPaths) {
			if (!/[\r\n]/.test(relPath)) excludeBlockSet.add(relPath);
		}
		const literalSpecs: string[] = [];
		const unignoredCandidates: string[] = [];
		for (const relPath of allExcludedRelPaths) {
			literalSpecs.push(`:(literal)${relPath}`);
			if (/[\r\n]/.test(relPath) || !excludeBlockSet.has(relPath)) {
				unignoredCandidates.push(relPath);
			}
		}
		let alreadyIgnored = new Set<string>();
		if (unignoredCandidates.length > 0) {
			const checkRes = spawnSync(
				this.gitBin,
				[...SAFE_GIT_ARGS, `--git-dir=${this.gitDir}`, `--work-tree=${this.workdir}`, "check-ignore", "--stdin", "-z"],
				{
					cwd: this.workdir,
					env: cleanGitEnv(extraEnv),
					input: `${unignoredCandidates.join("\0")}\0`,
					encoding: "utf8",
					timeout: this.timeoutMs,
					maxBuffer: 32 * 1024 * 1024,
				},
			);
			if (checkRes.status === 0 && checkRes.stdout) {
				alreadyIgnored = new Set(checkRes.stdout.split("\0").filter(Boolean));
			}
		}
		return {
			literalSpecs,
			dynamicExcludeSpecs: unignoredCandidates
				.filter((p) => !alreadyIgnored.has(p))
				.map((p) => `:(exclude,literal)${p}`),
		};
	}

	private stageWorktreeExcludingPendingCleanups(extraEnv?: Readonly<Record<string, string>>): void {
		const plan = this.preparePendingCleanupStagePlan(extraEnv);
		if (!plan) {
			this.runGit(["add", "-A"], extraEnv);
			return;
		}
		if (plan.dynamicExcludeSpecs.length === 0) {
			this.runGit(["add", "-A"], extraEnv);
		} else {
			this.runGitWithStdin(
				["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
				`${[".", ...plan.dynamicExcludeSpecs].join("\0")}\0`,
				extraEnv,
			);
		}
		this.runGitWithStdin(
			["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"],
			`${plan.literalSpecs.join("\0")}\0`,
			extraEnv,
		);
		const leaked = this.runGit(["ls-files", "-z", "--", ...plan.literalSpecs], extraEnv);
		if (leaked.split("\0").some(Boolean)) {
			throw new SnapshotError("Cannot capture snapshot while internal pending cleanup artifacts remain staged.");
		}
	}

	private async stageWorktreeExcludingPendingCleanupsAsync(extraEnv?: Readonly<Record<string, string>>): Promise<void> {
		const plan = this.preparePendingCleanupStagePlan(extraEnv);
		if (!plan) {
			await this.runGitAsync(["add", "-A"], extraEnv);
			return;
		}
		if (plan.dynamicExcludeSpecs.length === 0) {
			await this.runGitAsync(["add", "-A"], extraEnv);
		} else {
			await this.runGitWithStdinAsync(
				["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
				`${[".", ...plan.dynamicExcludeSpecs].join("\0")}\0`,
				extraEnv,
			);
		}
		await this.runGitWithStdinAsync(
			["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"],
			`${plan.literalSpecs.join("\0")}\0`,
			extraEnv,
		);
		const leaked = await this.runGitAsync(["ls-files", "-z", "--", ...plan.literalSpecs], extraEnv);
		if (leaked.split("\0").some(Boolean)) {
			throw new SnapshotError("Cannot capture snapshot while internal pending cleanup artifacts remain staged.");
		}
	}

	private retireSeparateTxOrKeepMarker(
		rec: PersistedSnapshotCleanupRecord,
		remaining: PersistedSnapshotCleanupRecord[],
	): boolean {
		if (!rec.txName) return true;
		let markerRec = this.buildMarkerOnlyCleanupRecord(rec);
		const hasOwnedTxId = Boolean((markerRec.entryDev && markerRec.entryIno) || markerRec.winEntryId);
		const tryCleanupMarkerRecord = (target: PersistedSnapshotCleanupRecord): void => {
			const fullPath = join(this.workdir, ...target.relPath.split("/"));
			disposeRegisteredPendingCleanup({
				path: fullPath,
				entryDev: target.entryDev,
				entryIno: target.entryIno,
				winEntryId: target.winEntryId,
			});
			retrySafeWriteCleanup(this.workdir, {
				path: fullPath,
				entryName: target.entryName,
				txName: null,
				markerOnly: true,
				parentDev: target.parentDev,
				parentIno: target.parentIno,
				winParentId: target.winParentId,
				winEntryId: target.winEntryId ?? null,
				winTxEntryId: target.winTxEntryId ?? null,
				entryDev: target.entryDev ?? null,
				entryIno: target.entryIno ?? null,
				txEntryDev: target.entryDev ?? null,
				txEntryIno: target.entryIno ?? null,
			});
		};

		try {
			tryCleanupMarkerRecord(markerRec);
			return true;
		} catch (txErr) {
			const txCode =
				txErr && typeof txErr === "object" && "code" in txErr && typeof (txErr as { code?: unknown }).code === "string"
					? (txErr as { code: string }).code
					: "";
			const txOutcome =
				txErr &&
				typeof txErr === "object" &&
				"cleanupOutcome" in txErr &&
				typeof (txErr as { cleanupOutcome?: unknown }).cleanupOutcome === "string"
					? (txErr as { cleanupOutcome: string }).cleanupOutcome
					: "";
			if (txCode === "ENOENT" && (txOutcome === "entry_missing" || txOutcome === "entry_replaced" || txOutcome === "parent_unlocated")) {
				if (!hasOwnedTxId) {
					if (txOutcome === "entry_missing" || txOutcome === "entry_replaced") {
						return true;
					}
					remaining.push(markerRec);
					return false;
				}
				if (markerRec.entryDev && markerRec.entryIno) {
					const scan = this.searchWorktreeForPendingCleanup(markerRec);
					if (scan.matchedEntry !== null) {
						markerRec = this.buildRelocatedCleanupRecord(markerRec, scan.matchedEntry, null);
						try {
							tryCleanupMarkerRecord(markerRec);
							return true;
						} catch {
							remaining.push(markerRec);
							return false;
						}
					}
					if (scan.parentRelDir !== null) {
						const nextRelPath = scan.parentRelDir ? `${scan.parentRelDir}/${markerRec.entryName}` : markerRec.entryName;
						if (nextRelPath !== markerRec.relPath) {
							markerRec = { ...markerRec, relPath: nextRelPath };
						}
					}
				}
				remaining.push(markerRec);
				return false;
			}
			remaining.push(markerRec);
			return false;
		}
	}

	private syncPendingCleanups(): number {
		const records = this.readPendingCleanupRecords();
		if (records.length === 0) {
			this.syncPendingCleanupExcludeBlock([]);
			return 0;
		}
		const remaining: PersistedSnapshotCleanupRecord[] = [];
		let cleanedCount = 0;
		for (const rec of records) {
			const effTxParentDev = rec.txParentDev ?? rec.parentDev;
			const effTxParentIno = rec.txParentIno ?? rec.parentIno;
			const effTxWinParentId = rec.txWinParentId ?? rec.winParentId;
			const slashIdx = rec.relPath.lastIndexOf("/");
			const recDir = slashIdx >= 0 ? rec.relPath.slice(0, slashIdx) : "";
			const expectedSameDirTxRel = rec.txName ? (recDir ? `${recDir}/${rec.txName}` : rec.txName) : null;
			const txSharesParent =
				Boolean(rec.txName) &&
				rec.txRelPath === expectedSameDirTxRel &&
				(!effTxParentDev || (effTxParentDev === rec.parentDev && effTxParentIno === rec.parentIno)) &&
				(!effTxWinParentId || (Boolean(rec.winParentId) && effTxWinParentId === rec.winParentId));
			const txBundledInPlace = txSharesParent && this.isTxVerifiedAtRecordedPath(rec);
			const primaryFullPath = join(this.workdir, ...rec.relPath.split("/"));
			if (rec.txName && !txBundledInPlace) {
				disposeRegisteredPendingCleanup({
					path: primaryFullPath,
					entryDev: rec.entryDev,
					entryIno: rec.entryIno,
					winEntryId: rec.winEntryId,
				});
			}
			try {
				retrySafeWriteCleanup(this.workdir, {
					path: primaryFullPath,
					entryName: rec.entryName,
					txName: txBundledInPlace ? rec.txName : null,
					...(rec.markerOnly ? { markerOnly: true } : {}),
					parentDev: rec.parentDev,
					parentIno: rec.parentIno,
					winParentId: rec.winParentId,
					winEntryId: rec.winEntryId,
					winTxEntryId: rec.winTxEntryId,
					entryDev: rec.entryDev,
					entryIno: rec.entryIno,
					txEntryDev: rec.txEntryDev,
					txEntryIno: rec.txEntryIno,
				});
				if (!txBundledInPlace && rec.txName) {
					if (this.retireSeparateTxOrKeepMarker(rec, remaining)) {
						cleanedCount += 1;
					}
				} else {
					cleanedCount += 1;
				}
			} catch (err) {
				const wrapperOnly = getVaultWrapperOnlyCleanupId(err);
				if (wrapperOnly) {
					remaining.push({
						...rec,
						entryDev: wrapperOnly.dev,
						entryIno: wrapperOnly.ino,
					});
					continue;
				}
				if (txBundledInPlace && rec.txName && isTxOnlyRemainingCleanupError(err)) {
					remaining.push(this.buildMarkerOnlyCleanupRecord(rec));
					continue;
				}
				const code =
					err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
						? (err as { code: string }).code
						: "";
				const outcome =
					err && typeof err === "object" && "cleanupOutcome" in err && typeof (err as { cleanupOutcome?: unknown }).cleanupOutcome === "string"
						? (err as { cleanupOutcome: string }).cleanupOutcome
						: "";
				const hasOwnedEntryId = Boolean((rec.entryDev && rec.entryIno) || rec.winEntryId);
				if (code === "ENOENT" && (outcome === "entry_missing" || outcome === "entry_replaced" || outcome === "parent_unlocated")) {
					if (!hasOwnedEntryId) {
						if (outcome === "entry_missing" || (outcome === "entry_replaced" && rec.markerOnly)) {
							if (this.retireSeparateTxOrKeepMarker(rec, remaining)) {
								cleanedCount += 1;
							}
						} else {
							remaining.push(rec);
						}
						continue;
					}
					if (rec.entryDev && rec.entryIno) {
						const scan = this.searchWorktreeForPendingCleanup(rec);
						if (scan.matchedEntry !== null) {
							let relocatedRec = this.buildRelocatedCleanupRecord(rec, scan.matchedEntry, rec.txRelPath);
							relocatedRec = this.applyRelocatedTxMatch(relocatedRec, scan.matchedTxEntry, scan.txParentRelDir);
							const relSlash = relocatedRec.relPath.lastIndexOf("/");
							const relDir = relSlash >= 0 ? relocatedRec.relPath.slice(0, relSlash) : "";
							const expectedRelTx = relocatedRec.txName
								? relDir
									? `${relDir}/${relocatedRec.txName}`
									: relocatedRec.txName
								: null;
							const relEffTxParentDev = relocatedRec.txParentDev ?? relocatedRec.parentDev;
							const relEffTxParentIno = relocatedRec.txParentIno ?? relocatedRec.parentIno;
							const relEffTxWinParentId = relocatedRec.txWinParentId ?? relocatedRec.winParentId;
							const relocatedSharesParent =
								Boolean(relocatedRec.txName) &&
								relocatedRec.txRelPath === expectedRelTx &&
								Boolean(relEffTxParentDev && relEffTxParentIno) &&
								relEffTxParentDev === relocatedRec.parentDev &&
								relEffTxParentIno === relocatedRec.parentIno &&
								(!relEffTxWinParentId ||
									(Boolean(relocatedRec.winParentId) && relEffTxWinParentId === relocatedRec.winParentId));
							const relocatedBundled = relocatedSharesParent && this.isTxVerifiedAtRecordedPath(relocatedRec);
							const relocatedFullPath = join(this.workdir, ...relocatedRec.relPath.split("/"));
							disposeRegisteredPendingCleanup({
								path: relocatedFullPath,
								entryDev: relocatedRec.entryDev,
								entryIno: relocatedRec.entryIno,
								winEntryId: relocatedRec.winEntryId,
							});
							try {
								retrySafeWriteCleanup(this.workdir, {
									path: relocatedFullPath,
									entryName: relocatedRec.entryName,
									txName: relocatedBundled ? relocatedRec.txName : null,
									...(relocatedRec.markerOnly ? { markerOnly: true } : {}),
									parentDev: relocatedRec.parentDev,
									parentIno: relocatedRec.parentIno,
									winParentId: relocatedRec.winParentId,
									winEntryId: relocatedRec.winEntryId,
									winTxEntryId: relocatedRec.winTxEntryId,
									entryDev: relocatedRec.entryDev,
									entryIno: relocatedRec.entryIno,
									txEntryDev: relocatedRec.txEntryDev,
									txEntryIno: relocatedRec.txEntryIno,
								});
								if (!relocatedBundled && relocatedRec.txName) {
									if (this.retireSeparateTxOrKeepMarker(relocatedRec, remaining)) {
										cleanedCount += 1;
									}
								} else {
									cleanedCount += 1;
								}
							} catch (relocErr) {
								const relocWrapperOnly = getVaultWrapperOnlyCleanupId(relocErr);
								if (relocWrapperOnly) {
									remaining.push({
										...relocatedRec,
										entryDev: relocWrapperOnly.dev,
										entryIno: relocWrapperOnly.ino,
									});
								} else if (relocatedBundled && relocatedRec.txName && isTxOnlyRemainingCleanupError(relocErr)) {
									remaining.push(this.buildMarkerOnlyCleanupRecord(relocatedRec));
								} else {
									remaining.push(relocatedRec);
								}
							}
							continue;
						}
						let unfoundRec = rec;
						if (scan.parentRelDir !== null) {
							const nextRelPath = scan.parentRelDir ? `${scan.parentRelDir}/${rec.entryName}` : rec.entryName;
							if (nextRelPath !== rec.relPath) {
								unfoundRec = {
									...unfoundRec,
									relPath: nextRelPath,
								};
							}
						}
						unfoundRec = this.applyRelocatedTxMatch(unfoundRec, scan.matchedTxEntry, scan.txParentRelDir);
						remaining.push(unfoundRec);
						continue;
					}
					remaining.push(rec);
					continue;
				}
				// Any unresolved owned entry identity (including when temporarily moved outside the worktree)
				// stays in `remaining` without incrementing `cleanedCount` until cleanup confirms deletion or
				// `abandonPendingCleanups()` is called.
				let updatedRec = rec;
				const scan = this.searchWorktreeForPendingCleanup(rec);
				if (scan.matchedEntry !== null) {
					updatedRec = this.buildRelocatedCleanupRecord(updatedRec, scan.matchedEntry, updatedRec.txRelPath);
				} else if (scan.parentRelDir !== null) {
					const nextRelPath = scan.parentRelDir ? `${scan.parentRelDir}/${updatedRec.entryName}` : updatedRec.entryName;
					updatedRec = {
						...updatedRec,
						relPath: nextRelPath,
					};
				}
				updatedRec = this.applyRelocatedTxMatch(updatedRec, scan.matchedTxEntry, scan.txParentRelDir);
				remaining.push(updatedRec);
			}
		}
		this.writePendingCleanupRecords(remaining);
		if (remaining.length > 0 && existsSync(join(this.gitDir, "HEAD")) && existsSync(join(this.gitDir, "index"))) {
			const literalSpecs: string[] = [];
			for (const rec of remaining) {
				for (const verifiedRel of this.collectVerifiedPendingArtifactRelPaths(rec)) {
					literalSpecs.push(`:(literal)${verifiedRel}`);
				}
			}
			if (literalSpecs.length > 0) {
				try {
					const cached = this.runGit(["ls-files", "-z", "--", ...literalSpecs]).trim();
					if (cached.length > 0) {
						this.runGitWithStdin(
							["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"],
							`${literalSpecs.join("\0")}\0`,
						);
					}
				} catch {
					// Staging path enforces NUL-delimited pathspec exclusion fail-closed.
				}
			}
		}
		return cleanedCount;
	}

	public async drainPendingCleanups(): Promise<number> {
		return await this.withRepoLock(() => this.syncPendingCleanups());
	}

	public async abandonPendingCleanups(relPath?: string): Promise<number> {
		return await this.withRepoLock(() => {
			const records = this.readPendingCleanupRecords();
			if (records.length === 0) return 0;
			if (relPath === undefined) {
				for (const rec of records) {
					disposeRegisteredPendingCleanup({
						path: join(this.workdir, ...rec.relPath.split("/")),
						entryDev: rec.entryDev,
						entryIno: rec.entryIno,
						winEntryId: rec.winEntryId,
					});
				}
				this.writePendingCleanupRecords([]);
				return records.length;
			}
			const abandoned = records.filter((rec) => rec.relPath === relPath || rec.txRelPath === relPath);
			const remaining = records.filter((rec) => rec.relPath !== relPath && rec.txRelPath !== relPath);
			const removed = abandoned.length;
			if (removed > 0) {
				for (const rec of abandoned) {
					disposeRegisteredPendingCleanup({
						path: join(this.workdir, ...rec.relPath.split("/")),
						entryDev: rec.entryDev,
						entryIno: rec.entryIno,
						winEntryId: rec.winEntryId,
					});
				}
				this.writePendingCleanupRecords(remaining);
			}
			return removed;
		});
	}

	private readDirectHeadSha(): string | null {
		// Leave packed, symbolic and unusual refs to git rev-parse.
		const readRef = (name: string) => {
			const file = readRegularFileSlice(join(this.gitDir, name), 4096, "head");
			return file && !file.clipped ? file.text.replace(/\r?\n$/, "") : "";
		};
		const head = readRef("HEAD");
		const branch = /^ref: (refs\/heads\/[A-Za-z0-9_-]+)$/.exec(head);
		const value = branch ? readRef(branch[1]!) : head;
		return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) ? value : null;
	}

	private async commitCurrentTreeAsync(message: string): Promise<string> {
		this.ensureRepoInitialized();
		this.syncPendingCleanups();
		await this.excludeUntrackedFilesAsync();
		await this.stageWorktreeExcludingPendingCleanupsAsync();
		await this.runGitAsync(["commit", "-q", "--allow-empty", "--no-verify", "-m", message]);
		return this.readDirectHeadSha() ?? (await this.runGitAsync(["rev-parse", "HEAD"])).trim();
	}

	private snapshotReadOnlyTreeSha(onNestedRepoAdded?: () => void): string {
		this.ensureRepoInitialized();
		this.syncPendingCleanups();
		if (this.excludeUntrackedFiles()) onNestedRepoAdded?.();
		const tmpIdx = join(tmpdir(), `fh-idx-${process.pid}-${randomUUID().slice(0, 8)}`);
		const mainIdx = join(this.gitDir, "index");
		try {
			if (existsSync(mainIdx)) {
				const st = statSync(mainIdx);
				copyFileSync(mainIdx, tmpIdx);
				// Preserve mainIdx mtime so Git's read-cache.c racy-git check (istate->timestamp) re-hashes same-second edits.
				utimesSync(tmpIdx, st.atime, st.mtime);
			}
			this.stageWorktreeExcludingPendingCleanups({ GIT_INDEX_FILE: tmpIdx });
			return this.runGit(["write-tree"], { GIT_INDEX_FILE: tmpIdx }).trim();
		} finally {
			rmSync(tmpIdx, { force: true });
		}
	}

	public async checkpoint(label: string): Promise<string | null> {
		if (this.permanentDisabled) return null;
		try {
			return await this.withRepoLock(async () => {
				mkdirSync(this.workdir, { recursive: true });
				const commit = await this.commitCurrentTreeAsync(`before: ${label.slice(0, 200)}`);
				const list = this.entries();
				const caseBefore = this.isCaseInsensitive() ? await this.captureTrackedCasesAsync(commit) : undefined;
				list.push({
					commit,
					label: label.slice(0, 200),
					time: Date.now() / 1000,
					owner: basename(dirname(this.indexPath)),
					workdir: this.workdir,
					...(caseBefore && Object.keys(caseBefore).length > 0 ? { caseMismatches: caseBefore } : {}),
				});
				this.saveEntries(list);
				this.consecutiveTimeouts = 0;
				this.disabledReason = null;
				return commit;
			});
		} catch (err) {
			if (err instanceof SnapshotTimeout) {
				this.consecutiveTimeouts += 1;
				if (this.consecutiveTimeouts >= 2) {
					this.permanentDisabled = true;
					this.disabledReason = `undo is off for this session: ${err.message}`;
				} else {
					this.disabledReason = `undo is off until the next checkpoint succeeds: ${err.message}`;
				}
				return null;
			}
			this.consecutiveTimeouts = 0;
			const reason = this.permanentDisabled ? "for this session" : "until the next checkpoint succeeds";
			this.disabledReason = `undo is off ${reason}: ${err instanceof Error ? err.message : String(err)}`;
			return null;
		}
	}

	public checkpointAsync(label: string): {
		readonly gate: () => Promise<void>;
		readonly commitPromise: Promise<string | null>;
	} {
		if (this.permanentDisabled) {
			const commitPromise = Promise.resolve(null);
			return { gate: async () => {}, commitPromise };
		}
		const commitPromise = existsSync(join(this.gitDir, "HEAD"))
			? new Promise<void>((resolve) => {
					setImmediate(resolve);
				}).then(() => this.checkpoint(label))
			: this.checkpoint(label);
		const gate = async () => {
			await commitPromise;
		};
		return { gate, commitPromise };
	}

	public async finishTurn(commit: string, hadBash?: boolean): Promise<string | null> {
		if (this.disabledReason) return null;
		return await this.withRepoLock(() => {
			let nestedRepoAdded = false;
			const endTree = this.snapshotReadOnlyTreeSha(() => { nestedRepoAdded = true; });
			const list = this.entries();
			for (const entry of list) {
				if (entry.commit === commit) {
					entry.end = endTree;
					if (nestedRepoAdded) entry.nestedRepoAdded = true;
					if (hadBash !== undefined) entry.hadBash = hadBash;
					entry.end_time = Date.now() / 1000;
					if (this.isCaseInsensitive()) {
						const renames = this.detectCaseRenames(commit, entry.caseMismatches);
						if (renames.length > 0) entry.caseRenames = renames;
					}
				}
			}
			this.saveEntries(list);
			return endTree;
		});
	}

	public async discardCheckpoint(commit: string): Promise<void> {
		await this.withRepoLock(() => {
			this.saveEntries(this.entries().filter((entry) => entry.commit !== commit));
		});
	}

	private static parseNullPairs(raw: string): Array<readonly [string, string]> {
		const parts = raw.split("\0").filter(Boolean);
		const out: Array<readonly [string, string]> = [];
		for (let i = 0; i + 1 < parts.length; i += 2) {
			out.push([parts[i]!, parts[i + 1]!]);
		}
		return out;
	}

	public async worktreeDiff(pathSpec?: string): Promise<SnapshotDiffResult | null> {
		if (this.disabledReason) return null;
		const readGit = (args: string[]) => execFileSync(resolveSystemGitBinary(), [...SAFE_GIT_ARGS, ...args], {
			cwd: this.workdir, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		let prefix: string;
		try {
			prefix = readGit(["rev-parse", "--show-prefix"]).replace(/\/$/, "");
		} catch {
			return null;
		}
		const tree = await this.withRepoLock(() => {
			this.ensureRepoInitialized();
			this.borrowProjectObjects();
			try {
				return readGit(["rev-parse", "--verify", prefix ? `HEAD:${prefix}` : "HEAD^{tree}"]);
			} catch {
				return this.runGit(["hash-object", "-w", "-t", "tree", "--stdin"]).trim();
			}
		});
		return await this.diff(tree, { pathSpec });
	}

	public async diff(
		commit: string,
		options?: { readonly toRef?: string; readonly maxChars?: number; readonly pathSpec?: string; readonly paths?: readonly string[] },
	): Promise<SnapshotDiffResult> {
		const maxChars = options?.maxChars ?? 400_000;
		const spec = options?.pathSpec
			? ["--", `:(literal)${options.pathSpec}`]
			: options?.paths && options.paths.length > 0
				? ["--", ...options.paths.map((p) => `:(literal)${p}`)]
				: [];
		return await this.withRepoLock(() => {
			const to = options?.toRef ?? this.snapshotReadOnlyTreeSha();
			const statusPairs = Snapshots.parseNullPairs(
				this.runGit(["diff", "--name-status", "--no-renames", "-z", commit, to, ...spec]),
			);
			const statusMap = new Map<string, string>();
			for (const [st, p] of statusPairs) {
				statusMap.set(p, st);
			}
			const files: SnapshotFileStat[] = [];
			for (const row of this.runGit(["diff", "--numstat", "--no-renames", "-z", commit, to, ...spec]).split("\0")) {
				if (!row) continue;
				const [addedRaw, deletedRaw, ...parts] = row.split("\t");
				const filePath = parts.join("\t");
				if (filePath) {
					files.push({
						path: filePath,
						status: statusMap.get(filePath) ?? "M",
						binary: addedRaw === "-",
						added: addedRaw && /^\d+$/.test(addedRaw) ? Number(addedRaw) : 0,
						deleted: deletedRaw && /^\d+$/.test(deletedRaw) ? Number(deletedRaw) : 0,
					});
				}
			}
			const patch =
				maxChars > 0
					? this.runGit([
							"diff",
							"--no-renames",
							"--no-color",
							"--no-ext-diff",
							"--unified=3",
							commit,
							to,
							...spec,
						])
					: "";
			const cut = patch.length > maxChars;
			return { commit, to, files, patch: patch.slice(0, maxChars), cut };
		});
	}

	private readTreeEntries(commitOrTree: string, paths: readonly string[]): Map<string, TreeEntry> {
		const wanted = new Set(paths);
		const found = new Map<string, TreeEntry>();
		if (paths.length === 0) return found;
		for (let i = 0; i < paths.length; i += 200) {
			const batch = paths.slice(i, i + 200).map((p) => `:(literal)${p}`);
			const raw = this.runGit(["ls-tree", "-r", "-z", "--full-tree", commitOrTree, "--", ...batch]);
			for (const row of raw.split("\0")) {
				if (!row) continue;
				const tab = row.indexOf("\t");
				if (tab < 0) continue;
				const meta = row.slice(0, tab);
				const filePath = row.slice(tab + 1);
				if (!wanted.has(filePath)) continue;
				const parts = meta.split(" ");
				const mode = parts[0];
				const oid = parts[2];
				if (mode && oid) found.set(filePath, { mode, oid });
			}
		}
		return found;
	}

	private readTreeEntriesWithFallback(
		commitOrTree: string,
		paths: readonly string[],
		altPaths: ReadonlyMap<string, string | null | undefined>,
	): { readonly entries: Map<string, TreeEntry>; readonly treePaths: Map<string, string> } {
		const querySet = new Set<string>(paths);
		for (const p of paths) {
			const alt = altPaths.get(p);
			if (alt && alt !== p) querySet.add(alt);
		}
		const raw = this.readTreeEntries(commitOrTree, [...querySet]);
		const entries = new Map<string, TreeEntry>();
		const treePaths = new Map<string, string>();
		for (const p of paths) {
			const exact = raw.get(p);
			if (exact) {
				entries.set(p, exact);
				treePaths.set(p, p);
				continue;
			}
			const alt = altPaths.get(p);
			if (alt && alt !== p) {
				const fallback = raw.get(alt);
				if (fallback) {
					entries.set(p, fallback);
					treePaths.set(p, alt);
				}
			}
		}
		return { entries, treePaths };
	}

	private readBlob(oid: string): Buffer {
		const res = spawnSync(
			this.gitBin,
			[...SAFE_GIT_ARGS, `--git-dir=${this.gitDir}`, "cat-file", "blob", oid],
			{
				cwd: this.workdir,
				env: cleanGitEnv(),
				timeout: SNAPSHOT_TIMEOUT_MS,
				maxBuffer: 32 * 1024 * 1024,
			},
		);
		if (res.error) {
			throw new SnapshotError(res.error.message.slice(0, 500));
		}
		if (res.status !== 0) {
			const stderr = (res.stderr ? res.stderr.toString("utf8") : "").trim().slice(0, 500);
			throw new SnapshotError(stderr || "git cat-file blob failed");
		}
		return res.stdout;
	}

	private asTextBytes(version: PlannedContent): Buffer | null {
		if (version === null) return null;
		let bytes: Buffer;
		if (version instanceof Uint8Array) {
			bytes = Buffer.isBuffer(version) ? version : Buffer.from(version);
		} else {
			if (version.mode !== "100644" && version.mode !== "100755") return null;
			bytes = this.readBlob(version.oid);
		}
		return bytes.includes(0) ? null : bytes;
	}

	private mergeVersions(ours: PlannedContent, base: PlannedContent, theirs: PlannedContent): Buffer | null {
		const oursBytes = this.asTextBytes(ours);
		const baseBytes = this.asTextBytes(base);
		const theirsBytes = this.asTextBytes(theirs);
		if (!oursBytes || !baseBytes || !theirsBytes) return null;
		const tmp = mkdtempSync(join(tmpdir(), "freehand-merge-"));
		try {
			const currentFile = join(tmp, "current");
			const baseFile = join(tmp, "turn-end");
			const otherFile = join(tmp, "turn-start");
			writeFileSync(currentFile, oursBytes);
			writeFileSync(baseFile, baseBytes);
			writeFileSync(otherFile, theirsBytes);
			const res = spawnSync(
				this.gitBin,
				[...SAFE_GIT_ARGS, "merge-file", "-p", currentFile, baseFile, otherFile],
				{
					env: cleanGitEnv(),
					timeout: SNAPSHOT_TIMEOUT_MS,
					maxBuffer: 32 * 1024 * 1024,
				},
			);
			if (res.error || res.status !== 0) return null;
			return res.stdout;
		} catch {
			return null;
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}

	private diffStatsForRef(fromRef: string, toRef: string, paths: readonly string[]): Map<string, SnapshotFileStat> {
		const stats = new Map<string, SnapshotFileStat>();
		for (let i = 0; i < paths.length; i += 200) {
			const batch = paths.slice(i, i + 200).map((p) => `:(literal)${p}`);
			const statusPairs = Snapshots.parseNullPairs(
				this.runGit(["diff", "--name-status", "--no-renames", "-z", fromRef, toRef, "--", ...batch]),
			);
			const statusMap = new Map<string, string>();
			for (const [st, p] of statusPairs) statusMap.set(p, st);
			for (const row of this.runGit(["diff", "--numstat", "--no-renames", "-z", fromRef, toRef, "--", ...batch]).split("\0")) {
				if (!row) continue;
				const [addedRaw, deletedRaw, ...parts] = row.split("\t");
				const filePath = parts.join("\t");
				if (filePath) {
					stats.set(filePath, {
						path: filePath,
						status: statusMap.get(filePath) ?? "M",
						binary: addedRaw === "-",
						added: addedRaw && /^\d+$/.test(addedRaw) ? Number(addedRaw) : 0,
						deleted: deletedRaw && /^\d+$/.test(deletedRaw) ? Number(deletedRaw) : 0,
					});
				}
			}
		}
		return stats;
	}

	/** Sibling sessions can run while this diff is on screen; undo checks again under its lock. */
	public overlapReason(entries: readonly SnapshotCheckpoint[]): string | null {
		const first = entries[0];
		const last = entries.at(-1);
		if (!first || !last) return null;
		const sessionsRoot = dirname(dirname(this.indexPath));
		const myCommits = new Map(entries.map(entry => [entry.commit, entry.owner]));
		for (const sibling of readdirSync(sessionsRoot)) {
			const directory = join(sessionsRoot, sibling);
			const index = join(directory, "snapshots.json");
			if (index === this.indexPath || !existsSync(index)) continue;
			let folder: string | undefined;
			try {
				const config: unknown = JSON.parse(readFileSync(join(directory, "config.json"), "utf8"));
				if (isJsonObject(config) && typeof config["workdir"] === "string") folder = config["workdir"];
			} catch { /* Newer checkpoints store their own physical path. */ }
			let others: SnapshotCheckpoint[];
			try {
				others = readCheckpoints(index);
			} catch (error) {
				if (folder && workspacesOverlap(folder, this.workdir)) {
					return `Cannot verify which session changed these files. ${error instanceof Error ? error.message : String(error)}`;
				}
				continue;
			}
			for (const other of others) {
				if (other.owner && (other.owner !== sibling || myCommits.get(other.commit) === other.owner)) continue;
				if (other.time >= (last.end_time ?? Infinity) || (other.end_time ?? Infinity) <= first.time) continue;
				const root = other.workdir || folder;
				if (root && workspacesOverlap(root, this.workdir)) {
					return "Another session overlapped this turn in the same working tree. Authorship is ambiguous; review the diff in Git or use separate worktrees.";
				}
			}
		}
		return null;
	}

	/**
	 * Plans a line-aware revert across `entries` (oldest first), applying each turn's
	 * inverse edit newest-first so unrelated user edits made between or after turns survive.
	 * Returns `null` for legacy checkpoints without an `end` boundary.
	 */
	private planEntries(entries: readonly SnapshotCheckpoint[]): RestorePlan | null {
		if (!entries.length || entries.some((entry) => !entry.end)) return null;
		if (entries.some((entry) => entry.nestedRepoAdded)) {
			throw new SnapshotError("Cannot restore files: a nested Git repository appeared during the turn. No files were changed; checkpoints were kept.");
		}
		const overlap = this.overlapReason(entries);
		if (overlap) throw new SnapshotError(overlap);

		const first = entries[0]!;
		const nowTree = this.snapshotReadOnlyTreeSha();
		const ownedSet = new Set<string>();
		const entryCaseRenames = new Map<string, Map<string, SnapshotCaseRename>>();
		const caseInsensitive = this.isCaseInsensitive();
		for (const entry of entries) {
			for (const [, p] of Snapshots.parseNullPairs(
				this.runGit(["diff", "--name-status", "--no-renames", "-z", entry.commit, entry.end!]),
			)) {
				ownedSet.add(p);
			}
			if (caseInsensitive && entry.caseRenames && entry.caseRenames.length > 0) {
				const byPath = new Map<string, SnapshotCaseRename>();
				for (const rename of entry.caseRenames) {
					const key = rename.path ?? rename.from;
					ownedSet.add(key);
					byPath.set(key, rename);
				}
				entryCaseRenames.set(entry.commit, byPath);
			}
		}
		const owned = [...ownedSet].sort();
		const currentDiskCase = this.captureDiskCasesForPaths(owned);
		const refs = new Set<string>();
		for (const entry of entries) {
			refs.add(entry.commit);
			refs.add(entry.end!);
		}
		const trees = new Map<string, Map<string, TreeEntry>>();
		for (const ref of refs) {
			trees.set(ref, this.readTreeEntries(ref, owned));
		}
		const nowResolved = caseInsensitive
			? this.readTreeEntriesWithFallback(nowTree, owned, currentDiskCase)
			: { entries: this.readTreeEntries(nowTree, owned), treePaths: new Map<string, string>() };
		const current = nowResolved.entries;
		const currentTreePath = nowResolved.treePaths;
		const steps: PlanStep[] = [];
		for (const path of owned) {
			const nowEntry = current.get(path) ?? null;
			let result: PlannedContent = nowEntry;
			let how: PlanKind = "restore";
			let source = nowTree;
			for (let i = entries.length - 1; i >= 0; i -= 1) {
				const entry = entries[i]!;
				const before = trees.get(entry.commit)?.get(path) ?? null;
				const after = trees.get(entry.end!)?.get(path) ?? null;
				if (sameTreeEntry(before, after)) continue;
				if (samePlannedContent(result, after)) {
					result = before;
					source = entry.commit;
					continue;
				}
				const merged = this.mergeVersions(result, after, before);
				if (merged === null) {
					how = "conflict";
					source = first.commit;
					result = trees.get(source)?.get(path) ?? null;
					break;
				}
				result = merged;
				how = "kept";
			}

			let targetCase: string | undefined;
			let caseNeedsChange = false;
			let removeDiskPath: string | undefined;
			if (caseInsensitive) {
				const nowCase = currentDiskCase.get(path) ?? null;
				const firstCase = first.caseMismatches?.[path] ?? path;
				let expectedEndCase: string | null = trees.get(first.commit)?.has(path) ? firstCase : null;
				for (let i = 0; i < entries.length; i += 1) {
					const entry = entries[i]!;
					const rename = entryCaseRenames.get(entry.commit)?.get(path);
					if (rename) {
						expectedEndCase = rename.to;
					} else if (!trees.get(entry.end!)?.has(path)) {
						expectedEndCase = null;
					} else if (expectedEndCase === null) {
						expectedEndCase = path;
					}
				}
				let plannedCase: string | null = nowCase;
				let caseConflict = false;
				let hadAgentRename = false;
				for (let i = entries.length - 1; i >= 0; i -= 1) {
					const entry = entries[i]!;
					const rename = entryCaseRenames.get(entry.commit)?.get(path);
					if (!rename) continue;
					hadAgentRename = true;
					if (plannedCase === rename.to) {
						plannedCase = rename.from;
					} else if (plannedCase === rename.from) {
						continue;
					} else {
						caseConflict = true;
						break;
					}
				}
				// Deleting an agent-created file whose case the user renamed after the turn conflicts
				// instead of silently deleting the user-renamed file.
				if (!caseConflict && result === null && nowCase !== null && expectedEndCase !== null && nowCase !== expectedEndCase) {
					caseConflict = true;
				}
				if (caseConflict) {
					how = "conflict";
					source = first.commit;
					result = trees.get(source)?.get(path) ?? null;
					plannedCase = result === null ? null : firstCase;
				} else if (how === "conflict") {
					plannedCase = result === null ? null : firstCase;
				} else if (result === null) {
					plannedCase = null;
				} else if (plannedCase === null) {
					plannedCase = firstCase;
				} else if (!hadAgentRename && expectedEndCase !== null && nowCase !== null && nowCase !== expectedEndCase) {
					// Agent only edited content; user renamed casing afterward. Preserve user's filename.
					how = "kept";
				}
				const contentChanged = !(
					samePlannedContent(result, nowEntry) ||
					(result instanceof Uint8Array &&
						(() => {
							const nowText = this.asTextBytes(nowEntry);
							return nowText !== null && Buffer.compare(result, nowText) === 0;
						})())
				);
				caseNeedsChange = plannedCase !== null && plannedCase !== nowCase;
				const caseNeedsPreserveAfterWrite =
					contentChanged && result !== null && plannedCase !== null && plannedCase !== path;
				if (plannedCase !== null && (caseNeedsChange || caseNeedsPreserveAfterWrite)) {
					targetCase = plannedCase;
				}
				if (result === null && nowCase !== null && nowCase !== path) {
					removeDiskPath = nowCase;
				}
			}

			const contentUnchanged =
				samePlannedContent(result, nowEntry) ||
				(result instanceof Uint8Array &&
					(() => {
						const nowText = this.asTextBytes(nowEntry);
						return nowText !== null && Buffer.compare(result, nowText) === 0;
					})());
			if (!contentUnchanged || caseNeedsChange) {
				steps.push({
					path,
					how,
					result,
					source,
					...(removeDiskPath !== undefined ? { removeDiskPath } : {}),
					...(targetCase !== undefined ? { targetCase } : {}),
				});
			}
		}

		// Deterministic fingerprint of the checkpoints and live state (including on-disk case) of every
		// owned path so any restore with an expected preview token refuses if live files changed after preview.
		const hash = createHash("sha256");
		hash.update(JSON.stringify({
			entries: entries.map((e) => [e.commit, e.end]),
			owned: owned.map((p) => {
				const cur = current.get(p);
				const diskCase = currentDiskCase.get(p) ?? null;
				return [p, cur ? `${cur.mode}:${cur.oid}` : null, diskCase];
			}),
			steps: steps.map((s) => [s.path, s.how, s.targetCase ?? null, s.removeDiskPath ?? null]),
		}));
		return { nowTree, current, currentTreePath, currentDiskCase, steps, token: hash.digest("hex") };
	}

	private buildRestoreChecks(steps: readonly PlanStep[], current: ReadonlyMap<string, TreeEntry>): FileChange[] {
		const checks: FileChange[] = [];
		const seen = new Set<string>();
		const pushCheck = (status: string, rel: string | undefined) => {
			if (!rel) return;
			const key = `${status}:${rel}`;
			if (seen.has(key)) return;
			seen.add(key);
			checks.push([status, rel]);
		};
		for (const step of steps) {
			const status = statusForPlan(current.get(step.path) ?? null, step.result);
			pushCheck(status, step.path);
			pushCheck(status, step.targetCase);
			pushCheck(status, step.removeDiskPath);
			pushCheck(status, step.sourcePath);
		}
		return checks;
	}

	private buildPreview(plan: RestorePlan): SnapshotRestorePreview {
		checkRestorePaths(this.workdir, this.buildRestoreChecks(plan.steps, plan.current));

		const stats = new Map<string, SnapshotFileStat>();
		const bySource = new Map<string, string[]>();
		const aliasSteps: PlanStep[] = [];
		for (const step of plan.steps) {
			if (step.result instanceof Uint8Array) continue;
			if (sameTreeEntry(plan.current.get(step.path) ?? null, step.result)) continue;
			const nowPath = plan.currentTreePath.get(step.path) ?? step.path;
			if (nowPath !== step.path) {
				aliasSteps.push(step);
				continue;
			}
			const list = bySource.get(step.source) ?? [];
			list.push(step.path);
			bySource.set(step.source, list);
		}
		for (const [source, paths] of bySource) {
			for (const [filePath, stat] of this.diffStatsForRef(plan.nowTree, source, paths)) {
				stats.set(filePath, stat);
			}
		}
		for (const step of aliasSteps) {
			const nowPath = plan.currentTreePath.get(step.path) ?? step.path;
			const aliased = this.diffStatsForRef(plan.nowTree, step.source, [nowPath]).get(nowPath);
			if (aliased) {
				stats.set(step.path, { ...aliased, path: step.path });
			}
		}

		const files: SnapshotRestoreFileStat[] = [];
		const conflicts: string[] = [];
		for (const step of plan.steps) {
			const status = statusForPlan(plan.current.get(step.path) ?? null, step.result);
			const conflict = step.how === "conflict";
			if (conflict) conflicts.push(step.path);
			let binary = false;
			let added = 0;
			let deleted = 0;
			if (step.result instanceof Uint8Array) {
				const oldBytes = this.asTextBytes(plan.current.get(step.path) ?? null) ?? Buffer.alloc(0);
				const counts = computeLineCounts(oldBytes, step.result);
				added = counts.added;
				deleted = counts.deleted;
			} else {
				const stat = stats.get(step.path);
				if (stat) {
					binary = stat.binary;
					added = stat.added;
					deleted = stat.deleted;
				}
			}
			files.push({
				path: step.path,
				status,
				binary,
				added,
				deleted,
				kept: step.how === "kept",
				conflict,
			});
		}
		return { files, conflicts, token: plan.token };
	}

	private removePath(relPath: string): void {
		const fullTarget = checkWithinRoot(this.workdir, join(this.workdir, relPath));
		safeRemove(this.workdir, fullTarget);
		let parent = dirname(fullTarget);
		while (parent !== this.workdir) {
			const st = lstatSync(parent, { throwIfNoEntry: false });
			if (!st || st.isSymbolicLink() || !st.isDirectory()) break;
			try {
				rmdirSync(parent);
			} catch {
				break;
			}
			parent = dirname(parent);
		}
	}

	private clearDirectoryTarget(relPath: string): void {
		const fullTarget = checkWithinRoot(this.workdir, join(this.workdir, relPath));
		const stat = lstatSync(fullTarget, { throwIfNoEntry: false });
		if (stat?.isDirectory() && !stat.isSymbolicLink()) {
			safeRemove(this.workdir, fullTarget);
		}
	}

	private applyPartialCleanupRetryTransition(
		baseItem: PersistedSafeWriteCleanup,
		retryErr: unknown,
	): PersistedSafeWriteCleanup {
		const wrapperOnly = getVaultWrapperOnlyCleanupId(retryErr);
		if (wrapperOnly) {
			return {
				...baseItem,
				entryDev: wrapperOnly.dev,
				entryIno: wrapperOnly.ino,
			};
		}
		if (!baseItem.markerOnly && baseItem.txName && isTxOnlyRemainingCleanupError(retryErr)) {
			const markerPath = join(dirname(baseItem.path), baseItem.txName);
			return {
				path: markerPath,
				entryName: baseItem.txName,
				txName: null,
				markerOnly: true,
				parentDev: baseItem.parentDev,
				parentIno: baseItem.parentIno,
				winParentId: baseItem.winParentId,
				winEntryId: baseItem.winTxEntryId ?? null,
				winTxEntryId: baseItem.winTxEntryId ?? null,
				entryDev: baseItem.txEntryDev ?? null,
				entryIno: baseItem.txEntryIno ?? null,
				txEntryDev: baseItem.txEntryDev ?? null,
				txEntryIno: baseItem.txEntryIno ?? null,
			};
		}
		return baseItem;
	}

	private settleSafeWriteFailure(err: unknown): {
		readonly message: string;
		readonly options: SnapshotErrorOptions;
	} {
		if (err instanceof SafeWriteAbortCleanupError) {
			try {
				err.retryCleanup();
				const baseErr = err.cancellationError;
				return {
					message: baseErr instanceof Error ? baseErr.message : String(baseErr),
					options: { cause: baseErr },
				};
			} catch (retryErr) {
				const latestCleanupErr = retryErr instanceof Error ? retryErr : err.cleanupError;
				const rawItem: PersistedSafeWriteCleanup = err.pendingCleanup ?? {
					path: err.pendingCleanupPath,
					entryName: basename(err.pendingCleanupPath),
				};
				const settledItem = this.applyPartialCleanupRetryTransition(rawItem, retryErr);
				try {
					this.recordPendingCleanup(settledItem);
				} catch {
					// Preserve original failure details even if recording metadata fails.
				}
				return {
					message: err.message,
					options: {
						cause: err,
						pendingCleanupPath: settledItem.path,
						cleanupError: latestCleanupErr,
					},
				};
			} finally {
				err.disposeCleanupState();
			}
		}
		return {
			message: err instanceof Error ? err.message : String(err),
			options: { cause: err },
		};
	}

	private writeMergedFile(relPath: string, bytes: Uint8Array, onBeforeMutate?: () => void): void {
		try {
			const res = safeWriteBytes(this.workdir, join(this.workdir, relPath), bytes, {
				...(onBeforeMutate ? { onBeforeMutate } : {}),
			});
			if (res.pendingCleanup || res.pendingCleanupPath) {
				try {
					retrySafeWriteCleanup(this.workdir, res);
				} catch (retryErr) {
					const rawItem: PersistedSafeWriteCleanup = res.pendingCleanup ?? {
						path: res.pendingCleanupPath!,
						entryName: basename(res.pendingCleanupPath!),
					};
					this.recordPendingCleanup(this.applyPartialCleanupRetryTransition(rawItem, retryErr));
				} finally {
					res.pendingCleanup?.disposeCleanupState();
				}
			}
		} catch (err) {
			if (err instanceof OutsideRootError) {
				throw new SnapshotError(
					`Cannot restore files: ${relPath} is reached through a link or lies outside ${this.workdir}. No files were changed; checkpoints were kept.`,
					{ cause: err },
				);
			}
			throw err;
		}
	}

	private diskAlreadyMatchesTreeEntry(relPath: string, expected: TreeEntry): boolean {
		try {
			const fullTarget = checkWithinRoot(this.workdir, join(this.workdir, relPath));
			const st = lstatSync(fullTarget, { throwIfNoEntry: false });
			if (!st) return false;
			const hashAlgo = expected.oid.length === 64 ? "sha256" : "sha1";
			if (expected.mode === "120000") {
				if (!st.isSymbolicLink()) return false;
				const linkBytes = readlinkSync(fullTarget, { encoding: "buffer" });
				const oid = createHash(hashAlgo)
					.update(`blob ${linkBytes.length}\0`, "ascii")
					.update(linkBytes)
					.digest("hex");
				return oid === expected.oid;
			}
			if (!st.isFile() || st.isSymbolicLink()) return false;
			if (process.platform !== "win32") {
				const exec = (st.mode & 0o100) !== 0;
				const diskMode = exec ? "100755" : "100644";
				if (expected.mode !== diskMode) return false;
			}
			const bytes = readFileSync(fullTarget);
			const oid = createHash(hashAlgo)
				.update(`blob ${bytes.length}\0`, "ascii")
				.update(bytes)
				.digest("hex");
			return oid === expected.oid;
		} catch {
			return false;
		}
	}

	private rollbackTouchedPaths(
		nowTree: string,
		current: ReadonlyMap<string, TreeEntry>,
		currentTreePath: ReadonlyMap<string, string>,
		currentDiskCase: ReadonlyMap<string, string | null>,
		touched: readonly string[],
	): Error | null {
		const unique = [...new Set(touched)];
		const toRestore: string[] = [];
		try {
			for (const relPath of unique) {
				if (!current.has(relPath)) {
					const fullTarget = checkWithinRoot(this.workdir, join(this.workdir, relPath));
					if (lstatSync(fullTarget, { throwIfNoEntry: false })) {
						this.removePath(relPath);
					}
				} else {
					const expected = current.get(relPath)!;
					if (!this.diskAlreadyMatchesTreeEntry(relPath, expected)) {
						const treePath = currentTreePath.get(relPath) ?? relPath;
						this.clearDirectoryTarget(treePath);
						toRestore.push(treePath);
					}
				}
			}
			for (let i = 0; i < toRestore.length; i += 200) {
				this.runGit([
					"checkout",
					"-f",
					nowTree,
					"--",
					...toRestore.slice(i, i + 200).map((p) => `:(literal)${p}`),
				]);
			}
			if (this.isCaseInsensitive()) {
				for (const relPath of unique) {
					const origCase = currentDiskCase.get(relPath);
					if (origCase) {
						this.renameCaseOnly(origCase);
					}
				}
			}
			return null;
		} catch (err) {
			return err instanceof Error ? err : new Error(String(err));
		}
	}

	private executeSteps(
		steps: readonly PlanStep[],
		current: ReadonlyMap<string, TreeEntry>,
		touched: string[],
	): void {
		// Pass 1: remove files whose target is absent so file<->dir swaps are order-independent.
		for (const step of steps) {
			if (step.result === null) {
				touched.push(step.path);
				this.removePath(step.removeDiskPath ?? step.path);
			}
		}
		// Pass 2: write merged text files atomically and batch git checkouts by source commit.
		const bySource = new Map<string, string[]>();
		for (const step of steps) {
			if (step.result === null) continue;
			if (step.result instanceof Uint8Array) {
				this.writeMergedFile(step.path, step.result, () => {
					touched.push(step.path);
				});
			} else if (!sameTreeEntry(current.get(step.path) ?? null, step.result)) {
				const checkoutPath = step.sourcePath ?? step.path;
				touched.push(step.path);
				this.clearDirectoryTarget(checkoutPath);
				const list = bySource.get(step.source) ?? [];
				list.push(checkoutPath);
				bySource.set(step.source, list);
			}
		}
		for (const [source, paths] of bySource) {
			for (let i = 0; i < paths.length; i += 200) {
				this.runGit([
					"checkout",
					"-f",
					source,
					"--",
					...paths.slice(i, i + 200).map((path) => `:(literal)${path}`),
				]);
			}
		}
		// Pass 3: restore or preserve exact on-disk casing on case-insensitive filesystems.
		if (this.isCaseInsensitive()) {
			for (const step of steps) {
				if (step.result === null || !step.targetCase) continue;
				touched.push(step.path);
				this.renameCaseOnly(step.targetCase);
			}
		}
	}

	private applyPlan(
		plan: RestorePlan,
		options?: { readonly force?: boolean; readonly expectedPreviewToken?: string },
	): FileChange[] {
		const force = options?.force === true;
		const conflicts = plan.steps.filter((step) => step.how === "conflict").map((step) => step.path);
		if (options?.expectedPreviewToken && plan.token !== options.expectedPreviewToken) {
			throw new SnapshotStalePreviewError(conflicts.length > 0 ? conflicts : plan.steps.map((s) => s.path));
		}
		if (conflicts.length > 0 && !force) {
			throw new SnapshotConflict(conflicts);
		}
		const changes: FileChange[] = plan.steps.map((step) => [
			statusForPlan(plan.current.get(step.path) ?? null, step.result),
			step.path,
		]);
		checkRestorePaths(this.workdir, this.buildRestoreChecks(plan.steps, plan.current));

		const touched: string[] = [];
		try {
			this.executeSteps(plan.steps, plan.current, touched);
		} catch (err) {
			const settled = this.settleSafeWriteFailure(err);
			const rollbackErr = this.rollbackTouchedPaths(
				plan.nowTree,
				plan.current,
				plan.currentTreePath,
				plan.currentDiskCase,
				touched,
			);
			if (rollbackErr) {
				const recoveryCommit = this.createBackupCommit(plan.nowTree, "before failed restore");
				const backupCases: Record<string, string> = {};
				for (const p of touched) {
					const diskCase = plan.currentDiskCase.get(p);
					if (diskCase) backupCases[p] = diskCase;
				}
				this.setOverwritten({
					commit: recoveryCommit,
					paths: [...new Set(touched)].sort(),
					...(Object.keys(backupCases).length > 0 ? { backupCases } : {}),
				});
				throw new SnapshotError(
					`Restore failed partway (${settled.message}) and automatic rollback could not finish. Your previous files were saved and can be put back.`,
					settled.options,
				);
			}
			if (err instanceof SnapshotError) throw err;
			throw new SnapshotError(
				`Cannot restore files: ${settled.message}. Previous file contents were restored; checkpoints were kept.`,
				settled.options,
			);
		}

		if (conflicts.length > 0) {
			// Record both the actually-applied post-revert baseline and the pre-revert backup
			// under one GC-reachable chain (backupCommit -> parent baseCommit) so putBack() can
			// safely merge disjoint post-revert edits and refuse overlapping ones.
			const afterTree = this.snapshotReadOnlyTreeSha();
			const baseCommit = this.createCommitFromTree(afterTree, "after forced restore");
			const backupCommit = this.createBackupCommit(plan.nowTree, "before forced restore", baseCommit);
			const backupCases: Record<string, string> = {};
			const baseCases: Record<string, string> = {};
			if (this.isCaseInsensitive()) {
				const afterDiskCase = this.captureDiskCasesForPaths(conflicts);
				for (const p of conflicts) {
					const beforeCase = plan.currentDiskCase.get(p);
					const afterCase = afterDiskCase.get(p);
					if (beforeCase) backupCases[p] = beforeCase;
					if (afterCase) baseCases[p] = afterCase;
				}
			}
			this.setOverwritten({
				commit: backupCommit,
				baseCommit,
				paths: conflicts,
				...(Object.keys(backupCases).length > 0 ? { backupCases } : {}),
				...(Object.keys(baseCases).length > 0 ? { baseCases } : {}),
			});
		} else {
			this.setOverwritten(null);
		}
		return changes;
	}

	private applyRestore(
		commit: string,
		changes?: ReadonlyArray<readonly [string, string]> | null,
		caseRenames?: readonly SnapshotCaseRename[],
	): Array<readonly [string, string]> {
		const targetChanges =
			changes
				? [...changes]
				: Snapshots.parseNullPairs(
						this.runGit(["diff", "--name-status", "--no-renames", "-z", commit, this.snapshotReadOnlyTreeSha()]),
					);
		const caseTargets = caseRenames ?? [];
		const allChecks: FileChange[] = [...targetChanges];
		const existingPaths = new Set(targetChanges.map(([, p]) => p.toLowerCase()));
		const addedCaseOnlyPaths = new Set<string>();
		for (const rename of caseTargets) {
			allChecks.push(["M", rename.from]);
			const lower = rename.from.toLowerCase();
			if (!existingPaths.has(lower)) {
				targetChanges.push(["M", rename.from]);
				existingPaths.add(lower);
				addedCaseOnlyPaths.add(lower);
			}
		}
		checkRestorePaths(this.workdir, allChecks);
		const toCheckout: string[] = [];
		for (const [status, relPath] of targetChanges) {
			if (status === "A") {
				this.removePath(relPath);
			} else if (!addedCaseOnlyPaths.has(relPath.toLowerCase())) {
				this.clearDirectoryTarget(relPath);
				toCheckout.push(relPath);
			}
		}
		for (let i = 0; i < toCheckout.length; i += 200) {
			this.runGit(["checkout", "-f", commit, "--", ...toCheckout.slice(i, i + 200).map(path => `:(literal)${path}`)]);
		}
		if (this.isCaseInsensitive()) {
			for (const rename of caseTargets) {
				this.renameCaseOnly(rename.from);
			}
		}
		return targetChanges;
	}

	private selectRange(commit: string): { readonly range: readonly SnapshotCheckpoint[]; readonly keep: readonly SnapshotCheckpoint[] } {
		const entries = this.entries();
		const at = entries.findIndex((entry) => entry.commit === commit);
		if (at < 0) throw new SnapshotError("The selected checkpoint is no longer available.");
		const range = entries.slice(at);
		if (range.some((entry) => entry.workdir && entry.workdir !== this.workdir)) {
			throw new SnapshotError("The selected checkpoints belong to another working directory.");
		}
		return { range, keep: entries.slice(0, at) };
	}

	public async previewRestoreTo(commit: string): Promise<SnapshotRestorePreview> {
		return await this.withRepoLock(() => {
			const { range } = this.selectRange(commit);
			const plan = this.planEntries(range);
			if (!plan) {
				throw new SnapshotError("These checkpoints have no recorded turn end. Inspect the diff before restoring files.");
			}
			return this.buildPreview(plan);
		});
	}

	public async restoreTo(
		commit: string,
		options?: { readonly requireEnd?: boolean; readonly force?: boolean; readonly expectedPreviewToken?: string },
	): Promise<readonly FileChange[]> {
		const requireEnd = options?.requireEnd ?? true;
		return await this.withRepoLock(() => {
			const { range, keep } = this.selectRange(commit);
			const plan = this.planEntries(range);
			if (requireEnd && !plan) {
				throw new SnapshotError("These checkpoints have no recorded turn end. Inspect the diff before restoring files.");
			}
			const changes = plan
				? this.applyPlan(plan, options)
				: (() => {
					const legacyCases = this.isCaseInsensitive()
						? this.detectCaseRenames(commit, range[0]?.caseMismatches)
						: [];
					const done = this.applyRestore(commit, null, legacyCases);
					this.setOverwritten(null);
					return done;
				})();
			this.saveEntries(keep);
			return changes;
		});
	}

	public async restorePaths(commit: string, paths: readonly string[]): Promise<readonly FileChange[]> {
		return await this.withRepoLock(() => {
			const wanted = new Set(paths);
			if (wanted.size === 0) return [];
			const nowTree = this.snapshotReadOnlyTreeSha();
			const changes = Snapshots.parseNullPairs(
				this.runGit(["diff", "--name-status", "--no-renames", "-z", commit, nowTree]),
			).filter(([, path]) => wanted.has(path));
			return this.applyRestore(commit, changes);
		});
	}

	public async putBack(): Promise<readonly FileChange[]> {
		return await this.withRepoLock(() => {
			const backup = this.readOverwritten();
			if (!backup) {
				throw new SnapshotError("There are no overwritten changes to put back.");
			}
			const paths = [...new Set(backup.paths)].sort();
			const nowTree = this.snapshotReadOnlyTreeSha();
			const currentDiskCase = this.captureDiskCasesForPaths(paths);
			const caseInsensitive = this.isCaseInsensitive();
			const nowResolved = caseInsensitive
				? this.readTreeEntriesWithFallback(nowTree, paths, currentDiskCase)
				: { entries: this.readTreeEntries(nowTree, paths), treePaths: new Map<string, string>() };
			const current = nowResolved.entries;
			const currentTreePath = nowResolved.treePaths;
			const backupAlt = new Map<string, string | undefined>(paths.map((p) => [p, backup.backupCases?.[p]]));
			const targetResolved = caseInsensitive
				? this.readTreeEntriesWithFallback(backup.commit, paths, backupAlt)
				: { entries: this.readTreeEntries(backup.commit, paths), treePaths: new Map<string, string>() };
			const target = targetResolved.entries;
			const targetTreePath = targetResolved.treePaths;

			// Legacy or recovery backups without a valid post-revert baseline cannot distinguish
			// later user edits from the reverted state; never silently overwrite or consume them.
			if (!backup.baseCommit || !hasCheckpoint(this.gitDir, backup.baseCommit, this.gitBin, this.timeoutMs)) {
				const differing = paths.filter((path) => {
					if (!sameTreeEntry(current.get(path) ?? null, target.get(path) ?? null)) return true;
					const savedCase = backup.backupCases?.[path];
					return caseInsensitive && Boolean(savedCase) && currentDiskCase.get(path) !== savedCase;
				});
				if (differing.length === 0) {
					this.setOverwritten(null);
					return [];
				}
				const shown =
					differing.slice(0, 10).join(", ") +
					(differing.length > 10 ? ` and ${differing.length - 10} more` : "");
				throw new SnapshotError(
					`Cannot safely put back ${shown}: this backup has no recorded post-revert baseline, so later edits cannot be verified. Nothing was changed and your backup was kept (commit ${backup.commit.slice(0, 12)}).`,
				);
			}

			const baseAlt = new Map<string, string | undefined>(paths.map((p) => [p, backup.baseCases?.[p]]));
			const baseline = caseInsensitive
				? this.readTreeEntriesWithFallback(backup.baseCommit, paths, baseAlt).entries
				: this.readTreeEntries(backup.baseCommit, paths);
			const steps: PlanStep[] = [];
			const conflicts: string[] = [];

			// All-or-nothing preflight limited strictly to backup.paths.
			for (const path of paths) {
				const nowEntry = current.get(path) ?? null;
				const baseEntry = baseline.get(path) ?? null;
				const targetEntry = target.get(path) ?? null;
				const sourcePath = targetTreePath.get(path);
				const nowCase = currentDiskCase.get(path) ?? null;

				let stepTargetCase: string | undefined;
				let caseNeedsChange = false;
				if (caseInsensitive && backup.backupCases?.[path]) {
					const wantedCase = backup.backupCases[path]!;
					const baseCase = backup.baseCases?.[path] ?? null;
					if (nowCase !== wantedCase) {
						if (baseCase !== null && nowCase !== null && nowCase !== baseCase) {
							conflicts.push(path);
							continue;
						}
						if (targetEntry !== null) {
							caseNeedsChange = true;
							stepTargetCase = wantedCase;
						}
					} else if (targetEntry !== null && wantedCase !== (sourcePath ?? path)) {
						stepTargetCase = wantedCase;
					}
				}
				const removeDiskPath =
					targetEntry === null && nowCase !== null && nowCase !== path ? nowCase : undefined;

				if (sameTreeEntry(nowEntry, targetEntry)) {
					if (caseNeedsChange && stepTargetCase !== undefined) {
						steps.push({
							path,
							how: "restore",
							result: targetEntry,
							source: backup.commit,
							...(sourcePath && sourcePath !== path ? { sourcePath } : {}),
							targetCase: stepTargetCase,
						});
					}
					continue;
				}
				if (sameTreeEntry(nowEntry, baseEntry)) {
					steps.push({
						path,
						how: "restore",
						result: targetEntry,
						source: backup.commit,
						...(sourcePath && sourcePath !== path ? { sourcePath } : {}),
						...(removeDiskPath !== undefined ? { removeDiskPath } : {}),
						...(stepTargetCase !== undefined ? { targetCase: stepTargetCase } : {}),
					});
					continue;
				}
				const merged = this.mergeVersions(nowEntry, baseEntry, targetEntry);
				if (merged === null) {
					conflicts.push(path);
					continue;
				}
				const nowText = this.asTextBytes(nowEntry);
				if (nowText !== null && Buffer.compare(merged, nowText) === 0) {
					if (caseNeedsChange && stepTargetCase !== undefined) {
						steps.push({
							path,
							how: "restore",
							result: targetEntry,
							source: backup.commit,
							...(sourcePath && sourcePath !== path ? { sourcePath } : {}),
							targetCase: stepTargetCase,
						});
					}
					continue;
				}
				steps.push({
					path,
					how: "kept",
					result: merged,
					source: backup.commit,
					...(stepTargetCase !== undefined ? { targetCase: stepTargetCase } : {}),
				});
			}

			if (conflicts.length > 0) {
				const shown =
					conflicts.slice(0, 10).join(", ") +
					(conflicts.length > 10 ? ` and ${conflicts.length - 10} more` : "");
				throw new SnapshotConflict(
					conflicts,
					`${shown} changed after the forced revert, in overlapping lines. Nothing was written, so your newer edits and the backup were kept.`,
				);
			}

			if (steps.length === 0) {
				this.setOverwritten(null);
				return [];
			}

			const changes: FileChange[] = steps.map((step) => [
				statusForPlan(current.get(step.path) ?? null, step.result),
				step.path,
			]);
			checkRestorePaths(this.workdir, this.buildRestoreChecks(steps, current));

			const touched: string[] = [];
			try {
				this.executeSteps(steps, current, touched);
			} catch (err) {
				const settled = this.settleSafeWriteFailure(err);
				const rollbackErr = this.rollbackTouchedPaths(nowTree, current, currentTreePath, currentDiskCase, touched);
				if (rollbackErr) {
					throw new SnapshotError(
						`Put back failed partway (${settled.message}) and automatic rollback could not finish. Your backup was kept (commit ${backup.commit.slice(0, 12)}).`,
						settled.options,
					);
				}
				if (err instanceof SnapshotError) throw err;
				throw new SnapshotError(
					`Cannot put back files: ${settled.message}. Previous file contents were restored and your backup was kept.`,
					settled.options,
				);
			}

			this.setOverwritten(null);
			return changes;
		});
	}

	private selectUndoEntry(
		list: readonly SnapshotCheckpoint[],
		expectedTurn?: string,
	): SnapshotCheckpoint | null {
		const last = expectedTurn === undefined ? list.at(-1) : list.find((entry) => entry.commit === expectedTurn);
		if (expectedTurn !== undefined && (!last?.end || last.hadBash !== true)) {
			throw new SnapshotError("Select a closed turn that ran Bash before undoing files.");
		}
		if (last && list.slice(list.indexOf(last) + 1).some((entry) => !entry.end)) {
			throw new SnapshotError("A later turn has no recorded end. Inspect the changes before restoring files.");
		}
		if (!last) return null;
		if (last.workdir && last.workdir !== this.workdir) {
			throw new SnapshotError("The selected turn belongs to another working directory.");
		}
		return last;
	}

	public async previewUndo(options?: {
		readonly requireEnd?: boolean;
		readonly expectedTurn?: string;
	}): Promise<SnapshotRestorePreview | null> {
		return await this.withRepoLock(() => {
			const list = this.entries();
			const last = this.selectUndoEntry(list, options?.expectedTurn);
			if (!last) return null;
			const plan = this.planEntries([last]);
			if (!plan) {
				if (options?.requireEnd) {
					throw new SnapshotError(
						"This checkpoint has no recorded turn end. Inspect the diff and restore individual files in Git.",
					);
				}
				const nowTree = this.snapshotReadOnlyTreeSha();
				const statusPairs = Snapshots.parseNullPairs(
					this.runGit(["diff", "--name-status", "--no-renames", "-z", last.commit, nowTree]),
				);
				const legacyCases = this.isCaseInsensitive()
					? this.detectCaseRenames(last.commit, last.caseMismatches)
					: [];
				const seenLower = new Set(statusPairs.map(([, p]) => p.toLowerCase()));
				for (const rename of legacyCases) {
					if (!seenLower.has(rename.from.toLowerCase())) {
						statusPairs.push(["M", rename.from]);
						seenLower.add(rename.from.toLowerCase());
					}
				}
				checkRestorePaths(this.workdir, statusPairs);
				const stats = this.diffStatsForRef(nowTree, last.commit, statusPairs.map(([, p]) => p));
				const files: SnapshotRestoreFileStat[] = statusPairs.map(([status, filePath]) => {
					const stat = stats.get(filePath);
					return {
						path: filePath,
						status,
						binary: stat?.binary ?? false,
						added: stat?.added ?? 0,
						deleted: stat?.deleted ?? 0,
						kept: false,
						conflict: false,
					};
				});
				const token = createHash("sha256")
					.update(JSON.stringify({ legacy: true, commit: last.commit, nowTree, legacyCases }))
					.digest("hex");
				return { files, conflicts: [], token };
			}
			return this.buildPreview(plan);
		});
	}

	public async undo(options?: {
		readonly requireEnd?: boolean;
		readonly expectedTurn?: string;
		readonly force?: boolean;
		readonly expectedPreviewToken?: string;
	}): Promise<{
		readonly checkpoint: SnapshotCheckpoint;
		readonly changes: ReadonlyArray<readonly [string, string]>;
		readonly overwritten: readonly string[];
	} | null> {
		return await this.withRepoLock(() => {
			const list = this.entries();
			const last = this.selectUndoEntry(list, options?.expectedTurn);
			if (!last) return null;
			const plan = this.planEntries([last]);
			if (options?.requireEnd && plan === null) {
				throw new SnapshotError(
					"This checkpoint has no recorded turn end. Inspect the diff and restore individual files in Git.",
				);
			}
			const changes = plan
				? this.applyPlan(plan, options)
				: (() => {
					const nowTree = this.snapshotReadOnlyTreeSha();
					const legacyCases = this.isCaseInsensitive()
						? this.detectCaseRenames(last.commit, last.caseMismatches)
						: [];
					if (options?.expectedPreviewToken) {
						const legacyToken = createHash("sha256")
							.update(JSON.stringify({ legacy: true, commit: last.commit, nowTree, legacyCases }))
							.digest("hex");
						if (legacyToken !== options.expectedPreviewToken) {
							throw new SnapshotStalePreviewError(legacyCases.map((r) => r.from));
						}
					}
					const statusPairs = Snapshots.parseNullPairs(
						this.runGit(["diff", "--name-status", "--no-renames", "-z", last.commit, nowTree]),
					);
					const done = this.applyRestore(last.commit, statusPairs, legacyCases);
					this.setOverwritten(null);
					return done;
				})();
			const overwritten = this.readOverwritten()?.paths ?? [];
			this.saveEntries(list.filter((entry) => entry.commit !== last.commit));
			return { checkpoint: last, changes, overwritten };
		});
	}
}
