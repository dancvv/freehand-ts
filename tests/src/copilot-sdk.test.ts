import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { DEFAULT_CONFIG, toolSpecs, type JsonObject, type StreamEvent } from "@freehandts/core";
import {
	buildCopilotEnv,
	checkManagedPolicy,
	convertTranscriptToCopilotEvents,
	COPILOT_SDK_VERSION,
	copilotAvailable,
	CopilotError,
	copilotExistingStatus,
	copilotHasSavedState,
	copilotInstallHint,
	copilotLogin,
	copilotLogout,
	copilotModels,
	copilotReady,
	copilotStatus,
	copilotStoragePath,
	copilotTurn,
	hasCopilotEnvToken,
	readCachedCopilotStatus,
} from "../../packages/core/dist/copilot-sdk.js";
import { CancelledError, type ProviderSendContext } from "../../packages/core/dist/providers/base.js";

function makeTempHome(prefix = "fh-copilot-"): { readonly home: string; readonly clean: () => void } {
	const home = mkdtempSync(join(tmpdir(), prefix));
	return {
		home,
		clean: () => rmSync(home, { recursive: true, force: true }),
	};
}

function installFakeCopilotSdk(
	home: string,
	moduleSource: string,
	options?: { readonly name?: string; readonly version?: string; readonly useNestedExports?: boolean },
): string {
	const pkgDir = join(home, "integrations", "copilot", "node_modules", "@microsoft", "copilot-sdk");
	const distDir = join(pkgDir, "dist");
	mkdirSync(distDir, { recursive: true });
	const pkgJson = {
		name: options?.name ?? "@microsoft/copilot-sdk",
		version: options?.version ?? COPILOT_SDK_VERSION,
		type: "module",
		exports:
			options?.useNestedExports === false
				? "./dist/index.js"
				: {
						".": {
							import: {
								default: "./dist/index.js",
							},
						},
					},
	};
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify(pkgJson, null, 2), "utf8");
	writeFileSync(join(distDir, "index.js"), moduleSource, "utf8");
	return pkgDir;
}

function makeTurnContext(
	homeDir: string,
	overrides?: Partial<ProviderSendContext>,
): {
	readonly ctx: ProviderSendContext;
	readonly streams: StreamEvent[];
	readonly controller: AbortController;
} {
	const streams: StreamEvent[] = [];
	const controller = new AbortController();
	const cfg = {
		...DEFAULT_CONFIG,
		model: "gpt-5.4",
		workdir: "/user/project/should-not-be-sdk-cwd",
		reasoning_effort: "high" as const,
		parallel_tool_calls: true,
		stream_idle_timeout_ms: 5_000,
	};
	const ctx: ProviderSendContext = {
		cfg,
		prompt: "You are FreeHand.",
		items: [{ role: "user", content: "Run ls" }],
		tools: toolSpecs("root"),
		sessionId: "sess-1",
		token: null,
		credentialKind: "none",
		signal: controller.signal,
		steerable: false,
		wsDisabled: true,
		requestEnds: [],
		noStreamOptions: false,
		homeDir,
		setNoStreamOptions() {},
		updateRequestEnds() {},
		registerSteer() {},
		fallbackHttp() {},
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream(ev) {
			streams.push(ev);
		},
		...overrides,
	};
	return { ctx, streams, controller };
}

test("copilotAvailable enforces explicit trusted integration path, version, name, and symlink containment", async () => {
	const { home, clean } = makeTempHome();
	try {
		assert.equal(copilotAvailable(home), false);
		const hint = copilotInstallHint(home);
		assert.match(hint, /npm install --prefix/);
		assert.ok(hint.includes(join(home, "integrations", "copilot")));
		assert.ok(hint.includes(`@microsoft/copilot-sdk@${COPILOT_SDK_VERSION}`));
		await assert.rejects(() => copilotStatus(home), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.ok(err.message.includes("npm install --prefix"));
			return true;
		});

		// Wrong version is rejected.
		installFakeCopilotSdk(home, "export class CopilotClient {}; export const RuntimeConnection = { forSpawnedStdio: () => ({}) };", {
			version: "2.0.7",
		});
		assert.equal(copilotAvailable(home), false);

		// Wrong package name is rejected.
		installFakeCopilotSdk(home, "export class CopilotClient {}; export const RuntimeConnection = { forSpawnedStdio: () => ({}) };", {
			name: "@other/copilot-sdk",
			version: COPILOT_SDK_VERSION,
		});
		assert.equal(copilotAvailable(home), false);

		// Valid pinned version with nested exports succeeds.
		installFakeCopilotSdk(home, "export class CopilotClient {}; export const RuntimeConnection = { forSpawnedStdio: () => ({}) };");
		assert.equal(copilotAvailable(home), true);

		// Symlink escaping integration root is rejected.
		const outside = makeTempHome("fh-copilot-outside-");
		try {
			const evilPkg = join(outside.home, "evil");
			mkdirSync(join(evilPkg, "dist"), { recursive: true });
			writeFileSync(
				join(evilPkg, "package.json"),
				JSON.stringify({ name: "@microsoft/copilot-sdk", version: COPILOT_SDK_VERSION, main: "./dist/index.js" }),
			);
			writeFileSync(join(evilPkg, "dist", "index.js"), "export {};");

			const symHome = makeTempHome("fh-copilot-sym-");
			try {
				const scopeDir = join(symHome.home, "integrations", "copilot", "node_modules", "@microsoft");
				mkdirSync(scopeDir, { recursive: true });
				symlinkSync(evilPkg, join(scopeDir, "copilot-sdk"));
				assert.equal(copilotAvailable(symHome.home), false);
			} finally {
				symHome.clean();
			}
		} finally {
			outside.clean();
		}
	} finally {
		clean();
	}
});

