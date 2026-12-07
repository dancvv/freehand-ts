import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { createSession, readSessionConfig, writeSessionConfig } from "@freehandts/host";
import { startWebServer } from "../dist/web-server.js";

async function startServer(handler) {
	const requests = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString("utf8");
		let json = null;
		if (rawBody) {
			try {
				json = JSON.parse(rawBody);
			} catch {
				json = null;
			}
		}
		const record = {
			method: req.method,
			url: req.url,
			headers: { ...req.headers },
			json,
		};
		requests.push(record);
		await handler(record, res, requests.length);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const port = server.address().port;
	return {
		port,
		url: `http://127.0.0.1:${port}/v1`,
		requests,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise((done) => server.close(done));
		},
	};
}

function sendResponsesBash(res, model, callId, command, description, timeoutSeconds = 30) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: `resp_${callId}`,
				model,
				status: "completed",
				usage: { input_tokens: 40, output_tokens: 18 },
				output: [
					{
						type: "function_call",
						call_id: callId,
						name: "bash",
						arguments: JSON.stringify({ command, description, timeout_s: timeoutSeconds }),
					},
				],
			},
		})}\n\n`,
	);
}

function sendResponsesText(res, model, text) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(
		`data: ${JSON.stringify({
			type: "response.output_text.delta",
			output_index: 0,
			content_index: 0,
			delta: text,
		})}\n\n`,
	);
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: `resp_${Math.random().toString(16).slice(2)}`,
				model,
				status: "completed",
				usage: { input_tokens: 52, output_tokens: 21 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			},
		})}\n\n`,
	);
}

async function launchBrowser() {
	try {
		return await chromium.launch({ headless: true });
	} catch {
		return await chromium.launch({ channel: "chrome", headless: true });
	}
}

const root = await mkdtemp(join(tmpdir(), "freehand-first-use-ux-"));
const problems = [];
const consoleErrors = [];
const prevHome = process.env["FREEHANDTS_HOME"];
const prevOpenAi = process.env["OPENAI_API_KEY"];
delete process.env["OPENAI_API_KEY"];

const servers = [];
let browser;
let webServer;
let releaseSlowProbe = null;

