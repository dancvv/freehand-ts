import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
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
const cliBin = join(ROOT, "packages/cli/dist/bin.js");
if (existsSync(cliBin)) {
	chmodSync(cliBin, 0o755);
}
