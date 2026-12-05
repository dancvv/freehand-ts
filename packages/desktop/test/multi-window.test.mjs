import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionUiDirectory } from "@freehandts/host";
import { resolveGlobalShortcut } from "../dist/composer-keymap.js";
import { listWindowDraftSlots, readDraft, saveDraft } from "../dist/composer-store.js";
import { emptyContent } from "../dist/composer-types.js";
import { loadNavigationState, saveNavigationState } from "../dist/navigation-store.js";
import { projectPath } from "../dist/paths.js";
import { LocalQuoteStore, quoteStorageKey } from "../dist/quote-draft.js";
import { SessionUiStore, sessionUiStorageKey } from "../dist/session-state.js";
import {
	DEFAULT_WINDOW_ID,
	WindowLifecycleCoordinator,
	assertSessionTargetField,
	assertWindowSelectedSession,
	authorizeIpcFrame,
	journalByteSize,
	reconcilePersistedFollowUp,
	wasMessageJournaledAfter,
} from "../dist/window-state.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function makeTempDir(t, prefix = "freehand-multiwin-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function withIsolatedHome(t, root, config = { sandbox: "host" }) {
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify(config));
	const previous = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previous;
	});
	return home;
}

test("per-window navigation, same-session draft isolation, close recovery, and late-write CAS protection", async (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const projectA = join(root, "proj-a");
	const projectB = join(root, "proj-b");
	mkdirSync(projectA);
	mkdirSync(projectB);

	const updates = [];
	const stateFile = join(root, "profile", "workspace.json");
	const workspace = new DesktopWorkspace(stateFile, (event) => updates.push(event));

	const winA = workspace.registerWindow();
	assert.equal(winA, DEFAULT_WINDOW_ID);
	workspace.runInWindow(winA, () => workspace.setProject(projectA));
	const sessionA = workspace.runInWindow(winA, () => workspace.newSession()).session.meter.sessionId;
	const sessionOther = workspace.runInWindow(winA, () => workspace.newSession()).session.meter.sessionId;
	workspace.runInWindow(winA, () => workspace.openSession(sessionA));

	// Open second window seeded from winA.
	const winB = workspace.registerWindow(winA);
	assert.notEqual(winB, winA);
	assert.equal(workspace.view(winB).project, projectPath(projectA));
	assert.equal(workspace.selectedSession(winB), null);

	// Both windows open the same session A.
	workspace.runInWindow(winB, () => workspace.openSession(sessionA));
	assert.equal(workspace.selectedSession(winA), sessionA);
	assert.equal(workspace.selectedSession(winB), sessionA);

	// Save independent unsent drafts on the SAME session from winA and winB.
	const saveA1 = await workspace.runInWindow(winA, () =>
		workspace.saveDraft({ sessionId: sessionA, version: 0, content: { ...emptyContent, text: "Draft from Window A" } }),
	);
	const saveB1 = await workspace.runInWindow(winB, () =>
		workspace.saveDraft({ sessionId: sessionA, version: 0, content: { ...emptyContent, text: "Draft from Window B" } }),
	);
	assert.deepEqual(saveA1, { kind: "saved", version: 1 });
	assert.deepEqual(saveB1, { kind: "saved", version: 1 });

	assert.equal(workspace.view(winA).session.draft.text, "Draft from Window A");
	assert.equal(workspace.view(winB).session.draft.text, "Draft from Window B");

	// Switching winA to sessionOther and projectB must NOT affect winB's navigation, selection generation, or draft.
	assert.deepEqual(workspace.view(winA).tabs.map(item => item.id), [sessionA, sessionOther]);
	assert.deepEqual(workspace.view(winB).tabs.map(item => item.id), [sessionA]);
	const winBGenBefore = workspace.runInWindow(winB, () => workspace.selectionGeneration());
	workspace.runInWindow(winA, () => workspace.openSession(sessionOther));
	workspace.runInWindow(winA, () => workspace.setProject(projectB));
	assert.equal(workspace.selectedSession(winA), null);
	assert.deepEqual(workspace.view(winA).tabs, []);
	assert.equal(workspace.view(winA).project, projectPath(projectB));
	assert.equal(workspace.selectedSession(winB), sessionA);
	assert.equal(workspace.view(winB).project, projectPath(projectA));
	assert.equal(workspace.runInWindow(winB, () => workspace.selectionGeneration()), winBGenBefore);
	assert.equal(workspace.view(winB).session.draft.text, "Draft from Window B");

	// Late write on winB with stale version 0 must return conflict and never overwrite version 1.
	const staleWrite = await workspace.runInWindow(winB, () =>
		workspace.saveDraft({ sessionId: sessionA, version: 0, content: { ...emptyContent, text: "Stale overwrite" } }),
	);
	assert.equal(staleWrite.kind, "conflict");
	assert.equal(staleWrite.current.text, "Draft from Window B");
	assert.equal(staleWrite.current.version, 1);

	const remembered = workspace.runInWindow(winA, () => workspace.selectRegisteredProject(projectA));
	assert.equal(remembered.session.meter.sessionId, sessionOther);
	assert.deepEqual(remembered.tabs.map(item => item.id), [sessionA, sessionOther]);
	assert.equal(workspace.view(winB).session.meter.sessionId, sessionA);

	// Returning winA to sessionA still shows winA's own draft untouched.
	const winABack = workspace.runInWindow(winA, () => workspace.openSession(sessionA));
	assert.equal(winABack.session.draft.text, "Draft from Window A");

	// Closing winB while winA stays open preserves winB's draft in followUps (reason: closed-window)
	// and cleans up winB's secondary draft slot without clobbering winA's composer draft.
	const sessionDirA = join(home, "sessions", sessionA);
	assert.deepEqual(listWindowDraftSlots(sessionDirA, home), [winB]);
	await workspace.unregisterWindow(winB);
	assert.deepEqual(listWindowDraftSlots(sessionDirA, home), []);

	const afterClose = workspace.view(winA);
	assert.equal(afterClose.session.draft.text, "Draft from Window A");
	assert.equal(afterClose.followUps.length, 1);
	assert.equal(afterClose.followUps[0].text, "Draft from Window B");
	assert.equal(afterClose.followUps[0].state, "draft");
	assert.equal(afterClose.followUps[0].reason, "closed-window");

	// Restarting from persisted state recovers both winA's composer draft and winB's preserved follow-up draft.
	const restarted = new DesktopWorkspace(stateFile);
	restarted.registerWindow();
	const restoredView = restarted.openSession(sessionA);
	assert.equal(restoredView.session.draft.text, "Draft from Window A");
	assert.equal(restoredView.followUps.length, 1);
	assert.equal(restoredView.followUps[0].text, "Draft from Window B");
	assert.equal(restoredView.followUps[0].reason, "closed-window");

	// Also verify orphaned secondary draft file recovery after a simulated hard crash.
	const orphanDraft = await saveDraft(sessionDirA, 0, { ...emptyContent, text: "Crashed window draft" }, home, "window-99");
	assert.equal(orphanDraft.kind, "saved");
	assert.ok(existsSync(join(sessionUiDirectory(sessionDirA, "drafts", home), "ui-draft.window-99.json")));
	const afterCrash = new DesktopWorkspace(stateFile);
	await afterCrash.reconcileOrphanedWindowDrafts([{ id: "window-99", project: null, selected: sessionA, tabs: [sessionA] }]);
	assert.deepEqual(listWindowDraftSlots(sessionDirA, home), []);
	assert.ok(afterCrash.openSession(sessionA).followUps.some((item) => item.text === "Crashed window draft" && item.reason === "closed-window"));
	assert.equal(readDraft(sessionDirA, home).text, "Draft from Window A");
});

