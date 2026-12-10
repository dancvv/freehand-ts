import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { applyConnectionToSessionAndDefaults, runCli } from "@freehandts/cli";
import {
	Agent,
	AnthropicProvider,
	AuthStore,
	cloudConnection,
	cloudEndpoint,
	cloudProfileKeyName,
	connectionApiKey,
	getProvider,
	isJsonObject,
	loginWithChatGpt,
	OpenAIChatProvider,
	parseAgentConfig,
	resolveConnectionCredentials,
	SessionBusyError,
	traceDir,
	USER_AGENT,
	validateCredentialTarget,
	type CloudService,
	type JsonObject,
	type ProviderSendContext,
} from "@freehandts/core";
import {
	createSession,
	defaultDeniedReadPaths,
	modelEfforts,
	newSessionConfig,
	planActivateConnection,
	planSaveLoginConnection,
	probeConnectionModels,
	readSessionConfig,
	readSettings,
	savedModelsForConfig,
	saveLoginConnection,
	saveSetting,
	settingsPath,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

function sandbox(t: TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "fht-cloud-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

function environment(t: TestContext, names: Readonly<Record<string, string | undefined>>): void {
	for (const [name, value] of Object.entries(names)) {
		const prev = process.env[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
		t.after(() => {
			if (prev === undefined) delete process.env[name];
			else process.env[name] = prev;
		});
	}
}

async function cli(homeDir: string, args: string[], input = "") {
	let output = "";
	const sink = new Writable({
		write(chunk, _, done) {
			output += String(chunk);
			done();
		},
	});
	const rc = await runCli(args, {
		homeDir,
		cwd: homeDir,
		stdin: Readable.from([input]),
		stdout: sink,
		stderr: sink,
	});
	return { rc, output };
}

const places = {
	region: "us-west-2",
	resource: "team-dev",
	deployment: "research-prod",
	project: "team-dev",
	location: "us-central1",
};

const endpoints: Readonly<Record<CloudService, string>> = {
	bedrock: "https://bedrock-runtime.us-west-2.amazonaws.com/anthropic/v1/messages",
	"bedrock-openai": "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1/chat/completions",
	azure: "https://team-dev.openai.azure.com/openai/v1/responses",
	"azure-claude": "https://team-dev.services.ai.azure.com/anthropic/v1/messages",
	vertex:
		"https://us-central1-aiplatform.googleapis.com/v1/projects/team-dev/locations/us-central1/endpoints/openapi/chat/completions",
	"vertex-claude":
		"https://us-central1-aiplatform.googleapis.com/v1/projects/team-dev/locations/us-central1/publishers/anthropic/models/claude-opus-5-5:rawPredict",
};

function reply(provider: string, streaming = false): Response {
	if (provider === "anthropic") {
		if (streaming) {
			const events = [
				{ type: "message_start", message: { model: "fixture" } },
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" } },
				{ type: "message_stop" },
			];
			return new Response(
				events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		}
		return Response.json({ content: [{ type: "text", text: "done" }], stop_reason: "end_turn" });
	}
	if (provider === "openai-chat") {
		return Response.json({ choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] });
	}
	return Response.json({
		status: "completed",
		output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
	});
}

function makeChatContext(cfg: ReturnType<typeof parseAgentConfig>): ProviderSendContext {
	const provider = new OpenAIChatProvider();
	return {
		cfg,
		prompt: "system",
		items: [provider.user([{ type: "input_text", text: "hello" }])],
		tools: [],
		sessionId: "sample",
		token: "test-key",
		credentialKind: "api_key",
		signal: new AbortController().signal,
		steerable: false,
		wsDisabled: true,
		requestEnds: [],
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

test("six cloud presets send the selected model to the documented route and credential header", async (t) => {
	environment(t, { no_proxy: "*", FREEHANDTS_NO_SYSTEM_PROXY: "1" });
	const store = new AuthStore(sandbox(t));
	let received: { url: string; headers: Headers; body: JsonObject; redirect: RequestInit["redirect"] } | undefined;
	let providerName = "";
	let streaming = false;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		received = {
			url: String(url),
			headers: new Headers(init.headers),
			body: JSON.parse(String(init.body)) as JsonObject,
			redirect: init.redirect,
		};
		return reply(providerName, streaming);
	});
	for (const service of Object.keys(endpoints) as CloudService[]) {
		const selected = cloudConnection(service, {
			...places,
			deployment: service.startsWith("azure") ? places.deployment : undefined,
		});
		const cfg = parseAgentConfig({
			...selected.config,
			stream: false,
			accounts: { research: "unrelated", global: "unrelated", google: "unrelated" },
		});
		assert.equal(cloudEndpoint(cfg.api_base, cfg.provider)?.service, service);
		if (cfg.api_key_env) await store.setApiKey(cfg.api_key_env, "test-key");
		const credentials = await resolveConnectionCredentials(cfg, store, { googleToken: async () => "test-adc" });
		const provider = getProvider(cfg.provider);
		providerName = cfg.provider;
		streaming = false;
		const ctx: ProviderSendContext = {
			cfg,
			prompt: "system",
			items: [provider.user([{ type: "input_text", text: "hello" }])],
			tools: [],
			sessionId: "sample",
			token: credentials.token,
			credentialKind: credentials.kind,
			signal: new AbortController().signal,
			steerable: false,
			wsDisabled: true,
			requestEnds: [],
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
		await provider.send(ctx);
		assert.ok(received);
		assert.equal(received.url, endpoints[service]);
		assert.equal(received.redirect, "error");
		const xkey = service === "bedrock" || service === "azure-claude";
		assert.equal(received.headers.get("x-api-key"), xkey ? "test-key" : null);
		assert.equal(
			received.headers.get("authorization"),
			xkey ? null : service.startsWith("vertex") ? "Bearer test-adc" : "Bearer test-key",
		);
		if (service === "vertex-claude") {
			assert.equal(received.body["anthropic_version"], "vertex-2023-10-16");
			assert.equal(received.headers.has("anthropic-version"), false);
			assert.equal(received.headers.has("anthropic-beta"), false);
			assert.equal("model" in received.body, false);
			streaming = true;
			await provider.send({ ...ctx, cfg: { ...cfg, stream: true } });
			assert.equal(received.url, endpoints[service].replace(":rawPredict", ":streamRawPredict"));
		} else {
			assert.equal(received.body["model"], cfg.model);
		}
	}
});

test("cloud login preserves defaults, per-profile secrets, reusable profiles and local-only model discovery", async (t) => {
	const home = sandbox(t);
	environment(t, {
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		AZURE_OPENAI_API_KEY: "fixture-azure",
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	writeSettings({ provider: "openai-responses", model: "old-model", auth: "none", sandbox: "host" }, home);
	assert.equal((await cli(home, ["login", "bedrock", "--region", "us-west-2"], "west-secret\n")).rc, 0);
	assert.equal(readSettings(home)["model"], "old-model");
	assert.equal((await cli(home, ["login", "bedrock", "--region", "eu-central-1"], "eu-secret\n")).rc, 0);
	const store = new AuthStore(home);
	assert.equal(store.resolveApiKey("FHT_CLOUD_BEDROCK_US_WEST_2"), "west-secret");
	assert.equal(store.resolveApiKey("FHT_CLOUD_BEDROCK_EU_CENTRAL_1"), "eu-secret");

	assert.equal((await cli(home, ["login", "bedrock", "--default", "--region", "us-west-2"])).rc, 0);
	assert.equal(newSessionConfig(home, { interactive: true, homeDir: home })["model"], "global.anthropic.claude-opus-5-5");

	const prior = readSettings(home);
	assert.equal((await cli(home, ["login", "azure", "--resource", "bad/path", "--deployment", "a", "--default"])).rc, 1);
	assert.deepEqual(readSettings(home), prior);

	t.mock.method(globalThis, "fetch", () => {
		throw new Error("unexpected network");
	});
	assert.match((await cli(home, ["models"])).output, /no model-list endpoint.*\nglobal\.anthropic/s);
	assert.equal((await probeConnectionModels({ homeDir: home })).ok, false);

	assert.equal((await cli(home, ["logout", "bedrock", "--region", "eu-central-1"])).rc, 0);
	assert.equal(store.resolveApiKey("FHT_CLOUD_BEDROCK_EU_CENTRAL_1"), null);
	assert.equal(store.resolveApiKey("FHT_CLOUD_BEDROCK_US_WEST_2"), "west-secret");
});

test("cloud auth refuses invalid endpoints before acquiring secrets, and cancellation interrupts ADC", async (t) => {
	const store = new AuthStore(sandbox(t));
	const config = cloudConnection("vertex", { project: "team-dev" }).config;
	const acquire = t.mock.fn(async () => "token");
	for (const api_base of [
		config.api_base.replace("https:", "http:"),
		config.api_base.replace(".googleapis.com", ".googleapis.com.example"),
		`${config.api_base}?alternate=host`,
		config.api_base.replace("locations/global", "locations/us-central1"),
		config.api_base.replace("aiplatform.", "secret@aiplatform."),
	]) {
		await assert.rejects(
			resolveConnectionCredentials({ ...config, api_base }, store, { googleToken: acquire }),
			/requires a Google Vertex/,
		);
	}
	assert.equal(acquire.mock.callCount(), 0);
	const aws = cloudConnection("bedrock", { region: "us-east-1" }).config;
	await assert.rejects(
		resolveConnectionCredentials({ ...aws, api_base: aws.api_base.replace("east", "west") }, store),
		/different endpoint/,
	);
	assert.throws(
		() => parseAgentConfig({ ...config, gateway: { api_base: "https://gateway.example/v1" } }),
		/direct Vertex AI endpoint/,
	);
	const abort = new AbortController();
	const pending = resolveConnectionCredentials(config, store, {
		signal: abort.signal,
		googleToken: () => new Promise(() => {}),
	});
	abort.abort();
	await assert.rejects(pending, /abort/i);
});

test("a saved ChatGPT login is isolated from model discovery at custom Responses addresses", async (t) => {
	const home = sandbox(t);
	environment(t, { no_proxy: "*", FREEHANDTS_NO_SYSTEM_PROXY: "1", FIXTURE_CLOUD_KEY: "azure-fixture" });
	writeFileSync(
		join(home, "auth.json"),
		JSON.stringify({
			active: "test",
			accounts: {
				test: {
					refresh_token: "fixture-refresh",
					access_token: "fixture-plan",
					client_id: "test",
					expires_at: Date.now() / 1000 + 3600,
					plan_usage: true,
				},
			},
		}),
	);
	writeSettings(
		{ provider: "openai-responses", api_base: "https://fixture.example/v1", api_key_env: "FIXTURE_CLOUD_KEY", auth: "auto" },
		home,
	);
	const headers: Array<string | null> = [];
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		headers.push(new Headers(init.headers).get("authorization"));
		return Response.json({ data: [{ id: "fixture-model" }] });
	});
	assert.equal((await cli(home, ["models"])).rc, 0);
	assert.deepEqual(headers, ["Bearer azure-fixture"]);
	writeSettings({ ...readSettings(home), auth: "chatgpt" }, home);
	assert.equal((await cli(home, ["models"])).rc, 1);
	assert.equal(headers.length, 1);
});

test("ADC refreshes once on a pre-output 401 and never persists a bearer", async (t) => {
	const home = sandbox(t);
	const subject = join(home, "external-subject");
	writeFileSync(subject, "fixture-subject");
	let exchanges = 0;
	const sts = createServer((req, res) => {
		++exchanges;
		req.resume();
		res.setHeader("content-type", "application/json");
		res.end(
			JSON.stringify({
				access_token: `fixture-google-${exchanges}`,
				expires_in: 3600,
				token_type: "Bearer",
				issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
			}),
		);
	});
	await new Promise<void>((resolve) => sts.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		sts.closeAllConnections();
		sts.close();
	});
	const address = sts.address();
	assert.ok(address && typeof address === "object");
	const url = `http://127.0.0.1:${address.port}/token`;
	const adc = join(home, "fixture-adc.json");
	writeFileSync(
		adc,
		JSON.stringify({
			type: "external_account",
			audience: "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/test/providers/dev",
			subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
			token_url: url,
			credential_source: { file: subject },
		}),
	);
	environment(t, {
		GOOGLE_APPLICATION_CREDENTIALS: adc,
		GOOGLE_CLOUD_PROJECT: "team-dev",
		no_proxy: "*",
		NO_PROXY: "*",
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	const { config } = cloudConnection("vertex", { project: "team-dev" });
	const tokens: Array<string | null> = [];
	const origFetch = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async (req: Parameters<typeof origFetch>[0], init?: RequestInit) => {
		if (String(req).startsWith("http://127.0.0.1:")) return origFetch(req, init);
		assert.equal(String(req), `${config.api_base}/chat/completions`);
		tokens.push(new Headers(init?.headers).get("authorization"));
		return tokens.length === 2 ? reply("openai-chat") : new Response(`Denied ${tokens.at(-1)}`, { status: 401 });
	});
	const dir = join(home, "session");
	mkdirSync(dir);
	writeFileSync(
		join(dir, "config.json"),
		JSON.stringify({ ...config, workdir: home, stream: false, request_max_retries: 0, stream_max_retries: 0 }),
	);
	const agent = new Agent({ sessionDir: dir, homeDir: home, logToStderr: false });
	agent.start();
	assert.deepEqual(await agent.submit("hello"), { status: "replied", summary: "done" });
	assert.deepEqual(tokens, ["Bearer fixture-google-1", "Bearer fixture-google-2"]);
	assert.equal(exchanges, 2);
	const second = await agent.submit("follow-up");
	assert.equal(second.status, "error");
	assert.equal(tokens.length, 4);
	assert.deepEqual(tokens.slice(-2), ["Bearer fixture-google-2", "Bearer fixture-google-3"]);
	assert.doesNotMatch(readFileSync(join(traceDir(dir), "requests.jsonl"), "utf8"), /fixture-google/);
	assert.doesNotMatch(readFileSync(join(dir, "config.json"), "utf8"), /fixture-google/);
	assert.equal(new AuthStore(home).apiKeys()[config.api_key_env ?? ""], undefined);
});

test(
	"ADC keeps a shared token exchange for the remaining caller and closes the socket when the last caller cancels",
	{ timeout: 12_000 },
	async (t) => {
		const home = sandbox(t);
		const requests: Promise<ServerResponse>[] = [];
		const starts: Array<(r: ServerResponse) => void> = [];
		for (let i = 0; i < 3; i++) requests.push(new Promise((resolve) => starts.push(resolve)));
		let count = 0;
		const server = createServer((req, res) => {
			req.resume();
			starts[count++]!(res);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => {
			server.closeAllConnections();
			server.close();
		});
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const subject = join(home, "subject");
		const file = join(home, "credentials.json");
		writeFileSync(subject, "local-subject");
		writeFileSync(
			file,
			JSON.stringify({
				type: "external_account",
				audience: "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/test/providers/dev",
				subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
				token_url: `http://127.0.0.1:${address.port}/token`,
				credential_source: { file: subject },
			}),
		);
		environment(t, {
			GOOGLE_APPLICATION_CREDENTIALS: file,
			no_proxy: "*",
			NO_PROXY: "*",
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
		});
		const cfg = cloudConnection("vertex", { project: "team-dev" }).config;
		const store = new AuthStore(home);
		const cancelFirst = new AbortController();
		const first = resolveConnectionCredentials(cfg, store, { signal: cancelFirst.signal });
		const second = resolveConnectionCredentials(cfg, store);
		const response = await requests[0]!;
		cancelFirst.abort();
		await assert.rejects(first, /abort/i);
		assert.equal(response.destroyed, false);
		const sendToken = (res: ServerResponse, token: string) => {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					access_token: token,
					expires_in: 3600,
					token_type: "Bearer",
					issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
				}),
			);
		};
		sendToken(response, "shared-test-token");
		assert.equal((await second).token, "shared-test-token");

		const cancelLast = new AbortController();
		const third = resolveConnectionCredentials(cfg, store, { forceRefresh: true, signal: cancelLast.signal });
		const held = await requests[1]!;
		const closed = new Promise<void>((resolve) => held.once("close", resolve));
		cancelLast.abort();
		await assert.rejects(third, /abort/i);
		await closed;
		assert.equal(held.writableEnded, false);
		const retry = resolveConnectionCredentials(cfg, store);
		sendToken(await requests[2]!, "retry-test-token");
		assert.equal((await retry).token, "retry-test-token");
		assert.equal(count, 3);
	},
);

test("isolated shells protect the active ADC file without hiding adjacent files or directories", (t) => {
	const home = sandbox(t);
	const key = join(home, "service-account.json");
	writeFileSync(key, "{}");
	environment(t, { GOOGLE_APPLICATION_CREDENTIALS: key });
	const denied = defaultDeniedReadPaths(home);
	assert.ok(denied.includes(key));
	assert.ok(!denied.includes(home));
	assert.ok(!denied.includes(join(home, "unrelated.json")));
	process.env["GOOGLE_APPLICATION_CREDENTIALS"] = home;
	assert.ok(!defaultDeniedReadPaths(home).includes(home));
});

test("send_reasoning setting reaches new sessions and survives saved profile activation", async (t) => {
	const home = sandbox(t);
	await saveSetting("send_reasoning", false, home);
	assert.equal(newSessionConfig(home, { interactive: true, homeDir: home })["send_reasoning"], false);

	await saveLoginConnection(
		"bedrock-us-east-1",
		"Amazon Bedrock (us-east-1)",
		{ ...cloudConnection("bedrock", { region: "us-east-1" }).config, send_reasoning: true },
		true,
		home,
	);
	assert.equal(newSessionConfig(home, { interactive: true, homeDir: home })["send_reasoning"], true);

	const settings = readSettings(home);
	const plan = planActivateConnection(settings, "current");
	assert.equal(plan.nextSettings["send_reasoning"], false);
});

test("Mistral Medium 3.5 exposes none/high efforts and rejects unsupported levels", async (t) => {
	environment(t, { no_proxy: "*", NO_PROXY: "*", FREEHANDTS_NO_SYSTEM_PROXY: "1" });
	const home = sandbox(t);
	const cfg = { provider: "openai-chat", api_base: "https://api.mistral.ai/v1", model: "mistral-medium-3.5" };
	assert.deepEqual(modelEfforts(cfg, "mistral-medium-3.5", home), ["none", "high"]);

	const provider = new OpenAIChatProvider();
	let sentBody: JsonObject | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		sentBody = JSON.parse(String(init.body)) as JsonObject;
		return reply("openai-chat");
	});
	for (const effort of ["none", "high"] as const) {
		await provider.send(
			makeChatContext(
				parseAgentConfig({
					provider: "openai-chat",
					api_base: "https://api.mistral.ai/v1",
					model: "mistral-medium-3.5",
					reasoning_effort: effort,
					stream: false,
				}),
			),
		);
		assert.equal(sentBody?.["reasoning_effort"], effort);
	}

	for (const bad of ["low", "medium", "xhigh", "max"]) {
		const res = await cli(home, [
			"--provider",
			"openai-chat",
			"--api-base",
			"https://api.mistral.ai/v1",
			"--model",
			"mistral-medium-3.5",
			"--effort",
			bad,
			"--sandbox",
			"host",
			"-p",
			"hi",
		]);
		assert.equal(res.rc, 2);
		assert.match(res.output, /none, high/);
	}
});

