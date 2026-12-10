import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG_DIR = join(ROOT, "dist", "npm-package");
const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const corePkg = JSON.parse(readFileSync(join(ROOT, "packages", "core", "package.json"), "utf8"));
const desktopPkg = JSON.parse(readFileSync(join(ROOT, "packages", "desktop", "package.json"), "utf8"));
const expectedVersion = rootPkg.version;
const expectedNodeEngine = rootPkg.engines.node;
const expectedPtyVersion = desktopPkg.dependencies["@lydell/node-pty"];
const expectedGoogleAuthVersion = corePkg.optionalDependencies?.["google-auth-library"];
const windows = process.platform === "win32";
const npmCli = process.env.npm_execpath || (windows
	? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
	: undefined);
const npmCmd = npmCli ? process.execPath : "npm";
const npmPrefixArgs = npmCli ? [npmCli] : [];
const localNpmEnv = {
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
const platformTarget = `${process.platform}-${process.arch}`;
const platformPkgName = `@lydell/node-pty-${platformTarget}`;
const RAW_IMPORT_LEAK_RE = /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find package|web-server\.mjs/i;

if (!existsSync(join(PKG_DIR, "package.json"))) {
	throw new Error("dist/npm-package does not exist. Run `npm run build:npm` first.");
}

function runTscCheck(cwd, tsconfigPath) {
	const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
	assert.ok(existsSync(tscBin), `Missing TypeScript compiler at ${tscBin}.`);
	try {
		execFileSync(process.execPath, [tscBin, "-p", tsconfigPath, "--noEmit", "--pretty", "false"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, output: "" };
	} catch (error) {
		const stdout = typeof error?.stdout === "string" ? error.stdout : "";
		const stderr = typeof error?.stderr === "string" ? error.stderr : "";
		return { ok: false, output: `${stdout}\n${stderr}`.trim() };
	}
}

function verifyInstalledDeclarationsAgainstRuntime(installedPkgDir, typeRootsDir, sdkRuntime) {
	const entryDts = join(installedPkgDir, "dist", "index.d.mts");
	assert.ok(existsSync(entryDts), `Missing installed ESM declaration entrypoint: ${entryDts}`);
	assert.ok(existsSync(join(installedPkgDir, "dist", "index.d.ts")), "Missing compat dist/index.d.ts re-export");

	const program = ts.createProgram([entryDts], {
		target: ts.ScriptTarget.ES2023,
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		lib: ["lib.es2023.d.ts"],
		typeRoots: [typeRootsDir],
		strict: true,
		skipLibCheck: false,
		noEmit: true,
	});
	const preEmit = ts.getPreEmitDiagnostics(program);
	assert.equal(
		preEmit.length,
		0,
		`Installed declaration program reported diagnostics:\n${preEmit.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")).join("\n")}`,
	);
	const checker = program.getTypeChecker();
	const sf = program.getSourceFile(entryDts);
	assert.ok(sf, `Missing SourceFile for ${entryDts}`);
	const modSym = checker.getSymbolAtLocation(sf);
	assert.ok(modSym, "Missing module symbol for installed index.d.mts");

	const isTypeOnlyExportSymbol = (sym) => {
		const decls = sym.declarations ?? [];
		if (decls.length === 0) return false;
		return decls.every((decl) => {
			if (ts.isExportSpecifier(decl)) {
				const exportDecl = decl.parent?.parent;
				return decl.isTypeOnly || Boolean(exportDecl && ts.isExportDeclaration(exportDecl) && exportDecl.isTypeOnly);
			}
			if (ts.isImportSpecifier(decl)) {
				const importClause = decl.parent?.parent;
				return decl.isTypeOnly || Boolean(importClause && ts.isImportClause(importClause) && importClause.isTypeOnly);
			}
			return false;
		});
	};

	const declaredValues = [];
	let sessionSym = null;
	for (const exp of checker.getExportsOfModule(modSym)) {
		if (isTypeOnlyExportSymbol(exp)) continue;
		const target = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
		if (target.flags & ts.SymbolFlags.Value) {
			declaredValues.push(exp.getName());
		}
		if (exp.getName() === "FreehandSession") {
			sessionSym = target;
		}
	}
	declaredValues.sort();
	const runtimeExports = Object.keys(sdkRuntime).sort();
	assert.deepEqual(
		declaredValues,
		runtimeExports,
		"Declared value exports in dist/index.d.mts must exactly match runtime exports in dist/index.mjs",
	);

	assert.ok(sessionSym, "Expected FreehandSession declaration symbol");
	const sessionDecl = sessionSym.declarations?.find((d) => ts.isClassDeclaration(d));
	assert.ok(sessionDecl && ts.isClassDeclaration(sessionDecl), "Expected FreehandSession class declaration");
	const declaredStaticMethods = new Set();
	const declaredInstanceMethods = new Set();
	const declaredPrivateMembers = new Set();
	for (const member of sessionDecl.members) {
		if (!member.name || !ts.isIdentifier(member.name)) continue;
		const mods = ts.getModifiers(member) ?? [];
		const isPrivate = mods.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword);
		if (isPrivate) {
			declaredPrivateMembers.add(member.name.text);
			continue;
		}
		if (!ts.isMethodDeclaration(member)) continue;
		const isStatic = mods.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
		if (isStatic) declaredStaticMethods.add(member.name.text);
		else declaredInstanceMethods.add(member.name.text);
	}
	const runtimeInstanceMethods = new Set(
		Object.getOwnPropertyNames(sdkRuntime.FreehandSession.prototype).filter(
			(name) => name !== "constructor" && typeof sdkRuntime.FreehandSession.prototype[name] === "function",
		),
	);
	const runtimeStaticMethods = new Set(
		Object.getOwnPropertyNames(sdkRuntime.FreehandSession).filter(
			(name) => !["length", "name", "prototype"].includes(name) && typeof sdkRuntime.FreehandSession[name] === "function",
		),
	);
	for (const method of declaredStaticMethods) {
		assert.equal(typeof sdkRuntime.FreehandSession[method], "function", `Declared static FreehandSession.${method} missing at runtime`);
	}
	for (const method of runtimeStaticMethods) {
		assert.ok(
			declaredStaticMethods.has(method) || declaredPrivateMembers.has(method),
			`Runtime static FreehandSession.${method} missing from declarations`,
		);
	}
	for (const method of declaredInstanceMethods) {
		assert.equal(typeof sdkRuntime.FreehandSession.prototype[method], "function", `Declared FreehandSession#${method} missing at runtime`);
	}
	for (const method of runtimeInstanceMethods) {
		assert.ok(
			declaredInstanceMethods.has(method) || declaredPrivateMembers.has(method),
			`Runtime FreehandSession#${method} missing from declarations`,
		);
	}
}

async function verifyDocumentedTypeScriptConsumer(stageRoot, packDir, mainPack, sdkRuntime) {
	const consumerDir = join(stageRoot, "typecheck-consumer");
	const consumerCache = join(stageRoot, "cache-ts-consumer");
	mkdirSync(consumerDir, { recursive: true });
	mkdirSync(consumerCache, { recursive: true });

	writeFileSync(
		join(consumerDir, "package.json"),
		JSON.stringify({ name: "freehandts-typecheck-consumer", private: true, type: "module" }, null, "\t") + "\n",
		"utf8",
	);

	// Serve packed tarballs through a local loopback npm registry so the consumer
	// installs via ordinary `npm install` without copying or symlinking workspace node_modules.
	const typesNodeDir = join(ROOT, "node_modules", "@types", "node");
	assert.ok(existsSync(join(typesNodeDir, "package.json")), `Missing ${typesNodeDir}. Run npm ci first.`);
	const typesNodeManifest = JSON.parse(readFileSync(join(typesNodeDir, "package.json"), "utf8"));
	const registryEntries = [
		{ sourceDir: PKG_DIR, ...mainPack },
		{ sourceDir: typesNodeDir, ...packTarball(typesNodeDir, packDir) },
	];
	const undiciTypesDir = join(ROOT, "node_modules", "undici-types");
	if (existsSync(join(undiciTypesDir, "package.json"))) {
		registryEntries.push({ sourceDir: undiciTypesDir, ...packTarball(undiciTypesDir, packDir) });
	}
	const tsRegistry = await startLocalRegistry(registryEntries);
	try {
		await runNpmInstall(
			["--omit=optional", "--registry", tsRegistry.url, "--cache", consumerCache, "--no-audit", "--no-fund", `freehandts@${expectedVersion}`],
			consumerDir,
		);
		await runNpmInstall(
			["--save-dev", "--registry", tsRegistry.url, "--cache", consumerCache, "--no-audit", "--no-fund", `@types/node@${typesNodeManifest.version}`],
			consumerDir,
		);
	} finally {
		await tsRegistry.close();
	}

	const consumerNodeModules = join(consumerDir, "node_modules");
	assert.equal(existsSync(join(consumerNodeModules, "@freehandts")), false, "Consumer must not have @freehandts workspace packages");
	assert.equal(existsSync(join(consumerNodeModules, "@lydell")), false, "Consumer --omit=optional install must not include @lydell");
	assert.equal(existsSync(join(consumerNodeModules, "freehandts", "dist", "index.d.mts")), true, "Consumer must install freehandts ESM declarations");
	assert.equal(existsSync(join(consumerNodeModules, "@types", "node", "package.json")), true, "Consumer must install @types/node via npm");

	verifyInstalledDeclarationsAgainstRuntime(
		join(consumerNodeModules, "freehandts"),
		join(consumerNodeModules, "@types"),
		sdkRuntime,
	);

	// Verify the exact README SDK snippet compiles cleanly under strict NodeNext.
	const readmeExampleSrc = [
		'import { FreehandSession } from "freehandts";',
		"",
		"async function readmeExample(): Promise<void> {",
		"\tconst session = FreehandSession.open({ cwd: process.cwd() });",
		'\tfor await (const event of session.submitStream("Run the unit tests and summarize failures")) {',
		'\t\tif (event.type === "text_delta") {',
		"\t\t\tprocess.stdout.write(event.delta);",
		"\t\t}",
		"\t}",
		"}",
		"void readmeExample;",
		"",
	].join("\n");
	writeFileSync(join(consumerDir, "readme-example.ts"), readmeExampleSrc, "utf8");

	const positiveSrc = [
		'import { PassThrough, type Readable, type Writable } from "node:stream";',
		"import {",
		"\tFreehandSession,",
		"\tHistoryActionError,",
		"\tSESSION_PROTOCOL_VERSION,",
		"\tTryAgainSendError,",
		"\taskedMessages,",
		"\tcomputeCutPoint,",
		"\textractInlineImagesFromUserItem,",
		"\tformatSharedShellOutput,",
		"\tisRewindMode,",
		"\tlistStoredImages,",
		"\tnormalizeUserSelectionText,",
		"\tobservationOwner,",
		"\tobserveSession,",
		"\tparseRpcCommand,",
		"\treadMessageRecords,",
		"\treadStoredPicture,",
		"\treadStoredPictures,",
		"\treadTranscriptSha,",
		"\trunJsonlRpcServer,",
		"\tsaidItem,",
		"\tstripLeadingContext,",
		"\tuserItemText,",
		"\ttype DiffScope,",
		"\ttype JsonlRpcServerOptions,",
		"\ttype ModelSwitchOptions,",
		"\ttype ObservationCursor,",
		"\ttype ObservationFrame,",
		"\ttype ObservationOwner,",
		"\ttype OpenSessionOptions,",
		"\ttype ResponseImagePart,",
		"\ttype RewindMode,",
		"\ttype RpcCommand,",
		"\ttype RpcOutboundMessage,",
		"\ttype SandboxConfig,",
		"\ttype SessionEdit,",
		"\ttype SessionEvent,",
		"\ttype SessionStatusSnapshot,",
		"\ttype TurnResult,",
		'} from "freehandts";',
		"",
		"const sandboxCfg: SandboxConfig = { mode: \"host\", allowNetwork: false };",
		"const openOpts: OpenSessionOptions = {",
		"\tsurface: \"tui\",",
		"\tcwd: \"/tmp\",",
		"\tinteractive: true,",
		"\toverrides: { model: \"gpt-6.1-sol\" },",
		"\tsandbox: sandboxCfg,",
		"\thomeDir: \"/tmp/home\",",
		"\tlogToStderr: false,",
		"\tmcpCliCommand: \"fht\",",
		"\thooks: false,",
		"\tnotifySessionStart: false,",
		"};",
		"const session: FreehandSession = FreehandSession.open(openOpts);",
		"const fresh: boolean = session.isFresh();",
		"const snapshot: SessionStatusSnapshot = session.statusSnapshot();",
		"const md: string = session.exportMarkdown();",
		"const html: string = session.exportHtml();",
		"const forked: string = session.fork();",
		"session.notifySessionStart();",
		"session.steer(\"hi\");",
		"const img: ResponseImagePart = { type: \"input_image\", image_url: \"data:image/png;base64,AA==\", detail: \"auto\" };",
		"session.queueFollowUp(\"next\", [img], \"id-1\");",
		"session.cancel();",
		"session.appendLog(\"ok\");",
		"const asked = session.askedMessages();",
		"const switchOpts: ModelSwitchOptions = { provider: \"openai-responses\", reasoningEffort: \"high\" };",
		"const diffScope: DiffScope = { kind: \"latest\" };",
		"const rewindMode: RewindMode = isRewindMode(\"both\") ? \"both\" : \"conversation\";",
		"const owner: ObservationOwner | null = observationOwner(session.sessionDir);",
		"const cmd: RpcCommand = parseRpcCommand({ op: \"ping\", id: \"1\" });",
		"const version: number = SESSION_PROTOCOL_VERSION;",
		"const shellText: string = formatSharedShellOutput(\"ls\", \"ok\", 0, { stopped: false });",
		"const said = saidItem(\"openai-responses\", \"hello\");",
		"const stripped: string = stripLeadingContext(\"<context>x</context>hi\");",
		"const norm: string = normalizeUserSelectionText(\"hi\");",
		"const sha: string = readTranscriptSha(session.sessionDir);",
		"const records = readMessageRecords(session.sessionDir);",
		"const imgs = listStoredImages(session.sessionDir);",
		"const asked2 = askedMessages(session.sessionDir);",
		"const userText = userItemText({ role: \"user\", content: \"hi\" });",
		"const inlineImgs = extractInlineImagesFromUserItem({ role: \"user\", content: [] });",
		"const cut = computeCutPoint([], null, \"hi\", 0, false);",
		"const errCheck = [HistoryActionError, TryAgainSendError, readStoredPicture, readStoredPictures];",
		"",
		"async function exerciseAsync(input: Readable, output: Writable): Promise<void> {",
		"\tconst turnResult: TurnResult = await session.submit(\"hello\", [img]);",
		"\tfor await (const ev of session.submitStream(\"hello\", [img], { onAccepted: () => {} })) {",
		"\t\tconst checked: SessionEvent = ev;",
		"\t\tif (checked.type === \"turn_result\") void checked.result.status;",
		"\t}",
		"\tfor await (const ev of session.retryReplyStream(\"fail-1\")) {",
		"\t\tvoid ev.type;",
		"\t}",
		"\tawait session.editSession((edit: SessionEdit) => {",
		"\t\tedit.setProjectInstructions(true);",
		"\t\tedit.switchModel(\"gpt-6.1-sol\", switchOpts);",
		"\t\tedit.setReasoningEffort(\"medium\");",
		"\t\tedit.addSharedShellOutput(\"pwd\", \"/tmp\", 0, { stopped: false });",
		"\t});",
		"\tawait session.setProjectInstructions(false);",
		"\tawait session.addSharedShellOutput(\"echo hi\", \"hi\", 0, { stopped: false });",
		"\tawait session.switchModel(\"gpt-6.1-sol\", switchOpts);",
		"\tawait session.undo();",
		"\tawait session.undoTurn(\"abc123\");",
		"\tawait session.diff();",
		"\tawait session.diffScope(diffScope, \"README.md\");",
		"\tawait session.rewindPreview(0, { expectedText: \"hi\" });",
		"\tawait session.rewind(0, rewindMode);",
		"\tawait session.branch(0);",
		"\tawait session.rewindForTryAgain(0);",
		"\tawait session.tryAgain(0);",
		"\tfor await (const ev of session.tryAgainStream(0)) {",
		"\t\tvoid ev.type;",
		"\t}",
		"\tconst cursor: ObservationCursor = { runId: \"00000000-0000-0000-0000-000000000000\", sequence: 0 };",
		"\tconst ac = new AbortController();",
		"\tconst stream: AsyncGenerator<ObservationFrame> = observeSession(session.sessionDir, cursor, ac.signal, session.homeDir, owner?.key);",
		"\tfor await (const frame of stream) {",
		"\t\tif (frame.kind === \"event\") void frame.event;",
		"\t}",
		"\tconst rpcOpts: JsonlRpcServerOptions = { session };",
		"\tconst rpcVoid: Promise<void> = runJsonlRpcServer(input, output, rpcOpts);",
		"\tawait rpcVoid;",
		"\tconst rpcVoid2: Promise<void> = runJsonlRpcServer(new PassThrough(), new PassThrough(), openOpts);",
		"\tawait rpcVoid2;",
		"\tconst outbound: RpcOutboundMessage = { type: \"ready\", protocolVersion: version, session: snapshot };",
		"\tvoid [fresh, md, html, forked, asked, cmd, shellText, said, stripped, norm, sha, records, imgs, asked2, userText, inlineImgs, cut, errCheck, turnResult, outbound];",
		"}",
		"void exerciseAsync;",
		"",
	].join("\n");
	writeFileSync(join(consumerDir, "positive.ts"), positiveSrc, "utf8");

	const positiveConfigs = [
		{
			name: "strict-nodenext",
			config: {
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
				files: ["positive.ts", "readme-example.ts"],
			},
		},
		{
			name: "strict-nodenext-dom",
			config: {
				compilerOptions: {
					target: "ES2023",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					lib: ["ES2023", "DOM"],
					strict: true,
					skipLibCheck: false,
					noEmit: true,
				},
				files: ["positive.ts", "readme-example.ts"],
			},
		},
		{
			name: "strict-bundler",
			config: {
				compilerOptions: {
					target: "ES2023",
					module: "ESNext",
					moduleResolution: "Bundler",
					lib: ["ES2023"],
					strict: true,
					skipLibCheck: false,
					noEmit: true,
				},
				files: ["positive.ts", "readme-example.ts"],
			},
		},
	];
	for (const { name, config } of positiveConfigs) {
		const cfgPath = join(consumerDir, `tsconfig.${name}.json`);
		writeFileSync(cfgPath, `${JSON.stringify(config, null, "\t")}\n`, "utf8");
		const res = runTscCheck(consumerDir, cfgPath);
		assert.equal(res.ok, true, `Isolated positive typecheck (${name}) failed:\n${res.output}`);
	}

	const negativeCases = [
		{
			name: "rpc-old-single-object-arg",
			code: 'import { FreehandSession, runJsonlRpcServer } from "freehandts";\nconst session = FreehandSession.open();\nvoid runJsonlRpcServer({ session });\n',
			pattern: /TS2554|TS2345/,
		},
		{
			name: "rpc-wrong-arg-types",
			code: 'import { runJsonlRpcServer } from "freehandts";\nvoid runJsonlRpcServer("not-readable", 42);\n',
			pattern: /TS2345/,
		},
		{
			name: "rpc-wrong-return-number",
			code: 'import { PassThrough } from "node:stream";\nimport { runJsonlRpcServer } from "freehandts";\nasync function bad() { const exitCode: number = await runJsonlRpcServer(new PassThrough(), new PassThrough()); return exitCode; }\nvoid bad;\n',
			pattern: /TS2322/,
		},
		{
			name: "observe-old-options-bag",
			code: 'import { observeSession } from "freehandts";\nvoid observeSession("/tmp/s", { cursor: { runId: "a", sequence: 0 } });\n',
			pattern: /TS2353|TS2345/,
		},
		{
			name: "open-invalid-surface",
			code: 'import { FreehandSession } from "freehandts";\nvoid FreehandSession.open({ surface: "invalid-surface" });\n',
			pattern: /TS2322/,
		},
		{
			name: "switch-model-invalid-effort",
			code: 'import { FreehandSession } from "freehandts";\nconst s = FreehandSession.open();\nvoid s.switchModel("gpt-6.1-sol", { reasoningEffort: "turbo" });\n',
			pattern: /TS2322/,
		},
		{
			name: "rewind-invalid-mode",
			code: 'import { FreehandSession } from "freehandts";\nconst s = FreehandSession.open();\nvoid s.rewind(0, "everything");\n',
			pattern: /TS2345/,
		},
		{
			name: "type-only-agent-as-value",
			code: 'import { Agent } from "freehandts";\nvoid new Agent();\n',
			pattern: /TS136[12]/,
		},
	];
	for (const neg of negativeCases) {
		const fileName = `negative-${neg.name}.ts`;
		const cfgName = `tsconfig.negative-${neg.name}.json`;
		writeFileSync(join(consumerDir, fileName), neg.code, "utf8");
		writeFileSync(
			join(consumerDir, cfgName),
			JSON.stringify(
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
					files: [fileName],
				},
				null,
				"\t",
			) + "\n",
			"utf8",
		);
		const res = runTscCheck(consumerDir, join(consumerDir, cfgName));
		assert.equal(res.ok, false, `Expected negative typecheck (${neg.name}) to fail, but tsc succeeded.`);
		assert.match(res.output, neg.pattern, `Negative typecheck (${neg.name}) failed with unexpected error:\n${res.output}`);
	}
}

