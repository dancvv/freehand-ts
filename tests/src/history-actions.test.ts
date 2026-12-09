import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { Agent, IMAGE_REMOVED_NOTE, imagePart, isJsonObject, SessionBusyError, type JsonObject, type ProviderName } from "@freehandts/core";
import {
	alignMessageRecords,
	createBashExecutor,
	createSession,
	keptRecordPrefixLength,
	readTranscriptItems,
	recordMatchesUser,
	saveSetting,
	sessionSandboxConfig,
	setFolderTrust,
	setSessionTitle,
} from "@freehandts/host";
import {
	askedMessages,
	computeCutPoint,
	FreehandSession,
	HistoryActionError,
	listStoredImages,
	readMessageRecords,
	runJsonlRpcServer,
	TryAgainSendError,
} from "@freehandts/sdk";

// 1x1 valid PNG fixture (identical to upstream test_web_server_extras.PNG).
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);
const PNG_BASE64 = PNG.toString("base64");
const MARKER = "alpha-marker-file";
const PREFIX = "Q-first";
const Q = "Q-second-with-picture";
const FIRST = "Answer-first";
const LAST = "Answer-second";
const PROVIDERS = ["openai-responses", "openai-chat", "anthropic"] as const;

type OfficialProvider = (typeof PROVIDERS)[number];

function git(cwd: string, ...args: string[]): void {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	execFileSync(
		"git",
		[
			"-c", "user.name=Fixture",
			"-c", "user.email=fixture@localhost",
			"-c", "core.hooksPath=/dev/null",
			"-c", "commit.gpgsign=false",
			...args,
		],
		{
			cwd,
			env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			stdio: "ignore",
		},
	);
}

function makeFixtureEnv(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-history-actions-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const homeDir = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "README.md"), "# fixture\n", "utf8");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	return { root, cwd, homeDir };
}

function readBody(req: IncomingMessage): Promise<JsonObject> {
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

function sendResponsesSse(res: ServerResponse, resp: JsonObject): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: resp })}\n\n`);
	res.end();
}

function sendChatSse(
	res: ServerResponse,
	payload: { readonly content?: string; readonly toolCalls?: readonly { readonly name: string; readonly args: JsonObject }[] },
): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	if (payload.content) {
		res.write(
			`data: ${JSON.stringify({
				id: "chatcmpl_fake",
				choices: [{ index: 0, delta: { role: "assistant", content: payload.content }, finish_reason: null }],
			})}\n\n`,
		);
	}
	if (payload.toolCalls) {
		for (let i = 0; i < payload.toolCalls.length; i += 1) {
			const call = payload.toolCalls[i]!;
			res.write(
				`data: ${JSON.stringify({
					id: "chatcmpl_fake",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								tool_calls: [
									{
										index: i,
										id: `call_chat_${i + 1}`,
										type: "function",
										function: { name: call.name, arguments: JSON.stringify(call.args) },
									},
								],
							},
							finish_reason: null,
						},
					],
				})}\n\n`,
			);
		}
	}
	res.write(
		`data: ${JSON.stringify({
			id: "chatcmpl_fake",
			choices: [{ index: 0, delta: {}, finish_reason: payload.toolCalls ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 99, completion_tokens: 4 },
		})}\n\n`,
	);
	res.write("data: [DONE]\n\n");
	res.end();
}

function sendAnthropicSse(
	res: ServerResponse,
	blocks: readonly (
		| { readonly kind: "text"; readonly text: string }
		| { readonly kind: "tool"; readonly id: string; readonly name: string; readonly input: JsonObject }
	)[],
): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: { id: "msg_fake", type: "message", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 99, output_tokens: 1 } },
		})}\n\n`,
	);
	blocks.forEach((block, index) => {
		if (block.kind === "text") {
			res.write(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index,
					content_block: { type: "text", text: "" },
				})}\n\n`,
			);
			res.write(
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index,
					delta: { type: "text_delta", text: block.text },
				})}\n\n`,
			);
			res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`);
		} else {
			res.write(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
				})}\n\n`,
			);
			res.write(
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
				})}\n\n`,
			);
			res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`);
		}
	});
	const stopReason = blocks.some((b) => b.kind === "tool") ? "tool_use" : "end_turn";
	res.write(
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: stopReason },
			usage: { output_tokens: 4 },
		})}\n\n`,
	);
	res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
	res.end();
}

async function startOfficialFixtureServer(
	t: TestContext,
	provider: OfficialProvider,
	actions: readonly ("text" | "tool" | "error" | "last" | "tail")[],
	cwd: string,
	customText?: (stepIndex: number, action: string) => string,
) {
	const requests: JsonObject[] = [];
	const observed: string[][] = [];
	const command = `printf 'one tool effect\\n' >> ${MARKER}`;
	const params: JsonObject = { command, description: "Write local fixture evidence", timeout_s: 5 };

	const server = createServer(async (req, res) => {
		const body = await readBody(req);
		const stepIdx = requests.length;
		requests.push(body);
		const markerPath = join(cwd, MARKER);
		observed.push(
			existsSync(markerPath)
				? readFileSync(markerPath, "utf8").split("\n").filter((l) => l.length > 0)
				: [],
		);
		const action = actions[stepIdx] ?? "tail";
		const answerText = customText
			? customText(stepIdx, action)
			: action === "text"
				? FIRST
				: action === "last"
					? LAST
					: "Branch-only-answer";

		if (action === "error") {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					type: "error",
					error: { type: "authentication_error", message: "fixture denied" },
				}),
			);
			return;
		}
		if (provider === "openai-responses") {
			const out: JsonObject =
				action === "tool"
					? {
							type: "function_call",
							call_id: `call_${stepIdx}`,
							name: "bash",
							arguments: JSON.stringify(params),
					  }
					: {
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: answerText }],
					  };
			sendResponsesSse(res, {
				id: `resp_${stepIdx}`,
				model: "fake",
				status: "completed",
				output: [out],
				usage: { input_tokens: 99, output_tokens: 4 },
			});
		} else if (provider === "openai-chat") {
			sendChatSse(res, action === "tool" ? { toolCalls: [{ name: "bash", args: params }] } : { content: answerText });
		} else {
			sendAnthropicSse(
				res,
				action === "tool"
					? [{ kind: "tool", id: `toolu_${stepIdx}`, name: "bash", input: params }]
					: [{ kind: "text", text: answerText }],
			);
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const port = (server.address() as AddressInfo).port;
	return { url: `http://127.0.0.1:${port}`, requests, observed };
}

function responseItems(body: JsonObject): unknown {
	return body["input"] ?? body["messages"];
}

function countImages(value: unknown): number {
	if (Array.isArray(value)) return value.reduce((sum, item) => sum + countImages(item), 0);
	if (isJsonObject(value)) {
		const typ = value["type"];
		if (typ === "image" || typ === "image_url" || typ === "input_image") return 1;
		return Object.values(value).reduce<number>((sum, item) => sum + countImages(item), 0);
	}
	return 0;
}

async function openConfiguredSession(params: {
	readonly cwd: string;
	readonly homeDir: string;
	readonly provider: OfficialProvider;
	readonly url: string;
	readonly sessionDir?: string;
}): Promise<FreehandSession> {
	process.env["FH_LOCAL_TEST_KEY"] = "local-test-only";
	const modelMap: Record<OfficialProvider, string> = {
		"openai-responses": "gpt-6.1-sol",
		"openai-chat": "fixture/chat",
		anthropic: "claude-opus-5-5",
	};
	await setFolderTrust(params.cwd, true, params.homeDir);
	await saveSetting("provider", params.provider, params.homeDir);
	await saveSetting("model", modelMap[params.provider], params.homeDir);
	await saveSetting("api_base", params.url, params.homeDir);
	await saveSetting("api_key_env", "FH_LOCAL_TEST_KEY", params.homeDir);
	await saveSetting("progress_updates", false, params.homeDir);
	return FreehandSession.open({
		cwd: params.cwd,
		homeDir: params.homeDir,
		surface: "graphical",
		sandbox: "host",
		hooks: false,
		...(params.sessionDir ? { sessionDir: params.sessionDir } : {}),
	});
}

