import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { canonicalExistingDirectory } from "./project-workbench-main.js";
import { isSegmentContained } from "./workspace-project-group.js";
import type {
	GitActionInput,
	GitActionResult,
	GitCommitDiffResult,
	GitCommitEntry,
	GitDiffRequest,
	GitDiffResult,
	GitFileEntry,
	GitRemoteEntry,
	GitStashEntry,
	GitStatusSnapshot,
	GitWorktreeEntry,
} from "./git-workbench-protocol.js";

const execFileAsync = promisify(execFile);

const GIT_NULL_DEVICE = "/dev/null";
const READ_TIMEOUT_MS = 20_000;
const WRITE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 1_000_000;
const MAX_PATCH_CHARS = 400_000;
const MAX_UNTRACKED_DIFF_BYTES = 1_000_000;
const MAX_COMMIT_MESSAGE_CHARS = 10_000;

const READ_GIT_ARGS = [
	"-c", "core.fsmonitor=false",
	"-c", `core.hooksPath=${GIT_NULL_DEVICE}`,
	"-c", "credential.interactive=false",
	"-c", "core.quotePath=false",
	"-c", "diff.external=",
] as const;

const WRITE_GIT_ARGS = [
	"-c", "core.fsmonitor=false",
	"-c", "credential.interactive=false",
	"-c", "core.quotePath=false",
] as const;

export interface GitCommandHooks {
	readonly assertTargetIdle?: (dir: string, options?: { readonly checkTerminals?: boolean }) => void;
	readonly checkGhAvailable?: () => Promise<boolean>;
	readonly runGhPrCreate?: (cwd: string, args: readonly string[]) => Promise<string>;
}

interface ExecResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

function cleanGitEnv(literalPathspecs = true): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (key.toUpperCase().startsWith("GIT_")) continue;
		env[key] = value;
	}
	if (literalPathspecs) env["GIT_LITERAL_PATHSPECS"] = "1";
	env["GIT_TERMINAL_PROMPT"] = "0";
	return env;
}

function extractExecFailure(error: unknown): { code: string | number | undefined; killed: boolean; stdout: string; stderr: string; message: string } {
	if (typeof error !== "object" || error === null) {
		return { code: undefined, killed: false, stdout: "", stderr: "", message: String(error) };
	}
	const record = error as {
		code?: string | number;
		killed?: boolean;
		signal?: string | null;
		stdout?: string | Buffer;
		stderr?: string | Buffer;
		message?: string;
	};
	const stdout = typeof record.stdout === "string" ? record.stdout : Buffer.isBuffer(record.stdout) ? record.stdout.toString("utf8") : "";
	const stderr = typeof record.stderr === "string" ? record.stderr : Buffer.isBuffer(record.stderr) ? record.stderr.toString("utf8") : "";
	return {
		code: record.code,
		killed: Boolean(record.killed || record.signal === "SIGTERM"),
		stdout,
		stderr,
		message: record.message ?? "Git operation failed.",
	};
}

async function runProcess(
	cwd: string,
	command: string,
	args: readonly string[],
	timeoutMs: number,
	literalPathspecs = true,
): Promise<string> {
	try {
		const { stdout } = await execFileAsync(command, [...args], {
			cwd,
			env: cleanGitEnv(literalPathspecs),
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
			timeout: timeoutMs,
			windowsHide: true,
		});
		return stdout.slice(0, MAX_OUTPUT_CHARS);
	} catch (error) {
		const info = extractExecFailure(error);
		if (info.code === "ENOENT") {
			throw new Error(`Could not start ${command}. Is it installed?`);
		}
		if (info.killed) {
			throw new Error("The Git operation timed out. Check Git status before retrying.");
		}
		const detail = (info.stderr || info.stdout || info.message).trim();
		throw new Error(detail ? detail.slice(-4000) : "The Git operation failed.");
	}
}

async function runProcessAllowFailure(
	cwd: string,
	command: string,
	args: readonly string[],
	timeoutMs: number,
): Promise<ExecResult> {
	try {
		const { stdout, stderr } = await execFileAsync(command, [...args], {
			cwd,
			env: cleanGitEnv(),
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
			timeout: timeoutMs,
			windowsHide: true,
		});
		return { stdout: stdout.slice(0, MAX_OUTPUT_CHARS), stderr: stderr.slice(0, 4000), exitCode: 0 };
	} catch (error) {
		const info = extractExecFailure(error);
		if (info.code === "ENOENT") {
			throw new Error(`Could not start ${command}. Is it installed?`);
		}
		if (info.killed) {
			throw new Error("The Git operation timed out. Check Git status before retrying.");
		}
		return {
			stdout: info.stdout.slice(0, MAX_OUTPUT_CHARS),
			stderr: info.stderr.slice(-4000),
			exitCode: typeof info.code === "number" ? info.code : 1,
		};
	}
}

