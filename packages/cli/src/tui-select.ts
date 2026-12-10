import { closeSync, readSync } from "node:fs";
import {
	isJsonObject,
	withoutContextPrefix,
	type JsonObject,
} from "@freehandts/core";
import {
	openRegularFileNoFollow,
	readBoundedSessionJournal,
	resolveSessionToolOutputPath,
} from "@freehandts/host";
import { stripVTControlCharacters } from "node:util";
import {
	ANSI_RESET,
	cellWidth,
	charWidth,
	fitCells,
	padCells,
	styleText,
	type TuiPalette,
} from "./tui-style.js";
import {
	extractToolCommand,
	extractToolDescription,
	type ActiveToolExecution,
} from "./tui-tools.js";

export const MAX_SELECT_ENTRIES = 200;
export const MAX_SELECT_CHARS = 160_000;
export const MAX_ENTRY_CHARS = 32_000;
export const MAX_TOOL_OUTPUT_CHARS = 16_000;
export const MAX_VISUAL_ROWS = 4_000;
const TAB_WIDTH = 4;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const REGIONAL_INDICATOR_PAIR_RE = /^[\u{1F1E6}-\u{1F1FF}]{2}$/u;
const KEYCAP_RE = /^[0-9#*]\uFE0F?\u20E3$/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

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

export function clampMiddle(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	if (maxChars < 40) return text.slice(-maxChars);
	const marker = `\n… [${text.length - maxChars} chars omitted] …\n`;
	const room = maxChars - marker.length;
	if (room < 16) return text.slice(-maxChars);
	const headLen = Math.floor(room / 2);
	const tailLen = room - headLen;
	return `${text.slice(0, headLen)}${marker}${text.slice(-tailLen)}`;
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

/** True terminal cell width for one Unicode grapheme cluster (CJK, emoji+skin tone, flag pairs, ZWJ). */
export function graphemeCellWidth(grapheme: string): number {
	if (!grapheme) return 0;
	if (grapheme.length === 1) {
		const cp = grapheme.charCodeAt(0);
		if (cp >= 0x20 && cp < 0x7f) return 1;
	}
	if (REGIONAL_INDICATOR_PAIR_RE.test(grapheme) || KEYCAP_RE.test(grapheme)) {
		return 2;
	}
	if (EMOJI_PRESENTATION_RE.test(grapheme)) {
		return 2;
	}
	if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) && (grapheme.includes("\uFE0F") || grapheme.includes("\u200D"))) {
		return 2;
	}
	return Math.max(1, charWidth(grapheme));
}

