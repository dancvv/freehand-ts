import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	Agent,
	COPILOT_CONNECTION,
	COPILOT_SDK_VERSION,
	convertTranscript,
	getProvider,
	HostBashExecutor,
	parseAgentConfig,
	type JsonObject,
} from "@freehandts/core";
import {
	credentialsProblem,
	defaultDeniedReadPaths,
	loadSettings,
	newSessionConfig,
	saveLoginConnection,
} from "@freehandts/host";
import { saidItem } from "@freehandts/sdk";
import { runCli } from "../../packages/cli/dist/cli.js";

function installFixtureSdk(home: string, moduleSource: string): void {
	const pkgDir = join(home, "integrations", "copilot", "node_modules", "@microsoft", "copilot-sdk");
	const distDir = join(pkgDir, "dist");
	mkdirSync(distDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({
			name: "@microsoft/copilot-sdk",
			version: COPILOT_SDK_VERSION,
			type: "module",
			exports: { ".": { import: { default: "./dist/index.js" } } },
		}),
		"utf8",
	);
	writeFileSync(join(distDir, "index.js"), moduleSource, "utf8");
}

function captureStream(): { readonly stream: Writable; readonly text: () => string } {
	let buf = "";
	const stream = new Writable({
		write(chunk, _enc, cb) {
			buf += chunk.toString("utf8");
			cb();
		},
	});
	return { stream, text: () => buf };
}

test("Copilot keeps editable chat history and tool results when changing formats", () => {
	const history: JsonObject[] = [
		{ role: "user", content: "read the file" },
		{
			role: "assistant",
			content: "Reading",
			tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"pwd"}' } }],
		},
		{ role: "tool", tool_call_id: "call_1", content: "/workspace" },
	];
	assert.deepEqual(convertTranscript(history, "openai-chat", "copilot"), history);
	const responses = convertTranscript(history, "copilot", "openai-responses");
	const roundTrip = convertTranscript(responses, "openai-responses", "copilot");
	assert.equal(roundTrip.at(-1)?.["tool_call_id"], "call_1");
	assert.deepEqual(getProvider("copilot").openCalls(roundTrip), []);
	assert.deepEqual(saidItem("copilot", "hello"), { role: "assistant", content: "hello" });
});

test("Copilot profile uses the optional SDK without replacing the current connection and denies sandbox reads", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-copilot-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	await saveLoginConnection(
		"local",
		"Local",
		{ provider: "openai-chat", model: "local", auth: "none", api_base: "http://localhost/v1" },
		true,
		home,
	);
	await saveLoginConnection("copilot", "GitHub Copilot", COPILOT_CONNECTION, false, home);
	assert.equal(newSessionConfig(home, { homeDir: home, interactive: false })["model"], "local");
	await saveLoginConnection("copilot", "GitHub Copilot", COPILOT_CONNECTION, true, home);
	const config = newSessionConfig(home, { homeDir: home, interactive: false });
	assert.equal(config["model"], "auto");
	assert.match(credentialsProblem(config, home) ?? "", /@microsoft\/copilot-sdk/);
	assert.equal(parseAgentConfig({ provider: "copilot" }).api_base, COPILOT_CONNECTION.api_base);
	assert.ok(defaultDeniedReadPaths(home).includes(join(home, "copilot-sdk")));
	for (const option of [
		{ api_base: "https://example.com" },
		{ auth: "chatgpt" },
		{ request_extra: { tools: [] } },
		{ max_output_tokens: 1 },
		{ gateway: { api_base: "https://example.com" } },
	]) {
		assert.throws(() => parseAgentConfig({ ...COPILOT_CONNECTION, ...option }), /Copilot/);
	}
});

