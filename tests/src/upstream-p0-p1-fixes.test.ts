import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runInteractiveTui } from "@freehandts/cli";
import {
	Agent,
	AnthropicProvider,
	estimateTokensForValue,
	isJsonObject,
	ModelError,
	OpenAIChatProvider,
	parseAgentConfig,
	rejectsTranscriptEdit,
	toolSpecs,
	type JsonObject,
	type ObserverEvent,
	type ProviderSendContext,
	type StreamEvent,
} from "@freehandts/core";
import { createSession, exportSessionHtml, exportSessionMarkdown, readSettings, syncConnection, withSettingsLock, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const TINY_PNG_DATA_URL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=";

async function startServer(
	t: test.TestContext,
	handler: (body: JsonObject, req: IncomingMessage, res: ServerResponse, index: number) => void,
): Promise<{ readonly baseUrl: string; readonly requests: JsonObject[] }> {
	const requests: JsonObject[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const body: JsonObject = isJsonObject(parsed) ? parsed : {};
			const index = requests.length;
			requests.push(body);
			handler(body, req, res, index);
		});
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function makeTempAgent(
	t: test.TestContext,
	config: JsonObject,
): { readonly agent: Agent; readonly sessionDir: string; readonly workdir: string } {
	const root = mkdtempSync(join(tmpdir(), "fht-p0p1-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "home");
	const workdir = join(root, "work");
	const sessionDir = join(root, "session");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(workdir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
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
	const agent = new Agent({ sessionDir, homeDir, logToStderr: false });
	agent.start();
	return { agent, sessionDir, workdir };
}

function providerCtx(
	raw: JsonObject,
	items: readonly JsonObject[],
	onStream: (ev: StreamEvent) => void = () => {},
): ProviderSendContext {
	return {
		cfg: parseAgentConfig({ stream: false, ...raw }),
		prompt: "Fixture prompt.",
		items,
		requestEnds: [],
		tools: toolSpecs(),
		sessionId: "1234567890abcdef1234567890abcdef",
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
		onStream,
	};
}

test("#263 HTTP 422 missing non-content message field triggers edited-transcript rollback", async (t) => {
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				'{"error":{"message":"Failed to deserialize the JSON body into the target type: messages[121]: missing field `tool_call_id` at line 1 column 153954"}}',
			),
		),
		true,
	);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"input.0.call_id: invalid type"}}')), true);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"messages[121]:\\nmissing field `tool_call_id`"}}')), true);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"missing field `text` at `input[1].content[0]`"}}')), true);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"invalid type: expected string at input[1].content[0]"}}')), true);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"missing field `name` at `tools[0]`"}}')), false);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"missing field `x` at messages.12foo"}}')), false);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				JSON.stringify({ detail: [{ loc: ["body", "messages", 1, "tool_call_id"], msg: "Field required", type: "missing" }] }),
			),
		),
		true,
	);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				JSON.stringify({ detail: [{ loc: ["body", "messages", 3, "tool_call_id"], msg: "Input should be a valid string", type: "string_type" }] }),
			),
		),
		true,
	);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				JSON.stringify({ detail: [{ loc: ["body", "messages", 2], msg: "Extra inputs are not permitted", type: "extra_forbidden" }] }),
			),
		),
		true,
	);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				JSON.stringify({ detail: [{ loc: ["body", "input", 2, "content", 0, "file_url"], msg: "URL scheme should be 'http' or 'https'", type: "url_scheme" }] }),
			),
		),
		true,
	);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				JSON.stringify({ detail: [{ loc: ["body", "messages", 1, "content"], msg: "The requested content_type is blocked by policy", type: "content_policy_violation" }] }),
			),
		),
		false,
	);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(
				422,
				JSON.stringify({ detail: [{ loc: ["body", "tools", 0, "name"], msg: "Field required", type: "missing" }] }),
			),
		),
		false,
	);
	assert.equal(
		rejectsTranscriptEdit(
			new ModelError(422, '{"error":{"message":"messages[0] checked; tools[0]: missing field `name`"}}'),
		),
		false,
	);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"tools[0]: missing field `name`"}}')), false);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"messages.12foo: missing field `x`"}}')), false);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"messages[1]: exceeds size limit"}}')), false);

	const server = await startServer(t, (_body, _req, res, index) => {
		if (index === 1) {
			res.writeHead(422, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						message: "Failed to deserialize the JSON body into the target type: messages[1]: missing field `tool_call_id`",
					},
				}),
			);
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				model: "deepseek-chat",
				choices: [{ finish_reason: "stop", message: { role: "assistant", content: `ok-${index}` } }],
			}),
		);
	});
	const { agent, sessionDir } = makeTempAgent(t, {
		provider: "openai-chat",
		model: "deepseek-chat",
		api_base: server.baseUrl,
	});
	assert.equal((await agent.submit("first turn")).status, "replied");
	writeFileSync(
		join(sessionDir, "transcript.json"),
		JSON.stringify({ items: [{ role: "user", content: "first turn" }, { role: "tool", content: "broken" }] }),
	);
	const res = await agent.submit("second turn");
	assert.equal(res.status, "replied");
	assert.equal(res.summary, "ok-2");
	assert.equal(server.requests.length, 3);
	const retriedMessages = server.requests[2]?.["messages"];
	assert.ok(Array.isArray(retriedMessages));
	assert.equal(
		retriedMessages.some((m) => isJsonObject(m) && m["role"] === "tool"),
		false,
		"broken edited tool message must be reverted from last_good",
	);
});

