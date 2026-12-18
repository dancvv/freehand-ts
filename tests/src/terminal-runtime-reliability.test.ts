import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInteractiveTui } from "@freehandts/cli";
import { ensurePrivateHome, freehandHome, isJsonObject, type JsonObject } from "@freehandts/core";
import {
	createSession,
	ignoresCase,
	resolveSystemGitBinary,
	SnapshotConflict,
	SnapshotError,
	Snapshots,
	SnapshotStalePreviewError,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { renderActivityLines, renderToolStartStyled } from "../../packages/cli/dist/tui-render.js";
import {
	extractSelectedText,
	graphemeCellWidth,
	isMouseEscapeSequence,
	layoutSelectableEntries,
	MAX_ENTRY_CHARS,
	MAX_SELECT_CHARS,
	MAX_TOOL_OUTPUT_CHARS,
	MAX_VISUAL_ROWS,
	parseMouseSequence,
	readSelectableSessionEntries,
	selectWordAtPoint,
	type SelectableEntry,
} from "../../packages/cli/dist/tui-select.js";
import { TUI_PALETTES } from "../../packages/cli/dist/tui-style.js";
import { formatToolEndLines } from "../../packages/cli/dist/tui-tools.js";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const pythonAvailable = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;
const ptyHarness = [
	"import errno, fcntl, os, pty, select, signal, struct, sys, termios",
	"pid, master = pty.fork()",
	"if pid == 0:",
	"    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 60, 0, 0))",
	"    os.execv(sys.argv[1], sys.argv[1:])",
	"def stop(*args):",
	"    try: os.kill(pid, signal.SIGTERM)",
	"    except ProcessLookupError: pass",
	"signal.signal(signal.SIGTERM, stop)",
	"readers = [master, 0]",
	"while True:",
	"    ready, _, _ = select.select(readers, [], [])",
	"    if master in ready:",
	"        try: data = os.read(master, 65536)",
	"        except OSError as exc:",
	"            if exc.errno != errno.EIO: raise",
	"            data = b''",
	"        if not data: break",
	"        sys.stdout.buffer.write(data)",
	"        sys.stdout.buffer.flush()",
	"    if 0 in ready:",
	"        data = os.read(0, 65536)",
	"        if data: os.write(master, data)",
	"        else:",
	"            readers.remove(0)",
	"            stop()",
	"_, status = os.waitpid(pid, 0)",
	"sys.exit(os.waitstatus_to_exitcode(status))",
].join("\n");

async function until(predicate: () => boolean, message: () => string, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await wait(20);
	}
	assert.fail(message());
}

function spawnPty(t: TestContext, args: string[], cwd: string, home: string, env: NodeJS.ProcessEnv = {}) {
	const child = spawn("python3", ["-u", "-c", ptyHarness, process.execPath, cli, ...args], {
		cwd,
		env: {
			...process.env,
			FREEHANDTS_HOME: home,
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			NO_PROXY: "127.0.0.1,localhost",
			TERM: "xterm-256color",
			OPENAI_API_KEY: "local-test-only",
			...env,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (part: string) => { output += part; });
	child.stderr.setEncoding("utf8").on("data", (part: string) => { output += part; });
	const done = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	t.after(async () => {
		if (child.exitCode === null) child.kill("SIGTERM");
		await done;
	});
	return {
		send: (keys: string) => child.stdin.write(keys),
		see: (text: string, from = 0) =>
			until(
				() => output.includes(text, from),
				() => `Missing terminal output ${JSON.stringify(text)} in ${JSON.stringify(output.slice(Math.max(from, output.length - 3500)))}`,
			),
		output: () => output,
		done,
	};
}

function sendSse(res: ServerResponse, payload: JsonObject): void {
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendReply(res: ServerResponse, text: string, inputTokens = 120): void {
	sendSse(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model: "gpt-6.1-sol",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: 15, cost_usd: 0.002 },
		},
	});
	res.end();
}

function sendBash(res: ServerResponse, callId: string, command: string, description = "run command"): void {
	sendSse(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model: "gpt-6.1-sol",
			output: [
				{
					type: "function_call",
					call_id: callId,
					name: "bash",
					arguments: JSON.stringify({ command, timeout_s: 10, description }),
				},
			],
			usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, cost_usd: 0.001 },
		},
	});
	res.end();
}

