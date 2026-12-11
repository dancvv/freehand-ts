import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInteractiveTui } from "@freehandts/cli";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { createSession, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

// Two distinct valid 1x1 PNG fixtures.
const PNG_ONE_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=";
const PNG_TWO_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

// Exact upstream FreeHand bbf24ccf built-in prompt templates (src/freehand/usercommands.py:19-29).
const UPSTREAM_INIT =
	"Look through this repository and write an AGENTS.md at its root for coding agents that work here: " +
	"how to set it up, build, lint and run the tests (the exact commands), how the code is laid out, and " +
	"the conventions and rules that matter here. Keep it short and specific to this repository. If there " +
	"is an AGENTS.md already, improve it rather than starting over.";

const UPSTREAM_REVIEW =
	"Review my uncommitted changes (`git diff` and `git diff --staged`, and new files) as a careful " +
	"reviewer would: bugs, missed cases, and anything that does not do what it seems to mean, most " +
	"important first, each with the file and line. Do not change any file.";

async function until(predicate: () => boolean, message: () => string, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await wait(20);
	}
	assert.fail(message());
}

function sendEvent(res: ServerResponse, payload: JsonObject): void {
	res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendReply(res: ServerResponse, text: string): void {
	sendEvent(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model: "gpt-6.1-sol",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, cost_usd: 0.001 },
		},
	});
	res.end();
}

function sendBash(res: ServerResponse, callId: string, command: string, timeoutSec = 10): void {
	sendEvent(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model: "gpt-6.1-sol",
			output: [
				{
					type: "function_call",
					call_id: callId,
					name: "bash",
					arguments: JSON.stringify({ command, timeout_s: timeoutSec, description: "test step" }),
				},
			],
			usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, cost_usd: 0.001 },
		},
	});
	res.end();
}

async function mockProvider(t: TestContext) {
	const requests: Array<{ readonly body: JsonObject; readonly response: ServerResponse }> = [];
	const server = createServer((req, response) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
		req.on("end", () => {
			const body: unknown = JSON.parse(raw);
			assert.ok(isJsonObject(body));
			if (typeof body["instructions"] === "string" && body["instructions"].startsWith("You name conversations.")) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						id: "resp_title",
						model: "gpt-6.1-sol",
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Parity Session" }] }],
						usage: { input_tokens: 10, output_tokens: 2 },
					}),
				);
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			requests.push({ body, response });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	return {
		url: `http://127.0.0.1:${addr.port}/v1`,
		count: () => requests.length,
		request: async (index: number) => {
			await until(() => index < requests.length, () => `Provider did not receive request ${index} (count=${requests.length})`);
			return requests[index]!;
		},
	};
}

function userItems(items: unknown): JsonObject[] {
	assert.ok(Array.isArray(items));
	return items.filter((item): item is JsonObject => isJsonObject(item) && item["role"] === "user");
}

function itemParts(item: JsonObject): JsonObject[] {
	const content = item["content"];
	assert.ok(Array.isArray(content));
	return content.filter((part): part is JsonObject => isJsonObject(part));
}

function itemText(item: JsonObject): string {
	return itemParts(item)
		.filter((part) => part["type"] === "input_text" && typeof part["text"] === "string")
		.map((part) => String(part["text"]))
		.join("\n");
}

function itemImageUrls(item: JsonObject): string[] {
	return itemParts(item)
		.filter((part) => part["type"] === "input_image" && typeof part["image_url"] === "string")
		.map((part) => String(part["image_url"]));
}

function readTranscriptItems(sessionDir: string): JsonObject[] {
	const raw: unknown = JSON.parse(readFileSync(join(sessionDir, "transcript.json"), "utf8"));
	assert.ok(isJsonObject(raw) && Array.isArray(raw["items"]));
	return raw["items"].filter((item): item is JsonObject => isJsonObject(item));
}

function startTuiHarness(session: FreehandSession) {
	const input = new PassThrough();
	const output = new PassThrough();
	let text = "";
	output.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
	const done = runInteractiveTui({ session, resumed: true, input, output });
	return {
		send: (line: string) => { input.write(`${line}\n`); },
		close: () => { input.end(); },
		output: () => text,
		see: (needle: string, from = 0) =>
			until(
				() => text.includes(needle, from),
				() => `Missing output ${JSON.stringify(needle)} in ${JSON.stringify(text.slice(Math.max(from, text.length - 2000)))}`,
			),
		done,
	};
}

