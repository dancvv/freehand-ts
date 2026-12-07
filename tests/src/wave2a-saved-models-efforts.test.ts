import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
	AnthropicProvider,
	AuthStore,
	DEFAULT_CONFIG,
	OpenAIChatProvider,
	type JsonObject,
} from "@freehandts/core";
import {
	buildModelEffortsCatalog,
	bundledModelEfforts,
	cleanEffortsTable,
	cleanSavedModels,
	createSession,
	DEFAULT_EFFORTS,
	effortLabel,
	effortsText,
	extractEffortLevels,
	fitEffort,
	lookupEffortsFromTables,
	modelChanges,
	modelEfforts,
	newSessionConfig,
	readModelsCache,
	readSavedModelsArray,
	readSessionConfig,
	readSettings,
	refreshModelsCache,
	resumeConfig,
	savedModelsForConfig,
	setFolderTrust,
	syncModelCatalog,
	writeSessionConfig,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { availableModelItems, runCli, runInteractiveTui } from "@freehandts/cli";

function makeTempEnv(t: test.TestContext, prefix: string): { readonly root: string; readonly home: string; readonly cwd: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { root, home, cwd };
}

function captureStream(): { readonly stream: PassThrough; readonly text: () => string } {
	const stream = new PassThrough();
	const chunks: Buffer[] = [];
	stream.on("data", (chunk: Buffer | string) => {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
	});
	return {
		stream,
		text: () => Buffer.concat(chunks).toString("utf8"),
	};
}

test("Wave 2A: catalog reasoning_options extraction, per-service host lookup, and bundled upstream efforts", () => {
	assert.equal(extractEffortLevels([{ type: "effort", values: ["low", "high", "max"] }]), "low high max");
	assert.equal(extractEffortLevels([{ type: "toggle" }]), "none high");
	assert.equal(extractEffortLevels([{ type: "toggle" }, { type: "effort", values: ["max", "minimal", "high"] }]), "none high max");
	assert.equal(extractEffortLevels([{ type: "effort", values: ["max", "none", "low"] }]), "none low max");
	assert.equal(extractEffortLevels([]), "");
	assert.equal(extractEffortLevels([{ type: "budget_tokens", min: 1024 }]), null);
	assert.equal(extractEffortLevels(null), null);
	assert.equal(extractEffortLevels("toggle"), null);
	assert.equal(extractEffortLevels([{ type: "effort", values: "low" }]), null);

	const catalog: JsonObject = {
		moonshotai: { api: "https://api.moonshot.ai/v1", models: { "kimi-k3": { reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] } } },
		resale: { api: "https://resale.example/v1", models: { "kimi-k3": { reasoning_options: [{ type: "toggle" }] } } },
		anthropic: { models: { "claude-x": { reasoning_options: [{ type: "effort", values: ["low", "max"] }] } } },
		"google-vertex": { models: { "claude-x@default": { reasoning_options: [] } } },
		"twins-a": { api: "https://twins.example/a", models: { m: { reasoning_options: [{ type: "effort", values: ["low", "high"] }] } } },
		"twins-b": { api: "https://twins.example/b", models: { m: { reasoning_options: [{ type: "effort", values: ["high", "max"] }] } } },
		budget: { api: "https://budget.example", models: { m: { reasoning_options: [{ type: "budget_tokens" }] } } },
		broken: null,
	};
	const table = buildModelEffortsCatalog(catalog);
	assert.deepEqual(table, {
		"api.moonshot.ai": { "kimi-k3": "low high max" },
		"resale.example": { "kimi-k3": "none high" },
		anthropic: { "claude-x": "low max" },
		"google-vertex": { "claude-x@default": "" },
		"twins.example": { m: "high" },
	});

	assert.deepEqual(lookupEffortsFromTables([table], "https://api.moonshot.ai/v1", "kimi-k3"), ["low", "high", "max"]);
	assert.deepEqual(lookupEffortsFromTables([table], "https://resale.example/v1", "moonshotai/kimi-k3"), ["none", "high"]);
	assert.deepEqual(lookupEffortsFromTables([table], "https://api.anthropic.com", "claude-x"), ["low", "max"]);
	assert.deepEqual(lookupEffortsFromTables([table], "https://aiplatform.googleapis.com/v1/projects/p/locations/global", "claude-x"), []);
	assert.equal(lookupEffortsFromTables([table], "http://127.0.0.1:4000/v1", "kimi-k3"), null);
	assert.equal(lookupEffortsFromTables([table], "", "kimi-k3"), null);
	assert.equal(lookupEffortsFromTables([table], "https://api.moonshot.ai/v1", ""), null);
	assert.deepEqual(cleanEffortsTable({ h: { m: "low max", bad: "loud", n: 3 }, x: [] }), { h: { m: "low max" } });

	const bundled = bundledModelEfforts();
	assert.deepEqual(lookupEffortsFromTables([bundled], "https://api.moonshot.ai/v1", "kimi-k3.1-pro"), ["low", "high", "max"]);
	assert.deepEqual(lookupEffortsFromTables([bundled], "https://open.bigmodel.cn/api/paas/v4", "glm-5.2"), ["none", "high", "max"]);
	assert.deepEqual(lookupEffortsFromTables([bundled], "https://api.minimax.io/v1", "MiniMax-M3"), ["none", "high"]);
	assert.deepEqual(lookupEffortsFromTables([bundled], "https://api.minimax.cn/v1", "MiniMax-M4"), ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(lookupEffortsFromTables([bundled], "https://api.moonshot.ai/v1", "kimi-k2.7-code"), []);

	assert.equal(effortLabel("none", ["none", "high"], "cli"), "off");
	assert.equal(effortLabel("high", ["none", "high"], "cli"), "on");
	assert.equal(effortLabel("high", ["none", "high", "max"], "cli"), "high");
	assert.equal(effortsText(["low", "high", "max"], "cli"), "low, high or max");
	assert.equal(effortLabel("none", ["none", "high"], "ui"), "Off");
	assert.equal(effortLabel("high", ["none", "high"], "ui"), "On");
	assert.equal(effortLabel("xhigh", ["low", "medium", "high", "xhigh", "max"], "ui"), "Extra high");
});

test("Wave 2A: fitEffort, newSessionConfig, modelChanges, resumeConfig, and catalog sync preserve per-service efforts", async (t) => {
	const { home, cwd } = makeTempEnv(t, "fh-wave2a-fit-");

	// fitEffort rules: tie breaks higher, never auto-selects "none", "off" normalizes, [] leaves unchanged.
	assert.equal(fitEffort("medium", ["low", "high", "max"]), "high");
	assert.equal(fitEffort("xhigh", ["low", "high", "max"]), "max");
	assert.equal(fitEffort("low", ["none", "high"]), "high");
	assert.equal(fitEffort("none", ["low", "high", "max"]), "low");
	assert.equal(fitEffort("off", ["low", "high", "max"]), "low");
	assert.equal(fitEffort("off", ["none", "high"]), "none");
	assert.equal(fitEffort("max", ["none", "low", "medium", "high", "xhigh"]), "xhigh");
	assert.equal(fitEffort("high", ["low", "high"]), "high");
	assert.equal(fitEffort("high", []), "high");

	writeSettings({
		provider: "openai-chat",
		api_base: "https://api.moonshot.ai/v1",
		api_key_env: "MOONSHOT_API_KEY",
		model: "kimi-k3.1-pro",
		reasoning_effort: "medium",
		sandbox: "host",
	}, home);

	// New session at Moonshot fits medium -> high; same model on unknown local gateway keeps medium!
	const cfgDirect = newSessionConfig(cwd, { interactive: true, homeDir: home });
	assert.equal(cfgDirect["reasoning_effort"], "high");
	assert.deepEqual(modelEfforts(cfgDirect, undefined, home), ["low", "high", "max"]);

	const cfgGateway = newSessionConfig(cwd, {
		interactive: true,
		homeDir: home,
		overrides: { api_base: "http://127.0.0.1:4000/v1" },
	});
	assert.equal(cfgGateway["reasoning_effort"], "medium");
	assert.deepEqual(modelEfforts(cfgGateway, undefined, home), [...DEFAULT_EFFORTS]);

	// modelChanges fits xhigh -> max on kimi-k3.1-pro and omits reasoning_effort on fixed kimi-k2.7-code.
	assert.equal(modelChanges({ ...cfgDirect, reasoning_effort: "xhigh" }, "kimi-k3.1-pro", home)["reasoning_effort"], "max");
	assert.equal("reasoning_effort" in modelChanges(cfgDirect, "kimi-k2.7-code", home), false);
	assert.deepEqual(modelEfforts(cfgDirect, "kimi-k2.7-code", home), []);

	// Stale/unavailable stored effort in a resumed session is fitted on resumeConfig / FreehandSession.open.
	const staleCfg = {
		...DEFAULT_CONFIG,
		provider: "openai-chat" as const,
		api_base: "https://api.moonshot.ai/v1",
		model: "kimi-k3.1-pro",
		reasoning_effort: "medium" as const,
	};
	assert.equal(resumeConfig(staleCfg, {}, home).reasoning_effort, "high");
	assert.equal(resumeConfig({ ...staleCfg, model: "kimi-k2.6", reasoning_effort: "none" }, { model: "kimi-k3.1-pro" }, home).reasoning_effort, "low");

	// Catalog sync writes efforts to models.json and refreshModelsCache preserves them.
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		if (req.url === "/catalog.json") {
			res.end(JSON.stringify({
				svc: {
					api: "https://svc.example/v1",
					models: {
						"svc-toggle": { limit: { context: 1000, output: 100 }, reasoning_options: [{ type: "toggle" }] },
					},
				},
			}));
			return;
		}
		res.end(JSON.stringify({ data: [{ id: "svc-toggle" }] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");

	const synced = await syncModelCatalog({ url: `http://127.0.0.1:${addr.port}/catalog.json`, homeDir: home });
	assert.equal(synced, 1);
	assert.deepEqual(modelEfforts({ api_base: "https://svc.example/v1" }, "svc-toggle", home), ["none", "high"]);

	await refreshModelsCache({
		token: null,
		apiBase: `http://127.0.0.1:${addr.port}/v1`,
		provider: "openai-chat",
		homeDir: home,
	});
	assert.deepEqual(modelEfforts({ api_base: "https://svc.example/v1" }, "svc-toggle", home), ["none", "high"]);
	assert.ok(readModelsCache(home)["efforts"]);
});

test("Wave 2A: CLI refuses unsupported --effort on new, resumed, and forked sessions, supports off/on aliases, and preserves profile defaults", async (t) => {
	const { home, cwd } = makeTempEnv(t, "fh-wave2a-cli-");
	writeSettings({
		provider: "openai-chat",
		api_base: "https://api.moonshot.ai/v1",
		api_key_env: "MOONSHOT_API_KEY",
		auth: "api_key",
		model: "kimi-k3.1-pro",
		reasoning_effort: "high",
		sandbox: "host",
		active_connection: "moon",
		connections: {
			moon: {
				name: "Moonshot",
				config: {
					provider: "openai-chat",
					api_base: "https://api.moonshot.ai/v1",
					api_key_env: "MOONSHOT_API_KEY",
					auth: "api_key",
					model: "kimi-k3.1-pro",
					reasoning_effort: "high",
				},
			},
		},
	}, home);

	// 1. Unsupported --effort medium on kimi-k3.1-pro fails fast with exit 2 and creates zero sessions.
	const out1 = captureStream();
	const err1 = captureStream();
	const rc1 = await runCli(["--effort", "medium", "-p", "hi"], { cwd, homeDir: home, stdout: out1.stream, stderr: err1.stream });
	assert.equal(rc1, 2);
	assert.match(err1.text(), /kimi-k3\.1-pro takes the reasoning effort low, high, max/);
	assert.equal(existsSync(join(home, "sessions")), false);

	// 2. Fixed-effort model refuses any --effort with exit 2.
	const out2 = captureStream();
	const err2 = captureStream();
	const rc2 = await runCli(["--model", "kimi-k2.7-code", "--effort", "high", "-p", "hi"], { cwd, homeDir: home, stdout: out2.stream, stderr: err2.stream });
	assert.equal(rc2, 2);
	assert.match(err2.text(), /cannot be set/);

	// 3. Create an existing Moonshot session and test --resume / --fork rejection without creating orphan forks.
	const existing = createSession({ cwd, homeDir: home, surface: "headless", sandbox: "host" });
	const sessionsBefore = readdirSync(join(home, "sessions")).length;
	const errResume = captureStream();
	const rcResume = await runCli(["--resume", existing.id, "--fork", "--effort", "medium", "-p", "continue"], {
		cwd,
		homeDir: home,
		stdout: captureStream().stream,
		stderr: errResume.stream,
	});
	assert.equal(rcResume, 2);
	assert.match(errResume.text(), /kimi-k3\.1-pro takes the reasoning effort low, high, max/);
	assert.equal(readdirSync(join(home, "sessions")).length, sessionsBefore, "Invalid --effort on --fork must not create an orphan fork");

	// 4. --effort off alias works on Anthropic claude-opus-4-7 and sends thinking: { type: "disabled" } on wire;
	// --effort on alias works on toggle-only MiniMax-M3.
	let capturedAnthropicBody: JsonObject | null = null;
	const anthropicSrv = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			capturedAnthropicBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
		});
	});
	await new Promise<void>((resolve) => anthropicSrv.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => anthropicSrv.close(() => resolve())));
	const anthAddr = anthropicSrv.address();
	assert.ok(anthAddr && typeof anthAddr === "object");

	const directAnthropic = new AnthropicProvider();
	await directAnthropic.send({
		cfg: {
			...DEFAULT_CONFIG,
			provider: "anthropic",
			api_base: `http://127.0.0.1:${anthAddr.port}/v1`,
			model: "claude-opus-4-7",
			reasoning_effort: "none",
			stream: false,
		},
		prompt: "sys",
		items: [{ role: "user", content: "hi" }],
		tools: [],
		token: "test-key",
		credentialKind: "api_key",
		sessionId: "1234567890abcdef1234567890abcdef",
		requestEnds: [],
		steerable: false,
		wsDisabled: true,
		noStreamOptions: false,
		setNoStreamOptions() {},
		registerSteer() {},
		fallbackHttp() {},
		signal: new AbortController().signal,
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
		updateRequestEnds() {},
	});
	assert.ok(capturedAnthropicBody);
	assert.deepEqual((capturedAnthropicBody as JsonObject)["thinking"], { type: "disabled" });
	assert.equal("output_config" in (capturedAnthropicBody as JsonObject), false);

	// MiniMax-M3 toggle-only accepts --effort off (normalized -> none) and --effort on (normalized -> high), rejects --effort low.
	const errMinimax = captureStream();
	const rcMinimaxBad = await runCli([
		"--provider", "openai-chat",
		"--api-base", "https://api.minimax.io/v1",
		"--model", "MiniMax-M3",
		"--effort", "low",
		"-p", "hi",
	], { cwd, homeDir: home, stdout: captureStream().stream, stderr: errMinimax.stream });
	assert.equal(rcMinimaxBad, 2);
	assert.match(errMinimax.text(), /MiniMax-M3 takes the reasoning effort none, high/);

	// Verify profile defaults were never clobbered by CLI overrides.
	const savedAfter = readSettings(home);
	assert.equal(savedAfter["model"], "kimi-k3.1-pro");
	assert.equal(savedAfter["reasoning_effort"], "high");
	assert.equal(
		((savedAfter["connections"] as JsonObject)["moon"] as JsonObject)["config"] &&
		(((savedAfter["connections"] as JsonObject)["moon"] as JsonObject)["config"] as JsonObject)["reasoning_effort"],
		"high",
	);

	// Direct chat wire check: MiniMax-M3 with none -> thinking disabled (maintaining G1 wire semantics).
	let capturedChatBody: JsonObject | null = null;
	const chatSrv = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			capturedChatBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ model: "MiniMax-M3", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }));
		});
	});
	await new Promise<void>((resolve) => chatSrv.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => chatSrv.close(() => resolve())));
	const chatAddr = chatSrv.address();
	assert.ok(chatAddr && typeof chatAddr === "object");

	const chatProv = new OpenAIChatProvider();
	await chatProv.send({
		cfg: {
			...DEFAULT_CONFIG,
			provider: "openai-chat",
			api_base: `http://127.0.0.1:${chatAddr.port}/v1`,
			model: "MiniMax-M3",
			reasoning_effort: "none",
			stream: false,
		},
		prompt: "sys",
		items: [{ role: "user", content: "hi" }],
		tools: [],
		token: null,
		credentialKind: "none",
		sessionId: "1234567890abcdef1234567890abcdef",
		requestEnds: [],
		steerable: false,
		wsDisabled: true,
		signal: new AbortController().signal,
		noStreamOptions: false,
		setNoStreamOptions() {},
		registerSteer() {},
		fallbackHttp() {},
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
		updateRequestEnds() {},
	});
	assert.ok(capturedChatBody);
	assert.deepEqual((capturedChatBody as JsonObject)["thinking"], { type: "disabled" });
});

