import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ReadStream, WriteStream } from "node:tty";
import { SessionBusyError, type ReasoningEffort } from "@freehand/core";
import { projectCompletions, TerminalImages, type PromptMessage } from "./terminal-input.js";
import {
	allSessions,
	configuredMcpServers,
	discoverSkills,
	findSession,
	folderTrust,
	loadSettings,
	saveSetting,
	setFolderTrust,
	sessionsForCwd,
	SnapshotError,
} from "@freehand/host";
import type { FreehandSession, SessionEvent } from "@freehand/sdk";
import {
	barWidth,
	cellsToAnsi,
	ContextSlam,
	PALETTES,
	renderFooterCells,
	renderSlamStage,
	type BarKind,
	type MeterPalette,
} from "./meter.js";
import { openTranscriptEditor, TerminalPrompt, terminalText } from "./terminal.js";
import { runUserShell } from "./user-shell.js";

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const CLEAR_LINE = "\x1b[2K\r";

export class DifferentialRegion {
	private prevLines: string[] = [];
	private readonly out: Writable;
	private readonly isTty: boolean;

	public constructor(out: Writable, isTty: boolean) {
		this.out = out;
		this.isTty = isTty;
	}

	public update(nextLines: readonly string[]): void {
		if (!this.isTty) return;
		if (
			nextLines.length === this.prevLines.length &&
			nextLines.every((line, idx) => line === this.prevLines[idx])
		) {
			return;
		}

		let buf = SYNC_BEGIN;
		if (this.prevLines.length > 0) {
			buf += `\x1b[${this.prevLines.length}A\r`;
		}
		const total = Math.max(this.prevLines.length, nextLines.length);
		for (let i = 0; i < total; i += 1) {
			const next = nextLines[i];
			if (next !== undefined) {
				if (next !== this.prevLines[i]) {
					buf += `${CLEAR_LINE}${next}`;
				}
				if (i < nextLines.length - 1) {
					buf += "\n";
				}
			} else {
				buf += `${CLEAR_LINE}\n`;
			}
		}
		if (this.prevLines.length > nextLines.length) {
			const extra = this.prevLines.length - nextLines.length;
			buf += `\x1b[${extra}A\r`;
		}
		buf += `\n${SYNC_END}`;
		if (nextLines.length === 0 && this.prevLines.length > 0) {
			buf = `${SYNC_BEGIN}\x1b[${this.prevLines.length}A` + `${CLEAR_LINE}\n`.repeat(this.prevLines.length) + `\x1b[${this.prevLines.length}A${SYNC_END}`;
		}
		this.out.write(buf);
		this.prevLines = [...nextLines];
	}

	public clear(): void {
		if (!this.isTty || this.prevLines.length === 0) {
			this.prevLines = [];
			return;
		}
		let buf = `${SYNC_BEGIN}\x1b[${this.prevLines.length}A\r`;
		for (let i = 0; i < this.prevLines.length; i += 1) {
			buf += CLEAR_LINE;
			if (i < this.prevLines.length - 1) buf += "\n";
		}
		if (this.prevLines.length > 1) {
			buf += `\x1b[${this.prevLines.length - 1}A\r`;
		}
		buf += SYNC_END;
		this.out.write(buf);
		this.prevLines = [];
	}

	public printAbove(line: string, currentFooter?: readonly string[]): void {
		this.clear();
		this.out.write(`${line}\n`);
		if (currentFooter && currentFooter.length > 0) {
			this.update(currentFooter);
		}
	}
}

function formatCompactTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
	return String(n);
}

function buildFooterLine(session: FreehandSession, columns: number, palette: MeterPalette, barKind: BarKind): string {
	const snap = session.statusSnapshot();
	const left = `  ${terminalText(snap.model)} · in ${formatCompactTokens(snap.inputTokens)} · out ${formatCompactTokens(snap.outputTokens)}`;
	const right = snap.costKnown ? ` · $${snap.costUsd.toFixed(snap.costUsd >= 0.01 ? 2 : 4)}` : " · cost unknown";
	const bw = barWidth(columns, barKind);
	if (bw > 0 && columns >= left.length + right.length + bw + 12 && snap.contextWindow && snap.lastContextTokens > 0) {
		const share = Math.min(1, snap.lastContextTokens / snap.contextWindow);
		const barAnsi = cellsToAnsi(renderFooterCells(share, bw, palette, barKind));
		return `\x1b[2m${left} · context \x1b[0m${barAnsi}\x1b[2m${right}\x1b[0m`;
	}
	const ctxPart =
		snap.lastContextTokens > 0
			? ` · context ${formatCompactTokens(snap.lastContextTokens)}`
			: "";
	return `\x1b[2m${left}${ctxPart}${right}\x1b[0m`;
}

