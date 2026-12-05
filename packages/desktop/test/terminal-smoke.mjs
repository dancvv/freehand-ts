import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-terminal-smoke-")));
const projectDir = join(root, "terminal project");
const home = join(root, "home");
const windows = process.platform === "win32";
const requests = [];
const problems = [];

const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	requests.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8") });
	res.writeHead(500).end("Unexpected model call during human terminal test.");
});

let app;
try {
	await Promise.all([mkdir(projectDir), mkdir(home)]);
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	await writeFile(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol",
		api_base: `http://127.0.0.1:${server.address().port}`,
		auth: "none",
		sandbox: "host",
	}));

	const appDir = fileURLToPath(new URL("..", import.meta.url));
	app = await electron.launch({
		executablePath: electronPath,
		cwd: root,
		args: [appDir, `--user-data-dir=${join(root, "profile")}`],
		chromiumSandbox: true,
		env: {
			...process.env,
			FREEHANDTS_HOME: home,
			...(windows ? {} : { SHELL: "/bin/sh", ENV: "" }),
		},
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	page.on("console", (message) => {
		if (message.type() === "error" && /content security policy|inline style/i.test(message.text())) {
			problems.push(message.text());
		}
	});

	const getView = () => page.evaluate(async () => (await window.freehand.view()).data);
	const panel = page.locator("#human-terminal-panel");
	const screen = panel.locator(".xterm-rows");
	const shell = panel.locator(".xterm-helper-textarea");
	const tabs = panel.locator(".terminal-tab");
	const typeCmd = async (cmd) => {
		await shell.focus();
		await page.keyboard.type(cmd);
		await page.keyboard.press("Enter");
	};

	// 1. No session open: Cmd/Ctrl+J creates an empty session and starts Terminal 1 with ZERO model requests.
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal((await getView()).session, null);
	await page.keyboard.press("ControlOrMeta+j");
	await expect(panel).toBeVisible();
	await expect(tabs).toHaveCount(1);
	await expect(tabs.first()).toContainText("Terminal 1");
	const noProjectView = await getView();
	assert.ok(noProjectView.session, "Expected an empty session to be created.");
	const noProjectSessionId = noProjectView.session.meter.sessionId;
	assert.equal(noProjectView.session.entries.length, 0);
	await expect(panel.locator(".workbench-status")).toHaveText(noProjectView.session.meter.workdir);
	await typeCmd(windows ? "echo EMPTY_SESSION_OK" : "printf 'EMPTY_%s_OK\\n' SESSION");
	await expect(screen).toContainText("EMPTY_SESSION_OK");
	assert.equal(requests.length, 0);

	// 2. Toggle terminal panel hidden & shown via Cmd/Ctrl+J while focused in xterm preserves PTY.
	await shell.focus();
	await page.keyboard.press("ControlOrMeta+j");
	await expect(panel).toBeHidden();
	await expect(page.locator("#scroll")).toBeVisible();
	await page.keyboard.press("ControlOrMeta+j");
	await expect(panel).toBeVisible();
	await expect(screen).toContainText("EMPTY_SESSION_OK");
	assert.equal(requests.length, 0);

	// 3. Pick a project via unified Add Project -> Browse (no session selected after pick), then open terminal from Quick Jump menu -> creates empty session in project cwd.
	await app.evaluate(({ dialog }, folder) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, projectDir);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("terminal project");
	assert.equal((await getView()).session, null);

	await page.locator("#jump-palette").click();
	await expect(page.locator("#jump-dialog")).toBeVisible();
	await page.locator("#jump-input").fill("Open terminal");
	await page.locator("#jump-input").press("Enter");
	await expect(page.locator("#jump-dialog")).toBeHidden();
	await expect(panel).toBeVisible();
	await expect(tabs).toHaveCount(1);
	const projectView = await getView();
	assert.ok(projectView.session);
	const sessionA = projectView.session.meter.sessionId;
	assert.notEqual(sessionA, noProjectSessionId);
	assert.equal(projectView.session.meter.workdir, projectDir);
	assert.equal(projectView.session.entries.length, 0);
	await expect(panel.locator(".workbench-status")).toHaveText(projectDir);
	assert.equal(requests.length, 0);

	// 4. Multi-PTY tabs in Session A: open Terminal 2, verify independent shells, switch back/forth, resize, explicit exit code, restart, close, reopen.
	await typeCmd(windows ? "set TAB_ID=alpha-one&& echo TAB_ONE_READY" : "TAB_ID=alpha-one; printf 'TAB_%s_READY\\n' ONE");
	await expect(screen).toContainText("TAB_ONE_READY");

	await panel.getByRole("button", { name: "New terminal", exact: true }).click();
	await expect(tabs).toHaveCount(2);
	await expect(tabs.nth(0)).toContainText("Terminal 1");
	await expect(tabs.nth(1)).toContainText("Terminal 2");
	await expect(tabs.nth(1).getByRole("tab")).toHaveAttribute("aria-selected", "true");
	await typeCmd(windows ? "set TAB_ID=beta-two&& echo TAB_TWO_READY" : "TAB_ID=beta-two; printf 'TAB_%s_READY\\n' TWO");
	await expect(screen).toContainText("TAB_TWO_READY");

	// Switch to Terminal 1 -> retained output & shell variable intact.
	await tabs.nth(0).getByRole("tab").click();
	await expect(screen).toContainText("TAB_ONE_READY");
	await typeCmd(windows ? "echo VAL=%TAB_ID%" : "printf 'VAL=%s\\n' \"$TAB_ID\"");
	await expect(screen).toContainText("VAL=alpha-one");

	// Switch back to Terminal 2 -> retained output & shell variable intact, then exit with code 7.
	await tabs.nth(1).getByRole("tab").click();
	await expect(screen).toContainText("TAB_TWO_READY");
	await typeCmd(windows ? "echo VAL=%TAB_ID%" : "printf 'VAL=%s\\n' \"$TAB_ID\"");
	await expect(screen).toContainText("VAL=beta-two");

	await typeCmd("exit 7");
	await expect(tabs.nth(1).locator(".terminal-tab-exit")).toHaveText("Exit 7");
	await expect(panel.locator(".workbench-status")).toHaveText("Terminal exited with code 7.");
	const restartBtn = panel.getByRole("button", { name: "Restart terminal", exact: true });
	await expect(restartBtn).toBeVisible();

	// Restart Terminal 2 in place -> Terminal 1 remains untouched & running.
	await restartBtn.click();
	await expect(tabs).toHaveCount(2);
	await expect(tabs.nth(1).locator(".terminal-tab-exit")).toHaveCount(0);
	await expect(panel.locator(".workbench-status")).toHaveText(projectDir);
	await typeCmd(windows ? "echo RESTARTED_TWO" : "printf 'RESTARTED_%s\\n' TWO");
	await expect(screen).toContainText("RESTARTED_TWO");

	// Verify Terminal 1 was never stopped by Terminal 2 exit or restart.
	await tabs.nth(0).getByRole("tab").click();
	await expect(screen).toContainText("VAL=alpha-one");
	if (!windows) {
		await typeCmd("printf 'SZ1:'; stty size");
		await expect(screen).toContainText(/SZ1:\d+ \d+/);
		const before = (await screen.textContent()).match(/SZ1:(\d+ \d+)/)[1];
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1080, 680));
		await expect.poll(async () => {
			await typeCmd("printf 'SZ2:'; stty size");
			return (await screen.textContent()).match(/SZ2:(\d+ \d+)/g)?.at(-1);
		}).toMatch(new RegExp(`^SZ2:(?!${before}$)\\d+ \\d+$`));
	}

	// Select output in Session A's Terminal 1 and add to Session A's draft.
	await typeCmd(windows ? "echo DRAFT_FROM_SESSION_A" : "printf '%s\\n' 'DRAFT_FROM_SESSION_A'");
	const draftLine = screen.locator(":scope > div").filter({ hasText: /^DRAFT_FROM_SESSION_A$/ });
	await expect(draftLine).toBeVisible();
	await draftLine.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const box = await draftLine.evaluate((node) => {
		const range = document.createRange();
		range.selectNodeContents(node);
		const bounds = range.getBoundingClientRect();
		return { x: bounds.x, y: bounds.y + bounds.height / 2, w: bounds.width };
	});
	await page.mouse.move(box.x + 1, box.y);
	await page.mouse.down();
	await page.mouse.move(box.x + box.w + 4, box.y, { steps: 10 });
	await page.mouse.up();
	const addBtn = panel.getByRole("button", { name: "Add selection to draft", exact: true });
	await expect(addBtn).toBeEnabled();
	await addBtn.click();
	await expect(page.locator("#prompt")).toHaveValue("DRAFT_FROM_SESSION_A");

	// Close Terminal 1 only -> Terminal 2 stays alive and becomes active.
	await tabs.nth(0).getByRole("button", { name: "Close Terminal 1", exact: true }).click();
	await expect(tabs).toHaveCount(1);
	await expect(tabs.first()).toContainText("Terminal 2");
	await expect(screen).toContainText("RESTARTED_TWO");

	// 5. Session isolation & unified auto-start: open Session B (drawer starts closed), explicitly open via More -> Terminal -> auto-starts 1 isolated PTY in Session B (zero Session A leakage), closing last tab leaves 0 PTYs and shows explicit Start terminal without auto-respawning!
	await page.locator("#new-session").click();
	await expect.poll(async () => (await getView()).session?.meter.sessionId).not.toBe(sessionA);
	const sessionB = (await getView()).session.meter.sessionId;
	await expect(panel).toBeHidden();
	await expect(page.locator("#prompt")).toHaveValue("");
	await page.locator("#view-more-button").click();
	await page.locator("#view-terminal").click();
	await expect(panel).toBeVisible();
	await expect(page.locator("#scroll")).toBeVisible();
	await expect(tabs).toHaveCount(1);
	await typeCmd(windows ? "echo SESSION_B_PTY" : "printf 'SESSION_%s_PTY\\n' B");
	await expect(screen).toContainText("SESSION_B_PTY");
	await expect(screen).not.toContainText("RESTARTED_TWO");
	await tabs.first().getByRole("button", { name: "Close Terminal 1", exact: true }).click();
	await expect(tabs).toHaveCount(0);
	await expect(screen).toHaveCount(0);
	await expect(panel.getByRole("button", { name: "Start terminal", exact: true })).toBeEnabled();

	// Explicit Start terminal works after intentional close, and Hide terminal preserves PTY while restoring view/focus.
	await panel.getByRole("button", { name: "Start terminal", exact: true }).click();
	await expect(tabs).toHaveCount(1);
	await panel.getByRole("button", { name: "Hide terminal", exact: true }).click();
	await expect(panel).toBeHidden();
	await expect(page.locator("#scroll")).toBeVisible();

	// 6. Switch back to Session A -> Session A's bottom terminal drawer & Terminal 2 and Session A's draft are all intact!
	await page.locator(`#tabs .tab-unit[data-tab-session-id="${sessionA}"] [role="tab"]`).click();
	await expect.poll(async () => (await getView()).session?.meter.sessionId).toBe(sessionA);
	await expect(panel).toBeVisible();
	await expect(tabs).toHaveCount(1);
	await expect(tabs.first()).toContainText("Terminal 2");
	await expect(screen).toContainText("RESTARTED_TWO");
	await expect(page.locator("#prompt")).toHaveValue("DRAFT_FROM_SESSION_A");

	// 7. Renderer reload (window unload/reopen while main service stays alive) preserves Session A's PTY.
	await page.reload();
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect.poll(async () => (await getView()).session?.meter.sessionId).toBe(sessionA);
	await expect(panel).toBeVisible();
	await expect(tabs).toHaveCount(1);
	await expect(tabs.first()).toContainText("Terminal 2");
	await expect(screen).toContainText("RESTARTED_TWO");
	await typeCmd(windows ? "echo AFTER_RELOAD_OK" : "printf 'AFTER_%s_OK\\n' RELOAD");
	await expect(screen).toContainText("AFTER_RELOAD_OK");

	// 8. Real two-window Electron test: open Window 2, attach to Session A, sync tabs via broadcast, close Window 1 while PTYs survive in service.
	const secondWindowPromise = app.waitForEvent("window");
	await page.getByRole("button", { name: "New window", exact: true }).click();
	const page2 = await secondWindowPromise;
	page2.on("pageerror", (error) => problems.push(error));
	await expect(page2.locator("#phase")).toHaveText("Ready");
	// Open Session A in Window 2 so both windows observe the same session's PTYs.
	await page2.locator(`#sessions button[data-session-id="${sessionA}"]`).click();
	await expect.poll(() => page2.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId)).toBe(sessionA);
	await page2.locator("#view-more-button").click();
	await page2.locator("#view-terminal").click();
	const panel2 = page2.locator("#human-terminal-panel");
	const tabs2 = panel2.locator(".terminal-tab");
	const screen2 = panel2.locator(".xterm-rows");
	await expect(tabs2).toHaveCount(1);
	await expect(screen2).toContainText("AFTER_RELOAD_OK");

	// Start another PTY in Window 1 -> Window 2 receives broadcast and shows 2 tabs without dropping its view.
	await panel.getByRole("button", { name: "New terminal", exact: true }).click();
	await expect(tabs).toHaveCount(2);
	await expect(tabs2).toHaveCount(2);

	// Close Window 1 completely -> both PTYs survive in the main service and remain usable in Window 2.
	const win1Closed = page.waitForEvent("close");
	await page.close();
	await win1Closed;
	await expect(tabs2).toHaveCount(2);
	const shell2 = panel2.locator(".xterm-helper-textarea");
	await shell2.focus();
	await page2.keyboard.type(windows ? "echo MULTIWIN_SURVIVED" : "printf 'MULTIWIN_%s\\n' SURVIVED");
	await page2.keyboard.press("Enter");
	await expect(screen2).toContainText("MULTIWIN_SURVIVED");

	// Close one PTY tab in Window 2 -> the other PTY tab remains open & running.
	await tabs2.nth(1).locator(".terminal-tab-close").click();
	await expect(tabs2).toHaveCount(1);
	await expect(screen2).toContainText("MULTIWIN_SURVIVED");

	assert.equal(requests.length, 0, `Expected zero model requests, got ${requests.length}`);
	assert.deepEqual(problems, []);
	process.stdout.write(`Electron multi-PTY + multi-window terminal smoke passed (${process.platform}-${process.arch}, 0 model requests).\n`);
} finally {
	try {
		if (app) await app.close();
	} finally {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		await rm(root, { recursive: true, force: true });
	}
}