test("multi-instance concurrent workspace.json writes preserve both instances' projects and drafts via locked 3-way merge", (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const projA = join(root, "proj-a");
	const projB = join(root, "proj-b");
	mkdirSync(projA);
	mkdirSync(projB);
	const stateFile = join(root, "shared", "workspace.json");

	// Seed initial state with one session so drafts reference a valid session ID.
	const seed = new DesktopWorkspace(stateFile);
	seed.setProject(projA);
	const sid = seed.newSession().session.meter.sessionId;

	// Two instances load the exact same base snapshot concurrently.
	const inst1 = new DesktopWorkspace(stateFile);
	const inst2 = new DesktopWorkspace(stateFile);

	// Instance 1 adds projB and saves; Instance 2 adds a draft for sid and saves.
	inst1.ensureProject(projB);
	const base2 = loadNavigationState({ stateFile, sessionsRoot: join(home, "sessions") });
	saveNavigationState({
		stateFile,
		project: projectPath(projA),
		projects: [projectPath(projA)],
		selected: sid,
		tabs: [sid],
		drafts: new Map([[sid, [{ id: "from-inst2", text: "Instance 2 draft", state: "draft" }]]]),
		base: { projects: [projectPath(projA)], draftKeys: [] },
	});
	// Instance 1 also saves a different draft without knowing about inst2's write yet.
	const loadedBefore = JSON.parse(readFileSync(stateFile, "utf8"));
	assert.ok(loadedBefore.projects.includes(projectPath(projB)), "projB from inst1 must survive inst2's merge");
	assert.ok(loadedBefore.drafts.some((d) => d.id === "from-inst2"), "draft from inst2 must be persisted");

	// Now inst1 saves another draft using its older base — must preserve inst2's draft too!
	inst1.submit({ sessionId: sid, content: { ...emptyContent, text: "Instance 1 draft" }, draftOnly: true });
	const finalDisk = JSON.parse(readFileSync(stateFile, "utf8"));
	assert.ok(finalDisk.projects.includes(projectPath(projA)));
	assert.ok(finalDisk.projects.includes(projectPath(projB)));
	assert.ok(finalDisk.drafts.some((d) => d.id === "from-inst2"), "inst2 draft must not be clobbered by inst1");
	assert.ok(finalDisk.drafts.some((d) => d.text === "Instance 1 draft"), "inst1 draft must be persisted");
	assert.ok(base2.projects.includes(projectPath(projB)));
	assert.ok(inst2.view().projects.includes(projectPath(projA)));
});

