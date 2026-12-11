import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionUiDirectory } from "@freehandts/host";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-composer-smoke-"));
const shots = process.env.FREEHANDTS_COMPOSER_SMOKE_OUTPUT || join(tmpdir(), "freehandts-composer-shots");
const project = join(temp, "project");
const home = join(temp, "home");
const model = "gpt-6.1-sol";
const documentText = Array.from({ length: 10 }, (_, index) => " ".repeat(index) + "第" + (index + 1) + "行保留缩进").join("\n");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==", "base64");
const requests = [];
const errors = [];
let release;
let moreExternal;
let finishExternal;
let client;
const server = createServer(async (req, res) => {
	const bytes = [];
	for await (const chunk of req) bytes.push(chunk);
	requests.push(JSON.parse(Buffer.concat(bytes).toString()));
	res.writeHead(200, { "content-type": "text/event-stream" });
	const complete = (items) => res.end("data: " + JSON.stringify({ type: "response.completed", response: {
		model, status: "completed", output: items,
		usage: { input_tokens: 32, output_tokens: 3 },
	} }) + "\n\n");
	const finish = (text) => complete([{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }]);
	if (requests.length === 1) release = () => finish("First answer complete.");
	else if (requests.length === 3) {
		const call = (id, command) => ({ type: "function_call", name: "bash", call_id: id, arguments: JSON.stringify({ command, timeout_s: 8 }) });
		complete([call("disk-write", "printf x >> first-write"), call("in-flight", "touch second-start; while [ ! -e release ]; do sleep 0.05; done")]);
	} else if (requests.length === 4) {
		const stream = (delta) => res.write("data: " + JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta }) + "\n\n");
		stream("External work started.");
		moreExternal = () => stream(" Still working.");
		finishExternal = () => finish("External work started. Still working. Finished.");
	} else if (requests.length === 5) {
		complete([{ type: "function_call", name: "bash", call_id: "wait-for-images",
			arguments: JSON.stringify({ command: "touch accepting-images; while [ ! -e images-ready ]; do sleep 0.05; done", timeout_s: 25 }) }]);
	} else finish("Next answer complete.");
});
const apps = new Set();
async function launch(profile, expectedPhase = "Ready") {
	const app = await electron.launch({ executablePath: electronPath, args: [appDir, "--user-data-dir=" + join(temp, profile)], env: { ...process.env, FREEHANDTS_HOME: home } });
	apps.add(app);
	const page = await app.firstWindow();
	page.on("pageerror", (err) => errors.push(err.message));
	await expect(page.locator("#phase")).toHaveText(expectedPhase);
	return { app, page };
}
const session = (page) => page.evaluate(async () => (await window.freehand.view()).data.session);
async function persisted(id) {
	return JSON.parse(await readFile(join(sessionUiDirectory(join(home, "sessions", id), "drafts", home), "ui-draft.json"), "utf8"));
}
try {
	await Promise.all([mkdir(home), mkdir(project), mkdir(shots, { recursive: true })]);
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	await writeFile(join(home, "config.json"), JSON.stringify({ model, api_base: "http://127.0.0.1:" + server.address().port, auth: "none", sandbox: "host", progress_updates: false, session_titles: "off" }));
	let { app, page } = await launch("first");
	await app.evaluate(({ dialog }, dir) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("project");
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();
	const id = (await session(page)).meter.sessionId;
	const peer = await launch("peer");
	await peer.app.evaluate(({ dialog }, dir) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await peer.page.locator("#pick-project").click();
	await peer.page.locator("#add-project-browse").click();
	await expect(peer.page.locator("#project-name")).toHaveText("project");
	await peer.page.locator('[data-session-id="' + id + '"]').click();
	await expect(peer.page.locator("#prompt")).toBeVisible();
	await page.locator("#prompt").focus();
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Input.imeSetComposition", { text: "拼音", selectionStart: 2, selectionEnd: 2 });
	await cdp.send("Input.insertText", { text: "输入" });
	await expect(page.locator("#prompt")).toHaveValue("输入");
	await cdp.detach();
	await page.locator("#prompt").fill(documentText);
	await page.locator("#prompt").evaluate((input) => {
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
		input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	});
	for (const kind of ["drop", "paste"]) {
		await page.locator("#prompt").evaluate((input, { kind, bytes }) => {
			const files = new DataTransfer();
			files.items.add(new File([Uint8Array.from(bytes)], kind + ".png", { type: "image/png" }));
			input.dispatchEvent(kind === "drop" ? new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: files })
				: new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: files }));
		}, { kind, bytes: [...png] });
		await page.getByRole("button", { name: "Remove image: " + kind + ".png" }).click();
	}
	await page.locator("#image-picker").setInputFiles({ name: "样图.png", mimeType: "image/png", buffer: png });
	await expect(page.locator("#composer-chips")).toContainText("样图.png");
	await expect.poll(async () => (await persisted(id)).images.length).toBe(1);
	await peer.page.locator("#prompt").fill("迟到的修改");
	await expect(peer.page.getByRole("button", { name: "Load saved draft" })).toBeVisible();
	assert.equal((await persisted(id)).text, documentText);
	await peer.page.getByRole("button", { name: "Load saved draft" }).click();
	await expect(peer.page.locator("#prompt")).toHaveValue(documentText);
	await expect(peer.page.locator("#composer-chips")).toContainText("样图.png");
	await peer.app.close(); apps.delete(peer.app);
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toHaveValue("");
	await expect(page.locator("#composer-chips")).toBeHidden();
	await page.locator('[data-session-id="' + id + '"]').click();
	await expect(page.locator("#prompt")).toHaveValue(documentText);
	await expect(page.locator("#composer-chips")).toContainText("样图.png");
	await page.screenshot({ path: join(shots, "draft-restored.png") });
	assert.equal(requests.length, 0);
	await assert.rejects(access(join(home, "sessions", id, ".state", "ui-draft.json")), { code: "ENOENT" });
	const child = app.process();
	const exit = once(child, "exit");
	child.kill("SIGKILL");
	await exit; apps.delete(app);
	({ app, page } = await launch("first"));
	await expect(page.locator("#prompt")).toHaveValue(documentText);
	await expect(page.locator("#composer-chips")).toContainText("样图.png");
	await page.locator("#send").click();
	await expect.poll(() => requests.length).toBe(1);
	await expect(page.locator("#prompt")).toHaveValue("");
	assert.ok(requests[0].input.some((i) => i.role === "user" && i.content.some((p) => p.type === "input_text" && p.text.endsWith(documentText)) && i.content.some((p) => p.image_url === "data:image/png;base64," + png.toString("base64"))));
	await page.locator("#prompt").fill("发起下一轮");
	await page.locator("#send").click();
	await expect(page.locator(".turn-queue-badge", { hasText: "Next turn" })).toBeVisible();
	await page.getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#prompt")).toHaveValue("发起下一轮");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".turn-queue-badge", { hasText: "Next turn" })).toBeVisible();
	assert.equal(requests.length, 1);
	await page.screenshot({ path: join(shots, "next-turn-queued.png") });
	release();
	await expect(page.locator("#timeline")).toContainText("Next answer complete.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(requests.length, 2);
	assert.ok(requests[1].input.some((i) => i.role === "user" && i.content.some((p) => p.type === "input_text" && p.text.endsWith(documentText))));
	assert.ok(requests[1].input.some((i) => i.role === "assistant" && i.content.some((p) => p.text === "First answer complete.")), "Queued request includes the completed earlier reply.");
	assert.ok(requests[1].input.findLast((i) => i.role === "user").content.some((p) => p.text === "发起下一轮"));
	await page.locator("#prompt").fill("Run the two commands.");
	await page.locator("#send").click();
	await expect.poll(() => access(join(project, "second-start")).then(() => true, () => false)).toBe(true);
	const interrupted = app.process();
	const stopped = once(interrupted, "exit");
	interrupted.kill("SIGKILL");
	await stopped; apps.delete(app);
	await writeFile(join(project, "release"), "");
	({ app, page } = await launch("first", "Turn interrupted"));
	await expect(page.locator("#timeline")).toContainText("The journal records a result. Check the worktree before repeating: printf x >> first-write");
	await expect(page.locator("#timeline")).toContainText("The command outcome is unknown. Check the worktree before repeating: touch second-start");
	assert.equal(await readFile(join(project, "first-write"), "utf8"), "x");
	assert.equal(requests.length, 3);
	await page.screenshot({ path: join(shots, "interrupted-commands.png") });
	await page.locator("#new-session").click();
	await expect(page.locator("#timeline")).toBeEmpty();
	const externalId = (await session(page)).meter.sessionId;
	client = spawn(process.execPath, ["--input-type=module", "-e", `
		import { FreehandSession } from "@freehandts/sdk";
		const session = FreehandSession.open({ sessionDir: process.argv[1], homeDir: process.argv[2], hooks: false });
		for await (const _ of session.submitStream("External model only")) {}
	`, join(home, "sessions", externalId), home], { cwd: appDir, stdio: "ignore" });
	const done = once(client, "exit");
	await expect.poll(() => typeof moreExternal).toBe("function");
	await page.getByRole("button", { name: "Watch external turn" }).click();
	await expect(page.locator("#external-log")).toContainText("External work started.");
	await page.getByRole("button", { name: "Close observer" }).click();
	moreExternal();
	await page.getByRole("button", { name: "Watch external turn" }).click();
	await expect(page.locator("#external-log")).toHaveText("External work started. Still working.");
	await page.getByRole("button", { name: "Close observer" }).click();
	await page.locator("#prompt").fill("Private desktop draft");
	await page.getByRole("button", { name: "Save as draft" }).click();
	await expect(page.locator(".turn-queue")).toContainText("Private desktop draft");
	await page.getByRole("button", { name: "Watch external turn" }).click();
	await page.screenshot({ path: join(shots, "external-read-only.png") });
	finishExternal();
	await expect(page.locator("#external-status")).toHaveText("External turn finished");
	assert.equal((await done)[0], 0);
	assert.equal(requests.length, 4);
	assert.doesNotMatch(await readFile(join(home, "sessions", externalId, "log", "journal.jsonl"), "utf8"), /Private desktop draft/);
	await page.getByRole("button", { name: "Close observer" }).click();
	await page.locator("#new-session").click();
	await expect(page.locator("#timeline")).toBeEmpty();
	const imageId = (await session(page)).meter.sessionId;
	await page.locator("#prompt").fill("Wait for image feedback.");
	await page.locator("#send").click();
	await expect.poll(() => access(join(project, "accepting-images")).then(() => true, () => false)).toBe(true);
	const bodies = [1, 2, 3].map((suffix) => Buffer.concat([png, Buffer.of(suffix)]));
	const queuedIds = [];
	async function queueImage(n) {
		await page.locator("#image-picker").setInputFiles({ name: "follow-" + n + ".png", mimeType: "image/png", buffer: bodies[n] });
		await expect(page.locator("#composer-chips")).toContainText("follow-" + n + ".png");
		await page.locator("#send").click();
		await expect(page.locator(".turn-queue")).toContainText("follow-" + n + ".png");
		const pending = await page.evaluate(async () => (await window.freehand.view()).data.followUps);
		queuedIds.push(pending.at(-1).id);
	}
	await queueImage(0);
	await queueImage(1);
	await page.locator(".turn-queue-item").filter({ hasText: "follow-0.png" }).getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#composer-chips")).toContainText("follow-0.png");
	await page.getByRole("button", { name: "Remove image: follow-0.png" }).click();
	await queueImage(2);
	await writeFile(join(project, "images-ready"), "");
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(requests.length, 6);
	assert.deepEqual(requests[5].input.filter((item) => item.role === "user").flatMap((item) => item.content)
		.filter((part) => part.type === "input_image").map((part) => part.image_url),
		bodies.slice(1).map((body) => "data:image/png;base64," + body.toString("base64")));
	const directory = join(home, "sessions", imageId);
	const stored = (await readFile(join(directory, "transcript.json"), "utf8")) + (await readFile(join(directory, "log", "journal.jsonl"), "utf8"));
	for (const key of queuedIds) {
		assert.equal(JSON.stringify(requests[5]).includes(key), false);
		assert.equal(stored.includes(key), false);
	}
	await app.close(); apps.delete(app);
	const stateFile = join(temp, "first", "workspace.json");
	const state = JSON.parse(await readFile(stateFile, "utf8"));
	state.drafts.unshift({ sessionId: "../broken", id: "broken", text: "bad" });
	state.drafts.push({ sessionId: imageId, id: "recover-this", text: "Surviving draft" });
	await writeFile(stateFile, JSON.stringify(state));
	const draftDir = sessionUiDirectory(directory, "drafts", home);
	await writeFile(join(draftDir, "ui-draft.json"), "{broken");
	({ app, page } = await launch("first"));
	await expect(page.locator("#timeline")).toContainText("Wait for image feedback.");
	await expect(page.locator(".turn-queue")).toContainText("Surviving draft");
	await expect(page.locator("#draft-warning")).toBeVisible();
	await page.getByRole("button", { name: "Archive unreadable draft and reopen" }).click();
	await expect(page.locator("#draft-warning")).toBeHidden();
	const archived = (await readdir(draftDir)).find((item) => item.startsWith("ui-draft.unreadable-"));
	assert.equal(await readFile(join(draftDir, archived), "utf8"), "{broken");
	await page.locator(".turn-queue-item").filter({ hasText: "Surviving draft" }).getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#prompt")).toHaveValue("Surviving draft");
	assert.deepEqual(errors, []);
	process.stdout.write("Composer Electron smoke passed. Screenshots: " + shots + "\n");
} finally {
	if (release) release();
	if (finishExternal) finishExternal();
	if (client?.exitCode === null) client.kill();
	for (const app of apps) await app.close().catch(() => {});
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await rm(temp, { recursive: true, force: true });
}
