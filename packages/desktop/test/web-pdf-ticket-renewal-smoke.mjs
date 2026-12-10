import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { startWebServer } from "../dist/web-server.js";

const TINY_PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n", "ascii");

function rawGet(port, path) {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path }, (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode ?? 0));
		});
		req.on("error", reject);
		req.end();
	});
}

const root = await mkdtemp(join(tmpdir(), "fh-web-pdf-renew-"));
const home = join(root, "home");
const project = join(root, "project");
const fakeBin = join(root, "bin");
const model = "gpt-6.1-sol";
const problems = [];
const consoleErrors = [];
const pdfResponses = [];

const fakeApi = createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	const text = "Inspect [Report PDF](report.pdf) and [Notes](notes.txt).";
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text })}\n\n`);
	res.write(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
				usage: { input_tokens: 10, output_tokens: 10 },
			},
		})}\n\n`,
	);
	res.end();
});

let webServer;
let browser;
const prevHome = process.env["FREEHANDTS_HOME"];
const prevPath = process.env["PATH"];

try {
	await Promise.all([
		mkdir(home, { recursive: true }),
		mkdir(project, { recursive: true }),
		mkdir(fakeBin, { recursive: true }),
	]);
	await writeFile(join(project, "report.pdf"), TINY_PDF);
	await writeFile(join(project, "notes.txt"), "Session A notes\n");
	// Also test a codex stub that exits right after initialize (EPIPE) -> UI renders unavailable cleanly without crashing host
	const epipeCodex = join(fakeBin, "codex");
	await writeFile(
		epipeCodex,
		`#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n", () => process.exit(0));
	}
});
`,
	);
	await chmod(epipeCodex, 0o755);

	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model,
			api_base: `http://127.0.0.1:${fakeApi.address().port}`,
			auth: "none",
			sandbox: "host",
			progress_updates: false,
		}),
	);
	await writeFile(
		join(home, "auth.json"),
		JSON.stringify({
			active: "acct-epipe",
			accounts: {
				"acct-epipe": {
					client_id: "app_test",
					access_token: "fake",
					refresh_token: "fake",
					plan_usage: true,
					expires_at: Math.floor(Date.now() / 1000) + 3600,
				},
			},
			api_keys: {},
		}),
	);

	process.env["FREEHANDTS_HOME"] = home;
	process.env["PATH"] = `${fakeBin}:${prevPath ?? ""}`;

	// Short media TTL (1,000 ms) so we verify real ticket expiry + automatic renewal across session switch
	webServer = await startWebServer({
		port: 0,
		host: "127.0.0.1",
		projectDir: project,
		ticketOptions: { mediaTtlMs: 1_000, sseTtlMs: 30_000, downloadTtlMs: 30_000 },
	});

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
	page.on("response", (resp) => {
		if (resp.url().includes("/api/artifact-pdf")) {
			pdfResponses.push({ url: resp.url(), status: resp.status() });
		}
	});

	await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// Verify early-exiting codex app-server (EPIPE) shows Unavailable without crashing the web host
	const sidebarLimits = page.locator("#sidebar-plan-limits");
	await expect(sidebarLimits).toBeVisible({ timeout: 10_000 });
	await expect(sidebarLimits).toContainText("Unavailable", { timeout: 10_000 });

	// Create Session A and generate links to notes.txt and report.pdf
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();
	const sessionA = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	await page.locator("#prompt").fill("Show report and notes");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Report PDF", { timeout: 15_000 });

	// Open notes.txt first, then report.pdf so Session A has 2 preview tabs with report.pdf active
	await page.locator('.assistant .message-text button[data-artifact-path="notes.txt"]').click();
	await expect(page.locator("#preview-inspector")).toBeVisible();
	await page.locator('.assistant .message-text button[data-artifact-path="report.pdf"]').click();

	const pdfFrame = page.locator("#preview-inspector iframe.preview-pdf");
	await expect(pdfFrame).toBeVisible({ timeout: 10_000 });
	await expect.poll(() => pdfResponses.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
	const initialPdfSrc = await pdfFrame.getAttribute("src");
	assert.ok(initialPdfSrc, "Expected initial PDF iframe src");
	const initialTicket = new URL(initialPdfSrc, webServer.baseUrl).searchParams.get("ticket");
	assert.ok(initialTicket);
	assert.equal(pdfResponses[0].status, 200);

	// Switch to a new Session B (detaches Session A's preview panel)
	await page.locator("#new-session").click();
	await expect(page.locator("#preview-inspector")).toBeHidden({ timeout: 10_000 });

	// Wait past short 1,000 ms media TTL and confirm old ticket is genuinely expired (401)
	await page.waitForTimeout(1_300);
	const initialPathOnly = initialPdfSrc.split("#")[0];
	assert.equal(await rawGet(webServer.port, initialPathOnly), 401, "Expected initial PDF ticket to be expired");

	// Switch back to Session A via sidebar -> PreviewPanel must renew PDF ticket without ANY 401
	const responsesBeforeReturn = pdfResponses.length;
	await page.locator(`.session-item[data-session-id="${sessionA}"]`).first().click();
	await expect(page.locator("#preview-inspector")).toBeVisible({ timeout: 10_000 });
	await expect(page.locator('#preview-inspector [role="tab"][aria-selected="true"]')).toContainText("report.pdf");
	await expect(page.locator('#preview-inspector [role="tab"]')).toHaveCount(2);

	await expect.poll(() => pdfResponses.length, { timeout: 10_000 }).toBeGreaterThan(responsesBeforeReturn);
	const renewedSrc = await pdfFrame.getAttribute("src");
	assert.ok(renewedSrc, "Expected renewed PDF iframe src");
	const renewedTicket = new URL(renewedSrc, webServer.baseUrl).searchParams.get("ticket");
	assert.ok(renewedTicket && renewedTicket !== initialTicket, "Expected a freshly renewed PDF ticket");

	const postReturnResponses = pdfResponses.slice(responsesBeforeReturn);
	assert.ok(postReturnResponses.every((r) => r.status === 200), `Expected only HTTP 200 after return, got ${JSON.stringify(postReturnResponses)}`);
	assert.equal(pdfResponses.some((r) => r.status === 401), false, `Must never hit 401 on PDF renewal: ${JSON.stringify(pdfResponses)}`);

	assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join("; ")}`);
	assert.deepEqual(problems, []);
	process.stdout.write("Web short-TTL PDF renewal + EPIPE unavailable Chromium regression passed.\n");
} finally {
	await browser?.close().catch(() => {});
	await webServer?.close().catch(() => {});
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	if (prevPath === undefined) delete process.env["PATH"];
	else process.env["PATH"] = prevPath;
	fakeApi.closeAllConnections();
	await new Promise((done) => fakeApi.close(done));
	await rm(root, { recursive: true, force: true });
}
