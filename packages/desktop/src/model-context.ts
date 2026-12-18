// Context summaries follow Microsoft FreeHand (control.py, item_summary).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	effectiveContextWindow,
	formatModelJson,
	IMAGE_SNAPSHOT_PREFIX,
	isJsonObject,
	parseAgentConfig,
	type JsonObject,
	type JsonValue,
	type ProviderName,
	type SessionId,
} from "@freehandts/core";
import { readSessionConfig } from "@freehandts/host";
import { MAX_FILE_ATTACHMENTS, TEXT_FILE_MAX_BYTES } from "./composer-files-format.js";
import { maxImageInputBytes, maxImages } from "./composer-types.js";
import type { ModelContextItem, ModelContextKind, ModelContextSnapshot } from "./protocol.js";

const DEFAULT_STREAM_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MAX_COMPOSER_TEXT_CHARS = 1_000_000;
const MAX_COMPOSER_COMMENTS = 64;
const MAX_COMPOSER_COMMENT_CHARS = 32_000;
const MAX_JSON_ESCAPE_EXPANSION = 6;
const ITEM_FRAMING_OVERHEAD_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_IMAGES_BYTES = maxImages * Math.ceil(maxImageInputBytes / 3) * 4;
const MAX_COMPOSER_ENCODED_TEXT_BYTES =
	(MAX_COMPOSER_TEXT_CHARS + MAX_FILE_ATTACHMENTS * TEXT_FILE_MAX_BYTES + MAX_COMPOSER_COMMENTS * MAX_COMPOSER_COMMENT_CHARS) *
	MAX_JSON_ESCAPE_EXPANSION;

/**
 * Single-item display bound derived from desktop composer limits (worst-case 8 max-size base64
 * images + max prompt text + 32 max-size text attachments + 64 max-size review comments with
 * JSON escaping + framing overhead), while bounding peak memory to a single item.
 */
export const MAX_SINGLE_ITEM_BYTES = Math.max(
	128 * 1024 * 1024,
	MAX_BASE64_IMAGES_BYTES + MAX_COMPOSER_ENCODED_TEXT_BYTES + ITEM_FRAMING_OVERHEAD_BYTES,
);
const MAX_META_BYTES = 2 * 1024 * 1024;
const OFFICIAL_IMAGE_SCAN_LIMIT = 5_000_000;
const PREVIEW_MAX_CODEPOINTS = 160;
const ROLE_MAX_CHARS = 64;
const READ_CHUNK_BYTES = 64 * 1024;
const INVALID_JSON = "The transcript file contains invalid JSON and could not be parsed.";
const INVALID_SHAPE = 'The transcript file does not contain a valid native items list (expected {"items": [...]}).';

type StreamOutcome =
	| { readonly kind: "ok"; readonly rows: readonly RawContextSummary[] }
	| { readonly kind: "missing" }
	| { readonly kind: "invalid" | "unreadable"; readonly reason: string };

interface RawContextSummary {
	readonly index: number;
	readonly kind: ModelContextKind;
	readonly role: string;
	readonly chars: number;
	readonly preview: string;
	readonly images: number;
}

export interface LiveContextSource {
	readonly sessionId: SessionId;
	readonly directory: string;
	readonly provider: ProviderName;
	readonly window: number | null;
	readonly lastContextTokens: number;
	readonly transcriptEdits: number;
	readonly items: readonly JsonObject[];
}

export interface ReadModelContextOptions {
	readonly sessionId: SessionId;
	readonly directory: string;
	readonly streamThresholdBytes?: number;
	readonly maxSingleItemBytes?: number;
}

