import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isJsonObject, type JsonObject, type JsonValue } from "@freehandts/core";
import { allSessions, configuredSandboxMode, createSession, listWorkspaceDirectory, readSessionConfig, setFolderTrust, writeSessionConfig, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { resolveSessionWorkspace } from "../../packages/cli/dist/workbench.js";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const pythonAvailable = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;
const ptyHarness = [
	"import errno, fcntl, os, pty, select, signal, struct, sys, termios",
	"pid, master = pty.fork()",
	"if pid == 0:",
	"    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 34, 100, 0, 0))",
	"    os.execv(sys.argv[1], sys.argv[1:])",
	"def stop(*args):",
	"    try: os.kill(pid, signal.SIGTERM)",
	"    except ProcessLookupError: pass",
	"signal.signal(signal.SIGTERM, stop)",
	"readers = [master, 0]",
	"while True:",
	"    ready, _, _ = select.select(readers, [], [])",
	"    if master in ready:",
	"        try: data = os.read(master, 65536)",
	"        except OSError as exc:",
	"            if exc.errno != errno.EIO: raise",
	"            data = b''",
	"        if not data: break",
	"        sys.stdout.buffer.write(data)",
	"        sys.stdout.buffer.flush()",
	"    if 0 in ready:",
	"        data = os.read(0, 65536)",
	"        if data: os.write(master, data)",
	"        else:",
	"            readers.remove(0)",
	"            stop()",
	"_, status = os.waitpid(pid, 0)",
	"sys.exit(os.waitstatus_to_exitcode(status))",
].join("\n");

async function until(predicate: () => boolean, message: () => string): Promise<void> {
	for (let attempt = 0; attempt < 250; attempt++) {
		if (predicate()) return;
		await wait(20);
	}
	assert.fail(message());
}

function terminal(t: TestContext, args: string[], cwd: string, home: string, env: NodeJS.ProcessEnv = {}) {
	const child = spawn("python3", ["-u", "-c", ptyHarness, process.execPath, cli, ...args], {
		cwd,
		env: { ...process.env, FREEHANDTS_HOME: home, TERM: "xterm-256color", OPENAI_API_KEY: "local-test-only", ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (part: string) => { output += part; });
	child.stderr.setEncoding("utf8").on("data", (part: string) => { output += part; });
	const done = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	t.after(async () => {
		if (child.exitCode === null) child.kill("SIGTERM");
		await done;
	});
	return {
		send: (keys: string) => child.stdin.write(keys),
		see: (text: string, from = 0) => until(
			() => output.includes(text, from),
			() => "Missing terminal output " + JSON.stringify(text) + " in " + JSON.stringify(output.slice(-3500)),
		),
		output: () => output,
		done,
	};
}

function event(res: ServerResponse, message: JsonObject): void {
	res.write("data: " + JSON.stringify(message) + "\n\n");
}

function reply(res: ServerResponse, textOrCall: string | JsonObject): void {
	const item = typeof textOrCall === "string"
		? { type: "message", role: "assistant", content: [{ type: "output_text", text: textOrCall }] } satisfies JsonObject
		: textOrCall;
	event(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model: "gpt-6.1-sol",
			output: [item],
			usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 30 }, output_tokens: 12, cost_usd: 0.003 },
		},
	});
	res.end();
}

function bash(res: ServerResponse, id: string, command: string, timeout: number): void {
	reply(res, { type: "function_call", call_id: id, name: "bash", arguments: JSON.stringify({ command, timeout_s: timeout }) });
}

async function mockProvider(t: TestContext) {
	const requests: Array<{ body: JsonObject; response: ServerResponse }> = [];
	const server = createServer((req, response) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (part: string) => { raw += part; });
		req.on("end", () => {
			const body: unknown = JSON.parse(raw);
			assert.ok(isJsonObject(body));
			if (typeof body["instructions"] === "string" && body["instructions"].startsWith("You name conversations.")) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({
					id: "title_1",
					status: "completed",
					model: "gpt-6.1-sol",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Test Conversation" }] }],
					usage: { input_tokens: 10, output_tokens: 3 },
				}));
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
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: "http://127.0.0.1:" + address.port + "/v1",
		count: () => requests.length,
		request: async (index: number) => {
			await until(() => index < requests.length, () => "Mock did not receive request " + index);
			const call = requests[index];
			assert.ok(call);
			return call;
		},
	};
}