export interface InteractiveTuiOptions {
	readonly session: FreehandSession;
	readonly resumed?: boolean;
	readonly initialMessage?: string;
	readonly input?: Readable;
	readonly output?: Writable;
	readonly onNewSession?: (cwd: string) => FreehandSession;
	readonly onResumeSession?: (sessionDir: string) => FreehandSession;
}

export async function promptFolderTrustIfNeeded(
	cwd: string,
	homeDir: string,
	rl: ReturnType<typeof createInterface>,
	output: Writable,
): Promise<boolean | null> {
	const existing = folderTrust(cwd, homeDir);
	if (existing !== null) return existing;
	output.write(`\nDo you trust the files in ${cwd}? (loads AGENTS.md and project skills) [Y/n/q] `);
	const answer = await new Promise<string | null>((resolve) => {
		const onClose = () => resolve(null);
		rl.once("close", onClose);
		rl.question("", (ans) => {
			rl.off("close", onClose);
			resolve(ans.trim().toLowerCase());
		});
	});
	if (answer === null || answer === "q" || answer === "quit") return null;
	const trusted = answer === "" || answer === "y" || answer === "yes";
	await setFolderTrust(cwd, trusted, homeDir);
	return trusted;
}

export async function runInteractiveTui(options: InteractiveTuiOptions): Promise<number> {
	let session = options.session;
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const terminal = input instanceof ReadStream && output instanceof WriteStream && process.env["TERM"] !== "dumb"
		? new TerminalPrompt(input, output)
		: null;
	const cols = () => terminal?.columns ?? 100;

	const settings = loadSettings(session.homeDir);
	const palette: MeterPalette = settings["theme"] === "light" ? PALETTES.light : PALETTES.dark;
	const barKind: BarKind =
		settings["context_bar"] === "line" || settings["context_bar"] === "block" ? settings["context_bar"] : "wide";

	const rl = terminal?.reader ?? createInterface({ input, crlfDelay: Infinity });
	const lineQueue: string[] = [];
	let lineWaiter: ((line: string | null) => void) | null = null;
	let closed = false;
	const attachments = new TerminalImages();
	const makeMessage = (text: string) => attachments.message(text, session.workdir, session.agent.cfg.image_max_bytes, print);
	type PendingPrompt = PromptMessage & { readonly sequence: number };
	let sequence = 0;
	const steering: PendingPrompt[] = [];
	const nextTurns: PendingPrompt[] = [];
	const returned: string[] = [];
	const returnDraft = (text: string) => {
		if (terminal && !terminal.reader.line) terminal.insert(text);
		else returned.push(text);
	};
	let processLine = (line: string): void => { lineQueue.push(line); };
	let onClose = () => {};
	rl.on("line", (line) => processLine(terminal?.submittedLine(line) ?? line));
	rl.once("close", () => {
		closed = true;
		onClose();
	});
	const print = (line: string) => {
		const text = terminalText(line);
		if (terminal) terminal.print(text);
		else output.write(`${text}\n`);
	};

	const showSession = (resumed: boolean): void => {
		const snap = session.statusSnapshot();
		print(`${resumed ? "Resumed" : "FreeHand TS"} ${snap.sessionId} · ${session.workdir}`);
		if (resumed) print(session.exportMarkdown());
		print(`${snap.model} (${snap.provider}) · sandbox:${snap.sandboxMode} · /help for commands\nShell shortcuts have changed: ! shares output with the model, !! keeps it local.\nTab completes @files and /commands. Ctrl+J adds a line. Ctrl+V attaches a clipboard image.\n`);
	};
	try {
		if (!options.resumed) {
			const trusted = await promptFolderTrustIfNeeded(session.workdir, session.homeDir, rl, output);
			if (trusted === null) {
				rl.close();
				return 0;
			}
			await session.setProjectInstructions(trusted);
		}
		showSession(options.resumed ?? false);
		terminal?.start();
	} catch (error) {
		rl.close();
		throw error;
	}

	let turnState: "idle" | "running" | "stopping" = "idle";
	let activeSlam: ContextSlam | null = null;
	let slamTimer: ReturnType<typeof setInterval> | null = null;
	let activityText = "";
	let preview = "";
	let userShell: AbortController | null = null;

	const renderDynamicFooter = (): string[] => {
		const width = cols();
		const lines: string[] = [];
		if (preview) {
			const tail = terminalText(preview);
			lines.push(tail.length > width - 4 ? `… ${tail.slice(4 - width)}` : tail);
		}
		if (activityText) {
			const activity = turnState === "stopping" ? "Stopping…" : `${activityText} · Ctrl+C to stop`;
			lines.push(`  \x1b[36m⠋\x1b[0m \x1b[2m${terminalText(activity).slice(0, width - 5)}\x1b[0m`);
		}
		if (steering.length || nextTurns.length) {
			lines.push(`  Waiting for a model request: ${steering.length} · Queued for a separate turn: ${nextTurns.length}`);
		}
		if (activeSlam && !activeSlam.isDone()) {
			const bw = Math.max(12, barWidth(width, barKind) || 20);
			const stageRows = renderSlamStage({
				slam: activeSlam,
				width: Math.min(width, 100),
				palette,
				originCol: 24,
				originWidth: bw,
				kind: barKind,
			});
			for (const row of stageRows) {
				lines.push(cellsToAnsi(row));
			}
		}
		lines.push(buildFooterLine(session, width, palette, barKind));
		return lines;
	};
	const refresh = () => terminal?.update(renderDynamicFooter());

	const finishSlam = () => {
		if (slamTimer) clearInterval(slamTimer);
		slamTimer = null;
		if (!activeSlam) return;
		print(cellsToAnsi(activeSlam.resultLine(palette)));
		activeSlam = null;
	};

	const runUserTurn = async ({ text, images }: PromptMessage): Promise<boolean> => {
		turnState = "running";
		activityText = "Thinking";
		const started = Date.now();
		print(`› ${text}`);
		refresh();

		const draft: Array<{ kind: "text" | "reasoning"; text: string }> = [];
		let succeeded = false;

		const clearDraft = () => {
			draft.length = 0;
			preview = "";
			refresh();
		};

		const showDelta = (nextKind: "text" | "reasoning", delta: string) => {
			let part = draft.at(-1);
			if (part?.kind !== nextKind) {
				part = { kind: nextKind, text: "" };
				draft.push(part);
			}
			part.text += delta;
			const text = part.text.trimEnd();
			preview = text.slice(text.lastIndexOf("\n") + 1);
			refresh();
		};

		const commitDraft = (text: string) => {
			const parts = draft.slice();
			clearDraft();
			for (const part of parts) {
				if (part.kind === "reasoning" && part.text) print(`  ${part.text}`);
			}
			if (text) print(text);
		};

		try {
			for await (const ev of session.submitStream(text, images)) {
				handleStreamEvent(ev);
			}
		} catch (error) {
			clearDraft();
			if (error instanceof SessionBusyError) returnDraft(text);
			print(`Turn failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			clearDraft();
			finishSlam();
			activityText = "";
			turnState = "idle";
			refresh();
			const elapsed = ((Date.now() - started) / 1000).toFixed(1);
			print(`${buildFooterLine(session, cols(), palette, barKind)} · ${elapsed}s\n`);
		}
		return succeeded;

		function handleStreamEvent(ev: SessionEvent): void {
			switch (ev.type) {
				case "model_call":
					if (turnState === "stopping") session.cancel();
					clearDraft();
					activityText = `Calling ${session.agent.cfg.model} (turn ${ev.turn})`;
					refresh();
					break;
				case "reasoning_delta":
					activityText = "Thinking";
					showDelta("reasoning", ev.delta);
					break;
				case "text_delta":
					activityText = "Writing";
					showDelta("text", ev.delta);
					break;
				case "assistant_part":
					commitDraft(ev.text);
					break;
				case "tool_start": {
					const cmd = typeof ev.args["command"] === "string" ? ev.args["command"] : JSON.stringify(ev.args);
					const oneLine = cmd.split(/\r?\n/, 1)[0] ?? cmd;
					const timeout = ev.args["timeout_s"] ?? session.agent.cfg.bash_timeout_s;
					activityText = `Running ${ev.name}`;
					print(`  $ ${oneLine}${ev.name === "bash" && timeout ? ` (timeout ${String(timeout)}s)` : ""}`);
					refresh();
					break;
				}
				case "tool_end": {
					const lines = ev.result.split(/\r?\n/);
					if (lines.length > 8) print(`    … ${lines.length - 8} earlier lines · /history for bash output`);
					print(lines.slice(-8).map((line) => `    ${line}`).join("\n"));
					activityText = "Thinking";
					refresh();
					break;
				}
				case "context_edit": {
					finishSlam();
					const win = session.agent.cfg.context_window ?? 272_000;
					const beforeShare = ev.tokensBefore ? ev.tokensBefore / win : 0.4;
					const afterShare = ev.tokensAfterEst ? ev.tokensAfterEst / win : beforeShare * 0.5;
					const note = `${ev.before} → ${ev.after} items`;
					if (terminal && cols() >= 72 && ev.after < ev.before) {
						activeSlam = new ContextSlam({
							beforeShare,
							afterShare,
							note,
							byModel: ev.when !== "between turns",
						});
						slamTimer = setInterval(() => {
							if (activeSlam?.isDone()) finishSlam();
							refresh();
						}, 33);
					} else {
						print(`  ◆ Context edited (${note})`);
					}
					break;
				}
				case "retry":
					clearDraft();
					activityText = `Retrying (${ev.reason}, attempt ${ev.attempt})`;
					refresh();
					break;
				case "transport_fallback":
					clearDraft();
					activityText = ev.message;
					refresh();
					break;
				case "delivered": {
					const index = steering.findIndex((message) => message.text === ev.text);
					if (index >= 0) steering.splice(index, 1);
					print(`  ↳ Sent to the model: ${ev.text}${ev.steered ? " (live)" : ""}`);
					refresh();
					break;
				}
				case "turn_result":
					succeeded = ev.result.status === "replied" || ev.result.status === "done";
					if (succeeded) commitDraft(ev.result.summary);
					else {
						clearDraft();
						print(`  [${ev.result.status}] ${ev.result.summary}`);
					}
					break;
				default:
					break;
			}
		}
	};

	const handleSlashCommand = async (rawLine: string): Promise<"continue" | "quit"> => {
		const [cmd, ...rest] = rawLine.trim().split(/\s+/);
		const arg = rest.join(" ").trim();
		const write = (text: string) => print(text.replace(/\n$/, ""));
		switch (cmd) {
			case "/quit":
			case "/exit":
				return "quit";
			case "/help":
				write(
					[
						"Slash commands:",
						"  /status              session tokens, cost, model, and sandbox",
						"  /model [slug]        show or switch model (converts transcript if provider changes)",
						"  /effort [level]      set reasoning effort (low, medium, high, xhigh, max)",
						"  /undo                restore files from the previous turn's checkpoint",
						"  /diff [path]         show changes since last message (/diff all for session)",
						"  /fork                branch this conversation into a new session",
						"  /context             open transcript.json in $VISUAL / $EDITOR",
						"  /skills              list discovered skills",
						"  /mcp                 list configured MCP servers",
						"  /export [file]       export session Markdown or .html",
						"  /history             show the current conversation",
						"  /sessions [--all]    list saved conversations",
						"  /resume [id]         open a saved conversation by ID or use the latest here",
						"  /new                 start a fresh session in this folder",
						"  /cancel              stop the current turn (Ctrl+C or Esc)",
						"  /queue TEXT          send as a separate turn after the current one",
						"  ↑ on empty input     take back the latest pending message",
						"  /quit                exit freehand",
						"  !cmd / !!cmd         share output with the model / run locally without sharing",
						"",
					].join("\n"),
				);
				return "continue";
			case "/status": {
				const s = session.statusSnapshot();
				write(
					`Session ${s.sessionId} · turn ${s.turn} · ${s.provider} ${s.model} (${s.reasoningEffort}) · sandbox:${s.sandboxMode}\n` +
						`Tokens: in ${s.inputTokens.toLocaleString("en-US")} (cached ${s.cachedTokens.toLocaleString("en-US")}), out ${s.outputTokens.toLocaleString("en-US")}` +
						(s.costKnown ? ` · $${s.costUsd.toFixed(2)}\n\n` : "\n\n"),
				);
				return "continue";
			}
			case "/cancel":
				write("No turn is running.\n");
				return "continue";
			case "/history":
				write(session.exportMarkdown());
				return "continue";
			case "/sessions": {
				const rows = arg === "--all"
					? allSessions(session.homeDir)
					: sessionsForCwd(session.workdir, { interactiveOnly: false, homeDir: session.homeDir });
				write(rows.length === 0 ? "No saved conversations.\n" : rows.map((row) =>
					`${row.id}  ${row.title || "(untitled)"}${arg === "--all" ? `  ${row.cwd}` : ""}`,
				).join("\n"));
				return "continue";
			}
			case "/resume": {
				if (!options.onResumeSession) return "continue";
				const path = arg ? findSession(arg, session.homeDir) : sessionsForCwd(session.workdir, {
					homeDir: session.homeDir,
				}).find((row) => row.path !== session.sessionDir)?.path;
				if (!path) {
					write("No single saved conversation matches. Use /sessions --all to find its ID.\n");
					return "continue";
				}
				session = options.onResumeSession(path);
				attachments.clear();
				returned.length = 0;
				showSession(true);
				refresh();
				return "continue";
			}
			case "/model": {
				if (!arg) {
					await session.editSession(() => {});
					write(`Current model: ${session.agent.cfg.model} (${session.agent.cfg.provider})\n\n`);
					return "continue";
				}
				await session.switchModel(arg);
				await saveSetting("model", arg, session.homeDir);
				write(`Switched model to ${session.agent.cfg.model} (${session.agent.cfg.provider}).\n\n`);
				return "continue";
			}
			case "/effort": {
				const valid: readonly ReasoningEffort[] = ["none", "off", "low", "medium", "high", "xhigh", "max"];
				const effort = valid.find((level) => level === arg);
				if (!effort) {
					await session.editSession(() => {});
					write(`Current effort: ${session.agent.cfg.reasoning_effort}. Options: ${valid.join(", ")}\n\n`);
					return "continue";
				}
				await session.editSession((edit) => edit.setReasoningEffort(effort));
				await saveSetting("reasoning_effort", arg, session.homeDir);
				write(`Reasoning effort set to ${arg}.\n\n`);
				return "continue";
			}
			case "/undo": {
				try {
					const undone = await session.undo();
					if (!undone) {
						write("No checkpoints to undo.\n\n");
					} else {
						write(`Restored ${undone.changes.length} file(s) to before "${undone.checkpoint.label}".\n\n`);
					}
				} catch (err) {
					write(`Undo refused: ${err instanceof SnapshotError ? err.message : String(err)}\n\n`);
				}
				return "continue";
			}
			case "/diff": {
				try {
					const d = arg === "all" ? await session.diffScope({ kind: "session" }) : await session.diff(arg || undefined);
					if (!d || d.files.length === 0) {
						write(arg === "all" ? "No file changes since session start.\n\n" : "No file changes since the last message.\n\n");
					} else {
						write(`${d.files.length} file(s) changed:\n${d.patch}\n\n`);
					}
				} catch (err) {
					write(`Diff failed: ${err instanceof Error ? err.message : String(err)}\n\n`);
				}
				return "continue";
			}
			case "/fork": {
				const forkedDir = session.fork();
				write(`Forked into ${basename(forkedDir)} (${forkedDir}).\n\n`);
				return "continue";
			}
			case "/context": {
				const editor = process.env["VISUAL"] || process.env["EDITOR"];
				const transcriptPath = join(session.sessionDir, "transcript.json");
				if (!editor) {
					write(`Transcript path: ${transcriptPath} (set $EDITOR to open directly)\n\n`);
					return "continue";
				}
				await session.editSession(async () => {
					const openEditor = () => openTranscriptEditor(editor, transcriptPath);
					if (terminal) await terminal.withTerminal(openEditor);
					else await openEditor();
				});
				write("Transcript edits are read with the next message.\n\n");
				return "continue";
			}
			case "/skills": {
				const skills = discoverSkills(session.workdir, {
					project: folderTrust(session.workdir, session.homeDir) === true,
					homeDir: session.homeDir,
				});
				if (skills.length === 0) write("No skills discovered.\n\n");
				else {
					for (const sk of skills) write(`- ${sk.name}: ${sk.description} (${sk.path})\n`);
					write("\n");
				}
				return "continue";
			}
			case "/mcp": {
				const servers = configuredMcpServers(loadSettings(session.homeDir));
				const names = Object.keys(servers);
				if (names.length === 0) write("No MCP servers configured.\n\n");
				else write(`MCP servers: ${names.join(", ")}\n\n`);
				return "continue";
			}
			case "/export": {
				const isHtml = arg.toLowerCase().endsWith(".html") || arg.toLowerCase().endsWith(".htm");
				const content = isHtml ? session.exportHtml() : session.exportMarkdown();
				if (arg) {
					writeFileSync(arg, content, "utf8");
					write(`Exported session to ${arg}.\n\n`);
				} else {
					write(`${content}\n`);
				}
				return "continue";
			}
			case "/new": {
				if (options.onNewSession) {
					session = options.onNewSession(session.workdir);
					attachments.clear();
					returned.length = 0;
					write(`Started new session ${basename(session.sessionDir)}.\n\n`);
					refresh();
				}
				return "continue";
			}
			default:
				write(`Unknown command: ${cmd}. Type /help for available commands.\n\n`);
				return "continue";
		}
	};

	const stopTurn = () => {
		if (userShell) { userShell.abort(); return; }
		if (turnState === "running") {
			turnState = "stopping";
			session.cancel();
			refresh();
		}
	};
	const onSigInt = () => {
		if (terminal?.suspended) return;
		if (turnState !== "idle" || userShell) {
			stopTurn();
		} else {
			rl.close();
		}
	};
	process.on("SIGINT", onSigInt);
	rl.on("SIGINT", onSigInt);
	terminal?.onEscape(stopTurn);
	const queueNext = (text: string) => {
		if (turnState === "stopping") { returnDraft(text); return; }
		if (turnState === "idle") { processLine("/queue " + text); return; }
		const message = makeMessage(text);
		nextTurns.push({ ...message, sequence: ++sequence });
		print(`  ↳ Queued for next turn: ${text}`);
		refresh();
	};
	const slashCommands = ["/help", "/status", "/model", "/effort", "/undo", "/diff", "/fork", "/context",
		"/skills", "/mcp", "/export", "/history", "/sessions", "/resume", "/new", "/cancel", "/queue", "/quit"];
	terminal?.setActions({
		withdraw: () => {
			if (returned.length) return returned.pop()!;
			const last = nextTurns.at(-1);
			const waiting = steering.at(-1);
			if (last && (!waiting || last.sequence > waiting.sequence)) {
				nextTurns.pop();
				print("Next turn taken back.");
				refresh();
				return last.text;
			}
			if (waiting && session.agent.unqueueMessage(waiting.text)) {
				steering.pop();
				print("Pending message taken back.");
				refresh();
				return waiting.text;
			}
			if (waiting) {
				print("The model is already receiving that message.");
				return "";
			}
			return null;
		},
		clipboard: () => attachments.fromClipboard(session.agent.cfg.image_max_bytes),
		paste: (text) => attachments.fromPaste(text, session.workdir, session.agent.cfg.image_max_bytes),
		complete: (word) => word.startsWith("@")
			? projectCompletions(session.workdir, word.slice(1)).map((name) => "@" + name)
			: slashCommands.filter((cmd) => cmd.startsWith(word)),
		queueNext: (line) => {
			try { queueNext(line); } catch (error) { print(String(error)); returnDraft(line); }
		},
	});

	try {
		processLine = (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			if ((turnState !== "idle" || userShell) && line === "/cancel") {
				stopTurn();
				return;
			}
			if ((turnState !== "idle" || userShell) && (line === "/quit" || line === "/exit")) {
				rl.close();
				return;
			}
			if (turnState !== "idle" && line.startsWith("/queue ")) {
				const value = line.slice(7);
				if (!value.trim()) return;
				try { queueNext(value); } catch (error) { print(String(error)); returnDraft(value); }
				return;
			}
			if (turnState !== "idle" && !line.startsWith("/") && !line.startsWith("!")) {
				if (turnState === "stopping") { returnDraft(line); return; }
				try {
					const message = makeMessage(line);
					if (message.images.length) {
						returnDraft(line);
						print("Images can be sent in a separate turn. Use /queue or Ctrl+Enter.");
						return;
					}
					session.queueFollowUp(message.text, message.images);
					steering.push({ ...message, sequence: ++sequence });
					print(`  ↳ Queued: ${line}`);
					refresh();
				} catch (error) { print(String(error)); returnDraft(line); }
				return;
			}
			if (lineWaiter) {
				const w = lineWaiter;
				lineWaiter = null;
				w(line);
			} else {
				lineQueue.push(line);
			}
		};

		onClose = () => {
			if (terminal) stopTurn();
			if (lineWaiter) {
				const w = lineWaiter;
				lineWaiter = null;
				w(null);
			}
		};

		const runMessage = async (line: string) => {
			let next: PromptMessage | undefined;
			try { next = makeMessage(line); }
			catch (error) { print(String(error)); returnDraft(line); return; }
			while (next) {
				const succeeded = await runUserTurn(next);
				const pending = session.agent.takePending();
				steering.length = 0;
				if (!succeeded || (terminal && closed)) {
					const unsent = [...pending, ...nextTurns.splice(0)];
					for (const message of unsent) returnDraft(message.text);
					if (unsent.length) print("Queued messages were left unsent. Use ↑ on empty input to retrieve drafts.");
					refresh();
					break;
				}
				next = pending.length ? {
					text: pending.map((message) => message.text).join("\n\n"),
					images: pending.flatMap((message) => message.images),
				} : nextTurns.shift();
			}
		};

		refresh();
		if (options.initialMessage) await runMessage(options.initialMessage);

		while (!closed || lineQueue.length > 0) {
			const nextLine =
				lineQueue.length > 0
					? (lineQueue.shift() ?? null)
					: await new Promise<string | null>((resolve) => {
							lineWaiter = resolve;
						});
			if (nextLine === null) break;
			const trimmed = nextLine.trim();
			if (!trimmed) continue;
			if (nextLine.startsWith("/queue ")) {
				const message = nextLine.slice(7);
				if (message.trim()) await runMessage(message);
				continue;
			}

			if (nextLine.startsWith("/")) {
				try {
					const action = await handleSlashCommand(trimmed);
					if (action === "quit") break;
				} catch (error) {
					print(error instanceof Error ? error.message : String(error));
				}
				refresh();
				continue;
			}

			if (nextLine.startsWith("!")) {
				const share = !trimmed.startsWith("!!");
				const shellCmd = trimmed.slice(share ? 1 : 2).trim();
				if (!shellCmd) continue;
				const controller = new AbortController();
				userShell = controller;
				const runShell = async () => {
					activityText = "Running " + shellCmd.split("\n")[0]!.slice(0, 48);
					refresh();
					const result = await runUserShell(shellCmd, session.workdir, session.agent.cfg.tool_output_max_chars,
						controller.signal, (tail) => { preview = tail; refresh(); });
					if (controller.signal.aborted) throw new Error("Stopped command.");
					return result;
				};
				try {
					const result = share ? await session.editSession(async (edit) => {
						const result = await runShell();
						edit.addSharedShellOutput(shellCmd, result.output, result.exitCode);
						return result;
					}) : await runShell();
					print(`${result.output.trimEnd()}\n[exit ${result.exitCode}]`);
					if (share) print("(shared command output with transcript)");
				} catch (error) {
					print(error instanceof Error ? error.message : String(error));
				} finally {
					userShell = null;
					activityText = "";
					preview = "";
					refresh();
				}
				continue;
			}

			await runMessage(nextLine);
		}
	} finally {
		finishSlam();
		process.off("SIGINT", onSigInt);
		rl.off("SIGINT", onSigInt);
		rl.close();
	}

	return 0;
}
