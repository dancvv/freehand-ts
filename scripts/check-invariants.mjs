import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

const EXPECTED_PROMPT = [
	"You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.",
	"",
	"Tool: bash.",
	"",
	"Your editable context is stored in {transcript_path}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as {image_part} to {transcript_path}; you will see it on the next turn.",
	"",
	"After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
	"",
].join("\n");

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
	errors.push("@freehand/core must have zero runtime dependencies for container portability.");
}

const promptMod = await import(join(ROOT, "packages/core/dist/prompt.js"));
if (promptMod.VERBATIM_PROMPT !== EXPECTED_PROMPT) {
	errors.push("VERBATIM_PROMPT in @freehand/core drifted from the canonical 7-line FreeHand prompt.md.");
}
const specs = promptMod.toolSpecs("root");
if (!Array.isArray(specs) || specs.length !== 1 || specs[0]?.name !== "bash") {
	errors.push("toolSpecs() must expose bash as the sole model-facing tool.");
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