test("TUI /init and /review send exact upstream BUILTIN text with $ARGUMENTS (usercommands.py:19-29)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-builtin-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true, overrides: { mid_turn_steering: false } });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir: home, sandbox: "host" });

	const tui = startTuiHarness(session);

	// Seed turn so subsequent turns have no leading <context> block.
	tui.send("seed turn");
	sendReply((await provider.request(0)).response, "seeded");
	await tui.see("seeded");

	// /init without arguments.
	tui.send("/init");
	const initNoArgs = await provider.request(1);
	assert.equal(itemText(userItems(initNoArgs.body["input"]).at(-1)!), UPSTREAM_INIT);
	sendReply(initNoArgs.response, "init-no-args-ok");
	await tui.see("init-no-args-ok");

	// /init with arguments containing JS replacement metacharacters ($&, $$).
	tui.send("/init focus on $& $$ packages/cli");
	const initWithArgs = await provider.request(2);
	assert.equal(
		itemText(userItems(initWithArgs.body["input"]).at(-1)!),
		`${UPSTREAM_INIT}\n\nfocus on $& $$ packages/cli`,
	);
	sendReply(initWithArgs.response, "init-with-args-ok");
	await tui.see("init-with-args-ok");

	// /review without arguments.
	tui.send("/review");
	const reviewNoArgs = await provider.request(3);
	assert.equal(itemText(userItems(reviewNoArgs.body["input"]).at(-1)!), UPSTREAM_REVIEW);
	sendReply(reviewNoArgs.response, "review-no-args-ok");
	await tui.see("review-no-args-ok");

	// /review with arguments.
	tui.send("/review check auth edge cases");
	const reviewWithArgs = await provider.request(4);
	assert.equal(
		itemText(userItems(reviewWithArgs.body["input"]).at(-1)!),
		`${UPSTREAM_REVIEW}\n\ncheck auth edge cases`,
	);
	sendReply(reviewWithArgs.response, "review-with-args-ok");
	await tui.see("review-with-args-ok");

	// Leading space sends literally without expanding (ui.py:1689).
	tui.send(" /init literal");
	const literalInit = await provider.request(5);
	assert.equal(itemText(userItems(literalInit.body["input"]).at(-1)!), " /init literal");
	sendReply(literalInit.response, "literal-ok");
	await tui.see("literal-ok");

	tui.send("/quit");
	assert.equal(await tui.done, 0);

	// Verify transcript.json matches byte-for-byte.
	const savedUsers = userItems(readTranscriptItems(created.dir)).map(itemText);
	assert.equal(savedUsers[1], UPSTREAM_INIT);
	assert.equal(savedUsers[2], `${UPSTREAM_INIT}\n\nfocus on $& $$ packages/cli`);
	assert.equal(savedUsers[3], UPSTREAM_REVIEW);
	assert.equal(savedUsers[4], `${UPSTREAM_REVIEW}\n\ncheck auth edge cases`);
	assert.equal(savedUsers[5], " /init literal");
});

