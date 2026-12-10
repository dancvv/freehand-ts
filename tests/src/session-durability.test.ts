import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	AnthropicProvider,
	appendBatchCheckpointResult,
	BATCH_CHECKPOINT_FILENAME,
	BATCH_CHECKPOINT_READ_CHUNK_BYTES,
	BatchCheckpointRecoveryError,
	CancelledError,
	GeminiProvider,
	getProvider,
	isJsonObject,
	loadBatchCheckpoint,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	readBatchCheckpoint,
	withFileLock,
	writeBatchCheckpointStart,
	type BatchCheckpointMeta,
	type JsonObject,
	type NormalizedModelResponse,
	type ProviderName,
	type ProviderSendContext,
} from "@freehandts/core";
import {
	atomicWriteJson,
	contextWindowForModel,
	createSession,
	forkSession,
	listRemoteModels,
	readSessionConfig,
	refreshModelsCache,
	setFolderTrust,
	setSessionTitle,
	trashSession,
	writeSessionConfig,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { appendPendingHarnessNote, saveMessageRecords } from "../../packages/sdk/dist/history-actions.js";

function fixture(t: TestContext): { homeDir: string; cwd: string } {
	const root = mkdtempSync(join(tmpdir(), "fh-durability-"));
	const homeDir = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(homeDir);
	mkdirSync(cwd);
	const previous = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = homeDir;
	t.after(() => {
		if (previous === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = previous;
		rmSync(root, { recursive: true, force: true });
	});
	return { homeDir, cwd };
}

function readJson(file: string): unknown {
	return JSON.parse(readFileSync(file, "utf8"));
}

function assertPrivate(file: string): void {
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
}

test("atomic JSON writes replace the inode, keep private permissions and clean up after failure", (t) => {
	const { homeDir } = fixture(t);
	const file = join(homeDir, "state.json");
	atomicWriteJson(file, { version: 1 });
	const before = statSync(file);
	atomicWriteJson(file, { version: 2 });
	assert.notEqual(statSync(file).ino, before.ino);
	assert.deepEqual(readJson(file), { version: 2 });
	assertPrivate(file);
	const blocked = join(homeDir, "blocked");
	mkdirSync(blocked);
	assert.throws(() => atomicWriteJson(blocked, { version: 3 }));
	assert.ok(statSync(blocked).isDirectory());
	assert.deepEqual(readdirSync(homeDir).sort(), ["blocked", "state.json"]);
});

test("session creation, title, config, messages, notes and fork writes are atomic", (t) => {
	const { homeDir, cwd } = fixture(t);
	const { dir } = createSession({ homeDir, cwd });
	const infoFile = join(dir, "session.json");
	const configFile = join(dir, "config.json");
	const messagesFile = join(dir, "messages.json");
	const notesFile = join(dir, ".state", "pending-notes.json");
	const infoInode = statSync(infoFile).ino;
	const configInode = statSync(configFile).ino;
	setSessionTitle(dir, "My session");
	assert.notEqual(statSync(infoFile).ino, infoInode);
	const config = { ...readSessionConfig(dir), max_turns: 7 };
	writeSessionConfig(dir, config);
	assert.notEqual(statSync(configFile).ino, configInode);
	assert.deepEqual(readSessionConfig(dir), config);

	const first = { text: "first", time: 1 };
	const second = { text: "second", time: 2 };
	saveMessageRecords(dir, [first]);
	const messagesInode = statSync(messagesFile).ino;
	saveMessageRecords(dir, [first, second]);
	assert.notEqual(statSync(messagesFile).ino, messagesInode);
	appendPendingHarnessNote(dir, "note one");
	const notesInode = statSync(notesFile).ino;
	appendPendingHarnessNote(dir, "note two");
	assert.notEqual(statSync(notesFile).ino, notesInode);
	assert.deepEqual(readJson(notesFile), ["note one", "note two"]);

	const copied = forkSession(dir, { homeDir });
	const rewritten = forkSession(dir, { homeDir, messages: [second] });
	const emptySource = createSession({ homeDir, cwd });
	const empty = forkSession(emptySource.dir, { homeDir });
	assert.deepEqual(readJson(join(copied, "messages.json")), readJson(messagesFile));
	assert.deepEqual(readJson(join(rewritten, "messages.json")), [second]);
	assert.deepEqual(readJson(join(empty, "messages.json")), []);
	assert.deepEqual(readSessionConfig(copied), config);
	for (const path of [infoFile, configFile, messagesFile, notesFile, join(copied, "messages.json"), join(rewritten, "messages.json"), join(empty, "messages.json")]) {
		assertPrivate(path);
	}
	for (const session of [dir, copied, rewritten, empty]) {
		assert.equal(readdirSync(session, { recursive: true }).some((name) => String(name).endsWith(".tmp")), false);
	}
});

test("trashSession retains the session lock while the move is in flight", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const { dir } = createSession({ homeDir, cwd });
	const lock = join(dir, ".state", "session.lock");
	const moving = trashSession(dir, homeDir);
	assert.ok(existsSync(lock));
	await assert.rejects(withFileLock(lock, async () => {
		assert.fail("a competing edit must not acquire the lock");
	}, { nonBlocking: true }), /LOCK_HELD:/);
	const target = await moving;
	assert.equal(existsSync(dir), false);
	assert.equal(existsSync(join(target, ".state", "session.lock")), false);
	assert.ok(existsSync(join(target, "session.json")));
});

test("llama-server dual-list discovery refreshes the cached active context window", async (t) => {
	const { homeDir } = fixture(t);
	const model = "local-llama-test";
	let nCtx = 8192;
	let payload = () => JSON.stringify({
		models: [{ name: model, model }],
		data: [{ id: model, meta: { n_ctx: nCtx } }],
	});
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" }).end(payload());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const apiBase = `http://127.0.0.1:${addr.port}/v1`;
	const options = { homeDir, token: null, apiBase, provider: "openai-chat" } as const;
	for (const window of [8192, 4096]) {
		nCtx = window;
		assert.deepEqual(await refreshModelsCache(options), [{
			slug: model, display_name: model, context_window: window,
		}]);
		assert.equal(contextWindowForModel(model, homeDir), window);
	}
	payload = () => JSON.stringify({ models: [{ slug: "preferred", context_window: 1024 }], data: [{ id: "ignored" }] });
	assert.deepEqual(await listRemoteModels(null, apiBase), [{ slug: "preferred", name: "preferred", context_window: 1024 }]);
	payload = () => JSON.stringify({
		models: [],
		data: [
			{ id: "priority", context_window: 123, context_length: 456, meta: { n_ctx: 789 } },
			{ id: "nested", context_window: -1, context_length: 0, inputTokenLimit: "123", top_provider: { context_length: 2048 }, meta: { n_ctx: 4096 } },
			{ id: "invalid", context_window: 0, meta: { n_ctx: -1 } },
		],
	});
	assert.deepEqual(await listRemoteModels(null, apiBase), [
		{ slug: "priority", name: "priority", context_window: 123 },
		{ slug: "nested", name: "nested", context_window: 2048 },
		{ slug: "invalid", name: "invalid" },
	]);
});

function readRequestJson(req: IncomingMessage): Promise<JsonObject> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			try {
				const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
				resolve(isJsonObject(parsed) ? parsed : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

function sendResponsesCompleted(res: ServerResponse, id: string, text: string): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(
		`event: response.completed\ndata: ${JSON.stringify({
			type: "response.completed",
			response: {
				id,
				model: "fake-local",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
				usage: { input_tokens: 12, output_tokens: 4 },
			},
		})}\n\n`,
	);
	res.end();
}

async function startLoopbackResponsesServer(
	t: TestContext,
	replyText: string,
): Promise<{ readonly url: string; readonly requests: JsonObject[] }> {
	const requests: JsonObject[] = [];
	const server = createServer(async (req, res) => {
		requests.push(await readRequestJson(req));
		sendResponsesCompleted(res, `resp_${requests.length}`, replyText);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function readJournal(sessionDir: string): JsonObject[] {
	const text = readFileSync(join(sessionDir, "log", "journal.jsonl"), "utf8");
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as JsonObject);
}

test("unexpected interactive provider crash before tool call persists settled error state, clears steerFn, releases lock, and recovers on reopen", async (t) => {
	const { homeDir, cwd } = fixture(t);
	await setFolderTrust(cwd, true, homeDir);
	const server = await startLoopbackResponsesServer(t, "Recovered reply.");
	const { dir: sessionDir } = createSession({
		homeDir,
		cwd,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: server.url,
			auth: "none",
			progress_updates: false,
		},
	});

	let queuedDuringSend = false;
	let activeSession: FreehandSession | null = null;
	class CrashingProvider extends OpenAIResponsesProvider {
		public override async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
			ctx.registerSteer(() => true);
			activeSession?.agent.queueMessage("queued before crash");
			queuedDuringSend = true;
			throw new Error("synthetic provider crash");
		}
	}

	const session = FreehandSession.open({
		sessionDir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
		providerFactory: () => new CrashingProvider(),
	});
	activeSession = session;

	await assert.rejects(() => session.submit("hello before crash"), /synthetic provider crash/);
	assert.equal(queuedDuringSend, true);
	// steerFn must have been cleared in sendOnce's finally so queued messages remain editable.
	assert.equal(session.agent.unqueueMessage("queued before crash"), true);

	const lockPath = join(sessionDir, ".state", "session.lock");
	assert.equal(existsSync(lockPath), false);
	await withFileLock(lockPath, async () => {}, { nonBlocking: true });

	assert.equal(session.statusSnapshot().status, "error");
	const meta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(meta["status"], "error");
	assert.equal(meta["crashes"], 1);
	assert.equal(meta["finish_summary"], "synthetic provider crash");
	assert.equal("failed_request" in meta, false);
	assert.match(readFileSync(join(sessionDir, ".state", "last_error.txt"), "utf8"), /synthetic provider crash/);

	const transcriptText = readFileSync(join(sessionDir, "transcript.json"), "utf8");
	assert.ok(transcriptText.includes("hello before crash"));
	const journal = readJournal(sessionDir);
	const lastJournal = journal.at(-1);
	assert.equal(lastJournal?.["kind"], "turn_end");
	assert.equal(lastJournal?.["status"], "error");
	assert.equal(lastJournal?.["summary"], "synthetic provider crash");

	// Reopen a fresh session pointing at the local loopback fixture server and submit Turn 2.
	const reopened = FreehandSession.open({
		sessionDir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
	});
	assert.equal(reopened.statusSnapshot().status, "error");
	assert.equal(reopened.agent.meta.crashes, 1);
	assert.deepEqual(reopened.askedMessages().map((m) => m.text), ["hello before crash"]);

	const turn2 = await reopened.submit("follow up after crash");
	assert.equal(turn2.status, "replied");
	assert.equal(turn2.summary, "Recovered reply.");
	assert.equal(existsSync(lockPath), false);
	const settledMeta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(settledMeta["status"], "idle");
	assert.equal(settledMeta["finish_summary"], null);
	assert.equal(settledMeta["crashes"], 1);
	assert.deepEqual(reopened.askedMessages().map((m) => m.text), ["hello before crash", "follow up after crash"]);
	assert.equal(server.requests.length, 1);
	const payload = JSON.stringify(server.requests[0]);
	assert.ok(payload.includes("hello before crash"));
	assert.ok(payload.includes("follow up after crash"));
});

test("unexpected interactive provider crash after a completed tool call collapses multiline summary, preserves tool history, and recovers on reopen", async (t) => {
	const { homeDir, cwd } = fixture(t);
	await setFolderTrust(cwd, true, homeDir);
	const server = await startLoopbackResponsesServer(t, "Continued after tool crash.");
	const { dir: sessionDir } = createSession({
		homeDir,
		cwd,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: server.url,
			auth: "none",
			progress_updates: false,
		},
	});

	let calls = 0;
	class ToolThenCrashProvider extends OpenAIResponsesProvider {
		public override async send(_ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
			calls += 1;
			if (calls === 1) {
				return {
					response_id: "resp_tool_1",
					model: "fake-local",
					status: "completed",
					output: [{
						type: "function_call",
						call_id: "call_tool_crash_1",
						name: "bash",
						arguments: JSON.stringify({ command: "printf tool-ran-before-crash" }),
					}],
					usage: {
						input_tokens: 10,
						output_tokens: 5,
						input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
						output_tokens_details: { reasoning_tokens: 0 },
					},
				};
			}
			throw new TypeError("provider boom\n  after tool");
		}
	}

	const session = FreehandSession.open({
		sessionDir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
		providerFactory: () => new ToolThenCrashProvider(),
	});

	await assert.rejects(() => session.submit("run tool then crash"), (err: unknown) => err instanceof TypeError && /provider boom/.test(err.message));
	assert.equal(existsSync(join(sessionDir, ".state", "session.lock")), false);

	const meta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(meta["status"], "error");
	assert.equal(meta["crashes"], 1);
	assert.equal(meta["finish_summary"], "provider boom after tool");
	assert.equal("failed_request" in meta, false);
	const lastErr = readFileSync(join(sessionDir, ".state", "last_error.txt"), "utf8");
	assert.match(lastErr, /TypeError/);
	assert.ok(lastErr.includes("provider boom\n  after tool"));

	const transcriptText = readFileSync(join(sessionDir, "transcript.json"), "utf8");
	assert.ok(transcriptText.includes("run tool then crash"));
	assert.ok(transcriptText.includes("call_tool_crash_1"));
	assert.ok(transcriptText.includes("tool-ran-before-crash"));

	const journal = readJournal(sessionDir);
	assert.ok(journal.some((entry) => entry["kind"] === "tool_call" && entry["call_id"] === "call_tool_crash_1"));
	assert.ok(journal.some((entry) => entry["kind"] === "tool_result" && entry["call_id"] === "call_tool_crash_1"));
	const lastJournal = journal.at(-1);
	assert.equal(lastJournal?.["kind"], "turn_end");
	assert.equal(lastJournal?.["status"], "error");
	assert.equal(lastJournal?.["summary"], "provider boom after tool");

	// Empty/whitespace-only crash error falls back to the standard pointer summary and increments crashes.
	class BlankCrashProvider extends OpenAIResponsesProvider {
		public override async send(_ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
			throw new Error("   \n\t  ");
		}
	}
	const blankSession = FreehandSession.open({
		sessionDir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
		providerFactory: () => new BlankCrashProvider(),
	});
	await assert.rejects(() => blankSession.submit("blank crash"));
	const blankMeta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(blankMeta["status"], "error");
	assert.equal(blankMeta["crashes"], 2);
	assert.equal(blankMeta["finish_summary"], "harness process crashed; see .state/last_error.txt");

	const reopened = FreehandSession.open({
		sessionDir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
	});
	const turnNext = await reopened.submit("continue after tool crash");
	assert.equal(turnNext.status, "replied");
	assert.equal(turnNext.summary, "Continued after tool crash.");
	const finalMeta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(finalMeta["status"], "idle");
	assert.equal(finalMeta["finish_summary"], null);
	assert.equal(finalMeta["crashes"], 2);
	const requestPayload = JSON.stringify(server.requests[0]);
	assert.ok(requestPayload.includes("run tool then crash"));
	assert.ok(requestPayload.includes("call_tool_crash_1"));
	assert.ok(requestPayload.includes("tool-ran-before-crash"));
	assert.ok(requestPayload.includes("continue after tool crash"));
});

test("interactive cancellation mid-provider call still settles to idle with interrupt journal and zero crashes", async (t) => {
	const { homeDir, cwd } = fixture(t);
	await setFolderTrust(cwd, true, homeDir);
	const { dir: sessionDir } = createSession({
		homeDir,
		cwd,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: "http://127.0.0.1:1",
			auth: "none",
			progress_updates: false,
		},
	});

	let markEntered: () => void = () => {};
	const entered = new Promise<void>((resolve) => {
		markEntered = resolve;
	});
	class CancellableProvider extends OpenAIResponsesProvider {
		public override async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
			markEntered();
			return await new Promise<NormalizedModelResponse>((_resolve, reject) => {
				if (ctx.signal.aborted) {
					reject(new CancelledError());
					return;
				}
				ctx.signal.addEventListener("abort", () => reject(new CancelledError()), { once: true });
			});
		}
	}

	const session = FreehandSession.open({
		sessionDir,
		homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
		providerFactory: () => new CancellableProvider(),
	});

	const pending = session.submit("cancel me");
	try {
		await entered;
		session.cancel();
		const res = await pending;
		assert.deepEqual(res, { status: "error", summary: "interrupted by the user" });
	} finally {
		session.cancel();
		await pending.catch(() => {});
	}

	assert.equal(existsSync(join(sessionDir, ".state", "session.lock")), false);
	assert.equal(existsSync(join(sessionDir, ".state", "last_error.txt")), false);
	const meta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(meta["status"], "idle");
	assert.equal(meta["crashes"], 0);
	const journal = readJournal(sessionDir);
	assert.equal(journal.at(-1)?.["kind"], "interrupt");
	assert.equal(journal.some((entry) => entry["kind"] === "turn_end"), false);
});

