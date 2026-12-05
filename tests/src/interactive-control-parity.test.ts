import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	imagePart,
	isJsonObject,
	type JsonObject,
	type ProviderName,
} from "@freehandts/core";
import { createSession, readSessionConfig, setFolderTrust, writeSessionConfig } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);

function makeEnv(t: TestContext): { readonly root: string; readonly cwd: string; readonly homeDir: string } {
	const root = mkdtempSync(join(tmpdir(), "fh-control-parity-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	const homeDir = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync(
		"git",
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init"],
		{ cwd },
	);
	return { root, cwd, homeDir };
}

async function mockServer(
	t: TestContext,
	handler: (body: JsonObject, res: ServerResponse, callIndex: number) => void,
): Promise<{ readonly url: string; readonly bodies: JsonObject[] }> {
	const bodies: JsonObject[] = [];
	const openResponses = new Set<ServerResponse>();
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			raw += chunk;
		});
		req.on("end", () => {
			const parsed: unknown = JSON.parse(raw || "{}");
			assert.ok(isJsonObject(parsed));
			const idx = bodies.length;
			bodies.push(parsed);
			openResponses.add(res);
			res.once("close", () => openResponses.delete(res));
			handler(parsed, res, idx);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const res of openResponses) {
			try {
				res.destroy();
			} catch {}
		}
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	return { url: `http://127.0.0.1:${addr.port}`, bodies };
}

function sendResponsesReply(res: ServerResponse, text: string): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				model: "gpt-6-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			},
		})}\n\n`,
	);
}

function sendResponsesBash(res: ServerResponse, callId: string, command: string): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				model: "gpt-6-astra",
				status: "completed",
				output: [
					{
						type: "function_call",
						call_id: callId,
						name: "bash",
						arguments: JSON.stringify({ command, description: "fixture command", timeout_s: 30 }),
					},
				],
			},
		})}\n\n`,
	);
}

function readTranscriptItems(sessionDir: string): JsonObject[] {
	const raw: unknown = JSON.parse(readFileSync(join(sessionDir, "transcript.json"), "utf8"));
	assert.ok(isJsonObject(raw) && Array.isArray(raw["items"]));
	return raw["items"].filter(isJsonObject);
}

function readJournal(sessionDir: string): JsonObject[] {
	const file = join(sessionDir, "log", "journal.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => {
			const parsed: unknown = JSON.parse(line);
			assert.ok(isJsonObject(parsed));
			return parsed;
		});
}

function responsesInputTexts(body: JsonObject): string[] {
	const input = body["input"];
	assert.ok(Array.isArray(input));
	const out: string[] = [];
	for (const item of input) {
		if (!isJsonObject(item)) continue;
		const content = item["content"];
		if (typeof content === "string") {
			out.push(content);
		} else if (Array.isArray(content)) {
			for (const part of content) {
				if (isJsonObject(part) && typeof part["text"] === "string") {
					out.push(part["text"]);
				}
			}
		}
	}
	return out;
}

