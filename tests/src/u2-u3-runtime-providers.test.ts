import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	Agent,
	TraceReader,
	convertTranscript,
	imagePart,
	isJsonObject,
	traceDir,
	viewedImages,
	type JsonObject,
} from "@freehandts/core";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

async function withMockServer(
	handler: (req: IncomingMessage, body: JsonObject, res: ServerResponse) => void,
	fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const srv = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
			handler(req, isJsonObject(parsed) ? parsed : {}, res);
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
	const addr = srv.address();
	const port = addr && typeof addr === "object" ? addr.port : 0;
	try {
		await fn(`http://127.0.0.1:${port}`);
	} finally {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
}

function writeSseEvents(res: ServerResponse, events: ReadonlyArray<{ event?: string; data: unknown }>): void {
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const ev of events) {
		if (ev.event) res.write(`event: ${ev.event}\n`);
		const payload = typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data);
		res.write(`data: ${payload}\n\n`);
	}
	res.end();
}

test("OpenAI Responses loop executes bash, adopts mid-turn transcript.json edit, and verifies CallTrace SHA", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-u2-"));
	const sessionDir = join(tempRoot, "session");
	const workdir = join(tempRoot, "work");
	const capturedBodies: JsonObject[] = [];

	try {
		let callCount = 0;
		await withMockServer(
			(_req, body, res) => {
				capturedBodies.push(body);
				callCount += 1;
				if (callCount === 1) {
					const script = [
						`echo "hello-from-bash" > artifact.txt`,
						`node -e 'const fs=require("fs"); const p=process.env.FREEHANDTS_SESSION+"/transcript.json"; const d=JSON.parse(fs.readFileSync(p,"utf8")); d.items=[{type:"message",role:"user",content:[{type:"input_text",text:"[pruned task summary]"}]}]; fs.writeFileSync(p, JSON.stringify(d));'`,
					].join(" && ");
					writeSseEvents(res, [
						{
							data: {
								type: "response.output_item.done",
								output_index: 0,
								item: {
									type: "function_call",
									id: "fc_1",
									call_id: "call_bash_1",
									name: "bash",
									arguments: JSON.stringify({
										command: script,
										timeout_s: 15,
										description: "Write artifact and prune transcript",
									}),
								},
							},
						},
						{
							data: {
								type: "response.completed",
								response: {
									id: "resp_1",
									model: "gpt-6-astra",
									status: "completed",
									usage: {
										input_tokens: 1000,
										input_tokens_details: { cached_tokens: 400 },
										output_tokens: 80,
									},
								},
							},
						},
					]);
				} else {
					writeSseEvents(res, [
						{
							data: {
								type: "response.output_text.delta",
								delta: "Created artifact.txt and pruned context.",
							},
						},
						{
							data: {
								type: "response.output_item.done",
								output_index: 0,
								item: {
									type: "message",
									id: "msg_2",
									role: "assistant",
									content: [{ type: "output_text", text: "Created artifact.txt and pruned context." }],
								},
							},
						},
						{
							data: {
								type: "response.completed",
								response: {
									id: "resp_2",
									model: "gpt-6-astra",
									status: "completed",
									usage: {
										input_tokens: 300,
										input_tokens_details: { cached_tokens: 200 },
										output_tokens: 25,
									},
								},
							},
						},
					]);
				}
			},
			async (baseUrl) => {
				const agent = new Agent({ sessionDir, homeDir: join(tempRoot, "home"), logToStderr: false });
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "openai-responses",
						model: "gpt-6-astra",
						api_base: `${baseUrl}/v1`,
						auth: "none",
						workdir,
					}),
				);
				writeFileSync(join(sessionDir, "task.md"), "Very long original task text ".repeat(50));

				const code = await agent.runHeadless();
				assert.equal(code, 0);
				assert.equal(readFileSync(join(workdir, "artifact.txt"), "utf8").trim(), "hello-from-bash");
				assert.equal(agent.meta.transcript_edits, 1);
				assert.equal(agent.meta.bash_calls, 1);
				assert.ok(agent.meta.cost_usd > 0);

				const secondInput = capturedBodies[1]?.["input"];
				assert.ok(Array.isArray(secondInput));
				const firstMsgStr = JSON.stringify(secondInput[0]);
				assert.ok(firstMsgStr.includes("[pruned task summary]"));
				assert.ok(!firstMsgStr.includes("Very long original task text"));

				const allWireStr = JSON.stringify(secondInput);
				assert.ok(allWireStr.includes("loaded your edited transcript.json"));
				assert.ok(allWireStr.includes("[harness] turn 1 | context 1,000 tokens"));

				const tDir = traceDir(sessionDir);
				assert.equal(tDir.startsWith(sessionDir), false);
				const reader = new TraceReader(tDir);
				assert.equal(reader.requests.size, 2);
				assert.equal(reader.verify(1), true);
				assert.equal(reader.verify(2), true);
				assert.equal(reader.edits.length, 1);
			},
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test("HTTP 422 on malformed edited transcript rolls back to transcript.last_good.json and recovers", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-revert-"));
	const sessionDir = join(tempRoot, "session");
	const workdir = join(tempRoot, "work");

	try {
		let callCount = 0;
		await withMockServer(
			(_req, body, res) => {
				callCount += 1;
				const input = body["input"];
				const inputStr = JSON.stringify(input ?? []);
				if (callCount === 1) {
					const corruptCmd = `node -e 'const fs=require("fs"); const p=process.env.FREEHANDTS_SESSION+"/transcript.json"; fs.writeFileSync(p, JSON.stringify({items:[{bad_schema:true}]}));'`;
					writeSseEvents(res, [
						{
							data: {
								type: "response.output_item.done",
								output_index: 0,
								item: {
									type: "function_call",
									call_id: "c1",
									name: "bash",
									arguments: JSON.stringify({
										command: corruptCmd,
										description: "Write invalid schema item",
									}),
								},
							},
						},
						{
							data: {
								type: "response.completed",
								response: { status: "completed", usage: { input_tokens: 100, output_tokens: 20 } },
							},
						},
					]);
				} else if (Array.isArray(input) && input.some((item) => isJsonObject(item) && item["bad_schema"] === true)) {
					res.writeHead(422, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { code: "invalid_request_error", message: "input[0].content: missing field `type`" } }));
				} else {
					assert.ok(inputStr.includes("the API rejected your edited transcript (HTTP 422)"));
					writeSseEvents(res, [
						{
							data: {
								type: "response.output_item.done",
								output_index: 0,
								item: {
									type: "message",
									role: "assistant",
									content: [{ type: "output_text", text: "Recovered cleanly after rollback." }],
								},
							},
						},
						{
							data: {
								type: "response.completed",
								response: { status: "completed", usage: { input_tokens: 150, output_tokens: 15 } },
							},
						},
					]);
				}
			},
			async (baseUrl) => {
				const agent = new Agent({ sessionDir, homeDir: join(tempRoot, "home"), logToStderr: false });
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "openai-responses",
						model: "gpt-6-astra",
						api_base: `${baseUrl}/v1`,
						auth: "none",
						workdir,
					}),
				);
				writeFileSync(join(sessionDir, "task.md"), "Test rollback");
				const exitCode = await agent.runHeadless();
				assert.equal(exitCode, 0);
				assert.equal(callCount, 3);
				assert.match(readFileSync(join(sessionDir, "log/result.md"), "utf8"), /Recovered cleanly/);
			},
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test("Crash repair and per-submit max_turns work alongside a cumulative session limit", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-resume-"));
	const sessionDir = join(tempRoot, "session");
	const workdir = join(tempRoot, "work");

	try {
		let seenRepairNote = false;
		await withMockServer(
			(_req, body, res) => {
				const wire = JSON.stringify(body["input"] ?? []);
				if (wire.includes("had no result because the agent process stopped")) {
					seenRepairNote = true;
				}
				writeSseEvents(res, [
					{
						data: {
							type: "response.output_item.done",
							output_index: 0,
							item: {
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: "Batch completed." }],
							},
						},
					},
					{
						data: {
							type: "response.completed",
							response: { status: "completed", usage: { input_tokens: 80, output_tokens: 10 } },
						},
					},
				]);
			},
			async (baseUrl) => {
				const initAgent = new Agent({ sessionDir, homeDir: join(tempRoot, "home"), logToStderr: false });
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "openai-responses",
						model: "gpt-6-astra",
						api_base: `${baseUrl}/v1`,
						auth: "none",
						workdir,
						max_turns: 1,
						max_session_turns: 5,
					}),
				);
				initAgent.start();
				initAgent.meta.turn = 5;
				initAgent.items = [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "earlier" }] },
					{ type: "function_call", call_id: "dangling_1", name: "bash", arguments: '{"command":"ls"}' },
				];
				initAgent.saveTranscript();
				initAgent.saveMeta();

				const resumedAgent = new Agent({ sessionDir, homeDir: join(tempRoot, "home"), logToStderr: false });
				resumedAgent.start();
				const stopped = await resumedAgent.submit("Continue at the turn limit");
				assert.equal(stopped.status, "stopped_max_turns");
				assert.equal(resumedAgent.meta.turn, 5);
				assert.equal(seenRepairNote, false);

				resumedAgent.cfg.max_session_turns = null;
				const res = await resumedAgent.submit("Continue after crash");
				assert.equal(res.status, "replied");
				assert.equal(seenRepairNote, true);
				assert.equal(resumedAgent.meta.turn, 6);
				assert.equal((await resumedAgent.submit("New user turn")).status, "replied");
				assert.equal(resumedAgent.meta.turn, 7);
				assert.match(resumedAgent.meta.src_hash, /^[a-f0-9]{64}$/);
			},
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test("Anthropic provider streams SSE and sends native cache control and inline images", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-anth-"));
	const sessionDir = join(tempRoot, "session");
	const workdir = join(tempRoot, "work");

	try {
		let capturedWire: JsonObject | null = null;
		await withMockServer(
			(_req, body, res) => {
				capturedWire = body;
				writeSseEvents(res, [
					{
						event: "message_start",
						data: {
							type: "message_start",
							message: {
								model: "claude-opus-5-5",
								usage: { input_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
							},
						},
					},
					{
						event: "content_block_start",
						data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
					},
					{
						event: "content_block_delta",
						data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting png" } },
					},
					{
						event: "content_block_delta",
						data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_abc" } },
					},
					{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
					{
						event: "content_block_start",
						data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
					},
					{
						event: "content_block_delta",
						data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Image verified." } },
					},
					{ event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
					{
						event: "message_delta",
						data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } },
					},
					{ event: "message_stop", data: { type: "message_stop" } },
				]);
			},
			async (baseUrl) => {
				const agent = new Agent({ sessionDir, homeDir: join(tempRoot, "home"), logToStderr: false });
				await agent.authStore.setApiKey("ANTHROPIC_API_KEY", "sk-ant-test");
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "anthropic",
						model: "claude-opus-5-5",
						api_base: baseUrl,
						workdir,
					}),
				);
				agent.start();
				agent.items = [
					{
						role: "user",
						content: [
							{ type: "text", text: "Check screenshot" },
								{
									type: "image",
									source: { type: "base64", media_type: "image/png", data: TINY_PNG.toString("base64") },
								},
						],
					},
				];
				agent.saveTranscript();

				const out = await agent.submit("What is in shot.png?");
				assert.equal(out.status, "replied");
				assert.equal(out.summary, "Image verified.");
				assert.ok(capturedWire);
					assert.equal(typeof capturedWire["system"], "string");
					assert.deepEqual(capturedWire["cache_control"], { type: "ephemeral" });
				const wireStr = JSON.stringify(capturedWire);
				assert.ok(wireStr.includes('"cache_control":{"type":"ephemeral"}'));
				assert.ok(wireStr.includes('"media_type":"image/png"'));
				assert.equal(agent.meta.cached_tokens, 500);
				assert.equal(agent.meta.cache_write_tokens, 100);
			},
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test("Native Gemini provider streams SSE and 4-way transcript format conversion preserves messages and images", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-gem-"));
	const sessionDir = join(tempRoot, "session");
	const workdir = join(tempRoot, "work");

	try {
		await withMockServer(
			(req, _body, res) => {
				assert.ok((req.url ?? "").includes("gemini-4-carbon:streamGenerateContent"));
				writeSseEvents(res, [
					{
						data: {
							modelVersion: "gemini-4-carbon",
							candidates: [
								{
									content: {
										role: "model",
										parts: [
											{ text: "Thinking...", thought: true },
											{ text: "Gemini native answer." },
										],
									},
									finishReason: "STOP",
								},
							],
							usageMetadata: {
								promptTokenCount: 300,
								cachedContentTokenCount: 120,
								candidatesTokenCount: 30,
								thoughtsTokenCount: 15,
							},
						},
					},
				]);
			},
			async (baseUrl) => {
				const agent = new Agent({ sessionDir, homeDir: join(tempRoot, "home"), logToStderr: false });
				await agent.authStore.setApiKey("GEMINI_API_KEY", "gm-test");
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "gemini",
						model: "gemini-4-carbon",
						api_base: `${baseUrl}/v1beta`,
						workdir,
					}),
				);
				agent.start();
				assert.ok(agent.prompt.includes("an inlineData part"));

				const pngPart = imagePart(TINY_PNG);
				assert.ok(pngPart);
				const res = await agent.submit("Inspect image", [pngPart]);
				assert.equal(res.status, "replied");
				assert.equal(res.summary, "Gemini native answer.");
				assert.equal(agent.meta.reasoning_tokens, 15);

				const beforeView: JsonObject[] = [{ role: "user", parts: [{ text: "hi" }] }];
				const afterView: JsonObject[] = [
					{
						role: "user",
						parts: [
							{ text: "hi" },
							{ inlineData: { mimeType: "image/png", data: TINY_PNG.toString("base64") } },
						],
					},
				];
				const dims = viewedImages(beforeView, afterView);
				assert.ok(dims);
				assert.equal(dims[0]?.w, 1);
				assert.equal(dims[0]?.h, 1);

				agent.switchApi("claude-opus-5-5", "anthropic");
				assert.equal(agent.cfg.provider, "anthropic");
				const roundTripped = convertTranscript(agent.items, "anthropic", "openai-chat");
				assert.ok(roundTripped.length >= 2);
			},
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

test("Standalone single-file container bundle dist/freehandts-runtime.mjs runs end-to-end without node_modules", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-bundle-"));
	const sessionDir = join(tempRoot, "container-session");
	const workdir = join(tempRoot, "app");

	try {
		await withMockServer(
			(_req, _body, res) => {
				writeSseEvents(res, [
					{
						data: {
							type: "response.output_item.done",
							output_index: 0,
							item: {
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: "Container bundle verified." }],
							},
						},
					},
					{
						data: {
							type: "response.completed",
							response: { status: "completed", usage: { input_tokens: 50, output_tokens: 8 } },
						},
					},
				]);
			},
			async (baseUrl) => {
				const bundleSrc = readFileSync(
					new URL("../../dist/freehandts-runtime.mjs", import.meta.url),
				);
				const isolatedScript = join(tempRoot, "freehandts-runtime.mjs");
				writeFileSync(isolatedScript, bundleSrc);

				const { mkdirSync } = await import("node:fs");
				mkdirSync(sessionDir, { recursive: true });
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "openai-responses",
						model: "gpt-6-astra",
						api_base: `${baseUrl}/v1`,
						auth: "none",
						workdir,
					}),
				);
				writeFileSync(join(sessionDir, "task.md"), "Say hello from isolated bundle");

				const proc = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
					const child = spawn(process.execPath, [isolatedScript], {
						cwd: tempRoot,
						env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: join(tempRoot, "home") },
						stdio: ["ignore", "pipe", "pipe"],
					});
					let stderr = "";
					child.stderr.on("data", (c: Buffer) => {
						stderr += c.toString("utf8");
					});
					child.on("close", (code) => resolve({ code, stderr }));
				});
				assert.equal(proc.code, 0, proc.stderr);
				assert.match(readFileSync(join(sessionDir, "log/result.md"), "utf8"), /Container bundle verified/);
			},
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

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

