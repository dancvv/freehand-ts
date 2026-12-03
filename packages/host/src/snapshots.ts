import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { freehandHome, isJsonObject, withFileLock } from "@freehand/core";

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
const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "-c", `core.hooksPath=${GIT_NULL_DEVICE}`] as const;
const GIT_IDENTITY_ARGS = [
	"-c",
	"user.name=freehand",
	"-c",
	"user.email=freehand@localhost",
	"-c",
	"commit.gpgsign=false",
] as const;

export class SnapshotError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "SnapshotError";
	}
}

export interface SnapshotCheckpoint {
	commit: string;
	label: string;
	time: number;
	owner?: string;
	end?: string;
	end_time?: number;
	hadBash?: boolean;
	workdir?: string;
}

export interface SnapshotFileStat {
	readonly path: string;
	readonly status: string;
	readonly binary: boolean;
	readonly added: number;
	readonly deleted: number;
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
	return validHash(entry["commit"]) && typeof entry["time"] === "number" && typeof entry["label"] === "string"
		&& (entry["owner"] === undefined || typeof entry["owner"] === "string")
		&& (entry["end"] === undefined || validHash(entry["end"]))
		&& (entry["end_time"] === undefined || typeof entry["end_time"] === "number")
		&& (entry["workdir"] === undefined || typeof entry["workdir"] === "string")
		&& (entry["hadBash"] === undefined || typeof entry["hadBash"] === "boolean");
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

function physicalPath(path: string): string {
	const absolute = resolve(path);
	if (existsSync(absolute)) return realpathSync(absolute);
	const parent = dirname(absolute);
	return parent === absolute ? absolute : join(physicalPath(parent), basename(absolute));
}

function storePath(path: string, homeDir: string): string {
	const key = createHash("sha256").update(path).digest("hex").slice(0, 16);
	return join(homeDir, "snapshots", `${basename(path) || "root"}-${key}`);
}

export function snapshotStoreForWorkdir(workdir: string, homeDir: string = freehandHome()): string {
	return storePath(physicalPath(workdir), homeDir);
}

function hasCheckpoint(repo: string, commit: string): boolean {
	if (!existsSync(join(repo, "HEAD"))) return false;
	try {
		execFileSync("git", [...SAFE_GIT_ARGS, `--git-dir=${repo}`, "cat-file", "-e", `${commit}^{commit}`],
			{ stdio: "ignore", env: cleanGitEnv(), timeout: 5000 });
		return true;
	} catch {
		return false;
	}
}

export class Snapshots {
	public readonly gitDir: string;
	public readonly indexPath: string;
	private readonly sharedStore: string;
	public readonly workdir: string;
	public disabledReason: string | null = null;

