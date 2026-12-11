import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUserShell } from "@freehandts/cli";
import { filterEnv, isJsonObject, parseAgentConfig, type SessionId } from "@freehandts/core";
import { createBashExecutor, readSessionConfig, sessionSandboxConfig, type SandboxMode } from "@freehandts/host";
import type { FreehandSession } from "@freehandts/sdk";
import { desktopSessionId, projectPath } from "./paths.js";
import { userShellChannels as channels, type UserShellEvent, type UserShellStartResult } from "./user-shell-protocol.js";

const MAX_COMMAND_CHARS = 100_000;
const DEFAULT_MAX_OUTPUT_CHARS = 40_000;

export interface UserShellSessionTarget {
	readonly sessionId: SessionId;
	readonly workdir: string;
	readonly sessionDir: string;
	readonly homeDir: string;
	readonly sandboxMode: SandboxMode;
	readonly open: () => FreehandSession;
	readonly isModelRunning: () => boolean;
	readonly externalLocked: () => boolean;
}

interface ActiveShellRun {
	readonly runId: string;
	readonly controller: AbortController;
}

function clipHeadTail(text: string, limit: number): string {
	const chars = Array.from(text);
	if (chars.length <= limit) return text;
	const headSize = Math.floor(limit / 2);
	const tailSize = limit - headSize;
	const omitted = chars.length - limit;
	return `${chars.slice(0, headSize).join("")}\n…[${omitted} chars truncated]…\n${chars.slice(-tailSize).join("")}`;
}

async function runSandboxedShell(options: {
	readonly command: string;
	readonly workdir: string;
	readonly sessionDir: string;
	readonly homeDir: string;
	readonly maxChars: number;
	readonly timeoutSec: number;
	readonly signal: AbortSignal;
	readonly env: Readonly<Record<string, string>>;
	readonly shellEnvironmentPolicy: ReturnType<typeof parseAgentConfig>["shell_environment_policy"];
}): Promise<{ readonly output: string; readonly exitCode: number }> {
	const sandboxCfg = sessionSandboxConfig(options.sessionDir, options.homeDir);
	const executor = createBashExecutor(sandboxCfg);
	const outputFilePath = join(tmpdir(), `freehandts-user-shell-${randomUUID()}.txt`);
	try {
		const result = await executor.execute({
			command: options.command,
			cwd: options.workdir,
			timeoutSec: Math.max(options.timeoutSec || 120, 120),
			env: options.env,
			shellEnvironmentPolicy: options.shellEnvironmentPolicy,
			outputFilePath,
			signal: options.signal,
		});
		let raw = "";
		try {
			raw = readFileSync(outputFilePath, "utf8");
		} catch {
			raw = "";
		}
		const header = `$ ${options.command}\n`;
		const body = raw.startsWith(header) ? raw.slice(header.length) : raw;
		return {
			output: clipHeadTail(body, options.maxChars),
			exitCode: result.exitCode,
		};
	} finally {
		rmSync(outputFilePath, { force: true });
	}
}

export class DesktopUserShell {
	private readonly active = new Map<SessionId, ActiveShellRun>();

	public constructor(
		private readonly resolveSession: (id: unknown) => UserShellSessionTarget,
		private readonly send: (event: UserShellEvent) => void,
	) {}

	public run(value: unknown): UserShellStartResult {
		if (!isJsonObject(value)) throw new Error("Invalid shell request.");
		const target = this.resolveSession(value["sessionId"]);
		if (this.active.has(target.sessionId)) {
			throw new Error("A shell command is already running in this session. Stop it before starting another.");
		}
		const rawCommand = value["command"];
		if (typeof rawCommand !== "string" || rawCommand.length > MAX_COMMAND_CHARS) {
			throw new Error("Invalid shell command.");
		}
		const command = rawCommand.trim();
		if (!command) throw new Error("Enter a shell command to run.");
		const share = value["share"] !== false;

		if (share && target.externalLocked()) {
			throw new Error("Command output was not shared. This session is running in another FreeHandTS process. Use !!cmd to run locally.");
		}

		const workdir = projectPath(target.workdir);
		const rawConfig = readSessionConfig(target.sessionDir);
		const cfg = parseAgentConfig(rawConfig);
		const maxChars = cfg.tool_output_max_chars > 0 ? cfg.tool_output_max_chars : DEFAULT_MAX_OUTPUT_CHARS;
		const filteredEnv = filterEnv(process.env, cfg.shell_environment_policy);
		const runId = randomUUID();
		const controller = new AbortController();
		this.active.set(target.sessionId, { runId, controller });
		this.send({ kind: "started", sessionId: target.sessionId, runId, command, share });

		void this.execute({
			target,
			workdir,
			command,
			share,
			maxChars,
			timeoutSec: cfg.bash_timeout_s,
			filteredEnv,
			shellEnvironmentPolicy: cfg.shell_environment_policy,
			runId,
			controller,
		});

		return { runId, command, share };
	}

