import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { startWebServer } from "../dist/web-server.js";

function makePng(width, height, r, g, b) {
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
	ihdr[8] = 8;
	ihdr[9] = 2;
	const rowLen = 1 + width * 3;
	const raw = Buffer.alloc(rowLen * height);
	for (let y = 0; y < height; y += 1) {
		const off = y * rowLen;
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

const root = await mkdtemp(join(tmpdir(), "fht-wave2-ux-smoke-"));
const home = join(root, "home");
const externalDir = join(root, "external");
const model = "gpt-6.1-sol";
const pageErrors = [];
const heldReplies = [];

const modelServer = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const lastUser = payload.input?.findLast((item) => item.role === "user");
	const lastText = Array.isArray(lastUser?.content)
		? lastUser.content.find((p) => p.type === "input_text")?.text ?? ""
		: String(lastUser?.content ?? "");

	res.writeHead(200, { "Content-Type": "text/event-stream" });
	const finish = (text) =>
		res.end(
			"data: " +
				JSON.stringify({
					type: "response.completed",
					response: {
						model,
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
						usage: { input_tokens: 32, output_tokens: 8 },
					},
				}) +
				"\n\n",
		);
	if (lastText.includes("HOLD_BACKGROUND")) {
		heldReplies.push(() => finish("Background session finished."));
		return;
	}
	finish("Acknowledged.");
});

let web = null;
let browser = null;

