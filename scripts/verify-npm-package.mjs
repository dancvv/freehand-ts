import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG_DIR = join(ROOT, "dist", "npm-package");
const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const desktopPkg = JSON.parse(readFileSync(join(ROOT, "packages", "desktop", "package.json"), "utf8"));
const expectedVersion = rootPkg.version;
const expectedNodeEngine = rootPkg.engines.node;
const expectedPtyVersion = desktopPkg.dependencies["@lydell/node-pty"];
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
			const match = /Open:\s+(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/.exec(webOut);
			if (match) {
				launchUrl = match[1];
				break;
			}
			if (web.exitCode !== null) throw new Error(`fht web exited early (${web.exitCode}): ${webErr}`);
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.ok(launchUrl, `Did not see fht web launch URL.\nstdout: ${webOut}\nstderr: ${webErr}`);
		const pageResp = await fetch(launchUrl, { redirect: "manual" });
		const setCookie = pageResp.headers.get("set-cookie");
		const cookie = setCookie ? setCookie.split(";")[0] : "";
		assert.ok(cookie, "Expected auth cookie from fht web launchUrl");
		const authedPage = pageResp.status === 302 && pageResp.headers.get("location")
			? await fetch(new URL(pageResp.headers.get("location"), launchUrl), { headers: { cookie } })
			: pageResp;
		assert.equal(authedPage.status, 200);
		const html = await authedPage.text();
		assert.match(html, /<title>FreeHandTS<\/title>/);
		const baseUrl = new URL(launchUrl).origin;
		for (const asset of ["/renderer.bundle.js", "/web-bridge.js"]) {
			const assetResp = await fetch(`${baseUrl}${asset}`, { headers: { cookie } });
			assert.equal(assetResp.status, 200, `Expected HTTP 200 for ${asset}`);
		}
		const rpc = async (channel, value, windowId = "web_verify_window") => {
			const resp = await fetch(`${baseUrl}/api/rpc/${encodeURIComponent(channel)}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					cookie,
					"X-Freehand-Window-Id": windowId,
				},
				body: JSON.stringify(value === undefined ? {} : { value }),
			});
			assert.equal(resp.status, 200, `Expected HTTP 200 for RPC ${channel}`);
			return await resp.json();
		};
		return { baseUrl, cookie, rpc, close };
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
	assert.equal(pkgManifest.engines?.node, expectedNodeEngine);
	assert.equal(pkgManifest.dependencies, undefined, "Published package must keep zero required dependencies");
	assert.deepEqual(pkgManifest.optionalDependencies, { "@lydell/node-pty": expectedPtyVersion });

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

	// 5. Verify ESM SDK import from installed --omit=optional package.
	const sdkEntry = pathToFileURL(join(omitInstallDir, "node_modules", "freehandts", "dist", "index.mjs")).href;
	const sdk = await import(sdkEntry);
	assert.equal(typeof sdk.FreehandSession, "function");
	assert.equal(typeof sdk.observeSession, "function");
	assert.equal(typeof sdk.runJsonlRpcServer, "function");
	console.log("Verified --omit=optional ESM SDK exports (FreehandSession, observeSession, runJsonlRpcServer)");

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

			const sseResp = await fetch(`${ptyWeb.baseUrl}/api/events?windowId=${encodeURIComponent(windowId)}`, {
				headers: { cookie: ptyWeb.cookie },
				signal: sseAbort.signal,
			});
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
