import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PKG_DIR = join(ROOT, "dist", "npm-package");
const TSC_BIN = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const WINDOWS = process.platform === "win32";
const NPM_CLI = process.env["npm_execpath"] || (WINDOWS
	? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
	: undefined);
const NPM_CMD = NPM_CLI ? process.execPath : "npm";
const NPM_PREFIX_ARGS = NPM_CLI ? [NPM_CLI] : [];
const LOCAL_NPM_ENV: NodeJS.ProcessEnv = {
	...process.env,
	HTTP_PROXY: "",
	HTTPS_PROXY: "",
	http_proxy: "",
	https_proxy: "",
	NO_PROXY: "127.0.0.1,localhost",
	no_proxy: "127.0.0.1,localhost",
	npm_config_proxy: "",
	npm_config_https_proxy: "",
	npm_config_fetch_retries: "0",
};

interface PackedTarball {
	readonly sourceDir: string;
	readonly filename: string;
	readonly tarballPath: string;
}

function collectDeclFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectDeclFiles(full));
		else if (entry.name.endsWith(".d.mts") || entry.name.endsWith(".d.ts")) out.push(full);
	}
	return out;
}

function packTarball(sourceDir: string, packDir: string): PackedTarball {
	const raw = execFileSync(NPM_CMD, [...NPM_PREFIX_ARGS, "pack", "--json", "--pack-destination", packDir], {
		cwd: sourceDir,
		encoding: "utf8",
	});
	const parsed = JSON.parse(raw) as ReadonlyArray<{ readonly filename: string }>;
	const filename = parsed[0]?.filename;
	assert.ok(filename, `npm pack returned no filename for ${sourceDir}`);
	const tarballPath = join(packDir, filename);
	assert.ok(existsSync(tarballPath), `Missing tarball ${tarballPath}`);
	return { sourceDir, filename, tarballPath };
}

async function runNpmInstall(args: readonly string[], cwd: string): Promise<void> {
	await execFileAsync(NPM_CMD, [...NPM_PREFIX_ARGS, "install", ...args], {
		cwd,
		env: LOCAL_NPM_ENV,
		maxBuffer: 8 * 1024 * 1024,
		timeout: 60_000,
	});
}

async function startLocalRegistry(entries: readonly PackedTarball[]) {
	const byName = new Map<string, { readonly manifest: Record<string, unknown>; readonly shasum: string; readonly integrity: string; readonly filename: string }>();
	const byFile = new Map<string, Buffer>();
	for (const entry of entries) {
		const bytes = readFileSync(entry.tarballPath);
		const shasum = createHash("sha1").update(bytes).digest("hex");
		const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
		const manifest = JSON.parse(readFileSync(join(entry.sourceDir, "package.json"), "utf8")) as Record<string, unknown>;
		const name = String(manifest["name"]);
		byFile.set(entry.filename, bytes);
		byName.set(name, { manifest, shasum, integrity, filename: entry.filename });
	}
	let port = 0;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
		if (url.pathname.startsWith("/-/")) {
			const bytes = byFile.get(decodeURIComponent(url.pathname.slice(3)));
			if (!bytes) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "Not found" }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength) });
			res.end(req.method === "HEAD" ? undefined : bytes);
			return;
		}
		const item = byName.get(decodeURIComponent(url.pathname.slice(1)));
		if (!item) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Not found" }));
			return;
		}
		const name = String(item.manifest["name"]);
		const version = String(item.manifest["version"]);
		const body = Buffer.from(
			JSON.stringify({
				_id: name,
				name,
				"dist-tags": { latest: version },
				versions: {
					[version]: {
						...item.manifest,
						_id: `${name}@${version}`,
						dist: {
							shasum: item.shasum,
							integrity: item.integrity,
							tarball: `http://127.0.0.1:${port}/-/${encodeURIComponent(item.filename)}`,
						},
					},
				},
			}),
			"utf8",
		);
		res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(body.byteLength) });
		res.end(req.method === "HEAD" ? undefined : body);
	});
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectListen);
			const addr = server.address();
			assert.ok(addr && typeof addr !== "string");
			port = addr.port;
			resolveListen();
		});
	});
	return {
		url: `http://127.0.0.1:${port}`,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		},
	};
}

