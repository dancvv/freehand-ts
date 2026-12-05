import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-project-smoke-")));
const home = join(root, "freehand-home");
const repository = join(root, "original", "report");
const worktree = join(root, "review", "report");
const other = join(root, "another", "report");
const nested = "docs/检查 note.txt";
const selectedText = "LINKED_NOTE_BODY";
const requests = [];
const secondResponse = Promise.withResolvers();
const problems = [];
const output = process.env.FREEHANDTS_WORKBENCH_SCREENSHOTS;
let app;

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		requests.push(JSON.parse(Buffer.concat(chunks).toString()));
		if (requests.length === 2) await secondResponse.promise;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed", model: "gpt-6.1-sol",
				output: [{ type: "message", role: "assistant", content: [{
					type: "output_text", text: "[Checkout file](./same-file.txt)",
				}] }],
				usage: { input_tokens: 20, output_tokens: 8 },
			},
		}) + "\n\n");
	} catch (error) {
		problems.push(error);
		res.writeHead(400).end();
	}
});

async function fixture() {
	await Promise.all([home, repository, other, join(root, "review")].map((path) => mkdir(path, { recursive: true })));
	const git = (...args) => execFileSync("git", args, {
		cwd: repository, stdio: "pipe",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	});
	git("init", "-q");
	await writeFile(join(repository, "same-file.txt"), "MAIN_CHECKOUT_CONTENT");
	git("add", "same-file.txt");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture base");
	git("worktree", "add", "-qb", "fixture-review", worktree);
	await Promise.all([join(worktree, "docs"), join(worktree, "archive")].map((path) => mkdir(path)));
	await Promise.all([
		writeFile(join(worktree, "same-file.txt"), "LINKED_CHECKOUT_CONTENT"),
		writeFile(join(worktree, nested), selectedText),
		writeFile(join(worktree, "archive", "检查 note.txt"), "ARCHIVED_NOTE_BODY"),
		writeFile(join(worktree, "docs", "proof #1.txt"), "PUNCTUATED_NOTE_BODY"),
		writeFile(join(worktree, "docs", "attachment.pdf"), "%PDF-1.7\n"),
		writeFile(join(other, "same-file.txt"), "OTHER_PROJECT_CONTENT"),
		writeFile(join(home, "AGENTS.md"), "FIRST_TURN_USER_RULE"),
		writeFile(join(worktree, "AGENTS.md"), "FIRST_TURN_PROJECT_RULE"),
	]);
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol", api_base: "http://127.0.0.1:" + server.address().port, auth: "none",
		sandbox: process.platform === "darwin" ? "native" : "host", progress_updates: false,
	}));
	if (output) await mkdir(resolve(output), { recursive: true });
}