	public constructor(options: {
		readonly sessionDir: string;
		readonly workdir: string;
		readonly homeDir?: string;
	}) {
		const session = physicalPath(options.sessionDir);
		const home = options.homeDir ?? freehandHome();
		this.workdir = physicalPath(options.workdir);
		this.sharedStore = storePath(this.workdir, home);
		this.indexPath = join(session, "snapshots.json");
		const own = join(session, "snapshots.git");
		this.gitDir = existsSync(join(own, "HEAD")) ? own : this.previousStore(options.workdir, home);
		if (this.workdir === physicalPath(homedir()) || dirname(this.workdir) === this.workdir) {
			this.disabledReason = `undo is off when working directly in ${this.workdir}`;
		}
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

	private runGit(args: readonly string[], extraEnv?: Readonly<Record<string, string>>): string {
		try {
			return execFileSync(
				"git",
				[
					...SAFE_GIT_ARGS,
					`--git-dir=${this.gitDir}`,
					`--work-tree=${this.workdir}`,
					...GIT_IDENTITY_ARGS,
					...args,
				],
				{
					cwd: this.workdir,
					env: cleanGitEnv(extraEnv),
					encoding: "utf8",
					timeout: SNAPSHOT_TIMEOUT_MS,
					maxBuffer: 32 * 1024 * 1024,
				},
			);
		} catch (err) {
			const msg =
				err && typeof err === "object" && "stderr" in err
					? String((err as { stderr?: unknown }).stderr ?? "")
					: err instanceof Error
						? err.message
						: String(err);
			throw new SnapshotError(msg.trim().slice(0, 500) || "git snapshot command failed");
		}
	}

	private async withRepoLock<T>(fn: () => Promise<T> | T): Promise<T> {
		return await withFileLock(join(this.sharedStore, "freehand.lock"), async () => {
			if (this.gitDir === this.sharedStore) return await fn();
			return await withFileLock(join(this.gitDir, "freehand.lock"), async () => await fn());
		});
	}

	public entries(): SnapshotCheckpoint[] {
		return readCheckpoints(this.indexPath);
	}

	private saveEntries(entries: readonly SnapshotCheckpoint[]): void {
		const temp = `${this.indexPath}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temp, `${JSON.stringify(entries, null, 1)}\n`, { mode: 0o600, flag: "wx" });
			renameSync(temp, this.indexPath);
		} finally {
			rmSync(temp, { force: true });
		}
	}

	private ensureRepoInitialized(): void {
		if (existsSync(join(this.gitDir, "HEAD"))) return;
		mkdirSync(this.gitDir, { recursive: true });
		this.runGit(["init", "-q"]);
		mkdirSync(join(this.gitDir, "info"), { recursive: true });
		appendFileSync(join(this.gitDir, "info", "exclude"), `${ALWAYS_LEFT_OUT.join("\n")}\n`, "utf8");
		writeFileSync(join(this.gitDir, "workdir"), `${this.workdir}\n`, "utf8");
		this.borrowProjectObjects();
	}

	private borrowProjectObjects(): void {
		try {
			const common = execFileSync("git", [...SAFE_GIT_ARGS, "rev-parse", "--git-common-dir"], {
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

	private excludeLargeUntrackedFiles(): void {
		const out = this.runGit(["ls-files", "--others", "--exclude-standard", "-z"]);
		const big: string[] = [];
		for (const relPath of out.split("\0")) {
			if (!relPath) continue;
			try {
				if (statSync(join(this.workdir, relPath)).size > MAX_FILE_BYTES) {
					big.push(relPath);
				}
			} catch {
				continue;
			}
		}
		if (big.length > 0) {
			const rules = big.map((p) => `/${escapeGitignoreLiteral(p)}\n`).join("");
			appendFileSync(join(this.gitDir, "info", "exclude"), rules, "utf8");
		}
	}

	private commitCurrentTree(message: string): string {
		this.ensureRepoInitialized();
		this.excludeLargeUntrackedFiles();
		this.runGit(["add", "-A"]);
		this.runGit(["commit", "-q", "--allow-empty", "--no-verify", "-m", message]);
		return this.runGit(["rev-parse", "HEAD"]).trim();
	}

	private snapshotReadOnlyTreeSha(): string {
		this.ensureRepoInitialized();
		this.excludeLargeUntrackedFiles();
		const tmpIdx = join(tmpdir(), `fh-idx-${process.pid}-${randomUUID().slice(0, 8)}`);
		const mainIdx = join(this.gitDir, "index");
		try {
			if (existsSync(mainIdx)) {
				const st = statSync(mainIdx);
				copyFileSync(mainIdx, tmpIdx);
				// Preserve mainIdx mtime so Git's read-cache.c racy-git check (istate->timestamp) re-hashes same-second edits.
				utimesSync(tmpIdx, st.atime, st.mtime);
			}
			this.runGit(["add", "-A"], { GIT_INDEX_FILE: tmpIdx });
			return this.runGit(["write-tree"], { GIT_INDEX_FILE: tmpIdx }).trim();
		} finally {
			rmSync(tmpIdx, { force: true });
		}
	}

	public async checkpoint(label: string): Promise<string | null> {
		if (this.disabledReason) return null;
		return await this.withRepoLock(() => {
			try {
				mkdirSync(this.workdir, { recursive: true });
				const commit = this.commitCurrentTree(`before: ${label.slice(0, 200)}`);
				const list = this.entries();
				list.push({
					commit,
					label: label.slice(0, 200),
					time: Date.now() / 1000,
					owner: basename(dirname(this.indexPath)),
					workdir: this.workdir,
				});
				this.saveEntries(list);
				return commit;
			} catch (err) {
				this.disabledReason = `undo is off for this session: ${err instanceof Error ? err.message : String(err)}`;
				return null;
			}
		});
	}

	public checkpointAsync(label: string): {
		readonly gate: () => Promise<void>;
		readonly commitPromise: Promise<string | null>;
	} {
		const commitPromise = this.checkpoint(label);
		const gate = async () => {
			await commitPromise;
		};
		return { gate, commitPromise };
	}

	public async finishTurn(commit: string, hadBash?: boolean): Promise<string | null> {
		if (this.disabledReason) return null;
		return await this.withRepoLock(() => {
			const endTree = this.snapshotReadOnlyTreeSha();
			const list = this.entries();
			for (const entry of list) {
				if (entry.commit === commit) {
					entry.end = endTree;
					if (hadBash !== undefined) entry.hadBash = hadBash;
					entry.end_time = Date.now() / 1000;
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
		const readGit = (args: string[]) => execFileSync("git", [...SAFE_GIT_ARGS, ...args], {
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
		options?: { readonly toRef?: string; readonly maxChars?: number; readonly pathSpec?: string },
	): Promise<SnapshotDiffResult> {
		const maxChars = options?.maxChars ?? 400_000;
		const spec = options?.pathSpec ? ["--", `:(literal)${options.pathSpec}`] : [];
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

	private computeSafeChanges(entries: readonly SnapshotCheckpoint[]): Array<readonly [string, string]> | null {
		if (entries.length === 0 || !entries.every((e) => Boolean(e.end))) {
			return null;
		}
		const first = entries[0]!;
		const last = entries.at(-1)!;
		const sessionsRoot = dirname(dirname(this.indexPath));
		if (existsSync(sessionsRoot)) {
			const myCommits = new Map(entries.map((e) => [e.commit, e.owner]));
			for (const sibling of readdirSync(sessionsRoot)) {
				const sibIndex = join(sessionsRoot, sibling, "snapshots.json");
				const sibCfg = join(sessionsRoot, sibling, "config.json");
				if (sibIndex === this.indexPath || !existsSync(sibIndex) || !existsSync(sibCfg)) continue;
				try {
					const cfg: unknown = JSON.parse(readFileSync(sibCfg, "utf8"));
					const folder = isJsonObject(cfg) && typeof cfg["workdir"] === "string" ? physicalPath(cfg["workdir"]) : null;
					let others: SnapshotCheckpoint[];
					try {
						others = readCheckpoints(sibIndex);
					} catch (error) {
						if (folder === this.workdir) throw error;
						continue;
					}
					for (const other of others) {
						if ((other.workdir ?? folder) !== this.workdir) continue;
						if (other.owner && (other.owner !== sibling || myCommits.get(other.commit) === other.owner)) continue;
						const otherEnd = other.end_time ?? Number.POSITIVE_INFINITY;
						if (other.time < (last.end_time ?? Number.POSITIVE_INFINITY) && otherEnd > first.time) {
							throw new SnapshotError(
								"Another session overlapped this turn in the same folder. Authorship is ambiguous; review the diff in Git or use separate worktrees.",
							);
						}
					}
				} catch (err) {
					if (err instanceof SnapshotError) throw err;
				}
			}
		}

		const owned = new Set<string>();
		for (const entry of entries) {
			for (const [, p] of Snapshots.parseNullPairs(
				this.runGit(["diff", "--name-status", "--no-renames", "-z", entry.commit, entry.end!]),
			)) {
				owned.add(p);
			}
		}
		const nowTree = this.snapshotReadOnlyTreeSha();
		const changedAfter = new Set<string>(
			Snapshots.parseNullPairs(
				this.runGit(["diff", "--name-status", "--no-renames", "-z", last.end!, nowTree]),
			).map(([, p]) => p),
		);
		const conflicts = [...owned].filter((p) => changedAfter.has(p)).sort();
		if (conflicts.length > 0) {
			throw new SnapshotError(
				`These files changed after this session's turn: ${conflicts.slice(0, 10).join(", ")}. Nothing was restored.`,
			);
		}
		return Snapshots.parseNullPairs(
			this.runGit(["diff", "--name-status", "--no-renames", "-z", first.commit, nowTree]),
		).filter(([, p]) => owned.has(p));
	}

