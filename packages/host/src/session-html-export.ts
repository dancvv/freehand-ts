import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
} from "node:fs";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	IMAGE_REMOVED_NOTE,
	IMAGE_SNAPSHOT_PREFIX,
	convertTranscript,
	imageMime,
	isJsonObject,
	isProviderName,
	normalizePersistedCost,
	readImageSnapshotBytes,
	withoutContextPrefix,
	type JsonObject,
	type MutableJsonObject,
	type ProviderName,
} from "@freehandts/core";
import { alignMessageRecords, readMessageRecords, resolveTimelinePictures, type MatchableUserTurn } from "./message-records.js";
import { normalizeTranscriptItems, sessionInfo } from "./session.js";
import { resolveSessionOutputsDir, SESSION_TOOL_OUTPUT_FILE_RE } from "./session-log.js";

const JOURNAL_CHUNK_BYTES = 64 * 1024;
const MAX_JOURNAL_LINE_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_EXPORT_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_EXPORT_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_EXPORT_MD_OUTPUT_LINES = 60;
const MAX_EXPORT_HTML_OUTPUT_LINES = 400;

const IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

export interface InlineImageData {
	readonly mimeType: string;
	readonly data: string;
}

export interface TimelineUserForInlineMatch {
	readonly text?: string;
	readonly rawText?: string;
	readonly images?: number;
	readonly imagesKnown?: boolean;
	readonly contextOnly?: boolean;
	readonly queued?: boolean;
}

export interface ExportTimelineEntry {
	readonly kind: "user" | "shared" | "assistant" | "bash" | "edit" | "compaction" | "compaction_failed" | "interrupt" | "refusal";
	readonly text?: string;
	readonly rawText?: string;
	readonly ts?: number | null;
	readonly queued?: boolean;
	readonly images?: number;
	readonly imagesKnown?: boolean;
	readonly imageStart?: number;
	readonly command?: string;
	readonly description?: string;
	readonly exitCode?: number | null;
	readonly killed?: boolean;
	readonly durationS?: number | null;
	readonly output?: string;
	readonly error?: string;
	readonly you?: boolean;
	readonly itemsBefore?: number;
	readonly itemsAfter?: number;
	readonly tokensBefore?: number;
	readonly tokensAfterEst?: number;
	readonly fallback?: boolean;
}

