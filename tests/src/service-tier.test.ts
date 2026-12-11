import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import {
	Agent,
	AnthropicProvider,
	DEFAULT_CONFIG,
	GeminiProvider,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	isJsonObject,
	isValidServiceTier,
	parseAgentConfig,
	parseServiceTier,
	toolSpecs,
	type AgentConfig,
	type JsonObject,
	type ProviderSendContext,
} from "@freehandts/core";
import {
	createSession,
	newSessionConfig,
	readSessionConfig,
	readSettings,
	saveSetting,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const sessionId = "1234567890abcdef1234567890abcdef";
const validTiers = [null, "auto", "default", "priority", "flex", "fast", "scale", "ultrafast", "future-tier"] as const;
const invalidTiers: readonly unknown[] = [true, 123, [], {}, "", " priority", "priority\n", "a".repeat(101)];

function makeSandbox(t: TestContext, prefix = "fh-service-tier-"): { root: string; cwd: string; homeDir: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	const homeDir = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	return { root, cwd, homeDir };
}

function seedCredentials(homeDir: string): void {
	writeFileSync(
		join(homeDir, "auth.json"),
		JSON.stringify({
			active: "fixture-plan",
			accounts: {
				"fixture-plan": {
					client_id: "fixture-client",
					refresh_token: "fixture-refresh-token",
					access_token: "fixture-plan-token",
					expires_at: Date.now() / 1000 + 3600,
					plan_usage: true,
				},
			},
			api_keys: {
				OPENAI_API_KEY: "fixture-api-key",
			},
		}),
		"utf8",
	);
}

function providerContext(
	overrides: Partial<AgentConfig> = {},
	credentialKind: "chatgpt" | "api_key" | "none" = "api_key",
	recordSending: ProviderSendContext["recordSending"] = () => {},
): ProviderSendContext {
	return {
		cfg: { ...DEFAULT_CONFIG, ...overrides },
		prompt: "Use bash and return an answer.",
		items: [],
		tools: toolSpecs(),
		sessionId,
		token: credentialKind === "chatgpt" ? "fixture-plan-token" : "fixture-api-key",
		credentialKind,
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

function encodeWsTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	if (payload.length < 126) {
		return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
	}
	if (payload.length < 65536) {
		const header = Buffer.alloc(4);
		header[0] = 0x81;
		header[1] = 126;
		header.writeUInt16BE(payload.length, 2);
		return Buffer.concat([header, payload]);
	}
	const header = Buffer.alloc(10);
	header[0] = 0x81;
	header[1] = 127;
	header.writeBigUInt64BE(BigInt(payload.length), 2);
	return Buffer.concat([header, payload]);
}

function decodeClientWsFrames(buf: Buffer): { messages: string[]; rest: Buffer } {
	const messages: string[] = [];
	let offset = 0;
	while (offset + 2 <= buf.length) {
		const b0 = buf[offset]!;
		const b1 = buf[offset + 1]!;
		const opcode = b0 & 0x0f;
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
		const maskLen = masked ? 4 : 0;
		if (pos + maskLen + len > buf.length) break;
		const mask = masked ? buf.subarray(pos, pos + 4) : null;
		pos += maskLen;
		const data = Buffer.from(buf.subarray(pos, pos + len));
		if (mask) {
			for (let i = 0; i < data.length; i += 1) {
				data[i] = data[i]! ^ mask[i % 4]!;
			}
		}
		offset = pos + len;
		if (opcode === 0x1) {
			messages.push(data.toString("utf8"));
		}
	}
	return { messages, rest: buf.subarray(offset) };
}

function okResponseObject(text = "ok"): JsonObject {
	return {
		id: "resp_ok",
		model: "fake",
		status: "completed",
		output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
	};
}

function sseOk(text = "ok"): string {
	return `data: ${JSON.stringify({ type: "response.completed", response: okResponseObject(text) })}\n\n`;
}

async function startResponsesServer(
	t: TestContext,
	options: {
		readonly wsRefuseStatus?: number;
		readonly httpStatus?: number;
		readonly httpError?: JsonObject;
		readonly wsError?: JsonObject;
	} = {},
): Promise<{
	readonly url: string;
	readonly httpRequests: JsonObject[];
	readonly httpAuth: string[];
	readonly wsCreates: JsonObject[];
	readonly wsAuth: string[];
}> {
	const httpRequests: JsonObject[] = [];
	const httpAuth: string[] = [];
	const wsCreates: JsonObject[] = [];
	const wsAuth: string[] = [];
	const sockets = new Set<Duplex>();

	const srv = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			assert.ok(isJsonObject(parsed));
			httpRequests.push(parsed);
			httpAuth.push(String(req.headers["authorization"] ?? ""));
			if (options.httpError) {
				res.writeHead(options.httpStatus ?? 400, { "Content-Type": "application/json" });
				res.end(JSON.stringify(options.httpError));
				return;
			}
			if (parsed["stream"] === true) {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end(sseOk());
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(okResponseObject()));
		});
	});

	srv.on("upgrade", (req, socket) => {
		if (options.wsRefuseStatus !== undefined) {
			socket.write(`HTTP/1.1 ${options.wsRefuseStatus} Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
			socket.destroy();
			return;
		}
		sockets.add(socket);
		wsAuth.push(String(req.headers["authorization"] ?? ""));
		const key = String(req.headers["sec-websocket-key"] ?? "");
		const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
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
			for (const raw of decoded.messages) {
				const parsed: unknown = JSON.parse(raw);
				if (!isJsonObject(parsed)) continue;
				if (parsed["type"] === "response.create") {
					wsCreates.push(parsed);
					if (options.wsError) {
						socket.write(encodeWsTextFrame(JSON.stringify(options.wsError)));
					} else {
						socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id: "resp_ws" } })));
						socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.completed", response: okResponseObject() })));
					}
				}
			}
		});
		socket.on("close", () => sockets.delete(socket));
	});

	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	});
	const addr = srv.address();
	assert.ok(addr && typeof addr !== "string");
	return { url: `http://127.0.0.1:${addr.port}/v1`, httpRequests, httpAuth, wsCreates, wsAuth };
}

test("DEFAULT_CONFIG, parseAgentConfig and service_tier validators match upstream rules", () => {
	assert.equal(DEFAULT_CONFIG.service_tier, null);
	assert.equal(parseAgentConfig({}).service_tier, null);
	assert.equal(parseAgentConfig({ service_tier: null }).service_tier, null);
	for (const tier of validTiers) {
		assert.equal(parseServiceTier(tier), tier);
		assert.equal(parseAgentConfig({ service_tier: tier }).service_tier, tier);
		if (tier !== null) {
			assert.equal(isValidServiceTier(tier), true);
		}
	}
	assert.equal(parseServiceTier(undefined), null);
	for (const bad of invalidTiers) {
		assert.equal(isValidServiceTier(bad), false);
		assert.throws(() => parseServiceTier(bad), /Service tier must be a nonempty name/);
		// Raw session config preserves arbitrary non-null values like upstream runtime/providers.py,
		// while UI/settings validation rejects them before saving.
		assert.deepEqual(parseAgentConfig({ service_tier: bad }).service_tier, bad);
	}
});

test("Raw session config forwards arbitrary non-null service_tier values unchanged on Responses requests", async (t) => {
	const provider = new OpenAIResponsesProvider();
	let captured: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const parsed: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(parsed));
		captured = parsed;
		return Response.json(okResponseObject());
	});
	const rawValues = ["custom tier", "a".repeat(120), "", 123, true] as const;
	for (const rawValue of rawValues) {
		const cfg = parseAgentConfig({
			provider: "openai-responses",
			model: "custom-model",
			stream: false,
			service_tier: rawValue,
		});
		await provider.send(providerContext(cfg, "api_key"));
		assert.equal("service_tier" in captured, true);
		assert.deepEqual(captured["service_tier"], rawValue);
	}
});

