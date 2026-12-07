import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const [executable] = process.argv.slice(2);
const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-pty-smoke-")));
const cwd = join(root, "project with spaces");
const home = join(root, "home");
const windows = process.platform === "win32";
const retainedOutput = "pty-retained-18";
const selectedOutput = "pty-error-42";
const privateOutput = "pty-private-73";
const command = "printf 'after\\n' > one.txt; printf 'new\\nmore\\n' > two.txt; exit 9";
const requests = [];
const problems = [];
const server = createServer(async (request, response) => {
	try {
		assert.equal(request.url, "/responses");
		assert.equal(request.headers.authorization, undefined);
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push(input);
		const output = requests.length === 1
			? [{ type: "function_call", name: "bash", call_id: "review-call", arguments: JSON.stringify({ command, timeout_s: 10 }) }]
			: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: requests.length === 2 ? "Verification command failed." : "Review notes received." }] }];
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", model: "gpt-6.1-sol", output } })}\n\n`);
	} catch (error) {
		problems.push(error);
		response.writeHead(500).end("Fixture failed.");
	}
});

let app;
try {
	await Promise.all([mkdir(cwd), mkdir(home)]);
	await writeFile(join(cwd, "one.txt"), "before\n");
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	await writeFile(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol", api_base: `http://127.0.0.1:${server.address().port}`, auth: "none", sandbox: "host",
	}));
	const appDir = fileURLToPath(new URL("..", import.meta.url));
	app = await electron.launch({
		executablePath: executable ? resolve(executable) : electronPath, cwd,
		args: [...(executable ? [] : [appDir]), `--user-data-dir=${join(root, "profile")}`],
		chromiumSandbox: true, env: { ...process.env, FREEHANDTS_HOME: home, ...(windows ? {}
			: { SHELL: "/bin/sh", ENV: "" }) },
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	page.on("console", (message) => {
		if (message.type() === "error" && /content security policy|inline style/i.test(message.text())) problems.push(message.text());
	});
	if (executable) await checkDistribution(app);
	await app.evaluate(({ dialog }, path) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
		dialog.showMessageBox = async () => ({ response: 0 });
	}, cwd);
	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("project with spaces");
	await page.locator("#new-session").click();
	const first = await currentId(page);
	await page.locator("#prompt").fill("Run verification with Bash.");
	await page.locator("#prompt").press("Enter");
	await expect(page.locator(".assistant .message-text")).toHaveText("Verification command failed.", { timeout: 20_000 });
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(await readFile(join(cwd, "one.txt"), "utf8"), "after\n");
	await page.locator("#view-review").click();
	const turns = page.getByRole("combobox", { name: "Turn to review" });
	await expectCheckpoints(page, first, 2);
	await expect(page.locator(".review-file[open] .review-line").first()).toBeVisible();
	if (await page.evaluate(() => matchMedia("(min-width: 1050px)").matches)) {
		const chat = await page.locator("#scroll").boundingBox();
		const diff = await page.locator("#turn-review").boundingBox();
		assert.ok(chat && diff && chat.x + chat.width <= diff.x + 1, "the conversation and current turn diff share the window");
		await expect(page.locator("#prompt")).toBeVisible();
	}
	await turns.selectOption({ index: 1 });
	const undo = page.getByRole("button", { name: "Undo this turn’s file changes" });
	const confirmUndo = page.getByRole("button", { name: "Confirm undo" });
	const revertAnyway = page.getByRole("button", { name: "Revert anyway" });
	const cancelUndo = page.getByRole("button", { name: "Cancel", exact: true });
	await writeFile(join(cwd, "one.txt"), "later edit\n");
	await undo.click();
	await expect(revertAnyway).toBeEnabled();
	await expect(confirmUndo).toHaveCount(0);
	await expect(page.locator("#turn-review")).toContainText(
		/one\.txt changed after this turn in the same places\. Reverting replaces those changes; you can put them back afterwards\./,
	);
	assert.equal(await readFile(join(cwd, "one.txt"), "utf8"), "later edit\n");
	await cancelUndo.click();
	await expect(page.locator("#turn-review")).toContainText("Undo canceled.");
	await expect(undo).toBeVisible();
	await expect(revertAnyway).toBeHidden();
	assert.equal(await readFile(join(cwd, "one.txt"), "utf8"), "later edit\n");
	await writeFile(join(cwd, "one.txt"), "after\n");
	await addComment(page, "one.txt", "after", "Inspect overwritten content.");
	await addComment(page, "two.txt", "new", "Inspect the added file.", "more");
	await expect(page.locator("#composer-chips")).toContainText("one.txt");
	await expect(page.locator("#composer-chips")).toContainText("two.txt:1-2");
	assert.equal(requests.length, 2);

	const openTerminal = async () => {
		await page.locator("#view-more-button").click();
		await page.locator("#view-terminal").click();
	};
	await openTerminal();
	const terminal = page.locator("#human-terminal-panel");
	const screen = terminal.locator(".xterm-rows");
	await expect(terminal.locator(".workbench-status")).toHaveText(cwd);
	const shell = terminal.locator(".xterm-helper-textarea");
	const type = async (text) => {
		await shell.focus();
		await page.keyboard.type(text);
		await page.keyboard.press("Enter");
	};
	if (windows) {
		await type('set "PTY_PROOF=pty"');
		await type("echo %PTY_PROOF%-retained-18");
		await type("echo %PTY_PROOF%-private-73");
		await type("cd");
	} else {
		await type("printf '%s%s\\n' 'pty-' 'retained-18'");
		await type("printf '%s%s\\n' 'pty-' 'private-73'");
		await type("pwd");
	}
	await expect(screen).toContainText(retainedOutput);
	await expect(screen).toContainText(privateOutput);
	await expect(screen).toContainText(cwd);
	const styles = await terminal.locator(".xterm style").evaluateAll((nodes) => nodes.map((node) => node.sheet?.cssRules.length ?? 0));
	assert.ok(styles.length && styles.every((size) => size > 0), JSON.stringify({ styles, problems }));
	if (!windows) {
		await type("printf '%s:%s ' tty before; stty size");
		await expect(screen).toContainText(/tty:before \d+ \d+/);
		const before = (await screen.textContent()).match(/tty:before (\d+ \d+)/)[1];
		await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1120, 700));
		await expect.poll(async () => {
			await type("printf '%s:%s ' tty after; stty size");
			return (await screen.textContent()).match(/tty:after (\d+ \d+)/g)?.at(-1);
		}).toMatch(new RegExp(`^tty:after (?!${before}$)\\d+ \\d+$`));
	}

	await terminal.getByRole("button", { name: "Hide terminal", exact: true }).click();
	await expect(terminal).toBeHidden();
	await openTerminal();
	await expect(screen).toContainText(retainedOutput);
	await page.locator("#new-session").click();
	await expect.poll(() => currentId(page)).not.toBe(first);
	await expect(terminal).toBeHidden();
	await openTerminal();
	await expect(terminal).toBeVisible();
	await expect(screen).not.toContainText(retainedOutput);
	await terminal.locator(".terminal-tab-close").first().click();
	await expect(page.getByRole("button", { name: "Start terminal" })).toBeEnabled();
	await expect(screen).toHaveCount(0);
	await page.locator("#sessions").getByText("Run verification with Bash.", { exact: true }).click();
	await expect.poll(() => currentId(page)).toBe(first);
	await expect(terminal).toBeVisible();
	await expect(screen).toContainText(retainedOutput);
	await expect(terminal.locator(".workbench-status")).toHaveText(cwd);
	await type(windows ? "echo %PTY_PROOF%-error-42" : "printf '%s%s\\n' 'pty-' 'error-42'");
	const line = screen.locator(":scope > div").filter({ hasText: /^pty-error-42$/ });
	await expect(line).toBeVisible();
	await line.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const box = await line.evaluate((node) => {
		const range = document.createRange();
		range.selectNodeContents(node);
		const bounds = range.getBoundingClientRect();
		return { x: bounds.x, y: bounds.y + bounds.height / 2, w: bounds.width };
	});
	await page.mouse.move(box.x + 1, box.y);
	await page.mouse.down();
	await page.mouse.move(box.x + box.w + 4, box.y, { steps: 10 });
	await page.mouse.up();
	const add = page.getByRole("button", { name: "Add selection to draft" });
	await expect(add).toBeEnabled();
	await add.click();
	await expect(page.locator("#prompt")).toHaveValue(selectedOutput);
	assert.equal(requests.length, 2);
	await page.locator("#send").click();
	await page.locator("#view-chat").click();
	await expect(page.locator(".assistant .message-text").last()).toHaveText("Review notes received.", { timeout: 20_000 });
	assert.equal(requests.length, 3);
	const sent = JSON.stringify(requests[2]);
	for (const text of [selectedOutput, "one.txt", "two.txt", "Inspect overwritten content.", "Inspect the added file."]) assert.ok(sent.includes(text), text);
	assert.ok(!sent.includes(privateOutput) && !sent.includes(retainedOutput));
	await page.locator("#view-review").click();
	await expectCheckpoints(page, first, 3);
	await turns.selectOption({ index: 1 });
	await expect(page.locator("#turn-review")).toContainText("This turn did not run Bash.");
	await expect(undo).toHaveCount(0);
	await turns.selectOption({ index: 2 });
	await undo.click();
	await confirmUndo.click();
	await expect(page.locator("#turn-review")).toContainText("This turn’s file changes were undone.");
	await expectCheckpoints(page, first, 2);
	assert.equal(await readFile(join(cwd, "one.txt"), "utf8"), "before\n");
	await assert.rejects(readFile(join(cwd, "two.txt")), { code: "ENOENT" });
	assert.deepEqual(problems, []);
	process.stdout.write(`Workbench PTY, session reattach, cross-file comments and selected output passed (${process.platform}-${process.arch}).\n`);
} finally {
	try {
		if (app) await app.close();
	} finally {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		await rm(root, { recursive: true, force: true });
	}
}

