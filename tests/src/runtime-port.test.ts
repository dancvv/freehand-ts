import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isJsonObject, withFileLock } from "@freehandts/core";
import { buildContextBlock, configuredSandboxMode, createBashExecutor, createSession, folderTrust, forkSession, nativeSandbox,
	readSessionConfig, sessionSandboxConfig, setFolderTrust, Snapshots, snapshotStoreForWorkdir, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-port-")));
	const cwd = join(root, "project");
	const homeDir = join(root, "home");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { cwd, root, homeDir };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
		"-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("fresh installations use host across surfaces and old profiles retain their previous default", (t) => {
	const { cwd, root } = fixture(t);
	for (const surface of ["headless", "tui", "graphical"] as const) {
		const homeDir = join(root, surface);
		mkdirSync(join(homeDir, "ui"), { recursive: true });
		mkdirSync(join(homeDir, "sessions"));
		const fresh = FreehandSession.open({ cwd, homeDir, surface });
		assert.equal(fresh.sandboxMode, "host");
		writeSettings({ model: "fixture" }, homeDir);
		assert.equal(configuredSandboxMode(homeDir), "host");
		writeSettings({ sandbox: "docker" }, homeDir);
		assert.equal(configuredSandboxMode(homeDir), "docker");
		assert.equal(sessionSandboxConfig(fresh.sessionDir, homeDir).mode, "host");
	}
	const upstream = join(root, "upstream");
	writeSettings({ model: "fixture" }, upstream);
	mkdirSync(join(upstream, "sessions", "legacy"), { recursive: true });
	assert.equal(configuredSandboxMode(upstream), "host");
	const legacyTs = join(root, "legacy-ts");
	mkdirSync(join(legacyTs, "sandbox-policies"), { recursive: true });
	writeFileSync(join(legacyTs, "sandbox-policies", "legacy.json"), JSON.stringify({ mode: "native" }));
	assert.equal(configuredSandboxMode(legacyTs), "host");
});

test("session sandbox selection and its restrictions survive handoff, branch and writable metadata edits", (t) => {
	const { homeDir, cwd } = fixture(t);
	writeSettings({ sandbox: "host" }, homeDir);
	const s = FreehandSession.open({ cwd, homeDir, surface: "graphical",
		sandbox: { mode: "docker", dockerImage: "fixture", allowNetwork: false } });
	const file = join(s.sessionDir, "session.json");
	const info: unknown = JSON.parse(readFileSync(file, "utf8"));
	assert.ok(isJsonObject(info));
	writeFileSync(file, JSON.stringify({ ...info, sandbox: "host" }));
	assert.equal(FreehandSession.open({ sessionDir: s.sessionDir, homeDir }).sandboxMode, "docker");
	assert.equal(FreehandSession.open({ sessionDir: s.sessionDir, sandbox: "host", homeDir }).sandboxMode, "host");
	const fork = forkSession(s.sessionDir, { homeDir });
	for (const dir of [s.sessionDir, fork]) {
		const saved = sessionSandboxConfig(dir, homeDir);
		assert.equal(saved.mode, "docker");
		assert.equal(saved.allowNetwork, false);
		assert.equal(saved.dockerImage, "fixture");
		assert.equal(saved.boundWorkdir, cwd);
	}
	const legacyDir = join(homeDir, "sessions", "legacy");
	mkdirSync(legacyDir);
	writeFileSync(join(legacyDir, "session.json"), JSON.stringify({ sandbox: "host" }));
	assert.equal(sessionSandboxConfig(legacyDir, homeDir).mode, "host");
	writeFileSync(join(s.sessionDir, "config.json"), JSON.stringify({ ...readSessionConfig(s.sessionDir), workdir: homeDir }));
	const edited = FreehandSession.open({ sessionDir: s.sessionDir, homeDir });
	assert.equal(edited.snapshots.workdir, cwd);
});

