// Portions of historical reply branch, three-mode rewind, and Try again are adapted from
// Microsoft FreeHand (control.py, export.py, ui.py at bbf24ccf).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
	Agent,
	IMAGE_REMOVED_NOTE,
	imageMime,
	imagePart,
	isJsonObject,
	parseSessionId,
	withoutContextPrefix,
	type JsonObject,
	type ResponseImagePart,
	type SessionId,
} from "@freehandts/core";
import {
	alignMessageRecords,
	atomicWriteJson,
	forkSession,
	keptRecordPrefixLength,
	readTranscriptItems,
	readTranscriptItemsOrNull,
	SnapshotConflict,
	SnapshotError,
	Snapshots,
	SnapshotStalePreviewError,
	type MatchableUserTurn,
	type MessageRecordAlignment,
	type SnapshotRestoreFileStat,
} from "@freehandts/host";

export type RewindMode = "conversation" | "code" | "both";

export type HistoryActionErrorCode =
	| "out_of_range"
	| "stale_selection"
	| "busy"
	| "transcript_missing"
	| "no_file_changes"
	| "snapshot_error"
	| "snapshot_conflict"
	| "stale_preview"
	| "no_overwritten_changes"
	| "image_missing"
	| "invalid_mode";

export class HistoryActionError extends Error {
	public readonly code: HistoryActionErrorCode;
	public readonly conflictPaths?: readonly string[];

	public constructor(
		message: string,
		code: HistoryActionErrorCode,
		conflictPaths?: readonly string[],
	) {
		super(message);
		this.name = "HistoryActionError";
		this.code = code;
		if (conflictPaths) this.conflictPaths = [...conflictPaths];
	}
}

export class TryAgainSendError extends Error {
	public readonly rewound: RewindResult;
	public readonly causeError: unknown;

	public constructor(rewound: RewindResult, causeError: unknown) {
		super(causeError instanceof Error ? causeError.message : String(causeError));
		this.name = "TryAgainSendError";
		this.rewound = rewound;
		this.causeError = causeError;
	}
}

export interface HistorySelectionOptions {
	readonly expectedText?: string;
	readonly expectedCount?: number;
	readonly expectedTranscriptSha?: string;
}

export interface RewindOptions extends HistorySelectionOptions {
	readonly force?: boolean;
	readonly expectedPreviewToken?: string;
	readonly requireEnd?: boolean;
}

export interface MessageRecord {
	readonly items?: number;
	readonly commit?: string | null;
	readonly text: string;
	readonly time: number;
	readonly pictures?: readonly string[];
}

export interface AskedMessage {
	readonly n: number;
	readonly text: string;
	readonly imagesCount: number;
	readonly ts: number | null;
	readonly pictures: readonly string[];
	readonly record: MessageRecord | null;
}

export interface StoredPicture {
	readonly name: string;
	readonly mime: string;
	readonly bytes: Uint8Array;
	readonly part: ResponseImagePart;
}

export interface RewindPreview {
	readonly n: number;
	readonly text: string;
	readonly pictures: readonly string[];
	readonly canRevertConversation: boolean;
	readonly canRevertFiles: boolean;
	readonly files: readonly SnapshotRestoreFileStat[];
	readonly conflicts: readonly string[];
	readonly previewToken: string | null;
	readonly off: string | null;
}

export interface RewindResult {
	readonly n: number;
	readonly what: RewindMode;
	readonly conversation: boolean;
	readonly text: string;
	readonly pictures: readonly StoredPicture[];
	readonly fileCount: number;
	readonly files: readonly SnapshotRestoreFileStat[];
	readonly overwritten: readonly string[];
}

export interface BranchResult {
	readonly sessionId: SessionId;
	readonly sessionDir: string;
	readonly sourceSessionId: string;
	readonly branchedAt: number;
	readonly itemCount: number;
}

export interface RecordedMessageHandle {
	readonly time: number;
	readonly text: string;
	readonly items: number;
	readonly pictures: readonly string[];
}

const SAFE_PICTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UNCERTAIN_HISTORY_MESSAGE = "Cannot safely determine which saved messages to keep at this point.";
const AMBIGUOUS_CHECKPOINT_MESSAGE =
	"Cannot determine which saved file checkpoint belongs to this message.";
const MIME_TO_EXT: Readonly<Record<string, string>> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

export function isRewindMode(value: unknown): value is RewindMode {
	return value === "conversation" || value === "code" || value === "both";
}

export function stripLeadingContext(text: string): string {
	return withoutContextPrefix(text).trim();
}

export function normalizeUserSelectionText(text: string): string {
	return stripLeadingContext(text).replace(/\r\n/g, "\n").trim();
}

function firstLine(text: string): string {
	return text.trim().split(/\r?\n/, 1)[0] ?? "";
}

export function readTranscriptSha(sessionDir: string): string {
	const file = join(sessionDir, "transcript.json");
	if (!existsSync(file)) return "";
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch {
		return "";
	}
}

function parseDataUrl(url: string): { readonly mediaType: string; readonly bytes: Buffer } | null {
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
	if (!match?.[1] || !match[2]) return null;
	try {
		return { mediaType: match[1], bytes: Buffer.from(match[2], "base64") };
	} catch {
		return null;
	}
}

