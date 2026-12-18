import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { IPty } from "@lydell/node-pty";
import type { SessionId } from "@freehandts/core";
import { isSegmentContained } from "./workspace-project-group.js";
import type { TerminalAttachment, TerminalCapability, TerminalEvent, TerminalSize, TerminalSummary } from "./workbench-protocol.js";

const scrollbackLimit = 512_000;
const maxTerminals = 12;
export const PTY_UNAVAILABLE_PREFIX = "Interactive terminal is unavailable in this installation";

type PtyModule = typeof import("@lydell/node-pty");
export type PtyImporter = () => Promise<PtyModule>;

class PtyUnavailableError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "PtyUnavailableError";
	}
}

export function formatPtyUnavailableReason(
	error: unknown,
	platform: string = process.platform,
	arch: string = process.arch,
): string {
	if (error instanceof PtyUnavailableError) return error.message;
	const target = `${platform}-${arch}`;
	const message = error instanceof Error ? error.message : String(error ?? "");
	const code =
		error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined;
	if (/does not support your platform/i.test(message)) {
		return `${PTY_UNAVAILABLE_PREFIX} (native PTY binaries are not available for ${target}). Use !<command> in chat instead.`;
	}
	if (code === "ERR_DLOPEN_FAILED" || /\bdlopen\b|shared library|NODE_MODULE_VERSION|Failed to load native module/i.test(message)) {
		return `${PTY_UNAVAILABLE_PREFIX} (native PTY support could not be loaded for ${target}). Use !<command> in chat or reinstall on a supported platform.`;
	}
	return `${PTY_UNAVAILABLE_PREFIX} (native PTY support is not installed for ${target}). Use !<command> in chat or reinstall without --omit=optional on a supported platform.`;
}

type TerminalProcess = {
	readonly id: string;
	readonly sessionId: SessionId;
	readonly title: string;
	readonly workdir: string;
	readonly pty: IPty;
	output: string;
	sequence: number;
	exitCode: number | null;
	exited: boolean;
	killTimer: ReturnType<typeof setTimeout> | null;
};

export class HumanTerminals {
	private readonly sessions = new Map<SessionId, Map<string, TerminalProcess>>();
	private readonly counters = new Map<SessionId, number>();
	private ptyModule: Promise<PtyModule> | null = null;
	private disposed = false;

	public constructor(
		private readonly send: (event: TerminalEvent) => void,
		private readonly importPty: PtyImporter = () => import("@lydell/node-pty"),
	) {}

	public async availability(): Promise<TerminalCapability> {
		try {
			await this.loadPty();
			return { available: true };
		} catch (error) {
			return {
				available: false,
				reason: formatPtyUnavailableReason(error),
			};
		}
	}

	public list(sessionId: SessionId, workdir: string): TerminalSummary[] {
		const map = this.sessionMap(sessionId, workdir);
		if (!map) return [];
		return [...map.values()].map(toSummary);
	}