test("Responses body sends service_tier explicitly and independently of auth, effort, and request_extra", async (t) => {
	const provider = new OpenAIResponsesProvider();
	let captured: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const parsed: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(parsed));
		captured = parsed;
		return Response.json(okResponseObject());
	});

	for (const plan of [false, true]) {
		const kind = plan ? "chatgpt" : "api_key";
		const baseCfg: Partial<AgentConfig> = {
			model: "custom-model",
			reasoning_effort: "high",
			stream: false,
			max_output_tokens: 123,
			request_extra: { service_tier: "ignored" },
			service_tier: null,
		};
		await provider.send(providerContext(baseCfg, kind));
		const original = { ...captured };
		assert.equal("service_tier" in original, false);

		for (const tier of validTiers) {
			await provider.send(providerContext({ ...baseCfg, service_tier: tier }, kind));
			assert.deepEqual(captured, tier === null ? original : { ...original, service_tier: tier });
			assert.equal(captured["model"], "custom-model");
			assert.deepEqual(captured["reasoning"], { effort: "high" });
			assert.equal(captured["store"], false);
			assert.equal(captured["stream"], plan);
			assert.equal("max_output_tokens" in captured, !plan);
		}
	}
});

test("Chat, Anthropic, and Gemini providers do not include Responses service_tier", async (t) => {
	let captured: JsonObject = {};
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const parsed: unknown = JSON.parse(String(init.body));
		assert.ok(isJsonObject(parsed));
		captured = parsed;
		if (url.includes("/chat/completions")) {
			return Response.json({ model: "claude-opus-5-5", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
		}
		if (url.includes("generateContent")) {
			return Response.json({ candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "ok" }] } }] });
		}
		return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] });
	});

	const providers: Array<{ name: string; run: (tier: string | null) => Promise<void> }> = [
		{
			name: "openai-chat",
			run: async (tier) => {
				await new OpenAIChatProvider().send(providerContext({
					provider: "openai-chat",
					api_base: "https://example.invalid/v1",
					model: "claude-opus-5-5",
					stream: false,
					service_tier: tier,
				}));
			},
		},
		{
			name: "anthropic",
			run: async (tier) => {
				await new AnthropicProvider().send(providerContext({
					provider: "anthropic",
					api_base: "https://example.invalid",
					model: "claude-opus-5-5",
					stream: false,
					service_tier: tier,
				}));
			},
		},
		{
			name: "gemini",
			run: async (tier) => {
				await new GeminiProvider().send(providerContext({
					provider: "gemini",
					api_base: "https://example.invalid/v1beta",
					model: "gemini-4-neon",
					stream: false,
					service_tier: tier,
				}));
			},
		},
	];

	for (const entry of providers) {
		await entry.run(null);
		const withoutTier = { ...captured };
		await entry.run("priority");
		assert.deepEqual(captured, withoutTier, `${entry.name} request body changed when service_tier was set`);
		assert.equal("service_tier" in captured, false);
	}
});

