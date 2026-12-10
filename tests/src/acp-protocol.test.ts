import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, TurnStatus } from "@freehandts/core";
import {
	ACP_RESOURCE_BLOB_MAX_BYTES, AcpError, AcpTurnTranslator, JSONRPC_INVALID_PARAMS,
	parseJsonRpcMessage, encodeJsonRpcResult, encodeJsonRpcError, encodeJsonRpcNotification, encodeSessionUpdate,
	parseInitializeRequest, buildInitializeResponse,
	parseNewSessionParams, parseLoadSessionParams, parseResumeSessionParams, parseListSessionsParams,
	parseCloseSessionParams, parsePromptParams, parseCancelNotificationParams, parseCancelRequestParams,
	parseSetConfigOptionParams, parseAuthenticateParams,
	buildConfigOptions, buildNewSessionResponse, buildLoadSessionResponse, buildResumeSessionResponse,
	buildListSessionsResponse, buildCloseSessionResponse, buildSetConfigOptionResponse, buildPromptResponse,
	buildAvailableCommandsUpdate, buildUsageUpdate, convertAcpPromptBlocks, decodeUtf8ResourceBlob, classifyTool, parseBashExitCode,
	mapTurnStatusToStopReason, type AcpStopReason,
} from "../../packages/cli/dist/acp-protocol.js";

function invalidParams(fn: () => unknown): void {
	assert.throws(fn, (err: unknown) => err instanceof AcpError && err.code === JSONRPC_INVALID_PARAMS);
}

test("JSON-RPC codec distinguishes requests, silent notifications, responses, and envelope errors", () => {
	assert.deepEqual(parseJsonRpcMessage('{"jsonrpc":"2.0","id":0,"method":"initialize"}'),
		{ kind: "request", id: 0, method: "initialize", params: {} });
	assert.deepEqual(parseJsonRpcMessage('{"jsonrpc":"2.0","id":"","method":"foo","params":null}'),
		{ kind: "request", id: "", method: "foo", params: {} });
	assert.deepEqual(parseJsonRpcMessage('{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}}'),
		{ kind: "notification", method: "session/cancel", params: { sessionId: "s" } });
	assert.equal(parseJsonRpcMessage('{"jsonrpc":"2.0","method":"unknown","params":[]}').kind, "notification");
	assert.deepEqual(parseJsonRpcMessage('{"jsonrpc":"2.0","id":3,"result":null}'), { kind: "response", id: 3, result: null });
	assert.deepEqual(parseJsonRpcMessage('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"bad"}}'),
		{ kind: "response", id: null, error: { code: -32600, message: "bad" } });
	assert.deepEqual(parseJsonRpcMessage("{"), { kind: "error", id: null, code: -32700, message: "Parse error" });
	for (const raw of [null, [], 5, {}, { jsonrpc: "1.0", id: 1, method: "foo" }, { jsonrpc: "2.0", id: 1, method: 3 },
		...([null, false, [], {}, 1.5].map(id => ({ jsonrpc: "2.0", id, method: "foo" })))]) {
		const parsed = parseJsonRpcMessage(JSON.stringify(raw));
		assert.equal(parsed.kind, "error");
		assert.equal(parsed.code, -32600);
	}
	for (const params of ["bad", [], false, 5]) {
		const parsed = parseJsonRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "foo", params }));
		assert.deepEqual(parsed, { kind: "error", id: 2, code: -32602, message: "Invalid params" });
	}
	assert.equal(encodeJsonRpcResult(1, "a\nb"), '{"jsonrpc":"2.0","id":1,"result":"a\\nb"}');
	assert.deepEqual(JSON.parse(encodeJsonRpcError(null, -32600, "bad", { detail: "x" })),
		{ jsonrpc: "2.0", id: null, error: { code: -32600, message: "bad", data: { detail: "x" } } });
	assert.equal(encodeJsonRpcError(1, -32601, "unknown"), '{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"unknown"}}');
	assert.deepEqual(JSON.parse(encodeJsonRpcNotification("n", {})), { jsonrpc: "2.0", method: "n", params: {} });
	assert.deepEqual(JSON.parse(encodeSessionUpdate("s", { sessionUpdate: "usage_update", used: 1, size: 5 })),
		{ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 1, size: 5 } } });
});

