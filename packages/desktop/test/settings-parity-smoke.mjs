import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { expect } from "@playwright/test";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "freehand-desktop-settings-parity-smoke-"));
const home = join(root, "home");
const profile = join(root, "profile");
const project = join(root, "project");
const env = { ...process.env, FREEHANDTS_HOME: home, OPENAI_API_KEY: "" };
const electronArgs = [appDir, `--user-data-dir=${profile}`];
if (process.platform === "linux" && process.env.CI) electronArgs.unshift("--no-sandbox");
const problems = [];
const requests = [];
let mainCount = 0;
let sugCount = 0;
let app;

const server = createServer((req, res) => {
	const chunks = [];
	req.on("data", (chunk) => chunks.push(chunk));
	req.on("end", () => {
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push(body);
		res.writeHead(200, { "Content-Type": "application/json" });
		const isSuggestion = typeof body.instructions === "string" && body.instructions.includes("Predict the person's next message");
		if (isSuggestion) {
			sugCount += 1;
			const suggestionText = sugCount === 1 ? "Verify turn one" : "Add a regression test";
			res.end(JSON.stringify({
				id: `resp_sug_${sugCount}`,
				model: "gpt-6.1-sol",
				status: "completed",
				usage: { input_tokens: 777, output_tokens: 33 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: suggestionText }] }],
			}));
			return;
		}
		mainCount += 1;
		res.end(JSON.stringify({
			id: `resp_main_${mainCount}`,
			model: "gpt-6.1-sol",
			status: "completed",
			usage: { input_tokens: 150, output_tokens: 30 },
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Main reply #${mainCount}.` }] }],
		}));
	});
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const apiBase = `http://127.0.0.1:${server.address().port}/v1`;

