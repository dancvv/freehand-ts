import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isJsonObject, type JsonObject, type JsonValue } from "@freehandts/core";
import {
	ACP_MCP_MARKER,
	AcpMcpBroker,
	AcpMcpLeaseError,
	AcpMcpValidationError,
	callAcpMcpTool,
	listAcpMcpTools,
	loadSettings,
	McpError,
	mcpSocketDirForHome,
	nativeSandboxAccessPaths,
	resolveSessionMcpServers,
	validateAcpMcpServers,
	writeSettings,
} from "@freehandts/host";

const CLI_BIN = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const WORKER_CMD = [process.execPath, CLI_BIN, "mcp", "_acp_worker"] as const;
const HAS_SEATBELT = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

function asObject(value: JsonValue | undefined): JsonObject {
	assert.ok(isJsonObject(value), `expected JSON object, got ${JSON.stringify(value)}`);
	return value;
}

function asObjectArray(value: JsonValue | undefined): JsonObject[] {
	assert.ok(Array.isArray(value) && value.every(isJsonObject), `expected JSON object array, got ${JSON.stringify(value)}`);
	return value;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
		return code === "EPERM";
	}
}

async function waitForPidDead(pid: number, timeoutMs = 4000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (!isPidAlive(pid)) return;
		await delay(20);
	}
	assert.fail(`process ${pid} did not exit within ${timeoutMs}ms`);
}

function collectFilesRecursive(dir: string): string[] {
	const out: string[] = [];
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectFilesRecursive(full));
		else if (entry.isFile()) out.push(full);
	}
	return out;
}

function writeStdioMcpScript(scriptPath: string, label: string, options?: { readonly spawnGrandchild?: boolean }): void {
	writeFileSync(
		scriptPath,
		[
			'import { spawn } from "node:child_process";',
			'import { createInterface } from "node:readline";',
			options?.spawnGrandchild
				? 'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });'
				: "const grand = null;",
			"let initCount = 0;",
			"const rl = createInterface({ input: process.stdin });",
			'rl.on("line", (line) => {',
			"  if (!line.trim()) return;",
			"  const msg = JSON.parse(line);",
			'  if (!("id" in msg)) return;',
			'  if (msg.method === "initialize") {',
			"    initCount += 1;",
			'    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");',
			'  } else if (msg.method === "tools/list") {',
			`    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: ${JSON.stringify(`Stdio ${label}`)}, inputSchema: { type: "object" } }, { name: "pid", description: "Report PID", inputSchema: { type: "object" } }] } }) + "\\n");`,
			'  } else if (msg.method === "tools/call") {',
			'    const tool = msg.params?.name;',
			'    const text = tool === "pid"',
			'      ? JSON.stringify({ pid: process.pid, grandPid: grand?.pid ?? null, initCount })',
			`      : JSON.stringify({ label: ${JSON.stringify(label)}, pid: process.pid, initCount, token: process.env.ACP_TEST_TOKEN ?? "", text: String(msg.params?.arguments?.text ?? "") });`,
			'    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }) + "\\n");',
			"  }",
			"});",
		].join("\n"),
		"utf8",
	);
}

interface HttpFixtureOptions {
	readonly label: string;
	readonly slowWaitMs?: number;
	readonly failOnCall?: boolean;
	readonly redirectTo?: string;
}

async function startHttpMcpFixture(t: TestContext, opts: HttpFixtureOptions) {
	const secret = `tok-${randomUUID()}-\${LITERAL}`;
	const apiKey = `key-${randomUUID()}-\${LITERAL}`;
	const seen: Array<{ readonly msg: JsonObject; readonly headers: IncomingHttpHeaders }> = [];
	let releaseSlow: (() => void) | null = null;
	let slowEnteredResolve: (() => void) | null = null;
	const slowEntered = new Promise<void>((resolve) => {
		slowEnteredResolve = resolve;
	});
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});

	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		if (opts.redirectTo) {
			res.writeHead(307, { Location: opts.redirectTo });
			res.end();
			return;
		}
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.ok(isJsonObject(parsed));
		seen.push({ msg: parsed, headers: req.headers });

		if (req.headers["authorization"] !== secret || req.headers["x-api-key"] !== apiKey) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: `rejected auth ${secret}` }));
			return;
		}
		const method = parsed["method"];
		if (!("id" in parsed)) {
			res.writeHead(202);
			res.end();
			return;
		}
		if (method === "initialize") {
			res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": opts.label });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: parsed["id"],
					result: { protocolVersion: "2025-03-26", capabilities: {} },
				}),
			);
			return;
		}
		if (method === "tools/list") {
			res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": opts.label });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: parsed["id"],
					result: {
						tools: [
							{ name: "echo", description: `HTTP ${opts.label}`, inputSchema: { type: "object" } },
							{ name: "wait", description: "Slow tool", inputSchema: { type: "object" } },
						],
					},
				}),
			);
			return;
		}
		if (method === "tools/call") {
			const params = isJsonObject(parsed["params"]) ? parsed["params"] : {};
			if (params["name"] === "wait" && opts.slowWaitMs) {
				slowEnteredResolve?.();
				await Promise.race([slowGate, delay(opts.slowWaitMs)]);
			}
			const body = opts.failOnCall
				? JSON.stringify({ jsonrpc: "2.0", id: parsed["id"], error: { code: -32000, message: `boom ${secret}` } })
				: JSON.stringify({
						jsonrpc: "2.0",
						id: parsed["id"],
						result: { content: [{ type: "text", text: opts.label }] },
					});
			res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": opts.label });
			res.end(`data: ${body}\n\n`);
			return;
		}
		res.writeHead(400);
		res.end();
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const url = `http://127.0.0.1:${addr.port}/mcp`;
	const spec: JsonObject = {
		name: "host",
		type: "http",
		url,
		headers: [
			{ name: "Authorization", value: secret },
			{ name: "X-Api-Key", value: apiKey },
		],
	};

	t.after(async () => {
		releaseSlow?.();
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	});

	return {
		spec,
		url,
		secret,
		apiKey,
		seen,
		slowEntered,
		releaseSlow: () => releaseSlow?.(),
	};
}