test("initialize negotiates v1 and extracts only advertised capabilities", () => {
	const none = { terminalOutput: false, sessionCompaction: false, fsReadTextFile: false, fsWriteTextFile: false, terminal: false };
	assert.deepEqual(parseInitializeRequest({ protocolVersion: 1 }), { protocolVersion: 1, clientCapabilities: none });
	assert.deepEqual(parseInitializeRequest({ protocolVersion: 65535, info: { name: "v2" },
		clientCapabilities: { _meta: { terminal_output: true }, fs: { readTextFile: true, writeTextFile: true }, terminal: true, session: { compaction: {} } } }),
		{ protocolVersion: 1, clientCapabilities: { terminalOutput: true, sessionCompaction: true, fsReadTextFile: true, fsWriteTextFile: true, terminal: true } });
	for (const key of ["terminal_output", "terminal_output_delta"]) {
		assert.equal(parseInitializeRequest({ protocolVersion: 1, _meta: { [key]: true } }).clientCapabilities.terminalOutput, true);
		assert.equal(parseInitializeRequest({ protocolVersion: 1, clientCapabilities: { _meta: { [key]: true } } }).clientCapabilities.terminalOutput, true);
	}
	assert.equal(parseInitializeRequest({ protocolVersion: 1, clientCapabilities: { session: { compaction: true } } }).clientCapabilities.sessionCompaction, true);
	for (const protocolVersion of [undefined, null, "1", true, 1.5, 0, -1, Infinity, NaN]) {
		invalidParams(() => parseInitializeRequest({ protocolVersion }));
	}
	assert.deepEqual(JSON.parse(JSON.stringify(buildInitializeResponse({ version: "1.2.3", authMethods: [{ id: "login", name: "Login" }] }))), {
		protocolVersion: 1,
		agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true },
			mcpCapabilities: { http: true, sse: false }, sessionCapabilities: { list: {}, resume: {}, close: {} } },
		authMethods: [{ id: "login", name: "Login" }], agentInfo: { name: "freehandts", title: "FreeHandTS", version: "1.2.3" },
	});
	assert.deepEqual(buildInitializeResponse({ version: "1" }).authMethods, []);
});

test("session request parsers reject invalid required fields and preserve optional fields", () => {
	const base = { sessionId: "s", cwd: "/work", mcpServers: [] };
	assert.deepEqual(parseNewSessionParams({ ...base, configOptions: { model: "m" } }), { cwd: "/work", mcpServers: [], configOptions: { model: "m" } });
	assert.deepEqual(parseLoadSessionParams(base), base);
	assert.deepEqual(parseResumeSessionParams(base), base);
	assert.deepEqual(parseResumeSessionParams({ sessionId: "s", cwd: "/work" }), { sessionId: "s", cwd: "/work" });
	assert.deepEqual(parseListSessionsParams({ cwd: "/work", cursor: "page", archived: false }), { cwd: "/work", cursor: "page", archived: false });
	assert.deepEqual(parseListSessionsParams({ cwd: null, cursor: null }), {});
	assert.deepEqual(parseCloseSessionParams(base), { sessionId: "s" });
	assert.deepEqual(parsePromptParams({ ...base, prompt: [{ type: "text", text: "hi" }] }), { sessionId: "s", prompt: [{ type: "text", text: "hi" }] });
	assert.deepEqual(parseCancelNotificationParams(base), { sessionId: "s" });
	assert.equal(parseCancelNotificationParams({ sessionId: "" }), null);
	assert.deepEqual(parseCancelRequestParams({ requestId: 0 }), { requestId: 0 });
	assert.deepEqual(parseCancelRequestParams({ requestId: "r" }), { requestId: "r" });
	assert.equal(parseCancelRequestParams({ requestId: null }), null);
	assert.deepEqual(parseSetConfigOptionParams({ ...base, configId: "model", value: "m" }), { sessionId: "s", configId: "model", value: "m" });
	assert.deepEqual(parseSetConfigOptionParams({ ...base, configId: "flag", type: "boolean", value: false }), { sessionId: "s", configId: "flag", value: false });
	assert.deepEqual(parseAuthenticateParams({ methodId: "login" }), { methodId: "login" });
	for (const parser of [parseNewSessionParams, parseLoadSessionParams, parseResumeSessionParams, parseCloseSessionParams,
		parsePromptParams, parseSetConfigOptionParams, parseAuthenticateParams]) invalidParams(() => parser({}));
	invalidParams(() => parseNewSessionParams({ cwd: "/work" }));
	invalidParams(() => parseNewSessionParams({ cwd: "", mcpServers: [] }));
	invalidParams(() => parseLoadSessionParams({ ...base, mcpServers: [1] }));
	invalidParams(() => parseResumeSessionParams({ ...base, mcpServers: {} }));
	invalidParams(() => parsePromptParams({ ...base, prompt: [null] }));
	invalidParams(() => parseListSessionsParams({ archived: "true" }));
	invalidParams(() => parseSetConfigOptionParams({ ...base, configId: "flag", value: false }));
});