function installToolRoundTripSdk(home: string, stateKey: string, command: string): void {
	installFixtureSdk(
		home,
		`
const state = { turn: 0, importedByTurn: [], envSnapshots: [], toolHandlers: [], models: [], listCalls: 0 };
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = {
	forSpawnedStdio(opts) {
		state.envSnapshots.push({ ...opts.env });
		return { kind: "spawned-stdio", ...opts };
	},
};
export class CopilotClient {
	constructor(opts) { this.opts = opts; }
	async getAuthStatus() {
		const tok = this.opts.runtime.env.COPILOT_GITHUB_TOKEN || "";
		return { isAuthenticated: Boolean(tok), login: tok ? "env-user" : "" };
	}
	async listModels() { state.listCalls++; return [{ id: "auto", name: "Auto" }, { id: "fixture-model", name: "Fixture model" }]; }
	async createSession(cfg) {
		state.models.push(cfg.model);
		state.toolHandlers.push((cfg.tools?.definitions || []).map((t) => typeof t.handler));
		let imported = [];
		const handlers = [];
		return {
			sessionId: "turn-sess-" + state.turn,
			on(fn) { handlers.push(fn); return () => {}; },
			async abort() {},
			rpc: {
				managedSettings: {
					async refresh() {
						return { failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, deviceManaged: false, serverManaged: false, source: "none" };
					},
				},
				history: {
					async importConversation(req) {
						imported = req.events;
						state.importedByTurn.push(imported);
					},
				},
				async sendMessages() {
					state.turn += 1;
					const emit = (ev) => { for (const h of [...handlers]) h(ev); };
					emit({ type: "assistant.turn_start", data: { turnId: String(state.turn) } });
					const toolResult = imported.find((ev) => ev.type === "tool.execution_complete");
					if (!toolResult) {
						emit({
							type: "assistant.message",
							data: {
								messageId: "m1",
								content: "Checking echo.",
								toolRequests: [{ toolCallId: "bash_call_1", name: "bash", arguments: { command: ${JSON.stringify(command)} } }],
							},
						});
						emit({ type: "assistant.usage", data: { inputTokens: 10, outputTokens: 5, finishReason: "tool_calls" } });
					} else {
						const reply = "Verified: " + toolResult.data.result.content.trim();
						emit({ type: "assistant.message_delta", data: { deltaContent: reply } });
						emit({ type: "assistant.message", data: { messageId: "m2", content: reply } });
						emit({ type: "assistant.usage", data: { inputTokens: 20, outputTokens: 8, finishReason: "stop" } });
					}
					emit({ type: "session.idle", data: {} });
					return { messageIds: [] };
				},
			},
		};
	}
	async deleteSession() {}
	async stop() { return []; }
	async forceStop() {}
}
`,
	);
}

test("Copilot Agent routes bash tool execution strictly through FreeHandTS and imports tool results on turn 2", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-copilot-agent-home-"));
	const sessionDir = mkdtempSync(join(tmpdir(), "fht-copilot-agent-sess-"));
	const workdir = mkdtempSync(join(tmpdir(), "fht-copilot-agent-work-"));
	const stateKey = "__fhCopilotAgentState";
	const prevToken = process.env["COPILOT_GITHUB_TOKEN"];
	process.env["COPILOT_GITHUB_TOKEN"] = "ghu_fixture_env_token_only";
	t.after(() => {
		delete (globalThis as Record<string, unknown>)[stateKey];
		if (prevToken === undefined) delete process.env["COPILOT_GITHUB_TOKEN"];
		else process.env["COPILOT_GITHUB_TOKEN"] = prevToken;
		rmSync(home, { recursive: true, force: true });
		rmSync(sessionDir, { recursive: true, force: true });
		rmSync(workdir, { recursive: true, force: true });
	});

	installToolRoundTripSdk(home, stateKey, "echo copilot-tool-ok");

	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({ ...COPILOT_CONNECTION, workdir }),
		"utf8",
	);
	const agent = new Agent({
		sessionDir,
		homeDir: home,
		bashExecutor: new HostBashExecutor(),
		logToStderr: false,
	});
	agent.start();
	const result = await agent.submit("Run echo copilot-tool-ok");
	assert.equal(result.status, "replied");
	assert.match(result.summary, /Verified: .*copilot-tool-ok/s);

	const state = (globalThis as Record<string, unknown>)[stateKey] as {
		turn: number;
		importedByTurn: Array<Array<{ type: string; data?: Record<string, unknown> }>>;
		envSnapshots: Array<Record<string, string>>;
		toolHandlers: string[][];
	};
	assert.equal(state.turn, 2);
	assert.deepEqual(state.toolHandlers, [["undefined"], ["undefined"]], "SDK tool definitions must have no handlers");
	assert.equal(state.envSnapshots[0]?.["COPILOT_GITHUB_TOKEN"], "ghu_fixture_env_token_only");

	const turn2History = state.importedByTurn[1] ?? [];
	const toolResultEvent = turn2History.find((ev) => ev.type === "tool.execution_complete");
	assert.ok(toolResultEvent, "Turn 2 must import the tool execution result from FreeHandTS");
	assert.equal(toolResultEvent.data?.["toolCallId"], "bash_call_1");
	assert.match(String((toolResultEvent.data?.["result"] as Record<string, unknown>)?.["content"] ?? ""), /copilot-tool-ok/);

	// Env token must NEVER be written into auth.json or copilot-status.json.
	assert.equal(existsSync(join(home, "auth.json")), false);
	const statusRaw = readFileSync(join(home, "copilot-status.json"), "utf8");
	assert.equal(statusRaw.includes("ghu_fixture_env_token_only"), false);
});

