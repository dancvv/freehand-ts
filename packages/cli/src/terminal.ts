import { spawn } from "node:child_process";
import { createInterface, emitKeypressEvents, type Key } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { ReadStream, WriteStream } from "node:tty";
import { stripVTControlCharacters } from "node:util";

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

export function terminalText(text: string): string {
	return stripVTControlCharacters(text.replace(/\r\n?/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function editorArguments(editor: string): string[] {
	const args: string[] = [];
	let word = "";
	let started = false;
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < editor.length; index += 1) {
		const char = editor[index]!;
		if (char === quote) {
			quote = null;
		} else if (!quote && (char === "'" || char === '"')) {
			quote = char;
			started = true;
		} else if (char === "\\" && quote !== "'" && (!quote || ['"', "\\"].includes(editor[index + 1] ?? ""))) {
			if (++index === editor.length) throw new Error("The editor command ends with an escape.");
			word += editor[index];
			started = true;
		} else if (!quote && /\s/.test(char)) {
			if (started) args.push(word);
			started = false;
			word = "";
		} else {
			word += char;
			started = true;
		}
	}
	if (quote) throw new Error("The editor command has an unclosed quote.");
	if (started) args.push(word);
	return args;
}

export async function openTranscriptEditor(editor: string, path: string): Promise<void> {
	const [command, ...args] = editorArguments(editor);
	if (!command) throw new Error("Set $VISUAL or $EDITOR to an editor command.");
	await new Promise<void>((resolve, reject) => {
		const child = spawn(command, [...args, path], { stdio: "inherit" });
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`Editor exited with ${signal ?? code}.`));
		});
	});
}

interface TerminalActions {
	readonly withdraw: () => string | null;
	readonly clipboard: () => string;
	readonly paste: (text: string) => string;
	readonly complete: (word: string) => readonly string[];
	readonly queueNext: (line: string) => void;
}

export class TerminalPrompt {
	public readonly reader: ReturnType<typeof createInterface>;
	private lines: readonly string[] = [];
	private shown = false;
	private muted = false;
	private started = false;
	private closed = false;
	public suspended = false;
	private pasted: string | null = null;
	private sawReturn = false;
	private submitting: string | null = null;
	private readonly history: string[] = [];
	private historyIndex = 0;
	private historyDraft = "";
	private actions: TerminalActions | null = null;
	private picker: { choices: readonly string[]; word: string; index: number } | null = null;
	private escape: (() => void) | undefined;
	private readonly wasRaw: boolean;

	public constructor(private readonly input: ReadStream, private readonly output: WriteStream) {
		const screen = new Writable({
			write: (chunk: Buffer, _encoding, callback) => {
				if (!this.muted) output.write(chunk);
				callback();
			},
		});
		Object.defineProperty(screen, "columns", { get: () => this.columns });
		this.reader = createInterface({ input: new PassThrough(), output: screen, terminal: true });
		this.wasRaw = input.isRaw;
		emitKeypressEvents(input);
		input.setRawMode(true);
		input.on("keypress", this.onKey);
		input.on("end", this.onEnd);
		output.on("resize", this.onResize);
		this.reader.once("close", this.onClose);
		input.resume();
	}

	public get columns(): number {
		return this.output.columns || 80;
	}

	public start(): void {
		this.started = true;
		this.output.write("\x1b[?2004h");
	}

	public submittedLine(fallback: string): string {
		return this.submitting ?? fallback;
	}

	public setActions(actions: TerminalActions): void {
		this.actions = actions;
	}

	public insert(text: string, replaceBefore = 0): void {
		const { cursor, line } = this.reader;
		const start = cursor - replaceBefore;
		// readline.write interprets embedded newlines as submissions. Set its editable buffer and cursor together.
		Object.assign(this.reader, { line: line.slice(0, start) + text + line.slice(cursor), cursor: start + text.length });
		this.reader.prompt(true);
	}

	private moveLine(up: boolean): boolean {
		const { line, cursor } = this.reader;
		if (!line.includes("\n")) return false;
		const rows = line.split("\n");
		let start = 0;
		for (const [index, row] of rows.entries()) {
			if (cursor <= start + row.length) {
				const next = rows[index + (up ? -1 : 1)];
				if (next === undefined) return false;
				const col = Array.from(row.slice(0, cursor - start)).length;
				const offset = Array.from(next).slice(0, col).join("").length;
				const nextStart = up ? start - next.length - 1 : start + row.length + 1;
				Object.assign(this.reader, { cursor: nextStart + offset });
				this.reader.prompt(true);
				return true;
			}
			start += row.length + 1;
		}
		return false;
	}

	public onEscape(handler: () => void): void {
		this.escape = handler;
	}

	public update(lines: readonly string[]): void {
		if (this.closed) return;
		if (this.shown && lines.length === this.lines.length && lines.every((line, i) => line === this.lines[i])) return;
		this.lines = lines;
		if (this.muted || this.suspended) return;
		this.output.write(SYNC_BEGIN);
		this.draw();
		this.output.write(SYNC_END);
	}

	public print(text: string): void {
		if (!this.shown) {
			this.output.write(`${text}\n`);
			return;
		}
		this.output.write(SYNC_BEGIN);
		const rows = this.erase();
		this.output.write(`${text}\n${"\n".repeat(rows)}`);
		// Readline still tracks the old cursor row, so give it room to move back to the new prompt.
		this.draw();
		this.output.write(SYNC_END);
	}

