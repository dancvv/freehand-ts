import { build } from "esbuild";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(join(ROOT, "dist"), { recursive: true });
const outfile = join(ROOT, "dist/freehandts-runtime.mjs");
const notices = ["LICENSE", "packages/core/THIRD_PARTY_NOTICES.md"]
	.map((file) => readFileSync(join(ROOT, file), "utf8").trim())
	.join("\n\n");

const result = await build({
	metafile: true,
	write: false,
	entryPoints: [join(ROOT, "packages/core/dist/container-entry.js")],
	bundle: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outfile,
	banner: {
		js: `#!/usr/bin/env node\nimport { createRequire as bundleRequire } from "node:module"; const require = bundleRequire(import.meta.url);\n/*!\n${notices}\n*/`,
	},
});

// This file is copied into standalone containers without a node_modules directory.
const bundledLicenses = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
	const dependency = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
	if (!dependency || bundledLicenses.has(dependency)) continue;
	const files = readdirSync(join(ROOT, dependency))
		.filter((file) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(file))
		.sort();
	if (!files.length) {
		const readme = readFileSync(join(ROOT, dependency, "README.md"), "utf8");
		const marker = readme.search(/^(?:#{1,3} )?License[ \t]*$/im);
		if (marker < 0) throw new Error(`Missing license text for bundled dependency ${dependency}`);
		bundledLicenses.set(dependency, readme.slice(marker));
		continue;
	}
	bundledLicenses.set(
		dependency,
		files.map((file) => readFileSync(join(ROOT, dependency, file), "utf8")).join("\n"),
	);
}
const thirdParty = [...bundledLicenses]
	.map(([name, license]) => `${name}\n${license}`)
	.join("\n\n")
	.replaceAll("*/", "* /");
writeFileSync(outfile, `${result.outputFiles[0].text}\n/*! Bundled dependencies\n${thirdParty}\n*/\n`);
chmodSync(outfile, 0o755);
const cliBin = join(ROOT, "packages/cli/dist/bin.js");
if (existsSync(cliBin)) {
	chmodSync(cliBin, 0o755);
}
