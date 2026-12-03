import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "./agent.js";
import { VERBATIM_PROMPT } from "./prompt.js";

async function main(): Promise<number> {
	if (process.argv.includes("--print-prompt")) {
		process.stdout.write(VERBATIM_PROMPT);
		return 0;
	}
	const agent = new Agent();
	try {
		return await agent.runHeadless();
	} catch (err) {
		const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
		agent.log(`crash:\n${stack}`);
		agent.meta.status = "error";
		agent.meta.crashes += 1;
		agent.meta.finish_summary = "harness process crashed; see .state/last_error.txt";
		try {
			agent.saveTranscript(false);
			agent.saveMeta();
		} catch {
			// Ignore secondary persistence errors during crash handling.
		}
		writeFileSync(join(agent.stateDir, "last_error.txt"), stack, "utf8");
		return 1;
	}
}

const isDirectEntry =
	process.argv[1] !== undefined &&
	(process.argv[1].endsWith("container-entry.js") || process.argv[1].endsWith("freehand-runtime.mjs"));

if (isDirectEntry) {
	main().then(
		(code) => process.exit(code),
		() => process.exit(1),
	);
}
