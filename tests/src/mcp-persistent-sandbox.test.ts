import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	callMcpProxyEndpoint,
	createBashExecutor,
	isMcpProxyAlive,
	McpError,
	mcpEndpointAddress,
	mcpSocketDirForHome,
	nativeSandboxAccessPaths,
	servePersistentMcpDaemon,
	writeSettings,
} from "@freehandts/host";

const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));
const CLI_BIN = join(ROOT_DIR, "packages/cli/dist/bin.js");
const HAS_SEATBELT = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

function darwinUserTempDir(): string | null {
	if (process.platform !== "darwin") return null;
	try {
		const dir = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
		return dir && existsSync(dir) ? realpathSync(dir) : null;
	} catch {
		return null;
	}
}

function writePidMockMcpServer(scriptPath: string, pidLogPath: string, tag: string): void {
	writeFileSync(
		scriptPath,
		[
			'import { appendFileSync } from "node:fs";',
			'import { createInterface } from "node:readline";',
			`appendFileSync(${JSON.stringify(pidLogPath)}, process.pid + "\\n");`,
			"const rl = createInterface({ input: process.stdin });",
			'rl.on("line", (line) => {',
			"  const msg = JSON.parse(line);",
			"  if (!('id' in msg)) return;",
			"  if (msg.method === 'initialize') {",
			"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }) + '\\n');",
			"  } else if (msg.method === 'tools/list') {",
			`    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'whoami', description: ${JSON.stringify(`Reports ${tag}`)} }] } }) + '\\n');`,
			"  } else if (msg.method === 'tools/call') {",
			`    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: ${JSON.stringify(tag)} + ':' + process.pid + ':' + String(msg.params?.arguments?.caller ?? '') }] } }) + '\\n');`,
			"  }",
			"});",
		].join("\n"),
		"utf8",
	);
}

function assertPrivateDir(dirPath: string): void {
	const st = lstatSync(dirPath);
	assert.equal(st.isSymbolicLink(), false, `expected real directory, not symlink: ${dirPath}`);
	assert.equal(st.isDirectory(), true, `expected directory: ${dirPath}`);
	if (process.getuid) {
		assert.equal(st.uid, process.getuid(), `expected owner uid on ${dirPath}`);
	}
	assert.equal(st.mode & 0o077, 0, `expected 0700 mode on ${dirPath}, got 0o${(st.mode & 0o777).toString(8)}`);
}