function runTsc(cwd: string, tsconfigPath: string): { readonly ok: boolean; readonly output: string } {
	try {
		execFileSync(process.execPath, [TSC_BIN, "-p", tsconfigPath, "--noEmit", "--pretty", "false"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, output: "" };
	} catch (error: unknown) {
		const rec = error && typeof error === "object" ? (error as { readonly stdout?: unknown; readonly stderr?: unknown }) : {};
		const stdout = typeof rec.stdout === "string" ? rec.stdout : "";
		const stderr = typeof rec.stderr === "string" ? rec.stderr : "";
		return { ok: false, output: `${stdout}\n${stderr}`.trim() };
	}
}

function ensureBuiltNpmPackage(): void {
	if (!existsSync(join(PKG_DIR, "package.json")) || !existsSync(join(PKG_DIR, "dist", "index.d.mts"))) {
		execFileSync(process.execPath, [join(ROOT, "scripts", "build-npm-package.mjs")], {
			cwd: ROOT,
			encoding: "utf8",
		});
	}
}

test("built npm package ships explicit ESM .d.mts manifest, optional @types/node peer metadata, zero workspace leaks, and matching runtime exports", async () => {
	ensureBuiltNpmPackage();
	const manifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
		readonly type?: string;
		readonly main?: string;
		readonly types?: string;
		readonly dependencies?: Record<string, string>;
		readonly optionalDependencies?: Record<string, string>;
		readonly peerDependencies?: Record<string, string>;
		readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
		readonly bin?: Record<string, string>;
		readonly engines?: { readonly node?: string };
		readonly exports?: Record<string, Record<string, string>>;
	};
	const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
		readonly engines?: { readonly node?: string };
	};
	assert.equal(manifest.type, "module");
	assert.equal(manifest.main, "./dist/index.mjs");
	assert.equal(manifest.types, "./dist/index.d.mts");
	assert.equal(manifest.dependencies, undefined);
	assert.equal(manifest.engines?.node, rootPkg.engines?.node);
	assert.deepEqual(manifest.bin, { freehandts: "dist/bin.mjs", fht: "dist/bin.mjs" });
	assert.deepEqual(manifest.exports, {
		".": { types: "./dist/index.d.mts", import: "./dist/index.mjs" },
		"./cli": { import: "./dist/bin.mjs" },
	});
	assert.equal(typeof manifest.optionalDependencies?.["@lydell/node-pty"], "string");
	assert.deepEqual(manifest.peerDependencies, { "@types/node": ">=22.0.0" });
	assert.deepEqual(manifest.peerDependenciesMeta, { "@types/node": { optional: true } });

	const declFiles = collectDeclFiles(join(PKG_DIR, "dist"));
	assert.ok(declFiles.length >= 2, "Expected generated .d.mts declaration graph");
	for (const file of declFiles) {
		const text = readFileSync(file, "utf8");
		assert.equal(text.includes("@freehandts/"), false, `Workspace package leak in ${file}`);
		assert.equal(text.includes("sourceMappingURL="), false, `sourceMappingURL leak in ${file}`);
	}

	const runtimeMod = (await import(pathToFileURL(join(PKG_DIR, "dist", "index.mjs")).href)) as Record<string, unknown>;
	assert.deepEqual(Object.keys(runtimeMod).sort(), [
		"FreehandSession",
		"HistoryActionError",
		"SESSION_PROTOCOL_VERSION",
		"SnapshotConflict",
		"SnapshotError",
		"SnapshotStalePreviewError",
		"TryAgainSendError",
		"askedMessages",
		"computeCutPoint",
		"extractInlineImagesFromUserItem",
		"formatSharedShellOutput",
		"isRewindMode",
		"listStoredImages",
		"normalizeUserSelectionText",
		"observationOwner",
		"observeSession",
		"parseRpcCommand",
		"readMessageRecords",
		"readStoredPicture",
		"readStoredPictures",
		"readTranscriptSha",
		"runJsonlRpcServer",
		"saidItem",
		"stripLeadingContext",
		"userItemText",
	]);
});

