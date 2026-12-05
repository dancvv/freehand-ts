import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createSession } from "@freehandts/host";
import { emptyContent } from "../dist/composer-types.js";
import { ExternalTurn } from "../dist/external-turn.js";
import { projectPath } from "../dist/paths.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const MODEL = "gpt-6.1-sol";
const writerModule = new URL("../../sdk/dist/observation.js", import.meta.url).href;

function makeTempDir(t, prefix = "freehand-multi-") {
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

function git(cwd, root, ...args) {
	execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: join(root, "missing-git-config"),
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
}

function emitSse(res, event) {
	res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function completeResponse(res, text) {
	emitSse(res, {
		type: "response.completed",
		response: {
			model: MODEL,
			status: "completed",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			usage: { input_tokens: 20, output_tokens: 8 },
		},
	});
	res.end();
}

async function startBarrierServer(t) {
	const inFlight = new Map();
	const requests = [];
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.url, "/responses");
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const lastUser = body.input.findLast((item) => item.role === "user");
			const text = typeof lastUser?.content === "string"
				? lastUser.content
				: JSON.stringify(lastUser?.content ?? "");
			const match = /\[TAG:([A-Za-z0-9_-]+)\]/.exec(text);
			const tag = match ? match[1] : `req-${requests.length + 1}`;
			requests.push({ tag, text });

			res.writeHead(200, { "content-type": "text/event-stream" });
			emitSse(res, {
				type: "response.output_text.delta",
				output_index: 0,
				content_index: 0,
				delta: `Partial ${tag} `,
			});

			let aborted = false;
			req.on("close", () => {
				aborted = true;
			});

			const gate = Promise.withResolvers();
			inFlight.set(tag, {
				release: (replyText = `Final ${tag}`) => {
					if (!aborted && !res.writableEnded) completeResponse(res, replyText);
					gate.resolve();
				},
				aborted: () => aborted,
			});
			await gate.promise;
		} catch (error) {
			if (!res.headersSent) res.writeHead(500);
			res.end(String(error));
		}
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(async () => {
		for (const item of inFlight.values()) item.release();
		await new Promise((resolve) => server.close(resolve));
	});
	return {
		baseUrl: `http://127.0.0.1:${server.address().port}`,
		inFlight,
		requests,
	};
}

async function waitUntil(predicate, description, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = predicate();
		if (value) return value;
		assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
		await wait(15);
	}
}

