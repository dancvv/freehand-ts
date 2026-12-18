import { constants as bufferConstants } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import type { DigestResult } from "./providers/base.js";
import {
	isJsonObject,
	isProviderName,
	type AgentMeta,
	type JsonObject,
	type JsonValue,
	type ProviderName,
} from "./types.js";

export const BATCH_CHECKPOINT_FILENAME = "batch-checkpoint.jsonl";
export const BATCH_CHECKPOINT_READ_CHUNK_BYTES = 64 * 1024;
export const MAX_BATCH_CHECKPOINT_LINE_BYTES = Math.min(256 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);

export interface BatchCheckpointWriteOptions {
	readonly maxLineBytes?: number;
}

export interface BatchCheckpointReadOptions {
	readonly chunkBytes?: number;
	readonly maxLineBytes?: number;
}

export class BatchCheckpointRecoveryError extends Error {
	public readonly filePath: string;
	public readonly reason: string;
	public readonly lineNumber: number;

	public constructor(filePath: string, reason: string, lineNumber: number) {
		super(
			`Cannot safely recover interrupted tool batch from ${filePath} (${reason}); checkpoint file was preserved so completed tool results are not lost or mislabeled.`,
		);
		this.name = "BatchCheckpointRecoveryError";
		this.filePath = filePath;
		this.reason = reason;
		this.lineNumber = lineNumber;
	}
}

export interface BatchCheckpointMeta {
	readonly turn: number;
	readonly model_calls: number;
	readonly input_tokens: number;
	readonly cached_tokens: number;
	readonly cache_write_tokens: number;
	readonly output_tokens: number;
	readonly reasoning_tokens: number;
	readonly cost_usd: number;
	readonly cost_known: boolean;
	readonly last_context_tokens: number;
	readonly model_latency_s: number;
	readonly tool_calls: number;
	readonly bash_calls: number;
	readonly cache_keepalives?: number;
	readonly cache_keepalive_cost_usd?: number;
	readonly journal_offset?: number;
}

export interface BatchCheckpointStart {
	readonly v: 1;
	readonly kind: "batch_start";
	readonly batch_id: string;
	readonly provider: ProviderName;
	readonly base_transcript_sha: string;
	readonly prefix_items: readonly JsonObject[];
	readonly digest_items: readonly JsonObject[];
	readonly call_ids: readonly string[];
	readonly notes: readonly string[];
	readonly meta: BatchCheckpointMeta;
}

export interface BatchCheckpointResult {
	readonly v: 1;
	readonly kind: "tool_result";
	readonly batch_id: string;
	readonly call_id: string;
	readonly item: JsonObject;
	readonly tool_calls: number;
	readonly bash_calls: number;
	readonly cache_keepalives?: number;
	readonly cache_keepalive_cost_usd?: number;
	readonly journal_offset?: number;
}

export interface LoadedBatchCheckpoint {
	readonly start: BatchCheckpointStart;
	readonly results: readonly BatchCheckpointResult[];
}

export type BatchCheckpointLoadResult =
	| { readonly status: "absent" }
	| {
			readonly status: "ok";
			readonly checkpoint: LoadedBatchCheckpoint;
			readonly truncatedTail: boolean;
	  }
	| {
			readonly status: "unrecoverable";
			readonly reason: string;
			readonly lineNumber: number;
			readonly start?: BatchCheckpointStart;
	  };

export function readFailedRequest(meta: unknown): AgentMeta["failed_request"] {
	if (!isJsonObject(meta) || meta["status"] !== "error") return undefined;
	const entry = meta["failed_request"];
	if (!isJsonObject(entry)) return undefined;
	const { id, turn, transcript_sha, request } = entry;
	if (typeof id !== "string" || typeof turn !== "number" || turn !== meta["turn"] ||
		typeof transcript_sha !== "string" || transcript_sha !== meta["transcript_sha"] || typeof request !== "string") {
		return undefined;
	}
	return {
		id,
		turn,
		transcript_sha,
		request,
		...(entry["prompt_path_env"] === true ? { prompt_path_env: true } : {}),
	};
}

