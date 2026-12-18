import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isJsonObject, parseModelPricing, type ModelPricing, type TokenRate, type UsageDetails } from "./types.js";

function perMillion(inp: number, cached: number, write: number, out: number): TokenRate {
	return {
		input: inp / 1e6,
		cached_input: cached / 1e6,
		cache_write: write / 1e6,
		output: out / 1e6,
	};
}

export const LONG_CONTEXT_ABOVE = 272_000;

export const PRICING: Readonly<Record<string, ModelPricing>> = {
	"gpt-6.2-astra": { ...perMillion(8, 0.4, 10, 40), long: perMillion(16, 0.8, 20, 60) },
	"gpt-6.2-sol": { ...perMillion(2, 0.1, 2.5, 10), long: perMillion(4, 0.2, 5, 15) },
	"gpt-6.1-sol": { ...perMillion(2, 0.1, 2.5, 10), long: perMillion(4, 0.2, 5, 15) },
	"gpt-6.1-terra": { ...perMillion(1, 0.05, 1.25, 5), long: perMillion(2, 0.1, 2.5, 7.5) },
	"gpt-6-astra": { ...perMillion(10, 1, 12.5, 50), long: perMillion(20, 2, 25, 75) },
	"gpt-6-sol": { ...perMillion(2, 0.2, 2.5, 10), long: perMillion(4, 0.4, 5, 15) },
	"gpt-6-luna": { ...perMillion(0.1, 0.01, 0.125, 0.5), long: perMillion(0.2, 0.02, 0.25, 0.75) },
	"gpt-5.6-sol": { ...perMillion(4, 0.4, 5, 20), long: perMillion(8, 0.8, 10, 30) },
	"gpt-5.6-terra": { ...perMillion(2, 0.2, 2.5, 12), long: perMillion(4, 0.4, 5, 18) },
	"gpt-5.6-luna": { ...perMillion(0.2, 0.02, 0.25, 1.2), long: perMillion(0.4, 0.04, 0.5, 1.8) },
	"gpt-5.5": perMillion(2.5, 0.25, 3.125, 10),
	"gpt-5.4": perMillion(2.5, 0.25, 3.125, 10),
	"gpt-5.4-mini": perMillion(0.4, 0.04, 0.5, 1.6),
	"claude-fable-5-2": perMillion(8, 0.2, 10, 40),
	"claude-fable-5-1": perMillion(10, 0.25, 12.5, 50),
	"claude-fable-5": perMillion(10, 1, 12.5, 50),
	"claude-opus-5-5": perMillion(4, 0.2, 5, 20),
	"claude-opus-5": perMillion(5, 0.5, 6.25, 25),
	"claude-opus-4-8": perMillion(5, 0.5, 6.25, 25),
	"claude-opus-4-7": perMillion(5, 0.5, 6.25, 25),
	"claude-opus-4-6": perMillion(5, 0.5, 6.25, 25),
	"claude-sonnet-4-6": perMillion(3, 0.3, 3.75, 15),
	"claude-sonnet-5-5": perMillion(2, 0.2, 2.5, 10),
	"claude-sonnet-5": perMillion(2, 0.2, 2.5, 10),
	"claude-haiku-5-5": {
		...perMillion(0.1, 0.01, 0.125, 0.5),
		long: perMillion(0.5, 0.05, 0.625, 2.5),
		long_above: 100_000,
	},
	"claude-haiku-4-5": perMillion(1, 0.1, 1.25, 5),
	"claude-sonnet-4-5": perMillion(3, 0.3, 3.75, 15),
	"claude-opus-4-5": perMillion(5, 0.5, 6.25, 25),
	"gemini-4-neon": perMillion(3.0, 0.15, 3.0, 15.0),
	"gemini-4-hydrogen": perMillion(1.5, 0.075, 1.5, 7.5),
	"gemini-4-carbon": perMillion(2.0, 0.1, 2.0, 10.0),
	"gemini-4-argon": perMillion(2.0, 0.1, 2.0, 10.0),
	"gemini-3.8-flash": perMillion(0.3, 0.03, 0.3, 2.5),
	"gemini-3.7-flash": perMillion(0.3, 0.03, 0.3, 2.5),
	"gemini-3.6-flash": perMillion(0.3, 0.03, 0.3, 2.5),
	"gemini-3.5-flash": perMillion(0.3, 0.03, 0.3, 2.5),
	"gemini-3.5-flash-lite": perMillion(0.1, 0.01, 0.1, 0.4),
	"gemini-3.1-flash-lite": perMillion(0.1, 0.01, 0.1, 0.4),
	"gemini-3.1-pro-preview": perMillion(1.25, 0.125, 1.25, 10),
	"gemini-2.5-pro": {
		...perMillion(1.25, 0.125, 1.25, 10),
		long: perMillion(2.5, 0.25, 2.5, 15),
		long_above: 200_000,
	},
	"gemini-2.5-flash": perMillion(0.3, 0.03, 0.3, 2.5),
	"gemini-2.5-flash-lite": perMillion(0.1, 0.01, 0.1, 0.4),
	"deepseek-v4-pro": perMillion(0.66, 0.022, 0.66, 1.98),
	"deepseek-flash": perMillion(0.15, 0.003, 0.15, 0.6),
	"deepseek-v4.1-flash": perMillion(0.15, 0.003, 0.15, 0.6),
	"deepseek-v4-flash": perMillion(0.15, 0.003, 0.15, 0.6),
	"deepseek-chat": perMillion(0.28, 0.028, 0.28, 0.42),
	"deepseek-reasoner": perMillion(0.28, 0.028, 0.28, 0.42),
	"kimi-k3.1-pro": perMillion(2.0, 0.2, 2.0, 10.0),
	"kimi-k3": perMillion(2.0, 0.2, 3.0, 10.0),
	"kimi-k2.7-code": perMillion(0.6, 0.1, 0.6, 3.5),
	"kimi-k2.6": perMillion(0.6, 0.1, 0.6, 3.0),
	"qwen3.8-max": perMillion(2.0, 0.25, 2.5, 6.0),
	"qwen3.8-flash": perMillion(0.15, 0.016, 0.2, 0.47),
	"glm-5.3": perMillion(1.4, 0.26, 1.4, 4.4),
	"glm-5": perMillion(1.0, 0.2, 1.0, 3.2),
	"glm-4.7": perMillion(0.6, 0.11, 0.6, 2.2),
	"minimax-m3": {
		...perMillion(0.3, 0.06, 0.3, 1.2),
		long: perMillion(0.6, 0.12, 0.6, 2.4),
		long_above: 512_000,
	},
	"minimax-m3.1-flash": perMillion(0.15, 0.015, 0.15, 0.6),
	"mistral-large-4": perMillion(0.7, 0.07, 0.7, 2.1),
	"gpt-oss-120b": perMillion(0.15, 0.075, 0.15, 0.6),
	"grok-4.7": {
		...perMillion(2.0, 0.5, 2.0, 6.0),
		long: perMillion(4.0, 1.0, 4.0, 12.0),
		long_above: 200_000,
	},
	"grok-4": perMillion(3.0, 0.75, 3.0, 15.0),
};

