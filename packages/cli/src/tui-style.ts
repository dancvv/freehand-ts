import type { ReadStream, WriteStream } from "node:tty";
import { stripVTControlCharacters } from "node:util";
import { blendHex, type MeterPalette } from "./meter.js";

export type ThemeSetting = "auto" | "dark" | "light";

export interface TuiPalette extends MeterPalette {
	readonly mode: "dark" | "light";
	readonly code: string;
	readonly shell: string;
	readonly str: string;
	readonly num: string;
	readonly addBg: string;
	readonly delBg: string;
	readonly add: string;
	readonly del: string;
	readonly band: string;
	readonly spectrum: readonly string[];
}

export const TUI_PALETTES: Readonly<Record<"dark" | "light", TuiPalette>> = {
	dark: {
		mode: "dark",
		accent: "#A48BFF",
		text: "#F5F5F2",
		dim: "#9C9CA1",
		rule: "#55555C",
		ok: "#5CC98B",
		err: "#FF6B6B",
		warn: "#F2B84B",
		code: "#8FB6FF",
		shell: "#FF7B38",
		str: "#9AD9AE",
		num: "#EDC27A",
		addBg: "#14361F",
		delBg: "#451A20",
		add: "#7EE2A8",
		del: "#FFA8B4",
		band: "#26262B",
		spectrum: ["#FF7B38", "#F8F5F0", "#8CBAF0"],
	},
	light: {
		mode: "light",
		accent: "#6B3FF2",
		text: "#0B0B0C",
		dim: "#66666B",
		rule: "#B4B4AE",
		ok: "#1A7F37",
		err: "#CF222E",
		warn: "#8F5F00",
		code: "#2A5FD1",
		shell: "#C85216",
		str: "#22723F",
		num: "#8A5300",
		addBg: "#DCF3E0",
		delBg: "#FBE2E0",
		add: "#1A7F37",
		del: "#CF222E",
		band: "#E9E9E4",
		spectrum: ["#E05E1B", "#1B3A63", "#285E95"],
	},
};

export const ANSI_RESET = "\x1b[0m";

function rgbTuple(hex: string): readonly [number, number, number] {
	const clean = hex.startsWith("#") ? hex.slice(1) : hex;
	return [
		Number.parseInt(clean.slice(0, 2), 16) || 0,
		Number.parseInt(clean.slice(2, 4), 16) || 0,
		Number.parseInt(clean.slice(4, 6), 16) || 0,
	];
}

export function fgHex(hex: string): string {
	const [r, g, b] = rgbTuple(hex);
	return `\x1b[38;2;${r};${g};${b}m`;
}

export function bgHex(hex: string): string {
	const [r, g, b] = rgbTuple(hex);
	return `\x1b[48;2;${r};${g};${b}m`;
}

export function styleText(
	text: string,
	opts: { readonly fg?: string; readonly bg?: string; readonly bold?: boolean; readonly italic?: boolean; readonly dim?: boolean; readonly underline?: boolean },
): string {
	if (!text) return "";
	let prefix = "";
	if (opts.bold) prefix += "\x1b[1m";
	if (opts.dim) prefix += "\x1b[2m";
	if (opts.italic) prefix += "\x1b[3m";
	if (opts.underline) prefix += "\x1b[4m";
	if (opts.fg) prefix += fgHex(opts.fg);
	if (opts.bg) prefix += bgHex(opts.bg);
	return prefix ? `${prefix}${text}${ANSI_RESET}` : text;
}

export function rampSpectrum(stops: readonly string[], t: number): string {
	if (stops.length === 0) return "#ffffff";
	if (stops.length === 1) return stops[0]!;
	const clamped = Math.max(0, Math.min(1, t));
	const scaled = clamped * (stops.length - 1);
	const i = Math.min(stops.length - 2, Math.floor(scaled));
	return blendHex(stops[i]!, stops[i + 1]!, scaled - i);
}

export function parseOsc11Background(reply: string): "dark" | "light" | null {
	const match = /(?:\x1b\]11;)?rgb:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\x07|\x1b\\)?/.exec(reply);
	if (!match) return null;
	const norm = (hex: string) => Number.parseInt(hex, 16) / (Math.pow(16, hex.length) - 1);
	const r = norm(match[1]!);
	const g = norm(match[2]!);
	const b = norm(match[3]!);
	return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.5 ? "light" : "dark";
}