async function currentId(page) {
	await expect(page.locator("#prompt")).toBeVisible();
	const view = await page.evaluate(() => window.freehand.view());
	assert.ok(view.ok && view.data.session, JSON.stringify(view));
	return view.data.session.meter.sessionId;
}

async function expectCheckpoints(page, id, optionCount) {
	const turns = page.getByRole("combobox", { name: "Turn to review" });
	try {
		await expect(turns.locator("option")).toHaveCount(optionCount);
	} catch (error) {
		try {
			const ui = await page.evaluate(async (sessionId) => {
				const [view, review] = await Promise.all([window.freehand.view(), window.freehand.reviewTurns(sessionId)]);
				const session = view.ok ? view.data.session : null;
				return {
					phase: document.querySelector("#phase")?.textContent,
					panel: document.querySelector("#turn-review")?.innerText.slice(0, 600),
					currentSession: session?.meter.sessionId, expectedSession: sessionId,
					turn: session?.meter.turn, status: session?.meter.status,
					running: view.ok ? view.data.running?.phase ?? null : view.error,
					toolStates: session?.entries.filter((entry) => entry.kind === "tool").map((entry) => entry.status),
					review: review.ok ? { disabledReason: review.data.disabledReason, states: review.data.turns.map((turn) => turn.state) } : review.error,
				};
			}, id);
			let index;
			try {
				const entries = JSON.parse(await readFile(join(home, "sessions", id, "snapshots.json"), "utf8"));
				index = entries.map(({ commit, end, hadBash }) => ({ commit, end, hadBash }));
			} catch (readError) {
				index = readError.code ?? readError.message.slice(0, 300);
			}
			process.stderr.write(`Workbench checkpoint diagnostics: ${JSON.stringify({ ui, index, providerCalls: requests.length })}\n`);
		} catch (diagnosticError) {
			process.stderr.write(`Could not read checkpoint diagnostics: ${diagnosticError.message}\n`);
		}
		throw error;
	}
}