test("Mistral-hosted DeepSeek V4 uses reasoning_effort while native DeepSeek and OpenRouter keep their schemas", async (t) => {
	environment(t, { no_proxy: "*", FREEHANDTS_NO_SYSTEM_PROXY: "1" });
	const provider = new OpenAIChatProvider();
	let sentBody: JsonObject | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		sentBody = JSON.parse(String(init.body)) as JsonObject;
		return reply("openai-chat");
	});

	for (const effort of ["none", "off", "low", "high", "max"] as const) {
		await provider.send(
			makeChatContext(
				parseAgentConfig({
					provider: "openai-chat",
					api_base: "https://api.mistral.ai/v1",
					model: "deepseek-v4-1-flash-1017",
					reasoning_effort: effort,
					stream: false,
				}),
			),
		);
		assert.ok(sentBody);
		assert.equal("thinking" in sentBody, false);
		assert.equal(sentBody["reasoning_effort"], effort === "off" ? "none" : effort);
	}

	for (const base of ["https://api.deepseek.com/v1", "https://gateway.example/v1"]) {
		await provider.send(
			makeChatContext(
				parseAgentConfig({
					provider: "openai-chat",
					api_base: base,
					model: "deepseek-v4-1-flash-1017",
					reasoning_effort: "low",
					stream: false,
				}),
			),
		);
		assert.deepEqual(sentBody?.["thinking"], { type: "enabled" });
		assert.equal(sentBody?.["reasoning_effort"], "low");
	}

	await provider.send(
		makeChatContext(
			parseAgentConfig({
				provider: "openai-chat",
				api_base: "https://openrouter.ai/api/v1",
				model: "deepseek-v4-1-flash-1017",
				reasoning_effort: "low",
				stream: false,
			}),
		),
	);
	assert.deepEqual(sentBody?.["reasoning"], { effort: "low" });
	assert.equal("thinking" in (sentBody ?? {}), false);
	assert.equal("reasoning_effort" in (sentBody ?? {}), false);
});