test("#259 Markdown and HTML exports omit rewound messages and ignore queued/shared entries as landmarks", (t) => {
	const root = mkdtempSync(join(tmpdir(), "fht-export-rewind-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "proj");
	mkdirSync(home);
	mkdirSync(cwd);
	const created = createSession({ cwd, homeDir: home, interactive: true });
	mkdirSync(join(created.dir, "log"), { recursive: true });
	const events: JsonObject[] = [
		{ kind: "user", text: "Keep question" },
		{ kind: "user", text: "Queued follow-up", queued: true },
		{ kind: "user", text: "Shared snippet", context_only: true },
		{ kind: "assistant", text: "Keep answer" },
		{ kind: "user", text: "Abandoned question" },
		{ kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "echo abandoned" }) },
		{ kind: "rewind", users: 1 },
		{ kind: "user", text: "Replacement question" },
		{ kind: "rewind", users: "bad" },
		{ kind: "assistant", text: "Replacement answer" },
	];
	writeFileSync(join(created.dir, "log", "journal.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);

	const md = exportSessionMarkdown(created.dir);
	assert.ok(md.includes("Keep question"));
	assert.ok(md.includes("Queued follow-up"));
	assert.ok(md.includes("Shared snippet"));
	assert.ok(md.includes("Keep answer"));
	assert.ok(md.includes("Replacement question"));
	assert.ok(md.includes("Replacement answer"));
	assert.equal(md.includes("Abandoned question"), false);
	assert.equal(md.includes("echo abandoned"), false);
	assert.equal((md.match(/^````/gm) ?? []).length % 2, 0);

	const html = exportSessionHtml(created.dir);
	assert.ok(html.includes("Replacement answer"));
	assert.equal(html.includes("Abandoned question"), false);
});

test("PR#204 OpenAIChatProvider reads list-shaped thinking and text content in JSON and SSE responses", async (t) => {
	const provider = new OpenAIChatProvider();
	const user = [provider.user([{ type: "input_text", text: "Solve it." }])];
	const sseChunks = [
		{ choices: [{ index: 0, delta: { reasoning_content: "plan ", content: [{ type: "thinking", thinking: [{ type: "text", text: "plan " }] }] } }] },
		{ choices: [{ index: 0, delta: { reasoning_content: "", reasoning: "alias ", content: [{ type: "thinking", thinking: "ignored" }] } }] },
		{ choices: [{ index: 0, delta: { content: [{ type: "thinking", thinking: "more" }, { type: "text", text: "hello " }] } }] },
		{ choices: [{ index: 0, delta: { content: [{ type: "text", text: "world" }] }, finish_reason: "stop" }] },
	];
	const server = await startServer(t, (body, _req, res) => {
		if (body["stream"] === true) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(`${sseChunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`);
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				model: "mistral-large-4",
				choices: [
					{
						finish_reason: "stop",
						message: {
							role: "assistant",
							content: [
								{ type: "thinking", thinking: [{ type: "text", text: "step 1. " }, { type: "text", text: "step 2." }] },
								{ type: "text", text: "Final answer." },
							],
						},
					},
				],
			}),
		);
	});

	const jsonResp = await provider.send(providerCtx({ provider: "openai-chat", api_base: server.baseUrl, model: "mistral-large-4" }, user));
	assert.ok(isJsonObject(jsonResp.output));
	assert.equal(jsonResp.output["content"], "Final answer.");
	assert.equal(jsonResp.output["reasoning_content"], "step 1. step 2.");

	const streamEvents: StreamEvent[] = [];
	const streamResp = await provider.send(
		providerCtx(
			{ provider: "openai-chat", api_base: server.baseUrl, model: "mistral-large-4", stream: true },
			user,
			(ev) => streamEvents.push(ev),
		),
	);
	assert.ok(isJsonObject(streamResp.output));
	assert.equal(streamResp.output["content"], "hello world");
	assert.equal(streamResp.output["reasoning_content"], "plan alias more");
	assert.equal(streamEvents.filter((e) => e.kind === "response.reasoning_summary_part.added").length, 1);
	assert.deepEqual(
		streamEvents.filter((e) => e.kind === "response.reasoning_summary_text.delta").map((e) => e.delta),
		["plan ", "alias ", "more"],
	);
	assert.deepEqual(
		streamEvents.filter((e) => e.kind === "response.output_text.delta").map((e) => e.delta),
		["hello ", "world"],
	);
});

test("PR#209 syncConnection drops saved models when service changes and keeps them on same service or gateway model flip", () => {
	const direct: Record<string, unknown> = {
		active_connection: "c1",
		provider: "openai-chat",
		api_base: "https://api.example.test/v1",
		model: "model-b",
		connections: {
			c1: {
				name: "Primary",
				config: { provider: "openai-chat", api_base: "https://api.example.test/v1", model: "model-a" },
				models: ["model-a", "model-b"],
			},
		},
	};
	syncConnection(direct as JsonObject);
	assert.deepEqual((direct["connections"] as Record<string, JsonObject>)["c1"]?.["models"], ["model-a", "model-b"]);

	direct["api_base"] = "https://other.example.test/v1";
	syncConnection(direct as JsonObject);
	assert.equal("models" in ((direct["connections"] as Record<string, JsonObject>)["c1"] ?? {}), false);

	const unknownProv: Record<string, unknown> = {
		active_connection: "c1",
		provider: "not-a-provider",
		model: "x",
		connections: {
			c1: {
				name: "Primary",
				config: { provider: "openai-responses", model: "gpt-6" },
				models: ["gpt-6"],
			},
		},
	};
	syncConnection(unknownProv as JsonObject);
	assert.equal("models" in ((unknownProv["connections"] as Record<string, JsonObject>)["c1"] ?? {}), false);

	const unchangedUnknown: Record<string, unknown> = {
		active_connection: "c1",
		provider: "custom-unknown",
		api_base: "https://custom.example.test/v1",
		model: "y",
		connections: {
			c1: {
				name: "Custom",
				config: { provider: "custom-unknown", api_base: "https://custom.example.test/v1", model: "x" },
				models: ["x", "y"],
			},
		},
	};
	syncConnection(unchangedUnknown as JsonObject);
	assert.deepEqual((unchangedUnknown["connections"] as Record<string, JsonObject>)["c1"]?.["models"], ["x", "y"]);

	const gateway: Record<string, unknown> = {
		active_connection: "gw",
		gateway: { api_base: "https://gw.example.test/v1" },
		provider: "openai-responses",
		model: "gpt-6",
		connections: {
			gw: {
				name: "Corp GW",
				config: { gateway: { api_base: "https://gw.example.test/v1" }, provider: "openai-responses", model: "claude-opus-5-5" },
				models: ["gpt-6", "claude-opus-5-5"],
			},
		},
	};
	syncConnection(gateway as JsonObject);
	assert.deepEqual((gateway["connections"] as Record<string, JsonObject>)["gw"]?.["models"], ["gpt-6", "claude-opus-5-5"]);

	const equivGwBase: JsonObject = {
		api_base: "https://gw.example.test/v1",
		api_key_env: "GW_KEY",
		accounts: { "claude-": "A", "gemini-": "B" },
	};
	for (const editedGw of [
		{ ...equivGwBase, anthropic_api_base: "https://gw.example.test" },
		{ ...equivGwBase, accounts: { "gemini-": "B", "claude-": "A" } },
	]) {
		const eq: Record<string, unknown> = {
			active_connection: "gw",
			gateway: editedGw,
			model: "claude-opus-5-5",
			connections: {
				gw: { name: "GW", config: { gateway: equivGwBase, model: "claude-opus-5-5" }, models: ["claude-opus-5-5", "gemini-4"] },
			},
		};
		syncConnection(eq as JsonObject);
		assert.deepEqual((eq["connections"] as Record<string, JsonObject>)["gw"]?.["models"], ["claude-opus-5-5", "gemini-4"]);
	}
	const reorderedOverlap: Record<string, unknown> = {
		active_connection: "gw",
		gateway: { api_base: "https://gw.example.test/v1", accounts: { "claude-": "B", "claude-3-": "A" } },
		model: "claude-3-opus",
		connections: {
			gw: {
				name: "GW",
				config: {
					gateway: { api_base: "https://gw.example.test/v1", accounts: { "claude-3-": "A", "claude-": "B" } },
					model: "claude-3-opus",
				},
				models: ["claude-3-opus"],
			},
		},
	};
	syncConnection(reorderedOverlap as JsonObject);
	assert.equal("models" in ((reorderedOverlap["connections"] as Record<string, JsonObject>)["gw"] ?? {}), false);
});