	public async attach(options: {
		readonly sessionId: SessionId;
		readonly resolveWorkdir: () => string;
		readonly size: TerminalSize;
		readonly start: boolean;
		readonly id?: string;
		readonly create?: boolean;
		readonly title?: string;
	}): Promise<TerminalAttachment | null> {
		const { sessionId, resolveWorkdir, size, start, id, create = false, title } = options;
		if (create && !start) throw new Error("Invalid terminal request.");
		if (create && id !== undefined) throw new Error("Invalid terminal request.");
		const currentWorkdir = resolveWorkdir();
		const existingMap = this.sessionMap(sessionId, currentWorkdir);

		if (!create) {
			if (id !== undefined) {
				const found = existingMap?.get(id);
				if (!found) {
					if (!start) return null;
					throw new Error("The terminal was not found in this session.");
				}
				if (!start || found.exitCode === null) return toAttachment(found);
			} else if (!start) {
				const first = existingMap?.values().next().value;
				return first ? toAttachment(first) : null;
			} else {
				const running = existingMap ? [...existingMap.values()].find((item) => item.exitCode === null) : undefined;
				if (running) return toAttachment(running);
			}
		}

		const { spawn } = await this.loadPty();
		if (this.disposed) throw new Error("The workbench is closing.");
		const workdir = resolveWorkdir();
		const mapAfter = this.sessionMap(sessionId, workdir);

		let replaceTarget: TerminalProcess | undefined;
		if (!create) {
			if (id !== undefined) {
				const found = mapAfter?.get(id);
				if (!found) throw new Error("The terminal was not found in this session.");
				if (found.exitCode === null) return toAttachment(found);
				replaceTarget = found;
			} else {
				const running = mapAfter ? [...mapAfter.values()].find((item) => item.exitCode === null) : undefined;
				if (running) return toAttachment(running);
			}
		}

		const netIncrease = replaceTarget ? 0 : 1;
		if (this.count() + netIncrease > maxTerminals) {
			throw new Error(`Close a terminal before opening another (maximum ${maxTerminals}).`);
		}

		const windows = process.platform === "win32";
		const shell = windows ? process.env["ComSpec"] : process.env["SHELL"];
		const fallback = windows ? join(process.env["SystemRoot"] || "C:\\Windows", "System32", "cmd.exe") : "/bin/sh";
		const pty = spawn(shell && isAbsolute(shell) ? shell : fallback, windows ? [] : ["-i"], {
			name: "xterm-256color",
			...size,
			cwd: workdir,
			env: { ...process.env, TERM: "xterm-256color" },
		});

		const nextTitle = title ?? replaceTarget?.title ?? this.nextTitle(sessionId);
		const started: TerminalProcess = {
			id: randomUUID(),
			sessionId,
			title: nextTitle,
			workdir,
			pty,
			output: "",
			sequence: 0,
			exitCode: null,
			exited: false,
			killTimer: null,
		};

		if (replaceTarget && mapAfter) {
			const rebuilt = new Map<string, TerminalProcess>();
			for (const [entryId, entry] of mapAfter.entries()) {
				if (entryId === replaceTarget.id) rebuilt.set(started.id, started);
				else rebuilt.set(entryId, entry);
			}
			this.sessions.set(sessionId, rebuilt);
			this.send({ kind: "closed", sessionId, id: replaceTarget.id });
		} else {
			let map = mapAfter;
			if (!map) {
				map = new Map<string, TerminalProcess>();
				this.sessions.set(sessionId, map);
			}
			map.set(started.id, started);
		}

		this.send({ kind: "started", sessionId, terminal: toSummary(started) });

		pty.onData((data) => {
			if (this.sessions.get(sessionId)?.get(started.id) !== started) return;
			started.output = (started.output + data).slice(-scrollbackLimit);
			this.send({ kind: "data", sessionId, id: started.id, sequence: ++started.sequence, data });
		});
		pty.onExit(({ exitCode, signal }) => {
			const code = signal && exitCode === 0 ? 128 + signal : exitCode;
			started.exited = true;
			started.exitCode = code;
			if (started.killTimer !== null) {
				clearTimeout(started.killTimer);
				started.killTimer = null;
			}
			if (this.sessions.get(sessionId)?.get(started.id) !== started) return;
			this.send({ kind: "exit", sessionId, id: started.id, sequence: ++started.sequence, exitCode: code });
		});

		return toAttachment(started);
	}

	public close(sessionId: SessionId, workdir: string, id: string): void {
		const map = this.sessionMap(sessionId, workdir);
		const terminal = map?.get(id);
		if (!map || !terminal) throw new Error("The terminal was not found in this session.");
		map.delete(id);
		if (map.size === 0) {
			this.sessions.delete(sessionId);
			this.counters.delete(sessionId);
		}
		this.kill(terminal);
		this.send({ kind: "closed", sessionId, id });
	}

	public input(sessionId: SessionId, workdir: string, id: string, data: string): void {
		this.running(sessionId, workdir, id).write(data);
	}

	public resize(sessionId: SessionId, workdir: string, id: string, size: TerminalSize): void {
		this.running(sessionId, workdir, id).resize(size.cols, size.rows);
	}

