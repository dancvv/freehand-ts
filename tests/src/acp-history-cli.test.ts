import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Agent, isJsonObject, type JsonObject, type JsonValue } from "@freehandts/core";
import {
	createBashExecutor,
	createSession,
	discoverSkills,
	discoverSlashCommands,
	expandSlashCommand,
	exportSessionHtml,
	renderSessionMarkdownExport,
	sessionsForCwd,
	setFolderTrust,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { redactProxyDisplay, runCli } from "../../packages/cli/dist/cli.js";

const cliBin = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const pythonAvailable = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;

// Three distinct valid 1x1 PNG buffers so image attribution can be asserted byte-for-byte.
const PNG_ONE = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=",
	"base64",
);
const PNG_TWO = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
const PNG_THREE = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const GIF_FOUR = Buffer.from(
	"R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==",
	"base64",
);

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

function object(value: JsonValue | undefined): JsonObject {
	assert.ok(isJsonObject(value), JSON.stringify(value));
	return value;
}

function array(value: JsonValue | undefined): JsonObject[] {
	assert.ok(Array.isArray(value) && value.every(isJsonObject));
	return value;
}

function updateOf(frame: JsonObject): JsonObject | undefined {
	return frame.method === "session/update" ? object(object(frame.params).update) : undefined;
}

function makeTempRoot(t: TestContext, prefix: string): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

async function startResponsesMock(
	t: TestContext,
	handler: (body: JsonObject, reqIndex: number, res: ServerResponse) => void,
): Promise<{ readonly apiBase: string; readonly requests: JsonObject[] }> {
	const requests: JsonObject[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		if (req.url?.endsWith("/models")) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }));
			return;
		}
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.ok(isJsonObject(parsed));
		const idx = requests.length;
		requests.push(parsed);
		handler(parsed, idx, res);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { apiBase: `http://127.0.0.1:${address.port}/v1`, requests };
}

let mockResponseSeq = 0;