test("terminal entry streams replies, steers Bash, cancels and continues on a real PTY", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 25000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	writeFileSync(join(cwd, "edit-context.cjs"), [
		'const fs = require("node:fs");',
		'const file = process.env.FREEHANDTS_SESSION + "/transcript.json";',
		'const transcript = JSON.parse(fs.readFileSync(file, "utf8"));',
		'transcript.items.push({ type: "message", role: "user", content: [{ type: "input_text", text: "Context edit marker" }] });',
		'fs.writeFileSync(file, JSON.stringify(transcript));',
	].join("\n"));

	const live = terminal(t, [], cwd, home);
	await live.see("[Y/n/q]");
	live.send("n\r");
	await live.see("\x1b[?2004h");
	live.send("Firt message\x1b[H\x1b[C\x1b[C\x1b[Cs\x1b[F\r");
	const first = await provider.request(0);
	assert.match(JSON.stringify(first.body["input"]), /First message/);
	const tools = first.body["tools"];
	assert.ok(Array.isArray(tools));
	assert.deepEqual(tools.map((tool: unknown) => isJsonObject(tool) && tool["name"]), ["bash"]);
	bash(first.response, "terminal_bash", "printf 'bash output\\n'; node edit-context.cjs; sleep 10", 1);
	await live.see("Running bash");
	await live.see("(timeout 1s)");
	live.send("Follow-up while Bash runs\r");
	await live.see("Queued: Follow-up while Bash runs");

	const second = await provider.request(1);
	const continued = JSON.stringify(second.body["input"]);
	assert.match(continued, /Follow-up while Bash runs/);
	assert.match(continued, /bash output.*killed after 1s timeout/);
	assert.match(continued, /Context edit marker/);
	await live.see("Context edited (1 → 2 items)");
	await live.see("Sent to the model: Follow-up while Bash runs");
	event(second.response, { type: "response.output_text.delta", delta: "Partial answer" });
	await live.see("Partial answer");
	assert.doesNotMatch(live.output(), /Partial answer is complete/);
	const draftSuffix = " details".repeat(15);
	live.send("Cancel JS command" + draftSuffix);
	event(second.response, { type: "response.output_text.delta", delta: " is complete." });
	reply(second.response, "Partial answer is complete.");
	await live.see("Partial answer is complete.");
	await live.see("Worked for ");
	await live.see("in 240 · out 24");
	live.send("\x01" + "\x1b[C".repeat(9) + "\x7f\x7fBash\r");

	const third = await provider.request(2);
	assert.ok(JSON.stringify(third.body["input"]).includes("Cancel Bash command" + draftSuffix));
	bash(third.response, "terminal_interrupt", "touch started; sleep 20; touch finished", 30);
	await until(() => existsSync(join(cwd, "started")), () => "Bash did not start");
	live.send("\x03");
	await live.see("interrupted by the user");
	assert.ok(!existsSync(join(cwd, "finished")));
	const fourthStart = live.output().length;
	live.send("Continue after interrupt\r");
	const fourth = await provider.request(3);
	assert.match(JSON.stringify(fourth.body["input"]), /the user interrupted your previous turn/);
	assert.match(JSON.stringify(fourth.body["input"]), /Continue after interrupt/);
	reply(fourth.response, "Final response without delta events.");
	await live.see("Final response without delta events.", fourthStart);
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 4);

	const current = allSessions(home)[0];
	assert.ok(current);
	const journal = readFileSync(join(current.path, "log", "journal.jsonl"), "utf8");
	assert.match(journal, /"kind":"interrupt"/);
	const reopened = terminal(t, ["--resume", current.id], cwd, home);
	await reopened.see("Resumed " + current.id);
	await reopened.see("Partial answer is complete.");
	await reopened.see("Final response without delta events.");
	await reopened.see("\x1b[?2004h");
	assert.equal(provider.count(), 4);
	reopened.send("/quit\r");
	assert.equal(await reopened.done, 0);
});

test("a resident terminal refreshes before control commands and restores the PTY after the editor", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 25000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand terminal commands "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "test home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const editor = join(root, "fake editor.cjs");
	writeFileSync(editor, [
		'const fs = require("node:fs");',
		'const { execFileSync } = require("node:child_process");',
		'const { createInterface } = require("node:readline");',
		'const [label, file] = process.argv.slice(2);',
		'const tty = execFileSync("stty", ["-a"], { encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] });',
		'if (/-icanon\\b/.test(tty) || label !== "quoted editor option" || !file.includes("test home")) process.exit(2);',
		'console.log("Editor is accepting terminal input.");',
		'createInterface({ input: process.stdin }).once("line", (line) => {',
		'  const transcript = JSON.parse(fs.readFileSync(file, "utf8"));',
		'  transcript.items.push({ type: "message", role: "user", content: [{ type: "input_text", text: line }] });',
		'  fs.writeFileSync(file, JSON.stringify(transcript));',
		'  process.exit(0);',
		'});',
	].join("\n"));
	const session = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	const live = terminal(t, ["--resume", session.statusSnapshot().sessionId], cwd, home, {
		VISUAL: `"${process.execPath}" "${editor}" 'quoted editor option'`,
	});
	await live.see("\x1b[?2004h");
	const otherTurn = session.submit("Sent by the other client.");
	const first = await provider.request(0);
	live.send("/model gpt-6-astra\r");
	await live.see("is already running in another FreeHandTS process");
	assert.equal(readSessionConfig(session.sessionDir)["model"], "gpt-6.1-sol");
	const blockedShell = live.output().length;
	live.send("!touch must-not-run\r");
	await live.see("is already running in another FreeHandTS process", blockedShell);
	assert.equal(existsSync(join(cwd, "must-not-run")), false);
	reply(first.response, "Reply from the other client.");
	await otherTurn;

	live.send("/model gpt-6-astra\r");
	await live.see("Switched model to gpt-6-astra");
	live.send("/effort high\r");
	await live.see("Reasoning effort set to high.");
	assert.equal(readSessionConfig(session.sessionDir)["reasoning_effort"], "high");
	live.send("!!printf private-shell-only-marker\r");
	await live.see("private-shell-only-marker");
	live.send("!printf shared-shell-result >&2; exit 7\r");
	await live.see("(shared command output with transcript)");
	live.send("/context\r");
	await live.see("Editor is accepting terminal input.");
	live.send("Written inside the editor.\r");
	await live.see("Transcript edits are read with the next message.");
	live.send("Type after the editor.\r");
	const next = await provider.request(1);
	const history = JSON.stringify(next.body["input"]);
	assert.match(history, /Reply from the other client/);
	assert.match(history, /shared-shell-result/);
	assert.ok(history.includes(JSON.stringify("I ran this command myself:\n$ printf shared-shell-result >&2; exit 7\nshared-shell-result\n[exit 7]").slice(1, -1)));
	assert.doesNotMatch(history, /private-shell-only-marker/);
	assert.match(history, /Written inside the editor/);
	assert.match(history, /Type after the editor/);
	assert.equal(history.match(/<context>/g)?.length, 1);
	assert.equal(next.body["model"], "gpt-6-astra");
	assert.deepEqual(next.body["reasoning"], { effort: "high", summary: "auto" });
	reply(next.response, "Terminal can type again.");
	await live.see("Terminal can type again.");
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	const reopened = FreehandSession.open({ sessionDir: session.sessionDir, cwd, homeDir: home, sandbox: "host" });
	assert.equal(reopened.statusSnapshot().reasoningEffort, "high");
	assert.equal(reopened.statusSnapshot().model, "gpt-6-astra");
});

