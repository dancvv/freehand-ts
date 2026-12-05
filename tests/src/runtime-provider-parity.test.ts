import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import {
	Agent,
	CancelledError,
	HostBashExecutor,
	ModelError,
	OpenAIResponsesProvider,
	isJsonObject,
	resolveShellBinary,
	type JsonObject,
	type NormalizedModelResponse,
	type ObserverEvent,
	type ProviderSendContext,
} from "@freehandts/core";

function makeTempDir(t: TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function encodeWsTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	if (payload.length < 126) {
		return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
	}
	const hdr = Buffer.alloc(4);
	hdr[0] = 0x81;
	hdr[1] = 126;
	hdr.writeUInt16BE(payload.length, 2);
	return Buffer.concat([hdr, payload]);
}

function decodeClientWsFrames(buf: Buffer): { readonly messages: string[]; readonly rest: Buffer } {
	const messages: string[] = [];
	let offset = 0;
	while (offset + 6 <= buf.length) {
		const b0 = buf[offset]!;
		const b1 = buf[offset + 1]!;
		const masked = (b1 & 0x80) !== 0;
		let len = b1 & 0x7f;
		let pos = offset + 2;
		if (len === 126) {
			if (pos + 2 > buf.length) break;
			len = buf.readUInt16BE(pos);
			pos += 2;
		} else if (len === 127) {
			if (pos + 8 > buf.length) break;
			len = Number(buf.readBigUInt64BE(pos));
			pos += 8;
		}
		const maskBytes = masked ? 4 : 0;
		if (pos + maskBytes + len > buf.length) break;
		const mask = masked ? buf.subarray(pos, pos + 4) : null;
		pos += maskBytes;
		const data = Buffer.from(buf.subarray(pos, pos + len));
		if (mask) {
			for (let i = 0; i < data.length; i += 1) {
				data[i] = data[i]! ^ mask[i % 4]!;
			}
		}
		if ((b0 & 0x0f) === 0x01) {
			messages.push(data.toString("utf8"));
		}
		offset = pos + len;
	}
	return { messages, rest: buf.subarray(offset) };
}

function acceptWebSocket(req: IncomingMessage, socket: Duplex): void {
	const key = String(req.headers["sec-websocket-key"] ?? "");
	const accept = createHash("sha1")
		.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
		.digest("base64");
	socket.write(
		[
			"HTTP/1.1 101 Switching Protocols",
			"Upgrade: websocket",
			"Connection: Upgrade",
			`Sec-WebSocket-Accept: ${accept}`,
			"\r\n",
		].join("\r\n"),
	);
}

function createAgentWithConfig(
	t: TestContext,
	config: JsonObject,
	options?: {
		readonly steerable?: boolean;
		readonly providerFactory?: () => OpenAIResponsesProvider;
	},
): { readonly agent: Agent; readonly sessionDir: string; readonly workdir: string } {
	const root = makeTempDir(t, "fh-parity-w2-");
	const sessionDir = join(root, "session");
	const workdir = join(root, "work");
	mkdirSync(workdir, { recursive: true });
	const agent = new Agent({
		sessionDir,
		homeDir: join(root, "home"),
		logToStderr: false,
		...(options?.steerable !== undefined ? { steerable: options.steerable } : {}),
		...(options?.providerFactory ? { providerFactory: options.providerFactory } : {}),
	});
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			provider: "openai-responses",
			model: "gpt-6-astra",
			auth: "none",
			workdir,
			...config,
		}),
	);
	writeFileSync(join(sessionDir, "task.md"), "Run the parity test.");
	return { agent, sessionDir, workdir };
}

