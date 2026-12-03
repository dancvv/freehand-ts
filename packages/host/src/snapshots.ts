import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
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

const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false"] as const;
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
	owner: string;
	end?: string;
	end_time?: number;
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

function cleanGitEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined && !k.startsWith("GIT_")) {
			out[k] = v;
		}
	}
	return { ...out, ...extra };
}

function escapeGitignoreLiteral(filePath: string): string {
	let out = "";
	for (const ch of filePath) {
		if ("*?[]\\!#".includes(ch)) out += `\\${ch}`;
		else out += ch;
	}
	return out.endsWith(" ") ? `${out.slice(0, -1)}\\ ` : out;
}

export function snapshotStoreForWorkdir(workdir: string, homeDir: string = freehandHome()): string {
	const resolved = resolve(workdir);
	const key = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
	const folderName = basename(resolved) || "root";
	return join(homeDir, "snapshots", `${folderName}-${key}`);
}

export class Snapshots {
	public readonly gitDir: string;
	public readonly indexPath: string;
	public readonly workdir: string;
	public disabledReason: string | null = null;

	public constructor(options: {
		readonly sessionDir: string;
		readonly workdir: string;
		readonly homeDir?: string;
	}) {
		const legacyOwn = join(options.sessionDir, "snapshots.git");
		this.workdir = resolve(options.workdir);
		this.gitDir = existsSync(join(legacyOwn, "HEAD"))
			? legacyOwn
			: snapshotStoreForWorkdir(this.workdir, options.homeDir);
		this.indexPath = join(options.sessionDir, "snapshots.json");
		const userHome = resolve(homedir());
		if (this.workdir === userHome || this.workdir === resolve("/")) {
			this.disabledReason = `undo is off when working directly in ${this.workdir}`;
		}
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
		mkdirSync(this.gitDir, { recursive: true });
		return await withFileLock(join(this.gitDir, "freehand.lock"), async () => await fn());
	}

	public entries(): SnapshotCheckpoint[] {
		try {
			const raw: unknown = JSON.parse(readFileSync(this.indexPath, "utf8"));
			if (!Array.isArray(raw)) return [];
			return raw.filter(isJsonObject) as unknown as SnapshotCheckpoint[];
		} catch {
			return [];
		}
	}

	private saveEntries(entries: readonly SnapshotCheckpoint[]): void {
		writeFileSync(this.indexPath, `${JSON.stringify(entries, null, 1)}\n`, "utf8");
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

	public async finishTurn(commit: string): Promise<string | null> {
		if (this.disabledReason) return null;
		return await this.withRepoLock(() => {
			const endTree = this.snapshotReadOnlyTreeSha();
			const list = this.entries();
			for (const entry of list) {
				if (entry.commit === commit) {
					entry.end = endTree;
					entry.end_time = Date.now() / 1000;
				}
			}
			this.saveEntries(list);
			return endTree;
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

	public async diff(
		commit: string,
		options?: { readonly toRef?: string; readonly maxChars?: number; readonly pathSpec?: string },
	): Promise<SnapshotDiffResult> {
		const maxChars = options?.maxChars ?? 400_000;
		const spec = options?.pathSpec ? ["--", options.pathSpec] : [];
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
				const [addedRaw, deletedRaw, filePath] = row.split("\t");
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
			const myCommits = new Set(entries.map((e) => e.commit));
			for (const sibling of readdirSync(sessionsRoot)) {
				const sibIndex = join(sessionsRoot, sibling, "snapshots.json");
				const sibCfg = join(sessionsRoot, sibling, "config.json");
				if (sibIndex === this.indexPath || !existsSync(sibIndex) || !existsSync(sibCfg)) continue;
				try {
					const others: unknown = JSON.parse(readFileSync(sibIndex, "utf8"));
					const cfg: unknown = JSON.parse(readFileSync(sibCfg, "utf8"));
					if (!Array.isArray(others) || !isJsonObject(cfg)) continue;
					if (resolve(String(cfg["workdir"] ?? "/")) !== this.workdir) continue;
					for (const other of others) {
						if (!isJsonObject(other) || myCommits.has(String(other["commit"] ?? ""))) continue;
						const oStart = typeof other["time"] === "number" ? other["time"] : 0;
						const oEnd = typeof other["end_time"] === "number" ? other["end_time"] : Number.POSITIVE_INFINITY;
						if (oStart < (last.end_time ?? Number.POSITIVE_INFINITY) && oEnd > first.time) {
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
				while (parent !== this.workdir && existsSync(parent)) {
					try {
						if (readdirSync(parent).length === 0) {
							unlinkSync(parent);
						} else {
							break;
						}
					} catch {
						try {
							if (readdirSync(parent).length === 0) {
								rmSync(parent, { recursive: true });
							} else {
								break;
							}
						} catch {
							break;
						}
					}
					parent = dirname(parent);
				}
			} else {
				toCheckout.push(relPath);
			}
		}
		for (let i = 0; i < toCheckout.length; i += 200) {
			this.runGit(["checkout", "-f", commit, "--", ...toCheckout.slice(i, i + 200)]);
		}
		return targetChanges;
	}

	public async undo(options?: { readonly requireEnd?: boolean }): Promise<{
		readonly checkpoint: SnapshotCheckpoint;
		readonly changes: ReadonlyArray<readonly [string, string]>;
	} | null> {
		const list = this.entries();
		if (list.length === 0) return null;
		const last = list.at(-1)!;
		return await this.withRepoLock(() => {
			const safe = this.computeSafeChanges([last]);
			if (options?.requireEnd && safe === null) {
				throw new SnapshotError(
					"This checkpoint has no recorded turn end. Inspect the diff and restore individual files in Git.",
				);
			}
			const changes = this.applyRestore(last.commit, safe);
			this.saveEntries(list.slice(0, -1));
			return { checkpoint: last, changes };
		});
	}
}
