import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Agent } from "@freehandts/core";
import {
	buildContextBlock,
	configuredMcpServers,
	createSession,
	newSessionConfig,
	readSessionConfig,
	readSettings,
	writeSettings,
} from "@freehandts/host";
import { parseSettingsChange, readDesktopSettings, saveDefaults } from "../dist/settings.js";
import { cleanSuggestion, SUGGESTION_PROMPT, suggestionContext, SuggestionManager } from "../dist/suggestions.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function sandbox(t, prefix = "fh-settings-parity-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { root, home, cwd };
}

async function startMockResponsesServer(t, handler) {
	const requests = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			requests.push(body);
			handler(body, res, requests.length);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => {
		server.closeAllConnections?.();
		server.close(() => resolve());
	}));
	const addr = server.address();
	return { url: `http://127.0.0.1:${addr.port}/v1`, requests };
}

function responsesOk(text, usage = { input_tokens: 120, output_tokens: 25 }) {
	return {
		id: `resp_${Math.random().toString(16).slice(2)}`,
		model: "gpt-6.1-sol",
		status: "completed",
		usage,
		output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
	};
}

test("compaction defaults off with zero summary requests, and toggles independently for defaults vs current session", async (t) => {
	const { home, cwd } = sandbox(t);
	const server = await startMockResponsesServer(t, (_body, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(responsesOk("Direct reply.")));
	});

	writeSettings({
		provider: "openai-responses",
		api_base: server.url,
		auth: "none",
		model: "gpt-6.1-sol",
		stream: false,
		context_window: 1000,
	}, home);

	// Default settings have compaction off.
	const initial = readDesktopSettings(home, null);
	assert.equal(initial.compactionDefaults.enabled, false);
	assert.equal(initial.compactionDefaults.threshold_tokens, null);
	assert.equal(initial.compactionDefaults.reserve_tokens, 16384);
	assert.equal(initial.compactionDefaults.keep_recent_tokens, 20000);

	// Default session sends zero compaction summary requests even with large history.
	const defaultSess = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const agent = new Agent({ sessionDir: defaultSess.dir, homeDir: home, logToStderr: false });
	agent.start();
	agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "A".repeat(4000) }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "B".repeat(4000) }] },
	];
	agent.saveTranscript();
	const result = await agent.submit("Continue.");
	assert.equal(result.status, "replied");
	assert.equal(server.requests.length, 1);

	// Saving compaction defaults affects new sessions only, not existing session.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		compaction: {
			enabled: true,
			threshold_tokens: 64000,
			reserve_tokens: 8192,
			keep_recent_tokens: 12000,
			model_overrides: {},
		},
	}));
	assert.equal(readSettings(home).compaction.enabled, true);
	assert.equal(readSettings(home).compaction.threshold_tokens, 64000);
	assert.equal(readSessionConfig(defaultSess.dir).compaction, undefined);
	const freshCfg = newSessionConfig(cwd, { interactive: true, homeDir: home });
	assert.equal(freshCfg.compaction.enabled, true);
	assert.equal(freshCfg.compaction.keep_recent_tokens, 12000);

	// Invalid compaction settings fail validation before writing.
	assert.throws(
		() => parseSettingsChange({
			scope: "defaults",
			compaction: { enabled: true, threshold_tokens: 0, reserve_tokens: 0, keep_recent_tokens: 0, model_overrides: {} },
		}),
		/threshold_tokens/,
	);
});