function isInsideDir(candidate, parent) {
	const rel = relative(realpathSync(parent), realpathSync(candidate));
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function packTarball(sourceDir, packDir) {
	const raw = execFileSync(npmCmd, [...npmPrefixArgs, "pack", "--json", "--pack-destination", packDir], {
		cwd: sourceDir,
		encoding: "utf8",
	});
	const [info] = JSON.parse(raw);
	const tarballPath = join(packDir, info.filename);
	assert.ok(existsSync(tarballPath), `Missing tarball ${tarballPath}`);
	return { info, tarballPath };
}

async function runNpmInstall(args, cwd) {
	await execFileAsync(npmCmd, [...npmPrefixArgs, "install", ...args], {
		cwd,
		env: localNpmEnv,
		maxBuffer: 8 * 1024 * 1024,
		timeout: 60_000,
	});
}

async function startLocalRegistry(entries) {
	const byName = new Map();
	const byFile = new Map();
	for (const entry of entries) {
		const bytes = readFileSync(entry.tarballPath);
		const shasum = createHash("sha1").update(bytes).digest("hex");
		const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
		const fileName = entry.info.filename;
		const manifest = JSON.parse(readFileSync(join(entry.sourceDir, "package.json"), "utf8"));
		byFile.set(fileName, bytes);
		byName.set(manifest.name, { manifest, shasum, integrity, fileName });
	}
	let port = 0;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
		if (url.pathname.startsWith("/-/")) {
			const fileName = decodeURIComponent(url.pathname.slice(3));
			const bytes = byFile.get(fileName);
			if (!bytes) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: "Not found" }));
				return;
			}
			res.writeHead(200, {
				"Content-Type": "application/octet-stream",
				"Content-Length": String(bytes.byteLength),
			});
			res.end(req.method === "HEAD" ? undefined : bytes);
			return;
		}
		const pkgName = decodeURIComponent(url.pathname.slice(1));
		const item = byName.get(pkgName);
		if (!item) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "Not found" }));
			return;
		}
		const { manifest, shasum, integrity, fileName } = item;
		const packument = {
			_id: manifest.name,
			name: manifest.name,
			"dist-tags": { latest: manifest.version },
			versions: {
				[manifest.version]: {
					...manifest,
					_id: `${manifest.name}@${manifest.version}`,
					dist: {
						shasum,
						integrity,
						tarball: `http://127.0.0.1:${port}/-/${encodeURIComponent(fileName)}`,
					},
				},
			},
		};
		const body = Buffer.from(JSON.stringify(packument), "utf8");
		res.writeHead(200, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(body.byteLength),
		});
		res.end(req.method === "HEAD" ? undefined : body);
	});
	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectListen);
			port = server.address().port;
			resolveListen();
		});
	});
	return {
		url: `http://127.0.0.1:${port}`,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise((done) => server.close(done));
		},
	};
}

