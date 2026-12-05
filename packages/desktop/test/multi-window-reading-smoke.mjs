import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-mw-reading-"));
const home = join(temp, "home");
const profile = join(temp, "profile");
const project = join(temp, "project");
const model = "gpt-6.1-sol";
const env = { ...process.env, FREEHANDTS_HOME: home, FREEHANDTS_DESKTOP_NO_FOCUS: "1" };
const args = [appDir, `--user-data-dir=${profile}`];

const requests = [];
const errors = [];

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push(body);
		res.writeHead(200, { "content-type": "text/event-stream" });
		let full = "";
		for (let i = 1; i <= 12; i++) {
			const chunk = `Streamed fragment ${i} line A.\n\nStreamed fragment ${i} line B.\n\nStreamed fragment ${i} line C.\n\nStreamed fragment ${i} line D.\n\n`;
			full += chunk;
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: chunk })}\n\n`);
			await new Promise((r) => setTimeout(r, 20));
		}
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				model,
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: full }] }],
				usage: { input_tokens: 20, output_tokens: 24 },
			},
		})}\n\n`);
		res.end();
	} catch (error) {
		errors.push(error);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

async function launch() {
	const app = await electron.launch({ executablePath: electronPath, args, env });
	const page = await app.firstWindow();
	page.on("pageerror", (err) => errors.push(err));
	await expect(page.locator("#phase")).toHaveText("Ready");
	return { app, page };
}

const activeSessionId = (page) => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId ?? null);

