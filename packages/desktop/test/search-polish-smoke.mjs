import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { createSession } from "@freehandts/host";
import { startWebServer } from "../dist/web-server.js";

const root = await mkdtemp(join(tmpdir(), "freehand-search-polish-smoke-"));
const home = join(root, "home");
const project = join(root, "demo-project");
const model = "gpt-6.1-sol";
const problems = [];
const consoleErrors = [];

const fakeApi = createServer((req, res) => {
	if (req.url === "/models") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: model }] }));
		return;
	}
	res.writeHead(404);
	res.end();
});

async function seedSession({ title, userText, assistantText, updatedTs }) {
	const s = createSession({ cwd: project, homeDir: home, surface: "graphical", sandbox: "host" });
	const sessionMeta = JSON.parse(await (await import("node:fs/promises")).readFile(join(s.dir, "session.json"), "utf8"));
	sessionMeta.title = title;
	await writeFile(join(s.dir, "session.json"), `${JSON.stringify(sessionMeta, null, 1)}\n`, "utf8");
	await mkdir(join(s.dir, "log"), { recursive: true });
	await mkdir(join(s.dir, ".state"), { recursive: true });
	const journal = [
		{ ts: updatedTs - 2, turn: 1, kind: "user", text: userText, images: 0 },
		{ ts: updatedTs - 1, turn: 1, kind: "assistant", text: assistantText },
	];
	await writeFile(join(s.dir, "log", "journal.jsonl"), `${journal.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
	await writeFile(join(s.dir, "messages.json"), `${JSON.stringify([{ time: updatedTs, text: userText }], null, 1)}\n`, "utf8");
	await writeFile(
		join(s.dir, "transcript.json"),
		JSON.stringify({
			provider: "openai-responses",
			items: [
				{ role: "user", content: [{ type: "input_text", text: userText }] },
				{ role: "assistant", content: [{ type: "output_text", text: assistantText }] },
			],
		}),
		"utf8",
	);
	await writeFile(
		join(s.dir, ".state", "meta.json"),
		JSON.stringify({ turn: 1, status: "idle", model_calls: 1, input_tokens: 10, output_tokens: 10, cost_usd: 0.001, cost_known: true }),
		"utf8",
	);
	return s.id;
}

let webServer;
let browser;
const prevHome = process.env["FREEHANDTS_HOME"];

try {
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${fakeApi.address().port}`,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	}));

	const baseTs = 1_700_000_000;
	const shortHitId = await seedSession({
		title: "Release checklist",
		userText: "Check final status",
		assistantText: "All done, nothing else.",
		updatedTs: baseTs + 100,
	});
	const longHitId = await seedSession({
		title: "Release checklist",
		userText: "Check long output",
		assistantText: `${"x".repeat(200)} Needle at the end`,
		updatedTs: baseTs + 99,
	});
	const xssHitId = await seedSession({
		title: "Escaping check",
		userText: "Check HTML escaping",
		assistantText: '<img src=x onerror="window.__xss=1"> [literal]+(check) & safe',
		updatedTs: baseTs + 98,
	});
	const unicodeHitId = await seedSession({
		title: "Unicode check",
		userText: "Check unicode search",
		assistantText: "İSTANBUL 🚀🚀🚀 中文关键词搜索测试",
		updatedTs: baseTs + 97,
	});

	// Add 16 filler sessions so BOTH #jump-list (max-height: 300px) and #sessions overflow their scrollports!
	const fillerIds = [];
	for (let i = 1; i <= 16; i += 1) {
		fillerIds.push(await seedSession({
			title: `Overflow filler session ${String(i).padStart(2, "0")}`,
			userText: `Filler prompt ${i}`,
			assistantText: `Filler reply number ${i}.`,
			updatedTs: baseTs + (90 - i),
		}));
	}

	process.env["FREEHANDTS_HOME"] = home;
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project });

	try {
		browser = await chromium.launch({ headless: true });
	} catch {
		browser = await chromium.launch({ channel: "chrome", headless: true });
	}
	const context = await browser.newContext({ viewport: { width: 1280, height: 520 } });
	const page = await context.newPage();
	page.on("pageerror", (error) => problems.push(error));
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});

	await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// 1. Sidebar search (#174): open on-demand filter, check short match, long-line trimming, HTML/XSS safety, Unicode, and title highlight
	await page.locator("#toggle-sidebar-filter").click();
	const filter = page.locator("#sidebar-filter");
	await filter.fill("nothing else");
	const sidebarShortLine = page.locator(`#sessions button[data-session-id="${shortHitId}"].hit .session-search-line`);
	await expect(sidebarShortLine).toBeVisible({ timeout: 10_000 });
	assert.deepEqual(
		await sidebarShortLine.evaluate((el) => ({
			text: el.textContent,
			marks: [...el.querySelectorAll("mark")].map((m) => ({
				text: m.textContent,
				childElements: m.childElementCount,
			})),
		})),
		{ text: "All done, nothing else.", marks: [{ text: "nothing else", childElements: 0 }] },
	);

	// Long line in narrow sidebar uses leadChars = 12 so the match is kept in view
	await filter.fill("needle");
	const sidebarLongLine = page.locator(`#sessions button[data-session-id="${longHitId}"].hit .session-search-line`);
	await expect(sidebarLongLine).toBeVisible({ timeout: 10_000 });
	assert.deepEqual(
		await sidebarLongLine.evaluate((el) => [el.textContent, el.querySelector("mark")?.textContent]),
		[`…${"x".repeat(11)} Needle at the end`, "Needle"],
	);

	// HTML/XSS metacharacters rendered strictly via DOM text nodes (no injected <img>, no script)
	await filter.fill("<img src=x");
	const sidebarXssLine = page.locator(`#sessions button[data-session-id="${xssHitId}"].hit .session-search-line`);
	await expect(sidebarXssLine).toBeVisible({ timeout: 10_000 });
	assert.equal(await sidebarXssLine.locator("mark").textContent(), "<img src=x");
	assert.equal(await page.locator("#sessions img").count(), 0);
	assert.equal(await page.evaluate(() => Boolean(window.__xss)), false);

	// Unicode CJK + Emoji + Turkish İ
	await filter.fill("中文关键词");
	const sidebarUnicodeLine = page.locator(`#sessions button[data-session-id="${unicodeHitId}"].hit .session-search-line`);
	await expect(sidebarUnicodeLine).toBeVisible({ timeout: 10_000 });
	assert.equal(await sidebarUnicodeLine.locator("mark").textContent(), "中文关键词");
	assert.ok((await sidebarUnicodeLine.textContent())?.includes("中文关键词搜索测试"));

	// Title match highlights in .session-title
	await filter.fill("Release checklist");
	const titleMarks = page.locator(`#sessions button[data-session-id="${shortHitId}"] .session-title mark`);
	await expect(titleMarks).toHaveText("Release checklist");

	// Escape clears sidebar filter and preserves focus on #sidebar-filter
	await filter.press("Escape");
	await expect(filter).toHaveValue("");
	await expect(filter).toBeFocused();

	// Sidebar keyboard navigation scrolls selected item into view
	const sidebarOverflows = await page.locator("#sessions").evaluate((el) => el.scrollHeight > el.clientHeight);
	assert.equal(sidebarOverflows, true, "Expected #sessions to overflow vertically for scroll check");
	await filter.press("ArrowDown");
	await page.keyboard.press("End");
	const sidebarEndState = await page.locator("#sessions").evaluate((list) => {
		const active = document.activeElement;
		const rows = [...list.querySelectorAll(".session-item")];
		const lastRow = rows.at(-1);
		const listRect = list.getBoundingClientRect();
		const activeRect = active?.getBoundingClientRect();
		return {
			isSessionItem: Boolean(active?.matches(".session-item")),
			sessionId: active?.getAttribute("data-session-id"),
			lastRowId: lastRow?.getAttribute("data-session-id") ?? null,
			scrollTop: list.scrollTop,
			inView: Boolean(activeRect && activeRect.top >= listRect.top - 1 && activeRect.bottom <= listRect.bottom + 1),
		};
	});
	assert.equal(sidebarEndState.isSessionItem, true);
	assert.equal(sidebarEndState.sessionId, sidebarEndState.lastRowId);
	assert.ok(sidebarEndState.scrollTop > 0);
	assert.equal(sidebarEndState.inView, true, "Expected End-focused sidebar row to scroll into view");

	// 2. Go anywhere (#172): matched conversation line under title, mark highlighting, escaping, Unicode, keyboard & scrollIntoView
	await page.locator("#jump-palette").click();
	await expect(page.locator("#jump-dialog")).toBeVisible();
	const jumpInput = page.locator("#jump-input");
	await expect(jumpInput).toBeFocused();

	// Confirm #jump-list overflows and ArrowUp wraps to the last item & scrolls it into view
	const jumpOverflows = await page.locator("#jump-list").evaluate((el) => el.scrollHeight > el.clientHeight);
	assert.equal(jumpOverflows, true, "Expected #jump-list to overflow vertically for scroll check");
	await jumpInput.press("ArrowUp");
	const jumpWrapState = await page.locator("#jump-list").evaluate((list) => {
		const selected = list.querySelector('.palette-item[aria-selected="true"]');
		const input = document.getElementById("jump-input");
		const listRect = list.getBoundingClientRect();
		const selRect = selected?.getBoundingClientRect();
		return {
			selectedId: selected?.id ?? null,
			lastId: list.lastElementChild?.id ?? null,
			activeDescendant: input?.getAttribute("aria-activedescendant") ?? null,
			scrollTop: list.scrollTop,
			inView: Boolean(selRect && selRect.top >= listRect.top - 1 && selRect.bottom <= listRect.bottom + 1),
		};
	});
	assert.equal(jumpWrapState.selectedId, jumpWrapState.lastId);
	assert.equal(jumpWrapState.activeDescendant, jumpWrapState.selectedId);
	assert.ok(jumpWrapState.scrollTop > 0, "Expected ArrowUp wrap to scroll #jump-list down");
	assert.equal(jumpWrapState.inView, true, "Expected selected Go anywhere option to be scrolled into view");

	// ArrowDown wraps back to option 0 and scrolls back to top
	await jumpInput.press("ArrowDown");
	const jumpTopState = await page.locator("#jump-list").evaluate((list) => ({
		selectedId: list.querySelector('.palette-item[aria-selected="true"]')?.id ?? null,
		scrollTop: list.scrollTop,
	}));
	assert.equal(jumpTopState.selectedId, "jump-option-0");
	assert.equal(jumpTopState.scrollTop, 0);

	// Short body match in Go anywhere: snippet rendered directly under title inside .palette-item-main
	await jumpInput.fill("Nothing else");
	const jumpShortHit = page.locator("#jump-list .palette-item.hit").first();
	await expect(jumpShortHit.locator(".palette-item-snippet mark")).toBeVisible({ timeout: 10_000 });
	const jumpShortInfo = await jumpShortHit.evaluate((row) => {
		const title = row.querySelector(".palette-item-title");
		const snippet = row.querySelector(".palette-item-snippet");
		const mark = snippet?.querySelector("mark");
		const titleRect = title?.getBoundingClientRect();
		const snippetRect = snippet?.getBoundingClientRect();
		return {
			title: title?.textContent ?? "",
			snippetText: snippet?.textContent ?? "",
			markText: mark?.textContent ?? "",
			insideMain: Boolean(row.querySelector(".palette-item-main")?.contains(snippet)),
			stackedBelowTitle: Boolean(titleRect && snippetRect && snippetRect.top >= titleRect.bottom - 1),
		};
	});
	assert.deepEqual(jumpShortInfo, {
		title: "Release checklist",
		snippetText: "All done, nothing else.",
		markText: "nothing else",
		insideMain: true,
		stackedBelowTitle: true,
	});

	// Long line in Go anywhere uses leadChars = 24
	await jumpInput.fill("needle");
	const jumpLongHit = page.locator("#jump-list .palette-item.hit .palette-item-snippet").first();
	await expect(jumpLongHit.locator("mark")).toBeVisible({ timeout: 10_000 });
	assert.deepEqual(
		await jumpLongHit.evaluate((el) => [el.textContent, el.querySelector("mark")?.textContent]),
		[`…${"x".repeat(23)} Needle at the end`, "Needle"],
	);

	// Escaping & Unicode in Go anywhere
	await jumpInput.fill("<img src=x");
	const jumpXssMark = page.locator("#jump-list .palette-item.hit .palette-item-snippet mark").first();
	await expect(jumpXssMark).toHaveText("<img src=x", { timeout: 10_000 });
	assert.equal(await page.locator("#jump-list img").count(), 0);
	assert.equal(await page.evaluate(() => Boolean(window.__xss)), false);

	await jumpInput.fill("中文关键词");
	const jumpUnicodeMark = page.locator("#jump-list .palette-item.hit .palette-item-snippet mark").first();
	await expect(jumpUnicodeMark).toHaveText("中文关键词", { timeout: 10_000 });

	// Keyboard Enter opens the selected Go anywhere result cleanly
	await jumpInput.fill("nothing else");
	await expect(page.locator("#jump-list .palette-item.hit .palette-item-snippet mark")).toHaveText("nothing else", { timeout: 10_000 });
	await jumpInput.press("Enter");
	await expect(page.locator("#jump-dialog")).toBeHidden();
	await expect(page.locator("#timeline")).toContainText("All done, nothing else.", { timeout: 10_000 });

	assert.deepEqual(problems, []);
	assert.deepEqual(consoleErrors, []);
	console.log("search-polish-smoke ok");
} finally {
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	await browser?.close().catch(() => {});
	await webServer?.close().catch(() => {});
	await new Promise((done) => fakeApi.close(done));
	await rm(root, { recursive: true, force: true });
}
