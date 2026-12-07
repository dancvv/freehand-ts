import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import {
	Agent,
	AnthropicProvider,
	CORE_VERSION,
	DEFAULT_CONFIG,
	GeminiProvider,
	HTTPStatusError,
	IMAGE_REMOVED_NOTE,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	StreamInterrupted,
	TimeoutError,
	TraceReader,
	USER_AGENT,
	isJsonObject,
	iterSse,
	toolSpecs,
	withDefaultUserAgent,
	type AgentConfig,
	type JsonObject,
	type ProviderSendContext,
} from "@freehandts/core";

const sessionId = "1234567890abcdef1234567890abcdef";

function context(
	overrides: Partial<AgentConfig> = {},
	items: readonly JsonObject[] = [],
	sending: ProviderSendContext["recordSending"] = () => {},
): ProviderSendContext {
	return {
		cfg: { ...DEFAULT_CONFIG, ...overrides },
		prompt: "Use bash and return an answer.",
		items,
		tools: toolSpecs(),
		sessionId,
		token: "fixture-key",
		credentialKind: "api_key",
		signal: new AbortController().signal,
		steerable: false,
		wsDisabled: false,
		requestEnds: [],
		noStreamOptions: false,
		setNoStreamOptions() {},
		updateRequestEnds() {},
		registerSteer() {},
		fallbackHttp() {},
		recordSending: sending,
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
	};
}