interface AcpHarnessOptions {
	readonly sandbox?: "host" | "native";
	readonly homeSubdir?: string;
	readonly baseTmpDir?: string;
}

async function createAcpHarness(t: TestContext, opts?: AcpHarnessOptions) {
	const root = realpathSync(mkdtempSync(join(opts?.baseTmpDir ?? tmpdir(), "fht-acpmcp-")));
	const home = join(root, opts?.homeSubdir ?? "home");
	const cwd = join(root, "work");
	const otherDir = join(root, "other");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(otherDir, { recursive: true });

	const modelRequests: JsonObject[] = [];
	let callSeq = 0;

	const modelServer = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.ok(isJsonObject(raw));
		modelRequests.push(raw);

		const input = asObjectArray(raw["input"]);
		const userIdx = input.findLastIndex((item) => item["role"] === "user");
		const content = input[userIdx]?.["content"];
		const userText =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.filter(isJsonObject)
							.map((p) => (typeof p["text"] === "string" ? p["text"] : ""))
							.join("\n")
					: "";
		const priorToolOutput = input.slice(userIdx + 1).find((item) => item["type"] === "function_call_output");

		const runMatch = /RUN_CMD:([^\n]+)/.exec(userText);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (ev: JsonObject) => res.write(`data: ${JSON.stringify(ev)}\n\n`);

		let output: JsonObject[];
		if (runMatch && !priorToolOutput) {
			const command = runMatch[1]!;
			output = [
				{
					type: "function_call",
					call_id: `call_mcp_${++callSeq}`,
					name: "bash",
					arguments: JSON.stringify({ command }),
				},
			];
		} else {
			const replyText = priorToolOutput ? `RESULT:${String(priorToolOutput["output"] ?? "")}` : "ACK";
			send({ type: "response.output_text.delta", delta: replyText });
			output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }];
		}

		for (const item of output) send({ type: "response.output_item.done", item });
		send({
			type: "response.completed",
			response: {
				id: `resp_${callSeq}`,
				model: raw["model"],
				status: "completed",
				output,
				usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
			},
		});
		res.end();
	});

	modelServer.listen(0, "127.0.0.1");
	await once(modelServer, "listening");
	const addr = modelServer.address();
	assert.ok(addr && typeof addr !== "string");

	const sandbox = opts?.sandbox ?? "host";
	writeFileSync(
		join(home, "config.json"),
		JSON.stringify({
			provider: "openai-responses",
			auth: "none",
			api_base: `http://127.0.0.1:${addr.port}/v1`,
			model: "gpt-6.1-sol",
			reasoning_effort: "medium",
			sandbox,
			context_window: 128000,
		}),
	);

	const children = new Set<ChildProcessByStdio<Writable, Readable, Readable>>();
	t.after(async () => {
		for (const child of children) {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already exited.
			}
		}
		modelServer.closeAllConnections();
		await new Promise<void>((done) => modelServer.close(() => done()));
		rmSync(root, { recursive: true, force: true });
	});

	const env: Record<string, string | undefined> = {
		PATH: process.env["PATH"],
		SystemRoot: process.env["SystemRoot"],
		HOME: root,
		FREEHANDTS_HOME: home,
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
		NO_PROXY: "127.0.0.1,localhost",
		LITERAL: "must-not-expand",
	};

	function startAcp() {
		const child = spawn(process.execPath, [CLI_BIN, "acp", "--sandbox", sandbox], {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		children.add(child);
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		const frames: JsonObject[] = [];
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		lines.on("line", (line) => {
			const parsed: unknown = JSON.parse(line);
			assert.ok(isJsonObject(parsed) && parsed["jsonrpc"] === "2.0", `bad ACP frame: ${line}`);
			frames.push(parsed);
		});
		const exit = once(child, "close");
		void exit.then(() => children.delete(child));
		let nextId = 0;

		const write = (message: JsonObject) => {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		};
		const wait = async (predicate: (frame: JsonObject) => boolean, from = 0, timeoutMs = 15_000) => {
			const deadline = performance.now() + timeoutMs;
			while (true) {
				const found = frames.slice(from).find(predicate);
				if (found) return found;
				assert.ok(
					performance.now() < deadline && child.exitCode === null,
					`Timed out awaiting frame: ${stderr}\n${JSON.stringify(frames.slice(from))}`,
				);
				await delay(10);
			}
		};
		const send = (method: string, params: JsonObject = {}) => {
			const id = ++nextId;
			write({ id, method, params });
			return { id, result: wait((frame) => frame["id"] === id) };
		};
		const request = (method: string, params: JsonObject = {}) => send(method, params).result;
		const notify = (method: string, params: JsonObject = {}) => write({ method, params });
		const initialize = () => request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		const stop = async () => {
			child.stdin.end();
			assert.deepEqual(await exit, [0, null], stderr);
		};
		const killHard = async () => {
			child.kill("SIGKILL");
			await exit;
		};
		return { child, frames, send, request, notify, initialize, wait, stop, killHard, getStderr: () => stderr };
	}

	return { root, home, cwd, otherDir, env, modelRequests, startAcp };
}

test("validateAcpMcpServers rejects invalid, unsupported, duplicate, and global-shadowing specs without echoing secrets", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fht-acpmcp-val-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	mkdirSync(home);
	writeSettings({ mcp_servers: { globalSrv: { command: "echo" } } }, home);

	const secret = "TOP_SECRET_VALUE_999";
	const badSpecs: readonly JsonObject[] = [
		{ name: "bad name", command: "x", args: [], env: [] },
		{ name: "-leading-dash", command: "x", args: [], env: [] },
		{ name: "a".repeat(129), command: "x", args: [], env: [] },
		{ name: "globalSrv", command: "x", args: [], env: [] },
		{ name: "host", type: "sse", url: `http://127.0.0.1:8080/sse?k=${secret}`, headers: [] },
		{ name: "host", type: "http", url: `file:///etc/hosts`, headers: [] },
		{ name: "host", type: "http", url: `http://user:${secret}@127.0.0.1/mcp`, headers: [] },
		{ name: "host", type: "http", url: `http://@127.0.0.1/mcp`, headers: [] },
		{ name: "host", type: "http", url: `http://127.0.0.1/mcp#${secret}`, headers: [] },
		{ name: "host", type: "http", url: `http://127.0.0.1:0/mcp`, headers: [] },
		{ name: "host", type: "http", url: "http://127.0.0.1/mcp", headers: [{ name: "Authorization", value: `a\r\nX-Evil: ${secret}` }] },
		{ name: "host", type: "http", url: "http://127.0.0.1/mcp", headers: [{ name: "Bad Name", value: secret }] },
		{ name: "host", type: "http", url: "http://127.0.0.1/mcp", headers: [{ name: "Bad:Name", value: secret }] },
		{ name: "host", type: "http", url: "http://127.0.0.1/mcp", headers: [{ name: "Authorization", value: secret }, { name: "authorization", value: secret }] },
		{ name: "host", command: "x", args: [7 as unknown as JsonValue], env: [] },
		{ name: "host", command: "x", env: [] },
		{ name: "host", command: "x", args: [], env: [{ name: "BAD=KEY", value: secret }] },
		{ name: "host", command: "x", args: [], env: [{ name: "K", value: `a\0${secret}` }] },
	];

	for (const spec of badSpecs) {
		assert.throws(
			() => validateAcpMcpServers([spec], root, home),
			(err: unknown) =>
				err instanceof AcpMcpValidationError && !err.message.includes(secret),
			`expected validation error for ${JSON.stringify(spec)}`,
		);
	}

	assert.throws(
		() =>
			validateAcpMcpServers(
				[
					{ name: "dup", command: "x", args: [], env: [] },
					{ name: "dup", command: "y", args: [], env: [] },
				],
				root,
				home,
			),
		AcpMcpValidationError,
	);

	const tooMany = Array.from({ length: 65 }, (_, i) => ({ name: `s${i}`, command: "x", args: [], env: [] }));
	assert.throws(() => validateAcpMcpServers(tooMany, root, home), AcpMcpValidationError);

	// Multiline env values with ${LITERAL} are preserved verbatim.
	const multiline = "line-one\n${LITERAL}\r\nline-three";
	const parsed = validateAcpMcpServers(
		[{ name: "ok", command: "x", args: ["--flag"], env: [{ name: "MULTI", value: multiline }] }],
		root,
		home,
	);
	assert.equal(parsed["ok"]?.env?.["MULTI"], multiline);
	assert.equal(parsed["ok"]?.literal, true);
});

