export interface MeterPalette {
	readonly text: string;
	readonly dim: string;
	readonly rule: string;
	readonly accent: string;
	readonly ok: string;
	readonly warn: string;
	readonly err: string;
}

export const PALETTES: Readonly<Record<"dark" | "light", MeterPalette>> = {
	dark: {
		text: "#e6e8ee",
		dim: "#7c8394",
		rule: "#2d323e",
		accent: "#6ea8fe",
		ok: "#57ab5a",
		warn: "#c69026",
		err: "#e5534b",
	},
	light: {
		text: "#1f2328",
		dim: "#656d76",
		rule: "#d0d7de",
		accent: "#0969da",
		ok: "#1a7f37",
		warn: "#9a6700",
		err: "#cf222e",
	},
};

export type BarKind = "line" | "wide" | "block";

export interface TerminalCell {
	ch: string;
	fg?: string;
	bg?: string;
	bold?: boolean;
}

export const SLAM_FPS = 30;
export const SLAM_ARM = 16;
export const SLAM_GO = 30;
export const SLAM_HIT = 44;
export const SLAM_END = 90;
export const SLAM_TRAVEL = 10;
export const SLAM_WAIT = 60;
export const SLAM_HOLD = 45;
export const SLAM_TOTAL = 2 * SLAM_TRAVEL + SLAM_WAIT + SLAM_END + SLAM_HOLD;
export const SLAM_STAGE_ROWS = 4;

const SWEEP_SEC = 3.0;
const PULSE_SEC = 1.2;
const WHITE = "#ffffff";
const BLOCK_PARTS = " ▏▎▍▌▋▊▉█";

function clamp01(t: number): number {
	return Math.max(0, Math.min(1, t));
}

function parseHexRgb(hex: string): readonly [number, number, number] {
	const clean = hex.startsWith("#") ? hex.slice(1) : hex;
	const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
	const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
	const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
	return [r, g, b];
}

function toHexByte(n: number): string {
	return Math.max(0, Math.min(255, Math.round(n)))
		.toString(16)
		.padStart(2, "0");
}

export function blendHex(a: string, b: string, t: number): string {
	const u = clamp01(t);
	const [r1, g1, b1] = parseHexRgb(a);
	const [r2, g2, b2] = parseHexRgb(b);
	return `#${toHexByte(r1 + (r2 - r1) * u)}${toHexByte(g1 + (g2 - g1) * u)}${toHexByte(b1 + (b2 - b1) * u)}`;
}

export function oklchFromHex(hex: string): readonly [number, number, number] {
	const [r8, g8, b8] = parseHexRgb(hex);
	const lin = (c8: number) => {
		const v = c8 / 255;
		return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
	};
	const r = lin(r8);
	const g = lin(g8);
	const b = lin(b8);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
	const oa = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const ob = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return [L, Math.hypot(oa, ob), Math.atan2(ob, oa)];
}

export function hexFromOklch(L: number, C: number, h: number): string | null {
	const oa = C * Math.cos(h);
	const ob = C * Math.sin(h);
	const l = Math.pow(L + 0.3963377774 * oa + 0.2158037573 * ob, 3);
	const m = Math.pow(L - 0.1055613458 * oa - 0.0638541728 * ob, 3);
	const s = Math.pow(L - 0.0894841775 * oa - 1.291485548 * ob, 3);
	const rgb = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	] as const;
	if (rgb.some((v) => v < -1e-4 || v > 1 + 1e-4)) {
		return null;
	}
	const srgbByte = (v: number) => {
		const clamped = clamp01(v);
		const enc = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
		return toHexByte(enc * 255);
	};
	return `#${srgbByte(rgb[0])}${srgbByte(rgb[1])}${srgbByte(rgb[2])}`;
}

export function tintOklch(grey: string, colour: string, t: number, lift: number = 0): string {
	const u = clamp01(t);
	const [l0] = oklchFromHex(grey);
	const [l1, c1, h] = oklchFromHex(colour);
	const L = l0 + (l1 + lift - l0) * u;
	let C = c1 * u;
	while (C > 0 && hexFromOklch(L, C, h) === null) {
		C -= 0.005;
	}
	return hexFromOklch(L, Math.max(0, C), h) ?? blendHex(grey, colour, u);
}

export function isDarkPalette(p: MeterPalette): boolean {
	return oklchFromHex(p.text)[0] > 0.6;
}