test("persisted queued/steering vs next-turn vs crash-unconfirmed delivery states reconcile accurately without duplicate resend", async (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const proj = join(root, "proj");
	mkdirSync(proj);
	const stateFile = join(root, "profile", "workspace.json");

	const seed = new DesktopWorkspace(stateFile);
	seed.setProject(proj);
	const sid = seed.newSession().session.meter.sessionId;
	const sessionDir = join(home, "sessions", sid);
	mkdirSync(join(sessionDir, "log"), { recursive: true });
	const journalPath = join(sessionDir, "log", "journal.jsonl");
	writeFileSync(
		journalPath,
		[
			JSON.stringify({ kind: "user", text: "Initial question" }),
			JSON.stringify({ kind: "turn_end", status: "replied" }),
		].join("\n") + "\n",
	);
	const offsetBeforeSettledSteer = journalByteSize(sessionDir);

	// Append one steering message that WAS journaled AND settled before the crash.
	writeFileSync(
		journalPath,
		[
			JSON.stringify({ kind: "user", text: "Already delivered steer", queued: true, steered: true }),
			JSON.stringify({ kind: "turn_end", status: "replied" }),
		].join("\n") + "\n",
		{ flag: "a" },
	);
	const offsetBeforeChain = journalByteSize(sessionDir);

	// Append MARK_CHAIN that reached provider (user journaled) with NO turn_end before SIGKILL!
	writeFileSync(
		journalPath,
		JSON.stringify({ kind: "user", text: "MARK_CHAIN" }) + "\n",
		{ flag: "a" },
	);
	assert.equal(wasMessageJournaledAfter(sessionDir, offsetBeforeSettledSteer, "Already delivered steer"), true);
	assert.equal(wasMessageJournaledAfter(sessionDir, offsetBeforeChain, "MARK_CHAIN"), true);
	assert.equal(wasMessageJournaledAfter(sessionDir, offsetBeforeChain, "Never journaled steer"), false);

	// Spawn a live dummy process to verify live-owner PIDs are NOT falsely marked crashed.
	const liveChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	t.after(() => {
		if (liveChild.exitCode === null) liveChild.kill();
	});
	const deadPid = 999_999_991;

	// Write a crashed workspace.json containing all delivery cases + a legacy plain draft.
	writeFileSync(
		stateFile,
		JSON.stringify({
			version: 2,
			ownerPid: deadPid,
			project: projectPath(proj),
			projects: [projectPath(proj)],
			selected: sid,
			tabs: [sid],
			drafts: [
				{
					sessionId: sid,
					id: "chain-started-unsettled",
					text: "MARK_CHAIN",
					state: "started",
					origin: "next-turn",
					ownerPid: deadPid,
					journalBytes: offsetBeforeChain,
				},
				{
					sessionId: sid,
					id: "tail-never-sent",
					text: "MARK_TAIL",
					state: "next",
					origin: "next-turn",
					ownerPid: deadPid,
					journalBytes: offsetBeforeChain,
				},
				{
					sessionId: sid,
					id: "steer-unconfirmed",
					text: "Never journaled steer",
					state: "queued",
					origin: "steering",
					ownerPid: deadPid,
					journalBytes: offsetBeforeChain,
				},
				{
					sessionId: sid,
					id: "steer-delivered",
					text: "Already delivered steer",
					state: "queued",
					origin: "steering",
					ownerPid: deadPid,
					journalBytes: offsetBeforeSettledSteer,
				},
				{
					sessionId: sid,
					id: "live-other-pid",
					text: "Owned by another live PID",
					state: "queued",
					origin: "steering",
					ownerPid: liveChild.pid,
					journalBytes: offsetBeforeChain,
				},
				{
					sessionId: sid,
					id: "legacy-plain",
					text: "legacy plain words",
				},
			],
		}),
	);

	// Verify pure reconciliation helper first.
	assert.equal(
		reconcilePersistedFollowUp(
			{ sessionId: sid, id: "x", text: "Already delivered steer", state: "queued", ownerPid: deadPid, journalBytes: offsetBeforeSettledSteer },
			sessionDir,
		),
		null,
	);

	// Load workspace after crash and inspect reconciled follow-ups + interrupted session state.
	const recovered = new DesktopWorkspace(stateFile);
	const recoveredView = recovered.view();
	assert.equal(recoveredView.session.interrupted, true, "Unsettled turn after SIGKILL must mark session interrupted (not Ready)");
	assert.ok(
		recoveredView.session.entries.some((e) => e.kind === "note" && e.text.includes("Interrupted turn before reply completed")),
		"History must include interruption note when turn started without turn_end",
	);

	const items = recoveredView.followUps;
	assert.equal(items.length, 5, "Already-settled steering message must be omitted to prevent duplicate resend");

	const chainItem = items.find((i) => i.id === "chain-started-unsettled");
	assert.equal(chainItem?.state, "started");
	assert.equal(chainItem?.origin, "next-turn");

	const tailItem = items.find((i) => i.id === "tail-never-sent");
	assert.equal(tailItem?.state, "draft");
	assert.equal(tailItem?.reason, "stopped");
	assert.equal(tailItem?.origin, "next-turn");

	const unconfirmedItem = items.find((i) => i.id === "steer-unconfirmed");
	assert.equal(unconfirmedItem?.state, "unconfirmed");
	assert.equal(unconfirmedItem?.origin, "steering");

	const liveItem = items.find((i) => i.id === "live-other-pid");
	assert.equal(liveItem?.state, "queued");

	const legacyItem = items.find((i) => i.id === "legacy-plain");
	assert.equal(legacyItem?.state, "draft");
	assert.equal(legacyItem?.origin, undefined);

	// Dismissing the started and unconfirmed items removes them cleanly and persists.
	recovered.dismissFollowUp({ sessionId: sid, id: "chain-started-unsettled" });
	recovered.dismissFollowUp({ sessionId: sid, id: "steer-unconfirmed" });
	assert.equal(recovered.view().followUps.some((i) => i.id === "chain-started-unsettled"), false);
	assert.equal(recovered.view().followUps.some((i) => i.id === "steer-unconfirmed"), false);
	const afterDismiss = new DesktopWorkspace(stateFile);
	assert.equal(afterDismiss.view().followUps.some((i) => i.id === "chain-started-unsettled"), false);
	assert.equal(afterDismiss.view().followUps.some((i) => i.id === "steer-unconfirmed"), false);

	liveChild.kill();
	await once(liveChild, "exit");
});

