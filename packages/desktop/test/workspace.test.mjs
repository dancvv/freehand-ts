import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FreehandSession } from "@freehandts/sdk";
import { readHistory, readHistoryReplay, readToolOutputLog } from "../dist/history.js";
import { desktopSessionId, projectPath, sessionPath } from "../dist/paths.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function folder(t) {
	const root = mkdtempSync(join(tmpdir(), "freehand-desktop-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

test("resolve session IDs only to real directories with real session files", (t) => {
	const root = folder(t);
	const id = desktopSessionId("20261203-220000-abc123");
	const valid = join(root, id);
	mkdirSync(valid);
	for (const name of ["session.json", "config.json"]) writeFileSync(join(valid, name), "{}");
	assert.equal(sessionPath(root, id), valid);
	for (const name of ["..", "../outside", "/tmp/elsewhere", "nested\\path", "x\x00", "-flag", 7, {}]) {
		assert.throws(() => desktopSessionId(name), /Invalid session ID/);
	}
	symlinkSync(valid, join(root, "alias"), "dir");
	assert.throws(() => sessionPath(root, desktopSessionId("alias")), /unsafe file path/);
	symlinkSync(join(valid, "config.json"), join(valid, "transcript.json"), "file");
	assert.throws(() => sessionPath(root, id), /unsafe file path/);
	assert.throws(() => projectPath(join(valid, "config.json")), /folder is unavailable/);
});

test("restore journal messages and Bash output without reading foreign paths", (t) => {
	const directory = folder(t);
	const logs = join(directory, "log");
	const outputs = join(logs, "outputs");
	mkdirSync(outputs, { recursive: true });
	const safe = join(outputs, "t001_c0.txt");
	const foreign = join(directory, "t001_c1.txt");
	const link = join(outputs, "t001_c2.txt");
	const command = "printf hello\ntrue";
	writeFileSync(safe, `$ ${command}\nhello\n`);
	writeFileSync(foreign, "$ private\nsecret data\n");
	symlinkSync(foreign, link, "file");
	const journal = [
		{ kind: "user", text: "<context>private project instructions</context>\n\nHello" },
		{ kind: "reasoning", text: "PRIVATE_REASONING_SHOULD_STAY_HIDDEN" },
		{ kind: "tool_call", args: JSON.stringify({ command, description: "  Print   hello  " }) },
		{ kind: "tool_result", output: safe, exit_code: 0, duration_s: 0.1 },
		...([foreign, link].flatMap((output) => [
			{ kind: "tool_call", args: JSON.stringify({ command }) },
			{ kind: "tool_result", output, exit_code: 0, duration_s: 0.1 },
		])),
		{ kind: "tool_call", args: '{"command":"sleep 5","description":"Wait until stopped"}' },
		{ kind: "interrupt" },
		{ kind: "assistant", text: "<img src=x> is text." },
	];
	writeFileSync(join(logs, "journal.jsonl"), journal.map((row) => JSON.stringify(row)).join("\n") + "\n{");
	const result = readHistory({ directory, items: [], provider: "openai-responses" });
	assert.deepEqual(result, [
		{ kind: "user", text: "Hello" },
		{ kind: "tool", command, description: "Print hello", status: "Exit 0 · 0.1s", state: "ok", output: "hello", outputFile: "t001_c0.txt" },
		{ kind: "tool", command, status: "Exit 0 · 0.1s", state: "ok", output: "" },
		{ kind: "tool", command, status: "Exit 0 · 0.1s", state: "ok", output: "" },
		{ kind: "tool", command: "sleep 5", description: "Wait until stopped", status: "Stopped", state: "stopped", output: "" },
		{ kind: "note", text: "Stopped" },
		{ kind: "assistant", text: "<img src=x> is text." },
	]);
	assert.equal(readToolOutputLog(directory, "t001_c0.txt").text, `$ ${command}\nhello\n`);
	assert.throws(() => readToolOutputLog(directory, "../t001_c1.txt"), /Invalid Bash log filename/);
	assert.throws(() => readToolOutputLog(directory, "t001_c2.txt"), /no longer available/);
});

test("fall back to the native provider transcript if the journal is absent", (t) => {
	const items = [
		{ role: "user", content: "First message" },
		{ role: "assistant", content: "A disk-backed reply" },
	];
	assert.deepEqual(readHistory({ directory: folder(t), items, provider: "openai-chat" }), [
		{ kind: "user", text: "First message" }, { kind: "assistant", text: "A disk-backed reply" },
	]);
});

test("create, scope and restore sessions using FreeHandTS's home and project directories", async (t) => {
	const root = folder(t);
	const previous = process.env.FREEHANDTS_HOME;
	const home = join(root, "home");
	mkdirSync(home);
	writeFileSync(join(home, "config.json"), '{"sandbox":"host"}');
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previous;
	});
	const project = join(root, "project");
	mkdirSync(project);
	const state = join(root, "desktop", "workspace.json");
	const workspace = new DesktopWorkspace(state);
	const standalone = workspace.newSession();
	assert.equal(standalone.project, null);
	assert.equal(standalone.session.meter.workdir, join(home, "workspaces", standalone.session.meter.sessionId));
	assert.equal(standalone.projectWorkbench.cwd, projectPath(standalone.session.meter.workdir));
	assert.equal(standalone.projectWorkbench.project, null);
	writeFileSync(join(standalone.projectWorkbench.cwd, "scratch.txt"), "Scratch workspace file");
	assert.deepEqual(await workspace.workspacePreview({ target: standalone.projectWorkbench.target, path: "scratch.txt" }),
		{ kind: "text", text: "Scratch workspace file" });
	assert.equal(workspace.setProject(project).recent.length, 0);
	const created = workspace.newSession();
	const id = created.session.meter.sessionId;
	assert.equal(created.session.meter.workdir, projectPath(project));
	assert.equal(created.recent[0].id, id);
	assert.equal(new DesktopWorkspace(state).view().session.meter.sessionId, id);
	assert.equal(workspace.setProject(null).recent.length, 1);
	assert.equal(workspace.openSession(standalone.session.meter.sessionId).session.meter.sessionId, standalone.session.meter.sessionId);
	assert.equal(workspace.resumeCommand(), `freehandts --resume ${standalone.session.meter.sessionId}`);
	let release;
	t.mock.method(FreehandSession.prototype, "undoTurn", () => new Promise(resolve => { release = resolve; }));
	const undo = workspace.workbenchSession(standalone.session.meter.sessionId).undoTurn("checkpoint");
	assert.equal(workspace.busy, true);
	assert.throws(() => workspace.setProject(project), /current session change/);
	release();
	await undo;
	assert.equal(workspace.busy, false);
});

