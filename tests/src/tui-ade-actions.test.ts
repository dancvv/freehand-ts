import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { createSession, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const pythonAvailable = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;
const ptyHarness = [
	"import errno, fcntl, os, pty, select, signal, struct, sys, termios",
	"pid, master = pty.fork()",
	"if pid == 0:",
	"    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))",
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
	for (let attempt = 0; attempt < 300; attempt++) {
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
		if (child.exitCode === null) {
			child.kill("SIGTERM");
			await Promise.race([
				done,
				wait(2000).then(() => {
					if (child.exitCode === null) child.kill("SIGKILL");
				}),
			]);
		}
		await Promise.race([done, wait(1000)]);
	});
	return {
		send: (keys: string) => child.stdin.write(keys),
		see: (text: string, from = 0) =>
			until(
				() => output.includes(text, from),
				() => `Missing terminal output ${JSON.stringify(text)} in ${JSON.stringify(output.slice(Math.max(from, output.length - 4000)))}`,
			),
		output: () => output,
		done,
	};
}

function event(res: ServerResponse, message: JsonObject): void {
	res.write("data: " + JSON.stringify(message) + "\n\n");
}

function reply(res: ServerResponse, textOrCall: string | JsonObject): void {
	const item =
		typeof textOrCall === "string"
			? ({ type: "message", role: "assistant", content: [{ type: "output_text", text: textOrCall }] } satisfies JsonObject)
			: textOrCall;
	event(res, {
		type: "response.completed",
		response: {
			status: "completed",
			model: "gpt-6.1-sol",
			output: [item],
			usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 15, cost_usd: 0.002 },
		},
	});
	res.end();
}

function bash(res: ServerResponse, id: string, command: string, timeout = 10, description?: string): void {
	const args: Record<string, unknown> = { command, timeout_s: timeout };
	if (description !== undefined) args["description"] = description;
	reply(res, { type: "function_call", call_id: id, name: "bash", arguments: JSON.stringify(args) });
}