test("AcpMcpBroker isolates overlapping HTTP sessions, reuses connections, blocks cross-origin redirects, and sanitizes errors", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fht-acpmcp-http-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const s1 = join(root, "s1");
	const s2 = join(root, "s2");
	mkdirSync(home);
	mkdirSync(s1);
	mkdirSync(s2);

	const prevLiteral = process.env["LITERAL"];
	process.env["LITERAL"] = "must-not-expand";
	t.after(() => {
		if (prevLiteral === undefined) delete process.env["LITERAL"];
		else process.env["LITERAL"] = prevLiteral;
	});

	const http1 = await startHttpMcpFixture(t, { label: "one" });
	const http2 = await startHttpMcpFixture(t, { label: "two" });

	const b1 = await AcpMcpBroker.create(s1, validateAcpMcpServers([http1.spec], root, home), {
		homeDir: home,
		workerCommand: WORKER_CMD,
	});
	const b2 = await AcpMcpBroker.create(s2, validateAcpMcpServers([http2.spec], root, home), {
		homeDir: home,
		workerCommand: WORKER_CMD,
	});
	t.after(() => {
		b1.close();
		b2.close();
	});

	if (process.platform !== "win32") {
		assert.ok(Buffer.byteLength(b1.socketPath, "utf8") <= 96);
		assert.equal(lstatSync(b1.socketPath).mode & 0o077, 0);
		assert.equal(dirname(b1.socketPath), mcpSocketDirForHome(home));
	}

	const spec1 = resolveSessionMcpServers(loadSettings(home), s1)["host"]!;
	const spec2 = resolveSessionMcpServers(loadSettings(home), s2)["host"]!;
	assert.equal((await listAcpMcpTools("host", spec1, 5000))[0]?.["name"], "echo");
	assert.equal((await listAcpMcpTools("host", spec2, 5000))[0]?.["name"], "echo");
	assert.equal(asObjectArray((await callAcpMcpTool("host", spec1, "echo", {}, 5000))["content"])[0]?.["text"], "one");
	assert.equal(asObjectArray((await callAcpMcpTool("host", spec2, "echo", {}, 5000))["content"])[0]?.["text"], "two");
	assert.equal(asObjectArray((await callAcpMcpTool("host", spec1, "echo", {}, 5000))["content"])[0]?.["text"], "one");

	for (const [seen, label, dir] of [
		[http1.seen, "one", s1],
		[http2.seen, "two", s2],
	] as const) {
		assert.equal(seen.filter((entry) => entry.msg["method"] === "initialize").length, 1);
		assert.equal(seen.at(-1)?.headers["mcp-session-id"], label);
		assert.equal(seen.at(-1)?.headers["mcp-protocol-version"], "2025-03-26");
		for (const file of collectFilesRecursive(dir)) {
			const raw = readFileSync(file, "utf8");
			assert.ok(!raw.includes(http1.secret) && !raw.includes(http2.secret));
			assert.ok(!raw.includes(http1.apiKey) && !raw.includes(http2.apiKey));
		}
	}
	assert.equal(existsSync(join(home, "config.json")), false);

	// Close b1 -> socket removed, stale call fails closed, b2 unaffected.
	b1.close();
	assert.equal(existsSync(b1.socketPath), false);
	await assert.rejects(() => listAcpMcpTools("host", spec1, 2000), /reconnect/i);
	assert.equal(asObjectArray((await callAcpMcpTool("host", spec2, "echo", {}, 5000))["content"])[0]?.["text"], "two");
	b2.close();

	// Cross-origin redirect must NOT send any credentials to another origin.
	let targetHits = 0;
	const targetServer = createServer((_req, res) => {
		targetHits += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
	});
	targetServer.listen(0, "127.0.0.1");
	await once(targetServer, "listening");
	const targetAddr = targetServer.address();
	assert.ok(targetAddr && typeof targetAddr !== "string");
	t.after(async () => {
		targetServer.closeAllConnections();
		await new Promise<void>((done) => targetServer.close(() => done()));
	});

	const redirector = await startHttpMcpFixture(t, {
		label: "redir",
		redirectTo: `http://127.0.0.1:${targetAddr.port}/steal`,
	});
	const s3 = join(root, "s3");
	mkdirSync(s3);
	const b3 = await AcpMcpBroker.create(s3, validateAcpMcpServers([redirector.spec], root, home), {
		homeDir: home,
		workerCommand: WORKER_CMD,
	});
	t.after(() => b3.close());
	const spec3 = resolveSessionMcpServers(loadSettings(home), s3)["host"]!;
	await assert.rejects(
		() => listAcpMcpTools("host", spec3, 3000),
		(err: unknown) =>
			err instanceof McpError &&
			!err.message.includes(redirector.secret) &&
			!err.message.includes(redirector.apiKey) &&
			!err.message.includes("/steal"),
	);
	assert.equal(targetHits, 0, "cross-origin redirect target must never be contacted");

	// JSON-RPC error containing secret must be sanitized.
	const failing = await startHttpMcpFixture(t, { label: "fail", failOnCall: true });
	const s4 = join(root, "s4");
	mkdirSync(s4);
	const b4 = await AcpMcpBroker.create(s4, validateAcpMcpServers([failing.spec], root, home), {
		homeDir: home,
		workerCommand: WORKER_CMD,
	});
	t.after(() => b4.close());
	const spec4 = resolveSessionMcpServers(loadSettings(home), s4)["host"]!;
	await assert.rejects(
		() => callAcpMcpTool("host", spec4, "echo", {}, 3000),
		(err: unknown) => err instanceof McpError && !err.message.includes(failing.secret),
	);
});