test("registered worktrees inherit project trust, support a native commit, and keep the main checkout read-only", async (t) => {
	const { homeDir, cwd, root } = fixture(t);
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "AGENTS.md"), "Inherited real project instructions.");
	git(cwd, "add", "AGENTS.md");
	git(cwd, "commit", "-qm", "baseline");
	const tree = join(root, "topic");
	git(cwd, "worktree", "add", "-qb", "feature/nested/topic", tree);
	git(cwd, "pack-refs", "--all", "--prune");
	const refs = join(cwd, ".git", "refs", "heads", "feature");
	const reflogs = join(cwd, ".git", "logs", "refs", "heads", "feature");
	// Simulate a checkout whose packed branch has never had a loose ref or reflog here.
	rmSync(refs, { recursive: true, force: true });
	rmSync(reflogs, { recursive: true, force: true });
	assert.equal(folderTrust(tree, homeDir), null);
	await setFolderTrust(cwd, true, homeDir);
	assert.equal(folderTrust(tree, homeDir), null);
	await setFolderTrust(tree, true, homeDir);
	assert.equal(folderTrust(tree, homeDir), true);
	const { dir } = createSession({ cwd: tree, surface: "graphical", sandbox: "native", homeDir });
	assert.equal(readSessionConfig(dir)["project_instructions"], true);
	assert.match(buildContextBlock(tree, { project: true, homeDir }), /Inherited real project instructions/);
	if (nativeSandbox()) {
		const shell = createBashExecutor(sessionSandboxConfig(dir, homeDir));
		const file = join(dir, "command.log");
		const run = (command: string) => shell.execute({ cwd: tree, command, timeoutSec: 12, outputFilePath: file,
			signal: new AbortController().signal, env: { PATH: process.env["PATH"] ?? "", FREEHANDTS_SESSION: dir,
				MAIN_CHECKOUT: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
		const result = await run("echo topic > topic-file && git add topic-file && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm topic");
		assert.equal(result.exitCode, 0, readFileSync(file, "utf8"));
		assert.equal(git(tree, "log", "-1", "--format=%s"), "topic");
		assert.notEqual((await run('touch "$MAIN_CHECKOUT/.git/refs/heads/unrelated"')).exitCode, 0);
		assert.equal(existsSync(join(cwd, ".git", "refs", "heads", "unrelated")), false);
		assert.notEqual((await run('touch "$MAIN_CHECKOUT/unrelated"')).exitCode, 0);
		assert.equal(existsSync(join(cwd, "unrelated")), false);
	}
	await setFolderTrust(tree, false, homeDir);
	assert.equal(folderTrust(tree, homeDir), false);
	assert.equal(folderTrust(cwd, homeDir), true);
});

test("worktree, fixed turn, session and latest diffs use distinct boundaries and undo targets exactly the selected turn", async (t) => {
	const { homeDir, cwd } = fixture(t);
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "before"), "committed\n");
	git(cwd, "add", "before");
	git(cwd, "commit", "-qm", "baseline");
	writeFileSync(join(cwd, "before"), "before session\n");
	const s = FreehandSession.open({ homeDir, cwd, sandbox: "host" });
	const first = await s.snapshots.checkpoint("first");
	assert.ok(first);
	writeFileSync(join(cwd, "one"), "one\n");
	await s.snapshots.finishTurn(first, true);
	const second = await s.snapshots.checkpoint("text");
	assert.ok(second);
	await s.snapshots.finishTurn(second, false);
	writeFileSync(join(cwd, "after"), "later edit\n");
	const files = async (scope: Parameters<typeof s.diffScope>[0]) => (await s.diffScope(scope))?.files.map(f => f.path);
	assert.deepEqual(await files({ kind: "worktree" }), ["after", "before", "one"]);
	assert.deepEqual(await files({ kind: "session" }), ["after", "one"]);
	assert.deepEqual(await files({ kind: "latest" }), ["after"]);
	assert.deepEqual(await files({ kind: "turn", commit: first }), ["one"]);
	assert.deepEqual(await files({ kind: "turn", commit: second }), []);
	await assert.rejects(s.undoTurn(second), /Bash/);
	assert.equal(existsSync(join(cwd, "one")), true);
	assert.equal((await s.undoTurn(first))?.checkpoint.commit, first);
	assert.equal((await s.undo())?.checkpoint.commit, second);
	assert.equal(existsSync(join(cwd, "one")), false);
	assert.equal(existsSync(join(cwd, "after")), true);
});

