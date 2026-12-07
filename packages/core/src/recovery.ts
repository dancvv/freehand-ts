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
export const MAX_BATCH_CHECKPOINT_BYTES = 32 * 1024 * 1024;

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
}

export interface LoadedBatchCheckpoint {
	readonly start: BatchCheckpointStart;
	readonly results: readonly BatchCheckpointResult[];
}

export function readFailedRequest(meta: unknown): AgentMeta["failed_request"] {
	if (!isJsonObject(meta) || meta["status"] !== "error") return undefined;
	const entry = meta["failed_request"];
	if (!isJsonObject(entry)) return undefined;
	const { id, turn, transcript_sha, request } = entry;
	if (typeof id !== "string" || typeof turn !== "number" || turn !== meta["turn"] ||
		typeof transcript_sha !== "string" || transcript_sha !== meta["transcript_sha"] || typeof request !== "string") {
		return undefined;
	}
	return { id, turn, transcript_sha, request };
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
			if (provider === "openai-chat" && item["content"]) {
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
		!isNonNegativeFinite(bashCalls)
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
	seenIds: ReadonlySet<string>,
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
		seenIds.has(callId) ||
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

function readBoundedText(filePath: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } | null {
	const st = statSync(filePath, { throwIfNoEntry: false });
	if (!st || !st.isFile() || st.size === 0) return null;
	const limit = Math.min(st.size, maxBytes);
	const truncated = st.size > maxBytes;
	const buf = Buffer.allocUnsafe(limit);
	const fd = openSync(filePath, "r");
	let offset = 0;
	try {
		while (offset < limit) {
			const n = readSync(fd, buf, offset, limit - offset, offset);
			if (n <= 0) break;
			offset += n;
		}
	} finally {
		closeSync(fd);
	}
	return { text: buf.subarray(0, offset).toString("utf8"), truncated };
}

export function writeBatchCheckpointStart(filePath: string, start: BatchCheckpointStart): void {
	const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
	const line = `${JSON.stringify(start)}\n`;
	try {
		writeFileSync(tmp, line, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, filePath);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export function appendBatchCheckpointResult(filePath: string, result: BatchCheckpointResult): void {
	appendFileSync(filePath, `${JSON.stringify(result)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function readBatchCheckpoint(
	filePath: string,
	maxBytes: number = MAX_BATCH_CHECKPOINT_BYTES,
): LoadedBatchCheckpoint | null {
	let raw: { readonly text: string; readonly truncated: boolean } | null;
	try {
		raw = readBoundedText(filePath, maxBytes);
	} catch {
		return null;
	}
	if (!raw) return null;

	const text = raw.truncated ? raw.text.slice(0, Math.max(0, raw.text.lastIndexOf("\n"))) : raw.text;
	const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
	if (lines.length === 0) return null;

	let startRaw: unknown;
	try {
		startRaw = JSON.parse(lines[0]!);
	} catch {
		return null;
	}
	const start = parseCheckpointStart(startRaw);
	if (!start) return null;

	const allowedIds = new Set(start.call_ids);
	const seenIds = new Set<string>();
	const results: BatchCheckpointResult[] = [];
	for (let i = 1; i < lines.length; i += 1) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(lines[i]!);
		} catch {
			// A crash mid-append can leave a truncated trailing line; preserve earlier valid results.
			break;
		}
		const rec = parseCheckpointResult(parsed, start.batch_id, allowedIds, seenIds);
		if (!rec) continue;
		seenIds.add(rec.call_id);
		results.push(rec);
	}
	return { start, results };
}

export function clearBatchCheckpoint(filePath: string): void {
	rmSync(filePath, { force: true });
}