export async function readModelContext(options: ReadModelContextOptions): Promise<ModelContextSnapshot> {
	const { sessionId, directory } = options;
	const streamThreshold = options.streamThresholdBytes ?? DEFAULT_STREAM_THRESHOLD_BYTES;
	const maxSingleItemBytes = options.maxSingleItemBytes ?? MAX_SINGLE_ITEM_BYTES;
	const config = parseAgentConfig(readSessionConfig(directory));
	const meta = await readMetaSummary(join(directory, ".state", "meta.json"));
	const transcriptPath = join(directory, "transcript.json");
	const base = {
		sessionId,
		path: transcriptPath,
		tokens: meta.lastContextTokens,
		estimatedTokens: 0,
		window: normalizeWindow(effectiveContextWindow(config, meta.raw)),
		provider: config.provider,
		transcriptEdits: meta.transcriptEdits,
	};

	const result = await readTranscriptSummaries(transcriptPath, config.provider, streamThreshold, maxSingleItemBytes);
	if (result.kind === "missing") {
		return {
			...base,
			state: "empty",
			items: [],
			message: "No transcript items yet. Send a message to start building the model's context.",
		};
	}
	if (result.kind !== "ok") {
		return { ...base, state: result.kind, items: [], message: result.reason };
	}
	return finalizeSnapshot({ ...base, rows: result.rows });
}

export function buildContextSnapshot(source: LiveContextSource): ModelContextSnapshot {
	const rows = source.items.map((item, index) => summarizeItemForProvider(item, index, source.provider));
	return finalizeSnapshot({
		sessionId: source.sessionId,
		path: join(source.directory, "transcript.json"),
		provider: source.provider,
		window: normalizeWindow(source.window),
		tokens: nonNegativeInt(source.lastContextTokens),
		transcriptEdits: nonNegativeInt(source.transcriptEdits),
		rows,
	});
}

export function summarizeContextItems(
	items: readonly JsonObject[],
	lastContextTokens: number,
	provider: ProviderName = "openai-responses",
): ModelContextItem[] {
	return apportionTokens(
		items.map((item, index) => summarizeItemForProvider(item, index, provider)),
		lastContextTokens,
	);
}

/** Python 3 round() semantics (round half to even) on IEEE-754 float64. */
export function pythonRound(value: number): number {
	if (!Number.isFinite(value) || value === 0) return 0;
	const sign = value < 0 ? -1 : 1;
	const abs = Math.abs(value);
	const floor = Math.floor(abs);
	const frac = abs - floor;
	if (frac < 0.5) return sign * floor;
	if (frac > 0.5) return sign * (floor + 1);
	return sign * (floor % 2 === 0 ? floor : floor + 1);
}

function finalizeSnapshot(options: {
	readonly sessionId: SessionId;
	readonly path: string;
	readonly provider: ProviderName;
	readonly window: number | null;
	readonly tokens: number;
	readonly transcriptEdits: number;
	readonly rows: readonly RawContextSummary[];
}): ModelContextSnapshot {
	if (options.rows.length === 0) {
		return {
			sessionId: options.sessionId,
			path: options.path,
			tokens: options.tokens,
			estimatedTokens: 0,
			window: options.window,
			provider: options.provider,
			transcriptEdits: options.transcriptEdits,
			state: "empty",
			items: [],
			message: "The model's context is currently empty (0 items).",
		};
	}
	const items = apportionTokens(options.rows, options.tokens);
	return {
		sessionId: options.sessionId,
		path: options.path,
		tokens: options.tokens,
		estimatedTokens: items.reduce((sum, item) => sum + item.tokens, 0),
		window: options.window,
		provider: options.provider,
		transcriptEdits: options.transcriptEdits,
		state: "ready",
		items,
	};
}

function apportionTokens(rows: readonly RawContextSummary[], lastContextTokens: number): ModelContextItem[] {
	const totalChars = rows.reduce((sum, row) => sum + row.chars, 0) || 1;
	const tokens = nonNegativeInt(lastContextTokens);
	return rows.map((row) => ({
		index: row.index,
		kind: row.kind,
		role: row.role,
		chars: row.chars,
		tokens: tokens > 0 ? pythonRound((tokens * row.chars) / totalChars) : pythonRound(row.chars / 4),
		preview: row.preview,
		images: row.images,
	}));
}