let app;
try {
	await Promise.all([mkdir(home), mkdir(project)]);
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${server.address().port}`,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	}));

	let pageA;
	({ app, page: pageA } = await launch());
	await app.evaluate(({ dialog }, dir) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await pageA.locator("#pick-project").click();
	await pageA.locator("#add-project-browse").click();
	await expect(pageA.locator("#project-name")).toHaveText("project");

	// Create two sessions: longSession and otherSession.
	await pageA.locator("#new-session").click();
	const longId = await activeSessionId(pageA);
	assert.ok(longId);
	await pageA.locator("#new-session").click();
	const otherId = await activeSessionId(pageA);
	assert.ok(otherId && otherId !== longId);

	// Populate longId with 24 real turns so the conversation timeline overflows vertically by thousands of pixels.
	const longDir = join(home, "sessions", longId);
	await mkdir(join(longDir, "log"), { recursive: true });
	const journalLines = [];
	const transcriptItems = [];
	for (let i = 1; i <= 24; i++) {
		const q = `Question ${i}: checking scroll fidelity on turn ${i}.`;
		const a = `Answer ${i}: detailed response paragraph ${i} with unique marker REPLY_MARKER_${i}.\n\nSecond paragraph of answer ${i} to create real vertical height.`;
		journalLines.push(JSON.stringify({ kind: "user", text: q }));
		journalLines.push(JSON.stringify({ kind: "assistant", text: a }));
		journalLines.push(JSON.stringify({ kind: "turn_end", status: "replied" }));
		transcriptItems.push({ type: "message", role: "user", content: [{ type: "input_text", text: q }] });
		transcriptItems.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: a }] });
	}
	await writeFile(join(longDir, "log", "journal.jsonl"), journalLines.join("\n") + "\n");
	await writeFile(join(longDir, "transcript.json"), JSON.stringify({ items: transcriptItems }));

	// Open longId in Window A, then open Window B on the SAME longId.
	await pageA.locator(`[data-session-id="${longId}"]`).click();
	await expect(pageA.locator("#timeline")).toContainText("REPLY_MARKER_24");

	const secondWin = app.waitForEvent("window");
	await pageA.locator("#new-window").click();
	const pageB = await secondWin;
	pageB.on("pageerror", (err) => errors.push(err));
	await expect(pageB.locator("#phase")).toHaveText("Ready");
	await pageB.locator(`[data-session-id="${longId}"]`).click();
	await expect(pageB.locator("#timeline")).toContainText("REPLY_MARKER_24");

	// Verify both windows start at the bottom of the long conversation.
	const metricsA = await pageA.locator("#scroll").evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }));
	assert.ok(metricsA.height - metricsA.client > 400, "Long chat must overflow vertically");
	assert.ok(metricsA.top > 300, "Initial load should follow bottom");

	// 1. Window A quotes Answer 1 (at top) and writes a draft; Window B quotes Answer 24 (at bottom) and writes its own draft.
	await pageA.locator("article.message.assistant").first().locator(".message-quote").click();
	await expect(pageA.locator("#composer-quotes")).toContainText("REPLY_MARKER_1");
	await pageA.locator("#prompt").evaluate((el) => {
		el.value += "Window A note";
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});

	await pageB.locator("article.message.assistant").last().locator(".message-quote").click();
	await expect(pageB.locator("#composer-quotes")).toContainText("REPLY_MARKER_24");
	await pageB.locator("#prompt").evaluate((el) => {
		el.value += "Window B note";
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});

	// 2. Window A intentionally scrolls ALL THE WAY UP to scrollTop=0 (first message).
	//    Window B scrolls to the middle (360px).
	await pageA.locator("#scroll").evaluate((el) => {
		el.scrollTop = 0;
		el.dispatchEvent(new Event("scroll"));
	});
	await pageB.locator("#scroll").evaluate((el) => {
		el.scrollTop = 360;
		el.dispatchEvent(new Event("scroll"));
	});
	// Wait for debounced persistence (200ms).
	await pageA.waitForTimeout(300);

	// Verify per-window localStorage keys are isolated and zero model requests occurred.
	const storageKeys = await pageA.evaluate(() => Object.keys(localStorage).sort());
	assert.ok(storageKeys.includes("freehand.workbench-ui.v2:main"), `Expected main UI key in ${JSON.stringify(storageKeys)}`);
	assert.ok(storageKeys.includes("freehand.workbench-ui.v2:window-2"), `Expected window-2 UI key in ${JSON.stringify(storageKeys)}`);
	assert.ok(storageKeys.includes("freehand.draft-quotes.v2:main"), `Expected main quote key in ${JSON.stringify(storageKeys)}`);
	assert.ok(storageKeys.includes("freehand.draft-quotes.v2:window-2"), `Expected window-2 quote key in ${JSON.stringify(storageKeys)}`);
	await expect(pageA.locator("#composer-quotes")).not.toContainText("REPLY_MARKER_24");
	await expect(pageB.locator("#composer-quotes")).not.toContainText("REPLY_MARKER_1");
	assert.equal(requests.length, 0);

	// 3. Switch Window A away to otherId and back to longId, and switch Window B away and back too:
	//    Window A MUST preserve intentional top (scrollTop === 0, NOT jump to bottom!), AND its quote pill & draft!
	//    Window B MUST preserve mid (360px) AND its own quote pill & draft untouched!
	await pageA.locator(`[data-session-id="${otherId}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(otherId);
	await pageA.locator(`[data-session-id="${longId}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(longId);

	await pageB.locator(`[data-session-id="${otherId}"]`).click();
	await expect.poll(() => activeSessionId(pageB)).toBe(otherId);
	await pageB.locator(`[data-session-id="${longId}"]`).click();
	await expect.poll(() => activeSessionId(pageB)).toBe(longId);

	const topAfterSwitchA = await pageA.locator("#scroll").evaluate((el) => el.scrollTop);
	const topAfterSwitchB = await pageB.locator("#scroll").evaluate((el) => el.scrollTop);
	assert.equal(topAfterSwitchA, 0, "Intentional scrollTop=0 must be preserved on tab return (must not jump to bottom)");
	assert.ok(Math.abs(topAfterSwitchB - 360) <= 5, `Window B mid scrollTop must remain ~360 after tab switch, got ${topAfterSwitchB}`);
	await expect(pageA.locator("#composer-quotes")).toContainText("REPLY_MARKER_1");
	await expect(pageA.locator("#composer-quotes")).not.toContainText("REPLY_MARKER_24");
	await expect(pageB.locator("#composer-quotes")).toContainText("REPLY_MARKER_24");
	await expect(pageB.locator("#composer-quotes")).not.toContainText("REPLY_MARKER_1");

	// Verify exact quote text fidelity (no trailing whitespace injected).
	const promptAVal = await pageA.locator("#prompt").inputValue();
	assert.ok(promptAVal.endsWith("Window A note"), `Expected exact ending without extra spaces, got: ${JSON.stringify(promptAVal)}`);
	const promptBVal = await pageB.locator("#prompt").inputValue();
	assert.ok(promptBVal.endsWith("Window B note"), `Expected exact ending without extra spaces, got: ${JSON.stringify(promptBVal)}`);
	assert.equal(requests.length, 0);

	// 4. Window B scrolls to bottom (true followBottom=true), switches away & back -> stays at bottom!
	await pageB.locator("#scroll").evaluate((el) => {
		el.scrollTop = el.scrollHeight;
		el.dispatchEvent(new Event("scroll"));
	});
	await pageB.locator(`[data-session-id="${otherId}"]`).click();
	await expect.poll(() => activeSessionId(pageB)).toBe(otherId);
	await pageB.locator(`[data-session-id="${longId}"]`).click();
	await expect.poll(() => activeSessionId(pageB)).toBe(longId);
	const atBottomB = await pageB.locator("#scroll").evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 75);
	assert.equal(atBottomB, true, "Window B following bottom must stay at bottom after switching back");

	// 5. Verify close & reopen preserves Window A's intentional TOP (scrollTop === 0) + draft + quote origin!
	const bClosed = pageB.waitForEvent("close");
	await pageB.close();
	await bClosed;
	await app.close();
	app = undefined;

	({ app, page: pageA } = await launch());
	await expect.poll(() => activeSessionId(pageA)).toBe(longId);
	const topAfterRestartA = await pageA.locator("#scroll").evaluate((el) => el.scrollTop);
	assert.equal(topAfterRestartA, 0, "Intentional scrollTop=0 must survive app close and reopen");
	await expect(pageA.locator("#composer-quotes")).toContainText("REPLY_MARKER_1");
	await expect(pageA.locator("#prompt")).toHaveValue(promptAVal);
	assert.equal(requests.length, 0);

	// 6. Verify streaming fragments do NOT write workbench-ui to localStorage on every delta!
	await pageA.locator(`[data-session-id="${otherId}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(otherId);
	await pageA.evaluate(() => {
		const orig = Storage.prototype.setItem;
		globalThis.__uiWritesDuringStream = 0;
		Storage.prototype.setItem = function (key, value) {
			if (typeof key === "string" && key.startsWith("freehand.workbench-ui.")) {
				globalThis.__uiWritesDuringStream += 1;
			}
			return orig.call(this, key, value);
		};
	});
	await pageA.locator("#prompt").fill("Stream 12 fragments");
	await pageA.locator("#prompt").press("Enter");
	await expect(pageA.locator("#timeline")).toContainText("Streamed fragment 12 line D.");
	await expect(pageA.locator("#phase")).toHaveText("Ready");
	// Wait past the 200ms scroll persistence debounce to ensure zero delayed writes either.
	await pageA.waitForTimeout(300);
	const streamMetrics = await pageA.evaluate(() => {
		const el = document.getElementById("scroll");
		return {
			writes: globalThis.__uiWritesDuringStream,
			scrollTop: el ? el.scrollTop : 0,
			overflow: el ? el.scrollHeight - el.clientHeight : 0,
		};
	});
	assert.ok(streamMetrics.overflow > 200 && streamMetrics.scrollTop > 150, `Expected overflowing auto-scroll during stream, got ${JSON.stringify(streamMetrics)}`);
	assert.equal(streamMetrics.writes, 0, `Streaming 12 overflowing fragments must trigger 0 workbench-ui localStorage writes, got ${streamMetrics.writes}`);

	await app.close();
	app = undefined;
	assert.deepEqual(errors, []);
	process.stdout.write("Multi-window reading position & quote metadata E2E passed.\n");
} finally {
	if (app) {
		try { app.process().kill("SIGKILL"); } catch {}
	}
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await rm(temp, { recursive: true, force: true });
}
