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
import { imagePart, isJsonObject, SessionBusyError, type JsonObject, type ProviderName } from "@freehandts/core";
import { createSession, saveSetting, setFolderTrust, setSessionTitle } from "@freehandts/host";
import {
	askedMessages,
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