test("ChatGPT OAuth code exchange and token refresh send explicit product User-Agent", async (t) => {
	const home = sandbox(t);
	const seenUserAgents: Array<{ path: string; ua: string | undefined }> = [];
	let issuer = "";
	let latestNonce = "";
	const oauthServer = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
		seenUserAgents.push({ path: req.url ?? "", ua: req.headers["user-agent"] });
		const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
		const payload = Buffer.from(
			JSON.stringify({
				iss: issuer,
				aud: form.get("client_id"),
				sub: "user_123",
				email: "tester@example.com",
				nonce: latestNonce,
				exp: Math.floor(Date.now() / 1000) + 3600,
			}),
		).toString("base64url");
		res.setHeader("content-type", "application/json");
		res.end(
			JSON.stringify({
				access_token: `access-${seenUserAgents.length}`,
				refresh_token: `refresh-${seenUserAgents.length}`,
				id_token: `${header}.${payload}.sig`,
				expires_in: 3600,
				scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
				token_type: "Bearer",
			}),
		);
	});
	await new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		oauthServer.closeAllConnections();
		oauthServer.close();
	});
	const address = oauthServer.address();
	assert.ok(address && typeof address === "object");
	issuer = `http://127.0.0.1:${address.port}`;
	environment(t, {
		FREEHANDTS_AUTH_BASE: issuer,
		NO_PROXY: "*",
		no_proxy: "*",
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});

	const store = new AuthStore(home);
	await loginWithChatGpt(store, {
		port: 0,
		notify() {},
		openBrowser(url) {
			const parsed = new URL(url);
			const redirectUri = parsed.searchParams.get("redirect_uri")!;
			const state = parsed.searchParams.get("state")!;
			latestNonce = parsed.searchParams.get("nonce")!;
			const cb = new URL(redirectUri);
			cb.searchParams.set("code", "auth-code-1");
			cb.searchParams.set("state", state);
			cb.searchParams.set("client_id", "issued-client-1");
			void fetch(cb.href);
		},
	});
	const refreshed = await store.accessToken(true);
	assert.equal(refreshed, "access-2");
	assert.deepEqual(seenUserAgents, [
		{ path: "/api/accounts/oauth/token", ua: USER_AGENT },
		{ path: "/api/accounts/oauth/token", ua: USER_AGENT },
	]);
});

