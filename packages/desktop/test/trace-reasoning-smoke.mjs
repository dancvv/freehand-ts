import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-trace-reasoning-smoke-")));
const home = join(root, "freehand-home");
const project = join(root, "project");
const profile = join(root, "profile");
const requests = [];
const problems = [];
let app;

let retryTurnAttempts = 0;
let releaseRetriedStream;
const retriedStreamGate = new Promise((resolveGate) => {
	releaseRetriedStream = resolveGate;
});

const call = (id, args) => ({
	type: "function_call",
	name: "bash",
	call_id: id,
	arguments: JSON.stringify(args),
});
const assistant = (text) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text }],
});

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		assert.deepEqual(body.tools.map(({ name }) => name), ["bash"]);
		requests.push(body);
		const last = body.input.findLast((item) => item.role !== "developer");
		const serialized = JSON.stringify(last);

		// Turn 1: initial request -> stream private reasoning delta + 4 Bash calls with descriptions
		if (serialized.includes("Run the trace inspection suite.")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({
				type: "response.reasoning_summary_text.delta",
				delta: "PRIVATE_REASONING_DELTA_SENTINEL_1",
			})}\n\n`);
			const output = [
				{
					type: "reasoning",
					summary: [{ type: "summary_text", text: "PRIVATE_REASONING_SUMMARY_SENTINEL_1" }],
					encrypted_content: "PRIVATE_REASONING_ENCRYPTED_SENTINEL_1",
				},
				call("trace_ok", {
					description: "Inspect repository marker",
					command: "printf 'marker-ok\\n'",
					timeout_s: 15,
				}),
				call("trace_fail", {
					description: "Run failing verification",
					command: "node -e \"console.log('FAIL_BODY_' + 'x'.repeat(500)); process.exit(7)\"",
					timeout_s: 15,
				}),
				call("trace_timeout", {
					description: "Wait past command timeout",
					command: "printf 'before-timeout\\n'; sleep 4",
					timeout_s: 1,
				}),
				call("trace_long", {
					description: "Emit long build log",
					command: "node -e \"console.log('HEAD_LINE_MARKER'); console.log('L'.repeat(45000)); console.log('FULL_LOG_TAIL_SENTINEL_42')\"",
					timeout_s: 15,
				}),
			];
			res.end(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					model: "gpt-6.1-sol",
					status: "completed",
					output,
					usage: { input_tokens: 140, output_tokens: 35 },
				},
			})}\n\n`);
			return;
		}

		// Turn 1 follow-up after 4 Bash calls
		if (last.type === "function_call_output" && last.call_id === "trace_long") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({
				type: "response.reasoning_summary_text.delta",
				delta: "PRIVATE_REASONING_DELTA_SENTINEL_2",
			})}\n\n`);
			res.write(`data: ${JSON.stringify({
				type: "response.output_text.delta",
				delta: "Trace suite finished cleanly.",
			})}\n\n`);
			res.end(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					model: "gpt-6.1-sol",
					status: "completed",
					output: [
						{
							type: "reasoning",
							summary: [{ type: "summary_text", text: "PRIVATE_REASONING_SUMMARY_SENTINEL_2" }],
							encrypted_content: "PRIVATE_REASONING_ENCRYPTED_SENTINEL_2",
						},
						assistant("Trace suite finished cleanly."),
					],
					usage: { input_tokens: 210, output_tokens: 45 },
				},
			})}\n\n`);
			return;
		}

		// Turn 2: slow command to stop via Stop button
		if (serialized.includes("Run a slow command to stop.")) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					model: "gpt-6.1-sol",
					status: "completed",
					output: [
						call("trace_stop", {
							description: "Sleep until user stops",
							command: "sleep 30",
							timeout_s: 60,
						}),
					],
					usage: { input_tokens: 90, output_tokens: 15 },
				},
			})}\n\n`);
			return;
		}

		// Turn 3: first attempt streams partial text then drops connection -> retry + reset-delta;
		// second attempt streams final answer and holds before completion so live quote can run!
		if (serialized.includes("Stream a retried final answer.")) {
			retryTurnAttempts += 1;
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (retryTurnAttempts === 1) {
				res.write(`data: ${JSON.stringify({
					type: "response.output_text.delta",
					delta: "WRONG_RETRY_ATTEMPT_TEXT",
				})}\n\n`);
				res.end();
				return;
			}
			res.write(`data: ${JSON.stringify({
				type: "response.reasoning_summary_text.delta",
				delta: "PRIVATE_REASONING_RETRY_SENTINEL",
			})}\n\n`);
			res.write(`data: ${JSON.stringify({
				type: "response.output_text.delta",
				delta: "FINAL_RETRIED_QUOTE_TARGET",
			})}\n\n`);
			await retriedStreamGate;
			res.end(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					model: "gpt-6.1-sol",
					status: "completed",
					output: [
						{
							type: "reasoning",
							summary: [{ type: "summary_text", text: "PRIVATE_REASONING_RETRY_SUMMARY" }],
						},
						assistant("FINAL_RETRIED_QUOTE_TARGET"),
					],
					usage: { input_tokens: 180, output_tokens: 22 },
				},
			})}\n\n`);
			return;
		}

		throw new Error(`Unexpected fake provider input: ${serialized}`);
	} catch (error) {
		problems.push(error);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

const desktopDir = resolve(fileURLToPath(new URL("..", import.meta.url)));

async function launchApp() {
	const launched = await electron.launch({
		executablePath: electronPath,
		cwd: root,
		args: [desktopDir, `--user-data-dir=${profile}`],
		env: {
			...process.env,
			FREEHANDTS_HOME: home,
			SHELL: "/bin/sh",
			ENV: "",
			FREEHANDTS_DESKTOP_NO_RESTORE_FOCUS: "1",
		},
	});
	await launched.evaluate(({ BrowserWindow, dialog }, folder) => {
		BrowserWindow.getAllWindows()[0]?.setContentSize(1240, 800);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 1 });
	}, project);
	const page = await launched.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	return { launched, page };
}