async function startInstalledWeb(fhtBin, workDir, env) {
	const web = spawn(fhtBin, ["web", workDir, "--no-open", "--port", "0"], {
		cwd: workDir,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let webOut = "";
	let webErr = "";
	web.stdout.setEncoding("utf8").on("data", (d) => { webOut += d; });
	web.stderr.setEncoding("utf8").on("data", (d) => { webErr += d; });

	const close = async () => {
		if (web.exitCode === null && web.signalCode === null) {
			web.kill("SIGTERM");
			const killTimer = setTimeout(() => {
				if (web.exitCode === null && web.signalCode === null) web.kill("SIGKILL");
			}, 5_000);
			await once(web, "close");
			clearTimeout(killTimer);
		}
	};

	try {
		let launchUrl = "";
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const match = /Open:\s+(http:\/\/127\.0\.0\.1:\d+\/#token=[^\s]+)/.exec(webOut);
			if (match) {
				launchUrl = match[1];
				break;
			}
			if (web.exitCode !== null) throw new Error(`fht web exited early (${web.exitCode}): ${webErr}`);
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.ok(launchUrl, `Did not see fht web fragment launch URL.\nstdout: ${webOut}\nstderr: ${webErr}`);
		const parsedLaunch = new URL(launchUrl);
		const token = new URLSearchParams(parsedLaunch.hash.slice(1)).get("token") ?? "";
		assert.ok(token.length >= 16, "Expected non-empty master token in launchUrl fragment");
		const baseUrl = parsedLaunch.origin;

		// Query ?token= must be rejected and never set a master cookie
		const queryResp = await fetch(`${baseUrl}/?token=${encodeURIComponent(token)}`, { redirect: "manual" });
		assert.equal(queryResp.status, 400, "Expected HTTP 400 for query ?token= propagation");
		assert.equal(queryResp.headers.get("set-cookie"), null, "Must never issue master auth cookie");

		// Shell HTML & static client assets load cleanly without cookies
		const pageResp = await fetch(`${baseUrl}/`, { redirect: "manual" });
		assert.equal(pageResp.status, 200);
		assert.equal(pageResp.headers.get("set-cookie"), null, "Shell HTML must not set auth cookie");
		const html = await pageResp.text();
		assert.match(html, /<title>FreeHandTS<\/title>/);
		for (const [asset, expectedType] of [
			["/renderer.bundle.js", /javascript/],
			["/web-bridge.js", /javascript/],
			["/Temml-Local.css", /text\/css/],
			["/Temml.woff2", /font\/woff2/],
		]) {
			const assetResp = await fetch(`${baseUrl}${asset}`);
			assert.equal(assetResp.status, 200, `Expected HTTP 200 for ${asset}`);
			assert.match(assetResp.headers.get("content-type") ?? "", expectedType, `Unexpected content-type for ${asset}`);
		}

		// Privileged RPC rejects unauthenticated and cookie requests, accepts Authorization: Bearer
		const unauthRpc = await fetch(`${baseUrl}/api/rpc/freehand%3Aview`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(unauthRpc.status, 401, "Expected 401 for unauthenticated RPC");
		const cookieRpc = await fetch(`${baseUrl}/api/rpc/freehand%3Aview`, {
			method: "POST",
			headers: { "Content-Type": "application/json", cookie: `freehand_web_token=${token}` },
			body: "{}",
		});
		assert.equal(cookieRpc.status, 401, "Expected 401 for cookie-only RPC");

		const rpc = async (channel, value, windowId = "web_verify_window") => {
			const resp = await fetch(`${baseUrl}/api/rpc/${encodeURIComponent(channel)}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"X-Freehand-Window-Id": windowId,
				},
				body: JSON.stringify(value === undefined ? {} : { value }),
			});
			assert.equal(resp.status, 200, `Expected HTTP 200 for RPC ${channel}`);
			return await resp.json();
		};
		const issueTicket = async (payload, windowId = "web_verify_window") => {
			const resp = await fetch(`${baseUrl}/api/ticket`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					"X-Freehand-Window-Id": windowId,
				},
				body: JSON.stringify({ windowId, ...payload }),
			});
			assert.equal(resp.status, 200, `Expected HTTP 200 for /api/ticket (${payload.scope})`);
			const body = await resp.json();
			assert.equal(body.ok, true);
			assert.ok(typeof body.ticket === "string" && body.ticket.length > 0 && body.ticket !== token);
			return body.ticket;
		};
		return { baseUrl, token, rpc, issueTicket, close };
	} catch (error) {
		await close();
		throw error;
	}
}

async function assertCleanTerminalUnavailable(web, windowId, label) {
	const cap1 = await web.rpc("freehand:terminal-capability", undefined, windowId);
	assert.equal(cap1.ok, true, `${label}: capability RPC failed: ${JSON.stringify(cap1)}`);
	assert.equal(cap1.data.available, false, `${label}: expected terminal unavailable`);
	assert.match(cap1.data.reason, /^Interactive terminal is unavailable in this installation/);
	assert.doesNotMatch(cap1.data.reason, RAW_IMPORT_LEAK_RE, `${label}: leaked raw import error: ${cap1.data.reason}`);

	const created = await web.rpc("freehand:new-session", undefined, windowId);
	assert.equal(created.ok, true, `${label}: new-session failed: ${JSON.stringify(created)}`);
	const sessionId = created.data.session.meter.sessionId;
	assert.equal(typeof sessionId, "string");

	const listed = await web.rpc("freehand:terminal-list", { sessionId }, windowId);
	assert.deepEqual(listed, { ok: true, data: [] });

	const peek = await web.rpc("freehand:terminal-attach", { sessionId, cols: 80, rows: 24, start: false }, windowId);
	assert.deepEqual(peek, { ok: true, data: null });

	const started = await web.rpc("freehand:terminal-attach", { sessionId, cols: 80, rows: 24, start: true, create: true }, windowId);
	assert.equal(started.ok, false, `${label}: expected terminal-attach start:true to fail cleanly`);
	assert.match(started.error, /^Interactive terminal is unavailable in this installation/);
	assert.doesNotMatch(started.error, RAW_IMPORT_LEAK_RE, `${label}: leaked raw import error: ${started.error}`);

	// Repeated capability check stays clean (rejected import is never stuck or crashing).
	const cap2 = await web.rpc("freehand:terminal-capability", undefined, windowId);
	assert.deepEqual(cap2, cap1);
}

function baseEnv(stageRoot, homeDir) {
	return {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		ComSpec: process.env.ComSpec,
		HOME: stageRoot,
		USERPROFILE: stageRoot,
		FREEHANDTS_HOME: homeDir,
		...(windows ? {} : { SHELL: "/bin/sh", ENV: "" }),
	};
}

const stage = mkdtempSync(join(tmpdir(), "freehandts-npm-verify-"));
assert.equal(isInsideDir(stage, ROOT), false, `Staging directory ${stage} must live outside repo ${ROOT}`);

const packDir = join(stage, "pack");
const emptyCacheDir = join(stage, "npm-cache");
const omitInstallDir = join(stage, "install-omit");
const omitHomeDir = join(stage, "home-omit");
const omitWorkDir = join(stage, "work-omit");
for (const dir of [packDir, emptyCacheDir, omitInstallDir, omitHomeDir, omitWorkDir]) {
	mkdirSync(dir, { recursive: true });
}

try {
	// 1. Pack standalone freehandts tarball and verify manifest invariants.
	const pkgManifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
	assert.equal(pkgManifest.type, "module");
	assert.equal(pkgManifest.engines?.node, expectedNodeEngine);
	assert.equal(pkgManifest.dependencies, undefined, "Published package must keep zero required dependencies");
	assert.deepEqual(pkgManifest.optionalDependencies, {
		"google-auth-library": expectedGoogleAuthVersion,
		"@lydell/node-pty": expectedPtyVersion,
	});
	assert.deepEqual(pkgManifest.peerDependencies, { "@types/node": ">=22.0.0" });
	assert.deepEqual(pkgManifest.peerDependenciesMeta, { "@types/node": { optional: true } });
	assert.deepEqual(pkgManifest.bin, { freehandts: "dist/bin.mjs", fht: "dist/bin.mjs" });
	assert.equal(pkgManifest.main, "./dist/index.mjs");
	assert.equal(pkgManifest.types, "./dist/index.d.mts");
	assert.deepEqual(pkgManifest.exports, {
		".": {
			types: "./dist/index.d.mts",
			import: "./dist/index.mjs",
		},
		"./cli": {
			import: "./dist/bin.mjs",
		},
	});

	const mainPack = packTarball(PKG_DIR, packDir);
	assert.equal(mainPack.info.name, "freehandts");
	assert.equal(mainPack.info.version, expectedVersion);
	console.log(`Packed ${mainPack.info.filename} (${(mainPack.info.size / 1024).toFixed(1)} KiB compressed, ${(mainPack.info.unpackedSize / 1024).toFixed(1)} KiB unpacked)`);

	// 2. Offline --omit=optional install into an isolated prefix outside the repo (proves zero required runtime deps).
	await runNpmInstall(
		["--offline", "--omit=optional", "--cache", emptyCacheDir, "--no-audit", "--no-fund", "--prefix", omitInstallDir, mainPack.tarballPath],
		omitInstallDir,
	);
	assert.equal(existsSync(join(omitInstallDir, "node_modules", "@lydell")), false, "Expected @lydell to be omitted with --omit=optional");
	assert.equal(existsSync(join(omitInstallDir, "node_modules", "google-auth-library")), false, "Expected google-auth-library to be omitted with --omit=optional");
	assert.equal(existsSync(join(omitInstallDir, "node_modules", "@types")), false, "Expected optional peer @types/node not to be installed automatically");
	assert.equal(existsSync(join(omitInstallDir, "node_modules", "@freehandts")), false, "Expected zero workspace @freehandts packages in installed prefix");

	const omitBinDir = join(omitInstallDir, "node_modules", ".bin");
	const fhtOmit = join(omitBinDir, windows ? "fht.cmd" : "fht");
	const freehandtsOmit = join(omitBinDir, windows ? "freehandts.cmd" : "freehandts");
	const omitEnv = baseEnv(stage, omitHomeDir);

	// 3. Verify CLI binaries & help without optional dependencies.
	for (const cmd of [fhtOmit, freehandtsOmit]) {
		assert.equal(execFileSync(cmd, ["--version"], { cwd: omitWorkDir, env: omitEnv, encoding: "utf8" }).trim(), `freehandts ${expectedVersion}`);
	}
	assert.match(execFileSync(fhtOmit, ["acp", "--help"], { cwd: omitWorkDir, env: omitEnv, encoding: "utf8" }), /Usage: fht acp/);
	console.log("Verified --omit=optional freehandts and fht binaries (--version, acp --help)");

	// 4. Verify live ACP stdio initialize + session/new + session/close without optional dependencies.
	const acp = spawn(fhtOmit, ["acp", "--sandbox", "host"], { cwd: omitWorkDir, env: omitEnv, stdio: ["pipe", "pipe", "pipe"] });
	const acpLines = createInterface({ input: acp.stdout, crlfDelay: Infinity });
	const frames = [];
	acpLines.on("line", (line) => frames.push(JSON.parse(line)));
	const waitFrame = async (pred) => {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const hit = frames.find(pred);
			if (hit) return hit;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(`Timed out waiting for ACP frame; got ${JSON.stringify(frames)}`);
	};
	acp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`);
	const initResp = await waitFrame((f) => f.id === 1);
	assert.equal(initResp.result.protocolVersion, 1);
	assert.equal(initResp.result.agentInfo.name, "freehandts");
	assert.equal(initResp.result.agentInfo.title, "FreeHandTS");
	acp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: omitWorkDir, mcpServers: [] } })}\n`);
	const newResp = await waitFrame((f) => f.id === 2);
	assert.equal(typeof newResp.result.sessionId, "string");
	acp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: newResp.result.sessionId } })}\n`);
	await waitFrame((f) => f.id === 3);
	acp.stdin.end();
	const [acpExit] = await once(acp, "close");
	assert.equal(acpExit, 0);
	console.log("Verified --omit=optional fht acp stdio server (initialize, session/new, session/close)");

	// 5. Verify ESM SDK runtime exports, live RPC stream server, declaration parity, and isolated NodeNext typechecks.
	const installedPkgDir = join(omitInstallDir, "node_modules", "freehandts");
	const sdkEntry = pathToFileURL(join(installedPkgDir, "dist", "index.mjs")).href;
	const sdk = await import(sdkEntry);
	assert.equal(typeof sdk.FreehandSession, "function");
	assert.equal(typeof sdk.observeSession, "function");
	assert.equal(typeof sdk.runJsonlRpcServer, "function");
	assert.equal(typeof sdk.parseRpcCommand, "function");
	assert.equal(typeof sdk.observationOwner, "function");
	assert.equal(sdk.SESSION_PROTOCOL_VERSION, 1);

	// Exercise public runtime entry points directly from the installed tarball.
	const sdkSession = sdk.FreehandSession.open({
		cwd: omitWorkDir,
		homeDir: omitHomeDir,
		sandbox: "host",
		hooks: false,
		notifySessionStart: false,
	});
	const sdkSnap = sdkSession.statusSnapshot();
	assert.equal(typeof sdkSnap.sessionId, "string");
	assert.equal(sdkSnap.costKnown, true);
	assert.equal(sdkSnap.costUsd, 0);
	assert.deepEqual(sdk.parseRpcCommand({ op: "ping", id: "p1" }), { op: "ping", id: "p1" });
	assert.equal(sdk.observationOwner(sdkSession.sessionDir), null);

	const rpcIn = new PassThrough();
	const rpcOut = new PassThrough();
	const rpcFrames = [];
	const rpcRl = createInterface({ input: rpcOut, crlfDelay: Infinity });
	rpcRl.on("line", (line) => {
		if (line.trim()) rpcFrames.push(JSON.parse(line));
	});
	const rpcPromise = sdk.runJsonlRpcServer(rpcIn, rpcOut, { session: sdkSession });
	rpcIn.write(`${JSON.stringify({ op: "ping", id: "verify-ping" })}\n`);
	rpcIn.write(`${JSON.stringify({ op: "status", id: "verify-status" })}\n`);
	rpcIn.end();
	const rpcReturn = await rpcPromise;
	rpcOut.end();
	rpcRl.close();
	assert.equal(rpcReturn, undefined, "runJsonlRpcServer must resolve to void");
	assert.equal(rpcFrames[0]?.type, "ready");
	assert.equal(rpcFrames[0]?.protocolVersion, sdk.SESSION_PROTOCOL_VERSION);
	assert.deepEqual(rpcFrames.find((f) => f.id === "verify-ping")?.data, { pong: true });
	assert.equal(rpcFrames.find((f) => f.id === "verify-status")?.data?.sessionId, sdkSnap.sessionId);

	// Verify ordinary JS-only ESM bare-specifier import with zero optional deps and zero @types/node.
	const jsConsumerOut = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			'import { FreehandSession, observeSession, runJsonlRpcServer, SESSION_PROTOCOL_VERSION } from "freehandts"; console.log(JSON.stringify({ ok: typeof FreehandSession === "function" && typeof observeSession === "function" && typeof runJsonlRpcServer === "function", version: SESSION_PROTOCOL_VERSION }));',
		],
		{ cwd: omitInstallDir, env: omitEnv, encoding: "utf8" },
	).trim();
	assert.deepEqual(JSON.parse(jsConsumerOut), { ok: true, version: 1 });

	await verifyDocumentedTypeScriptConsumer(stage, packDir, mainPack, sdk);
	console.log("Verified --omit=optional JS-only consumer, documented TS consumer install, declaration parity, and strict NodeNext positive/negative typechecks");

	// 6. Verify live `fht web` on --omit=optional install serves UI and reports clean unavailable PTY capability.
	const omitWeb = await startInstalledWeb(fhtOmit, omitWorkDir, omitEnv);
	try {
		await assertCleanTerminalUnavailable(omitWeb, "web_omit_verify", "omit=optional");
		console.log("Verified --omit=optional fht web (HTTP 200 assets + clean unavailable PTY capability)");
	} finally {
		await omitWeb.close();
	}

	// 7. Pack local @lydell/node-pty wrapper (+ platform package when supported) and verify via loopback npm registry.
	const ptyWrapperDir = join(ROOT, "node_modules", "@lydell", "node-pty");
	assert.ok(existsSync(join(ptyWrapperDir, "package.json")), `Missing ${ptyWrapperDir}. Run npm ci first.`);
	const wrapperManifest = JSON.parse(readFileSync(join(ptyWrapperDir, "package.json"), "utf8"));
	assert.equal(wrapperManifest.version, expectedPtyVersion);
	const wrapperPack = packTarball(ptyWrapperDir, packDir);

	// 7a. Wrapper installed without platform package (simulates unsupported platform / skipped platform prebuild).
	const wrapperOnlyDir = join(stage, "install-wrapper-only");
	const wrapperOnlyHome = join(stage, "home-wrapper-only");
	const wrapperOnlyWork = join(stage, "work-wrapper-only");
	const wrapperOnlyCache = join(stage, "cache-wrapper-only");
	for (const dir of [wrapperOnlyDir, wrapperOnlyHome, wrapperOnlyWork, wrapperOnlyCache]) {
		mkdirSync(dir, { recursive: true });
	}
	const wrapperRegistry = await startLocalRegistry([
		{ sourceDir: PKG_DIR, ...mainPack },
		{ sourceDir: ptyWrapperDir, ...wrapperPack },
	]);
	try {
		await runNpmInstall(
			["--registry", wrapperRegistry.url, "--cache", wrapperOnlyCache, "--no-audit", "--no-fund", "--prefix", wrapperOnlyDir, `freehandts@${expectedVersion}`],
			wrapperOnlyDir,
		);
	} finally {
		await wrapperRegistry.close();
	}
	assert.equal(existsSync(join(wrapperOnlyDir, "node_modules", "@lydell", "node-pty", "package.json")), true);
	assert.equal(existsSync(join(wrapperOnlyDir, "node_modules", "@lydell", `node-pty-${platformTarget}`)), false);
	const fhtWrapperOnly = join(wrapperOnlyDir, "node_modules", ".bin", windows ? "fht.cmd" : "fht");
	const wrapperOnlyWeb = await startInstalledWeb(fhtWrapperOnly, wrapperOnlyWork, baseEnv(stage, wrapperOnlyHome));
	try {
		await assertCleanTerminalUnavailable(wrapperOnlyWeb, "web_missing_plat", "missing platform prebuild");
		console.log("Verified wrapper-only fht web (missing platform prebuild fails cleanly without raw MODULE_NOT_FOUND)");
	} finally {
		await wrapperOnlyWeb.close();
	}

	// 7b. Supported platform full install WITH optional @lydell/node-pty + matching platform binary.
	const isSupportedPlatform = Boolean(wrapperManifest.optionalDependencies?.[platformPkgName]);
	const ptyPlatformDir = join(ROOT, "node_modules", "@lydell", `node-pty-${platformTarget}`);
	if (!isSupportedPlatform) {
		console.log(`Skipping live native PTY smoke on unsupported platform ${platformTarget} (not in @lydell/node-pty optionalDependencies).`);
	} else {
		assert.ok(
			existsSync(join(ptyPlatformDir, "package.json")),
			`Expected local platform PTY package at ${ptyPlatformDir} on supported platform ${platformTarget}.`,
		);
		const platformPack = packTarball(ptyPlatformDir, packDir);
		const ptyInstallDir = join(stage, "install-pty");
		const ptyHomeDir = join(stage, "home-pty");
		const ptyWorkDir = join(stage, "work-pty");
		const ptyCacheDir = join(stage, "cache-pty");
		for (const dir of [ptyInstallDir, ptyHomeDir, ptyWorkDir, ptyCacheDir]) {
			mkdirSync(dir, { recursive: true });
		}
		const fullRegistry = await startLocalRegistry([
			{ sourceDir: PKG_DIR, ...mainPack },
			{ sourceDir: ptyWrapperDir, ...wrapperPack },
			{ sourceDir: ptyPlatformDir, ...platformPack },
		]);
		try {
			await runNpmInstall(
				["--registry", fullRegistry.url, "--cache", ptyCacheDir, "--no-audit", "--no-fund", "--prefix", ptyInstallDir, `freehandts@${expectedVersion}`],
				ptyInstallDir,
			);
		} finally {
			await fullRegistry.close();
		}
		assert.equal(existsSync(join(ptyInstallDir, "node_modules", "@lydell", "node-pty", "package.json")), true);
		assert.equal(existsSync(join(ptyInstallDir, "node_modules", "@lydell", `node-pty-${platformTarget}`, "package.json")), true);

		const fhtPty = join(ptyInstallDir, "node_modules", ".bin", windows ? "fht.cmd" : "fht");
		const ptyWeb = await startInstalledWeb(fhtPty, ptyWorkDir, baseEnv(stage, ptyHomeDir));
		const sseAbort = new AbortController();
		try {
			const windowId = "web_pty_verify";
			const cap = await ptyWeb.rpc("freehand:terminal-capability", undefined, windowId);
			assert.deepEqual(cap, { ok: true, data: { available: true } });

			const sseTicket = await ptyWeb.issueTicket({ scope: "events" }, windowId);
			const sseResp = await fetch(
				`${ptyWeb.baseUrl}/api/events?windowId=${encodeURIComponent(windowId)}&ticket=${encodeURIComponent(sseTicket)}`,
				{ signal: sseAbort.signal },
			);
			assert.equal(sseResp.status, 200);
			assert.ok(sseResp.body, "Expected readable SSE stream");

			let terminalOutput = "";
			let terminalId = "";
			const sseReader = sseResp.body.getReader();
			const decoder = new TextDecoder();
			let sseBuffer = "";
			const pumpSse = (async () => {
				try {
					while (true) {
						const { value, done } = await sseReader.read();
						if (done) break;
						sseBuffer += decoder.decode(value, { stream: true });
						let sepIdx = sseBuffer.indexOf("\n\n");
						while (sepIdx >= 0) {
							const frame = sseBuffer.slice(0, sepIdx);
							sseBuffer = sseBuffer.slice(sepIdx + 2);
							for (const line of frame.split("\n")) {
								if (!line.startsWith("data: ")) continue;
								const parsed = JSON.parse(line.slice(6));
								if (parsed.channel === "freehand:terminal-event" && parsed.payload?.kind === "data") {
									if (!terminalId || parsed.payload.id === terminalId) {
										terminalOutput += parsed.payload.data;
									}
								}
							}
							sepIdx = sseBuffer.indexOf("\n\n");
						}
					}
				} catch (error) {
					if (!sseAbort.signal.aborted) throw error;
				}
			})();

			const created = await ptyWeb.rpc("freehand:new-session", undefined, windowId);
			assert.equal(created.ok, true);
			const sessionId = created.data.session.meter.sessionId;

			const attached = await ptyWeb.rpc(
				"freehand:terminal-attach",
				{ sessionId, cols: 80, rows: 24, start: true, create: true },
				windowId,
			);
			assert.equal(attached.ok, true, `Expected PTY attach to succeed: ${JSON.stringify(attached)}`);
			assert.equal(attached.data.exitCode, null);
			terminalId = attached.data.id;
			terminalOutput += attached.data.output ?? "";

			const command = windows ? "echo TARBALL_PTY_OK\r\n" : "printf 'TARBALL_%s_OK\\n' PTY\r";
			const sent = await ptyWeb.rpc("freehand:terminal-input", { sessionId, id: terminalId, data: command }, windowId);
			assert.equal(sent.ok, true, `Expected terminal-input to succeed: ${JSON.stringify(sent)}`);

			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline && !terminalOutput.includes("TARBALL_PTY_OK")) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.ok(
				terminalOutput.includes("TARBALL_PTY_OK"),
				`Timed out waiting for TARBALL_PTY_OK in SSE PTY output; got: ${JSON.stringify(terminalOutput.slice(-400))}`,
			);

			const closed = await ptyWeb.rpc("freehand:terminal-close", { sessionId, id: terminalId }, windowId);
			assert.equal(closed.ok, true);
			sseAbort.abort();
			await pumpSse;
			console.log(`Verified staged optional PTY install on ${platformTarget} (fht web keystroke -> TARBALL_PTY_OK)`);
		} finally {
			sseAbort.abort();
			await ptyWeb.close();
		}
	}
} finally {
	rmSync(stage, { recursive: true, force: true });
}
