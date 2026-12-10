import { blendHex } from "./meter.js";
import { terminalText } from "./terminal.js";
import {
	ANSI_RESET,
	cellWidth,
	fgHex,
	fitCells,
	padCells,
	styleText,
	wrapCjkText,
	type TuiPalette,
} from "./tui-style.js";
import {
	extractToolCommand,
	extractToolDescription,
	extractToolTimeout,
	formatToolEndLines,
	formatToolStartLines,
} from "./tui-tools.js";
import { formatQueueHeaderHint, projectPendingItem } from "@freehandts/host/client-ux";
import type { JsonObject } from "@freehandts/core";

export const THREAD_DOT = "●";
export const THREAD_PIPE = " │";
export const THREAD_BRANCH = " ├─ ";
export const THREAD_CLOSE = " ╰─ ";
export const THREAD_GUTTER = " │  ";

const KEYWORDS = new Set([
	"async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default",
	"elif", "else", "enum", "export", "extends", "false", "finally", "fn", "for", "from", "func",
	"function", "if", "impl", "import", "in", "interface", "let", "match", "new", "nil", "none",
	"null", "package", "private", "pub", "public", "readonly", "return", "self", "static", "struct",
	"switch", "this", "throw", "true", "try", "type", "undefined", "use", "var", "void", "while", "yield",
]);

function highlightCodeLine(line: string, lang: string, palette: TuiPalette): string {
	const clean = terminalText(line);
	if (!clean) return "";
	const trimmed = clean.trimStart();
	if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
		return styleText(clean, { fg: palette.dim, italic: true });
	}
	if (lang === "diff") {
		if (clean.startsWith("+") && !clean.startsWith("+++")) return styleText(clean, { fg: palette.add, bg: palette.addBg });
		if (clean.startsWith("-") && !clean.startsWith("---")) return styleText(clean, { fg: palette.del, bg: palette.delBg });
		if (clean.startsWith("@@")) return styleText(clean, { fg: palette.code });
	}

	const tokenRe = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|\/\/.*$|#.*$)/g;
	const parts: Array<{ text: string; fg: string; bold?: boolean; italic?: boolean }> = [];
	const push = (text: string, fg: string, bold?: boolean, italic?: boolean) => {
		if (!text) return;
		const prev = parts.at(-1);
		if (prev && prev.fg === fg && Boolean(prev.bold) === Boolean(bold) && Boolean(prev.italic) === Boolean(italic)) {
			prev.text += text;
		} else {
			parts.push({ text, fg, bold, italic });
		}
	};
	let last = 0;
	for (const match of clean.matchAll(tokenRe)) {
		const idx = match.index ?? 0;
		if (idx > last) {
			push(clean.slice(last, idx), palette.text);
		}
		const tok = match[0];
		if (tok.startsWith("//") || (tok.startsWith("#") && ["py", "python", "sh", "bash", "zsh", "yaml", "yml", "toml"].includes(lang))) {
			push(tok, palette.dim, false, true);
		} else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
			push(tok, palette.str);
		} else if (/^\d/.test(tok)) {
			push(tok, palette.num);
		} else if (KEYWORDS.has(tok)) {
			push(tok, palette.accent, true);
		} else {
			push(tok, palette.text);
		}
		last = idx + tok.length;
	}
	if (last < clean.length) {
		push(clean.slice(last), palette.text);
	}
	return parts.map((p) => styleText(p.text, { fg: p.fg, bold: p.bold, italic: p.italic })).join("");
}

function renderInlineMarkdown(line: string, palette: TuiPalette): string {
	const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\(([^)]+)\))/g;
	let out = "";
	let last = 0;
	for (const match of line.matchAll(pattern)) {
		const idx = match.index ?? 0;
		if (idx > last) out += styleText(line.slice(last, idx), { fg: palette.text });
		const tok = match[0];
		if (tok.startsWith("`")) {
			out += styleText(` ${tok.slice(1, -1)} `, { fg: palette.code, bg: palette.band });
		} else if (tok.startsWith("**")) {
			out += styleText(tok.slice(2, -2), { fg: palette.text, bold: true });
		} else if (tok.startsWith("*")) {
			out += styleText(tok.slice(1, -1), { fg: palette.text, italic: true });
		} else if (match[2] && match[3]) {
			out += `${styleText(match[2], { fg: palette.accent, underline: true })} ${styleText(`(${match[3]})`, { fg: palette.dim })}`;
		} else {
			out += styleText(tok, { fg: palette.text });
		}
		last = idx + tok.length;
	}
	if (last < line.length) out += styleText(line.slice(last), { fg: palette.text });
	return out;
}

