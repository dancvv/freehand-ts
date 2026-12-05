import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { expect } from "@playwright/test";

const run = promisify(execFile);
const appDir = fileURLToPath(new URL("..", import.meta.url));
const cli = fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "freehand-desktop-smoke-"));
const output = resolve(process.env.FREEHANDTS_DESKTOP_SMOKE_OUTPUT ?? join(tmpdir(), "freehandts-desktop-shots"));
const project = join(root, "cedar-notes");
const home = join(root, "home");
const profile = join(root, "profile");
const env = { ...process.env, FREEHANDTS_HOME: home, OPENAI_API_KEY: "", FREEHANDTS_SMOKE_API_KEY: "" };
const requests = [];
const problems = [];
const model = "gpt-6.1-sol";
const apiKey = "freehand-smoke-key-123";
const trustMarker = "Trusted smoke project instructions.";
const command = "printf 'build log: ready\\n'; cat notes.txt";
const testMessage = "Read notes.txt and report what it says.";
const backgroundMessage = "Keep going while the window is closed.";
const electronArgs = [appDir, `--user-data-dir=${profile}`];
let advanceBackground = () => {};
let finishBackground = () => {};
let failedInput;
const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		assert.equal(req.headers.authorization, `Bearer ${apiKey}`);
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const input = body.input;
		requests.push(input);
		assert.deepEqual(body.tools.map(({ name }) => name), ["bash"]);
		const last = input.findLast((item) => item.role !== "developer");
		const history = JSON.stringify(input);
		const prompt = JSON.stringify(last);

		if (last.type === "function_call_output" && last.call_id === "smoke-background") {
			assert.match(last.output, /Background check ran\./);
			const partial = "The background turn is still running.";
			const next = " Streaming resumed.";
			const final = " It finished after the window closed.";
			sse(res);
			emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: partial });
			advanceBackground = () => {
				emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: next });
			};
			finishBackground = () => {
				if (res.writableEnded || res.destroyed) return;
				emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: final });
				emit(res, {
					type: "response.completed",
					response: response([{ type: "message", role: "assistant", content: [{ type: "output_text", text: partial + next + final }] }]),
				});
				res.end();
			};
		} else if (last.type === "function_call_output") {
			assert.match(last.output, /build log: ready/);
			assert.match(last.output, /Cedar bench measurements are ready/);
			await reply(res, ["The build log is ready.", " Cedar bench measurements are ready to review."]);
		} else if (prompt.includes(testMessage)) {
			assert.match(prompt, new RegExp(trustMarker));
			sse(res);
			emit(res, {
				type: "response.completed", response: response([{
					type: "function_call", name: "bash", call_id: "smoke-bash",
					arguments: JSON.stringify({ command, timeout_s: 5, description: "Read project notes" }),
				}]),
			});
			res.end();
		} else if (prompt.includes("Stop this run.")) {
			sse(res);
			emit(res, {
				type: "response.completed", response: response([{
					type: "function_call", name: "bash", call_id: "smoke-stop",
					arguments: JSON.stringify({ command: "touch started; sleep 10; touch canceled-too-late", timeout_s: 15 }),
				}]),
			});
			res.end();
		} else if (prompt.includes("Return a model error.")) {
			if (failedInput) {
				assert.deepEqual(input, failedInput);
				await reply(res, ["The reply recovered in place."]);
			} else {
				failedInput = input;
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Smoke endpoint rejected the prompt." } }));
			}
		} else if (prompt.includes("Continue from the terminal.")) {
			assert.ok(history.includes(testMessage));
			assert.ok(history.includes("ready to review"));
			await reply(res, ["The terminal continued the same session."]);
		} else if (prompt.includes("Confirm the terminal handoff.")) {
			assert.ok(history.includes("The terminal continued the same session."));
			await reply(res, ["The desktop received the terminal context."]);
		} else if (prompt.includes(backgroundMessage)) {
			sse(res);
			emit(res, {
				type: "response.completed", response: response([{
					type: "function_call", name: "bash", call_id: "smoke-background",
					arguments: JSON.stringify({
						command: "printf 'once\\n' >> background-count.txt; printf 'Background check ran.\\n'",
						timeout_s: 5,
					}),
				}]),
			});
			res.end();
		} else {
			throw new Error(`Unexpected fixture request: ${prompt}`);
		}
	} catch (error) {
		problems.push(error);
		process.stderr.write(`Fixture error: ${error.message}\n`);
		if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: error.message } }));
	}
});

function sse(res) {
	res.writeHead(200, { "content-type": "text/event-stream" });
}

