import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	CancelledError,
	isJsonObject,
	OpenAIResponsesProvider,
	withFileLock,
	type JsonObject,
	type NormalizedModelResponse,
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