async function mockProvider(t: TestContext) {
	const requests: Array<{ body: JsonObject; response: ServerResponse }> = [];
	const server = createServer((req, response) => {
		if (req.method === "GET") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ data: [] }));
			return;
		}
		let raw = "";
		req.setEncoding("utf8").on("data", (part: string) => { raw += part; });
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
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "TUI Session" }] }],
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
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}/v1`,
		count: () => requests.length,
		request: async (index: number) => {
			await until(() => index < requests.length, () => `Mock did not receive request ${index} (count=${requests.length})`);
			const call = requests[index];
			assert.ok(call);
			return call;
		},
	};
}

function lastUserText(body: JsonObject): string {
	const input = body["input"];
	assert.ok(Array.isArray(input));
	for (let i = input.length - 1; i >= 0; i -= 1) {
		const item = input[i];
		if (!isJsonObject(item) || item["role"] !== "user") continue;
		const content = item["content"];
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			const texts = content
				.filter((part): part is JsonObject => isJsonObject(part) && typeof part["text"] === "string")
				.map((part) => String(part["text"]));
			if (texts.length > 0) return texts.join("\n");
		}
	}
	return "";
}

function toolNames(body: JsonObject): string[] {
	const tools = body["tools"];
	assert.ok(Array.isArray(tools));
	return tools.map((tool) => (isJsonObject(tool) && typeof tool["name"] === "string" ? tool["name"] : ""));
}

test("Ctrl+O toggles full tool output (commands, status, output) and /files keeps keyboard browser", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-ctrlo-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(join(cwd, "src", "sample.ts"), "export const sampleValue = 42;\n");
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");
	assert.match(live.output(), /FreeHandTS/);

	// Turn 1: run two Bash calls — one multiline passing with 20 lines, one failing with exit 7.
	const turn1Start = live.output().length;
	live.send("Run build checks\r");
	const req0 = await provider.request(0);
	assert.deepEqual(toolNames(req0.body), ["bash"]);
	bash(
		req0.response,
		"bash_multi",
		"printf 'first-cmd-line\\n'\nfor i in $(seq -w 1 20); do printf 'out-line-%s\\n' \"$i\"; done",
		10,
		"Print twenty output lines",
	);
	const req1 = await provider.request(1);
	await live.see("Ctrl+O for full output", turn1Start);
	assert.doesNotMatch(live.output().slice(turn1Start), /out-line-01/);
	assert.match(live.output().slice(turn1Start), /out-line-20/);
	bash(req1.response, "bash_fail", "printf 'fail-top\\n'; seq 1 12; exit 7", 10, "Check exit status");
	const req2 = await provider.request(2);
	reply(req2.response, "Checks finished.");
	await live.see("Checks finished.", turn1Start);
	assert.equal(provider.count(), 3);

	// Keep an unsent draft in the prompt and toggle Ctrl+O to expand historical tool outputs.
	live.send("draft stays intact");
	await live.see("draft stays intact");
	const expandStart = live.output().length;
	live.send("\x0f");
	await live.see("Tool output: expanded (full)", expandStart);
	await live.see("Print twenty output lines", expandStart);
	await live.see("out-line-01", expandStart);
	await live.see("out-line-20", expandStart);
	await live.see("fail-top", expandStart);
	await live.see("[exit 7,", expandStart);
	assert.doesNotMatch(live.output().slice(expandStart), /Files ·/);
	assert.equal(provider.count(), 3);

	// Submit the preserved draft while expanded; new Bash call renders full output immediately.
	const turn2Start = live.output().length;
	live.send("\r");
	const req3 = await provider.request(3);
	assert.equal(lastUserText(req3.body), "draft stays intact");
	bash(req3.response, "bash_expanded", "for i in $(seq -w 1 14); do printf 'exp-line-%s\\n' \"$i\"; done", 10);
	const req4 = await provider.request(4);
	await live.see("exp-line-01", turn2Start);
	await live.see("exp-line-14", turn2Start);
	assert.doesNotMatch(live.output().slice(turn2Start), /earlier lines/);
	reply(req4.response, "Expanded run complete.");
	await live.see("Expanded run complete.", turn2Start);

	// Toggle Ctrl+O again to collapse back to compact view.
	const collapseStart = live.output().length;
	live.send("\x0f");
	await live.see("Tool output: collapsed (compact)", collapseStart);
	await live.see("(collapsed)", collapseStart);
	assert.equal(provider.count(), 5);

	// Subsequent Bash call collapses again.
	const turn3Start = live.output().length;
	live.send("Run collapsed check\r");
	const req5 = await provider.request(5);
	bash(req5.response, "bash_collapsed", "for i in $(seq -w 1 14); do printf 'col-line-%s\\n' \"$i\"; done", 10);
	const req6 = await provider.request(6);
	await live.see("earlier lines · Ctrl+O for full output", turn3Start);
	assert.doesNotMatch(live.output().slice(turn3Start), /col-line-01/);
	reply(req6.response, "Collapsed run complete.");
	await live.see("Collapsed run complete.", turn3Start);

	// Verify /files still works with its keyboard behavior (arrows, Enter preview, Tab insert, Esc cancel) and zero requests.
	const filesStart = live.output().length;
	live.send("/files\r");
	await live.see(`Files · ${cwd}`, filesStart);
	await live.see("src/", filesStart);
	live.send("\r");
	await live.see("Directory: src/", filesStart);
	live.send("\r");
	await live.see("Preview [text]: src/sample.ts", filesStart);
	await live.see("sampleValue = 42", filesStart);
	live.send("\t");
	await live.see("Inserted path into draft (not sent): src/sample.ts", filesStart);
	assert.equal(provider.count(), 7);
	const cancelFilesStart = live.output().length;
	live.send("\x15/files\r");
	await live.see("Actions:", cancelFilesStart);
	const afterEscFiles = live.output().length;
	live.send("\x1b");
	await live.see("› ", afterEscFiles);
	assert.equal(provider.count(), 7);

	live.send("/quit\r");
	assert.equal(await live.done, 0);

	// Resumed session: Ctrl+O expands prior Bash executions from journal.jsonl with zero provider requests.
	const resumed = terminal(t, ["--resume", created.id], cwd, home);
	await resumed.see("\x1b[?2004h");
	const resumeExpand = resumed.output().length;
	resumed.send("\x0f");
	await resumed.see("Tool output: expanded (full)", resumeExpand);
	await resumed.see("out-line-01", resumeExpand);
	await resumed.see("[exit 7,", resumeExpand);
	assert.equal(provider.count(), 7);
	resumed.send("/quit\r");
	assert.equal(await resumed.done, 0);
});

test("keyboard-only quotation (Alt+Q and /quote) selects reply/question ranges, previews, preserves draft on cancel, and sends plain text", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-quote-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=";
	writeFileSync(join(cwd, "diagram.png"), Buffer.from(png, "base64"));
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	// Turn 1: normal unquoted message stays untouched.
	live.send("First normal question about layout.\r");
	const req0 = await provider.request(0);
	assert.match(lastUserText(req0.body), /First normal question about layout\.$/);
	assert.deepEqual(toolNames(req0.body), ["bash"]);
	reply(
		req0.response,
		[
			"Opening summary line.",
			"核心原因：这里包含中文标点（第一行），参考 diagram.png。",
			"第二行建议：保留原草稿再发送！",
			"Closing note.",
		].join("\n"),
	);
	await live.see("Closing note.");
	assert.equal(provider.count(), 1);

	// Type a partial draft, browse via Alt+Q, then cancel with Esc -> original draft preserved, zero requests.
	live.send("请问这两行能否简化？");
	await live.see("请问这两行能否简化？");
	const browseCancelStart = live.output().length;
	live.send("\x1bq");
	await live.see(`Quote · session ${created.id}`, browseCancelStart);
	await live.see("[Question]", browseCancelStart);
	await live.see("[Reply]", browseCancelStart);
	live.send("\r");
	await live.see("L2: 核心原因：这里包含中文标点（第一行），参考 diagram.png。", browseCancelStart);
	const afterEsc = live.output().length;
	live.send("\x1b");
	await live.see("请问这两行能否简化？", afterEsc);
	assert.equal(provider.count(), 1);

	// Open Alt+Q again, select reply lines 2-3, inspect preview, confirm insert into original draft, then send.
	const quoteReplyStart = live.output().length;
	live.send("\x1bq");
	await live.see(`Quote · session ${created.id}`, quoteReplyStart);
	live.send("\r");
	await live.see("L3: 第二行建议：保留原草稿再发送！", quoteReplyStart);
	const previewStart = live.output().length;
	live.send("2-3\r");
	await live.see("Quote preview", previewStart);
	await live.see("> Quoted reply:", previewStart);
	await live.see("> 核心原因：这里包含中文标点（第一行），参考 diagram.png。", previewStart);
	await live.see("> 第二行建议：保留原草稿再发送！", previewStart);
	assert.equal(provider.count(), 1);
	live.send("\r");
	await live.see("Inserted quote into draft (not sent):", previewStart);
	assert.equal(provider.count(), 1);
	live.send("\r");

	const req1 = await provider.request(1);
	assert.deepEqual(toolNames(req1.body), ["bash"]);
	const expectedQuotedReply = [
		"> Quoted reply:",
		"> 核心原因：这里包含中文标点（第一行），参考 diagram.png。",
		"> 第二行建议：保留原草稿再发送！",
		"",
		"请问这两行能否简化？",
	].join("\n");
	assert.equal(lastUserText(req1.body), expectedQuotedReply);
	assert.doesNotMatch(JSON.stringify(req1.body["input"]), /input_image|data:image\/png/);
	reply(req1.response, "Quoted reply answered.");
	await live.see("Quoted reply answered.");

	// Quote a past question using /quote + arrow navigation + text-range match (/start..end).
	const quoteQuestionStart = live.output().length;
	live.send("/quote\r");
	await live.see(`Quote · session ${created.id}`, quoteQuestionStart);
	live.send("1\r");
	await live.see("L1: First normal question about layout.", quoteQuestionStart);
	const textPreviewStart = live.output().length;
	live.send("/normal question..layout\r");
	await live.see("Quote preview", textPreviewStart);
	await live.see("> Quoted question:", textPreviewStart);
	await live.see("> normal question about layout", textPreviewStart);
	assert.equal(provider.count(), 2);
	live.send("\t");
	await live.see("Inserted quote into draft (not sent):", textPreviewStart);
	live.send("Clarify this question.");
	await live.see("Clarify this question.", textPreviewStart);
	assert.equal(provider.count(), 2);
	live.send("\r");

	const req2 = await provider.request(2);
	assert.deepEqual(toolNames(req2.body), ["bash"]);
	assert.equal(
		lastUserText(req2.body),
		"> Quoted question:\n> normal question about layout\n\nClarify this question.",
	);
	reply(req2.response, "Quoted question answered.");
	await live.see("Quoted question answered.");

	// Also verify arrow-key s/e range selection on a multiline reply.
	const seStart = live.output().length;
	live.send("/quote 2\r");
	await live.see("L1: Opening summary line.", seStart);
	live.send("s\r");
	await live.see("Range start marked at L1", seStart);
	live.send("\x1b[Be\r");
	await live.see("> Opening summary line.", seStart);
	await live.see("> 核心原因：这里包含中文标点（第一行），参考 diagram.png。", seStart);
	const afterSeEsc = live.output().length;
	live.send("\x1b");
	await live.see("› ", afterSeEsc);
	assert.equal(provider.count(), 3);

	// Final normal FreeHandTS message remains untouched.
	live.send("Plain follow-up without quote.\r");
	const req3 = await provider.request(3);
	assert.equal(lastUserText(req3.body), "Plain follow-up without quote.");
	assert.deepEqual(toolNames(req3.body), ["bash"]);
	reply(req3.response, "Plain follow-up done.");
	await live.see("Plain follow-up done.");

	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 4);
});

test("session switch (/resume and /new) preserves strict attribution for quotation and Ctrl+O tool output", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-attr-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=";
	writeFileSync(join(cwd, "diagram.png"), Buffer.from(png, "base64"));
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);

	// Seed Session A and Session B via real SDK turns (with Bash tool calls + answers).
	const aCreated = createSession({ cwd, homeDir: home, interactive: true });
	const aSdk = FreehandSession.open({ sessionDir: aCreated.dir, cwd, homeDir: home, interactive: true });
	const aTurn = aSdk.submit("Alpha question");
	bash((await provider.request(0)).response, "alpha_bash", "for i in $(seq -w 1 12); do printf 'alpha-out-%s\\n' \"$i\"; done", 10);
	reply((await provider.request(1)).response, "Alpha reply line one.\nAlpha reply line two.");
	await aTurn;

	const bCreated = createSession({ cwd, homeDir: home, interactive: true });
	const bSdk = FreehandSession.open({ sessionDir: bCreated.dir, cwd, homeDir: home, interactive: true });
	const bTurn = bSdk.submit("Beta question");
	bash((await provider.request(2)).response, "beta_bash", "for i in $(seq -w 1 12); do printf 'beta-out-%s\\n' \"$i\"; done", 10);
	reply((await provider.request(3)).response, "Beta reply line one.\nBeta reply line two.");
	await bTurn;
	assert.equal(provider.count(), 4);

	const live = terminal(t, ["--resume", aCreated.id], cwd, home);
	await live.see("\x1b[?2004h");

	// Session A attribution for /quote and Ctrl+O.
	const aQuote = live.output().length;
	live.send("/quote\r");
	await live.see(`Quote · session ${aCreated.id}`, aQuote);
	await live.see("Alpha reply line one.", aQuote);
	assert.doesNotMatch(live.output().slice(aQuote), /Beta reply|Beta question/);
	const aQuoteEsc = live.output().length;
	live.send("\x1b");
	await live.see("› ", aQuoteEsc);

	const aTools = live.output().length;
	live.send("\x0f");
	await live.see(`session ${aCreated.id}`, aTools);
	await live.see("alpha-out-01", aTools);
	assert.doesNotMatch(live.output().slice(aTools), /beta-out-01/);
	const aCollapse = live.output().length;
	live.send("\x0f");
	await live.see("Tool output: collapsed", aCollapse);

	// Switch to Session B -> /quote and Ctrl+O show ONLY Session B.
	live.send(`/resume ${bCreated.id}\r`);
	await live.see(`Resumed ${bCreated.id}`);
	const bQuote = live.output().length;
	live.send("/quote\r");
	await live.see(`Quote · session ${bCreated.id}`, bQuote);
	await live.see("Beta reply line one.", bQuote);
	assert.doesNotMatch(live.output().slice(bQuote), /Alpha reply|Alpha question/);
	const bQuoteEsc = live.output().length;
	live.send("\x1b");
	await live.see("› ", bQuoteEsc);

	const bTools = live.output().length;
	live.send("\x0f");
	await live.see(`session ${bCreated.id}`, bTools);
	await live.see("beta-out-01", bTools);
	assert.doesNotMatch(live.output().slice(bTools), /alpha-out-01/);
	const bCollapse = live.output().length;
	live.send("\x0f");
	await live.see("Tool output: collapsed", bCollapse);

	// Switch to /new -> neither Alpha nor Beta messages or tool outputs leak.
	const newStart = live.output().length;
	live.send("/new\r");
	await live.see("Started new session", newStart);
	const newQuote = live.output().length;
	live.send("/quote\r");
	await live.see("No past questions or answers in session", newQuote);
	assert.doesNotMatch(live.output().slice(newQuote), /Alpha|Beta/);
	const newTools = live.output().length;
	live.send("\x0f");
	await live.see("(no tool calls in this session yet)", newTools);
	assert.doesNotMatch(live.output().slice(newTools), /alpha-out|beta-out/);

	// Switch back to Session A -> Session A attribution restored.
	live.send(`/resume ${aCreated.id}\r`);
	await live.see(`Resumed ${aCreated.id}`);
	const backQuote = live.output().length;
	live.send("/quote\r");
	await live.see(`Quote · session ${aCreated.id}`, backQuote);
	await live.see("Alpha reply line one.", backQuote);
	const backEsc = live.output().length;
	live.send("\x1b");
	await live.see("› ", backEsc);

	// Zero provider requests during all browsing, switching, and Ctrl+O toggles.
	assert.equal(provider.count(), 4);
	live.send("/quit\r");
	assert.equal(await live.done, 0);
});

test("running Enter steers current turn, /queue lists & targets next turn, /retract edits/drops before delivery, and stop preserves draft", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-queue-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=";
	writeFileSync(join(cwd, "diagram.png"), Buffer.from(png, "base64"));
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	// Start turn 1 and hold response so we can exercise steering, /queue, listing, retract/modify, and drop.
	const runStart = live.output().length;
	live.send("Start long turn\r");
	const req0 = await provider.request(0);
	await live.see("Waiting for gpt-6.1-sol", runStart);
	await live.see("esc to interrupt", runStart);
	await live.see("Enter adds to this turn · Ctrl+Enter queues next turn", runStart);
	const busyIdleQueueOut = live.output().slice(runStart);
	assert.doesNotMatch(busyIdleQueueOut, /0 pending/);
	assert.doesNotMatch(busyIdleQueueOut, /\(turn \d+\)/);
	assert.doesNotMatch(busyIdleQueueOut, new RegExp(`session ${created.id}`));

	// Enter while running targets current turn (steer / next step).
	live.send("steer-step-item\r");
	await live.see(`[current turn · ${created.id}] Queued: steer-step-item`, runStart);

	// Explicit /queue targets next turn with clear index and session attribution.
	live.send("/queue next-turn-one\r");
	await live.see(`[next turn #1 · ${created.id}] Queued for next turn: next-turn-one`, runStart);
	live.send("/queue next-turn-drop\r");
	await live.see(`[next turn #2 · ${created.id}] Queued for next turn: next-turn-drop`, runStart);

	// /queue with no args lists all pending entries with target and waiting state, zero extra requests.
	const listStart = live.output().length;
	live.send("/queue\r");
	await live.see(`Pending queue (session ${created.id}):`, listStart);
	await live.see("1. [This turn] steer-step-item", listStart);
	await live.see("2. [Next turn #1] next-turn-one", listStart);
	await live.see("3. [Next turn #2] next-turn-drop", listStart);
	assert.equal(provider.count(), 1);

	// Drop #3 before delivery.
	const dropStart = live.output().length;
	live.send("/retract drop 3\r");
	await live.see("Retracted next-turn message #3 before delivery: next-turn-drop", dropStart);

	// Take back #2 for modification and re-queue for next turn via Ctrl+Enter.
	const editStart = live.output().length;
	live.send("/retract 2\r");
	await live.see("Next turn taken back.", editStart);
	live.send(" modified\x1b[13;5u");
	await live.see("Queued for next turn: next-turn-one modified", editStart);
	assert.equal(provider.count(), 1);

	// Runtime runs a Bash tool -> steer-step-item is delivered on the next model step (NOT next-turn-one modified).
	bash(req0.response, "step_bash", "printf 'step-ok'", 5);
	const req1 = await provider.request(1);
	const stepBody = JSON.stringify(req1.body["input"]);
	assert.match(stepBody, /steer-step-item/);
	assert.doesNotMatch(stepBody, /next-turn-one|next-turn-drop/);
	await live.see("Sent to the model: steer-step-item", runStart);

	// Complete Turn 1 -> Turn 2 starts automatically with the modified next-turn message, and dropped item never sends.
	reply(req1.response, "Turn one finished.");
	const req2 = await provider.request(2);
	assert.equal(lastUserText(req2.body), "next-turn-one modified");
	assert.doesNotMatch(JSON.stringify(req2.body["input"]), /next-turn-drop/);

	// While Turn 2 is running, queue an unsent turn AND hold an active draft in the composer, then stop via Ctrl+C.
	const stopStart = live.output().length;
	live.send("/queue recover-after-stop\r");
	await live.see("Queued for next turn: recover-after-stop", stopStart);
	live.send("keep-my-live-draft");
	await live.see("keep-my-live-draft", stopStart);
	live.send("\x03");
	await live.see("Queued messages were left unsent.", stopStart);
	assert.equal(provider.count(), 3);

	// Pressing Enter sends the preserved live draft (it was not overwritten by the unsent queued message).
	live.send("\r");
	const req3 = await provider.request(3);
	assert.equal(lastUserText(req3.body), "keep-my-live-draft");
	reply(req3.response, "Live draft delivered.");
	await live.see("Live draft delivered.");

	// Pressing ↑ on empty input retrieves the unsent queued draft cleanly.
	live.send("\x1b[A\r");
	const req4 = await provider.request(4);
	assert.equal(lastUserText(req4.body), "recover-after-stop");
	reply(req4.response, "Recovered turn delivered.");
	await live.see("Recovered turn delivered.");

	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 5);
});