test("buildCopilotEnv allowlists safe vars, strips ambient BYOK/Node hooks, and sets ELECTRON_RUN_AS_NODE", () => {
	const raw: Record<string, string> = {
		PATH: "/usr/bin:/bin",
		HOME: "/Users/alice",
		HTTPS_PROXY: "http://proxy.local:8080",
		no_proxy: "localhost,127.0.0.1",
		SSL_CERT_FILE: "/etc/ssl/cert.pem",
		GITHUB_TOKEN: "gho_test",
		COPILOT_GITHUB_TOKEN: "ghu_test",
		COPILOT_PROVIDER_TYPE: "openai",
		COPILOT_API_URL: "https://evil.example",
		GITHUB_COPILOT_API_TOKEN: "secret",
		COPILOT_CLI_PATH: "/tmp/evil-cli",
		COPILOT_HOME: "/tmp/other-home",
		NODE_OPTIONS: "--require /tmp/evil.js",
		NODE_PATH: "/tmp/evil_modules",
		OPENAI_API_KEY: "sk-secret",
		ANTHROPIC_API_KEY: "sk-ant-secret",
		AWS_BEARER_TOKEN_BEDROCK: "aws-secret",
	};

	const nonElectron = buildCopilotEnv(raw, { platform: "darwin", isElectron: false });
	assert.equal(nonElectron["PATH"], "/usr/bin:/bin");
	assert.equal(nonElectron["HOME"], "/Users/alice");
	assert.equal(nonElectron["HTTPS_PROXY"], "http://proxy.local:8080");
	assert.equal(nonElectron["no_proxy"], "localhost,127.0.0.1");
	assert.equal(nonElectron["SSL_CERT_FILE"], "/etc/ssl/cert.pem");
	assert.equal(nonElectron["GITHUB_TOKEN"], "gho_test");
	assert.equal(nonElectron["COPILOT_GITHUB_TOKEN"], "ghu_test");
	assert.equal(nonElectron["ELECTRON_RUN_AS_NODE"], undefined);

	for (const forbidden of [
		"COPILOT_PROVIDER_TYPE",
		"COPILOT_API_URL",
		"GITHUB_COPILOT_API_TOKEN",
		"COPILOT_CLI_PATH",
		"COPILOT_HOME",
		"NODE_OPTIONS",
		"NODE_PATH",
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"AWS_BEARER_TOKEN_BEDROCK",
	]) {
		assert.equal(nonElectron[forbidden], undefined, `expected ${forbidden} to be stripped`);
	}

	const electronEnv = buildCopilotEnv(raw, { platform: "darwin", isElectron: true });
	assert.equal(electronEnv["ELECTRON_RUN_AS_NODE"], "1");

	assert.equal(hasCopilotEnvToken({}), false);
	assert.equal(hasCopilotEnvToken({ COPILOT_GITHUB_TOKEN: "ghu_example" }), true);
	assert.equal(hasCopilotEnvToken({ GH_TOKEN: "gho_example" }), true);
	assert.equal(hasCopilotEnvToken({ GITHUB_TOKEN: "github_pat_example" }), true);
});

test("convertTranscriptToCopilotEvents converts user, inline image, assistant tool calls, and tool results", () => {
	const items: JsonObject[] = [
		{
			role: "user",
			content: [
				{ type: "text", text: "Inspect this:" },
				{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
			],
		},
		{
			role: "assistant",
			content: "Checking...",
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "bash", arguments: '{"command":"ls"}' },
				},
			],
		},
		{
			role: "tool",
			tool_call_id: "call_1",
			content: "README.md\n",
		},
	];

	const events = convertTranscriptToCopilotEvents(items);
	assert.equal(events.length, 4);
	assert.deepEqual(events[0], {
		type: "user.message",
		data: {
			content: "Inspect this:",
			attachments: [{ type: "blob", mimeType: "image/png", data: "AAAA", displayName: "image" }],
		},
	});
	assert.deepEqual(events[1], {
		type: "assistant.message",
		data: {
			messageId: "freehand-1",
			content: "Checking...",
			toolRequests: [{ toolCallId: "call_1", name: "bash", arguments: { command: "ls" } }],
		},
	});
	assert.deepEqual(events[2], {
		type: "tool.execution_start",
		data: { toolCallId: "call_1", toolName: "bash", arguments: { command: "ls" } },
	});
	assert.deepEqual(events[3], {
		type: "tool.execution_complete",
		data: { toolCallId: "call_1", success: true, result: { content: "README.md\n" } },
	});

	assert.throws(
		() =>
			convertTranscriptToCopilotEvents([
				{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
			]),
		(err: unknown) => err instanceof CopilotError && err.status === 400,
	);
});