async function mockProvider(t: TestContext) {
	const requests: Array<{ readonly body: JsonObject; readonly response: ServerResponse }> = [];
	const server = createServer((req, response) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (part: string) => { raw += part; });
		req.on("end", () => {
			const body: unknown = JSON.parse(raw);
			assert.ok(isJsonObject(body));
			if (typeof body["instructions"] === "string" && body["instructions"].startsWith("You name conversations.")) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						id: "resp_title",
						model: "gpt-6.1-sol",
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "PTY Session" }] }],
						usage: { input_tokens: 10, output_tokens: 2 },
					}),
				);
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			requests.push({ body, response });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}/v1`,
		count: () => requests.length,
		request: async (index: number) => {
			await until(() => index < requests.length, () => `Provider did not receive request ${index}`);
			return requests[index]!;
		},
	};
}

// ============================================================================
// 1. Private Application Home 0700 Protection
// ============================================================================

test("freehandHome and explicit homeDir enforce 0700 while preserving safe custom homes and file modes", {
	skip: process.platform === "win32" && "POSIX file modes required",
}, (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-private-home-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const prevEnv = process.env["FREEHANDTS_HOME"];
	t.after(() => {
		if (prevEnv === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevEnv;
	});

	// 1. Fresh home created with 0700 on first access.
	const fresh = join(root, "fresh-home");
	process.env["FREEHANDTS_HOME"] = fresh;
	assert.equal(freehandHome(), fresh);
	assert.equal(statSync(fresh).mode & 0o777, 0o700);

	// 2. Older 0755 home is tightened to 0700; existing 0600 and 0644 files inside keep their modes.
	const legacy = join(root, "legacy-home");
	mkdirSync(legacy, { mode: 0o755 });
	chmodSync(legacy, 0o755);
	const authFile = join(legacy, "auth.json");
	const noteFile = join(legacy, "custom.txt");
	writeFileSync(authFile, "{}\n", { mode: 0o600 });
	chmodSync(authFile, 0o600);
	writeFileSync(noteFile, "keep-mode\n", { mode: 0o644 });
	chmodSync(noteFile, 0o644);
	process.env["FREEHANDTS_HOME"] = legacy;
	assert.equal(freehandHome(), legacy);
	assert.equal(statSync(legacy).mode & 0o777, 0o700);
	assert.equal(statSync(authFile).mode & 0o777, 0o600);
	assert.equal(statSync(noteFile).mode & 0o777, 0o644);

	// 3. Explicit homeDir passed to writeSettings + createSession tightens 0755 to 0700.
	const explicit = join(root, "explicit-home");
	const cwd = join(root, "work");
	mkdirSync(explicit, { mode: 0o755 });
	chmodSync(explicit, 0o755);
	mkdirSync(cwd);
	writeSettings({ auth: "none" }, explicit);
	createSession({ cwd, homeDir: explicit, interactive: true });
	assert.equal(statSync(explicit).mode & 0o777, 0o700);
	assert.equal(statSync(join(explicit, "config.json")).mode & 0o777, 0o600);

	// 4. Safe custom home (0500) is preserved without widening.
	const strict = join(root, "strict-home");
	mkdirSync(strict, { mode: 0o500 });
	chmodSync(strict, 0o500);
	t.after(() => { try { chmodSync(strict, 0o700); } catch {} });
	ensurePrivateHome(strict);
	assert.equal(statSync(strict).mode & 0o777, 0o500);

	// 5. Symlinked home does not chmod the link target.
	const target = join(root, "shared-target");
	mkdirSync(target, { mode: 0o755 });
	chmodSync(target, 0o755);
	const linkHome = join(root, "link-home");
	symlinkSync(target, linkHome);
	ensurePrivateHome(linkHome);
	assert.ok(lstatSync(linkHome).isSymbolicLink());
	assert.equal(statSync(target).mode & 0o777, 0o755);

	// 6. Recreating a deleted home directory at the same path with 0755 is tightened again (no stale path cache).
	const recreated = join(root, "recreated-home");
	mkdirSync(recreated, { mode: 0o755 });
	chmodSync(recreated, 0o755);
	ensurePrivateHome(recreated);
	assert.equal(statSync(recreated).mode & 0o777, 0o700);
	rmSync(recreated, { recursive: true, force: true });
	mkdirSync(recreated, { mode: 0o755 });
	chmodSync(recreated, 0o755);
	ensurePrivateHome(recreated);
	assert.equal(statSync(recreated).mode & 0o777, 0o700);

	// 7. Current working directory (FREEHANDTS_HOME=.) and Git workspace roots keep their 0755 permissions.
	const gitWorkspace = join(root, "collab-workspace");
	mkdirSync(join(gitWorkspace, ".git"), { recursive: true });
	chmodSync(gitWorkspace, 0o755);
	ensurePrivateHome(gitWorkspace);
	assert.equal(statSync(gitWorkspace).mode & 0o777, 0o755);

	const cwdFixture = join(root, "cwd-fixture");
	mkdirSync(cwdFixture, { mode: 0o755 });
	chmodSync(cwdFixture, 0o755);
	const origCwd = process.cwd();
	try {
		process.chdir(cwdFixture);
		process.env["FREEHANDTS_HOME"] = ".";
		freehandHome();
		assert.equal(statSync(cwdFixture).mode & 0o777, 0o755);
	} finally {
		process.chdir(origCwd);
	}
});

// ============================================================================
// 2. Snapshot Reliability: Case-Only Rename & Recoverable Lock/Transient Errors
// ============================================================================

test("ignoresCase matches filesystem and undo/rewind restore case-only renames safely", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-snap-case-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const work = join(root, "work");
	const home = join(root, "home");
	mkdirSync(work);
	mkdirSync(home);

	writeFileSync(join(work, "Foo.ts"), "export const v = 1;\n");
	const fsIgnoresCase = existsSync(join(work, "fOO.TS"));
	assert.equal(ignoresCase(work), fsIgnoresCase);
	assert.equal(ignoresCase(join(root, "missing")), false);

	if (!fsIgnoresCase) {
		return t.skip("Case-insensitive filesystem required for case-only rename restore test");
	}

	// A. Legacy undo (no finishTurn) with core.ignorecase=false in snapshot repo config (WSL mismatch simulation).
	const legacySess = join(root, "sess-legacy");
	mkdirSync(legacySess);
	const legacySnaps = new Snapshots({ sessionDir: legacySess, workdir: work, homeDir: home });
	const c0 = await legacySnaps.checkpoint("rename legacy");
	assert.ok(c0);
	execFileSync("git", [`--git-dir=${legacySnaps.gitDir}`, "config", "core.ignorecase", "false"], { cwd: work });
	renameSync(join(work, "Foo.ts"), join(work, "tmp.ts"));
	renameSync(join(work, "tmp.ts"), join(work, "foo.ts"));
	assert.deepEqual(readdirSync(work), ["foo.ts"]);

	await legacySnaps.undo({ requireEnd: false });
	assert.deepEqual(readdirSync(work), ["Foo.ts"]);
	assert.equal(readFileSync(join(work, "Foo.ts"), "utf8"), "export const v = 1;\n");

	// B. Line-aware turn undo & rewind(..., "both") with case-only rename + later turn + user edit preservation.
	const work2 = join(root, "work2");
	mkdirSync(work2);
	writeFileSync(join(work2, "Foo.ts"), "line1\nline2\nline3\nline4\nline5\n");
	writeFileSync(join(work2, "other.txt"), "orig\n");
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd: work2, homeDir: home, interactive: true });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd: work2, homeDir: home, sandbox: "host" });

	// Simulate mismatched snapshot git config as in WSL.
	const turn1 = session.submit("rename Foo.ts to foo.ts");
	const req0 = await provider.request(0);
	execFileSync("git", [`--git-dir=${session.snapshots.gitDir}`, "config", "core.ignorecase", "false"], { cwd: work2 });
	sendBash(req0.response, "case_rename", "mv Foo.ts tmp.ts && mv tmp.ts foo.ts", "case-only rename");
	const req1 = await provider.request(1);
	sendReply(req1.response, "Renamed to foo.ts.");
	await turn1;
	assert.ok(readdirSync(work2).includes("foo.ts"));

	// Turn 2 edits only other.txt (must NOT touch foo.ts casing on Turn 2 undo).
	const turn2 = session.submit("edit other.txt");
	const req2 = await provider.request(2);
	sendBash(req2.response, "edit_other", "printf 'changed\\n' > other.txt", "edit other");
	const req3 = await provider.request(3);
	sendReply(req3.response, "Updated other.txt.");
	await turn2;
	assert.ok(readdirSync(work2).includes("foo.ts"));

	// Rewind to turn 0 ("both") restores exact Foo.ts case and original other.txt without losing Foo.ts.
	await session.rewind(0, "both", { requireEnd: false });
	assert.deepEqual(readdirSync(work2).sort(), ["Foo.ts", "other.txt"]);
	assert.equal(readFileSync(join(work2, "Foo.ts"), "utf8"), "line1\nline2\nline3\nline4\nline5\n");
	assert.equal(readFileSync(join(work2, "other.txt"), "utf8"), "orig\n");
});

test("case-only renames participate in preview, token validation, conflict confirmation, putBack, dir rename, and boundary checks", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-snap-case-plan-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const work = join(root, "work");
	const sess = join(root, "session");
	const home = join(root, "home");
	mkdirSync(work);
	mkdirSync(sess);
	mkdirSync(home);
	writeFileSync(join(work, "Foo.ts"), "export const x = 1;\n");
	if (!ignoresCase(work)) {
		return t.skip("Case-insensitive filesystem required");
	}

	const snaps = new Snapshots({ sessionDir: sess, workdir: work, homeDir: home });
	const c1 = await snaps.checkpoint("case rename file");
	assert.ok(c1);
	renameSync(join(work, "Foo.ts"), join(work, "foo.ts"));
	await snaps.finishTurn(c1, true);

	// 1. previewUndo includes Foo.ts (not empty!) and produces a token matching current disk case "foo.ts".
	const previewBeforeUserRename = await snaps.previewUndo();
	assert.ok(previewBeforeUserRename);
	assert.deepEqual(
		previewBeforeUserRename.files.map((f) => ({ path: f.path, status: f.status, conflict: f.conflict })),
		[{ path: "Foo.ts", status: "M", conflict: false }],
	);
	assert.deepEqual(previewBeforeUserRename.conflicts, []);
	const oldToken = previewBeforeUserRename.token;

	// 2. User renames foo.ts -> FOO.ts after turn: preview token changes, conflict is reported,
	//    old token is rejected on both normal and forced undo, and non-force undo refuses to overwrite FOO.ts.
	renameSync(join(work, "foo.ts"), join(work, "FOO.ts"));
	const previewAfterUserRename = await snaps.previewUndo();
	assert.ok(previewAfterUserRename);
	assert.notEqual(previewAfterUserRename.token, oldToken);
	assert.deepEqual(previewAfterUserRename.conflicts, ["Foo.ts"]);
	assert.equal(previewAfterUserRename.files[0]?.conflict, true);

	await assert.rejects(
		() => snaps.undo({ expectedPreviewToken: oldToken }),
		SnapshotStalePreviewError,
	);
	await assert.rejects(
		() => snaps.undo({ force: true, expectedPreviewToken: oldToken }),
		SnapshotStalePreviewError,
	);
	await assert.rejects(
		() => snaps.undo(),
		SnapshotConflict,
	);
	assert.deepEqual(readdirSync(work), ["FOO.ts"]);

	// 3. Forced undo with fresh token restores Foo.ts and saves FOO.ts for putBack.
	const forced = await snaps.undo({ force: true, expectedPreviewToken: previewAfterUserRename.token });
	assert.ok(forced);
	assert.deepEqual(readdirSync(work), ["Foo.ts"]);
	assert.deepEqual(forced.overwritten, ["Foo.ts"]);

	// 4. Post-revert user rename Foo.ts -> fOo.ts makes putBack refuse with SnapshotConflict;
	//    restoring back to Foo.ts lets putBack restore FOO.ts cleanly.
	renameSync(join(work, "Foo.ts"), join(work, "fOo.ts"));
	await assert.rejects(() => snaps.putBack(), SnapshotConflict);
	assert.deepEqual(readdirSync(work), ["fOo.ts"]);

	renameSync(join(work, "fOo.ts"), join(work, "Foo.ts"));
	await snaps.putBack();
	assert.deepEqual(readdirSync(work), ["FOO.ts"]);
	assert.equal(snaps.overwritten, null);

	// 5. Directory case-only rename (Sub/a.ts -> sub/a.ts) with conflict, forced undo, putBack, and nested .git guard.
	const dirWork = join(root, "dir-work");
	const dirSess = join(root, "dir-sess");
	mkdirSync(join(dirWork, "Sub"), { recursive: true });
	mkdirSync(dirSess);
	writeFileSync(join(dirWork, "Sub", "a.ts"), "export const a = 1;\n");
	const dirSnaps = new Snapshots({ sessionDir: dirSess, workdir: dirWork, homeDir: home });
	const dc1 = await dirSnaps.checkpoint("dir case rename");
	assert.ok(dc1);
	renameSync(join(dirWork, "Sub"), join(dirWork, "sub"));
	await dirSnaps.finishTurn(dc1, true);

	const dirPrev1 = await dirSnaps.previewUndo();
	assert.ok(dirPrev1);
	assert.deepEqual(dirPrev1.files.map((f) => f.path), ["Sub/a.ts"]);

	// Nested .git inside sub/ must be rejected by checkRestorePaths before renaming.
	mkdirSync(join(dirWork, "sub", ".git"));
	await assert.rejects(() => dirSnaps.previewUndo(), SnapshotError);
	await assert.rejects(() => dirSnaps.undo(), SnapshotError);
	assert.ok(readdirSync(dirWork).includes("sub"));
	rmSync(join(dirWork, "sub", ".git"), { recursive: true, force: true });

	// Replacing sub/ with a symlink pointing outside workdir must also be rejected by checkRestorePaths.
	const outsideDir = join(root, "outside-symlink-target");
	mkdirSync(outsideDir);
	writeFileSync(join(outsideDir, "a.ts"), "outside\n");
	renameSync(join(dirWork, "sub"), join(root, "saved-sub"));
	symlinkSync(outsideDir, join(dirWork, "sub"));
	await assert.rejects(() => dirSnaps.previewUndo(), SnapshotError);
	await assert.rejects(() => dirSnaps.undo({ force: true }), SnapshotError);
	assert.equal(readFileSync(join(outsideDir, "a.ts"), "utf8"), "outside\n");
	rmSync(join(dirWork, "sub"));
	renameSync(join(root, "saved-sub"), join(dirWork, "sub"));

	// User renames sub -> SUB -> conflict -> force undo -> putBack restores SUB.
	renameSync(join(dirWork, "sub"), join(dirWork, "SUB"));
	const dirPrevConflict = await dirSnaps.previewUndo();
	assert.ok(dirPrevConflict);
	assert.deepEqual(dirPrevConflict.conflicts, ["Sub/a.ts"]);
	await assert.rejects(() => dirSnaps.undo(), SnapshotConflict);
	assert.ok(readdirSync(dirWork).includes("SUB"));

	await dirSnaps.undo({ force: true, expectedPreviewToken: dirPrevConflict.token });
	assert.ok(readdirSync(dirWork).includes("Sub"));
	await dirSnaps.putBack();
	assert.ok(readdirSync(dirWork).includes("SUB"));
});

test("content-only edit followed by user case rename preserves filename or conflicts with putBack, and new-file user case rename is never empty preview", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-snap-case-user-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const probe = join(root, "probe");
	mkdirSync(probe);
	writeFileSync(join(probe, "Probe.ts"), "1\n");
	if (!ignoresCase(probe)) {
		return t.skip("Case-insensitive filesystem required");
	}
	const home = join(root, "home");
	mkdirSync(home);

	// 1. Agent edits content ONLY (Foo.ts v1 -> v2); user renames Foo.ts -> foo.ts afterward.
	//    Old token is rejected; re-preview + undo reverts content AND preserves user's filename `foo.ts`.
	{
		const work = join(root, "w-content-preserve");
		const sess = join(root, "s-content-preserve");
		mkdirSync(work);
		mkdirSync(sess);
		writeFileSync(join(work, "Foo.ts"), "line1\nline2\nline3\nline4\nline5\n");
		const snaps = new Snapshots({ sessionDir: sess, workdir: work, homeDir: home });
		const c1 = await snaps.checkpoint("content-only edit");
		assert.ok(c1);
		writeFileSync(join(work, "Foo.ts"), "line1\nline2-agent\nline3\nline4\nline5\n");
		await snaps.finishTurn(c1, true);

		const beforeRename = await snaps.previewUndo();
		assert.ok(beforeRename);
		renameSync(join(work, "Foo.ts"), join(work, "foo.ts"));

		await assert.rejects(
			() => snaps.undo({ expectedPreviewToken: beforeRename.token }),
			SnapshotStalePreviewError,
		);
		const afterRename = await snaps.previewUndo();
		assert.ok(afterRename);
		assert.notEqual(afterRename.token, beforeRename.token);
		assert.deepEqual(afterRename.conflicts, []);
		assert.equal(afterRename.files[0]?.path, "Foo.ts");
		assert.equal(afterRename.files[0]?.kept, true);

		await snaps.undo({ expectedPreviewToken: afterRename.token });
		assert.deepEqual(readdirSync(work), ["foo.ts"]);
		assert.equal(readFileSync(join(work, "foo.ts"), "utf8"), "line1\nline2\nline3\nline4\nline5\n");
	}

	// 2. Agent edits content ONLY + user makes disjoint line edit AND renames Bar.ts -> bar.ts ->
	//    re-preview + undo merges disjoint edit AND preserves `bar.ts`.
	{
		const work = join(root, "w-disjoint-preserve");
		const sess = join(root, "s-disjoint-preserve");
		mkdirSync(work);
		mkdirSync(sess);
		writeFileSync(join(work, "Bar.ts"), "l1\nl2\nl3\nl4\nl5\nl6\nl7\n");
		const snaps = new Snapshots({ sessionDir: sess, workdir: work, homeDir: home });
		const c1 = await snaps.checkpoint("content-only disjoint");
		assert.ok(c1);
		writeFileSync(join(work, "Bar.ts"), "l1\nl2-agent\nl3\nl4\nl5\nl6\nl7\n");
		await snaps.finishTurn(c1, true);

		writeFileSync(join(work, "Bar.ts"), "l1\nl2-agent\nl3\nl4\nl5\nl6\nl7-user\n");
		renameSync(join(work, "Bar.ts"), join(work, "bar.ts"));
		const prev = await snaps.previewUndo();
		assert.ok(prev);
		assert.deepEqual(prev.conflicts, []);
		await snaps.undo({ expectedPreviewToken: prev.token });
		assert.deepEqual(readdirSync(work), ["bar.ts"]);
		assert.equal(readFileSync(join(work, "bar.ts"), "utf8"), "l1\nl2\nl3\nl4\nl5\nl6\nl7-user\n");
	}

	// 3. Agent edits content ONLY + user makes overlapping edit AND renames Baz.ts -> baz.ts ->
	//    conflict reported, non-force keeps `baz.ts`, forced undo + putBack restores content AND `baz.ts`.
	{
		const work = join(root, "w-conflict-putback");
		const sess = join(root, "s-conflict-putback");
		mkdirSync(work);
		mkdirSync(sess);
		writeFileSync(join(work, "Baz.ts"), "l1\nl2\nl3\n");
		const snaps = new Snapshots({ sessionDir: sess, workdir: work, homeDir: home });
		const c1 = await snaps.checkpoint("content-only conflict");
		assert.ok(c1);
		writeFileSync(join(work, "Baz.ts"), "l1\nl2-agent\nl3\n");
		await snaps.finishTurn(c1, true);

		writeFileSync(join(work, "Baz.ts"), "l1\nl2-user-overlap\nl3\n");
		renameSync(join(work, "Baz.ts"), join(work, "baz.ts"));
		const prev = await snaps.previewUndo();
		assert.ok(prev);
		assert.deepEqual(prev.conflicts, ["Baz.ts"]);
		await assert.rejects(() => snaps.undo(), SnapshotConflict);
		assert.deepEqual(readdirSync(work), ["baz.ts"]);
		assert.equal(readFileSync(join(work, "baz.ts"), "utf8"), "l1\nl2-user-overlap\nl3\n");

		await snaps.undo({ force: true, expectedPreviewToken: prev.token });
		assert.deepEqual(readdirSync(work), ["Baz.ts"]);
		assert.equal(readFileSync(join(work, "Baz.ts"), "utf8"), "l1\nl2\nl3\n");

		await snaps.putBack();
		assert.deepEqual(readdirSync(work), ["baz.ts"]);
		assert.equal(readFileSync(join(work, "baz.ts"), "utf8"), "l1\nl2-user-overlap\nl3\n");
	}

	// 4. Agent creates NEW file New.ts (and Sub/NewSub.ts); user renames New.ts -> new.ts (and Sub -> sub):
	//    previewUndo is NEVER empty, reports conflict, rejects stale token, non-force keeps `new.ts`,
	//    forced undo deletes it, and putBack restores `new.ts` (and refuses if a post-revert file conflicts).
	{
		const work = join(root, "w-new-file-case");
		const sess = join(root, "s-new-file-case");
		mkdirSync(work);
		mkdirSync(sess);
		writeFileSync(join(work, "base.txt"), "base\n");
		const snaps = new Snapshots({ sessionDir: sess, workdir: work, homeDir: home });
		const c1 = await snaps.checkpoint("create new file");
		assert.ok(c1);
		writeFileSync(join(work, "New.ts"), "export const created = 1;\n");
		mkdirSync(join(work, "Sub"));
		writeFileSync(join(work, "Sub", "Child.ts"), "export const child = 2;\n");
		await snaps.finishTurn(c1, true);

		const beforeRename = await snaps.previewUndo();
		assert.ok(beforeRename);
		assert.deepEqual(beforeRename.files.map((f) => f.path), ["New.ts", "Sub/Child.ts"]);

		renameSync(join(work, "New.ts"), join(work, "new.ts"));
		renameSync(join(work, "Sub"), join(work, "sub"));

		await assert.rejects(
			() => snaps.undo({ expectedPreviewToken: beforeRename.token }),
			SnapshotStalePreviewError,
		);
		const afterRename = await snaps.previewUndo();
		assert.ok(afterRename);
		assert.notEqual(afterRename.token, beforeRename.token);
		assert.deepEqual(
			afterRename.files.map((f) => ({ path: f.path, status: f.status, conflict: f.conflict, deleted: f.deleted })),
			[
				{ path: "New.ts", status: "A", conflict: true, deleted: 1 },
				{ path: "Sub/Child.ts", status: "A", conflict: true, deleted: 1 },
			],
		);
		assert.deepEqual(afterRename.conflicts, ["New.ts", "Sub/Child.ts"]);

		await assert.rejects(() => snaps.undo(), SnapshotConflict);
		assert.ok(readdirSync(work).includes("new.ts"));
		assert.ok(readdirSync(work).includes("sub"));

		await snaps.undo({ force: true, expectedPreviewToken: afterRename.token });
		assert.deepEqual(readdirSync(work), ["base.txt"]);

		// Post-revert conflicting creation prevents putBack from clobbering user's new file.
		writeFileSync(join(work, "NEW.ts"), "post-revert user file\n");
		await assert.rejects(() => snaps.putBack(), SnapshotConflict);
		assert.equal(readFileSync(join(work, "NEW.ts"), "utf8"), "post-revert user file\n");
		rmSync(join(work, "NEW.ts"));

		await snaps.putBack();
		assert.deepEqual(readdirSync(work).sort(), ["base.txt", "new.ts", "sub"]);
		assert.equal(readFileSync(join(work, "new.ts"), "utf8"), "export const created = 1;\n");
		assert.equal(readFileSync(join(work, "sub", "Child.ts"), "utf8"), "export const child = 2;\n");
	}
});

test("snapshots clean stale index.lock, protect active freehand.lock, recover transient errors, and keep permanent disable", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-snap-locks-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const work = join(root, "work");
	const sess = join(root, "session");
	const home = join(root, "home");
	mkdirSync(work);
	mkdirSync(sess);
	mkdirSync(home);
	writeFileSync(join(work, "a.txt"), "v1\n");

	const snaps = new Snapshots({ sessionDir: sess, workdir: work, homeDir: home, lockTimeoutMs: 120 });
	const c1 = await snaps.checkpoint("first");
	assert.ok(c1);
	assert.equal(snaps.disabledReason, null);

	// 1. Stale index.lock is cleaned before checkpoint/diff/undo while other ref locks remain untouched.
	const indexLock = join(snaps.gitDir, "index.lock");
	const otherRefLock = join(snaps.gitDir, "refs", "heads", "gc-other.lock");
	mkdirSync(join(snaps.gitDir, "refs", "heads"), { recursive: true });
	writeFileSync(indexLock, "");
	writeFileSync(otherRefLock, "");
	writeFileSync(join(work, "a.txt"), "v2\n");
	const c2 = await snaps.checkpoint("second");
	assert.ok(c2);
	assert.equal(snaps.disabledReason, null);
	assert.equal(existsSync(indexLock), false);
	assert.equal(existsSync(otherRefLock), true);

	writeFileSync(join(work, "a.txt"), "v3\n");
	writeFileSync(indexLock, "");
	const diff = await snaps.diff(c2);
	assert.deepEqual(diff.files.map((f) => f.path), ["a.txt"]);
	assert.equal(existsSync(indexLock), false);

	writeFileSync(indexLock, "");
	await snaps.undo({ requireEnd: false });
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "v2\n");
	assert.equal(existsSync(indexLock), false);

	// 2. Active freehand.lock (live PID) retains protection: refuses checkpoint, does NOT remove index.lock,
	//    and recovers on the SAME instance once released.
	const storeLock = join(snaps.gitDir, "freehand.lock");
	writeFileSync(storeLock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
	writeFileSync(indexLock, "");
	assert.equal(await snaps.checkpoint("blocked by active pid lock"), null);
	assert.ok(snaps.disabledReason);
	assert.match(snaps.disabledReason, /until the next checkpoint succeeds/);
	assert.equal(existsSync(storeLock), true);
	assert.equal(existsSync(indexLock), true);

	// Release active lock -> same instance recovers and cleans stale index.lock.
	rmSync(storeLock, { force: true });
	writeFileSync(join(work, "a.txt"), "v4\n");
	const c3 = await snaps.checkpoint("recovered after active lock");
	assert.ok(c3);
	assert.equal(snaps.disabledReason, null);
	assert.equal(existsSync(indexLock), false);

	// 3. Fresh unparseable freehand.lock also retains active-lock protection.
	writeFileSync(storeLock, "not-json-fresh");
	writeFileSync(indexLock, "");
	assert.equal(await snaps.checkpoint("blocked by fresh lock"), null);
	assert.match(snaps.disabledReason ?? "", /until the next checkpoint succeeds/);
	assert.equal(existsSync(indexLock), true);
	rmSync(storeLock, { force: true });

	// 4. Transient corrupt git index fails checkpoint temporarily; repairing it lets the SAME instance recover.
	const gitIndex = join(snaps.gitDir, "index");
	const savedIndex = readFileSync(gitIndex);
	writeFileSync(gitIndex, "corrupt-index-bytes");
	assert.equal(await snaps.checkpoint("corrupt index"), null);
	assert.match(snaps.disabledReason ?? "", /until the next checkpoint succeeds/);
	writeFileSync(gitIndex, savedIndex);
	const c4 = await snaps.checkpoint("recovered after corrupt index");
	assert.ok(c4);
	assert.equal(snaps.disabledReason, null);

	// 5. Single timeout recovers; two consecutive timeouts disable permanently.
	if (process.platform !== "win32") {
		const binDir = join(root, "fake-bin");
		mkdirSync(binDir);
		const counterFile = join(root, "timeout-count.txt");
		const slowGit = join(binDir, "slow-git");
		const resolvedGit = resolveSystemGitBinary();
		const realGit = resolvedGit !== "git" ? resolvedGit : execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		writeFileSync(
			slowGit,
			[
				"#!/bin/sh",
				'for arg in "$@"; do',
				'  if [ "$arg" = "add" ]; then',
				`    count=$(cat "${counterFile}" 2>/dev/null || echo 0)`,
				"    count=$((count + 1))",
				`    echo "$count" > "${counterFile}"`,
				'    if [ "$count" -ne 2 ]; then',
				'      for a in "$@"; do case "$a" in --git-dir=*) gd="${a#--git-dir=}" ;; esac; done',
				'      [ -n "$gd" ] && touch "$gd/index.lock"',
				"      exec sleep 15",
				"    fi",
				"  fi",
				"done",
				`exec "${realGit}" "$@"`,
			].join("\n"),
			{ mode: 0o755 },
		);
		const sessTimeout = join(root, "sess-timeout");
		mkdirSync(sessTimeout);
		const workTimeout = join(root, "work-timeout");
		mkdirSync(workTimeout);
		writeFileSync(join(workTimeout, "f.txt"), "hello\n");
		const timeoutSnaps = new Snapshots({
			sessionDir: sessTimeout,
			workdir: workTimeout,
			homeDir: home,
			gitBin: slowGit,
			timeoutMs: 3000,
		});
		// Call 1 times out -> transient disable & index.lock cleaned.
		assert.equal(await timeoutSnaps.checkpoint("slow 1"), null);
		assert.match(timeoutSnaps.disabledReason ?? "", /until the next checkpoint succeeds/);
		assert.equal(existsSync(join(timeoutSnaps.gitDir, "index.lock")), false);
		// Call 2 succeeds -> recovers and resets consecutive timeout counter!
		const okCommit = await timeoutSnaps.checkpoint("recovered 2");
		assert.ok(okCommit, timeoutSnaps.disabledReason ?? "expected okCommit");
		assert.equal(timeoutSnaps.disabledReason, null);
		// Calls 3 & 4 time out consecutively -> permanently disabled!
		assert.equal(await timeoutSnaps.checkpoint("slow 3"), null);
		assert.match(timeoutSnaps.disabledReason ?? "", /until the next checkpoint succeeds/);
		assert.equal(await timeoutSnaps.checkpoint("slow 4"), null);
		assert.match(timeoutSnaps.disabledReason ?? "", /for this session/);
		const countAfter4 = readFileSync(counterFile, "utf8").trim();
		assert.equal(await timeoutSnaps.checkpoint("skipped 5"), null);
		assert.equal(readFileSync(counterFile, "utf8").trim(), countAfter4);
	}

	// 6. Permanent disabled cases: missing git binary and working directly in homedir().
	const missingGitSnaps = new Snapshots({
		sessionDir: join(root, "sess-nogit"),
		workdir: work,
		homeDir: home,
		gitBin: join(root, "does-not-exist-git"),
	});
	mkdirSync(join(root, "sess-nogit"));
	assert.equal(await missingGitSnaps.checkpoint("no git"), null);
	assert.match(missingGitSnaps.disabledReason ?? "", /for this session.*git is not installed/);
	assert.equal(await missingGitSnaps.checkpoint("still off"), null);

	const homeSnaps = new Snapshots({ sessionDir: join(root, "sess-home"), workdir: homedir(), homeDir: home });
	assert.ok(homeSnaps.disabledReason);
	assert.equal(await homeSnaps.checkpoint("home off"), null);
	assert.ok(homeSnaps.disabledReason);
});

// ============================================================================
// 3. Collapsed Tool Output Sanitization & Live TUI Status / Compaction
// ============================================================================

test("collapsed tool tail, tool start, and activity lines sanitize terminal control sequences", () => {
	const clear = "\x1b[2J";
	const osc52 = "\x1b]52;c;cGFzdGVk\x1b\\";
	const osc8 = "\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\";
	const rawResult = `line1\rspoof\n${clear}clean${osc52}mid${osc8}\n[exit 0]`;

	const collapsed = formatToolEndLines("bash", "echo hi", rawResult, null, false);
	const expanded = formatToolEndLines("bash", "echo hi", rawResult, null, true);
	assert.equal(collapsed, expanded);
	assert.equal(collapsed.includes("\x1b"), false);
	assert.equal(collapsed.includes("\r"), false);
	assert.match(collapsed, /cleanmidclick/);
	assert.match(collapsed, /line1\n    spoof/);

	const started = renderToolStartStyled(
		"bash",
		{ command: `printf '${clear}${osc52}ok'`, description: `desc ${osc8}` },
		10,
		false,
		TUI_PALETTES.dark,
		100,
	);
	assert.doesNotMatch(started, /\x1b\[2J|\x1b\]52;|\x1b\]8;/);

	const lines = renderActivityLines(
		{
			busy: true,
			stopping: false,
			sessionId: "sess-diag-123",
			activityText: "Waiting for gpt-6.1-sol",
			startedMs: 1_000,
			streamChars: 0,
			runningCommand: null,
			commandStartedMs: 1_000,
			tailLines: [`tail ${clear}${osc52}ok`],
			queued: [],
		},
		TUI_PALETTES.dark,
		100,
		3_500,
	).join("\n");
	assert.match(lines, /Waiting for gpt-6\.1-sol/);
	assert.match(lines, /2\.5s/);
	assert.match(lines, /esc to interrupt/);
	assert.match(lines, /Enter adds to this turn · Ctrl\+Enter queues next turn/);
	assert.doesNotMatch(lines, /0 pending/);
	assert.doesNotMatch(lines, /sess-diag-123/);
	assert.doesNotMatch(lines, /\(turn \d+\)/);
	assert.doesNotMatch(lines, /\x1b\[2J|\x1b\]52;/);

	const withPending = renderActivityLines(
		{
			busy: true,
			stopping: false,
			sessionId: "sess-diag-123",
			activityText: "Waiting for gpt-6.1-sol",
			startedMs: 1_000,
			streamChars: 0,
			runningCommand: null,
			commandStartedMs: 1_000,
			tailLines: [],
			queued: [{ text: "follow up", kind: "steering" }],
		},
		TUI_PALETTES.dark,
		100,
		66_000,
	).join("\n");
	assert.match(withPending, /1m 5s/);
	assert.match(withPending, /1 pending · Enter adds to this turn · Ctrl\+Enter queues next turn/);
	assert.doesNotMatch(withPending, /sess-diag-123/);
});

test("TUI renders compaction_start, compaction, and compaction_failed events cleanly", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-compact-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({
		cwd,
		homeDir: home,
		interactive: true,
		overrides: {
			compaction: { enabled: true, threshold_tokens: 100, reserve_tokens: 0, keep_recent_tokens: 0 },
		},
	});
	const session = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir: home, sandbox: "host" });

	const input = new PassThrough();
	const output = new PassThrough();
	let text = "";
	output.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
	const done = runInteractiveTui({ session, resumed: true, input, output });

	// Turn 1 seeds context above threshold (input_tokens=500 > 100).
	input.write("first long prompt to seed context\n");
	const req0 = await provider.request(0);
	sendReply(req0.response, "first reply", 500);
	await until(() => text.includes("first reply"), () => `Missing first reply: ${text}`);

	// Turn 2 triggers compaction before main model call -> respond with compaction summary, then main reply.
	input.write("second prompt triggers compaction\n");
	const compactReq = await provider.request(1);
	sendReply(compactReq.response, "Summary of earlier context.", 80);
	const mainReq = await provider.request(2);
	sendReply(mainReq.response, "post-compaction reply", 500);
	await until(() => text.includes("post-compaction reply"), () => `Missing reply: ${text}`);
	assert.match(text, /Compacting context/);
	assert.match(text, /Context compacted:/);

	// Turn 3 triggers compaction again -> return empty summary so compaction_failed fires cleanly before main reply.
	const failMark = text.length;
	input.write("third prompt triggers compaction failure\n");
	const compactFailReq = await provider.request(3);
	sendReply(compactFailReq.response, "   ", 80);
	const mainReq3 = await provider.request(4);
	sendReply(mainReq3.response, "post-failed-compaction reply", 90);
	await until(() => text.includes("post-failed-compaction reply", failMark), () => `Missing reply 3: ${text.slice(failMark)}`);
	assert.match(text.slice(failMark), /Context compaction skipped:/);

	input.write("/quit\n");
	assert.equal(await done, 0);
});

// ============================================================================
// 4. Source-Aware Arbitrary Mouse Selection Engine (Unit Tests)
// ============================================================================

test("source-aware selection rejoins wrapped lines, preserves newlines/indent, inclusive end, reverse drag, and wide glyphs", () => {
	const entries: SelectableEntry[] = [
		{
			kind: "user",
			text: "    indented alpha beta gamma delta epsilon\nsecond line",
		},
		{
			kind: "assistant",
			text: "https://example.com/very/long/unbroken/path/segment/end\n\n你好世界测试中文折行与宽字符选择🚀结束",
		},
		{
			kind: "tool_command",
			text: "printf 'hello world'",
		},
		{
			kind: "tool_output",
			text: "  keep-two-spaces\n    keep-four-spaces",
		},
	];

	// Narrow 24-column layout forces wrapping on user indent line, long URL, and CJK/emoji line.
	const rows = layoutSelectableEntries(entries, 24, TUI_PALETTES.dark);

	// 1. User wrapped line: drag from gutter (col 0) of row 0 to inclusive end of wrapped continuation row.
	const userRows = rows.filter((r) => r.kind === "user");
	assert.ok(userRows.length >= 3, `Expected wrapped user rows, got ${userRows.length}`);
	const firstUserLineRows = userRows.filter((r) => r.logicalLineId === userRows[0]!.logicalLineId);
	assert.ok(firstUserLineRows.length >= 2, "Expected first user line to soft-wrap");
	const lastFirstSeg = firstUserLineRows.at(-1)!.segments.at(-1)!;
	const forwardUser = extractSelectedText(rows, {
		anchor: { row: firstUserLineRows[0]!.rowIndex, col: 0 }, // starts in gutter -> gutter stripped, real indent kept!
		focus: { row: firstUserLineRows.at(-1)!.rowIndex, col: lastFirstSeg.colEnd - 1 }, // inclusive end!
	});
	assert.equal(forwardUser, "    indented alpha beta gamma delta epsilon");

	// Reverse drag (bottom-to-top, right-to-left) yields exact same string.
	const reverseUser = extractSelectedText(rows, {
		anchor: { row: firstUserLineRows.at(-1)!.rowIndex, col: lastFirstSeg.colEnd - 1 },
		focus: { row: firstUserLineRows[0]!.rowIndex, col: 0 },
	});
	assert.equal(reverseUser, forwardUser);

	// Selecting across hard newline preserves "\n".
	const secondUserRow = userRows.at(-1)!;
	const multiLineUser = extractSelectedText(rows, {
		anchor: { row: firstUserLineRows[0]!.rowIndex, col: 0 },
		focus: { row: secondUserRow.rowIndex, col: secondUserRow.segments.at(-1)!.colEnd - 1 },
	});
	assert.equal(multiLineUser, "    indented alpha beta gamma delta epsilon\nsecond line");

	// 2. Assistant long unbroken URL wrapped mid-word rejoins with NO space and NO newline,
	//    and blank line ("\n\n") before CJK line is preserved!
	const asstRows = rows.filter((r) => r.kind === "assistant");
	const urlLineId = asstRows[0]!.logicalLineId;
	const urlRows = asstRows.filter((r) => r.logicalLineId === urlLineId);
	assert.ok(urlRows.length >= 2, "Expected long URL to wrap mid-word");
	const urlSelected = extractSelectedText(rows, {
		anchor: { row: urlRows[0]!.rowIndex, col: urlRows[0]!.gutterWidth },
		focus: { row: urlRows.at(-1)!.rowIndex, col: urlRows.at(-1)!.segments.at(-1)!.colEnd - 1 },
	});
	assert.equal(urlSelected, "https://example.com/very/long/unbroken/path/segment/end");

	// Wide glyphs (CJK + emoji): dragging from right half of '你' to left half of '🚀' selects whole glyphs cleanly!
	const cjkLineId = asstRows.at(-1)!.logicalLineId;
	const cjkRows = asstRows.filter((r) => r.logicalLineId === cjkLineId);
	assert.ok(cjkRows.length >= 2, "Expected CJK line to wrap");
	const firstCjkSeg = cjkRows[0]!.segments[0]!; // '你', width 2
	assert.equal(firstCjkSeg.width, 2);
	let rocketRow = -1;
	let rocketColStart = -1;
	for (const r of cjkRows) {
		const found = r.segments.find((s) => s.text === "🚀");
		if (found) {
			rocketRow = r.rowIndex;
			rocketColStart = found.colStart;
		}
	}
	assert.ok(rocketRow >= 0);
	const cjkForward = extractSelectedText(rows, {
		anchor: { row: cjkRows[0]!.rowIndex, col: firstCjkSeg.colStart + 1 }, // right half of '你'
		focus: { row: rocketRow, col: rocketColStart }, // left half of '🚀'
	});
	assert.equal(cjkForward, "你好世界测试中文折行与宽字符选择🚀");
	const cjkReverse = extractSelectedText(rows, {
		anchor: { row: rocketRow, col: rocketColStart },
		focus: { row: cjkRows[0]!.rowIndex, col: firstCjkSeg.colStart + 1 },
	});
	assert.equal(cjkReverse, cjkForward);

	// Blank line between URL and CJK line is preserved when dragging across both.
	const acrossBlank = extractSelectedText(rows, {
		anchor: { row: urlRows[0]!.rowIndex, col: urlRows[0]!.gutterWidth },
		focus: { row: cjkRows.at(-1)!.rowIndex, col: cjkRows.at(-1)!.segments.at(-1)!.colEnd - 1 },
	});
	assert.equal(
		acrossBlank,
		"https://example.com/very/long/unbroken/path/segment/end\n\n你好世界测试中文折行与宽字符选择🚀结束",
	);

	// 3. Tool output strips UI gutter (" │    ") while preserving real source indentation ("  " and "    ") even across wraps.
	const toolOutRows = rows.filter((r) => r.kind === "tool_output");
	assert.ok(toolOutRows.length >= 2);
	const toolSelected = extractSelectedText(rows, {
		anchor: { row: toolOutRows[0]!.rowIndex, col: 0 },
		focus: { row: toolOutRows.at(-1)!.rowIndex, col: toolOutRows.at(-1)!.segments.at(-1)!.colEnd - 1 },
	});
	assert.equal(toolSelected, "  keep-two-spaces\n    keep-four-spaces");

	// 4. Double-click word selection & SGR mouse parser.
	const wordRange = selectWordAtPoint(rows, { row: urlRows[0]!.rowIndex, col: urlRows[0]!.gutterWidth + 2 });
	assert.ok(wordRange);
	assert.ok(extractSelectedText(rows, wordRange).startsWith("https://"));

	assert.deepEqual(parseMouseSequence("\x1b[<0;12;5M"), { kind: "press", button: 0, col: 11, row: 4 });
	assert.deepEqual(parseMouseSequence("\x1b[<32;15;6M"), { kind: "drag", button: 0, col: 14, row: 5 });
	assert.deepEqual(parseMouseSequence("\x1b[<0;15;6m"), { kind: "release", button: 0, col: 14, row: 5 });
	assert.deepEqual(parseMouseSequence("\x1b[<64;10;10M"), { kind: "wheel", delta: -1, col: 9, row: 9 });
	assert.deepEqual(parseMouseSequence("\x1b[<65;10;10M"), { kind: "wheel", delta: 1, col: 9, row: 9 });
	assert.equal(isMouseEscapeSequence("\x1b[<0;12;5M"), true);
	assert.equal(isMouseEscapeSequence("\x1b[A"), false);
});

test("selection viewport handles multi-codepoint graphemes (👍🏽, 🇨🇳, ZWJ), rewind normalization, shared !cmd, and strict budgets", (t) => {
	// 1. Multi-codepoint graphemes stay whole on click/selection and preserve subsequent X coordinates.
	assert.equal(graphemeCellWidth("👍🏽"), 2);
	assert.equal(graphemeCellWidth("🇨🇳"), 2);
	assert.equal(graphemeCellWidth("👨‍👩‍👧‍👦"), 2);

	const graphemeRows = layoutSelectableEntries(
		[{ kind: "assistant", text: "a👍🏽b🇨🇳c👨‍👩‍👧‍👦d" }],
		40,
		TUI_PALETTES.dark,
	);
	assert.equal(graphemeRows.length, 1);
	const row = graphemeRows[0]!;
	const g = row.gutterWidth; // 3
	assert.deepEqual(
		row.segments.map((s) => [s.text, s.colStart - g, s.colEnd - g, s.width]),
		[
			["a", 0, 1, 1],
			["👍🏽", 1, 3, 2],
			["b", 3, 4, 1],
			["🇨🇳", 4, 6, 2],
			["c", 6, 7, 1],
			["👨‍👩‍👧‍👦", 7, 9, 2],
			["d", 9, 10, 1],
		],
	);
	// Clicking either half of 👍🏽 or 🇨🇳 copies the whole grapheme, and subsequent 'b', 'c', 'd' align accurately.
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 1 }, focus: { row: 0, col: g + 1 } }), "👍🏽");
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 2 }, focus: { row: 0, col: g + 2 } }), "👍🏽");
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 3 }, focus: { row: 0, col: g + 3 } }), "b");
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 4 }, focus: { row: 0, col: g + 4 } }), "🇨🇳");
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 5 }, focus: { row: 0, col: g + 5 } }), "🇨🇳");
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 6 }, focus: { row: 0, col: g + 6 } }), "c");
	assert.equal(extractSelectedText(graphemeRows, { anchor: { row: 0, col: g + 9 }, focus: { row: 0, col: g + 9 } }), "d");

	// 2. Post-rewind normalization drops rewound turns while keeping shared `!cmd` (context_only) selectable
	//    and not counted as a rewindable user turn.
	const root = mkdtempSync(join(tmpdir(), "freehand-select-budget-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessDir = join(root, "sess");
	mkdirSync(join(sessDir, "log"), { recursive: true });
	const oldOutFile = join(sessDir, "log", "old-tool.out");
	writeFileSync(oldOutFile, "$ echo old\nOLD_TOOL_OUTPUT_SHOULD_NOT_BE_READ\n");
	// Make old tool output unreadable (0000) to prove it is not read when outside the bounded window;
	// also test rewind drops Turn 2 completely.
	const journalLines = [
		JSON.stringify({ kind: "user", text: "turn-1-question" }),
		JSON.stringify({ kind: "assistant", text: "turn-1-reply" }),
		JSON.stringify({ kind: "user", context_only: true, text: "I ran this command myself:\n$ echo shared-bang\nshared-bang-out\n[exit 0]" }),
		JSON.stringify({ kind: "user", text: "turn-2-rewound-question" }),
		JSON.stringify({ kind: "assistant", text: "turn-2-rewound-reply" }),
		JSON.stringify({ kind: "user", context_only: true, text: "I ran this command myself:\n$ echo rewound-bang\nrewound-bang-out\n[exit 0]" }),
		JSON.stringify({ kind: "rewind", users: 1 }),
		JSON.stringify({ kind: "user", text: "turn-3-after-rewind" }),
		JSON.stringify({ kind: "assistant", text: "turn-3-reply" }),
	];
	writeFileSync(join(sessDir, "log", "journal.jsonl"), `${journalLines.join("\n")}\n`, "utf8");

	const normalized = readSelectableSessionEntries(sessDir);
	const allText = normalized.map((e) => e.text).join("\n");
	assert.match(allText, /turn-1-question/);
	assert.match(allText, /turn-1-reply/);
	assert.match(allText, /echo shared-bang/);
	assert.match(allText, /shared-bang-out/);
	assert.match(allText, /turn-3-after-rewind/);
	assert.match(allText, /turn-3-reply/);
	assert.doesNotMatch(allText, /turn-2-rewound-question/);
	assert.doesNotMatch(allText, /turn-2-rewound-reply/);
	assert.doesNotMatch(allText, /rewound-bang/);

	// 3. Strict char & entry budgets: newest single entry of 300,001 chars is strictly capped,
	//    old tool logs outside the budget are never opened/read, and visual row count is strictly bounded.
	const budgetSess = join(root, "budget-sess");
	mkdirSync(join(budgetSess, "log", "outputs"), { recursive: true });
	const skippedToolPath = join(budgetSess, "log", "outputs", "t001_c0.txt");
	writeFileSync(skippedToolPath, "$ echo ancient\nancient-data\n");
	const bigToolPath = join(budgetSess, "log", "outputs", "t002_c0.txt");
	writeFileSync(bigToolPath, `$ echo big\n${"B".repeat(500_000)}\n`);
	const budgetJournal = [
		JSON.stringify({ kind: "tool_call", call_id: "c-old", tool: "bash", args: { command: "echo ancient" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c-old", tool: "bash", output: skippedToolPath, exit_code: 0 }),
		JSON.stringify({ kind: "tool_call", call_id: "c-big", tool: "bash", args: { command: "echo big" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c-big", tool: "bash", output: bigToolPath, exit_code: 0 }),
		JSON.stringify({ kind: "assistant", text: "X".repeat(300_001) }),
	];
	writeFileSync(join(budgetSess, "log", "journal.jsonl"), `${budgetJournal.join("\n")}\n`, "utf8");

	const openedToolFiles: string[] = [];
	const bounded = readSelectableSessionEntries(budgetSess, null, {
		maxEntries: 2,
		onToolOutputRead: (filePath) => { openedToolFiles.push(filePath); },
	});
	assert.equal(bounded.length, 2);
	assert.deepEqual(openedToolFiles, [realpathSync(bigToolPath)], "Only in-budget tool output file should be opened");
	assert.ok(bounded.every((e) => !e.text.includes("ancient-data")), "Old tool log outside window must not be loaded");
	assert.ok(bounded[0]!.text.length <= MAX_TOOL_OUTPUT_CHARS, `Tool output must be <= ${MAX_TOOL_OUTPUT_CHARS}`);
	assert.ok(bounded[1]!.text.length <= MAX_ENTRY_CHARS, `Newest single entry must be <= ${MAX_ENTRY_CHARS}`);
	const totalChars = bounded.reduce((acc, e) => acc + e.text.length, 0);
	assert.ok(totalChars <= MAX_SELECT_CHARS, `Total chars ${totalChars} must be <= ${MAX_SELECT_CHARS}`);

	// Visual row layout also strictly obeys maxRows without constructing unbounded rows.
	const hugeEntries: SelectableEntry[] = [
		{ kind: "user", text: Array.from({ length: 6_000 }, (_, i) => `old-line-${i}`).join("\n") },
		{ kind: "assistant", text: Array.from({ length: 6_000 }, (_, i) => `new-line-${i}`).join("\n") },
	];
	const cappedRows = layoutSelectableEntries(hugeEntries, 80, TUI_PALETTES.dark, 250);
	assert.equal(cappedRows.length, 250);
	assert.equal(cappedRows.at(-1)!.sourceLine, "new-line-5999");
	assert.ok(MAX_VISUAL_ROWS >= 1000);
});

test("selection viewport confines reads to regular session logs, rejects symlinks/foreign paths/FIFOs non-blockingly, and bounds journal reads with accurate rewind", (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-select-safe-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	// Synthetic non-sensitive outside fixtures.
	const outsideFile = join(root, "synthetic-outside.txt");
	writeFileSync(outsideFile, "$ echo outside\nSYNTHETIC_OUTSIDE_SENTINEL\n", "utf8");
	const outsideDir = join(root, "outside-dir");
	mkdirSync(outsideDir);
	writeFileSync(join(outsideDir, "t001_c0.txt"), "$ echo dirlink\nSYNTHETIC_DIRLINK_SENTINEL\n", "utf8");
	const outsideJournal = join(root, "outside-journal.jsonl");
	writeFileSync(outsideJournal, `${JSON.stringify({ kind: "assistant", text: "SYNTHETIC_JOURNAL_SYMLINK" })}\n`, "utf8");

	// 1. Only regular conventional `<sessionDir>/log/outputs/t<n>_c<n>.txt` files are read.
	const sess = join(root, "sess-main");
	const outputsDir = join(sess, "log", "outputs");
	mkdirSync(outputsDir, { recursive: true });
	const validLog = join(outputsDir, "t001_c0.txt");
	writeFileSync(validLog, "$ echo safe\nVALID_SESSION_OUTPUT\n", "utf8");
	const nonStandardLog = join(outputsDir, "not-conventional.txt");
	writeFileSync(nonStandardLog, "$ echo nonstd\nNONSTANDARD_NAME_SENTINEL\n", "utf8");
	const symlinkLog = join(outputsDir, "t002_c0.txt");
	symlinkSync(outsideFile, symlinkLog);
	const traversalPath = join(outputsDir, "..", "..", "..", "synthetic-outside.txt");

	// Optional FIFO test on POSIX to guarantee non-blocking open never stalls on pipes.
	const fifoLog = join(outputsDir, "t003_c0.txt");
	let hasFifo = false;
	if (process.platform !== "win32") {
		const mkfifoRes = spawnSync("mkfifo", [fifoLog], { encoding: "utf8" });
		hasFifo = mkfifoRes.status === 0;
	}

	const journal = [
		JSON.stringify({ kind: "user", text: "check safe logs" }),
		JSON.stringify({ kind: "tool_call", call_id: "c1", tool: "bash", args: { command: "echo safe" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c1", tool: "bash", output: validLog, exit_code: 0 }),
		JSON.stringify({ kind: "tool_call", call_id: "c2", tool: "bash", args: { command: "echo foreign" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c2", tool: "bash", output: outsideFile, exit_code: 0 }),
		JSON.stringify({ kind: "tool_call", call_id: "c3", tool: "bash", args: { command: "echo traversal" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c3", tool: "bash", output: traversalPath, exit_code: 0 }),
		JSON.stringify({ kind: "tool_call", call_id: "c4", tool: "bash", args: { command: "echo nonstd" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c4", tool: "bash", output: nonStandardLog, exit_code: 0 }),
		JSON.stringify({ kind: "tool_call", call_id: "c5", tool: "bash", args: { command: "echo symlink" } }),
		JSON.stringify({ kind: "tool_result", call_id: "c5", tool: "bash", output: symlinkLog, exit_code: 0 }),
		...(hasFifo
			? [
					JSON.stringify({ kind: "tool_call", call_id: "c6", tool: "bash", args: { command: "echo fifo" } }),
					JSON.stringify({ kind: "tool_result", call_id: "c6", tool: "bash", output: fifoLog, exit_code: 0 }),
				]
			: []),
	];
	writeFileSync(join(sess, "log", "journal.jsonl"), `${journal.join("\n")}\n`, "utf8");

	const opened: string[] = [];
	const t0 = Date.now();
	const entries = readSelectableSessionEntries(
		sess,
		{
			tool: "bash",
			command: "echo active-outside",
			description: "",
			timeoutS: null,
			outputPath: outsideFile,
		},
		{ onToolOutputRead: (p) => { opened.push(p); } },
	);
	assert.ok(Date.now() - t0 < 2_000, "Reading entries with a FIFO tool log must never block");
	assert.deepEqual(opened, [realpathSync(validLog)]);
	const combined = entries.map((e) => e.text).join("\n");
	assert.match(combined, /VALID_SESSION_OUTPUT/);
	assert.doesNotMatch(combined, /SYNTHETIC_OUTSIDE_SENTINEL/);
	assert.doesNotMatch(combined, /NONSTANDARD_NAME_SENTINEL/);

	// 2. Symlinked `log/outputs` directory is rejected even for conventionally named filenames.
	const symOutSess = join(root, "sess-sym-outputs");
	mkdirSync(join(symOutSess, "log"), { recursive: true });
	symlinkSync(outsideDir, join(symOutSess, "log", "outputs"));
	writeFileSync(
		join(symOutSess, "log", "journal.jsonl"),
		[
			JSON.stringify({ kind: "tool_call", call_id: "c1", tool: "bash", args: { command: "echo dirlink" } }),
			JSON.stringify({ kind: "tool_result", call_id: "c1", tool: "bash", output: join(symOutSess, "log", "outputs", "t001_c0.txt"), exit_code: 0 }),
		].join("\n") + "\n",
		"utf8",
	);
	const symOutText = readSelectableSessionEntries(symOutSess).map((e) => e.text).join("\n");
	assert.doesNotMatch(symOutText, /SYNTHETIC_DIRLINK_SENTINEL/);

	// 3. Symlinked `log/journal.jsonl` and FIFO `log/journal.jsonl` are rejected safely without blocking.
	const symJournalSess = join(root, "sess-sym-journal");
	mkdirSync(join(symJournalSess, "log"), { recursive: true });
	symlinkSync(outsideJournal, join(symJournalSess, "log", "journal.jsonl"));
	assert.deepEqual(readSelectableSessionEntries(symJournalSess), []);

	if (process.platform !== "win32") {
		const fifoJournalSess = join(root, "sess-fifo-journal");
		mkdirSync(join(fifoJournalSess, "log"), { recursive: true });
		const res = spawnSync("mkfifo", [join(fifoJournalSess, "log", "journal.jsonl")], { encoding: "utf8" });
		if (res.status === 0) {
			const start = Date.now();
			assert.deepEqual(readSelectableSessionEntries(fifoJournalSess), []);
			assert.ok(Date.now() - start < 2_000, "FIFO journal.jsonl must not block");
		}
	}

	// 4. Bounded journal reading widens on rewind within rewindJournalLimitBytes so rewind remains exact,
	//    and never leaks clipped pre-rewind turns if a journal exceeds even rewindJournalLimitBytes.
	const rwSess = join(root, "sess-bounded-rewind");
	mkdirSync(join(rwSess, "log"), { recursive: true });
	const rwLines: string[] = [
		JSON.stringify({ kind: "user", text: "TURN_ZERO_KEEP" }),
		JSON.stringify({ kind: "assistant", text: "REPLY_ZERO_KEEP" }),
	];
	for (let i = 1; i <= 25; i += 1) {
		rwLines.push(JSON.stringify({ kind: "user", text: `REWOUND_TURN_${i}_${"P".repeat(200)}` }));
		rwLines.push(JSON.stringify({ kind: "assistant", text: `REWOUND_REPLY_${i}_${"Q".repeat(200)}` }));
	}
	rwLines.push(JSON.stringify({ kind: "rewind", users: 1 }));
	rwLines.push(JSON.stringify({ kind: "user", text: "POST_REWIND_PROMPT" }));
	rwLines.push(JSON.stringify({ kind: "assistant", text: "POST_REWIND_REPLY" }));
	writeFileSync(join(rwSess, "log", "journal.jsonl"), `${rwLines.join("\n")}\n`, "utf8");

	// Journal is ~13KB: exceeds 2KB initial limit, fits in 64KB rewind limit -> exact rewind!
	const exactRewind = readSelectableSessionEntries(rwSess, null, {
		journalLimitBytes: 2048,
		rewindJournalLimitBytes: 64 * 1024,
	});
	const exactText = exactRewind.map((e) => e.text).join("\n");
	assert.match(exactText, /TURN_ZERO_KEEP/);
	assert.match(exactText, /REPLY_ZERO_KEEP/);
	assert.match(exactText, /POST_REWIND_PROMPT/);
	assert.match(exactText, /POST_REWIND_REPLY/);
	assert.doesNotMatch(exactText, /REWOUND_TURN_/);
	assert.doesNotMatch(exactText, /REWOUND_REPLY_/);

	// When even rewindJournalLimitBytes clips the journal, pre-rewind clipped turns must not leak.
	const hardCapped = readSelectableSessionEntries(rwSess, null, {
		journalLimitBytes: 2048,
		rewindJournalLimitBytes: 2048,
	});
	const hardCappedText = hardCapped.map((e) => e.text).join("\n");
	assert.match(hardCappedText, /POST_REWIND_PROMPT/);
	assert.match(hardCappedText, /POST_REWIND_REPLY/);
	assert.doesNotMatch(hardCappedText, /REWOUND_TURN_/);
	assert.doesNotMatch(hardCappedText, /REWOUND_REPLY_/);
});

// ============================================================================
// 5. Real PTY End-to-End Test: Live TUI UX, Collapsed Sanitization,
//    Same-Terminal Mouse Selection Viewport, Draft Restoration, /copy, setSubprompt
// ============================================================================

test("real PTY TUI supports source-aware mouse selection viewport, restores draft/terminal, sanitizes collapsed tool tail, and keeps /copy working", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-pty-select-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	const binDir = join(root, "bin");
	mkdirSync(home, { mode: 0o755 });
	chmodSync(home, 0o755);
	mkdirSync(cwd);
	mkdirSync(binDir);

	// Capture clipboard writes from copyToClipboard() reliably across macOS/Linux.
	const clipFile = join(root, "clipboard.txt");
	const clipCmd = process.platform === "darwin" ? "pbcopy" : "xclip";
	writeFileSync(join(binDir, clipCmd), `#!/bin/sh\ncat > "${clipFile}"\n`, { mode: 0o755 });

	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = spawnPty(t, ["--resume", created.id], cwd, home, {
		PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
	});
	await live.see("\x1b[?2004h");

	// Private home 0700 was enforced on startup.
	assert.equal(statSync(home).mode & 0o777, 0o700);

	// 1. Shortcuts sheet (`?`) and `/help` advertise Alt+S and `/copy select`.
	const helpMark = live.output().length;
	live.send("?");
	await live.see("alt+s", helpMark);
	await live.see("select & copy text", helpMark);
	live.send("?");
	await wait(40);

	// 2. Run a real turn with bash tool printing terminal escape sequences + wrapped assistant reply with code block.
	const turnMark = live.output().length;
	live.send("check output and reply\r");
	const req0 = await provider.request(0);
	await live.see("Waiting for gpt-6.1-sol", turnMark);
	await live.see("esc to interrupt", turnMark);
	await live.see("Enter adds to this turn · Ctrl+Enter queues next turn", turnMark);
	const busyOut = live.output().slice(turnMark);
	assert.doesNotMatch(busyOut, /\(turn \d+\)/);
	assert.doesNotMatch(busyOut, /0 pending/);
	assert.doesNotMatch(busyOut, new RegExp(`session ${created.id}`));

	sendBash(
		req0.response,
		"sanitize_bash",
		"printf '\\033[2J\\033]52;c;cGFzdGVk\\033\\\\safe-tool-line\\n'",
		"test escape sanitize",
	);
	const req1 = await provider.request(1);
	const wrappedSourceLine = "    alpha-one beta-two gamma-three delta-four epsilon-five zeta-six 你好世界";
	const replyBody = `${wrappedSourceLine}\n\n\`\`\`ts\nconst answer = 42;\n\`\`\``;
	sendReply(req1.response, replyBody);
	await live.see("Worked for ", turnMark);

	// Collapsed tool output never emitted raw clear-screen or OSC 52 sequence.
	const turnSlice = live.output().slice(turnMark);
	assert.ok(turnSlice.includes("safe-tool-line"));
	assert.equal(turnSlice.includes("\x1b[2J"), false);
	assert.equal(turnSlice.includes("\x1b]52;c;cGFzdGVk"), false);

	// Verify real journal entries back the selection viewport (user + tool + reply).
	const journalEntries = readSelectableSessionEntries(created.dir);
	assert.ok(journalEntries.some((e) => e.kind === "user" && e.text.includes("check output and reply")));
	assert.ok(journalEntries.some((e) => e.kind === "tool_command" && e.text.includes("safe-tool-line")));
	assert.ok(journalEntries.some((e) => e.kind === "tool_output" && e.text.includes("safe-tool-line")));
	assert.ok(journalEntries.some((e) => e.kind === "assistant" && e.text.includes("你好世界")));

	// 3. Preserve a live draft in the composer, enter selection viewport via Alt+S, drag-select wrapped line in reverse,
	//    verify exact joined original text in clipboard, exit with Esc, and verify terminal & draft restoration!
	live.send("keep-my-draft-text");
	await live.see("keep-my-draft-text");

	const vpMark = live.output().length;
	live.send("\x1bs"); // Alt+S
	await live.see("\x1b[?1049h", vpMark);
	await live.see("\x1b[?1006h", vpMark);
	await live.see("Select & Copy", vpMark);

	// Compute the exact visual row coordinates for our 60x24 PTY so we send real SGR mouse press/drag/release!
	const layoutRows = layoutSelectableEntries(journalEntries, 60, TUI_PALETTES.dark);
	const contentHeight = 22; // 24 rows - header - footer
	const initialScroll = Math.max(0, layoutRows.length - contentHeight);
	const targetRows = layoutRows.filter((r) => r.sourceLine === wrappedSourceLine);
	assert.ok(targetRows.length >= 2, `Expected wrapped reply line at 60 cols, got ${targetRows.length} rows`);
	const startRowScreen = targetRows[0]!.rowIndex - initialScroll + 2; // 1-based terminal row (row 1 is header)
	const endRowScreen = targetRows.at(-1)!.rowIndex - initialScroll + 2;
	const endColScreen = targetRows.at(-1)!.segments.at(-1)!.colEnd; // 1-based inclusive cell for last glyph

	// Exercise wheel scroll up then back down.
	live.send("\x1b[<64;10;10M");
	live.send("\x1b[<65;10;10M");

	// Send reverse SGR drag from inclusive end of wrapped line back to col 1 (gutter) of first wrapped row!
	live.send(`\x1b[<0;${endColScreen};${endRowScreen}M`);
	live.send(`\x1b[<32;1;${startRowScreen}M`);
	live.send(`\x1b[<0;1;${startRowScreen}m`);
	await live.see("Copied ", vpMark);
	assert.equal(readFileSync(clipFile, "utf8"), wrappedSourceLine);

	// Exit viewport via Esc and send a stray late SGR mouse release right after -> must not leak into draft!
	const exitMark = live.output().length;
	live.send("\x1b");
	await live.see("\x1b[?1006l", exitMark);
	await live.see("\x1b[?1049l", exitMark);
	await live.see("\x1b[?2004h", exitMark);
	live.send("\x1b[<0;5;5m");
	// Submit the restored draft unchanged!
	live.send("\r");
	const req2 = await provider.request(2);
	assert.match(JSON.stringify(req2.body["input"]), /keep-my-draft-text/);
	assert.doesNotMatch(JSON.stringify(req2.body["input"]), /\[<0;5;5m/);
	sendReply(req2.response, "draft preserved ok");
	await live.see("draft preserved ok", exitMark);

	// 4. Existing /copy code and /copy picker entry ("Select text with mouse") both work.
	const copyCodeMark = live.output().length;
	live.send("/copy code\r");
	await live.see("Copied ", copyCodeMark);
	assert.equal(readFileSync(clipFile, "utf8"), "const answer = 42;");

	const copyPickerMark = live.output().length;
	live.send("/copy\r");
	await live.see("Select text with mouse (source-aware)", copyPickerMark);
	live.send("\r"); // Select top item -> opens selection viewport!
	await live.see("\x1b[?1049h", copyPickerMark);
	live.send("q"); // Exit with q
	await live.see("\x1b[?1049l", copyPickerMark);

	live.send("/quit\r");
	assert.equal(await live.done, 0);
});