export function detectTerminalTheme(setting: unknown): "dark" | "light" {
	if (setting === "light" || setting === "dark") return setting;
	const fgbg = process.env["COLORFGBG"] ?? "";
	const bgNum = Number.parseInt(fgbg.split(";").at(-1) ?? "", 10);
	if (Number.isFinite(bgNum)) {
		return bgNum >= 7 && bgNum !== 8 ? "light" : "dark";
	}
	return "dark";
}

export async function probeTerminalTheme(
	setting: unknown,
	input?: ReadStream | null,
	output?: WriteStream | null,
): Promise<"dark" | "light"> {
	if (setting === "light" || setting === "dark") return setting;
	const fallback = detectTerminalTheme(setting);
	if (!input?.isTTY || !output?.isTTY || process.platform === "win32" || process.env["CI"]) {
		return fallback;
	}
	const wasRaw = input.isRaw;
	return await new Promise<"dark" | "light">((resolve) => {
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let settled = false;
		const finish = (result: "dark" | "light", raw: Buffer) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			input.off("data", onData);
			try {
				input.setRawMode(wasRaw);
			} catch {}
			input.pause();
			// Preserve any user keystrokes typed during the 90ms startup probe.
			const text = raw.toString("latin1");
			const leftover = text.replace(/\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
			if (leftover.length > 0 && typeof input.unshift === "function") {
				try {
					input.unshift(Buffer.from(leftover, "latin1"));
				} catch {}
			}
			resolve(result);
		};
		const onData = (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			chunks.push(buf);
			totalBytes += buf.length;
			const combined = Buffer.concat(chunks, totalBytes);
			const text = combined.toString("latin1");
			if (/\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)/.test(text) || totalBytes >= 256) {
				finish(parseOsc11Background(text) ?? fallback, combined);
			}
		};
		const timer = setTimeout(() => {
			const combined = Buffer.concat(chunks, totalBytes);
			finish(parseOsc11Background(combined.toString("latin1")) ?? fallback, combined);
		}, 90);
		try {
			input.setRawMode(true);
			input.on("data", onData);
			input.resume();
			output.write("\x1b]11;?\x07");
		} catch {
			finish(fallback, Buffer.alloc(0));
		}
	});
}

export function isWideCodePoint(cp: number): boolean {
	if (cp < 0x1100) return false;
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3040 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

export function isCombiningCodePoint(cp: number): boolean {
	return (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		cp === 0x200d
	);
}

function codePointWidth(cp: number): number {
	if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (cp <= 0x7e) return 1;
	if (isCombiningCodePoint(cp)) return 0;
	return isWideCodePoint(cp) ? 2 : 1;
}

function classifyAsciiAndVt(text: string): "printable_ascii" | "no_vt" | "has_vt" {
	let purePrintableAscii = true;
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (c === 0x1b || (c >= 0x80 && c <= 0x9f)) {
			return "has_vt";
		}
		if (c < 0x20 || c > 0x7e) {
			purePrintableAscii = false;
		}
	}
	return purePrintableAscii ? "printable_ascii" : "no_vt";
}

export function charWidth(ch: string): number {
	const cp = ch.codePointAt(0);
	return cp === undefined ? 0 : codePointWidth(cp);
}

export function cellWidth(text: string): number {
	const kind = classifyAsciiAndVt(text);
	if (kind === "printable_ascii") return text.length;
	const plain = kind === "has_vt" ? stripVTControlCharacters(text) : text;
	let total = 0;
	for (let i = 0; i < plain.length; ) {
		const cp = plain.codePointAt(i)!;
		total += codePointWidth(cp);
		i += cp > 0xffff ? 2 : 1;
	}
	return total;
}