function splitClusters(line: string): SourceCluster[] {
	const clusters: SourceCluster[] = [];
	for (const part of GRAPHEME_SEGMENTER.segment(line)) {
		const text = part.segment;
		const start = part.index;
		clusters.push({
			text,
			sourceStart: start,
			sourceEnd: start + text.length,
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
	const w = graphemeCellWidth(cluster.text);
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
		// Preserve leading whitespace on the first visual row (real indent!),
		// and drop a single wrap-boundary space right after a soft wrap.
		if (usedW === 0 && slices.length > 0 && cl.isWhitespace) {
			idx += 1;
			continue;
		}

		// Group contiguous narrow non-whitespace words so normal words wrap cleanly at spaces.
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
				// Wrap before the word only if the current row already has non-whitespace content
				// (never split leading indentation onto a blank visual row).
				const hasRowContent = rowSegs.some((seg) => seg.text !== " " && seg.text !== "\t");
				if (hasRowContent && usedW + wordW > maxW && wordW <= maxW) {
					while (rowSegs.length > 0 && (rowSegs.at(-1)!.text === " " || rowSegs.at(-1)!.text === "\t")) {
						rowSegs.pop();
					}
					pushRow(true);
					continue;
				}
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

		const { width } = clusterWidth(cl, usedW);
		if (usedW > 0 && usedW + width > maxW) {
			if (cl.isWhitespace) {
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

/**
 * Layouts entries into visual rows bounded to at most `maxRows` rows, building from the newest
 * entry backward so older/oversized inputs never allocate unbounded visual rows.
 */
export function layoutSelectableEntries(
	entries: readonly SelectableEntry[],
	columns: number,
	palette: TuiPalette,
	maxRows = MAX_VISUAL_ROWS,
): SelectionVisualRow[] {
	const width = Math.max(20, columns);
	const rowBudget = Math.max(1, maxRows);
	const chunksReversed: SelectionVisualRow[][] = [];
	let totalRows = 0;

	for (let entryIdx = entries.length - 1; entryIdx >= 0 && totalRows < rowBudget; entryIdx -= 1) {
		const entry = entries[entryIdx]!;
		const clean = sanitizeSource(entry.text);
		const lines = clean.split("\n");
		const entryRowsReversed: SelectionVisualRow[][] = [];
		let entryCount = 0;
		const remaining = rowBudget - totalRows;

		// Add separator after this entry if there is a newer entry already queued and space permits.
		if (chunksReversed.length > 0 && remaining > 0) {
			chunksReversed.push([
				{
					rowIndex: 0,
					logicalLineId: 0,
					entryIndex: entryIdx + 1,
					kind: "separator",
					sourceLine: "",
					gutterText: "",
					gutterAnsi: "",
					gutterWidth: 0,
					segments: [],
					softWrapNext: false,
				},
			]);
			totalRows += 1;
			if (totalRows >= rowBudget) break;
		}

		const lineBudget = rowBudget - totalRows;
		for (let lineIdx = lines.length - 1; lineIdx >= 0 && entryCount < lineBudget; lineIdx -= 1) {
			const line = lines[lineIdx]!;
			const sampleGutter = gutterForEntry(entry.kind, lineIdx === 0, true, palette);
			const contentWidth = Math.max(8, width - sampleGutter.width);
			const wrapped = wrapSourceLine(line, sampleGutter.width, contentWidth);
			const sliceRows: SelectionVisualRow[] = [];
			for (let w = 0; w < wrapped.length; w += 1) {
				const slice = wrapped[w]!;
				const gutter = gutterForEntry(entry.kind, lineIdx === 0, w === 0, palette);
				sliceRows.push({
					rowIndex: 0,
					logicalLineId: -(entryIdx * 1_000_000 + lineIdx + 1), // temporary unique key per (entry, line)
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
			const take = sliceRows.length > lineBudget - entryCount
				? sliceRows.slice(-(lineBudget - entryCount))
				: sliceRows;
			entryRowsReversed.push(take);
			entryCount += take.length;
		}

		const orderedEntryRows: SelectionVisualRow[] = [];
		for (let i = entryRowsReversed.length - 1; i >= 0; i -= 1) {
			orderedEntryRows.push(...entryRowsReversed[i]!);
		}
		chunksReversed.push(orderedEntryRows);
		totalRows += orderedEntryRows.length;
	}

	// Flatten in chronological order and assign clean sequential rowIndex + logicalLineId.
	const rows: SelectionVisualRow[] = [];
	const lineIdMap = new Map<number, number>();
	let nextLogicalId = 0;
	for (let i = chunksReversed.length - 1; i >= 0; i -= 1) {
		for (const rawRow of chunksReversed[i]!) {
			let logicalLineId: number;
			if (rawRow.kind === "separator") {
				logicalLineId = nextLogicalId++;
			} else {
				const existing = lineIdMap.get(rawRow.logicalLineId);
				if (existing !== undefined) {
					logicalLineId = existing;
				} else {
					logicalLineId = nextLogicalId++;
					lineIdMap.set(rawRow.logicalLineId, logicalLineId);
				}
			}
			rows.push({
				...rawRow,
				rowIndex: rows.length,
				logicalLineId,
			});
		}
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
	// Inclusive end cell and whole-grapheme coverage for wide characters (CJK/emoji/flags).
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

function readExactBytes(fd: number, buf: Buffer, fileOffset: number): number {
	let got = 0;
	while (got < buf.length) {
		const n = readSync(fd, buf, got, buf.length - got, fileOffset + got);
		if (n === 0) break;
		got += n;
	}
	return got;
}

/**
 * Reads at most `maxChars` worth of head+tail content from a verified regular tool output file
 * inside `<sessionDir>/log/outputs/` using non-blocking no-follow opening and bounded offset reads.
 */
function readBoundedToolOutputFile(
	sessionDir: string,
	outputPath: string,
	command: string,
	maxChars: number,
	onRead?: (path: string) => void,
): string {
	if (maxChars <= 0) return "";
	const resolved = resolveSessionToolOutputPath(sessionDir, outputPath);
	if (!resolved) return "";
	const opened = openRegularFileNoFollow(resolved.path);
	if (!opened) return "";
	const { fd, size } = opened;
	try {
		onRead?.(resolved.path);
		if (size <= 0) return "";
		const prefix = `$ ${command}\n`;
		const prefixBytes = Buffer.byteLength(prefix, "utf8");
		// Read at most 4x maxChars bytes (worst-case UTF-8 expansion) plus optional `$ cmd\n` header.
		const maxReadBytes = Math.max(1024, maxChars * 4);
		let text: string;
		if (size <= maxReadBytes + prefixBytes) {
			const buf = Buffer.alloc(size);
			const n = readExactBytes(fd, buf, 0);
			text = buf.subarray(0, n).toString("utf8");
			if (text.startsWith(prefix)) text = text.slice(prefix.length);
		} else {
			const halfBytes = Math.max(512, Math.floor(maxReadBytes / 2));
			const headBuf = Buffer.alloc(Math.min(size, halfBytes + prefixBytes));
			const headGot = readExactBytes(fd, headBuf, 0);
			let headText = headBuf.subarray(0, headGot).toString("utf8");
			if (headText.startsWith(prefix)) headText = headText.slice(prefix.length);
			const tailBuf = Buffer.alloc(Math.min(size, halfBytes));
			const tailGot = readExactBytes(fd, tailBuf, Math.max(0, size - tailBuf.length));
			const tailText = tailBuf.subarray(0, tailGot).toString("utf8");
			const omittedBytes = Math.max(0, size - headGot - tailGot);
			text = `${headText}\n… [${omittedBytes} bytes omitted] …\n${tailText}`;
		}
		return clampMiddle(text.replace(/\n+$/, ""), maxChars);
	} catch {
		return "";
	} finally {
		closeSync(fd);
	}
}

type EntryDescriptor =
	| {
			readonly kind: "inline";
			readonly entryKind: SelectableEntryKind;
			readonly text: string;
			readonly label?: string;
	  }
	| {
			readonly kind: "tool_result_file";
			readonly outputPath: string | null;
			readonly command: string;
			readonly statusLine: string;
	  };

export interface ReadSelectableOptions {
	readonly maxEntries?: number;
	readonly maxChars?: number;
	readonly maxEntryChars?: number;
	readonly maxToolOutputChars?: number;
	readonly journalLimitBytes?: number;
	readonly rewindJournalLimitBytes?: number;
	readonly onToolOutputRead?: (path: string) => void;
}

const SHARED_SHELL_PREFIX = "I ran this command myself:\n$ ";

export function readSelectableSessionEntries(
	sessionDir: string,
	activeTool?: ActiveToolExecution | null,
	options?: ReadSelectableOptions,
): SelectableEntry[] {
	const maxEntries = Math.max(1, options?.maxEntries ?? MAX_SELECT_ENTRIES);
	const maxChars = Math.max(64, options?.maxChars ?? MAX_SELECT_CHARS);
	const maxEntryChars = Math.max(32, Math.min(maxChars, options?.maxEntryChars ?? MAX_ENTRY_CHARS));
	const maxToolOutputChars = Math.max(32, Math.min(maxChars, options?.maxToolOutputChars ?? MAX_TOOL_OUTPUT_CHARS));

	const descriptors: EntryDescriptor[] = [];
	const userStarts: number[] = [];
	const toolByCallId = new Map<string, { readonly command: string; readonly tool: string }>();

	// Pass 1: read `<sessionDir>/log/journal.jsonl` within a bounded byte budget (safe no-follow,
	// non-blocking, widening automatically on rewind) and normalize visible history WITHOUT reading
	// tool output files.
	const journal = readBoundedSessionJournal(sessionDir, {
		...(options?.journalLimitBytes !== undefined ? { limitBytes: options.journalLimitBytes } : {}),
		...(options?.rewindJournalLimitBytes !== undefined ? { rewindLimitBytes: options.rewindJournalLimitBytes } : {}),
	});
	if (journal) {
		const rawLines = journal.text.split(/\r?\n/);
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
			if (kind === "user") {
				const rawText = typeof ev["text"] === "string" ? ev["text"] : "";
				if (!ev["context_only"]) {
					if (!ev["queued"]) {
						userStarts.push(descriptors.length);
					}
					const body = withoutContextPrefix(rawText);
					if (body.trim()) {
						descriptors.push({ kind: "inline", entryKind: "user", text: body });
					}
				} else if (rawText.trim()) {
					// Shared `!cmd` output (context_only): selectable, never counted in userStarts.
					if (rawText.startsWith(SHARED_SHELL_PREFIX)) {
						const afterPrefix = rawText.slice(SHARED_SHELL_PREFIX.length);
						const nl = afterPrefix.indexOf("\n");
						const cmd = nl >= 0 ? afterPrefix.slice(0, nl) : afterPrefix;
						const rest = nl >= 0 ? afterPrefix.slice(nl + 1) : "";
						if (cmd.trim()) {
							descriptors.push({ kind: "inline", entryKind: "tool_command", text: cmd });
						}
						if (rest.trim()) {
							descriptors.push({ kind: "inline", entryKind: "tool_output", text: rest });
						}
					} else {
						descriptors.push({ kind: "inline", entryKind: "tool_output", text: rawText });
					}
				}
			} else if (kind === "assistant" && typeof ev["text"] === "string") {
				if (ev["text"].trim()) {
					descriptors.push({ kind: "inline", entryKind: "assistant", text: ev["text"] });
				}
			} else if (kind === "tool_call") {
				const args = parseToolArgs(ev["args"]);
				const tool = typeof ev["tool"] === "string" ? ev["tool"] : "bash";
				const callId = typeof ev["call_id"] === "string" ? ev["call_id"] : `call-${descriptors.length + 1}`;
				const command = extractToolCommand(args);
				const desc = extractToolDescription(args);
				toolByCallId.set(callId, { command, tool });
				if (command.trim()) {
					descriptors.push({
						kind: "inline",
						entryKind: "tool_command",
						text: command,
						...(desc ? { label: desc } : {}),
					});
				}
			} else if (kind === "tool_result") {
				const callId = typeof ev["call_id"] === "string" ? ev["call_id"] : "";
				const meta = callId ? toolByCallId.get(callId) : undefined;
				const outputPath = typeof ev["output"] === "string" ? ev["output"] : null;
				const exitCode = typeof ev["exit_code"] === "number" ? ev["exit_code"] : null;
				const killed = ev["killed"] === true;
				const statusLine = killed ? "[killed (timeout)]" : exitCode !== null && exitCode !== 0 ? `[exit ${exitCode}]` : "";
				if (outputPath || statusLine) {
					descriptors.push({
						kind: "tool_result_file",
						outputPath,
						command: meta?.command ?? "",
						statusLine,
					});
				}
			} else if (kind === "tool_error") {
				const errText = typeof ev["error"] === "string" ? ev["error"] : "tool call failed";
				if (errText.trim()) {
					descriptors.push({ kind: "inline", entryKind: "tool_output", text: errText });
				}
			} else if (kind === "rewind") {
				if (journal.clipped) {
					// Even after widening to rewindLimitBytes, the prefix was clipped so absolute
					// turn indices cannot be anchored; drop pre-rewind tail entries rather than leak them.
					descriptors.length = 0;
					userStarts.length = 0;
				} else {
					const users = ev["users"];
					if (typeof users === "number" && Number.isInteger(users) && users >= 0 && users < userStarts.length) {
						descriptors.length = userStarts[users]!;
						userStarts.length = users;
					}
				}
			}
		}
	}

	if (activeTool) {
		const last = descriptors.at(-1);
		if (
			activeTool.command.trim() &&
			!(last?.kind === "inline" && last.entryKind === "tool_command" && last.text === activeTool.command)
		) {
			descriptors.push({ kind: "inline", entryKind: "tool_command", text: activeTool.command });
		}
		if (activeTool.outputPath) {
			descriptors.push({
				kind: "tool_result_file",
				outputPath: activeTool.outputPath,
				command: activeTool.command,
				statusLine: "",
			});
		}
	}

	// Pass 2: materialize ONLY the newest bounded entries within strict entry and character budgets,
	// reading verified session tool output files lazily with non-blocking no-follow offset reads.
	const kept: SelectableEntry[] = [];
	let remainingChars = maxChars;
	for (let i = descriptors.length - 1; i >= 0 && kept.length < maxEntries && remainingChars > 0; i -= 1) {
		if (kept.length > 0 && remainingChars < 64) break;
		const desc = descriptors[i]!;
		if (desc.kind === "tool_result_file") {
			const budget = Math.min(maxToolOutputChars, remainingChars);
			const fileText = desc.outputPath
				? readBoundedToolOutputFile(sessionDir, desc.outputPath, desc.command, budget, options?.onToolOutputRead)
				: "";
			const combined = sanitizeSource([fileText, desc.statusLine].filter(Boolean).join("\n")).replace(/^\n+|\n+$/g, "");
			if (!combined.trim()) continue;
			const clamped = clampMiddle(combined, budget);
			if (!clamped.trim()) continue;
			kept.push({ kind: "tool_output", text: clamped });
			remainingChars -= clamped.length;
			continue;
		}
		const perCap = desc.entryKind === "tool_output" ? maxToolOutputChars : maxEntryChars;
		const budget = Math.min(perCap, remainingChars);
		const clean = sanitizeSource(desc.text).replace(/^\n+|\n+$/g, "");
		if (!clean.trim()) continue;
		const clamped = clampMiddle(clean, budget);
		if (!clamped.trim()) continue;
		kept.push({
			kind: desc.entryKind,
			text: clamped,
			...(desc.label ? { label: sanitizeSource(desc.label) } : {}),
		});
		remainingChars -= clamped.length;
	}
	kept.reverse();
	return kept;
}
