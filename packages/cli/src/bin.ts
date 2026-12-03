#!/usr/bin/env node
import { CLI_PACKAGE_VERSION } from "./index.js";

if (process.argv.includes("--version")) {
	process.stdout.write(`${CLI_PACKAGE_VERSION}\n`);
}