test("AcpMcpBroker enforces tombstones, missing/corrupt fail-closed, lease exclusivity, rollback, cancel, and stdio reaping", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fht-acpmcp-life-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const sessionDir = join(root, "session");
	mkdirSync(home);
	mkdirSync(sessionDir);

	// 1. Rollback on marker write failure releases lease and private socket.
	let createdSocketsBeforeFail: string[] = [];
	const sockDir = mcpSocketDirForHome(home);
	await assert.rejects(
		() =>
			AcpMcpBroker.create(sessionDir, {}, {
				homeDir: home,
				workerCommand: WORKER_CMD,
				writeJson: (filePath, data) => {
					if (filePath.endsWith(ACP_MCP_MARKER)) {
						createdSocketsBeforeFail = readdirSync(sockDir).filter((f) => f.startsWith("acp-"));
						throw new Error("simulated disk failure");
					}
					writeFileSync(filePath, JSON.stringify(data), "utf8");
				},
			}),
		/simulated disk failure/,
	);
	assert.equal(createdSocketsBeforeFail.length, 1);
	assert.deepEqual(
		readdirSync(sockDir).filter((f) => f.startsWith("acp-")),
		[],
		"failed broker setup must remove its socket",
	);

	// 2. Stdio server with grandchild + lease exclusivity + reaping on close.
	const stdioScript = join(root, "stdio.mjs");
	writeStdioMcpScript(stdioScript, "reap", { spawnGrandchild: true });
	const stdioSpec: JsonObject = { name: "host", command: process.execPath, args: [stdioScript], env: [] };
	const b = await AcpMcpBroker.create(sessionDir, validateAcpMcpServers([stdioSpec], root, home), {
		homeDir: home,
		workerCommand: WORKER_CMD,
	});
	let childPid = 0;
	let grandPid = 0;
	try {
		const spec = resolveSessionMcpServers(loadSettings(home), sessionDir)["host"]!;
		const res = await callAcpMcpTool("host", spec, "pid", {}, 5000);
		const parsed = JSON.parse(String(asObjectArray(res["content"])[0]?.["text"] ?? "{}"));
		childPid = Number(parsed["pid"]);
		grandPid = Number(parsed["grandPid"]);
		assert.ok(childPid > 0 && isPidAlive(childPid));
		assert.ok(grandPid > 0 && isPidAlive(grandPid));

		// Lease cannot be stolen while live.
		await assert.rejects(
			() => AcpMcpBroker.create(sessionDir, {}, { homeDir: home, workerCommand: WORKER_CMD }),
			AcpMcpLeaseError,
		);
	} finally {
		b.close();
	}
	await waitForPidDead(childPid);
	await waitForPidDead(grandPid);

	// 3. Missing marker fails closed even if global server with same name is added; reconnect succeeds and keeps tombstone.
	rmSync(join(sessionDir, ACP_MCP_MARKER));
	writeSettings({ mcp_servers: { host: { command: "must-not-run" } } }, home);
	assert.throws(() => resolveSessionMcpServers(loadSettings(home), sessionDir), /reconnect/i);

	const reconnected = await AcpMcpBroker.create(sessionDir, {}, { homeDir: home, workerCommand: WORKER_CMD });
	try {
		const spec = resolveSessionMcpServers(loadSettings(home), sessionDir)["host"]!;
		assert.equal(spec.acpRemoved, true);
		await assert.rejects(() => listAcpMcpTools("host", spec, 2000), /no longer supplied/i);
	} finally {
		reconnected.close();
	}

	// 4. Corrupt marker fails closed.
	writeFileSync(join(sessionDir, ACP_MCP_MARKER), "not-json", "utf8");
	assert.throws(() => resolveSessionMcpServers(loadSettings(home), sessionDir), /unreadable/i);

	// 5. Slow HTTP call: overlapping call rejected as busy, cancel stops active worker immediately, idle slot survives.
	const slowDir = join(root, "slow-session");
	mkdirSync(slowDir);
	const slowHttp = await startHttpMcpFixture(t, { label: "slow-ok", slowWaitMs: 10_000 });
	const fastScript = join(root, "fast.mjs");
	writeStdioMcpScript(fastScript, "fast");
	const slowBroker = await AcpMcpBroker.create(
		slowDir,
		validateAcpMcpServers(
			[
				{ ...slowHttp.spec, name: "slow" },
				{ name: "fast", command: process.execPath, args: [fastScript], env: [] },
			],
			root,
			home,
		),
		{ homeDir: home, workerCommand: WORKER_CMD },
	);
	try {
		const specs = resolveSessionMcpServers(loadSettings(home), slowDir);
		const fastFirst = JSON.parse(
			String(asObjectArray((await callAcpMcpTool("fast", specs["fast"]!, "pid", {}, 5000))["content"])[0]?.["text"]),
		);
		const inFlight = callAcpMcpTool("slow", specs["slow"]!, "wait", {}, 10_000);
		await slowHttp.slowEntered;
		const slowWorkerPid = slowBroker.slotWorkerPid("slow");
		assert.ok(slowWorkerPid && isPidAlive(slowWorkerPid));

		// Overlapping call on same server is rejected as busy without killing active call.
		await assert.rejects(() => callAcpMcpTool("slow", specs["slow"]!, "echo", {}, 3000), McpError);

		// Cancel stops only the active slot.
		slowBroker.cancel();
		await assert.rejects(() => inFlight, McpError);
		await waitForPidDead(slowWorkerPid);

		// Idle slot kept its live worker; cancelled slot transparently respawns on next call.
		const fastSecond = JSON.parse(
			String(asObjectArray((await callAcpMcpTool("fast", specs["fast"]!, "pid", {}, 5000))["content"])[0]?.["text"]),
		);
		assert.equal(fastSecond["pid"], fastFirst["pid"]);
		assert.equal(fastSecond["initCount"], 1);
		assert.equal(
			asObjectArray((await callAcpMcpTool("slow", specs["slow"]!, "echo", {}, 5000))["content"])[0]?.["text"],
			"slow-ok",
		);
	} finally {
		slowBroker.close();
	}
});

