import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { callMcpProxyEndpoint, createSession, formatMcpToolResultText, mcpEndpointAddress, runHookEvent,
	servePersistentMcpDaemon, Snapshots, writeSettings } from "@freehandts/host";
import { isJsonObject } from "@freehandts/core";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "fh-resilience-"));
	const homeDir = join(root, "home");
	const cwd = join(root, "workspace");
	mkdirSync(homeDir);
	mkdirSync(cwd);
	return { root, homeDir, cwd, clean: () => rmSync(root, { recursive: true, force: true }) };
}

function git(cwd: string, ...args: string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
		"-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

test("persistent MCP restarts a crashed stdio child for the next call and tool list", async t => {
	const { root, homeDir, clean } = fixture();
	const script = join(root, "server.mjs");
	const pids = join(root, "pids");
	writeFileSync(script, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.argv[2], process.pid + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
	const msg = JSON.parse(line);
	if (!("id" in msg)) return;
	if (msg.params?.name === "crash") process.exit(1);
	const result = msg.method === "initialize" ? { protocolVersion: "2025-06-18" }
		: msg.method === "tools/list" ? { tools: [{ name: "pid" }] }
		: { content: [{ type: "text", text: String(process.pid) }] };
	console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
});
`);
	const spec = { command: process.execPath, args: [script, pids], env: { FREEHANDTS_HOME: homeDir } };
	const endpoint = mcpEndpointAddress("resilience", spec, homeDir);
	const daemon = servePersistentMcpDaemon("resilience", spec, { homeDir, idleMs: 10_000 });
	const proxy = (op: Record<string, string>) => callMcpProxyEndpoint(endpoint, op, 5_000);
	t.after(async () => {
		try {
			try { await proxy({ op: "stop" }); } catch { /* Already stopped. */ }
			await daemon;
		} finally {
			clean();
		}
	});
	for (let i = 0; i < 100; i++) {
		try { await proxy({ op: "ping" }); break; } catch { await delay(25); }
	}
	const pid = async () => {
		const { result } = await proxy({ op: "call", tool: "pid" });
		assert.ok(isJsonObject(result));
		return formatMcpToolResultText(result);
	};
	const first = await pid();
	await assert.rejects(proxy({ op: "call", tool: "crash" }), /server stopped|closed its output/);
	const second = await pid();
	assert.notEqual(first, second);
	await assert.rejects(proxy({ op: "call", tool: "crash" }), /server stopped|closed its output/);
	assert.deepEqual((await proxy({ op: "tools" }))["tools"], [{ name: "pid" }]);
	assert.equal(readFileSync(pids, "utf8").trim().split("\n").length, 3);
});

test("snapshots exclude nested Git directories, linked worktree markers and project-local ignores idempotently", async t => {
	const { cwd, homeDir, clean } = fixture();
	t.after(clean);
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "tracked"), "before");
	git(cwd, "add", "tracked");
	git(cwd, "commit", "-qm", "initial");
	writeFileSync(join(cwd, ".git", "info", "exclude"), "/local-only\n");
	writeFileSync(join(cwd, "local-only"), "ignored");
	writeFileSync(join(cwd, ".gitignore"), "ignored/\n");
	const docs = join(cwd, "docs");
	git(cwd, "init", "-q", docs);
	writeFileSync(join(docs, "draft"), "nested before");
	git(cwd, "worktree", "add", "--detach", "-q", join(cwd, "linked"), "HEAD");
	git(cwd, "init", "-q", join(cwd, "ignored"));
	git(cwd, "init", "-q", join(cwd, "node_modules"));
	const { dir } = createSession({ cwd, sandbox: "host", homeDir });
	const snapshots = new Snapshots({ sessionDir: dir, workdir: cwd, homeDir });
	const commit = await snapshots.checkpoint("edit");
	assert.ok(commit, snapshots.disabledReason ?? "");
	const excludes = join(snapshots.gitDir, "info", "exclude");
	const firstRules = readFileSync(excludes, "utf8");
	for (const rule of ["/docs/", "/linked/", "/local-only"]) {
		assert.equal(firstRules.split("\n").filter(line => line === rule).length, 1);
	}
	assert.ok(!firstRules.includes("/ignored/") && !firstRules.includes("/node_modules/"));
	writeFileSync(join(cwd, "tracked"), "after");
	writeFileSync(join(docs, "draft"), "nested after");
	writeFileSync(join(cwd, "local-only"), "local after");
	assert.ok(await snapshots.finishTurn(commit, true));
	assert.deepEqual((await snapshots.diff(commit)).files.map(file => file.path), ["tracked"]);
	assert.equal((await snapshots.undo({ expectedTurn: commit }))?.checkpoint.commit, commit);
	assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "before");
	assert.equal(readFileSync(join(docs, "draft"), "utf8"), "nested after");
	assert.equal(readFileSync(join(cwd, "local-only"), "utf8"), "local after");
	assert.ok(await snapshots.checkpoint("again"));
	assert.equal(readFileSync(excludes, "utf8"), firstRules);
});

test("snapshot project-local exclusions are rooted in the source repository, even from a subdirectory", async t => {
	const { cwd, homeDir, clean } = fixture();
	t.after(clean);
	git(cwd, "init", "-q");
	const subdir = join(cwd, "src");
	mkdirSync(subdir);
	writeFileSync(join(cwd, ".git", "info", "exclude"), "/src/private\n/private\n");
	writeFileSync(join(subdir, "private"), "untracked secret");
	writeFileSync(join(subdir, "normal"), "before");
	const { dir } = createSession({ cwd: subdir, sandbox: "host", homeDir });
	const snapshots = new Snapshots({ sessionDir: dir, workdir: subdir, homeDir });
	const commit = await snapshots.checkpoint("edit subdirectory");
	assert.ok(commit, snapshots.disabledReason ?? "");
	writeFileSync(join(subdir, "private"), "changed secret");
	writeFileSync(join(subdir, "normal"), "after");
	assert.ok(await snapshots.finishTurn(commit, true));
	assert.deepEqual((await snapshots.diff(commit)).files.map(file => file.path), ["normal"]);
	assert.equal((await snapshots.undo({ expectedTurn: commit }))?.checkpoint.commit, commit);
	assert.equal(readFileSync(join(subdir, "private"), "utf8"), "changed secret");
});

test("background hook returns promptly but a blocking hook times out and kills its process tree", { skip: process.platform === "win32" }, async t => {
	const { cwd, homeDir, clean } = fixture();
	const pidFile = join(cwd, "pid");
	const cleanup = () => {
		if (!existsSync(pidFile)) return;
		const pid = Number(readFileSync(pidFile, "utf8"));
		try { process.kill(pid, "SIGKILL"); } catch { /* Already stopped. */ }
	};
	t.after(() => {
		cleanup();
		clean();
	});
	const run = (command: string, timeoutSec: number) => {
		writeSettings({ hooks: { pre_bash: [{ command, timeout_s: timeoutSec }] } }, homeDir);
		return runHookEvent("pre_bash", {}, { homeDir, cwd, blocking: true });
	};
	const start = performance.now();
	assert.equal(await run("sleep 30 & echo $! > pid", 2), null);
	assert.ok(performance.now() - start < 500);
	const backgroundPid = Number(readFileSync(pidFile, "utf8"));
	assert.doesNotThrow(() => process.kill(backgroundPid, 0));
	cleanup();
	assert.equal(await run("sleep 30 & echo $! > pid; wait", 1), "hook timed out after 1s");
	const blockingPid = Number(readFileSync(pidFile, "utf8"));
	for (let i = 0; i < 20; i++) {
		try { process.kill(blockingPid, 0); } catch { break; }
		await delay(25);
	}
	const state = (() => {
		try { return execFileSync("ps", ["-o", "stat=", "-p", String(blockingPid)], { encoding: "utf8" }).trim(); }
		catch { return ""; }
	})();
	assert.ok(!state || state.startsWith("Z"), `blocking child still running: ${state}`);
	assert.equal(await run("echo 'readable failure' >&2; exit 7", 2), "readable failure");
});
