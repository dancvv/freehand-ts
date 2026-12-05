import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-conv-find-smoke-"));
const project = join(temp, "project");
const home = join(temp, "home");
const model = "gpt-6.1-sol";
const modKey = process.platform === "darwin" ? "Meta" : "Control";
const requests = [];
const errors = [];

let pushSecondStreamDelta = null;
let finishStreamTurn = null;

const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	requests.push(payload);
	res.writeHead(200, { "content-type": "text/event-stream" });

	const complete = (output) =>
		res.end(
			"data: " +
				JSON.stringify({
					type: "response.completed",
					response: {
						model,
						status: "completed",
						output,
						usage: { input_tokens: 40, output_tokens: 12 },
					},
				}) +
				"\n\n",
		);
	const say = (text) => complete([{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }]);
	const lastUser = payload.input.findLast((item) => item.role === "user");
	const lastText = lastUser?.content?.find((part) => part.type === "input_text")?.text ?? "";
	const hasToolResults = payload.input.some((item) => item.type === "function_call_output");

	if (lastText.includes("SEED_SESSION_A") && !hasToolResults) {
		// Emit 3 Bash calls so ToolTrace.group() bundles them into a collapsed .tool-group containing collapsed .tool rows.
		complete([
			{
				type: "function_call",
				name: "bash",
				call_id: "c1",
				arguments: JSON.stringify({
					command: "printf 'step1 %s %s%s\\n' 'ALPHA_NEEDLE' '<script>a.*' 'b[1]</script>' && seq 1 40",
					timeout_s: 10,
				}),
			},
			{
				type: "function_call",
				name: "bash",
				call_id: "c2",
				arguments: JSON.stringify({
					command: "printf 'step2 ALPHA_NEEDLE repeat ALPHA_NEEDLE 中文检索测试\\n' && seq 1 40",
					timeout_s: 10,
				}),
			},
			{
				type: "function_call",
				name: "bash",
				call_id: "c3",
				arguments: JSON.stringify({
					command: "seq 1 45 && printf 'deep tail ALPHA_NEEDLE end\\n'",
					timeout_s: 10,
				}),
			},
		]);
		return;
	}
	if (lastText.includes("SEED_SESSION_A") && hasToolResults) {
		const filler = Array.from({ length: 24 }, (_, i) => `Paragraph line ${i + 1} for scroll testing.`).join("\n\n");
		say(`Top reply ALPHA_NEEDLE 中文检索测试\n\n${filler}\n\nBottom reply ALPHA_NEEDLE done.`);
		return;
	}
	if (lastText.includes("SEED_SESSION_B")) {
		say("Session B only has BETA_ONLY_MARKER here.");
		return;
	}
	if (lastText.includes("LIVE_STREAM_TURN")) {
		const streamDelta = (delta) =>
			res.write(
				"data: " +
					JSON.stringify({
						type: "response.output_text.delta",
						output_index: 0,
						content_index: 0,
						delta,
					}) +
					"\n\n",
			);
		streamDelta("Streaming start STREAM_TOKEN_ONE.");
		pushSecondStreamDelta = () => streamDelta(" Later arrives STREAM_TOKEN_TWO.");
		finishStreamTurn = () =>
			complete([
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Streaming start STREAM_TOKEN_ONE. Later arrives STREAM_TOKEN_TWO." }],
				},
			]);
		return;
	}
	say("Fallback answer.");
});

let app = null;