export function listStoredImages(sessionDir: string): string[] {
	const folder = join(sessionDir, "images");
	if (!existsSync(folder)) return [];
	try {
		return readdirSync(folder)
			.filter((name) => SAFE_PICTURE_NAME.test(name) && !name.includes(".."))
			.filter((name) => {
				try {
					return lstatSync(join(folder, name)).isFile();
				} catch {
					return false;
				}
			})
			.sort();
	} catch {
		return [];
	}
}

export function storeSessionImageBytes(sessionDir: string, bytes: Uint8Array): string {
	const folder = join(sessionDir, "images");
	mkdirSync(folder, { recursive: true });
	const ext = MIME_TO_EXT[imageMime(bytes) ?? ""] ?? ".bin";
	let nextIndex = 1;
	for (const name of listStoredImages(sessionDir)) {
		const m = /^(\d+)/.exec(name);
		if (m?.[1]) {
			const parsed = Number.parseInt(m[1], 10);
			if (Number.isSafeInteger(parsed) && parsed >= nextIndex) nextIndex = parsed + 1;
		} else {
			nextIndex += 1;
		}
	}
	for (let attempt = 0; attempt < 10_000; attempt += 1) {
		const candidate = `${String(nextIndex + attempt).padStart(4, "0")}${ext}`;
		const fullPath = join(folder, candidate);
		try {
			writeFileSync(fullPath, bytes, { flag: "wx" });
			return candidate;
		} catch (err) {
			if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") continue;
			throw err;
		}
	}
	throw new Error("Could not allocate a unique stored image filename.");
}

export function storeSessionImageParts(
	sessionDir: string,
	images: readonly ResponseImagePart[],
): string[] {
	const stored: string[] = [];
	for (const part of images) {
		const parsed = parseDataUrl(part.image_url);
		if (!parsed) continue;
		stored.push(storeSessionImageBytes(sessionDir, parsed.bytes));
	}
	return stored;
}

export function readStoredPicture(sessionDir: string, name: string): StoredPicture {
	if (!SAFE_PICTURE_NAME.test(name) || name.includes("..")) {
		throw new HistoryActionError("An image of that message is no longer there.", "image_missing");
	}
	const fullPath = join(sessionDir, "images", name);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(fullPath);
	} catch {
		throw new HistoryActionError("An image of that message is no longer there.", "image_missing");
	}
	if (!stat.isFile()) {
		throw new HistoryActionError("An image of that message is no longer there.", "image_missing");
	}
	const bytes = readFileSync(fullPath);
	const mime = imageMime(bytes);
	const part = imagePart(bytes);
	if (!mime || !part) {
		throw new HistoryActionError("An image of that message is no longer there.", "image_missing");
	}
	return { name, mime, bytes: new Uint8Array(bytes), part };
}

export function readStoredPictures(sessionDir: string, names: readonly string[]): StoredPicture[] {
	return names.map((name) => readStoredPicture(sessionDir, name));
}

function parseMessageRecord(value: unknown): MessageRecord | null {
	if (!isJsonObject(value)) return null;
	const text = typeof value["text"] === "string" ? value["text"] : "";
	const time = typeof value["time"] === "number" && Number.isFinite(value["time"]) ? value["time"] : 0;
	const itemsRaw = value["items"];
	const items = typeof itemsRaw === "number" && Number.isInteger(itemsRaw) && itemsRaw >= 0 ? itemsRaw : undefined;
	const commitRaw = value["commit"];
	const commit = typeof commitRaw === "string" && commitRaw.length > 0 ? commitRaw : commitRaw === null ? null : undefined;
	const picturesRaw = value["pictures"];
	const pictures = Array.isArray(picturesRaw)
		? picturesRaw.filter((item): item is string => typeof item === "string" && SAFE_PICTURE_NAME.test(item) && !item.includes(".."))
		: undefined;
	return {
		text,
		time,
		...(items !== undefined ? { items } : {}),
		...(commit !== undefined ? { commit } : {}),
		...(pictures !== undefined ? { pictures } : {}),
	};
}

function serializeMessageRecord(record: MessageRecord): JsonObject {
	return {
		...(record.items !== undefined ? { items: record.items } : {}),
		...(record.commit !== undefined ? { commit: record.commit } : {}),
		text: record.text,
		time: record.time,
		...(record.pictures && record.pictures.length > 0 ? { pictures: [...record.pictures] } : {}),
	};
}

export function readMessageRecords(sessionDir: string): MessageRecord[] {
	const msgPath = join(sessionDir, "messages.json");
	if (!existsSync(msgPath)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(msgPath, "utf8"));
		if (!Array.isArray(parsed)) return [];
		const out: MessageRecord[] = [];
		for (const entry of parsed) {
			const record = parseMessageRecord(entry);
			if (record) out.push(record);
		}
		return out;
	} catch {
		return [];
	}
}

export function saveMessageRecords(sessionDir: string, records: readonly MessageRecord[]): void {
	atomicWriteJson(
		join(sessionDir, "messages.json"),
		records.map(serializeMessageRecord),
	);
}