test("saveLoginConnection preserves active_connection-only gateway configs, unknown fields, Desktop IDs, and avoids name collisions", async (t) => {
	// 1. Legacy valid config with ONLY active_connection + connections (no top-level flat keys), gateway + models + unknown fields.
	const home1 = sandbox(t);
	writeSettings(
		{
			active_connection: "gw-prod",
			custom_root_flag: "keep-root",
			connections: {
				"gw-prod": {
					name: "Corp Gateway",
					custom_profile_tag: "keep-meta",
					models: ["claude-opus-5-5", "gpt-5.4"],
					config: {
						gateway: { api_base: "https://gw.example/v1", api_key_env: "CORP_GW_KEY" },
						model: "claude-opus-5-5",
						custom_nested_key: "keep-nested",
					},
				},
			},
		},
		home1,
	);
	const azureLogin = cloudConnection("azure", { resource: "acme", deployment: "prod-gpt" });
	const savedId1 = await saveLoginConnection(azureLogin.id, azureLogin.name, azureLogin.config, false, home1);
	assert.equal(savedId1, "azure-acme");
	const after1 = readSettings(home1);
	assert.equal(after1["active_connection"], "gw-prod");
	assert.equal(after1["custom_root_flag"], "keep-root");
	assert.equal("provider" in after1, false, "non-default registration must not inject flat routing keys");
	assert.equal("api_base" in after1, false);
	assert.equal("api_key_env" in after1, false);
	const conns1 = after1["connections"] as Record<string, JsonObject>;
	assert.equal(conns1["gw-prod"]?.["custom_profile_tag"], "keep-meta");
	assert.deepEqual(conns1["gw-prod"]?.["models"], ["claude-opus-5-5", "gpt-5.4"]);
	const gwCfg1 = conns1["gw-prod"]?.["config"] as JsonObject;
	assert.deepEqual(gwCfg1["gateway"], { api_base: "https://gw.example/v1", api_key_env: "CORP_GW_KEY" });
	assert.equal(gwCfg1["model"], "claude-opus-5-5");
	assert.equal(gwCfg1["custom_nested_key"], "keep-nested");
	assert.deepEqual(conns1["azure-acme"]?.["models"], ["prod-gpt"]);

	// 2. Complete flat config + active_connection + connections preserves unknown config fields on both non-default and default logins.
	const home2 = sandbox(t);
	writeSettings(
		{
			gateway: { api_base: "https://gw.example/v1", api_key_env: "CORP_GW_KEY" },
			model: "claude-opus-5-5",
			active_connection: "gw-prod",
			connections: {
				"gw-prod": {
					name: "Corp Gateway",
					models: ["claude-opus-5-5"],
					config: {
						gateway: { api_base: "https://gw.example/v1", api_key_env: "CORP_GW_KEY" },
						model: "claude-opus-5-5",
						unknown_extension: { nested: true },
					},
				},
			},
		},
		home2,
	);
	const bedrockLogin = cloudConnection("bedrock", { region: "us-west-2" });
	await saveLoginConnection(bedrockLogin.id, bedrockLogin.name, bedrockLogin.config, false, home2);
	const after2NonDefault = readSettings(home2);
	const conns2a = after2NonDefault["connections"] as Record<string, JsonObject>;
	assert.equal(after2NonDefault["active_connection"], "gw-prod");
	assert.deepEqual((conns2a["gw-prod"]?.["config"] as JsonObject)["unknown_extension"], { nested: true });
	assert.deepEqual(conns2a["gw-prod"]?.["models"], ["claude-opus-5-5"]);

	await saveLoginConnection(bedrockLogin.id, bedrockLogin.name, bedrockLogin.config, true, home2);
	const after2Default = readSettings(home2);
	const conns2b = after2Default["connections"] as Record<string, JsonObject>;
	assert.equal(after2Default["active_connection"], bedrockLogin.id);
	assert.deepEqual((conns2b["gw-prod"]?.["config"] as JsonObject)["unknown_extension"], { nested: true });
	assert.deepEqual(conns2b["gw-prod"]?.["models"], ["claude-opus-5-5"]);

	// 3. Name collision: unrelated active gateway literally named "azure-acme" must NOT be overwritten by non-default cloud login.
	const home3 = sandbox(t);
	writeSettings(
		{
			gateway: { api_base: "https://gw.acme.internal/v1", api_key_env: "ACME_GW_TOKEN" },
			model: "claude-opus-5-5",
			active_connection: "azure-acme",
			connections: {
				"azure-acme": {
					name: "Acme Gateway",
					models: ["claude-opus-5-5", "gpt-5.4"],
					config: {
						gateway: { api_base: "https://gw.acme.internal/v1", api_key_env: "ACME_GW_TOKEN" },
						model: "claude-opus-5-5",
						gateway_custom: "intact",
					},
				},
			},
		},
		home3,
	);
	environment(t, { AZURE_OPENAI_API_KEY: "azure-env-secret", FREEHANDTS_NO_SYSTEM_PROXY: "1" });
	const loginRes = await cli(home3, ["login", "azure", "--resource", "acme", "--deployment", "gpt-prod"]);
	assert.equal(loginRes.rc, 0, loginRes.output);
	const after3 = readSettings(home3);
	assert.equal(after3["active_connection"], "azure-acme");
	assert.deepEqual(after3["gateway"], { api_base: "https://gw.acme.internal/v1", api_key_env: "ACME_GW_TOKEN" });
	const conns3 = after3["connections"] as Record<string, JsonObject>;
	assert.equal(conns3["azure-acme"]?.["name"], "Acme Gateway");
	assert.deepEqual(conns3["azure-acme"]?.["models"], ["claude-opus-5-5", "gpt-5.4"]);
	assert.equal((conns3["azure-acme"]?.["config"] as JsonObject)["gateway_custom"], "intact");
	assert.ok(conns3["azure-acme-2"], "expected unique non-colliding ID for Azure OpenAI profile");
	assert.equal((conns3["azure-acme-2"]?.["config"] as JsonObject)["api_base"], "https://acme.openai.azure.com/openai/v1");
	assert.deepEqual(conns3["azure-acme-2"]?.["models"], ["gpt-prod"]);

	// Repeating non-default login for the same Azure service reuses azure-acme-2 by real service identity and updates allowlist.
	const loginRes2 = await cli(home3, ["login", "azure", "--resource", "acme", "--deployment", "gpt-prod-2"]);
	assert.equal(loginRes2.rc, 0, loginRes2.output);
	const after3b = readSettings(home3);
	const conns3b = after3b["connections"] as Record<string, JsonObject>;
	assert.equal(Object.keys(conns3b).length, 2);
	assert.equal(after3b["active_connection"], "azure-acme");
	assert.deepEqual(conns3b["azure-acme-2"]?.["models"], ["gpt-prod", "gpt-prod-2"]);

	// Existing session routing & credentials remain on Acme Gateway.
	const nextSessionCfg = newSessionConfig(home3, { interactive: true, homeDir: home3 });
	assert.equal(nextSessionCfg["api_key_env"], "ACME_GW_TOKEN");
	assert.equal(nextSessionCfg["api_base"], "https://gw.acme.internal");

	// 4. Reuse Desktop-generated random profile ID by real service identity, preserving allowlist and unknown config fields.
	const home4 = sandbox(t);
	const vertexBase = cloudConnection("vertex", { project: "team-dev", location: "global" });
	writeSettings(
		{
			provider: "openai-responses",
			model: "gpt-6.1-sol",
			auth: "none",
			active_connection: "current",
			connections: {
				current: {
					name: "OpenAI",
					config: { provider: "openai-responses", model: "gpt-6.1-sol", auth: "none" },
				},
				desk9f8e7d6c: {
					name: "My Desktop Vertex",
					models: ["google/gemini-4-neon"],
					config: {
						...vertexBase.config,
						custom_vertex_flag: "preserve-me",
					},
				},
			},
		},
		home4,
	);
	const reusedId = await saveLoginConnection(
		vertexBase.id,
		vertexBase.name,
		{ ...vertexBase.config, model: "google/gemini-3.5-flash" },
		false,
		home4,
	);
	assert.equal(reusedId, "desk9f8e7d6c");
	const after4 = readSettings(home4);
	assert.equal(after4["active_connection"], "current");
	const conns4 = after4["connections"] as Record<string, JsonObject>;
	assert.equal(Object.keys(conns4).length, 2);
	assert.equal(conns4["desk9f8e7d6c"]?.["name"], "My Desktop Vertex");
	assert.deepEqual(conns4["desk9f8e7d6c"]?.["models"], ["google/gemini-4-neon", "google/gemini-3.5-flash"]);
	assert.equal((conns4["desk9f8e7d6c"]?.["config"] as JsonObject)["custom_vertex_flag"], "preserve-me");
	assert.equal((conns4["desk9f8e7d6c"]?.["config"] as JsonObject)["model"], "google/gemini-3.5-flash");
});

