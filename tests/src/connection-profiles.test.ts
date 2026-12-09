import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { availableModelItems, runCli, runInteractiveTui } from "@freehandts/cli";
import { AuthStore, isJsonObject, type JsonObject, type MutableJsonObject } from "@freehandts/core";
import {
	createSession,
	MAX_SAVED_CONNECTIONS,
	newSessionConfig,
	planActivateConnection,
	planSwitchProviderProfile,
	readSessionConfig,
	readSettings,
	savedModelsForConfig,
	sessionMatchesActiveConnection,
	setFolderTrust,
	SettingsError,
	settingsPath,
	withSettingsLock,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_BIN = join(ROOT_DIR, "packages", "cli", "dist", "bin.js");
const pythonAvailable =
	process.platform !== "win32" &&
	spawnSync("python3", ["-c", "import pty, select, termios"], { stdio: "ignore" }).status === 0;

function makeTempEnv(t: TestContext, prefix: string): { readonly root: string; readonly home: string; readonly cwd: string } {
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

function inputStream(text: string): PassThrough {
	const stream = new PassThrough();
	stream.end(text);
	return stream;
}

async function until(predicate: () => boolean, message: () => string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await wait(25);
	}
	assert.fail(message());
}

async function startGatewayServer(
	t: TestContext,
): Promise<{
	readonly baseUrl: string;
	readonly requests: Array<{
		readonly url: string;
		readonly headers: IncomingMessage["headers"];
		readonly body: JsonObject;
	}>;
}> {
	const requests: Array<{
		readonly url: string;
		readonly headers: IncomingMessage["headers"];
		readonly body: JsonObject;
	}> = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const body: JsonObject = isJsonObject(parsed) ? parsed : {};
			requests.push({ url: req.url ?? "", headers: req.headers, body });
			res.writeHead(200, { "content-type": "application/json" });
			if ((req.url ?? "").includes("/messages")) {
				res.end(
					JSON.stringify({
						id: "msg_gw",
						model: body["model"] ?? "claude-opus-5-5",
						stop_reason: "end_turn",
						content: [{ type: "text", text: "gateway-anthropic-ok" }],
						usage: { input_tokens: 5, output_tokens: 3 },
					}),
				);
				return;
			}
			if ((req.url ?? "").includes("/chat/completions")) {
				res.end(
					JSON.stringify({
						id: "chat_gw",
						model: body["model"] ?? "gemini-4-neon",
						choices: [{ finish_reason: "stop", message: { role: "assistant", content: "gateway-chat-ok" } }],
						usage: { prompt_tokens: 5, completion_tokens: 3 },
					}),
				);
				return;
			}
			res.end(
				JSON.stringify({
					id: "resp_gw",
					status: "completed",
					model: body["model"] ?? "gpt-6.1-sol",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "gateway-responses-ok" }] }],
					usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3 },
				}),
			);
		});
	});
	await new Promise<void>((resolvePromise, rejectPromise) =>
		server.once("error", rejectPromise).listen(0, "127.0.0.1", resolvePromise),
	);
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