test("alias sessions share a physical snapshot lock, reject overlapping turns and retain older alias stores", async (t) => {
	const { homeDir, cwd, root } = fixture(t);
	const alias = join(root, "alias");
	symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
	const old = createSession({ homeDir, cwd: alias, sandbox: "host" });
	const current = createSession({ homeDir, cwd, sandbox: "host" });
	const before = new Snapshots({ sessionDir: old.dir, workdir: alias, homeDir });
	assert.equal(snapshotStoreForWorkdir(cwd, homeDir), snapshotStoreForWorkdir(alias, homeDir));
	assert.equal(before.workdir, cwd);
	writeFileSync(join(cwd, "app"), "original");
	const historical = await before.checkpoint("historical");
	assert.ok(historical);
	const previousIndex = join(root, "old-index.json");
	linkSync(before.indexPath, previousIndex);
	writeFileSync(join(cwd, "app"), "historical change");
	await before.finishTurn(historical, true);
	assert.equal(JSON.parse(readFileSync(previousIndex, "utf8"))[0].end, undefined);
	assert.ok(before.entries()[0]?.end);

	// Recreate the layout of an earlier TS session, without the physical path on each turn.
	const oldStore = join(homeDir, "snapshots", "alias-" + createHash("sha256").update(alias).digest("hex").slice(0, 16));
	renameSync(before.gitDir, oldStore);
	writeFileSync(before.indexPath, JSON.stringify(before.entries().map(({ workdir: _workdir, ...entry }) => entry)));
	const resumed = new Snapshots({ sessionDir: old.dir, workdir: cwd, homeDir });
	assert.equal(resumed.gitDir, oldStore);
	const savedEnd = resumed.entries()[0]?.end;
	assert.ok(savedEnd);
	assert.deepEqual((await resumed.diff(historical, { toRef: savedEnd })).files.map(file => file.path), ["app"]);
	const canonical = new Snapshots({ sessionDir: current.dir, workdir: cwd, homeDir });
	assert.notEqual(canonical.gitDir, resumed.gitDir);
	let pending: Promise<string | null> | undefined;
	let settled = false;
	await withFileLock(join(canonical.gitDir, "freehand.lock"), async () => {
		pending = resumed.checkpoint("wait for canonical lock").finally(() => { settled = true; });
		await new Promise(done => setTimeout(done, 75));
		assert.equal(settled, false);
	});
	const locked = await pending;
	assert.ok(locked);
	await resumed.discardCheckpoint(locked);
	const first = await resumed.checkpoint("running with an older session");
	assert.ok(first);
	const other = await canonical.checkpoint("same physical folder");
	assert.ok(other);
	writeFileSync(join(cwd, "overlap"), "keep");
	await resumed.finishTurn(first, true);
	await canonical.finishTurn(other, true);
	await assert.rejects(resumed.undo({ expectedTurn: first }), /overlapped/);
	await assert.rejects(canonical.undo({ expectedTurn: other }), /overlapped/);
	assert.equal(readFileSync(join(cwd, "overlap"), "utf8"), "keep");
	assert.equal((await resumed.undo({ expectedTurn: historical }))?.checkpoint.commit, historical);
	assert.equal(readFileSync(join(cwd, "app"), "utf8"), "original");
	writeFileSync(resumed.indexPath, "[truncated");
	assert.equal(await resumed.checkpoint("after damage"), null);
	assert.equal(readFileSync(resumed.indexPath, "utf8"), "[truncated");
});

test("a worktree's ref directories cannot grant access through a symlink", async (t) => {
	if (!nativeSandbox()) return t.skip("requires a native sandbox");
	const { homeDir, cwd, root } = fixture(t);
	git(cwd, "init", "-q");
	git(cwd, "commit", "--allow-empty", "-qm", "baseline");
	const tree = join(root, "branch");
	git(cwd, "worktree", "add", "-qb", "feature/nested/topic", tree);
	git(cwd, "pack-refs", "--all", "--prune");
	await setFolderTrust(cwd, true, homeDir);
	const outside = join(root, "unrelated");
	mkdirSync(outside);
	const refParent = join(cwd, ".git", "refs", "heads", "feature");
	rmSync(refParent, { recursive: true, force: true });
	symlinkSync(outside, refParent, process.platform === "win32" ? "junction" : "dir");
	const session = createSession({ homeDir, cwd: tree, sandbox: "native" });
	const shell = createBashExecutor(sessionSandboxConfig(session.dir, homeDir));
	const file = join(session.dir, "command.log");
	const result = await shell.execute({ cwd: tree, command: 'touch "$OUTSIDE_MARKER"', timeoutSec: 8, outputFilePath: file,
		signal: new AbortController().signal, env: { PATH: process.env["PATH"] ?? "", FREEHANDTS_SESSION: session.dir,
			OUTSIDE_MARKER: join(outside, "marker") } });
	assert.notEqual(result.exitCode, 0);
	assert.equal(existsSync(join(outside, "marker")), false);
	assert.equal(existsSync(join(outside, "nested")), false);
});