test("Responses tier reaches wire over HTTP, WebSocket, and WS-to-HTTP fallback with api_key and chatgpt", async (t) => {
	for (const auth of ["api_key", "chatgpt"] as const) {
		for (const transport of ["http", "websocket", "fallback"] as const) {
			for (const tier of [null, "default", "priority"] as const) {
				const { root, cwd, homeDir } = makeSandbox(t, `fh-wire-${auth}-${transport}-`);
				seedCredentials(homeDir);
				const srv = await startResponsesServer(t, {
					...(transport === "fallback" ? { wsRefuseStatus: 404 } : {}),
				});
				const isChatGpt = auth === "chatgpt";
				const sessionDir = join(root, "session");
				mkdirSync(sessionDir, { recursive: true });
				writeFileSync(
					join(sessionDir, "config.json"),
					JSON.stringify({
						provider: "openai-responses",
						api_base: isChatGpt ? "https://api.openai.com/v1" : srv.url,
						...(isChatGpt ? {} : { api_key_env: "OPENAI_API_KEY" }),
						model: "fake",
						auth,
						service_tier: tier,
						reasoning_effort: "high",
						stream: false,
						mid_turn_steering: transport !== "http",
						max_output_tokens: 123,
						workdir: cwd,
						request_max_retries: 0,
						stream_max_retries: 0,
						unbounded_connection_retries: false,
					}),
					"utf8",
				);

				const redirectProvider = () => {
					const inner = new OpenAIResponsesProvider();
					return Object.assign(Object.create(OpenAIResponsesProvider.prototype), inner, {
						send: (ctx: ProviderSendContext) => inner.send({ ...ctx, cfg: { ...ctx.cfg, api_base: srv.url } }),
					}) as OpenAIResponsesProvider;
				};
				const agent = new Agent({
					sessionDir,
					homeDir,
					logToStderr: false,
					steerable: transport !== "http",
					...(isChatGpt ? { providerFactory: redirectProvider } : {}),
				});
				agent.start();
				const result = await agent.submit("hello");
				assert.deepEqual(result, { status: "replied", summary: "ok" });

				const requests = transport === "websocket" ? srv.wsCreates : srv.httpRequests;
				const authHeaders = transport === "websocket" ? srv.wsAuth : srv.httpAuth;
				assert.equal(requests.length, 1, `${auth}/${transport}/${String(tier)} expected 1 request`);
				const body = requests[0]!;
				assert.equal("service_tier" in body, tier !== null);
				if (tier !== null) {
					assert.equal(body["service_tier"], tier);
				}
				assert.deepEqual(body["reasoning"], { effort: "high" });
				assert.equal(body["model"], "fake");
				assert.equal("max_output_tokens" in body, auth === "api_key");
				assert.equal(body["store"], false);
				assert.equal(agent.meta.auth, auth);
				assert.deepEqual(authHeaders, [`Bearer ${auth === "chatgpt" ? "fixture-plan-token" : "fixture-api-key"}`]);
				if (transport === "websocket") {
					assert.equal(body["type"], "response.create");
					assert.equal("stream" in body, false);
				} else {
					assert.equal(body["stream"], auth === "chatgpt");
				}
			}
		}
	}
});