async function gitRead(cwd: string, args: readonly string[], timeoutMs = READ_TIMEOUT_MS): Promise<string> {
	return await runProcess(cwd, "git", [...READ_GIT_ARGS, ...args], timeoutMs);
}

async function gitTryRead(cwd: string, args: readonly string[], timeoutMs = READ_TIMEOUT_MS): Promise<string> {
	try {
		return (await gitRead(cwd, args, timeoutMs)).trim();
	} catch {
		return "";
	}
}

async function gitWrite(cwd: string, args: readonly string[], timeoutMs = WRITE_TIMEOUT_MS, literalPathspecs = true): Promise<string> {
	return await runProcess(cwd, "git", [...WRITE_GIT_ARGS, ...args], timeoutMs, literalPathspecs);
}

async function gitWriteAllowFailure(cwd: string, args: readonly string[], timeoutMs = WRITE_TIMEOUT_MS): Promise<ExecResult> {
	return await runProcessAllowFailure(cwd, "git", [...WRITE_GIT_ARGS, ...args], timeoutMs);
}

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return false;
}

export function webUrlForRemote(remote: string): string | null {
	const trimmed = remote.trim();
	const scp = /^[\w.-]+@([\w.-]+):([\w./-]+?)(?:\.git)?\/?$/.exec(trimmed);
	if (scp && scp[1] && scp[2]) {
		return `https://${scp[1]}/${scp[2]}`;
	}
	const urlMatch = /^(?:https|ssh):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/([\w./-]+?)(?:\.git)?\/?$/.exec(trimmed);
	if (urlMatch && urlMatch[1] && urlMatch[2]) {
		return `https://${urlMatch[1]}/${urlMatch[2]}`;
	}
	return null;
}

export function validateExternalHttpsUrl(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim() || raw.length > 2048 || hasControlChars(raw)) {
		throw new Error("Invalid external URL.");
	}
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new Error("Invalid external URL.");
	}
	if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
		throw new Error("Only HTTPS URLs without embedded credentials can be opened.");
	}
	return parsed.toString();
}

export function validateRemoteName(raw: string): string {
	const name = raw.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(name)) {
		throw new Error("Choose a valid remote name (letters, numbers, dots, underscores, or dashes).");
	}
	return name;
}

export function validateRemoteUrl(raw: string): string {
	const url = raw.trim();
	if (!url || url.length > 2048 || hasControlChars(url) || url.startsWith("-")) {
		throw new Error("Use an HTTPS or user@host:repository Git URL.");
	}
	if (url.startsWith("https://")) {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new Error("Invalid HTTPS remote URL.");
		}
		if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
			throw new Error("Use an HTTPS remote URL without credentials, query parameters, or fragments.");
		}
		return url;
	}
	if (/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:[A-Za-z0-9_./-]+$/.test(url)) {
		return url;
	}
	throw new Error("Use an HTTPS or user@host:repository Git URL without embedded passwords.");
}

export function resolveRepoFilePath(repoRoot: string, rawPath: string, mustExist = false): { readonly rel: string; readonly abs: string } {
	if (typeof rawPath !== "string" || !rawPath || rawPath.length > 2048 || hasControlChars(rawPath)) {
		throw new Error("Invalid repository file path.");
	}
	const canonicalRoot = canonicalExistingDirectory(repoRoot);
	if (!canonicalRoot) throw new Error("Repository folder is unavailable.");
	const candidate = resolve(canonicalRoot, rawPath);
	if (!isSegmentContained(candidate, canonicalRoot)) {
		throw new Error("That path is outside this repository.");
	}
	const rel = relative(canonicalRoot, candidate).split(sep).join("/");
	if (!rel || rel === "." || rel === ".git" || rel.startsWith(".git/") || rel.startsWith("..")) {
		throw new Error("Invalid repository file path.");
	}
	if (mustExist) {
		let real: string;
		try {
			real = realpathSync(candidate);
		} catch {
			throw new Error("That file no longer exists.");
		}
		if (!isSegmentContained(real, canonicalRoot)) {
			throw new Error("That path resolves outside this repository.");
		}
	}
	return { rel, abs: candidate };
}