function summarizeItemForProvider(item: JsonObject, index: number, provider: ProviderName): RawContextSummary {
	return provider === "gemini"
		? summarizeGeminiExtensionItem(item, index)
		: summarizeOfficialContextItem(item, index);
}

/** Exact port of official FreeHand bbf24ccf control.py `item_summary` for the three official protocols. */
function summarizeOfficialContextItem(item: JsonObject, index: number): RawContextSummary {
	const chars = officialJsonCodePointLength(item);
	const rawRole = stringField(item["role"]);
	const rawType = stringField(item["type"]);
	const content = item["content"];
	const blocks = Array.isArray(content) ? content.filter(isJsonObject) : [];
	const types = new Set(blocks.map((b) => stringField(b["type"])).filter(Boolean));

	let kind: ModelContextKind = "note";
	if (rawType === "reasoning" || ((types.has("thinking") || types.has("redacted_thinking")) && !types.has("text") && !types.has("tool_use"))) {
		kind = "reasoning";
	} else if (rawType === "function_call" || (rawRole === "assistant" && ((Array.isArray(item["tool_calls"]) && item["tool_calls"].length > 0) || types.has("tool_use")))) {
		kind = "call";
	} else if (rawType === "function_call_output" || rawRole === "tool" || types.has("tool_result")) {
		kind = "result";
	} else if (rawRole === "user") {
		kind = "user";
	} else if (rawRole === "assistant") {
		kind = "assistant";
	}

	const texts: string[] = [];
	if (typeof content === "string") texts.push(content);
	for (const block of blocks) {
		const text = stringField(block["text"])
			|| stringField(block["content"])
			|| (Array.isArray(block["content"])
				? block["content"].flatMap((n) => (isJsonObject(n) ? [stringField(n["text"])] : [])).filter(Boolean).join(" ")
				: "")
			|| (isJsonObject(block["input"]) ? stringField(block["input"]["command"]) : "");
		if (text) texts.push(text);
	}
	if (stringField(item["output"])) texts.push(stringField(item["output"]));
	if (Array.isArray(item["summary"])) {
		for (const part of item["summary"]) {
			if (isJsonObject(part) && stringField(part["text"])) texts.push(stringField(part["text"]));
		}
	}
	if (rawType === "function_call" && item["arguments"] !== undefined && item["arguments"] !== null) {
		const rawArgs = typeof item["arguments"] === "string" ? item["arguments"] : String(item["arguments"]);
		texts.push(extractResponsesCommand(rawArgs));
	}
	if (Array.isArray(item["tool_calls"])) {
		for (const call of item["tool_calls"]) {
			if (isJsonObject(call) && isJsonObject(call["function"]) && stringField(call["function"]["arguments"])) {
				texts.push(stringField(call["function"]["arguments"]));
			}
		}
	}

	let images = 0;
	if (chars < OFFICIAL_IMAGE_SCAN_LIMIT) {
		const serialized = formatModelJson(item, { ensureAscii: false });
		images = countSubstring(serialized, '"input_image"') + countSubstring(serialized, '"image"');
	}
	const preview = formatPreview(texts);
	if (kind === "user" && preview.startsWith("[harness]")) kind = "note";

	const role = (rawType === "function_call" || rawType === "function_call_output" || rawType === "reasoning") ? rawType
		: (rawRole === "user" && types.has("tool_result")) ? "tool_result"
		: (rawRole === "assistant" && types.has("tool_use")) ? "tool_use"
		: rawRole || rawType || "item";

	return { index, kind, role: role.slice(0, ROLE_MAX_CHARS), chars, preview, images };
}