test("historyActionsHost isolates restored rewind drafts and selection checks per requesting window", async (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const proj = join(root, "hist-proj");
	mkdirSync(proj);
	const stateFile = join(root, "profile", "workspace.json");
	const workspace = new DesktopWorkspace(stateFile);

	const winA = workspace.registerWindow();
	workspace.runInWindow(winA, () => workspace.setProject(proj));
	const sessionA = workspace.runInWindow(winA, () => workspace.newSession()).session.meter.sessionId;
	const sessionB = workspace.runInWindow(winA, () => workspace.newSession()).session.meter.sessionId;
	workspace.runInWindow(winA, () => workspace.openSession(sessionA));

	const winB = workspace.registerWindow(winA);
	workspace.runInWindow(winB, () => workspace.openSession(sessionA));

	// Both windows have independent drafts on sessionA.
	await workspace.runInWindow(winA, () =>
		workspace.saveDraft({ sessionId: sessionA, version: 0, content: { ...emptyContent, text: "WinA existing draft" } }),
	);
	await workspace.runInWindow(winB, () =>
		workspace.saveDraft({ sessionId: sessionA, version: 0, content: { ...emptyContent, text: "WinB existing draft" } }),
	);

	// Seed a simple 1-turn transcript/journal on sessionA so rewind works without a model call.
	const sessionDirA = join(home, "sessions", sessionA);
	mkdirSync(join(sessionDirA, "log"), { recursive: true });
	writeFileSync(
		join(sessionDirA, "transcript.json"),
		JSON.stringify({
			items: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "Original user prompt" }] },
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Assistant answer" }] },
			],
		}),
	);
	writeFileSync(
		join(sessionDirA, "log", "journal.jsonl"),
		[
			JSON.stringify({ kind: "user", text: "Original user prompt" }),
			JSON.stringify({ kind: "assistant", text: "Assistant answer" }),
			JSON.stringify({ kind: "turn_end", status: "replied" }),
		].join("\n") + "\n",
	);

	const { HistoryActionsService } = await import("../dist/history-actions-main.js");
	const service = new HistoryActionsService(workspace.historyActionsHost());

	// Switch winA away to sessionB: winA cannot inspect/rewind sessionA, while winB still can.
	workspace.runInWindow(winA, () => workspace.openSession(sessionB));
	assert.throws(() => workspace.runInWindow(winA, () => service.inspect({ sessionId: sessionA })), /selected session changed/);

	const rewoundInB = await workspace.runInWindow(winB, () =>
		service.rewind({ sessionId: sessionA, n: 0, what: "conversation", draftVersion: 1 }),
	);
	assert.equal(rewoundInB.draft.text, "Original user prompt\n\nWinB existing draft");
	// Window A's draft on sessionA must remain completely untouched!
	assert.equal(readDraft(sessionDirA, home).text, "WinA existing draft");
	assert.equal(readDraft(sessionDirA, home, winB).text, "Original user prompt\n\nWinB existing draft");
});

test("IPC frame authorization, session target binding, and New Window shortcut stay strict", () => {
	const pageUrl = "file:///app/dist/index.html";
	assert.equal(
		authorizeIpcFrame({
			registered: true,
			destroyed: false,
			senderMatches: true,
			hasMainFrame: true,
			frameIsMain: true,
			frameUrl: pageUrl,
			expectedUrl: pageUrl,
		}),
		true,
	);
	for (const mutation of [
		{ registered: false },
		{ destroyed: true },
		{ senderMatches: false },
		{ hasMainFrame: false },
		{ frameIsMain: false },
		{ frameUrl: "file:///evil/index.html" },
	]) {
		assert.equal(
			authorizeIpcFrame({
				registered: true,
				destroyed: false,
				senderMatches: true,
				hasMainFrame: true,
				frameIsMain: true,
				frameUrl: pageUrl,
				expectedUrl: pageUrl,
				...mutation,
			}),
			false,
		);
	}

	assert.equal(assertWindowSelectedSession("20261204-000001-abcdef", "20261204-000001-abcdef"), "20261204-000001-abcdef");
	assert.throws(() => assertWindowSelectedSession("20261204-000001-abcdef", "20261204-000002-123456"), /selected session changed/);
	assert.throws(() => assertWindowSelectedSession(null, "20261204-000001-abcdef"), /selected session changed/);
	assert.throws(() => assertSessionTargetField("20261204-000001-abcdef", { sessionId: "20261204-000002-123456" }), /selected session changed/);

	assert.equal(
		resolveGlobalShortcut({ key: "N", code: "KeyN", ctrlKey: false, metaKey: true, shiftKey: true, altKey: false, scheme: "freehand" }),
		"new-window",
	);
	assert.equal(
		resolveGlobalShortcut({ key: "n", code: "KeyN", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, scheme: "orca" }),
		"new-window",
	);
	assert.equal(
		resolveGlobalShortcut({ key: "n", code: "KeyN", ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, scheme: "freehand" }),
		"new-session",
	);
});