async function resolveGitRoot(cwd: string): Promise<string | null> {
	const canonicalCwd = canonicalExistingDirectory(cwd);
	if (!canonicalCwd) return null;
	try {
		const raw = (await gitRead(canonicalCwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"])).trim();
		if (!raw) return null;
		return canonicalExistingDirectory(raw);
	} catch {
		return null;
	}
}

async function requireGitRoot(cwd: string): Promise<string> {
	const root = await resolveGitRoot(cwd);
	if (!root) throw new Error("This folder is not inside a Git repository.");
	return root;
}

function parsePorcelainStatus(raw: string): GitFileEntry[] {
	const tokens = raw.split("\0");
	const files: GitFileEntry[] = [];
	let i = 0;
	while (i < tokens.length) {
		const entry = tokens[i++] ?? "";
		if (entry.length < 4) continue;
		const index = entry[0] ?? " ";
		const worktree = entry[1] ?? " ";
		const filePath = entry.slice(3);
		const from = (index === "R" || index === "C" || worktree === "R" || worktree === "C")
			? (tokens[i++] ?? null)
			: null;
		const untracked = index === "?" && worktree === "?";
		const conflicted =
			index === "U" ||
			worktree === "U" ||
			(index === "A" && worktree === "A") ||
			(index === "D" && worktree === "D");
		const staged = !untracked && index !== " ";
		const unstaged = !untracked && worktree !== " ";
		files.push({
			index,
			worktree,
			path: filePath,
			from,
			staged,
			unstaged,
			untracked,
			conflicted,
		});
	}
	return files;
}

function parseWorktrees(raw: string, currentRoot: string): GitWorktreeEntry[] {
	const blocks = raw.trim().split(/\r?\n\r?\n/).filter((block) => block.trim().length > 0);
	const entries: GitWorktreeEntry[] = [];
	for (const [idx, block] of blocks.entries()) {
		let wtPath = "";
		let head = "";
		let branch: string | null = null;
		let detached = false;
		let bare = false;
		let locked = false;
		let prunable = false;
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith("worktree ")) {
				const rawPath = line.slice("worktree ".length).trim();
				wtPath = canonicalExistingDirectory(rawPath) ?? resolve(rawPath);
			} else if (line.startsWith("HEAD ")) {
				head = line.slice("HEAD ".length).trim();
			} else if (line.startsWith("branch ")) {
				const ref = line.slice("branch ".length).trim();
				branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
			} else if (line === "detached") {
				detached = true;
			} else if (line === "bare") {
				bare = true;
			} else if (line === "locked" || line.startsWith("locked ")) {
				locked = true;
			} else if (line.startsWith("prunable")) {
				prunable = true;
			}
		}
		if (!wtPath) continue;
		entries.push({
			path: wtPath,
			head,
			branch,
			detached,
			bare,
			locked,
			prunable,
			isCurrent: wtPath === currentRoot,
			isMain: idx === 0,
		});
	}
	return entries;
}

function parseCommits(raw: string): GitCommitEntry[] {
	const commits: GitCommitEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line) continue;
		const [hash = "", author = "", relativeDate = "", ...subjectParts] = line.split("\t");
		if (!hash) continue;
		commits.push({
			hash,
			author,
			relativeDate,
			subject: subjectParts.join("\t"),
		});
	}
	return commits;
}

function parseStashes(raw: string): GitStashEntry[] {
	const stashes: GitStashEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line) continue;
		const [ref = "", ...summaryParts] = line.split("\t");
		if (!ref) continue;
		stashes.push({ ref, summary: summaryParts.join("\t") });
	}
	return stashes;
}

async function defaultCheckGhAvailable(): Promise<boolean> {
	try {
		await execFileAsync("gh", ["--version"], {
			env: cleanGitEnv(),
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		});
		return true;
	} catch {
		return false;
	}
}

