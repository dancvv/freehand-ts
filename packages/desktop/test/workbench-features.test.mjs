import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSession } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { parseReviewPatch } from "../dist/review-patch.js";
import { registerWorkbench } from "../dist/workbench-main.js";
import { workbenchChannels as channels } from "../dist/workbench-protocol.js";

test("review extracts exact changed lines from quoted Git paths and omits a cut line", () => {
	const patch = [
		'diff --git "a/\u00e9\\tspace file" "b/\u00e9\\tspace file"',
		'--- "a/\\303\\251\\tspace file"', '+++ "b/\\303\\251\\tspace file"',
		"@@ -8,2 +8,3 @@ preview", " context", "-old", "+new", "+truncated",
	].join("\n");
	assert.deepEqual(parseReviewPatch(patch, true), [{
		path: "é\tspace file", hunks: [{ header: "@@ -8,2 +8,3 @@ preview", lines: [
			{ kind: "context", oldLine: 8, newLine: 8, text: "context" },
			{ kind: "removed", number: 9, text: "old" },
			{ kind: "added", number: 9, text: "new" },
		] }],
	}]);
});

test("review and undo use the requested closed Bash checkpoint and preserve later files", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-review-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	const workdir = join(root, "project");
	const homeDir = join(root, "home");
	await mkdir(workdir);
	await mkdir(homeDir);
	const created = createSession({ cwd: workdir, homeDir, interactive: true });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd: workdir, homeDir, sandbox: "host", hooks: false });
	const id = session.agent.meta.session_id;
	const selected = new Map();
	const hooks = registerWorkbench({
		handle: (channel, callback) => selected.set(channel, callback),
		resolveSession: (sessionId) => {
			assert.equal(sessionId, id);
			return { workdir, open: () => session, undoTurn: (commit) => session.undoTurn(commit), busy: false, snapshotFailure: null };
		},
		send: () => {},
	});
	t.after(() => hooks.dispose());
	const invoke = (channel, params = {}) => selected.get(channel)({ sessionId: id, ...params });
	const file = join(workdir, "tracked.txt");
	const unrelated = join(workdir, "unrelated.txt");
	await writeFile(file, "before\n");
	const bash = await session.snapshots.checkpoint("Bash turn");
	assert.ok(bash, session.snapshots.disabledReason ?? "Expected the first Git checkpoint.");
	await writeFile(file, "after\n");
	await session.snapshots.finishTurn(bash, true);
	const pure = await session.snapshots.checkpoint("Text-only");
	await session.snapshots.finishTurn(pure, false);
	const incomplete = await session.snapshots.checkpoint("Interrupted");
	const list = await invoke(channels.turns);
	assert.equal(list.disabledReason, null);
	assert.deepEqual(list.turns.map(({ commit, state, canUndo }) => [commit, state, canUndo]), [
		[incomplete, "incomplete", false], [pure, "no-bash", false], [bash, "ready", true],
	]);
	assert.equal((await invoke(channels.diff, { commit: pure })).kind, "unavailable");
	assert.equal((await invoke(channels.diff, { commit: incomplete })).kind, "unavailable");
	await assert.rejects(invoke(channels.undo, { commit: pure }), /closed turn that ran Bash/);
	await assert.rejects(invoke(channels.undo, { commit: bash }), /later turn has no recorded end/);
	assert.equal(await readFile(file, "utf8"), "after\n");
	await session.snapshots.discardCheckpoint(incomplete);
	await writeFile(file, "outside edit\n");
	await writeFile(unrelated, "keep\n");
	const review = await invoke(channels.diff, { commit: bash });
	assert.equal(review.kind, "ready");
	assert.deepEqual(review.diff.files.map(({ path }) => path), ["tracked.txt"]);
	assert.match(review.diff.patch, /-before\n\+after/);
	await assert.rejects(invoke(channels.undo, { commit: bash }), /changed after/);
	assert.equal(await readFile(file, "utf8"), "outside edit\n");
	await writeFile(file, "after\n");
	await invoke(channels.undo, { commit: bash });
	assert.equal(await readFile(file, "utf8"), "before\n");
	assert.equal(await readFile(unrelated, "utf8"), "keep\n");
	await assert.rejects(invoke(channels.diff, { commit: bash }), /no saved checkpoint/);
	await writeFile(join(session.snapshots.gitDir, "index"), "damaged index");
	assert.equal(await session.snapshots.checkpoint("Unavailable"), null);
	const disabled = await invoke(channels.turns);
	assert.equal(disabled.turns[0].commit, pure);
	assert.match(disabled.disabledReason, /index/i);
});
