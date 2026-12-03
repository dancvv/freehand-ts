import type { DigestResult } from "./providers/base.js";
import { isJsonObject, type AgentMeta, type JsonObject, type JsonValue, type ProviderName } from "./types.js";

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