const RUNTIME_BUNDLE_PATH = fileURLToPath(new URL("../../dist/freehandts-runtime.mjs", import.meta.url));
const CLI_ENTRY_PATH = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const SDK_ENTRY_URL = pathToFileURL(fileURLToPath(new URL("../../packages/sdk/dist/index.js", import.meta.url))).href;
const INTERRUPTED_TOOL_RESULT = "[harness] this tool call has no result: the agent process stopped before it returned";

async function waitForFile(filePath: string, timeoutMs = 15_000, child?: ChildProcess): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(filePath)) return;
		if (child && child.exitCode !== null) {
			throw new Error(`child exited early (code=${child.exitCode}, signal=${child.signalCode}) before ${filePath} appeared`);
		}
		await delay(20);
	}
	throw new Error(`timed out waiting for barrier file ${filePath}`);
}

function forceKillProcessTree(child: ChildProcess): void {
	if (!child.pid) return;
	try {
		if (process.platform === "win32") {
			child.kill();
		} else {
			process.kill(-child.pid, "SIGKILL");
		}
	} catch {
		// Process already exited.
	}
}

async function startCustomLoopbackServer(
	t: TestContext,
	handler: (req: IncomingMessage, body: JsonObject, res: ServerResponse, idx: number) => void,
): Promise<{ readonly url: string; readonly requests: JsonObject[] }> {
	const requests: JsonObject[] = [];
	const server = createServer(async (req, res) => {
		const body = await readRequestJson(req);
		const idx = requests.length;
		requests.push(body);
		handler(req, body, res, idx);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function responsesBashCall(callId: string, command: string, timeoutSec = 20): JsonObject {
	return {
		type: "function_call",
		id: `fc_${callId}`,
		call_id: callId,
		name: "bash",
		arguments: JSON.stringify({ command, timeout_s: timeoutSec }),
	};
}

function sendResponsesJson(res: ServerResponse, id: string, output: readonly JsonObject[], status = 200): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			id,
			model: "fake-local",
			status: "completed",
			output,
			usage: {
				input_tokens: 40,
				output_tokens: 12,
				input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
				output_tokens_details: { reasoning_tokens: 0 },
			},
		}),
	);
}