test("SessionUiStore and LocalQuoteStore isolate state per window with legacy fallback for main only and preserve intentional scrollTop=0", () => {
	const backing = new Map();
	const writes = [];
	const storage = {
		getItem: (key) => backing.get(key) ?? null,
		setItem: (key, value) => {
			writes.push(key);
			backing.set(key, value);
		},
	};

	// Seed legacy v1 keys: only "main" should fall back to them; secondary windows must start clean.
	backing.set(
		"freehand.workbench-ui.v1",
		JSON.stringify({
			collapsedProjects: ["/legacy/proj"],
			mru: ["sess-1"],
			sessions: {
				"sess-1": { scrollTop: 180, activeViewId: "turn-review" },
			},
		}),
	);
	backing.set(
		"freehand.draft-quotes.v1",
		JSON.stringify({
			order: ["sess-1"],
			bySession: {
				"sess-1": [
					{
						id: "legacy-q",
						sessionId: "sess-1",
						entryIndex: 0,
						role: "assistant",
						excerpt: "Legacy excerpt",
						blockText: "> Quoted reply:\n> Legacy excerpt",
					},
				],
			},
		}),
	);

	// Deferred binding simulates renderer startup before api.view() returns windowId.
	const uiMain = new SessionUiStore(storage, null);
	const uiWin2 = new SessionUiStore(storage, null);
	const quotesMain = new LocalQuoteStore(storage, null);
	const quotesWin2 = new LocalQuoteStore(storage, null);
	assert.equal(writes.length, 0);

	uiMain.bindWindow("main");
	uiWin2.bindWindow("window-2");
	quotesMain.bindWindow("main");
	quotesWin2.bindWindow("window-2");

	// Legacy fallback applied ONLY to main, never to window-2.
	assert.equal(uiMain.peek("sess-1")?.scrollTop, 180);
	assert.equal(uiMain.peek("sess-1")?.followBottom, false);
	assert.equal(uiMain.peek("sess-1")?.activeViewId, "turn-review");
	assert.equal(uiWin2.peek("sess-1"), null);
	assert.equal(quotesMain.list("sess-1").length, 1);
	assert.equal(quotesWin2.list("sess-1").length, 0);

	// Intentional top (scrollTop: 0, followBottom: false) in main vs mid (420) in window-2 stay completely isolated.
	uiMain.capture("sess-1", { scrollTop: 0, followBottom: false, activeViewId: "scroll" }, { persist: false });
	assert.equal(writes.length, 0, "persist:false capture must not write localStorage");
	uiMain.flush();
	assert.deepEqual(writes, [sessionUiStorageKey("main")]);
	uiMain.flush();
	assert.equal(writes.length, 1, "identical payload flush must be deduplicated");

	uiWin2.capture("sess-1", { scrollTop: 420, followBottom: false, activeViewId: "project-files-panel" });
	assert.equal(writes.at(-1), sessionUiStorageKey("window-2"));

	// Reopening main preserves intentional scrollTop=0 & followBottom=false (does not jump to bottom!).
	const reopenedMain = new SessionUiStore(storage, "main");
	assert.equal(reopenedMain.peek("sess-1")?.scrollTop, 0);
	assert.equal(reopenedMain.peek("sess-1")?.followBottom, false);
	assert.equal(reopenedMain.peek("sess-1")?.activeViewId, "scroll");

	const reopenedWin2 = new SessionUiStore(storage, "window-2");
	assert.equal(reopenedWin2.peek("sess-1")?.scrollTop, 420);
	assert.equal(reopenedWin2.peek("sess-1")?.followBottom, false);
	assert.equal(reopenedWin2.peek("sess-1")?.activeViewId, "project-files-panel");

	// Per-window quote origins stay isolated: clearing main does not clear window-2.
	quotesWin2.add({
		id: "win2-q",
		sessionId: "sess-1",
		entryIndex: 5,
		role: "assistant",
		excerpt: "Win2 excerpt",
		blockText: "> Quoted reply:\n> Win2 excerpt",
	});
	quotesMain.clear("sess-1");
	assert.equal(quotesMain.list("sess-1").length, 0);
	assert.equal(quotesWin2.list("sess-1").length, 1);
	assert.equal(quotesWin2.list("sess-1")[0].id, "win2-q");
	assert.ok(backing.has(quoteStorageKey("main")));
	assert.ok(backing.has(quoteStorageKey("window-2")));
});