	public async withTerminal<T>(run: () => Promise<T>): Promise<T> {
		if (this.shown) this.erase();
		this.shown = false;
		this.suspended = true;
		if (this.started) this.output.write("\x1b[?2004l");
		this.input.pause();
		this.input.off("keypress", this.onKey);
		this.input.setRawMode(false);
		try {
			return await run();
		} finally {
			this.suspended = false;
			if (!this.closed) {
				this.input.setRawMode(true);
				this.input.on("keypress", this.onKey);
				this.input.resume();
				if (this.started) this.output.write("\x1b[?2004h");
				this.update(this.lines);
			}
		}
	}

	private draw(): void {
		const picker = this.picker;
		const choice = picker ? [`  ${picker.index + 1}/${picker.choices.length}  ${picker.choices[picker.index]}  · ↑/↓ choose, Tab/Enter insert, Esc close`] : [];
		this.reader.setPrompt([...this.lines, ...choice, "› "].join("\n"));
		this.reader.prompt(true);
		this.shown = true;
	}

	private erase(): number {
		const rows = this.reader.getCursorPos().rows;
		this.output.write(`${rows > 0 ? `\x1b[${rows}A` : ""}\r\x1b[0J`);
		return rows;
	}

	private readonly onKey = (text: string | undefined, key: Key): void => {
		if (!this.started) {
			this.reader.write(text, key);
			return;
		}
		const followsReturn = this.sawReturn;
		this.sawReturn = key.name === "return" && !key.ctrl && !key.meta && !key.shift;
		if (this.sawReturn) queueMicrotask(() => { this.sawReturn = false; });
		if (key.name === "paste-start") {
			this.pasted = "";
			return;
		}
		if (this.pasted !== null) {
			if (key.name === "paste-end") {
				const text = terminalText(this.pasted);
				this.pasted = null;
				try { this.insert(this.actions?.paste(text) ?? text); }
				catch (error) {
					this.print(error instanceof Error ? error.message : String(error));
					this.insert(text);
				}
			} else {
				this.pasted += text ?? key.sequence ?? "";
			}
			return;
		}
		if (this.picker) {
			const picker = this.picker;
			if (key.name === "up" || key.name === "down") {
				picker.index = (picker.index + (key.name === "up" ? -1 : 1) + picker.choices.length) % picker.choices.length;
				this.draw();
				return;
			}
			this.picker = null;
			this.draw();
			if (key.name === "return" || key.name === "tab") {
				this.insert(picker.choices[picker.index]! + " ", picker.word.length);
				return;
			}
			if (key.name === "escape") return;
		}
		if (key.name === "tab") {
			const word = this.reader.line.slice(0, this.reader.cursor).match(/(?:^|\s)([@/][^\s]*)$/)?.[1];
			if (word && this.actions) {
				const choices = this.actions.complete(word);
				if (choices.length === 1) this.insert(choices[0]! + " ", word.length);
				else if (choices.length > 1) {
					this.picker = { choices, word, index: 0 };
					this.draw();
				}
				return;
			}
		}
		if (key.name === "v" && key.ctrl && this.actions) {
			try { this.insert(this.actions.clipboard()); }
			catch (error) { this.print(error instanceof Error ? error.message : String(error)); }
			return;
		}
		if (key.name === "up" && !this.reader.line && this.actions) {
			const text = this.actions.withdraw();
			if (text !== null) { this.insert(text); return; }
		}
		if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta && this.moveLine(key.name === "up")) return;
		if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta && this.history.length) {
			if (this.historyIndex === this.history.length) this.historyDraft = this.reader.line;
			this.historyIndex = Math.max(0, Math.min(this.history.length, this.historyIndex + (key.name === "up" ? -1 : 1)));
			const line = this.history[this.historyIndex] ?? this.historyDraft;
			Object.assign(this.reader, { line, cursor: line.length });
			this.reader.prompt(true);
			return;
		}
		if (key.name === "escape") {
			this.escape?.();
			return;
		}
		if (key.name === "enter" && followsReturn) return;
		if (key.sequence === "\x1b[13;2u" || key.name === "enter" ||
			(key.name === "return" && (key.meta || key.shift))) {
			this.insert("\n");
			return;
		}
		if (key.sequence === "\x1b[13;5u" && this.actions) {
			const line = this.reader.line;
			if (line.trim()) {
				Object.assign(this.reader, { line: "", cursor: 0 });
				this.reader.prompt(true);
				this.actions.queueNext(line);
			}
			return;
		}
		if (key.name === "return" && !key.meta && !key.ctrl) {
			if (this.shown) this.erase();
			this.shown = false;
			this.muted = true;
			this.submitting = this.reader.line;
			if (this.submitting.trim() && this.history.at(-1) !== this.submitting) {
				this.history.push(this.submitting);
				if (this.history.length > 200) this.history.shift();
			}
			this.historyIndex = this.history.length;
			this.historyDraft = "";
			try {
				this.reader.write("\r", { name: "return" });
			} finally {
				this.muted = false;
				this.submitting = null;
			}
			if (!this.closed) this.update(this.lines);
			return;
		}
		this.reader.write(text, key);
	};

	private readonly onResize = (): void => {
		if (this.shown) this.reader.prompt(true);
	};

	private readonly onEnd = (): void => {
		this.reader.close();
	};

	private readonly onClose = (): void => {
		if (this.shown) this.erase();
		if (this.started) this.output.write("\x1b[?2004l");
		this.closed = true;
		this.shown = false;
		this.input.off("keypress", this.onKey);
		this.input.off("end", this.onEnd);
		this.output.off("resize", this.onResize);
		this.input.setRawMode(this.wasRaw);
		this.input.pause();
	};
}
