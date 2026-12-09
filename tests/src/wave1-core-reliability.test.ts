import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
	Agent,
	AnthropicProvider,
	DEFAULT_CONFIG,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	TraceReader,
	isJsonObject,
	toolSpecs,
	type AgentConfig,
	type JsonObject,
	type JsonValue,
	type ProviderName,
	type ProviderSendContext,
} from "@freehandts/core";

const SESSION_ID = "1234567890abcdef1234567890abcdef";

interface CapturedRequest {
	readonly url: string;
	readonly headers: IncomingMessage["headers"];
	readonly body: JsonObject;
}

async function startLoopback(
	t: TestContext,
	handler: (req: CapturedRequest, res: ServerResponse, index: number) => void | Promise<void>,
): Promise<{ readonly baseUrl: string; readonly requests: CapturedRequest[] }> {
	const requests: CapturedRequest[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		const captured: CapturedRequest = {
			url: req.url ?? "/",
			headers: req.headers,
			body: isJsonObject(parsed) ? parsed : {},
		};
		const index = requests.length;
		requests.push(captured);
		await handler(captured, res, index);
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, requests };
}

function makeAgent(t: TestContext, config: Partial<AgentConfig>, steerable = false): {
	readonly root: string;
	readonly sessionDir: string;
	readonly workdir: string;
	readonly homeDir: string;
	readonly agent: Agent;
	open(): Agent;
} {
	const root = mkdtempSync(join(tmpdir(), "fht-w1-core-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workdir = join(root, "work");
	const homeDir = join(root, "home");
	const sessionDir = join(homeDir, "sessions", "session");
	const agent = new Agent({ sessionDir, homeDir, logToStderr: false, steerable });
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			auth: "none",
			stream: false,
			workdir,
			request_max_retries: 0,
			stream_max_retries: 0,
			unbounded_connection_retries: false,
			...config,
		}),
	);
	agent.start();
	const open = () => new Agent({ sessionDir, homeDir, logToStderr: false, steerable });
	return { root, sessionDir, workdir, homeDir, agent, open };
}

function directSendCtx(
	overrides: Partial<AgentConfig>,
	items: readonly JsonObject[] = [],
	recordSending: ProviderSendContext["recordSending"] = () => {},
): ProviderSendContext {
	return {
		cfg: { ...DEFAULT_CONFIG, stream: false, ...overrides },
		prompt: "Use the tools.",
		items,
		tools: toolSpecs(),
		sessionId: SESSION_ID,
		token: "fixture-token",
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
		recordSending,
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
	};
}

function readJournal(sessionDir: string): JsonObject[] {
	const raw = readFileSync(join(sessionDir, "log", "journal.jsonl"), "utf8").trim();
	if (!raw) return [];
	return raw
		.split("\n")
		.map((line) => JSON.parse(line) as unknown)
		.filter(isJsonObject);
}

class ScriptedSocket extends EventTarget {
	public readonly sent: JsonObject[] = [];
	public constructor(private readonly onSend: (payload: JsonObject, socket: ScriptedSocket) => void) {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}
	public send(raw: string): void {
		const parsed: unknown = JSON.parse(raw);
		assert.ok(isJsonObject(parsed));
		this.sent.push(parsed);
		queueMicrotask(() => this.onSend(parsed, this));
	}
	public frame(payload: JsonObject): void {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
	}
	public close(): void {}
}

// ============================================================================
// #207: Fatal context overflow detection (5xx, Retry-After, streamed errors),
// transient retry preservation, rollback, and bounded compaction
// ============================================================================

test("#207 HTTP 500 context overflow with Retry-After is fatal in 1 call across all providers and Anthropic cache modes", async (t) => {
	const cases: ReadonlyArray<{
		readonly name: string;
		readonly provider: ProviderName;
		readonly model: string;
		readonly extra?: Partial<AgentConfig>;
	}> = [
		{ name: "openai-responses", provider: "openai-responses", model: "gpt-6-astra" },
		{ name: "openai-chat", provider: "openai-chat", model: "custom-chat" },
		{ name: "anthropic-auto", provider: "anthropic", model: "claude-opus-5-5", extra: { cache_control_mode: "auto" } },
		{ name: "anthropic-blocks", provider: "anthropic", model: "claude-opus-5-5", extra: { cache_control_mode: "blocks" } },
		{ name: "gemini", provider: "gemini", model: "gemini-4-neon" },
	];

	for (const tc of cases) {
		const server = await startLoopback(t, (_req, res) => {
			res.writeHead(500, { "Content-Type": "application/json", "Retry-After": "5" });
			res.end(JSON.stringify({ error: { message: "Failed: request exceeded the model's context size." } }));
		});
		const { agent } = makeAgent(t, {
			provider: tc.provider,
			model: tc.model,
			api_base: server.baseUrl,
			request_max_retries: 3,
			stream_max_retries: 3,
			context_window: 32_000,
			...tc.extra,
		});
		const started = performance.now();
		const res = await agent.submit("Overflow me.");
		const elapsed = performance.now() - started;
		assert.equal(res.status, "context_full", tc.name);
		assert.equal(server.requests.length, 1, `${tc.name} must not retry 5xx overflow`);
		assert.ok(elapsed < 1500, `${tc.name} slept on Retry-After (${elapsed.toFixed(0)}ms)`);
	}
});

test("#207 HTTP 200 SSE mid-stream context overflow is fatal in 1 call across providers and Anthropic cache modes", async (t) => {
	const cases: ReadonlyArray<{
		readonly name: string;
		readonly provider: ProviderName;
		readonly model: string;
		readonly extra?: Partial<AgentConfig>;
		readonly ssePayload: string;
	}> = [
		{
			name: "openai-responses error event",
			provider: "openai-responses",
			model: "gpt-6-astra",
			ssePayload:
				'data: {"type":"error","error":{"code":"server_error","message":"Request exceeded the model\'s context size"}}\n\n',
		},
		{
			name: "openai-responses response.failed event",
			provider: "openai-responses",
			model: "gpt-6-astra",
			ssePayload:
				'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"This prompt is too long for the model"}}}\n\n',
		},
		{
			name: "openai-chat stream error",
			provider: "openai-chat",
			model: "custom-chat",
			ssePayload:
				'data: {"error":{"code":"internal_error","message":"Request exceeded the model\'s context size"}}\n\n',
		},
		{
			name: "anthropic auto stream error",
			provider: "anthropic",
			model: "claude-opus-5-5",
			extra: { cache_control_mode: "auto" },
			ssePayload:
				'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"prompt is too long: exceeded the model\'s context size"}}\n\n',
		},
		{
			name: "anthropic blocks stream error",
			provider: "anthropic",
			model: "claude-opus-5-5",
			extra: { cache_control_mode: "blocks" },
			ssePayload:
				'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"prompt is too long: exceeded the model\'s context size"}}\n\n',
		},
		{
			name: "gemini stream error",
			provider: "gemini",
			model: "gemini-4-neon",
			ssePayload:
				'data: {"error":{"status":"INTERNAL","message":"Request exceeded the model\'s context size"}}\n\n',
		},
	];

	for (const tc of cases) {
		const server = await startLoopback(t, (_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream", "Retry-After": "5" });
			res.end(tc.ssePayload);
		});
		const { agent } = makeAgent(t, {
			provider: tc.provider,
			model: tc.model,
			api_base: server.baseUrl,
			stream: true,
			request_max_retries: 2,
			stream_max_retries: 2,
			...tc.extra,
		});
		const started = performance.now();
		const res = await agent.submit("Stream overflow.");
		const elapsed = performance.now() - started;
		assert.equal(res.status, "context_full", tc.name);
		assert.equal(server.requests.length, 1, `${tc.name} must not retry streamed overflow`);
		assert.ok(elapsed < 1500, `${tc.name} slept on Retry-After (${elapsed.toFixed(0)}ms)`);
	}
});