test("response builders expose exact v1 wire shapes and preserve custom selections", () => {
	const config = buildConfigOptions({ currentModel: "custom", models: [{ id: "m", name: "Model", description: "desc" }], currentEffort: "max" });
	assert.deepEqual(config, [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: "custom",
			options: [{ value: "m", name: "Model", description: "desc" }, { value: "custom", name: "custom" }] },
		{ id: "thought_level", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: "max",
			options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" },
				{ value: "xhigh", name: "Extra High" }, { value: "max", name: "max" }] },
	]);
	assert.deepEqual(buildNewSessionResponse("s", config), { sessionId: "s", configOptions: config });
	assert.deepEqual(buildNewSessionResponse("s"), { sessionId: "s" });
	assert.deepEqual(buildLoadSessionResponse(config), { configOptions: config });
	assert.deepEqual(buildResumeSessionResponse(config), { configOptions: config });
	assert.deepEqual(buildResumeSessionResponse(), {});
	assert.deepEqual(buildListSessionsResponse([{ sessionId: "s", cwd: "/work", title: "Test", updatedAt: "2026-12-05T00:00:00Z" }], "next"),
		{ sessions: [{ sessionId: "s", cwd: "/work", title: "Test", updatedAt: "2026-12-05T00:00:00Z" }], nextCursor: "next" });
	assert.deepEqual(buildListSessionsResponse([{ sessionId: "s", cwd: "/work", title: null }], null),
		{ sessions: [{ sessionId: "s", cwd: "/work" }], nextCursor: null });
	assert.deepEqual(buildCloseSessionResponse(), {});
	assert.deepEqual(buildSetConfigOptionResponse(config), { configOptions: config });
	assert.deepEqual(buildPromptResponse("end_turn"), { stopReason: "end_turn" });
	assert.deepEqual(buildPromptResponse("cancelled", { totalTokens: 7, inputTokens: 5, outputTokens: 2 }),
		{ stopReason: "cancelled", usage: { totalTokens: 7, inputTokens: 5, outputTokens: 2 } });
	assert.deepEqual(buildAvailableCommandsUpdate([{ name: "review", description: "Review", hint: "file" }, { name: "help", description: "Help" }]),
		{ sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review", input: { hint: "file" } }, { name: "help", description: "Help" }] });
	assert.deepEqual(buildUsageUpdate(-1, 12.5, { amount: 0.1, currency: "USD" }),
		{ sessionUpdate: "usage_update", used: 0, size: 13, cost: { amount: 0.1, currency: "USD" } });
});

