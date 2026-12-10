import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { startWebServer } from "../dist/web-server.js";

// Generate valid, distinct, solid-color PNG buffers purely offline with Node zlib.
function makePng(width, height, r, g, b) {
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf) => {
		let c = 0xffffffff;
		for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type, data) => {
		const typeBuf = Buffer.from(type, "ascii");
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
		return Buffer.concat([len, typeBuf, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	const rowLen = 1 + width * 3;
	const raw = Buffer.alloc(rowLen * height);
	for (let y = 0; y < height; y += 1) {
		const off = y * rowLen;
		raw[off] = 0;
		for (let x = 0; x < width; x += 1) {
			raw[off + 1 + x * 3] = r;
			raw[off + 2 + x * 3] = g;
			raw[off + 3 + x * 3] = b;
		}
	}
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const root = await mkdtemp(join(tmpdir(), "freehand-rich-smoke-"));
const home = join(root, "home");
const project = join(root, "math-gallery-project");
const model = "gpt-6.1-sol";
const problems = [];
const remoteRequests = [];

const holdFirstReply = Promise.withResolvers();
let turnNumber = 0;

const RICH_MATH_REPLY = [
	"## Offline Math and Gallery",
	"",
	"Inline $x_i^2 + \\alpha$ and \\(f(x) = O(n)\\) with norm $\\lvert x \\rvert + \\lVert v \\rVert_2$, while prices stay $5 or $10 and `echo $HOME` stays code.",
	"",
	"$$",
	"\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}",
	"$$",
	"",
	"\\[",
	"A = \\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}, \\qquad f(x) = \\begin{cases} x^2 & \\text{if } x \\ge 0 \\\\ -x & \\text{otherwise} \\end{cases}",
	"\\]",
	"",
	"\\begin{align}",
	"a &= 1 \\\\",
	"b + c + d &= 2",
	"\\end{align}",
	"",
	"$$" + Array.from({ length: 18 }, (_, i) => `\\frac{x_${i + 1}^2}{1 + x_${i + 1}}`).join(" + ") + "$$",
	"",
	"| quantity | formula |",
	"|---|---|",
	"| abs | $|x|$ |",
	"| cond | $P(A | B)$ |",
	"| norm | $\\|x\\|$ |",
	"| cost | tea $5 and cake $7 |",
	"",
	"- List math:",
	"  $$",
	"  E = mc^2",
	"  $$",
	"- Next item",
	"",
	"```latex",
	"\\section{Raw TeX}",
	"$\\frac{x}{y}$",
	"```",
	"",
	"Fallbacks: $$\\unknownmacro{x}$$ and $$\\href{javascript:alert(1)}{x}$$",
	"",
	"![Chart A](chart-a.png)",
	"",
	"![Chart B](chart-b.png)",
].join("\n");

const fakeApi = createServer(async (req, res) => {
	try {
		if (req.url === "/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: model }] }));
			return;
		}
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.deepEqual(body.tools.map((tool) => tool.name), ["bash"]);
		turnNumber += 1;

		res.writeHead(200, { "content-type": "text/event-stream" });
		const emit = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

		if (turnNumber === 1) {
			const firstChunk = "## Offline Math and Gallery\n\nStreaming draft $$\\frac{x}{";
			emit({ type: "response.output_text.delta", delta: firstChunk });
			await holdFirstReply.promise;
			emit({ type: "response.output_text.delta", delta: RICH_MATH_REPLY.slice(firstChunk.length) });
			emit({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: RICH_MATH_REPLY }] }],
					usage: { input_tokens: 40, output_tokens: 80 },
				},
			});
			res.end();
			return;
		}

		const replyText = `Turn ${turnNumber} acknowledged with inline $y = ${turnNumber}x$.`;
		emit({ type: "response.output_text.delta", delta: replyText });
		emit({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }],
				usage: { input_tokens: 20, output_tokens: 15 },
			},
		});
		res.end();
	} catch (error) {
		problems.push(error);
		res.end();
	}
});

let webServer;
let browser;

