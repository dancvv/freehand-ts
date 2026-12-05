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
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll("*", ".*")
		.replaceAll("?", ".");
	return new RegExp(`^${escaped}$`, "i");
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