test("Refactored TUI renders Braille banner, live slash menu, shortcut sheet, theme switch, fuzzy command, and Alt+P model picker", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-modern-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host", model: "gpt-6.1-sol" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");
	await live.see("FreeHandTS");
	await live.see("Give the model a freehand!");
	await live.see("───");

	const slashStart = live.output().length;
	live.send("/mod");
	await live.see("/model", slashStart);
	live.send("\x15");
	await live.see("? shortcuts", live.output().length - 200);

	const sheetStart = live.output().length;
	live.send("?");
	await live.see("Press ? or Esc to close shortcuts", sheetStart);
	await live.see("alt+p", sheetStart);
	live.send("?");

	const themeStart = live.output().length;
	live.send("/theme light\r");
	await live.see("Theme set to light", themeStart);
	live.send("/theme dark\r");
	await live.see("Theme set to dark", themeStart);

	const fuzzyStart = live.output().length;
	live.send("/modl\r");
	await live.see("Did you mean /model?", fuzzyStart);
	live.send("\x15");

	const pickerStart = live.output().length;
	live.send("\x1bp");
	await live.see("Switch model", pickerStart);
	live.send("gpt-5.4\r");
	await live.see("Switched model to gpt-5.4", pickerStart);

	const turnStart = live.output().length;
	live.send("Explain markdown rendering\r");
	const req0 = await provider.request(0);
	assert.equal(req0.body["model"], "gpt-5.4");
	assert.deepEqual(toolNames(req0.body), ["bash"]);
	reply(req0.response, "## Heading\n\n```ts\nconst answer = 42;\n```\n\nDone.");
	await live.see("Worked for ", turnStart);
	const strippedReply = live.output().slice(turnStart).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
	assert.match(strippedReply, /Heading/);
	assert.match(strippedReply, /const answer = 42;/);
	assert.match(strippedReply, /Done\./);

	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 1);
});

