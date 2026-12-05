import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "freehand-artifact-smoke-"));
const home = join(root, "home");
const projectA = join(root, "alpha", "report");
const projectB = join(root, "beta", "report");
const tempArtifactDir = await mkdtemp(join(tmpdir(), "freehand-temp-out-"));
const exportDir = join(root, "exports");
const model = "gpt-6.1-sol";

const PNG_160x88 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAKAAAABYCAIAAAD9bGsOAAAA8klEQVR42u3coQ2AQBBFwesEQ1UUcTWgMCgkilAfCoOGGi4bCJ" +
	"tJnv1mx285zquhcdnbhnq5AhgwYMACLMACLMACDBgwYLcDLMCJmoctJMCAAQMGDBgwYAEGDBgwYMCAAQMGDBgwYMDf1081JMCA" +
	"AQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgw4JTAXV1DAgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgA" +
	"EDBgwYMGDAgAEDBgwYMGDAgAEDBvw74IdKifNOOHmAAQMGLMACLMACLMCAAQMGDFiABViABRgw4JzdEGpz2nBO1ZAAAAAASUVO" +
	"RK5CYII=",
	"base64",
);

const SAMPLE_PDF = Buffer.from(
	"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
	"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
	"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] >>\nendobj\n" +
	"trailer\n<< /Root 1 0 R >>\n%%EOF\n",
	"ascii",
);

const tempPlotPath = join(tempArtifactDir, "temp-plot.png");
const problems = [];
const requests = [];
const remoteRequests = [];
let app;

const replyForA = [
	"Artifacts for **Alpha**:",
	"",
	"- [Notes](notes.md)",
	"- [Metrics](metrics.csv)",
	"- [Brief](brief.pdf)",
	"- [Raw HTML](page.html)",
	"- [Raw SVG](diagram.svg)",
	"- [Workbook](budget.xlsx)",
	"- [Same file](same.txt)",
	"",
	"![Local chart](chart.png)",
	`![Temp chart](${tempPlotPath})`,
	"![Remote blocked](https://remote.invalid/blocked.png)",
].join("\n");