test("CLI check uses the Copilot SDK account for service, provider and saved connection diagnostics", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-copilot-check-"));
	const cwd = join(home, "project");
	mkdirSync(cwd);
	const stateKey = "__fhCopilotCheckState";
	const previousToken = process.env["COPILOT_GITHUB_TOKEN"];
	process.env["COPILOT_GITHUB_TOKEN"] = "fixture-check-account";
	t.after(() => {
		if (previousToken === undefined) delete process.env["COPILOT_GITHUB_TOKEN"];
		else process.env["COPILOT_GITHUB_TOKEN"] = previousToken;
		delete (globalThis as Record<string, unknown>)[stateKey];
		rmSync(home, { recursive: true, force: true });
	});

	installToolRoundTripSdk(home, stateKey, "echo freehandts-check && cat check_token.txt");
	await saveLoginConnection("work", "Work", {
		provider: "openai-chat", api_base: "http://localhost/v1", auth: "none", model: "local",
	}, true, home);
	const check = async (args: string[]) => {
		const stdout = captureStream();
		const stderr = captureStream();
		const status = await runCli(["check", ...args, "--sandbox", "host"], {
			cwd, homeDir: home, stdin: new PassThrough(), stdout: stdout.stream, stderr: stderr.stream,
		});
		return { status, stdout: stdout.text(), stderr: stderr.text() };
	};
	const modelCache = join(home, "models.json");
	const cached = JSON.stringify({ models: { local: { context_window: 4096 } } });
	writeFileSync(modelCache, cached);
	const initial = readFileSync(join(home, "config.json"), "utf8");
	const first = await check(["copilot"]);
	assert.equal(first.status, 0, first.stderr + first.stdout);
	assert.match(first.stdout, /model for the run: auto/);
	assert.equal(readFileSync(join(home, "config.json"), "utf8"), initial);

	await saveLoginConnection("octo", "Team Copilot", { ...COPILOT_CONNECTION, model: "fixture-model" }, false, home);
	const settings = readFileSync(join(home, "config.json"), "utf8");
	for (const args of [["copilot"], ["--provider", "copilot"], ["conn:octo"]]) {
		const result = await check(args);
		assert.equal(result.status, 0, result.stderr + result.stdout);
		assert.match(result.stdout, /Cost notice: .*GitHub Copilot account/);
		assert.match(result.stdout, /2 models listed .*auto, fixture-model/);
		assert.match(result.stdout, /model for the run: fixture-model/);
		assert.match(result.stdout, /follow-up turn after tool result echoed check token \(2 model calls\)/);
		assert.match(result.stdout, /All checks passed/);
	}
	const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
	const output = execFileSync(process.execPath, [cli, "--provider", "copilot", "check", "--sandbox", "host"], {
		cwd, env: { ...process.env, FREEHANDTS_HOME: home }, encoding: "utf8", timeout: 30_000,
	});
	assert.match(output, /model for the run: fixture-model/);
	assert.match(output, /All checks passed/);

	const state = (globalThis as Record<string, unknown>)[stateKey] as {
		turn: number;
		models: string[];
		listCalls: number;
		envSnapshots: Record<string, string>[];
	};
	assert.deepEqual(state.models, ["auto", "auto", ...Array<string>(6).fill("fixture-model")]);
	assert.ok(state.listCalls >= 4);
	assert.ok(state.envSnapshots.every((env) => env["COPILOT_GITHUB_TOKEN"] === "fixture-check-account"));
	for (const args of [
		["copilot", "--api-base", "https://example.test"],
		["copilot", "--api-key-env", "OTHER_ACCOUNT"],
		["copilot", "--provider", "openai-chat"],
		["conn:work", "--provider", "copilot"],
	]) {
		const result = await check(args);
		assert.equal(result.status, 2, result.stderr + result.stdout);
		assert.match(result.stderr, /Copilot|different providers/);
	}
	assert.equal(state.turn, 8);
	assert.equal(readFileSync(join(home, "config.json"), "utf8"), settings);
	assert.equal(readFileSync(modelCache, "utf8"), cached);
	assert.equal(existsSync(join(home, "sessions")), false);
});