function spawnPtyTui(
	t: TestContext,
	args: readonly string[],
	cwd: string,
	homeDir: string,
	extraEnv?: Readonly<Record<string, string>>,
) {
	const py = [
		"import fcntl, os, pty, select, signal, struct, sys, termios",
		"pid, fd = pty.fork()",
		"if pid == 0:",
		"    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)",
		"fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))",
		"while True:",
		"    r, _, _ = select.select([fd, 0], [], [], 0.05)",
		"    if fd in r:",
		"        try:",
		"            data = os.read(fd, 4096)",
		"            if not data: break",
		"            os.write(1, data)",
		"        except OSError:",
		"            break",
		"    if 0 in r:",
		"        data = os.read(0, 4096)",
		"        if not data: break",
		"        os.write(fd, data)",
		"    done, status = os.waitpid(pid, os.WNOHANG)",
		"    if done == pid:",
		"        while True:",
		"            r, _, _ = select.select([fd], [], [], 0.05)",
		"            if fd not in r: break",
		"            try:",
		"                data = os.read(fd, 4096)",
		"                if not data: break",
		"                os.write(1, data)",
		"            except OSError:",
		"                break",
		"        sys.exit(os.waitstatus_to_exitcode(status))",
	].join("\n");
	const child = spawn("python3", ["-c", py, process.execPath, CLI_BIN, ...args], {
		cwd,
		env: {
			...process.env,
			FREEHANDTS_HOME: homeDir,
			TERM: "xterm-256color",
			...(extraEnv ?? {}),
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let out = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		out += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		out += chunk;
	});
	const done = new Promise<number>((resolvePromise) => {
		child.on("close", (code) => resolvePromise(code ?? 1));
	});
	t.after(async () => {
		if (child.exitCode === null) {
			child.kill("SIGKILL");
			await done;
		}
	});
	return {
		send: (data: string) => {
			child.stdin.write(data);
		},
		output: () => out,
		see: (needle: string, from = 0) =>
			until(
				() => out.includes(needle, from),
				() => `Expected ${JSON.stringify(needle)} in output tail: ${JSON.stringify(out.slice(Math.max(from, out.length - 2000)))}`,
			),
		done,
	};
}

test("gateway sessions route /model switches through the gateway and preserve gateway profile config", async (t) => {
	const { home, cwd } = makeTempEnv(t, "fht-gw-model-");
	const gwServer = await startGatewayServer(t);
	const auth = new AuthStore(home);
	await auth.setApiKey("LITELLM_API_KEY", "gw-secret-key");
	await auth.setApiKey("GEMINI_API_KEY", "direct-gemini-key");
	await auth.setApiKey("DEEPSEEK_API_KEY", "direct-deepseek-key");
	await setFolderTrust(cwd, true, home);

	const gwConfig: JsonObject = {
		api_base: gwServer.baseUrl,
		api_key_env: "LITELLM_API_KEY",
		accounts: { "claude-": "acct-c" },
	};
	const modelOptions: JsonObject = {
		"gpt-6.1-sol": { max_output_tokens: 4096 },
	};
	writeSettings(
		{
			active_connection: "gw-prod",
			gateway: gwConfig,
			model: "gpt-6.1-sol",
			model_options: modelOptions,
			sandbox: "host",
			connections: {
				"gw-prod": {
					name: "Company LiteLLM",
					config: {
						gateway: gwConfig,
						model: "gpt-6.1-sol",
						model_options: modelOptions,
					},
				},
			},
		},
		home,
	);

	const session = FreehandSession.open({
		cwd,
		homeDir: home,
		surface: "tui",
		sandbox: "host",
		hooks: false,
		overrides: { stream: false, request_max_retries: 0, unbounded_connection_retries: false },
	});
	const runTuiCmds = async (cmds: string) => {
		const out = captureStream();
		const rc = await runInteractiveTui({ session, resumed: true, input: inputStream(cmds), output: out.stream });
		assert.equal(rc, 0, out.text());
		return out.text();
	};

	await runTuiCmds("/model gemini-4-neon\n/quit\n");
	assert.equal(session.agent.cfg.provider, "openai-chat");
	assert.equal(session.agent.cfg.api_base, gwServer.baseUrl);
	assert.equal(session.agent.cfg.api_key_env, "LITELLM_API_KEY");
	assert.equal(session.agent.cfg.model, "gemini-4-neon");
	const sessionCfgAfterGemini = readSessionConfig(session.sessionDir);
	assert.deepEqual(sessionCfgAfterGemini["gateway"], gwConfig);
	assert.equal(sessionCfgAfterGemini["connection_id"], "gw-prod");

	const resGemini = await session.submit("hello through gateway");
	assert.equal(resGemini.status, "replied");
	assert.equal(resGemini.summary, "gateway-chat-ok");
	assert.equal(gwServer.requests.length, 1);
	assert.equal(gwServer.requests[0]?.url, "/v1/chat/completions");
	assert.equal(gwServer.requests[0]?.headers["authorization"], "Bearer gw-secret-key");
	assert.equal(gwServer.requests[0]?.body["model"], "gemini-4-neon");

	const settingsAfterGemini = readSettings(home);
	assert.equal(settingsAfterGemini["active_connection"], "gw-prod");
	assert.equal(settingsAfterGemini["model"], "gemini-4-neon");
	assert.deepEqual(settingsAfterGemini["gateway"], gwConfig);
	assert.deepEqual(settingsAfterGemini["model_options"], modelOptions);
	const gwProfile = (settingsAfterGemini["connections"] as Record<string, JsonObject>)["gw-prod"]!;
	assert.equal(gwProfile["name"], "Company LiteLLM");
	assert.deepEqual((gwProfile["config"] as JsonObject)["gateway"], gwConfig);
	assert.deepEqual((gwProfile["config"] as JsonObject)["model_options"], modelOptions);
	assert.equal((gwProfile["config"] as JsonObject)["model"], "gemini-4-neon");

	await runTuiCmds("/model claude-opus-5-5\n/quit\n");
	const resClaude = await session.submit("claude through gateway");
	assert.equal(resClaude.status, "replied");
	assert.equal(resClaude.summary, "gateway-anthropic-ok");
	assert.equal(gwServer.requests.length, 2);
	assert.equal(gwServer.requests[1]?.url, "/v1/messages");
	assert.equal(gwServer.requests[1]?.headers["x-api-key"], "gw-secret-key");
	assert.equal(gwServer.requests[1]?.body["model"], "claude/opus-5-5@acct-c");

	// Flat gateway config without saved connections also stays on the gateway.
	const flatEnv = makeTempEnv(t, "fht-flat-gw-model-");
	const flatAuth = new AuthStore(flatEnv.home);
	await flatAuth.setApiKey("LITELLM_API_KEY", "flat-gw-key");
	await flatAuth.setApiKey("GEMINI_API_KEY", "direct-gemini-key");
	await setFolderTrust(flatEnv.cwd, true, flatEnv.home);
	writeSettings({ gateway: gwConfig, model: "gpt-6.1-sol", sandbox: "host" }, flatEnv.home);
	const flatSession = FreehandSession.open({
		cwd: flatEnv.cwd,
		homeDir: flatEnv.home,
		surface: "tui",
		sandbox: "host",
		hooks: false,
		overrides: { stream: false, request_max_retries: 0, unbounded_connection_retries: false },
	});
	const flatOut = captureStream();
	assert.equal(
		await runInteractiveTui({
			session: flatSession,
			resumed: true,
			input: inputStream("/model gemini-3.5-flash-lite\n/quit\n"),
			output: flatOut.stream,
		}),
		0,
	);
	assert.equal(flatSession.agent.cfg.api_base, gwServer.baseUrl);
	assert.equal(flatSession.agent.cfg.provider, "openai-chat");
	assert.deepEqual(readSettings(flatEnv.home)["gateway"], gwConfig);
	assert.equal(readSettings(flatEnv.home)["model"], "gemini-3.5-flash-lite");
});

test("TUI built-in service switch preserves prior profiles and whitelists, updates connection_id, and reuses target id", async (t) => {
	const { home, cwd } = makeTempEnv(t, "fht-tui-preset-switch-");
	const auth = new AuthStore(home);
	await auth.setApiKey("OPENROUTER_API_KEY", "or-key");
	await auth.setApiKey("GEMINI_API_KEY", "gem-key");
	await auth.setApiKey("OPENAI_API_KEY", "oa-key");
	await setFolderTrust(cwd, true, home);

	const openRouterCfg: JsonObject = {
		provider: "openai-chat",
		api_base: "https://openrouter.ai/api/v1",
		api_key_env: "OPENROUTER_API_KEY",
		auth: "api_key",
		model: "anthropic/claude-opus-5.5",
	};
	const gwCfg: JsonObject = {
		gateway: { api_base: "http://127.0.0.1:4100/v1", api_key_env: "LITELLM_API_KEY", accounts: { "claude-": "team-a" } },
		model: "gpt-6.1-sol",
	};
	writeSettings(
		{
			...openRouterCfg,
			active_connection: "openrouter-work",
			sandbox: "host",
			theme: "dark",
			connections: {
				"openrouter-work": {
					name: "OpenRouter Work",
					config: openRouterCfg,
					models: ["anthropic/claude-opus-5.5", "openai/gpt-5.4"],
				},
				"gw-prod": {
					name: "Prod Gateway",
					config: gwCfg,
					models: ["gpt-6.1-sol", "claude-opus-5-5"],
				},
			},
		},
		home,
	);

	// Session opened with --provider override has no saved whitelist; switching to gemini-3.5-flash-lite switches service.
	const session = FreehandSession.open({
		cwd,
		homeDir: home,
		surface: "tui",
		sandbox: "host",
		hooks: false,
		overrides: { provider: "openai-responses", auth: "api_key", api_key_env: "OPENAI_API_KEY", model: "gpt-6.1-sol" },
	});
	const out1 = captureStream();
	assert.equal(
		await runInteractiveTui({
			session,
			resumed: true,
			input: inputStream("/model gemini-3.5-flash-lite\n/quit\n"),
			output: out1.stream,
		}),
		0,
	);

	const settingsAfterFirst = readSettings(home);
	const gemCid = settingsAfterFirst["active_connection"];
	assert.equal(typeof gemCid, "string");
	assert.notEqual(gemCid, "openrouter-work");
	assert.notEqual(gemCid, "gw-prod");
	assert.equal(settingsAfterFirst["provider"], "gemini");
	assert.equal(settingsAfterFirst["model"], "gemini-3.5-flash-lite");
	assert.equal(settingsAfterFirst["api_key_env"], "GEMINI_API_KEY");
	assert.equal(settingsAfterFirst["auth"], "api_key");
	assert.equal(settingsAfterFirst["theme"], "dark");

	const connsAfterFirst = settingsAfterFirst["connections"] as Record<string, JsonObject>;
	assert.equal(Object.keys(connsAfterFirst).length, 3);
	assert.deepEqual(connsAfterFirst["openrouter-work"]?.["config"], openRouterCfg);
	assert.deepEqual(connsAfterFirst["openrouter-work"]?.["models"], ["anthropic/claude-opus-5.5", "openai/gpt-5.4"]);
	assert.deepEqual(connsAfterFirst["gw-prod"]?.["config"], gwCfg);
	assert.deepEqual(connsAfterFirst["gw-prod"]?.["models"], ["gpt-6.1-sol", "claude-opus-5-5"]);
	assert.equal(connsAfterFirst[gemCid as string]?.["name"], "Google Gemini (Native)");

	const sessionCfgAfterFirst = readSessionConfig(session.sessionDir);
	assert.equal(sessionCfgAfterFirst["connection_id"], gemCid);
	assert.equal(sessionCfgAfterFirst["provider"], "gemini");
	assert.equal(sessionCfgAfterFirst["model"], "gemini-3.5-flash-lite");
	assert.equal(sessionMatchesActiveConnection(sessionCfgAfterFirst, settingsAfterFirst, home), true);

	const freshAfterFirst = newSessionConfig(cwd, { interactive: true, homeDir: home });
	assert.equal(freshAfterFirst["connection_id"], gemCid);
	assert.equal(freshAfterFirst["provider"], "gemini");
	assert.equal(freshAfterFirst["model"], "gemini-3.5-flash-lite");
	assert.equal(freshAfterFirst["auth"], "api_key");

	// Subsequent same-provider model change updates the new Gemini profile and leaves OpenRouter untouched.
	assert.equal(
		await runInteractiveTui({
			session,
			resumed: true,
			input: inputStream("/model gemini-2.5-pro\n/quit\n"),
			output: captureStream().stream,
		}),
		0,
	);
	const settingsAfterModel = readSettings(home);
	const connsAfterModel = settingsAfterModel["connections"] as Record<string, JsonObject>;
	assert.equal(settingsAfterModel["active_connection"], gemCid);
	assert.equal((connsAfterModel[gemCid as string]?.["config"] as JsonObject)["model"], "gemini-2.5-pro");
	assert.deepEqual(connsAfterModel["openrouter-work"]?.["models"], ["anthropic/claude-opus-5.5", "openai/gpt-5.4"]);

	// Switch to OpenRouter via conn:, then switch back via built-in preset from a non-whitelisted session: must reuse gemCid.
	assert.equal(
		await runInteractiveTui({
			session,
			resumed: true,
			input: inputStream("/model conn:openrouter-work\n/quit\n"),
			output: captureStream().stream,
		}),
		0,
	);
	assert.equal(readSettings(home)["active_connection"], "openrouter-work");
	assert.equal(readSessionConfig(session.sessionDir)["connection_id"], "openrouter-work");
	assert.deepEqual(savedModelsForConfig(readSessionConfig(session.sessionDir), home), [
		"anthropic/claude-opus-5.5",
		"openai/gpt-5.4",
	]);

	const session2 = FreehandSession.open({
		cwd,
		homeDir: home,
		surface: "tui",
		sandbox: "host",
		hooks: false,
		overrides: { provider: "openai-responses", auth: "api_key", api_key_env: "OPENAI_API_KEY", model: "gpt-6.1-sol" },
	});
	assert.equal(
		await runInteractiveTui({
			session: session2,
			resumed: true,
			input: inputStream("/model gemini-3.5-flash-lite\n/quit\n"),
			output: captureStream().stream,
		}),
		0,
	);
	const settingsAfterRepeat = readSettings(home);
	assert.equal(settingsAfterRepeat["active_connection"], gemCid);
	assert.equal(Object.keys(settingsAfterRepeat["connections"] as JsonObject).length, 3);
	assert.equal(readSessionConfig(session2.sessionDir)["connection_id"], gemCid);
});

test("CLI login --default switches atomically, preserves profiles/gateway/whitelists, isolates credentials identity, and honors lock", async (t) => {
	const { home, cwd } = makeTempEnv(t, "fht-cli-login-default-");
	const gwCfg: JsonObject = {
		gateway: { api_base: "http://127.0.0.1:4200/v1", api_key_env: "LITELLM_API_KEY", accounts: { "claude-": "acct-1" } },
		model: "gpt-6.1-sol",
		model_options: { "gpt-6.1-sol": { max_output_tokens: 4096 } },
	};
	const chatgptCfg: JsonObject = {
		provider: "openai-responses",
		api_base: "https://api.openai.com/v1",
		api_key_env: "OPENAI_API_KEY",
		auth: "chatgpt",
		model: "gpt-6.1-sol",
	};
	const customOpenAiCfg: JsonObject = {
		provider: "openai-responses",
		api_base: "https://api.openai.com/v1",
		api_key_env: "CUSTOM_OPENAI_KEY",
		auth: "api_key",
		model: "gpt-6-astra",
		service_tier: "priority",
		max_output_tokens: 2048,
	};
	writeSettings(
		{
			...gwCfg,
			active_connection: "gw-prod",
			sandbox: "host",
			theme: "light",
			mcp_servers: { demo: { command: "echo" } },
			connections: {
				"gw-prod": {
					name: "Company LiteLLM",
					config: gwCfg,
					models: ["gpt-6.1-sol", "claude-opus-5-5"],
				},
				"openai-oauth": {
					name: "ChatGPT OAuth",
					config: chatgptCfg,
					models: ["gpt-6.1-sol"],
				},
				"openai-custom": {
					name: "OpenAI Custom Key",
					config: customOpenAiCfg,
					models: ["gpt-6-astra"],
				},
			},
		},
		home,
	);

	// 1. CLI login anthropic --default preserves gw-prod and removes gateway/model_options from top-level.
	const outAnth = captureStream();
	const errAnth = captureStream();
	const rcAnth = await runCli(["login", "anthropic", "--default"], {
		cwd,
		homeDir: home,
		stdin: inputStream("sk-ant-fixture\n"),
		stdout: outAnth.stream,
		stderr: errAnth.stream,
	});
	assert.equal(rcAnth, 0, errAnth.text());
	assert.match(outAnth.text(), /New sessions now default to Anthropic\./);

	const afterAnth = readSettings(home);
	const anthCid = afterAnth["active_connection"];
	assert.equal(typeof anthCid, "string");
	assert.notEqual(anthCid, "gw-prod");
	assert.equal("gateway" in afterAnth, false);
	assert.equal("model_options" in afterAnth, false);
	assert.equal(afterAnth["provider"], "anthropic");
	assert.equal(afterAnth["api_base"], "https://api.anthropic.com");
	assert.equal(afterAnth["api_key_env"], "ANTHROPIC_API_KEY");
	assert.equal(afterAnth["auth"], "api_key");
	assert.equal(afterAnth["model"], "claude-opus-5-5");
	assert.equal(afterAnth["theme"], "light");
	assert.deepEqual(afterAnth["mcp_servers"], { demo: { command: "echo" } });

	const connsAfterAnth = afterAnth["connections"] as Record<string, JsonObject>;
	assert.equal(Object.keys(connsAfterAnth).length, 4);
	assert.deepEqual(connsAfterAnth["gw-prod"]?.["config"], gwCfg);
	assert.deepEqual(connsAfterAnth["gw-prod"]?.["models"], ["gpt-6.1-sol", "claude-opus-5-5"]);
	assert.equal(connsAfterAnth["gw-prod"]?.["name"], "Company LiteLLM");

	const freshAnth = newSessionConfig(cwd, { interactive: true, homeDir: home });
	assert.equal(freshAnth["provider"], "anthropic");
	assert.equal(freshAnth["gateway"], null);
	assert.equal(freshAnth["connection_id"], anthCid);
	assert.equal(freshAnth["auth"], "api_key");

	// 2. Repeated CLI login anthropic --default reuses anthCid without creating a duplicate profile.
	assert.equal(
		await runCli(["login", "anthropic", "--default"], {
			cwd,
			homeDir: home,
			stdin: inputStream("sk-ant-fixture-2\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		}),
		0,
	);
	const afterAnthRepeat = readSettings(home);
	assert.equal(afterAnthRepeat["active_connection"], anthCid);
	assert.equal(Object.keys(afterAnthRepeat["connections"] as JsonObject).length, 4);

	// 3. CLI login openai --default (OPENAI_API_KEY, auth: api_key) preserves ChatGPT OAuth and CUSTOM_OPENAI_KEY profiles.
	assert.equal(
		await runCli(["login", "openai", "--default"], {
			cwd,
			homeDir: home,
			stdin: inputStream("sk-oa-fixture\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		}),
		0,
	);
	const afterOa = readSettings(home);
	const oaCid = afterOa["active_connection"];
	assert.equal(typeof oaCid, "string");
	assert.notEqual(oaCid, "openai-oauth");
	assert.notEqual(oaCid, "openai-custom");
	assert.equal(afterOa["auth"], "api_key");
	assert.equal(afterOa["api_key_env"], "OPENAI_API_KEY");
	const connsAfterOa = afterOa["connections"] as Record<string, JsonObject>;
	assert.deepEqual(connsAfterOa["openai-oauth"]?.["config"], chatgptCfg);
	assert.deepEqual(connsAfterOa["openai-oauth"]?.["models"], ["gpt-6.1-sol"]);
	assert.deepEqual(connsAfterOa["openai-custom"]?.["config"], customOpenAiCfg);
	assert.deepEqual(connsAfterOa["openai-custom"]?.["models"], ["gpt-6-astra"]);

	// 4. CLI login openai --key-env CUSTOM_OPENAI_KEY --default reuses openai-custom and keeps its config & whitelist.
	assert.equal(
		await runCli(["login", "openai", "--key-env", "CUSTOM_OPENAI_KEY", "--default"], {
			cwd,
			homeDir: home,
			stdin: inputStream("sk-oa-custom\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		}),
		0,
	);
	const afterCustom = readSettings(home);
	assert.equal(afterCustom["active_connection"], "openai-custom");
	assert.equal(afterCustom["model"], "gpt-6-astra");
	assert.equal(afterCustom["service_tier"], "priority");
	assert.equal(afterCustom["max_output_tokens"], 2048);
	assert.deepEqual((afterCustom["connections"] as Record<string, JsonObject>)["openai-custom"]?.["models"], ["gpt-6-astra"]);

	// 5. Concurrent lock serialization: CLI login --default waits for config.lock and keeps concurrent edits.
	let pendingLogin: Promise<number> | null = null;
	await withSettingsLock(async () => {
		pendingLogin = runCli(["login", "gemini", "--default"], {
			cwd,
			homeDir: home,
			stdin: inputStream("gem-lock-key\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		});
		await wait(60);
		const cur = readSettings(home);
		const curConns = cur["connections"] as Record<string, JsonObject>;
		writeSettings(
			{
				...cur,
				connections: {
					...curConns,
					"concurrent-added": {
						name: "Concurrent Profile",
						config: { provider: "openai-chat", api_base: "http://127.0.0.1:4900/v1", auth: "none", model: "local-m" },
					},
				},
			},
			home,
		);
	}, home);
	assert.equal(await pendingLogin!, 0);
	const afterConcurrent = readSettings(home);
	const connsAfterConcurrent = afterConcurrent["connections"] as Record<string, JsonObject>;
	assert.ok("concurrent-added" in connsAfterConcurrent);
	assert.equal(afterConcurrent["api_key_env"], "GEMINI_API_KEY");
	assert.equal(afterConcurrent["model"], "gemini-4-neon");
});

test("flat settings retention, uninitialized active_connection materialization, failed validation, and 100-profile limit", async (t) => {
	// 1. Fresh empty config stays flat on first login and preserves custom settings on repeated same-service login.
	const freshEnv = makeTempEnv(t, "fht-flat-fresh-");
	assert.equal(
		await runCli(["login", "anthropic"], {
			cwd: freshEnv.cwd,
			homeDir: freshEnv.home,
			stdin: inputStream("sk-ant-first\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		}),
		0,
	);
	const firstFlat = readSettings(freshEnv.home);
	assert.equal("connections" in firstFlat, false);
	assert.equal("active_connection" in firstFlat, false);
	assert.equal(firstFlat["provider"], "anthropic");
	assert.equal(firstFlat["auth"], "api_key");
	assert.equal(firstFlat["model"], "claude-opus-5-5");

	writeSettings({ ...firstFlat, model: "claude-sonnet-5-5", max_output_tokens: 3000, cache_control_mode: "blocks" }, freshEnv.home);
	assert.equal(
		await runCli(["login", "anthropic", "--default"], {
			cwd: freshEnv.cwd,
			homeDir: freshEnv.home,
			stdin: inputStream("sk-ant-second\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		}),
		0,
	);
	const sameFlat = readSettings(freshEnv.home);
	assert.equal("connections" in sameFlat, false);
	assert.equal(sameFlat["model"], "claude-sonnet-5-5");
	assert.equal(sameFlat["max_output_tokens"], 3000);
	assert.equal(sameFlat["cache_control_mode"], "blocks");

	// 2. Flat gateway config switched to Anthropic preserves prior gateway under connections.current and keeps flat max_output_tokens.
	const flatGwEnv = makeTempEnv(t, "fht-flat-gw-preserve-");
	const flatGw: JsonObject = { api_base: "http://127.0.0.1:4300/v1", api_key_env: "LITELLM_API_KEY" };
	writeSettings(
		{
			gateway: flatGw,
			model: "gpt-6.1-sol",
			max_output_tokens: 900,
			sandbox: "host",
		},
		flatGwEnv.home,
	);
	assert.equal(
		await runCli(["login", "anthropic", "--default"], {
			cwd: flatGwEnv.cwd,
			homeDir: flatGwEnv.home,
			stdin: inputStream("sk-ant-from-flat-gw\n"),
			stdout: captureStream().stream,
			stderr: captureStream().stream,
		}),
		0,
	);
	const switchedFromFlat = readSettings(flatGwEnv.home);
	const switchedAnthCid = switchedFromFlat["active_connection"];
	assert.equal(typeof switchedAnthCid, "string");
	assert.notEqual(switchedAnthCid, "current");
	assert.equal("gateway" in switchedFromFlat, false);
	assert.equal(switchedFromFlat["provider"], "anthropic");
	assert.equal(switchedFromFlat["max_output_tokens"], 900);
	const switchedConns = switchedFromFlat["connections"] as Record<string, JsonObject>;
	assert.equal(switchedConns["current"]?.["name"], "Gateway");
	assert.deepEqual((switchedConns["current"]?.["config"] as JsonObject)["gateway"], flatGw);
	assert.equal((switchedConns["current"]?.["config"] as JsonObject)["max_output_tokens"], 900);

	// Activating conn:current in TUI restores the original flat gateway and switches back cleanly.
	await setFolderTrust(flatGwEnv.cwd, true, flatGwEnv.home);
	const flatGwSession = FreehandSession.open({ cwd: flatGwEnv.cwd, homeDir: flatGwEnv.home, surface: "tui", sandbox: "host" });
	assert.equal(
		await runInteractiveTui({
			session: flatGwSession,
			resumed: true,
			input: inputStream("/model conn:current\n/quit\n"),
			output: captureStream().stream,
		}),
		0,
	);
	assert.equal(readSettings(flatGwEnv.home)["active_connection"], "current");
	assert.deepEqual(readSettings(flatGwEnv.home)["gateway"], flatGw);
	assert.deepEqual(readSessionConfig(flatGwSession.sessionDir)["gateway"], flatGw);
	assert.equal(readSessionConfig(flatGwSession.sessionDir)["connection_id"], "current");

	// 3. Connections present without active_connection materializes top-level flat config before activating target.
	const uninitEnv = makeTempEnv(t, "fht-uninit-active-");
	const uninitGw: JsonObject = { api_base: "http://127.0.0.1:4400/v1", api_key_env: "GW_KEY" };
	writeSettings(
		{
			gateway: uninitGw,
			model: "gpt-6.1-sol",
			sandbox: "host",
			connections: {
				current: {
					name: "Existing Current",
					config: { provider: "openai-responses", api_key_env: "OPENAI_API_KEY", auth: "api_key", model: "gpt-6.1-sol" },
				},
				other: {
					name: "Other Anthropic",
					config: { provider: "anthropic", api_key_env: "ANTHROPIC_API_KEY", auth: "api_key", model: "claude-opus-5-5" },
				},
			},
		},
		uninitEnv.home,
	);
	await setFolderTrust(uninitEnv.cwd, true, uninitEnv.home);
	const uninitSession = FreehandSession.open({ cwd: uninitEnv.cwd, homeDir: uninitEnv.home, surface: "tui", sandbox: "host" });
	assert.equal(
		await runInteractiveTui({
			session: uninitSession,
			resumed: true,
			input: inputStream("/model conn:other\n/quit\n"),
			output: captureStream().stream,
		}),
		0,
	);
	const afterUninit = readSettings(uninitEnv.home);
	assert.equal(afterUninit["active_connection"], "other");
	const uninitConns = afterUninit["connections"] as Record<string, JsonObject>;
	assert.equal(Object.keys(uninitConns).length, 3);
	assert.equal(uninitConns["current"]?.["name"], "Existing Current");
	const materializedEntry = Object.values(uninitConns).find(
		(entry) => isJsonObject(entry["config"]) && isJsonObject(entry["config"]["gateway"]),
	);
	assert.ok(materializedEntry, "top-level flat gateway must be materialized under a fresh id without overwriting 'current'");
	assert.deepEqual((materializedEntry["config"] as JsonObject)["gateway"], uninitGw);

	// 4. 100-profile limit allows reusing an existing profile, rejects adding a 101st in CLI & TUI without mutating disk/session.
	const limitEnv = makeTempEnv(t, "fht-limit-");
	const limitAuth = new AuthStore(limitEnv.home);
	await limitAuth.setApiKey("DEEPSEEK_API_KEY", "ds-key");
	await setFolderTrust(limitEnv.cwd, true, limitEnv.home);
	const fullConnections: MutableJsonObject = {};
	for (let i = 0; i < MAX_SAVED_CONNECTIONS; i += 1) {
		fullConnections[`p${i}`] =
			i === 50
				? {
						name: "Saved Anthropic",
						config: {
							provider: "anthropic",
							api_base: "https://api.anthropic.com",
							api_key_env: "ANTHROPIC_API_KEY",
							auth: "api_key",
							model: "claude-sonnet-5-5",
						},
						models: ["claude-sonnet-5-5"],
					}
				: {
						name: `Profile ${i}`,
						config: {
							provider: "openai-chat",
							api_base: `http://127.0.0.1:${5000 + i}/v1`,
							auth: "none",
							model: `model-${i}`,
						},
					};
	}
	writeSettings(
		{
			provider: "openai-chat",
			api_base: "http://127.0.0.1:5000/v1",
			auth: "none",
			model: "model-0",
			sandbox: "host",
			active_connection: "p0",
			connections: fullConnections,
		},
		limitEnv.home,
	);

	// Reusing p50 at 100 profiles succeeds.
	const reuseRc = await runCli(["login", "anthropic", "--default"], {
		cwd: limitEnv.cwd,
		homeDir: limitEnv.home,
		stdin: inputStream("sk-ant-reuse\n"),
		stdout: captureStream().stream,
		stderr: captureStream().stream,
	});
	assert.equal(reuseRc, 0);
	assert.equal(readSettings(limitEnv.home)["active_connection"], "p50");
	assert.equal(readSettings(limitEnv.home)["model"], "claude-sonnet-5-5");
	assert.equal(Object.keys(readSettings(limitEnv.home)["connections"] as JsonObject).length, MAX_SAVED_CONNECTIONS);

	// Adding a 101st profile via CLI fails with exit code 2 and leaves config.json untouched.
	const rawBeforeLimitFail = readFileSync(settingsPath(limitEnv.home), "utf8");
	const errLimit = captureStream();
	const overRc = await runCli(["login", "deepseek", "--default"], {
		cwd: limitEnv.cwd,
		homeDir: limitEnv.home,
		stdin: inputStream("ds-over-limit\n"),
		stdout: captureStream().stream,
		stderr: errLimit.stream,
	});
	assert.equal(overRc, 2);
	assert.match(errLimit.text(), /At most 100 connections may be saved/);
	assert.equal(readFileSync(settingsPath(limitEnv.home), "utf8"), rawBeforeLimitFail);

	// Adding a 101st profile via TUI /model preset fails cleanly without mutating session or config.json.
	const limitSession = FreehandSession.open({
		cwd: limitEnv.cwd,
		homeDir: limitEnv.home,
		surface: "tui",
		sandbox: "host",
		overrides: { provider: "openai-responses", api_key_env: "OPENAI_API_KEY", auth: "api_key", model: "gpt-6.1-sol" },
	});
	const limitOut = captureStream();
	assert.equal(
		await runInteractiveTui({
			session: limitSession,
			resumed: true,
			input: inputStream("/model deepseek-v4-pro\n/quit\n"),
			output: limitOut.stream,
		}),
		0,
	);
	assert.match(limitOut.text(), /At most 100 connections may be saved/);
	assert.equal(limitSession.agent.cfg.provider, "openai-responses");
	assert.equal(limitSession.agent.cfg.model, "gpt-6.1-sol");
	assert.equal(readFileSync(settingsPath(limitEnv.home), "utf8"), rawBeforeLimitFail);

	// 5. Validation failures (missing active_connection at 100 profiles, bad provider, bad auth, missing model/api_base, missing id).
	assert.throws(
		() =>
			planSwitchProviderProfile(
				{ provider: "openai-responses", connections: fullConnections },
				{
					provider: "openai-chat",
					apiBase: "https://api.deepseek.com/v1",
					apiKeyEnv: "DEEPSEEK_API_KEY",
					auth: "api_key",
					model: "deepseek-v4-pro",
				},
			),
		SettingsError,
	);
	assert.throws(
		() => planActivateConnection({ active_connection: "a", connections: { a: { name: "A", config: { provider: "openai-responses", model: "gpt-6" } }, bad: { name: "Bad", config: { provider: "unknown-prov", model: "m" } } } }, "bad"),
		SettingsError,
	);
	assert.throws(
		() => planActivateConnection({ active_connection: "a", connections: { a: { name: "A", config: { provider: "openai-responses", model: "gpt-6" } }, bad: { name: "Bad", config: { provider: "openai-chat", api_base: "http://127.0.0.1:4000/v1" } } } }, "bad"),
		SettingsError,
	);
	assert.throws(
		() => planActivateConnection({ active_connection: "a", connections: { a: { name: "A", config: { provider: "openai-responses", model: "gpt-6" } } } }, "missing"),
		SettingsError,
	);

	// Nonexistent conn: in TUI prints error and does not set model to literal "conn:missing".
	const missOut = captureStream();
	assert.equal(
		await runInteractiveTui({
			session: limitSession,
			resumed: true,
			input: inputStream("/model conn:missing\n/quit\n"),
			output: missOut.stream,
		}),
		0,
	);
	assert.match(missOut.text(), /Connection missing not found/);
	assert.equal(limitSession.agent.cfg.model, "gpt-6.1-sol");

	// Gateway profile without explicit model still appears in availableModelItems.
	const gwNoModelEnv = makeTempEnv(t, "fht-gw-nomodel-");
	writeSettings(
		{
			provider: "openai-responses",
			model: "gpt-6.1-sol",
			sandbox: "host",
			active_connection: "oa",
			connections: {
				oa: { name: "OpenAI", config: { provider: "openai-responses", model: "gpt-6.1-sol" } },
				gw: { name: "Default GW", config: { gateway: { api_base: "http://127.0.0.1:4500/v1" } } },
			},
		},
		gwNoModelEnv.home,
	);
	const gwPickerSession = FreehandSession.open({ cwd: gwNoModelEnv.cwd, homeDir: gwNoModelEnv.home, surface: "tui", sandbox: "host" });
	assert.ok(availableModelItems(gwPickerSession).some((item) => item.id === "conn:gw"));
});

test(
	"interactive PTY TUI /login preserves active gateway profile and reuses matching saved profile with its model and whitelist",
	{ skip: !pythonAvailable && "Python 3 and a POSIX PTY are required", timeout: 25_000 },
	async (t) => {
		const { home, cwd } = makeTempEnv(t, "fht-pty-login-");
		await setFolderTrust(cwd, true, home);
		const gwCfg: JsonObject = {
			gateway: { api_base: "http://127.0.0.1:4600/v1", api_key_env: "LITELLM_API_KEY", accounts: { "claude-": "acct-pty" } },
			model: "gpt-6.1-sol",
			model_options: { "gpt-6.1-sol": { max_output_tokens: 4096 } },
		};
		const anthCfg: JsonObject = {
			provider: "anthropic",
			api_base: "https://api.anthropic.com",
			api_key_env: "ANTHROPIC_API_KEY",
			auth: "api_key",
			model: "claude-sonnet-5-5",
			max_output_tokens: 4096,
			cache_control_mode: "blocks",
		};
		writeSettings(
			{
				...gwCfg,
				active_connection: "gw-prod",
				sandbox: "host",
				connections: {
					"gw-prod": {
						name: "Company LiteLLM",
						config: gwCfg,
						models: ["gpt-6.1-sol", "claude-opus-5-5"],
					},
					"anth-work": {
						name: "Anthropic Work",
						config: anthCfg,
						models: ["claude-sonnet-5-5", "claude-opus-5-5"],
					},
				},
			},
			home,
		);
		const created = createSession({ cwd, homeDir: home, surface: "tui", sandbox: "host" });

		const live = spawnPtyTui(t, ["--resume", created.id], cwd, home);
		await live.see("\x1b[?2004h");

		// 1. /login -> Anthropic reuses anth-work and preserves gw-prod.
		const loginMark = live.output().length;
		live.send("/login\r");
		await live.see("Connect a model provider", loginMark);
		live.send("Anthropic\r");
		await live.see("Paste API key for Anthropic", loginMark);
		live.send("sk-ant-pty-fixture\r");
		await live.see("Saved ANTHROPIC_API_KEY and switched to", loginMark);

		const afterAnth = readSettings(home);
		assert.equal(afterAnth["active_connection"], "anth-work");
		assert.equal(afterAnth["model"], "claude-sonnet-5-5");
		assert.equal(afterAnth["max_output_tokens"], 4096);
		assert.equal(afterAnth["cache_control_mode"], "blocks");
		assert.equal("gateway" in afterAnth, false);
		const connsAfterAnth = afterAnth["connections"] as Record<string, JsonObject>;
		assert.equal(Object.keys(connsAfterAnth).length, 2);
		assert.deepEqual(connsAfterAnth["gw-prod"]?.["config"], gwCfg);
		assert.deepEqual(connsAfterAnth["gw-prod"]?.["models"], ["gpt-6.1-sol", "claude-opus-5-5"]);
		assert.deepEqual(connsAfterAnth["anth-work"]?.["models"], ["claude-sonnet-5-5", "claude-opus-5-5"]);

		const sessionAfterAnth = readSessionConfig(created.dir);
		assert.equal(sessionAfterAnth["connection_id"], "anth-work");
		assert.equal(sessionAfterAnth["provider"], "anthropic");
		assert.equal(sessionAfterAnth["model"], "claude-sonnet-5-5");
		assert.equal(sessionAfterAnth["gateway"], null);
		assert.equal(sessionAfterAnth["max_output_tokens"], 4096);

		// 2. /login -> DeepSeek creates a new profile while preserving both gw-prod and anth-work.
		const dsMark = live.output().length;
		live.send("/login\r");
		await live.see("Connect a model provider", dsMark);
		live.send("DeepSeek\r");
		await live.see("Paste API key for DeepSeek", dsMark);
		live.send("sk-ds-pty-fixture\r");
		await live.see("Saved DEEPSEEK_API_KEY and switched to", dsMark);

		live.send("/quit\r");
		assert.equal(await live.done, 0);

		const afterDs = readSettings(home);
		const dsCid = afterDs["active_connection"];
		assert.equal(typeof dsCid, "string");
		assert.notEqual(dsCid, "gw-prod");
		assert.notEqual(dsCid, "anth-work");
		const connsAfterDs = afterDs["connections"] as Record<string, JsonObject>;
		assert.equal(Object.keys(connsAfterDs).length, 3);
		assert.deepEqual(connsAfterDs["gw-prod"]?.["config"], gwCfg);
		assert.deepEqual(connsAfterDs["anth-work"]?.["config"], anthCfg);
		assert.deepEqual(connsAfterDs["anth-work"]?.["models"], ["claude-sonnet-5-5", "claude-opus-5-5"]);
		assert.equal(readSessionConfig(created.dir)["connection_id"], dsCid);
		assert.equal(readSessionConfig(created.dir)["model"], "deepseek-v4-pro");
	},
);

test(
	"CLI ChatGPT OAuth login --default reuses existing ChatGPT profile and preserves gateway and API-key profiles",
	{ skip: !pythonAvailable && "Python 3 and a POSIX PTY are required", timeout: 20_000 },
	async (t) => {
		const { home, cwd } = makeTempEnv(t, "fht-oauth-default-");
		let nonce = "";
		let issuer = "";
		const oauthServer = createServer((_req, res) => {
			const claims = {
				sub: "fixture-user",
				aud: "fixture-client",
				iss: issuer,
				nonce,
				exp: Math.ceil(Date.now() / 1000) + 120,
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id_token: `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`,
					access_token: "test-access",
					refresh_token: "test-refresh",
					expires_in: 60,
					scope: "openid chatgpt.tokens.use.direct",
				}),
			);
		});
		await new Promise<void>((resolvePromise) => oauthServer.listen(0, "127.0.0.1", resolvePromise));
		t.after(() => new Promise<void>((resolvePromise) => oauthServer.close(() => resolvePromise())));
		const addr = oauthServer.address();
		assert.ok(addr && typeof addr !== "string");
		issuer = `http://127.0.0.1:${addr.port}`;

		const gwCfg: JsonObject = {
			gateway: { api_base: "http://127.0.0.1:4700/v1", api_key_env: "LITELLM_API_KEY" },
			model: "gpt-6.1-sol",
		};
		const chatgptCfg: JsonObject = {
			provider: "openai-responses",
			api_base: "https://api.openai.com/v1",
			api_key_env: "OPENAI_API_KEY",
			auth: "chatgpt",
			model: "gpt-6-astra",
		};
		writeSettings(
			{
				...gwCfg,
				active_connection: "gw-prod",
				sandbox: "host",
				connections: {
					"gw-prod": { name: "LiteLLM", config: gwCfg, models: ["gpt-6.1-sol"] },
					"chatgpt-plan": { name: "ChatGPT Plan", config: chatgptCfg, models: ["gpt-6-astra"] },
				},
			},
			home,
		);

		const live = spawnPtyTui(t, ["login", "--default", "--no-browser", "--port", "0"], cwd, home, {
			FREEHANDTS_AUTH_BASE: issuer,
		});
		await live.see("code_challenge_method=S256");
		const link = live.output().match(/http:\/\/127\.0\.0\.1:\d+\/api\/accounts\/authorize\?[^\s]+/)?.[0];
		assert.ok(link);
		const params = new URL(link).searchParams;
		nonce = params.get("nonce")!;
		const redirect = new URL(params.get("redirect_uri")!);
		redirect.search = new URLSearchParams({
			code: "test-code",
			state: params.get("state")!,
			client_id: "fixture-client",
		}).toString();
		assert.ok((await fetch(redirect)).ok);
		assert.equal(await live.done, 0);
		assert.match(live.output(), /New sessions now default to ChatGPT\./);

		const after = readSettings(home);
		assert.equal(after["active_connection"], "chatgpt-plan");
		assert.equal(after["auth"], "chatgpt");
		assert.equal(after["model"], "gpt-6-astra");
		assert.equal("gateway" in after, false);
		const conns = after["connections"] as Record<string, JsonObject>;
		assert.equal(Object.keys(conns).length, 2);
		assert.deepEqual(conns["gw-prod"]?.["config"], gwCfg);
		assert.deepEqual(conns["gw-prod"]?.["models"], ["gpt-6.1-sol"]);
		assert.deepEqual(conns["chatgpt-plan"]?.["models"], ["gpt-6-astra"]);
	},
);

test("switching connections preserves extension fields and explicit empty model lists", () => {
	const config = { provider: "anthropic", auth: "api_key", model: "custom" };
	const a = { name: "Work", config: { ...config, custom_setting: 42 }, models: [], color: "blue" };
	const b = { name: "Home", config: { provider: "gemini" }, tags: ["private"] };
	const data = { ...config, active_connection: "a", connections: { a, b } };
	const switched = planActivateConnection(data, "b");
	const restored = planSwitchProviderProfile(switched.nextSettings, { provider: "anthropic" });
	assert.equal(restored.connectionId, "a");
	assert.deepEqual(restored.nextSettings["connections"], data.connections);
});