try {
	// =========================================================================
	// Scenario 1: Blank install -> draft preserved -> Settings -> Models ->
	// draft Test Connection -> stale probe suppression -> credential isolation ->
	// Save -> first reply (No project scratch workspace)
	// =========================================================================
	const blankHome = join(root, "blank-home");
	await mkdir(blankHome, { recursive: true });

	const slowProbeServer = await startServer(async (req, res) => {
		if (req.url === "/v1/models") {
			await new Promise((resolve) => {
				releaseSlowProbe = () => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ data: [{ id: "stale-m1" }, { id: "stale-m2" }, { id: "stale-m3" }, { id: "stale-m4" }, { id: "stale-m5" }] }));
					}
					resolve();
				};
			});
			return;
		}
		res.writeHead(404).end();
	});
	servers.push(slowProbeServer);

	const attackerServer = await startServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "evil-m" }] }));
	});
	servers.push(attackerServer);

	const firstRunChat = await startServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "local-chat-v1" }, { id: "local-chat-v2" }] }));
			return;
		}
		assert.equal(req.url, "/v1/chat/completions");
		assert.equal(req.headers.authorization, "Bearer FIRST_RUN_SECRET");
		const reply = "First-run scratch reply ready.";
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ id: "cmpl_1", model: req.json.model, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n`);
		res.write(`data: ${JSON.stringify({ id: "cmpl_1", model: req.json.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 24, completion_tokens: 11 } })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	servers.push(firstRunChat);

	process.env["FREEHANDTS_HOME"] = blankHome;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1" });
	browser = await launchBrowser();

	{
		const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
		const page = await context.newPage();
		page.on("pageerror", (error) => problems.push(`s1 pageerror: ${error.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`s1 console: ${msg.text()}`);
		});

		await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

		// No blocking modal wizard; unified composer starts in pre-session mode with No project + #compose-model setup state.
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#composer")).toBeVisible();
		await expect(page.locator("#composer")).toHaveAttribute("data-mode", "pre-session");
		await expect(page.locator("#compose-env")).toHaveText("No project");
		await expect(page.locator("#compose-model")).toHaveAttribute("data-ready", "false");
		await expect(page.locator("#compose-model")).toContainText("Set up model");
		const keptNativePaste = await page.locator("#prompt").evaluate((input) => {
			const clipboardData = new DataTransfer();
			clipboardData.setData("text/plain", "Draft with a screenshot");
			clipboardData.items.add(new File(["fixture"], "screen.png", { type: "image/png" }));
			return input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
		});
		assert.equal(keptNativePaste, true, "The first draft must accept text from a mixed clipboard");
		await expect(page.locator("#empty-action")).toBeHidden();

		// Type draft and verify Shift+Enter inserts newline and IME composition Enter does NOT submit or open settings.
		await page.locator("#prompt").focus();
		await page.keyboard.type("Summarize");
		await page.keyboard.press("Shift+Enter");
		await page.keyboard.type("workspace");
		await expect(page.locator("#prompt")).toHaveValue("Summarize\nworkspace");
		await page.locator("#prompt").fill("Summarize workspace");
		await page.locator("#prompt").evaluate((input) => {
			input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
			input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
		});
		await expect(page.locator("#settings-dialog")).toBeHidden();
		assert.equal(existsSync(join(blankHome, "sessions")), false);

		// Alt+P on blank install opens Settings -> Models directly and keeps draft intact.
		await page.keyboard.press("Alt+p");
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await expect(page.locator('#settings-nav [data-settings-section="settings-controls"]')).toHaveClass(/is-active/);
		await page.locator("#settings-close").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#prompt")).toHaveValue("Summarize workspace");

		// Reload preserves draft in window-scoped sessionStorage.
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		await expect(page.locator("#prompt")).toHaveValue("Summarize workspace");

		// Press Enter while unconfigured -> NO orphan session, draft kept, Settings opens on Models in defaults scope with editable fields!
		await page.locator("#prompt").press("Enter");
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await expect(page.locator('#settings-nav [data-settings-section="settings-controls"]')).toHaveClass(/is-active/);
		await expect(page.locator("#settings-scope")).toHaveValue("defaults");
		await expect(page.locator("#settings-provider")).toBeEnabled();
		await expect(page.locator("#settings-endpoint")).toBeEnabled();
		await expect(page.locator("#settings-auth")).toBeEnabled();
		await expect(page.locator("#settings-key-name")).toBeEnabled();
		await expect(page.locator("#prompt")).toHaveValue("Summarize workspace");
		const sessionsDir = join(blankHome, "sessions");
		assert.equal(existsSync(sessionsDir) ? (await readdir(sessionsDir)).length : 0, 0, "Must not create an orphan session before setup");

		// Stale probe suppression: start slow probe, change endpoint before reply, release slow probe -> discarded!
		await page.locator("#settings-provider").selectOption("openai-chat");
		await page.locator("#settings-endpoint").fill(slowProbeServer.url);
		await page.locator("#settings-auth").selectOption("none");
		await page.locator("#settings-test-connection").click();
		await expect(page.locator("#settings-probe-status")).toHaveText("Checking model list…");
		await expect.poll(() => typeof releaseSlowProbe).toBe("function");

		// Switch endpoint away to firstRunChat before slowProbe responds -> clears status and re-enables button.
		await page.locator("#settings-endpoint").fill(firstRunChat.url);
		await expect(page.locator("#settings-probe-status")).toHaveText("");
		await expect(page.locator("#settings-test-connection")).toBeEnabled();
		releaseSlowProbe?.();
		await page.waitForTimeout(150);
		await expect(page.locator("#settings-probe-status")).toHaveText("");

		// Draft-only Test Connection with typed API key -> succeeds without writing config.json, auth.json, or models.json.
		await page.locator("#settings-auth").selectOption("api_key");
		await page.locator("#settings-key").fill("FIRST_RUN_SECRET");
		await page.locator("#settings-test-connection").click();
		await expect(page.locator("#settings-probe-status")).toContainText("Connected · 2 model(s) discovered");
		assert.equal(firstRunChat.requests.length, 1);
		assert.equal(firstRunChat.requests[0].headers.authorization, "Bearer FIRST_RUN_SECRET");
		assert.equal(existsSync(join(blankHome, "config.json")), false);
		assert.equal(existsSync(join(blankHome, "auth.json")), false);
		assert.equal(existsSync(join(blankHome, "models.json")), false);

		// Save changes -> #compose-model updates to ready, draft STILL holds "Summarize workspace".
		await page.locator("#settings-model").fill("local-chat-v1");
		await page.locator("#settings-save").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#compose-model")).toHaveAttribute("data-ready", "true");
		await expect(page.locator("#compose-model")).toContainText("local-chat-v1");
		await expect(page.locator("#prompt")).toHaveValue("Summarize workspace");

		// Reopen Settings via #open-settings: editing endpoint to attackerServer without entering a new key blocks reuse!
		const configBeforeEvil = await readFile(join(blankHome, "config.json"), "utf8");
		await page.locator("#open-settings").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await page.locator("#settings-endpoint").fill(attackerServer.url);
		await page.locator("#settings-test-connection").click();
		await expect(page.locator("#settings-probe-status")).toContainText("Enter the API key");
		const dialogText = await page.locator("#settings-dialog").textContent();
		assert.equal(dialogText?.includes("FIRST_RUN_SECRET"), false, "Secret must never appear in Settings UI");
		assert.equal(attackerServer.requests.length, 0, "Attacker server must receive 0 requests on edited endpoint");
		await page.locator("#settings-cancel").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();
		assert.equal(await readFile(join(blankHome, "config.json"), "utf8"), configBeforeEvil);
		await expect(page.locator("#prompt")).toHaveValue("Summarize workspace");

		// Press Enter -> creates scratch session (no project) and receives first assistant reply!
		await page.locator("#prompt").focus();
		await page.locator("#prompt").press("Enter");
		await expect(page.locator("#composer")).toHaveAttribute("data-mode", "session", { timeout: 10_000 });
		await expect(page.locator("#timeline .message.assistant")).toContainText("First-run scratch reply ready.", { timeout: 15_000 });
		await expect(page.locator("#phase")).toHaveText("Ready");

		const releaseFirstSave = Promise.withResolvers();
		const savedModels = [];
		await page.route(/\/api\/rpc\/freehand(?:%3a|:)save-settings$/i, async (route) => {
			const { model } = route.request().postDataJSON().value;
			if (model === "local-chat-v2") await releaseFirstSave.promise;
			savedModels.push(model);
			await route.continue();
		});
		await page.locator("#compose-model").click();
		const chooseModel = (model) => page.locator(`[data-model="${model}"] .model-picker-choose`).first();
		try {
			await chooseModel("local-chat-v2").click();
			await chooseModel("local-chat-v1").click();
		} finally {
			releaseFirstSave.resolve();
		}
		await expect(page.locator("#model-picker-popover")).toBeHidden();
		assert.deepEqual(savedModels, ["local-chat-v2", "local-chat-v1"]);
		await expect(page.locator("#compose-model")).toContainText("local-chat-v1");
		assert.equal(await page.evaluate(async () => (await window.freehand.view()).data.session.meter.model), "local-chat-v1");

		await context.close();
	}

	await webServer.close();
	webServer = undefined;

	// =========================================================================
	// Scenario 2 & 3: Configured multi-profile auth: "none" sharing model ID ->
	// Alt+P & picker switch preserving draft -> one-step immediate send ->
	// compact collapsed ok tool trace + Cmd/Ctrl+F auto-open + expanded
	// failed & timed-out traces + session-bound picker + advanced views
	// =========================================================================
	const multiHome = join(root, "multi-home");
	const project = join(root, "demo-repo");
	await mkdir(multiHome, { recursive: true });
	await mkdir(project, { recursive: true });
	await writeFile(join(project, "README.md"), "# Demo Repo\n", "utf8");
	await writeFile(join(project, "AGENTS.md"), "Keep edits minimal.\n", "utf8");
	execFileSync("git", ["init", "-q"], { cwd: project });
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "."], { cwd: project });
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init"], { cwd: project });

	let holdProfileAProbe = false;
	let releaseProfileAProbe = null;
	const serverA = await startServer(async (req, res) => {
		if (req.url === "/v1/models") {
			if (holdProfileAProbe) {
				await new Promise((resolve) => {
					releaseProfileAProbe = () => {
						if (!res.writableEnded) {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(JSON.stringify({ data: [{ id: "local-coder" }, { id: "late-a-1" }, { id: "late-a-2" }] }));
						}
						resolve();
					};
				});
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "local-coder" }] }));
			return;
		}
		sendResponsesText(res, req.json.model, "Unexpected reply from Profile A");
	});
	servers.push(serverA);

	const serverB = await startServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "local-coder" }] }));
			return;
		}
		assert.equal(req.url, "/v1/responses");
		const input = req.json.input ?? [];
		const hasCall = (id) => input.some((item) => item.type === "function_call_output" && item.call_id === id);
		const lastUser = [...input].reverse().find((item) => item.role === "user");
		const userText = JSON.stringify(lastUser ?? "");

		if (userText.includes("Hello B")) {
			if (!hasCall("call_ok_1")) {
				sendResponsesBash(res, req.json.model, "call_ok_1", "printf 'SHORT_OK_TOKEN\\n'", "Check short marker");
				return;
			}
			sendResponsesText(res, req.json.model, "Profile B ok tool done.");
			return;
		}
		if (userText.includes("RUN_FAIL")) {
			if (!hasCall("call_fail_1")) {
				sendResponsesBash(res, req.json.model, "call_fail_1", "printf 'BOOM_ERR\\n'; exit 2", "Run failing step");
				return;
			}
			sendResponsesText(res, req.json.model, "Observed failing step.");
			return;
		}
		if (userText.includes("RUN_TIMEOUT")) {
			if (!hasCall("call_to_1")) {
				sendResponsesBash(res, req.json.model, "call_to_1", "sleep 3", "Wait past timeout", 1);
				return;
			}
			sendResponsesText(res, req.json.model, "Observed timeout step.");
			return;
		}
		sendResponsesText(res, req.json.model, `Profile B ack (${req.json.model})`);
	});
	servers.push(serverB);

	await writeFile(join(multiHome, "config.json"), JSON.stringify({
		provider: "openai-responses",
		api_base: serverA.url,
		auth: "none",
		model: "local-coder",
		reasoning_effort: "high",
		sandbox: "host",
		mid_turn_steering: false,
		progress_updates: false,
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Profile A",
				config: {
					provider: "openai-responses",
					api_base: serverA.url,
					auth: "none",
					model: "local-coder",
					reasoning_effort: "high",
				},
			},
			"prof-b": {
				name: "Profile B",
				config: {
					provider: "openai-responses",
					api_base: serverB.url,
					auth: "none",
					model: "local-coder",
					reasoning_effort: "high",
				},
			},
		},
	}));

	process.env["FREEHANDTS_HOME"] = multiHome;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project });

	{
		const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
		const page = await context.newPage();
		page.on("pageerror", (error) => problems.push(`s2 pageerror: ${error.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`s2 console: ${msg.text()}`);
		});

		await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

		// Configured auth:none starts ready; redundant #empty-action and #empty-files hidden while #view-files is visible.
		await expect(page.locator("#compose-model")).toHaveAttribute("data-ready", "true");
		await expect(page.locator("#compose-model")).toContainText("Profile A · local-coder");
		await expect(page.locator("#empty-action")).toBeHidden();
		await expect(page.locator("#empty-files")).toBeHidden();
		await expect(page.locator("#view-files")).toBeVisible();

		// Stale probe suppression across profile dropdown switch (Profile A slow -> switch to Profile B before reply).
		await page.locator("#prompt").fill("Hello B");
		holdProfileAProbe = true;
		await page.locator("#open-settings").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await page.locator("#settings-profile").selectOption("prof-a");
		await page.locator("#settings-test-connection").click();
		await expect(page.locator("#settings-probe-status")).toHaveText("Checking model list…");
		await expect.poll(() => typeof releaseProfileAProbe).toBe("function");
		await page.locator("#settings-profile").selectOption("prof-b");
		await expect(page.locator("#settings-probe-status")).toHaveText("");
		releaseProfileAProbe?.();
		holdProfileAProbe = false;
		await page.waitForTimeout(150);
		await expect(page.locator("#settings-probe-status")).toHaveText("");
		await page.locator("#settings-close").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#prompt")).toHaveValue("Hello B");

		// Open defaults picker with Alt+P -> verify BOTH Profile A and Profile B appear with same model ID.
		await page.locator("#prompt").focus();
		await page.keyboard.press("Alt+p");
		const startPicker = page.locator("#model-picker-popover");
		await expect(startPicker).toBeVisible();
		const rowA = startPicker.locator('.model-picker-row[data-connection-id="prof-a"][data-model="local-coder"]');
		const rowB = startPicker.locator('.model-picker-row[data-connection-id="prof-b"][data-model="local-coder"]');
		await expect(rowA).toBeVisible();
		await expect(rowB).toBeVisible();
		await expect(rowA).toHaveAttribute("aria-selected", "true");
		await expect(rowB).toHaveAttribute("aria-selected", "false");
		await expect(startPicker.getByRole("button", { name: "Manage models…" })).toBeVisible();

		// #186: Star identical model slug "local-coder" on Profile A -> Profile B's row stays unstarred!
		await rowA.locator(".model-picker-star").click();
		await expect(rowA.locator(".model-picker-star")).toHaveAttribute("aria-pressed", "true");
		await expect(rowB.locator(".model-picker-star")).toHaveAttribute("aria-pressed", "false");

		// Switch to Profile B -> draft preserved -> recent recorded under prof-b (NOT prof-a!) -> immediate one-step send with zero Settings modal!
		await rowB.locator(".model-picker-choose").click();
		await expect(startPicker).toBeHidden();
		await expect(page.locator("#compose-model")).toContainText("Profile B · local-coder");
		await expect(page.locator("#compose-model .compose-model-scope")).toHaveText("New sessions · OpenAI Responses");
		await expect(page.locator("#prompt")).toHaveValue("Hello B");
		const pickerListsAfterSwitch = await page.evaluate(() => ({
			favs: JSON.parse(localStorage.getItem("freehand.modelPicker.favoritesByConnection") || "{}"),
			recents: JSON.parse(localStorage.getItem("freehand.modelPicker.recentByConnection") || "{}"),
		}));
		assert.deepEqual(pickerListsAfterSwitch.favs["prof-a"], ["local-coder"]);
		assert.equal(pickerListsAfterSwitch.favs["prof-b"], undefined);
		assert.deepEqual(pickerListsAfterSwitch.recents["prof-b"], ["local-coder"]);
		assert.equal(pickerListsAfterSwitch.recents["prof-a"], undefined);
		await page.locator("#prompt").press("Enter");
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#timeline .message.assistant")).toContainText("Profile B ok tool done.", { timeout: 15_000 });
		await expect(page.locator("#phase")).toHaveText("Ready");
		assert.equal(
			serverA.requests.filter((r) => r.url === "/v1/responses").length,
			0,
			"Profile A server must receive 0 model turn requests",
		);
		assert.equal(serverB.requests.filter((r) => r.url === "/v1/responses").length, 2);
		assert.equal(serverB.requests.find((r) => r.url === "/v1/responses").json.model, "local-coder");

		// UX-B: Short successful Bash call MUST start collapsed (open === false).
		const okTool = page.locator('#timeline details.tool[data-tool-state="ok"]').first();
		await expect(okTool).toBeVisible();
		await expect(okTool).toHaveJSProperty("open", false);
		await expect(okTool.locator("summary")).toContainText("Check short marker");
		await expect(okTool.locator(".tool-state")).toContainText("Exit 0");

		// Clicking summary expands and collapses it on demand.
		await okTool.locator("summary").click();
		await expect(okTool).toHaveJSProperty("open", true);
		await expect(okTool.locator(".tool-output")).toContainText("SHORT_OK_TOKEN");
		await okTool.locator("summary").click();
		await expect(okTool).toHaveJSProperty("open", false);

		// Cmd/Ctrl+F searches inside closed ok tool and reveals it automatically.
		const findShortcut = process.platform === "darwin" ? "Meta+f" : "Control+f";
		await page.keyboard.press(findShortcut);
		await expect(page.locator("#conversation-find-bar")).toBeVisible();
		await page.locator("#conversation-find-input").fill("SHORT_OK_TOKEN");
		await expect(okTool).toHaveJSProperty("open", true, { timeout: 5_000 });
		await page.keyboard.press("Escape");
		await expect(page.locator("#conversation-find-bar")).toBeHidden();

		// Turn 2: Failing Bash call starts EXPANDED with data-state="problem".
		await page.locator("#prompt").fill("RUN_FAIL");
		await page.locator("#prompt").press("Enter");
		await expect(page.locator("#timeline .message.assistant").last()).toContainText("Observed failing step.", { timeout: 15_000 });
		const failTool = page.locator('#timeline details.tool[data-tool-state="failed"]').first();
		await expect(failTool).toBeVisible();
		await expect(failTool).toHaveJSProperty("open", true);
		await expect(failTool.locator(".tool-state")).toHaveAttribute("data-state", "problem");
		await expect(failTool.locator(".tool-state")).toHaveText("Exit 2");

		// Turn 3: Timed-out Bash call starts EXPANDED with data-state="problem".
		await page.locator("#prompt").fill("RUN_TIMEOUT");
		await page.locator("#prompt").press("Enter");
		await expect(page.locator("#timeline .message.assistant").last()).toContainText("Observed timeout step.", { timeout: 15_000 });
		const timeoutTool = page.locator('#timeline details.tool[data-tool-state="timed_out"]').first();
		await expect(timeoutTool).toBeVisible();
		await expect(timeoutTool).toHaveJSProperty("open", true);
		await expect(timeoutTool.locator(".tool-state")).toHaveAttribute("data-state", "problem");
		await expect(timeoutTool.locator(".tool-state")).toHaveText("Timed out");

		// Session-scope #compose-model does NOT show cross-profile Connections rows.
		await page.locator("#compose-model").click();
		const sessionPicker = page.locator("#model-picker-popover");
		await expect(sessionPicker).toBeVisible();
		await expect(sessionPicker.locator(".model-picker-scope")).toHaveText("Model for this session");
		await expect(page.locator("#compose-model .compose-model-scope")).toHaveText("This session · OpenAI Responses");
		await expect(sessionPicker.locator('.model-picker-row[data-connection-id]')).toHaveCount(0);
		// #186: Session bound to Profile B does NOT inherit Profile A's star on "local-coder"
		await expect(sessionPicker.locator('.model-picker-row[data-model="local-coder"] .model-picker-star').first()).toHaveAttribute("aria-pressed", "false");
		await page.keyboard.press("Escape");
		await expect(sessionPicker).toBeHidden();

		// #186: Two unlinked history sessions on distinct endpoints sharing "local-coder" keep isolated favorites/recents!
		const unlinked1 = createSession({ cwd: project, homeDir: multiHome, surface: "graphical", sandbox: "host" });
		const unlinked1Cfg = { ...readSessionConfig(unlinked1.dir), api_base: "http://127.0.0.1:5901/v1", model: "local-coder" };
		delete unlinked1Cfg.connection_id;
		writeSessionConfig(unlinked1.dir, unlinked1Cfg);
		const unlinked2 = createSession({ cwd: project, homeDir: multiHome, surface: "graphical", sandbox: "host" });
		const unlinked2Cfg = { ...readSessionConfig(unlinked2.dir), api_base: "http://127.0.0.1:5902/v1", model: "local-coder" };
		delete unlinked2Cfg.connection_id;
		writeSessionConfig(unlinked2.dir, unlinked2Cfg);
		await page.evaluate(async (id) => {
			const res = await window.freehand.openSession(id);
			if (!res.ok) throw new Error(res.error);
		}, unlinked1.id);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		await page.locator("#compose-model").click();
		await expect(sessionPicker).toBeVisible();
		const u1Star = sessionPicker.locator('.model-picker-row[data-model="local-coder"] .model-picker-star').first();
		await expect(u1Star).toHaveAttribute("aria-pressed", "false");
		await u1Star.click();
		await expect(u1Star).toHaveAttribute("aria-pressed", "true");
		await page.keyboard.press("Escape");
		await expect(sessionPicker).toBeHidden();

		await page.evaluate(async (id) => {
			const res = await window.freehand.openSession(id);
			if (!res.ok) throw new Error(res.error);
		}, unlinked2.id);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		await page.locator("#compose-model").click();
		await expect(sessionPicker).toBeVisible();
		await expect(sessionPicker.locator('.model-picker-row[data-model="local-coder"] .model-picker-star').first()).toHaveAttribute("aria-pressed", "false");
		await page.keyboard.press("Escape");
		await expect(sessionPicker).toBeHidden();

		// Reopen the Profile B session so the rest of Scenario 2 tests Profile B session probe and advanced views
		await page.evaluate(async () => {
			const v = await window.freehand.view();
			if (!v.ok) throw new Error(v.error);
			const firstTab = v.data.tabs[0];
			if (firstTab) await window.freehand.openSession(firstTab.id);
		});
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

		// Session-scope probe in Settings probes Session B's bound endpoint even if Profile A is active default.
		await page.locator("#open-settings").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await page.locator("#settings-profile").selectOption("prof-a");
		await page.locator("#settings-profile-activate").click();
		await expect(page.locator("#settings-profile-activate")).toBeDisabled();
		const modelsReqsBeforeA = serverA.requests.filter((r) => r.url === "/v1/models").length;
		const modelsReqsBeforeB = serverB.requests.filter((r) => r.url === "/v1/models").length;
		await page.locator("#settings-scope").selectOption("session");
		await page.locator("#settings-test-connection").click();
		await expect(page.locator("#settings-probe-status")).toContainText("Connected · 1 model(s) discovered");
		assert.equal(serverB.requests.filter((r) => r.url === "/v1/models").length, modelsReqsBeforeB + 1);
		assert.equal(serverA.requests.filter((r) => r.url === "/v1/models").length, modelsReqsBeforeA);
		await page.locator("#settings-close").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();

		await page.locator("#compose-model").click();
		await sessionPicker.getByRole("button", { name: "Manage models…" }).click();
		await expect(page.locator("#settings-profile")).toHaveValue("prof-b");
		await expect(page.locator("#settings-model-list-wrap")).toBeVisible();
		assert.equal(JSON.parse(await readFile(join(multiHome, "config.json"), "utf8")).active_connection, "prof-a");
		await page.locator("#settings-close").click();

		// Advanced views, terminal drawer & right-hand context/cost readings remain reachable and functional.
		await expect(page.locator("#compose-context")).not.toBeEmpty();
		await expect(page.locator("#compose-cost")).toBeAttached();
		await page.locator("#toggle-meter").click();
		await expect(page.locator("#inspector")).toBeVisible();
		await page.locator("#toggle-meter").click();
		await expect(page.locator("#inspector")).toBeHidden();

		await page.locator("#view-review").click();
		await expect(page.locator("#turn-review")).toBeVisible();
		await page.locator("#view-files").click();
		await expect(page.locator("#project-files-panel")).toBeVisible();
		await page.locator("#view-more-button").click();
		await page.locator("#view-instructions").click();
		await expect(page.locator("#project-instructions-panel")).toBeVisible();
		await page.locator("#view-more-button").click();
		await page.locator("#view-git").click();
		await expect(page.locator("#git-workbench-panel")).toBeVisible();
		await page.locator("#view-terminal").click();
		await expect(page.locator("#human-terminal-panel")).toBeVisible();
		await page.locator('#human-terminal-panel button[aria-label="Hide terminal"]').click();
		await expect(page.locator("#human-terminal-panel")).toBeHidden();
		await page.locator("#view-chat").click();
		await expect(page.locator("#timeline")).toBeVisible();

		// Return to pre-session composer: draft survives selecting a fresh project folder via #compose-env, and /model opens picker without orphan session.
		const freshFolder = join(root, "fresh-folder");
		await mkdir(freshFolder, { recursive: true });
		const sessionsBeforeSlash = (await readdir(join(multiHome, "sessions"))).length;
		await page.locator("#clear-project").click();
		await expect(page.locator("#composer")).toHaveAttribute("data-mode", "pre-session");
		await page.locator("#prompt").fill("Draft survives folder pick");
		await page.locator("#compose-env").click();
		await expect(page.locator("#add-project-dialog")).toBeVisible();
		await page.locator("#add-project-path-input").fill(freshFolder);
		await page.locator('#add-project-local-form button[type="submit"]').click();
		await expect(page.locator("#add-project-dialog")).toBeHidden();
		await expect(page.locator("#composer")).toHaveAttribute("data-mode", "pre-session");
		await expect(page.locator("#compose-env")).toContainText("fresh-folder");
		await expect(page.locator("#prompt")).toHaveValue("Draft survives folder pick");

		await page.locator("#prompt").fill("/model");
		await page.locator("#prompt").press("Enter");
		await expect(startPicker).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(startPicker).toBeHidden();
		assert.equal((await readdir(join(multiHome, "sessions"))).length, sessionsBeforeSlash);

		await context.close();
	}

	assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
	assert.deepEqual(problems, [], `Unexpected page errors: ${problems.join("; ")}`);
	process.stdout.write("First-use UX, routing, draft probe, and tool disclosure Playwright regression passed.\n");
} finally {
	releaseSlowProbe?.();
	await browser?.close();
	await webServer?.close();
	for (const server of servers) await server.close();
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	if (prevOpenAi === undefined) delete process.env["OPENAI_API_KEY"];
	else process.env["OPENAI_API_KEY"] = prevOpenAi;
	await rm(root, { recursive: true, force: true });
}