test("Responses keeps truncated function_call items in transcript.json and answers each with an error result (runtime/providers.py:258-263)", async (t) => {
	const seenInputs: JsonObject[][] = [];
	let calls = 0;
	const srv = createHttpServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			assert.ok(isJsonObject(parsed) && Array.isArray(parsed["input"]));
			seenInputs.push(parsed["input"].filter(isJsonObject));
			calls += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			if (calls === 1) {
				res.end(
					JSON.stringify({
						id: "resp_cut",
						model: "gpt-6-astra",
						status: "incomplete",
						incomplete_details: { reason: "max_output_tokens" },
						output: [
							{
								type: "function_call",
								id: "fc_bad_json",
								call_id: "call_bad_json",
								status: "incomplete",
								name: "bash",
								arguments: '{"command":"echo hi',
							},
							{
								type: "function_call",
								id: "fc_empty",
								call_id: "call_empty_args",
								status: "in_progress",
								name: "bash",
								arguments: "",
							},
							{
								type: "function_call",
								id: "fc_no_id",
								name: "bash",
								arguments: '{"command":"echo never',
							},
						],
						usage: { input_tokens: 100, output_tokens: 40 },
					}),
				);
				return;
			}
			res.end(
				JSON.stringify({
					id: "resp_done",
					model: "gpt-6-astra",
					status: "completed",
					output: [
						{
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: "Recovered from truncated calls." }],
						},
					],
					usage: { input_tokens: 160, output_tokens: 12 },
				}),
			);
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	});

	const port = (srv.address() as AddressInfo).port;
	const { agent, sessionDir } = createAgentWithConfig(t, {
		api_base: `http://127.0.0.1:${port}/v1`,
		stream: false,
		request_max_retries: 0,
		stream_max_retries: 0,
		unbounded_connection_retries: false,
	});

	assert.equal(await agent.runHeadless(), 0);
	assert.equal(calls, 2);
	assert.equal(agent.meta.bash_calls, 0);

	const secondInput = seenInputs[1] ?? [];
	const sentCalls = secondInput.filter((item) => item["type"] === "function_call");
	const sentOutputs = secondInput.filter((item) => item["type"] === "function_call_output");
	assert.equal(sentCalls.length, 3);
	assert.equal(sentOutputs.length, 3);
	assert.deepEqual(
		sentCalls.map((item) => item["call_id"]),
		["call_bad_json", "call_empty_args", undefined],
	);
	assert.match(String(sentOutputs[0]?.["output"]), /^bash: arguments are not valid JSON \(/);
	assert.equal(sentOutputs[0]?.["call_id"], "call_bad_json");
	assert.equal(
		sentOutputs[1]?.["output"],
		"bash: missing or invalid argument(s) command; nothing was run. Received: {}",
	);
	assert.equal(sentOutputs[1]?.["call_id"], "call_empty_args");
	assert.match(String(sentOutputs[2]?.["output"]), /^bash: arguments are not valid JSON \(/);

	const provider = new OpenAIResponsesProvider();
	const transcript = JSON.parse(readFileSync(join(sessionDir, "transcript.json"), "utf8")) as {
		items: JsonObject[];
	};
	assert.equal(transcript.items.filter((item) => item["type"] === "function_call").length, 3);
	assert.equal(transcript.items.filter((item) => item["type"] === "function_call_output").length, 3);
	assert.deepEqual(provider.openCalls(transcript.items), []);
});

