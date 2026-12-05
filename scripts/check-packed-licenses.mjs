import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const license = readFileSync(join(root, "LICENSE"), "utf8");
const notice = readFileSync(join(root, "packages/core/THIRD_PARTY_NOTICES.md"), "utf8");
const bundle = readFileSync(join(root, "dist/freehandts-runtime.mjs"), "utf8");
for (const text of [license, notice]) assert.ok(bundle.includes(text.trim()), "Missing runtime license");

const dest = mkdtempSync(join(tmpdir(), "freehandts-npm-licenses-"));
try {
	const args = ["pack", "--workspaces", "--json", "--pack-destination", dest];
	const npmCli = process.env.npm_execpath || (process.platform === "win32"
		? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js") : undefined);
	const output = execFileSync(npmCli ? process.execPath : "npm", npmCli ? [npmCli, ...args] : args, {
		cwd: root, encoding: "utf8",
	});
	const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
	for (const { filename, name } of JSON.parse(output)) {
		const extract = (file) => execFileSync(tar, ["-xOf", join(dest, filename), `package/${file}`], { encoding: "utf8" });
		const manifest = JSON.parse(extract("package.json"));
		assert.equal(manifest.license, "MIT", name);
		if (!manifest.private) assert.ok(extract(manifest.main.replace(/^\.\//, "")).length, name);
		assert.equal(extract("LICENSE"), license, name);
		if (name === "@freehandts/core") assert.equal(extract("THIRD_PARTY_NOTICES.md"), notice, name);
		console.log(`${filename}: verified`);
	}
} finally {
	rmSync(dest, { recursive: true, force: true });
}