test("terminal keeps CJK indentation, selects a project file and pastes an image without sending", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 15000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-compose-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, root);
	const { id } = createSession({ cwd, homeDir: root, interactive: true });
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=";
	const path = join(cwd, "屏幕 截图.png");
	writeFileSync(path, Buffer.from(png, "base64"));
	writeFileSync(join(cwd, "review-a.txt"), "Private file body stays on disk.");
	writeFileSync(join(cwd, "review-b.txt"), "Other private file body.");
	const bin = join(root, "bin");
	mkdirSync(bin);
	const clipboard = process.platform === "darwin" ? "osascript" : process.env["WAYLAND_DISPLAY"] ? "wl-paste" : "xclip";
	const script = process.platform === "darwin" ? `printf '«data PNGf${Buffer.from(png, "base64").toString("hex")}»'` : 'cat "$FIXTURE_PNG"';
	writeFileSync(join(bin, clipboard), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
	const live = terminal(t, ["--resume", id], cwd, root, { PATH: bin + ":" + process.env["PATH"], FIXTURE_PNG: path });
	await live.see("\x1b[?2004h");
	const block = Array.from({ length: 10 }, (_, i) => "  ".repeat(1 + i % 3) + "第" + i + "行").join("\n");
	live.send("\x1b[200~" + block + "\x1b[201~");
	await live.see("第9行");
	live.send("\n@review-\t");
	await live.see("1/2");
	live.send("\x1b[B\r");
	await live.see("@review-b.txt ");
	live.send("\x1b[200~" + path + "\x1b[201~");
	await live.see("[Image #1]");
	live.send("\x16");
	await live.see("[Image #2]");
	assert.equal(provider.count(), 0);
	live.send("\r");
	const request = await provider.request(0);
	const history = JSON.stringify(request.body["input"]);
	assert.ok(history.includes(JSON.stringify(block + "\n@review-b.txt [Image #1] [Image #2] ").slice(1, -1)), history);
	assert.equal(history.match(/data:image\/png;base64/g)?.length, 2);
	assert.ok(history.includes(png));
	assert.doesNotMatch(history, /private file body/i);
	reply(request.response, "Received two images and ten lines.");
	await live.see("Received two images and ten lines.");
	live.send("/quit\r");
	assert.equal(await live.done, 0);
});