function renderMarkdownTable(rows: readonly string[], palette: TuiPalette, width: number): string[] {
	const parsed = rows
		.map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()))
		.filter((cells, idx) => !(idx === 1 && cells.every((c) => /^:?-+:?$/.test(c))));
	if (parsed.length === 0) return [];
	const colCount = Math.max(...parsed.map((r) => r.length));
	const colWidths = Array.from({ length: colCount }, (_, col) =>
		Math.max(3, ...parsed.map((r) => cellWidth(r[col] ?? ""))),
	);
	const budget = Math.max(20, width - colCount * 3 - 1);
	const total = colWidths.reduce((a, b) => a + b, 0);
	if (total > budget) {
		const scale = budget / total;
		for (let c = 0; c < colCount; c += 1) {
			colWidths[c] = Math.max(4, Math.floor(colWidths[c]! * scale));
		}
	}
	const border = (left: string, mid: string, right: string) =>
		styleText(left + colWidths.map((w) => "─".repeat(w + 2)).join(mid) + right, { fg: palette.rule });
	const lines: string[] = [border("┌", "┬", "┐")];
	for (let r = 0; r < parsed.length; r += 1) {
		const row = parsed[r]!;
		const cells = colWidths.map((w, c) => {
			const cell = fitCells(row[c] ?? "", w);
			const padded = padCells(cell, w);
			return r === 0 ? styleText(padded, { fg: palette.text, bold: true }) : renderInlineMarkdown(padded, palette);
		});
		const bar = styleText("│", { fg: palette.rule });
		lines.push(`${bar} ${cells.join(` ${bar} `)} ${bar}`);
		if (r === 0 && parsed.length > 1) lines.push(border("├", "┼", "┤"));
	}
	lines.push(border("└", "┴", "┘"));
	return lines;
}

export function renderMarkdown(markdown: string, palette: TuiPalette, width: number, prefix = "   "): string[] {
	const contentWidth = Math.max(20, width - cellWidth(prefix));
	const rawLines = terminalText(markdown).split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < rawLines.length) {
		const line = rawLines[i]!;
		const fenceMatch = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/.exec(line);
		if (fenceMatch) {
			const fenceChar = fenceMatch[1]![0]!;
			const fenceLen = fenceMatch[1]!.length;
			const lang = (fenceMatch[2] ?? "").toLowerCase();
			i += 1;
			const codeLines: string[] = [];
			while (i < rawLines.length) {
				const close = rawLines[i]!;
				if (new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(close)) {
					i += 1;
					break;
				}
				codeLines.push(close);
				i += 1;
			}
			const headerLabel = lang ? ` ${lang} ` : "";
			const topLen = Math.max(4, contentWidth - cellWidth(headerLabel) - 2);
			out.push(`${prefix}${styleText(`┌─${headerLabel}${"─".repeat(topLen)}`, { fg: palette.rule })}`);
			for (const cl of codeLines) {
				out.push(`${prefix}${styleText("│ ", { fg: palette.rule })}${highlightCodeLine(cl, lang, palette)}`);
			}
			out.push(`${prefix}${styleText(`└${"─".repeat(Math.max(4, contentWidth - 1))}`, { fg: palette.rule })}`);
			continue;
		}

		if (line.trim().startsWith("|") && i + 1 < rawLines.length && /^\s*\|?[\s:|-]+\|/.test(rawLines[i + 1]!)) {
			const tableRows: string[] = [];
			while (i < rawLines.length && rawLines[i]!.trim().startsWith("|")) {
				tableRows.push(rawLines[i]!);
				i += 1;
			}
			for (const tr of renderMarkdownTable(tableRows, palette, contentWidth)) {
				out.push(`${prefix}${tr}`);
			}
			continue;
		}

		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (heading) {
			const level = heading[1]!.length;
			const color = level === 1 ? palette.accent : palette.text;
			for (const wrapped of wrapCjkText(heading[2]!.trim(), contentWidth)) {
				out.push(`${prefix}${styleText(wrapped, { fg: color, bold: true, underline: level === 1 })}`);
			}
			i += 1;
			continue;
		}

		if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
			out.push(`${prefix}${styleText("─".repeat(Math.min(contentWidth, 64)), { fg: palette.rule })}`);
			i += 1;
			continue;
		}

		const quote = /^\s*>\s?(.*)$/.exec(line);
		if (quote) {
			for (const wrapped of wrapCjkText(quote[1]!, contentWidth - 2)) {
				out.push(`${prefix}${styleText("▎ ", { fg: palette.accent })}${styleText(wrapped, { fg: palette.dim, italic: true })}`);
			}
			i += 1;
			continue;
		}

		const bullet = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
		if (bullet) {
			const indent = bullet[1]!;
			const marker = bullet[2]!.endsWith(".") ? bullet[2]! : "•";
			const body = bullet[3]!;
			const lead = `${indent}${marker} `;
			const wrapped = wrapCjkText(body, Math.max(12, contentWidth - cellWidth(lead)));
			for (let w = 0; w < wrapped.length; w += 1) {
				const left = w === 0
					? `${indent}${styleText(marker, { fg: palette.accent, bold: true })} `
					: " ".repeat(cellWidth(lead));
				out.push(`${prefix}${left}${renderInlineMarkdown(wrapped[w]!, palette)}`);
			}
			i += 1;
			continue;
		}

		if (!line.trim()) {
			out.push("");
			i += 1;
			continue;
		}

		for (const wrapped of wrapCjkText(line, contentWidth)) {
			out.push(`${prefix}${renderInlineMarkdown(wrapped, palette)}`);
		}
		i += 1;
	}

	return out;
}

