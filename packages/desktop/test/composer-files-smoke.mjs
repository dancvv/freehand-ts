import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const appDir = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "freehand-composer-files-smoke-"));
const project = join(temp, "project");
const externalDir = join(temp, "external");
const home = join(temp, "home");
const model = "gpt-6.1-sol";
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
	"base64",
);
const requests = [];
const errors = [];
let releaseHeldTurn = null;

const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	requests.push(payload);
	res.writeHead(200, { "content-type": "text/event-stream" });
	const finish = (text) =>
		res.end(
			"data: " +
				JSON.stringify({
					type: "response.completed",
					response: {
						model,
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
						usage: { input_tokens: 48, output_tokens: 6 },
					},
				}) +
				"\n\n",
		);
	const lastUser = payload.input.findLast((item) => item.role === "user");
	const lastText = lastUser?.content?.find((part) => part.type === "input_text")?.text ?? "";
	if (lastText.includes("HOLD_TURN")) {
		releaseHeldTurn = () => finish("Held turn finished.");
		return;
	}
	finish(`Captured #${requests.length}: ${lastText.slice(0, 60)}`);
});

let app = null;

function userContentOf(req) {
	const userItem = req.input.findLast((item) => item.role === "user");
	return userItem?.content ?? [];
}

try {
	await Promise.all([
		mkdir(join(home, "commands"), { recursive: true }),
		mkdir(join(project, "src"), { recursive: true }),
		mkdir(join(project, ".freehandts", "commands"), { recursive: true }),
		mkdir(externalDir, { recursive: true }),
	]);
	execFileSync("git", ["init", "-q"], { cwd: project });
	await writeFile(join(project, ".gitignore"), "secret.ignored\n");
	await writeFile(join(project, "secret.ignored"), "should not appear in @ suggestions\n");
	await writeFile(join(project, "src", "helper.ts"), "export const answer = 42;\n");
	await writeFile(join(project, "notes.py"), "print('```')\n");
	await writeFile(join(project, "README.md"), "# Demo Project\n");
	await writeFile(
		join(home, "commands", "greet.md"),
		"---\ndescription: greet someone warmly\n---\nSay hello to $ARGUMENTS carefully.\n",
	);
	await writeFile(
		join(project, ".freehandts", "commands", "untrusted-only.md"),
		"---\ndescription: untrusted project cmd\n---\nShould stay hidden while untrusted.\n",
	);

	// External files outside the project directory (require explicit OS selection).
	const externalPdf = join(externalDir, "quarterly report.pdf");
	const externalTxt = join(externalDir, "external-notes.txt");
	const externalPng = join(externalDir, "external-shot.png");
	await Promise.all([
		writeFile(externalPdf, Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n")),
		writeFile(externalTxt, "External line 1\nExternal line 2\n"),
		writeFile(externalPng, png),
	]);

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model,
			api_base: `http://127.0.0.1:${server.address().port}`,
			auth: "none",
			sandbox: "host",
			progress_updates: false,
		}),
	);

	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${join(temp, "profile")}`],
		env: { ...process.env, FREEHANDTS_HOME: home },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (err) => errors.push(err.message));
	await expect(page.locator("#phase")).toHaveText("Ready");

	// Open project WITHOUT trusting project instructions so we verify trust filtering on / commands.
	await app.evaluate(({ dialog }, dir) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, project);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("project");
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();
	const sessionA = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);

	// 1. Attach real text file via #image-picker + external PDF/text/image via explicit native OS picker.
	await page.locator("#image-picker").setInputFiles(join(project, "notes.py"));
	await expect(page.locator("#composer-chips")).toContainText("notes.py");
	await expect(page.locator("#composer-chips")).toContainText("print('```')");

	await app.evaluate(
		({ dialog }, paths) => {
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
		},
		[externalPdf, externalTxt, externalPng],
	);
	await page.locator("#attach-image").click();
	await expect(page.locator("#composer-chips .file-card")).toBeVisible();
	await expect(page.locator("#composer-chips .file-card")).toContainText("quarterly report.pdf");
	await expect(page.locator("#composer-chips .file-card")).toContainText("Local file · PDF");
	await expect(page.locator("#composer-chips .file-card")).toHaveAttribute("title", externalPdf);
	await expect(page.locator("#composer-chips")).toContainText("external-notes.txt");
	await expect(page.locator("#composer-chips")).toContainText("External line 1");
	await expect(page.locator("#composer-chips")).toContainText("external-shot.png");
	await expect(page.locator("#composer-chips .composer-image-thumb")).toBeVisible();
	// Full path must stay in the card tooltip, NOT in the editable textarea.
	await expect(page.locator("#prompt")).toHaveValue("");

	await page.locator("#prompt").fill("Please analyze these attachments");
	await page.locator("#send").click();
	await expect.poll(() => requests.length).toBe(1);
	await expect(page.locator("#phase")).toHaveText("Ready");
	await expect(page.locator("#composer-chips")).toBeHidden();

	// Verify exact outbound provider capture: only bash tool, official text/path/image format, no binary leak.
	assert.deepEqual(
		requests[0].tools.map((tool) => tool.name),
		["bash"],
	);
	const req1Parts = userContentOf(requests[0]);
	const req1Text = req1Parts.find((part) => part.type === "input_text")?.text ?? "";
	const req1Images = req1Parts.filter((part) => part.type === "input_image");
	assert.ok(req1Text.includes("Please analyze these attachments"));
	assert.ok(req1Text.includes("notes.py:\n````py\nprint('```')\n````"));
	assert.ok(req1Text.includes(JSON.stringify(externalPdf)));
	assert.ok(req1Text.includes("external-notes.txt:\n```txt\nExternal line 1\nExternal line 2\n```"));
	assert.equal(req1Text.includes("%PDF-1.4"), false);
	assert.equal(req1Images.length, 1);
	assert.equal(req1Images[0].image_url, "data:image/png;base64," + png.toString("base64"));

	// 1b. Binary PDF attached via <input type="file"> (exercises Electron webUtils.getPathForFile & thumbnail IPC)
	// and sent with empty prompt must NOT be treated as a slash command!
	await page.locator("#image-picker").setInputFiles(externalPdf);
	await expect(page.locator("#composer-chips .file-card")).toContainText("quarterly report.pdf");
	await expect(page.locator("#prompt")).toHaveValue("");
	await page.locator("#send").click();
	await expect.poll(() => requests.length).toBe(2);
	await expect(page.locator("#phase")).toHaveText("Ready");
	const req1bText = userContentOf(requests[1]).find((part) => part.type === "input_text")?.text ?? "";
	assert.equal(req1bText.trim(), JSON.stringify(externalPdf));

	// 2. @ file mention completion (respects .gitignore & stays inside cwd) and / command discovery + expansion.
	await page.locator("#prompt").focus();
	await page.locator("#prompt").pressSequentially("Check @help");
	await expect(page.locator("#composer-popup")).toBeVisible();
	await expect(page.locator("#composer-popup")).toContainText("src/helper.ts");
	await expect(page.locator("#composer-popup")).not.toContainText("secret.ignored");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#prompt")).toHaveValue("Check src/helper.ts ");

	// Unknown slash command blocks send and keeps text.
	await page.locator("#prompt").fill("/nope");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#notice")).toContainText("/nope is not a command here");
	assert.equal(requests.length, 2);
	await expect(page.locator("#prompt")).toHaveValue("/nope");

	// Built-in UI slash command (/diff) runs locally with zero model requests.
	await page.locator("#prompt").fill("/diff");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#turn-review")).toBeVisible();
	await expect(page.locator('#turn-review button[data-review-view="split"]')).toBeVisible();
	await page.locator('#turn-review button[data-review-view="split"]').click();
	await expect(page.locator('#turn-review button[data-review-view="split"]')).toHaveAttribute("aria-pressed", "true");
	await page.locator('#turn-review button[data-review-wrap]').click();
	await expect(page.locator('#turn-review .review-patch')).toHaveClass(/is-nowrap/);
	await page.locator('#turn-review button[data-review-view="unified"]').click();
	await page.locator('#turn-review button[data-review-wrap]').click();
	assert.equal(requests.length, 2);
	await page.locator("#view-chat").click();

	// Discovered user slash command (/greet) expands via upstream rules; untrusted project command stays hidden.
	await page.locator("#prompt").fill("");
	await page.locator("#prompt").focus();
	await page.locator("#prompt").pressSequentially("/gre");
	await expect(page.locator("#composer-popup")).toBeVisible();
	await expect(page.locator("#composer-popup")).toContainText("/greet");
	await expect(page.locator("#composer-popup")).toContainText("greet someone warmly");
	await expect(page.locator("#composer-popup")).not.toContainText("/untrusted-only");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator("#prompt")).toHaveValue("/greet ");
	await page.locator("#prompt").pressSequentially("Neon");
	await page.locator("#prompt").press("Enter");
	await expect.poll(() => requests.length).toBe(3);
	await expect(page.locator("#phase")).toHaveText("Ready");
	const req2Text = userContentOf(requests[2]).find((part) => part.type === "input_text")?.text ?? "";
	assert.ok(req2Text.endsWith("Say hello to Neon carefully."));

	// 3. Slow read blocks send, cancel import works, and switching tabs during slow read isolates sessions.
	await page.locator("#new-session").click();
	await expect(page.locator("#timeline")).toBeEmpty();
	const sessionB = await page.evaluate(async () => (await window.freehand.view()).data.session.meter.sessionId);
	assert.notEqual(sessionA, sessionB);

	// Switch back to Session A for slow-read + cancel + tab-switch test.
	await page.locator(`[data-tab-session-id="${sessionA}"] .tab-button`).click();
	await page.locator("#prompt").fill("Draft in A");

	// Drop a slow text file that can be resolved programmatically.
	await page.evaluate(() => {
		window.__resolveCancel = null;
		const file = new File(["cancelled"], "cancel-me.txt", { type: "text/plain" });
		file.text = () => new Promise((resolve) => { window.__resolveCancel = resolve; });
		const dt = new DataTransfer();
		dt.items.add(file);
		const ev = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt });
		Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files: [file] } });
		document.getElementById("composer").dispatchEvent(ev);
	});
	await expect(page.locator("#composer-chips")).toContainText("cancel-me.txt");
	await expect(page.locator("#composer-chips")).toContainText("Reading contents…");
	await expect(page.locator("#send")).toBeDisabled();
	await page.locator("#prompt").press("Enter");
	assert.equal(requests.length, 3);

	// Cancel the pending read and ensure late resolution does not attach it.
	await page.getByRole("button", { name: "Cancel attachment: cancel-me.txt" }).click();
	await expect(page.locator("#composer-chips")).toBeHidden();
	await expect(page.locator("#send")).toBeEnabled();
	await page.evaluate(() => window.__resolveCancel("late cancelled text"));
	await expect(page.locator("#composer-chips")).toBeHidden();

	// Now drop a slow text file in A, switch to B while reading, send in B, resolve A's read while on B, return to A.
	await page.evaluate(() => {
		window.__resolveSlowA = null;
		const file = new File(["slow"], "slow-a.txt", { type: "text/plain" });
		file.text = () => new Promise((resolve) => { window.__resolveSlowA = resolve; });
		const ev = new DragEvent("drop", { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files: [file] } });
		document.getElementById("composer").dispatchEvent(ev);
	});
	await expect(page.locator("#composer-chips")).toContainText("slow-a.txt");
	await expect(page.locator("#send")).toBeDisabled();

	// Switch to Session B while A is still reading!
	await page.locator(`[data-tab-session-id="${sessionB}"] .tab-button`).click();
	await expect(page.locator("#composer-chips")).toBeHidden();
	await page.locator("#prompt").fill("Independent message in B");
	await expect(page.locator("#send")).toBeEnabled();
	await page.evaluate(() => window.__resolveSlowA("Resolved while on B\n"));
	await expect(page.locator("#composer-chips")).toBeHidden();
	await page.locator("#send").click();
	await expect.poll(() => requests.length).toBe(4);
	await expect(page.locator("#phase")).toHaveText("Ready");
	const req3Text = userContentOf(requests[3]).find((part) => part.type === "input_text")?.text ?? "";
	assert.ok(req3Text.includes("Independent message in B"));
	assert.equal(req3Text.includes("slow-a.txt"), false);
	assert.equal(req3Text.includes("Resolved while on B"), false);

	// Switch back to Session A: Draft A and resolved slow-a.txt are waiting intact!
	await page.locator(`[data-tab-session-id="${sessionA}"] .tab-button`).click();
	await expect(page.locator("#prompt")).toHaveValue("Draft in A");
	await expect(page.locator("#composer-chips")).toContainText("slow-a.txt");
	await expect(page.locator("#composer-chips")).toContainText("Resolved while on B");
	await expect(page.locator("#send")).toBeEnabled();

	// 4. Failed synthetic binary drop (no local path) blocks send until removed, preserving draft & valid files.
	await page.evaluate(() => {
		const bad = new File([new Uint8Array([80, 75, 3, 4, 0])], "nosource.docx", {
			type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		});
		const ev = new DragEvent("drop", { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files: [bad] } });
		document.getElementById("composer").dispatchEvent(ev);
	});
	await expect(page.locator("#composer-chips .is-error")).toContainText("Requires a local file path");
	await page.locator("#send").click();
	await expect(page.locator("#notice")).toContainText("Remove or reattach");
	assert.equal(requests.length, 4);
	await page.getByRole("button", { name: "Remove failed attachment: nosource.docx" }).click();
	await expect(page.locator("#composer-chips .is-error")).toHaveCount(0);

	// 5. Stop / take-back restores queued attachments cleanly into Session A without affecting Session B.
	await page.getByRole("button", { name: "Remove file: slow-a.txt" }).click();
	await page.locator("#prompt").fill("HOLD_TURN wait for queue");
	await page.locator("#send").click();
	await expect.poll(() => typeof releaseHeldTurn).toBe("function");

	// Queue a follow-up in Session A with text + text attachment + external PDF card.
	await app.evaluate(
		({ dialog }, paths) => {
			dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
		},
		[externalPdf, externalTxt],
	);
	await page.locator("#attach-image").click();
	await expect(page.locator("#composer-chips")).toContainText("quarterly report.pdf");
	await page.locator("#prompt").fill("Follow-up with files");
	await page.locator("#queue-next").click();
	await expect(page.locator(".turn-queue")).toContainText("Follow-up with files");

	// Stop Session A and restore the unsent follow-up back into Session A's composer.
	await page.locator("#stop").click();
	await expect(page.locator("#phase")).toHaveText("Ready");
	await page.locator(".turn-queue-item").filter({ hasText: "Follow-up with files" }).getByRole("button", { name: "Move to draft" }).click();
	await expect(page.locator("#prompt")).toHaveValue("Follow-up with files");
	await expect(page.locator("#composer-chips .file-card")).toContainText("quarterly report.pdf");
	await expect(page.locator("#composer-chips")).toContainText("external-notes.txt");

	// Verify Session B's composer has zero leaked attachments or text.
	await page.locator(`[data-tab-session-id="${sessionB}"] .tab-button`).click();
	await expect(page.locator("#prompt")).toHaveValue("");
	await expect(page.locator("#composer-chips")).toBeHidden();

	assert.deepEqual(errors, []);
	process.stdout.write("Composer files Electron smoke passed.\n");
} finally {
	if (releaseHeldTurn) releaseHeldTurn();
	if (app) await app.close().catch(() => {});
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	await rm(temp, { recursive: true, force: true });
}
