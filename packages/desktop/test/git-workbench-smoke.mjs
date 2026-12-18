import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-git-e2e-")));
const home = join(root, "freehand-home");
const bare = join(root, "origin.git");
const repo = join(root, "demo-repo");
const sentinel = join(root, "repo-script-ran.txt");
const requests = [];
const problems = [];
let app;

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		requests.push(JSON.parse(Buffer.concat(chunks).toString()));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			"data: " +
				JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						model: "gpt-6.1-sol",
						output: [
							{
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: "Acknowledged from isolated worktree." }],
							},
						],
						usage: { input_tokens: 18, output_tokens: 6 },
					},
				}) +
				"\n\n",
		);
	} catch (error) {
		problems.push(error);
		res.writeHead(400).end();
	}
});

function gitExec(cwd, ...args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Fixture",
			GIT_AUTHOR_EMAIL: "fixture@example.invalid",
			GIT_COMMITTER_NAME: "Fixture",
			GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		},
	}).trim();
}

async function setupFixture() {
	await Promise.all([home, bare, repo].map((dir) => mkdir(dir, { recursive: true })));
	gitExec(bare, "init", "--bare", "-b", "main");
	gitExec(repo, "init", "-b", "main");
	gitExec(repo, "config", "user.name", "Fixture");
	gitExec(repo, "config", "user.email", "fixture@example.invalid");

	await writeFile(join(repo, "app.txt"), "initial line\n", "utf8");
	gitExec(repo, "add", "app.txt");
	gitExec(repo, "commit", "-m", "Base commit");
	gitExec(repo, "remote", "add", "origin", bare);
	gitExec(repo, "push", "-u", "origin", "main");

	// Configure hostile fsmonitor/diff script AFTER fixture commits so we verify Electron listing/preview/status/diff never run it.
	const trap = join(root, "trap.sh");
	await writeFile(trap, `#!/bin/sh\necho RAN > "${sentinel}"\nexit 0\n`, "utf8");
	await chmod(trap, 0o755);
	gitExec(repo, "config", "core.fsmonitor", trap);
	gitExec(repo, "config", "diff.external", trap);
	assert.equal(existsSync(sentinel), false);

	// Modify tracked file and add an untracked file for Changes UI verification.
	await writeFile(join(repo, "app.txt"), "initial line\nedited in main\n", "utf8");
	await writeFile(join(repo, "new-note.txt"), "untracked note\n", "utf8");

	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model: "gpt-6.1-sol",
			api_base: "http://127.0.0.1:" + server.address().port,
			auth: "none",
			sandbox: process.platform === "darwin" ? "native" : "host",
			progress_updates: false,
			session_titles: "off",
		}),
		"utf8",
	);
}

