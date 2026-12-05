import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { createSession, forkSession } from "@freehandts/host";
import { saveDraft } from "../dist/composer-store.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-wd-smoke-")));
const home = join(root, "home");
const profile = join(root, "profile");
const targets = join(root, "targets");
const exportFile = join(targets, "exported-drafts.json");
let httpRequests = 0;
const problems = [];
let app;

const server = createServer((_req, res) => {
	httpRequests += 1;
	res.writeHead(500).end("No model requests should happen during Settings Data/Health operations");
});

try {
	await Promise.all([home, profile, targets].map((dir) => mkdir(dir, { recursive: true })));
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model: "gpt-6.1-sol",
			api_base: `http://127.0.0.1:${server.address().port}`,
			auth: "none",
			sandbox: "host",
		}),
	);

	// 1. Shared workspace (primary + forked session -> Move & Remove disabled, Copy enabled)
	const sharedSession = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir: home });
	const sharedWsDir = join(home, "workspaces", sharedSession.id);
	await writeFile(join(sharedWsDir, "report.md"), "# Shared no-project output\n");
	forkSession(sharedSession.dir, { homeDir: home });
	await saveDraft(sharedSession.dir, 0, { text: "Unsent smoke draft", images: [], comments: [] }, home);

	// 2. Unowned orphan workspace (0 owners -> Remove enabled)
	const orphanId = "20261204-000001-orphan";
	const orphanDir = join(home, "workspaces", orphanId);
	await mkdir(orphanDir, { recursive: true });
	await writeFile(join(orphanDir, "old.txt"), "orphan file");

	app = await electron.launch({
		executablePath: electronPath,
		cwd: root,
		args: [fileURLToPath(new URL("..", import.meta.url)), `--user-data-dir=${profile}`],
		env: { ...process.env, FREEHANDTS_HOME: home, SHELL: "/bin/sh", ENV: "" },
	});

	await app.evaluate(({ BrowserWindow, clipboard, dialog, shell }, { targetsDir, savePath }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1180, 820);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetsDir] });
		dialog.showSaveDialog = async () => ({ canceled: false, filePath: savePath });
		clipboard.writeText = (value) => { globalThis.wdClipboard = value; };
		shell.openPath = async (value) => { globalThis.wdOpenedPath = value; return ""; };
	}, { targetsDir: targets, savePath: exportFile });

	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Open Settings and verify Data / Workspaces / Service Health section loads
	await page.locator("#open-settings").click();
	const wd = page.locator("#settings-workspace-data");
	await expect(wd).toBeVisible();

	const sharedCard = wd.locator(`.wd-card[data-workspace-id="${sharedSession.id}"]`);
	await expect(sharedCard).toBeVisible();
	await expect(sharedCard).toContainText("2 owners");
	await expect(sharedCard.getByRole("button", { name: "Move to project…" })).toBeDisabled();
	await expect(sharedCard.getByRole("button", { name: "Remove workspace" })).toBeDisabled();

	// Copy shared workspace via explicit Choose folder... picker into targets/copied-from-ui
	await sharedCard.getByRole("button", { name: "Copy to project…" }).click();
	const promoteForm = sharedCard.locator('[data-role="promote-form"]');
	await expect(promoteForm).toBeVisible();
	await promoteForm.getByRole("button", { name: "Choose folder…" }).click();
	await expect(promoteForm.getByLabel("Destination parent folder")).toHaveValue(targets);
	await promoteForm.getByLabel("New destination folder name").fill("copied-from-ui");
	await promoteForm.getByRole("button", { name: "Copy files" }).click();
	await expect(wd.locator("#wd-status")).toContainText("Copied 1 file(s)");
	assert.equal(await readFile(join(targets, "copied-from-ui", "report.md"), "utf8"), "# Shared no-project output\n");
	assert.equal(existsSync(join(sharedWsDir, "report.md")), true);

	// Open folder in system file manager button works safely on workspace card
	await sharedCard.getByRole("button", { name: "Open folder" }).click();
	await expect.poll(() => app.evaluate(() => globalThis.wdOpenedPath)).toBe(sharedWsDir);

	// Failed Move surfaces explicit Switch to Copy and Open in file manager fallback actions while preserving original
	const orphanCard = wd.locator(`.wd-card[data-workspace-id="${orphanId}"]`);
	await expect(orphanCard).toContainText("Unowned");
	await orphanCard.getByRole("button", { name: "Move to project…" }).click();
	const moveForm = orphanCard.locator('[data-role="promote-form"]');
	await moveForm.getByLabel("Destination parent folder").fill(targets);
	await moveForm.getByLabel("New destination folder name").fill("copied-from-ui");
	await moveForm.locator('input[type="checkbox"]').check();
	await moveForm.getByRole("button", { name: "Move files" }).click();
	await expect(wd.locator("#wd-status")).toContainText("already exists");
	const fallback = moveForm.locator('[data-role="move-fallback-actions"]');
	await expect(fallback.getByRole("button", { name: "Switch to Copy" })).toBeVisible();
	await expect(fallback.getByRole("button", { name: "Open in file manager" })).toBeVisible();
	await fallback.getByRole("button", { name: "Open in file manager" }).click();
	await expect.poll(() => app.evaluate(() => globalThis.wdOpenedPath)).toBe(orphanDir);
	await fallback.getByRole("button", { name: "Switch to Copy" }).click();
	await expect(moveForm).toContainText("Copy workspace files");
	assert.equal(existsSync(join(orphanDir, "old.txt")), true);

	// Remove unowned orphan workspace with exact ID confirmation
	await orphanCard.getByRole("button", { name: "Remove workspace" }).click();
	const cleanForm = orphanCard.locator('[data-role="cleanup-form"]');
	await cleanForm.getByLabel("Confirm workspace ID").fill(orphanId);
	await cleanForm.getByRole("button", { name: "Delete permanently" }).click();
	await expect(wd.locator("#wd-status")).toContainText(`Removed unowned workspace ${orphanId}`);
	await expect(orphanCard).toHaveCount(0);
	assert.equal(existsSync(orphanDir), false);

	// Export drafts
	await page.locator("#wd-export-drafts").click();
	await expect(wd.locator("#wd-status")).toContainText("Exported 1 draft(s)");
	const exported = JSON.parse(await readFile(exportFile, "utf8"));
	assert.equal(exported.drafts[0].text, "Unsent smoke draft");

	// Copy diagnostics
	await page.locator("#wd-copy-diagnostics").click();
	await expect.poll(() => app.evaluate(() => globalThis.wdClipboard)).toContain("FreeHandTS Diagnostics");

	// Corrupt config.json, reopen Settings -> Data/Health MUST still load & offer Back up & repair!
	await page.locator("#settings-close").click();
	const brokenText = "{corrupt-config-from-smoke";
	await writeFile(join(home, "config.json"), brokenText);
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-error")).toBeVisible();
	const cfgRow = wd.locator('.wd-config-row[data-config-target="settings"]');
	await expect(cfgRow).toHaveAttribute("data-config-status", "corrupt");
	await cfgRow.getByRole("button", { name: "Back up & repair" }).click();
	await page.locator("#wd-confirm-repair").click();
	await expect(wd.locator("#wd-status")).toContainText("Backed up corrupt config");
	await expect(cfgRow).toHaveAttribute("data-config-status", "ok");
	assert.deepEqual(JSON.parse(await readFile(join(home, "config.json"), "utf8")), {});
	// Verify backup file exists with exact original corrupt text
	const statusMsg = await wd.locator("#wd-status").textContent();
	const match = /to (\S+config\.recovery-\S+\.json)/.exec(statusMsg ?? "");
	assert.ok(match, `expected backup path in status: ${statusMsg}`);
	assert.equal(await readFile(match[1], "utf8"), brokenText);

	assert.equal(httpRequests, 0, "Zero model requests should be triggered");
	assert.deepEqual(problems, []);
	process.stdout.write("workspace-data-smoke ok\n");
} finally {
	if (app) await app.close().catch(() => {});
	await new Promise((done) => {
		server.closeAllConnections();
		server.close(done);
	});
	await rm(root, { recursive: true, force: true });
}