test("prompt conversion preserves text, separates references, fences embedded text, and extracts images", () => {
	const link = { type: "resource_link", uri: "file:///work/src/a%20b.ts" };
	for (const text of ["check", "check "]) {
		assert.equal(convertAcpPromptBlocks([{ type: "text", text }, link], "/work").text, "check @src/a b.ts");
	}
	assert.equal(convertAcpPromptBlocks([link, { type: "text", text: " please" }], "/work").text, "@src/a b.ts please");
	assert.equal(convertAcpPromptBlocks([link, { type: "text", text: "please" }], "/work").text, "@src/a b.ts please");
	assert.equal(convertAcpPromptBlocks([{ type: "text", text: "a\n" }, { type: "text", text: " b" }]).text, "a\n b");
	assert.equal(convertAcpPromptBlocks([{ type: "resource_link", uri: "file:///workspace/outside.ts" }], "/work").text, "@/workspace/outside.ts");
	assert.equal(convertAcpPromptBlocks([{ type: "resource_link", name: "file" }, { type: "resource_link", uri: "https://example.invalid/file" }]).text, "@file @https://example.invalid/file");
	const result = convertAcpPromptBlocks([
		{ type: "resource", resource: { uri: 'file:///work/a%22b.md', text: 'line\n```\ncode\n```' } },
		{ type: "resource", resource: { uri: "file:///work/p.png", mimeType: "image/png", blob: "AAAA" } },
		{ type: "image", mimeType: "image/jpeg", data: "BBBB" },
		{ type: "image", mimeType: "image/png", data: "data:image/png;base64,CCCC" },
		{ type: "resource", resource: { uri: "file:///work/a.bin", mimeType: "application/octet-stream", blob: "NOT_INCLUDED" } },
		{ type: "audio", data: "DDDD", mimeType: "audio/wav" }, { type: "future" },
	], "/work");
	assert.ok(result.text.includes('<file path="a&quot;b.md">\n````\nline\n```\ncode\n```\n````\n</file>'));
	assert.ok(result.text.includes('path="a.bin"'));
	assert.ok(!result.text.includes("NOT_INCLUDED"));
	assert.deepEqual(result.images, ["data:image/png;base64,AAAA", "data:image/jpeg;base64,BBBB", "data:image/png;base64,CCCC"]
		.map(image_url => ({ type: "input_image", image_url, detail: "auto" })));
	assert.deepEqual(result.unsupportedBlocks, ["audio", "future"]);
});

test("resource.blob decodes bounded valid UTF-8 and retains binary/invalid omission", () => {
	const utf8Source = "const greeting = '你好 🌍';\n```\nfenced\n```\n";
	const validBlob = Buffer.from(utf8Source, "utf8").toString("base64");
	const invalidUtf8Blob = Buffer.from([0xff, 0xfe, 0x80]).toString("base64");
	const nulBinaryBlob = Buffer.from([0x61, 0x00, 0x62]).toString("base64");
	const oversizedBlob = Buffer.alloc(ACP_RESOURCE_BLOB_MAX_BYTES + 1, 0x61).toString("base64");

	assert.equal(decodeUtf8ResourceBlob(validBlob, "text/plain"), utf8Source);
	assert.equal(decodeUtf8ResourceBlob(validBlob, "application/octet-stream"), utf8Source);
	assert.equal(decodeUtf8ResourceBlob(validBlob, "application/pdf"), null);
	assert.equal(decodeUtf8ResourceBlob(invalidUtf8Blob, "text/plain"), null);
	assert.equal(decodeUtf8ResourceBlob(nulBinaryBlob, "text/plain"), null);
	assert.equal(decodeUtf8ResourceBlob("NOT_VALID_BASE64", "text/plain"), null);
	assert.equal(decodeUtf8ResourceBlob(oversizedBlob, "text/plain"), null);

	const converted = convertAcpPromptBlocks([
		{ type: "resource", resource: { uri: "file:///work/hello.ts", mimeType: "text/plain", blob: validBlob } },
		{ type: "resource", resource: { uri: "file:///work/bad-utf8.bin", mimeType: "application/octet-stream", blob: invalidUtf8Blob } },
		{ type: "resource", resource: { uri: "file:///work/nul.bin", mimeType: "text/plain", blob: nulBinaryBlob } },
		{ type: "resource", resource: { uri: "file:///work/huge.txt", mimeType: "text/plain", blob: oversizedBlob } },
	], "/work");
	assert.ok(converted.text.includes(`<file path="hello.ts">\n\`\`\`\`\n${utf8Source}\n\`\`\`\`\n</file>`));
	assert.ok(converted.text.includes('<file path="bad-utf8.bin" mimeType="application/octet-stream" encoding="base64"/> (binary resource omitted)'));
	assert.ok(converted.text.includes('<file path="nul.bin" mimeType="text/plain" encoding="base64"/> (binary resource omitted)'));
	assert.ok(converted.text.includes('<file path="huge.txt" mimeType="text/plain" encoding="base64"/> (binary resource omitted)'));
});