function sse(...frames: readonly (JsonObject | "[DONE]")[]): Response {
	return new Response(frames.map((frame) =>
		`data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

function functionCall(id: string, status: string): JsonObject {
	return {
		type: "function_call",
		id: `fc_${id}`,
		call_id: id,
		name: "bash",
		arguments: '{"command":"printf hello"}',
		status,
	};
}

test("Responses sends the native context and keeps every function_call after truncation", async (t) => {
	const reasoning = { type: "reasoning", id: "rs_previous", encrypted_content: "opaque", summary: [] };
	const provider = new OpenAIResponsesProvider();
	const previousCall = functionCall("previous", "completed");
	const previousResult = provider.toolResult("previous", "hello");
	const ctx = context(
		{ reasoning_effort: "none" },
		[reasoning, previousCall, previousResult, { type: "reasoning", id: "rs_unsigned" }],
		(body, key) => {
			assert.equal(key, "input");
			assert.equal(body["prompt_cache_key"], "12345678-90ab-cdef-1234-567890abcdef");
			assert.deepEqual(body["reasoning"], { effort: "none" });
			assert.equal(body["store"], false);
			assert.deepEqual(body["include"], ["reasoning.encrypted_content"]);
			assert.deepEqual(body["input"], [
				{ type: "reasoning", encrypted_content: "opaque", summary: [] },
				{
					type: "function_call", call_id: "previous", name: "bash",
					arguments: '{"command":"printf hello"}', status: "completed",
				},
				previousResult,
			]);
		},
	);
	const finished = functionCall("finished", "completed");
	const unfinished = functionCall("unfinished", "incomplete");
	const message = {
		type: "message", role: "assistant", phase: "commentary",
		content: [{ type: "output_text", text: "Starting the test." }],
	};
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		assert.equal(new Headers(init.headers).get("session_id"), "12345678-90ab-cdef-1234-567890abcdef");
		return sse(
			{ type: "response.output_item.done", output_index: 0, item: reasoning },
			{ type: "response.output_item.done", output_index: 1, item: finished },
			{
				type: "response.incomplete",
				response: {
					status: "incomplete",
					output: [{ type: "reasoning", id: "rs_previous", summary: [] }, finished, unfinished, message],
					incomplete_details: { reason: "max_output_tokens" },
				},
			},
		);
	});
	const response = await provider.send(ctx);
	const digest = provider.digest(response, true);
	assert.equal(response.status, "incomplete");
	assert.equal(digest.items[0]?.["encrypted_content"], "opaque");
	assert.deepEqual(digest.items[1], {
		type: "function_call", id: "fc_finished", call_id: "finished", name: "bash",
		arguments: '{"command":"printf hello"}',
	});
	assert.deepEqual(digest.items[2], {
		type: "function_call", id: "fc_unfinished", call_id: "unfinished", name: "bash",
		arguments: '{"command":"printf hello"}',
	});
	assert.deepEqual(digest.items[3], {
		type: "message", id: null, role: "assistant",
		content: [{ type: "output_text", text: "Starting the test." }],
	});
	assert.deepEqual(digest.calls.map((call) => call.call_id), ["finished", "unfinished"]);
	assert.deepEqual(
		provider.openCalls([
			...digest.items,
			provider.toolResult("finished", "hello"),
			provider.toolResult("unfinished", "hello"),
		]),
		[],
	);
});

test("Responses retries a missing terminal response", async (t) => {
	let next = sse({ type: "response.output_item.done", item: functionCall("call", "completed") });
	t.mock.method(globalThis, "fetch", async () => next);
	const provider = new OpenAIResponsesProvider();
	await assert.rejects(provider.send(context()), StreamInterrupted);
	next = sse({ type: "response.completed" });
	await assert.rejects(provider.send(context()), StreamInterrupted);
});

test("Responses continues an incomplete turn but stops on an explicit refusal", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-responses-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = new Agent({ sessionDir: join(root, "session"), homeDir: join(root, "home"), logToStderr: false });
	writeFileSync(join(agent.sessionDir, "config.json"), JSON.stringify({ auth: "none", workdir: root, max_turns: 4 }));
	agent.start();

	const replies = [
		sse({
			type: "response.incomplete",
			response: { status: "incomplete", incomplete_details: { reason: "content_filter" } },
		}),
		sse({
			type: "response.completed",
			response: { status: "completed", output: [
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
			] },
		}),
		sse(
			{
				type: "response.output_item.done", output_index: 0,
				item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Earlier text." }] },
			},
			{
				type: "response.completed",
				response: { status: "completed", output: [
					{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Fixture declined." }] },
					{ ...functionCall("declined", "completed"), arguments: '{"command":"pwd","description":"Print the working directory"}' },
				] },
			},
		),
	];
	let requestCount = 0;
	t.mock.method(globalThis, "fetch", async () => replies[requestCount++] ?? Response.json({}, { status: 400 }));
	assert.equal((await agent.submit("First turn")).status, "replied");
	assert.equal(requestCount, 2);
	assert.equal((await agent.submit("Second turn")).status, "stopped_refusal");
	assert.equal(requestCount, 3);
	assert.equal(agent.meta.bash_calls, 0);
	assert.equal(agent.items.some((item) => item["call_id"] === "declined"), false);
});

test("Chat Completions replays split reasoning and pairs parallel calls with their wire IDs", async (t) => {
	let next = sse(
		{
			choices: [{ index: 0, delta: {
				reasoning_details: [{ index: 0, type: "reasoning.encrypted", data: "signed" }],
				tool_calls: [
					{ index: 0, id: "first", function: { name: "bash", arguments: '{"command":' },
						extra_content: { google: { thought_signature: "opaque" } } },
					{ index: 1, id: "second", function: { name: "bash", arguments: '{"command":"pwd"}' } },
				],
			} }],
		},
		{
			choices: [{ index: 0, delta: {
				reasoning_details: [{ index: 0, type: "reasoning.encrypted", data: "-payload" }],
				tool_calls: [{ index: 0, function: { arguments: '"ls"}' }, extra_content: { vendor_flag: true } }],
			}, finish_reason: "tool_calls" }],
		},
		"[DONE]",
	);
	t.mock.method(globalThis, "fetch", async () => next);
	const provider = new OpenAIChatProvider();
	const cfg: Partial<AgentConfig> = { provider: "openai-chat", api_base: "https://openrouter.ai/api/v1" };
	const digest = provider.digest(await provider.send(context(cfg)), true);
	assert.deepEqual(digest.calls.map(({ call_id, arguments: args }) => [call_id, args]), [
		["first", '{"command":"ls"}'], ["second", '{"command":"pwd"}'],
	]);
	const items = [...digest.items, provider.toolResult("second", "/app"), provider.toolResult("first", "README.md")];
	assert.deepEqual(provider.openCalls(items), []);
	next = sse({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] }, "[DONE]");
	await provider.send(context(cfg, items, (body) => {
		const messages = body["messages"];
		assert.ok(Array.isArray(messages) && isJsonObject(messages[1]));
		assert.deepEqual(messages[1]["reasoning_details"], [
			{ index: 0, type: "reasoning.encrypted", data: "signed-payload" },
		]);
		const calls = messages[1]["tool_calls"];
		assert.ok(Array.isArray(calls) && isJsonObject(calls[0]));
		assert.deepEqual(calls[0]["extra_content"], {
			google: { thought_signature: "opaque" }, vendor_flag: true,
		});
	}));
});

test("Chat keeps complete tool calls when the response hits the output limit", async (t) => {
	t.mock.method(globalThis, "fetch", async () => sse({
		choices: [{ delta: { tool_calls: [
			{ index: 0, id: "ready", function: { name: "bash", arguments: '{"command":"pwd"}' } },
		] }, finish_reason: "length" }],
	}, "[DONE]"));
	const provider = new OpenAIChatProvider();
	const response = await provider.send(context());
	assert.equal(response.status, "incomplete");
	assert.deepEqual(provider.digest(response, true).calls, [
		{ call_id: "ready", name: "bash", arguments: '{"command":"pwd"}' },
	]);
});

test("Anthropic requires message_stop before replaying signed thinking", async (t) => {
	const frames = [
		{ type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 32 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Consider the input." } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
	] satisfies JsonObject[];
	let next = sse(...frames);
	t.mock.method(globalThis, "fetch", async () => next);
	const provider = new AnthropicProvider();
	await assert.rejects(provider.send(context()), StreamInterrupted);
	next = sse(...frames, { type: "message_stop" });
	const image = { role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.invalid/example.png" } }] };
	const ctx = context({ api_base: provider.defaultApiBase, reasoning_effort: "max" }, [image], (body) => {
		assert.deepEqual(body["messages"], [image]);
		assert.deepEqual(body["output_config"], { effort: "max" });
	});
	const digest = provider.digest(await provider.send(ctx), true);
	assert.deepEqual(digest.items[0]?.["content"], [
		{ type: "thinking", thinking: "Consider the input.", signature: "opaque" },
	]);
});

test("Anthropic keeps completed tools at the context limit and marks max_tokens tools invalid", async (t) => {
	let stopReason = "model_context_window_exceeded";
	t.mock.method(globalThis, "fetch", async () => Response.json({
		stop_reason: stopReason,
		content: [{ type: "tool_use", id: "toolu_ready", name: "bash", input: { command: "pwd" } }],
	}));
	const provider = new AnthropicProvider();
	const contextLimit = await provider.send(context());
	assert.equal(contextLimit.status, "incomplete");
	assert.equal(provider.digest(contextLimit, true).calls[0]?.invalid, null);
	stopReason = "max_tokens";
	const outputLimit = await provider.send(context());
	assert.equal(outputLimit.status, "incomplete");
	assert.match(provider.digest(outputLimit, true).calls[0]?.invalid ?? "", /cut off/);
});

test("Anthropic gives custom endpoints the native meter role and cache structure", async (t) => {
	const provider = new AnthropicProvider();
	const cfg = { ...DEFAULT_CONFIG, api_base: "https://messages.example.test/v1", model: "proxy-claude-opus-5-5" };
	const prompt = "Fixture prompt.";
	const user = provider.user([{ type: "input_text", text: "Run the task." }]);
	const items = [user, provider.toolResult("toolu_ready", "output")];
	provider.addNote(items, cfg, "usage meter");
	assert.deepEqual(items.at(-1), { role: "system", content: "usage meter" });

	t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
		assert.equal(url, "https://messages.example.test/v1/messages?beta=true");
		assert.equal(new Headers(request.headers).get("anthropic-beta"), null);
		assert.equal(typeof request.body, "string");
		const body: unknown = JSON.parse(String(request.body));
		assert.ok(isJsonObject(body));
		assert.equal(body["system"], prompt);
		assert.deepEqual(body["cache_control"], { type: "ephemeral" });
		assert.deepEqual(body["messages"], [
			{ role: "user", content: [{ type: "text", text: "Run the task.", cache_control: { type: "ephemeral" } }] },
			items[1],
			items[2],
		]);
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
	});
	await provider.send({ ...context(cfg, items), prompt, requestEnds: [1] });

	const unknown = [user];
	provider.addNote(unknown, { ...cfg, model: "unknown-model" }, "usage meter");
	assert.deepEqual(unknown.at(-1), { role: "user", content: [{ type: "text", text: "usage meter" }] });
});

test("Anthropic uses block caching only after a gateway rejects the top-level field", async (t) => {
	const provider = new AnthropicProvider();
	const ctx = context(
		{ api_base: "https://gateway.example.test/v1", model: "claude-opus-5-5" },
		[provider.user([{ type: "input_text", text: "Run the task." }])],
	);
	let count = 0;
	t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
		count += 1;
		assert.equal(new Headers(request.headers).get("x-session-id"), "12345678-90ab-cdef-1234-567890abcdef");
		const body: unknown = JSON.parse(String(request.body));
		assert.ok(isJsonObject(body));
		if (count === 1) {
			assert.match(url, /\?beta=true$/);
			assert.deepEqual(body["cache_control"], { type: "ephemeral" });
			return Response.json({ error: { message: "cache_control: Extra inputs are not permitted" } }, { status: 400 });
		}
		assert.match(url, /\/messages$/);
		assert.ok(new Headers(request.headers).has("anthropic-beta"));
		assert.equal(body["cache_control"], undefined);
		assert.deepEqual(body["system"], [{ type: "text", text: ctx.prompt, cache_control: { type: "ephemeral" } }]);
		assert.deepEqual(body["messages"], [
			{ role: "user", content: [{ type: "text", text: "Run the task.", cache_control: { type: "ephemeral" } }] },
		]);
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
	});
	await provider.send(ctx);
	await provider.send(ctx);
	assert.equal(count, 3);
});

test("Gemini rejects unfinished fragments and treats blocked prompts as refusals", async (t) => {
	let next = sse({ candidates: [{ content: { role: "model", parts: [{ text: "A fragment" }] } }] });
	t.mock.method(globalThis, "fetch", async () => next);
	const provider = new GeminiProvider();
	const gemini = context({ model: "gemini-4-carbon" });
	await assert.rejects(provider.send(gemini), StreamInterrupted);
	next = sse({ promptFeedback: { blockReason: "SAFETY" } });
	assert.deepEqual((await provider.send(gemini)).refusal, { type: "refusal", category: "SAFETY" });
});

test("Gemini sends native thinking levels or a documented 2.5 budget", async (t) => {
	const captures: JsonObject[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		assert.match(url, /:streamGenerateContent\?alt=sse$/);
		const body: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(body) && isJsonObject(body["generationConfig"]));
		const thinking = body["generationConfig"]["thinkingConfig"];
		assert.ok(isJsonObject(thinking));
		captures.push(thinking);
		return sse({ candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Done" }] } }] });
	});
	const provider = new GeminiProvider();
	const supported = [
		["gemini-4-neon", "xhigh", { thinkingLevel: "XHIGH", includeThoughts: true }],
		["gemini-4-hydrogen", "max", { thinkingLevel: "XHIGH", includeThoughts: true }],
		["gemini-4-carbon", "low", { thinkingLevel: "LOW", includeThoughts: true }],
		["gemini-4-argon", "max", { thinkingLevel: "HIGH", includeThoughts: true }],
		["gemini-3.7-flash", "medium", { thinkingLevel: "MEDIUM", includeThoughts: true }],
		["gemini-3.1-pro-preview", "medium", { thinkingLevel: "MEDIUM", includeThoughts: true }],
		["gemini-3.5-flash-lite", "high", { thinkingLevel: "HIGH", includeThoughts: true }],
		["gemini-3-pro-preview", "high", { thinkingLevel: "HIGH", includeThoughts: true }],
		["gemini-3-flash-preview", "medium", { thinkingLevel: "MEDIUM", includeThoughts: true }],
		["gemini-2.5-flash", "off", { thinkingBudget: 0, includeThoughts: false }],
		["gemini-2.5-flash-lite", "none", { thinkingBudget: 0, includeThoughts: false }],
		["gemini-2.5-pro", "max", { thinkingBudget: 32768, includeThoughts: true }],
		["gemini-2.5-flash", "max", { thinkingBudget: 24576, includeThoughts: true }],
	] as const;
	for (const [model, effort] of supported) {
		await provider.send(context({ model, reasoning_effort: effort, reasoning_summary: "auto" }));
	}
	assert.deepEqual(captures, supported.map((entry) => entry[2]));
	const unsupported = [
		["gemini-4-neon", "off"], ["gemini-4-carbon", "xhigh"], ["gemini-4-argon", "none"],
		["gemini-3-flash-preview", "off"], ["gemini-3.1-flash-lite", "none"],
		["gemini-3-pro-preview", "medium"], ["gemini-2.5-pro", "off"],
		["gemini-2.5-flash-lite", "low"], ["unverified-deployment", "off"],
	] as const;
	for (const [model, effort] of unsupported) {
		await assert.rejects(provider.send(context({ model, reasoning_effort: effort })),
			(error) => error instanceof HTTPStatusError && error.status === 400 && /reasoning_effort/.test(error.body));
	}
	assert.equal(captures.length, supported.length);
});

test("Gemini default high preserves custom aliases and enables the 2.5 dynamic budget", async (t) => {
	const provider = new GeminiProvider();
	const base = "https://gemini-gateway.example.test/v1beta";
	const cases = [
		{ model: "custom-deployment", summary: null, thinking: undefined },
		{ model: "custom-deployment", summary: "auto", thinking: { includeThoughts: true } },
		{ model: "gemini-2.5-flash", summary: null, thinking: { includeThoughts: false, thinkingBudget: -1 } },
		{ model: "gemini-2.5-flash-lite", summary: null, thinking: { includeThoughts: false, thinkingBudget: -1 } },
		{ model: "gemini-2.5-pro", summary: "auto", thinking: { includeThoughts: true, thinkingBudget: -1 } },
	] as const;
	const requests: { url: string; generation: unknown }[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const body: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(body));
		requests.push({ url, generation: body["generationConfig"] });
		return sse({ candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Done" }] } }] });
	});
	for (const { model, summary } of cases) {
		await provider.send(context({ api_base: base, model, reasoning_summary: summary }));
	}
	assert.deepEqual(requests, cases.map(({ model, thinking }) => ({
		url: `${base}/models/${model}:streamGenerateContent?alt=sse`,
		generation: thinking ? { thinkingConfig: thinking } : undefined,
	})));
});

test("SSE idle timeout cancels the original response body before retry", async () => {
	let cancelled = false;
	const source = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
	const stream = iterSse(source, new AbortController().signal, 10);
	await assert.rejects(stream.next(), TimeoutError);
	assert.equal(cancelled, true);
});

test("Responses falls back to HTTP when the WebSocket upgrade stalls", async () => {
	const sockets = new Set<Duplex>();
	const server = createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ status: "completed", output: [] }));
	});
	server.on("upgrade", (_req, socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		let fallback = "";
		const response = await new OpenAIResponsesProvider().send({
			...context({
				api_base: `http://127.0.0.1:${address.port}/v1`,
				mid_turn_steering: true,
				stream_idle_timeout_ms: 75,
			}),
			steerable: true,
			signal: AbortSignal.timeout(2_000),
			fallbackHttp(detail) { fallback = detail; },
		});
		assert.match(fallback, /WebSocket idle/);
		assert.equal(response.status, "completed");
	} finally {
		for (const socket of sockets) socket.destroy();
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
	}
});