/** FreeHandTS extension for Google Gemini native `contents` items (kept separate from official protocols). */
function summarizeGeminiExtensionItem(item: JsonObject, index: number): RawContextSummary {
	const chars = officialJsonCodePointLength(item);
	const rawRole = stringField(item["role"]);
	const parts = Array.isArray(item["parts"]) ? item["parts"].filter(isJsonObject) : [];
	const hasCall = parts.some((p) => isJsonObject(p["functionCall"]));
	const hasResult = parts.some((p) => isJsonObject(p["functionResponse"]));
	const thoughtOnly = rawRole === "model" && parts.some((p) => p["thought"] === true)
		&& !parts.some((p) => p["thought"] !== true && (typeof p["text"] === "string" || isJsonObject(p["functionCall"])));

	let kind: ModelContextKind = thoughtOnly ? "reasoning"
		: (rawRole === "model" && hasCall) ? "call"
		: (rawRole === "user" && hasResult) ? "result"
		: rawRole === "user" ? "user"
		: rawRole === "model" ? "assistant"
		: "note";

	const texts: string[] = [];
	let images = 0;
	for (const part of parts) {
		if (
			isJsonObject(part["inlineData"]) ||
			(isJsonObject(part["fileData"]) && stringField(part["fileData"]["fileUri"]).startsWith(IMAGE_SNAPSHOT_PREFIX))
		) {
			images += 1;
			continue;
		}
		if (part["thought"] === true) continue;
		if (stringField(part["text"])) texts.push(stringField(part["text"]));
		if (isJsonObject(part["functionCall"])) {
			const args = part["functionCall"]["args"];
			texts.push(isJsonObject(args) && stringField(args["command"]) ? stringField(args["command"]) : args !== undefined ? JSON.stringify(args) : "");
		}
		if (isJsonObject(part["functionResponse"]) && isJsonObject(part["functionResponse"]["response"])) {
			texts.push(stringField(part["functionResponse"]["response"]["output"]));
		}
	}

	const preview = formatPreview(texts);
	if (kind === "user" && preview.startsWith("[harness]")) kind = "note";
	const role = (rawRole === "user" && hasResult) ? "functionResponse"
		: (rawRole === "model" && hasCall) ? "functionCall"
		: rawRole || "item";
	return { index, kind, role: role.slice(0, ROLE_MAX_CHARS), chars, preview, images };
}

function stringField(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function extractResponsesCommand(rawArguments: string): string {
	try {
		const parsed: unknown = JSON.parse(rawArguments || "{}");
		if (isJsonObject(parsed) && stringField(parsed["command"])) return stringField(parsed["command"]);
	} catch { /* fall back to raw arguments */ }
	return rawArguments;
}

function formatPreview(texts: readonly string[]): string {
	const collapsed = texts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
	let count = 0;
	let i = 0;
	while (i < collapsed.length && count < PREVIEW_MAX_CODEPOINTS) {
		const c = collapsed.charCodeAt(i);
		i += (c >= 0xd800 && c <= 0xdbff && i + 1 < collapsed.length && collapsed.charCodeAt(i + 1) >= 0xdc00 && collapsed.charCodeAt(i + 1) <= 0xdfff) ? 2 : 1;
		count += 1;
	}
	return collapsed.slice(0, i);
}

function officialJsonCodePointLength(value: JsonValue): number {
	if (Array.isArray(value)) {
		let total = 2;
		for (let i = 0; i < value.length; i++) {
			if (i > 0) total += 2;
			const entry = value[i];
			total += officialJsonCodePointLength(entry === undefined ? null : entry);
		}
		return total;
	}
	if (isJsonObject(value)) {
		let total = 2;
		let count = 0;
		for (const [key, child] of Object.entries(value)) {
			if (child === undefined) continue;
			if (count > 0) total += 2;
			total += codePointLength(JSON.stringify(key)) + 2 + officialJsonCodePointLength(child);
			count += 1;
		}
		return total;
	}
	return codePointLength(JSON.stringify(value));
}

function codePointLength(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) i++;
		count++;
	}
	return count;
}