test("#207 preserves transient HTTP 5xx and rate-limit retries", async (t) => {
	const server = await startLoopback(t, (_req, res, index) => {
		if (index === 0) {
			res.writeHead(500, { "Content-Type": "application/json", "Retry-After": "0" });
			res.end(JSON.stringify({ error: { message: "transient backend glitch" } }));
			return;
		}
		if (index === 1) {
			// Rate-limit wording must NOT be misclassified as fatal context overflow.
			res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0" });
			res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "too many requests; exceeded the model's context size rate limit" } }));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "resp_ok",
				model: "gpt-6-astra",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Recovered." }] }],
			}),
		);
	});
	const { agent } = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: server.baseUrl,
		request_max_retries: 2,
		stream_max_retries: 2,
	});
	const res = await agent.submit("Transient errors should retry.");
	assert.equal(res.status, "replied");
	assert.equal(res.summary, "Recovered.");
	assert.equal(server.requests.length, 3);
});

test("#207 preserves editedPending rollback on HTTP 400 while failing immediately on HTTP 500 overflow", async (t) => {
	// 1. HTTP 400 with editedPending restores last_good.
	const rollbackServer = await startLoopback(t, (_req, res, index) => {
		if (index === 1) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "context length exceeded after bad edit" } }));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `resp_${index}`,
				model: "gpt-6-astra",
				status: "completed",
				usage: { input_tokens: 20, output_tokens: 5 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Ok ${index}` }] }],
			}),
		);
	});
	const f1 = makeAgent(t, { provider: "openai-responses", model: "gpt-6-astra", api_base: rollbackServer.baseUrl });
	assert.equal((await f1.agent.submit("Turn 1")).status, "replied");
	writeFileSync(
		join(f1.sessionDir, "transcript.json"),
		JSON.stringify({ items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Huge edit" }] }] }),
	);
	const r1 = await f1.agent.submit("Turn 2");
	assert.equal(r1.status, "replied");
	assert.equal(rollbackServer.requests.length, 3); // turn 1 + rejected edit + restored retry

	// 2. HTTP 500 fm serve overflow with editedPending does NOT retry and returns context_full.
	const fatalServer = await startLoopback(t, (_req, res, index) => {
		if (index === 0) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: "resp_0",
					model: "gpt-6-astra",
					status: "completed",
					usage: { input_tokens: 20, output_tokens: 5 },
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Ok 0" }] }],
				}),
			);
			return;
		}
		res.writeHead(500, { "Content-Type": "application/json", "Retry-After": "5" });
		res.end(JSON.stringify({ error: { message: "exceeded the model's context size" } }));
	});
	const f2 = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: fatalServer.baseUrl,
		request_max_retries: 2,
		stream_max_retries: 2,
	});
	assert.equal((await f2.agent.submit("Turn 1")).status, "replied");
	writeFileSync(
		join(f2.sessionDir, "transcript.json"),
		JSON.stringify({ items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Huge edit" }] }] }),
	);
	const r2 = await f2.agent.submit("Turn 2");
	assert.equal(r2.status, "context_full");
	assert.equal(fatalServer.requests.length, 2); // turn 1 + single fatal overflow call
});

test("#207 overflow triggers bounded compaction once and counts summary calls separately", async (t) => {
	for (const { enabled, status, stillOverflows } of [
		{ enabled: true, status: 500, stillOverflows: false },
		{ enabled: true, status: 500, stillOverflows: true },
		{ enabled: false, status: 400, stillOverflows: false },
		{ enabled: false, status: 400, stillOverflows: true },
	]) {
		const label = `enabled=${enabled} status=${status} stillOverflows=${stillOverflows}`;
		let turnCalls = 0;
		let summaryCalls = 0;
		const server = await startLoopback(t, (req, res) => {
			const tools = Array.isArray(req.body["tools"]) ? req.body["tools"] : [];
			const isSummary = tools.length === 0;
			if (isSummary) {
				summaryCalls += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						id: `sum_${summaryCalls}`,
						model: "gpt-6-astra",
						status: "completed",
						usage: { input_tokens: 80, output_tokens: 15 },
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Short checkpoint." }] }],
					}),
				);
				return;
			}
			turnCalls += 1;
			if (turnCalls === 1 || stillOverflows) {
				res.writeHead(status, { "Content-Type": "application/json", "Retry-After": "5" });
				res.end(JSON.stringify({ error: { message: "Request exceeded the model's context size" } }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `turn_${turnCalls}`,
					model: "gpt-6-astra",
					status: "completed",
					usage: { input_tokens: 60, output_tokens: 10 },
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Compacted reply." }] }],
				}),
			);
		});

		const { agent, sessionDir } = makeAgent(t, {
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: server.baseUrl,
			context_window: null,
			request_max_retries: 2,
			stream_max_retries: 2,
			compaction: { enabled, threshold_tokens: null, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
		});
		agent.items = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Earlier long context. ".repeat(80) }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Earlier long reply. ".repeat(80) }] },
		];
		agent.saveTranscript();
		agent.saveMeta();

		const res = await agent.submit("Continue.");
		assert.equal(turnCalls, 2, `${label}: initial overflow + 1 post-compaction turn`);
		assert.equal(summaryCalls, 1, `${label}: bounded to exactly 1 summary call`);
		assert.equal(server.requests.length, 3, label);
		assert.equal(res.status, stillOverflows ? "context_full" : "replied", label);
		if (!stillOverflows) assert.equal(res.summary, "Compacted reply.", label);
		const journal = readFileSync(join(sessionDir, "log", "journal.jsonl"), "utf8");
		assert.match(journal, new RegExp(`"kind":"compaction".*"reason":"overflow".*"fallback":${String(!enabled)}`), label);
	}
});

// ============================================================================
// #99: String tool outputs on Chat wire (standard, strict gateway, Mistral,
// OpenRouter Anthropic cache, CallTrace integrity, un-mutated transcript)
// ============================================================================

test("#99 Chat Completions stringifies array/null tool content on strict gateways and Mistral without mutating transcript", async (t) => {
	for (const model of ["custom-chat", "mistral-large-4"]) {
		const isMistral = model.startsWith("mistral");
		const server = await startLoopback(t, (req, res) => {
			const messages = Array.isArray(req.body["messages"]) ? req.body["messages"].filter(isJsonObject) : [];
			const toolMsgs = messages.filter((m) => m["role"] === "tool");
			for (const tm of toolMsgs) {
				if (typeof tm["content"] !== "string") {
					res.writeHead(422, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: { message: "messages.tool.content must be a string" } }));
					return;
				}
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					model,
					choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Strict gateway ok." } }],
					usage: { prompt_tokens: 40, completion_tokens: 5 },
				}),
			);
		});

		const { agent, sessionDir, homeDir } = makeAgent(t, {
			provider: "openai-chat",
			model,
			api_base: server.baseUrl,
			status_line: false,
		});
		const arrayToolContent: JsonValue = [
			{ type: "text", text: "line one\n" },
			{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
			{ type: "output_text", text: "line two" },
		];
		const initialItems: JsonObject[] = [
			{ role: "user", content: "Run check." },
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{ id: "call_long_unusual_id_1", type: "function", function: { name: "bash", arguments: '{"command":"echo hi"}' } },
					{ id: "call_long_unusual_id_2", type: "function", function: { name: "bash", arguments: '{"command":"true"}' } },
				],
			},
			{ role: "tool", tool_call_id: "call_long_unusual_id_1", content: arrayToolContent },
			{ role: "tool", tool_call_id: "call_long_unusual_id_2", content: null },
		];
		const transcriptPath = join(sessionDir, "transcript.json");
		agent.items = structuredClone(initialItems);
		agent.saveTranscript();
		agent.saveMeta();

		const res = await agent.submit("Continue.");
		assert.equal(res.status, "replied", model);
		assert.equal(res.summary, "Strict gateway ok.");
		assert.equal(server.requests.length, 1);

		const wireMessages = (server.requests[0]!.body["messages"] as JsonObject[]).filter(isJsonObject);
		const wireTools = wireMessages.filter((m) => m["role"] === "tool");
		assert.equal(wireTools.length, 2);
		assert.equal(wireTools[0]?.["content"], "line one\nline two");
		assert.equal(wireTools[1]?.["content"], "");
		if (isMistral) {
			assert.match(String(wireTools[0]?.["tool_call_id"]), /^[a-zA-Z0-9]{9}$/);
			assert.match(String(wireTools[1]?.["tool_call_id"]), /^[a-zA-Z0-9]{9}$/);
		}

		// Stored transcript keeps the exact array/null tool content untouched.
		const savedRaw: unknown = JSON.parse(readFileSync(transcriptPath, "utf8"));
		assert.ok(isJsonObject(savedRaw) && Array.isArray(savedRaw["items"]));
		assert.deepEqual(savedRaw["items"][2], initialItems[2]);
		assert.deepEqual(savedRaw["items"][3], initialItems[3]);

		// CallTrace verification succeeds against the wire request via both TraceReader and CLI `fht trace --verify`.
		const trace = new TraceReader(agent.trace.dir);
		assert.ok(trace.verify(1), `${model} CallTrace must verify`);
		const cliBin = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
		const { stdout: verifyOut } = await execFileAsync(process.execPath, [cliBin, "trace", "--verify", "session"], {
			encoding: "utf8",
			env: { ...process.env, FREEHANDTS_HOME: homeDir },
		});
		assert.match(verifyOut, /1 of 1 requests rebuild byte-for-byte/);
	}
});

test("#99 OpenRouter Anthropic cache marks stringified trailing tool message without mutating ctx.items", async (t) => {
	let capturedBody: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const parsed: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(parsed));
		capturedBody = parsed;
		return Response.json({
			model: "anthropic/claude-opus-5-5",
			choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
			usage: { prompt_tokens: 10, completion_tokens: 2 },
		});
	});
	const items: JsonObject[] = [
		{ role: "user", content: "Start" },
		{ role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "tool " }, { type: "input_text", text: "output" }] },
	];
	const before = JSON.stringify(items);
	await new OpenAIChatProvider().send(
		directSendCtx({ provider: "openai-chat", api_base: "https://openrouter.ai/api/v1", model: "anthropic/claude-opus-5-5" }, items),
	);
	assert.equal(JSON.stringify(items), before);
	const wireMessages = capturedBody["messages"] as JsonObject[];
	const last = wireMessages.at(-1);
	assert.equal(last?.["role"], "tool");
	assert.deepEqual(last?.["content"], [{ type: "text", text: "tool output", cache_control: { type: "ephemeral" } }]);
});

// ============================================================================
// #181 / #185 / #184-wire: Provider-specific effort mapping
// ============================================================================

test("#181/#185 MiniMax direct chat effort forwarding respects gateways and request_extra overrides", async (t) => {
	let captured: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const parsed: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(parsed));
		captured = parsed;
		return Response.json({
			model: "fixture",
			choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
			usage: { prompt_tokens: 5, completion_tokens: 1 },
		});
	});
	const chat = new OpenAIChatProvider();

	for (const model of ["MiniMax-M4", "MiniMax-M3.1-Flash"]) {
		for (const host of ["api.minimax.io", "api.minimax.cn", "api.minimaxi.com"]) {
			for (const effort of ["low", "medium", "high", "xhigh", "max", "off", "none"] as const) {
				await chat.send(
					directSendCtx({
						provider: "openai-chat",
						api_base: `https://${host}/v1`,
						model,
						reasoning_effort: effort,
					}),
				);
				assert.equal("thinking" in captured, false, `${model}@${host} effort=${effort}`);
				if (effort === "off" || effort === "none") {
					assert.equal("reasoning_effort" in captured, false, `${model}@${host} effort=${effort}`);
				} else {
					assert.equal(captured["reasoning_effort"], effort, `${model}@${host} effort=${effort}`);
				}
			}
		}
	}

	// Custom gateway for MiniMax-M4 must NOT emit reasoning_effort.
	await chat.send(
		directSendCtx({ provider: "openai-chat", api_base: "https://proxy.example/v1", model: "MiniMax-M4", reasoning_effort: "xhigh" }),
	);
	assert.equal("reasoning_effort" in captured, false);
	assert.equal("thinking" in captured, false);

	// OpenRouter keeps reasoning: { effort } and does not emit top-level reasoning_effort.
	await chat.send(
		directSendCtx({ provider: "openai-chat", api_base: "https://openrouter.ai/api/v1", model: "minimax/minimax-m4", reasoning_effort: "xhigh" }),
	);
	assert.deepEqual(captured["reasoning"], { effort: "xhigh" });
	assert.equal("reasoning_effort" in captured, false);

	// request_extra overrides always win.
	await chat.send(
		directSendCtx({
			provider: "openai-chat",
			api_base: "https://api.minimax.io/v1",
			model: "MiniMax-M4",
			reasoning_effort: "xhigh",
			request_extra: { reasoning_effort: "low" },
		}),
	);
	assert.equal(captured["reasoning_effort"], "low");

	// MiniMax-M3 (non-3.1) preserves adaptive/disabled thinking toggle.
	await chat.send(
		directSendCtx({ provider: "openai-chat", api_base: "https://api.minimax.io/v1", model: "MiniMax-M3", reasoning_effort: "off" }),
	);
	assert.deepEqual(captured["thinking"], { type: "disabled" });
	assert.equal("reasoning_effort" in captured, false);
});