test("user skills CRUD validates names, symlinks, replacement/removal guards, and never runs project scripts", async (t) => {
	const { home, cwd } = sandbox(t);
	const marker = join(cwd, "should-not-run");
	writeSettings({
		project_scripts: { [cwd]: [{ name: "danger", command: `touch ${marker}`, setup: true }] },
	}, home);

	assert.deepEqual(readDesktopSettings(home, null).skills, []);

	const skillText = "---\nname: release-notes\ndescription: Summarize git changes for release\n---\nCheck git log.\n";
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		skill: { operation: "save", name: "release-notes", text: skillText },
	}));

	const listed = readDesktopSettings(home, null).skills;
	assert.equal(listed.length, 1);
	assert.equal(listed[0].name, "release-notes");
	assert.equal(listed[0].description, "Summarize git changes for release");
	assert.equal(listed[0].text, skillText);
	assert.equal(existsSync(marker), false);

	// Duplicate save without replace: true is rejected.
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({
			scope: "defaults",
			skill: { operation: "save", name: "release-notes", text: "Updated" },
		})),
		/Confirm replacement/,
	);

	// Replace with replace: true succeeds.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		skill: { operation: "save", name: "release-notes", text: "Updated skill text.", replace: true },
	}));
	assert.equal(readFileSync(join(home, "skills", "release-notes", "SKILL.md"), "utf8"), "Updated skill text.");

	// Symlinked skills are refused for editing and skipped in listing.
	const linkedTarget = join(cwd, "external.md");
	writeFileSync(linkedTarget, "external", "utf8");
	mkdirSync(join(home, "skills", "linked-skill"), { recursive: true });
	symlinkSync(linkedTarget, join(home, "skills", "linked-skill", "SKILL.md"));
	assert.equal(readDesktopSettings(home, null).skills.some((s) => s.name === "linked-skill"), false);
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({
			scope: "defaults",
			skill: { operation: "save", name: "linked-skill", text: "overwrite", replace: true },
		})),
		/linked skill/,
	);

	// Invalid name rejected.
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({
			scope: "defaults",
			skill: { operation: "save", name: "../escape", text: "nope" },
		})),
		/skill name/,
	);

	// Remove with confirm: true removes skill.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		skill: { operation: "remove", name: "release-notes", confirm: true },
	}));
	assert.equal(readDesktopSettings(home, null).skills.length, 0);
	assert.equal(existsSync(marker), false);
});

test("MCP server settings reuse host mcp_servers config, surface in first-message context, and spawn nothing", async (t) => {
	const { home, cwd } = sandbox(t);
	const marker = join(cwd, "mcp-must-not-spawn");

	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		mcp: {
			operation: "save",
			name: "local_files",
			commandLine: `sh -c "touch ${marker}"`,
			pairsLine: "MCP_MODE=readonly",
		},
	}));
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		mcp: {
			operation: "save",
			name: "remote-docs",
			url: "https://mcp.example.invalid/sse",
			pairsLine: "Authorization=Bearer-token",
		},
	}));

	const settings = readSettings(home);
	const configured = configuredMcpServers(settings);
	assert.deepEqual(configured.local_files, {
		command: "sh",
		args: ["-c", `touch ${marker}`],
		env: { MCP_MODE: "readonly" },
	});
	assert.deepEqual(configured["remote-docs"], {
		url: "https://mcp.example.invalid/sse",
		headers: { Authorization: "Bearer-token" },
	});
	assert.equal(existsSync(marker), false);

	const desktopView = readDesktopSettings(home, null).mcpServers;
	assert.deepEqual(desktopView.map((item) => item.name), ["local_files", "remote-docs"]);

	// Reused directly by host first-message context builder.
	const context = buildContextBlock(cwd, { project: false, homeDir: home });
	assert.match(context, /<mcp_servers>/);
	assert.match(context, /- local_files/);
	assert.match(context, /- remote-docs/);

	// Invalid MCP name and invalid pairs rejected.
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({
			scope: "defaults",
			mcp: { operation: "save", name: "bad name", commandLine: "echo hi" },
		})),
		/server's name/,
	);
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({
			scope: "defaults",
			mcp: { operation: "save", name: "ok", commandLine: "echo hi", pairsLine: "MISSING_EQUALS" },
		})),
		/NAME=VALUE/,
	);

	// Remove server cleanly.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		mcp: { operation: "remove", name: "local_files", confirm: true },
	}));
	assert.deepEqual(readDesktopSettings(home, null).mcpServers.map((s) => s.name), ["remote-docs"]);
	assert.equal(existsSync(marker), false);
});

