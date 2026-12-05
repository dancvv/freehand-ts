import assert from "node:assert/strict";
import { test } from "node:test";
import {
	CLIENT_COMMAND_CATALOG,
	CORE_ORDER,
	CORE_SLASH_COMMANDS,
	formatQueueHeaderHint,
	isEditablePendingState,
	nextToolMode,
	parseSlashInput,
	parseToolMode,
	projectPendingItem,
	resolveSharedSlashCall,
	TOOL_LABELS,
	TOOL_MODES,
	type PendingInput,
	type PendingPhase,
	type ToolMode,
} from "@freehandts/host/client-ux";

test("CORE_ORDER defines the exact eight launch commands and preserves non-aliased commands", () => {
	assert.deepEqual(CORE_ORDER, [
		"new",
		"resume",
		"model",
		"diff",
		"files",
		"rewind",
		"tools",
		"settings",
	]);
	assert.deepEqual(
		CORE_SLASH_COMMANDS.map((c) => c.cmd),
		["/new", "/resume", "/model", "/diff", "/files", "/rewind", "/tools", "/settings"],
	);
	assert.equal(resolveSharedSlashCall("/clear")?.id, "new");
	// /fork, /branch, /sessions, and /theme remain distinct direct workflows, never aliased away.
	assert.equal(resolveSharedSlashCall("/fork"), null);
	assert.equal(resolveSharedSlashCall("/branch"), null);
	assert.equal(resolveSharedSlashCall("/sessions --all"), null);
	assert.equal(resolveSharedSlashCall("/theme dark"), null);
	assert.ok(CLIENT_COMMAND_CATALOG.queue.selection === "insertWithSpace");
	assert.ok(CLIENT_COMMAND_CATALOG.steer.selection === "insertWithSpace");
});

test("parseSlashInput preserves argument whitespace, UTF-16 offset, and ignores literal paths", () => {
	const call = resolveSharedSlashCall("  /queue   keep  leading  spaces\nline2");
	assert.ok(call);
	assert.equal(call.id, "queue");
	assert.equal(call.token, "/queue");
	assert.equal(call.rawArgs, "keep  leading  spaces\nline2");
	assert.equal("  /queue   keep  leading  spaces\nline2".slice(call.argsOffset), call.rawArgs);

	const noArgs = resolveSharedSlashCall("/diff");
	assert.deepEqual(noArgs, { id: "diff", token: "/diff", rawArgs: "", argsOffset: 5 });

	// Literal filesystem paths must never be misclassified as slash commands.
	for (const pathLike of ["/tmp/output.txt", "/Users/alice/app", "/etc/hosts", "/a/b/c"]) {
		assert.equal(parseSlashInput(pathLike), null, `Expected literal path ignored: ${pathLike}`);
	}
	assert.equal(parseSlashInput("not a command"), null);
	assert.equal(parseSlashInput("/"), null);
});

test("TOOL_MODES parse aliases and cycle deterministically", () => {
	assert.equal(parseToolMode("show_all"), "show_all");
	assert.equal(parseToolMode("errors"), "hide_successful");
	assert.equal(parseToolMode("hide-successful"), "hide_successful");
	assert.equal(parseToolMode("hide_all"), "hide_all");
	assert.equal(parseToolMode("zen"), "zen");
	assert.equal(parseToolMode("invalid"), null);

	let mode: ToolMode = TOOL_MODES[0];
	const visited: string[] = [mode];
	for (let i = 0; i < TOOL_MODES.length; i += 1) {
		mode = nextToolMode(mode);
		visited.push(mode);
		assert.ok(TOOL_LABELS[mode].length > 0);
	}
	assert.deepEqual(visited, ["show_all", "hide_successful", "hide_all", "zen", "show_all"]);
});

test("Property: projectPendingItem enforces strict state-action invariants across all phases", () => {
	const inputs: readonly PendingInput[] = [
		{ id: "1", state: "queued", origin: "steering" },
		{ id: "2", state: "next", origin: "next-turn" },
		{ id: "3", state: "draft", reason: "stopped", origin: "next-turn" },
		{ id: "4", state: "draft", reason: "paused", origin: "steering" },
		{ id: "5", state: "draft", reason: "external", origin: "external" },
		{ id: "6", state: "draft", reason: "closed-window", origin: "closed-window" },
		{ id: "7", state: "started", origin: "submit" },
		{ id: "8", state: "unconfirmed", origin: "steering" },
	];
	const phases: readonly PendingPhase[] = ["idle", "accepting", "stopping", "external"];

	for (const item of inputs) {
		assert.equal(
			isEditablePendingState(item.state),
			item.state !== "started" && item.state !== "unconfirmed",
		);
		for (const phase of phases) {
			const row = projectPendingItem(item, phase);
			assert.equal(row.id, item.id);
			assert.ok(row.label.length > 0);
			assert.ok(row.detail.length > 0);

			if (row.kind === "needsCheck") {
				assert.equal(item.state === "started" || item.state === "unconfirmed", true);
				assert.equal(row.delivery, item.state);
				assert.equal((row.actions as readonly string[]).includes("edit"), false);
				assert.equal((row.actions as readonly string[]).includes("promote"), false);
				assert.equal(row.actions.includes("history"), true);
				if (phase === "stopping") {
					assert.deepEqual(row.actions, ["history"]);
				} else {
					assert.deepEqual(row.actions, ["history", "moveToDraft", "dismiss"]);
				}
			} else if (row.kind === "thisTurn") {
				assert.equal(row.label, "This turn");
				assert.equal((row.actions as readonly string[]).includes("promote"), false);
				assert.equal(row.actions.length > 0, phase === "accepting");
			} else if (row.kind === "nextTurn") {
				assert.equal(row.label, "Next turn");
				assert.equal(row.actions.includes("promote"), phase === "accepting");
				assert.equal(row.actions.length > 0, phase === "accepting");
			} else if (row.kind === "paused") {
				assert.equal(row.label, "Paused");
				assert.equal(row.actions.length > 0, phase !== "stopping");
			}
		}
	}
});

test("formatQueueHeaderHint reflects the active keymap scheme truthfully", () => {
	const fhMac = formatQueueHeaderHint({
		count: 2,
		active: true,
		hasResumable: false,
		hasNeedsCheck: false,
		scheme: "freehand",
		mac: true,
	});
	assert.match(fhMac, /2 pending/);
	assert.match(fhMac, /Enter adds to this turn/);
	assert.match(fhMac, /⌘Enter queues next turn/);

	const orcaWin = formatQueueHeaderHint({
		count: 1,
		active: true,
		hasResumable: false,
		hasNeedsCheck: false,
		scheme: "orca",
		mac: false,
	});
	assert.match(orcaWin, /Enter queues next turn/);
	assert.match(orcaWin, /Ctrl\+Enter adds to this turn/);
});