export function recordedCallIds(provider: ProviderName, items: readonly JsonObject[]): Set<string> {
	const ids = new Set<string>();
	for (const item of items) {
		const parts = toolParts(provider, item);
		for (const part of parts?.items ?? [item]) {
			const id = toolCallId(provider, part);
			if (id) ids.add(id);
		}
	}
	return ids;
}

export function retainNewCalls(provider: ProviderName, digest: DigestResult, known: Set<string>): DigestResult | null {
	const newIds = new Set<string>();
	const replayed = new Set<string>();
	for (const { call_id: id } of digest.calls) {
		if (known.has(id)) replayed.add(id);
		else if (newIds.has(id)) return null;
		else newIds.add(id);
	}
	if (replayed.size && !newIds.size && !digest.reply.trim()) return null;
	for (const id of newIds) known.add(id);
	if (!replayed.size) return digest;
	return {
		reply: digest.reply,
		calls: digest.calls.filter(({ call_id }) => !replayed.has(call_id)),
		items: digest.items.flatMap((item) => {
			if (provider === "openai-responses") return replayed.has(toolCallId(provider, item) ?? "") ? [] : [item];
			const parts = toolParts(provider, item);
			if (!parts) return [item];
			const remaining = parts.items.filter((part) => !replayed.has(toolCallId(provider, part) ?? ""));
			if (remaining.length) return [{ ...item, [parts.field]: remaining }];
			if ((provider === "openai-chat" || provider === "copilot") && item["content"]) {
				const { tool_calls: ignored, ...reply } = item;
				return [reply];
			}
			return [];
		}),
	};
}

function toolParts(provider: ProviderName, item: JsonObject): { field: string; items: readonly JsonValue[] } | null {
	const field = provider === "anthropic" ? "content" : provider === "gemini" ? "parts" : "tool_calls";
	const expectedRole = provider === "gemini" ? "model" : "assistant";
	const parts = item[field];
	return provider !== "openai-responses" && item["role"] === expectedRole && Array.isArray(parts)
		? { field, items: parts } : null;
}

function toolCallId(provider: ProviderName, part: JsonValue): string | null {
	if (!isJsonObject(part)) return null;
	switch (provider) {
		case "openai-responses":
			return part["type"] === "function_call" && typeof part["call_id"] === "string" ? part["call_id"] : null;
		case "anthropic":
			return part["type"] === "tool_use" && typeof part["id"] === "string" ? part["id"] : null;
		case "copilot":
		case "openai-chat":
			return typeof part["id"] === "string" && isJsonObject(part["function"]) ? part["id"] : null;
		case "gemini": {
			const call = part["functionCall"];
			return isJsonObject(call) && typeof call["id"] === "string" ? call["id"] : null;
		}
	}
}