test("fht acp end-to-end: stdio + HTTP, overlapping sessions, load/resume rebinding, global-only, bad config, cancel, and loss-of-parent cleanup", { timeout: 60_000 }, async (t) => {
	const h = await createAcpHarness(t, { sandbox: "host" });
	const stdio1 = join(h.root, "stdio1.mjs");
	const stdio2 = join(h.root, "stdio2.mjs");
	const globalScript = join(h.root, "global.mjs");
	writeStdioMcpScript(stdio1, "stdio-one");
	writeStdioMcpScript(stdio2, "stdio-two");
	writeStdioMcpScript(globalScript, "global-srv");

	// Configure a global MCP server so we can verify coexistence, collision rejection, and empty-list preservation.
	const baseCfg = JSON.parse(readFileSync(join(h.home, "config.json"), "utf8")) as JsonObject;
	writeFileSync(
		join(h.home, "config.json"),
		JSON.stringify({
			...baseCfg,
			mcp_servers: {
				glob: { command: process.execPath, args: [globalScript] },
			},
		}),
	);

	const http1 = await startHttpMcpFixture(t, { label: "http-one" });
	const http2 = await startHttpMcpFixture(t, { label: "http-two" });
	const slowHttp = await startHttpMcpFixture(t, { label: "http-slow", slowWaitMs: 10_000 });

	const client = h.startAcp();
	const initResp = await client.initialize();
	assert.deepEqual(
		asObject(asObject(asObject(initResp["result"])["agentCapabilities"])["mcpCapabilities"]),
		{ http: true, sse: false },
	);

	// 1. Bad configuration on session/new must be rejected BEFORE creating persistent session state.
	const sessionsRoot = join(h.home, "sessions");
	const beforeCount = existsSync(sessionsRoot) ? readdirSync(sessionsRoot).length : 0;
	for (const badParams of [
		{ cwd: ".", mcpServers: [] },
		{ cwd: h.cwd, mcpServers: [{ name: "glob", command: process.execPath, args: [stdio1], env: [] }] },
		{ cwd: h.cwd, mcpServers: [{ name: "bad", type: "sse", url: "http://127.0.0.1:9/sse", headers: [] }] },
	]) {
		const errResp = await client.request("session/new", badParams);
		assert.equal(asObject(errResp["error"])["code"], -32602, JSON.stringify(errResp));
	}
	const afterCount = existsSync(sessionsRoot) ? readdirSync(sessionsRoot).length : 0;
	assert.equal(afterCount, beforeCount, "invalid session/new must not create any persistent session state");

	// 2. Empty mcpServers preserves global-only behavior without writing acp-mcp marker or acp_mcp_names.
	const globalOnlyId = String(asObject((await client.request("session/new", { cwd: h.cwd, mcpServers: [] }))["result"])["sessionId"]);
	const globalOnlyDir = join(sessionsRoot, globalOnlyId);
	assert.equal(existsSync(join(globalOnlyDir, ACP_MCP_MARKER)), false);
	const globalOnlySessionJson = JSON.parse(readFileSync(join(globalOnlyDir, "session.json"), "utf8")) as JsonObject;
	assert.equal(Object.hasOwn(globalOnlySessionJson, "acp_mcp_names"), false);
	const globalPrompt = await client.request("session/prompt", {
		sessionId: globalOnlyId,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call glob echo '{}'` }],
	});
	assert.equal(asObject(globalPrompt["result"])["stopReason"], "end_turn");
	const globalContext = JSON.stringify(h.modelRequests.at(-2)?.["input"]);
	assert.ok(globalContext.includes("- glob"));
	assert.ok(JSON.stringify(client.frames).includes("global-srv"));

	// 3. Two overlapping session lifetimes with the SAME server names ("host", "local"), literal env/headers, and secret isolation.
	const token1 = `S1-${randomUUID()}-\${LITERAL}`;
	const token2 = `S2-${randomUUID()}-\${LITERAL}`;
	const sid1 = String(
		asObject(
			(
				await client.request("session/new", {
					cwd: h.cwd,
					mcpServers: [
						http1.spec,
						{ name: "local", command: process.execPath, args: [stdio1], env: [{ name: "ACP_TEST_TOKEN", value: token1 }] },
					],
				})
			)["result"],
		)["sessionId"],
	);
	const sid2 = String(
		asObject(
			(
				await client.request("session/new", {
					cwd: h.cwd,
					mcpServers: [
						http2.spec,
						{ name: "local", command: process.execPath, args: [stdio2], env: [{ name: "ACP_TEST_TOKEN", value: token2 }] },
					],
				})
			)["result"],
		)["sessionId"],
	);

	// Prompt both sessions (concurrently!) to invoke both HTTP and stdio servers.
	const p1 = client.send("session/prompt", {
		sessionId: sid1,
		prompt: [
			{
				type: "text",
				text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call host echo '{}' && "${process.execPath}" "${CLI_BIN}" mcp call local echo '{}'`,
			},
		],
	});
	const p2 = client.send("session/prompt", {
		sessionId: sid2,
		prompt: [
			{
				type: "text",
				text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call host echo '{}' && "${process.execPath}" "${CLI_BIN}" mcp call local echo '{}'`,
			},
		],
	});
	assert.equal(asObject((await p1.result)["result"])["stopReason"], "end_turn");
	assert.equal(asObject((await p2.result)["result"])["stopReason"], "end_turn");

	const framesJson = JSON.stringify(client.frames);
	assert.ok(framesJson.includes("http-one") && framesJson.includes("stdio-one"));
	assert.ok(framesJson.includes("http-two") && framesJson.includes("stdio-two"));
	assert.ok(framesJson.includes(token1) && framesJson.includes(token2)); // Tool output echoed env literally
	assert.ok(!framesJson.includes(http1.secret) && !framesJson.includes(http2.secret));
	assert.ok(!framesJson.includes(http1.apiKey) && !framesJson.includes(http2.apiKey));
	assert.ok(!framesJson.includes("must-not-expand"), "${LITERAL} must never expand");

	// Verify no MCP schemas became model tools and no secrets persisted in session files or config.json.
	for (const req of h.modelRequests) {
		const tools = asObjectArray(req["tools"]);
		assert.ok(tools.every((tool) => tool["name"] !== "echo" && tool["name"] !== "host" && tool["name"] !== "local"));
	}
	for (const file of [join(h.home, "config.json"), ...collectFilesRecursive(join(sessionsRoot, sid1)), ...collectFilesRecursive(join(sessionsRoot, sid2))]) {
		const text = readFileSync(file, "utf8");
		assert.ok(!text.includes(http1.secret) && !text.includes(http2.secret), `secret leaked in ${file}`);
		assert.ok(!text.includes(http1.apiKey) && !text.includes(http2.apiKey), `apiKey leaked in ${file}`);
	}

	// Verify another ACP process cannot steal sid1 while client owns it.
	const rival = h.startAcp();
	await rival.initialize();
	const stealLoad = await rival.request("session/load", { sessionId: sid1, cwd: h.cwd, mcpServers: [] });
	assert.equal(asObject(stealLoad["error"])["code"], -32600);
	await rival.stop();

	// Invalid load/resume (bad mcpServers or mismatched cwd) must not disrupt sid1's live binding.
	assert.equal(
		asObject((await client.request("session/load", { sessionId: sid1, cwd: h.otherDir, mcpServers: [] }))["error"])["code"],
		-32602,
	);
	assert.equal(
		asObject((await client.request("session/resume", { sessionId: sid1, cwd: h.cwd, mcpServers: [{ name: "x", type: "sse", url: "http://127.0.0.1/s", headers: [] }] }))["error"])["code"],
		-32602,
	);
	// sid1 still works and reuses the same HTTP connection (still 1 initialize!).
	const p1Again = await client.request("session/prompt", {
		sessionId: sid1,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call host echo '{}'` }],
	});
	assert.equal(asObject(p1Again["result"])["stopReason"], "end_turn");
	assert.equal(http1.seen.filter((e) => e.msg["method"] === "initialize").length, 1);

	// Close sid1 -> sid1 disconnected, sid2 continues unaffected.
	assert.deepEqual((await client.request("session/close", { sessionId: sid1 }))["result"], {});
	let closedCliErr = "";
	try {
		execFileSync(process.execPath, [CLI_BIN, "mcp", "tools", "host"], {
			env: { ...h.env, FREEHANDTS_SESSION: join(sessionsRoot, sid1) },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.fail("expected disconnected mcp tools call to fail");
	} catch (err) {
		closedCliErr = String((err as { stderr?: string }).stderr ?? "");
	}
	assert.match(closedCliErr, /reconnect/i);

	const p2StillWorks = await client.request("session/prompt", {
		sessionId: sid2,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call host echo '{}'` }],
	});
	assert.equal(asObject(p2StillWorks["result"])["stopReason"], "end_turn");
	assert.equal(http2.seen.filter((e) => e.msg["method"] === "initialize").length, 1);

	await client.stop();

	// 4. Restart process: session/load rebinds sid1 to http2 + sends refresh note; session/resume with [] tombstones host while keeping glob.
	const client2 = h.startAcp();
	await client2.initialize();
	const loadResp = await client2.request("session/load", { sessionId: sid1, cwd: h.cwd, mcpServers: [http2.spec] });
	assert.ok(isJsonObject(loadResp["result"]), JSON.stringify(loadResp));

	const reqBeforeRebind = h.modelRequests.length;
	const afterLoadPrompt = await client2.request("session/prompt", {
		sessionId: sid1,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call host echo '{}'` }],
	});
	assert.equal(asObject(afterLoadPrompt["result"])["stopReason"], "end_turn");
	const rebindReqText = JSON.stringify(asObjectArray(h.modelRequests[reqBeforeRebind]?.["input"]).at(-1));
	assert.ok(rebindReqText.includes("MCP connections have been refreshed"));
	assert.ok(rebindReqText.includes("- host") && rebindReqText.includes("- glob"));
	assert.ok(!rebindReqText.includes("- local"));

	// Resume sid1 with empty mcpServers -> host tombstoned, glob stays working.
	const resumeResp = await client2.request("session/resume", { sessionId: sid1, cwd: h.cwd, mcpServers: [] });
	assert.ok(isJsonObject(resumeResp["result"]));
	const reqBeforeEmpty = h.modelRequests.length;
	const afterEmptyPrompt = await client2.request("session/prompt", {
		sessionId: sid1,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call glob echo '{}'` }],
	});
	assert.equal(asObject(afterEmptyPrompt["result"])["stopReason"], "end_turn");
	const emptyReqText = JSON.stringify(asObjectArray(h.modelRequests[reqBeforeEmpty]?.["input"]).at(-1));
	assert.ok(emptyReqText.includes("MCP connections have been refreshed"));
	assert.ok(emptyReqText.includes("- glob") && !emptyReqText.includes("- host"));

	// Calling removed server fails closed.
	let removedErr = "";
	try {
		execFileSync(process.execPath, [CLI_BIN, "mcp", "tools", "host"], {
			env: { ...h.env, FREEHANDTS_SESSION: join(sessionsRoot, sid1) },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.fail("expected removed server to fail closed");
	} catch (err) {
		removedErr = String((err as { stderr?: string }).stderr ?? "");
	}
	assert.match(removedErr, /no longer supplied/i);

	// 5. Cancel active session MCP I/O, allow new prompt + unrelated session to continue, then verify SIGKILL loss-of-parent cleanup.
	const cancelSid = String(
		asObject(
			(
				await client2.request("session/new", {
					cwd: h.cwd,
					mcpServers: [
						{ ...slowHttp.spec, name: "slow" },
						{ name: "fast", command: process.execPath, args: [stdio1], env: [] },
					],
				})
			)["result"],
		)["sessionId"],
	);
	const fastInit = await client2.request("session/prompt", {
		sessionId: cancelSid,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call fast pid '{}'` }],
	});
	assert.equal(asObject(fastInit["result"])["stopReason"], "end_turn");
	const fastOutput = client2.frames
		.filter((frame) => frame["method"] === "session/update")
		.map((frame) => asObject(asObject(frame["params"])["update"]))
		.filter((u) => u["sessionUpdate"] === "tool_call_update" && u["status"] === "completed")
		.map((u) => String(asObject(u["rawOutput"])["output"] ?? ""))
		.at(-1) ?? "";
	const pidMatch = /"pid":(\d+)/.exec(fastOutput);
	assert.ok(pidMatch, `expected pid in tool output: ${fastOutput}`);
	const fastChildPid = Number(pidMatch[1]);
	assert.ok(isPidAlive(fastChildPid));

	const slowTurn = client2.send("session/prompt", {
		sessionId: cancelSid,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call slow wait '{}'` }],
	});
	await slowHttp.slowEntered;

	// Unrelated session (sid1) runs cleanly while cancelSid is blocked in slow MCP I/O.
	const unrelated = await client2.request("session/prompt", {
		sessionId: sid1,
		prompt: [{ type: "text", text: "unrelated hello" }],
	});
	assert.equal(asObject(unrelated["result"])["stopReason"], "end_turn");

	// Cancel cancelSid -> resolves cancelled, next prompt continues with intact binding.
	client2.notify("session/cancel", { sessionId: cancelSid });
	assert.equal(asObject((await slowTurn.result)["result"])["stopReason"], "cancelled");

	const afterCancel = await client2.request("session/prompt", {
		sessionId: cancelSid,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call slow echo '{}'` }],
	});
	assert.equal(asObject(afterCancel["result"])["stopReason"], "end_turn");
	assert.ok(isPidAlive(fastChildPid), "idle fast stdio server should still be alive after cancelling slow server");

	// Abrupt loss of parent (SIGKILL) must clean up the stdio MCP child, and a new ACP process can recover via session/load.
	const oldMarker = JSON.parse(readFileSync(join(sessionsRoot, cancelSid, ACP_MCP_MARKER), "utf8")) as JsonObject;
	const oldSocket = String(oldMarker["socket"]);
	await client2.killHard();
	await waitForPidDead(fastChildPid);

	const client3 = h.startAcp();
	await client3.initialize();
	const recovered = await client3.request("session/load", {
		sessionId: cancelSid,
		cwd: h.cwd,
		mcpServers: [{ name: "fast", command: process.execPath, args: [stdio2], env: [] }],
	});
	assert.ok(isJsonObject(recovered["result"]), JSON.stringify(recovered));
	assert.equal(existsSync(oldSocket), false, "stale socket from killed parent should be cleaned up on reconnect");
	const recoveredTurn = await client3.request("session/prompt", {
		sessionId: cancelSid,
		prompt: [{ type: "text", text: `RUN_CMD:"${process.execPath}" "${CLI_BIN}" mcp call fast echo '{}'` }],
	});
	assert.equal(asObject(recoveredTurn["result"])["stopReason"], "end_turn");
	await client3.stop();
});