try {
	await Promise.all([mkdir(home, { recursive: true }), mkdir(project, { recursive: true })]);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model,
			api_base: `http://127.0.0.1:${server.address().port}`,
			auth: "none",
			sandbox: "host",
			progress_updates: false,
		}),
	);

	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${join(temp, "profile")}`],
		env: { ...process.env, FREEHANDTS_HOME: home },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (err) => errors.push(err.message));
	await expect(page.locator("#phase")).toHaveText("Ready");
	// Keep the Electron test window out of the macOS foreground so external OS keystrokes never disturb test focus.
	await app.evaluate(({ app: electronApp }) => {
		if (process.platform === "darwin") electronApp.hide();
	});

	await app.evaluate(({ dialog }, dir) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("project");

	// Seed Session A with collapsed .tool-group + collapsed Bash steps + scrollable assistant reply.
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();
	const sessionA = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	await page.locator("#prompt").fill("SEED_SESSION_A run tools");
	await page.locator("#send").click();
	await expect(page.locator("#timeline")).toContainText("Bottom reply ALPHA_NEEDLE done.");
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Verify the tool group and inner Bash steps start collapsed!
	const initialCollapsed = await page.evaluate(() => {
		const group = document.querySelector("#timeline details.tool-group");
		const tools = [...document.querySelectorAll("#timeline details.tool")];
		return {
			hasGroup: Boolean(group),
			groupOpen: group ? group.open : null,
			toolCount: tools.length,
			allToolsClosed: tools.every((tool) => !tool.open),
		};
	});
	assert.equal(initialCollapsed.hasGroup, true);
	assert.equal(initialCollapsed.groupOpen, false);
	assert.equal(initialCollapsed.toolCount, 3);
	assert.equal(initialCollapsed.allToolsClosed, true);

	// Seed Session B with distinct text so we can test strict A/B isolation.
	await page.locator("#new-session").click();
	await expect(page.locator("#timeline")).toBeEmpty();
	const sessionB = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	await page.locator("#prompt").fill("SEED_SESSION_B isolated");
	await page.locator("#send").click();
	await expect(page.locator("#timeline")).toContainText("BETA_ONLY_MARKER");
	await expect(page.locator("#stop")).toBeHidden();

	// Return to Session A and record provider request baseline — ZERO requests allowed during Find!
	await page.locator(`[data-tab-session-id="${sessionA}"] .tab-button`).click();
	await expect(page.locator("#timeline")).toContainText("Bottom reply ALPHA_NEEDLE done.");
	const baselineRequests = requests.length;

	// Save a DOM node reference to verify Find never rebuilds the transcript on keystrokes.
	await page.evaluate(() => {
		window.__firstTimelineChild = document.querySelector("#timeline")?.firstElementChild ?? null;
	});

	// 1. Open Find via real Cmd/Ctrl+F from #prompt.
	await page.locator("#prompt").focus();
	await page.keyboard.press(`${modKey}+f`);
	await expect(page.locator("#conversation-find-bar")).toBeVisible();
	await expect(page.locator("#conversation-find-input")).toBeFocused();
	await expect(page.locator("#conversation-find-bar")).toContainText("In chat");

	// Search case-insensitively for repeated token across collapsed tools + visible messages.
	await page.locator("#conversation-find-input").fill("alpha_needle");
	const totalMatches = await page.evaluate(() => Number(document.getElementById("conversation-find-bar").dataset.matchCount));
	assert.ok(totalMatches >= 6, `expected >= 6 matches across collapsed tools and reply, got ${totalMatches}`);
	await expect(page.locator("#conversation-find-count")).toHaveText(`1 of ${totalMatches}`);

	// Verify CSS Custom Highlights registered and transcript DOM untouched (no <mark>, same child node).
	const domCheck = await page.evaluate(() => ({
		sameRootChild: document.querySelector("#timeline")?.firstElementChild === window.__firstTimelineChild,
		markCount: document.querySelectorAll("#timeline mark").length,
		allHighlightSize: CSS.highlights.get("conversation-find")?.size ?? 0,
		activeHighlightSize: CSS.highlights.get("conversation-find-active")?.size ?? 0,
	}));
	assert.equal(domCheck.sameRootChild, true);
	assert.equal(domCheck.markCount, 0);
	assert.equal(domCheck.allHighlightSize, totalMatches);
	assert.equal(domCheck.activeHighlightSize, 1);

	// Step through every match with Enter & Next button; verify collapsed .tool-group and .tool open + scroll + wrap!
	let sawOpenedGroupAndTool = false;
	const scrollPositions = new Set();
	for (let step = 1; step <= totalMatches; step += 1) {
		await page.keyboard.press("Enter");
		const expected = step === totalMatches ? 1 : step + 1;
		await expect(page.locator("#conversation-find-count")).toHaveText(`${expected} of ${totalMatches}`);
		const state = await page.evaluate(() => {
			const group = document.querySelector("#timeline details.tool-group");
			const openTools = [...document.querySelectorAll("#timeline details.tool")].filter((d) => d.open).length;
			const active = document.querySelector('#timeline [data-find-active-match="true"]');
			const scrollTop = Math.round(document.getElementById("scroll")?.scrollTop ?? 0);
			return { groupOpen: Boolean(group?.open), openTools, hasActive: Boolean(active), scrollTop };
		});
		assert.equal(state.hasActive, true);
		scrollPositions.add(state.scrollTop);
		if (state.groupOpen && state.openTools > 0) sawOpenedGroupAndTool = true;
	}
	assert.equal(sawOpenedGroupAndTool, true, "expected stepping matches to expand collapsed .tool-group and .tool");
	assert.ok(scrollPositions.size >= 2, `expected active match scrolling across long transcript, saw scrollTops: ${[...scrollPositions]}`);

	// Previous wrap: 1 of N -> N of N via Shift+Enter, then back to N-1 via Prev button, then Cmd/Ctrl+G forward.
	await page.keyboard.press("Shift+Enter");
	await expect(page.locator("#conversation-find-count")).toHaveText(`${totalMatches} of ${totalMatches}`);
	await page.locator("#conversation-find-prev").click();
	await expect(page.locator("#conversation-find-count")).toHaveText(`${totalMatches - 1} of ${totalMatches}`);
	await page.keyboard.press(`${modKey}+g`);
	await expect(page.locator("#conversation-find-count")).toHaveText(`${totalMatches} of ${totalMatches}`);
	await page.keyboard.press(`${modKey}+Shift+g`);
	await expect(page.locator("#conversation-find-count")).toHaveText(`${totalMatches - 1} of ${totalMatches}`);

	// 2. Safe literal matching with regex + HTML metacharacters.
	await page.locator("#conversation-find-input").fill("<script>a.*b[1]</script>");
	await expect(page.locator("#conversation-find-count")).toHaveText("1 of 1");

	// 3. Chinese + IME composition: Enter/Escape during IME composition must NOT step or close!
	await page.locator("#conversation-find-input").fill("");
	await page.locator("#conversation-find-input").focus();
	await page.locator("#conversation-find-input").evaluate((el) => {
		el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "zhongwen" }));
		el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
		el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
	});
	await expect(page.locator("#conversation-find-bar")).toBeVisible();
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Input.imeSetComposition", { text: "中文", selectionStart: 2, selectionEnd: 2 });
	await cdp.send("Input.insertText", { text: "中文检索测试" });
	await cdp.detach();
	await page.locator("#conversation-find-input").evaluate((el) => {
		el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文检索测试" }));
	});
	await expect(page.locator("#conversation-find-input")).toHaveValue("中文检索测试");
	const zhCount = await page.evaluate(() => Number(document.getElementById("conversation-find-bar").dataset.matchCount));
	assert.ok(zhCount >= 2, `expected >= 2 Chinese matches, got ${zhCount}`);
	await expect(page.locator("#conversation-find-count")).toHaveText(`1 of ${zhCount}`);

	// 4. Escape closes Find, clears highlights, and restores focus to #prompt.
	await page.keyboard.press("Escape");
	await expect(page.locator("#conversation-find-bar")).toBeHidden();
	await expect(page.locator("#prompt")).toBeFocused();
	const clearedHighlights = await page.evaluate(() => ({
		all: CSS.highlights.has("conversation-find"),
		active: CSS.highlights.has("conversation-find-active"),
	}));
	assert.deepEqual(clearedHighlights, { all: false, active: false });

	// 5. Open Find from Session Menu (#session-menu-button -> #menu-find-conversation) and verify A/B isolation.
	await page.locator("#session-menu-button").click();
	await expect(page.locator("#menu-find-conversation")).toBeVisible();
	await page.locator("#menu-find-conversation").click();
	await expect(page.locator("#conversation-find-bar")).toBeVisible();
	await page.locator("#conversation-find-input").fill("ALPHA_NEEDLE");
	await expect(page.locator("#conversation-find-count")).toContainText(`of ${totalMatches}`);

	// Switch to Session B: Find bar closes, no A highlights leak, searching ALPHA_NEEDLE yields No matches, BETA works.
	await page.locator(`[data-tab-session-id="${sessionB}"] .tab-button`).click();
	await expect(page.locator("#conversation-find-bar")).toBeHidden();
	await expect(page.locator("#timeline")).toContainText("BETA_ONLY_MARKER");
	await page.locator("#prompt").focus();
	await page.keyboard.press(`${modKey}+f`);
	await expect(page.locator("#conversation-find-bar")).toBeVisible();
	await expect(page.locator("#conversation-find-input")).toHaveValue("");
	await page.locator("#conversation-find-input").fill("ALPHA_NEEDLE");
	await expect(page.locator("#conversation-find-count")).toHaveText("No matches");
	await page.locator("#conversation-find-input").fill("BETA_ONLY_MARKER");
	await expect(page.locator("#conversation-find-count")).toHaveText("1 of 1");
	await page.keyboard.press("Escape");
	await expect(page.locator("#conversation-find-bar")).toBeHidden();

	// Zero provider requests during all local Find operations!
	assert.equal(requests.length, baselineRequests);

	// 6. Live streamed transcript search + Escape closes Find WITHOUT stopping the active turn!
	await page.locator(`[data-tab-session-id="${sessionA}"] .tab-button`).click();
	await page.locator("#prompt").fill("LIVE_STREAM_TURN");
	await page.locator("#send").click();
	await expect.poll(() => typeof pushSecondStreamDelta).toBe("function");
	await expect(page.locator("#timeline")).toContainText("STREAM_TOKEN_ONE");
	await expect(page.locator("#stop")).toBeVisible();

	await page.keyboard.press(`${modKey}+f`);
	await expect(page.locator("#conversation-find-bar")).toBeVisible();
	await page.locator("#conversation-find-input").fill("STREAM_TOKEN");
	await expect(page.locator("#conversation-find-count")).toHaveText("1 of 1");

	// Stream a second delta while Find is open -> match count updates live without stopping or rebuilding!
	pushSecondStreamDelta();
	await expect(page.locator("#timeline")).toContainText("STREAM_TOKEN_TWO");
	await expect(page.locator("#conversation-find-count")).toHaveText("1 of 2");

	// Press Escape while turn is actively running: closes Find, does NOT stop the running turn!
	await page.keyboard.press("Escape");
	await expect(page.locator("#conversation-find-bar")).toBeHidden();
	await expect(page.locator("#stop")).toBeVisible();
	await expect(page.locator("#phase")).not.toHaveText("Stopping turn");

	// Complete the streamed turn cleanly.
	finishStreamTurn();
	await expect(page.locator("#stop")).toBeHidden();
	assert.equal(requests.length, baselineRequests + 1);
	assert.deepEqual(errors, []);

	process.stdout.write("Conversation Find Electron smoke passed.\n");
} finally {
	if (finishStreamTurn) finishStreamTurn();
	if (app) await app.close().catch(() => {});
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await rm(temp, { recursive: true, force: true });
}
