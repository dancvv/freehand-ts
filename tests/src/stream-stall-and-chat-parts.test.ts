import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test from "node:test";
import {
	Agent, AnthropicProvider, DEFAULT_CONFIG, GeminiProvider, OpenAIChatProvider, OpenAIResponsesProvider,
	StreamInterrupted, isJsonObject, type JsonObject, type ProviderSendContext,
} from "@freehandts/core";

const idleMs = 40;
const stallMs = idleMs * 4;

function context(items: readonly JsonObject[] = []): ProviderSendContext {
	return {
		cfg: { ...DEFAULT_CONFIG, api_base: "http://127.0.0.1:1", stream: true, stream_idle_timeout_ms: idleMs },
		items, prompt: "test", tools: [], sessionId: "stream-test", token: null, credentialKind: "none",
		signal: AbortSignal.timeout(2_000), steerable: false, wsDisabled: false, requestEnds: [], noStreamOptions: false,
		setNoStreamOptions() {}, updateRequestEnds() {}, registerSteer() {}, fallbackHttp() {},
		recordSending() {}, recordAttemptFailure() {}, accountIntermediate() {}, onStream() {},
	};
}

function frame(data: JsonObject): string {
	return `data: ${JSON.stringify(data)}\n\n`;
}

function periodicSse(next: (tick: number) => string, onCancel = () => {}): Response {
	let timer: ReturnType<typeof setInterval>;
	const encoder = new TextEncoder();
	return new Response(new ReadableStream<Uint8Array>({
		start(controller) {
			let tick = 0;
			timer = setInterval(() => controller.enqueue(encoder.encode(next(++tick))), 8);
		},
		cancel() {
			clearInterval(timer);
			onCancel();
		},
	}), { headers: { "Content-Type": "text/event-stream" } });
}

const providers = [
	{
		provider: new AnthropicProvider(),
		heartbeat: 'event: ping\ndata: {"type":"ping"}\n\n',
		progress: frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a" } }),
		start: frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		end: frame({ type: "message_delta", delta: { stop_reason: "end_turn" } }) + frame({ type: "message_stop" }),
	},
	{
		provider: new OpenAIChatProvider(),
		heartbeat: frame({ choices: [{ index: 0, delta: { content: "", tool_calls: [] }, finish_reason: null }] }),
		progress: frame({ choices: [{ delta: { content: "a" } }] }),
		end: frame({ choices: [{ finish_reason: "stop" }] }) + "data: [DONE]\n\n",
	},
	{
		provider: new OpenAIResponsesProvider(),
		heartbeat: ": heartbeat\n\n",
		progress: frame({ type: "response.output_text.delta", delta: "a" }),
		end: frame({ type: "response.completed", response: { id: "r", status: "completed", output: [] } }),
	},
	{
		provider: new GeminiProvider(),
		heartbeat: frame({ candidates: [] }),
		progress: frame({ candidates: [{ content: { parts: [{ text: "a" }] } }] }),
		end: frame({ candidates: [{ finishReason: "STOP" }] }) + "data: [DONE]\n\n",
	},
];

for (const { provider, heartbeat, progress, start, end } of providers) {
	test(provider.name + " interrupts a keep-alive-only SSE stream", async (t) => {
		let cancelled = false;
		t.mock.method(globalThis, "fetch", async () => periodicSse(() => heartbeat, () => { cancelled = true; }));
		const began = performance.now();
		await assert.rejects(provider.send(context()), { name: "StreamInterrupted", message: `No model reply data for ${stallMs}ms` });
		assert.ok(performance.now() - began >= stallMs - 2);
		assert.ok(cancelled);
	});

	test(provider.name + " keeps reading while reply deltas arrive", async (t) => {
		t.mock.method(globalThis, "fetch", async () => periodicSse((tick) => {
			if (tick === 1 && start) return start;
			if (tick >= 30) return end;
			return progress;
		}));
		const began = performance.now();
		assert.equal((await provider.send(context())).status, "completed");
		assert.ok(performance.now() - began > stallMs);
	});
}

for (const active of [false, true]) {
	test(active ? "Responses WebSocket reply deltas extend the deadline" : "Responses WebSocket control frames do not extend the deadline", async (t) => {
		const server = createServer();
		const sockets = new Set<Duplex>();
		let pings = 0;
		server.on("upgrade", (req, socket) => {
			sockets.add(socket);
			const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
			const timer = setInterval(() => {
				socket.write(Buffer.from([0x89, 0]));
				pings++;
				if (active) {
					const event = pings >= 28
						? { type: "response.completed", response: { status: "completed", output: [] } }
						: { type: "response.output_text.delta", delta: "a" };
					const data = Buffer.from(JSON.stringify(event));
					socket.write(Buffer.concat([Buffer.from([0x81, data.length]), data]));
				}
			}, 8);
			socket.on("error", () => {});
			socket.on("close", () => clearInterval(timer));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});
		const addr = server.address();
		assert.ok(addr && typeof addr !== "string");
		const ctx = context();
		const began = performance.now();
		const reply = new OpenAIResponsesProvider().send({
			...ctx, steerable: true, cfg: { ...ctx.cfg, api_base: `http://127.0.0.1:${addr.port}`, mid_turn_steering: true },
		});
		if (active) {
			assert.equal((await reply).status, "completed");
		} else {
			await assert.rejects(reply, (err) => err instanceof StreamInterrupted && err.message === `No model reply data for ${stallMs}ms`);
		}
		assert.ok(performance.now() - began >= stallMs - 2);
		assert.ok(pings > 1);
	});
}

test("Agent retries a stalled reply with its stream retry budget", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "stream-stall-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = new Agent({ sessionDir: join(root, "session"), homeDir: join(root, "home"), logToStderr: false });
	writeFileSync(join(agent.sessionDir, "config.json"), JSON.stringify({
		provider: "openai-chat", model: "test-chat", auth: "none", workdir: root, api_base: "http://127.0.0.1:1",
		stream_idle_timeout_ms: idleMs, request_max_retries: 0, stream_max_retries: 1,
	}));
	agent.start();
	let attempts = 0;
	t.mock.method(globalThis, "fetch", async () => ++attempts === 1
		? periodicSse((n) => n < 100 ? ": ping\n\n" : "data: [DONE]\n\n")
		: Response.json({ choices: [{ message: { role: "assistant", content: "Recovered." }, finish_reason: "stop" }] }));
	const retries: string[] = [];
	agent.observer = (event) => { if (event.kind === "retry") retries.push(event.layer); };
	assert.equal((await agent.submit("Reply")).summary, "Recovered.");
	assert.deepEqual(retries, ["stream"]);
	assert.equal(attempts, 2);
});

test("Chat converts transcript text parts on the outgoing request copy", async (t) => {
	const items = [
		{ role: "user", content: [{ type: "input_text", text: "ask", cache_control: { type: "ephemeral" } }] },
		{ role: "assistant", content: [{ type: "output_text", text: "answer", annotations: [] }] },
	];
	const original = structuredClone(items);
	let messages: unknown;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const body: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(body));
		messages = body["messages"];
		return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
	});
	await new OpenAIChatProvider().send(context(items));
	assert.deepEqual(messages, [
		{ role: "system", content: "test" },
		{ role: "user", content: [{ type: "text", text: "ask", cache_control: { type: "ephemeral" } }] },
		{ role: "assistant", content: [{ type: "text", text: "answer" }] },
	]);
	assert.deepEqual(items, original);
});
