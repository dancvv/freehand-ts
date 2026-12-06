import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OpenAIResponsesProvider } from "@freehandts/core";
import { createSession, setFolderTrust } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { recordedCallIds, retainNewCalls } from "../../core/dist/recovery.js";
import { projectPath } from "../dist/paths.js";
import { reconcileSessionFollowUps } from "../dist/window-state.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const command = { command: "printf recovery" };
const execCall = (call_id) => ({ call_id, name: "bash", arguments: JSON.stringify(command) });
const body = {
	"openai-responses": (ids) => [
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Then this." }] },
		...ids.map((id) => ({ type: "function_call", ...execCall(id) })),
	],
	"openai-chat": (ids) => [{
		role: "assistant",
		content: "Then this.",
		tool_calls: ids.map((id) => ({ type: "function", id, function: { name: "bash", arguments: JSON.stringify(command) } })),
	}],
	anthropic: (ids) => [{
		role: "assistant",
		content: [{ type: "text", text: "Then this." }, ...ids.map((id) => ({ type: "tool_use", id, name: "bash", input: command }))],
	}],
	gemini: (ids) => [{
		role: "model",
		parts: [{ text: "Then this." }, ...ids.map((id) => ({ functionCall: { id, name: "bash", args: command } }))],
	}],
};

test("recovery omits a recorded call ID and preserves new calls in each provider's native format", () => {
	for (const [provider, native] of Object.entries(body)) {
		const history = native(["completed"]);
		const known = recordedCallIds(provider, history);
		assert.deepEqual([...known], ["completed"]);
		const digest = { items: native(["completed", "fresh"]), calls: ["completed", "fresh"].map(execCall), reply: "Then this." };
		const plan = retainNewCalls(provider, digest, known);
		assert.deepEqual(plan, { items: native(["fresh"]), calls: [execCall("fresh")], reply: "Then this." });
		assert.deepEqual(digest.items, native(["completed", "fresh"]));
		assert.equal(retainNewCalls(provider, { items: native(["fresh"]), calls: [execCall("fresh")], reply: "" }, known), null);
		assert.equal(retainNewCalls(provider, { items: native(["same", "same"]), calls: [execCall("same"), execCall("same")], reply: "" }, known), null);
	}
});

test("DesktopWorkspace reopens unexpected interactive crash as settled error without false interruption or phantom follow-up, and accepts the next turn", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-desktop-crash-"));
	const homeDir = join(root, "home");
	const projectDir = join(root, "project");
	const stateFile = join(root, "profile", "workspace.json");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(join(root, "profile"), { recursive: true });

	const previousHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = homeDir;
	t.after(() => {
		if (previousHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	});

	let requestCount = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			requestCount += 1;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: response.completed\ndata: ${JSON.stringify({
					type: "response.completed",
					response: {
						id: `resp_desktop_${requestCount}`,
						model: "fake-local",
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Desktop recovered." }] }],
						usage: { input_tokens: 15, output_tokens: 5 },
					},
				})}\n\n`,
			);
			res.end();
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(() => resolve()));
	});
	const url = `http://127.0.0.1:${server.address().port}`;

	await setFolderTrust(projectDir, true, homeDir);
	writeFileSync(join(homeDir, "config.json"), JSON.stringify({
		sandbox: "host",
		provider: "openai-responses",
		model: "fake-local",
		api_base: url,
		auth: "none",
		progress_updates: false,
	}));

	const created = createSession({
		homeDir,
		cwd: projectDir,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: url,
			auth: "none",
			progress_updates: false,
		},
	});

	class ToolThenCrashProvider extends OpenAIResponsesProvider {
		#calls = 0;
		async send() {
			this.#calls += 1;
			if (this.#calls === 1) {
				return {
					response_id: "resp_desktop_tool",
					model: "fake-local",
					status: "completed",
					output: [{
						type: "function_call",
						call_id: "call_desktop_1",
						name: "bash",
						arguments: JSON.stringify({ command: "printf desktop-tool-ok" }),
					}],
					usage: {
						input_tokens: 8,
						output_tokens: 4,
						input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
						output_tokens_details: { reasoning_tokens: 0 },
					},
				};
			}
			throw new Error("synthetic desktop provider crash");
		}
	}

	const crashedSession = FreehandSession.open({
		sessionDir: created.dir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
		providerFactory: () => new ToolThenCrashProvider(),
	});
	await assert.rejects(() => crashedSession.submit("Turn 1 before crash"), /synthetic desktop provider crash/);

	// Simulate an app restart right after runInteractive recorded crash state while workspace.json
	// still carried the in-flight "started" follow-up record from a dead PID.
	const deadPid = 999_999_991;
	const staleRecord = {
		sessionId: created.id,
		id: "in-flight-turn-1",
		text: "Turn 1 before crash",
		state: "started",
		origin: "submit",
		ownerPid: deadPid,
		journalBytes: 0,
	};
	assert.deepEqual(reconcileSessionFollowUps([staleRecord], created.dir), []);

	const canonicalProject = projectPath(projectDir);
	writeFileSync(stateFile, JSON.stringify({
		version: 2,
		ownerPid: deadPid,
		project: canonicalProject,
		projects: [canonicalProject],
		selected: created.id,
		tabs: [created.id],
		drafts: [staleRecord],
	}));

	let resolveSettled;
	const settled = new Promise((resolve) => { resolveSettled = resolve; });
	const workspace = new DesktopWorkspace(stateFile, (event) => {
		if (event.sessionId === created.id && event.change.kind === "settled") {
			resolveSettled(event.change);
		}
	});

	const reopenedView = workspace.view();
	assert.equal(reopenedView.session?.meter.sessionId, created.id);
	assert.equal(reopenedView.session?.meter.status, "error");
	assert.equal(reopenedView.session?.interrupted, false);
	assert.equal(reopenedView.session?.retryFailureId, undefined);
	assert.deepEqual(reopenedView.followUps, []);
	assert.deepEqual(reopenedView.session?.entries.at(-1), {
		kind: "failure",
		text: "synthetic desktop provider crash",
	});
	assert.equal(
		reopenedView.session?.entries.some((entry) => entry.kind === "note" && entry.text.includes("Interrupted turn")),
		false,
	);
	assert.equal(
		reopenedView.session?.entries.some((entry) => entry.kind === "tool" && entry.state === "ok"),
		true,
	);

	// Submitting Turn 2 on the reopened workspace succeeds cleanly against the loopback server.
	workspace.submit({
		sessionId: created.id,
		content: { text: "Turn 2 after restart", images: [], comments: [] },
	});
	const turn2Settled = await settled;
	assert.equal(turn2Settled.error, null);
	assert.equal(turn2Settled.stopped, false);
	assert.equal(turn2Settled.view?.session?.meter.status, "idle");
	assert.equal(turn2Settled.view?.session?.interrupted, false);
	assert.equal(requestCount, 1);

	const entries = turn2Settled.view?.session?.entries ?? [];
	assert.ok(entries.some((entry) => entry.kind === "user" && entry.text === "Turn 1 before crash"));
	assert.ok(entries.some((entry) => entry.kind === "failure" && entry.text === "synthetic desktop provider crash"));
	assert.ok(entries.some((entry) => entry.kind === "user" && entry.text === "Turn 2 after restart"));
	assert.ok(entries.some((entry) => entry.kind === "assistant" && entry.text === "Desktop recovered."));
});
