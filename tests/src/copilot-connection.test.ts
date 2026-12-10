import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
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
	createSession,
	credentialsProblem,
	defaultDeniedReadPaths,
	loadSettings,
	newSessionConfig,
	readSessionConfig,
	saveLoginConnection,
	setFolderTrust,
	writeSettings,
} from "@freehandts/host";
import { saidItem } from "@freehandts/sdk";
import { runCli } from "../../packages/cli/dist/cli.js";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_BIN = join(ROOT_DIR, "packages", "cli", "dist", "bin.js");
const pythonAvailable =
	process.platform !== "win32" &&
	spawnSync("python3", ["-c", "import pty, select, termios"], { stdio: "ignore" }).status === 0;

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

function gatewayAndCopilot() {
	const gateway = { api_base: "http://127.0.0.1:4900/v1", api_key_env: "GATEWAY_KEY" };
	const gw = { gateway, model: "gateway-model" };
	return {
		...gw, active_connection: "copilot", sandbox: "host",
		connections: {
			copilot: { name: "Gateway", config: gw, models: ["gateway-model"] },
			octo: { name: "Team Copilot", config: { ...COPILOT_CONNECTION, model: "gpt-5.4" }, models: ["gpt-5.4"] },
		},
	};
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
	assert.equal(existsSync(join(home, "copilot-sdk")), false);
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

test("CLI fht login copilot reuses verified env token or existing account without re-asking consent, supports --new-account, and survives missing browser opener", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-copilot-reuse-home-"));
	const cwd = mkdtempSync(join(tmpdir(), "fht-copilot-reuse-cwd-"));
	const stateKey = "__fhCopilotReuseState";
	const prevToken = process.env["COPILOT_GITHUB_TOKEN"];
	const prevPath = process.env["PATH"];
	delete process.env["COPILOT_GITHUB_TOKEN"];
	t.after(() => {
		delete (globalThis as Record<string, unknown>)[stateKey];
		if (prevToken === undefined) delete process.env["COPILOT_GITHUB_TOKEN"];
		else process.env["COPILOT_GITHUB_TOKEN"] = prevToken;
		if (prevPath === undefined) delete process.env["PATH"];
		else process.env["PATH"] = prevPath;
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	installFixtureSdk(
		home,
		`
import {writeFileSync} from "node:fs";
import {join} from "node:path";
const state = { savedAuthed: false, savedLogin: "", beginCalls: 0, accountIndex: 0 };
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	constructor(opts) { this.opts = opts; }
	async start() {}
	async getAuthStatus() {
		const tok = this.opts.runtime.env.COPILOT_GITHUB_TOKEN || "";
		if (tok === "ghu_valid_env") return { isAuthenticated: true, login: "env-octo" };
		if (tok === "ghu_invalid_env") return { isAuthenticated: false, login: "" };
		return { isAuthenticated: state.savedAuthed, login: state.savedLogin };
	}
	rpc = { account: { async logoutCurrent() { state.savedAuthed = false; state.savedLogin = ""; } } };
	internalRpc = {
		account: {
			deviceCodeLogin: {
				async begin() {
					state.beginCalls += 1;
					state.accountIndex += 1;
					return {
						flowId: "reuse-flow-" + state.beginCalls,
						step: { kind: "device-code", verificationUri: "https://github.com/login/device", userCode: "OPNR-1234" },
					};
				},
				async advance(req) {
					if (req.allowPlaintext === true) {
						state.savedAuthed = true;
						state.savedLogin = "acct-" + state.accountIndex;
						writeFileSync(join(${JSON.stringify(home)}, "copilot-sdk", "fixture-account.json"), "{}");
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

	// 1. Valid env token: non-interactive `fht login copilot --default` (no --allow-plaintext) reuses it without creating copilot-sdk/ or calling begin().
	const original = gatewayAndCopilot();
	writeSettings(original, home);
	process.env["COPILOT_GITHUB_TOKEN"] = "ghu_valid_env";
	const out1 = captureStream();
	const err1 = captureStream();
	const rc1 = await runCli(["login", "copilot", "--default"], {
		stdin: new PassThrough(),
		stdout: out1.stream,
		stderr: err1.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc1, 0, err1.text());
	assert.match(out1.text(), /Signed in with GitHub Copilot as env-octo/);
	assert.equal(existsSync(join(home, "copilot-sdk")), false, "Env token reuse must not create copilot-sdk/");
	const state = (globalThis as Record<string, unknown>)[stateKey] as { beginCalls: number; savedAuthed: boolean; savedLogin: string };
	assert.equal(state.beginCalls, 0);
	assert.equal(loadSettings(home)["active_connection"], "octo");
	assert.equal(loadSettings(home)["model"], "gpt-5.4");
	assert.deepEqual(loadSettings(home)["connections"], original.connections);
	writeSettings(original, home);

	// 2. Invalid env token: non-interactive `fht login copilot --default` (no --allow-plaintext) rejects and still does not create copilot-sdk/.
	process.env["COPILOT_GITHUB_TOKEN"] = "ghu_invalid_env";
	const out2 = captureStream();
	const err2 = captureStream();
	const rc2 = await runCli(["login", "copilot", "--default"], {
		stdin: new PassThrough(),
		stdout: out2.stream,
		stderr: err2.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc2, 1);
	assert.match(err2.text(), /--allow-plaintext/);
	assert.equal(existsSync(join(home, "copilot-sdk")), false);
	assert.equal(state.beginCalls, 0);
	delete process.env["COPILOT_GITHUB_TOKEN"];

	// 3. First real device login WITHOUT --no-browser when PATH="" (missing browser opener): keeps URL/code on stderr and completes cleanly!
	process.env["PATH"] = "";
	const out3 = captureStream();
	const err3 = captureStream();
	const rc3 = await runCli(["login", "copilot", "--allow-plaintext", "--default"], {
		stdin: new PassThrough(),
		stdout: out3.stream,
		stderr: err3.stream,
		cwd,
		homeDir: home,
	});
	if (prevPath === undefined) delete process.env["PATH"];
	else process.env["PATH"] = prevPath;
	assert.equal(rc3, 0, err3.text());
	assert.match(err3.text(), /https:\/\/github\.com\/login\/device/);
	assert.match(err3.text(), /OPNR-1234/);
	assert.match(out3.text(), /Signed in with GitHub Copilot as acct-1/);
	assert.equal(state.beginCalls, 1);
	assert.equal(existsSync(join(home, "copilot-sdk")), true);

	// 4. Repeat non-interactive `fht login copilot --default` (no --allow-plaintext) reuses existing verified account without consent or device auth.
	const out4 = captureStream();
	const err4 = captureStream();
	const rc4 = await runCli(["login", "copilot", "--default"], {
		stdin: new PassThrough(),
		stdout: out4.stream,
		stderr: err4.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc4, 0, err4.text());
	assert.match(out4.text(), /Signed in with GitHub Copilot as acct-1/);
	assert.equal(state.beginCalls, 1, "Repeat login must not re-open device auth");
	assert.deepEqual(loadSettings(home)["connections"], original.connections);
	writeSettings(original, home);

	// 5. Explicit account switch `--new-account` still requires consent and starts a fresh device auth flow.
	const out5 = captureStream();
	const err5 = captureStream();
	const rc5 = await runCli(["login", "copilot", "--new-account", "--no-browser"], {
		stdin: new PassThrough(),
		stdout: out5.stream,
		stderr: err5.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc5, 1);
	assert.match(err5.text(), /--allow-plaintext/);
	assert.equal(state.beginCalls, 1);

	const out6 = captureStream();
	const err6 = captureStream();
	const rc6 = await runCli(["login", "copilot", "--new-account", "--allow-plaintext", "--no-browser"], {
		stdin: new PassThrough(),
		stdout: out6.stream,
		stderr: err6.stream,
		cwd,
		homeDir: home,
	});
	assert.equal(rc6, 0, err6.text());
	assert.match(out6.text(), /Signed in with GitHub Copilot as acct-2/);
	assert.equal(state.beginCalls, 2);
	const saved = loadSettings(home);
	assert.equal(saved["active_connection"], "copilot");
	assert.deepEqual(saved["gateway"], original.gateway);
	assert.deepEqual(saved["connections"], original.connections);
});

function spawnPtyTui(t: TestContext, args: readonly string[], cwd: string, homeDir: string) {
	const py = [
		"import fcntl, os, pty, select, struct, sys, termios",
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
		"        sys.exit(os.waitstatus_to_exitcode(status))",
		"_, status = os.waitpid(pid, 0)",
		"sys.exit(os.waitstatus_to_exitcode(status))",
	].join("\n");
	const child = spawn("python3", ["-u", "-c", py, process.execPath, CLI_BIN, ...args], {
		cwd,
		env: { ...process.env, FREEHANDTS_HOME: homeDir, FREEHANDTS_NO_SYSTEM_PROXY: "1", TERM: "xterm-256color" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let buf = "";
	child.stdout.on("data", (d: Buffer) => { buf += d.toString("utf8"); });
	child.stderr.on("data", (d: Buffer) => { buf += d.toString("utf8"); });
	const done = new Promise<number | null>((resolveDone) => child.once("close", (code) => resolveDone(code)));
	t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
	return {
		output: () => buf,
		send: (text: string) => { child.stdin.write(text); },
		see: async (needle: string, from = 0, timeoutMs = 10_000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (buf.slice(from).includes(needle)) return;
				await wait(25);
			}
			assert.fail(`Expected PTY output to contain ${JSON.stringify(needle)}; slice=${JSON.stringify(buf.slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""))}`);
		},
		done,
	};
}

test(
	"interactive PTY TUI /login GitHub Copilot enforces initial consent, reuses verified account without re-asking, and supports explicit switch",
	{ skip: !pythonAvailable && "Python 3 and a POSIX PTY are required", timeout: 25_000 },
	async (t) => {
		const home = mkdtempSync(join(tmpdir(), "fht-copilot-tui-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "fht-copilot-tui-cwd-"));
		t.after(() => {
			rmSync(home, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		});

		const logFile = join(home, "sdk-events.log");
		installFixtureSdk(
			home,
			`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const logFile = ${JSON.stringify(logFile)};
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	constructor(o) {
		this.authFile = join(o.runtime.baseDirectory, "tui-auth.json");
		const authFile = this.authFile;
		this.internalRpc = {
			account: {
				deviceCodeLogin: {
					async begin() {
						const count = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length + 1 : 1;
						appendFileSync(logFile, "begin-" + count + "\\n");
						return { flowId: "tui-flow-" + count, step: { kind: "device-code", verificationUri: "https://github.com/login/device", userCode: "TUI-000" + count } };
					},
					async advance(req) {
						const count = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length : 1;
						if (req.allowPlaintext === true) {
							writeFileSync(authFile, JSON.stringify({ isAuthenticated: true, login: "tui-user-" + count }));
							return { kind: "completed", result: { status: "completed" } };
						}
						return { kind: "completed", result: { status: "needs-plaintext-consent" } };
					},
					async cancel() {},
				},
			},
		};
	}
	async start() {}
	async getAuthStatus() {
		return existsSync(this.authFile) ? JSON.parse(readFileSync(this.authFile, "utf8")) : { isAuthenticated: false, login: "" };
	}
	async stop() { return []; }
	async forceStop() {}
}
`,
		);

		await setFolderTrust(cwd, true, home);
		const original = gatewayAndCopilot();
		writeSettings(original, home);
		const created = createSession({ cwd, homeDir: home, surface: "tui", sandbox: "host" });
		const live = spawnPtyTui(t, ["--resume", created.id], cwd, home);
		await live.see("\x1b[?2004h");

		// 1. Decline consent on first login -> nothing saved, copilot-sdk/ NOT created.
		const m1 = live.output().length;
		live.send("/login\r");
		await live.see("Connect a model provider", m1);
		live.send("GitHub Copilot\r");
		await live.see("Keep the sign-in in that file?", m1);
		live.send("n\r");
		await live.see("Nothing was saved.", m1);
		assert.equal(existsSync(join(home, "copilot-sdk")), false);
		assert.equal(existsSync(logFile), false);

		// 2. Accept consent on first login -> device code shown, completes as tui-user-1.
		const m2 = live.output().length;
		live.send("/login\r");
		await live.see("Connect a model provider", m2);
		live.send("GitHub Copilot\r");
		await live.see("Keep the sign-in in that file?", m2);
		live.send("y\r");
		await live.see("TUI-0001", m2);
		await live.see("Connected to", m2);
		assert.equal(readSessionConfig(created.dir)["provider"], "copilot");
		assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1);

		// 3. Repeat /login -> Copilot offers reuse; selecting "Use current GitHub Copilot account" skips consent & device auth!
		const m3 = live.output().length;
		live.send("/login\r");
		await live.see("Connect a model provider", m3);
		live.send("GitHub Copilot\r");
		await live.see("GitHub Copilot is already authenticated", m3);
		live.send("\r");
		await live.see("Connected to", m3);
		assert.equal(live.output().slice(m3).includes("Keep the sign-in in that file?"), false);
		assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1);

		// 4. Explicit switch account -> asks consent again and runs begin-2!
		const m4 = live.output().length;
		live.send("/login\r");
		await live.see("Connect a model provider", m4);
		live.send("GitHub Copilot\r");
		await live.see("GitHub Copilot is already authenticated", m4);
		live.send("different\r");
		await live.see("Keep the sign-in in that file?", m4);
		live.send("y\r");
		await live.see("TUI-0002", m4);
		await live.see("Connected to", m4);
		assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 2);
		assert.equal(readSessionConfig(created.dir)["model"], "gpt-5.4");
		assert.equal(loadSettings(home)["active_connection"], "octo");
		assert.deepEqual(loadSettings(home)["connections"], original.connections);

		live.send("/quit\r");
		assert.equal(await live.done, 0);
	},
);
