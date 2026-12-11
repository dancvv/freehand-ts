import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const installedExecutable = process.env.FHT_TEST_EXECUTABLE;
const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-ade-smoke-")));
const output = resolve(process.env.FREEHANDTS_ADE_SMOKE_OUTPUT ?? join(tmpdir(), "freehandts-ade-shots"));
const home = join(root, "home");
const profile = join(root, "profile");
const projectA = join(root, "alpha", "report");
const projectB = join(root, "beta", "report");
const vanishedFolder = join(root, "removed-empty-folder");
const model = "gpt-6.1-sol";
const quoteReplyText = "两个请求各自启动了刷新。\n\n让后到的调用复用同一个 Promise，避免 401 竞态！";
const requests = [];
const held = new Map();
const problems = [];
let app;

function sseHeaders(res) {
	res.writeHead(200, { "content-type": "text/event-stream" });
}
function emit(res, event) {
	res.write(`data: ${JSON.stringify(event)}\n\n`);
}
function complete(res, text) {
	emit(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model,
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			usage: { input_tokens: 44, output_tokens: 18 },
		},
	});
	res.end();
}

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.deepEqual(body.tools.map(({ name }) => name), ["bash"]);
		requests.push(body);
		const last = body.input.findLast((item) => item.role !== "developer");
		const text = JSON.stringify(last);
		sseHeaders(res);

		if (text.includes("检查令牌并发刷新")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "两个请求各自启动了刷新。" });
			held.set("turn-a", () => {
				emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "\n\n让后到的调用复用同一个 Promise，避免 401 竞态！" });
				complete(res, quoteReplyText);
			});
		} else if (text.includes("整理最近的发布变更")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "正在逐项核对本次发布的变更。" });
			held.set("turn-b", () => complete(res, "本次发布的变更已经整理完成。"));
		} else if (text.includes("Hold keymap turn")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Waiting for follow-up." });
			held.set("turn-keymap", () => complete(res, "Keymap turn finished."));
		} else if (text.includes("Hold alternate turn")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Waiting for alternate follow-up." });
			held.set("turn-alt", () => complete(res, "Alternate turn finished."));
		} else if (text.includes("Hold close-tab turn")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Background tab still running." });
			held.set("turn-close", () => complete(res, "Background tab finished."));
		} else {
			complete(res, "Acknowledged.");
		}
	} catch (error) {
		problems.push(error);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

async function launch() {
	const instance = await electron.launch({
		executablePath: installedExecutable || electronPath,
		args: [...(installedExecutable ? [] : [appDir]), `--user-data-dir=${profile}`],
		env: { ...process.env, FREEHANDTS_HOME: home, FREEHANDTS_DESKTOP_NO_FOCUS: "1" },
	});
	const page = await instance.firstWindow();
	assert.deepEqual(await instance.evaluate(({ app }) => [app.getPath("userData"), process.env.FREEHANDTS_HOME]), [profile, home]);
	page.on("pageerror", (error) => problems.push(error));
	await instance.evaluate(({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows()[0];
		win?.setFocusable(false);
		win?.blur();
	});
	await expect(page.locator("#phase")).toHaveText("Ready");
	return { instance, page };
}

async function release(key) {
	await expect.poll(() => held.has(key)).toBe(true);
	const fn = held.get(key);
	held.delete(key);
	fn();
}

async function shot(instance, page, name) {
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const png = await instance.evaluate(async ({ BrowserWindow }) =>
		(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
	await writeFile(join(output, `${name}.png`), Buffer.from(png, "base64"));
}

async function assertComposerActionsSameRow(page, label) {
	const boxes = await page.evaluate(() => {
		const ids = ["steer-now", "send", "stop"];
		return ids.map((id) => {
			const el = document.getElementById(id);
			if (!el || el.hidden) return null;
			const r = el.getBoundingClientRect();
			return { id, top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
		});
	});
	const [queueBox, sendBox, stopBox] = boxes;
	assert.ok(queueBox && sendBox && stopBox, `${label}: expected steer-now, send, and stop to be visible`);
	assert.ok(Math.abs(queueBox.top - sendBox.top) <= 4, `${label}: steer-now and send must align horizontally: ${JSON.stringify(boxes)}`);
	assert.ok(Math.abs(sendBox.top - stopBox.top) <= 4, `${label}: send and stop must stay on the same row: ${JSON.stringify(boxes)}`);
	assert.ok(queueBox.right <= sendBox.left && sendBox.right <= stopBox.left, `${label}: actions order left-to-right: ${JSON.stringify(boxes)}`);
}

try {
	await Promise.all([
		mkdir(projectA, { recursive: true }),
		mkdir(projectB, { recursive: true }),
		mkdir(vanishedFolder),
		mkdir(home, { recursive: true }),
		mkdir(output, { recursive: true }),
	]);
	await writeFile(join(projectA, "alpha.txt"), "alpha checkout\n");
	await writeFile(join(projectB, "beta.txt"), "beta checkout\n");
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
		session_titles: "off",
	}));

	let page;
	({ instance: app, page } = await launch());
	await app.evaluate(({ BrowserWindow, dialog, nativeTheme }, initialFolder) => {
		nativeTheme.themeSource = "light";
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 820);
		globalThis.adeFolder = initialFolder;
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.adeFolder] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
	}, projectA);

	const pick = async (folder) => {
		await app.evaluate((_electron, next) => { globalThis.adeFolder = next; }, folder);
		await page.locator("#pick-project").click();
		await page.locator("#add-project-browse").click();
		await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.project)).toBe(folder);
	};

	const view = () => page.evaluate(async () => (await window.freehand.view()).data);
	const tabIds = () => page.locator("#tabs .tab-unit").evaluateAll((tabs) => tabs.map((tab) => tab.dataset.tabSessionId));
	const selectFolder = (path) => page.locator(`#sessions [data-project-path="${path}"] .project-group-select`).click();
	const selectTreeSession = (id) => page.locator(`#sessions button[data-session-id="${id}"]`).click();
	const assertFolder = async (path, ids, selected) => {
		await expect.poll(tabIds).toEqual(ids);
		await expect.poll(async () => {
			const state = await view();
			return [state.project, state.tabs.map((tab) => tab.id), state.session?.meter.sessionId ?? null];
		}).toEqual([path, ids, selected]);
	};

	// 1. Register two identically-named projects (alpha/report & beta/report) and create sessions in each.
	await pick(vanishedFolder);
	const vanishedRow = page.locator(`#sessions [data-project-path="${vanishedFolder}"]`);
	await expect(vanishedRow).toBeVisible();
	await pick(projectA);
	await rm(vanishedFolder, { recursive: true });
	await page.locator("#refresh").click();
	await expect(vanishedRow).toHaveCount(0);
	await expect(page.locator(`#sessions [data-project-path="${projectA}"]`)).toBeVisible();
	await assertFolder(projectA, [], null);
	await page.locator("#new-session").click();
	await expect(page.locator("#tabs [role='tab']")).toHaveCount(1);
	const idA = (await view()).session.meter.sessionId;
	await page.locator("#new-session").click();
	await expect(page.locator("#tabs [role='tab']")).toHaveCount(2);
	const idA2 = (await view()).session.meter.sessionId;
	await page.locator(`#tabs .tab-unit[data-tab-session-id="${idA}"] [role="tab"]`).click();
	await assertFolder(projectA, [idA, idA2], idA);
	await page.keyboard.press("Alt+Shift+ArrowRight");
	await assertFolder(projectA, [idA2, idA], idA);

	await pick(projectB);
	await assertFolder(projectB, [], null);
	await page.locator("#new-session").click();
	await expect(page.locator("#tabs [role='tab']")).toHaveCount(1);
	const idB = (await view()).session.meter.sessionId;

	await expect(page.locator("#sessions")).toContainText("alpha/report");
	await expect(page.locator("#sessions")).toContainText("beta/report");
	await assertFolder(projectB, [idB], idB);

	// 2. Two concurrently running brand-new sessions: verify immediate recognizable titles (not "New session")
	//    AND single-row composer action alignment at 1320px wide!
	await selectFolder(projectA);
	await assertFolder(projectA, [idA2, idA], idA);
	await page.locator("#prompt").fill("检查令牌并发刷新");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("两个请求各自启动了刷新。");
	await expect(page.locator("#conversation-title")).toContainText("检查令牌并发刷新");
	await expect(page.locator(`#tabs .tab-unit[data-tab-session-id="${idA}"]`)).toContainText("检查令牌并发刷新");
	await expect(page.locator(`#sessions button[data-session-id="${idA}"]`)).toContainText("检查令牌并发刷新");
	await assertComposerActionsSameRow(page, "wide-1320-running-A");

	// Switch to B and start B concurrently while A is STILL running -> B also immediately updates title!
	await selectTreeSession(idB);
	await assertFolder(projectB, [idB], idB);
	await page.locator("#prompt").fill("整理最近的发布变更");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("正在逐项核对本次发布的变更。");
	await expect(page.locator("#running-tasks")).toContainText("2 running");
	await expect(page.locator("#conversation-title")).toContainText("整理最近的发布变更");
	await expect(page.locator(`#tabs .tab-unit[data-tab-session-id="${idB}"]`)).toContainText("整理最近的发布变更");
	await expect(page.locator(`#sessions button[data-session-id="${idB}"]`)).toContainText("整理最近的发布变更");
	const rail = page.locator("#sessions");
	const folderA = rail.locator(`[data-project-path="${projectA}"]`);
	const folderB = rail.locator(`[data-project-path="${projectB}"]`);
	const disclosureA = folderA.locator("button[aria-expanded]").first();
	const taskA = rail.locator(`button[data-session-id="${idA}"]`);
	const taskB = rail.locator(`button[data-session-id="${idB}"]`);
	const filter = page.locator("#sidebar-filter");
	const beforeBrowse = requests.length;
	const trustBeforeBrowse = await page.evaluate(async () => (await window.freehand.view()).data.projectTrust);
	await expect(folderA.locator(".project-group-path")).toHaveAttribute("title", projectA);
	await expect(folderB.locator(".project-group-path")).toHaveAttribute("title", projectB);
	await expect(folderA.locator(".project-group-path")).toBeVisible();
	await expect(folderB.locator(".project-group-path")).toBeVisible();
	await expect(folderA.locator(".project-group-path")).toContainText("alpha");
	await expect(folderB.locator(".project-group-path")).toContainText("beta");
	await expect(taskA.locator(".run-dot")).toBeVisible();
	await expect(taskB.locator(".run-dot")).toBeVisible();
	const folderMenu = folderA.getByRole("button", { name: /folder actions/i });
	await folderMenu.click();
	const menu = page.getByRole("menu", { name: /actions for/i });
	await expect(menu.getByRole("menuitem", { name: /project trust/i })).toBeVisible();
	await expect(menu.getByRole("menuitem", { name: /remove from sidebar/i })).toBeVisible();
	await menu.press("Escape");
	await expect(folderMenu).toBeFocused();
	await expect(taskB).toHaveAttribute("aria-current", "true");
	await expect(disclosureA).toHaveAttribute("aria-expanded", "true");
	await disclosureA.focus();
	await disclosureA.press("Enter");
	await expect(taskA).toHaveCount(0);
	await expect(disclosureA).toBeFocused();
	await expect(taskB).toHaveAttribute("aria-current", "true");
	await page.locator("#toggle-sidebar-filter").click();
	await filter.fill("检查令牌并发刷新");
	await expect(taskA).toBeVisible();
	await expect(folderB).toHaveCount(0);
	await filter.fill("beta/report");
	await expect(taskB).toBeVisible();
	await expect(folderA).toHaveCount(0);
	await expect(filter).toBeFocused();
	await filter.clear();
	await expect(taskA).toHaveCount(0);
	await disclosureA.click();
	await expect(taskA).toBeVisible();
	await expect(taskB).toBeVisible();
	await expect(page.locator("#conversation-title")).toContainText("整理最近的发布变更");
	assert.equal(await page.evaluate(async () => (await window.freehand.view()).data.projectTrust), trustBeforeBrowse);
	assert.equal(requests.length, beforeBrowse, "Project tree navigation must not submit a model request");
	await assertComposerActionsSameRow(page, "wide-1320-two-live-light");
	await shot(app, page, "ade-01-wide-two-live-light");

	// Dark theme wide screenshot with two live sessions & aligned composer actions.
	await page.emulateMedia({ colorScheme: null });
	await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "dark"; });
	await expect.poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(true);
	await shot(app, page, "ade-02-wide-two-live-dark");
	await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "light"; });
	await expect.poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: light)").matches)).toBe(true);

	// Finish B, type draft in B, then finish A in background -> verify B draft & focus stay isolated.
	await release("turn-b");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await page.locator("#prompt").focus();
	await page.locator("#prompt").fill("Draft in B must survive A finishing");
	await release("turn-a");
	await expect(page.locator("#running-tasks")).toBeHidden();
	await assertFolder(projectB, [idB], idB);
	assert.equal(requests.length, 2, "the hidden turn must finish exactly once");
	await expect(page.locator("#prompt")).toHaveValue("Draft in B must survive A finishing");
	await expect(page.locator("#prompt")).toBeFocused();
	await expect(page.locator("#timeline")).not.toContainText("两个请求各自启动了刷新。");

	// 3. Selected Quote (Chinese punctuation + multi-paragraph) + second quote order matching outgoing body
	//    + tab switch restore + full Electron restart valid jump + rewind same-index invalidation!
	await selectFolder(projectA);
	await assertFolder(projectA, [idA2, idA], idA);
	await expect(page.locator(".assistant .message-text")).toContainText("避免 401 竞态！");
	await shot(app, page, "folder-alpha-two-tabs");
	await page.locator("#prompt").fill("请补充超时场景。");
	const requestsBeforeQuote = requests.length;

	// Select assistant reply via real DOM Range and click floating Quote button.
	await page.locator(".assistant .message-text").evaluate((node) => {
		const sel = window.getSelection();
		const range = document.createRange();
		range.selectNodeContents(node);
		sel.removeAllRanges();
		sel.addRange(range);
	});
	await expect(page.locator("#selection-quote-bar")).toBeVisible();
	await page.locator("#selection-quote-btn").click();
	const expectedReplyQuote = "> Quoted reply:\n> 两个请求各自启动了刷新。\n>\n> 让后到的调用复用同一个 Promise，避免 401 竞态！";
	await expect(page.locator("#prompt")).toHaveValue("请补充超时场景。");
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(`${expectedReplyQuote}\n\n请补充超时场景。`);
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(1);
	assert.equal(requests.length, requestsBeforeQuote, "quoting must trigger zero model requests");

	// Quote user question second: verify BOTH pill order AND outgoing plain-text order match (Reply first, Question second, User draft last)!
	await page.locator("article.user .message-quote").click();
	const expectedQuestionQuote = "> Quoted question:\n> 检查令牌并发刷新";
	await expect(page.locator("#prompt")).toHaveValue("请补充超时场景。");
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(`${expectedReplyQuote}\n\n${expectedQuestionQuote}\n\n请补充超时场景。`);
	const pillLabels = await page.locator("#composer-quotes .quote-pill-label").allTextContents();
	assert.deepEqual(pillLabels, ["Quoted reply", "Quoted question"], "pill order must match outgoing plain-text order");

	// Switch to B and back to A: verify isolation and restoration.
	await selectFolder(projectB);
	await assertFolder(projectB, [idB], idB);
	await expect(page.locator("#prompt")).toHaveValue("Draft in B must survive A finishing");
	await expect(page.locator("#composer-quotes")).toBeHidden();
	await selectTreeSession(idA);
	await assertFolder(projectA, [idA2, idA], idA);
	await expect(page.locator("#prompt")).toHaveValue("请补充超时场景。");
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(`${expectedReplyQuote}\n\n${expectedQuestionQuote}\n\n请补充超时场景。`);
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(2);
	assert.equal(requests.length, requestsBeforeQuote, "tab switches must trigger zero model requests");
	await folderB.locator("button[aria-expanded]").first().click();
	await expect(taskB).toHaveCount(0);
	await expect(taskA).toHaveAttribute("aria-current", "true");

	// Restart Electron completely and verify persisted valid quote anchor STILL jumps accurately to original assistant reply!
	await app.close();
	app = undefined;
	({ instance: app, page } = await launch());
	await assertFolder(projectA, [idA2, idA], idA);
	const restoredFolderB = page.locator(`#sessions [data-project-path="${projectB}"]`);
	await expect(restoredFolderB.locator("button[aria-expanded]").first()).toHaveAttribute("aria-expanded", "false");
	await expect(page.locator(`#sessions button[data-session-id="${idB}"]`)).toHaveCount(0);
	await restoredFolderB.locator("button[aria-expanded]").first().click();
	await selectFolder(projectB);
	await assertFolder(projectB, [idB], idB);
	await expect(page.locator("#prompt")).toHaveValue("Draft in B must survive A finishing");
	await selectFolder(projectA);
	await assertFolder(projectA, [idA2, idA], idA);
	await app.evaluate(({ BrowserWindow, dialog, nativeTheme }, initialFolder) => {
		nativeTheme.themeSource = "light";
		BrowserWindow.getAllWindows()[0].setContentSize(1320, 820);
		globalThis.adeFolder = initialFolder;
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.adeFolder] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
	}, projectA);
	await expect(page.locator("#prompt")).toHaveValue("请补充超时场景。");
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(`${expectedReplyQuote}\n\n${expectedQuestionQuote}\n\n请补充超时场景。`);
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(2);
	await page.locator("#composer-quotes .quote-pill").first().locator(".quote-pill-jump").click();
	await expect(page.locator("article.assistant")).toBeFocused();
	await expect(page.locator("#notice")).toBeHidden();

	// Rewind / slot reuse counterexample: replace assistant entry at SAME index (1) on disk with different text,
	// refresh session, and click quote jump -> MUST NOT focus the wrong new message and MUST preserve static excerpt!
	const journalPath = join(home, "sessions", idA, "log", "journal.jsonl");
	const originalJournal = await readFile(journalPath, "utf8");
	const transcriptPath = join(home, "sessions", idA, "transcript.json");
	const originalTranscript = await readFile(transcriptPath, "utf8");
	const rewoundJournal = [
		JSON.stringify({ kind: "user", text: "检查令牌并发刷新" }),
		JSON.stringify({ kind: "assistant", text: "Rewound completely different reply at slot 1." }),
		JSON.stringify({ kind: "turn_end", status: "replied" }),
	].join("\n") + "\n";
	await writeFile(journalPath, rewoundJournal);
	await writeFile(transcriptPath, JSON.stringify({
		items: [
			{ role: "user", content: [{ type: "input_text", text: "检查令牌并发刷新" }] },
			{ role: "assistant", content: [{ type: "output_text", text: "Rewound completely different reply at slot 1." }] },
		],
	}));
	await page.locator("#refresh").click();
	await expect(page.locator(".assistant .message-text")).toContainText("Rewound completely different reply at slot 1.");
	await page.locator("#composer-quotes .quote-pill").first().locator(".quote-pill-jump").click();
	await expect(page.locator("#notice-text")).toContainText("Original message is no longer available");
	const focusedWrongEntry = await page.locator("article.assistant").evaluate((el) => document.activeElement === el);
	assert.equal(focusedWrongEntry, false, "rewound slot reuse at same entryIndex must never jump to wrong message");
	await expect(page.locator("#composer-quotes")).toContainText("避免 401 竞态！");

	// Restore original session A history so remaining checks continue cleanly.
	await writeFile(journalPath, originalJournal);
	await writeFile(transcriptPath, originalTranscript);
	await page.locator("#refresh").click();
	await expect(page.locator(".assistant .message-text")).toContainText("避免 401 竞态！");

	// Remove the second (question) quote pill, verify reply quote + user text remain, then send.
	await page.locator("#composer-quotes .quote-pill").nth(1).locator(".quote-pill-remove").click();
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(1);
	await expect(page.locator("#prompt")).toHaveValue("请补充超时场景。");
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(`${expectedReplyQuote}\n\n请补充超时场景。`);

	const quoteIdBeforeSend = await page.locator("#composer-quotes .quote-pill").first().getAttribute("data-quote-id");
	await page.locator("#prompt").focus();
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect(page.locator("#composer-quotes")).toBeHidden();
	const quotedReqText = JSON.stringify(requests.at(-1));
	assert.ok(quotedReqText.includes("> Quoted reply:"), "outbound request includes confirmed quote block");
	assert.ok(quotedReqText.includes("避免 401 竞态！"), "outbound request preserves Chinese punctuation");
	assert.ok(quotedReqText.includes("请补充超时场景。"), "outbound request includes user question");
	assert.equal(quotedReqText.includes(quoteIdBeforeSend), false, "local quote origin ID must never leak to model");

	// 4. Running follow-ups use one send behavior for both keyboard shortcut schemes.
	await page.locator("#prompt").fill("Hold keymap turn");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#phase")).toHaveText("Writing reply");
	await expect(page.locator("#send")).toHaveText("Steer");
	await expect(page.locator("#steer-now")).toBeVisible();
	await expect(page.locator("#steer-now")).toHaveText("Queue next");
	await expect(page.locator("#compose-shortcuts")).toContainText("Enter steer");
	await assertComposerActionsSameRow(page, "wide-running-followups");

	await page.locator("#prompt").fill("Steered via default Enter");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".turn-queue-badge", { hasText: "This turn" })).toBeVisible();
	await expect(page.locator(".turn-queue-header")).toContainText("Enter adds to this turn");
	await page.locator("#prompt").fill("Explicit queue next");
	await page.locator("#steer-now").click();
	await expect(page.locator(".turn-queue-badge", { hasText: "Next turn" })).toBeVisible();

	// Check 135% zoomed narrow layout while running!
	await page.emulateMedia({ colorScheme: null });
	await app.evaluate(({ BrowserWindow, nativeTheme }) => {
		nativeTheme.themeSource = "dark";
		const win = BrowserWindow.getAllWindows()[0];
		win.setContentSize(925, 710);
		win.webContents.setZoomFactor(1.35);
	});
	await expect.poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(true);
	await expect(page.locator("#sidebar")).toBeHidden();
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "135% zoom dark running must not overflow horizontally");
	await assertComposerActionsSameRow(page, "narrow-135-dark-running");
	await shot(app, page, "ade-03-135zoom-dark-running");

	// Also narrow light at 760x650 @ 1.15x while running!
	await app.evaluate(({ BrowserWindow, nativeTheme }) => {
		nativeTheme.themeSource = "light";
		const win = BrowserWindow.getAllWindows()[0];
		win.setContentSize(760, 650);
		win.webContents.setZoomFactor(1.15);
	});
	await expect.poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: light)").matches)).toBe(true);
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "narrow light running must not overflow horizontally");
	await assertComposerActionsSameRow(page, "narrow-light-running");
	await shot(app, page, "ade-04-narrow-light-running");

	// Restore wide light & stop keymap turn via Escape.
	await app.evaluate(({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows()[0];
		win.webContents.setZoomFactor(1);
		win.setContentSize(1320, 820);
	});
	await page.keyboard.press("Escape");
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Switch keyboard shortcut scheme and verify the send behavior remains unchanged.
	await page.locator("#open-settings").click();
	await page.locator("#keymap-scheme").selectOption("orca");
	await page.locator("#settings-close").click();
	await expect(page.locator("#settings-dialog")).toBeHidden();

	await page.locator("#prompt").fill("Hold alternate turn");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#phase")).toHaveText("Writing reply");
	await expect(page.locator("#compose-shortcuts")).toContainText("Enter steer");
	await page.locator("#prompt").fill("Alternate steered via Enter");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".turn-queue-badge", { hasText: "This turn" })).toBeVisible();
	await expect(page.locator(".turn-queue-header")).toContainText("Enter adds to this turn");
	await page.locator("#prompt").fill("Alternate queued via Ctrl+Enter");
	await page.locator("#prompt").press("Control+Enter");
	await expect(page.locator(".turn-queue-badge", { hasText: "Next turn" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.locator("#phase")).toHaveText("Ready");

	await page.locator("#open-settings").click();
	await page.locator("#keymap-scheme").selectOption("freehand");
	await page.locator("#settings-close").click();

	// 5. Keyboard tab navigation + reorder + Quick Jump (Cmd/Ctrl+K) + closing running tab -> keep running -> reopen.
	const firstTab = page.locator("#tabs [role='tab']").first();
	await firstTab.click();
	await expect(firstTab).toBeFocused();
	const orderBefore = await page.locator("#tabs .tab-unit").evaluateAll((els) => els.map((e) => e.dataset.tabSessionId));
	await page.keyboard.press("Alt+Shift+ArrowRight");
	await expect.poll(() =>
		page.locator("#tabs .tab-unit").evaluateAll((els) => els.map((e) => e.dataset.tabSessionId)),
	).toEqual([orderBefore[1], orderBefore[0]]);

	await page.keyboard.press("ControlOrMeta+k");
	await expect(page.locator("#jump-dialog")).toBeVisible();
	await expect(page.locator("#jump-input")).toBeFocused();
	await page.locator("#jump-input").fill("removed-empty-folder");
	await expect(page.locator("#jump-list")).toContainText("No matching");
	await page.locator("#jump-input").fill("beta/report");
	await page.locator("#jump-list [role=option]").first().waitFor();
	await page.locator("#jump-input").press("Enter");
	await expect(page.locator("#jump-dialog")).toBeHidden();

	await page.locator(`#tabs .tab-unit[data-tab-session-id="${idB}"] [role="tab"]`).click();
	await page.locator("#prompt").fill("Hold close-tab turn");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#phase")).toHaveText("Writing reply");
	await page.locator(`#tabs .tab-unit[data-tab-session-id="${idB}"] .tab-close`).click();
	await expect(page.locator("#close-tab-dialog")).toBeVisible();
	await page.locator("#close-tab-keep").click();
	await assertFolder(projectB, [], null);
	await selectFolder(projectA);
	await assertFolder(projectA, [orderBefore[1], orderBefore[0]], orderBefore[0]);
	await expect(page.locator("#running-tasks")).toContainText("1 running");
	await page.locator("#running-tasks").click();
	await expect(page.locator("#runs-dialog")).toBeVisible();
	await page.locator("#runs-dialog").getByRole("button", { name: "Open" }).click();
	await assertFolder(projectB, [idB], idB);
	await release("turn-close");
	await expect(page.locator("#phase")).toHaveText("Ready");

	// 6. Scoped '+ New task tab' A/B regression, unified Session menu, clarified sidebar vs tab targets,
	//    sidebar '+' explicit project, no-project scratch isolation, and stale-selection / arbitrary-path IPC rejection!
	await selectTreeSession(idA);
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).toBe(idA);
	const beforeNewTab = await page.evaluate(async () => (await window.freehand.view()).data);
	assert.equal(beforeNewTab.project, projectA, "opening A from B must also select folder A");
	assert.equal(beforeNewTab.session.meter.workdir, projectA, "active tab A must be in project A");
	const staleTargetA = beforeNewTab.projectWorkbench.target;

	// Verify ONE unified Session menu (no duplicate trigger) and clarified sidebar vs tab targets!
	await expect(page.locator(".workbench-views-actions [aria-haspopup='menu']")).toHaveCount(1);
	await expect(page.locator("#session-actions-trigger")).toHaveCount(0);
	await expect(page.locator("#new-session-target")).toContainText("alpha/report");
	await expect(page.locator("#new-tab")).toHaveCount(0);
	await page.locator("#session-menu-button").focus();
	await page.keyboard.press("Enter");
	await expect(page.locator("#session-menu")).toBeVisible();
	await expect(page.locator("#menu-open-context")).toBeFocused();
	await expect(page.locator("#menu-find-conversation")).toBeVisible();
	await expect(page.locator("#menu-copy-resume")).toBeVisible();
	await expect(page.locator('#session-menu [data-session-action="rename"]')).toBeVisible();
	await expect(page.locator('#session-menu [data-session-action="library"]')).toBeVisible();
	await shot(app, page, "ade-05-wide-unified-session-menu-light");
	await page.keyboard.press("ArrowDown");
	await expect(page.locator("#menu-find-conversation")).toBeFocused();
	await page.keyboard.press("End");
	await expect(page.locator('#session-menu [data-session-action="library"]')).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.locator("#session-menu")).toBeHidden();
	await expect(page.locator("#session-menu-button")).toBeFocused();

	await page.locator("#new-session").click();
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).not.toBe(idA);
	const afterNewTabC = await page.evaluate(async () => (await window.freehand.view()).data);
	const idC = afterNewTabC.session.meter.sessionId;
	assert.equal(afterNewTabC.session.meter.workdir, projectA, "+ New task tab from active tab A must create session C in project A, not B");
	assert.ok(
		afterNewTabC.projectGroups.find((group) => group.path === projectA)?.sessions.some((item) => item.id === idC),
		"session C must group under project A",
	);

	// Sidebar project '+' must still explicitly create in the clicked project (project B).
	const sidebarAddB = page.locator(`.project-group[data-project-path="${projectB}"] button[aria-label^="New session in"]`);
	await sidebarAddB.click();
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).not.toBe(idC);
	const afterSidebarB = await page.evaluate(async () => (await window.freehand.view()).data);
	const idD = afterSidebarB.session.meter.sessionId;
	assert.equal(afterSidebarB.session.meter.workdir, projectB, "sidebar '+' on project B must create session D in project B");

	// Stale selection, wrong sessionId, and arbitrary path payloads must all be rejected with zero new tabs.
	const tabsBeforeReject = afterSidebarB.tabs.length;
	const currentSelection = afterSidebarB.projectWorkbench.target.selection;
	const rejections = await page.evaluate(
		async ({ staleTargetA, idA, idD, currentSelection, projectA }) => ({
			stale: await window.freehand.newSessionForTarget(staleTargetA),
			wrongSession: await window.freehand.newSessionForTarget({ kind: "session", sessionId: idA, selection: currentSelection }),
			extraPath: await window.freehand.newSessionForTarget({ kind: "session", sessionId: idD, selection: currentSelection, path: projectA }),
			rawPath: await window.freehand.newSessionForTarget({ path: projectA }),
		}),
		{ staleTargetA, idA, idD, currentSelection, projectA },
	);
	assert.equal(rejections.stale.ok, false, "stale selection target must be rejected");
	assert.equal(rejections.wrongSession.ok, false, "non-selected sessionId must be rejected");
	assert.equal(rejections.extraPath.ok, false, "extra path field must be rejected");
	assert.equal(rejections.rawPath.ok, false, "arbitrary path payload must be rejected");
	const afterReject = await page.evaluate(async () => (await window.freehand.view()).data);
	assert.equal(afterReject.tabs.length, tabsBeforeReject, "rejected calls must not open new tabs");

	// No-project scratch session + returning after selecting B -> '+ New task tab' creates a brand-new private scratch dir.
	await page.locator("#clear-project").click();
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.project)).toBe(null);
	await page.locator("#new-session").click();
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).not.toBe(idD);
	const scratch1 = await page.evaluate(async () => (await window.freehand.view()).data);
	const scratchId1 = scratch1.session.meter.sessionId;
	const scratchDir1 = scratch1.session.meter.workdir;
	assert.equal(scratch1.projectWorkbench.project, null);

	await selectFolder(projectB);
	await assertFolder(projectB, [idB, idD], idD);
	await page.locator("#clear-project").click();
	await assertFolder(null, [scratchId1], scratchId1);
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).toBe(scratchId1);
	await page.locator("#new-session").click();
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).not.toBe(scratchId1);
	const scratch2 = await page.evaluate(async () => (await window.freehand.view()).data);
	const scratchDir2 = scratch2.session.meter.workdir;
	assert.notEqual(scratchDir2, scratchDir1, "new tab from no-project session must get a new private scratch directory");
	assert.notEqual(scratchDir2, projectB, "new tab from no-project session must not inherit sidebar project B");
	assert.ok(scratchDir2.startsWith(join(home, "workspaces")), `expected private scratch dir under workspaces/: ${scratchDir2}`);
	assert.equal(scratch2.projectWorkbench.project, null);

	assert.deepEqual(problems, []);
	process.stdout.write(`ADE Electron interaction smoke passed. Screenshots: ${output}\n`);
} finally {
	for (const fn of held.values()) fn();
	await app?.close().catch(() => {});
	server.closeAllConnections();
	if (server.listening) await new Promise((done) => server.close(done));
	await rm(root, { recursive: true, force: true });
}