test("TUI expands user commands, project commands by directory order/trust, and /skillname (usercommands.py:32-83, ui.py:1715-1725)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-usercmds-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const repo = join(root, "repo");
	const sub = join(repo, "sub");
	mkdirSync(join(home, "commands"), { recursive: true });
	mkdirSync(join(home, "skills", "global-skill"), { recursive: true });
	mkdirSync(join(repo, ".freehandts", "commands"), { recursive: true });
	mkdirSync(join(repo, ".freehandts", "skills", "repo-skill"), { recursive: true });
	mkdirSync(join(sub, ".freehandts", "commands"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: repo });

	writeFileSync(
		join(home, "commands", "greet.md"),
		"---\ndescription: user greeting\n---\nUser hello $ARGUMENTS!",
	);
	writeFileSync(
		join(repo, ".freehandts", "commands", "greet.md"),
		"---\ndescription: repo greeting\n---\nRepo hello $ARGUMENTS!",
	);
	writeFileSync(
		join(sub, ".freehandts", "commands", "greet.md"),
		"---\ndescription: sub greeting\n---\nSub hello $ARGUMENTS!",
	);
	writeFileSync(
		join(repo, ".freehandts", "commands", "append-args.md"),
		"# Append args\nFollow these steps.",
	);
	writeFileSync(
		join(home, "commands", "help.md"),
		"Must not shadow built-in /help.",
	);
	const globalSkillPath = join(home, "skills", "global-skill", "SKILL.md");
	writeFileSync(
		globalSkillPath,
		"---\nname: global-skill\ndescription: Global helper\n---\nDo global work.\n",
	);
	const repoSkillPath = join(repo, ".freehandts", "skills", "repo-skill", "SKILL.md");
	writeFileSync(
		repoSkillPath,
		"---\nname: repo-skill\ndescription: Repo helper\n---\nDo repo work.\n",
	);

	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);

	// 1. Untrusted session: only ~/.freehandts/commands and ~/.freehandts/skills expand; project ones hit "No command".
	const untrustedCreated = createSession({
		cwd: sub,
		homeDir: home,
		interactive: true,
		overrides: { project_instructions: false, mid_turn_steering: false },
	});
	const untrustedSession = FreehandSession.open({ sessionDir: untrustedCreated.dir, cwd: sub, homeDir: home, sandbox: "host" });
	const untrustedTui = startTuiHarness(untrustedSession);

	untrustedTui.send("seed untrusted");
	sendReply((await provider.request(0)).response, "untrusted-seeded");
	await untrustedTui.see("untrusted-seeded");

	// Built-in /help is never shadowed by ~/.freehandts/commands/help.md.
	const helpMark = untrustedTui.output().length;
	untrustedTui.send("/help");
	await untrustedTui.see("Shell & Shortcuts", helpMark);
	assert.equal(provider.count(), 1);

	// Untrusted project command and project skill must fail with "No command" and send nothing.
	const blockedMark = untrustedTui.output().length;
	untrustedTui.send("/append-args nope");
	await untrustedTui.see("No command /append-args", blockedMark);
	untrustedTui.send("/repo-skill nope");
	await untrustedTui.see("No command /repo-skill", blockedMark);
	assert.equal(provider.count(), 1);

	// User command expands from ~/.freehandts/commands/greet.md (ignoring repo/sub overrides).
	untrustedTui.send("/greet Alice");
	const userGreet = await provider.request(1);
	assert.equal(itemText(userItems(userGreet.body["input"]).at(-1)!), "User hello Alice!");
	sendReply(userGreet.response, "user-greet-ok");
	await untrustedTui.see("user-greet-ok");

	// Global skill expands even in an untrusted folder.
	untrustedTui.send("/global-skill check logs");
	const globalSkillReq = await provider.request(2);
	assert.equal(
		itemText(userItems(globalSkillReq.body["input"]).at(-1)!),
		`Use the \`global-skill\` skill: read ${globalSkillPath} first and follow it.\n\ncheck logs`,
	);
	sendReply(globalSkillReq.response, "global-skill-ok");
	await untrustedTui.see("global-skill-ok");

	untrustedTui.send("/quit");
	assert.equal(await untrustedTui.done, 0);

	// 2. Trusted session in repo/sub: cwd overrides git root overrides home; project commands & skills expand.
	const trustedCreated = createSession({
		cwd: sub,
		homeDir: home,
		interactive: true,
		overrides: { project_instructions: true, mid_turn_steering: false },
	});
	const trustedSession = FreehandSession.open({ sessionDir: trustedCreated.dir, cwd: sub, homeDir: home, sandbox: "host" });
	const trustedTui = startTuiHarness(trustedSession);

	trustedTui.send("seed trusted");
	sendReply((await provider.request(3)).response, "trusted-seeded");
	await trustedTui.see("trusted-seeded");

	// cwd (.freehandts/commands/greet.md in sub) overrides git root and home.
	trustedTui.send("/greet Bob");
	const subGreet = await provider.request(4);
	assert.equal(itemText(userItems(subGreet.body["input"]).at(-1)!), "Sub hello Bob!");
	sendReply(subGreet.response, "sub-greet-ok");
	await tuiWait(trustedTui, "sub-greet-ok");

	// Removing sub override falls back to git root (.freehandts/commands/greet.md in repo).
	rmSync(join(sub, ".freehandts", "commands", "greet.md"));
	trustedTui.send("/greet Carol");
	const repoGreet = await provider.request(5);
	assert.equal(itemText(userItems(repoGreet.body["input"]).at(-1)!), "Repo hello Carol!");
	sendReply(repoGreet.response, "repo-greet-ok");
	await tuiWait(trustedTui, "repo-greet-ok");

	// Command without $ARGUMENTS appends args after "\n\n".
	trustedTui.send("/append-args extra context");
	const appendReq = await provider.request(6);
	assert.equal(itemText(userItems(appendReq.body["input"]).at(-1)!), "# Append args\nFollow these steps.\n\nextra context");
	sendReply(appendReq.response, "append-ok");
	await tuiWait(trustedTui, "append-ok");

	// Project skill expands with exact upstream format (note realpath on macOS via gitRoot may resolve /private).
	trustedTui.send("/repo-skill focus on auth");
	const repoSkillReq = await provider.request(7);
	const repoSkillText = itemText(userItems(repoSkillReq.body["input"]).at(-1)!);
	assert.match(
		repoSkillText,
		/^Use the `repo-skill` skill: read .*repo\/\.freehandts\/skills\/repo-skill\/SKILL\.md first and follow it\.\n\nfocus on auth$/,
	);
	sendReply(repoSkillReq.response, "repo-skill-ok");
	await tuiWait(trustedTui, "repo-skill-ok");

	// Non-command slash path passes through to the model (ui.py:1718).
	trustedTui.send("/usr/local/bin/tool inspect");
	const pathReq = await provider.request(8);
	assert.equal(itemText(userItems(pathReq.body["input"]).at(-1)!), "/usr/local/bin/tool inspect");

	// User command expands while steering a running turn too (ui.py:1717-1740).
	const steerCmdMark = trustedTui.output().length;
	trustedTui.send("/greet Steering");
	await trustedTui.see("Queued: /greet Steering", steerCmdMark);
	sendReply(pathReq.response, "path-ok");
	const steeredCmdReq = await provider.request(9);
	assert.equal(itemText(userItems(steeredCmdReq.body["input"]).at(-1)!), "Repo hello Steering!");
	sendReply(steeredCmdReq.response, "steered-cmd-ok");
	await tuiWait(trustedTui, "steered-cmd-ok");

	trustedTui.send("/quit");
	assert.equal(await trustedTui.done, 0);
});