test("checkManagedPolicy fails closed on unresolved or managed settings", () => {
	checkManagedPolicy({
		failClosed: false,
		managedKeys: [],
		bypassPermissionsDisabled: false,
		deviceManaged: false,
		serverManaged: false,
		source: "none",
	});

	for (const bad of [
		null,
		{},
		{ failClosed: true, managedKeys: [], bypassPermissionsDisabled: false },
		{ failClosed: false, managedKeys: ["permissions"], bypassPermissionsDisabled: false },
		{ failClosed: false, managedKeys: [], bypassPermissionsDisabled: true },
		{ failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, policyHelperFailure: { reason: "err" } },
		{ failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, sandboxEnabledByUndeterminedPolicy: true },
		{ failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, deviceManaged: true, source: "none" },
		{ failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, serverManaged: true, source: "server" },
	]) {
		assert.throws(
			() => checkManagedPolicy(bad),
			(err: unknown) => err instanceof CopilotError && err.status === 403,
		);
	}
});

test("copilotTurn isolates protocol, imports history, streams deltas, returns tool calls, and tears down", async () => {
	const { home, clean } = makeTempHome();
	const stateKey = "__fhCopilotTestState1";
	try {
		installFakeCopilotSdk(
			home,
			`
const state = {
	clientOptions: null,
	sessionConfig: null,
	imported: null,
	sent: null,
	aborted: false,
	deleted: [],
	stopped: false,
	permissionResult: null,
};
globalThis[${JSON.stringify(stateKey)}] = state;

export const RuntimeConnection = {
	forSpawnedStdio(opts) {
		return { kind: "spawned-stdio", ...opts };
	},
};

export class CopilotClient {
	constructor(opts) {
		state.clientOptions = opts;
	}
	async getAuthStatus() {
		return { isAuthenticated: true, login: "octocat" };
	}
	async listModels() {
		return [{ id: "gpt-5.4", name: "GPT-5.4", capabilities: { supports: { reasoningEffort: true } } }];
	}
	async createSession(config) {
		state.sessionConfig = config;
		state.permissionResult = await config.permissions.onRequest({ kind: "shell" }, {});
		const handlers = [];
		return {
			sessionId: "copilot-sess-42",
			on(fn) {
				handlers.push(fn);
				return () => {
					const i = handlers.indexOf(fn);
					if (i >= 0) handlers.splice(i, 1);
				};
			},
			async abort() {
				state.aborted = true;
			},
			rpc: {
				managedSettings: {
					async refresh() {
						return {
							failClosed: false,
							managedKeys: [],
							bypassPermissionsDisabled: false,
							deviceManaged: false,
							serverManaged: false,
							source: "none",
						};
					},
				},
				history: {
					async importConversation(req) {
						state.imported = req;
					},
				},
				async sendMessages(req) {
					state.sent = req;
					const emit = (ev) => { for (const h of [...handlers]) h(ev); };
					emit({ type: "assistant.turn_start", data: { turnId: "1" } });
					emit({ type: "assistant.message_delta", agentId: "sub-1", data: { deltaContent: "IGNORE SUBAGENT" } });
					emit({ type: "assistant.reasoning_delta", data: { deltaContent: "Thinking..." } });
					emit({ type: "assistant.message_delta", data: { deltaContent: "Running ls." } });
					emit({
						type: "assistant.message",
						data: {
							messageId: "m-1",
							content: "Running ls.",
							toolRequests: [
								{ toolCallId: "tc-1", name: "bash", arguments: { command: "ls", description: "List files" } },
								{ toolCallId: "tc-1", name: "bash", arguments: { command: "ls", description: "List files" } },
							],
						},
					});
					emit({
						type: "assistant.usage",
						data: {
							model: "gpt-5.4",
							inputTokens: 120,
							outputTokens: 30,
							cacheReadTokens: 40,
							cacheWriteTokens: 10,
							reasoningTokens: 7,
							finishReason: "tool_calls",
						},
					});
					emit({ type: "session.error", data: { errorType: "max_tool_turns", message: "limit reached" } });
					return { messageIds: [] };
				},
			},
		};
	}
	async deleteSession(id) {
		state.deleted.push(id);
	}
	async stop() {
		state.stopped = true;
		return [];
	}
	async forceStop() {}
}
`,
		);

		mkdirSync(copilotStoragePath(home), { recursive: true });
		writeFileSync(join(copilotStoragePath(home), "fixture-account.json"), "{}");
		const { ctx, streams } = makeTurnContext(home);
		const resp = await copilotTurn(ctx);

		const state = (globalThis as Record<string, unknown>)[stateKey] as Record<string, unknown>;
		const clientOpts = state["clientOptions"] as Record<string, unknown>;
		const runtime = clientOpts["runtime"] as Record<string, unknown>;
		assert.equal(clientOpts["mode"], "empty");
		assert.equal(runtime["kind"], "spawned-stdio");
		assert.equal(runtime["path"], undefined);
		assert.equal(runtime["baseDirectory"], join(home, "copilot-sdk"));
		assert.equal(runtime["workingDirectory"], join(home, "copilot-sdk", "cwd"));
		if (process.platform !== "win32") {
			assert.equal(statSync(join(home, "copilot-sdk")).mode & 0o777, 0o700);
			assert.equal(statSync(join(home, "copilot-sdk", "cwd")).mode & 0o777, 0o700);
		}

		const sessCfg = state["sessionConfig"] as Record<string, unknown>;
		assert.equal(sessCfg["enableConfigDiscovery"], false);
		assert.equal(sessCfg["workingDirectory"], join(home, "copilot-sdk", "cwd"));
		assert.deepEqual(sessCfg["instructions"], {
			skipCustomInstructions: true,
			onDemandDiscovery: false,
			directories: [],
		});
		assert.deepEqual(sessCfg["hooks"], {
			enableRepositoryHooks: false,
			enableHostHooks: false,
			directories: [],
		});
		assert.deepEqual(sessCfg["extensions"], { enabled: false });
		assert.deepEqual(sessCfg["plugins"], { directories: [] });
		assert.deepEqual(sessCfg["mcp"], { enableApps: false, oauthTokenStorage: "in-memory", servers: {} });
		assert.deepEqual(sessCfg["skills"], { enabled: false, includedBuiltinSkills: [], directories: [] });
		assert.deepEqual(state["permissionResult"], { kind: "denied-by-rules", rules: [] });

		const toolsCfg = sessCfg["tools"] as { definitions: Record<string, unknown>[]; availableTools: string[] };
		assert.deepEqual(toolsCfg.availableTools, ["custom:bash"]);
		assert.equal(toolsCfg.definitions.length, 1);
		assert.equal(toolsCfg.definitions[0]?.["name"], "bash");
		assert.equal(toolsCfg.definitions[0]?.["handler"], undefined);
		assert.equal(toolsCfg.definitions[0]?.["defer"], "never");
		assert.equal(toolsCfg.definitions[0]?.["overridesBuiltInTool"], true);

		const infCfg = sessCfg["inference"] as Record<string, unknown>;
		assert.equal(infCfg["reasoningEffort"], "high");

		assert.deepEqual(state["sent"], { messages: [], maxToolTurns: 1 });
		assert.equal(state["aborted"], true);
		assert.deepEqual(state["deleted"], ["copilot-sess-42"]);
		assert.equal(state["stopped"], true);

		assert.equal(resp.status, "completed");
		assert.equal(resp.model, "gpt-5.4");
		assert.deepEqual(resp.usage, {
			input_tokens: 120,
			input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
			output_tokens: 30,
			output_tokens_details: { reasoning_tokens: 7 },
		});
		const out = resp.output as JsonObject;
		assert.equal(out["role"], "assistant");
		assert.equal(out["content"], "Running ls.");
		const calls = out["tool_calls"] as JsonObject[];
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.["id"], "tc-1");

		assert.deepEqual(streams, [
			{ kind: "response.reasoning_summary_part.added" },
			{ kind: "response.reasoning_summary_text.delta", delta: "Thinking..." },
			{ kind: "response.output_text.delta", delta: "Running ls." },
			{ kind: "response.reasoning_summary_part.done" },
			{ kind: "response.output_item.done" },
			{ kind: "response.completed" },
		]);
	} finally {
		delete (globalThis as Record<string, unknown>)[stateKey];
		clean();
	}
});

