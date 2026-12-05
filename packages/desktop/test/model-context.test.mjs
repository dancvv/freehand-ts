import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FreehandSession } from "@freehandts/sdk";
import { MAX_FILE_ATTACHMENTS, TEXT_FILE_MAX_BYTES } from "../dist/composer-files-format.js";
import { maxImageBytes, maxImages } from "../dist/composer-types.js";
import { MAX_SINGLE_ITEM_BYTES, pythonRound, readModelContext, summarizeContextItems } from "../dist/model-context.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function tempDir(t) {
	const root = mkdtempSync(join(tmpdir(), "freehand-context-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function withHome(t, root, extraConfig = {}) {
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify({ sandbox: "host", context_window: 500_000, ...extraConfig }));
	const previous = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previous;
	});
	return home;
}

function fingerprint(files) {
	return files.map((file) => {
		const raw = readFileSync(file);
		const st = statSync(file);
		return {
			file,
			sha256: createHash("sha256").update(raw).digest("hex"),
			mtimeMs: st.mtimeMs,
		};
	});
}

test("official three protocols match verbatim Python bbf24ccf control.py output (CJK/astral, half-even ties, images, hidden thinking)", () => {
	const longAstral = "中".repeat(158) + "😀🚀✨";
	const officialFixture = [
		{ role: "user", content: [{ type: "input_text", text: longAstral }] },
		{
			role: "user",
			content: [
				{ type: "input_text", text: "Look at photo" },
				{ type: "input_image", image_url: `data:image/png;base64,${TINY_PNG_BASE64}` },
			],
		},
		{ type: "reasoning", summary: [{ type: "summary_text", text: "Summary ok" }], encrypted_content: "ENCRYPTED_SECRET" },
		{ type: "function_call", name: "bash", call_id: "c1", arguments: '{"command": "echo 你好😀"}' },
		{ type: "function_call_output", call_id: "c1", output: "你好😀\n" },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
		{ role: "developer", content: [{ type: "input_text", text: "[harness] turn 1 | context 500 / 500,000 tokens" }] },
		{ role: "user", content: "[harness] loaded your edited transcript.json (7 -> 6 items)." },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "RAW_ANTHROPIC_THOUGHT" },
				{ type: "redacted_thinking", data: "REDACTED_SECRET" },
			],
		},
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "RAW_ANTHROPIC_THOUGHT" },
				{ type: "text", text: "Claude answer" },
			],
		},
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "RAW_ANTHROPIC_THOUGHT" },
				{ type: "tool_use", id: "tu1", name: "bash", input: { command: "uname -s" } },
			],
		},
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "Darwin" }] },
		{
			role: "user",
			content: [
				{ type: "text", text: "Anthropic img" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
			],
		},
		{
			role: "user",
			content: [
				{ type: "text", text: "Chat img" },
				{ type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` } },
			],
		},
		{
			role: "assistant",
			content: "",
			tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: '{"command":"pwd"}' } }],
		},
		{ role: "tool", tool_call_id: "tc1", content: "/worktree" },
	];

	// Exact ground-truth captured from official FreeHand bbf24ccf src/freehand/control.py in Python 3.
	const expectedBase = [
		{ kind: "user", chars: 226, preview: "中".repeat(158) + "😀🚀", images: 0, tokens500: 48, tokens0: 56 },
		{ kind: "user", chars: 238, preview: "Look at photo", images: 1, tokens500: 51, tokens0: 60 },
		{ kind: "reasoning", chars: 123, preview: "Summary ok", images: 0, tokens500: 26, tokens0: 31 },
		{ kind: "call", chars: 102, preview: "echo 你好😀", images: 0, tokens500: 22, tokens0: 26 },
		{ kind: "result", chars: 68, preview: "你好😀", images: 0, tokens500: 15, tokens0: 17 },
		{ kind: "assistant", chars: 95, preview: "Done.", images: 0, tokens500: 20, tokens0: 24 },
		{ kind: "note", chars: 117, preview: "[harness] turn 1 | context 500 / 500,000 tokens", images: 0, tokens500: 25, tokens0: 29 },
		{ kind: "note", chars: 91, preview: "[harness] loaded your edited transcript.json (7 -> 6 items).", images: 0, tokens500: 20, tokens0: 23 },
		{ kind: "reasoning", chars: 151, preview: "", images: 0, tokens500: 32, tokens0: 38 },
		{ kind: "assistant", chars: 136, preview: "Claude answer", images: 0, tokens500: 29, tokens0: 34 },
		{ kind: "call", chars: 178, preview: "uname -s", images: 0, tokens500: 38, tokens0: 44 },
		{ kind: "result", chars: 97, preview: "Darwin", images: 0, tokens500: 21, tokens0: 24 },
		{ kind: "user", chars: 256, preview: "Anthropic img", images: 1, tokens500: 55, tokens0: 64 },
		{ kind: "user", chars: 234, preview: "Chat img", images: 0, tokens500: 50, tokens0: 58 },
		{ kind: "call", chars: 155, preview: '{"command":"pwd"}', images: 0, tokens500: 33, tokens0: 39 },
		{ kind: "result", chars: 63, preview: "/worktree", images: 0, tokens500: 14, tokens0: 16 },
	];

	const with500 = summarizeContextItems(officialFixture, 500, "openai-responses");
	const with0 = summarizeContextItems(officialFixture, 0, "anthropic");

	assert.deepEqual(
		with500.map(({ kind, chars, preview, images, tokens }) => ({ kind, chars, preview, images, tokens })),
		expectedBase.map(({ kind, chars, preview, images, tokens500 }) => ({ kind, chars, preview, images, tokens: tokens500 })),
	);
	assert.deepEqual(
		with0.map(({ kind, chars, preview, images, tokens }) => ({ kind, chars, preview, images, tokens })),
		expectedBase.map(({ kind, chars, preview, images, tokens0 }) => ({ kind, chars, preview, images, tokens: tokens0 })),
	);

	// Privacy boundaries: no raw thinking, redacted_thinking, encrypted_content, or image base64 in summaries.
	const serialized = JSON.stringify(with500);
	for (const forbidden of [TINY_PNG_BASE64, "ENCRYPTED_SECRET", "RAW_ANTHROPIC_THOUGHT", "REDACTED_SECRET"]) {
		assert.equal(serialized.includes(forbidden), false, `must not expose ${forbidden}`);
	}

	// Exact half-even tie fixtures from Python 3 round().
	const equalPair = [
		{ role: "user", content: "a" },
		{ role: "user", content: "b" },
	];
	assert.deepEqual(summarizeContextItems(equalPair, 1).map((r) => r.tokens), [0, 0]);
	assert.deepEqual(summarizeContextItems(equalPair, 3).map((r) => r.tokens), [2, 2]);
	assert.deepEqual(summarizeContextItems(equalPair, 5).map((r) => r.tokens), [2, 2]);
	assert.deepEqual(summarizeContextItems(equalPair, 7).map((r) => r.tokens), [4, 4]);
	assert.equal(pythonRound(0.5), 0);
	assert.equal(pythonRound(1.5), 2);
	assert.equal(pythonRound(2.5), 2);
	assert.equal(pythonRound(8.5), 8);
	assert.equal(pythonRound(9.5), 10);
});

test("Gemini native contents are handled only in the explicit Gemini extension while keeping hidden thoughts and media out of previews", () => {
	const hiddenThought = "GEMINI_HIDDEN_THOUGHT_TEXT";
	const signature = "GEMINI_THOUGHT_SIGNATURE_OPAQUE";
	const geminiItems = [
		{
			role: "user",
			parts: [
				{ text: "Inspect Gemini image 😀" },
				{ inlineData: { mimeType: "image/png", data: TINY_PNG_BASE64 } },
			],
		},
		{
			role: "model",
			parts: [{ thought: true, text: hiddenThought, thoughtSignature: signature }],
		},
		{
			role: "model",
			parts: [
				{ thought: true, text: hiddenThought },
				{ functionCall: { id: "bash:1", name: "bash", args: { command: "echo hi" } } },
			],
		},
		{
			role: "user",
			parts: [{ functionResponse: { id: "bash:1", name: "bash", response: { output: "hi\n" } } }],
		},
		{
			role: "model",
			parts: [{ thought: true, text: hiddenThought }, { text: "Gemini final reply." }],
		},
	];

	const rows = summarizeContextItems(geminiItems, 200, "gemini");
	assert.deepEqual(
		rows.map((r) => [r.kind, r.role, r.images, r.preview]),
		[
			["user", "user", 1, "Inspect Gemini image 😀"],
			["reasoning", "model", 0, ""],
			["call", "functionCall", 0, "echo hi"],
			["result", "functionResponse", 0, "hi"],
			["assistant", "model", 0, "Gemini final reply."],
		],
	);
	const dumped = JSON.stringify(rows);
	assert.equal(dumped.includes(TINY_PNG_BASE64), false);
	assert.equal(dumped.includes(hiddenThought), false);
	assert.equal(dumped.includes(signature), false);
});

test("DesktopWorkspace.modelContext reads disk read-only without constructing FreehandSession, handles manual disk edits, and enforces security negatives", async (t) => {
	const root = tempDir(t);
	const home = withHome(t, root);
	const project = join(root, "project");
	mkdirSync(project);
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"));
	workspace.setProject(project);
	const sessionA = workspace.newSession().session.meter.sessionId;
	const sessionB = workspace.newSession().session.meter.sessionId;
	workspace.openSession(sessionA);

	const sessionDir = join(home, "sessions", sessionA);
	const transcriptPath = join(sessionDir, "transcript.json");
	const configPath = join(sessionDir, "config.json");
	const sessionJsonPath = join(sessionDir, "session.json");
	const metaPath = join(sessionDir, ".state", "meta.json");

	// Guard: viewing model context must NEVER construct an executable FreehandSession.
	t.mock.method(FreehandSession, "open", () => {
		throw new Error("FreehandSession.open must not be called when viewing context");
	});

	// 1. Missing transcript.json -> empty
	const emptyMissing = await workspace.modelContext(sessionA);
	assert.equal(emptyMissing.state, "empty");
	assert.deepEqual(emptyMissing.items, []);
	assert.equal(emptyMissing.window, 500_000);
	assert.equal(emptyMissing.path, transcriptPath);
	assert.equal(existsSync(join(sessionDir, ".state", "session.lock")), false);

	// 2. Empty items array -> empty
	writeFileSync(transcriptPath, JSON.stringify({ items: [] }));
	const emptyItems = await workspace.modelContext(sessionA);
	assert.equal(emptyItems.state, "empty");
	assert.deepEqual(emptyItems.items, []);

	// 3. Valid transcript + meta -> ready, read-only (hash + mtime unchanged)
	mkdirSync(join(sessionDir, ".state"), { recursive: true });
	writeFileSync(metaPath, JSON.stringify({ last_context_tokens: 77, transcript_edits: 1 }));
	writeFileSync(transcriptPath, JSON.stringify({
		items: [
			{ role: "user", content: [{ type: "input_text", text: "Hello model" }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello human" }] },
			{ role: "developer", content: [{ type: "input_text", text: "[harness] turn 1 | context 77 / 500,000 tokens" }] },
		],
	}));
	const beforeValid = fingerprint([transcriptPath, configPath, sessionJsonPath, metaPath]);
	const ready = await workspace.modelContext(sessionA);
	assert.deepEqual(fingerprint([transcriptPath, configPath, sessionJsonPath, metaPath]), beforeValid);
	assert.equal(existsSync(join(sessionDir, ".state", "session.lock")), false);
	assert.equal(ready.state, "ready");
	assert.equal(ready.tokens, 77);
	assert.equal(ready.window, 500_000);
	assert.equal(ready.transcriptEdits, 1);
	assert.deepEqual(ready.items.map((item) => item.kind), ["user", "assistant", "note"]);

	// 4. Manual disk edit while idle is immediately reflected without mutating disk or meta
	writeFileSync(transcriptPath, JSON.stringify({
		items: [
			{ role: "user", content: [{ type: "input_text", text: "Trimmed manual edit" }] },
		],
	}));
	const beforeEdited = fingerprint([transcriptPath, metaPath]);
	const editedView = await workspace.modelContext(sessionA);
	assert.deepEqual(fingerprint([transcriptPath, metaPath]), beforeEdited);
	assert.equal(editedView.state, "ready");
	assert.equal(editedView.items.length, 1);
	assert.equal(editedView.items[0].preview, "Trimmed manual edit");
	assert.equal(editedView.items[0].tokens, 77);

	// 5. Malformed JSON -> invalid, file untouched
	writeFileSync(transcriptPath, "{not valid json");
	const beforeInvalid = fingerprint([transcriptPath]);
	const invalidJson = await workspace.modelContext(sessionA);
	assert.equal(invalidJson.state, "invalid");
	assert.deepEqual(invalidJson.items, []);
	assert.match(invalidJson.message, /invalid JSON/i);
	assert.deepEqual(fingerprint([transcriptPath]), beforeInvalid);

	// 6. Invalid schema -> invalid
	writeFileSync(transcriptPath, JSON.stringify({ items: ["not-an-object"] }));
	const invalidShape = await workspace.modelContext(sessionA);
	assert.equal(invalidShape.state, "invalid");
	assert.match(invalidShape.message, /valid native items list/i);

	// 7. Unreadable file (chmod 000) -> unreadable
	writeFileSync(transcriptPath, JSON.stringify({ items: [{ role: "user", content: "hi" }] }));
	chmodSync(transcriptPath, 0o000);
	try {
		if (process.getuid?.() !== 0) {
			const unreadable = await workspace.modelContext(sessionA);
			assert.equal(unreadable.state, "unreadable");
			assert.deepEqual(unreadable.items, []);
			assert.match(unreadable.message, /permission denied|could not be read/i);
		}
	} finally {
		chmodSync(transcriptPath, 0o600);
	}

	// 8. Scoped IPC / session identity negatives
	await assert.rejects(() => workspace.modelContext(sessionB), /selected session changed/i);
	await assert.rejects(() => workspace.modelContext("../outside"), /Invalid session ID/i);
	await assert.rejects(() => workspace.modelContext(123), /Invalid session ID/i);

	// 9. Switching sessions while modelContext is in-flight rejects stale session
	const inflight = workspace.modelContext(sessionA);
	workspace.openSession(sessionB);
	await assert.rejects(() => inflight, /selected session changed/i);

	// 10. Symlink transcript.json is rejected even after session is selected
	workspace.openSession(sessionA);
	const outside = join(root, "outside.json");
	writeFileSync(outside, JSON.stringify({ items: [{ role: "user", content: "outside" }] }));
	rmSync(transcriptPath);
	symlinkSync(outside, transcriptPath, "file");
	await assert.rejects(() => workspace.modelContext(sessionA), /unsafe file path/i);
	const directSymlink = await readModelContext({ sessionId: sessionA, directory: sessionDir });
	assert.equal(directSymlink.state, "unreadable");
});

test("bounded streaming reader summarizes >25 MiB multi-image histories and catches streaming syntax errors", async (t) => {
	const root = tempDir(t);
	const home = withHome(t, root);
	const project = join(root, "project");
	mkdirSync(project);
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"));
	workspace.setProject(project);
	const sessionId = workspace.newSession().session.meter.sessionId;
	const sessionDir = join(home, "sessions", sessionId);
	const transcriptPath = join(sessionDir, "transcript.json");
	mkdirSync(join(sessionDir, ".state"), { recursive: true });
	writeFileSync(join(sessionDir, ".state", "meta.json"), JSON.stringify({ last_context_tokens: 32_000 }));

	// Build a genuine >30 MiB transcript (16 image items x ~2 MiB base64 payload + 1 astral text item).
	const bigPayload = "A".repeat(2 * 1024 * 1024);
	const largeItems = Array.from({ length: 16 }, (_, idx) => ({
		role: "user",
		content: [
			{ type: "input_text", text: `Frame ${idx} 中文😀` },
			{ type: "input_image", image_url: `data:image/png;base64,${bigPayload}` },
		],
	}));
	largeItems.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "All 16 frames reviewed." }] });
	writeFileSync(transcriptPath, JSON.stringify({ items: largeItems }));
	assert.ok(statSync(transcriptPath).size > 30 * 1024 * 1024, "fixture must exceed 30 MiB");

	const large = await workspace.modelContext(sessionId);
	assert.equal(large.state, "ready");
	assert.equal(large.items.length, 17);
	assert.equal(large.items[0].images, 1);
	assert.equal(large.items[0].preview, "Frame 0 中文😀");
	assert.equal(large.items[15].images, 1);
	assert.equal(large.items[16].kind, "assistant");
	assert.equal(large.items[16].preview, "All 16 frames reviewed.");
	assert.equal(JSON.stringify(large).includes("AAAAAAAAAAAA"), false);

	// Exercise streaming parser on small tricky inputs via streamThresholdBytes: 0
	const trickyPath = transcriptPath;
	// Bare array + sibling escapes + CJK/astral
	writeFileSync(trickyPath, JSON.stringify([
		{ role: "user", content: 'quote " and brace } and backslash \\ 你好😀' },
	]));
	const bare = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 0 });
	assert.equal(bare.state, "ready");
	assert.equal(bare.items[0].preview, 'quote " and brace } and backslash \\ 你好😀');

	// Object with sibling keys before and after "items"
	writeFileSync(trickyPath, JSON.stringify({
		version: 1,
		meta: { nested: [true, false, null, -3.5e2] },
		items: [{ role: "assistant", content: "ok" }],
		extra: "ignored",
	}));
	const withSiblings = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 0 });
	assert.equal(withSiblings.state, "ready");
	assert.equal(withSiblings.items.length, 1);
	assert.equal(withSiblings.items[0].preview, "ok");

	// Streaming negatives: trailing garbage, trailing comma, non-object element, missing items key
	for (const bad of [
		'{"items": [{"role": "user", "content": "a"}]} trailing',
		'{"items": [{"role": "user", "content": "a"},]}',
		'{"items": [123]}',
		'{"other": []}',
	]) {
		writeFileSync(trickyPath, bad);
		const res = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 0 });
		assert.equal(res.state, "invalid", `expected invalid for: ${bad}`);
	}
});

test("live running turn exposes in-memory agent items even when disk transcript differs, without mutating disk", async (t) => {
	const root = tempDir(t);
	const project = join(root, "project");
	mkdirSync(project);

	const requestSeen = Promise.withResolvers();
	const releaseResponse = Promise.withResolvers();
	const server = createServer(async (req, res) => {
		for await (const _chunk of req) { /* drain */ }
		requestSeen.resolve();
		await releaseResponse.promise;
		res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
		res.end(
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					model: "gpt-6.1-sol",
					status: "completed",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Live reply." }] }],
					usage: { input_tokens: 40, output_tokens: 8 },
				},
			})}\n\n`,
		);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => new Promise((done) => {
		server.closeAllConnections();
		server.close(done);
	}));

	const home = withHome(t, root, {
		model: "gpt-6.1-sol",
		api_base: `http://127.0.0.1:${server.address().port}`,
		auth: "none",
		progress_updates: false,
	});

	const settled = Promise.withResolvers();
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"), (event) => {
		if (event.change.kind === "settled") settled.resolve(event.change);
	});
	workspace.setProject(project);
	const sessionId = workspace.newSession().session.meter.sessionId;
	const transcriptPath = join(home, "sessions", sessionId, "transcript.json");

	workspace.submit("In-memory turn prompt");
	await requestSeen.promise;

	// While the turn is held mid-request, write a distinct manual edit on disk to confirm in-memory vs disk behavior:
	// while running, live agent.items is served read-only without overwriting the disk file.
	writeFileSync(transcriptPath, JSON.stringify({ items: [{ role: "user", content: "Disk-only edit" }] }));
	const beforeLiveRead = fingerprint([transcriptPath]);
	const liveCtx = await workspace.modelContext(sessionId);
	assert.deepEqual(fingerprint([transcriptPath]), beforeLiveRead);
	assert.equal(liveCtx.state, "ready");
	assert.equal(liveCtx.items[0].kind, "user");
	assert.ok(liveCtx.items[0].preview.startsWith("<context> <environment>"));
	assert.equal(liveCtx.items.some((item) => item.preview.includes("Disk-only edit")), false);

	releaseResponse.resolve();
	await settled.promise;
});