test("WindowLifecycleCoordinator coalesces close->reopen bursts across webContents.destroyed, async unregister, secondary-as-last-window draft promotion, and preserves explicit New Window", async (t) => {
	const dir = makeTempDir(t, "freehand-lifecycle-");
	const project = join(dir, "project");
	const stateFile = join(dir, "workspace.json");
	mkdirSync(project, { recursive: true });
	withIsolatedHome(t, dir, { model: "gpt-6.1-sol", auth: "none", sandbox: "host" });

	const workspace = new DesktopWorkspace(stateFile);
	const created = [];
	const focused = [];
	let openedCalls = 0;
	let nextKey = 1;
	let currentFocusedKey = null;
	let allowReopen = true;
	let releaseUnregisterGate = null;

	const makeHandle = (id) => {
		const key = nextKey++;
		let destroyed = false;
		let wcDestroyed = false;
		const handle = {
			id,
			key,
			isDestroyed: () => destroyed,
			isWebContentsDestroyed: () => destroyed || wcDestroyed,
			destroyWebContents: () => { wcDestroyed = true; },
			destroyBrowser: () => { wcDestroyed = true; destroyed = true; },
		};
		return handle;
	};

	const coordinator = new WindowLifecycleCoordinator({
		createWindow: (seedFromWindowId) => {
			const id = workspace.registerWindow(seedFromWindowId);
			const handle = makeHandle(id);
			coordinator.register(handle);
			currentFocusedKey = handle.key;
			created.push(handle);
			return handle;
		},
		focusWindow: (win) => {
			focused.push(win.id);
		},
		focusedKey: () => currentFocusedKey,
		unregisterWindow: async (id) => {
			if (releaseUnregisterGate) {
				await releaseUnregisterGate.promise;
			}
			await workspace.unregisterWindow(id);
		},
		onOpened: () => { openedCalls += 1; },
		shouldReopen: () => allowReopen,
	});

	// 1. Open main window, select project & session A, and save an unsent draft.
	const win1 = coordinator.openOrFocus();
	assert.ok(win1);
	assert.equal(win1.id, "main");
	workspace.runInWindow("main", () => workspace.setProject(project));
	const viewA = workspace.runInWindow("main", () => workspace.newSession());
	const sessionA = viewA.session.meter.sessionId;
	await workspace.runInWindow("main", () =>
		workspace.saveDraft({
			sessionId: sessionA,
			version: 0,
			content: { text: "Main unsent draft", images: [], comments: [] },
		}),
	);

	// 2. Simulate exact Linux/macOS "Keep running in background" ordering:
	//    (a) close starts (markAllActiveClosing) -> activate arrives BEFORE webContents destroyed
	//    (b) webContents destroyed BEFORE BrowserWindow closed -> activate + second-instance + tray burst
	//    Verify ZERO secondary windows are spawned and dying window is NOT focused.
	const closing = coordinator.markAllActiveClosing();
	assert.equal(closing.length, 1);
	assert.equal(coordinator.activeWindows().length, 0);
	assert.equal(coordinator.hasInFlightTeardown(), true);

	assert.equal(coordinator.openOrFocus(), null, "reopen before webContents.destroyed must defer");
	assert.equal(focused.length, 0, "closing window must never be focused");

	win1.destroyWebContents();
	assert.equal(coordinator.openOrFocus(), null, "activate after webContents.destroyed must defer");
	assert.equal(coordinator.openOrFocus(), null, "second-instance burst must coalesce");
	assert.equal(coordinator.openOrFocus(), null, "tray burst must coalesce");
	assert.equal(coordinator.hasPendingReopen(), true);
	assert.equal(created.length, 1, "must NOT allocate empty window-2 while main is still closing");

	// Now BrowserWindow emits "closed" -> finishClose runs unregisterWindow("main") -> single coalesced reopen!
	win1.destroyBrowser();
	await coordinator.finishClose(win1.key);
	assert.equal(coordinator.hasPendingReopen(), false);
	assert.equal(created.length, 2, "all 4 reopen bursts must coalesce into exactly 1 window");
	const reopenedMain = created[1];
	assert.equal(reopenedMain.id, "main", "reopened window must reattach main, not allocate secondary window-2");
	const reopenedView = workspace.view("main");
	assert.equal(reopenedView.windowId, "main");
	assert.equal(reopenedView.session?.meter.sessionId, sessionA);
	assert.deepEqual(reopenedView.tabs.map((tab) => tab.id), [sessionA]);
	assert.equal(reopenedView.session?.draft?.text, "Main unsent draft");

	// 3. Explicit New Window while main is open MUST still create a secondary window seeded with project & selected=null.
	const win2 = coordinator.openNewWindow("main");
	assert.ok(win2);
	assert.equal(win2.id, "window-2");
	const win2Initial = workspace.view("window-2");
	assert.equal(win2Initial.project, projectPath(project));
	assert.equal(win2Initial.session, null);

	// Select session B in window-2 and save a private window-2 draft, then close main so window-2 is the LAST open window.
	const viewB = workspace.runInWindow("window-2", () => workspace.newSession());
	const sessionB = viewB.session.meter.sessionId;
	await workspace.runInWindow("window-2", () =>
		workspace.saveDraft({
			sessionId: sessionB,
			version: 0,
			content: { text: "Window-2 last-window draft", images: [], comments: [] },
		}),
	);
	coordinator.markClosing(reopenedMain.key);
	reopenedMain.destroyBrowser();
	await coordinator.finishClose(reopenedMain.key);
	assert.deepEqual(coordinator.activeWindows().map((w) => w.id), ["window-2"]);

	// 4. Close secondary window-2 (the last open window) while gating async unregisterWindow:
	//    Reopen bursts arriving while unregisterWindow("window-2") is in-flight MUST wait for nav & draft promotion!
	let releaseFn;
	releaseUnregisterGate = { promise: new Promise((resolve) => { releaseFn = resolve; }) };
	coordinator.markAllActiveClosing();
	win2.destroyBrowser();
	const finishWin2 = coordinator.finishClose(win2.key);
	assert.equal(coordinator.hasInFlightTeardown(), true);
	assert.equal(coordinator.openOrFocus(), null);
	assert.equal(coordinator.openOrFocus(), null);
	assert.equal(created.length, 3, "must wait for async unregisterWindow before reopening");

	releaseFn();
	releaseUnregisterGate = null;
	await finishWin2;
	assert.equal(created.length, 4, "must reopen exactly once after secondary-as-last-window finishes draft promotion");
	const promotedMain = created[3];
	assert.equal(promotedMain.id, "main");
	const promotedView = workspace.view("main");
	assert.equal(promotedView.session?.meter.sessionId, sessionB);
	assert.equal(promotedView.session?.draft?.text, "Window-2 last-window draft");

	// 5. Stop-all-and-quit cancels pending reopen so teardown does NOT reopen a window while quitting.
	coordinator.markAllActiveClosing();
	assert.equal(coordinator.openOrFocus(), null);
	assert.equal(coordinator.hasPendingReopen(), true);
	allowReopen = false;
	coordinator.cancelPendingReopen();
	promotedMain.destroyBrowser();
	await coordinator.finishClose(promotedMain.key);
	assert.equal(created.length, 4, "cancelled reopen during quit must not spawn a window");
	assert.ok(openedCalls > 0);
});