	private applyRestore(
		commit: string,
		changes?: ReadonlyArray<readonly [string, string]> | null,
	): Array<readonly [string, string]> {
		const targetChanges =
			changes
				? [...changes]
				: Snapshots.parseNullPairs(
						this.runGit(["diff", "--name-status", "--no-renames", "-z", commit, this.snapshotReadOnlyTreeSha()]),
					);
		const toCheckout: string[] = [];
		for (const [status, relPath] of targetChanges) {
			const fullTarget = join(this.workdir, relPath);
			if (status === "A") {
				rmSync(fullTarget, { recursive: true, force: true });
				let parent = dirname(fullTarget);
				while (parent !== this.workdir) {
					try {
						rmdirSync(parent);
					} catch {
						break;
					}
					parent = dirname(parent);
				}
			} else {
				toCheckout.push(relPath);
			}
		}
		for (let i = 0; i < toCheckout.length; i += 200) {
			this.runGit(["checkout", "-f", commit, "--", ...toCheckout.slice(i, i + 200).map(path => `:(literal)${path}`)]);
		}
		return targetChanges;
	}

	public async undo(options?: { readonly requireEnd?: boolean; readonly expectedTurn?: string }): Promise<{
		readonly checkpoint: SnapshotCheckpoint;
		readonly changes: ReadonlyArray<readonly [string, string]>;
	} | null> {
		return await this.withRepoLock(() => {
			const list = this.entries();
			const exact = options?.expectedTurn;
			const last = exact === undefined ? list.at(-1) : list.find(entry => entry.commit === exact);
			if (exact !== undefined && (!last?.end || last.hadBash !== true)) {
				throw new SnapshotError("Select a closed turn that ran Bash before undoing files.");
			}
			if (last && list.slice(list.indexOf(last) + 1).some(entry => !entry.end)) {
				throw new SnapshotError("A later turn has no recorded end. Inspect the changes before restoring files.");
			}
			if (!last) return null;
			if (last.workdir && last.workdir !== this.workdir) throw new SnapshotError("The selected turn belongs to another working directory.");
			const safe = this.computeSafeChanges([last]);
			if (options?.requireEnd && safe === null) {
				throw new SnapshotError(
					"This checkpoint has no recorded turn end. Inspect the diff and restore individual files in Git.",
				);
			}
			const changes = this.applyRestore(last.commit, safe);
			this.saveEntries(list.filter(entry => entry.commit !== last.commit));
			return { checkpoint: last, changes };
		});
	}
}