test("CLI login/status/models/logout copilot enforces consent before device auth or plaintext SDK state", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-copilot-cli-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "fht-copilot-cli-cwd-"));
	const stateKey = "__fhCopilotCliState";
	t.after(() => {
		delete (globalThis as Record<string, unknown>)[stateKey];
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	installFixtureSdk(
		home,
		`
const state = { authed: false, login: "", beginCalls: 0, advanceReqs: [] };
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	async start() {}
	async getAuthStatus() { return { isAuthenticated: state.authed, login: state.login }; }
	async listModels() { return [{ id: "auto", name: "Auto" }, { id: "gpt-5.4", name: "GPT-5.4" }]; }
	rpc = { account: { async logoutCurrent() { state.authed = false; state.login = ""; } } };
	internalRpc = {
		account: {
			deviceCodeLogin: {
				async begin() {
					state.beginCalls += 1;
					return { flowId: "cli-flow", step: { kind: "device-code", verificationUri: "https://github.com/login/device", userCode: "CLI-9999" } };
				},
				async advance(req) {
					state.advanceReqs.push({ ...req });
					if (req.allowPlaintext === true) {
						state.authed = true;
						state.login = "cli-octo";
						return { kind: "completed", result: { status: "completed" } };
					}
					return { kind: "completed", result: { status: "needs-plaintext-consent" } };
				},
				async cancel() {},
			},
		},
	};
	async stop() { return []; }
	async forceStop() {}
}
`,
	);

	// 1. Non-TTY login without --allow-plaintext refuses BEFORE creating copilot-sdk/ or calling begin().
	const out1 = captureStream();
	const err1 = captureStream();
	const rc1 = await runCli(["login", "copilot", "--no-browser"], {
		stdin: new PassThrough(),
		stdout: out1.stream,
		stderr: err1.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc1, 1);
	assert.match(err1.text(), /--allow-plaintext/);
	assert.equal(existsSync(join(home, "copilot-sdk")), false);
	assert.equal((globalThis as Record<string, unknown>)[stateKey], undefined);

	// 2. Login with --allow-plaintext --no-browser --default succeeds and persists connection.
	const out2 = captureStream();
	const err2 = captureStream();
	const rc2 = await runCli(["login", "copilot", "--allow-plaintext", "--no-browser", "--default"], {
		stdin: new PassThrough(),
		stdout: out2.stream,
		stderr: err2.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc2, 0, err2.text());
	assert.match(err2.text(), /https:\/\/github\.com\/login\/device/);
	assert.match(err2.text(), /CLI-9999/);
	assert.match(out2.text(), /Signed in with GitHub Copilot as cli-octo/);

	const settings = loadSettings(home);
	assert.equal(settings["provider"], "copilot");
	assert.equal(settings["model"], "auto");
	assert.equal(settings["active_connection"], "copilot");

	// 3. Status copilot reports signed-in account.
	const out3 = captureStream();
	const err3 = captureStream();
	const rc3 = await runCli(["status", "copilot"], {
		stdin: new PassThrough(),
		stdout: out3.stream,
		stderr: err3.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc3, 0);
	assert.match(out3.text(), /GitHub Copilot: cli-octo/);

	// 4. Models --provider copilot lists SDK models.
	const out4 = captureStream();
	const err4 = captureStream();
	const rc4 = await runCli(["models", "--provider", "copilot"], {
		stdin: new PassThrough(),
		stdout: out4.stream,
		stderr: err4.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc4, 0, err4.text());
	assert.match(out4.text(), /gpt-5\.4/);

	// 5. Logout copilot signs out cleanly.
	const out5 = captureStream();
	const err5 = captureStream();
	const rc5 = await runCli(["logout", "copilot"], {
		stdin: new PassThrough(),
		stdout: out5.stream,
		stderr: err5.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc5, 0, err5.text());
	assert.match(out5.text(), /Signed out of GitHub Copilot/);

	const out6 = captureStream();
	const err6 = captureStream();
	const rc6 = await runCli(["status", "copilot"], {
		stdin: new PassThrough(),
		stdout: out6.stream,
		stderr: err6.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc6, 1);
	assert.match(out6.text(), /GitHub Copilot: signed out/);
});