test("callModel retries unreadable JSON once then fails with ModelError 200 (runtime/agent.py:1264-1270)", async (t) => {
	let hits = 0;
	const srv = createHttpServer((req, res) => {
		req.resume();
		req.on("end", () => {
			hits += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("<html>not json</html>");
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	});

	const port = (srv.address() as AddressInfo).port;
	const { agent } = createAgentWithConfig(t, {
		api_base: `http://127.0.0.1:${port}/v1`,
		stream: false,
		request_max_retries: 3,
		stream_max_retries: 4,
		unbounded_connection_retries: true,
	});
	agent.start();
	agent.items = [new OpenAIResponsesProvider().user([{ type: "input_text", text: "Hello" }])];

	await assert.rejects(
		agent.callModel(),
		(err: unknown) =>
			err instanceof ModelError &&
			err.status === 200 &&
			err.body.startsWith("the API returned a response that could not be parsed ("),
	);
	assert.equal(hits, 2);

	hits = 0;
	const { agent: headlessAgent } = createAgentWithConfig(t, {
		api_base: `http://127.0.0.1:${port}/v1`,
		stream: false,
		request_max_retries: 3,
		stream_max_retries: 4,
		unbounded_connection_retries: true,
	});
	assert.equal(await headlessAgent.runHeadless(), 1);
	assert.equal(hits, 2);
	assert.equal(headlessAgent.meta.status, "error");
	assert.match(
		String(headlessAgent.meta.finish_summary),
		/sent a reply that could not be read: the API returned a response that could not be parsed/,
	);
});

test("callModel fails immediately on SSL certificate verification errors without retrying (runtime/agent.py:1171-1173)", async (t) => {
	const certDir = makeTempDir(t, "fh-tls-");
	const keyPath = join(certDir, "key.pem");
	const certPath = join(certDir, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-keyout",
			keyPath,
			"-out",
			certPath,
			"-days",
			"1",
			"-nodes",
			"-subj",
			"/CN=127.0.0.1",
		],
		{ stdio: "ignore" },
	);

	let connections = 0;
	const srv = createHttpsServer(
		{ key: readFileSync(keyPath), cert: readFileSync(certPath) },
		(_req, res) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("{}");
		},
	);
	srv.on("connection", () => {
		connections += 1;
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	});

	const port = (srv.address() as AddressInfo).port;
	const { agent } = createAgentWithConfig(t, {
		api_base: `https://127.0.0.1:${port}/v1`,
		stream: false,
		request_max_retries: 3,
		stream_max_retries: 4,
		unbounded_connection_retries: true,
	});
	agent.start();
	agent.items = [new OpenAIResponsesProvider().user([{ type: "input_text", text: "Hello" }])];

	const retries: ObserverEvent[] = [];
	agent.observer = (ev) => {
		if (ev.kind === "retry") retries.push(ev);
	};

	await assert.rejects(
		agent.callModel(),
		(err: unknown) => err instanceof ModelError && err.status === 0 && /certificate/i.test(err.body),
	);
	assert.equal(connections, 1);
	assert.equal(retries.length, 0);

	// Also verify UNABLE_TO_VERIFY_LEAF_SIGNATURE and CERT_HAS_EXPIRED codes fail immediately.
	for (const code of ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED"] as const) {
		let attempts = 0;
		class FailingTlsProvider extends OpenAIResponsesProvider {
			public override async send(_ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
				attempts += 1;
				const cause = Object.assign(new Error(`tls failure ${code}`), { code });
				throw new TypeError("fetch failed", { cause });
			}
		}
		const { agent: codeAgent } = createAgentWithConfig(
			t,
			{
				api_base: "https://api.example.invalid/v1",
				request_max_retries: 3,
				stream_max_retries: 4,
				unbounded_connection_retries: true,
			},
			{ providerFactory: () => new FailingTlsProvider() },
		);
		codeAgent.start();
		await assert.rejects(
			codeAgent.callModel(),
			(err: unknown) => err instanceof ModelError && err.status === 0 && err.body.includes(code),
		);
		assert.equal(attempts, 1);
	}
});