export function renderUserTurn(text: string, palette: TuiPalette, width: number): string {
	const wrapped = wrapCjkText(terminalText(text), Math.max(16, width - 4));
	return wrapped
		.map((line, idx) => {
			const marker = idx === 0 ? styleText(" › ", { fg: palette.accent, bold: true }) : "   ";
			return `${marker}${styleText(line, { fg: palette.text, bold: idx === 0 })}`;
		})
		.join("\n");
}

export function renderAssistantReply(text: string, palette: TuiPalette, width: number): string {
	const lines = renderMarkdown(text, palette, width, "   ");
	if (lines.length === 0) return "";
	const firstNonEmpty = lines.findIndex((l) => l.length > 0);
	if (firstNonEmpty >= 0) {
		lines[firstNonEmpty] = `${styleText(` ${THREAD_DOT} `, { fg: palette.accent })}${lines[firstNonEmpty]!.slice(3)}`;
	}
	return lines.join("\n");
}

export function renderReasoningBlock(text: string, palette: TuiPalette, width: number): string {
	const lines = wrapCjkText(terminalText(text.trim()), Math.max(16, width - 6));
	return lines
		.map((line, idx) => {
			const lead = idx === 0 ? styleText(THREAD_BRANCH, { fg: palette.rule }) : styleText(THREAD_GUTTER, { fg: palette.rule });
			return `${lead}${styleText(line, { fg: palette.dim, italic: true })}`;
		})
		.join("\n");
}

export function renderToolStartStyled(
	name: string,
	args: JsonObject,
	defaultTimeoutS: number,
	fullOutput: boolean,
	palette: TuiPalette,
	width: number,
): string {
	const raw = formatToolStartLines(name, args, defaultTimeoutS, fullOutput);
	if (name !== "bash") {
		return `${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText(raw.trim(), { fg: palette.code })}`;
	}
	const descRaw = extractToolDescription(args);
	const desc = descRaw ? terminalText(descRaw).replace(/\n+/g, " ") : null;
	const cmd = terminalText(extractToolCommand(args));
	const timeout = extractToolTimeout(args) ?? defaultTimeoutS;
	const firstLine = (cmd.split("\n")[0] ?? "").trim();
	const lines: string[] = [];
	if (desc) {
		lines.push(
			`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText(fitCells(desc, Math.max(16, width - 16)), { fg: palette.text })} ${styleText(`(timeout ${timeout}s)`, { fg: palette.dim })}`,
		);
		lines.push(
			`${styleText(THREAD_GUTTER, { fg: palette.rule })}${styleText("$ ", { fg: palette.shell, bold: true })}${styleText(fitCells(firstLine, Math.max(16, width - 10)), { fg: palette.dim })}`,
		);
	} else {
		lines.push(
			`${styleText(THREAD_BRANCH, { fg: palette.rule })}${styleText("$ ", { fg: palette.shell, bold: true })}${styleText(fitCells(firstLine, Math.max(16, width - 22)), { fg: palette.text })} ${styleText(`(timeout ${timeout}s)`, { fg: palette.dim })}`,
		);
	}
	if (fullOutput && cmd.includes("\n")) {
		for (const extra of cmd.split("\n").slice(1)) {
			lines.push(`${styleText(THREAD_GUTTER, { fg: palette.rule })}  ${styleText(terminalText(extra), { fg: palette.dim })}`);
		}
	}
	return lines.join("\n");
}

