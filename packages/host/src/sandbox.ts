import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, machine } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { hasAcpMcpMarker } from "./acp-mcp.js";
import { linkedWorktree, writableGitMetadata, worktreeRefFiles, type LinkedWorktree } from "./linked-worktree.js";
import { configuredMcpServers, mcpSocketDirForHome } from "./mcp.js";
import { folderTrust, loadSettings } from "./session.js";
import { promisify } from "node:util";
import {
	HostBashExecutor,
	filterEnv,
	freehandHome,
	googleCredentialFile,
	killProcessTree,
	type BashExecutionRequest,
	type BashExecutionResult,
	type BashExecutor,
} from "@freehandts/core";

export type SandboxMode = "host" | "native" | "docker";
export type NativeSandbox = "seatbelt" | "bubblewrap";

const exec = promisify(execFile);

export class SandboxUnavailableError extends Error {
	public constructor() {
		super("Native Bash sandbox is unavailable. Install Bubblewrap on Linux, or explicitly choose --sandbox docker or --sandbox host.");
		this.name = "SandboxUnavailableError";
	}
}

export function nativeSandbox(): NativeSandbox | null {
	if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) return "seatbelt";
	if (process.platform === "linux" && (existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap"))) return "bubblewrap";
	return null;
}

export interface SandboxConfig {
	readonly mode: SandboxMode;
	readonly writableRoots?: readonly string[];
	readonly deniedReadPaths?: readonly string[];
	readonly allowNetwork?: boolean;
	readonly dockerImage?: string;
	readonly homeDir?: string;
	readonly boundWorkdir?: string;
}

function safeRealpath(p: string): string {
	const abs = resolve(p);
	try {
		return realpathSync(abs);
	} catch {
		const parent = dirname(abs);
		try {
			return join(realpathSync(parent), abs.slice(parent.length + 1));
		} catch {
			return abs;
		}
	}
}

function trustedLinkedWorktree(cwd: string, homeDir?: string): LinkedWorktree | null {
	const tree = linkedWorktree(cwd);
	return tree && folderTrust(tree.project, homeDir) === true && folderTrust(cwd, homeDir) === true ? tree : null;
}

function inside(root: string, path: string): boolean {
	const offset = relative(safeRealpath(root), path);
	return offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset);
}

