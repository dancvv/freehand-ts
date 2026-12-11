import assert from "node:assert/strict";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
	AnthropicProvider,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	isJsonObject,
	parseAgentConfig,
	toolSpecs,
	type JsonObject,
	type JsonValue,
	type ProviderSendContext,
} from "@freehandts/core";

const sessionId = "1234567890abcdef1234567890abcdef";
const uuid = "12345678-90ab-cdef-1234-567890abcdef";
const cache = { type: "ephemeral" };

function context(raw: JsonObject, items: readonly JsonObject[] = [], requestEnds: readonly number[] = []): ProviderSendContext {
	return {
		cfg: parseAgentConfig({ model: "claude-opus-5-5", stream: false, ...raw }),
		prompt: "Use the tools to answer.",
		items, requestEnds, tools: toolSpecs(), sessionId,
		token: "fixture",
		credentialKind: "api_key",
		signal: AbortSignal.timeout(10_000),
		steerable: false,
		wsDisabled: false,
		noStreamOptions: false,
		setNoStreamOptions() {},
		updateRequestEnds() {},
		registerSteer() {},
		fallbackHttp() {},
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
	};
}

function objects(value: JsonValue | undefined): JsonObject[] {
	assert.ok(Array.isArray(value));
	assert.ok(value.every(isJsonObject));
	return value;
}

function bodyOf(raw: string): JsonObject {
	const value: unknown = JSON.parse(raw);
	assert.ok(isJsonObject(value));
	return value;
}

function cacheCount(value: JsonValue | undefined): number {
	if (Array.isArray(value)) return value.reduce((sum, child) => sum + cacheCount(child), 0);
	if (!isJsonObject(value)) return 0;
	return Object.entries(value).reduce((sum, [key, child]) => sum + (key === "cache_control" ? 1 : cacheCount(child)), 0);
}

function message(role: string, text: string): JsonObject {
	return { role, content: [{ type: "text", text }] };
}

function assertBreakpoints(body: JsonObject, previousEnd?: number): void {
	assert.equal(body["cache_control"], undefined);
	assert.deepEqual(objects(body["system"])[0]?.["cache_control"], cache);
	const tools = objects(body["tools"]);
	assert.deepEqual(tools.at(-1)?.["cache_control"], cache);
	assert.ok(tools.slice(0, -1).every(tool => tool["cache_control"] === undefined));
	const messages = objects(body["messages"]);
	assert.deepEqual(objects(messages.at(-1)?.["content"]).at(-1)?.["cache_control"], cache);
	if (previousEnd !== undefined) {
		assert.deepEqual(objects(messages[previousEnd - 1]?.["content"]).at(-1)?.["cache_control"], cache);
	}
	assert.equal(cacheCount(body), previousEnd === undefined ? 3 : 4);
}

test("Anthropic cache configuration defaults to auto and detects configured gateways", () => {
	assert.equal(parseAgentConfig({}).cache_control_mode, "auto");
	assert.equal(parseAgentConfig({ api_base: "https://gateway.example.test/v1", gateway: null }).cache_control_mode, "auto");
	assert.equal(parseAgentConfig({ cache_control_mode: "blocks" }).cache_control_mode, "blocks");
	assert.equal(parseAgentConfig({ gateway: { api_base: "https://gateway.example.test/v1" } }).cache_control_mode, "blocks");
	assert.equal(parseAgentConfig({ cache_control_mode: "auto", gateway: { api_base: "https://gateway.example.test/v1" } }).cache_control_mode, "auto");
	assert.equal(parseAgentConfig({ gateway: {} }).cache_control_mode, "auto");
	assert.equal(parseAgentConfig({ gateway: { api_base: "" } }).cache_control_mode, "auto");
	assert.equal(parseAgentConfig({ cache_control_mode: "blocks", gateway: {} }).cache_control_mode, "blocks");
	assert.equal(parseAgentConfig({ cache_control_mode: "invalid" }).cache_control_mode, "auto");
});

test("Anthropic marks the first two requests to a silent-drop gateway without a retry", async (t) => {
	const requests: { body: JsonObject; url: string | undefined; session: string | string[] | undefined }[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		requests.push({ body: bodyOf(Buffer.concat(chunks).toString()), url: req.url, session: req.headers["x-session-id"] });
		res.setHeader("Content-Type", "application/json");
		// The gateway accepts both formats, but ignores top-level cache_control.
		res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] }));
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const api_base = `http://127.0.0.1:${address.port}/v1`;
	for (const raw of [{ cache_control_mode: "blocks" }, { gateway: { api_base } }]) {
		const provider = new AnthropicProvider();
		const config = { ...raw, api_base };
		const first = [message("user", "First turn")];
		await provider.send(context(config, first));
		await provider.send(context(config, [...first, message("assistant", "First answer"), message("user", "Second turn")], [1]));
		const pair = requests.slice(-2);
		assert.equal(pair.length, 2);
		for (const request of pair) {
			assert.equal(request.url, "/v1/messages");
			assert.equal(request.session, undefined);
		}
		assert.ok(pair[0] && pair[1]);
		assertBreakpoints(pair[0].body);
		assertBreakpoints(pair[1].body, 1);
	}
	assert.equal(requests.length, 4);
});

