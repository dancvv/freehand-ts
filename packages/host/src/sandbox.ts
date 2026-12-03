import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	HostBashExecutor,
	freehandHome,
	killProcessTree,
	type BashExecutionRequest,
	type BashExecutionResult,
	type BashExecutor,
} from "@freehand/core";

export type SandboxMode = "host" | "native" | "docker";

export interface SandboxConfig {
	readonly mode: SandboxMode;
	readonly writableRoots?: readonly string[];
	readonly deniedReadPaths?: readonly string[];
	readonly allowNetwork?: boolean;
	readonly dockerImage?: string;
	readonly homeDir?: string;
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

function escapeSbplString(s: string): string {
	return s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function defaultDeniedReadPaths(homeDir: string = freehandHome()): string[] {
	const userHome = homedir();
	return [
		join(homeDir, "auth.json"),
		join(homeDir, "auth.lock"),
		join(homeDir, "config.json"),
		join(homeDir, "web.json"),
		join(userHome, ".ssh"),
		join(userHome, ".aws"),
		join(userHome, ".gnupg"),
	];
}

export function buildSeatbeltProfile(options: {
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

	for (const d of denied) {
		if (!d) continue;
		const esc = escapeSbplString(d);
		lines.push(`(deny file-read-data (subpath "${esc}") (literal "${esc}"))`);
		lines.push(`(deny file-write* (subpath "${esc}") (literal "${esc}"))`);
	}

	return lines.join("\n");
}

export class SeatbeltBashExecutor implements BashExecutor {
	private readonly writableRoots: readonly string[];
	private readonly deniedReadPaths: readonly string[];
	private readonly allowNetwork: boolean;

	public constructor(config: SandboxConfig) {
		this.writableRoots = config.writableRoots ?? [];
		this.deniedReadPaths = [
			...defaultDeniedReadPaths(config.homeDir),
			...(config.deniedReadPaths ?? []),
		];
		this.allowNetwork = config.allowNetwork ?? true;
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		mkdirSync(req.cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });

		const sessionEnv = req.env["FREEHAND_SESSION"];
		const sandboxTmp = join(sessionEnv ?? req.cwd, ".tmp");
		mkdirSync(sandboxTmp, { recursive: true });
		const writableRoots = [
			req.cwd,
			sandboxTmp,
			...(sessionEnv ? [sessionEnv] : []),
			...this.writableRoots,
		];
		const profile = buildSeatbeltProfile({
			writableRoots,
			deniedReadPaths: this.deniedReadPaths,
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
	private readonly deniedReadPaths: readonly string[];
	private readonly allowNetwork: boolean;

	public constructor(config: SandboxConfig) {
		this.writableRoots = config.writableRoots ?? [];
		this.deniedReadPaths = [
			...defaultDeniedReadPaths(config.homeDir),
			...(config.deniedReadPaths ?? []),
		];
		this.allowNetwork = config.allowNetwork ?? true;
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		mkdirSync(req.cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });
		const sessionEnv = req.env["FREEHAND_SESSION"];
		const sandboxTmp = join(sessionEnv ?? req.cwd, ".tmp");
		mkdirSync(sandboxTmp, { recursive: true });
		const writable = new Set<string>([
			safeRealpath(req.cwd),
			safeRealpath(sandboxTmp),
			...(sessionEnv ? [safeRealpath(sessionEnv)] : []),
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
		for (const denied of this.deniedReadPaths) {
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
			const child = spawn("bwrap", args, {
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

export class DockerBashExecutor implements BashExecutor {
	private readonly image: string;
	private readonly allowNetwork: boolean;

	public constructor(config: SandboxConfig) {
		this.image = config.dockerImage ?? "ubuntu:24.04";
		this.allowNetwork = config.allowNetwork ?? true;
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		mkdirSync(req.cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });
		const sessionDir = req.env["FREEHAND_SESSION"];
		const args: string[] = [
			"run",
			"--rm",
			...(this.allowNetwork ? [] : ["--network", "none"]),
			"-v",
			`${resolve(req.cwd)}:/work`,
			...(sessionDir ? ["-v", `${resolve(sessionDir)}:${resolve(sessionDir)}`] : []),
			"-w",
			"/work",
			...(sessionDir ? ["-e", `FREEHAND_SESSION=${resolve(sessionDir)}`] : []),
			this.image,
			"bash",
			"-lc",
			req.command,
		];

		const fd = openSync(req.outputFilePath, "w", 0o600);
		writeSync(fd, Buffer.from(`$ ${req.command}\n`, "utf8"));
		const startedAt = performance.now();

		return await new Promise<BashExecutionResult>((resolvePromise, rejectPromise) => {
			let killedByTimeout = false;
			let settled = false;
			const child = spawn("docker", args, {
				cwd: req.cwd,
				stdio: ["ignore", fd, fd],
				detached: process.platform !== "win32",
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

export function createBashExecutor(config: SandboxConfig = { mode: "native" }): BashExecutor {
	switch (config.mode) {
		case "host":
			return new HostBashExecutor();
		case "docker":
			return new DockerBashExecutor(config);
		case "native": {
			if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
				return new SeatbeltBashExecutor(config);
			}
			if (process.platform === "linux" && (existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap"))) {
				return new BubblewrapBashExecutor(config);
			}
			return new HostBashExecutor();
		}
		default: {
			const _exhaustive: never = config.mode;
			return _exhaustive;
		}
	}
}