function escapeSbplString(s: string): string {
	return s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function defaultDeniedReadPaths(homeDir: string = freehandHome()): string[] {
	const userHome = homedir();
	const adc = resolve(googleCredentialFile());
	let credentialFile: string[] = [];
	try {
		// A mistaken directory in GOOGLE_APPLICATION_CREDENTIALS must not hide the entire project.
		if (statSync(adc).isFile()) credentialFile = [adc];
	} catch {
		// No readable credentials at this path.
	}
	return [
		join(homeDir, "auth.json"),
		join(homeDir, "auth.lock"),
		join(homeDir, "copilot-sdk"),
		...credentialFile,
		join(homeDir, "sandbox-policies"),
		join(homeDir, "ui"),
		join(homeDir, "config.json"),
		join(homeDir, "web.json"),
		join(userHome, ".ssh"),
		join(userHome, ".aws"),
		join(userHome, ".gnupg"),
	];
}

export function buildSeatbeltProfile(options: {
	readonly writableFiles?: readonly string[];
	readonly writableRoots: readonly string[];
	readonly deniedReadPaths: readonly string[];
	readonly allowNetwork: boolean;
}): string {
	const writable = new Set<string>(["/dev", ...options.writableRoots.map(safeRealpath)]);
	const denied = new Set<string>(options.deniedReadPaths.map(safeRealpath));

	const lines: string[] = [
		"(version 1)",
		"(allow default)",
		...(options.allowNetwork ? [] : ['(deny network* (remote ip))']),
		'(deny file-write* (subpath "/"))',
	];

	const allowSubpaths = [...writable]
		.filter(Boolean)
		.map((p) => `(subpath "${escapeSbplString(p)}")`)
		.join(" ");
	lines.push(`(allow file-write* ${allowSubpaths})`);
	for (const path of options.writableFiles ?? []) lines.push(`(allow file-write* (literal "${escapeSbplString(path)}"))`);

	for (const d of denied) {
		if (!d) continue;
		const esc = escapeSbplString(d);
		lines.push(`(deny file-read-data (subpath "${esc}") (literal "${esc}"))`);
		lines.push(`(deny file-write* (subpath "${esc}") (literal "${esc}"))`);
	}

	return lines.join("\n");
}

export function nativeSandboxAccessPaths(
	homeDir: string | undefined,
	explicitDeniedReadPaths: readonly string[] = [],
	sessionDir?: string,
): { readonly deniedReadPaths: string[]; readonly mcpWritableDir: string | null } {
	const effectiveHome = homeDir ?? freehandHome();
	const mcpConfigured = Object.keys(configuredMcpServers(loadSettings(effectiveHome))).length > 0;
	const acpMcpBound = Boolean(sessionDir && hasAcpMcpMarker(sessionDir));
	const configPath = join(effectiveHome, "config.json");
	// When global MCP servers are configured, `<cli> mcp` reads FREEHANDTS_HOME/config.json and stores
	// persistent daemon sockets in the home's private 0700 MCP socket directory; auth files stay denied.
	// Session-scoped ACP MCP sockets also live in that private 0700 directory while config.json stays denied
	// whenever no global MCP servers are configured.
	const defaultDenied = defaultDeniedReadPaths(effectiveHome).filter(
		(path) => !(mcpConfigured && path === configPath),
	);
	let mcpWritableDir: string | null = null;
	if (mcpConfigured || acpMcpBound) {
		mcpWritableDir = mcpSocketDirForHome(effectiveHome);
	}
	return {
		deniedReadPaths: [...defaultDenied, ...explicitDeniedReadPaths],
		mcpWritableDir,
	};
}

export class SeatbeltBashExecutor implements BashExecutor {
	private readonly writableRoots: readonly string[];
	private readonly explicitDeniedReadPaths: readonly string[];
	private readonly deniedReadPaths: readonly string[];
	private readonly allowNetwork: boolean;
	private readonly homeDir?: string;

	public constructor(config: SandboxConfig) {
		this.homeDir = config.homeDir;
		this.writableRoots = config.writableRoots ?? [];
		this.explicitDeniedReadPaths = config.deniedReadPaths ?? [];
		this.deniedReadPaths = [
			...defaultDeniedReadPaths(config.homeDir),
			...this.explicitDeniedReadPaths,
		];
		this.allowNetwork = config.allowNetwork ?? true;
	}

	public allowLocalImage(path: string): boolean {
		return !this.deniedReadPaths.some(root => inside(root, path));
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		mkdirSync(req.cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });

		const sessionEnv = req.env["FREEHANDTS_SESSION"];
		const sandboxTmp = join(sessionEnv ?? req.cwd, ".tmp");
		mkdirSync(sandboxTmp, { recursive: true });
		const worktree = trustedLinkedWorktree(req.cwd, this.homeDir);
		const { deniedReadPaths, mcpWritableDir } = nativeSandboxAccessPaths(this.homeDir, this.explicitDeniedReadPaths, sessionEnv);
		const writableRoots = [
			...(worktree ? writableGitMetadata(worktree, false) : []),
			req.cwd,
			sandboxTmp,
			...(sessionEnv ? [sessionEnv] : []),
			...(mcpWritableDir ? [mcpWritableDir] : []),
			...this.writableRoots,
		];
		const profile = buildSeatbeltProfile({
			writableFiles: worktree ? worktreeRefFiles(worktree) : [],
			writableRoots,
			deniedReadPaths,
			allowNetwork: this.allowNetwork,
		});

		const fd = openSync(req.outputFilePath, "w", 0o600);
		writeSync(fd, Buffer.from(`$ ${req.command}\n`, "utf8"));
		const shellBin = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
		const startedAt = performance.now();

		return await new Promise<BashExecutionResult>((resolvePromise, rejectPromise) => {
			let killedByTimeout = false;
			let settled = false;

			const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, shellBin, "-lc", req.command], {
				cwd: req.cwd,
				env: { ...req.env, TMPDIR: sandboxTmp },
				stdio: ["ignore", fd, fd],
				detached: true,
			});

			const finish = (exitCode: number, err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				req.signal.removeEventListener("abort", onAbort);
				try {
					closeSync(fd);
				} catch {
					// Already closed.
				}
				const durationSec = (performance.now() - startedAt) / 1000;
				if (err) rejectPromise(err);
				else resolvePromise({ exitCode, killedByTimeout, durationSec });
			};

			const onAbort = () => killProcessTree(child.pid);
			if (req.signal.aborted) {
				killProcessTree(child.pid);
			} else {
				req.signal.addEventListener("abort", onAbort, { once: true });
			}

			const timer = setTimeout(() => {
				killedByTimeout = true;
				killProcessTree(child.pid);
			}, req.timeoutSec * 1000);

			child.on("error", (err) => finish(127, err));
			child.on("close", (code, sig) => finish(code ?? (sig ? 128 : 1)));
		});
	}
}

