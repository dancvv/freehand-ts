import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-multiwin-smoke-"));
const home = join(temp, "home");
const profile = join(temp, "profile");
const project = join(temp, "project");
const model = "gpt-6.1-sol";
const env = { ...process.env, FREEHANDTS_HOME: home, FREEHANDTS_DESKTOP_NO_FOCUS: "1" };
const args = [appDir, `--user-data-dir=${profile}`];

const requests = [];
const held = new Map();
const errors = [];

const emit = (res, event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
const complete = (res, text) => {
	emit(res, {
		type: "response.completed",
		response: {
			model,
			status: "completed",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			usage: { input_tokens: 24, output_tokens: 9 },
		},
	});
	res.end();
};

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.deepEqual(body.tools.map(({ name }) => name), ["bash"]);
		requests.push(body);
		const lastUser = body.input.findLast((item) => item.role === "user");
		const text = JSON.stringify(lastUser ?? {});
		res.writeHead(200, { "content-type": "text/event-stream" });

		if (text.includes("CLI_OWNER_TURN")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "CLI progress part 1." });
			held.set("cli-part2", () => {
				emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: " CLI progress part 2." });
			});
			held.set("cli-finish", () => complete(res, "CLI progress part 1. CLI progress part 2. Done."));
		} else if (text.includes("MARK_LIVERUN")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Live run streaming." });
			held.set("live-run", () => {
				emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: " Completed MARK_LIVERUN." });
				complete(res, "Live run streaming. Completed MARK_LIVERUN.");
			});
		} else if (text.includes("MARK_CHAIN")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Chain first delta." });
			held.set("chain-turn", () => complete(res, "Completed MARK_CHAIN."));
		} else if (text.includes("QUIT_TURN")) {
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Quit turn running." });
			held.set("quit-turn", () => {
				if (!res.writableEnded) complete(res, "Quit turn completed.");
			});
		} else {
			complete(res, "Acknowledged.");
		}
	} catch (error) {
		errors.push(error);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

async function launch(expectedPhase = "Ready") {
	const app = await electron.launch({ executablePath: electronPath, args, env });
	const page = await app.firstWindow();
	page.on("pageerror", (err) => errors.push(err));
	await expect(page.locator("#phase")).toHaveText(expectedPhase);
	return { app, page };
}

async function waitHeld(key) {
	await expect.poll(() => held.has(key), { timeout: 15_000 }).toBe(true);
	const fn = held.get(key);
	held.delete(key);
	return fn;
}

const activeSessionId = (page) => page.evaluate(async () => (await window.freehand.view()).data.session?.meter.sessionId ?? null);

let app;
let cliChild;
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
		session_titles: "off",
	}));

	let pageA;
	({ app, page: pageA } = await launch());

	// No app command creates another window. Activation focuses the existing workbench.
	assert.equal(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.some((item) => item.submenu?.items.some((action) => action.label === "New Window"))), false);
	await expect(pageA.locator("#new-window")).toHaveCount(0);
	await expect(pageA.locator("#new-tab")).toHaveCount(0);
	await expect(pageA.locator("#new-session")).toBeVisible();
	assert.equal(await pageA.evaluate(() => typeof window.freehand.newWindow), "undefined");
	await pageA.keyboard.press(process.platform === "darwin" ? "Meta+Shift+N" : "Control+Shift+N");
	await app.evaluate(({ app: electronApp }) => {
		electronApp.emit("activate");
		electronApp.emit("second-instance");
	});
	assert.equal(app.windows().length, 1);

	// Pick project and create two sessions: sessionS (shared CLI-locked session) and sessionOther.
	await app.evaluate(({ dialog }, dir) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await pageA.locator("#pick-project").click();
	await pageA.locator("#add-project-browse").click();
	await expect(pageA.locator("#project-name")).toHaveText("project");
	await pageA.locator("#new-session").click();
	await expect(pageA.locator("#prompt")).toBeVisible();
	const sessionS = await activeSessionId(pageA);
	assert.ok(sessionS);

	await pageA.locator("#new-session").click();
	const sessionOther = await activeSessionId(pageA);
	assert.ok(sessionOther && sessionOther !== sessionS);
	await pageA.locator(`[data-session-id="${sessionS}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(sessionS);


	// 3. Start real external CLI/SDK owner process holding session.lock on sessionS with live observation stream.
	cliChild = spawn(process.execPath, ["--input-type=module", "-e", `
		import { FreehandSession } from "@freehandts/sdk";
		const session = FreehandSession.open({ sessionDir: process.argv[1], homeDir: process.argv[2], hooks: false });
		for await (const _ of session.submitStream("CLI_OWNER_TURN")) {}
	`, join(home, "sessions", sessionS), home], {
		cwd: appDir,
		env,
		stdio: "ignore",
	});
	const cliExited = once(cliChild, "exit");
	const emitPart2 = await waitHeld("cli-part2");
	const finishCli = await waitHeld("cli-finish");

	// Observe the external owner, then preserve a private unsent draft across conversation switching.
	await expect(pageA.locator("#follow-external")).toBeVisible({ timeout: 10_000 });
	await pageA.locator("#follow-external").click();
	await expect(pageA.locator("#external-log")).toContainText("CLI progress part 1.");
	emitPart2();
	await expect(pageA.locator("#external-log")).toContainText("CLI progress part 2.");
	await pageA.getByRole("button", { name: "Close observer" }).click();
	await pageA.locator("#prompt").fill("Isolated unsent draft");
	await pageA.locator(`[data-session-id="${sessionOther}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(sessionOther);
	await expect(pageA.locator("#prompt")).toHaveValue("");

	const misroutedDraft = await pageA.evaluate(
		(sid) => window.freehand.saveDraft({ sessionId: sid, version: 0, content: { text: "Wrong session", images: [], comments: [] } }),
		sessionS,
	);
	assert.equal(misroutedDraft.ok, false);
	const misroutedSubmit = await pageA.evaluate(
		(sid) => window.freehand.submit({ sessionId: sid, content: { text: "Misrouted send", images: [], comments: [] } }),
		sessionS,
	);
	assert.equal(misroutedSubmit.ok, false);
	assert.equal(requests.length, 1);
	await pageA.locator(`[data-session-id="${sessionS}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(sessionS);
	await expect(pageA.locator("#prompt")).toHaveValue("Isolated unsent draft");
	finishCli();
	assert.equal((await cliExited)[0], 0);
	const journalS = await readFile(join(home, "sessions", sessionS, "log", "journal.jsonl"), "utf8");
	assert.equal(journalS.includes("Isolated unsent draft"), false);

	// 6. Reproduce exact lifecycle QA scenario: MARK_LIVERUN runs with MARK_CHAIN + MARK_TAIL queued for next turn.
	//    MARK_LIVERUN completes -> MARK_CHAIN reaches provider & returns first delta -> queue one steering item -> SIGKILL!
	await pageA.locator(`[data-session-id="${sessionOther}"]`).click();
	await expect.poll(() => activeSessionId(pageA)).toBe(sessionOther);
	await pageA.locator("#prompt").fill("MARK_LIVERUN");
	await pageA.locator("#prompt").press("Enter");
	const finishLiveRun = await waitHeld("live-run");
	await expect(pageA.locator("#timeline")).toContainText("Live run streaming.");

	await pageA.locator("#prompt").fill("MARK_CHAIN");
	await pageA.locator("#steer-now").click();
	await expect(pageA.locator(".turn-queue")).toContainText("MARK_CHAIN");

	await pageA.locator("#prompt").fill("MARK_TAIL");
	await pageA.locator("#steer-now").click();
	await expect(pageA.locator(".turn-queue")).toContainText("MARK_TAIL");

	// Complete MARK_LIVERUN so MARK_CHAIN starts and streams its first delta while MARK_TAIL remains queued.
	finishLiveRun();
	await waitHeld("chain-turn");
	await expect(pageA.locator("#timeline")).toContainText("Completed MARK_LIVERUN.");
	await expect(pageA.locator("#timeline")).toContainText("Chain first delta.");

	// Also queue one in-turn steering message that has NOT been journaled yet.
	await pageA.locator("#prompt").fill("In-flight steering before crash");
	await pageA.locator("#send").click();
	await expect(pageA.locator(".turn-queue-badge", { hasText: "This turn" })).toBeVisible();

	// Trigger explicit app.quit() while running and choose Cancel (index 2): verify buttons and app stays alive!
	const quitButtons = await app.evaluate(async ({ app: electronApp, dialog }) => {
		let captured = null;
		dialog.showMessageBox = async (_parent, options) => {
			captured = (options ?? _parent).buttons;
			return { response: 2 };
		};
		electronApp.quit();
		await new Promise((resolve) => setTimeout(resolve, 150));
		return captured;
	});
	assert.deepEqual(quitButtons, ["Keep running in background", "Stop all and quit", "Cancel"]);
	assert.equal(app.process().exitCode, null);

	// Hard PID crash (SIGKILL) while MARK_CHAIN is started-unsettled, steering is unconfirmed, and MARK_TAIL is still queued.
	const requestsBeforeCrash = requests.length;
	const crashedProc = app.process();
	const crashedExit = once(crashedProc, "exit");
	crashedProc.kill("SIGKILL");
	await crashedExit;
	app = undefined;

	// Relaunch: phase MUST be "Turn interrupted" (NOT "Ready"), ZERO auto-resend, and all 3 states + origins distinct!
	({ app, page: pageA } = await launch("Turn interrupted"));
	assert.equal(requests.length, requestsBeforeCrash, "Relaunch after crash must never auto-resend");
	await expect.poll(() => activeSessionId(pageA)).toBe(sessionOther);
	await expect(pageA.locator("#timeline")).toContainText("Interrupted turn before reply completed");
	const startedRow = pageA.locator('.turn-queue-item[data-follow-up-state="started"][data-follow-up-origin="next-turn"]');
	const unconfirmedRow = pageA.locator('.turn-queue-item[data-follow-up-state="unconfirmed"][data-follow-up-origin="steering"]');
	const pausedRow = pageA.locator('.turn-queue-item[data-follow-up-state="draft"][data-follow-up-origin="next-turn"]');
	await expect(startedRow).toContainText("MARK_CHAIN");
	await expect(startedRow.locator(".turn-queue-badge")).toHaveText("Needs check");
	await expect(startedRow).toContainText("Started before exit; completion unknown");
	await expect(startedRow.getByRole("button", { name: "Edit" })).toHaveCount(0);
	await expect(startedRow.getByRole("button", { name: "Check history" })).toBeVisible();
	await expect(unconfirmedRow).toContainText("In-flight steering before crash");
	await expect(unconfirmedRow.locator(".turn-queue-badge")).toHaveText("Needs check");
	await expect(unconfirmedRow).toContainText("Steering delivery unknown");
	await expect(unconfirmedRow.getByRole("button", { name: "Edit" })).toHaveCount(0);
	await expect(pausedRow).toContainText("MARK_TAIL");
	await expect(pausedRow.locator(".turn-queue-badge")).toHaveText("Paused");
	await expect(pausedRow).toContainText("Not sent · queued for next turn before stop");
	// Check history focuses timeline without sending any model request.
	await startedRow.getByRole("button", { name: "Check history" }).click();
	assert.equal(requests.length, requestsBeforeCrash);

	// Dismiss the started and unconfirmed records explicitly.
	await pageA.locator('.turn-queue-item[data-follow-up-state="started"]').getByRole("button", { name: "Dismiss" }).click();
	await expect(pageA.locator('.turn-queue-item[data-follow-up-state="started"]')).toHaveCount(0);
	await pageA.locator('.turn-queue-item[data-follow-up-state="unconfirmed"]').getByRole("button", { name: "Dismiss" }).click();
	await expect(pageA.locator('.turn-queue-item[data-follow-up-state="unconfirmed"]')).toHaveCount(0);

	// 7. Start a held turn + unsent draft, verify explicit Quit -> "Keep running in background" (response: 0):
	//    (a) Burst activate/second-instance firing across win "close" AND webContents "destroyed" BEFORE BrowserWindow "closed"
	//        MUST coalesce into ONE reopened "main" window showing the active session, live turn, and unsent draft (no empty window-2, no extra model requests).
	//    (b) Clean backgrounding with no reopen leaves 0 windows while keeping the app + live turn alive, then activate reattaches,
	//        and finally "Stop all and quit" (response: 1) exits 0!
	await pageA.locator("#prompt").fill("QUIT_TURN");
	await pageA.locator("#prompt").press("Enter");
	await waitHeld("quit-turn");
	await expect(pageA.locator("#timeline")).toContainText("Quit turn running.");
	await pageA.locator("#prompt").fill("Unsent draft during background race");
	const requestsBeforeBackground = requests.length;

	const burstWinClosed = pageA.waitForEvent("close");
	const burstReattachedPromise = app.waitForEvent("window");
	await app.evaluate(({ app: electronApp, BrowserWindow, dialog }) => {
		const win = BrowserWindow.getAllWindows()[0];
		win.once("close", () => {
			electronApp.emit("activate");
		});
		win.webContents.once("destroyed", () => {
			electronApp.emit("activate");
			electronApp.emit("second-instance");
			electronApp.emit("activate");
		});
		dialog.showMessageBox = async () => ({ response: 0 });
		electronApp.quit();
	});
	await burstWinClosed;
	pageA = await burstReattachedPromise;
	pageA.on("pageerror", (err) => errors.push(err));
	await expect(pageA.locator("#timeline")).toContainText("Quit turn running.");
	const burstView = await pageA.evaluate(async () => (await window.freehand.view()).data);
	const burstWinCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
	assert.equal(burstWinCount, 1, "Reopen burst during backgrounding must coalesce into exactly 1 window");
	assert.equal(burstView.windowId, "main", "Reopened window must reattach main instead of creating secondary window-2");
	assert.equal(burstView.session?.meter.sessionId, sessionOther, "Reopened window must preserve the active running session");
	assert.ok(burstView.tabs.some((tab) => tab.id === sessionOther), "Reopened window must preserve open tabs");
	await expect(pageA.locator("#prompt")).toHaveValue("Unsent draft during background race");
	assert.equal(requests.length, requestsBeforeBackground, "Reopening during backgrounding must trigger zero extra model requests");

	const hiddenWinClosed = pageA.waitForEvent("close");
	await app.evaluate(({ app: electronApp, dialog }) => {
		dialog.showMessageBox = async () => ({ response: 0 });
		electronApp.quit();
	});
	await hiddenWinClosed;
	assert.equal(app.windows().length, 0);
	assert.equal(app.process().exitCode, null, "App must stay alive in background when user chooses Keep running in background");

	const reattachedPromise = app.waitForEvent("window");
	await app.evaluate(({ app: electronApp }) => {
		electronApp.emit("activate");
	});
	pageA = await reattachedPromise;
	pageA.on("pageerror", (err) => errors.push(err));
	await expect(pageA.locator("#timeline")).toContainText("Quit turn running.");
	await expect(pageA.locator("#prompt")).toHaveValue("Unsent draft during background race");
	assert.equal(requests.length, requestsBeforeBackground, "Clean background reopen must trigger zero extra model requests");


	const cleanExit = once(app.process(), "exit", { signal: AbortSignal.timeout(15_000) });
	await app.evaluate(({ app: electronApp, dialog }) => {
		dialog.showMessageBox = async () => ({ response: 1 });
		electronApp.quit();
	});
	assert.equal((await cleanExit)[0], 0);
	app = undefined;

	assert.deepEqual(errors, []);
	process.stdout.write("Single-window CLI-owner + lifecycle Electron smoke passed.\n");
} finally {
	for (const release of held.values()) {
		try { release(); } catch {}
	}
	if (cliChild?.exitCode === null) cliChild.kill();
	if (app) {
		try { app.process().kill("SIGKILL"); } catch {}
	}
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await rm(temp, { recursive: true, force: true });
}
