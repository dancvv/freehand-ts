import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, PROGRESS_PROMPT, VERBATIM_PROMPT, toolSpecs } from "@freehandts/core";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function collectTsFiles(dir) {
	const out = [];
	for (const entry of readdirSync(dir)) {
		if (entry === "dist" || entry === "node_modules") continue;
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			out.push(...collectTsFiles(full));
		} else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

const errors = [];

const corePkg = JSON.parse(readFileSync(join(ROOT, "packages/core/package.json"), "utf8"));
if (corePkg.dependencies && Object.keys(corePkg.dependencies).length > 0) {
	errors.push("@freehandts/core must have zero runtime dependencies for container portability.");
}

const LAYER_ORDER = new Map([
	["@freehandts/core", 0],
	["@freehandts/host", 1],
	["@freehandts/sdk", 2],
	["@freehandts/cli", 3],
	["@freehandts/desktop", 4],
]);
for (const pkgDir of ["core", "host", "sdk", "cli"]) {
	const pkgJson = JSON.parse(readFileSync(join(ROOT, "packages", pkgDir, "package.json"), "utf8"));
	const ownRank = LAYER_ORDER.get(pkgJson.name) ?? -1;
	for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
		if (!dep.startsWith("@freehandts/")) {
			errors.push(`${pkgJson.name} must not declare third-party runtime dependency '${dep}'.`);
			continue;
		}
		const depRank = LAYER_ORDER.get(dep) ?? 99;
		if (depRank >= ownRank) {
			errors.push(`${pkgJson.name} violates layer DAG by depending on '${dep}'.`);
		}
	}
}

// Generated from prompt.md, runtime/progress.py and runtime/agent.py at the check-reference revision.
const contract = [
	["base prompt", VERBATIM_PROMPT, "aea7a9a804c2c1fa32fc42b90b36dd4cc49cc320afddf1f8ea624766e010802c"],
	["progress prompt", PROGRESS_PROMPT, "09b753398feb13122e8a2b08e3d81a4c478489f8443d6a9851be0fd5e66836be"],
	["bash schema", JSON.stringify(toolSpecs("root")), "cfa7e76a3f2319a882da6c7801983aaa3958194fc2e1b64754a54394e6c6b76b"],
];
for (const [name, value, expected] of contract) {
	if (createHash("sha256").update(value).digest("hex") !== expected) errors.push(`Upstream ${name} differs.`);
}
if (DEFAULT_CONFIG.compaction.enabled || DEFAULT_CONFIG.progress_updates || !DEFAULT_CONFIG.status_line) {
	errors.push("The headless defaults require manual context management, progress updates off and the meter on.");
}

const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const harborPyproject = readFileSync(join(ROOT, "integrations/harbor/pyproject.toml"), "utf8");
const harborVersion = harborPyproject.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
if (harborVersion !== rootPkg.version) {
	errors.push(`integrations/harbor/pyproject.toml version (${harborVersion ?? "missing"}) differs from package.json (${rootPkg.version}).`);
}
const harborPrompt = readFileSync(join(ROOT, "integrations/harbor/src/freehandts_harbor/prompt.md"), "utf8");
if (harborPrompt !== VERBATIM_PROMPT) {
	errors.push("integrations/harbor/src/freehandts_harbor/prompt.md differs from VERBATIM_PROMPT.");
}
const harborDefaults = JSON.parse(
	readFileSync(join(ROOT, "integrations/harbor/src/freehandts_harbor/default_config.json"), "utf8"),
);
if (JSON.stringify(harborDefaults) !== JSON.stringify(DEFAULT_CONFIG)) {
	errors.push("integrations/harbor/src/freehandts_harbor/default_config.json differs from DEFAULT_CONFIG.");
}

const safepathSrc = readFileSync(join(ROOT, "packages/host/src/safepath.ts"), "utf8");
if (/\breadFileSync\b/.test(safepathSrc)) {
	errors.push("packages/host/src/safepath.ts must use bounded descriptor reads rather than unbounded readFileSync.");
}
for (const nonCorePerl of [/\buse B\b/, /\bJSON::PP\b/, /\bUnicode::Normalize\b/, /\bDigest::SHA\b/]) {
	if (nonCorePerl.test(safepathSrc)) {
		errors.push(`packages/host/src/safepath.ts embeds non-minimal Perl module matching ${nonCorePerl}.`);
	}
}

const anyPattern = /(:\s*any\b|<any>|as\s+any\b|\bany\[\])/;
for (const dir of [join(ROOT, "packages"), join(ROOT, "tests")]) {
	for (const file of collectTsFiles(dir)) {
		const lines = readFileSync(file, "utf8").split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (anyPattern.test(lines[i])) {
				errors.push(`${relative(ROOT, file)}:${i + 1} uses forbidden 'any' type.`);
			}
		}
	}
}

if (errors.length > 0) {
	for (const err of errors) {
		process.stderr.write(`invariant failed: ${err}\n`);
	}
	process.exit(1);
}
process.stdout.write("invariants ok\n");