async function resolveDefaultBranch(root: string, remote: string, branches: readonly string[]): Promise<string> {
	if (remote) {
		const head = await gitTryRead(root, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
		if (head) {
			const slash = head.indexOf("/");
			return slash >= 0 ? head.slice(slash + 1) : head;
		}
	}
	for (const candidate of ["main", "master", "trunk"]) {
		if (branches.includes(candidate)) return candidate;
	}
	return branches[0] ?? "";
}

async function validateBranchName(root: string, raw: string): Promise<string> {
	const name = raw.trim();
	if (!name || name.length > 200 || name.startsWith("-") || hasControlChars(name)) {
		throw new Error("Invalid branch name.");
	}
	await gitRead(root, ["check-ref-format", "--branch", name]);
	return name;
}

export async function readGitStatus(cwd: string, hooks: GitCommandHooks = {}): Promise<GitStatusSnapshot> {
	const canonicalCwd = canonicalExistingDirectory(cwd);
	if (!canonicalCwd) {
		return { repo: false, cwd, reason: "Working folder does not exist." };
	}
	const root = await resolveGitRoot(canonicalCwd);
	if (!root) {
		return { repo: false, cwd: canonicalCwd, reason: "This folder is not a Git repository." };
	}

	const [
		porcelainRaw,
		branchRaw,
		branchesRaw,
		worktreesRaw,
		remotesRaw,
		stashesRaw,
		upstreamRaw,
		hasHeadRaw,
		ghAvailable,
	] = await Promise.all([
		gitRead(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]),
		gitTryRead(root, ["branch", "--show-current"]),
		gitTryRead(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]),
		gitTryRead(root, ["worktree", "list", "--porcelain"]),
		gitTryRead(root, ["remote"]),
		gitTryRead(root, ["stash", "list", "--format=%gd%x09%gs"]),
		gitTryRead(root, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
		gitTryRead(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
		(hooks.checkGhAvailable ?? defaultCheckGhAvailable)(),
	]);

	const files = parsePorcelainStatus(porcelainRaw);
	const branches = branchesRaw ? branchesRaw.split(/\r?\n/).filter(Boolean) : [];
	const worktrees = parseWorktrees(worktreesRaw, root);
	const mainWorktree = worktrees[0]?.path ?? root;
	const remoteNames = remotesRaw ? remotesRaw.split(/\r?\n/).filter(Boolean) : [];
	const remotes: GitRemoteEntry[] = await Promise.all(
		remoteNames.map(async (name) => {
			const fetchUrl = await gitTryRead(root, ["remote", "get-url", name]);
			const pushUrl = (await gitTryRead(root, ["remote", "get-url", "--push", name])) || fetchUrl;
			return { name, fetchUrl, pushUrl };
		}),
	);

	let ahead = 0;
	let behind = 0;
	if (upstreamRaw) {
		const counts = (await gitTryRead(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])).split(/\s+/);
		if (counts.length === 2) {
			ahead = Number.parseInt(counts[0] ?? "0", 10) || 0;
			behind = Number.parseInt(counts[1] ?? "0", 10) || 0;
		}
	} else if (branchRaw && hasHeadRaw) {
		ahead = Number.parseInt(await gitTryRead(root, ["rev-list", "--count", "HEAD"]), 10) || 0;
	}

	const primaryRemote = upstreamRaw
		? upstreamRaw.split("/", 1)[0] ?? ""
		: remoteNames.includes("origin")
			? "origin"
			: (remoteNames[0] ?? "");
	const primaryRemoteEntry = remotes.find((r) => r.name === primaryRemote);
	const webUrl = primaryRemoteEntry ? webUrlForRemote(primaryRemoteEntry.fetchUrl) : null;
	const defaultBranch = await resolveDefaultBranch(root, primaryRemote, branches);
	const commitsRaw = hasHeadRaw
		? await gitTryRead(root, ["log", "-30", "--format=%h%x09%an%x09%ar%x09%s"])
		: "";

	return {
		repo: true,
		cwd: canonicalCwd,
		root,
		mainWorktree,
		isLinkedWorktree: mainWorktree !== root,
		branch: branchRaw,
		detached: branchRaw.length === 0,
		defaultBranch,
		branches,
		upstream: upstreamRaw,
		ahead,
		behind,
		files,
		conflicted: files.some((file) => file.conflicted),
		commits: parseCommits(commitsRaw),
		worktrees,
		remotes,
		stashes: parseStashes(stashesRaw),
		primaryRemote,
		webUrl,
		ghAvailable,
	};
}

