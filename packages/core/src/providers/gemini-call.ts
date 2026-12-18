import type { JsonObject } from "../types.js";

// Stored Gemini calls may omit an ID. Repair, conversion and compaction must agree on the fallback.
export function geminiCallKey(part: JsonObject): { readonly id: string; readonly name: string } {
	const name = typeof part["name"] === "string" && part["name"] ? part["name"] : "bash";
	const id = typeof part["id"] === "string" && part["id"] ? part["id"] : name;
	return { id, name };
}