function barrierCommand(barrierFile: string, releaseFile: string): string {
	return `printf ready > "${barrierFile}.tmp" && mv "${barrierFile}.tmp" "${barrierFile}" && while [ ! -f "${releaseFile}" ]; do sleep 0.05; done && printf 'TOOL2_SHOULD_NOT_FINISH'`;
}

test("forced process exit mid-batch durably preserves completed tool results across SDK resume without repeating side effects or leaking credentials", async (t) => {
	const { homeDir, cwd } = fixture(t);
	await setFolderTrust(cwd, true, homeDir);
	const sideEffectFile = join(cwd, "side-effect.txt");
	const barrierFile = join(cwd, "tool2.entered");
	const releaseFile = join(cwd, "tool2.release");
	const secretKey = "sk-synthetic-secret-never-persist";

	const server = await startCustomLoopbackServer(t, (_req, _body, res, idx) => {
		if (idx === 0) {
			sendResponsesJson(res, "resp_batch_1", [
				responsesBashCall("call_first_ok", `printf 'effect-once\\n' >> "${sideEffectFile}" && printf 'TOOL1_DONE_TOKEN'`),
				responsesBashCall("call_second_killed", barrierCommand(barrierFile, releaseFile)),
			]);
			return;
		}
		sendResponsesJson(res, "resp_resumed_2", [
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Resumed via SDK cleanly." }] },
		]);
	});

	const { dir: sessionDir } = createSession({
		homeDir,
		cwd,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: `${server.url}/v1`,
			auth: "api_key",
			api_key_env: "SYNTHETIC_DURABILITY_KEY",
			stream: false,
			mid_turn_steering: false,
			progress_updates: false,
		},
	});

	const childScript = join(cwd, "sdk-child.mjs");
	writeFileSync(
		childScript,
		`import { FreehandSession } from ${JSON.stringify(SDK_ENTRY_URL)};
const session = FreehandSession.open({
	sessionDir: process.env.TEST_SESSION_DIR,
	homeDir: process.env.FREEHANDTS_HOME,
	cwd: process.env.TEST_WORKDIR,
	sandbox: "host",
	hooks: false,
});
await session.submit("run durable batch");
`,
		"utf8",
	);

	const child = spawn(process.execPath, [childScript], {
		cwd,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			FREEHANDTS_HOME: homeDir,
			TEST_SESSION_DIR: sessionDir,
			TEST_WORKDIR: cwd,
			SYNTHETIC_DURABILITY_KEY: secretKey,
		},
	});
	t.after(() => forceKillProcessTree(child));

	await waitForFile(barrierFile, 15_000, child);
	const checkpointPath = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
	assert.equal(existsSync(checkpointPath), true);
	assertPrivate(checkpointPath);
	const checkpointText = readFileSync(checkpointPath, "utf8");
	assert.ok(checkpointText.includes("call_first_ok"));
	assert.ok(checkpointText.includes("TOOL1_DONE_TOKEN"));
	assert.equal(checkpointText.includes(secretKey), false, "checkpoint must never persist credentials");
	assert.equal(checkpointText.includes("SYNTHETIC_DURABILITY_KEY"), false, "checkpoint must not persist auth config");
	assert.equal(checkpointText.includes("bash_timeout_s"), false, "checkpoint must not persist unrelated config");
	assert.equal(readFileSync(sideEffectFile, "utf8"), "effect-once\n");
	// Pre-crash transcript.json was not rewritten mid-batch.
	assert.equal(readFileSync(join(sessionDir, "transcript.json"), "utf8").includes("call_first_ok"), false);

	forceKillProcessTree(child);
	const [exitCode, exitSignal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
	if (process.platform !== "win32") {
		assert.equal(exitCode, null);
		assert.equal(exitSignal, "SIGKILL");
	}

	// Resume via public SDK entry point in a fresh session instance.
	const prevKey = process.env["SYNTHETIC_DURABILITY_KEY"];
	process.env["SYNTHETIC_DURABILITY_KEY"] = secretKey;
	t.after(() => {
		if (prevKey === undefined) delete process.env["SYNTHETIC_DURABILITY_KEY"];
		else process.env["SYNTHETIC_DURABILITY_KEY"] = prevKey;
	});

	const resumed = FreehandSession.open({
		sessionDir,
		homeDir,
		cwd,
		sandbox: "host",
		hooks: false,
	});
	const result = await resumed.submit("continue after forced exit");
	assert.equal(result.status, "replied");
	assert.equal(result.summary, "Resumed via SDK cleanly.");

	assert.equal(server.requests.length, 2);
	const req2Input = server.requests[1]?.["input"];
	assert.ok(Array.isArray(req2Input));
	const items = req2Input.filter(isJsonObject);
	const out1 = items.find((it) => it["type"] === "function_call_output" && it["call_id"] === "call_first_ok");
	const out2 = items.find((it) => it["type"] === "function_call_output" && it["call_id"] === "call_second_killed");
	assert.ok(out1, "completed tool 1 output must be present in resumed request");
	assert.ok(out2, "interrupted tool 2 must be paired in resumed request");
	assert.match(String(out1["output"]), /TOOL1_DONE_TOKEN/);
	assert.equal(out2["output"], INTERRUPTED_TOOL_RESULT);
	assert.equal(String(out2["output"]).includes("TOOL2_SHOULD_NOT_FINISH"), false);
	assert.ok(items.indexOf(out1) < items.indexOf(out2), "completed result should precede interrupted result");
	assert.ok(JSON.stringify(items).includes("1 tool call(s) had no result"));
	assert.ok(JSON.stringify(items).includes("continue after forced exit"));

	// Finished side effect was never repeated; transcript has zero open calls; sidecar is removed.
	assert.equal(readFileSync(sideEffectFile, "utf8"), "effect-once\n");
	assert.deepEqual(new OpenAIResponsesProvider().openCalls(resumed.agent.items), []);
	assert.equal(existsSync(checkpointPath), false);
	assert.ok(existsSync(join(sessionDir, "log", "outputs", "t001_c1.txt")));
	const settledMeta = readJson(join(sessionDir, ".state", "meta.json")) as JsonObject;
	assert.equal(settledMeta["status"], "idle");
	assert.equal(settledMeta["turn"], 2);
	assert.equal(settledMeta["model_calls"], 2);
	assert.equal(settledMeta["bash_calls"], 1);
	assert.equal(settledMeta["tool_calls"], 1);
});

