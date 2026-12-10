import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

await rm(here("dist/chunks"), { recursive: true, force: true });

await build({
	entryPoints: [here("src/preload.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["electron"],
	outfile: here("dist/preload.cjs"),
});
await build({
	entryPoints: [here("src/web-bridge.ts")],
	bundle: true,
	platform: "browser",
	format: "iife",
	outfile: here("dist/web-bridge.js"),
});
await build({
	entryPoints: { "renderer.bundle": here("src/renderer.ts") },
	bundle: true,
	splitting: true,
	platform: "browser",
	format: "esm",
	outdir: here("dist"),
	chunkNames: "chunks/[name]-[hash]",
});
const files = ["message-content.css", "workbench-feature.css", "git-workbench.css", "session-library.css", "conversation-find.css"];
const [template, manifest, license, notices] = await Promise.all([
	readFile(here("src/index.html"), "utf8"),
	readFile(here("package.json"), "utf8"),
	readFile(here("../../LICENSE"), "utf8"),
	readFile(here("../../THIRD_PARTY_NOTICES.md"), "utf8"),
]);
const about = { VERSION: JSON.parse(manifest).version, LICENSE: license, NOTICES: notices };
// Notices are verbatim text in a <pre>, including when they contain HTML or entity references.
const html = template.replace(/\{\{(VERSION|LICENSE|NOTICES)\}\}/g, (_, key) =>
	about[key].replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
await Promise.all([
	writeFile(here("dist/index.html"), html),
	build({ entryPoints: [here("src/style.css")], bundle: true, loader: { ".png": "dataurl" }, outfile: here("dist/style.css") }),
	copyFile(here("assets/app-icon.png"), here("dist/app-icon.png")),
	...files.map((name) => copyFile(here(`src/${name}`), here(`dist/${name}`))),
	copyFile(new URL("LICENSE", import.meta.resolve("marked/package.json")), here("dist/marked-LICENSE.txt")),
	copyFile(new URL("LICENSE", import.meta.resolve("temml/package.json")), here("dist/temml-LICENSE.txt")),
	copyFile(new URL("dist/Temml-Local.css", import.meta.resolve("temml/package.json")), here("dist/Temml-Local.css")),
	copyFile(new URL("dist/Temml.woff2", import.meta.resolve("temml/package.json")), here("dist/Temml.woff2")),
	copyFile(new URL("LICENSE", import.meta.resolve("@xterm/xterm/package.json")), here("dist/xterm-LICENSE.txt")),
	copyFile(new URL("LICENSE", import.meta.resolve("@xterm/addon-fit/package.json")), here("dist/xterm-addon-fit-LICENSE.txt")),
	copyFile(new URL("css/xterm.css", import.meta.resolve("@xterm/xterm/package.json")), here("dist/xterm.css")),
]);
