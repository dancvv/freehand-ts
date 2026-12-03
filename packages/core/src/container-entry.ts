import { VERBATIM_PROMPT } from "./prompt.js";

if (process.argv.includes("--print-prompt")) {
	process.stdout.write(VERBATIM_PROMPT);
}