for (const provider of PROVIDERS) {
	test(`official Try again after committed Bash and stored image (${provider})`, async (t) => {
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startOfficialFixtureServer(t, provider, ["text", "tool", "error", "last"], cwd);
		const session = await openConfiguredSession({ cwd, homeDir, provider, url: fake.url });
		const pic = imagePart(PNG);
		assert.ok(pic);

		const r1 = await session.submit(PREFIX);
		assert.equal(r1.status, "replied");
		const r2 = await session.submit(Q, [pic]);
		assert.equal(r2.status, "error");
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");

		const { rewound, result: r3 } = await session.tryAgain();
		assert.equal(rewound.conversation, true);
		assert.equal(rewound.n, 1);
		assert.equal(rewound.text, Q);
		assert.equal(rewound.pictures.length, 1);
		assert.equal(createHash("sha256").update(rewound.pictures[0]!.bytes).digest("hex"), createHash("sha256").update(PNG).digest("hex"));
		assert.equal(r3.status, "replied");
		assert.equal(r3.summary, LAST);

		assert.equal(fake.requests.length, 4);
		const sent = responseItems(fake.requests[3]!);
		const previous = responseItems(fake.requests[1]!);
		const sentJson = JSON.stringify(sent);
		assert.equal(sentJson.split(Q).length - 1, 1);
		assert.ok(sentJson.includes(PREFIX));
		assert.ok(sentJson.includes(FIRST));
		assert.ok(!sentJson.includes(LAST));
		assert.ok(!sentJson.includes("printf 'one tool effect"));
		assert.ok(!sentJson.includes("Write local fixture evidence"));
		assert.ok(
			sentJson.includes("the user rewound the conversation to before one of their messages; the files kept the changes made after it: alpha-marker-file."),
		);
		assert.equal(countImages(sent), 1);
		assert.equal(countImages(previous), 1);
		assert.ok(sentJson.includes(PNG_BASE64));
		assert.deepEqual(fake.observed, [[], [], ["one tool effect"], ["one tool effect"]]);
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");
		assert.deepEqual(listStoredImages(session.sessionDir), ["0001.png", "0002.png"]);

		const asked = session.askedMessages();
		assert.deepEqual(asked.map((m) => m.text), [PREFIX, Q]);
		assert.deepEqual(asked[1]!.pictures, ["0002.png"]);
		const records = readMessageRecords(session.sessionDir);
		assert.equal(records.length, 2);
		assert.equal(typeof records[0]!.items, "number");
		assert.equal(typeof records[1]!.items, "number");
		assert.ok(records[1]!.items! > records[0]!.items!);
	});
}

for (const mode of ["conversation", "code", "both"] as const) {
	test(`three-mode rewind (${mode}) with disk-safe scope preview`, async (t) => {
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startOfficialFixtureServer(t, "openai-responses", ["text", "tool", "last"], cwd);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
		const pic = imagePart(PNG);
		assert.ok(pic);

		await session.submit(PREFIX);
		await session.submit(Q, [pic]);
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");
		assert.equal(fake.requests.length, 3);

		const preview = await session.rewindPreview(1);
		assert.equal(preview.canRevertConversation, true);
		assert.equal(preview.canRevertFiles, true);
		assert.equal(preview.off, null);
		assert.deepEqual(preview.files.map((f) => f.path), [MARKER]);
		// Preview must never modify files or send model requests.
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");
		assert.equal(fake.requests.length, 3);

		const res = await session.rewind(1, mode);
		assert.equal(fake.requests.length, 3);
		if (mode === "code") {
			assert.equal(res.conversation, false);
			assert.equal(res.text, "");
			assert.equal(res.pictures.length, 0);
			assert.equal(res.fileCount, 1);
			assert.equal(existsSync(join(cwd, MARKER)), false);
			assert.deepEqual(session.askedMessages().map((m) => m.text), [PREFIX, Q]);
		} else if (mode === "conversation") {
			assert.equal(res.conversation, true);
			assert.equal(res.text, Q);
			assert.equal(res.pictures.length, 1);
			assert.equal(res.fileCount, 0);
			assert.equal(existsSync(join(cwd, MARKER)), true);
			assert.deepEqual(session.askedMessages().map((m) => m.text), [PREFIX]);
		} else {
			assert.equal(res.conversation, true);
			assert.equal(res.text, Q);
			assert.equal(res.pictures.length, 1);
			assert.equal(res.fileCount, 1);
			assert.equal(existsSync(join(cwd, MARKER)), false);
			assert.deepEqual(session.askedMessages().map((m) => m.text), [PREFIX]);
		}
	});
}

for (const provider of PROVIDERS) {
	test(`historical per-reply branch preserves provider-native items, source session, and cwd (${provider})`, async (t) => {
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startOfficialFixtureServer(t, provider, ["text", "tool", "last", "tail"], cwd);
		const session = await openConfiguredSession({ cwd, homeDir, provider, url: fake.url });
		const pic = imagePart(PNG);
		assert.ok(pic);

		await session.submit(PREFIX, [pic]);
		await session.submit(Q);
		setSessionTitle(session.sessionDir, "Plans");
		const transcriptBefore = readFileSync(join(session.sessionDir, "transcript.json"));
		assert.equal(fake.requests.length, 3);

		const branched = await session.branch(0);
		assert.notEqual(branched.sessionDir, session.sessionDir);
		assert.equal(fake.requests.length, 3);
		assert.deepEqual(readFileSync(join(session.sessionDir, "transcript.json")), transcriptBefore);
		assert.deepEqual(listStoredImages(branched.sessionDir), listStoredImages(session.sessionDir));
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");

		const child = FreehandSession.open({
			sessionDir: branched.sessionDir,
			homeDir,
			surface: "graphical",
			hooks: false,
		});
		assert.equal(child.workdir, session.workdir);
		assert.deepEqual(child.askedMessages().map((m) => m.text), [PREFIX]);
		assert.deepEqual(session.askedMessages().map((m) => m.text), [PREFIX, Q]);

		const rChild = await child.submit("Branch-only-question");
		assert.equal(rChild.status, "replied");
		assert.equal(fake.requests.length, 4);
		const wire = responseItems(fake.requests[3]!);
		const wireJson = JSON.stringify(wire);
		assert.ok(wireJson.includes(PREFIX));
		assert.ok(wireJson.includes(FIRST));
		assert.ok(wireJson.includes("Branch-only-question"));
		assert.ok(!wireJson.includes(Q));
		assert.ok(!wireJson.includes(LAST));
		assert.equal(countImages(wire), 1);
		assert.deepEqual(readFileSync(join(session.sessionDir, "transcript.json")), transcriptBefore);

		// Verify native item format preserved (no reverse conversion).
		const childTranscript = readFileSync(join(branched.sessionDir, "transcript.json"), "utf8");
		if (provider === "anthropic") assert.ok(childTranscript.includes('"type": "image"'));
		if (provider === "openai-chat") assert.ok(childTranscript.includes('"type": "image_url"'));
		if (provider === "openai-responses") assert.ok(childTranscript.includes('"type": "input_image"'));
	});
}

test("normalized selection across resume, repeated text, initial context, migrations, transcript edits, and safety guards", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	const fake = await startOfficialFixtureServer(
		t,
		"openai-responses",
		["text", "last", "tail", "text"],
		cwd,
		(idx) => `Reply-${idx}`,
	);
	const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });

	// Repeated identical user messages + initial <context> block on turn 0.
	await session.submit("repeat me");
	await session.submit("repeat me");
	await session.submit("third distinct");

	// Out-of-range and stale selection rejections.
	await assert.rejects(
		() => session.branch(9),
		(err: unknown) => err instanceof HistoryActionError && err.code === "out_of_range",
	);
	await assert.rejects(
		() => session.rewind(1, "conversation", { expectedText: "stale text" }),
		(err: unknown) => err instanceof HistoryActionError && err.code === "stale_selection",
	);

	// Resume in a fresh FreehandSession instance & verify migrated legacy messages.json (without items field).
	const legacyMessages = readMessageRecords(session.sessionDir).map((r) => ({ time: r.time, text: r.text }));
	writeFileSync(join(session.sessionDir, "messages.json"), `${JSON.stringify(legacyMessages, null, 1)}\n`, "utf8");

	const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
	// Branch at reply 1 (second "repeat me"): must cut before "third distinct", keeping BOTH "repeat me" turns.
	const b1 = await resumed.branch(1, { expectedText: "repeat me", expectedCount: 3 });
	assert.deepEqual(askedMessages(b1.sessionDir).map((m) => m.text), ["repeat me", "repeat me"]);
	const b1Transcript = readFileSync(join(b1.sessionDir, "transcript.json"), "utf8");
	assert.equal(b1Transcript.split("repeat me").length - 1, 2);
	assert.ok(!b1Transcript.includes("third distinct"));

	// Transcript edit removing "third distinct": conversation rewind & branch cut after reply 1 must fail cleanly without mutating source.
	const tPath = join(session.sessionDir, "transcript.json");
	const parsed = JSON.parse(readFileSync(tPath, "utf8")) as { items: JsonObject[] };
	const filtered = parsed.items.filter((it) => !JSON.stringify(it).includes("third distinct"));
	writeFileSync(tPath, `${JSON.stringify({ items: filtered }, null, 1)}\n`, "utf8");
	const editedBytes = readFileSync(tPath);

	await assert.rejects(
		() => resumed.rewind(2, "conversation"),
		(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
	);
	await assert.rejects(
		() => resumed.branch(1),
		(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
	);
	assert.deepEqual(readFileSync(tPath), editedBytes);

	// Rewind to message 0 ("repeat me") cuts to item 0 so next submit re-attaches initial <context>.
	await resumed.rewind(0, "conversation");
	assert.equal(resumed.agent.items.length, 0);
	assert.equal(resumed.askedMessages().length, 0);
	await resumed.submit("fresh start");
	const lastSent = JSON.stringify(responseItems(fake.requests.at(-1)!));
	assert.ok(lastSent.includes("<context>"));
	assert.ok(lastSent.includes("fresh start"));
});

