import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const output = resolve(process.env.FREEHANDTS_DESKTOP_WORKBENCH_OUTPUT ?? join(tmpdir(), "freehandts-workbench-shots"));
const root = await mkdtemp(join(tmpdir(), "freehand-workbench-smoke-"));
const home = join(root, "home");
const model = "gpt-6.1-sol";
const prompt = "Check the orchard inventory export.";
const reply = "The export check found a failed preview and a timed out probe.";
const commands = [
	{ command: "printf 'inventory ready\\n'", timeout_s: 5 },
	{ command: "printf 'missing preview\\n'; exit 7", timeout_s: 5 },
	{ command: "printf '%0752d\\n' 3", timeout_s: 5 },
	{ command: "sleep 3", timeout_s: 1 },
	{ command: "printf 'review complete\\n'", timeout_s: 5 },
];
const problems = [];
let served = 0;
let app;

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		assert.equal(req.headers.authorization, undefined);
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const last = input.findLast((item) => item.role !== "developer");
		if (served === 0) {
			assert.equal(last.role, "user");
			assert.ok(JSON.stringify(last).includes(prompt));
		} else {
			assert.equal(last.type, "function_call_output");
			assert.equal(last.call_id, `workbench-${served - 1}`);
		}
		assert.ok(served <= commands.length);
		const command = commands[served];
		const item = command
			? { type: "function_call", name: "bash", call_id: `workbench-${served}`, arguments: JSON.stringify(command) }
			: { type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] };
		served++;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify({
			type: "response.completed",
			response: { status: "completed", model, output: [item], usage: { input_tokens: 175, output_tokens: 35 } },
		})}\n\n`);
	} catch (error) {
		problems.push(error);
		res.writeHead(400, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: String(error) } }));
	}
});

try {
	await Promise.all([mkdir(home), mkdir(output, { recursive: true })]);
	await new Promise((done, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", done);
	});
	await writeFile(join(home, "config.json"), JSON.stringify({
		model, api_base: `http://127.0.0.1:${server.address().port}`, auth: "none",
		sandbox: "host", context_window: 16000, progress_updates: false,
	}));
	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${join(root, "profile")}`],
		env: { ...process.env, FREEHANDTS_HOME: home, OPENAI_API_KEY: "" },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	// Let Electron supply the color scheme.
	await page.emulateMedia({ colorScheme: null });
	await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "light"; });
	await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	await page.evaluate(() => {
		const theme = document.querySelector("#theme");
		theme.value = "system";
		theme.dispatchEvent(new Event("change", { bubbles: true }));
	});
	const scheme = (value) => page.evaluate((value) => matchMedia(`(prefers-color-scheme: ${value})`).matches, value);
	const canvas = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
	await expect.poll(() => scheme("light")).toBe(true);
	const lightCanvas = await canvas();
	const get = (id) => page.locator(`#${id}`);
	await expect(get("phase")).toHaveText("Ready");
	await get("new-session").click();
	await get("prompt").fill(prompt);
	await get("prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toHaveText(reply, { timeout: 20_000 });
	await expect(get("phase")).toHaveText("Ready");

	const group = page.locator(".tool-group");
	const summary = group.locator(":scope > summary");
	await expect(summary).toHaveText(/5 Bash commands.*1 failed.*1 timed out/);
	await expect(group).toHaveJSProperty("open", false);
	await summary.press("Enter");
	for (const [index, { command }] of commands.entries()) {
		const tool = group.locator(".tool").nth(index);
		if (!(await tool.evaluate((details) => details.open))) await tool.locator("summary").press("Space");
		await expect(tool.locator(".tool-input")).toHaveText(command);
		await expect(tool.locator(".tool-output")).toBeVisible();
	}
	await expect(group.locator(".tool-output").nth(1)).toHaveText("missing preview");
	await expect(group.locator(".tool-output").nth(2)).toHaveText(/^0{751}3$/);
	await expect(group.locator(".tool-state").nth(1)).toHaveText("Exit 7");
	await expect(group.locator(".tool-state").nth(3)).toHaveText("Timed out");
	await summary.press("Enter");
	await expect(group).toHaveJSProperty("open", false);

	await get("open-settings").click();
	await expect(get("tool-visibility")).toBeVisible();
	await get("tool-visibility").selectOption("hide_all");
	await get("settings-close").click();
	await expect(group).toBeHidden();
	await get("open-settings").click();
	await get("tool-visibility").selectOption("hide_successful");
	await get("settings-close").click();
	await expect(group).toBeVisible();
	await summary.press("Enter");
	await expect(group.locator('.tool[data-tool-state="ok"]').first()).toBeHidden();
	await expect(group.locator('.tool[data-tool-state="failed"]')).toBeVisible();
	await summary.press("Enter");
	await get("open-settings").click();
	await get("tool-visibility").selectOption("show_all");
	await get("settings-close").click();
	await expect(group).toBeVisible();

	// Verify orthogonal bottom terminal drawer alongside chat (1-click) + side-split toggle on Files panel.
	await get("view-terminal").click();
	await expect(get("human-terminal-panel")).toBeVisible();
	await expect(get("terminal-drawer-resizer")).toBeVisible();
	await expect(get("scroll")).toBeVisible();
	await get("human-terminal-panel").getByRole("button", { name: "Hide terminal", exact: true }).click();
	await expect(get("human-terminal-panel")).toBeHidden();

	await get("view-files").click();
	await expect(get("project-files-panel")).toBeVisible();
	await expect(get("scroll")).toBeVisible();
	await expect(get("workbench-resizer")).toBeVisible();
	await get("toggle-split-pane").click();
	await expect(get("scroll")).toBeHidden();
	await get("toggle-split-pane").click();
	await expect(get("scroll")).toBeVisible();
	await get("view-chat").click();

	await app.evaluate(({ BrowserWindow, nativeTheme }) => {
		nativeTheme.themeSource = "dark";
		const window = BrowserWindow.getAllWindows()[0];
		window.setContentSize(925, 710);
		window.webContents.setZoomFactor(1.35);
	});
	await expect.poll(() => page.evaluate(() => innerWidth)).toBeCloseTo(925 / 1.35, -1);
	await expect.poll(() => scheme("dark")).toBe(true);
	await expect.poll(canvas).not.toBe(lightCanvas);
	await expect(page.locator("html")).toHaveAttribute("data-theme", "system");
	await expect(get("sidebar")).toBeHidden();
	await expect(get("inspector")).toBeHidden();
	await expect(summary).toBeInViewport();
	await expect(get("compose-meter-summary")).toBeVisible();
	await expect(get("compose-context")).toBeHidden();
	await get("compose-meter-summary").click();
	const contextWindow = await page.evaluate(() => new Intl.NumberFormat().format(16000));
	await expect(get("compose-context")).toContainText(` / ${contextWindow}`);
	await expect(get("compose-cost")).toHaveText(/Est\. cost (?:.*\p{N}|Unknown)/u);
	await expect(get("compose-bash")).toHaveText("Bash host");
	for (const id of ["compose-context", "compose-cost", "compose-bash", "prompt", "send"]) {
		await expect(get(id)).toBeInViewport({ ratio: 0.98 });
	}
	await get("prompt").fill("Check the preview again.");
	await expect(get("send")).toBeEnabled();
	await get("prompt").clear();

	await page.mouse.move(2, 2);
	await page.evaluate(() => document.activeElement?.blur());
	const screenshot = await app.evaluate(async ({ BrowserWindow }) => {
		const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
		return image.toPNG().toString("base64");
	});
	const shot = join(output, "workbench-narrow-dark.png");
	await writeFile(shot, Buffer.from(screenshot, "base64"));
	assert.equal(served, commands.length + 1);
	assert.deepEqual(problems, []);
	process.stdout.write(`Electron workbench smoke passed on ${process.platform}. Screenshot: ${shot}\n`);
} finally {
	await app?.close().catch(() => {});
	server.closeAllConnections();
	if (server.listening) await new Promise((done) => server.close(done));
	await rm(root, { recursive: true, force: true });
}
