import type { ReasoningEffort } from "@freehandts/core";

export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type CanonicalEffort = (typeof EFFORT_LEVELS)[number];
export const DEFAULT_EFFORTS: readonly CanonicalEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function canonicalizeEffort(effort: unknown): CanonicalEffort | null {
	if (effort === "off") return "none";
	if (typeof effort === "string" && (EFFORT_LEVELS as readonly string[]).includes(effort)) {
		return effort as CanonicalEffort;
	}
	return null;
}

export function isToggleOnlyEfforts(offered: readonly CanonicalEffort[]): boolean {
	return offered.length === 2 && offered[0] === "none" && offered[1] === "high";
}

export function effortUiLabel(effort: unknown, offered: readonly CanonicalEffort[] = DEFAULT_EFFORTS): string {
	const canonical = canonicalizeEffort(effort) ?? String(effort ?? "");
	if (canonical === "none") return "Off";
	if (canonical === "high" && isToggleOnlyEfforts(offered)) return "On";
	if (canonical === "xhigh") return "Extra high";
	return canonical ? `${canonical[0]!.toUpperCase()}${canonical.slice(1)}` : "";
}

export function fitEffortClient(effort: ReasoningEffort, offered: readonly CanonicalEffort[]): ReasoningEffort {
	if (offered.length === 0) return effort;
	const canonical = canonicalizeEffort(effort);
	if (canonical && offered.includes(canonical)) return canonical;
	const at = canonical ? EFFORT_LEVELS.indexOf(canonical) : EFFORT_LEVELS.indexOf("high");
	const on = offered.filter((e) => e !== "none");
	const choices = on.length > 0 ? on : offered;
	let best = choices[0]!;
	let bestDist = Math.abs(EFFORT_LEVELS.indexOf(best) - at);
	let bestIdx = EFFORT_LEVELS.indexOf(best);
	for (let i = 1; i < choices.length; i += 1) {
		const candidate = choices[i]!;
		const idx = EFFORT_LEVELS.indexOf(candidate);
		const dist = Math.abs(idx - at);
		if (dist < bestDist || (dist === bestDist && idx > bestIdx)) {
			best = candidate;
			bestDist = dist;
			bestIdx = idx;
		}
	}
	return best;
}

export function formatEffortChangeNotice(
	beforeEffort: ReasoningEffort | undefined,
	afterEffort: ReasoningEffort | undefined,
	model: string,
	offered: readonly CanonicalEffort[],
): string | null {
	const before = canonicalizeEffort(beforeEffort);
	const after = canonicalizeEffort(afterEffort);
	if (!before || !after || before === after || offered.length === 0) return null;
	const allowed = offered.map((e) => effortUiLabel(e, offered)).join(", ");
	return `Reasoning effort ${effortUiLabel(before, DEFAULT_EFFORTS)} → ${effortUiLabel(after, offered)} (${model} takes ${allowed})`;
}