test("forced process exit mid-batch recovers cleanly through real CLI --resume", async (t) => {
	const { homeDir, cwd } = fixture(t);
	await setFolderTrust(cwd, true, homeDir);
	const sideEffectFile = join(cwd, "cli-effect.txt");
	const barrierFile = join(cwd, "cli-tool2.entered");
	const releaseFile = join(cwd, "cli-tool2.release");

	const server = await startCustomLoopbackServer(t, (_req, _body, res, idx) => {
		if (idx === 0) {
			sendResponsesJson(res, "resp_cli_1", [
				responsesBashCall("call_cli_1", `printf 'cli-once\\n' >> "${sideEffectFile}" && printf 'CLI_TOOL1_OK'`),
				responsesBashCall("call_cli_2", barrierCommand(barrierFile, releaseFile)),
			]);
			return;
		}
		sendResponsesJson(res, "resp_cli_2", [
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "CLI resumed cleanly." }] },
		]);
	});

	writeFileSync(
		join(homeDir, "config.json"),
		JSON.stringify({
			provider: "openai-responses",
			model: "fake-local",
			api_base: `${server.url}/v1`,
			auth: "none",
			stream: false,
			mid_turn_steering: false,
			progress_updates: false,
		}),
		"utf8",
	);

	let stdout1 = "";
	const cli1 = spawn(process.execPath, [CLI_ENTRY_PATH, "--sandbox", "host", "--json", "-p", "run cli batch"], {
		cwd,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, FREEHANDTS_HOME: homeDir },
	});
	cli1.stdout.setEncoding("utf8");
	cli1.stdout.on("data", (chunk: string) => {
		stdout1 += chunk;
	});
	t.after(() => forceKillProcessTree(cli1));

	await waitForFile(barrierFile, 15_000, cli1);
	forceKillProcessTree(cli1);
	await once(cli1, "close");

	const sessionEvent = stdout1
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as JsonObject)
		.find((ev) => ev["type"] === "session");
	assert.ok(sessionEvent && typeof sessionEvent["id"] === "string" && typeof sessionEvent["path"] === "string");
	const sessionId = sessionEvent["id"];
	const sessionDir = sessionEvent["path"];

	let stdout2 = "";
	let stderr2 = "";
	const cli2 = spawn(
		process.execPath,
		[CLI_ENTRY_PATH, "--sandbox", "host", "--json", "--resume", sessionId, "-p", "resume cli batch"],
		{
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_HOME: homeDir },
		},
	);
	cli2.stdout.setEncoding("utf8");
	cli2.stdout.on("data", (chunk: string) => {
		stdout2 += chunk;
	});
	cli2.stderr.setEncoding("utf8");
	cli2.stderr.on("data", (chunk: string) => {
		stderr2 += chunk;
	});
	const [resumeCode] = (await once(cli2, "close")) as [number | null, NodeJS.Signals | null];
	assert.equal(resumeCode, 0, `CLI resume failed: ${stderr2}`);

	const resultEvent = stdout2
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as JsonObject)
		.find((ev) => ev["type"] === "result");
	assert.equal(resultEvent?.["status"], "replied");
	assert.equal(resultEvent?.["summary"], "CLI resumed cleanly.");

	assert.equal(server.requests.length, 2);
	const req2Payload = JSON.stringify(server.requests[1]);
	assert.ok(req2Payload.includes("call_cli_1"));
	assert.ok(req2Payload.includes("CLI_TOOL1_OK"));
	assert.ok(req2Payload.includes("call_cli_2"));
	assert.ok(req2Payload.includes(INTERRUPTED_TOOL_RESULT));
	assert.ok(req2Payload.includes("resume cli batch"));
	assert.equal(readFileSync(sideEffectFile, "utf8"), "cli-once\n");
	assert.equal(existsSync(join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME)), false);
});

test("bundled headless runtime preserves completed results and valid wire history across forced exit for all four providers", async (t) => {
	const providers: readonly ProviderName[] = ["openai-responses", "openai-chat", "anthropic", "gemini"];

	for (const providerName of providers) {
		const { homeDir, cwd } = fixture(t);
		const sessionDir = join(homeDir, `headless-${providerName}`);
		mkdirSync(sessionDir, { recursive: true });
		const sideEffectFile = join(cwd, `effect-${providerName}.txt`);
		const barrierFile = join(cwd, `barrier-${providerName}.entered`);
		const releaseFile = join(cwd, `barrier-${providerName}.release`);
		const cmd1 = `printf 'once\\n' >> "${sideEffectFile}" && printf 'DONE_${providerName}'`;
		const cmd2 = barrierCommand(barrierFile, releaseFile);

		const server = await startCustomLoopbackServer(t, (_req, _body, res, idx) => {
			res.writeHead(200, { "content-type": "application/json" });
			if (providerName === "openai-responses") {
				if (idx === 0) {
					res.end(
						JSON.stringify({
							id: "r1",
							model: "fake-local",
							status: "completed",
							output: [responsesBashCall("resp_call_1", cmd1), responsesBashCall("resp_call_2", cmd2)],
							usage: { input_tokens: 20, output_tokens: 8 },
						}),
					);
				} else {
					res.end(
						JSON.stringify({
							id: "r2",
							model: "fake-local",
							status: "completed",
							output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok-responses" }] }],
							usage: { input_tokens: 30, output_tokens: 5 },
						}),
					);
				}
				return;
			}
			if (providerName === "openai-chat") {
				if (idx === 0) {
					res.end(
						JSON.stringify({
							id: "chat_1",
							model: "fake-local",
							choices: [
								{
									finish_reason: "tool_calls",
									message: {
										role: "assistant",
										content: "",
										tool_calls: [
											{ id: "chat_call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: cmd1, timeout_s: 20 }) } },
											{ id: "chat_call_2", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: cmd2, timeout_s: 20 }) } },
										],
									},
								},
							],
							usage: { prompt_tokens: 20, completion_tokens: 8 },
						}),
					);
				} else {
					res.end(
						JSON.stringify({
							id: "chat_2",
							model: "fake-local",
							choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok-chat" } }],
							usage: { prompt_tokens: 30, completion_tokens: 5 },
						}),
					);
				}
				return;
			}
			if (providerName === "anthropic") {
				if (idx === 0) {
					res.end(
						JSON.stringify({
							id: "msg_1",
							model: "claude-sonnet-4-5",
							stop_reason: "tool_use",
							content: [
								{ type: "tool_use", id: "toolu_1", name: "bash", input: { command: cmd1, timeout_s: 20 } },
								{ type: "tool_use", id: "toolu_2", name: "bash", input: { command: cmd2, timeout_s: 20 } },
							],
							usage: { input_tokens: 20, output_tokens: 8 },
						}),
					);
				} else {
					res.end(
						JSON.stringify({
							id: "msg_2",
							model: "claude-sonnet-4-5",
							stop_reason: "end_turn",
							content: [{ type: "text", text: "ok-anthropic" }],
							usage: { input_tokens: 30, output_tokens: 5 },
						}),
					);
				}
				return;
			}
			if (idx === 0) {
				res.end(
					JSON.stringify({
						responseId: "gem_1",
						candidates: [
							{
								finishReason: "STOP",
								content: {
									role: "model",
									parts: [
										{ functionCall: { id: "bash:gem1", name: "bash", args: { command: cmd1, timeout_s: 20 } } },
										{ functionCall: { id: "bash:gem2", name: "bash", args: { command: cmd2, timeout_s: 20 } } },
									],
								},
							},
						],
						usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
					}),
				);
			} else {
				res.end(
					JSON.stringify({
						responseId: "gem_2",
						candidates: [
							{
								finishReason: "STOP",
								content: { role: "model", parts: [{ text: "ok-gemini" }] },
							},
						],
						usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 5 },
					}),
				);
			}
		});

		const modelByProvider: Record<ProviderName, string> = {
			"openai-responses": "fake-local",
			"openai-chat": "fake-local",
			anthropic: "claude-sonnet-4-5",
			gemini: "gemini-2.5-pro",
			copilot: "auto",
		};
		writeFileSync(
			join(sessionDir, "config.json"),
			JSON.stringify({
				provider: providerName,
				model: modelByProvider[providerName],
				api_base: `${server.url}/v1`,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
				workdir: cwd,
			}),
			"utf8",
		);
		writeFileSync(join(sessionDir, "task.md"), `Run ${providerName} batch`, "utf8");

		const child1 = spawn(process.execPath, [RUNTIME_BUNDLE_PATH], {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		});
		t.after(() => forceKillProcessTree(child1));

		await waitForFile(barrierFile, 15_000, child1);
		forceKillProcessTree(child1);
		await once(child1, "close");

		let stderr2 = "";
		const child2 = spawn(process.execPath, [RUNTIME_BUNDLE_PATH], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		});
		child2.stderr.setEncoding("utf8");
		child2.stderr.on("data", (chunk: string) => {
			stderr2 += chunk;
		});
		const [rc2] = (await once(child2, "close")) as [number | null, NodeJS.Signals | null];
		assert.equal(rc2, 0, `${providerName} headless resume failed: ${stderr2}`);

		assert.equal(readFileSync(sideEffectFile, "utf8"), "once\n", `${providerName} must not repeat tool 1`);
		assert.equal(existsSync(join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME)), false);
		assert.equal(server.requests.length, 2, `${providerName} request count`);

		const req2 = server.requests[1]!;
		const transcript = readJson(join(sessionDir, "transcript.json")) as { items: JsonObject[] };
		assert.deepEqual(getProvider(providerName).openCalls(transcript.items), [], `${providerName} openCalls`);

		if (providerName === "openai-responses") {
			const input = (req2["input"] as JsonObject[]).filter(isJsonObject);
			const i1 = input.findIndex((it) => it["type"] === "function_call_output" && it["call_id"] === "resp_call_1");
			const i2 = input.findIndex((it) => it["type"] === "function_call_output" && it["call_id"] === "resp_call_2");
			assert.ok(i1 >= 0 && i2 > i1);
			assert.match(String(input[i1]?.["output"]), /DONE_openai-responses/);
			assert.equal(input[i2]?.["output"], INTERRUPTED_TOOL_RESULT);
		} else if (providerName === "openai-chat") {
			const messages = (req2["messages"] as JsonObject[]).filter(isJsonObject);
			const i1 = messages.findIndex((m) => m["role"] === "tool" && m["tool_call_id"] === "chat_call_1");
			const i2 = messages.findIndex((m) => m["role"] === "tool" && m["tool_call_id"] === "chat_call_2");
			assert.ok(i1 >= 0 && i2 === i1 + 1, "chat tool results must be adjacent and ordered");
			assert.match(String(messages[i1]?.["content"]), /DONE_openai-chat/);
			assert.equal(messages[i2]?.["content"], INTERRUPTED_TOOL_RESULT);
			assert.deepEqual(new OpenAIChatProvider().openCalls(messages), []);
		} else if (providerName === "anthropic") {
			const messages = (req2["messages"] as JsonObject[]).filter(isJsonObject);
			const assistantIdx = messages.findIndex((m) => m["role"] === "assistant");
			assert.ok(assistantIdx >= 0);
			const reply = messages[assistantIdx + 1];
			assert.equal(reply?.["role"], "user");
			const blocks = reply?.["content"];
			assert.ok(Array.isArray(blocks));
			assert.equal(blocks.length, 2);
			const [b1, b2] = blocks;
			assert.ok(isJsonObject(b1) && isJsonObject(b2));
			assert.equal(b1["tool_use_id"], "toolu_1");
			assert.match(String(b1["content"]), /DONE_anthropic/);
			assert.equal(b2["tool_use_id"], "toolu_2");
			assert.equal(b2["content"], INTERRUPTED_TOOL_RESULT);
			assert.equal(b2["is_error"], true);
			const savedResults = transcript.items.filter(m => Array.isArray(m["content"]) &&
				m["content"].some(part => isJsonObject(part) && part["type"] === "tool_result"));
			assert.deepEqual(savedResults.map(m => m["content"]), [[b1], [b2]]);
			assert.deepEqual(new AnthropicProvider().openCalls(messages), []);
		} else {
			const contents = (req2["contents"] as JsonObject[]).filter(isJsonObject);
			const modelIdx = contents.findIndex((c) => c["role"] === "model");
			assert.ok(modelIdx >= 0);
			const r1 = contents[modelIdx + 1];
			const r2 = contents[modelIdx + 2];
			assert.equal(r1?.["role"], "user");
			assert.equal(r2?.["role"], "user");
			const p1 = Array.isArray(r1?.["parts"]) && isJsonObject(r1["parts"][0]) ? r1["parts"][0]["functionResponse"] : null;
			const p2 = Array.isArray(r2?.["parts"]) && isJsonObject(r2["parts"][0]) ? r2["parts"][0]["functionResponse"] : null;
			assert.ok(isJsonObject(p1) && isJsonObject(p2));
			assert.equal(p1["id"], "bash:gem1");
			assert.ok(isJsonObject(p1["response"]) && String(p1["response"]["output"]).includes("DONE_gemini"));
			assert.equal(p2["id"], "bash:gem2");
			assert.ok(isJsonObject(p2["response"]) && p2["response"]["output"] === INTERRUPTED_TOOL_RESULT && p2["response"]["is_error"] === true);
			assert.deepEqual(new GeminiProvider().openCalls(contents), []);
		}
	}
});