test("callModel turns post-response network drops into bounded StreamInterrupted retries (runtime/agent.py:1174-1175)", async (t) => {
	let hits = 0;
	const srv = createHttpServer((req, res) => {
		req.resume();
		req.on("end", () => {
			hits += 1;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write('data: {"type":"response.created","response":{"id":"r1"}}\n\n');
			setTimeout(() => req.socket.destroy(), 15);
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	});

	const port = (srv.address() as AddressInfo).port;
	const { agent } = createAgentWithConfig(t, {
		api_base: `http://127.0.0.1:${port}/v1`,
		stream: true,
		request_max_retries: 3,
		stream_max_retries: 2,
		unbounded_connection_retries: true,
	});
	agent.start();
	agent.items = [new OpenAIResponsesProvider().user([{ type: "input_text", text: "Hello" }])];

	const retryLayers: string[] = [];
	agent.observer = (ev) => {
		if (ev.kind === "retry") retryLayers.push(ev.layer);
	};

	await assert.rejects(
		agent.callModel(),
		(err: unknown) => err instanceof ModelError && err.status === 0,
	);
	assert.equal(hits, 3);
	assert.deepEqual(retryLayers, ["stream", "stream"]);
});

test("callModel re-raises unclassified non-network errors without retrying (runtime/agent.py:1167-1170, 1316-1318)", async (t) => {
	for (const thrown of [
		new TypeError("Cannot read properties of undefined (reading 'bug')"),
		new RangeError("unexpected internal bug"),
	]) {
		let attempts = 0;
		class BuggyProvider extends OpenAIResponsesProvider {
			public override async send(_ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
				attempts += 1;
				throw thrown;
			}
		}
		const { agent } = createAgentWithConfig(
			t,
			{
				api_base: "https://api.example.invalid/v1",
				request_max_retries: 3,
				stream_max_retries: 4,
				unbounded_connection_retries: true,
			},
			{ providerFactory: () => new BuggyProvider() },
		);
		agent.start();

		await assert.rejects(agent.callModel(), (err: unknown) => err === thrown);
		assert.equal(attempts, 1);
	}
});

test("callModel uses unbounded connection retries only for connection failures and bounds other network errors (runtime/agent.py:1309-1315)", async (t) => {
	// Part A: real connection failure (ENOTFOUND) enters unbounded connection layer when enabled.
	{
		let attempts = 0;
		class DnsFailureProvider extends OpenAIResponsesProvider {
			public override async send(_ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
				attempts += 1;
				const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.example.invalid"), { code: "ENOTFOUND" });
				throw new TypeError("fetch failed", { cause });
			}
		}
		const { agent } = createAgentWithConfig(
			t,
			{
				api_base: "https://api.example.invalid/v1",
				request_max_retries: 0,
				stream_max_retries: 0,
				unbounded_connection_retries: true,
			},
			{ providerFactory: () => new DnsFailureProvider() },
		);
		agent.start();
		const layers: Array<{ readonly layer: string; readonly maxRetries: number | null }> = [];
		agent.observer = (ev) => {
			if (ev.kind === "retry") {
				layers.push({ layer: ev.layer, maxRetries: ev.maxRetries });
				agent.cancel();
			}
		};
		await assert.rejects(agent.callModel(), CancelledError);
		assert.equal(attempts, 1);
		assert.deepEqual(layers, [{ layer: "connection", maxRetries: null }]);
	}

	// Part B: timeout network error (ETIMEDOUT) stays on bounded request + stream budgets even when unbounded_connection_retries is true.
	{
		let attempts = 0;
		class TimeoutProvider extends OpenAIResponsesProvider {
			public override async send(_ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
				attempts += 1;
				const cause = Object.assign(new Error("connect ETIMEDOUT 198.51.100.1:443"), { code: "ETIMEDOUT" });
				throw new TypeError("fetch failed", { cause });
			}
		}
		const { agent } = createAgentWithConfig(
			t,
			{
				api_base: "https://api.example.invalid/v1",
				request_max_retries: 1,
				stream_max_retries: 1,
				unbounded_connection_retries: true,
			},
			{ providerFactory: () => new TimeoutProvider() },
		);
		agent.start();
		const layers: string[] = [];
		agent.observer = (ev) => {
			if (ev.kind === "retry") layers.push(ev.layer);
		};
		await assert.rejects(
			agent.callModel(),
			(err: unknown) => err instanceof ModelError && err.status === 0 && err.body === "the service did not answer in time",
		);
		assert.equal(attempts, 4);
		assert.deepEqual(layers, ["request", "stream", "request"]);
	}
});

test("Responses retries mid-stream WebSocket drops and idle timeouts over WebSocket before falling back to HTTP with reset retries (runtime/providers.py:342-349, runtime/agent.py:1320-1327)", async (t) => {
	// Part A: mid-stream drop retries over WebSocket up to stream_max_retries, then falls back to HTTP with reset retry budget.
	{
		let wsUpgrades = 0;
		let httpHits = 0;
		const sockets = new Set<Duplex>();
		const srv = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
			req.resume();
			req.on("end", () => {
				httpHits += 1;
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				if (httpHits === 1) {
					// Fail the first HTTP attempt to prove stream retries were reset on fallback.
					res.write('data: {"type":"response.created","response":{"id":"http_1"}}\n\n');
					res.end();
					return;
				}
				const event = {
					type: "response.completed",
					response: {
						id: `http_${httpHits}`,
						model: "gpt-6-astra",
						status: "completed",
						output: [
							{
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: `HTTP answer ${httpHits}.` }],
							},
						],
						usage: { input_tokens: 50, output_tokens: 5 },
					},
				};
				res.write(`data: ${JSON.stringify(event)}\n\n`);
				res.end();
			});
		});
		srv.on("upgrade", (req, socket) => {
			wsUpgrades += 1;
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			acceptWebSocket(req, socket);
			let buf = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				buf = Buffer.concat([buf, chunk]);
				const decoded = decodeClientWsFrames(buf);
				buf = Buffer.from(decoded.rest);
				if (decoded.messages.length > 0) {
					socket.write(
						encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id: `ws_${wsUpgrades}` } })),
					);
					setTimeout(() => socket.destroy(), 10);
				}
			});
		});
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			for (const s of sockets) s.destroy();
			srv.closeAllConnections();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		});

		const port = (srv.address() as AddressInfo).port;
		const { agent } = createAgentWithConfig(
			t,
			{
				api_base: `http://127.0.0.1:${port}/v1`,
				mid_turn_steering: true,
				request_max_retries: 0,
				stream_max_retries: 2,
			},
			{ steerable: true },
		);
		agent.start();
		const fallbacks: string[] = [];
		agent.observer = (ev) => {
			if (ev.kind === "transport_fallback") fallbacks.push(ev.detail);
		};

		const first = await agent.submit("First turn");
		assert.equal(first.status, "replied");
		assert.equal(first.summary, "HTTP answer 2.");
		assert.equal(wsUpgrades, 3);
		assert.equal(httpHits, 2);
		assert.equal(fallbacks.length, 1);

		const second = await agent.submit("Second turn stays on HTTP");
		assert.equal(second.status, "replied");
		assert.equal(second.summary, "HTTP answer 3.");
		assert.equal(wsUpgrades, 3);
		assert.equal(httpHits, 3);
	}

	// Part B: mid-stream idle timeout retries over WebSocket instead of falling back immediately.
	{
		let wsUpgrades = 0;
		let httpHits = 0;
		const sockets = new Set<Duplex>();
		const srv = createHttpServer((req, res) => {
			req.resume();
			req.on("end", () => {
				httpHits += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						id: "http_unused",
						model: "gpt-6-astra",
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "HTTP" }] }],
					}),
				);
			});
		});
		srv.on("upgrade", (req, socket) => {
			wsUpgrades += 1;
			const attempt = wsUpgrades;
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			acceptWebSocket(req, socket);
			let buf = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				buf = Buffer.concat([buf, chunk]);
				const decoded = decodeClientWsFrames(buf);
				buf = Buffer.from(decoded.rest);
				if (decoded.messages.length === 0) return;
				socket.write(
					encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id: `ws_idle_${attempt}` } })),
				);
				if (attempt === 2) {
					socket.write(
						encodeWsTextFrame(
							JSON.stringify({
								type: "response.completed",
								response: {
									id: "ws_idle_2",
									model: "gpt-6-astra",
									status: "completed",
									output: [
										{
											type: "message",
											role: "assistant",
											content: [{ type: "output_text", text: "Recovered on WebSocket." }],
										},
									],
									usage: { input_tokens: 40, output_tokens: 5 },
								},
							}),
						),
					);
				}
			});
		});
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			for (const s of sockets) s.destroy();
			srv.closeAllConnections();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		});

		const port = (srv.address() as AddressInfo).port;
		const { agent } = createAgentWithConfig(
			t,
			{
				api_base: `http://127.0.0.1:${port}/v1`,
				mid_turn_steering: true,
				stream_idle_timeout_ms: 40,
				request_max_retries: 0,
				stream_max_retries: 1,
			},
			{ steerable: true },
		);
		agent.start();
		const res = await agent.submit("Idle once on WS");
		assert.equal(res.status, "replied");
		assert.equal(res.summary, "Recovered on WebSocket.");
		assert.equal(wsUpgrades, 2);
		assert.equal(httpHits, 0);
	}

	// Part C: handshake refusal (HTTP 404) falls back immediately to HTTP for the rest of the session.
	{
		let wsUpgrades = 0;
		let httpHits = 0;
		const srv = createHttpServer((req, res) => {
			req.resume();
			req.on("end", () => {
				httpHits += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						id: `http_ref_${httpHits}`,
						model: "gpt-6-astra",
						status: "completed",
						output: [
							{
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: `Over HTTP ${httpHits}.` }],
							},
						],
						usage: { input_tokens: 30, output_tokens: 4 },
					}),
				);
			});
		});
		srv.on("upgrade", (_req, socket) => {
			wsUpgrades += 1;
			socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
		});
		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			srv.closeAllConnections();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		});

		const port = (srv.address() as AddressInfo).port;
		const { agent } = createAgentWithConfig(
			t,
			{
				api_base: `http://127.0.0.1:${port}/v1`,
				mid_turn_steering: true,
				stream: false,
				stream_max_retries: 2,
			},
			{ steerable: true },
		);
		agent.start();
		assert.equal((await agent.submit("One")).summary, "Over HTTP 1.");
		assert.equal((await agent.submit("Two")).summary, "Over HTTP 2.");
		assert.equal(wsUpgrades, 1);
		assert.equal(httpHits, 2);
	}
});

