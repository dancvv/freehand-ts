import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface, emitKeypressEvents, type Key } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { ReadStream, WriteStream } from "node:tty";
import { stripVTControlCharacters } from "node:util";
import type { DraftInput, PlainRefSpan } from "./terminal-input.js";
import { formatColorRule } from "./tui-render.js";
import {
	cellWidth,
	charWidth,
	fitCells,
	padCells,
	styleText,
	TUI_PALETTES,
	type TuiPalette,
} from "./tui-style.js";
import {
	extractSelectedText,
	isMouseEscapeSequence,
	layoutSelectableEntries,
	parseMouseSequence,
	renderSelectionViewportFrame,
	selectWordAtPoint,
	type SelectableEntry,
	type SelectionPoint,
	type SelectionRange,
	type SelectionVisualRow,
} from "./tui-select.js";

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const PLACEHOLDER_RE = /\[Pasted text #\d+ (?:\+\d+ lines|· \d+ (?:lines|chars))\]|\[Image #\d+\]/g;
const PASTED_PLACEHOLDER_RE = /\[Pasted text #(\d+) · \d+ (?:lines|chars)\]/g;
const MENU_MAX_ROWS = 8;
const LARGE_PASTE_LINES = 12;
const LARGE_PASTE_CHARS = 1200;

const SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
	["/", "commands"],
	["@", "mention a file"],
	["! / !!", "shell (share / local)"],
	["enter", "send / steer"],
	["ctrl+enter", "queue next turn"],
	["shift/alt+↩", "new line (or ctrl+j)"],
	["↑ ↓", "history / move to draft"],
	["alt+↑", "edit pending in place"],
	["ctrl+r", "search history"],
	["ctrl+g", "edit in $EDITOR"],
	["alt+p", "switch model"],
	["alt+q", "quote a message"],
	["alt+s", "select & copy text"],
	["ctrl+o", "toggle tool output"],
	["ctrl+v", "paste image"],
	["esc", "stop turn"],
	["esc esc", "clear / rewind"],
	["ctrl+d", "quit"],
];

export function terminalText(text: string): string {
	return stripVTControlCharacters(text.replace(/\r\n?/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function copyToClipboard(text: string, output?: WriteStream): boolean {
	if (!process.env["SSH_CONNECTION"]) {
		const candidates: ReadonlyArray<readonly [string, readonly string[]]> =
			process.platform === "darwin"
				? [["pbcopy", []]]
				: process.platform === "win32"
					? [["clip", []]]
					: [
							["wl-copy", []],
							["xclip", ["-selection", "clipboard"]],
							["xsel", ["--clipboard", "--input"]],
						];
		for (const [cmd, args] of candidates) {
			const res = spawnSync(cmd, args, { input: text, encoding: "utf8", timeout: 2000 });
			if (res.status === 0) return true;
		}
	}
	if (output?.isTTY) {
		output.write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`);
		return true;
	}
	return false;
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

export interface EditorLaunchOptions {
	readonly cwd?: string;
	readonly rejectRelativeExecutable?: boolean;
}

export function isRelativePathExecutable(command: string): boolean {
	if (isAbsolute(command)) return false;
	return (
		command === "." ||
		command === ".." ||
		command.includes("/") ||
		command.includes("\\") ||
		/^[a-zA-Z]:/.test(command)
	);
}

export function validateEditorCommand(
	editor: string,
	options?: { readonly rejectRelativeExecutable?: boolean },
): readonly string[] {
	const parsed = editorArguments(editor);
	const command = parsed[0];
	if (!command) throw new Error("Set $VISUAL or $EDITOR to an editor command.");
	if (options?.rejectRelativeExecutable && isRelativePathExecutable(command)) {
		throw new Error(`Refusing relative path editor executable: ${terminalText(command).replace(/\n/g, " ")}`);
	}
	return parsed;
}

export async function openTranscriptEditor(
	editor: string,
	path: string,
	options?: EditorLaunchOptions,
): Promise<void> {
	const [command, ...args] = validateEditorCommand(editor, options);
	await new Promise<void>((resolve, reject) => {
		const child = spawn(command!, [...args, path], {
			stdio: "inherit",
			shell: false,
			...(options?.cwd ? { cwd: options.cwd } : {}),
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`Editor exited with ${signal ?? code}.`));
		});
	});
}

export interface InsertOptions {
	readonly plainRef?: boolean;
	readonly plainRefs?: readonly PlainRefSpan[];
}

export interface MenuCandidate {
	readonly insert: string;
	readonly label: string;
	readonly description?: string;
	readonly isFile?: boolean;
	readonly autoSubmit?: boolean;
}

export interface OverlayPickerItem {
	readonly id: string;
	readonly label: string;
	readonly detail?: string;
	readonly active?: boolean;
	readonly filterText?: string;
}

export interface OverlayPickerOptions {
	readonly title: string;
	readonly items: readonly OverlayPickerItem[];
	readonly placeholder?: string;
	readonly allowCustom?: boolean;
	readonly hint?: string;
	readonly onExtraKey?: (
		key: Key,
		selected: OverlayPickerItem | null,
		query: string,
	) =>
		| { readonly refreshItems?: readonly OverlayPickerItem[]; readonly title?: string; readonly closeWith?: string | null }
		| null;
}

export type OverlayPickerResult =
	| { readonly kind: "selected"; readonly item: OverlayPickerItem }
	| { readonly kind: "custom"; readonly value: string }
	| { readonly kind: "cancelled" };

function rebaseSpans(
	spans: readonly PlainRefSpan[],
	prev: string,
	next: string,
	nextCursor: number,
): PlainRefSpan[] {
	if (spans.length === 0 || prev === next) return [...spans];
	const delta = next.length - prev.length;
	let oldStart = -1;
	let oldEnd = -1;
	if (delta > 0 && nextCursor >= delta) {
		const editPos = nextCursor - delta;
		if (prev.slice(0, editPos) === next.slice(0, editPos) && prev.slice(editPos) === next.slice(nextCursor)) {
			oldStart = editPos;
			oldEnd = editPos;
		}
	} else if (delta < 0 && nextCursor >= 0) {
		const deletedEnd = nextCursor - delta;
		if (
			deletedEnd <= prev.length &&
			prev.slice(0, nextCursor) === next.slice(0, nextCursor) &&
			prev.slice(deletedEnd) === next.slice(nextCursor)
		) {
			oldStart = nextCursor;
			oldEnd = deletedEnd;
		}
	}
	if (oldStart < 0) {
		let prefix = 0;
		const minLen = Math.min(prev.length, next.length);
		while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix += 1;
		let suffix = 0;
		while (
			suffix < minLen - prefix &&
			prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
		) {
			suffix += 1;
		}
		oldStart = prefix;
		oldEnd = prev.length - suffix;
	}
	const updated: PlainRefSpan[] = [];
	const newEnd = oldEnd + delta;
	for (const span of spans) {
		if (span.end <= oldStart) {
			if (next.slice(span.start, span.end) === span.text) updated.push(span);
		} else if (span.start >= oldEnd) {
			const start = span.start + delta;
			const end = span.end + delta;
			if (start >= 0 && end <= next.length && next.slice(start, end) === span.text) {
				updated.push({ start, end, text: span.text });
			}
		} else if (
			span.start >= 0 &&
			span.end <= prev.length &&
			span.end > span.start &&
			prev.slice(span.start, span.end) === span.text
		) {
			const start = span.start < oldStart ? span.start : newEnd;
			const end = span.end > oldEnd ? span.end + delta : oldStart;
			if (start >= 0 && end <= next.length && end > start) {
				updated.push({ start, end, text: next.slice(start, end) });
			}
		}
	}
	return updated;
}

export interface TerminalActions {
	readonly withdraw: () => string | DraftInput | null;
	readonly editPending?: (currentDraft: DraftInput) => DraftInput | null;
	readonly cancelEditPending?: () => DraftInput | null;
	readonly clipboard: () => string;
	readonly paste: (text: string) => string;
	readonly complete: (word: string) => readonly (string | MenuCandidate)[];
	readonly queueNext: (line: string, plainRefs: readonly PlainRefSpan[]) => void;
	readonly toggleToolOutput?: () => void;
	readonly openQuote?: () => void;
	readonly openSelect?: () => void;
	readonly openModelPicker?: () => void;
	readonly openRewindPicker?: () => void;
	readonly isBusy?: () => boolean;
}

export interface SubpromptPickerChoice {
	readonly label: string;
	readonly path: string;
	readonly commandIndex: number;
	readonly kind: "file" | "directory" | "action";
	readonly enterCommand?: string;
	readonly tabCommand?: string;
	readonly hint?: string;
}

export interface SubpromptPickerView {
	readonly choices: readonly SubpromptPickerChoice[];
	readonly activePath: string | null;
}

export class SubpromptCancelledError extends Error {
	public constructor() {
		super("Subprompt cancelled");
	}
}

export function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.reject(new SubpromptCancelledError());
	}
	return new Promise<T>((resolve, reject) => {
		const cleanup = () => signal.removeEventListener("abort", onAbort);
		const onAbort = () => {
			cleanup();
			promise.catch(() => {});
			reject(new SubpromptCancelledError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				cleanup();
				if (signal.aborted) reject(new SubpromptCancelledError());
				else resolve(value);
			},
			(error) => {
				cleanup();
				if (signal.aborted) reject(new SubpromptCancelledError());
				else reject(error);
			},
		);
	});
}

function normalizeCandidate(raw: string | MenuCandidate, isFile: boolean): MenuCandidate {
	if (typeof raw !== "string") return raw;
	return { insert: raw, label: raw, isFile };
}

function wrapInputBuffer(
	text: string,
	cursor: number,
	firstPrefix: string,
	contPrefix: string,
	columns: number,
	firstPrefixWidth: number,
	contPrefixWidth: number,
): { readonly rows: string[]; readonly cursorRow: number; readonly cursorCol: number } {
	const logicalLines = text.split("\n");
	const rows: string[] = [];
	let cursorRow = 0;
	let cursorCol = firstPrefixWidth;
	let charOffset = 0;
	let cursorFound = false;

	for (let lineIdx = 0; lineIdx < logicalLines.length; lineIdx += 1) {
		const line = logicalLines[lineIdx]!;
		const chars = Array.from(line);
		let rowPrefix = lineIdx === 0 ? firstPrefix : contPrefix;
		let rowPrefixW = lineIdx === 0 ? firstPrefixWidth : contPrefixWidth;
		let curText = "";
		let curW = rowPrefixW;
		let localIdx = 0;

		if (chars.length === 0) {
			if (!cursorFound && cursor === charOffset) {
				cursorRow = rows.length;
				cursorCol = rowPrefixW;
				cursorFound = true;
			}
			rows.push(rowPrefix);
		} else {
			for (const ch of chars) {
				const w = charWidth(ch);
				if (curW + w > columns && curText.length > 0) {
					rows.push(rowPrefix + curText);
					rowPrefix = contPrefix;
					rowPrefixW = contPrefixWidth;
					curText = "";
					curW = rowPrefixW;
				}
				if (!cursorFound && cursor === charOffset + localIdx) {
					cursorRow = rows.length;
					cursorCol = curW;
					cursorFound = true;
				}
				curText += ch;
				curW += w;
				localIdx += ch.length;
			}
			if (!cursorFound && cursor === charOffset + line.length) {
				if (curW >= columns) {
					rows.push(rowPrefix + curText);
					rowPrefix = contPrefix;
					rowPrefixW = contPrefixWidth;
					curText = "";
					curW = rowPrefixW;
				}
				cursorRow = rows.length;
				cursorCol = curW;
				cursorFound = true;
			}
			rows.push(rowPrefix + curText);
		}
		charOffset += line.length + 1;
	}

	if (!cursorFound) {
		cursorRow = Math.max(0, rows.length - 1);
		cursorCol = Math.min(columns - 1, cellWidth(rows[cursorRow] ?? ""));
	}
	return { rows, cursorRow, cursorCol };
}

export interface SelectionViewportOptions {
	readonly title?: string;
	readonly entries: readonly SelectableEntry[];
	readonly onCopy?: (text: string) => boolean;
}

export interface SelectionViewportResult {
	readonly copiedText: string | null;
	readonly copied: boolean;
}

interface ActiveSelectionViewport {
	readonly title: string;
	readonly entries: readonly SelectableEntry[];
	readonly onCopy: (text: string) => boolean;
	rows: SelectionVisualRow[];
	scrollTop: number;
	selection: SelectionRange | null;
	dragging: boolean;
	hasDragged: boolean;
	lastClickMs: number;
	lastClickPoint: SelectionPoint | null;
	copiedText: string | null;
	copied: boolean;
	statusMessage: string;
	readonly resolve: (result: SelectionViewportResult) => void;
}

interface ActiveOverlayPicker {
	title: string;
	items: readonly OverlayPickerItem[];
	readonly placeholder: string;
	readonly allowCustom: boolean;
	readonly hint: string;
	readonly onExtraKey?: OverlayPickerOptions["onExtraKey"];
	query: string;
	index: number;
	readonly resolve: (result: OverlayPickerResult) => void;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const OSC_REPLY_MAX_CHARS = 4_096;
const CSI_MAX_CHARS = 128;
const BARE_ESC_FLUSH_MS = 35;
const PASTE_BURST_FLUSH_MS = 12;

export type DecodedInputEvent =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "paste"; readonly text: string; readonly bracketed: boolean }
	| { readonly kind: "key"; readonly raw: string }
	| { readonly kind: "reply_dropped"; readonly category: "osc" | "da" | "cpr" };

type DecoderMode = "idle" | "bare_esc" | "esc_csi" | "esc_osc" | "bracketed_paste";

export class TerminalInputDecoder {
	private utf8 = new StringDecoder("utf8");
	private mode: DecoderMode = "idle";
	private buf = "";
	private recognizedOscReply = false;
	private oscEscPending = false;
	private pasteEndBuf = "";
	private pastePendingCr = false;

	public reset(): void {
		this.utf8 = new StringDecoder("utf8");
		this.mode = "idle";
		this.buf = "";
		this.recognizedOscReply = false;
		this.oscEscPending = false;
		this.pasteEndBuf = "";
		this.pastePendingCr = false;
	}

	public get isInBracketedPaste(): boolean {
		return this.mode === "bracketed_paste";
	}

	public hasPendingBareEsc(): boolean {
		return this.mode === "bare_esc";
	}

	public flushBareEsc(): DecodedInputEvent | null {
		if (this.mode !== "bare_esc") return null;
		this.mode = "idle";
		return { kind: "key", raw: "\x1b" };
	}

	public push(chunk: Buffer | string): DecodedInputEvent[] {
		const text = typeof chunk === "string" ? chunk : this.utf8.write(chunk);
		if (!text) return [];
		const events: DecodedInputEvent[] = [];
		let plain = "";
		const flushPlain = () => {
			if (plain.length > 0) {
				events.push({ kind: "text", text: plain });
				plain = "";
			}
		};
		const appendPasteChar = (c: string) => {
			if (this.pastePendingCr) {
				this.pastePendingCr = false;
				if (c === "\n") return;
			}
			if (c === "\r") {
				this.buf += "\n";
				this.pastePendingCr = true;
			} else {
				this.buf += c;
			}
		};
		const appendPasteString = (s: string) => {
			for (let k = 0; k < s.length; k += 1) appendPasteChar(s[k]!);
		};

		for (let i = 0; i < text.length; i += 1) {
			const ch = text[i]!;
			if (this.mode === "bracketed_paste") {
				if (this.pasteEndBuf.length > 0 || ch === "\x1b") {
					const candidate = this.pasteEndBuf + ch;
					if (PASTE_END.startsWith(candidate)) {
						this.pasteEndBuf = candidate;
						if (this.pasteEndBuf === PASTE_END) {
							const payload = this.buf;
							this.buf = "";
							this.pasteEndBuf = "";
							this.pastePendingCr = false;
							this.mode = "idle";
							events.push({ kind: "paste", text: payload, bracketed: true });
						}
						continue;
					}
					if (this.pasteEndBuf.length > 0) {
						appendPasteString(this.pasteEndBuf);
						this.pasteEndBuf = "";
					}
					if (ch === "\x1b") {
						this.pasteEndBuf = ch;
						continue;
					}
				}
				appendPasteChar(ch);
				continue;
			}

			if (this.mode === "idle") {
				if (ch === "\x1b") {
					flushPlain();
					this.mode = "bare_esc";
				} else {
					plain += ch;
				}
				continue;
			}

			if (this.mode === "bare_esc") {
				if (ch === "[") {
					this.mode = "esc_csi";
					this.buf = "\x1b[";
				} else if (ch === "]") {
					this.mode = "esc_osc";
					this.buf = "\x1b]";
					this.recognizedOscReply = false;
					this.oscEscPending = false;
				} else if (ch === "\x1b") {
					events.push({ kind: "key", raw: "\x1b" });
				} else {
					events.push({ kind: "key", raw: `\x1b${ch}` });
					this.mode = "idle";
				}
				continue;
			}

			if (this.mode === "esc_osc") {
				this.buf += ch;
				if (!this.recognizedOscReply) {
					if (/^\x1b\](?:10|11|12|4);/.test(this.buf)) {
						this.recognizedOscReply = true;
					} else if (!/^\x1b\](?:1|10|11|12|4)$/.test(this.buf)) {
						const raw = this.buf;
						this.buf = "";
						this.mode = "idle";
						events.push({ kind: "key", raw });
						continue;
					}
				}
				if (this.recognizedOscReply) {
					if (ch === "\x07" || (this.oscEscPending && ch === "\\")) {
						this.buf = "";
						this.recognizedOscReply = false;
						this.oscEscPending = false;
						this.mode = "idle";
						events.push({ kind: "reply_dropped", category: "osc" });
						continue;
					}
					this.oscEscPending = ch === "\x1b";
					if (this.buf.length >= OSC_REPLY_MAX_CHARS) {
						this.buf = "";
						this.recognizedOscReply = false;
						this.oscEscPending = false;
						this.mode = "idle";
						events.push({ kind: "reply_dropped", category: "osc" });
					}
				}
				continue;
			}

			if (this.mode === "esc_csi") {
				this.buf += ch;
				const code = ch.charCodeAt(0);
				const isFinal = code >= 0x40 && code <= 0x7e;
				if (isFinal) {
					const seq = this.buf;
					this.buf = "";
					if (seq === PASTE_START) {
						this.mode = "bracketed_paste";
						this.pasteEndBuf = "";
						this.pastePendingCr = false;
					} else if (/^\x1b\[[?>][0-9;]*c$/.test(seq)) {
						this.mode = "idle";
						events.push({ kind: "reply_dropped", category: "da" });
					} else if (/^\x1b\[[0-9]+;[0-9]+R$/.test(seq)) {
						this.mode = "idle";
						events.push({ kind: "reply_dropped", category: "cpr" });
					} else {
						this.mode = "idle";
						events.push({ kind: "key", raw: seq });
					}
				} else if (this.buf.length >= CSI_MAX_CHARS) {
					const raw = this.buf;
					this.buf = "";
					this.mode = "idle";
					events.push({ kind: "key", raw });
				}
			}
		}

		flushPlain();
		return events;
	}
}

const TERMINAL_REPLY_RE =
	/\x1b\](?:10|11|12|4);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[?>][0-9;]*c|\x1b\[[0-9]+;[0-9]+R/g;
const INCOMPLETE_REPLY_RE =
	/(?:\x1b|\x1b\]|\x1b\](?:1|10|11|12|4)|\x1b\](?:10|11|12|4);[^\x07\x1b]*\x1b?|\x1b\[|\x1b\[[?>][0-9;]*|\x1b\[[0-9]+(?:;[0-9]*)?)$/;

export function stripTerminalReplies(chunk: string, carry: { buf: string }): string {
	if (carry.buf.length === 0 && !chunk.includes("\x1b")) {
		return chunk;
	}
	const combined = carry.buf + chunk;
	carry.buf = "";
	const cleaned = combined.replace(TERMINAL_REPLY_RE, "");
	if (!cleaned.includes("\x1b")) {
		return cleaned;
	}
	const tail = INCOMPLETE_REPLY_RE.exec(cleaned);
	if (tail && tail[0].length < OSC_REPLY_MAX_CHARS) {
		carry.buf = tail[0];
		return cleaned.slice(0, tail.index);
	}
	return cleaned;
}

interface PastedBlobSpan {
	readonly start: number;
	readonly end: number;
	readonly token: string;
	readonly fullText: string;
}

function rebasePastedSpans(
	spans: readonly PastedBlobSpan[],
	prev: string,
	next: string,
	nextCursor: number,
): PastedBlobSpan[] {
	if (spans.length === 0 || prev === next) return [...spans];
	const plain: PlainRefSpan[] = spans.map((s) => ({ start: s.start, end: s.end, text: s.token }));
	const rebased = rebaseSpans(plain, prev, next, nextCursor);
	const out: PastedBlobSpan[] = [];
	const used = new Set<number>();
	for (const r of rebased) {
		const idx = spans.findIndex((s, i) => !used.has(i) && s.token === r.text && next.slice(r.start, r.end) === s.token);
		if (idx >= 0) {
			used.add(idx);
			out.push({ start: r.start, end: r.end, token: spans[idx]!.token, fullText: spans[idx]!.fullText });
		}
	}
	return out;
}

export class TerminalPrompt {
	public readonly reader: ReturnType<typeof createInterface>;
	private readonly keyStream = new PassThrough();
	private readonly decoder = new TerminalInputDecoder();
	private escFlushTimer: ReturnType<typeof setTimeout> | null = null;
	private burstBuf: string | null = null;
	private burstTimer: ReturnType<typeof setTimeout> | null = null;
	private inputGeneration = 0;
	private pastedSpans: PastedBlobSpan[] = [];
	private pasteSeq = 0;
	private aboveLines: readonly string[] = [];
	private footerLine = "";
	private palette: TuiPalette = TUI_PALETTES.dark;
	private shown = false;
	private drawnRows = 0;
	private cursorRowOffset = 0;
	private muted = false;
	private started = false;
	private closed = false;
	public suspended = false;
	private pasted: string | null = null;
	private sawReturn = false;
	private submitting: DraftInput | null = null;
	private readonly history: DraftInput[] = [];
	private historyIndex = 0;
	private historyDraft: DraftInput = { text: "", plainRefs: [] };
	private plainRefs: PlainRefSpan[] = [];
	private subprompt: string | null = null;
	private subpromptSecret = false;
	private parkedDraft: { line: string; cursor: number; plainRefs: PlainRefSpan[] } | null = null;
	private actions: TerminalActions | null = null;
	private liveMenu: { choices: readonly MenuCandidate[]; word: string; index: number; navigated: boolean } | null = null;
	private menuDismissedWord: string | null = null;
	private subpromptPicker: { choices: readonly SubpromptPickerChoice[]; index: number } | null = null;
	private overlayPicker: ActiveOverlayPicker | null = null;
	private selectionViewport: ActiveSelectionViewport | null = null;
	private showHelp = false;
	private flashMessage: string | null = null;
	private flashTimer: ReturnType<typeof setTimeout> | null = null;
	private lastEscMs = 0;
	private escape: (() => void) | undefined;
	private readonly wasRaw: boolean;

	public constructor(private readonly input: ReadStream, private readonly output: WriteStream) {
		const silent = new Writable({
			write(_chunk, _encoding, callback) {
				callback();
			},
		});
		Object.defineProperty(silent, "columns", { get: () => this.columns });
		this.reader = createInterface({ input: new PassThrough(), output: silent, terminal: true, historySize: 0, escapeCodeTimeout: 60 });
		this.wasRaw = input.isRaw;
		emitKeypressEvents(this.keyStream, this.reader);
		input.setRawMode(true);
		this.keyStream.on("keypress", this.onKey);
		input.on("data", this.onRawData);
		input.on("end", this.onEnd);
		output.on("resize", this.onResize);
		this.reader.once("close", this.onClose);
		input.resume();
	}

	public get columns(): number {
		return Math.max(40, this.output.columns || 80);
	}

	public get rows(): number {
		return Math.max(8, this.output.rows || 24);
	}

	public setPalette(palette: TuiPalette): void {
		this.palette = palette;
		if (this.shown) this.redraw();
	}

	public flash(message: string, durationMs = 2600): void {
		this.flashMessage = terminalText(message);
		if (this.flashTimer) clearTimeout(this.flashTimer);
		this.flashTimer = setTimeout(() => {
			this.flashTimer = null;
			this.flashMessage = null;
			if (this.shown) this.redraw();
		}, durationMs);
		if (this.shown) this.redraw();
	}

	public getHistoryEntries(): readonly DraftInput[] {
		return this.history;
	}

	public clearDraftIfNonEmpty(): boolean {
		if (!this.reader.line && this.plainRefs.length === 0 && this.pastedSpans.length === 0) {
			return false;
		}
		this.plainRefs = [];
		this.pastedSpans = [];
		this.liveMenu = null;
		this.showHelp = false;
		Object.assign(this.reader, { line: "", cursor: 0 });
		if (this.shown) this.redraw();
		return true;
	}

	public replaceDraft(draft: DraftInput): void {
		this.plainRefs = draft.plainRefs.slice();
		this.pastedSpans = [];
		this.liveMenu = null;
		this.showHelp = false;
		Object.assign(this.reader, { line: draft.text, cursor: draft.text.length });
		if (this.shown) this.redraw();
	}

	public start(): void {
		this.started = true;
		this.output.write("\x1b[?2004h");
	}

	public submittedLine(fallback: string): string {
		return this.submitting?.text ?? fallback;
	}

	public submittedDraft(fallback: string): DraftInput {
		return this.submitting ?? { text: fallback, plainRefs: [] };
	}

	public setDock(aboveLines: readonly string[], footerLine: string): void {
		if (this.closed) return;
		const sameAbove =
			aboveLines.length === this.aboveLines.length &&
			aboveLines.every((line, i) => line === this.aboveLines[i]);
		if (this.shown && sameAbove && footerLine === this.footerLine) return;
		this.aboveLines = aboveLines;
		this.footerLine = footerLine;
		if (this.muted || this.suspended) return;
		this.redraw();
	}

	public update(lines: readonly string[]): void {
		if (lines.length === 0) {
			this.setDock([], "");
			return;
		}
		this.setDock(lines.slice(0, -1), lines.at(-1) ?? "");
	}

	public setSubprompt(label: string | null, secret = false): void {
		const nextSecret = label !== null && secret;
		if (this.subprompt === label && this.subpromptSecret === nextSecret) return;
		const wasSubprompt = this.subprompt !== null;
		if (!wasSubprompt && label !== null) {
			this.parkedDraft = {
				line: this.reader.line,
				cursor: this.reader.cursor,
				plainRefs: this.plainRefs.map((span) => ({ ...span })),
			};
		}
		this.subprompt = label;
		this.subpromptSecret = nextSecret;
		this.liveMenu = null;
		this.showHelp = false;
		if (label === null) {
			const parked = this.parkedDraft;
			this.parkedDraft = null;
			const restoredLine = parked?.line ?? "";
			const restoredCursor = parked ? Math.max(0, Math.min(parked.cursor, restoredLine.length)) : 0;
			this.plainRefs = parked ? parked.plainRefs.map((span) => ({ ...span })) : [];
			Object.assign(this.reader, { line: restoredLine, cursor: restoredCursor });
		} else {
			this.plainRefs = [];
			Object.assign(this.reader, { line: "", cursor: 0 });
		}
		if (!this.closed && !this.muted && !this.suspended && !this.selectionViewport) {
			this.redraw();
		}
	}

	public openSelectionViewport(options: SelectionViewportOptions): Promise<SelectionViewportResult> {
		if (this.closed || this.suspended) {
			return Promise.resolve({ copiedText: null, copied: false });
		}
		if (this.selectionViewport) {
			this.closeSelectionViewport();
		}
		if (this.overlayPicker) {
			const prev = this.overlayPicker;
			this.overlayPicker = null;
			prev.resolve({ kind: "cancelled" });
		}
		this.liveMenu = null;
		this.showHelp = false;
		this.inputGeneration += 1;
		this.clearInputTimers();
		this.decoder.reset();

		if (this.shown) {
			this.output.write(SYNC_BEGIN);
			this.erase();
			this.output.write(SYNC_END);
			this.shown = false;
		}

		const rows = layoutSelectableEntries(options.entries, this.columns, this.palette);
		const contentHeight = Math.max(1, this.rows - 2);
		const initialScroll = Math.max(0, rows.length - contentHeight);

		return new Promise<SelectionViewportResult>((resolve) => {
			this.selectionViewport = {
				title: options.title ?? "Select & Copy",
				entries: options.entries,
				onCopy: options.onCopy ?? ((text) => copyToClipboard(text, this.output)),
				rows,
				scrollTop: initialScroll,
				selection: null,
				dragging: false,
				hasDragged: false,
				lastClickMs: 0,
				lastClickPoint: null,
				copiedText: null,
				copied: false,
				statusMessage: "Drag to select original text (wrapped lines joined, gutters omitted) · Esc/q return",
				resolve,
			};
			// Enter same-terminal alternate screen with SGR button-drag mouse tracking (no new OS window).
			this.output.write("\x1b[?2004l\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h");
			this.renderSelectionViewport();
		});
	}

	private renderSelectionViewport(): void {
		const vp = this.selectionViewport;
		if (!vp || this.closed) return;
		const frame = renderSelectionViewportFrame({
			title: vp.title,
			rows: vp.rows,
			scrollTop: vp.scrollTop,
			columns: this.columns,
			height: this.rows,
			selection: vp.selection,
			statusMessage: vp.statusMessage,
			palette: this.palette,
		});
		this.output.write(`${SYNC_BEGIN}${frame}${SYNC_END}`);
	}

	private closeSelectionViewport(redrawPrompt = true): void {
		const vp = this.selectionViewport;
		if (!vp) return;
		this.selectionViewport = null;
		this.inputGeneration += 1;
		this.clearInputTimers();
		this.decoder.reset();
		// Always restore mouse capture, cursor visibility, alternate screen, and bracketed paste.
		this.output.write(
			`\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l${this.started && !this.closed ? "\x1b[?2004h" : ""}`,
		);
		this.shown = false;
		this.drawnRows = 0;
		this.cursorRowOffset = 0;
		if (redrawPrompt && !this.closed && !this.muted && !this.suspended) {
			this.redraw();
		}
		vp.resolve({ copiedText: vp.copiedText, copied: vp.copied });
	}

	private copySelectionInViewport(vp: ActiveSelectionViewport): boolean {
		const text = extractSelectedText(vp.rows, vp.selection);
		if (!text) return false;
		const ok = vp.onCopy(text);
		vp.copiedText = text;
		vp.copied = ok;
		const lines = text.split("\n").length;
		const unit = lines > 1 ? `${text.length} chars, ${lines} lines` : `${text.length} chars`;
		vp.statusMessage = ok
			? `✓ Copied ${unit} to clipboard · Esc or q to return`
			: `Selected ${unit} (clipboard unavailable; press c to retry) · Esc or q to return`;
		return ok;
	}

	private handleSelectionViewportEvent(event: DecodedInputEvent): void {
		const vp = this.selectionViewport;
		if (!vp) return;
		const height = this.rows;
		const contentHeight = Math.max(1, height - 2);
		const maxScroll = Math.max(0, vp.rows.length - contentHeight);
		const clampScroll = (next: number) => Math.max(0, Math.min(maxScroll, next));

		if (event.kind === "key") {
			const mouse = parseMouseSequence(event.raw);
			if (mouse) {
				if (mouse.kind === "wheel") {
					vp.scrollTop = clampScroll(vp.scrollTop + mouse.delta * 3);
					this.renderSelectionViewport();
					return;
				}
				const toPoint = (screenRow: number, screenCol: number): SelectionPoint => {
					const contentRow = Math.max(0, Math.min(contentHeight - 1, screenRow - 1));
					const rowIdx = Math.max(0, Math.min(Math.max(0, vp.rows.length - 1), vp.scrollTop + contentRow));
					return { row: rowIdx, col: screenCol };
				};
				if (mouse.kind === "press" && mouse.button === 0) {
					if (mouse.row === 0 || mouse.row >= height - 1 || vp.rows.length === 0) return;
					const pt = toPoint(mouse.row, mouse.col);
					const now = Date.now();
					const isDoubleClick =
						vp.lastClickPoint !== null &&
						now - vp.lastClickMs <= 400 &&
						vp.lastClickPoint.row === pt.row &&
						Math.abs(vp.lastClickPoint.col - pt.col) <= 1;
					vp.lastClickMs = now;
					vp.lastClickPoint = pt;
					if (isDoubleClick) {
						const wordSel = selectWordAtPoint(vp.rows, pt);
						if (wordSel) {
							vp.selection = wordSel;
							vp.dragging = false;
							vp.hasDragged = false;
							this.copySelectionInViewport(vp);
							this.renderSelectionViewport();
							return;
						}
					}
					vp.selection = { anchor: pt, focus: pt };
					vp.dragging = true;
					vp.hasDragged = false;
					vp.statusMessage = "Selecting… release to copy";
					this.renderSelectionViewport();
					return;
				}
				if (mouse.kind === "drag" && vp.dragging && vp.selection) {
					if (mouse.row === 0 && vp.scrollTop > 0) {
						vp.scrollTop = clampScroll(vp.scrollTop - 1);
					} else if (mouse.row >= height - 1 && vp.scrollTop < maxScroll) {
						vp.scrollTop = clampScroll(vp.scrollTop + 1);
					}
					const pt = toPoint(mouse.row, mouse.col);
					vp.selection = { anchor: vp.selection.anchor, focus: pt };
					vp.hasDragged = true;
					const previewText = extractSelectedText(vp.rows, vp.selection);
					vp.statusMessage = previewText
						? `Selecting ${previewText.length} chars… release to copy`
						: "Selecting… release to copy";
					this.renderSelectionViewport();
					return;
				}
				if (mouse.kind === "release" && mouse.button === 0 && vp.dragging && vp.selection) {
					const pt = toPoint(mouse.row, mouse.col);
					vp.dragging = false;
					const moved = pt.row !== vp.selection.anchor.row || pt.col !== vp.selection.anchor.col;
					if (vp.hasDragged || moved) {
						vp.selection = { anchor: vp.selection.anchor, focus: pt };
						if (!this.copySelectionInViewport(vp)) {
							vp.statusMessage = "Nothing selected · drag across text to copy · Esc/q return";
						}
					} else {
						vp.selection = null;
						vp.statusMessage = "Drag to select original text (wrapped lines joined, gutters omitted) · Esc/q return";
					}
					vp.hasDragged = false;
					this.renderSelectionViewport();
					return;
				}
				return;
			}

			const seq = event.raw;
			if (seq === "\x1b") {
				this.closeSelectionViewport();
				return;
			}
			if (seq === "\x1b[A" || seq === "\x1bOA") {
				vp.scrollTop = clampScroll(vp.scrollTop - 1);
				this.renderSelectionViewport();
				return;
			}
			if (seq === "\x1b[B" || seq === "\x1bOB") {
				vp.scrollTop = clampScroll(vp.scrollTop + 1);
				this.renderSelectionViewport();
				return;
			}
			if (seq === "\x1b[5~") {
				vp.scrollTop = clampScroll(vp.scrollTop - Math.max(1, contentHeight - 2));
				this.renderSelectionViewport();
				return;
			}
			if (seq === "\x1b[6~") {
				vp.scrollTop = clampScroll(vp.scrollTop + Math.max(1, contentHeight - 2));
				this.renderSelectionViewport();
				return;
			}
			if (seq === "\x1b[H" || seq === "\x1b[1~" || seq === "\x1bOH") {
				vp.scrollTop = 0;
				this.renderSelectionViewport();
				return;
			}
			if (seq === "\x1b[F" || seq === "\x1b[4~" || seq === "\x1bOF") {
				vp.scrollTop = maxScroll;
				this.renderSelectionViewport();
				return;
			}
			return;
		}

		if (event.kind === "text") {
			for (const ch of event.text) {
				if (ch === "q" || ch === "Q" || ch === "\x03" || ch === "\x04") {
					this.closeSelectionViewport();
					return;
				}
				if (ch === "\r" || ch === "\n") {
					if (vp.selection) {
						this.copySelectionInViewport(vp);
					}
					this.closeSelectionViewport();
					return;
				}
				if (ch === "c" || ch === "y") {
					if (vp.selection) {
						this.copySelectionInViewport(vp);
						this.renderSelectionViewport();
					}
					continue;
				}
				if (ch === "k") {
					vp.scrollTop = clampScroll(vp.scrollTop - 1);
					this.renderSelectionViewport();
				} else if (ch === "j") {
					vp.scrollTop = clampScroll(vp.scrollTop + 1);
					this.renderSelectionViewport();
				} else if (ch === " " || ch === "\x06") {
					vp.scrollTop = clampScroll(vp.scrollTop + Math.max(1, contentHeight - 2));
					this.renderSelectionViewport();
				} else if (ch === "\x02" || ch === "\x15") {
					vp.scrollTop = clampScroll(vp.scrollTop - Math.max(1, contentHeight - 2));
					this.renderSelectionViewport();
				} else if (ch === "g") {
					vp.scrollTop = 0;
					this.renderSelectionViewport();
				} else if (ch === "G") {
					vp.scrollTop = maxScroll;
					this.renderSelectionViewport();
				}
			}
		}
	}

	public setActions(actions: TerminalActions): void {
		this.actions = actions;
	}

	public pickOverlay(options: OverlayPickerOptions): Promise<OverlayPickerResult> {
		if (this.closed) return Promise.resolve({ kind: "cancelled" });
		if (this.overlayPicker) {
			this.overlayPicker.resolve({ kind: "cancelled" });
			this.overlayPicker = null;
		}
		this.liveMenu = null;
		this.showHelp = false;
		return new Promise<OverlayPickerResult>((resolve) => {
			const initialIdx = Math.max(0, options.items.findIndex((item) => item.active));
			this.overlayPicker = {
				title: options.title,
				items: options.items,
				placeholder: options.placeholder ?? "Type to filter…",
				allowCustom: options.allowCustom ?? false,
				hint: options.hint ?? "↑↓ move · Enter select · Esc cancel",
				onExtraKey: options.onExtraKey,
				query: "",
				index: initialIdx,
				resolve,
			};
			this.redraw();
		});
	}

	public insert(text: string, replaceBefore = 0, options?: InsertOptions): void {
		const { cursor, line } = this.reader;
		const start = Math.max(0, cursor - replaceBefore);
		const nextLine = line.slice(0, start) + text + line.slice(cursor);
		const delta = text.length - (cursor - start);
		const nextSpans: PlainRefSpan[] = [];
		for (const span of this.plainRefs) {
			if (span.end <= start) {
				nextSpans.push(span);
			} else if (span.start >= cursor) {
				nextSpans.push({ start: span.start + delta, end: span.end + delta, text: span.text });
			} else if (
				span.start >= 0 &&
				span.end <= line.length &&
				span.end > span.start &&
				line.slice(span.start, span.end) === span.text
			) {
				if (text.length === 0 && span.start < start && span.end > cursor) {
					const end = span.end + delta;
					nextSpans.push({ start: span.start, end, text: nextLine.slice(span.start, end) });
				} else {
					if (span.start < start) {
						nextSpans.push({ start: span.start, end: start, text: nextLine.slice(span.start, start) });
					}
					if (span.end > cursor) {
						const s = cursor + delta;
						const e = span.end + delta;
						nextSpans.push({ start: s, end: e, text: nextLine.slice(s, e) });
					}
				}
			}
		}
		if (options?.plainRef && text.length > 0) {
			nextSpans.push({ start, end: start + text.length, text });
		}
		if (options?.plainRefs) {
			for (const span of options.plainRefs) {
				const s = start + span.start;
				const e = start + span.end;
				if (s >= start && e <= start + text.length && e > s && nextLine.slice(s, e) === span.text) {
					nextSpans.push({ start: s, end: e, text: span.text });
				}
			}
		}
		const nextPasted: PastedBlobSpan[] = [];
		for (const span of this.pastedSpans) {
			if (span.end <= start) {
				nextPasted.push(span);
			} else if (span.start >= cursor) {
				nextPasted.push({ start: span.start + delta, end: span.end + delta, token: span.token, fullText: span.fullText });
			}
		}
		this.pastedSpans = nextPasted;
		nextSpans.sort((a, b) => a.start - b.start);
		this.plainRefs = nextSpans;
		Object.assign(this.reader, { line: nextLine, cursor: start + text.length });
		this.syncLiveMenu();
		if (this.shown) this.redraw();
	}

	public prependBlock(blockText: string, addedPlainRefs?: readonly PlainRefSpan[]): void {
		if (!blockText) return;
		const { line } = this.reader;
		const validAdded: PlainRefSpan[] = [];
		if (addedPlainRefs) {
			for (const span of addedPlainRefs) {
				if (
					span.start >= 0 &&
					span.end <= blockText.length &&
					span.end > span.start &&
					blockText.slice(span.start, span.end) === span.text
				) {
					validAdded.push({ start: span.start, end: span.end, text: span.text });
				}
			}
		}
		if (!line.trim()) {
			const nextLine = `${blockText}\n\n`;
			this.plainRefs = validAdded.sort((a, b) => a.start - b.start);
			Object.assign(this.reader, { line: nextLine, cursor: nextLine.length });
			this.syncLiveMenu();
			if (this.shown) this.redraw();
			return;
		}
		const leadingNewlines = line.match(/^\n+/)?.[0].length ?? 0;
		const trimmed = line.slice(leadingNewlines);
		const prefix = `${blockText}\n\n`;
		const nextLine = prefix + trimmed;
		const delta = prefix.length - leadingNewlines;
		const nextSpans: PlainRefSpan[] = [...validAdded];
		for (const span of this.plainRefs) {
			const start = span.start + delta;
			const end = span.end + delta;
			if (start >= prefix.length && end <= nextLine.length && end > start && nextLine.slice(start, end) === span.text) {
				nextSpans.push({ start, end, text: span.text });
			}
		}
		nextSpans.sort((a, b) => a.start - b.start);
		this.plainRefs = nextSpans;
		Object.assign(this.reader, { line: nextLine, cursor: nextLine.length });
		this.syncLiveMenu();
		if (this.shown) this.redraw();
	}

	private insertCompletion(choice: MenuCandidate, replaceBefore: number): void {
		const text = choice.insert;
		const isFile = Boolean(choice.isFile);
		const suffix = text.endsWith("/") ? "" : " ";
		if (isFile && text.length > 0) {
			for (let i = 0; i < text.length; i += 1) {
				const code = text.charCodeAt(i);
				if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return;
			}
			this.insert(text + suffix, replaceBefore, { plainRefs: [{ start: 0, end: text.length, text }] });
		} else {
			this.insert(text + suffix, replaceBefore);
		}
		if (!text.endsWith("/")) {
			this.liveMenu = null;
			this.menuDismissedWord = null;
		}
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
				this.redraw();
				return true;
			}
			start += row.length + 1;
		}
		return false;
	}

	public onEscape(handler: () => void): void {
		this.escape = handler;
	}

	public print(text: string): void {
		if (!this.shown) {
			this.output.write(`${text}\n`);
			return;
		}
		this.output.write(SYNC_BEGIN);
		this.erase();
		this.output.write(`${text}\n`);
		this.draw();
		this.output.write(SYNC_END);
	}

	public async withTerminal<T>(run: () => Promise<T>): Promise<T> {
		if (this.shown) {
			this.output.write(SYNC_BEGIN);
			this.erase();
			this.output.write(SYNC_END);
		}
		this.shown = false;
		this.suspended = true;
		this.inputGeneration += 1;
		this.clearInputTimers();
		this.decoder.reset();
		if (this.started) this.output.write("\x1b[?2004l");
		this.input.pause();
		this.input.off("data", this.onRawData);
		this.input.setRawMode(false);
		try {
			return await run();
		} finally {
			this.suspended = false;
			if (!this.closed) {
				this.inputGeneration += 1;
				this.clearInputTimers();
				this.decoder.reset();
				this.input.setRawMode(true);
				this.input.on("data", this.onRawData);
				this.input.resume();
				if (this.started) this.output.write("\x1b[?2004h");
				this.redraw();
			}
		}
	}

	public setSubpromptPicker(view: SubpromptPickerView | null): void {
		if (!view || view.choices.length === 0) {
			const hadPicker = this.subpromptPicker !== null;
			this.subpromptPicker = null;
			if (hadPicker && this.subprompt !== null) this.redraw();
			return;
		}
		const prevPath = this.subpromptPicker
			? this.subpromptPicker.choices[this.subpromptPicker.index]?.path ?? null
			: null;
		let index = 0;
		if (view.activePath !== null) {
			const activeIdx = view.choices.findIndex((item) => item.path === view.activePath);
			if (activeIdx !== -1) index = activeIdx;
		} else if (prevPath !== null) {
			const prevIdx = view.choices.findIndex((item) => item.path === prevPath);
			if (prevIdx !== -1) index = prevIdx;
		}
		this.subpromptPicker = { choices: view.choices.slice(), index };
		if (this.subprompt !== null) this.redraw();
	}

	public activeSubpromptChoice(): SubpromptPickerChoice | null {
		if (!this.subpromptPicker || this.subpromptPicker.choices.length === 0) return null;
		return this.subpromptPicker.choices[this.subpromptPicker.index] ?? null;
	}

	private syncLiveMenu(): void {
		if (this.subprompt !== null || this.overlayPicker !== null || !this.actions) {
			this.liveMenu = null;
			return;
		}
		const before = this.reader.line.slice(0, this.reader.cursor);
		let word: string | null = null;
		if (/^\/[^\s]*$/.test(before) && !this.reader.line.includes("\n")) {
			word = before;
		} else {
			const m = /(?:^|\s)(@[^\s]*)$/.exec(before);
			if (m?.[1]) word = m[1];
		}
		if (!word) {
			this.liveMenu = null;
			this.menuDismissedWord = null;
			return;
		}
		if (word === this.menuDismissedWord) {
			this.liveMenu = null;
			return;
		}
		this.menuDismissedWord = null;
		const isFile = word.startsWith("@");
		const raw = this.actions.complete(word);
		const choices = raw.map((c) => normalizeCandidate(c, isFile));
		if (choices.length === 0) {
			this.liveMenu = null;
			return;
		}
		const prevSelected = this.liveMenu?.choices[this.liveMenu.index]?.insert;
		const keptIdx = prevSelected ? choices.findIndex((c) => c.insert === prevSelected) : -1;
		this.liveMenu = { choices, word, index: keptIdx >= 0 ? keptIdx : 0, navigated: false };
	}

	private placeholderSpan(before: boolean): readonly [number, number] | null {
		const pos = this.reader.cursor;
		for (const match of this.reader.line.matchAll(PLACEHOLDER_RE)) {
			const start = match.index ?? 0;
			const end = start + match[0].length;
			if (before ? start < pos && pos <= end : start <= pos && pos < end) {
				return [start, end];
			}
		}
		return null;
	}

	private filteredOverlayItems(picker: ActiveOverlayPicker): readonly OverlayPickerItem[] {
		const q = picker.query.trim().toLowerCase();
		if (!q) return picker.items;
		return picker.items.filter((item) => {
			const hay = `${item.label} ${item.detail ?? ""} ${item.filterText ?? ""}`.toLowerCase();
			return hay.includes(q);
		});
	}

	private renderLiveMenuRows(columns: number): string[] {
		const menu = this.liveMenu;
		if (!menu || menu.choices.length === 0) return [];
		const total = menu.choices.length;
		const start = Math.max(0, Math.min(menu.index - Math.floor(MENU_MAX_ROWS / 2), total - MENU_MAX_ROWS));
		const visible = menu.choices.slice(start, start + MENU_MAX_ROWS);
		const labelW = Math.min(36, Math.max(12, ...menu.choices.map((c) => cellWidth(c.label) + 2)));
		const rows: string[] = [];
		for (let i = 0; i < visible.length; i += 1) {
			const item = visible[i]!;
			const sel = start + i === menu.index;
			const mark = sel ? styleText(" ▸ ", { fg: this.palette.accent, bold: true }) : "   ";
			const label = padCells(fitCells(item.label, labelW - 1), labelW);
			const labelStyled = styleText(label, { fg: sel ? this.palette.accent : this.palette.text, bold: sel });
			const descBudget = columns - labelW - 5;
			const desc = item.description && descBudget >= 10
				? styleText(fitCells(item.description, descBudget), { fg: sel ? this.palette.text : this.palette.dim })
				: "";
			rows.push(`${mark}${labelStyled}${desc}`);
		}
		rows.push(styleText(`   ${menu.index + 1}/${total} · ↑/↓ choose · Tab/Enter accept · Esc close`, { fg: this.palette.dim }));
		return rows;
	}

	private renderSubpromptPickerRows(columns: number): string[] {
		const sp = this.subpromptPicker;
		if (!sp || sp.choices.length === 0) return [];
		const total = sp.choices.length;
		const start = Math.max(0, Math.min(sp.index - Math.floor(MENU_MAX_ROWS / 2), total - MENU_MAX_ROWS));
		const visible = sp.choices.slice(start, start + MENU_MAX_ROWS);
		const rows: string[] = [];
		for (let i = 0; i < visible.length; i += 1) {
			const item = visible[i]!;
			const sel = start + i === sp.index;
			const mark = sel ? styleText(" ▸ ", { fg: this.palette.accent, bold: true }) : "   ";
			const ref = item.commandIndex > 0 ? `#${item.commandIndex} ` : "";
			const text = fitCells(`${ref}${terminalText(item.label).replace(/\n/g, " ")}`, Math.max(16, columns - 6));
			rows.push(`${mark}${styleText(text, { fg: sel ? this.palette.accent : this.palette.text, bold: sel })}`);
		}
		const active = sp.choices[sp.index]!;
		const action = active.kind === "directory" ? "open" : "preview";
		const hint = active.hint ?? `↑/↓ choose · Enter ${action} · Tab insert · Esc close`;
		rows.push(styleText(`   ${sp.index + 1}/${total} · ${fitCells(hint, Math.max(16, columns - 12))}`, { fg: this.palette.dim }));
		return rows;
	}

	private renderHelpRows(columns: number): string[] {
		const keyW = Math.max(...SHORTCUTS.map(([k]) => cellWidth(k))) + 2;
		const whatW = Math.max(...SHORTCUTS.map(([, w]) => cellWidth(w))) + 2;
		const cols = Math.max(1, Math.min(3, Math.floor((columns - 2) / (2 + keyW + whatW))));
		const rowCount = Math.ceil(SHORTCUTS.length / cols);
		const rows: string[] = [];
		for (let r = 0; r < rowCount; r += 1) {
			let line = "";
			for (let c = 0; c < cols; c += 1) {
				const idx = c * rowCount + r;
				const entry = SHORTCUTS[idx];
				if (!entry) continue;
				const [k, w] = entry;
				line += `  ${styleText(padCells(k, keyW), { fg: this.palette.accent, bold: true })}${styleText(padCells(w, whatW), { fg: this.palette.dim })}`;
			}
			rows.push(line);
		}
		rows.push(styleText("  Press ? or Esc to close shortcuts", { fg: this.palette.dim }));
		return rows;
	}

	private redraw(): void {
		if (this.closed || this.muted || this.suspended || this.selectionViewport) return;
		this.output.write(SYNC_BEGIN);
		this.draw();
		this.output.write(SYNC_END);
	}

	private draw(): void {
		if (this.shown) this.erase();
		const cols = this.columns;
		const rows: string[] = [];
		let cursorRow = 0;
		let cursorCol = 0;

		if (this.overlayPicker) {
			const picker = this.overlayPicker;
			const filtered = this.filteredOverlayItems(picker);
			if (picker.index >= filtered.length) picker.index = Math.max(0, filtered.length - 1);

			rows.push(formatColorRule(cols, false, this.palette));
			rows.push(`  ${styleText(picker.title, { fg: this.palette.text, bold: true })}`);
			const filterPrefix = `  ${styleText("⌕ ", { fg: this.palette.accent, bold: true })}`;
			const filterText = picker.query
				? styleText(fitCells(picker.query, Math.max(12, cols - 6)), { fg: this.palette.text })
				: styleText(picker.placeholder, { fg: this.palette.dim });
			cursorRow = rows.length;
			cursorCol = Math.min(cols - 1, 4 + cellWidth(picker.query));
			rows.push(`${filterPrefix}${filterText}`);
			rows.push(formatColorRule(cols, false, this.palette));

			if (filtered.length === 0) {
				const emptyMsg = picker.allowCustom && picker.query.trim()
					? `  Press Enter to use "${picker.query.trim()}"`
					: "  No matches";
				rows.push(styleText(emptyMsg, { fg: this.palette.dim }));
			} else {
				const start = Math.max(0, Math.min(picker.index - Math.floor(MENU_MAX_ROWS / 2), filtered.length - MENU_MAX_ROWS));
				const visible = filtered.slice(start, start + MENU_MAX_ROWS);
				const labelW = Math.min(40, Math.max(14, ...visible.map((it) => cellWidth(it.label) + 4)));
				for (let i = 0; i < visible.length; i += 1) {
					const it = visible[i]!;
					const sel = start + i === picker.index;
					const mark = sel ? styleText(" ▸ ", { fg: this.palette.accent, bold: true }) : "   ";
					const dot = it.active ? styleText("● ", { fg: this.palette.ok }) : "  ";
					const lbl = padCells(fitCells(it.label, labelW - 3), labelW - 2);
					const lblStyled = styleText(lbl, { fg: sel ? this.palette.accent : this.palette.text, bold: sel });
					const detailBudget = cols - labelW - 6;
					const det = it.detail && detailBudget >= 8
						? styleText(fitCells(it.detail, detailBudget), { fg: sel ? this.palette.text : this.palette.dim })
						: "";
					rows.push(`${mark}${dot}${lblStyled}${det}`);
				}
			}
			rows.push(styleText(`  ${filtered.length > 0 ? `${picker.index + 1}/${filtered.length} · ` : ""}${picker.hint}`, { fg: this.palette.dim }));
		} else {
			for (const line of this.aboveLines) rows.push(line);

			const text = this.reader.line;
			const isShell = this.subprompt === null && this.plainRefs.length === 0 && text.startsWith("!") && !text.startsWith(" ");
			const shellCount = isShell ? (text.startsWith("!!") ? 2 : 1) : 0;

			rows.push(formatColorRule(cols, isShell, this.palette));

			let displayText = text;
			let displayCursor = this.reader.cursor;
			let firstPrefix: string;
			let firstPrefixW: number;
			let contPrefix: string;
			let contPrefixW: number;

			if (this.subprompt !== null) {
				firstPrefix = styleText(this.subprompt, { fg: this.palette.accent, bold: true });
				firstPrefixW = cellWidth(this.subprompt);
				contPrefix = " ".repeat(firstPrefixW);
				contPrefixW = firstPrefixW;
				if (this.subpromptSecret) {
					displayText = "•".repeat(Array.from(text).length);
					displayCursor = Array.from(text.slice(0, this.reader.cursor)).length;
				}
			} else if (isShell) {
				const mark = `${"!".repeat(shellCount)} `;
				firstPrefix = styleText(mark, { fg: this.palette.shell, bold: true });
				firstPrefixW = mark.length;
				contPrefix = " ".repeat(firstPrefixW);
				contPrefixW = firstPrefixW;
				displayText = text.slice(shellCount);
				displayCursor = Math.max(0, this.reader.cursor - shellCount);
			} else {
				firstPrefix = styleText("› ", { fg: this.palette.accent, bold: true });
				firstPrefixW = 2;
				contPrefix = "  ";
				contPrefixW = 2;
			}

			const wrapped = wrapInputBuffer(
				displayText,
				displayCursor,
				firstPrefix,
				contPrefix,
				cols,
				firstPrefixW,
				contPrefixW,
			);
			const inputStartRow = rows.length;
			if (!text && this.subprompt === null) {
				const busy = this.actions?.isBusy?.() ?? false;
				const placeholder = busy
					? "Write to the model; it reads this before its next step"
					: "Ask anything · / commands · @ files · ? shortcuts";
				rows.push(`${firstPrefix}${styleText(fitCells(placeholder, Math.max(10, cols - firstPrefixW)), { fg: this.palette.dim })}`);
				cursorRow = inputStartRow;
				cursorCol = firstPrefixW;
			} else {
				for (const row of wrapped.rows) rows.push(row);
				cursorRow = inputStartRow + wrapped.cursorRow;
				cursorCol = wrapped.cursorCol;
			}

			rows.push(formatColorRule(cols, isShell, this.palette));

			if (this.subprompt !== null && this.subpromptPicker) {
				for (const r of this.renderSubpromptPickerRows(cols)) rows.push(r);
			} else if (this.liveMenu && this.liveMenu.choices.length > 0) {
				for (const r of this.renderLiveMenuRows(cols)) rows.push(r);
			} else if (this.showHelp) {
				for (const r of this.renderHelpRows(cols)) rows.push(r);
			} else if (this.flashMessage) {
				rows.push(`  ${styleText(fitCells(this.flashMessage, Math.max(16, cols - 3)), { fg: this.palette.warn })}`);
			} else if (this.footerLine) {
				rows.push(this.footerLine);
			}
		}

		const totalRows = rows.length;
		let buf = rows.join("\n");
		const up = totalRows - 1 - cursorRow;
		if (up > 0) buf += `\x1b[${up}A`;
		buf += `\x1b[${cursorCol + 1}G`;
		this.output.write(buf);
		this.drawnRows = totalRows;
		this.cursorRowOffset = cursorRow;
		this.shown = true;
	}

	private erase(): void {
		if (!this.shown || this.drawnRows === 0) return;
		const up = this.cursorRowOffset > 0 ? `\x1b[${this.cursorRowOffset}A` : "";
		this.output.write(`${up}\r\x1b[0J`);
		this.drawnRows = 0;
		this.cursorRowOffset = 0;
	}

	private handleOverlayKey(text: string | undefined, key: Key): void {
		const picker = this.overlayPicker;
		if (!picker) return;
		const filtered = this.filteredOverlayItems(picker);
		const selected = filtered[picker.index] ?? null;

		if (key.name === "escape" || (key.ctrl && key.name === "c")) {
			this.overlayPicker = null;
			this.redraw();
			picker.resolve({ kind: "cancelled" });
			return;
		}
		if (key.name === "up" || (key.ctrl && key.name === "p")) {
			if (filtered.length > 0) {
				picker.index = (picker.index - 1 + filtered.length) % filtered.length;
				this.redraw();
			}
			return;
		}
		if (key.name === "down" || (key.ctrl && key.name === "n")) {
			if (filtered.length > 0) {
				picker.index = (picker.index + 1) % filtered.length;
				this.redraw();
			}
			return;
		}
		if (key.name === "return") {
			this.overlayPicker = null;
			this.redraw();
			if (selected) {
				picker.resolve({ kind: "selected", item: selected });
			} else if (picker.allowCustom && picker.query.trim()) {
				picker.resolve({ kind: "custom", value: picker.query.trim() });
			} else {
				picker.resolve({ kind: "cancelled" });
			}
			return;
		}
		if (picker.onExtraKey) {
			const extra = picker.onExtraKey(key, selected, picker.query);
			if (extra) {
				if (extra.closeWith !== undefined) {
					this.overlayPicker = null;
					this.redraw();
					if (extra.closeWith === null) picker.resolve({ kind: "cancelled" });
					else picker.resolve({ kind: "custom", value: extra.closeWith });
					return;
				}
				if (extra.refreshItems) picker.items = extra.refreshItems;
				if (extra.title) picker.title = extra.title;
				picker.index = 0;
				this.redraw();
				return;
			}
		}
		if (key.name === "backspace") {
			if (picker.query.length > 0) {
				const chars = Array.from(picker.query);
				chars.pop();
				picker.query = chars.join("");
				picker.index = 0;
				this.redraw();
			}
			return;
		}
		if (text && !key.ctrl && !key.meta && text >= " ") {
			picker.query += text;
			picker.index = 0;
			this.redraw();
		}
	}

	private async openExternalDraftEditor(): Promise<void> {
		const editor = process.env["VISUAL"] || process.env["EDITOR"] || (process.platform === "win32" ? "notepad" : "vi");
		const dir = mkdtempSync(join(tmpdir(), "freehandts-draft-"));
		const draftFile = join(dir, "draft.md");
		try {
			writeFileSync(draftFile, this.reader.line, "utf8");
			await this.withTerminal(() => openTranscriptEditor(editor, draftFile));
			const updated = readFileSync(draftFile, "utf8").replace(/\n$/, "");
			this.plainRefs = [];
			Object.assign(this.reader, { line: updated, cursor: updated.length });
			this.syncLiveMenu();
			this.redraw();
		} catch (error) {
			this.flash(error instanceof Error ? error.message : String(error));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	private openHistorySearch(): void {
		if (this.history.length === 0) {
			this.flash("No sent history yet");
			return;
		}
		const items: OverlayPickerItem[] = [...this.history]
			.reverse()
			.map((entry, idx) => ({
				id: String(this.history.length - 1 - idx),
				label: entry.text.replace(/\s+/g, " ").trim(),
				detail: entry.text.includes("\n") ? `${entry.text.split("\n").length} lines` : undefined,
			}));
		void this.pickOverlay({
			title: "Search sent history",
			items,
			placeholder: "Type to search past messages…",
		}).then((res) => {
			if (res.kind !== "selected") return;
			const entry = this.history[Number(res.item.id)];
			if (!entry) return;
			this.plainRefs = entry.plainRefs.slice();
			Object.assign(this.reader, { line: entry.text, cursor: entry.text.length });
			this.syncLiveMenu();
			this.redraw();
		});
	}

	private clearInputTimers(): void {
		if (this.escFlushTimer) {
			clearTimeout(this.escFlushTimer);
			this.escFlushTimer = null;
		}
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
			this.burstTimer = null;
		}
		this.burstBuf = null;
	}

	private flushBurstBuffer(): void {
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
			this.burstTimer = null;
		}
		const buffered = this.burstBuf;
		this.burstBuf = null;
		if (!buffered || this.closed || this.suspended) return;
		const normalized = buffered.replace(/\r\n?/g, "\n");
		const nlIdx = normalized.indexOf("\n");
		const hasInternalNewline = nlIdx > 0 && nlIdx < normalized.length - 1;
		const nlCount = (normalized.match(/\n/g) ?? []).length;
		const hasControlChars = /[\x00-\x09\x0b-\x1f\x7f]/.test(normalized);
		const looksLikeSlashCommands = normalized.trimStart().startsWith("/");
		if (
			this.started &&
			this.subprompt === null &&
			this.overlayPicker === null &&
			!looksLikeSlashCommands &&
			!hasControlChars &&
			(nlCount >= 2 || hasInternalNewline)
		) {
			this.insertPastedPayload(normalized.replace(/\n$/, ""));
			return;
		}
		this.keyStream.write(buffered);
	}

	private expandPastedDraft(text: string, refs: readonly PlainRefSpan[]): DraftInput {
		const validSpans = this.pastedSpans
			.filter((span) => span.start >= 0 && span.end <= text.length && text.slice(span.start, span.end) === span.token)
			.sort((a, b) => a.start - b.start);
		if (validSpans.length === 0) {
			return { text, plainRefs: refs.slice() };
		}
		let out = "";
		let cursor = 0;
		const nextRefs: PlainRefSpan[] = [];
		const offsetAt = (pos: number, deltas: readonly { readonly end: number; readonly delta: number }[]): number => {
			let shift = 0;
			for (const d of deltas) {
				if (pos >= d.end) shift += d.delta;
			}
			return pos + shift;
		};
		const deltas: Array<{ readonly end: number; readonly delta: number }> = [];
		for (const span of validSpans) {
			if (span.start < cursor) continue;
			out += text.slice(cursor, span.start);
			out += span.fullText;
			deltas.push({ end: span.end, delta: span.fullText.length - span.token.length });
			cursor = span.end;
		}
		out += text.slice(cursor);
		for (const span of refs) {
			const start = offsetAt(span.start, deltas);
			const end = offsetAt(span.end, deltas);
			if (start >= 0 && end <= out.length && out.slice(start, end) === span.text) {
				nextRefs.push({ start, end, text: span.text });
			}
		}
		return { text: out, plainRefs: nextRefs };
	}

	private insertPastedPayload(rawText: string): void {
		const pastedText = terminalText(rawText);
		if (this.overlayPicker) {
			this.overlayPicker.query += pastedText.replace(/\n/g, " ");
			this.overlayPicker.index = 0;
			this.redraw();
			return;
		}
		if (this.subprompt !== null) {
			this.insert(pastedText.replace(/\n/g, " "));
			return;
		}
		let resolved = pastedText;
		try {
			resolved = this.actions?.paste(pastedText) ?? pastedText;
		} catch (error) {
			this.print(error instanceof Error ? error.message : String(error));
		}
		const lineCount = resolved.split("\n").length;
		if (resolved === pastedText && (lineCount > LARGE_PASTE_LINES || resolved.length > LARGE_PASTE_CHARS)) {
			const seq = ++this.pasteSeq;
			const token = lineCount > LARGE_PASTE_LINES
				? `[Pasted text #${seq} · ${lineCount} lines]`
				: `[Pasted text #${seq} · ${resolved.length} chars]`;
			const start = this.reader.cursor;
			this.insert(token);
			this.pastedSpans = [
				...this.pastedSpans,
				{ start, end: start + token.length, token, fullText: resolved },
			].sort((a, b) => a.start - b.start);
			return;
		}
		this.insert(resolved);
	}

	private submitCurrentLine(): void {
		this.liveMenu = null;
		this.showHelp = false;
		if (this.shown) {
			this.output.write(SYNC_BEGIN);
			this.erase();
			this.output.write(SYNC_END);
		}
		this.shown = false;
		this.muted = true;
		const expanded = this.subprompt === null
			? this.expandPastedDraft(this.reader.line, this.plainRefs)
			: { text: this.reader.line, plainRefs: [] };
		const submittedText = expanded.text;
		const submittedRefs = expanded.plainRefs;
		this.submitting = { text: submittedText, plainRefs: submittedRefs };
		if (this.subprompt === null) {
			if (submittedText.trim()) {
				const last = this.history.at(-1);
				if (last?.text === submittedText) {
					this.history[this.history.length - 1] = { text: submittedText, plainRefs: submittedRefs };
				} else {
					this.history.push({ text: submittedText, plainRefs: submittedRefs });
					if (this.history.length > 200) this.history.shift();
				}
			}
			this.historyIndex = this.history.length;
			this.historyDraft = { text: "", plainRefs: [] };
			this.pastedSpans = [];
		}
		this.plainRefs = [];
		try {
			this.reader.write("\r", { name: "return" });
		} finally {
			this.muted = false;
			this.submitting = null;
		}
		if (!this.closed) this.redraw();
	}

	private readonly onKey = (text: string | undefined, key: Key): void => {
		if (this.closed || this.suspended) return;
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
				const raw = this.pasted;
				this.pasted = null;
				this.insertPastedPayload(raw);
			} else {
				this.pasted += text ?? key.sequence ?? "";
			}
			return;
		}

		if (this.overlayPicker) {
			this.handleOverlayKey(text, key);
			return;
		}

		if (this.showHelp) {
			if (key.name === "escape" || text === "?") {
				this.showHelp = false;
				this.redraw();
				return;
			}
			this.showHelp = false;
		}

		if (text === "?" && !key.ctrl && !key.meta && this.subprompt === null && !this.reader.line) {
			this.showHelp = true;
			this.liveMenu = null;
			this.redraw();
			return;
		}

		if (key.ctrl && !key.meta && key.name === "l") {
			this.output.write("\x1b[2J\x1b[H");
			this.shown = false;
			this.drawnRows = 0;
			this.cursorRowOffset = 0;
			this.redraw();
			return;
		}

		if (key.ctrl && !key.meta && key.name === "r" && this.subprompt === null) {
			this.openHistorySearch();
			return;
		}

		if (key.ctrl && !key.meta && key.name === "g" && this.subprompt === null) {
			void this.openExternalDraftEditor();
			return;
		}

		if (
			((key.meta && !key.ctrl && !key.shift && key.name === "p") || key.sequence === "\x1b[112;3u") &&
			this.actions?.openModelPicker &&
			this.subprompt === null
		) {
			this.liveMenu = null;
			this.actions.openModelPicker();
			return;
		}

		if (this.liveMenu && this.liveMenu.choices.length > 0) {
			const menu = this.liveMenu;
			if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta) {
				menu.index = (menu.index + (key.name === "up" ? -1 : 1) + menu.choices.length) % menu.choices.length;
				menu.navigated = true;
				this.redraw();
				return;
			}
			if (key.name === "escape") {
				this.menuDismissedWord = menu.word;
				this.liveMenu = null;
				this.redraw();
				return;
			}
			if (key.name === "tab") {
				if (menu.choices.length === 1 || menu.navigated) {
					const chosen = menu.choices[menu.index]!;
					this.insertCompletion(chosen, menu.word.length);
				}
				this.redraw();
				return;
			}
			if (key.name === "return" && !key.meta && !key.ctrl && !key.shift) {
				const chosen = menu.choices[menu.index]!;
				if (chosen.isFile) {
					this.insertCompletion(chosen, menu.word.length);
					this.redraw();
					return;
				}
				if (menu.word === chosen.insert) {
					this.submitCurrentLine();
					return;
				}
				Object.assign(this.reader, { line: chosen.insert, cursor: chosen.insert.length });
				if (chosen.autoSubmit) {
					this.submitCurrentLine();
				} else {
					this.insert(" ");
				}
				return;
			}
		}

		if (key.name === "tab") {
			if (this.subprompt !== null) {
				if (!this.reader.line.trim() && this.subpromptPicker && this.subpromptPicker.choices.length > 0) {
					const active = this.subpromptPicker.choices[this.subpromptPicker.index]!;
					const cmd = active.tabCommand ?? (active.commandIndex > 0 ? `i ${active.commandIndex}` : "i");
					Object.assign(this.reader, { line: cmd, cursor: cmd.length });
					this.submitCurrentLine();
				}
				return;
			}
			this.menuDismissedWord = null;
			this.syncLiveMenu();
			if (this.liveMenu) {
				if (this.liveMenu.choices.length === 1) {
					this.insertCompletion(this.liveMenu.choices[0]!, this.liveMenu.word.length);
				}
				this.redraw();
			}
			return;
		}

		if (key.name === "v" && key.ctrl && this.actions) {
			if (this.subprompt !== null) return;
			try { this.insert(this.actions.clipboard()); }
			catch (error) { this.flash(error instanceof Error ? error.message : String(error)); }
			return;
		}

		if (
			((key.name === "up" && key.meta && !key.ctrl) || key.sequence === "\x1b[1;3A") &&
			this.actions &&
			this.subprompt === null
		) {
			if (this.actions.editPending) {
				const loaded = this.actions.editPending({ text: this.reader.line, plainRefs: this.plainRefs.slice() });
				if (loaded !== null) {
					this.replaceDraft(loaded);
					return;
				}
			}
			if (!this.reader.line) {
				const withdrawn = this.actions.withdraw();
				if (withdrawn !== null) {
					if (typeof withdrawn === "string") this.insert(withdrawn);
					else this.insert(withdrawn.text, 0, { plainRefs: withdrawn.plainRefs });
					return;
				}
			}
		}

		if (
			key.name === "up" &&
			!key.meta &&
			!key.ctrl &&
			!this.reader.line &&
			this.actions &&
			this.subprompt === null
		) {
			const withdrawn = this.actions.withdraw();
			if (withdrawn !== null) {
				if (typeof withdrawn === "string") this.insert(withdrawn);
				else this.insert(withdrawn.text, 0, { plainRefs: withdrawn.plainRefs });
				return;
			}
		}

		if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta) {
			if (this.subprompt !== null) {
				const sp = this.subpromptPicker;
				if (sp && sp.choices.length > 0) {
					const next = (sp.index + (key.name === "up" ? -1 : 1) + sp.choices.length) % sp.choices.length;
					if (next !== sp.index) {
						sp.index = next;
						this.redraw();
					}
				}
				return;
			}
			if (this.moveLine(key.name === "up")) return;
			if (this.history.length) {
				if (this.historyIndex === this.history.length) {
					this.historyDraft = { text: this.reader.line, plainRefs: this.plainRefs.slice() };
				}
				this.historyIndex = Math.max(0, Math.min(this.history.length, this.historyIndex + (key.name === "up" ? -1 : 1)));
				const entry = this.history[this.historyIndex] ?? this.historyDraft;
				this.plainRefs = entry.plainRefs.slice();
				Object.assign(this.reader, { line: entry.text, cursor: entry.text.length });
				this.syncLiveMenu();
				this.redraw();
				return;
			}
		}

		if (key.name === "escape") {
			if (this.subprompt === null && this.actions?.cancelEditPending) {
				const restored = this.actions.cancelEditPending();
				if (restored !== null) {
					this.lastEscMs = 0;
					this.replaceDraft(restored);
					this.flash("Edit cancelled · draft restored");
					return;
				}
			}
			const now = Date.now();
			const isDoubleEsc = now - this.lastEscMs < 500;
			this.lastEscMs = now;
			if (this.subprompt === null && isDoubleEsc && !(this.actions?.isBusy?.() ?? false)) {
				this.lastEscMs = 0;
				if (this.reader.line) {
					this.history.push({ text: this.reader.line, plainRefs: this.plainRefs.slice() });
					this.historyIndex = this.history.length;
					this.plainRefs = [];
					Object.assign(this.reader, { line: "", cursor: 0 });
					this.liveMenu = null;
					this.flash("Cleared input (↑ restores it)");
					return;
				}
				if (this.actions?.openRewindPicker) {
					this.actions.openRewindPicker();
					return;
				}
			}
			this.escape?.();
			return;
		}

		if (
			((key.ctrl && !key.meta && !key.shift && key.name === "o") || key.sequence === "\x1b[111;5u") &&
			this.actions?.toggleToolOutput
		) {
			if (this.subprompt === null) {
				this.liveMenu = null;
				this.actions.toggleToolOutput();
			}
			return;
		}

		if (
			((key.meta && !key.ctrl && !key.shift && key.name === "q") || key.sequence === "\x1b[113;3u") &&
			this.actions?.openQuote
		) {
			if (this.subprompt === null) {
				this.liveMenu = null;
				this.actions.openQuote();
			}
			return;
		}

		if (
			((key.meta && !key.ctrl && !key.shift && key.name === "s") || key.sequence === "\x1b[115;3u") &&
			this.actions?.openSelect
		) {
			if (this.subprompt === null) {
				this.liveMenu = null;
				this.actions.openSelect();
			}
			return;
		}

		if (key.name === "enter" && followsReturn) return;
		if (
			key.sequence === "\x1b[13;2u" ||
			key.sequence === "\x1b[27;2;13~" ||
			key.sequence === "\x1b[13;3u" ||
			key.sequence === "\x1b[27;3;13~" ||
			key.name === "enter" ||
			(key.name === "return" && (key.meta || key.shift))
		) {
			if (this.subprompt === null) this.insert("\n");
			return;
		}

		if ((key.sequence === "\x1b[13;5u" || key.sequence === "\x1b[27;5;13~") && this.actions) {
			if (this.subprompt !== null) return;
			const expanded = this.expandPastedDraft(this.reader.line, this.plainRefs);
			if (expanded.text.trim()) {
				this.actions.queueNext(expanded.text, expanded.plainRefs);
				this.plainRefs = [];
				this.pastedSpans = [];
				this.liveMenu = null;
				Object.assign(this.reader, { line: "", cursor: 0 });
				this.redraw();
			}
			return;
		}

		if (key.name === "return" && !key.meta && !key.ctrl) {
			if (this.subprompt !== null && !this.reader.line.trim() && this.subpromptPicker && this.subpromptPicker.choices.length > 0) {
				const active = this.subpromptPicker.choices[this.subpromptPicker.index]!;
				const cmd = active.enterCommand ?? (active.commandIndex > 0 ? String(active.commandIndex) : "p");
				Object.assign(this.reader, { line: cmd, cursor: cmd.length });
			}
			this.submitCurrentLine();
			return;
		}

		if (key.name === "backspace" || key.name === "delete") {
			const span = this.placeholderSpan(key.name === "backspace");
			if (span) {
				const [start, end] = span;
				const prev = this.reader.line;
				const next = prev.slice(0, start) + prev.slice(end);
				this.plainRefs = rebaseSpans(this.plainRefs, prev, next, start);
				this.pastedSpans = rebasePastedSpans(this.pastedSpans, prev, next, start);
				Object.assign(this.reader, { line: next, cursor: start });
				this.syncLiveMenu();
				this.redraw();
				return;
			}
		}

		const prevLine = this.reader.line;
		const prevCursor = this.reader.cursor;
		this.reader.write(text, key);
		if (this.reader.line !== prevLine) {
			if (this.plainRefs.length > 0) {
				this.plainRefs = rebaseSpans(this.plainRefs, prevLine, this.reader.line, this.reader.cursor);
			}
			if (this.pastedSpans.length > 0) {
				this.pastedSpans = rebasePastedSpans(this.pastedSpans, prevLine, this.reader.line, this.reader.cursor);
			}
		}
		if (this.reader.line !== prevLine || this.reader.cursor !== prevCursor) {
			this.syncLiveMenu();
			this.redraw();
		}
	};

	private readonly onRawData = (chunk: Buffer | string): void => {
		if (this.closed || this.suspended) return;
		if (this.escFlushTimer) {
			clearTimeout(this.escFlushTimer);
			this.escFlushTimer = null;
		}
		const gen = this.inputGeneration;
		const events = this.decoder.push(chunk);
		for (const event of events) {
			if (this.closed || this.suspended || gen !== this.inputGeneration) return;
			if (event.kind === "reply_dropped") continue;
			if (this.selectionViewport) {
				this.handleSelectionViewportEvent(event);
				continue;
			}
			if (event.kind === "paste") {
				this.flushBurstBuffer();
				this.insertPastedPayload(event.text);
				continue;
			}
			if (event.kind === "key") {
				if (isMouseEscapeSequence(event.raw)) continue;
				this.flushBurstBuffer();
				this.keyStream.write(event.raw);
				continue;
			}
			const chunkText = event.text;
			const canBurst =
				this.started &&
				this.subprompt === null &&
				this.overlayPicker === null &&
				!this.decoder.isInBracketedPaste;
			if (canBurst) {
				const hasBreak = chunkText.includes("\r") || chunkText.includes("\n");
				const startsSlash = this.burstBuf === null && (this.reader.line + chunkText).trimStart().startsWith("/");
				if (this.burstBuf !== null || (hasBreak && !startsSlash)) {
					this.burstBuf = (this.burstBuf ?? "") + chunkText;
					if (this.burstTimer) clearTimeout(this.burstTimer);
					this.burstTimer = setTimeout(() => {
						this.burstTimer = null;
						if (gen === this.inputGeneration) this.flushBurstBuffer();
					}, PASTE_BURST_FLUSH_MS);
					continue;
				}
			}
			this.keyStream.write(chunkText);
		}
		if (this.decoder.hasPendingBareEsc() && !this.closed && !this.suspended && gen === this.inputGeneration) {
			this.escFlushTimer = setTimeout(() => {
				this.escFlushTimer = null;
				if (this.closed || this.suspended || gen !== this.inputGeneration) return;
				const bare = this.decoder.flushBareEsc();
				if (bare && bare.kind === "key") {
					if (this.selectionViewport) {
						this.handleSelectionViewportEvent(bare);
					} else {
						this.flushBurstBuffer();
						this.keyStream.write(bare.raw);
					}
				}
			}, BARE_ESC_FLUSH_MS);
		}
	};

	private readonly onResize = (): void => {
		if (this.selectionViewport) {
			const vp = this.selectionViewport;
			vp.rows = layoutSelectableEntries(vp.entries, this.columns, this.palette);
			const contentHeight = Math.max(1, this.rows - 2);
			vp.scrollTop = Math.max(0, Math.min(vp.scrollTop, Math.max(0, vp.rows.length - contentHeight)));
			vp.selection = null;
			vp.dragging = false;
			vp.hasDragged = false;
			this.renderSelectionViewport();
			return;
		}
		if (this.shown) this.redraw();
	};

	private readonly onEnd = (): void => {
		if (this.selectionViewport) {
			this.closeSelectionViewport(false);
		}
		this.flushBurstBuffer();
		this.reader.close();
	};

	private readonly onClose = (): void => {
		if (this.flashTimer) clearTimeout(this.flashTimer);
		if (this.selectionViewport) {
			this.closeSelectionViewport(false);
		}
		if (this.overlayPicker) {
			const p = this.overlayPicker;
			this.overlayPicker = null;
			p.resolve({ kind: "cancelled" });
		}
		if (this.shown) this.erase();
		this.inputGeneration += 1;
		this.clearInputTimers();
		this.decoder.reset();
		if (this.started) this.output.write("\x1b[?2004l");
		this.closed = true;
		this.shown = false;
		this.input.off("data", this.onRawData);
		this.keyStream.off("keypress", this.onKey);
		this.keyStream.end();
		this.input.off("end", this.onEnd);
		this.output.off("resize", this.onResize);
		this.input.setRawMode(this.wasRaw);
		this.input.pause();
	};
}