test("PR#209 TUI /model conn:<gateway> followed by /thinking keeps gateway config and saved models", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "fht-tui-gw-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeSettings(
		{
			active_connection: "directA",
			provider: "openai-responses",
			api_base: "https://api.openai.com/v1",
			api_key_env: "OPENAI_API_KEY",
			auth: "api_key",
			model: "gpt-6",
			connections: {
				directA: {
					name: "Direct A",
					config: {
						provider: "openai-responses",
						api_base: "https://api.openai.com/v1",
						api_key_env: "OPENAI_API_KEY",
						auth: "api_key",
						model: "gpt-6",
					},
					models: ["gpt-6"],
				},
				gwB: {
					name: "Gateway B",
					config: {
						gateway: { api_base: "https://gw.example.test/v1", api_key_env: "GW_API_KEY" },
						model: "claude-opus-5-5",
					},
					models: ["claude-opus-5-5", "gpt-6"],
				},
			},
		},
		homeDir,
	);
	const session = FreehandSession.open({ cwd, homeDir, sandbox: "host" });
	const input = new PassThrough();
	const output = new PassThrough();
	const runPromise = runInteractiveTui({ session, input, output });
	input.write("y\n/model conn:gwB\n/thinking off\n/quit\n");
	input.end();
	assert.equal(await runPromise, 0);

	const after = readSettings(homeDir);
	assert.equal(after["active_connection"], "gwB");
	assert.deepEqual(after["gateway"], { api_base: "https://gw.example.test/v1", api_key_env: "GW_API_KEY" });
	const conns = after["connections"];
	assert.ok(isJsonObject(conns) && isJsonObject(conns["gwB"]));
	assert.deepEqual(conns["gwB"]["models"], ["claude-opus-5-5", "gpt-6"]);
	assert.ok(isJsonObject(conns["gwB"]["config"]));
	assert.deepEqual(conns["gwB"]["config"]["gateway"], { api_base: "https://gw.example.test/v1", api_key_env: "GW_API_KEY" });

	// Full live wire parity across direct <-> gateway Anthropic, gateway-only gemini openai-chat, and atomic invalid switch.
	const prevKey = process.env["TEST_GW_PARITY_KEY"];
	process.env["TEST_GW_PARITY_KEY"] = "sk-test";
	t.after(() => {
		if (prevKey === undefined) delete process.env["TEST_GW_PARITY_KEY"];
		else process.env["TEST_GW_PARITY_KEY"] = prevKey;
	});
	const wireSrv = await startServer(t, (_body, _req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
	});
	const anthropicRoot = wireSrv.baseUrl.replace(/\/v1$/, "");
	const home2 = join(root, "home2");
	mkdirSync(home2, { recursive: true });
	const directCfg: JsonObject = { provider: "anthropic", model: "claude-direct", auth: "none", api_base: anthropicRoot, max_output_tokens: 2048 };
	const gwAnthropicCfg: JsonObject = {
		gateway: { api_base: wireSrv.baseUrl, api_key_env: "TEST_GW_PARITY_KEY", accounts: { "claude-": "team-B" } },
		model: "claude-gw",
		max_output_tokens: 777,
	};
	const gwGeminiCfg: JsonObject = {
		gateway: { api_base: wireSrv.baseUrl, api_key_env: "TEST_GW_PARITY_KEY" },
		model: "gemini-gw",
	};
	const invalidChatCfg: JsonObject = { provider: "openai-chat", model: "broken-chat" };
	writeSettings(
		{
			...directCfg,
			active_connection: "A",
			connections: {
				A: { name: "Direct", config: directCfg, models: ["claude-direct"] },
				B: { name: "GW Claude", config: gwAnthropicCfg, models: ["claude-gw"] },
				G: { name: "GW Gemini", config: gwGeminiCfg, models: ["gemini-gw"] },
				BAD: { name: "Broken", config: invalidChatCfg },
			},
		},
		home2,
	);
	const s2 = FreehandSession.open({ cwd, homeDir: home2, hooks: false, sandbox: "host", overrides: { stream: false, request_max_retries: 0, unbounded_connection_retries: false } });
	const runCmd = async (cmds: string) => {
		const i = new PassThrough();
		const o = new PassThrough();
		const p = runInteractiveTui({ session: s2, input: i, output: o });
		i.end(cmds);
		return await p;
	};
	assert.equal(await runCmd("y\n/model conn:B\n/quit\n"), 0);
	assert.equal((await s2.submit("check B")).status, "replied");
	const reqB = wireSrv.requests.at(-1);
	assert.equal(reqB?.["model"], "claude/gw@team-B");
	assert.equal(reqB?.["max_tokens"], 777);
	assert.equal(reqB?.["cache_control"], undefined);

	assert.equal(await runCmd("/model conn:A\n/quit\n"), 0);
	assert.equal((await s2.submit("check A")).status, "replied");
	const reqA = wireSrv.requests.at(-1);
	assert.equal(reqA?.["model"], "claude-direct");
	assert.equal(reqA?.["max_tokens"], 2048);
	assert.notEqual(reqA?.["cache_control"], undefined);

	assert.equal(await runCmd("/model conn:G\n/quit\n"), 0);
	assert.equal(s2.agent.cfg.provider, "openai-chat");
	assert.equal(s2.agent.cfg.api_base, wireSrv.baseUrl);
	assert.equal(readSettings(home2)["active_connection"], "G");

	await runCmd("/model conn:BAD\n/quit\n").catch(() => {});
	assert.equal(readSettings(home2)["active_connection"], "G", "failed activation must not change default active_connection");
	assert.equal(s2.agent.cfg.model, "gemini-gw", "failed activation must leave live session intact");

	// Concurrent profile edit while settings lock is held must apply the same updated snapshot to live session and settings.json.
	assert.equal(await runCmd("/model conn:A\n/quit\n"), 0);
	let pendingSwitch: Promise<number> | null = null;
	await withSettingsLock(async () => {
		pendingSwitch = runCmd("/model conn:G\n/quit\n");
		await new Promise((resolve) => setTimeout(resolve, 60));
		const cur = readSettings(home2);
		const curConns = cur["connections"] as Record<string, JsonObject>;
		const gEntry = curConns["G"]!;
		writeSettings(
			{
				...cur,
				connections: {
					...curConns,
					G: { ...gEntry, config: { ...(gEntry["config"] as JsonObject), model: "gemini-updated" } },
				},
			},
			home2,
		);
	}, home2);
	assert.equal(await pendingSwitch!, 0);
	assert.equal(readSettings(home2)["model"], "gemini-updated");
	assert.equal(s2.agent.cfg.model, "gemini-updated");

	// Built-in preset switch (/model gemini-3.5-flash-lite) preserves max_output_tokens across live, default, and fresh sessions.
	const prevGem = process.env["GEMINI_API_KEY"];
	process.env["GEMINI_API_KEY"] = "gem-test-key";
	t.after(() => {
		if (prevGem === undefined) delete process.env["GEMINI_API_KEY"];
		else process.env["GEMINI_API_KEY"] = prevGem;
	});
	const home3 = join(root, "home3");
	mkdirSync(home3, { recursive: true });
	writeSettings(
		{
			provider: "openai-responses",
			model: "gpt-6",
			api_key_env: "OPENAI_API_KEY",
			auth: "api_key",
			max_output_tokens: 900,
		},
		home3,
	);
	const s3 = FreehandSession.open({ cwd, homeDir: home3, hooks: false, sandbox: "host" });
	const i3 = new PassThrough();
	const o3 = new PassThrough();
	const p3 = runInteractiveTui({ session: s3, input: i3, output: o3 });
	i3.end("y\n/model gemini-3.5-flash-lite\n/quit\n");
	assert.equal(await p3, 0);
	assert.equal(s3.agent.cfg.provider, "gemini");
	assert.equal(s3.agent.cfg.max_output_tokens, 900);
	assert.equal(readSettings(home3)["max_output_tokens"], 900);
	const s3Fresh = FreehandSession.open({ cwd, homeDir: home3, hooks: false, sandbox: "host" });
	assert.equal(s3Fresh.agent.cfg.max_output_tokens, 900);
});