	public hasRunningInDir(dir: string): boolean {
		const target = resolve(dir);
		for (const map of this.sessions.values()) {
			for (const terminal of map.values()) {
				if (terminal.exitCode !== null) continue;
				const workdir = resolve(terminal.workdir);
				if (isSegmentContained(workdir, target) || isSegmentContained(target, workdir)) return true;
			}
		}
		return false;
	}

	public dispose(): void {
		this.disposed = true;
		const processes: TerminalProcess[] = [];
		for (const map of this.sessions.values()) {
			for (const terminal of map.values()) processes.push(terminal);
		}
		this.sessions.clear();
		this.counters.clear();
		for (const terminal of processes) this.kill(terminal);
	}

	private loadPty(): Promise<PtyModule> {
		if (!this.ptyModule) {
			const pending = Promise.resolve()
				.then(() => this.importPty())
				.then((mod) => {
					if (typeof mod?.spawn === "function") return mod;
					const fallback =
						mod && typeof mod === "object" && "default" in mod
							? (mod as { readonly default?: Partial<PtyModule> }).default
							: undefined;
					if (fallback && typeof fallback.spawn === "function") return fallback as PtyModule;
					throw new PtyUnavailableError(
						`${PTY_UNAVAILABLE_PREFIX} (native PTY support could not be loaded for ${process.platform}-${process.arch}). Use !<command> in chat or reinstall without --omit=optional on a supported platform.`,
					);
				})
				.catch((error: unknown) => {
					if (this.ptyModule === pending) this.ptyModule = null;
					throw new PtyUnavailableError(formatPtyUnavailableReason(error));
				});
			this.ptyModule = pending;
		}
		return this.ptyModule;
	}

	private count(): number {
		let total = 0;
		for (const map of this.sessions.values()) total += map.size;
		return total;
	}

	private nextTitle(sessionId: SessionId): string {
		const next = (this.counters.get(sessionId) ?? 0) + 1;
		this.counters.set(sessionId, next);
		return `Terminal ${next}`;
	}

	private sessionMap(sessionId: SessionId, workdir: string): Map<string, TerminalProcess> | undefined {
		const map = this.sessions.get(sessionId);
		if (!map) return undefined;
		for (const [id, terminal] of [...map.entries()]) {
			if (terminal.workdir !== workdir) {
				map.delete(id);
				this.kill(terminal);
				this.send({ kind: "closed", sessionId, id });
			}
		}
		if (map.size === 0) {
			this.sessions.delete(sessionId);
			this.counters.delete(sessionId);
			return undefined;
		}
		return map;
	}

	private running(sessionId: SessionId, workdir: string, id: string): IPty {
		const terminal = this.sessionMap(sessionId, workdir)?.get(id);
		if (!terminal) throw new Error("The terminal was not found in this session.");
		if (terminal.exitCode !== null) throw new Error("The terminal has closed.");
		return terminal.pty;
	}

	private kill(terminal: TerminalProcess): void {
		if (terminal.exited || terminal.exitCode !== null) return;
		try {
			terminal.pty.kill();
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
			terminal.exited = true;
			return;
		}
		if (terminal.exited || terminal.exitCode !== null) return;
		if (process.platform !== "win32" && terminal.killTimer === null) {
			const timer = setTimeout(() => {
				terminal.killTimer = null;
				if (!terminal.exited && terminal.exitCode === null) {
					try {
						terminal.pty.kill("SIGKILL");
					} catch {
						// Already exited.
					}
				}
			}, 150);
			timer.unref?.();
			terminal.killTimer = timer;
		}
	}
}

function toSummary(terminal: TerminalProcess): TerminalSummary {
	return {
		id: terminal.id,
		title: terminal.title,
		workdir: terminal.workdir,
		exitCode: terminal.exitCode,
	};
}

function toAttachment(terminal: TerminalProcess): TerminalAttachment {
	return {
		...toSummary(terminal),
		output: terminal.output,
		sequence: terminal.sequence,
	};
}