function retryAgent(t: TestContext, config: JsonObject, steerable = false): Agent {
	const root = mkdtempSync(join(tmpdir(), "freehand-provider-attempts-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = new Agent({
		sessionDir: join(root, "session"), homeDir: join(root, "home"), logToStderr: false, steerable,
	});
	writeFileSync(join(agent.sessionDir, "config.json"), JSON.stringify({
		auth: "none", workdir: root, api_base: "http://127.0.0.1:1/v1", ...config,
	}));
	agent.start();
	return agent;
}

for (const provider of ["anthropic", "openai-chat"] as const) {
	test("CallTrace closes the rejected " + provider + " option attempt before recording its replacement", async (t) => {
		const agent = retryAgent(t, { provider, model: provider === "anthropic" ? "claude-opus-5-5" : "fixture-chat" });
		const bodies: JsonObject[] = [];
		const failure = provider === "anthropic"
			? "cache_control: Extra inputs are not permitted" : "Unsupported stream_options";
		const answer = "Trace attempt succeeded.";
		t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
			const body: unknown = JSON.parse(String(request.body));
			assert.ok(isJsonObject(body));
			bodies.push(body);
			if (bodies.length === 1) return Response.json({ error: { message: failure } }, { status: 400 });
			return Response.json(provider === "anthropic" ? {
				stop_reason: "end_turn", content: [{ type: "text", text: answer }],
			} : {
				choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }],
			});
		});
		assert.equal((await agent.submit("Check trace attempts.")).summary, answer);
		const trace = new TraceReader(agent.trace.dir);
		assert.equal(bodies.length, 2);
		assert.deepEqual([...trace.requests.keys()], [1, 2]);
		assert.ok(trace.verify(1) && trace.verify(2));
		assert.deepEqual(trace.body(1), bodies[0]);
		assert.deepEqual(trace.body(2), bodies[1]);
		assert.deepEqual(trace.responses.get(1)?.map((rec) => [rec["ok"], rec["status"]]), [[false, 400]]);
		assert.match(String(trace.responses.get(1)?.[0]?.["error"]), new RegExp(failure));
		assert.deepEqual(trace.responses.get(2)?.map((rec) => rec["ok"]), [true]);
	});
}