test("TerminalPrompt.setSubprompt(label, true) masks secret input while submitting exact value", async () => {
	const { TerminalPrompt } = await import("../../packages/cli/dist/terminal.js");
	const { ReadStream, WriteStream } = await import("node:tty");

	// Use lightweight fake TTY streams (inheriting EventEmitter/stream methods) to verify masked rendering directly.
	const fakeIn = Object.assign(new PassThrough(), {
		isTTY: true,
		isRaw: false,
		setRawMode(mode: boolean) {
			this.isRaw = mode;
			return this;
		},
	}) as unknown as InstanceType<typeof ReadStream>;
	let written = "";
	const fakeOut = Object.assign(new PassThrough(), {
		isTTY: true,
		columns: 80,
		rows: 24,
	}) as unknown as InstanceType<typeof WriteStream>;
	(fakeOut as unknown as PassThrough).setEncoding("utf8").on("data", (chunk: string) => {
		written += chunk;
	});

	const prompt = new TerminalPrompt(fakeIn, fakeOut);
	prompt.start();
	const lines: string[] = [];
	prompt.reader.on("line", (line) => lines.push(prompt.submittedLine(line)));

	prompt.setSubprompt("SECRET_KEY> ", true);
	(fakeIn as unknown as PassThrough).write("sk-top-secret-123\r");
	await wait(30);

	assert.deepEqual(lines, ["sk-top-secret-123"]);
	assert.equal(written.includes("sk-top-secret-123"), false, "Secret must never be echoed to terminal output");
	assert.ok(written.includes("•••••••••••••••••"), "Expected 17 bullet masks in terminal output");

	prompt.setSubprompt(null);
	prompt.reader.close();
});