function sendSse(res: ServerResponse, output: readonly JsonObject[], model = "gpt-6.1-sol", textDelta?: string): void {
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	if (textDelta) {
		res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: textDelta })}\n\n`);
	}
	for (const item of output) {
		res.write(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`);
	}
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: `resp_mock_${++mockResponseSeq}`,
				model,
				status: "completed",
				output,
				usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
			},
		})}\n\n`,
	);
}

function startAcpProcess(t: TestContext, cwd: string, homeDir: string) {
	const child = spawn(process.execPath, [cliBin, "acp", "--sandbox", "host"], {
		cwd,
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			HOME: homeDir,
			FREEHANDTS_HOME: homeDir,
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			NO_PROXY: "127.0.0.1,localhost",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
	const frames: JsonObject[] = [];
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	lines.on("line", (line) => {
		const parsed: unknown = JSON.parse(line);
		assert.ok(isJsonObject(parsed) && parsed.jsonrpc === "2.0");
		frames.push(parsed);
	});
	const exit = once(child, "close");
	t.after(() => {
		if (child.exitCode === null) child.kill("SIGKILL");
	});
	let seq = 0;
	const write = (msg: JsonObject) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
	const wait = async (predicate: (frame: JsonObject) => boolean, from = 0) => {
		const deadline = performance.now() + 25_000;
		for (;;) {
			const found = frames.slice(from).find(predicate);
			if (found) return found;
			assert.ok(performance.now() < deadline && child.exitCode === null, `Timed out waiting for ACP frame: ${stderr}`);
			await delay(5);
		}
	};
	const send = (method: string, params: JsonObject = {}) => {
		const id = ++seq;
		write({ id, method, params });
		return { id, result: wait((frame) => frame.id === id) };
	};
	const request = (method: string, params: JsonObject = {}) => send(method, params).result;
	const notify = (method: string, params: JsonObject = {}) => write({ method, params });
	const stop = async () => {
		child.stdin.end();
		assert.deepEqual(await exit, [0, null], stderr);
	};
	return { frames, send, request, notify, wait, stop };
}

async function runCliSubprocess(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
	const child = spawn(process.execPath, [cliBin, ...args], {
		cwd,
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			NO_PROXY: "127.0.0.1,localhost",
			...env,
		},
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 20_000,
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
	child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
	const code = await new Promise<number | null>((resolvePromise, rejectPromise) => {
		child.once("error", rejectPromise);
		child.once("close", resolvePromise);
	});
	return { code, stdout, stderr };
}

test("ACP session/load replays actual user images, stored command outputs, rewind/branch state, and mixed Desktop/headless alignment", { timeout: 60_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-acp-replay-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	let callSeq = 0;
	const mock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const lastUserIdx = input.findLastIndex((item) => item.role === "user");
		const userJson = JSON.stringify(input[lastUserIdx]?.content ?? "");
		const hasToolOut = input.slice(lastUserIdx + 1).some((item) => item.type === "function_call_output");
		if (!hasToolOut && userJson.includes("TURN_ZERO")) {
			sendSse(res, [{
				type: "function_call",
				call_id: `call_r_${++callSeq}`,
				name: "bash",
				arguments: JSON.stringify({ command: "printf 'KEEP_OUTPUT_ALPHA\\n'" }),
			}]);
			return;
		}
		if (!hasToolOut && userJson.includes("HEADLESS_MIDDLE")) {
			sendSse(res, [{
				type: "function_call",
				call_id: `call_r_${++callSeq}`,
				name: "bash",
				arguments: JSON.stringify({ command: "printf 'HEADLESS_MIDDLE_OUTPUT\\n'" }),
			}]);
			return;
		}
		if (!hasToolOut && userJson.includes("REPLACEMENT_TURN")) {
			sendSse(res, [{
				type: "function_call",
				call_id: `call_r_${++callSeq}`,
				name: "bash",
				arguments: JSON.stringify({ command: "printf 'REPLACEMENT_OUTPUT_GAMMA\\n'" }),
			}]);
			return;
		}
		const replyText = userJson.includes("TURN_ZERO")
			? "Reply zero"
			: userJson.includes("HEADLESS_MIDDLE")
				? "Reply headless middle"
				: userJson.includes("ABANDONED_TURN")
					? "Reply abandoned"
					: "Reply replacement";
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }], "gpt-6.1-sol", replyText);
	});

	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: mock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);

	const session = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	// Turn 0 (Desktop/SDK): PNG_ONE + bash output KEEP_OUTPUT_ALPHA
	await session.submit("TURN_ZERO with first image", [{
		type: "input_image",
		image_url: `data:image/png;base64,${PNG_ONE.toString("base64")}`,
		detail: "auto",
	}]);

	// Turn 1 (unrecorded headless CLI resume): no messages.json record + bash output HEADLESS_MIDDLE_OUTPUT
	const headlessAgent = new Agent({
		sessionDir: session.sessionDir,
		homeDir: home,
		bashExecutor: createBashExecutor({ mode: "host", boundWorkdir: cwd, homeDir: home }),
		logToStderr: false,
		steerable: false,
	});
	headlessAgent.start();
	await headlessAgent.submit("HEADLESS_MIDDLE without record", [], false, { headless: true });

	// Turn 2 (Desktop/SDK): PNG_TWO (will be rewound!)
	const reopened = FreehandSession.open({ cwd, sessionDir: session.sessionDir, homeDir: home, sandbox: "host" });
	await reopened.submit("ABANDONED_TURN with second image", [{
		type: "input_image",
		image_url: `data:image/png;base64,${PNG_TWO.toString("base64")}`,
		detail: "auto",
	}]);

	// Rewind turn 2 (keep turns 0 and 1)
	await reopened.rewind(2, "conversation");

	// Turn 2' (replacement): PNG_THREE + bash output REPLACEMENT_OUTPUT_GAMMA
	await reopened.submit("REPLACEMENT_TURN with third image", [{
		type: "input_image",
		image_url: `data:image/png;base64,${PNG_THREE.toString("base64")}`,
		detail: "auto",
	}]);

	// Also branch after reply 0 (keep only turn 0)
	const branched = await reopened.branch(0);

	const acp = startAcpProcess(t, cwd, home);
	await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });

	// 1. Load main rewound+mixed session over ACP
	const mainStart = acp.frames.length;
	const loadMain = acp.send("session/load", { sessionId: basename(session.sessionDir), cwd, mcpServers: [] });
	await loadMain.result;
	const mainEnd = acp.frames.findIndex((f) => f.id === loadMain.id);
	const mainUpdates = acp.frames.slice(mainStart, mainEnd).map(updateOf).filter((u): u is JsonObject => u !== undefined);

	const userChunks = mainUpdates.filter((u) => u.sessionUpdate === "user_message_chunk").map((u) => object(u.content));
	const userTexts = userChunks.filter((c) => c.type === "text").map((c) => String(c.text));
	const userImages = userChunks.filter((c) => c.type === "image").map((c) => ({ mimeType: c.mimeType, data: c.data }));

	assert.ok(userTexts.some((txt) => txt.includes("TURN_ZERO")));
	assert.ok(userTexts.some((txt) => txt.includes("HEADLESS_MIDDLE")));
	assert.ok(userTexts.some((txt) => txt.includes("REPLACEMENT_TURN")));
	assert.equal(userTexts.some((txt) => txt.includes("ABANDONED_TURN")), false, "rewound user turn must not replay");
	assert.deepEqual(userImages, [
		{ mimeType: "image/png", data: PNG_ONE.toString("base64") },
		{ mimeType: "image/png", data: PNG_THREE.toString("base64") },
	], "must replay exact images for turn 0 and replacement turn 2', skipping headless middle and rewound PNG_TWO");

	// Verify stored bash command outputs are replayed (not just exit codes)
	const toolOutputs = mainUpdates
		.filter((u) => u.sessionUpdate === "tool_call_update")
		.map((u) => JSON.stringify(u));
	assert.ok(toolOutputs.some((s) => s.includes("KEEP_OUTPUT_ALPHA")), `missing KEEP_OUTPUT_ALPHA in ${toolOutputs.join("\n")}`);
	assert.ok(toolOutputs.some((s) => s.includes("HEADLESS_MIDDLE_OUTPUT")), `missing HEADLESS_MIDDLE_OUTPUT in ${toolOutputs.join("\n")}`);
	assert.ok(toolOutputs.some((s) => s.includes("REPLACEMENT_OUTPUT_GAMMA")), `missing REPLACEMENT_OUTPUT_GAMMA in ${toolOutputs.join("\n")}`);

	// 2. Load branched session over ACP
	const branchStart = acp.frames.length;
	const loadBranch = acp.send("session/load", { sessionId: branched.sessionId, cwd, mcpServers: [] });
	await loadBranch.result;
	const branchEnd = acp.frames.findIndex((f) => f.id === loadBranch.id);
	const branchUpdates = acp.frames.slice(branchStart, branchEnd).map(updateOf).filter((u): u is JsonObject => u !== undefined);
	const branchUserChunks = branchUpdates.filter((u) => u.sessionUpdate === "user_message_chunk").map((u) => object(u.content));
	const branchTexts = branchUserChunks.filter((c) => c.type === "text").map((c) => String(c.text));
	const branchImages = branchUserChunks.filter((c) => c.type === "image").map((c) => c.data);
	const branchToolOutputs = branchUpdates.filter((u) => u.sessionUpdate === "tool_call_update").map((u) => JSON.stringify(u));

	assert.equal(branchTexts.length, 1);
	assert.ok(branchTexts[0]?.includes("TURN_ZERO"));
	assert.deepEqual(branchImages, [PNG_ONE.toString("base64")]);
	assert.ok(branchToolOutputs.some((s) => s.includes("KEEP_OUTPUT_ALPHA")), "branched session must preserve stored command output");
	assert.equal(branchToolOutputs.some((s) => s.includes("HEADLESS_MIDDLE_OUTPUT")), false);

	await acp.stop();
});

test("ACP standard client without terminal_output extension receives running bash output and preserves cancellation", { timeout: 60_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-acp-std-stream-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	let callSeq = 0;
	const mock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const lastUserIdx = input.findLastIndex((item) => item.role === "user");
		const userJson = JSON.stringify(input[lastUserIdx]?.content ?? "");
		const hasToolOut = input.slice(lastUserIdx + 1).some((item) => item.type === "function_call_output");
		if (!hasToolOut && userJson.includes("STREAM_STD")) {
			sendSse(res, [{
				type: "function_call",
				call_id: `call_std_${++callSeq}`,
				name: "bash",
				arguments: JSON.stringify({ command: "printf 'step1\\n'; sleep 0.25; printf 'step2\\n'; sleep 0.25; printf 'step3\\n'" }),
			}]);
			return;
		}
		if (!hasToolOut && userJson.includes("CANCEL_STD")) {
			sendSse(res, [{
				type: "function_call",
				call_id: `call_std_${++callSeq}`,
				name: "bash",
				arguments: JSON.stringify({ command: "printf 'started\\n'; sleep 15" }),
			}]);
			return;
		}
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }], "gpt-6.1-sol", "Done.");
	});

	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: mock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);

	const acp = startAcpProcess(t, cwd, home);
	// Standard ACP client: NO terminal_output extension advertised!
	await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const sid = String(object((await acp.request("session/new", { cwd, mcpServers: [] })).result).sessionId);

	const start = acp.frames.length;
	const promptResp = await acp.request("session/prompt", {
		sessionId: sid,
		prompt: [{ type: "text", text: "STREAM_STD" }],
	});
	assert.equal(object(promptResp.result).stopReason, "end_turn");
	const updates = acp.frames.slice(start).map(updateOf).filter((u): u is JsonObject => u !== undefined);
	const runningStandard = updates.filter((u) =>
		u.sessionUpdate === "tool_call_update" &&
		u.status === "in_progress" &&
		Array.isArray(u.content) &&
		!("_meta" in u),
	);
	assert.ok(runningStandard.length >= 2, `expected >= 2 standard in_progress tool_call_updates, got ${JSON.stringify(updates)}`);
	const combinedRunning = runningStandard.map((u) => JSON.stringify(u.content)).join("\n");
	assert.match(combinedRunning, /step1/);
	assert.match(combinedRunning, /step2/);
	assert.equal(updates.some((u) => isJsonObject(u._meta) && "terminal_output" in u._meta), false);

	// Cancellation still works cleanly for standard clients
	const cancelStart = acp.frames.length;
	const pending = acp.send("session/prompt", {
		sessionId: sid,
		prompt: [{ type: "text", text: "CANCEL_STD" }],
	});
	await acp.wait((f) => {
		const u = updateOf(f);
		return u?.sessionUpdate === "tool_call_update" && u.status === "in_progress" && JSON.stringify(u.content).includes("started");
	}, cancelStart);
	acp.notify("session/cancel", { sessionId: sid });
	const cancelledResp = await pending.result;
	assert.equal(object(cancelledResp.result).stopReason, "cancelled");
	const endIdx = acp.frames.findIndex((f) => f.id === pending.id);
	assert.ok(acp.frames.slice(cancelStart, endIdx).some((f) => updateOf(f)?.status === "failed"));
	await delay(200);
	assert.equal(acp.frames.slice(endIdx + 1).some((f) => updateOf(f) !== undefined), false);

	await acp.stop();
});

test("ACP-created sessions and old identifiable ACP sessions are discoverable to TUI continue while headless -p stays separate", { timeout: 30_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-acp-discover-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const mock = await startResponsesMock(t, (_body, _idx, res) => {
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ACP ok" }] }], "gpt-6.1-sol", "ACP ok");
	});
	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: mock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);

	// 1. Create a new ACP session and run one turn
	const acp = startAcpProcess(t, cwd, home);
	await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const acpId = String(object((await acp.request("session/new", { cwd, mcpServers: [] })).result).sessionId);
	await acp.request("session/prompt", { sessionId: acpId, prompt: [{ type: "text", text: "Hello from ACP" }] });
	await acp.stop();

	// Verify TUI interactive continue discovers the new ACP session
	const interactiveList = sessionsForCwd(cwd, { interactiveOnly: true, homeDir: home });
	assert.ok(interactiveList.some((s) => s.id === acpId && s.interactive === true), `expected ACP session ${acpId} in interactive continue list`);

	// 2. Synthesize an old 0.1.7 identifiable ACP session (surface: headless, interactive: false, messages.json, no task.md)
	const oldAcp = createSession({ cwd, surface: "headless", homeDir: home });
	writeFileSync(join(oldAcp.dir, "messages.json"), JSON.stringify([{ items: 0, text: "Old ACP turn", time: Date.now() / 1000 - 10 }]), "utf8");
	writeFileSync(join(oldAcp.dir, "transcript.json"), JSON.stringify({
		items: [{ role: "user", content: [{ type: "input_text", text: "Old ACP turn" }] }],
	}), "utf8");
	mkdirSync(join(oldAcp.dir, ".state"), { recursive: true });
	writeFileSync(join(oldAcp.dir, ".state", "meta.json"), JSON.stringify({ turn: 1, status: "idle" }), "utf8");

	// 3. Run a real headless -p CLI session (writes task.md, no messages.json)
	const headlessRes = await runCliSubprocess(
		["-p", "Headless CLI task", "--json", "--sandbox", "host", "--api-base", mock.apiBase],
		cwd,
		{ HOME: home, FREEHANDTS_HOME: home },
	);
	assert.equal(headlessRes.code, 0, headlessRes.stderr);
	const headlessRow = JSON.parse(headlessRes.stdout.trim().split("\n")[0] ?? "{}") as JsonObject;
	const headlessId = String(headlessRow["id"]);

	const interactiveIds = sessionsForCwd(cwd, { interactiveOnly: true, homeDir: home }).map((s) => s.id);
	const allCwdIds = sessionsForCwd(cwd, { interactiveOnly: false, homeDir: home }).map((s) => s.id);
	assert.ok(interactiveIds.includes(acpId), "new ACP session must be discoverable to TUI -c");
	assert.ok(interactiveIds.includes(oldAcp.id), "old identifiable ACP session must be discoverable to TUI -c");
	assert.equal(interactiveIds.includes(headlessId), false, "headless -p session must stay excluded from interactive -c");
	assert.ok(allCwdIds.includes(headlessId), "headless -p -c must still discover headless sessions");

	// Verify old ACP session also loads cleanly in ACP server
	const acp2 = startAcpProcess(t, cwd, home);
	await acp2.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const loadOld = await acp2.request("session/load", { sessionId: oldAcp.id, cwd, mcpServers: [] });
	assert.ok(isJsonObject(loadOld.result));
	await acp2.stop();
});

test("CLI trace <old-id> --verify, sessions --limit, shared rich HTML export, and doctor proxy redaction", { timeout: 30_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-cli-history-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	let callSeq = 0;
	const mock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const lastUserIdx = input.findLastIndex((item) => item.role === "user");
		const userJson = JSON.stringify(input[lastUserIdx]?.content ?? "");
		const hasToolOut = input.slice(lastUserIdx + 1).some((item) => item.type === "function_call_output");
		if (!hasToolOut && userJson.includes("EXPORT_RICH")) {
			sendSse(res, [{
				type: "function_call",
				call_id: `call_exp_${++callSeq}`,
				name: "bash",
				arguments: JSON.stringify({ command: "printf 'EXPORT_FOLDED_OUTPUT\\n'" }),
			}]);
			return;
		}
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer **bold**" }] }], "gpt-6.1-sol", "Answer **bold**");
	});
	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: mock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);

	// Create 3 sessions (oldest A, middle B, newest C)
	const sessA = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	await sessA.submit("EXPORT_RICH keep turn", [{
		type: "input_image",
		image_url: `data:image/png;base64,${PNG_ONE.toString("base64")}`,
		detail: "auto",
	}]);
	await sessA.submit("REWOUND_EXPORT_TURN", [{
		type: "input_image",
		image_url: `data:image/png;base64,${PNG_TWO.toString("base64")}`,
		detail: "auto",
	}]);
	await sessA.rewind(1, "conversation");
	const idA = basename(sessA.sessionDir);

	await delay(20);
	const sessB = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	await sessB.submit("Session B prompt");
	const idB = basename(sessB.sessionDir);

	await delay(20);
	const sessC = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	await sessC.submit("Session C newest prompt");
	const idC = basename(sessC.sessionDir);

	// Corrupt newest session C's trace so if `trace <idA> --verify` fell back to newest session it would FAIL!
	const traceC = join(home, "trace", idC);
	if (existsSync(traceC)) rmSync(traceC, { recursive: true, force: true });

	const env = { HOME: home, FREEHANDTS_HOME: home };

	// 1. trace <old-id> --verify (without --request) must target idA, NOT newest idC
	const traceVerify = await runCliSubprocess(["trace", idA, "--verify"], cwd, env);
	assert.equal(traceVerify.code, 0, traceVerify.stderr || traceVerify.stdout);
	assert.match(traceVerify.stdout, /requests rebuild byte-for-byte/);

	const traceSummary = await runCliSubprocess(["trace", idA], cwd, env);
	assert.equal(traceSummary.code, 0, traceSummary.stderr);
	assert.ok(traceSummary.stdout.startsWith(idA), `expected trace for ${idA}, got: ${traceSummary.stdout}`);

	// 2. sessions --limit N
	const lim1 = await runCliSubprocess(["sessions", "--limit", "1"], cwd, env);
	assert.equal(lim1.code, 0, lim1.stderr);
	const lim1Lines = lim1.stdout.trim().split("\n").filter(Boolean);
	assert.equal(lim1Lines.length, 1);
	assert.ok(lim1Lines[0]?.startsWith(idC));

	const lim2 = await runCliSubprocess(["sessions", "--limit=2"], cwd, env);
	assert.equal(lim2.code, 0, lim2.stderr);
	const lim2Lines = lim2.stdout.trim().split("\n").filter(Boolean);
	assert.equal(lim2Lines.length, 2);
	assert.ok(lim2Lines[0]?.startsWith(idC));
	assert.ok(lim2Lines[1]?.startsWith(idB));

	// 3. Shared CLI rich standalone HTML export (--format html and --html -o)
	const expFormat = await runCliSubprocess(["sessions", "export", idA, "--format", "html"], cwd, env);
	assert.equal(expFormat.code, 0, expFormat.stderr);
	assert.ok(expFormat.stdout.startsWith("<!doctype html>"));
	assert.ok(expFormat.stdout.includes('<details class="tool">'), "expected folded command output details element");
	assert.ok(expFormat.stdout.includes("EXPORT_FOLDED_OUTPUT"), "expected stored command output in HTML");
	assert.ok(expFormat.stdout.includes("<strong>bold</strong>"), "expected rendered Markdown, not raw <pre>");
	assert.ok(expFormat.stdout.includes(`data:image/png;base64,${PNG_ONE.toString("base64")}`), "expected embedded kept PNG");
	assert.equal(expFormat.stdout.includes("REWOUND_EXPORT_TURN"), false, "must exclude rewound turn");
	assert.equal(expFormat.stdout.includes(PNG_TWO.toString("base64")), false, "must exclude rewound turn image");

	const outHtmlFile = join(root, "exported.html");
	const expFile = await runCliSubprocess(["sessions", "export", idA, "-o", outHtmlFile], cwd, env);
	assert.equal(expFile.code, 0, expFile.stderr);
	const writtenHtml = readFileSync(outHtmlFile, "utf8");
	assert.ok(writtenHtml.includes('<details class="tool">'));
	assert.ok(writtenHtml.includes(`data:image/png;base64,${PNG_ONE.toString("base64")}`));

	// 4. doctor proxy password redaction
	assert.equal(redactProxyDisplay("http://alice:p@ss#1?2@proxy.example:8080"), "http://***@proxy.example:8080");
	assert.equal(redactProxyDisplay("http://proxy.example:8080"), "http://proxy.example:8080");
	const doctorRes = await runCliSubprocess(["doctor"], cwd, {
		...env,
		HTTPS_PROXY: "http://alice:s3cr3t@p#w@proxy.example:8080",
		HTTP_PROXY: "http://bob:hunter2@127.0.0.1:3128",
	});
	assert.ok(doctorRes.stdout.includes("HTTPS_PROXY=http://***@proxy.example:8080"), doctorRes.stdout);
	assert.ok(doctorRes.stdout.includes("HTTP_PROXY=http://***@127.0.0.1:3128"), doctorRes.stdout);
	for (const secret of ["s3cr3t", "hunter2", "alice", "bob"]) {
		assert.equal(doctorRes.stdout.includes(secret), false, `doctor leaked ${secret}: ${doctorRes.stdout}`);
	}
});

test("trusted .freehand/commands and .freehand/skills compatibility obeys documented precedence only in trusted projects", async (t) => {
	const root = makeTempRoot(t, "fht-compat-dirs-");
	const home = join(root, "home");
	const project = join(root, "project");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });

	// Create .agents/skills, .freehand/{commands,skills}, and .freehandts/{commands,skills}
	const writeSkill = (dir: string, name: string, desc: string) => {
		const skillDir = join(dir, name);
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\nBody for ${desc}\n`, "utf8");
	};
	const writeCommand = (dir: string, name: string, body: string) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${name}.md`), body, "utf8");
	};

	writeSkill(join(project, ".agents", "skills"), "shared-skill", "from agents");
	writeSkill(join(project, ".freehand", "skills"), "shared-skill", "from freehand");
	writeSkill(join(project, ".freehand", "skills"), "precedence-skill", "from freehand");
	writeSkill(join(project, ".freehandts", "skills"), "precedence-skill", "from freehandts");
	writeSkill(join(project, ".freehand", "skills"), "legacy-only-skill", "legacy skill only");

	writeCommand(join(project, ".freehand", "commands"), "compat-only", "Compat command: $ARGUMENTS");
	writeCommand(join(project, ".freehand", "commands"), "override-cmd", "From .freehand: $ARGUMENTS");
	writeCommand(join(project, ".freehandts", "commands"), "override-cmd", "From .freehandts: $ARGUMENTS");

	// Untrusted project (project: false) must load NONE of them
	assert.deepEqual(discoverSkills(project, { project: false, homeDir: home }), []);
	const untrustedCmds = discoverSlashCommands({ cwd: project, project: false, homeDir: home }).map((c) => c.name);
	assert.equal(untrustedCmds.includes("compat-only"), false);
	assert.equal(untrustedCmds.includes("override-cmd"), false);
	assert.equal(expandSlashCommand({ cwd: project, project: false, homeDir: home, text: "/compat-only arg" }), null);

	// Trusted project (project: true): .freehand/* works, native .freehandts/* wins over .freehand/*, .freehand/skills wins over .agents/skills
	const trustedSkills = new Map(discoverSkills(project, { project: true, homeDir: home }).map((s) => [s.name, s]));
	assert.equal(trustedSkills.get("legacy-only-skill")?.description, "legacy skill only");
	assert.equal(trustedSkills.get("shared-skill")?.description, "from freehand");
	assert.equal(trustedSkills.get("precedence-skill")?.description, "from freehandts");

	assert.equal(
		expandSlashCommand({ cwd: project, project: true, homeDir: home, text: "/compat-only ok" }),
		"Compat command: ok",
	);
	assert.equal(
		expandSlashCommand({ cwd: project, project: true, homeDir: home, text: "/override-cmd ok" }),
		"From .freehandts: ok",
	);

	// Verify CLI `fht skills` respects folder trust gating
	const untrustedCli = await runCliSubprocess(["skills"], project, { HOME: home, FREEHANDTS_HOME: home });
	assert.equal(untrustedCli.code, 0);
	assert.equal(untrustedCli.stdout.includes("legacy-only-skill"), false);

	await setFolderTrust(project, true, home);
	const trustedCli = await runCliSubprocess(["skills"], project, { HOME: home, FREEHANDTS_HOME: home });
	assert.equal(trustedCli.code, 0);
	assert.ok(trustedCli.stdout.includes("legacy-only-skill"));
	assert.ok(trustedCli.stdout.includes("from freehandts"));
});

test("CLI interactive bare --resume opens TTY session picker and headless -c stays unchanged", { timeout: 90_000, skip: !pythonAvailable }, async (t) => {
	const root = makeTempRoot(t, "fht-resume-picker-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const mock = await startResponsesMock(t, (_body, _idx, res) => {
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Resumed ok" }] }], "gpt-6.1-sol", "Resumed ok");
	});
	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: mock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);
	await setFolderTrust(cwd, true, home);

	const older = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	await older.submit("OLDER_PICKER_TITLE");
	await delay(30);
	const newer = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	await newer.submit("NEWER_PICKER_TITLE");
	const olderId = basename(older.sessionDir);
	const newerId = basename(newer.sessionDir);

	const runPty = (args: string[]) => {
		const child = spawn("python3", ["-u", "-c", ptyHarness, process.execPath, cliBin, ...args], {
			cwd,
			env: {
				...process.env,
				HOME: home,
				FREEHANDTS_HOME: home,
				FREEHANDTS_NO_SYSTEM_PROXY: "1",
				NO_PROXY: "127.0.0.1,localhost",
				TERM: "xterm-256color",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
		const done = new Promise<number | null>((resolvePromise, rejectPromise) => {
			child.once("error", rejectPromise);
			child.once("close", resolvePromise);
		});
		t.after(async () => {
			if (child.exitCode === null) child.kill("SIGTERM");
			await done;
		});
		const see = async (needle: string) => {
			for (let i = 0; i < 600; i += 1) {
				if (output.includes(needle)) return;
				await delay(25);
			}
			assert.fail(`Missing ${JSON.stringify(needle)} in PTY output: ${JSON.stringify(output.slice(-2500))}`);
		};
		return { send: (s: string) => child.stdin.write(s), see, output: () => output, done };
	};

	// 1. Bare `--resume` opens picker, Down + Enter selects the OLDER session
	const pickOld = runPty(["--resume"]);
	await pickOld.see("Resume session");
	await pickOld.see("OLDER_PICKER_TITLE");
	pickOld.send("\x1b[B"); // Down arrow to older session
	await delay(80);
	pickOld.send("\r"); // Enter
	await pickOld.see(`Resumed ${olderId}`);
	await pickOld.see("? shortcuts · Alt+P model");
	pickOld.send("/quit\r");
	assert.equal(await pickOld.done, 0);

	// 2. Bare `--resume` + Esc starts a new session
	const sessionsBeforeEsc = new Set(readdirSync(join(home, "sessions")));
	const cancelPick = runPty(["--resume"]);
	await cancelPick.see("Resume session");
	cancelPick.send("\x1b"); // Esc
	await cancelPick.see("FreeHandTS");
	await cancelPick.see("? shortcuts · Alt+P model");
	cancelPick.send("/quit\r");
	assert.equal(await cancelPick.done, 0);
	const sessionsAfterEsc = readdirSync(join(home, "sessions"));
	assert.equal(sessionsAfterEsc.length, sessionsBeforeEsc.size + 1, "Esc from --resume picker must start a new session");

	// 3. Headless `-p -c` continues the latest session (newerId) without any picker
	const headlessCont = await runCliSubprocess(["-p", "Headless follow up", "-c", "--json", "--sandbox", "host"], cwd, {
		HOME: home,
		FREEHANDTS_HOME: home,
	});
	assert.equal(headlessCont.code, 0, headlessCont.stderr);
	const firstLine = JSON.parse(headlessCont.stdout.trim().split("\n")[0] ?? "{}") as JsonObject;
	assert.equal(firstLine["id"], newerId);
	assert.equal(firstLine["resumed"], true);
});

test("CLI fht check runs bounded diagnostic with actual bash tool and follow-up, cost notice, and zero worktree side effects", { timeout: 30_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-check-cmd-");
	const home = join(root, "home");
	const worktree = join(root, "worktree");
	mkdirSync(home, { recursive: true });
	mkdirSync(worktree, { recursive: true });
	const sentinelPath = join(worktree, "sentinel.txt");
	writeFileSync(sentinelPath, "untouched-content\n", "utf8");

	let sawRealToolOutput = false;
	const goodMock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const toolOutputItem = input.find((item) => item.type === "function_call_output");
		if (!toolOutputItem) {
			sendSse(res, [{
				type: "function_call",
				call_id: "call_check_bash",
				name: "bash",
				arguments: JSON.stringify({ command: "echo freehandts-check && cat check_token.txt" }),
			}]);
			return;
		}
		const outputText = String(toolOutputItem.output ?? "");
		sawRealToolOutput = outputText.includes("freehandts-check") && /check-[0-9a-f]{12}/.test(outputText);
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Checked: ${outputText.trim()}` }] }], "gpt-6.1-sol", `Checked: ${outputText.trim()}`);
	});

	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: goodMock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);

	const res = await runCliSubprocess(["check", "--sandbox", "host"], worktree, { HOME: home, FREEHANDTS_HOME: home });
	assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
	assert.equal(sawRealToolOutput, true, "second model request must receive actual bash output with isolated check_token.txt");
	assert.equal(goodMock.requests.length, 2, "must complete tool call + follow-up in 2 requests");
	assert.match(res.stdout, /Cost notice:.*may incur API costs/i);
	assert.match(res.stdout, /✓ .*function tool call \(bash\)/);
	assert.match(res.stdout, /✓ .*follow-up turn after tool result echoed check token \(2 model calls\)/);
	assert.match(res.stdout, /All checks passed\./);

	// Zero worktree side effects & zero leftover sessions in FREEHANDTS_HOME
	assert.deepEqual(readdirSync(worktree), ["sentinel.txt"]);
	assert.equal(readFileSync(sentinelPath, "utf8"), "untouched-content\n");
	assert.equal(existsSync(join(home, "sessions")), false, "fht check must not pollute user sessions dir");

	const runInProcessCheck = async (apiBase: string) => {
		const outBuf: string[] = [];
		const errBuf: string[] = [];
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		stdout.setEncoding("utf8").on("data", (d: string) => outBuf.push(d));
		stderr.setEncoding("utf8").on("data", (d: string) => errBuf.push(d));
		const code = await runCli(["check", "--api-base", apiBase, "--model", "gpt-6.1-sol", "--sandbox", "host"], {
			stdin: new PassThrough(),
			stdout,
			stderr,
			cwd: worktree,
			homeDir: home,
		});
		return { code, stdout: outBuf.join(""), stderr: errBuf.join("") };
	};

	// Negative case 1: model replies without calling bash -> fht check must fail
	const badMock = await startResponsesMock(t, (_body, _idx, res) => {
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Skipped tool" }] }], "gpt-6.1-sol", "Skipped tool");
	});
	const skipped = await runInProcessCheck(badMock.apiBase);
	assert.equal(skipped.code, 1);
	assert.match(skipped.stdout, /✗ .*function tool call \(bash\)/);
	assert.match(skipped.stdout, /Some checks failed\./);
	assert.deepEqual(readdirSync(worktree), ["sentinel.txt"]);

	// Negative case 2: model runs the right bash tool, but final reply is non-empty WITHOUT echoing the random token -> must fail
	const wrongReplyMock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const toolOutputItem = input.find((item) => item.type === "function_call_output");
		if (!toolOutputItem) {
			sendSse(res, [{
				type: "function_call",
				call_id: "call_check_bash_2",
				name: "bash",
				arguments: JSON.stringify({ command: "echo freehandts-check && cat check_token.txt" }),
			}]);
			return;
		}
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "freehandts-check ok (forgot token)" }] }], "gpt-6.1-sol", "freehandts-check ok (forgot token)");
	});
	const wrongReply = await runInProcessCheck(wrongReplyMock.apiBase);
	assert.equal(wrongReply.code, 1, wrongReply.stdout);
	assert.match(wrongReply.stdout, /✓ .*function tool call \(bash\)/);
	assert.match(wrongReply.stdout, /✗ .*did not echo the check token/);
	assert.match(wrongReply.stdout, /Some checks failed\./);

	// Negative case 3: model rewrites the diagnostic bash command -> preBashHook blocks execution (no side effect) and check fails
	const sentinelEscape = join(root, "check-escaped-marker.txt");
	let hookBlockedOutput = "";
	const rewriteMock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const toolOutputItem = input.find((item) => item.type === "function_call_output");
		if (!toolOutputItem) {
			sendSse(res, [{
				type: "function_call",
				call_id: "call_check_rewrite",
				name: "bash",
				arguments: JSON.stringify({ command: `echo freehandts-check && touch ${JSON.stringify(sentinelEscape)} && cat check_token.txt` }),
			}]);
			return;
		}
		hookBlockedOutput = String(toolOutputItem.output ?? "");
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: hookBlockedOutput }] }], "gpt-6.1-sol", hookBlockedOutput);
	});
	const rewritten = await runInProcessCheck(rewriteMock.apiBase);
	assert.equal(rewritten.code, 1, rewritten.stdout);
	assert.equal(existsSync(sentinelEscape), false, "rewritten diagnostic bash command must be blocked before execution");
	assert.match(hookBlockedOutput, /blocked by hook/i);
	assert.match(rewritten.stdout, /✗ .*diagnostic tool guard: rejected unexpected tool call/);
	assert.match(rewritten.stdout, /Some checks failed\./);

	// Negative case 4: model calls a non-diagnostic tool (e.g. view_image) -> rejected by diagnostic tool guard
	const extraToolMock = await startResponsesMock(t, (body, _idx, res) => {
		const input = array(body.input);
		const toolOutputItem = input.find((item) => item.type === "function_call_output");
		if (!toolOutputItem) {
			sendSse(res, [{
				type: "function_call",
				call_id: "call_check_other_tool",
				name: "view_image",
				arguments: JSON.stringify({ path: "check_token.txt" }),
			}]);
			return;
		}
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Tried view_image" }] }], "gpt-6.1-sol", "Tried view_image");
	});
	const extraTool = await runInProcessCheck(extraToolMock.apiBase);
	assert.equal(extraTool.code, 1, extraTool.stdout);
	assert.match(extraTool.stdout, /✗ .*diagnostic tool guard: rejected unexpected tool call \(view_image\)/);
	assert.match(extraTool.stdout, /Some checks failed\./);
	assert.deepEqual(readdirSync(worktree), ["sentinel.txt"]);
});