test("terminal distinguishes steering and separate turns, restores cancelled drafts and stops manual shell", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 20000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-queue-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, root);
	const { id } = createSession({ cwd, homeDir: root, interactive: true });
	const live = terminal(t, ["--resume", id], cwd, root);
	await live.see("\x1b[?2004h");
	live.send("first request\r");
	const first = await provider.request(0);
	live.send("second turn\x1b[13;5u");
	await live.see("Queued for next turn: second turn");
	live.send("withdraw this message\r");
	await live.see("Queued: withdraw this message");
	live.send("\x1b[A");
	await live.see("Pending message taken back.");
	live.send("\x15");
	bash(first.response, "queue_test_tool", "printf step", 2);
	const afterBash = await provider.request(1);
	assert.doesNotMatch(JSON.stringify(afterBash.body["input"]), /second turn|withdraw this message/);
	reply(afterBash.response, "First turn is complete.");
	const second = await provider.request(2);
	assert.match(JSON.stringify(second.body["input"]), /second turn/);
	assert.doesNotMatch(JSON.stringify(second.body["input"]), /withdraw this message/);
	live.send("/queue text to recover\r");
	await live.see("Queued for next turn: text to recover");
	live.send("\x03");
	await live.see("Queued messages were left unsent.");
	assert.equal(provider.count(), 3);
	live.send("\r");
	const recovered = await provider.request(3);
	assert.match(JSON.stringify(recovered.body["input"]), /text to recover/);
	reply(recovered.response, "Got recovered draft.");
	await live.see("Got recovered draft.");
	live.send("!touch started; sleep 20; touch completed\r");
	await until(() => existsSync(join(cwd, "started")), () => "Manual command did not start");
	live.send("\x03");
	await live.see("[stopped]");
	await live.see("(shared command output with transcript)");
	assert.equal(existsSync(join(cwd, "completed")), false);
	live.send("/queue !touch text-only\r");
	const literal = await provider.request(4);
	assert.match(JSON.stringify(literal.body["input"]), /I ran this command myself:\\n\$ touch started; sleep 20; touch completed\\n\\n\[stopped\]\\n\[exit -?\d+\]/);
	assert.match(JSON.stringify(literal.body["input"]), /!touch text-only/);
	assert.equal(existsSync(join(cwd, "text-only")), false);
	reply(literal.response, "Literal queue text received.");
	await live.see("Literal queue text received.");
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 5);
});

test("terminal retry replaces provisional multiline output and commits the final reply once", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 25000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-retry-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, root);
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const { id } = createSession({ cwd, homeDir: root, interactive: true });
	const live = terminal(t, ["--resume", id], cwd, root);
	await live.see("\x1b[?2004h");
	live.send("Stream a test reply.\r");
	const first = await provider.request(0);
	event(first.response, { type: "response.output_text.delta", delta: "Abandoned first line.\nAbandoned visible tail." });
	await live.see("Abandoned visible tail.");
	first.response.end();
	const next = await provider.request(1);
	assert.doesNotMatch(JSON.stringify(next.body["input"]), /Abandoned/);
	event(next.response, { type: "response.output_text.delta", delta: "Accepted first line.\nAccepted live tail." });
	reply(next.response, "Accepted first line.\n\nAccepted final tail.");
	await live.see("Accepted final tail.");
	assert.doesNotMatch(live.output(), /Abandoned first line/);
	assert.equal(live.output().match(/Accepted first line/g)?.length, 1);
	live.send("Continue after retry.\r");
	const continued = await provider.request(2);
	const history = JSON.stringify(continued.body["input"]);
	assert.doesNotMatch(history, /Abandoned|Accepted live tail/);
	assert.match(history, /Accepted final tail/);
	event(continued.response, {
		type: "response.incomplete",
		response: {
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Saved before truncation." }] }],
		},
	});
	continued.response.end();
	const resumed = await provider.request(3);
	assert.match(JSON.stringify(resumed.body["input"]), /Saved before truncation/);
	await live.see("Saved before truncation.");
	reply(resumed.response, "Finished.");
	await live.see("Finished.");
	live.send("/quit\r");
	assert.equal(await live.done, 0);
});

test("terminal /diff defaults to the last message; /diff all includes earlier rounds", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 18000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-diff-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, root);
	const { id } = createSession({ cwd, homeDir: root, interactive: true });
	const live = terminal(t, ["--resume", id], cwd, root);
	await live.see("\x1b[?2004h");
	for (const [i, name] of ["first", "last"].entries()) {
		live.send(name + " request\r");
		bash((await provider.request(i * 2)).response, name, "echo " + name + " > " + name + ".txt", 3);
		reply((await provider.request(i * 2 + 1)).response, name + " written");
		await live.see(name + " written");
	}
	const last = live.output().length;
	live.send("/diff\r");
	await live.see("+last", last);
	assert.match(live.output().slice(last), /1 file\(s\) changed/);
	assert.doesNotMatch(live.output().slice(last), /first\.txt/);
	const all = live.output().length;
	live.send("/diff all\r");
	await live.see("+last", all);
	assert.match(live.output().slice(all), /2 file\(s\) changed/);
	assert.match(live.output().slice(all), /\+first/);
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 4);
});