export class BubblewrapBashExecutor implements BashExecutor {
	private readonly writableRoots: readonly string[];
	private readonly explicitDeniedReadPaths: readonly string[];
	private readonly deniedReadPaths: readonly string[];
	private readonly allowNetwork: boolean;
	private readonly homeDir?: string;

	public constructor(config: SandboxConfig) {
		this.homeDir = config.homeDir;
		this.writableRoots = config.writableRoots ?? [];
		this.explicitDeniedReadPaths = config.deniedReadPaths ?? [];
		this.deniedReadPaths = [
			...defaultDeniedReadPaths(config.homeDir),
			...this.explicitDeniedReadPaths,
		];
		this.allowNetwork = config.allowNetwork ?? true;
	}

	public allowLocalImage(path: string): boolean {
		return !this.deniedReadPaths.some(root => inside(root, path));
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		mkdirSync(req.cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });
		const sessionEnv = req.env["FREEHANDTS_SESSION"];
		const sandboxTmp = join(sessionEnv ?? req.cwd, ".tmp");
		mkdirSync(sandboxTmp, { recursive: true });
		const worktree = trustedLinkedWorktree(req.cwd, this.homeDir);
		const { deniedReadPaths, mcpWritableDir } = nativeSandboxAccessPaths(this.homeDir, this.explicitDeniedReadPaths, sessionEnv);
		const writable = new Set<string>([
			...(worktree ? writableGitMetadata(worktree) : []),
			safeRealpath(req.cwd),
			safeRealpath(sandboxTmp),
			...(sessionEnv ? [safeRealpath(sessionEnv)] : []),
			...(mcpWritableDir ? [safeRealpath(mcpWritableDir)] : []),
			...this.writableRoots.map(safeRealpath),
		]);

		const args: string[] = [
			"--die-with-parent",
			"--ro-bind",
			"/",
			"/",
			"--dev",
			"/dev",
			"--proc",
			"/proc",
			...(this.allowNetwork ? [] : ["--unshare-net"]),
		];
		for (const root of writable) {
			if (existsSync(root)) {
				args.push("--bind", root, root);
			}
		}
		for (const denied of deniedReadPaths) {
			const real = safeRealpath(denied);
			if (existsSync(real)) {
				try {
					const { statSync } = await import("node:fs");
					if (statSync(real).isDirectory()) {
						args.push("--tmpfs", real);
					} else {
						args.push("--ro-bind", "/dev/null", real);
					}
				} catch {
					// Skip inaccessible path.
				}
			}
		}
		const shellBin = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
		args.push("--chdir", safeRealpath(req.cwd), shellBin, "-lc", req.command);

		const fd = openSync(req.outputFilePath, "w", 0o600);
		writeSync(fd, Buffer.from(`$ ${req.command}\n`, "utf8"));
		const startedAt = performance.now();

