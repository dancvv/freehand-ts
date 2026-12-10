#!/usr/bin/env node
import { isMainThread } from "node:worker_threads";
import { SandboxUnavailableError } from "@freehandts/host";
import { runCli } from "./cli.js";

if (isMainThread) {
	try {
		process.exitCode = await runCli(process.argv.slice(2));
	} catch (error) {
		if (!(error instanceof SandboxUnavailableError)) throw error;
		process.stderr.write(`${error.message}\n`);
		process.exitCode = 2;
	}
}
