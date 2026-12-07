import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { readSessionConfig, readSettings } from "@freehandts/host";
import { startWebServer } from "../dist/web-server.js";

async function startLoopback(handler) {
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
		const record = { method: req.method, url: req.url, headers: { ...req.headers }, json };
		requests.push(record);
		await handler(record, res);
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

function sendChatReply(res, model, text) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(`data: ${JSON.stringify({ id: "cmpl_1", model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
	res.write(`data: ${JSON.stringify({ id: "cmpl_1", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 15, completion_tokens: 8 } })}\n\n`);
	res.end("data: [DONE]\n\n");
}

async function launchBrowser() {
	try {
		return await chromium.launch({ headless: true });
	} catch {
		return await chromium.launch({ channel: "chrome", headless: true });
	}
}

const root = await mkdtemp(join(tmpdir(), "freehand-wave2a-smoke-"));
const problems = [];
const consoleErrors = [];
const prevHome = process.env["FREEHANDTS_HOME"];
const prevOpenAi = process.env["OPENAI_API_KEY"];
delete process.env["OPENAI_API_KEY"];

const servers = [];
let browser;
let webServer;

try {
	browser = await launchBrowser();

	// =========================================================================
	// Scenario 1: Blank first-use path hides saved-list card before first save
	// and preserves typed draft across setup.
	// =========================================================================
	const blankHome = join(root, "blank-home");
	await mkdir(blankHome, { recursive: true });
	const blankSrv = await startLoopback((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "blank-m1" }] }));
			return;
		}
		sendChatReply(res, req.json.model, "Blank reply.");
	});
	servers.push(blankSrv);

	process.env["FREEHANDTS_HOME"] = blankHome;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1" });
	{
		const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
		const page = await context.newPage();
		page.on("pageerror", (error) => problems.push(`blank pageerror: ${error.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`blank console: ${msg.text()}`);
		});

		await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		await page.locator("#start-prompt").fill("Keep this first-run draft");
		await page.locator("#start-model").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		// Must NOT expose saved-model-list card on empty first-use path!
		await expect(page.locator("#settings-model-list-wrap")).toBeHidden();
		await page.locator("#settings-provider").selectOption("openai-chat");
		await page.locator("#settings-endpoint").fill(blankSrv.url);
		await page.locator("#settings-auth").selectOption("none");
		await page.locator("#settings-model").fill("blank-m1");
		await page.locator("#settings-save").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#start-prompt")).toHaveValue("Keep this first-run draft");
		// After saving, reopening Settings DOES show the saved-model-list card.
		await page.locator("#open-settings").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await expect(page.locator("#settings-model-list-wrap")).toBeVisible();
		await page.locator("#settings-close").click();
		await expect(page.locator("#start-prompt")).toHaveValue("Keep this first-run draft");
		await context.close();
	}
	await webServer.close();
	webServer = undefined;

	// =========================================================================
	// Scenario 2: #113 Saved Model Lists (2 profiles sharing "shared-m",
	// zero discovery requests, Settings discover/tick/add/save/reset, draft survival)
	// =========================================================================
	const savedHome = join(root, "saved-home");
	const project = join(root, "proj");
	await mkdir(savedHome, { recursive: true });
	await mkdir(project, { recursive: true });

	const serverA = await startLoopback((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "shared-m" }, { id: "live-a1" }, { id: "live-a2" }] }));
			return;
		}
		sendChatReply(res, req.json.model, `A reply (${req.json.model})`);
	});
	const serverB = await startLoopback((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "shared-m" }, { id: "live-b1" }] }));
			return;
		}
		sendChatReply(res, req.json.model, `B reply (${req.json.model})`);
	});
	servers.push(serverA, serverB);

	await writeFile(join(savedHome, "config.json"), JSON.stringify({
		provider: "openai-chat",
		api_base: serverA.url,
		auth: "none",
		model: "shared-m",
		reasoning_effort: "high",
		sandbox: "host",
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Endpoint A",
				config: { provider: "openai-chat", api_base: serverA.url, auth: "none", model: "shared-m", reasoning_effort: "high" },
				models: ["shared-m", "a-only"],
			},
			"prof-b": {
				name: "Endpoint B",
				config: { provider: "openai-chat", api_base: serverB.url, auth: "none", model: "shared-m", reasoning_effort: "high" },
				models: ["shared-m", "b-only"],
			},
		},
	}));

	process.env["FREEHANDTS_HOME"] = savedHome;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project });
	{
		const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
		const page = await context.newPage();
		page.on("pageerror", (error) => problems.push(`saved pageerror: ${error.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`saved console: ${msg.text()}`);
		});

		await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		await page.locator("#start-prompt").fill("Draft survives list edits");

		// Open start picker -> exact prof-a saved models, ZERO /v1/models discovery calls!
		await page.locator("#start-model").click();
		const startPopover = page.locator("#start-model-popover");
		await expect(startPopover).toBeVisible();
		await expect.poll(async () =>
			await startPopover.locator('.model-picker-row:not([data-connection-id]) .model-picker-label').allTextContents(),
		).toEqual(["shared-m", "a-only"]);
		assert.equal(serverA.requests.filter((r) => r.url === "/v1/models").length, 0);
		assert.equal(serverB.requests.filter((r) => r.url === "/v1/models").length, 0);

		// Switch to prof-b -> draft survives -> start picker shows prof-b exact saved list, still ZERO discovery!
		await startPopover.locator('.model-picker-row[data-connection-id="prof-b"] .model-picker-choose').click();
		await expect(startPopover).toBeHidden();
		await expect(page.locator("#start-prompt")).toHaveValue("Draft survives list edits");
		await page.locator("#start-model").click();
		await expect(startPopover).toBeVisible();
		await expect.poll(async () =>
			await startPopover.locator('.model-picker-row:not([data-connection-id]) .model-picker-label').allTextContents(),
		).toEqual(["shared-m", "b-only"]);
		assert.equal(serverA.requests.filter((r) => r.url === "/v1/models").length, 0);
		assert.equal(serverB.requests.filter((r) => r.url === "/v1/models").length, 0);
		// Switch back to prof-a
		await startPopover.locator('.model-picker-row[data-connection-id="prof-a"] .model-picker-choose').click();
		await expect(startPopover).toBeHidden();

		// Open Settings -> Models: zero automatic probes on open!
		await page.locator("#open-settings").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await expect(page.locator("#settings-model-list-status")).toContainText("Saved list: 2 models");
		assert.equal(serverA.requests.filter((r) => r.url === "/v1/models").length, 0);

		// Explicit Test connection discovers live models (unticked by default while default/saved stay ticked)
		await page.locator("#settings-test-connection").click();
		await expect(page.locator("#settings-probe-status")).toContainText("Connected · 3 model(s) discovered");
		assert.equal(serverA.requests.filter((r) => r.url === "/v1/models").length, 1);

		const checklistRows = await page.locator("#settings-model-list-checklist .settings-model-checklist-row").evaluateAll((els) =>
			els.map((el) => [
				el.querySelector(".settings-model-checklist-name")?.textContent,
				el.querySelector("input")?.checked,
			]),
		);
		assert.deepEqual(checklistRows, [
			["shared-m", true],
			["a-only", true],
			["live-a1", false],
			["live-a2", false],
		]);

		// Tick live-a2, manually add custom model ID "hand-custom-1", and save
		await page.locator('#settings-model-list-checklist input[data-model-name="live-a2"]').click();
		await page.locator("#settings-model-list-add-input").fill("hand-custom-1");
		await page.locator("#settings-model-list-add-btn").click();
		await expect(page.locator('#settings-model-list-checklist input[data-model-name="hand-custom-1"]')).toBeChecked();
		await page.locator("#settings-model-list-save").click();
		await expect(page.locator("#settings-model-list-status")).toContainText("Saved list: 4 models");

		const savedDisk = readSettings(savedHome);
		assert.deepEqual(savedDisk.connections["prof-a"].models, ["shared-m", "a-only", "live-a2", "hand-custom-1"]);
		assert.equal("models" in savedDisk, false);

		await page.locator("#settings-close").click();
		await expect(page.locator("#settings-dialog")).toBeHidden();
		await expect(page.locator("#start-prompt")).toHaveValue("Draft survives list edits");

		// Start a conversation (uses prof-a) and open session picker -> exact 4 saved models, 0 additional /v1/models!
		await page.locator("#start-prompt").press("Enter");
		await expect(page.locator("#timeline .message.assistant")).toContainText("A reply (shared-m)", { timeout: 15_000 });
		await expect(page.locator("#phase")).toHaveText("Ready");

		const probeCountBeforeSessionPicker = serverA.requests.filter((r) => r.url === "/v1/models").length;
		await page.locator("#compose-model").click();
		const sessionPopover = page.locator("#model-picker-popover");
		await expect(sessionPopover).toBeVisible();
		await expect.poll(async () =>
			await sessionPopover.locator(".model-picker-row .model-picker-label").allTextContents(),
		).toEqual(["shared-m", "a-only", "live-a2", "hand-custom-1"]);
		assert.equal(
			serverA.requests.filter((r) => r.url === "/v1/models").length,
			probeCountBeforeSessionPicker,
			"Session picker with saved list must make 0 discovery requests",
		);
		await page.keyboard.press("Escape");
		await expect(sessionPopover).toBeHidden();

		// Reset via "Use the service's list" -> restores live discovery in session picker!
		await page.locator("#open-settings").click();
		await expect(page.locator("#settings-dialog")).toBeVisible();
		await page.locator("#settings-scope").selectOption("defaults");
		await page.locator("#settings-profile").selectOption("prof-a");
		await expect(page.locator("#settings-model-list-reset")).toBeEnabled();
		await page.locator("#settings-model-list-reset").click();
		await expect(page.locator("#settings-model-list-status")).toContainText("No saved list");
		assert.equal("models" in readSettings(savedHome).connections["prof-a"], false);
		await page.locator("#settings-close").click();

		await page.locator("#compose-model").click();
		await expect(sessionPopover).toBeVisible();
		await expect.poll(async () =>
			await sessionPopover.locator(".model-picker-row .model-picker-label").allTextContents(),
		).toEqual(["shared-m", "live-a1", "live-a2"]);
		assert.equal(
			serverA.requests.filter((r) => r.url === "/v1/models").length,
			probeCountBeforeSessionPicker + 1,
			"After reset, session picker must discover live models from service",
		);

		await context.close();
	}
	await webServer.close();
	webServer = undefined;

	// =========================================================================
	// Scenario 3: #184-ui Per-Service Effort Picker UI, Fitting Notice,
	// Off/On Toggle, Fixed-Effort Model, and Fallback Default Efforts
	// =========================================================================
	const effortHome = join(root, "effort-home");
	await mkdir(effortHome, { recursive: true });
	const effortSrv = await startLoopback((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "gpt-sol" }, { id: "gpt-luna" }, { id: "gpt-fixed" }, { id: "gpt-other" }] }));
			return;
		}
		sendChatReply(res, req.json.model, `Effort ack (${req.json.model})`);
	});
	servers.push(effortSrv);

	await writeFile(join(effortHome, "models.json"), JSON.stringify({
		fetched: Date.now() / 1000,
		models: {},
		efforts: {
			"127.0.0.1": {
				"gpt-sol": "low high max",
				"gpt-luna": "none high",
				"gpt-fixed": "",
			},
		},
	}));
	await writeFile(join(effortHome, "config.json"), JSON.stringify({
		provider: "openai-chat",
		api_base: effortSrv.url,
		auth: "none",
		model: "gpt-other",
		reasoning_effort: "medium",
		sandbox: "host",
		active_connection: "current",
		connections: {
			current: {
				name: "Effort Test",
				config: { provider: "openai-chat", api_base: effortSrv.url, auth: "none", model: "gpt-other", reasoning_effort: "medium" },
				models: ["gpt-other", "gpt-sol", "gpt-luna", "gpt-fixed"],
			},
		},
	}));

	process.env["FREEHANDTS_HOME"] = effortHome;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project });
	{
		const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
		const page = await context.newPage();
		page.on("pageerror", (error) => problems.push(`effort pageerror: ${error.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`effort console: ${msg.text()}`);
		});

		await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

		// Start a session on gpt-other (medium)
		await page.locator("#start-prompt").fill("Start effort session");
		await page.locator("#start-prompt").press("Enter");
		await expect(page.locator("#timeline .message.assistant")).toContainText("Effort ack (gpt-other)", { timeout: 15_000 });
		await expect(page.locator("#phase")).toHaveText("Ready");

		const pop = page.locator("#model-picker-popover");
		const pickModel = async (model) => {
			await page.locator("#compose-model").click();
			await expect(pop).toBeVisible();
			await pop.locator(`.model-picker-row[data-model="${model}"] .model-picker-choose`).click();
			await expect(pop).toBeHidden();
		};
		const offeredLabels = async () => {
			await page.locator("#compose-model").click();
			await expect(pop).toBeVisible();
			const pills = await pop.locator(".model-effort-pill").allTextContents();
			const fixedText = await pop.locator(".model-picker-efforts").textContent();
			await page.keyboard.press("Escape");
			await expect(pop).toBeHidden();
			return { pills, fixedText: fixedText ?? "" };
		};

		// 1. Switch gpt-other (Medium) -> gpt-sol (Low, High, Max): fits Medium -> High and shows notice!
		await pickModel("gpt-sol");
		await expect(page.locator("#notice")).toBeVisible();
		await expect(page.locator("#notice")).toContainText("Reasoning effort Medium → High (gpt-sol takes Low, High, Max)");
		await expect(page.locator("#compose-model .compose-model-effort")).toHaveText("High");
		assert.deepEqual((await offeredLabels()).pills, ["Low", "High", "Max"]);

		// 2. Switch -> gpt-luna (Off, On): shows ["Off", "On"], chip shows "On"; clicking Off stores "none"!
		await pickModel("gpt-luna");
		await expect(page.locator("#compose-model .compose-model-effort")).toHaveText("On");
		assert.deepEqual((await offeredLabels()).pills, ["Off", "On"]);

		await page.locator("#compose-model").click();
		await expect(pop).toBeVisible();
		await pop.locator('.model-effort-pill[data-effort="none"]').click();
		await expect(page.locator("#compose-model .compose-model-effort")).toHaveText("Off");
		await page.keyboard.press("Escape");
		await expect(pop).toBeHidden();

		// Verify persisted "none" on disk for this session
		const rawSavedCfg = JSON.parse(await readFile(join(effortHome, "config.json"), "utf8"));
		assert.equal(rawSavedCfg.reasoning_effort, "none");

		// 3. Switch -> gpt-fixed (fixed by model): 0 pills, "Set by the model", no effort span on trigger!
		await pickModel("gpt-fixed");
		await expect(page.locator("#compose-model .compose-model-effort")).toHaveCount(0);
		const fixedState = await offeredLabels();
		assert.deepEqual(fixedState.pills, []);
		assert.match(fixedState.fixedText, /Set by the model/);

		// 4. Switch -> gpt-other (unknown -> default 5 levels): fits none -> Low!
		await pickModel("gpt-other");
		assert.deepEqual((await offeredLabels()).pills, ["Low", "Medium", "High", "Extra high", "Max"]);
		await expect(page.locator("#compose-model .compose-model-effort")).toHaveText("Low");
		assert.equal(effortSrv.requests.filter((r) => r.url === "/v1/models").length, 0, "Saved list must make 0 /v1/models calls");

		await context.close();
	}

	assert.deepEqual(problems, [], `Unexpected page errors: ${problems.join("; ")}`);
	assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
	console.log("Wave 2A saved model lists and per-service effort picker Playwright smoke passed.");
} finally {
	await browser?.close();
	await webServer?.close();
	for (const srv of servers) await srv.close();
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	if (prevOpenAi === undefined) delete process.env["OPENAI_API_KEY"];
	else process.env["OPENAI_API_KEY"] = prevOpenAi;
	await rm(root, { recursive: true, force: true });
}