export function fitCells(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	const kind = classifyAsciiAndVt(text);
	if (kind === "printable_ascii") {
		if (text.length <= maxWidth) return text;
		return maxWidth === 1 ? "…" : `${text.slice(0, maxWidth - 1)}…`;
	}
	const plain = kind === "has_vt" ? stripVTControlCharacters(text) : text;
	let total = 0;
	let cutIndex = 0;
	let cutDone = false;
	for (let i = 0; i < plain.length; ) {
		const cp = plain.codePointAt(i)!;
		const step = cp > 0xffff ? 2 : 1;
		const w = codePointWidth(cp);
		if (!cutDone) {
			if (total + w > maxWidth - 1) {
				cutDone = true;
			} else {
				cutIndex = i + step;
			}
		}
		total += w;
		if (total > maxWidth) {
			return maxWidth === 1 ? "…" : `${plain.slice(0, cutIndex).replace(/\u200d+$/u, "")}…`;
		}
		i += step;
	}
	return text;
}

export function padCells(text: string, width: number): string {
	const gap = width - cellWidth(text);
	return gap > 0 ? text + " ".repeat(gap) : text;
}

const CJK_OPEN = new Set(Array.from("（「『【《〈〔［｛“‘"));
const CJK_CLOSE = new Set(Array.from("，。、；：！？）」』】》〉〕］｝”’…—·％"));

function isCjkChar(ch: string): boolean {
	const cp = ch.codePointAt(0) ?? 0;
	return (
		(cp >= 0x2e80 && cp <= 0x2fff) ||
		(cp >= 0x3040 && cp <= 0x30ff) ||
		(cp >= 0x3100 && cp <= 0x31ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xac00 && cp <= 0xd7af) ||
		(cp >= 0xf900 && cp <= 0xfaff)
	);
}

function tokenizeWrap(line: string): string[] {
	const tokens: string[] = [];
	const chars = Array.from(line);
	let i = 0;
	while (i < chars.length) {
		const ch = chars[i]!;
		if (ch === " " || ch === "\t") {
			let ws = ch === "\t" ? "  " : ch;
			i += 1;
			while (i < chars.length && (chars[i] === " " || chars[i] === "\t")) {
				ws += chars[i] === "\t" ? "  " : " ";
				i += 1;
			}
			tokens.push(ws);
			continue;
		}
		if (CJK_OPEN.has(ch) || isCjkChar(ch)) {
			let tok = "";
			while (i < chars.length && CJK_OPEN.has(chars[i]!)) {
				tok += chars[i]!;
				i += 1;
			}
			if (i < chars.length && !/\s/.test(chars[i]!)) {
				tok += chars[i]!;
				i += 1;
			}
			while (i < chars.length && CJK_CLOSE.has(chars[i]!)) {
				tok += chars[i]!;
				i += 1;
			}
			tokens.push(tok);
			continue;
		}
		let word = ch;
		i += 1;
		while (i < chars.length && !/\s/.test(chars[i]!) && !CJK_OPEN.has(chars[i]!) && !isCjkChar(chars[i]!)) {
			word += chars[i]!;
			i += 1;
		}
		while (i < chars.length && CJK_CLOSE.has(chars[i]!)) {
			word += chars[i]!;
			i += 1;
		}
		tokens.push(word);
	}
	return tokens;
}

export function wrapCjkText(text: string, maxWidth: number): string[] {
	const width = Math.max(8, maxWidth);
	const result: string[] = [];
	for (const rawLine of text.split("\n")) {
		if (!rawLine) {
			result.push("");
			continue;
		}
		const tokens = tokenizeWrap(rawLine);
		let current = "";
		let currentW = 0;
		for (const tok of tokens) {
			const tokW = cellWidth(tok);
			if (currentW === 0 && /^\s+$/.test(tok) && tokW <= width) {
				current += tok;
				currentW += tokW;
				continue;
			}
			if (currentW + tokW <= width) {
				current += tok;
				currentW += tokW;
				continue;
			}
			if (current.trimEnd().length > 0) {
				result.push(current.trimEnd());
				current = "";
				currentW = 0;
				if (/^\s+$/.test(tok)) continue;
			} else if (current.length > 0 && tokW <= width) {
				// Leading indentation + token exceeds width, while token alone fits on a fresh line.
				result.push(current);
				current = tok;
				currentW = tokW;
				continue;
			}
			if (tokW <= width) {
				current = tok;
				currentW = tokW;
			} else {
				for (const ch of Array.from(tok)) {
					const cw = charWidth(ch);
					if (currentW + cw > width && current.length > 0) {
						result.push(current.replace(/\u200d+$/u, ""));
						current = ch;
						currentW = cw;
					} else {
						current += ch;
						currentW += cw;
					}
				}
			}
		}
		result.push(current);
	}
	return result;
}

