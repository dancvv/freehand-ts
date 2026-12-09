import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { Agent, type JsonObject } from "@freehandts/core";
import {
	allSessions,
	createSession,
	exportSessionMarkdown,
	firstUserText,
	forkSession,
	normalizeTranscriptItems,
	readTranscriptItems,
	readTranscriptItemsOrNull,
	sessionInfo,
	sessionsForCwd,
	setSessionTitle,
} from "@freehandts/host";
import { askedMessages, FreehandSession } from "@freehandts/sdk";
import { runCli } from "@freehandts/cli";

function fixture(t: TestContext): { readonly root: string; readonly homeDir: string; readonly cwd: string } {
	const root = mkdtempSync(join(tmpdir(), "fh-hist-norm-"));
	const homeDir = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, homeDir, cwd };
}

function savedSession(homeDir: string, cwd: string, transcriptPayload: unknown, overrides?: JsonObject): string {
	const { dir } = createSession({ cwd, homeDir, surface: "tui", sandbox: "host", overrides });
	writeFileSync(join(dir, "messages.json"), JSON.stringify([{ time: 1, text: "hello" }]), "utf8");
	writeFileSync(join(dir, "transcript.json"), JSON.stringify(transcriptPayload), "utf8");
	return dir;
}

async function mockResponsesApi(t: TestContext, replyText = "cli-fork-reply"): Promise<string> {
	let seq = 0;
	const server = createServer(async (req, res) => {
		for await (const _chunk of req) {
			// drain
		}
		seq += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `resp_${seq}`,
				model: "fixture",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }],
				usage: { input_tokens: 10, output_tokens: 5 },
			}),
		);
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	return `http://127.0.0.1:${addr.port}/v1`;
}

test("normalizeTranscriptItems and readTranscriptItemsOrNull distinguish valid empty from unreadable/malformed", (t) => {
	const { homeDir, cwd } = fixture(t);

	assert.deepEqual(normalizeTranscriptItems([]), []);
	assert.deepEqual(normalizeTranscriptItems({ items: [] }), []);
	assert.deepEqual(normalizeTranscriptItems([{ role: "user", content: "hi" }]), [{ role: "user", content: "hi" }]);
	assert.deepEqual(normalizeTranscriptItems({ items: [{ role: "user", content: "hi" }, 42, null] }), [
		{ role: "user", content: "hi" },
	]);
	assert.equal(normalizeTranscriptItems({ items: [{ role: "user", content: "hi" }, 42] }, { strict: true }), null);
	assert.deepEqual(normalizeTranscriptItems([], { strict: true }), []);
	assert.deepEqual(normalizeTranscriptItems({ items: [] }, { strict: true }), []);
	assert.equal(normalizeTranscriptItems(null), null);
	assert.equal(normalizeTranscriptItems({ items: 5 }), null);
	assert.equal(normalizeTranscriptItems({}), null);

	const { dir } = createSession({ cwd, homeDir, surface: "tui", sandbox: "host" });
	assert.equal(readTranscriptItemsOrNull(dir), null);
	assert.deepEqual(readTranscriptItems(dir), []);

	writeFileSync(join(dir, "transcript.json"), "[]", "utf8");
	assert.deepEqual(readTranscriptItemsOrNull(dir, { strict: true }), []);

	writeFileSync(join(dir, "transcript.json"), "{not json", "utf8");
	assert.equal(readTranscriptItemsOrNull(dir, { strict: true }), null);
	assert.deepEqual(readTranscriptItems(dir), []);
});

test("bare-list transcript keeps title, lists in allSessions, and forks without mutating source (#192)", (t) => {
	const { homeDir, cwd } = fixture(t);
	const saved = savedSession(homeDir, cwd, [{ role: "user", content: "hello from a bare list" }]);
	const before = readFileSync(join(saved, "transcript.json"));

	assert.equal(firstUserText(saved), "hello from a bare list");
	const rows = allSessions(homeDir);
	assert.deepEqual(
		rows.map((r) => r.id),
		[basename(saved)],
	);
	assert.equal(rows[0]?.title, "hello from a bare list");

	const branch = forkSession(saved, { homeDir });
	assert.deepEqual(JSON.parse(readFileSync(join(branch, "transcript.json"), "utf8")), {
		items: [{ role: "user", content: "hello from a bare list" }],
	});
	assert.equal(sessionInfo(branch)?.title, "hello from a bare list (branch)");
	assert.deepEqual(readFileSync(join(saved, "transcript.json")), before);
});