class ScriptedSocket extends EventTarget {
	public constructor(private readonly receive: (payload: JsonObject) => void) {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}

	public send(raw: string): void {
		const body: unknown = JSON.parse(raw);
		assert.ok(isJsonObject(body));
		queueMicrotask(() => this.receive(body));
	}

	public frame(event: JsonObject): void {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
	}

	public close(): void {}
}

function completedResponse(id: string, text: string, usage: JsonObject | null): JsonObject {
	return {
		id, status: "completed", model: "gpt-6-astra", usage,
		output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
	};
}

const wsUsageA = { input_tokens: 100, output_tokens: 5, cost_usd: 0.30 };
const wsUsageB = { input_tokens: 140, output_tokens: 7, cost_usd: 0.40 };
const finalUsage = { input_tokens: 50, output_tokens: 9, cost_usd: 0.50 };
const wsScenarios = [
	{ name: "HTTPS replays a previously billed response ID", fallback: true, id: "resp_b", usage: wsUsageB,
		calls: 2, input: 240, output: 12, cost: 0.7 },
	{ name: "HTTPS returns a fresh billable response ID", fallback: true, id: "resp_retry", usage: finalUsage,
		calls: 3, input: 290, output: 21, cost: 1.2 },
	{ name: "HTTPS terminal event does not claim usage", fallback: true, id: "resp_retry", usage: null,
		calls: 3, input: 240, output: 12, cost: 0.7 },
	{ name: "transient stream error retries WebSocket with a fresh billable response", fallback: false, id: "resp_retry", usage: finalUsage,
		calls: 3, input: 290, output: 21, cost: 1.2 },
	{ name: "transient stream error retries WebSocket with a replayed response ID", fallback: false, id: "resp_a", usage: wsUsageA,
		calls: 2, input: 240, output: 12, cost: 0.7 },
] as const;

