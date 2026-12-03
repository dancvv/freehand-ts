import { build } from "esbuild";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
mkdirSync(join(ROOT, "dist"), { recursive: true });
const outfile = join(ROOT, "dist/freehand-runtime.mjs");

await build({
	entryPoints: [join(ROOT, "packages/core/dist/container-entry.js")],
	bundle: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outfile,
	banner: {
		js: "#!/usr/bin/env node",
	},
});

chmodSync(outfile, 0o755);
