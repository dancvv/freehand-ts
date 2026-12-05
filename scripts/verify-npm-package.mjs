import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG_DIR = join(ROOT, "dist", "npm-package");
const expectedVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";

if (!existsSync(join(PKG_DIR, "package.json"))) {
	throw new Error("dist/npm-package does not exist. Run `npm run build:npm` first.");
}

const stage = mkdtempSync(join(tmpdir(), "freehandts-npm-verify-"));
const packDir = join(stage, "pack");
const installDir = join(stage, "install");
const homeDir = join(stage, "home");
const workDir = join(stage, "work");
mkdirSync(packDir, { recursive: true });
mkdirSync(installDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });
mkdirSync(workDir, { recursive: true });

try {
	// 1. Pack tarball.
	const packRaw = execFileSync(npmBin, ["pack", "--json", "--pack-destination", packDir], {
		cwd: PKG_DIR,
		encoding: "utf8",
	});
	const [packInfo] = JSON.parse(packRaw);
	assert.equal(packInfo.name, "freehandts");
	assert.equal(packInfo.version, expectedVersion);
	const tarball = join(packDir, packInfo.filename);
	assert.ok(existsSync(tarball), `Missing tarball ${tarball}`);
	console.log(`Packed ${packInfo.filename} (${(packInfo.size / 1024).toFixed(1)} KiB compressed, ${(packInfo.unpackedSize / 1024).toFixed(1)} KiB unpacked)`);

	// 2. Install offline into an isolated prefix (proves zero runtime dependencies).
	execFileSync(npmBin, ["install", "--offline", "--no-audit", "--no-fund", "--prefix", installDir, tarball], {
		cwd: installDir,
		stdio: "pipe",
	});

	const binDir = join(installDir, "node_modules", ".bin");
	const fht = join(binDir, process.platform === "win32" ? "fht.cmd" : "fht");
	const freehandts = join(binDir, process.platform === "win32" ? "freehandts.cmd" : "freehandts");
	const env = {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		HOME: stage,
		USERPROFILE: stage,
		FREEHANDTS_HOME: homeDir,
	};

	// 3. Verify CLI binaries & help.
	for (const cmd of [fht, freehandts]) {
		assert.equal(execFileSync(cmd, ["--version"], { cwd: workDir, env, encoding: "utf8" }).trim(), `freehandts ${expectedVersion}`);
	}
	assert.match(execFileSync(fht, ["acp", "--help"], { cwd: workDir, env, encoding: "utf8" }), /Usage: fht acp/);
	console.log("Verified installed freehandts and fht binaries (--version, acp --help)");

	// 4. Verify live ACP stdio initialize + session/new + session/close.
	const acp = spawn(fht, ["acp", "--sandbox", "host"], { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe"] });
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
	acp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: workDir, mcpServers: [] } })}\n`);
	const newResp = await waitFrame((f) => f.id === 2);
	assert.equal(typeof newResp.result.sessionId, "string");
	acp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: newResp.result.sessionId } })}\n`);
	await waitFrame((f) => f.id === 3);
	acp.stdin.end();
	const [acpExit] = await once(acp, "close");
	assert.equal(acpExit, 0);
	console.log("Verified installed fht acp stdio server (initialize, session/new, session/close)");

	// 5. Verify live `fht web --no-open --port 0` serves HTML + JS bundle without Electron.
	const web = spawn(fht, ["web", workDir, "--no-open", "--port", "0"], { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] });
	let webOut = "";
	let webErr = "";
	web.stdout.setEncoding("utf8").on("data", (d) => { webOut += d; });
	web.stderr.setEncoding("utf8").on("data", (d) => { webErr += d; });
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
		const authedPage = pageResp.status === 302 && pageResp.headers.get("location")
			? await fetch(new URL(pageResp.headers.get("location"), launchUrl), { headers: cookie ? { cookie } : {} })
			: pageResp;
		assert.equal(authedPage.status, 200);
		const html = await authedPage.text();
		assert.match(html, /<title>FreeHandTS<\/title>/);
		const baseUrl = new URL(launchUrl).origin;
		const jsResp = await fetch(`${baseUrl}/renderer.bundle.js`, { headers: cookie ? { cookie } : {} });
		assert.equal(jsResp.status, 200);
		console.log("Verified installed fht web local browser workspace (HTTP 200 HTML + JS bundle)");
	} finally {
		web.kill("SIGTERM");
		await once(web, "close");
	}

	// 6. Verify ESM SDK import from installed package.
	const sdkEntry = pathToFileURL(join(installDir, "node_modules", "freehandts", "dist", "index.mjs")).href;
	const sdk = await import(sdkEntry);
	assert.equal(typeof sdk.FreehandSession, "function");
	assert.equal(typeof sdk.observeSession, "function");
	assert.equal(typeof sdk.runJsonlRpcServer, "function");
	console.log("Verified installed ESM SDK exports (FreehandSession, observeSession, runJsonlRpcServer)");
} finally {
	rmSync(stage, { recursive: true, force: true });
}
