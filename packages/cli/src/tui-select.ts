import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	isJsonObject,
	readOutputWithMiddleCap,
	withoutContextPrefix,
	type JsonObject,
} from "@freehandts/core";
import {
	ANSI_RESET,
	cellWidth,
	charWidth,
	fitCells,
	isCombiningCodePoint,
	padCells,
	styleText,
	type TuiPalette,
} from "./tui-style.js";
import {
	extractToolCommand,
	extractToolDescription,
	type ActiveToolExecution,
} from "./tui-tools.js";
import { stripVTControlCharacters } from "node:util";

const MAX_SELECT_ENTRIES = 400;
const MAX_SELECT_CHARS = 300_000;
const MAX_TOOL_OUTPUT_CHARS = 24_000;
const MAX_VISUAL_ROWS = 8_000;
const TAB_WIDTH = 4;

export type SelectableEntryKind = "user" | "assistant" | "tool_command" | "tool_output";

export interface SelectableEntry {
	readonly kind: SelectableEntryKind;
	readonly text: string;
	readonly label?: string;
}

export interface VisualSegment {
	readonly text: string;
	readonly displayText: string;
	readonly colStart: number;
	readonly colEnd: number;
	readonly width: number;
	readonly sourceStart: number;
	readonly sourceEnd: number;
}

export interface SelectionVisualRow {
	readonly rowIndex: number;
	readonly logicalLineId: number;
	readonly entryIndex: number;
	readonly kind: SelectableEntryKind | "separator";
	readonly sourceLine: string;
	readonly gutterText: string;
	readonly gutterAnsi: string;
	readonly gutterWidth: number;
	readonly segments: readonly VisualSegment[];
	readonly softWrapNext: boolean;
}

export interface SelectionPoint {
	readonly row: number;
	readonly col: number;
}

export interface SelectionRange {
	readonly anchor: SelectionPoint;
	readonly focus: SelectionPoint;
}

export type ParsedMouseEvent =
	| { readonly kind: "press"; readonly button: number; readonly col: number; readonly row: number }
	| { readonly kind: "drag"; readonly button: number; readonly col: number; readonly row: number }
	| { readonly kind: "release"; readonly button: number; readonly col: number; readonly row: number }
	| { readonly kind: "wheel"; readonly delta: -1 | 1; readonly col: number; readonly row: number };

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;

