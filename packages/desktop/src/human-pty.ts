import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import type { IPty } from "@lydell/node-pty";
import type { SessionId } from "@freehand/core";
import type { TerminalAttachment, TerminalEvent, TerminalSize } from "./workbench-protocol.js";

const scrollbackLimit = 512_000;

type TerminalProcess = {
	readonly id: string;
	readonly workdir: string;
	readonly pty: IPty;
	output: string;
	sequence: number;
	exitCode: number | null;
};

export class HumanTerminals {
	private readonly processes = new Map<SessionId, TerminalProcess>();
	private disposed = false;

	public constructor(private readonly send: (event: TerminalEvent) => void) {}

	public async attach(options: {
		readonly sessionId: SessionId;
		readonly resolveWorkdir: () => string;
		readonly size: TerminalSize;
		readonly start: boolean;
	}): Promise<TerminalAttachment | null> {
		const { sessionId, resolveWorkdir, size, start } = options;
		const currentWorkdir = resolveWorkdir();
		let terminal = this.current(sessionId, currentWorkdir);
		if ((!terminal || terminal.exitCode !== null) && start) {
			const { spawn } = await import("@lydell/node-pty");
			if (this.disposed) throw new Error("The workbench is closing.");
			const workdir = resolveWorkdir();
			terminal = this.current(sessionId, workdir);
			if (!terminal || terminal.exitCode !== null) {
				const windows = process.platform === "win32";
				const shell = windows ? process.env["ComSpec"] : process.env["SHELL"];
				const fallback = windows ? join(process.env["SystemRoot"] || "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
				const pty = spawn(shell && isAbsolute(shell) ? shell : fallback, windows ? [] : ["-i"], {
					name: "xterm-256color", ...size, cwd: workdir, env: { ...process.env, TERM: "xterm-256color" },
				});
				terminal = { id: randomUUID(), workdir, pty, output: "", sequence: 0, exitCode: null };
				const started = terminal;
				this.processes.set(sessionId, started);
				pty.onData((data) => {
					if (this.processes.get(sessionId) !== started) return;
					started.output = (started.output + data).slice(-scrollbackLimit);
					this.send({ kind: "data", sessionId, id: started.id, sequence: ++started.sequence, data });
				});
				pty.onExit(({ exitCode }) => {
					if (this.processes.get(sessionId) !== started) return;
					started.exitCode = exitCode;
					this.send({ kind: "exit", sessionId, id: started.id, sequence: ++started.sequence, exitCode });
				});
			}
		}
		if (!terminal) return null;
		const { id, workdir, output, sequence, exitCode } = terminal;
		return { id, workdir, output, sequence, exitCode };
	}

	public input(sessionId: SessionId, workdir: string, id: string, data: string): void {
		this.running(sessionId, workdir, id).write(data);
	}

	public resize(sessionId: SessionId, workdir: string, id: string, size: TerminalSize): void {
		this.running(sessionId, workdir, id).resize(size.cols, size.rows);
	}

	public dispose(): void {
		this.disposed = true;
		const processes = [...this.processes.values()];
		this.processes.clear();
		for (const terminal of processes) this.kill(terminal);
	}

	private current(sessionId: SessionId, workdir: string): TerminalProcess | undefined {
		const terminal = this.processes.get(sessionId);
		if (terminal && terminal.workdir !== workdir) {
			this.processes.delete(sessionId);
			this.kill(terminal);
			return undefined;
		}
		return terminal;
	}

	private running(sessionId: SessionId, workdir: string, id: string): IPty {
		const terminal = this.current(sessionId, workdir);
		if (!terminal || terminal.id !== id || terminal.exitCode !== null) throw new Error("The terminal has closed.");
		return terminal.pty;
	}

	private kill(terminal: TerminalProcess): void {
		if (terminal.exitCode !== null) return;
		try {
			terminal.pty.kill();
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
		}
	}
}
