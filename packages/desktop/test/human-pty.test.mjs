import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSession } from "@freehandts/host";
import { formatPtyUnavailableReason, HumanTerminals } from "../dist/human-pty.js";
import { registerWorkbench } from "../dist/workbench-main.js";
import { workbenchChannels as channels } from "../dist/workbench-protocol.js";

const windows = process.platform === "win32";

async function waitFor(predicate, label, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = predicate();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${label}.`);
}

function createHarness(sessionsById) {
	const handlers = new Map();
	const listeners = new Set();
	const hooks = registerWorkbench({
		handle: (channel, action) => handlers.set(channel, action),
		resolveSession: (id) => {
			const entry = sessionsById.get(id);
			if (!entry) throw new Error("Unknown session.");
			return entry;
		},
		send: (channel, event) => {
			assert.equal(channel, channels.terminalEvent);
			for (const listener of listeners) listener(event);
		},
	});
	const invoke = (channel, payload) => Promise.resolve().then(() => handlers.get(channel)(payload));
	const connectWindow = () => {
		const events = [];
		const listener = (event) => events.push(event);
		listeners.add(listener);
		return {
			events,
			invoke,
			disconnect: () => { listeners.delete(listener); },
		};
	};
	return { hooks, invoke, connectWindow };
}

test("HumanTerminals supports multi-PTY tabs, session isolation, explicit exit codes, restart-in-place, resize, and multi-window survival", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-human-pty-")));
	const dirA = join(root, "work-a");
	const dirB = join(root, "work-b");
	const homeDir = join(root, "home");
	await Promise.all([mkdir(dirA), mkdir(dirB), mkdir(homeDir)]);
	const sessA = createSession({ cwd: dirA, homeDir, interactive: true }).id;
	const sessB = createSession({ cwd: dirB, homeDir, interactive: true }).id;

	const prevShell = process.env.SHELL;
	const prevEnv = process.env.ENV;
	if (!windows) {
		process.env.SHELL = "/bin/sh";
		process.env.ENV = "";
	}
	t.after(() => {
		if (prevShell === undefined) delete process.env.SHELL;
		else process.env.SHELL = prevShell;
		if (prevEnv === undefined) delete process.env.ENV;
		else process.env.ENV = prevEnv;
	});

	const sessions = new Map([
		[sessA, { workdir: dirA, busy: false, snapshotFailure: null, open: () => { throw new Error("unused"); }, undoTurn: async () => {} }],
		[sessB, { workdir: dirB, busy: false, snapshotFailure: null, open: () => { throw new Error("unused"); }, undoTurn: async () => {} }],
	]);
	const { hooks, invoke, connectWindow } = createHarness(sessions);
	t.after(async () => {
		hooks.dispose();
		await rm(root, { recursive: true, force: true });
	});

	const win1 = connectWindow();
	const win2 = connectWindow();

	// Empty list before starting any terminal.
	assert.deepEqual(await invoke(channels.terminals, { sessionId: sessA }), []);
	assert.equal(await invoke(channels.attach, { sessionId: sessA, cols: 80, rows: 24, start: false }), null);

	// Start two independent PTYs in Session A.
	const termA1 = await invoke(channels.attach, { sessionId: sessA, cols: 80, rows: 24, start: true, create: true });
	const termA2 = await invoke(channels.attach, { sessionId: sessA, cols: 80, rows: 24, start: true, create: true });
	assert.notEqual(termA1.id, termA2.id);
	assert.equal(termA1.title, "Terminal 1");
	assert.equal(termA2.title, "Terminal 2");
	assert.equal(termA1.workdir, dirA);
	assert.equal(termA2.workdir, dirA);

	// Both windows receive started events for both terminals.
	assert.deepEqual(
		win2.events.filter((e) => e.kind === "started").map((e) => e.terminal.id),
		[termA1.id, termA2.id],
	);

	// Start one PTY in Session B.
	const termB1 = await invoke(channels.attach, { sessionId: sessB, cols: 80, rows: 24, start: true, create: true });
	assert.equal(termB1.title, "Terminal 1");
	assert.equal(termB1.workdir, dirB);

	// Session listings are strictly isolated.
	assert.deepEqual((await invoke(channels.terminals, { sessionId: sessA })).map((x) => x.id), [termA1.id, termA2.id]);
	assert.deepEqual((await invoke(channels.terminals, { sessionId: sessB })).map((x) => x.id), [termB1.id]);

	// Cross-session attach/input/resize/close are rejected and never touch the other session's PTY.
	assert.equal(await invoke(channels.attach, { sessionId: sessB, id: termA1.id, cols: 80, rows: 24, start: false }), null);
	await assert.rejects(invoke(channels.attach, { sessionId: sessB, id: termA1.id, cols: 80, rows: 24, start: true }), /not found in this session/);
	await assert.rejects(invoke(channels.input, { sessionId: sessB, id: termA1.id, data: "echo oops\n" }), /not found in this session/);
	await assert.rejects(invoke(channels.resize, { sessionId: sessB, id: termA1.id, cols: 90, rows: 30 }), /not found in this session/);
	await assert.rejects(invoke(channels.close, { sessionId: sessB, id: termA1.id }), /not found in this session/);

	// Independent state & output in termA1, termA2, and termB1.
	const line = (cmd) => `${cmd}${windows ? "\r\n" : "\n"}`;
	await invoke(channels.input, { sessionId: sessA, id: termA1.id, data: line(windows ? "echo A1_TOKEN_101" : "printf 'A1_TOKEN_%s\\n' 101") });
	await invoke(channels.input, { sessionId: sessA, id: termA2.id, data: line(windows ? "echo A2_TOKEN_202" : "printf 'A2_TOKEN_%s\\n' 202") });
	await invoke(channels.input, { sessionId: sessB, id: termB1.id, data: line(windows ? "echo B1_TOKEN_303" : "printf 'B1_TOKEN_%s\\n' 303") });

	await waitFor(() => win1.events.some((e) => e.kind === "data" && e.id === termA1.id && e.data.includes("A1_TOKEN_101")), "A1 output");
	await waitFor(() => win1.events.some((e) => e.kind === "data" && e.id === termA2.id && e.data.includes("A2_TOKEN_202")), "A2 output");
	await waitFor(() => win1.events.some((e) => e.kind === "data" && e.id === termB1.id && e.data.includes("B1_TOKEN_303")), "B1 output");

	// Reattaching by session+terminal ID replays only that terminal's scrollback without affecting siblings.
	const reattachA1 = await invoke(channels.attach, { sessionId: sessA, id: termA1.id, cols: 80, rows: 24, start: false });
	const reattachA2 = await invoke(channels.attach, { sessionId: sessA, id: termA2.id, cols: 80, rows: 24, start: false });
	assert.ok(reattachA1.output.includes("A1_TOKEN_101") && !reattachA1.output.includes("A2_TOKEN_202"));
	assert.ok(reattachA2.output.includes("A2_TOKEN_202") && !reattachA2.output.includes("A1_TOKEN_101"));

	// Real PTY resize on termA1.
	if (!windows) {
		await invoke(channels.resize, { sessionId: sessA, id: termA1.id, cols: 111, rows: 33 });
		await invoke(channels.input, { sessionId: sessA, id: termA1.id, data: "printf 'SZ:'; stty size\n" });
		await waitFor(async () => {
			const snap = await invoke(channels.attach, { sessionId: sessA, id: termA1.id, cols: 111, rows: 33, start: false });
			return snap.output.includes("SZ:33 111");
		}, "resized stty size");
	}

	// Explicit non-zero exit code in termA2 leaves termA1 running.
	await invoke(channels.input, { sessionId: sessA, id: termA2.id, data: line("exit 7") });
	const exitEvent = await waitFor(
		() => win2.events.find((e) => e.kind === "exit" && e.sessionId === sessA && e.id === termA2.id),
		"termA2 exit 7",
	);
	assert.equal(exitEvent.exitCode, 7);
	const listAfterExit = await invoke(channels.terminals, { sessionId: sessA });
	assert.deepEqual(listAfterExit.map(({ id, title, exitCode }) => ({ id, title, exitCode })), [
		{ id: termA1.id, title: "Terminal 1", exitCode: null },
		{ id: termA2.id, title: "Terminal 2", exitCode: 7 },
	]);
	await assert.rejects(invoke(channels.input, { sessionId: sessA, id: termA2.id, data: "echo dead\n" }), /closed/);

	// Restarting exited termA2 replaces it in place with same title & position, keeping termA1 running.
	const restartedA2 = await invoke(channels.attach, { sessionId: sessA, id: termA2.id, cols: 80, rows: 24, start: true });
	assert.notEqual(restartedA2.id, termA2.id);
	assert.equal(restartedA2.title, "Terminal 2");
	assert.equal(restartedA2.exitCode, null);
	assert.deepEqual(
		(await invoke(channels.terminals, { sessionId: sessA })).map(({ id, title, exitCode }) => ({ id, title, exitCode })),
		[
			{ id: termA1.id, title: "Terminal 1", exitCode: null },
			{ id: restartedA2.id, title: "Terminal 2", exitCode: null },
		],
	);

	// Simulating closing Window 1 & Window 2 preserves all PTYs in the service; Window 3 reattaches seamlessly.
	win1.disconnect();
	win2.disconnect();
	const win3 = connectWindow();
	const survivingA = await invoke(channels.terminals, { sessionId: sessA });
	assert.deepEqual(survivingA.map((x) => x.id), [termA1.id, restartedA2.id]);
	await invoke(channels.input, { sessionId: sessA, id: termA1.id, data: line(windows ? "echo SURVIVED_404" : "printf 'SURVIVED_%s\\n' 404") });
	await waitFor(() => win3.events.some((e) => e.kind === "data" && e.id === termA1.id && e.data.includes("SURVIVED_404")), "survived output");

	// Closing termA1 removes ONLY termA1; restartedA2 and termB1 keep running.
	await invoke(channels.close, { sessionId: sessA, id: termA1.id });
	assert.ok(win3.events.some((e) => e.kind === "closed" && e.sessionId === sessA && e.id === termA1.id));
	assert.deepEqual((await invoke(channels.terminals, { sessionId: sessA })).map((x) => x.id), [restartedA2.id]);
	assert.deepEqual((await invoke(channels.terminals, { sessionId: sessB })).map((x) => x.id), [termB1.id]);

	await invoke(channels.input, { sessionId: sessA, id: restartedA2.id, data: line(windows ? "echo STILL_ALIVE_505" : "printf 'STILL_ALIVE_%s\\n' 505") });
	await waitFor(() => win3.events.some((e) => e.kind === "data" && e.id === restartedA2.id && e.data.includes("STILL_ALIVE_505")), "A2 still alive");

	// Closing last terminal in Session A resets title numbering for a fresh open.
	await invoke(channels.close, { sessionId: sessA, id: restartedA2.id });
	assert.deepEqual(await invoke(channels.terminals, { sessionId: sessA }), []);
	const reopenedA = await invoke(channels.attach, { sessionId: sessA, cols: 80, rows: 24, start: true });
	assert.equal(reopenedA.title, "Terminal 1");
});

test("HumanTerminals enforces the 12-terminal service cap while allowing in-place restart of an exited terminal", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-human-pty-cap-")));
	const dir = join(root, "work");
	const homeDir = join(root, "home");
	await Promise.all([mkdir(dir), mkdir(homeDir)]);
	const sid = createSession({ cwd: dir, homeDir, interactive: true }).id;

	const prevShell = process.env.SHELL;
	const prevEnv = process.env.ENV;
	if (!windows) {
		process.env.SHELL = "/bin/sh";
		process.env.ENV = "";
	}
	t.after(() => {
		if (prevShell === undefined) delete process.env.SHELL;
		else process.env.SHELL = prevShell;
		if (prevEnv === undefined) delete process.env.ENV;
		else process.env.ENV = prevEnv;
	});

	const sessions = new Map([
		[sid, { workdir: dir, busy: false, snapshotFailure: null, open: () => { throw new Error("unused"); }, undoTurn: async () => {} }],
	]);
	const { hooks, invoke, connectWindow } = createHarness(sessions);
	t.after(async () => {
		hooks.dispose();
		await rm(root, { recursive: true, force: true });
	});
	const win = connectWindow();

	const opened = [];
	for (let i = 0; i < 12; i++) {
		opened.push(await invoke(channels.attach, { sessionId: sid, cols: 80, rows: 24, start: true, create: true }));
	}
	assert.equal((await invoke(channels.terminals, { sessionId: sid })).length, 12);
	await assert.rejects(
		invoke(channels.attach, { sessionId: sid, cols: 80, rows: 24, start: true, create: true }),
		/maximum 12/,
	);

	// Exit one terminal (exit 0) and verify in-place restart still works at the 12-terminal cap.
	await invoke(channels.input, { sessionId: sid, id: opened[0].id, data: windows ? "exit 0\r\n" : "exit 0\n" });
	await waitFor(() => win.events.some((e) => e.kind === "exit" && e.id === opened[0].id && e.exitCode === 0), "exit 0");
	const restarted = await invoke(channels.attach, { sessionId: sid, id: opened[0].id, cols: 80, rows: 24, start: true });
	assert.equal(restarted.title, "Terminal 1");
	assert.equal(restarted.exitCode, null);
	assert.equal((await invoke(channels.terminals, { sessionId: sid })).length, 12);
});

test("HumanTerminals reports clean capability errors, never leaks raw import errors, and never caches rejected imports", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-human-pty-cap-err-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "work");
	const homeDir = join(root, "home");
	await Promise.all([mkdir(dir), mkdir(homeDir)]);
	const sid = createSession({ cwd: dir, homeDir, interactive: true }).id;

	const rawLeakRe = /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_DLOPEN_FAILED|Cannot find package|\/secret\/path/;

	// 1. Missing @lydell/node-pty error formatting.
	const missingErr = Object.assign(
		new Error("Cannot find package '@lydell/node-pty' imported from /secret/path/dist/web/web-server.mjs"),
		{ code: "ERR_MODULE_NOT_FOUND" },
	);
	const missingMsg = formatPtyUnavailableReason(missingErr, "linux", "x64");
	assert.match(missingMsg, /Interactive terminal is unavailable in this installation/);
	assert.match(missingMsg, /linux-x64/);
	assert.match(missingMsg, /--omit=optional/);
	assert.doesNotMatch(missingMsg, rawLeakRe);

	// 2. Unsupported platform formatting.
	const unsupportedMsg = formatPtyUnavailableReason(
		new Error("The @lydell/node-pty package currently does not support your platform: freebsd-x64"),
		"freebsd",
		"x64",
	);
	assert.match(unsupportedMsg, /not available for freebsd-x64/);
	assert.doesNotMatch(unsupportedMsg, rawLeakRe);

	// 3. Native dlopen / node-pty loadNativeModule failure formatting.
	const dlopenErr = Object.assign(new Error("dlopen(/secret/path/pty.node): symbol not found"), { code: "ERR_DLOPEN_FAILED" });
	const dlopenMsg = formatPtyUnavailableReason(dlopenErr, "linux", "arm64");
	assert.match(dlopenMsg, /could not be loaded for linux-arm64/);
	assert.doesNotMatch(dlopenMsg, rawLeakRe);

	const nativeMsg = formatPtyUnavailableReason(
		new Error("Failed to load native module: pty.node, checked: prebuilds/linux-x64: Error: bad elf"),
		"linux",
		"x64",
	);
	assert.match(nativeMsg, /could not be loaded for linux-x64/);

	// 4. Rejected import is NOT cached; subsequent recovery succeeds and then caches the working module (incl. CJS default fallback).
	let calls = 0;
	let shouldFail = true;
	const fakePty = {
		onData: () => {},
		onExit: () => {},
		write: () => {},
		resize: () => {},
		kill: () => {},
	};
	const importer = async () => {
		calls += 1;
		if (shouldFail) throw missingErr;
		return { default: { spawn: () => fakePty } };
	};

	const handlers = new Map();
	const hooks = registerWorkbench({
		handle: (channel, action) => handlers.set(channel, action),
		resolveSession: () => ({
			workdir: dir,
			busy: false,
			snapshotFailure: null,
			open: () => { throw new Error("unused"); },
			undoTurn: async () => {},
		}),
		send: () => {},
		importPty: importer,
	});
	t.after(() => hooks.dispose());

	const capFail1 = await handlers.get(channels.terminalCapability)();
	assert.equal(capFail1.available, false);
	assert.match(capFail1.reason, /Interactive terminal is unavailable/);
	assert.doesNotMatch(capFail1.reason, rawLeakRe);
	assert.equal(calls, 1);

	await assert.rejects(
		() => Promise.resolve(handlers.get(channels.attach)({ sessionId: sid, cols: 80, rows: 24, start: true, create: true })),
		(err) => {
			assert.match(err.message, /Interactive terminal is unavailable/);
			assert.doesNotMatch(err.message, rawLeakRe);
			return true;
		},
	);
	assert.equal(calls, 2, "failed import must not be cached");

	// Non-starting peek still succeeds without triggering PTY import.
	assert.equal(await handlers.get(channels.attach)({ sessionId: sid, cols: 80, rows: 24, start: false }), null);
	assert.equal(calls, 2);

	// Now importer succeeds with CJS default.spawn fallback -> cached on subsequent calls.
	shouldFail = false;
	const capOk = await handlers.get(channels.terminalCapability)();
	assert.deepEqual(capOk, { available: true });
	assert.equal(calls, 3);

	const attached = await handlers.get(channels.attach)({ sessionId: sid, cols: 80, rows: 24, start: true, create: true });
	assert.equal(attached.title, "Terminal 1");
	assert.equal(calls, 3, "successful import must be cached");

	// Direct real HumanTerminals availability check on this supported host.
	const real = new HumanTerminals(() => {});
	t.after(() => real.dispose());
	assert.deepEqual(await real.availability(), { available: true });
});

test("HumanTerminals cancels delayed SIGKILL escalation once PTY reports exit during or after close/dispose", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-human-pty-shutdown-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "work");
	const homeDir = join(root, "home");
	await Promise.all([mkdir(dir), mkdir(homeDir)]);
	const sid = createSession({ cwd: dir, homeDir, interactive: true }).id;

	const spawned = [];
	let mode = "sync-exit";
	const importPty = async () => ({
		spawn: () => {
			let onExitCb = null;
			const signals = [];
			const proc = {
				mode,
				signals,
				onData: () => {},
				onExit: (cb) => {
					onExitCb = cb;
				},
				write: () => {},
				resize: () => {},
				kill: (sig) => {
					signals.push(sig ?? "DEFAULT");
					if (proc.mode === "sync-exit" && signals.length === 1) {
						onExitCb?.({ exitCode: 0, signal: 15 });
					} else if (proc.mode === "delayed-exit" && signals.length === 1) {
						setTimeout(() => {
							onExitCb?.({ exitCode: 0, signal: 15 });
						}, 15);
					}
				},
			};
			spawned.push(proc);
			return proc;
		},
	});

	const service = new HumanTerminals(() => {}, importPty);
	t.after(() => service.dispose());

	// 1. Synchronous exit callback firing inside `pty.kill()` during `close()` must NOT schedule or fire SIGKILL after 150ms.
	mode = "sync-exit";
	const t1 = await service.attach({
		sessionId: sid,
		resolveWorkdir: () => dir,
		size: { cols: 80, rows: 24 },
		start: true,
		create: true,
	});
	assert.ok(t1);
	service.close(sid, dir, t1.id);

	// 2. Asynchronous exit callback arriving 15ms after `close()` (after session map deletion) cancels the 150ms escalation timer.
	mode = "delayed-exit";
	const t2 = await service.attach({
		sessionId: sid,
		resolveWorkdir: () => dir,
		size: { cols: 80, rows: 24 },
		start: true,
		create: true,
	});
	assert.ok(t2);
	service.close(sid, dir, t2.id);

	// 3. Unresponsive PTY that ignores the initial terminate signal still escalates to SIGKILL on non-Windows.
	mode = "hang";
	const t3 = await service.attach({
		sessionId: sid,
		resolveWorkdir: () => dir,
		size: { cols: 80, rows: 24 },
		start: true,
		create: true,
	});
	assert.ok(t3);
	service.dispose();

	await new Promise((resolve) => setTimeout(resolve, 230));
	assert.deepEqual(spawned[0].signals, ["DEFAULT"], "sync-exiting PTY must receive only the initial kill signal");
	assert.deepEqual(spawned[1].signals, ["DEFAULT"], "fast-exiting PTY must cancel the 150ms SIGKILL timer");
	if (windows) {
		assert.deepEqual(spawned[2].signals, ["DEFAULT"]);
	} else {
		assert.deepEqual(spawned[2].signals, ["DEFAULT", "SIGKILL"], "unresponsive PTY must still escalate to SIGKILL");
	}
});