export function renderToolEndStyled(
	name: string,
	command: string,
	result: string,
	outputPath: string | null,
	fullOutput: boolean,
	palette: TuiPalette,
): string {
	const raw = formatToolEndLines(name, command, result, outputPath, fullOutput);
	if (!raw) return "";
	return raw
		.split("\n")
		.map((line) => {
			const trimmed = line.trimStart();
			if (trimmed.startsWith("[exit 0")) {
				return `${styleText(THREAD_GUTTER, { fg: palette.rule })}${styleText(trimmed, { fg: palette.ok })}`;
			}
			if (trimmed.startsWith("[exit ") || trimmed.startsWith("[killed")) {
				return `${styleText(THREAD_GUTTER, { fg: palette.rule })}${styleText(trimmed, { fg: palette.err, bold: true })}`;
			}
			if (trimmed.startsWith("… ")) {
				return `${styleText(THREAD_GUTTER, { fg: palette.rule })}${styleText(trimmed, { fg: palette.dim, italic: true })}`;
			}
			return `${styleText(THREAD_GUTTER, { fg: palette.rule })}${styleText(trimmed, { fg: palette.dim })}`;
		})
		.join("\n");
}

export function renderTurnReceipt(
	status: string,
	elapsedSec: string,
	summary: string | null,
	palette: TuiPalette,
	width: number,
): string {
	const ok = status === "replied" || status === "done";
	if (ok) {
		return `${styleText(THREAD_CLOSE, { fg: palette.rule })}${styleText("✓ ", { fg: palette.ok, bold: true })}${styleText(`Worked for ${elapsedSec}s`, { fg: palette.dim })}`;
	}
	const badge = status === "cancelled" ? "Stopped" : status;
	const detail = summary ? ` · ${terminalText(summary)}` : "";
	const lines = wrapCjkText(`[${badge}]${detail}`, Math.max(16, width - 10));
	return lines
		.map((line, idx) =>
			idx === 0
				? `${styleText(THREAD_CLOSE, { fg: palette.rule })}${styleText("✕ ", { fg: palette.err, bold: true })}${styleText(line, { fg: palette.err })}`
				: `${styleText("     ", { fg: palette.rule })}${styleText(line, { fg: palette.err })}`,
		)
		.join("\n");
}

export function renderColoredDiff(patch: string, palette: TuiPalette, width: number): string {
	const w = Math.max(24, width - 2);
	return terminalText(patch)
		.split("\n")
		.map((line) => {
			if (line.startsWith("diff --git ") || line.startsWith("+++ ") || line.startsWith("--- ")) {
				return styleText(fitCells(line, w), { fg: palette.text, bold: true });
			}
			if (line.startsWith("@@")) {
				return styleText(fitCells(line, w), { fg: palette.code });
			}
			if (line.startsWith("+")) {
				return styleText(padCells(fitCells(line, w), w), { fg: palette.add, bg: palette.addBg });
			}
			if (line.startsWith("-")) {
				return styleText(padCells(fitCells(line, w), w), { fg: palette.del, bg: palette.delBg });
			}
			return styleText(fitCells(line, w), { fg: palette.dim });
		})
		.join("\n");
}

export interface ActivityRenderState {
	readonly busy: boolean;
	readonly stopping: boolean;
	readonly sessionId?: string;
	readonly activityText: string;
	readonly startedMs: number;
	readonly streamChars: number;
	readonly runningCommand: string | null;
	readonly commandStartedMs: number;
	readonly tailLines: readonly string[];
	readonly queued: readonly { readonly text: string; readonly kind: "steering" | "next" }[];
	readonly editingBanner?: string | null;
}