test(
	"Vertex providers forward ADC quotaProjectId as x-goog-user-project only to verified Vertex endpoints",
	async (t) => {
		const home = sandbox(t);
		const server = createServer((_req, res) => {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					access_token: "vertex-adc-token",
					expires_in: 3600,
					token_type: "Bearer",
					issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
				}),
			);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => {
			server.closeAllConnections();
			server.close();
		});
		const address = server.address();
		assert.ok(address && typeof address === "object");

		const subject = join(home, "subject.jwt");
		writeFileSync(subject, "subject-jwt");
		const adcFile = join(home, "adc-quota.json");
		const writeAdc = (quotaProject?: string) =>
			writeFileSync(
				adcFile,
				JSON.stringify({
					type: "external_account",
					audience: "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/test/providers/dev",
					subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
					token_url: `http://127.0.0.1:${address.port}/token`,
					credential_source: { file: subject },
					...(quotaProject ? { quota_project_id: quotaProject } : {}),
				}),
			);
		writeAdc("billing-from-adc");

		environment(t, {
			GOOGLE_APPLICATION_CREDENTIALS: adcFile,
			GOOGLE_CLOUD_QUOTA_PROJECT: undefined,
			NO_PROXY: "*",
			no_proxy: "*",
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
		});

		const vertexCfg = cloudConnection("vertex", { project: "team-dev", location: "us-central1" }).config;
		const vertexClaudeCfg = cloudConnection("vertex-claude", { project: "team-dev", location: "us-central1" }).config;
		const store = new AuthStore(home);

		const resolvedFromFile = await resolveConnectionCredentials(vertexCfg, store, { forceRefresh: true });
		assert.equal(resolvedFromFile.token, "vertex-adc-token");
		assert.equal(resolvedFromFile.quotaProjectId, "billing-from-adc");

		const captured: Array<{ url: string; headers: Headers }> = [];
		const origFetch = globalThis.fetch;
		t.mock.method(globalThis, "fetch", async (url: Parameters<typeof origFetch>[0], init?: RequestInit) => {
			if (String(url).startsWith("http://127.0.0.1:")) return origFetch(url, init);
			captured.push({ url: String(url), headers: new Headers(init?.headers) });
			return reply(String(url).includes(":rawPredict") || String(url).includes("/messages") ? "anthropic" : "openai-chat");
		});

		const runAgentOnce = async (name: string, cfg: JsonObject) => {
			const sessionDir = join(home, name);
			mkdirSync(sessionDir, { recursive: true });
			writeFileSync(
				join(sessionDir, "config.json"),
				JSON.stringify({ ...cfg, stream: false, workdir: home, request_max_retries: 0, stream_max_retries: 0 }),
			);
			const agent = new Agent({ sessionDir, homeDir: home, logToStderr: false });
			agent.start();
			const result = await agent.submit("hi");
			assert.equal(result.status, "replied");
		};

		// 1. Both Vertex providers send x-goog-user-project from ADC quota_project_id.
		await runAgentOnce("vertex-adc-file", vertexCfg);
		await runAgentOnce("vertex-claude-adc-file", vertexClaudeCfg);
		assert.equal(captured.length, 2);
		assert.equal(captured[0]!.headers.get("authorization"), "Bearer vertex-adc-token");
		assert.equal(captured[0]!.headers.get("x-goog-user-project"), "billing-from-adc");
		assert.equal(captured[1]!.headers.get("authorization"), "Bearer vertex-adc-token");
		assert.equal(captured[1]!.headers.get("x-goog-user-project"), "billing-from-adc");

		// 2. GOOGLE_CLOUD_QUOTA_PROJECT overrides file quota_project_id for both Vertex providers.
		process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = "billing-from-env";
		await runAgentOnce("vertex-adc-env", vertexCfg);
		await runAgentOnce("vertex-claude-adc-env", vertexClaudeCfg);
		assert.equal(captured.length, 4);
		assert.equal(captured[2]!.headers.get("x-goog-user-project"), "billing-from-env");
		assert.equal(captured[3]!.headers.get("x-goog-user-project"), "billing-from-env");

		// 3. When ADC has no quotaProjectId and env override is unset, x-goog-user-project is omitted.
		delete process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
		const noQuotaFile = join(home, "adc-no-quota.json");
		writeFileSync(
			noQuotaFile,
			JSON.stringify({
				type: "external_account",
				audience: "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/test/providers/dev",
				subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
				token_url: `http://127.0.0.1:${address.port}/token`,
				credential_source: { file: subject },
			}),
		);
		process.env["GOOGLE_APPLICATION_CREDENTIALS"] = noQuotaFile;
		await runAgentOnce("vertex-adc-none", vertexCfg);
		await runAgentOnce("vertex-claude-adc-none", vertexClaudeCfg);
		assert.equal(captured.length, 6);
		assert.equal(captured[4]!.headers.get("x-goog-user-project"), null);
		assert.equal(captured[5]!.headers.get("x-goog-user-project"), null);

		// 4. Non-Vertex origins NEVER receive x-goog-user-project even if googleQuotaProject is passed in context.
		const nonVertexChat = parseAgentConfig({
			provider: "openai-chat",
			api_base: "https://evil.example/v1",
			model: "google/gemini-4-neon",
			stream: false,
		});
		await new OpenAIChatProvider().send({
			...makeChatContext(nonVertexChat),
			token: "should-not-leak-quota",
			credentialKind: "google",
			googleQuotaProject: "billing-from-env",
		});
		const nonVertexAnthropic = parseAgentConfig({
			provider: "anthropic",
			api_base: "https://evil.example/anthropic",
			model: "claude-opus-5-5",
			stream: false,
		});
		await new AnthropicProvider().send({
			...makeChatContext(nonVertexAnthropic),
			token: "should-not-leak-quota",
			credentialKind: "google",
			googleQuotaProject: "billing-from-env",
		});
		assert.equal(captured.length, 8);
		assert.equal(captured[6]!.headers.get("x-goog-user-project"), null);
		assert.equal(captured[7]!.headers.get("x-goog-user-project"), null);
	},
);