test("ordinary outside-workspace npm consumer preserves JS-only --omit=optional install and passes documented TS strict NodeNext checks", async (t: TestContext) => {
	ensureBuiltNpmPackage();
	const stage = mkdtempSync(join(tmpdir(), "freehand-sdk-consumer-"));
	t.after(() => rmSync(stage, { recursive: true, force: true }));

	const packDir = join(stage, "pack");
	const jsDir = join(stage, "js-consumer");
	const jsCache = join(stage, "js-cache");
	const tsDir = join(stage, "ts-consumer");
	const tsCache = join(stage, "ts-cache");
	for (const d of [packDir, jsDir, jsCache, tsDir, tsCache]) mkdirSync(d, { recursive: true });

	const pkgManifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as { readonly version: string };
	const mainPack = packTarball(PKG_DIR, packDir);

	// 1. Pure JS-only offline --omit=optional install (no @types/node, no @lydell/node-pty).
	writeFileSync(join(jsDir, "package.json"), '{"name":"js-consumer","private":true,"type":"module"}\n', "utf8");
	await runNpmInstall(["--offline", "--omit=optional", "--cache", jsCache, "--no-audit", "--no-fund", mainPack.tarballPath], jsDir);
	assert.equal(existsSync(join(jsDir, "node_modules", "@lydell")), false);
	assert.equal(existsSync(join(jsDir, "node_modules", "@types")), false);
	assert.equal(existsSync(join(jsDir, "node_modules", "@freehandts")), false);
	const jsOut = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			'import { FreehandSession, observeSession, runJsonlRpcServer } from "freehandts"; console.log(typeof FreehandSession, typeof observeSession, typeof runJsonlRpcServer);',
		],
		{ cwd: jsDir, encoding: "utf8" },
	).trim();
	assert.equal(jsOut, "function function function");

	// 2. Documented TypeScript consumer install via ordinary npm install from a local loopback registry
	// (no copying or symlinking workspace node_modules into the consumer).
	const typesNodeDir = join(ROOT, "node_modules", "@types", "node");
	const typesNodePkg = JSON.parse(readFileSync(join(typesNodeDir, "package.json"), "utf8")) as { readonly version: string };
	const entries: PackedTarball[] = [mainPack, packTarball(typesNodeDir, packDir)];
	const undiciDir = join(ROOT, "node_modules", "undici-types");
	if (existsSync(join(undiciDir, "package.json"))) {
		entries.push(packTarball(undiciDir, packDir));
	}

	writeFileSync(join(tsDir, "package.json"), '{"name":"ts-consumer","private":true,"type":"module"}\n', "utf8");
	const registry = await startLocalRegistry(entries);
	try {
		await runNpmInstall(
			["--omit=optional", "--registry", registry.url, "--cache", tsCache, "--no-audit", "--no-fund", `freehandts@${pkgManifest.version}`],
			tsDir,
		);
		await runNpmInstall(
			["--save-dev", "--registry", registry.url, "--cache", tsCache, "--no-audit", "--no-fund", `@types/node@${typesNodePkg.version}`],
			tsDir,
		);
	} finally {
		await registry.close();
	}
	assert.equal(existsSync(join(tsDir, "node_modules", "@freehandts")), false);
	assert.equal(existsSync(join(tsDir, "node_modules", "@lydell")), false);
	assert.equal(existsSync(join(tsDir, "node_modules", "@types", "node", "package.json")), true);

	writeFileSync(
		join(tsDir, "positive.ts"),
		[
			'import { PassThrough } from "node:stream";',
			"import {",
			"\tFreehandSession,",
			"\tobservationOwner,",
			"\tobserveSession,",
			"\tparseRpcCommand,",
			"\trunJsonlRpcServer,",
			"\tSESSION_PROTOCOL_VERSION,",
			"\ttype ObservationCursor,",
			"\ttype ObservationFrame,",
			"\ttype OpenSessionOptions,",
			"\ttype SessionStatusSnapshot,",
			"\ttype TurnResult,",
			'} from "freehandts";',
			"",
			"const opts: OpenSessionOptions = { surface: \"headless\", sandbox: { mode: \"host\", allowNetwork: false }, hooks: false };",
			"const session = FreehandSession.open(opts);",
			"const snap: SessionStatusSnapshot = session.statusSnapshot();",
			"const owner = observationOwner(session.sessionDir);",
			"const cmd = parseRpcCommand({ op: \"status\", id: \"s1\" });",
			"async function run(): Promise<void> {",
			"\tconst res: TurnResult = await session.submit(\"hello\");",
			"\tconst cursor: ObservationCursor = { runId: \"00000000-0000-0000-0000-000000000000\", sequence: 1 };",
			"\tconst stream: AsyncGenerator<ObservationFrame> = observeSession(session.sessionDir, cursor, new AbortController().signal, session.homeDir, owner?.key);",
			"\tfor await (const frame of stream) { if (frame.kind === \"event\") void frame.event; }",
			"\tconst done: Promise<void> = runJsonlRpcServer(new PassThrough(), new PassThrough(), { session });",
			"\tawait done;",
			"\tvoid [snap, cmd, res, SESSION_PROTOCOL_VERSION];",
			"}",
			"void run;",
			"",
		].join("\n"),
		"utf8",
	);

	const posCfg = join(tsDir, "tsconfig.pos.json");
	writeFileSync(
		posCfg,
		`${JSON.stringify(
			{
				compilerOptions: {
					target: "ES2023",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					lib: ["ES2023"],
					strict: true,
					noUncheckedIndexedAccess: true,
					exactOptionalPropertyTypes: true,
					verbatimModuleSyntax: true,
					skipLibCheck: false,
					noEmit: true,
				},
				files: ["positive.ts"],
			},
			null,
			"\t",
		)}\n`,
		"utf8",
	);
	const posRes = runTsc(tsDir, posCfg);
	assert.equal(posRes.ok, true, `Positive outside-workspace typecheck failed:\n${posRes.output}`);

	const negativeCases: ReadonlyArray<{ readonly name: string; readonly source: string; readonly expected: RegExp }> = [
		{
			name: "rpc-wrong-arg-types",
			source: 'import { runJsonlRpcServer } from "freehandts";\nvoid runJsonlRpcServer("bad", "bad");\n',
			expected: /TS2345/,
		},
		{
			name: "rpc-old-single-options-object",
			source: 'import { FreehandSession, runJsonlRpcServer } from "freehandts";\nvoid runJsonlRpcServer({ session: FreehandSession.open() });\n',
			expected: /TS2554|TS2345/,
		},
		{
			name: "rpc-return-is-void-not-number",
			source: 'import { PassThrough } from "node:stream";\nimport { runJsonlRpcServer } from "freehandts";\nasync function f() { const n: number = await runJsonlRpcServer(new PassThrough(), new PassThrough()); return n; }\nvoid f;\n',
			expected: /TS2322/,
		},
		{
			name: "observe-old-options-object",
			source: 'import { observeSession } from "freehandts";\nvoid observeSession("/tmp", { cursor: { runId: "a", sequence: 0 } });\n',
			expected: /TS2353|TS2345/,
		},
		{
			name: "open-invalid-sandbox-mode",
			source: 'import { FreehandSession } from "freehandts";\nvoid FreehandSession.open({ sandbox: "container" });\n',
			expected: /TS2322/,
		},
	];

	for (const neg of negativeCases) {
		const file = `neg-${neg.name}.ts`;
		const cfg = join(tsDir, `tsconfig.${neg.name}.json`);
		writeFileSync(join(tsDir, file), neg.source, "utf8");
		writeFileSync(
			cfg,
			`${JSON.stringify(
				{
					compilerOptions: {
						target: "ES2023",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						lib: ["ES2023"],
						strict: true,
						skipLibCheck: false,
						noEmit: true,
					},
					files: [file],
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
		const res = runTsc(tsDir, cfg);
		assert.equal(res.ok, false, `Expected negative check ${neg.name} to fail`);
		assert.match(res.output, neg.expected, `Unexpected diagnostic for ${neg.name}:\n${res.output}`);
	}
});