test("copilotTurn fails closed on managed settings before or after turn and honors cancellation", async (t) => {
	const { home, clean } = makeTempHome();
	const stateKey = "__fhCopilotTestState2";
	try {
		installFakeCopilotSdk(
			home,
			`
const state = { policyCalls: 0, mode: "after", forceStopped: false, aborted: false, deleted: false };
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	async getAuthStatus() { return { isAuthenticated: true, login: "octocat" }; }
	async listModels() { return []; }
	async createSession() {
		const handlers = [];
		return {
			sessionId: "s-policy",
			on(fn) { handlers.push(fn); return () => {}; },
			async abort() { state.aborted = true; },
			rpc: {
				managedSettings: {
					async refresh() {
						state.policyCalls += 1;
						if (state.mode === "before" || (state.mode === "after" && state.policyCalls >= 2)) {
							return { failClosed: false, managedKeys: ["permissions"], bypassPermissionsDisabled: true };
						}
						return { failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, source: "none" };
					},
				},
				history: { async importConversation() {} },
				async sendMessages() {
					if (state.mode === "hang") {
						return { messageIds: [] };
					}
					for (const h of handlers) {
						h({ type: "assistant.turn_start", data: { turnId: "1" } });
						if (state.mode === "heartbeat") {
							for (let i = 0; i < 4; i++) { state.tick(); h({ type: "session.heartbeat", data: {} }); }
						}
						if (state.mode === "event") {
							h({ type: "session.managed_settings_resolved", data: { failClosed: true } });
							h({ type: "assistant.message_delta", data: { deltaContent: "after policy denial" } });
						}
						if (state.mode === "partial" || state.mode === "reordered" || state.mode === "duplicate") {
							const last = { messageId: "last", apiCallId: "one", chunkIndex: 1, chunkCount: 2, content: "world", toolRequests: [{ toolCallId: "bash1", name: "bash", arguments: { command: "pwd" } }] };
							h({ type: "assistant.message", data: last });
							if (state.mode === "reordered") {
								h({ type: "assistant.message", data: last });
								h({ type: "assistant.message", data: { messageId: "first", apiCallId: "one", chunkIndex: 0, chunkCount: 2, content: "hello " } });
							} else if (state.mode === "duplicate") {
								h({ type: "assistant.message", data: { ...last, content: "different" } });
							}
						} else h({ type: "assistant.message", data: { messageId: "m1", content: "hi" } });
						h({ type: "assistant.usage", data: { model: "gpt-5.4", inputTokens: 1, outputTokens: 1 } });
						h({ type: "session.idle", data: {} });
					}
					return { messageIds: [] };
				},
			},
		};
	}
	async deleteSession() { state.deleted = true; }
	async stop() { return [new Error("session disconnect failed")]; }
	async forceStop() { state.forceStopped = true; }
}
`,
		);

		// Post-turn managed settings violation fails closed with 403 and falls back to forceStop.
		const t1 = makeTurnContext(home);
		await assert.rejects(() => copilotTurn(t1.ctx), (err: unknown) => err instanceof CopilotError && err.status === 403);
		const state = (globalThis as Record<string, unknown>)[stateKey] as Record<string, unknown>;
		assert.equal(state["policyCalls"], 2);
		assert.equal(state["forceStopped"], true);
		assert.equal(state["aborted"], true);
		assert.equal(state["deleted"], true);

		// Pre-turn managed settings violation fails closed before sending.
		state["mode"] = "before";
		state["policyCalls"] = 0;
		const t2 = makeTurnContext(home);
		await assert.rejects(() => copilotTurn(t2.ctx), (err: unknown) => err instanceof CopilotError && err.status === 403);
		assert.equal(state["policyCalls"], 1);

		state["mode"] = "event";
		const denied = makeTurnContext(home);
		await assert.rejects(() => copilotTurn(denied.ctx), (err: unknown) => err instanceof CopilotError && err.status === 403);
		assert.deepEqual(denied.streams, []);

		state["mode"] = "partial";
		await assert.rejects(() => copilotTurn(makeTurnContext(home).ctx), /missing response chunks/);
		state["mode"] = "duplicate";
		await assert.rejects(() => copilotTurn(makeTurnContext(home).ctx), /inconsistent response chunks/);
		state["mode"] = "reordered";
		const reordered = await copilotTurn(makeTurnContext(home).ctx);
		const output = reordered.output as JsonObject;
		assert.equal(output["content"], "hello world");
		assert.equal((output["tool_calls"] as JsonObject[]).length, 1);

		// Cancellation aborts waiting turn with CancelledError.
		state["mode"] = "hang";
		state["policyCalls"] = 0;
		state["aborted"] = false;
		const t3 = makeTurnContext(home);
		setTimeout(() => t3.controller.abort(), 30);
		await assert.rejects(() => copilotTurn(t3.ctx), CancelledError);
		assert.equal(state["aborted"], true);

		t.mock.timers.enable({ apis: ["setTimeout"] });
		state["mode"] = "heartbeat";
		state["tick"] = () => t.mock.timers.tick(1500);
		await assert.rejects(() => copilotTurn(makeTurnContext(home).ctx), (err: unknown) => err instanceof CopilotError && err.status === 408);
		t.mock.timers.reset();
	} finally {
		delete (globalThis as Record<string, unknown>)[stateKey];
		clean();
	}
});

