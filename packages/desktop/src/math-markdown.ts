import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import temml from "temml";

export const MAX_MATH_SOURCE_LENGTH = 12_000;
const MAX_BRACE_DEPTH = 64;
const MAX_MATH_EXPAND = 100;
const MAX_MATH_SIZE: [number, number] = [10, 10];

// Disallow TeX macro definitions, file I/O, HTML injection extensions, and global state mutators.
const DISALLOWED_MATH_COMMANDS =
	/\\(?:def|gdef|edef|xdef|newcommand|renewcommand|providecommand|DeclareMathOperator|let|global|futurelet|catcode|expandafter|csname|endcsname|input|include|write|read|openin|openout|href|url|htmlClass|htmlStyle|htmlData|htmlId|includegraphics|class|style|cssId)(?![A-Za-z])/;

// Environments that represent display math even without surrounding $$/\[...\].
const BARE_ENV_START_RE = /^ {0,3}\\begin\{(equation\*?|align\*?|gather\*?)\}/;
const BLOCK_DELIM_START_RE = /^ {0,3}(\$\$|\\\[)/;
const BLOCK_SEARCH_RE = /\n {0,3}(?:\$\$|\\\[|\\begin\{(?:equation\*?|align\*?|gather\*?)\})/;

const INLINE_PAREN_RE = /^\\\(([\s\S]+?)\\\)/;
const INLINE_BRACKET_RE = /^\\\[([\s\S]+?)\\\]/;
const INLINE_DOUBLE_RE = /^\$\$([\s\S]+?)(?<=(?<!\\)(?:\\\\)*)\$\$/;
const INLINE_SINGLE_RE = /^\$(?=\S)((?:\\\$|[^$\n])+?)(?<=\S)(?<!\\)\$(?![\w$({])/;
const INLINE_START_RE = /\$|\\\(|\\\[/;

// Short names, numbers and punctuation with no 3+ letter prose word are math: f(x), O(n), (a, b), -x, n!.
const PLAIN_MATH_RE = /^(?=.*[A-Za-z\d])(?!.*[A-Za-z]{3})[A-Za-z\d'()[\],.!:;*/\s-]+$/;

// GFM table delimiter row validation
const TABLE_DELIMITER_ROW_RE = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const TABLE_ALIGN_RIGHT_RE = /^ *-+: *$/;
const TABLE_ALIGN_CENTER_RE = /^ *:-+: *$/;
const TABLE_ALIGN_LEFT_RE = /^ *:-+ *$/;

export interface MathBlockToken {
	readonly type: "mathBlock";
	readonly raw: string;
	readonly text: string;
	readonly formulaRaw: string;
	readonly display: true;
	readonly block: true;
}

export interface MathInlineToken {
	readonly type: "mathInline";
	readonly raw: string;
	readonly text: string;
	readonly display: boolean;
	readonly block: false;
}

export interface MathParagraphToken {
	readonly type: "mathParagraph";
	readonly raw: string;
	readonly tokens: Token[];
}

export type MathToken = MathBlockToken | MathInlineToken | MathParagraphToken;

export function isMathBlockToken(token: Token): token is MathBlockToken {
	return token.type === "mathBlock";
}

export function isMathInlineToken(token: Token): token is MathInlineToken {
	return token.type === "mathInline";
}

export function isMathParagraphToken(token: Token): token is MathParagraphToken {
	return token.type === "mathParagraph";
}

export function looksLikeMath(source: string): boolean {
	const trimmed = source.trim();
	if (!trimmed) return false;
	if (/^\d+$/.test(trimmed) || /^[A-Za-z]$/.test(trimmed)) return true;
	if (/^\d+([.,]\d+)?$/.test(trimmed)) return false;
	return (
		/[\\^_=+<>{}|]|^[A-Za-z]{1,2}('*)$|^[A-Za-z]\w?\s*[-*/]\s*\w|\d/.test(source) ||
		PLAIN_MATH_RE.test(source)
	);
}

function exceedsBraceDepth(source: string): boolean {
	let depth = 0;
	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i];
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "{") {
			depth += 1;
			if (depth > MAX_BRACE_DEPTH) return true;
		} else if (ch === "}") {
			depth = Math.max(0, depth - 1);
		}
	}
	return false;
}

export function isAllowedMathSource(source: string): boolean {
	const trimmed = source.trim();
	if (!trimmed || trimmed.length > MAX_MATH_SOURCE_LENGTH) return false;
	if (DISALLOWED_MATH_COMMANDS.test(trimmed)) return false;
	if (exceedsBraceDepth(trimmed)) return false;
	return true;
}

function temmlOptions(displayMode: boolean): {
	readonly displayMode: boolean;
	readonly annotate: boolean;
	readonly throwOnError: boolean;
	readonly trust: boolean;
	readonly strict: boolean;
	readonly wrap: "none";
	readonly xml: boolean;
	readonly maxExpand: number;
	readonly maxSize: [number, number];
	readonly macros: Record<string, string>;
} {
	return {
		displayMode,
		annotate: true,
		throwOnError: true,
		trust: false,
		strict: false,
		wrap: "none",
		xml: false,
		maxExpand: MAX_MATH_EXPAND,
		maxSize: MAX_MATH_SIZE,
		macros: {},
	};
}

/**
 * Compiles TeX math into pure MathML string using restrictive Temml defaults.
 * Returns null if the expression is disallowed, oversized, or malformed.
 */
export function renderMathToString(source: string, displayMode: boolean): string | null {
	const trimmed = source.trim();
	if (!isAllowedMathSource(trimmed)) return null;
	try {
		const html = temml.renderToString(trimmed, temmlOptions(displayMode));
		if (!html.includes("<math")) return null;
		return html;
	} catch {
		return null;
	}
}

export interface RenderableMathSpec {
	readonly source: string;
	readonly raw: string;
	readonly display: boolean;
	readonly block: boolean;
}

function createMathFallbackElement(spec: RenderableMathSpec, doc: Document): HTMLElement {
	const code = doc.createElement("code");
	code.className = spec.display ? "math display m-src" : "math m-src";
	code.textContent = spec.source;
	code.dataset.mathRaw = spec.raw;
	code.dataset.mathSource = spec.source;
	return code;
}

/**
 * Renders a math expression directly into native MathML DOM nodes (no innerHTML).
 * Falls back to an escaped <code> element containing the original TeX source on any failure.
 */
export function renderMathElement(spec: RenderableMathSpec, doc: Document = document): HTMLElement {
	const trimmed = spec.source.trim();
	if (!isAllowedMathSource(trimmed)) {
		return createMathFallbackElement({ ...spec, source: trimmed }, doc);
	}
	const container = doc.createElement(spec.block ? "div" : "span");
	container.className = spec.display ? "math display" : "math";
	container.title = trimmed;
	container.dataset.mathRaw = spec.raw;
	container.dataset.mathSource = trimmed;
	try {
		temml.render(trimmed, container, temmlOptions(spec.display));
		const mathEl = container.querySelector("math");
		if (!mathEl) return createMathFallbackElement({ ...spec, source: trimmed }, doc);
		mathEl.setAttribute("display", spec.display ? "block" : "inline");
		return container;
	} catch {
		return createMathFallbackElement({ ...spec, source: trimmed }, doc);
	}
}

function hasEvenPrecedingBackslashes(text: string, index: number): boolean {
	let count = 0;
	for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
		count += 1;
	}
	return count % 2 === 0;
}

function findUnescapedDelimiter(text: string, delimiter: string, from = 0, limit = text.length): number {
	const cap = Math.min(text.length, limit);
	let idx = text.indexOf(delimiter, from);
	while (idx >= 0 && idx < cap) {
		if (hasEvenPrecedingBackslashes(text, idx)) return idx;
		idx = text.indexOf(delimiter, idx + 1);
	}
	return -1;
}

function matchInlineMathAt(text: string, index: number): number {
	const slice = text.slice(index);
	const mParen = INLINE_PAREN_RE.exec(slice);
	if (mParen && hasEvenPrecedingBackslashes(text, index)) return mParen[0].length;
	const mBracket = INLINE_BRACKET_RE.exec(slice);
	if (mBracket && hasEvenPrecedingBackslashes(text, index)) return mBracket[0].length;
	const mDouble = INLINE_DOUBLE_RE.exec(slice);
	if (mDouble && hasEvenPrecedingBackslashes(text, index)) return mDouble[0].length;
	if (
		text[index] === "$" &&
		hasEvenPrecedingBackslashes(text, index) &&
		(index === 0 || !/[\w$]/.test(text[index - 1]!))
	) {
		const mSingle = INLINE_SINGLE_RE.exec(slice);
		if (mSingle?.[1] && looksLikeMath(mSingle[1])) return mSingle[0].length;
	}
	return 0;
}

/**
 * Splits a GFM table row into cells without breaking on `|` or stripping `\|`
 * inside inline code spans or inline math expressions.
 */
export function splitMathAwareTableCells(row: string, expectedCount?: number): string[] {
	let text = row.trim();
	if (text.startsWith("|")) text = text.slice(1);
	// Strip a trailing unescaped pipe only if it is not inside math/code.
	const cells: string[] = [];
	let cell = "";
	let i = 0;

	while (i < text.length) {
		const ch = text[i]!;

		// Inline code span (matching exact backtick run length)
		if (ch === "`") {
			let ticks = 1;
			while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
			const closeMarker = "`".repeat(ticks);
			let searchFrom = i + ticks;
			let close = -1;
			while (searchFrom < text.length) {
				const found = text.indexOf(closeMarker, searchFrom);
				if (found < 0) break;
				const beforeOk = found === 0 || text[found - 1] !== "`";
				const afterOk = found + ticks >= text.length || text[found + ticks] !== "`";
				if (beforeOk && afterOk) {
					close = found;
					break;
				}
				searchFrom = found + 1;
			}
			if (close >= 0) {
				cell += text.slice(i, close + ticks);
				i = close + ticks;
				continue;
			}
			cell += closeMarker;
			i += ticks;
			continue;
		}

		// Inline math span: keep `|` and `\|` intact inside the cell!
		if (ch === "$" || (ch === "\\" && (text[i + 1] === "(" || text[i + 1] === "["))) {
			const mathLen = matchInlineMathAt(text, i);
			if (mathLen > 0) {
				cell += text.slice(i, i + mathLen);
				i += mathLen;
				continue;
			}
		}

		// Escaped pipe outside code/math -> literal pipe in cell text
		if (ch === "\\" && text[i + 1] === "|") {
			cell += "|";
			i += 2;
			continue;
		}

		if (ch === "|") {
			// Trailing outer pipe at end of row
			if (text.slice(i + 1).trim() === "") {
				i = text.length;
				break;
			}
			cells.push(cell.trim());
			cell = "";
			i += 1;
			continue;
		}

		cell += ch;
		i += 1;
	}
	cells.push(cell.trim());

	if (expectedCount !== undefined) {
		if (cells.length > expectedCount) {
			cells.splice(expectedCount);
		} else {
			while (cells.length < expectedCount) cells.push("");
		}
	}
	return cells;
}

function isTableRowInterrupt(line: string): boolean {
	if (!line.trim()) return true;
	if (/^ {0,3}(?:```+|~~~+|#{1,6}[ \t]|>|(?:[-*_][ \t]*){3,}$)/.test(line)) return true;
	if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/.test(line)) return true;
	if (BLOCK_DELIM_START_RE.test(line) || BARE_ENV_START_RE.test(line)) return true;
	return false;
}

const mathBlockExtension: TokenizerAndRendererExtension = {
	name: "mathBlock",
	level: "block",
	start(src: string): number | undefined {
		const match = BLOCK_SEARCH_RE.exec(src);
		if (!match) return undefined;
		return match.index + (match[0][0] === "\n" ? 1 : 0);
	},
	tokenizer(src: string): MathBlockToken | MathParagraphToken | undefined {
		const open = BLOCK_DELIM_START_RE.exec(src);
		const bare = !open ? BARE_ENV_START_RE.exec(src) : null;
		if (!open && !bare) return undefined;

		const openTok = open ? open[1]! : `\\begin{${bare![1]!}}`;
		const closeTok = bare ? `\\end{${bare[1]!}}` : openTok === "$$" ? "$$" : "\\]";
		const bodyStart = bare ? bare[0].indexOf("\\begin") : open![0].length;
		const searchStart = bare ? bare[0].length : bodyStart;
		const closeIdx = findUnescapedDelimiter(src, closeTok, searchStart, searchStart + MAX_MATH_SOURCE_LENGTH + 256);
		if (closeIdx < 0) return undefined;

		const afterClose = closeIdx + closeTok.length;
		const nlIdx = src.indexOf("\n", afterClose);
		const lineEnd = nlIdx < 0 ? src.length : nlIdx;
		const trailing = src.slice(afterClose, lineEnd);
		const body = bare ? src.slice(bodyStart, afterClose) : src.slice(bodyStart, closeIdx);
		const formulaRaw = bare ? body : src.slice(open![0].indexOf(openTok), afterClose);
		const raw = src.slice(0, nlIdx < 0 ? src.length : nlIdx + 1);

		if (!trailing.trim()) {
			return {
				type: "mathBlock",
				raw,
				text: body.trim(),
				formulaRaw,
				display: true,
				block: true,
			};
		}

		if (bare) return undefined;

		// Display math with trailing punctuation/text on the closing line (e.g. "$$\n- x + y\n$$."):
		// emit a mathParagraph so lines like "- x + y" inside the formula are never parsed as a list.
		const tokens: Token[] = [
			{
				type: "mathInline",
				raw: formulaRaw,
				text: body.trim(),
				display: true,
				block: false,
			} satisfies MathInlineToken,
		];
		this.lexer.inline(trailing, tokens);
		return {
			type: "mathParagraph",
			raw,
			tokens,
		};
	},
};

const mathInlineExtension: TokenizerAndRendererExtension = {
	name: "mathInline",
	level: "inline",
	start(src: string): number | undefined {
		const match = INLINE_START_RE.exec(src);
		return match ? match.index : undefined;
	},
	tokenizer(src: string, tokens: Token[]): MathInlineToken | undefined {
		const prev = tokens.at(-1);
		const prevEscDollar = prev?.type === "escape" && prev.raw === "\\$";

		const mParen = INLINE_PAREN_RE.exec(src);
		if (mParen?.[1] !== undefined) {
			return {
				type: "mathInline",
				raw: mParen[0],
				text: mParen[1].trim(),
				display: false,
				block: false,
			};
		}

		const mBracket = INLINE_BRACKET_RE.exec(src);
		if (mBracket?.[1] !== undefined) {
			return {
				type: "mathInline",
				raw: mBracket[0],
				text: mBracket[1].trim(),
				display: true,
				block: false,
			};
		}

		if (!prevEscDollar) {
			const mDouble = INLINE_DOUBLE_RE.exec(src);
			if (mDouble?.[1] !== undefined) {
				return {
					type: "mathInline",
					raw: mDouble[0],
					text: mDouble[1].trim(),
					display: true,
					block: false,
				};
			}

			const prevRaw = prev?.raw ?? "";
			if (!/[\w$]$/.test(prevRaw)) {
				const mSingle = INLINE_SINGLE_RE.exec(src);
				if (mSingle?.[1] !== undefined && looksLikeMath(mSingle[1])) {
					return {
						type: "mathInline",
						raw: mSingle[0],
						text: mSingle[1].trim(),
						display: false,
						block: false,
					};
				}
			}
		}

		return undefined;
	},
};

/**
 * Creates a Marked instance configured with GFM + real CommonMark/GFM-aware math
 * block, inline, and table tokenizers (zero text-level placeholder substitution).
 */
export function createMathMarkdown(): Marked {
	const instance = new Marked({ gfm: true });
	instance.use({
		extensions: [mathBlockExtension, mathInlineExtension],
		tokenizer: {
			table(src: string): Tokens.Table | false | undefined {
				if (!this.options.gfm || this.options.pedantic) return false;
				const firstNl = src.indexOf("\n");
				if (firstNl < 0) return undefined;
				const headerLine = src.slice(0, firstNl);
				if (!headerLine.includes("|") || !headerLine.trim()) return undefined;
				if (/^(?: {4}|\t)/.test(headerLine)) return undefined;

				const restAfterHeader = src.slice(firstNl + 1);
				const secondNl = restAfterHeader.indexOf("\n");
				const delimLine = secondNl < 0 ? restAfterHeader : restAfterHeader.slice(0, secondNl);
				if (!delimLine.includes("-") || !TABLE_DELIMITER_ROW_RE.test(delimLine)) return undefined;

				const headerCells = splitMathAwareTableCells(headerLine);
				const delimCells = delimLine
					.trim()
					.replace(/^\|/, "")
					.replace(/\|$/, "")
					.split("|");
				if (headerCells.length === 0 || headerCells.length !== delimCells.length) return undefined;

				const align: Array<"center" | "left" | "right" | null> = delimCells.map((cell) => {
					if (TABLE_ALIGN_RIGHT_RE.test(cell)) return "right";
					if (TABLE_ALIGN_CENTER_RE.test(cell)) return "center";
					if (TABLE_ALIGN_LEFT_RE.test(cell)) return "left";
					return null;
				});

				let consumed = firstNl + 1 + (secondNl < 0 ? delimLine.length : secondNl + 1);
				const bodyLines: string[] = [];
				if (secondNl >= 0) {
					let cursor = consumed;
					while (cursor < src.length) {
						const nl = src.indexOf("\n", cursor);
						const line = nl < 0 ? src.slice(cursor) : src.slice(cursor, nl);
						if (!line.includes("|") || isTableRowInterrupt(line)) break;
						bodyLines.push(line);
						cursor = nl < 0 ? src.length : nl + 1;
						consumed = cursor;
					}
				}

				const header: Tokens.TableCell[] = headerCells.map((text, idx) => ({
					text,
					tokens: this.lexer.inline(text),
					header: true,
					align: align[idx] ?? null,
				}));

				const rows: Tokens.TableCell[][] = bodyLines.map((line) =>
					splitMathAwareTableCells(line, header.length).map((text, idx) => ({
						text,
						tokens: this.lexer.inline(text),
						header: false,
						align: align[idx] ?? null,
					})),
				);

				return {
					type: "table",
					raw: src.slice(0, consumed),
					header,
					align,
					rows,
				};
			},
		},
	});
	return instance;
}

/**
 * Expands a DOM selection Range so that if either endpoint lands inside a rendered
 * math element (`[data-math-raw]`), the cloned Range covers the entire math element.
 * Shared by both Copy and Quote so partial MathML selections always yield full TeX.
 */
export function expandRangeToWholeMath(range: Range, root: HTMLElement): Range {
	const expanded = range.cloneRange();
	const findEnclosingMath = (node: Node): HTMLElement | null => {
		const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
		const math = el?.closest<HTMLElement>("[data-math-raw]") ?? null;
		return math && root.contains(math) ? math : null;
	};
	const startMath = findEnclosingMath(range.startContainer);
	if (startMath) {
		expanded.setStartBefore(startMath);
	}
	const endMath = findEnclosingMath(range.endContainer);
	if (endMath) {
		expanded.setEndAfter(endMath);
	}
	return expanded;
}

function isCopyIgnoredElement(el: HTMLElement): boolean {
	return (
		el.tagName === "FIGCAPTION" ||
		el.classList.contains("code-head") ||
		el.classList.contains("markdown-image-figure") ||
		el.classList.contains("user-attachments") ||
		el.classList.contains("user-images") ||
		el.classList.contains("user-files")
	);
}

function serializePlainNodes(parent: Node): string {
	const blocks: string[] = [];
	let inline = "";

	const flushInline = (): void => {
		if (!inline) return;
		if (blocks.length > 0 || inline.trim().length > 0) {
			blocks.push(inline);
		}
		inline = "";
	};

	for (const node of Array.from(parent.childNodes)) {
		if (node.nodeType === Node.TEXT_NODE) {
			inline += node.textContent ?? "";
			continue;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) continue;
		const el = node as HTMLElement;
		const tag = el.tagName;
		if (isCopyIgnoredElement(el)) continue;

		if (el.dataset.mathRaw) {
			if (tag === "DIV" && el.classList.contains("display")) {
				flushInline();
				blocks.push(el.dataset.mathRaw);
			} else {
				inline += el.dataset.mathRaw;
			}
			continue;
		}

		if (tag === "BR") {
			inline += "\n";
			continue;
		}

		if (tag === "PRE" || (tag === "FIGURE" && el.classList.contains("markdown-code"))) {
			const pre = tag === "PRE" ? el : el.querySelector<HTMLElement>("pre");
			if (pre) {
				flushInline();
				blocks.push((pre.textContent ?? "").replace(/\n$/, ""));
			}
			continue;
		}

		if (tag === "P" || /^H[1-6]$/.test(tag) || tag === "BLOCKQUOTE") {
			flushInline();
			const body = serializePlainNodes(el);
			if (body) blocks.push(body);
			continue;
		}

		if (tag === "HR") {
			flushInline();
			blocks.push("---");
			continue;
		}

		if (tag === "UL" || tag === "OL") {
			flushInline();
			const items = Array.from(el.children)
				.filter((child): child is HTMLElement => child.tagName === "LI")
				.map((li) => serializePlainNodes(li))
				.filter(Boolean);
			if (items.length > 0) blocks.push(items.join("\n"));
			continue;
		}

		if (tag === "LI") {
			flushInline();
			const body = serializePlainNodes(el);
			if (body) blocks.push(body);
			continue;
		}

		if ((tag === "DIV" && el.classList.contains("markdown-table")) || /^(TABLE|THEAD|TBODY|TR)$/.test(tag)) {
			flushInline();
			const rows = tag === "TR" ? [el] : Array.from(el.querySelectorAll<HTMLElement>("tr"));
			const lines = rows
				.map((tr) => Array.from(tr.children, (cell) => serializePlainNodes(cell).trim()).join("\t"))
				.filter((line) => line.trim().length > 0);
			if (lines.length > 0) blocks.push(lines.join("\n"));
			continue;
		}

		if (tag === "DIV") {
			flushInline();
			const body = serializePlainNodes(el);
			if (body) blocks.push(body);
			continue;
		}

		// Inline wrappers (span, strong, em, del, code, a, etc.)
		inline += serializePlainNodes(el);
	}

	flushInline();
	return blocks.join("\n\n");
}

/**
 * Serializes a DOM selection inside a rendered Markdown container so that any
 * selected MathML formulas copy back to their original TeX source (with delimiters)
 * while preserving paragraph breaks, line breaks, list items, table rows, and code.
 * Returns null if the selection does not intersect any rendered math element.
 */
export function serializeMathSelectionForCopy(selection: Selection | null, root: HTMLElement): string | null {
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
	const range = selection.getRangeAt(0);
	if (!root.contains(range.commonAncestorContainer)) return null;

	const mathNodes = Array.from(root.querySelectorAll<HTMLElement>("[data-math-raw]"));
	const intersectsMath = mathNodes.some((node) => range.intersectsNode(node));
	if (!intersectsMath) return null;

	const expanded = expandRangeToWholeMath(range, root);
	const fragment = expanded.cloneContents();

	// Fallback guard for any detached <math> node without an enclosing [data-math-raw].
	for (const mathEl of Array.from(fragment.querySelectorAll("math"))) {
		if (mathEl.closest("[data-math-raw]")) continue;
		const annotation = mathEl.querySelector('annotation[encoding="application/x-tex"]');
		const tex = annotation?.textContent ?? mathEl.textContent ?? "";
		mathEl.replaceWith(root.ownerDocument.createTextNode(tex));
	}

	return serializePlainNodes(fragment);
}