test("CLI OAuth returns failure on missing plan usage and success for a scoped account", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 18000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-login-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	let scope = "openid", nonce = "", issuer = "";
	const provider = createServer((_req, res) => {
		const claims = { sub: "fixture-user", aud: "fixture-client", iss: issuer, nonce, exp: Math.ceil(Date.now() / 1000) + 120 };
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ id_token: "fixture." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture",
			access_token: "test-only", refresh_token: "test-only", expires_in: 60, scope }));
	});
	await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => provider.close(() => resolve())));
	const address = provider.address();
	assert.ok(address && typeof address !== "string");
	issuer = "http://127.0.0.1:" + address.port;
	for (const granted of [false, true]) {
		if (granted) scope += " chatgpt.tokens.use.direct";
		const live = terminal(t, ["login", "--no-browser", "--port", "0"], root, root, { FREEHANDTS_AUTH_BASE: issuer });
		await live.see("code_challenge_method=S256");
		const link = live.output().match(/http:\/\/127\.0\.0\.1:\d+\/api\/accounts\/authorize\?[^\s]+/)?.[0];
		assert.ok(link);
		const params = new URL(link).searchParams;
		nonce = params.get("nonce")!;
		const redirect = new URL(params.get("redirect_uri")!);
		redirect.search = new URLSearchParams({ code: "test-only", state: params.get("state")!, client_id: "fixture-client" }).toString();
		assert.ok((await fetch(redirect)).ok);
		assert.equal(await live.done, granted ? 0 : 1);
		if (granted) assert.match(live.output(), /Using ChatGPT plan/);
		else {
			assert.match(live.output(), /Plan usage was not granted/);
			assert.doesNotMatch(live.output(), /Using ChatGPT plan/);
		}
	}
	assert.equal(configuredSandboxMode(root), "host");
	const login = terminal(t, ["login", "openai"], root, root);
	await login.see("API key (not shown):");
	login.send("typed-locally-for-this-fixture\r");
	assert.equal(await login.done, 0);
	assert.match(login.output(), /Saved OPENAI_API_KEY/);
	assert.doesNotMatch(login.output(), /typed-locally-for-this-fixture/);
});

test("CLI setup preserves fresh, upgraded and explicitly configured Bash modes", (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-first-run-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const run = (home: string, args: string[], input = "") => spawnSync(process.execPath, [cli, ...args], {
		env: { ...process.env, FREEHANDTS_HOME: home }, input, encoding: "utf8",
	});
	const fresh = join(root, "fresh");
	const help = run(fresh, ["--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /Fresh installs use host/);
	assert.equal(existsSync(fresh), false);
	for (const [name, expected] of [["fresh", "host"], ["upstream", "host"], ["upgrade", "host"], ["explicit", "docker"]] as const) {
		const home = join(root, name);
		if (name === "upstream") writeSettings({ theme: "light" }, home);
		if (name === "upgrade") {
			writeSettings({ theme: "light" }, home);
			mkdirSync(join(home, "sandbox-policies"), { recursive: true });
			writeFileSync(join(home, "sandbox-policies", "legacy.json"), JSON.stringify({ mode: "native" }));
		}
		if (name === "explicit") writeSettings({ sandbox: "docker" }, home);
		const login = run(home, ["login", "openai"], "local-test-only\n");
		assert.equal(login.status, 0, login.stderr);
		assert.equal(configuredSandboxMode(home), expected);
		if (name === "fresh") {
			const session = FreehandSession.open({ cwd: root, homeDir: home });
			assert.equal(session.sandboxMode, "host");
		}
	}
	const mcpHome = join(root, "mcp-setup");
	const mcp = run(mcpHome, ["mcp", "add", "fixture", "--", "echo"]);
	assert.equal(mcp.status, 0, mcp.stderr);
	assert.equal(configuredSandboxMode(mcpHome), "host");
});

test("terminal lists and resumes conversations from the desktop's shared session store", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 15000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-shared-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	mkdirSync(home);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);

	const desktop = createSession({ cwd: null, interactive: true, homeDir: home });
	const sdk = FreehandSession.open({ homeDir: home, sessionDir: desktop.dir, interactive: true });
	const submitted = sdk.submit("A conversation started in the desktop");
	const first = await provider.request(0);
	reply(first.response, "The desktop answer is visible.");
	await submitted;

	const live = terminal(t, [], root, home);
	await live.see("[Y/n/q]");
	live.send("n\r");
	await live.see("\x1b[?2004h");
	live.send("/sessions --all\r");
	await live.see(desktop.id + "  A conversation started in the desktop");
	live.send("/resume " + desktop.id + "\r");
	await live.see("Resumed " + desktop.id);
	await live.see("The desktop answer is visible.");
	assert.equal(provider.count(), 1);

	live.send("Follow up from the terminal\r");
	const next = await provider.request(1);
	assert.match(JSON.stringify(next.body["input"]), /The desktop answer is visible/);
	assert.match(JSON.stringify(next.body["input"]), /Follow up from the terminal/);
	event(next.response, { type: "response.output_text.delta", delta: "Cross-client" });
	await live.see("Cross-client");
	live.send("\x1b[200~A pasted\r\nfollow-up\x1b[201~");
	await live.see("follow-up");
	assert.equal(provider.count(), 2);
	live.send("\r");
	await live.see("Queued: A pasted");
	reply(next.response, "Cross-client follow-up complete.");
	await live.see("Cross-client follow-up complete.");
	const queued = await provider.request(2);
	assert.match(JSON.stringify(queued.body["input"]), /A pasted\\nfollow-up/);
	reply(queued.response, "The queued follow-up ran after the reply.");
	await live.see("The queued follow-up ran after the reply.");
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 3);
});