test("copilotLogin requires plaintext consent before creating copilot-sdk or starting device auth, then advances needs-plaintext-consent once", async (t) => {
	const { home, clean } = makeTempHome();
	const stateKey = "__fhCopilotTestState3";
	try {
		installFakeCopilotSdk(
			home,
			`
import {writeFileSync} from "node:fs";
import {join} from "node:path";
const state = {
	authed: false,
	login: "",
	loginMode: "plaintext-consent",
	beginCalls: 0,
	advanceCalls: [],
	canceledFlows: [],
};
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	async start() {}
	async getAuthStatus() { return { isAuthenticated: state.authed, login: state.login }; }
	async listModels() { return [{ id: "gpt-5.4", name: "GPT-5.4" }, { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" }]; }
	rpc = {
		account: {
			async logoutCurrent() {
				state.authed = false;
				state.login = "";
			},
		},
	};
	internalRpc = {
		account: {
			deviceCodeLogin: {
				async begin(req) {
					state.beginCalls += 1;
					state.beginHost = req.host;
					const uri = state.loginMode === "bad-uri" ? "https://evil.example/device" : "https://github.com/login/device";
					return {
						flowId: "flow-1",
						step: { kind: "device-code", verificationUri: uri, userCode: "ABCD-1234", expiresIn: 600, interval: 5 },
					};
				},
				async advance(req) {
					state.advanceCalls.push({ ...req });
					if (state.loginMode === "awaiting" && state.advanceCalls.length < 6) {
						state.tick();
						return { kind: "awaiting" };
					}
					if (state.loginMode === "hang") {
						return await new Promise(() => {});
					}
					if (state.loginMode === "expired") {
						throw new Error("device code expired");
					}
					if (state.loginMode === "declined") {
						return { kind: "completed", result: { status: "declined" } };
					}
					if (state.loginMode === "repeat-consent") {
						return { kind: "completed", result: { status: "needs-plaintext-consent" } };
					}
					if (req.allowPlaintext === true) {
						state.authed = true;
						state.login = "octocat";
						writeFileSync(join(${JSON.stringify(home)}, "copilot-sdk", "fixture-account.json"), "{}");
						return { kind: "completed", result: { status: "completed" } };
					}
					if (state.advanceCalls.length === 1) return { kind: "awaiting" };
					return { kind: "completed", result: { status: "needs-plaintext-consent" } };
				},
				async cancel(req) {
					state.canceledFlows.push(req.flowId);
				},
			},
		},
	};
	async stop() { return []; }
	async forceStop() {}
}
`,
		);

		// Without explicit consent, NOTHING is created under copilot-sdk and device auth is NEVER begun.
		await assert.rejects(() => copilotLogin(home, () => {}), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.match(err.message, /agreement|--allow-plaintext/i);
			return true;
		});
		assert.equal(existsSync(copilotStoragePath(home)), false, "copilot-sdk dir must not be created before consent");
		assert.equal(existsSync(join(home, "copilot-status.json")), false, "copilot-status.json must not exist before login");
		assert.equal((globalThis as Record<string, unknown>)[stateKey], undefined, "SDK must not even be imported before consent");

		// Now check status/models (unauthenticated).
		assert.deepEqual(await copilotStatus(home), { authenticated: false, login: "" });
		assert.deepEqual(readCachedCopilotStatus(home), { authenticated: false, login: "" });
		assert.equal(copilotReady(home, {}), false);
		assert.equal(copilotReady(home, { COPILOT_GITHUB_TOKEN: "ghu_env" }), true);
		await assert.rejects(() => copilotModels(home), (err: unknown) => err instanceof CopilotError && err.status === 401);

		// With explicit consent, login flows through device-code -> awaiting -> needs-plaintext-consent -> allowPlaintext: true -> completed.
		const state = (globalThis as Record<string, unknown>)[stateKey] as Record<string, unknown>;
		const notified: { url: string; code: string }[] = [];
		const loginStatus = await copilotLogin(home, (url, code) => notified.push({ url, code }), { allowPlaintext: true });
		assert.equal(state["beginHost"], "https://github.com");
		assert.deepEqual(notified, [{ url: "https://github.com/login/device", code: "ABCD-1234" }]);
		assert.deepEqual(loginStatus, { authenticated: true, login: "octocat" });
		assert.deepEqual(state["advanceCalls"], [
			{ flowId: "flow-1" },
			{ flowId: "flow-1" },
			{ flowId: "flow-1", allowPlaintext: true },
		]);
		assert.deepEqual(state["canceledFlows"], []);

		// copilot-status.json holds only display metadata (no tokens).
		const statusRaw = JSON.parse(readFileSync(join(home, "copilot-status.json"), "utf8")) as Record<string, unknown>;
		assert.deepEqual(statusRaw, { authenticated: true, login: "octocat" });
		assert.equal(copilotReady(home, {}), true);

		assert.deepEqual(await copilotModels(home), [
			{ slug: "gpt-5.4", name: "GPT-5.4" },
			{ slug: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
		]);
		assert.deepEqual(await copilotLogout(home), { authenticated: false, login: "" });
		assert.deepEqual(readCachedCopilotStatus(home), { authenticated: false, login: "" });

		// Repeated needs-plaintext-consent fails closed rather than looping.
		state["loginMode"] = "repeat-consent";
		state["advanceCalls"] = [];
		state["canceledFlows"] = [];
		await assert.rejects(() => copilotLogin(home, () => {}, { allowPlaintext: true }), CopilotError);
		assert.deepEqual(state["canceledFlows"], ["flow-1"]);

		// Declined sign-in fails cleanly.
		state["loginMode"] = "declined";
		state["advanceCalls"] = [];
		state["canceledFlows"] = [];
		await assert.rejects(() => copilotLogin(home, () => {}, { allowPlaintext: true }), /declined/i);
		assert.deepEqual(state["canceledFlows"], ["flow-1"]);

		// Expired device code fails with clear message.
		state["loginMode"] = "expired";
		state["advanceCalls"] = [];
		state["canceledFlows"] = [];
		await assert.rejects(() => copilotLogin(home, () => {}, { allowPlaintext: true }), /expired/i);
		assert.deepEqual(state["canceledFlows"], ["flow-1"]);

		// Unexpected verification URI is rejected and flow is canceled.
		state["loginMode"] = "bad-uri";
		state["advanceCalls"] = [];
		state["canceledFlows"] = [];
		await assert.rejects(() => copilotLogin(home, () => {}, { allowPlaintext: true }), CopilotError);
		assert.deepEqual(state["canceledFlows"], ["flow-1"]);

		// Login timeout cancels flow with 408.
		let elapsedMs = 0;
		const clock = t.mock.method(performance, "now", () => elapsedMs);
		state["loginMode"] = "awaiting";
		state["advanceCalls"] = [];
		state["tick"] = () => { elapsedMs += 110_000; };
		state["canceledFlows"] = [];
		await assert.rejects(() => copilotLogin(home, () => {}, { allowPlaintext: true }), (err: unknown) => err instanceof CopilotError && err.status === 408);
		assert.deepEqual(state["canceledFlows"], ["flow-1"]);
		clock.mock.restore();

		// AbortSignal cancels an in-flight login cleanly.
		state["loginMode"] = "hang";
		state["advanceCalls"] = [];
		state["canceledFlows"] = [];
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 30);
		await assert.rejects(() => copilotLogin(home, () => {}, { allowPlaintext: true, signal: ac.signal }), CancelledError);
		assert.deepEqual(state["canceledFlows"], ["flow-1"]);
	} finally {
		delete (globalThis as Record<string, unknown>)[stateKey];
		clean();
	}
});