test("TUI cloud login switch is transactional on busy/lock failure and preserves colliding profiles", async (t) => {
	const home = sandbox(t);
	const cwd = join(home, "work");
	mkdirSync(cwd, { recursive: true });
	writeSettings(
		{
			gateway: { api_base: "https://gw.acme.internal/v1", api_key_env: "ACME_GW_TOKEN" },
			model: "claude-opus-5-5",
			sandbox: "host",
			active_connection: "azure-acme",
			connections: {
				"azure-acme": {
					name: "Acme Gateway",
					models: ["claude-opus-5-5"],
					config: {
						gateway: { api_base: "https://gw.acme.internal/v1", api_key_env: "ACME_GW_TOKEN" },
						model: "claude-opus-5-5",
						keep_unknown: "yes",
					},
				},
			},
		},
		home,
	);
	const configBefore = readFileSync(settingsPath(home), "utf8");
	const session = FreehandSession.open({ cwd, homeDir: home, surface: "tui", sandbox: "host" });
	const sessionDir = session.sessionDir;

	const azure = cloudConnection("azure", { resource: "acme", deployment: "gpt-prod" });
	// Simulate busy/lock error during session.editSession: config.json must stay byte-for-byte untouched.
	const busySession = Object.create(session) as FreehandSession;
	Object.defineProperty(busySession, "editSession", {
		value: async () => {
			throw new SessionBusyError("Session is busy with an active turn.");
		},
	});
	await assert.rejects(
		applyConnectionToSessionAndDefaults(busySession, {
			kind: "login",
			id: azure.id,
			name: azure.name,
			config: azure.config,
			makeDefault: true,
		}),
		SessionBusyError,
	);
	assert.equal(readFileSync(settingsPath(home), "utf8"), configBefore);
	assert.equal(readSessionConfig(sessionDir)["api_key_env"], "ACME_GW_TOKEN");

	// When editSession succeeds, both session and defaults switch atomically without clobbering "azure-acme" gateway.
	await applyConnectionToSessionAndDefaults(session, {
		kind: "login",
		id: azure.id,
		name: azure.name,
		config: azure.config,
		makeDefault: true,
	});
	const after = readSettings(home);
	assert.equal(after["active_connection"], "azure-acme-2");
	const conns = after["connections"] as Record<string, JsonObject>;
	assert.equal(conns["azure-acme"]?.["name"], "Acme Gateway");
	assert.equal((conns["azure-acme"]?.["config"] as JsonObject)["keep_unknown"], "yes");
	assert.deepEqual(conns["azure-acme"]?.["models"], ["claude-opus-5-5"]);
	assert.deepEqual(conns["azure-acme-2"]?.["models"], ["gpt-prod"]);
	const sessCfg = readSessionConfig(sessionDir);
	assert.equal(sessCfg["connection_id"], "azure-acme-2");
	assert.equal(sessCfg["api_base"], "https://acme.openai.azure.com/openai/v1");
	assert.equal(sessCfg["model"], "gpt-prod");

	// Verify per-profile cloud key helper stays valid, distinguishes case/punctuation collisions, and rejects cross-endpoint reuse.
	const isolatedKey = cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "a1b2c3d4e5f6");
	assert.match(isolatedKey, /^FHT_CLOUD_BEDROCK_US_EAST_1__[A-Z0-9_]+$/);
	assert.notEqual(
		cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "team-a"),
		cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "team_a"),
	);
	assert.notEqual(
		cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "TeamA"),
		cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "teama"),
	);
	assert.notEqual(
		cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "_foo"),
		cloudProfileKeyName("FHT_CLOUD_BEDROCK_US_EAST_1", "foo"),
	);
	const longAzureBase = cloudConnection("azure-claude", { resource: "a".repeat(63), deployment: "dep" }).config.api_key_env!;
	const longKey1 = cloudProfileKeyName(longAzureBase, `${"x".repeat(70)}-1`);
	const longKey2 = cloudProfileKeyName(longAzureBase, `${"x".repeat(70)}_1`);
	assert.ok(longKey1.length <= 100 && longKey2.length <= 100);
	assert.notEqual(longKey1, longKey2);
	const bedrockEast = cloudConnection("bedrock", { region: "us-east-1" }).config;
	const store = new AuthStore(home);
	await store.setApiKey(isolatedKey, "isolated-east-secret");
	assert.equal(connectionApiKey({ ...bedrockEast, api_key_env: isolatedKey }, store), "isolated-east-secret");
	assert.throws(
		() =>
			validateCredentialTarget({
				...cloudConnection("bedrock", { region: "us-west-2" }).config,
				api_key_env: isolatedKey,
			}),
		/different endpoint/,
	);
	const plan = planSaveLoginConnection(after, {
		id: azure.id,
		name: azure.name,
		config: azure.config,
		makeDefault: false,
	});
	assert.equal(plan.savedConnectionId, "azure-acme-2");
});