for (const scenario of wsScenarios) {
	test("Responses preserves reported steering charges when " + scenario.name, async (t) => {
		const agent = retryAgent(t, {
			model: "fixture-responses", mid_turn_steering: true, stream_max_retries: scenario.fallback ? 0 : 1, max_turns: 2,
		}, true);
		const wire: JsonObject[] = [];
		let sockets = 0;
		let httpCalls = 0;
		const finish = completedResponse(scenario.id, "Clean retry answer.", scenario.usage);
		const assertChargesSaved = () => {
			const meta: unknown = JSON.parse(readFileSync(join(agent.stateDir, "meta.json"), "utf8"));
			assert.ok(isJsonObject(meta));
			assert.equal(meta["input_tokens"], 240);
			assert.equal(meta["cost_usd"], 0.7);
		};
		const emitCompleted = (socket: ScriptedSocket, response: JsonObject) => {
			socket.frame({ type: "response.completed", response });
		};
		t.mock.method(globalThis, "WebSocket", function () {
			const attempt = ++sockets;
			const a = completedResponse("resp_a", "Earlier response A.", wsUsageA);
			const b = completedResponse("resp_b", "Earlier response B.", wsUsageB);
			const socket = new ScriptedSocket((payload) => {
				wire.push(payload);
				if (attempt > 1) {
					assert.equal(payload["type"], "response.create");
					assertChargesSaved();
					emitCompleted(socket, finish);
				} else if (payload["type"] === "response.create") {
					socket.frame({ type: "response.created", response: { id: "resp_a" } });
					socket.frame({ type: "response.output_text.delta", delta: "A partial" });
				} else if (payload["previous_response_id"] === "resp_a") {
					socket.frame({ type: "response.steer.accepted" });
					emitCompleted(socket, a);
					emitCompleted(socket, a);
					socket.frame({ type: "response.created", response: { id: "resp_b" } });
					emitCompleted(socket, a);
					socket.frame({ type: "response.output_text.delta", delta: "B partial" });
				} else {
					assert.equal(payload["previous_response_id"], "resp_b");
					socket.frame({ type: "response.steer.accepted" });
					emitCompleted(socket, { ...b, usage: null });
					emitCompleted(socket, b);
					socket.frame({ type: "response.created", response: { id: "resp_c" } });
					socket.frame({ type: "response.output_text.delta", delta: "C partial", usage: finalUsage });
					if (scenario.fallback) socket.dispatchEvent(new Event("close"));
					else socket.frame({
						type: "error", error: { code: "fixture_transient", message: "Retry the stream.", retry_after_ms: 1 },
					});
				}
			});
			return socket;
		});
		t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
			httpCalls += 1;
			assertChargesSaved();
			const payload: unknown = JSON.parse(String(request.body));
			assert.ok(isJsonObject(payload));
			wire.push(payload);
			return Response.json(finish);
		});
		const stream: string[] = [];
		agent.observer = (event) => {
			if (event.kind !== "stream") return;
			stream.push(event.event.kind);
			if (event.event.kind !== "response.output_text.delta") return;
			if (event.event.delta === "A partial") agent.queueMessage("Steer once.");
			if (event.event.delta === "B partial") agent.queueMessage("Steer again.");
		};
		assert.equal((await agent.submit("Prompt stays native.")).summary, "Clean retry answer.");
		assert.equal(sockets, scenario.fallback ? 1 : 2);
		assert.equal(httpCalls, scenario.fallback ? 1 : 0);
		assert.equal(wire.length, 4);
		const [first, , , retry] = wire;
		assert.deepEqual(retry?.["input"], first?.["input"]);
		assert.doesNotMatch(JSON.stringify(agent.items), /C partial|Earlier response/);
		assert.equal(stream.filter((kind) => kind === "response.completed").length, scenario.fallback ? 2 : 3);
		assert.equal(agent.meta.model_calls, scenario.calls);
		assert.equal(agent.meta.input_tokens, scenario.input);
		assert.equal(agent.meta.output_tokens, scenario.output);
		assert.equal(agent.meta.cost_usd, scenario.cost);
		assert.equal(agent.meta.cost_known, scenario.usage !== null);
		if (!scenario.usage) assert.equal(agent.meta.last_context_tokens, 140);
		const trace = new TraceReader(agent.trace.dir);
		assert.deepEqual([...trace.requests.keys()], [1, 2]);
		assert.ok(trace.verify(1) && trace.verify(2));
		assert.deepEqual(trace.body(1), first);
		assert.deepEqual(trace.body(2), retry);
		assert.deepEqual(trace.responses.get(1)?.map((rec) => rec["ok"]), [false]);
		assert.deepEqual(trace.responses.get(2)?.map((rec) => rec["ok"]), [true]);
		assert.equal(trace.responses.get(2)?.[0]?.["response_id"], scenario.id);
		if (!scenario.usage) assert.equal(trace.responses.get(2)?.[0]?.["usage"], null);
	});
}

