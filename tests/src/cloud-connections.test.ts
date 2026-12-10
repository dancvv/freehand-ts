import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { runCli } from "@freehandts/cli";
import {
	Agent,
	AuthStore,
	cloudConnection,
	cloudEndpoint,
	getProvider,
	loginWithChatGpt,
	OpenAIChatProvider,
	parseAgentConfig,
	resolveConnectionCredentials,
	traceDir,
	USER_AGENT,
	type CloudService,
	type JsonObject,
	type ProviderSendContext,
} from "@freehandts/core";
import {
	defaultDeniedReadPaths,
	modelEfforts,
	newSessionConfig,
	planActivateConnection,
	probeConnectionModels,
	readSettings,
	saveLoginConnection,
	saveSetting,
	writeSettings,
} from "@freehandts/host";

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
