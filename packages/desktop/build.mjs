import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

await build({
	entryPoints: [here("src/preload.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["electron"],
	outfile: here("dist/preload.cjs"),
});
await build({
	entryPoints: [here("src/renderer.ts")],
	bundle: true,
	platform: "browser",
	format: "esm",
	outfile: here("dist/renderer.bundle.js"),
});
const files = ["index.html", "style.css", "message-content.css", "workbench-feature.css"];
await Promise.all([
	...files.map((name) => copyFile(here(`src/${name}`), here(`dist/${name}`))),
	copyFile(new URL("LICENSE", import.meta.resolve("marked/package.json")), here("dist/marked-LICENSE.txt")),
	copyFile(new URL("LICENSE", import.meta.resolve("@xterm/xterm/package.json")), here("dist/xterm-LICENSE.txt")),
	copyFile(new URL("LICENSE", import.meta.resolve("@xterm/addon-fit/package.json")), here("dist/xterm-addon-fit-LICENSE.txt")),
	copyFile(new URL("css/xterm.css", import.meta.resolve("@xterm/xterm/package.json")), here("dist/xterm.css")),
]);
