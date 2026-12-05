import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withFileLock } from "@freehandts/core";
import {
	atomicWriteJson,
	contextWindowForModel,
	createSession,
	forkSession,
	listRemoteModels,
	readSessionConfig,
	refreshModelsCache,
	setSessionTitle,
	trashSession,
	writeSessionConfig,
} from "@freehandts/host";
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