test("rewind blocks unsafe nested Git repo and subsequent external edits while keeping conversation-only rewind working", async (t) => {
	// Case A: Nested Git repository created during the turn.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const requests: JsonObject[] = [];
		const nestedCmd = [
			"mkdir -p nested-repo",
			"git -C nested-repo init -q",
			"printf 'keep-me\\n' > nested-repo/secret.txt",
			"git -C nested-repo -c user.name=T -c user.email=t@t -c commit.gpgsign=false add secret.txt",
			"git -C nested-repo -c user.name=T -c user.email=t@t -c commit.gpgsign=false commit -qm nested",
		].join(" && ");
		const server = createServer(async (req, res) => {
			requests.push(await readBody(req));
			const k = requests.length - 1;
			const out: JsonObject =
				k === 1
					? {
							type: "function_call",
							call_id: "call_nested",
							name: "bash",
							arguments: JSON.stringify({ command: nestedCmd, description: "Create nested repo", timeout_s: 10 }),
					  }
					: {
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: k === 0 ? FIRST : LAST }],
					  };
			sendResponsesSse(res, {
				id: `resp_${k}`,
				model: "fake",
				status: "completed",
				output: [out],
				usage: { input_tokens: 10, output_tokens: 2 },
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url });

		await session.submit(PREFIX);
		await session.submit("create nested repo");
		assert.equal(readFileSync(join(cwd, "nested-repo", "secret.txt"), "utf8"), "keep-me\n");

		const preview = await session.rewindPreview(1);
		assert.equal(preview.canRevertConversation, true);
		assert.equal(preview.canRevertFiles, false);
		assert.ok(preview.off && /nested Git repository/i.test(preview.off), `unexpected preview.off: ${preview.off}`);

		await assert.rejects(
			() => session.rewind(1, "both"),
			(err: unknown) => err instanceof HistoryActionError && err.code === "snapshot_error",
		);
		assert.equal(session.askedMessages().length, 2);
		assert.equal(readFileSync(join(cwd, "nested-repo", "secret.txt"), "utf8"), "keep-me\n");

		const talkOnly = await session.rewind(1, "conversation");
		assert.equal(talkOnly.conversation, true);
		assert.equal(talkOnly.fileCount, 0);
		assert.equal(session.askedMessages().length, 1);
		assert.equal(readFileSync(join(cwd, "nested-repo", "secret.txt"), "utf8"), "keep-me\n");
	}

	// Case B: Subsequent external edit conflict marks file as conflict, blocks unforced file restore,
	// allows conversation-only rewind, and allows explicit forced restore + putBack on current preview.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startOfficialFixtureServer(t, "openai-responses", ["text", "tool", "last", "tail"], cwd);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });

		await session.submit(PREFIX);
		await session.submit(Q);
		writeFileSync(join(cwd, MARKER), "user edited later\n", "utf8");

		const preview = await session.rewindPreview(1);
		assert.equal(preview.canRevertConversation, true);
		assert.equal(preview.canRevertFiles, true);
		assert.equal(preview.off, null);
		assert.deepEqual(preview.conflicts, [MARKER]);
		assert.equal(preview.files[0]?.conflict, true);
		assert.ok(preview.previewToken);

		await assert.rejects(
			() => session.rewind(1, "both"),
			(err: unknown) =>
				err instanceof HistoryActionError &&
				err.code === "snapshot_conflict" &&
				err.conflictPaths?.includes(MARKER) === true,
		);
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "user edited later\n");
		assert.equal(session.askedMessages().length, 2);

		// Post-preview edit invalidates the old previewToken when force=true.
		writeFileSync(join(cwd, MARKER), "user edited even later\n", "utf8");
		await assert.rejects(
			() => session.rewind(1, "code", { force: true, expectedPreviewToken: preview.previewToken! }),
			(err: unknown) => err instanceof HistoryActionError && err.code === "stale_preview",
		);
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "user edited even later\n");

		// Fresh preview + explicit force overwrites the conflicting file and records putBack backup.
		const freshPreview = await session.rewindPreview(1);
		const forced = await session.rewind(1, "code", {
			force: true,
			expectedPreviewToken: freshPreview.previewToken!,
		});
		assert.deepEqual(forced.overwritten, [MARKER]);
		assert.equal(existsSync(join(cwd, MARKER)), false);

		// Put back restores the user's edited file and records a harness note for the next turn.
		const putBack = await session.putBack();
		assert.deepEqual(putBack.files.map((f) => f.path), [MARKER]);
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "user edited even later\n");
		await assert.rejects(
			() => session.putBack(),
			(err: unknown) => err instanceof HistoryActionError && err.code === "no_overwritten_changes",
		);

		await session.submit("after put back");
		const lastSent = JSON.stringify(responseItems(fake.requests.at(-1)!));
		assert.ok(lastSent.includes(`put back their own changes to these files: ${MARKER}`));

		// Conversation-only rewind still leaves files untouched.
		const talkOnly = await session.rewind(1, "conversation");
		assert.equal(talkOnly.conversation, true);
		assert.equal(session.askedMessages().length, 1);
		assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "user edited even later\n");
	}
});

test("concurrent cross-client lock prevents overlapping rewind/branch while another client holds the session", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	let requestCount = 0;
	let markSecondTurnEntered: () => void = () => {};
	const secondTurnEntered = new Promise<void>((resolve) => {
		markSecondTurnEntered = resolve;
	});
	let releaseSecondTurn: () => void = () => {};
	const secondTurnGate = new Promise<void>((resolve) => {
		releaseSecondTurn = resolve;
	});
	const server = createServer(async (req, res) => {
		await readBody(req);
		requestCount += 1;
		if (requestCount === 1) {
			sendResponsesSse(res, {
				id: "resp_0",
				model: "fake",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "First." }] }],
				usage: { input_tokens: 10, output_tokens: 2 },
			});
			return;
		}
		markSecondTurnEntered();
		await secondTurnGate;
		if (res.destroyed || res.writableEnded) return;
		sendResponsesSse(res, {
			id: "resp_1",
			model: "fake",
			status: "completed",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Second." }] }],
			usage: { input_tokens: 10, output_tokens: 2 },
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		releaseSecondTurn();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const clientA = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url });
	await clientA.submit("first");
	const clientB = FreehandSession.open({ sessionDir: clientA.sessionDir, homeDir, surface: "graphical", hooks: false });

	const inFlight = clientA.submit("second in flight");
	let completed = false;
	try {
		// Wait until clientA has acquired session.lock and reached the server.
		await Promise.race([
			secondTurnEntered,
			inFlight.then(
				() => {
					throw new Error("second turn settled before reaching the mock server");
				},
				(err: unknown) => {
					throw err;
				},
			),
		]);

		await assert.rejects(() => clientB.rewind(0, "conversation"), SessionBusyError);
		await assert.rejects(() => clientB.branch(0), SessionBusyError);

		releaseSecondTurn();
		await inFlight;
		completed = true;
	} finally {
		releaseSecondTurn();
		if (!completed) {
			clientA.cancel();
			await inFlight.catch(() => {});
		}
	}
	assert.equal(clientB.askedMessages().length, 2);
});

test("tryAgain throws TryAgainSendError carrying rewound text and original image if resend fails", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	const fake = await startOfficialFixtureServer(t, "openai-responses", ["text", "error"], cwd);
	const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
	const pic = imagePart(PNG);
	assert.ok(pic);

	await session.submit(PREFIX);
	await session.submit(Q, [pic]);

	// Force resend failure by switching to an unavailable provider key/base before submitStream executes.
	const origSubmit = session.submit.bind(session);
	session.submit = async () => {
		throw new Error("simulated send failure");
	};
	try {
		await assert.rejects(
			() => session.tryAgain(),
			(err: unknown) => {
				assert.ok(err instanceof TryAgainSendError);
				assert.equal(err.rewound.text, Q);
				assert.equal(err.rewound.pictures.length, 1);
				assert.equal(err.rewound.conversation, true);
				return true;
			},
		);
	} finally {
		session.submit = origSubmit;
	}
	// Conversation was rewound to before Q; no duplicate message was persisted.
	assert.deepEqual(session.askedMessages().map((m) => m.text), [PREFIX]);
});

test("no-project session branch preserves its original workspace cwd", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-noproject-branch-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "home");
	mkdirSync(homeDir, { recursive: true });

	process.env["FH_LOCAL_TEST_KEY"] = "local-test-only";
	const fake = await startOfficialFixtureServer(t, "openai-responses", ["text", "last"], root);
	await saveSetting("provider", "openai-responses", homeDir);
	await saveSetting("model", "gpt-6.1-sol", homeDir);
	await saveSetting("api_base", fake.url, homeDir);
	await saveSetting("api_key_env", "FH_LOCAL_TEST_KEY", homeDir);
	await saveSetting("progress_updates", false, homeDir);

	const created = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const session = FreehandSession.open({ sessionDir: created.dir, homeDir, surface: "graphical", hooks: false });
	await session.submit("hello no project");
	const branched = await session.branch(0);
	const child = FreehandSession.open({ sessionDir: branched.sessionDir, homeDir, surface: "graphical", hooks: false });
	assert.equal(child.workdir, session.workdir);
	assert.equal(existsSync(join(branched.sessionDir, "session.json")), true);
	const childInfo = JSON.parse(readFileSync(join(branched.sessionDir, "session.json"), "utf8")) as JsonObject;
	assert.equal(childInfo["project"], null);
	assert.equal(childInfo["cwd"], session.workdir);
	assert.ok(readdirSync(join(homeDir, "sessions")).length >= 2);
});

