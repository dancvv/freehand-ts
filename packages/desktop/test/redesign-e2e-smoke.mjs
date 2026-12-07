import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-redesign-e2e-"));
const home = join(temp, "home");
const profile = join(temp, "profile");
const projectLocal = join(temp, "project-local");
const cloneSourceWork = join(temp, "repo-work");
const cloneBareRoot = join(temp, "git-http");
const cloneBare = join(cloneBareRoot, "repo.git");
const cloneParent = join(temp, "cloned");
const model = "gpt-6.1-sol";
const errors = [];
const requests = [];

let releaseHeldTurn = null;
let holdNextTurn = false;
let app;

const apiServer = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	requests.push(body);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const complete = (text) => {
		res.end(
			"data: "
				+ JSON.stringify({
					type: "response.completed",
					response: {
						model,
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
						usage: { input_tokens: 40, output_tokens: 12 },
					},
				})
				+ "\n\n",
		);
	};
	if (holdNextTurn) {
		holdNextTurn = false;
		res.write(
			"data: "
				+ JSON.stringify({
					type: "response.output_text.delta",
					output_index: 0,
					content_index: 0,
					delta: "Working on held turn…",
				})
				+ "\n\n",
		);
		releaseHeldTurn = () => {
			releaseHeldTurn = null;
			if (!res.writableEnded) complete("Held turn finished.");
		};
		req.on("close", () => {
			if (!res.writableEnded) res.end();
		});
		return;
	}
	const lastUser = [...(body.input ?? [])].reverse().find((item) => item.role === "user");
	const lastText = Array.isArray(lastUser?.content)
		? lastUser.content.map((part) => part.text ?? "").join(" ").trim()
		: "";
	const visiblePrompt = (lastText.split("</context>").at(-1) ?? lastText).trim();
	complete(`Reply #${requests.length}: ${visiblePrompt.slice(0, 60)}`);
});

const gitHttpServer = createServer(async (req, res) => {
	const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
	const safeRel = normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "").replace(/^\/+/, "");
	const full = join(cloneBareRoot, safeRel);
	try {
		const info = await stat(full);
		if (!info.isFile()) {
			res.writeHead(404);
			res.end();
			return;
		}
		const bytes = await readFile(full);
		res.writeHead(200, { "content-type": "application/octet-stream" });
		res.end(bytes);
	} catch {
		res.writeHead(404);
		res.end();
	}
});

const electronArgs = [appDir, `--user-data-dir=${profile}`];
if (process.platform === "linux" && process.env.CI) electronArgs.unshift("--no-sandbox");

