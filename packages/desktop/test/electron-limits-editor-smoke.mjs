import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "freehand-electron-workbench-"));
const home = join(root, "home");
const profile = join(root, "profile");
const project = join(root, "demo-project");
const fakeBinDir = join(root, "fake-bin");
const editorArgsLog = join(root, "editor-args.jsonl");
const codexCountFile = join(root, "codex-count.txt");
const problems = [];

let app;
try {
	await Promise.all([
		mkdir(home, { recursive: true }),
		mkdir(profile, { recursive: true }),
		mkdir(join(project, "src"), { recursive: true }),
		mkdir(fakeBinDir, { recursive: true }),
	]);
	await writeFile(join(project, "src", "index.ts"), "export const answer = 42;\nexport const lineTwo = true;\n");
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model: "gpt-6.1-sol",
			api_base: "http://127.0.0.1:1/v1",
			auth: "none",
			sandbox: "host",
		}),
	);
	await writeFile(
		join(home, "auth.json"),
		JSON.stringify({
			active: "acct-smoke",
			accounts: {
				"acct-smoke": {
					client_id: "app_smoke",
					access_token: "fake-access",
					refresh_token: "fake-refresh",
					plan_usage: true,
					expires_at: Math.floor(Date.now() / 1000) + 3600,
				},
			},
			api_keys: {},
		}),
	);

	const fakeCodex = join(fakeBinDir, "codex");
	await writeFile(
		fakeCodex,
		`#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";
const countFile = ${JSON.stringify(codexCountFile)};
appendFileSync(countFile, "1\\n");
const callNum = existsSync(countFile) ? readFileSync(countFile, "utf8").trim().split("\\n").length : 1;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
	} else if (msg.method === "account/read") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { email: "bob@example.com", planType: "pro" } } }) + "\\n");
	} else if (msg.method === "account/rateLimits/read") {
		const usedPrimary = callNum > 1 ? 30 : 15;
		process.stdout.write(JSON.stringify({
			id: msg.id,
			result: {
				rateLimitsByLimitId: {
					codex: {
						planType: "pro",
						primary: { usedPercent: usedPrimary, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 5400 },
						secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 259200 },
					},
				},
			},
		}) + "\\n");
	}
});
`,
	);
	await chmod(fakeCodex, 0o755);

	for (const ed of ["code", "cursor", "windsurf", "zed"]) {
		const edPath = join(fakeBinDir, ed);
		await writeFile(
			edPath,
			`#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(editorArgsLog)}, JSON.stringify({ editor: ${JSON.stringify(ed)}, args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
`,
		);
		await chmod(edPath, 0o755);
	}

	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${profile}`],
		env: {
			...process.env,
			FREEHANDTS_HOME: home,
			FREEHANDTS_DESKTOP_NO_FOCUS: "1",
			PATH: `${fakeBinDir}:${process.env["PATH"] ?? ""}`,
		},
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));

	await expect(page.locator("#phase")).toHaveText("Ready", { timeout: 20_000 });
	assert.notEqual(await page.evaluate(() => document.documentElement.dataset.freehandClient), "web");

	// 1. Register project via real UI + Electron IPC
	await page.locator("#pick-project").click();
	await expect(page.locator("#add-project-dialog")).toBeVisible();
	await page.locator("#add-project-path-input").fill(project);
	await page.locator("#add-project-local-submit").click();
	await expect(page.locator("#project-name")).toHaveText("demo-project", { timeout: 10_000 });

	// 2. Sidebar shows ChatGPT plan quota via Electron IPC
	const sidebarLimits = page.locator("#sidebar-plan-limits");
	await expect(sidebarLimits).toBeVisible({ timeout: 10_000 });
	await expect(sidebarLimits).toContainText("85% left");
	await sidebarLimits.locator("summary").click();
	await expect(sidebarLimits).toContainText("Codex CLI");
	await expect(sidebarLimits).toContainText("bob@example.com");
	await expect(sidebarLimits).toContainText("5h limit");
	await expect(sidebarLimits).toContainText("Weekly limit");

	// 3. Settings shows Plan limits + Refresh and External Editor choice (zed)
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	await page.locator("#preferred-editor").selectOption("zed");
	await page.locator('#settings-nav [data-settings-section="settings-workspace-data"]').click();
	await expect(page.locator("#wd-plan-limits")).toContainText("Codex CLI", { timeout: 10_000 });
	await expect(page.locator("#wd-plan-limits")).toContainText("bob@example.com");
	await expect(page.locator("#wd-plan-limits")).toContainText("85% left");
	await page.locator("#wd-limits-refresh").click();
	await expect(page.locator("#wd-plan-limits")).toContainText("70% left", { timeout: 10_000 });
	await page.locator("#settings-close").click();

	// 4. Open workspace file from Files panel -> invokes Zed with direct argv
	await page.locator("#view-files").click();
	await expect(page.locator("#project-files-panel")).toBeVisible();
	await page.locator('#project-files-panel button.wb-file-row[data-path="src"]').click();
	await page.locator('#project-files-panel button.wb-file-row[data-path="src/index.ts"]').click();
	await expect(page.locator("#project-files-panel .wb-open-editor")).toBeVisible();
	await page.locator("#project-files-panel .wb-open-editor").click();
	await expect.poll(async () => {
		try {
			return (await readFile(editorArgsLog, "utf8")).trim().split("\n").length;
		} catch {
			return 0;
		}
	}, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
	const entry = JSON.parse((await readFile(editorArgsLog, "utf8")).trim().split("\n")[0]);
	assert.equal(entry.editor, "zed");
	assert.deepEqual(entry.args, [`${await realpath(join(project, "src", "index.ts"))}:1`]);
	assert.equal(entry.cwd, await realpath(project));

	// 5. Boundary validation rejects outside path over Electron IPC
	const blocked = await page.evaluate(async () => {
		const v = await window.freehand.view();
		if (!v.ok || !v.data.projectWorkbench) throw new Error("Missing workbench");
		return await window.freehand.openInEditor({
			target: v.data.projectWorkbench.target,
			path: "../home/auth.json",
			line: 1,
			editor: "code",
		});
	});
	assert.equal(blocked.ok, false);
	assert.match(blocked.error, /inside the active workspace/i);

	assert.deepEqual(problems, []);
	process.stdout.write("Electron IPC (limits + external editor) real smoke passed.\n");
} finally {
	await app?.close().catch(() => {});
	await rm(root, { recursive: true, force: true });
}