test("Anthropic sends the results of one tool batch together when continuing a saved conversation", async (t) => {
	const server = await startServer(t, (_body, _req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
	});
	const provider = new AnthropicProvider();
	const calls = ["a", "b"].map(id => ({ type: "tool_use", name: "bash", id, input: { command: "pwd" } }));
	const items = [
		{ role: "assistant", content: calls },
		provider.toolResult("a", "first"),
		provider.toolResult("b", "second"),
		provider.note("Next question"),
	];
	const saved = structuredClone(items);
	const ends: number[] = [];
	await provider.send({
		...providerCtx({ api_base: server.baseUrl, model: "claude-sonnet-4-5" }, items),
		updateRequestEnds: count => ends.push(count),
	});
	assert.deepEqual(server.requests[0]?.["messages"], [
		items[0], { role: "user", content: [
			{ type: "tool_result", tool_use_id: "a", content: "first" },
			{ type: "tool_result", tool_use_id: "b", content: "second" },
		] }, items[3],
	]);
	assert.deepEqual(ends, [3]);
	assert.deepEqual(items, saved);
});

test("PR#248 AnthropicProvider uses user notes on block-cache gateways and remembers auto fallback only after parsed success", async (t) => {
	const blockServer = await startServer(t, (_body, _req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
	});
	const blockProvider = new AnthropicProvider();
	for (const rawCfg of [
		{ provider: "anthropic", api_base: blockServer.baseUrl, model: "claude-opus-5-5", cache_control_mode: "blocks" },
		{ provider: "anthropic", api_base: blockServer.baseUrl, model: "claude-opus-5-5", gateway: { api_base: blockServer.baseUrl } },
	] satisfies JsonObject[]) {
		const blockItems = [blockProvider.user([{ type: "input_text", text: "hi" }])];
		blockProvider.addNote(blockItems, parseAgentConfig(rawCfg), "meter");
		assert.equal(blockItems.at(-1)?.["role"], "user");
		await blockProvider.send(
			providerCtx(rawCfg, [blockProvider.user([{ type: "input_text", text: "hi" }]), { role: "system", content: "legacy meter" }]),
		);
		const sentMsgs = blockServer.requests.at(-1)?.["messages"];
		assert.ok(Array.isArray(sentMsgs));
		assert.equal(sentMsgs.some((m) => isJsonObject(m) && m["role"] === "system"), false);
	}

	// Gateway rejecting top-level cache_control switches retry to block cache AND user notes.
	const adaptiveServer = await startServer(t, (body, _req, res, index) => {
		const msgs = body["messages"];
		assert.ok(Array.isArray(msgs));
		if (index === 0) {
			assert.equal((msgs.at(-1) as JsonObject)["role"], "system");
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "cache_control: Extra inputs are not permitted" } }));
			return;
		}
		assert.equal(body["cache_control"], undefined);
		assert.equal((msgs.at(-1) as JsonObject)["role"], "user");
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
	});
	const adaptive = new AnthropicProvider();
	const autoRaw: JsonObject = { provider: "anthropic", api_base: adaptiveServer.baseUrl, model: "claude-opus-5-5" };
	await adaptive.send(providerCtx(autoRaw, [adaptive.user([{ type: "input_text", text: "hi" }]), { role: "system", content: "meter" }]));
	assert.equal(adaptiveServer.requests.length, 2);
	const nextItems = [adaptive.user([{ type: "input_text", text: "next" }])];
	adaptive.addNote(nextItems, parseAgentConfig(autoRaw), "next meter");
	assert.equal(nextItems.at(-1)?.["role"], "user");

	// Retry returning an HTTP 200 JSON error envelope must not remember block-cache fallback.
	const http200ErrServer = await startServer(t, (_body, _req, res, index) => {
		if (index === 0) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "cache_control: Extra inputs are not permitted" } }));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "retry failed" } }));
	});
	const http200ErrProvider = new AnthropicProvider();
	const http200ErrRaw: JsonObject = { provider: "anthropic", api_base: http200ErrServer.baseUrl, model: "claude-opus-5-5" };
	await assert.rejects(() =>
		http200ErrProvider.send(
			providerCtx(http200ErrRaw, [http200ErrProvider.user([{ type: "input_text", text: "hi" }]), { role: "system", content: "meter" }]),
		),
	);
	assert.equal(http200ErrServer.requests.length, 2);
	const after200Err = [http200ErrProvider.user([{ type: "input_text", text: "next" }])];
	http200ErrProvider.addNote(after200Err, parseAgentConfig(http200ErrRaw), "still system");
	assert.equal(after200Err.at(-1)?.["role"], "system");
});