export function appendAcceptedMessageRecord(
	sessionDir: string,
	params: {
		readonly items: number;
		readonly text: string;
		readonly time: number;
		readonly commit: string | null;
		readonly pictures: readonly string[];
	},
): RecordedMessageHandle {
	const records = readMessageRecords(sessionDir);
	const handle: RecordedMessageHandle = {
		items: params.items,
		text: params.text.slice(0, 4000),
		time: params.time,
		pictures: [...params.pictures],
	};
	records.push({
		items: handle.items,
		commit: params.commit,
		text: handle.text,
		time: handle.time,
		...(handle.pictures.length > 0 ? { pictures: handle.pictures } : {}),
	});
	saveMessageRecords(sessionDir, records);
	return handle;
}

export function updateRecordedMessageCommit(
	sessionDir: string,
	handle: RecordedMessageHandle,
	commit: string | null,
): void {
	const records = readMessageRecords(sessionDir);
	for (let i = records.length - 1; i >= 0; i -= 1) {
		const rec = records[i]!;
		if (rec.time === handle.time && rec.items === handle.items && rec.text === handle.text) {
			records[i] = { ...rec, commit };
			saveMessageRecords(sessionDir, records);
			return;
		}
	}
}

function pendingNotesPath(sessionDir: string): string {
	return join(sessionDir, ".state", "pending-notes.json");
}

export function appendPendingHarnessNote(sessionDir: string, note: string): void {
	const file = pendingNotesPath(sessionDir);
	const existing = readPendingHarnessNotes(sessionDir);
	existing.push(note);
	atomicWriteJson(file, existing);
}

export function readPendingHarnessNotes(sessionDir: string): string[] {
	const file = pendingNotesPath(sessionDir);
	if (!existsSync(file)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
	} catch {
		return [];
	}
}

export function consumePendingHarnessNotes(sessionDir: string, targetNotes: string[]): void {
	const pending = readPendingHarnessNotes(sessionDir);
	const file = pendingNotesPath(sessionDir);
	if (existsSync(file)) rmSync(file, { force: true });
	for (const note of pending) {
		if (!targetNotes.includes(note)) targetNotes.push(note);
	}
}

function itemText(item: JsonObject): string {
	const content = item["content"];
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (isJsonObject(block) && block["type"] !== "tool_result" && typeof block["text"] === "string") {
				parts.push(block["text"]);
			}
		}
		return parts.join(" ");
	}
	const geminiParts = item["parts"];
	if (Array.isArray(geminiParts)) {
		const parts: string[] = [];
		for (const block of geminiParts) {
			if (isJsonObject(block) && typeof block["text"] === "string") {
				parts.push(block["text"]);
			}
		}
		return parts.join(" ");
	}
	return "";
}

export function userItemText(item: JsonObject): string {
	if (item["role"] !== "user") return "";
	return itemText(item);
}

interface ParsedTranscriptUserItem {
	readonly text: string;
	readonly imagesCount: number;
	readonly strippedText: string;
	readonly strippedImageBlocks: number;
}

function isImageRemovedPlaceholderBlock(block: JsonObject, inGeminiParts: boolean): boolean {
	if (block["text"] !== IMAGE_REMOVED_NOTE) return false;
	if (inGeminiParts) {
		return !("functionResponse" in block) && !("inlineData" in block);
	}
	return block["type"] === "input_text" || block["type"] === "text";
}

function parseTranscriptUserItem(item: JsonObject): ParsedTranscriptUserItem {
	const imagesCount = userItemImageCount(item);
	const content = item["content"];
	if (typeof content === "string") {
		const text = normalizeUserSelectionText(content);
		return { text, imagesCount, strippedText: text, strippedImageBlocks: 0 };
	}
	const contentBlocks = Array.isArray(content) ? content : null;
	const geminiBlocks = contentBlocks === null && Array.isArray(item["parts"]) ? item["parts"] : null;
	const blocks = contentBlocks ?? geminiBlocks;
	if (!blocks) {
		return { text: "", imagesCount, strippedText: "", strippedImageBlocks: 0 };
	}
	const inGeminiParts = geminiBlocks !== null;
	const literalParts: string[] = [];
	const strippedParts: string[] = [];
	let strippedImageBlocks = 0;
	for (const block of blocks) {
		if (!isJsonObject(block)) continue;
		if (!inGeminiParts && block["type"] === "tool_result") continue;
		if (typeof block["text"] !== "string") continue;
		literalParts.push(block["text"]);
		if (isImageRemovedPlaceholderBlock(block, inGeminiParts)) {
			strippedImageBlocks += 1;
		} else {
			strippedParts.push(block["text"]);
		}
	}
	return {
		text: normalizeUserSelectionText(literalParts.join(" ")),
		imagesCount,
		strippedText: normalizeUserSelectionText(strippedParts.join(" ")),
		strippedImageBlocks,
	};
}