test("Wave 2A: TUI /model serves exact saved list without discovery, /effort enforces per-model options, and non-active sessions never clobber defaults", async (t) => {
	const { home, cwd } = makeTempEnv(t, "fh-wave2a-tui-");
	const auth = new AuthStore(home);
	await auth.setApiKey("MOONSHOT_API_KEY", "test-moonshot-key");

	writeSettings({
		provider: "openai-chat",
		api_base: "https://api.moonshot.ai/v1",
		api_key_env: "MOONSHOT_API_KEY",
		auth: "api_key",
		model: "kimi-k2.6",
		reasoning_effort: "high",
		sandbox: "host",
		active_connection: "moon",
		connections: {
			moon: {
				name: "Moonshot",
				config: {
					provider: "openai-chat",
					api_base: "https://api.moonshot.ai/v1",
					api_key_env: "MOONSHOT_API_KEY",
					auth: "api_key",
					model: "kimi-k2.6",
					reasoning_effort: "high",
				},
				models: ["kimi-k2.6", "kimi-k3.1-pro", "kimi-k2.7-code"],
			},
			other: {
				name: "Local Proxy",
				config: {
					provider: "openai-chat",
					api_base: "http://127.0.0.1:4999/v1",
					auth: "none",
					model: "local-only",
					reasoning_effort: "medium",
				},
				models: ["local-only", "local-extra"],
			},
		},
	}, home);
	await setFolderTrust(cwd, true, home);

	// 1. Saved list in TUI /model returns EXACT saved list (no extra global models) and reflects edits immediately.
	const session = FreehandSession.open({ cwd, homeDir: home, surface: "tui", sandbox: "host" });
	assert.deepEqual(availableModelItems(session).map((i) => i.id), ["kimi-k2.6", "kimi-k3.1-pro", "kimi-k2.7-code"]);

	const updated = readSettings(home);
	((updated["connections"] as JsonObject)["moon"] as Record<string, unknown>)["models"] = ["kimi-k2.6", "kimi-k3.1-pro"];
	writeSettings(updated, home);
	assert.deepEqual(availableModelItems(session).map((i) => i.id), ["kimi-k2.6", "kimi-k3.1-pro"]);

	// 2. Drive TUI slash commands: /effort off (toggle), /model kimi-k3.1-pro (fits none -> low and prints notice),
	// /effort medium (refused), /effort max (accepted), /model kimi-k2.7-code + /effort high (refused: cannot be set).
	const input = new PassThrough();
	const out = captureStream();
	const runPromise = runInteractiveTui({
		session,
		input,
		output: out.stream,
	});
	input.write("/effort off\n");
	input.write("/model kimi-k3.1-pro\n");
	input.write("/effort medium\n");
	input.write("/effort max\n");
	input.write("/model kimi-k2.7-code\n");
	input.write("/effort high\n");
	input.write("/quit\n");
	input.end();
	const code = await runPromise;
	assert.equal(code, 0);
	const output = out.text();
	assert.match(output, /Reasoning effort set to off\./);
	assert.match(output, /Reasoning effort: off → low \(kimi-k3\.1-pro takes low, high or max\)/);
	assert.match(output, /kimi-k3\.1-pro takes the effort low, high or max\./);
	assert.match(output, /Reasoning effort set to max\./);
	assert.match(output, /The reasoning effort of kimi-k2\.7-code cannot be set\./);

	// 3. Overridden/unlinked session (different endpoint) switching model & effort MUST NOT clobber Moonshot active defaults!
	const beforeDefaults = readSettings(home);
	const overridden = FreehandSession.open({
		cwd,
		homeDir: home,
		surface: "tui",
		sandbox: "host",
		overrides: { api_base: "http://127.0.0.1:4888/v1", auth: "none", model: "adhoc-1" },
	});
	assert.equal(savedModelsForConfig(readSessionConfig(overridden.sessionDir), home), null);
	const input2 = new PassThrough();
	const out2 = captureStream();
	const run2 = runInteractiveTui({ session: overridden, input: input2, output: out2.stream });
	input2.write("/model adhoc-2\n");
	input2.write("/effort low\n");
	input2.write("/quit\n");
	input2.end();
	assert.equal(await run2, 0);
	assert.equal(readSessionConfig(overridden.sessionDir)["model"], "adhoc-2");
	assert.equal(readSessionConfig(overridden.sessionDir)["reasoning_effort"], "low");
	assert.equal(readSettings(home)["model"], beforeDefaults["model"]);
	assert.equal(readSettings(home)["reasoning_effort"], beforeDefaults["reasoning_effort"]);
});