test("mid-batch legitimate transcript edit and bad-edit rollback both preserve completed tool results across forced exit", async (t) => {
	// Part A: legitimate mid-turn edit in tool 1 survives forced exit during tool 2.
	{
		const { homeDir, cwd } = fixture(t);
		const sessionDir = join(homeDir, "edit-valid");
		mkdirSync(sessionDir, { recursive: true });
		const barrierFile = join(cwd, "edit-valid.entered");
		const releaseFile = join(cwd, "edit-valid.release");
		const editedPayload = {
			items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Legitimate mid-turn edit" }] }],
		};
		writeFileSync(join(cwd, "edited-valid.json"), JSON.stringify(editedPayload), "utf8");

		const server = await startCustomLoopbackServer(t, (_req, _body, res, idx) => {
			if (idx === 0) {
				sendResponsesJson(res, "ev_1", [
					responsesBashCall("ev_call_1", `cp "${join(cwd, "edited-valid.json")}" "$FREEHANDTS_SESSION/transcript.json" && printf 'VALID_EDIT_RAN'`),
					responsesBashCall("ev_call_2", barrierCommand(barrierFile, releaseFile)),
				]);
				return;
			}
			sendResponsesJson(res, "ev_2", [
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Kept edit and result." }] },
			]);
		});

		writeFileSync(
			join(sessionDir, "config.json"),
			JSON.stringify({
				provider: "openai-responses",
				model: "fake-local",
				api_base: `${server.url}/v1`,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
				workdir: cwd,
			}),
			"utf8",
		);
		writeFileSync(join(sessionDir, "task.md"), "Original task before valid edit", "utf8");

		const child1 = spawn(process.execPath, [RUNTIME_BUNDLE_PATH], {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		});
		t.after(() => forceKillProcessTree(child1));
		await waitForFile(barrierFile, 15_000, child1);
		forceKillProcessTree(child1);
		await once(child1, "close");

		const child2 = spawn(process.execPath, [RUNTIME_BUNDLE_PATH], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		});
		const [rc2] = (await once(child2, "close")) as [number | null, NodeJS.Signals | null];
		assert.equal(rc2, 0);

		const req2 = JSON.stringify(server.requests[1]);
		assert.ok(req2.includes("Legitimate mid-turn edit"));
		assert.ok(req2.includes("VALID_EDIT_RAN"));
		assert.ok(req2.includes(INTERRUPTED_TOOL_RESULT));
		assert.equal(req2.includes("Original task before valid edit"), false);
	}

	// Part B: bad-schema mid-turn edit in tool 1 rolls back on HTTP 422 while preserving completed tool 1 result and paired tool 2.
	{
		const { homeDir, cwd } = fixture(t);
		const sessionDir = join(homeDir, "edit-rollback");
		mkdirSync(sessionDir, { recursive: true });
		const barrierFile = join(cwd, "edit-bad.entered");
		const releaseFile = join(cwd, "edit-bad.release");
		writeFileSync(join(cwd, "edited-bad.json"), JSON.stringify({ items: [{ bad_schema: true }] }), "utf8");

		const server = await startCustomLoopbackServer(t, (_req, body, res, idx) => {
			if (idx === 0) {
				sendResponsesJson(res, "eb_1", [
					responsesBashCall("eb_call_1", `cp "${join(cwd, "edited-bad.json")}" "$FREEHANDTS_SESSION/transcript.json" && printf 'BAD_EDIT_TOOL1_RAN'`),
					responsesBashCall("eb_call_2", barrierCommand(barrierFile, releaseFile)),
				]);
				return;
			}
			if (JSON.stringify(body).includes("bad_schema")) {
				res.writeHead(422, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "input[0].content: unknown variant `bad`" } }));
				return;
			}
			sendResponsesJson(res, "eb_3", [
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Rolled back and kept tool 1." }] },
			]);
		});

		writeFileSync(
			join(sessionDir, "config.json"),
			JSON.stringify({
				provider: "openai-responses",
				model: "fake-local",
				api_base: `${server.url}/v1`,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
				workdir: cwd,
			}),
			"utf8",
		);
		writeFileSync(join(sessionDir, "task.md"), "Original task before bad edit", "utf8");

		const child1 = spawn(process.execPath, [RUNTIME_BUNDLE_PATH], {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		});
		t.after(() => forceKillProcessTree(child1));
		await waitForFile(barrierFile, 15_000, child1);
		forceKillProcessTree(child1);
		await once(child1, "close");

		const child2 = spawn(process.execPath, [RUNTIME_BUNDLE_PATH], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, FREEHANDTS_SESSION: sessionDir, FREEHANDTS_HOME: homeDir },
		});
		const [rc2] = (await once(child2, "close")) as [number | null, NodeJS.Signals | null];
		assert.equal(rc2, 0);
		assert.equal(server.requests.length, 3);
		assert.ok(JSON.stringify(server.requests[1]).includes("bad_schema"));

		const recovered = JSON.stringify(server.requests[2]);
		assert.ok(recovered.includes("Original task before bad edit"));
		assert.ok(recovered.includes("BAD_EDIT_TOOL1_RAN"));
		assert.ok(recovered.includes(INTERRUPTED_TOOL_RESULT));
		assert.equal(recovered.includes("bad_schema"), false);
		assert.deepEqual(
			new OpenAIResponsesProvider().openCalls((readJson(join(sessionDir, "transcript.json")) as { items: JsonObject[] }).items),
			[],
		);
	}
});