	public stop(value: unknown): void {
		const rawId = isJsonObject(value) ? value["sessionId"] : value;
		const id = desktopSessionId(rawId);
		const current = this.active.get(id);
		if (!current) return;
		current.controller.abort();
	}

	public isRunning(sessionId?: SessionId): boolean {
		return sessionId !== undefined ? this.active.has(sessionId) : this.active.size > 0;
	}

	public dispose(): void {
		for (const run of this.active.values()) {
			run.controller.abort();
		}
		this.active.clear();
	}

	private async execute(params: {
		readonly target: UserShellSessionTarget;
		readonly workdir: string;
		readonly command: string;
		readonly share: boolean;
		readonly maxChars: number;
		readonly timeoutSec: number;
		readonly filteredEnv: Readonly<Record<string, string>>;
		readonly shellEnvironmentPolicy: ReturnType<typeof parseAgentConfig>["shell_environment_policy"];
		readonly runId: string;
		readonly controller: AbortController;
	}): Promise<void> {
		const { target, workdir, command, share, maxChars, timeoutSec, filteredEnv, shellEnvironmentPolicy, runId, controller } = params;
		let output = "";
		let exitCode = 1;
		let shared = false;
		let stopped = false;
		let error: string | null = null;
		try {
			const result = target.sandboxMode === "host"
				? await runUserShell(
					command,
					workdir,
					maxChars,
					controller.signal,
					(tail) => {
						if (!controller.signal.aborted) {
							this.send({ kind: "output", sessionId: target.sessionId, runId, tail });
						}
					},
					filteredEnv,
				)
				: await runSandboxedShell({
					command,
					workdir,
					sessionDir: target.sessionDir,
					homeDir: target.homeDir,
					maxChars,
					timeoutSec,
					signal: controller.signal,
					env: filteredEnv,
					shellEnvironmentPolicy,
				});
			output = result.output;
			exitCode = result.exitCode;
			stopped = controller.signal.aborted;
			const wasStopped = stopped || exitCode < 0;
			const rawOutput = output;
			if (wasStopped) {
				output += "\n[stopped]";
			}
			if (share) {
				// Upstream control.py:817-825: share stopped commands with "\n[stopped]",
				// and queue into a running turn instead of refusing.
				const session = target.open();
				await session.addSharedShellOutput(command, rawOutput, exitCode, { stopped: wasStopped });
				shared = true;
			}
		} catch (failure) {
			stopped = controller.signal.aborted;
			error = failure instanceof Error ? failure.message : String(failure);
		} finally {
			const current = this.active.get(target.sessionId);
			if (current?.runId === runId) {
				this.active.delete(target.sessionId);
			}
		}
		this.send({
			kind: "finished",
			sessionId: target.sessionId,
			runId,
			command,
			output: output.trimEnd(),
			exitCode,
			shared,
			stopped,
			error,
		});
	}
}

export function registerUserShell(options: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly resolveSession: (id: unknown) => UserShellSessionTarget;
	readonly send: (channel: string, event: UserShellEvent) => void;
}): { dispose(): void; isRunning(sessionId?: SessionId): boolean } {
	const shell = new DesktopUserShell(options.resolveSession, (event) => options.send(channels.event, event));
	options.handle(channels.run, (value) => shell.run(value));
	options.handle(channels.stop, (value) => shell.stop(value));
	return {
		dispose: () => shell.dispose(),
		isRunning: (sessionId) => shell.isRunning(sessionId),
	};
}