try {
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	const marker = join(project, "script-must-not-run");
	const settingsFile = join(home, "config.json");
	await writeFile(
		settingsFile,
		JSON.stringify({
			provider: "openai-responses",
			api_base: apiBase,
			auth: "none",
			model: "gpt-6.1-sol",
			stream: false,
			mid_turn_steering: false,
			session_titles: "off",
			sandbox: "host",
			project_scripts: { [project]: [{ name: "auto", command: `touch ${marker}`, setup: true }] },
		}),
	);

	app = await electron.launch({ executablePath: electronPath, args: electronArgs, env });
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") problems.push(message.text());
	});

	// 1. Default session: compaction OFF, next_question OFF -> sending a turn produces EXACTLY 1 request (0 summary, 0 suggestion).
	await expect(page.locator("#new-session")).toBeVisible();
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();
	const view1 = await page.evaluate(() => window.freehand.view());
	assert.ok(view1.ok && view1.data.session);
	const sid = view1.data.session.meter.sessionId;
	const sessionConfigPath = join(home, "sessions", sid, "config.json");
	const sessionMetaPath = join(home, "sessions", sid, ".state", "meta.json");
	const sessionTranscriptPath = join(home, "sessions", sid, "transcript.json");

	await page.locator("#prompt").fill("First question.");
	await page.locator("#send").click();
	await expect(page.locator("#timeline")).toContainText("Main reply #1.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	await wait(300);
	assert.equal(requests.length, 1, "Default off must produce zero compaction and zero suggestion requests");
	await expect(page.locator("#next-question")).toBeHidden();

	// 2. Context compaction: enable for current session only (threshold, headroom, keep recent), leaving defaults off.
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	await page.locator("#settings-scope").selectOption("session");
	await expect(page.locator("#settings-compaction-enabled")).not.toBeChecked();
	await page.locator("#settings-compaction-enabled").check();
	await expect(page.locator("#settings-compaction-tuning")).toBeVisible();
	await page.locator("#settings-compaction-threshold").fill("42000");
	await page.locator("#settings-compaction-reserve").fill("8000");
	await page.locator("#settings-compaction-recent").fill("12000");
	await page.locator("#settings-compaction-save").click();
	await wait(150);
	const sessionCfgAfterCompaction = JSON.parse(await readFile(sessionConfigPath, "utf8"));
	assert.deepEqual(sessionCfgAfterCompaction.compaction, {
		enabled: true,
		threshold_tokens: 42000,
		reserve_tokens: 8000,
		keep_recent_tokens: 12000,
		model_overrides: {},
	});
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).compaction, undefined);

	// Switch to defaults scope -> still off; enable for defaults -> saved in config.json.
	await page.locator("#settings-scope").selectOption("defaults");
	await expect(page.locator("#settings-compaction-enabled")).not.toBeChecked();
	await page.locator("#settings-compaction-enabled").check();
	await page.locator("#settings-compaction-threshold").fill("80000");
	await page.locator("#settings-compaction-save").click();
	await wait(150);
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).compaction.enabled, true);
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).compaction.threshold_tokens, 80000);

	// 3. User Skills CRUD in Settings (no project scripts run, zero model requests).
	await page.locator("#settings-skill-new").click();
	await page.locator("#settings-skill-name").fill("audit-diff");
	await page.locator("#settings-skill-text").fill("---\nname: audit-diff\ndescription: Inspect git diffs carefully\n---\nCheck every hunk.\n");
	await page.locator("#settings-skill-save").click();
	await expect(page.locator("#settings-skills-list")).toContainText("audit-diff");
	await expect(page.locator("#settings-skills-list")).toContainText("Inspect git diffs carefully");
	assert.equal(existsSync(join(home, "skills", "audit-diff", "SKILL.md")), true);
	await page.locator("#settings-skills-list").getByRole("button", { name: "Remove" }).click();
	await expect(page.locator("#settings-skills-list")).toContainText("No user skills saved yet.");
	assert.equal(existsSync(join(home, "skills", "audit-diff", "SKILL.md")), false);

	// 4. MCP Servers CRUD in Settings (reuses config.json mcp_servers, spawns nothing).
	await page.locator("#settings-mcp-new").click();
	await page.locator("#settings-mcp-name").fill("docs");
	await page.locator("#settings-mcp-command").fill("npx -y @modelcontextprotocol/server-filesystem .");
	await page.locator("#settings-mcp-pairs").fill("READONLY=1");
	await page.locator("#settings-mcp-save").click();
	await expect(page.locator("#settings-mcp-list")).toContainText("docs");
	assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).mcp_servers.docs, {
		command: "npx",
		args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
		env: { READONLY: "1" },
	});
	await page.locator("#settings-mcp-list").getByRole("button", { name: "Remove" }).click();
	await expect(page.locator("#settings-mcp-list")).toContainText("No MCP servers configured.");
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).mcp_servers, undefined);
	assert.equal(existsSync(marker), false);
	assert.equal(requests.length, 1);

	// 5. Next-question suggestions: explicit cost consent required; cancel leaves off; confirm enables for current session.
	await page.locator("#settings-scope").selectOption("session");
	await expect(page.locator("#settings-next-question")).toHaveAttribute("aria-checked", "false");
	await page.locator("#settings-next-question").click();
	await expect(page.locator("#settings-next-question-consent")).toBeVisible();
	await expect(page.locator("#settings-next-question-consent")).toContainText("separate request");
	await expect(page.locator("#settings-next-question-consent")).toContainText("may increase your costs");
	await page.locator("#settings-next-question-cancel").click();
	await expect(page.locator("#settings-next-question-consent")).toBeHidden();
	await expect(page.locator("#settings-next-question")).toHaveAttribute("aria-checked", "false");
	assert.equal(JSON.parse(await readFile(sessionConfigPath, "utf8")).next_question, undefined);

	// Confirm enabling for current session -> defaults remain off, session gets next_question: true.
	await page.locator("#settings-next-question").click();
	await page.locator("#settings-next-question-confirm").click();
	await expect(page.locator("#settings-next-question")).toHaveAttribute("aria-checked", "true");
	assert.equal(JSON.parse(await readFile(sessionConfigPath, "utf8")).next_question, true);
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).next_question, undefined);
	await page.locator("#settings-close").click();
	await expect(page.locator("#settings-dialog")).toBeHidden();

	// Opting in immediately generates a suggestion for the already-settled Turn 1.
	await expect(page.locator("#next-question")).toBeVisible();
	await expect(page.locator("#next-question-text")).toHaveText("Verify turn one");
	assert.equal(requests.length, 2, "Expected 1st main + Turn 1 suggestion");

	// Turn 2: main request + independent suggestion request; ghost updates, Tab fills draft without sending!
	await page.locator("#prompt").fill("Second question.");
	await page.locator("#send").click();
	await expect(page.locator("#timeline")).toContainText("Main reply #2.");
	await expect(page.locator("#next-question")).toBeVisible();
	await expect(page.locator("#next-question-text")).toHaveText("Add a regression test");
	assert.equal(requests.length, 4, "Expected 2 main + 2 independent suggestion requests");

	// Verify per-request wire payloads: main request retains official tools, suggestion request is isolated.
	const mainReq = requests[2];
	const sugReq = requests[3];
	assert.deepEqual(mainReq.tools.map((t) => t.name), ["bash"]);
	assert.deepEqual(sugReq.tools, []);
	assert.deepEqual(sugReq.reasoning, { effort: "low", summary: "auto" });
	assert.equal(sugReq.max_output_tokens, 512);
	assert.equal("prompt_cache_key" in sugReq, false);

	// Main session meta.json and transcript.json exclude suggestion usage (2 main calls = 300 input, 60 output, NOT +777/+33!).
	const meta = JSON.parse(await readFile(sessionMetaPath, "utf8"));
	assert.equal(meta.model_calls, 2);
	assert.equal(meta.input_tokens, 300);
	assert.equal(meta.output_tokens, 60);
	const transcript = await readFile(sessionTranscriptPath, "utf8");
	assert.doesNotMatch(transcript, /Verify turn one/);
	assert.doesNotMatch(transcript, /Add a regression test/);

	// Ghost is NOT a draft: prompt is empty, Send disabled, Enter does not send.
	await expect(page.locator("#prompt")).toHaveValue("");
	await expect(page.locator("#send")).toBeDisabled();
	await page.locator("#prompt").focus();
	await page.keyboard.press("Enter");
	await wait(150);
	assert.equal(requests.length, 4);
	await expect(page.locator("#prompt")).toHaveValue("");

	// Tab fills draft ONLY (does not send!).
	await page.keyboard.press("Tab");
	await expect(page.locator("#prompt")).toHaveValue("Add a regression test");
	await expect(page.locator("#next-question")).toBeHidden();
	await wait(150);
	assert.equal(requests.length, 4);

	// Clearing draft restores cached suggestion without making another HTTP request.
	await page.locator("#prompt").fill("");
	await expect(page.locator("#next-question")).toBeVisible();
	assert.equal(requests.length, 4);

	// Escape dismisses ghost without modifying prompt.
	await page.locator("#prompt").focus();
	await page.keyboard.press("Escape");
	await expect(page.locator("#next-question")).toBeHidden();
	await expect(page.locator("#prompt")).toHaveValue("");

	assert.deepEqual(problems, []);
	console.log("desktop settings parity smoke (compaction, skills, mcp, suggestions) passed");
} finally {
	if (app) await app.close();
	await new Promise((resolve) => server.close(() => resolve()));
	await rm(root, { recursive: true, force: true });
}