test("scope nested sessions to the selected checkout and its project", (t) => {
	const root = folder(t);
	const home = join(root, "home");
	const trunk = join(root, "trunk");
	const topic = join(root, "topic");
	const ordinary = join(root, "report");
	const sibling = join(root, "report-copy");
	const independent = join(ordinary, "independent");
	for (const directory of [home, trunk, ordinary, sibling, independent]) mkdirSync(directory);
	const previous = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previous;
	});
	writeFileSync(join(home, "config.json"), '{"sandbox":"host"}');
	const git = (cwd, ...args) => execFileSync("git", args, {
		cwd, stdio: "pipe", env: {
			...process.env, GIT_CONFIG_GLOBAL: join(root, "missing-git-config"), GIT_CONFIG_NOSYSTEM: "1",
		},
	});
	git(trunk, "init", "-q");
	git(trunk, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
		"commit", "--allow-empty", "-qm", "Fixture root");
	git(trunk, "worktree", "add", "-qb", "topic", topic);
	git(independent, "init", "-q");
	const trunkSource = join(trunk, "src");
	const topicSource = join(topic, "src");
	mkdirSync(trunkSource);
	mkdirSync(topicSource);
	const workspace = new DesktopWorkspace(join(root, "desktop-state.json"));
	const create = (cwd) => {
		workspace.setProject(cwd);
		return workspace.newSession().session.meter.sessionId;
	};
	const trunkId = create(trunkSource);
	const topicId = create(topicSource);
	const ordinaryId = create(ordinary);
	const siblingId = create(sibling);
	const independentId = create(independent);
	const recent = (cwd) => new Set(workspace.setProject(cwd).recent.map(({ id }) => id));
	assert.deepEqual(recent(trunk), new Set());
	assert.deepEqual(recent(topic), new Set());
	assert.deepEqual(recent(topicSource), new Set([topicId]));
	assert.deepEqual(recent(trunkSource), new Set([trunkId]));
	assert.deepEqual(recent(ordinary), new Set([ordinaryId]));
	assert.deepEqual(recent(null), new Set());
	assert.deepEqual(recent(sibling), new Set([siblingId]));
	assert.deepEqual(recent(independent), new Set([independentId]));
});