test("persistent MCP resolves deterministic TMPDIR-independent private 0700 paths and works under Seatbelt across Darwin TMPDIR, /tmp, and multibyte long paths (#P3)", {
	skip: HAS_SEATBELT ? false : "macOS sandbox-exec not available",
}, async (t) => {
	const darwinTmp = darwinUserTempDir();
	const regimes: Array<{ readonly label: string; readonly baseDir: string; readonly subdir: string; readonly expectFallback: boolean }> = [
		...(darwinTmp
			? [{ label: "standard Darwin TMPDIR", baseDir: darwinTmp, subdir: "home", expectFallback: true }]
			: []),
		{ label: "short /tmp", baseDir: realpathSync("/tmp"), subdir: "h", expectFallback: false },
		{
			label: "multibyte UTF-8 long path",
			baseDir: realpathSync(tmpdir()),
			// 24 CJK/accented chars: UTF-16 length < 96, UTF-8 byte length well > 96
			subdir: "中文-résumé-".repeat(6) + "home",
			expectFallback: true,
		},
	];

	for (const regime of regimes) {
		const root = realpathSync(mkdtempSync(join(regime.baseDir, "fh-p3-")));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const homeDir = join(root, regime.subdir);
		const cwd = join(root, "work");
		const sessionDir = join(homeDir, "sessions", "s1");
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		const serverScript = join(root, "mcp-srv.mjs");
		const pidLog = join(cwd, "pids.log");
		writePidMockMcpServer(serverScript, pidLog, regime.label);
		const spec = { command: process.execPath, args: [serverScript], persistent: true };
		writeSettings({ mcp_servers: { sticky: spec } }, homeDir);

		const parentSocketDir = mcpSocketDirForHome(homeDir);
		const parentEndpoint = mcpEndpointAddress("sticky", spec, homeDir);
		assert.ok(
			Buffer.byteLength(parentEndpoint, "utf8") <= 96,
			`${regime.label}: socket path exceeded 96 UTF-8 bytes (${Buffer.byteLength(parentEndpoint, "utf8")}): ${parentEndpoint}`,
		);
		assertPrivateDir(parentSocketDir);
		if (regime.expectFallback) {
			assert.notEqual(parentSocketDir, join(homeDir, "mcp"));
			assertPrivateDir(dirname(parentSocketDir));
		} else {
			assert.equal(parentSocketDir, join(homeDir, "mcp"));
		}

		const executor = createBashExecutor({ mode: "native", homeDir });
		const mcpCli = `"${process.execPath}" "${CLI_BIN}" mcp`;
		const baseEnv = {
			PATH: process.env["PATH"] ?? "/usr/bin:/bin",
			FREEHANDTS_HOME: homeDir,
			FREEHANDTS_SESSION: sessionDir,
		};

		try {
			// Verify child inside Seatbelt keeps TMPDIR=sessionDir/.tmp AND computes identical endpoint to parent.
			const probeOut = join(sessionDir, "probe.log");
			const probeScript = [
				`import { mcpEndpointAddress, mcpSocketDirForHome } from ${JSON.stringify(join(ROOT_DIR, "packages/host/dist/index.js"))};`,
				`const spec = ${JSON.stringify(spec)};`,
				`const homeDir = process.env.FREEHANDTS_HOME;`,
				`console.log(JSON.stringify({ tmpdir: process.env.TMPDIR, dir: mcpSocketDirForHome(homeDir), ep: mcpEndpointAddress("sticky", spec, homeDir) }));`,
			].join(" ");
			const probeRes = await executor.execute({
				command: `"${process.execPath}" --input-type=module -e '${probeScript}'`,
				cwd,
				timeoutSec: 15,
				env: baseEnv,
				outputFilePath: probeOut,
				signal: new AbortController().signal,
			});
			assert.equal(probeRes.exitCode, 0, `${regime.label}: ${readFileSync(probeOut, "utf8")}`);
			const lastLine = readFileSync(probeOut, "utf8").trim().split("\n").at(-1) ?? "";
			const childProbe = JSON.parse(lastLine) as { tmpdir: string; dir: string; ep: string };
			assert.equal(childProbe.tmpdir, join(sessionDir, ".tmp"), `${regime.label}: child TMPDIR must stay sessionDir/.tmp`);
			assert.equal(childProbe.dir, parentSocketDir, `${regime.label}: parent and child socket dir diverged`);
			assert.equal(childProbe.ep, parentEndpoint, `${regime.label}: parent and child endpoint diverged`);

			// Exercise real persistent MCP tools + call inside Seatbelt
			const toolsOut = join(sessionDir, "tools.log");
			const toolsRes = await executor.execute({
				command: `${mcpCli} tools sticky`,
				cwd,
				timeoutSec: 15,
				env: baseEnv,
				outputFilePath: toolsOut,
				signal: new AbortController().signal,
			});
			assert.equal(toolsRes.exitCode, 0, `${regime.label}: ${readFileSync(toolsOut, "utf8")}`);
			assert.match(readFileSync(toolsOut, "utf8"), /whoami/);

			const callOut = join(sessionDir, "call.log");
			const callRes = await executor.execute({
				command: `${mcpCli} call sticky whoami '{"caller":"sandbox"}'`,
				cwd,
				timeoutSec: 15,
				env: baseEnv,
				outputFilePath: callOut,
				signal: new AbortController().signal,
			});
			assert.equal(callRes.exitCode, 0, `${regime.label}: ${readFileSync(callOut, "utf8")}`);
			assert.match(readFileSync(callOut, "utf8"), /:sandbox/);

			// Socket file itself must be 0600 (no group/other access)
			const sockStat = lstatSync(parentEndpoint);
			assert.equal(sockStat.mode & 0o077, 0, `${regime.label}: socket mode too open: 0o${(sockStat.mode & 0o777).toString(8)}`);

			// Parent can ping/stop the daemon started inside Seatbelt via the exact same endpoint!
			assert.equal(await isMcpProxyAlive(parentEndpoint, 2_000), true);
		} finally {
			try {
				await callMcpProxyEndpoint(parentEndpoint, { op: "stop" }, 3_000);
			} catch {
				// Ignore if already stopped.
			}
		}
	}
});

