import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { createSession } from "@freehandts/host";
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

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n", "ascii");

const root = await mkdtemp(join(tmpdir(), "freehand-web-smoke-"));
const home = join(root, "home");
const project = join(root, "demo-project");
const project2 = join(root, "demo-project-2");
const fakeBinDir = join(root, "fake-bin");
const editorArgsLog = join(root, "editor-args.jsonl");
const codexCountFile = join(root, "codex-count.txt");
const model = "gpt-6.1-sol";
const problems = [];
const consoleErrors = [];
let allowExpectedSseDropError = false;
let holdSecondTurn = null;
let holdSseDropTurn = null;
let turnCount = 0;
const concurrentWaiters = new Map();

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
		const lastUserText = JSON.stringify(lastUser ?? "");
		const isSlow = lastUserText.includes("SLOW_TURN");
		const isSseDrop = lastUserText.includes("SSE_DROP_TURN");
		const winTagMatch = /WIN_TAG_([A-Z0-9_]+)/.exec(lastUserText);
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (isSseDrop) {
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Before SSE drop... " })}\n\n`);
			await new Promise((resolveHold) => {
				holdSseDropTurn = resolveHold;
			});
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "After SSE drop recovered cleanly." })}\n\n`);
			res.write(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Before SSE drop... After SSE drop recovered cleanly." }] }],
					usage: { input_tokens: 21, output_tokens: 16 },
				},
			})}\n\n`);
			res.end();
			return;
		}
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
		if (winTagMatch) {
			const tag = winTagMatch[1];
			// Hold concurrent A/B turns briefly until both arrive if requested.
			if (tag === "CONCURRENT_A" || tag === "CONCURRENT_B") {
				await new Promise((resolveTag) => {
					concurrentWaiters.set(tag, resolveTag);
					if (concurrentWaiters.has("CONCURRENT_A") && concurrentWaiters.has("CONCURRENT_B")) {
						for (const done of concurrentWaiters.values()) done();
						concurrentWaiters.clear();
					}
				});
			}
			const reply = `Reply for WIN_TAG_${tag}`;
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: reply })}\n\n`);
			res.write(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }],
					usage: { input_tokens: 12, output_tokens: 10 },
				},
			})}\n\n`);
			res.end();
			return;
		}
		const text = "Web mode ready. Inspect [Preview page](page.html), [Line link](page.html:2), [Doc PDF](doc.pdf) and ![Chart](chart.png) right here.";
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
const prevPath = process.env["PATH"];