function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseCheckpointMeta(raw: unknown): BatchCheckpointMeta | null {
	if (!isJsonObject(raw)) return null;
	const turn = raw["turn"];
	const modelCalls = raw["model_calls"];
	const inputTokens = raw["input_tokens"];
	const cachedTokens = raw["cached_tokens"];
	const cacheWriteTokens = raw["cache_write_tokens"];
	const outputTokens = raw["output_tokens"];
	const reasoningTokens = raw["reasoning_tokens"];
	const costUsd = raw["cost_usd"];
	const costKnown = raw["cost_known"];
	const lastContextTokens = raw["last_context_tokens"];
	const modelLatencyS = raw["model_latency_s"];
	const toolCalls = raw["tool_calls"];
	const bashCalls = raw["bash_calls"];
	const cacheKeepalives = raw["cache_keepalives"];
	const cacheKeepaliveCostUsd = raw["cache_keepalive_cost_usd"];
	const journalOffset = raw["journal_offset"];
	if (
		!isNonNegativeFinite(turn) ||
		!isNonNegativeFinite(modelCalls) ||
		!isNonNegativeFinite(inputTokens) ||
		!isNonNegativeFinite(cachedTokens) ||
		!isNonNegativeFinite(cacheWriteTokens) ||
		!isNonNegativeFinite(outputTokens) ||
		!isNonNegativeFinite(reasoningTokens) ||
		!isNonNegativeFinite(costUsd) ||
		typeof costKnown !== "boolean" ||
		!isNonNegativeFinite(lastContextTokens) ||
		!isNonNegativeFinite(modelLatencyS) ||
		!isNonNegativeFinite(toolCalls) ||
		!isNonNegativeFinite(bashCalls) ||
		(cacheKeepalives !== undefined && (!Number.isSafeInteger(cacheKeepalives) || (cacheKeepalives as number) < 0)) ||
		(cacheKeepaliveCostUsd !== undefined && !isNonNegativeFinite(cacheKeepaliveCostUsd)) ||
		(journalOffset !== undefined && (!Number.isSafeInteger(journalOffset) || (journalOffset as number) < 0))
	) {
		return null;
	}
	return {
		turn,
		model_calls: modelCalls,
		input_tokens: inputTokens,
		cached_tokens: cachedTokens,
		cache_write_tokens: cacheWriteTokens,
		output_tokens: outputTokens,
		reasoning_tokens: reasoningTokens,
		cost_usd: costUsd,
		cost_known: costKnown,
		last_context_tokens: lastContextTokens,
		model_latency_s: modelLatencyS,
		tool_calls: toolCalls,
		bash_calls: bashCalls,
		...(typeof cacheKeepalives === "number" ? { cache_keepalives: cacheKeepalives } : {}),
		...(typeof cacheKeepaliveCostUsd === "number" ? { cache_keepalive_cost_usd: cacheKeepaliveCostUsd } : {}),
		...(typeof journalOffset === "number" ? { journal_offset: journalOffset } : {}),
	};
}

function parseCheckpointStart(raw: unknown): BatchCheckpointStart | null {
	if (!isJsonObject(raw) || raw["v"] !== 1 || raw["kind"] !== "batch_start") return null;
	const batchId = raw["batch_id"];
	const provider = raw["provider"];
	const baseSha = raw["base_transcript_sha"];
	const prefixItems = raw["prefix_items"];
	const digestItems = raw["digest_items"];
	const callIds = raw["call_ids"];
	const notes = raw["notes"];
	const meta = parseCheckpointMeta(raw["meta"]);
	if (
		typeof batchId !== "string" ||
		!batchId ||
		!isProviderName(provider) ||
		typeof baseSha !== "string" ||
		!Array.isArray(prefixItems) ||
		!prefixItems.every(isJsonObject) ||
		!Array.isArray(digestItems) ||
		!digestItems.every(isJsonObject) ||
		!Array.isArray(callIds) ||
		callIds.length === 0 ||
		!callIds.every((id): id is string => typeof id === "string") ||
		!Array.isArray(notes) ||
		!notes.every((note): note is string => typeof note === "string") ||
		!meta
	) {
		return null;
	}
	return {
		v: 1,
		kind: "batch_start",
		batch_id: batchId,
		provider,
		base_transcript_sha: baseSha,
		prefix_items: prefixItems,
		digest_items: digestItems,
		call_ids: callIds,
		notes,
		meta,
	};
}

function parseCheckpointResult(
	raw: unknown,
	batchId: string,
	allowedIds: ReadonlySet<string>,
): BatchCheckpointResult | null {
	if (!isJsonObject(raw) || raw["v"] !== 1 || raw["kind"] !== "tool_result") return null;
	const callId = raw["call_id"];
	const item = raw["item"];
	const toolCalls = raw["tool_calls"];
	const bashCalls = raw["bash_calls"];
	if (
		raw["batch_id"] !== batchId ||
		typeof callId !== "string" ||
		!allowedIds.has(callId) ||
		!isJsonObject(item) ||
		!isNonNegativeFinite(toolCalls) ||
		!isNonNegativeFinite(bashCalls)
	) {
		return null;
	}
	return {
		v: 1,
		kind: "tool_result",
		batch_id: batchId,
		call_id: callId,
		item,
		tool_calls: toolCalls,
		bash_calls: bashCalls,
	};
}