function emit(res, event) {
	res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function response(items) {
	return {
		status: "completed", model, output: items,
		usage: { input_tokens: 124, output_tokens: 23, input_tokens_details: { cached_tokens: 30 } },
	};
}

async function reply(res, parts) {
	sse(res);
	for (const part of parts) {
		emit(res, { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: part });
		if (parts.length > 1) await wait(850);
	}
	emit(res, {
		type: "response.completed",
		response: response([{ type: "message", role: "assistant", content: [{ type: "output_text", text: parts.join("") }] }]),
	});
	res.end();
}

async function launch() {
	const app = await electron.launch({ executablePath: electronPath, args: electronArgs, env });
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");
	return { app, page };
}

async function send(page, message) {
	await page.locator("#prompt").fill(message);
	await page.locator("#prompt").press("Enter");
}

let app;
try {
	await Promise.all([mkdir(project, { recursive: true }), mkdir(home), mkdir(output, { recursive: true })]);
	await writeFile(join(project, "notes.txt"), "Cedar bench measurements are ready.\n");
	await writeFile(join(project, "AGENTS.md"), `${trustMarker}\n`);
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	let page;
	({ app, page } = await launch());
	await expect(page.getByRole("heading", { name: "Choose a working folder" })).toBeVisible();
	await page.screenshot({ path: join(output, "01-empty.png") });

	const security = await app.evaluate(({ BrowserWindow }) => {
		const prefs = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
		return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, nodeIntegration: prefs.nodeIntegration };
	});
	assert.deepEqual(security, { sandbox: true, contextIsolation: true, nodeIntegration: false });
	assert.equal(await page.evaluate(() => typeof window.require), "undefined");
	assert.equal((await page.evaluate(() => window.freehand.openSession("../outside"))).ok, false);
	const wrongSource = await app.evaluate(async ({ BrowserWindow }, preload) => {
		const other = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
		try {
			await other.loadURL("data:text/html,<title>Other window</title>");
			const result = await other.webContents.executeJavaScript("window.freehand.view().then(JSON.stringify)");
			return JSON.parse(result);
		} finally {
			other.destroy();
		}
	}, join(appDir, "dist", "preload.cjs"));
	assert.deepEqual(wrongSource, { ok: false, error: "Unauthorized desktop request." });

	await assert.rejects(readFile(join(home, "config.json")), { code: "ENOENT" });
	const initial = await page.evaluate(() => window.freehand.settings());
	assert.equal(initial.ok, true);
	assert.equal(initial.data.sandbox, "host");
	await page.locator("#new-session").click();
	await send(page, "This must stay local until I configure a connection.");
	await expect(page.locator("#notice-text")).toContainText("needs credentials");
	await page.locator("#notice-settings").click();
	await expect(page.locator("#settings-scope")).toHaveValue("session");
	await expect(page.locator("#settings-provider")).toBeDisabled();
	await page.locator("#settings-scope").selectOption("defaults");
	await expect(page.locator("#settings-sandbox")).toHaveValue("host");
	if (!initial.data.nativeSandbox) await expect(page.locator("#settings-native")).toBeDisabled();
	assert.equal(requests.length, 0);
	const service = `http://127.0.0.1:${server.address().port}`;
	await page.locator("#settings-model").fill(model);
	await page.locator("#settings-endpoint").fill(service);
	await page.locator("#settings-auth").selectOption("api_key");
	await page.locator("#settings-key-name").fill("FREEHANDTS_SMOKE_API_KEY");
	await page.locator("#settings-key").fill(apiKey);
	assert.equal(await page.locator("#settings-key").getAttribute("type"), "password");
	await page.locator("#settings-sandbox").selectOption("docker");
	await expect(page.locator("#settings-sandbox-hint")).toContainText("Install and start Docker");
	await page.locator("#settings-sandbox").selectOption("host");
	await expect(page.locator("#settings-sandbox-hint")).toContainText("outside a Bash sandbox");
	if (initial.data.nativeSandbox) await page.locator("#settings-sandbox").selectOption("native");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	await expect(page.locator("#settings-key")).toHaveValue("");
	const settingsFile = join(home, "config.json");
	const newConfig = JSON.parse(await readFile(settingsFile, "utf8"));
	assert.equal(newConfig.api_base, service);
	assert.equal(newConfig.api_key_env, "FREEHANDTS_SMOKE_API_KEY");
	assert.equal(newConfig.auth, "api_key");
	assert.ok(!JSON.stringify(newConfig).includes(apiKey));
	assert.equal(JSON.parse(await readFile(join(home, "auth.json"), "utf8")).api_keys.FREEHANDTS_SMOKE_API_KEY, apiKey);
	await writeFile(settingsFile, JSON.stringify({ ...newConfig, progress_updates: false, context_window: 16000, smoke_keep: "untouched" }));
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-key")).toHaveValue("");
	await expect(page.locator("#settings-key-hint")).toContainText("A key is saved");
	await expect(page.locator("#settings-endpoint")).toHaveValue(service);
	const visible = await page.evaluate(() => window.freehand.settings());
	assert.ok(!JSON.stringify(visible).includes(apiKey));
	await page.screenshot({ path: join(output, "07-model-settings.png") });
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).smoke_keep, "untouched");
	assert.equal(JSON.parse(await readFile(join(home, "auth.json"), "utf8")).api_keys.FREEHANDTS_SMOKE_API_KEY, apiKey);

	await app.evaluate(({ dialog }, folder) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
	}, project);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("cedar-notes");
	await expect(page.locator("#project-trust")).toHaveText("Instructions off");
	await app.evaluate(({ dialog }) => {
		dialog.showMessageBox = async () => { throw new Error("A saved project trust choice should be reused."); };
	});
	const reopenedFolder = await page.evaluate(() => window.freehand.pickProject());
	assert.ok(reopenedFolder.ok && reopenedFolder.data?.projectTrust === false);
	const withoutTrust = JSON.parse(await readFile(settingsFile, "utf8"));
	delete withoutTrust.projects;
	await writeFile(settingsFile, JSON.stringify(withoutTrust));
	await page.locator("#refresh").click();
	await expect(page.locator("#project-trust")).toHaveText("Choose project trust");
	await app.evaluate(({ dialog }) => {
		dialog.showMessageBox = async () => ({ response: 2, checkboxChecked: false });
	});
	const cancelledSession = await page.evaluate(() => window.freehand.newSession());
	assert.ok(cancelledSession.ok && !cancelledSession.data.session && cancelledSession.data.projectTrust === null);
	await app.evaluate(({ dialog }) => {
		dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
	});
	await page.locator("#project-trust").click();
	await expect(page.locator("#project-trust")).toHaveText("Instructions trusted");
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeFocused();
	await page.locator("#prompt").fill("First line");
	await page.locator("#prompt").press("Shift+Enter");
	assert.equal(await page.locator("#prompt").inputValue(), "First line\n");
	await send(page, testMessage);
	await expect(page.locator("#phase")).toHaveText("Writing reply");
	await expect(page.locator("#open-settings")).toBeDisabled();
	const blocked = await page.evaluate(() => window.freehand.saveSettings({ scope: "defaults", model: "not-during-a-turn" }));
	assert.equal(blocked.ok, false);
	await expect(page.locator(".assistant .message-text")).toHaveText("The build log is ready.");
	await page.screenshot({ path: join(output, "02-streaming.png") });
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect(page.locator(".assistant .message-text")).toContainText("ready to review");
	await expect(page.locator(".tool").first()).toContainText("Cedar bench measurements are ready");
	await expect(page.locator("#usage")).toContainText("248");
	await expect(page.locator("#usage")).toContainText("46");
	await page.screenshot({ path: join(output, "03-completed.png") });

	await send(page, "Stop this run.");
	await expect(page.locator("#phase")).toHaveText("Running Bash");
	for (let attempt = 0; ; attempt++) {
		try { await readFile(join(project, "started")); break; }
		catch (error) { if (attempt === 80) throw error; }
		await wait(25);
	}
	await page.keyboard.press("Escape");
	await expect(page.locator(".note").filter({ hasText: /^Stopped$/ })).toBeVisible();
	await expect(page.locator("#phase")).toHaveText("Ready");
	await assert.rejects(readFile(join(project, "canceled-too-late")), { code: "ENOENT" });
	await send(page, "Return a model error.");
	await expect(page.locator(".turn-failure")).toContainText("Smoke endpoint rejected the prompt.");
	await page.getByRole("button", { name: "Continue failed request" }).click();
	await expect(page.locator("#timeline")).toContainText("The reply recovered in place.");
	await expect(page.locator("#phase")).toHaveText("Ready");

	await page.getByRole("button", { name: "Session details", exact: true }).click();
	await page.locator("#copy-resume").click();
	const resume = await app.evaluate(({ clipboard }) => clipboard.readText());
	assert.match(resume, /^freehandts --resume [\w.-]+$/);
	const id = resume.split(" ").at(-1);
	await app.close();
	app = undefined;
	const transcript = JSON.parse(await readFile(join(home, "sessions", id, "transcript.json"), "utf8"));
	assert.ok(transcript.items.some((item) => item.type === "function_call_output"));

	const terminalRun = run(process.execPath, [cli, "--resume", id, "Continue from the terminal."], {
		cwd: project, env, timeout: 20_000,
	});
	terminalRun.child.stdin.end();
	const terminal = await terminalRun;
	assert.match(`${terminal.stdout}\n${terminal.stderr}`, /The terminal continued the same session\./);

	({ app, page } = await launch());
	await expect(page.locator("#project-name")).toHaveText("cedar-notes");
	await expect(page.locator("#timeline")).toContainText("The terminal continued the same session.");
	await expect(page.locator("#timeline")).toContainText("ready to review");
	await expect(page.locator(".session-item[aria-current=true]")).toContainText(testMessage);
	await send(page, "Confirm the terminal handoff.");
	await expect(page.locator("#timeline")).toContainText("The desktop received the terminal context.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await page.screenshot({ path: join(output, "04-restored.png") });

	await page.locator("#clear-project").click();
	await expect(page.locator(`#tabs [data-tab-session-id="${id}"]`)).toHaveCount(0);
	await page.locator(".session-item").filter({ hasText: testMessage }).click();
	await expect(page.locator("#timeline")).toContainText("The desktop received the terminal context.");

	await send(page, backgroundMessage);
	await expect(page.locator(".assistant .message-text").last()).toHaveText("The background turn is still running.");
	const closed = page.waitForEvent("close");
	await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); });
	await closed;
	assert.equal(app.process().exitCode, null);
	const activated = app.waitForEvent("window");
	await app.evaluate(({ app: electronApp }) => { electronApp.emit("activate"); });
	page = await activated;
	await expect(page.locator("#phase")).toHaveText("Writing reply");
	await expect(page.locator("#stop")).toBeVisible();
	await expect(page.locator(".assistant .message-text").last()).toHaveText("The background turn is still running.");

	const quitWindow = page.waitForEvent("close");
	const quitChoices = await app.evaluate(({ app: electronApp, dialog }) => {
		const showMessageBox = dialog.showMessageBox;
		let choices;
		dialog.showMessageBox = async (...args) => {
			dialog.showMessageBox = showMessageBox;
			choices = args.at(-1).buttons;
			return { response: choices.indexOf("Keep running in background"), checkboxChecked: false };
		};
		electronApp.quit();
		return choices;
	});
	assert.deepEqual(quitChoices, ["Keep running in background", "Stop all and quit", "Cancel"]);
	await quitWindow;
	assert.equal(app.process().exitCode, null);
	const reopened = app.waitForEvent("window");
	const anotherProcess = spawn(electronPath, electronArgs, { env, stdio: "ignore" });
	const [[exitCode], reattached] = await Promise.all([once(anotherProcess, "exit", { signal: AbortSignal.timeout(15_000) }), reopened]);
	assert.equal(exitCode, 0);
	page = reattached;
	await expect(page.locator("#phase")).toHaveText("Writing reply");
	await expect(page.locator(".assistant .message-text").last()).toHaveText("The background turn is still running.");
	advanceBackground();
	await expect(page.locator(".assistant .message-text").last()).toHaveText("The background turn is still running. Streaming resumed.");
	await page.screenshot({ path: join(output, "05-background-reattached.png") });

	const detached = page.waitForEvent("close");
	await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); });
	await detached;
	const ownerExit = once(app.process(), "exit", { signal: AbortSignal.timeout(15_000) });
	finishBackground();
	assert.equal((await ownerExit)[0], 0);
	app = undefined;
	({ app, page } = await launch());
	await expect(page.locator("#timeline")).toContainText("It finished after the window closed.");
	await expect(page.getByText(backgroundMessage, { exact: true })).toHaveCount(1);
	assert.equal(await readFile(join(project, "background-count.txt"), "utf8"), "once\n");
	assert.equal(requests.length, 9);
	await page.screenshot({ path: join(output, "06-background-completed.png") });
	await page.locator("#open-settings").click();
	await page.locator("#settings-scope").selectOption("session");
	await expect(page.locator("#settings-key")).toHaveValue("");
	await expect(page.locator("#settings-endpoint")).toHaveValue(service);
	await expect(page.locator("#settings-endpoint")).toBeDisabled();
	await page.locator("#settings-model").fill("gpt-6.1-sol-local-variant");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	const boundSettings = JSON.parse(await readFile(join(home, "sessions", id, "config.json"), "utf8"));
	assert.equal(boundSettings.model, "gpt-6.1-sol-local-variant");
	assert.equal(boundSettings.api_base, service);
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).model, model);

	assert.deepEqual(problems, []);
	process.stdout.write(`Electron smoke passed. Screenshots: ${output}\n`);
} finally {
	finishBackground();
	await app?.close().catch(() => {});
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await rm(root, { recursive: true, force: true });
}