function tryRealpath(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return target;
	}
}

function isSameOrAncestor(candidate: string, descendant: string): boolean {
	if (candidate === descendant) return true;
	let cur = descendant;
	while (true) {
		const parent = dirname(cur);
		if (parent === cur) return false;
		if (parent === candidate) return true;
		cur = parent;
	}
}

function isProtectedDirectory(resolvedPath: string): boolean {
	if (dirname(resolvedPath) === resolvedPath) return true;
	const realTarget = tryRealpath(resolvedPath);
	if (dirname(realTarget) === realTarget) return true;

	// Never modify OS home, OS temp root, current working directory, or any ancestor of cwd.
	const home = resolve(homedir());
	const realHome = tryRealpath(home);
	const tmp = resolve(tmpdir());
	const realTmp = tryRealpath(tmp);
	for (const sysDir of [home, realHome, tmp, realTmp]) {
		if (resolvedPath === sysDir || realTarget === sysDir) {
			return true;
		}
	}

	try {
		const cwd = resolve(process.cwd());
		const realCwd = tryRealpath(cwd);
		if (isSameOrAncestor(resolvedPath, cwd) || isSameOrAncestor(realTarget, realCwd)) {
			return true;
		}
	} catch {
		// cwd may be unavailable if deleted.
	}

	// Never tighten a Git repository / collaborative workspace root.
	if (existsSync(join(resolvedPath, ".git"))) {
		return true;
	}

	return false;
}

/**
 * Ensures the FreeHandTS application home directory is private to its owner (mode 0700),
 * tightening older wider permissions (e.g. 0755) on access while preserving safe custom
 * home modes (e.g. 0700/0500), symlinks, cwd/workspace/system directories, and existing file modes.
 */
export function ensurePrivateHome(homeDir: string, options?: { readonly create?: boolean }): string {
	const create = options?.create ?? true;
	const resolved = resolve(homeDir);
	if (!create && !existsSync(resolved)) {
		return homeDir;
	}
	try {
		if (create && !existsSync(resolved)) {
			mkdirSync(resolved, { recursive: true, mode: 0o700 });
		}
		if (process.platform !== "win32") {
			const st = lstatSync(resolved);
			if (
				st.isDirectory() &&
				!st.isSymbolicLink() &&
				typeof process.getuid === "function" &&
				st.uid === process.getuid() &&
				(st.mode & 0o077) !== 0 &&
				!isProtectedDirectory(resolved)
			) {
				chmodSync(resolved, (st.mode & 0o700) || 0o700);
			}
		}
	} catch {
		// Best-effort hardening: never break read-only or restricted environments.
	}
	return homeDir;
}

export function freehandHome({ initialize = true }: { initialize?: boolean } = {}): string {
	const homeDir = process.env["FREEHANDTS_HOME"] || join(homedir(), ".freehandts");
	return initialize ? ensurePrivateHome(homeDir) : homeDir;
}