test("#184-wire GLM 5.2+ effort mapping and Anthropic off/none thinking disabled across auto and blocks modes", async (t) => {
	let captured: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const parsed: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(parsed));
		captured = parsed;
		if (url.includes("/messages")) {
			return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 1 } });
		}
		return Response.json({
			model: "fixture",
			choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
			usage: { prompt_tokens: 5, completion_tokens: 1 },
		});
	});

	const chat = new OpenAIChatProvider();
	for (const model of ["glm-5.4", "glm-5.3-flash", "glm-5.3", "glm-6"]) {
		await chat.send(
			directSendCtx({ provider: "openai-chat", api_base: "https://open.bigmodel.cn/api/paas/v4", model, reasoning_effort: "high" }),
		);
		assert.deepEqual(captured["thinking"], { type: "enabled" }, model);
		assert.equal(captured["reasoning_effort"], "high", model);

		await chat.send(
			directSendCtx({ provider: "openai-chat", api_base: "https://api.z.ai/api/paas/v4", model, reasoning_effort: "none" }),
		);
		assert.deepEqual(captured["thinking"], { type: "enabled" }, `${model} off`);
		assert.equal("reasoning_effort" in captured, false, `${model} off`);
	}

	await chat.send(
		directSendCtx({ provider: "openai-chat", api_base: "https://api.z.ai/api/paas/v4", model: "glm-5.2", reasoning_effort: "max" }),
	);
	assert.deepEqual(captured["thinking"], { type: "enabled" });
	assert.equal(captured["reasoning_effort"], "max");

	await chat.send(
		directSendCtx({ provider: "openai-chat", api_base: "https://api.z.ai/api/paas/v4", model: "glm-5.2", reasoning_effort: "off" }),
	);
	assert.deepEqual(captured["thinking"], { type: "disabled" });
	assert.equal("reasoning_effort" in captured, false);

	for (const model of ["glm-5.1", "glm-5", "glm-4.7"]) {
		await chat.send(
			directSendCtx({ provider: "openai-chat", api_base: "https://api.z.ai/api/paas/v4", model, reasoning_effort: "high" }),
		);
		assert.deepEqual(captured["thinking"], { type: "enabled" }, model);
		assert.equal("reasoning_effort" in captured, false, model);
	}

	// OpenRouter GLM keeps OpenRouter reasoning object.
	await chat.send(
		directSendCtx({ provider: "openai-chat", api_base: "https://openrouter.ai/api/v1", model: "z-ai/glm-5.4", reasoning_effort: "high" }),
	);
	assert.deepEqual(captured["reasoning"], { effort: "high" });
	assert.equal("thinking" in captured, false);
	assert.equal("reasoning_effort" in captured, false);

	// Anthropic: modern Claude with off/none disables thinking and omits output_config in both auto and blocks modes.
	const anth = new AnthropicProvider();
	for (const cacheMode of ["auto", "blocks"] as const) {
		for (const effort of ["none", "off"] as const) {
			await anth.send(
				directSendCtx({
					provider: "anthropic",
					api_base: cacheMode === "blocks" ? "https://gateway.example/v1" : "https://api.anthropic.com",
					cache_control_mode: cacheMode,
					model: "claude-opus-5-5",
					reasoning_effort: effort,
				}),
			);
			assert.deepEqual(captured["thinking"], { type: "disabled" }, `${cacheMode}/${effort}`);
			assert.equal("output_config" in captured, false, `${cacheMode}/${effort}`);
		}
		await anth.send(
			directSendCtx({
				provider: "anthropic",
				api_base: cacheMode === "blocks" ? "https://gateway.example/v1" : "https://api.anthropic.com",
				cache_control_mode: cacheMode,
				model: "claude-opus-5-5",
				reasoning_effort: "high",
			}),
		);
		assert.deepEqual(captured["thinking"], { type: "adaptive" });
		assert.deepEqual(captured["output_config"], { effort: "high" });
	}

	// Legacy Claude omits both thinking and output_config even for off/none.
	await anth.send(
		directSendCtx({ provider: "anthropic", api_base: "https://api.anthropic.com", model: "claude-sonnet-4-5", reasoning_effort: "off" }),
	);
	assert.equal("thinking" in captured, false);
	assert.equal("output_config" in captured, false);
});