function hotColor(p: MeterPalette): string {
	return isDarkPalette(p) ? WHITE : p.text;
}

function smoothstep(u: number): number {
	const c = clamp01(u);
	return c * c * (3 - 2 * c);
}

export function shimmerColors(count: number, secs: number, p: MeterPalette): string[] {
	const peak = isDarkPalette(p) ? WHITE : p.text;
	const period = Math.max(SWEEP_SEC, (count + 8) / 9);
	const centre = ((secs % period) / period) * (count + 8) - 4;
	const out: string[] = [];
	for (let i = 0; i < count; i += 1) {
		const lit = Math.pow(Math.max(0, 1 - Math.abs(i - centre) / 5), 1.2);
		out.push(blendHex(p.dim, peak, 0.9 * lit));
	}
	return out;
}

export function barWidth(columns: number, kind: BarKind = "line"): number {
	if (columns < 72) return 0;
	if (kind === "wide") {
		return columns < 90 ? 16 : columns < 100 ? 24 : columns < 140 ? 40 : 48;
	}
	return columns < 90 ? 12 : columns < 100 ? 16 : columns < 140 ? 24 : 32;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

interface SparkSpec {
	readonly vx: number;
	readonly vy: number;
	readonly life: number;
	readonly delay: number;
}

export class ContextSlam {
	public readonly a: number;
	public readonly b: number;
	public readonly note: string;
	public readonly doingLabel: string;
	public readonly doneLabel: string;
	public readonly startSec: number;
	public readonly sparks: readonly SparkSpec[];
	public readonly topSpeed: number;

	public constructor(options: {
		readonly beforeShare: number;
		readonly afterShare: number;
		readonly note?: string;
		readonly startSec?: number;
		readonly byModel?: boolean;
	}) {
		this.a = clamp01(options.beforeShare) * 100;
		this.b = clamp01(options.afterShare) * 100;
		this.note = options.note ?? "";
		const byModel = options.byModel ?? true;
		this.doingLabel = byModel ? "The model is editing its own context" : "Loading your edited context";
		this.doneLabel = byModel ? "The model edited its own context" : "You edited the context";
		this.startSec = options.startSec ?? performance.now() / 1000;

		const rnd = mulberry32(44);
		const sparks: SparkSpec[] = [];
		for (let i = 0; i < 24; i += 1) {
			const ang = rnd() * Math.PI * 2;
			const v = 0.5 + rnd() * 1.2;
			sparks.push({
				vx: Math.cos(ang) * v * 1.3,
				vy: Math.sin(ang) * v * 0.22,
				life: 14 + rnd() * 16,
				delay: rnd() * 3,
			});
		}
		this.sparks = sparks;

		let maxSpd = 0;
		for (let f = SLAM_GO; f <= SLAM_HIT; f += 1) {
			maxSpd = Math.max(maxSpd, Math.abs(this.edge(f) - this.edge(f - 1)));
		}
		this.topSpeed = maxSpd || 1;
	}

	public clock(nowSec?: number): number {
		const t = nowSec ?? performance.now() / 1000;
		return (t - this.startSec) * SLAM_FPS;
	}

	public isDone(nowSec?: number): boolean {
		return this.clock(nowSec) >= SLAM_TOTAL;
	}

	public resultLine(p: MeterPalette): TerminalCell[] {
		const cells: TerminalCell[] = [
			{ ch: " " },
			{ ch: "◆", fg: p.text },
			{ ch: " " },
			...[...this.doneLabel].map((ch): TerminalCell => ({ ch, fg: p.text, bold: true })),
		];
		if (this.note) {
			cells.push(...[..." · "].map((ch): TerminalCell => ({ ch, fg: p.dim })));
			cells.push(...[...this.note].map((ch): TerminalCell => ({ ch, fg: p.text })));
		}
		return cells;
	}

	public edge(f: number): number {
		if (f < SLAM_ARM) return this.a;
		const pull = Math.min(2.5, (100 - this.a) / 2);
		if (f < SLAM_GO) {
			return this.a + pull * (1 - Math.pow(1 - (f - SLAM_ARM) / (SLAM_GO - SLAM_ARM), 3));
		}
		if (f < SLAM_HIT) {
			return this.a + pull + (this.b - this.a - pull) * Math.pow((f - SLAM_GO) / (SLAM_HIT - SLAM_GO), 4);
		}
		const t = f - SLAM_HIT;
		return Math.max(0, this.b + 2.6 * Math.exp(-t / 5) * Math.sin(t * 0.8));
	}
}

export function renderBarCells(options: {
	readonly pct: number;
	readonly n: number;
	readonly palette: MeterPalette;
	readonly heat?: number;
	readonly head?: number;
	readonly trail?: number;
	readonly glint?: number;
	readonly afterglow?: number;
	readonly freed?: number;
	readonly kind?: BarKind;
}): TerminalCell[] {
	const { pct, n, palette: p } = options;
	const heat = options.heat ?? 0;
	const head = options.head ?? 0;
	const trail = options.trail ?? 0;
	const glint = options.glint ?? 0;
	const afterglow = options.afterglow ?? 0;
	const freed = options.freed ?? 0;
	const kind = options.kind ?? "line";
	const accent = p.accent.toLowerCase();

	if (kind === "block") {
		const ke = Math.max((pct / 100) * n, pct > 0.25 ? 1 / 8 : 0);
		const edge = Math.max(0, Math.min(n - 1, Math.ceil(ke) - 1));
		const cells: TerminalCell[] = [];
		for (let k = 0; k < n; k += 1) {
			const toward = Math.min(1, (k + 0.5) / Math.max(ke, 1));
			let fill = blendHex(accent, WHITE, heat * (0.2 + 0.65 * toward * toward));
			if (k === edge && head > 0.02) fill = blendHex(fill, WHITE, head);
			const g = glint * Math.max(0, 1 - Math.abs(k + 0.5 - ke) / 4);
			if (g > 0.05) fill = blendHex(fill, WHITE, g);

			let track = p.rule;
			const d = k + 0.5 - ke;
			if (trail > 0.5 && d > 0 && d < trail) {
				track = blendHex(track, blendHex(accent, WHITE, 0.55 + heat * 0.4), Math.pow(1 - d / trail, 1.1));
			} else if (afterglow > 0 && k < freed && d > 0) {
				track = blendHex(track, accent, 0.4 * afterglow * Math.max(0, 1 - d / Math.max(2, (freed - ke) * 0.7)));
			}
			const eighths = Math.round(clamp01(ke - k) * 8);
			if (eighths >= 8) cells.push({ ch: "█", fg: fill });
			else if (eighths <= 0) cells.push({ ch: "█", fg: track });
			else cells.push({ ch: BLOCK_PARTS[eighths] ?? "▍", fg: fill, bg: track });
		}
		return cells;
	}

	const ke = (pct / 100) * n;
	const ek = Math.min(n - 1, Math.trunc(ke));
	const fr = ke - Math.trunc(ke);
	const last = Math.max(fr >= 0.5 || ke >= n ? ek : ek - 1, pct >= 0.5 ? 0 : -1);
	const cells: TerminalCell[] = [];
	for (let k = 0; k < n; k += 1) {
		if (k <= last) {
			const toward = Math.min(1, (k + 0.5) / Math.max(ke, 1));
			let c = blendHex(accent, WHITE, heat * (0.2 + 0.65 * toward * toward));
			if (k === last && head > 0.02) c = blendHex(c, WHITE, head);
			cells.push({ ch: "━", fg: c });
			continue;
		}
		let c = p.rule;
		const d = k + 0.5 - ke;
		if (trail > 0.5 && d < trail) {
			c = blendHex(c, blendHex(accent, WHITE, 0.55 + heat * 0.4), Math.pow(1 - d / trail, 1.1));
		} else if (afterglow > 0 && k < freed) {
			c = blendHex(c, accent, 0.4 * afterglow * Math.max(0, 1 - d / Math.max(2, (freed - ke) * 0.7)));
		}
		cells.push({ ch: "━", fg: c });
	}
	if (glint > 0.05) {
		for (let k = 0; k < cells.length; k += 1) {
			const cell = cells[k]!;
			const g = glint * Math.max(0, 1 - Math.abs(k + 0.5 - ke) / 4);
			if (g > 0.05 && cell.fg) {
				cell.fg = blendHex(cell.fg, WHITE, g);
			}
		}
	}
	return cells;
}

export function renderFooterCells(
	levelShare: number,
	n: number,
	palette: MeterPalette,
	kind: BarKind = "line",
): TerminalCell[] {
	const clamped = clamp01(levelShare);
	const pctLabel = `${String(Math.round(clamped * 100)).padStart(3)}%`;
	return [
		...renderBarCells({ pct: clamped * 100, n, palette, kind }),
		{ ch: " " },
		...[...pctLabel].map((ch): TerminalCell => ({ ch, fg: palette.dim })),
	];
}

export function renderSlamStage(options: {
	readonly slam: ContextSlam;
	readonly width: number;
	readonly palette: MeterPalette;
	readonly originCol: number;
	readonly originWidth: number;
	readonly nowSec?: number;
	readonly kind?: BarKind;
}): TerminalCell[][] {
	const { slam, width, palette: p, originCol, originWidth } = options;
	const kind = options.kind ?? "line";
	const g = slam.clock(options.nowSec);
	const f = g - SLAM_TRAVEL - SLAM_WAIT;
	const rows: TerminalCell[][] = Array.from({ length: SLAM_STAGE_ROWS }, () =>
		Array.from({ length: width }, (): TerminalCell => ({ ch: " " })),
	);
	const tx = 10;
	const tn = originWidth;

	let x = tx;
	let n = Math.max(4, tn);
	let pct = slam.a;
	let heat = 0;
	let head = 0;
	let trail = 0;
	let glint = 0;
	let afterglow = 0;
	let hit = false;

	if (g < SLAM_TRAVEL) {
		const u = smoothstep(g / SLAM_TRAVEL);
		x = Math.round(originCol + (tx - originCol) * u);
		n = Math.max(4, Math.round(originWidth + (tn - originWidth) * u));
	} else if (f < SLAM_END + SLAM_HOLD) {
		hit = f >= SLAM_HIT;
		const ht = f - SLAM_HIT;
		pct = slam.edge(f);
		const span = Math.max(slam.a / Math.max(slam.b, 0.1) - 1, 0.01);
		const fade = hit ? Math.max(0, 1 - ht / (SLAM_END - SLAM_HIT - 6)) : 1;
		heat =
			fade *
			(hit
				? Math.exp(-ht / 14)
				: f < SLAM_GO
					? 0.12 * clamp01((f - SLAM_ARM) / (SLAM_GO - SLAM_ARM))
					: Math.max(0.12, (slam.a / Math.max(pct, slam.b, 0.1) - 1) / span));
		const speed = hit ? 0 : Math.abs(slam.edge(f) - slam.edge(f - 1)) / slam.topSpeed;
		head =
			fade *
			(hit
				? Math.exp(-ht / 5)
				: 0.3 * clamp01((f - SLAM_ARM) / (SLAM_GO - SLAM_ARM)) + 0.7 * Math.min(1, speed * 1.5));
		trail = Math.min(n * 0.5, speed * n * 0.6);
		glint = hit && ht < 9 ? Math.exp(-ht / 2.2) : 0;
		afterglow = !hit && f >= SLAM_GO ? 1 : 0;
	} else {
		const u = smoothstep((g - SLAM_TRAVEL - SLAM_WAIT - SLAM_END - SLAM_HOLD) / SLAM_TRAVEL);
		pct = slam.b;
		x = Math.round(tx + (originCol - tx) * u);
		n = Math.max(4, Math.round(tn + (originWidth - tn) * u));
	}
	x = Math.max(0, Math.min(x, Math.max(0, width - n - 6)));

	let label: TerminalCell[];
	if (f >= SLAM_HIT) {
		label = slam.resultLine(p);
		label[1] = {
			ch: "◆",
			fg: blendHex(p.text, hotColor(p), Math.exp(-(f - SLAM_HIT) / 4)),
			bold: f - SLAM_HIT < 12,
		};
	} else {
		const secs = g / SLAM_FPS;
		const pulse = 0.5 - 0.5 * Math.cos((2 * Math.PI * secs) / PULSE_SEC);
		const glyphs = ["◇", "◈", "◆"] as const;
		const mark: TerminalCell = {
			ch: glyphs[Math.min(2, Math.trunc(pulse * 3))] ?? "◈",
			fg: blendHex(p.dim, hotColor(p), 0.2 + 0.8 * pulse),
			bold: pulse > 0.66,
		};
		const colors = shimmerColors(slam.doingLabel.length, secs, p);
		label = [
			{ ch: " " },
			mark,
			{ ch: " " },
			...[...slam.doingLabel].map((ch, idx): TerminalCell => ({ ch, fg: colors[idx] ?? p.dim })),
		];
	}

	const row1 = rows[1]!;
	const row2 = rows[2]!;
	for (let i = 0; i < Math.min(label.length, width); i += 1) {
		row1[i] = label[i]!;
	}
	if (x >= 8) {
		const word = "context";
		for (let i = 0; i < word.length; i += 1) {
			const col = x - 8 + i;
			if (col >= 0 && col < width) row2[col] = { ch: word[i]!, fg: p.dim };
		}
	}
	const barCells = renderBarCells({
		pct,
		n,
		palette: p,
		heat,
		head,
		trail,
		glint,
		afterglow,
		freed: (slam.a / 100) * n,
		kind,
	});
	for (let i = 0; i < barCells.length; i += 1) {
		if (x + i < width) row2[x + i] = barCells[i]!;
	}
	const numText = `${String(Math.round(pct)).padStart(3)}%`;
	const numColor = blendHex(p.dim, hotColor(p), heat);
	for (let i = 0; i < numText.length; i += 1) {
		if (x + n + 1 + i < width) {
			row2[x + n + 1 + i] = { ch: numText[i]!, fg: numColor, bold: heat > 0.3 };
		}
	}

	if (hit) {
		const ht = f - SLAM_HIT;
		const tip = x + (slam.b / 100) * n;
		const litAt = new Map<string, { readonly cx: number; readonly cy: number; readonly lit: number; readonly glyph: string }>();
		for (const sp of slam.sparks) {
			const lt = ht - sp.delay;
			if (lt < 0.5 || lt > sp.life) continue;
			for (const [back, dim] of [
				[0, 1],
				[1, 0.5],
				[2, 0.22],
			] as const) {
				const u = lt - back;
				if (u < 0) continue;
				const k = (1 - Math.pow(0.86, u)) / 0.14;
				const sx = tip + sp.vx * k;
				const sy = 2.5 + sp.vy * k + 0.006 * u * u;
				const cx = Math.trunc(sx);
				const cy = Math.floor(sy);
				if (cy < 0 || cy >= SLAM_STAGE_ROWS || cx < 0 || cx >= width) continue;
				const lit = (1 - lt / sp.life) * dim;
				const glyph = sy - cy < 0.36 ? "˙" : sy - cy < 0.64 ? "·" : ".";
				const key = `${cx}:${cy}`;
				const prev = litAt.get(key);
				if (!prev || lit > prev.lit) {
					litAt.set(key, { cx, cy, lit, glyph });
				}
			}
		}
		const textEnd = label.length + 1;
		for (const { cx, cy, lit, glyph } of litAt.values()) {
			const targetRow = rows[cy]!;
			if (targetRow[cx]?.ch === " " && !(cy === 1 && cx < textEnd)) {
				targetRow[cx] = {
					ch: glyph,
					fg: blendHex(blendHex(p.rule, p.accent, 0.4), blendHex(p.accent, hotColor(p), lit), 0.3 + 0.7 * lit),
					bold: lit > 0.7,
				};
			}
		}
		if (ht < 8) {
			const shake = Math.max(-1, Math.min(1, Math.round((mulberry32(Math.trunc(f))() - 0.5) * 3.2 * Math.exp(-ht / 3.5))));
			if (shake !== 0) {
				for (let r = 0; r < rows.length; r += 1) {
					const row = rows[r]!;
					rows[r] = shake > 0 ? [{ ch: " " }, ...row.slice(0, -1)] : [...row.slice(1), { ch: " " }];
				}
			}
		}
	}
	return rows;
}

export function cellsToAnsi(cells: readonly TerminalCell[]): string {
	let out = "";
	let curStyle = "";
	for (const cell of cells) {
		const sgrParts: string[] = [];
		if (cell.bold) sgrParts.push("1");
		if (cell.fg) {
			const [r, g, b] = parseHexRgb(cell.fg);
			sgrParts.push(`38;2;${r};${g};${b}`);
		}
		if (cell.bg) {
			const [r, g, b] = parseHexRgb(cell.bg);
			sgrParts.push(`48;2;${r};${g};${b}`);
		}
		const nextStyle = sgrParts.join(";");
		if (nextStyle !== curStyle) {
			out += nextStyle ? `\x1b[0;${nextStyle}m` : "\x1b[0m";
			curStyle = nextStyle;
		}
		out += cell.ch;
	}
	if (curStyle) {
		out += "\x1b[0m";
	}
	return out;
}