test("session affinity headers follow prompt_cache_key across providers and cache modes", async (t) => {
	let headers = new Headers();
	let body: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (url: string, req: RequestInit) => {
		headers = new Headers(req.headers);
		body = bodyOf(String(req.body));
		if (url.includes("/chat/completions")) {
			return Response.json({ choices: [{ message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] });
		}
		if (url.includes("/responses")) return Response.json({ status: "completed", output: [] });
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
	});
	for (const enabled of [true, false]) {
		for (const api_base of ["https://api.anthropic.com", "https://gateway.example.test/v1"]) {
			for (const cache_control_mode of ["auto", "blocks"]) {
				await new AnthropicProvider().send(context({ api_base, cache_control_mode, prompt_cache_key: enabled }));
				assert.equal(headers.get("x-session-id"), null);
			}
		}
		for (const api_base of ["https://gateway.example.test/v1", "https://openrouter.ai/api/v1"]) {
			await new OpenAIChatProvider().send(context({ api_base, prompt_cache_key: enabled }));
			assert.equal(headers.get("x-session-id"), enabled && api_base.includes("openrouter.ai") ? uuid : null);
		}
		for (const [id, expected] of [[sessionId, uuid], [uuid, uuid], ["custom-session", "custom-session"]] as const) {
			await new OpenAIResponsesProvider().send({
				...context({ prompt_cache_key: enabled }), sessionId: id,
			});
			assert.equal(headers.get("session_id"), enabled ? expected : null);
			assert.equal(body["prompt_cache_key"], enabled ? expected : undefined);
		}
	}
	await new AnthropicProvider().send({ ...context({ cache_control_mode: "blocks" }), sessionId: "" });
	assert.equal(headers.get("x-session-id"), null);
	await new OpenAIChatProvider().send({ ...context({ api_base: "https://openrouter.ai/api/v1" }), sessionId: "" });
	assert.equal(headers.get("x-session-id"), null);
});

test("ten Anthropic block-cache turns stay within four breakpoints with sub-millisecond serialization overhead", async (t) => {
	const provider = new AnthropicProvider();
	const items: JsonObject[] = [];
	const ends: number[] = [];
	let body: JsonObject = {};
	let start = 0;
	let elapsed = 0;
	let totalOverhead = 0;
	t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
		elapsed = performance.now() - start;
		body = bodyOf(String(request.body));
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
	});
	for (let turn = 0; turn < 10; turn++) {
		items.push(message("user", `Turn ${turn}: ${"context ".repeat(250)}`));
		const original = JSON.stringify(items);
		const baseline = context({}, items, ends);
		const blocks = context({ cache_control_mode: "blocks" }, items, ends);
		start = performance.now();
		await provider.send(baseline);
		const autoTime = elapsed;
		start = performance.now();
		await provider.send(blocks);
		totalOverhead += elapsed - autoTime;
		assertBreakpoints(body, ends.at(-1));
		assert.ok(cacheCount(body) <= 4);
		assert.equal(JSON.stringify(items), original);
		ends.push(items.length);
		items.push(message("assistant", "Answer"));
	}
	const meanOverhead = totalOverhead / 10;
	t.diagnostic(`Mean added request serialization time: ${meanOverhead.toFixed(3)} ms`);
	assert.ok(meanOverhead < 1, `Block-cache serialization overhead was ${meanOverhead} ms per request`);
});

test("Anthropic block cache replaces stale markers without altering an edited transcript", async (t) => {
	let body: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (_url: string, req: RequestInit) => {
		body = bodyOf(String(req.body));
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
	});
	const text = { type: "text", text: "Cached text", cache_control: cache };
	const items = [
		{ role: "user", content: [text, text, text] },
		{ role: "assistant", content: [text] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: [text], cache_control: cache }] },
	];
	const original = JSON.stringify(items);
	await new AnthropicProvider().send(context({ cache_control_mode: "blocks" }, items, [1]));
	assertBreakpoints(body, 1);
	assert.equal(JSON.stringify(items), original);
});