test("two real FreehandSession turns run simultaneously on independent worktrees with scoped updates, draft and stop isolation", { timeout: 25_000 }, async (t) => {
	const root = makeTempDir(t);
	const server = await startBarrierServer(t);
	withIsolatedHome(t, root, {
		model: MODEL,
		api_base: server.baseUrl,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	});

	const trunk = join(root, "trunk");
	const topic = join(root, "topic");
	mkdirSync(trunk, { recursive: true });
	git(trunk, root, "init", "-q");
	git(trunk, root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Init");
	git(trunk, root, "worktree", "add", "-qb", "topic", topic);

	const updates = [];
	const stateFile = join(root, "desktop", "workspace.json");
	const workspace = new DesktopWorkspace(stateFile, (event) => updates.push(event));

	workspace.setProject(trunk);
	const viewA = workspace.newSession();
	const idA = viewA.session.meter.sessionId;
	workspace.setProject(topic);
	const viewB = workspace.newSession();
	const idB = viewB.session.meter.sessionId;

	assert.deepEqual(workspace.view().projects, [projectPath(trunk), projectPath(topic)]);
	assert.deepEqual(workspace.view().tabs.map((tab) => tab.id), [idB]);

	// Verify projectGroups populates all registered projects using checkout grouping, while keeping recent filtered and cwd distinct.
	const initialView = workspace.view();
	assert.equal(initialView.project, projectPath(topic));
	assert.deepEqual(initialView.recent.map((item) => item.id), [idB]);
	assert.equal(initialView.projectGroups.length, 2);
	const trunkGroup = initialView.projectGroups.find((group) => group.path === projectPath(trunk));
	const topicGroup = initialView.projectGroups.find((group) => group.path === projectPath(topic));
	assert.ok(trunkGroup && topicGroup);
	assert.deepEqual(new Set(trunkGroup.sessions.map((item) => item.id)), new Set([idA]));
	assert.equal(trunkGroup.sessions.find((item) => item.id === idA).cwd, projectPath(trunk));
	assert.deepEqual(topicGroup.sessions.map((item) => item.id), [idB]);
	assert.equal(topicGroup.sessions[0].cwd, projectPath(topic));

	// selectRegisteredProject allows switching among registered projects and null, but rejects unregistered folders.
	const unregistered = join(root, "unregistered");
	mkdirSync(unregistered);
	assert.throws(() => workspace.selectRegisteredProject(unregistered), /project picker/);
	assert.equal(workspace.selectRegisteredProject(trunk).project, projectPath(trunk));
	assert.deepEqual(new Set(workspace.view().recent.map((item) => item.id)), new Set([idA]));
	assert.equal(workspace.selectRegisteredProject(topic).project, projectPath(topic));

	// Save isolated composer drafts before starting turns.
	const savedDraftA = await workspace.saveDraft({
		sessionId: idA,
		version: 0,
		content: { ...emptyContent, text: "Composer draft A" },
	});
	const savedDraftB = await workspace.saveDraft({
		sessionId: idB,
		version: 0,
		content: { ...emptyContent, text: "Composer draft B" },
	});
	assert.equal(savedDraftA.kind, "saved");
	assert.equal(savedDraftB.kind, "saved");

	// Start turn A while B is currently foreground (or switch to A then back to B).
	workspace.openSession(idA);
	workspace.submit({ sessionId: idA, content: { ...emptyContent, text: "Work on trunk [TAG:ALPHA]" } });
	await waitUntil(() => server.inFlight.has("ALPHA"), "ALPHA request to reach loopback barrier");
	await waitUntil(
		() => updates.some((u) => u.sessionId === idA && u.change.kind === "delta" && u.change.text.includes("Partial ALPHA")),
		"ALPHA partial delta",
	);

	// Global busy must stay false while a single session runs.
	assert.equal(workspace.busy, false);
	assert.equal(workspace.isRunning(idA), true);
	assert.equal(workspace.isRunning(idB), false);
	assert.equal(workspace.workbenchSession(idA).busy, true);
	assert.equal(workspace.workbenchSession(idB).busy, false);

	// Switch to B and start B's turn while A is still held at the loopback barrier.
	const switchedToB = workspace.openSession(idB);
	assert.equal(switchedToB.session.meter.sessionId, idB);
	assert.equal(switchedToB.running, null);
	assert.deepEqual(switchedToB.runningSessionIds, [idA]);
	assert.equal(switchedToB.session.draft.text, "Composer draft B");

	workspace.submit({ sessionId: idB, content: { ...emptyContent, text: "Work on topic [TAG:BETA]" } });
	await waitUntil(() => server.inFlight.has("BETA"), "BETA request to reach loopback barrier");
	await waitUntil(
		() => updates.some((u) => u.sessionId === idB && u.change.kind === "delta" && u.change.text.includes("Partial BETA")),
		"BETA partial delta",
	);

	// Both turns are genuinely in-flight at the exact same moment!
	assert.equal(workspace.runningCount(), 2);
	assert.deepEqual(new Set(workspace.view().runningSessionIds), new Set([idA, idB]));
	assert.equal(workspace.view().running.phase, "Writing reply");

	// Queue a next-turn follow-up on B only.
	workspace.steer({
		sessionId: idB,
		content: { ...emptyContent, text: "Queued follow-up for B" },
		nextTurn: true,
	});
	assert.equal(workspace.view().followUps.length, 1);
	assert.equal(workspace.view().followUps[0].text, "Queued follow-up for B");

	// Switch foreground to A; verify A sees its own live stream and ZERO follow-ups from B.
	const switchedBackToA = workspace.openSession(idA);
	assert.equal(switchedBackToA.session.meter.sessionId, idA);
	assert.ok(switchedBackToA.running !== null);
	assert.equal(switchedBackToA.followUps.length, 0);
	assert.equal(switchedBackToA.session.draft.text, "Composer draft A");
	assert.ok(switchedBackToA.session.entries.some((entry) => entry.kind === "assistant" && entry.text.includes("Partial ALPHA")));

	// Stop ONLY B while A is foreground.
	workspace.stop(idB);
	const settledB = await waitUntil(
		() => updates.find((u) => u.sessionId === idB && u.change.kind === "settled"),
		"BETA settled after targeted stop",
	);
	assert.equal(settledB.change.stopped, true);
	assert.equal(workspace.isRunning(idB), false);
	assert.equal(workspace.isRunning(idA), true);
	assert.deepEqual(workspace.view().runningSessionIds, [idA]);

	// Release A and verify A completes cleanly despite B being stopped.
	server.inFlight.get("ALPHA").release("Completed ALPHA on trunk.");
	const settledA = await waitUntil(
		() => updates.find((u) => u.sessionId === idA && u.change.kind === "settled"),
		"ALPHA settled after barrier release",
	);
	assert.equal(settledA.change.stopped, false);
	assert.equal(settledA.change.error, null);
	assert.deepEqual(workspace.view().runningSessionIds, []);

	// Every incremental update was explicitly tagged with a real sessionId.
	assert.ok(updates.length > 0);
	for (const event of updates) {
		assert.ok(event.sessionId === idA || event.sessionId === idB, `Unexpected sessionId: ${event.sessionId}`);
	}

	// Verify A's completed history and untouched composer draft.
	const finalA = workspace.openSession(idA);
	assert.ok(finalA.session.entries.some((entry) => entry.kind === "assistant" && entry.text === "Completed ALPHA on trunk."));
	assert.equal(finalA.session.draft.text, "Composer draft A");
	assert.equal(finalA.followUps.length, 0);

	// Verify B's queued follow-up became an unsent draft on B and restores into B's composer draft only.
	const finalB = workspace.openSession(idB);
	assert.equal(finalB.session.draft.text, "Composer draft B");
	assert.equal(finalB.followUps.length, 1);
	assert.equal(finalB.followUps[0].state, "draft");
	const restoredB = await workspace.restoreDraft({
		sessionId: idB,
		id: finalB.followUps[0].id,
		version: finalB.session.draft.version,
	});
	assert.equal(restoredB.text, "Queued follow-up for B\n\nComposer draft B");
	assert.equal(workspace.openSession(idA).session.draft.text, "Composer draft A");
});

test("closing a running tab keeps it running, no-arg stop targets foreground only, and stopAll sets global busy", { timeout: 25_000 }, async (t) => {
	const root = makeTempDir(t);
	const server = await startBarrierServer(t);
	withIsolatedHome(t, root, {
		model: MODEL,
		api_base: server.baseUrl,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	});

	const dirA = join(root, "dir-a");
	const dirB = join(root, "dir-b");
	mkdirSync(dirA);
	mkdirSync(dirB);

	const updates = [];
	const stateFile = join(root, "desktop", "workspace.json");
	const workspace = new DesktopWorkspace(stateFile, (event) => updates.push(event));

	workspace.setProject(dirA);
	const idA = workspace.newSession().session.meter.sessionId;
	workspace.setProject(dirB);
	const idB = workspace.newSession().session.meter.sessionId;

	workspace.openSession(idA);
	workspace.submit({ sessionId: idA, content: { ...emptyContent, text: "Run A [TAG:CLOSE_A]" } });
	workspace.submit({ sessionId: idB, content: { ...emptyContent, text: "Run B [TAG:CLOSE_B]" } });
	await waitUntil(() => server.inFlight.has("CLOSE_A") && server.inFlight.has("CLOSE_B"), "both turns in flight");

	// Close tab A while A is running and foreground.
	const afterClose = workspace.closeTab(idA);
	assert.deepEqual(afterClose.tabs, []);
	assert.equal(afterClose.project, projectPath(dirA));
	assert.equal(afterClose.session, null);
	assert.deepEqual(new Set(afterClose.runningSessionIds), new Set([idA, idB]));
	assert.equal(workspace.isRunning(idA), true);

	// Reopen tab A and verify live state is still intact.
	const reopened = workspace.openSession(idA);
	assert.deepEqual(reopened.tabs.map((tab) => tab.id), [idA]);
	assert.equal(reopened.session.meter.sessionId, idA);
	assert.ok(reopened.running !== null);

	// Calling stop() without sessionId stops ONLY foreground (A), leaving B running.
	workspace.stop();
	await waitUntil(() => updates.some((u) => u.sessionId === idA && u.change.kind === "settled"), "A stopped via no-arg stop()");
	assert.equal(workspace.isRunning(idA), false);
	assert.equal(workspace.isRunning(idB), true);

	// Start A again so both are running, then verify global stopAll sets global busy until settled.
	workspace.submit({ sessionId: idA, content: { ...emptyContent, text: "Run A2 [TAG:STOPALL_A]" } });
	await waitUntil(() => server.inFlight.has("STOPALL_A"), "STOPALL_A in flight");
	assert.equal(workspace.runningCount(), 2);

	workspace.stopAll();
	assert.equal(workspace.busy, true);
	assert.throws(() => workspace.setProject(dirA), /Wait for all running turns to stop/);
	await waitUntil(() => workspace.runningCount() === 0, "all turns stopped by stopAll");
	assert.equal(workspace.busy, false);
	assert.deepEqual(workspace.view().runningSessionIds, []);
});

test("multi-project persistence, legacy migration, moved directories, removeProject, and tab reorder/reopen/restart", (t) => {
	const root = makeTempDir(t);
	withIsolatedHome(t, root, { sandbox: "host" });

	const alphaSame = join(root, "alpha", "app");
	const betaSame = join(root, "beta", "app");
	const ordinary = join(root, "notes");
	const nestedRepo = join(ordinary, "nested-repo");
	for (const dir of [alphaSame, betaSame, ordinary, nestedRepo]) mkdirSync(dir, { recursive: true });
	git(nestedRepo, root, "init", "-q");

	const stateFile = join(root, "desktop", "workspace.json");

	// Seed a real session first, then overwrite stateFile with a legacy v1 payload to test migration.
	const bootstrap = new DesktopWorkspace(join(root, "desktop", "bootstrap.json"));
	bootstrap.setProject(alphaSame);
	const legacyId = bootstrap.newSession().session.meter.sessionId;
	mkdirSync(join(root, "desktop"), { recursive: true });
	writeFileSync(stateFile, JSON.stringify({
		project: alphaSame,
		selected: legacyId,
		drafts: [{ sessionId: legacyId, id: "legacy-draft-1", text: "Migrated follow-up" }],
	}));

	const migrated = new DesktopWorkspace(stateFile);
	const migratedView = migrated.view();
	assert.equal(migratedView.project, projectPath(alphaSame));
	assert.deepEqual(migratedView.projects, [projectPath(alphaSame)]);
	assert.deepEqual(migratedView.tabs.map((tab) => tab.id), [legacyId]);
	assert.equal(migratedView.session.meter.sessionId, legacyId);
	assert.equal(migratedView.followUps[0].text, "Migrated follow-up");

	// Register same-named projects, ordinary dir, and nested repo; create sessions across them.
	migrated.setProject(betaSame);
	const idBeta = migrated.newSession().session.meter.sessionId;
	migrated.setProject(ordinary);
	const idOrdinary = migrated.newSession().session.meter.sessionId;
	migrated.setProject(nestedRepo);
	const idNested = migrated.newSession().session.meter.sessionId;

	assert.deepEqual(migrated.view().projects, [
		projectPath(alphaSame),
		projectPath(betaSame),
		projectPath(ordinary),
		projectPath(nestedRepo),
	]);
	assert.deepEqual(migrated.view().tabs.map((tab) => tab.id), [idNested]);
	const groupsView = migrated.view();
	assert.equal(groupsView.project, projectPath(nestedRepo));
	assert.deepEqual(groupsView.recent.map((item) => item.id), [idNested]);
	assert.deepEqual(
		groupsView.projectGroups.map((group) => [group.path, group.sessions.map((item) => item.id)]),
		[
			[projectPath(alphaSame), [legacyId]],
			[projectPath(betaSame), [idBeta]],
			[projectPath(ordinary), [idOrdinary]],
			[projectPath(nestedRepo), [idNested]],
		],
	);

	// Choose the middle session, reorder the folder, then switch away and restart.
	migrated.selectRegisteredProject(alphaSame);
	const alpha2 = migrated.newSession().session.meter.sessionId;
	const alpha3 = migrated.newSession().session.meter.sessionId;
	migrated.openSession(alpha2);
	const reordered = migrated.reorderTabs([alpha3, alpha2, legacyId]);
	assert.deepEqual(reordered.tabs.map(tab => tab.id), [alpha3, alpha2, legacyId]);
	assert.equal(reordered.session.meter.sessionId, alpha2);
	const beta = migrated.openSession(idBeta);
	assert.equal(beta.project, projectPath(betaSame));
	assert.deepEqual(beta.tabs.map(tab => tab.id), [idBeta]);
	assert.equal(migrated.closeTab(alpha2).session.meter.sessionId, idBeta);
	const restarted = new DesktopWorkspace(stateFile);
	assert.equal(restarted.view().session.meter.sessionId, idBeta);
	const restored = restarted.selectRegisteredProject(alphaSame);
	assert.deepEqual(restored.tabs.map(tab => tab.id), [alpha3, alpha2, legacyId]);
	assert.equal(restored.session.meter.sessionId, alpha2);
	const adjacent = restarted.closeTab(alpha2);
	assert.equal(adjacent.session.meter.sessionId, legacyId);
	assert.equal(adjacent.followUps[0].text, "Migrated follow-up");
	restarted.closeTab(alpha3);
	assert.equal(restarted.closeTab(legacyId).session, null);
	assert.equal(restarted.selectRegisteredProject(ordinary).session.meter.sessionId, idOrdinary);
	assert.deepEqual(restarted.selectRegisteredProject(alphaSame).tabs, []);

	// A moved folder is retained in the library registry without being shown in the rail.
	restarted.openSession(legacyId);
	const canonicalAlpha = projectPath(alphaSame);
	const movedAlpha = join(root, "alpha", "app-moved");
	renameSync(alphaSame, movedAlpha);
	const afterMove = new DesktopWorkspace(stateFile);
	assert.ok(afterMove.view().projects.includes(canonicalAlpha));
	assert.ok(!afterMove.view().projectGroups.some(group => group.path === canonicalAlpha));
	assert.equal(afterMove.view().session, null);
	assert.throws(() => afterMove.openSession(legacyId), /unavailable/);
	assert.ok(!afterMove.removeProject(canonicalAlpha).projects.includes(canonicalAlpha));
	assert.ok(existsSync(movedAlpha));
	afterMove.selectRegisteredProject(nestedRepo);
	const afterRemove = afterMove.removeProject(nestedRepo);
	assert.equal(afterRemove.project, null);
	assert.equal(afterRemove.session, null);
	assert.deepEqual(afterRemove.tabs, []);
	assert.ok(existsSync(nestedRepo));
});

test("mixed legacy tabs migrate by real folder, including nested registrations, legacy sessions and private drafts", t => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root, { sandbox: "host" });
	const outer = join(root, "repo");
	const inner = join(outer, "package");
	const sibling = join(root, "repo-old");
	for (const path of [inner, sibling]) mkdirSync(path, { recursive: true });
	const stateFile = join(root, "workspace.json");
	const seed = new DesktopWorkspace(stateFile);
	seed.setProject(outer);
	const a = seed.newSession().session.meter.sessionId;
	const a2 = seed.newSession().session.meter.sessionId;
	seed.setProject(inner);
	const b = seed.newSession().session.meter.sessionId;
	const detached = createSession({ cwd: sibling, homeDir: home });
	const json = join(detached.dir, "session.json");
	const metadata = JSON.parse(readFileSync(json, "utf8"));
	delete metadata.project;
	writeFileSync(json, JSON.stringify(metadata));
	const privateSession = createSession({ cwd: sibling, project: false, homeDir: home });
	writeFileSync(stateFile, JSON.stringify({
		version: 2, project: inner, projects: [outer, inner], selected: a2,
		tabs: [a, b, a2, detached.id, privateSession.id],
	}));
	const restored = new DesktopWorkspace(stateFile);
	const inB = restored.view();
	assert.equal(inB.session.meter.sessionId, b);
	assert.deepEqual(inB.tabs.map(item => item.id), [b]);
	assert.deepEqual(inB.projectGroups.find(group => group.path === projectPath(outer)).sessions.map(item => item.id).sort(), [a, a2].sort());
	assert.equal(restored.selectRegisteredProject(outer).session.meter.sessionId, a2);
	const legacy = restored.openSession(detached.id);
	assert.equal(legacy.project, projectPath(sibling));
	assert.deepEqual(legacy.tabs.map(item => item.id), [detached.id]);
	const scratch = restored.openSession(privateSession.id);
	assert.equal(scratch.project, null);
	assert.deepEqual(scratch.tabs.map(item => item.id), [privateSession.id]);
});