test("terminal browses the resumed workspace and sends picked paths as editable text", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 25000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-files-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const main = join(root, "main");
	const linked = join(root, "linked");
	mkdirSync(main);
	const git = (...args: string[]) => {
		const result = spawnSync("git", ["-C", main, ...args], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
	};
	git("init", "-q");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
		"-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
	git("worktree", "add", "--detach", linked);
	const alpha = join(main, "workspace");
	const beta = join(linked, "workspace");
	for (const dir of [join(alpha, "archive"), join(beta, "archive"), join(beta, "notes")]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(alpha, "archive", "same.txt"), "Main worktree text.");
	writeFileSync(join(beta, "archive", "same.txt"), "Linked private line.\n\x1b]52;c;RklYVFVSRQ==\x07Plain second line.");
	writeFileSync(join(beta, "notes", "same.txt"), "Another same basename.");
	writeFileSync(join(beta, "archive", "blob.bin"), Buffer.from([0x00, 0xff]));
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=";
	const imageName = "archive/屏幕 (参考) 截图.png";
	const imagePath = join(beta, imageName);
	writeFileSync(imagePath, Buffer.from(png, "base64"));
	// The suffix is another real image so a partial path match would attach it.
	writeFileSync(join(beta, "截图.png"), Buffer.from(png, "base64"));
	const bangName = "!touch unintended";
	writeFileSync(join(beta, bangName), "Bang file body.");
	const shellName = "; touch scripted";
	writeFileSync(join(beta, shellName), "Shell punctuation file body.");
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const session = createSession({ cwd: beta, homeDir: home, interactive: true });
	const live = terminal(t, ["--resume", session.id], alpha, home);
	await live.see("\x1b[?2004h");

	const entryNumber = (start: number, path: string): string => {
		const entries = live.output().slice(start).matchAll(/^ *(\d+)\. \[(?:dir|file)\] +(.*)$/gm);
		const number = Array.from(entries).find((entry) => entry[2] === path)?.[1];
		assert.ok(number, `No number for ${path} in ${live.output().slice(start)}`);
		return number;
	};
	const moveToEntry = (start: number, path: string): void => {
		const index = Number(entryNumber(start, path)) - 1;
		if (index > 0) live.send("\x1b[B".repeat(index));
	};
	let start = live.output().length;
	live.send("/files\r");
	await live.see("Files · " + beta, start);
	await live.see("Actions:", start);
	start = live.output().length;
	live.send("\x1b");
	await live.see("› ", start);
	assert.equal(provider.count(), 0);

	start = live.output().length;
	live.send("/files\r");
	await live.see("Actions:", start);
	moveToEntry(start, "archive/");
	start = live.output().length;
	live.send("\r");
	await live.see("Directory: archive/", start);
	await live.see("Actions:", start);
	const binary = entryNumber(start, "archive/blob.bin");
	live.send("p " + binary + "\r");
	await live.see("Preview [unavailable]: archive/blob.bin", start);

	start = live.output().length;
	live.send("/same\r");
	await live.see('Search: "same" (2 matches)', start);
	await live.see("Actions:", start);
	assert.ok(entryNumber(start, "notes/same.txt"));
	moveToEntry(start, "archive/same.txt");
	live.send("\r");
	await live.see("Linked private line.", start);
	await live.see("Plain second line.", start);
	assert.doesNotMatch(live.output().slice(start), /Main worktree text|RklYVFVSRQ/);

	start = live.output().length;
	live.send("/截图\r");
	await live.see("Actions:", start);
	await live.see("↑/↓ choose", start);
	const choice = live.output().length;
	live.send("\x1b[B\x1b[A");
	moveToEntry(start, imageName);
	await live.see("▸", choice);
	await live.see(imageName, choice);
	live.send("\r");
	await live.see("Preview [image]: " + imageName, start);
	live.send("\t");
	await live.see("Inserted path into draft", start);
	assert.equal(provider.count(), 0);
	live.send("\x01\x1b[200~Discuss this:\n  before \x1b[201~\x05 after");
	await live.see("after", start);
	assert.equal(provider.count(), 0);
	live.send("\r");
	const first = await provider.request(0);
	const firstInput = JSON.stringify(first.body["input"]);
	assert.ok(firstInput.includes(JSON.stringify(`Discuss this:\n  before ${imageName} after`).slice(1, -1)), firstInput);
	assert.doesNotMatch(firstInput, /input_image|Linked private line|Plain second line/);
	reply(first.response, "Plain path received.");
	await live.see("Plain path received.");

	start = live.output().length;
	live.send("/fil\t\r");
	await live.see("Actions:", start);
	live.send("i " + entryNumber(start, bangName) + "\r");
	await live.see("Inserted path into draft", start);
	assert.equal(provider.count(), 1);
	live.send("\r");
	const second = await provider.request(1);
	assert.ok(JSON.stringify(second.body["input"]).includes(bangName));
	assert.equal(existsSync(join(beta, "unintended")), false);
	reply(second.response, "Bang path received.");
	await live.see("Bang path received.");

	start = live.output().length;
	live.send("/files\r");
	await live.see("Actions:", start);
	live.send("i " + entryNumber(start, shellName) + "\r");
	await live.see("Inserted path into draft", start);
	live.send("\x01!printf compose ");
	await live.see("!printf compose ", start);
	assert.equal(provider.count(), 2);
	live.send("\r");
	const third = await provider.request(2);
	assert.ok(JSON.stringify(third.body["input"]).includes("!printf compose " + shellName));
	assert.equal(existsSync(join(beta, "scripted")), false);
	reply(third.response, "Shell punctuation received as text.");
	await live.see("Shell punctuation received as text.");

	live.send("\x1b[200~" + imagePath + "\x1b[201~");
	await live.see("[Image #1]");
	assert.equal(provider.count(), 3);
	live.send("\r");
	const fourth = await provider.request(3);
	assert.equal(JSON.stringify(fourth.body["input"]).match(/data:image\/png;base64/g)?.length, 1);
	reply(fourth.response, "Deliberate paste received.");
	await live.see("Deliberate paste received.");

	const broken = createSession({ cwd: beta, homeDir: home, interactive: true });
	writeSessionConfig(broken.dir, { ...readSessionConfig(broken.dir), workdir: alpha });
	live.send(`/resume ${broken.id}\r`);
	await live.see(`Resumed ${broken.id}`);
	start = live.output().length;
	live.send("/files\r");
	await live.see("Session workspace metadata contradicts runtime cwd", start);
	assert.doesNotMatch(live.output().slice(start), /Actions:/);
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 4);

	const pipe = spawn(process.execPath, [cli, "--resume", session.id], {
		cwd: alpha,
		env: { ...process.env, FREEHANDTS_HOME: home, TERM: "dumb", OPENAI_API_KEY: "local-test-only" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	t.after(() => { if (pipe.exitCode === null) pipe.kill(); });
	let pipeOutput = "";
	let pipeCode: number | null | undefined;
	pipe.once("close", (code) => { pipeCode = code; });
	pipe.stdout.setEncoding("utf8").on("data", (part: string) => { pipeOutput += part; });
	pipe.stderr.setEncoding("utf8").on("data", (part: string) => { pipeOutput += part; });
	pipe.stdin.write("/files archive/same.txt\np 1\n");
	await until(() => pipeOutput.includes("Preview [text]: archive/same.txt"), () => pipeOutput);
	pipe.stdin.end("i\n/instructions\n/quit\n");
	await until(() => pipeCode !== undefined || provider.count() > 4, () => pipeOutput);
	assert.equal(pipeCode, 0, pipeOutput);
	assert.match(pipeOutput, /Selected path.*archive\/same\.txt/);
	assert.match(pipeOutput, /Instructions \(current disk\)/);
	assert.equal(provider.count(), 4);
});

test("terminal instructions follow the current session policy and keep an editor draft on conflict", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 25000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-rules-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const alpha = join(root, "alpha", "workspace");
	const beta = join(root, "beta", "workspace");
	const editor = join(root, "rule editor.cjs");
	for (const dir of [home, alpha, beta]) mkdirSync(dir, { recursive: true });
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	await setFolderTrust(alpha, true, home);
	await setFolderTrust(beta, true, home);
	writeFileSync(join(home, "AGENTS.md"), "Fixture user rule.");
	writeFileSync(join(alpha, "AGENTS.md"), "Fixture Alpha rule.");
	writeFileSync(join(alpha, "CLAUDE.md"), "Fixture fallback stays unchanged.");
	writeFileSync(join(beta, "AGENTS.md"), "Fixture Beta rule.");
	const a = createSession({ cwd: alpha, homeDir: home, interactive: true });
	const b = createSession({ cwd: beta, homeDir: home, interactive: true, overrides: { project_instructions: false } });
	const scratch = createSession({ cwd: null, homeDir: home, interactive: true });
	writeFileSync(editor, [
		'const assert = require("node:assert/strict");',
		'const fs = require("node:fs");',
		'const path = require("node:path");',
		'const copy = process.argv[2];',
		'assert.equal(path.basename(copy), "AGENTS.md");',
		'assert.equal(fs.statSync(copy).mode & 0o077, 0);',
		'assert.equal(fs.statSync(path.dirname(copy)).mode & 0o077, 0);',
		'assert(!process.cwd().endsWith("/workspace"));',
		'assert(!fs.realpathSync(copy).includes("/workspace/"));',
		'console.log("Draft copy " + copy);',
		'require("node:readline").createInterface({ input: process.stdin }).once("line", (line) => {',
		'  fs.writeFileSync(copy, line);',
		'  process.exit(0);',
		'});',
	].join("\n"));
	const live = terminal(t, ["--resume", a.id], beta, home, {
		VISUAL: `"${process.execPath}" "${editor}"`,
	});
	await live.see("\x1b[?2004h");
	const list = live.output().length;
	live.send("/instr\t\r");
	await live.see(join(home, "AGENTS.md"), list);
	await live.see(join(alpha, "AGENTS.md"), list);
	await live.see(join(alpha, "CLAUDE.md"), list);
	assert.equal(provider.count(), 0);

	const opening = live.output().length;
	live.send("/instructions edit\r");
	await live.see("Draft copy ", opening);
	live.send("Updated project rule.\r");
	const alphaFile = join(alpha, "AGENTS.md");
	await until(() => readFileSync(alphaFile, "utf8").includes("Updated project rule."), () => live.output().slice(opening));
	assert.equal(readFileSync(join(alpha, "CLAUDE.md"), "utf8"), "Fixture fallback stays unchanged.");
	assert.equal(readFileSync(join(home, "AGENTS.md"), "utf8"), "Fixture user rule.");
	assert.equal(provider.count(), 0);

	const conflicting = live.output().length;
	live.send("/instructions edit\r");
	await live.see("Draft copy ", conflicting);
	const tempLine = live.output().slice(conflicting).match(/Draft copy (.+)\r?\n/);
	assert.ok(tempLine?.[1]);
	const draftPath = tempLine[1].trim();
	writeFileSync(alphaFile, "An external writer changed this rule.");
	live.send("Preserve this editor draft.\r");
	await live.see(draftPath, conflicting + live.output().slice(conflicting).indexOf(draftPath) + draftPath.length);
	assert.equal(readFileSync(alphaFile, "utf8"), "An external writer changed this rule.");
	assert.match(readFileSync(draftPath, "utf8"), /Preserve this editor draft/);
	t.after(() => rmSync(dirname(draftPath), { recursive: true, force: true }));

	live.send("First actual message.\r");
	const first = await provider.request(0);
	const history = JSON.stringify(first.body["input"]);
	assert.match(history, /external writer changed this rule/);
	assert.doesNotMatch(history, /Preserve this editor draft/);
	reply(first.response, "Instruction fixture acknowledged.");
	await live.see("Instruction fixture acknowledged.");
	const existing = live.output().length;
	live.send("/instructions\r");
	await live.see("current disk eligibility only", existing);
	assert.equal(provider.count(), 1);
	live.send(`/resume ${b.id}\r`);
	await live.see(`Resumed ${b.id}`);
	const disabled = live.output().length;
	live.send("/instructions\r");
	await live.see("Project instructions policy: disabled", disabled);
	await live.see(join(beta, "AGENTS.md"), disabled);
	assert.doesNotMatch(live.output().slice(disabled), /Fixture Alpha|Fixture Beta/);
	live.send("Use the chosen session policy.\r");
	const second = await provider.request(1);
	assert.doesNotMatch(JSON.stringify(second.body["input"]), /Fixture Beta rule/);
	reply(second.response, "Disabled fixture acknowledged.");
	await live.see("Disabled fixture acknowledged.");
	live.send(`/resume ${scratch.id}\r`);
	await live.see(`Resumed ${scratch.id}`);
	const scratchEdit = live.output().length;
	live.send("/instructions edit\r/help\r");
	await live.see("/context", scratchEdit);
	assert.doesNotMatch(live.output().slice(scratchEdit), /Draft copy/);
	assert.equal(existsSync(join(scratch.cwd, "AGENTS.md")), false);
	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 2);
});

