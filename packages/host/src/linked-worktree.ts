import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, posix as posixPath, relative, resolve, win32 as win32Path } from "node:path";

let cachedDarwinRealGit: { readonly resolved: string } | null = null;

function isPathSearchContinuationError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	const code = (error as { code?: unknown }).code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES";
}

export function resolveSystemGitBinary(pathEnv: string | undefined = process.env["PATH"]): string {
	if (process.platform !== "darwin") return "git";
	if (process.env["DEVELOPER_DIR"] || process.env["TOOLCHAINS"]) return "git";
	if (pathEnv === undefined || pathEnv.length === 0) return "git";

	let selectsSystemTrampoline = false;
	for (const rawDir of pathEnv.split(delimiter)) {
		if (rawDir.length === 0 || !isAbsolute(rawDir)) {
			return "git";
		}
		const candidate = join(rawDir, "git");
		try {
			const st = statSync(candidate);
			if (!st.isFile() || (st.mode & 0o111) === 0) {
				continue;
			}
			accessSync(candidate, constants.X_OK);
			if (realpathSync(candidate) === "/usr/bin/git") {
				selectsSystemTrampoline = true;
			}
			break;
		} catch (error) {
			if (isPathSearchContinuationError(error)) {
				continue;
			}
			return "git";
		}
	}

	if (!selectsSystemTrampoline) return "git";

	if (
		cachedDarwinRealGit &&
		cachedDarwinRealGit.resolved !== "git" &&
		!statSync(cachedDarwinRealGit.resolved, { throwIfNoEntry: false })?.isFile()
	) {
		cachedDarwinRealGit = null;
	}
	if (!cachedDarwinRealGit) {
		let resolved = "git";
		const cltGit = "/Library/Developer/CommandLineTools/usr/bin/git";
		const xcodeGit = "/Applications/Xcode.app/Contents/Developer/usr/bin/git";
		try {
			const found = execFileSync("/usr/bin/xcrun", ["--find", "git"], {
				encoding: "utf8",
				timeout: 2_000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			if (found && isAbsolute(found) && statSync(found, { throwIfNoEntry: false })?.isFile()) {
				accessSync(found, constants.X_OK);
				resolved = found;
			}
		} catch {
			for (const fallback of [cltGit, xcodeGit]) {
				try {
					if (statSync(fallback, { throwIfNoEntry: false })?.isFile()) {
						accessSync(fallback, constants.X_OK);
						resolved = fallback;
						break;
					}
				} catch {
					// Continue checking fallback candidates.
				}
			}
		}
		cachedDarwinRealGit = { resolved };
	}
	return cachedDarwinRealGit.resolved;
}

export interface LinkedWorktree {
	readonly root: string;
	readonly project: string;
	readonly admin: string;
	readonly common: string;
}

export type WorktreeGitRunner = (cwd: string, args: readonly string[]) => string | null;

interface WorktreeIdentity {
	readonly toplevel: string;
	readonly commonDir: string;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

function runGitWorktreeQuery(cwd: string, args: readonly string[]): string | null {
	try {
		return execFileSync(resolveSystemGitBinary(), ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
			env: cleanGitEnv(),
			encoding: "utf8",
			timeout: 15_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
}

function isSameCanonicalPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
	const pathApi = platform === "win32" ? win32Path : posixPath;
	const normA = pathApi.normalize(a);
	const normB = pathApi.normalize(b);
	return platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

function isStrictlyWithinDir(candidate: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
	const pathApi = platform === "win32" ? win32Path : posixPath;
	const normCandidate = pathApi.normalize(candidate);
	const normDir = pathApi.normalize(dir);
	const compareCandidate = platform === "win32" ? normCandidate.toLowerCase() : normCandidate;
	const compareDir = platform === "win32" ? normDir.toLowerCase() : normDir;
	if (compareCandidate === compareDir) return false;
	const sep = pathApi.sep;
	const prefix = compareDir.endsWith(sep) ? compareDir : compareDir + sep;
	return compareCandidate.startsWith(prefix);
}

function worktreeIdentity(folder: string, runGit: WorktreeGitRunner): WorktreeIdentity | null {
	const output = runGit(folder, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
	if (!output) return null;
	const lines = output.replace(/\r?\n$/u, "").split(/\r?\n/u);
	if (lines.length !== 2 || !lines[0] || !lines[1]) return null;
	try {
		const toplevel = realpathSync(resolve(folder, lines[0]));
		const commonDir = realpathSync(resolve(folder, lines[1]));
		if (!toplevel || !commonDir) return null;
		return { toplevel, commonDir };
	} catch {
		return null;
	}
}

/**
 * Return the canonical root of another live, registered Git worktree belonging to `cwd`'s
 * repository that strictly contains `canonicalCandidate`, or `null` otherwise.
 */
export function findRelatedWorktreeRoot(
	cwd: string,
	canonicalCandidate: string,
	runGit: WorktreeGitRunner = runGitWorktreeQuery,
): string | null {
	let canonicalCwd: string;
	let candidate: string;
	try {
		canonicalCwd = realpathSync(cwd);
		candidate = realpathSync(canonicalCandidate);
	} catch {
		return null;
	}
	let listing: string | null;
	try {
		listing = runGit(canonicalCwd, ["worktree", "list", "--porcelain", "-z"]);
	} catch {
		return null;
	}
	// NUL framing preserves spaces, quotes, and Unicode; truncated output must not grant access.
	if (!listing || !listing.endsWith("\0\0")) return null;

	let source: WorktreeIdentity | null | undefined;
	for (const block of listing.split("\0\0")) {
		if (!block) continue;
		const fields = new Map<string, string>();
		for (const field of block.split("\0")) {
			if (!field) continue;
			const space = field.indexOf(" ");
			if (space >= 0) {
				fields.set(field.slice(0, space), field.slice(space + 1));
			} else {
				fields.set(field, "");
			}
		}
		const raw = fields.get("worktree");
		if (!raw || fields.has("bare") || fields.has("prunable")) continue;
		let root: string;
		try {
			root = realpathSync(resolve(canonicalCwd, raw));
			if (!lstatSync(root).isDirectory()) continue;
		} catch {
			continue;
		}
		if (!isStrictlyWithinDir(candidate, root)) continue;
		if (source === undefined) {
			source = worktreeIdentity(canonicalCwd, runGit);
		}
		if (!source || isSameCanonicalPath(root, source.toplevel)) continue;
		// A stale registration, replaced/symlinked directory, or nested repo is not an authorization.
		const target = worktreeIdentity(root, runGit);
		if (
			!target ||
			!isSameCanonicalPath(target.toplevel, root) ||
			!isSameCanonicalPath(target.commonDir, source.commonDir)
		) {
			continue;
		}
		const relSegments = relative(root, candidate).split(/[\\/]+/u).filter(Boolean);
		if (relSegments.some((segment) => segment.toLowerCase() === ".git")) {
			// Return the owning worktree root so the caller rejects .git internals directly
			// instead of falling through to temp-root checks.
			return root;
		}
		const candidateDir = dirname(candidate);
		if (!isSameCanonicalPath(candidateDir, root)) {
			const dirId = worktreeIdentity(candidateDir, runGit);
			if (
				!dirId ||
				!isSameCanonicalPath(dirId.toplevel, root) ||
				!isSameCanonicalPath(dirId.commonDir, source.commonDir)
			) {
				continue;
			}
		}
		return root;
	}
	return null;
}

export function inRelatedWorktree(
	cwd: string,
	canonicalCandidate: string,
	runGit: WorktreeGitRunner = runGitWorktreeQuery,
): boolean {
	return findRelatedWorktreeRoot(cwd, canonicalCandidate, runGit) !== null;
}

export function linkedWorktree(cwd: string): LinkedWorktree | null {
	try {
		const paths = execFileSync("git", [
			"-c", "core.fsmonitor=false", "-C", cwd, "rev-parse", "--path-format=absolute",
			"--show-toplevel", "--absolute-git-dir", "--git-common-dir",
		], { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
			encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trimEnd().split(/\r?\n/);
		if (paths.length !== 3) return null;
		const [root, admin, common] = paths.map(path => realpathSync(path));
		if (!root || !admin || !common || basename(common) !== ".git" || dirname(admin) !== join(common, "worktrees")) return null;
		const backlink = readFileSync(join(admin, "gitdir"), "utf8").trimEnd();
		if (realpathSync(resolve(admin, backlink)) !== join(root, ".git")) return null;
		return { root, admin, common, project: dirname(common) };
	} catch {
		return null;
	}
}

/** Git recreates the active branch's loose ref and reflog when it commits on a packed branch. */
function refAccess(tree: LinkedWorktree, prepareMounts: boolean): { files: string[]; directories: string[] } {
	const files: string[] = [];
	const directories: string[] = [];
	try {
		const head = readFileSync(join(tree.admin, "HEAD"), "utf8").trim();
		if (!head.startsWith("ref: refs/heads/")) return { files, directories };
		const ref = head.slice("ref: ".length);
		execFileSync("git", ["check-ref-format", ref], { stdio: "ignore", timeout: 3000 });
		const parts = ref.slice("refs/heads/".length).split("/");
		for (const base of [join(tree.common, "refs", "heads"), join(tree.common, "logs", "refs", "heads")]) {
			if (!existsSync(base) || realpathSync(base) !== base) continue;
			let parent = base;
			for (const part of parts.slice(0, -1)) {
				parent = join(parent, part);
				let stat = lstatSync(parent, { throwIfNoEntry: false });
				if (!stat && prepareMounts) {
					// Bind mounts require an existing directory. Create the exact leaf instead of binding all branches.
					mkdirSync(parent, { recursive: true });
					stat = lstatSync(parent);
				}
				if (stat && (!stat.isDirectory() || realpathSync(parent) !== parent)) return { files: [], directories: [] };
				if (!stat) files.push(parent); // Seatbelt can allow Git to create this exact directory.
			}
			const file = join(parent, parts.at(-1)!);
			const stat = lstatSync(file, { throwIfNoEntry: false });
			if (stat && !stat.isFile()) return { files: [], directories: [] };
			files.push(file, file + ".lock");
			directories.push(parent);
		}
	} catch {
		return { files: [], directories: [] };
	}
	return { files, directories };
}

export function worktreeRefFiles(tree: LinkedWorktree): string[] {
	return refAccess(tree, false).files;
}

export function writableGitMetadata(tree: LinkedWorktree, mountRefParents = true): string[] {
	const refs = mountRefParents ? refAccess(tree, true).directories : [];
	return [...new Set([tree.admin, join(tree.common, "objects"), ...refs])]
		.filter(dir => existsSync(dir) && realpathSync(dir) === dir);
}