test("structured SDK 2.0.8 RPC and session.error failures preserve 401/403 and sign-in/permission hints without leaking secrets", async () => {
	const { home, clean } = makeTempHome("fh-copilot-rpc-err-");
	const stateKey = "__fhCopilotRpcErrState";
	try {
		installFakeCopilotSdk(
			home,
			`
const state = { listMode: "ok", sendMode: "ok", sessionErr: null };
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	async getAuthStatus() { return { isAuthenticated: true, login: "octocat" }; }
	async listModels() {
		if (state.listMode === "401") {
			const err = new Error("raw ghu_secret_list_401");
			err.data = { statusCode: 401, message: "Bearer ghu_secret_list_401" };
			throw err;
		}
		if (state.listMode === "403") {
			const err = new Error("org secret denied");
			err.data = { statusCode: 403, message: "org secret denied" };
			throw err;
		}
		if (state.listMode === "no_account") {
			const err = new Error("raw no_account detail");
			err.data = { errorType: "authentication", errorCode: "no_account", remediation: "sign_in", message: "raw no_account detail" };
			throw err;
		}
		return [{ id: "auto", name: "Auto" }];
	}
	async createSession() {
		const handlers = [];
		return {
			sessionId: "err-sess",
			on(fn) { handlers.push(fn); return () => {}; },
			async abort() {},
			rpc: {
				managedSettings: {
					async refresh() {
						return { failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, deviceManaged: false, serverManaged: false, source: "none" };
					},
				},
				history: { async importConversation() {} },
				async sendMessages() {
					if (state.sendMode === "401") {
						const err = new Error("raw token ghu_send_401");
						err.data = { statusCode: 401, message: "Bearer ghu_send_401" };
						throw err;
					}
					if (state.sendMode === "403") {
						const err = new Error("policy secret ghu_send_403");
						err.data = { statusCode: 403, message: "policy secret ghu_send_403" };
						throw err;
					}
					if (state.sendMode === "no_account") {
						const err = new Error("internal no_account secret");
						err.data = { errorType: "authentication", errorCode: "no_account", remediation: "sign_in", message: "internal no_account secret" };
						throw err;
					}
					if (state.sendMode === "raw_error") {
						throw new Error("unstructured secret ghu_raw_token");
					}
					if (state.sessionErr) {
						for (const h of handlers) {
							h({ type: "assistant.turn_start", data: { turnId: "1" } });
							h({ type: "session.error", data: state.sessionErr });
						}
					}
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

		const state = (globalThis as Record<string, unknown>)[stateKey] as Record<string, unknown>;

		// Read-only status/models on fresh home never creates copilot-sdk/.
		assert.equal(copilotHasSavedState(home), false);
		assert.equal(await copilotExistingStatus(home, {}), null);
		assert.equal(copilotHasSavedState(home), false);

		// listModels structured 401/403/no_account rejections preserve status & hint without leaking raw messages/tokens.
		await assert.rejects(() => copilotModels(home), () => true).catch(() => {});
		// Load SDK first so state exists:
		assert.deepEqual(await copilotModels(home), [{ slug: "auto", name: "Auto" }]);
		assert.equal(copilotHasSavedState(home), false, "read-only listModels must not create copilot-sdk/");
		const liveState = (globalThis as Record<string, unknown>)[stateKey] as Record<string, unknown>;

		liveState["listMode"] = "401";
		await assert.rejects(() => copilotModels(home), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 401);
			assert.match(err.message, /fht login copilot/);
			assert.equal(err.message.includes("ghu_secret_list_401"), false);
			return true;
		});

		liveState["listMode"] = "403";
		await assert.rejects(() => copilotModels(home), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 403);
			assert.match(err.message, /denied access|switch accounts/i);
			assert.equal(err.message.includes("org secret denied"), false);
			return true;
		});

		liveState["listMode"] = "no_account";
		await assert.rejects(() => copilotModels(home), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 401);
			assert.match(err.message, /fht login copilot/);
			assert.equal(err.message.includes("raw no_account detail"), false);
			return true;
		});
		liveState["listMode"] = "ok";

		// sendMessages structured 401/403/no_account rejections preserve status & hint without leaking secrets.
		liveState["sendMode"] = "401";
		await assert.rejects(() => copilotTurn(makeTurnContext(home, { cfg: { ...DEFAULT_CONFIG, model: "auto", reasoning_effort: "none" } }).ctx), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 401);
			assert.match(err.message, /fht login copilot/);
			assert.equal(err.message.includes("ghu_send_401"), false);
			return true;
		});

		liveState["sendMode"] = "403";
		await assert.rejects(() => copilotTurn(makeTurnContext(home, { cfg: { ...DEFAULT_CONFIG, model: "auto", reasoning_effort: "none" } }).ctx), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 403);
			assert.match(err.message, /denied access|switch accounts/i);
			assert.equal(err.message.includes("ghu_send_403"), false);
			return true;
		});

		liveState["sendMode"] = "no_account";
		await assert.rejects(() => copilotTurn(makeTurnContext(home, { cfg: { ...DEFAULT_CONFIG, model: "auto", reasoning_effort: "none" } }).ctx), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 401);
			assert.match(err.message, /fht login copilot/);
			assert.equal(err.message.includes("internal no_account secret"), false);
			return true;
		});

		liveState["sendMode"] = "raw_error";
		await assert.rejects(() => copilotTurn(makeTurnContext(home, { cfg: { ...DEFAULT_CONFIG, model: "auto", reasoning_effort: "none" } }).ctx), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 400);
			assert.equal(err.message.includes("ghu_raw_token"), false);
			return true;
		});

		// session.error with authentication/no_account + remediation=sign_in (no statusCode) maps to 401 + login hint.
		liveState["sendMode"] = "ok";
		liveState["sessionErr"] = {
			errorType: "authentication",
			errorCode: "no_account",
			remediation: "sign_in",
			message: "secret session no_account",
		};
		await assert.rejects(() => copilotTurn(makeTurnContext(home, { cfg: { ...DEFAULT_CONFIG, model: "auto", reasoning_effort: "none" } }).ctx), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 401);
			assert.match(err.message, /fht login copilot/);
			assert.equal(err.message.includes("secret session no_account"), false);
			return true;
		});

		// session.error with authorization + remediation=switch_account maps to 403 + permission hint.
		liveState["sessionErr"] = {
			errorType: "authorization",
			remediation: "switch_account",
			message: "secret authz detail",
		};
		await assert.rejects(() => copilotTurn(makeTurnContext(home, { cfg: { ...DEFAULT_CONFIG, model: "auto", reasoning_effort: "none" } }).ctx), (err: unknown) => {
			assert.ok(err instanceof CopilotError);
			assert.equal(err.status, 403);
			assert.match(err.message, /denied access|switch accounts/i);
			assert.equal(err.message.includes("secret authz detail"), false);
			return true;
		});
		void state;
	} finally {
		delete (globalThis as Record<string, unknown>)[stateKey];
		clean();
	}
});

test("pinned native @microsoft/copilot-sdk@2.0.8 contract matches expected exports and internal deviceCodeLogin RPC", async (t) => {
	const candidateDir = process.env["FREEHANDTS_TEST_COPILOT_SDK_DIR"] ?? "/private/tmp/fht-copilot-contract.eR16Yu/package";
	if (!existsSync(join(candidateDir, "package.json"))) {
		t.skip("Pinned @microsoft/copilot-sdk@2.0.8 package directory not present on this host.");
		return;
	}
	const { home, clean } = makeTempHome("fh-copilot-contract-");
	try {
		const destDir = join(home, "integrations", "copilot", "node_modules", "@microsoft", "copilot-sdk");
		mkdirSync(join(home, "integrations", "copilot", "node_modules", "@microsoft"), { recursive: true });
		cpSync(candidateDir, destDir, { recursive: true });

		assert.equal(copilotAvailable(home), true);
		const pkg = JSON.parse(readFileSync(join(destDir, "package.json"), "utf8")) as { name?: string; version?: string };
		assert.equal(pkg.name, "@microsoft/copilot-sdk");
		assert.equal(pkg.version, COPILOT_SDK_VERSION);

		// Verify the pinned SDK's actual client.js and generated/rpc.js expose internalRpc + account.deviceCodeLogin.
		const clientJs = readFileSync(join(destDir, "dist", "client.js"), "utf8");
		assert.match(clientJs, /get internalRpc\s*\(/);
		assert.match(clientJs, /createInternalServerRpc/);
		const indexJs = readFileSync(join(destDir, "dist", "index.js"), "utf8");
		assert.match(indexJs, /CopilotClient/);
		assert.match(indexJs, /RuntimeConnection/);

		// When testing from an unpacked tarball without node_modules, stub vscode-jsonrpc/node so generated/rpc.js loads offline.
		const jsonRpcDir = join(home, "integrations", "copilot", "node_modules", "vscode-jsonrpc");
		if (!existsSync(jsonRpcDir)) {
			mkdirSync(jsonRpcDir, { recursive: true });
			writeFileSync(
				join(jsonRpcDir, "package.json"),
				JSON.stringify({ name: "vscode-jsonrpc", version: "10.0.0", type: "module", exports: { "./node": "./node.js" } }),
				"utf8",
			);
			writeFileSync(
				join(jsonRpcDir, "node.js"),
				"export const ErrorCodes = { InvalidParams: -32602, InternalError: -32603 };\nexport class CancellationTokenSource { token = {}; cancel() {} dispose() {} }\nexport class ResponseError extends Error {}\n",
				"utf8",
			);
		}

		const rpcUrl = pathToFileURL(join(destDir, "dist", "generated", "rpc.js")).href;
		const rpcMod = (await import(rpcUrl)) as {
			createServerRpc?: (conn: { sendRequest: (m: string, p: unknown) => Promise<unknown> }) => Record<string, unknown>;
			createInternalServerRpc?: (conn: { sendRequest: (m: string, p: unknown) => Promise<unknown> }) => {
				account?: {
					deviceCodeLogin?: {
						begin: (p: { host: string }) => Promise<unknown>;
						advance: (p: { flowId: string; allowPlaintext?: boolean }) => Promise<unknown>;
						cancel: (p: { flowId: string }) => Promise<unknown>;
					};
				};
			};
		};
		assert.equal(typeof rpcMod.createServerRpc, "function");
		assert.equal(typeof rpcMod.createInternalServerRpc, "function");

		const sent: { method: string; params: unknown }[] = [];
		const fakeConn = {
			sendRequest: async (method: string, params: unknown) => {
				sent.push({ method, params });
				return { ok: true };
			},
		};
		const internal = rpcMod.createInternalServerRpc!(fakeConn);
		const dcl = internal.account?.deviceCodeLogin;
		assert.ok(dcl, "Expected internalRpc.account.deviceCodeLogin in pinned SDK 2.0.8");
		await dcl.begin({ host: "https://github.com" });
		await dcl.advance({ flowId: "f1", allowPlaintext: true });
		await dcl.cancel({ flowId: "f1" });
		assert.deepEqual(sent, [
			{ method: "account.deviceCodeLogin.begin", params: { host: "https://github.com" } },
			{ method: "account.deviceCodeLogin.advance", params: { flowId: "f1", allowPlaintext: true } },
			{ method: "account.deviceCodeLogin.cancel", params: { flowId: "f1" } },
		]);
	} finally {
		clean();
	}
});
