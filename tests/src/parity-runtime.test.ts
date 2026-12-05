import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	Agent,
	CancelledError,
	fingerprintJson,
	getProvider,
	HTTPStatusError,
	matchesFingerprint,
	OpenAIResponsesProvider,
	serializeItemsForSummary,
	StreamFailure,
	withFileLock,
	type JsonObject,
	type NormalizedModelResponse,
	type ProviderSendContext,
} from "@freehandts/core";

function setup(
	t: TestContext,
	reply: (request: ProviderSendContext) => NormalizedModelResponse | Promise<NormalizedModelResponse>,
	config: JsonObject = {},
) {
	const root = mkdtempSync(join(tmpdir(), "freehand-parity-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	const workdir = join(root, "work");
	const requests: JsonObject[][] = [];
	class LocalProvider extends OpenAIResponsesProvider {
		public override async send(request: ProviderSendContext): Promise<NormalizedModelResponse> {
			requests.push([...request.items]);
			return reply(request);
		}
	}
	const open = () => new Agent({
		sessionDir,
		homeDir: join(root, "home"),
		logToStderr: false,
		providerFactory: () => new LocalProvider(),
	});
	const agent = open();
	writeFileSync(join(sessionDir, "config.json"), JSON.stringify({ auth: "none", workdir, ...config }));
	writeFileSync(join(sessionDir, "task.md"), "Original task");
	return { agent, open, requests, sessionDir, workdir };
}

function complete(output: readonly JsonObject[]): NormalizedModelResponse {
	return {
		output,
		model: "gpt-6-astra",
		status: "completed",
		usage: {
			input_tokens: 100,
			input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
			output_tokens: 1,
			output_tokens_details: { reasoning_tokens: 0 },
		},
	};
}

function message(role: "user" | "assistant", text: string): JsonObject {
	return {
		type: "message",
		role,
		content: [{ type: role === "user" ? "input_text" : "output_text", text }],
	};
}

function bash(callId: string, command: string): JsonObject {
	return {
		type: "function_call",
		call_id: callId,
		name: "bash",
		arguments: JSON.stringify({ command, description: "Run the test fixture" }),
	};
}

function rejectBadEdit(request: ProviderSendContext): void {
	if (request.items.some((item) => item["bad_schema"] === true)) {
		throw new HTTPStatusError(
			422,
			'{"error":{"code":"invalid_request_error","message":"input[0].content: missing field `type`"}}',
		);
	}
}

test("an invalid offline transcript edit rolls back and preserves the new user message", async (t) => {
	const fixture = setup(t, (request) => {
		rejectBadEdit(request);
		return complete([message("assistant", "Finished")]);
	});
	assert.equal(await fixture.agent.runHeadless(), 0);
	writeFileSync(join(fixture.sessionDir, "transcript.json"), '{"items":[{"bad_schema":true}]}');

	const resumed = fixture.open();
	assert.equal(resumed.start(), true);
	assert.equal((await resumed.submit("Resume the task")).status, "replied");
	assert.equal(fixture.requests.length, 3);
	assert.match(JSON.stringify(fixture.requests[1]), /bad_schema/);
	const recovered = JSON.stringify(fixture.requests[2]);
	assert.match(recovered, /Original task/);
	assert.match(recovered, /Resume the task/);
	assert.doesNotMatch(recovered, /bad_schema/);
});

test("rolling back a rejected mid-turn edit keeps the completed Bash call and result", async (t) => {
	let count = 0;
	const fixture = setup(t, (request) => {
		count += 1;
		if (count === 1) {
			return complete([bash(
				"edit-test",
				`printf result > marker.txt; printf '%s' '{"items":[{"bad_schema":true}]}' > "$FREEHANDTS_SESSION/transcript.json"`,
			)]);
		}
		rejectBadEdit(request);
		return complete([message("assistant", "Finished")]);
	});
	assert.equal(await fixture.agent.runHeadless(), 0);
	assert.equal(readFileSync(join(fixture.workdir, "marker.txt"), "utf8"), "result");
	assert.equal(count, 3);
	const recovered = fixture.requests[2] ?? [];
	assert.equal(recovered.filter((item) => item["call_id"] === "edit-test").length, 2);
	assert.ok(recovered.some((item) => item["call_id"] === "edit-test" && item["type"] === "function_call_output"));
	assert.equal(recovered.some((item) => item["bad_schema"] === true), false);
});

test("an HTTP 200 Responses stream rejecting a transcript edit restores the accepted history", async (t) => {
	let calls = 0;
	t.mock.method(globalThis, "fetch", async () => {
		calls += 1;
		const event = calls === 2
			? {
				type: "response.failed",
				response: {
					error: {
						type: "invalid_request_error",
						message: "No tool call found for function call output with call_id orphan.",
					},
				},
			}
			: { type: "response.completed", response: complete([message("assistant", "Finished")]) };
		return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
	});
	const provider = new OpenAIResponsesProvider();
	const fixture = setup(t, (request) => provider.send(request), { stream: true, mid_turn_steering: false });
	assert.equal(await fixture.agent.runHeadless(), 0);
	writeFileSync(join(fixture.sessionDir, "transcript.json"), '{"items":[{"bad_schema":true}]}');
	const resumed = fixture.open();
	assert.equal(resumed.start(), true);
	assert.equal((await resumed.submit("Continue here")).status, "replied");
	assert.equal(calls, 3);
	const retry = JSON.stringify(fixture.requests[2]);
	assert.match(retry, /last accepted transcript was restored/);
	assert.match(retry, /Original task/);
	assert.match(retry, /Continue here/);
	assert.doesNotMatch(retry, /bad_schema/);
});

test("a stream authentication error leaves an unaccepted transcript edit intact", async (t) => {
	const fixture = setup(t, (request) => {
		if (JSON.stringify(request.items).includes("Keep my edit")) {
			throw new StreamFailure("authentication_error", "authorization required");
		}
		return complete([message("assistant", "Finished")]);
	});
	assert.equal(await fixture.agent.runHeadless(), 0);
	const transcript = join(fixture.sessionDir, "transcript.json");
	writeFileSync(transcript, JSON.stringify({ items: [message("user", "Keep my edit")] }));
	const resumed = fixture.open();
	assert.equal(resumed.start(), true);
	assert.equal((await resumed.submit("Continue")).status, "error");
	const saved = readFileSync(transcript, "utf8");
	assert.match(saved, /Keep my edit/);
	assert.doesNotMatch(saved, /last accepted transcript was restored/);
	assert.equal(fixture.requests.length, 2);
});

test("an image rejected inside a stream is removed with an explanation to the model", async (t) => {
	const fixture = setup(t, (request) => {
		if (JSON.stringify(request.items).includes("data:image/png;base64,broken")) {
			throw new StreamFailure("invalid_image", "invalid image data");
		}
		return complete([message("assistant", "Finished")]);
	});
	assert.equal(await fixture.agent.runHeadless(), 0);
	const result = await fixture.agent.submit("Read this image", [{ type: "input_image", image_url: "data:image/png;base64,broken", detail: "auto" }]);
	assert.equal(result.status, "replied");
	const retry = JSON.stringify(fixture.requests[2]);
	assert.match(retry, /an attached image was removed because the API rejected it as invalid image data/);
	assert.doesNotMatch(retry, /data:image\/png;base64,broken/);
});

test("the model call budget remains spent after reopening a session", async (t) => {
	const fixture = setup(
		t,
		() => complete([message("assistant", "Finished")]),
		{ max_cost_usd: 0.05, pricing_per_token: { input: 0.001, cached_input: 0.001, output: 0.001 } },
	);
	assert.equal(await fixture.agent.runHeadless(), 0);
	const resumed = fixture.open();
	assert.equal(resumed.start(), true);
	assert.equal((await resumed.submit("Resume the task")).status, "stopped_max_cost");
	assert.equal(fixture.requests.length, 1);
});

test("a summary that uses the remaining budget stops before the ordinary model call", async (t) => {
	const fixture = setup(
		t,
		(request) => {
			assert.equal(request.tools.length, 0);
			return complete([message("assistant", "A concise checkpoint")]);
		},
		{
			max_cost_usd: 0.05,
			compaction: { enabled: true, threshold_tokens: 30, keep_recent_tokens: 10 },
			pricing_per_token: { input: 0.001, cached_input: 0.001, output: 0.001 },
		},
	);
	fixture.agent.start();
	fixture.agent.items = [
		message("user", "The old task was lengthy. ".repeat(50)),
		message("assistant", "The old answer was lengthy. ".repeat(50)),
	];
	fixture.agent.saveTranscript();
	fixture.agent.saveMeta();
	assert.equal((await fixture.agent.submit("Continue after a checkpoint")).status, "stopped_max_cost");
	assert.equal(fixture.requests.length, 1);
	assert.equal(fixture.agent.meta.cost_usd, 0.101);
});

test("headless cancellation closes the active tool call before releasing the session lock", async (t) => {
	const fixture = setup(t, () => complete([bash("cancel-test", "printf 'not executed'")]));
	fixture.agent.observer = (event) => {
		if (event.kind === "tool_start") fixture.agent.cancel();
	};
	await assert.rejects(fixture.agent.runHeadless(), CancelledError);
	const resumed = fixture.open();
	assert.equal(resumed.start(), true);
	const result = resumed.items.find((item) => item["type"] === "function_call_output");
	assert.equal(result?.["call_id"], "cancel-test");
	assert.match(String(result?.["output"]), /interrupted by the user/);
	assert.equal(resumed.meta.bash_calls, 0);
	assert.equal(resumed.meta.status, "interrupted");
});

test("a bundled runner denied the session lock leaves active session files intact", async (t) => {
	const fixture = setup(t, () => complete([message("assistant", "Finished")]));
	fixture.agent.start();
	fixture.agent.items = [message("user", "Existing editable context")];
	fixture.agent.saveTranscript();
	fixture.agent.saveMeta();
	const transcript = join(fixture.sessionDir, "transcript.json");
	const meta = join(fixture.sessionDir, ".state", "meta.json");
	const lastError = join(fixture.sessionDir, ".state", "last_error.txt");
	const before = [readFileSync(transcript), readFileSync(meta)];
	const bundle = fileURLToPath(new URL("../../dist/freehandts-runtime.mjs", import.meta.url));
	await withFileLock(join(fixture.sessionDir, ".state", "session.lock"), async () => {
		const child = spawn(process.execPath, [bundle], {
			env: { ...process.env, FREEHANDTS_SESSION: fixture.sessionDir },
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		assert.deepEqual(await once(child, "close"), [1, null]);
		assert.match(stderr, /already running in another FreeHandTS process/);
		assert.deepEqual([readFileSync(transcript), readFileSync(meta)], before);
		assert.equal(existsSync(lastError), false);
	});
});

test("a headless runner can save its crash state while holding the session lock", async (t) => {
	const fixture = setup(t, () => complete([message("assistant", "Finished")]));
	const lock = join(fixture.sessionDir, ".state", "session.lock");
	t.mock.method(fixture.agent, "runTurn", async () => {
		assert.equal(existsSync(lock), true);
		throw new Error("fixture crash");
	});
	await assert.rejects(fixture.agent.runHeadless(), /fixture crash/);
	assert.equal(existsSync(lock), false);
	const reopened = fixture.open();
	assert.equal(reopened.start(), true);
	assert.equal(reopened.meta.status, "error");
	assert.equal(reopened.meta.crashes, 1);
	assert.match(readFileSync(join(fixture.sessionDir, ".state", "last_error.txt"), "utf8"), /fixture crash/);
});

test("Chat compaction keeps the tool call and clips output at a Unicode code-point boundary", () => {
	const head = "A".repeat(1999) + "🧪";
	const items: JsonObject[] = [
		{ role: "assistant", content: "Read once", tool_calls: [
			{ id: "call", type: "function", function: { name: "bash", arguments: '{"command":"cat results.txt"}' } },
		] },
		{ role: "tool", tool_call_id: "call", content: head + "!" },
	];
	assert.equal(
		serializeItemsForSummary(items, getProvider("openai-chat")),
		`[Assistant]: Read once\n\n[Assistant tool call]: bash({"command":"cat results.txt"})\n\n[Tool result]: ${head}\n[... 1 more characters truncated]`,
	);
});

test("Anthropic compaction keeps the order of text and tool blocks", () => {
	const items: JsonObject[] = [
		{ role: "assistant", content: [
			{ type: "text", text: "Opening" },
			{ type: "tool_use", id: "call", name: "bash", input: { command: "printf 'é'", timeout_s: 1 } },
			{ type: "text", text: "Closing" },
		] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "é" }] },
	];
	assert.equal(serializeItemsForSummary(items, getProvider("anthropic")), [
		"[Assistant]: Opening",
		'[Assistant tool call]: bash({"command": "printf \'\\u00e9\'", "timeout_s": 1})',
		"[Assistant]: Closing",
		"[Tool result]: é",
	].join("\n\n"));
});

test("split compaction summarizes prior turns and the current prefix in separate ordered requests", async (t) => {
	let count = 0;
	const fixture = setup(t, (request) => {
		count += 1;
		assert.equal(request.tools.length, 0);
		assert.deepEqual(request.cfg.request_extra, { routing: "region" });
		assert.deepEqual(request.requestEnds, count === 1 ? [] : [7]);
		request.updateRequestEnds(7);
		return complete([message("assistant", count === 1 ? "Earlier work" : "Current task")]);
	}, {
		compaction: { enabled: true, threshold_tokens: 100, keep_recent_tokens: 10 },
		request_extra: { routing: "region", tools: [{ name: "bash" }], max_tokens: 512 },
	});
	const retained = message("assistant", "Latest response. ".repeat(50));
	fixture.agent.start();
	fixture.agent.items = [
		message("user", "Old task. ".repeat(50)),
		message("assistant", "Old result. ".repeat(50)),
		message("user", "New task. ".repeat(50)),
		retained,
	];
	fixture.agent.saveTranscript();
	fixture.agent.saveMeta();
	assert.equal(await fixture.agent.compactContext(), true);
	assert.equal(fixture.requests.length, 2);
	assert.match(JSON.stringify(fixture.requests[0]), /Old task.*Old result/);
	assert.doesNotMatch(JSON.stringify(fixture.requests[0]), /New task|Latest response/);
	assert.match(JSON.stringify(fixture.requests[1]), /New task/);
	assert.doesNotMatch(JSON.stringify(fixture.requests[1]), /Old task|Latest response/);
	assert.deepEqual(fixture.agent.items[1], retained);
	assert.match(JSON.stringify(fixture.agent.items[0]), /Earlier work\\n\\n## Current Task \(Early Messages\)\\nCurrent task/);
});

test("compaction understands Python's canonical fingerprint and existing TS fingerprints", () => {
	const value = { "2": "café", "10": [false, { "🧪": "😀", "\uffff": "漢" }] };
	const pythonFingerprint = "bb5c6d6ab367544ec50407c64af4c7a4eafa59aa06ac0193bc3a094a99467300";
	assert.equal(fingerprintJson(value), pythonFingerprint);
	assert.equal(fingerprintJson({ "10": [false, { "\uffff": "漢", "🧪": "😀" }], "2": "café" }), pythonFingerprint);
	const oldTsFingerprint = createHash("sha256").update(JSON.stringify(value)).digest("hex");
	assert.equal(matchesFingerprint(value, oldTsFingerprint), true);
});

test("reordering transcript keys keeps actual token usage and avoids an early summary", async (t) => {
	const fixture = setup(
		t,
		() => complete([message("assistant", "Finished")]),
		{ compaction: { enabled: true, threshold_tokens: 150, keep_recent_tokens: 10 } },
	);
	writeFileSync(join(fixture.sessionDir, "task.md"), "Long original task. ".repeat(150));
	assert.equal(await fixture.agent.runHeadless(), 0);
	const first = fixture.agent.items[0];
	assert.ok(first);
	fixture.agent.items[0] = { content: first["content"], role: first["role"], type: first["type"] };
	assert.equal(await fixture.agent.compactContext(), false);
	assert.equal(fixture.requests.length, 1);
});

test("an incomplete reply gives the model the upstream notice and keeps the turn running", async (t) => {
	let count = 0;
	const fixture = setup(t, () => {
		count += 1;
		const response = complete([message("assistant", "A reply")]);
		if (count === 1) return { ...response, status: "incomplete" };
		if (count === 2) return {
			...response,
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens", extra: ["é", 3] },
		};
		return response;
	});
	assert.equal(await fixture.agent.runHeadless(), 0);
	const notices = fixture.requests[2]?.flatMap((item) =>
		item["role"] === "developer" ? item["content"] ?? [] : [],
	);
	assert.deepEqual(notices?.filter((part) =>
		part && typeof part === "object" && "text" in part && String(part.text).startsWith("[harness] the model response was cut off"),
	), [
		{ type: "input_text", text: "[harness] the model response was cut off: null" },
		{ type: "input_text", text: '[harness] the model response was cut off: {"reason": "max_output_tokens", "extra": ["\\u00e9", 3]}' },
	]);
});

test("422 recovery reverts only content-schema errors, strips rejected images across shapes, and bounds unrelated 422s", async (t) => {
	const cases: ReadonlyArray<readonly [string, boolean]> = [
		["tools[0]: missing field `name`", false],
		["reasoning_effort: invalid value", false],
		["messages[1].content: exceeds the service size limit", false],
		["missing field `url`", false],
		["Failed to deserialize the JSON body into the target type: messages[1].content: missing field `url`", true],
	];

	for (const [errMsg, expectedReverted] of cases) {
		let calls = 0;
		const fixture = setup(t, () => {
			calls += 1;
			if (calls === 1) {
				return complete([bash(
					"edit-422",
					`node -e 'const fs=require("fs");const p=process.env.FREEHANDTS_SESSION+"/transcript.json";const d=JSON.parse(fs.readFileSync(p,"utf8"));d.items.push({extra_edit:true});fs.writeFileSync(p,JSON.stringify(d));'`,
				)]);
			}
			throw new HTTPStatusError(422, JSON.stringify({ error: { message: errMsg } }));
		});
		assert.equal(await fixture.agent.runHeadless(), 1);
		assert.equal(calls, expectedReverted ? 3 : 2, `unexpected call count for ${errMsg}`);
		const parsedTranscript = JSON.parse(readFileSync(join(fixture.sessionDir, "transcript.json"), "utf8")) as { items: JsonObject[] };
		assert.equal(parsedTranscript.items.some((item) => item["extra_edit"] === true), !expectedReverted, `unexpected revert state for ${errMsg}`);
	}

	let imgCalls = 0;
	const imgFixture = setup(t, () => {
		imgCalls += 1;
		if (imgCalls === 2) {
			throw new HTTPStatusError(422, JSON.stringify({ error: { message: "invalid image data" } }));
		}
		return complete([message("assistant", "Recovered after 422 image strip")]);
	});
	assert.equal(await imgFixture.agent.runHeadless(), 0);
	const imgRes = await imgFixture.agent.submit(
		"Inspect image",
		[{ type: "input_image", image_url: "data:image/png;base64,corrupt", detail: "auto" }],
	);
	assert.equal(imgRes.status, "replied");
	assert.equal(imgCalls, 3);
	const savedAfterStrip = readFileSync(join(imgFixture.sessionDir, "transcript.json"), "utf8");
	assert.match(savedAfterStrip, /the API rejected an attached image \(HTTP 422\)/);
	assert.doesNotMatch(savedAfterStrip, /data:image\/png;base64,corrupt/);
});

test("stream validation_error reverts orphan tool edits immediately while unrelated validation_error keeps stream retries", async (t) => {
	let sseCalls = 0;
	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		sseCalls += 1;
		const event = sseCalls === 2
			? { type: "error", code: "validation_error", message: "No tool call found for function call output with call_id orphan." }
			: { type: "response.completed", response: complete([message("assistant", "Recovered from stream error")]) };
		return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
	});
	const provider = new OpenAIResponsesProvider();
	const fixture = setup(t, (request) => provider.send(request), { stream: true, mid_turn_steering: false });
	assert.equal(await fixture.agent.runHeadless(), 0);
	writeFileSync(join(fixture.sessionDir, "transcript.json"), '{"items":[{"type":"function_call_output","call_id":"orphan","output":"x"}]}');
	const resumed = fixture.open();
	assert.equal(resumed.start(), true);
	assert.equal((await resumed.submit("Continue")).status, "replied");
	assert.equal(sseCalls, 3);
	assert.match(JSON.stringify(fixture.requests[2]), /the API rejected your edited transcript \(stream validation\)/);
	fetchMock.mock.restore();

	let tierCalls = 0;
	const retryFixture = setup(t, () => {
		tierCalls += 1;
		if (tierCalls === 2) {
			throw new StreamFailure("validation_error", '{"error":{"code":"validation_error","message":"Unsupported service tier"}}');
		}
		return complete([message("assistant", "Retried stream")]);
	}, { stream_max_retries: 2 });
	assert.equal(await retryFixture.agent.runHeadless(), 0);
	writeFileSync(join(retryFixture.sessionDir, "transcript.json"), JSON.stringify({ items: [message("user", "Edited but valid")] }));
	const resumedTier = retryFixture.open();
	assert.equal(resumedTier.start(), true);
	assert.equal((await resumedTier.submit("Run with edit")).status, "replied");
	assert.equal(tierCalls, 3);
	assert.match(readFileSync(join(retryFixture.sessionDir, "transcript.json"), "utf8"), /Edited but valid/);
});

test("HTTP 503 without Retry-After stops after request_max_retries without spending stream retries", async (t) => {
	let sends = 0;
	const fixture = setup(t, () => {
		sends += 1;
		throw new HTTPStatusError(503, '{"error":{"message":"busy"}}');
	}, { request_max_retries: 2, stream_max_retries: 3 });
	assert.equal(await fixture.agent.runHeadless(), 1);
	assert.equal(sends, 3);
});
