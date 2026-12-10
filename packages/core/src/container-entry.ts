import { isMainThread } from "node:worker_threads";
import { Agent } from "./agent.js";
import { VERBATIM_PROMPT } from "./prompt.js";
import { CancelledError, SessionBusyError } from "./providers/base.js";

async function main(): Promise<number> {
	if (process.argv.includes("--print-prompt")) {
		process.stdout.write(VERBATIM_PROMPT);
		return 0;
	}
	const agent = new Agent();
	let interruptCode = 130;
	const interrupt = () => agent.cancel();
	const terminate = () => {
		interruptCode = 143;
		agent.cancel();
	};
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		return await agent.runHeadless();
	} catch (err) {
		if (err instanceof CancelledError) return interruptCode;
		if (err instanceof SessionBusyError) {
			process.stderr.write(`${err.message}\n`);
			return 1;
		}
		const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
		process.stderr.write(`crash:\n${stack}\n`);
		return 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}

const isDirectEntry =
	process.argv[1] !== undefined &&
	(process.argv[1].endsWith("container-entry.js") || process.argv[1].endsWith("freehandts-runtime.mjs"));

if (isMainThread && isDirectEntry) {
	main().then(
		(code) => process.exit(code),
		() => process.exit(1),
	);
}