test("OpenAI Responses WebSocket transport sends auth headers and chains live mid-turn response.steer", async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), "fh-ws-steer-"));
	try {
		const sessionDir = join(tempRoot, "session");
		const homeDir = join(tempRoot, "home");
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		let upgradeAuthHeader = "";
		const receivedWsFrames: JsonObject[] = [];
		const upgradedSockets = new Set<import("node:stream").Duplex>();

		const srv = createServer();
		srv.on("upgrade", (req, socket) => {
			upgradedSockets.add(socket);
			upgradeAuthHeader = String(req.headers["authorization"] ?? "");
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

			let recvBuf = Buffer.alloc(0);
			socket.on("data", (chunk: Buffer) => {
				recvBuf = Buffer.concat([recvBuf, chunk]);
				const decoded = decodeClientWsFrames(recvBuf);
				recvBuf = Buffer.from(decoded.rest);
				for (const msgText of decoded.messages) {
					const parsed: unknown = JSON.parse(msgText);
					if (!isJsonObject(parsed)) continue;
					receivedWsFrames.push(parsed);
					if (parsed["type"] === "response.create") {
						const input = Array.isArray(parsed["input"]) ? parsed["input"] : [];
						const lastUser = input.findLast((item) => isJsonObject(item) && item["role"] === "user");
						const userText = JSON.stringify(lastUser);
						if (userText.includes("Start on A")) {
							socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id: "resp_1" } })));
							socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.output_text.delta", delta: "Initial " })));
						} else {
							const needTool = userText.includes("Earlier task") && !input.some((item) => isJsonObject(item) && item["type"] === "function_call_output");
							const id = needTool ? "earlier_tool" : userText.includes("Earlier task") ? "earlier_reply" : "history_reply";
							const output = needTool
								? [{ type: "function_call", call_id: "previous_call", name: "bash", arguments: JSON.stringify({ command: "printf previous-tool-result" }) }]
								: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: id === "earlier_reply" ? "Earlier reply completed." : "History checked." }] }];
							socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id } })));
							socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.completed", response: { id, status: "completed", output, usage: { input_tokens: 20, output_tokens: 5 } } })));
						}
					} else if (parsed["type"] === "response.steer") {
						socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.steer.accepted" })));
						socket.write(
							encodeWsTextFrame(
								JSON.stringify({
									type: "response.incomplete",
									response: {
										id: "resp_1",
										status: "incomplete",
										incomplete_details: { reason: "steered" },
										output: [
											{
												type: "message",
												role: "assistant",
												content: [{ type: "output_text", text: "Initial part." }],
											},
										],
										usage: { input_tokens: 100, output_tokens: 10 },
									},
								}),
							),
						);
						socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id: "resp_2" } })));
						socket.write(
							encodeWsTextFrame(
								JSON.stringify({
									type: "response.completed",
									response: {
										id: "resp_2",
										status: "completed",
										output: [
											{
												type: "message",
												role: "assistant",
												content: [{ type: "output_text", text: "Steered final answer." }],
											},
										],
										usage: { input_tokens: 140, output_tokens: 12 },
									},
								}),
							),
						);
					}
				}
			});
		});

		await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
		const addr = srv.address();
		const port = addr && typeof addr === "object" ? addr.port : 0;

		try {
			writeFileSync(
				join(sessionDir, "config.json"),
				JSON.stringify({
					provider: "openai-responses",
					model: "gpt-6-astra",
					api_base: `http://127.0.0.1:${port}/v1`,
					auth: "api_key",
					api_key_env: "TEST_WS_KEY",
					mid_turn_steering: true,
					workdir: tempRoot,
				}),
			);
			process.env["TEST_WS_KEY"] = "sk-ws-live-check";
			const agent = new Agent({ sessionDir, homeDir, logToStderr: false, steerable: true });
			agent.start();

			const earlier = await agent.submit("Earlier task");
			assert.equal(earlier.summary, "Earlier reply completed.");
			assert.equal(agent.meta.bash_calls, 1);

			let steeredOnce = false;
			agent.observer = (ev) => {
				if (ev.kind === "stream" && ev.event.kind === "response.output_text.delta" && !steeredOnce) {
					steeredOnce = true;
					agent.queueMessage("Switch focus to B");
				}
			};

			const res = await agent.submit("Start on A");
			assert.equal(res.status, "replied");
			assert.match(res.summary, /Steered final answer/);
			assert.equal(upgradeAuthHeader, "Bearer sk-ws-live-check");
			assert.ok(receivedWsFrames.some((f) => f["type"] === "response.steer" && f["input"] === "Switch focus to B" && f["previous_response_id"] === "resp_1"));
			const historyReply = await agent.submit("Check retained history");
			assert.equal(historyReply.summary, "History checked.");
			const historyRequest = receivedWsFrames.findLast((frame) => frame["type"] === "response.create");
			assert.ok(Array.isArray(historyRequest?.["input"]));
			const history = historyRequest["input"].map((item) => JSON.stringify(item));
			const expected = ["Earlier task", "previous_call", "previous-tool-result", "Earlier reply completed.", "Start on A", "Initial part.", "Switch focus to B", "Steered final answer.", "Check retained history"];
			let previous = -1;
			for (const text of expected) {
				const index = history.findIndex((item, i) => i > previous && item.includes(text));
				assert.ok(index > previous, `Missing or out-of-order history item: ${text}`);
				previous = index;
			}
			assert.equal(agent.meta.model_calls, 5);
			assert.equal(agent.meta.bash_calls, 1);
		} finally {
			delete process.env["TEST_WS_KEY"];
			for (const sock of upgradedSockets) {
				sock.destroy();
			}
			srv.closeAllConnections();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});