test("single user item exceeding 64 MiB with 8 legal images succeeds within composer-derived bound without leaking media", async (t) => {
	const root = tempDir(t);
	const home = withHome(t, root);
	const project = join(root, "project");
	mkdirSync(project);
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"));
	workspace.setProject(project);
	const sessionId = workspace.newSession().session.meter.sessionId;
	const sessionDir = join(home, "sessions", sessionId);
	const transcriptPath = join(sessionDir, "transcript.json");
	mkdirSync(join(sessionDir, ".state"), { recursive: true });
	writeFileSync(join(sessionDir, ".state", "meta.json"), JSON.stringify({ last_context_tokens: 18_000 }));

	// Verify derived bound covers worst-case 8 max-size base64 images + max text/files/comments + overhead.
	const worstLegalBase64 = maxImages * Math.ceil(maxImageBytes / 3) * 4;
	const worstLegalText = 1_000_000 + MAX_FILE_ATTACHMENTS * TEXT_FILE_MAX_BYTES + 64 * 32_000;
	assert.ok(
		MAX_SINGLE_ITEM_BYTES >= worstLegalBase64 + worstLegalText,
		`MAX_SINGLE_ITEM_BYTES (${MAX_SINGLE_ITEM_BYTES}) must cover worst-case legal desktop item`,
	);

	// Construct a single user message with 8 images whose combined encoded JSON exceeds 64 MiB (~68 MiB).
	const perImageB64 = "B".repeat(8_900_000);
	const singleEightImageItem = {
		role: "user",
		content: [
			{ type: "input_text", text: "Eight high-resolution screenshots attached for review." },
			...Array.from({ length: maxImages }, () => ({
				type: "input_image",
				image_url: `data:image/png;base64,${perImageB64}`,
			})),
		],
	};
	const replyItem = {
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text: "Reviewed all 8 screenshots." }],
	};
	writeFileSync(transcriptPath, JSON.stringify({ items: [singleEightImageItem, replyItem] }));
	const fileBytes = statSync(transcriptPath).size;
	assert.ok(fileBytes > 64 * 1024 * 1024, `expected >64 MiB single-item transcript, got ${fileBytes}`);

	const result = await workspace.modelContext(sessionId);
	assert.equal(result.state, "ready");
	assert.equal(result.items.length, 2);
	assert.equal(result.items[0].kind, "user");
	assert.equal(result.items[0].preview, "Eight high-resolution screenshots attached for review.");
	assert.ok(result.items[0].chars > 64 * 1024 * 1024);
	// Official control.py skips image counting above 5,000,000 chars.
	assert.equal(result.items[0].images, 0);
	assert.equal(result.items[1].kind, "assistant");
	assert.equal(result.items[1].preview, "Reviewed all 8 screenshots.");
	assert.equal(JSON.stringify(result).includes("BBBBBBBBBBBB"), false);

	// Verify explicit maxSingleItemBytes ceiling still returns unreadable when exceeded.
	const capped = await readModelContext({
		sessionId,
		directory: sessionDir,
		streamThresholdBytes: 0,
		maxSingleItemBytes: 1024 * 1024,
	});
	assert.equal(capped.state, "unreadable");
	assert.match(capped.message, /single-item display limit/i);
});