export function readBoundedSessionFile(filePath: string, maxBytes: number): Buffer | null {
	try {
		const lst = lstatSync(filePath);
		if (!lst.isFile() || lst.isSymbolicLink()) return null;
		const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const st = fstatSync(fd);
			if (!st.isFile()) return null;
			const length = Math.min(st.size, maxBytes);
			const buf = Buffer.alloc(length);
			let offset = 0;
			while (offset < length) {
				const read = readSync(fd, buf, offset, length - offset, offset);
				if (read <= 0) break;
				offset += read;
			}
			return offset === length ? buf : buf.subarray(0, offset);
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function readBoundedText(filePath: string, maxBytes: number): string | null {
	const buf = readBoundedSessionFile(filePath, maxBytes);
	return buf ? buf.toString("utf8") : null;
}

function readSafeJsonObject(filePath: string, maxBytes = 2 * 1024 * 1024): MutableJsonObject | null {
	const raw = readBoundedText(filePath, maxBytes);
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? { ...parsed } : null;
	} catch {
		return null;
	}
}

function parseJsonLine(raw: string): JsonObject | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		return isJsonObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export function forEachJournalEvent(journalPath: string, onEvent: (ev: JsonObject) => void): boolean {
	try {
		const lst = lstatSync(journalPath);
		if (!lst.isFile() || lst.isSymbolicLink()) return false;
		const fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const st = fstatSync(fd);
			if (!st.isFile()) return false;
			const buf = Buffer.allocUnsafe(JOURNAL_CHUNK_BYTES);
			const decoder = new StringDecoder("utf8");
			let carry = "";
			let droppingOversizedLine = false;
			const flushLine = (rawLine: string) => {
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				if (!line.trim()) return;
				const ev = parseJsonLine(line);
				if (ev) onEvent(ev);
			};
			const processChunk = (text: string) => {
				let start = 0;
				while (start < text.length) {
					const nl = text.indexOf("\n", start);
					if (nl === -1) {
						const tail = text.slice(start);
						if (!droppingOversizedLine) {
							if (carry.length + tail.length > MAX_JOURNAL_LINE_BYTES) {
								carry = "";
								droppingOversizedLine = true;
							} else {
								carry += tail;
							}
						}
						break;
					}
					const seg = text.slice(start, nl);
					if (droppingOversizedLine) {
						droppingOversizedLine = false;
						carry = "";
					} else if (carry.length + seg.length <= MAX_JOURNAL_LINE_BYTES) {
						flushLine(carry + seg);
						carry = "";
					} else {
						carry = "";
					}
					start = nl + 1;
				}
			};
			let offset = 0;
			while (true) {
				const n = readSync(fd, buf, 0, buf.length, offset);
				if (n <= 0) break;
				offset += n;
				processChunk(decoder.write(buf.subarray(0, n)));
			}
			const remaining = decoder.end();
			if (remaining) processChunk(remaining);
			if (!droppingOversizedLine && carry) flushLine(carry);
			return true;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

function normalizeUserMatchText(text: string): string {
	return withoutContextPrefix(text).replace(/\r\n?/g, "\n").trim();
}

function decodeBase64Image(rawBase64: string, maxBytes: number): InlineImageData | null {
	try {
		const cleaned = rawBase64.replace(/\s+/g, "");
		if (!cleaned) return null;
		const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0);
		if (estimatedBytes <= 0 || estimatedBytes > maxBytes) return null;
		const bytes = Buffer.from(cleaned, "base64");
		if (bytes.length === 0 || bytes.length > maxBytes) return null;
		const mimeType = imageMime(bytes);
		if (!mimeType) return null;
		return { mimeType, data: bytes.toString("base64") };
	} catch {
		return null;
	}
}

function parseDataUrlImage(url: string, maxBytes: number): InlineImageData | null {
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
	if (!match?.[1] || !match[2]) return null;
	return decodeBase64Image(match[2], maxBytes);
}

function isToolResponseUserItem(item: JsonObject): boolean {
	if (item["role"] !== "user") return false;
	const content = item["content"];
	if (Array.isArray(content) && content.length > 0) {
		if (content.every((block) => isJsonObject(block) && block["type"] === "tool_result")) {
			return true;
		}
	}
	const geminiParts = item["parts"];
	if (Array.isArray(geminiParts) && geminiParts.length > 0) {
		if (geminiParts.every((block) => isJsonObject(block) && isJsonObject(block["functionResponse"]))) {
			return true;
		}
	}
	return false;
}

function parseUrlOrSnapshotImage(url: string, maxBytes: number, sessionDir?: string): InlineImageData | null {
	if (url.startsWith(IMAGE_SNAPSHOT_PREFIX)) {
		if (!sessionDir) return null;
		try {
			const { bytes, mime } = readImageSnapshotBytes(sessionDir, url, maxBytes);
			return { mimeType: mime, data: bytes.toString("base64") };
		} catch {
			return null;
		}
	}
	return parseDataUrlImage(url, maxBytes);
}

function isImageRemovedPlaceholderBlock(block: JsonObject, inGeminiParts: boolean): boolean {
	if (block["text"] !== IMAGE_REMOVED_NOTE) return false;
	if (inGeminiParts) {
		return !("functionResponse" in block) && !("inlineData" in block) && !("fileData" in block);
	}
	return block["type"] === "input_text" || block["type"] === "text";
}

interface IndexedInlineImage extends InlineImageData {
	readonly imageIndex: number;
}

interface ParsedTranscriptUserForInlineMatch {
	readonly text: string;
	readonly rawText: string;
	readonly imagesCount: number;
	readonly strippedText: string;
	readonly strippedImageBlocks: number;
	readonly inlineImages: readonly IndexedInlineImage[];
}

function parseTranscriptUserForInlineMatch(
	item: JsonObject,
	maxImageBytes: number,
	sessionDir?: string,
): ParsedTranscriptUserForInlineMatch {
	const content = item["content"];
	if (typeof content === "string") {
		const text = normalizeUserMatchText(content);
		return { text, rawText: content, imagesCount: 0, strippedText: text, strippedImageBlocks: 0, inlineImages: [] };
	}
	const contentBlocks = Array.isArray(content) ? content : null;
	const geminiBlocks = contentBlocks === null && Array.isArray(item["parts"]) ? item["parts"] : null;
	const blocks = contentBlocks ?? geminiBlocks;
	if (!blocks) {
		return { text: "", rawText: "", imagesCount: 0, strippedText: "", strippedImageBlocks: 0, inlineImages: [] };
	}
	const inGeminiParts = geminiBlocks !== null;
	const literalParts: string[] = [];
	const strippedParts: string[] = [];
	const inlineImages: IndexedInlineImage[] = [];
	let imagesCount = 0;
	let strippedImageBlocks = 0;
	for (const block of blocks) {
		if (!isJsonObject(block)) continue;
		if (block["type"] === "tool_result" || isJsonObject(block["functionResponse"])) continue;
		if (typeof block["text"] === "string") {
			literalParts.push(block["text"]);
			if (isImageRemovedPlaceholderBlock(block, inGeminiParts)) {
				strippedImageBlocks += 1;
			} else {
				strippedParts.push(block["text"]);
			}
			continue;
		}
		if (!inGeminiParts) {
			if (block["type"] === "input_image") {
				imagesCount += 1;
				if (!maxImageBytes) continue;
				if (typeof block["image_url"] === "string") {
					const parsed = parseUrlOrSnapshotImage(block["image_url"], maxImageBytes, sessionDir);
					if (parsed) inlineImages.push({ ...parsed, imageIndex: imagesCount - 1 });
				}
			} else if (block["type"] === "image_url") {
				imagesCount += 1;
				if (!maxImageBytes) continue;
				if (isJsonObject(block["image_url"]) && typeof block["image_url"]["url"] === "string") {
					const parsed = parseUrlOrSnapshotImage(block["image_url"]["url"], maxImageBytes, sessionDir);
					if (parsed) inlineImages.push({ ...parsed, imageIndex: imagesCount - 1 });
				}
			} else if (block["type"] === "image") {
				imagesCount += 1;
				if (!maxImageBytes) continue;
				if (isJsonObject(block["source"]) && block["source"]["type"] === "base64" && typeof block["source"]["data"] === "string") {
					const parsed = decodeBase64Image(block["source"]["data"], maxImageBytes);
					if (parsed) inlineImages.push({ ...parsed, imageIndex: imagesCount - 1 });
				} else if (
					isJsonObject(block["source"]) &&
					block["source"]["type"] === "url" &&
					typeof block["source"]["url"] === "string"
				) {
					const parsed = parseUrlOrSnapshotImage(block["source"]["url"], maxImageBytes, sessionDir);
					if (parsed) inlineImages.push({ ...parsed, imageIndex: imagesCount - 1 });
				}
			}
		} else if (isJsonObject(block["inlineData"])) {
			imagesCount += 1;
			if (!maxImageBytes) continue;
			if (typeof block["inlineData"]["data"] === "string") {
				const parsed = decodeBase64Image(block["inlineData"]["data"], maxImageBytes);
				if (parsed) inlineImages.push({ ...parsed, imageIndex: imagesCount - 1 });
			}
		} else if (
			isJsonObject(block["fileData"]) &&
			typeof block["fileData"]["fileUri"] === "string" &&
			block["fileData"]["fileUri"].startsWith(IMAGE_SNAPSHOT_PREFIX)
		) {
			imagesCount += 1;
			if (!maxImageBytes) continue;
			const parsed = parseUrlOrSnapshotImage(block["fileData"]["fileUri"], maxImageBytes, sessionDir);
			if (parsed) inlineImages.push({ ...parsed, imageIndex: imagesCount - 1 });
		}
	}
	const rawText = literalParts.join(" ");
	return {
		text: normalizeUserMatchText(rawText),
		rawText,
		imagesCount,
		strippedText: normalizeUserMatchText(strippedParts.join(" ")),
		strippedImageBlocks,
		inlineImages,
	};
}

function matchesTranscriptTextAndImages(
	entry: MatchableUserTurn,
	text: string,
	imagesCount: number,
): boolean {
	if (entry.images !== undefined && imagesCount > entry.images) return false;
	const entryText = entry.text ?? "";
	if (entryText.length === 0) {
		if (text.length !== 0) return false;
		return entry.images === undefined || entry.images === 0 || imagesCount > 0;
	}
	return entryText === text;
}

function transcriptUserMatches(entry: MatchableUserTurn, item: ParsedTranscriptUserForInlineMatch): boolean {
	if (matchesTranscriptTextAndImages(entry, item.text, item.imagesCount)) return true;
	if (item.strippedImageBlocks === 0) return false;
	if (matchesTranscriptTextAndImages(entry, item.strippedText, item.imagesCount + item.strippedImageBlocks)) {
		return true;
	}
	if (item.strippedImageBlocks >= 2 && item.strippedText.length === 0) {
		return matchesTranscriptTextAndImages(
			entry,
			IMAGE_REMOVED_NOTE,
			item.imagesCount + item.strippedImageBlocks - 1,
		);
	}
	return false;
}

export function alignTranscriptUserItems(
	items: readonly JsonObject[],
	timelineUsers: readonly TimelineUserForInlineMatch[],
): readonly (number | null)[] {
	if (timelineUsers.length === 0 || items.length === 0) {
		return timelineUsers.map(() => null);
	}
	const normalizedEntries = timelineUsers.map((entry) => {
		const text = normalizeUserMatchText(entry.rawText ?? entry.text ?? "");
		const images = entry.contextOnly
			? 0
			: entry.imagesKnown
				? (entry.images ?? 0)
				: undefined;
		return {
			text,
			...(images !== undefined ? { images } : {}),
		};
	});
	const allowHarness = normalizedEntries.some((entry) => entry.text.startsWith("[harness]"));
	const allowEmptyNoImage = normalizedEntries.some((entry) => entry.text.length === 0 && (entry.images ?? 0) === 0);

	const transcriptUsers: (ParsedTranscriptUserForInlineMatch & { itemIndex: number })[] = [];
	for (const [itemIndex, item] of items.entries()) {
		if (item["role"] !== "user" || isToolResponseUserItem(item)) continue;
		const parsed = parseTranscriptUserForInlineMatch(item, 0);
		const isHarness =
			parsed.strippedImageBlocks === 0 &&
			parsed.text !== IMAGE_REMOVED_NOTE &&
			parsed.rawText.trimStart().startsWith("[harness]");
		if (!allowHarness && isHarness) continue;
		if (parsed.text.length === 0 && parsed.imagesCount === 0 && parsed.strippedImageBlocks === 0 && !allowEmptyNoImage) {
			continue;
		}
		transcriptUsers.push({ ...parsed, itemIndex });
	}
	if (transcriptUsers.length === 0) {
		return timelineUsers.map(() => null);
	}
	const alignment = alignMessageRecords(normalizedEntries, transcriptUsers, {
		matches: transcriptUserMatches,
	});
	return timelineUsers.map((entry, idx) => {
		if (entry.contextOnly) return null;
		const aligned = alignment.users[idx];
		if (!aligned || aligned.ambiguous || aligned.record === null) return null;
		return aligned.record.itemIndex;
	});
}

export function readTranscriptInlineImages(
	item: JsonObject,
	maxBytes: number,
	sessionDir?: string,
): readonly IndexedInlineImage[] {
	if (item["role"] !== "user" || isToolResponseUserItem(item)) return [];
	return parseTranscriptUserForInlineMatch(item, maxBytes, sessionDir).inlineImages;
}

export function alignTranscriptInlineImages(
	items: readonly JsonObject[],
	timelineUsers: readonly TimelineUserForInlineMatch[],
	maxImageBytes = MAX_EXPORT_IMAGE_BYTES,
	sessionDir?: string,
): ReadonlyArray<readonly InlineImageData[]> {
	return alignTranscriptUserItems(items, timelineUsers).map((index) => {
		if (index === null) return [];
		return readTranscriptInlineImages(items[index]!, maxImageBytes, sessionDir).map(({ mimeType, data }) => ({
			mimeType,
			data,
		}));
	});
}

export function safeReadBashOutput(sessionDir: string, source: unknown, command: string): string {
	if (typeof source !== "string" || !source) return "";
	const fileName = basename(source);
	if (!SESSION_TOOL_OUTPUT_FILE_RE.test(fileName)) return "";
	const outputsDir = resolveSessionOutputsDir(sessionDir);
	if (!outputsDir) return "";
	const text = readBoundedText(join(outputsDir, fileName), MAX_EXPORT_OUTPUT_BYTES);
	if (text === null) return "";
	const prefix = `$ ${command}\n`;
	if (command && text.startsWith(prefix)) {
		return text.slice(prefix.length);
	}
	const nl = text.indexOf("\n");
	return nl >= 0 ? text.slice(nl + 1) : text;
}

function readSafeTranscriptItems(sessionDir: string): JsonObject[] {
	const raw = readBoundedText(join(sessionDir, "transcript.json"), MAX_TRANSCRIPT_BYTES);
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	return normalizeTranscriptItems(parsed) ?? [];
}

function extractTranscriptMessages(
	sessionDir: string,
	rawItems?: readonly JsonObject[],
): Array<{ readonly role: "user" | "assistant"; readonly text: string; readonly rawText?: string; readonly images?: number }> {
	const items = rawItems ?? readSafeTranscriptItems(sessionDir);
	if (items.length === 0) return [];
	const cfg = readSafeJsonObject(join(sessionDir, "config.json"));
	const provider: ProviderName = cfg && isProviderName(cfg["provider"]) ? cfg["provider"] : "openai-responses";
	let normalized: readonly JsonObject[];
	try {
		normalized = convertTranscript(items, provider, "openai-responses");
	} catch {
		normalized = items;
	}

	const messages: Array<{ readonly role: "user" | "assistant"; readonly text: string; readonly rawText?: string; readonly images?: number }> = [];
	for (const item of normalized) {
		const role = item["role"];
		if (role !== "user" && role !== "assistant") continue;
		if (role === "user") {
			if (isToolResponseUserItem(item)) continue;
			const parsed = parseTranscriptUserForInlineMatch(item, 0);
			const isHarness =
				parsed.strippedImageBlocks === 0 &&
				parsed.text !== IMAGE_REMOVED_NOTE &&
				parsed.rawText.trimStart().startsWith("[harness]");
			if (isHarness) continue;
			if (parsed.text || parsed.imagesCount > 0) {
				messages.push({ role, text: parsed.text, rawText: parsed.rawText, images: parsed.imagesCount });
			}
			continue;
		}
		const content = item["content"];
		let text = "";
		if (typeof content === "string") {
			text = content;
		} else if (Array.isArray(content)) {
			text = content
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.join("");
		} else if (Array.isArray(item["parts"])) {
			text = item["parts"]
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.join("");
		}
		const cleaned = text.trim();
		if (cleaned) messages.push({ role, text: cleaned });
	}
	return messages;
}

export function buildRewindAwareTimeline(sessionDir: string): ExportTimelineEntry[] {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const out: ExportTimelineEntry[] = [];
	const userStartIndices: number[] = [];
	let imageCursor = 0;
	let pendingBash: {
		command: string;
		description: string;
	} | null = null;
	let sawRewind = false;

	const flushPending = (interrupted: boolean) => {
		if (!pendingBash) return;
		out.push({
			kind: "bash",
			command: pendingBash.command,
			description: pendingBash.description,
			exitCode: null,
			killed: interrupted,
			durationS: null,
			output: "",
		});
		pendingBash = null;
	};

	const readJournal = forEachJournalEvent(journalPath, (ev) => {
		const kind = ev["kind"];
		if ((kind === "user" || kind === "interrupt" || kind === "assistant" || kind === "rewind") && pendingBash) {
			flushPending(kind === "interrupt");
		}
		if (kind === "rewind") {
			sawRewind = true;
			const users = typeof ev["users"] === "number" && Number.isInteger(ev["users"]) && ev["users"] >= 0 ? ev["users"] : 0;
			const cut = users < userStartIndices.length ? (userStartIndices[users] ?? out.length) : out.length;
			out.length = cut;
			userStartIndices.length = Math.min(users, userStartIndices.length);
			pendingBash = null;
		} else if (kind === "user") {
			const rawText = typeof ev["text"] === "string" ? ev["text"] : "";
			if (ev["context_only"]) {
				out.push({ kind: "shared", text: rawText, rawText });
			} else {
				const queued = Boolean(ev["queued"] || ev["steered"]);
				if (!queued) userStartIndices.push(out.length);
				const imagesRaw = ev["images"];
				const imagesKnown = typeof imagesRaw === "number" && Number.isInteger(imagesRaw) && imagesRaw >= 0;
				const images = imagesKnown ? imagesRaw : 0;
				const imageStart = imageCursor;
				if (!queued) imageCursor += images;
				out.push({
					kind: "user",
					text: withoutContextPrefix(rawText).trim(),
					rawText,
					ts: typeof ev["ts"] === "number" ? ev["ts"] : null,
					queued,
					images,
					imagesKnown,
					imageStart,
				});
			}
		} else if (kind === "assistant" && typeof ev["text"] === "string" && ev["text"]) {
			out.push({ kind: "assistant", text: ev["text"] });
		} else if (kind === "tool_call") {
			flushPending(false);
			if (ev["tool"] === "bash") {
				const args = parseJsonLine(typeof ev["args"] === "string" ? ev["args"] : "{}") ?? {};
				pendingBash = {
					command: typeof args["command"] === "string" ? args["command"] : "",
					description: typeof args["description"] === "string" ? args["description"] : "",
				};
			}
		} else if ((kind === "tool_result" || kind === "tool_error") && ev["tool"] === "bash" && pendingBash) {
			const output = kind === "tool_error"
				? (typeof ev["error"] === "string" ? ev["error"] : "")
				: safeReadBashOutput(sessionDir, ev["output"], pendingBash.command);
			out.push({
				kind: "bash",
				command: pendingBash.command,
				description: pendingBash.description,
				exitCode: typeof ev["exit_code"] === "number" ? ev["exit_code"] : (kind === "tool_error" ? 1 : 0),
				killed: Boolean(ev["killed"]),
				durationS: typeof ev["duration_s"] === "number" ? ev["duration_s"] : null,
				output,
				error: kind === "tool_error" && typeof ev["error"] === "string" ? ev["error"] : undefined,
			});
			pendingBash = null;
		} else if (kind === "transcript_edit") {
			out.push({
				kind: "edit",
				you: ev["when"] === "between turns",
				itemsBefore: typeof ev["items_before"] === "number" ? ev["items_before"] : undefined,
				itemsAfter: typeof ev["items_after"] === "number" ? ev["items_after"] : undefined,
			});
		} else if (kind === "compaction" || kind === "compaction_failed") {
			out.push({
				kind,
				tokensBefore: typeof ev["tokens_before"] === "number" ? ev["tokens_before"] : undefined,
				tokensAfterEst: typeof ev["estimated_tokens_after"] === "number" ? ev["estimated_tokens_after"] : undefined,
				fallback: ev["fallback"] === true ? true : undefined,
				error: typeof ev["error"] === "string" ? ev["error"] : undefined,
			});
		} else if (kind === "interrupt") {
			out.push({ kind: "interrupt" });
		} else if (kind === "refusal") {
			out.push({ kind: "refusal" });
		}
	});
	if (readJournal) flushPending(false);

	if (out.length === 0 && !sawRewind) {
		for (const msg of extractTranscriptMessages(sessionDir)) {
			out.push(
				msg.rawText !== undefined
					? {
						kind: msg.role,
						text: msg.text,
						rawText: msg.rawText,
						...(msg.images !== undefined && msg.images > 0 ? { images: msg.images, imagesKnown: true } : { imagesKnown: false }),
					}
					: { kind: msg.role, text: msg.text },
			);
		}
	}

	return out;
}

function escapeHtml(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function renderInlineMarkdown(raw: string): string {
	const placeholders: string[] = [];
	const withCode = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => {
		const token = `\u0000CODE${placeholders.length}\u0000`;
		placeholders.push(`<code>${escapeHtml(code)}</code>`);
		return token;
	});
	let html = escapeHtml(withCode);
	html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
		`<a href="${url}" rel="noopener noreferrer">${label}</a>`,
	);
	html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	html = html.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? "");
}