test("SDK and JSONL RPC support line-aware disjoint preservation, conflict refusal, stale-preview guard, force override, and put_back", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join("");
	writeFileSync(join(cwd, "story.txt"), lines, "utf8");
	writeFileSync(join(cwd, "conflict.txt"), "base\n", "utf8");

	let callCount = 0;
	const server = createServer(async (req, res) => {
		await readBody(req);
		const step = callCount++;
		let out: JsonObject;
		if (step === 0) {
			// Turn 0: edit line 1 of story.txt and conflict.txt
			const cmd = "python3 -c 'p=open(\"story.txt\").read().replace(\"line 1\\n\",\"agent 1\\n\"); open(\"story.txt\",\"w\").write(p); open(\"conflict.txt\",\"w\").write(\"agent-conflict\\n\")'";
			out = {
				type: "function_call",
				call_id: "call_0",
				name: "bash",
				arguments: JSON.stringify({ command: cmd, description: "Edit story and conflict", timeout_s: 10 }),
			};
		} else {
			out = {
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: `Reply ${step}` }],
			};
		}
		sendResponsesSse(res, {
			id: `resp_${step}`,
			model: "fake",
			status: "completed",
			output: [out],
			usage: { input_tokens: 20, output_tokens: 4 },
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url });

	await session.submit("edit files");
	assert.equal(readFileSync(join(cwd, "story.txt"), "utf8"), lines.replace("line 1\n", "agent 1\n"));
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "agent-conflict\n");

	// User makes a disjoint edit to story.txt (line 8) and a conflicting edit to conflict.txt.
	writeFileSync(join(cwd, "story.txt"), readFileSync(join(cwd, "story.txt"), "utf8").replace("line 8\n", "user 8\n"));
	writeFileSync(join(cwd, "conflict.txt"), "human-conflict\n");

	// Drive via JSONL RPC!
	const rpcIn = new PassThrough();
	const rpcOut = new PassThrough();
	const linesOut: JsonObject[] = [];
	let buf = "";
	rpcOut.on("data", (chunk: Buffer) => {
		buf += chunk.toString("utf8");
		for (;;) {
			const nl = buf.indexOf("\n");
			if (nl < 0) break;
			const raw = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (raw) linesOut.push(JSON.parse(raw) as JsonObject);
		}
	});
	const serverDone = runJsonlRpcServer(rpcIn, rpcOut, { session });

	const sendAndWait = async (cmd: JsonObject): Promise<JsonObject> => {
		const beforeLen = linesOut.length;
		rpcIn.write(`${JSON.stringify(cmd)}\n`);
		for (let i = 0; i < 200; i += 1) {
			if (linesOut.length > beforeLen) {
				const found = linesOut.slice(beforeLen).find((m) => m["id"] === cmd["id"]);
				if (found) return found;
			}
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for RPC reply to ${JSON.stringify(cmd)}`);
	};

	// Wait for ready message.
	for (let i = 0; i < 100 && linesOut.length === 0; i += 1) {
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.equal(linesOut[0]?.["type"], "ready");

	// 1. rewind_preview reports story.txt as kept and conflict.txt as conflict.
	const prevResp = await sendAndWait({ id: "p1", op: "rewind_preview", n: 0 });
	assert.equal(prevResp["ok"], true);
	const prevData = prevResp["data"] as {
		files: Array<{ path: string; kept: boolean; conflict: boolean }>;
		conflicts: string[];
		previewToken: string;
	};
	assert.deepEqual(prevData.conflicts, ["conflict.txt"]);
	const storyStat = prevData.files.find((f) => f.path === "story.txt");
	const conflictStat = prevData.files.find((f) => f.path === "conflict.txt");
	assert.equal(storyStat?.kept, true);
	assert.equal(storyStat?.conflict, false);
	assert.equal(conflictStat?.conflict, true);

	// 2. Unforced rewind refuses with snapshot_conflict + conflictPaths.
	const unforcedErr = await sendAndWait({ id: "r1", op: "rewind", n: 0, what: "code" });
	assert.equal(unforcedErr["type"], "error");
	assert.equal(unforcedErr["code"], "snapshot_conflict");
	assert.deepEqual(unforcedErr["conflictPaths"], ["conflict.txt"]);
	assert.equal(readFileSync(join(cwd, "story.txt"), "utf8"), lines.replace("line 1\n", "agent 1\n").replace("line 8\n", "user 8\n"));
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "human-conflict\n");

	// 3. Edit conflict.txt after preview -> forced rewind with stale token is refused!
	writeFileSync(join(cwd, "conflict.txt"), "human-conflict-v2\n");
	const staleErr = await sendAndWait({
		id: "r2",
		op: "rewind",
		n: 0,
		what: "code",
		force: true,
		expected_preview_token: prevData.previewToken,
	});
	assert.equal(staleErr["type"], "error");
	assert.equal(staleErr["code"], "stale_preview");
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "human-conflict-v2\n");

	// 4. Refresh preview + force -> keeps story.txt user edit, overwrites conflict.txt!
	const prev2 = await sendAndWait({ id: "p2", op: "rewind_preview", n: 0 });
	const freshToken = (prev2["data"] as { previewToken: string }).previewToken;
	const forcedResp = await sendAndWait({
		id: "r3",
		op: "rewind",
		n: 0,
		what: "code",
		force: true,
		expected_preview_token: freshToken,
	});
	assert.equal(forcedResp["ok"], true);
	assert.deepEqual((forcedResp["data"] as { overwritten: string[] }).overwritten, ["conflict.txt"]);
	assert.equal(readFileSync(join(cwd, "story.txt"), "utf8"), lines.replace("line 8\n", "user 8\n"));
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "base\n");

	// 5. Post-revert overlapping edit stops put_back with snapshot_conflict and retains backup!
	writeFileSync(join(cwd, "conflict.txt"), "edited-after-revert\n");
	const pbConflict = await sendAndWait({ id: "pb0", op: "put_back" });
	assert.equal(pbConflict["type"], "error");
	assert.equal(pbConflict["code"], "snapshot_conflict");
	assert.deepEqual(pbConflict["conflictPaths"], ["conflict.txt"]);
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "edited-after-revert\n");
	assert.deepEqual(session.overwrittenBackup()?.paths, ["conflict.txt"]);

	// Reset conflict.txt to the reverted baseline; put_back now restores human-conflict-v2!
	writeFileSync(join(cwd, "conflict.txt"), "base\n");
	const putBackResp = await sendAndWait({ id: "pb1", op: "put_back" });
	assert.equal(putBackResp["ok"], true);
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "human-conflict-v2\n");
	assert.equal(readFileSync(join(cwd, "story.txt"), "utf8"), lines.replace("line 8\n", "user 8\n"));

	// 6. Second put_back returns error cleanly.
	const putBackAgain = await sendAndWait({ id: "pb2", op: "put_back" });
	assert.equal(putBackAgain["type"], "error");
	assert.equal(putBackAgain["code"], "no_overwritten_changes");

	rpcIn.end();
	await serverDone;
});

const PNG_ALT = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
	"base64",
);
const PNG_SHA = createHash("sha256").update(PNG).digest("hex");
const PNG_ALT_SHA = createHash("sha256").update(PNG_ALT).digest("hex");

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function startScriptedResponsesServer(
	t: TestContext,
	steps: readonly (
		| { readonly kind: "tool"; readonly command: string; readonly description: string }
		| { readonly kind: "text"; readonly text: string }
	)[],
) {
	const requests: JsonObject[] = [];
	const server = createServer(async (req, res) => {
		const body = await readBody(req);
		const stepIndex = requests.length;
		requests.push(body);
		const step = steps[stepIndex] ?? { kind: "text", text: `Reply-${stepIndex}` };
		const output: JsonObject =
			step.kind === "tool"
				? {
						type: "function_call",
						call_id: `call_mixed_${stepIndex}`,
						name: "bash",
						arguments: JSON.stringify({ command: step.command, description: step.description, timeout_s: 10 }),
				  }
				: {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: step.text }],
				  };
		sendResponsesSse(res, {
			id: `resp_mixed_${stepIndex}`,
			model: "fake",
			status: "completed",
			output: [output],
			usage: { input_tokens: 40, output_tokens: 4 },
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const port = (server.address() as AddressInfo).port;
	return { url: `http://127.0.0.1:${port}`, requests };
}

async function runHeadlessTurn(
	sessionDir: string,
	homeDir: string,
	text: string,
	images: readonly NonNullable<ReturnType<typeof imagePart>>[] = [],
) {
	const sandboxCfg = sessionSandboxConfig(sessionDir, homeDir);
	const agent = new Agent({
		sessionDir,
		homeDir,
		bashExecutor: createBashExecutor(sandboxCfg),
		logToStderr: false,
		steerable: false,
	});
	agent.start();
	return await agent.submit(text, images, true, { headless: true });
}

test("mixed interactive and headless turns align snapshots, images, rewind, and branch per turn", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	const fake = await startScriptedResponsesServer(t, [
		{ kind: "tool", command: "printf 'v1\\n' > a.txt", description: "Create a.txt v1" },
		{ kind: "text", text: "Created a.txt v1." },
		{ kind: "tool", command: "printf 'v2\\n' > a.txt", description: "Update a.txt v2" },
		{ kind: "text", text: "Updated a.txt v2." },
		{ kind: "tool", command: "printf 'v3\\n' > b.txt", description: "Create b.txt v3" },
		{ kind: "text", text: "Created b.txt v3." },
	]);
	const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
	const pic0 = imagePart(PNG);
	const pic1 = imagePart(PNG_ALT);
	assert.ok(pic0 && pic1);

	assert.equal((await session.submit("Turn 0 interactive", [pic0])).status, "replied");
	assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "v1\n");

	assert.equal((await session.submit("Turn 1 interactive", [pic1])).status, "replied");
	assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "v2\n");

	const recordsBeforeHeadless = readMessageRecords(session.sessionDir);
	assert.equal(recordsBeforeHeadless.length, 2);
	const [rec0, rec1] = recordsBeforeHeadless;
	assert.ok(rec0?.commit && rec1?.commit && rec0.commit !== rec1.commit);
	assert.ok(rec0.time > 0 && rec1.time > 0);

	// Resume the same session through headless Agent.submit, which appends to journal without writing messages.json.
	assert.equal((await runHeadlessTurn(session.sessionDir, homeDir, "Turn 2 headless")).status, "replied");
	assert.equal(readFileSync(join(cwd, "b.txt"), "utf8"), "v3\n");
	assert.equal(readMessageRecords(session.sessionDir).length, 2);

	const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
	const asked = resumed.askedMessages();
	assert.deepEqual(asked.map((m) => m.text), ["Turn 0 interactive", "Turn 1 interactive", "Turn 2 headless"]);
	assert.equal(asked[0]!.record?.commit, rec0.commit);
	assert.equal(asked[0]!.record?.time, rec0.time);
	assert.deepEqual(asked[0]!.pictures, ["0001.png"]);
	assert.equal(asked[1]!.record?.commit, rec1.commit);
	assert.equal(asked[1]!.record?.time, rec1.time);
	assert.deepEqual(asked[1]!.pictures, ["0002.png"]);
	assert.equal(asked[2]!.record, null);
	assert.deepEqual(asked[2]!.pictures, []);

	// Unrecorded headless turn reports no saved checkpoint and refuses file-only rewind without touching earlier snapshots.
	const headlessPreview = await resumed.rewindPreview(2);
	assert.equal(headlessPreview.canRevertConversation, true);
	assert.equal(headlessPreview.canRevertFiles, false);
	assert.match(headlessPreview.off ?? "", /No saved file checkpoint/);

	await assert.rejects(
		() => resumed.rewind(2, "code"),
		(err: unknown) => err instanceof HistoryActionError && err.code === "no_file_changes",
	);
	assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "v2\n");
	assert.equal(readFileSync(join(cwd, "b.txt"), "utf8"), "v3\n");

	// Branching before the headless turn preserves both interactive records and their valid timestamps/commits.
	const branchAfterTurn1 = await resumed.branch(1);
	assert.deepEqual(askedMessages(branchAfterTurn1.sessionDir).map((m) => m.text), ["Turn 0 interactive", "Turn 1 interactive"]);
	const branch1Records = readMessageRecords(branchAfterTurn1.sessionDir);
	assert.equal(branch1Records.length, 2);
	assert.equal(branch1Records[0]!.commit, rec0.commit);
	assert.equal(branch1Records[0]!.time, rec0.time);
	assert.equal(branch1Records[1]!.commit, rec1.commit);
	assert.equal(branch1Records[1]!.time, rec1.time);

	// Branching after turn 0 retains turn 0's record instead of dropping it due to the trailing headless turn.
	const branchAfterTurn0 = await resumed.branch(0);
	assert.deepEqual(askedMessages(branchAfterTurn0.sessionDir).map((m) => m.text), ["Turn 0 interactive"]);
	const branch0Records = readMessageRecords(branchAfterTurn0.sessionDir);
	assert.equal(branch0Records.length, 1);
	assert.equal(branch0Records[0]!.commit, rec0.commit);
	assert.equal(branch0Records[0]!.time, rec0.time);

	// Rewinding turn 1 in "both" mode restores turn 1's pre-turn file state (a.txt = v1), restores turn 1's image (PNG_ALT),
	// and preserves turn 0's message record and checkpoint.
	const turn1Preview = await resumed.rewindPreview(1);
	assert.equal(turn1Preview.canRevertConversation, true);
	assert.equal(turn1Preview.canRevertFiles, true);
	assert.deepEqual(turn1Preview.pictures, ["0002.png"]);

	const rewound1 = await resumed.rewind(1, "both");
	assert.equal(rewound1.text, "Turn 1 interactive");
	assert.equal(rewound1.pictures.length, 1);
	assert.equal(sha256(rewound1.pictures[0]!.bytes), PNG_ALT_SHA);
	assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "v1\n");
	assert.equal(readFileSync(join(cwd, "b.txt"), "utf8"), "v3\n");
	assert.deepEqual(resumed.askedMessages().map((m) => m.text), ["Turn 0 interactive"]);
	const keptRecords = readMessageRecords(session.sessionDir);
	assert.equal(keptRecords.length, 1);
	assert.equal(keptRecords[0]!.commit, rec0.commit);
	assert.equal(keptRecords[0]!.time, rec0.time);
	assert.deepEqual(keptRecords[0]!.pictures, ["0001.png"]);

	// Turn 0's checkpoint and image remain usable for a subsequent rewind.
	const rewound0 = await resumed.rewind(0, "both");
	assert.equal(rewound0.text, "Turn 0 interactive");
	assert.equal(rewound0.pictures.length, 1);
	assert.equal(sha256(rewound0.pictures[0]!.bytes), PNG_SHA);
	assert.equal(existsSync(join(cwd, "a.txt")), false);
	assert.equal(readMessageRecords(session.sessionDir).length, 0);
});