test("TUI strips late OSC 11 replies without leaking into input and shares Desktop connection profiles", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-osc-sync-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({
		model: "gpt-6.1-sol",
		provider: "openai-responses",
		api_base: provider.url,
		auth: "none",
		sandbox: "host",
		active_connection: "conn-openai",
		connections: {
			"conn-openai": {
				name: "Local OpenAI",
				config: { model: "gpt-6.1-sol", provider: "openai-responses", api_base: provider.url, auth: "none" },
			},
			"conn-custom": {
				name: "Shared Custom",
				config: { model: "gpt-5.4", provider: "openai-responses", api_base: provider.url, auth: "none" },
			},
		},
	}, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	live.send("\x1b]11;rgb:1d1d/2020/2222\x1b\\");
	live.send("\x1b]11;rgb:ffff/");
	live.send("ffff/ffff\x07");
	live.send("clean message\r");
	const req0 = await provider.request(0);
	const firstPrompt = lastUserText(req0.body);
	assert.match(firstPrompt, /\n\nclean message$/);
	assert.doesNotMatch(firstPrompt, /11;rgb|ffff/);
	reply(req0.response, "Clean reply.");
	await live.see("Clean reply.");

	const pickStart = live.output().length;
	live.send("\x1bp");
	await live.see("Shared Custom", pickStart);
	live.send("Shared Custom\r");
	await live.see("Switched model to gpt-5.4", pickStart);

	live.send("after shared profile switch\r");
	const req1 = await provider.request(1);
	assert.equal(req1.body["model"], "gpt-5.4");
	reply(req1.response, "Switched ok.");
	await live.see("Switched ok.");

	live.send("/quit\r");
	assert.equal(await live.done, 0);
	const savedConfig = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
	assert.equal(savedConfig.active_connection, "conn-custom");
	assert.equal(savedConfig.model, "gpt-5.4");
});