try {
	await Promise.all([home, project, profile].map((dir) => mkdir(dir, { recursive: true })));
	await writeFile(join(project, "README.md"), "# Trace reasoning fixture\n");
	await new Promise((done) => server.listen(0, "127.0.0.1", done));

	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model: "gpt-6.1-sol",
			api_base: `http://127.0.0.1:${server.address().port}`,
			auth: "none",
			context_window: 500_000,
			sandbox: "host",
			progress_updates: false,
		}),
	);

	let page;
	({ launched: app, page } = await launchApp());

	const getView = () => page.evaluate(async () => (await window.freehand.view()).data);

	// Open project and create a session via real UI buttons
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect.poll(async () => (await getView()).project).toBe(project);
	await page.locator("#new-session").click();
	await expect.poll(async () => (await getView()).session?.meter.sessionId ?? null).not.toBeNull();
	await page.waitForSelector("#prompt:not([hidden])");

	const sessionId = (await getView()).session.meter.sessionId;

	// === TURN 1: Reasoning invisibility + Bash descriptions + failed/timed-out expansion + truncated log ===
	await page.fill("#prompt", "Run the trace inspection suite.");
	await page.click("#send");

	// Wait for assistant reply to settle
	await expect(page.locator("#timeline .message.assistant")).toContainText("Trace suite finished cleanly.", { timeout: 25_000 });
	await expect(page.locator("#stop")).toBeHidden({ timeout: 10_000 });

	// 1) Official reasoning invisibility in conversation timeline (live & settled)
	const timelineText = await page.locator("#timeline").textContent();
	assert.ok(!timelineText.includes("PRIVATE_REASONING"), `Reasoning leaked into conversation UI: ${timelineText}`);
	assert.equal(await page.locator("#timeline .reasoning").count(), 0);

	// 2) Verify shared runtime preserved raw reasoning & usage on disk
	const sessionDir = join(home, "sessions", sessionId);
	const transcriptRaw = await readFile(join(sessionDir, "transcript.json"), "utf8");
	assert.ok(transcriptRaw.includes("PRIVATE_REASONING_SUMMARY_SENTINEL_1"));
	assert.ok(transcriptRaw.includes("PRIVATE_REASONING_ENCRYPTED_SENTINEL_1"));
	const meta = JSON.parse(await readFile(join(sessionDir, ".state", "meta.json"), "utf8"));
	assert.ok(meta.input_tokens >= 350, `Expected preserved input_tokens, got ${meta.input_tokens}`);
	assert.ok(meta.output_tokens >= 80, `Expected preserved output_tokens, got ${meta.output_tokens}`);

	// 3) Record model request count before ALL read-only inspections
	const requestsAfterTurn1 = requests.length;
	assert.equal(requestsAfterTurn1, 2);

	// 4) Model Context drawer still preserves safe reasoning preview (without encrypted_content)
	await page.getByRole("button", { name: "Session details", exact: true }).click();
	await page.click("#inspect-context");
	await expect(page.locator("#context-drawer")).toBeVisible();
	await expect(page.locator("#context-drawer-body")).toContainText("PRIVATE_REASONING_SUMMARY_SENTINEL_1");
	const contextText = await page.locator("#context-drawer-body").textContent();
	assert.ok(!contextText.includes("PRIVATE_REASONING_ENCRYPTED_SENTINEL_1"), "Encrypted reasoning must not leak to context viewer");
	await page.click("#context-close");
	await expect(page.locator("#context-drawer")).toBeHidden();

	// 5) Tool group folding, distinct problem counts, Bash descriptions, default expansion of failed & timed-out steps
	const group = page.locator("#timeline details.tool-group").first();
	await expect(group).toBeVisible();
	await expect(group.locator(":scope > summary")).toHaveText(/4 Bash commands.*1 failed.*1 timed out/);
	await expect(group).toHaveJSProperty("open", false);

	await group.locator(":scope > summary").click();
	await expect(group).toHaveJSProperty("open", true);

	const tools = group.locator("details.tool");
	await expect(tools).toHaveCount(4);

	// Step 0: ok, description shown, raw command preserved, collapsed
	await expect(tools.nth(0).locator(".tool-command.tool-description")).toHaveText("Inspect repository marker");
	await expect(tools.nth(0).locator(".tool-input")).toContainText("printf 'marker-ok\\n'");
	await expect(tools.nth(0)).toHaveAttribute("data-tool-state", "ok");
	await expect(tools.nth(0)).toHaveJSProperty("open", false);

	// Step 1: failed (Exit 7) with >500 chars output -> EXPANDED BY DEFAULT
	await expect(tools.nth(1).locator(".tool-command.tool-description")).toHaveText("Run failing verification");
	await expect(tools.nth(1).locator(".tool-state")).toHaveText("Exit 7");
	await expect(tools.nth(1)).toHaveAttribute("data-tool-state", "failed");
	await expect(tools.nth(1)).toHaveJSProperty("open", true);
	await expect(tools.nth(1).locator(".tool-input")).toContainText("process.exit(7)");

	// Step 2: timed out -> EXPANDED BY DEFAULT
	await expect(tools.nth(2).locator(".tool-command.tool-description")).toHaveText("Wait past command timeout");
	await expect(tools.nth(2).locator(".tool-state")).toHaveText("Timed out");
	await expect(tools.nth(2)).toHaveAttribute("data-tool-state", "timed_out");
	await expect(tools.nth(2)).toHaveJSProperty("open", true);
	await expect(tools.nth(2).locator(".tool-input")).toContainText("sleep 4");

	// Step 3: truncated long output -> indicator + Open full log (keyboard-operable!)
	await expect(tools.nth(3).locator(".tool-command.tool-description")).toHaveText("Emit long build log");
	await expect(tools.nth(3)).toHaveAttribute("data-tool-state", "ok");
	await expect(tools.nth(3)).toHaveAttribute("data-truncated", "true");
	await expect(tools.nth(3).locator(".tool-truncated-badge")).toHaveText("Truncated");
	await expect(tools.nth(3)).toHaveJSProperty("open", false);

	await tools.nth(3).locator(":scope > summary").click();
	await expect(tools.nth(3)).toHaveJSProperty("open", true);
	const previewOutput = await tools.nth(3).locator(".tool-output").textContent();
	assert.ok(previewOutput.includes("HEAD_LINE_MARKER"));
	assert.ok(previewOutput.includes("Output shortened"));
	assert.ok(!previewOutput.includes("FULL_LOG_TAIL_SENTINEL_42"), "Preview output should be truncated before tail sentinel");

	const fullLogBtn = tools.nth(3).locator("button.tool-full-log");
	await expect(fullLogBtn).toHaveText("Open full log");
	await fullLogBtn.focus();
	await page.keyboard.press("Enter");

	const logDialog = page.locator("#tool-log-dialog");
	await expect(logDialog).toHaveJSProperty("open", true);
	await expect(page.locator("#tool-log-origin")).toContainText(`Session ${sessionId}`);
	await expect(page.locator("#tool-log-origin")).toContainText("log/outputs/t001_c");
	await expect(page.locator("#tool-log-content")).toContainText("HEAD_LINE_MARKER");
	await expect(page.locator("#tool-log-content")).toContainText("FULL_LOG_TAIL_SENTINEL_42");

	// Escape closes dialog and restores focus to the triggering Open full log button
	await page.keyboard.press("Escape");
	await expect(logDialog).toHaveJSProperty("open", false);
	const focusedClassAfterEsc = await page.evaluate(() => document.activeElement?.className ?? "");
	assert.ok(focusedClassAfterEsc.includes("tool-full-log"), `Expected focus back on Open full log button, got: ${focusedClassAfterEsc}`);

	// Security check on api.toolOutput: rejects traversal & invalid session
	const securityChecks = await page.evaluate(async (sid) => {
		const traversal = await window.freehand.toolOutput(sid, "../t001_c0.txt");
		const wrongSession = await window.freehand.toolOutput("20261203-000000-fake00", "t001_c0.txt");
		return { traversal, wrongSession };
	}, sessionId);
	assert.equal(securityChecks.traversal.ok, false);
	assert.equal(securityChecks.wrongSession.ok, false);

	// 6) Conversation Find coordination: ignores hidden reasoning & .tool-output-meta chrome, expands collapsed .tool-group & .tool
	await tools.nth(3).locator(":scope > summary").click();
	await group.locator(":scope > summary").click();
	await expect(group).toHaveJSProperty("open", false);

	const findMod = process.platform === "darwin" ? "Meta" : "Control";
	await page.keyboard.press(`${findMod}+f`);
	await expect(page.locator("#conversation-find-bar")).toBeVisible();

	await page.fill("#conversation-find-input", "PRIVATE_REASONING");
	await expect(page.locator("#conversation-find-count")).toHaveText("No matches");

	await page.fill("#conversation-find-input", "Open full log");
	await expect(page.locator("#conversation-find-count")).toHaveText("No matches");

	await page.fill("#conversation-find-input", "Branch in new chat");
	await expect(page.locator("#conversation-find-count")).toHaveText("No matches");

	await page.fill("#conversation-find-input", "HEAD_LINE_MARKER");
	await expect(page.locator("#conversation-find-count")).toHaveText("1 of 2");
	await expect(group).toHaveJSProperty("open", true);
	await expect(tools.nth(3)).toHaveJSProperty("open", true);

	await page.keyboard.press("Escape");
	await expect(page.locator("#conversation-find-bar")).toBeHidden();

	// Zero new model requests across ALL inspections!
	assert.equal(requests.length, requestsAfterTurn1, "Read-only inspections must trigger zero new model requests");

	// Collapse group again before Turn 2 & Turn 3 so Turn 1's folded .tool-group shrinks timeline.children.length!
	await group.locator(":scope > summary").click();
	await expect(group).toHaveJSProperty("open", false);

	// === TURN 2: Stopped Bash step (distinct from failed) ===
	await page.fill("#prompt", "Run a slow command to stop.");
	await page.click("#send");

	// Verify live phase uses Bash description and running state is shown
	await expect(page.locator("#phase")).toContainText("Sleep until user stops", { timeout: 10_000 });
	await expect(page.locator('#timeline details.tool[data-tool-state="running"] .tool-state[data-state="running"]')).toHaveText("Running");

	await page.click("#stop");
	await expect(page.locator("#stop")).toBeHidden({ timeout: 15_000 });

	const stoppedTool = page.locator('#timeline details.tool[data-tool-state="stopped"]');
	await expect(stoppedTool).toHaveCount(1);
	await expect(stoppedTool.locator(".tool-command.tool-description")).toHaveText("Sleep until user stops");
	await expect(stoppedTool.locator(".tool-state")).toHaveText("Stopped");
	await expect(stoppedTool.locator(".tool-state")).toHaveAttribute("data-state", "stopped");

	// === TURN 3: Live quote entryIndex after folded .tool-group AND retry (reset-delta) ===
	await page.fill("#prompt", "Stream a retried final answer.");
	await page.click("#send");

	// Wait until the 2nd (retried) attempt is live-streaming into the timeline!
	const retriedArticle = page.locator("#timeline article.message.assistant", { hasText: "FINAL_RETRIED_QUOTE_TARGET" });
	await expect(retriedArticle).toBeVisible({ timeout: 15_000 });
	assert.equal(retryTurnAttempts, 2, "Expected stream retry + reset-delta to have occurred");

	// Verify discarded first attempt text was removed by reset-delta
	const liveTextDuringRetry = await page.locator("#timeline").textContent();
	assert.ok(!liveTextDuringRetry.includes("WRONG_RETRY_ATTEMPT_TEXT"), "Failed retry delta should be cleared by reset-delta");
	assert.ok(!liveTextDuringRetry.includes("PRIVATE_REASONING"), "Reasoning delta on retried turn must stay hidden");

	// Capture live entryIndex & timeline.children.length BEFORE turn settles!
	const liveIndexInfo = await page.evaluate(() => {
		const timeline = document.getElementById("timeline");
		const articles = [...timeline.querySelectorAll("article.message.assistant")];
		const target = articles.find((el) => el.textContent?.includes("FINAL_RETRIED_QUOTE_TARGET"));
		return {
			liveEntryIndex: Number(target?.dataset.entryIndex),
			timelineChildrenCount: timeline.children.length,
			hasFoldedToolGroup: Boolean(timeline.querySelector(":scope > details.tool-group")),
		};
	});
	assert.equal(liveIndexInfo.hasFoldedToolGroup, true, "Expected Turn 1's folded .tool-group to remain in timeline");
	assert.ok(
		liveIndexInfo.liveEntryIndex >= liveIndexInfo.timelineChildrenCount,
		`Live entryIndex (${liveIndexInfo.liveEntryIndex}) should account for folded .tool-group rather than children.length (${liveIndexInfo.timelineChildrenCount})`,
	);

	// Quote the live streaming assistant reply BEFORE settled re-render!
	await retriedArticle.locator("button.message-quote").click();
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(1);
	await expect(page.locator("#composer-quotes")).toContainText("FINAL_RETRIED_QUOTE_TARGET");

	// Release Turn 3 completion and wait for settled re-render
	releaseRetriedStream();
	await expect(page.locator("#stop")).toBeHidden({ timeout: 15_000 });

	// Verify the settled entryIndex matches the live entryIndex we captured!
	const settledInfo = await page.evaluate(async () => {
		const view = await window.freehand.view();
		const entries = view.data.session.entries;
		const actualIndex = entries.findIndex((entry) => entry.kind === "assistant" && entry.text.includes("FINAL_RETRIED_QUOTE_TARGET"));
		const articles = [...document.querySelectorAll("#timeline article.message.assistant")];
		const target = articles.find((el) => el.textContent?.includes("FINAL_RETRIED_QUOTE_TARGET"));
		return {
			actualIndex,
			domIndex: Number(target?.dataset.entryIndex),
		};
	});
	assert.equal(liveIndexInfo.liveEntryIndex, settledInfo.actualIndex, "Live quote entryIndex must match settled session.entries index exactly");
	assert.equal(settledInfo.domIndex, settledInfo.actualIndex);

	// Jump via quote pill -> must highlight and focus the exact retried assistant message!
	await page.locator("#composer-quotes .quote-pill-jump").click();
	const jumpedTarget = await page.evaluate(() => {
		const active = document.activeElement;
		return {
			entryIndex: Number(active?.dataset?.entryIndex),
			text: active?.textContent ?? "",
		};
	});
	assert.equal(jumpedTarget.entryIndex, settledInfo.actualIndex);
	assert.ok(jumpedTarget.text.includes("FINAL_RETRIED_QUOTE_TARGET"));

	// === RELOAD PERSISTENCE CHECK (Zero new model requests!) ===
	const requestsBeforeReload = requests.length;
	await app.close();
	app = undefined;

	({ launched: app, page } = await launchApp());
	await expect(page.locator("#timeline .message.assistant").last()).toContainText("FINAL_RETRIED_QUOTE_TARGET", { timeout: 15_000 });

	const reloadedText = await page.locator("#timeline").textContent();
	assert.ok(!reloadedText.includes("PRIVATE_REASONING"), "Reasoning must remain invisible after reload");
	assert.equal(await page.locator("#timeline .reasoning").count(), 0);

	// Tool group & failed/timed-out expansion & full log after reload
	const reloadedGroup = page.locator("#timeline details.tool-group").first();
	await expect(reloadedGroup.locator(":scope > summary")).toHaveText(/4 Bash commands.*1 failed.*1 timed out/);
	await reloadedGroup.locator(":scope > summary").click();
	const reloadedTools = reloadedGroup.locator("details.tool");
	await expect(reloadedTools.nth(1)).toHaveJSProperty("open", true);
	await expect(reloadedTools.nth(2)).toHaveJSProperty("open", true);
	await reloadedTools.nth(3).locator(":scope > summary").click();
	await reloadedTools.nth(3).locator("button.tool-full-log").click();
	await expect(page.locator("#tool-log-dialog")).toHaveJSProperty("open", true);
	await expect(page.locator("#tool-log-origin")).toContainText(`Session ${sessionId}`);
	await expect(page.locator("#tool-log-content")).toContainText("FULL_LOG_TAIL_SENTINEL_42");
	await page.keyboard.press("Escape");
	await expect(page.locator("#tool-log-dialog")).toHaveJSProperty("open", false);

	// Stopped step preserved after reload
	await expect(page.locator('#timeline details.tool[data-tool-state="stopped"] .tool-state[data-state="stopped"]')).toHaveText("Stopped");

	// Zero new model requests on reload and full-log inspection!
	assert.equal(requests.length, requestsBeforeReload, "Reload and full-log inspection must trigger zero new model requests");

	assert.deepEqual(problems, []);
	console.log("Trace & reasoning Electron smoke passed.");
} finally {
	releaseRetriedStream?.();
	await app?.close().catch(() => {});
	server.close();
	await rm(root, { recursive: true, force: true });
}