test("Rejected service_tier fails once without retry, downgrade, or credential switch on HTTP and WS", async (t) => {
	const rejection = {
		error: {
			type: "invalid_request_error",
			param: "service_tier",
			message: "service_tier priority is not supported",
		},
	};

	for (const auth of ["api_key", "chatgpt"] as const) {
		const { root, cwd, homeDir } = makeSandbox(t, `fh-reject-http-${auth}-`);
		seedCredentials(homeDir);
		const srv = await startResponsesServer(t, { httpStatus: 400, httpError: rejection });
		const isChatGpt = auth === "chatgpt";
		const sessionDir = join(root, "session");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(sessionDir, "config.json"),
			JSON.stringify({
				provider: "openai-responses",
				api_base: isChatGpt ? "https://api.openai.com/v1" : srv.url,
				...(isChatGpt ? {} : { api_key_env: "OPENAI_API_KEY" }),
				model: "fake",
				auth,
				service_tier: "priority",
				stream: false,
				mid_turn_steering: false,
				workdir: cwd,
			}),
			"utf8",
		);
		writeFileSync(join(sessionDir, "task.md"), "Test rejection.", "utf8");

		const redirectProvider = () => {
			const inner = new OpenAIResponsesProvider();
			return Object.assign(Object.create(OpenAIResponsesProvider.prototype), inner, {
				send: (ctx: ProviderSendContext) => inner.send({ ...ctx, cfg: { ...ctx.cfg, api_base: srv.url } }),
			}) as OpenAIResponsesProvider;
		};
		const agent = new Agent({
			sessionDir,
			homeDir,
			logToStderr: false,
			...(isChatGpt ? { providerFactory: redirectProvider } : {}),
		});
		const code = await agent.runHeadless();
		assert.notEqual(code, 0);
		assert.equal(srv.httpRequests.length, 1);
		assert.equal(srv.httpRequests[0]?.["service_tier"], "priority");
		assert.deepEqual(srv.httpAuth, [`Bearer ${auth === "chatgpt" ? "fixture-plan-token" : "fixture-api-key"}`]);
		assert.equal(readSessionConfig(sessionDir)["service_tier"], "priority");
		assert.match(String(agent.meta.finish_summary), /service_tier priority is not supported/);
	}

	const { root, cwd, homeDir } = makeSandbox(t, "fh-reject-ws-");
	seedCredentials(homeDir);
	const wsSrv = await startResponsesServer(t, { wsError: { type: "error", ...rejection } });
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			provider: "openai-responses",
			api_base: "https://api.openai.com/v1",
			model: "fake",
			auth: "chatgpt",
			service_tier: "priority",
			mid_turn_steering: true,
			workdir: cwd,
		}),
		"utf8",
	);
	const wsAgent = new Agent({
		sessionDir,
		homeDir,
		logToStderr: false,
		steerable: true,
		providerFactory: () => {
			const inner = new OpenAIResponsesProvider();
			return Object.assign(Object.create(OpenAIResponsesProvider.prototype), inner, {
				send: (ctx: ProviderSendContext) => inner.send({ ...ctx, cfg: { ...ctx.cfg, api_base: wsSrv.url } }),
			}) as OpenAIResponsesProvider;
		},
	});
	wsAgent.start();
	const wsResult = await wsAgent.submit("Test WS rejection.");
	assert.equal(wsResult.status, "error");
	assert.equal(wsSrv.wsCreates.length, 1);
	assert.equal(wsSrv.httpRequests.length, 0);
	assert.equal(wsSrv.wsCreates[0]?.["service_tier"], "priority");
	assert.deepEqual(wsSrv.wsAuth, ["Bearer fixture-plan-token"]);
	assert.equal(readSessionConfig(sessionDir)["service_tier"], "priority");
	assert.match(String(wsAgent.meta.finish_summary), /service_tier priority is not supported/);
});