test("all-complete batch avoids full transcript rewrites per tool, mid-batch cancel clears sidecar, and provider retry stays intact", async (t) => {
	const { homeDir, cwd } = fixture(t);
	await setFolderTrust(cwd, true, homeDir);
	const barrierFile = join(cwd, "normal-tool2.entered");
	const releaseFile = join(cwd, "normal-tool2.release");

	let failOnce503 = true;
	let modelCalls = 0;
	const server = await startCustomLoopbackServer(t, (_req, _body, res) => {
		modelCalls += 1;
		if (modelCalls === 1) {
			sendResponsesJson(res, "norm_1", [
				responsesBashCall("norm_call_1", "printf 'NORM_1_OK'"),
				responsesBashCall("norm_call_2", `printf ready > "${barrierFile}" && while [ ! -f "${releaseFile}" ]; do sleep 0.02; done && printf 'NORM_2_OK'`),
			]);
			return;
		}
		if (modelCalls === 2 && failOnce503) {
			failOnce503 = false;
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "temporary overload" } }));
			return;
		}
		sendResponsesJson(res, `norm_${modelCalls}`, [
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "All complete after retry." }] },
		]);
	});

	const { dir: sessionDir } = createSession({
		homeDir,
		cwd,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: `${server.url}/v1`,
			auth: "none",
			stream: false,
			mid_turn_steering: false,
			progress_updates: false,
			request_max_retries: 2,
		},
	});

	const session = FreehandSession.open({
		sessionDir,
		homeDir,
		cwd,
		sandbox: "host",
		hooks: false,
	});

	// Seed a large (~200 KB) pre-existing transcript to verify per-tool checkpoints do not rewrite it.
	const filler = "X".repeat(1000);
	const largeItems: JsonObject[] = [];
	for (let i = 0; i < 200; i += 1) {
		largeItems.push({ type: "message", role: "user", content: [{ type: "input_text", text: `history-${i}-${filler}` }] });
	}
	session.agent.items = largeItems;
	session.agent.meta.context_sent = true;
	session.agent.saveTranscript();
	session.agent.saveMeta();

	const transcriptPath = join(sessionDir, "transcript.json");
	const checkpointPath = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
	const beforeTranscriptSize = statSync(transcriptPath).size;
	assert.ok(beforeTranscriptSize > 200_000);

	const turnPromise = session.submit("run normal batch");
	await waitForFile(barrierFile, 15_000);

	// During tool 2 (after tool 1 completed): transcript.json has NOT been rewritten since submit() saved the user prompt,
	// while the sidecar checkpoint is small (bounded by the batch, not the >200 KB transcript).
	const midBatchInode = statSync(transcriptPath).ino;
	const midBatchTranscript = readFileSync(transcriptPath, "utf8");
	assert.equal(midBatchTranscript.includes("NORM_1_OK"), false, "transcript.json must not be rewritten per tool");
	assert.equal(existsSync(checkpointPath), true);
	const cpSize = statSync(checkpointPath).size;
	assert.ok(cpSize < 16_000, `checkpoint (${cpSize} bytes) should be bounded by batch, not transcript (${beforeTranscriptSize} bytes)`);

	writeFileSync(releaseFile, "go", "utf8");
	const res = await turnPromise;
	assert.equal(res.status, "replied");
	assert.equal(res.summary, "All complete after retry.");
	assert.notEqual(statSync(transcriptPath).ino, midBatchInode);
	assert.equal(existsSync(checkpointPath), false);
	const finalTranscript = readFileSync(transcriptPath, "utf8");
	assert.ok(finalTranscript.includes("NORM_1_OK"));
	assert.ok(finalTranscript.includes("NORM_2_OK"));
	assert.equal(modelCalls, 3, "transient 503 retry succeeded");

	// Mid-batch interactive cancellation clears checkpoint and preserves tool 1 + [interrupted] for tool 2.
	const cancelBarrier = join(cwd, "cancel-tool2.entered");
	const cancelRelease = join(cwd, "cancel-tool2.release");
	const cancelServer = await startCustomLoopbackServer(t, (_req, _body, res) => {
		sendResponsesJson(res, "cancel_1", [
			responsesBashCall("cancel_call_1", "printf 'CANCEL_TOOL1_OK'"),
			responsesBashCall("cancel_call_2", barrierCommand(cancelBarrier, cancelRelease)),
		]);
	});
	const { dir: cancelDir } = createSession({
		homeDir,
		cwd,
		surface: "graphical",
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "fake-local",
			api_base: `${cancelServer.url}/v1`,
			auth: "none",
			stream: false,
			mid_turn_steering: false,
			progress_updates: false,
		},
	});
	const cancelSession = FreehandSession.open({ sessionDir: cancelDir, homeDir, cwd, sandbox: "host", hooks: false });
	const cancelTurn = cancelSession.submit("cancel mid-batch");
	await waitForFile(cancelBarrier, 15_000);
	cancelSession.cancel();
	const cancelResult = await cancelTurn;
	assert.deepEqual(cancelResult, { status: "error", summary: "interrupted by the user" });
	assert.equal(existsSync(join(cancelDir, ".state", BATCH_CHECKPOINT_FILENAME)), false);
	const cancelTranscript = readFileSync(join(cancelDir, "transcript.json"), "utf8");
	assert.ok(cancelTranscript.includes("CANCEL_TOOL1_OK"));
	assert.ok(cancelTranscript.includes("[interrupted by the user before this finished]"));
	assert.equal((readJson(join(cancelDir, ".state", "meta.json")) as JsonObject)["crashes"], 0);
});

