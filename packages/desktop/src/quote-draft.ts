export interface DraftQuoteOrigin {
	readonly id: string;
	readonly sessionId: string;
	readonly entryIndex: number;
	readonly role: "user" | "assistant";
	readonly excerpt: string;
	readonly blockText: string;
	readonly sourceFingerprint?: string;
}

export interface QuotedEntryCandidate {
	readonly index: number;
	readonly role: "user" | "assistant";
	readonly fingerprint: string;
	readonly visibleText: string;
}

const LEGACY_STORAGE_KEY = "freehand.draft-quotes.v1";
const STORAGE_KEY_PREFIX = "freehand.draft-quotes.v2:";
const DEFAULT_WINDOW_ID = "main";
const MAX_SESSIONS = 60;
const MAX_EXCERPT_CHARS = 8_000;

export function quoteStorageKey(windowId: string = DEFAULT_WINDOW_ID): string {
	return `${STORAGE_KEY_PREFIX}${windowId || DEFAULT_WINDOW_ID}`;
}

export function normalizeExcerpt(raw: string): string {
	const normalized = raw.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
	if (normalized.length <= MAX_EXCERPT_CHARS) return normalized;
	return `${normalized.slice(0, MAX_EXCERPT_CHARS - 1)}…`;
}

function normalizeForMatch(raw: string): string {
	return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

export function fingerprintSourceText(role: "user" | "assistant", rawText: string): string {
	const input = `${role}\0${rawText.replace(/\r\n?/g, "\n").trim()}`;
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < input.length; i++) {
		const code = input.charCodeAt(i);
		h1 ^= code;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= code + i;
		h2 = Math.imul(h2, 0x85ebca6b);
	}
	return `${role}:${input.length}:${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function formatQuoteBlock(role: "user" | "assistant", rawExcerpt: string): string {
	const excerpt = normalizeExcerpt(rawExcerpt);
	if (!excerpt.trim()) return "";
	const header = role === "assistant" ? "> Quoted reply:" : "> Quoted question:";
	const body = excerpt
		.split("\n")
		.map((line) => (line.length > 0 ? `> ${line}` : ">"))
		.join("\n");
	return `${header}\n${body}`;
}

export function insertQuoteIntoDraft(
	currentDraft: string,
	blockText: string,
	existingBlocks: readonly string[] = [],
): { readonly text: string; readonly caret: number } {
	if (!blockText) return { text: currentDraft, caret: currentDraft.length };
	if (!currentDraft.trim()) {
		const text = `${blockText}\n\n`;
		return { text, caret: text.length };
	}
	let insertAfter = -1;
	for (const existing of existingBlocks) {
		if (!existing) continue;
		const idx = currentDraft.indexOf(existing);
		if (idx >= 0) {
			const end = idx + existing.length;
			if (end > insertAfter) insertAfter = end;
		}
	}
	if (insertAfter >= 0) {
		const before = currentDraft.slice(0, insertAfter).replace(/\n+$/, "");
		const after = currentDraft.slice(insertAfter).replace(/^\n+/, "");
		const text = after ? `${before}\n\n${blockText}\n\n${after}` : `${before}\n\n${blockText}\n\n`;
		return { text, caret: text.length };
	}
	const trimmedLeading = currentDraft.replace(/^\n+/, "");
	const text = `${blockText}\n\n${trimmedLeading}`;
	return { text, caret: text.length };
}

export function orderQuotesByDraft(
	quotes: readonly DraftQuoteOrigin[],
	draftText: string,
): readonly DraftQuoteOrigin[] {
	if (quotes.length <= 1) return quotes;
	const indexed = quotes.map((quote, order) => {
		const pos = quote.blockText ? draftText.indexOf(quote.blockText) : -1;
		return { quote, order, pos };
	});
	indexed.sort((a, b) => {
		const aFound = a.pos >= 0;
		const bFound = b.pos >= 0;
		if (aFound && bFound) return a.pos !== b.pos ? a.pos - b.pos : a.order - b.order;
		if (aFound) return -1;
		if (bFound) return 1;
		return a.order - b.order;
	});
	return indexed.map((entry) => entry.quote);
}

export function resolveQuotedEntry(
	quote: DraftQuoteOrigin,
	candidates: readonly QuotedEntryCandidate[],
): QuotedEntryCandidate | null {
	if (quote.sourceFingerprint) {
		const exact = candidates.find(
			(candidate) =>
				candidate.index === quote.entryIndex &&
				candidate.role === quote.role &&
				candidate.fingerprint === quote.sourceFingerprint,
		);
		if (exact) return exact;
		const byFingerprint = candidates
			.filter((candidate) => candidate.role === quote.role && candidate.fingerprint === quote.sourceFingerprint)
			.sort((a, b) => Math.abs(a.index - quote.entryIndex) - Math.abs(b.index - quote.entryIndex));
		return byFingerprint[0] ?? null;
	}
	// Legacy stored quote without sourceFingerprint: require matching role AND excerpt presence (never blind index).
	const needle = normalizeForMatch(quote.excerpt);
	if (!needle) return null;
	const atSlot = candidates.find(
		(candidate) =>
			candidate.index === quote.entryIndex &&
			candidate.role === quote.role &&
			normalizeForMatch(candidate.visibleText).includes(needle),
	);
	return atSlot ?? null;
}

/**
 * Finds all standalone occurrences of `blockText` outside fenced code blocks,
 * requiring line/block boundaries so a short quote (`> x`) never matches inside
 * a longer quote (`> xy`) or prose line.
 */
export function findStandaloneQuoteBlocks(draftText: string, blockText: string): number[] {
	if (!blockText || !draftText) return [];
	const fenceRanges: Array<readonly [number, number]> = [];
	let pos = 0;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceStart = -1;
	for (const line of draftText.split("\n")) {
		const lineEnd = pos + line.length;
		const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (match) {
			const marker = match[1]!;
			const trailing = match[2] ?? "";
			if (!fenceChar) {
				fenceChar = marker[0]!;
				fenceLen = marker.length;
				fenceStart = pos;
			} else if (marker[0] === fenceChar && marker.length >= fenceLen && !trailing.trim()) {
				fenceRanges.push([fenceStart, lineEnd]);
				fenceChar = "";
				fenceLen = 0;
				fenceStart = -1;
			}
		}
		pos = lineEnd + 1;
	}
	if (fenceChar && fenceStart >= 0) {
		fenceRanges.push([fenceStart, draftText.length]);
	}
	const insideFence = (index: number, end: number): boolean =>
		fenceRanges.some(([fs, fe]) => index < fe && end > fs);

	const hits: number[] = [];
	let from = 0;
	while (from <= draftText.length - blockText.length) {
		const found = draftText.indexOf(blockText, from);
		if (found < 0) break;
		const end = found + blockText.length;
		const startOk = found === 0 || draftText[found - 1] === "\n";
		const endOk =
			end === draftText.length ||
			(draftText[end] === "\n" && (end + 1 === draftText.length || draftText[end + 1] !== ">"));
		if (startOk && endOk && !insideFence(found, end)) {
			hits.push(found);
			from = end;
		} else {
			from = found + 1;
		}
	}
	return hits;
}

export function removeQuoteFromDraft(currentDraft: string, blockText: string, occurrence = 0): string {
	if (!blockText || occurrence < 0 || !Number.isInteger(occurrence)) return currentDraft;
	const hits = findStandaloneQuoteBlocks(currentDraft, blockText);
	const index = hits[occurrence];
	if (index === undefined) return currentDraft;
	const before = currentDraft.slice(0, index);
	const after = currentDraft.slice(index + blockText.length);
	if (!before.trim()) {
		return after.replace(/^\n{1,2}/, "");
	}
	if (!after.trim()) {
		return before.replace(/\n{1,2}$/, "");
	}
	return `${before.replace(/\n+$/, "")}\n\n${after.replace(/^\n+/, "")}`;
}

export type MessageSelectionResult =
	| { readonly kind: "selected"; readonly text: string }
	| { readonly kind: "outside" }
	| { readonly kind: "none" };

export function extractMessageSelection(
	messageBody: HTMLElement,
	timeline: HTMLElement,
	selection: Selection | null,
): MessageSelectionResult {
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
		return { kind: "none" };
	}
	const range = selection.getRangeAt(0);
	const startsInside = messageBody.contains(range.startContainer);
	const endsInside = messageBody.contains(range.endContainer);
	if (startsInside && endsInside) {
		const text = selection.toString();
		return text.trim() ? { kind: "selected", text } : { kind: "none" };
	}
	if (timeline.contains(range.startContainer) || timeline.contains(range.endContainer)) {
		return { kind: "outside" };
	}
	return { kind: "none" };
}

interface StoredQuotes {
	readonly order: string[];
	readonly bySession: Record<string, DraftQuoteOrigin[]>;
}

export class LocalQuoteStore {
	private data: StoredQuotes = { order: [], bySession: {} };
	private windowId: string | null = null;
	private lastSavedJson: string | null = null;

	public constructor(
		private readonly storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage(),
		initialWindowId: string | null = DEFAULT_WINDOW_ID,
	) {
		if (initialWindowId !== null) {
			this.bindWindow(initialWindowId);
		}
	}

	public bindWindow(windowId: string): void {
		const normalized = windowId || DEFAULT_WINDOW_ID;
		if (this.windowId === normalized) return;
		this.windowId = normalized;
		this.lastSavedJson = null;
		this.data = this.read();
	}

	public get boundWindowId(): string | null {
		return this.windowId;
	}

	public list(sessionId: string): readonly DraftQuoteOrigin[] {
		return this.data.bySession[sessionId] ?? [];
	}

	public add(origin: DraftQuoteOrigin): readonly DraftQuoteOrigin[] {
		const existing = this.data.bySession[origin.sessionId] ?? [];
		const next = [...existing, origin];
		this.data.bySession[origin.sessionId] = next;
		this.touch(origin.sessionId);
		this.write();
		return next;
	}

	public remove(sessionId: string, quoteId: string): readonly DraftQuoteOrigin[] {
		const existing = this.data.bySession[sessionId];
		if (!existing) return [];
		const next = existing.filter((item) => item.id !== quoteId);
		if (next.length) this.data.bySession[sessionId] = next;
		else delete this.data.bySession[sessionId];
		this.write();
		return next;
	}

	public clear(sessionId: string): void {
		if (!(sessionId in this.data.bySession)) return;
		delete this.data.bySession[sessionId];
		this.data.order.splice(0, this.data.order.length, ...this.data.order.filter((id) => id !== sessionId));
		this.write();
	}

	public reconcile(sessionId: string, draftText: string): readonly DraftQuoteOrigin[] {
		const existing = this.data.bySession[sessionId];
		if (!existing?.length) return [];
		if (!draftText.trim()) {
			this.clear(sessionId);
			return [];
		}
		const remainingCounts = new Map<string, number>();
		for (const item of existing) {
			if (!item.blockText || remainingCounts.has(item.blockText)) continue;
			remainingCounts.set(item.blockText, findStandaloneQuoteBlocks(draftText, item.blockText).length);
		}
		const kept: DraftQuoteOrigin[] = [];
		for (const item of existing) {
			const available = remainingCounts.get(item.blockText) ?? 0;
			if (available > 0) {
				remainingCounts.set(item.blockText, available - 1);
				kept.push(item);
			}
		}
		if (kept.length !== existing.length) {
			if (kept.length > 0) this.data.bySession[sessionId] = kept;
			else {
				delete this.data.bySession[sessionId];
				this.data.order.splice(0, this.data.order.length, ...this.data.order.filter((id) => id !== sessionId));
			}
			this.write();
		}
		return kept;
	}

	private touch(sessionId: string): void {
		const order = this.data.order.filter((id) => id !== sessionId);
		order.unshift(sessionId);
		while (order.length > MAX_SESSIONS) {
			const evicted = order.pop();
			if (evicted) delete this.data.bySession[evicted];
		}
		this.data = { order, bySession: this.data.bySession };
	}

	private read(): StoredQuotes {
		if (!this.windowId) return { order: [], bySession: {} };
		try {
			const key = quoteStorageKey(this.windowId);
			let raw = this.storage?.getItem(key) ?? null;
			let fromLegacy = false;
			if (!raw && this.windowId === DEFAULT_WINDOW_ID) {
				raw = this.storage?.getItem(LEGACY_STORAGE_KEY) ?? null;
				fromLegacy = raw !== null;
			}
			if (!raw) return { order: [], bySession: {} };
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object") return { order: [], bySession: {} };
			const record = parsed as Record<string, unknown>;
			const bySession: Record<string, DraftQuoteOrigin[]> = {};
			const rawMap = record["bySession"];
			if (rawMap && typeof rawMap === "object") {
				for (const [sessionId, items] of Object.entries(rawMap as Record<string, unknown>)) {
					if (!Array.isArray(items)) continue;
					const valid = items.filter(isDraftQuoteOrigin);
					if (valid.length) bySession[sessionId] = valid;
				}
			}
			const order = Array.isArray(record["order"])
				? record["order"].filter((id): id is string => typeof id === "string" && id in bySession)
				: Object.keys(bySession);
			if (!fromLegacy) {
				this.lastSavedJson = raw;
			}
			return { order, bySession };
		} catch {
			return { order: [], bySession: {} };
		}
	}

	private write(): void {
		if (!this.windowId) return;
		try {
			const json = JSON.stringify(this.data);
			if (json === this.lastSavedJson) return;
			this.storage?.setItem(quoteStorageKey(this.windowId), json);
			this.lastSavedJson = json;
		} catch {
			// Ignore storage quota / privacy mode failures.
		}
	}
}

function isDraftQuoteOrigin(value: unknown): value is DraftQuoteOrigin {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item["id"] === "string" &&
		typeof item["sessionId"] === "string" &&
		typeof item["entryIndex"] === "number" &&
		(item["role"] === "user" || item["role"] === "assistant") &&
		typeof item["excerpt"] === "string" &&
		typeof item["blockText"] === "string" &&
		(item["sourceFingerprint"] === undefined || typeof item["sourceFingerprint"] === "string")
	);
}

function safeStorage(): Storage | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null;
	}
}