		return await new Promise<BashExecutionResult>((resolvePromise, rejectPromise) => {
			let killedByTimeout = false;
			let settled = false;
			const binary = existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : "/bin/bwrap";
			const child = spawn(binary, args, {
				cwd: req.cwd,
				env: { ...req.env, TMPDIR: sandboxTmp },
				stdio: ["ignore", fd, fd],
				detached: true,
			});
			const finish = (exitCode: number, err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				req.signal.removeEventListener("abort", onAbort);
				try {
					closeSync(fd);
				} catch {
					// Already closed.
				}
				const durationSec = (performance.now() - startedAt) / 1000;
				if (err) rejectPromise(err);
				else resolvePromise({ exitCode, killedByTimeout, durationSec });
			};
			const onAbort = () => killProcessTree(child.pid);
			if (req.signal.aborted) killProcessTree(child.pid);
			else req.signal.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				killedByTimeout = true;
				killProcessTree(child.pid);
			}, req.timeoutSec * 1000);
			child.on("error", (err) => finish(127, err));
			child.on("close", (code, sig) => finish(code ?? (sig ? 128 : 1)));
		});
	}
}

export const DEFAULT_DOCKER_IMAGE = "ubuntu:24.04";

export class DockerBashExecutor implements BashExecutor {
	private readonly image: string;
	private readonly allowNetwork: boolean;
	private readonly homeDir?: string;
	private readonly standaloneId = randomUUID();
	private readonly deniedReadPaths: readonly string[];

	public constructor(config: SandboxConfig) {
		this.homeDir = config.homeDir;
		this.image = config.dockerImage ?? DEFAULT_DOCKER_IMAGE;
		this.deniedReadPaths = [...defaultDeniedReadPaths(config.homeDir), ...(config.deniedReadPaths ?? [])];
		this.allowNetwork = config.allowNetwork ?? true;
	}