test("legacy no-sidecar recoveries, truncated/corrupt sidecars, and stale post-commit sidecars recover without duplication", async (t) => {
	// 1. Legacy no-sidecar wrapped & bare-list transcripts with unpaired tool calls still repair on resume.
	for (const bareList of [false, true]) {
		const { homeDir, cwd } = fixture(t);
		await setFolderTrust(cwd, true, homeDir);
		const server = await startLoopbackResponsesServer(t, bareList ? "Recovered bare-list." : "Recovered wrapped.");
		const { dir: sessionDir } = createSession({
			homeDir,
			cwd,
			surface: "graphical",
			sandbox: "host",
			overrides: {
				provider: "openai-responses",
				model: "fake-local",
				api_base: server.url,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
			},
		});
		const legacyItems: JsonObject[] = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "legacy turn" }] },
			responsesBashCall("legacy_open_call", "printf hi"),
		];
		const raw = JSON.stringify(bareList ? legacyItems : { items: legacyItems });
		mkdirSync(join(sessionDir, ".state"), { recursive: true });
		writeFileSync(join(sessionDir, "transcript.json"), raw, "utf8");
		writeFileSync(
			join(sessionDir, ".state", "meta.json"),
			JSON.stringify({
				turn: 1,
				t0: Date.now() / 1000,
				status: "running",
				finish_summary: null,
				model_calls: 1,
				input_tokens: 10,
				cached_tokens: 0,
				cache_write_tokens: 0,
				output_tokens: 5,
				reasoning_tokens: 0,
				cost_usd: 0,
				last_context_tokens: 10,
				model_latency_s: 0.1,
				throttle_waits: 0,
				throttle_wait_s: 0,
				tool_calls: 1,
				bash_calls: 0,
				patches: 0,
				images: 0,
				restarts: 0,
				crashes: 0,
				transcript_edits: 0,
				config_reloads: 0,
				prompt_reloads: 0,
				src_hash: "",
				transcript_sha: "",
				version: "0.1.3",
				cost_known: true,
				session_id: "0123456789abcdef0123456789abcdef",
				auth: "none",
				context_sent: true,
			}),
			"utf8",
		);
		assert.equal(existsSync(join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME)), false);
		const reopened = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		const res = await reopened.submit("resume legacy");
		assert.equal(res.status, "replied");
		const reqPayload = JSON.stringify(server.requests[0]);
		assert.ok(reqPayload.includes("legacy_open_call"));
		assert.ok(reqPayload.includes(INTERRUPTED_TOOL_RESULT));
		assert.deepEqual(new OpenAIResponsesProvider().openCalls(reopened.agent.items), []);
	}

	// 2. Truncated trailing tool_result line preserves earlier completed tool result and marks truncated tool interrupted.
	{
		const { homeDir, cwd } = fixture(t);
		await setFolderTrust(cwd, true, homeDir);
		const server = await startLoopbackResponsesServer(t, "Recovered truncated sidecar.");
		const { dir: sessionDir } = createSession({
			homeDir,
			cwd,
			surface: "graphical",
			sandbox: "host",
			overrides: {
				provider: "openai-responses",
				model: "fake-local",
				api_base: server.url,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
			},
		});
		const init = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		init.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "base prompt" }] }];
		init.agent.meta.context_sent = true;
		init.agent.saveTranscript();
		init.agent.saveMeta();

		const cpPath = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
		const startLine = JSON.stringify({
			v: 1,
			kind: "batch_start",
			batch_id: "batch-trunc",
			provider: "openai-responses",
			base_transcript_sha: init.agent.transcriptSha,
			prefix_items: [],
			digest_items: [responsesBashCall("trunc_1", "echo 1"), responsesBashCall("trunc_2", "echo 2")],
			call_ids: ["trunc_1", "trunc_2"],
			notes: [],
			meta: {
				turn: 1,
				model_calls: 1,
				input_tokens: 15,
				cached_tokens: 0,
				cache_write_tokens: 0,
				output_tokens: 6,
				reasoning_tokens: 0,
				cost_usd: 0,
				cost_known: true,
				last_context_tokens: 15,
				model_latency_s: 0.2,
				tool_calls: 0,
				bash_calls: 0,
			},
		});
		const res1Line = JSON.stringify({
			v: 1,
			kind: "tool_result",
			batch_id: "batch-trunc",
			call_id: "trunc_1",
			item: { type: "function_call_output", call_id: "trunc_1", output: "TRUNC_1_SAVED\n[exit 0, 0.0s]" },
			tool_calls: 1,
			bash_calls: 1,
		});
		writeFileSync(cpPath, `${startLine}\n${res1Line}\n{"v":1,"kind":"tool_result","batch_id":"batch-trunc","call_id":"tru`, "utf8");

		const resumed = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		const res = await resumed.submit("continue after partial line");
		assert.equal(res.status, "replied");
		assert.equal(existsSync(cpPath), false);
		const reqPayload = JSON.stringify(server.requests[0]);
		assert.ok(reqPayload.includes("TRUNC_1_SAVED"));
		assert.ok(reqPayload.includes(INTERRUPTED_TOOL_RESULT));
		assert.deepEqual(new OpenAIResponsesProvider().openCalls(resumed.agent.items), []);
	}

	// 3. Corrupt line-1 sidecar is preserved as durable evidence rather than silently cleared.
	{
		const { homeDir, cwd } = fixture(t);
		await setFolderTrust(cwd, true, homeDir);
		const server = await startLoopbackResponsesServer(t, "Should not run over corrupt sidecar.");
		const { dir: sessionDir } = createSession({
			homeDir,
			cwd,
			surface: "graphical",
			sandbox: "host",
			overrides: {
				provider: "openai-responses",
				model: "fake-local",
				api_base: server.url,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
			},
		});
		const cpPath = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
		mkdirSync(join(sessionDir, ".state"), { recursive: true });
		writeFileSync(cpPath, "{not valid json\n", { encoding: "utf8", mode: 0o600 });
		// open() stays read-only and does not touch or delete the sidecar.
		const resumed = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		assert.equal(readFileSync(cpPath, "utf8"), "{not valid json\n");
		await assert.rejects(() => resumed.submit("hello with corrupt sidecar"), BatchCheckpointRecoveryError);
		assert.equal(existsSync(cpPath), true);
		assert.equal(readFileSync(cpPath, "utf8"), "{not valid json\n");
		assert.equal(existsSync(join(sessionDir, ".state", "session.lock")), false);
		assert.equal(server.requests.length, 0);
	}

	// 4. Stale sidecar left after saveTranscript() already committed the batch never duplicates calls/results.
	{
		const { homeDir, cwd } = fixture(t);
		await setFolderTrust(cwd, true, homeDir);
		const server = await startLoopbackResponsesServer(t, "Recovered stale sidecar.");
		const { dir: sessionDir } = createSession({
			homeDir,
			cwd,
			surface: "graphical",
			sandbox: "host",
			overrides: {
				provider: "openai-responses",
				model: "fake-local",
				api_base: server.url,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
			},
		});
		const init = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		init.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "first turn" }] }];
		init.agent.meta.context_sent = true;
		init.agent.saveTranscript();
		init.agent.saveMeta();
		const baseSha = init.agent.transcriptSha;

		// Simulate saveTranscript() finishing (writing transcript.json + last_good.json) and crashing right before saveMeta().
		const callItem = responsesBashCall("stale_call_1", "echo ok");
		const outItem: JsonObject = { type: "function_call_output", call_id: "stale_call_1", output: "STALE_ONCE\n[exit 0, 0.0s]" };
		init.agent.items.push(callItem, outItem);
		init.agent.saveTranscript();
		// Intentionally do NOT call init.agent.saveMeta() so meta.json still has baseSha!

		const cpPath = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
		writeFileSync(
			cpPath,
			`${JSON.stringify({
				v: 1,
				kind: "batch_start",
				batch_id: "batch-stale",
				provider: "openai-responses",
				base_transcript_sha: baseSha,
				prefix_items: [],
				digest_items: [callItem],
				call_ids: ["stale_call_1"],
				notes: [],
				meta: {
					turn: 1,
					model_calls: 1,
					input_tokens: 10,
					cached_tokens: 0,
					cache_write_tokens: 0,
					output_tokens: 4,
					reasoning_tokens: 0,
					cost_usd: 0,
					cost_known: true,
					last_context_tokens: 10,
					model_latency_s: 0.1,
					tool_calls: 0,
					bash_calls: 0,
				},
			})}\n${JSON.stringify({
				v: 1,
				kind: "tool_result",
				batch_id: "batch-stale",
				call_id: "stale_call_1",
				item: outItem,
				tool_calls: 1,
				bash_calls: 1,
			})}\n`,
			"utf8",
		);

		const resumed = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		const res = await resumed.submit("follow up after stale sidecar");
		assert.equal(res.status, "replied");
		assert.equal(existsSync(cpPath), false);
		const reqInput = (server.requests[0]?.["input"] as JsonObject[]).filter(isJsonObject);
		assert.equal(
			reqInput.filter((it) => it["type"] === "function_call" && it["call_id"] === "stale_call_1").length,
			1,
			"stale sidecar must never duplicate function_call",
		);
		assert.equal(
			reqInput.filter((it) => it["type"] === "function_call_output" && it["call_id"] === "stale_call_1").length,
			1,
			"stale sidecar must never duplicate function_call_output",
		);
		assert.equal(
			JSON.stringify(reqInput).includes("loaded your edited transcript.json"),
			false,
			"post-saveTranscript pre-saveMeta recovery must not emit a spurious edit note",
		);
	}
});