test("external turns can be observed and drafted even when not foreground", { timeout: 15_000 }, async (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root, { sandbox: "host" });
	const dirA = join(root, "ext-a");
	const dirB = join(root, "ext-b");
	mkdirSync(dirA);
	mkdirSync(dirB);

	const updates = [];
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"), (event) => updates.push(event));
	workspace.setProject(dirA);
	const idA = workspace.newSession().session.meter.sessionId;
	workspace.setProject(dirB);
	const idB = workspace.newSession().session.meter.sessionId;

	// Foreground is idB while an external process holds idA's session lock.
	assert.equal(workspace.view().session.meter.sessionId, idB);

	const sessionDirA = join(home, "sessions", idA);
	mkdirSync(join(sessionDirA, ".state"), { recursive: true });
	const worker = `
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { TurnObservation } from ${JSON.stringify(writerModule)};
const [dir, homeDir] = process.argv.slice(1);
const lock = join(dir, ".state", "session.lock");
let feed;
process.on("message", ({ action, text }) => {
  try {
    if (action === "lock") {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now() }), { flag: "wx" });
    } else if (action === "start") {
      feed = TurnObservation.start(dir, homeDir);
      if (!feed) throw new Error("Failed to start observation");
    } else if (action === "emit") {
      feed.publish({ type: "text_delta", delta: text });
    } else if (action === "close") {
      feed.close(false);
      unlinkSync(lock);
    }
    process.send({ ok: true });
  } catch (error) {
    process.send({ error: error.message });
  }
});
`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", worker, sessionDirA, home], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exited = once(child, "exit");
	const externalUpdates = [];
	const observer = new ExternalTurn((id) => workspace.externalWork(id), (event) => externalUpdates.push(event));
	t.after(async () => {
		observer.stop();
		child.kill();
		await exited;
	});

	async function sendChild(action, text) {
		const reply = once(child, "message");
		child.send({ action, text });
		assert.deepEqual((await reply)[0], { ok: true });
	}

	await sendChild("lock");
	const owner = observer.owner(idA);
	assert.ok(owner !== null);
	assert.equal(owner.pid, child.pid);
	assert.equal(observer.owner(idB), null);

	// Watch background session A while B remains foreground.
	await sendChild("start");
	observer.watch({ id: idA, token: "bg-watch", ownerKey: owner.key });
	await sendChild("emit", "Background external delta");
	await waitUntil(
		() => externalUpdates.some((u) => u.token === "bg-watch" && u.frame?.event?.delta === "Background external delta"),
		"background external observation frame",
	);

	// Submitting to externally locked A saves draft on A only, leaving foreground B unaffected.
	workspace.submit({ sessionId: idA, content: { ...emptyContent, text: "Draft while CLI holds A" } });
	const settled = updates.findLast((u) => u.sessionId === idA && u.change.kind === "settled");
	assert.ok(settled);
	assert.equal(workspace.view().session.meter.sessionId, idB);
	assert.equal(workspace.view().followUps.length, 0);
	assert.equal(workspace.openSession(idA).followUps[0].text, "Draft while CLI holds A");

	await sendChild("close");
	await waitUntil(
		() => externalUpdates.some((u) => u.token === "bg-watch" && u.frame?.kind === "closed"),
		"external observation close frame",
	);
});

