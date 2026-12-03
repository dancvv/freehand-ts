import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FreehandSession } from "@freehand/sdk";
import { readHistory } from "../dist/history.js";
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
		...([safe, foreign, link].flatMap((output) => [
			{ kind: "tool_call", args: JSON.stringify({ command }) },
			{ kind: "tool_result", output, exit_code: 0, duration_s: 0.1 },
		])),
		{ kind: "tool_call", args: '{"command":"sleep 5"}' },
		{ kind: "interrupt" },
		{ kind: "assistant", text: "<img src=x> is text." },
	];
	writeFileSync(join(logs, "journal.jsonl"), journal.map((row) => JSON.stringify(row)).join("\n") + "\n{");
	const result = readHistory({ directory, items: [], provider: "openai-responses" });
	assert.deepEqual(result, [
		{ kind: "user", text: "Hello" },
		{ kind: "tool", command, status: "Exit 0 · 0.1s", output: "hello" },
		{ kind: "tool", command, status: "Exit 0 · 0.1s", output: "" },
		{ kind: "tool", command, status: "Exit 0 · 0.1s", output: "" },
		{ kind: "tool", command: "sleep 5", status: "Stopped", output: "" },
		{ kind: "note", text: "Stopped" },
		{ kind: "assistant", text: "<img src=x> is text." },
	]);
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

test("create, scope and restore sessions using Freehand's home and project directories", async (t) => {
	const root = folder(t);
	const previous = process.env.FREEHAND_HOME;
	const home = join(root, "home");
	mkdirSync(home);
	writeFileSync(join(home, "config.json"), '{"sandbox":"host"}');
	process.env.FREEHAND_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHAND_HOME;
		else process.env.FREEHAND_HOME = previous;
	});
	const project = join(root, "project");
	mkdirSync(project);
	const state = join(root, "desktop", "workspace.json");
	const workspace = new DesktopWorkspace(state);
	const standalone = workspace.newSession();
	assert.equal(standalone.project, null);
	assert.equal(standalone.session.meter.workdir, join(home, "workspaces", standalone.session.meter.sessionId));
	assert.equal(workspace.setProject(project).recent.length, 0);
	const created = workspace.newSession();
	const id = created.session.meter.sessionId;
	assert.equal(created.session.meter.workdir, projectPath(project));
	assert.equal(created.recent[0].id, id);
	assert.equal(new DesktopWorkspace(state).view().session.meter.sessionId, id);
	assert.equal(workspace.setProject(null).recent.length, 2);
	assert.equal(workspace.openSession(standalone.session.meter.sessionId).session.meter.sessionId, standalone.session.meter.sessionId);
	assert.equal(workspace.resumeCommand(), `freehand --resume ${standalone.session.meter.sessionId}`);
	let release;
	t.mock.method(FreehandSession.prototype, "undoTurn", () => new Promise(resolve => { release = resolve; }));
	const undo = workspace.workbenchSession(standalone.session.meter.sessionId).undoTurn("checkpoint");
	assert.equal(workspace.busy, true);
	assert.throws(() => workspace.setProject(project), /current session change/);
	release();
	await undo;
	assert.equal(workspace.busy, false);
});
