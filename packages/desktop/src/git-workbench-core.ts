import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { resolveSystemGitBinary } from "@freehandts/host";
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
	GitPrPlan,
	GitPushExpectation,
	GitPushPlanMode,
	GitRemoteEntry,
	GitStashEntry,
	GitStatusSnapshot,
	GitWorktreeEntry,
} from "./git-workbench-protocol.js";

const execFileAsync = promisify(execFile);

const GIT_NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const READ_TIMEOUT_MS = 20_000;
const WRITE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 1_000_000;
const MAX_PATCH_CHARS = 400_000;
const MAX_UNTRACKED_DIFF_BYTES = 1_000_000;
const MAX_COMMIT_MESSAGE_CHARS = 10_000;

const READ_GIT_ARGS = [
	"--no-optional-locks",
	"-c", "core.fsmonitor=false",
	"-c", `core.hooksPath=${GIT_NULL_DEVICE}`,
	"-c", "log.showSignature=false",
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
		const upper = key.toUpperCase();
		if (upper.startsWith("GIT_") || upper === "GH_REPO") continue;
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
	customEnv?: NodeJS.ProcessEnv,
): Promise<string> {
	try {
		const effectiveEnv = customEnv ?? cleanGitEnv(literalPathspecs);
		const execCommand = command === "git" ? resolveSystemGitBinary(effectiveEnv["PATH"]) : command;
		const { stdout } = await execFileAsync(execCommand, [...args], {
			cwd,
			env: effectiveEnv,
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
		const execCommand = command === "git" ? resolveSystemGitBinary() : command;
		const { stdout, stderr } = await execFileAsync(execCommand, [...args], {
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

const GIT_FILTER_DISCOVERY_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_CONFIG_SNAPSHOT_MAX_BUFFER = 32 * 1024 * 1024;

const WORKTREE_PRIVATE_GIT_ENTRIES = new Set([
	"HEAD",
	"index",
	"ORIG_HEAD",
	"MERGE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"BISECT_LOG",
	"BISECT_NAMES",
	"BISECT_START",
	"BISECT_TERMS",
	"AUTO_MERGE",
	"rebase-merge",
	"rebase-apply",
	"sequencer",
]);

function extractValidatedFilterName(key: string): string {
	const lastDot = key.lastIndexOf(".");
	if (lastDot <= "filter.".length || lastDot === key.length - 1) {
		throw new Error("Repository configures an invalid Git filter key; automatic Git read was refused.");
	}
	const name = key.slice("filter.".length, lastDot);
	if (!name || hasControlChars(name) || name.includes("=")) {
		throw new Error("Repository configures an unsupported Git filter name; automatic Git read was refused.");
	}
	return name;
}

export async function listConfiguredGitFilters(cwd: string): Promise<string[]> {
	let stdout: string;
	try {
		const res = await execFileAsync(
			resolveSystemGitBinary(),
			[...WRITE_GIT_ARGS, "config", "-z", "--includes", "--name-only", "--get-regexp", "^filter\\."],
			{
				cwd,
				env: cleanGitEnv(),
				encoding: "utf8",
				maxBuffer: GIT_FILTER_DISCOVERY_MAX_BUFFER,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			},
		);
		stdout = res.stdout;
	} catch (error) {
		const info = extractExecFailure(error);
		if (info.code === 1 && !info.killed && info.stderr.trim() === "") {
			return [];
		}
		if (info.code === "ENOENT") {
			throw new Error("Could not start git. Is it installed?");
		}
		const detail = info.stderr.trim();
		throw new Error(
			detail
				? `Could not safely inspect Git filters: ${detail.slice(-500)}`
				: "Could not safely inspect Git filters; automatic Git read was refused.",
		);
	}
	if (!stdout) return [];
	const names = new Set<string>();
	for (const entry of stdout.split("\0")) {
		if (!entry) continue;
		const key = entry.trim();
		if (!key) continue;
		if (!key.toLowerCase().startsWith("filter.")) {
			throw new Error("Unexpected key returned while inspecting Git filters; automatic Git read was refused.");
		}
		names.add(extractValidatedFilterName(key));
	}
	return [...names].sort();
}

export function noFilterArgs(filterNames: readonly string[]): string[] {
	const out: string[] = [];
	for (const name of filterNames) {
		out.push(
			"-c", `filter.${name}.clean=`,
			"-c", `filter.${name}.smudge=`,
			"-c", `filter.${name}.process=`,
			"-c", `filter.${name}.required=false`,
		);
	}
	return out;
}

const READ_RELEVANT_CONFIG_SECTIONS = new Set([
	"core",
	"extensions",
	"index",
	"feature",
	"i18n",
	"attr",
	"checkout",
	"submodule",
]);

const COMMON_GIT_READ_ENTRIES = [
	"objects",
	"refs",
	"packed-refs",
	"info",
	"shallow",
	"reftable",
	"grafts",
] as const;

const COMMON_GIT_PUSH_ENTRIES = [
	...COMMON_GIT_READ_ENTRIES,
	"hooks",
	"logs",
] as const;

function stripGitLineTerminator(raw: string): string {
	return process.platform === "win32" ? raw.replace(/\r?\n$/, "") : raw.replace(/\n$/, "");
}

function hasConfigControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
			return true;
		}
	}
	return false;
}

function encodeFrozenGitConfigEntry(rawEntry: string): string {
	const nl = rawEntry.indexOf("\n");
	const key = nl < 0 ? rawEntry : rawEntry.slice(0, nl);
	const val = nl < 0 ? null : rawEntry.slice(nl + 1);
	const firstDot = key.indexOf(".");
	const lastDot = key.lastIndexOf(".");
	if (firstDot <= 0 || lastDot < firstDot || lastDot === key.length - 1 || hasControlChars(key)) {
		throw new Error("Unsupported Git configuration key encountered during read.");
	}
	const section = key.slice(0, firstDot);
	const variable = key.slice(lastDot + 1);
	if (!/^[A-Za-z0-9-]+$/.test(section) || !/^[A-Za-z][A-Za-z0-9-]*$/.test(variable)) {
		throw new Error("Unsupported Git configuration syntax encountered during read.");
	}
	const header =
		firstDot === lastDot
			? `[${section}]`
			: `[${section} "${key.slice(firstDot + 1, lastDot).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]`;
	if (val === null) {
		return `${header}\n\t${variable}\n`;
	}
	// Git's quoted config value parser supports \\, \", \n, \t, and \b; literal CR is preserved verbatim.
	const escapedVal = val
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("\n", "\\n")
		.replaceAll("\t", "\\t")
		.replaceAll("\b", "\\b");
	return `${header}\n\t${variable} = "${escapedVal}"\n`;
}

const GIT_INDEX_MAGIC = Buffer.from("DIRC", "ascii");
const GIT_SPLIT_LINK_TAG = Buffer.from("link", "ascii");
const VALID_SHARED_INDEX_NAME_RE = /^sharedindex\.([0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_GIT_INDEX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const MAX_PUSH_URL_CHARS = 2048;
const MAX_PUSH_URL_OUTPUT_BYTES = 256 * 1024;

function readValidatedGitIndexFromFd(
	filePath: string,
): { readonly bytes: Buffer; readonly atime: Date; readonly mtime: Date } | null {
	const lst = lstatSync(filePath, { throwIfNoEntry: false });
	if (!lst || !lst.isFile() || lst.isSymbolicLink() || lst.size < 12 || lst.size > MAX_GIT_INDEX_SNAPSHOT_BYTES) {
		return null;
	}
	let fd: number;
	try {
		fd = openSync(
			filePath,
			constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
		);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size < 12 || st.size > MAX_GIT_INDEX_SNAPSHOT_BYTES) {
			return null;
		}
		const maxRead = MAX_GIT_INDEX_SNAPSHOT_BYTES + 1;
		const chunks: Buffer[] = [];
		let total = 0;
		const scratch = Buffer.allocUnsafe(Math.min(65_536, Math.max(4096, st.size + 1)));
		while (total < maxRead) {
			const toRead = Math.min(scratch.length, maxRead - total);
			const n = readSync(fd, scratch, 0, toRead, null);
			if (n <= 0) break;
			chunks.push(Buffer.from(scratch.subarray(0, n)));
			total += n;
		}
		if (total < 12 || total > MAX_GIT_INDEX_SNAPSHOT_BYTES) {
			return null;
		}
		const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
		if (!bytes.subarray(0, 4).equals(GIT_INDEX_MAGIC)) {
			return null;
		}
		return { bytes, atime: st.atime, mtime: st.mtime };
	} finally {
		closeSync(fd);
	}
}

function snapshotValidatedGitIndexes(gitDir: string, snapDir: string): void {
	const indexPath = join(gitDir, "index");
	const indexStat = lstatSync(indexPath, { throwIfNoEntry: false });
	if (!indexStat) {
		return;
	}
	const snapIdx = readValidatedGitIndexFromFd(indexPath);
	if (!snapIdx) {
		throw new Error("Repository Git index failed snapshot validation; operation was refused.");
	}
	const dstIndex = join(snapDir, "index");
	writeFileSync(dstIndex, snapIdx.bytes, { mode: 0o600, flag: "wx" });
	try {
		utimesSync(dstIndex, snapIdx.atime, snapIdx.mtime);
	} catch {
		// Preserve index timestamp for stat-cache parity when supported.
	}

	const candidates = new Set<string>();
	let pos = 12;
	while ((pos = snapIdx.bytes.indexOf(GIT_SPLIT_LINK_TAG, pos)) !== -1) {
		if (pos + 28 <= snapIdx.bytes.length) {
			const extSize = snapIdx.bytes.readUInt32BE(pos + 4);
			if (extSize >= 20 && pos + 8 + extSize <= snapIdx.bytes.length) {
				candidates.add(`sharedindex.${snapIdx.bytes.subarray(pos + 8, pos + 28).toString("hex")}`);
				if (extSize >= 32 && pos + 40 <= snapIdx.bytes.length) {
					candidates.add(`sharedindex.${snapIdx.bytes.subarray(pos + 8, pos + 40).toString("hex")}`);
				}
			}
		}
		pos += 1;
	}
	for (const name of candidates) {
		if (!VALID_SHARED_INDEX_NAME_RE.test(name)) continue;
		const sharedSrc = join(gitDir, name);
		if (!lstatSync(sharedSrc, { throwIfNoEntry: false })) continue;
		const shared = readValidatedGitIndexFromFd(sharedSrc);
		if (!shared) {
			throw new Error("Repository shared Git index failed snapshot validation; operation was refused.");
		}
		const dst = join(snapDir, name);
		writeFileSync(dst, shared.bytes, { mode: 0o600, flag: "wx" });
		try {
			utimesSync(dst, shared.atime, shared.mtime);
		} catch {
			// Snapshot copy mtime hint is best-effort.
		}
	}
}

function linkOrCopyGitEntry(src: string, dst: string): "linked" | "copied" | "skipped" {
	const st = lstatSync(src, { throwIfNoEntry: false });
	if (!st) return "skipped";
	if (existsSync(dst) || lstatSync(dst, { throwIfNoEntry: false })) {
		unlinkSync(dst);
	}
	if (st.isDirectory()) {
		symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
		return "linked";
	}
	try {
		symlinkSync(src, dst, "file");
		return "linked";
	} catch {
		copyFileSync(src, dst);
		return "copied";
	}
}

interface GitMetadataSnapshot {
	readonly gitDir: string;
	readonly commonDir: string;
	readonly rawConfig: string;
	readonly rawConfigBuf: Buffer;
}

interface FrozenGitReadContext {
	readonly filterNames: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly rawConfig: string;
	readonly rawConfigBuf: Buffer;
	readonly commonDir: string;
}

async function readFullGitConfigBuffer(root: string): Promise<Buffer | null> {
	try {
		const res = await execFileAsync(resolveSystemGitBinary(), [...WRITE_GIT_ARGS, "config", "-z", "--includes", "--list"], {
			cwd: root,
			env: cleanGitEnv(),
			encoding: "buffer",
			maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
			timeout: READ_TIMEOUT_MS,
			windowsHide: true,
		});
		return res.stdout;
	} catch {
		return null;
	}
}

function throwGitMetadataSnapshotError(error: unknown): never {
	const info = extractExecFailure(error);
	if (info.code === "ENOENT") {
		throw new Error("Could not start git. Is it installed?");
	}
	const detail = (info.stderr || info.message).trim();
	throw new Error(
		detail
			? `Could not safely snapshot Git configuration: ${detail.slice(-500)}`
			: "Could not safely snapshot Git configuration; automatic Git read was refused.",
	);
}

function directStandardGitDir(root: string): string | null {
	const dotGit = join(root, ".git");
	const st = lstatSync(dotGit, { throwIfNoEntry: false });
	if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;
	if (existsSync(join(dotGit, "commondir"))) return null;
	if (!lstatSync(join(dotGit, "HEAD"), { throwIfNoEntry: false })?.isFile()) return null;
	return dotGit;
}

async function resolveGitDirsExact(
	root: string,
	gitBin: string,
	env: NodeJS.ProcessEnv,
): Promise<{ readonly gitDir: string; readonly commonDir: string }> {
	const [gitDirOut, commonDirOut] = await Promise.all([
		execFileAsync(
			gitBin,
			[...WRITE_GIT_ARGS, "rev-parse", "--path-format=absolute", "--git-dir"],
			{
				cwd: root,
				env,
				encoding: "utf8",
				maxBuffer: 1024 * 1024,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			},
		),
		execFileAsync(
			gitBin,
			[...WRITE_GIT_ARGS, "rev-parse", "--path-format=absolute", "--git-common-dir"],
			{
				cwd: root,
				env,
				encoding: "utf8",
				maxBuffer: 1024 * 1024,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			},
		),
	]);
	const gitDir = stripGitLineTerminator(gitDirOut.stdout);
	const commonDir = stripGitLineTerminator(commonDirOut.stdout);
	if (!gitDir || !commonDir) {
		throw new Error("Could not resolve Git metadata directories.");
	}
	return { gitDir, commonDir };
}

async function readGitMetadataSnapshot(root: string): Promise<GitMetadataSnapshot> {
	try {
		const gitBin = resolveSystemGitBinary();
		const env = cleanGitEnv();
		const stdGitDir = directStandardGitDir(root);
		if (stdGitDir !== null) {
			const cfgOut = await execFileAsync(gitBin, [...WRITE_GIT_ARGS, "config", "-z", "--includes", "--list"], {
				cwd: root,
				env,
				encoding: "buffer",
				maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			});
			return {
				gitDir: stdGitDir,
				commonDir: stdGitDir,
				rawConfig: cfgOut.stdout.toString("utf8"),
				rawConfigBuf: cfgOut.stdout,
			};
		}
		const [dirs, cfgOut] = await Promise.all([
			resolveGitDirsExact(root, gitBin, env),
			execFileAsync(gitBin, [...WRITE_GIT_ARGS, "config", "-z", "--includes", "--list"], {
				cwd: root,
				env,
				encoding: "buffer",
				maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			}),
		]);
		return {
			gitDir: dirs.gitDir,
			commonDir: dirs.commonDir,
			rawConfig: cfgOut.stdout.toString("utf8"),
			rawConfigBuf: cfgOut.stdout,
		};
	} catch (error) {
		return throwGitMetadataSnapshotError(error);
	}
}

async function resolveGitRepoAndMetadata(
	canonicalCwd: string,
): Promise<{ readonly root: string; readonly metadata: GitMetadataSnapshot } | null> {
	const gitBin = resolveSystemGitBinary();
	const env = cleanGitEnv();
	const [revSettled, cfgSettled] = await Promise.allSettled([
		execFileAsync(
			gitBin,
			[...READ_GIT_ARGS, "rev-parse", "--path-format=absolute", "--show-toplevel"],
			{
				cwd: canonicalCwd,
				env,
				encoding: "utf8",
				maxBuffer: 1024 * 1024,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			},
		),
		execFileAsync(gitBin, [...WRITE_GIT_ARGS, "config", "-z", "--includes", "--list"], {
			cwd: canonicalCwd,
			env,
			encoding: "buffer",
			maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
			timeout: READ_TIMEOUT_MS,
			windowsHide: true,
		}),
	]);
	if (revSettled.status === "rejected") {
		const info = extractExecFailure(revSettled.reason);
		const msg = (info.stderr || info.stdout || info.message).trim();
		if (/bad config|unable to read config|invalid config/i.test(msg)) {
			throw new Error(`Could not safely snapshot Git configuration: ${msg.slice(-500)}`);
		}
		return null;
	}
	const rawRoot = stripGitLineTerminator(revSettled.value.stdout);
	if (!rawRoot) return null;
	const root = canonicalExistingDirectory(rawRoot);
	if (!root) return null;
	if (root !== canonicalCwd) {
		return { root, metadata: await readGitMetadataSnapshot(root) };
	}
	if (cfgSettled.status === "rejected") {
		return throwGitMetadataSnapshotError(cfgSettled.reason);
	}
	const stdGitDir = directStandardGitDir(root);
	let dirs: { readonly gitDir: string; readonly commonDir: string };
	if (stdGitDir !== null) {
		dirs = { gitDir: stdGitDir, commonDir: stdGitDir };
	} else {
		try {
			dirs = await resolveGitDirsExact(root, gitBin, env);
		} catch (error) {
			return throwGitMetadataSnapshotError(error);
		}
	}
	return {
		root,
		metadata: {
			gitDir: dirs.gitDir,
			commonDir: dirs.commonDir,
			rawConfig: cfgSettled.value.stdout.toString("utf8"),
			rawConfigBuf: cfgSettled.value.stdout,
		},
	};
}

async function withFrozenGitReadContext<T>(
	root: string,
	fn: (ctx: FrozenGitReadContext) => Promise<T>,
	preloadedMetadata?: GitMetadataSnapshot,
): Promise<T> {
	const { gitDir, commonDir, rawConfig, rawConfigBuf } =
		preloadedMetadata ?? (await readGitMetadataSnapshot(root));

	const filters = new Set<string>();
	const frozenLines: string[] = [];
	for (const entry of rawConfig.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		const key = nl < 0 ? entry : entry.slice(0, nl);
		const low = key.toLowerCase();
		if (low.startsWith("filter.")) {
			filters.add(extractValidatedFilterName(key));
			continue;
		}
		const firstDot = low.indexOf(".");
		if (firstDot <= 0) continue;
		const section = low.slice(0, firstDot);
		if (!READ_RELEVANT_CONFIG_SECTIONS.has(section)) {
			continue;
		}
		if (
			low === "core.fsmonitor" ||
			low === "core.sshcommand" ||
			low === "core.gitproxy" ||
			low === "core.askpass" ||
			low === "core.hookspath" ||
			low === "core.pager" ||
			low === "core.editor" ||
			low === "core.worktree" ||
			low === "core.bare" ||
			low === "extensions.worktreeconfig"
		) {
			continue;
		}
		if (hasConfigControlChars(entry)) {
			continue;
		}
		frozenLines.push(encodeFrozenGitConfigEntry(entry));
	}
	frozenLines.push('[core]\n\tbare = "false"\n');

	// Separate generated config files from mirrored Git entries in distinct subdirectories
	// and create every generated file exclusively (`wx`) so a repository entry can never be opened or truncated.
	const outerDir = mkdtempSync(join(tmpdir(), "fht-git-ro-"));
	const snapDir = join(outerDir, "gitdir");
	const emptyGlobal = join(outerDir, "empty.gitconfig");
	try {
		mkdirSync(snapDir, { mode: 0o700 });
		writeFileSync(emptyGlobal, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
		for (const name of COMMON_GIT_READ_ENTRIES) {
			linkOrCopyGitEntry(join(commonDir, name), join(snapDir, name));
		}
		for (const name of WORKTREE_PRIVATE_GIT_ENTRIES) {
			if (name === "HEAD" || name === "index") continue;
			linkOrCopyGitEntry(join(gitDir, name), join(snapDir, name));
		}
		const headBytes = readFileSync(join(gitDir, "HEAD"));
		writeFileSync(join(snapDir, "HEAD"), headBytes, { mode: 0o600, flag: "wx" });
		snapshotValidatedGitIndexes(gitDir, snapDir);
		writeFileSync(join(snapDir, "config"), frozenLines.join(""), { encoding: "utf8", mode: 0o600, flag: "wx" });

		const env = cleanGitEnv(true);
		env["GIT_DIR"] = snapDir;
		env["GIT_WORK_TREE"] = root;
		env["GIT_CONFIG_NOSYSTEM"] = "1";
		env["GIT_CONFIG_GLOBAL"] = emptyGlobal;
		return await fn({
			filterNames: [...filters].sort(),
			env,
			rawConfig,
			rawConfigBuf,
			commonDir,
		});
	} finally {
		rmSync(outerDir, { recursive: true, force: true });
	}
}

const CONTENT_READING_GIT_COMMANDS = new Set(["status", "diff", "show", "check-attr"]);

async function gitRead(
	cwd: string,
	args: readonly string[],
	timeoutMs = READ_TIMEOUT_MS,
	filterNames?: readonly string[],
	frozenEnv?: NodeJS.ProcessEnv,
): Promise<string> {
	if (frozenEnv) {
		return await runProcess(
			cwd,
			"git",
			[...READ_GIT_ARGS, ...noFilterArgs(filterNames ?? []), ...args],
			timeoutMs,
			true,
			frozenEnv,
		);
	}
	const subcmd = args[0] ?? "";
	if (!CONTENT_READING_GIT_COMMANDS.has(subcmd) || (filterNames && filterNames.length === 0)) {
		return await runProcess(cwd, "git", [...READ_GIT_ARGS, ...args], timeoutMs);
	}
	return await withFrozenGitReadContext(cwd, async (ctx) => {
		const effectiveFilters = filterNames ?? ctx.filterNames;
		return await runProcess(
			cwd,
			"git",
			[...READ_GIT_ARGS, ...noFilterArgs(effectiveFilters), ...args],
			timeoutMs,
			true,
			ctx.env,
		);
	});
}

async function gitTryRead(
	cwd: string,
	args: readonly string[],
	timeoutMs = READ_TIMEOUT_MS,
	filterNames?: readonly string[],
): Promise<string> {
	try {
		return (await gitRead(cwd, args, timeoutMs, filterNames)).trim();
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
		if (code < 32 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
	}
	return false;
}

function isValidRepoPathSegments(repoPath: string): boolean {
	if (!repoPath || repoPath.startsWith("/")) return false;
	const segments = repoPath.split("/");
	if (segments.length < 2) return false;
	return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function normalizeHttpsRepoWebUrl(host: string, port: number | null, repoPath: string): string | null {
	if (!host || !isValidRepoPathSegments(repoPath)) return null;
	if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
	const authority = port !== null && port !== 443 ? `${host}:${port}` : host;
	try {
		const parsed = new URL(`https://${authority}/${repoPath}`);
		if (
			parsed.protocol !== "https:" ||
			!parsed.hostname ||
			parsed.username ||
			parsed.password ||
			parsed.pathname !== `/${repoPath}`
		) {
			return null;
		}
		return parsed.toString().replace(/\/$/, "");
	} catch {
		return null;
	}
}

interface ParsedRemoteCoordinates {
	readonly scheme: "scp" | "https" | "ssh";
	readonly host: string;
	readonly port: number | null;
	readonly repoPath: string;
}

function stripOptionalGitSuffix(rawRepoPath: string): string | null {
	const withoutTrailingSlash = rawRepoPath.endsWith("/") ? rawRepoPath.slice(0, -1) : rawRepoPath;
	if (!withoutTrailingSlash || withoutTrailingSlash.endsWith("/")) {
		return null;
	}
	const repoPath = withoutTrailingSlash.endsWith(".git")
		? withoutTrailingSlash.slice(0, -4)
		: withoutTrailingSlash;
	if (!isValidRepoPathSegments(repoPath) || !/^[\w./-]+$/.test(repoPath)) {
		return null;
	}
	return repoPath;
}

function parseRemoteCoordinates(remote: string): ParsedRemoteCoordinates | null {
	if (
		!remote ||
		remote !== remote.trim() ||
		hasControlChars(remote) ||
		remote.includes("?") ||
		remote.includes("#") ||
		remote.includes("\\")
	) {
		return null;
	}

	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(remote)) {
		const structMatch = /^(https|ssh):\/\/(?:([^/?#@]*)@)?([A-Za-z0-9.-]+)(?::(\d+))?(\/[\w./-]+)$/i.exec(remote);
		if (!structMatch || !structMatch[1] || !structMatch[3] || !structMatch[5]) {
			return null;
		}
		let parsed: URL;
		try {
			parsed = new URL(remote);
		} catch {
			return null;
		}
		const scheme = structMatch[1].toLowerCase() as "https" | "ssh";
		const rawHost = structMatch[3];
		const rawPortStr = structMatch[4];
		const rawPathname = structMatch[5];
		if (
			parsed.protocol !== `${scheme}:` ||
			parsed.search !== "" ||
			parsed.hash !== "" ||
			!parsed.hostname ||
			parsed.hostname.toLowerCase() !== rawHost.toLowerCase() ||
			parsed.pathname !== rawPathname
		) {
			return null;
		}
		let port: number | null = null;
		if (rawPortStr !== undefined) {
			const num = Number.parseInt(rawPortStr, 10);
			if (!Number.isInteger(num) || num < 1 || num > 65535 || String(num) !== rawPortStr) {
				return null;
			}
			const defaultPort = scheme === "https" ? 443 : 22;
			if (num !== defaultPort && parsed.port !== rawPortStr) {
				return null;
			}
			port = num;
		} else if (parsed.port !== "") {
			return null;
		}
		const repoPath = stripOptionalGitSuffix(rawPathname.slice(1));
		if (!repoPath) return null;
		return { scheme, host: parsed.hostname, port, repoPath };
	}

	const scp = /^[\w.-]+@([A-Za-z0-9.-]+):([\w./-]+)$/.exec(remote);
	if (scp && scp[1] && scp[2]) {
		const repoPath = stripOptionalGitSuffix(scp[2]);
		if (!repoPath) return null;
		return { scheme: "scp", host: scp[1], port: null, repoPath };
	}
	return null;
}

export function webUrlForRemote(remote: string): string | null {
	const coords = parseRemoteCoordinates(remote);
	if (!coords) return null;
	if (coords.scheme === "ssh" && coords.port !== null && coords.port !== 22) {
		return null;
	}
	return normalizeHttpsRepoWebUrl(coords.host, coords.scheme === "https" ? coords.port : null, coords.repoPath);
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
	const name = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
	if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(name) || name.includes("..")) {
		throw new Error("Choose a valid remote name (letters, numbers, dots, slashes, underscores, or dashes).");
	}
	return name;
}

export function isWellFormedUnicodeString(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) {
				return false;
			}
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

export function validateExistingRemoteName(raw: string): string {
	if (
		!raw ||
		raw.length > 200 ||
		!isWellFormedUnicodeString(raw) ||
		raw === "." ||
		raw.startsWith("-") ||
		raw.includes("..") ||
		hasControlChars(raw)
	) {
		throw new Error("Invalid remote name.");
	}
	return raw;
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
		const raw = stripGitLineTerminator(
			await gitRead(canonicalCwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"], READ_TIMEOUT_MS, []),
		);
		if (!raw) return null;
		return canonicalExistingDirectory(raw);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (/bad config|unable to read config|invalid config/i.test(msg)) {
			throw new Error(`Could not safely snapshot Git configuration: ${msg.slice(-500)}`);
		}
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
	const isNul = raw.includes("\0");
	const blocks = isNul
		? raw.split("\0\0").filter((block) => block.replace(/\0/g, "").length > 0)
		: raw.trim().split(/\r?\n\r?\n/).filter((block) => block.trim().length > 0);
	const entries: GitWorktreeEntry[] = [];
	for (const [idx, block] of blocks.entries()) {
		let wtPath = "";
		let head = "";
		let branch: string | null = null;
		let detached = false;
		let bare = false;
		let locked = false;
		let prunable = false;
		const lines = isNul ? block.split("\0").filter(Boolean) : block.split(/\r?\n/);
		for (const line of lines) {
			if (line.startsWith("worktree ")) {
				const rawPath = isNul ? line.slice("worktree ".length) : line.slice("worktree ".length).trim();
				wtPath = canonicalExistingDirectory(rawPath) ?? resolve(rawPath);
			} else if (line.startsWith("HEAD ")) {
				head = line.slice("HEAD ".length).trim();
			} else if (line.startsWith("branch ")) {
				const ref = isNul ? line.slice("branch ".length) : stripGitLineTerminator(line.slice("branch ".length));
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

const GH_AVAILABILITY_TTL_MS = 60_000;
let ghAvailabilityCache: { readonly pathKey: string; readonly ok: boolean; readonly expiresAt: number } | null = null;

async function defaultCheckGhAvailable(): Promise<boolean> {
	const pathKey = process.env["PATH"] ?? "";
	const now = Date.now();
	if (ghAvailabilityCache && ghAvailabilityCache.pathKey === pathKey && now < ghAvailabilityCache.expiresAt) {
		return ghAvailabilityCache.ok;
	}
	let ok = false;
	try {
		await execFileAsync("gh", ["--version"], {
			env: cleanGitEnv(),
			encoding: "utf8",
			timeout: 3000,
			windowsHide: true,
		});
		ok = true;
	} catch {
		ok = false;
	}
	ghAvailabilityCache = { pathKey, ok, expiresAt: now + GH_AVAILABILITY_TTL_MS };
	return ok;
}

function splitGitLinesExact(raw: string): string[] {
	if (!raw) return [];
	const lines = process.platform === "win32" ? raw.split(/\r?\n/) : raw.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines.filter((line) => line.length > 0);
}

async function gitTryReadExactUtf8(
	cwd: string,
	args: readonly string[],
	timeoutMs = READ_TIMEOUT_MS,
): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly nonUtf8: boolean }> {
	try {
		const res = await execFileAsync(resolveSystemGitBinary(), [...READ_GIT_ARGS, ...args], {
			cwd,
			env: cleanGitEnv(),
			encoding: "buffer",
			maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
			timeout: timeoutMs,
			windowsHide: true,
		});
		const decoded = tryDecodeStrictUtf8(res.stdout);
		if (decoded === null) {
			return { ok: false, nonUtf8: true };
		}
		return { ok: true, value: stripGitLineTerminator(decoded) };
	} catch {
		return { ok: false, nonUtf8: false };
	}
}

async function readCurrentBranchState(
	root: string,
): Promise<{ readonly branch: string; readonly detached: boolean; readonly nonUtf8: boolean }> {
	let stdoutBuf: Buffer;
	try {
		const res = await execFileAsync(resolveSystemGitBinary(), [...READ_GIT_ARGS, "symbolic-ref", "--quiet", "HEAD"], {
			cwd: root,
			env: cleanGitEnv(),
			encoding: "buffer",
			maxBuffer: 1024 * 1024,
			timeout: READ_TIMEOUT_MS,
			windowsHide: true,
		});
		stdoutBuf = res.stdout;
	} catch (error) {
		const info = extractExecFailure(error);
		if (info.code === 1 && !info.killed && info.stderr.trim() === "") {
			return { branch: "", detached: true, nonUtf8: false };
		}
		if (info.code === "ENOENT") {
			throw new Error("Could not start git. Is it installed?");
		}
		const detail = (info.stderr || info.message).trim();
		throw new Error(
			detail
				? `Could not safely inspect Git HEAD: ${detail.slice(-500)}`
				: "Could not safely inspect Git HEAD.",
		);
	}
	const decoded = tryDecodeStrictUtf8(stdoutBuf);
	if (decoded === null) {
		return { branch: "", detached: false, nonUtf8: true };
	}
	const fullRef = stripGitLineTerminator(decoded);
	if (!fullRef.startsWith("refs/heads/")) {
		return { branch: "", detached: true, nonUtf8: false };
	}
	const branch = fullRef.slice("refs/heads/".length);
	return { branch, detached: branch.length === 0, nonUtf8: false };
}

async function readLocalBranchesExact(root: string): Promise<string[]> {
	return await readGitRefLinesByPrefixExact(
		root,
		["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads"],
		"refs/heads/",
	);
}

async function readGitRefLinesByPrefixExact(
	root: string,
	args: readonly string[],
	stripPrefix = "",
): Promise<string[]> {
	let buf: Buffer;
	try {
		const res = await execFileAsync(resolveSystemGitBinary(), [...READ_GIT_ARGS, ...args], {
			cwd: root,
			env: cleanGitEnv(),
			encoding: "buffer",
			maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
			timeout: READ_TIMEOUT_MS,
			windowsHide: true,
		});
		buf = res.stdout;
	} catch {
		return [];
	}
	const out: string[] = [];
	let start = 0;
	while (start < buf.length) {
		const nlIdx = buf.indexOf(0x0a, start);
		const rawEnd = nlIdx < 0 ? buf.length : nlIdx;
		const lineEnd =
			process.platform === "win32" && rawEnd > start && buf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd;
		const lineBuf = buf.subarray(start, lineEnd);
		start = nlIdx < 0 ? buf.length : nlIdx + 1;
		if (lineBuf.length === 0) continue;
		const decoded = tryDecodeStrictUtf8(lineBuf);
		if (decoded === null || !isWellFormedUnicodeString(decoded)) continue;
		if (stripPrefix) {
			if (decoded.startsWith(stripPrefix)) {
				const shortName = decoded.slice(stripPrefix.length);
				if (shortName.length > 0) out.push(shortName);
			}
		} else {
			out.push(decoded);
		}
	}
	return out;
}

async function readConfiguredRemotesExact(root: string): Promise<string[]> {
	const res = await gitTryReadExactUtf8(root, ["remote"]);
	if (!res.ok) return [];
	return splitGitLinesExact(res.value);
}

async function readUpstreamAbbrevExact(root: string): Promise<string> {
	const res = await gitTryReadExactUtf8(root, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
	return res.ok ? res.value : "";
}

async function resolveUpstreamRemoteExact(
	root: string,
	branch: string,
	upstreamAbbrev: string,
	remoteNames: readonly string[],
	parsedPushConfig: ParsedBranchPushConfig | null,
): Promise<string> {
	if (
		parsedPushConfig &&
		parsedPushConfig.upstreamRemote &&
		parsedPushConfig.upstreamRemote !== "." &&
		remoteNames.includes(parsedPushConfig.upstreamRemote)
	) {
		return parsedPushConfig.upstreamRemote;
	}
	if (branch) {
		const res = await gitTryReadExactUtf8(root, [
			"for-each-ref",
			"--format=%(upstream:remotename)",
			`refs/heads/${branch}`,
		]);
		if (res.ok && res.value && res.value !== "." && remoteNames.includes(res.value)) {
			return res.value;
		}
	}
	if (upstreamAbbrev) {
		let best = "";
		for (const candidate of remoteNames) {
			if (upstreamAbbrev.startsWith(`${candidate}/`) && candidate.length > best.length) {
				best = candidate;
			}
		}
		if (best) return best;
	}
	return "";
}

async function resolveDefaultBranch(root: string, remote: string, branches: readonly string[]): Promise<string> {
	if (remote) {
		const headRes = await gitTryReadExactUtf8(root, [
			"symbolic-ref",
			"--quiet",
			`refs/remotes/${remote}/HEAD`,
		]);
		const expectedPrefix = `refs/remotes/${remote}/`;
		if (headRes.ok && headRes.value.startsWith(expectedPrefix)) {
			const targetBranch = headRes.value.slice(expectedPrefix.length);
			if (targetBranch.length > 0) {
				return targetBranch;
			}
		}
	}
	for (const candidate of ["main", "master", "trunk"]) {
		if (branches.includes(candidate)) return candidate;
	}
	return branches[0] ?? "";
}

function isSimpleValidAsciiBranchName(name: string): boolean {
	if (
		!name ||
		name.length > 200 ||
		name === "HEAD" ||
		name === "@" ||
		name.startsWith("-") ||
		name.startsWith("/") ||
		name.endsWith("/") ||
		name.endsWith(".") ||
		name.includes("..") ||
		name.includes("//") ||
		!/^[A-Za-z0-9._/-]+$/.test(name)
	) {
		return false;
	}
	for (const seg of name.split("/")) {
		if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) return false;
	}
	return true;
}

async function isValidBranchRef(root: string, name: string): Promise<boolean> {
	if (!name || name.length > 200 || !isWellFormedUnicodeString(name) || name.startsWith("-") || hasControlChars(name)) {
		return false;
	}
	if (isSimpleValidAsciiBranchName(name)) {
		return true;
	}
	const res = await gitTryReadExactUtf8(root, ["check-ref-format", "--branch", name]);
	return res.ok && res.value === name;
}

async function validateBranchName(root: string, raw: string): Promise<string> {
	if (await isValidBranchRef(root, raw)) {
		return raw;
	}
	const name = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
	if (!(await isValidBranchRef(root, name))) {
		throw new Error("Invalid branch name.");
	}
	return name;
}

const VALID_PUSH_DEFAULT_MODES = new Set<string>([
	"nothing",
	"matching",
	"simple",
	"upstream",
	"tracking",
	"current",
]);

const KNOWN_FALSE_GIT_BOOLS = new Set<string>(["", "false", "no", "off", "0"]);

interface ParsedBranchPushConfig {
	readonly upstreamRemote: string | null;
	readonly mergeRefs: readonly string[];
	readonly branchPushRemote: string | null;
	readonly pushDefaultRemote: string | null;
	readonly pushDefaultModes: readonly string[];
	readonly autoSetupRemoteEntries: readonly (string | null)[];
	readonly remotePushSpecs: ReadonlyMap<string, readonly string[]>;
	readonly remoteMirrorEntries: ReadonlyMap<string, readonly (string | null)[]>;
	readonly configuredRemotes: ReadonlySet<string>;
	readonly invalidUtf8Remotes: ReadonlySet<string>;
}

function tryDecodeStrictUtf8(bytes: Uint8Array): string | null {
	try {
		return STRICT_UTF8_DECODER.decode(bytes);
	} catch {
		return null;
	}
}

function parsePushPolicyFromConfigBuffer(rawConfigBuf: Buffer, branch: string): ParsedBranchPushConfig | null {
	let upstreamRemote: string | null = null;
	const mergeRefs: string[] = [];
	let branchPushRemote: string | null = null;
	let pushDefaultRemote: string | null = null;
	const pushDefaultModes: string[] = [];
	const autoSetupRemoteEntries: (string | null)[] = [];
	const remotePushSpecs = new Map<string, string[]>();
	const remoteMirrorEntries = new Map<string, (string | null)[]>();
	const configuredRemotes = new Set<string>();
	const invalidUtf8Remotes = new Set<string>();
	const branchBuf = Buffer.from(branch, "utf8");

	let entryStart = 0;
	while (entryStart < rawConfigBuf.length) {
		const nulIdx = rawConfigBuf.indexOf(0x00, entryStart);
		const entryEnd = nulIdx < 0 ? rawConfigBuf.length : nulIdx;
		const entryBuf = rawConfigBuf.subarray(entryStart, entryEnd);
		entryStart = nulIdx < 0 ? rawConfigBuf.length : nulIdx + 1;
		if (entryBuf.length === 0) continue;

		const nlIdx = entryBuf.indexOf(0x0a);
		const keyBuf = nlIdx < 0 ? entryBuf : entryBuf.subarray(0, nlIdx);
		const valBuf = nlIdx < 0 ? null : entryBuf.subarray(nlIdx + 1);
		const firstDot = keyBuf.indexOf(0x2e);
		if (firstDot <= 0 || firstDot > 16) continue;
		const lastDot = keyBuf.lastIndexOf(0x2e);
		const section = keyBuf.subarray(0, firstDot).toString("latin1").toLowerCase();

		if (section === "push") {
			if (firstDot === lastDot) {
				const variable = keyBuf.subarray(firstDot + 1).toString("latin1").toLowerCase();
				if (variable === "default") {
					if (valBuf === null) return null;
					const decoded = tryDecodeStrictUtf8(valBuf);
					if (decoded === null || !VALID_PUSH_DEFAULT_MODES.has(decoded)) {
						return null;
					}
					pushDefaultModes.push(decoded);
				} else if (variable === "autosetupremote") {
					if (valBuf === null) {
						autoSetupRemoteEntries.push(null);
					} else {
						const decoded = tryDecodeStrictUtf8(valBuf);
						if (decoded === null) return null;
						autoSetupRemoteEntries.push(decoded);
					}
				}
			}
			continue;
		}

		if (section === "remote") {
			if (firstDot === lastDot) {
				const variable = keyBuf.subarray(firstDot + 1).toString("latin1").toLowerCase();
				if (variable === "pushdefault") {
					if (valBuf === null) return null;
					const decoded = tryDecodeStrictUtf8(valBuf);
					if (decoded === null) return null;
					pushDefaultRemote = decoded;
				}
			} else if (lastDot > firstDot + 1 && keyBuf.length - lastDot <= 32) {
				const rName = tryDecodeStrictUtf8(keyBuf.subarray(firstDot + 1, lastDot));
				if (rName === null) continue;
				const variable = keyBuf.subarray(lastDot + 1).toString("latin1").toLowerCase();
				if (
					variable === "url" ||
					variable === "pushurl" ||
					variable === "fetch" ||
					variable === "push" ||
					variable === "mirror"
				) {
					configuredRemotes.add(rName);
				}
				if (variable === "push") {
					if (valBuf === null) {
						const list = remotePushSpecs.get(rName) ?? [];
						list.push("");
						remotePushSpecs.set(rName, list);
					} else {
						const decoded = tryDecodeStrictUtf8(valBuf);
						if (decoded === null) {
							invalidUtf8Remotes.add(rName);
						} else {
							const list = remotePushSpecs.get(rName) ?? [];
							list.push(decoded);
							remotePushSpecs.set(rName, list);
						}
					}
				} else if (variable === "mirror") {
					if (valBuf === null) {
						const list = remoteMirrorEntries.get(rName) ?? [];
						list.push(null);
						remoteMirrorEntries.set(rName, list);
					} else {
						const decoded = tryDecodeStrictUtf8(valBuf);
						if (decoded === null) {
							invalidUtf8Remotes.add(rName);
						} else {
							const list = remoteMirrorEntries.get(rName) ?? [];
							list.push(decoded);
							remoteMirrorEntries.set(rName, list);
						}
					}
				}
			}
			continue;
		}

		if (section === "branch" && branch.length > 0 && lastDot > firstDot + 1 && keyBuf.length - lastDot <= 32) {
			const bNameBuf = keyBuf.subarray(firstDot + 1, lastDot);
			if (!bNameBuf.equals(branchBuf)) continue;
			const variable = keyBuf.subarray(lastDot + 1).toString("latin1").toLowerCase();
			if (variable === "remote") {
				if (valBuf === null) return null;
				const decoded = tryDecodeStrictUtf8(valBuf);
				if (decoded === null) return null;
				upstreamRemote = decoded;
			} else if (variable === "merge") {
				if (valBuf === null) return null;
				const decoded = tryDecodeStrictUtf8(valBuf);
				if (decoded === null) return null;
				mergeRefs.push(decoded);
			} else if (variable === "pushremote") {
				if (valBuf === null) return null;
				const decoded = tryDecodeStrictUtf8(valBuf);
				if (decoded === null) return null;
				branchPushRemote = decoded;
			}
		}
	}

	return {
		upstreamRemote,
		mergeRefs,
		branchPushRemote,
		pushDefaultRemote,
		pushDefaultModes,
		autoSetupRemoteEntries,
		remotePushSpecs,
		remoteMirrorEntries,
		configuredRemotes,
		invalidUtf8Remotes,
	};
}

function resolveDefaultFetchRemote(
	parsed: ParsedBranchPushConfig,
	configuredRemotes: readonly string[],
): string {
	if (parsed.upstreamRemote !== null) {
		return parsed.upstreamRemote;
	}
	const remotes = configuredRemotes.length > 0 ? configuredRemotes : [...parsed.configuredRemotes];
	if (remotes.includes("origin")) {
		return "origin";
	}
	if (remotes.length === 1) {
		return remotes[0]!;
	}
	return "";
}

function effectivePushDefaultMode(parsed: ParsedBranchPushConfig): string {
	return parsed.pushDefaultModes.length === 0
		? "simple"
		: parsed.pushDefaultModes[parsed.pushDefaultModes.length - 1]!;
}

function hasExplicitBranchPushPolicy(
	parsed: ParsedBranchPushConfig,
	configuredRemotes: readonly string[],
	effectiveAutoSetup: boolean | "invalid",
): boolean {
	if (
		parsed.upstreamRemote !== null ||
		parsed.mergeRefs.length > 0 ||
		parsed.branchPushRemote !== null ||
		parsed.pushDefaultRemote !== null
	) {
		return true;
	}
	const defaultRemote = resolveDefaultFetchRemote(parsed, configuredRemotes);
	if (defaultRemote && defaultRemote !== "." && (parsed.remotePushSpecs.get(defaultRemote)?.length ?? 0) > 0) {
		return true;
	}
	if (effectivePushDefaultMode(parsed) !== "simple") {
		return true;
	}
	if (effectiveAutoSetup !== false) {
		return true;
	}
	return false;
}

async function evaluateGitBoolEntries(
	root: string,
	configKey: string,
	entries: readonly (string | null)[],
): Promise<boolean | "invalid"> {
	if (entries.length === 0) return false;
	let lastBool = false;
	for (const entry of entries) {
		if (entry === null) {
			lastBool = true;
			continue;
		}
		const low = entry.toLowerCase();
		if (low === "true" || low === "yes" || low === "on" || low === "1") {
			lastBool = true;
			continue;
		}
		if (KNOWN_FALSE_GIT_BOOLS.has(low)) {
			lastBool = false;
			continue;
		}
		try {
			const res = await execFileAsync(
				resolveSystemGitBinary(),
				[...WRITE_GIT_ARGS, "config", "--includes", "--type=bool", "--get-all", configKey],
				{
					cwd: root,
					env: cleanGitEnv(),
					encoding: "utf8",
					maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
					timeout: READ_TIMEOUT_MS,
					windowsHide: true,
				},
			);
			const lines = res.stdout.split(/\r?\n/).filter(Boolean);
			if (lines.length === 0) return "invalid";
			return lines[lines.length - 1] === "true";
		} catch {
			return "invalid";
		}
	}
	return lastBool;
}

async function resolveAutoSetupRemote(
	root: string,
	parsed: ParsedBranchPushConfig,
): Promise<boolean | "invalid"> {
	return await evaluateGitBoolEntries(root, "push.autosetupremote", parsed.autoSetupRemoteEntries);
}

async function isRemoteMirrorBlockedFromParsed(
	root: string,
	remote: string,
	parsed: ParsedBranchPushConfig,
): Promise<boolean> {
	if (!remote || !isWellFormedUnicodeString(remote) || remote.startsWith("-") || hasControlChars(remote)) return true;
	if (parsed.invalidUtf8Remotes.has(remote)) return true;
	const entries = parsed.remoteMirrorEntries.get(remote);
	if (!entries || entries.length === 0) return false;
	return (await evaluateGitBoolEntries(root, `remote.${remote}.mirror`, entries)) !== false;
}

async function isRemoteMirrorBlocked(
	root: string,
	remote: string,
	preloadedConfigBuf?: Buffer,
): Promise<boolean> {
	if (!remote || !isWellFormedUnicodeString(remote) || remote.startsWith("-") || hasControlChars(remote)) return true;
	const rawConfigBuf = preloadedConfigBuf ?? (await readFullGitConfigBuffer(root));
	if (!rawConfigBuf) return true;
	const parsed = parsePushPolicyFromConfigBuffer(rawConfigBuf, "");
	if (!parsed) return true;
	return await isRemoteMirrorBlockedFromParsed(root, remote, parsed);
}

async function doesShortPushSourceResolveUniquelyToBranch(root: string, branch: string): Promise<boolean> {
	const res = await gitTryReadExactUtf8(root, ["show-ref", "--", branch]);
	if (!res.ok) {
		return false;
	}
	const expectedBranchRef = `refs/heads/${branch}`;
	const candidateFetchRules = new Set<string>([
		branch,
		`refs/${branch}`,
		`refs/tags/${branch}`,
		expectedBranchRef,
	]);
	let matchedCount = 0;
	let matchedExpectedBranch = false;
	for (const rawLine of splitGitLinesExact(res.value)) {
		const spaceIdx = rawLine.indexOf(" ");
		if (spaceIdx <= 0) return false;
		const refName = rawLine.slice(spaceIdx + 1);
		if (candidateFetchRules.has(refName)) {
			matchedCount += 1;
			if (refName === expectedBranchRef) {
				matchedExpectedBranch = true;
			}
		}
	}
	return matchedCount === 1 && matchedExpectedBranch;
}

export interface ResolvePushTargetOptions {
	readonly rawConfigBuf?: Buffer;
	readonly parsedConfig?: ParsedBranchPushConfig | null;
	readonly configuredRemotes?: readonly string[];
	readonly checkedOutBranch?: string;
	readonly hasBranchCommit?: boolean;
	readonly precomputedAutoSetup?: boolean | "invalid";
}

interface ResolvedPushPolicyPlan {
	readonly remote: string;
	readonly ref: string;
	readonly setUpstream: boolean;
}

async function resolvePushPolicyPlan(
	root: string,
	branch: string,
	options?: ResolvePushTargetOptions,
): Promise<ResolvedPushPolicyPlan | null> {
	if (!branch || !isWellFormedUnicodeString(branch) || branch.startsWith("-") || hasControlChars(branch)) {
		return null;
	}
	if (!(await isValidBranchRef(root, branch))) {
		return null;
	}
	let parsed = options?.parsedConfig;
	if (parsed === undefined) {
		const rawConfigBuf = options?.rawConfigBuf ?? (await readFullGitConfigBuffer(root));
		if (!rawConfigBuf) {
			return null;
		}
		parsed = parsePushPolicyFromConfigBuffer(rawConfigBuf, branch);
	}
	if (!parsed) {
		return null;
	}

	const autoSetup = options?.precomputedAutoSetup ?? (await resolveAutoSetupRemote(root, parsed));
	if (autoSetup === "invalid") {
		return null;
	}

	const configuredRemotes =
		options?.configuredRemotes ?? (await readConfiguredRemotesExact(root));
	const effectiveFetchRemote = resolveDefaultFetchRemote(parsed, configuredRemotes);
	const remote =
		parsed.branchPushRemote ??
		parsed.pushDefaultRemote ??
		(effectiveFetchRemote !== "." ? effectiveFetchRemote : "");
	if (!remote || !isWellFormedUnicodeString(remote) || remote === "." || remote.startsWith("-") || hasControlChars(remote)) {
		return null;
	}
	if (configuredRemotes.length > 0 && !configuredRemotes.includes(remote)) {
		return null;
	}
	if (await isRemoteMirrorBlockedFromParsed(root, remote, parsed)) {
		return null;
	}

	const pushSpecs = parsed.remotePushSpecs.get(remote) ?? [];
	if (pushSpecs.length > 0) {
		if (pushSpecs.length !== 1) {
			return null;
		}
		const spec = pushSpecs[0]!;
		if (
			!spec ||
			!isWellFormedUnicodeString(spec) ||
			hasControlChars(spec) ||
			spec.startsWith("+") ||
			spec.startsWith("^") ||
			spec.includes("*")
		) {
			return null;
		}
		const parts = spec.split(":");
		if (parts.length !== 1 && parts.length !== 2) {
			return null;
		}
		const src = parts[0] ?? "";
		if (!src || src.startsWith("+") || src.startsWith("^")) {
			return null;
		}
		if (src === "HEAD") {
			let currentHeadRef = "";
			if (options?.checkedOutBranch !== undefined) {
				currentHeadRef = options.checkedOutBranch === branch ? `refs/heads/${branch}` : "";
			} else {
				const headRes = await gitTryReadExactUtf8(root, ["symbolic-ref", "--quiet", "HEAD"]);
				currentHeadRef = headRes.ok ? headRes.value : "";
			}
			if (currentHeadRef !== `refs/heads/${branch}`) {
				return null;
			}
			const hasCommit =
				options?.hasBranchCommit ??
				Boolean(await gitTryRead(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], READ_TIMEOUT_MS, []));
			if (!hasCommit) {
				return null;
			}
		} else if (src === `refs/heads/${branch}`) {
			const hasCommit =
				options?.hasBranchCommit ??
				Boolean(await gitTryRead(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], READ_TIMEOUT_MS, []));
			if (!hasCommit) {
				return null;
			}
		} else if (src === branch) {
			if (!(await doesShortPushSourceResolveUniquelyToBranch(root, branch))) {
				return null;
			}
		} else {
			return null;
		}

		let resolvedDst: string;
		if (parts.length === 1) {
			resolvedDst = `refs/heads/${branch}`;
		} else {
			const rawDst = parts[1] ?? "";
			if (!rawDst.startsWith("refs/heads/")) {
				return null;
			}
			resolvedDst = rawDst;
		}
		const into = resolvedDst.slice("refs/heads/".length);
		if (!into || !(await isValidBranchRef(root, into))) {
			return null;
		}
		return { remote, ref: resolvedDst, setUpstream: false };
	}

	const hasMergeConfig =
		parsed.upstreamRemote !== null && parsed.upstreamRemote !== "" && parsed.mergeRefs.length > 0;
	const mode = effectivePushDefaultMode(parsed);
	switch (mode) {
		case "nothing":
		case "matching":
			return null;
		case "current":
			return { remote, ref: `refs/heads/${branch}`, setUpstream: autoSetup && !hasMergeConfig };
		case "upstream":
		case "tracking": {
			if (remote !== effectiveFetchRemote) {
				return null;
			}
			if (!hasMergeConfig) {
				if (autoSetup) {
					return { remote, ref: `refs/heads/${branch}`, setUpstream: true };
				}
				return null;
			}
			if (
				!parsed.upstreamRemote ||
				parsed.upstreamRemote === "." ||
				parsed.mergeRefs.length !== 1
			) {
				return null;
			}
			const singleMerge = parsed.mergeRefs[0]!;
			if (!singleMerge.startsWith("refs/heads/")) {
				return null;
			}
			const into = singleMerge.slice("refs/heads/".length);
			if (!into || !(await isValidBranchRef(root, into))) {
				return null;
			}
			return { remote, ref: singleMerge, setUpstream: false };
		}
		case "simple": {
			if (remote !== effectiveFetchRemote) {
				return { remote, ref: `refs/heads/${branch}`, setUpstream: autoSetup && !hasMergeConfig };
			}
			if (!hasMergeConfig) {
				if (autoSetup) {
					return { remote, ref: `refs/heads/${branch}`, setUpstream: true };
				}
				return null;
			}
			if (
				!parsed.upstreamRemote ||
				parsed.upstreamRemote === "." ||
				parsed.mergeRefs.length !== 1 ||
				parsed.mergeRefs[0] !== `refs/heads/${branch}`
			) {
				return null;
			}
			return { remote, ref: `refs/heads/${branch}`, setUpstream: false };
		}
		default:
			return null;
	}
}

export async function resolvePushTarget(
	root: string,
	branch: string,
	options?: ResolvePushTargetOptions,
): Promise<{ readonly remote: string; readonly ref: string } | null> {
	const plan = await resolvePushPolicyPlan(root, branch, options);
	return plan ? { remote: plan.remote, ref: plan.ref } : null;
}

export async function readGitStatus(cwd: string, hooks: GitCommandHooks = {}): Promise<GitStatusSnapshot> {
	const canonicalCwd = canonicalExistingDirectory(cwd);
	if (!canonicalCwd) {
		return { repo: false, cwd, reason: "Working folder does not exist." };
	}
	const resolvedRepo = await resolveGitRepoAndMetadata(canonicalCwd);
	if (!resolvedRepo) {
		return { repo: false, cwd: canonicalCwd, reason: "This folder is not a Git repository." };
	}
	const { root, metadata } = resolvedRepo;

	const {
		porcelainRaw,
		files,
		branchState,
		branches,
		worktreesRaw,
		remoteNames,
		stashesRaw,
		upstreamRaw,
		hasHeadRaw,
		ghAvailable,
		rawConfigBuf,
		commonDir,
		canSkipRemoteHead,
	} = await withFrozenGitReadContext(
		root,
		async ({
			filterNames,
			env,
			rawConfig,
			rawConfigBuf: frozenConfigBuf,
			commonDir: frozenCommonDir,
		}) => {
			const lowerConfig = rawConfig.toLowerCase();
			const refStorageExt = lowerConfig.includes("extensions.refstorage");
			const looseRefsOnly = !refStorageExt && !existsSync(join(frozenCommonDir, "packed-refs"));
			const canSkipRemoteHead = looseRefsOnly && !existsSync(join(frozenCommonDir, "refs", "remotes"));
			const canSkipUpstream = !lowerConfig.includes(".merge");
			const canSkipRemotes =
				!refStorageExt &&
				!lowerConfig.includes("remote.") &&
				!existsSync(join(frozenCommonDir, "remotes")) &&
				!existsSync(join(frozenCommonDir, "branches"));
			const canSkipStashes =
				looseRefsOnly &&
				!existsSync(join(frozenCommonDir, "refs", "stash")) &&
				!existsSync(join(frozenCommonDir, "logs", "refs", "stash"));

			const [
				porcelain,
				currentBranchState,
				branchesList,
				worktreesList,
				remotesList,
				stashesList,
				upstreamRef,
				ghOk,
			] = await Promise.all([
				gitRead(
					root,
					["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"],
					READ_TIMEOUT_MS,
					filterNames,
					env,
				),
				readCurrentBranchState(root),
				readLocalBranchesExact(root),
				gitTryRead(root, ["worktree", "list", "--porcelain", "-z"], READ_TIMEOUT_MS, []),
				canSkipRemotes ? Promise.resolve([] as string[]) : readConfiguredRemotesExact(root),
				canSkipStashes ? Promise.resolve("") : gitTryRead(root, ["stash", "list", "--format=%gd%x09%gs"], READ_TIMEOUT_MS, []),
				canSkipUpstream ? Promise.resolve("") : readUpstreamAbbrevExact(root),
				(hooks.checkGhAvailable ?? defaultCheckGhAvailable)(),
			]);

			const hasHeadRef = branchesList.includes(currentBranchState.branch)
				? "HEAD"
				: await gitTryRead(root, ["rev-parse", "--verify", "--quiet", "HEAD"], READ_TIMEOUT_MS, []);

			let parsedFiles = parsePorcelainStatus(porcelain);
			if (filterNames.length > 0 && parsedFiles.length > 0) {
				const wanted = new Set(filterNames);
				const filteredPaths = new Set<string>();
				const paths = parsedFiles.map((file) => file.path);
				for (let i = 0; i < paths.length; i += 200) {
					const attrOut = await gitRead(
						root,
						["check-attr", "-z", "filter", "--", ...paths.slice(i, i + 200)],
						READ_TIMEOUT_MS,
						filterNames,
						env,
					);
					const fields = attrOut.split("\0");
					for (let j = 0; j + 2 < fields.length; j += 3) {
						if (wanted.has(fields[j + 2] ?? "")) {
							filteredPaths.add(fields[j]!);
						}
					}
				}
				parsedFiles = parsedFiles.map((file) => ({
					...file,
					unchecked: filteredPaths.has(file.path) && file.worktree !== "?" && file.worktree !== "D",
				}));
			}

			return {
				porcelainRaw: porcelain,
				files: parsedFiles,
				branchState: currentBranchState,
				branches: branchesList,
				worktreesRaw: worktreesList,
				remoteNames: remotesList,
				stashesRaw: stashesList,
				upstreamRaw: upstreamRef,
				hasHeadRaw: hasHeadRef,
				ghAvailable: ghOk,
				rawConfigBuf: frozenConfigBuf,
				commonDir: frozenCommonDir,
				canSkipRemoteHead,
			};
		},
		metadata,
	);
	void porcelainRaw;
	const branchRaw = branchState.branch;
	const worktrees = parseWorktrees(worktreesRaw, root);
	const mainWorktree = worktrees[0]?.path ?? root;
	const parsedPushConfig = branchState.nonUtf8 ? null : parsePushPolicyFromConfigBuffer(rawConfigBuf, branchRaw);
	const [upstreamRemoteName, effectiveAutoSetup] = await Promise.all([
		upstreamRaw
			? resolveUpstreamRemoteExact(root, branchRaw, upstreamRaw, remoteNames, parsedPushConfig)
			: Promise.resolve(""),
		parsedPushConfig ? resolveAutoSetupRemote(root, parsedPushConfig) : Promise.resolve("invalid" as const),
	]);
	const primaryRemote = upstreamRaw
		? upstreamRemoteName
		: remoteNames.includes("origin")
			? "origin"
			: (remoteNames[0] ?? "");
	const useConfiguredPushPolicy =
		branchState.nonUtf8 ||
		Boolean(upstreamRaw) ||
		(branchRaw !== "" &&
			(parsedPushConfig === null ||
				hasExplicitBranchPushPolicy(parsedPushConfig, remoteNames, effectiveAutoSetup)));

	const [remotes, countsResult, defaultBranch, commitsRaw, mirrorBlockedOnPrimary, resolvedPlan] = await Promise.all([
		Promise.all(
			remoteNames.map(async (name): Promise<GitRemoteEntry> => {
				const [fetchUrl, pushUrls] = await Promise.all([
					readRemoteFetchUrlFast(root, name, rawConfigBuf, commonDir),
					readRemotePushUrls(root, name, rawConfigBuf).then(
						(urls) => [...urls],
						(): string[] => [],
					),
				]);
				const pushUrl = pushUrls[0] ?? "";
				return { name, fetchUrl, pushUrl, pushUrls };
			}),
		),
		(async (): Promise<{ readonly ahead: number; readonly behind: number }> => {
			if (upstreamRaw) {
				const counts = (
					await gitTryRead(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], READ_TIMEOUT_MS, [])
				).split(/\s+/);
				if (counts.length === 2) {
					return {
						ahead: Number.parseInt(counts[0] ?? "0", 10) || 0,
						behind: Number.parseInt(counts[1] ?? "0", 10) || 0,
					};
				}
				return { ahead: 0, behind: 0 };
			}
			if (branchRaw && hasHeadRaw) {
				return {
					ahead: Number.parseInt(await gitTryRead(root, ["rev-list", "--count", "HEAD"], READ_TIMEOUT_MS, []), 10) || 0,
					behind: 0,
				};
			}
			return { ahead: 0, behind: 0 };
		})(),
		resolveDefaultBranch(root, canSkipRemoteHead ? "" : primaryRemote, branches),
		hasHeadRaw ? gitTryRead(root, ["log", "-30", "--format=%h%x09%an%x09%ar%x09%s"], READ_TIMEOUT_MS, []) : Promise.resolve(""),
		!useConfiguredPushPolicy && primaryRemote && branchRaw
			? parsedPushConfig
				? isRemoteMirrorBlockedFromParsed(root, primaryRemote, parsedPushConfig)
				: Promise.resolve(true)
			: Promise.resolve(false),
		useConfiguredPushPolicy && branchRaw && !branchState.nonUtf8
			? resolvePushPolicyPlan(root, branchRaw, {
					rawConfigBuf,
					parsedConfig: parsedPushConfig,
					configuredRemotes: remoteNames,
					checkedOutBranch: branchRaw,
					hasBranchCommit: Boolean(hasHeadRaw),
					precomputedAutoSetup: effectiveAutoSetup,
				})
			: Promise.resolve(null),
	]);

	const { ahead, behind } = countsResult;
	const primaryRemoteEntry = remotes.find((r) => r.name === primaryRemote);
	const webUrl = primaryRemoteEntry ? webUrlForRemote(primaryRemoteEntry.fetchUrl) : null;
	const pushTargetMode: GitPushPlanMode = useConfiguredPushPolicy ? "policy" : "publish";
	const pushSetUpstream = useConfiguredPushPolicy ? (resolvedPlan?.setUpstream ?? false) : true;
	const pushTarget: GitPushExpectation | null = branchState.nonUtf8
		? null
		: useConfiguredPushPolicy
			? resolvedPlan
				? (() => {
						if (!resolvedPlan.ref.startsWith("refs/heads/")) return null;
						const into = resolvedPlan.ref.slice("refs/heads/".length);
						const entry = remotes.find((r) => r.name === resolvedPlan.remote);
						const urls = entry?.pushUrls ?? [];
						if (!into || urls.length === 0) return null;
						return {
							branch: branchRaw,
							remote: resolvedPlan.remote,
							into,
							pushUrls: urls,
						};
					})()
				: null
			: primaryRemote && branchRaw && !mirrorBlockedOnPrimary
				? (() => {
						const entry = remotes.find((r) => r.name === primaryRemote);
						const urls = entry?.pushUrls ?? [];
						if (urls.length === 0) return null;
						return {
							branch: branchRaw,
							remote: primaryRemote,
							into: branchRaw,
							pushUrls: urls,
						};
					})()
				: null;
	const pushTo = pushTarget ? `${pushTarget.remote}/${pushTarget.into}` : "";
	const prResolution = branchState.nonUtf8
		? { plan: null, reason: "Current branch name contains non-UTF-8 bytes; push from a terminal." }
		: await resolveSnapshotPrPlan({
				root,
				branch: branchRaw,
				detached: branchState.detached,
				branches,
				remotes,
				primaryRemote,
				primaryDefaultBranch: defaultBranch,
				pushTarget,
			});

	return {
		repo: true,
		cwd: canonicalCwd,
		root,
		mainWorktree,
		isLinkedWorktree: mainWorktree !== root,
		branch: branchRaw,
		detached: branchState.detached,
		defaultBranch,
		branches,
		upstream: upstreamRaw,
		pushTo,
		pushTarget,
		pushTargetMode,
		pushSetUpstream,
		prTarget: prResolution.plan,
		...(prResolution.reason ? { prDisabledReason: prResolution.reason } : {}),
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
		"--ignore-submodules=dirty",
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
	const raw = await gitTryRead(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty"]);
	return parsePorcelainStatus(raw)
		.filter((file) => file.conflicted)
		.map((file) => file.path);
}

function validateConfiguredRemote(raw: unknown, configuredRemotes: readonly string[]): string {
	if (typeof raw !== "string") {
		throw new Error("Invalid remote name.");
	}
	const exactCandidate = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
	const candidate = configuredRemotes.includes(raw) ? raw : exactCandidate;
	const remote = validateExistingRemoteName(candidate);
	if (!configuredRemotes.includes(remote)) {
		throw new Error(`Remote "${remote}" is not configured.`);
	}
	return remote;
}

function resolveVerifiedPrRepoWebUrl(
	pushUrls: readonly string[],
	fetchUrl: string | undefined,
): { readonly repoWebUrl: string | null; readonly reason: string } {
	if (pushUrls.length === 0) {
		return {
			repoWebUrl: null,
			reason: "Pull requests require a GitHub-compatible remote URL.",
		};
	}
	const fetchWeb = fetchUrl ? webUrlForRemote(fetchUrl) : null;
	const fetchParsed = fetchWeb ? new URL(fetchWeb) : null;
	let agreedRepoWebUrl: string | null = null;

	for (const pushUrl of pushUrls) {
		let resolved = webUrlForRemote(pushUrl);
		if (!resolved && fetchWeb && fetchParsed) {
			const coords = parseRemoteCoordinates(pushUrl);
			if (
				coords &&
				coords.scheme === "ssh" &&
				coords.port !== null &&
				coords.host.toLowerCase() === fetchParsed.hostname &&
				`/${coords.repoPath}` === fetchParsed.pathname
			) {
				resolved = fetchWeb;
			}
		}
		if (!resolved) {
			return {
				repoWebUrl: null,
				reason: fetchWeb
					? "Could not determine that the pull request repository matches the configured push destination."
					: "Pull requests require a GitHub-compatible remote URL.",
			};
		}
		if (agreedRepoWebUrl === null) {
			agreedRepoWebUrl = resolved;
		} else if (agreedRepoWebUrl !== resolved) {
			return {
				repoWebUrl: null,
				reason: "Configured push destinations target multiple repositories; create the pull request from a terminal.",
			};
		}
	}

	return {
		repoWebUrl: agreedRepoWebUrl,
		reason: "Pull requests require a GitHub-compatible remote URL.",
	};
}

async function resolveSnapshotPrPlan(options: {
	readonly root: string;
	readonly branch: string;
	readonly detached: boolean;
	readonly branches: readonly string[];
	readonly remotes: readonly GitRemoteEntry[];
	readonly primaryRemote: string;
	readonly primaryDefaultBranch: string;
	readonly pushTarget: GitPushExpectation | null;
}): Promise<{ readonly plan: GitPrPlan | null; readonly reason?: string }> {
	if (options.detached || !options.branch) {
		return { plan: null, reason: "Switch to a branch before creating a pull request." };
	}
	if (options.remotes.length === 0 || !options.primaryRemote) {
		return { plan: null, reason: "Add a remote before creating a pull request." };
	}
	if (!options.pushTarget) {
		return {
			plan: null,
			reason: "Git's configuration does not name one remote branch this push would update. Push from a terminal.",
		};
	}
	const push = options.pushTarget;
	const targetDefault =
		push.remote === options.primaryRemote
			? options.primaryDefaultBranch
			: await resolveDefaultBranch(options.root, push.remote, options.branches);
	if (targetDefault && (options.branch === targetDefault || push.into === targetDefault)) {
		return {
			plan: null,
			reason: `Create a branch for this work first: pull requests go into ${targetDefault}.`,
		};
	}
	const targetRemoteEntry = options.remotes.find((r) => r.name === push.remote);
	const { repoWebUrl, reason } = resolveVerifiedPrRepoWebUrl(push.pushUrls, targetRemoteEntry?.fetchUrl);
	if (!repoWebUrl) {
		return {
			plan: null,
			reason,
		};
	}
	const base = targetDefault || "main";
	return {
		plan: {
			push,
			repoWebUrl: repoWebUrl.replace(/\/$/, ""),
			base,
			head: push.into,
		},
	};
}

function validateTransportPushUrl(rawUrl: string): string {
	const trimmedStart = rawUrl.trimStart();
	if (
		rawUrl.length === 0 ||
		rawUrl.length > MAX_PUSH_URL_CHARS ||
		trimmedStart.length === 0 ||
		rawUrl.startsWith("-") ||
		trimmedStart.startsWith("-") ||
		hasControlChars(rawUrl)
	) {
		throw new Error("Remote configures an invalid push URL.");
	}
	if (/^ext::/i.test(trimmedStart)) {
		throw new Error("Git ext:: transport URLs are refused.");
	}
	return rawUrl;
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeStrictUtf8(bytes: Uint8Array, errorMessage: string): string {
	try {
		return STRICT_UTF8_DECODER.decode(bytes);
	} catch {
		throw new Error(errorMessage);
	}
}

async function readRemoteFetchUrlFast(
	root: string,
	remote: string,
	rawConfigBuf: Buffer,
	commonDir?: string,
): Promise<string> {
	if (
		commonDir &&
		!remote.includes("..") &&
		!remote.includes("/") &&
		!remote.includes("\\") &&
		(existsSync(join(commonDir, "remotes", remote)) || existsSync(join(commonDir, "branches", remote)))
	) {
		return await readRemoteFetchUrlExact(root, remote);
	}
	const remoteBuf = Buffer.from(remote, "utf8");
	let firstFetchUrl: string | null = null;
	let entryStart = 0;
	while (entryStart < rawConfigBuf.length) {
		const nulIdx = rawConfigBuf.indexOf(0x00, entryStart);
		const entryEnd = nulIdx < 0 ? rawConfigBuf.length : nulIdx;
		const entryBuf = rawConfigBuf.subarray(entryStart, entryEnd);
		entryStart = nulIdx < 0 ? rawConfigBuf.length : nulIdx + 1;
		if (entryBuf.length === 0) continue;
		const nlIdx = entryBuf.indexOf(0x0a);
		const keyBuf = nlIdx < 0 ? entryBuf : entryBuf.subarray(0, nlIdx);
		const valBuf = nlIdx < 0 ? null : entryBuf.subarray(nlIdx + 1);
		const firstDot = keyBuf.indexOf(0x2e);
		const lastDot = keyBuf.lastIndexOf(0x2e);
		if (firstDot <= 0 || lastDot <= firstDot + 1 || firstDot > 16 || keyBuf.length - lastDot > 32) {
			continue;
		}
		const section = keyBuf.subarray(0, firstDot).toString("latin1").toLowerCase();
		const variable = keyBuf.subarray(lastDot + 1).toString("latin1").toLowerCase();
		if (section === "url" && variable === "insteadof") {
			return await readRemoteFetchUrlExact(root, remote);
		}
		if (section === "remote" && variable === "url" && keyBuf.subarray(firstDot + 1, lastDot).equals(remoteBuf)) {
			if (valBuf === null) return await readRemoteFetchUrlExact(root, remote);
			const decoded = tryDecodeStrictUtf8(valBuf);
			if (decoded === null || decoded.includes("\n") || decoded.includes("\r")) {
				return await readRemoteFetchUrlExact(root, remote);
			}
			if (firstFetchUrl === null) {
				firstFetchUrl = decoded;
			}
		}
	}
	if (firstFetchUrl !== null) {
		return firstFetchUrl;
	}
	return await readRemoteFetchUrlExact(root, remote);
}

async function readRemoteFetchUrlExact(root: string, remote: string): Promise<string> {
	try {
		const res = await execFileAsync(resolveSystemGitBinary(), [...READ_GIT_ARGS, "remote", "get-url", "--", remote], {
			cwd: root,
			env: cleanGitEnv(),
			encoding: "buffer",
			maxBuffer: MAX_PUSH_URL_OUTPUT_BYTES,
			timeout: READ_TIMEOUT_MS,
			windowsHide: true,
		});
		const raw = STRICT_UTF8_DECODER.decode(res.stdout);
		if (process.platform === "win32" && raw.endsWith("\r\n")) {
			return raw.slice(0, -2);
		}
		return raw.endsWith("\n") ? raw.slice(0, -1) : raw;
	} catch {
		return "";
	}
}

async function readRemotePushUrls(root: string, remote: string, preloadedConfigBuf?: Buffer): Promise<readonly string[]> {
	let rawConfigBuf: Buffer;
	if (preloadedConfigBuf) {
		rawConfigBuf = preloadedConfigBuf;
	} else {
		try {
			const cfgOut = await execFileAsync(resolveSystemGitBinary(), [...WRITE_GIT_ARGS, "config", "-z", "--includes", "--list"], {
				cwd: root,
				env: cleanGitEnv(),
				encoding: "buffer",
				maxBuffer: GIT_CONFIG_SNAPSHOT_MAX_BUFFER,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			});
			rawConfigBuf = cfgOut.stdout;
		} catch (error) {
			const info = extractExecFailure(error);
			if (info.code === "ENOENT") {
				throw new Error("Could not start git. Is it installed?");
			}
			throw new Error("Could not safely inspect Git push destination configuration.");
		}
	}

	const directPushUrls: string[] = [];
	const directFetchUrls: string[] = [];
	let hasUrlRewrite = false;
	const remoteBuf = Buffer.from(remote, "utf8");
	const frozenUrlLines: string[] = ['[core]\n\trepositoryformatversion = "0"\n\tbare = "true"\n'];
	let entryStart = 0;
	while (entryStart < rawConfigBuf.length) {
		const nulIdx = rawConfigBuf.indexOf(0x00, entryStart);
		const entryEnd = nulIdx < 0 ? rawConfigBuf.length : nulIdx;
		const entryBuf = rawConfigBuf.subarray(entryStart, entryEnd);
		entryStart = nulIdx < 0 ? rawConfigBuf.length : nulIdx + 1;
		if (entryBuf.length === 0) continue;

		const nlIdx = entryBuf.indexOf(0x0a);
		const keyBuf = nlIdx < 0 ? entryBuf : entryBuf.subarray(0, nlIdx);
		const valBuf = nlIdx < 0 ? null : entryBuf.subarray(nlIdx + 1);
		const firstDot = keyBuf.indexOf(0x2e);
		const lastDot = keyBuf.lastIndexOf(0x2e);
		if (firstDot <= 0 || lastDot <= firstDot + 1 || firstDot > 16 || keyBuf.length - lastDot > 32) {
			continue;
		}
		const section = keyBuf.subarray(0, firstDot).toString("latin1").toLowerCase();
		const variable = keyBuf.subarray(lastDot + 1).toString("latin1").toLowerCase();
		const subsectionBuf = keyBuf.subarray(firstDot + 1, lastDot);
		if (section === "remote" && subsectionBuf.equals(remoteBuf) && (variable === "pushurl" || variable === "url")) {
			const key = decodeStrictUtf8(
				keyBuf,
				"Repository configures a non-UTF-8 Git remote or URL rewrite key that cannot be represented safely.",
			);
			if (valBuf === null || hasControlChars(key)) {
				throw new Error("Remote configures an invalid push URL.");
			}
			const val = decodeStrictUtf8(
				valBuf,
				"Remote configures a non-UTF-8 push URL that cannot be represented safely.",
			);
			validateTransportPushUrl(val);
			frozenUrlLines.push(encodeFrozenGitConfigEntry(`${key}\n${val}`));
			if (variable === "pushurl") directPushUrls.push(val);
			else directFetchUrls.push(val);
		} else if (section === "url" && (variable === "insteadof" || variable === "pushinsteadof")) {
			const key = decodeStrictUtf8(
				keyBuf,
				"Repository configures a non-UTF-8 Git remote or URL rewrite key that cannot be represented safely.",
			);
			const subsection = decodeStrictUtf8(
				subsectionBuf,
				"Repository configures a non-UTF-8 Git URL rewrite that cannot be represented safely.",
			);
			if (valBuf === null) {
				throw new Error("Repository configures an invalid Git URL rewrite.");
			}
			const val = decodeStrictUtf8(
				valBuf,
				"Repository configures a non-UTF-8 Git URL rewrite that cannot be represented safely.",
			);
			if (
				subsection.length === 0 ||
				subsection.length > MAX_PUSH_URL_CHARS ||
				val.length > MAX_PUSH_URL_CHARS ||
				hasControlChars(key) ||
				hasControlChars(subsection) ||
				hasControlChars(val)
			) {
				throw new Error("Repository configures an invalid Git URL rewrite.");
			}
			hasUrlRewrite = true;
			frozenUrlLines.push(encodeFrozenGitConfigEntry(`${key}\n${val}`));
		}
	}

	const maxSourceCount = directPushUrls.length > 0 ? directPushUrls.length : directFetchUrls.length;
	if (maxSourceCount === 0) {
		throw new Error(`Remote "${remote}" does not configure a push destination URL.`);
	}
	if (!hasUrlRewrite) {
		return Object.freeze(directPushUrls.length > 0 ? directPushUrls : directFetchUrls);
	}

	const outerDir = mkdtempSync(join(tmpdir(), "fht-git-url-"));
	const snapDir = join(outerDir, "gitdir");
	const emptyGlobal = join(outerDir, "empty.gitconfig");
	let rawBuf: Buffer;
	try {
		mkdirSync(join(snapDir, "objects"), { recursive: true, mode: 0o700 });
		mkdirSync(join(snapDir, "refs"), { recursive: true, mode: 0o700 });
		writeFileSync(emptyGlobal, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
		writeFileSync(join(snapDir, "HEAD"), "ref: refs/heads/main\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
		writeFileSync(join(snapDir, "config"), frozenUrlLines.join(""), { encoding: "utf8", mode: 0o600, flag: "wx" });

		const env = cleanGitEnv();
		env["GIT_DIR"] = snapDir;
		env["GIT_CONFIG_NOSYSTEM"] = "1";
		env["GIT_CONFIG_GLOBAL"] = emptyGlobal;
		const res = await execFileAsync(
			resolveSystemGitBinary(),
			[...READ_GIT_ARGS, "remote", "get-url", "--push", "--all", "--", remote],
			{
				cwd: root,
				env,
				encoding: "buffer",
				maxBuffer: MAX_PUSH_URL_OUTPUT_BYTES,
				timeout: READ_TIMEOUT_MS,
				windowsHide: true,
			},
		);
		rawBuf = res.stdout;
	} catch (error) {
		const info = extractExecFailure(error);
		if (info.code === "ENOENT") {
			throw new Error("Could not start git. Is it installed?");
		}
		const detail = (info.stderr || info.message).trim();
		throw new Error(detail ? detail.slice(-500) : `Could not resolve push destination URLs for remote "${remote}".`);
	} finally {
		rmSync(outerDir, { recursive: true, force: true });
	}

	const raw = decodeStrictUtf8(
		rawBuf,
		"Remote push destination resolved to non-UTF-8 bytes that cannot be represented safely.",
	);
	const stripped =
		process.platform === "win32" && raw.endsWith("\r\n")
			? raw.slice(0, -2)
			: raw.endsWith("\n")
				? raw.slice(0, -1)
				: raw;
	if (stripped.length === 0) {
		throw new Error(`Remote "${remote}" does not configure a push destination URL.`);
	}
	const lines = process.platform === "win32" ? stripped.split(/\r?\n/) : stripped.split("\n");
	const urls = lines.map(validateTransportPushUrl);
	if (urls.length === 0 || urls.length > maxSourceCount) {
		throw new Error("Remote configures an ambiguous push URL list.");
	}
	return urls;
}

export interface PlannedGitPush {
	readonly branch: string;
	readonly remote: string;
	readonly into: string;
	readonly pushUrls: readonly string[];
	readonly setUpstream: boolean;
	readonly mode?: GitPushPlanMode;
}

export interface PlanGitPushOptions {
	readonly mode?: GitPushPlanMode;
}

export async function planGitPush(
	root: string,
	upstream?: string,
	options?: PlanGitPushOptions,
): Promise<PlannedGitPush> {
	const branchState = await readCurrentBranchState(root);
	if (branchState.nonUtf8) {
		throw new Error("Current branch name contains non-UTF-8 bytes that cannot be represented safely. Push from a terminal.");
	}
	const branch = branchState.branch;
	if (!branch || branchState.detached) throw new Error("Switch to a branch before pushing.");
	if (!(await isValidBranchRef(root, branch))) {
		throw new Error("Invalid branch name.");
	}
	const configuredRemotes = await readConfiguredRemotesExact(root);
	if (configuredRemotes.length === 0) {
		throw new Error("Add a remote before pushing.");
	}
	const rawConfigBuf = await readFullGitConfigBuffer(root);
	if (!rawConfigBuf) {
		throw new Error("Could not safely inspect Git push configuration.");
	}
	const parsedPushConfig = parsePushPolicyFromConfigBuffer(rawConfigBuf, branch);
	const [currentUpstream, effectiveAutoSetup] = await Promise.all([
		readUpstreamAbbrevExact(root),
		parsedPushConfig ? resolveAutoSetupRemote(root, parsedPushConfig) : Promise.resolve("invalid" as const),
	]);
	const useConfiguredPushPolicy =
		Boolean(currentUpstream) ||
		parsedPushConfig === null ||
		hasExplicitBranchPushPolicy(parsedPushConfig, configuredRemotes, effectiveAutoSetup);

	const hasExplicitUpstreamArg =
		upstream !== undefined && upstream.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "") !== "";
	if (options?.mode === "policy" && hasExplicitUpstreamArg) {
		throw new Error("The push mode changed after confirmation was opened. Refresh Git status and push again; nothing was pushed.");
	}
	if (hasExplicitUpstreamArg) {
		const remote = validateConfiguredRemote(upstream, configuredRemotes);
		if (options?.mode === "publish" && useConfiguredPushPolicy) {
			throw new Error("The push configuration changed after confirmation was opened. Refresh Git status and push again; nothing was pushed.");
		}
		if (await isRemoteMirrorBlocked(root, remote, rawConfigBuf)) {
			throw new Error(`Remote "${remote}" is configured as a mirror remote. Push from a terminal.`);
		}
		const pushUrls = await readRemotePushUrls(root, remote, rawConfigBuf);
		return {
			branch,
			remote,
			into: branch,
			pushUrls,
			setUpstream: true,
			mode: "publish",
		};
	}
	if (useConfiguredPushPolicy) {
		if (options?.mode === "publish") {
			throw new Error("The push configuration changed after confirmation was opened. Refresh Git status and push again; nothing was pushed.");
		}
		const target = await resolvePushPolicyPlan(root, branch, {
			rawConfigBuf,
			parsedConfig: parsedPushConfig,
			configuredRemotes,
			checkedOutBranch: branch,
			precomputedAutoSetup: effectiveAutoSetup,
		});
		if (!target || !target.ref.startsWith("refs/heads/")) {
			throw new Error("Git's configuration does not name one branch this push would update. Push from a terminal.");
		}
		const remote = validateConfiguredRemote(target.remote, configuredRemotes);
		const into = target.ref.slice("refs/heads/".length);
		if (!(await isValidBranchRef(root, into))) {
			throw new Error("Invalid remote branch name.");
		}
		const pushUrls = await readRemotePushUrls(root, remote, rawConfigBuf);
		return {
			branch,
			remote,
			into,
			pushUrls,
			setUpstream: target.setUpstream,
			mode: "policy",
		};
	}
	const fallback = configuredRemotes.includes("origin") ? "origin" : configuredRemotes[0]!;
	const remote = validateConfiguredRemote(fallback, configuredRemotes);
	if (await isRemoteMirrorBlockedFromParsed(root, remote, parsedPushConfig)) {
		throw new Error(`Remote "${remote}" is configured as a mirror remote. Push from a terminal.`);
	}
	const pushUrls = await readRemotePushUrls(root, remote, rawConfigBuf);
	return {
		branch,
		remote,
		into: branch,
		pushUrls,
		setUpstream: true,
		mode: "publish",
	};
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function assertPushExpectationMatches(
	plan: PlannedGitPush,
	expect: GitPushExpectation,
	options?: {
		readonly mode?: GitPushPlanMode;
		readonly expectSetUpstream?: boolean;
	},
): void {
	const expectedMode = options?.mode ?? expect.mode;
	const expectedSetUpstream = options?.expectSetUpstream ?? expect.setUpstream;
	if (
		typeof expect !== "object" ||
		expect === null ||
		expect.branch !== plan.branch ||
		expect.remote !== plan.remote ||
		expect.into !== plan.into ||
		!Array.isArray(expect.pushUrls) ||
		expect.pushUrls.length === 0 ||
		!stringArraysEqual(expect.pushUrls, plan.pushUrls) ||
		(expectedMode !== undefined && plan.mode !== undefined && expectedMode !== plan.mode) ||
		(expectedSetUpstream !== undefined && expectedSetUpstream !== plan.setUpstream)
	) {
		throw new Error(
			`The push target changed to ${plan.remote}/${plan.into} after you confirmed. Nothing was pushed; check the branch and remote, then push again.`,
		);
	}
}

async function runImmutableGitPush(root: string, plan: PlannedGitPush): Promise<string> {
	const { gitDir, commonDir, rawConfig } = await readGitMetadataSnapshot(root);
	const keptSections = new Set(["core", "extensions", "credential", "http", "ssh", "gpg", "user", "pack", "protocol"]);
	const frozenLines: string[] = [];
	const configuredFetchSpecs: string[] = [];
	let sawPushGpgSign = false;
	let sawBlockedSigningConfig = false;
	for (const entry of rawConfig.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		const key = nl < 0 ? entry : entry.slice(0, nl);
		const low = key.toLowerCase();
		const firstDot = low.indexOf(".");
		if (firstDot <= 0) continue;
		const section = low.slice(0, firstDot);
		if (section === "remote") {
			const lastDot = key.lastIndexOf(".");
			if (
				lastDot > firstDot + 1 &&
				low.slice(lastDot + 1) === "fetch" &&
				key.slice(firstDot + 1, lastDot) === plan.remote &&
				!hasConfigControlChars(entry)
			) {
				configuredFetchSpecs.push(encodeFrozenGitConfigEntry(entry));
			}
			continue;
		}
		if (section === "push") {
			if (low === "push.gpgsign") {
				if (hasConfigControlChars(entry)) {
					throw new Error("Unsupported control characters in push.gpgSign configuration; push was refused.");
				}
				sawPushGpgSign = true;
				frozenLines.push(encodeFrozenGitConfigEntry(entry));
				continue;
			}
			if (
				(low === "push.pushoption" || low === "push.negotiate" || low === "push.usebitmaps") &&
				!hasConfigControlChars(entry)
			) {
				frozenLines.push(encodeFrozenGitConfigEntry(entry));
			}
			continue;
		}
		// Omit remote.*, url.* (insteadOf / pushInsteadOf), include.*, and filter.* so Git pushes
		// exclusively to the validated transport destination URLs in `plan.pushUrls`.
		if (!keptSections.has(section)) continue;
		if (hasConfigControlChars(entry)) {
			if (section === "gpg" || low === "user.signingkey") {
				sawBlockedSigningConfig = true;
			}
			continue;
		}
		if (
			low === "core.fsmonitor" ||
			low === "core.worktree" ||
			low === "core.bare" ||
			low === "extensions.worktreeconfig"
		) {
			continue;
		}
		frozenLines.push(encodeFrozenGitConfigEntry(entry));
	}
	frozenLines.push('[core]\n\tbare = "false"\n');
	frozenLines.push(encodeFrozenGitConfigEntry(`remote.${plan.remote}.url\n${plan.pushUrls[0]!}`));
	for (const pushUrl of plan.pushUrls) {
		frozenLines.push(encodeFrozenGitConfigEntry(`remote.${plan.remote}.pushurl\n${pushUrl}`));
	}
	frozenLines.push(...configuredFetchSpecs);

	const outerDir = mkdtempSync(join(tmpdir(), "fht-git-push-"));
	const snapDir = join(outerDir, "gitdir");
	const emptyGlobal = join(outerDir, "empty.gitconfig");
	try {
		mkdirSync(snapDir, { mode: 0o700 });
		writeFileSync(emptyGlobal, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
		for (const name of COMMON_GIT_PUSH_ENTRIES) {
			linkOrCopyGitEntry(join(commonDir, name), join(snapDir, name));
		}
		for (const name of WORKTREE_PRIVATE_GIT_ENTRIES) {
			if (name === "HEAD" || name === "index") continue;
			linkOrCopyGitEntry(join(gitDir, name), join(snapDir, name));
		}
		writeFileSync(join(snapDir, "HEAD"), readFileSync(join(gitDir, "HEAD")), { mode: 0o600, flag: "wx" });
		snapshotValidatedGitIndexes(gitDir, snapDir);
		const frozenConfigPath = join(snapDir, "config");
		writeFileSync(frozenConfigPath, frozenLines.join(""), { encoding: "utf8", mode: 0o600, flag: "wx" });

		const env = cleanGitEnv(true);
		env["GIT_DIR"] = snapDir;
		env["GIT_WORK_TREE"] = root;
		env["GIT_CONFIG_NOSYSTEM"] = "1";
		env["GIT_CONFIG_GLOBAL"] = emptyGlobal;
		if (sawBlockedSigningConfig && sawPushGpgSign) {
			let mandatorySign = false;
			try {
				const boolOut = await execFileAsync(
					resolveSystemGitBinary(),
					["config", "--no-includes", "--file", frozenConfigPath, "--type=bool", "--get", "push.gpgsign"],
					{
						cwd: root,
						env,
						encoding: "utf8",
						timeout: READ_TIMEOUT_MS,
						windowsHide: true,
					},
				);
				mandatorySign = boolOut.stdout.trim() === "true";
			} catch {
				// Non-boolean values (`if-asked` or invalid strings) are evaluated natively by `git push` below.
			}
			if (mandatorySign) {
				throw new Error("Unsupported control characters in Git signing configuration; signed push was refused.");
			}
		}
		const out = await runProcess(
			root,
			"git",
			[
				...WRITE_GIT_ARGS,
				"-c",
				"protocol.ext.allow=never",
				"push",
				"--no-follow-tags",
				"--recurse-submodules=no",
				"--receive-pack=git-receive-pack",
				"--",
				plan.remote,
				`refs/heads/${plan.branch}:refs/heads/${plan.into}`,
			],
			WRITE_TIMEOUT_MS,
			true,
			env,
		);
		if (plan.setUpstream) {
			await gitWrite(root, ["config", `branch.${plan.branch}.remote`, plan.remote]);
			await gitWrite(root, ["config", "--replace-all", `branch.${plan.branch}.merge`, `refs/heads/${plan.into}`]);
		}
		return out;
	} finally {
		rmSync(outerDir, { recursive: true, force: true });
	}
}

async function executeGitPush(
	root: string,
	options?: {
		readonly upstream?: string;
		readonly mode?: GitPushPlanMode;
		readonly expectSetUpstream?: boolean;
		readonly expect?: GitPushExpectation;
	},
): Promise<string> {
	const effectiveMode = options?.mode ?? options?.expect?.mode;
	const plan = await planGitPush(
		root,
		options?.upstream,
		effectiveMode !== undefined ? { mode: effectiveMode } : undefined,
	);
	if (options?.expect !== undefined) {
		assertPushExpectationMatches(plan, options.expect, {
			...(effectiveMode !== undefined ? { mode: effectiveMode } : {}),
			...(options?.expectSetUpstream !== undefined ? { expectSetUpstream: options.expectSetUpstream } : {}),
		});
	}
	return await runImmutableGitPush(root, plan);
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
		const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain", "-z"]), root);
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
			const staged = (await gitRead(root, ["diff", "--cached", "--name-only"])).trim();
			if (!staged) {
				throw new Error("No staged changes to commit. Stage at least one file first.");
			}
			const output = await gitWrite(root, ["commit", "-m", message.slice(0, MAX_COMMIT_MESSAGE_CHARS)]);
			return { output };
		}
		case "switch": {
			const branch = await validateBranchName(root, input.branch);
			const output = await gitWrite(root, ["switch", "--", branch]);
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
			const currentState = await readCurrentBranchState(root);
			if (currentState.nonUtf8) throw new Error("Current branch name contains non-UTF-8 bytes; merge from a terminal.");
			const current = currentState.branch;
			if (!current || currentState.detached) throw new Error("Switch to a branch before merging.");
			if (current === branch) throw new Error("Cannot merge a branch into itself.");
			const qualifiedBranch = `refs/heads/${branch}`;
			await gitRead(root, ["rev-parse", "--verify", "--quiet", `${qualifiedBranch}^{commit}`]);
			const res = await gitWriteAllowFailure(root, ["merge", "--no-edit", qualifiedBranch]);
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
			const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain", "-z"]), root);
			const mainWorktree = worktrees[0]?.path ?? root;
			if (mainWorktree === root) {
				throw new Error("This folder is already the main repository worktree.");
			}
			const branchState = await readCurrentBranchState(root);
			if (branchState.nonUtf8) throw new Error("Linked worktree branch name contains non-UTF-8 bytes; merge from a terminal.");
			const branch = branchState.branch;
			if (!branch || branchState.detached) throw new Error("The linked worktree is not on a branch.");
			const wtDirty = await gitRead(root, ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=dirty"]);
			if (wtDirty.trim()) {
				throw new Error("Commit the worktree's changes first: only commits are merged.");
			}
			hooks.assertTargetIdle?.(mainWorktree, { checkTerminals: false });
			const targetState = await readCurrentBranchState(mainWorktree);
			if (targetState.nonUtf8) throw new Error("Main worktree branch name contains non-UTF-8 bytes; merge from a terminal.");
			const targetBranch = targetState.branch;
			if (!targetBranch || targetState.detached) throw new Error("The main folder is not on a branch.");
			if (targetBranch === branch) throw new Error("The main folder already has this branch checked out.");
			const mainDirty = await gitRead(mainWorktree, ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=dirty"]);
			if (mainDirty.trim()) {
				throw new Error(`The main folder (${mainWorktree}) has uncommitted changes. Commit or stash them, then merge again.`);
			}
			const qualifiedBranch = `refs/heads/${branch}`;
			await gitRead(mainWorktree, ["rev-parse", "--verify", "--quiet", `${qualifiedBranch}^{commit}`]);
			const res = await gitWriteAllowFailure(mainWorktree, ["merge", "--no-ff", "--no-edit", qualifiedBranch]);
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
			const args = ["-c", "protocol.ext.allow=never", "fetch"];
			if (input.remote && input.remote.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "") !== "") {
				const configured = await readConfiguredRemotesExact(root);
				const remote = validateConfiguredRemote(input.remote, configured);
				args.push("--", remote);
			}
			const output = await gitWrite(root, args);
			return { output };
		}
		case "pull": {
			if (!input.confirm) throw new Error("Confirm pulling fast-forward updates from the remote.");
			const output = await gitWrite(root, ["-c", "protocol.ext.allow=never", "pull", "--ff-only"]);
			return { output };
		}
		case "push": {
			if (!input.confirm) throw new Error("Confirm pushing commits to the remote.");
			const output = await executeGitPush(root, {
				...(input.upstream !== undefined ? { upstream: input.upstream } : {}),
				...(input.mode !== undefined ? { mode: input.mode } : {}),
				...(input.expectSetUpstream !== undefined ? { expectSetUpstream: input.expectSetUpstream } : {}),
				...(input.expect !== undefined ? { expect: input.expect } : {}),
			});
			return { output };
		}
		case "worktree-add": {
			const branch = await validateBranchName(root, input.branch);
			const existingBranches = await readLocalBranchesExact(root);
			if (existingBranches.includes(branch)) {
				throw new Error(`A branch named "${branch}" already exists. Choose another name.`);
			}
			const rawBase = input.base ?? "";
			let resolvedBase = "";
			if (rawBase.startsWith("refs/heads/")) {
				const baseBranch = rawBase.slice("refs/heads/".length);
				if (!(await isValidBranchRef(root, baseBranch))) {
					throw new Error("Invalid base branch or revision.");
				}
				resolvedBase = rawBase;
			} else if (rawBase.length > 0 && existingBranches.includes(rawBase)) {
				resolvedBase = `refs/heads/${rawBase}`;
			} else {
				resolvedBase = rawBase.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
				if (resolvedBase.length > 0 && existingBranches.includes(resolvedBase)) {
					resolvedBase = `refs/heads/${resolvedBase}`;
				}
			}
			if (resolvedBase) {
				if (
					resolvedBase.startsWith("-") ||
					!isWellFormedUnicodeString(resolvedBase) ||
					hasControlChars(resolvedBase) ||
					resolvedBase.length > 256
				) {
					throw new Error("Invalid base branch or revision.");
				}
				await gitRead(root, ["rev-parse", "--verify", "--quiet", `${resolvedBase}^{commit}`]);
			}
			const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain", "-z"]), root);
			const mainWorktree = worktrees[0]?.path ?? root;
			const repoSlug = basename(mainWorktree).replace(/[^A-Za-z0-9_.-]/g, "-") || "repository";
			const branchSlug = branch.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60) || "branch";
			const parentDir = join(resolve(homeDir), "worktrees", repoSlug);
			mkdirSync(parentDir, { recursive: true });
			const suffix = randomBytes(3).toString("hex");
			const targetPath = join(parentDir, `${branchSlug}-${suffix}`);
			const args = ["worktree", "add", "-b", branch, targetPath, ...(resolvedBase ? [resolvedBase] : [])];
			const output = await gitWrite(root, args);
			const canonicalTarget = canonicalExistingDirectory(targetPath) ?? resolve(targetPath);
			return { output, worktreePath: canonicalTarget };
		}
		case "worktree-remove": {
			if (!input.confirm) throw new Error("Confirm removing this clean worktree.");
			const target = canonicalExistingDirectory(input.path);
			if (!target) throw new Error("That worktree folder no longer exists.");
			const worktrees = parseWorktrees(await gitTryRead(root, ["worktree", "list", "--porcelain", "-z"]), root);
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
			const targetDirty = await gitRead(target, ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=dirty"]);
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
			const livePr = status.prTarget;
			if (!livePr) {
				throw new Error(status.prDisabledReason || "Switch to a feature branch with a configured remote before creating a pull request.");
			}
			const usePolicy = status.pushTargetMode === "policy";
			const plan = await planGitPush(
				root,
				!usePolicy ? livePr.push.remote : undefined,
				{ mode: usePolicy ? "policy" : "publish" },
			);
			if (input.expectPr !== undefined) {
				assertPushExpectationMatches(plan, input.expectPr.push, {
					...(input.expectPushMode !== undefined ? { mode: input.expectPushMode } : {}),
					...(input.expectSetUpstream !== undefined ? { expectSetUpstream: input.expectSetUpstream } : {}),
				});
				if (
					input.expectPr.repoWebUrl.replace(/\/$/, "") !== livePr.repoWebUrl ||
					input.expectPr.base !== livePr.base ||
					input.expectPr.head !== livePr.head
				) {
					throw new Error(
						`The pull request target changed to ${livePr.head} -> ${livePr.base} (${livePr.repoWebUrl}) after you confirmed. Nothing was pushed or created; review the branch and remote, then try again.`,
					);
				}
			} else if (input.expect !== undefined) {
				assertPushExpectationMatches(plan, input.expect, {
					...(input.expectPushMode !== undefined ? { mode: input.expectPushMode } : {}),
					...(input.expectSetUpstream !== undefined ? { expectSetUpstream: input.expectSetUpstream } : {}),
				});
			}
			// Always run the confirmed idempotent push against the pinned destination URLs so a stale
			// local tracking ref or divergent fetch/push URL cannot skip required publication.
			const pushOutput = await runImmutableGitPush(root, plan);
			const { repoWebUrl, base, head } = livePr;
			const title = input.title?.trim() ?? "";
			const body = input.body?.trim() ?? "";
			const compareUrl = `${repoWebUrl}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?expand=1`;
			if (status.ghAvailable) {
				const ghArgs = ["pr", "create", "--repo", repoWebUrl, "--head", head, "--base", base];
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
				const url = foundUrl ? validateExternalHttpsUrl(foundUrl) : compareUrl;
				return {
					output: [pushOutput, ghOut].filter(Boolean).join("\n").trim(),
					pr: { url, created: true, mode: "gh", base, head },
				};
			}
			return {
				output: pushOutput.trim() || `Compare page ready for ${head} -> ${base}.`,
				pr: { url: compareUrl, created: false, mode: "compare-url", base, head },
			};
		}
		default: {
			const _exhaustive: never = input;
			throw new Error(`Unknown Git action: ${String(_exhaustive)}`);
		}
	}
}