test("trust and idle-session settings edits succeed while another session is running locally", { timeout: 25_000 }, async (t) => {
	const root = makeTempDir(t);
	const server = await startBarrierServer(t);
	withIsolatedHome(t, root, {
		model: MODEL,
		api_base: server.baseUrl,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	});

	const dirA = join(root, "trust-a");
	const dirB = join(root, "trust-b");
	mkdirSync(dirA);
	mkdirSync(dirB);

	const updates = [];
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"), (event) => updates.push(event));
	workspace.setProject(dirA);
	const idA = workspace.newSession().session.meter.sessionId;

	workspace.submit({ sessionId: idA, content: { ...emptyContent, text: "Hold while trusting B [TAG:TRUST_A]" } });
	await waitUntil(() => server.inFlight.has("TRUST_A"), "TRUST_A in flight");

	// Trust and select project B while A is still running.
	const trustedB = await workspace.applyTrust(dirB, true, true);
	assert.equal(trustedB.project, projectPath(dirB));
	assert.equal(trustedB.projectTrust, true);
	assert.deepEqual(trustedB.projects, [projectPath(dirA), projectPath(dirB)]);
	assert.deepEqual(trustedB.runningSessionIds, [idA]);

	// Create idle session B and save session settings on B while A is still running.
	const idB = workspace.newSession().session.meter.sessionId;
	const savedB = await workspace.saveSettings({ scope: "session", model: MODEL });
	assert.equal(savedB.session.meter.sessionId, idB);

	// Attempting session settings edit on running session A itself must still be rejected.
	workspace.openSession(idA);
	await assert.rejects(
		workspace.saveSettings({ scope: "session", model: MODEL }),
		/Stop the current turn or wait for it to finish/,
	);

	server.inFlight.get("TRUST_A").release("Finished TRUST_A.");
	await waitUntil(() => updates.some((u) => u.sessionId === idA && u.change.kind === "settled"), "TRUST_A settled");
	assert.equal(workspace.isRunning(), false);
});

