import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CORE_VERSION, isJsonObject, type JsonObject, type JsonValue } from "@freehandts/core";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));

function object(value: JsonValue | undefined): JsonObject {
	assert.ok(isJsonObject(value), JSON.stringify(value));
	return value;
}
function array(value: JsonValue | undefined): JsonObject[] {
	assert.ok(Array.isArray(value) && value.every(isJsonObject));
	return value;
}
function sessionId(frame: JsonObject): string {
	const id = object(frame.result).sessionId;
	assert.equal(typeof id, "string");
	assert.ok(typeof id === "string");
	return id;
}
function errorCode(frame: JsonObject, code: number, id?: string) {
	const error = object(frame.error);
	assert.equal(error.code, code, JSON.stringify(frame));
	if (id) assert.deepEqual(error.data, { sessionId: id });
}
function update(frame: JsonObject): JsonObject | undefined {
	return frame.method === "session/update" ? object(object(frame.params).update) : undefined;
}

async function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fht-acp-test-")));
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home);
	mkdirSync(cwd);
	let callSequence = 0;
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const raw: unknown = JSON.parse(Buffer.concat(chunks).toString());
		assert.ok(isJsonObject(raw));
		const input = array(raw.input);
		const userIndex = input.findLastIndex((item) => item.role === "user");
		const text = JSON.stringify(input[userIndex]?.content);
		if (text.includes("REFUSAL_FIXTURE")) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const send = (ev: JsonObject) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
			const output: JsonObject[] = [
				{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Cannot assist with that request." }] },
			];
			for (const item of output) send({ type: "response.output_item.done", item });
			send({ type: "response.completed", response: { id: "resp_refusal", model: raw.model, status: "completed", output,
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
			res.end();
			return;
		}
		if (text.includes("MODEL_ERROR_FIXTURE") || text.includes("AUTH_ERROR_FIXTURE")) {
			const auth = text.includes("AUTH_ERROR_FIXTURE");
			res.writeHead(auth ? 401 : 400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: auth ? "Fixture credentials rejected" : "Fixture model rejected the request" } }));
			return;
		}
		const tool = text.includes("TOOL_FIXTURE") && !input.slice(userIndex + 1).some((item) => item.type === "function_call_output");
		const slow = text.includes("SLOW_FIXTURE");
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (ev: JsonObject) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
		if (slow && !tool) {
			send({ type: "response.output_text.delta", delta: "Waiting" });
			const timer = setInterval(() => send({ type: "response.output_text.delta", delta: "." }), 100);
			res.once("close", () => clearInterval(timer));
			return;
		}
		const output: JsonObject[] = tool
			? [{ type: "function_call", call_id: `call_fixture_${++callSequence}`, name: "bash", arguments: JSON.stringify({
				command: slow ? `sleep 20 & child=$!; printf 'child=%s\\n' "$child"; wait "$child"` : "printf 'first\\n'; sleep 0.2; printf 'second\\n'; sleep 0.2; printf 'third\\n'",
			}) }]
			: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture reply" }] }];
		if (tool && !slow) output.push({
			type: "function_call", call_id: `call_fixture_${++callSequence}`, name: "view_image",
			arguments: JSON.stringify({ path: "relative.png" }),
		});
		if (!tool) send({ type: "response.output_text.delta", delta: "Fixture reply" });
		for (const item of output) send({ type: "response.output_item.done", item });
		send({ type: "response.completed", response: { id: "resp_fixture", model: raw.model, status: "completed", output,
			usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } });
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	writeFileSync(join(home, "config.json"), JSON.stringify({
		provider: "openai-responses", auth: "none", api_base: `http://127.0.0.1:${address.port}/v1`,
		model: "gpt-6.1-sol", reasoning_effort: "medium", sandbox: "host", context_window: 128000,
	}));
	writeFileSync(join(home, "models.json"), JSON.stringify({ models: { "gpt-6.1-sol": { context_window: 128000 }, "gpt-6.1": { context_window: 128000 } } }));
	const env = {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		HOME: root,
		FREEHANDTS_HOME: home,
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
		NO_PROXY: "127.0.0.1,localhost",
	};
	const children = new Set<ReturnType<typeof spawn>>();
	t.after(async () => {
		for (const child of children) child.kill("SIGKILL");
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
		rmSync(root, { force: true, recursive: true });
	});
	function start() {
		const child = spawn(process.execPath, [cli, "acp", "--sandbox", "host"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		children.add(child);
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
		const frames: JsonObject[] = [];
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		let malformed: string | undefined;
		const frameWaiters = new Set<() => void>();
		const notifyFrameWaiters = () => {
			for (const wake of [...frameWaiters]) wake();
		};
		lines.on("line", (line) => {
			try {
				const parsed: unknown = JSON.parse(line);
				if (!isJsonObject(parsed) || parsed.jsonrpc !== "2.0") throw new Error("invalid frame");
				frames.push(parsed);
			} catch { malformed = line; }
			notifyFrameWaiters();
		});
		const exit = once(child, "close");
		void exit.then(() => {
			children.delete(child);
			notifyFrameWaiters();
		});
		let next = 0;
		const write = (message: JsonObject) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
		const wait = async (predicate: (frame: JsonObject) => boolean, from = 0) => {
			const deadline = performance.now() + 10000;
			for (;;) {
				assert.equal(malformed, undefined);
				const frame = frames.slice(from).find(predicate);
				if (frame) return frame;
				const remainingMs = deadline - performance.now();
				assert.ok(remainingMs > 0 && child.exitCode === null, `Timed out awaiting frame: ${stderr}\n${JSON.stringify(frames.slice(from))}`);
				await new Promise<void>((resolve) => {
					const onWake = () => {
						clearTimeout(timer);
						frameWaiters.delete(onWake);
						resolve();
					};
					const timer = setTimeout(onWake, Math.min(50, Math.max(1, remainingMs)));
					frameWaiters.add(onWake);
				});
			}
		};
		const send = (method: string, params: JsonObject = {}) => {
			const id = ++next;
			write({ id, method, params });
			return { id, result: wait((frame) => frame.id === id) };
		};
		const request = (method: string, params: JsonObject = {}) => send(method, params).result;
		const notify = (method: string, params: JsonObject = {}) => write({ method, params });
		const initialize = () => request("initialize", { protocolVersion: 65535, clientCapabilities: { _meta: { terminal_output: true } } });
		const newSession = async () => sessionId(await request("session/new", { cwd, mcpServers: [] }));
		const prompt = (sessionId: string, text: string) => send("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
		const stop = async () => {
			child.stdin.end();
			assert.deepEqual(await exit, [0, null], stderr);
			assert.equal(malformed, undefined);
		};
		return { frames, send, request, notify, initialize, newSession, prompt, wait, stop, write };
	}
	return { start, cwd, env };
}

test("ACP initialization, silent notifications, sessions and config", { timeout: 30000 }, async (t) => {
	const f = await fixture(t);
	const c = f.start();
	errorCode(await c.request("session/list"), -32600);
	assert.equal(object((await c.initialize()).result).protocolVersion, 1);
	errorCode(await c.request("session/delete", { sessionId: "unknown" }), -32601);
	errorCode(await c.request("_custom/unknown"), -32601);
	const count = c.frames.length;
	c.notify("session/cancel", { sessionId: "unknown" });
	c.notify("$/cancel_request", { requestId: 999 });
	c.notify("mcp/message");
	c.write({ id: 999, result: {} });
	await delay(100);
	assert.equal(c.frames.length, count);
	const first = await c.request("session/new", { cwd: f.cwd, mcpServers: [{ name: "fixture", command: "unused", args: [], env: [{ name: "SECRET", value: "SECRET_UNIQUE_VALUE" }] }] });
	const id = sessionId(first);
	const second = await c.newSession();
	assert.notEqual(id, second);
	await c.wait((frame) => update(frame)?.sessionUpdate === "available_commands_update");
	assert.ok(!JSON.stringify(c.frames).includes("SECRET_UNIQUE_VALUE"));
	const options = array(object(first.result).configOptions);
	assert.deepEqual(options.map((option) => option.id), ["model", "thought_level"]);
	for (const [configId, value] of [["thought_level", "high"], ["model", "gpt-6.1"]]) {
		const changed = await c.request("session/set_config_option", { sessionId: id, configId, value });
		const all = array(object(changed.result).configOptions);
		assert.equal(all.length, 2);
		assert.equal(all.find((item) => item.id === configId)?.currentValue, value);
	}
	for (const [configId, value] of [["unknown", "high"], ["thought_level", "invalid"], ["model", "invalid"]]) {
		errorCode(await c.request("session/set_config_option", { sessionId: id, configId, value }), -32602);
	}
	errorCode(await c.request("session/set_config_option", { sessionId: "unknown", configId: "model", value: "gpt-6.1" }), -32002, "unknown");
	await c.stop();
});

test("ACP live bash output, usage, concurrent prompts, replay and close", { timeout: 30000 }, async (t) => {
	const f = await fixture(t);
	const c = f.start();
	await c.initialize();
	const id = await c.newSession();
	const start = c.frames.length;
	const turn = c.prompt(id, "TOOL_FIXTURE");
	await c.wait((frame) => update(frame)?.sessionUpdate === "tool_call", start);
	errorCode(await c.prompt(id, "concurrent").result, -32600);
	assert.equal(object((await turn.result).result).stopReason, "end_turn");
	const updates = c.frames.slice(start).map(update).filter((item) => item !== undefined);
	assert.ok(updates.some((item) => item.sessionUpdate === "agent_message_chunk"));
	assert.ok(updates.some((item) => item.sessionUpdate === "usage_update"));
	const live = updates.filter((item) => item.status === "in_progress" && isJsonObject(item._meta) && isJsonObject(item._meta.terminal_output));
	assert.ok(live.length >= 2, JSON.stringify(updates));
	assert.match(live.map((item) => object(object(item._meta).terminal_output).data).join(""), /first[\s\S]*second/);
	assert.ok(updates.some((item) => isJsonObject(item._meta) && isJsonObject(item._meta.terminal_exit) && item._meta.terminal_exit.exit_code === 0));
	assert.ok(array(object((await c.request("session/list", { cwd: f.cwd })).result).sessions).some((item) => item.sessionId === id));
	assert.deepEqual(object((await c.request("session/list", { cwd: join(f.cwd, "missing") })).result).sessions, []);
	errorCode(await c.request("session/list", { cursor: "bogus" }), -32602);
	await c.stop();
	const restored = f.start();
	await restored.initialize();
	const load = restored.send("session/load", { sessionId: id, cwd: f.cwd, mcpServers: [] });
	await load.result;
	const history = (frame: JsonObject) => ["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(update(frame)?.sessionUpdate));
	const responseAt = restored.frames.findIndex((frame) => frame.id === load.id);
	assert.ok(restored.frames.slice(0, responseAt).some((frame) => update(frame)?.sessionUpdate === "user_message_chunk"));
	assert.ok(restored.frames.slice(0, responseAt).some((frame) => update(frame)?.sessionUpdate === "agent_message_chunk"));
	const imageCall = restored.frames.slice(0, responseAt).map(update).find((item) => item?.sessionUpdate === "tool_call" && item.kind === "read");
	assert.ok(imageCall);
	assert.deepEqual(imageCall.locations, [{ path: join(f.cwd, "relative.png") }]);
	await delay(50);
	assert.ok(!restored.frames.slice(responseAt + 1).some(history));
	const resumeAt = restored.frames.length;
	assert.ok((await restored.request("session/resume", { sessionId: id, cwd: f.cwd })).result);
	assert.ok(!restored.frames.slice(resumeAt).some(history));
	for (const sessionId of [id, id, "unknown"]) assert.deepEqual((await restored.request("session/close", { sessionId })).result, {});
	const closedConfig = { sessionId: id, configId: "thought_level", value: "high" };
	errorCode(await restored.prompt(id, "closed").result, -32002, id);
	errorCode(await restored.request("session/set_config_option", closedConfig), -32002, id);
	for (const method of ["session/load", "session/resume"]) {
		errorCode(await restored.request(method, { sessionId: id, cwd: join(f.cwd, "missing"), mcpServers: [] }), -32602);
		errorCode(await restored.prompt(id, "still closed").result, -32002, id);
		const at = restored.frames.length;
		const reopened = restored.send(method, { sessionId: id, cwd: f.cwd, mcpServers: [] });
		assert.ok((await reopened.result).result);
		const responseIndex = restored.frames.findIndex((frame) => frame.id === reopened.id);
		assert.equal(restored.frames.slice(at, responseIndex).some(history), method === "session/load");
		errorCode(await restored.request(method, { sessionId: id, cwd: join(f.cwd, "missing"), mcpServers: [] }), -32602);
		assert.ok((await restored.request("session/set_config_option", closedConfig)).result);
		assert.equal(object((await restored.prompt(id, "reopened").result).result).stopReason, "end_turn");
		assert.deepEqual((await restored.request("session/close", { sessionId: id })).result, {});
	}
	await restored.stop();
});

test("ACP surfaces model errors and maps rejected credentials to authentication required", { timeout: 30000 }, async (t) => {
	const f = await fixture(t);
	const c = f.start();
	await c.initialize();
	const id = await c.newSession();
	const model = await c.prompt(id, "MODEL_ERROR_FIXTURE").result;
	errorCode(model, -32603);
	assert.equal(String(object(model.error).message), "Freehand could not complete the request.");
	const auth = await c.prompt(id, "AUTH_ERROR_FIXTURE").result;
	errorCode(auth, -32000);
	assert.match(String(object(auth.error).message), /Fixture credentials rejected/);
	await c.stop();

	// Pre-request NeedLoginError (e.g. keyless cloud preset) also maps to -32000 with actionable message.
	writeFileSync(join(f.env.FREEHANDTS_HOME, "config.json"), JSON.stringify({
		provider: "openai-responses",
		auth: "api_key",
		api_base: "https://demo.openai.azure.com/openai/v1",
		api_key_env: "AZURE_OPENAI_API_KEY",
		model: "gpt-6-astra",
		sandbox: "host",
	}));
	const c2 = f.start();
	await c2.initialize();
	const id2 = await c2.newSession();
	const preAuth = await c2.prompt(id2, "Hello").result;
	errorCode(preAuth, -32000);
	assert.match(String(object(preAuth.error).message), /No key for Azure OpenAI/i);
	await c2.stop();
});

test("ACP cancels in-flight text and bash, closes tools, and exits on EOF", { timeout: 30000 }, async (t) => {
	const f = await fixture(t);
	const c = f.start();
	await c.initialize();
	const id = await c.newSession();
	for (const method of ["session/cancel", "$/cancel_request", "session/close"]) {
		const start = c.frames.length;
		const turn = c.prompt(id, method === "$/cancel_request" ? "SLOW_FIXTURE" : "SLOW_FIXTURE TOOL_FIXTURE");
		await c.wait((frame) => update(frame)?.sessionUpdate === (method === "$/cancel_request" ? "agent_message_chunk" : "tool_call"), start);
		if (method === "session/close") assert.deepEqual((await c.request(method, { sessionId: id })).result, {});
		else c.notify(method, method === "session/cancel" ? { sessionId: id } : { requestId: turn.id });
		assert.equal(object((await turn.result).result).stopReason, "cancelled");
		const end = c.frames.findIndex((frame) => frame.id === turn.id);
		if (method !== "$/cancel_request") assert.ok(c.frames.slice(start, end).some((frame) => update(frame)?.status === "failed"));
		await delay(250);
		assert.ok(!c.frames.slice(end + 1).some(update));
	}
	errorCode(await c.prompt(id, "closed").result, -32002, id);
	const next = await c.newSession();
	const start = c.frames.length;
	const pending = c.prompt(next, "SLOW_FIXTURE TOOL_FIXTURE");
	const tail = await c.wait((frame) => {
		const meta = update(frame)?._meta;
		return isJsonObject(meta) && isJsonObject(meta.terminal_output) && /child=\d+/.test(String(meta.terminal_output.data));
	}, start);
	const output = object(object(update(tail)?._meta).terminal_output).data;
	const pid = Number(/child=(\d+)/.exec(String(output))?.[1]);
	assert.ok(Number.isInteger(pid) && pid > 0);
	const rejected = assert.rejects(pending.result);
	await c.stop();
	await rejected;
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("ACP cold initialize latency and help", { timeout: 30000 }, async (t) => {
	const f = await fixture(t);
	const noopMjs = join(f.cwd, ".acp-esm-baseline.mjs");
	writeFileSync(noopMjs, "process.stdout.write('ok\\n');\n", "utf8");
	const bareSamples: number[] = [];
	const samples: number[] = [];
	for (let i = 0; i < 7; i++) {
		const bareStart = performance.now();
		const bare = spawn(process.execPath, [noopMjs], {
			cwd: f.cwd,
			env: f.env,
			stdio: ["ignore", "pipe", "ignore"],
		});
		await once(bare.stdout, "data");
		bareSamples.push(performance.now() - bareStart);
		await once(bare, "close");

		const start = performance.now();
		const c = f.start();
		await c.initialize();
		samples.push(performance.now() - start);
		await c.stop();
	}
	rmSync(noopMjs, { force: true });
	const bareMedian = [...bareSamples].sort((a, b) => a - b)[3];
	const median = [...samples].sort((a, b) => a - b)[3];
	assert.ok(bareMedian !== undefined && median !== undefined);
	const budgetMs = Math.max(250, bareMedian + 150);
	t.diagnostic(
		`bare esm samples: ${bareSamples.map((n) => n.toFixed(1)).join(", ")} ms (median ${bareMedian.toFixed(1)} ms); ` +
			`cold initialize samples: ${samples.map((n) => n.toFixed(1)).join(", ")} ms (median ${median.toFixed(1)} ms, budget ${budgetMs.toFixed(1)} ms)`,
	);
	assert.ok(median <= budgetMs, `ACP cold initialize median ${median.toFixed(1)}ms exceeded budget ${budgetMs.toFixed(1)}ms (bare esm median ${bareMedian.toFixed(1)}ms)`);
	assert.match(execFileSync(process.execPath, [cli, "acp", "--help"], { encoding: "utf8", env: f.env }), /Usage: fht acp/);
	assert.match(execFileSync(process.execPath, [cli, "--sandbox", "host", "acp", "--help"], { encoding: "utf8", env: f.env }), /Usage: fht acp/);

	// Verify exact CORE_VERSION, invalid ACP option exit code, and concurrent first-session runtime load
	const badFlag = spawn(process.execPath, [cli, "acp", "--bogus", "1"], { cwd: f.cwd, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
	let badStderr = "";
	badFlag.stderr.setEncoding("utf8").on("data", (d: string) => { badStderr += d; });
	const [badCode] = await once(badFlag, "close");
	assert.equal(badCode, 2);
	assert.match(badStderr, /Invalid ACP option: --bogus/);

	const c = f.start();
	const initResp = await c.initialize();
	assert.equal(object(object(initResp.result).agentInfo).version, CORE_VERSION);
	// Fire concurrent session/new and session/list before runtime is loaded
	const pNew = c.send("session/new", { cwd: f.cwd, mcpServers: [] });
	const pList = c.send("session/list", { cwd: f.cwd });
	const [rNew, rList] = await Promise.all([pNew.result, pList.result]);
	assert.ok(sessionId(rNew));
	assert.ok(Array.isArray(object(rList.result).sessions));

	// Refusal stop emits result.summary as agent_message_chunk alongside stopReason: refusal
	const sid = sessionId(rNew);
	const refusalCall = c.send("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "REFUSAL_FIXTURE" }] });
	const refusalResp = await refusalCall.result;
	assert.equal(object(refusalResp.result).stopReason, "refusal");
	const chunks = c.frames
		.map(update)
		.filter((u): u is JsonObject => Boolean(u && u.sessionUpdate === "agent_message_chunk"))
		.map((u) => object(u.content).text)
		.filter((v): v is string => typeof v === "string");
	assert.ok(chunks.some((text) => /safety classifier declined/i.test(text)), JSON.stringify(chunks));
	await c.stop();
});