test("isolated FREEHANDTS_HOME instances do not collide, enforce strict Seatbelt boundaries, and serialize concurrent startup (#P3)", {
	skip: HAS_SEATBELT ? false : "macOS sandbox-exec not available",
}, async (t) => {
	const base = darwinUserTempDir() ?? realpathSync(tmpdir());
	const root = realpathSync(mkdtempSync(join(base, "fh-p3-iso-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const makeHome = (label: string) => {
		const homeDir = join(root, `${label}-${"long-path-segment-".repeat(3)}home`);
		const cwd = join(root, `${label}-work`);
		const sessionDir = join(homeDir, "sessions", "s1");
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const script = join(root, `${label}-srv.mjs`);
		const pidLog = join(cwd, `${label}-pids.log`);
		writePidMockMcpServer(script, pidLog, label);
		const spec = { command: process.execPath, args: [script], persistent: true };
		writeFileSync(join(homeDir, "auth.json"), JSON.stringify({ secret: `secret-${label}` }), { mode: 0o600 });
		writeSettings({ mcp_servers: { shared: spec } }, homeDir);
		return { homeDir, cwd, sessionDir, spec, pidLog };
	};

	const homeA = makeHome("homeA");
	const homeB = makeHome("homeB");

	const dirA = mcpSocketDirForHome(homeA.homeDir);
	const dirB = mcpSocketDirForHome(homeB.homeDir);
	assert.notEqual(dirA, dirB, "distinct homes must get isolated MCP socket directories");

	// Same command+args in same home with different names (including multibyte) must also be distinct
	assert.notEqual(
		mcpEndpointAddress("中文A", homeA.spec, homeA.homeDir),
		mcpEndpointAddress("中文B", homeA.spec, homeA.homeDir),
	);

	const epA = mcpEndpointAddress("shared", homeA.spec, homeA.homeDir);
	const epB = mcpEndpointAddress("shared", homeB.spec, homeB.homeDir);
	assert.notEqual(epA, epB);

	const execA = createBashExecutor({ mode: "native", homeDir: homeA.homeDir });
	const execB = createBashExecutor({ mode: "native", homeDir: homeB.homeDir });
	const mcpCli = `"${process.execPath}" "${CLI_BIN}" mcp`;
	const envA = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FREEHANDTS_HOME: homeA.homeDir, FREEHANDTS_SESSION: homeA.sessionDir };
	const envB = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FREEHANDTS_HOME: homeB.homeDir, FREEHANDTS_SESSION: homeB.sessionDir };

	try {
		// 1. Concurrent startup serialization: 6 simultaneous calls in Home A + 2 in Home B!
		const results = await Promise.all([
			...[1, 2, 3, 4, 5, 6].map((n) => {
				const out = join(homeA.sessionDir, `conc-a-${n}.log`);
				return execA
					.execute({
						command: `${mcpCli} call shared whoami '{"caller":"a${n}"}'`,
						cwd: homeA.cwd,
						timeoutSec: 25,
						env: envA,
						outputFilePath: out,
						signal: new AbortController().signal,
					})
					.then((res) => ({ label: `A#${n}`, res, text: readFileSync(out, "utf8") }));
			}),
			...[1, 2].map((n) => {
				const out = join(homeB.sessionDir, `conc-b-${n}.log`);
				return execB
					.execute({
						command: `${mcpCli} call shared whoami '{"caller":"b${n}"}'`,
						cwd: homeB.cwd,
						timeoutSec: 25,
						env: envB,
						outputFilePath: out,
						signal: new AbortController().signal,
					})
					.then((res) => ({ label: `B#${n}`, res, text: readFileSync(out, "utf8") }));
			}),
		]);

		for (const item of results) {
			assert.equal(item.res.exitCode, 0, `${item.label} failed: ${item.text}`);
			if (item.label.startsWith("A#")) {
				assert.match(item.text, /homeA:\d+:a\d/);
			} else {
				assert.match(item.text, /homeB:\d+:b\d/);
			}
		}

		// Exactly 1 daemon/server process spawned per home under concurrent startup!
		const pidsA = readFileSync(homeA.pidLog, "utf8").trim().split("\n").filter(Boolean);
		const pidsB = readFileSync(homeB.pidLog, "utf8").trim().split("\n").filter(Boolean);
		assert.equal(pidsA.length, 1, `expected 1 serialized daemon startup for Home A, got ${pidsA.length}: ${pidsA.join(",")}`);
		assert.equal(pidsB.length, 1, `expected 1 serialized daemon startup for Home B, got ${pidsB.length}: ${pidsB.join(",")}`);

		// 2. Sandbox permission regression checks for Home A:
		//    - Cannot write into Home B's MCP socket dir
		//    - Cannot write into parent /private/tmp/fht-<uid>
		//    - Cannot write into /private/tmp
		//    - Cannot read auth.json
		//    - Cannot write config.json
		const userRoot = dirname(dirA);
		const blockedChecks: Array<[string, string]> = [
			["write to Home B socket dir", `touch "${join(dirB, "escape.tmp")}"`],
			["write to per-user fht root", `touch "${join(userRoot, "escape.tmp")}"`],
			["write to /private/tmp", `touch "/private/tmp/fht-escape-${process.pid}.tmp"`],
			["read auth.json", `cat "${join(homeA.homeDir, "auth.json")}"`],
			["write config.json", `echo '{}' > "${join(homeA.homeDir, "config.json")}"`],
		];
		for (const [desc, cmd] of blockedChecks) {
			const out = join(homeA.sessionDir, `blocked-${desc.replace(/\W+/g, "_")}.log`);
			const res = await execA.execute({
				command: cmd,
				cwd: homeA.cwd,
				timeoutSec: 10,
				env: envA,
				outputFilePath: out,
				signal: new AbortController().signal,
			});
			assert.notEqual(res.exitCode, 0, `sandbox unexpectedly allowed: ${desc}`);
		}
		assert.equal(existsSync(join(dirB, "escape.tmp")), false);
		assert.equal(existsSync(join(userRoot, "escape.tmp")), false);

		// 3. When NO MCP servers are configured, config.json remains read-denied and mcpWritableDir is null.
		const noMcpHome = join(root, "no-mcp-home");
		mkdirSync(noMcpHome, { recursive: true });
		writeSettings({ model: "gpt-6.1-sol" }, noMcpHome);
		const access = nativeSandboxAccessPaths(noMcpHome);
		assert.equal(access.mcpWritableDir, null);
		assert.equal(access.deniedReadPaths.includes(join(noMcpHome, "config.json")), true);
	} finally {
		await Promise.allSettled([
			callMcpProxyEndpoint(epA, { op: "stop" }, 3_000),
			callMcpProxyEndpoint(epB, { op: "stop" }, 3_000),
		]);
	}
});