test("incremental JSONL checkpoint recovers >32 MiB records, many-record batches, UTF-8 chunk boundaries, and genuinely torn tails while preserving unrecoverable evidence", async (t) => {
	const sampleMeta: BatchCheckpointMeta = {
		turn: 1,
		model_calls: 1,
		input_tokens: 25,
		cached_tokens: 0,
		cache_write_tokens: 0,
		output_tokens: 10,
		reasoning_tokens: 0,
		cost_usd: 0,
		cost_known: true,
		last_context_tokens: 25,
		model_latency_s: 0.1,
		tool_calls: 0,
		bash_calls: 0,
	};

	// 1. Valid 32 MiB record b between a and c (total > 33.5 MiB), UTF-8 straddling 64 KiB chunk boundary,
	//    plus genuinely torn trailing record d (including incomplete UTF-8 lead bytes), recovered via public SDK resume.
	{
		const { homeDir, cwd } = fixture(t);
		await setFolderTrust(cwd, true, homeDir);
		const server = await startLoopbackResponsesServer(t, "Recovered >32 MiB batch.");
		const { dir: sessionDir } = createSession({
			homeDir,
			cwd,
			surface: "graphical",
			sandbox: "host",
			overrides: {
				provider: "openai-responses",
				model: "fake-local",
				api_base: server.url,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
			},
		});
		const init = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		init.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "large batch task" }] }];
		init.agent.meta.context_sent = true;
		init.agent.saveTranscript();
		init.agent.saveMeta();

		const cpPath = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
		writeBatchCheckpointStart(cpPath, {
			v: 1,
			kind: "batch_start",
			batch_id: "batch-large-32m",
			provider: "openai-responses",
			base_transcript_sha: init.agent.transcriptSha,
			prefix_items: [],
			digest_items: [
				responsesBashCall("a", "echo a"),
				responsesBashCall("b", "echo b"),
				responsesBashCall("c", "echo c"),
				responsesBashCall("d", "echo d"),
			],
			call_ids: ["a", "b", "c", "d"],
			notes: [],
			meta: sampleMeta,
		});
		appendBatchCheckpointResult(cpPath, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-large-32m",
			call_id: "a",
			item: { type: "function_call_output", call_id: "a", output: "RESULT_A_OK" },
			tool_calls: 1,
			bash_calls: 1,
		});
		// Place multi-byte UTF-8 sequence ("🌲中文") right across the 64 KiB chunk boundary inside a 32 MiB payload.
		const boundaryMarker = "🌲中文";
		const prefixPad = "B".repeat(BATCH_CHECKPOINT_READ_CHUNK_BYTES - 10);
		const largePayload = `${prefixPad}${boundaryMarker}${"B".repeat(32 * 1024 * 1024 - prefixPad.length - boundaryMarker.length)}`;
		appendBatchCheckpointResult(cpPath, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-large-32m",
			call_id: "b",
			item: { type: "function_call_output", call_id: "b", output: largePayload },
			tool_calls: 2,
			bash_calls: 2,
		});
		appendBatchCheckpointResult(cpPath, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-large-32m",
			call_id: "c",
			item: { type: "function_call_output", call_id: "c", output: "RESULT_C_OK" },
			tool_calls: 3,
			bash_calls: 3,
		});
		// Append genuinely torn final line for d (no trailing newline, plus split UTF-8 bytes at EOF).
		appendFileSync(
			cpPath,
			Buffer.concat([
				Buffer.from('{"v":1,"kind":"tool_result","batch_id":"batch-large-32m","call_id":"d","item":{"output":"partial', "utf8"),
				Buffer.from([0xf0, 0x9f]),
			]),
		);

		assertPrivate(cpPath);
		assert.ok(statSync(cpPath).size > 33_555_000, "fixture must exceed old 32 MiB cap");

		const directRead = readBatchCheckpoint(cpPath);
		assert.ok(directRead);
		assert.deepEqual(directRead.results.map((r) => r.call_id), ["a", "b", "c"]);
		assert.equal(directRead.results[0]?.item["output"], "RESULT_A_OK");
		assert.equal(directRead.results[1]?.item["output"], largePayload);
		assert.equal(directRead.results[2]?.item["output"], "RESULT_C_OK");

		// FreehandSession.open() stays read-only and leaves checkpoint untouched until locked submit().
		const resumed = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		assert.equal(existsSync(cpPath), true);

		const res = await resumed.submit("continue after 32 MiB batch");
		assert.equal(res.status, "replied");
		assert.equal(existsSync(cpPath), false);

		assert.equal(server.requests.length, 1);
		const reqInput = (server.requests[0]?.["input"] as JsonObject[]).filter(isJsonObject);
		const outById = new Map(
			reqInput
				.filter((it) => it["type"] === "function_call_output" && typeof it["call_id"] === "string")
				.map((it) => [String(it["call_id"]), String(it["output"] ?? "")]),
		);
		assert.equal(outById.get("a"), "RESULT_A_OK");
		assert.equal(outById.get("b"), largePayload);
		assert.equal(outById.get("c"), "RESULT_C_OK");
		assert.equal(outById.get("d"), INTERRUPTED_TOOL_RESULT);
		assert.deepEqual(new OpenAIResponsesProvider().openCalls(resumed.agent.items), []);
	}

	// 2. Many small valid records totaling > 34 MiB (with UTF-8 across chunk boundaries) all recover incrementally.
	{
		const { homeDir } = fixture(t);
		const cpPath = join(homeDir, BATCH_CHECKPOINT_FILENAME);
		const count = 1100;
		const callIds = Array.from({ length: count }, (_, idx) => `small_${idx}`);
		writeBatchCheckpointStart(cpPath, {
			v: 1,
			kind: "batch_start",
			batch_id: "batch-many-small",
			provider: "openai-responses",
			base_transcript_sha: "base",
			prefix_items: [],
			digest_items: [],
			call_ids: callIds,
			notes: [],
			meta: sampleMeta,
		});
		const chunkText = `🌲${"x".repeat(32_000)}中文`;
		for (let i = 0; i < count; i += 1) {
			appendBatchCheckpointResult(cpPath, {
				v: 1,
				kind: "tool_result",
				batch_id: "batch-many-small",
				call_id: `small_${i}`,
				item: { type: "function_call_output", call_id: `small_${i}`, output: `${i}:${chunkText}` },
				tool_calls: i + 1,
				bash_calls: i + 1,
			});
		}
		assertPrivate(cpPath);
		assert.ok(statSync(cpPath).size > 32 * 1024 * 1024, "many small records must exceed 32 MiB total");
		const loaded = readBatchCheckpoint(cpPath);
		assert.ok(loaded);
		assert.equal(loaded.results.length, count);
		assert.equal(loaded.results[0]?.item["output"], `0:${chunkText}`);
		assert.equal(loaded.results[count - 1]?.item["output"], `${count - 1}:${chunkText}`);
	}

	// 3. Writer/reader line-limit contract symmetry and durable evidence preservation on unrecoverable mid-batch records.
	{
		const { homeDir, cwd } = fixture(t);
		await setFolderTrust(cwd, true, homeDir);
		const cpPath = join(homeDir, "limit-check.jsonl");
		const startRecord = {
			v: 1 as const,
			kind: "batch_start" as const,
			batch_id: "batch-limit",
			provider: "openai-responses" as const,
			base_transcript_sha: "sha0",
			prefix_items: [] as readonly JsonObject[],
			digest_items: [responsesBashCall("a", "echo a"), responsesBashCall("b", "echo b"), responsesBashCall("c", "echo c")],
			call_ids: ["a", "b", "c"],
			notes: [] as readonly string[],
			meta: sampleMeta,
		};
		assert.throws(() => writeBatchCheckpointStart(cpPath, startRecord, { maxLineBytes: 64 }), RangeError);
		assert.equal(existsSync(cpPath), false);
		assert.equal(readdirSync(homeDir).some((name) => name.endsWith(".tmp")), false);

		writeBatchCheckpointStart(cpPath, startRecord);
		appendBatchCheckpointResult(cpPath, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-limit",
			call_id: "a",
			item: { type: "function_call_output", call_id: "a", output: "ok-a" },
			tool_calls: 1,
			bash_calls: 1,
		});
		const oversizedResult = {
			v: 1 as const,
			kind: "tool_result" as const,
			batch_id: "batch-limit",
			call_id: "b",
			item: { type: "function_call_output", call_id: "b", output: "Y".repeat(2048) },
			tool_calls: 2,
			bash_calls: 2,
		};
		assert.throws(() => appendBatchCheckpointResult(cpPath, oversizedResult, { maxLineBytes: 512 }), RangeError);
		appendBatchCheckpointResult(cpPath, oversizedResult);
		appendBatchCheckpointResult(cpPath, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-limit",
			call_id: "c",
			item: { type: "function_call_output", call_id: "c", output: "ok-c" },
			tool_calls: 3,
			bash_calls: 3,
		});
		// Reading with a tighter maxLineBytes reports unrecoverable rather than returning only [a].
		const restricted = loadBatchCheckpoint(cpPath, { maxLineBytes: 1024 });
		assert.equal(restricted.status, "unrecoverable");
		assert.equal(restricted.lineNumber, 3);
		assert.throws(() => readBatchCheckpoint(cpPath, { maxLineBytes: 1024 }), BatchCheckpointRecoveryError);

		// End-to-end session: a corrupt newline-terminated middle record before c must preserve the checkpoint on disk
		// and refuse to mislabel b/c as interrupted or send a model request.
		const server = await startLoopbackResponsesServer(t, "Should not send.");
		const { dir: sessionDir } = createSession({
			homeDir,
			cwd,
			surface: "graphical",
			sandbox: "host",
			overrides: {
				provider: "openai-responses",
				model: "fake-local",
				api_base: server.url,
				auth: "none",
				stream: false,
				mid_turn_steering: false,
				progress_updates: false,
			},
		});
		const init = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		init.agent.items = [{ type: "message", role: "user", content: [{ type: "input_text", text: "preserve evidence" }] }];
		init.agent.meta.context_sent = true;
		init.agent.saveTranscript();
		init.agent.saveMeta();
		const transcriptBefore = readFileSync(join(sessionDir, "transcript.json"), "utf8");

		const sessionCp = join(sessionDir, ".state", BATCH_CHECKPOINT_FILENAME);
		writeBatchCheckpointStart(sessionCp, {
			...startRecord,
			batch_id: "batch-corrupt-mid",
			base_transcript_sha: init.agent.transcriptSha,
		});
		appendBatchCheckpointResult(sessionCp, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-corrupt-mid",
			call_id: "a",
			item: { type: "function_call_output", call_id: "a", output: "COMPLETED_A" },
			tool_calls: 1,
			bash_calls: 1,
		});
		appendFileSync(sessionCp, "{corrupt middle record\n", { encoding: "utf8", mode: 0o600 });
		appendBatchCheckpointResult(sessionCp, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-corrupt-mid",
			call_id: "c",
			item: { type: "function_call_output", call_id: "c", output: "COMPLETED_C" },
			tool_calls: 3,
			bash_calls: 3,
		});
		const checkpointBefore = readFileSync(sessionCp, "utf8");

		const reopened = FreehandSession.open({ sessionDir, homeDir, cwd, sandbox: "host", hooks: false });
		assert.equal(readFileSync(sessionCp, "utf8"), checkpointBefore);
		await assert.rejects(() => reopened.submit("attempt resume"), BatchCheckpointRecoveryError);
		assert.equal(existsSync(sessionCp), true, "unrecoverable checkpoint must be preserved as durable evidence");
		assert.equal(readFileSync(sessionCp, "utf8"), checkpointBefore);
		assertPrivate(sessionCp);
		assert.equal(readFileSync(join(sessionDir, "transcript.json"), "utf8"), transcriptBefore, "must not mislabel completed calls as interrupted");
		assert.equal(existsSync(join(sessionDir, ".state", "session.lock")), false);
		assert.equal(server.requests.length, 0);
	}
});
