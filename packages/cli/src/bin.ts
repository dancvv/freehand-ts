#!/usr/bin/env node
import { SandboxUnavailableError } from "@freehandts/host";
import { runCli } from "./cli.js";

try {
	process.exitCode = await runCli(process.argv.slice(2));
} catch (error) {
	if (!(error instanceof SandboxUnavailableError)) throw error;
	process.stderr.write(`${error.message}\n`);
	process.exitCode = 2;
}
