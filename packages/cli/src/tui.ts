import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ReasoningEffort } from "@freehand/core";
import {
	configuredMcpServers,
	discoverSkills,
	folderTrust,
	loadSettings,
	saveSetting,
	setFolderTrust,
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
	const left = `  ${snap.model} · ${snap.reasoningEffort} · sandbox:${snap.sandboxMode}`;
	const right = snap.costKnown && snap.costUsd >= 0.01 ? ` · $${snap.costUsd.toFixed(2)}` : "";
	const bw = barWidth(columns, barKind);
	if (bw > 0 && snap.contextWindow && snap.lastContextTokens > 0) {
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
	readonly initialMessage?: string;
	readonly input?: Readable;
	readonly output?: Writable;
	readonly onNewSession?: () => FreehandSession;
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
		rl.question("", (ans) => resolve(ans.trim().toLowerCase()));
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
	const isTty = Boolean((output as { isTTY?: boolean }).isTTY);
	const cols = () => ((output as { columns?: number }).columns ?? 100);

	const settings = loadSettings(session.homeDir);
	const palette: MeterPalette = settings["theme"] === "light" ? PALETTES.light : PALETTES.dark;
	const barKind: BarKind =
		settings["context_bar"] === "line" || settings["context_bar"] === "block" ? settings["context_bar"] : "wide";

	const region = new DifferentialRegion(output, isTty);
	const rl = createInterface({ input, output, terminal: isTty });

	const trusted = await promptFolderTrustIfNeeded(session.workdir, session.homeDir, rl, output);
	if (trusted === null) {
		rl.close();
		return 0;
	}

	output.write(
		`\x1b[1mfreehand-ts\x1b[0m · ${session.workdir}\n` +
			`\x1b[2m${session.agent.cfg.model} (${session.agent.cfg.provider}) · /help for commands · !cmd runs bash\x1b[0m\n\n`,
	);

	let turnRunning = false;
	let activeSlam: ContextSlam | null = null;
	let slamTimer: ReturnType<typeof setInterval> | null = null;
	let activityText = "";

	const renderDynamicFooter = (): string[] => {
		const width = Math.max(40, cols());
		const lines: string[] = [];
		if (activityText) {
			lines.push(`  \x1b[36m⠋\x1b[0m \x1b[2m${activityText.slice(0, width - 6)}\x1b[0m`);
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

	const stopSlamTimer = () => {
		if (slamTimer) {
			clearInterval(slamTimer);
			slamTimer = null;
		}
	};

	const runUserTurn = async (text: string): Promise<void> => {
		turnRunning = true;
		activityText = "thinking";
		region.printAbove(`\x1b[1m› ${text}\x1b[0m`, renderDynamicFooter());

		let partialText = "";
		let partialReasoning = "";

		const flushPartial = () => {
			if (partialReasoning.trim()) {
				region.printAbove(`  \x1b[2;3m${partialReasoning.trim()}\x1b[0m`, renderDynamicFooter());
				partialReasoning = "";
			}
			if (partialText) {
				region.printAbove(partialText, renderDynamicFooter());
				partialText = "";
			}
		};

		try {
			for await (const ev of session.submitStream(text)) {
				handleStreamEvent(ev);
			}
		} finally {
			flushPartial();
			stopSlamTimer();
			activeSlam = null;
			activityText = "";
			region.clear();
			output.write(`${buildFooterLine(session, Math.max(40, cols()), palette, barKind)}\n\n`);
			turnRunning = false;
		}

		function handleStreamEvent(ev: SessionEvent): void {
			switch (ev.type) {
				case "model_call":
					activityText = `calling ${session.agent.cfg.model} (turn ${ev.turn})`;
					region.update(renderDynamicFooter());
					break;
				case "reasoning_delta":
					activityText = "thinking";
					partialReasoning += ev.delta;
					while (partialReasoning.includes("\n")) {
						const idx = partialReasoning.indexOf("\n");
						const line = partialReasoning.slice(0, idx);
						partialReasoning = partialReasoning.slice(idx + 1);
						if (line.trim()) {
							region.printAbove(`  \x1b[2;3m${line}\x1b[0m`, renderDynamicFooter());
						}
					}
					break;
				case "text_delta":
					activityText = "writing";
					partialText += ev.delta;
					while (partialText.includes("\n")) {
						const idx = partialText.indexOf("\n");
						const line = partialText.slice(0, idx);
						partialText = partialText.slice(idx + 1);
						region.printAbove(`  ${line}`, renderDynamicFooter());
					}
					break;
				case "tool_start": {
					flushPartial();
					const cmd = typeof ev.args["command"] === "string" ? ev.args["command"] : JSON.stringify(ev.args);
					const oneLine = cmd.split(/\r?\n/, 1)[0] ?? cmd;
					activityText = `$ ${oneLine}`;
					region.printAbove(`  \x1b[36m$ ${oneLine}\x1b[0m`, renderDynamicFooter());
					break;
				}
				case "tool_end": {
					const lines = ev.result.split(/\r?\n/);
					const tail = lines.at(-1) ?? "";
					region.printAbove(`    \x1b[2m${tail}\x1b[0m`, renderDynamicFooter());
					activityText = "thinking";
					break;
				}
				case "context_edit": {
					flushPartial();
					const win = session.agent.cfg.context_window ?? 272_000;
					const beforeShare = ev.tokensBefore ? ev.tokensBefore / win : 0.4;
					const afterShare = ev.tokensAfterEst ? ev.tokensAfterEst / win : beforeShare * 0.5;
					const note = `${ev.before} → ${ev.after} items`;
					if (isTty && ev.after < ev.before) {
						activeSlam = new ContextSlam({
							beforeShare,
							afterShare,
							note,
							byModel: ev.when !== "between turns",
						});
						stopSlamTimer();
						slamTimer = setInterval(() => {
							if (!activeSlam || activeSlam.isDone()) {
								if (activeSlam) {
									region.printAbove(cellsToAnsi(activeSlam.resultLine(palette)), renderDynamicFooter());
								}
								activeSlam = null;
								stopSlamTimer();
							} else {
								region.update(renderDynamicFooter());
							}
						}, Math.round(1000 / 60));
					} else {
						region.printAbove(`  \x1b[35m◆ Context edited (${note})\x1b[0m`, renderDynamicFooter());
					}
					break;
				}
				case "retry":
					activityText = `retrying (${ev.reason}, attempt ${ev.attempt})`;
					region.update(renderDynamicFooter());
					break;
				case "turn_result":
					flushPartial();
					if (ev.result.status !== "replied" && ev.result.status !== "done") {
						region.printAbove(`  \x1b[31m[${ev.result.status}] ${ev.result.summary}\x1b[0m`, renderDynamicFooter());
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
		switch (cmd) {
			case "/quit":
			case "/exit":
				return "quit";
			case "/help":
				output.write(
					[
						"Slash commands:",
						"  /status              session tokens, cost, model, and sandbox",
						"  /model [slug]        show or switch model (converts transcript if provider changes)",
						"  /effort [level]      set reasoning effort (low, medium, high, xhigh, max)",
						"  /undo                restore files from the previous turn's checkpoint",
						"  /diff [path]         show read-only unified diff since session start",
						"  /fork                branch this conversation into a new session",
						"  /context             open transcript.json in $VISUAL / $EDITOR",
						"  /skills              list discovered skills",
						"  /mcp                 list configured MCP servers",
						"  /export [file]       export session Markdown or .html",
						"  /new                 start a fresh session in this folder",
						"  /quit                exit freehand",
						"  !cmd / !!cmd         run local bash (!! also shares output with the model)",
						"",
					].join("\n"),
				);
				return "continue";
			case "/status": {
				const s = session.statusSnapshot();
				output.write(
					`Session ${s.sessionId} · turn ${s.turn} · ${s.provider} ${s.model} (${s.reasoningEffort}) · sandbox:${s.sandboxMode}\n` +
						`Tokens: in ${s.inputTokens.toLocaleString("en-US")} (cached ${s.cachedTokens.toLocaleString("en-US")}), out ${s.outputTokens.toLocaleString("en-US")}` +
						(s.costKnown ? ` · $${s.costUsd.toFixed(2)}\n\n` : "\n\n"),
				);
				return "continue";
			}
			case "/model": {
				if (!arg) {
					output.write(`Current model: ${session.agent.cfg.model} (${session.agent.cfg.provider})\n\n`);
					return "continue";
				}
				session.switchModel(arg);
				await saveSetting("model", arg, session.homeDir);
				output.write(`Switched model to ${session.agent.cfg.model} (${session.agent.cfg.provider}).\n\n`);
				return "continue";
			}
			case "/effort": {
				const valid: readonly ReasoningEffort[] = ["none", "off", "low", "medium", "high", "xhigh", "max"];
				if (!arg || !valid.includes(arg as ReasoningEffort)) {
					output.write(`Current effort: ${session.agent.cfg.reasoning_effort}. Options: ${valid.join(", ")}\n\n`);
					return "continue";
				}
				session.agent.cfg.reasoning_effort = arg as ReasoningEffort;
				await saveSetting("reasoning_effort", arg, session.homeDir);
				output.write(`Reasoning effort set to ${arg}.\n\n`);
				return "continue";
			}
			case "/undo": {
				try {
					const undone = await session.undo();
					if (!undone) {
						output.write("No checkpoints to undo.\n\n");
					} else {
						output.write(`Restored ${undone.changes.length} file(s) to before "${undone.checkpoint.label}".\n\n`);
					}
				} catch (err) {
					output.write(`Undo refused: ${err instanceof SnapshotError ? err.message : String(err)}\n\n`);
				}
				return "continue";
			}
			case "/diff": {
				try {
					const d = await session.diff(arg || undefined);
					if (!d || d.files.length === 0) {
						output.write("No file changes since session start.\n\n");
					} else {
						output.write(`${d.files.length} file(s) changed:\n${d.patch}\n\n`);
					}
				} catch (err) {
					output.write(`Diff failed: ${err instanceof Error ? err.message : String(err)}\n\n`);
				}
				return "continue";
			}
			case "/fork": {
				const forkedDir = session.fork();
				output.write(`Forked into ${basename(forkedDir)} (${forkedDir}).\n\n`);
				return "continue";
			}
			case "/context": {
				const editor = process.env["VISUAL"] || process.env["EDITOR"];
				const transcriptPath = join(session.sessionDir, "transcript.json");
				if (!editor) {
					output.write(`Transcript path: ${transcriptPath} (set $EDITOR to open directly)\n\n`);
					return "continue";
				}
				spawnSync(editor, [transcriptPath], { stdio: "inherit", shell: true });
				session.agent.loadTranscriptIfEdited("between turns");
				session.agent.saveTranscript();
				output.write("Reloaded transcript.json.\n\n");
				return "continue";
			}
			case "/skills": {
				const skills = discoverSkills(session.workdir, {
					project: folderTrust(session.workdir, session.homeDir) === true,
					homeDir: session.homeDir,
				});
				if (skills.length === 0) output.write("No skills discovered.\n\n");
				else {
					for (const sk of skills) output.write(`- ${sk.name}: ${sk.description} (${sk.path})\n`);
					output.write("\n");
				}
				return "continue";
			}
			case "/mcp": {
				const servers = configuredMcpServers(loadSettings(session.homeDir));
				const names = Object.keys(servers);
				if (names.length === 0) output.write("No MCP servers configured.\n\n");
				else output.write(`MCP servers: ${names.join(", ")}\n\n`);
				return "continue";
			}
			case "/export": {
				const isHtml = arg.toLowerCase().endsWith(".html") || arg.toLowerCase().endsWith(".htm");
				const content = isHtml ? session.exportHtml() : session.exportMarkdown();
				if (arg) {
					writeFileSync(arg, content, "utf8");
					output.write(`Exported session to ${arg}.\n\n`);
				} else {
					output.write(`${content}\n`);
				}
				return "continue";
			}
			case "/new": {
				if (options.onNewSession) {
					session = options.onNewSession();
					output.write(`Started new session ${basename(session.sessionDir)}.\n\n`);
				}
				return "continue";
			}
			default:
				output.write(`Unknown command: ${cmd}. Type /help for available commands.\n\n`);
				return "continue";
		}
	};

	const onSigInt = () => {
		if (turnRunning) {
			session.cancel();
		} else {
			rl.close();
		}
	};
	process.on("SIGINT", onSigInt);

	try {
		if (options.initialMessage) {
			await runUserTurn(options.initialMessage);
		}

		const lineQueue: string[] = [];
		let lineWaiter: ((line: string | null) => void) | null = null;
		let closed = false;

		rl.on("line", (line) => {
			if (turnRunning) {
				const trimmed = line.trim();
				if (trimmed) {
					session.steer(trimmed);
					region.printAbove(`  \x1b[33m↳ steered: ${trimmed}\x1b[0m`, renderDynamicFooter());
				}
				return;
			}
			if (lineWaiter) {
				const w = lineWaiter;
				lineWaiter = null;
				w(line);
			} else {
				lineQueue.push(line);
			}
		});

		rl.on("close", () => {
			closed = true;
			if (lineWaiter) {
				const w = lineWaiter;
				lineWaiter = null;
				w(null);
			}
		});

		while (!closed) {
			if (isTty) output.write("› ");
			const nextLine =
				lineQueue.length > 0
					? (lineQueue.shift() ?? null)
					: await new Promise<string | null>((resolve) => {
							lineWaiter = resolve;
						});
			if (nextLine === null) break;
			const trimmed = nextLine.trim();
			if (!trimmed) continue;

			if (trimmed.startsWith("/")) {
				const action = await handleSlashCommand(trimmed);
				if (action === "quit") break;
				continue;
			}

			if (trimmed.startsWith("!")) {
				const share = trimmed.startsWith("!!");
				const shellCmd = (share ? trimmed.slice(2) : trimmed.slice(1)).trim();
				if (!shellCmd) continue;
				let outText = "";
				try {
					outText = execFileSync("/bin/bash", ["-lc", shellCmd], {
						cwd: session.workdir,
						encoding: "utf8",
						stdio: ["ignore", "pipe", "pipe"],
					});
				} catch (err) {
					outText =
						err && typeof err === "object" && "stdout" in err
							? `${String((err as { stdout?: unknown }).stdout ?? "")}${String((err as { stderr?: unknown }).stderr ?? "")}`
							: String(err);
				}
				output.write(`${outText}${outText.endsWith("\n") ? "" : "\n"}\n`);
				if (share) {
					session.addSharedShellOutput(shellCmd, outText);
					output.write("\x1b[2m(shared command output with transcript)\x1b[0m\n\n");
				}
				continue;
			}

			await runUserTurn(trimmed);
		}
	} finally {
		stopSlamTimer();
		process.off("SIGINT", onSigInt);
		rl.close();
	}

	return 0;
}
