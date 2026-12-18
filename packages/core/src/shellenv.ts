import type { ShellEnvironmentPolicy } from "./types.js";

const CORE_ENV = new Set([
	"HOME",
	"USERPROFILE",
	"SYSTEMROOT",
	"COMSPEC",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LOGNAME",
	"PATH",
	"SHELL",
	"TERM",
	"TMPDIR",
	"TEMP",
	"TMP",
	"USER",
	"USERNAME",
	"TZ",
	"FREEHANDTS_HOME",
	"FREEHANDTS_SESSION",
]);

const DEFAULT_ENV_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*"] as const;

function wildcardToRegExp(pattern: string): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i]!;
		if (ch === "*") {
			out += ".*";
		} else if (ch === "?") {
			out += ".";
		} else if (ch === "[") {
			// Glob character class: [seq] / [!seq]
			let j = i + 1;
			if (j < pattern.length && pattern[j] === "!") j += 1;
			if (j < pattern.length && pattern[j] === "]") j += 1;
			while (j < pattern.length && pattern[j] !== "]") j += 1;
			if (j >= pattern.length) {
				out += "\\[";
			} else {
				let stuff = pattern.slice(i + 1, j);
				let negated = false;
				if (stuff.startsWith("!")) {
					negated = true;
					stuff = stuff.slice(1);
				}
				stuff = stuff.replaceAll("\\", "\\\\");
				if (stuff.startsWith("^") || stuff.startsWith("]")) {
					stuff = "\\" + stuff;
				}
				out += negated ? `[^${stuff}]` : `[${stuff}]`;
				i = j;
			}
		} else {
			out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	try {
		return new RegExp(`${out}$`, "is");
	} catch {
		return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")}$`, "is");
	}
}

export function filterEnv(
	env: Readonly<Record<string, string | undefined>>,
	policy: ShellEnvironmentPolicy | null | undefined,
): Record<string, string> {
	const cleanInput: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v !== undefined) {
			cleanInput[k] = v;
		}
	}
	if (!policy) {
		return cleanInput;
	}
	const inherit = policy.inherit ?? "all";
	let out: Record<string, string> = {};
	if (inherit === "none") {
		out = {};
	} else if (inherit === "core") {
		for (const [k, v] of Object.entries(cleanInput)) {
			if (CORE_ENV.has(k)) {
				out[k] = v;
			}
		}
	} else {
		out = { ...cleanInput };
	}

	const excludes: string[] =
		policy.ignore_default_excludes === false ? [...DEFAULT_ENV_EXCLUDES] : [];
	if (policy.exclude) {
		excludes.push(...policy.exclude);
	}
	if (excludes.length > 0) {
		const regexes = excludes.map(wildcardToRegExp);
		for (const key of Object.keys(out)) {
			if (regexes.some((re) => re.test(key))) {
				delete out[key];
			}
		}
	}

	if (policy.include_only && policy.include_only.length > 0) {
		const onlyRegexes = policy.include_only.map(wildcardToRegExp);
		for (const key of Object.keys(out)) {
			if (!onlyRegexes.some((re) => re.test(key))) {
				delete out[key];
			}
		}
	}

	if (policy.set) {
		for (const [k, v] of Object.entries(policy.set)) {
			out[k] = v;
		}
	}
	return out;
}
