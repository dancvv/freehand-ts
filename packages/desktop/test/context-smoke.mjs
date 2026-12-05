import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-context-smoke-")));
const home = join(root, "freehand-home");
const project = join(root, "project");
const profile = join(root, "profile");
const hookDir = join(root, "hooks");
const shotsDir = process.env.FREEHANDTS_CONTEXT_SHOTS ? resolve(process.env.FREEHANDTS_CONTEXT_SHOTS) : "";
const requests = [];
const problems = [];
let app;

const call = (id, command) => ({
	type: "function_call",
	name: "bash",
	call_id: id,
	arguments: JSON.stringify({ command, timeout_s: 15 }),
});
const assistant = (text) => ({
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text }],
});

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		assert.deepEqual(body.tools.map(({ name }) => name), ["bash"]);
		requests.push(body);
		const last = body.input.findLast((item) => item.role !== "developer");
		const serialized = JSON.stringify(last);

		let output;
		let usage;
		if (last.type === "function_call_output" && last.call_id === "ctx_bash_1") {
			output = [
				{
					type: "reasoning",
					summary: [{ type: "summary_text", text: "Verified command output." }],
					encrypted_content: "ENCRYPTED_REASONING_TOKEN_MUST_NOT_LEAK",
				},
				assistant("Context smoke reply complete."),
			];
			usage = { input_tokens: 120, output_tokens: 24 };
		} else if (serialized.includes("Run a read-only context check.")) {
			output = [call("ctx_bash_1", "printf 'context-smoke-ok\\n'")];
			usage = { input_tokens: 80, output_tokens: 16 };
		} else if (serialized.includes("Second session marker prompt.")) {
			output = [assistant("Second session context reply.")];
			usage = { input_tokens: 60, output_tokens: 12 };
		} else {
			throw new Error(`Unexpected fake provider input: ${serialized}`);
		}

		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			`data: ${JSON.stringify({
				type: "response.completed",
				response: { model: "gpt-6.1-sol", status: "completed", output, usage },
			})}\n\n`,
		);
	} catch (error) {
		problems.push(error);
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});

async function fingerprintFiles(files) {
	return await Promise.all(
		files.map(async (file) => {
			const raw = await readFile(file);
			const st = await stat(file);
			return {
				file,
				sha256: createHash("sha256").update(raw).digest("hex"),
				mtimeMs: st.mtimeMs,
			};
		}),
	);
}

async function readOptional(file) {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (error && error.code === "ENOENT") return "";
		throw error;
	}
}

let unreadablePath = "";

