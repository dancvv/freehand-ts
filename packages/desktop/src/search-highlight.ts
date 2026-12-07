import { findLiteralMatches, type TextMatchSpan } from "./conversation-find.js";

export interface HighlightedSnippet {
	readonly text: string;
	readonly spans: readonly TextMatchSpan[];
}

function isLowSurrogate(text: string, index: number): boolean {
	if (index < 0 || index >= text.length) return false;
	const code = text.charCodeAt(index);
	return code >= 0xdc00 && code <= 0xdfff;
}

function mergeSpans(spans: readonly TextMatchSpan[]): TextMatchSpan[] {
	if (spans.length <= 1) return [...spans];
	const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: TextMatchSpan[] = [];
	for (const span of sorted) {
		const prev = merged.at(-1);
		if (!prev || span.start > prev.end) {
			merged.push({ start: span.start, end: span.end });
		} else if (span.end > prev.end) {
			merged[merged.length - 1] = { start: prev.start, end: span.end };
		}
	}
	return merged;
}

export function findSearchHighlightSpans(text: string, rawQuery: string): TextMatchSpan[] {
	const query = rawQuery.trim();
	if (!text || !query) return [];
	const exact = findLiteralMatches(text, query);
	if (exact.length > 0) return exact;
	const terms = query.split(/\s+/u).filter(Boolean);
	if (terms.length <= 1) return [];
	const combined: TextMatchSpan[] = [];
	for (const term of terms) {
		combined.push(...findLiteralMatches(text, term));
	}
	return mergeSpans(combined);
}

/**
 * Trim a search hit line so the earliest match stays in view (keeping up to `leadChars`
 * characters before the match, prefixed with `…` when trimmed) and return safe UTF-16 match spans.
 * Pass `leadChars = Infinity` to highlight without trimming (e.g. session titles).
 */
export function sliceSearchSnippet(line: string, rawQuery: string, leadChars = 24): HighlightedSnippet {
	if (!line) return { text: "", spans: [] };
	const spans = findSearchHighlightSpans(line, rawQuery);
	if (spans.length === 0) return { text: line, spans: [] };
	const first = spans[0]!;
	if (!Number.isFinite(leadChars) || first.start <= leadChars) {
		return { text: line, spans };
	}
	let cut = Math.max(0, first.start - Math.max(0, Math.floor(leadChars)));
	if (cut > 0 && isLowSurrogate(line, cut)) {
		cut -= 1;
	}
	if (cut === 0) {
		return { text: line, spans };
	}
	const trimmed = `…${line.slice(cut)}`;
	const shift = 1 - cut;
	const adjusted: TextMatchSpan[] = [];
	for (const span of spans) {
		const start = span.start + shift;
		const end = span.end + shift;
		if (end <= 1 || start >= trimmed.length) continue;
		adjusted.push({
			start: Math.max(1, start),
			end: Math.min(trimmed.length, end),
		});
	}
	return { text: trimmed, spans: adjusted };
}

/**
 * Populate `container` with DOM `Text` nodes and `<mark>` elements (never `innerHTML`).
 */
export function renderHighlightedText(
	container: HTMLElement,
	line: string,
	rawQuery: string,
	leadChars = Infinity,
): void {
	const doc = container.ownerDocument;
	const { text, spans } = sliceSearchSnippet(line, rawQuery, leadChars);
	if (spans.length === 0) {
		container.replaceChildren(doc.createTextNode(text));
		return;
	}
	const nodes: Node[] = [];
	let cursor = 0;
	for (const span of spans) {
		if (span.start > cursor) {
			nodes.push(doc.createTextNode(text.slice(cursor, span.start)));
		}
		const mark = doc.createElement("mark");
		mark.append(doc.createTextNode(text.slice(span.start, span.end)));
		nodes.push(mark);
		cursor = span.end;
	}
	if (cursor < text.length) {
		nodes.push(doc.createTextNode(text.slice(cursor)));
	}
	container.replaceChildren(...nodes);
}