test("undo() and undoTurn() record upstream undo note with 20-file cap and persist until next message (control.py:855-889)", async (t) => {
	const { cwd, homeDir } = makeEnv(t);
	const files22 = Array.from({ length: 22 }, (_, i) => `f${String(i + 1).padStart(2, "0")}.txt`);
	const create22Cmd = files22.map((f) => `printf ok > ${f}`).join(" && ");

	const server = await mockServer(t, (_body, res, idx) => {
		if (idx === 0) sendResponsesBash(res, "call_create_22", create22Cmd);
		else if (idx === 1) sendResponsesReply(res, "Created 22 files.");
		else if (idx === 2) sendResponsesBash(res, "call_create_one", "printf one > single.txt");
		else if (idx === 3) sendResponsesReply(res, "Created single.txt.");
		else sendResponsesReply(res, "Acknowledged.");
	});

	const session = FreehandSession.open({
		cwd,
		homeDir,
		interactive: true,
		sandbox: "host",
		overrides: { provider: "openai-responses", model: "gpt-6-astra", api_base: server.url, auth: "none", mid_turn_steering: false },
	});

	await session.submit("Create twenty-two files");
	assert.equal(existsSync(join(cwd, "f22.txt")), true);

	const undone1 = await session.undo();
	assert.ok(undone1);
	assert.equal(undone1.changes.length, 22);
	assert.equal(existsSync(join(cwd, "f01.txt")), false);

	const expectedHead20 = undone1.changes.slice(0, 20).map(([, p]) => p).join(", ");
	const expectedNote1 =
		`[harness] the user undid the file changes made since their message “Create twenty-two files”; ` +
		`these files are back to their earlier state: ${expectedHead20} and 2 more.`;

	// Reopen session (Desktop / CLI resume lifecycle): pending undo note must survive until the next message.
	const reopened = FreehandSession.open({ sessionDir: session.sessionDir, cwd, homeDir, interactive: true, sandbox: "host" });
	await reopened.submit("Create one more file");
	assert.equal(existsSync(join(cwd, "single.txt")), true);

	const textsAfterUndo1 = responsesInputTexts(server.bodies[2]!);
	assert.equal(textsAfterUndo1.filter((text) => text === expectedNote1).length, 1);

	// Now test undoTurn(commit) on the same session instance and verify exact single delivery (no duplicate).
	const commit = reopened.snapshots.entries().at(-1)?.commit;
	assert.ok(commit);
	const undone2 = await reopened.undoTurn(commit);
	assert.ok(undone2);
	assert.equal(existsSync(join(cwd, "single.txt")), false);

	const expectedNote2 =
		`[harness] the user undid the file changes made since their message “Create one more file”; ` +
		`these files are back to their earlier state: single.txt.`;

	await reopened.submit("What is the workspace state now?");
	const textsAfterUndo2 = responsesInputTexts(server.bodies[4]!);
	assert.equal(textsAfterUndo2.filter((text) => text === expectedNote2).length, 1);
});

test("first real message still gets context block after pre-turn !cmd, defaults missing project_instructions to trusted, and does not duplicate on resume (control.py:676-679)", async (t) => {
	const { cwd, homeDir } = makeEnv(t);
	writeFileSync(join(cwd, "AGENTS.md"), "REPO_INSTRUCTION_SENTINEL\n", "utf8");

	const server = await mockServer(t, (_body, res) => {
		sendResponsesReply(res, "OK.");
	});

	// 1. Fresh session with missing project_instructions (folderTrust is unset/null) + !cmd before first real message.
	const created = createSession({
		cwd,
		homeDir,
		surface: "tui",
		sandbox: "host",
		overrides: { provider: "openai-responses", model: "gpt-6-astra", api_base: server.url, auth: "none", mid_turn_steering: false },
	});
	const { project_instructions: _omitted, ...withoutTrust } = readSessionConfig(created.dir);
	writeSessionConfig(created.dir, withoutTrust);

	const beforeMsg = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir, interactive: true, sandbox: "host" });
	await beforeMsg.addSharedShellOutput("pwd", `${cwd}\n`, 0);

	// Reopen across clients (Desktop opens a fresh FreehandSession per action) and send the first real message.
	const firstTurn = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir, interactive: true, sandbox: "host" });
	await firstTurn.submit("First real question");

	const req0 = JSON.stringify(server.bodies[0]?.["input"] ?? []);
	assert.match(req0, /I ran this command myself:/);
	assert.match(req0, /<context>/);
	assert.match(req0, /REPO_INSTRUCTION_SENTINEL/, "missing project_instructions must default to trusted");
	assert.equal(req0.match(/<context>/g)?.length, 1);

	// 2. Resumed session with existing real user message must NOT get context block again.
	const resumed = FreehandSession.open({ sessionDir: created.dir, cwd, homeDir, interactive: true, sandbox: "host" });
	await resumed.submit("Second real question");
	const req1 = JSON.stringify(server.bodies[1]?.["input"] ?? []);
	assert.equal(req1.match(/<context>/g)?.length, 1);

	// 2b. Rewinding conversation back to message 0 restores freshness even with the earlier !cmd kept (control.py:962).
	await resumed.rewind(0, "conversation");
	await resumed.submit("Re-asked first question");
	const reqRewound = JSON.stringify(server.bodies[2]?.["input"] ?? []);
	assert.match(reqRewound, /I ran this command myself:/);
	assert.equal(reqRewound.match(/<context>/g)?.length, 1);
	assert.match(reqRewound, /REPO_INSTRUCTION_SENTINEL/);

	// 3. Explicit project_instructions: false excludes repo AGENTS.md even after pre-turn !cmd on the same instance.
	const untrusted = FreehandSession.open({
		cwd,
		homeDir,
		interactive: true,
		sandbox: "host",
		overrides: {
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: server.url,
			auth: "none",
			mid_turn_steering: false,
			project_instructions: false,
		},
	});
	await untrusted.addSharedShellOutput("echo hi", "hi\n", 0);
	await untrusted.submit("Untrusted first question");
	const req2 = JSON.stringify(server.bodies[3]?.["input"] ?? []);
	assert.match(req2, /<context>/);
	assert.doesNotMatch(req2, /REPO_INSTRUCTION_SENTINEL/);

	// 4. Resumed headless-like session (transcript has user item, no journal user event) must NOT get context block again.
	const headlessLike = createSession({
		cwd,
		homeDir,
		surface: "tui",
		sandbox: "host",
		overrides: { provider: "openai-responses", model: "gpt-6-astra", api_base: server.url, auth: "none", mid_turn_steering: false },
	});
	writeFileSync(
		join(headlessLike.dir, "transcript.json"),
		JSON.stringify({
			items: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "<context>old</context>\n\nHeadless task" }] },
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Headless answer" }] },
			],
		}),
		"utf8",
	);
	mkdirSync(join(headlessLike.dir, ".state"), { recursive: true });
	writeFileSync(join(headlessLike.dir, ".state", "meta.json"), JSON.stringify({ turn: 1, status: "done", transcript_sha: "" }), "utf8");
	const resumedHeadless = FreehandSession.open({ sessionDir: headlessLike.dir, cwd, homeDir, interactive: true, sandbox: "host" });
	await resumedHeadless.submit("Follow-up after headless");
	const req3 = JSON.stringify(server.bodies[4]?.["input"] ?? []);
	assert.equal(req3.match(/<context>/g)?.length, 1);
});