test("unknown skipped JSON strings, escapes, and numbers validate identically across fast-path and streaming thresholds", async (t) => {
	const root = tempDir(t);
	const home = withHome(t, root);
	const project = join(root, "project");
	mkdirSync(project);
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"));
	workspace.setProject(project);
	const sessionId = workspace.newSession().session.meter.sessionId;
	const sessionDir = join(home, "sessions", sessionId);
	const transcriptPath = join(sessionDir, "transcript.json");

	const malformedCases = [
		'{"extra": "bad\\xescape", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": "bad\\\'quote", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": "raw\nnewline", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": "raw\ttab", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": "raw\x00nul", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": "\\u123G", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": "\\u12", "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": {"bad\\xkey": 1}, "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": 01, "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": 1., "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": 1e+, "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": -, "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": [1, 2,], "items": [{"role": "user", "content": "ok"}]}',
		'{"extra": tru, "items": [{"role": "user", "content": "ok"}]}',
		// Invalid \u123G escape straddling a 64 KiB chunk boundary inside a skipped string
		`{"extra": "${"a".repeat(65_520)}\\u123G", "items": [{"role": "user", "content": "ok"}]}`,
	];

	for (const raw of malformedCases) {
		writeFileSync(transcriptPath, raw);
		const fast = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 10 * 1024 * 1024 });
		const streamed = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 0 });
		assert.equal(fast.state, "invalid", `fast path should reject: ${raw.slice(0, 60)}`);
		assert.equal(streamed.state, "invalid", `streaming path should reject: ${raw.slice(0, 60)}`);
		assert.equal(streamed.state, fast.state);
	}

	// Valid skipped strings/escapes/numbers including >70-digit number and valid \u4e2d split across 64 KiB chunk boundary
	const validRaw = `{"extra": "${"a".repeat(65_520)}\\"\\\\\\/\\b\\f\\n\\r\\t\\u4e2d😀", "longNum": 0.${"0".repeat(70)}1e+5, "items": [{"role": "user", "content": "ok"}]}`;
	writeFileSync(transcriptPath, validRaw);
	const fastValid = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 10 * 1024 * 1024 });
	const streamValid = await readModelContext({ sessionId, directory: sessionDir, streamThresholdBytes: 0 });
	assert.equal(fastValid.state, "ready");
	assert.equal(streamValid.state, "ready");
	assert.deepEqual(streamValid.items, fastValid.items);
});
