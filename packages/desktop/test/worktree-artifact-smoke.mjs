import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { chromium } from "playwright-core";
import { startWebServer } from "../dist/web-server.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVu8AAAAASUVORK5CYII=",
	"base64",
);

function git(cwd, ...args) {
	return execFileSync("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
		env: {
			...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
		encoding: "utf8",
	});
}

async function initRepo(dir, file, content) {
	await mkdir(dir, { recursive: true });
	git(dir, "init", "-q");
	await writeFile(join(dir, file), content);
	git(dir, "add", file);
	git(dir, "commit", "-q", "-m", "init");
}

const root = await mkdtemp(join(tmpdir(), "freehand-wt-smoke-"));
const home = join(root, "home");
const mainRepo = join(root, "main-project");
const releaseWt = join(root, "release worktree 中文");
const otherRepo = join(root, "other-repo");
const model = "gpt-6.1-sol";
const problems = [];
const consoleErrors = [];
let allowExpectedBlockedFetch = false;

let notesPath = "";
let imagePath = "";
let otherSecretPath = "";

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
		JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const text = [
			"Worktree artifacts ready:",
			"",
			`- [Release notes](<${notesPath}>)`,
			`- [Other repo private](<${otherSecretPath}>)`,
			"",
			`![Worktree chart](<${imagePath}>)`,
		].join("\n");
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text })}\n\n`);
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
				usage: { input_tokens: 18, output_tokens: 24 },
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
	await initRepo(mainRepo, "a.txt", "main repo file\n");
	await initRepo(otherRepo, "private.md", "# Private other repo\n\nShould stay blocked.\n");
	git(mainRepo, "worktree", "add", "-q", "-b", "release-smoke", releaseWt);

	const docsDir = join(releaseWt, "docs");
	await mkdir(docsDir, { recursive: true });
	notesPath = join(docsDir, "release notes 中文.md");
	imagePath = join(docsDir, "chart 中文.png");
	otherSecretPath = join(otherRepo, "private.md");
	const expectedNotes = "# Release notes\n\nPrepared in an isolated sibling Git worktree.\n";
	await Promise.all([
		writeFile(notesPath, expectedNotes, "utf8"),
		writeFile(imagePath, TINY_PNG),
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
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: mainRepo });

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
			if (allowExpectedBlockedFetch && (msg.text().includes("status of 400") || msg.text().includes("status of 401"))) return;
			consoleErrors.push(msg.text());
		}
	});

	await page.goto(webServer.launchUrl, { waitUntil: "domcontentloaded" });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// Register BOTH the sibling worktree AND the unrelated repo as projects in the workspace
	// so otherProjectDirs includes them both, then re-select mainRepo!
	await page.evaluate(async ({ wt, other, main }) => {
		for (const dir of [wt, other]) {
			const res = await window.freehand.addProjectPath(dir);
			if (!res.ok) throw new Error(res.error);
		}
		const sel = await window.freehand.selectProject(main);
		if (!sel.ok) throw new Error(sel.error);
	}, { wt: releaseWt, other: otherRepo, main: mainRepo });

	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();

	await page.locator("#prompt").fill("Show sibling worktree report");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Worktree artifacts ready:", { timeout: 15_000 });
	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 15_000 });

	// 1. Inline image from sibling worktree loads cleanly via short-lived scoped ticket (never master token)
	const inlineImg = page.locator('.assistant .message-text img.markdown-inline-image[alt="Worktree chart"]');
	await expect(inlineImg).toBeVisible({ timeout: 10_000 });
	const imgInfo = await inlineImg.evaluate((el) => ({
		ok: el.complete && el.naturalWidth > 0,
		src: el.getAttribute("src") || "",
	}));
	assert.equal(imgInfo.ok, true, "Expected sibling worktree inline PNG to load");
	assert.match(imgInfo.src, /^\/api\/artifact-image\?.*ticket=/);
	assert.ok(!imgInfo.src.includes(webServer.token), "Image URL must never contain master token");

	// 2. Preview sibling worktree Markdown file with spaces and non-ASCII
	await page.locator(".assistant .message-text button.markdown-file", { hasText: "Release notes" }).click();
	const inspector = page.locator("#preview-inspector");
	await expect(inspector).toBeVisible({ timeout: 10_000 });
	await expect(inspector.locator("h1", { hasText: "Release notes" })).toBeVisible({ timeout: 10_000 });
	await expect(inspector).toContainText("Prepared in an isolated sibling Git worktree.");

	// 3. Download sibling worktree file via browser Save As button -> verifies Content-Disposition & exact bytes
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		inspector.locator('[data-preview-action="save-as"]').click(),
	]);
	assert.equal(download.suggestedFilename(), "release notes 中文.md");
	const downloadPath = await download.path();
	assert.ok(downloadPath, "Expected downloaded file path");
	assert.equal(await readFile(downloadPath, "utf8"), expectedNotes);

	// 4. Unrelated repo link fails closed in browser preview AND direct download endpoint returns 400
	await page.locator(".assistant .message-text button.markdown-file", { hasText: "Other repo private" }).click();
	await expect(inspector).toContainText(/outside the session/i, { timeout: 10_000 });
	assert.equal(await inspector.locator("text=Should stay blocked.").count(), 0);

	allowExpectedBlockedFetch = true;
	const blockedDownloadStatus = await page.evaluate(async (blockedPath) => {
		const view = await window.freehand.view();
		if (!view.ok) throw new Error(view.error);
		const sid = view.data.session.meter.sessionId;
		const wid = window.sessionStorage.getItem("freehand_web_window_id") || "";
		const tok = window.sessionStorage.getItem("freehand_web_auth_token") || "";
		const unauthRes = await fetch(
			`/api/artifact-download?sessionId=${encodeURIComponent(sid)}&path=${encodeURIComponent(blockedPath)}&windowId=${encodeURIComponent(wid)}`,
			{ credentials: "omit" },
		);
		const authedRes = await fetch(
			`/api/artifact-download?sessionId=${encodeURIComponent(sid)}&path=${encodeURIComponent(blockedPath)}&windowId=${encodeURIComponent(wid)}`,
			{ credentials: "omit", headers: { Authorization: `Bearer ${tok}` } },
		);
		return { unauthStatus: unauthRes.status, status: authedRes.status, text: await authedRes.text() };
	}, otherSecretPath);
	allowExpectedBlockedFetch = false;
	assert.equal(blockedDownloadStatus.unauthStatus, 401);
	assert.equal(blockedDownloadStatus.status, 400);
	assert.match(blockedDownloadStatus.text, /outside the session/i);

	assert.deepEqual(problems, []);
	assert.deepEqual(consoleErrors, []);
	console.log("worktree-artifact-smoke ok");
} finally {
	if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
	else process.env["FREEHANDTS_HOME"] = prevHome;
	await browser?.close().catch(() => {});
	await webServer?.close().catch(() => {});
	await new Promise((done) => fakeApi.close(done));
	await rm(root, { recursive: true, force: true });
}