test("mixed leading/interleaved headless turns, inline images, 4000-char prompts, and try-again stay aligned", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	const longPrompt = `${"prefix-line ".repeat(360)}tail after 4000 chars and </context> marker`;
	assert.ok(longPrompt.length > 4000);
	const fake = await startScriptedResponsesServer(t, [
		{ kind: "text", text: "Headless first reply." },
		{ kind: "text", text: "Interactive second reply." },
		{ kind: "text", text: "Headless middle reply." },
		{ kind: "text", text: "Long prompt reply." },
		{ kind: "text", text: "Retried interactive reply." },
	]);
	const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
	const picHeadless = imagePart(PNG);
	const picInteractive = imagePart(PNG_ALT);
	assert.ok(picHeadless && picInteractive);

	// Turn 0: leading headless turn with an inline image (not stored in images/, no messages.json record).
	assert.equal((await runHeadlessTurn(session.sessionDir, homeDir, "Headless with inline pic", [picHeadless])).status, "replied");
	assert.equal(readMessageRecords(session.sessionDir).length, 0);
	assert.deepEqual(listStoredImages(session.sessionDir), []);

	// Turn 1: interactive turn with stored image, plus shared context_only shell output.
	const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
	assert.equal((await resumed.submit("Interactive with stored pic", [picInteractive])).status, "replied");
	await resumed.addSharedShellOutput("echo hi", "hi\n", 0);

	// Turn 2: middle headless turn.
	assert.equal((await runHeadlessTurn(session.sessionDir, homeDir, "Headless middle")).status, "replied");

	// Turn 3: interactive turn with >4000-char prompt containing literal </context> and stored image.
	const resumed2 = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
	assert.equal((await resumed2.submit(longPrompt, [picHeadless])).status, "replied");

	const asked = resumed2.askedMessages();
	assert.deepEqual(asked.map((m) => m.text), [
		"Headless with inline pic",
		"Interactive with stored pic",
		"Headless middle",
		longPrompt,
	]);
	assert.equal(asked[0]!.record, null);
	assert.deepEqual(asked[0]!.pictures, []);
	assert.equal(asked[0]!.imagesCount, 1);
	assert.ok(asked[1]!.record !== null);
	assert.deepEqual(asked[1]!.pictures, ["0001.png"]);
	assert.equal(asked[2]!.record, null);
	assert.deepEqual(asked[2]!.pictures, []);
	assert.ok(asked[3]!.record !== null);
	assert.equal(asked[3]!.record!.text.length, 4000);
	assert.deepEqual(asked[3]!.pictures, ["0002.png"]);

	// Rewinding turn 3 keeps turn 1's record and restores turn 3's full untruncated prompt and image.
	const rewoundLong = await resumed2.rewind(3, "conversation");
	assert.equal(rewoundLong.text, longPrompt);
	assert.equal(rewoundLong.pictures.length, 1);
	assert.equal(sha256(rewoundLong.pictures[0]!.bytes), PNG_SHA);
	assert.equal(readMessageRecords(session.sessionDir).length, 1);
	assert.equal(readMessageRecords(session.sessionDir)[0]!.text, "Interactive with stored pic");

	// Try-again on turn 1 restores turn 1's stored PNG_ALT and resends it cleanly.
	const retried = await resumed2.tryAgain(1);
	assert.equal(retried.rewound.text, "Interactive with stored pic");
	assert.equal(retried.rewound.pictures.length, 1);
	assert.equal(sha256(retried.rewound.pictures[0]!.bytes), PNG_ALT_SHA);
	assert.equal(retried.result.status, "replied");
	assert.equal(retried.result.summary, "Retried interactive reply.");

	// Rewinding turn 0 (leading headless turn) extracts its own inline PNG from transcript.json rather than stealing 0001.png.
	const rewoundHeadless = await resumed2.rewind(0, "conversation");
	assert.equal(rewoundHeadless.text, "Headless with inline pic");
	assert.equal(rewoundHeadless.pictures.length, 1);
	assert.equal(sha256(rewoundHeadless.pictures[0]!.bytes), PNG_SHA);
	assert.equal(readMessageRecords(session.sessionDir).length, 0);
});

