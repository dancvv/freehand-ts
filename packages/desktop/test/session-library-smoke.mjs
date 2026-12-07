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

const appDir = fileURLToPath(new URL("..", import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-session-lib-smoke-")));
const home = join(root, "home");
const profile = join(root, "profile");
const projectAlpha = join(root, "alpha", "report");
const projectBeta = join(root, "beta", "report");
const exportsDir = join(root, "exports");
const model = "gpt-6.1-sol";
const requests = [];
const problems = [];
let app;

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.deepEqual(body.tools.map(({ name }) => name), ["bash"]);
		requests.push(body);
		const last = body.input.findLast((item) => item.role !== "developer");
		const text = JSON.stringify(last);
		let reply = "Default acknowledgement.";
		if (text.includes("Record alpha archive phrase")) {
			reply = "Alpha archived body contains cerulean-lantern-4091 and **verified markdown**.";
		} else if (text.includes("Record beta signal")) {
			reply = "Beta project reply confirmed.";
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					model,
					status: "completed",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }],
					usage: { input_tokens: 90, output_tokens: 24 },
				},
			})}\n\n`,
		);
	} catch (error) {
		problems.push(error);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

async function writeJson(file, data) {
	await mkdir(join(file, ".."), { recursive: true });
	await writeFile(file, `${JSON.stringify(data, null, 1)}\n`, "utf8");
}

try {
	await Promise.all([
		mkdir(home, { recursive: true }),
		mkdir(profile, { recursive: true }),
		mkdir(projectAlpha, { recursive: true }),
		mkdir(projectBeta, { recursive: true }),
		mkdir(exportsDir, { recursive: true }),
	]);
	const alphaKeepFile = join(projectAlpha, "alpha-keep.txt");
	const betaKeepFile = join(projectBeta, "beta-keep.txt");
	await writeFile(alphaKeepFile, "ALPHA_PROJECT_FILE_MUST_SURVIVE\n", "utf8");
	await writeFile(betaKeepFile, "BETA_PROJECT_FILE_MUST_SURVIVE\n", "utf8");

	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	const { port } = server.address();

	await writeJson(join(home, "config.json"), {
		provider: "openai-responses",
		model,
		api_base: `http://127.0.0.1:${port}`,
		auth: "none",
		sandbox: "host",
		projects: {
			[projectAlpha]: "trusted",
			[projectBeta]: "trusted",
		},
	});

	// Seed a legacy session (missing project & surface fields, transcript.json only, no journal.jsonl)
	const legacyId = "20250202-090000-legacy";
	const legacyDir = join(home, "sessions", legacyId);
	await writeJson(join(legacyDir, "session.json"), {
		id: legacyId,
		cwd: projectBeta,
		created: "2025-02-02T09:00:00Z",
		interactive: true,
	});
	await writeJson(join(legacyDir, "config.json"), {
		provider: "openai-responses",
		model,
		api_base: `http://127.0.0.1:${port}`,
		auth: "none",
		workdir: projectBeta,
	});
	await writeJson(join(legacyDir, "transcript.json"), {
		provider: "openai-responses",
		items: [
			{ role: "user", content: [{ type: "input_text", text: "Legacy beta audit question" }] },
			{ role: "assistant", content: [{ type: "output_text", text: "Legacy finding quartz-horizon-882." }] },
		],
	});

	// Seed an externally locked session (live parent PID holding session.lock)
	const lockedId = "20260303-100000-locked";
	const lockedDir = join(home, "sessions", lockedId);
	await writeJson(join(lockedDir, "session.json"), {
		id: lockedId,
		cwd: projectBeta,
		project: projectBeta,
		title: "Externally owned session",
		created: "2026-03-03T10:00:00Z",
		surface: "tui",
		sandbox: "host",
		interactive: true,
	});
	await writeJson(join(lockedDir, "config.json"), {
		provider: "openai-responses",
		model,
		api_base: `http://127.0.0.1:${port}`,
		auth: "none",
		workdir: projectBeta,
	});
	await writeJson(join(lockedDir, ".state", "session.lock"), { pid: process.ppid, ts: Date.now() });
	await writeJson(join(lockedDir, "messages.json"), [{ time: 1_700_000_050, text: "Owned externally" }]);

	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${profile}`],
		env: { ...process.env, FREEHANDTS_HOME: home },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Mock open & save dialogs in main process (strictly inside temp root)
	await app.evaluate(
		({ dialog }, { initialFolder }) => {
			globalThis.libPickFolder = initialFolder;
			globalThis.libSavePath = "";
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.libPickFolder] });
			dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
			dialog.showSaveDialog = async () => ({ canceled: false, filePath: globalThis.libSavePath });
		},
		{ initialFolder: projectAlpha },
	);

	// 1. Register both same-named projects (alpha/report & beta/report) and create one real conversation in each
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await page.locator("#new-session").click();
	await page.locator("#prompt").fill("Record alpha archive phrase");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#timeline")).toContainText("cerulean-lantern-4091");
	await expect(page.locator("#phase")).toHaveText("Ready");
	const alphaId = await page.locator("#tabs .tab-unit[data-tab-session-id]").first().getAttribute("data-tab-session-id");
	assert.ok(alphaId);

	await app.evaluate((_, folder) => { globalThis.libPickFolder = folder; }, projectBeta);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await page.locator("#new-session").click();
	await page.locator("#prompt").fill("Record beta signal");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#timeline")).toContainText("Beta project reply confirmed.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	const betaId = await page.locator("#tabs .tab-unit").evaluateAll((els) => els.at(-1)?.dataset.tabSessionId);
	assert.ok(betaId);

	// From here on, ZERO additional model requests may happen!
	const requestsAfterSetup = requests.length;
	assert.equal(requestsAfterSetup, 2);

	// 2. Create a No-project session via sidebar footer More -> "+ No project" and plant a workspace artifact
	await page.locator("#rail-more-summary").click();
	await page.locator("#new-no-project-session").click();
	const looseId = await page.locator("#tabs .tab-unit").evaluateAll((els) => els.at(-1)?.dataset.tabSessionId);
	assert.ok(looseId && looseId !== alphaId && looseId !== betaId);
	const looseWorkspaceDir = join(home, "workspaces", looseId);
	assert.equal(existsSync(looseWorkspaceDir), true);
	const looseArtifact = join(looseWorkspaceDir, "scratch-artifact.txt");
	await writeFile(looseArtifact, "NO_PROJECT_ARTIFACT_INTACT\n", "utf8");

	// 3. Switch to alpha session, Rename via unified Session menu, Export real session to HTML & Markdown
	await page.locator(`#sessions button[data-session-id="${alphaId}"]`).click();
	await expect(page.locator("#tabs [role=tab]")).toHaveCount(1);
	await expect(page.locator("#session-actions-trigger")).toHaveCount(0);
	await page.locator("#session-menu-button").click();
	await page.locator('#session-menu [data-session-action="rename"]').click();
	await expect(page.locator("#session-rename-dialog")).toBeVisible();
	await page.locator("#session-rename-input").fill("Alpha Launch Audit");
	await page.locator("#session-rename-save").click();
	await expect(page.locator("#session-rename-dialog")).toBeHidden();
	await expect(page.locator("#conversation-title")).toHaveText("Alpha Launch Audit");

	// Export HTML & Markdown of the real current session
	const htmlExportPath = join(exportsDir, "alpha.html");
	const mdExportPath = join(exportsDir, "alpha.md");
	await app.evaluate((_, p) => { globalThis.libSavePath = p; }, htmlExportPath);
	await page.locator("#session-menu-button").click();
	await page.locator('#session-menu [data-session-action="export-html"]').click();
	await expect.poll(() => existsSync(htmlExportPath)).toBe(true);
	const htmlText = await readFile(htmlExportPath, "utf8");
	assert.ok(htmlText.startsWith("<!doctype html>"));
	assert.ok(htmlText.includes("Alpha Launch Audit"));
	assert.ok(htmlText.includes("cerulean-lantern-4091"));
	assert.ok(htmlText.includes("<strong>verified markdown</strong>"));

	await app.evaluate((_, p) => { globalThis.libSavePath = p; }, mdExportPath);
	await page.locator("#session-menu-button").click();
	await page.locator('#session-menu [data-session-action="export-md"]').click();
	await expect.poll(() => existsSync(mdExportPath)).toBe(true);
	const mdText = await readFile(mdExportPath, "utf8");
	assert.ok(mdText.includes("# Alpha Launch Audit"));
	assert.ok(mdText.includes("cerulean-lantern-4091"));

	// 4. Pin beta session, Archive alpha session -> verify library categories & active-owner UI guard
	await page.locator("#rail-more-summary").click();
	await page.locator("#open-session-library").click();
	await expect(page.locator("#session-library-dialog")).toBeVisible();

	// Projects tab shows disambiguated alpha/report and beta/report, plus legacy & externally-locked rows
	await page.locator('#session-library-dialog [data-library-tab="projects"]').click();
	await expect(page.locator("#session-library-body")).toContainText("alpha/report");
	await expect(page.locator("#session-library-body")).toContainText("beta/report");
	await expect(page.locator(`#session-library-body [data-library-session-id="${legacyId}"]`)).toContainText("Legacy");
	const lockedCard = page.locator(`#session-library-body [data-library-session-id="${lockedId}"]`);
	await expect(lockedCard).toContainText("Active elsewhere");
	await expect(lockedCard.locator('[data-row-action="trash"]')).toBeDisabled();
	await expect(lockedCard.locator('[data-row-action="archive"]')).toBeDisabled();
	await expect(lockedCard.locator('[data-row-action="rename"]')).toBeDisabled();

	// Pin betaSession and verify Pinned tab
	await page.locator(`#session-library-body [data-library-session-id="${betaId}"] [data-row-action="pin"]`).click();
	await page.locator('#session-library-dialog [data-library-tab="pinned"]').click();
	await expect(page.locator(`#session-library-body [data-library-session-id="${betaId}"]`)).toBeVisible();

	// Archive alphaSession -> moves to Archived tab & disappears from default sidebar
	await page.locator('#session-library-dialog [data-library-tab="open"]').click();
	await page.locator(`#session-library-body [data-library-session-id="${alphaId}"] [data-row-action="archive"]`).click();
	await page.locator('#session-library-dialog [data-library-tab="archived"]').click();
	await expect(page.locator(`#session-library-body [data-library-session-id="${alphaId}"]`)).toBeVisible();
	await page.locator("#session-library-close").click();
	await expect(page.locator(`#sessions button[data-session-id="${alphaId}"]`)).toHaveCount(0);

	// 5. Global Search (#jump-dialog) finds the ARCHIVED session solely by a body word, plus actions!
	await page.locator("#jump-palette").click();
	await expect(page.locator("#jump-dialog")).toBeVisible();
	await page.locator("#jump-input").fill("cerulean-lantern-4091");
	await expect(page.locator("#jump-list")).toContainText("Alpha Launch Audit");
	await expect(page.locator("#jump-list")).toContainText("Archived");
	await expect(page.locator("#jump-list")).toContainText("cerulean-lantern-4091");
	await page.locator("#jump-list [role='option']").first().click();
	await expect(page.locator("#jump-dialog")).toBeHidden();
	await expect(page.locator("#conversation-title")).toHaveText("Alpha Launch Audit");

	// Also search for an Action in Global Search
	await page.locator("#jump-palette").click();
	await page.locator("#jump-input").fill("Trash");
	await expect(page.locator('#jump-list [data-jump-kind="action"]').first()).toContainText("Trash");
	await page.locator('#jump-list [data-jump-kind="action"]').first().click();
	await expect(page.locator("#session-library-dialog")).toBeVisible();

	// Unarchive alphaSession from Archived tab
	await page.locator('#session-library-dialog [data-library-tab="archived"]').click();
	await page.locator(`#session-library-body [data-library-session-id="${alphaId}"] [data-row-action="archive"]`).click();
	await expect(page.locator("#session-library-body")).toContainText("No archived sessions.");

	// 6. Trash & Restore betaSession -> verify history preserved & project file untouched
	await page.locator('#session-library-dialog [data-library-tab="open"]').click();
	await page.locator(`#session-library-body [data-library-session-id="${betaId}"] [data-row-action="trash"]`).click();
	await expect(page.locator("#session-trash-dialog")).toBeVisible();
	await page.locator("#session-trash-confirm").click();
	await expect(page.locator("#session-trash-dialog")).toBeHidden();

	await page.locator('#session-library-dialog [data-library-tab="trash"]').click();
	await expect(page.locator(`#session-library-body [data-trash-session-id="${betaId}"]`)).toBeVisible();
	await page.locator(`#session-library-body [data-trash-session-id="${betaId}"] [data-row-action="restore"]`).click();
	await expect(page.locator("#session-library-body")).toContainText("Trash is empty.");
	assert.equal(await readFile(betaKeepFile, "utf8"), "BETA_PROJECT_FILE_MUST_SURVIVE\n");

	// 7. Trash the No-project session, then Empty Trash with explicit confirmation in isolated temp dir
	await page.locator('#session-library-dialog [data-library-tab="no-project"]').click();
	await expect(page.locator(`#session-library-body [data-library-session-id="${looseId}"]`)).toBeVisible();
	await page.locator(`#session-library-body [data-library-session-id="${looseId}"] [data-row-action="trash"]`).click();
	await page.locator("#session-trash-confirm").click();

	await page.locator('#session-library-dialog [data-library-tab="trash"]').click();
	await expect(page.locator(`#session-library-body [data-trash-session-id="${looseId}"]`)).toBeVisible();
	await page.locator("#library-empty-trash").click();
	await expect(page.locator("#session-purge-dialog")).toBeVisible();
	await expect(page.locator("#session-purge-confirm")).toBeDisabled();
	await page.locator("#session-purge-confirm-input").fill("EMPTY_TRASH");
	await expect(page.locator("#session-purge-confirm")).toBeEnabled();
	await page.locator("#session-purge-confirm").click();
	await expect(page.locator("#session-purge-dialog")).toBeHidden();
	await expect(page.locator("#session-library-body")).toContainText("Trash is empty.");

	// Verify No-project workspace artifact & both user project files remain 100% intact!
	assert.equal(await readFile(looseArtifact, "utf8"), "NO_PROJECT_ARTIFACT_INTACT\n");
	assert.equal(await readFile(alphaKeepFile, "utf8"), "ALPHA_PROJECT_FILE_MUST_SURVIVE\n");
	assert.equal(await readFile(betaKeepFile, "utf8"), "BETA_PROJECT_FILE_MUST_SURVIVE\n");

	// Verify ZERO model requests occurred during all session library / search / export / trash / restore / empty actions!
	assert.equal(requests.length, requestsAfterSetup, "Session library operations must not invoke the model.");
	assert.deepEqual(problems, []);
	console.log("session-library-smoke passed");
} finally {
	await app?.close();
	server.close();
	await rm(root, { recursive: true, force: true });
}