type JsonlLineEvent =
	| { readonly kind: "line"; readonly lineNumber: number; readonly text: string; readonly terminated: boolean }
	| { readonly kind: "too_large"; readonly lineNumber: number; readonly bytes: number; readonly limit: number };

function* iterJsonlLines(fd: number, chunkBytes: number, maxLineBytes: number): Generator<JsonlLineEvent> {
	const readBuf = Buffer.allocUnsafe(chunkBytes);
	let lineChunks: Buffer[] = [];
	let lineBytes = 0;
	let lineNumber = 1;
	let fileOffset = 0;

	const flushLine = (terminated: boolean): JsonlLineEvent => {
		// Splitting raw Buffers on 0x0a before decoding keeps multi-byte UTF-8 sequences intact across chunks.
		const raw =
			lineChunks.length === 0
				? ""
				: lineChunks.length === 1
					? lineChunks[0]!.toString("utf8")
					: Buffer.concat(lineChunks, lineBytes).toString("utf8");
		lineChunks = [];
		lineBytes = 0;
		const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		const ev: JsonlLineEvent = { kind: "line", lineNumber, text, terminated };
		lineNumber += 1;
		return ev;
	};

	while (true) {
		const bytesRead = readSync(fd, readBuf, 0, chunkBytes, fileOffset);
		if (bytesRead <= 0) break;
		fileOffset += bytesRead;

		const chunk = readBuf.subarray(0, bytesRead);
		let start = 0;
		while (start < bytesRead) {
			const nlIdx = chunk.indexOf(0x0a, start);
			const end = nlIdx >= 0 ? nlIdx : bytesRead;
			const segLen = end - start;
			const hasNewline = nlIdx >= 0;
			const projected = lineBytes + segLen + (hasNewline ? 1 : 0);
			if (projected > maxLineBytes) {
				lineChunks = [];
				yield { kind: "too_large", lineNumber, bytes: projected, limit: maxLineBytes };
				return;
			}
			if (segLen > 0) {
				lineChunks.push(Buffer.from(chunk.subarray(start, end)));
				lineBytes += segLen;
			}
			if (hasNewline) {
				yield flushLine(true);
				start = nlIdx + 1;
			} else {
				break;
			}
		}
	}

	if (lineBytes > 0) {
		yield flushLine(false);
	}
}

function serializeCheckpointLine(
	record: BatchCheckpointStart | BatchCheckpointResult,
	options?: BatchCheckpointWriteOptions,
): string {
	const limit = Math.max(1, Math.trunc(options?.maxLineBytes ?? MAX_BATCH_CHECKPOINT_LINE_BYTES));
	const line = `${JSON.stringify(record)}\n`;
	const bytes = Buffer.byteLength(line, "utf8");
	if (bytes > limit) {
		throw new RangeError(`Batch checkpoint record exceeds maximum supported line size (${bytes} > ${limit} bytes)`);
	}
	return line;
}