test("ambiguous repeated turns fail closed on destructive restores while distinct timestamps disambiguate", async (t) => {
	// Case A: distinct timestamps disambiguate identical prompts across interactive and headless turns.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startScriptedResponsesServer(t, [
			{ kind: "tool", command: "printf 'first\\n' > target.txt", description: "Write first" },
			{ kind: "text", text: "Done 1." },
			{ kind: "tool", command: "printf 'second\\n' > extra.txt", description: "Write extra" },
			{ kind: "text", text: "Done 2." },
		]);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
		assert.equal((await session.submit("repeat work")).status, "replied");
		await new Promise((r) => setTimeout(r, 25));
		assert.equal((await runHeadlessTurn(session.sessionDir, homeDir, "repeat work")).status, "replied");

		const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
		const asked = resumed.askedMessages();
		assert.equal(asked.length, 2);
		assert.ok(asked[0]!.record?.commit);
		assert.equal(asked[1]!.record, null);

		const preview0 = await resumed.rewindPreview(0);
		assert.equal(preview0.canRevertFiles, true);
		const preview1 = await resumed.rewindPreview(1);
		assert.equal(preview1.canRevertFiles, false);
		assert.match(preview1.off ?? "", /No saved file checkpoint/);
	}

	// Case B: missing/tied timestamps on repeated prompts fail closed on code and both rewind without mutating state.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startScriptedResponsesServer(t, [
			{ kind: "tool", command: "printf 'v1\\n' > target.txt", description: "Write target v1" },
			{ kind: "text", text: "Done 1." },
			{ kind: "tool", command: "printf 'v2\\n' > target.txt", description: "Write target v2" },
			{ kind: "text", text: "Done 2." },
		]);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
		assert.equal((await session.submit("repeat work")).status, "replied");
		assert.equal((await runHeadlessTurn(session.sessionDir, homeDir, "repeat work")).status, "replied");

		// Remove timestamps from messages.json so the single record cannot be safely attributed to turn 0 vs turn 1.
		const origRecords = readMessageRecords(session.sessionDir);
		assert.equal(origRecords.length, 1);
		assert.ok(origRecords[0]!.commit);
		writeFileSync(
			join(session.sessionDir, "messages.json"),
			`${JSON.stringify([{ items: origRecords[0]!.items, commit: origRecords[0]!.commit, text: origRecords[0]!.text, time: 0 }], null, 1)}\n`,
			"utf8",
		);

		const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
		const asked = resumed.askedMessages();
		assert.equal(asked.length, 2);
		assert.equal(asked[0]!.record, null);
		assert.equal(asked[1]!.record, null);

		const transcriptBefore = readFileSync(join(session.sessionDir, "transcript.json"));
		const messagesBefore = readFileSync(join(session.sessionDir, "messages.json"));

		for (const idx of [0, 1]) {
			const preview = await resumed.rewindPreview(idx);
			assert.equal(preview.canRevertFiles, false);
			assert.match(preview.off ?? "", /Cannot determine which saved file checkpoint/);

			for (const mode of ["code", "both"] as const) {
				await assert.rejects(
					() => resumed.rewind(idx, mode),
					(err: unknown) => err instanceof HistoryActionError && err.code === "snapshot_error",
				);
			}
		}

		// Failed destructive restores must leave workspace files, transcript, and messages.json untouched.
		assert.equal(readFileSync(join(cwd, "target.txt"), "utf8"), "v2\n");
		assert.deepEqual(readFileSync(join(session.sessionDir, "transcript.json")), transcriptBefore);
		assert.deepEqual(readFileSync(join(session.sessionDir, "messages.json")), messagesBefore);

		// Conversation-only rewind at turn 1 remains allowed and drops the ambiguous record so it cannot attach to turn 0.
		const talkOnly = await resumed.rewind(1, "conversation");
		assert.equal(talkOnly.conversation, true);
		assert.equal(readFileSync(join(cwd, "target.txt"), "utf8"), "v2\n");
		assert.equal(resumed.askedMessages().length, 1);
		assert.equal(readMessageRecords(session.sessionDir).length, 0);
	}
});

test("shared message record matcher handles context prefixes, 4000-char truncation, excess records, and prefix cuts", () => {
	const wrappedWithNestedClose =
		"<context>\n<environment>\ncwd: /tmp\n</environment>\n<project_instructions>\nNote about </context> tag\n</project_instructions>\n</context>\n\n  Explain </context> behavior";
	assert.equal(
		recordMatchesUser(
			{ rawText: wrappedWithNestedClose, text: "Explain </context> behavior" },
			{ text: "  Explain </context> behavior", time: 10 },
		),
		true,
	);

	const longBody = `${"x".repeat(4050)}`;
	assert.equal(
		recordMatchesUser(
			{ rawText: `<context>\n<environment>\ncwd: /tmp\n</environment>\n</context>\n\n${longBody}`, text: longBody },
			{ text: longBody.slice(0, 4000), time: 20 },
		),
		true,
	);

	// Ambiguous interior pair preserves unambiguous surrounding records and drops boundary-crossing records on cut.
	const alignment = alignMessageRecords(
		[
			{ text: "first", ts: 10 },
			{ text: "same", ts: 20 },
			{ text: "same", ts: 30 },
			{ text: "last", ts: 40 },
		],
		[
			{ text: "first", time: 10, commit: "c0" },
			{ text: "same", time: 0, commit: "c1" },
			{ text: "last", time: 40, commit: "c2" },
		],
	);
	assert.equal(alignment.users[0]!.recordIndex, 0);
	assert.equal(alignment.users[0]!.ambiguous, false);
	assert.equal(alignment.users[1]!.ambiguous, true);
	assert.equal(alignment.users[1]!.recordIndex, null);
	assert.equal(alignment.users[2]!.ambiguous, true);
	assert.equal(alignment.users[2]!.recordIndex, null);
	assert.equal(alignment.users[3]!.recordIndex, 2);
	assert.equal(alignment.users[3]!.ambiguous, false);

	assert.equal(keptRecordPrefixLength(alignment, 0), 0);
	assert.equal(keptRecordPrefixLength(alignment, 1), 1);
	assert.equal(keptRecordPrefixLength(alignment, 2), 1);
	assert.equal(keptRecordPrefixLength(alignment, 3), 2);
	assert.equal(keptRecordPrefixLength(alignment, 4), 3);

	// Excess unmatched records (m > n) align uniquely when text differs.
	const excess = alignMessageRecords(
		[
			{ text: "alpha", ts: 10 },
			{ text: "beta", ts: 20 },
		],
		[
			{ text: "alpha", time: 10, commit: "c0" },
			{ text: "beta", time: 20, commit: "c1" },
			{ text: "trailing", time: 30, commit: "c2" },
		],
	);
	assert.equal(excess.users[0]!.recordIndex, 0);
	assert.equal(excess.users[1]!.recordIndex, 1);
	assert.equal(keptRecordPrefixLength(excess, 1), 1);
	assert.equal(keptRecordPrefixLength(excess, 2), 3);
});

test("large mixed histories retain uniquely located checkpoints and reject uncertain cuts", () => {
	const users = Array.from({ length: 3000 }, (_, i) => ({ text: `turn ${i}` }));
	const records = users.filter((_, i) => i % 3 === 0);
	const unique = alignMessageRecords(users, records);
	assert.equal(unique.users[1500]?.record, records[500]);
	assert.equal(keptRecordPrefixLength(unique, 1500), 500);

	const duplicates = users.map(() => ({ text: "again" }));
	const uncertain = alignMessageRecords(duplicates, duplicates.slice(0, 1000));
	assert.equal(keptRecordPrefixLength(uncertain, 1500), null);
	assert.equal(keptRecordPrefixLength(uncertain, 0), 0);
	assert.equal(keptRecordPrefixLength(uncertain, duplicates.length), 1000);
});

test("edited transcripts keep preceding turns when a saved item index has shifted", () => {
	const saved = { text: "check", time: 1, items: 0 };
	const previous = { role: "user", content: "earlier work" };
	const target = { role: "user", content: saved.text };
	const note = { role: "user", content: "[harness] context updated" };
	assert.equal(computeCutPoint([previous, target], saved, saved.text, 0), 1);
	assert.equal(computeCutPoint([note, target], saved, saved.text, 0), 0);
	assert.equal(computeCutPoint([target], null, saved.text, 1), null);
});

