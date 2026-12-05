import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";
import { expect } from "@playwright/test";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "freehand-desktop-tier-smoke-"));
const home = join(root, "home");
const profile = join(root, "profile");
const project = join(root, "project");
const env = { ...process.env, FREEHANDTS_HOME: home, OPENAI_API_KEY: "" };
const electronArgs = [appDir, `--user-data-dir=${profile}`];
if (process.platform === "linux" && process.env.CI) electronArgs.unshift("--no-sandbox");
const problems = [];
let app;

try {
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	const settingsFile = join(home, "config.json");
	await writeFile(
		settingsFile,
		JSON.stringify({
			provider: "openai-responses",
			model: "custom-model",
			reasoning_effort: "high",
			sandbox: "host",
		}),
	);

	app = await electron.launch({ executablePath: electronPath, args: electronArgs, env });
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") problems.push(message.text());
	});

	// Create an existing session to confirm connection changes only affect new sessions.
	await expect(page.locator("#new-session")).toBeVisible();
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();
	const viewBefore = await page.evaluate(() => window.freehand.view());
	assert.ok(viewBefore.ok && viewBefore.data.session);
	const existingSessionId = viewBefore.data.session.meter.sessionId;
	const existingSessionConfigPath = join(home, "sessions", existingSessionId, "config.json");
	const existingSessionBefore = JSON.parse(await readFile(existingSessionConfigPath, "utf8"));

	// 1. Round-trip priority -> default -> unspecified (clear), preserving existing session.
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-dialog")).toBeVisible();
	await expect(page.locator("#settings-service-tier")).toBeVisible();
	await expect(page.locator("#settings-service-tier")).toHaveValue("");
	await expect(page.locator("#settings-service-tier-hint")).toContainText("ChatGPT plan support is not confirmed");
	await page.locator("#settings-service-tier").selectOption("priority");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).service_tier, "priority");
	assert.deepEqual(JSON.parse(await readFile(existingSessionConfigPath, "utf8")), existingSessionBefore);

	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-service-tier")).toHaveValue("priority");
	await page.locator("#settings-service-tier").selectOption("default");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).service_tier, "default");

	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-service-tier")).toHaveValue("default");
	await page.locator("#settings-service-tier").selectOption("");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal("service_tier" in JSON.parse(await readFile(settingsFile, "utf8")), false);

	// 2. Preserve custom/future tier name across unrelated saves, and preserve draft on failed save.
	const withFuture = JSON.parse(await readFile(settingsFile, "utf8"));
	await writeFile(settingsFile, JSON.stringify({ ...withFuture, service_tier: "future-tier" }));
	await page.locator("#open-settings").click();
	await expect(page.locator("#settings-service-tier")).toHaveValue("future-tier");
	await page.locator("#settings-model").fill("custom-model-2");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).service_tier, "future-tier");

	// Trigger a validation failure (embedded credentials in endpoint) and verify tier draft stays intact.
	await page.locator("#open-settings").click();
	await page.locator("#settings-service-tier").selectOption("priority");
	await page.locator("#settings-endpoint").fill("https://user:secret@example.invalid/v1");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-error")).toContainText("without embedded credentials");
	await expect(page.locator("#settings-service-tier")).toHaveValue("priority");
	await expect(page.locator("#settings-service-tier")).toBeEnabled();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).service_tier, "future-tier");
	await page.locator("#settings-cancel").click();
	await expect(page.locator("#settings-dialog")).toBeHidden();

	// 3. Per-model tier overrides (explicit override -> inherit connection -> explicit default -> hidden & cleared on protocol switch).
	await page.locator("#open-settings").click();
	await page.locator("#settings-add-model-tier").click();
	await page.locator('[aria-label="Override model ID"]').first().fill("custom-model-2");
	await page.locator('[aria-label="Override service_tier"]').first().selectOption("flex");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).model_options["custom-model-2"].service_tier, "flex");

	await page.locator("#open-settings").click();
	await expect(page.locator('[aria-label="Override service_tier"]').first()).toHaveValue("flex");
	await page.locator('[aria-label="Override service_tier"]').first().selectOption("");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).model_options, { "custom-model-2": {} });

	await page.locator("#open-settings").click();
	await page.locator('[aria-label="Override service_tier"]').first().selectOption("default");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).model_options["custom-model-2"].service_tier, "default");

	// Switch protocol to anthropic / openai-chat -> tier UI hidden; save on openai-chat -> tiers cleared.
	await page.locator("#open-settings").click();
	for (const provider of ["anthropic", "openai-chat"]) {
		await page.locator("#settings-provider").selectOption(provider);
		await expect(page.locator("#settings-tier-wrap")).toBeHidden();
		await expect(page.locator("#settings-model-tiers-wrap")).toBeHidden();
	}
	await page.locator("#settings-auth").selectOption("none");
	await page.locator("#settings-endpoint").fill("http://127.0.0.1:9000/v1");
	await page.locator("#settings-model").fill("custom-model-2");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	const afterProtocolSwitch = JSON.parse(await readFile(settingsFile, "utf8"));
	assert.equal("service_tier" in afterProtocolSwitch, false);
	assert.deepEqual(afterProtocolSwitch.model_options, { "custom-model-2": {} });

	// 4. Connection profiles CRUD: create non-default profile with priority tier, activate it, then delete the old one.
	await page.locator("#open-settings").click();
	await page.locator("#settings-profile-new").click();
	await page.locator("#settings-profile-name").fill("OpenAI Priority");
	await page.locator("#settings-provider").selectOption("openai-responses");
	await expect(page.locator("#settings-tier-wrap")).toBeVisible();
	await page.locator("#settings-model").fill("gpt-priority");
	await page.locator("#settings-service-tier").selectOption("priority");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page.locator("#settings-dialog")).toBeHidden();
	// Default connection is still the previous openai-chat profile.
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).provider, "openai-chat");

	await page.locator("#open-settings").click();
	const priorityId = await page.evaluate(() => {
		const select = document.getElementById("settings-profile");
		const opt = [...select.options].find((o) => o.textContent.includes("OpenAI Priority"));
		return opt ? opt.value : "";
	});
	assert.ok(priorityId);
	await page.locator("#settings-profile").selectOption(priorityId);
	await expect(page.locator("#settings-service-tier")).toHaveValue("priority");
	await page.locator("#settings-profile-activate").click();
	await expect(page.locator("#settings-profile-activate")).toBeDisabled();
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).active_connection, priorityId);
	assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).service_tier, "priority");

	// Delete the now-inactive original profile.
	await page.locator("#settings-profile").selectOption("current");
	await expect(page.locator("#settings-profile-delete")).toBeEnabled();
	await page.locator("#settings-profile-delete").click();
	await expect(page.locator("#settings-profile")).toHaveValue(priorityId);
	assert.equal(Object.keys(JSON.parse(await readFile(settingsFile, "utf8")).connections).length, 1);
	assert.deepEqual(JSON.parse(await readFile(existingSessionConfigPath, "utf8")), existingSessionBefore);
	await page.locator("#settings-close").click();
	await expect(page.locator("#settings-dialog")).toBeHidden();

	assert.deepEqual(problems, []);
	console.log("desktop service_tier and connection profiles smoke passed");
} finally {
	if (app) await app.close();
	await rm(root, { recursive: true, force: true });
}