export async function readGitDiff(cwd: string, request: GitDiffRequest): Promise<GitDiffResult> {
	const root = await requireGitRoot(cwd);
	const { rel, abs } = resolveRepoFilePath(root, request.path, request.untracked);

	if (request.untracked) {
		const lstat = lstatSync(abs);
		if (lstat.isSymbolicLink()) {
			const real = realpathSync(abs);
			if (!isSegmentContained(real, root)) {
				throw new Error("That symlink points outside this repository.");
			}
		}
		const stat = statSync(abs);
		if (!stat.isFile()) {
			throw new Error("Select a regular file to inspect its diff.");
		}
		if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
			throw new Error("This file is too large to show as a diff.");
		}
		const bytes = readFileSync(abs);
		if (bytes.includes(0)) {
			return {
				path: rel,
				staged: false,
				untracked: true,
				patch: "Binary file. Open the file preview instead.",
				cut: false,
				binary: true,
			};
		}
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			return {
				path: rel,
				staged: false,
				untracked: true,
				patch: "Binary file. Open the file preview instead.",
				cut: false,
				binary: true,
			};
		}
		const lines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
		const header = [
			`diff --git a/${rel} b/${rel}`,
			"new file mode 100644",
			"--- /dev/null",
			`+++ b/${rel}`,
			...(lines.length > 0 ? [`@@ -0,0 +1,${lines.length} @@`] : []),
		];
		const fullPatch = [...header, ...lines.map((line) => `+${line}`)].join("\n");
		const cut = fullPatch.length > MAX_PATCH_CHARS;
		return {
			path: rel,
			staged: false,
			untracked: true,
			patch: fullPatch.slice(0, MAX_PATCH_CHARS),
			cut,
			binary: false,
		};
	}

	const args = [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		...(request.staged ? ["--cached"] : []),
		"--",
		rel,
	];
	const raw = await gitRead(root, args);
	const cut = raw.length > MAX_PATCH_CHARS;
	const binary = /^Binary files .* differ$/m.test(raw);
	return {
		path: rel,
		staged: request.staged,
		untracked: false,
		patch: raw.slice(0, MAX_PATCH_CHARS),
		cut,
		binary,
	};
}

export async function readGitCommitDiff(cwd: string, commit: string): Promise<GitCommitDiffResult> {
	const root = await requireGitRoot(cwd);
	const trimmed = commit.trim();
	if (!/^[a-fA-F0-9]{4,64}$/.test(trimmed)) {
		throw new Error("Invalid commit ID.");
	}
	const raw = await gitRead(root, ["show", "--no-ext-diff", "--no-textconv", "--no-color", trimmed, "--"]);
	return {
		commit: trimmed,
		patch: raw.slice(0, MAX_PATCH_CHARS),
		cut: raw.length > MAX_PATCH_CHARS,
	};
}