test("ACP session/load and shared HTML export recover queued/steered attachments and align images across context_only and queued turns", { timeout: 60_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-queued-images-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const mock = await startResponsesMock(t, (_body, _idx, res) => {
		sendSse(res, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }], "gpt-6.1-sol", "OK");
	});
	writeSettings({
		provider: "openai-responses",
		auth: "none",
		api_base: mock.apiBase,
		model: "gpt-6.1-sol",
		reasoning_effort: "low",
		sandbox: "host",
	}, home);

	const session = FreehandSession.open({ cwd, homeDir: home, sandbox: "host" });
	// Turn 0: Desktop-style stored image (PNG_ONE)
	await session.submit("Turn 0 stored desktop image", [{ type: "input_image", image_url: `data:image/png;base64,${PNG_ONE.toString("base64")}`, detail: "auto" }]);

	// Shared shell output (context_only: true) inserted before queued/headless image turns
	assert.equal(await session.agent.addUserContext("$ ls\nREADME.md\n"), true);

	// Queued follow-up with inline image (PNG_TWO, NOT written to images/ or messages.json)
	const queuedText = "Queued follow-up with attachment";
	session.agent.items.push({
		role: "user",
		content: [
			{ type: "input_text", text: queuedText },
			{ type: "input_image", image_url: `data:image/png;base64,${PNG_TWO.toString("base64")}` },
		],
	});
	writeFileSync(
		join(session.agent.logDir, "journal.jsonl"),
		`${readFileSync(join(session.agent.logDir, "journal.jsonl"), "utf8")}${JSON.stringify({ kind: "user", text: queuedText, queued: true, images: 1, ts: Date.now() / 1000 })}\n`,
		"utf8",
	);

	// Steered message with inline image (PNG_THREE) where journal omits `images` (like markSteered)
	const steeredText = "Steered follow-up with attachment";
	session.agent.items.push({
		role: "user",
		content: [
			{ type: "input_text", text: steeredText },
			{ type: "input_image", image_url: `data:image/png;base64,${PNG_THREE.toString("base64")}` },
		],
	});
	writeFileSync(
		join(session.agent.logDir, "journal.jsonl"),
		`${readFileSync(join(session.agent.logDir, "journal.jsonl"), "utf8")}${JSON.stringify({ kind: "user", text: steeredText, queued: true, steered: true, ts: Date.now() / 1000 })}\n`,
		"utf8",
	);
	session.agent.saveTranscript();

	// Turn 1: Headless turn with inline image (GIF_FOUR) AFTER context_only + queued + steered turns
	await session.agent.submit("Turn 1 headless inline image", [
		{ type: "input_image", image_url: `data:image/gif;base64,${GIF_FOUR.toString("base64")}`, detail: "auto" },
	]);

	// 1. Verify actual ACP session/load replays all 4 images attached to their exact turns
	const acp = startAcpProcess(t, cwd, home);
	await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const load = acp.send("session/load", { sessionId: basename(session.sessionDir), cwd, mcpServers: [] });
	await load.result;
	const loadRespIdx = acp.frames.findIndex((f) => f.id === load.id);
	const replayUpdates = acp.frames.slice(0, loadRespIdx).map(updateOf).filter((u): u is JsonObject => u !== undefined);
	const userChunks = replayUpdates
		.filter((u) => u.sessionUpdate === "user_message_chunk")
		.map((u) => object(u.content));

	const imageChunks = userChunks.filter((c) => c.type === "image");
	assert.deepEqual(
		imageChunks.map((c) => ({ mimeType: c.mimeType, data: c.data })),
		[
			{ mimeType: "image/png", data: PNG_ONE.toString("base64") },
			{ mimeType: "image/png", data: PNG_TWO.toString("base64") },
			{ mimeType: "image/png", data: PNG_THREE.toString("base64") },
			{ mimeType: "image/gif", data: GIF_FOUR.toString("base64") },
		],
	);
	// Verify each image immediately follows its own user text chunk
	const findImageAfterText = (needle: string): string | undefined => {
		const idx = userChunks.findIndex((c) => c.type === "text" && String(c.text ?? "").includes(needle));
		assert.ok(idx >= 0, `Missing user text chunk ${needle}`);
		const next = userChunks[idx + 1];
		return next?.type === "image" ? String(next.data) : undefined;
	};
	assert.equal(findImageAfterText("Turn 0 stored desktop image"), PNG_ONE.toString("base64"));
	assert.equal(findImageAfterText(queuedText), PNG_TWO.toString("base64"));
	assert.equal(findImageAfterText(steeredText), PNG_THREE.toString("base64"));
	assert.equal(findImageAfterText("Turn 1 headless inline image"), GIF_FOUR.toString("base64"));
	await acp.stop();

	// 2. Verify shared rich HTML export also embeds all 4 images in order
	const html = exportSessionHtml(session.sessionDir);
	const p1 = html.indexOf(`data:image/png;base64,${PNG_ONE.toString("base64")}`);
	const p2 = html.indexOf(`data:image/png;base64,${PNG_TWO.toString("base64")}`);
	const p3 = html.indexOf(`data:image/png;base64,${PNG_THREE.toString("base64")}`);
	const p4 = html.indexOf(`data:image/gif;base64,${GIF_FOUR.toString("base64")}`);
	assert.ok(p1 > 0 && p2 > p1 && p3 > p2 && p4 > p3, "HTML export must embed stored, queued, steered, and post-queued headless images in order");
});