async function addComment(page, path, line, comment, end) {
	const file = page.locator(".review-file").filter({ hasText: path });
	if (!await file.evaluate(details => details.open)) await file.locator("summary").click();
	await file.getByRole("button", { name: new RegExp(`1 \\+ ${line}$`) }).click();
	if (end) await file.getByRole("button", { name: new RegExp(`2 \\+ ${end}$`) }).click({ modifiers: ["Shift"] });
	await page.getByRole("textbox", { name: "Inline review comment" }).fill(comment);
	await page.getByRole("button", { name: "Add comment to draft" }).click();
}

async function checkDistribution(app) {
	const { path, arch } = await app.evaluate(({ app }) => ({ path: app.getAppPath(), arch: process.arch }));
	const target = `${process.platform}-${arch}`;
	const native = join(path, "node_modules", "@lydell");
	const wrapper = join(native, "node-pty");
	const variant = join(native, `node-pty-${target}`);
	const binaries = join(variant, "prebuilds", target);
	assert.deepEqual((await readdir(native)).sort(), ["node-pty", `node-pty-${target}`]);
	assert.deepEqual(await readdir(join(variant, "prebuilds")), [target]);
	const assets = windows ? ["conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"]
		: process.platform === "darwin" ? ["pty.node", "spawn-helper"] : ["pty.node"];
	for (const file of [join(path, "LICENSE"), join(wrapper, "LICENSE"), join(variant, "LICENSE"),
		...["workbench-feature.css", "xterm.css", "xterm-LICENSE.txt", "xterm-addon-fit-LICENSE.txt"].map((file) => join(path, "dist", file)),
		...assets.map((file) => join(binaries, file))]) assert.ok((await readFile(file)).length, file);
}