const PROVIDERS: readonly {
	readonly provider: ProviderName;
	readonly model: string;
	readonly streamPartial: (res: ServerResponse, chunks: readonly string[]) => void;
	readonly sendDone: (res: ServerResponse, text: string) => void;
	readonly expectedItem: (text: string) => JsonObject;
	readonly requestItemsKey: string;
}[] = [
	{
		provider: "openai-responses",
		model: "gpt-6-astra",
		streamPartial: (res, chunks) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const delta of chunks) {
				res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`);
			}
		},
		sendDone: (res, text) => sendResponsesReply(res, text),
		expectedItem: (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }),
		requestItemsKey: "input",
	},
	{
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		streamPartial: (res, chunks) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: message_start\ndata: ${JSON.stringify({
					type: "message_start",
					message: { model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 0 } },
				})}\n\n`,
			);
			res.write(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				})}\n\n`,
			);
			for (const text of chunks) {
				res.write(
					`event: content_block_delta\ndata: ${JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text },
					})}\n\n`,
				);
			}
		},
		sendDone: (res, text) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: message_start\ndata: ${JSON.stringify({
					type: "message_start",
					message: { model: "claude-sonnet-4-5", usage: { input_tokens: 20, output_tokens: 5 } },
				})}\n\n`,
			);
			res.write(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				})}\n\n`,
			);
			res.write(
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text },
				})}\n\n`,
			);
			res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
			res.write(
				`event: message_delta\ndata: ${JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { output_tokens: 5 },
				})}\n\n`,
			);
			res.end(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
		},
		expectedItem: (text) => ({ role: "assistant", content: [{ type: "text", text }] }),
		requestItemsKey: "messages",
	},
	{
		provider: "openai-chat",
		model: "gpt-4o",
		streamPartial: (res, chunks) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const [i, content] of chunks.entries()) {
				res.write(
					`data: ${JSON.stringify({
						model: "gpt-4o",
						choices: [{ index: 0, delta: i === 0 ? { role: "assistant", content } : { content } }],
					})}\n\n`,
				);
			}
		},
		sendDone: (res, text) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					model: "gpt-4o",
					choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
				})}\n\n`,
			);
			res.end("data: [DONE]\n\n");
		},
		expectedItem: (text) => ({ role: "assistant", content: text }),
		requestItemsKey: "messages",
	},
	{
		provider: "gemini",
		model: "gemini-3-flash-preview",
		streamPartial: (res, chunks) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const text of chunks) {
				res.write(
					`data: ${JSON.stringify({
						modelVersion: "gemini-3-flash-preview",
						candidates: [{ content: { role: "model", parts: [{ text }] } }],
					})}\n\n`,
				);
			}
		},
		sendDone: (res, text) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					modelVersion: "gemini-3-flash-preview",
					candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
				})}\n\n`,
			);
			res.end("data: [DONE]\n\n");
		},
		expectedItem: (text) => ({ role: "model", parts: [{ text }] }),
		requestItemsKey: "contents",
	},
];