test("#242 system prompt uses $FREEHANDTS_SESSION/transcript.json, stays identical across sessions, and resumes legacy failed_request", async (t) => {
	const a = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6" });
	const b = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6" });
	assert.notEqual(a.sessionDir, b.sessionDir);
	assert.equal(a.agent.prompt, b.agent.prompt);
	assert.ok(a.agent.prompt.includes("$FREEHANDTS_SESSION/transcript.json"));
	assert.equal(a.agent.prompt.includes(a.sessionDir), false);

	const srv = await startServer(t, (_body, _req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "r1", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Resumed." }] }] }));
	});
	const up = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6", api_base: srv.baseUrl });
	up.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Retry me." }] }];
	up.agent.saveTranscript();
	const legacyPrompt = up.agent.prompt.replaceAll("$FREEHANDTS_SESSION/transcript.json", join(up.sessionDir, "transcript.json"));
	up.agent.meta.status = "error";
	up.agent.meta.turn = 1;
	up.agent.meta.failed_request = {
		id: "legacy-req-1",
		turn: 1,
		transcript_sha: up.agent.transcriptSha,
		request: createHash("sha256").update(JSON.stringify([up.agent.cfg, legacyPrompt])).digest("hex"),
	};
	up.agent.saveMeta();
	// Real config changes must still be rejected.
	const origModel = up.agent.cfg.model;
	up.agent.cfg.model = "other-model";
	await assert.rejects(() => up.agent.retryFailedRequest("legacy-req-1"), /can no longer be resumed/);
	up.agent.cfg.model = origModel;
	const resumed = await up.agent.retryFailedRequest("legacy-req-1");
	assert.equal(resumed.status, "replied");
	assert.equal(resumed.summary, "Resumed.");

	// Custom prompt containing both {transcript_path} and literal $FREEHANDTS_SESSION/transcript.json must resume baseline failures.
	const custom = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6", api_base: srv.baseUrl });
	const customTemplate = 'File: {transcript_path}. Example: cat "$FREEHANDTS_SESSION/transcript.json"';
	writeFileSync(join(custom.sessionDir, "prompt.md"), customTemplate, "utf8");
	custom.agent.loadPrompt();
	custom.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Retry custom." }] }];
	custom.agent.saveTranscript();
	const baselineRendered = customTemplate.replaceAll("{transcript_path}", join(custom.sessionDir, "transcript.json"));
	custom.agent.meta.status = "error";
	custom.agent.meta.turn = 1;
	custom.agent.meta.failed_request = {
		id: "custom-req-1",
		turn: 1,
		transcript_sha: custom.agent.transcriptSha,
		request: createHash("sha256").update(JSON.stringify([custom.agent.cfg, baselineRendered])).digest("hex"),
	};
	custom.agent.saveMeta();
	assert.equal((await custom.agent.retryFailedRequest("custom-req-1")).status, "replied");

	// Editing a literal absolute-path prompt (without {transcript_path}) to literal $FREEHANDTS_SESSION/transcript.json must fail.
	const edited = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6", api_base: srv.baseUrl });
	const absLiteral = `Reference ${join(edited.sessionDir, "transcript.json")}`;
	writeFileSync(join(edited.sessionDir, "prompt.md"), absLiteral, "utf8");
	edited.agent.loadPrompt();
	edited.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Retry edited." }] }];
	edited.agent.saveTranscript();
	edited.agent.meta.status = "error";
	edited.agent.meta.turn = 1;
	edited.agent.meta.failed_request = {
		id: "edited-req-1",
		turn: 1,
		transcript_sha: edited.agent.transcriptSha,
		request: createHash("sha256").update(JSON.stringify([edited.agent.cfg, absLiteral])).digest("hex"),
	};
	edited.agent.saveMeta();
	writeFileSync(join(edited.sessionDir, "prompt.md"), "Reference $FREEHANDTS_SESSION/transcript.json", "utf8");
	await assert.rejects(() => edited.agent.retryFailedRequest("edited-req-1"), /can no longer be resumed/);

	// Current-head failure (prompt_path_env: true) with literal absolute path must reject after changing to {transcript_path}.
	const errSrv = await startServer(t, (_body, _req, res) => {
		res.writeHead(400, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: "temporarily unavailable model" } }));
	});
	const headFail = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6", api_base: errSrv.baseUrl });
	writeFileSync(join(headFail.sessionDir, "prompt.md"), `Reference ${join(headFail.sessionDir, "transcript.json")}`, "utf8");
	headFail.agent.loadPrompt();
	assert.equal((await headFail.agent.submit("pending")).status, "error");
	const headFailId = headFail.agent.meta.failed_request?.id;
	assert.ok(headFailId);
	writeFileSync(join(headFail.sessionDir, "prompt.md"), "Reference {transcript_path}", "utf8");
	await assert.rejects(() => headFail.agent.retryFailedRequest(headFailId), /can no longer be resumed/);
});