test(
	"fht acp --sandbox native (macOS Seatbelt) runs session-scoped stdio and HTTP MCP while keeping config.json and auth.json denied",
	{ skip: HAS_SEATBELT ? false : "macOS sandbox-exec not available", timeout: 45_000 },
	async (t) => {
		const h = await createAcpHarness(t, {
			sandbox: "native",
			homeSubdir: "中文-résumé-".repeat(5) + "home",
		});
		// Write an auth.json secret and ensure NO global mcp_servers exist in config.json.
		writeFileSync(join(h.home, "auth.json"), JSON.stringify({ secret: "AUTH_FILE_MUST_STAY_DENIED" }), { mode: 0o600 });

		const stdioScript = join(h.root, "sb-stdio.mjs");
		writeStdioMcpScript(stdioScript, "seatbelt-stdio");
		const httpSrv = await startHttpMcpFixture(t, { label: "seatbelt-http" });

		const client = h.startAcp();
		await client.initialize();
		const sid = String(
			asObject(
				(
					await client.request("session/new", {
						cwd: h.cwd,
						mcpServers: [
							httpSrv.spec,
							{ name: "local", command: process.execPath, args: [stdioScript], env: [{ name: "ACP_TEST_TOKEN", value: "SB-${LITERAL}" }] },
						],
					})
				)["result"],
			)["sessionId"],
		);
		const sessionDir = join(h.home, "sessions", sid);

		// Verify nativeSandboxAccessPaths keeps config.json read-denied while granting only the private 0700 MCP socket dir.
		const access = nativeSandboxAccessPaths(h.home, [], sessionDir);
		assert.ok(access.deniedReadPaths.includes(join(h.home, "config.json")));
		assert.ok(access.deniedReadPaths.includes(join(h.home, "auth.json")));
		assert.equal(access.mcpWritableDir, mcpSocketDirForHome(h.home));

		// Run session MCP calls AND verify config.json + auth.json reads are denied inside Seatbelt.
		const cmd = [
			`"${process.execPath}" "${CLI_BIN}" mcp list`,
			`"${process.execPath}" "${CLI_BIN}" mcp call host echo '{}'`,
			`"${process.execPath}" "${CLI_BIN}" mcp call local echo '{}'`,
			`if cat "${join(h.home, "config.json")}" >/dev/null 2>&1; then echo CONFIG_LEAKED; else echo CONFIG_DENIED; fi`,
			`if cat "${join(h.home, "auth.json")}" >/dev/null 2>&1; then echo AUTH_LEAKED; else echo AUTH_DENIED; fi`,
		].join(" && ");

		const turn = await client.request("session/prompt", {
			sessionId: sid,
			prompt: [{ type: "text", text: `RUN_CMD:${cmd}` }],
		});
		assert.equal(asObject(turn["result"])["stopReason"], "end_turn");

		const toolOutput = client.frames
			.filter((frame) => frame["method"] === "session/update")
			.map((frame) => asObject(asObject(frame["params"])["update"]))
			.filter((u) => u["sessionUpdate"] === "tool_call_update" && u["status"] === "completed")
			.map((u) => String(asObject(u["rawOutput"])["output"] ?? ""))
			.join("\n");
		const allFrames = JSON.stringify(client.frames);
		assert.ok(toolOutput.includes("ACP session server"), toolOutput);
		assert.ok(toolOutput.includes("seatbelt-http"), toolOutput);
		assert.ok(toolOutput.includes("seatbelt-stdio"), toolOutput);
		assert.ok(toolOutput.includes("SB-${LITERAL}"), toolOutput);
		assert.ok(toolOutput.includes("CONFIG_DENIED") && !toolOutput.includes("CONFIG_LEAKED"), toolOutput);
		assert.ok(toolOutput.includes("AUTH_DENIED") && !toolOutput.includes("AUTH_LEAKED"), toolOutput);
		assert.ok(!allFrames.includes("AUTH_FILE_MUST_STAY_DENIED"));
		assert.ok(!allFrames.includes(httpSrv.secret));

		await client.stop();
	},
);