async function tuiWait(tui: ReturnType<typeof startTuiHarness>, needle: string): Promise<void> {
	await tui.see(needle);
}

test("TUI stopped ! shares output with [stopped] and mid-turn ! delivers via queue_message (control.py:817-825)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-shell-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true, overrides: { mid_turn_steering: false } });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir: home, sandbox: "host" });
	const tui = startTuiHarness(session);

	// Seed turn.
	tui.send("seed shell test");
	sendReply((await provider.request(0)).response, "shell-seeded");
	await tui.see("shell-seeded");

	// 1. Stopped ! command while idle shares partial output + "\n[stopped]".
	const stoppedCmd = "printf 'partial-before-stop\\n'; touch stopped-started; sleep 20; touch stopped-finished";
	tui.send(`!${stoppedCmd}`);
	await until(() => existsSync(join(cwd, "stopped-started")), () => "Stopped shell command did not start");
	await wait(50);
	const stopMark = tui.output().length;
	tui.send("/cancel");
	await tui.see("[stopped]", stopMark);
	assert.equal(existsSync(join(cwd, "stopped-finished")), false);

	// Check transcript.json immediately has the shared stopped output.
	const afterStopTexts = userItems(readTranscriptItems(created.dir)).map(itemText);
	const stoppedEntry = afterStopTexts.at(-1) ?? "";
	assert.match(
		stoppedEntry,
		/^I ran this command myself:\n\$ printf 'partial-before-stop\\n'; touch stopped-started; sleep 20; touch stopped-finished\npartial-before-stop\n\n\[stopped\]\n\[exit -?\d+\]$/,
	);

	// 2. Stopped !! command does NOT share output with the model.
	const privateCmd = "printf 'private-stopped\\n'; touch priv-started; sleep 20";
	tui.send(`!!${privateCmd}`);
	await until(() => existsSync(join(cwd, "priv-started")), () => "Private shell command did not start");
	await wait(50);
	const privMark = tui.output().length;
	tui.send("/cancel");
	await tui.see("[stopped]", privMark);
	assert.doesNotMatch(JSON.stringify(readTranscriptItems(created.dir)), /private-stopped/);

	// 3. Mid-turn ! command runs immediately while a turn is busy and delivers via queue_message at the next step.
	tui.send("run mid-turn bash");
	const turnReq0 = await provider.request(1);
	// Verify stopped ! output from step 1 was sent to the model.
	assert.ok(userItems(turnReq0.body["input"]).map(itemText).includes(stoppedEntry));

	sendBash(
		turnReq0.response,
		"mid_turn_shell_bash",
		"touch bash-running; while [ ! -f bash-release ]; do sleep 0.05; done; printf 'bash-done'",
		10,
	);
	await until(() => existsSync(join(cwd, "bash-running")), () => "Model bash did not start");

	// Run ! mid-turn while model bash is still blocked on bash-release.
	const midTurnCmd = "printf 'mid-turn-shell-output\\n'";
	const midMark = tui.output().length;
	tui.send(`!${midTurnCmd}`);
	await tui.see("mid-turn-shell-output", midMark);

	// Also run a stopped ! mid-turn: /cancel stops only the user shell, not the running turn, and queues [stopped].
	const midStoppedCmd = "printf 'mid-stop-part\\n'; touch mid-stop-started; sleep 20";
	tui.send(`!${midStoppedCmd}`);
	await until(() => existsSync(join(cwd, "mid-stop-started")), () => "Mid-turn stopped shell did not start");
	await wait(50);
	const midStopMark = tui.output().length;
	tui.send("/cancel");
	await tui.see("[stopped]", midStopMark);

	// Now unblock model bash so the turn advances to its next model step.
	writeFileSync(join(cwd, "bash-release"), "go");
	const turnReq1 = await provider.request(2);
	const expectedMidShared = `I ran this command myself:\n$ ${midTurnCmd}\nmid-turn-shell-output\n[exit 0]`;
	const turnReq1Users = userItems(turnReq1.body["input"]).map(itemText);
	assert.equal(turnReq1Users.at(-2), expectedMidShared);
	assert.match(
		turnReq1Users.at(-1) ?? "",
		/^I ran this command myself:\n\$ printf 'mid-stop-part\\n'; touch mid-stop-started; sleep 20\nmid-stop-part\n\n\[stopped\]\n\[exit -?\d+\]$/,
	);
	sendReply(turnReq1.response, "saw-mid-turn-shell");
	await tui.see("saw-mid-turn-shell");

	tui.send("/quit");
	assert.equal(await tui.done, 0);
});