test("rewind and branch preserve shared shell outputs, identical-text queued follow-ups, attachments, and provider-native harness notes", async (t) => {
	// Shared shell output containing the next prompt as a substring stays intact on rewind and branch.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startScriptedResponsesServer(t, [
			{ kind: "text", text: "Initial reply." },
			{ kind: "text", text: "Second reply." },
		]);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
		assert.equal((await session.submit("Investigate test failure")).status, "replied");
		await session.addSharedShellOutput("pytest -q", "FAILED tests/auth.py::test_login\n", 1);
		const beforeTurn1 = readTranscriptItems(session.sessionDir).length;

		assert.equal((await session.submit("tests/auth.py::test_login")).status, "replied");

		const branched = await session.branch(0);
		const branchedItems = readTranscriptItems(branched.sessionDir);
		assert.equal(branchedItems.length, beforeTurn1);
		assert.ok(JSON.stringify(branchedItems).includes("I ran this command myself"));

		await session.rewind(1, "conversation");
		const afterRewind = readTranscriptItems(session.sessionDir);
		assert.equal(afterRewind.length, beforeTurn1);
		assert.ok(JSON.stringify(afterRewind).includes("I ran this command myself"));
	}

	// Mid-turn queued follow-up with the exact same text as the next accepted turn stays intact on rewind and branch.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const pic = imagePart(PNG);
		assert.ok(pic);
		let queuedDelivered = false;
		const server = createServer(async (req, res) => {
			await readBody(req);
			const call = step++;
			const output: JsonObject =
				call === 0
					? {
							type: "function_call",
							call_id: "call_q_0",
							name: "bash",
							arguments: JSON.stringify({ command: "printf 'step0\\n' > step0.txt", description: "Step 0", timeout_s: 5 }),
					  }
					: {
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: `Reply-${call}` }],
					  };
			sendResponsesSse(res, {
				id: `resp_q_${call}`,
				model: "fake",
				status: "completed",
				output: [output],
				usage: { input_tokens: 20, output_tokens: 4 },
			});
		});
		let step = 0;
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url });

		for await (const ev of session.submitStream("Start work")) {
			if (ev.type === "tool_start" && !queuedDelivered) {
				session.queueFollowUp("retry now");
			}
			if (ev.type === "delivered" && ev.text === "retry now") {
				queuedDelivered = true;
			}
		}
		assert.equal(queuedDelivered, true);
		const itemsBeforeTurn1 = readTranscriptItems(session.sessionDir).length;
		assert.equal((await session.submit("retry now", [pic])).status, "replied");

		const branched = await session.branch(0);
		const branchedItems = readTranscriptItems(branched.sessionDir);
		assert.equal(branchedItems.length, itemsBeforeTurn1);
		assert.ok(JSON.stringify(branchedItems).includes("retry now"));
		assert.ok(JSON.stringify(branchedItems).includes("Reply-1"));
		assert.ok(!JSON.stringify(branchedItems).includes("Reply-2"));

		const rewound = await session.rewind(1, "conversation");
		assert.equal(rewound.text, "retry now");
		assert.equal(rewound.pictures.length, 1);
		assert.equal(sha256(rewound.pictures[0]!.bytes), PNG_SHA);
		const afterRewind = readTranscriptItems(session.sessionDir);
		assert.equal(afterRewind.length, itemsBeforeTurn1);
		assert.ok(JSON.stringify(afterRewind).includes("retry now"));
		assert.ok(JSON.stringify(afterRewind).includes("Reply-1"));
	}

	// Native transcript shapes across all four providers keep tool responses and remove leading harness notes.
	{
		const responsesItems: JsonObject[] = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "I ran this command myself:\n$ test\ntarget\n[exit 1]" }] },
			{ type: "message", role: "developer", content: [{ type: "input_text", text: "[harness] files restored" }] },
			{ type: "message", role: "user", content: [{ type: "input_text", text: "target" }] },
		];
		assert.equal(computeCutPoint(responsesItems, { text: "target", time: 1, items: 1 }, "target", 0), 1);

		const chatItems: JsonObject[] = [
			{ role: "user", content: "I ran this command myself:\n$ test\ntarget\n[exit 1]" },
			{ role: "user", content: "[harness] files restored" },
			{ role: "user", content: [{ type: "text", text: "target" }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } }] },
		];
		assert.equal(computeCutPoint(chatItems, { text: "target", time: 1, items: 1 }, "target", 0, true), 1);

		const anthropicItems: JsonObject[] = [
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
			{ role: "system", content: "[harness] files restored" },
			{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } }] },
		];
		assert.equal(computeCutPoint(anthropicItems, { text: "", time: 1, items: 1 }, "", 0, true), 1);

		const geminiItems: JsonObject[] = [
			{ role: "user", parts: [{ functionResponse: { id: "fn_1", name: "bash", response: { output: "ok" } } }] },
			{ role: "user", parts: [{ text: "[harness] files restored" }] },
			{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: PNG_BASE64 } }] },
		];
		assert.equal(computeCutPoint(geminiItems, { text: "", time: 1, items: 1 }, "", 0, true), 1);
	}
});

test("edited transcripts allow rewinding a unique surviving duplicate turn and reject removed or ambiguous turns before mutating state", async (t) => {
	// Removing an earlier duplicate turn separated by another turn leaves the later duplicate uniquely rewindable
	// and rejects rewind/branch targeting the removed turn before changing files, history, or creating a branch.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startScriptedResponsesServer(t, [
			{ kind: "tool", command: "printf 'ok\\n' > setup.txt", description: "Write setup" },
			{ kind: "text", text: "Setup done." },
			{ kind: "tool", command: "printf 'fail\\n' > test.log", description: "Write fail" },
			{ kind: "text", text: "Tests failed." },
			{ kind: "tool", command: "printf 'patched\\n' > app.ts", description: "Write app" },
			{ kind: "text", text: "Patch applied." },
			{ kind: "tool", command: "printf 'pass\\n' > test.log", description: "Write pass" },
			{ kind: "text", text: "Tests passed." },
		]);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
		assert.equal((await session.submit("fix setup")).status, "replied");
		assert.equal((await session.submit("run tests")).status, "replied");
		assert.equal((await session.submit("apply patch")).status, "replied");
		assert.equal((await session.submit("run tests")).status, "replied");

		const recs = session.askedMessages().map((m) => m.record);
		assert.ok(recs[1]?.items !== undefined && recs[2]?.items !== undefined);
		const fullItems = readTranscriptItems(session.sessionDir);
		const editedItems = [...fullItems.slice(0, recs[1].items), ...fullItems.slice(recs[2].items)];
		writeFileSync(join(session.sessionDir, "transcript.json"), `${JSON.stringify({ items: editedItems }, null, 1)}\n`, "utf8");

		const transcriptBefore = readFileSync(join(session.sessionDir, "transcript.json"));
		const journalBefore = readFileSync(join(session.sessionDir, "log", "journal.jsonl"));
		const messagesBefore = readFileSync(join(session.sessionDir, "messages.json"));
		const sessionsBefore = readdirSync(join(homeDir, "sessions")).sort();

		// Removed turn 1 cannot revert conversation, and both-mode rewind and branch(0) reject before mutating disk or creating a branch.
		const preview1 = await session.rewindPreview(1);
		assert.equal(preview1.canRevertConversation, false);
		assert.equal(preview1.canRevertFiles, true);

		for (const index of [0, 1]) {
			await assert.rejects(
				() => session.branch(index),
				(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
			);
		}
		await assert.rejects(
			() => session.rewind(1, "both"),
			(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
		);
		await assert.rejects(
			() => session.rewind(1, "conversation"),
			(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
		);

		assert.equal(readFileSync(join(cwd, "app.ts"), "utf8"), "patched\n");
		assert.deepEqual(readFileSync(join(session.sessionDir, "transcript.json")), transcriptBefore);
		assert.deepEqual(readFileSync(join(session.sessionDir, "log", "journal.jsonl")), journalBefore);
		assert.deepEqual(readFileSync(join(session.sessionDir, "messages.json")), messagesBefore);
		assert.deepEqual(readdirSync(join(homeDir, "sessions")).sort(), sessionsBefore);

		// Surviving duplicate turn 3 remains uniquely rewindable.
		const preview3 = await session.rewindPreview(3);
		assert.equal(preview3.canRevertConversation, true);
		const rewound3 = await session.rewind(3, "conversation");
		assert.equal(rewound3.text, "run tests");
		assert.deepEqual(session.askedMessages().map((m) => m.text), ["fix setup", "run tests", "apply patch"]);
		const afterRewind3 = JSON.stringify(readTranscriptItems(session.sessionDir));
		assert.ok(afterRewind3.includes("fix setup"));
		assert.ok(afterRewind3.includes("apply patch"));
		assert.ok(!afterRewind3.includes("Tests passed."));
	}

	// Removing one of two adjacent identical turns leaves both turns indistinguishable and fails closed without guessing.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startScriptedResponsesServer(t, [
			{ kind: "tool", command: "printf 'one\\n' > dup.txt", description: "Write one" },
			{ kind: "text", text: "First run." },
			{ kind: "tool", command: "printf 'two\\n' > dup.txt", description: "Write two" },
			{ kind: "text", text: "Second run." },
		]);
		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url: fake.url });
		assert.equal((await session.submit("run tests")).status, "replied");
		assert.equal((await session.submit("run tests")).status, "replied");

		const recs = session.askedMessages().map((m) => m.record);
		assert.ok(recs[1]?.items !== undefined);
		const onlyFirst = readTranscriptItems(session.sessionDir).slice(0, recs[1].items);
		writeFileSync(join(session.sessionDir, "transcript.json"), `${JSON.stringify({ items: onlyFirst }, null, 1)}\n`, "utf8");

		const transcriptBefore = readFileSync(join(session.sessionDir, "transcript.json"));
		const messagesBefore = readFileSync(join(session.sessionDir, "messages.json"));
		const sessionsBefore = readdirSync(join(homeDir, "sessions")).sort();

		for (const idx of [0, 1]) {
			const preview = await session.rewindPreview(idx);
			assert.equal(preview.canRevertConversation, false);
			for (const mode of ["conversation", "both"] as const) {
				await assert.rejects(
					() => session.rewind(idx, mode),
					(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
				);
			}
		}
		for (const index of [0, 1]) {
			await assert.rejects(
				() => session.branch(index),
				(err: unknown) => err instanceof HistoryActionError && err.code === "transcript_missing",
			);
		}

		assert.equal(readFileSync(join(cwd, "dup.txt"), "utf8"), "two\n");
		assert.deepEqual(readFileSync(join(session.sessionDir, "transcript.json")), transcriptBefore);
		assert.deepEqual(readFileSync(join(session.sessionDir, "messages.json")), messagesBefore);
		assert.deepEqual(readdirSync(join(homeDir, "sessions")).sort(), sessionsBefore);
	}
});