test("readHistoryReplay distinguishes ordinary completion without turn_end from open tool, stream, and new-user cuts", (t) => {
	const replayWith = (journal, options = {}) => {
		const directory = folder(t);
		const logs = join(directory, "log");
		mkdirSync(logs, { recursive: true });
		writeFileSync(join(logs, "journal.jsonl"), journal.map((row) => JSON.stringify(row)).join("\n") + "\n");
		return readHistoryReplay({
			directory,
			items: options.items ?? [],
			provider: "openai-responses",
			checkInterrupted: true,
			...(options.persistedStatus !== undefined ? { persistedStatus: options.persistedStatus } : {}),
		});
	};
	const recordedCallOutput = (callId) => ({ type: "function_call_output", call_id: callId, output: "ok" });

	// 1. Ordinary interactive success (no turn_end, persistedStatus idle): NOT interrupted.
	const ordinarySimple = replayWith(
		[
			{ kind: "user", text: "Hello" },
			{ kind: "assistant", text: "Completed reply." },
		],
		{ persistedStatus: "idle" },
	);
	assert.equal(ordinarySimple.interrupted, false);
	assert.ok(!ordinarySimple.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn")));

	// 2. Ordinary interactive success after recorded Bash tool (no turn_end, persistedStatus idle): NOT interrupted.
	const ordinaryWithTool = replayWith(
		[
			{ kind: "user", text: "Run check" },
			{ kind: "tool_call", call_id: "c1", args: '{"command":"echo ok"}' },
			{ kind: "tool_result", call_id: "c1", exit_code: 0, duration_s: 0.1 },
			{ kind: "assistant", text: "All green." },
		],
		{ items: [recordedCallOutput("c1")], persistedStatus: "idle" },
	);
	assert.equal(ordinaryWithTool.interrupted, false);
	assert.ok(!ordinaryWithTool.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn")));

	// 3. SIGKILL after assistant journaled while persisted meta.status is still "running": interrupted.
	const streamCutAfterAssistant = replayWith(
		[
			{ kind: "user", text: "Hello" },
			{ kind: "assistant", text: "Partial before settle" },
		],
		{ persistedStatus: "running" },
	);
	assert.equal(streamCutAfterAssistant.interrupted, true);
	assert.ok(streamCutAfterAssistant.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn before reply completed")));

	// 4. Open tool cut: tool_call without tool_result -> interrupted with unknown command outcome.
	const openToolNoResult = replayWith(
		[
			{ kind: "user", text: "Run long job" },
			{ kind: "tool_call", call_id: "c2", args: '{"command":"make build"}' },
		],
		{ persistedStatus: "running" },
	);
	assert.equal(openToolNoResult.interrupted, true);
	assert.ok(openToolNoResult.entries.some((entry) => entry.kind === "note" && entry.text.includes("The command outcome is unknown")));

	// 5. Open tool cut: tool_result journaled and recorded in transcript, then SIGKILL before follow-up model reply.
	for (const persistedStatus of ["running", undefined]) {
		const openToolAfterResult = replayWith(
			[
				{ kind: "user", text: "Run build" },
				{ kind: "tool_call", call_id: "c3", args: '{"command":"npm test"}' },
				{ kind: "tool_result", call_id: "c3", exit_code: 0, duration_s: 0.2 },
			],
			{ items: [recordedCallOutput("c3")], persistedStatus },
		);
		assert.equal(openToolAfterResult.interrupted, true);
		assert.ok(openToolAfterResult.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn before reply completed")));
	}

	// 6. New user cut: Turn 1 succeeded, Turn 2 user journaled then SIGKILL (even if meta.status is still "idle" or "running").
	for (const persistedStatus of ["idle", "running"]) {
		const newUserCut = replayWith(
			[
				{ kind: "user", text: "Turn 1" },
				{ kind: "assistant", text: "Answer 1" },
				{ kind: "user", text: "Turn 2" },
			],
			{ persistedStatus },
		);
		assert.equal(newUserCut.interrupted, true);
		assert.ok(newUserCut.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn before reply completed")));
	}

	// 7. Queued/steered user message delivered mid-turn then SIGKILL before reply.
	const steeredUserCut = replayWith(
		[
			{ kind: "user", text: "Turn 1" },
			{ kind: "assistant", text: "Intermediate text" },
			{ kind: "user", text: "Also inspect foo", queued: true, steered: true },
		],
		{ persistedStatus: "running" },
	);
	assert.equal(steeredUserCut.interrupted, true);

	// 8. Explicit durable terminal records (interrupt, finish, limit stop) are NOT flagged as crash-interrupted.
	const explicitStop = replayWith(
		[
			{ kind: "user", text: "Sleep" },
			{ kind: "tool_call", call_id: "c4", args: '{"command":"sleep 30"}' },
			{ kind: "interrupt" },
		],
		{ persistedStatus: "idle" },
	);
	assert.equal(explicitStop.interrupted, false);

	const headlessFinish = replayWith(
		[
			{ kind: "user", text: "Headless task" },
			{ kind: "tool_call", call_id: "c5", args: '{"command":"true"}' },
			{ kind: "tool_result", call_id: "c5", exit_code: 0, duration_s: 0.1 },
			{ kind: "finish", status: "done", summary: "Finished" },
		],
		{ items: [recordedCallOutput("c5")], persistedStatus: "done" },
	);
	assert.equal(headlessFinish.interrupted, false);

	const maxTurnsStop = replayWith(
		[
			{ kind: "user", text: "Loop" },
			{ kind: "tool_call", call_id: "c6", args: '{"command":"true"}' },
			{ kind: "tool_result", call_id: "c6", exit_code: 0, duration_s: 0.1 },
		],
		{ items: [recordedCallOutput("c6")], persistedStatus: "stopped_max_turns" },
	);
	assert.equal(maxTurnsStop.interrupted, false);

	// 9. Edited native transcript pruning earlier completed tool history must NOT cause false interruption or stale pwd note.
	const prunedTwoTurn = replayWith(
		[
			{ kind: "user", text: "Check directory" },
			{ kind: "tool_call", call_id: "c_pwd", args: '{"command":"pwd"}' },
			{ kind: "tool_result", call_id: "c_pwd", exit_code: 0, duration_s: 0.1 },
			{ kind: "assistant", text: "In /repo." },
			{ kind: "user", text: "Thanks" },
			{ kind: "assistant", text: "You are welcome." },
		],
		{
			items: [
				{ role: "user", content: "Thanks" },
				{ role: "assistant", content: "You are welcome." },
			],
			persistedStatus: "idle",
		},
	);
	assert.equal(prunedTwoTurn.interrupted, false);
	assert.ok(!prunedTwoTurn.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn")));

	// Same pruned Turn 1 still respects persistedStatus === "running" for the current turn if it crashed before settling.
	const prunedStillRunning = replayWith(
		[
			{ kind: "user", text: "Check directory" },
			{ kind: "tool_call", call_id: "c_pwd2", args: '{"command":"pwd"}' },
			{ kind: "tool_result", call_id: "c_pwd2", exit_code: 0, duration_s: 0.1 },
			{ kind: "assistant", text: "In /repo." },
		],
		{ items: [], persistedStatus: "running" },
	);
	assert.equal(prunedStillRunning.interrupted, true);
	assert.ok(!prunedStillRunning.entries.some((entry) => entry.kind === "note" && entry.text.includes("pwd")));

	// 10. A genuine historical interruption note in Turn 1 must NOT leave a newly completed Turn 2 stuck in Turn interrupted.
	const recoveredAfterCrash = replayWith(
		[
			{ kind: "user", text: "Turn 1 crashed" },
			{ kind: "tool_call", call_id: "c_lost", args: '{"command":"sleep 10"}' },
			{ kind: "user", text: "Turn 2 succeeds" },
			{ kind: "assistant", text: "Turn 2 completed cleanly." },
		],
		{ items: [], persistedStatus: "idle" },
	);
	assert.equal(recoveredAfterCrash.interrupted, false);
	assert.ok(recoveredAfterCrash.entries.some((entry) => entry.kind === "note" && entry.text.includes("sleep 10")));
});