export function writeBatchCheckpointStart(
	filePath: string,
	start: BatchCheckpointStart,
	options?: BatchCheckpointWriteOptions,
): void {
	const line = serializeCheckpointLine(start, options);
	const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
	try {
		writeFileSync(tmp, line, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, filePath);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export function appendBatchCheckpointResult(
	filePath: string,
	result: BatchCheckpointResult,
	options?: BatchCheckpointWriteOptions,
): void {
	const line = serializeCheckpointLine(result, options);
	appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
}

export function loadBatchCheckpoint(
	filePath: string,
	options?: BatchCheckpointReadOptions,
): BatchCheckpointLoadResult {
	const chunkBytes = Math.max(1, Math.trunc(options?.chunkBytes ?? BATCH_CHECKPOINT_READ_CHUNK_BYTES));
	const maxLineBytes = Math.max(1, Math.trunc(options?.maxLineBytes ?? MAX_BATCH_CHECKPOINT_LINE_BYTES));

	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(filePath, { throwIfNoEntry: false });
	} catch (err) {
		return {
			status: "unrecoverable",
			reason: `failed to stat checkpoint: ${err instanceof Error ? err.message : String(err)}`,
			lineNumber: 0,
		};
	}
	if (!st) return { status: "absent" };
	if (!st.isFile()) {
		return { status: "unrecoverable", reason: "checkpoint path is not a regular file", lineNumber: 0 };
	}
	if (st.size === 0) return { status: "absent" };

	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch (err) {
		return {
			status: "unrecoverable",
			reason: `failed to open checkpoint: ${err instanceof Error ? err.message : String(err)}`,
			lineNumber: 0,
		};
	}

	let start: BatchCheckpointStart | null = null;
	let allowedIds: Set<string> | null = null;
	const seenIds = new Set<string>();
	const results: BatchCheckpointResult[] = [];
	let truncatedTail = false;

	try {
		for (const ev of iterJsonlLines(fd, chunkBytes, maxLineBytes)) {
			if (ev.kind === "too_large") {
				return {
					status: "unrecoverable",
					reason: `record on line ${ev.lineNumber} exceeds maximum supported line size (${ev.limit} bytes)`,
					lineNumber: ev.lineNumber,
					...(start ? { start } : {}),
				};
			}

			const trimmed = ev.text.trim();
			if (!trimmed) continue;

			if (!start) {
				if (!ev.terminated) {
					return {
						status: "unrecoverable",
						reason: `unterminated batch_start record on line ${ev.lineNumber}`,
						lineNumber: ev.lineNumber,
					};
				}
				let startRaw: unknown;
				try {
					startRaw = JSON.parse(trimmed);
				} catch (err) {
					return {
						status: "unrecoverable",
						reason: `invalid batch_start JSON on line ${ev.lineNumber}: ${err instanceof Error ? err.message : String(err)}`,
						lineNumber: ev.lineNumber,
					};
				}
				const parsedStart = parseCheckpointStart(startRaw);
				if (!parsedStart) {
					return {
						status: "unrecoverable",
						reason: `invalid batch_start schema on line ${ev.lineNumber}`,
						lineNumber: ev.lineNumber,
					};
				}
				start = parsedStart;
				allowedIds = new Set(parsedStart.call_ids);
				continue;
			}

			if (!ev.terminated) {
				truncatedTail = true;
				break;
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch (err) {
				return {
					status: "unrecoverable",
					reason: `corrupt JSON record on line ${ev.lineNumber}: ${err instanceof Error ? err.message : String(err)}`,
					lineNumber: ev.lineNumber,
					start,
				};
			}

			const rec = parseCheckpointResult(parsed, start.batch_id, allowedIds!);
			if (!rec) {
				return {
					status: "unrecoverable",
					reason: `invalid tool_result record on line ${ev.lineNumber}`,
					lineNumber: ev.lineNumber,
					start,
				};
			}
			if (seenIds.has(rec.call_id)) continue;
			seenIds.add(rec.call_id);
			results.push(rec);
		}
	} catch (err) {
		return {
			status: "unrecoverable",
			reason: `failed to read checkpoint: ${err instanceof Error ? err.message : String(err)}`,
			lineNumber: 0,
			...(start ? { start } : {}),
		};
	} finally {
		closeSync(fd);
	}

	if (!start) {
		return { status: "unrecoverable", reason: "checkpoint file contains no batch_start record", lineNumber: 1 };
	}

	return {
		status: "ok",
		checkpoint: { start, results },
		truncatedTail,
	};
}

export function readBatchCheckpoint(
	filePath: string,
	options?: BatchCheckpointReadOptions | number,
): LoadedBatchCheckpoint | null {
	const opts: BatchCheckpointReadOptions | undefined =
		typeof options === "number" ? { maxLineBytes: options } : options;
	const loaded = loadBatchCheckpoint(filePath, opts);
	if (loaded.status === "absent") return null;
	if (loaded.status === "unrecoverable") {
		throw new BatchCheckpointRecoveryError(filePath, loaded.reason, loaded.lineNumber);
	}
	return loaded.checkpoint;
}

export function clearBatchCheckpoint(filePath: string): void {
	rmSync(filePath, { force: true });
}