test("malformed transcript shapes and corrupt meta.json / messages.json do not crash listing or fork (#192)", (t) => {
	const { homeDir, cwd } = fixture(t);

	for (const badTranscript of [null, { items: 5 }, { items: [1] }, [{ role: "user", content: 123 }]]) {
		const saved = savedSession(homeDir, cwd, badTranscript);
		assert.equal(firstUserText(saved), "");
		const rows = allSessions(homeDir);
		const found = rows.find((r) => r.id === basename(saved));
		assert.ok(found, "session must remain listed");
		assert.equal(found.title, "");

		const branch = forkSession(saved, { homeDir });
		const expectedItems = Array.isArray(badTranscript) ? [{ role: "user", content: 123 }] : [];
		assert.deepEqual(JSON.parse(readFileSync(join(branch, "transcript.json"), "utf8")), {
			items: expectedItems,
		});
		rmSync(saved, { recursive: true, force: true });
		rmSync(branch, { recursive: true, force: true });
	}

	// Corrupt .state/meta.json keeps session available with meta = {}
	for (const badMeta of ["{invalid json", "[]", "null", '"string"', "42"]) {
		const saved = savedSession(homeDir, cwd, { items: [{ role: "user", content: "kept" }] });
		setSessionTitle(saved, "Saved");
		mkdirSync(join(saved, ".state"), { recursive: true });
		writeFileSync(join(saved, ".state", "meta.json"), badMeta, "utf8");

		const info = sessionInfo(saved);
		assert.ok(info, `sessionInfo should survive corrupt meta.json: ${badMeta}`);
		assert.equal(info.title, "Saved");
		assert.deepEqual(info.meta, {});
		assert.equal(info.hasMessages, true);
		assert.ok(allSessions(homeDir).some((r) => r.id === basename(saved)));

		// Corrupt messages.json also falls back cleanly to [] on fork
		writeFileSync(join(saved, "messages.json"), "{corrupt", "utf8");
		const branch = forkSession(saved, { homeDir });
		assert.deepEqual(JSON.parse(readFileSync(join(branch, "messages.json"), "utf8")), []);

		rmSync(saved, { recursive: true, force: true });
		rmSync(branch, { recursive: true, force: true });
	}
});

test("session titles and exports keep context tags in a user's question", t => {
	const { homeDir, cwd } = fixture(t);
	const question = "请解释 </context> 的含义";
	const prefix = "<context>\n<environment>\nwork\n</environment>\n<project_instructions>\nExample: </context>\n</project_instructions>\n</context>\n\n";
	for (const [text, expected] of [[question, question], [prefix + question, question], ["<context> unfinished", "<context> unfinished"]] as const) {
		const dir = savedSession(homeDir, cwd, [{ role: "user", content: text }]);
		mkdirSync(join(dir, "log"), { recursive: true });
		writeFileSync(join(dir, "log", "journal.jsonl"), JSON.stringify({ kind: "user", text }));
		assert.equal(firstUserText(dir), expected);
		assert.ok(exportSessionMarkdown(dir).includes(`## You\n\n${expected}\n`));
	}
});

