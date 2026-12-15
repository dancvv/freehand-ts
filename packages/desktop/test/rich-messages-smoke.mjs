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
const steerGateFile = join(root, "steer-gate.ok");
const model = "gpt-6.1-sol";
const problems = [];
const consoleErrors = [];
const expiredImageUrls = new Set();
const offlineImageUrls = new Set();
const remoteRequests = [];
const assetResponses = new Map();

const holdFirstReply = Promise.withResolvers();
let turnNumber = 0;

const RICH_MATH_REPLY = [
	"## Offline Math and Gallery",
	"",
	"Inline $x_i^2 + \\alpha$ and \\(f(x) = O(n)\\) with norm $\\lvert x \\rvert + \\lVert v \\rVert_2$ and script $\\mathscr{L}$, while prices stay $5 or $10 and `echo $HOME` stays code.",
	"",
	"First $a+b$ with `code_1`.",
	"",
	"Second $c+d$ with `code_2`.",
	"",
	"Accents: $\\overline{x+y}$, $\\underline{a+b}$, and $\\cancel{z}$.",
	"",
	"\\begin{equation}",
	"E = mc^2",
	"\\end{equation}",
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
	"Indented code example:",
	"",
	"    $x$",
	"    $$y$$",
	"",
	"Multi-line inline code: `$x$",
	"$y$` stays code.",
	"",
	"- List math:",
	"  $$",
	"  E = mc^2",
	"  $$",
	"- List fenced tex:",
	"",
	"  ```tex",
	"  $x$",
	"  ```",
	"",
	"Post-list formula: $z^2 + 1$.",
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

function lastUserText(input) {
	for (let i = input.length - 1; i >= 0; i -= 1) {
		const item = input[i];
		if (item?.role !== "user") continue;
		if (typeof item.content === "string") return item.content;
		if (Array.isArray(item.content)) {
			return item.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join(" ");
		}
	}
	return "";
}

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

		const latestPrompt = lastUserText(body.input ?? []);
		const hasToolOutput = (body.input ?? []).some((item) => item?.type === "function_call_output");
		const userMsgCount = (body.input ?? []).filter((item) => item?.role === "user").length;

		// Steer-now scenario: first "Compare these" triggers a gated bash call so the test clicks Steer now cleanly.
		if (latestPrompt.includes("Compare these") && userMsgCount === 1 && !hasToolOutput) {
			const cmd = `while [ ! -f "${steerGateFile}" ]; do sleep 0.05; done; echo gate-released`;
			const call = {
				type: "function_call",
				id: "fc_steer_1",
				call_id: "call_steer_1",
				name: "bash",
				arguments: JSON.stringify({ command: cmd, description: "Wait for steer gate" }),
			};
			emit({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [call],
					usage: { input_tokens: 20, output_tokens: 15 },
				},
			});
			res.end();
			return;
		}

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
		page.on("console", (msg) => {
			if (msg.type() === "error") consoleErrors.push({ text: msg.text(), url: msg.location().url });
		});
		page.on("request", (request) => {
			const url = request.url();
			if (/^https?:/i.test(url) && !url.startsWith(webServer.baseUrl)) {
				remoteRequests.push(url);
			}
		});
		page.on("response", (response) => {
			try {
				const parsed = new URL(response.url());
				if (parsed.pathname === "/Temml-Local.css" || parsed.pathname === "/Temml.woff2") {
					assetResponses.set(parsed.pathname, {
						status: response.status(),
						contentType: response.headers()["content-type"] ?? "",
					});
				}
			} catch {
				// ignore non-URL responses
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

	// Copy and Save actions are enabled once loaded and export the current image
	const copyBtn = lightbox.getByRole("button", { name: "Copy image" });
	const saveBtn = lightbox.getByRole("button", { name: "Save image" });
	await expect(copyBtn).toBeEnabled();
	await expect(saveBtn).toBeEnabled();
	await page.evaluate(() => {
		window.__copiedImageTypes = [];
		const clip = navigator.clipboard ?? {};
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				...clip,
				write: async (items) => {
					for (const item of items) {
						window.__copiedImageTypes.push(...item.types);
					}
				},
			},
		});
	});
	await copyBtn.click();
	await expect(copyBtn).toHaveText("Copied");
	assert.deepEqual(await page.evaluate(() => window.__copiedImageTypes), ["image/png"]);
	const [download] = await Promise.all([page.waitForEvent("download"), saveBtn.click()]);
	assert.match(download.suggestedFilename(), /\.png$/i);
	await expect(saveBtn).toHaveText("Saved");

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
	page.on("response", (response) => {
		if (expiredTicket && response.status() === 401 && new URL(response.url()).pathname === "/api/artifact-image") {
			expiredImageUrls.add(response.url());
		}
	});
	await page.route("**/api/artifact-image?**", async (route) => {
		if (!expiredTicket) {
			expiredTicket = new URL(route.request().url()).searchParams.get("ticket");
			ticketClock += 301_000;
		}
		await route.continue();
	});
	holdFirstReply.resolve();
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });

	// 3. Verify offline MathML rendering, Temml-Local.css + Temml.woff2, lexical boundaries, layout geometry, and fallbacks
	await expect(firstAssistant.locator("math").first()).toBeVisible();
	await expect.poll(() => assetResponses.get("/Temml-Local.css")?.status).toBe(200);
	assert.match(assetResponses.get("/Temml-Local.css")?.contentType ?? "", /text\/css/);
	await expect.poll(() => assetResponses.get("/Temml.woff2")?.status).toBe(200);
	assert.match(assetResponses.get("/Temml.woff2")?.contentType ?? "", /font\/woff2/);

	const mathAudit = await firstAssistant.evaluate(async (rootEl) => {
		await document.fonts.ready;
		const temmlFontLoaded = Array.from(document.fonts).some(
			(f) => f.family.replace(/['"]/g, "") === "Temml" && f.status === "loaded",
		);
		const maths = Array.from(rootEl.querySelectorAll("math"));
		const allMathMlNs = maths.every((m) => m.namespaceURI === "http://www.w3.org/1998/Math/MathML");
		const allAnnotated = maths.every((m) => Boolean(m.querySelector('annotation[encoding="application/x-tex"]')));
		const noMathInCode = rootEl.querySelectorAll("pre math, code math").length === 0;
		const noPlaceholderLeak = !rootEl.textContent?.includes("FHTMATH");
		const codeTexts = Array.from(rootEl.querySelectorAll("pre code, p code")).map((el) => el.textContent ?? "");
		const hasIndentedCode = codeTexts.some((t) => t.includes("$x$") && t.includes("$$y$$"));
		const hasMultilineInlineCode = codeTexts.some((t) => t.includes("$x$") && t.includes("$y$"));
		const hasListFencedTex = Array.from(rootEl.querySelectorAll("li pre code")).some((el) => (el.textContent ?? "").trim() === "$x$");
		const hasPostListMath = Array.from(rootEl.querySelectorAll("[data-math-raw]")).some(
			(el) => el.getAttribute("data-math-raw") === "$z^2 + 1$",
		);

		const overlineEl = rootEl.querySelector(".tml-overline");
		const overlineStyled = Boolean(
			overlineEl &&
			getComputedStyle(overlineEl).borderTopStyle !== "none" &&
			Number.parseFloat(getComputedStyle(overlineEl).borderTopWidth) > 0,
		);
		const underlineEl = rootEl.querySelector(".tml-underline");
		const underlineStyled = Boolean(
			underlineEl &&
			getComputedStyle(underlineEl).borderBottomStyle !== "none" &&
			Number.parseFloat(getComputedStyle(underlineEl).borderBottomWidth) > 0,
		);
		const cancelEl = rootEl.querySelector(".tml-cancel.upstrike");
		const cancelStyle = cancelEl ? getComputedStyle(cancelEl) : null;
		const cancelStyled = Boolean(
			cancelStyle &&
			cancelStyle.position === "absolute" &&
			cancelStyle.clipPath.startsWith("polygon("),
		);
		const eqnEl = rootEl.querySelector(".tml-eqn");
		const eqnBeforeContent = eqnEl ? getComputedStyle(eqnEl, "::before").content : "";
		const eqnNumbered = Boolean(eqnEl && eqnBeforeContent && eqnBeforeContent !== "none" && eqnBeforeContent !== '""');

		const frac = rootEl.querySelector("mfrac");
		const numRect = frac?.children[0]?.getBoundingClientRect();
		const denRect = frac?.children[1]?.getBoundingClientRect();
		const fracStacked = Boolean(numRect && denRect && numRect.bottom <= denRect.top + 1);
		const mtable = Array.from(rootEl.querySelectorAll("mtable")).find(
			(t) => t.querySelectorAll("mtr").length >= 2 && t.querySelector("mtr")?.children.length >= 2,
		);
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
			temmlFontLoaded,
			allMathMlNs,
			allAnnotated,
			noMathInCode,
			noPlaceholderLeak,
			hasIndentedCode,
			hasMultilineInlineCode,
			hasListFencedTex,
			hasPostListMath,
			overlineStyled,
			underlineStyled,
			cancelStyled,
			eqnNumbered,
			eqnBeforeContent,
			fracStacked,
			matrixOk,
			tableColCounts,
			fallbacks,
			noAnchorInjection,
		};
	});
	assert.ok(mathAudit.count >= 14, `expected >=14 MathML formulas, got ${mathAudit.count}`);
	assert.equal(mathAudit.temmlFontLoaded, true, "Temml.woff2 font face should be loaded");
	assert.equal(mathAudit.allMathMlNs, true);
	assert.equal(mathAudit.allAnnotated, true);
	assert.equal(mathAudit.noMathInCode, true);
	assert.equal(mathAudit.noPlaceholderLeak, true, "must never leak private math placeholders");
	assert.equal(mathAudit.hasIndentedCode, true, "4-space indented code must keep literal $x$ and $$y$$");
	assert.equal(mathAudit.hasMultilineInlineCode, true, "multi-line backtick inline code must keep literal $x$ and $y$");
	assert.equal(mathAudit.hasListFencedTex, true, "fenced tex inside list must keep literal $x$");
	assert.equal(mathAudit.hasPostListMath, true, "legitimate math after list must still render");
	assert.equal(mathAudit.overlineStyled, true, "Temml-Local.css must style .tml-overline");
	assert.equal(mathAudit.underlineStyled, true, "Temml-Local.css must style .tml-underline");
	assert.equal(mathAudit.cancelStyled, true, "Temml-Local.css must style .upstrike/.tml-cancel");
	assert.equal(mathAudit.eqnNumbered, true, `Temml-Local.css must number .tml-eqn::before, got ${mathAudit.eqnBeforeContent}`);
	assert.equal(mathAudit.fracStacked, true);
	assert.equal(mathAudit.matrixOk, true);
	assert.deepEqual(mathAudit.tableColCounts, [2, 2, 2, 2]);
	assert.equal(mathAudit.noAnchorInjection, true);
	assert.ok(mathAudit.fallbacks.includes("\\unknownmacro{x}"));
	assert.ok(mathAudit.fallbacks.includes("\\href{javascript:alert(1)}{x}"));
	await expect(firstAssistant).toContainText("$5 or $10");
	await expect(firstAssistant).toContainText("tea $5 and cake $7");

	// 3b. Unified Copy + Quote for SINGLE MathML character selection inside $x_i^2 + \alpha$
	const singleCharCopy = await firstAssistant.evaluate((rootEl) => {
		const mathSpan = Array.from(rootEl.querySelectorAll("[data-math-raw]")).find(
			(el) => el.getAttribute("data-math-raw") === "$x_i^2 + \\alpha$",
		);
		const miText = mathSpan?.querySelector("mi")?.firstChild;
		if (!mathSpan || !miText) return null;
		const range = document.createRange();
		range.setStart(miText, 0);
		range.setEnd(miText, 1);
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
		mathSpan.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: dt }));
		return captured;
	});
	assert.equal(singleCharCopy, "$x_i^2 + \\alpha$", "single MathML char Copy must return full original TeX");

	// Keep the exact same single-char MathML selection and click the assistant Quote button!
	await page.locator("article.message.assistant").first().locator(".message-quote").click();
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(1);
	await page.locator("#composer-quotes .quote-source-toggle").click();
	await expect(page.locator("#prompt")).toHaveValue("> Quoted reply:\n> $x_i^2 + \\alpha$\n\n");
	await page.locator("#composer-quotes .quote-pill-remove").click();
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(0);

	// 3c. Unified Copy + Quote for MULTI-PARAGRAPH selection containing math + inline code
	const multiParaCopy = await firstAssistant.evaluate((rootEl) => {
		const paras = Array.from(rootEl.querySelectorAll("p"));
		const firstP = paras.find((p) => (p.textContent ?? "").startsWith("First "));
		const secondP = paras.find((p) => (p.textContent ?? "").startsWith("Second "));
		if (!firstP || !secondP) return null;
		const range = document.createRange();
		range.setStart(firstP.firstChild, 0);
		range.setEnd(secondP.lastChild, secondP.lastChild.textContent.length);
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
		firstP.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: dt }));
		return captured;
	});
	assert.equal(
		multiParaCopy,
		"First $a+b$ with code_1.\n\nSecond $c+d$ with code_2.",
		"multi-paragraph Copy with math must preserve paragraph breaks and original TeX",
	);

	// Quote the exact same multi-paragraph selection -> must preserve Markdown inline code, paragraphs, and original TeX!
	await page.locator("article.message.assistant").first().locator(".message-quote").click();
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(1);
	await page.locator("#composer-quotes .quote-source-toggle").click();
	await expect(page.locator("#prompt")).toHaveValue(
		"> Quoted reply:\n> First $a+b$ with `code_1`.\n>\n> Second $c+d$ with `code_2`.\n\n",
	);
	await page.locator("#composer-quotes .quote-pill-remove").click();
	await expect(page.locator("#composer-quotes .quote-pill")).toHaveCount(0);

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

	// 5. Second turn + Rewind + Replacement turn + Reload + Cold restart
	const imgFour = makePng(160, 160, 200, 180, 40);
	await page.locator("#image-picker").setInputFiles([
		{ name: "four.png", mimeType: "image/png", buffer: imgFour },
	]);
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(1);
	await page.locator("#prompt").fill("Temporary second turn");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("article.message.user")).toHaveCount(2);
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });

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

	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });

	await expect(page.locator("#composer-chips .composer-image-thumb")).toHaveCount(1);
	await page.locator("#composer-chips .composer-image-preview").first().click();
	const reloadedLightbox = page.getByRole("dialog", { name: "Image preview" });
	await expect(reloadedLightbox).toBeVisible();
	await expect.poll(() => reloadedLightbox.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(160);
	await page.keyboard.press("Escape");
	await expect(reloadedLightbox).toHaveCount(0);

	await expect(page.locator("article.message.user")).toHaveCount(1);
	await page.locator("article.message.user .user-image-trigger").first().scrollIntoViewIfNeeded();
	await expect(page.locator("article.message.user .user-image-thumb")).toHaveCount(3);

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

	// Cold web server restart -> verify restored rewind turns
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
			offlineImageUrls.add(route.request().url());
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

	// 6. Real Steer now (queued: true) with 3 identical-text user turns A/B/C -> cold restart recovery!
	await fresh2.page.locator("#new-session").click();
	await expect(fresh2.page.locator("#prompt")).toBeVisible();
	const steerImgA = makePng(310, 120, 210, 60, 60);
	const steerImgB = makePng(170, 250, 60, 210, 90);
	const steerImgC = makePng(230, 190, 60, 90, 210);

	await fresh2.page.locator("#image-picker").setInputFiles([
		{ name: "steer-a.png", mimeType: "image/png", buffer: steerImgA },
	]);
	await expect(fresh2.page.locator("#composer-chips .composer-image-thumb")).toHaveCount(1);
	await fresh2.page.locator("#prompt").fill("Compare these");
	await fresh2.page.locator("#prompt").press("Enter");

	// Wait until the gated bash tool call is running and running controls are visible
	await expect(fresh2.page.locator("#steer-now")).toBeVisible({ timeout: 15000 });
	await fresh2.page.locator("#image-picker").setInputFiles([
		{ name: "steer-b.png", mimeType: "image/png", buffer: steerImgB },
	]);
	await expect(fresh2.page.locator("#composer-chips .composer-image-thumb")).toHaveCount(1);
	await fresh2.page.locator("#prompt").fill("Compare these");
	await fresh2.page.locator("#send").click();

	// Release the bash tool call so steered message B is delivered cleanly at the Bash boundary
	await expect(fresh2.page.locator("#composer-chips .composer-image-chip")).toHaveCount(0, { timeout: 10000 });
	await writeFile(steerGateFile, "go\n");
	await expect(fresh2.page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });
	await expect(fresh2.page.locator("article.message.user")).toHaveCount(2);

	// Send third identical-text message with image C
	await fresh2.page.locator("#image-picker").setInputFiles([
		{ name: "steer-c.png", mimeType: "image/png", buffer: steerImgC },
	]);
	await expect(fresh2.page.locator("#composer-chips .composer-image-thumb")).toHaveCount(1);
	await fresh2.page.locator("#prompt").fill("Compare these");
	await fresh2.page.locator("#prompt").press("Enter");
	await expect(fresh2.page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });
	await expect(fresh2.page.locator("article.message.user")).toHaveCount(3);
	const steerSid = await fresh2.page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	await fresh2.context.close();

	// Create a headless native-embedded transcript session (no messages.json, no images/, no journal.jsonl)
	const headlessId = "headless-native-smoke";
	const headlessDir = join(home, "sessions", headlessId);
	const headlessImg = makePng(215, 145, 240, 140, 40);
	await mkdir(join(headlessDir, ".state"), { recursive: true });
	await mkdir(join(headlessDir, "log"), { recursive: true });
	await writeFile(
		join(headlessDir, "session.json"),
		JSON.stringify({
			id: headlessId,
			title: "Headless native image check",
			created: Date.now() / 1000,
		}),
	);
	await writeFile(
		join(headlessDir, "config.json"),
		JSON.stringify({
			id: headlessId,
			provider: "openai-responses",
			model,
			workdir: project,
			api_base: `http://127.0.0.1:${fakePort}`,
			auth: "none",
		}),
	);
	await writeFile(
		join(headlessDir, "transcript.json"),
		JSON.stringify({
			items: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Headless native image check" },
						{ type: "input_image", image_url: `data:image/png;base64,${headlessImg.toString("base64")}` },
					],
				},
				{ role: "assistant", content: [{ type: "output_text", text: "Headless reply ok." }] },
			],
		}),
	);

	// Full cold web server restart + fresh browser context -> verify Steer now A/B/C + headless native recovery!
	await webServer.close();
	webServer = await startWebServer({
		host: "127.0.0.1",
		port: 0,
		projectDir: project,
		stateFile: join(root, "state", "desktop-state.json"),
	});
	const fresh3 = await openTempContext();
	const steerTurns = fresh3.page.locator("article.message.user");
	await expect(steerTurns).toHaveCount(3);
	for (const [idx, expectedWidth] of [[0, 310], [1, 170], [2, 230]]) {
		const turn = steerTurns.nth(idx);
		await expect(turn.locator(".user-image-thumb")).toHaveCount(1);
		await expect(turn).not.toContainText("[1 image]");
		await turn.locator(".user-image-trigger").first().click();
		const lb = fresh3.page.getByRole("dialog", { name: "Image preview" });
		await expect(lb).toBeVisible();
		await expect.poll(() => lb.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(expectedWidth);
		await fresh3.page.keyboard.press("Escape");
		await expect(lb).toHaveCount(0);
	}

	// Verify headless native-embedded transcript session opens and displays real image (no messages.json)
	const openedHeadless = await fresh3.page.evaluate(async (id) => {
		const reply = await window.freehand.openSession(id);
		return reply.ok;
	}, headlessId);
	assert.equal(openedHeadless, true);
	await fresh3.page.reload({ waitUntil: "domcontentloaded" });
	await expect(fresh3.page.locator("#phase")).toHaveText("Ready", { timeout: 15000 });
	const headlessUser = fresh3.page.locator("article.message.user").first();
	await expect(headlessUser).toContainText("Headless native image check");
	await expect(headlessUser).not.toContainText("[1 image]");
	await expect(headlessUser.locator(".user-image-thumb")).toHaveCount(1);
	await headlessUser.locator(".user-image-trigger").first().click();
	const headlessLb = fresh3.page.getByRole("dialog", { name: "Image preview" });
	await expect(headlessLb).toBeVisible();
	await expect.poll(() => headlessLb.locator(".image-lightbox-img").evaluate((el) => el.naturalWidth)).toBe(215);
	await fresh3.page.keyboard.press("Escape");

	// 7. Verify scoped image endpoint rejects traversal, cross-session, invalid transcript refs, and missing hashes
	const hostileChecks = await fresh3.page.evaluate(async ([sessionId, sId]) => {
		return await Promise.all([
			window.freehand.sessionImage(sessionId, { kind: "stored", file: "../config.json", name: "x" }),
			window.freehand.sessionImage("other-session-id", { kind: "stored", file: "0001.png", name: "x" }),
			window.freehand.sessionImage(sessionId, { kind: "draft", hash: "0".repeat(64), name: "x" }),
			window.freehand.sessionImage(sessionId, { kind: "draft", hash: "../outside", name: "x" }),
			window.freehand.sessionImage(sId, { kind: "transcript", itemIndex: -1, imageIndex: 0, name: "x" }),
			window.freehand.sessionImage(sId, { kind: "transcript", itemIndex: 999, imageIndex: 0, name: "x" }),
		]);
	}, [sid, steerSid]);
	assert.ok(hostileChecks.every((reply) => !reply.ok), `hostile sessionImage succeeded: ${JSON.stringify(hostileChecks)}`);

	// 8. Verify steer journal recorded queued:true, zero data URL / draft hash leakage into journal.jsonl, zero remote requests, zero console errors
	const steerJournalRaw = await readFile(join(home, "sessions", steerSid, "log", "journal.jsonl"), "utf8");
	assert.match(steerJournalRaw, /"queued":true/);
	assert.ok(!steerJournalRaw.includes("data:image/"), "steer journal.jsonl must never contain base64 image data");
	assert.ok(!steerJournalRaw.includes("ui-image-"), "steer journal.jsonl must never contain UI draft image paths");

	const sessionDirs = await readdir(join(home, "sessions"));
	for (const dirName of sessionDirs) {
		try {
			const raw = await readFile(join(home, "sessions", dirName, "log", "journal.jsonl"), "utf8");
			assert.ok(!raw.includes("data:image/"), `${dirName}/journal.jsonl must never contain base64 image data`);
			assert.ok(!raw.includes("ui-image-"), `${dirName}/journal.jsonl must never contain UI draft image paths`);
		} catch {
			// headless-native-smoke has no journal.jsonl
		}
	}
	assert.deepEqual(remoteRequests, [], `unexpected remote requests: ${remoteRequests.join(", ")}`);
	assert.ok(expiredImageUrls.size >= 1 && expiredImageUrls.size <= 2);
	assert.ok(offlineImageUrls.size >= 1);
	const unexpectedConsoleErrors = consoleErrors.filter(({ text, url }) =>
		!(expiredImageUrls.has(url) && text.includes("401 (Unauthorized)")) &&
		!(offlineImageUrls.has(url) && text.includes("ERR_INTERNET_DISCONNECTED"))
	);
	assert.deepEqual(unexpectedConsoleErrors.map(({ text }) => text), []);
	assert.deepEqual(problems, [], `page/server errors: ${problems.map(String).join("; ")}`);

	await fresh3.context.close();
	console.log("rich-messages-smoke ok");
} finally {
	if (browser) await browser.close().catch(() => {});
	if (webServer) await webServer.close().catch(() => {});
	fakeApi.close();
	await rm(root, { recursive: true, force: true });
}