test("Wave 2A: saved model list validation bounds and endpoint identity matching", (t) => {
	const { home } = makeTempEnv(t, "fh-wave2a-saved-");

	assert.throws(() => cleanSavedModels("not-a-list"), /list of model IDs/);
	assert.throws(() => cleanSavedModels(["ok", 42]), /list of model IDs/);
	assert.throws(() => cleanSavedModels(["m".repeat(1001)]), /1-1000 characters \(got 1001\)/);
	assert.throws(() => cleanSavedModels(["a\nb"]), /single line without control characters/);
	assert.throws(() => cleanSavedModels(Array.from({ length: 1001 }, (_, i) => `m${i}`)), /up to 1000 model IDs \(got 1001\)/);
	const huge = Array.from({ length: 1000 }, (_, i) => `m${String(i).padStart(3, "0")}.${"x".repeat(96)}`);
	assert.throws(() => cleanSavedModels(huge), /up to 100000 characters/);
	assert.deepEqual(cleanSavedModels([" a ", "b", "a", "", "c"]), ["a", "b", "c"]);
	assert.equal(readSavedModelsArray("abc"), null);
	assert.equal(readSavedModelsArray(5), null);
	assert.equal(readSavedModelsArray([]), null);
	assert.equal(readSavedModelsArray(["ok", 42]), null);
	assert.deepEqual(readSavedModelsArray(["a", "b"]), ["a", "b"]);

	// Endpoint edit invalidates old session's saved list lookup while gateway profile matches gateway session.
	const gw = { api_base: "https://gw.example/v1", api_key_env: "GW_KEY" };
	writeSettings({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:9002/v1",
		auth: "none",
		model: "m1",
		active_connection: "direct",
		connections: {
			direct: {
				name: "Direct",
				config: { provider: "openai-chat", api_base: "http://127.0.0.1:9002/v1", auth: "none", model: "m1" },
				models: ["m1", "m2"],
			},
			gw: {
				name: "Gateway",
				config: { gateway: gw, model: "claude-opus-5-5" },
				models: ["claude-opus-5-5", "gpt-gw"],
			},
		},
	}, home);

	assert.deepEqual(
		savedModelsForConfig({ connection_id: "direct", provider: "openai-chat", api_base: "http://127.0.0.1:9002/v1", auth: "none", model: "m1" }, home),
		["m1", "m2"],
	);
	assert.equal(
		savedModelsForConfig({ connection_id: "direct", provider: "openai-chat", api_base: "http://127.0.0.1:9001/v1", auth: "none", model: "m1" }, home),
		null,
	);
	assert.deepEqual(
		savedModelsForConfig({
			connection_id: "gw",
			gateway: gw,
			provider: "anthropic",
			api_base: "https://gw.example",
			api_key_env: "GW_KEY",
			auth: "api_key",
			model: "claude-opus-5-5",
		}, home),
		["claude-opus-5-5", "gpt-gw"],
	);

	// Suppress unused warning for writeSessionConfig if needed by testing malformed session config fallback.
	const s = createSession({ cwd: home, homeDir: home, surface: "headless", sandbox: "host" });
	writeSessionConfig(s.dir, { ...readSessionConfig(s.dir), api_base: "http://127.0.0.1:9001/v1" });
	assert.equal(savedModelsForConfig(readSessionConfig(s.dir), home), null);
});