async function listConflictedFiles(root: string): Promise<string[]> {
	const raw = await gitTryRead(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
	return parsePorcelainStatus(raw)
		.filter((file) => file.conflicted)
		.map((file) => file.path);
}

async function resolvePushArgs(root: string, upstream?: string): Promise<readonly string[]> {
	const branch = await gitTryRead(root, ["branch", "--show-current"]);
	if (!branch) throw new Error("Switch to a branch before pushing.");
	const configuredRemotes = (await gitTryRead(root, ["remote"])).split(/\r?\n/).filter(Boolean);
	if (upstream && upstream.trim()) {
		const remote = validateRemoteName(upstream);
		if (!configuredRemotes.includes(remote)) {
			throw new Error(`Remote "${remote}" is not configured.`);
		}
		return ["push", "--set-upstream", remote, branch];
	}
	const currentUpstream = await gitTryRead(root, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
	if (currentUpstream) {
		return ["push"];
	}
	if (configuredRemotes.length === 0) {
		throw new Error("Add a remote before pushing.");
	}
	const fallback = configuredRemotes.includes("origin") ? "origin" : configuredRemotes[0]!;
	return ["push", "--set-upstream", fallback, branch];
}

export async function runGitAction(
	cwd: string,
	homeDir: string,
	input: GitActionInput,
	hooks: GitCommandHooks = {},
): Promise<GitActionResult> {
	const root = await requireGitRoot(cwd);

	// Read-only navigation action (worktree-open) does not mutate Git state.
	if (input.action === "worktree-open") {
		const target = canonicalExistingDirectory(input.path);
		if (!target) throw new Error("That worktree folder no longer exists.");
		const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain"]), root);
		if (!worktrees.some((wt) => wt.path === target)) {
			throw new Error("That folder is not a worktree of this repository.");
		}
		return { output: `Opened ${target}`, worktreePath: target };
	}

	// All remaining actions mutate the repository or run remote/PR workflows.
	hooks.assertTargetIdle?.(root, { checkTerminals: false });

	switch (input.action) {
		case "stage": {
			if (input.paths.length === 0) throw new Error("Select at least one file to stage.");
			const relPaths = input.paths.map((p) => resolveRepoFilePath(root, p).rel);
			const output = await gitWrite(root, ["add", "--", ...relPaths]);
			return { output };
		}
		case "unstage": {
			if (input.paths.length === 0) throw new Error("Select at least one file to unstage.");
			const relPaths = input.paths.map((p) => resolveRepoFilePath(root, p).rel);
			const hasHead = Boolean(await gitTryRead(root, ["rev-parse", "--verify", "--quiet", "HEAD"]));
			const output = hasHead
				? await gitWrite(root, ["restore", "--staged", "--", ...relPaths])
				: await gitWrite(root, ["rm", "--cached", "--", ...relPaths]);
			return { output };
		}
		case "discard": {
			if (!input.confirm) throw new Error("Confirm discarding unstaged changes.");
			if (input.paths.length === 0) throw new Error("Select at least one tracked file to discard.");
			const relPaths = input.paths.map((p) => resolveRepoFilePath(root, p).rel);
			const output = await gitWrite(root, ["restore", "--worktree", "--", ...relPaths]);
			return { output };
		}
		case "commit": {
			if (!input.confirm) throw new Error("Confirm committing staged changes.");
			const message = input.message.trim();
			if (!message) throw new Error("Write a commit message.");
			const staged = await gitTryRead(root, ["diff", "--cached", "--name-only"]);
			if (!staged) {
				throw new Error("No staged changes to commit. Stage at least one file first.");
			}
			const output = await gitWrite(root, ["commit", "-m", message.slice(0, MAX_COMMIT_MESSAGE_CHARS)]);
			return { output };
		}
		case "switch": {
			const branch = await validateBranchName(root, input.branch);
			const output = await gitWrite(root, ["switch", branch]);
			return { output };
		}
		case "branch-create": {
			const branch = await validateBranchName(root, input.branch);
			const output = await gitWrite(root, ["switch", "-c", branch]);
			return { output };
		}
		case "branch-delete": {
			if (!input.confirm) throw new Error("Confirm deleting this merged branch.");
			const branch = await validateBranchName(root, input.branch);
			const output = await gitWrite(root, ["branch", "--delete", "--", branch]);
			return { output };
		}
		case "merge": {
			if (!input.confirm) throw new Error("Confirm merging this branch.");
			const branch = await validateBranchName(root, input.branch);
			const current = await gitTryRead(root, ["branch", "--show-current"]);
			if (!current) throw new Error("Switch to a branch before merging.");
			if (current === branch) throw new Error("Cannot merge a branch into itself.");
			const res = await gitWriteAllowFailure(root, ["merge", "--no-edit", branch]);
			if (res.exitCode !== 0) {
				const conflictedFiles = await listConflictedFiles(root);
				if (conflictedFiles.length > 0) {
					return {
						output: (res.stdout || res.stderr || "Merge has conflicts.").trim(),
						conflicted: true,
						conflictedFiles,
					};
				}
				throw new Error((res.stderr || res.stdout || "Merge failed.").trim());
			}
			return { output: res.stdout.trim() || `Merged ${branch} into ${current}.` };
		}
		case "merge-back": {
			if (!input.confirm) throw new Error("Confirm merging this worktree branch back into the main folder.");
			const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain"]), root);
			const mainWorktree = worktrees[0]?.path ?? root;
			if (mainWorktree === root) {
				throw new Error("This folder is already the main repository worktree.");
			}
			const branch = await gitTryRead(root, ["branch", "--show-current"]);
			if (!branch) throw new Error("The linked worktree is not on a branch.");
			const wtDirty = await gitRead(root, ["status", "--porcelain=v1", "--untracked-files=no"]);
			if (wtDirty.trim()) {
				throw new Error("Commit the worktree's changes first: only commits are merged.");
			}
			hooks.assertTargetIdle?.(mainWorktree, { checkTerminals: false });
			const targetBranch = await gitTryRead(mainWorktree, ["branch", "--show-current"]);
			if (!targetBranch) throw new Error("The main folder is not on a branch.");
			if (targetBranch === branch) throw new Error("The main folder already has this branch checked out.");
			const mainDirty = await gitRead(mainWorktree, ["status", "--porcelain=v1", "--untracked-files=no"]);
			if (mainDirty.trim()) {
				throw new Error(`The main folder (${mainWorktree}) has uncommitted changes. Commit or stash them, then merge again.`);
			}
			const res = await gitWriteAllowFailure(mainWorktree, ["merge", "--no-ff", "--no-edit", branch]);
			if (res.exitCode !== 0) {
				const conflictedFiles = await listConflictedFiles(mainWorktree);
				await gitWriteAllowFailure(mainWorktree, ["merge", "--abort"]);
				const conflictNote = conflictedFiles.length > 0
					? ` Conflicting files: ${conflictedFiles.join(", ")}.`
					: "";
				throw new Error(
					`The merge into ${targetBranch} conflicts, so it was aborted and nothing changed in ${mainWorktree}.${conflictNote} Merge in a terminal to resolve it.`,
				);
			}
			return {
				output: res.stdout.trim() || `Merged ${branch} into ${targetBranch}.`,
				mergeInfo: { branch, into: targetBranch, main: mainWorktree },
			};
		}
		case "stash": {
			const msg = input.message?.trim() ?? "";
			if (msg && (msg.length > 200 || hasControlChars(msg))) {
				throw new Error("Invalid stash message.");
			}
			const args = msg ? ["stash", "push", "-u", "-m", msg] : ["stash", "push", "-u"];
			const output = await gitWrite(root, args, WRITE_TIMEOUT_MS, false);
			return { output };
		}
		case "stash-pop": {
			if (!input.confirm) throw new Error("Confirm applying and popping the latest stash.");
			const res = await gitWriteAllowFailure(root, ["stash", "pop"]);
			if (res.exitCode !== 0) {
				const conflictedFiles = await listConflictedFiles(root);
				if (conflictedFiles.length > 0) {
					return {
						output: (res.stdout || res.stderr || "Stash pop produced merge conflicts.").trim(),
						conflicted: true,
						conflictedFiles,
					};
				}
				throw new Error((res.stderr || res.stdout || "Could not pop stash.").trim());
			}
			return { output: res.stdout.trim() || "Popped latest stash." };
		}
		case "remote-add": {
			if (!input.confirm) throw new Error("Confirm adding this remote.");
			const name = validateRemoteName(input.name);
			const url = validateRemoteUrl(input.url);
			const output = await gitWrite(root, ["remote", "add", name, url]);
			return { output };
		}
		case "remote-remove": {
			if (!input.confirm) throw new Error("Confirm removing this remote.");
			const name = validateRemoteName(input.name);
			const output = await gitWrite(root, ["remote", "remove", name]);
			return { output };
		}
		case "fetch": {
			if (!input.confirm) throw new Error("Confirm fetching from the configured remote.");
			const args = ["fetch"];
			if (input.remote && input.remote.trim()) {
				const remote = validateRemoteName(input.remote);
				const configured = (await gitTryRead(root, ["remote"])).split(/\r?\n/).filter(Boolean);
				if (!configured.includes(remote)) throw new Error(`Remote "${remote}" is not configured.`);
				args.push(remote);
			}
			const output = await gitWrite(root, args);
			return { output };
		}
		case "pull": {
			if (!input.confirm) throw new Error("Confirm pulling fast-forward updates from the remote.");
			const output = await gitWrite(root, ["pull", "--ff-only"]);
			return { output };
		}
		case "push": {
			if (!input.confirm) throw new Error("Confirm pushing commits to the remote.");
			const args = await resolvePushArgs(root, input.upstream);
			const output = await gitWrite(root, args);
			return { output };
		}
		case "worktree-add": {
			const branch = await validateBranchName(root, input.branch);
			const existingBranches = (await gitTryRead(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]))
				.split(/\r?\n/)
				.filter(Boolean);
			if (existingBranches.includes(branch)) {
				throw new Error(`A branch named "${branch}" already exists. Choose another name.`);
			}
			const base = input.base?.trim() ?? "";
			if (base) {
				if (base.startsWith("-") || hasControlChars(base) || base.length > 200) {
					throw new Error("Invalid base branch or revision.");
				}
				await gitRead(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
			}
			const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain"]), root);
			const mainWorktree = worktrees[0]?.path ?? root;
			const repoSlug = basename(mainWorktree).replace(/[^A-Za-z0-9_.-]/g, "-") || "repository";
			const branchSlug = branch.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60) || "branch";
			const parentDir = join(resolve(homeDir), "worktrees", repoSlug);
			mkdirSync(parentDir, { recursive: true });
			const suffix = randomBytes(3).toString("hex");
			const targetPath = join(parentDir, `${branchSlug}-${suffix}`);
			const args = ["worktree", "add", "-b", branch, targetPath, ...(base ? [base] : [])];
			const output = await gitWrite(root, args);
			const canonicalTarget = canonicalExistingDirectory(targetPath) ?? resolve(targetPath);
			return { output, worktreePath: canonicalTarget };
		}
		case "worktree-remove": {
			if (!input.confirm) throw new Error("Confirm removing this clean worktree.");
			const target = canonicalExistingDirectory(input.path);
			if (!target) throw new Error("That worktree folder no longer exists.");
			const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain"]), root);
			const mainWorktree = worktrees[0]?.path ?? root;
			if (!worktrees.some((wt) => wt.path === target)) {
				throw new Error("That folder is not a worktree of this repository.");
			}
			if (target === root) {
				throw new Error("Cannot remove the currently open worktree. Open another worktree or the main project first.");
			}
			if (target === mainWorktree) {
				throw new Error("Cannot remove the main repository worktree.");
			}
			hooks.assertTargetIdle?.(target, { checkTerminals: true });
			const targetDirty = await gitRead(target, ["status", "--porcelain=v1", "--untracked-files=normal"]);
			if (targetDirty.trim().length > 0) {
				throw new Error(
					"This worktree has uncommitted or untracked changes. Clean or commit them first; dirty worktrees are never force-removed.",
				);
			}
			// Never pass --force / -f: Git itself also enforces a clean worktree.
			const output = await gitWrite(root, ["worktree", "remove", "--", target]);
			return { output, worktreePath: target };
		}
		case "create-pr": {
			if (!input.confirm) throw new Error("Confirm creating a pull request.");
			const status = await readGitStatus(root, hooks);
			if (!status.repo) throw new Error("This folder is not a Git repository.");
			if (!status.branch || status.detached) {
				throw new Error("Switch to a branch before creating a pull request.");
			}
			if (status.defaultBranch && status.branch === status.defaultBranch) {
				throw new Error(`Create a branch for this work first: pull requests go into ${status.defaultBranch}.`);
			}
			if (!status.primaryRemote) {
				throw new Error("Add a remote before creating a pull request.");
			}
			if (!status.webUrl) {
				throw new Error("Pull requests require a GitHub-compatible remote URL (such as https://github.com/owner/repo.git).");
			}
			const base = status.defaultBranch || "main";
			let pushOutput = "";
			if (!status.upstream || status.ahead > 0) {
				const pushArgs = await resolvePushArgs(root, status.primaryRemote);
				pushOutput = await gitWrite(root, pushArgs);
			}
			const title = input.title?.trim() ?? "";
			const body = input.body?.trim() ?? "";
			if (status.ghAvailable) {
				const ghArgs = ["pr", "create", "--head", status.branch, "--base", base];
				if (title) {
					ghArgs.push("--title", title.slice(0, 300), "--body", body.slice(0, 20_000));
				} else {
					ghArgs.push("--fill");
				}
				const ghOut = hooks.runGhPrCreate
					? await hooks.runGhPrCreate(root, ghArgs)
					: await runProcess(root, "gh", ghArgs, WRITE_TIMEOUT_MS);
				const foundUrl = ghOut
					.split(/\s+/)
					.reverse()
					.find((word) => word.startsWith("https://")) ?? "";
				const url = foundUrl ? validateExternalHttpsUrl(foundUrl) : `${status.webUrl}/compare/${encodeURIComponent(base)}...${encodeURIComponent(status.branch)}?expand=1`;
				return {
					output: [pushOutput, ghOut].filter(Boolean).join("\n").trim(),
					pr: { url, created: true, mode: "gh", base, head: status.branch },
				};
			}
			const compareUrl = `${status.webUrl}/compare/${encodeURIComponent(base)}...${encodeURIComponent(status.branch)}?expand=1`;
			return {
				output: pushOutput.trim() || `Compare page ready for ${status.branch} -> ${base}.`,
				pr: { url: compareUrl, created: false, mode: "compare-url", base, head: status.branch },
			};
		}
		default: {
			const _exhaustive: never = input;
			throw new Error(`Unknown Git action: ${String(_exhaustive)}`);
		}
	}
}
