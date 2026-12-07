import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PKG_DIR = join(ROOT, "dist", "npm-package");
const TSC_BIN = join(ROOT, "node_modules", "typescript", "bin", "tsc");

function collectDeclFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectDeclFiles(full));
		else if (entry.name.endsWith(".d.mts") || entry.name.endsWith(".d.ts")) out.push(full);
	}
	return out;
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

function stageConsumerProject(t: TestContext): string {
	ensureBuiltNpmPackage();
	const dir = mkdtempSync(join(tmpdir(), "freehand-sdk-types-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const nm = join(dir, "node_modules");
	mkdirSync(join(nm, "@types"), { recursive: true });
	cpSync(PKG_DIR, join(nm, "freehandts"), { recursive: true });
	cpSync(join(ROOT, "node_modules", "@types", "node"), join(nm, "@types", "node"), { recursive: true });
	const undiciTypes = join(ROOT, "node_modules", "undici-types");
	if (existsSync(undiciTypes)) {
		cpSync(undiciTypes, join(nm, "undici-types"), { recursive: true });
	}
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify({ name: "sdk-consumer-check", private: true, type: "module" }, null, "\t")}\n`,
		"utf8",
	);
	return dir;
}

test("built npm package ships explicit ESM .d.mts manifest, zero workspace leaks, and matching runtime exports", async () => {
	ensureBuiltNpmPackage();
	const manifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
		readonly type?: string;
		readonly main?: string;
		readonly types?: string;
		readonly dependencies?: Record<string, string>;
		readonly optionalDependencies?: Record<string, string>;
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

test("packed ESM declarations pass strict NodeNext (skipLibCheck: false) outside workspace and reject invalid API usage", (t) => {
	const dir = stageConsumerProject(t);

	const positivePath = join(dir, "positive.ts");
	writeFileSync(
		positivePath,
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

	const posCfg = join(dir, "tsconfig.pos.json");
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
	const posRes = runTsc(dir, posCfg);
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
		const cfg = join(dir, `tsconfig.${neg.name}.json`);
		writeFileSync(join(dir, file), neg.source, "utf8");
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
		const res = runTsc(dir, cfg);
		assert.equal(res.ok, false, `Expected negative check ${neg.name} to fail`);
		assert.match(res.output, neg.expected, `Unexpected diagnostic for ${neg.name}:\n${res.output}`);
	}
});