for (const spec of PROVIDERS) {
	test(`interrupted partial reply is kept in native transcript and journal before interrupt (${spec.provider}, control.py:683-694)`, async (t) => {
		const { cwd, homeDir } = makeEnv(t);
		await setFolderTrust(cwd, true, homeDir);

		const server = await mockServer(t, (_body, res, idx) => {
			if (idx === 0) {
				spec.streamPartial(res, ["  Partial reply ", "so far  "]);
				// Leave response open until cancelled by client.
			} else {
				spec.sendDone(res, "Continued cleanly.");
			}
		});

		const session = FreehandSession.open({
			cwd,
			homeDir,
			interactive: true,
			sandbox: "host",
			overrides: {
				provider: spec.provider,
				model: spec.model,
				api_base: server.url,
				auth: "none",
				mid_turn_steering: false,
				reasoning_effort: "high",
			},
		});

		let seen = "";
		for await (const ev of session.submitStream("Explain the module")) {
			if (ev.type === "text_delta") {
				seen += ev.delta;
				if (seen.includes("so far")) {
					session.cancel();
				}
			}
		}

		const items = readTranscriptItems(session.sessionDir);
		assert.deepEqual(items.at(-1), spec.expectedItem("Partial reply so far"));

		const journal = readJournal(session.sessionDir);
		const assistantIdx = journal.findIndex((e) => e["kind"] === "assistant" && e["text"] === "Partial reply so far");
		const interruptIdx = journal.findIndex((e) => e["kind"] === "interrupt");
		assert.ok(assistantIdx >= 0, "expected kept assistant journal entry");
		assert.ok(interruptIdx > assistantIdx, "kept assistant journal entry must precede interrupt");

		// Next turn must send the kept partial reply AND the interrupt harness note to the model.
		await session.submit("Go on");
		const nextPayload = JSON.stringify(server.bodies[1]?.[spec.requestItemsKey] ?? []);
		assert.match(nextPayload, /Partial reply so far/);
		assert.match(nextPayload, /the user interrupted your previous turn/);
	});
}

test("interrupted turn does not duplicate assistant reply when a call already completed or after retry resets stream (control.py:460-465,686)", async (t) => {
	const { cwd, homeDir } = makeEnv(t);
	const server = await mockServer(t, (_body, res, idx) => {
		if (idx === 0) {
			// Call 0 finishes with both text AND a long bash call; cancelling during bash must not duplicate text.
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Running slow cmd." })}\n\n`);
			res.end(
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						model: "gpt-6-astra",
						status: "completed",
						output: [
							{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Running slow cmd." }] },
							{
								type: "function_call",
								call_id: "c_slow",
								name: "bash",
								arguments: JSON.stringify({ command: "sleep 30", description: "slow", timeout_s: 30 }),
							},
						],
					},
				})}\n\n`,
			);
		} else if (idx === 1) {
			// Stream partial text then drop connection -> triggers retry; cancel on retry before any new text arrives.
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Stale before retry" })}\n\n`);
			res.end();
		} else {
			res.writeHead(200, { "content-type": "text/event-stream" });
		}
	});

	const session = FreehandSession.open({
		cwd,
		homeDir,
		interactive: true,
		sandbox: "host",
		overrides: { provider: "openai-responses", model: "gpt-6-astra", api_base: server.url, auth: "none", mid_turn_steering: false },
	});

	for await (const ev of session.submitStream("Start slow tool")) {
		if (ev.type === "tool_start") {
			session.cancel();
		}
	}

	const afterToolCancel = readTranscriptItems(session.sessionDir);
	const assistantMsgs = afterToolCancel.filter((item) => item["role"] === "assistant");
	assert.equal(assistantMsgs.length, 1, "completed call text must not be duplicated on interrupt");
	assert.ok(afterToolCancel.some((item) => item["type"] === "function_call_output" && item["call_id"] === "c_slow"));

	for await (const ev of session.submitStream("Trigger retry then cancel")) {
		if (ev.type === "retry") {
			session.cancel();
		}
	}

	const afterRetryCancel = readTranscriptItems(session.sessionDir);
	assert.equal(
		JSON.stringify(afterRetryCancel).includes("Stale before retry"),
		false,
		"stale text streamed before retry must be cleared and not kept on interrupt",
	);
});

