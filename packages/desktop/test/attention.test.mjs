import assert from "node:assert/strict";
import { test } from "node:test";
import { AttentionStore } from "../dist/attention.js";

test("AttentionStore tracks blocked/working/done/idle states, priority ordering, title prefix, and foreground auto-ack", async () => {
	let changes = 0;
	const store = new AttentionStore(() => { changes += 1; }, 20);
	store.setTitles([
		{ id: "s1", title: "Alpha" },
		{ id: "s2", title: "Beta" },
		{ id: "s3", title: "Gamma" },
	]);
	store.setViewportFocus("s1", true);

	store.syncRunning(new Set(["s1", "s2", "s3"]), new Map([["s1", "Writing"], ["s2", "Running bash"], ["s3", "Calling model"]]));
	assert.equal(store.summary().working, 3);
	assert.equal(store.windowTitlePrefix(), "[Working (3)] ");

	store.syncRunning(new Set(["s1"]), new Map([["s1", "Writing"]]));
	store.recordSettled("s2", { error: null, stopped: false });
	store.recordSettled("s3", { error: "HTTP 401 unauthorized", stopped: false });

	const summary = store.summary();
	assert.equal(summary.blocked, 1);
	assert.equal(summary.working, 1);
	assert.equal(summary.done, 1);
	assert.deepEqual(summary.entries.map((e) => [e.sessionId, e.state]), [
		["s3", "blocked"],
		["s1", "working"],
		["s2", "done"],
	]);
	assert.equal(store.windowTitlePrefix(), "[Needs attention (1)] ");
	assert.equal(store.nextActionable("s1")?.sessionId, "s3");

	// Focusing a blocked session must NOT silently wipe an unaddressed error.
	store.setViewportFocus("s3", true);
	await new Promise((resolve) => setTimeout(resolve, 45));
	assert.equal(store.stateOf("s3"), "blocked");
	store.acknowledge("s3");
	assert.equal(store.stateOf("s3"), "idle");

	store.setViewportFocus("s2", true);
	await new Promise((resolve) => setTimeout(resolve, 45));
	assert.equal(store.stateOf("s2"), "idle");
	assert.equal(store.summary().blocked, 0);
	assert.equal(store.summary().done, 0);
	assert.ok(changes > 0);
	store.dispose();
});