function sanitizeSource(text: string): string {
	return stripVTControlCharacters(text.replace(/\r\n?/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function parseMouseSequence(seq: string): ParsedMouseEvent | null {
	const sgr = SGR_MOUSE_RE.exec(seq);
	if (sgr) {
		const code = Number(sgr[1]);
		const col = Math.max(0, Number(sgr[2]) - 1);
		const row = Math.max(0, Number(sgr[3]) - 1);
		const isRelease = sgr[4] === "m";
		if ((code & 64) !== 0) {
			const dir = (code & 3) === 0 ? -1 : (code & 3) === 1 ? 1 : null;
			return dir ? { kind: "wheel", delta: dir, col, row } : null;
		}
		const button = code & 3;
		if (isRelease) {
			return { kind: "release", button, col, row };
		}
		if ((code & 32) !== 0) {
			return { kind: "drag", button, col, row };
		}
		return { kind: "press", button, col, row };
	}
	// Legacy X10 mouse sequence: ESC [ M Cb Cx Cy (each byte +32).
	if (seq.length === 6 && seq.startsWith("\x1b[M")) {
		const cb = seq.charCodeAt(3) - 32;
		const col = Math.max(0, seq.charCodeAt(4) - 33);
		const row = Math.max(0, seq.charCodeAt(5) - 33);
		if (cb < 0) return null;
		if ((cb & 64) !== 0) {
			const dir = (cb & 3) === 0 ? -1 : (cb & 3) === 1 ? 1 : null;
			return dir ? { kind: "wheel", delta: dir, col, row } : null;
		}
		const button = cb & 3;
		if (button === 3) {
			return { kind: "release", button: 0, col, row };
		}
		if ((cb & 32) !== 0) {
			return { kind: "drag", button, col, row };
		}
		return { kind: "press", button, col, row };
	}
	return null;
}

export function isMouseEscapeSequence(seq: string): boolean {
	return SGR_MOUSE_RE.test(seq) || (seq.length === 6 && seq.startsWith("\x1b[M"));
}

interface SourceCluster {
	readonly text: string;
	readonly sourceStart: number;
	readonly sourceEnd: number;
	readonly isWhitespace: boolean;
	readonly isTab: boolean;
}

function splitClusters(line: string): SourceCluster[] {
	const clusters: SourceCluster[] = [];
	let i = 0;
	while (i < line.length) {
		const start = i;
		const cp = line.codePointAt(i);
		if (cp === undefined) break;
		i += cp > 0xffff ? 2 : 1;
		// Keep combining marks, variation selectors, and ZWJ sequences attached to the base glyph.
		while (i < line.length) {
			const nextCp = line.codePointAt(i);
			if (nextCp === undefined) break;
			if (nextCp === 0x200d) {
				i += 1;
				const joined = line.codePointAt(i);
				if (joined !== undefined) {
					i += joined > 0xffff ? 2 : 1;
				}
				continue;
			}
			if (isCombiningCodePoint(nextCp)) {
				i += nextCp > 0xffff ? 2 : 1;
				continue;
			}
			break;
		}
		const text = line.slice(start, i);
		clusters.push({
			text,
			sourceStart: start,
			sourceEnd: i,
			isWhitespace: text === " " || text === "\t",
			isTab: text === "\t",
		});
	}
	return clusters;
}

function clusterWidth(cluster: SourceCluster, contentCol: number): { readonly width: number; readonly displayText: string } {
	if (cluster.isTab) {
		const w = TAB_WIDTH - (contentCol % TAB_WIDTH);
		return { width: w, displayText: " ".repeat(w) };
	}
	const w = Math.max(1, charWidth(cluster.text));
	return { width: w, displayText: cluster.text };
}

interface WrappedSlice {
	readonly segments: VisualSegment[];
	readonly softWrapNext: boolean;
}

function wrapSourceLine(line: string, gutterWidth: number, contentWidth: number): WrappedSlice[] {
	const maxW = Math.max(4, contentWidth);
	if (!line) {
		return [{ segments: [], softWrapNext: false }];
	}
	const clusters = splitClusters(line);
	const slices: WrappedSlice[] = [];
	let rowSegs: VisualSegment[] = [];
	let usedW = 0;

	const pushRow = (softWrapNext: boolean) => {
		slices.push({ segments: rowSegs, softWrapNext });
		rowSegs = [];
		usedW = 0;
	};

	let idx = 0;
	while (idx < clusters.length) {
		const cl = clusters[idx]!;
		// Preserve leading whitespace at row start when this is the first visual row (indent!),
		// or keep spaces within the row; drop a single wrap-boundary space right after a soft wrap.
		if (usedW === 0 && slices.length > 0 && cl.isWhitespace) {
			idx += 1;
			continue;
		}

		// Group contiguous non-whitespace ASCII/Latin word so normal words wrap cleanly at spaces.
		if (!cl.isWhitespace) {
			const firstW = clusterWidth(cl, usedW).width;
			if (firstW === 1) {
				let wordEnd = idx + 1;
				let wordW = firstW;
				while (wordEnd < clusters.length && !clusters[wordEnd]!.isWhitespace) {
					const nextW = clusterWidth(clusters[wordEnd]!, usedW + wordW).width;
					if (nextW > 1) break;
					wordW += nextW;
					wordEnd += 1;
				}
				// If the word fits on a fresh row but not on the remainder of the current row, wrap before it,
				// unless the current row only holds leading indentation (never split indent onto an empty row).
				const hasRowContent = rowSegs.some((seg) => seg.text !== " " && seg.text !== "\t");
				if (hasRowContent && usedW + wordW > maxW && wordW <= maxW) {
					// Trim trailing whitespace segments from the visual row we are ending (source offsets stay exact!).
					while (rowSegs.length > 0 && (rowSegs.at(-1)!.text === " " || rowSegs.at(-1)!.text === "\t")) {
						rowSegs.pop();
					}
					pushRow(true);
					continue;
				}
				// Emit word clusters one by one (breaking mid-word if the single word exceeds maxW).
				while (idx < wordEnd) {
					const item = clusters[idx]!;
					const { width, displayText } = clusterWidth(item, usedW);
					if (usedW > 0 && usedW + width > maxW) {
						pushRow(true);
					}
					rowSegs.push({
						text: item.text,
						displayText,
						colStart: gutterWidth + usedW,
						colEnd: gutterWidth + usedW + width,
						width,
						sourceStart: item.sourceStart,
						sourceEnd: item.sourceEnd,
					});
					usedW += width;
					idx += 1;
				}
				continue;
			}
		}

		const { width, displayText } = clusterWidth(cl, usedW);
		if (usedW > 0 && usedW + width > maxW) {
			if (cl.isWhitespace) {
				// Wrap right at this whitespace boundary without drawing a stray space.
				pushRow(true);
				idx += 1;
				continue;
			}
			pushRow(true);
		}
		const measured = clusterWidth(cl, usedW);
		rowSegs.push({
			text: cl.text,
			displayText: measured.displayText,
			colStart: gutterWidth + usedW,
			colEnd: gutterWidth + usedW + measured.width,
			width: measured.width,
			sourceStart: cl.sourceStart,
			sourceEnd: cl.sourceEnd,
		});
		usedW += measured.width;
		idx += 1;
	}

	if (rowSegs.length > 0 || slices.length === 0) {
		pushRow(false);
	}
	return slices;
}

function gutterForEntry(
	kind: SelectableEntryKind,
	isFirstLineOfEntry: boolean,
	isFirstVisualRowOfLine: boolean,
	palette: TuiPalette,
): { readonly text: string; readonly ansi: string; readonly width: number } {
	if (kind === "user") {
		if (isFirstLineOfEntry && isFirstVisualRowOfLine) {
			return { text: " › ", ansi: styleText(" › ", { fg: palette.accent, bold: true }), width: 3 };
		}
		return { text: "   ", ansi: "   ", width: 3 };
	}
	if (kind === "assistant") {
		if (isFirstLineOfEntry && isFirstVisualRowOfLine) {
			return { text: " ● ", ansi: styleText(" ● ", { fg: palette.accent }), width: 3 };
		}
		return { text: "   ", ansi: "   ", width: 3 };
	}
	if (kind === "tool_command") {
		if (isFirstLineOfEntry && isFirstVisualRowOfLine) {
			return {
				text: " ├─ $ ",
				ansi: `${styleText(" ├─ ", { fg: palette.rule })}${styleText("$ ", { fg: palette.shell, bold: true })}`,
				width: 6,
			};
		}
		return {
			text: " │    ",
			ansi: styleText(" │    ", { fg: palette.rule }),
			width: 6,
		};
	}
	return {
		text: " │    ",
		ansi: styleText(" │    ", { fg: palette.rule }),
		width: 6,
	};
}

export function layoutSelectableEntries(
	entries: readonly SelectableEntry[],
	columns: number,
	palette: TuiPalette,
): SelectionVisualRow[] {
	const width = Math.max(20, columns);
	const rows: SelectionVisualRow[] = [];
	let logicalLineId = 0;

	for (let entryIdx = 0; entryIdx < entries.length; entryIdx += 1) {
		const entry = entries[entryIdx]!;
		const clean = sanitizeSource(entry.text);
		const lines = clean.split("\n");
		if (entryIdx > 0) {
			const sepId = logicalLineId++;
			rows.push({
				rowIndex: rows.length,
				logicalLineId: sepId,
				entryIndex: entryIdx,
				kind: "separator",
				sourceLine: "",
				gutterText: "",
				gutterAnsi: "",
				gutterWidth: 0,
				segments: [],
				softWrapNext: false,
			});
		}

		for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
			const line = lines[lineIdx]!;
			const lineId = logicalLineId++;
			const sampleGutter = gutterForEntry(entry.kind, lineIdx === 0, true, palette);
			const contentWidth = Math.max(8, width - sampleGutter.width);
			const wrapped = wrapSourceLine(line, sampleGutter.width, contentWidth);
			for (let w = 0; w < wrapped.length; w += 1) {
				const slice = wrapped[w]!;
				const gutter = gutterForEntry(entry.kind, lineIdx === 0, w === 0, palette);
				rows.push({
					rowIndex: rows.length,
					logicalLineId: lineId,
					entryIndex: entryIdx,
					kind: entry.kind,
					sourceLine: line,
					gutterText: gutter.text,
					gutterAnsi: gutter.ansi,
					gutterWidth: gutter.width,
					segments: slice.segments,
					softWrapNext: slice.softWrapNext,
				});
			}
		}
	}

	if (rows.length > MAX_VISUAL_ROWS) {
		const trimmed = rows.slice(-MAX_VISUAL_ROWS);
		return trimmed.map((row, idx) => ({ ...row, rowIndex: idx }));
	}
	return rows;
}

export function normalizeSelectionRange(
	range: SelectionRange,
	rowCount: number,
): { readonly start: SelectionPoint; readonly end: SelectionPoint } | null {
	if (rowCount <= 0) return null;
	const clampRow = (r: number) => Math.max(0, Math.min(rowCount - 1, r));
	const a: SelectionPoint = { row: clampRow(range.anchor.row), col: Math.max(0, range.anchor.col) };
	const b: SelectionPoint = { row: clampRow(range.focus.row), col: Math.max(0, range.focus.col) };
	if (a.row > b.row || (a.row === b.row && a.col > b.col)) {
		return { start: b, end: a };
	}
	return { start: a, end: b };
}

function rowSelectionBounds(
	row: SelectionVisualRow,
	start: SelectionPoint,
	end: SelectionPoint,
): { readonly colStart: number; readonly colEnd: number } | null {
	if (row.rowIndex < start.row || row.rowIndex > end.row) return null;
	const colStart = row.rowIndex === start.row ? Math.max(start.col, row.gutterWidth) : row.gutterWidth;
	const colEnd = row.rowIndex === end.row ? end.col : Number.POSITIVE_INFINITY;
	if (colEnd < row.gutterWidth) return null;
	if (colStart > colEnd) return null;
	return { colStart, colEnd };
}

function segmentIsSelected(seg: VisualSegment, colStart: number, colEnd: number): boolean {
	// Inclusive end cell and whole-glyph coverage for wide characters (CJK/emoji).
	return seg.colEnd > colStart && seg.colStart <= colEnd;
}

export function extractSelectedText(
	rows: readonly SelectionVisualRow[],
	range: SelectionRange | null,
): string {
	if (!range || rows.length === 0) return "";
	const norm = normalizeSelectionRange(range, rows.length);
	if (!norm) return "";
	const { start, end } = norm;

	interface LogicalSpan {
		readonly sourceLine: string;
		readonly isSeparator: boolean;
		readonly isEmptySource: boolean;
		minOffset: number;
		maxOffset: number;
		hasSelectedSeg: boolean;
		touchedFullRow: boolean;
	}

	const spansByLine = new Map<number, LogicalSpan>();
	const order: number[] = [];

	for (let r = start.row; r <= end.row; r += 1) {
		const row = rows[r]!;
		const bounds = rowSelectionBounds(row, start, end);
		let span = spansByLine.get(row.logicalLineId);
		if (!span) {
			span = {
				sourceLine: row.sourceLine,
				isSeparator: row.kind === "separator",
				isEmptySource: row.sourceLine.length === 0,
				minOffset: Number.POSITIVE_INFINITY,
				maxOffset: -1,
				hasSelectedSeg: false,
				touchedFullRow: false,
			};
			spansByLine.set(row.logicalLineId, span);
			order.push(row.logicalLineId);
		}
		if (r > start.row && r < end.row) {
			span.touchedFullRow = true;
		}
		if (!bounds) continue;
		for (const seg of row.segments) {
			if (segmentIsSelected(seg, bounds.colStart, bounds.colEnd)) {
				span.hasSelectedSeg = true;
				if (seg.sourceStart < span.minOffset) span.minOffset = seg.sourceStart;
				if (seg.sourceEnd > span.maxOffset) span.maxOffset = seg.sourceEnd;
			}
		}
	}

	// Build lines: keep blank lines strictly between the first and last non-empty selected logical lines.
	const pieces: Array<{ readonly text: string; readonly hasContent: boolean }> = [];
	for (const lineId of order) {
		const span = spansByLine.get(lineId)!;
		if (span.hasSelectedSeg && span.maxOffset >= span.minOffset) {
			pieces.push({
				text: span.sourceLine.slice(span.minOffset, span.maxOffset),
				hasContent: true,
			});
		} else if ((span.isEmptySource || span.isSeparator) && span.touchedFullRow) {
			pieces.push({ text: "", hasContent: false });
		}
	}

	// Trim leading/trailing empty separator rows outside selected content.
	while (pieces.length > 0 && !pieces[0]!.hasContent) pieces.shift();
	while (pieces.length > 0 && !pieces.at(-1)!.hasContent) pieces.pop();
	return pieces.map((p) => p.text).join("\n");
}

const WORD_CHAR_RE = /[\w./~:@%+=-]/;

export function selectWordAtPoint(
	rows: readonly SelectionVisualRow[],
	point: SelectionPoint,
): SelectionRange | null {
	const row = rows[point.row];
	if (!row || row.segments.length === 0) return null;
	const hitIdx = row.segments.findIndex((seg) => point.col >= seg.colStart && point.col < seg.colEnd);
	if (hitIdx < 0) return null;
	const hit = row.segments[hitIdx]!;
	if (hit.text === " " || hit.text === "\t") return null;

	const isWord = (s: VisualSegment) => WORD_CHAR_RE.test(s.text);
	const isWide = (s: VisualSegment) => s.width >= 2;
	const match = isWord(hit) ? isWord : isWide(hit) ? isWide : null;
	if (!match) {
		return {
			anchor: { row: row.rowIndex, col: hit.colStart },
			focus: { row: row.rowIndex, col: hit.colEnd - 1 },
		};
	}
	let lo = hitIdx;
	while (lo > 0 && match(row.segments[lo - 1]!)) lo -= 1;
	let hi = hitIdx;
	while (hi + 1 < row.segments.length && match(row.segments[hi + 1]!)) hi += 1;
	return {
		anchor: { row: row.rowIndex, col: row.segments[lo]!.colStart },
		focus: { row: row.rowIndex, col: row.segments[hi]!.colEnd - 1 },
	};
}

export interface SelectionViewportRenderState {
	readonly title: string;
	readonly rows: readonly SelectionVisualRow[];
	readonly scrollTop: number;
	readonly columns: number;
	readonly height: number;
	readonly selection: SelectionRange | null;
	readonly statusMessage: string;
	readonly palette: TuiPalette;
}

function rowForeground(kind: SelectionVisualRow["kind"], palette: TuiPalette): { readonly fg: string; readonly bold?: boolean } {
	switch (kind) {
		case "user":
			return { fg: palette.text, bold: true };
		case "tool_command":
			return { fg: palette.code };
		case "tool_output":
			return { fg: palette.dim };
		case "assistant":
		case "separator":
			return { fg: palette.text };
	}
}

export function renderSelectionViewportFrame(state: SelectionViewportRenderState): string {
	const cols = Math.max(40, state.columns);
	const height = Math.max(6, state.height);
	const contentHeight = Math.max(1, height - 2);
	const maxScroll = Math.max(0, state.rows.length - contentHeight);
	const scrollTop = Math.max(0, Math.min(state.scrollTop, maxScroll));
	const norm = state.selection ? normalizeSelectionRange(state.selection, state.rows.length) : null;

	const total = state.rows.length;
	const firstShown = total === 0 ? 0 : scrollTop + 1;
	const lastShown = Math.min(total, scrollTop + contentHeight);
	const posTag = total === 0 ? "0/0" : `${firstShown}-${lastShown}/${total}`;
	const headerLeft = fitCells(` ${state.title} · drag to copy · wheel/↑↓ scroll · Esc exit`, Math.max(12, cols - posTag.length - 3));
	const headerPad = Math.max(1, cols - cellWidth(headerLeft) - posTag.length - 1);
	const headerLine = styleText(`${headerLeft}${" ".repeat(headerPad)}${posTag} `, {
		fg: state.palette.text,
		bg: state.palette.band,
		bold: true,
	});

	const lines: string[] = [headerLine];
	for (let r = 0; r < contentHeight; r += 1) {
		const row = state.rows[scrollTop + r];
		if (!row) {
			lines.push("");
			continue;
		}
		const bounds = norm ? rowSelectionBounds(row, norm.start, norm.end) : null;
		const baseStyle = rowForeground(row.kind, state.palette);
		let body = "";
		let run = "";
		let runSelected = false;
		const flush = () => {
			if (!run) return;
			if (runSelected) {
				body += `\x1b[7m${run}${ANSI_RESET}`;
			} else {
				body += styleText(run, baseStyle);
			}
			run = "";
		};
		for (const seg of row.segments) {
			const sel = bounds !== null && segmentIsSelected(seg, bounds.colStart, bounds.colEnd);
			if (sel !== runSelected) {
				flush();
				runSelected = sel;
			}
			run += seg.displayText;
		}
		flush();
		lines.push(`${row.gutterAnsi}${body}`);
	}

	const footerText = padCells(fitCells(` ${state.statusMessage}`, cols), cols);
	const footerLine = styleText(footerText, {
		fg: state.palette.dim,
		bg: state.palette.band,
	});
	lines.push(footerLine);

	// Render into alternate screen from top-left, clearing every line cleanly.
	return `\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[J`;
}

function parseToolArgs(rawArgs: unknown): JsonObject {
	if (isJsonObject(rawArgs)) return rawArgs;
	if (typeof rawArgs === "string") {
		try {
			const parsed: unknown = JSON.parse(rawArgs);
			if (isJsonObject(parsed)) return parsed;
		} catch {
			return {};
		}
	}
	return {};
}

function readBoundedToolOutput(outputPath: string, command: string): string {
	if (!existsSync(outputPath)) return "";
	const text = readOutputWithMiddleCap(outputPath, command).replace(/\n+$/, "");
	if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
	const half = Math.floor(MAX_TOOL_OUTPUT_CHARS / 2);
	return `${text.slice(0, half)}\n… [${text.length - MAX_TOOL_OUTPUT_CHARS} chars omitted] …\n${text.slice(-half)}`;
}

export function readSelectableSessionEntries(
	sessionDir: string,
	activeTool?: ActiveToolExecution | null,
): SelectableEntry[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const entries: SelectableEntry[] = [];
	const toolByCallId = new Map<string, { command: string; tool: string }>();

	if (existsSync(journalPath)) {
		const rawLines = readFileSync(journalPath, "utf8").split(/\r?\n/);
		for (const raw of rawLines) {
			if (!raw.trim()) continue;
			let ev: unknown;
			try {
				ev = JSON.parse(raw);
			} catch {
				continue;
			}
			if (!isJsonObject(ev)) continue;
			const kind = ev["kind"];
			if (kind === "user" && !ev["context_only"]) {
				const rawText = typeof ev["text"] === "string" ? ev["text"] : "";
				const body = sanitizeSource(withoutContextPrefix(rawText)).replace(/^\n+|\n+$/g, "");
				if (body.trim()) {
					entries.push({ kind: "user", text: body });
				}
			} else if (kind === "assistant" && typeof ev["text"] === "string") {
				const body = sanitizeSource(ev["text"]).replace(/^\n+|\n+$/g, "");
				if (body.trim()) {
					entries.push({ kind: "assistant", text: body });
				}
			} else if (kind === "tool_call") {
				const args = parseToolArgs(ev["args"]);
				const tool = typeof ev["tool"] === "string" ? ev["tool"] : "bash";
				const callId = typeof ev["call_id"] === "string" ? ev["call_id"] : `call-${entries.length + 1}`;
				const command = extractToolCommand(args);
				const desc = extractToolDescription(args);
				toolByCallId.set(callId, { command, tool });
				const cleanCmd = sanitizeSource(command).replace(/^\n+|\n+$/g, "");
				if (cleanCmd.trim()) {
					entries.push({
						kind: "tool_command",
						text: cleanCmd,
						...(desc ? { label: sanitizeSource(desc) } : {}),
					});
				}
			} else if (kind === "tool_result") {
				const callId = typeof ev["call_id"] === "string" ? ev["call_id"] : "";
				const meta = callId ? toolByCallId.get(callId) : undefined;
				const outputPath = typeof ev["output"] === "string" ? ev["output"] : null;
				const rawOutput = outputPath ? readBoundedToolOutput(outputPath, meta?.command ?? "") : "";
				const exitCode = typeof ev["exit_code"] === "number" ? ev["exit_code"] : null;
				const killed = ev["killed"] === true;
				const statusLine = killed ? "[killed (timeout)]" : exitCode !== null && exitCode !== 0 ? `[exit ${exitCode}]` : "";
				const combined = sanitizeSource([rawOutput, statusLine].filter(Boolean).join("\n")).replace(/^\n+|\n+$/g, "");
				if (combined.trim()) {
					entries.push({ kind: "tool_output", text: combined });
				}
			} else if (kind === "tool_error") {
				const errText = sanitizeSource(typeof ev["error"] === "string" ? ev["error"] : "tool call failed").trim();
				if (errText) {
					entries.push({ kind: "tool_output", text: errText });
				}
			}
		}
	}

	if (activeTool) {
		const cleanCmd = sanitizeSource(activeTool.command).replace(/^\n+|\n+$/g, "");
		const last = entries.at(-1);
		if (cleanCmd.trim() && !(last?.kind === "tool_command" && last.text === cleanCmd)) {
			entries.push({ kind: "tool_command", text: cleanCmd });
		}
		if (activeTool.outputPath) {
			const liveOut = sanitizeSource(readBoundedToolOutput(activeTool.outputPath, activeTool.command)).replace(/^\n+|\n+$/g, "");
			if (liveOut.trim()) {
				entries.push({ kind: "tool_output", text: liveOut });
			}
		}
	}

	// Keep bounded tail of most recent entries so viewport stays responsive on large sessions.
	const kept: SelectableEntry[] = [];
	let totalChars = 0;
	for (let i = entries.length - 1; i >= 0 && kept.length < MAX_SELECT_ENTRIES; i -= 1) {
		const entry = entries[i]!;
		if (totalChars + entry.text.length > MAX_SELECT_CHARS && kept.length > 0) {
			break;
		}
		kept.push(entry);
		totalChars += entry.text.length;
	}
	kept.reverse();
	return kept;
}