test("Anthropic materializes path images at send time, including nested tool results, and retains the native transcript", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-path-image-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bytes = Buffer.from("GIF89a-fixture");
	writeFileSync(join(root, "diagram.gif"), bytes);
	writeFileSync(join(root, "private.gif"), bytes);
	const cache_control = { type: "ephemeral" };
	const native = { type: "image", source: { type: "url", url: "https://example.invalid/image" } };
	const blocks = [
		{ type: "tool_result", tool_use_id: "tool", content: [{ type: "image", path: "diagram.gif", cache_control }] },
		native, { type: "image", path: "missing" }, { type: "image", path: "private.gif" },
	];
	const items = [{ role: "user", content: blocks }];
	const before = JSON.stringify(items);
	t.mock.method(globalThis, "fetch", async (_url: string, req: RequestInit) => {
		const body: unknown = JSON.parse(String(req.body));
		assert.ok(isJsonObject(body));
		assert.deepEqual(body["messages"], [{ role: "user", content: [
			{ type: "tool_result", tool_use_id: "tool", content: [{ type: "image", cache_control,
				source: { type: "base64", media_type: "image/gif", data: bytes.toString("base64") } }] },
			native, { type: "text", text: "[harness] image not sent: 'missing' does not exist or is not a regular file." },
			{ type: "text", text: "[harness] image not sent: 'private.gif' is outside the session's readable paths." },
		] }]);
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
	});
	await new AnthropicProvider().send({ ...context({ workdir: root, stream: false }, items),
		allowLocalImage: path => !path.endsWith("private.gif") });
	assert.equal(JSON.stringify(items), before);
});