test("TUI handles unbracketed multi-line paste-burst collapse, /tools verbosity, interactive /copy picker, and /rewind backtrack", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-p0-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host", model: "gpt-6.1-sol" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	const pastedLines = Array.from({ length: 14 }, (_, idx) => `pasted-line-${idx + 1}`).join("\r");
	const pasteStart = live.output().length;
	live.send(pastedLines);
	await live.see("[Pasted text #1 · 14 lines]", pasteStart);
	assert.equal(provider.count(), 0);
	live.send("\r");
	const req0 = await provider.request(0);
	const sent0 = lastUserText(req0.body);
	assert.match(sent0, /pasted-line-1\npasted-line-2[\s\S]*pasted-line-14/);
	reply(req0.response, "Summary reply.\n\n```ts\nconst pastedOk = true;\n```");
	await live.see("Worked for ", pasteStart);

	const toolsStart = live.output().length;
	live.send("/tools hide_successful\r");
	await live.see("Tool visibility set to hide_successful", toolsStart);
	const cfgAfterTools = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
	assert.equal(cfgAfterTools.tool_visibility, "hide_successful");

	const copyStart = live.output().length;
	live.send("/copy\r");
	await live.see("Copy reply or code block to clipboard", copyStart);
	await live.see("[ts] const pastedOk = true;", copyStart);
	const afterCopyEsc = live.output().length;
	live.send("\x1b");
	await live.see("Ask anything", afterCopyEsc);

	const rewindStart = live.output().length;
	live.send("/rewind\r");
	await live.see("Backtrack or fork from a turn", rewindStart);
	live.send("\r");
	await live.see("Rewind conversation only", rewindStart);
	live.send("\x1b[B\r");
	await live.see("Rewound conversation to turn #1", rewindStart);

	live.send("\x15/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 1);
});