function isHarnessNoteItem(item: JsonObject): boolean {
	const role = item["role"];
	if (role !== "user" && role !== "developer" && role !== "system") return false;
	if (role === "user") {
		const parsed = parseTranscriptUserItem(item);
		if (parsed.strippedImageBlocks > 0 || parsed.text === IMAGE_REMOVED_NOTE) return false;
	}
	return itemText(item).trimStart().startsWith("[harness]");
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

function userItemImageCount(item: JsonObject): number {
	if (item["role"] !== "user") return 0;
	let count = 0;
	const content = item["content"];
	if (Array.isArray(content)) {
		for (const block of content) {
			if (!isJsonObject(block)) continue;
			const typ = block["type"];
			if (typ === "input_image" || typ === "image_url" || typ === "image") count += 1;
		}
	}
	const geminiParts = item["parts"];
	if (Array.isArray(geminiParts)) {
		for (const block of geminiParts) {
			if (isJsonObject(block) && isJsonObject(block["inlineData"])) count += 1;
		}
	}
	return count;
}

export function extractInlineImagesFromUserItem(item: JsonObject): StoredPicture[] {
	if (item["role"] !== "user") return [];
	const out: StoredPicture[] = [];
	const pushBytes = (bytes: Buffer) => {
		const mime = imageMime(bytes);
		const part = imagePart(bytes);
		if (!mime || !part) return;
		const ext = MIME_TO_EXT[mime] ?? ".bin";
		out.push({
			name: `image-${String(out.length + 1).padStart(2, "0")}${ext}`,
			mime,
			bytes: new Uint8Array(bytes),
			part,
		});
	};
	const content = item["content"];
	if (Array.isArray(content)) {
		for (const block of content) {
			if (!isJsonObject(block)) continue;
			if (block["type"] === "input_image" && typeof block["image_url"] === "string") {
				const parsed = parseDataUrl(block["image_url"]);
				if (parsed) pushBytes(parsed.bytes);
			} else if (block["type"] === "image_url" && isJsonObject(block["image_url"]) && typeof block["image_url"]["url"] === "string") {
				const parsed = parseDataUrl(block["image_url"]["url"]);
				if (parsed) pushBytes(parsed.bytes);
			} else if (block["type"] === "image" && isJsonObject(block["source"]) && block["source"]["type"] === "base64" && typeof block["source"]["data"] === "string") {
				pushBytes(Buffer.from(block["source"]["data"], "base64"));
			}
		}
	}
	const geminiParts = item["parts"];
	if (Array.isArray(geminiParts)) {
		for (const block of geminiParts) {
			if (isJsonObject(block) && isJsonObject(block["inlineData"]) && typeof block["inlineData"]["data"] === "string") {
				pushBytes(Buffer.from(block["inlineData"]["data"], "base64"));
			}
		}
	}
	return out;
}

export function computeCutPoint(
	items: readonly JsonObject[],
	record: MessageRecord | null,
	text: string,
	nth: number,
	hasImages: boolean = false,
): number | null {
	const normalized = normalizeUserSelectionText(text);
	const snippet = normalized.slice(0, 200);
	const allowHarness = snippet.startsWith("[harness]");
	const found: number[] = [];

	if (snippet.length > 0) {
		for (let i = 0; i < items.length; i += 1) {
			const item = items[i]!;
			if (item["role"] !== "user") continue;
			if (isToolResponseUserItem(item)) continue;
			if (!allowHarness && isHarnessNoteItem(item)) continue;
			const parsed = parseTranscriptUserItem(item);
			if (parsed.text.includes(snippet) || (parsed.strippedImageBlocks > 0 && parsed.strippedText.includes(snippet))) {
				found.push(i);
			}
		}
	} else {
		for (let i = 0; i < items.length; i += 1) {
			const item = items[i]!;
			if (item["role"] !== "user") continue;
			if (isToolResponseUserItem(item)) continue;
			if (isHarnessNoteItem(item)) continue;
			const parsed = parseTranscriptUserItem(item);
			if (
				!hasImages
					? parsed.text === ""
					: (parsed.text === "" && parsed.imagesCount > 0) ||
						(parsed.strippedImageBlocks > 0 && parsed.strippedText === "")
			) {
				found.push(i);
			}
		}
	}

	const at = record?.items;
	if (at !== undefined && Number.isInteger(at) && at >= 0 && at < items.length) {
		const anchored = found.find(
			(idx) => idx >= at && idx - at <= 2 && items.slice(at, idx).every(isHarnessNoteItem),
		);
		if (anchored !== undefined) {
			return at;
		}
	}
	const selected = found[Math.max(0, nth)];
	if (selected === undefined) return null;
	return selected;
}

interface JournalUserEntry {
	readonly text: string;
	readonly imagesCount: number;
	readonly matcherImages: number | undefined;
}

interface TranscriptUserRecord extends ParsedTranscriptUserItem {
	readonly itemIndex: number;
}

interface ResolvedAskedMessage {
	readonly message: AskedMessage;
	readonly ambiguous: boolean;
}

interface ResolvedAskedSession {
	readonly asked: readonly ResolvedAskedMessage[];
	readonly records: readonly MessageRecord[];
	readonly alignment: MessageRecordAlignment<MessageRecord>;
	readonly journalUsers: readonly JournalUserEntry[];
	readonly askedToJournalIndex: readonly number[];
}

function resolveAskedMessages(sessionDir: string): ResolvedAskedSession {
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	const stored = listStoredImages(sessionDir);
	const storedSet = new Set(stored);
	let storedCursor = 0;

	interface RawAsked {
		readonly text: string;
		readonly rawText: string;
		readonly imagesCount: number;
		readonly matcherImages: number | undefined;
		readonly ts: number | null;
		readonly sequentialPictures: readonly string[];
	}

	const rawAsked: RawAsked[] = [];
	const journalUsers: JournalUserEntry[] = [];
	const userStartIndices: number[] = [];
	let sawJournalUser = false;
	let sawRewind = false;

	if (existsSync(journalPath)) {
		const lines = readFileSync(journalPath, "utf8").split("\n");
		for (const line of lines) {
			if (!line.trim()) continue;
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			if (!isJsonObject(event)) continue;
			const kind = event["kind"];
			if (kind === "user") {
				const rawText = typeof event["text"] === "string" ? event["text"] : "";
				const imagesRaw = event["images"];
				const imagesCount = typeof imagesRaw === "number" && Number.isInteger(imagesRaw) && imagesRaw > 0 ? imagesRaw : 0;
				const matcherImages =
					typeof imagesRaw === "number" && Number.isInteger(imagesRaw) && imagesRaw >= 0 ? imagesRaw : undefined;
				if (event["context_only"]) {
					journalUsers.push({
						text: normalizeUserSelectionText(rawText),
						imagesCount: 0,
						matcherImages: 0,
					});
					continue;
				}
				const queued = Boolean(event["queued"]);
				const consumed: string[] = [];
				if (!queued && imagesCount > 0) {
					for (let k = 0; k < imagesCount && storedCursor < stored.length; k += 1) {
						consumed.push(stored[storedCursor++]!);
					}
				}
				if (queued) {
					journalUsers.push({
						text: normalizeUserSelectionText(rawText),
						imagesCount,
						matcherImages,
					});
					continue;
				}
				sawJournalUser = true;
				const text = stripLeadingContext(rawText);
				const ts = typeof event["ts"] === "number" && Number.isFinite(event["ts"]) ? event["ts"] : null;
				userStartIndices.push(journalUsers.length);
				journalUsers.push({
					text: normalizeUserSelectionText(rawText),
					imagesCount,
					matcherImages,
				});
				rawAsked.push({ text, rawText, imagesCount, matcherImages, ts, sequentialPictures: consumed });
			} else if (kind === "rewind") {
				sawRewind = true;
				const usersRaw = event["users"];
				const users = typeof usersRaw === "number" && Number.isInteger(usersRaw) && usersRaw >= 0 ? usersRaw : 0;
				const cutJournal = users < userStartIndices.length ? userStartIndices[users]! : journalUsers.length;
				journalUsers.length = cutJournal;
				userStartIndices.length = Math.min(users, userStartIndices.length);
				rawAsked.length = Math.min(users, rawAsked.length);
			}
		}
	}

	if (!sawJournalUser && !sawRewind) {
		journalUsers.length = 0;
		userStartIndices.length = 0;
		for (const item of readTranscriptItems(sessionDir)) {
			if (item["role"] !== "user" || isHarnessNoteItem(item) || isToolResponseUserItem(item)) continue;
			const rawText = userItemText(item);
			const text = stripLeadingContext(rawText);
			const imagesCount = userItemImageCount(item);
			if (!text && imagesCount === 0) continue;
			userStartIndices.push(journalUsers.length);
			journalUsers.push({
				text: normalizeUserSelectionText(rawText),
				imagesCount,
				matcherImages: undefined,
			});
			rawAsked.push({ text, rawText, imagesCount, matcherImages: undefined, ts: null, sequentialPictures: [] });
		}
	}

	const records = readMessageRecords(sessionDir);
	const alignment = alignMessageRecords(
		rawAsked.map((entry) => ({
			text: entry.text,
			rawText: entry.rawText,
			ts: entry.ts,
			...(entry.matcherImages !== undefined ? { images: entry.matcherImages } : {}),
		})),
		records,
	);
	const claimedPictures = new Set<string>();
	let hasModernRecords = false;
	for (const rec of records) {
		if (rec.pictures !== undefined || rec.items !== undefined) hasModernRecords = true;
		for (const name of rec.pictures ?? []) claimedPictures.add(name);
	}

	const asked: ResolvedAskedMessage[] = rawAsked.map((entry, n) => {
		const aligned = alignment.users[n]!;
		const record = aligned.ambiguous ? null : aligned.record;
		let pictures: readonly string[];
		if (aligned.ambiguous) {
			pictures = [];
		} else if (record !== null && (record.pictures !== undefined || record.items !== undefined)) {
			pictures = (record.pictures ?? []).filter((name) => storedSet.has(name));
		} else if (record === null && hasModernRecords) {
			pictures = [];
		} else {
			pictures = entry.sequentialPictures.filter((name) => !claimedPictures.has(name));
		}
		return {
			message: {
				n,
				text: entry.text,
				imagesCount: entry.imagesCount,
				ts: entry.ts,
				pictures,
				record,
			},
			ambiguous: aligned.ambiguous,
		};
	});

	return { asked, records, alignment, journalUsers, askedToJournalIndex: userStartIndices };
}

export function askedMessages(sessionDir: string): AskedMessage[] {
	return resolveAskedMessages(sessionDir).asked.map((entry) => entry.message);
}

function validateSelection(
	shown: readonly AskedMessage[],
	n: number,
	outOfRangeMessage: string,
	options?: HistorySelectionOptions,
	currentTranscriptSha?: string,
): AskedMessage {
	if (!Number.isInteger(n) || n < 0 || n >= shown.length) {
		throw new HistoryActionError(outOfRangeMessage, "out_of_range");
	}
	if (options?.expectedCount !== undefined && options.expectedCount !== shown.length) {
		throw new HistoryActionError(
			"The conversation changed since this message was shown. Refresh and try again.",
			"stale_selection",
		);
	}
	const target = shown[n]!;
	if (
		options?.expectedText !== undefined &&
		normalizeUserSelectionText(options.expectedText) !== normalizeUserSelectionText(target.text)
	) {
		throw new HistoryActionError(
			"The conversation changed since this message was shown. Refresh and try again.",
			"stale_selection",
		);
	}
	if (
		options?.expectedTranscriptSha !== undefined &&
		currentTranscriptSha !== undefined &&
		options.expectedTranscriptSha !== currentTranscriptSha
	) {
		throw new HistoryActionError(
			"The conversation changed since this message was shown. Refresh and try again.",
			"stale_selection",
		);
	}
	return target;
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

function transcriptUserMatches(entry: MatchableUserTurn, item: TranscriptUserRecord): boolean {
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

function transcriptCutPoints(
	effectiveItems: readonly JsonObject[],
	resolved: ResolvedAskedSession,
): Array<number | null> {
	const allowHarness = resolved.journalUsers.some((entry) => entry.text.startsWith("[harness]"));
	const allowEmptyNoImage = resolved.journalUsers.some((entry) => entry.text.length === 0 && entry.imagesCount === 0);

	const transcriptUsers: TranscriptUserRecord[] = [];
	for (let i = 0; i < effectiveItems.length; i += 1) {
		const item = effectiveItems[i]!;
		if (item["role"] !== "user") continue;
		if (isToolResponseUserItem(item)) continue;
		if (!allowHarness && isHarnessNoteItem(item)) continue;
		const parsed = parseTranscriptUserItem(item);
		if (parsed.text.length === 0 && parsed.imagesCount === 0 && parsed.strippedImageBlocks === 0 && !allowEmptyNoImage) {
			continue;
		}
		transcriptUsers.push({ itemIndex: i, ...parsed });
	}

	const alignment = alignMessageRecords(
		resolved.journalUsers.map((entry) => ({
			text: entry.text,
			...(entry.matcherImages !== undefined ? { images: entry.matcherImages } : {}),
		})),
		transcriptUsers,
		{ matches: transcriptUserMatches },
	);
	return resolved.askedToJournalIndex.map((journalIndex, askedIndex) => {
		const aligned = alignment.users[journalIndex];
		if (!aligned || aligned.ambiguous || aligned.record === null) return null;

		const selected = aligned.record.itemIndex;
		const at = resolved.asked[askedIndex]?.message.record?.items;
		if (
			at !== undefined &&
			Number.isInteger(at) &&
			at >= 0 &&
			at < selected &&
			selected - at <= 2 &&
			effectiveItems.slice(at, selected).every(isHarnessNoteItem)
		) {
			return at;
		}
		return selected;
	});
}

export function formatFileListing(changes: ReadonlyArray<readonly [string, string]>): string {
	const head = changes.slice(0, 20).map(([, path]) => path).join(", ");
	const more = changes.length > 20 ? ` and ${changes.length - 20} more` : "";
	return `${head}${more}`;
}

function resolvePicturesForMessage(
	sessionDir: string,
	target: AskedMessage,
	items: readonly JsonObject[],
	cut: number | null,
	strict: boolean,
): StoredPicture[] {
	if (target.pictures.length > 0) {
		if (strict) return readStoredPictures(sessionDir, target.pictures);
		const found: StoredPicture[] = [];
		for (const name of target.pictures) {
			try {
				found.push(readStoredPicture(sessionDir, name));
			} catch {
				// Best-effort restore for manual rewind when a stored image was deleted externally.
			}
		}
		return found;
	}
	if (target.imagesCount > 0 && cut !== null) {
		const allowHarness = normalizeUserSelectionText(target.text).startsWith("[harness]");
		for (let i = cut; i <= Math.min(cut + 2, items.length - 1); i += 1) {
			const item = items[i]!;
			if (item["role"] !== "user" || isToolResponseUserItem(item)) continue;
			if (!allowHarness && isHarnessNoteItem(item)) continue;
			return extractInlineImagesFromUserItem(item);
		}
	}
	return [];
}

function readEffectiveTranscriptItems(sessionDir: string, agent: Agent): JsonObject[] {
	return readTranscriptItemsOrNull(sessionDir, { strict: true }) ?? [...agent.items];
}

export async function previewRewindSession(params: {
	readonly sessionDir: string;
	readonly agent: Agent;
	readonly snapshots: Snapshots;
	readonly n: number;
	readonly options?: HistorySelectionOptions;
}): Promise<RewindPreview> {
	const { sessionDir, agent, snapshots, n, options } = params;
	const resolved = resolveAskedMessages(sessionDir);
	const shown = resolved.asked.map((entry) => entry.message);
	const currentSha = readTranscriptSha(sessionDir);
	const target = validateSelection(shown, n, "There is no such message to go back to.", options, currentSha);
	const resolvedTarget = resolved.asked[n]!;
	const effectiveItems = readEffectiveTranscriptItems(sessionDir, agent);
	const cut = transcriptCutPoints(effectiveItems, resolved)[n] ?? null;
	const knownPrefix = keptRecordPrefixLength(resolved.alignment, n) !== null;
	const canRevertConversation = cut !== null && knownPrefix;

	if (resolvedTarget.ambiguous) {
		return {
			n,
			text: target.text,
			pictures: target.pictures,
			canRevertConversation,
			canRevertFiles: false,
			files: [],
			conflicts: [],
			previewToken: null,
			off: knownPrefix ? snapshots.disabledReason ?? AMBIGUOUS_CHECKPOINT_MESSAGE : UNCERTAIN_HISTORY_MESSAGE,
		};
	}

	const commit = target.record?.commit;
	if (snapshots.disabledReason || !commit) {
		return {
			n,
			text: target.text,
			pictures: target.pictures,
			canRevertConversation,
			canRevertFiles: false,
			files: [],
			conflicts: [],
			previewToken: null,
			off: snapshots.disabledReason ?? "No saved file checkpoint for this message.",
		};
	}

	try {
		const preview = await snapshots.previewRestoreTo(commit);
		return {
			n,
			text: target.text,
			pictures: target.pictures,
			canRevertConversation,
			canRevertFiles: preview.files.length > 0,
			files: preview.files,
			conflicts: preview.conflicts,
			previewToken: preview.token,
			off: null,
		};
	} catch (error) {
		if (error instanceof SnapshotError) {
			return {
				n,
				text: target.text,
				pictures: target.pictures,
				canRevertConversation,
				canRevertFiles: false,
				files: [],
				conflicts: [],
				previewToken: null,
				off: error.message,
			};
		}
		throw error;
	}
}

export async function executeRewindSession(params: {
	readonly sessionDir: string;
	readonly agent: Agent;
	readonly snapshots: Snapshots;
	readonly n: number;
	readonly what: RewindMode;
	readonly options?: RewindOptions;
	readonly verifyPicturesBeforeMutating?: boolean;
}): Promise<RewindResult> {
	const { sessionDir, agent, snapshots, n, what, options, verifyPicturesBeforeMutating } = params;
	if (!isRewindMode(what)) {
		throw new HistoryActionError("There is no such message to go back to.", "invalid_mode");
	}
	const effectiveItems = readEffectiveTranscriptItems(sessionDir, agent);
	const resolved = resolveAskedMessages(sessionDir);
	const shown = resolved.asked.map((entry) => entry.message);
	const currentSha = readTranscriptSha(sessionDir);
	const target = validateSelection(shown, n, "There is no such message to go back to.", options, currentSha);
	const resolvedTarget = resolved.asked[n]!;
	const cut = transcriptCutPoints(effectiveItems, resolved)[n] ?? null;

	const code = what === "code" || what === "both";
	const talk = what === "conversation" || what === "both";

	const keepRecords = talk ? keptRecordPrefixLength(resolved.alignment, n) : 0;
	if (keepRecords === null) throw new HistoryActionError(UNCERTAIN_HISTORY_MESSAGE, "snapshot_error");
	if (talk && cut === null) {
		throw new HistoryActionError(
			"A context edit took this message out of the transcript; only the files can go back.",
			"transcript_missing",
		);
	}

	const pictures = talk
		? resolvePicturesForMessage(sessionDir, target, effectiveItems, cut, Boolean(verifyPicturesBeforeMutating))
		: [];
	if (verifyPicturesBeforeMutating && talk && target.imagesCount > 0 && pictures.length === 0) {
		throw new HistoryActionError("An image of that message is no longer there.", "image_missing");
	}

	const commit = resolvedTarget.ambiguous ? null : (target.record?.commit ?? null);
	const requireEnd = options?.requireEnd ?? true;
	let changes: ReadonlyArray<readonly [string, string]> = [];
	let fileStats: readonly SnapshotRestoreFileStat[] = [];
	let overwritten: readonly string[] = [];

	if (code) {
		if (snapshots.disabledReason && !talk) {
			throw new HistoryActionError(snapshots.disabledReason, "snapshot_error");
		}
		if (resolvedTarget.ambiguous && !snapshots.disabledReason) {
			throw new HistoryActionError(AMBIGUOUS_CHECKPOINT_MESSAGE, "snapshot_error");
		}
		if (commit && !snapshots.disabledReason) {
			try {
				if (requireEnd) {
					const preview = await snapshots.previewRestoreTo(commit);
					if (options?.force && options.expectedPreviewToken && preview.token !== options.expectedPreviewToken) {
						throw new SnapshotStalePreviewError(
							preview.conflicts.length > 0 ? preview.conflicts : preview.files.map((f) => f.path),
						);
					}
					if (!talk && preview.files.length === 0) {
						throw new HistoryActionError("The files have not changed since this message.", "no_file_changes");
					}
					if (preview.files.length > 0) {
						changes = await snapshots.restoreTo(commit, {
							requireEnd: true,
							force: options?.force === true,
							...(options?.expectedPreviewToken ? { expectedPreviewToken: options.expectedPreviewToken } : {}),
						});
						overwritten = snapshots.overwritten ? [...snapshots.overwritten.paths] : [];
						const appliedSet = new Set(changes.map(([, path]) => path));
						fileStats = preview.files.filter((f) => appliedSet.has(f.path));
					}
				} else {
					changes = await snapshots.restoreTo(commit, {
						requireEnd: false,
						force: options?.force === true,
						...(options?.expectedPreviewToken ? { expectedPreviewToken: options.expectedPreviewToken } : {}),
					});
					if (!talk && changes.length === 0) {
						throw new HistoryActionError("The files have not changed since this message.", "no_file_changes");
					}
					overwritten = snapshots.overwritten ? [...snapshots.overwritten.paths] : [];
					fileStats = changes.map(([status, path]): SnapshotRestoreFileStat => ({
						path,
						status,
						binary: false,
						added: 0,
						deleted: 0,
						kept: false,
						conflict: overwritten.includes(path),
					}));
				}
			} catch (error) {
				if (error instanceof HistoryActionError) throw error;
				if (error instanceof SnapshotConflict) {
					throw new HistoryActionError(
						`The files could not be restored: ${error.message}`,
						"snapshot_conflict",
						error.paths,
					);
				}
				if (error instanceof SnapshotStalePreviewError) {
					throw new HistoryActionError(error.message, "stale_preview", error.paths);
				}
				if (error instanceof SnapshotError) {
					throw new HistoryActionError(`The files could not be restored: ${error.message}`, "snapshot_error");
				}
				throw error;
			}
		} else if (!talk) {
			throw new HistoryActionError(
				target.record === null
					? "No saved file checkpoint for this message."
					: "The files have not changed since this message.",
				"no_file_changes",
			);
		}
	} else if (commit && !snapshots.disabledReason) {
		// Read-only diff purely to decide whether the kept-files note applies.
		try {
			const diff = await snapshots.diff(commit, { maxChars: 0 });
			changes = diff.files.map((file) => [file.status, file.path] as const);
		} catch {
			changes = [];
		}
	}

	const listing = formatFileListing(changes);

	if (talk && cut !== null) {
		agent.items = effectiveItems.slice(0, cut);
		agent.editedPending = false;
		agent.contextEst = null;
		delete agent.meta.failed_request;
		agent.meta.status = "idle";
		agent.meta.finish_summary = null;
		// Clear context_sent when rewind removes the user item that carried the initial context block.
		const contextIndex = typeof agent.meta.context_item === "number" ? agent.meta.context_item : 0;
		if (cut <= contextIndex) {
			agent.meta.context_sent = false;
			agent.meta.context_item = null;
		}
		agent.saveTranscript(true);
		agent.journal("rewind", { users: n });
		agent.saveMeta();
		saveMessageRecords(sessionDir, resolved.records.slice(0, keepRecords));
		if (!code && changes.length > 0) {
			const note = `[harness] the user rewound the conversation to before one of their messages; the files kept the changes made after it: ${listing}.`;
			agent.notes.push(note);
			appendPendingHarnessNote(sessionDir, note);
		}
	} else if (code && changes.length > 0) {
		const note = `[harness] the user put the files back as they were before their message “${firstLine(target.text).slice(0, 80)}”: ${listing}.`;
		agent.notes.push(note);
		appendPendingHarnessNote(sessionDir, note);
	}

	return {
		n,
		what,
		conversation: talk,
		text: talk ? target.text : "",
		pictures,
		fileCount: code ? changes.length : 0,
		files: code ? fileStats : [],
		overwritten: code ? overwritten : [],
	};
}

export function executeBranchSession(params: {
	readonly sessionDir: string;
	readonly homeDir: string;
	readonly agent: Agent;
	readonly n: number;
	readonly options?: HistorySelectionOptions;
}): BranchResult {
	const { sessionDir, homeDir, agent, n, options } = params;
	const effectiveItems = readEffectiveTranscriptItems(sessionDir, agent);
	const resolved = resolveAskedMessages(sessionDir);
	const shown = resolved.asked.map((entry) => entry.message);
	const currentSha = readTranscriptSha(sessionDir);
	validateSelection(shown, n, "There is no such reply to branch from.", options, currentSha);

	const cuts = transcriptCutPoints(effectiveItems, resolved);
	if (cuts[n] == null) {
		throw new HistoryActionError(
			"Cannot locate the selected message in the transcript to branch from its reply.",
			"transcript_missing",
		);
	}
	let items = [...effectiveItems];
	const keepRecords = keptRecordPrefixLength(resolved.alignment, n + 1);
	if (keepRecords === null) throw new HistoryActionError(UNCERTAIN_HISTORY_MESSAGE, "snapshot_error");
	const keptRecords = resolved.records.slice(0, keepRecords);
	let rewindUsers: number | undefined;

	if (n + 1 < shown.length) {
		const nxt = n + 1;
		const cut = cuts[nxt] ?? null;
		if (cut === null) {
			throw new HistoryActionError(
				"A context edit took the next message out of the transcript, so the conversation cannot be cut after this reply.",
				"transcript_missing",
			);
		}
		items = items.slice(0, cut);
		rewindUsers = n + 1;
	}

	const childDir = forkSession(sessionDir, {
		items,
		messages: keptRecords.map(serializeMessageRecord),
		...(rewindUsers !== undefined ? { rewindUsers } : {}),
		homeDir,
	});
	return {
		sessionId: parseSessionId(basename(childDir)),
		sessionDir: childDir,
		sourceSessionId: basename(sessionDir),
		branchedAt: n,
		itemCount: items.length,
	};
}