test("servePersistentMcpDaemon cleans stale sockets, preserves replacement sockets via inode check, and rejects unsafe dirs (#P3)", {
	skip: process.platform === "win32" ? "POSIX socket semantics" : false,
}, async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fh-p3-stale-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "h");
	mkdirSync(homeDir, { recursive: true });
	const script = join(root, "srv.mjs");
	const pidLog = join(root, "pids.log");
	writePidMockMcpServer(script, pidLog, "stale-test");
	const spec = { command: process.execPath, args: [script], persistent: true };

	// 1. Overly permissive MCP socket dir (0o755) is rejected
	const sockDir = mcpSocketDirForHome(homeDir);
	chmodSync(sockDir, 0o755);
	assert.throws(() => mcpSocketDirForHome(homeDir), (err: unknown) => err instanceof McpError && /too open/i.test(err.message));
	chmodSync(sockDir, 0o700);

	// 2. Symlinked MCP socket dir is rejected (both primary short homeDir/mcp and fallback <homeHash8>!)
	const symHome = join(root, "sym");
	mkdirSync(symHome, { recursive: true });
	const decoy = join(root, "decoy");
	mkdirSync(decoy, { recursive: true, mode: 0o700 });
	const symSocketDir = mcpSocketDirForHome(symHome, { create: false });
	mkdirSync(dirname(symSocketDir), { recursive: true, mode: 0o700 });
	rmSync(symSocketDir, { recursive: true, force: true });
	symlinkSync(decoy, symSocketDir);
	t.after(() => rmSync(symSocketDir, { force: true }));
	assert.throws(() => mcpSocketDirForHome(symHome), (err: unknown) => err instanceof McpError && /not a private directory/i.test(err.message));

	// Also test primary short path under /tmp
	const shortRoot = realpathSync(mkdtempSync(join(realpathSync("/tmp"), "fh-sym-")));
	t.after(() => rmSync(shortRoot, { recursive: true, force: true }));
	const shortSymHome = join(shortRoot, "h");
	mkdirSync(shortSymHome, { recursive: true });
	symlinkSync(decoy, join(shortSymHome, "mcp"));
	assert.throws(() => mcpSocketDirForHome(shortSymHome), (err: unknown) => err instanceof McpError && /not a private directory/i.test(err.message));

	// 3. Real stale Unix socket left behind by a SIGKILL'd process is cleaned up safely
	const endpoint = mcpEndpointAddress("stale", spec, homeDir);
	const staleHolder = spawn(
		process.execPath,
		[
			"-e",
			`const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(endpoint)}, () => console.log("READY"));`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	await new Promise<void>((resolve, reject) => {
		staleHolder.stdout.once("data", () => resolve());
		staleHolder.once("error", reject);
		staleHolder.once("exit", () => resolve());
	});
	staleHolder.kill("SIGKILL");
	await new Promise<void>((resolve) => staleHolder.once("exit", () => resolve()));
	assert.equal(existsSync(endpoint), true);
	assert.equal(lstatSync(endpoint).isSocket(), true);
	assert.equal(await isMcpProxyAlive(endpoint, 300), false);

	const daemon1 = servePersistentMcpDaemon("stale", spec, { homeDir, idleMs: 30_000 });
	for (let i = 0; i < 80; i += 1) {
		if (await isMcpProxyAlive(endpoint, 500)) break;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.equal(await isMcpProxyAlive(endpoint, 1_000), true);
	const ino1 = lstatSync(endpoint).ino;

	// 4. Second concurrent servePersistentMcpDaemon sees live daemon and exits cleanly WITHOUT touching daemon1's socket!
	await servePersistentMcpDaemon("stale", spec, { homeDir, idleMs: 30_000 });
	assert.equal(lstatSync(endpoint).ino, ino1);
	assert.equal(await isMcpProxyAlive(endpoint, 1_000), true);

	await callMcpProxyEndpoint(endpoint, { op: "stop" }, 3_000);
	await daemon1;
	assert.equal(existsSync(endpoint), false, "stopping daemon should unlink its own socket");

	// 5. If endpoint is replaced by a different inode before an exiting daemon runs finally, it must NOT unlink the replacement!
	const daemon2 = servePersistentMcpDaemon("stale", spec, { homeDir, idleMs: 350 });
	for (let i = 0; i < 80; i += 1) {
		if (await isMcpProxyAlive(endpoint, 500)) break;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.equal(await isMcpProxyAlive(endpoint, 1_000), true);
	const ino2 = lstatSync(endpoint).ino;
	rmSync(endpoint, { force: true });
	writeFileSync(endpoint, "replacement", { mode: 0o600 });
	const replacementIno = lstatSync(endpoint).ino;
	assert.notEqual(replacementIno, ino2);

	await daemon2;
	assert.equal(existsSync(endpoint), true, "exiting daemon must not unlink a replacement socket with a different inode");
	assert.equal(lstatSync(endpoint).ino, replacementIno);
	rmSync(endpoint, { force: true });
});