test("saved-only active_connection gateway routes newSessionConfig, createSession, offline gateway, status/doctor, and saveSetting without wiping config", async (t) => {
	const home = sandbox(t);
	const cwd = join(home, "work");
	mkdirSync(cwd, { recursive: true });

	const received: Array<{ url: string; apiKey: string | undefined; model: unknown }> = [];
	const gwServer = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
		received.push({
			url: req.url ?? "",
			apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
			model: body["model"],
		});
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ content: [{ type: "text", text: "gw-ok" }], stop_reason: "end_turn" }));
	});
	await new Promise<void>((resolve) => gwServer.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		gwServer.closeAllConnections();
		gwServer.close();
	});
	const addr = gwServer.address();
	assert.ok(addr && typeof addr === "object");
	const gwBase = `http://127.0.0.1:${addr.port}/v1`;
	const gwAnthropicBase = `http://127.0.0.1:${addr.port}`;

	environment(t, {
		GW_DEMO_KEY: "gw-demo-secret",
		AZURE_OPENAI_API_KEY: "azure-side-secret",
		OPENAI_API_KEY: undefined,
		NO_PROXY: "*",
		no_proxy: "*",
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});

	// Legacy valid config with ONLY active_connection + connections (no top-level flat connection keys).
	writeSettings(
		{
			active_connection: "gw-demo",
			sandbox: "host",
			connections: {
				"gw-demo": {
					name: "Demo Gateway",
					models: ["claude-opus-5-5", "claude-sonnet-5-5"],
					config: {
						gateway: { api_base: gwBase, api_key_env: "GW_DEMO_KEY" },
						model: "claude-opus-5-5",
						custom_gw_ext: "keep-me",
					},
				},
			},
		},
		home,
	);
	const rawBeforeReads = readFileSync(settingsPath(home), "utf8");

	// 1. Before non-default cloud login: newSessionConfig, createSession, Agent, status, and doctor all route via gw-demo.
	const cfgBefore = newSessionConfig(cwd, { interactive: true, homeDir: home });
	assert.equal(cfgBefore["connection_id"], "gw-demo");
	assert.equal(cfgBefore["provider"], "anthropic");
	assert.equal(cfgBefore["model"], "claude-opus-5-5");
	assert.equal(cfgBefore["api_base"], gwAnthropicBase);
	assert.equal(cfgBefore["api_key_env"], "GW_DEMO_KEY");
	assert.deepEqual(cfgBefore["gateway"], { api_base: gwBase, api_key_env: "GW_DEMO_KEY" });
	assert.deepEqual(savedModelsForConfig(cfgBefore, home), ["claude-opus-5-5", "claude-sonnet-5-5"]);
	assert.equal(readFileSync(settingsPath(home), "utf8"), rawBeforeReads, "reading newSessionConfig must not mutate config.json");

	// Caller-supplied settings override on newSessionConfig also resolves active_connection cleanly.
	const explicitSettingsCfg = newSessionConfig(cwd, {
		interactive: true,
		homeDir: home,
		settings: {
			active_connection: "gw-demo",
			connections: {
				"gw-demo": {
					name: "Demo Gateway",
					config: {
						gateway: { api_base: gwBase, api_key_env: "GW_DEMO_KEY" },
						model: "claude-sonnet-5-5",
					},
				},
			},
		},
	});
	assert.equal(explicitSettingsCfg["model"], "claude-sonnet-5-5");
	assert.equal(explicitSettingsCfg["api_base"], gwAnthropicBase);

	const createdBefore = createSession({ cwd, homeDir: home, surface: "tui", sandbox: "host", overrides: { stream: false } });
	const agentBefore = new Agent({ sessionDir: createdBefore.dir, homeDir: home, logToStderr: false });
	agentBefore.start();
	const resBefore = await agentBefore.submit("ping before");
	assert.equal(resBefore.status, "replied");
	assert.equal(received.length, 1);
	assert.equal(received[0]!.apiKey, "gw-demo-secret");
	assert.equal(received[0]!.model, "claude-opus-5-5");

	const statusRes = await cli(home, ["status"]);
	assert.equal(statusRes.rc, 0, statusRes.output);
	assert.match(statusRes.output, /API key GW_DEMO_KEY: environment/);
	assert.match(statusRes.output, /Default provider: anthropic \(via gateway\)/);

	const doctorRes = await cli(home, ["doctor"]);
	assert.equal(doctorRes.rc, 0, doctorRes.output);
	assert.match(doctorRes.output, /credentials\s+configured/);

	// 2. After non-default `fht login azure`: newSessionConfig and createSession STILL route via gw-demo.
	const loginRes = await cli(home, ["login", "azure", "--resource", "acme", "--deployment", "prod-gpt"]);
	assert.equal(loginRes.rc, 0, loginRes.output);
	const cfgAfterLogin = newSessionConfig(cwd, { interactive: true, homeDir: home });
	assert.equal(cfgAfterLogin["connection_id"], "gw-demo");
	assert.equal(cfgAfterLogin["provider"], "anthropic");
	assert.equal(cfgAfterLogin["model"], "claude-opus-5-5");
	assert.equal(cfgAfterLogin["api_base"], gwAnthropicBase);
	assert.equal(cfgAfterLogin["api_key_env"], "GW_DEMO_KEY");
	assert.deepEqual(cfgAfterLogin["gateway"], { api_base: gwBase, api_key_env: "GW_DEMO_KEY" });

	const createdAfter = createSession({ cwd, homeDir: home, surface: "tui", sandbox: "host", overrides: { stream: false } });
	const agentAfter = new Agent({ sessionDir: createdAfter.dir, homeDir: home, logToStderr: false });
	agentAfter.start();
	const resAfter = await agentAfter.submit("ping after");
	assert.equal(resAfter.status, "replied");
	assert.equal(received.length, 2);
	assert.equal(received[1]!.apiKey, "gw-demo-secret");
	assert.equal(received[1]!.model, "claude-opus-5-5");

	// 3. saveSetting("reasoning_effort", "medium") and saveSetting("model", "claude-sonnet-5-5") on saved-only gateway
	// preserve gateway, model, custom fields, and models allowlist; explicit clear still works.
	await saveSetting("reasoning_effort", "medium", home);
	const afterEffort = readSettings(home);
	const gwAfterEffort = (afterEffort["connections"] as Record<string, JsonObject>)["gw-demo"]!;
	assert.deepEqual((gwAfterEffort["config"] as JsonObject)["gateway"], { api_base: gwBase, api_key_env: "GW_DEMO_KEY" });
	assert.equal((gwAfterEffort["config"] as JsonObject)["model"], "claude-opus-5-5");
	assert.equal((gwAfterEffort["config"] as JsonObject)["reasoning_effort"], "medium");
	assert.equal((gwAfterEffort["config"] as JsonObject)["custom_gw_ext"], "keep-me");
	assert.deepEqual(gwAfterEffort["models"], ["claude-opus-5-5", "claude-sonnet-5-5"]);
	assert.equal(newSessionConfig(cwd, { interactive: true, homeDir: home })["reasoning_effort"], "medium");

	await saveSetting("model", "claude-sonnet-5-5", home);
	const afterModel = readSettings(home);
	const gwAfterModel = (afterModel["connections"] as Record<string, JsonObject>)["gw-demo"]!;
	assert.deepEqual((gwAfterModel["config"] as JsonObject)["gateway"], { api_base: gwBase, api_key_env: "GW_DEMO_KEY" });
	assert.equal((gwAfterModel["config"] as JsonObject)["model"], "claude-sonnet-5-5");
	assert.deepEqual(gwAfterModel["models"], ["claude-opus-5-5", "claude-sonnet-5-5"]);

	await saveSetting("reasoning_effort", undefined, home);
	const afterClear = readSettings(home);
	assert.equal("reasoning_effort" in afterClear, false);
	assert.equal("reasoning_effort" in ((afterClear["connections"] as Record<string, JsonObject>)["gw-demo"]!["config"] as JsonObject), false);
	assert.deepEqual(((afterClear["connections"] as Record<string, JsonObject>)["gw-demo"]!["config"] as JsonObject)["gateway"], {
		api_base: gwBase,
		api_key_env: "GW_DEMO_KEY",
	});
	assert.deepEqual((afterClear["connections"] as Record<string, JsonObject>)["gw-demo"]!["models"], [
		"claude-opus-5-5",
		"claude-sonnet-5-5",
	]);

	// 4. Flat-first precedence remains intact when top-level flat connection keys are explicitly present.
	const flatWinsHome = sandbox(t);
	writeSettings(
		{
			provider: "anthropic",
			api_base: "https://api.anthropic.com",
			model: "claude-sonnet-5-5",
			active_connection: "gw-demo",
			connections: {
				"gw-demo": {
					name: "Demo Gateway",
					config: {
						gateway: { api_base: gwBase, api_key_env: "GW_DEMO_KEY" },
						model: "claude-opus-5-5",
					},
				},
			},
		},
		flatWinsHome,
	);
	const flatWinsCfg = newSessionConfig(cwd, { interactive: true, homeDir: flatWinsHome });
	assert.equal(flatWinsCfg["gateway"], null);
	assert.equal(flatWinsCfg["provider"], "anthropic");
	assert.equal(flatWinsCfg["api_base"], "https://api.anthropic.com");
	assert.equal(flatWinsCfg["model"], "claude-sonnet-5-5");
});