test("TUI bare / shows 8 core commands first, /settings updates preferences, and Alt+Up edits pending in place with draft stash", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-ux-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host", model: "gpt-6.1-sol" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	// 1. Bare `/` displays the exact 8 shared core commands first.
	const slashStart = live.output().length;
	live.send("/");
	await live.see("/settings", slashStart);
	const menuSlice = live.output().slice(slashStart);
	const coreOrder = ["/new", "/resume", "/model", "/diff", "/files", "/rewind", "/tools", "/settings"];
	let prevPos = -1;
	for (const cmd of coreOrder) {
		const pos = menuSlice.indexOf(cmd);
		assert.ok(pos > prevPos, `Expected ${cmd} in bare / menu in exact core order`);
		prevPos = pos;
	}
	live.send("\x1b\x15");

	// 2. /settings opens settings picker cleanly and Esc returns to prompt.
	const settingsStart = live.output().length;
	live.send("/settings\r");
	await live.see("Settings", settingsStart);
	await live.see("Tool calls", settingsStart);
	await live.see("Theme", settingsStart);
	const afterSettingsEsc = live.output().length;
	live.send("\x1b");
	await live.see("Ask anything", afterSettingsEsc);

	// 3. Alt+Up edits pending message in place by ID while stashing current draft; Esc restores draft; Enter updates in place.
	const runStart = live.output().length;
	live.send("Hold turn for Alt+Up edit\r");
	const req0 = await provider.request(0);
	await live.see("Enter adds to this turn", runStart);

	live.send("/queue first queued item\r");
	await live.see("Queued for next turn: first queued item", runStart);
	live.send("my stashed draft");
	await live.see("my stashed draft", runStart);

	// Alt+Up opens edit mode, Esc cancels and restores stashed draft without withdrawing item.
	const edit1Start = live.output().length;
	live.send("\x1b[1;3A");
	await live.see("Editing pending (Next turn)", edit1Start);
	live.send(" temp-cancel");
	live.send("\x1b");
	await live.see("Edit cancelled", edit1Start);
	await live.see("my stashed draft", edit1Start);

	// Alt+Up again, edit in place, Enter saves and restores stashed draft.
	const edit2Start = live.output().length;
	live.send("\x1b[1;3A");
	await live.see("Editing pending (Next turn)", edit2Start);
	live.send(" edited\r");
	await live.see("Updated next-turn message in place.", edit2Start);
	await live.see("my stashed draft", edit2Start);

	// Finish turn 1 -> Turn 2 automatically receives the updated next-turn message, and stashed draft stays untouched.
	reply(req0.response, "Turn 1 done.");
	const req1 = await provider.request(1);
	assert.equal(lastUserText(req1.body), "first queued item edited");
	reply(req1.response, "Turn 2 done.");
	await live.see("Turn 2 done.", edit2Start);

	// Stashed draft is still in the composer; sending it delivers "my stashed draft".
	live.send("\r");
	const req2 = await provider.request(2);
	assert.equal(lastUserText(req2.body), "my stashed draft");
	reply(req2.response, "Draft sent.");
	await live.see("Draft sent.", edit2Start);

	live.send("/quit\r");
	assert.equal(await live.done, 0);
	assert.equal(provider.count(), 3);
});