// ============================================================================
// P6d: Missing usage vs explicit zero across all 4 providers (streaming + JSON),
// call/latency/last_context_tokens preservation, repeated/late events & memory,
// and explicit budget semantics
// ============================================================================

test("P6d all 4 providers distinguish omitted usage from explicit zero across non-streaming and streaming", async (t) => {
	type UsageMode = "priced" | "omitted" | "zero";
	const providers: ReadonlyArray<{ readonly provider: ProviderName; readonly model: string }> = [
		{ provider: "openai-responses", model: "gpt-6-astra" },
		{ provider: "openai-chat", model: "gpt-6-astra" },
		{ provider: "anthropic", model: "claude-opus-5-5" },
		{ provider: "gemini", model: "gemini-4-neon" },
	];

	const respond = (provider: ProviderName, stream: boolean, mode: UsageMode, text: string, res: ServerResponse) => {
		if (provider === "openai-responses") {
			const usage =
				mode === "priced"
					? { input_tokens: 500, output_tokens: 20 }
					: mode === "zero"
						? { input_tokens: 0, output_tokens: 0 }
						: undefined;
			const payload = {
				id: `resp_${mode}_${stream}`,
				model: "gpt-6-astra",
				status: "completed",
				...(usage ? { usage } : {}),
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			};
			if (stream) {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end(`data: ${JSON.stringify({ type: "response.completed", response: payload })}\n\n`);
			} else {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(payload));
			}
			return;
		}
		if (provider === "openai-chat") {
			const usage =
				mode === "priced"
					? { prompt_tokens: 500, completion_tokens: 20 }
					: mode === "zero"
						? { prompt_tokens: 0, completion_tokens: 0 }
						: undefined;
			if (stream) {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const chunks = [
					`data: ${JSON.stringify({ model: "gpt-6-astra", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
					...(usage ? [`data: ${JSON.stringify({ model: "gpt-6-astra", choices: [], usage })}\n\n`] : []),
					"data: [DONE]\n\n",
				];
				res.end(chunks.join(""));
			} else {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						model: "gpt-6-astra",
						choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
						...(usage ? { usage } : {}),
					}),
				);
			}
			return;
		}
		if (provider === "anthropic") {
			const usage =
				mode === "priced"
					? { input_tokens: 500, output_tokens: 20 }
					: mode === "zero"
						? { input_tokens: 0, output_tokens: 0 }
						: undefined;
			if (stream) {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const startMsg = {
					model: "claude-opus-5-5",
					...(usage ? { usage: { input_tokens: usage.input_tokens } } : {}),
				};
				const deltaEv = {
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					// Also verify null input_tokens in message_delta does not clobber message_start input_tokens.
					...(usage ? { usage: { input_tokens: null, output_tokens: usage.output_tokens } } : {}),
				};
				res.end(
					[
						`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: startMsg })}\n\n`,
						`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
						`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
						`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
						`event: message_delta\ndata: ${JSON.stringify(deltaEv)}\n\n`,
						`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
					].join(""),
				);
			} else {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						model: "claude-opus-5-5",
						stop_reason: "end_turn",
						content: [{ type: "text", text }],
						...(usage ? { usage } : {}),
					}),
				);
			}
			return;
		}
		// gemini
		const usageMetadata =
			mode === "priced"
				? { promptTokenCount: 500, candidatesTokenCount: 20 }
				: mode === "zero"
					? { promptTokenCount: 0, candidatesTokenCount: 0 }
					: undefined;
		const chunk = {
			modelVersion: "gemini-4-neon",
			candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text }] } }],
			...(usageMetadata ? { usageMetadata } : {}),
		};
		if (stream) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(`data: ${JSON.stringify(chunk)}\n\n`);
		} else {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(chunk));
		}
	};

	for (const { provider, model } of providers) {
		for (const stream of [false, true]) {
			const label = `${provider} stream=${stream}`;

			// 1. Turn 1 (priced 500/20) -> Turn 2 (omitted usage with 65ms delay): preserves last_context_tokens=500, counts call+latency, marks cost_known=false.
			let step = 0;
			const omitServer = await startLoopback(t, async (_req, res) => {
				step += 1;
				if (step === 2) await new Promise((r) => setTimeout(r, 65));
				respond(provider, stream, step === 1 ? "priced" : "omitted", `Reply ${step}`, res);
			});
			const fOmit = makeAgent(t, { provider, model, api_base: omitServer.baseUrl, stream });
			assert.equal((await fOmit.agent.submit("First")).status, "replied", label);
			assert.equal(fOmit.agent.meta.model_calls, 1, label);
			assert.equal(fOmit.agent.meta.last_context_tokens, 500, label);
			assert.equal(fOmit.agent.meta.cost_known, true, label);
			const latencyBefore = fOmit.agent.meta.model_latency_s;

			assert.equal((await fOmit.agent.submit("Second")).status, "replied", label);
			assert.equal(fOmit.agent.meta.model_calls, 2, `${label}: omitted usage must count model_calls`);
			assert.ok(fOmit.agent.meta.model_latency_s > latencyBefore, `${label}: omitted usage must count latency`);
			assert.equal(fOmit.agent.meta.last_context_tokens, 500, `${label}: omitted usage must preserve last_context_tokens`);
			assert.equal(fOmit.agent.meta.cost_known, false, `${label}: omitted usage must set cost_known=false`);
			assert.equal(fOmit.agent.statusLine().includes("$"), false, `${label}: statusLine hides dollar amount when cost unknown`);
			const callLogs = readJournal(fOmit.sessionDir).filter((rec) => rec["kind"] === "model_call");
			assert.equal(callLogs.length, 2, label);
			assert.equal(callLogs[1]?.["input_tokens"], null, label);
			assert.equal(callLogs[1]?.["output_tokens"], null, label);
			assert.equal(callLogs[1]?.["cost_usd"], null, label);

			// 2. Explicit zero usage on priced model keeps cost_known=true and records 0 tokens and $0 cost.
			const zeroServer = await startLoopback(t, (_req, res) => {
				respond(provider, stream, "zero", "Zero reply", res);
			});
			const fZero = makeAgent(t, { provider, model, api_base: zeroServer.baseUrl, stream });
			assert.equal((await fZero.agent.submit("Zero")).status, "replied", `${label} zero`);
			assert.equal(fZero.agent.meta.model_calls, 1, `${label} zero`);
			assert.equal(fZero.agent.meta.cost_known, true, `${label} zero must keep cost_known=true`);
			assert.equal(fZero.agent.meta.cost_usd, 0, `${label} zero`);
			assert.equal(fZero.agent.meta.last_context_tokens, 0, `${label} zero`);
			const zeroLogs = readJournal(fZero.sessionDir).filter((rec) => rec["kind"] === "model_call");
			assert.equal(zeroLogs.length, 1, `${label} zero`);
			assert.equal(zeroLogs[0]?.["input_tokens"], 0, `${label} zero`);
			assert.equal(zeroLogs[0]?.["output_tokens"], 0, `${label} zero`);
			assert.equal(zeroLogs[0]?.["cost_usd"], 0, `${label} zero`);
		}
	}
});

test("P6d repeated/late response events avoid double counting, preserve newest last_context_tokens, and bound memory", async (t) => {
	const { agent } = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: "http://127.0.0.1:1/v1",
		pricing_per_token: { input: 0.001, cached_input: 0.001, output: 0.001 },
	});

	// 1. Missing-usage event followed by duplicate missing-usage event, then late usage backfill, then duplicate usage.
	const missingResp = {
		response_id: "resp_1",
		model: "gpt-6-astra",
		status: "completed" as const,
		output: [],
		usage: null,
		_latency_s: 0.2,
	};
	agent.accountUsage(missingResp);
	agent.accountUsage(missingResp);
	assert.equal(agent.meta.model_calls, 1);
	assert.equal(agent.meta.model_latency_s, 0.2);
	assert.equal(agent.meta.cost_known, false);

	const pricedUsage = {
		input_tokens: 100,
		input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
		output_tokens: 20,
		output_tokens_details: { reasoning_tokens: 0 },
	};
	agent.accountUsage({ ...missingResp, usage: pricedUsage, _latency_s: 0.5 });
	agent.accountUsage({ ...missingResp, usage: pricedUsage, _latency_s: 0.5 });
	assert.equal(agent.meta.model_calls, 1);
	assert.equal(agent.meta.model_latency_s, 0.2);
	assert.equal(agent.meta.input_tokens, 100);
	assert.equal(agent.meta.output_tokens, 20);
	assert.equal(agent.meta.last_context_tokens, 100);
	assert.equal(agent.meta.cost_usd, 0.12);
	assert.equal(agent.meta.cost_known, true);

	// 2. Out-of-order late backfill for older resp_a must NOT regress last_context_tokens set by newer resp_b.
	agent.accountUsage({ response_id: "resp_a", model: "gpt-6-astra", status: "completed", output: [], usage: null, _latency_s: 0.1 });
	assert.equal(agent.meta.model_calls, 2);
	assert.equal(agent.meta.last_context_tokens, 100);
	assert.equal(agent.meta.cost_known, false);

	agent.accountUsage({
		response_id: "resp_b",
		model: "gpt-6-astra",
		status: "completed",
		output: [],
		usage: { ...pricedUsage, input_tokens: 300, output_tokens: 10 },
		_latency_s: 0.1,
	});
	assert.equal(agent.meta.model_calls, 3);
	assert.equal(agent.meta.last_context_tokens, 300);
	assert.equal(agent.meta.cost_known, false); // resp_a still missing usage

	agent.accountUsage({
		response_id: "resp_a",
		model: "gpt-6-astra",
		status: "completed",
		output: [],
		usage: { ...pricedUsage, input_tokens: 150, output_tokens: 5 },
		_latency_s: 0.3,
	});
	assert.equal(agent.meta.model_calls, 3);
	assert.equal(agent.meta.model_latency_s, 0.4);
	assert.equal(agent.meta.input_tokens, 550);
	assert.equal(agent.meta.last_context_tokens, 300, "older late usage must not overwrite newer last_context_tokens");
	assert.equal(agent.meta.cost_known, true, "cost_known recovers once all responses have priced usage");

	// 3. Bounded memory: evicting an unknown-cost entry latches cost_known=false permanently.
	agent.accountUsage({ response_id: "resp_unknown_old", model: "gpt-6-astra", status: "completed", output: [], usage: null });
	assert.equal(agent.meta.cost_known, false);
	for (let i = 0; i < 1200; i += 1) {
		agent.accountUsage({
			response_id: `resp_bulk_${i}`,
			model: "gpt-6-astra",
			status: "completed",
			output: [],
			usage: { ...pricedUsage, input_tokens: 1, output_tokens: 1 },
		});
	}
	assert.equal(agent.meta.cost_known, false, "evicted unknown-cost response must keep cost_known=false");
	assert.equal(agent.meta.model_calls, 3 + 1 + 1200);
});

test("P6d WebSocket steering accounts intermediate missing-usage response and deduplicates late usage on retry", async (t) => {
	const { agent } = makeAgent(
		t,
		{
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: "http://127.0.0.1:1/v1",
			mid_turn_steering: true,
			stream_max_retries: 0,
			pricing_per_token: { input: 0.001, cached_input: 0.001, output: 0.001 },
		},
		true,
	);
	t.mock.method(globalThis, "WebSocket", function () {
		const socket = new ScriptedSocket((payload) => {
			if (payload["type"] === "response.create") {
				socket.frame({ type: "response.created", response: { id: "ws_1" } });
				socket.frame({ type: "response.output_text.delta", delta: "First partial" });
			} else {
				socket.frame({ type: "response.steer.accepted" });
				// ws_1 completes WITHOUT usage, then ws_2 starts and socket closes.
				socket.frame({
					type: "response.completed",
					response: {
						id: "ws_1",
						status: "completed",
						model: "gpt-6-astra",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Steered out" }] }],
					},
				});
				socket.frame({ type: "response.created", response: { id: "ws_2" } });
				socket.dispatchEvent(new Event("close"));
			}
		});
		return socket;
	});
	t.mock.method(globalThis, "fetch", async () => {
		// HTTPS fallback returns the same ws_1 response_id, now WITH usage.
		return Response.json({
			id: "ws_1",
			status: "completed",
			model: "gpt-6-astra",
			usage: { input_tokens: 40, output_tokens: 10 },
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Final reply." }] }],
		});
	});
	agent.observer = (ev) => {
		if (ev.kind === "stream" && ev.event.kind === "response.output_text.delta" && ev.event.delta === "First partial") {
			agent.queueMessage("Redirect.");
		}
	};
	const res = await agent.submit("Start WS.");
	assert.equal(res.status, "replied");
	assert.equal(res.summary, "Final reply.");
	assert.equal(agent.meta.model_calls, 1, "ws_1 counted once across WS missing-usage + HTTPS usage backfill");
	assert.equal(agent.meta.input_tokens, 40);
	assert.equal(agent.meta.output_tokens, 10);
	assert.equal(agent.meta.cost_usd, 0.05);
	assert.equal(agent.meta.cost_known, true);
});

test("P6d explicit budget semantics: unbudgeted stays usable, turn vs session scope, resets, old sessions, and unknown-cost stop", async (t) => {
	// 1. Unbudgeted conversation (even with turn budgets) stays usable when usage is omitted.
	let unbudgetedCalls = 0;
	const unbudgetedServer = await startLoopback(t, (_req, res) => {
		unbudgetedCalls += 1;
		const output =
			unbudgetedCalls === 1
				? [{ type: "function_call", id: "fc1", call_id: "c1", name: "bash", arguments: '{"command":"printf ok"}' }]
				: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Done ${unbudgetedCalls}` }] }];
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: `u_${unbudgetedCalls}`, model: "gpt-6-astra", status: "completed", output }));
	});
	const fUnbudgeted = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: unbudgetedServer.baseUrl,
		max_turns: 5,
		max_session_turns: 10,
		max_cost_usd: null,
		max_session_cost_usd: null,
	});
	assert.equal((await fUnbudgeted.agent.submit("Run tool without cost budget")).status, "replied");
	assert.equal(fUnbudgeted.agent.meta.cost_known, false);
	assert.equal(fUnbudgeted.agent.meta.model_calls, 2);
	assert.equal((await fUnbudgeted.agent.submit("Follow-up still works")).status, "replied");
	assert.equal(fUnbudgeted.agent.meta.model_calls, 3);

	// 2. max_cost_usd stops mid-turn on unknown cost (after 1 tool-producing call with omitted usage),
	//    and removing the cost budget resumes the conversation.
	let budgetedCalls = 0;
	const budgetedServer = await startLoopback(t, (_req, res) => {
		budgetedCalls += 1;
		const output =
			budgetedCalls === 1
				? [{ type: "function_call", id: "fc1", call_id: "c1", name: "bash", arguments: '{"command":"printf hi"}' }]
				: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Resumed ok." }] }];
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: `b_${budgetedCalls}`, model: "gpt-6-astra", status: "completed", output }));
	});
	const fMaxCost = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: budgetedServer.baseUrl,
		max_cost_usd: 1.0,
	});
	const stoppedTurn = await fMaxCost.agent.submit("Budgeted tool turn");
	assert.equal(stoppedTurn.status, "stopped_max_cost");
	assert.match(stoppedTurn.summary, /max_cost_usd=1/);
	assert.equal(budgetedCalls, 1, "stopped before making a second API call when cost is unknown");

	// Reopening with max_cost_usd still set stays stopped with 0 extra calls.
	const reopened = fMaxCost.open();
	assert.equal(reopened.start(), true);
	const stillStopped = await reopened.submit("Try again while still budgeted");
	assert.equal(stillStopped.status, "stopped_max_cost");
	assert.equal(budgetedCalls, 1);

	// Clearing max_cost_usd in config.json allows the session to continue.
	writeFileSync(
		join(fMaxCost.sessionDir, "config.json"),
		JSON.stringify({
			auth: "none",
			stream: false,
			workdir: fMaxCost.workdir,
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: budgetedServer.baseUrl,
			max_cost_usd: null,
			max_session_cost_usd: null,
		}),
	);
	const resumedUnbudgeted = await reopened.submit("Continue unbudgeted");
	assert.equal(resumedUnbudgeted.status, "replied");
	assert.equal(budgetedCalls, 2);

	// 3. Explicit max_session_cost_usd stops on unknown cost; explicit zero usage on priced model does NOT stop.
	const zeroAndOmitServer = await startLoopback(t, (_req, res, index) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `zs_${index}`,
				model: "gpt-6-astra",
				status: "completed",
				...(index === 0 ? { usage: { input_tokens: 0, output_tokens: 0 } } : {}),
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Msg ${index}` }] }],
			}),
		);
	});
	const fSessionCost = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: zeroAndOmitServer.baseUrl,
		max_cost_usd: null,
		max_session_cost_usd: 0.5,
	});
	assert.equal((await fSessionCost.agent.submit("Explicit zero call")).status, "replied");
	assert.equal(fSessionCost.agent.meta.cost_known, true);
	// Next call omits usage (runs once, marks cost_known=false).
	assert.equal((await fSessionCost.agent.submit("Omitted usage call")).status, "replied");
	assert.equal(fSessionCost.agent.meta.cost_known, false);
	// Third submit stops immediately on max_session_cost_usd before calling API!
	const stoppedSess = await fSessionCost.agent.submit("Third submit");
	assert.equal(stoppedSess.status, "stopped_max_cost");
	assert.match(stoppedSess.summary, /max_session_cost_usd=0\.5/);
	assert.equal(zeroAndOmitServer.requests.length, 2);

	// 4. Old session omitting cost_known in meta.json defaults to cost_known=true and works under explicit budget;
	//    external meta reset clears unknown-cost state cleanly.
	const oldServer = await startLoopback(t, (_req, res, index) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `old_${index}`,
				model: "gpt-6-astra",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Old ok." }] }],
			}),
		);
	});
	const fOld = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: oldServer.baseUrl,
		max_cost_usd: 1.0,
	});
	// Write a legacy meta.json without cost_known field.
	const legacyMeta: Record<string, JsonValue> = {
		...(fOld.agent.meta as unknown as Record<string, JsonValue>),
		model_calls: 2,
		cost_usd: 0.01,
	};
	delete legacyMeta["cost_known"];
	writeFileSync(join(fOld.sessionDir, ".state", "meta.json"), JSON.stringify(legacyMeta));
	const oldOpened = fOld.open();
	assert.equal(oldOpened.start(), true);
	assert.equal(oldOpened.meta.cost_known, true);
	assert.equal((await oldOpened.submit("Resume legacy session")).status, "replied");
	assert.equal(oldServer.requests.length, 1);

	// 5. Compaction summary omitting usage stops with stopped_max_cost before ordinary model call.
	let compCalls = 0;
	const compServer = await startLoopback(t, (req, res) => {
		compCalls += 1;
		assert.deepEqual(req.body["tools"], [], "only the compaction summary call should run");
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "comp_sum_1",
				model: "gpt-6-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Brief summary." }] }],
			}),
		);
	});
	const fComp = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: compServer.baseUrl,
		max_cost_usd: 1.0,
		compaction: { enabled: true, threshold_tokens: 30, reserve_tokens: 10, keep_recent_tokens: 10, model_overrides: {} },
	});
	fComp.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Long history. ".repeat(50) }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Long reply. ".repeat(50) }] },
	];
	fComp.agent.saveTranscript();
	fComp.agent.saveMeta();
	const compStopped = await fComp.agent.submit("Continue after summary");
	assert.equal(compStopped.status, "stopped_max_cost");
	assert.equal(compCalls, 1);

	// 6. Turn budget (max_turns) resets across submissions while session budget (max_session_turns) is cumulative.
	let turnBudgetCalls = 0;
	const turnServer = await startLoopback(t, (_req, res) => {
		turnBudgetCalls += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `tb_${turnBudgetCalls}`,
				model: "gpt-6-astra",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5 },
				output: [{ type: "function_call", id: `fc_${turnBudgetCalls}`, call_id: `c_${turnBudgetCalls}`, name: "bash", arguments: '{"command":"true"}' }],
			}),
		);
	});
	const fTurns = makeAgent(t, {
		provider: "openai-responses",
		model: "gpt-6-astra",
		api_base: turnServer.baseUrl,
		max_turns: 1,
		max_session_turns: 2,
	});
	assert.equal((await fTurns.agent.submit("Submit 1")).status, "stopped_max_turns");
	assert.equal(turnBudgetCalls, 1);
	// Next submit gets a fresh max_turns=1 budget, hits turn 2 total.
	assert.equal((await fTurns.agent.submit("Submit 2")).status, "stopped_max_turns");
	assert.equal(turnBudgetCalls, 2);
	// Third submit is blocked immediately by max_session_turns=2 (0 new calls!).
	const sessionTurnStop = await fTurns.agent.submit("Submit 3");
	assert.equal(sessionTurnStop.status, "stopped_max_turns");
	assert.match(sessionTurnStop.summary, /max_session_turns=2/);
	assert.equal(turnBudgetCalls, 2);

	// 7. External meta.json reset clears unknown-cost state on a live Agent via syncFromOtherProcess(),
	//    and an unpriced model with real tokens stops under max_cost_usd while staying usable unbudgeted.
	let unpricedCalls = 0;
	const unpricedServer = await startLoopback(t, (_req, res) => {
		unpricedCalls += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `up_${unpricedCalls}`,
				model: "unpriced-local-model",
				status: "completed",
				usage: { input_tokens: 100, output_tokens: 20 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Unpriced ${unpricedCalls}` }] }],
			}),
		);
	});
	const fUnpriced = makeAgent(t, {
		provider: "openai-responses",
		model: "unpriced-local-model",
		api_base: unpricedServer.baseUrl,
		max_cost_usd: 1.0,
	});
	assert.equal((await fUnpriced.agent.submit("Call 1 on unpriced model")).status, "replied");
	assert.equal(fUnpriced.agent.meta.cost_known, false);
	assert.equal((await fUnpriced.agent.submit("Call 2 blocked by unknown cost")).status, "stopped_max_cost");
	assert.equal(unpricedCalls, 1);
	// External reset of meta.json clears unknown-cost state on the live agent.
	writeFileSync(
		join(fUnpriced.sessionDir, ".state", "meta.json"),
		JSON.stringify({ ...fUnpriced.agent.meta, model_calls: 0, cost_usd: 0, cost_known: true }),
	);
	assert.equal((await fUnpriced.agent.submit("Call after meta reset")).status, "replied");
	assert.equal(unpricedCalls, 2);
});