test("translator streams standard running bash output for non-extension clients without terminal metadata", () => {
	const standard = new AcpTurnTranslator({ terminalOutput: false, sessionCompaction: false, cwd: "/work" });
	assert.equal(standard.translate({ ...bashStart, callId: "s1" })[0]?.toolCallId, "s1");
	assert.equal(standard.appendToolOutput("s1", "$ echo hi\n"), null);
	const first = standard.appendToolOutput("s1", "hello ");
	assert.deepEqual(first, {
		sessionUpdate: "tool_call_update",
		toolCallId: "s1",
		status: "in_progress",
		content: [{ type: "content", content: { type: "text", text: "hello " } }],
	});
	assert.equal("_meta" in first, false);
	const second = standard.appendToolOutput("s1", "world\n");
	assert.deepEqual(second, {
		sessionUpdate: "tool_call_update",
		toolCallId: "s1",
		status: "in_progress",
		content: [{ type: "content", content: { type: "text", text: "hello world\n" } }],
	});
	assert.equal(standard.appendTerminalOutput("s1", "ignored"), null);
	assert.equal(standard.translate({ ...bashEnd, callId: "s1" })[0]?.status, "completed");
});

test("bash exit parsing uses the actual runtime marker and keeps prior output", () => {
	assert.deepEqual(parseBashExitCode("hello\n[exit 0, 0.1s]"), { exitCode: 0, signal: null, output: "hello" });
	assert.deepEqual(parseBashExitCode("err\n[exit 2, 1.0s]"), { exitCode: 2, signal: null, output: "err" });
	assert.deepEqual(parseBashExitCode("[exit -9]"), { exitCode: -9, signal: null, output: "" });
	assert.deepEqual(parseBashExitCode("partial\n[killed after 120s timeout]"), { exitCode: null, signal: "SIGKILL", output: "partial" });
	assert.deepEqual(parseBashExitCode("partial\n[timed out after 1s]"), { exitCode: null, signal: "SIGKILL", output: "partial" });
	assert.deepEqual(parseBashExitCode("log [exit 4] not a marker"), { exitCode: null, signal: null, output: "log [exit 4] not a marker" });
	assert.deepEqual(classifyTool("view_image", { path: "/image.png" }), { kind: "read", title: "View image: /image.png", locations: [{ path: "/image.png" }] });
	assert.equal(classifyTool("bash", { command: "x".repeat(100) }).title.length, 80);
	assert.equal(classifyTool("finish", {}).kind, "other");
});

const bashStart = { type: "tool_start", name: "bash", args: { command: "echo hi" }, outputPath: null } as const;
const bashEnd = { type: "tool_end", name: "bash", args: bashStart.args, result: "hello world\n[exit 0, 0.1s]" } as const;