test("image-only submit and queueFollowUp send '(see the image)' (control.py:519)", async (t) => {
	const { cwd, homeDir } = makeEnv(t);
	const pic = imagePart(PNG);
	assert.ok(pic);

	const server = await mockServer(t, (_body, res, idx) => {
		if (idx === 0) sendResponsesBash(res, "c_wait", "sleep 0.2");
		else sendResponsesReply(res, "Saw both images.");
	});

	const session = FreehandSession.open({
		cwd,
		homeDir,
		interactive: true,
		sandbox: "host",
		overrides: { provider: "openai-responses", model: "gpt-6-astra", api_base: server.url, auth: "none", mid_turn_steering: false },
	});

	for await (const ev of session.submitStream("   ", [pic])) {
		if (ev.type === "tool_start") {
			session.queueFollowUp("", [pic], "follow-img-1");
		}
	}

	const firstInput = server.bodies[0]?.["input"];
	assert.ok(Array.isArray(firstInput));
	const firstUser = firstInput[0];
	assert.ok(isJsonObject(firstUser) && Array.isArray(firstUser["content"]));
	const firstTextPart = firstUser["content"].find((p) => isJsonObject(p) && p["type"] === "input_text");
	assert.ok(isJsonObject(firstTextPart) && typeof firstTextPart["text"] === "string");
	assert.match(firstTextPart["text"], /<\/context>\n\n\(see the image\)$/);

	const secondInput = server.bodies[1]?.["input"];
	assert.ok(Array.isArray(secondInput));
	const queuedUser = secondInput.find(
		(item) =>
			isJsonObject(item) &&
			item["role"] === "user" &&
			Array.isArray(item["content"]) &&
			item["content"].some((p) => isJsonObject(p) && p["type"] === "input_text" && p["text"] === "(see the image)"),
	);
	assert.ok(queuedUser, "queued image-only follow-up must send '(see the image)'");
});

test("stopped and busy !cmd share output with '\\n[stopped]' and deliver via queueMessage while running (control.py:817-825)", async (t) => {
	const { cwd, homeDir } = makeEnv(t);

	const server = await mockServer(t, (_body, res, idx) => {
		if (idx === 0) sendResponsesBash(res, "c_hold", "sleep 0.3");
		else sendResponsesReply(res, "Got busy shell output.");
	});

	const session = FreehandSession.open({
		cwd,
		homeDir,
		interactive: true,
		sandbox: "host",
		overrides: { provider: "openai-responses", model: "gpt-6-astra", api_base: server.url, auth: "none", mid_turn_steering: false },
	});

	// 1. Stopped command while idle (negative exit code -> upstream returncode < 0) appends "\n[stopped]".
	await session.addSharedShellOutput("sleep 10", "partial line\n", -9);
	const itemsAfterIdleStop = readTranscriptItems(session.sessionDir);
	const idleShared = JSON.stringify(itemsAfterIdleStop[0]);
	assert.ok(
		idleShared.includes("I ran this command myself:\\n$ sleep 10\\npartial line\\n\\n[stopped]\\n[exit -9]"),
		`unexpected idle stopped shell item: ${idleShared}`,
	);

	// 2. Shared !cmd while a turn is running queues into the running turn instead of throwing SessionBusyError.
	let queuedPromise: Promise<void> | null = null;
	for await (const ev of session.submitStream("Run slow step")) {
		if (ev.type === "tool_start" && !queuedPromise) {
			queuedPromise = session.addSharedShellOutput("tail -f app.log", "boot ok", -15);
		}
	}
	assert.ok(queuedPromise);
	await queuedPromise;

	assert.equal(server.bodies.length, 2);
	const secondTexts = responsesInputTexts(server.bodies[1]!);
	assert.ok(
		secondTexts.includes("I ran this command myself:\n$ tail -f app.log\nboot ok\n[stopped]\n[exit -15]"),
		`expected queued stopped shell output in second model request, got: ${JSON.stringify(secondTexts)}`,
	);
});