test("next-turn chained events, stale selected-tab stop isolation, inactive projectGroups, and nested reattachment", { timeout: 25_000 }, async (t) => {
	const root = makeTempDir(t);
	const server = await startBarrierServer(t);
	withIsolatedHome(t, root, {
		model: MODEL,
		api_base: server.baseUrl,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	});

	const repoOne = join(root, "team-a", "service");
	const repoTwo = join(root, "team-b", "service");
	const inactiveDir = join(root, "inactive-project");
	mkdirSync(repoOne, { recursive: true });
	mkdirSync(repoTwo, { recursive: true });
	mkdirSync(inactiveDir, { recursive: true });
	git(repoOne, root, "init", "-q");
	git(repoOne, root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Init");
	const nestedWorktree = join(root, "team-a", "service-wt");
	git(repoOne, root, "worktree", "add", "-qb", "feature", nestedWorktree);

	const updates = [];
	const stateFile = join(root, "desktop", "workspace.json");
	const workspace = new DesktopWorkspace(stateFile, (event) => updates.push(event));

	workspace.setProject(repoOne);
	const idOne = workspace.newSession().session.meter.sessionId;
	workspace.setProject(nestedWorktree);
	const idNested = workspace.newSession().session.meter.sessionId;
	workspace.setProject(repoTwo);
	const idTwo = workspace.newSession().session.meter.sessionId;
	workspace.setProject(inactiveDir);
	const idInactive = workspace.newSession().session.meter.sessionId;

	// Switch active project to repoTwo; inactiveDir and repoOne remain in projectGroups while recent stays filtered to repoTwo.
	workspace.selectRegisteredProject(repoTwo);
	const filteredView = workspace.view();
	assert.deepEqual(filteredView.recent.map((item) => item.id), [idTwo]);
	const byPath = new Map(filteredView.projectGroups.map((group) => [group.path, group.sessions.map((item) => item.id)]));
	assert.deepEqual(new Set(byPath.get(projectPath(repoOne))), new Set([idOne]));
	assert.deepEqual(byPath.get(projectPath(nestedWorktree)), [idNested]);
	assert.deepEqual(byPath.get(projectPath(repoTwo)), [idTwo]);
	assert.deepEqual(byPath.get(projectPath(inactiveDir)), [idInactive]);

	// Start turn on nestedWorktree and queue a next-turn follow-up.
	workspace.openSession(idNested);
	workspace.submit({ sessionId: idNested, content: { ...emptyContent, text: "First step [TAG:CHAIN_1]" } });
	await waitUntil(() => server.inFlight.has("CHAIN_1"), "CHAIN_1 in flight");
	workspace.steer({
		sessionId: idNested,
		content: { ...emptyContent, text: "Second chained step [TAG:CHAIN_2]" },
		nextTurn: true,
	});

	// Switch foreground to idle idTwo and call no-arg stop() (stale foreground stop must NOT cancel background idNested).
	workspace.openSession(idTwo);
	workspace.stop();
	assert.equal(workspace.isRunning(idNested), true);

	// Close nested tab while running, release CHAIN_1, and verify CHAIN_2 starts automatically in background.
	workspace.closeTab(idNested);
	assert.equal(workspace.isRunning(idNested), true);
	server.inFlight.get("CHAIN_1").release("Done step 1");
	await waitUntil(() => server.inFlight.has("CHAIN_2"), "chained nextTurn CHAIN_2 to start");
	assert.equal(workspace.isRunning(idNested), true);
	assert.ok(updates.some((u) => u.sessionId === idNested && u.change.kind === "entry" && u.change.entry.text.includes("Second chained step")));

	// Reattach to nested worktree tab while CHAIN_2 is running, then complete it.
	const reattached = workspace.openSession(idNested);
	assert.equal(reattached.session.meter.sessionId, idNested);
	assert.equal(reattached.session.meter.workdir, projectPath(nestedWorktree));
	assert.ok(reattached.running !== null);
	server.inFlight.get("CHAIN_2").release("Done step 2");
	await waitUntil(() => !workspace.isRunning(idNested), "CHAIN_2 settled");
	const finalNested = workspace.openSession(idNested);
	assert.ok(finalNested.session.entries.some((entry) => entry.kind === "assistant" && entry.text === "Done step 2"));
});

