import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "dist", "npm-package");
const DIST = join(OUT, "dist");
const WEB_OUT = join(DIST, "web");
const DESKTOP_DIST = join(ROOT, "packages", "desktop", "dist");

const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const desktopPkg = JSON.parse(readFileSync(join(ROOT, "packages", "desktop", "package.json"), "utf8"));
const version = rootPkg.version;
const nodeEngine = rootPkg.engines?.node;
if (typeof nodeEngine !== "string" || !nodeEngine) {
	throw new Error("Missing engines.node in root package.json.");
}
const ptyVersion = desktopPkg.dependencies?.["@lydell/node-pty"];
if (typeof ptyVersion !== "string" || !ptyVersion) {
	throw new Error("Missing @lydell/node-pty version in packages/desktop/package.json.");
}
const notices = ["LICENSE", "THIRD_PARTY_NOTICES.md"]
	.map((file) => readFileSync(join(ROOT, file), "utf8").trim())
	.join("\n\n");

rmSync(OUT, { recursive: true, force: true });
mkdirSync(WEB_OUT, { recursive: true });

// Bundle CLI + SDK as pure ESM with code-splitting so `fht --version` and `fht acp`
// stay fast while sharing zero-dependency runtime chunks.
await build({
	entryPoints: {
		bin: join(ROOT, "packages/cli/dist/bin.js"),
		index: join(ROOT, "packages/sdk/dist/index.js"),
	},
	bundle: true,
	splitting: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outdir: DIST,
	outExtension: { ".js": ".mjs" },
	chunkNames: "chunks/[name]-[hash]",
	external: ["node:*"],
});

// Ensure executable shebang on dist/bin.mjs (avoid duplicating if esbuild preserved it).
const binPath = join(DIST, "bin.mjs");
const rawBin = readFileSync(binPath, "utf8");
const binContent = rawBin.startsWith("#!/usr/bin/env node")
	? rawBin
	: `#!/usr/bin/env node\n${rawBin}`;
writeFileSync(binPath, binContent, "utf8");
chmodSync(binPath, 0o755);

// Bundle pure-Node local web workspace server (zero Electron required).
await build({
	entryPoints: [join(DESKTOP_DIST, "web-server.js")],
	bundle: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outfile: join(WEB_OUT, "web-server.mjs"),
	external: ["node:*", "electron", "@lydell/node-pty"],
	banner: {
		js: `/*!\n${notices.slice(0, 1200)}\n*/`,
	},
});

const webAssets = [
	"index.html",
	"renderer.bundle.js",
	"web-bridge.js",
	"style.css",
	"message-content.css",
	"session-library.css",
	"conversation-find.css",
	"workbench-feature.css",
	"git-workbench.css",
	"xterm.css",
	"app-icon.png",
	"marked-LICENSE.txt",
	"xterm-LICENSE.txt",
	"xterm-addon-fit-LICENSE.txt",
];
for (const asset of webAssets) {
	const src = join(DESKTOP_DIST, asset);
	if (!existsSync(src)) throw new Error(`Missing built web asset: ${src}. Run npm run build first.`);
	cpSync(src, join(WEB_OUT, asset));
}
const chunksDir = join(DESKTOP_DIST, "chunks");
if (existsSync(chunksDir)) {
	cpSync(chunksDir, join(WEB_OUT, "chunks"), { recursive: true });
}

// Ship concise TypeScript declarations for the SDK entrypoint.
writeFileSync(
	join(DIST, "index.d.ts"),
	[
		"export interface OpenSessionOptions {",
		"\treadonly surface?: string;",
		"\treadonly cwd?: string;",
		"\treadonly sessionDir?: string;",
		"\treadonly interactive?: boolean;",
		"\treadonly overrides?: Record<string, unknown>;",
		"\treadonly sandbox?: string | Record<string, unknown>;",
		"\treadonly homeDir?: string;",
		"\treadonly logToStderr?: boolean;",
		"\treadonly mcpCliCommand?: string;",
		"\treadonly notifySessionStart?: boolean;",
		"}",
		"export interface TurnResult {",
		"\treadonly status: string;",
		"\treadonly summary: string;",
		"}",
		"export declare class FreehandSession {",
		"\tstatic open(options?: OpenSessionOptions): FreehandSession;",
		"\treadonly sessionDir: string;",
		"\treadonly workdir: string;",
		"\tsubmitStream(text: string, images?: readonly unknown[], options?: Record<string, unknown>): AsyncGenerator<Record<string, unknown>>;",
		"\tswitchModel(model: string): Promise<void>;",
		"\tcancel(): void;",
		"}",
		"export declare function observeSession(sessionDir: string, options?: Record<string, unknown>): AsyncGenerator<Record<string, unknown>>;",
		"export declare function runJsonlRpcServer(options: Record<string, unknown>): Promise<number>;",
		"",
	].join("\n"),
	"utf8",
);

// Ship license, third-party notices, and README.
for (const doc of ["LICENSE", "THIRD_PARTY_NOTICES.md", "README.md"]) {
	cpSync(join(ROOT, doc), join(OUT, doc));
}

const manifest = {
	name: "freehandts",
	version,
	license: "MIT",
	type: "module",
	description: "TypeScript agent runtime, CLI, native ACP v1 server, and local web workspace faithful to Microsoft FreeHand.",
	keywords: [
		"ai",
		"agent",
		"acp",
		"cli",
		"coding-agent",
		"freehand",
		"freehandts",
		"llm",
		"mcp",
		"typescript",
	],
	homepage: "https://github.com/dancvv/freehand-ts",
	repository: {
		type: "git",
		url: "git+https://github.com/dancvv/freehand-ts.git",
	},
	bugs: {
		url: "https://github.com/dancvv/freehand-ts/issues",
	},
	engines: {
		node: nodeEngine,
	},
	optionalDependencies: {
		"@lydell/node-pty": ptyVersion,
	},
	bin: {
		freehandts: "dist/bin.mjs",
		fht: "dist/bin.mjs",
	},
	main: "./dist/index.mjs",
	types: "./dist/index.d.ts",
	exports: {
		".": {
			types: "./dist/index.d.ts",
			import: "./dist/index.mjs",
		},
		"./cli": {
			import: "./dist/bin.mjs",
		},
	},
	files: [
		"dist",
		"LICENSE",
		"THIRD_PARTY_NOTICES.md",
		"README.md",
	],
	publishConfig: {
		access: "public",
	},
};

writeFileSync(join(OUT, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`, "utf8");
console.log(`Built standalone npm package freehandts@${version} at ${OUT}`);