test("terminal workspace resolution accepts one saved directory and rejects conflicting physical roots", {
	skip: process.platform === "win32" && "This fixture uses a POSIX directory symlink",
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-terminal-legacy-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const workspace = join(root, "workspace");
	const other = join(root, "other");
	const alias = join(root, "alias");
	mkdirSync(workspace);
	mkdirSync(other);
	symlinkSync(workspace, alias, "dir");
	writeFileSync(join(workspace, "local.txt"), "File inside the live workspace.");
	const created = createSession({ cwd: workspace, homeDir: home, interactive: true });
	const session = FreehandSession.open({ sessionDir: created.dir, cwd: other, homeDir: home, hooks: false });
	const metaPath = join(created.dir, "session.json");
	const meta: unknown = JSON.parse(readFileSync(metaPath, "utf8"));
	assert.ok(isJsonObject(meta));
	const { cwd: _savedCwd, ...noMetaCwd } = meta;
	const { workdir: _savedWorkdir, ...noConfigWorkdir } = readSessionConfig(created.dir);
	const writeCwd = (cwd: JsonValue | undefined) => {
		writeFileSync(metaPath, JSON.stringify(cwd === undefined ? noMetaCwd : { ...noMetaCwd, cwd }));
	};
	const writeWorkdir = (workdir: JsonValue | undefined) => {
		writeSessionConfig(created.dir, workdir === undefined ? noConfigWorkdir : { ...noConfigWorkdir, workdir });
	};
	const list = () => listWorkspaceDirectory(resolveSessionWorkspace(session).cwd, "");
	const expected = [{ kind: "file", path: "local.txt" }];

	writeCwd(alias);
	writeWorkdir(undefined);
	assert.deepEqual((await list()).entries, expected);
	writeCwd(undefined);
	writeWorkdir(alias);
	assert.deepEqual((await list()).entries, expected);
	writeCwd(workspace);
	assert.deepEqual((await list()).entries, expected);

	writeCwd("relative/path");
	assert.throws(() => resolveSessionWorkspace(session));
	writeCwd(workspace);
	writeWorkdir(null);
	assert.throws(() => resolveSessionWorkspace(session));
	writeWorkdir(other);
	assert.throws(() => resolveSessionWorkspace(session));
	writeCwd(undefined);
	assert.throws(() => resolveSessionWorkspace(session));
	writeWorkdir(undefined);
	assert.throws(() => resolveSessionWorkspace(session));
});