test("PR#215 preserves valid edits on enabled overflow, retains compacted baseline across submits, and ignores threshold_tokens when disabled", async (t) => {
	// 1. Enabled compaction compacts a valid edited transcript on HTTP 400 overflow instead of reverting the edit.
	let enabledTurnCalls = 0;
	const summaryBodies: string[] = [];
	const enabledServer = await startServer(t, (body, _req, res) => {
		const isSummary = Array.isArray(body["tools"]) && body["tools"].length === 0;
		if (isSummary) {
			summaryBodies.push(JSON.stringify(body));
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: "sum_edit",
					model: "gpt-6",
					status: "completed",
					usage: { input_tokens: 40, output_tokens: 10 },
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Summary with SPEC_TOKEN_42." }] }],
				}),
			);
			return;
		}
		enabledTurnCalls += 1;
		if (enabledTurnCalls === 1) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: "t0", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Initial." }] }] }));
			return;
		}
		if (enabledTurnCalls === 2) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "t2", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Kept edit." }] }] }));
	});
	const fEdit = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: enabledServer.baseUrl,
		context_window: null,
		compaction: { enabled: true, threshold_tokens: null, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
	});
	assert.equal((await fEdit.agent.submit("Start.")).status, "replied");
	writeFileSync(
		join(fEdit.sessionDir, "transcript.json"),
		JSON.stringify({
			items: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: `SPEC_TOKEN_42 ${"detail ".repeat(120)}` }] },
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Noted. ".repeat(100) }] },
			],
		}),
	);
	const editRes = await fEdit.agent.submit("Apply spec.");
	assert.equal(editRes.status, "replied");
	assert.equal(editRes.summary, "Kept edit.");
	assert.equal(summaryBodies.length, 1);
	assert.ok(summaryBodies[0]?.includes("SPEC_TOKEN_42"), "summary request must include the edited text");

	// 2. After terminal fallback context_full, a subsequent submit keeps the compacted baseline (no transcript_revert).
	let persistTurnBodies: string[] = [];
	let persistSummaries = 0;
	const persistServer = await startServer(t, (body, _req, res) => {
		const isSummary = Array.isArray(body["tools"]) && body["tools"].length === 0;
		if (isSummary) {
			persistSummaries += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `sum_${persistSummaries}`,
					model: "gpt-6",
					status: "completed",
					usage: { input_tokens: 30, output_tokens: 8 },
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "COMPACTED_BASELINE" }] }],
				}),
			);
			return;
		}
		persistTurnBodies.push(JSON.stringify(body));
		res.writeHead(400, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
	});
	const fPersist = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: persistServer.baseUrl,
		context_window: null,
		compaction: { enabled: false, threshold_tokens: null, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
	});
	fPersist.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: `ORIGINAL_BLOAT ${"history ".repeat(260)}` }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply. ".repeat(260) }] },
	];
	fPersist.agent.saveTranscript();
	fPersist.agent.saveMeta();
	assert.equal((await fPersist.agent.submit("First overflow.")).status, "context_full");
	assert.equal((await fPersist.agent.submit("Second submit.")).status, "context_full");
	const persistJournal = readFileSync(join(fPersist.sessionDir, "log", "journal.jsonl"), "utf8");
	assert.equal(persistJournal.includes('"kind":"transcript_revert"'), false, "next submit must not revert fallback compaction");
	assert.equal(persistTurnBodies.at(-1)?.includes("ORIGINAL_BLOAT"), false, "next submit must not resurrect pre-compaction history");
	assert.ok(persistTurnBodies.at(-1)?.includes("COMPACTED_BASELINE"));

	// 2b. Concurrent disk edit made while compacted request is in flight survives terminal overflow (both enabled+edited and disabled).
	for (const enabled of [false, true]) {
		let turnReq = 0;
		let concurrentPath = "";
		const concServer = await startServer(t, (body, _req, res) => {
			if (Array.isArray(body["tools"]) && body["tools"].length === 0) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ id: "s", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "SHORT_SUM" }] }] }));
				return;
			}
			turnReq += 1;
			if (turnReq === 2) {
				const disk = JSON.parse(readFileSync(concurrentPath, "utf8")) as { items: JsonObject[] };
				disk.items.push({ type: "message", role: "user", content: [{ type: "input_text", text: "CONCURRENT_REQ_99" }] });
				writeFileSync(concurrentPath, JSON.stringify(disk));
			}
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
		});
		const fc = makeTempAgent(t, {
			provider: "openai-responses",
			model: "gpt-6",
			api_base: concServer.baseUrl,
			context_window: null,
			compaction: { enabled, threshold_tokens: null, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
		});
		concurrentPath = join(fc.sessionDir, "transcript.json");
		fc.agent.items = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Old. ".repeat(260) }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Ans. ".repeat(260) }] },
		];
		fc.agent.saveTranscript();
		fc.agent.saveMeta();
		if (enabled) {
			writeFileSync(
				concurrentPath,
				JSON.stringify({ items: [...fc.agent.items, { type: "message", role: "user", content: [{ type: "input_text", text: "INITIAL_EDIT" }] }] }),
			);
		}
		assert.equal((await fc.agent.submit("Go.")).status, "context_full");
		assert.ok(readFileSync(concurrentPath, "utf8").includes("CONCURRENT_REQ_99"), `enabled=${enabled}: concurrent edit lost`);
	}

	// 2d. User edit loaded right before the compacted retry stays pending and rolls back to compacted last_good on validation error.
	for (const enabled of [false, true]) {
		let turnReq = 0;
		let editedPath = "";
		let sawSummary = false;
		const preRetryServer = await startServer(t, (body, _req, res) => {
			if (Array.isArray(body["tools"]) && body["tools"].length === 0) {
				sawSummary = true;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ id: "s", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "GOOD_COMPACTED" }] }] }));
				return;
			}
			turnReq += 1;
			if (turnReq <= 2) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
				return;
			}
			if (JSON.stringify(body).includes("UNSUPPORTED_PART")) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: "invalid input part" } }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: "ok", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Rolled back cleanly." }] }] }));
		});
		const fp = makeTempAgent(t, {
			provider: "openai-responses",
			model: "gpt-6",
			api_base: preRetryServer.baseUrl,
			context_window: null,
			compaction: { enabled, threshold_tokens: null, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
		});
		editedPath = join(fp.sessionDir, "transcript.json");
		fp.agent.observer = (ev) => {
			if (ev.kind === "compaction" && sawSummary) {
				const disk = JSON.parse(readFileSync(editedPath, "utf8")) as { items: JsonObject[] };
				disk.items.push({ type: "message", role: "user", content: [{ type: "bad_part", text: "UNSUPPORTED_PART" }] });
				writeFileSync(editedPath, JSON.stringify(disk));
			}
		};
		fp.agent.items = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Old. ".repeat(260) }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Ans. ".repeat(260) }] },
		];
		fp.agent.saveTranscript();
		fp.agent.saveMeta();
		assert.equal((await fp.agent.submit("First.")).status, "context_full", `enabled=${enabled}`);
		const recovered = await fp.agent.submit("Second.");
		assert.equal(recovered.status, "replied", `enabled=${enabled}: bad edit loaded before retry must roll back to compacted baseline`);
		assert.equal(recovered.summary, "Rolled back cleanly.");
	}

	// 2c. max_turns: 1 exit right after fallback compaction still keeps compacted baseline on next submit.
	const maxTurnBodies: string[] = [];
	const maxTurnServer = await startServer(t, (body, _req, res) => {
		if (Array.isArray(body["tools"]) && body["tools"].length === 0) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: "s", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "TURN_LIMIT_COMPACTED" }] }] }));
			return;
		}
		maxTurnBodies.push(JSON.stringify(body));
		res.writeHead(400, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
	});
	const fm = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: maxTurnServer.baseUrl,
		max_turns: 1,
		context_window: null,
		compaction: { enabled: false, threshold_tokens: null, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
	});
	fm.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: `PRE_LIMIT_BLOAT ${"history ".repeat(260)}` }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply. ".repeat(260) }] },
	];
	fm.agent.saveTranscript();
	fm.agent.saveMeta();
	assert.equal((await fm.agent.submit("Turn 1.")).status, "stopped_max_turns");
	await fm.agent.submit("Turn 2.");
	const fmJournal = readFileSync(join(fm.sessionDir, "log", "journal.jsonl"), "utf8");
	assert.equal(fmJournal.includes('"kind":"transcript_revert"'), false, "max_turns stop must not allow rollback of fallback compaction");
	assert.equal(maxTurnBodies.at(-1)?.includes("PRE_LIMIT_BLOAT"), false);
	assert.ok(maxTurnBodies.at(-1)?.includes("TURN_LIMIT_COMPACTED"));

	// 3. Pre-call fallback ignores threshold_tokens below window - reserve_tokens and triggers with reason "fallback" above it.
	let edgeSummaries = 0;
	const edgeServer = await startServer(t, (body, _req, res) => {
		const isSummary = Array.isArray(body["tools"]) && body["tools"].length === 0;
		if (isSummary) edgeSummaries += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: isSummary ? "sum" : "turn",
				model: "gpt-6",
				status: "completed",
				usage: { input_tokens: 40, output_tokens: 10 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: isSummary ? "Short." : "Done." }] }],
			}),
		);
	});
	const fBelow = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: edgeServer.baseUrl,
		context_window: 50_000,
		compaction: { enabled: false, threshold_tokens: 10, reserve_tokens: 1000, keep_recent_tokens: 20, model_overrides: {} },
	});
	fBelow.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Edge history. ".repeat(80) }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Edge reply. ".repeat(80) }] },
	];
	fBelow.agent.saveTranscript();
	fBelow.agent.saveMeta();
	assert.equal((await fBelow.agent.submit("Below edge.")).status, "replied");
	assert.equal(edgeSummaries, 0, "disabled compaction must ignore threshold_tokens below window - reserve_tokens");

	const shortHistory = makeTempAgent(t, {
		provider: "openai-responses", model: "gpt-6", api_base: edgeServer.baseUrl, context_window: 4000,
	});
	shortHistory.agent.items = [
		{ role: "user", content: "Hi" },
		{ role: "assistant", content: "Hello" },
	];
	shortHistory.agent.saveTranscript();
	assert.equal((await shortHistory.agent.submit("logs ".repeat(2400))).status, "replied");
	assert.equal(edgeSummaries, 0, "keep a short opening exchange when most tokens belong to the current question");

	const fAbove = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: edgeServer.baseUrl,
		context_window: 2400,
		compaction: { enabled: false, threshold_tokens: 10, reserve_tokens: 600, keep_recent_tokens: 20, model_overrides: {} },
	});
	const events: ObserverEvent[] = [];
	fAbove.agent.observer = (ev) => events.push(ev);
	fAbove.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Edge history. ".repeat(260) }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Edge reply. ".repeat(260) }] },
	];
	fAbove.agent.saveTranscript();
	fAbove.agent.saveMeta();
	assert.equal((await fAbove.agent.submit("Check edge.")).status, "replied");
	assert.equal(edgeSummaries, 1);
	assert.ok(events.some((ev) => ev.kind === "compaction_start" && ev.reason === "fallback"));
});