function renderSafeMarkdownHtml(markdown: string): string {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (!line.trim()) {
			i++;
			continue;
		}
		const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceMatch) {
			const fence = fenceMatch[1] ?? "```";
			const lang = (fenceMatch[2] ?? "").trim().replace(/[^A-Za-z0-9_+-]/g, "");
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !(lines[i] ?? "").startsWith(fence)) {
				codeLines.push(lines[i] ?? "");
				i++;
			}
			if (i < lines.length) i++;
			const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
			out.push(`<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
			continue;
		}
		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (heading) {
			const level = (heading[1] ?? "#").length;
			out.push(`<h${level}>${renderInlineMarkdown(heading[2] ?? "")}</h${level}>`);
			i++;
			continue;
		}
		if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
			out.push("<hr>");
			i++;
			continue;
		}
		if (line.startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
				quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
				i++;
			}
			out.push(`<blockquote>${renderSafeMarkdownHtml(quoteLines.join("\n"))}</blockquote>`);
			continue;
		}
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ul>${items.join("")}</ul>`);
			continue;
		}
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
				items.push(`<li>${renderInlineMarkdown((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""))}</li>`);
				i++;
			}
			out.push(`<ol>${items.join("")}</ol>`);
			continue;
		}
		const para: string[] = [line];
		i++;
		while (
			i < lines.length &&
			(lines[i] ?? "").trim() !== "" &&
			!/^(`{3,}|~{3,}|#{1,6}\s|>|\s*[-*+]\s+|\s*\d+\.\s+|(\*{3,}|-{3,}|_{3,})\s*$)/.test(lines[i] ?? "")
		) {
			para.push(lines[i] ?? "");
			i++;
		}
		out.push(`<p>${para.map(renderInlineMarkdown).join("<br>")}</p>`);
	}
	return out.join("\n");
}

export function readSessionRasterImage(sessionDir: string, name: string, maxBytes: number): InlineImageData | null {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(name) || name.includes("..")) return null;
	const dir = join(sessionDir, "images");
	try {
		if (!lstatSync(sessionDir).isDirectory() || !lstatSync(dir).isDirectory()) return null;
	} catch {
		return null;
	}
	const bytes = readBoundedSessionFile(join(dir, name), maxBytes + 1);
	if (!bytes?.length || bytes.length > maxBytes) return null;
	const mimeType = imageMime(bytes);
	return mimeType ? { mimeType, data: bytes.toString("base64") } : null;
}

function renderEmbeddedImage(sessionDir: string, name: string): string {
	const image = readSessionRasterImage(sessionDir, name, MAX_EXPORT_IMAGE_BYTES);
	if (!image) return "";
	return `<img class="att" alt="${escapeHtml(name)}" src="data:${image.mimeType};base64,${image.data}">`;
}

function renderInlineImage(image: InlineImageData, index: number): string {
	const ext = IMAGE_MIME_EXT[image.mimeType] ?? ".img";
	const alt = `image-${String(index + 1).padStart(2, "0")}${ext}`;
	return `<img class="att" alt="${escapeHtml(alt)}" src="data:${image.mimeType};base64,${image.data}">`;
}

function clipOutputLines(raw: string, maxLines: number): string[] {
	const trimmed = raw.replace(/\n+$/, "");
	if (!trimmed) return [];
	const lines = trimmed.split(/\r?\n/);
	if (lines.length <= maxLines) return lines;
	const half = Math.floor(maxLines / 2);
	return [...lines.slice(0, half), `… ${lines.length - maxLines} lines …`, ...lines.slice(-half)];
}

const EXPORT_HTML_CSS = `
:root { --bg:#ffffff; --fg:#1f2328; --dim:#6e7781; --card:#f6f8fa; --line:#d8dee4; --accent:#0e8a7e; --ok:#1a7f37;
  --err:#cf222e; --code:#eff1f3; --you:#eef6f5; }
@media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --fg:#e6edf3; --dim:#8b949e; --card:#161b22; --line:#30363d;
  --accent:#4fd1c5; --ok:#4eba65; --err:#ff6b6b; --code:#1f242c; --you:#122624; } }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif; }
main { max-width:880px; margin:0 auto; padding:40px 20px 80px; }
header h1 { font-size:24px; line-height:1.3; margin:0 0 8px; }
.meta { color:var(--dim); font-size:13px; overflow-wrap:anywhere; }
.stats { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0 32px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:6px 12px; font-size:13px; }
.stat b { display:block; font-size:16px; }
.entry { margin:18px 0; }
.you { background:var(--you); border-left:3px solid var(--accent); border-radius:6px; padding:10px 14px; white-space:pre-wrap; overflow-wrap:anywhere; }
.label { font-size:12px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; margin-bottom:4px; }
.reply > :first-child { margin-top:0; } .reply > :last-child { margin-bottom:0; }
.reply pre, pre.out { background:var(--code); border-radius:6px; padding:10px 12px; overflow-x:auto; font-size:13px; line-height:1.45; }
code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:.92em; }
.reply :not(pre) > code { background:var(--code); padding:1px 5px; border-radius:4px; }
details.tool { border:1px solid var(--line); border-radius:8px; background:var(--card); }
details.tool > summary { cursor:pointer; padding:8px 12px; list-style:none; display:flex; gap:8px; align-items:baseline; font-size:14px; }
details.tool > summary::-webkit-details-marker { display:none; }
details.tool[open] > summary { border-bottom:1px solid var(--line); }
.dot { color:var(--ok); } .bad .dot { color:var(--err); }
.name { font-weight:600; } .arg { font-family:ui-monospace,Menlo,monospace; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; }
.side { color:var(--dim); font-size:12px; white-space:nowrap; }
details.tool .body { padding:4px 12px 12px; }
pre.out { margin:8px 0 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.note { color:var(--dim); font-size:13px; text-align:center; margin:22px 0; }
.note::before, .note::after { content:"—"; margin:0 8px; color:var(--line); }
img.att { max-width:100%; border-radius:6px; border:1px solid var(--line); margin-top:8px; display:block; }
footer { color:var(--dim); font-size:12px; margin-top:48px; text-align:center; }
`.trim();

export function renderSessionMarkdownExport(sessionDir: string, maxOutputLines = MAX_EXPORT_MD_OUTPUT_LINES): string {
	const id = basename(sessionDir);
	const info = sessionInfo(sessionDir);
	const cfg = readSafeJsonObject(join(sessionDir, "config.json")) ?? {};
	const meta = info?.meta ?? {};
	const title = info?.title || id;
	const timeline = buildRewindAwareTimeline(sessionDir);
	const fence = "````";
	const out: string[] = [
		`# ${title}`,
		"",
		`FreeHandTS session \`${id}\` · ${info?.cwd ?? ""} · ${String(cfg["provider"] ?? "openai-responses")} ${String(cfg["model"] ?? "")} · started ${info?.created ?? ""}`,
		"",
	];
	for (const entry of timeline) {
		if (entry.kind === "user") {
			out.push(`## You${entry.queued ? " (queued while the model worked)" : ""}`, "", entry.text ?? "", "");
		} else if (entry.kind === "shared") {
			out.push("## You (shared)", "", `${fence}text`, entry.text ?? "", fence, "");
		} else if (entry.kind === "assistant") {
			out.push("## Model", "", entry.text ?? "", "");
		} else if (entry.kind === "bash") {
			const body = clipOutputLines(entry.output ?? "", maxOutputLines);
			const status = entry.exitCode == null ? "interrupted" : entry.killed ? "killed (timeout)" : `exit ${entry.exitCode}`;
			const dur = entry.durationS !== null && entry.durationS !== undefined ? `, ${entry.durationS}s` : "";
			out.push(`${fence}console`, `$ ${entry.command ?? ""}`, ...body, `[${status}${dur}]`, fence, "");
		} else if (entry.kind === "edit") {
			const who = entry.you ? "You edited" : "The model edited";
			out.push(`> ↺ ${who} the context (${entry.itemsBefore ?? 0} → ${entry.itemsAfter ?? 0} items)`, "");
		} else if (entry.kind === "interrupt") {
			out.push("> ⏹ interrupted", "");
		} else if (entry.kind === "refusal") {
			out.push("> The model declined to continue", "");
		}
	}
	if (Object.keys(meta).length > 0) {
		const inTok = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
		const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
		const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
		const cachedPct = inTok > 0 ? Math.round((100 * cachedTok) / inTok) : 0;
		const { costUsd, costKnown } = normalizePersistedCost(meta);
		const costStr = costKnown
			? `$${costUsd.toFixed(2)} at API prices`
			: "cost unknown";
		out.push(
			"---",
			"",
			`${String(meta["model_calls"] ?? 0)} model calls · ${String(meta["tool_calls"] ?? 0)} tool calls · input ${inTok.toLocaleString("en-US")} tokens (${cachedPct}% cached) · output ${outTok.toLocaleString("en-US")} · ${costStr}`,
			"",
		);
	}
	return out.join("\n");
}

export function renderSessionHtmlExport(sessionDir: string): string {
	const id = basename(sessionDir);
	const info = sessionInfo(sessionDir);
	const cfg = readSafeJsonObject(join(sessionDir, "config.json")) ?? {};
	const meta = info?.meta ?? {};
	const title = info?.title || id;
	const timeline = buildRewindAwareTimeline(sessionDir);
	const records = readMessageRecords(sessionDir);
	const acceptedUsers = timeline.filter((entry) => entry.kind === "user" && !entry.queued);
	const resolvedPictures = resolveTimelinePictures(sessionDir, acceptedUsers, records);
	const allTimelineUsers: TimelineUserForInlineMatch[] = [];
	const timelineUserIndexByEntry = new Map<number, number>();
	let needsInlineFallback = false;
	let acceptedScan = 0;
	for (let i = 0; i < timeline.length; i += 1) {
		const entry = timeline[i]!;
		if (entry.kind === "shared") {
			timelineUserIndexByEntry.set(i, allTimelineUsers.length);
			allTimelineUsers.push({
				text: entry.text,
				rawText: entry.rawText ?? entry.text,
				images: 0,
				imagesKnown: true,
				contextOnly: true,
			});
		} else if (entry.kind === "user") {
			timelineUserIndexByEntry.set(i, allTimelineUsers.length);
			allTimelineUsers.push({
				text: entry.text,
				rawText: entry.rawText ?? entry.text,
				images: entry.images,
				imagesKnown: entry.imagesKnown,
				contextOnly: false,
				queued: entry.queued,
			});
			const storedCount = entry.queued ? 0 : (resolvedPictures[acceptedScan++]?.length ?? 0);
			if (storedCount === 0 && ((entry.images ?? 0) > 0 || entry.queued || entry.imagesKnown === false)) {
				needsInlineFallback = true;
			}
		}
	}
	const inlineImagesByUser = needsInlineFallback
		? alignTranscriptInlineImages(
			readSafeTranscriptItems(sessionDir),
			allTimelineUsers,
			MAX_EXPORT_IMAGE_BYTES,
			sessionDir,
		)
		: [];
	let acceptedIndex = 0;
	const parts: string[] = [];

	for (let i = 0; i < timeline.length; i += 1) {
		const entry = timeline[i]!;
		if (entry.kind === "user") {
			let pics = "";
			if (!entry.queued) {
				const names = resolvedPictures[acceptedIndex++] ?? [];
				for (const name of names) {
					pics += renderEmbeddedImage(sessionDir, name);
				}
			}
			if (!pics) {
				const userIdx = timelineUserIndexByEntry.get(i);
				const inlineList = userIdx !== undefined ? (inlineImagesByUser[userIdx] ?? []) : [];
				for (let k = 0; k < inlineList.length; k += 1) {
					pics += renderInlineImage(inlineList[k]!, k);
				}
			}
			const label = `You${entry.queued ? " · sent while the model worked" : ""}`;
			parts.push(`<div class="entry"><div class="label">${label}</div><div class="you">${escapeHtml(entry.text ?? "")}</div>${pics}</div>`);
		} else if (entry.kind === "shared") {
			parts.push(`<div class="entry"><div class="label">You · shared output</div><pre class="out">${escapeHtml(entry.text ?? "")}</pre></div>`);
		} else if (entry.kind === "assistant") {
			parts.push(`<div class="entry reply">${renderSafeMarkdownHtml(entry.text ?? "")}</div>`);
		} else if (entry.kind === "bash") {
			const command = entry.command ?? "";
			const ok = entry.exitCode === 0 && !entry.killed;
			const side = entry.exitCode === null || entry.exitCode === undefined
				? "interrupted"
				: `${entry.killed ? "killed (timeout)" : `exit ${entry.exitCode}`}${entry.durationS !== null && entry.durationS !== undefined ? ` · ${entry.durationS}s` : ""}`;
			const lines = clipOutputLines(entry.output ?? "", MAX_EXPORT_HTML_OUTPUT_LINES);
			const summaryArg = entry.description || command.split(/\r?\n/, 1)[0] || "";
			const body =
				`<pre class="out"><code>$ ${escapeHtml(command)}</code></pre>` +
				(lines.length > 0 ? `<pre class="out">${escapeHtml(lines.join("\n"))}</pre>` : "");
			parts.push(
				`<div class="entry"><details class="tool${ok ? "" : " bad"}"><summary><span class="dot">●</span><span class="name">Bash</span><span class="arg">${escapeHtml(summaryArg)}</span><span class="side">${escapeHtml(side)}</span></summary><div class="body">${body}</div></details></div>`,
			);
		} else if (entry.kind === "edit") {
			const who = entry.you ? "You edited the context" : "The model edited its context";
			parts.push(`<div class="note">✂ ${escapeHtml(who)}: ${entry.itemsBefore ?? 0} → ${entry.itemsAfter ?? 0} items</div>`);
		} else if (entry.kind === "compaction") {
			const head = entry.fallback ? "Context nearly full, compacted as a fallback" : "Context compacted";
			parts.push(`<div class="note">${head} (${entry.tokensBefore ?? 0} → ${entry.tokensAfterEst ?? 0} est. tokens)</div>`);
		} else if (entry.kind === "compaction_failed") {
			parts.push(`<div class="note">Context compaction failed${entry.error ? `: ${escapeHtml(entry.error)}` : ""}</div>`);
		} else if (entry.kind === "interrupt") {
			parts.push('<div class="note">Interrupted</div>');
		} else if (entry.kind === "refusal") {
			parts.push('<div class="note">The model declined to continue</div>');
		}
	}

	const stats: Array<readonly [string, string]> = [];
	if (Object.keys(meta).length > 0) {
		const inp = typeof meta["input_tokens"] === "number" ? meta["input_tokens"] : 0;
		const cachedTok = typeof meta["cached_tokens"] === "number" ? meta["cached_tokens"] : 0;
		const cached = inp > 0 ? `${Math.round((100 * cachedTok) / inp)}%` : "–";
		const outTok = typeof meta["output_tokens"] === "number" ? meta["output_tokens"] : 0;
		const { costUsd, costKnown } = normalizePersistedCost(meta);
		const costPrefix = meta["auth"] === "chatgpt" ? "≈" : "";
		const cost = costKnown ? `${costPrefix}$${costUsd.toFixed(2)}` : "unknown";
		stats.push(
			["Model calls", String(meta["model_calls"] ?? 0)],
			["Tool calls", String(meta["tool_calls"] ?? 0)],
			["Input tokens", inp.toLocaleString("en-US")],
			["Cached", cached],
			["Output tokens", outTok.toLocaleString("en-US")],
			[meta["auth"] === "chatgpt" ? "Cost at API prices" : "Cost", cost],
			["Context edits", String(meta["transcript_edits"] ?? 0)],
		);
	}
	const started = (info?.created ?? "").replace("T", " ").slice(0, 16);
	const modelLabel = typeof cfg["model"] === "string" ? cfg["model"] : "";
	const effortLabel = typeof cfg["reasoning_effort"] === "string" ? cfg["reasoning_effort"] : "";
	const metaPieces = [modelLabel, effortLabel, info?.cwd ?? "", started ? `started ${started}` : ""].filter(Boolean);
	const headerHtml =
		`<header><h1>${escapeHtml(title)}</h1><div class="meta">${escapeHtml(metaPieces.join(" · "))}</div></header>` +
		`<div class="stats">${stats.map(([label, value]) => `<div class="stat"><b>${escapeHtml(value)}</b>${escapeHtml(label)}</div>`).join("")}</div>`;
	const exportedAt = new Date().toISOString().replace("T", " ").slice(0, 16);
	return (
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
		`<title>${escapeHtml(title)} · FreeHandTS</title><style>${EXPORT_HTML_CSS}</style></head><body><main>${headerHtml}` +
		`${parts.join("\n")}` +
		`<footer>Exported from FreeHandTS on ${escapeHtml(exportedAt)} · session ${escapeHtml(id)}</footer></main></body></html>\n`
	);
}

export const exportSessionHtml = renderSessionHtmlExport;