try {
	await Promise.all([mkdir(home, { recursive: true }), mkdir(project, { recursive: true })]);
	await writeFile(join(project, "chart-a.png"), makePng(260, 160, 220, 70, 90));
	await writeFile(join(project, "chart-b.png"), makePng(220, 220, 60, 140, 220));
	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	const fakePort = fakeApi.address().port;

	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model,
			api_base: `http://127.0.0.1:${fakePort}`,
			auth: "none",
			sandbox: "host",
			progress_updates: false,
		}),
	);

	process.env.FREEHANDTS_HOME = home;
	process.env.FREEHANDTS_NO_SYSTEM_PROXY = "1";

	let ticketClock = Date.now();
	webServer = await startWebServer({
		ticketOptions: { now: () => ticketClock },
		host: "127.0.0.1",
		port: 0,
		projectDir: project,
		stateFile: join(root, "state", "desktop-state.json"),
	});

	try {
		browser = await chromium.launch({ headless: true });
	} catch {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	}

	async function openTempContext(options = {}) {
		const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ...options });
		const page = await context.newPage();
		page.on("pageerror", (error) => problems.push(error));
		page.on("request", (request) => {
			const url = request.url();
			if (/^https?:/i.test(url) && !url.startsWith(webServer.baseUrl)) {
				remoteRequests.push(url);
			}
		});
		await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
		await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });
		return { context, page };
	}

	const { context, page } = await openTempContext({ hasTouch: true });

	// Start a new session in the workspace.
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();

	const imgOne = makePng(320, 180, 230, 80, 80);
	const imgTwo = makePng(180, 280, 80, 200, 110);
	const imgThree = makePng(240, 240, 70, 120, 240);

	// 1. Composer grouped image attachments
	await page.locator("#image-picker").setInputFiles([
		{ name: "one.png", mimeType: "image/png", buffer: imgOne },
		{ name: "two.png", mimeType: "image/png", buffer: imgTwo },
		{ name: "three.png", mimeType: "image/png", buffer: imgThree },
	]);
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(3);
	await expect(page.locator("#composer-chips .composer-image-thumb")).toHaveCount(3);

	const firstComposerBtn = page.locator("#composer-chips .composer-image-preview").first();
	await firstComposerBtn.click();
	const lightbox = page.getByRole("dialog", { name: "Image preview" });
	await expect(lightbox).toBeVisible();
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("1 / 3");
	await expect(lightbox.getByRole("button", { name: "Previous image" })).toBeDisabled();
	await expect(lightbox.getByRole("button", { name: "Next image" })).toBeEnabled();
	await expect.poll(() => lightbox.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(320);

	// Keyboard stepping + focus transfer when reaching last image
	await page.keyboard.press("ArrowRight");
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("2 / 3");
	await expect.poll(() => lightbox.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(180);

	await lightbox.getByRole("button", { name: "Next image" }).click();
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("3 / 3");
	await expect(lightbox.getByRole("button", { name: "Next image" })).toBeDisabled();
	assert.equal(
		await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
		"Previous image",
		"focus should move to Previous image when Next becomes disabled",
	);

	// Zoom preserves arrow keys for panning (must NOT step while zoomed in)
	await page.keyboard.press("+");
	await expect(lightbox.locator(".image-lightbox-zoom")).toHaveText("125%");
	await page.keyboard.press("ArrowLeft");
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("3 / 3");
	await page.keyboard.press("0");
	await expect(lightbox.locator(".image-lightbox-zoom")).toHaveText("100%");

	// Horizontal pointer drag/swipe steps back without closing dialog
	const stageBox = await lightbox.locator(".image-lightbox-stage").boundingBox();
	assert.ok(stageBox);
	const cy = stageBox.y + stageBox.height / 2;
	await page.mouse.move(stageBox.x + 120, cy);
	await page.mouse.down();
	await page.mouse.move(stageBox.x + 260, cy, { steps: 6 });
	await page.mouse.up();
	await expect(lightbox).toBeVisible();
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("2 / 3");

	// Touch swipe left advances to 3 / 3
	await lightbox.locator(".image-lightbox-stage").evaluate((stage) => {
		const r = stage.getBoundingClientRect();
		const y = r.top + r.height / 2;
		stage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 9, pointerType: "touch", clientX: r.left + 260, clientY: y }));
		stage.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 9, pointerType: "touch", clientX: r.left + 120, clientY: y }));
		stage.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 9, pointerType: "touch", clientX: r.left + 120, clientY: y }));
	});
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("3 / 3");

	// Escape closes and returns focus to clicked composer preview button
	await page.keyboard.press("Escape");
	await expect(lightbox).toHaveCount(0);
	assert.equal(
		await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
		"Preview image: one.png",
	);
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(3);

	// 2. Send user turn with 3 images -> verify immediate grouped user images while turn is live!
	await page.locator("#prompt").fill("Inspect these three figures");
	await page.locator("#prompt").press("Enter");

	const firstUser = page.locator("article.message.user").first();
	await expect(firstUser.locator(".user-images .user-image-thumb")).toHaveCount(3);
	await firstUser.locator(".user-image-trigger").nth(1).click();
	await expect(lightbox).toBeVisible();
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("2 / 3");
	await page.keyboard.press("ArrowLeft");
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("1 / 3");
	await page.keyboard.press("Escape");
	await expect(lightbox).toHaveCount(0);

	// Verify live streaming text is visible before completion (no broken MathML during incomplete stream)
	const firstAssistant = page.locator("article.message.assistant .message-text").first();
	await expect(firstAssistant).toContainText("Streaming draft");
	assert.equal(await firstAssistant.locator("math").count(), 0);

	// Complete the rich math + assistant images reply
	let expiredTicket;
	await page.route("**/api/artifact-image?**", async (route) => {
		if (!expiredTicket) {
			expiredTicket = new URL(route.request().url()).searchParams.get("ticket");
			ticketClock += 301_000;
		}
		await route.continue();
	});
	holdFirstReply.resolve();
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });

	// 3. Verify offline MathML rendering, layout geometry, table cells, fallbacks, copy original, and narrow viewport
	await expect(firstAssistant.locator("math").first()).toBeVisible();
	const mathAudit = await firstAssistant.evaluate((rootEl) => {
		const maths = Array.from(rootEl.querySelectorAll("math"));
		const allMathMlNs = maths.every((m) => m.namespaceURI === "http://www.w3.org/1998/Math/MathML");
		const allAnnotated = maths.every((m) => Boolean(m.querySelector('annotation[encoding="application/x-tex"]')));
		const noMathInCode = rootEl.querySelectorAll("pre math, code math").length === 0;
		const frac = rootEl.querySelector("mfrac");
		const numRect = frac?.children[0]?.getBoundingClientRect();
		const denRect = frac?.children[1]?.getBoundingClientRect();
		const fracStacked = Boolean(numRect && denRect && numRect.bottom <= denRect.top + 1);
		const mtable = rootEl.querySelector("mtable");
		const rows = mtable ? Array.from(mtable.querySelectorAll("mtr")) : [];
		const cell00 = rows[0]?.children[0]?.firstElementChild?.getBoundingClientRect();
		const cell01 = rows[0]?.children[1]?.firstElementChild?.getBoundingClientRect();
		const cell10 = rows[1]?.children[0]?.firstElementChild?.getBoundingClientRect();
		const matrixOk = Boolean(
			cell00 && cell01 && cell10 &&
			cell00.right < cell01.left &&
			cell00.bottom < cell10.top,
		);
		const tableRows = Array.from(rootEl.querySelectorAll("tbody tr"));
		const tableColCounts = tableRows.map((r) => r.children.length);
		const fallbacks = Array.from(rootEl.querySelectorAll("code.math.m-src")).map((c) => c.textContent);
		const noAnchorInjection = rootEl.querySelectorAll("a[href^='javascript:'], script").length === 0;
		return {
			count: maths.length,
			allMathMlNs,
			allAnnotated,
			noMathInCode,
			fracStacked,
			matrixOk,
			tableColCounts,
			fallbacks,
			noAnchorInjection,
		};
	});
	assert.ok(mathAudit.count >= 10, `expected >=10 MathML formulas, got ${mathAudit.count}`);
	assert.equal(mathAudit.allMathMlNs, true);
	assert.equal(mathAudit.allAnnotated, true);
	assert.equal(mathAudit.noMathInCode, true);
	assert.equal(mathAudit.fracStacked, true);
	assert.equal(mathAudit.matrixOk, true);
	assert.deepEqual(mathAudit.tableColCounts, [2, 2, 2, 2]);
	assert.equal(mathAudit.noAnchorInjection, true);
	assert.ok(mathAudit.fallbacks.includes("\\unknownmacro{x}"));
	assert.ok(mathAudit.fallbacks.includes("\\href{javascript:alert(1)}{x}"));
	await expect(firstAssistant).toContainText("$5 or $10");
	await expect(firstAssistant).toContainText("tea $5 and cake $7");

	// Verify copy original TeX when selecting a rendered formula
	const copiedTex = await firstAssistant.evaluate((rootEl) => {
		const mathSpan = rootEl.querySelector("[data-math-raw]");
		if (!mathSpan) return null;
		const range = document.createRange();
		range.selectNode(mathSpan);
		const sel = window.getSelection();
		sel?.removeAllRanges();
		sel?.addRange(range);
		let captured = null;
		const dt = new DataTransfer();
		const origSetData = dt.setData.bind(dt);
		dt.setData = (type, value) => {
			if (type === "text/plain") captured = value;
			origSetData(type, value);
		};
		const ev = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: dt });
		mathSpan.dispatchEvent(ev);
		sel?.removeAllRanges();
		return captured;
	});
	assert.equal(copiedTex, "$x_i^2 + \\alpha$");

	// Verify narrow viewport keeps page overflow local to .math.display
	await page.setViewportSize({ width: 390, height: 740 });
	const overflowOk = await page.evaluate(() => {
		const wideFormula = Array.from(document.querySelectorAll(".math.display")).find(
			(el) => el.scrollWidth > el.clientWidth,
		);
		return Boolean(wideFormula) && document.documentElement.scrollWidth <= window.innerWidth + 1;
	});
	assert.equal(overflowOk, true, "wide display math should scroll locally without horizontal page overflow");
	await page.setViewportSize({ width: 1280, height: 860 });

	// 4. Verify assistant grouped images (strictly scoped to assistant reply, not user images)
	const assistantImages = firstAssistant.locator(".markdown-image-trigger img.markdown-inline-image");
	await firstAssistant.locator(".markdown-image-trigger").first().scrollIntoViewIfNeeded();
	await expect(assistantImages).toHaveCount(2);
	assert.ok(expiredTicket, "the first image GET exercised ticket expiry");
	assert.ok((await assistantImages.evaluateAll((imgs) => imgs.map((img) => img.naturalWidth))).every((w) => w > 0));
	await firstAssistant.locator(".markdown-image-trigger").first().click();
	await expect(lightbox).toBeVisible();
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("1 / 2");
	await expect(lightbox.locator(".image-lightbox-title strong")).toHaveText("Chart A");
	await page.keyboard.press("ArrowRight");
	await expect(lightbox.locator(".image-lightbox-count")).toHaveText("2 / 2");
	await expect(lightbox.locator(".image-lightbox-title strong")).toHaveText("Chart B");
	await page.keyboard.press("Escape");
	await expect(lightbox).toHaveCount(0);

	// 5. Second turn + Rewind + Replacement turn + Reload in fresh temporary browser context!
	const imgFour = makePng(160, 160, 200, 180, 40);
	await page.locator("#image-picker").setInputFiles([
		{ name: "four.png", mimeType: "image/png", buffer: imgFour },
	]);
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(1);
	await page.locator("#prompt").fill("Temporary second turn");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("article.message.user")).toHaveCount(2);
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });

	// Rewind turn 2 back to draft via normal UI Rewind button + dialog
	const sid = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	const secondUser = page.locator("article.message.user").nth(1);
	await secondUser.getByRole("button", { name: "Rewind to before this message" }).click();
	const rewindDialog = page.locator("dialog.rewind-dialog[open]");
	await expect(rewindDialog).toBeVisible();
	const confirmRewind = rewindDialog.locator(".rewind-confirm");
	await expect(confirmRewind).toBeEnabled();
	await confirmRewind.click();
	await expect(rewindDialog).toHaveCount(0);
	await expect(page.locator("article.message.user")).toHaveCount(1);
	await expect(page.locator("#composer-chips .composer-image-thumb")).toHaveCount(1);

	// Cold page reload (empty JS memory) to verify restored draft thumbnail hydration + Turn 1 restored images!
	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });

	// Restored composer draft from rewind must hydrate thumbnail from sessionImage and open in shared lightbox!
	await expect(page.locator("#composer-chips .composer-image-thumb")).toHaveCount(1);
	await page.locator("#composer-chips .composer-image-preview").first().click();
	const reloadedLightbox = page.getByRole("dialog", { name: "Image preview" });
	await expect(reloadedLightbox).toBeVisible();
	await expect.poll(() => reloadedLightbox.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(160);
	await page.keyboard.press("Escape");
	await expect(reloadedLightbox).toHaveCount(0);

	// Turn 1 restored images remain grouped (3 images)
	await expect(page.locator("article.message.user")).toHaveCount(1);
	await page.locator("article.message.user .user-image-trigger").first().scrollIntoViewIfNeeded();
	await expect(page.locator("article.message.user .user-image-thumb")).toHaveCount(3);

	// Replace rewound turn with 2 new images
	await page.locator("#composer-chips .composer-chip-remove").first().click();
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(0);
	const repA = makePng(300, 140, 150, 90, 210);
	const repB = makePng(140, 300, 90, 210, 180);
	await page.locator("#image-picker").setInputFiles([
		{ name: "rep-a.png", mimeType: "image/png", buffer: repA },
		{ name: "rep-b.png", mimeType: "image/png", buffer: repB },
	]);
	await expect(page.locator("#composer-chips .composer-image-thumb")).toHaveCount(2);
	await page.locator("#prompt").fill("Replacement after rewind");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });
	await context.close();

	// Full cold web server restart + brand-new temporary browser context: verify both restored turns after rewind
	await webServer.close();
	webServer = await startWebServer({
		host: "127.0.0.1",
		port: 0,
		projectDir: project,
		stateFile: join(root, "state", "desktop-state.json"),
	});
	const fresh2 = await openTempContext();
	const userTurns = fresh2.page.locator("article.message.user");
	await expect(userTurns).toHaveCount(2);
	await userTurns.nth(0).locator(".user-image-trigger").first().scrollIntoViewIfNeeded();
	await expect(userTurns.nth(0).locator(".user-image-thumb")).toHaveCount(3);
	await userTurns.nth(1).locator(".user-image-trigger").first().scrollIntoViewIfNeeded();
	await expect(userTurns.nth(1).locator(".user-image-thumb")).toHaveCount(2);

	await userTurns.nth(1).locator(".user-image-trigger").first().click();
	const freshLightbox2 = fresh2.page.getByRole("dialog", { name: "Image preview" });
	await expect(freshLightbox2).toBeVisible();
	await expect(freshLightbox2.locator(".image-lightbox-count")).toHaveText("1 / 2");
	await expect.poll(() => freshLightbox2.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(300);
	await fresh2.page.keyboard.press("ArrowRight");
	await expect(freshLightbox2.locator(".image-lightbox-count")).toHaveText("2 / 2");
	await expect.poll(() => freshLightbox2.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(140);
	await fresh2.page.keyboard.press("Escape");

	// Cold restoration after a transient failure. The user can retry in the open gallery without a reconnect/reload.
	const [firstImageFile, secondImageFile] = await fresh2.page.evaluate(async () => {
		const workspace = (await window.freehand.view()).data;
		return workspace.session.entries.filter((entry) => entry.kind === "user").map((entry) => entry.images[0].file);
	});
	assert.ok(secondImageFile);
	let offline = true;
	let firstReads = 0;
	await fresh2.page.addInitScript(() => {
		// Reserve a long reply between the two image turns before the page restores its scroll position.
		const style = document.createElement("style");
		style.textContent = "article.message.assistant { min-height: 350vh; }";
		document.addEventListener("DOMContentLoaded", () => document.head.append(style), { once: true });
	});
	await fresh2.page.route("**/api/rpc/*", async (route) => {
		const file = decodeURIComponent(route.request().url()).endsWith("/freehand:session-image")
			? route.request().postDataJSON()?.value?.ref?.file : undefined;
		if (file === firstImageFile) firstReads += 1;
		if (offline && file === secondImageFile) {
			await route.abort("internetdisconnected");
		} else {
			await route.continue();
		}
	});
	await fresh2.page.reload({ waitUntil: "domcontentloaded" });
	const retryThumb = userTurns.nth(1).locator(".user-image-trigger").first();
	await retryThumb.scrollIntoViewIfNeeded();
	await expect(retryThumb.locator(".user-image-error")).toBeVisible();
	assert.equal(firstReads, 0, "the earlier offscreen turn should not fetch its full-size image");
	await retryThumb.click();
	await expect(freshLightbox2.locator(".image-lightbox-error")).toBeVisible();
	offline = false;
	await freshLightbox2.getByRole("button", { name: "Retry" }).click();
	await expect.poll(() => freshLightbox2.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(300);
	await fresh2.page.keyboard.press("Escape");
	await retryThumb.click();
	await expect(retryThumb.locator(".user-image-thumb")).toHaveCount(1);
	await fresh2.page.keyboard.press("Escape");

	await userTurns.first().locator(".user-image-trigger").first().scrollIntoViewIfNeeded();
	await expect(userTurns.first().locator(".user-image-thumb")).toHaveCount(3);
	assert.ok(firstReads > 0);

	// 6. Verify scoped image endpoint rejects traversal, cross-session, and missing hashes
	const hostileChecks = await fresh2.page.evaluate(async (sessionId) => {
		return await Promise.all([
			window.freehand.sessionImage(sessionId, { kind: "stored", file: "../config.json", name: "x" }),
			window.freehand.sessionImage("other-session-id", { kind: "stored", file: "0001.png", name: "x" }),
			window.freehand.sessionImage(sessionId, { kind: "draft", hash: "0".repeat(64), name: "x" }),
			window.freehand.sessionImage(sessionId, { kind: "draft", hash: "../outside", name: "x" }),
		]);
	}, sid);
	assert.ok(hostileChecks.every((reply) => !reply.ok), `hostile sessionImage succeeded: ${JSON.stringify(hostileChecks)}`);

	// 7. Verify zero data URL / draft hash leakage into journal.jsonl and zero remote requests
	const sessionDirs = await readdir(join(home, "sessions"));
	assert.equal(sessionDirs.length, 1);
	const journalRaw = await readFile(join(home, "sessions", sessionDirs[0], "log", "journal.jsonl"), "utf8");
	assert.ok(!journalRaw.includes("data:image/"), "journal.jsonl must never contain base64 image data");
	assert.ok(!journalRaw.includes("ui-image-"), "journal.jsonl must never contain UI draft image paths");
	assert.deepEqual(remoteRequests, [], `unexpected remote requests: ${remoteRequests.join(", ")}`);
	assert.deepEqual(problems, [], `page/server errors: ${problems.map(String).join("; ")}`);

	await fresh2.context.close();
	console.log("rich-messages-smoke ok");
} finally {
	if (browser) await browser.close().catch(() => {});
	if (webServer) await webServer.close().catch(() => {});
	fakeApi.close();
	await rm(root, { recursive: true, force: true });
}
