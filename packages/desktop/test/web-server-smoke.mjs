import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { startWebServer } from "../dist/web-server.js";

const repoDir = fileURLToPath(new URL("../../..", import.meta.url));
const cliBin = join(repoDir, "packages", "cli", "dist", "bin.js");

function rawHttp(port, method, path, headers = {}, body = "") {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		});
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

const root = await mkdtemp(join(tmpdir(), "freehand-web-smoke-"));
const home = join(root, "home");
const project = join(root, "demo-project");
const model = "gpt-6.1-sol";
const problems = [];
const consoleErrors = [];
let holdSecondTurn = null;
let turnCount = 0;

const fakeApi = createServer(async (req, res) => {
	try {
		if (req.url === "/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: model }] }));
			return;
		}
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.deepEqual(body.tools.map((t) => t.name), ["bash"]);
		turnCount += 1;
		const lastUser = [...(body.input ?? [])].reverse().find((item) => item.role === "user");
		const isSlow = JSON.stringify(lastUser ?? "").includes("SLOW_TURN");
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (isSlow) {
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Working on slow turn... " })}\n\n`);
			await new Promise((resolveHold) => {
				holdSecondTurn = resolveHold;
			});
			res.write(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Slow turn finished cleanly." }] }],
					usage: { input_tokens: 18, output_tokens: 12 },
				},
			})}\n\n`);
			res.end();
			return;
		}
		const text = "Web mode ready. Inspect [Preview page](page.html) right here.";
		res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text })}\n\n`);
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
				usage: { input_tokens: 15, output_tokens: 18 },
			},
		})}\n\n`);
		res.end();
	} catch (error) {
		problems.push(error);
		if (!res.headersSent) res.writeHead(500);
		res.end();
	}
});

let webServer;
let browser;
const prevHome = process.env["FREEHANDTS_HOME"];

try {
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	await Promise.all([
		writeFile(
			join(project, "page.html"),
			"<!doctype html><html><head><link rel='stylesheet' href='page-style.css'></head><body><script>try{window.parent.__htmlExecuted = true;}catch{}</script><h1 id='title'>Web Preview</h1><p id='js-badge'>pending</p><script src='page-script.js'></script></body></html>",
		),
		writeFile(join(project, "page-style.css"), "#title { color: rgb(18, 52, 86); }\n"),
		writeFile(join(project, "page-script.js"), "document.getElementById('js-badge').textContent = 'relative-js-loaded';\n"),
	]);
	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${fakeApi.address().port}`,
		auth: "none",
		sandbox: process.platform === "darwin" ? "native" : "host",
		progress_updates: false,
	}));

	process.env["FREEHANDTS_HOME"] = home;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project });

	// 1. Security checks: unauthenticated requests, bad Host, cross-origin CSRF
	assert.equal((await rawHttp(webServer.port, "GET", "/")).status, 401);
	assert.equal((await rawHttp(webServer.port, "GET", "/web-bridge.js")).status, 401);
	assert.equal((await rawHttp(webServer.port, "GET", "/api/events")).status, 401);
	assert.equal((await rawHttp(webServer.port, "POST", "/api/rpc/freehand%3Aview", { "Content-Type": "application/json" }, "{}")).status, 401);
	assert.equal((await rawHttp(webServer.port, "GET", "/", { Host: "evil.example:80" })).status, 403);
	assert.equal(
		(await rawHttp(
			webServer.port,
			"POST",
			"/api/rpc/freehand%3Aview",
			{
				Authorization: `Bearer ${webServer.token}`,
				Origin: "https://evil.example",
				"Content-Type": "application/json",
			},
			"{}",
		)).status,
		403,
	);

	// 2. Real Chromium browser test
	try {
		browser = await chromium.launch({ headless: true });
	} catch {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	}
	const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
	const page = await context.newPage();
	page.on("pageerror", (error) => problems.push(error));
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});

	await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	assert.ok(!page.url().includes("token="), `Expected token stripped from URL, got ${page.url()}`);
	assert.equal(await page.evaluate(() => document.documentElement.dataset.freehandClient), "web");

	// Start a session in demo-project
	await expect(page.locator("#project-name")).toHaveText("demo-project");
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();

	// Verify identical top view bar: Chat | Changes | Files | More
	await expect(page.locator("#view-chat")).toHaveText("Chat");
	await expect(page.locator("#view-review")).toContainText("Changes");
	await expect(page.locator("#view-files")).toContainText("Files");
	await expect(page.locator("#view-more-button")).toContainText("More");

	// Verify bare '/' shows the exact 8 unified core commands
	await page.locator("#prompt").fill("/");
	const slashPopup = page.locator("#composer-popup");
	await expect(slashPopup).toBeVisible();
	const cmdTexts = await slashPopup.locator(".composer-popup-key").allTextContents();
	assert.deepEqual(cmdTexts.slice(0, 8), ["/new", "/resume", "/model", "/diff", "/files", "/rewind", "/tools", "/settings"]);
	await page.keyboard.press("Escape");

	// Run streaming turn 1 and inspect HTML relative-asset preview inside browser
	await page.locator("#prompt").fill("Hello from browser web mode");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Web mode ready.");
	await expect(page.locator("#phase")).toHaveText("Ready");

	await page.locator('.assistant .message-text button[data-artifact-path="page.html"]').click();
	const inspector = page.locator("#preview-inspector");
	await expect(inspector).toBeVisible();
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	const htmlFrame = inspector.locator("iframe.preview-html-frame");
	await expect(htmlFrame).toBeVisible();
	const htmlInner = inspector.frameLocator("iframe.preview-html-frame");
	await expect(htmlInner.locator("#js-badge")).toHaveText("relative-js-loaded");
	assert.equal(await htmlInner.locator("#title").evaluate((el) => getComputedStyle(el).color), "rgb(18, 52, 86)");
	assert.equal(await page.evaluate(() => Boolean(window.__htmlExecuted)), false);
	await page.locator("#preview-close").click();

	// Test Settings Test connection button & bilingual zh-CN <-> en live switch in browser
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	await page.locator("#settings-test-connection").click();
	await expect(page.locator("#settings-probe-status")).toContainText("Connected · 1 model(s) discovered");
	await page.locator("#ui-language").selectOption("zh-CN");
	await expect(page.locator("#settings-title")).toHaveText("设置");
	await expect(page.locator("#view-chat")).toHaveText("对话");
	await expect(page.locator("#phase")).toHaveText("就绪");
	await page.locator("#ui-language").selectOption("en");
	await expect(page.locator("#settings-title")).toHaveText("Settings");
	await expect(page.locator("#view-chat")).toHaveText("Chat");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await page.locator("#settings-close").click();

	// Test queued follow-ups + non-destructive Alt+ArrowUp edit during active turn
	await page.locator("#prompt").fill("SLOW_TURN please");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text").last()).toContainText("Working on slow turn...");
	await page.locator("#prompt").fill("Queued check in web mode");
	await page.locator("#prompt").press("Control+Enter");
	await expect(page.locator(".turn-queue-badge", { hasText: "Next turn" })).toBeVisible();
	await expect(page.locator(".turn-queue")).toContainText("Queued check in web mode");
	await page.locator("#prompt").fill("Unsent browser draft");
	await page.locator("#prompt").press("Alt+ArrowUp");
	await expect(page.locator("#prompt")).toHaveValue("Queued check in web mode");
	await page.locator("#prompt").press("Escape");
	await expect(page.locator("#prompt")).toHaveValue("Unsent browser draft");
	await page.locator("#prompt").fill("");
	// Release slow turn and wait for queued item to settle
	holdSecondTurn?.();
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// Test live interactive PTY terminal drawer in browser via More -> Terminal
	await page.locator("#view-more-button").click();
	await page.locator("#view-terminal").click();
	const termDrawer = page.locator("#human-terminal-panel");
	await expect(termDrawer).toBeVisible();
	await expect(termDrawer.locator(".xterm-screen")).toBeVisible({ timeout: 10_000 });
	await page.waitForTimeout(400);
	await termDrawer.locator(".xterm-helper-textarea").focus();
	await page.keyboard.type("echo WEB_PTY_ALIVE\r");
	await expect.poll(async () => {
		return await termDrawer.locator(".xterm-rows").innerText();
	}, { timeout: 10_000 }).toContain("WEB_PTY_ALIVE");
	await termDrawer.locator('button[aria-label="Hide terminal"]').click();
	await expect(termDrawer).toBeHidden();

	await context.close();
	await browser.close();
	browser = undefined;

	// 3. Test real CLI `fht web --port 0 --no-open` launch & clean SIGTERM shutdown
	await new Promise((resolveCli, rejectCli) => {
		const child = spawn(process.execPath, [cliBin, "web", "--port", "0", "--no-open", project], {
			env: { ...process.env, FREEHANDTS_HOME: home },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let signaled = false;
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			rejectCli(new Error(`CLI fht web timed out.\nstdout=${stdout}\nstderr=${stderr}`));
		}, 15_000);
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
			if (!signaled && stdout.includes("Open: http://127.0.0.1:") && stdout.includes("/?token=")) {
				signaled = true;
				child.kill("SIGTERM");
			}
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			try {
				assert.equal(code, 0, `Expected clean exit 0 from fht web, got ${code}. stderr=${stderr}`);
				assert.match(stdout, /FreeHandTS Web running at http:\/\/127\.0\.0\.1:\d+/);
				assert.match(stdout, /Open: http:\/\/127\.0\.0\.1:\d+\/\?token=/);
				resolveCli();
			} catch (err) {
				rejectCli(err);
			}
		});
	});

	assert.deepEqual(consoleErrors, [], `Unexpected browser console errors: ${consoleErrors.join("; ")}`);
	assert.deepEqual(problems, []);
	process.stdout.write("Web server (fht web) real Chromium browser smoke passed.\n");
} finally {
	if (holdSecondTurn) holdSecondTurn();
	await browser?.close();
	await webServer?.close();
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	fakeApi.closeAllConnections();
	await new Promise((done) => fakeApi.close(done));
	await rm(root, { recursive: true, force: true });
}