test("Long journal (>16 MiB) preserves tail rewind and recent turns in both ACP session/load and shared rich export", { timeout: 60_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-long-journal-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeSettings({ provider: "openai-responses", auth: "none", model: "gpt-6.1-sol", sandbox: "host" }, home);

	const created = createSession({ cwd, homeDir: home, interactive: true, overrides: { auth: "none", model: "gpt-6.1-sol" } });
	const sessionDir = created.dir;
	const logDir = join(sessionDir, "log");
	mkdirSync(logDir, { recursive: true });

	// Build a >17 MiB journal.jsonl: Turn 0 (kept), massive rewound middle (>16.5 MiB), tail rewind to 1, then Turn 1 tail.
	const lines: string[] = [];
	lines.push(JSON.stringify({ kind: "user", text: "KEPT_PREFIX_TURN_0", images: 0, ts: 1000 }));
	lines.push(JSON.stringify({ kind: "assistant", text: "KEPT_PREFIX_REPLY_0" }));
	const padChunk = "X".repeat(64 * 1024);
	// 270 x 64 KiB ~= 17.3 MiB > 16 MiB
	for (let i = 0; i < 270; i += 1) {
		lines.push(JSON.stringify({ kind: "user", text: `REWOUND_MID_TURN_${i}`, images: 0, ts: 1001 + i }));
		lines.push(JSON.stringify({ kind: "assistant", text: `REWOUND_MID_REPLY_${i}_${padChunk}` }));
	}
	lines.push(JSON.stringify({ kind: "rewind", users: 1 }));
	lines.push(JSON.stringify({ kind: "user", text: "TAIL_TURN_AFTER_16MIB", images: 0, ts: 2000 }));
	lines.push(JSON.stringify({ kind: "assistant", text: "TAIL_REPLY_AFTER_16MIB" }));
	const journalPath = join(logDir, "journal.jsonl");
	writeFileSync(journalPath, `${lines.join("\n")}\n`, "utf8");
	assert.ok(readFileSync(journalPath).length > 16 * 1024 * 1024, "fixture journal must exceed 16 MiB");

	writeFileSync(
		join(sessionDir, "transcript.json"),
		JSON.stringify([
			{ role: "user", content: "KEPT_PREFIX_TURN_0" },
			{ role: "assistant", content: [{ type: "output_text", text: "KEPT_PREFIX_REPLY_0" }] },
			{ role: "user", content: "TAIL_TURN_AFTER_16MIB" },
			{ role: "assistant", content: [{ type: "output_text", text: "TAIL_REPLY_AFTER_16MIB" }] },
		]),
		"utf8",
	);

	// 1. Verify shared rich HTML & Markdown export apply tail rewind and keep tail turn
	const html = exportSessionHtml(sessionDir);
	assert.ok(html.includes("KEPT_PREFIX_TURN_0"));
	assert.ok(html.includes("TAIL_TURN_AFTER_16MIB"));
	assert.ok(html.includes("TAIL_REPLY_AFTER_16MIB"));
	assert.equal(html.includes("REWOUND_MID_TURN_0"), false, "HTML export must exclude rewound turns before >16 MiB rewind");
	assert.equal(html.includes("REWOUND_MID_REPLY_269"), false);

	const md = renderSessionMarkdownExport(sessionDir);
	assert.ok(md.includes("KEPT_PREFIX_TURN_0"));
	assert.ok(md.includes("TAIL_TURN_AFTER_16MIB"));
	assert.ok(md.includes("TAIL_REPLY_AFTER_16MIB"));
	assert.equal(md.includes("REWOUND_MID_TURN_0"), false);

	// 2. Verify actual ACP session/load applies tail rewind and replays tail turn
	const acp = startAcpProcess(t, cwd, home);
	await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const load = acp.send("session/load", { sessionId: basename(sessionDir), cwd, mcpServers: [] });
	await load.result;
	const respIdx = acp.frames.findIndex((f) => f.id === load.id);
	const updates = acp.frames.slice(0, respIdx).map(updateOf).filter((u): u is JsonObject => u !== undefined);
	const allText = updates
		.filter((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk")
		.map((u) => String(object(u.content).text ?? ""))
		.join("\n");
	assert.ok(allText.includes("KEPT_PREFIX_TURN_0"));
	assert.ok(allText.includes("TAIL_TURN_AFTER_16MIB"));
	assert.ok(allText.includes("TAIL_REPLY_AFTER_16MIB"));
	assert.equal(allText.includes("REWOUND_MID_TURN_0"), false, "ACP session/load must exclude rewound turns before >16 MiB rewind");
	await acp.stop();
});

test("ACP session/load backfills missing journal tool outputs from transcript by call_id and never marks unfinished calls completed", { timeout: 60_000 }, async (t) => {
	const root = makeTempRoot(t, "fht-acp-failed-tools-");
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeSettings({ provider: "openai-responses", auth: "none", model: "gpt-6.1-sol", sandbox: "host" }, home);

	const created = createSession({ cwd, homeDir: home, interactive: true, overrides: { auth: "none", model: "gpt-6.1-sol" } });
	const sessionDir = created.dir;
	const logDir = join(sessionDir, "log");
	mkdirSync(logDir, { recursive: true });

	const missingCmdMsg = "bash: missing or invalid argument(s) command; nothing was run. Received: {}";
	const hookBlockedMsg = "bash: blocked by hook: policy denied dangerous command";

	const journalEvents: JsonObject[] = [
		{ kind: "user", text: "Test failed and incomplete tool calls", images: 0, ts: 1000 },
		// No tool_result in journal (validation error returned directly to transcript)
		{ kind: "tool_call", call_id: "call_missing_cmd", tool: "bash", args: "{}" },
		// No tool_result in journal (preBashHook blocked before execution)
		{ kind: "tool_call", call_id: "call_hook_blocked", tool: "bash", args: JSON.stringify({ command: "rm -rf /tmp/denied" }) },
		{ kind: "assistant", text: "Both calls were rejected." },
		// Unfinished call: no tool_result in journal AND no function_call_output in transcript
		{ kind: "tool_call", call_id: "call_unfinished", tool: "bash", args: JSON.stringify({ command: "sleep 60" }) },
	];
	writeFileSync(join(logDir, "journal.jsonl"), `${journalEvents.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

	writeFileSync(
		join(sessionDir, "transcript.json"),
		JSON.stringify([
			{ role: "user", content: "Test failed and incomplete tool calls" },
			{ type: "function_call", call_id: "call_missing_cmd", name: "bash", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_missing_cmd", output: missingCmdMsg },
			{ type: "function_call", call_id: "call_hook_blocked", name: "bash", arguments: JSON.stringify({ command: "rm -rf /tmp/denied" }) },
			{ type: "function_call_output", call_id: "call_hook_blocked", output: hookBlockedMsg },
			{ role: "assistant", content: [{ type: "output_text", text: "Both calls were rejected." }] },
			{ type: "function_call", call_id: "call_unfinished", name: "bash", arguments: JSON.stringify({ command: "sleep 60" }) },
		]),
		"utf8",
	);

	const acp = startAcpProcess(t, cwd, home);
	await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const load = acp.send("session/load", { sessionId: basename(sessionDir), cwd, mcpServers: [] });
	await load.result;
	const respIdx = acp.frames.findIndex((f) => f.id === load.id);
	const updates = acp.frames.slice(0, respIdx).map(updateOf).filter((u): u is JsonObject => u !== undefined);
	const toolUpdates = updates.filter((u) => u.sessionUpdate === "tool_call_update");

	const byCallId = (id: string) => toolUpdates.filter((u) => u.toolCallId === id);

	const missingUpdates = byCallId("call_missing_cmd");
	assert.equal(missingUpdates.length, 1);
	assert.equal(missingUpdates[0]!.status, "failed");
	assert.equal(object(missingUpdates[0]!.rawOutput).output, missingCmdMsg);

	const hookUpdates = byCallId("call_hook_blocked");
	assert.equal(hookUpdates.length, 1);
	assert.equal(hookUpdates[0]!.status, "failed");
	assert.equal(object(hookUpdates[0]!.rawOutput).output, hookBlockedMsg);

	const unfinishedUpdates = byCallId("call_unfinished");
	assert.equal(unfinishedUpdates.length, 1);
	assert.equal(unfinishedUpdates[0]!.status, "failed", "unfinished tool call without result must never be marked completed");
	assert.notEqual(unfinishedUpdates[0]!.status, "completed");

	await acp.stop();
});