test("Per-model service_tier overrides and inheritance restore connection default across model switches", async (t) => {
	for (const defaultTier of [null, "priority"] as const) {
		const { cwd, homeDir } = makeSandbox(t, "fh-model-tier-");
		writeSettings(
			{
				provider: "openai-responses",
				model: "custom-a",
				...(defaultTier !== null ? { service_tier: defaultTier } : {}),
				model_options: {
					"custom-a": { service_tier: "default" },
					"custom-b": { service_tier: "flex" },
					"custom-c": { service_tier: null },
				},
			},
			homeDir,
		);

		const session = FreehandSession.open({ cwd, homeDir, sandbox: "host" });
		assert.equal(session.agent.cfg.service_tier, "default");
		for (const [model, expectedTier] of [
			["custom-b", "flex"],
			["other", defaultTier],
			["custom-c", defaultTier],
			["custom-a", "default"],
		] as const) {
			await session.switchModel(model);
			assert.equal(session.agent.cfg.service_tier, expectedTier);
			assert.equal(readSessionConfig(session.sessionDir)["service_tier"], expectedTier);
		}
		const saved = readSessionConfig(session.sessionDir);
		assert.ok(isJsonObject(saved["model_defaults"]));
		assert.equal(saved["model_defaults"]["service_tier"], defaultTier);
	}
});

test("Default omission, connection snapshots, active profile sync, and provider isolation match upstream", async (t) => {
	const { cwd, homeDir } = makeSandbox(t, "fh-conn-tier-");

	// Unset service_tier omits key from session config while recording null in model_defaults.
	const unsetCfg = newSessionConfig(cwd, { interactive: true, homeDir });
	assert.equal("service_tier" in unsetCfg, false);
	assert.ok(isJsonObject(unsetCfg["model_defaults"]));
	assert.equal(unsetCfg["model_defaults"]["service_tier"], null);

	// Explicit "default" is preserved, distinct from unset.
	writeSettings({ provider: "openai-responses", model: "custom", service_tier: "default" }, homeDir);
	const defaultCfg = newSessionConfig(cwd, { interactive: false, homeDir });
	assert.equal(defaultCfg["service_tier"], "default");

	// Active connection snapshot and clearing do not mutate an existing session.
	writeSettings(
		{
			provider: "openai-responses",
			model: "custom",
			service_tier: "priority",
			active_connection: "conn_a",
			connections: {
				conn_a: { name: "A", config: { provider: "openai-responses", model: "custom", service_tier: "priority" } },
				conn_b: { name: "B", config: { provider: "openai-responses", model: "custom" } },
			},
		},
		homeDir,
	);
	const created = createSession({ cwd, homeDir, surface: "graphical", sandbox: "host" });
	const beforeDisk = readSessionConfig(created.dir);
	assert.equal(beforeDisk["service_tier"], "priority");
	assert.equal(beforeDisk["connection_id"], "conn_a");

	const liveAgent = new Agent({ sessionDir: created.dir, homeDir, logToStderr: false });
	liveAgent.start();
	assert.equal(liveAgent.cfg.service_tier, "priority");

	// Clearing service_tier updates top-level settings and active connection profile, leaving existing session intact.
	await saveSetting("service_tier", undefined, homeDir);
	const afterSettings = readSettings(homeDir);
	assert.equal("service_tier" in afterSettings, false);
	assert.ok(isJsonObject(afterSettings["connections"]) && isJsonObject(afterSettings["connections"]["conn_a"]));
	const activeProfileConfig = afterSettings["connections"]["conn_a"]["config"];
	assert.ok(isJsonObject(activeProfileConfig));
	assert.equal("service_tier" in activeProfileConfig, false);
	assert.equal("service_tier" in newSessionConfig(cwd, { interactive: true, homeDir }), false);
	assert.deepEqual(readSessionConfig(created.dir), beforeDisk);
	assert.equal(liveAgent.cfg.service_tier, "priority");

	// Future tier names pass through unrewritten; other providers do not inherit openai-responses service_tier.
	await saveSetting("service_tier", "future-tier", homeDir);
	assert.equal(newSessionConfig(cwd, { interactive: false, homeDir })["service_tier"], "future-tier");
	for (const provider of ["anthropic", "openai-chat", "gemini"] as const) {
		const switched = newSessionConfig(cwd, { interactive: true, homeDir, overrides: { provider } });
		assert.equal("service_tier" in switched, false, `${provider} should not inherit Responses service_tier`);
	}
});

