import { gunzipSync } from "node:zlib";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { MODEL_METADATA_GZ_B64 } from "./model-metadata-data.js";

export interface ModelCapabilities {
	readonly context_window?: number;
	readonly max_output_tokens?: number;
	readonly input_modalities?: readonly string[];
	readonly reasoning?: boolean;
}

/** FreeHand's reasoning effort levels in order; "none" turns thinking off where a model allows it. */
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type CanonicalEffort = (typeof EFFORT_LEVELS)[number];
/** Offered when a service publishes no levels for a model (e.g. a custom gateway or unknown model). */
export const DEFAULT_EFFORTS: readonly CanonicalEffort[] = ["low", "medium", "high", "xhigh", "max"];
/**
 * A service decides which levels a model takes, so they are kept per service: by API host, or by the
 * catalog's provider name where the catalog gives no address. Several names may serve one host, tried in order.
 */
export const HOST_PROVIDERS: ReadonlyArray<readonly [string, string]> = [
	["api.openai.com", "openai"],
	["chatgpt.com", "openai"],
	["api.anthropic.com", "anthropic"],
	["generativelanguage.googleapis.com", "google"],
	["api.x.ai", "xai"],
	["api.groq.com", "groq"],
	["api.mistral.ai", "mistral"],
	["amazonaws.com", "amazon-bedrock"],
	["openai.azure.com", "azure"],
	["services.ai.azure.com", "azure-cognitive-services"],
	["services.ai.azure.com", "azure"],
	["aiplatform.googleapis.com", "google-vertex"],
	["aiplatform.googleapis.com", "google-vertex-anthropic"],
];

const EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(EFFORT_LEVELS);
const MAX_LIMIT = 100_000_000;

export type EffortsTable = Record<string, Record<string, string>>;
export type ReadonlyEffortsTable = Readonly<Record<string, Readonly<Record<string, string>>>>;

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

export function extractEffortLevels(options: unknown): string | null {
	if (!Array.isArray(options)) return null;
	if (options.length === 0) return "";
	const levels = new Set<CanonicalEffort>();
	let toggle = false;
	let known = false;
	for (const option of options) {
		if (!isJsonObject(option)) continue;
		if (option["type"] === "effort" && Array.isArray(option["values"])) {
			known = true;
			for (const value of option["values"]) {
				if (typeof value === "string" && EFFORT_LEVEL_SET.has(value)) {
					levels.add(value as CanonicalEffort);
				}
			}
		} else if (option["type"] === "toggle") {
			known = true;
			toggle = true;
		}
	}
	if (!known) return null;
	if (toggle) {
		levels.add("none");
		if (levels.size === 1) {
			levels.add("high");
		}
	}
	return EFFORT_LEVELS.filter((level) => levels.has(level)).join(" ");
}

export function cleanEffortsTable(value: unknown): EffortsTable {
	if (!isJsonObject(value)) return {};
	const out: EffortsTable = {};
	for (const [service, models] of Object.entries(value)) {
		if (!service || !isJsonObject(models)) continue;
		const cleanModels: Record<string, string> = {};
		for (const [name, levels] of Object.entries(models)) {
			if (typeof levels !== "string") continue;
			const parts = levels ? levels.split(/\s+/).filter(Boolean) : [];
			if (parts.every((level) => EFFORT_LEVEL_SET.has(level))) {
				cleanModels[name] = parts.join(" ");
			}
		}
		if (Object.keys(cleanModels).length > 0) {
			out[service] = cleanModels;
		}
	}
	return out;
}

function hostnameFromUrl(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim()) return "";
	try {
		const host = new URL(raw).hostname.toLowerCase();
		return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	} catch {
		return "";
	}
}

export function buildModelEffortsCatalog(catalog: JsonObject): EffortsTable {
	const result: EffortsTable = {};
	for (const name of Object.keys(catalog).sort()) {
		const provider = catalog[name];
		if (!isJsonObject(provider) || !isJsonObject(provider["models"])) continue;
		const host = hostnameFromUrl(provider["api"]);
		const serviceKey = host || name;
		let service = result[serviceKey];
		if (!service) {
			service = {};
			result[serviceKey] = service;
		}
		for (const [model, info] of Object.entries(provider["models"])) {
			if (!model || !isJsonObject(info)) continue;
			let levels = extractEffortLevels(info["reasoning_options"]);
			if (levels === null) continue;
			if (Object.hasOwn(service, model)) {
				const prev = service[model] ? service[model]!.split(" ").filter(Boolean) : [];
				const nextSet = new Set(levels ? levels.split(" ").filter(Boolean) : []);
				levels = prev.filter((value) => nextSet.has(value)).join(" ");
			}
			service[model] = levels;
		}
	}
	const filtered: EffortsTable = {};
	for (const [service, models] of Object.entries(result)) {
		if (Object.keys(models).length > 0) {
			filtered[service] = models;
		}
	}
	return filtered;
}

export function lookupEffortsFromTables(
	tables: readonly ReadonlyEffortsTable[],
	apiBase: unknown,
	model: string,
): CanonicalEffort[] | null {
	const host = hostnameFromUrl(apiBase);
	const trimmedModel = model.trim();
	if (!host || !trimmedModel) return null;
	const services: string[] = [];
	for (const [suffix, name] of HOST_PROVIDERS) {
		if (host === suffix || host.endsWith(`.${suffix}`)) {
			services.push(name);
		}
	}
	services.push(host);
	const atIndex = trimmedModel.indexOf("@");
	const plain = atIndex >= 0 ? trimmedModel.slice(0, atIndex) : trimmedModel;
	const slashIndex = plain.lastIndexOf("/");
	const bare = slashIndex >= 0 ? plain.slice(slashIndex + 1) : plain;
	const names = [...new Set([trimmedModel, plain, bare, `${plain}@default`])];
	for (const table of tables) {
		for (const service of services) {
			const found = Object.hasOwn(table, service) ? table[service] : undefined;
			if (!found) continue;
			for (const name of names) {
				if (Object.hasOwn(found, name)) {
					const raw = found[name] ?? "";
					return raw ? (raw.split(" ").filter((part): part is CanonicalEffort => EFFORT_LEVEL_SET.has(part))) : [];
				}
			}
		}
	}
	return null;
}

let cachedCatalog: Readonly<Record<string, ModelCapabilities>> | null = null;
let cachedLowerIndex: ReadonlyMap<string, ModelCapabilities> | null = null;
let cachedEfforts: ReadonlyEffortsTable | null = null;

function loadBundledData(): void {
	if (cachedCatalog && cachedEfforts) return;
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
		cachedEfforts = isJsonObject(parsed) ? cleanEffortsTable(parsed["efforts"]) : {};
	} catch {
		cachedCatalog = {};
		cachedLowerIndex = new Map();
		cachedEfforts = {};
	}
}

export function bundledModelMetadata(): Readonly<Record<string, ModelCapabilities>> {
	loadBundledData();
	return cachedCatalog!;
}

export function bundledModelEfforts(): ReadonlyEffortsTable {
	loadBundledData();
	return cachedEfforts!;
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