function countSubstring(haystack: string, needle: string): number {
	let count = 0;
	for (let pos = 0; (pos = haystack.indexOf(needle, pos)) !== -1; pos += needle.length) count++;
	return count;
}

function normalizeWindow(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function nonNegativeInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function mapFsError(error: unknown): StreamOutcome {
	const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
	if (code === "ENOENT") return { kind: "missing" };
	if (code === "EACCES" || code === "EPERM") return { kind: "unreadable", reason: "The transcript file could not be read (permission denied)." };
	if (code === "ELOOP" || code === "EISDIR") return { kind: "unreadable", reason: "The transcript path is unsafe or not a regular file." };
	return { kind: "unreadable", reason: "The transcript file could not be read." };
}

async function readSmallFile(handle: FileHandle, limit: number): Promise<string | null> {
	const chunks: Buffer[] = [];
	const buf = Buffer.allocUnsafe(Math.min(limit, READ_CHUNK_BYTES));
	let total = 0;
	for (;;) {
		const { bytesRead } = await handle.read(buf, 0, buf.length, total);
		if (bytesRead === 0) return Buffer.concat(chunks, total).toString("utf8");
		total += bytesRead;
		if (total > limit) return null;
		chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
	}
}

async function readMetaSummary(path: string): Promise<{
	readonly lastContextTokens: number;
	readonly transcriptEdits: number;
	readonly raw: JsonObject | null;
}> {
	let handle: FileHandle | null = null;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_META_BYTES) return { lastContextTokens: 0, transcriptEdits: 0, raw: null };
		const text = await readSmallFile(handle, MAX_META_BYTES);
		if (text === null) return { lastContextTokens: 0, transcriptEdits: 0, raw: null };
		const parsed: unknown = JSON.parse(text);
		if (!isJsonObject(parsed)) return { lastContextTokens: 0, transcriptEdits: 0, raw: null };
		return {
			lastContextTokens: nonNegativeInt(parsed["last_context_tokens"]),
			transcriptEdits: nonNegativeInt(parsed["transcript_edits"]),
			raw: parsed,
		};
	} catch {
		return { lastContextTokens: 0, transcriptEdits: 0, raw: null };
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

async function readTranscriptSummaries(
	path: string,
	provider: ProviderName,
	streamThreshold: number,
	maxSingleItemBytes: number,
): Promise<StreamOutcome> {
	let handle: FileHandle | null = null;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = await handle.stat();
		if (!stat.isFile()) return { kind: "unreadable", reason: "The transcript path is not a regular file." };
		if (stat.size <= streamThreshold) {
			const text = await readSmallFile(handle, streamThreshold);
			if (text !== null) {
				let parsed: unknown;
				try { parsed = JSON.parse(text); } catch { return { kind: "invalid", reason: INVALID_JSON }; }
				const candidate = isJsonObject(parsed) ? parsed["items"] : parsed;
				if (!Array.isArray(candidate) || !candidate.every(isJsonObject)) return { kind: "invalid", reason: INVALID_SHAPE };
				return { kind: "ok", rows: candidate.map((item, idx) => summarizeItemForProvider(item, idx, provider)) };
			}
		}
		return await streamTranscriptFromHandle(handle, provider, maxSingleItemBytes);
	} catch (error) {
		return mapFsError(error);
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

/** Bounded streaming reader for large multi-image histories: summarizes one top-level item at a time. */
async function streamTranscriptFromHandle(
	handle: FileHandle,
	provider: ProviderName,
	maxSingleItemBytes: number,
): Promise<StreamOutcome> {
	const reader = new ChunkCharReader(handle);
	const first = await reader.nextNonWs();
	if (first === null) return { kind: "invalid", reason: INVALID_JSON };

	let rows: readonly RawContextSummary[] | null = null;
	if (first === "[") {
		const parsed = await parseItemsArray(reader, provider, maxSingleItemBytes);
		if (parsed.kind !== "ok") return parsed;
		rows = parsed.rows;
	} else if (first === "{") {
		if ((await reader.peekNonWs()) === "}") {
			await reader.nextChar();
			return { kind: "invalid", reason: INVALID_SHAPE };
		}
		for (;;) {
			if ((await reader.nextNonWs()) !== '"') return { kind: "invalid", reason: INVALID_JSON };
			const keyRaw = await reader.readString(MAX_META_BYTES);
			if (keyRaw === "too-large") return { kind: "unreadable", reason: "A transcript key exceeds the display size limit." };
			if (keyRaw === null) return { kind: "invalid", reason: INVALID_JSON };
			let key: unknown;
			try { key = JSON.parse(keyRaw); } catch { return { kind: "invalid", reason: INVALID_JSON }; }
			if (typeof key !== "string" || (await reader.nextNonWs()) !== ":") return { kind: "invalid", reason: INVALID_JSON };
			if (key === "items") {
				const arrStart = await reader.nextNonWs();
				if (arrStart === null) return { kind: "invalid", reason: INVALID_JSON };
				if (arrStart !== "[") return { kind: "invalid", reason: INVALID_SHAPE };
				const parsed = await parseItemsArray(reader, provider, maxSingleItemBytes);
				if (parsed.kind !== "ok") return parsed;
				rows = parsed.rows;
			} else if (!await skipJsonValue(reader)) {
				return { kind: "invalid", reason: INVALID_JSON };
			}
			const sep = await reader.nextNonWs();
			if (sep === ",") continue;
			if (sep === "}") break;
			return { kind: "invalid", reason: INVALID_JSON };
		}
	} else {
		return { kind: "invalid", reason: INVALID_SHAPE };
	}

	if ((await reader.nextNonWs()) !== null) return { kind: "invalid", reason: INVALID_JSON };
	return rows === null ? { kind: "invalid", reason: INVALID_SHAPE } : { kind: "ok", rows };
}

async function parseItemsArray(
	reader: ChunkCharReader,
	provider: ProviderName,
	maxSingleItemBytes: number,
): Promise<StreamOutcome> {
	const rows: RawContextSummary[] = [];
	const peek = await reader.peekNonWs();
	if (peek === null) return { kind: "invalid", reason: INVALID_JSON };
	if (peek === "]") { await reader.nextChar(); return { kind: "ok", rows }; }

	for (let index = 0; ; index++) {
		const start = await reader.nextNonWs();
		if (start === null) return { kind: "invalid", reason: INVALID_JSON };
		if (start !== "{") return { kind: "invalid", reason: INVALID_SHAPE };
		const obj = await reader.readObject(maxSingleItemBytes);
		if (obj === "too-large") {
			const mb = Math.round(maxSingleItemBytes / (1024 * 1024));
			return { kind: "unreadable", reason: `A transcript item exceeds the ${mb} MiB single-item display limit.` };
		}
		if (obj === null) return { kind: "invalid", reason: INVALID_JSON };
		let parsed: unknown;
		try { parsed = JSON.parse(obj); } catch { return { kind: "invalid", reason: INVALID_JSON }; }
		if (!isJsonObject(parsed)) return { kind: "invalid", reason: INVALID_SHAPE };
		rows.push(summarizeItemForProvider(parsed, index, provider));
		const sep = await reader.nextNonWs();
		if (sep === ",") continue;
		if (sep === "]") return { kind: "ok", rows };
		return { kind: "invalid", reason: INVALID_JSON };
	}
}

class ChunkCharReader {
	private readonly decoder = new StringDecoder("utf8");
	private readonly raw = Buffer.allocUnsafe(READ_CHUNK_BYTES);
	private position = 0;
	private chunk = "";
	private offset = 0;
	private eof = false;

	public constructor(private readonly handle: FileHandle) {}

	public async nextChar(): Promise<string | null> {
		if (this.offset >= this.chunk.length && !await this.refill()) return null;
		return this.chunk[this.offset++] ?? null;
	}

	public async peekChar(): Promise<string | null> {
		if (this.offset >= this.chunk.length && !await this.refill()) return null;
		return this.chunk[this.offset] ?? null;
	}

	public async nextNonWs(): Promise<string | null> {
		for (;;) {
			const ch = await this.nextChar();
			if (ch === null || !isWs(ch)) return ch;
		}
	}

	public async peekNonWs(): Promise<string | null> {
		for (;;) {
			const ch = await this.peekChar();
			if (ch === null || !isWs(ch)) return ch;
			this.offset++;
		}
	}

	/** Strict RFC 8259 JSON string reader: rejects unescaped control chars (< 0x20) and invalid escapes. */
	public async readString(maxChars: number): Promise<string | "too-large" | null> {
		const parts: string[] = ['"'];
		let length = 1;
		let escape = false;
		let unicodeHexRemaining = 0;
		for (;;) {
			if (this.offset >= this.chunk.length && !await this.refill()) return null;
			const start = this.offset;
			let i = start;
			while (i < this.chunk.length) {
				const ch = this.chunk.charCodeAt(i++);
				if (unicodeHexRemaining > 0) {
					if (!isHexCode(ch)) return null;
					unicodeHexRemaining -= 1;
					continue;
				}
				if (escape) {
					escape = false;
					if (ch === 117 /* u */) {
						unicodeHexRemaining = 4;
					} else if (!isValidSimpleEscape(ch)) {
						return null;
					}
					continue;
				}
				if (ch < 32) return null;
				if (ch === 92 /* \\ */) {
					escape = true;
				} else if (ch === 34 /* " */) {
					const slice = this.chunk.slice(start, i);
					this.offset = i;
					if (length + slice.length > maxChars) return "too-large";
					parts.push(slice);
					return parts.join("");
				}
			}
			const slice = this.chunk.slice(start);
			this.offset = this.chunk.length;
			length += slice.length;
			if (length > maxChars) return "too-large";
			parts.push(slice);
		}
	}

	/** Strict RFC 8259 JSON string skipper in O(1) memory: validates all escapes and rejects raw control chars. */
	public async skipString(): Promise<boolean> {
		let escape = false;
		let unicodeHexRemaining = 0;
		for (;;) {
			if (this.offset >= this.chunk.length && !await this.refill()) return false;
			let i = this.offset;
			const src = this.chunk;
			const end = src.length;
			while (i < end) {
				const ch = src.charCodeAt(i++);
				if (unicodeHexRemaining > 0) {
					if (!isHexCode(ch)) return false;
					unicodeHexRemaining -= 1;
					continue;
				}
				if (escape) {
					escape = false;
					if (ch === 117 /* u */) {
						unicodeHexRemaining = 4;
					} else if (!isValidSimpleEscape(ch)) {
						return false;
					}
					continue;
				}
				if (ch < 32) return false;
				if (ch === 92 /* \\ */) escape = true;
				else if (ch === 34 /* " */) {
					this.offset = i;
					return true;
				}
			}
			this.offset = end;
		}
	}

	public async readObject(maxChars: number): Promise<string | "too-large" | null> {
		const parts: string[] = ["{"];
		let length = 1;
		let depth = 1;
		let inString = false;
		let escape = false;
		for (;;) {
			if (this.offset >= this.chunk.length && !await this.refill()) return null;
			const start = this.offset;
			let i = start;
			while (i < this.chunk.length) {
				const ch = this.chunk.charCodeAt(i++);
				if (inString) {
					if (escape) escape = false;
					else if (ch === 92) escape = true;
					else if (ch === 34) inString = false;
				} else if (ch === 34) {
					inString = true;
				} else if (ch === 123) {
					depth += 1;
				} else if (ch === 125 && --depth === 0) {
					const slice = this.chunk.slice(start, i);
					this.offset = i;
					if (length + slice.length > maxChars) return "too-large";
					parts.push(slice);
					return parts.join("");
				}
			}
			const slice = this.chunk.slice(start);
			this.offset = this.chunk.length;
			length += slice.length;
			if (length > maxChars) return "too-large";
			parts.push(slice);
		}
	}

	private async refill(): Promise<boolean> {
		if (this.eof) return false;
		for (;;) {
			const { bytesRead } = await this.handle.read(this.raw, 0, this.raw.length, this.position);
			if (bytesRead === 0) {
				this.eof = true;
				const tail = this.decoder.end();
				if (tail) { this.chunk = tail; this.offset = 0; return true; }
				return false;
			}
			this.position += bytesRead;
			const decoded = this.decoder.write(this.raw.subarray(0, bytesRead));
			if (decoded) { this.chunk = decoded; this.offset = 0; return true; }
		}
	}
}

function isWs(ch: string): boolean {
	return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isDigitChar(ch: string | null): boolean {
	return ch !== null && ch >= "0" && ch <= "9";
}

function isHexCode(code: number): boolean {
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isValidSimpleEscape(code: number): boolean {
	return code === 34 /* " */
		|| code === 92 /* \\ */
		|| code === 47 /* / */
		|| code === 98 /* b */
		|| code === 102 /* f */
		|| code === 110 /* n */
		|| code === 114 /* r */
		|| code === 116 /* t */;
}

async function skipJsonNumber(reader: ChunkCharReader, first: string): Promise<boolean> {
	let ch: string | null = first;
	if (ch === "-") {
		ch = await reader.nextChar();
		if (!isDigitChar(ch)) return false;
	}
	if (ch === "0") {
		if (isDigitChar(await reader.peekChar())) return false;
	} else if (ch !== null && ch >= "1" && ch <= "9") {
		while (isDigitChar(await reader.peekChar())) await reader.nextChar();
	} else {
		return false;
	}
	if ((await reader.peekChar()) === ".") {
		await reader.nextChar();
		if (!isDigitChar(await reader.nextChar())) return false;
		while (isDigitChar(await reader.peekChar())) await reader.nextChar();
	}
	const exp = await reader.peekChar();
	if (exp === "e" || exp === "E") {
		await reader.nextChar();
		const sign = await reader.peekChar();
		if (sign === "+" || sign === "-") await reader.nextChar();
		if (!isDigitChar(await reader.nextChar())) return false;
		while (isDigitChar(await reader.peekChar())) await reader.nextChar();
	}
	const next = await reader.peekChar();
	return next === null || isWs(next) || next === "," || next === "]" || next === "}";
}

async function skipJsonValue(reader: ChunkCharReader, depth = 0): Promise<boolean> {
	if (depth > 128) return false;
	const ch = await reader.nextNonWs();
	if (ch === null) return false;
	if (ch === '"') return await reader.skipString();
	if (ch === "{") {
		if ((await reader.peekNonWs()) === "}") { await reader.nextChar(); return true; }
		for (;;) {
			if ((await reader.nextNonWs()) !== '"') return false;
			if (!await reader.skipString()) return false;
			if ((await reader.nextNonWs()) !== ":" || !await skipJsonValue(reader, depth + 1)) return false;
			const sep = await reader.nextNonWs();
			if (sep === ",") continue;
			return sep === "}";
		}
	}
	if (ch === "[") {
		if ((await reader.peekNonWs()) === "]") { await reader.nextChar(); return true; }
		for (;;) {
			if (!await skipJsonValue(reader, depth + 1)) return false;
			const sep = await reader.nextNonWs();
			if (sep === ",") continue;
			return sep === "]";
		}
	}
	if (ch === "t" || ch === "f" || ch === "n") {
		for (const want of ch === "t" ? "rue" : ch === "f" ? "alse" : "ull") {
			if ((await reader.nextChar()) !== want) return false;
		}
		return true;
	}
	if (ch === "-" || (ch >= "0" && ch <= "9")) {
		return await skipJsonNumber(reader, ch);
	}
	return false;
}