test("SDK provider switch clears stale Responses service_tier while gateway round-trips preserve gateway defaults", async (t) => {
	const { cwd, homeDir } = makeSandbox(t, "fh-sdk-switch-tier-");
	writeSettings(
		{
			provider: "openai-responses",
			model: "custom-a",
			service_tier: "priority",
			model_options: {
				"custom-a": { service_tier: "default" },
				"claude-opus-5-5": { service_tier: "flex" },
			},
		},
		homeDir,
	);
	const explicitSession = FreehandSession.open({ cwd, homeDir, sandbox: "host" });
	assert.equal(explicitSession.agent.cfg.service_tier, "default");
	await explicitSession.switchModel("claude-opus-5-5", { provider: "anthropic" });
	assert.equal(explicitSession.agent.cfg.provider, "anthropic");
	assert.equal(explicitSession.agent.cfg.service_tier, null);
	const savedExplicit = readSessionConfig(explicitSession.sessionDir);
	assert.equal("service_tier" in savedExplicit, false);
	assert.equal("model_options" in savedExplicit, false);
	assert.ok(isJsonObject(savedExplicit["model_defaults"]));
	assert.equal(savedExplicit["model_defaults"]["service_tier"], null);

	// Gateway session: switching GPT -> Claude clears active service_tier on Claude, switching back to GPT restores it.
	const gwSandbox = makeSandbox(t, "fh-sdk-gw-tier-");
	writeSettings(
		{
			gateway: { api_base: "https://gateway.example/v1", api_key_env: "GW_KEY" },
			model: "gpt-6-astra",
			service_tier: "priority",
			model_options: {
				"gpt-6-astra": { service_tier: "flex" },
			},
		},
		gwSandbox.homeDir,
	);
	const gwSession = FreehandSession.open({ cwd: gwSandbox.cwd, homeDir: gwSandbox.homeDir, sandbox: "host" });
	assert.equal(gwSession.agent.cfg.provider, "openai-responses");
	assert.equal(gwSession.agent.cfg.service_tier, "flex");
	await gwSession.switchModel("claude-opus-5-5");
	assert.equal(gwSession.agent.cfg.provider, "anthropic");
	assert.equal(gwSession.agent.cfg.service_tier, null);
	assert.equal(readSessionConfig(gwSession.sessionDir)["service_tier"], null);
	await gwSession.switchModel("gpt-6-astra");
	assert.equal(gwSession.agent.cfg.provider, "openai-responses");
	assert.equal(gwSession.agent.cfg.service_tier, "flex");
	await gwSession.switchModel("gpt-6.1-sol");
	assert.equal(gwSession.agent.cfg.service_tier, "priority");
});