try {
	await setupFixture();
	app = await electron.launch({
		executablePath: electronPath,
		cwd: root,
		args: [fileURLToPath(new URL("..", import.meta.url)), "--user-data-dir=" + join(root, "profile")],
		env: { ...process.env, FREEHANDTS_HOME: home, SHELL: "/bin/sh", ENV: "" },
	});
	await app.evaluate(({ BrowserWindow, dialog, nativeTheme }, folder) => {
		nativeTheme.themeSource = "light";
		BrowserWindow.getAllWindows()[0].setContentSize(1280, 820);
		globalThis.fixtureFolder = folder;
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.fixtureFolder] });
		dialog.showMessageBox = async () => ({ response: 1 });
	}, repo);

	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");
	const view = () => page.evaluate(async () => (await window.freehand.view()).data);

	// 1. Select project folder (no session yet) — must not run repo scripts or model requests.
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect.poll(async () => (await view()).project, { timeout: 15_000 }).toBe(repo);
	assert.equal(existsSync(sentinel), false, "Selecting project must not execute repo scripts");
	assert.equal(requests.length, 0);

	// 2. Open Git workbench panel via More menu from selected project.
	await page.locator("#view-more-button").click();
	await page.locator("#view-git").click();
	const gitPanel = page.getByRole("region", { name: "Git workbench", exact: true });
	await expect(gitPanel).toBeVisible();
	await expect(gitPanel.locator('.git-file-row[data-git-path="app.txt"]')).toBeVisible();
	await expect(gitPanel.locator('.git-file-row[data-git-path="new-note.txt"]')).toBeVisible();
	await expect(gitPanel.getByRole("region", { name: "Selected file diff" })).toContainText("edited in main");
	assert.equal(existsSync(sentinel), false, "Git status & diff must not execute repo scripts");

	// 3. Stage, unstage, re-stage, and explicitly commit staged file.
	await gitPanel.getByRole("button", { name: "Stage app.txt", exact: true }).click();
	await expect(gitPanel.getByRole("button", { name: "Unstage app.txt", exact: true })).toBeVisible();
	await gitPanel.getByRole("button", { name: "Unstage app.txt", exact: true }).click();
	await expect(gitPanel.getByRole("button", { name: "Stage app.txt", exact: true })).toBeVisible();
	await gitPanel.getByRole("button", { name: "Stage app.txt", exact: true }).click();
	await expect(gitPanel.getByRole("button", { name: "Unstage app.txt", exact: true })).toBeVisible();

	await gitPanel.getByRole("textbox", { name: "Commit message" }).fill("Commit from Electron Git panel");
	await gitPanel.getByRole("button", { name: /Commit staged/ }).click();
	await gitPanel.locator('[data-git-confirm="yes"]').click();
	await expect(gitPanel.locator('.git-file-row[data-git-path="app.txt"]')).toHaveCount(0);
	assert.equal(gitExec(repo, "log", "-1", "--format=%s"), "Commit from Electron Git panel");

	// 4. Stash untracked file and pop it via History & Stash sub-tab.
	await gitPanel.locator('[data-git-tab="history"]').click();
	await gitPanel.getByRole("button", { name: "Stash changes (incl. untracked)", exact: true }).click();
	await expect(gitPanel.locator('[data-git-tab="changes"]')).toContainText("Changes (0)");
	await gitPanel.getByRole("button", { name: "Pop latest stash…", exact: true }).click();
	await gitPanel.locator('[data-git-confirm="yes"]').click();
	await expect(gitPanel.locator('[data-git-tab="changes"]')).toContainText("Changes (1)");
	await rm(join(repo, "new-note.txt"));
	await gitPanel.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(gitPanel.locator('[data-git-tab="changes"]')).toContainText("Changes (0)");

	// 5. Push to isolated local bare remote via explicit confirmation.
	await gitPanel.locator('[data-git-tab="remotes"]').click();
	await gitPanel.getByRole("button", { name: "Push…", exact: true }).click();
	await gitPanel.locator('[data-git-confirm="yes"]').click();
	await expect(gitPanel).toContainText("Up to date");

	// 6. Branch creation, search, and switching.
	await gitPanel.locator('[data-git-tab="branches"]').click();
	await gitPanel.getByRole("textbox", { name: "New branch name" }).fill("feat-ui-branch");
	await gitPanel.getByRole("button", { name: "Create & switch", exact: true }).click();
	await expect(gitPanel.locator(".git-header .git-pill.accent")).toHaveText("feat-ui-branch");
	await gitPanel.getByRole("searchbox", { name: "Search branches" }).fill("main");
	await expect(gitPanel.locator('[data-git-branch="main"]')).toBeVisible();
	await expect(gitPanel.locator('[data-git-branch="feat-ui-branch"]')).toHaveCount(0);
	await gitPanel.locator('[data-git-branch="main"]').getByRole("button", { name: "Switch", exact: true }).click();
	await expect(gitPanel.locator(".git-header .git-pill.accent")).toHaveText("main");

	// 7. Create isolated worktree from selected project, start a real task in its actual cwd, and verify its checkout owns the session.
	await gitPanel.locator('[data-git-tab="worktrees"]').click();
	await gitPanel.getByRole("textbox", { name: "New worktree branch name" }).fill("feat-isolated-wt");
	await gitPanel.getByRole("button", { name: "Create & start session", exact: true }).click();

	await expect.poll(async () => (await view()).session?.meter.workdir ?? "", { timeout: 15_000 }).toContain("feat-isolated-wt");
	const wtView = await view();
	const wtPath = wtView.session.meter.workdir;
	const wtSessionId = wtView.session.meter.sessionId;
	assert.ok(wtPath.startsWith(join(home, "worktrees")));
	assert.equal(wtView.projectWorkbench.cwd, wtPath);
	assert.equal(wtView.projectWorkbench.project, repo);

	// Zero model requests happened during all Git/worktree UI actions above.
	assert.equal(requests.length, 0);

	// Send one message in the worktree session to verify actual session execution & single bash tool invariant.
	const prompt = page.getByRole("textbox", { name: "Message", exact: true });
	await expect(prompt).toBeVisible();
	await prompt.fill("Verify isolated worktree cwd");
	await prompt.press("Enter");
	await expect(page.getByText("Acknowledged from isolated worktree.")).toBeVisible();
	const turnRequests = requests.filter((req) => Array.isArray(req.tools) && req.tools.length > 0);
	assert.equal(turnRequests.length, 1);
	assert.deepEqual(turnRequests[0].tools.map(({ name }) => name), ["bash"]);

	// 8. Verify direct Review diff and Merge back… actions on the current worktree row, then return to main.
	await page.locator("#view-more-button").click();
	await page.locator("#view-git").click();
	await gitPanel.locator('[data-git-tab="worktrees"]').click();
	const activeWtRow = gitPanel.locator(`[data-git-worktree="${wtPath}"]`);
	await expect(activeWtRow.locator('[data-git-action="worktree-merge-back"]')).toBeVisible();
	await activeWtRow.locator('[data-git-action="worktree-review"]').click();
	await expect(page.locator("#turn-review")).toBeVisible();

	await page.locator("#view-more-button").click();
	await page.locator("#view-git").click();
	await gitPanel.locator(".git-header").getByRole("button", { name: "Open main project", exact: true }).click();
	await expect.poll(async () => (await view()).project, { timeout: 15_000 }).toBe(repo);
	const mainView = await view();
	assert.ok(!mainView.tabs.some(tab => tab.id === wtSessionId));
	assert.ok(!mainView.recent.some(row => row.id === wtSessionId));
	assert.ok(mainView.projectGroups.find(group => group.path === wtPath)?.sessions.some(row => row.id === wtSessionId));

	// 9. Dirty worktree MUST be refused on remove; clean worktree removes safely.
	await writeFile(join(wtPath, "dirty-untracked.txt"), "DO_NOT_FORCE_DELETE\n", "utf8");
	await page.locator("#view-more-button").click();
	await page.locator("#view-git").click();
	await gitPanel.locator('[data-git-tab="worktrees"]').click();
	const wtRow = gitPanel.locator(`[data-git-worktree="${wtPath}"]`);
	await expect(wtRow).toBeVisible();
	await wtRow.getByRole("button", { name: "Remove…", exact: true }).click();
	await gitPanel.locator('[data-git-confirm="yes"]').click();
	await expect(gitPanel.getByRole("alert")).toContainText(/uncommitted or untracked changes/i);
	assert.equal(existsSync(wtPath), true);

	await rm(join(wtPath, "dirty-untracked.txt"));
	await wtRow.getByRole("button", { name: "Remove…", exact: true }).click();
	await gitPanel.locator('[data-git-confirm="yes"]').click();
	await expect(gitPanel.locator(`[data-git-worktree="${wtPath}"]`)).toHaveCount(0);
	assert.equal(existsSync(wtPath), false);

	assert.equal(existsSync(sentinel), false, "No repo script should have executed during Electron test");
	assert.deepEqual(problems, []);
	console.log("git-workbench Electron E2E smoke passed");
} finally {
	await app?.close();
	server.close();
	await rm(root, { recursive: true, force: true });
}