try {
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	await mkdir(project2, { recursive: true });
	await mkdir(fakeBinDir, { recursive: true });
	const fakeCodex = join(fakeBinDir, "codex");
	await writeFile(
		fakeCodex,
		`#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";
const countFile = ${JSON.stringify(codexCountFile)};
appendFileSync(countFile, "1\\n");
const callNum = existsSync(countFile) ? readFileSync(countFile, "utf8").trim().split("\\n").length : 1;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
	} else if (msg.method === "account/read") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { email: "alice@example.com", planType: "plus" } } }) + "\\n");
	} else if (msg.method === "account/rateLimits/read") {
		const usedPrimary = callNum > 1 ? 25 : 10;
		process.stdout.write(JSON.stringify({
			id: msg.id,
			result: {
				rateLimitsByLimitId: {
					codex: {
						planType: "plus",
						primary: { usedPercent: usedPrimary, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
						secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 345600 },
					},
				},
			},
		}) + "\\n");
	}
});
`,
	);
	await chmod(fakeCodex, 0o755);
	for (const ed of ["code", "cursor", "windsurf", "zed"]) {
		const edPath = join(fakeBinDir, ed);
		await writeFile(
			edPath,
			`#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(editorArgsLog)}, JSON.stringify({ editor: ${JSON.stringify(ed)}, args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
`,
		);
		await chmod(edPath, 0o755);
	}

	await Promise.all([
		writeFile(
			join(project, "page.html"),
			"<!doctype html><html><head><link rel='stylesheet' href='page-style.css'></head><body><script>try{window.parent.__htmlExecuted = true;}catch{}</script><h1 id='title'>Web Preview</h1><p id='js-badge'>pending</p><script src='page-script.js'></script></body></html>",
		),
		writeFile(join(project, "page-style.css"), "#title { color: rgb(18, 52, 86); }\n"),
		writeFile(join(project, "page-script.js"), "document.getElementById('js-badge').textContent = 'relative-js-loaded';\n"),
		writeFile(join(project, "chart.png"), TINY_PNG),
		writeFile(join(project, "doc.pdf"), TINY_PDF),
		writeFile(join(project, 'quoted"name.ts'), "export const quoted = true;\n"),
		writeFile(join(project, "中文.ts"), "export const unicode = true;\n"),
		writeFile(
			join(home, "auth.json"),
			JSON.stringify({
				active: "acct-smoke",
				accounts: {
					"acct-smoke": {
						client_id: "app_smoke",
						access_token: "fake-access",
						refresh_token: "fake-refresh",
						plan_usage: true,
						expires_at: Math.floor(Date.now() / 1000) + 3600,
					},
				},
				api_keys: {},
			}),
		),
	]);
	execFileSync("git", ["init", "-q"], { cwd: project });
	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${fakeApi.address().port}`,
		auth: "none",
		sandbox: process.platform === "darwin" ? "native" : "host",
		progress_updates: false,
	}));

	process.env["FREEHANDTS_HOME"] = home;
	process.env["PATH"] = `${fakeBinDir}:${prevPath ?? ""}`;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project });

	// 1. Security checks: fragment launchUrl, no query token / no master cookies, bad Host, cross-origin CSRF
	assert.match(webServer.launchUrl, /^http:\/\/127\.0\.0\.1:\d+\/#token=/);
	const shellResp = await rawHttp(webServer.port, "GET", "/");
	assert.equal(shellResp.status, 200);
	assert.equal(shellResp.headers["set-cookie"], undefined, "Shell HTML must never set auth cookie");
	const queryTokResp = await rawHttp(webServer.port, "GET", `/?token=${encodeURIComponent(webServer.token)}&newWindow=1`);
	assert.equal(queryTokResp.status, 400);
	assert.equal(queryTokResp.headers["set-cookie"], undefined);
	assert.equal(
		(await rawHttp(webServer.port, "POST", "/api/rpc/freehand%3Aview", {
			Cookie: `freehand_web_token=${webServer.token}`,
			"Content-Type": "application/json",
		}, "{}")).status,
		401,
	);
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
	const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, acceptDownloads: true });
	const page = await context.newPage();
	page.on("pageerror", (error) => problems.push(error));
	page.on("console", (msg) => {
		if (msg.type() === "error") {
			if (allowExpectedSseDropError && msg.text().includes("ERR_INCOMPLETE_CHUNKED_ENCODING")) return;
			consoleErrors.push(msg.text());
		}
	});

	await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	assert.ok(!page.url().includes("token="), `Expected token stripped from URL, got ${page.url()}`);
	assert.equal(await page.evaluate(() => document.documentElement.dataset.freehandClient), "web");
	const tokenStorageAudit = await page.evaluate(() => ({
		session: window.sessionStorage.getItem("freehand_web_auth_token"),
		localKeys: Object.keys(window.localStorage).filter((k) => k.includes("token")),
		cookies: document.cookie,
	}));
	assert.equal(tokenStorageAudit.session, webServer.token);
	assert.deepEqual(tokenStorageAudit.localKeys, []);
	assert.equal(tokenStorageAudit.cookies, "");

	// Sidebar shows ChatGPT plan quota from Codex CLI with source & account
	const sidebarLimits = page.locator("#sidebar-plan-limits");
	await expect(sidebarLimits).toBeVisible({ timeout: 10_000 });
	await expect(sidebarLimits).toContainText("90% left");
	await sidebarLimits.locator("summary").click();
	await expect(sidebarLimits).toContainText("Codex CLI");
	await expect(sidebarLimits).toContainText("alice@example.com");
	await expect(sidebarLimits).toContainText("5h limit");
	await expect(sidebarLimits).toContainText("Weekly limit");

	// Start a session in demo-project
	await expect(page.locator("#project-name")).toHaveText("demo-project");
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();

	// Verify identical top view bar: Chat | Changes | Files | More
	await expect(page.locator("#view-chat")).toHaveText("Chat");
	await expect(page.locator("#view-review")).toContainText("Changes");
	await expect(page.locator("#view-files")).toContainText("Files");
	await expect(page.locator("#view-more-button")).toContainText("Tools");

	// Verify bare '/' shows the exact 8 unified core commands
	await page.locator("#prompt").fill("/");
	const slashPopup = page.locator("#composer-popup");
	await expect(slashPopup).toBeVisible();
	const cmdTexts = await slashPopup.locator(".composer-popup-key").allTextContents();
	assert.deepEqual(cmdTexts.slice(0, 8), ["/new", "/resume", "/model", "/diff", "/files", "/rewind", "/tools", "/settings"]);
	await page.keyboard.press("Escape");

	// #171: Verify @ file completion returns unescaped quoted"name.ts and 中文.ts in real Chromium
	await page.locator("#prompt").focus();
	await page.locator("#prompt").fill('@quoted"');
	await expect(slashPopup).toBeVisible({ timeout: 10_000 });
	await expect(slashPopup.locator(".composer-popup-key").first()).toHaveText('quoted"name.ts');
	await page.locator("#prompt").fill("@中文");
	await expect(slashPopup).toBeVisible({ timeout: 10_000 });
	await expect(slashPopup.locator(".composer-popup-key").first()).toHaveText("中文.ts");
	await page.keyboard.press("Escape");
	await page.locator("#prompt").fill("");

	// Run streaming turn 1 and inspect HTML relative-asset preview inside browser
	await page.locator("#prompt").fill("Hello from browser web mode");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Web mode ready.", { timeout: 15_000 });
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Verify scoped ticketed inline image & PDF preview in real Chromium (never master token in URL)
	const inlineImg = page.locator('.assistant .message-text img.markdown-inline-image[alt="Chart"]');
	await expect(inlineImg).toBeVisible({ timeout: 10_000 });
	const inlineImgInfo = await inlineImg.evaluate((el) => ({
		ok: el.complete && el.naturalWidth > 0,
		src: el.getAttribute("src") || "",
	}));
	assert.equal(inlineImgInfo.ok, true);
	assert.match(inlineImgInfo.src, /^\/api\/artifact-image\?.*ticket=/);
	assert.ok(!inlineImgInfo.src.includes(webServer.token));

	await page.locator('.assistant .message-text button[data-artifact-path="doc.pdf"]').click();
	const inspector = page.locator("#preview-inspector");
	await expect(inspector).toBeVisible();
	const pdfFrame = inspector.locator("iframe.preview-pdf");
	await expect(pdfFrame).toBeVisible();
	const pdfSrc = await pdfFrame.getAttribute("src");
	assert.match(pdfSrc ?? "", /^\/api\/artifact-pdf\?.*ticket=/);
	assert.ok(!(pdfSrc ?? "").includes(webServer.token));
	await page.locator("#preview-close").click();

	await page.locator('.assistant .message-text button[data-artifact-path="page.html"][data-artifact-line="2"]').click();
	await expect(inspector).toBeVisible();
	await expect(inspector.locator('[data-preview-action="open-editor"]')).toContainText(":2");
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	const htmlFrame = inspector.locator("iframe.preview-html-frame");
	await expect(htmlFrame).toBeVisible();
	const htmlInner = inspector.frameLocator("iframe.preview-html-frame");
	await expect(htmlInner.locator("#js-badge")).toHaveText("relative-js-loaded");
	assert.equal(await htmlInner.locator("#title").evaluate((el) => getComputedStyle(el).color), "rgb(18, 52, 86)");
	assert.equal(await page.evaluate(() => Boolean(window.__htmlExecuted)), false);

	// Test Settings: Test connection, External Editor choice, Plan limits + Refresh, bilingual zh-CN <-> en
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	await page.locator("#preferred-editor").selectOption("cursor");
	await page.locator('#settings-nav [data-settings-section="settings-workspace-data"]').click();
	await expect(page.locator("#wd-plan-limits")).toContainText("Codex CLI", { timeout: 10_000 });
	await expect(page.locator("#wd-plan-limits")).toContainText("alice@example.com");
	await expect(page.locator("#wd-plan-limits")).toContainText("90% left");
	await page.locator("#wd-limits-refresh").click();
	await expect(page.locator("#wd-plan-limits")).toContainText("75% left", { timeout: 10_000 });
	await page.locator('#settings-nav [data-settings-section="settings-controls"]').click();
	await page.locator("#settings-test-connection").click();
	await expect(page.locator("#settings-probe-status")).toContainText("Connected · 1 model(s) discovered");
	await page.locator('#settings-nav [data-settings-section="settings-sec-general"]').click();
	await page.locator("#ui-language").selectOption("zh-CN");
	await expect(page.locator("#settings-title")).toHaveText("设置");
	await expect(page.locator('label[for="preferred-editor"]')).toHaveText("外部编辑器");
	await expect(page.locator("#view-chat")).toHaveText("对话");
	await expect(page.locator("#compose-model .compose-model-scope")).toContainText("当前会话");
	await expect(page.locator("#phase")).toHaveText("就绪");
	await page.locator("#ui-language").selectOption("en");
	await expect(page.locator("#settings-title")).toHaveText("Settings");
	await expect(page.locator('label[for="preferred-editor"]')).toHaveText("Open files in");
	await expect(page.locator("#view-chat")).toHaveText("Chat");
	await expect(page.locator("#compose-model .compose-model-scope")).toContainText("This session");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await page.locator("#settings-close").click();

	// Click Open in editor (:2) in Preview Inspector -> launches Cursor with direct argv (--reuse-window --goto <path>:2)
	await inspector.locator('[data-preview-action="open-editor"]').click();
	await expect.poll(async () => {
		try {
			return (await readFile(editorArgsLog, "utf8")).trim().split("\n").length;
		} catch {
			return 0;
		}
	}, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
	const editorEntry = JSON.parse((await readFile(editorArgsLog, "utf8")).trim().split("\n")[0]);
	assert.equal(editorEntry.editor, "cursor");
	assert.deepEqual(editorEntry.args, ["--reuse-window", "--goto", `${await realpath(join(project, "page.html"))}:2`]);
	await page.locator("#preview-close").click();

	// Test queued follow-ups + non-destructive Alt+ArrowUp edit during active turn
	await page.locator("#prompt").fill("SLOW_TURN please");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text").last()).toContainText("Working on slow turn...");
	await page.locator("#prompt").fill("Queued check in web mode");
	await page.locator("#prompt").press("Enter");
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

	// Test live interactive PTY terminal drawer in browser via 1-click Terminal button
	await page.locator("#view-terminal").click();
	const termDrawer = page.locator("#human-terminal-panel");
	await expect(termDrawer).toBeVisible();
	await expect(termDrawer.locator(".xterm-screen")).toBeVisible({ timeout: 10_000 });
	await page.waitForTimeout(400);
	await termDrawer.locator(".xterm-helper-textarea").focus();
	await page.keyboard.type(process.platform === "win32" ? "echo WEB_PTY_ALIVE\r" : "printf 'WEB_%s_ALIVE\\n' PTY\r");
	await expect.poll(async () => {
		return await termDrawer.locator(".xterm-rows").innerText();
	}, { timeout: 10_000 }).toContain("WEB_PTY_ALIVE");
	await termDrawer.locator('button[aria-label="Hide terminal"]').click();
	await expect(termDrawer).toBeHidden();

	// 2b. Independent browser tabs and cookie auth, reload preservation, duplicate tab (cleared & cloned window.name, with & without navigator.locks), and concurrent independent sends
	const readClientWindowId = (targetPage) =>
		targetPage.evaluate(() => window.sessionStorage.getItem("freehand_web_window_id"));
	const readServerView = (targetPage) =>
		targetPage.evaluate(async () => {
			const res = await window.freehand.view();
			if (!res.ok) throw new Error(res.error);
			return res.data;
		});

	const seenRpcWindowIds = new Map();
	const trackPage = (label, targetPage) => {
		const ids = new Set();
		seenRpcWindowIds.set(label, ids);
		targetPage.on("pageerror", (error) => problems.push(error));
		targetPage.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push(`[${label}] ${msg.text()}`);
		});
		targetPage.on("request", (req) => {
			if (req.url().includes("/api/rpc/")) {
				const hdr = req.headers()["x-freehand-window-id"];
				if (hdr) ids.add(hdr);
			}
		});
	};

	const page1ClientId = await readClientWindowId(page);
	const page1View = await readServerView(page);
	const sessionA = page1View.session.meter.sessionId;
	assert.ok(page1ClientId && /^web_[a-zA-Z0-9_-]{8,60}$/.test(page1ClientId), `Bad page1 client windowId: ${page1ClientId}`);
	assert.equal(page1View.windowId, "main");
	assert.equal(await page.evaluate(() => window.name), `freehand_win:${page1ClientId}`);

	// The app does not open a new browser tab; the user can still open its tokenized URL manually.
	await expect(page.locator("#new-window")).toHaveCount(0);
	assert.equal(await page.evaluate(() => typeof window.freehand.newWindow), "undefined");
	// An unauthenticated tab without #token= or sessionStorage token stays unauthenticated (no master cookie leakage)
	const pageUnauth = await context.newPage();
	await pageUnauth.goto(`${webServer.baseUrl}/`, { waitUntil: "domcontentloaded" });
	const unauthReply = await pageUnauth.evaluate(() => window.freehand.view());
	assert.equal(unauthReply.ok, false);
	await pageUnauth.close();

	const page2 = await context.newPage();
	trackPage("page2", page2);
	await page2.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page2.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	assert.ok(!page2.url().includes("token="));
	assert.equal(await page2.evaluate(() => Boolean(window.opener)), false);

	const page2ClientId = await readClientWindowId(page2);
	const page2View = await readServerView(page2);
	assert.ok(page2ClientId && page2ClientId !== page1ClientId, `Expected distinct client windowId (${page1ClientId} vs ${page2ClientId})`);
	assert.notEqual(page2View.windowId, page1View.windowId);
	assert.equal(seenRpcWindowIds.get("page2").has(page1ClientId), false, "page2 must never send page1's X-Freehand-Window-Id");
	assert.equal(seenRpcWindowIds.get("page2").has(page2ClientId), true);
	await expect(page2.locator("#project-name")).toHaveText("demo-project");

	// Create Session B in page2; verify page1 remains bound to Session A.
	await page2.locator("#new-session").click();
	await expect(page2.locator("#prompt")).toBeVisible();
	const sessionB = (await readServerView(page2)).session.meter.sessionId;
	assert.notEqual(sessionB, sessionA);
	assert.equal((await readServerView(page)).session.meter.sessionId, sessionA);

	// Reload page2 twice -> preserves exact client windowId, server windowId, cookie auth, and selected Session B.
	for (let reloadIdx = 0; reloadIdx < 2; reloadIdx += 1) {
		await page2.reload({ waitUntil: "domcontentloaded" });
		await expect(page2.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		assert.equal(await readClientWindowId(page2), page2ClientId, `page2 reload #${reloadIdx + 1} changed client windowId`);
		const reloadedView = await readServerView(page2);
		assert.equal(reloadedView.windowId, page2View.windowId, `page2 reload #${reloadIdx + 1} changed server windowId`);
		assert.equal(reloadedView.session?.meter.sessionId, sessionB, `page2 reload #${reloadIdx + 1} lost selected Session B`);
	}

	// Concurrent independent sends from page1 (Session A) and page2 (Session B)
	await page.locator("#prompt").fill("Send WIN_TAG_CONCURRENT_A");
	await page2.locator("#prompt").fill("Send WIN_TAG_CONCURRENT_B");
	await Promise.all([
		page.locator("#prompt").press("Enter"),
		page2.locator("#prompt").press("Enter"),
	]);
	await expect(page.locator(".assistant .message-text").last()).toContainText("Reply for WIN_TAG_CONCURRENT_A", { timeout: 15_000 });
	await expect(page2.locator(".assistant .message-text").last()).toContainText("Reply for WIN_TAG_CONCURRENT_B", { timeout: 15_000 });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	await expect(page2.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	await expect(page.locator("#notice")).toBeHidden();
	await expect(page2.locator("#notice")).toBeHidden();
	assert.equal(await page.locator(".assistant .message-text", { hasText: "WIN_TAG_CONCURRENT_B" }).count(), 0);
	assert.equal(await page2.locator(".assistant .message-text", { hasText: "WIN_TAG_CONCURRENT_A" }).count(), 0);

	// Reload page1 as well -> preserves Session A & transcript while page2 keeps Session B & transcript.
	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	assert.equal(await readClientWindowId(page), page1ClientId);
	assert.equal((await readServerView(page)).session?.meter.sessionId, sessionA);
	await expect(page.locator(".assistant .message-text").last()).toContainText("Reply for WIN_TAG_CONCURRENT_A");
	assert.equal((await readServerView(page2)).session?.meter.sessionId, sessionB);

	// 2c. P6a: Mid-turn forced EventSource disconnect on page1 with pending composer draft + isolated page2
	await page.locator("#prompt").fill("Run SSE_DROP_TURN now");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text").last()).toContainText("Before SSE drop...", { timeout: 15_000 });
	// Type an unsent composer draft while the turn is actively streaming and let it save
	await page.locator("#prompt").fill("PENDING_SSE_DRAFT_SURVIVES");
	await page.waitForTimeout(350);
	// Force-close ONLY page1's active /api/events SSE stream mid-turn!
	allowExpectedSseDropError = true;
	assert.equal(webServer.closeSseClients(page1ClientId), 1, "Expected 1 active SSE client on page1");
	// While page1's SSE stream is down, finish page1's turn AND run an independent turn on page2!
	holdSseDropTurn?.();
	holdSseDropTurn = null;
	await page2.locator("#prompt").fill("Send WIN_TAG_DURING_DROP");
	await page2.locator("#prompt").press("Enter");
	await expect(page2.locator(".assistant .message-text").last()).toContainText("Reply for WIN_TAG_DURING_DROP", { timeout: 15_000 });
	await expect(page2.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	// Without any page reload, page1's EventSource reconnects, replays/resyncs the full final reply, returns to Ready, and preserves the pending draft!
	await expect(page.locator(".assistant .message-text").last()).toContainText("Before SSE drop... After SSE drop recovered cleanly.", { timeout: 15_000 });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	allowExpectedSseDropError = false;
	await expect(page.locator("#prompt")).toHaveValue("PENDING_SSE_DRAFT_SURVIVES");
	assert.equal(await page.locator(".assistant .message-text", { hasText: "WIN_TAG_DURING_DROP" }).count(), 0);
	assert.equal(await page2.locator(".assistant .message-text", { hasText: "After SSE drop recovered cleanly." }).count(), 0);

	// 2d. P6b: Real Playwright browser downloads for Session Library HTML, Markdown, and Workspace Data Drafts!
	await page.locator("#rail-more-summary").click();
	await page.locator("#open-session-library").click();
	const libDialog = page.locator("#session-library-dialog");
	await expect(libDialog).toBeVisible({ timeout: 10_000 });
	const sessionACard = libDialog.locator(`.session-library-card[data-library-session-id="${sessionA}"]`).first();
	await expect(sessionACard).toBeVisible({ timeout: 10_000 });

	const [htmlDownload] = await Promise.all([
		page.waitForEvent("download"),
		sessionACard.locator('[data-row-action="export-html"]').click(),
	]);
	assert.match(htmlDownload.suggestedFilename(), /\.html$/);
	const htmlDownloadPath = await htmlDownload.path();
	assert.ok(htmlDownloadPath, "Expected downloaded HTML file path");
	const htmlBytes = await readFile(htmlDownloadPath, "utf8");
	assert.match(htmlBytes, /^<!doctype html>/i);
	assert.ok(htmlBytes.includes("After SSE drop recovered cleanly."), "Downloaded HTML must contain full reply");
	await expect(page.locator("#session-library-toast")).toContainText("Exported HTML to");

	const [mdDownload] = await Promise.all([
		page.waitForEvent("download"),
		sessionACard.locator('[data-row-action="export-md"]').click(),
	]);
	assert.match(mdDownload.suggestedFilename(), /\.md$/);
	const mdDownloadPath = await mdDownload.path();
	assert.ok(mdDownloadPath, "Expected downloaded Markdown file path");
	const mdBytes = await readFile(mdDownloadPath, "utf8");
	assert.ok(mdBytes.includes(sessionA), "Downloaded Markdown must include session ID");
	assert.ok(mdBytes.includes("After SSE drop recovered cleanly."), "Downloaded Markdown must contain full reply");
	await expect(page.locator("#session-library-toast")).toContainText("Exported MD to");
	await page.locator("#session-library-close").click();
	await expect(libDialog).toBeHidden();

	// Export saved drafts from Settings -> Data & Health -> #wd-export-drafts
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	await page.locator('#settings-nav [data-settings-section="settings-workspace-data"]').click();
	await expect(page.locator("#wd-export-drafts")).toBeVisible({ timeout: 10_000 });
	const [draftsDownload] = await Promise.all([
		page.waitForEvent("download"),
		page.locator("#wd-export-drafts").click(),
	]);
	assert.match(draftsDownload.suggestedFilename(), /^freehandts-drafts-\d{4}-\d{2}-\d{2}\.json$/);
	const draftsDownloadPath = await draftsDownload.path();
	assert.ok(draftsDownloadPath, "Expected downloaded drafts JSON file path");
	const draftsBundle = JSON.parse(await readFile(draftsDownloadPath, "utf8"));
	assert.equal(draftsBundle.formatVersion, 1);
	assert.ok(
		draftsBundle.drafts.some((d) => d.sessionId === sessionA && d.text === "PENDING_SSE_DRAFT_SURVIVES"),
		`Expected saved draft in exported bundle, got ${JSON.stringify(draftsBundle.drafts)}`,
	);
	await expect(page.locator("#settings-workspace-data")).toContainText("Exported");
	await page.locator("#settings-close").click();
	await expect(page.locator("#settings-dialog")).toBeHidden();

	// 2e. P6d: Unknown cost surfaced in Context Drawer menu summary (including nullable/missing legacy metadata)
	const unknownCostSession = createSession({ cwd: project, homeDir: home, surface: "graphical", sandbox: "host" });
	await mkdir(join(unknownCostSession.dir, ".state"), { recursive: true });
	await writeFile(
		join(unknownCostSession.dir, ".state", "meta.json"),
		JSON.stringify({ turn: 1, model_calls: 1, last_context_tokens: 345, cost_known: null, cost_usd: null }),
	);
	await page.evaluate(async (id) => {
		const res = await window.freehand.openSession(id);
		if (!res.ok) throw new Error(res.error);
	}, unknownCostSession.id);
	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	await page.locator("#session-menu-button").click();
	await expect(page.locator("#session-menu-summary")).toContainText("345");
	await expect(page.locator("#session-menu-summary")).toContainText("Cost unknown");
	await page.keyboard.press("Escape");
	// Restore Session A on page1 for the remaining multi-window assertions below
	await page.evaluate(async (id) => {
		const res = await window.freehand.openSession(id);
		if (!res.ok) throw new Error(res.error);
	}, sessionA);
	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// Auxiliary window.open("/", "_blank") WITHOUT noopener (Chromium clones sessionStorage, window.name = "")
	const [pageAux] = await Promise.all([
		context.waitForEvent("page"),
		page.evaluate(() => { window.open("/", "_blank"); }),
	]);
	trackPage("pageAux", pageAux);
	await expect(pageAux.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	const auxClientId = await readClientWindowId(pageAux);
	assert.ok(auxClientId && auxClientId !== page1ClientId && auxClientId !== page2ClientId);
	assert.equal(seenRpcWindowIds.get("pageAux").has(page1ClientId), false);
	await pageAux.close();

	// Duplicate Tab A: cloned sessionStorage (including per-origin auth token), cleared window.name = ""
	const pageDupCleared = await context.newPage();
	trackPage("pageDupCleared", pageDupCleared);
	await pageDupCleared.addInitScript(({ clonedId, authTok }) => {
		window.sessionStorage.setItem("freehand_web_window_id", clonedId);
		window.sessionStorage.setItem("freehand_web_auth_token", authTok);
		window.name = "";
	}, { clonedId: page1ClientId, authTok: webServer.token });
	await pageDupCleared.goto(`${webServer.baseUrl}/`, { waitUntil: "domcontentloaded" });
	await expect(pageDupCleared.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	const dupClearedId = await readClientWindowId(pageDupCleared);
	assert.ok(dupClearedId && dupClearedId !== page1ClientId && dupClearedId !== page2ClientId);
	assert.equal(seenRpcWindowIds.get("pageDupCleared").has(page1ClientId), false);
	await pageDupCleared.close();

	// Duplicate Tab B: BOTH sessionStorage AND window.name cloned while page1 is still alive (tests Web Lock + BroadcastChannel)
	const seenDupClonedIds = new Set([page1ClientId, page2ClientId, dupClearedId]);
	for (let dupAttempt = 0; dupAttempt < 3; dupAttempt += 1) {
		const label = `pageDupClonedName_${dupAttempt}`;
		const pageDupClonedName = await context.newPage();
		trackPage(label, pageDupClonedName);
		await pageDupClonedName.addInitScript(({ clonedId, authTok }) => {
			window.sessionStorage.setItem("freehand_web_window_id", clonedId);
			window.sessionStorage.setItem("freehand_web_auth_token", authTok);
			window.name = `freehand_win:${clonedId}`;
		}, { clonedId: page1ClientId, authTok: webServer.token });
		await pageDupClonedName.goto(`${webServer.baseUrl}/`, { waitUntil: "domcontentloaded" });
		await expect(pageDupClonedName.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		const dupClonedNameId = await readClientWindowId(pageDupClonedName);
		assert.ok(dupClonedNameId && !seenDupClonedIds.has(dupClonedNameId), `Expected fresh windowId on duplicate attempt #${dupAttempt + 1}, got ${dupClonedNameId}`);
		seenDupClonedIds.add(dupClonedNameId);
		assert.equal(seenRpcWindowIds.get(label).has(page1ClientId), false, "cloned window.name duplicate must never send page1 windowId");
		const dupLocks = await pageDupClonedName.evaluate(() => navigator.locks.query());
		assert.deepEqual(dupLocks.pending, [], `Duplicate Tab B must leave zero pending Web Locks, got ${JSON.stringify(dupLocks.pending)}`);
		await pageDupClonedName.close();
	}
	// Reload page1 after Duplicate Tab B opens/closes -> page1 must keep its exact ID and session cleanly
	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	assert.equal(await readClientWindowId(page), page1ClientId);
	assert.equal((await readServerView(page)).session?.meter.sessionId, sessionA);

	// Duplicate Tab C: non-secure origin simulation (no navigator.locks), BOTH sessionStorage AND window.name cloned (tests BroadcastChannel fallback)
	const pageDupNoLocks = await context.newPage();
	trackPage("pageDupNoLocks", pageDupNoLocks);
	await pageDupNoLocks.addInitScript(({ clonedId, authTok }) => {
		Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
		window.sessionStorage.setItem("freehand_web_window_id", clonedId);
		window.sessionStorage.setItem("freehand_web_auth_token", authTok);
		window.name = `freehand_win:${clonedId}`;
	}, { clonedId: page1ClientId, authTok: webServer.token });
	await pageDupNoLocks.goto(`${webServer.baseUrl}/`, { waitUntil: "domcontentloaded" });
	await expect(pageDupNoLocks.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	const dupNoLocksId = await readClientWindowId(pageDupNoLocks);
	assert.ok(dupNoLocksId && dupNoLocksId !== page1ClientId && dupNoLocksId !== page2ClientId);
	assert.equal(seenRpcWindowIds.get("pageDupNoLocks").has(page1ClientId), false, "no-locks duplicate must never send page1 windowId");
	await pageDupNoLocks.close();

	// Independent clients: page2 can switch projects and a manually opened page3 can select its own project.
	await page2.evaluate(async (dir) => {
		const res = await window.freehand.addProjectPath(dir);
		if (!res.ok) throw new Error(res.error);
	}, project2);
	await page2.reload({ waitUntil: "domcontentloaded" });
	await expect(page2.locator("#project-name")).toHaveText("demo-project-2", { timeout: 15_000 });
	const page3 = await context.newPage();
	trackPage("page3", page3);
	await page3.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page3.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	await page3.evaluate(async (dir) => {
		const res = await window.freehand.selectProject(dir);
		if (!res.ok) throw new Error(res.error);
	}, await realpath(project2));
	await page3.reload({ waitUntil: "domcontentloaded" });
	await expect(page3.locator("#project-name")).toHaveText("demo-project-2");
	assert.notEqual(await readClientWindowId(page3), page2ClientId);
	assert.equal((await readServerView(page)).session?.meter.sessionId, sessionA);
	await expect(page.locator("#project-name")).toHaveText("demo-project");

	// Cross-feature UX + window isolation: independent pre-session #prompt drafts survive reload per window and never leak into a Duplicate Tab.
	await expect(page2.locator("#composer")).toHaveAttribute("data-mode", "pre-session", { timeout: 15_000 });
	await expect(page3.locator("#composer")).toHaveAttribute("data-mode", "pre-session", { timeout: 15_000 });
	await page2.locator("#prompt").fill("START_DRAFT_WINDOW_2");
	await page3.locator("#prompt").fill("START_DRAFT_WINDOW_3");
	const page2ServerWinId = (await readServerView(page2)).windowId;
	const page3ServerWinId = (await readServerView(page3)).windowId;
	assert.notEqual(page2ServerWinId, page3ServerWinId);
	await Promise.all([
		page2.reload({ waitUntil: "domcontentloaded" }),
		page3.reload({ waitUntil: "domcontentloaded" }),
	]);
	await expect(page2.locator("#prompt")).toHaveValue("START_DRAFT_WINDOW_2", { timeout: 15_000 });
	await expect(page3.locator("#prompt")).toHaveValue("START_DRAFT_WINDOW_3", { timeout: 15_000 });
	const pageDupDraft = await context.newPage();
	trackPage("pageDupDraft", pageDupDraft);
	await pageDupDraft.addInitScript(({ clonedClientId, clonedServerWinId, authTok }) => {
		window.sessionStorage.setItem("freehand_web_window_id", clonedClientId);
		window.sessionStorage.setItem("freehand_web_auth_token", authTok);
		window.sessionStorage.setItem(`freehand.startDraft.${clonedServerWinId}`, "START_DRAFT_WINDOW_2");
		window.name = "";
	}, { clonedClientId: page2ClientId, clonedServerWinId: page2ServerWinId, authTok: webServer.token });
	await pageDupDraft.goto(`${webServer.baseUrl}/`, { waitUntil: "domcontentloaded" });
	await expect(pageDupDraft.locator("#composer")).toHaveAttribute("data-mode", "pre-session", { timeout: 15_000 });
	assert.notEqual(await readClientWindowId(pageDupDraft), page2ClientId);
	assert.notEqual((await readServerView(pageDupDraft)).windowId, page2ServerWinId);
	await expect(pageDupDraft.locator("#prompt")).toHaveValue("");
	await pageDupDraft.close();

	await page3.close();
	await page2.close();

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
			if (!signaled && stdout.includes("Open: http://127.0.0.1:") && stdout.includes("/#token=")) {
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
				assert.match(stdout, /Open: http:\/\/127\.0\.0\.1:\d+\/#token=/);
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
	if (holdSseDropTurn) holdSseDropTurn();
	for (const done of concurrentWaiters.values()) done();
	concurrentWaiters.clear();
	await browser?.close();
	await webServer?.close();
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	if (prevPath === undefined) delete process.env["PATH"];
	else process.env["PATH"] = prevPath;
	fakeApi.closeAllConnections();
	await new Promise((done) => fakeApi.close(done));
	await rm(root, { recursive: true, force: true });
}