const BRAND_MARK = [
	"  ██████▛",
	" ▐█▌     ",
	" ██      ",
	" █████▛  ",
	"▐█▌      ",
	"██       ",
] as const;

const BRAND_TONE = [
	"  rrrrrrr",
	" fff     ",
	" ff      ",
	" rrrrrr  ",
	"rrr      ",
	"rr       ",
] as const;

const BRAND_WIDTH = Math.max(...BRAND_MARK.map((row) => row.length));

export function renderBrandMark(palette: TuiPalette): string[] {
	return BRAND_MARK.map((cells, rowIdx) => {
		const tone = BRAND_TONE[rowIdx] ?? "";
		let out = "";
		for (let i = 0; i < cells.length; i += 1) {
			const ch = cells[i] ?? " ";
			if (ch === " ") {
				out += " ";
			} else {
				const t = tone[i] === "f" ? 0 : 0.5;
				out += styleText(ch, { fg: rampSpectrum(palette.spectrum, t) });
			}
		}
		return out + " ".repeat(Math.max(0, BRAND_WIDTH - cells.length));
	});
}

export function renderBrandBanner(
	palette: TuiPalette,
	version: string,
	infoLines: readonly string[],
	columns: number,
	drawn = true,
): string[] {
	const head = `${styleText("FreeHandTS", { fg: palette.text, bold: true })}  ${styleText(`v${version}`, { fg: palette.dim })}`;
	const slogan = styleText("Give the model a freehand!", { fg: palette.dim, italic: true });
	const useMark = drawn && columns >= BRAND_WIDTH + 28;
	const room = Math.max(20, columns - (useMark ? BRAND_WIDTH + 6 : 4));
	const styledInfo = infoLines.map((line) => styleText(fitCells(line, room), { fg: palette.dim }));
	const beside = ["", head, slogan, "", ...styledInfo];

	if (!useMark) {
		return beside.slice(1).map((line) => (line ? `  ${line}` : ""));
	}
	const markRows = renderBrandMark(palette);
	const totalRows = Math.max(markRows.length, beside.length);
	const out: string[] = [];
	for (let i = 0; i < totalRows; i += 1) {
		const left = markRows[i] ?? " ".repeat(BRAND_WIDTH);
		const right = beside[i] ?? "";
		out.push(right ? `  ${left}   ${right}` : `  ${left}`);
	}
	return out;
}

export function formatShortPath(fullPath: string): string {
	const home = process.env["HOME"] || process.env["USERPROFILE"] || "";
	if (home && fullPath.startsWith(home)) {
		const rest = fullPath.slice(home.length);
		if (!rest || rest.startsWith("/") || rest.startsWith("\\")) {
			return `~${rest}`;
		}
	}
	return fullPath;
}

export function shimmerText(text: string, nowSec: number, palette: TuiPalette): string {
	const chars = Array.from(text);
	if (chars.length === 0) return "";
	const sweepPos = ((nowSec * 1.1) % 2.4) - 0.6;
	if (sweepPos < -0.25 || sweepPos > 1.25) {
		return styleText(text, { fg: palette.text });
	}
	const highlight = palette.mode === "dark" ? "#FFFFFF" : palette.accent;
	let out = "";
	let runText = "";
	let runColor = "";
	let runBold = false;
	const flush = () => {
		if (runText) out += styleText(runText, { fg: runColor, bold: runBold });
		runText = "";
	};
	for (let i = 0; i < chars.length; i += 1) {
		const x = chars.length > 1 ? i / (chars.length - 1) : 0;
		const dist = Math.abs(x - sweepPos);
		const glow = Math.max(0, 1 - dist / 0.22);
		const color = glow > 0.08 ? blendHex(palette.text, highlight, glow * 0.85) : palette.text;
		const bold = glow > 0.55;
		if (color === runColor && bold === runBold) {
			runText += chars[i]!;
		} else {
			flush();
			runText = chars[i]!;
			runColor = color;
			runBold = bold;
		}
	}
	flush();
	return out;
}