test("interactive TTY /diff opens changed-file picker, inspects single-file patch, and returns on Esc", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 30000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-diff-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	writeFileSync(join(cwd, "a.txt"), "before-a\n");
	const provider = await mockProvider(t);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	const turnStart = live.output().length;
	live.send("Edit two files\r");
	const req0 = await provider.request(0);
	bash(req0.response, "edit_two", "printf 'after-a\\n' > a.txt && printf 'brand-new-b\\n' > b.txt", 10, "Modify a.txt and add b.txt");
	const req1 = await provider.request(1);
	reply(req1.response, "Updated both files.");
	await live.see("Updated both files.", turnStart);
	assert.equal(provider.count(), 2);

	const diffStart = live.output().length;
	live.send("/diff\r");
	await live.see("Changed files (2)", diffStart);
	await live.see("a.txt", diffStart);
	await live.see("b.txt", diffStart);

	// Enter inspects the first changed file (a.txt) and re-opens the picker cleanly
	const inspectStart = live.output().length;
	live.send("\r");
	await live.see("after-a", inspectStart);
	await live.see("Changed files (2)", inspectStart);

	// Esc exits back to prompt with zero extra model requests
	const afterEsc = live.output().length;
	live.send("\x1b");
	await live.see("› ", afterEsc);
	assert.equal(provider.count(), 2);

	live.send("/quit\r");
	assert.equal(await live.done, 0);
});