test("TUI allows steering with images while a turn runs (agent.py:827-834, agent.ts:508-514)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-img-steer-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	writeFileSync(join(cwd, "steer.png"), Buffer.from(PNG_ONE_B64, "base64"));

	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true, overrides: { mid_turn_steering: false } });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir: home, sandbox: "host" });
	const tui = startTuiHarness(session);

	tui.send("start turn for image steer");
	const req0 = await provider.request(0);
	sendBash(
		req0.response,
		"img_steer_bash",
		"touch img-bash-running; while [ ! -f img-bash-release ]; do sleep 0.05; done; printf 'ok'",
		10,
	);
	await until(() => existsSync(join(cwd, "img-bash-running")), () => "Bash tool did not start");

	// Queue an image steering message followed by a text steering message while the turn runs.
	const steerMark = tui.output().length;
	tui.send("look at steer.png now");
	await tui.see("Queued: look at steer.png now", steerMark);
	assert.doesNotMatch(tui.output().slice(steerMark), /Images can be sent in a separate turn/);
	tui.send("then summarize it");
	await tui.see("Queued: then summarize it", steerMark);

	writeFileSync(join(cwd, "img-bash-release"), "go");
	const req1 = await provider.request(1);
	const users = userItems(req1.body["input"]);
	const imgSteerItem = users.at(-2)!;
	const textSteerItem = users.at(-1)!;
	assert.equal(itemText(imgSteerItem), "look at steer.png now");
	assert.deepEqual(itemImageUrls(imgSteerItem), [`data:image/png;base64,${PNG_ONE_B64}`]);
	assert.equal(itemText(textSteerItem), "then summarize it");
	assert.deepEqual(itemImageUrls(textSteerItem), []);

	sendReply(req1.response, "image-steer-delivered");
	await tui.see("image-steer-delivered");

	tui.send("/quit");
	assert.equal(await tui.done, 0);

	// Verify transcript.json persisted the image steering item.
	const savedUsers = userItems(readTranscriptItems(created.dir));
	assert.equal(itemText(savedUsers.at(-2)!), "look at steer.png now");
	assert.deepEqual(itemImageUrls(savedUsers.at(-2)!), [`data:image/png;base64,${PNG_ONE_B64}`]);
});