try {
	await mkdir(home, { recursive: true });
	await mkdir(externalDir, { recursive: true });
	const reportDoc = join(externalDir, "报告.doc");
	const sheetFile = join(externalDir, "budget 2026.xlsx");
	await writeFile(reportDoc, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
	await writeFile(sheetFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]));

	modelServer.listen(0, "127.0.0.1");
	await once(modelServer, "listening");

	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model,
			api_base: `http://127.0.0.1:${modelServer.address().port}`,
			auth: "none",
			sandbox: "host",
			progress_updates: false,
			session_titles: "off",
		}),
		"utf8",
	);

	process.env.FREEHANDTS_HOME = home;
	web = await startWebServer({ host: "127.0.0.1", port: 0, homeDir: home });
	try {
		browser = await chromium.launch({ headless: true });
	} catch {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	}
	const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
	const page = await context.newPage();
	page.on("pageerror", (err) => pageErrors.push(err.message));

	await page.goto(web.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// Start a conversation so composer attachments and session rail are active.
	await page.locator("#new-session").click();
	const prompt = page.locator("#prompt");
	await expect(prompt).toBeVisible();

	// 1. Shift+Enter at the end of a long wrapped draft & ordered list keeps the last line in view,
	//    and pressing Shift+Enter again on the empty list marker exits the list cleanly.
	for (const [prefix, expectedSuffix] of [
		["", "\n"],
		["1. ", "\n2. "],
	]) {
		const longDraft = prefix + "A paragraph that wraps across many lines in the composer. ".repeat(90);
		await prompt.focus();
		await prompt.fill(longDraft);
		await prompt.evaluate((el) => {
			el.setSelectionRange(el.value.length, el.value.length);
			el.scrollTop = el.scrollHeight;
		});
		assert.equal(await prompt.evaluate((el) => el.scrollTop > 0), true, "expected long draft to overflow composer");
		await prompt.press("Shift+Enter");
		assert.equal(await prompt.inputValue(), longDraft + expectedSuffix);
		assert.equal(await prompt.evaluate((el) => el.selectionStart === el.value.length), true);
		assert.ok(
			await prompt.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 2),
			"expected bottom line and padding to stay in view at end of draft",
		);
		if (prefix) {
			await prompt.press("Shift+Enter");
			assert.equal(await prompt.inputValue(), longDraft + "\n");
			assert.ok(await prompt.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 2));
		}
	}

	// 2. Shift+Enter in the middle of an 80-line list edits in-place without resetting scrollTop!
	const beforeMid = "- item\n".repeat(40) + "- split";
	const afterMid = " here\n" + "- item\n".repeat(40);
	await prompt.fill(beforeMid + afterMid);
	const midTop = await prompt.evaluate((el, caret) => {
		el.focus();
		el.setSelectionRange(caret, caret);
		el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
		return el.scrollTop;
	}, beforeMid.length);
	assert.ok(midTop > 20, "expected mid-list scrollTop > 20");
	await prompt.press("Shift+Enter");
	assert.equal(await prompt.inputValue(), `${beforeMid}\n- ${afterMid}`);
	assert.equal(await prompt.evaluate((el) => el.selectionStart), beforeMid.length + 3);
	const afterSplitTop = await prompt.evaluate((el) => el.scrollTop);
	assert.ok(
		Math.abs(afterSplitTop - midTop) <= 4,
		`expected mid-list Shift+Enter to preserve scrollTop (${afterSplitTop} vs ${midTop})`,
	);
	await prompt.fill("");

	// 3. Sent user message groups images above file pills above text (and omits placeholder bubble for image-only / file-only)!
	const pngBuffers = [
		makePng(240, 140, 40, 110, 220),
		makePng(240, 140, 220, 90, 50),
		makePng(240, 140, 50, 170, 95),
	];
	await page.locator("#image-picker").setInputFiles([
		{ name: "page-0.png", mimeType: "image/png", buffer: pngBuffers[0] },
		{ name: "page-1.png", mimeType: "image/png", buffer: pngBuffers[1] },
		{ name: "page-2.png", mimeType: "image/png", buffer: pngBuffers[2] },
	]);
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(3);

	// Attach binary Office path card via draft attachment API / formatted path reference, plus prose text.
	await prompt.fill(`${reportDoc}\n\n请核对这三张图`);
	await prompt.press("Enter");
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	const firstUser = page.locator("article.message.user").first();
	await expect(firstUser.locator(".user-attachments .user-images .user-image-thumb")).toHaveCount(3);
	await expect(firstUser.locator(".user-attachments .user-files .user-file-pill")).toHaveCount(1);
	await expect(firstUser.locator(".user-file-name")).toHaveText("报告.doc");
	await expect(firstUser.locator(".message-text")).toHaveText("请核对这三张图");

	for (const [width, height] of [
		[1280, 860],
		[390, 844],
	]) {
		await page.setViewportSize({ width, height });
		if (width === 390) {
			await page.reload({ waitUntil: "domcontentloaded" });
			await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
		}
		await expect(firstUser.locator(".user-images .user-image-thumb")).toHaveCount(3);
		const geometry = await firstUser.evaluate((article) => {
			const imgs = [...article.querySelectorAll(".user-images .user-image-trigger")].map((el) =>
				el.getBoundingClientRect(),
			);
			const fileRect = article.querySelector(".user-files .user-file-pill")?.getBoundingClientRect();
			const textRect = article.querySelector(".message-text")?.getBoundingClientRect();
			const lastImgBottom = Math.max(...imgs.map((r) => r.bottom));
			return {
				imgCount: imgs.length,
				imagesAboveFiles: Boolean(fileRect && lastImgBottom <= fileRect.top + 1),
				filesAboveText: Boolean(fileRect && textRect && fileRect.bottom <= textRect.top + 1),
				noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
			};
		});
		assert.equal(geometry.imgCount, 3);
		assert.equal(geometry.imagesAboveFiles, true, `expected images above file pill at ${width}x${height}`);
		assert.equal(geometry.filesAboveText, true, `expected file pill above text at ${width}x${height}`);
		assert.equal(geometry.noHorizontalOverflow, true, `expected no horizontal overflow at ${width}x${height}`);
	}
	await page.setViewportSize({ width: 1280, height: 860 });

	// Image-only message sends "(see the image)" to model without rendering a placeholder text bubble!
	await page.locator("#image-picker").setInputFiles([
		{ name: "only.png", mimeType: "image/png", buffer: pngBuffers[0] },
	]);
	await expect(page.locator("#composer-chips .composer-image-chip")).toHaveCount(1);
	await prompt.fill("");
	await prompt.press("Enter");
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	const secondUser = page.locator("article.message.user").nth(1);
	await expect(secondUser.locator(".user-attachments .user-images .user-image-thumb")).toHaveCount(1);
	await expect(secondUser.locator(".message-text")).toHaveCount(0);
	assert.equal(await secondUser.locator(".message-quote").isVisible(), false);

	// File-only message renders file pill without an empty .message-text bubble!
	await prompt.fill(`"${sheetFile}"`);
	await prompt.press("Enter");
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });
	const thirdUser = page.locator("article.message.user").nth(2);
	await expect(thirdUser.locator(".user-files .user-file-pill")).toHaveCount(1);
	await expect(thirdUser.locator(".user-file-name")).toHaveText("budget 2026.xlsx");
	await expect(thirdUser.locator(".message-text")).toHaveCount(0);

	// 4. Folded ungrouped conversations section displays working dot, transitions to unread dot (EN + ZH),
	//    hides header dot when expanded, and clears once reviewed!
	const firstSessionId = await page
		.locator("#sessions .session-item[aria-current='true']")
		.getAttribute("data-session-id");
	assert.ok(firstSessionId);

	// Start a second background session that stays running while we switch back to firstSessionId.
	await page.locator("#new-session").click();
	await prompt.fill("HOLD_BACKGROUND 1");
	await prompt.press("Enter");
	await expect(page.locator("#stop")).toBeVisible();
	const bgSession1 = await page
		.locator("#sessions .session-item[aria-current='true']")
		.getAttribute("data-session-id");
	assert.ok(bgSession1 && bgSession1 !== firstSessionId);

	await page.locator(`#sessions .session-item[data-session-id="${firstSessionId}"]`).click();
	await expect(
		page.locator(`#sessions .session-item[data-session-id="${firstSessionId}"]`),
	).toHaveAttribute("aria-current", "true");

	const headingToggle = page.locator("#sessions button.ungrouped-heading-toggle");
	await expect(headingToggle).toHaveAttribute("aria-expanded", "true");
	await expect(headingToggle.locator(".project-group-status-dot")).toHaveCount(0);

	// Fold the section -> working dot appears with count label!
	await headingToggle.click();
	await expect(headingToggle).toHaveAttribute("aria-expanded", "false");
	const statusDot = headingToggle.locator(".project-group-status-dot");
	await expect(statusDot).toBeVisible();
	await expect(statusDot).toHaveClass(/run-dot/);
	await expect(statusDot).toHaveAttribute("aria-label", "1 conversation working");

	// Complete the background turn -> dot transitions from working to unread!
	assert.equal(heldReplies.length, 1);
	heldReplies.shift()();
	await expect(statusDot).toHaveClass(/unread-dot/, { timeout: 10_000 });
	await expect(statusDot).toHaveAttribute("title", "1 conversation finished since you last looked");

	// Switch UI language to Chinese -> localized unread count tooltip updates!
	await page.evaluate((lang) => {
		const sel = document.getElementById("ui-language");
		if (!(sel instanceof HTMLSelectElement)) throw new Error("Missing #ui-language");
		sel.value = lang;
		sel.dispatchEvent(new Event("change", { bubbles: true }));
	}, "zh-CN");
	await expect(statusDot).toHaveAttribute("title", "1 个会话已完成，尚未查看");
	await page.evaluate((lang) => {
		const sel = document.getElementById("ui-language");
		if (!(sel instanceof HTMLSelectElement)) throw new Error("Missing #ui-language");
		sel.value = lang;
		sel.dispatchEvent(new Event("change", { bubbles: true }));
	}, "en");

	// Expand -> header dot disappears while row unread badge is visible; review bgSession1 & fold again -> no dot!
	await headingToggle.click();
	await expect(headingToggle).toHaveAttribute("aria-expanded", "true");
	await expect(headingToggle.locator(".project-group-status-dot")).toHaveCount(0);
	await page.locator(`#sessions .session-item[data-session-id="${bgSession1}"]`).click();
	await expect(
		page.locator(`#sessions .session-item[data-session-id="${bgSession1}"]`),
	).toHaveAttribute("aria-current", "true");
	await headingToggle.click();
	await expect(headingToggle).toHaveAttribute("aria-expanded", "false");
	await expect(headingToggle.locator(".project-group-status-dot")).toHaveCount(0);

	assert.deepEqual(pageErrors, []);
	console.log("Wave 2 workbench UX Playwright smoke passed.");
} finally {
	await browser?.close().catch(() => {});
	await web?.close().catch(() => {});
	modelServer.closeAllConnections();
	await new Promise((done) => modelServer.close(done));
	await rm(root, { recursive: true, force: true });
}