export function renderActivityLines(
	state: ActivityRenderState,
	palette: TuiPalette,
	width: number,
	nowMs = Date.now(),
): string[] {
	const lines: string[] = [];
	if (state.busy) {
		const nowSec = nowMs / 1000;
		const pulse = 0.5 + 0.5 * Math.sin((nowSec * 2 * Math.PI) / 1.4);
		const dotColor = blendHex(palette.dim, palette.accent, 0.35 + 0.65 * pulse);
		const elapsedSec = Math.max(0, (nowMs - state.startedMs) / 1000);
		const elapsedLabel = elapsedSec >= 60 ? `${Math.floor(elapsedSec / 60)}m ${Math.floor(elapsedSec % 60)}s` : `${elapsedSec.toFixed(1)}s`;
		const approxTok = Math.round(state.streamChars / 4);
		const parts: string[] = [elapsedLabel];
		if (approxTok > 0) parts.push(`↓ ${approxTok >= 1000 ? `${(approxTok / 1000).toFixed(1)}k` : approxTok} tokens`);
		if (!state.stopping) parts.push("esc to interrupt");

		const doingRaw = terminalText(state.stopping ? "Stopping" : (state.activityText || "Working")).replace(/\n+/g, " ");
		const doing = doingRaw.endsWith("…") ? doingRaw : `${doingRaw}…`;
		const tailStr = `  ${parts.join(" · ")}`;
		const doingFit = fitCells(doing, Math.max(12, width - cellWidth(tailStr) - 5));
		lines.push(
			styleText(" ┆", { fg: palette.rule }),
			`${styleText(` ${THREAD_DOT} `, { fg: dotColor })}${styleText(doingFit, { fg: palette.text, bold: pulse > 0.6 })}${styleText(tailStr, { fg: palette.dim })}`,
		);

		if (state.runningCommand) {
			const cmdSec = Math.max(0, (nowMs - state.commandStartedMs) / 1000).toFixed(1);
			const firstLine = (terminalText(state.runningCommand).split("\n")[0] ?? "").trim();
			const clock = ` · ${cmdSec}s`;
			lines.push(
				`${styleText(`${THREAD_PIPE}  `, { fg: palette.rule })}${styleText("$ ", { fg: palette.shell, bold: true })}${styleText(fitCells(firstLine, Math.max(12, width - 8 - cellWidth(clock))), { fg: palette.text })}${styleText(clock, { fg: palette.dim })}`,
			);
		}
		for (const tl of state.tailLines.slice(-4)) {
			lines.push(
				`${styleText(`${THREAD_PIPE}    `, { fg: palette.rule })}${styleText(fitCells(terminalText(tl).replace(/\n+/g, " "), Math.max(12, width - 8)), { fg: palette.dim })}`,
			);
		}

		for (let i = 0; i < state.queued.length; i += 1) {
			const q = state.queued[i]!;
			const first = (terminalText(q.text).split("\n")[0] ?? "").trim();
			const isLast = i === state.queued.length - 1;
			const projection = projectPendingItem(
				{ id: `tui-${i}`, state: q.kind === "steering" ? "queued" : "next" },
				state.stopping ? "stopping" : "accepting",
			);
			const badge = `[${projection.label}] `;
			const tail = isLast ? " · Alt+Up edit · ↑ move to draft" : "";
			const bodyFit = fitCells(first, Math.max(12, width - 8 - cellWidth(badge) - cellWidth(tail)));
			lines.push(
				`${styleText(`${THREAD_PIPE}  `, { fg: palette.rule })}${styleText("↳ ", { fg: palette.accent })}${styleText(badge, { fg: q.kind === "steering" ? palette.accent : palette.dim, bold: q.kind === "steering" })}${styleText(bodyFit + tail, { fg: palette.dim })}`,
			);
		}

		if (!state.stopping) {
			const queueGuide =
				state.queued.length > 0
					? formatQueueHeaderHint({
							active: true,
							count: state.queued.length,
							hasResumable: false,
							hasNeedsCheck: false,
							enterAction: "steer",
							mac: false,
						})
					: "Enter adds to this turn · Ctrl+Enter queues next turn";
			lines.push(
				`${styleText(`${THREAD_PIPE}  `, { fg: palette.rule })}${styleText(fitCells(queueGuide, Math.max(16, width - 6)), { fg: palette.dim })}`,
			);
		}
	}
	if (state.editingBanner) {
		lines.push(
			`${styleText(" ✎ ", { fg: palette.accent, bold: true })}${styleText(fitCells(state.editingBanner, Math.max(16, width - 5)), { fg: palette.text })}`,
		);
	}
	return lines;
}

export function renderStatusFooter(
	leftText: string,
	contextBarAnsi: string | null,
	rightCost: string,
	rightHint: string,
	palette: TuiPalette,
	columns: number,
): string {
	const leftStyled = contextBarAnsi
		? `${styleText(leftText, { fg: palette.dim })}${styleText(" · context ", { fg: palette.dim })}${contextBarAnsi}${styleText(rightCost, { fg: palette.dim })}`
		: styleText(`${leftText}${rightCost}`, { fg: palette.dim });
	const leftW = cellWidth(leftStyled);
	const hintStyled = rightHint ? styleText(rightHint, { fg: palette.dim }) : "";
	const hintW = cellWidth(hintStyled);
	if (hintW > 0 && leftW + hintW + 3 <= columns) {
		return `${leftStyled}${" ".repeat(columns - leftW - hintW - 1)}${hintStyled}`;
	}
	return leftStyled;
}

export function formatColorRule(columns: number, shellMode: boolean, palette: TuiPalette): string {
	return `${fgHex(shellMode ? palette.shell : palette.rule)}${"─".repeat(Math.max(8, columns))}${ANSI_RESET}`;
}
