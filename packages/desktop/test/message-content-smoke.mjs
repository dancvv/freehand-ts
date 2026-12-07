import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const root = await mkdtemp(join(tmpdir(), "freehand-markdown-smoke-"));
const home = join(root, "home");
const project = join(root, "cedar-report");
const output = resolve(process.env.FREEHANDTS_DESKTOP_MARKDOWN_OUTPUT ?? join(tmpdir(), "freehandts-markdown-shots"));
const appDir = fileURLToPath(new URL("..", import.meta.url));
const model = "gpt-6.1-sol";
const first = "# Build status\n\n- Cedar notes";
const code = "printf 'ready\\n'";
const last = [
	" are ready.", "- The measurements passed review.", "", "1. Keep the raw notes.", "",
	"```bash", code, "```", "",
	"[Read the notes](./notes%20report.txt) and ![Cedar chart](chart.png).", "",
	"![Remote image](https://remote.invalid/image.png)",
	"[Executable link](javascript:demo()) [Outside](../outside.txt)", "",
	"<img src=\"https://remote.invalid/raw.png\" onerror=\"throw new Error('raw HTML executed')\">",
].join("\n");
const reply = first + last;
const secondChunk = Promise.withResolvers();
const finish = Promise.withResolvers();
const holdThird = Promise.withResolvers();
const problems = [];
const requests = [];
const remoteRequests = [];
let app;

const server = createServer(async (req, res) => {
	try {
		if (req.url === "/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: model }] }));
			return;
		}
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const part of req) chunks.push(part);
		const request = JSON.parse(Buffer.concat(chunks).toString());
		requests.push(request);
		assert.deepEqual(request.tools.map((tool) => tool.name), ["bash"]);
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (requests.length === 3) await holdThird.promise;
		const event = (value) => res.write("data: " + JSON.stringify(value) + "\n\n");
		event({ type: "response.output_text.delta", delta: first });
		await secondChunk.promise;
		event({ type: "response.output_text.delta", delta: last });
		await finish.promise;
		event({
			type: "response.completed",
			response: {
				status: "completed", model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }],
				usage: { input_tokens: 25, output_tokens: 40 },
			},
		});
		res.end();
	} catch (error) {
		problems.push(error);
		res.end();
	}
});

async function launch() {
	const instance = await electron.launch({
		executablePath: electronPath,
		args: [appDir, "--user-data-dir=" + join(root, "profile")],
		env: { ...process.env, FREEHANDTS_HOME: home },
	});
	app = instance;
	const page = await instance.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	page.on("request", (request) => {
		if (/^https?:/i.test(request.url())) remoteRequests.push(request.url());
	});
	await expect(page.locator("#phase")).toHaveText("Ready");
	return page;
}