test(
	"resolveShellBinary and HostBashExecutor look up bash then sh via PATH on POSIX (runtime/agent.py:1509)",
	{ skip: process.platform === "win32" },
	async (t) => {
		const root = makeTempDir(t, "fh-which-bash-");
		const customBin = join(root, "custom-bin");
		const badBin = join(root, "bad-bin");
		const shOnlyBin = join(root, "sh-only");
		const emptyBin = join(root, "empty-bin");
		const workdir = join(root, "work");
		for (const dir of [customBin, badBin, shOnlyBin, emptyBin, workdir]) {
			mkdirSync(dir, { recursive: true });
		}

		// Non-executable file named bash in badBin must be skipped.
		writeFileSync(join(badBin, "bash"), "#!/bin/sh\necho wrong\n", "utf8");
		chmodSync(join(badBin, "bash"), 0o644);

		// Executable custom bash in customBin must win over /bin/bash.
		const customBash = join(customBin, "bash");
		writeFileSync(customBash, "#!/bin/sh\nprintf 'CUSTOM_BASH_USED\\n'\n", "utf8");
		chmodSync(customBash, 0o755);

		// Executable sh in shOnlyBin used when bash is absent from PATH.
		const customSh = join(shOnlyBin, "sh");
		writeFileSync(customSh, "#!/bin/sh\nprintf 'CUSTOM_SH_USED\\n'\n", "utf8");
		chmodSync(customSh, 0o755);

		const originalPath = process.env["PATH"];
		t.after(() => {
			if (originalPath === undefined) delete process.env["PATH"];
			else process.env["PATH"] = originalPath;
		});

		process.env["PATH"] = `${badBin}:${customBin}:/bin:/usr/bin`;
		assert.deepEqual(resolveShellBinary(), { bin: customBash, argsPrefix: ["-lc"] });

		const outFile = join(root, "out.txt");
		const executor = new HostBashExecutor();
		const res = await executor.execute({
			command: "echo ignored",
			cwd: workdir,
			timeoutSec: 5,
			env: { ...process.env } as Record<string, string>,
			outputFilePath: outFile,
			signal: new AbortController().signal,
		});
		assert.equal(res.exitCode, 0);
		assert.match(readFileSync(outFile, "utf8"), /CUSTOM_BASH_USED/);

		process.env["PATH"] = shOnlyBin;
		assert.deepEqual(resolveShellBinary(), { bin: customSh, argsPrefix: ["-lc"] });

		process.env["PATH"] = emptyBin;
		assert.deepEqual(resolveShellBinary(), { bin: "bash", argsPrefix: ["-lc"] });
	},
);