export function baseModel(model: string): string {
	const name = model.split("@", 1)[0] ?? "";
	const afterSlash = name.split("/").at(-1) ?? name;
	const slug = afterSlash.split(":", 1)[0] ?? afterSlash;
	const low = slug.toLowerCase();
	if (low in PRICING) {
		return low;
	}
	for (const fam of ["claude-", "gemini-", "deepseek-", "kimi-", "qwen", "glm-", "minimax-", "grok-"]) {
		const idx = low.indexOf(fam);
		if (idx >= 0) {
			return low.slice(idx);
		}
	}
	let best = "";
	for (const key of Object.keys(PRICING)) {
		if (low.endsWith(`-${key}`) && key.length > best.length) {
			best = key;
		}
	}
	return best || slug;
}

export function cachedPricing(model: string, homeDir: string = freehandHome()): ModelPricing | null {
	try {
		const raw: unknown = JSON.parse(readFileSync(join(homeDir, "models.json"), "utf8"));
		if (!isJsonObject(raw) || !isJsonObject(raw["models"])) {
			return null;
		}
		const models = raw["models"];
		const bm = baseModel(model);
		for (const key of [model, bm, bm.toLowerCase()]) {
			const entry = models[key];
			if (isJsonObject(entry)) {
				const rate = parseModelPricing(entry["pricing"]);
				if (rate) return rate;
			}
		}
	} catch {
		return null;
	}
	return null;
}

export function resolveTokenRate(options: {
	readonly model: string;
	readonly tokens: number;
	readonly overridePricing: ModelPricing | null;
	readonly homeDir?: string;
}): TokenRate | null {
	const pricing = options.overridePricing ?? PRICING[baseModel(options.model)] ?? cachedPricing(options.model, options.homeDir);
	if (!pricing) return null;
	return pricing.long && options.tokens > (pricing.long_above ?? LONG_CONTEXT_ABOVE) ? pricing.long : pricing;
}

export function computeUsageCost(options: {
	readonly model: string;
	readonly usage: UsageDetails;
	readonly overridePricing: ModelPricing | null;
	readonly homeDir?: string;
}): { readonly costUsd: number; readonly known: boolean } {
	const { model, usage, overridePricing } = options;
	const rate = resolveTokenRate({
		model,
		tokens: usage.input_tokens,
		overridePricing,
		...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
	});
	if (rate) {
		const inp = usage.input_tokens;
		const cached = usage.input_tokens_details.cached_tokens;
		const written = usage.input_tokens_details.cache_write_tokens;
		const out = usage.output_tokens;
		const plain = Math.max(inp - cached - written, 0);
		const cost =
			plain * rate.input +
			cached * rate.cached_input +
			written * (rate.cache_write ?? rate.input) +
			out * rate.output;
		return { costUsd: cost, known: true };
	}
	if (typeof usage.cost_usd === "number" && Number.isFinite(usage.cost_usd)) {
		return { costUsd: usage.cost_usd, known: true };
	}
	return { costUsd: 0, known: false };
}

export interface PersistedCostMeta {
	readonly cost_usd?: unknown;
	readonly cost_known?: unknown;
	readonly model_calls?: unknown;
	readonly cache_keepalives?: unknown;
	readonly input_tokens?: unknown;
	readonly cached_tokens?: unknown;
	readonly cache_write_tokens?: unknown;
	readonly output_tokens?: unknown;
	readonly reasoning_tokens?: unknown;
	readonly last_context_tokens?: unknown;
}

function hasPositiveNumber(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasUsageEvidence(raw: PersistedCostMeta): boolean {
	return (
		hasPositiveNumber(raw.model_calls) ||
		hasPositiveNumber(raw.cache_keepalives) ||
		hasPositiveNumber(raw.input_tokens) ||
		hasPositiveNumber(raw.cached_tokens) ||
		hasPositiveNumber(raw.cache_write_tokens) ||
		hasPositiveNumber(raw.output_tokens) ||
		hasPositiveNumber(raw.reasoning_tokens) ||
		hasPositiveNumber(raw.last_context_tokens)
	);
}

export function normalizePersistedCost(raw: PersistedCostMeta): {
	readonly costUsd: number;
	readonly costKnown: boolean;
} {
	const hasCostField = raw.cost_usd !== undefined;
	const rawCost = raw.cost_usd;
	const hasFiniteCost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0;
	const costUsd = hasFiniteCost ? rawCost : 0;

	const hasKnownField = raw.cost_known !== undefined;
	const rawKnown = raw.cost_known;
	const hasUsage = hasUsageEvidence(raw);

	if (rawKnown === false) {
		return { costUsd, costKnown: false };
	}
	if (hasCostField && !hasFiniteCost) {
		return { costUsd: 0, costKnown: false };
	}
	if (rawKnown === null) {
		return { costUsd, costKnown: !hasUsage && costUsd === 0 };
	}
	if (hasKnownField && typeof rawKnown !== "boolean") {
		return { costUsd, costKnown: false };
	}
	if (!hasFiniteCost && hasUsage) {
		return { costUsd: 0, costKnown: false };
	}
	return { costUsd, costKnown: true };
}