try {
	await Promise.all([mkdir(project), mkdir(home), mkdir(output, { recursive: true })]);
	await writeFile(join(project, "notes report.txt"), "Cedar bench measurements\n42 mm ± 1 mm.\n");
	await writeFile(join(root, "outside.txt"), "Outside the selected project");
	await writeFile(join(project, "chart.png"), Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAKAAAABYCAIAAAD9bGsOAAAA8klEQVR42u3coQ2AQBBFwesEQ1UUcTWgMCgkilAfCoOGGi4bCJ" +
		"tJnv1mx285zquhcdnbhnq5AhgwYMACLMACLMACDBgwYLcDLMCJmoctJMCAAQMGDBgwYAEGDBgwYMCAAQMGDBgwYMDf1081JMCA" +
		"AQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQMGDBgw4JTAXV1DAgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgA" +
		"EDBgwYMGDAgAEDBgwYMGDAgAEDBvw74IdKifNOOHmAAQMGLMACLMACLMCAAQMGDFiABViABRgw4JzdEGpz2nBO1ZAAAAAASUVO" +
		"RK5CYII=",
		"base64",
	));
	if (process.platform !== "win32") await symlink(join(root, "outside.txt"), join(project, "symlink.txt"));
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model, api_base: "http://127.0.0.1:" + server.address().port, auth: "none",
		sandbox: process.platform === "darwin" ? "native" : "host", progress_updates: false,
	}));
	let page = await launch();
	await app.evaluate(({ dialog, clipboard }, folder) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
		clipboard.writeText = (text) => { globalThis.copiedFixture = text; };
	}, project);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("cedar-report");
	await page.locator("#new-session").click();
	await page.locator("#prompt").fill("Read the cedar notes");
	await page.locator("#prompt").press("Enter");
	const body = () => page.locator(".assistant .message-text");
	await expect(body()).toHaveText(first);
	await body().evaluate((node) => {
		const select = getSelection();
		const range = document.createRange();
		range.setStart(node.firstChild, 0);
		range.setEnd(node.firstChild, 14);
		select.removeAllRanges();
		select.addRange(range);
		window.streamTextNode = node.firstChild;
	});
	secondChunk.resolve();
	await expect(body()).toContainText("The measurements passed review.");
	assert.equal(await body().evaluate((node) => node.firstChild === window.streamTextNode), true);
	assert.equal(await page.evaluate(() => getSelection().toString()), "# Build status");
	finish.resolve();
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(await page.evaluate(() => getSelection().toString()), "# Build status");
	await expect(body().getByRole("heading", { name: "Build status" })).toHaveCount(0);
	await page.evaluate(() => getSelection().removeAllRanges());
	await expect(body().getByRole("heading", { name: "Build status" })).toBeVisible();
	await expect(body().locator("ul li")).toHaveCount(2);
	await expect(body().locator("ol li")).toHaveCount(1);
	await expect(body().locator("pre code")).toHaveText(code);
	await expect(body().locator("a, script")).toHaveCount(0);
	const inlineImage = body().getByRole("img", { name: "Cedar chart" });
	await expect(inlineImage).toBeVisible();
	await expect.poll(() => inlineImage.evaluate((element) => element.naturalWidth)).toBe(160);
	await expect(body().locator("img")).toHaveCount(1);
	await expect(body().getByRole("button", { name: "Outside", exact: true })).toHaveCount(0);
	await expect(body().getByRole("button", { name: "Executable link", exact: true })).toHaveCount(0);
	await page.screenshot({ path: join(output, "01-markdown.png") });

	const wrapBtn = body().getByRole("button", { name: "Wrap" });
	await expect(wrapBtn).toBeVisible();
	await wrapBtn.click();
	await expect(body().getByRole("button", { name: "Unwrap" })).toHaveAttribute("aria-pressed", "true");
	await expect(body().locator(".markdown-code")).toHaveClass(/wrapped/);
	await body().getByRole("button", { name: "Copy code" }).click();
	assert.equal(await app.evaluate(() => globalThis.copiedFixture), code);

	const modelTrigger = page.locator("#compose-model");
	await expect(modelTrigger).toContainText(model);
	await modelTrigger.click();
	const picker = page.locator("#model-picker-popover");
	await expect(picker).toBeVisible();
	await picker.getByRole("radio", { name: "medium" }).click();
	await expect(modelTrigger).toContainText(/medium/i);
	await expect(picker).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(picker).toBeHidden();
	await page.keyboard.press("Alt+p");
	await expect(picker).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(picker).toBeHidden();
	await body().getByRole("button", { name: "Read the notes" }).click();
	const inspector = page.locator("#preview-inspector");
	await expect(inspector).toBeVisible();
	await expect(inspector.locator("pre")).toContainText("42 mm ± 1 mm.");
	await page.screenshot({ path: join(output, "02-project-file-preview.png") });
	await body().getByRole("button", { name: "Open image: Cedar chart" }).click();
	const lightbox = page.getByRole("dialog", { name: "Image preview" });
	await expect(lightbox).toBeVisible();
	const lightboxImage = lightbox.getByRole("img", { name: "Cedar chart" });
	await expect(lightboxImage).toBeVisible();
	await expect.poll(() => lightboxImage.evaluate((element) => element.naturalWidth)).toBe(160);
	// Opening lightbox must not close or alter the side preview inspector document.
	await expect(inspector).toBeVisible();
	await expect(inspector.locator("pre")).toContainText("42 mm ± 1 mm.");
	await page.screenshot({ path: join(output, "03-project-image-preview.png") });
	await page.keyboard.press("Escape");
	await expect(lightbox).toHaveCount(0);
	await inspector.locator("#preview-close").click();
	await expect(inspector).toBeHidden();
	const hostile = await page.evaluate(async () => {
		const session = await window.freehand.view();
		const id = session.data.session.meter.sessionId;
		const paths = ["../outside.txt", "https://remote.invalid/evil", "symlink.txt"];
		return await Promise.all([
			...paths.map((path) => window.freehand.projectPreview(id, path)),
			window.freehand.projectPreview("different-session", "notes report.txt"),
		]);
	});
	assert.ok(hostile.every((result) => !result.ok));
	assert.deepEqual(remoteRequests, []);

	await app.close();
	app = undefined;
	const [id] = await readdir(join(home, "sessions"));
	const transcriptPath = join(home, "sessions", id, "transcript.json");
	const original = await readFile(transcriptPath, "utf8");
	const items = JSON.parse(original).items;
	assert.ok(items.some((item) => item.role === "assistant" && item.content.some((part) => part.text === reply)));
	page = await launch();
	await expect(body().getByRole("heading", { name: "Build status" })).toBeVisible();
	await expect(body().getByRole("button", { name: "Read the notes" })).toBeVisible();
	assert.equal(await readFile(transcriptPath, "utf8"), original);
	assert.equal(requests.length, 1);

	await page.locator("article.assistant .message-quote").click();
	let draftQuote = page.locator("#composer-quotes .quote-pill");
	await expect(draftQuote.getByRole("heading", { name: "Build status" })).toBeVisible();
	await expect(draftQuote.locator("pre code")).toHaveText(code);
	await expect(draftQuote.locator("button")).toHaveCount(3);
	await expect(draftQuote.locator("img, script, a")).toHaveCount(0);
	const quoteBlock = "> Quoted reply:\n" + reply.split("\n").map((line) => line ? `> ${line}` : ">").join("\n");
	const followUp = "Explain the measurements.";
	await expect(page.locator("#prompt")).toHaveValue("");
	await expect(page.locator("#send")).toBeEnabled();
	await page.locator("article.user .message-quote").first().click();
	await expect(draftQuote).toHaveCount(2);
	await expect(page.locator("#prompt")).toHaveValue("");
	await draftQuote.last().getByRole("button", { name: "Remove quote" }).click();
	await expect(draftQuote).toHaveCount(1);
	await expect(page.locator("#prompt")).toHaveValue("");
	await draftQuote.getByRole("button", { name: "Edit Markdown" }).click();
	await expect(page.locator("#prompt")).toHaveValue(quoteBlock + "\n\n");
	await expect(draftQuote.locator(".quote-pill-preview")).toHaveCount(0);
	await draftQuote.getByRole("button", { name: "Hide Markdown" }).click();
	await expect(page.locator("#prompt")).toHaveValue("");
	await page.screenshot({ path: join(output, "04-markdown-quote-draft.png") });
	await draftQuote.getByRole("button", { name: "Remove quote" }).click();
	await expect(page.locator("#prompt")).toHaveValue("");
	await body().evaluate((element) => {
		const range = document.createRange();
		range.selectNodeContents(element);
		getSelection().removeAllRanges();
		getSelection().addRange(range);
	});
	await page.locator("#selection-quote-btn").click();
	await expect(page.locator("#prompt")).toHaveValue("");
	await page.locator("#prompt").fill(followUp);
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(quoteBlock + "\n\n" + followUp);
	await app.close();
	app = undefined;
	page = await launch();
	draftQuote = page.locator("#composer-quotes .quote-pill");
	await expect(page.locator("#prompt")).toHaveValue(followUp);
	await expect(draftQuote.getByRole("heading", { name: "Build status" })).toBeVisible();
	await draftQuote.locator(".quote-pill-jump").click();
	await expect(page.locator("article.assistant")).toBeFocused();
	await page.locator("#send").click();
	await expect(page.locator("#phase")).toHaveText("Ready");
	const sentQuote = page.locator("article.user .message-text").last();
	await expect(sentQuote.locator("blockquote").getByRole("heading", { name: "Build status" })).toBeVisible();
	await expect(sentQuote.locator("blockquote pre code")).toHaveText(code);
	await expect(sentQuote.locator("a, script")).toHaveCount(0);
	await expect(sentQuote.getByText(followUp, { exact: true })).toBeVisible();
	await sentQuote.scrollIntoViewIfNeeded();
	await page.screenshot({ path: join(output, "05-markdown-quote-sent.png") });
	assert.equal(requests.length, 2);
	assert.ok(requests[1].input.findLast((item) => item.role === "user").content.some((part) => part.text === quoteBlock + "\n\n" + followUp));

	await page.locator("#prompt").fill("Hold current turn.");
	await page.locator("#send").click();
	await expect.poll(() => requests.length).toBe(3);
	await page.locator("#prompt").fill("Pending message.");
	await page.locator("#send").click();
	const pending = page.locator(".turn-queue-item").filter({ hasText: "Pending message." });
	await expect(pending).toBeVisible();
	await page.locator("article.assistant .message-quote").first().click();
	await page.locator("#prompt").fill("Stashed note.");
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(quoteBlock + "\n\nStashed note.");
	await pending.getByRole("button", { name: "Edit" }).click();
	await expect(page.locator("#prompt")).toHaveValue("Pending message.");
	await expect(draftQuote).toHaveCount(0);
	await page.locator("#edit-queue-cancel").click();
	await expect(page.locator("#prompt")).toHaveValue("Stashed note.");
	await expect(draftQuote.getByRole("heading", { name: "Build status" })).toBeVisible();
	await pending.getByRole("button", { name: "Edit" }).click();
	await page.locator("#prompt").fill("Edited pending message.");
	await page.locator("#edit-queue-save").click();
	await expect(page.locator(".turn-queue-item")).toContainText("Edited pending message.");
	await expect(page.locator("#prompt")).toHaveValue("Stashed note.");
	await expect(draftQuote.getByRole("heading", { name: "Build status" })).toBeVisible();
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(quoteBlock + "\n\nStashed note.");
	holdThird.resolve();
	await expect.poll(() => requests.length).toBe(4);
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect(page.locator("#prompt")).toHaveValue("Stashed note.");
	await expect(draftQuote.getByRole("heading", { name: "Build status" })).toBeVisible();
	await draftQuote.getByRole("button", { name: "Edit Markdown" }).click();
	const editedQuote = quoteBlock.replace("# Build status", "# Build summary") + "\n\nStashed note.";
	await page.locator("#prompt").fill(editedQuote);
	await expect(draftQuote).toHaveCount(0);
	await expect(page.locator("#prompt")).toHaveValue(editedQuote);
	await expect.poll(() => page.evaluate(async () => (await window.freehand.view()).data.session.draft.text)).toBe(editedQuote);
	assert.deepEqual(problems, []);
	assert.deepEqual(remoteRequests, []);
	process.stdout.write("Electron Markdown smoke passed. Screenshots: " + output + "\n");
} finally {
	secondChunk.resolve();
	finish.resolve();
	holdThird.resolve();
	await app?.close();
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	await rm(root, { recursive: true, force: true });
}
