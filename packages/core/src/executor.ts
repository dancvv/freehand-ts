import { spawn } from "node:child_process";
import {
	accessSync,
	closeSync,
	constants as fsConstants,
	existsSync,
	mkdirSync,
	openSync,
	statSync,
	writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { BashExecutionRequest, BashExecutionResult, BashExecutor } from "./types.js";

// Upstream runtime/agent.py:1509: shutil.which("bash") or shutil.which("sh") or "bash"
function whichPosix(command: string, pathEnv: string | undefined): string | null {
	const rawPath = pathEnv === undefined ? "/bin:/usr/bin" : pathEnv;
	if (!rawPath) return null;
	for (const dir of rawPath.split(delimiter)) {
		const candidate = dir ? join(dir, command) : command;
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// Not found or not executable; keep searching PATH.
		}
	}
	return null;
}

export function resolveShellBinary(): { readonly bin: string; readonly argsPrefix: readonly string[] } {
	if (process.platform === "win32") {
		const gitBashCandidates = [
			process.env["FREEHANDTS_BASH_PATH"],
			"C:\\Program Files\\Git\\bin\\bash.exe",
			"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
		];
		for (const candidate of gitBashCandidates) {
			if (candidate && existsSync(candidate)) {
				return { bin: candidate, argsPrefix: ["-lc"] };
			}
		}
		return { bin: "bash.exe", argsPrefix: ["-lc"] };
	}
	const pathEnv = process.env["PATH"];
	const bin = whichPosix("bash", pathEnv) ?? whichPosix("sh", pathEnv) ?? "bash";
	return { bin, argsPrefix: ["-lc"] };
}

export function killProcessTree(pid: number | undefined): void {
	if (!pid) return;
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already exited.
			}
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already exited.
		}
	}
}

export class HostBashExecutor implements BashExecutor {
	private readonly shellOverride?: { readonly bin: string; readonly argsPrefix: readonly string[] };

	public constructor(options?: { readonly shellBin?: string; readonly argsPrefix?: readonly string[] }) {
		if (options?.shellBin) {
			this.shellOverride = {
				bin: options.shellBin,
				argsPrefix: options.argsPrefix ?? ["-lc"],
			};
		}
	}

	public async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
		mkdirSync(req.cwd, { recursive: true });
		mkdirSync(dirname(req.outputFilePath), { recursive: true });

		const fd = openSync(req.outputFilePath, "w", 0o600);
		writeSync(fd, Buffer.from(`$ ${req.command}\n`, "utf8"));

		const shell = this.shellOverride ?? resolveShellBinary();
		const startedAt = performance.now();

		return await new Promise<BashExecutionResult>((resolve, reject) => {
			let killedByTimeout = false;
			let settled = false;

			const child = spawn(shell.bin, [...shell.argsPrefix, req.command], {
				cwd: req.cwd,
				env: { ...req.env },
				stdio: ["ignore", fd, fd],
				detached: process.platform !== "win32",
				windowsHide: true,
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
				if (err) {
					reject(err);
				} else {
					resolve({ exitCode, killedByTimeout, durationSec });
				}
			};

			const onAbort = () => {
				killProcessTree(child.pid);
			};

			if (req.signal.aborted) {
				killProcessTree(child.pid);
			} else {
				req.signal.addEventListener("abort", onAbort, { once: true });
			}

			const timer = setTimeout(() => {
				killedByTimeout = true;
				killProcessTree(child.pid);
			}, req.timeoutSec * 1000);

			child.on("error", (err) => {
				finish(127, err);
			});

			child.on("close", (code, sig) => {
				if ((killedByTimeout || req.signal.aborted) && process.platform !== "win32" && child.pid) {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						// Process group already exited.
					}
				}
				const normalizedCode = code ?? (sig ? -osConstants.signals[sig] : 1);
				finish(normalizedCode);
			});
		});
	}
}

export function readOutputWithMiddleCap(filePath: string, command: string): string {
	if (!existsSync(filePath)) {
		return "";
	}
	const size = statSync(filePath).size;
	const fd = openSync(filePath, "r");
	let raw: Buffer;
	try {
		if (size <= 4_000_000) {
			raw = Buffer.alloc(size);
			let offset = 0;
			while (offset < size) {
				const bytes = requireFsRead(fd, raw, offset, size - offset, offset);
				if (bytes === 0) break;
				offset += bytes;
			}
		} else {
			const head = Buffer.alloc(2_000_000);
			const tail = Buffer.alloc(2_000_000);
			requireFsRead(fd, head, 0, 2_000_000, 0);
			requireFsRead(fd, tail, 0, 2_000_000, size - 2_000_000);
			const marker = Buffer.from(
				`\n…[${size - 4_000_000} bytes omitted here; full output: ${filePath}]…\n`,
				"utf8",
			);
			raw = Buffer.concat([head, marker, tail]);
		}
	} finally {
		closeSync(fd);
	}
	const text = raw.toString("utf8");
	const prefix = `$ ${command}\n`;
	return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

import { readSync as requireFsRead } from "node:fs";