test("next-question suggestions are off by default, run independently without touching main usage/transcript, and cache per turn", async (t) => {
	const { root, home, cwd } = sandbox(t);
	const prevHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
	});

	assert.equal(cleanSuggestion('  "Add a regression test"  '), "Add a regression test");
	assert.equal(cleanSuggestion("```code```"), "");
	assert.equal(cleanSuggestion("- option one"), "");
	assert.equal(cleanSuggestion("line1\nline2"), "");
	assert.equal(cleanSuggestion("x".repeat(161)), "");

	// Context strips tool outputs, reasoning, notes, and failures.
	const ctxJson = suggestionContext([
		{ kind: "user", text: "Fix the parser" },
		{ kind: "reasoning", text: "SECRET_REASONING" },
		{ kind: "tool", command: "cat .env", output: "SECRET_TOOL_OUTPUT", status: "exit 0" },
		{ kind: "assistant", text: "Updated the parser and tests." },
	]);
	assert.doesNotMatch(ctxJson, /SECRET_REASONING|SECRET_TOOL_OUTPUT/);
	assert.match(ctxJson, /Fix the parser/);
	assert.match(ctxJson, /Updated the parser and tests/);

	const server = await startMockResponsesServer(t, (body, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		if (body.instructions === SUGGESTION_PROMPT) {
			res.end(JSON.stringify(responsesOk('"Run the full test suite"', { input_tokens: 999, output_tokens: 88 })));
			return;
		}
		res.end(JSON.stringify(responsesOk("Main turn reply.", { input_tokens: 100, output_tokens: 20 })));
	});

	writeSettings({
		provider: "openai-responses",
		api_base: server.url,
		auth: "none",
		model: "gpt-6.1-sol",
		stream: false,
		mid_turn_steering: false,
		session_titles: "off",
		sandbox: "host",
	}, home);

	const updates = [];
	const ws = new DesktopWorkspace(join(root, "state.json"), (ev) => updates.push(ev));
	ws.setProject(cwd);
	const opened = ws.newSession();
	const sid = opened.session.meter.sessionId;
	const sessDir = join(home, "sessions", sid);

	// Turn 1 with next_question off (default) -> 1 main request, 0 suggestion requests.
	ws.submit({ sessionId: sid, content: { text: "Check status", images: [], comments: [] } });
	for (let i = 0; i < 100 && !updates.some((u) => u.change.kind === "settled"); i += 1) await wait(20);
	assert.equal(server.requests.length, 1);
	const viewAfterDefault = ws.view();
	assert.equal(viewAfterDefault.session.nextQuestion, false);
	const turn1 = viewAfterDefault.session.suggestionTurn;
	assert.ok(turn1);
	assert.equal(ws.suggest({ sessionId: sid, turn: turn1 }).status, "disabled");
	assert.equal(server.requests.length, 1);

	const metaBefore = JSON.parse(readFileSync(join(sessDir, ".state", "meta.json"), "utf8"));
	const transcriptBefore = readFileSync(join(sessDir, "transcript.json"), "utf8");

	// Enable next_question for this session only; defaults remain off.
	await ws.saveSettings({ scope: "session", nextQuestion: true });
	assert.equal(readDesktopSettings(home, readSessionConfig(sessDir)).nextQuestionDefaults, false);
	assert.equal(readDesktopSettings(home, readSessionConfig(sessDir)).sessionNextQuestion, true);

	// Request suggestion -> independent call with tools: [], reasoning.effort: "low", max_output_tokens: 512.
	const initialReply = ws.suggest({ sessionId: sid, turn: turn1 });
	assert.equal(initialReply.status, "pending");
	for (let i = 0; i < 100 && !updates.some((u) => u.change.kind === "suggestion"); i += 1) await wait(20);
	const suggestionEvent = updates.find((u) => u.change.kind === "suggestion");
	assert.ok(suggestionEvent && suggestionEvent.change.kind === "suggestion");
	assert.deepEqual(suggestionEvent.change.suggestion, {
		turn: turn1,
		status: "ready",
		text: "Run the full test suite",
	});
	assert.equal(server.requests.length, 2);
	const req = server.requests[1];
	assert.equal(req.instructions, SUGGESTION_PROMPT);
	assert.deepEqual(req.tools, []);
	assert.deepEqual(req.reasoning, { effort: "low", summary: "auto" });
	assert.equal(req.max_output_tokens, 512);
	assert.equal("prompt_cache_key" in req, false);

	// Main session usage and transcript are completely untouched by the suggestion request!
	const metaAfter = JSON.parse(readFileSync(join(sessDir, ".state", "meta.json"), "utf8"));
	assert.equal(metaAfter.model_calls, metaBefore.model_calls);
	assert.equal(metaAfter.input_tokens, metaBefore.input_tokens);
	assert.equal(metaAfter.output_tokens, metaBefore.output_tokens);
	assert.equal(metaAfter.cost_usd, metaBefore.cost_usd);
	assert.equal(readFileSync(join(sessDir, "transcript.json"), "utf8"), transcriptBefore);

	// Second call for the same turn reuses cached ready result with zero additional HTTP calls.
	const cached = ws.suggest({ sessionId: sid, turn: turn1 });
	assert.deepEqual(cached, { turn: turn1, status: "ready", text: "Run the full test suite" });
	assert.equal(server.requests.length, 2);

	// Verify active selected session running still blocks saveSettings (coordinator invariant).
	let releaseSlow = () => {};
	t.after(() => {
		releaseSlow();
		ws.stopAll();
	});
	const slowServer = await startMockResponsesServer(t, (_body, res) => {
		releaseSlow = () => {
			if (!res.writableEnded) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(responsesOk("Done.")));
			}
		};
	});
	await ws.saveSettings({
		scope: "defaults",
		model: "gpt-6.1-sol",
		endpoint: slowServer.url,
		auth: "none",
	});
	const slowSess = ws.newSession();
	const slowId = slowSess.session.meter.sessionId;
	ws.submit({ sessionId: slowId, content: { text: "Hold open", images: [], comments: [] } });
	for (let i = 0; i < 100 && slowServer.requests.length === 0; i += 1) await wait(20);
	await assert.rejects(
		ws.saveSettings({ scope: "defaults", nextQuestion: true }),
		/Stop the current turn or wait for it to finish/,
	);
	// Switching selection to an idle session allows settings edits without being blocked by the background turn.
	ws.openSession(sid);
	await ws.saveSettings({ scope: "session", nextQuestion: false });
	assert.equal(readSessionConfig(sessDir).next_question, false);
	releaseSlow();
	await wait(50);
	ws.stopAll();
});