test("PR#215 real default compaction settings recover across 4K, 8K, 16K, and 32K windows without repeat-compacting", async (t) => {
	for (const windowTokens of [4_096, 8_192, 16_384, 32_768]) {
		let summaries = 0;
		const srv = await startServer(t, (body, _req, res) => {
			const inputTokens =
				estimateTokensForValue(body["instructions"] ?? "") +
				estimateTokensForValue(body["tools"] ?? []) +
				estimateTokensForValue(body["input"] ?? []);
			const isSummary = Array.isArray(body["tools"]) && body["tools"].length === 0;
			if (inputTokens + 512 > windowTokens) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
				return;
			}
			if (isSummary) summaries += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: isSummary ? `sum_${summaries}` : "turn",
					model: "gpt-6",
					status: "completed",
					usage: { input_tokens: inputTokens, output_tokens: 40 },
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: isSummary ? "Concise summary." : "Recovered." }] }],
				}),
			);
		});
		const fx = makeTempAgent(t, {
			provider: "openai-responses",
			model: "gpt-6",
			api_base: srv.baseUrl,
			context_window: windowTokens,
			// Intentionally omit compaction overrides to exercise DEFAULT_COMPACTION (reserve 16384, keep 20000).
		});
		const seeded: JsonObject[] = [];
		const repeatCount = Math.floor(windowTokens / 40);
		for (let i = 0; i < 40; i += 1) {
			seeded.push(
				i % 2 === 0
					? { type: "message", role: "user", content: [{ type: "input_text", text: "word".repeat(repeatCount) }] }
					: { type: "message", role: "assistant", content: [{ type: "output_text", text: "word".repeat(repeatCount) }] },
			);
		}
		fx.agent.items = seeded;
		fx.agent.saveTranscript();
		fx.agent.saveMeta();

		const first = await fx.agent.submit("Continue.");
		assert.equal(first.status, "replied", `window=${windowTokens} should recover under real defaults`);
		assert.ok(summaries >= 1, `window=${windowTokens} should have compacted`);
		const afterFirst = summaries;
		const second = await fx.agent.submit("Quick follow-up.");
		assert.equal(second.status, "replied", `window=${windowTokens} follow-up`);
		assert.equal(summaries, afterFirst, `window=${windowTokens} should retain headroom and not re-compact immediately`);
	}

	// Unknown context_window forced overflow skips an undersized half-history cut and falls through to keep_recent=0.
	let unknownSummaries = 0;
	const unknownSrv = await startServer(t, (body, _req, res) => {
		const total = estimateTokensForValue([body["input"] ?? [], body["instructions"] ?? "", body["tools"] ?? []]) + 512;
		const isSummary = Array.isArray(body["tools"]) && body["tools"].length === 0;
		if (total > 4_096) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
			return;
		}
		if (isSummary) unknownSummaries += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "ok", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }));
	});
	const fxUnknown = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: unknownSrv.baseUrl,
		context_window: null,
		max_output_tokens: 512,
	});
	fxUnknown.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "word".repeat(40) }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "word".repeat(2100) }] },
	];
	fxUnknown.agent.saveTranscript();
	fxUnknown.agent.saveMeta();
	assert.equal((await fxUnknown.agent.submit("word".repeat(1500))).status, "replied");
	assert.equal(unknownSummaries, 1);

	// Tiny history with explicit keep_recent_tokens=0 and disabled compaction must not spend a summary call on prompt overflow.
	let tinyCalls = 0;
	const tinySrv = await startServer(t, (_body, _req, res) => {
		tinyCalls += 1;
		res.writeHead(400, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
	});
	const fxTiny = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: tinySrv.baseUrl,
		context_window: null,
		max_output_tokens: 512,
		compaction: { enabled: false, threshold_tokens: null, reserve_tokens: 16_384, keep_recent_tokens: 0, model_overrides: {} },
	});
	writeFileSync(join(fxTiny.sessionDir, "prompt.md"), "word".repeat(4100), "utf8");
	fxTiny.agent.loadPrompt();
	fxTiny.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "prior" }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "word".repeat(30) }] },
	];
	fxTiny.agent.saveTranscript();
	fxTiny.agent.saveMeta();
	assert.equal((await fxTiny.agent.submit("end")).status, "context_full");
	assert.equal(tinyCalls, 1);

	// Marginal 390-token history with explicit keep_recent_tokens=20 (discarding > 256 tokens) recovers via fallback summary.
	let marginalSummaries = 0;
	const marginalSrv = await startServer(t, (body, _req, res) => {
		const total = estimateTokensForValue([body["input"] ?? [], body["instructions"] ?? "", body["tools"] ?? []]) + 512;
		const isSummary = Array.isArray(body["tools"]) && body["tools"].length === 0;
		if (total > 4_096) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
			return;
		}
		if (isSummary) marginalSummaries += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "m", model: "gpt-6", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }));
	});
	const fxMarginal = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6",
		api_base: marginalSrv.baseUrl,
		context_window: null,
		max_output_tokens: 512,
		compaction: { enabled: false, threshold_tokens: null, reserve_tokens: 16_384, keep_recent_tokens: 20, model_overrides: {} },
	});
	writeFileSync(join(fxMarginal.sessionDir, "prompt.md"), "word".repeat(3000), "utf8");
	fxMarginal.agent.loadPrompt();
	fxMarginal.agent.items = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "word".repeat(175) }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "word".repeat(175) }] },
	];
	fxMarginal.agent.saveTranscript();
	fxMarginal.agent.saveMeta();
	assert.equal(estimateTokensForValue(fxMarginal.agent.items) < 512, true);
	assert.equal((await fxMarginal.agent.submit("end")).status, "replied");
	assert.equal(marginalSummaries, 1);
	assert.equal(marginalSrv.requests.length, 3);
});