test("translator sends terminal updates with explicit IDs, deduplicates chunks, and handles nonzero exits", () => {
	const translator = new AcpTurnTranslator({ terminalOutput: true, sessionCompaction: false, cwd: "/work" });
	assert.deepEqual(translator.translate({ type: "text_delta", delta: "hi" }), [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }]);
	assert.deepEqual(translator.translate({ type: "reasoning_delta", delta: "why" }), [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "why" } }]);
	assert.deepEqual(translator.translate({ type: "text_delta", delta: "" }), []);
	assert.deepEqual(translator.translate({ ...bashStart, callId: "a" }), [{
		sessionUpdate: "tool_call", toolCallId: "a", title: "echo hi", kind: "execute", status: "in_progress", rawInput: bashStart.args,
		content: [{ type: "terminal", terminalId: "a" }], _meta: { terminal_info: { terminal_id: "a", cwd: "/work" } },
	}]);
	assert.equal(translator.appendTerminalOutput("missing", "x"), null);
	assert.equal(translator.appendTerminalOutput("a", ""), null);
	assert.deepEqual(translator.appendTerminalOutput("a", "hello "), { sessionUpdate: "tool_call_update", toolCallId: "a", status: "in_progress",
		_meta: { terminal_output: { terminal_id: "a", data: "hello " } } });
	assert.deepEqual(translator.translate({ ...bashEnd, callId: "a" }), [{
		sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: { output: bashEnd.result, exitCode: 0 },
		content: [{ type: "terminal", terminalId: "a" }], _meta: { terminal_info: { terminal_id: "a", cwd: "/work" },
			terminal_output: { terminal_id: "a", data: "world" }, terminal_exit: { terminal_id: "a", exit_code: 0, signal: null } },
	}]);
	translator.translate({ ...bashStart, callId: "b" });
	translator.appendTerminalOutput("b", "hello world\n");
	const full = translator.translate({ ...bashEnd, callId: "b" })[0];
	assert.deepEqual(full?._meta, { terminal_info: { terminal_id: "b", cwd: "/work" }, terminal_output: { terminal_id: "b", data: "" },
		terminal_exit: { terminal_id: "b", exit_code: 0, signal: null } });
	translator.translate({ ...bashStart, callId: "c" });
	const failed = translator.translate({ ...bashEnd, callId: "c", result: "oops\n[exit 3, 0.1s]" })[0];
	assert.equal(failed?.status, "failed");
	assert.deepEqual(failed?._meta, { terminal_info: { terminal_id: "c", cwd: "/work" }, terminal_output: { terminal_id: "c", data: "oops" },
		terminal_exit: { terminal_id: "c", exit_code: 3, signal: null } });
	translator.translate({ ...bashStart, callId: "d" });
	translator.appendTerminalOutput("d", "$ echo hi\nhello ");
	const header = translator.translate({ ...bashEnd, callId: "d" })[0];
	assert.deepEqual(header?._meta, { terminal_info: { terminal_id: "d", cwd: "/work" }, terminal_output: { terminal_id: "d", data: "world" },
		terminal_exit: { terminal_id: "d", exit_code: 0, signal: null } });
	translator.translate({ ...bashStart, callId: "e" });
	assert.equal(translator.translate({ ...bashEnd, callId: "e", result: "error: printed but handled\n[exit 0, 0.1s]" })[0]?.status, "completed");
	translator.translate({ ...bashStart, callId: "f" });
	assert.equal(translator.translate({ ...bashEnd, callId: "f", result: "hi\n[killed after 120s timeout]" })[0]?.status, "failed");
	assert.equal(translator.openToolCount(), 0);
});