	public allowLocalImage(path: string, cwd: string, sessionDir: string): boolean {
		return (inside(cwd, path) || inside(sessionDir, path)) && !this.deniedReadPaths.some(root => inside(root, path));
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		const cwd = resolve(req.cwd);
		const sessionPath = req.env["FREEHANDTS_SESSION"];
		const session = sessionPath ? resolve(sessionPath) : null;
		const registered = trustedLinkedWorktree(cwd, this.homeDir);
		const tree = registered?.root === safeRealpath(cwd) ? registered : null;
		const mounts = dockerBindMounts(cwd, session);
		const baseArgs = mounts.args.length;
		const target = tree && (process.platform === "win32" ? "/freehandts-git" : tree.common);
		if (tree && target) {
			mounts.args.push("--mount", dockerBind(tree.common, target) + ",readonly");
			for (const dir of writableGitMetadata(tree)) {
				mounts.args.push("--mount", dockerBind(dir, target + "/" + relative(tree.common, dir).split(sep).join("/")));
			}
		}
		// A workspace may contain FREEHANDTS_HOME (or the home folder itself). Mask private files in every visible bind.
		const binds: Array<readonly [string, string]> = [[cwd, mounts.workdir]];
		if (session && mounts.sessionDir && mounts.sessionDir !== mounts.workdir) binds.push([session, mounts.sessionDir]);
		const masks = new Set<string>();
		for (const [root, destination] of binds) {
			for (const item of this.deniedReadPaths) {
				if (inside(item, safeRealpath(root))) throw new Error("The selected workspace is inside a private path.");
				const path = safeRealpath(item);
				if (!existsSync(path) || !inside(root, path)) continue;
				const dest = destination + "/" + relative(safeRealpath(root), path).split(sep).join("/");
				if (masks.has(dest)) continue;
				masks.add(dest);
				if (statSync(path).isDirectory()) mounts.args.push("--tmpfs", dest + ":ro");
				else mounts.args.push("--mount", dockerBind("/dev/null", dest) + ",readonly");
			}
		}
		const owner = dockerSessionKey(session ?? this.standaloneId);
		const spec = dockerSessionKey(JSON.stringify([cwd, this.image, this.allowNetwork, ...(mounts.args.length !== baseArgs ? [mounts.args] : [])])).slice(0, 16);
		const name = `freehandts-${owner.slice(0, 24)}-${spec}`;
		const marker = `/tmp/freehandts-job-${randomUUID()}`;
		mkdirSync(cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });
		if (session) {
			const markerDir = join(session, ".state");
			mkdirSync(markerDir, { recursive: true });
			writeFileSync(join(markerDir, "docker-used"), "");
		}
		const startedAt = performance.now();
		const abort = new AbortController();
		const signal = AbortSignal.any([req.signal, abort.signal]);
		const timer = setTimeout(() => abort.abort(), req.timeoutSec * 1000);
		let exitCode = 128;
		try {
			let env: Record<string, string> | undefined;
			try {
				await this.startContainer({ name, owner, mounts, signal });
				env = await dockerShellEnvironment(name, req, mounts.sessionDir, signal);
				if (tree && target && process.platform === "win32") {
					env["GIT_DIR"] = target + "/" + relative(tree.common, tree.admin).split(sep).join("/");
					env["GIT_COMMON_DIR"] = target;
					env["GIT_WORK_TREE"] = mounts.workdir;
				}
			} catch (error) {
				if (!signal.aborted) throw error;
			}
			if (env && !signal.aborted) exitCode = await runDockerBash(name, marker, cwd, req, env, signal);
		} finally {
			clearTimeout(timer);
		}
		return {
			exitCode,
			killedByTimeout: abort.signal.aborted,
			durationSec: (performance.now() - startedAt) / 1000,
		};
	}

	private async startContainer(options: {
		name: string; owner: string; mounts: ReturnType<typeof dockerBindMounts>; signal: AbortSignal;
	}): Promise<void> {
		const { name, owner, mounts, signal } = options;
		try {
			const { stdout } = await exec("docker", ["container", "inspect", "--format", "{{.State.Running}}", name], { signal });
			if (stdout.trim() !== "true") await exec("docker", ["start", name], { signal });
			return;
		} catch (error) {
			if (!dockerContainerMissing(error)) throw error;
		}
		await exec("docker", [
			"run", "--detach", "--init", "--name", name, "--label", `org.freehandts.session=${owner}`,
			...(this.allowNetwork ? [] : ["--network", "none"]),
			...mounts.args, "--workdir", mounts.workdir,
			this.image, "sleep", "infinity",
		], { signal });
	}

	public async close(): Promise<void> {
		await removeDockerContainers(dockerSessionKey(this.standaloneId));
	}
}

export function dockerBindMounts(cwd: string, session: string | null, platform = process.platform) {
	const windows = platform === "win32";
	const workdir = windows ? "/work" : cwd;
	const sessionMount = session === null ? null : { source: session, target: windows ? "/freehandts-session" : session };
	const args = ["--mount", dockerBind(cwd, workdir)];
	if (sessionMount && sessionMount.target !== workdir) {
		args.push("--mount", dockerBind(sessionMount.source, sessionMount.target));
	}
	return { workdir, sessionDir: sessionMount?.target ?? null, args };
}

function dockerBind(source: string, target: string): string {
	return ["type=bind", `source=${source}`, `target=${target}`]
		.map((field) => `"${field.replaceAll('"', '""')}"`)
		.join(",");
}