test("background close preserves last-focused window nav and same-session private draft across all close orders", async (t) => {
	// Helper that runs a two-window background close in either close order ("main-first" or "secondary-first").
	const runScenario = async (options) => {
		const dir = makeTempDir(t, `freehand-bg-${options.name}-`);
		const project = join(dir, "project");
		const stateFile = join(dir, "workspace.json");
		mkdirSync(project, { recursive: true });
		withIsolatedHome(t, dir, { model: "gpt-6.1-sol", auth: "none", sandbox: "host" });

		const workspace = new DesktopWorkspace(stateFile);
		const winA = workspace.registerWindow();
		assert.equal(winA, DEFAULT_WINDOW_ID);
		workspace.runInWindow(winA, () => workspace.setProject(project));
		const sessionA = workspace.runInWindow(winA, () => workspace.newSession()).session.meter.sessionId;
		const sessionB = options.separateSessionB
			? workspace.runInWindow(winA, () => workspace.newSession()).session.meter.sessionId
			: sessionA;
		workspace.runInWindow(winA, () => workspace.openSession(sessionA));
		if (options.draftA) {
			await workspace.runInWindow(winA, () =>
				workspace.saveDraft({
					sessionId: sessionA,
					version: 0,
					content: { ...emptyContent, text: options.draftA },
				}),
			);
		}

		const winB = workspace.registerWindow(winA);
		assert.equal(winB, "window-2");
		if (!options.emptyB) {
			workspace.runInWindow(winB, () => workspace.openSession(sessionB));
			if (options.draftB) {
				await workspace.runInWindow(winB, () =>
					workspace.saveDraft({
						sessionId: sessionB,
						version: 0,
						content: { ...emptyContent, text: options.draftB },
					}),
				);
			}
		}

		const preferred = options.focus === "A" ? winA : winB;
		workspace.focusWindow(preferred);
		workspace.beginBackgroundClose(preferred);

		if (options.closeOrder === "main-first") {
			await workspace.unregisterWindow(winA);
			await workspace.unregisterWindow(winB);
		} else {
			await workspace.unregisterWindow(winB);
			await workspace.unregisterWindow(winA);
		}

		const reopenedId = workspace.registerWindow();
		assert.equal(reopenedId, DEFAULT_WINDOW_ID);
		return { workspace, sessionA, sessionB };
	};

	// 1. Main viewing sessionA (focused) + empty secondary window-2 -> main closes FIRST, empty window-2 closes LAST!
	//    Empty window-2 MUST NOT overwrite main's active session.
	{
		const { workspace, sessionA } = await runScenario({
			name: "empty-b-main-first",
			focus: "A",
			emptyB: true,
			draftA: "Active task draft",
			closeOrder: "main-first",
		});
		const view = workspace.view("main");
		assert.equal(view.session?.meter.sessionId, sessionA);
		assert.equal(view.session?.draft?.text, "Active task draft");
	}

	// 2. Empty secondary window-2 IS focused -> backgrounding faithfully restores empty (does NOT jump to sessionA).
	{
		const { workspace } = await runScenario({
			name: "empty-b-focused",
			focus: "B",
			emptyB: true,
			draftA: "Unfocused A draft",
			closeOrder: "secondary-first",
		});
		const view = workspace.view("main");
		assert.equal(view.session, null);
		assert.deepEqual(view.tabs, []);
	}

	// 3. Same session A/B private drafts, B focused -> BOTH close orders put draftB in composer and keep draftA recoverable!
	for (const closeOrder of ["main-first", "secondary-first"]) {
		const { workspace, sessionA } = await runScenario({
			name: `same-b-${closeOrder}`,
			focus: "B",
			separateSessionB: false,
			draftA: "Draft owned by A",
			draftB: "Draft owned by focused B",
			closeOrder,
		});
		const view = workspace.view("main");
		assert.equal(view.session?.meter.sessionId, sessionA);
		assert.equal(view.session?.draft?.text, "Draft owned by focused B", `same-b (${closeOrder}): composer must hold focused B draft`);
		assert.ok(
			view.followUps.some((item) => item.text === "Draft owned by A" && item.reason === "closed-window"),
			`same-b (${closeOrder}): displaced A draft must remain recoverable`,
		);
	}

	for (const focus of ["A", "B"]) {
		const otherDraft = "Private text in the other window";
		const { workspace } = await runScenario({
			name: `empty-draft-${focus}`,
			focus,
			draftA: focus === "B" ? otherDraft : "",
			draftB: focus === "A" ? otherDraft : "",
			closeOrder: "main-first",
		});
		const view = workspace.view("main");
		assert.equal(view.session.draft.text, "");
		assert.ok(view.followUps.some((item) => item.text === otherDraft && item.reason === "closed-window"));
	}

	// 4. Same session A/B private drafts, A focused -> BOTH close orders keep draftA in composer and draftB recoverable!
	for (const closeOrder of ["main-first", "secondary-first"]) {
		const { workspace, sessionA } = await runScenario({
			name: `same-a-${closeOrder}`,
			focus: "A",
			separateSessionB: false,
			draftA: "Draft owned by focused A",
			draftB: "Draft owned by B",
			closeOrder,
		});
		const view = workspace.view("main");
		assert.equal(view.session?.meter.sessionId, sessionA);
		assert.equal(view.session?.draft?.text, "Draft owned by focused A", `same-a (${closeOrder}): composer must hold focused A draft`);
		assert.ok(
			view.followUps.some((item) => item.text === "Draft owned by B" && item.reason === "closed-window"),
			`same-a (${closeOrder}): B draft must remain recoverable`,
		);
	}

	// 5. Two different sessions A/B, A focused -> BOTH close orders restore A + draftA, and switching to B recovers draftB!
	for (const closeOrder of ["main-first", "secondary-first"]) {
		const { workspace, sessionA, sessionB } = await runScenario({
			name: `two-a-${closeOrder}`,
			focus: "A",
			separateSessionB: true,
			draftA: "Session A draft",
			draftB: "Session B draft",
			closeOrder,
		});
		const viewA = workspace.view("main");
		assert.equal(viewA.session?.meter.sessionId, sessionA);
		assert.equal(viewA.session?.draft?.text, "Session A draft");
		const viewB = workspace.runInWindow("main", () => workspace.openSession(sessionB));
		assert.ok(
			viewB.session?.draft?.text === "Session B draft" ||
				viewB.followUps.some((item) => item.text === "Session B draft"),
			`two-a (${closeOrder}): session B draft must stay recoverable`,
		);
	}

	// 6. Two different sessions A/B, B focused -> BOTH close orders restore B + draftB, and switching to A recovers draftA!
	for (const closeOrder of ["main-first", "secondary-first"]) {
		const { workspace, sessionA, sessionB } = await runScenario({
			name: `two-b-${closeOrder}`,
			focus: "B",
			separateSessionB: true,
			draftA: "Session A draft",
			draftB: "Session B draft",
			closeOrder,
		});
		const viewB = workspace.view("main");
		assert.equal(viewB.session?.meter.sessionId, sessionB);
		assert.equal(viewB.session?.draft?.text, "Session B draft");
		const viewA = workspace.runInWindow("main", () => workspace.openSession(sessionA));
		assert.equal(viewA.session?.draft?.text, "Session A draft");
	}
});