test("fallback IDs match FIFO tool ends, content clients never receive terminals, and cleanup drains state", () => {
	const plain = new AcpTurnTranslator({ terminalOutput: false, sessionCompaction: false });
	assert.equal(plain.translate(bashStart)[0]?.toolCallId, "call_1");
	assert.equal(plain.translate(bashStart)[0]?.toolCallId, "call_2");
	assert.equal(plain.appendTerminalOutput("call_1", "test"), null);
	assert.deepEqual(plain.translate(bashEnd), [{ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed",
		rawOutput: { output: bashEnd.result }, content: [{ type: "content", content: { type: "text", text: bashEnd.result } }] }]);
	assert.equal(plain.translate(bashEnd)[0]?.toolCallId, "call_2");
	plain.translate({ type: "tool_start", name: "view_image", args: {}, outputPath: null, callId: "img" });
	assert.equal(plain.translate({ type: "tool_end", name: "view_image", args: {}, callId: "img", result: "[error: missing image]" })[0]?.status, "failed");
	assert.equal(plain.openToolCount(), 0);
	const terminal = new AcpTurnTranslator({ terminalOutput: true, sessionCompaction: false });
	terminal.translate(bashStart);
	terminal.translate({ type: "tool_start", name: "view_image", args: { path: "/a.png" }, outputPath: null, callId: "image" });
	assert.equal(terminal.appendTerminalOutput("image", "unexpected"), null);
	assert.deepEqual(terminal.closeOpenTools("failed", "cancelled"), [
		{ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "failed", rawOutput: { output: "cancelled" },
			content: [{ type: "terminal", terminalId: "call_1" }], _meta: { terminal_info: { terminal_id: "call_1" },
				terminal_exit: { terminal_id: "call_1", exit_code: null, signal: "SIGTERM" } } },
		{ sessionUpdate: "tool_call_update", toolCallId: "image", status: "failed", rawOutput: { output: "cancelled" },
			content: [{ type: "content", content: { type: "text", text: "cancelled" } }] },
	]);
	assert.equal(terminal.openToolCount(), 0);
	assert.deepEqual(terminal.closeOpenTools(), []);
});

test("compaction is capability gated and each lifecycle shares an ID", () => {
	const start = { type: "compaction_start", tokensBefore: 100, reason: "threshold" } as const;
	const end = { type: "compaction", tokensBefore: 100, estimatedTokensAfter: 50, oldItems: 10, newItems: 5, archive: "a", reason: "threshold" } as const;
	const failure = { type: "compaction_failed", error: "failed" } as const;
	const off = new AcpTurnTranslator({ terminalOutput: false, sessionCompaction: false });
	for (const ev of [start, end, failure]) assert.deepEqual(off.translate(ev), []);
	const on = new AcpTurnTranslator({ terminalOutput: false, sessionCompaction: true });
	const first = on.translate(start)[0];
	assert.deepEqual(first, { sessionUpdate: "compaction_update", compactionId: "compaction_1", status: "in_progress" });
	assert.deepEqual(on.translate(end), [{ sessionUpdate: "compaction_update", compactionId: "compaction_1", status: "completed",
		summary: [{ type: "text", text: "Compacted context from 100 to approximately 50 tokens." }] }]);
	on.translate(start);
	assert.deepEqual(on.translate(failure), [{ sessionUpdate: "compaction_update", compactionId: "compaction_2", status: "failed", error: "failed" }]);
});

test("stop reasons map exhaustively; cancellation overrides every status", () => {
	const reasons: Record<TurnStatus, AcpStopReason> = {
		done: "end_turn", replied: "end_turn", stopped_max_cost: "end_turn", stopped_usage_limit: "end_turn",
		error: "end_turn", stopped_max_turns: "max_turn_requests", context_full: "max_tokens", stopped_refusal: "refusal",
	};
	const statuses: TurnStatus[] = ["done", "replied", "stopped_max_cost", "stopped_usage_limit", "error", "stopped_max_turns", "context_full", "stopped_refusal"];
	for (const status of statuses) {
		assert.equal(mapTurnStatusToStopReason(status), reasons[status]);
		assert.equal(mapTurnStatusToStopReason(status, true), "cancelled");
	}
});

test("10,000 stream and tool events translate under 150 ms with no retained tools", (t) => {
	const translator = new AcpTurnTranslator({ terminalOutput: true, sessionCompaction: true });
	const start = performance.now();
	let frames: JsonObject[] = [];
	for (let i = 0; i < 2500; i++) {
		translator.translate({ type: "text_delta", delta: "text" });
		translator.translate({ type: "reasoning_delta", delta: "thought" });
		translator.translate(bashStart);
		frames = translator.translate(bashEnd);
	}
	translator.closeOpenTools();
	const elapsed = performance.now() - start;
	t.diagnostic(`10,000 events: ${elapsed.toFixed(2)} ms; open tools: ${translator.openToolCount()}`);
	assert.equal(frames.length, 1);
	assert.equal(translator.openToolCount(), 0);
	assert.ok(elapsed < 150, `translation took ${elapsed} ms`);
});