function dockerSessionKey(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function dockerContainerMissing(error: unknown): boolean {
	return error instanceof Error && /no such container/i.test(error.message);
}

// Container-intrinsic or host-bound variables that must not be copied from host env into Docker.
const CONTAINER_INTRINSIC_ENV = new Set([
	"PATH",
	"HOME",
	"SHELL",
	"USER",
	"USERNAME",
	"LOGNAME",
	"HOSTNAME",
	"PWD",
	"OLDPWD",
	"SHLVL",
	"_",
	"TMPDIR",
	"TEMP",
	"TMP",
	"USERPROFILE",
	"SYSTEMROOT",
	"COMSPEC",
	"FREEHANDTS_HOME",
	"FREEHANDTS_SESSION",
	"SSH_AUTH_SOCK",
	"DOCKER_HOST",
	"DOCKER_CONTEXT",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_RUNTIME_DIR",
]);

export function resolveDockerShellEnvironment(
	containerEnv: Readonly<Record<string, string>>,
	req: Pick<BashExecutionRequest, "env" | "shellEnvironmentPolicy">,
	sessionDir: string | null,
): Record<string, string> {
	let env: Record<string, string>;
	if (req.shellEnvironmentPolicy === undefined) {
		const passthrough: Record<string, string> = {};
		for (const [key, value] of Object.entries(req.env)) {
			if (!CONTAINER_INTRINSIC_ENV.has(key) && !(key in containerEnv)) {
				passthrough[key] = value;
			}
		}
		// Match upstream runtime/shellenv.py:16-21: unset policy passes non-intrinsic variables through.
		env = { ...passthrough, ...containerEnv };
	} else {
		env = filterEnv(containerEnv, req.shellEnvironmentPolicy);
	}
	if (sessionDir === null) delete env["FREEHANDTS_SESSION"];
	else env["FREEHANDTS_SESSION"] = sessionDir;
	return env;
}

export interface DockerImageEnvironment {
	readonly os: string;
	readonly arch: string;
	readonly shell: string;
}

function normalizeContainerArch(arch: string): string {
	switch (arch.trim().toLowerCase()) {
		case "arm64":
			return "aarch64";
		case "amd64":
		case "x64":
			return "x86_64";
		case "386":
		case "ia32":
			return "i686";
		default:
			return arch.trim() || "x86_64";
	}
}

function normalizeContainerOs(os: string): string {
	const lower = os.trim().toLowerCase();
	if (!lower || lower === "linux") return "Linux";
	if (lower === "windows") return "Windows";
	return lower.slice(0, 1).toUpperCase() + lower.slice(1);
}

export function parseDockerImageMetadata(
	raw: string,
	image: string,
	fallbackArch: string = machine(),
): DockerImageEnvironment {
	const [rawOs = "", rawArch = "", rawEnvJson = ""] = raw.trim().split("\t");
	let shell = "bash";
	if (rawEnvJson) {
		try {
			const parsed: unknown = JSON.parse(rawEnvJson);
			if (Array.isArray(parsed)) {
				const shellEntry = parsed.find(
					(entry): entry is string => typeof entry === "string" && entry.startsWith("SHELL="),
				);
				if (shellEntry) {
					const name = posix.basename(shellEntry.slice("SHELL=".length).trim());
					if (name) shell = name;
				}
			}
		} catch {
			// Keep default bash when image Config.Env is null or unparseable.
		}
	}
	return {
		os: `${normalizeContainerOs(rawOs)} ${image}`,
		arch: normalizeContainerArch(rawArch || fallbackArch),
		shell,
	};
}

export function dockerImageEnvironment(image: string = DEFAULT_DOCKER_IMAGE): DockerImageEnvironment {
	try {
		const raw = execFileSync(
			"docker",
			["image", "inspect", "--format", "{{.Os}}\t{{.Architecture}}\t{{json .Config.Env}}", image],
			{ encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
		);
		return parseDockerImageMetadata(raw, image);
	} catch {
		return parseDockerImageMetadata("", image);
	}
}

async function dockerShellEnvironment(
	name: string,
	req: BashExecutionRequest,
	sessionDir: string | null,
	signal: AbortSignal,
): Promise<Record<string, string>> {
	const { stdout } = await exec("docker", ["exec", name, "/usr/bin/env", "-0"], { signal });
	const containerEnv: Record<string, string> = {};
	for (const entry of stdout.split("\0")) {
		const separator = entry.indexOf("=");
		if (separator > 0) containerEnv[entry.slice(0, separator)] = entry.slice(separator + 1);
	}
	return resolveDockerShellEnvironment(containerEnv, req, sessionDir);
}

// The stop marker covers cancellation racing with docker exec startup. Each command has its own process group.
const DOCKER_BASH = [
	"setsid --wait bash -c '",
	'  printf "%s\n" "$$" > "$1.pid"',
	'  test ! -e "$1.stop" || exit 128',
	'  shift',
	'  exec "$@"',
	"' freehandts-bash \"$@\"",
	"status=$?",
	'rm -f "$1.pid"',
	'exit "$status"',
].join("\n");

const STOP_DOCKER_BASH = [
	': > "$1.stop"',
	'if read -r pid 2>/dev/null < "$1.pid" && [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then',
	'  kill -KILL -- "-$pid" 2>/dev/null || true',
	'fi',
].join("\n");

export function dockerBashExecArgs(
	name: string,
	marker: string,
	env: Readonly<Record<string, string>>,
	command: string,
): string[] {
	const variables = Object.entries(env).map(([key, value]) => `${key}=${value}`);
	return [
		"exec", name, "bash", "-c", DOCKER_BASH, "freehandts", marker,
		// Match upstream runtime/agent.py:303,1513 ("bash -lc").
		"/usr/bin/env", "-i", "--", ...variables, "/bin/bash", "-lc", command,
	];
}

async function runDockerBash(
	name: string,
	marker: string,
	cwd: string,
	req: BashExecutionRequest,
	env: Readonly<Record<string, string>>,
	signal: AbortSignal,
): Promise<number> {
	const fd = openSync(req.outputFilePath, "w", 0o600);
	try {
		writeSync(fd, Buffer.from(`$ ${req.command}\n`, "utf8"));
		const child = spawn("docker", dockerBashExecArgs(name, marker, env, req.command), {
			cwd,
			stdio: ["ignore", fd, fd],
			detached: process.platform !== "win32",
		});
		let stop: Promise<void> | undefined;
		let closed = false;
		const onAbort = () => {
			stop = exec("docker", ["exec", name, "bash", "-c", STOP_DOCKER_BASH, "freehandts", marker], {
				timeout: 10_000,
			}).then(() => undefined).finally(() => {
				if (!closed) killProcessTree(child.pid);
			});
			void stop.catch(() => undefined);
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		try {
			const code = await new Promise<number>((resolvePromise, rejectPromise) => {
				child.once("error", rejectPromise);
				child.once("close", (exitCode, sig) => {
					closed = true;
					resolvePromise(exitCode ?? (sig ? 128 : 1));
				});
			});
			await stop;
			return code;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	} finally {
		closeSync(fd);
	}
}

async function removeDockerContainers(owner: string): Promise<void> {
	const { stdout } = await exec("docker", [
		"container", "ls", "--all", "--quiet", "--filter", `label=org.freehandts.session=${owner}`,
	], { timeout: 10_000 });
	const ids = stdout.trim().split(/\s+/).filter(Boolean);
	if (ids.length > 0) await exec("docker", ["rm", "--force", ...ids], { timeout: 10_000 });
}

export async function removeDockerSession(sessionDir: string): Promise<void> {
	if (!existsSync(join(sessionDir, ".state", "docker-used"))) return;
	await removeDockerContainers(dockerSessionKey(resolve(sessionDir)));
}

function selectBashExecutor(config: SandboxConfig): BashExecutor {
	switch (config.mode) {
		case "host":
			return new HostBashExecutor();
		case "docker":
			return new DockerBashExecutor(config);
		case "native": {
			const backend = nativeSandbox();
			if (backend === "seatbelt") return new SeatbeltBashExecutor(config);
			if (backend === "bubblewrap") return new BubblewrapBashExecutor(config);
			throw new SandboxUnavailableError();
		}
		default: {
			const _exhaustive: never = config.mode;
			return _exhaustive;
		}
	}
}

export function createBashExecutor(config: SandboxConfig = { mode: "native" }): BashExecutor {
	const executor = selectBashExecutor(config);
	if (config.mode === "host" || !config.boundWorkdir) return executor;
	const workdir = safeRealpath(config.boundWorkdir);
	return {
		execute(req) {
			if (safeRealpath(req.cwd) !== workdir) throw new Error("The session working directory differs from its saved sandbox.");
			return executor.execute(req);
		},
		allowLocalImage: (path, _cwd, sessionDir) => executor.allowLocalImage?.(path, workdir, sessionDir) ?? true,
	};
}
