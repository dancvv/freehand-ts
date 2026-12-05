import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(join(ROOT, "dist"), { recursive: true });
const outfile = join(ROOT, "dist/freehandts-runtime.mjs");
const notices = ["LICENSE", "packages/core/THIRD_PARTY_NOTICES.md"]
	.map((file) => readFileSync(join(ROOT, file), "utf8").trim())
	.join("\n\n");

await build({
	entryPoints: [join(ROOT, "packages/core/dist/container-entry.js")],
	bundle: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outfile,
	banner: {
		js: `#!/usr/bin/env node\n/*!\n${notices}\n*/`,
	},
});

chmodSync(outfile, 0o755);
const cliBin = join(ROOT, "packages/cli/dist/bin.js");
if (existsSync(cliBin)) {
	chmodSync(cliBin, 0o755);
}