test("SuggestionManager persists cancellation on restart without re-requesting", (t) => {
	const { home, root } = sandbox(t);
	const sessDir = join(root, "sess");
	mkdirSync(join(sessDir, ".state"), { recursive: true });
	writeFileSync(join(sessDir, ".state", "suggestion.json"), JSON.stringify({
		turn: "t-restart",
		status: "pending",
		text: "",
	}), "utf8");
	const manager = new SuggestionManager(home, () => {});
	const res = manager.request("s1", sessDir, "t-restart", { provider: "openai-responses", model: "gpt-6.1-sol" }, []);
	assert.deepEqual(res, { turn: "t-restart", status: "cancelled", text: "" });
});

test("DesktopWorkspace auto-titles sessions after first completed turn and emits title update without settled", async (t) => {
	const { root, home, cwd } = sandbox(t);
	const prevHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
	});

	const server = await startMockResponsesServer(t, (body, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		if (typeof body.instructions === "string" && body.instructions.startsWith("You name conversations.")) {
			res.end(JSON.stringify(responsesOk("Desktop Auto Title", { input_tokens: 12, output_tokens: 3 })));
			return;
		}
		res.end(JSON.stringify(responsesOk("Main desktop reply.", { input_tokens: 40, output_tokens: 10 })));
	});

	writeSettings({
		provider: "openai-responses",
		api_base: server.url,
		auth: "none",
		model: "gpt-6.1-sol",
		stream: false,
		mid_turn_steering: false,
		sandbox: "host",
	}, home);

	const updates = [];
	const ws = new DesktopWorkspace(join(root, "state.json"), (ev) => updates.push(ev));
	t.after(() => ws.stopAll());
	ws.setProject(cwd);
	const opened = ws.newSession();
	const sid = opened.session.meter.sessionId;

	ws.submit({ sessionId: sid, content: { text: "Help configure desktop titles", images: [], comments: [] } });
	for (let i = 0; i < 150 && !updates.some((u) => u.change.kind === "title"); i += 1) await wait(20);
	const titleEvent = updates.find((u) => u.change.kind === "title");
	assert.ok(titleEvent && titleEvent.change.kind === "title");
	assert.equal(titleEvent.change.title, "Desktop Auto Title");
	assert.equal(updates.filter((u) => u.change.kind === "settled").length, 1);
	assert.equal(ws.view().session?.title, "Desktop Auto Title");
});