test("Public bundled runtime entry point (dist/freehandts-runtime.mjs) enforces #207 fatal overflow and P6d missing usage", async (t) => {
	const server = await startLoopback(t, (_req, res) => {
		res.writeHead(500, { "Content-Type": "application/json", "Retry-After": "5" });
		res.end(JSON.stringify({ error: { message: "exceeded the model's context size" } }));
	});
	const root = mkdtempSync(join(tmpdir(), "fht-w1-bundle-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workdir = join(root, "work");
	const homeDir = join(root, "home");
	const sessionDir = join(homeDir, "sessions", "session");
	const agent = new Agent({ sessionDir, homeDir, logToStderr: false });
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: server.baseUrl,
			auth: "none",
			stream: false,
			workdir,
			request_max_retries: 2,
			stream_max_retries: 2,
			unbounded_connection_retries: false,
		}),
	);
	writeFileSync(join(sessionDir, "task.md"), "Trigger overflow via bundle.");
	const bundle = fileURLToPath(new URL("../../dist/freehandts-runtime.mjs", import.meta.url));
	await execFileAsync(process.execPath, [bundle], {
		env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		timeout: 15_000,
	});
	assert.equal(server.requests.length, 1);
	const meta: unknown = JSON.parse(readFileSync(join(sessionDir, ".state", "meta.json"), "utf8"));
	assert.ok(isJsonObject(meta));
	assert.equal(meta["status"], "context_full");
	assert.equal(agent.sessionDir, sessionDir);
});

