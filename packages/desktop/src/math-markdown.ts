import temml from "temml";

export const MAX_MATH_SOURCE_LENGTH = 12_000;
const MAX_BRACE_DEPTH = 64;
const MAX_MATH_EXPAND = 100;
const MAX_MATH_SIZE: [number, number] = [10, 10];

// Disallow TeX macro definitions, file I/O, HTML injection extensions, and global state mutators.
const DISALLOWED_MATH_COMMANDS =
	/\\(?:def|gdef|edef|xdef|newcommand|renewcommand|providecommand|DeclareMathOperator|let|global|futurelet|catcode|expandafter|csname|endcsname|input|include|write|read|openin|openout|href|url|htmlClass|htmlStyle|htmlData|htmlId|includegraphics|class|style|cssId)(?![A-Za-z])/;

// Environments that represent display math even without surrounding $$/\[...\].
const BARE_ENV_OPEN = /^([ \t]*)\\begin\{(equation\*?|align\*?|gather\*?)\}/;

// Inline math delimiters (mirrors Microsoft FreeHand web/md.js currency/shell exemptions).
const INLINE_MATH_RE = new RegExp(
	[
		/(?<!\\)\\\(([\s\S]+?)\\\)/.source,
		/(?<!\\)\\\[([\s\S]+?)\\\]/.source,
		/(?<!\\)\$\$([\s\S]+?)(?<=(?<!\\)(?:\\\\)*)\$\$/.source,
		/(?<![\\$\w])\$(?=\S)((?:\\\$|[^$\n])+?)(?<=\S)(?<!\\)\$(?![\w$({])/.source,
	].join("|"),
	"g",
);

// Short names, numbers and punctuation with no 3+ letter prose word are math: f(x), O(n), (a, b), -x, n!.
const PLAIN_MATH_RE = /^(?=.*[A-Za-z\d])(?!.*[A-Za-z]{3})[A-Za-z\d'()[\],.!:;*/\s-]+$/;

export interface ExtractedMath {
	readonly id: number;
	readonly source: string;
	readonly raw: string;
	readonly display: boolean;
	readonly block: boolean;
}

export interface MathExtractionResult {
	readonly text: string;
	readonly expressions: readonly ExtractedMath[];
	readonly sentinelPrefix: string;
	readonly sentinelSuffix: string;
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

function createMathFallbackElement(expr: ExtractedMath, doc: Document): HTMLElement {
	const code = doc.createElement("code");
	code.className = expr.display ? "math display m-src" : "math m-src";
	code.textContent = expr.source;
	code.dataset.mathRaw = expr.raw;
	code.dataset.mathSource = expr.source;
	return code;
}

/**
 * Renders an extracted math expression directly into native MathML DOM nodes (no innerHTML).
 * Falls back to an escaped <code> element containing the original TeX source on any failure.
 */
export function renderMathElement(expr: ExtractedMath, doc: Document = document): HTMLElement {
	const trimmed = expr.source.trim();
	if (!isAllowedMathSource(trimmed)) {
		return createMathFallbackElement(expr, doc);
	}
	const container = doc.createElement(expr.block ? "div" : "span");
	container.className = expr.display ? "math display" : "math";
	container.title = trimmed;
	container.dataset.mathRaw = expr.raw;
	container.dataset.mathSource = trimmed;
	try {
		temml.render(trimmed, container, temmlOptions(expr.display));
		const mathEl = container.querySelector("math");
		if (!mathEl) return createMathFallbackElement(expr, doc);
		// Ensure MathML element carries explicit display mode for consistent CSS/layout.
		mathEl.setAttribute("display", expr.display ? "block" : "inline");
		return container;
	} catch {
		return createMathFallbackElement(expr, doc);
	}
}

function hasEvenPrecedingBackslashes(text: string, index: number): boolean {
	let count = 0;
	for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
		count += 1;
	}
	return count % 2 === 0;
}

function findUnescapedDelimiter(text: string, delimiter: string, from = 0): number {
	let idx = text.indexOf(delimiter, from);
	while (idx >= 0) {
		if (hasEvenPrecedingBackslashes(text, idx)) return idx;
		idx = text.indexOf(delimiter, idx + 1);
	}
	return -1;
}

function maskInlineCodeSpans(line: string): { readonly masked: string; readonly spans: readonly string[] } {
	const spans: string[] = [];
	let out = "";
	let i = 0;
	while (i < line.length) {
		if (line[i] === "\\") {
			out += line.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (line[i] === "`") {
			let ticks = 1;
			while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
			const closeMarker = "`".repeat(ticks);
			let searchFrom = i + ticks;
			let close = -1;
			while (searchFrom < line.length) {
				const found = line.indexOf(closeMarker, searchFrom);
				if (found < 0) break;
				const beforeOk = found === 0 || line[found - 1] !== "`";
				const afterOk = found + ticks >= line.length || line[found + ticks] !== "`";
				if (beforeOk && afterOk) {
					close = found;
					break;
				}
				searchFrom = found + 1;
			}
			if (close >= 0) {
				const raw = line.slice(i, close + ticks);
				const idx = spans.length;
				spans.push(raw);
				out += `\uE010${idx}\uE011`;
				i = close + ticks;
				continue;
			}
			out += closeMarker;
			i += ticks;
			continue;
		}
		out += line[i]!;
		i += 1;
	}
	return { masked: out, spans };
}

function unmaskInlineCodeSpans(line: string, spans: readonly string[]): string {
	if (spans.length === 0) return line;
	return line.replace(/\uE010(\d+)\uE011/g, (_, idx: string) => spans[Number(idx)] ?? "");
}

function splitBlockquotePrefix(line: string): { readonly prefix: string; readonly body: string } {
	const match = /^((?:[ \t]*>[ \t]?)*)([\s\S]*)$/.exec(line);
	return { prefix: match?.[1] ?? "", body: match?.[2] ?? line };
}

function sameQuoteLevel(a: string, b: string): boolean {
	const countQuotes = (s: string) => {
		let n = 0;
		for (const ch of s) if (ch === ">") n += 1;
		return n;
	};
	return countQuotes(a) === countQuotes(b);
}

function isBlockBoundaryLine(body: string): boolean {
	if (!body.trim()) return true;
	if (/^[ \t]*(?:```+|~~~+)/.test(body)) return true;
	if (/^[ \t]*#{1,6}[ \t]/.test(body)) return true;
	if (/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(body)) return true;
	if (/^[ \t]*\|.*\|[ \t]*$/.test(body)) return true;
	return false;
}

/**
 * Extracts inline and block TeX math from Markdown before Marked runs, replacing
 * each formula with a collision-free placeholder so GFM tables, lists, escapes,
 * and emphasis never mangle TeX syntax (including `|` and `\|` in table cells).
 */
export function extractMathFromMarkdown(source: string): MathExtractionResult {
	const normalized = String(source).replace(/\r\n?/g, "\n");
	let sentinelPrefix = "\uE000FHTMATH";
	let sentinelSuffix = "\uE001";
	let salt = 0;
	while (normalized.includes(sentinelPrefix) || normalized.includes(sentinelSuffix)) {
		salt += 1;
		sentinelPrefix = `\uE000FHTMATH${salt}X`;
		sentinelSuffix = `\uE001${salt}X`;
	}

	const expressions: ExtractedMath[] = [];
	const hold = (math: Omit<ExtractedMath, "id">): string => {
		const id = expressions.length;
		expressions.push({ id, ...math });
		return `${sentinelPrefix}${id}${sentinelSuffix}`;
	};

	const replaceInlineInSegment = (segment: string): string => {
		const { masked, spans } = maskInlineCodeSpans(segment);
		const replaced = masked.replace(
			INLINE_MATH_RE,
			(
				whole: string,
				paren: string | undefined,
				bracket: string | undefined,
				doubleDollar: string | undefined,
				singleDollar: string | undefined,
			): string => {
				const rawBody = paren ?? bracket ?? doubleDollar ?? singleDollar ?? "";
				const body = unmaskInlineCodeSpans(rawBody, spans);
				if (singleDollar !== undefined && !looksLikeMath(body)) {
					return whole;
				}
				const display = doubleDollar !== undefined || bracket !== undefined;
				const rawOriginal = unmaskInlineCodeSpans(whole, spans);
				return hold({
					source: body.trim(),
					raw: rawOriginal,
					display,
					block: false,
				});
			},
		);
		return unmaskInlineCodeSpans(replaced, spans);
	};

	const lines = normalized.split("\n");
	const out: string[] = [];

	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceQuotePrefix = "";

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const { prefix, body } = splitBlockquotePrefix(line);

		if (inFence) {
			out.push(line);
			if (sameQuoteLevel(prefix, fenceQuotePrefix)) {
				const trimmed = body.trim();
				if (
					trimmed.length >= fenceLen &&
					trimmed[0] === fenceChar &&
					new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`).test(trimmed)
				) {
					inFence = false;
				}
			} else {
				inFence = false;
			}
			continue;
		}

		// Detect fenced code blocks (including inside lists and blockquotes).
		const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(body);
		if (fenceMatch?.[1]) {
			const marker = fenceMatch[1];
			// CommonMark: backtick info strings cannot contain backticks.
			const info = body.slice(fenceMatch[0].length);
			if (marker[0] !== "`" || !info.includes("`")) {
				inFence = true;
				fenceChar = marker[0]!;
				fenceLen = marker.length;
				fenceQuotePrefix = prefix;
				out.push(line);
				continue;
			}
		}

		// Detect block display math: $$, \[, or bare \begin{equation|align|gather}.
		const openDelim = /^([ \t]*)(\$\$|\\\[)/.exec(body);
		const bareEnv = !openDelim ? BARE_ENV_OPEN.exec(body) : null;

		if (openDelim || bareEnv) {
			const indent = openDelim ? openDelim[1]! : bareEnv![1]!;
			const openToken = openDelim ? openDelim[2]! : `\\begin{${bareEnv![2]!}}`;
			const closeToken = bareEnv ? `\\end{${bareEnv[2]!}}` : openToken === "$$" ? "$$" : "\\]";
			const firstRest = bareEnv ? body.slice(indent.length) : body.slice(openDelim![0].length);

			let endLine = i;
			let closeOffset = findUnescapedDelimiter(firstRest, closeToken, bareEnv ? openToken.length : 0);
			const bodyParts: string[] = [];

			if (closeOffset >= 0) {
				bodyParts.push(firstRest.slice(0, closeOffset));
			} else {
				bodyParts.push(firstRest);
				for (let j = i + 1; j < lines.length; j += 1) {
					const nextSplit = splitBlockquotePrefix(lines[j]!);
					if (!sameQuoteLevel(nextSplit.prefix, prefix)) {
						closeOffset = -1;
						break;
					}
					const found = findUnescapedDelimiter(nextSplit.body, closeToken, 0);
					if (found >= 0) {
						bodyParts.push(nextSplit.body.slice(0, found));
						endLine = j;
						closeOffset = found;
						break;
					}
					bodyParts.push(nextSplit.body);
				}
			}

			if (closeOffset >= 0) {
				const closeLineBody = endLine === i ? firstRest : splitBlockquotePrefix(lines[endLine]!).body;
				const trailing = closeLineBody.slice(closeOffset + closeToken.length);
				const joinedBody = bodyParts.join("\n") + (bareEnv ? closeToken : "");
				const raw = bareEnv
					? joinedBody
					: `${openToken}${bodyParts.join("\n")}${closeToken}`;

				if (!trailing.trim()) {
					const token = hold({
						source: joinedBody.trim(),
						raw,
						display: true,
						block: true,
					});
					out.push(`${prefix}${indent}${token}`);
					i = endLine;
					continue;
				}
				if (!bareEnv) {
					// Display math with trailing punctuation/text on closing line: keep inline in paragraph.
					const token = hold({
						source: joinedBody.trim(),
						raw,
						display: true,
						block: false,
					});
					out.push(`${prefix}${indent}${token}${replaceInlineInSegment(trailing)}`);
					i = endLine;
					continue;
				}
			}
			// Unclosed display math (e.g. still streaming) or bare env with trailing text: fall through as text.
		}

		// Handle multi-line \( ... \) spanning across consecutive paragraph lines.
		const { masked: maskedLine, spans: lineCodeSpans } = maskInlineCodeSpans(body);
		const openParenIdx = findUnescapedDelimiter(maskedLine, "\\(", 0);
		const hasUnclosedParen =
			openParenIdx >= 0 && findUnescapedDelimiter(maskedLine, "\\)", openParenIdx + 2) < 0;

		if (hasUnclosedParen) {
			let foundLine = -1;
			let foundIdx = -1;
			const joinedLines = [body];
			for (let j = i + 1; j < lines.length; j += 1) {
				const nextSplit = splitBlockquotePrefix(lines[j]!);
				if (!sameQuoteLevel(nextSplit.prefix, prefix) || isBlockBoundaryLine(nextSplit.body)) {
					break;
				}
				const nextMasked = maskInlineCodeSpans(nextSplit.body).masked;
				const closeIdx = findUnescapedDelimiter(nextMasked, "\\)", 0);
				joinedLines.push(nextSplit.body);
				if (closeIdx >= 0) {
					foundLine = j;
					foundIdx = closeIdx;
					break;
				}
			}
			if (foundLine > i && foundIdx >= 0) {
				const combined = joinedLines.join("\n");
				const replaced = replaceInlineInSegment(combined);
				const splitReplaced = replaced.split("\n");
				for (let k = 0; k < splitReplaced.length; k += 1) {
					out.push(`${prefix}${splitReplaced[k]!}`);
				}
				i = foundLine;
				continue;
			}
		}

		void lineCodeSpans;
		out.push(`${prefix}${replaceInlineInSegment(body)}`);
	}

	return {
		text: out.join("\n"),
		expressions,
		sentinelPrefix,
		sentinelSuffix,
	};
}

/**
 * Serializes a DOM selection inside a rendered Markdown container so that any
 * selected MathML formulas copy back to their original TeX source (with delimiters).
 * Returns null if the selection does not intersect any rendered math element.
 */
export function serializeMathSelectionForCopy(selection: Selection | null, root: HTMLElement): string | null {
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
	const range = selection.getRangeAt(0);
	if (!root.contains(range.commonAncestorContainer)) return null;

	const mathNodes = Array.from(root.querySelectorAll<HTMLElement>("[data-math-raw]"));
	const intersectsMath = mathNodes.some((node) => range.intersectsNode(node));
	if (!intersectsMath) return null;

	// If the entire selection is inside a single math element, copy its original TeX directly.
	const ancestorEl =
		range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
			? (range.commonAncestorContainer as HTMLElement)
			: range.commonAncestorContainer.parentElement;
	const enclosingMath = ancestorEl?.closest<HTMLElement>("[data-math-raw]");
	if (enclosingMath && root.contains(enclosingMath)) {
		return enclosingMath.dataset.mathRaw ?? enclosingMath.dataset.mathSource ?? null;
	}

	const fragment = range.cloneContents();
	// Replace any cloned math elements (including partial math elements whose ancestor was math) with their raw TeX.
	for (const el of Array.from(fragment.querySelectorAll<HTMLElement>("[data-math-raw]"))) {
		const raw = el.dataset.mathRaw ?? el.dataset.mathSource ?? "";
		el.replaceWith(root.ownerDocument.createTextNode(raw));
	}
	// If the range started or ended inside a math element, cloneContents only cloned inner <math> descendants.
	for (const mathEl of Array.from(fragment.querySelectorAll("math"))) {
		const annotation = mathEl.querySelector('annotation[encoding="application/x-tex"]');
		const tex = annotation?.textContent ?? mathEl.textContent ?? "";
		mathEl.replaceWith(root.ownerDocument.createTextNode(tex));
	}

	const scratch = root.ownerDocument.createElement("div");
	scratch.append(fragment);
	return scratch.textContent ?? "";
}
