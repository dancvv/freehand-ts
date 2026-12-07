import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const cli = fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-turn-smoke-"));
const output = resolve(process.env.FREEHANDTS_TURN_SMOKE_OUTPUT || join(tmpdir(), "freehandts-turn-smoke-shots"));
const project = join(temp, "project");
const home = join(temp, "home");
const profile = join(temp, "profile");
const env = { ...process.env, FREEHANDTS_HOME: home };
const args = [appDir, `--user-data-dir=${profile}`];
const model = "gpt-6.1-sol";
const hooks = join(temp, "starts");
const posts = join(temp, "posts");
const preBash = join(temp, "pre-bash");
const held = new Map();
const errors = [];
const requests = [];
let streamAttempts = 0;
let failedRequest;
let retries = 0;
const bashSideEffect = "printf 'once\\n' >> side-effect";
const call = (id, command) => ({
	type: "function_call", name: "bash", call_id: id,
	arguments: JSON.stringify({ command, timeout_s: 15 }),
});
const assistant = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const emit = (res, event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
const start = (res) => res.writeHead(200, { "content-type": "text/event-stream" });
const complete = (res, ...items) => {
	emit(res, {
		type: "response.completed",
		response: { model, status: "completed", output: items, usage: { input_tokens: 30, output_tokens: 10 } },
	});
	res.end();
};
const reply = (res, ...items) => { start(res); complete(res, ...items); };
const stream = (res, text) => emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text });

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const { input, tools, instructions } = JSON.parse(Buffer.concat(chunks).toString());
		assert.deepEqual(tools.map(({ name }) => name), ["bash"]);
		requests.push(input);
		const last = input.findLast((item) => item.role !== "developer");
		const text = JSON.stringify(last);
		if (last.call_id === "fresh-command") {
			assert.match(last.output, /new-command-ran/);
			for (const id of ["side-effect", "fresh-same-command", "fresh-command"]) {
				assert.equal(input.filter((item) => item.type === "function_call" && item.call_id === id).length, 1);
				assert.equal(input.filter((item) => item.type === "function_call_output" && item.call_id === id).length, 1);
			}
			reply(res, assistant("Recovered the reply using the existing result."));
		} else if (last.call_id === "side-effect") {
			if (!failedRequest) {
				failedRequest = { input, tools, instructions };
				held.set("provider-error", () => {
					res.writeHead(400, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { message: "Provider failed after Bash." } }));
				});
			} else {
				retries++;
				assert.deepEqual({ input, tools, instructions }, failedRequest);
				held.set("retry", () => reply(res, call("side-effect", bashSideEffect),
					call("fresh-same-command", bashSideEffect), call("fresh-command", "printf 'new-command-ran\\n'")));
			}
		} else if (text.includes("Run once and finish.")) {
			reply(res, call("side-effect", bashSideEffect));
		} else if (text.includes("Run a short command.")) {
			reply(res, call("append-bash", "touch append-started; while [ ! -f release ]; do sleep 0.05; done; printf 'followed\\n'"));
		} else if (text.includes("Include the correction.")) {
			assert.ok(input.some((item) => item.call_id === "append-bash" && item.type === "function_call_output"));
			reply(res, assistant("The correction was delivered after Bash."));
		} else if (text.includes("Stop the waiting command.")) {
			reply(res, call("stop-bash", "touch stop-started; sleep 10; touch not-stopped"));
		} else if (text.includes("Stream retry example.")) {
			start(res);
			if (++streamAttempts === 1) {
				stream(res, "Rejected partial fragment.");
				held.set("drop-stream", () => res.end());
			} else {
				stream(res, "Clean reply");
				held.set("finish-stream", () => complete(res, assistant("Clean reply")));
			}
		} else if (text.includes("Hold the CLI session lock.")) {
			start(res);
			held.set("cli", () => complete(res, assistant("CLI finished.")));
		} else if (text.includes("Keep running in the background.")) {
			start(res);
			stream(res, "Running while hidden.");
			held.set("background", () => complete(res, assistant("Finished in the background.")));
		} else if (text.includes("Fail before the history changes.")) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "The model request failed before a disk edit." } }));
		} else if (text.includes("Save a reference reply.")) {
			reply(res, assistant("This is the reference history."));
		} else {
			throw new Error(`Unexpected fixture request: ${text}`);
		}
	} catch (error) {
		errors.push(error);
		process.stderr.write(`Fixture failed: ${error.message}\n`);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

async function launch() {
	const app = await electron.launch({ executablePath: electronPath, args, env });
	const page = await app.firstWindow();
	page.on("pageerror", (error) => errors.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");
	return { app, page };
}

async function send(page, message, steer = false) {
	await page.locator("#prompt").fill(message);
	await page.locator("#prompt").press(steer ? "Control+Enter" : "Enter");
}

async function release(name) {
	await expect.poll(() => held.has(name)).toBe(true);
	held.get(name)();
}

const disk = (file) => readFile(file, "utf8").catch((error) => {
	if (error.code === "ENOENT") return "";
	throw error;
});

function retryElsewhere(sessionId, failureId) {
	return promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
		import { FreehandSession } from "@freehandts/sdk";
		const [homeDir, sessionDir, failureId] = process.argv.slice(1);
		const session = FreehandSession.open({ homeDir, sessionDir, notifySessionStart: false });
		try {
			for await (const _ of session.retryReplyStream(failureId)) {}
			process.exitCode = 1;
		} catch (error) {
			process.stdout.write(error.message);
		}
	`, home, join(home, "sessions", sessionId), failureId], { cwd: appDir, env, timeout: 8000 });
}

let app;
let terminal;
try {
	await Promise.all([mkdir(home), mkdir(project), mkdir(output, { recursive: true })]);
	await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
	await writeFile(join(home, "config.json"), JSON.stringify({
		model, api_base: `http://127.0.0.1:${server.address().port}`, auth: "none",
		sandbox: process.platform === "darwin" ? "native" : "host", progress_updates: false,
		stream_max_retries: 2, retry_budget_s: 15,
		hooks: {
			on_session_start: `printf 'start\\n' >> "${hooks}"`,
			pre_bash: `printf 'bash\\n' >> "${preBash}"`,
			post_turn: `printf 'post\\n' >> "${posts}"`,
		},
	}));
	let page;
	({ app, page } = await launch());
	await app.evaluate(({ dialog }, folder) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("project");
	await page.locator("#new-session").click();
	await send(page, "Save a reference reply.");
	await expect(page.locator("#timeline")).toContainText("This is the reference history.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	const started = await disk(hooks);
	await page.locator("#refresh").click();
	await page.locator(".session-item").filter({ hasText: "Save a reference reply." }).click();
	await expect(page.locator("#phase")).toHaveText("Ready");
	await delay(150);
	assert.equal(await disk(hooks), started, "reading a saved session must not invoke start hooks");

	await page.locator("#new-session").click();
	await send(page, "Run a short command.");
	await expect(page.locator("#phase")).toHaveText("Running Bash");
	const liveId = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	await page.locator(".session-item").filter({ hasText: "Save a reference reply." }).click();
	await expect(page.locator("#timeline")).toContainText("This is the reference history.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await page.locator(`.tab-unit[data-tab-session-id="${liveId}"] [role="tab"]`).click();
	await expect(page.locator("#phase")).toHaveText("Running Bash");
	await expect(page.locator("#prompt")).toBeEditable();
	const badTarget = await page.evaluate(() => window.freehand.steer({ sessionId: "another-session", text: "Misroute this." }));
	assert.equal(badTarget.ok, false);
	await send(page, "Withdraw this before delivery.", true);
	await page.getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#prompt")).toHaveValue("Withdraw this before delivery.");
	await send(page, "Include the correction.", true);
	await expect(page.locator(".turn-queue")).toContainText("This turn");
	await page.screenshot({ path: join(output, "01-active-queued.png") });
	await writeFile(join(project, "release"), "");
	await expect(page.locator("#timeline")).toContainText("The correction was delivered after Bash.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(requests.flat().some((item) => JSON.stringify(item).includes("Withdraw this before delivery.")), false);

	await send(page, "Stop the waiting command.");
	await expect.poll(async () => readFile(join(project, "stop-started")).then(() => true).catch(() => false)).toBe(true);
	await send(page, "Unsent correction.");
	await page.keyboard.press("Escape");
	await expect(page.locator(".turn-queue")).toContainText("Paused");
	await app.close();
	app = undefined;
	({ app, page } = await launch());
	await page.getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#prompt")).toHaveValue("Unsent correction.");
	await assert.rejects(readFile(join(project, "not-stopped")), { code: "ENOENT" });

	await send(page, "Run once and finish.");
	await expect.poll(() => held.has("provider-error")).toBe(true);
	await page.locator("#prompt").fill("Keep this separate draft.");
	await release("provider-error");
	await expect(page.locator(".turn-failure")).toContainText("Provider failed after Bash.");
	await expect(page.locator("#prompt")).toHaveValue("Keep this separate draft.");
	await page.screenshot({ path: join(output, "02-inline-failure.png") });
	const failedSession = await page.evaluate(async () => (await window.freehand.view()).data.session);
	assert.ok(failedSession.retryFailureId);
	assert.equal(await readFile(join(project, "side-effect"), "utf8"), "once\n");
	const beforeRetryHooks = [await disk(preBash), await disk(posts)];
	await app.close();
	app = undefined;
	({ app, page } = await launch());
	await expect(page.locator(".turn-failure")).toContainText("Provider failed after Bash.");
	await page.locator("#prompt").fill("Keep this separate draft.");
	await page.getByRole("button", { name: "Continue failed request" }).click();
	await expect.poll(() => held.has("retry")).toBe(true);
	const sessionId = failedSession.meter.sessionId;
	const competing = await retryElsewhere(sessionId, failedSession.retryFailureId);
	assert.match(competing.stdout, /already running in another FreeHandTS process/);
	await release("retry");
	await expect(page.locator("#timeline")).toContainText("Recovered the reply using the existing result.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(await readFile(join(project, "side-effect"), "utf8"), "once\nonce\n");
	assert.deepEqual([await disk(preBash), await disk(posts)],
		[`${beforeRetryHooks[0]}bash\nbash\n`, `${beforeRetryHooks[1]}post\n`]);
	assert.equal(retries, 1);
	const stale = await retryElsewhere(sessionId, failedSession.retryFailureId);
	assert.match(stale.stdout, /no longer be resumed/);
	await expect(page.locator("#prompt")).toHaveValue("Keep this separate draft.");
	await page.screenshot({ path: join(output, "03-native-retry-completed.png") });

	await send(page, "Stream retry example.");
	await expect(page.locator("#timeline")).toContainText("Rejected partial fragment.");
	await release("drop-stream");
	await expect(page.locator("#timeline")).toContainText("Clean reply");
	await expect(page.locator("#timeline")).not.toContainText("Rejected partial fragment.");
	await release("finish-stream");
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(streamAttempts, 2);

	await page.getByRole("button", { name: "Session details", exact: true }).click();
	await page.locator("#copy-resume").click();
	const id = (await app.evaluate(({ clipboard }) => clipboard.readText())).split(" ").at(-1);
	terminal = spawn(process.execPath, [cli, "--resume", id, "Hold the CLI session lock."], { cwd: project, env, stdio: ["pipe", "ignore", "ignore"] });
	terminal.stdin.end();
	const terminalExit = once(terminal, "exit", { signal: AbortSignal.timeout(20_000) });
	await expect.poll(() => held.has("cli")).toBe(true);
	await send(page, "Keep this desktop draft.");
	await expect(page.locator(".turn-failure").last()).toContainText("already running in another FreeHandTS process");
	await expect(page.locator(".turn-queue")).toContainText("Keep this desktop draft.");
	assert.equal(requests.flat().some((item) => JSON.stringify(item).includes("Keep this desktop draft.")), false);
	await release("cli");
	assert.equal((await terminalExit)[0], 0);
	await page.getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#prompt")).toHaveValue("Keep this desktop draft.");

	await send(page, "Keep running in the background.");
	await expect(page.locator("#timeline")).toContainText("Running while hidden.");
	const closed = page.waitForEvent("close", { timeout: 15_000 });
	await app.evaluate(({ app: electronApp, dialog }) => {
		dialog.showMessageBox = async () => ({ response: 0 });
		electronApp.quit();
	});
	await closed;
	if (process.platform === "darwin") {
		await expect.poll(() => app.evaluate(({ app: electronApp }) => ({
			visible: electronApp.dock.isVisible(), badge: electronApp.dock.getBadge(),
		}))).toEqual({ visible: true, badge: "•" });
	}
	const reattached = app.waitForEvent("window");
	await app.evaluate(({ app: electronApp }) => electronApp.emit("activate"));
	page = await reattached;
	await expect(page.locator("#timeline")).toContainText("Running while hidden.");
	const detach = page.waitForEvent("close");
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
	await detach;
	const ownerExit = once(app.process(), "exit", { signal: AbortSignal.timeout(15_000) });
	await release("background");
	assert.equal((await ownerExit)[0], 0);
	app = undefined;
	({ app, page } = await launch());
	await expect(page.locator("#timeline")).toContainText("Finished in the background.");
	await send(page, "Fail before the history changes.");
	await expect(page.locator(".turn-failure").last()).toContainText("The model request failed before a disk edit.");
	await expect(page.getByRole("button", { name: "Continue failed request" })).toBeVisible();
	const transcriptPath = join(home, "sessions", sessionId, "transcript.json");
	const transcript = JSON.parse(await readFile(transcriptPath, "utf8"));
	transcript.items.push({ type: "message", role: "user", content: [{ type: "input_text", text: "An external edit." }] });
	const edited = JSON.stringify(transcript);
	await writeFile(transcriptPath, edited);
	const requestsBeforeStaleRetry = requests.length;
	await page.locator("#prompt").fill("Keep this draft after the edit.");
	await page.getByRole("button", { name: "Continue failed request" }).click();
	await expect(page.locator(".turn-failure").last()).toContainText("This failed request can no longer be resumed");
	await expect(page.getByRole("button", { name: "Continue failed request" })).toHaveCount(0);
	await expect(page.locator("#prompt")).toHaveValue("Keep this draft after the edit.");
	assert.equal(requests.length, requestsBeforeStaleRetry);
	assert.equal(await readFile(transcriptPath, "utf8"), edited);
	assert.deepEqual(errors, []);
	process.stdout.write(`Active-turn Electron smoke passed. Screenshots: ${output}\n`);
} finally {
	for (const release of held.values()) {
		try { release(); } catch {}
	}
	if (terminal?.exitCode === null) terminal.kill();
	await app?.close().catch(() => {});
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await rm(temp, { recursive: true, force: true });
}