test("updateFollowUp rejects editing started and unconfirmed recovery records while allowing paused drafts", async (t) => {
	const root = makeTempDir(t, "freehand-needs-check-");
	const home = withIsolatedHome(t, root);
	const project = join(root, "proj");
	mkdirSync(project);
	const stateFile = join(root, "profile", "workspace.json");
	const ws1 = new DesktopWorkspace(stateFile, () => {});
	ws1.registerWindow();
	ws1.runInWindow(DEFAULT_WINDOW_ID, () => ws1.setProject(project));
	const created = ws1.runInWindow(DEFAULT_WINDOW_ID, () => ws1.newSession());
	const sessionId = created.session.meter.sessionId;

	// Seed persisted state with started, unconfirmed, and draft records.
	const state = JSON.parse(readFileSync(stateFile, "utf8"));
	state.drafts = [
		{ sessionId, id: "rec-started", text: "Started before exit", state: "started", origin: "next-turn", reason: "stopped" },
		{ sessionId, id: "rec-unconfirmed", text: "Unconfirmed steer", state: "unconfirmed", origin: "steering", reason: "stopped" },
		{ sessionId, id: "rec-draft", text: "Paused draft", state: "draft", origin: "next-turn", reason: "stopped" },
	];
	writeFileSync(stateFile, JSON.stringify(state));

	const ws2 = new DesktopWorkspace(stateFile, () => {});
	ws2.registerWindow();
	ws2.runInWindow(DEFAULT_WINDOW_ID, () => ws2.openSession(sessionId));

	assert.throws(
		() => ws2.updateFollowUp({ sessionId, id: "rec-started", text: "Try overwrite started" }),
		/Recovered delivery records cannot be edited in place/,
	);
	assert.throws(
		() => ws2.updateFollowUp({ sessionId, id: "rec-unconfirmed", text: "Try overwrite unconfirmed" }),
		/Recovered delivery records cannot be edited in place/,
	);
	ws2.updateFollowUp({ sessionId, id: "rec-draft", text: "Edited paused draft" });
	const after = ws2.view(DEFAULT_WINDOW_ID).followUps;
	assert.equal(after.find((item) => item.id === "rec-started")?.text, "Started before exit");
	assert.equal(after.find((item) => item.id === "rec-unconfirmed")?.text, "Unconfirmed steer");
	assert.equal(after.find((item) => item.id === "rec-draft")?.text, "Edited paused draft");

	// Dismissing the paused draft leaves only started/unconfirmed; resumeFollowUps must refuse to auto-resend them.
	ws2.dismissFollowUp({ sessionId, id: "rec-draft" });
	assert.throws(
		() => ws2.resumeFollowUps({ sessionId }),
		/No paused queued messages to resume/,
	);
});