test("#232 append-only mid-turn image edit follows current turn reasoning and tool results", async (t) => {
	const server = await startServer(t, (_body, _req, res, index) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		if (index === 0) {
			const cmd = [
				"node -e '",
				"const fs=require(\"fs\");",
				"const p=process.env.FREEHANDTS_SESSION+\"/transcript.json\";",
				"const d=JSON.parse(fs.readFileSync(p,\"utf8\"));",
				// Reverse key order on existing item to confirm structural equality.
				"const first=d.items[0];",
				"d.items[0]={content:first.content,role:first.role,type:first.type};",
				`d.items.push({type:"message",role:"user",content:[{type:"input_text",text:"c".repeat(401)},{type:"input_image",image_url:"${TINY_PNG_DATA_URL}",detail:"auto"}]});`,
				"fs.writeFileSync(p,JSON.stringify(d));",
				"'",
			].join("");
			res.end(
				JSON.stringify({
					id: "r0",
					model: "gpt-6.2-astra",
					status: "completed",
					output: [
						{ type: "reasoning", id: "rs_1", encrypted_content: "enc_payload", summary: [] },
						{
							type: "function_call",
							id: "fc_1",
							call_id: "call_img",
							name: "bash",
							arguments: JSON.stringify({ command: cmd, description: "Attach image" }),
						},
					],
				}),
			);
			return;
		}
		res.end(
			JSON.stringify({
				id: "r1",
				model: "gpt-6.2-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Saw screenshot." }] }],
			}),
		);
	});

	const { agent } = makeTempAgent(t, {
		provider: "openai-responses",
		model: "gpt-6.2-astra",
		api_base: server.baseUrl,
		status_line: false,
	});
	const res = await agent.submit("View the screenshot.");
	assert.equal(res.status, "replied");
	assert.equal(server.requests.length, 2);
	const input = server.requests[1]?.["input"];
	assert.ok(Array.isArray(input));
	const types = input.map((item) => (isJsonObject(item) ? String(item["type"] ?? "") : ""));
	assert.deepEqual(types.slice(0, 5), ["message", "reasoning", "function_call", "function_call_output", "message"]);
	const appended = input[4];
	assert.ok(isJsonObject(appended) && Array.isArray(appended["content"]));
	assert.equal((appended["content"][1] as JsonObject)["type"], "input_image");
	const notice = JSON.stringify(input[5]);
	assert.ok(notice.includes("loaded your edited transcript.json (1 -> 2 items)."));
	assert.equal(notice.includes("were appended after them"), false);

	// Pre-call ("before the call") image edit with an unsaved queued tail keeps disk-prefix alignment [IMAGE, QUEUED].
	const pre = makeTempAgent(t, { provider: "openai-responses", model: "gpt-6.2-astra", status_line: false });
	pre.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "FIRST" }] }];
	pre.agent.saveTranscript();
	pre.agent.items.push({ type: "message", role: "user", content: [{ type: "input_text", text: "QUEUED_MSG" }] });
	writeFileSync(
		join(pre.sessionDir, "transcript.json"),
		JSON.stringify({
			items: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "FIRST" }] },
				{ type: "message", role: "user", content: [{ type: "input_image", image_url: TINY_PNG_DATA_URL, detail: "auto" }] },
			],
		}),
	);
	pre.agent.loadTranscriptIfEdited("before the call");
	assert.equal(pre.agent.items.length, 3);
	assert.match(JSON.stringify(pre.agent.items[1]), /input_image/);
	assert.match(JSON.stringify(pre.agent.items[2]), /QUEUED_MSG/);
});