test("text-only model image stripping still allows rewind with original image, tryAgain with image, and branch", async (t) => {
	const { cwd, homeDir } = makeFixtureEnv(t);
	let allowImages = false;
	const requests: JsonObject[] = [];
	const server = createServer(async (req, res) => {
		const body = await readBody(req);
		requests.push(body);
		const bodyText = JSON.stringify(body);
		if (!allowImages && bodyText.includes('"type":"input_image"')) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "This model does not support image input." } }));
			return;
		}
		sendResponsesSse(res, {
			id: `resp_strip_${requests.length}`,
			model: "fake",
			status: "completed",
			output: [
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: `Reply-${requests.length}` }],
				},
			],
			usage: { input_tokens: 20, output_tokens: 4 },
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url });
	const pic = imagePart(PNG);
	assert.ok(pic);

	assert.equal((await session.submit("Explain this UI bug", [pic])).status, "replied");
	assert.equal((await session.submit("Follow up text turn")).status, "replied");

	// Verify stripImages actually replaced the image block with IMAGE_REMOVED_NOTE in native transcript format.
	const persistedItems = readTranscriptItems(session.sessionDir);
	assert.ok(JSON.stringify(persistedItems[0]).includes(IMAGE_REMOVED_NOTE));
	assert.equal(countImages(persistedItems[0]), 0);

	// Preview and branch from the stripped turn keep native transcript format and stored image.
	const preview0 = await session.rewindPreview(0);
	assert.equal(preview0.canRevertConversation, true);
	assert.deepEqual(preview0.pictures, ["0001.png"]);

	const branched = await session.branch(0);
	const branchedItems = readTranscriptItems(branched.sessionDir);
	assert.equal(askedMessages(branched.sessionDir).map((m) => m.text).join("|"), "Explain this UI bug");
	assert.ok(JSON.stringify(branchedItems[0]).includes(IMAGE_REMOVED_NOTE));
	assert.ok(!JSON.stringify(branchedItems).includes("Follow up text turn"));
	assert.deepEqual(listStoredImages(branched.sessionDir), ["0001.png"]);

	// Rewind on the branched session recovers the original prompt and stored PNG bytes.
	const child = FreehandSession.open({ sessionDir: branched.sessionDir, homeDir, surface: "graphical", hooks: false });
	const rewoundChild = await child.rewind(0, "conversation");
	assert.equal(rewoundChild.text, "Explain this UI bug");
	assert.equal(rewoundChild.pictures.length, 1);
	assert.equal(sha256(rewoundChild.pictures[0]!.bytes), PNG_SHA);

	// Try-again on the original session (after vision becomes available) resends the original PNG on the wire.
	allowImages = true;
	const retried = await session.tryAgain(0);
	assert.equal(retried.rewound.text, "Explain this UI bug");
	assert.equal(retried.rewound.pictures.length, 1);
	assert.equal(sha256(retried.rewound.pictures[0]!.bytes), PNG_SHA);
	assert.equal(retried.result.status, "replied");
	const retryWire = JSON.stringify(responseItems(requests.at(-1)!));
	assert.ok(retryWire.includes("Explain this UI bug"));
	assert.ok(retryWire.includes(PNG_BASE64));
	assert.equal(countImages(responseItems(requests.at(-1)!)), 1);
});

test("stripped image turns across all providers, stripped image-only turns, and literal note text stay distinct", async (t) => {
	// 1. User literally typing IMAGE_REMOVED_NOTE (with 0 images) rewinds and branches cleanly without being treated as a stripped image or harness note.
	for (const provider of PROVIDERS) {
		const { cwd, homeDir } = makeFixtureEnv(t);
		const fake = await startOfficialFixtureServer(t, provider, ["text", "last"], cwd);
		const session = await openConfiguredSession({ cwd, homeDir, provider, url: fake.url });

		assert.equal((await session.submit(IMAGE_REMOVED_NOTE)).status, "replied");
		assert.equal((await session.submit("next turn")).status, "replied");

		const preview0 = await session.rewindPreview(0);
		assert.equal(preview0.canRevertConversation, true);
		const branched = await session.branch(0);
		assert.deepEqual(askedMessages(branched.sessionDir).map((m) => m.text), [IMAGE_REMOVED_NOTE]);
		const rewound = await session.rewind(0, "conversation");
		assert.equal(rewound.text, IMAGE_REMOVED_NOTE);
		assert.equal(rewound.pictures.length, 0);
	}

	// 2. Headless image-only turn (empty text + image) stripped by a text-only model stays rewindable and branchable.
	{
		const { cwd, homeDir } = makeFixtureEnv(t);
		let calls = 0;
		const server = createServer(async (req, res) => {
			const body = await readBody(req);
			calls += 1;
			if (JSON.stringify(body).includes('"type":"input_image"')) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Vision not supported." } }));
				return;
			}
			sendResponsesSse(res, {
				id: `resp_empty_${calls}`,
				model: "fake",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `Done-${calls}` }] }],
				usage: { input_tokens: 10, output_tokens: 4 },
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const session = await openConfiguredSession({ cwd, homeDir, provider: "openai-responses", url });
		const pic = imagePart(PNG);
		assert.ok(pic);

		assert.equal((await runHeadlessTurn(session.sessionDir, homeDir, "", [pic])).status, "replied");
		const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, surface: "graphical", hooks: false });
		assert.equal((await resumed.submit("follow up")).status, "replied");

		assert.equal((await resumed.rewindPreview(0)).canRevertConversation, true);
		const branched = await resumed.branch(0);
		assert.equal(askedMessages(branched.sessionDir).length, 1);
		assert.ok(JSON.stringify(readTranscriptItems(branched.sessionDir)[0]).includes(IMAGE_REMOVED_NOTE));
		const rewound = await resumed.rewind(0, "conversation");
		assert.equal(rewound.conversation, true);
		assert.equal(rewound.text, "");

		// User literally typing IMAGE_REMOVED_NOTE with an attached image on a later turn (no <context> prefix)
		// still rewinds with the original PNG after stripImages replaces the image block.
		assert.equal((await resumed.submit("setup turn")).status, "replied");
		assert.equal((await resumed.submit(IMAGE_REMOVED_NOTE, [pic])).status, "replied");
		assert.equal((await resumed.rewindPreview(1)).canRevertConversation, true);
		const rewoundLiteralWithPic = await resumed.rewind(1, "conversation");
		assert.equal(rewoundLiteralWithPic.text, IMAGE_REMOVED_NOTE);
		assert.equal(rewoundLiteralWithPic.pictures.length, 1);
		assert.equal(sha256(rewoundLiteralWithPic.pictures[0]!.bytes), PNG_SHA);
	}

	// 3. All four provider native shapes for stripped text+image, stripped image-only, and literal IMAGE_REMOVED_NOTE.
	{
		const responsesStripped: JsonObject[] = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Explain this" }, { type: "input_text", text: IMAGE_REMOVED_NOTE }] },
			{ type: "message", role: "user", content: [{ type: "input_text", text: "" }, { type: "input_text", text: IMAGE_REMOVED_NOTE }] },
		];
		assert.equal(computeCutPoint(responsesStripped, null, "Explain this", 0, true), 0);
		assert.equal(computeCutPoint(responsesStripped, null, "", 0, true), 1);

		const chatStripped: JsonObject[] = [
			{ role: "user", content: IMAGE_REMOVED_NOTE },
			{ role: "user", content: [{ type: "text", text: "Explain this" }, { type: "text", text: IMAGE_REMOVED_NOTE }] },
			{ role: "user", content: [{ type: "text", text: "" }, { type: "text", text: IMAGE_REMOVED_NOTE }] },
		];
		// Plain-string literal IMAGE_REMOVED_NOTE on openai-chat must not match an empty image-only lookup.
		assert.equal(computeCutPoint(chatStripped, null, IMAGE_REMOVED_NOTE, 0, false), 0);
		assert.equal(computeCutPoint(chatStripped, null, "Explain this", 0, true), 1);
		assert.equal(computeCutPoint(chatStripped, null, "", 0, true), 2);

		const anthropicStripped: JsonObject[] = [
			{ role: "user", content: [{ type: "text", text: "Explain this" }, { type: "text", text: IMAGE_REMOVED_NOTE }] },
			{ role: "user", content: [{ type: "text", text: IMAGE_REMOVED_NOTE }] },
		];
		assert.equal(computeCutPoint(anthropicStripped, null, "Explain this", 0, true), 0);
		assert.equal(computeCutPoint(anthropicStripped, null, "", 0, true), 1);
		assert.equal(computeCutPoint(anthropicStripped, null, "", 0, false), null);

		const geminiStripped: JsonObject[] = [
			{ role: "user", parts: [{ text: "Explain this" }, { text: IMAGE_REMOVED_NOTE }] },
			{ role: "user", parts: [{ text: IMAGE_REMOVED_NOTE }] },
		];
		assert.equal(computeCutPoint(geminiStripped, null, "Explain this", 0, true), 0);
		assert.equal(computeCutPoint(geminiStripped, null, "", 0, true), 1);
		assert.equal(computeCutPoint(geminiStripped, null, "", 0, false), null);
	}
});