try {
	await Promise.all([home, project, profile, hookDir].map((dir) => mkdir(dir, { recursive: true })));
	await writeFile(join(project, "README.md"), "# Context smoke fixture\n");
	await new Promise((done) => server.listen(0, "127.0.0.1", done));

	const hookFiles = {
		session_start: join(hookDir, "session-start.log"),
		pre_bash: join(hookDir, "pre-bash.log"),
		post_bash: join(hookDir, "post-bash.log"),
		post_turn: join(hookDir, "post-turn.log"),
	};

	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model: "gpt-6.1-sol",
			api_base: `http://127.0.0.1:${server.address().port}`,
			auth: "none",
			context_window: 500_000,
			sandbox: "host",
			progress_updates: false,
			hooks: {
				session_start: `printf 'start\\n' >> '${hookFiles.session_start}'`,
				pre_bash: `printf 'pre\\n' >> '${hookFiles.pre_bash}'`,
				post_bash: `printf 'post\\n' >> '${hookFiles.post_bash}'`,
				post_turn: `printf 'turn\\n' >> '${hookFiles.post_turn}'`,
			},
		}),
	);
	if (shotsDir) await mkdir(shotsDir, { recursive: true });

	app = await electron.launch({
		executablePath: electronPath,
		cwd: root,
		args: [fileURLToPath(new URL("..", import.meta.url)), `--user-data-dir=${profile}`],
		env: { ...process.env, FREEHANDTS_HOME: home, SHELL: "/bin/sh", ENV: "" },
	});

	await app.evaluate(({ BrowserWindow, clipboard, dialog, nativeTheme }, folder) => {
		nativeTheme.themeSource = "dark";
		BrowserWindow.getAllWindows()[0].setContentSize(1240, 800);
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 1 });
		clipboard.writeText = (value) => { globalThis.fixtureClipboard = value; };
	}, project);

	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await expect(page.locator("#phase")).toHaveText("Ready");

	const getView = () => page.evaluate(async () => (await window.freehand.view()).data);
	const shot = async (name) => {
		if (!shotsDir) return;
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
		const png = await app.evaluate(async ({ BrowserWindow }) =>
			(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"));
		await writeFile(join(shotsDir, `${name}.png`), Buffer.from(png, "base64"));
	};

	// Open project and start genuine Session A
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect.poll(async () => (await getView()).project).toBe(project);
	await page.locator("#new-session").click();
	await expect.poll(async () => (await getView()).session?.meter.sessionId ?? null).not.toBeNull();
	const sessionA = (await getView()).session.meter.sessionId;

	// Run a real turn with Bash + reasoning + assistant reply
	const prompt = page.locator("#prompt");
	await prompt.fill("Run a read-only context check.");
	await prompt.press("Enter");
	await expect(page.locator("#timeline")).toContainText("Context smoke reply complete.", { timeout: 20_000 });
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(requests.length, 2);

	const sessionADir = join(home, "sessions", sessionA);
	const watchedFiles = [
		join(sessionADir, "transcript.json"),
		join(sessionADir, "config.json"),
		join(sessionADir, "session.json"),
		join(sessionADir, ".state", "meta.json"),
		join(sessionADir, "log", "journal.jsonl"),
	];
	const beforeHashes = await fingerprintFiles(watchedFiles);
	const beforeHooks = await Promise.all(Object.values(hookFiles).map(readOptional));
	const beforeRequests = requests.length;

	// Open Session menu with real keyboard interaction
	const menuBtn = page.locator("#session-menu-button");
	await expect(menuBtn).toBeVisible();
	await menuBtn.focus();
	await page.keyboard.press("Enter");
	const menu = page.locator("#session-menu");
	await expect(menu).toBeVisible();
	await expect(page.locator("#session-menu-summary")).toContainText("120 of 500K tokens in context");
	await expect(page.locator("#menu-open-context")).toBeFocused();
	await shot("context-01-session-menu");

	// Activate "Look inside the model's context" with keyboard Enter
	await page.keyboard.press("Enter");
	const drawer = page.locator("#context-drawer");
	await expect(drawer).toBeVisible();
	await expect(page.locator("#context-close")).toBeFocused();
	await expect(drawer.locator(".ctx-lede")).toContainText("about 120 tokens of 500K");
	await expect(drawer.locator(".ctx-lede")).toContainText("Nothing here changes it.");
	await expect(drawer.locator(".ctx-strip .ctx-seg").first()).toBeVisible();
	await expect(drawer.locator(".ctx-legend .ctx-legend-item").first()).toBeVisible();

	const rows = drawer.locator(".ctx-items tbody tr");
	const rowData = await rows.evaluateAll((list) =>
		list.map((tr) => ({
			kind: tr.dataset.kind,
			role: tr.dataset.role,
			label: tr.querySelector(".ctx-kind")?.textContent ?? "",
			tokens: tr.querySelector(".ctx-size")?.textContent ?? "",
			preview: tr.querySelector(".ctx-prev")?.textContent ?? "",
		})),
	);
	assert.ok(rowData.length >= 5, `expected at least 5 native items, got ${rowData.length}`);
	const kinds = new Set(rowData.map((r) => r.kind));
	for (const expectedKind of ["user", "call", "result", "assistant", "note"]) {
		assert.ok(kinds.has(expectedKind), `missing expected kind ${expectedKind} in ${JSON.stringify(rowData)}`);
	}
	assert.ok(rowData.every((r) => Number(r.tokens) > 0 || /[KM]$/.test(r.tokens)), `every row should show a token estimate: ${JSON.stringify(rowData)}`);
	assert.ok(rowData.some((r) => r.kind === "call" && r.preview.includes("context-smoke-ok")));
	assert.ok(rowData.some((r) => r.kind === "result" && r.preview.includes("context-smoke-ok")));
	assert.ok(rowData.some((r) => r.kind === "assistant" && r.preview.includes("Context smoke reply complete.")));
	assert.equal((await drawer.textContent()).includes("ENCRYPTED_REASONING_TOKEN_MUST_NOT_LEAK"), false);
	await shot("context-02-wide-drawer");

	// Copy transcript path button
	await page.locator("#context-copy-path").click();
	await expect.poll(() => app.evaluate(() => globalThis.fixtureClipboard)).toBe(join(sessionADir, "transcript.json"));
	await expect(page.locator("#context-copy-path")).toHaveText("Path copied");

	// Refresh inside drawer stays read-only
	await page.locator("#context-refresh").click();
	await expect(rows.first()).toBeVisible();

	// Escape closes drawer and restores keyboard focus to the trigger
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();
	await expect(menuBtn).toBeFocused();

	// Prove ZERO side effects: hashes, mtimes, requests, hooks all identical
	assert.equal(requests.length, beforeRequests);
	assert.deepEqual(await Promise.all(Object.values(hookFiles).map(readOptional)), beforeHooks);
	assert.deepEqual(await fingerprintFiles(watchedFiles), beforeHashes);

	// Narrow layout (750x680) + keyboard open + Escape close + workbench intact
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(750, 680);
	});
	await page.waitForTimeout(100);
	await menuBtn.focus();
	await page.keyboard.press("Enter");
	await expect(menu).toBeVisible();
	await page.keyboard.press("Enter");
	await expect(drawer).toBeVisible();
	await expect(page.locator("#panel-scrim")).toBeVisible();
	await expect(page.locator("#context-close")).toBeFocused();
	const narrowMetrics = await page.evaluate(() => {
		const el = document.getElementById("context-drawer");
		const body = document.getElementById("context-drawer-body");
		return {
			docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
			drawerOverflow: el ? el.scrollWidth > el.clientWidth : true,
			bodyOverflow: body ? body.scrollWidth > body.clientWidth : true,
			workbenchInert: Boolean(document.getElementById("workbench")?.inert),
		};
	});
	assert.deepEqual(narrowMetrics, {
		docOverflow: false,
		drawerOverflow: false,
		bodyOverflow: false,
		workbenchInert: true,
	});
	await shot("context-03-narrow-drawer");

	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();
	await expect(page.locator("#panel-scrim")).toBeHidden();
	await expect(menuBtn).toBeFocused();

	// Restore wide layout and verify existing workbench capabilities remain intact
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1240, 800);
	});
	await page.locator("#view-files").click();
	await expect(page.locator("#project-files-panel")).toBeVisible();
	await expect(page.locator("#project-files-panel")).toContainText("README.md");
	await page.locator("#view-chat").click();
	await expect(page.locator("#scroll")).toBeVisible();

	// Create Session B -> test Empty state via Session details inspector button
	await page.locator("#new-session").click();
	await expect.poll(async () => (await getView()).session?.meter.sessionId).not.toBe(sessionA);
	const sessionB = (await getView()).session.meter.sessionId;
	await page.getByRole("button", { name: "Session details", exact: true }).click();
	await expect(page.locator("#inspect-context")).toBeVisible();
	await page.locator("#inspect-context").click();
	await expect(drawer).toBeVisible();
	await expect(drawer.locator(".ctx-lede")).toContainText("0 items of 500K");
	await expect(drawer.locator(".ctx-state")).toContainText("No transcript items yet");
	await page.keyboard.press("Escape");
	await expect(drawer).toBeHidden();

	// Send one turn on Session B so we have two genuine sessions
	await prompt.fill("Second session marker prompt.");
	await prompt.press("Enter");
	await expect(page.locator("#timeline")).toContainText("Second session context reply.", { timeout: 20_000 });
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Scoped IPC negatives: cannot query non-selected session or invalid ID
	const wrongSessionReply = await page.evaluate((id) => window.freehand.modelContext(id), sessionA);
	assert.equal(wrongSessionReply.ok, false);
	assert.match(wrongSessionReply.error, /selected session changed/i);
	const invalidIdReply = await page.evaluate(() => window.freehand.modelContext("../outside"));
	assert.equal(invalidIdReply.ok, false);
	assert.match(invalidIdReply.error, /Invalid session ID/i);

	// Switch session while context drawer is opening/loading: stale response must not leak into Session A
	await Promise.all([
		page.locator("#inspect-context").click(),
		page.locator(`#sessions button[data-session-id="${sessionA}"]`).click(),
	]);
	await expect.poll(async () => (await getView()).session?.meter.sessionId).toBe(sessionA);
	await expect(drawer).toBeHidden();
	assert.equal((await drawer.textContent()).includes("Second session context reply."), false);

	// Switch back to Session B and test media boundary, invalid JSON, and unreadable file
	await page.locator(`#sessions button[data-session-id="${sessionB}"]`).click();
	await expect.poll(async () => (await getView()).session?.meter.sessionId).toBe(sessionB);
	const sessionBTranscript = join(home, "sessions", sessionB, "transcript.json");

	// Media boundary: image count shown without dumping base64
	await writeFile(
		sessionBTranscript,
		JSON.stringify({
			items: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Image boundary check" },
						{ type: "input_image", image_url: `data:image/png;base64,${TINY_PNG_BASE64}` },
					],
				},
			],
		}),
	);
	await page.locator("#inspect-context").click();
	await expect(drawer).toBeVisible();
	await expect(drawer.locator(".ctx-prev")).toContainText("Image boundary check");
	await expect(drawer.locator(".ctx-prev")).toContainText("[1 image]");
	assert.equal((await drawer.textContent()).includes(TINY_PNG_BASE64), false);

	// Invalid transcript JSON -> clear error, file untouched
	await writeFile(sessionBTranscript, "{corrupted-json");
	const badBefore = await fingerprintFiles([sessionBTranscript]);
	await page.locator("#context-refresh").click();
	await expect(drawer.locator(".ctx-alert")).toContainText("Transcript could not be parsed");
	await expect(drawer.locator(".ctx-alert")).toContainText("Read-only view");
	assert.deepEqual(await fingerprintFiles([sessionBTranscript]), badBefore);

	// Unreadable transcript (chmod 000) -> clear error, no crash
	if (process.getuid?.() !== 0) {
		unreadablePath = sessionBTranscript;
		await chmod(sessionBTranscript, 0o000);
		await page.locator("#context-refresh").click();
		await expect(drawer.locator(".ctx-alert")).toContainText("Transcript could not be read");
		await chmod(sessionBTranscript, 0o600);
		unreadablePath = "";
	}

	// Still zero extra model requests from all context inspections & negative cases
	assert.equal(requests.length, 3);
	assert.deepEqual(problems, []);
	process.stdout.write("context-smoke ok\n");
} finally {
	if (unreadablePath) await chmod(unreadablePath, 0o600).catch(() => {});
	if (app) await app.close().catch(() => {});
	await new Promise((done) => server.close(done));
	await rm(root, { recursive: true, force: true });
}