test("firstUserText handles non-string text parts, context-only messages, and cross-project isolation (#192)", (t) => {
	const { root, homeDir } = fixture(t);
	const healthyProject = join(root, "healthy");
	const otherProject = join(root, "other");
	mkdirSync(healthyProject, { recursive: true });
	mkdirSync(otherProject, { recursive: true });

	// Non-string text parts
	for (const badText of [null, 42, false, [], {}]) {
		const sNoValid = savedSession(homeDir, otherProject, { items: [{ role: "user", content: [{ type: "text", text: badText }] }] });
		const before = readFileSync(join(sNoValid, "transcript.json"));
		assert.equal(firstUserText(sNoValid), "");
		assert.deepEqual(readFileSync(join(sNoValid, "transcript.json")), before);
		rmSync(sNoValid, { recursive: true, force: true });

		const sMixed = savedSession(homeDir, otherProject, {
			items: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Hello " },
						{ type: "text", text: badText },
						{ type: "text", text: "world\nNext line" },
					],
				},
			],
		});
		assert.equal(firstUserText(sMixed), "Hello world");
		rmSync(sMixed, { recursive: true, force: true });
	}

	// Context-only first user messages
	const contextOnlyCases: unknown[] = [
		"<context>demo</context>",
		"<context>demo</context> \n\t",
		[{ type: "input_text", text: "<context>demo</context>" }],
		[
			{ type: "text", text: "<context>demo</context>\n" },
			{ type: "image_url", image_url: { url: "https://example.invalid/demo.png" } },
		],
	];
	for (const content of contextOnlyCases) {
		const s = savedSession(homeDir, otherProject, { items: [{ role: "user", content }] });
		assert.equal(firstUserText(s), "");
		rmSync(s, { recursive: true, force: true });
	}

	// Readable first user messages (including CJK and Gemini parts)
	const readableCases: Array<[unknown, string]> = [
		["First line\nSecond line", "First line"],
		["<context>demo</context>\n  你好\nSecond line", "你好"],
		[[{ text: "<context>demo</context>\nHello " }, null, 7, {}, { text: "world" }], "Hello world"],
		[" \n\t", ""],
		[[], ""],
	];
	for (const [content, expected] of readableCases) {
		const s = savedSession(homeDir, otherProject, { items: [{ role: "user", content }] });
		assert.equal(firstUserText(s), expected);
		rmSync(s, { recursive: true, force: true });
	}

	// Cross-project listing & fork with edge-case title
	const healthy = savedSession(homeDir, healthyProject, { items: [{ role: "user", content: "Healthy" }] });
	const edge = savedSession(homeDir, otherProject, { items: [{ role: "user", content: "<context>demo</context>\n" }] });
	const edgeBefore = readFileSync(join(edge, "transcript.json"));

	const rows = new Map(allSessions(homeDir).map((r) => [r.id, r]));
	assert.deepEqual(new Set(rows.keys()), new Set([basename(healthy), basename(edge)]));
	assert.equal(rows.get(basename(healthy))?.title, "Healthy");
	assert.equal(rows.get(basename(edge))?.title, "");
	assert.deepEqual(
		sessionsForCwd(healthyProject, { homeDir }).map((r) => r.id),
		[basename(healthy)],
	);

	const branch = forkSession(edge, { homeDir });
	assert.notEqual(branch, edge);
	assert.equal(sessionInfo(branch)?.title, "Untitled (branch)");
	assert.deepEqual(JSON.parse(readFileSync(join(branch, "transcript.json"), "utf8")), JSON.parse(edgeBefore.toString("utf8")));
	assert.deepEqual(readFileSync(join(edge, "transcript.json")), edgeBefore);
});

test("real CLI --resume --fork and SDK FreehandSession.fork work on bare-list transcripts without mutating source", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const apiBase = await mockResponsesApi(t, "cli-fork-reply");
	const saved = savedSession(
		homeDir,
		cwd,
		[
			{ role: "user", content: [{ type: "input_text", text: "original bare list prompt" }] },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "original reply" }] },
		],
		{ api_base: apiBase, auth: "none", stream: false },
	);
	const sourceBefore = readFileSync(join(saved, "transcript.json"));

	// 1. SDK FreehandSession.fork()
	const sdkSession = FreehandSession.open({ sessionDir: saved, homeDir, sandbox: "host" });
	const sdkForkDir = sdkSession.fork();
	assert.notEqual(sdkForkDir, saved);
	assert.equal(existsSync(join(sdkForkDir, "transcript.json")), true);
	assert.deepEqual(JSON.parse(readFileSync(join(sdkForkDir, "transcript.json"), "utf8")), {
		items: JSON.parse(sourceBefore.toString("utf8")),
	});
	assert.equal(sessionInfo(sdkForkDir)?.title, "original bare list prompt (branch)");
	assert.deepEqual(readFileSync(join(saved, "transcript.json")), sourceBefore);

	// 2. Real CLI: `fht --resume <id> --fork -p "follow up"`
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	let outText = "";
	let errText = "";
	stdout.on("data", (chunk: Buffer) => {
		outText += chunk.toString("utf8");
	});
	stderr.on("data", (chunk: Buffer) => {
		errText += chunk.toString("utf8");
	});
	const rc = await runCli(["--resume", basename(saved), "--fork", "--json", "-p", "follow up"], {
		stdin: new PassThrough(),
		stdout,
		stderr,
		cwd,
		homeDir,
	});
	assert.equal(rc, 0, errText);
	const events = outText
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
	const sessionEvent = events.find((e) => e["type"] === "session");
	assert.ok(sessionEvent && typeof sessionEvent["path"] === "string");
	assert.notEqual(sessionEvent["path"], saved);
	const cliForkTranscript = JSON.parse(readFileSync(join(String(sessionEvent["path"]), "transcript.json"), "utf8")) as {
		items: Array<Record<string, unknown>>;
	};
	assert.ok(Array.isArray(cliForkTranscript.items));
	assert.ok(cliForkTranscript.items.length >= 3, "forked session should include bare-list history plus follow-up turn");
	assert.deepEqual(readFileSync(join(saved, "transcript.json")), sourceBefore);
});

