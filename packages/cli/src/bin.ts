#!/usr/bin/env node
import { isMainThread } from "node:worker_threads";
import { tryRunAcpCli } from "./acp-entry.js";

if (isMainThread) {
	const argv = process.argv.slice(2);
	const acpExit = await tryRunAcpCli(argv);
	if (acpExit !== null) {
		process.exitCode = acpExit;
	} else {
		const [{ SandboxUnavailableError }, { runCli }] = await Promise.all([
			import("@freehandts/host"),
			import("./cli.js"),
		]);
		try {
			process.exitCode = await runCli(argv);
		} catch (error) {
			if (!(error instanceof SandboxUnavailableError)) throw error;
			process.stderr.write(`${error.message}\n`);
			process.exitCode = 2;
		}
	}
}