try {
	await fixture();
	app = await electron.launch({
		executablePath: electronPath,
		cwd: root,
		args: [fileURLToPath(new URL("..", import.meta.url)), "--user-data-dir=" + join(root, "profile")],
		env: { ...process.env, FREEHANDTS_HOME: home, SHELL: "/bin/sh", ENV: "" },
	});
	await app.evaluate(({ BrowserWindow, clipboard, dialog, nativeTheme }, folder) => {
		nativeTheme.themeSource = "light";
		BrowserWindow.getAllWindows()[0].setContentSize(1200, 790);
		globalThis.fixtureFolder = folder;
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.fixtureFolder] });
		dialog.showMessageBox = async () => ({ response: globalThis.fixtureFolder === folder ? 1 : 0 });
		clipboard.writeText = (value) => { globalThis.fixtureClipboard = value; };
	}, worktree);
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");
	const button = (name) => page.getByRole("button", { name, exact: true });
	const prompt = page.getByRole("textbox", { name: "Message", exact: true });
	const view = () => page.evaluate(async () => (await window.freehand.view()).data);
	const shot = async (name) => {
		if (!output) return;
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
		const png = await app.evaluate(async ({ BrowserWindow }) =>
			(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
		await writeFile(join(output, name + ".png"), Buffer.from(png, "base64"));
	};
	const pick = async (folder) => {
		await app.evaluate((_electron, path) => { globalThis.fixtureFolder = path; }, folder);
		await page.locator("#pick-project").click();
		await page.locator("#add-project-browse").click();
		await expect.poll(async () => (await view()).project).toBe(folder);
	};
	await pick(worktree);
	const beforeSession = (await view()).projectWorkbench.target;
	const listing = await page.evaluate((target) => window.freehand.workspaceList(target, ""), beforeSession);
	assert.ok(listing.ok && listing.data.entries.some((entry) => entry.path === "docs" && entry.kind === "directory"));
	assert.equal((await view()).session, null);
	const filesTab = page.locator("#view-files");
	await filesTab.click();
	const files = page.getByRole("region", { name: "Project files", exact: true });
	await expect(files).toBeVisible();
	await expect(files.getByRole("button", { name: "New session", exact: true })).toBeVisible();
	await shot("desktop-01-before-session-files");

	await page.locator("#new-session").click();
	await expect.poll(async () => (await view()).session?.meter.workdir).toBe(worktree);
	const session = (await view()).session.meter.sessionId;
	await expect(page.locator(`#sessions button[data-session-id="${session}"]`)).toBeVisible();
	assert.equal(await page.locator("#conversation-title").evaluate((heading) => heading.clientWidth >= heading.scrollWidth), true);
	assert.equal((await page.evaluate((target) => window.freehand.workspaceList(target, ""), beforeSession)).ok, false);

	const context = (await view()).projectWorkbench;
	assert.equal(context.project, repository);
	assert.equal(context.cwd, worktree);
	const search = await page.evaluate((target) => window.freehand.workspaceSearch(target, "检查 note"), context.target);
	assert.ok(search.ok);
	assert.deepEqual(search.data.entries.map((entry) => entry.path).sort(), ["archive/检查 note.txt", nested]);

	await page.locator("#view-chat").click();
	await prompt.fill("Read placeholder next");
	await prompt.evaluate((field) => field.setSelectionRange(5, 16));
	await prompt.press("ControlOrMeta+p");
	const searchInput = files.getByRole("searchbox", { name: "Search files by name or path" });
	await expect(searchInput).toBeFocused();
	await button("Show full working folder path").press("Enter");
	await expect(files.getByText(worktree, { exact: true })).toBeVisible();
	await button("Copy full project path").press("Enter");
	await expect.poll(() => app.evaluate(() => globalThis.fixtureClipboard)).toBe(repository);
	await button("Shorten working folder path").press("Enter");
	await shot("desktop-02-session-files");

	const rule = await page.evaluate((target) => window.freehand.workspaceReadRule(target), context.target);
	assert.ok(rule.ok);
	await writeFile(join(worktree, "AGENTS.md"), "LATEST_PROJECT_RULE");
	const conflict = await page.evaluate(({ target, expected }) => window.freehand.workspaceSaveRule(target, expected, "UNSAVED_CONFLICT"), {
		target: context.target, expected: { name: rule.data.name, version: rule.data.version },
	});
	assert.equal(conflict.ok, false);
	assert.equal(await readFile(join(worktree, "AGENTS.md"), "utf8"), "LATEST_PROJECT_RULE");
	const punctuation = await page.evaluate(({ target, id }) => Promise.all([
		window.freehand.workspacePreview(target, "docs/proof #1.txt"),
		window.freehand.projectPreview(id, "docs/proof #1.txt"),
	]), { target: context.target, id: session });
	assert.deepEqual(punctuation[0], { ok: true, data: { kind: "text", text: "PUNCTUATED_NOTE_BODY" } });
	assert.equal(punctuation[1].ok, false);

	// The rest of the workflow exercises the visible controls, including draft insertion.
	await files.locator("button[data-path='docs']").click();
	await expect(files.getByRole("navigation", { name: "Folder breadcrumbs" })).toContainText("docs");
	await files.locator("button[data-path='docs/attachment.pdf']").press("Enter");
	const filePreview = files.getByRole("region", { name: "File preview" });
	await expect(filePreview).toContainText("no in-app preview");
	await expect(filePreview.getByRole("button", { name: "Add path to draft" })).toBeEnabled();
	await app.evaluate(({ ipcMain }) => {
		const channel = "freehand:workspace-search";
		const original = ipcMain._invokeHandlers.get(channel);
		const delayed = new Promise((release) => { globalThis.releaseFixtureSearch = release; });
		ipcMain.removeHandler(channel);
		ipcMain.handle(channel, async (event, value) => {
			const result = await original(event, value);
			if (value.query === "same-file") {
				globalThis.fixtureSearchWaiting = true;
				await delayed;
			}
			return result;
		});
	});
	await searchInput.fill("same-file");
	await searchInput.press("Enter");
	await expect.poll(() => app.evaluate(() => globalThis.fixtureSearchWaiting)).toBe(true);
	await searchInput.fill("检查 note");
	await searchInput.press("Enter");
	await expect(files.locator("button[data-path='archive/检查 note.txt']")).toBeVisible();
	await app.evaluate(() => globalThis.releaseFixtureSearch());
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	await expect(files.locator("button[data-path='same-file.txt']")).toHaveCount(0);
	await files.locator("button[data-path='docs/检查 note.txt']").press("Enter");
	await expect(page.getByText(selectedText, { exact: true })).toBeVisible();
	await shot("desktop-03-file-preview");
	await button("Add path to draft").press("Enter");
	await expect(prompt).toBeFocused();
	await expect(prompt).toHaveValue(`Read ${nested} next`);
	assert.equal(requests.length, 0);
	await expect(page.locator("#composer-chips")).toBeHidden();
	await shot("desktop-04-back-to-draft");

	await prompt.press("Enter");
	const link = button("Checkout file");
	await expect(link).toBeVisible();
	await expect(page.locator("#phase")).toHaveText("Ready");
	const first = JSON.stringify(requests[0]);
	assert.ok(first.includes(nested) && first.includes("FIRST_TURN_USER_RULE") && first.includes("LATEST_PROJECT_RULE"));
	assert.ok(!first.includes(selectedText));
	assert.deepEqual(requests[0].tools.map(({ name }) => name), ["bash"]);
	await link.click();
	const inspector = page.locator("#preview-inspector");
	await expect(inspector.locator(".preview-source")).toHaveText("LINKED_CHECKOUT_CONTENT");
	await page.keyboard.press("Escape");
	await expect(inspector).toBeHidden();
	const instructionsTab = page.locator("#view-instructions");
	const openInstructions = async () => {
		await page.locator("#view-more-button").click();
		await instructionsTab.click();
	};
	const instructions = page.getByRole("region", { name: "Project instructions", exact: true });
	await openInstructions();
	await expect(instructions.getByText("Session instructions", { exact: true })).toBeVisible();
	await expect(instructions.getByText("Folder trust", { exact: true })).toBeVisible();
	await expect(instructions.getByText("Bash sandbox", { exact: true })).toBeVisible();
	await shot("desktop-05-instructions");
	await button("Edit AGENTS.md").click();
	const ruleEditor = instructions.getByRole("textbox", { name: "Working-folder rule content" });
	await expect(ruleEditor).toHaveValue("LATEST_PROJECT_RULE");
	await ruleEditor.fill("RULE_SAVED_FROM_DESKTOP");
	await writeFile(join(worktree, "AGENTS.md"), "EDIT_FROM_ANOTHER_PROCESS");
	await button("Save AGENTS.md").click();
	await expect(ruleEditor).toHaveValue("RULE_SAVED_FROM_DESKTOP");
	await button("Check latest on disk").click();
	await expect(instructions.getByText("EDIT_FROM_ANOTHER_PROCESS", { exact: true })).toBeVisible();
	await button("Retry save against latest AGENTS.md").click();
	await expect.poll(() => readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("RULE_SAVED_FROM_DESKTOP");
	await ruleEditor.fill("UNSAVED_WORKTREE_RULE_DRAFT");
	await shot("desktop-05a-edit-rule");

	await app.evaluate(({ BrowserWindow }) => {
		const window = BrowserWindow.getAllWindows()[0];
		window.setContentSize(760, 650);
		window.webContents.setZoomFactor(1.15);
	});
	await shot("desktop-06-narrow-instructions");
	await filesTab.click();
	await shot("desktop-07-narrow-files");
	const narrowInsert = files.getByRole("button", { name: "Add path to draft" });
	await narrowInsert.scrollIntoViewIfNeeded();
	await expect(narrowInsert).toBeInViewport();
	await shot("desktop-07a-narrow-preview");
	const viewportFits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
	assert.ok(viewportFits);
	await app.evaluate(({ BrowserWindow }) => {
		const window = BrowserWindow.getAllWindows()[0];
		window.webContents.setZoomFactor(1);
		window.setContentSize(1200, 790);
	});

	await pick(other);
	assert.equal((await page.evaluate((target) => window.freehand.workspaceList(target, ""), context.target)).ok, false);
	await page.locator("#new-session").click();
	await expect.poll(async () => (await view()).session?.meter.workdir).toBe(other);
	const otherSession = (await view()).session.meter.sessionId;
	await openInstructions();
	await expect(instructions.getByText("Untrusted", { exact: true })).toBeVisible();
	await expect(ruleEditor).toBeHidden();
	const otherConfig = join(home, "sessions", otherSession, "config.json");
	const config = JSON.parse(await readFile(otherConfig, "utf8"));
	await writeFile(otherConfig, JSON.stringify({ ...config, project_instructions: true }));
	await instructions.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(instructions.getByText("Enabled", { exact: true })).toBeVisible();
	await expect(instructions.getByText("Untrusted", { exact: true })).toBeVisible();
	await expect(instructions.getByRole("button", { name: "Create AGENTS.md", exact: true })).toHaveCount(0);
	await page.locator("#clear-project").click();
	await expect.poll(async () => (await view()).project).toBe(null);
	await expect(page.locator(`#sessions button[data-session-id="${session}"]`)).toContainText("review/report");
	await expect(page.locator(`#sessions button[data-session-id="${otherSession}"]`)).toContainText("another/report");
	await shot("desktop-08-same-named-checkouts");
	await pick(worktree);
	await page.locator(`#sessions button[data-session-id="${session}"]`).click();
	await expect.poll(async () => (await view()).session?.meter.sessionId).toBe(session);
	assert.equal((await page.evaluate((target) => window.freehand.workspaceList(target, ""), context.target)).ok, false);
	await openInstructions();
	await expect(ruleEditor).toHaveValue("UNSAVED_WORKTREE_RULE_DRAFT");
	await page.locator("#view-chat").click();
	await prompt.fill("Continue this session");
	await prompt.press("Enter");
	await expect.poll(() => requests.length).toBe(2);
	await prompt.press("ControlOrMeta+p");
	await expect(searchInput).toBeFocused();
	await searchInput.fill("same-file");
	await searchInput.press("Escape");
	await expect(searchInput).toHaveValue("");
	await searchInput.press("Escape");
	assert.equal((await view()).running?.stopping, false);
	await openInstructions();
	await ruleEditor.press("Escape");
	await expect(ruleEditor).toHaveValue("UNSAVED_WORKTREE_RULE_DRAFT");
	assert.equal((await view()).running?.stopping, false);
	secondResponse.resolve();
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.ok(!JSON.stringify(requests[1]).includes("RULE_SAVED_FROM_DESKTOP"));
	assert.ok(!JSON.stringify(requests[1]).includes("UNSAVED_WORKTREE_RULE_DRAFT"));
	await page.locator("#view-more-button").click();
	const terminalTab = page.locator("#view-terminal");
	await terminalTab.click();
	const terminalInput = page.locator("#human-terminal-panel .xterm-helper-textarea");
	await expect(terminalInput).toBeFocused();
	await terminalInput.press("ControlOrMeta+p");
	await expect(terminalTab).toHaveAttribute("aria-pressed", "true");
	await expect(page.locator("#human-terminal-panel")).toBeVisible();
	await page.keyboard.type("exit");
	await terminalInput.press("Enter");
	assert.deepEqual(problems, []);
	process.stdout.write("Electron project workbench smoke passed.\n");
} finally {
	secondResponse.resolve();
	if (app) await app.close().catch(() => {});
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await rm(root, { recursive: true, force: true });
}