test("Chat Completions normalizes malformed image shapes on the wire, preserves original transcript, and strips all image shapes", async (t) => {
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u0AAAAASUVORK5CYII=";
	const url = `data:image/png;base64,${data}`;
	const native = { type: "image_url", image_url: { url } };
	const unavailable = "[harness] image not sent: missing or invalid image URL or source.";
	const forms: JsonObject[] = [
		native,
		{ type: "image_url", image_url: native },
		{ type: "image_url", image_url: { image_url: native } },
		{ type: "image_url", image_url: url },
		{ type: "input_image", image_url: url },
		{ type: "image", source: { type: "base64", media_type: "image/png", data } },
		{ type: "image", source: { type: "url", url } },
	];

	let capturedMessages: unknown;
	t.mock.method(globalThis, "fetch", async (_url: string, req: RequestInit) => {
		const body: unknown = JSON.parse(String(req.body));
		assert.ok(isJsonObject(body));
		capturedMessages = body["messages"];
		return Response.json({ model: "fake", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
	});

	const provider = new OpenAIChatProvider();
	for (const block of forms) {
		const items: JsonObject[] = [{ role: "user", content: [{ type: "text", text: "Keep the investigation." }, structuredClone(block)] }];
		const snapshot = JSON.stringify(items);
		await provider.send(context({ provider: "openai-chat", api_base: "https://example.invalid/v1", model: "deepseek-v4-pro", stream: false }, items));
		assert.deepEqual(capturedMessages, [
			{ role: "system", content: "Use bash and return an answer." },
			{ role: "user", content: [{ type: "text", text: "Keep the investigation." }, native] },
		]);
		assert.equal(JSON.stringify(items), snapshot);
	}

	const repaired: JsonObject[] = [
		{ type: "input_image", image_url: url, detail: "high" },
		{ type: "image_url", image_url: url, detail: "high" },
		{ type: "image_url", image_url: { type: "image_url", image_url: { url, detail: "high" } } },
	];
	for (const block of repaired) {
		const items: JsonObject[] = [{ role: "user", content: [{ ...structuredClone(block), cache_control: { type: "ephemeral" } }] }];
		const snapshot = JSON.stringify(items);
		await provider.send(context({ provider: "openai-chat", api_base: "https://example.invalid/v1", model: "deepseek-v4-pro", stream: false }, items));
		assert.deepEqual(capturedMessages, [
			{ role: "system", content: "Use bash and return an answer." },
			{ role: "user", content: [{ type: "image_url", image_url: { url, detail: "high" }, cache_control: { type: "ephemeral" } }] },
		]);
		assert.equal(JSON.stringify(items), snapshot);
	}

	const unusable: JsonObject[] = [
		{ type: "image_url" },
		{ type: "image_url", image_url: null },
		{ type: "image_url", image_url: "" },
		{ type: "image_url", image_url: [] },
		{ type: "image_url", image_url: { url: 42 } },
		{ type: "image_url", image_url: { url: "" } },
		{ type: "image_url", image_url: { image_url: { image_url: [] } } },
		{ type: "input_image", image_url: {} },
		{ type: "image", source: null },
		{ type: "image", source: [] },
		{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
		{ type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "AAAA" } },
		{ type: "image", source: { type: "url", url: 42 } },
	];
	for (const block of unusable) {
		const items: JsonObject[] = [{ role: "user", content: [{ ...structuredClone(block), cache_control: { type: "ephemeral" } }] }];
		const snapshot = JSON.stringify(items);
		await provider.send(context({ provider: "openai-chat", api_base: "https://example.invalid/v1", model: "deepseek-v4-pro", stream: false }, items));
		assert.deepEqual(capturedMessages, [
			{ role: "system", content: "Use bash and return an answer." },
			{ role: "user", content: [{ type: "text", text: unavailable, cache_control: { type: "ephemeral" } }] },
		]);
		assert.equal(JSON.stringify(items), snapshot);
	}

	const openRouterItems: JsonObject[] = [{ role: "user", content: [{ type: "image_url", image_url: url }] }];
	const openRouterSnap = JSON.stringify(openRouterItems);
	await provider.send(context({
		provider: "openai-chat",
		api_base: "https://openrouter.ai/api/v1",
		model: "anthropic/claude-opus-5-5",
		stream: false,
	}, openRouterItems));
	assert.deepEqual((capturedMessages as JsonObject[])[1], {
		role: "user",
		content: [{ ...native, cache_control: { type: "ephemeral" } }],
	});
	assert.equal(JSON.stringify(openRouterItems), openRouterSnap);

	const stripTarget: JsonObject[] = [{
		role: "user",
		content: [
			{ type: "text", text: "keep" },
			native,
			{ type: "input_image", image_url: url },
			{ type: "image", source: { type: "url", url } },
		],
	}];
	assert.equal(provider.stripImages(stripTarget), 3);
	assert.deepEqual(stripTarget, [{
		role: "user",
		content: [
			{ type: "text", text: "keep" },
			{ type: "text", text: IMAGE_REMOVED_NOTE },
			{ type: "text", text: IMAGE_REMOVED_NOTE },
			{ type: "text", text: IMAGE_REMOVED_NOTE },
		],
	}]);
});

test("Providers send freehand/<version> User-Agent by default while preserving explicit case-insensitive User-Agent headers", async (t) => {
	assert.equal(CORE_VERSION, JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);
	assert.equal(USER_AGENT, "freehand/0.1.2");
	for (const headerName of [null, "User-Agent", "user-agent", "USER-AGENT", "uSeR-aGeNt"] as const) {
		const input: Record<string, string> = { "Content-Type": "application/json", "X-Test-Header": "unchanged" };
		if (headerName) input[headerName] = "custom-client/1.0";
		const copy = { ...input };
		const applied = withDefaultUserAgent(input);
		assert.deepEqual(input, copy);
		assert.equal(new Headers(applied).get("user-agent"), headerName ? "custom-client/1.0" : USER_AGENT);
		assert.equal(applied["X-Test-Header"], "unchanged");
	}

	const seenAgents: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, req: RequestInit) => {
		seenAgents.push(new Headers(req.headers).get("user-agent") ?? "");
		if (url.includes("/chat/completions")) {
			return Response.json({ model: "fake", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
		}
		if (url.includes("/messages")) {
			return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] });
		}
		if (url.includes(":generateContent")) {
			return Response.json({ candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "ok" }] } }] });
		}
		return Response.json({ status: "completed", output: [] });
	});

	await new OpenAIResponsesProvider().send(context({ api_base: "https://example.invalid/v1", stream: false }));
	await new OpenAIChatProvider().send(context({ provider: "openai-chat", api_base: "https://example.invalid/v1", stream: false }));
	await new AnthropicProvider().send(context({ provider: "anthropic", api_base: "https://example.invalid/v1", stream: false }));
	await new GeminiProvider().send(context({ provider: "gemini", api_base: "https://example.invalid/v1beta", model: "gemini-4-neon", stream: false }));
	assert.deepEqual(seenAgents, [USER_AGENT, USER_AGENT, USER_AGENT, USER_AGENT]);
});