test("TUI delivers leftover steering messages as separate user items without merging (control.py:607, agent.py:1694-1697)", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-leftovers-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	writeFileSync(join(cwd, "one.png"), Buffer.from(PNG_ONE_B64, "base64"));
	writeFileSync(join(cwd, "two.png"), Buffer.from(PNG_TWO_B64, "base64"));

	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true, overrides: { mid_turn_steering: false } });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir: home, sandbox: "host" });
	const tui = startTuiHarness(session);

	// 1. Two text-only steering messages left over after Turn 1 completes without tool calls.
	tui.send("first turn");
	const req0 = await provider.request(0);
	let queueMark = tui.output().length;
	tui.send("leftover alpha");
	await tui.see("Queued: leftover alpha", queueMark);
	tui.send("leftover beta");
	await tui.see("Queued: leftover beta", queueMark);

	sendReply(req0.response, "first-turn-done");
	const req1 = await provider.request(1);

	const textUsers = userItems(req1.body["input"]);
	assert.equal(textUsers.length, 3, `Expected 3 separate user items (initial + 2 leftovers), got ${textUsers.length}: ${JSON.stringify(textUsers)}`);
	assert.equal(itemText(textUsers[1]!), "leftover alpha");
	assert.equal(itemText(textUsers[2]!), "leftover beta");
	assert.doesNotMatch(JSON.stringify(req1.body["input"]), /leftover alpha\\n\\nleftover beta/);

	// 2. Two image steering messages left over after Turn 2 keep their images on separate user items.
	queueMark = tui.output().length;
	tui.send("leftover first one.png");
	await tui.see("Queued: leftover first one.png", queueMark);
	tui.send("leftover second two.png");
	await tui.see("Queued: leftover second two.png", queueMark);

	sendReply(req1.response, "second-turn-done");
	const req2 = await provider.request(2);

	const imgUsers = userItems(req2.body["input"]);
	assert.equal(imgUsers.length, 5, `Expected 5 separate user items, got ${imgUsers.length}: ${JSON.stringify(imgUsers)}`);
	assert.equal(itemText(imgUsers[3]!), "leftover first one.png");
	assert.deepEqual(itemImageUrls(imgUsers[3]!), [`data:image/png;base64,${PNG_ONE_B64}`]);
	assert.equal(itemText(imgUsers[4]!), "leftover second two.png");
	assert.deepEqual(itemImageUrls(imgUsers[4]!), [`data:image/png;base64,${PNG_TWO_B64}`]);

	sendReply(req2.response, "leftovers-done");
	await tui.see("leftovers-done");

	tui.send("/quit");
	assert.equal(await tui.done, 0);

	// Confirm transcript.json preserves the exact item boundaries.
	const savedUsers = userItems(readTranscriptItems(created.dir));
	assert.equal(savedUsers.length, 5);
	assert.equal(itemText(savedUsers[1]!), "leftover alpha");
	assert.equal(itemText(savedUsers[2]!), "leftover beta");
	assert.equal(itemText(savedUsers[3]!), "leftover first one.png");
	assert.deepEqual(itemImageUrls(savedUsers[3]!), [`data:image/png;base64,${PNG_ONE_B64}`]);
	assert.equal(itemText(savedUsers[4]!), "leftover second two.png");
	assert.deepEqual(itemImageUrls(savedUsers[4]!), [`data:image/png;base64,${PNG_TWO_B64}`]);
});
