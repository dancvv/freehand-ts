import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sessionUiDirectory, trashSession, writeSettings } from "@freehandts/host";
import { FreehandSession, observeSession, parseRpcCommand, type ObservationCursor } from "@freehandts/sdk";

test("a second client can detach and replay a live turn by cursor without submitting again", { timeout: 12_000 }, async (t) => {
	const homeDir = mkdtempSync(join(tmpdir(), "freehand-observe-"));
	const cwd = join(homeDir, "project");
	mkdirSync(cwd);
	t.after(() => rmSync(homeDir, { force: true, recursive: true }));

	let requests = 0;
	let started!: (res: ServerResponse) => void;
	const streaming = new Promise<ServerResponse>(resolve => { started = resolve; });
	const server = createServer((req, res) => {
		req.resume();
		requests++;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write('data: {"type":"response.output_text.delta","delta":"live prefix"}\n\n');
		started(res);
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== "string");

	const owner = FreehandSession.open({ cwd, homeDir, sandbox: "host", hooks: false,
		overrides: { provider: "openai-responses", auth: "none", api_base: `http://127.0.0.1:${address.port}`, stream: true } });
	const turn = owner.submit("One request.");
	const response = await streaming;
	let cursor: ObservationCursor | undefined;
	const before = readFileSync(join(owner.sessionDir, "transcript.json"), "utf8");
	for await (const frame of observeSession(owner.sessionDir)) {
		if (frame.kind === "event" && frame.event["delta"] === "live prefix") {
			cursor = { runId: frame.runId, sequence: frame.sequence };
			break;
		}
	}
	assert.ok(cursor);
	assert.equal(readFileSync(join(owner.sessionDir, "transcript.json"), "utf8"), before);
	const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
	const replay = promisify(execFile)(process.execPath, [cli, "sessions", "follow", basename(owner.sessionDir),
		"--json", "--run", cursor.runId, "--after", String(cursor.sequence)], { env: { ...process.env, FREEHANDTS_HOME: homeDir }, cwd });
	const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Finished." }] };
	response.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", model: "fixture", output: [item] } })}\n\n`);
	assert.equal((await turn).summary, "Finished.");
	const { stdout } = await replay;
	assert.match(stdout, /"turn_result"/);
	assert.doesNotMatch(stdout, /live prefix/);
	assert.match(stdout, /"kind":"closed"/);
	writeSettings({ hooks: { on_session_start: "echo side-effect > rpc-hook-fired" } }, homeDir);
	const rpc = spawnSync(process.execPath, [cli, "--rpc", "--resume", basename(owner.sessionDir)], {
		cwd, env: { ...process.env, FREEHANDTS_HOME: homeDir }, encoding: "utf8",
		input: JSON.stringify({ id: "watch", op: "observe", protocolVersion: 1, cursor }) + "\n",
	});
	assert.equal(rpc.status, 0, rpc.stderr);
	assert.match(rpc.stdout, /"type":"observation"/);
	assert.match(rpc.stdout, /"kind":"closed"/);
	assert.equal(existsSync(join(cwd, "rpc-hook-fired")), false);
	assert.equal(requests, 1);
	await assert.rejects(async () => { for await (const _ of observeSession(owner.sessionDir, { runId: "../escape", sequence: 0 })) {} }, /cursor/);
	assert.throws(() => parseRpcCommand({ op: "observe", protocolVersion: 999 }), /version/);
});

test("observers report lost events and never follow a page symlink or publish in the model's directory", async t => {
	const home = mkdtempSync(join(tmpdir(), "freehand-observe-host-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const session = join(home, "sessions", "demo");
	mkdirSync(session, { recursive: true });
	const store = sessionUiDirectory(session, "observations", home, true);
	assert.equal(existsSync(join(session, ".state", "observation")), false);
	const runId = randomUUID();
	writeFileSync(join(store, "current.json"), JSON.stringify({ version: 1, runId, pid: process.pid }));
	const page = join(store, runId + ".jsonl");
	writeFileSync(page, '{"sequence":8,"kind":"gap"}\n{"sequence":9,"kind":"closed"}\n');
	const frames = [];
	for await (const frame of observeSession(session)) frames.push([frame.kind, frame.sequence]);
	assert.deepEqual(frames, [["gap", 7], ["gap", 8], ["closed", 9]]);
	if (process.platform !== "win32") {
		const outside = join(home, "private");
		writeFileSync(outside, '{"sequence":1,"kind":"closed"}\n');
		rmSync(page);
		symlinkSync(outside, page);
		await assert.rejects(async () => { for await (const _ of observeSession(session)) {} }, /Invalid session observation file/);
	}
	await trashSession(session, home);
	assert.equal(existsSync(store), false);
});

test("a cursor can replay both legacy pages while a newer run uses numbered pages", async t => {
	const home = mkdtempSync(join(tmpdir(), "freehand-legacy-watch-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const session = join(home, "sessions", "demo");
	mkdirSync(session, { recursive: true });
	const store = sessionUiDirectory(session, "observations", home, true);
	const oldId = randomUUID(), currentId = randomUUID();
	writeFileSync(join(store, oldId + ".jsonl.previous"), '{"sequence":7,"kind":"event","event":{"type":"text_delta","delta":"before rotation"}}\n');
	writeFileSync(join(store, oldId + ".jsonl"), '{"sequence":8,"kind":"closed"}\n');
	const current = { version: 2, protocolVersion: 1, runId: currentId, pid: process.pid };
	writeFileSync(join(store, "current.json"), JSON.stringify(current));
	writeFileSync(join(store, currentId + ".0.jsonl"), '{"sequence":1,"kind":"closed"}\n');
	const replay = [];
	for await (const frame of observeSession(session, { runId: oldId, sequence: 6 })) replay.push([frame.runId, frame.sequence, frame.kind]);
	assert.deepEqual(replay, [[oldId, 7, "event"], [oldId, 8, "closed"]]);
	writeFileSync(join(store, "current.json"), JSON.stringify({ ...current, version: 999 }));
	await assert.rejects(observeSession(session).next(), /storage version/);
});
