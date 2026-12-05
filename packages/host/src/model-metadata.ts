import { gunzipSync } from "node:zlib";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { MODEL_METADATA_GZ_B64 } from "./model-metadata-data.js";

export interface ModelCapabilities {
	readonly context_window?: number;
	readonly max_output_tokens?: number;
	readonly input_modalities?: readonly string[];
	readonly reasoning?: boolean;
}

const MAX_LIMIT = 100_000_000;

export function cleanModelCapabilities(value: unknown): ModelCapabilities {
	if (!isJsonObject(value)) return {};
	const out: {
		context_window?: number;
		max_output_tokens?: number;
		input_modalities?: string[];
		reasoning?: boolean;
	} = {};
	const cw = value["context_window"];
	if (typeof cw === "number" && Number.isInteger(cw) && cw > 0 && cw <= MAX_LIMIT) {
		out.context_window = cw;
	}
	const maxOut = value["max_output_tokens"];
	if (typeof maxOut === "number" && Number.isInteger(maxOut) && maxOut > 0 && maxOut <= MAX_LIMIT) {
		out.max_output_tokens = maxOut;
	}
	const mods = value["input_modalities"];
	if (Array.isArray(mods) && mods.length > 0 && mods.every((m): m is string => typeof m === "string" && m.length > 0)) {
		out.input_modalities = [...new Set(mods)].sort();
	}
	if (typeof value["reasoning"] === "boolean") {
		out.reasoning = value["reasoning"];
	}
	return out;
}

export function extractCatalogCapabilities(info: JsonObject): ModelCapabilities {
	const limits = isJsonObject(info["limit"]) ? info["limit"] : {};
	const modalities = isJsonObject(info["modalities"]) ? info["modalities"] : {};
	return cleanModelCapabilities({
		context_window: limits["context"],
		max_output_tokens: limits["output"],
		input_modalities: modalities["input"],
		reasoning: info["reasoning"],
	});
}

export function buildModelMetadataCatalog(catalog: JsonObject): Record<string, ModelCapabilities> {
	const groups = new Map<string, ModelCapabilities[]>();
	for (const provider of Object.values(catalog)) {
		if (!isJsonObject(provider) || !isJsonObject(provider["models"])) continue;
		for (const [name, info] of Object.entries(provider["models"])) {
			if (!name || !isJsonObject(info)) continue;
			const entry = extractCatalogCapabilities(info);
			if (Object.keys(entry).length === 0) continue;
			const list = groups.get(name);
			if (list) list.push(entry);
			else groups.set(name, [entry]);
		}
	}
	const aliases = new Map<string, ModelCapabilities[]>();
	for (const [name, entries] of groups) {
		const slash = name.lastIndexOf("/");
		const bare = slash >= 0 ? name.slice(slash + 1) : name;
		if (bare && !groups.has(bare)) {
			const list = aliases.get(bare);
			if (list) list.push(...entries);
			else aliases.set(bare, [...entries]);
		}
	}
	const combined = new Map<string, ModelCapabilities[]>([...groups, ...aliases]);
	const result: Record<string, ModelCapabilities> = {};
	for (const name of [...combined.keys()].sort()) {
		const entries = combined.get(name)!;
		const cws = entries.map((e) => e.context_window).filter((v): v is number => typeof v === "number");
		const outs = entries.map((e) => e.max_output_tokens).filter((v): v is number => typeof v === "number");
		const modSets = entries
			.map((e) => e.input_modalities)
			.filter((v): v is readonly string[] => Array.isArray(v) && v.length > 0)
			.map((v) => new Set(v));
		const reasons = entries.map((e) => e.reasoning).filter((v): v is boolean => typeof v === "boolean");
		const merged: {
			context_window?: number;
			max_output_tokens?: number;
			input_modalities?: string[];
			reasoning?: boolean;
		} = {};
		if (cws.length > 0) merged.context_window = Math.min(...cws);
		if (outs.length > 0) merged.max_output_tokens = Math.min(...outs);
		if (modSets.length > 0) {
			const first = modSets[0]!;
			const shared = [...first].filter((m) => modSets.every((s) => s.has(m))).sort();
			if (shared.length > 0) merged.input_modalities = shared;
		}
		if (reasons.length > 0) merged.reasoning = reasons.every(Boolean);
		result[name] = cleanModelCapabilities(merged);
	}
	return result;
}

let cachedCatalog: Readonly<Record<string, ModelCapabilities>> | null = null;
let cachedLowerIndex: ReadonlyMap<string, ModelCapabilities> | null = null;

export function bundledModelMetadata(): Readonly<Record<string, ModelCapabilities>> {
	if (cachedCatalog) return cachedCatalog;
	try {
		const raw = gunzipSync(Buffer.from(MODEL_METADATA_GZ_B64, "base64")).toString("utf8");
		const parsed: unknown = JSON.parse(raw);
		const models = isJsonObject(parsed) && isJsonObject(parsed["models"]) ? parsed["models"] : {};
		const out: Record<string, ModelCapabilities> = {};
		const lower = new Map<string, ModelCapabilities>();
		for (const [name, info] of Object.entries(models)) {
			const cleaned = cleanModelCapabilities(info);
			if (Object.keys(cleaned).length > 0) {
				out[name] = cleaned;
				const key = name.toLowerCase();
				if (!lower.has(key)) lower.set(key, cleaned);
			}
		}
		cachedCatalog = out;
		cachedLowerIndex = lower;
		return out;
	} catch {
		cachedCatalog = {};
		cachedLowerIndex = new Map();
		return cachedCatalog;
	}
}

export function lookupModelMetadata(model: string): ModelCapabilities | null {
	const trimmed = model.trim();
	if (!trimmed) return null;
	const catalog = bundledModelMetadata();
	if (catalog[trimmed]) return catalog[trimmed]!;
	const bare = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
	if (catalog[bare]) return catalog[bare]!;
	const lower = cachedLowerIndex;
	if (lower) {
		const byLower = lower.get(trimmed.toLowerCase()) ?? lower.get(bare.toLowerCase());
		if (byLower) return byLower;
	}
	return null;
}
