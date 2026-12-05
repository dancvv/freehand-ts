import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isJsonObject, killProcessTree, type Agent, type JsonObject } from "@freehandts/core";
import { loadSettings } from "./session.js";

export type HookEventName = "on_session_start" | "pre_bash" | "post_bash" | "post_turn";

export interface HookSpec {
	readonly command: string;
	readonly timeoutSec: number;
}

const DEFAULT_HOOK_TIMEOUT_S = 15;
const MAX_HOOK_TIMEOUT_S = 120;

export function configuredHooks(event: HookEventName, settings: JsonObject): HookSpec[] {
	const rawHooks = settings["hooks"];
	if (!isJsonObject(rawHooks)) return [];
	const rawEntries = rawHooks[event];
	const list =
		typeof rawEntries === "string" || isJsonObject(rawEntries)
			? [rawEntries]
			: Array.isArray(rawEntries)
				? rawEntries
				: [];

	const out: HookSpec[] = [];
	for (const item of list) {
		if (typeof item === "string" && item.trim()) {
			out.push({ command: item.trim(), timeoutSec: DEFAULT_HOOK_TIMEOUT_S });
		} else if (isJsonObject(item) && typeof item["command"] === "string" && item["command"].trim()) {
			const rawTimeout = item["timeout_s"];
			const num = typeof rawTimeout === "number" ? rawTimeout : Number(rawTimeout);
			const timeoutSec = Number.isFinite(num)
				? Math.max(1, Math.min(num, MAX_HOOK_TIMEOUT_S))
				: DEFAULT_HOOK_TIMEOUT_S;
			out.push({ command: item["command"].trim(), timeoutSec });
		}
	}
	return out;
}

const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;

function readHookOutput(path: string): string {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(MAX_HOOK_OUTPUT_BYTES);
		return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

async function runSingleHook(
	spec: HookSpec,
	stdinBytes: Buffer,
	cwd?: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean; readonly spawnError?: string }> {
	const validCwd = cwd && existsSync(cwd) && statSync(cwd).isDirectory() ? cwd : undefined;
	const shellBin = process.platform === "win32" ? "cmd.exe" : existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
	const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", spec.command] : ["-c", spec.command];
	const directory = mkdtempSync(join(tmpdir(), "fh-hook-"));
	const stdoutPath = join(directory, "stdout");
	const stderrPath = join(directory, "stderr");
	let stdoutFd: number | undefined;
	let stderrFd: number | undefined;
	try {
		stdoutFd = openSync(stdoutPath, "w", 0o600);
		stderrFd = openSync(stderrPath, "w", 0o600);
		const child = spawn(shellBin, shellArgs, {
			cwd: validCwd,
			stdio: ["pipe", stdoutFd, stderrFd],
			detached: process.platform !== "win32",
		});

		let timedOut = false;
		const result = await new Promise<{ exitCode: number; spawnError?: string }>((resolve) => {
			const timer = setTimeout(() => {
				timedOut = true;
				killProcessTree(child.pid);
			}, spec.timeoutSec * 1000);
			const finish = (exitCode: number, spawnError?: string) => {
				clearTimeout(timer);
				child.stdin?.destroy();
				resolve({ exitCode, ...(spawnError ? { spawnError } : {}) });
			};
			child.once("error", (err) => finish(127, err.message));
			// Background jobs may retain the output files after the shell exits.
			child.once("exit", (code, sig) => finish(code ?? (sig ? 128 : 1)));
			child.stdin?.on("error", () => {});
			child.stdin?.end(stdinBytes);
		});
		closeSync(stdoutFd);
		stdoutFd = undefined;
		closeSync(stderrFd);
		stderrFd = undefined;
		return {
			...result,
			stdout: readHookOutput(stdoutPath),
			stderr: readHookOutput(stderrPath),
			timedOut,
		};
	} finally {
		if (stdoutFd !== undefined) closeSync(stdoutFd);
		if (stderrFd !== undefined) closeSync(stderrFd);
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch {
			// Background grandchildren may still hold temp output descriptors open on Windows.
		}
	}
}

export async function runHookEvent(
	event: HookEventName,
	payload: JsonObject,
	options?: { readonly cwd?: string; readonly blocking?: boolean; readonly homeDir?: string },
): Promise<string | null> {
	const settings = loadSettings(options?.homeDir);
	const specs = configuredHooks(event, settings);
	if (specs.length === 0) return null;

	const blocking = options?.blocking ?? false;
	const stdinBytes = Buffer.from(`${JSON.stringify({ event, ...payload })}\n`, "utf8");

	for (const spec of specs) {
		const res = await runSingleHook(spec, stdinBytes, options?.cwd);
		if (res.timedOut) {
			if (blocking) return `hook timed out after ${spec.timeoutSec}s`;
			continue;
		}
		if (res.spawnError) {
			if (blocking) return `hook could not run (${res.spawnError})`;
			continue;
		}
		if (blocking && res.exitCode !== 0) {
			const msg = (res.stderr || res.stdout).trim();
			return msg ? msg.slice(0, 1000) : `hook exited with status ${res.exitCode}`;
		}
	}
	return null;
}

export function attachHooks(
	agent: Agent,
	sessionDir: string,
	cwd: string,
	homeDir?: string,
	notifySessionStart = true,
): {
	readonly notifySessionStart: () => void;
	readonly firePostTurn: (status: string, summary: string) => Promise<void>;
} {
	const sid = basename(sessionDir);

	agent.preBashHook = async (command: string) =>
		await runHookEvent("pre_bash", { session: sid, cwd, command }, { cwd, blocking: true, homeDir });

	agent.postBashHook = async (command: string, exitCode: number, durationSec: number) => {
		await runHookEvent(
			"post_bash",
			{
				session: sid,
				cwd,
				command,
				exit_code: exitCode,
				duration_s: Math.round(durationSec * 1000) / 1000,
			},
			{ cwd, blocking: false, homeDir },
		);
	};

	let notified = false;
	const notify = () => {
		if (notified) return;
		notified = true;
		void runHookEvent("on_session_start", { session: sid, cwd }, { cwd, blocking: false, homeDir }).catch(() => {});
	};
	if (notifySessionStart) notify();

	return {
		notifySessionStart: notify,
		firePostTurn: async (status: string, summary: string) => {
			await runHookEvent(
				"post_turn",
				{ session: sid, cwd, status, summary: summary.slice(0, 2000) },
				{ cwd, blocking: false, homeDir },
			);
		},
	};
}