try {
	await Promise.all([
		mkdir(home, { recursive: true }),
		mkdir(projectLocal, { recursive: true }),
		mkdir(cloneSourceWork, { recursive: true }),
		mkdir(cloneBareRoot, { recursive: true }),
		mkdir(cloneParent, { recursive: true }),
	]);
	await writeFile(join(projectLocal, "README.md"), "# Local Project\n");

	// Build a minimal real bare Git repo served over dumb HTTP to test Clone & open end-to-end.
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: cloneSourceWork });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: cloneSourceWork });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: cloneSourceWork });
	await writeFile(join(cloneSourceWork, "hello.txt"), "cloned-ok\n");
	execFileSync("git", ["add", "hello.txt"], { cwd: cloneSourceWork });
	execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: cloneSourceWork });
	execFileSync("git", ["clone", "-q", "--bare", cloneSourceWork, cloneBare]);
	execFileSync("git", ["update-server-info"], { cwd: cloneBare });

	apiServer.listen(0, "127.0.0.1");
	gitHttpServer.listen(0, "127.0.0.1");
	await Promise.all([once(apiServer, "listening"), once(gitHttpServer, "listening")]);

	const apiPort = apiServer.address().port;
	const gitPort = gitHttpServer.address().port;
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model,
			api_base: `http://127.0.0.1:${apiPort}`,
			auth: "none",
			sandbox: "host",
			progress_updates: false,
		}),
	);

	app = await electron.launch({
		executablePath: electronPath,
		args: electronArgs,
		env: { ...process.env, FREEHANDTS_HOME: home, OPENAI_API_KEY: "" },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(`console: ${message.text()}`);
	});
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Stub trust dialog to count calls without blocking; response 0 = "Open without instructions".
	await app.evaluate(({ dialog }) => {
		globalThis.__trustPromptCount = 0;
		dialog.showMessageBox = async () => {
			globalThis.__trustPromptCount += 1;
			return { response: 0 };
		};
	});

	// 1. Unified Add Project Dialog via #pick-project (no duplicate ... button): local path + Browse (no recursion loop) + clone URL validation + real HTTP clone.
	await expect(page.locator("#open-add-project")).toHaveCount(0);
	await expect(page.locator("#empty-add-project")).toHaveCount(0);
	await page.locator("#pick-project").click();
	await expect(page.locator("#add-project-dialog")).toBeVisible();
	await page.locator("#add-project-path-input").fill(projectLocal);
	await page.locator("#add-project-local-submit").click();
	await expect(page.locator("#add-project-dialog")).toBeHidden();
	await expect(page.locator("#project-name")).toHaveText("project-local");
	const afterAdd = await page.evaluate(() => window.freehand.view());
	assert.equal(afterAdd.ok, true);
	assert.equal(afterAdd.data.projectTrust, null);
	assert.equal(await app.evaluate(() => globalThis.__trustPromptCount), 0);

	await page.locator("#pick-project").click();
	await page.locator("#add-project-tab-clone").click();
	await page.locator("#add-project-url-input").fill("--upload-pack=evil");
	await page.locator("#add-project-clone-submit").click();
	await expect(page.locator("#add-project-error")).toBeVisible();
	await expect(page.locator("#add-project-error")).toContainText("cannot start with '-'");

	await page.locator("#add-project-url-input").fill("file:///tmp/nope.git");
	await page.locator("#add-project-clone-submit").click();
	await expect(page.locator("#add-project-error")).toContainText("https://");

	await page.locator("#add-project-url-input").fill(`http://127.0.0.1:${gitPort}/repo.git`);
	await page.locator("#add-project-parent-input").fill(cloneParent);
	await page.locator("#add-project-name-input").fill("cloned-repo");
	await page.locator("#add-project-clone-submit").click();
	await expect(page.locator("#add-project-dialog")).toBeHidden({ timeout: 15000 });
	await expect(page.locator("#project-name")).toHaveText("cloned-repo");
	assert.equal(existsSync(join(cloneParent, "cloned-repo", "hello.txt")), true);
	assert.equal(await app.evaluate(() => globalThis.__trustPromptCount), 0);

	// 2. Unified composer in pre-session mode: IME Enter ignored, normal Enter lazily creates session + sends.
	await expect(page.locator("#composer")).toHaveAttribute("data-mode", "pre-session");
	await expect(page.locator("#prompt")).toBeVisible();
	await page.locator("#prompt").fill("Hero start prompt");
	await page.locator("#prompt").evaluate((input) => {
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
		input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	});
	assert.equal(requests.length, 0);
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#composer")).toHaveAttribute("data-mode", "session");
	assert.equal(await app.evaluate(() => globalThis.__trustPromptCount), 1);
	await expect(page.locator("#timeline")).toContainText("Reply #1: Hero start prompt");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect(page.locator("#compose-env")).toContainText("cloned-repo");

	// 3. Composer 2.0: > 32 KiB large paste converts to previewable text chip; Cmd/Ctrl+Shift+V keeps inline paste.
	const bigText = "LARGE_PASTE_MARKER_" + "x".repeat(36 * 1024);
	await page.locator("#prompt").focus();
	await page.locator("#prompt").evaluate((input, payload) => {
		const dt = new DataTransfer();
		dt.setData("text/plain", payload);
		input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
	}, bigText);
	await expect(page.locator("#prompt")).toHaveValue("");
	await expect(page.locator("#composer-chips")).toContainText("Pasted text #1.txt");
	await page.locator("#composer-chips .composer-file-chip.is-clickable .composer-file-name").click();
	await expect(page.locator("#chip-preview-dialog")).toBeVisible();
	await expect(page.locator("#chip-preview-text")).toContainText("LARGE_PASTE_MARKER_");
	await page.locator("#chip-preview-done").click();
	await expect(page.locator("#chip-preview-dialog")).toBeHidden();
	await page.getByRole("button", { name: "Remove file: Pasted text #1.txt" }).click();
	await expect(page.locator("#composer-chips")).toBeHidden();

	const shiftPastePrevented = await page.locator("#prompt").evaluate((input) => {
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
		const dt = new DataTransfer();
		dt.setData("text/plain", Array.from({ length: 220 }, (_, i) => `line-${i}`).join("\n"));
		const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
		input.dispatchEvent(ev);
		return ev.defaultPrevented;
	});
	assert.equal(shiftPastePrevented, false);
	await expect(page.locator("#composer-chips")).toBeHidden();

	// 4. Queue 2.0: non-destructive Edit (stashes active draft, edits in place, restores draft), Send now promote, Resume queue after Stop.
	holdNextTurn = true;
	await page.locator("#prompt").fill("Start long turn");
	await page.locator("#send").click();
	await expect.poll(() => typeof releaseHeldTurn).toBe("function");

	await page.locator("#prompt").fill("Queued alpha");
	await page.locator("#send").click();
	await page.locator("#prompt").fill("Queued beta");
	await page.locator("#send").click();
	await expect(page.locator(".turn-queue-item")).toHaveCount(2);

	await page.locator("#prompt").fill("Unsent composer draft");
	await page.locator(".turn-queue-item").filter({ hasText: "Queued alpha" }).getByRole("button", { name: "Edit" }).click();
	await expect(page.locator("#composer-edit-banner")).toBeVisible();
	await expect(page.locator("#prompt")).toHaveValue("Queued alpha");
	await page.locator("#prompt").fill("Queued alpha edited");
	await page.locator("#send").click();
	await expect(page.locator("#composer-edit-banner")).toBeHidden();
	await expect(page.locator("#prompt")).toHaveValue("Unsent composer draft");
	const queueTexts = await page.locator(".turn-queue-item .turn-queue-body").allTextContents();
	assert.deepEqual(queueTexts, ["Queued alpha edited", "Queued beta"]);

	// Promote first queued item via "Move to this turn" -> switches state from next to queued (This turn).
	await page.locator(".turn-queue-item").filter({ hasText: "Queued alpha edited" }).getByRole("button", { name: "Move to this turn" }).click();
	await expect(
		page.locator(".turn-queue-item").filter({ hasText: "Queued alpha edited" }).locator(".turn-queue-badge"),
	).toHaveText("This turn");

	// Verify tab-switch safety while editing a pending message: stashed draft must survive tab switch!
	const runningSessionId = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	await page.locator("#prompt").fill("Safe draft across tab switch");
	await page.locator(".turn-queue-item").filter({ hasText: "Queued beta" }).getByRole("button", { name: "Edit" }).click();
	await expect(page.locator("#composer-edit-banner")).toBeVisible();
	await expect(page.locator("#prompt")).toHaveValue("Queued beta");
	await page.locator("#prompt").fill("Unsaved beta edit");
	await page.locator("#new-session").click();
	await expect(page.locator("#composer-edit-banner")).toBeHidden();
	await page.locator(`.tab-unit[data-tab-session-id="${runningSessionId}"] [role="tab"]`).click();
	await expect(page.locator("#prompt")).toHaveValue("Safe draft across tab switch");

	// Stop the held turn -> queue pauses with "Resume queue", then resume dispatches cleanly.
	await page.locator("#prompt").fill("");
	await page.locator("#stop").click();
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect(page.getByRole("button", { name: "Resume queue" })).toBeVisible();
	await page.getByRole("button", { name: "Resume queue" }).click();
	await expect(page.locator("#timeline")).toContainText("Queued alpha edited");
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Verify Alt+Q quotes the latest reply and idle Esc Esc opens rewind when composer is empty.
	await page.locator("#prompt").focus();
	await page.keyboard.press("Alt+q");
	await expect(page.locator("#composer-quotes")).toBeVisible();
	await page.getByRole("button", { name: "Remove quote" }).click();
	await page.locator("#prompt").focus();
	await expect(page.locator("#composer-quotes")).toBeHidden();
	await page.keyboard.press("Escape");
	await page.keyboard.press("Escape");
	await expect(page.locator("dialog[open]")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.locator("dialog[open]")).toHaveCount(0);

	// 5. Settings sidebar navigation + F6 landmark focus cycle + narrow viewport layout check.
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	const dataNavBtn = page.locator('#settings-nav [data-settings-section="settings-workspace-data"]');
	await dataNavBtn.click();
	await expect(dataNavBtn).toHaveClass(/is-active/);
	await expect(page.locator("#settings-workspace-data")).toBeVisible();
	await page.locator("#settings-close").click();
	await expect(page.locator("#settings-dialog")).toBeHidden();

	const focusTrail = [];
	for (let i = 0; i < 4; i++) {
		await page.keyboard.press("F6");
		focusTrail.push(await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || ""));
	}
	assert.ok(new Set(focusTrail).size >= 2, `Expected F6 to cycle across at least 2 landmarks, got: ${focusTrail.join(", ")}`);

	await app.evaluate(({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows()[0];
		win?.setSize(760, 560);
	});
	await page.waitForTimeout(150);
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
	assert.ok(overflow <= 2, `Expected no horizontal overflow at 760x560, got overflow=${overflow}px`);
	await expect(page.locator("#prompt")).toBeVisible();

	assert.deepEqual(errors, []);
	process.stdout.write("Redesign E2E Electron smoke passed.\n");
} finally {
	if (releaseHeldTurn) releaseHeldTurn();
	if (app) await app.close().catch(() => {});
	apiServer.closeAllConnections();
	gitHttpServer.closeAllConnections();
	await Promise.all([
		new Promise((resolve) => apiServer.close(resolve)),
		new Promise((resolve) => gitHttpServer.close(resolve)),
	]);
	await rm(temp, { recursive: true, force: true });
}