const replyForB = [
	"Artifacts for **Beta**:",
	"",
	"- [Same file](same.txt)",
].join("\n");

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const part of req) chunks.push(part);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push(body);
		assert.deepEqual(body.tools.map((tool) => tool.name), ["bash"]);
		const lastUser = body.input.findLast((item) => item.role === "user");
		const promptText = JSON.stringify(lastUser ?? "");
		const text = promptText.includes("Show Beta") ? replyForB : replyForA;

		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
				usage: { input_tokens: 20, output_tokens: 35 },
			},
		})}\n\n`);
		res.end();
	} catch (error) {
		problems.push(error);
		res.end();
	}
});

try {
	await Promise.all([
		mkdir(projectA, { recursive: true }),
		mkdir(projectB, { recursive: true }),
		mkdir(home, { recursive: true }),
		mkdir(exportDir, { recursive: true }),
	]);
	const longMarkdown = "# Alpha notes\n\n" + Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: quiet workspace detail.`).join("\n\n") + "\n";
	await Promise.all([
		writeFile(join(projectA, "notes.md"), longMarkdown),
		writeFile(join(projectA, "metrics.csv"), "metric,value\nlatency_ms,42\nerrors,0\n"),
		writeFile(join(projectA, "brief.pdf"), SAMPLE_PDF),
		writeFile(
			join(projectA, "page.html"),
			"<!doctype html><html><head><link rel='stylesheet' href='page-style.css'></head><body><script>try{window.parent.__htmlExecuted = true;}catch{}</script><h1 id='title'>Raw HTML</h1><p id='js-badge'>pending</p><script src='page-script.js'></script></body></html>",
		),
		writeFile(join(projectA, "page-style.css"), "#title { color: rgb(18, 52, 86); }\n"),
		writeFile(join(projectA, "page-script.js"), "document.getElementById('js-badge').textContent = 'relative-js-loaded';\n"),
		writeFile(join(projectA, "diagram.svg"), "<svg onload='window.__svgExecuted = true'><circle r='5'/></svg>"),
		writeFile(join(projectA, "budget.xlsx"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x02])),
		writeFile(join(projectA, "same.txt"), "ALPHA_SAME_FILE_CONTENT"),
		writeFile(join(projectA, "chart.png"), PNG_160x88),
		writeFile(join(projectB, "same.txt"), "BETA_SAME_FILE_CONTENT"),
		writeFile(tempPlotPath, PNG_160x88),
		writeFile(join(home, "auth.json"), JSON.stringify({ secret: "DO_NOT_LEAK" })),
	]);
	if (process.platform !== "win32") {
		await symlink(join(home, "auth.json"), join(projectA, "leak-link.txt"));
	}

	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${server.address().port}`,
		auth: "none",
		sandbox: process.platform === "darwin" ? "native" : "host",
		progress_updates: false,
	}));

	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${join(root, "profile")}`],
		env: { ...process.env, FREEHANDTS_HOME: home },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	page.on("request", (request) => {
		if (/^https?:/i.test(request.url()) && !/^http:\/\/127\.0\.0\.1:\d+\//i.test(request.url())) {
			remoteRequests.push(request.url());
		}
	});
	await expect(page.locator("#phase")).toHaveText("Ready");

	const savedCopyPath = join(exportDir, "exported-notes.md");
	await app.evaluate(({ dialog, clipboard, shell }, opts) => {
		globalThis.fixtureFolder = opts.projectA;
		globalThis.shellCalls = [];
		globalThis.copiedText = "";
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [globalThis.fixtureFolder] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
		dialog.showSaveDialog = async () => ({ canceled: false, filePath: opts.savedCopyPath });
		clipboard.writeText = (text) => { globalThis.copiedText = text; };
		shell.showItemInFolder = (target) => { globalThis.shellCalls.push({ kind: "reveal", target }); };
		shell.openPath = async (target) => {
			globalThis.shellCalls.push({ kind: "open", target });
			if (globalThis.openPathDelayMs) {
				await new Promise((done) => setTimeout(done, globalThis.openPathDelayMs));
			}
			return globalThis.openPathError || "";
		};
	}, { projectA, savedCopyPath });

	// Create Session A in alpha/report and get reply with artifacts
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("report");
	await page.locator("#new-session").click();
	await page.locator("#prompt").fill("Show Alpha");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Artifacts for Alpha:");
	await expect(page.locator("#phase")).toHaveText("Ready");
	const sessionA = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);

	// 1. Both local project image and allowed temp image render inline; remote image does NOT render an <img>
	const localImg = page.locator('.assistant .message-text img[alt="Local chart"]');
	const tempImg = page.locator('.assistant .message-text img[alt="Temp chart"]');
	await expect(localImg).toBeVisible();
	await expect(tempImg).toBeVisible();
	await expect.poll(() => localImg.evaluate((el) => el.naturalWidth)).toBe(160);
	await expect.poll(() => tempImg.evaluate((el) => el.naturalWidth)).toBe(160);
	await expect(page.locator('.assistant .message-text img[alt="Remote blocked"]')).toHaveCount(0);

	// 2. Open Markdown doc in side inspector, verify Rendered/Source toggle and scroll preservation across tabs & refresh
	const inspector = page.locator("#preview-inspector");
	await page.locator('.assistant .message-text button[data-artifact-path="notes.md"]').click();
	await expect(inspector).toBeVisible();
	await expect(inspector.locator(".preview-markdown h1")).toHaveText("Alpha notes");

	const notesPanel = inspector.locator('[data-preview-panel="notes.md"]');
	await notesPanel.evaluate((el) => { el.scrollTop = 260; });
	assert.equal(await notesPanel.evaluate((el) => el.scrollTop), 260);

	// Toggle Markdown to Source and back to Rendered
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	await expect(inspector.locator(".preview-source")).toContainText("# Alpha notes");
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	await expect(inspector.locator(".preview-markdown h1")).toHaveText("Alpha notes");

	// Open CSV tab and verify table + Raw toggle
	await page.locator('.assistant .message-text button[data-artifact-path="metrics.csv"]').click();
	await expect(inspector.locator(".preview-table th")).toHaveText(["metric", "value"]);
	await expect(inspector.locator(".preview-table tbody td")).toHaveText(["latency_ms", "42", "errors", "0"]);
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	await expect(inspector.locator(".preview-source")).toContainText("latency_ms,42");

	// Open PDF tab and verify blob iframe mounts cleanly without network requests
	await page.locator('.assistant .message-text button[data-artifact-path="brief.pdf"]').click();
	const pdfFrame = inspector.locator("iframe.preview-pdf");
	await expect(pdfFrame).toBeVisible();
	assert.match(await pdfFrame.getAttribute("src"), /^blob:/);

	// Switch back to notes.md tab and verify scroll position was preserved, then refresh and verify disk update + scroll
	await inspector.locator('button[data-preview-tab="notes.md"]').click();
	assert.equal(await notesPanel.evaluate((el) => el.scrollTop), 260);
	await writeFile(join(projectA, "notes.md"), longMarkdown.replace("# Alpha notes", "# Alpha notes refreshed"));
	await inspector.locator('[data-preview-action="refresh"]').click();
	await expect(inspector.locator(".preview-markdown h1")).toHaveText("Alpha notes refreshed");
	assert.equal(await notesPanel.evaluate((el) => el.scrollTop), 260);

	// 3. Click inline reply image -> opens keyboard-closable lightbox WITHOUT altering active notes.md tab or scroll
	await page.locator('.assistant .message-text button[aria-label="Open image: Local chart"]').click();
	const lightbox = page.locator("#image-lightbox");
	await expect(lightbox).toBeVisible();
	await expect(lightbox.locator("img")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(lightbox).toHaveCount(0);
	await expect(inspector).toBeVisible();
	await expect(inspector.locator('button[data-preview-tab="notes.md"]')).toHaveAttribute("aria-selected", "true");
	assert.equal(await notesPanel.evaluate((el) => el.scrollTop), 260);

	// 4. HTML and SVG render as inert source text by default; HTML can opt into an isolated sandboxed iframe; unsupported .xlsx shows card
	await page.locator('.assistant .message-text button[data-artifact-path="page.html"]').click();
	const htmlPanel = inspector.locator('[data-preview-panel="page.html"]');
	await expect(htmlPanel.locator(".preview-source-note")).toContainText("inert source text");
	await expect(htmlPanel.locator(".preview-source")).toContainText("window.parent.__htmlExecuted = true");
	await expect(inspector.locator('button[data-preview-tab="page.html"] .preview-type-badge')).toHaveText("HTML");
	await expect(inspector.locator('button[data-preview-tab="notes.md"] .preview-type-badge')).toHaveText("MD");
	await expect(inspector.locator('button[data-preview-tab="brief.pdf"] .preview-type-badge')).toHaveText("PDF");
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	const htmlFrame = htmlPanel.locator("iframe.preview-html-frame");
	await expect(htmlFrame).toBeVisible();
	assert.equal(await htmlFrame.getAttribute("sandbox"), "allow-scripts");
	assert.match((await htmlFrame.getAttribute("src")) ?? "", /^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/page\.html$/);
	const htmlInner = htmlPanel.frameLocator("iframe.preview-html-frame");
	await expect(htmlInner.locator("#js-badge")).toHaveText("relative-js-loaded");
	const titleColor = await htmlInner.locator("#title").evaluate((el) => getComputedStyle(el).color);
	assert.equal(titleColor, "rgb(18, 52, 86)");
	assert.equal(await page.evaluate(() => Boolean(window.__htmlExecuted)), false);
	await inspector.locator('[data-preview-action="toggle-mode"]').click();
	await expect(htmlPanel.locator(".preview-source")).toContainText("window.parent.__htmlExecuted = true");
	await page.locator('.assistant .message-text button[data-artifact-path="diagram.svg"]').click();
	const svgPanel = inspector.locator('[data-preview-panel="diagram.svg"]');
	await expect(svgPanel.locator(".preview-source")).toContainText("<svg onload='window.__svgExecuted = true'>");
	assert.equal(await page.evaluate(() => Boolean(window.__htmlExecuted || window.__svgExecuted)), false);

	await page.locator('.assistant .message-text button[data-artifact-path="budget.xlsx"]').click();
	await expect(inspector.locator('[data-preview-panel="budget.xlsx"] .preview-unavailable')).toContainText("no inline preview");
	assert.deepEqual(await app.evaluate(() => globalThis.shellCalls), []);

	// 5. Explicit file actions: Save As, Copy path, Show in folder, Open in app
	await inspector.locator('button[data-preview-tab="notes.md"]').click();
	await inspector.locator('[data-preview-action="save-as"]').click();
	await expect.poll(async () => readFile(savedCopyPath, "utf8").catch(() => "")).toContain("# Alpha notes refreshed");
	await inspector.locator('[data-preview-action="copy-path"]').click();
	await expect.poll(async () => app.evaluate(() => globalThis.copiedText)).toContain("notes.md");
	await inspector.locator('[data-preview-action="reveal"]').click();
	await inspector.locator('[data-preview-action="open"]').click();
	await expect.poll(() => app.evaluate(() => globalThis.shellCalls.length)).toBe(2);
	const shellCalls = await app.evaluate(() => globalThis.shellCalls);
	assert.equal(shellCalls.length, 2);
	assert.equal(shellCalls[0].kind, "reveal");
	assert.equal(shellCalls[1].kind, "open");

	// 6. Narrow viewport test: inspector opens cleanly as overlay and Escape/Close dismisses it
	await page.setViewportSize({ width: 780, height: 700 });
	await expect(inspector).toBeVisible();
	await page.locator("#preview-close").click();
	await expect(inspector).toBeHidden();
	await page.setViewportSize({ width: 1280, height: 820 });

	// 7. Same-name file resolution across two projects + delayed session switch safety + unauthorized reads rejected
	await page.locator('.assistant .message-text button[data-artifact-path="same.txt"]').click();
	await expect(inspector.locator('[data-preview-panel="same.txt"] .preview-source')).toContainText("ALPHA_SAME_FILE_CONTENT");

	await app.evaluate((_e, folder) => { globalThis.fixtureFolder = folder; }, projectB);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await page.locator("#new-session").click();
	await page.locator("#prompt").fill("Show Beta");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Artifacts for Beta:");
	await expect(page.locator("#phase")).toHaveText("Ready");
	const sessionB = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);

	// Switching to Session B hid Session A's preview panel; opening same.txt reads Beta's file
	await expect(inspector).toBeHidden();
	await page.locator('.assistant .message-text button[data-artifact-path="same.txt"]').click();
	await expect(inspector.locator('[data-preview-panel="same.txt"] .preview-source')).toContainText("BETA_SAME_FILE_CONTENT");

	// Delayed / concurrent session switch mid-flight must reject stale session reads and never leak A's content into B
	const delayedSwitch = await page.evaluate(async ({ sidA, sidB }) => {
		const inflight = window.freehand.artifactPreview(sidB, "same.txt");
		await window.freehand.openSession(sidA);
		const inflightReply = await inflight;
		const staleB = await window.freehand.artifactPreview(sidB, "same.txt");
		return { inflightReply, staleB };
	}, { sidA: sessionA, sidB: sessionB });
	assert.equal(delayedSwitch.staleB.ok, false);
	if (delayedSwitch.inflightReply.ok) {
		// If the fast local read finished before openSession ran, verify it read Beta (not Alpha).
		assert.equal(delayedSwitch.inflightReply.data.text, "BETA_SAME_FILE_CONTENT");
	}
	await page.evaluate(async (sidB) => { await window.freehand.openSession(sidB); }, sessionB);

	// Delayed / mismatched session switch and unauthorized path rejections (including temp-root sibling project isolation,
	// private session files, Electron profile dir, and FreeHandTS home inside a selected project)
	const sessionBOutput = join(home, "sessions", sessionB, "log", "outputs", "synth-out.txt");
	await mkdir(join(home, "sessions", sessionB, "log", "outputs"), { recursive: true });
	await writeFile(sessionBOutput, "SESSION_B_EXPLICIT_ARTIFACT\n");

	const securityChecks = await page.evaluate(async ({
		sidA,
		sidB,
		authJson,
		projASame,
		projBSame,
		sessionBConfig,
		sessionBOutputPath,
		profileState,
	}) => {
		const staleSession = await window.freehand.artifactPreview(sidA, "same.txt");
		const outsideAuth = await window.freehand.artifactPreview(sidB, authJson);
		const outsideImg = await window.freehand.artifactImage(sidB, authJson);
		const traversal = await window.freehand.artifactPreview(sidB, "../outside.txt");
		const crossProjectFromB = await window.freehand.artifactPreview(sidB, projASame);
		const ownPrivateConfig = await window.freehand.artifactPreview(sidB, sessionBConfig);
		const ownExplicitOutput = await window.freehand.artifactPreview(sidB, sessionBOutputPath);
		const profileRead = await window.freehand.artifactPreview(sidB, profileState);

		await window.freehand.openSession(sidA);
		const symlinkLeak = await window.freehand.artifactPreview(sidA, "leak-link.txt");
		const crossProjectFromA = await window.freehand.artifactPreview(sidA, projBSame);
		const otherSessionOutput = await window.freehand.artifactPreview(sidA, sessionBOutputPath);
		return {
			staleSession,
			outsideAuth,
			outsideImg,
			traversal,
			crossProjectFromB,
			ownPrivateConfig,
			ownExplicitOutput,
			profileRead,
			symlinkLeak,
			crossProjectFromA,
			otherSessionOutput,
		};
	}, {
		sidA: sessionA,
		sidB: sessionB,
		authJson: join(home, "auth.json"),
		projASame: join(projectA, "same.txt"),
		projBSame: join(projectB, "same.txt"),
		sessionBConfig: join(home, "sessions", sessionB, "config.json"),
		sessionBOutputPath: sessionBOutput,
		profileState: join(root, "profile", "workspace.json"),
	});

	assert.equal(securityChecks.staleSession.ok, false);
	assert.equal(securityChecks.outsideAuth.ok, false);
	assert.equal(securityChecks.outsideImg.ok, false);
	assert.equal(securityChecks.traversal.ok, false);
	assert.equal(securityChecks.crossProjectFromB.ok, false);
	assert.equal(securityChecks.ownPrivateConfig.ok, false);
	assert.equal(securityChecks.ownExplicitOutput.ok, true);
	assert.equal(securityChecks.ownExplicitOutput.data.rootKind, "session");
	assert.equal(securityChecks.profileRead.ok, false);
	assert.equal(securityChecks.crossProjectFromA.ok, false);
	assert.equal(securityChecks.otherSessionOutput.ok, false);
	if (process.platform !== "win32") {
		assert.equal(securityChecks.symlinkLeak.ok, false);
	}

	// 8. Regression check: delayed "Open in app" failure in Session B must NOT contaminate Session A previewing same.txt
	await page.locator(`[data-tab-session-id="${sessionB}"] .tab-button`).click();
	await expect(inspector.locator('[data-preview-panel="same.txt"] .preview-source')).toContainText("BETA_SAME_FILE_CONTENT");
	await app.evaluate(() => {
		globalThis.openPathDelayMs = 250;
		globalThis.openPathError = "fixture reader is unavailable";
	});
	await inspector.locator('[data-preview-action="open"]').click();
	await page.locator(`.session-item[data-session-id="${sessionA}"]`).click();
	await expect(inspector.locator('[data-preview-panel="same.txt"] .preview-source')).toContainText("ALPHA_SAME_FILE_CONTENT");
	await page.waitForTimeout(420);
	await expect(inspector.locator(".preview-status")).toBeHidden();
	assert.equal((await inspector.locator(".preview-status").textContent()) ?? "", "");
	await expect(inspector.locator('[data-preview-panel="same.txt"] .preview-source')).toContainText("ALPHA_SAME_FILE_CONTENT");
	await app.evaluate(() => {
		globalThis.openPathDelayMs = 0;
		globalThis.openPathError = "";
	});

	// 9. Regression check: deleting Markdown then clicking Refresh clears stale cache, disables actions, and allows Refresh retry
	await page.locator('.assistant .message-text button[data-artifact-path="notes.md"]').click();
	await expect(inspector.locator(".preview-markdown h1")).toHaveText("Alpha notes refreshed");
	await expect(inspector.locator('[data-preview-action="toggle-mode"]')).toBeVisible();
	await expect(inspector.locator('[data-preview-action="save-as"]')).toBeEnabled();

	await rm(join(projectA, "notes.md"));
	await inspector.locator('[data-preview-action="refresh"]').click();
	const deletedNotesPanel = inspector.locator('[data-preview-panel="notes.md"]');
	await expect(deletedNotesPanel.locator(".preview-error")).toContainText("no longer exists");
	await expect(inspector.locator('[data-preview-action="toggle-mode"]')).toBeHidden();
	await expect(inspector.locator('[data-preview-action="toggle-mode"]')).toBeDisabled();
	await expect(inspector.locator('[data-preview-action="save-as"]')).toBeDisabled();
	await expect(inspector.locator('[data-preview-action="open"]')).toBeHidden();
	await expect(inspector.locator('[data-preview-action="reveal"]')).toBeDisabled();
	await expect(inspector.locator('[data-preview-action="copy-path"]')).toBeDisabled();
	await expect(inspector.locator('[data-preview-action="refresh"]')).toBeEnabled();

	// Even forced click/event on toggle-mode must never redisplay stale Markdown cache
	await inspector.locator('[data-preview-action="toggle-mode"]').dispatchEvent("click");
	await expect(deletedNotesPanel.locator(".preview-error")).toContainText("no longer exists");
	await expect(deletedNotesPanel.locator(".preview-source")).toHaveCount(0);

	// Recreate notes.md and verify Refresh recovers cleanly
	await writeFile(join(projectA, "notes.md"), "# Restored notes\n\nRecovered after retry.\n");
	await inspector.locator('[data-preview-action="refresh"]').click();
	await expect(deletedNotesPanel.locator(".preview-markdown h1")).toHaveText("Restored notes");
	await expect(inspector.locator('[data-preview-action="toggle-mode"]')).toBeVisible();
	await expect(inspector.locator('[data-preview-action="toggle-mode"]')).toBeEnabled();
	await expect(inspector.locator('[data-preview-action="save-as"]')).toBeEnabled();

	// 10. Real Electron check: when a selected project CONTAINS FREEHANDTS_HOME (root contains root/home),
	//     home/auth.json and home/config.json are rejected as protected app data, not ordinary project files.
	await writeFile(join(root, "root-public.txt"), "PUBLIC_IN_PARENT\n");
	await app.evaluate((_e, folder) => { globalThis.fixtureFolder = folder; }, root);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await page.locator("#new-session").click();
	const sessionRoot = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	const nestedHomeChecks = await page.evaluate(async ({ sid, absAuth }) => {
		const pub = await window.freehand.artifactPreview(sid, "root-public.txt");
		const relAuth = await window.freehand.artifactPreview(sid, "home/auth.json");
		const relCfg = await window.freehand.artifactPreview(sid, "home/config.json");
		const absAuthRes = await window.freehand.artifactPreview(sid, absAuth);
		const relProfile = await window.freehand.artifactPreview(sid, "profile/workspace.json");
		return { pub, relAuth, relCfg, absAuthRes, relProfile };
	}, { sid: sessionRoot, absAuth: join(home, "auth.json") });
	assert.equal(nestedHomeChecks.pub.ok, true);
	assert.equal(nestedHomeChecks.pub.data.text, "PUBLIC_IN_PARENT\n");
	assert.equal(nestedHomeChecks.relAuth.ok, false);
	assert.equal(nestedHomeChecks.relCfg.ok, false);
	assert.equal(nestedHomeChecks.absAuthRes.ok, false);
	assert.equal(nestedHomeChecks.relProfile.ok, false);

	// Zero extra model requests were generated by previewing, refreshing, toggling, lightbox, or file actions!
	assert.equal(requests.length, 2);
	assert.deepEqual(remoteRequests, []);
	assert.deepEqual(problems, []);
	process.stdout.write("Electron artifact & document preview smoke passed.\n");
} finally {
	await app?.close();
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await Promise.all([
		rm(root, { recursive: true, force: true }),
		rm(tempArtifactDir, { recursive: true, force: true }),
	]);
}