test("P6d loadState normalizes legacy and malformed historical cost before merging defaults without writing disk", async (t) => {
	const cases: ReadonlyArray<{
		readonly name: string;
		readonly rawMeta: JsonObject;
		readonly expectedCostUsd: number;
		readonly expectedCostKnown: boolean;
	}> = [
		{ name: "truly unused session omitting cost fields", rawMeta: { turn: 0, status: "idle" }, expectedCostUsd: 0, expectedCostKnown: true },
		{ name: "truly unused session with explicit zero counters", rawMeta: { model_calls: 0, input_tokens: 0, output_tokens: 0 }, expectedCostUsd: 0, expectedCostKnown: true },
		{ name: "truly unused session with null cost_known and absent cost_usd", rawMeta: { model_calls: 0, input_tokens: 0, output_tokens: 0, cost_known: null }, expectedCostUsd: 0, expectedCostKnown: true },
		{ name: "truly unused session with null cost_known and zero cost_usd", rawMeta: { model_calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, cost_known: null }, expectedCostUsd: 0, expectedCostKnown: true },
		{ name: "legacy record with finite nonzero cost and missing cost_known", rawMeta: { model_calls: 3, input_tokens: 500, cost_usd: 0.04 }, expectedCostUsd: 0.04, expectedCostKnown: true },
		{ name: "legacy record with explicit finite zero cost and missing cost_known", rawMeta: { model_calls: 3, input_tokens: 500, cost_usd: 0 }, expectedCostUsd: 0, expectedCostKnown: true },
		{ name: "explicit cost_known=false preserves finite partial cost", rawMeta: { model_calls: 2, cost_usd: 0.05, cost_known: false }, expectedCostUsd: 0.05, expectedCostKnown: false },
		{ name: "explicit cost_known=false on unused record", rawMeta: { model_calls: 0, cost_known: false }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "legacy record with model_calls but absent cost_usd", rawMeta: { model_calls: 3 }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "legacy record with token evidence only and absent cost_usd", rawMeta: { input_tokens: 500, output_tokens: 20 }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "legacy record with token evidence and cost_known=true but absent cost_usd", rawMeta: { output_tokens: 20, cost_known: true }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "legacy record with usage and null cost_known", rawMeta: { model_calls: 1, input_tokens: 900, output_tokens: 40, cost_known: null }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "legacy record with usage, zero cost_usd, and null cost_known", rawMeta: { model_calls: 1, input_tokens: 900, output_tokens: 40, cost_usd: 0, cost_known: null }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "explicit null cost_usd", rawMeta: { model_calls: 0, cost_usd: null }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "explicit null cost_usd with null cost_known", rawMeta: { model_calls: 0, cost_usd: null, cost_known: null }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "malformed string cost_usd", rawMeta: { model_calls: 2, cost_usd: "0.04", cost_known: true }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "negative malformed cost_usd", rawMeta: { model_calls: 2, cost_usd: -1, cost_known: true }, expectedCostUsd: 0, expectedCostKnown: false },
		{ name: "malformed non-boolean cost_known", rawMeta: { model_calls: 2, cost_usd: 0.04, cost_known: "yes" }, expectedCostUsd: 0.04, expectedCostKnown: false },
	];

	const server = await startLoopback(t, (_req, res, index) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `norm_${index}`,
				model: "gpt-6-astra",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
			}),
		);
	});

	for (const tc of cases) {
		const fixture = makeAgent(t, {
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: server.baseUrl,
			max_cost_usd: 1.0,
		});
		const metaPath = join(fixture.sessionDir, ".state", "meta.json");
		const serialized = `${JSON.stringify(tc.rawMeta, null, 2)}\n`;
		writeFileSync(metaPath, serialized, "utf8");

		const opened = fixture.open();
		assert.equal(opened.start(), true, tc.name);
		assert.equal(opened.meta.cost_usd, tc.expectedCostUsd, `${tc.name}: cost_usd`);
		assert.equal(opened.meta.cost_known, tc.expectedCostKnown, `${tc.name}: cost_known`);
		// Reading persisted metadata must NOT overwrite meta.json on disk.
		assert.equal(readFileSync(metaPath, "utf8"), serialized, `${tc.name}: disk must stay untouched on read`);
		// Status formatting stays safe (no crash, no NaN, hides dollar amount when unknown).
		const line = opened.statusLine();
		assert.equal(line.includes("NaN"), false, `${tc.name}: statusLine must not contain NaN`);
		assert.equal(line.includes("$"), tc.expectedCostKnown, `${tc.name}: statusLine $ display`);

		// Budget enforcement honors the normalized flag (even for token-only records with model_calls=0).
		const requestsBefore = server.requests.length;
		const res = await opened.submit("Check budget");
		if (tc.expectedCostKnown) {
			assert.equal(res.status, "replied", `${tc.name}: known cost below budget should proceed`);
			assert.equal(server.requests.length, requestsBefore + 1, tc.name);
		} else {
			assert.equal(res.status, "stopped_max_cost", `${tc.name}: unknown historical cost must stop under max_cost_usd`);
			assert.equal(server.requests.length, requestsBefore, `${tc.name}: must stop before API call`);
		}
	}
});