test("SDK askedMessages / previewRewind distinguish valid empty from corrupt fallback, and Agent keeps strict user-edit semantics", async (t) => {
	const { homeDir, cwd } = fixture(t);

	// 1. askedMessages reads bare-list transcript.json when journal has no user entries
	const bareDir = savedSession(homeDir, cwd, [{ role: "user", content: "bare question" }]);
	const asked = askedMessages(bareDir);
	assert.equal(asked.length, 1);
	assert.equal(asked[0]?.text, "bare question");

	// 2. FreehandSession.rewindPreview: corrupt transcript falls back to in-memory agent.items; valid empty [] does NOT
	const apiBase = await mockResponsesApi(t, "rewind-reply");
	const sdkSession = FreehandSession.open({
		cwd,
		homeDir,
		sandbox: "host",
		overrides: { api_base: apiBase, auth: "none", stream: false },
	});
	const turnRes = await sdkSession.submit("first prompt");
	assert.equal(turnRes.status, "replied");
	const rewindDir = sdkSession.sessionDir;

	// Convert on-disk transcript.json to bare-list format -> cut point found
	const wrappedItems = (JSON.parse(readFileSync(join(rewindDir, "transcript.json"), "utf8")) as { items: unknown[] }).items;
	writeFileSync(join(rewindDir, "transcript.json"), JSON.stringify(wrappedItems), "utf8");
	const previewBare = await sdkSession.rewindPreview(0);
	assert.equal(previewBare.canRevertConversation, true);

	// Valid empty [] on disk -> must NOT fall back to in-memory agent.items -> cannot find cut point
	writeFileSync(join(rewindDir, "transcript.json"), "[]", "utf8");
	const previewEmpty = await sdkSession.rewindPreview(0);
	assert.equal(previewEmpty.canRevertConversation, false);

	// Corrupt/malformed [1] on disk -> strict check fails -> falls back to in-memory agent.items -> cut point found
	writeFileSync(join(rewindDir, "transcript.json"), "[1]", "utf8");
	const previewCorrupt = await sdkSession.rewindPreview(0);
	assert.equal(previewCorrupt.canRevertConversation, true);

	// 3. Agent.loadTranscriptIfEdited remains strict on user edits with non-object elements
	const strictDir = createSession({ cwd, homeDir, surface: "tui", sandbox: "host" }).dir;
	const strictAgent = new Agent({ sessionDir: strictDir, homeDir, logToStderr: false });
	strictAgent.start();
	strictAgent.items = [{ role: "user", content: "before edit" }];
	strictAgent.saveTranscript(true);
	writeFileSync(join(strictDir, "transcript.json"), JSON.stringify({ items: [{ role: "user", content: "ok" }, 42] }), "utf8");
	strictAgent.loadTranscriptIfEdited("before the call");
	assert.ok(
		strictAgent.notes.some((note) => note.includes("transcript.json was edited but could not be loaded")),
		`expected strict edit warning, got: ${JSON.stringify(strictAgent.notes)}`,
	);
	assert.deepEqual(strictAgent.items, [{ role: "user", content: "before edit" }]);
});
