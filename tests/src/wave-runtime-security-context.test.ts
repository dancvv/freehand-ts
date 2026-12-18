import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { runCli } from "../../packages/cli/dist/cli.js";
import { runUserShell } from "../../packages/cli/dist/user-shell.js";
import {
	Agent,
	AnthropicProvider,
	appendBatchCheckpointResult,
	BATCH_CHECKPOINT_FILENAME,
	CancelledError,
	captureLocalImages,
	CopilotProvider,
	convertTranscript,
	COPILOT_ENDPOINT,
	DEFAULT_CONFIG,
	effectiveContextWindow,
	expandOutgoingImages,
	GeminiProvider,
	IMAGE_SNAPSHOT_DIRECTORY,
	IMAGE_SNAPSHOT_PREFIX,
	isJsonObject,
	parseAgentConfig,
	readImageSnapshotBytes,
	readLocalImageBytes,
	storeImageSnapshot,
	withFileLock,
	writeBatchCheckpointStart,
	type BashExecutionRequest,
	type BashExecutionResult,
	type BashExecutor,
	type JsonObject,
} from "@freehandts/core";
import { COPILOT_SDK_VERSION, copilotStoragePath, copilotTurn } from "../../packages/core/dist/copilot-sdk.js";
import {
	checkWithinRoot,
	createSession,
	exportSessionHtml,
	forkSession,
	LOGIN_SERVICES,
	makeParentsWithinRoot,
	McpClient,
	McpError,
	modelChanges,
	modelEfforts,
	newSessionConfig,
	OutsideRootError,
	readTranscriptInlineImages,
	recoverInterruptedSafeWrite,
	resolveSystemGitBinary,
	retrySafeWriteCleanup,
	safeRemove,
	SafeWriteAbortCleanupError,
	safeWriteBytes,
	SERVICES,
	sessionObservationDirectory,
	SnapshotError,
	Snapshots,
	SnapshotTimeout,
	trashSession,
} from "@freehandts/host";
import { extractInlineImagesFromUserItem, FreehandSession } from "@freehandts/sdk";

const CLI_BIN = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=",
	"base64",
);
const VALID_GIF = Buffer.from("GIF89apixels", "latin1");

function makeWorkspace(prefix: string): {
	readonly root: string;
	readonly home: string;
	readonly workdir: string;
	readonly clean: () => void;
} {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	const home = join(root, "home");
	const workdir = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(workdir, { recursive: true });
	return {
		root,
		home,
		workdir,
		clean: () => rmSync(root, { recursive: true, force: true }),
	};
}

function writeAnthropicSse(res: ServerResponse, payload: JsonObject): void {
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	res.write(
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: payload["id"] ?? "msg_1",
				model: payload["model"] ?? "claude-opus-5-5",
				usage: payload["startUsage"] ?? { input_tokens: 10 },
			},
		})}\n\n`,
	);
	const blocks = Array.isArray(payload["content"]) ? payload["content"] : [];
	for (const [idx, block] of blocks.entries()) {
		if (!isJsonObject(block)) continue;
		if (block["type"] === "tool_use") {
			res.write(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: idx,
					content_block: { type: "tool_use", id: block["id"], name: block["name"], input: {} },
				})}\n\n`,
			);
			res.write(
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index: idx,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(block["input"] ?? {}) },
				})}\n\n`,
			);
		} else {
			res.write(
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: idx,
					content_block: { type: "text", text: "" },
				})}\n\n`,
			);
			res.write(
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index: idx,
					delta: { type: "text_delta", text: String(block["text"] ?? "") },
				})}\n\n`,
			);
		}
		res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`);
	}
	res.write(
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: payload["stop_reason"] ?? "end_turn" },
			usage: payload["deltaUsage"] ?? { output_tokens: 12 },
		})}\n\n`,
	);
	res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
}

function installFakeCopilotSdk(home: string, moduleSource: string): void {
	const pkgDir = join(home, "integrations", "copilot", "node_modules", "@microsoft", "copilot-sdk");
	const distDir = join(pkgDir, "dist");
	mkdirSync(distDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify(
			{
				name: "@microsoft/copilot-sdk",
				version: COPILOT_SDK_VERSION,
				type: "module",
				exports: "./dist/index.js",
			},
			null,
			2,
		),
		"utf8",
	);
	writeFileSync(join(distDir, "index.js"), moduleSource, "utf8");
}

test("Anthropic prompt cache keepalive refreshes cached prefix during long commands and records cost and journal", async (t) => {
	const ws = makeWorkspace("fht-keepalive-");
	t.after(ws.clean);

	const requests: JsonObject[] = [];
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
		requests.push(body);

		if (body["max_tokens"] === 0 && body["stream"] === false) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `msg_keep_${requests.length}`,
					model: "claude-opus-5-5",
					stop_reason: "max_tokens",
					content: [],
					usage: {
						input_tokens: 0,
						output_tokens: 0,
						cache_creation_input_tokens: 0,
						cache_read_input_tokens: 4_000,
					},
				}),
			);
			return;
		}
		const callTurn = requests.filter((r) => r["max_tokens"] !== 0).length;
		if (callTurn === 1) {
			writeAnthropicSse(res, {
				id: "msg_turn_1",
				stop_reason: "tool_use",
				startUsage: {
					input_tokens: 50,
					cache_creation_input_tokens: 4_000,
					cache_read_input_tokens: 0,
				},
				deltaUsage: { output_tokens: 20 },
				content: [
					{
						type: "tool_use",
						id: "toolu_1",
						name: "bash",
						input: { command: "sleep 0.35", description: "Wait long enough for keepalive" },
					},
				],
			});
			return;
		}
		writeAnthropicSse(res, {
			id: "msg_turn_2",
			stop_reason: "end_turn",
			startUsage: {
				input_tokens: 25,
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: 4_000,
			},
			deltaUsage: { output_tokens: 10 },
			content: [{ type: "text", text: "Command finished cleanly." }],
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	t.after(() => new Promise<void>((done) => server.close(() => done())));

	const sessionDir = join(ws.home, "sessions", "keepalive1");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${addr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.12,
			cache_keepalive_max: 2,
		}),
		"utf8",
	);
	writeFileSync(join(sessionDir, "prompt.md"), "You are a helpful test assistant.", "utf8");
	writeFileSync(join(sessionDir, "task.md"), "Run a slow task", "utf8");

	const agent = new Agent({ sessionDir, homeDir: ws.home, logToStderr: false });
	const exitCode = await agent.runHeadless();
	assert.equal(exitCode, 0);
	assert.equal(agent.meta.status, "done");

	const keepalives = requests.filter((r) => r["max_tokens"] === 0);
	assert.ok(keepalives.length >= 1 && keepalives.length <= 2, `expected 1..2 keepalives, saw ${keepalives.length}`);
	for (const req of keepalives) {
		assert.equal(req["stream"], false);
		assert.deepEqual(req["messages"], requests[0]!["messages"]);
		assert.deepEqual(req["system"], requests[0]!["system"]);
		assert.deepEqual(req["tools"], requests[0]!["tools"]);
	}
	assert.equal(agent.meta.cache_keepalives, keepalives.length);
	assert.ok((agent.meta.cache_keepalive_cost_usd ?? 0) > 0);

	const journalLines = readFileSync(join(sessionDir, "log", "journal.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as JsonObject);
	const keepEvents = journalLines.filter((e) => e["kind"] === "cache_keepalive");
	assert.equal(keepEvents.length, keepalives.length);
	assert.equal(keepEvents[0]!["cached_tokens"], 4_000);

	// User settings propagation check
	writeFileSync(
		join(ws.home, "config.json"),
		JSON.stringify({
			provider: "anthropic",
			model: "claude-opus-5-5",
			cache_keepalive_s: 180,
			cache_keepalive_max: 3,
		}),
		"utf8",
	);
	const inherited = newSessionConfig(ws.workdir, { interactive: true, homeDir: ws.home });
	assert.equal(inherited["cache_keepalive_s"], 180);
	assert.equal(inherited["cache_keepalive_max"], 3);
});

test("Anthropic prompt cache keepalive skips short commands, handles errors without failing, and aborts stalled keepalive on exit", async (t) => {
	const ws = makeWorkspace("fht-keepalive-abort-");
	t.after(ws.clean);

	let keepaliveMode: "error-400" | "stall" = "error-400";
	let keepaliveHits = 0;
	let stalledAborted = false;

	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;

		if (body["max_tokens"] === 0) {
			keepaliveHits += 1;
			if (keepaliveMode === "error-400") {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ error: { message: "max_tokens must be >= 1" } }));
				return;
			}
			res.on("close", () => {
				stalledAborted = true;
			});
			// Intentionally never finish the keepalive HTTP response!
			return;
		}
		if (req.headers["x-turn-step"] || JSON.stringify(body["messages"]).includes("tool_result")) {
			writeAnthropicSse(res, {
				stop_reason: "end_turn",
				startUsage: { input_tokens: 10, cache_read_input_tokens: 4_000 },
				deltaUsage: { output_tokens: 5 },
				content: [{ type: "text", text: "Completed." }],
			});
			return;
		}
		writeAnthropicSse(res, {
			stop_reason: "tool_use",
			startUsage: { input_tokens: 20, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 0 },
			deltaUsage: { output_tokens: 12 },
			content: [
				{
					type: "tool_use",
					id: "toolu_fast",
					name: "bash",
					input: { command: "run-controlled", description: "Controlled command" },
				},
			],
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((done) => server.close(() => done()));
	});

	let commandSleepMs = 20;
	const controlledBash: BashExecutor = {
		async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
			await new Promise((r) => setTimeout(r, commandSleepMs));
			writeFileSync(req.outputFilePath, `$ ${req.command}\nok\n`, "utf8");
			return { exitCode: 0, killedByTimeout: false, durationSec: commandSleepMs / 1000 };
		},
	};

	// 1. Short command (< cache_keepalive_s): 0 keepalives, meta omits cache_keepalives keys.
	const s1 = join(ws.home, "s1");
	mkdirSync(s1, { recursive: true });
	writeFileSync(
		join(s1, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${addr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 5,
		}),
		"utf8",
	);
	writeFileSync(join(s1, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(s1, "task.md"), "Quick check", "utf8");
	const a1 = new Agent({ sessionDir: s1, homeDir: ws.home, bashExecutor: controlledBash, logToStderr: false });
	assert.equal(await a1.runHeadless(), 0);
	assert.equal(a1.meta.status, "done");
	assert.equal(keepaliveHits, 0);
	const persistedMeta1 = JSON.parse(readFileSync(join(s1, ".state", "meta.json"), "utf8")) as JsonObject;
	assert.equal("cache_keepalives" in persistedMeta1, false);
	assert.equal("cache_keepalive_cost_usd" in persistedMeta1, false);

	// 2. HTTP 400 disables keepalive for remaining refreshes without failing the command or turn.
	commandSleepMs = 260;
	keepaliveMode = "error-400";
	const s2 = join(ws.home, "s2");
	mkdirSync(s2, { recursive: true });
	writeFileSync(
		join(s2, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${addr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.06,
		}),
		"utf8",
	);
	writeFileSync(join(s2, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(s2, "task.md"), "Handle 400", "utf8");
	const a2 = new Agent({ sessionDir: s2, homeDir: ws.home, bashExecutor: controlledBash, logToStderr: false });
	assert.equal(await a2.runHeadless(), 0);
	assert.equal(a2.meta.status, "done");
	assert.equal(keepaliveHits, 1, "HTTP 400 should disable further keepalive attempts");

	// 3. Stalled keepalive socket is immediately aborted as soon as the command finishes!
	keepaliveHits = 0;
	keepaliveMode = "stall";
	commandSleepMs = 150;
	const s3 = join(ws.home, "s3");
	mkdirSync(s3, { recursive: true });
	writeFileSync(
		join(s3, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${addr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.05,
			response_timeout_s: 30,
		}),
		"utf8",
	);
	writeFileSync(join(s3, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(s3, "task.md"), "Abort stalled keepalive", "utf8");
	const t0 = Date.now();
	const a3 = new Agent({ sessionDir: s3, homeDir: ws.home, bashExecutor: controlledBash, logToStderr: false });
	assert.equal(await a3.runHeadless(), 0);
	const elapsedMs = Date.now() - t0;
	assert.equal(a3.meta.status, "done");
	assert.equal(keepaliveHits, 1);
	assert.ok(elapsedMs < 2_500, `command exit must not wait on stalled keepalive (took ${elapsedMs}ms)`);
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(stalledAborted, true);
});

test("HTTP MCP client rejects all 301/302/303/307/308 redirects without contacting target or forwarding headers", async (t) => {
	let targetHits = 0;
	const targetServer = createServer((_req, res) => {
		targetHits += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
	});
	targetServer.listen(0, "127.0.0.1");
	await once(targetServer, "listening");
	const targetAddr = targetServer.address();
	assert.ok(targetAddr && typeof targetAddr !== "string");
	t.after(() => new Promise<void>((done) => targetServer.close(() => done())));

	let currentStatus = 301;
	let currentLocation = `http://127.0.0.1:${targetAddr.port}/mcp-target`;
	const redirectServer = createServer((_req, res) => {
		res.writeHead(currentStatus, { Location: currentLocation });
		res.end();
	});
	redirectServer.listen(0, "127.0.0.1");
	await once(redirectServer, "listening");
	const redirAddr = redirectServer.address();
	assert.ok(redirAddr && typeof redirAddr !== "string");
	t.after(() => new Promise<void>((done) => redirectServer.close(() => done())));

	for (const status of [301, 302, 303, 307, 308]) {
		currentStatus = status;
		currentLocation = `http://127.0.0.1:${targetAddr.port}/mcp-${status}`;
		const client = new McpClient(
			{
				url: `http://127.0.0.1:${redirAddr.port}/mcp`,
				headers: { Authorization: "Bearer super-secret-mcp-token" },
			},
			3_000,
		);
		await assert.rejects(
			() => client.connect(),
			(err: unknown) =>
				err instanceof McpError &&
				err.message.includes(`HTTP ${status}`) &&
				err.message.includes(currentLocation) &&
				err.message.toLowerCase().includes("check the complete endpoint with the service provider"),
		);
	}

	// Relative Location reported verbatim without resolving or following.
	currentStatus = 307;
	currentLocation = "/v2/mcp";
	const relClient = new McpClient({ url: `http://127.0.0.1:${redirAddr.port}/mcp` }, 3_000);
	await assert.rejects(
		() => relClient.connect(),
		(err: unknown) => err instanceof McpError && err.message.includes("HTTP 307") && err.message.includes("/v2/mcp"),
	);
	assert.equal(targetHits, 0, "redirect target must receive zero requests and zero headers");
});

test("safepath, trashSession, Snapshots, and CLI gc enforce symlink-safe directory and leaf boundaries", async (t) => {
	const ws = makeWorkspace("fht-safepath-");
	t.after(ws.clean);

	const root = join(ws.root, "jail");
	const outside = join(ws.root, "outside");
	mkdirSync(root, { recursive: true });
	mkdirSync(outside, { recursive: true });
	const secretFile = join(outside, "keep.txt");
	writeFileSync(secretFile, "DO_NOT_TOUCH", "utf8");

	// Intermediate symlink parent is rejected.
	symlinkSync(outside, join(root, "escape-dir"));
	assert.throws(() => checkWithinRoot(root, join(root, "escape-dir", "keep.txt")), OutsideRootError);
	assert.throws(() => makeParentsWithinRoot(root, join(root, "escape-dir", "sub", "a.txt")), OutsideRootError);
	assert.throws(() => safeRemove(root, join(root, "escape-dir", "keep.txt")), OutsideRootError);
	assert.equal(readFileSync(secretFile, "utf8"), "DO_NOT_TOUCH");

	// Leaf symlink is unlinked or replaced without touching external target!
	const leafLink = join(root, "leaf-link.txt");
	symlinkSync(secretFile, leafLink);
	safeWriteBytes(root, leafLink, Buffer.from("REPLACED_LOCALLY", "utf8"));
	assert.equal(lstatSync(leafLink).isSymbolicLink(), false);
	assert.equal(readFileSync(leafLink, "utf8"), "REPLACED_LOCALLY");
	assert.equal(readFileSync(secretFile, "utf8"), "DO_NOT_TOUCH");

	const dirWithInnerLink = join(root, "nested");
	mkdirSync(dirWithInnerLink, { recursive: true });
	symlinkSync(outside, join(dirWithInnerLink, "dir-link"));
	symlinkSync(secretFile, join(dirWithInnerLink, "file-link"));
	safeRemove(root, dirWithInnerLink);
	assert.equal(existsSync(dirWithInnerLink), false);
	assert.equal(readFileSync(secretFile, "utf8"), "DO_NOT_TOUCH");

	// trashSession refuses a symlinked session directory.
	const sessionsDir = join(ws.home, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	const fakeSessionTarget = join(outside, "external-session");
	mkdirSync(fakeSessionTarget, { recursive: true });
	const symlinkSessionId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	symlinkSync(fakeSessionTarget, join(sessionsDir, symlinkSessionId));
	await assert.rejects(() => trashSession(join(sessionsDir, symlinkSessionId), ws.home), OutsideRootError);
	assert.equal(existsSync(join(fakeSessionTarget, ".trashed-at")), false);

	// CLI gc skips symlinked session dirs and symlinked log/outputs entries.
	const realSess = createSession({ cwd: ws.workdir, homeDir: ws.home, surface: "headless" });
	const outputsDir = join(realSess.dir, "log", "outputs");
	mkdirSync(outputsDir, { recursive: true });
	const oldLog = join(outputsDir, "0001_bash.log");
	writeFileSync(oldLog, "old tool log", "utf8");
	const oldDate = new Date(Date.now() - 45 * 86_400_000);
	utimesSync(oldLog, oldDate, oldDate);
	const linkedLog = join(outputsDir, "0002_bash.log");
	symlinkSync(secretFile, linkedLog);
	utimesSync(realSess.dir, oldDate, oldDate);

	execFileSync(process.execPath, [CLI_BIN, "gc", "--days", "7", "--yes"], {
		env: { ...process.env, FREEHANDTS_HOME: ws.home },
		encoding: "utf8",
	});
	assert.equal(existsSync(oldLog), false, "expired regular output log should be cleaned");
	assert.equal(readFileSync(secretFile, "utf8"), "DO_NOT_TOUCH", "symlink target must remain untouched by gc");

	// Snapshots unlinks a leaf symlink when restoring a regular file without modifying the symlink target.
	execFileSync("git", ["init", "-q"], { cwd: ws.workdir });
	const trackedFile = join(ws.workdir, "doc.txt");
	writeFileSync(trackedFile, "original-content\n", "utf8");
	const snaps = new Snapshots({ sessionDir: realSess.dir, workdir: ws.workdir, homeDir: ws.home });
	const cp1 = await snaps.checkpoint("before symlink");
	assert.ok(cp1);
	rmSync(trackedFile);
	symlinkSync(secretFile, trackedFile);
	await snaps.checkpoint("after symlink");
	await snaps.restoreTo(cp1, { requireEnd: false, force: true });
	assert.equal(lstatSync(trackedFile).isSymbolicLink(), false);
	assert.equal(readFileSync(trackedFile, "utf8"), "original-content\n");
	assert.equal(readFileSync(secretFile, "utf8"), "DO_NOT_TOUCH");
});

test("Local image attachments freeze into image-blobs, replay after deletion, enforce boundaries, and survive convert/fork/export", async (t) => {
	const ws = makeWorkspace("fht-img-blobs-");
	t.after(ws.clean);

	const sessionDir = join(ws.home, "sessions", "11111111111111111111111111111111");
	mkdirSync(join(sessionDir, "images"), { recursive: true });

	const workPng = join(ws.workdir, "chart.png");
	const sessionGif = join(sessionDir, "images", "anim.gif");
	const fakePng = join(ws.workdir, "error-page.png");
	const bigPng = join(ws.workdir, "oversized.png");
	const outsidePng = join(homedir(), ".fht-nonexistent-outside-root-test.png");
	const symlinkEscape = join(ws.workdir, "escape.png");

	writeFileSync(workPng, VALID_PNG);
	writeFileSync(sessionGif, VALID_GIF);
	writeFileSync(fakePng, "<html>not an image</html>", "utf8");
	writeFileSync(bigPng, Buffer.concat([VALID_PNG, Buffer.alloc(4096)]));
	symlinkSync("/etc/hosts", symlinkEscape);

	const expectedSha = createHash("sha256").update(VALID_PNG).digest("hex");
	const expectedGifSha = createHash("sha256").update(VALID_GIF).digest("hex");

	const rawItems: JsonObject[] = [
		{
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: `Plain text path ${outsidePng} must never be interpreted as an image.` },
				{ type: "input_image", image_url: "chart.png", detail: "high" },
				{ type: "input_image", image_url: pathToFileURL(sessionGif).href },
				{ type: "input_image", image_url: outsidePng },
				{ type: "input_image", image_url: "escape.png" },
				{ type: "input_image", image_url: "error-page.png" },
				{ type: "input_image", image_url: "oversized.png" },
				{ type: "input_image", image_url: "https://example.invalid/remote.png" },
			],
		},
		{
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "chart.png" }],
		},
	];

	const captured = captureLocalImages(rawItems, {
		provider: "openai-responses",
		sessionDir,
		workdir: ws.workdir,
		imageMaxBytes: 1024,
	});

	const parts = (captured[0]!["content"] as JsonObject[]);
	assert.equal(parts[0]!["text"], `Plain text path ${outsidePng} must never be interpreted as an image.`);
	assert.deepEqual(parts[1], {
		type: "input_image",
		image_url: `${IMAGE_SNAPSHOT_PREFIX}${expectedSha}`,
		detail: "high",
	});
	assert.deepEqual(parts[2], {
		type: "input_image",
		image_url: `${IMAGE_SNAPSHOT_PREFIX}${expectedGifSha}`,
	});
	assert.match(String(parts[3]!["text"]), /^\[harness\] image not sent: .*outside/);
	assert.match(String(parts[4]!["text"]), /^\[harness\] image not sent: .*outside/);
	assert.match(String(parts[5]!["text"]), /^\[harness\] image not sent: not a supported PNG, JPEG, GIF or WEBP image\./);
	assert.match(String(parts[6]!["text"]), /^\[harness\] image not sent: image is too large\./);
	assert.deepEqual(parts[7], { type: "input_image", image_url: "https://example.invalid/remote.png" });

	// Modify and delete original files — frozen snapshot still expands to exact original bytes!
	writeFileSync(workPng, "corrupted later", "utf8");
	rmSync(workPng);
	rmSync(sessionGif);

	const expandedResponses = expandOutgoingImages([captured[0]!], "openai-responses", sessionDir);
	const outParts = expandedResponses[0]!["content"] as JsonObject[];
	assert.equal(outParts[1]!["image_url"], `data:image/png;base64,${VALID_PNG.toString("base64")}`);
	assert.equal(outParts[2]!["image_url"], `data:image/gif;base64,${VALID_GIF.toString("base64")}`);

	// Cross-provider conversions keep the short freehand-image:<sha256> reference across all 5 providers!
	const cleanUserItem: JsonObject = {
		type: "message",
		role: "user",
		content: [
			{ type: "input_text", text: "Review diagram" },
			{ type: "input_image", image_url: `${IMAGE_SNAPSHOT_PREFIX}${expectedSha}` },
		],
	};
	for (const targetProvider of ["openai-chat", "anthropic", "gemini", "copilot", "openai-responses"] as const) {
		const converted = convertTranscript([cleanUserItem], "openai-responses", targetProvider);
		assert.ok(converted && converted.length === 1);
		assert.ok(
			JSON.stringify(converted).includes(`${IMAGE_SNAPSHOT_PREFIX}${expectedSha}`),
			`${targetProvider} conversion must preserve snapshot reference without base64 bloat`,
		);
		const wire = expandOutgoingImages(converted, targetProvider, sessionDir);
		assert.equal(
			JSON.stringify(wire).includes(IMAGE_SNAPSHOT_PREFIX),
			false,
			`${targetProvider} outgoing payload must expand snapshot reference`,
		);
		assert.ok(JSON.stringify(wire).includes(VALID_PNG.toString("base64")));

		// History inline extraction & HTML export resolve snapshot bytes for every provider format!
		const extracted = extractInlineImagesFromUserItem(converted[0]!, sessionDir);
		assert.equal(extracted.length, 1);
		assert.equal(Buffer.from(extracted[0]!.bytes).equals(VALID_PNG), true);

		const inlineImgs = readTranscriptInlineImages(converted[0]!, 1024 * 1024, sessionDir);
		assert.equal(inlineImgs.length, 1);
		assert.equal(inlineImgs[0]!.mimeType, "image/png");
	}

	// Fork & branch copy image-blobs/ and HTML export embeds the frozen image.
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({ ...DEFAULT_CONFIG, workdir: ws.workdir }),
		"utf8",
	);
	writeFileSync(join(sessionDir, "prompt.md"), "Prompt", "utf8");
	writeFileSync(
		join(sessionDir, "transcript.json"),
		JSON.stringify({
			items: [
				cleanUserItem,
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Looks good." }] },
			],
		}),
		"utf8",
	);
	mkdirSync(join(sessionDir, "log"), { recursive: true });
	writeFileSync(
		join(sessionDir, "log", "journal.jsonl"),
		[
			JSON.stringify({ ts: 100, turn: 0, kind: "user", text: "Review diagram", images: 1 }),
			JSON.stringify({ ts: 101, turn: 1, kind: "assistant", text: "Looks good." }),
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(
		join(sessionDir, "messages.json"),
		JSON.stringify([{ items: 0, commit: null, text: "Review diagram", time: 100, pictures: [] }]),
		"utf8",
	);
	mkdirSync(join(sessionDir, ".state"), { recursive: true });
	const sha = createHash("sha256").update(readFileSync(join(sessionDir, "transcript.json"))).digest("hex");
	writeFileSync(
		join(sessionDir, ".state", "meta.json"),
		JSON.stringify({ turn: 1, t0: 100, status: "idle", transcript_sha: sha, cost_usd: 0, cost_known: true }),
		"utf8",
	);

	const forkedDir = forkSession(sessionDir, { homeDir: ws.home });
	assert.equal(existsSync(join(forkedDir, IMAGE_SNAPSHOT_DIRECTORY, expectedSha)), true);
	assert.equal(
		readImageSnapshotBytes(forkedDir, `${IMAGE_SNAPSHOT_PREFIX}${expectedSha}`).bytes.equals(VALID_PNG),
		true,
	);

	const opened = FreehandSession.open({ sessionDir, homeDir: ws.home });
	const branched = await opened.branch(0);
	assert.equal(existsSync(join(branched.sessionDir, IMAGE_SNAPSHOT_DIRECTORY, expectedSha)), true);

	const html = exportSessionHtml(forkedDir);
	assert.ok(html.includes(`data:image/png;base64,${VALID_PNG.toString("base64")}`));

	// storeImageSnapshot is idempotent on identical bytes.
	assert.equal(storeImageSnapshot(sessionDir, VALID_PNG), `${IMAGE_SNAPSHOT_PREFIX}${expectedSha}`);

	// POSIX literal backslash in a filename inside workdir is accepted and snapshotted cleanly,
	// while a symlinked or mid-authorization-swapped sessionDir cannot redirect reads outside the pinned session handle.
	if (process.platform !== "win32") {
		const backslashName = "diagram\\rev1.png";
		const backslashFile = join(ws.workdir, backslashName);
		writeFileSync(backslashFile, VALID_PNG);
		const backslashBytes = readLocalImageBytes(backslashName, ws.workdir, { sessionDir });
		assert.equal(backslashBytes.equals(VALID_PNG), true);

		const outsideSecretDir = join(ws.root, "outside-session-swap");
		mkdirSync(join(outsideSecretDir, "images"), { recursive: true });
		writeFileSync(join(outsideSecretDir, "images", "swap.png"), VALID_PNG);

		const symlinkSession = join(ws.home, "sessions", "symlink-session");
		symlinkSync(outsideSecretDir, symlinkSession);
		assert.throws(
			() => readLocalImageBytes(join(symlinkSession, "images", "swap.png"), ws.workdir, { sessionDir: symlinkSession }),
			/outside the working, attachment and temporary directories/i,
		);

		const swapSession = join(ws.home, "sessions", "pinned-swap-session");
		mkdirSync(join(swapSession, "images"), { recursive: true });
		// Note: `swap.png` exists ONLY in `outsideSecretDir/images/swap.png`, NOT in `swapSession/images/swap.png`!
		const targetInsideSwap = join(swapSession, "images", "swap.png");
		assert.throws(
			() =>
				readLocalImageBytes(targetInsideSwap, ws.workdir, {
					sessionDir: swapSession,
					allowLocalImage: () => {
						rmSync(swapSession, { recursive: true, force: true });
						symlinkSync(outsideSecretDir, swapSession);
						return true;
					},
				}),
			/does not exist or is not a regular file|outside/i,
			"replacing sessionDir during authorization must not escape the pinned session directory descriptor",
		);
	}
});

test("Copilot active prompt window, imported context tokens, unbilled statusLine tool estimate, and aimlapi preset work end-to-end", async (t) => {
	const ws = makeWorkspace("fht-copilot-win-");
	t.after(ws.clean);

	// 1. Verify aimlapi preset placement & metadata.
	const serviceKeys = Object.keys(SERVICES);
	assert.equal(serviceKeys[serviceKeys.indexOf("openrouter") + 1], "aimlapi");
	assert.deepEqual(SERVICES["aimlapi"], {
		label: "AI/ML API",
		provider: "openai-chat",
		api_key_env: "AIMLAPI_API_KEY",
		api_base: "https://api.aimlapi.com/v1",
		model: "anthropic/claude-opus-5.5",
	});
	const aimlLogin = LOGIN_SERVICES["aimlapi"];
	assert.ok(aimlLogin && "api_key_env" in aimlLogin);
	assert.equal(aimlLogin.api_key_env, "AIMLAPI_API_KEY");

	// 2. modelChanges skips catalog lookup for copilot + "auto".
	const autoChanges = modelChanges({ provider: "copilot", model: "gpt-5.4" }, "auto", ws.home);
	assert.equal(autoChanges["context_window"], null);

	// 3. Install fake Copilot SDK emitting usage_info + metadata.getContextAttribution + tool call on turn 1.
	installFakeCopilotSdk(
		ws.home,
		[
			"let callCount = 0;",
			"export const RuntimeConnection = { forSpawnedStdio: (opts) => ({ kind: 'spawned-stdio', ...opts }) };",
			"export class CopilotClient {",
			"  async getAuthStatus() { return { isAuthenticated: true, login: 'octocat' }; }",
			"  async listModels() { return []; }",
			"  async createSession() {",
			"    const handlers = [];",
			"    const emit = (ev) => { for (const fn of [...handlers]) fn(ev); };",
			"    return {",
			"      sessionId: 'copilot-win-sess',",
			"      on(fn) { handlers.push(fn); return () => {}; },",
			"      async abort() {},",
			"      rpc: {",
			"        managedSettings: {",
			"          async refresh() { return { failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, source: 'none' }; },",
			"        },",
			"        history: { async importConversation() {} },",
			"        metadata: {",
			"          async getContextAttribution() {",
			"            return {",
			"              contextAttribution: {",
			"                promptTokenLimit: callCount === 0 ? 128000 : 200000,",
			"                totalTokens: callCount === 0 ? 14200 : 16800,",
			"              },",
			"            };",
			"          },",
			"        },",
			"        async sendMessages() {",
			"          callCount += 1;",
			"          emit({ type: 'assistant.turn_start', data: { turnId: String(callCount) } });",
			"          emit({ type: 'session.usage_info', agentId: 'sub-1', data: { tokenLimit: 16000, currentTokens: 999 } });",
			"          emit({ type: 'session.usage_info', data: { tokenLimit: callCount === 1 ? 136000 : 220000, currentTokens: 12000 } });",
			"          if (callCount === 1) {",
			"            emit({",
			"              type: 'assistant.message',",
			"              data: {",
			"                messageId: 'm-1',",
			"                content: '',",
			"                toolRequests: [{ toolCallId: 'call_1', name: 'bash', arguments: JSON.stringify({ command: \"printf '%0400d' 0\", description: 'Emit 400 chars' }) }],",
			"              },",
			"            });",
			"            emit({ type: 'assistant.usage', data: { model: 'claude-sonnet-4.5', inputTokens: 500, outputTokens: 40, finishReason: 'tool_calls' } });",
			"            emit({ type: 'session.error', data: { errorType: 'max_tool_turns', message: 'limit reached' } });",
			"          } else {",
			"            emit({ type: 'assistant.message', data: { messageId: 'm-2', content: 'All done.', toolRequests: [] } });",
			"            emit({ type: 'assistant.usage', data: { model: 'claude-sonnet-4.5', inputTokens: 620, outputTokens: 15, finishReason: 'stop' } });",
			"            emit({ type: 'session.idle', data: {} });",
			"          }",
			"          return { messageIds: [] };",
			"        },",
			"      },",
			"    };",
			"  }",
			"  async deleteSession() {}",
			"  async stop() { return []; }",
			"  async forceStop() {}",
			"}",
		].join("\n"),
	);
	mkdirSync(copilotStoragePath(ws.home), { recursive: true });
	writeFileSync(join(copilotStoragePath(ws.home), "fixture-account.json"), "{}", "utf8");

	const sessionDir = join(ws.home, "sessions", "copilotwin1");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "copilot",
			api_base: COPILOT_ENDPOINT,
			model: "auto",
			context_window: 160_000,
			workdir: ws.workdir,
		}),
		"utf8",
	);
	writeFileSync(join(sessionDir, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(sessionDir, "task.md"), "Check Copilot active window", "utf8");

	const prevToken = process.env["COPILOT_GITHUB_TOKEN"];
	process.env["COPILOT_GITHUB_TOKEN"] = "ghu_test_token";
	t.after(() => {
		if (prevToken === undefined) delete process.env["COPILOT_GITHUB_TOKEN"];
		else process.env["COPILOT_GITHUB_TOKEN"] = prevToken;
	});

	const agent = new Agent({ sessionDir, homeDir: ws.home, logToStderr: false });
	assert.equal(await agent.runHeadless(), 0);
	assert.equal(agent.meta.status, "done");

	// Turn 1 reported promptTokenLimit=128000 (< 160000 ceiling); turn 2 reported 200000 (clamped to 160000 ceiling!).
	assert.deepEqual(agent.meta.copilot_window, { model: "auto", limit: 200_000 });
	assert.equal(agent.cfg.context_window, 160_000);
	assert.equal(agent.meta.last_context_tokens, 16_800);
	assert.equal(agent.meta.cost_usd, 0, "Copilot turns must not accrue token-rate dollar billing");

	// config.json on disk must NOT have been mutated when active window changed!
	const diskCfg = JSON.parse(readFileSync(join(sessionDir, "config.json"), "utf8")) as JsonObject;
	assert.equal(diskCfg["context_window"], 160_000);

	// Mid-turn statusLine note after tool execution included contextEst > 14200 and did not show $ cost.
	const statusNotes = agent.items.filter(
		(it) => it["role"] === "user" && typeof it["content"] === "string" && String(it["content"]).startsWith("[harness] turn "),
	);
	assert.equal(statusNotes.length, 2);
	const noteText = String(statusNotes[0]!["content"]);
	assert.match(noteText, /context 14,2[1-9]\d \/ 128,000 tokens/);
	assert.equal(noteText.includes("$"), false);

	// effectiveContextWindow respects smaller configured ceiling or uses reported limit when config has null window.
	assert.equal(
		effectiveContextWindow({ provider: "copilot", model: "auto", context_window: null }, agent.meta),
		200_000,
	);
	assert.equal(
		effectiveContextWindow({ provider: "copilot", model: "auto", context_window: 100_000 }, agent.meta),
		100_000,
	);
	assert.equal(
		effectiveContextWindow({ provider: "copilot", model: "gpt-5.4", context_window: null }, agent.meta),
		null,
	);

	// Copilot auto skips catalog lookup in modelEfforts too, and CopilotProvider preserves reloaded ceiling.
	mkdirSync(join(ws.home, "cache"), { recursive: true });
	writeFileSync(
		join(ws.home, "cache", "models.json"),
		JSON.stringify({
			efforts: {
				[COPILOT_ENDPOINT]: { auto: ["low"] },
			},
		}),
		"utf8",
	);
	assert.deepEqual(modelEfforts({ provider: "copilot", model: "auto" }, "auto", ws.home), [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);

	const cp = new CopilotProvider();
	const cfg1 = parseAgentConfig({
		...DEFAULT_CONFIG,
		provider: "copilot",
		api_base: COPILOT_ENDPOINT,
		model: "auto",
		context_window: 160_000,
	});
	cp.applyWindow({
		cfg: cfg1,
		meta: { ...agent.meta, copilot_window: { model: "auto", limit: 128_000 } },
		configuredContextWindow: 160_000,
	});
	assert.equal(cfg1.context_window, 128_000);
	const cfg2 = parseAgentConfig({
		...DEFAULT_CONFIG,
		provider: "copilot",
		api_base: COPILOT_ENDPOINT,
		model: "auto",
		context_window: 128_000,
	});
	cp.applyWindow({
		cfg: cfg2,
		meta: { ...agent.meta, copilot_window: { model: "auto", limit: 200_000 } },
		configuredContextWindow: 128_000,
	});
	assert.equal(cfg2.context_window, 128_000, "explicit reloaded 128k ceiling must not revert to 160k");
});

test("Hardened session cleanup, linked roots, GC failure accounting, C1-sanitized MCP redirects, and provider image/keepalive guards", async (t) => {
	const ws = makeWorkspace("fht-hardened-guards-");
	t.after(ws.clean);

	// 1. Canonicalized paths returned under a symlinked root re-validate cleanly and safeWriteBytes succeeds.
	const realTargetRoot = join(ws.root, "real-root");
	const linkedRoot = join(ws.root, "linked-root");
	mkdirSync(realTargetRoot, { recursive: true });
	symlinkSync(realTargetRoot, linkedRoot);
	const canonicalChild = checkWithinRoot(linkedRoot, join(linkedRoot, "sub", "item.txt"));
	assert.equal(checkWithinRoot(linkedRoot, canonicalChild), canonicalChild);
	// 1b. Handle-relative safeWriteBytes refuses ancestor replacement inside onBeforeMutate without touching external target.
	const swapOutside = join(ws.root, "swap-outside");
	mkdirSync(swapOutside, { recursive: true });
	writeFileSync(join(swapOutside, "item.txt"), "UNTOUCHED_EXTERNAL", "utf8");
	assert.throws(
		() =>
			safeWriteBytes(realTargetRoot, join(realTargetRoot, "race-sub", "item.txt"), Buffer.from("attack", "utf8"), {
				onBeforeMutate: () => {
					rmSync(join(realTargetRoot, "race-sub"), { recursive: true, force: true });
					symlinkSync(swapOutside, join(realTargetRoot, "race-sub"));
				},
			}),
		OutsideRootError,
	);
	assert.equal(readFileSync(join(swapOutside, "item.txt"), "utf8"), "UNTOUCHED_EXTERNAL");
	rmSync(join(realTargetRoot, "race-sub"), { force: true });

	// 1c. Rename-only parent mutation inside onBeforeMutate is refused AND unlinks the staged temp file inside the moved directory!
	const renameSub = join(realTargetRoot, "rename-only-sub");
	const movedSub = join(realTargetRoot, "rename-only-moved");
	assert.throws(
		() =>
			safeWriteBytes(realTargetRoot, join(renameSub, "item.txt"), Buffer.from("STAGED_SECRET_PAYLOAD", "utf8"), {
				onBeforeMutate: () => {
					renameSync(renameSub, movedSub);
				},
			}),
		OutsideRootError,
	);
	assert.equal(existsSync(renameSub), false);
	assert.deepEqual(readdirSync(movedSub), [], "moved staging parent directory must be completely empty with zero leftover .fht-safe-*.tmp");

	// 1d. Nested callback write under a symlinked root alias resolves the root once and writes strictly under the resolved root.
	const nestedViaAlias = join(linkedRoot, "once-parent", "nested", "ok.txt");
	let aliasCallbackRan = false;
	safeWriteBytes(linkedRoot, nestedViaAlias, Buffer.from("SINGLE_ROOT_RES", "utf8"), {
		onBeforeMutate: () => {
			aliasCallbackRan = true;
		},
	});
	assert.equal(aliasCallbackRan, true);
	assert.equal(readFileSync(join(realTargetRoot, "once-parent", "nested", "ok.txt"), "utf8"), "SINGLE_ROOT_RES");

	// 2. trashSession replaces a symlinked .trashed-at without truncating external target, and cleans UI dirs under linked home.
	const outsideDir = join(ws.root, "outside");
	mkdirSync(outsideDir, { recursive: true });
	const precious = join(outsideDir, "precious.txt");
	writeFileSync(precious, "KEEP_ALL_BYTES", "utf8");

	const linkedHome = join(ws.root, "linked-home");
	symlinkSync(ws.home, linkedHome);
	const sTrash = createSession({ cwd: ws.workdir, homeDir: linkedHome, surface: "headless" });
	const obsDir = sessionObservationDirectory(sTrash.dir, linkedHome, true);
	writeFileSync(join(obsDir, "live.jsonl"), "{}\n", "utf8");
	symlinkSync(precious, join(sTrash.dir, ".trashed-at"));
	const trashedPath = await trashSession(sTrash.dir, linkedHome);
	assert.equal(readFileSync(precious, "utf8"), "KEEP_ALL_BYTES", "symlinked .trashed-at target must not be truncated");
	assert.equal(lstatSync(join(trashedPath, ".trashed-at")).isSymbolicLink(), false);
	assert.equal(existsSync(obsDir), false, "UI observation state must be removed even via symlinked home path");

	// 3. CLI `sessions delete` refuses active locked sessions and refuses symlinked trace/ directories.
	const sLocked = createSession({ cwd: ws.workdir, homeDir: ws.home, surface: "headless" });
	await withFileLock(join(sLocked.dir, ".state", "session.lock"), async () => {
		const res = spawnSync(process.execPath, [CLI_BIN, "sessions", "delete", sLocked.id], {
			env: { ...process.env, FREEHANDTS_HOME: ws.home },
			encoding: "utf8",
		});
		assert.notEqual(res.status, 0, "deleting an actively locked session must fail");
		assert.equal(existsSync(sLocked.dir), true);
	});

	const externalTraces = join(outsideDir, "external-traces");
	mkdirSync(join(externalTraces, sLocked.id), { recursive: true });
	writeFileSync(join(externalTraces, sLocked.id, "call.json"), "EXTERNAL_TRACE", "utf8");
	symlinkSync(externalTraces, join(ws.home, "trace"));
	const symlinkTraceDel = spawnSync(process.execPath, [CLI_BIN, "sessions", "delete", sLocked.id], {
		env: { ...process.env, FREEHANDTS_HOME: ws.home },
		encoding: "utf8",
	});
	assert.notEqual(symlinkTraceDel.status, 0, "symlinked trace directory must be refused");
	assert.equal(readFileSync(join(externalTraces, sLocked.id, "call.json"), "utf8"), "EXTERNAL_TRACE");
	rmSync(join(ws.home, "trace"));

	// 4. CLI `gc` fails with exit 1, reports Freed 0 B, and preserves trace when expired trash removal fails
	//    (deterministic injection portable across root/containers + POSIX mode 0555 integration when enforced).
	const gcHome = join(ws.root, "gc-home");
	mkdirSync(join(gcHome, "trash", "stuck-sess"), { recursive: true });
	mkdirSync(join(gcHome, "trace", "stuck-sess"), { recursive: true });
	writeFileSync(join(gcHome, "trash", "stuck-sess", "payload.bin"), Buffer.alloc(2048, 7));
	writeFileSync(join(gcHome, "trace", "stuck-sess", "trace.json"), "{}", "utf8");
	const ancient = new Date(Date.now() - 60 * 86_400_000);
	writeFileSync(join(gcHome, "trash", "stuck-sess", ".trashed-at"), "", "utf8");
	utimesSync(join(gcHome, "trash", "stuck-sess", ".trashed-at"), ancient, ancient);

	let gcStdout = "";
	const captureOut = new Writable({
		write(chunk, _enc, cb) {
			gcStdout += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
			cb();
		},
	});
	const injectedGcCode = await runCli(["gc", "--days", "7", "--yes"], {
		cwd: ws.workdir,
		homeDir: gcHome,
		stdout: captureOut,
		stderr: captureOut,
		removePathImpl: () => {
			throw Object.assign(new Error("EACCES: simulated unremovable entry"), { code: "EACCES" });
		},
	});
	assert.equal(injectedGcCode, 1);
	assert.match(gcStdout, /could not remove trash\/stuck-sess/);
	assert.doesNotMatch(gcStdout, /removed trash\/stuck-sess/);
	assert.match(gcStdout, /Freed 0 B\./);
	assert.equal(
		existsSync(join(gcHome, "trace", "stuck-sess", "trace.json")),
		true,
		"trace of unremoved trash session must not be treated as orphaned",
	);

	// Also verify real subprocess POSIX 0555 permission failure whenever the OS enforces read-only parent directories for current uid.
	const probeRo = join(ws.root, "ro-probe");
	mkdirSync(probeRo, { recursive: true });
	writeFileSync(join(probeRo, "p"), "1", "utf8");
	chmodSync(probeRo, 0o555);
	let enforcesRoMode = false;
	try {
		rmSync(join(probeRo, "p"));
	} catch {
		enforcesRoMode = true;
	} finally {
		chmodSync(probeRo, 0o700);
		rmSync(probeRo, { recursive: true, force: true });
	}
	if (enforcesRoMode) {
		chmodSync(join(gcHome, "trash"), 0o555);
		t.after(() => {
			try { chmodSync(join(gcHome, "trash"), 0o700); } catch {}
		});
		const gcRes = spawnSync(process.execPath, [CLI_BIN, "gc", "--days", "7", "--yes"], {
			env: { ...process.env, FREEHANDTS_HOME: gcHome },
			encoding: "utf8",
		});
		chmodSync(join(gcHome, "trash"), 0o700);
		assert.equal(gcRes.status, 1);
		assert.match(gcRes.stdout, /Freed 0 B\./);
	}

	// 5. MCP redirect error strips C1 control characters from Location header.
	const c1Server = createServer((_req, res) => {
		res.writeHead(307, { Location: "https://evil.invalid/\x9b31mspoof" });
		res.end();
	});
	c1Server.listen(0, "127.0.0.1");
	await once(c1Server, "listening");
	const c1Addr = c1Server.address();
	assert.ok(c1Addr && typeof c1Addr !== "string");
	t.after(() => new Promise<void>((done) => c1Server.close(() => done())));
	await assert.rejects(
		() => new McpClient({ url: `http://127.0.0.1:${c1Addr.port}/mcp` }, 3_000).connect(),
		(err: unknown) => err instanceof McpError && !/[\x80-\x9f]/.test(err.message),
	);

	// 6. Direct Anthropic post & keepalive reject HTTP redirects, ignore assistant path blocks, and enforce budget/persistence/shared break-even.
	let redirectTargetHits = 0;
	const redirectTarget = createServer((_req, res) => {
		redirectTargetHits += 1;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end("{}");
	});
	redirectTarget.listen(0, "127.0.0.1");
	await once(redirectTarget, "listening");
	const rtAddr = redirectTarget.address();
	assert.ok(rtAddr && typeof rtAddr !== "string");
	t.after(() => new Promise<void>((done) => redirectTarget.close(() => done())));

	const anthropicRedirector = createServer((_req, res) => {
		res.writeHead(307, { Location: `http://127.0.0.1:${rtAddr.port}/v1/messages` });
		res.end();
	});
	anthropicRedirector.listen(0, "127.0.0.1");
	await once(anthropicRedirector, "listening");
	const arAddr = anthropicRedirector.address();
	assert.ok(arAddr && typeof arAddr !== "string");
	t.after(() => new Promise<void>((done) => anthropicRedirector.close(() => done())));

	const ap = new AnthropicProvider();
	const makeSendCtx = (apiBase: string, items: readonly JsonObject[]) => ({
		cfg: parseAgentConfig({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: apiBase,
			auth: "none",
			stream: false,
			workdir: ws.workdir,
		}),
		prompt: "Sys",
		items,
		tools: [],
		homeDir: ws.home,
		sessionId: "1234567890abcdef1234567890abcdef",
		token: null,
		credentialKind: "none" as const,
		signal: new AbortController().signal,
		steerable: false,
		wsDisabled: false,
		requestEnds: [] as number[],
		noStreamOptions: false,
		setNoStreamOptions() {},
		updateRequestEnds() {},
		registerSteer() {},
		fallbackHttp() {},
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
		allowLocalImage: () => true,
	});
	await assert.rejects(() =>
		ap.send(makeSendCtx(`http://127.0.0.1:${arAddr.port}`, [{ role: "user", content: "hello" }])),
	);
	assert.equal(redirectTargetHits, 0, "Anthropic POST must never follow HTTP redirects");

	// Assistant message with legacy path image block must NOT read local file from disk;
	// Anthropic.user and Gemini.user preserve local input_image paths for captureLocalImages;
	// and expandOutgoingImages enforces lowered active imageMaxBytes cap.
	const imgPath = join(ws.workdir, "local-pic.png");
	writeFileSync(imgPath, VALID_PNG);
	const userParts = [
		{ type: "input_text" as const, text: "look" },
		{ type: "input_image" as const, image_url: "local-pic.png", detail: "auto" as const },
	];
	const anthUser = ap.user(userParts);
	const gemUser = new GeminiProvider().user(userParts);
	const anthSess = join(ws.home, "sessions", "anth-cap");
	const gemSess = join(ws.home, "sessions", "gem-cap");
	mkdirSync(anthSess, { recursive: true });
	mkdirSync(gemSess, { recursive: true });
	const capAnth = captureLocalImages([anthUser], { provider: "anthropic", sessionDir: anthSess, workdir: ws.workdir, imageMaxBytes: 4096 });
	const capGem = captureLocalImages([gemUser], { provider: "gemini", sessionDir: gemSess, workdir: ws.workdir, imageMaxBytes: 4096 });
	assert.ok(JSON.stringify(capAnth).includes(IMAGE_SNAPSHOT_PREFIX));
	assert.ok(JSON.stringify(capGem).includes(IMAGE_SNAPSHOT_PREFIX));

	const smallWire = expandOutgoingImages(capAnth, "anthropic", anthSess, 10);
	assert.match(JSON.stringify(smallWire), /image is too large/);

	// Symlinked `<sessionDir>/images` pointing outside must be rejected by handle-relative O_NOFOLLOW walk!
	const extImgDir = join(homedir(), `.fht-ext-img-test-${process.pid}`);
	mkdirSync(extImgDir, { recursive: true });
	t.after(() => rmSync(extImgDir, { recursive: true, force: true }));
	const extImgFile = join(extImgDir, "secret.png");
	writeFileSync(extImgFile, VALID_PNG);
	const symImgSess = join(ws.home, "sessions", "sym-images-sess");
	mkdirSync(symImgSess, { recursive: true });
	symlinkSync(extImgDir, join(symImgSess, "images"));
	const symAttempt = captureLocalImages(
		[
			{
				type: "message",
				role: "user",
				content: [{ type: "input_image", image_url: join(symImgSess, "images", "secret.png") }],
			},
		],
		{ provider: "openai-responses", sessionDir: symImgSess, workdir: ws.workdir },
	);
	assert.match(JSON.stringify(symAttempt), /image not sent: .*outside/);

	let seenMessagesOnWire: unknown = null;
	const inspectServer = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
		seenMessagesOnWire = body["messages"];
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ id: "m1", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 2 } }));
	});
	inspectServer.listen(0, "127.0.0.1");
	await once(inspectServer, "listening");
	const isAddr = inspectServer.address();
	assert.ok(isAddr && typeof isAddr !== "string");
	t.after(() => new Promise<void>((done) => inspectServer.close(() => done())));

	await ap.send(
		makeSendCtx(`http://127.0.0.1:${isAddr.port}`, [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: [{ type: "image", path: "local-pic.png" }, { type: "text", text: "reply" }] },
			{ role: "user", content: "next" },
		]),
	);
	assert.equal(
		JSON.stringify(seenMessagesOnWire).includes(VALID_PNG.toString("base64")),
		false,
		"assistant image path block must never be materialized from disk",
	);

	// 7. Keepalive respects conservative max_cost_usd cap, persists spend mid-command, and shares break-even across 2 sequential bash calls.
	let keepCount = 0;
	const multiCmdServer = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
		if (body["max_tokens"] === 0) {
			keepCount += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `kp_${keepCount}`,
					model: "claude-opus-5-5",
					stop_reason: "max_tokens",
					content: [],
					// Return read usage ($0.020) exceeding 1 rewrite saving ($0.0192) so 1 refresh exhausts break-even!
					usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 100_000 },
				}),
			);
			return;
		}
		if (JSON.stringify(body["messages"]).includes("tool_result")) {
			writeAnthropicSse(res, {
				stop_reason: "end_turn",
				startUsage: { input_tokens: 10, cache_read_input_tokens: 4_000 },
				deltaUsage: { output_tokens: 5 },
				content: [{ type: "text", text: "Finished both." }],
			});
			return;
		}
		writeAnthropicSse(res, {
			stop_reason: "tool_use",
			startUsage: { input_tokens: 10, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 0 },
			deltaUsage: { output_tokens: 10 },
			content: [
				{ type: "tool_use", id: "t1", name: "bash", input: { command: "cmd1", description: "first" } },
				{ type: "tool_use", id: "t2", name: "bash", input: { command: "cmd2", description: "second" } },
			],
		});
	});
	multiCmdServer.listen(0, "127.0.0.1");
	await once(multiCmdServer, "listening");
	const mcAddr = multiCmdServer.address();
	assert.ok(mcAddr && typeof mcAddr !== "string");
	t.after(() => new Promise<void>((done) => multiCmdServer.close(() => done())));

	const sMulti = join(ws.home, "sessions", "multi-cmd");
	mkdirSync(sMulti, { recursive: true });
	let midCommandMetaKeepalives = 0;
	const inspectMidCommandBash: BashExecutor = {
		async execute(req: BashExecutionRequest): Promise<BashExecutionResult> {
			await new Promise((r) => setTimeout(r, 140));
			if (req.command === "cmd1") {
				const midMeta = JSON.parse(readFileSync(join(sMulti, ".state", "meta.json"), "utf8")) as JsonObject;
				midCommandMetaKeepalives = Number(midMeta["cache_keepalives"] ?? 0);
			}
			writeFileSync(req.outputFilePath, "ok\n", "utf8");
			return { exitCode: 0, killedByTimeout: false, durationSec: 0.14 };
		},
	};
	writeFileSync(
		join(sMulti, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${mcAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.05,
		}),
		"utf8",
	);
	writeFileSync(join(sMulti, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(sMulti, "task.md"), "Two commands", "utf8");
	const aMulti = new Agent({ sessionDir: sMulti, homeDir: ws.home, bashExecutor: inspectMidCommandBash, logToStderr: false });
	assert.equal(await aMulti.runHeadless(), 0);
	assert.equal(midCommandMetaKeepalives, 1, "keepalive usage must be persisted to meta.json before command finishes");
	assert.equal(keepCount, 1, "second command sharing the same wire request must not reset break-even allowance");

	// Tight max_cost_usd that covers initial turn + cache-read hit, but NOT a worst-case cache rewrite: must skip keepalive!
	keepCount = 0;
	const sCap = join(ws.home, "sessions", "tight-cap");
	mkdirSync(sCap, { recursive: true });
	writeFileSync(
		join(sCap, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${mcAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.05,
			max_cost_usd: 0.03,
		}),
		"utf8",
	);
	writeFileSync(join(sCap, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(sCap, "task.md"), "Tight dollar cap", "utf8");
	const aCap = new Agent({ sessionDir: sCap, homeDir: ws.home, bashExecutor: inspectMidCommandBash, logToStderr: false });
	await aCap.runHeadless();
	assert.equal(keepCount, 0, "keepalive must not fire when worst-case rewrite cost could breach max_cost_usd");

	// 8. Large inline image bytes do NOT suppress a profitable fully cached keepalive,
	//    discounted `long` pricing tiers cannot under-reserve a standard-tier rewrite,
	//    and a journaled keepalive (`seq`) before a crash is idempotently replayed once on resume!
	let bigImgKeepalives = 0;
	const bigImageDataUrl = `data:image/png;base64,${Buffer.concat([VALID_PNG, Buffer.alloc(120_000, 65)]).toString("base64")}`;
	const bigImgServer = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
		if (body["max_tokens"] === 0) {
			bigImgKeepalives += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `kp_big_${bigImgKeepalives}`,
					model: "claude-opus-5-5",
					stop_reason: "max_tokens",
					content: [],
					usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 10_000 },
				}),
			);
			return;
		}
		if (JSON.stringify(body["messages"]).includes("tool_result")) {
			writeAnthropicSse(res, {
				stop_reason: "end_turn",
				startUsage: { input_tokens: 10, cache_read_input_tokens: 10_000 },
				deltaUsage: { output_tokens: 5 },
				content: [{ type: "text", text: "Image turn done." }],
			});
			return;
		}
		writeAnthropicSse(res, {
			stop_reason: "tool_use",
			startUsage: { input_tokens: 0, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 0 },
			deltaUsage: { output_tokens: 10 },
			content: [{ type: "tool_use", id: "t_big", name: "bash", input: { command: "cmd_big", description: "slow" } }],
		});
	});
	bigImgServer.listen(0, "127.0.0.1");
	await once(bigImgServer, "listening");
	const biAddr = bigImgServer.address();
	assert.ok(biAddr && typeof biAddr !== "string");
	t.after(() => new Promise<void>((done) => bigImgServer.close(() => done())));

	// (a) Fully cached 10k-token turn with >160 KB base64 image refreshes profitably when unbudgeted!
	const sBigProfit = join(ws.home, "sessions", "big-img-profit");
	mkdirSync(sBigProfit, { recursive: true });
	writeFileSync(
		join(sBigProfit, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${biAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.05,
			cache_keepalive_max: 1,
		}),
		"utf8",
	);
	writeFileSync(join(sBigProfit, "prompt.md"), "Prompt", "utf8");
	const aBigProfit = new Agent({ sessionDir: sBigProfit, homeDir: ws.home, bashExecutor: inspectMidCommandBash, logToStderr: false });
	aBigProfit.start();
	await aBigProfit.submit("Inspect large image", [{ type: "input_image", image_url: bigImageDataUrl, detail: "auto" }]);
	assert.equal(bigImgKeepalives, 1, "base64 image byte length must not suppress a profitable cached refresh");

	// (b) Discounted `long` tier (`long_above: 10_500`, standard write $10/M, long write $0.50/M) with $0.12 cap
	//     ($0.10 spent on initial write -> $0.02 remaining < $0.10 standard rewrite) MUST reserve $0.10 and skip keepalive!
	bigImgKeepalives = 0;
	const sTierCap = join(ws.home, "sessions", "discounted-long-tier-cap");
	mkdirSync(sTierCap, { recursive: true });
	writeFileSync(
		join(sTierCap, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${biAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
			cache_keepalive_s: 0.05,
			max_cost_usd: 0.12,
			pricing_per_token: {
				input: 8 / 1e6,
				cached_input: 1 / 1e6,
				cache_write: 10 / 1e6,
				output: 10 / 1e6,
				long_above: 10_500,
				long: {
					input: 0.4 / 1e6,
					cached_input: 0.1 / 1e6,
					cache_write: 0.5 / 1e6,
					output: 1 / 1e6,
				},
			},
		}),
		"utf8",
	);
	writeFileSync(join(sTierCap, "prompt.md"), "Prompt", "utf8");
	const aTierCap = new Agent({ sessionDir: sTierCap, homeDir: ws.home, bashExecutor: inspectMidCommandBash, logToStderr: false });
	aTierCap.start();
	await aTierCap.submit("Inspect under discounted long tier", [{ type: "input_image", image_url: bigImageDataUrl, detail: "auto" }]);
	assert.equal(bigImgKeepalives, 0, "multi-tier reserve must account for standard-tier $0.10 rewrite even when wire bytes cross long_above");

	// (c) Crash right after `cache_keepalive` journal write (`seq: 2`) and before `meta.json` write replays once on loadState()!
	writeFileSync(
		join(sBigProfit, "log", "journal.jsonl"),
		readFileSync(join(sBigProfit, "log", "journal.jsonl"), "utf8") +
			JSON.stringify({
				ts: Date.now() / 1000,
				turn: 1,
				kind: "cache_keepalive",
				ok: true,
				seq: 2,
				hit: true,
				input_tokens: 0,
				cached_tokens: 10_000,
				cache_write_tokens: 0,
				output_tokens: 0,
				reasoning_tokens: 0,
				cost_usd: 0.002,
				raw_cost_usd: 0.002,
				cost_known: true,
			}) +
			"\n",
		"utf8",
	);
	const beforeReplayCost = aBigProfit.meta.cost_usd;
	const resumedAfterCrash = new Agent({ sessionDir: sBigProfit, homeDir: ws.home, logToStderr: false });
	assert.equal(resumedAfterCrash.loadState(), true);
	assert.equal(resumedAfterCrash.meta.cache_keepalives, 2);
	assert.equal(resumedAfterCrash.meta.cost_usd, Math.round((beforeReplayCost + 0.002) * 1e6) / 1e6);
	// Second reload is idempotent and does not double-bill seq 2!
	const reloadedAgain = new Agent({ sessionDir: sBigProfit, homeDir: ws.home, logToStderr: false });
	assert.equal(reloadedAgain.loadState(), true);
	assert.equal(reloadedAgain.meta.cache_keepalives, 2);
	assert.equal(reloadedAgain.meta.cost_usd, Math.round((beforeReplayCost + 0.002) * 1e6) / 1e6);

	// (d) Interrupted batch checkpoint recovery preserves BOTH the checkpoint's new model charge AND journaled keepalive spending:
	//     $1.00 pre-batch meta.json + $1.10 batch-checkpoint.jsonl + $0.002 journaled keepalive => $1.102!
	const sCpKeepalive = join(ws.home, "sessions", "cp-keepalive-recovery");
	mkdirSync(join(sCpKeepalive, ".state"), { recursive: true });
	mkdirSync(join(sCpKeepalive, "log"), { recursive: true });
	writeFileSync(
		join(sCpKeepalive, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${biAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
		}),
		"utf8",
	);
	writeFileSync(join(sCpKeepalive, "prompt.md"), "Prompt", "utf8");
	const prefixItem = { role: "user", content: "Run long build" };
	const digestItem = {
		role: "assistant",
		content: [{ type: "tool_use", id: "toolu_cp_1", name: "bash", input: { command: "echo ok" } }],
	};
	const preBatchTranscriptRaw = Buffer.from(`${JSON.stringify({ items: [prefixItem] }, null, 1)}\n`, "utf8");
	const preBatchSha = createHash("sha256").update(preBatchTranscriptRaw).digest("hex");
	writeFileSync(join(sCpKeepalive, "transcript.json"), preBatchTranscriptRaw);
	writeFileSync(
		join(sCpKeepalive, ".state", "meta.json"),
		JSON.stringify({
			turn: 1,
			t0: 100,
			status: "running",
			transcript_sha: preBatchSha,
			model_calls: 1,
			input_tokens: 1000,
			cached_tokens: 0,
			cache_write_tokens: 4000,
			output_tokens: 100,
			reasoning_tokens: 0,
			cost_usd: 1.0,
			cost_known: true,
			last_context_tokens: 5000,
			model_latency_s: 1.0,
			tool_calls: 0,
			bash_calls: 0,
		}),
		"utf8",
	);
	const cpFilePath = join(sCpKeepalive, ".state", BATCH_CHECKPOINT_FILENAME);
	writeBatchCheckpointStart(cpFilePath, {
		v: 1,
		kind: "batch_start",
		batch_id: "batch-keepalive-1",
		provider: "anthropic",
		base_transcript_sha: preBatchSha,
		prefix_items: [prefixItem],
		digest_items: [digestItem],
		call_ids: ["toolu_cp_1"],
		notes: [],
		meta: {
			turn: 2,
			model_calls: 2,
			input_tokens: 1200,
			cached_tokens: 4000,
			cache_write_tokens: 0,
			output_tokens: 200,
			reasoning_tokens: 0,
			cost_usd: 1.1,
			cost_known: true,
			last_context_tokens: 5400,
			model_latency_s: 2.0,
			tool_calls: 0,
			bash_calls: 0,
		},
	});
	appendBatchCheckpointResult(cpFilePath, {
		v: 1,
		kind: "tool_result",
		batch_id: "batch-keepalive-1",
		call_id: "toolu_cp_1",
		item: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_cp_1", content: "ok\n" }],
		},
		tool_calls: 1,
		bash_calls: 1,
	});
	writeFileSync(
		join(sCpKeepalive, "log", "journal.jsonl"),
		JSON.stringify({
			ts: Date.now() / 1000,
			turn: 2,
			kind: "cache_keepalive",
			ok: true,
			seq: 1,
			hit: true,
			input_tokens: 0,
			cached_tokens: 10_000,
			cache_write_tokens: 0,
			output_tokens: 0,
			reasoning_tokens: 0,
			cost_usd: 0.002,
			raw_cost_usd: 0.002,
			cost_known: true,
		}) + "\n",
		"utf8",
	);
	const cpAgent = new Agent({ sessionDir: sCpKeepalive, homeDir: ws.home, logToStderr: false });
	assert.equal(cpAgent.loadState(), true);
	assert.equal(cpAgent.meta.cost_usd, 1.002, "loadState replays seq 1 onto pre-batch $1.00 meta");
	cpAgent.start();
	await cpAgent.editSession(() => {});
	assert.equal(cpAgent.meta.model_calls, 2);
	assert.equal(cpAgent.meta.cache_keepalives, 1);
	assert.equal(cpAgent.meta.cache_keepalive_cost_usd, 0.002);
	assert.equal(cpAgent.meta.cached_tokens, 14_000, "checkpoint 4000 + keepalive 10000 cached tokens");
	assert.equal(cpAgent.meta.cost_usd, 1.102, "checkpoint $1.10 + keepalive $0.002 must recover to $1.102");

	// Reloading after checkpoint recovery stays idempotent at $1.102!
	const cpReloaded = new Agent({ sessionDir: sCpKeepalive, homeDir: ws.home, logToStderr: false });
	assert.equal(cpReloaded.loadState(), true);
	assert.equal(cpReloaded.meta.cost_usd, 1.102);
	assert.equal(cpReloaded.meta.cache_keepalives, 1);
	assert.equal(cpReloaded.meta.cache_keepalive_cost_usd, 0.002);

	// (e) >2 MiB of journal content between two keepalive refreshes ($0.002 + 100 cached tokens each) during an interrupted batch:
	//     both when meta.json already persisted $1.104 (2 refreshes) AND when meta.json stayed at pre-batch $1.00,
	//     checkpoint recovery preserves the exact $1.104 total, 2 refreshes ($0.004), and 4200 cached tokens!
	const largePaddingLine = JSON.stringify({ ts: 2, turn: 2, kind: "tool_call", call_id: "c1", args: "x".repeat(300_000) }) + "\n";
	const overTwoMibPadding = largePaddingLine.repeat(8); // ~2.4 MiB > 2 MiB
	const keepaliveLine = (seq: number) =>
		JSON.stringify({
			ts: Date.now() / 1000,
			turn: 2,
			kind: "cache_keepalive",
			ok: true,
			seq,
			hit: true,
			input_tokens: 0,
			cached_tokens: 100,
			cache_write_tokens: 0,
			output_tokens: 0,
			reasoning_tokens: 0,
			cost_usd: 0.002,
			raw_cost_usd: 0.002,
			cost_known: true,
		}) + "\n";

	for (const persistedIncludesCheckpoint of [true, false]) {
		const sLargeGap = join(ws.home, "sessions", persistedIncludesCheckpoint ? "cp-gap-persisted" : "cp-gap-prebatch");
		mkdirSync(join(sLargeGap, ".state"), { recursive: true });
		mkdirSync(join(sLargeGap, "log"), { recursive: true });
		writeFileSync(
			join(sLargeGap, "config.json"),
			JSON.stringify({
				...DEFAULT_CONFIG,
				provider: "anthropic",
				model: "claude-opus-5-5",
				api_base: `http://127.0.0.1:${biAddr.port}`,
				auth: "none",
				workdir: ws.workdir,
			}),
			"utf8",
		);
		writeFileSync(join(sLargeGap, "prompt.md"), "Prompt", "utf8");
		writeFileSync(join(sLargeGap, "transcript.json"), preBatchTranscriptRaw);
		writeFileSync(
			join(sLargeGap, ".state", "meta.json"),
			JSON.stringify(
				persistedIncludesCheckpoint
					? {
							turn: 2,
							t0: 100,
							status: "running",
							transcript_sha: preBatchSha,
							model_calls: 2,
							input_tokens: 1200,
							cached_tokens: 4200,
							cache_write_tokens: 0,
							output_tokens: 200,
							reasoning_tokens: 0,
							cost_usd: 1.104,
							cost_known: true,
							last_context_tokens: 5400,
							model_latency_s: 2.0,
							tool_calls: 0,
							bash_calls: 0,
							cache_keepalives: 2,
							cache_keepalive_cost_usd: 0.004,
						}
					: {
							turn: 1,
							t0: 100,
							status: "running",
							transcript_sha: preBatchSha,
							model_calls: 1,
							input_tokens: 1000,
							cached_tokens: 0,
							cache_write_tokens: 4000,
							output_tokens: 100,
							reasoning_tokens: 0,
							cost_usd: 1.0,
							cost_known: true,
							last_context_tokens: 5000,
							model_latency_s: 1.0,
							tool_calls: 0,
							bash_calls: 0,
						},
			),
			"utf8",
		);
		const gapCpPath = join(sLargeGap, ".state", BATCH_CHECKPOINT_FILENAME);
		writeBatchCheckpointStart(gapCpPath, {
			v: 1,
			kind: "batch_start",
			batch_id: "batch-gap-1",
			provider: "anthropic",
			base_transcript_sha: preBatchSha,
			prefix_items: [prefixItem],
			digest_items: [digestItem],
			call_ids: ["toolu_cp_1"],
			notes: [],
			meta: {
				turn: 2,
				model_calls: 2,
				input_tokens: 1200,
				cached_tokens: 4000,
				cache_write_tokens: 0,
				output_tokens: 200,
				reasoning_tokens: 0,
				cost_usd: 1.1,
				cost_known: true,
				last_context_tokens: 5400,
				model_latency_s: 2.0,
				tool_calls: 0,
				bash_calls: 0,
			},
		});
		appendBatchCheckpointResult(gapCpPath, {
			v: 1,
			kind: "tool_result",
			batch_id: "batch-gap-1",
			call_id: "toolu_cp_1",
			item: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "toolu_cp_1", content: "ok\n" }],
			},
			tool_calls: 1,
			bash_calls: 1,
		});
		writeFileSync(
			join(sLargeGap, "log", "journal.jsonl"),
			keepaliveLine(1) + overTwoMibPadding + keepaliveLine(2),
			"utf8",
		);
		const gapAgent = new Agent({ sessionDir: sLargeGap, homeDir: ws.home, logToStderr: false });
		assert.equal(gapAgent.loadState(), true);
		gapAgent.start();
		await gapAgent.editSession(() => {});
		assert.equal(gapAgent.meta.model_calls, 2);
		assert.equal(gapAgent.meta.cache_keepalives, 2);
		assert.equal(gapAgent.meta.cache_keepalive_cost_usd, 0.004);
		assert.equal(gapAgent.meta.cached_tokens, 4200);
		assert.equal(gapAgent.meta.cost_usd, 1.104);
	}

	// (f) Legacy checkpoint without `cache_keepalives`, `cache_keepalive_cost_usd`, or `journal_offset`:
	//     persisted `meta.json` holds $1.002 (including Refresh 1 = $0.002 + 100 cached tokens),
	//     legacy checkpoint holds $1.102 (including Refresh 1 + Model Call 2), and Refresh 2 costs $0.002 + 100 cached tokens.
	//     Recovery must NOT double-bill Refresh 1: total must be $1.104, 200 cached tokens, 2 refreshes ($0.004)!
	const sLegacyCp = join(ws.home, "sessions", "cp-legacy-no-double-bill");
	mkdirSync(join(sLegacyCp, ".state"), { recursive: true });
	mkdirSync(join(sLegacyCp, "log"), { recursive: true });
	writeFileSync(
		join(sLegacyCp, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${biAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
		}),
		"utf8",
	);
	writeFileSync(join(sLegacyCp, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(sLegacyCp, "transcript.json"), preBatchTranscriptRaw);
	writeFileSync(
		join(sLegacyCp, ".state", "meta.json"),
		JSON.stringify({
			turn: 1,
			t0: 100,
			status: "running",
			transcript_sha: preBatchSha,
			model_calls: 1,
			input_tokens: 1000,
			cached_tokens: 100,
			cache_write_tokens: 4000,
			output_tokens: 100,
			reasoning_tokens: 0,
			cost_usd: 1.002,
			cost_known: true,
			last_context_tokens: 5000,
			model_latency_s: 1.0,
			tool_calls: 0,
			bash_calls: 0,
			cache_keepalives: 1,
			cache_keepalive_cost_usd: 0.002,
		}),
		"utf8",
	);
	const legacyCpPath = join(sLegacyCp, ".state", BATCH_CHECKPOINT_FILENAME);
	writeBatchCheckpointStart(legacyCpPath, {
		v: 1,
		kind: "batch_start",
		batch_id: "batch-legacy-1",
		provider: "anthropic",
		base_transcript_sha: preBatchSha,
		prefix_items: [prefixItem],
		digest_items: [digestItem],
		call_ids: ["toolu_cp_1"],
		notes: [],
		meta: {
			turn: 2,
			model_calls: 2,
			input_tokens: 1200,
			cached_tokens: 100,
			cache_write_tokens: 4000,
			output_tokens: 200,
			reasoning_tokens: 0,
			cost_usd: 1.102,
			cost_known: true,
			last_context_tokens: 5400,
			model_latency_s: 2.0,
			tool_calls: 0,
			bash_calls: 0,
		},
	});
	appendBatchCheckpointResult(legacyCpPath, {
		v: 1,
		kind: "tool_result",
		batch_id: "batch-legacy-1",
		call_id: "toolu_cp_1",
		item: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_cp_1", content: "ok\n" }],
		},
		tool_calls: 1,
		bash_calls: 1,
	});
	writeFileSync(
		join(sLegacyCp, "log", "journal.jsonl"),
		[
			JSON.stringify({
				ts: Date.now() / 1000 - 10,
				turn: 1,
				kind: "cache_keepalive",
				ok: true,
				seq: 1,
				hit: true,
				input_tokens: 0,
				cached_tokens: 100,
				cache_write_tokens: 0,
				output_tokens: 0,
				reasoning_tokens: 0,
				cost_usd: 0.002,
				raw_cost_usd: 0.002,
				cost_known: true,
			}),
			JSON.stringify({
				ts: Date.now() / 1000,
				turn: 2,
				kind: "cache_keepalive",
				ok: true,
				seq: 2,
				hit: true,
				input_tokens: 0,
				cached_tokens: 100,
				cache_write_tokens: 0,
				output_tokens: 0,
				reasoning_tokens: 0,
				cost_usd: 0.002,
				raw_cost_usd: 0.002,
				cost_known: true,
			}),
		].join("\n") + "\n",
		"utf8",
	);
	const legacyAgent = new Agent({ sessionDir: sLegacyCp, homeDir: ws.home, logToStderr: false });
	assert.equal(legacyAgent.loadState(), true);
	assert.equal(legacyAgent.meta.cost_usd, 1.004);
	assert.equal(legacyAgent.meta.cached_tokens, 200);
	legacyAgent.start();
	await legacyAgent.editSession(() => {});
	assert.equal(legacyAgent.meta.model_calls, 2);
	assert.equal(legacyAgent.meta.cache_keepalives, 2);
	assert.equal(legacyAgent.meta.cache_keepalive_cost_usd, 0.004);
	assert.equal(legacyAgent.meta.cached_tokens, 200);
	assert.equal(legacyAgent.meta.cost_usd, 1.104);

	// (g) Modern checkpoints with zero refreshes emit explicit `cache_keepalives: 0` and offset-bearing checkpoints
	//     with omitted `cache_keepalives` take the fast offset-bounded path instead of invoking the legacy full-journal scanner!
	const sModernZero = join(ws.home, "sessions", "cp-modern-zero-keepalives");
	mkdirSync(join(sModernZero, ".state"), { recursive: true });
	mkdirSync(join(sModernZero, "log"), { recursive: true });
	writeFileSync(
		join(sModernZero, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "anthropic",
			model: "claude-opus-5-5",
			api_base: `http://127.0.0.1:${biAddr.port}`,
			auth: "none",
			workdir: ws.workdir,
		}),
		"utf8",
	);
	writeFileSync(join(sModernZero, "prompt.md"), "Prompt", "utf8");
	writeFileSync(join(sModernZero, "transcript.json"), preBatchTranscriptRaw);
	const earlyJournalPrefix = JSON.stringify({ ts: 1, turn: 1, kind: "user", text: "Hello" }) + "\n";
	writeFileSync(join(sModernZero, "log", "journal.jsonl"), earlyJournalPrefix, "utf8");
	writeFileSync(
		join(sModernZero, ".state", "meta.json"),
		JSON.stringify({
			turn: 1,
			t0: 100,
			status: "running",
			transcript_sha: preBatchSha,
			model_calls: 1,
			input_tokens: 100,
			cached_tokens: 0,
			cache_write_tokens: 0,
			output_tokens: 50,
			reasoning_tokens: 0,
			cost_usd: 0.5,
			cost_known: true,
			last_context_tokens: 150,
			model_latency_s: 0.5,
			tool_calls: 0,
			bash_calls: 0,
		}),
		"utf8",
	);
	const modernAgent = new Agent({ sessionDir: sModernZero, homeDir: ws.home, logToStderr: false });
	assert.equal(modernAgent.loadState(), true);
	const modernSnapshotMeta = (modernAgent as unknown as { batchCheckpointMeta: () => Record<string, unknown> }).batchCheckpointMeta();
	assert.equal(modernSnapshotMeta["cache_keepalives"], 0);
	assert.equal(modernSnapshotMeta["cache_keepalive_cost_usd"], 0);
	assert.equal(modernSnapshotMeta["journal_offset"], Buffer.byteLength(earlyJournalPrefix, "utf8"));

	let legacyScannerCalls = 0;
	(modernAgent as unknown as { inferLegacyCheckpointKeepaliveWatermark: () => { seq: number; costUsd: number } }).inferLegacyCheckpointKeepaliveWatermark =
		() => {
			legacyScannerCalls += 1;
			return { seq: 0, costUsd: 0 };
		};
	const modernCpPath = join(sModernZero, ".state", BATCH_CHECKPOINT_FILENAME);
	writeBatchCheckpointStart(modernCpPath, {
		v: 1,
		kind: "batch_start",
		batch_id: "batch-modern-zero-1",
		provider: "anthropic",
		base_transcript_sha: preBatchSha,
		prefix_items: [prefixItem],
		digest_items: [digestItem],
		call_ids: ["toolu_cp_1"],
		notes: [],
		meta: {
			turn: 2,
			model_calls: 2,
			input_tokens: 200,
			cached_tokens: 0,
			cache_write_tokens: 0,
			output_tokens: 100,
			reasoning_tokens: 0,
			cost_usd: 0.75,
			cost_known: true,
			last_context_tokens: 300,
			model_latency_s: 1.0,
			tool_calls: 0,
			bash_calls: 0,
			journal_offset: Buffer.byteLength(earlyJournalPrefix, "utf8"),
		},
	});
	appendBatchCheckpointResult(modernCpPath, {
		v: 1,
		kind: "tool_result",
		batch_id: "batch-modern-zero-1",
		call_id: "toolu_cp_1",
		item: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "toolu_cp_1", content: "ok\n" }],
		},
		tool_calls: 1,
		bash_calls: 1,
	});
	modernAgent.start();
	await modernAgent.editSession(() => {});
	assert.equal(legacyScannerCalls, 0, "offset-bearing checkpoint with zero refreshes must skip legacy full-journal scan");
	assert.equal(modernAgent.meta.cost_usd, 0.75);

	// (h) Live root directory handle survives authorization callbacks (`allowLocalImage`) without escaping to swapped targets,
	//     and readable attachments below a traverse-only (`--x--x--x`) ancestor succeed without directory-listing access.
	const origPngBytes = Buffer.concat([VALID_PNG, Buffer.from("orig-marker", "ascii")]);
	const decoyPngBytes = Buffer.concat([VALID_PNG, Buffer.from("decoy-outside", "ascii")]);
	const isolatedOuter = mkdtempSync(join(homedir(), ".fht-live-root-test-"));
	t.after(() => rmSync(isolatedOuter, { recursive: true, force: true }));
	const pinnedRootDir = join(isolatedOuter, "pinned-work");
	const decoyOutsideDir = join(isolatedOuter, "decoy-outside");
	mkdirSync(join(pinnedRootDir, "sub"), { recursive: true });
	mkdirSync(join(decoyOutsideDir, "sub"), { recursive: true });
	writeFileSync(join(pinnedRootDir, "sub", "chart.png"), origPngBytes);
	writeFileSync(join(decoyOutsideDir, "sub", "chart.png"), decoyPngBytes);

	const readAcrossRootSwap = readLocalImageBytes(join(pinnedRootDir, "sub", "chart.png"), pinnedRootDir, {
		allowLocalImage: () => {
			renameSync(pinnedRootDir, join(isolatedOuter, "pinned-work-moved"));
			symlinkSync(decoyOutsideDir, pinnedRootDir);
			return true;
		},
	});
	assert.deepEqual(readAcrossRootSwap, origPngBytes, "held directory handle must never resolve into swapped replacement root");

	const pinnedRootDir2 = join(isolatedOuter, "pinned-work-2");
	mkdirSync(join(pinnedRootDir2, "sub"), { recursive: true });
	writeFileSync(join(pinnedRootDir2, "sub", "chart.png"), origPngBytes);
	assert.throws(
		() =>
			readLocalImageBytes(join(pinnedRootDir2, "sub", "chart.png"), pinnedRootDir2, {
				allowLocalImage: () => {
					rmSync(join(pinnedRootDir2, "sub"), { recursive: true, force: true });
					symlinkSync(join(decoyOutsideDir, "sub"), join(pinnedRootDir2, "sub"));
					return true;
				},
			}),
		/outside the working, attachment and temporary directories/,
	);

	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const traverseParent = join(ws.workdir, "traverse-only-parent");
		mkdirSync(join(traverseParent, "nested"), { recursive: true });
		const traverseImg = join(traverseParent, "nested", "ok.png");
		writeFileSync(traverseImg, VALID_PNG);
		chmodSync(traverseParent, 0o111);
		try {
			assert.throws(() => readdirSync(traverseParent));
			const got = readLocalImageBytes(traverseImg, ws.workdir);
			assert.deepEqual(got, VALID_PNG);
		} finally {
			chmodSync(traverseParent, 0o755);
		}
	}

	// (i) Win32LiveHandleBroker bootstraps cleanly in `--input-type=module` ESM hosts without `require` crashes,
	//     releases synchronous waits promptly on spawn failure, rejects oversized declared lengths before allocation,
	//     and streams 20,000,000 bytes in 306 x ~64 KiB chunks into a single buffer with zero Buffer.concat calls.
	const brokerModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/core/dist/image-files.js", import.meta.url)),
	).href;
	const safepathModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url)),
	).href;
	const brokerPidProbeDir = join(ws.root, "broker-pid-probes");
	mkdirSync(brokerPidProbeDir, { recursive: true });
	const esmProbeCode = `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Win32LiveHandleBroker } from ${JSON.stringify(brokerModuleUrl)};

// 1. Missing executable fails promptly without unhandled worker error or 20s timeout hang.
const t0 = Date.now();
const badBroker = new Win32LiveHandleBroker({ command: "/nonexistent/fht-missing-helper-bin", args: [] });
assert.equal(badBroker.openRoot("C:\\\\", ["work"]), null);
badBroker.dispose();
assert.ok(Date.now() - t0 < 5000, "failed child spawn must wake synchronous caller promptly");

// 2. 20,000,000-byte 306-chunk streaming + declared-length cap enforcement.
const mockServer = [
  'import { createHash } from "node:crypto";',
  'let carry = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (d) => {',
  '  carry += d;',
  '  let nl;',
  '  while ((nl = carry.indexOf("\\\\n")) >= 0) {',
  '    const line = carry.slice(0, nl).replace(/\\\\r$/, "");',
  '    carry = carry.slice(nl + 1);',
  '    const cols = line.split("\\\\t");',
  '    if (cols[0] === "QUIT") { process.stdout.write("OK\\\\t0\\\\n"); process.exit(0); }',
  '    if (cols[0] === "OPEN") { process.stdout.write("OK\\\\t7\\\\n"); continue; }',
  '    if (cols[0] === "CLOSE") { process.stdout.write("OK\\\\t0\\\\n"); continue; }',
  '    if (cols[0] === "READ") {',
  '      const part = Buffer.from(cols[3], "base64").toString("utf8");',
  '      if (part === "over.png") { process.stdout.write("OK\\\\t5000000\\\\n"); continue; }',
  '      if (part === "hang.png") { setInterval(() => {}, 1000); continue; }',
  '      const total = 20000000;',
  '      process.stdout.write("OK\\\\t" + total + "\\\\n");',
  '      const chunkSize = 65536;',
  '      let sent = 0;',
  '      let idx = 0;',
  '      const sendNext = () => {',
  '        while (sent < total) {',
  '          const n = Math.min(chunkSize, total - sent);',
  '          const b = Buffer.alloc(n, (idx++) & 0xff);',
  '          sent += n;',
  '          if (!process.stdout.write(b)) { process.stdout.once("drain", sendNext); return; }',
  '        }',
  '      };',
  '      sendNext();',
  '    }',
  '  }',
  '});',
].join("\\n");

const liveBroker = new Win32LiveHandleBroker({
  command: process.execPath,
  args: ["--input-type=module", "-e", mockServer],
});
try {
  const slot = liveBroker.openRoot("C:\\\\", ["work"]);
  assert.equal(slot, 7);
  const big = liveBroker.readChild(slot, ["big.png"], 20_000_000, "OUTSIDE");
  assert.equal(big.length, 20_000_000);
  const expectedHash = createHash("sha256");
  for (let sent = 0, idx = 0; sent < 20_000_000; idx += 1) {
    const n = Math.min(65536, 20_000_000 - sent);
    expectedHash.update(Buffer.alloc(n, idx & 0xff));
    sent += n;
  }
  assert.equal(createHash("sha256").update(big).digest("hex"), expectedHash.digest("hex"));

  assert.throws(
    () => liveBroker.readChild(slot, ["over.png"], 4_000_000, "OUTSIDE"),
    /image is too large/,
  );
} finally {
  liveBroker.dispose();
}

// 3. Abrupt worker termination before an immediate synchronous call returns promptly (< 3s, not 20s+).
const termBroker = new Win32LiveHandleBroker({
  command: process.execPath,
  args: ["--input-type=module", "-e", mockServer],
});
try {
  assert.equal(termBroker.openRoot("C:\\\\", ["work"]), 7);
  const tKill = Date.now();
  void termBroker.worker.terminate();
  assert.equal(termBroker.openRoot("C:\\\\", ["work"]), null);
  const elapsedKill = Date.now() - tKill;
  assert.ok(elapsedKill < 3000, "abrupt worker termination must return promptly, got " + elapsedKill + "ms");
} finally {
  termBroker.dispose();
}

// 4. Request timeout while worker is still sending heartbeats terminates the hung helper process cleanly,
//    and confirmed child exit invalidates the shared PID so the supervisor never sends a duplicate SIGKILL.
const origProcessKill = process.kill;
let supervisorKillSignals = 0;
const timeoutBroker = new Win32LiveHandleBroker({
  command: process.execPath,
  args: ["--input-type=module", "-e", mockServer],
  requestTimeoutMs: 1000,
});
let hungHelperPid = 0;
try {
  const tSlot = timeoutBroker.openRoot("C:\\\\", ["work"]);
  assert.equal(tSlot, 7);
  hungHelperPid = timeoutBroker.helperPid;
  assert.ok(hungHelperPid > 0, "expected active helper PID");
  process.kill = ((pid, sig) => {
    if (pid === hungHelperPid && sig === "SIGKILL") {
      supervisorKillSignals += 1;
    }
    return origProcessKill.call(process, pid, sig);
  });
  assert.throws(
    () => timeoutBroker.readChild(tSlot, ["hang.png"], 1024, "OUTSIDE"),
    /OUTSIDE/,
  );
} finally {
  timeoutBroker.dispose();
  timeoutBroker.dispose();
  process.kill = origProcessKill;
}
assert.equal(supervisorKillSignals, 0, "supervisor must not send duplicate SIGKILL after worker confirmed exit");
let helperStillAlive = true;
const waitKillDeadline = Date.now() + 1000;
while (Date.now() < waitKillDeadline) {
  try {
    process.kill(hungHelperPid, 0);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ESRCH") {
      helperStillAlive = false;
      break;
    }
  }
  await new Promise((r) => setTimeout(r, 20));
}
assert.equal(helperStillAlive, false, "timed-out helper process must have exited after broker disposal");

// 4b. Framed stdin bootstrap script handshake works end-to-end and keeps command-line args far under Windows's 32,767-char limit.
const { WIN32_PS_STDIN_BOOTSTRAP_ENCODED } = await import(${JSON.stringify(brokerModuleUrl)});
assert.ok(WIN32_PS_STDIN_BOOTSTRAP_ENCODED.length < 4096, "bootstrap -EncodedCommand must fit comfortably under Win32 32,767 limit");
const bootLoaderJs = [
  'let buf = Buffer.alloc(0);',
  'let booted = false;',
  'let scriptLen = -1;',
  'process.stdin.on("data", (chunk) => {',
  '  buf = Buffer.concat([buf, chunk]);',
  '  if (!booted) {',
  '    if (scriptLen < 0) {',
  '      if (buf.length < 8) return;',
  '      scriptLen = Number(buf.subarray(0, 8).toString("ascii"));',
  '      buf = buf.subarray(8);',
  '    }',
  '    if (buf.length < scriptLen) return;',
  '    const scriptText = buf.subarray(0, scriptLen).toString("utf8");',
  '    buf = buf.subarray(scriptLen);',
  '    booted = true;',
  '    if (!scriptText.includes("BOOT_OK_TOKEN")) process.exit(2);',
  '  }',
  '  let nl;',
  '  while ((nl = buf.indexOf(10)) >= 0) {',
  '    const line = buf.subarray(0, nl).toString("utf8").replace(/\\\\r$/, "");',
  '    buf = buf.subarray(nl + 1);',
  '    if (line.startsWith("QUIT")) { process.stdout.write("OK\\\\t0\\\\n"); process.exit(0); }',
  '    if (line.startsWith("OPEN\\\\t")) { process.stdout.write("OK\\\\t11\\\\n"); }',
  '  }',
  '});',
].join("\\n");
const bootBroker = new Win32LiveHandleBroker({
  command: process.execPath,
  args: ["-e", bootLoaderJs],
  bootScript: "// BOOT_OK_TOKEN framed preamble",
});
try {
  assert.equal(bootBroker.openRoot("C:\\\\", ["work"]), 11);
} finally {
  bootBroker.dispose();
}

// 4c. Protocol failures (unframed startup diagnostics and malformed command replies) in BOTH
//     Win32LiveHandleBroker and Win32SafeWriteBroker do not orphan a helper ignoring SIGTERM.
//     Each fixture publishes its own PID to disk BEFORE emitting the diagnostic/bad reply so fast
//     exit-handler cleanup never races with positive-PID verification.
import fs from "node:fs";
import { join } from "node:path";

const {
  SafeWriteAbortCleanupError,
  Win32SafeWriteBroker,
  executeBrokeredSafeWrite,
} = await import(${JSON.stringify(safepathModuleUrl)});
const pidProbeDir = ${JSON.stringify(brokerPidProbeDir)};

async function assertPidExitedWithin(pid, maxMs, label) {
  assert.ok(Number.isInteger(pid) && pid > 0, "expected valid published helper PID for " + label + ", got " + pid);
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ESRCH") {
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  try { process.kill(pid, "SIGKILL"); } catch {}
  assert.fail(label + " orphaned helper PID " + pid);
}

const makeStartupDiagHelperJs = (pidFile) => [
  'const fs = require("node:fs");',
  'process.on("SIGTERM", () => {});',
  'setInterval(() => {}, 1000);',
  'fs.writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid), "utf8");',
  'process.stdout.write("Startup diagnostic banner\\\\n");',
].join("\\n");

const makeBadReplyHelperJs = (pidFile) => [
  'const fs = require("node:fs");',
  'process.on("SIGTERM", () => {});',
  'setInterval(() => {}, 1000);',
  'fs.writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid), "utf8");',
  'process.stdin.on("data", () => {',
  '  process.stdout.write("MALFORMED_PROTOCOL_REPLY\\\\n");',
  '});',
].join("\\n");

for (const [label, builder] of [
  ["image-broker-startup-diag", makeStartupDiagHelperJs],
  ["image-broker-bad-reply", makeBadReplyHelperJs],
]) {
  const pidFile = join(pidProbeDir, label + ".pid");
  const b = new Win32LiveHandleBroker({
    command: process.execPath,
    args: ["-e", builder(pidFile)],
  });
  try {
    const res = b.openRoot("C:\\\\", ["work"]);
    assert.equal(res, null);
  } finally {
    b.dispose();
  }
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  await assertPidExitedWithin(pid, 400, label);
}

for (const [label, builder] of [
  ["write-broker-startup-diag", makeStartupDiagHelperJs],
  ["write-broker-bad-reply", makeBadReplyHelperJs],
]) {
  const pidFile = join(pidProbeDir, label + ".pid");
  const wb = new Win32SafeWriteBroker({
    command: process.execPath,
    args: ["-e", builder(pidFile)],
  });
  try {
    const res = wb.send("STAGE\\ta\\tb\\tc\\td\\te\\t\\t0");
    assert.equal(res.ok, false);
  } finally {
    wb.dispose();
  }
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  await assertPidExitedWithin(pid, 400, label);
}

// 4d. executeBrokeredSafeWrite surfaces attribute-setting failures (ATTR_ERR), restoration failures (RESTORE_ERR),
//     blocked replacements (EACCES), failed cancellation ABORT cleanup with preserved retry state,
//     and post-commit pending backup cleanup without reporting a committed write as failed.
const writeFaultServerJs = [
  'let carry = Buffer.alloc(0);',
  'let pendingPayload = 0;',
  'let pendingLeaf = "";',
  'let slotSeq = 1;',
  'const slots = new Map();',
  'const abortAttempts = new Map();',
  'process.stdin.on("data", (chunk) => {',
  '  carry = Buffer.concat([carry, chunk]);',
  '  while (true) {',
  '    if (pendingPayload > 0) {',
  '      if (carry.length < pendingPayload) return;',
  '      carry = carry.subarray(pendingPayload);',
  '      pendingPayload = 0;',
  '      const id = slotSeq++;',
  '      slots.set(String(id), pendingLeaf);',
  '      if (pendingLeaf === "stage-cleanup-fail.txt") {',
  '        process.stdout.write("ERR\\\\tSTAGE_CLEANUP_ERR:" + id + ":IO_ERR\\\\n");',
  '        continue;',
  '      }',
  '      process.stdout.write("OK\\\\t" + id + "\\\\n");',
  '      continue;',
  '    }',
  '    const nl = carry.indexOf(10);',
  '    if (nl < 0) return;',
  '    const line = carry.subarray(0, nl).toString("utf8").replace(/\\\\r$/, "");',
  '    carry = carry.subarray(nl + 1);',
  '    const cols = line.split("\\\\t");',
  '    if (cols[0] === "QUIT") { process.stdout.write("OK\\\\t0\\\\n"); process.exit(0); }',
  '    if (cols[0] === "ABORT") {',
  '      const slotId = cols[1];',
  '      const leaf = slots.get(slotId) || "";',
  '      const tries = (abortAttempts.get(slotId) || 0) + 1;',
  '      abortAttempts.set(slotId, tries);',
  '      if (leaf === "abort-retry.txt" && tries === 1) {',
  '        process.stdout.write("ERR\\\\tIO_ERR\\\\n");',
  '        continue;',
  '      }',
  '      slots.delete(slotId);',
  '      process.stdout.write("OK\\\\t0\\\\n");',
  '      continue;',
  '    }',
  '    if (cols[0] === "STAGE") {',
  '      pendingLeaf = Buffer.from(cols[4], "base64").toString("utf8");',
  '      pendingPayload = Number(cols[7]);',
  '      if (pendingPayload === 0) {',
  '        const id = slotSeq++;',
  '        slots.set(String(id), pendingLeaf);',
  '        process.stdout.write("OK\\\\t" + id + "\\\\n");',
  '      }',
  '      continue;',
  '    }',
  '    if (cols[0] === "COMMIT") {',
  '      const leaf = slots.get(cols[1]) || "";',
  '      slots.delete(cols[1]);',
  '      if (leaf === "attr-fail.txt") { process.stdout.write("ERR\\\\tATTR_ERR\\\\n"); continue; }',
  '      if (leaf === "restore-fail.txt") { process.stdout.write("ERR\\\\tRESTORE_ERR\\\\n"); continue; }',
  '      if (leaf === "busy-dir") { process.stdout.write("ERR\\\\tEACCES\\\\n"); continue; }',
  '      if (leaf === "committed-pending-bak") {',
  '        const bakB64 = Buffer.from(".fht-bak-deadbeef1234-test.tmp", "utf8").toString("base64");',
  '        process.stdout.write("OK\\\\t0\\\\t" + bakB64 + "\\\\tEACCES\\\\n");',
  '        continue;',
  '      }',
  '      if (leaf === "committed-5col-timeout") {',
  '        const bakB64 = Buffer.from(".fht-bak-deadbeef1234-5col.tmp", "utf8").toString("base64");',
  '        const txB64 = Buffer.from(".fht-tx-deadbeef1234-5col.json", "utf8").toString("base64");',
  '        const pidB64 = Buffer.from("100:200:300", "utf8").toString("base64");',
  '        process.stdout.write("OK\\\\t0\\\\t" + bakB64 + "\\\\t" + txB64 + "\\\\t" + pidB64 + "\\\\n");',
  '        continue;',
  '      }',
  '      process.stdout.write("OK\\\\t1\\\\n");',
  '    }',
  '    if (cols[0] === "CLEANUP_BACKUP") {',
  '      const bakName = Buffer.from(cols[5] || "", "base64").toString("utf8");',
  '      if (bakName.includes("-5col.tmp")) {',
  '        setTimeout(() => { try { process.stdout.write("OK\\\\t0\\\\n"); } catch {} }, 5000);',
  '        continue;',
  '      }',
  '      process.stdout.write("OK\\\\t0\\\\n");',
  '      continue;',
  '    }',
  '  }',
  '});',
].join("\\n");

const faultWriteBroker = new Win32SafeWriteBroker({
  command: process.execPath,
  args: ["-e", writeFaultServerJs],
});
try {
  const baseParams = {
    realRoot: "C:\\\\work",
    driveRoot: "C:\\\\",
    winRootSegs: ["work"],
    parentSegs: [],
    tempName: ".fht-safe-test.tmp",
    data: Buffer.from("payload", "utf8"),
  };
  assert.throws(
    () => executeBrokeredSafeWrite(faultWriteBroker, {
      ...baseParams,
      leafName: "attr-fail.txt",
      checked: "C:\\\\work\\\\attr-fail.txt",
      mode: 0o444,
    }),
    /Failed to apply file attributes/,
  );
  assert.throws(
    () => executeBrokeredSafeWrite(faultWriteBroker, {
      ...baseParams,
      leafName: "restore-fail.txt",
      checked: "C:\\\\work\\\\restore-fail.txt",
    }),
    /failed to restore original destination/,
  );
  assert.throws(
    () => executeBrokeredSafeWrite(faultWriteBroker, {
      ...baseParams,
      leafName: "busy-dir",
      checked: "C:\\\\work\\\\busy-dir",
    }),
    (err) => Boolean(err && typeof err === "object" && "code" in err && err.code === "EACCES"),
  );

  // Cancellation where first ABORT fails surfaces SafeWriteAbortCleanupError alongside cancellation and preserves retry state.
  let capturedAbortErr = null;
  try {
    executeBrokeredSafeWrite(faultWriteBroker, {
      ...baseParams,
      leafName: "abort-retry.txt",
      checked: "C:\\\\work\\\\abort-retry.txt",
      onBeforeMutate: () => {
        throw new Error("caller cancelled write");
      },
    });
    assert.fail("expected SafeWriteAbortCleanupError");
  } catch (err) {
    capturedAbortErr = err;
  }
  assert.ok(capturedAbortErr instanceof SafeWriteAbortCleanupError, "expected SafeWriteAbortCleanupError");
  assert.equal(capturedAbortErr.cancellationError.message, "caller cancelled write");
  assert.match(capturedAbortErr.cleanupError.message, /Failed to delete staged temporary file/);
  assert.ok(typeof capturedAbortErr.slotId === "string" && capturedAbortErr.slotId.length > 0);
  capturedAbortErr.retryCleanup();

  // STAGE write/flush failure paired with failed initial cleanup retains slot and surfaces SafeWriteAbortCleanupError.
  let stageRetained = false;
  let stageDisposed = false;
  let capturedStageErr = null;
  try {
    executeBrokeredSafeWrite(faultWriteBroker, {
      ...baseParams,
      leafName: "stage-cleanup-fail.txt",
      checked: "C:\\\\work\\\\stage-cleanup-fail.txt",
      onRetainForCleanupRetry: () => { stageRetained = true; },
      disposeRetainedBroker: () => { stageDisposed = true; },
    });
    assert.fail("expected SafeWriteAbortCleanupError on STAGE_CLEANUP_ERR");
  } catch (err) {
    capturedStageErr = err;
  }
  assert.ok(capturedStageErr instanceof SafeWriteAbortCleanupError, "expected SafeWriteAbortCleanupError from STAGE");
  assert.equal(stageRetained, true, "STAGE cleanup failure must retain broker slot");
  assert.equal(stageDisposed, false, "retained broker must stay alive until retry or explicit dispose");
  assert.match(capturedStageErr.cancellationError.message, /Failed to stage safe write/);
  assert.ok(typeof capturedStageErr.slotId === "string" && capturedStageErr.slotId.length > 0);
  capturedStageErr.retryCleanup();
  assert.equal(stageDisposed, true, "successful STAGE retryCleanup must dispose retained broker");

  // Post-commit backup cleanup failure returns committed result with pendingCleanupPath instead of throwing.
  const pendingRes = executeBrokeredSafeWrite(faultWriteBroker, {
    ...baseParams,
    leafName: "committed-pending-bak",
    checked: "C:\\\\work\\\\committed-pending-bak",
  });
  assert.equal(pendingRes.committed, true);
  assert.equal(pendingRes.atomicVisibility, false);
  assert.ok(pendingRes.pendingCleanupPath && pendingRes.pendingCleanupPath.includes(".fht-bak-deadbeef1234-test.tmp"));
  assert.ok(pendingRes.cleanupError instanceof Error);
  pendingRes.pendingCleanup?.disposeCleanupState();

  // Separated 5-column COMMIT acknowledgment followed by CLEANUP_BACKUP timeout still returns committed result.
  const timeoutWriteBroker = new Win32SafeWriteBroker({
    command: process.execPath,
    args: ["-e", writeFaultServerJs],
  });
  try {
    const timedOutCleanupRes = executeBrokeredSafeWrite(timeoutWriteBroker, {
      ...baseParams,
      leafName: "committed-5col-timeout",
      checked: "C:\\\\work\\\\committed-5col-timeout",
      cleanupTimeoutMs: 60,
    });
    assert.equal(timedOutCleanupRes.committed, true);
    assert.equal(timedOutCleanupRes.atomicVisibility, false);
    assert.ok(timedOutCleanupRes.pendingCleanupPath && timedOutCleanupRes.pendingCleanupPath.includes(".fht-bak-deadbeef1234-5col.tmp"));
    assert.equal(timedOutCleanupRes.cleanupError && timedOutCleanupRes.cleanupError.code, "ETIMEDOUT");
    assert.equal(timedOutCleanupRes.pendingCleanup && timedOutCleanupRes.pendingCleanup.winParentId, "100:200:300");
    timedOutCleanupRes.pendingCleanup?.disposeCleanupState();
  } finally {
    timeoutWriteBroker.dispose();
  }
} finally {
  faultWriteBroker.dispose();
}
`;
	const esmProbeRes = spawnSync(process.execPath, ["--input-type=module", "-e", esmProbeCode], {
		encoding: "utf8",
		timeout: 30_000,
	});
	assert.equal(esmProbeRes.status, 0, `ESM broker probe failed: ${esmProbeRes.stderr || esmProbeRes.stdout}`);

	// 5. Node CLI permission model (`--permission`) positive control (slot 7 when child_process is allowed)
	//    and restricted assertion (null when `--allow-child-process` is omitted).
	const responsiveHelperJs = "process.stdin.on('data', () => process.stdout.write('OK\\t7\\n'))";
	const buildPermProbe = (expectedSlot: number | null) => `
import assert from "node:assert/strict";
import { Win32LiveHandleBroker } from ${JSON.stringify(brokerModuleUrl)};
const b = new Win32LiveHandleBroker({ command: ${JSON.stringify(process.execPath)}, args: ["-e", ${JSON.stringify(responsiveHelperJs)}] });
try {
  assert.equal(b.openRoot("C:\\\\", ["work"]), ${JSON.stringify(expectedSlot)});
} finally {
  b.dispose();
}
`;
	const permHelp = spawnSync(process.execPath, ["--help"], { encoding: "utf8" });
	if ((permHelp.stdout || "").includes("--permission")) {
		const permFlag = (permHelp.stdout || "").includes("--experimental-permission") && !(permHelp.stdout || "").includes("\n  --permission")
			? "--experimental-permission"
			: "--permission";
		const posRes = spawnSync(
			process.execPath,
			[permFlag, "--allow-fs-read=*", "--allow-worker", "--allow-child-process", "--input-type=module", "-e", buildPermProbe(7)],
			{ encoding: "utf8", timeout: 15_000 },
		);
		assert.equal(posRes.status, 0, `Permission positive control failed: ${posRes.stderr || posRes.stdout}`);
		const negRes = spawnSync(
			process.execPath,
			[permFlag, "--allow-fs-read=*", "--allow-worker", "--input-type=module", "-e", buildPermProbe(null)],
			{ encoding: "utf8", timeout: 15_000 },
		);
		assert.equal(negRes.status, 0, `Permission restricted probe failed: ${negRes.stderr || negRes.stdout}`);
	}

	// 6. Native cross-platform safeWriteBytes contracts (exercised on Windows, macOS, and Linux):
	//    one-byte write, non-empty directory-to-file replacement without following inner links,
	//    explicit read-only mode (0o444), and preservation of an existing read-only destination's mode.
	const nativeWriteRoot = join(ws.root, "native-safe-write-contracts");
	mkdirSync(nativeWriteRoot, { recursive: true });
	const oneByteTarget = join(nativeWriteRoot, "one.bin");
	safeWriteBytes(nativeWriteRoot, oneByteTarget, Buffer.from("Z", "utf8"));
	assert.equal(readFileSync(oneByteTarget, "utf8"), "Z");

	const dirToReplace = join(nativeWriteRoot, "nonempty-dir");
	const protectedLinkTarget = join(ws.root, "protected-link-dir");
	mkdirSync(join(dirToReplace, "sub"), { recursive: true });
	mkdirSync(protectedLinkTarget, { recursive: true });
	writeFileSync(join(dirToReplace, "fixture.txt"), "inside-dir", "utf8");
	writeFileSync(join(dirToReplace, "sub", "nested.txt"), "nested-dir", "utf8");
	writeFileSync(join(protectedLinkTarget, "keep.txt"), "MUST_SURVIVE", "utf8");
	symlinkSync(protectedLinkTarget, join(dirToReplace, "inner-link"), process.platform === "win32" ? "junction" : "dir");
	safeWriteBytes(nativeWriteRoot, dirToReplace, Buffer.from("REPLACED_BY_FILE", "utf8"));
	assert.equal(lstatSync(dirToReplace).isFile(), true);
	assert.equal(readFileSync(dirToReplace, "utf8"), "REPLACED_BY_FILE");
	assert.equal(readFileSync(join(protectedLinkTarget, "keep.txt"), "utf8"), "MUST_SURVIVE");

	const explicitRoPath = join(nativeWriteRoot, "explicit-readonly.txt");
	safeWriteBytes(nativeWriteRoot, explicitRoPath, Buffer.from("RO_EXPLICIT", "utf8"), { mode: 0o444 });
	assert.equal(readFileSync(explicitRoPath, "utf8"), "RO_EXPLICIT");
	assert.equal((lstatSync(explicitRoPath).mode & 0o200) === 0, true, "explicit 0o444 mode must create a read-only file");

	safeWriteBytes(nativeWriteRoot, explicitRoPath, Buffer.from("RO_PRESERVED", "utf8"));
	assert.equal(readFileSync(explicitRoPath, "utf8"), "RO_PRESERVED");
	assert.equal((lstatSync(explicitRoPath).mode & 0o200) === 0, true, "replacing an existing read-only file must preserve read-only mode");
	chmodSync(explicitRoPath, 0o644);

	// 6b. Replacing a directory containing an unreadable (0o000) nested directory succeeds cleanly
	//     both with and without an `onBeforeMutate` callback, and genuine post-promotion cleanup failure
	//     treats promotion as the commit point (returning pendingCleanupPath for retrySafeWriteCleanup).
	if (process.platform !== "win32") {
		for (const withCallback of [false, true]) {
			const unreadableTarget = join(nativeWriteRoot, withCallback ? "unreadable-cb-dir" : "unreadable-nocb-dir");
			mkdirSync(join(unreadableTarget, "nested-000"), { recursive: true });
			writeFileSync(join(unreadableTarget, "nested-000", "inner.txt"), "hidden", "utf8");
			chmodSync(join(unreadableTarget, "nested-000"), 0o000);
			let cbHits = 0;
			const res = safeWriteBytes(
				nativeWriteRoot,
				unreadableTarget,
				Buffer.from(withCallback ? "REPLACED_CB" : "REPLACED_NOCB", "utf8"),
				withCallback ? { onBeforeMutate: () => { cbHits += 1; } } : undefined,
			);
			if (withCallback) assert.equal(cbHits, 1);
			assert.equal(res.committed, true);
			assert.equal(res.pendingCleanupPath, null);
			assert.equal(res.cleanupError, null);
			assert.equal(lstatSync(unreadableTarget).isFile(), true);
			assert.equal(readFileSync(unreadableTarget, "utf8"), withCallback ? "REPLACED_CB" : "REPLACED_NOCB");
		}
	}

	if (process.platform === "darwin") {
		for (const withCallback of [false, true]) {
			const uchgTarget = join(nativeWriteRoot, withCallback ? "uchg-cb-dir" : "uchg-nocb-dir");
			mkdirSync(join(uchgTarget, "locked-sub"), { recursive: true });
			const immutableFile = join(uchgTarget, "locked-sub", "immutable.txt");
			writeFileSync(immutableFile, "IMMUTABLE_OLD", "utf8");
			execFileSync("chflags", ["uchg", immutableFile]);
			let res;
			try {
				res = safeWriteBytes(
					nativeWriteRoot,
					uchgTarget,
					Buffer.from("COMMITTED_NEW_CONTENT", "utf8"),
					withCallback ? { onBeforeMutate: () => {} } : undefined,
				);
				assert.equal(res.committed, true);
				assert.equal(res.atomicVisibility, true);
				assert.equal(lstatSync(uchgTarget).isFile(), true);
				assert.equal(readFileSync(uchgTarget, "utf8"), "COMMITTED_NEW_CONTENT");
				assert.ok(typeof res.pendingCleanupPath === "string" && existsSync(res.pendingCleanupPath));
				assert.ok(res.cleanupError instanceof Error);
				execFileSync("chflags", ["nouchg", join(res.pendingCleanupPath, "locked-sub", "immutable.txt")]);
				retrySafeWriteCleanup(nativeWriteRoot, res.pendingCleanupPath);
				assert.equal(existsSync(res.pendingCleanupPath), false);
			} finally {
				if (res?.pendingCleanupPath && existsSync(res.pendingCleanupPath)) {
					try {
						execFileSync("chflags", ["-R", "nouchg", res.pendingCleanupPath]);
					} catch {}
					rmSync(res.pendingCleanupPath, { recursive: true, force: true });
				}
			}
		}
	}

	// 6c. Concurrent readers observe zero missing-destination states across 40 directory-to-file
	//     replacements whenever atomic exchange is reported (`atomicVisibility: true`), and
	//     `recoverInterruptedSafeWrite` recovers a two-step replacement interrupted between renames.
	{
		const concurrentRoot = join(nativeWriteRoot, "concurrent-visibility");
		mkdirSync(concurrentRoot, { recursive: true });
		const readerProbeCode = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { safeWriteBytes } from ${JSON.stringify(safepathModuleUrl)};

const root = ${JSON.stringify(concurrentRoot)};
const trials = 40;
const targets = [];
for (let i = 0; i < trials; i += 1) {
  const p = join(root, "slot-" + i);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(join(p, "member.txt"), "old-" + i, "utf8");
  targets.push(p);
}

// Shared control: ctrl[0] = active index (-1 = idle, -2 = stop), ctrl[1] = ready ack, ctrl[2] = missing count
const ctrlBuf = new SharedArrayBuffer(12);
const ctrl = new Int32Array(ctrlBuf);
Atomics.store(ctrl, 0, -1);

const readerCode = [
  'import fs from "node:fs";',
  'import { workerData } from "node:worker_threads";',
  'const ctrl = new Int32Array(workerData.ctrlBuf);',
  'const targets = workerData.targets;',
  'while (true) {',
  '  const idx = Atomics.load(ctrl, 0);',
  '  if (idx === -2) break;',
  '  if (idx >= 0) {',
  '    Atomics.store(ctrl, 1, idx);',
  '    const p = targets[idx];',
  '    while (Atomics.load(ctrl, 0) === idx) {',
  '      if (fs.lstatSync(p, { throwIfNoEntry: false }) === undefined) {',
  '        Atomics.add(ctrl, 2, 1);',
  '        break;',
  '      }',
  '    }',
  '  }',
  '}',
].join("\\n");

const readerUrl = new URL("data:text/javascript;base64," + Buffer.from(readerCode, "utf8").toString("base64"));
const reader = new Worker(readerUrl, { workerData: { ctrlBuf, targets } });
let atomicTrials = 0;
try {
  for (let i = 0; i < trials; i += 1) {
    const beforeMissing = Atomics.load(ctrl, 2);
    Atomics.store(ctrl, 1, -1);
    Atomics.store(ctrl, 0, i);
    while (Atomics.load(ctrl, 1) !== i) {
      // Spin briefly until reader is actively sampling target[i].
    }
    const res = safeWriteBytes(
      root,
      targets[i],
      Buffer.from("new-" + i, "utf8"),
      i % 2 === 1 ? { onBeforeMutate: () => {} } : undefined,
    );
    Atomics.store(ctrl, 0, -1);
    const afterMissing = Atomics.load(ctrl, 2);
    if (res.atomicVisibility) {
      atomicTrials += 1;
      assert.equal(afterMissing, beforeMissing, "atomic directory replacement must never expose missing destination (trial " + i + ")");
    }
  }
} finally {
  Atomics.store(ctrl, 0, -2);
  await reader.terminate();
}
if (process.platform === "darwin") {
  assert.equal(atomicTrials, trials, "expected all 40 macOS trials to use atomic RENAME_SWAP");
}
`;
		const readerRes = spawnSync(process.execPath, ["--input-type=module", "-e", readerProbeCode], {
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(readerRes.status, 0, `Concurrent reader visibility probe failed: ${readerRes.stderr || readerRes.stdout}`);

		// Recovery of an interrupted two-step replacement between rename(leaf, backup) and rename(temp, leaf),
		// including two successive generations, non-resurrection of committed backups, ambiguity preservation,
		// and active-transaction serialization:
		const recRoot = join(nativeWriteRoot, "two-step-recovery");
		mkdirSync(recRoot, { recursive: true });
		const recTarget = join(recRoot, "interrupted-dir");
		const leafTag = createHash("sha256").update("interrupted-dir", "utf8").digest("hex").slice(0, 12);
		const pairedBak = join(recRoot, `.fht-bak-${leafTag}-abcd1234.tmp`);
		const pairedTmp = join(recRoot, ".fht-safe-abcd1234.tmp");
		const pairedTx = join(recRoot, `.fht-tx-${leafTag}-abcd1234.json`);
		mkdirSync(pairedBak, { recursive: true });
		writeFileSync(join(pairedBak, "survive.txt"), "RESTORED_FROM_BACKUP", "utf8");
		writeFileSync(pairedTmp, "UNPROMOTED_STAGED", "utf8");
		writeFileSync(
			pairedTx,
			`${JSON.stringify({
				v: 1,
				leaf: "interrupted-dir",
				leafTag,
				token: "abcd1234",
				tempName: ".fht-safe-abcd1234.tmp",
				backupName: `.fht-bak-${leafTag}-abcd1234.tmp`,
				phase: "displacing",
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(recRoot, recTarget), "restored");
		assert.equal(lstatSync(recTarget).isDirectory(), true);
		assert.equal(readFileSync(join(recTarget, "survive.txt"), "utf8"), "RESTORED_FROM_BACKUP");
		assert.equal(existsSync(pairedBak), false);
		assert.equal(existsSync(pairedTmp), false);
		assert.equal(existsSync(pairedTx), false);

		// Two successive generations: Gen 1 left a committed pending backup sorting lexicographically BEFORE Gen 2;
		// Gen 2 was interrupted mid-replacement (`phase: "displacing"`). Recovery must restore Gen 2 (never Gen 1)
		// and must never delete Gen 2's directory in favor of Gen 1.
		rmSync(recTarget, { recursive: true, force: true });
		const gen1Bak = join(recRoot, `.fht-bak-${leafTag}-0000gen1.tmp`);
		const gen1Tx = join(recRoot, `.fht-tx-${leafTag}-0000gen1.json`);
		const gen2Bak = join(recRoot, `.fht-bak-${leafTag}-zzzzgen2.tmp`);
		const gen2Tmp = join(recRoot, ".fht-safe-zzzzgen2.tmp");
		const gen2Tx = join(recRoot, `.fht-tx-${leafTag}-zzzzgen2.json`);
		mkdirSync(gen1Bak, { recursive: true });
		writeFileSync(join(gen1Bak, "survive.txt"), "GEN1_STALE_BACKUP", "utf8");
		if (process.platform === "darwin") {
			execFileSync("chflags", ["uchg", join(gen1Bak, "survive.txt")]);
		}
		writeFileSync(
			gen1Tx,
			`${JSON.stringify({
				v: 1,
				leaf: "interrupted-dir",
				leafTag,
				token: "0000gen1",
				tempName: ".fht-safe-0000gen1.tmp",
				backupName: `.fht-bak-${leafTag}-0000gen1.tmp`,
				phase: "committed",
			})}\n`,
			"utf8",
		);
		mkdirSync(gen2Bak, { recursive: true });
		writeFileSync(join(gen2Bak, "survive.txt"), "GEN2_CURRENT_DIRECTORY", "utf8");
		writeFileSync(gen2Tmp, "GEN2_UNPROMOTED_STAGED", "utf8");
		writeFileSync(
			gen2Tx,
			`${JSON.stringify({
				v: 1,
				leaf: "interrupted-dir",
				leafTag,
				token: "zzzzgen2",
				tempName: ".fht-safe-zzzzgen2.tmp",
				backupName: `.fht-bak-${leafTag}-zzzzgen2.tmp`,
				phase: "displacing",
			})}\n`,
			"utf8",
		);
		try {
			assert.equal(recoverInterruptedSafeWrite(recRoot, recTarget), "restored");
			assert.equal(lstatSync(recTarget).isDirectory(), true);
			assert.equal(readFileSync(join(recTarget, "survive.txt"), "utf8"), "GEN2_CURRENT_DIRECTORY");
			assert.equal(existsSync(gen2Bak), false);
			assert.equal(existsSync(gen2Tmp), false);
			assert.equal(existsSync(gen2Tx), false);

			// Intentionally deleting the target while a stale committed backup remains must NOT resurrect the target.
			rmSync(recTarget, { recursive: true, force: true });
			if (!existsSync(gen1Bak)) {
				mkdirSync(gen1Bak, { recursive: true });
				writeFileSync(join(gen1Bak, "survive.txt"), "GEN1_STALE_BACKUP", "utf8");
				writeFileSync(
					gen1Tx,
					`${JSON.stringify({
						v: 1,
						leaf: "interrupted-dir",
						leafTag,
						token: "0000gen1",
						tempName: ".fht-safe-0000gen1.tmp",
						backupName: `.fht-bak-${leafTag}-0000gen1.tmp`,
						phase: "committed",
					})}\n`,
					"utf8",
				);
			}
			assert.equal(recoverInterruptedSafeWrite(recRoot, recTarget), "missing");
			assert.equal(existsSync(recTarget), false, "stale committed backup must never resurrect an intentionally deleted target");
		} finally {
			if (process.platform === "darwin" && existsSync(join(gen1Bak, "survive.txt"))) {
				try {
					execFileSync("chflags", ["nouchg", join(gen1Bak, "survive.txt")]);
				} catch {}
			}
			rmSync(gen1Bak, { recursive: true, force: true });
			rmSync(gen1Tx, { force: true });
		}

		// Unrecorded backup without a durable transaction record is treated as ambiguous and preserved untouched.
		const unrecBak = join(recRoot, `.fht-bak-${leafTag}-unrecorded.tmp`);
		mkdirSync(unrecBak, { recursive: true });
		writeFileSync(join(unrecBak, "keep.txt"), "AMBIGUOUS_CANDIDATE", "utf8");
		assert.equal(recoverInterruptedSafeWrite(recRoot, recTarget), "ambiguous");
		assert.equal(existsSync(recTarget), false);
		assert.equal(readFileSync(join(unrecBak, "keep.txt"), "utf8"), "AMBIGUOUS_CANDIDATE");
		rmSync(unrecBak, { recursive: true, force: true });

		// Recovery serializes with active transactions for the same destination (`EBUSY`) and refuses symlink ancestors.
		const activeTarget = join(recRoot, "active-dest.txt");
		let busySawCode = "";
		safeWriteBytes(recRoot, activeTarget, Buffer.from("ACTIVE_DONE", "utf8"), {
			onBeforeMutate: () => {
				try {
					recoverInterruptedSafeWrite(recRoot, activeTarget);
				} catch (err) {
					busySawCode = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
				}
			},
		});
		assert.equal(busySawCode, "EBUSY");
		assert.equal(readFileSync(activeTarget, "utf8"), "ACTIVE_DONE");

		const outsideRecDir = join(ws.root, "outside-rec-dir");
		mkdirSync(outsideRecDir, { recursive: true });
		const recLinkParent = join(recRoot, "link-parent");
		symlinkSync(outsideRecDir, recLinkParent, process.platform === "win32" ? "junction" : "dir");
		assert.throws(() => recoverInterruptedSafeWrite(recRoot, join(recLinkParent, "leaf")), OutsideRootError);
		rmSync(recLinkParent, { recursive: true, force: true });
	}

	// 7. Fallback safeWriteBytes path (exercised when win32 fallback is selected without PowerShell):
	//    selects its branch via production `hasFallbackDirectoryHandleCapability`, verifies non-destructive probing,
	//    handle-relative staging/promotion/cleanup (including parent replacement BEFORE staging),
	//    attribute failure, post-commit pending backup cleanup, and cancellation cleanup propagation.
	const fallbackDir = join(ws.root, "win-fallback-probe");
	mkdirSync(fallbackDir, { recursive: true });
	const fallbackProbeCode = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

Object.defineProperty(process, "platform", { value: "win32" });
process.env.SystemRoot = "/nonexistent-win-root";

const rootDir = ${JSON.stringify(fallbackDir)};
const {
  OutsideRootError,
  SafeWriteAbortCleanupError,
  hasFallbackDirectoryHandleCapability,
  safeWriteBytes,
  WIN32_WRITE_PS_STDIN_BOOTSTRAP_ENCODED,
} = await import(${JSON.stringify(safepathModuleUrl)});
assert.ok(WIN32_WRITE_PS_STDIN_BOOTSTRAP_ENCODED.length < 4096, "write bootstrap -EncodedCommand must fit far under 32,767 chars");

const hasDescriptorCleanup = hasFallbackDirectoryHandleCapability(rootDir);

if (!hasDescriptorCleanup) {
  // Host or permission sandbox without usable descriptor-relative staging/cleanup: refuse before staging any file.
  const refusalDir = join(rootDir, "win-no-desc-cleanup");
  fs.mkdirSync(refusalDir, { recursive: true });
  let cbCalled = false;
  assert.throws(
    () =>
      safeWriteBytes(rootDir, join(refusalDir, "child.txt"), Buffer.from("NO_STAGE", "utf8"), {
        onBeforeMutate: () => {
          cbCalled = true;
        },
      }),
    /before staging/,
  );
  assert.equal(cbCalled, false, "callback must not run when descriptor cleanup is unavailable");
  assert.deepEqual(fs.readdirSync(refusalDir), [], "must not stage any file when descriptor cleanup is unavailable");
} else {
  // (a) Stable nested callback write resolves canonical root once.
  const origRealpath = fs.realpathSync;
  let rootResolutions = 0;
  const countedRealpath = (...args) => {
    if (args[0] === rootDir) rootResolutions += 1;
    return origRealpath(...args);
  };
  Object.assign(countedRealpath, origRealpath);
  fs.realpathSync = countedRealpath;
  syncBuiltinESMExports();
  try {
    let cbCount = 0;
    safeWriteBytes(rootDir, join(rootDir, "stable-parent", "child.txt"), Buffer.from("ok", "utf8"), {
      onBeforeMutate: () => { cbCount += 1; },
    });
    assert.equal(cbCount, 1);
    assert.equal(rootResolutions, 1, "nested callback write must resolve rootDir once");
    assert.equal(fs.readFileSync(join(rootDir, "stable-parent", "child.txt"), "utf8"), "ok");
  } finally {
    fs.realpathSync = origRealpath;
    syncBuiltinESMExports();
  }

  // (b) Sibling move, deep subtree move, AND parent replacement BEFORE staging creates the temp file
  //     all raise OutsideRootError and leave both the moved directory and replacement directory empty.
  const stageParent = join(rootDir, "stage-parent");
  const movedParent = join(rootDir, "stage-parent-moved");
  assert.throws(
    () =>
      safeWriteBytes(rootDir, join(stageParent, "secret.txt"), Buffer.from("STAGED_PAYLOAD", "utf8"), {
        onBeforeMutate: () => {
          fs.renameSync(stageParent, movedParent);
        },
      }),
    OutsideRootError,
  );
  assert.equal(fs.existsSync(stageParent), false);
  assert.deepEqual(fs.readdirSync(movedParent), [], "moved sibling staging parent must be empty");

  const deepOrig = join(rootDir, "original");
  const deepDestContainer = join(rootDir, "other", "nested");
  const deepMoved = join(deepDestContainer, "moved");
  fs.mkdirSync(deepDestContainer, { recursive: true });
  assert.throws(
    () =>
      safeWriteBytes(rootDir, join(deepOrig, "secret.txt"), Buffer.from("DEEP_PAYLOAD", "utf8"), {
        onBeforeMutate: () => {
          fs.renameSync(deepOrig, deepMoved);
        },
      }),
    OutsideRootError,
  );
  assert.equal(fs.existsSync(deepOrig), false);
  assert.deepEqual(fs.readdirSync(deepMoved), [], "deeply moved staging parent must be empty");

  // Parent replacement AFTER capability probe and BEFORE temp creation still stages and cleans up on heldParentFd.
  const preStageDir = join(rootDir, "pre-stage-swap");
  const preStageMoved = join(rootDir, "pre-stage-swap-moved");
  fs.mkdirSync(preStageDir, { recursive: true });
  const origExecForSwap = childProcess.execFileSync;
  const origOpenForSwap = fs.openSync;
  let swappedBeforeCreate = false;
  childProcess.execFileSync = (file, args, opts) => {
    if (!swappedBeforeCreate && file === "/usr/bin/perl" && opts && opts.input) {
      swappedBeforeCreate = true;
      fs.renameSync(preStageDir, preStageMoved);
      fs.mkdirSync(preStageDir, { recursive: true });
    }
    return origExecForSwap(file, args, opts);
  };
  fs.openSync = (p, flags, mode) => {
    if (!swappedBeforeCreate && typeof p === "string" && p.includes("/proc/self/fd/") && p.includes("/.fht-safe-")) {
      swappedBeforeCreate = true;
      fs.renameSync(preStageDir, preStageMoved);
      fs.mkdirSync(preStageDir, { recursive: true });
    }
    return origOpenForSwap(p, flags, mode);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => safeWriteBytes(rootDir, join(preStageDir, "item.txt"), Buffer.from("PRE_STAGE_RACE", "utf8")),
      OutsideRootError,
    );
  } finally {
    childProcess.execFileSync = origExecForSwap;
    fs.openSync = origOpenForSwap;
    syncBuiltinESMExports();
  }
  assert.equal(swappedBeforeCreate, true, "expected pre-staging swap hook to fire");
  assert.deepEqual(fs.readdirSync(preStageDir), [], "replacement directory must never receive staged temp file");
  assert.deepEqual(fs.readdirSync(preStageMoved), [], "original held directory must have its staged temp file cleaned up");

  // (c) Non-destructive capability probe preserves any pre-existing probe-named file, and exclusive temp
  //     collision raises EEXIST without deleting the pre-existing temp file.
  const collisionDir = join(rootDir, "collision-dir");
  fs.mkdirSync(collisionDir, { recursive: true });
  const fixedUuid = "11111111-2222-4333-8444-555555555555";
  const preExistingProbe = join(collisionDir, ".fht-probe-" + fixedUuid + ".tmp");
  fs.writeFileSync(preExistingProbe, "PRE_EXISTING_PROBE_FILE", "utf8");
  const origRandomUUID = crypto.randomUUID;
  crypto.randomUUID = () => fixedUuid;
  syncBuiltinESMExports();
  try {
    safeWriteBytes(rootDir, join(collisionDir, "first-ok.txt"), Buffer.from("FIRST_OK", "utf8"));
    assert.equal(fs.readFileSync(preExistingProbe, "utf8"), "PRE_EXISTING_PROBE_FILE", "capability probe must never delete a pre-existing file");

    const preExistingTemp = join(collisionDir, ".fht-safe-11111111.tmp");
    fs.writeFileSync(preExistingTemp, "OTHER_WRITER_BYTES", "utf8");
    assert.throws(
      () => safeWriteBytes(rootDir, join(collisionDir, "dest.txt"), Buffer.from("NEW_BYTES", "utf8")),
      (err) => Boolean(err && typeof err === "object" && "code" in err && err.code === "EEXIST"),
    );
    assert.equal(fs.readFileSync(preExistingTemp, "utf8"), "OTHER_WRITER_BYTES", "collision must preserve pre-existing temp file");
    assert.equal(fs.readFileSync(preExistingProbe, "utf8"), "PRE_EXISTING_PROBE_FILE", "pre-existing probe-named file must still survive");
  } finally {
    crypto.randomUUID = origRandomUUID;
    syncBuiltinESMExports();
  }

  // (d) Unavailable directory descriptor fails BEFORE staging any temp file.
  const noDescDir = join(rootDir, "no-desc-dir");
  fs.mkdirSync(noDescDir, { recursive: true });
  const origOpenSync = fs.openSync;
  fs.openSync = (p, flags, mode) => {
    if (typeof flags === "number" && (flags & (fs.constants.O_DIRECTORY || 0)) !== 0) {
      throw Object.assign(new Error("EISDIR: simulated no directory fd"), { code: "EISDIR" });
    }
    return origOpenSync(p, flags, mode);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => safeWriteBytes(rootDir, join(noDescDir, "file.txt"), Buffer.from("NO_STAGE", "utf8")));
  } finally {
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();
  }
  assert.deepEqual(fs.readdirSync(noDescDir), [], "must fail before staging when directory descriptor is unavailable");

  // (e) Attribute-setting failure aborts before promotion, preserves existing destination, and cleans up staged temp.
  const attrFailDir = join(rootDir, "attr-fail-dir");
  fs.mkdirSync(attrFailDir, { recursive: true });
  const attrTarget = join(attrFailDir, "existing.txt");
  fs.writeFileSync(attrTarget, "KEEP_EXISTING", "utf8");
  const origFchmodSync = fs.fchmodSync;
  const origExecForAttr = childProcess.execFileSync;
  fs.fchmodSync = () => {
    throw Object.assign(new Error("EPERM: simulated attribute update failure"), { code: "EPERM" });
  };
  childProcess.execFileSync = (file, args, opts) => {
    if (file === "/usr/bin/perl" && opts && opts.input && Array.isArray(args) && args.includes(String(0o444))) {
      const patchedArgs = [...args];
      patchedArgs[1] = patchedArgs[1].replace("chmod($mode, $tfh)", "(0)");
      return origExecForAttr(file, patchedArgs, opts);
    }
    return origExecForAttr(file, args, opts);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => safeWriteBytes(rootDir, attrTarget, Buffer.from("MUST_NOT_PROMOTE", "utf8"), { mode: 0o444 }),
      /(simulated attribute update failure|Failed to apply file attributes)/,
    );
  } finally {
    fs.fchmodSync = origFchmodSync;
    childProcess.execFileSync = origExecForAttr;
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(attrTarget, "utf8"), "KEEP_EXISTING");
  assert.deepEqual(fs.readdirSync(attrFailDir), ["existing.txt"], "staged temp must be cleaned up when attribute update fails");

  // (f) Cleanup failures after cancellation propagate SafeWriteAbortCleanupError alongside cancellation.
  const cleanupFailDir = join(rootDir, "cleanup-fail-dir");
  fs.mkdirSync(cleanupFailDir, { recursive: true });
  const origUnlinkSync = fs.unlinkSync;
  const origExecFileSync = childProcess.execFileSync;
  fs.unlinkSync = (p) => {
    if (typeof p === "string" && p.includes("/.fht-safe-")) {
      throw Object.assign(new Error("EIO: simulated procfs cleanup failure"), { code: "EIO" });
    }
    return origUnlinkSync(p);
  };
  childProcess.execFileSync = (file, args, opts) => {
    if (file === "/usr/bin/perl" && (!opts || !opts.input) && Array.isArray(args) && args.some((a) => typeof a === "string" && a.startsWith(".fht-safe-"))) {
      throw new Error("simulated perl unlink failure");
    }
    return origExecFileSync(file, args, opts);
  };
  syncBuiltinESMExports();
  try {
    let caught = null;
    try {
      safeWriteBytes(rootDir, join(cleanupFailDir, "cancel.txt"), Buffer.from("CLEANUP_PROBE", "utf8"), {
        onBeforeMutate: () => {
          throw new Error("cancel callback");
        },
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof SafeWriteAbortCleanupError, "expected SafeWriteAbortCleanupError");
    assert.equal(caught.cancellationError.message, "cancel callback");
    assert.match(caught.cleanupError.message, /simulated (procfs cleanup|perl unlink) failure/);
  } finally {
    fs.unlinkSync = origUnlinkSync;
    childProcess.execFileSync = origExecFileSync;
    syncBuiltinESMExports();
    fs.rmSync(cleanupFailDir, { recursive: true, force: true });
  }
}
`;
	const fallbackProbeRes = spawnSync(process.execPath, ["--input-type=module", "-e", fallbackProbeCode], {
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(fallbackProbeRes.status, 0, `Fallback safeWriteBytes probe failed: ${fallbackProbeRes.stderr || fallbackProbeRes.stdout}`);

	// 8. Under Node `--permission` with `--allow-fs-read=*` and `--allow-fs-write=<dir>` ONLY (child-process disabled),
	//    BOTH `hasFallbackDirectoryHandleCapability` (inside `fallbackProbeCode`) AND direct `safeWriteBytes` accurately
	//    select the refusal branch before staging, never run `onBeforeMutate`, and leave zero `.fht-safe-*.tmp` files.
	if ((permHelp.stdout || "").includes("--permission")) {
		const permFlag = (permHelp.stdout || "").includes("--experimental-permission") && !(permHelp.stdout || "").includes("\n  --permission")
			? "--experimental-permission"
			: "--permission";
		const permFallbackDir = realpathSync(
			(() => {
				const d = join(ws.root, "perm-no-child-fallback");
				mkdirSync(d, { recursive: true });
				return d;
			})(),
		);
		const permFallbackProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";

Object.defineProperty(process, "platform", { value: "win32" });
process.env.SystemRoot = "/nonexistent-win-root";

const rootDir = ${JSON.stringify(permFallbackDir)};
const { hasFallbackDirectoryHandleCapability, safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
assert.equal(hasFallbackDirectoryHandleCapability(rootDir), false, "capability check must report false when child-process permission is disabled");
let callbackEntered = false;
assert.throws(
  () =>
    safeWriteBytes(rootDir, join(rootDir, "blocked.txt"), Buffer.from("MUST_NOT_STAGE", "utf8"), {
      onBeforeMutate: () => {
        callbackEntered = true;
        throw new Error("cancel fixture");
      },
    }),
  /before staging/,
);
assert.equal(callbackEntered, false, "onBeforeMutate must not run when descriptor cleanup cannot execute");
assert.deepEqual(fs.readdirSync(rootDir), [], "no .fht-safe-*.tmp file may be staged when child-process permission is disabled");
`;
		const permFallbackRes = spawnSync(
			process.execPath,
			[
				permFlag,
				"--allow-fs-read=*",
				`--allow-fs-write=${permFallbackDir}`,
				"--input-type=module",
				"-e",
				permFallbackProbe,
			],
			{ encoding: "utf8", timeout: 15_000 },
		);
		assert.equal(
			permFallbackRes.status,
			0,
			`Permission fallback probe failed: ${permFallbackRes.stderr || permFallbackRes.stdout}`,
		);
		assert.deepEqual(readdirSync(permFallbackDir), []);

		// Also run fallbackProbeCode itself under `--permission` without `--allow-child-process` to prove branch selection works in permission mode!
		const permBranchDir = realpathSync(
			(() => {
				const d = join(ws.root, "perm-branch-select");
				mkdirSync(d, { recursive: true });
				return d;
			})(),
		);
		const permBranchCode = fallbackProbeCode.replace(JSON.stringify(fallbackDir), JSON.stringify(permBranchDir));
		const permBranchRes = spawnSync(
			process.execPath,
			[
				permFlag,
				"--allow-fs-read=*",
				`--allow-fs-write=${permBranchDir}`,
				"--input-type=module",
				"-e",
				permBranchCode,
			],
			{ encoding: "utf8", timeout: 15_000 },
		);
		assert.equal(
			permBranchRes.status,
			0,
			`Permission branch-selection probe failed: ${permBranchRes.stderr || permBranchRes.stdout}`,
		);
	}
});

test(
	"Windows directory-to-file safeWriteBytes preserves every original file when an open file blocks replacement",
	{ skip: process.platform !== "win32" },
	async (t) => {
		const ws = makeWorkspace("fht-win-dir-replace-busy-");
		t.after(ws.clean);
		const targetDir = join(ws.workdir, "busy-replace-dir");
		mkdirSync(join(targetDir, "sub"), { recursive: true });
		writeFileSync(join(targetDir, "00-alpha.txt"), "ALPHA_ORIGINAL", "utf8");
		writeFileSync(join(targetDir, "01-beta.txt"), "BETA_ORIGINAL", "utf8");
		const busyFile = join(targetDir, "sub", "99-busy.txt");
		writeFileSync(busyFile, "BUSY_ORIGINAL", "utf8");

		const systemRoot = process.env["SystemRoot"] || "C:\\Windows";
		const psExe = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		const holdScript = [
			"$ErrorActionPreference = 'Stop'",
			`$f = [System.IO.File]::Open(${JSON.stringify(busyFile)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
			"[Console]::Out.WriteLine('LOCKED')",
			"[Console]::Out.Flush()",
			"[Console]::In.ReadLine() | Out-Null",
			"$f.Close()",
		].join("; ");
		const holder = spawn(psExe, ["-NoProfile", "-NonInteractive", "-Command", holdScript], {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		try {
			await new Promise<void>((resolveReady, rejectReady) => {
				let out = "";
				holder.stdout.setEncoding("utf8");
				holder.stdout.on("data", (chunk: string) => {
					out += chunk;
					if (out.includes("LOCKED")) resolveReady();
				});
				holder.once("error", rejectReady);
				holder.once("exit", (code) => {
					if (!out.includes("LOCKED")) rejectReady(new Error(`holder exited early (${code})`));
				});
			});

			assert.throws(() => safeWriteBytes(ws.workdir, targetDir, Buffer.from("REPLACED", "utf8")));
		} finally {
			try {
				holder.stdin.write("\n");
				holder.stdin.end();
			} catch {
				// Ignore stdin close errors.
			}
			try {
				holder.kill();
			} catch {
				// Already exited.
			}
		}

		assert.equal(lstatSync(targetDir).isDirectory(), true, "target directory must remain intact on blocked replacement");
		assert.equal(readFileSync(join(targetDir, "00-alpha.txt"), "utf8"), "ALPHA_ORIGINAL");
		assert.equal(readFileSync(join(targetDir, "01-beta.txt"), "utf8"), "BETA_ORIGINAL");
		assert.equal(readFileSync(busyFile, "utf8"), "BUSY_ORIGINAL");
		assert.deepEqual(
			readdirSync(ws.workdir).filter((name) => name.startsWith(".fht-")),
			[],
			"no .fht-safe-* or .fht-bak-* siblings may remain after blocked directory replacement",
		);
	},
);

test(
	"Windows traverse-only parent ACL denying FILE_LIST_DIRECTORY permits readLocalImageBytes",
	{ skip: process.platform !== "win32" },
	(t) => {
		const ws = makeWorkspace("fht-win-traverse-acl-");
		t.after(ws.clean);
		const traverseParent = join(ws.workdir, "traverse-only-win");
		const nestedDir = join(traverseParent, "nested");
		mkdirSync(nestedDir, { recursive: true });
		const imgPath = join(nestedDir, "diagram.png");
		writeFileSync(imgPath, VALID_PNG);
		const user = process.env["USERNAME"] || "";
		assert.ok(user.length > 0, "USERNAME must be present on Windows");
		try {
			execFileSync(
				"icacls",
				[traverseParent, "/inheritance:r", "/grant:r", `${user}:(X,RA)`, "/deny", `${user}:(RD)`],
				{ stdio: "pipe", windowsHide: true },
			);
			assert.throws(() => readdirSync(traverseParent));
			const bytes = readLocalImageBytes(imgPath, ws.workdir);
			assert.deepEqual(bytes, VALID_PNG);
		} finally {
			try {
				execFileSync("icacls", [traverseParent, "/reset", "/T", "/C"], { stdio: "ignore", windowsHide: true });
			} catch {
				// Best-effort ACL restore before workspace cleanup.
			}
		}
	},
);

test("safeWriteBytes and Snapshots preserve committed promotions under cleanup timeouts, relocate moved cleanup directories, fallback on EOPNOTSUPP, exclude pending backups from checkpoints, and dispose retained abort brokers", async (t) => {
	const ws = makeWorkspace("fht-wave-safewrite-snapshots-");
	t.after(ws.clean);
	const safepathModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url)),
	).href;
	const snapshotsModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/snapshots.js", import.meta.url)),
	).href;

	// 1. Bounded post-commit cleanup timeout on a 6,000-file directory never reports a committed replacement as failed.
	{
		const bigRoot = join(ws.root, "big-cleanup-timeout");
		const bigTarget = join(bigRoot, "dir-6000");
		mkdirSync(bigTarget, { recursive: true });
		for (let bucket = 0; bucket < 60; bucket += 1) {
			const sub = join(bigTarget, `b-${bucket}`);
			mkdirSync(sub, { recursive: true });
			for (let item = 0; item < 100; item += 1) {
				writeFileSync(join(sub, `f-${item}.txt`), "x", "utf8");
			}
		}
		const timeoutProbeCode = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { retrySafeWriteCleanup, safeWriteBytes } from ${JSON.stringify(safepathModuleUrl)};

const origExec = childProcess.execFileSync;
childProcess.execFileSync = (file, args, opts) => {
  // Shorten non-promotion cleanup helper timeout to 20 ms while leaving promotion intact.
  if (file === "/usr/bin/perl" && Array.isArray(args) && typeof args[1] === "string" && args[1].includes("NOT_LOCATED:") && !args[1].includes("promote_only")) {
    return origExec(file, args, { ...(opts || {}), timeout: 20 });
  }
  return origExec(file, args, opts);
};
syncBuiltinESMExports();
let res;
try {
  res = safeWriteBytes(${JSON.stringify(bigRoot)}, ${JSON.stringify(bigTarget)}, Buffer.from("COMMITTED_6000", "utf8"), {
    cleanupTimeoutMs: 20,
  });
} finally {
  childProcess.execFileSync = origExec;
  syncBuiltinESMExports();
}
assert.equal(res.committed, true);
assert.equal(fs.lstatSync(${JSON.stringify(bigTarget)}).isFile(), true);
assert.equal(fs.readFileSync(${JSON.stringify(bigTarget)}, "utf8"), "COMMITTED_6000");
if (res.pendingCleanupPath) {
  assert.ok(res.cleanupError instanceof Error);
  retrySafeWriteCleanup(${JSON.stringify(bigRoot)}, res);
  assert.equal(fs.existsSync(res.pendingCleanupPath), false);
}
assert.deepEqual(
  fs.readdirSync(${JSON.stringify(bigRoot)}).filter((n) => n.startsWith(".fht-")),
  [],
);
`;
		const timeoutRes = spawnSync(process.execPath, ["--input-type=module", "-e", timeoutProbeCode], {
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(timeoutRes.status, 0, `6,000-file cleanup timeout probe failed: ${timeoutRes.stderr || timeoutRes.stdout}`);
	}

	// 2. Unsupported atomic exchange (EOPNOTSUPP / ENOTSUP) falls back cleanly to two-rename replacement with atomicVisibility: false.
	if (process.platform === "darwin" || process.platform === "linux") {
		const enotsupRoot = join(ws.root, "enotsup-fallback");
		mkdirSync(enotsupRoot, { recursive: true });
		const errnoVal = process.platform === "darwin" ? 45 : 95;
		const enotsupProbeCode = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { safeWriteBytes } from ${JSON.stringify(safepathModuleUrl)};

const root = ${JSON.stringify(enotsupRoot)};
const origExec = childProcess.execFileSync;
childProcess.execFileSync = (file, args, opts) => {
  if (file === "/usr/bin/perl" && Array.isArray(args) && typeof args[1] === "string") {
    let script = args[1];
    if (script.includes("sub renameat_swap_fd {")) {
      script = script.replace(
        "sub renameat_swap_fd {",
        "sub renameat_swap_fd { $! = ${errnoVal}; return 0;",
      );
      const patched = [...args];
      patched[1] = script;
      return origExec(file, patched, opts);
    }
  }
  return origExec(file, args, opts);
};
syncBuiltinESMExports();
try {
  for (const withCb of [false, true]) {
    const dirTarget = join(root, withCb ? "swap-cb" : "swap-nocb");
    fs.mkdirSync(join(dirTarget, "nested"), { recursive: true });
    fs.writeFileSync(join(dirTarget, "nested", "old.txt"), "OLD_CONTENT", "utf8");
    const res = safeWriteBytes(
      root,
      dirTarget,
      Buffer.from(withCb ? "TWO_RENAME_CB" : "TWO_RENAME_NOCB", "utf8"),
      withCb ? { onBeforeMutate: () => {} } : undefined,
    );
    assert.equal(res.committed, true);
    assert.equal(res.atomicVisibility, false, "EOPNOTSUPP fallback must report atomicVisibility: false");
    assert.equal(res.pendingCleanupPath, null);
    assert.equal(fs.lstatSync(dirTarget).isFile(), true);
    assert.equal(fs.readFileSync(dirTarget, "utf8"), withCb ? "TWO_RENAME_CB" : "TWO_RENAME_NOCB");
  }
} finally {
  childProcess.execFileSync = origExec;
  syncBuiltinESMExports();
}
assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith(".fht-")), []);
`;
		const enotsupRes = spawnSync(process.execPath, ["--input-type=module", "-e", enotsupProbeCode], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(enotsupRes.status, 0, `EOPNOTSUPP fallback probe failed: ${enotsupRes.stderr || enotsupRes.stdout}`);
	}

	// 3. Deferred cleanup retry preserves directory handle and verifiable parent/entry identities across parent directory moves,
	//    and reports ENOENT rather than silent success when the original entry cannot be located.
	if (process.platform === "darwin") {
		const moveRoot = join(ws.root, "moved-parent-retry");
		const origParent = join(moveRoot, "orig-parent");
		const movedParent = join(moveRoot, "moved-parent");
		mkdirSync(origParent, { recursive: true });
		let abortErr: SafeWriteAbortCleanupError | null = null;
		let stagedName = "";
		try {
			safeWriteBytes(moveRoot, join(origParent, "item.txt"), Buffer.from("STAGED_IMMUTABLE", "utf8"), {
				onBeforeMutate: () => {
					const found = readdirSync(origParent).find((n) => n.startsWith(".fht-safe-"));
					assert.ok(found, "expected staged temp file in origParent");
					stagedName = found;
					execFileSync("chflags", ["uchg", join(origParent, found)]);
					throw new Error("cancel with immutable staged file");
				},
			});
			assert.fail("expected SafeWriteAbortCleanupError");
		} catch (err) {
			assert.ok(err instanceof SafeWriteAbortCleanupError);
			abortErr = err;
		}
		try {
			renameSync(origParent, movedParent);
			mkdirSync(origParent, { recursive: true });
			execFileSync("chflags", ["nouchg", join(movedParent, stagedName)]);
			abortErr.retryCleanup();
			assert.deepEqual(readdirSync(movedParent), [], "retryCleanup must delete staged file inside moved parent directory");
		} finally {
			if (stagedName && existsSync(join(movedParent, stagedName))) {
				try {
					execFileSync("chflags", ["nouchg", join(movedParent, stagedName)]);
				} catch {}
			}
			abortErr?.disposeCleanupState();
		}

		// When the original staged file was already removed from the moved directory, retryCleanup reports ENOENT.
		const origParent2 = join(moveRoot, "orig-parent-missing");
		const movedParent2 = join(moveRoot, "moved-parent-missing");
		mkdirSync(origParent2, { recursive: true });
		let abortErr2: SafeWriteAbortCleanupError | null = null;
		let stagedName2 = "";
		try {
			safeWriteBytes(moveRoot, join(origParent2, "item2.txt"), Buffer.from("STAGED_MISSING", "utf8"), {
				onBeforeMutate: () => {
					const found = readdirSync(origParent2).find((n) => n.startsWith(".fht-safe-"));
					assert.ok(found);
					stagedName2 = found;
					execFileSync("chflags", ["uchg", join(origParent2, found)]);
					throw new Error("cancel 2");
				},
			});
		} catch (err) {
			assert.ok(err instanceof SafeWriteAbortCleanupError);
			abortErr2 = err;
		}
		try {
			renameSync(origParent2, movedParent2);
			mkdirSync(origParent2, { recursive: true });
			execFileSync("chflags", ["nouchg", join(movedParent2, stagedName2)]);
			rmSync(join(movedParent2, stagedName2), { force: true });
			assert.throws(
				() => abortErr2!.retryCleanup(),
				(err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT"),
			);
		} finally {
			abortErr2?.disposeCleanupState();
		}

		// Post-commit persisted cleanup descriptor locates moved parent even after retained fd disposal and old pathname replacement by a file.
		const origParent3 = join(moveRoot, "orig-postcommit");
		const movedParent3 = join(moveRoot, "moved-postcommit");
		const targetDir3 = join(origParent3, "doc-dir");
		mkdirSync(targetDir3, { recursive: true });
		const immChild3 = join(targetDir3, "old.txt");
		writeFileSync(immChild3, "OLD_IMMUTABLE", "utf8");
		execFileSync("chflags", ["uchg", immChild3]);
		const res3 = safeWriteBytes(moveRoot, targetDir3, Buffer.from("NEW_REGULAR", "utf8"));
		assert.ok(res3.pendingCleanup);
		const persistedDesc = {
			path: res3.pendingCleanup.path,
			entryName: res3.pendingCleanup.entryName,
			txName: res3.pendingCleanup.txName,
			parentDev: res3.pendingCleanup.parentDev,
			parentIno: res3.pendingCleanup.parentIno,
			entryDev: res3.pendingCleanup.entryDev,
			entryIno: res3.pendingCleanup.entryIno,
		};
		res3.pendingCleanup.disposeCleanupState();
		try {
			renameSync(origParent3, movedParent3);
			writeFileSync(origParent3, "REPLACED_OLD_PARENT_WITH_FILE", "utf8");
			execFileSync("chflags", ["nouchg", join(movedParent3, persistedDesc.entryName, "old.txt")]);
			retrySafeWriteCleanup(moveRoot, persistedDesc);
			assert.equal(existsSync(join(movedParent3, persistedDesc.entryName)), false);
			if (persistedDesc.txName) {
				assert.equal(existsSync(join(movedParent3, persistedDesc.txName)), false);
			}
			// Second retry after removal reports ENOENT rather than silently succeeding on a missing entry.
			assert.throws(
				() => retrySafeWriteCleanup(moveRoot, persistedDesc),
				(err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT"),
			);
		} finally {
			if (existsSync(join(movedParent3, persistedDesc.entryName))) {
				try {
					execFileSync("chflags", ["-R", "nouchg", join(movedParent3, persistedDesc.entryName)]);
				} catch {}
			}
		}
	}

	// Cross-platform verification that retrySafeWriteCleanup throws ENOENT when given a missing entry path.
	assert.throws(
		() => retrySafeWriteCleanup(ws.workdir, join(ws.workdir, ".fht-bak-nonexistent-0000.tmp")),
		(err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT"),
	);

	// 4. Snapshots persists pending cleanup artifacts, excludes them from checkpoint capture (`git add -A`),
	//    and cleans them up automatically once the obstruction clears.
	{
		const snapSessionDir = join(ws.root, "snap-pending-session");
		const snapWorkdir = join(ws.root, "snap-pending-work");
		mkdirSync(snapSessionDir, { recursive: true });
		mkdirSync(snapWorkdir, { recursive: true });
		const snapshots = new Snapshots({
			sessionDir: snapSessionDir,
			workdir: snapWorkdir,
			homeDir: ws.home,
		});

		if (process.platform === "darwin") {
			const docTarget = join(snapWorkdir, "doc.txt");
			mkdirSync(docTarget, { recursive: true });
			const lockedOld = join(docTarget, "old");
			writeFileSync(lockedOld, "OLD_SECRET", "utf8");
			execFileSync("chflags", ["uchg", lockedOld]);
			try {
				(snapshots as unknown as { writeMergedFile: (rel: string, data: Uint8Array) => void }).writeMergedFile(
					"doc.txt",
					Buffer.from("NEW_DOCUMENT\n", "utf8"),
				);
				assert.equal(readFileSync(docTarget, "utf8"), "NEW_DOCUMENT\n");
				const bakEntriesBefore = readdirSync(snapWorkdir).filter((n) => n.startsWith(".fht-bak-"));
				assert.equal(bakEntriesBefore.length, 1, "expected obstructed backup directory on disk");
				assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), true);

				const cpWithObstruction = await snapshots.checkpoint("with-obstruction");
				assert.ok(cpWithObstruction, "checkpoint must succeed");
				const treePaths = execFileSync(
					"git",
					[`--git-dir=${snapshots.gitDir}`, "ls-tree", "-r", "--name-only", cpWithObstruction],
					{ encoding: "utf8" },
				)
					.trim()
					.split(/\r?\n/)
					.filter(Boolean);
				assert.deepEqual(treePaths, ["doc.txt"], "checkpoint tree must exclude internal .fht-bak-* and .fht-tx-* artifacts");

				// Clear obstruction and verify next checkpoint drains the pending backup and cleans metadata.
				execFileSync("chflags", ["nouchg", join(snapWorkdir, bakEntriesBefore[0]!, "old")]);
				const cpAfterClear = await snapshots.checkpoint("after-clear");
				assert.ok(cpAfterClear);
				assert.deepEqual(
					readdirSync(snapWorkdir).filter((n) => n.startsWith(".fht-")),
					[],
					"cleared pending backup and tx file must be removed automatically",
				);
				assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), false);
			} finally {
				for (const entry of readdirSync(snapWorkdir)) {
					if (entry.startsWith(".fht-")) {
						try {
							execFileSync("chflags", ["-R", "nouchg", join(snapWorkdir, entry)]);
						} catch {}
						rmSync(join(snapWorkdir, entry), { recursive: true, force: true });
					}
				}
			}
		} else {
			// Portable verification on Linux/Windows via persisted pending-cleanups.json + obstructed read-only parent or live artifact.
			writeFileSync(join(snapWorkdir, "doc.txt"), "NEW_DOCUMENT\n", "utf8");
			const fakeBak = join(snapWorkdir, ".fht-bak-112233445566-port01.tmp");
			const fakeTx = join(snapWorkdir, ".fht-tx-112233445566-port01.json");
			mkdirSync(fakeBak, { recursive: true });
			writeFileSync(join(fakeBak, "old"), "OLD_SECRET", "utf8");
			writeFileSync(fakeTx, '{"v":1}\n', "utf8");
			(
				snapshots as unknown as {
					recordPendingCleanup: (item: { readonly path: string; readonly entryName: string; readonly txName: string }) => void;
				}
			).recordPendingCleanup({
				path: fakeBak,
				entryName: ".fht-bak-112233445566-port01.tmp",
				txName: ".fht-tx-112233445566-port01.json",
			});
			const excludeText = readFileSync(join(snapshots.gitDir, "info", "exclude"), "utf8");
			assert.match(excludeText, /\/\.fht-bak-112233445566-port01\.tmp/);
			const cpClean = await snapshots.checkpoint("auto-drain");
			assert.ok(cpClean);
			assert.equal(existsSync(fakeBak), false, "checkpoint must drain unobstructed pending backup before capture");
			assert.equal(existsSync(fakeTx), false);
			assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), false);
		}
	}

	// 5. Snapshots `undo`/`restoreTo` and `putBack` handle SafeWriteAbortCleanupError before wrapping into SnapshotError,
	//    retrying once, persisting still-obstructed staged files for exclusion, and deterministically disposing retained brokers.
	{
		const snapAbortSession = join(ws.root, "snap-abort-session");
		const snapAbortWork = join(ws.root, "snap-abort-work");
		mkdirSync(snapAbortSession, { recursive: true });
		mkdirSync(snapAbortWork, { recursive: true });
		const snapAbortProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { SafeWriteAbortCleanupError } from ${JSON.stringify(safepathModuleUrl)};
import { SnapshotError, Snapshots } from ${JSON.stringify(snapshotsModuleUrl)};

const snapshots = new Snapshots({
  sessionDir: ${JSON.stringify(snapAbortSession)},
  workdir: ${JSON.stringify(snapAbortWork)},
  homeDir: ${JSON.stringify(ws.home)},
});
const notesPath = join(${JSON.stringify(snapAbortWork)}, "notes.txt");
fs.writeFileSync(notesPath, "line1\\nline2\\nline3\\nline4\\nline5\\n", "utf8");
const cp1 = await snapshots.checkpoint("turn1");
assert.ok(cp1);
fs.writeFileSync(notesPath, "AGENT1\\nline2\\nline3\\nline4\\nline5\\n", "utf8");
await snapshots.finishTurn(cp1, true);
// User edits disjoint line5 so undo() takes the 3-way merged writeMergedFile path!
fs.writeFileSync(notesPath, "AGENT1\\nline2\\nline3\\nline4\\nUSER5\\n", "utf8");

const stagedLeakPath = join(${JSON.stringify(snapAbortWork)}, ".fht-safe-retainedslot.tmp");
fs.writeFileSync(stagedLeakPath, "LEAKED_STAGED_TEMP", "utf8");
let retryCalls = 0;
let disposeCalls = 0;
const origWriteMerged = snapshots.writeMergedFile.bind(snapshots);
snapshots.writeMergedFile = () => {
  throw new SafeWriteAbortCleanupError({
    message: "simulated stage failure; failed to delete staged temp",
    cancellationError: new Error("simulated stage failure"),
    cleanupError: new Error("failed to delete staged temp"),
    pendingCleanupPath: stagedLeakPath,
    pendingCleanup: {
      path: stagedLeakPath,
      entryName: ".fht-safe-retainedslot.tmp",
      txName: null,
    },
    slotId: "42",
    retry: () => {
      retryCalls += 1;
      throw new Error("still locked on retry");
    },
    dispose: () => {
      disposeCalls += 1;
    },
  });
};

let caughtUndoErr = null;
try {
  await snapshots.undo();
} catch (err) {
  caughtUndoErr = err;
}
snapshots.writeMergedFile = origWriteMerged;

assert.ok(caughtUndoErr instanceof SnapshotError, "expected SnapshotError from undo()");
assert.equal(retryCalls, 1, "Snapshots must attempt retryCleanup() before wrapping SafeWriteAbortCleanupError");
assert.equal(disposeCalls, 1, "Snapshots must deterministically dispose retained cleanup broker/handle");
assert.equal(caughtUndoErr.pendingCleanupPath, stagedLeakPath);
assert.ok(caughtUndoErr.cleanupError instanceof Error);
assert.equal(fs.existsSync(join(snapshots.gitDir, "pending-cleanups.json")), true);

// Subsequent checkpoint while staged file remains obstructed on disk must exclude .fht-safe-retainedslot.tmp:
// (temporarily stub retrySafeWriteCleanup failure by keeping pending-cleanups.json exclusion check via git status/ls-tree after unblocking).
const excludeBefore = fs.readFileSync(join(snapshots.gitDir, "info", "exclude"), "utf8");
assert.ok(excludeBefore.includes("/.fht-safe-retainedslot.tmp"), "expected staged temp in info/exclude");
const drained = await snapshots.drainPendingCleanups();
assert.equal(drained, 1);
assert.equal(fs.existsSync(stagedLeakPath), false, "drainPendingCleanups must remove staged temp once unlocked");

// Also verify putBack() disposes retained cleanup broker/handle on SafeWriteAbortCleanupError:
fs.writeFileSync(notesPath, "CONFLICT_USER\\nline2\\nline3\\nline4\\nline5\\n", "utf8");
await snapshots.undo({ force: true });
fs.writeFileSync(notesPath, "line1\\nline2\\nline3\\nline4\\nPOST_REVERT_DISJOINT\\n", "utf8");
let putBackRetryCalls = 0;
let putBackDisposeCalls = 0;
const stagedPutBackPath = join(${JSON.stringify(snapAbortWork)}, ".fht-safe-putbackslot.tmp");
fs.writeFileSync(stagedPutBackPath, "PUTBACK_STAGED", "utf8");
snapshots.writeMergedFile = () => {
  throw new SafeWriteAbortCleanupError({
    message: "putback write aborted; cleanup failed",
    cancellationError: new Error("putback write aborted"),
    cleanupError: new Error("cleanup failed"),
    pendingCleanupPath: stagedPutBackPath,
    slotId: "99",
    retry: () => {
      putBackRetryCalls += 1;
      fs.rmSync(stagedPutBackPath, { force: true });
    },
    dispose: () => {
      putBackDisposeCalls += 1;
    },
  });
};
let caughtPutBackErr = null;
try {
  await snapshots.putBack();
} catch (err) {
  caughtPutBackErr = err;
}
snapshots.writeMergedFile = origWriteMerged;
assert.ok(caughtPutBackErr instanceof SnapshotError, "expected SnapshotError from putBack()");
assert.equal(putBackRetryCalls, 1, "putBack() must retry cleanup before wrapping");
assert.equal(putBackDisposeCalls, 1, "putBack() must dispose retained broker even after successful retry");
assert.equal(caughtPutBackErr.pendingCleanupPath, undefined, "successful retry should not report pendingCleanupPath");
assert.equal(fs.existsSync(stagedPutBackPath), false);
`;
		const snapAbortRes = spawnSync(process.execPath, ["--input-type=module", "-e", snapAbortProbe], {
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(snapAbortRes.status, 0, `Snapshots abort cleanup probe failed: ${snapAbortRes.stderr || snapAbortRes.stdout}`);
	}

	// 6. Windows fallback safeRemove (`removeTreeNoFollowWin32`) never calls pathname-based fs.chmodSync on directories.
	{
		const noChmodDir = join(ws.root, "win-fallback-no-pathname-chmod");
		mkdirSync(join(noChmodDir, "locked-dir"), { recursive: true });
		const noChmodProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

Object.defineProperty(process, "platform", { value: "win32" });
process.env.SystemRoot = "/nonexistent-win-root";

const { safeRemove } = await import(${JSON.stringify(safepathModuleUrl)});
const root = ${JSON.stringify(noChmodDir)};
const target = join(root, "locked-dir");

const origChmod = fs.chmodSync;
const origReaddir = fs.readdirSync;
const origOpen = fs.openSync;
let pathnameChmodCalls = 0;
fs.chmodSync = (...args) => {
  pathnameChmodCalls += 1;
  return origChmod(...args);
};
let firstReaddir = true;
fs.readdirSync = (p, ...rest) => {
  if (firstReaddir && p === target) {
    firstReaddir = false;
    throw Object.assign(new Error("EACCES: simulated unreadable directory"), { code: "EACCES" });
  }
  return origReaddir(p, ...rest);
};
fs.openSync = (p, flags, mode) => {
  if (typeof flags === "number" && (flags & (fs.constants.O_DIRECTORY || 0)) !== 0) {
    throw Object.assign(new Error("EISDIR: simulated no directory fd on win32"), { code: "EISDIR" });
  }
  return origOpen(p, flags, mode);
};
syncBuiltinESMExports();
try {
  assert.throws(
    () => safeRemove(root, target),
    (err) => Boolean(err && typeof err === "object" && "code" in err && err.code === "EACCES"),
  );
} finally {
  fs.chmodSync = origChmod;
  fs.readdirSync = origReaddir;
  fs.openSync = origOpen;
  syncBuiltinESMExports();
}
assert.equal(pathnameChmodCalls, 0, "win32 fallback directory removal must never invoke pathname-based fs.chmodSync");
`;
		const noChmodRes = spawnSync(process.execPath, ["--input-type=module", "-e", noChmodProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(noChmodRes.status, 0, `Win32 fallback chmod probe failed: ${noChmodRes.stderr || noChmodRes.stdout}`);
	}
});

test("Pass-15 regressions: torn tx ambiguity, post-promotion tx collision resilience, OS-backed flock & nested write serialization, bounded cleanup deadlines, newline parent exclusions, temporarily unlocatable parents, marker-only cleanup tracking, and pre-checked fallback mode preservation", async (t) => {
	const ws = makeWorkspace("fht-wave-pass15-");
	t.after(ws.clean);
	const safepathModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url)),
	).href;

	// 1. Torn / truncated / mismatched transaction records are treated as ambiguous and preserve all entries untouched.
	{
		const tornRoot = join(ws.root, "torn-tx-recovery");
		mkdirSync(tornRoot, { recursive: true });
		const tornTarget = join(tornRoot, "interrupted-dir");
		const leafTag = createHash("sha256").update("interrupted-dir", "utf8").digest("hex").slice(0, 12);
		const bakPath = join(tornRoot, `.fht-bak-${leafTag}-abcd1234.tmp`);
		const tmpPath = join(tornRoot, ".fht-safe-abcd1234.tmp");
		const txPath = join(tornRoot, `.fht-tx-${leafTag}-abcd1234.json`);
		mkdirSync(bakPath, { recursive: true });
		writeFileSync(join(bakPath, "survive.txt"), "TORN_MUST_NOT_CONSUME", "utf8");
		writeFileSync(tmpPath, "STAGED_BYTES", "utf8");
		// Valid displacing record EXCEPT closing brace removed (torn write):
		const fullJson = JSON.stringify({
			v: 1,
			leaf: "interrupted-dir",
			leafTag,
			token: "abcd1234",
			tempName: ".fht-safe-abcd1234.tmp",
			backupName: `.fht-bak-${leafTag}-abcd1234.tmp`,
			phase: "displacing",
		});
		writeFileSync(txPath, fullJson.slice(0, -1), "utf8");

		assert.equal(recoverInterruptedSafeWrite(tornRoot, tornTarget), "ambiguous");
		assert.equal(existsSync(tornTarget), false, "torn tx record must not restore target");
		assert.equal(existsSync(bakPath), true, "torn tx record must preserve backup directory");
		assert.equal(existsSync(tmpPath), true, "torn tx record must preserve staged file");
		assert.equal(existsSync(txPath), true, "torn tx record must preserve torn tx file");

		// Complete JSON with mismatched derived token/backupName is also rejected as ambiguous:
		writeFileSync(
			txPath,
			`${JSON.stringify({
				v: 1,
				leaf: "interrupted-dir",
				leafTag,
				token: "wrongtok",
				tempName: ".fht-safe-abcd1234.tmp",
				backupName: `.fht-bak-${leafTag}-abcd1234.tmp`,
				phase: "displacing",
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(tornRoot, tornTarget), "ambiguous");
		assert.equal(existsSync(bakPath), true);
		assert.equal(existsSync(tmpPath), true);
		assert.equal(existsSync(txPath), true);
	}

	// 2. Post-promotion metadata collision (`.json.upd` reserved as a directory) never throws a write failure,
	//    and `recoverInterruptedSafeWrite` reconciles pre-recorded `origDirId`/`stagedFileId` when a phase write failed.
	{
		const metaRoot = join(ws.root, "post-promote-meta");
		const metaTarget = join(metaRoot, "replace-me");
		mkdirSync(join(metaTarget, "inner"), { recursive: true });
		writeFileSync(join(metaTarget, "inner", "old.txt"), "OLD_DIR_DATA", "utf8");
		const metaTag = createHash("sha256").update("replace-me", "utf8").digest("hex").slice(0, 12);
		let reservedUpdDir = "";
		const metaRes = safeWriteBytes(metaRoot, metaTarget, Buffer.from("NEW_FILE_DATA", "utf8"), {
			onBeforeMutate: () => {
				const staged = readdirSync(metaRoot).find((n) => n.startsWith(".fht-safe-") && n.endsWith(".tmp"));
				assert.ok(staged, "expected staged temp file");
				const tok = staged.slice(".fht-safe-".length, -".tmp".length);
				reservedUpdDir = join(metaRoot, `.fht-tx-${metaTag}-${tok}.json.upd`);
				mkdirSync(reservedUpdDir, { recursive: true });
			},
		});
		assert.equal(metaRes.committed, true);
		assert.equal(lstatSync(metaTarget).isFile(), true);
		assert.equal(readFileSync(metaTarget, "utf8"), "NEW_FILE_DATA");
		if (reservedUpdDir) {
			rmSync(reservedUpdDir, { recursive: true, force: true });
		}

		// Simulate a committed write whose phase update to "committed" failed (leaving phase: "displacing" on disk
		// alongside pre-recorded origDirId and stagedFileId):
		const recConcRoot = join(ws.root, "reconcile-stale-displacing");
		mkdirSync(recConcRoot, { recursive: true });
		const concTarget = join(recConcRoot, "doc");
		const concTag = createHash("sha256").update("doc", "utf8").digest("hex").slice(0, 12);
		const concBak = join(recConcRoot, `.fht-bak-${concTag}-conc0001.tmp`);
		const concTx = join(recConcRoot, `.fht-tx-${concTag}-conc0001.json`);
		writeFileSync(concTarget, "ALREADY_PROMOTED_BYTES", "utf8");
		mkdirSync(concBak, { recursive: true });
		writeFileSync(join(concBak, "old.txt"), "DISPLACED_OLD", "utf8");
		const leafSt = lstatSync(concTarget, { bigint: true });
		const bakSt = lstatSync(concBak, { bigint: true });
		const stagedFileId = `${String(leafSt.dev)}:${String(leafSt.ino)}`;
		const origDirId = `${String(bakSt.dev)}:${String(bakSt.ino)}`;
		writeFileSync(
			concTx,
			`${JSON.stringify({
				v: 1,
				leaf: "doc",
				leafTag: concTag,
				token: "conc0001",
				tempName: ".fht-safe-conc0001.tmp",
				backupName: `.fht-bak-${concTag}-conc0001.tmp`,
				phase: "displacing",
				origDirId,
				stagedFileId,
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(recConcRoot, concTarget), "intact");
		assert.equal(readFileSync(concTarget, "utf8"), "ALREADY_PROMOTED_BYTES");
		assert.equal(existsSync(concBak), false, "reconciled committed backup must be cleaned");
		assert.equal(existsSync(concTx), false, "reconciled tx record must be cleaned");

		// When both `doc` and `.fht-safe-conc0002.tmp` (`stagedFileId`) are absent while `.fht-tx` still says `displacing`
		// and `concBak2` is the last surviving copy of `origDirId`, commitment cannot be proven, so recovery preserves `concBak2` (`"ambiguous"`):
		rmSync(concTarget, { force: true });
		const concBak2 = join(recConcRoot, `.fht-bak-${concTag}-conc0002.tmp`);
		const concTx2 = join(recConcRoot, `.fht-tx-${concTag}-conc0002.json`);
		mkdirSync(concBak2, { recursive: true });
		writeFileSync(join(concBak2, "old2.txt"), "MUST_SURVIVE_AMBIGUOUS", "utf8");
		const bak2St = lstatSync(concBak2, { bigint: true });
		writeFileSync(
			concTx2,
			`${JSON.stringify({
				v: 1,
				leaf: "doc",
				leafTag: concTag,
				token: "conc0002",
				tempName: ".fht-safe-conc0002.tmp",
				backupName: `.fht-bak-${concTag}-conc0002.tmp`,
				phase: "displacing",
				origDirId: `${String(bak2St.dev)}:${String(bak2St.ino)}`,
				stagedFileId: "999999:88888888",
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(recConcRoot, concTarget), "ambiguous");
		assert.equal(existsSync(concTarget), false);
		assert.equal(existsSync(concBak2), true, "last surviving original backup must never be deleted on unproven displacing state");
		assert.equal(readFileSync(join(concBak2, "old2.txt"), "utf8"), "MUST_SURVIVE_AMBIGUOUS");
		assert.equal(existsSync(concTx2), true);
		rmSync(concBak2, { recursive: true, force: true });
		rmSync(concTx2, { force: true });
	}

	// 3. OS-backed per-destination lock covers every actor (including absent target) and releases automatically on SIGKILL,
	//    and same-process nested callback writes retain outer active-transaction protection.
	{
		const lockRoot = join(ws.root, "dest-lock-actors");
		mkdirSync(lockRoot, { recursive: true });
		const nestedTarget = join(lockRoot, "nested-same-proc.txt");
		let innerRecoveryCode = "";
		safeWriteBytes(lockRoot, nestedTarget, Buffer.from("OUTER_FINAL", "utf8"), {
			onBeforeMutate: () => {
				safeWriteBytes(lockRoot, nestedTarget, Buffer.from("INNER_INTERMEDIATE", "utf8"));
				try {
					recoverInterruptedSafeWrite(lockRoot, nestedTarget);
				} catch (err) {
					innerRecoveryCode =
						err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
				}
			},
		});
		assert.equal(innerRecoveryCode, "EBUSY", "outer write must remain marked active after nested inner write completes");
		assert.equal(readFileSync(nestedTarget, "utf8"), "OUTER_FINAL");

		if (process.platform === "darwin" || process.platform === "linux") {
			const absentTarget = join(lockRoot, "absent-locked.txt");
			const absentTag = createHash("sha256").update("absent-locked.txt", "utf8").digest("hex").slice(0, 12);
			const lockFile = join(lockRoot, `.fht-lock-${absentTag}.lock`);
			const holder = spawn(
				"/usr/bin/perl",
				[
					"-MFcntl=O_RDWR,O_CREAT,O_NOFOLLOW,:flock",
					"-e",
					"my $p = $ARGV[0]; sysopen(my $fh, $p, O_RDWR | O_CREAT | O_NOFOLLOW, 0600) or die $!; flock($fh, LOCK_EX) or die $!; $| = 1; print \"LOCKED\\n\"; sleep 60;",
					lockFile,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			try {
				await new Promise<void>((resolveReady, rejectReady) => {
					let out = "";
					holder.stdout.setEncoding("utf8");
					holder.stdout.on("data", (chunk: string) => {
						out += chunk;
						if (out.includes("LOCKED")) resolveReady();
					});
					holder.once("error", rejectReady);
					holder.once("exit", (code) => {
						if (!out.includes("LOCKED")) rejectReady(new Error(`lock holder exited early (${code})`));
					});
				});

				// Live owner holding OS flock blocks write even when target leaf is absent!
				assert.throws(
					() => safeWriteBytes(lockRoot, absentTarget, Buffer.from("SHOULD_BLOCK", "utf8")),
					(err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "EBUSY"),
				);
				assert.equal(existsSync(absentTarget), false);
				assert.throws(
					() => recoverInterruptedSafeWrite(lockRoot, absentTarget),
					(err: unknown) => Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "EBUSY"),
				);

				// Abrupt SIGKILL releases the OS-backed flock automatically even though `.fht-lock-*.lock` remains on disk!
				const exitPromise = once(holder, "exit");
				holder.kill("SIGKILL");
				await exitPromise;
				assert.equal(existsSync(lockFile), true, "lock file still on disk immediately after SIGKILL");

				const afterKillRes = safeWriteBytes(lockRoot, absentTarget, Buffer.from("AFTER_HOLDER_SIGKILL", "utf8"));
				assert.equal(afterKillRes.committed, true);
				assert.equal(readFileSync(absentTarget, "utf8"), "AFTER_HOLDER_SIGKILL");
				assert.equal(existsSync(lockFile), false, "subsequent write cleans up released lock file");
			} finally {
				try {
					holder.kill("SIGKILL");
				} catch {}
			}
		}
	}

	// 4. Enforced post-commit cleanup deadline on both procfs (Linux / procfs fallback) and Perl helpers:
	//    slow per-file deletion deterministically stops at the budget and returns pendingCleanup + ETIMEDOUT.
	{
		const deadlineRoot = join(ws.root, "enforced-cleanup-deadline");
		const deadlineTarget = join(deadlineRoot, "twelve-files");
		mkdirSync(deadlineTarget, { recursive: true });
		for (let i = 0; i < 12; i += 1) {
			writeFileSync(join(deadlineTarget, `file-${i}.txt`), `data-${i}`, "utf8");
		}
		const deadlineProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { retrySafeWriteCleanup, safeWriteBytes } from ${JSON.stringify(safepathModuleUrl)};

const origUnlink = fs.unlinkSync;
const origExec = childProcess.execFileSync;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

fs.unlinkSync = (p) => {
  if (typeof p === "string" && p.includes("/proc/self/fd/")) {
    Atomics.wait(sleepBuf, 0, 0, 12);
  }
  return origUnlink(p);
};
childProcess.execFileSync = (file, args, opts) => {
  if (file === "/usr/bin/perl" && Array.isArray(args) && typeof args[1] === "string" && args[1].includes("ENTRY_NOT_LOCATED:") && !args[1].includes("promote_only")) {
    const patched = [...args];
    patched[1] = "select(undef, undef, undef, 0.080);\\n" + patched[1];
    return origExec(file, patched, { ...(opts || {}), timeout: 20 });
  }
  return origExec(file, args, opts);
};
syncBuiltinESMExports();

let res;
const startedAt = Date.now();
try {
  res = safeWriteBytes(${JSON.stringify(deadlineRoot)}, ${JSON.stringify(deadlineTarget)}, Buffer.from("DEADLINE_COMMITTED", "utf8"), {
    cleanupTimeoutMs: 20,
  });
} finally {
  fs.unlinkSync = origUnlink;
  childProcess.execFileSync = origExec;
  syncBuiltinESMExports();
}
const elapsedMs = Date.now() - startedAt;
assert.equal(res.committed, true);
assert.equal(fs.readFileSync(${JSON.stringify(deadlineTarget)}, "utf8"), "DEADLINE_COMMITTED");
assert.ok(res.pendingCleanupPath !== null, "expired cleanup budget must return pendingCleanupPath instead of running unbounded");
assert.equal(res.cleanupError && res.cleanupError.code, "ETIMEDOUT");
if (process.platform === "linux") {
  assert.ok(elapsedMs < 110, "Linux cleanup budget must abort early instead of unlinking all 12 delayed files (" + elapsedMs + "ms)");
}
retrySafeWriteCleanup(${JSON.stringify(deadlineRoot)}, res);
assert.deepEqual(fs.readdirSync(${JSON.stringify(deadlineRoot)}).filter((n) => n.startsWith(".fht-")), []);
`;
		const deadlineRes = spawnSync(process.execPath, ["--input-type=module", "-e", deadlineProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(deadlineRes.status, 0, `Cleanup deadline enforcement probe failed: ${deadlineRes.stderr || deadlineRes.stdout}`);
	}

	// 5. Literal newline in parent directory name AND temporarily unlocatable parent outside worktree
	//    never leak displaced backups or tx JSON into Snapshots checkpoints, and marker-only cleanup tracks surviving tx files.
	if (process.platform === "darwin" || process.platform === "linux") {
		const nlSessionDir = join(ws.root, "nl-snap-session");
		const nlWorkdir = join(ws.root, "nl-snap-work");
		mkdirSync(nlSessionDir, { recursive: true });
		mkdirSync(nlWorkdir, { recursive: true });
		const snapshots = new Snapshots({
			sessionDir: nlSessionDir,
			workdir: nlWorkdir,
			homeDir: ws.home,
		});
		const nlParent = join(nlWorkdir, "parent\nwith-newline");
		mkdirSync(nlParent, { recursive: true });

		if (process.platform === "darwin") {
			const nlTarget = join(nlParent, "doc.txt");
			mkdirSync(nlTarget, { recursive: true });
			const lockedOld = join(nlTarget, "old.txt");
			writeFileSync(lockedOld, "SECRET_UNDER_NEWLINE_PARENT", "utf8");
			execFileSync("chflags", ["uchg", lockedOld]);
			try {
				(snapshots as unknown as { writeMergedFile: (rel: string, data: Uint8Array) => void }).writeMergedFile(
					"parent\nwith-newline/doc.txt",
					Buffer.from("CLEAN_NEWLINE_DOC\n", "utf8"),
				);
				const baks = readdirSync(nlParent).filter((n) => n.startsWith(".fht-bak-"));
				const txs = readdirSync(nlParent).filter((n) => n.startsWith(".fht-tx-"));
				assert.equal(baks.length, 1);
				assert.equal(txs.length, 1);

				// Checkpoint under literal-newline parent must exclude both .fht-bak-* and .fht-tx-*:
				const cpNl = await snapshots.checkpoint("newline-parent-cp");
				assert.ok(cpNl);
				const nlTreePaths = execFileSync(
					"git",
					["-c", "core.quotePath=false", `--git-dir=${snapshots.gitDir}`, "ls-tree", "-r", "-z", "--name-only", cpNl],
					{ encoding: "utf8" },
				)
					.split("\0")
					.filter(Boolean);
				assert.deepEqual(nlTreePaths, ["parent\nwith-newline/doc.txt"]);

				// Temporarily moving the parent directory OUTSIDE the worktree must NOT count it as cleaned:
				const tempOutside = join(ws.root, "temporarily-outside-parent");
				renameSync(nlParent, tempOutside);
				const drainedWhileOutside = await snapshots.drainPendingCleanups();
				assert.equal(drainedWhileOutside, 0, "temporarily unlocatable parent must not be counted as cleaned");
				assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), true);

				// Moving the parent directory back into the worktree and checkpointing STILL excludes backup and tx JSON:
				renameSync(tempOutside, nlParent);
				const cpAfterReturn = await snapshots.checkpoint("returned-parent-cp");
				assert.ok(cpAfterReturn);
				const returnedTreePaths = execFileSync(
					"git",
					["-c", "core.quotePath=false", `--git-dir=${snapshots.gitDir}`, "ls-tree", "-r", "-z", "--name-only", cpAfterReturn],
					{ encoding: "utf8" },
				)
					.split("\0")
					.filter(Boolean);
				assert.deepEqual(returnedTreePaths, ["parent\nwith-newline/doc.txt"]);

				// Marker-only cleanup tracking: make tx JSON immutable, clear backup obstruction, and verify drain keeps tracking tx JSON!
				const txPath = join(nlParent, txs[0]!);
				execFileSync("chflags", ["uchg", txPath]);
				execFileSync("chflags", ["nouchg", join(nlParent, baks[0]!, "old.txt")]);
				const drainedWithLockedTx = await snapshots.drainPendingCleanups();
				assert.equal(drainedWithLockedTx, 0, "surviving immutable tx marker must not report cleanup complete");
				assert.equal(existsSync(join(nlParent, baks[0]!)), false, "unobstructed backup directory removed");
				assert.equal(existsSync(txPath), true, "immutable tx marker still present");
				assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), true);

				const cpWithLockedTx = await snapshots.checkpoint("marker-only-cp");
				assert.ok(cpWithLockedTx);
				const markerOnlyPaths = execFileSync(
					"git",
					["-c", "core.quotePath=false", `--git-dir=${snapshots.gitDir}`, "ls-tree", "-r", "-z", "--name-only", cpWithLockedTx],
					{ encoding: "utf8" },
				)
					.split("\0")
					.filter(Boolean);
				assert.deepEqual(markerOnlyPaths, ["parent\nwith-newline/doc.txt"]);

				// Clear tx marker immutability -> drain completes and retires pending-cleanups.json!
				execFileSync("chflags", ["nouchg", txPath]);
				const finalDrain = await snapshots.drainPendingCleanups();
				assert.equal(finalDrain, 1);
				assert.equal(existsSync(txPath), false);
				assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), false);
			} finally {
				for (const dirCandidate of [nlParent, join(ws.root, "temporarily-outside-parent")]) {
					if (existsSync(dirCandidate)) {
						try {
							execFileSync("chflags", ["-R", "nouchg", dirCandidate]);
						} catch {}
					}
				}
			}

			// Direct retrySafeWriteCleanup test when tx marker is immutable while backup obstruction clears:
			const directTxRoot = join(ws.root, "direct-marker-retry");
			const directTarget = join(directTxRoot, "dir-target");
			mkdirSync(directTarget, { recursive: true });
			const directChild = join(directTarget, "locked.txt");
			writeFileSync(directChild, "OLD", "utf8");
			execFileSync("chflags", ["uchg", directChild]);
			const directRes = safeWriteBytes(directTxRoot, directTarget, Buffer.from("NEW", "utf8"));
			assert.ok(directRes.pendingCleanup && directRes.pendingCleanup.txName);
			const directTxPath = join(directTxRoot, directRes.pendingCleanup.txName);
			try {
				execFileSync("chflags", ["uchg", directTxPath]);
				execFileSync("chflags", ["nouchg", join(directRes.pendingCleanup.path, "locked.txt")]);
				assert.throws(() => retrySafeWriteCleanup(directTxRoot, directRes));
				assert.equal(existsSync(directRes.pendingCleanup.path), false);
				assert.equal(existsSync(directTxPath), true);
				execFileSync("chflags", ["nouchg", directTxPath]);
				retrySafeWriteCleanup(directTxRoot, directRes);
				assert.equal(existsSync(directTxPath), false);
			} finally {
				if (existsSync(directTxRoot)) {
					try {
						execFileSync("chflags", ["-R", "nouchg", directTxRoot]);
					} catch {}
				}
			}
		} else {
			// Linux verification of literal-newline parent exclusion + temporarily unlocatable parent retention:
			writeFileSync(join(nlParent, "doc.txt"), "CLEAN_NEWLINE_DOC\n", "utf8");
			const nlBak = join(nlParent, ".fht-bak-aabbccddeeff-nl01.tmp");
			const nlTx = join(nlParent, ".fht-tx-aabbccddeeff-nl01.json");
			mkdirSync(nlBak, { recursive: true });
			writeFileSync(join(nlBak, "old.txt"), "SECRET_OLD", "utf8");
			writeFileSync(nlTx, '{"v":1}\n', "utf8");
			const parentSt = lstatSync(nlParent, { bigint: true });
			const bakSt = lstatSync(nlBak, { bigint: true });
			// Temporarily hold mode 0o500 on nlBak? No, removeAtLinuxDirFd repairs 0o000; test temporary outside move + exclude!
			const tempOutside = join(ws.root, "linux-outside-parent");
			(
				snapshots as unknown as {
					recordPendingCleanup: (item: {
						readonly path: string;
						readonly entryName: string;
						readonly txName: string;
						readonly parentDev: string;
						readonly parentIno: string;
						readonly entryDev: string;
						readonly entryIno: string;
					}) => void;
				}
			).recordPendingCleanup({
				path: nlBak,
				entryName: ".fht-bak-aabbccddeeff-nl01.tmp",
				txName: ".fht-tx-aabbccddeeff-nl01.json",
				parentDev: String(parentSt.dev),
				parentIno: String(parentSt.ino),
				entryDev: String(bakSt.dev),
				entryIno: String(bakSt.ino),
			});
			renameSync(nlParent, tempOutside);
			assert.equal(await snapshots.drainPendingCleanups(), 0);
			assert.equal(existsSync(join(snapshots.gitDir, "pending-cleanups.json")), true);
			renameSync(tempOutside, nlParent);
			const cpDrained = await snapshots.checkpoint("linux-nl-cp");
			assert.ok(cpDrained);
			assert.equal(existsSync(nlBak), false);
			assert.equal(existsSync(nlTx), false);
		}
	}

	// 6. Portable broker protocol verifies entry identity (6-column COMMIT -> 8-column CLEANUP_BACKUP,
	//    3-column STAGE -> winParentId/winEntryId on SafeWriteAbortCleanupError, and ENTRY_REPLACED / PARENT_NOT_LOCATED outcomes).
	{
		const brokerIdProbe = `
import assert from "node:assert/strict";
import { SafeWriteAbortCleanupError, Win32SafeWriteBroker, executeBrokeredSafeWrite } from ${JSON.stringify(safepathModuleUrl)};

const serverJs = [
  'let carry = Buffer.alloc(0);',
  'let pendingPayload = 0;',
  'let pendingLeaf = "";',
  'let lastCleanupCols = [];',
  'let cleanupCount = 0;',
  'process.stdin.on("data", (chunk) => {',
  '  carry = Buffer.concat([carry, chunk]);',
  '  while (true) {',
  '    if (pendingPayload > 0) {',
  '      if (carry.length < pendingPayload) return;',
  '      carry = carry.subarray(pendingPayload);',
  '      pendingPayload = 0;',
  '      const pB64 = Buffer.from("vol1:parent99", "utf8").toString("base64");',
  '      const eB64 = Buffer.from("vol1:temp77", "utf8").toString("base64");',
  '      if (pendingLeaf === "stage-err-id.txt") {',
  '        process.stdout.write("ERR\\\\tSTAGE_CLEANUP_ERR:11:IO_ERR:" + pB64 + ":" + eB64 + "\\\\n");',
  '        continue;',
  '      }',
  '      process.stdout.write("OK\\\\t12\\\\t" + pB64 + "\\\\t" + eB64 + "\\\\n");',
  '      continue;',
  '    }',
  '    const nl = carry.indexOf(10);',
  '    if (nl < 0) return;',
  '    const line = carry.subarray(0, nl).toString("utf8").replace(/\\\\r$/, "");',
  '    carry = carry.subarray(nl + 1);',
  '    const cols = line.split("\\\\t");',
  '    if (cols[0] === "QUIT") { process.stdout.write("OK\\\\t0\\\\n"); process.exit(0); }',
  '    if (cols[0] === "STAGE") {',
  '      pendingLeaf = Buffer.from(cols[4], "base64").toString("utf8");',
  '      pendingPayload = Number(cols[7]);',
  '      continue;',
  '    }',
  '    if (cols[0] === "ABORT") {',
  '      process.stdout.write("ERR\\\\tENTRY_REPLACED\\\\n");',
  '      continue;',
  '    }',
  '    if (cols[0] === "COMMIT") {',
  '      const bakB64 = Buffer.from(".fht-bak-123456789abc-tok1.tmp", "utf8").toString("base64");',
  '      const txB64 = Buffer.from(".fht-tx-123456789abc-tok1.json", "utf8").toString("base64");',
  '      const pB64 = Buffer.from("vol1:parent99", "utf8").toString("base64");',
  '      const dB64 = Buffer.from("vol1:origDir55", "utf8").toString("base64");',
  '      process.stdout.write("OK\\\\t0\\\\t" + bakB64 + "\\\\t" + txB64 + "\\\\t" + pB64 + "\\\\t" + dB64 + "\\\\n");',
  '      continue;',
  '    }',
  '    if (cols[0] === "CLEANUP_BACKUP") {',
  '      lastCleanupCols = cols;',
  '      cleanupCount += 1;',
  '      if (cleanupCount === 1) { process.stdout.write("ERR\\\\tEACCES\\\\n"); continue; }',
  '      const sentEntryId = Buffer.from(cols[7] || "", "base64").toString("utf8");',
  '      if (sentEntryId !== "vol1:origDir55") { process.stdout.write("ERR\\\\tIO_ERR\\\\n"); continue; }',
  '      process.stdout.write("ERR\\\\tENTRY_REPLACED\\\\n");',
  '      continue;',
  '    }',
  '  }',
  '});',
].join("\\n");

const b = new Win32SafeWriteBroker({ command: process.execPath, args: ["-e", serverJs] });
try {
  const base = {
    realRoot: "C:\\\\work",
    driveRoot: "C:\\\\",
    winRootSegs: ["work"],
    parentSegs: ["sub"],
    tempName: ".fht-safe-tok1.tmp",
    data: Buffer.from("abc", "utf8"),
  };

  let stageErr = null;
  try {
    executeBrokeredSafeWrite(b, { ...base, leafName: "stage-err-id.txt", checked: "C:\\\\work\\\\sub\\\\stage-err-id.txt" });
  } catch (err) {
    stageErr = err;
  }
  assert.ok(stageErr instanceof SafeWriteAbortCleanupError);
  assert.equal(stageErr.pendingCleanup && stageErr.pendingCleanup.winParentId, "vol1:parent99");
  assert.equal(stageErr.pendingCleanup && stageErr.pendingCleanup.winEntryId, "vol1:temp77");
  assert.throws(
    () => stageErr.retryCleanup(),
    (err) => err && err.code === "ENOENT" && err.cleanupOutcome === "entry_replaced",
  );

  const commitRes = executeBrokeredSafeWrite(b, { ...base, leafName: "dir-replace", checked: "C:\\\\work\\\\sub\\\\dir-replace" });
  assert.equal(commitRes.committed, true);
  assert.equal(commitRes.pendingCleanup && commitRes.pendingCleanup.winParentId, "vol1:parent99");
  assert.equal(commitRes.pendingCleanup && commitRes.pendingCleanup.winEntryId, "vol1:origDir55");
  assert.throws(
    () => commitRes.pendingCleanup.retryCleanup(),
    (err) => err && err.code === "ENOENT" && err.cleanupOutcome === "entry_replaced",
  );
  commitRes.pendingCleanup.disposeCleanupState();
} finally {
  b.dispose();
}
`;
		const brokerIdRes = spawnSync(process.execPath, ["--input-type=module", "-e", brokerIdProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(brokerIdRes.status, 0, `Broker entry-ID verification probe failed: ${brokerIdRes.stderr || brokerIdRes.stdout}`);
	}

	// 7. Fallback permission repair leaves directory mode 0750 untouched when descriptor opening works
	//    but procfs handle enumeration is unavailable (or fails).
	{
		const preserveModeDir = join(ws.root, "fallback-preserve-0750");
		const target0750 = join(preserveModeDir, "surviving-dir");
		mkdirSync(target0750, { recursive: true });
		chmodSync(target0750, 0o750);
		const preserveModeProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

Object.defineProperty(process, "platform", { value: "win32" });
process.env.SystemRoot = "/nonexistent-win-root";

const { safeRemove } = await import(${JSON.stringify(safepathModuleUrl)});
const root = ${JSON.stringify(preserveModeDir)};
const target = ${JSON.stringify(target0750)};

const origReaddir = fs.readdirSync;
const origStat = fs.statSync;
fs.readdirSync = (p, ...rest) => {
  if (p === target) {
    throw Object.assign(new Error("EACCES: simulated unreadable directory"), { code: "EACCES" });
  }
  return origReaddir(p, ...rest);
};
fs.statSync = (p, ...rest) => {
  if (typeof p === "string" && p.startsWith("/proc/self/fd/")) {
    return undefined;
  }
  return origStat(p, ...rest);
};
syncBuiltinESMExports();
try {
  assert.throws(
    () => safeRemove(root, target),
    (err) => Boolean(err && typeof err === "object" && "code" in err && err.code === "EACCES"),
  );
} finally {
  fs.readdirSync = origReaddir;
  fs.statSync = origStat;
  syncBuiltinESMExports();
}
assert.equal(fs.lstatSync(target).mode & 0o777, 0o750, "failed fallback removal without procfs must preserve original 0750 mode");
`;
		const preserveModeRes = spawnSync(process.execPath, ["--input-type=module", "-e", preserveModeProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(
			preserveModeRes.status,
			0,
			`Fallback mode preservation probe failed: ${preserveModeRes.stderr || preserveModeRes.stdout}`,
		);
		chmodSync(target0750, 0o755);
	}
});

test("Pass-16 regressions: interrupted two-rename stage preservation, swapped temp displacement, UTF-8 & strict tx validation, 25-level snapshot relocation, flock refusal, case aliases, and verified committed recovery", async (t) => {
	const ws = makeWorkspace("fht-pass16-safe-");
	t.after(ws.clean);
	const safepathModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url)),
	).href;
	const safepathSourcePath = fileURLToPath(new URL("../../packages/host/src/safepath.ts", import.meta.url));

	// 1. Two-rename promotion crash right after first rename (`rename(leaf, backupName)`) preserves the staged file
	//    on write error, and `recoverInterruptedSafeWrite` restores the original directory without data loss.
	if (process.platform !== "win32") {
		const twoRenDir = join(ws.root, "two-rename-crash");
		const twoRenTarget = join(twoRenDir, "precious-dir");
		mkdirSync(twoRenTarget, { recursive: true });
		writeFileSync(join(twoRenTarget, "only-copy.txt"), "PRECIOUS_ORIGINAL_CONTENT", "utf8");
		const crashProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExec = childProcess.execFileSync;
childProcess.execFileSync = (file, args, opts) => {
  if (file === "/usr/bin/perl" && Array.isArray(args) && typeof args[1] === "string" && args[1].includes("promote_only(")) {
    const patched = [...args];
    patched[1] = patched[1]
      .replace("sub renameat_swap_fd {", "sub renameat_swap_fd { $! = ($^O eq 'darwin' ? 45 : 95); return 0;")
      .replaceAll("if (!promote_vault_to_leaf(", "POSIX::_exit(42); if (!promote_vault_to_leaf(")
      .replace("use warnings;", "use warnings; use POSIX qw();");
    return origExec(file, patched, opts);
  }
  return origExec(file, args, opts);
};
syncBuiltinESMExports();

const { safeWriteBytes, recoverInterruptedSafeWrite } = await import(${JSON.stringify(safepathModuleUrl)});
const root = ${JSON.stringify(twoRenDir)};
const target = ${JSON.stringify(twoRenTarget)};

assert.throws(
  () =>
    safeWriteBytes(root, target, Buffer.from("NEW_REPLACEMENT_BYTES", "utf8"), {
      onBeforeMutate: () => {},
    }),
);

childProcess.execFileSync = origExec;
syncBuiltinESMExports();

const entriesAfterCrash = fs.readdirSync(root);
const vaultEntry = entriesAfterCrash.find((n) => n.startsWith(".fht-vlt-"));
assert.ok(
  entriesAfterCrash.some((n) => n.startsWith(".fht-safe-")) ||
    (vaultEntry && fs.readdirSync(join(root, vaultEntry)).some((n) => n.startsWith(".fht-safe-"))),
  "staged file must be preserved when promotion has unknown outcome",
);
assert.ok(entriesAfterCrash.some((n) => n.startsWith(".fht-bak-")), "displaced backup must exist before recovery");
assert.ok(entriesAfterCrash.some((n) => n.startsWith(".fht-tx-")), "transaction record must exist before recovery");

assert.equal(recoverInterruptedSafeWrite(root, target), "restored");
assert.equal(fs.lstatSync(target).isDirectory(), true);
assert.equal(fs.readFileSync(join(target, "only-copy.txt"), "utf8"), "PRECIOUS_ORIGINAL_CONTENT");
assert.deepEqual(fs.readdirSync(root), ["precious-dir"]);
`;
		const crashRes = spawnSync(process.execPath, ["--input-type=module", "-e", crashProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(crashRes.status, 0, `Two-rename crash recovery probe failed: ${crashRes.stderr || crashRes.stdout}`);
	}

	// 2. Interrupted atomic exchange (`RENAME_SWAP`) where the displaced original directory occupies `.fht-safe-*.tmp`
	//    before moving to `.fht-bak-*.tmp`: recovery retains `.fht-tx` while obstructed and cleans `.fht-safe-*.tmp` once unobstructed.
	if (process.platform !== "win32") {
		const swapDir = join(ws.root, "interrupted-atomic-swap");
		mkdirSync(swapDir, { recursive: true });
		const swapTarget = join(swapDir, "swapped-leaf");
		const swapTag = createHash("sha256").update("swapped-leaf", "utf8").digest("hex").slice(0, 12);
		const swapTmp = join(swapDir, ".fht-safe-swap0001.tmp");
		const swapTx = join(swapDir, `.fht-tx-${swapTag}-swap0001.json`);
		writeFileSync(swapTarget, "COMMITTED_VIA_SWAP", "utf8");
		mkdirSync(swapTmp, { recursive: true });
		const lockedChild = join(swapTmp, "old-child.txt");
		writeFileSync(lockedChild, "DISPLACED_AT_TEMP_NAME", "utf8");
		const leafSt = lstatSync(swapTarget, { bigint: true });
		const origSt = lstatSync(swapTmp, { bigint: true });
		writeFileSync(
			swapTx,
			`${JSON.stringify({
				v: 1,
				leaf: "swapped-leaf",
				leafTag: swapTag,
				token: "swap0001",
				tempName: ".fht-safe-swap0001.tmp",
				backupName: `.fht-bak-${swapTag}-swap0001.tmp`,
				phase: "displacing",
				origDirId: `${String(origSt.dev)}:${String(origSt.ino)}`,
				stagedFileId: `${String(leafSt.dev)}:${String(leafSt.ino)}`,
			})}\n`,
			"utf8",
		);
		if (process.platform === "darwin") {
			execFileSync("chflags", ["uchg", lockedChild]);
			try {
				assert.equal(recoverInterruptedSafeWrite(swapDir, swapTarget), "intact");
				assert.equal(existsSync(swapTmp), true, "obstructed displaced directory at tempName remains on disk");
				assert.equal(existsSync(swapTx), true, "tx record must be retained until displaced tempName is confirmed removed");
				const updatedRec = JSON.parse(readFileSync(swapTx, "utf8")) as { phase: string; backupName: string };
				assert.equal(updatedRec.phase, "committed");
				assert.equal(updatedRec.backupName, ".fht-safe-swap0001.tmp");
			} finally {
				execFileSync("chflags", ["nouchg", lockedChild]);
			}
		}
		assert.equal(recoverInterruptedSafeWrite(swapDir, swapTarget), "intact");
		assert.equal(readFileSync(swapTarget, "utf8"), "COMMITTED_VIA_SWAP");
		assert.equal(existsSync(swapTmp), false, "displaced directory at tempName must be removed by recovery");
		assert.equal(existsSync(swapTx), false, "tx record must be removed once cleanup succeeds");
	}

	// 3. Non-ASCII UTF-8 destination directory names (`图像`) work for both committed recovery and displacing restoration.
	if (process.platform !== "win32") {
		const utf8Root = join(ws.root, "utf8-leaf-recovery");
		mkdirSync(utf8Root, { recursive: true });
		const utf8Leaf = "图像";
		const utf8Target = join(utf8Root, utf8Leaf);
		mkdirSync(utf8Target, { recursive: true });
		const utf8Child = join(utf8Target, "frame.txt");
		writeFileSync(utf8Child, "UTF8_OLD_DIR", "utf8");
		if (process.platform === "darwin") {
			execFileSync("chflags", ["uchg", utf8Child]);
			let writeRes: ReturnType<typeof safeWriteBytes> | null = null;
			try {
				writeRes = safeWriteBytes(utf8Root, utf8Target, Buffer.from("UTF8_NEW_FILE", "utf8"));
				assert.equal(writeRes.committed, true);
				assert.ok(writeRes.pendingCleanup);
			} finally {
				execFileSync("chflags", ["-R", "nouchg", utf8Root]);
				writeRes?.pendingCleanup?.disposeCleanupState();
			}
			assert.equal(recoverInterruptedSafeWrite(utf8Root, utf8Target), "intact");
			assert.deepEqual(readdirSync(utf8Root), [utf8Leaf]);
		}

		// Displacing restoration for non-ASCII `图像`:
		rmSync(utf8Target, { recursive: true, force: true });
		const utf8Tag = createHash("sha256").update(utf8Leaf.normalize("NFC").toLowerCase(), "utf8").digest("hex").slice(0, 12);
		const utf8Bak = join(utf8Root, `.fht-bak-${utf8Tag}-utf80001.tmp`);
		const utf8Tmp = join(utf8Root, ".fht-safe-utf80001.tmp");
		const utf8Tx = join(utf8Root, `.fht-tx-${utf8Tag}-utf80001.json`);
		mkdirSync(utf8Bak, { recursive: true });
		writeFileSync(join(utf8Bak, "pic.txt"), "UTF8_RESTORED_OK", "utf8");
		writeFileSync(utf8Tmp, "UTF8_UNPROMOTED", "utf8");
		const ubSt = lstatSync(utf8Bak, { bigint: true });
		const utSt = lstatSync(utf8Tmp, { bigint: true });
		writeFileSync(
			utf8Tx,
			`${JSON.stringify({
				v: 1,
				leaf: utf8Leaf,
				leafTag: utf8Tag,
				token: "utf80001",
				tempName: ".fht-safe-utf80001.tmp",
				backupName: `.fht-bak-${utf8Tag}-utf80001.tmp`,
				phase: "displacing",
				origDirId: `${String(ubSt.dev)}:${String(ubSt.ino)}`,
				stagedFileId: `${String(utSt.dev)}:${String(utSt.ino)}`,
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(utf8Root, utf8Target), "restored");
		assert.equal(readFileSync(join(utf8Target, "pic.txt"), "utf8"), "UTF8_RESTORED_OK");
		assert.deepEqual(readdirSync(utf8Root), [utf8Leaf]);
	}

	// 4. Exact JSON type validation rejects string version `"1"`, boolean version `true`, non-string optional IDs,
	//    and unknown keys as `"ambiguous"` without consuming candidates.
	if (process.platform !== "win32") {
		const typeRoot = join(ws.root, "strict-json-types");
		mkdirSync(typeRoot, { recursive: true });
		const typeTarget = join(typeRoot, "typed-leaf");
		const typeTag = createHash("sha256").update("typed-leaf", "utf8").digest("hex").slice(0, 12);
		const typeBak = join(typeRoot, `.fht-bak-${typeTag}-type0001.tmp`);
		const typeTmp = join(typeRoot, ".fht-safe-type0001.tmp");
		const typeTx = join(typeRoot, `.fht-tx-${typeTag}-type0001.json`);
		mkdirSync(typeBak, { recursive: true });
		writeFileSync(join(typeBak, "data.txt"), "KEEP_ON_TYPE_MISMATCH", "utf8");
		writeFileSync(typeTmp, "STAGED", "utf8");
		const baseValid = {
			v: 1,
			leaf: "typed-leaf",
			leafTag: typeTag,
			token: "type0001",
			tempName: ".fht-safe-type0001.tmp",
			backupName: `.fht-bak-${typeTag}-type0001.tmp`,
			phase: "displacing",
		};
		for (const invalidPayload of [
			{ ...baseValid, v: "1" },
			{ ...baseValid, v: true },
			{ ...baseValid, origDirId: 12345 },
			{ ...baseValid, stagedFileId: null },
			{ ...baseValid, unexpectedKey: "bad" },
		]) {
			writeFileSync(typeTx, `${JSON.stringify(invalidPayload)}\n`, "utf8");
			assert.equal(recoverInterruptedSafeWrite(typeRoot, typeTarget), "ambiguous");
			assert.equal(existsSync(typeTarget), false);
			assert.equal(existsSync(typeBak), true);
			assert.equal(existsSync(typeTmp), true);
			assert.equal(existsSync(typeTx), true);
		}
		rmSync(typeRoot, { recursive: true, force: true });
	}

	// 5. Moving the parent of an obstructed backup 25 levels deeper within a Snapshots worktree updates the registry
	//    and excludes both displaced artifacts from checkpoints, while an exhausted search budget stops capture fail-closed.
	if (process.platform === "darwin") {
		const deepSessionDir = join(ws.root, "deep-move-session");
		const deepWorkdir = join(ws.root, "deep-move-work");
		mkdirSync(deepSessionDir, { recursive: true });
		mkdirSync(deepWorkdir, { recursive: true });
		const snaps = new Snapshots({
			sessionDir: deepSessionDir,
			workdir: deepWorkdir,
			homeDir: ws.home,
		});
		const parentOrig = join(deepWorkdir, "movable-holder");
		const replaceDir = join(parentOrig, "target-item");
		mkdirSync(replaceDir, { recursive: true });
		const lockedOld = join(replaceDir, "secret-old.txt");
		writeFileSync(lockedOld, "MUST_NEVER_ENTER_CHECKPOINT", "utf8");
		writeFileSync(join(deepWorkdir, "tracked.txt"), "v1\n", "utf8");
		execFileSync("chflags", ["uchg", lockedOld]);
		let deepContainer = deepWorkdir;
		for (let d = 1; d <= 25; d += 1) {
			deepContainer = join(deepContainer, `lvl${String(d).padStart(2, "0")}`);
		}
		const movedParent = join(deepContainer, "movable-holder");
		const altDeepContainer = join(deepWorkdir, "alt-branch", "a", "b", "c");
		const altDeep = join(altDeepContainer, "movable-holder");
		try {
			(snaps as unknown as { writeMergedFile: (rel: string, data: Uint8Array) => void }).writeMergedFile(
				"movable-holder/target-item",
				Buffer.from("NEW_TARGET_V2\n", "utf8"),
			);
			mkdirSync(deepContainer, { recursive: true });
			renameSync(parentOrig, movedParent);

			// Checkpoint at depth 25 locates the moved parent, excludes `.fht-bak-*` and `.fht-tx-*`, and commits only user files:
			const shaDeep = await snaps.checkpoint("deep-25-relocated-cp");
			assert.ok(shaDeep);
			const deepTreeFiles = execFileSync(
				"git",
				[`--git-dir=${snaps.gitDir}`, "ls-tree", "-r", "--name-only", shaDeep],
				{ encoding: "utf8" },
			)
				.trim()
				.split(/\r?\n/)
				.filter(Boolean);
			assert.equal(
				deepTreeFiles.some((p) => p.includes(".fht-bak-") || p.includes(".fht-tx-")),
				false,
				`25-level relocated backup or tx leaked into checkpoint: ${deepTreeFiles.join(", ")}`,
			);
			assert.equal(
				deepTreeFiles.some((p) => p.endsWith("/movable-holder/target-item")),
				true,
			);

			// Exhausted search budget when parent moves again must stop capture (`null` + `disabledReason`, and `SnapshotError` on `finishTurn`)
			// rather than publishing a contaminated checkpoint or endTree:
			mkdirSync(altDeepContainer, { recursive: true });
			renameSync(movedParent, altDeep);
			const entriesBeforeStopped = snaps.entries().length;
			(snaps as unknown as { pendingCleanupSearchBudget: number }).pendingCleanupSearchBudget = 2;
			const stoppedSha = await snaps.checkpoint("exhausted-budget-must-stop");
			assert.equal(stoppedSha, null, "checkpoint capture must stop when unlocated artifact search exhausts budget");
			assert.equal(snaps.entries().length, entriesBeforeStopped, "must not publish a checkpoint on inconclusive search");
			assert.match(snaps.disabledReason ?? "", /could not be proven absent/);
			snaps.disabledReason = null;
			await assert.rejects(
				() => snaps.finishTurn(shaDeep),
				SnapshotError,
			);
			(snaps as unknown as { pendingCleanupSearchBudget: number }).pendingCleanupSearchBudget = 65_536;
			renameSync(altDeep, movedParent);
		} finally {
			for (const dirCandidate of [parentOrig, movedParent, altDeep]) {
				if (existsSync(dirCandidate)) {
					try {
						execFileSync("chflags", ["-R", "nouchg", dirCandidate]);
					} catch {}
				}
			}
		}
		assert.equal(await snaps.drainPendingCleanups(), 1);
	}

	// 6. Node `--permission` with `--allow-fs-read=* --allow-fs-write=*` and child-process disabled refuses before staging
	//    on POSIX/Linux without creating any non-kernel PID lock or staged temp file.
	if (process.platform !== "win32") {
		const permHelp = spawnSync(process.execPath, ["--help"], { encoding: "utf8" });
		if ((permHelp.stdout || "").includes("--permission")) {
			const permFlag =
				(permHelp.stdout || "").includes("--experimental-permission") && !(permHelp.stdout || "").includes("\n  --permission")
					? "--experimental-permission"
					: "--permission";
			const noChildLinuxDir = realpathSync(
				(() => {
					const d = join(ws.root, "linux-no-child-perm");
					mkdirSync(d, { recursive: true });
					return d;
				})(),
			);
			const noChildProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";

Object.defineProperty(process, "platform", { value: "linux" });
const root = ${JSON.stringify(noChildLinuxDir)};
const { safeWriteBytes, recoverInterruptedSafeWrite } = await import(${JSON.stringify(safepathModuleUrl)});
let ranCallback = false;
assert.throws(
  () =>
    safeWriteBytes(root, join(root, "target.txt"), Buffer.from("NO_PID_LOCK", "utf8"), {
      onBeforeMutate: () => {
        ranCallback = true;
      },
    }),
  /before staging/,
);
assert.equal(ranCallback, false);
assert.throws(() => recoverInterruptedSafeWrite(root, join(root, "target.txt")), /flock/);
assert.deepEqual(fs.readdirSync(root), []);
`;
			const noChildRes = spawnSync(
				process.execPath,
				[permFlag, "--allow-fs-read=*", "--allow-fs-write=*", "--input-type=module", "-e", noChildProbe],
				{ encoding: "utf8", timeout: 15_000 },
			);
			assert.equal(noChildRes.status, 0, `No-child-process Linux refusal probe failed: ${noChildRes.stderr || noChildRes.stdout}`);
		}
	}

	// 7. Case-insensitive volume aliases (`target` vs `TARGET`) share lock, active key, and transaction recovery identity,
	//    while case-sensitive volumes keep them distinct.
	{
		const aliasRoot = join(ws.root, "case-alias-check");
		mkdirSync(aliasRoot, { recursive: true });
		const lowerTarget = join(aliasRoot, "target");
		const upperTarget = join(aliasRoot, "TARGET");
		writeFileSync(lowerTarget, "CASE_PROBE_1", "utf8");
		const lowSt = lstatSync(lowerTarget, { bigint: true });
		const upSt = lstatSync(upperTarget, { bigint: true, throwIfNoEntry: false });
		const isCaseInsensitiveFs = Boolean(upSt && upSt.dev === lowSt.dev && upSt.ino === lowSt.ino);
		if (isCaseInsensitiveFs) {
			let inProcAliasCode = "";
			safeWriteBytes(aliasRoot, lowerTarget, Buffer.from("CASE_PROBE_2", "utf8"), {
				onBeforeMutate: () => {
					try {
						recoverInterruptedSafeWrite(aliasRoot, upperTarget);
					} catch (err) {
						inProcAliasCode = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
					}
				},
			});
			assert.equal(inProcAliasCode, "EBUSY", "UPPERCASE alias must see EBUSY during active write on case-insensitive volume");

			// Displacing `target` and recovering via `TARGET` restores `target`:
			rmSync(lowerTarget, { force: true });
			const foldedTag = createHash("sha256").update("target", "utf8").digest("hex").slice(0, 12);
			const aliasBak = join(aliasRoot, `.fht-bak-${foldedTag}-case0001.tmp`);
			const aliasTmp = join(aliasRoot, ".fht-safe-case0001.tmp");
			const aliasTx = join(aliasRoot, `.fht-tx-${foldedTag}-case0001.json`);
			mkdirSync(aliasBak, { recursive: true });
			writeFileSync(join(aliasBak, "item.txt"), "RESTORED_VIA_UPPER_ALIAS", "utf8");
			writeFileSync(aliasTmp, "UNPROMOTED", "utf8");
			const abSt = lstatSync(aliasBak, { bigint: true });
			const atSt = lstatSync(aliasTmp, { bigint: true });
			writeFileSync(
				aliasTx,
				`${JSON.stringify({
					v: 1,
					leaf: "target",
					leafTag: foldedTag,
					token: "case0001",
					tempName: ".fht-safe-case0001.tmp",
					backupName: `.fht-bak-${foldedTag}-case0001.tmp`,
					phase: "displacing",
					origDirId: `${String(abSt.dev)}:${String(abSt.ino)}`,
					stagedFileId: `${String(atSt.dev)}:${String(atSt.ino)}`,
				})}\n`,
				"utf8",
			);
			assert.equal(recoverInterruptedSafeWrite(aliasRoot, upperTarget), "restored");
			assert.equal(readFileSync(join(lowerTarget, "item.txt"), "utf8"), "RESTORED_VIA_UPPER_ALIAS");
		} else {
			writeFileSync(upperTarget, "DISTINCT_UPPER", "utf8");
			safeWriteBytes(aliasRoot, lowerTarget, Buffer.from("DISTINCT_LOWER", "utf8"), {
				onBeforeMutate: () => {
					assert.equal(recoverInterruptedSafeWrite(aliasRoot, upperTarget), "intact");
				},
			});
			assert.equal(readFileSync(lowerTarget, "utf8"), "DISTINCT_LOWER");
			assert.equal(readFileSync(upperTarget, "utf8"), "DISTINCT_UPPER");
		}
	}

	// 8–10. Native Windows C# NT server contract checks (listing handle access mask, ExistsRelative SYNCHRONIZE + error propagation,
	//       mandatory non-empty STAGE entry ID, and leading-zero JSON number rejection).
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.match(safepathSrc, /DIR_LIST_ACCESS = 0x001000A1u;/);
		assert.match(safepathSrc, /FILE_STAGE_ACCESS = 0x40110180u;/);
		assert.match(safepathSrc, /READ_ATTR_SYNC = 0x00100080u;/);
		assert.match(safepathSrc, /WalkParentDir\(driveRoot, rootSegs, parentSegs, false, true, out parentId\)/);
		assert.doesNotMatch(safepathSrc, /try \{ tempEntryId = InspectAnyHandleId\(tfh\); \} catch \{\}/);
	}

	// 11. Committed recovery checks recorded `origDirId` before deleting `backupName`, preserving both a replacement directory
	//     and the `.fht-tx` record on identity mismatch.
	if (process.platform !== "win32") {
		const mismatchRoot = join(ws.root, "committed-id-mismatch");
		mkdirSync(mismatchRoot, { recursive: true });
		const mismatchTarget = join(mismatchRoot, "settled.txt");
		writeFileSync(mismatchTarget, "CURRENT_FILE", "utf8");
		const mismatchTag = createHash("sha256").update("settled.txt", "utf8").digest("hex").slice(0, 12);
		const mismatchBak = join(mismatchRoot, `.fht-bak-${mismatchTag}-mism0001.tmp`);
		const mismatchTx = join(mismatchRoot, `.fht-tx-${mismatchTag}-mism0001.json`);
		mkdirSync(mismatchBak, { recursive: true });
		writeFileSync(join(mismatchBak, "unrelated.txt"), "DO_NOT_DELETE_REPLACEMENT", "utf8");
		const leafSt = lstatSync(mismatchTarget, { bigint: true });
		writeFileSync(
			mismatchTx,
			`${JSON.stringify({
				v: 1,
				leaf: "settled.txt",
				leafTag: mismatchTag,
				token: "mism0001",
				tempName: ".fht-safe-mism0001.tmp",
				backupName: `.fht-bak-${mismatchTag}-mism0001.tmp`,
				phase: "committed",
				origDirId: "12345:999999999",
				stagedFileId: `${String(leafSt.dev)}:${String(leafSt.ino)}`,
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(mismatchRoot, mismatchTarget), "intact");
		assert.equal(
			readFileSync(join(mismatchBak, "unrelated.txt"), "utf8"),
			"DO_NOT_DELETE_REPLACEMENT",
			"committed recovery must not delete a replacement occupying backupName when origDirId mismatches",
		);
		assert.equal(existsSync(mismatchTx), true, "committed recovery must preserve tx record on backup identity mismatch");
	}
});

test("Pass-17 regressions: relocated backup identity exclusion, paired rollback IDs, non-mutating ambiguous recovery, previous-format mixed-case tags, Unicode & cross-root active keys, base-Perl-only recovery, reconciled two-rename visibility, Windows stage/walk contracts, and staged entry verification", async (t) => {
	const ws = makeWorkspace("fht-pass17-safe-");
	t.after(ws.clean);
	const safepathModuleUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url)),
	).href;
	const safepathSourcePath = fileURLToPath(new URL("../../packages/host/src/safepath.ts", import.meta.url));

	// 1. Moving a pending backup separately from its parent (`archived` or `sub/archived`) keeps its contents
	//    excluded from checkpoints and retains `pending-cleanups.json` until the backup is cleaned or leaves the worktree.
	{
		const snapWork = join(ws.root, "relocated-backup-work");
		const snapSession = join(ws.root, "relocated-backup-session");
		const snapHome = join(ws.root, "relocated-backup-home");
		mkdirSync(snapWork, { recursive: true });
		mkdirSync(snapSession, { recursive: true });
		mkdirSync(snapHome, { recursive: true });
		const snaps = new Snapshots({ sessionDir: snapSession, workdir: snapWork, homeDir: snapHome });
		writeFileSync(join(snapWork, "keep.txt"), "BASE\n", "utf8");
		assert.ok(await snaps.checkpoint("init"));

		if (process.platform === "darwin") {
			const targetDir = join(snapWork, "doc.txt");
			mkdirSync(targetDir, { recursive: true });
			const lockedOld = join(targetDir, "old");
			writeFileSync(lockedOld, "DISPLACED_SECRET\n", "utf8");
			execFileSync("chflags", ["uchg", lockedOld]);
			try {
				(snaps as unknown as { writeMergedFile: (rel: string, data: Uint8Array) => void }).writeMergedFile(
					"doc.txt",
					Buffer.from("FRESH_TARGET\n", "utf8"),
				);
				const bakName = readdirSync(snapWork).find((n) => n.startsWith(".fht-bak-"));
				const txName = readdirSync(snapWork).find((n) => n.startsWith(".fht-tx-"));
				assert.ok(bakName && txName, "expected obstructed backup and tx marker");

				// Move ONLY the pending backup to `archived` in the same worktree (leaving `.fht-tx-*` in root):
				const archivedSameDir = join(snapWork, "archived");
				renameSync(join(snapWork, bakName), archivedSameDir);

				const cp1 = await snaps.checkpoint("after-separate-backup-move");
				assert.ok(cp1);
				const cp1Paths = execFileSync("git", [`--git-dir=${snaps.gitDir}`, "ls-tree", "-r", "--name-only", cp1], {
					encoding: "utf8",
				})
					.trim()
					.split(/\r?\n/)
					.filter(Boolean)
					.sort();
				assert.deepEqual(cp1Paths, ["doc.txt", "keep.txt"], "relocated backup `archived/old` must never enter checkpoint");
				assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), true, "pending-cleanups.json must stay active");

				// Move `archived` into a separate subdirectory `nested/archived` (different parent from `.fht-tx-*`):
				mkdirSync(join(snapWork, "nested"), { recursive: true });
				const archivedSubDir = join(snapWork, "nested", "archived");
				renameSync(archivedSameDir, archivedSubDir);

				const cp2 = await snaps.checkpoint("after-subdir-backup-move");
				assert.ok(cp2);
				const cp2Paths = execFileSync("git", [`--git-dir=${snaps.gitDir}`, "ls-tree", "-r", "--name-only", cp2], {
					encoding: "utf8",
				})
					.trim()
					.split(/\r?\n/)
					.filter(Boolean)
					.sort();
				assert.deepEqual(cp2Paths, ["doc.txt", "keep.txt"], "subdir relocated backup must also stay excluded");
				assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), true);

				// Clear immutability -> drain removes both `nested/archived` and root `.fht-tx-*` and retires registry!
				execFileSync("chflags", ["nouchg", join(archivedSubDir, "old")]);
				const drained = await snaps.drainPendingCleanups();
				assert.equal(drained, 1);
				assert.equal(existsSync(archivedSubDir), false);
				assert.equal(existsSync(join(snapWork, txName)), false);
				assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), false);
			} finally {
				try {
					execFileSync("chflags", ["-R", "nouchg", snapWork]);
				} catch {}
			}
		} else if (process.platform !== "win32") {
			// Linux verification of Stage exclusion when a recorded backup entry moves to `archived` independently of `.fht-tx-*`:
			writeFileSync(join(snapWork, "doc.txt"), "FRESH_TARGET\n", "utf8");
			const bakPath = join(snapWork, ".fht-bak-112233445566-rel1.tmp");
			const txPath = join(snapWork, ".fht-tx-112233445566-rel1.json");
			mkdirSync(bakPath, { recursive: true });
			writeFileSync(join(bakPath, "old"), "DISPLACED_SECRET\n", "utf8");
			writeFileSync(txPath, '{"v":1}\n', "utf8");
			const pSt = lstatSync(snapWork, { bigint: true });
			const bSt = lstatSync(bakPath, { bigint: true });
			(
				snaps as unknown as {
					recordPendingCleanup: (item: {
						readonly path: string;
						readonly entryName: string;
						readonly txName: string;
						readonly parentDev: string;
						readonly parentIno: string;
						readonly entryDev: string;
						readonly entryIno: string;
					}) => void;
				}
			).recordPendingCleanup({
				path: bakPath,
				entryName: ".fht-bak-112233445566-rel1.tmp",
				txName: ".fht-tx-112233445566-rel1.json",
				parentDev: String(pSt.dev),
				parentIno: String(pSt.ino),
				entryDev: String(bSt.dev),
				entryIno: String(bSt.ino),
			});
			renameSync(bakPath, join(snapWork, "archived"));
			const drained = await snaps.drainPendingCleanups();
			assert.equal(drained, 1, "relocated backup matched by entry identity must be cleaned together with tx marker");
			assert.equal(existsSync(join(snapWork, "archived")), false);
			assert.equal(existsSync(txPath), false);
		}
	}

	// 2. Half-populated rollback identities (`stagedFileId` without `origDirId`, or `origDirId` without `stagedFileId`)
	//    return `"ambiguous"` and preserve backup, stage, and marker untouched; legacy records with neither ID restore cleanly.
	if (process.platform !== "win32") {
		for (const mode of ["only-staged", "only-orig"] as const) {
			const halfDir = join(ws.root, `half-id-${mode}`);
			mkdirSync(halfDir, { recursive: true });
			const leafName = "target";
			const tag = createHash("sha256").update(leafName, "utf8").digest("hex").slice(0, 12);
			const bakPath = join(halfDir, `.fht-bak-${tag}-half0001.tmp`);
			const tmpPath = join(halfDir, ".fht-safe-half0001.tmp");
			const txPath = join(halfDir, `.fht-tx-${tag}-half0001.json`);
			mkdirSync(bakPath, { recursive: true });
			writeFileSync(join(bakPath, "unverified.txt"), "UNVERIFIED_BACKUP", "utf8");
			writeFileSync(tmpPath, "STAGED_BYTES", "utf8");
			const bSt = lstatSync(bakPath, { bigint: true });
			const tSt = lstatSync(tmpPath, { bigint: true });
			const payload: Record<string, unknown> = {
				v: 1,
				leaf: leafName,
				leafTag: tag,
				token: "half0001",
				tempName: ".fht-safe-half0001.tmp",
				backupName: `.fht-bak-${tag}-half0001.tmp`,
				phase: "displacing",
			};
			if (mode === "only-staged") {
				payload.stagedFileId = `${String(tSt.dev)}:${String(tSt.ino)}`;
			} else {
				payload.origDirId = `${String(bSt.dev)}:${String(bSt.ino)}`;
			}
			writeFileSync(txPath, `${JSON.stringify(payload)}\n`, "utf8");
			assert.equal(recoverInterruptedSafeWrite(halfDir, join(halfDir, leafName)), "ambiguous");
			assert.equal(existsSync(join(halfDir, leafName)), false, "half-populated record must not promote backup");
			assert.equal(existsSync(bakPath), true, "backup evidence must remain untouched");
			assert.equal(existsSync(tmpPath), true, "staged file evidence must remain untouched");
			assert.equal(existsSync(txPath), true, "tx marker evidence must remain untouched");
		}
	}

	// 3. Ambiguous recovery never modifies any `.fht-tx` phase record when another record for the same leaf is torn.
	if (process.platform !== "win32") {
		const ambDir = join(ws.root, "ambiguous-no-rewrite");
		mkdirSync(ambDir, { recursive: true });
		const leafName = "report.txt";
		const leafPath = join(ambDir, leafName);
		writeFileSync(leafPath, "INSTALLED_STAGE", "utf8");
		const leafSt = lstatSync(leafPath, { bigint: true });
		const tag = createHash("sha256").update(leafName, "utf8").digest("hex").slice(0, 12);
		const bak1 = join(ambDir, `.fht-bak-${tag}-good0001.tmp`);
		mkdirSync(bak1, { recursive: true });
		const bak1St = lstatSync(bak1, { bigint: true });
		const tx1 = join(ambDir, `.fht-tx-${tag}-good0001.json`);
		const tx1Original = `${JSON.stringify({
			v: 1,
			leaf: leafName,
			leafTag: tag,
			token: "good0001",
			tempName: ".fht-safe-good0001.tmp",
			backupName: `.fht-bak-${tag}-good0001.tmp`,
			phase: "displacing",
			origDirId: `${String(bak1St.dev)}:${String(bak1St.ino)}`,
			stagedFileId: `${String(leafSt.dev)}:${String(leafSt.ino)}`,
		})}\n`;
		writeFileSync(tx1, tx1Original, "utf8");
		const tx2 = join(ambDir, `.fht-tx-${tag}-torn0002.json`);
		writeFileSync(tx2, '{"v":1,"leaf":"report.txt"', "utf8");

		assert.equal(recoverInterruptedSafeWrite(ambDir, leafPath), "ambiguous");
		assert.equal(readFileSync(tx1, "utf8"), tx1Original, "reconcilable record must not be rewritten when set is ambiguous");
		assert.equal(readFileSync(tx2, "utf8"), '{"v":1,"leaf":"report.txt"');
	}

	// 4 & 5. Previous-version mixed-case tag upgrade recovery (with genuinely absent target), APFS Unicode equivalence
	//        (`σ`/`ς` and `s`/`ſ`), and staging-parent-scoped active keys across workspace root vs subdirectory root.
	if (process.platform !== "win32") {
		const probeDir = join(ws.root, "case-and-root-probe");
		mkdirSync(probeDir, { recursive: true });
		const probeLow = join(probeDir, "caseprobe");
		const probeHigh = join(probeDir, "CASEPROBE");
		writeFileSync(probeLow, "1", "utf8");
		const lowSt = lstatSync(probeLow, { bigint: true });
		const highSt = lstatSync(probeHigh, { bigint: true, throwIfNoEntry: false });
		const isCi = Boolean(highSt && highSt.dev === lowSt.dev && highSt.ino === lowSt.ino);
		rmSync(probeLow, { force: true });

		if (isCi) {
			for (const [idx, callSpelling] of (["Report", "report"] as const).entries()) {
				const upgDir = join(ws.root, `prev-tag-upgrade-${idx}`);
				mkdirSync(upgDir, { recursive: true });
				const oldRawTag = createHash("sha256").update("Report", "utf8").digest("hex").slice(0, 12);
				const bakPath = join(upgDir, `.fht-bak-${oldRawTag}-prev0001.tmp`);
				const tmpPath = join(upgDir, ".fht-safe-prev0001.tmp");
				const txPath = join(upgDir, `.fht-tx-${oldRawTag}-prev0001.json`);
				mkdirSync(bakPath, { recursive: true });
				writeFileSync(join(bakPath, "page.txt"), "UPGRADED_REPORT_DATA", "utf8");
				writeFileSync(tmpPath, "PENDING_STAGE", "utf8");
				const bSt = lstatSync(bakPath, { bigint: true });
				const tSt = lstatSync(tmpPath, { bigint: true });
				writeFileSync(
					txPath,
					`${JSON.stringify({
						v: 1,
						leaf: "Report",
						leafTag: oldRawTag,
						token: "prev0001",
						tempName: ".fht-safe-prev0001.tmp",
						backupName: `.fht-bak-${oldRawTag}-prev0001.tmp`,
						phase: "displacing",
						origDirId: `${String(bSt.dev)}:${String(bSt.ino)}`,
						stagedFileId: `${String(tSt.dev)}:${String(tSt.ino)}`,
					})}\n`,
					"utf8",
				);
				// Unrelated leaf's torn marker in the same directory must not interfere with `Report`:
				const otherTag = createHash("sha256").update("unrelated", "utf8").digest("hex").slice(0, 12);
				const otherTx = join(upgDir, `.fht-tx-${otherTag}-othr0001.json`);
				writeFileSync(otherTx, '{"v":1,"leaf":"Unrelated"', "utf8");

				assert.equal(existsSync(join(upgDir, "Report")), false, "target genuinely absent before upgrade recovery");
				assert.equal(recoverInterruptedSafeWrite(upgDir, join(upgDir, callSpelling)), "restored");
				assert.equal(readFileSync(join(upgDir, "Report", "page.txt"), "utf8"), "UPGRADED_REPORT_DATA");
				assert.equal(existsSync(bakPath), false);
				assert.equal(existsSync(tmpPath), false);
				assert.equal(existsSync(txPath), false);
				assert.equal(existsSync(otherTx), true, "unrelated leaf transaction must remain untouched");
			}

			// Unicode alias active-key equivalence (`σ`/`ς` and `s`/`ſ`) on case-insensitive volumes:
			for (const [writtenLeaf, aliasLeaf] of [
				["σ", "ς"],
				["s", "ſ"],
			] as const) {
				const uniDir = join(ws.root, `uni-${Buffer.from(writtenLeaf).toString("hex")}`);
				mkdirSync(uniDir, { recursive: true });
				const wPath = join(uniDir, writtenLeaf);
				const aPath = join(uniDir, aliasLeaf);
				writeFileSync(wPath, "INIT", "utf8");
				const wSt = lstatSync(wPath, { bigint: true });
				const aSt = lstatSync(aPath, { bigint: true, throwIfNoEntry: false });
				if (aSt && aSt.dev === wSt.dev && aSt.ino === wSt.ino) {
					let aliasErrCode = "";
					safeWriteBytes(uniDir, wPath, Buffer.from("UPDATED", "utf8"), {
						onBeforeMutate: () => {
							try {
								recoverInterruptedSafeWrite(uniDir, aPath);
							} catch (err) {
								aliasErrCode =
									err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
							}
						},
					});
					assert.equal(aliasErrCode, "EBUSY", `alias ${aliasLeaf} must observe EBUSY during active write to ${writtenLeaf}`);
				}
			}
		}

		// Cross-root active-key invariance: outer write rooted at workspace, inner recovery rooted at existing (and newly created) subdirectory:
		const outerRoot = join(ws.root, "cross-root-ws");
		const existingSub = join(outerRoot, "existing-sub");
		mkdirSync(existingSub, { recursive: true });
		let existingSubCode = "";
		safeWriteBytes(outerRoot, join(existingSub, "absent-leaf.txt"), Buffer.from("CROSS_ROOT_1", "utf8"), {
			onBeforeMutate: () => {
				try {
					recoverInterruptedSafeWrite(existingSub, join(existingSub, "absent-leaf.txt"));
				} catch (err) {
					existingSubCode =
						err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
				}
			},
		});
		assert.equal(existingSubCode, "EBUSY", "recovery rooted at existing subdirectory must observe EBUSY during outer workspace write");

		const createdSub = join(outerRoot, "fresh-sub");
		let createdSubCode = "";
		safeWriteBytes(outerRoot, join(createdSub, "absent-leaf-2.txt"), Buffer.from("CROSS_ROOT_2", "utf8"), {
			onBeforeMutate: () => {
				try {
					recoverInterruptedSafeWrite(createdSub, join(createdSub, "absent-leaf-2.txt"));
				} catch (err) {
					createdSubCode =
						err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
				}
			},
		});
		assert.equal(createdSubCode, "EBUSY", "recovery rooted at newly created subdirectory must also observe EBUSY");
	}

	// 6. Base-Perl-only dependency invariant (zero `use B`, `use JSON::PP`, `use Unicode::Normalize`, or `use Digest::SHA`).
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.doesNotMatch(safepathSrc, /use B\b/);
		assert.doesNotMatch(safepathSrc, /JSON::PP/);
		assert.doesNotMatch(safepathSrc, /Unicode::Normalize/);
		assert.doesNotMatch(safepathSrc, /Digest::SHA/);
	}

	// 7. Timeout reconciliation after unsupported-exchange two-rename promotion reports `atomicVisibility: false`.
	if (process.platform === "darwin") {
		const reconDir = join(ws.root, "reconciled-two-rename");
		const reconTarget = join(reconDir, "dir-entry");
		mkdirSync(reconTarget, { recursive: true });
		writeFileSync(join(reconTarget, "child.txt"), "OLD_DIR_CHILD", "utf8");
		const reconProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const origExec = childProcess.execFileSync;
childProcess.execFileSync = (file, args, opts) => {
  if (file === "/usr/bin/perl" && Array.isArray(args) && typeof args[1] === "string" && args[1].includes("promote_only(")) {
    const patched = [...args];
    patched[1] = patched[1].replace("sub renameat_swap_fd {", "sub renameat_swap_fd { $! = ($^O eq 'darwin' ? 45 : 95); return 0;");
    origExec(file, patched, opts);
    throw Object.assign(new Error("spawnSync /usr/bin/perl ETIMEDOUT"), { code: "ETIMEDOUT" });
  }
  return origExec(file, args, opts);
};
syncBuiltinESMExports();

const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const res = safeWriteBytes(${JSON.stringify(reconDir)}, ${JSON.stringify(reconTarget)}, Buffer.from("RECONCILED_NEW", "utf8"), {
  onBeforeMutate: () => {},
});
assert.equal(res.committed, true);
assert.equal(res.atomicVisibility, false, "two-rename promotion reconciled after timeout must report atomicVisibility: false");
`;
		const reconRes = spawnSync(process.execPath, ["--input-type=module", "-e", reconProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(reconRes.status, 0, `Reconciled visibility probe failed: ${reconRes.stderr || reconRes.stdout}`);
		assert.equal(readFileSync(reconTarget, "utf8"), "RECONCILED_NEW");
	}

	// 8 & 9. Native Windows C# `FhtNtWriteServer` contracts for STAGE handle retention on disposition failure
	//        and intermediate-directory `EACCES` vs `PARENT_MISSING` distinction in `OpenRelativeDir` / `RECOVER`.
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.match(safepathSrc, /public IntPtr HeldStageHandle;/);
		assert.match(safepathSrc, /deleted = SetFileInformationByHandle\(tfh, 4, ref disp, 1u\);/);
		assert.match(safepathSrc, /if \(code == 0xC0000022u\) throw new InvalidOperationException\(\\"EACCES\\"\);/);
		assert.match(
			safepathSrc,
			/if \(code == 0xC0000034u \|\| code == 0xC000003Au\) throw new InvalidOperationException\(isRootSeg \? \\"OUTSIDE\\" : \\"PARENT_MISSING\\"\);/,
		);
		assert.match(safepathSrc, /if \(walkEx\.Message == \\"PARENT_MISSING\\"\)/);
	}

	// 10. Promotion verifies the recorded staged entry identity before touching the destination (both ordinary file and directory),
	//     preserving the original destination AND leaving the foreign replacement at `tempName` untouched.
	if (process.platform !== "win32") {
		const swapStageDir = join(ws.root, "stage-identity-swap");
		mkdirSync(swapStageDir, { recursive: true });

		// 10a. Ordinary regular file destination:
		const fileDest = join(swapStageDir, "plain.txt");
		writeFileSync(fileDest, "ORIGINAL_PLAIN_CONTENT", "utf8");
		let observedTemp1 = "";
		assert.throws(
			() =>
				safeWriteBytes(swapStageDir, fileDest, Buffer.from("INTENDED_CONTENT", "utf8"), {
					onBeforeMutate: () => {
						const tmp = readdirSync(swapStageDir).find((n) => n.startsWith(".fht-safe-"));
						assert.ok(tmp);
						observedTemp1 = join(swapStageDir, tmp);
						rmSync(observedTemp1, { force: true });
						writeFileSync(observedTemp1, "FOREIGN_TAMPERED_CONTENT", "utf8");
					},
				}),
			/Staged temporary file changed or disappeared before promotion/,
		);
		assert.equal(readFileSync(fileDest, "utf8"), "ORIGINAL_PLAIN_CONTENT", "ordinary leaf must remain untouched on stage ID mismatch");
		assert.equal(readFileSync(observedTemp1, "utf8"), "FOREIGN_TAMPERED_CONTENT", "foreign replacement at tempName must not be unlinked");
		rmSync(observedTemp1, { force: true });

		// 10b. Directory destination:
		const dirDest = join(swapStageDir, "dir-dest");
		mkdirSync(dirDest, { recursive: true });
		writeFileSync(join(dirDest, "keep.txt"), "ORIGINAL_DIR_CONTENT", "utf8");
		let observedTemp2 = "";
		assert.throws(
			() =>
				safeWriteBytes(swapStageDir, dirDest, Buffer.from("INTENDED_CONTENT_2", "utf8"), {
					onBeforeMutate: () => {
						const tmp = readdirSync(swapStageDir).find((n) => n.startsWith(".fht-safe-"));
						assert.ok(tmp);
						observedTemp2 = join(swapStageDir, tmp);
						rmSync(observedTemp2, { force: true });
						writeFileSync(observedTemp2, "FOREIGN_TAMPERED_CONTENT_2", "utf8");
					},
				}),
			/Staged temporary file changed or disappeared before promotion/,
		);
		assert.equal(readFileSync(join(dirDest, "keep.txt"), "utf8"), "ORIGINAL_DIR_CONTENT", "directory leaf must remain untouched on stage ID mismatch");
		assert.equal(readFileSync(observedTemp2, "utf8"), "FOREIGN_TAMPERED_CONTENT_2");
		rmSync(observedTemp2, { force: true });
	}
});

test("Pass-18 regressions: temporarily absent backup retention, APFS dotless-i distinction, previous NFC-lower tag upgrade, multi-tag recovery locking, Windows marker-only retry & relocated parent inspection, RFC 8259 UTF-8 byte validation, bounded discovery reads, exclusive stage vault descriptors, and empty rollback ID rejection", async (t) => {
	const ws = makeWorkspace("fht-pass18-safe-");
	t.after(ws.clean);
	const safepathSourcePath = fileURLToPath(new URL("../../packages/host/src/safepath.ts", import.meta.url));
	const safepathDistUrl = pathToFileURL(
		fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url)),
	).href;
	const safepathMod = (await import(safepathDistUrl)) as typeof import("@freehandts/host") & {
		readonly executeBrokeredSafeWrite: (
			broker: unknown,
			params: Record<string, unknown>,
		) => ReturnType<typeof safeWriteBytes>;
		readonly inspectNativeDirectoryIdentity: (
			rootDir: string,
			targetDir: string,
			brokerOverride?: { send: (line: string) => { ok: boolean; text?: string; error?: string } },
		) => string | null;
	};

	// 1. Moving an obstructed backup temporarily OUTSIDE the worktree while keeping its parent in place must NOT retire
	//    its pending cleanup identity on `drainPendingCleanups()`, and moving it back as `archive` must stay excluded from
	//    checkpoints until deletion is confirmed (or `abandonPendingCleanups()` is explicitly called).
	{
		const snapWork = join(ws.root, "outside-backup-work");
		const snapSession = join(ws.root, "outside-backup-session");
		const snapHome = join(ws.root, "outside-backup-home");
		const outsidePark = join(ws.root, "outside-holding-area");
		mkdirSync(snapWork, { recursive: true });
		mkdirSync(snapSession, { recursive: true });
		mkdirSync(snapHome, { recursive: true });
		mkdirSync(outsidePark, { recursive: true });
		const snaps = new Snapshots({ sessionDir: snapSession, workdir: snapWork, homeDir: snapHome });
		writeFileSync(join(snapWork, "keep.txt"), "BASE\n", "utf8");
		assert.ok(await snaps.checkpoint("init"));

		if (process.platform === "darwin") {
			const targetDir = join(snapWork, "doc.txt");
			mkdirSync(targetDir, { recursive: true });
			const lockedOld = join(targetDir, "old");
			writeFileSync(lockedOld, "OUTSIDE_ROUNDTRIP_SECRET\n", "utf8");
			execFileSync("chflags", ["uchg", lockedOld]);
			const parkedDir = join(outsidePark, "parked-bak");
			const returnedArchive = join(snapWork, "archive");
			try {
				(snaps as unknown as { writeMergedFile: (rel: string, data: Uint8Array) => void }).writeMergedFile(
					"doc.txt",
					Buffer.from("NEW_DOCUMENT\n", "utf8"),
				);
				const bakName = readdirSync(snapWork).find((n) => n.startsWith(".fht-bak-"));
				const txName = readdirSync(snapWork).find((n) => n.startsWith(".fht-tx-"));
				assert.ok(bakName && txName, "expected obstructed backup and tx marker");

				// Move ONLY the obstructed backup outside `snapWork` while `snapWork` stays in place:
				renameSync(join(snapWork, bakName), parkedDir);

				const drainedWhileOutside = await snaps.drainPendingCleanups();
				assert.equal(drainedWhileOutside, 0, "drain must report 0 successes while backup is unresolved outside worktree");
				assert.equal(
					existsSync(join(snaps.gitDir, "pending-cleanups.json")),
					true,
					"pending-cleanups.json must remain active until deletion is confirmed",
				);

				// Move the directory back into `snapWork` under a user-looking name `archive`:
				renameSync(parkedDir, returnedArchive);
				const cp = await snaps.checkpoint("after-return-as-archive");
				assert.ok(cp);
				const cpPaths = execFileSync("git", [`--git-dir=${snaps.gitDir}`, "ls-tree", "-r", "--name-only", cp], {
					encoding: "utf8",
				})
					.trim()
					.split(/\r?\n/)
					.filter(Boolean)
					.sort();
				assert.deepEqual(
					cpPaths,
					["doc.txt", "keep.txt"],
					`returned displaced directory archive/old must not enter checkpoint (got ${cpPaths.join(", ")})`,
				);

				// Clearing immutability now allows drain to confirm deletion of both `archive` and `.fht-tx-*`:
				execFileSync("chflags", ["nouchg", join(returnedArchive, "old")]);
				const drainedAfterUnlock = await snaps.drainPendingCleanups();
				assert.equal(drainedAfterUnlock, 1);
				assert.equal(existsSync(returnedArchive), false);
				assert.equal(existsSync(join(snapWork, txName)), false);
				assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), false);
			} finally {
				for (const d of [snapWork, outsidePark]) {
					try {
						execFileSync("chflags", ["-R", "nouchg", d]);
					} catch {}
				}
			}
		} else {
			// Portable verification on Linux/Windows: temporarily moving a recorded backup outside workdir retains registry
			// on `drainPendingCleanups()` and still excludes and cleans it when moved back as `archive`.
			writeFileSync(join(snapWork, "doc.txt"), "NEW_DOCUMENT\n", "utf8");
			const bakPath = join(snapWork, ".fht-bak-aabbccddeeff-out1.tmp");
			const txPath = join(snapWork, ".fht-tx-aabbccddeeff-out1.json");
			mkdirSync(bakPath, { recursive: true });
			writeFileSync(join(bakPath, "old"), "OUTSIDE_ROUNDTRIP_SECRET\n", "utf8");
			writeFileSync(txPath, '{"v":1}\n', "utf8");
			const pSt = lstatSync(snapWork, { bigint: true });
			const bSt = lstatSync(bakPath, { bigint: true });
			(
				snaps as unknown as {
					recordPendingCleanup: (item: Record<string, unknown>) => void;
				}
			).recordPendingCleanup({
				path: bakPath,
				entryName: ".fht-bak-aabbccddeeff-out1.tmp",
				txName: ".fht-tx-aabbccddeeff-out1.json",
				parentDev: String(pSt.dev),
				parentIno: String(pSt.ino),
				entryDev: String(bSt.dev),
				entryIno: String(bSt.ino),
			});
			const parkedDir = join(outsidePark, "parked-bak-portable");
			renameSync(bakPath, parkedDir);
			assert.equal(await snaps.drainPendingCleanups(), 0);
			assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), true);
			assert.equal(existsSync(txPath), true);
			renameSync(parkedDir, join(snapWork, "archive"));
			assert.equal(await snaps.drainPendingCleanups(), 1);
			assert.equal(existsSync(join(snapWork, "archive")), false);
			assert.equal(existsSync(txPath), false);
			assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), false);
		}
	}

	// 2. Volume-accurate name equivalence: distinct APFS names `"i"` and dotless `"ı"` (`U+0131`) do NOT collide in
	//    active write locks or transaction discovery, alongside positive `"σ"`/`"ς"`, `"s"`/`"ſ"`, and `"file"`/`"FILE"` aliases.
	if (process.platform !== "win32") {
		const eqDir = join(ws.root, "volume-name-equivalence");
		mkdirSync(eqDir, { recursive: true });
		const asciiI = join(eqDir, "i");
		const dotlessI = join(eqDir, "\u0131");
		writeFileSync(asciiI, "ASCII_I_V1", "utf8");
		const asciiSt = lstatSync(asciiI, { bigint: true });
		const dotlessSt = lstatSync(dotlessI, { bigint: true, throwIfNoEntry: false });
		const distinctOnVolume = !dotlessSt || dotlessSt.dev !== asciiSt.dev || dotlessSt.ino !== asciiSt.ino;
		assert.equal(distinctOnVolume, true, "expected `i` and dotless `ı` to be distinct entries on the test volume");

		// Active write to `i` (both when `i` exists and when both `i` and `ı` are initially absent!) must NOT return EBUSY for `ı`:
		for (const precreateAsciiI of [true, false]) {
			const subDir = join(eqDir, precreateAsciiI ? "existing-i" : "absent-both");
			mkdirSync(subDir, { recursive: true });
			const subAsciiI = join(subDir, "i");
			const subDotlessI = join(subDir, "\u0131");
			if (precreateAsciiI) {
				writeFileSync(subAsciiI, "INITIAL_I", "utf8");
			}
			// Torn transaction for `i` must NOT make recovery for `ı` ambiguous either:
			const iTag = createHash("sha256").update("i", "utf8").digest("hex").slice(0, 12);
			writeFileSync(join(subDir, `.fht-tx-${iTag}-torn0001.json`), '{"v":1,"leaf":"i"', "utf8");

			let dotlessOutcome = "";
			safeWriteBytes(subDir, subAsciiI, Buffer.from("WRITTEN_I", "utf8"), {
				onBeforeMutate: () => {
					dotlessOutcome = recoverInterruptedSafeWrite(subDir, subDotlessI);
				},
			});
			assert.equal(dotlessOutcome, "missing", "recovery for distinct `ı` during write to `i` must return `missing`, not EBUSY or ambiguous");
		}
	}

	// 3. Previous writer's NFC + lowercase tag derivation for `"Aſ"` (`sha256("aſ").slice(0, 12)`) recovers cleanly
	//    after upgrade when the destination is absent, whether called with `"Aſ"` or equivalent `"as"`.
	if (process.platform !== "win32") {
		const ciProbeDir = join(ws.root, "long-s-ci-probe");
		mkdirSync(ciProbeDir, { recursive: true });
		writeFileSync(join(ciProbeDir, "A\u017f"), "1", "utf8");
		const st1 = lstatSync(join(ciProbeDir, "A\u017f"), { bigint: true });
		const st2 = lstatSync(join(ciProbeDir, "as"), { bigint: true, throwIfNoEntry: false });
		const volumeFoldsLongS = Boolean(st2 && st2.dev === st1.dev && st2.ino === st1.ino);
		rmSync(ciProbeDir, { recursive: true, force: true });

		if (volumeFoldsLongS) {
			for (const [idx, callerSpelling] of (["A\u017f", "as"] as const).entries()) {
				const upgDir = join(ws.root, `prev-nfc-lower-longs-${idx}`);
				mkdirSync(upgDir, { recursive: true });
				const prevWriterTag = createHash("sha256")
					.update("A\u017f".normalize("NFC").toLowerCase(), "utf8")
					.digest("hex")
					.slice(0, 12);
				const bakPath = join(upgDir, `.fht-bak-${prevWriterTag}-lngs0001.tmp`);
				const tmpPath = join(upgDir, ".fht-safe-lngs0001.tmp");
				const txPath = join(upgDir, `.fht-tx-${prevWriterTag}-lngs0001.json`);
				mkdirSync(bakPath, { recursive: true });
				writeFileSync(join(bakPath, "doc.txt"), "RESTORED_LONG_S_DIR", "utf8");
				writeFileSync(tmpPath, "UNPROMOTED_LONG_S", "utf8");
				const bSt = lstatSync(bakPath, { bigint: true });
				const tSt = lstatSync(tmpPath, { bigint: true });
				writeFileSync(
					txPath,
					`${JSON.stringify({
						v: 1,
						leaf: "A\u017f",
						leafTag: prevWriterTag,
						token: "lngs0001",
						tempName: ".fht-safe-lngs0001.tmp",
						backupName: `.fht-bak-${prevWriterTag}-lngs0001.tmp`,
						phase: "displacing",
						origDirId: `${String(bSt.dev)}:${String(bSt.ino)}`,
						stagedFileId: `${String(tSt.dev)}:${String(tSt.ino)}`,
					})}\n`,
					"utf8",
				);
				assert.equal(existsSync(join(upgDir, "A\u017f")), false);
				assert.equal(recoverInterruptedSafeWrite(upgDir, join(upgDir, callerSpelling)), "restored");
				assert.equal(readFileSync(join(upgDir, "A\u017f", "doc.txt"), "utf8"), "RESTORED_LONG_S_DIR");
				assert.equal(existsSync(bakPath), false);
				assert.equal(existsSync(tmpPath), false);
				assert.equal(existsSync(txPath), false);
			}
		}
	}

	// 4. Windows & POSIX recovery acquire all discovered legacy tags in sorted order and re-enumerate the directory under those locks.
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.match(safepathSrc, /var lockHandles = new List<IntPtr>\(\);/);
		assert.match(safepathSrc, /var lockedTags = new HashSet<string>\(StringComparer\.Ordinal\);/);
		assert.match(safepathSrc, /presentExtra\.Sort\(StringComparer\.Ordinal\);/);
		assert.match(safepathSrc, /lockHandles\.Add\(AcquireDestLockRelative\(parentDh, et\)\);/);
		assert.match(safepathSrc, /for \(int li = lockHandles\.Count - 1; li >= 0; li--\)/);
		assert.match(safepathSrc, /my @to_lock = sort keys %present_extra_tags;/);
		assert.match(safepathSrc, /opendir\(my \$dirh2, '\.'\) or die \$!;/);
	}

	// 5. Direct brokered safe-write API (`executeBrokeredSafeWrite`) persists marker-only retry state after `TX_UNLINK_ERR`
	//    (both when `TX_UNLINK_ERR` occurs on initial post-commit cleanup AND when it occurs on a later retry after removing the backup).
	{
		const brokerDir = join(ws.root, "win-tx-unlink-transition");
		mkdirSync(brokerDir, { recursive: true });
		const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");

		// 5a. Initial post-commit `CLEANUP_BACKUP` removes backup and returns `ERR\tTX_UNLINK_ERR`, and retry dispatches `CLEANUP_MARKER`:
		const callsA: Array<{ op: string; primaryName: string; txName: string; entryId: string }> = [];
		const fakeBrokerA = {
			isDisposedOrDead: () => false,
			send: (line: string) => {
				const cols = line.split("\t");
				if (cols[0] === "STAGE") {
					return { ok: true, text: `1\t${b64("vol:p1")}\t${b64("vol:s1")}` };
				}
				if (cols[0] === "COMMIT") {
					return {
						ok: true,
						text: `0\t${b64(".fht-bak-111111111111-toka.tmp")}\t${b64(".fht-tx-111111111111-toka.json")}\t${b64("vol:p1")}\t${b64("vol:b1")}\t${b64("vol:tx1")}`,
					};
				}
				if (cols[0] === "CLEANUP_BACKUP") {
					callsA.push({
						op: cols[0]!,
						primaryName: Buffer.from(cols[5] ?? "", "base64").toString("utf8"),
						txName: Buffer.from(cols[6] ?? "", "base64").toString("utf8"),
						entryId: Buffer.from(cols[7] ?? "", "base64").toString("utf8"),
					});
					return { ok: false, error: "TX_UNLINK_ERR" };
				}
				if (cols[0] === "CLEANUP_MARKER") {
					callsA.push({
						op: cols[0]!,
						primaryName: Buffer.from(cols[5] ?? "", "base64").toString("utf8"),
						txName: "",
						entryId: Buffer.from(cols[6] ?? "", "base64").toString("utf8"),
					});
					return { ok: true, text: "0" };
				}
				return { ok: false, error: "OUTSIDE" };
			},
		};
		const resA = safepathMod.executeBrokeredSafeWrite(fakeBrokerA, {
			realRoot: brokerDir,
			driveRoot: "/",
			winRootSegs: ["work"],
			parentSegs: [],
			leafName: "target.txt",
			checked: join(brokerDir, "target.txt"),
			tempName: ".fht-safe-toka.tmp",
			data: Buffer.from("NEW", "utf8"),
		});
		assert.equal(resA.committed, true);
		assert.equal((resA.cleanupError as { txOnlyRemaining?: boolean } | null)?.txOnlyRemaining, true);
		assert.equal(resA.pendingCleanup?.entryName, ".fht-tx-111111111111-toka.json");
		assert.equal(resA.pendingCleanup?.txName, null);
		assert.equal(resA.pendingCleanup?.markerOnly, true);
		assert.equal(resA.pendingCleanup?.winEntryId, "vol:tx1");
		resA.pendingCleanup!.retryCleanup();
		assert.equal(callsA.length, 2);
		assert.deepEqual(callsA[1], {
			op: "CLEANUP_MARKER",
			primaryName: ".fht-tx-111111111111-toka.json",
			txName: "",
			entryId: "vol:tx1",
		});

		// 5b. Initial `CLEANUP_BACKUP` fails on backup (`EACCES`), Retry 1 removes backup and hits `TX_UNLINK_ERR`,
		//     and Retry 2 sends dedicated `CLEANUP_MARKER` with `expectedTxEntryId` without touching any directory replacement:
		const callsB: Array<{ op: string; primaryName: string; txName: string; entryId: string }> = [];
		const fakeBrokerB = {
			isDisposedOrDead: () => false,
			send: (line: string) => {
				const cols = line.split("\t");
				if (cols[0] === "STAGE") {
					return { ok: true, text: `1\t${b64("vol:p2")}\t${b64("vol:s2")}` };
				}
				if (cols[0] === "COMMIT") {
					return {
						ok: true,
						text: `0\t${b64(".fht-bak-222222222222-tokb.tmp")}\t${b64(".fht-tx-222222222222-tokb.json")}\t${b64("vol:p2")}\t${b64("vol:b2")}\t${b64("vol:tx2")}`,
					};
				}
				if (cols[0] === "CLEANUP_BACKUP") {
					callsB.push({
						op: cols[0]!,
						primaryName: Buffer.from(cols[5] ?? "", "base64").toString("utf8"),
						txName: Buffer.from(cols[6] ?? "", "base64").toString("utf8"),
						entryId: Buffer.from(cols[7] ?? "", "base64").toString("utf8"),
					});
					if (callsB.length === 1) return { ok: false, error: "EACCES" };
					return { ok: false, error: "TX_UNLINK_ERR" };
				}
				if (cols[0] === "CLEANUP_MARKER") {
					callsB.push({
						op: cols[0]!,
						primaryName: Buffer.from(cols[5] ?? "", "base64").toString("utf8"),
						txName: "",
						entryId: Buffer.from(cols[6] ?? "", "base64").toString("utf8"),
					});
					return { ok: true, text: "0" };
				}
				return { ok: false, error: "OUTSIDE" };
			},
		};
		const resB = safepathMod.executeBrokeredSafeWrite(fakeBrokerB, {
			realRoot: brokerDir,
			driveRoot: "/",
			winRootSegs: ["work"],
			parentSegs: [],
			leafName: "target2.txt",
			checked: join(brokerDir, "target2.txt"),
			tempName: ".fht-safe-tokb.tmp",
			data: Buffer.from("NEW2", "utf8"),
		});
		assert.throws(
			() => resB.pendingCleanup!.retryCleanup(),
			(err: unknown) => Boolean(err && typeof err === "object" && (err as { txOnlyRemaining?: boolean }).txOnlyRemaining === true),
		);
		resB.pendingCleanup!.retryCleanup();
		assert.equal(callsB.length, 3);
		assert.deepEqual(callsB[1], {
			op: "CLEANUP_BACKUP",
			primaryName: ".fht-bak-222222222222-tokb.tmp",
			txName: ".fht-tx-222222222222-tokb.json",
			entryId: "vol:b2",
		});
		assert.deepEqual(callsB[2], {
			op: "CLEANUP_MARKER",
			primaryName: ".fht-tx-222222222222-tokb.json",
			txName: "",
			entryId: "vol:tx2",
		});
	}

	// 6. Relocated Windows backup refreshes `winParentId` via `INSPECT_DIR` for the new parent directory while preserving
	//    `txWinParentId` for the transaction marker's original parent directory.
	{
		const winRelWork = join(ws.root, "win-relocated-parent-work");
		const winRelSess = join(ws.root, "win-relocated-parent-sess");
		const winRelHome = join(ws.root, "win-relocated-parent-home");
		mkdirSync(join(winRelWork, "sub"), { recursive: true });
		mkdirSync(winRelSess, { recursive: true });
		mkdirSync(winRelHome, { recursive: true });
		const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
		const inspectCalls: string[] = [];
		const inspectedId = safepathMod.inspectNativeDirectoryIdentity(winRelWork, join(winRelWork, "sub"), {
			send: (line: string) => {
				const cols = line.split("\t");
				assert.equal(cols[0], "INSPECT_DIR");
				inspectCalls.push(Buffer.from(cols[3] ?? "", "base64").toString("utf8"));
				return { ok: true, text: b64("vol:sub-parent-id") };
			},
		});
		assert.equal(inspectedId, "vol:sub-parent-id");
		assert.deepEqual(inspectCalls, ["sub"]);

		const snaps = new Snapshots({ sessionDir: winRelSess, workdir: winRelWork, homeDir: winRelHome });
		(snaps as unknown as { inspectWinDirectoryIdentity: (dir: string) => string | null }).inspectWinDirectoryIdentity = (
			dir: string,
		) => (realpathSync(dir) === realpathSync(join(winRelWork, "sub")) ? "vol:sub-parent-id" : "vol:root-parent-id");

		const origBak = join(winRelWork, ".fht-bak-333333333333-wrel.tmp");
		const origTx = join(winRelWork, ".fht-tx-333333333333-wrel.json");
		mkdirSync(origBak, { recursive: true });
		writeFileSync(join(origBak, "item.txt"), "WIN_RELOCATED", "utf8");
		writeFileSync(origTx, '{"v":1}\n', "utf8");
		const rootSt = lstatSync(winRelWork, { bigint: true });
		const bakSt = lstatSync(origBak, { bigint: true });
		(snaps as unknown as { recordPendingCleanup: (item: Record<string, unknown>) => void }).recordPendingCleanup({
			path: origBak,
			entryName: ".fht-bak-333333333333-wrel.tmp",
			txName: ".fht-tx-333333333333-wrel.json",
			parentDev: String(rootSt.dev),
			parentIno: String(rootSt.ino),
			winParentId: "vol:root-parent-id",
			winEntryId: "vol:entry-id-99",
			entryDev: String(bakSt.dev),
			entryIno: String(bakSt.ino),
		});

		// Move backup independently into `sub/moved-bak`, leaving `.fht-tx-*` in `winRelWork`:
		const movedBak = join(winRelWork, "sub", "moved-bak");
		renameSync(origBak, movedBak);

		const refreshed = (
			snaps as unknown as {
				verifyAndRefreshPendingCleanupPathsBeforeStage: () => {
					activeRecords: ReadonlyArray<Record<string, unknown>>;
				};
			}
		).verifyAndRefreshPendingCleanupPathsBeforeStage();
		assert.equal(refreshed.activeRecords.length, 1);
		assert.equal(refreshed.activeRecords[0]?.relPath, "sub/moved-bak");
		assert.equal(refreshed.activeRecords[0]?.winParentId, "vol:sub-parent-id");
		assert.equal(refreshed.activeRecords[0]?.txWinParentId, "vol:root-parent-id");
		assert.equal(await snaps.drainPendingCleanups(), 1);
		assert.equal(existsSync(movedBak), false);
		assert.equal(existsSync(origTx), false);
	}

	// 7, 8, & 10. Strict RFC 8259 / RFC 3629 UTF-8 byte validation in Perl (`ED A0 80`, `F4 90 80 80`, `F8 88 80 80 80`, `C0 AF`),
	//             bounded 16,385-byte descriptor reads in discovery (zero `readFileSync`), and rejection of explicitly empty rollback IDs.
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.doesNotMatch(safepathSrc, /\breadFileSync\b/, "safepath.ts must not use unbounded readFileSync");
		assert.match(safepathSrc, /readSync\(fd, readBuf, total, MAX_TX_DISCOVERY_BYTES \+ 1 - total, null\)/);

		if (process.platform !== "win32") {
			const valDir = join(ws.root, "utf8-and-empty-id-validation");
			mkdirSync(valDir, { recursive: true });
			const leafName = "target";
			const tag = createHash("sha256").update(leafName, "utf8").digest("hex").slice(0, 12);
			const bakPath = join(valDir, `.fht-bak-${tag}-badu0001.tmp`);
			const tmpPath = join(valDir, ".fht-safe-badu0001.tmp");
			const txPath = join(valDir, `.fht-tx-${tag}-badu0001.json`);
			mkdirSync(bakPath, { recursive: true });
			writeFileSync(join(bakPath, "keep.txt"), "PRESERVE_ON_INVALID_TX", "utf8");
			writeFileSync(tmpPath, "STAGE_BYTES", "utf8");
			const bSt = lstatSync(bakPath, { bigint: true });
			const tSt = lstatSync(tmpPath, { bigint: true });

			// 7. Invalid raw UTF-8 byte sequences (`ED A0 80` surrogate, `F4 90 80 80` > U+10FFFF, `F8 88 80 80 80` 5-byte, `C0 AF` overlong):
			const prefix = Buffer.from(
				`{"v":1,"leaf":"${leafName}","leafTag":"${tag}","token":"badu0001","tempName":".fht-safe-badu0001.tmp","backupName":".fht-bak-${tag}-badu0001.tmp","phase":"displacing","origDirId":"`,
				"utf8",
			);
			const suffix = Buffer.from(`","stagedFileId":"${String(tSt.dev)}:${String(tSt.ino)}"}\n`, "utf8");
			for (const badBytes of [
				Buffer.from([0xed, 0xa0, 0x80]),
				Buffer.from([0xf4, 0x90, 0x80, 0x80]),
				Buffer.from([0xf8, 0x88, 0x80, 0x80, 0x80]),
				Buffer.from([0xc0, 0xaf]),
			]) {
				writeFileSync(txPath, Buffer.concat([prefix, badBytes, suffix]));
				assert.equal(recoverInterruptedSafeWrite(valDir, join(valDir, leafName)), "ambiguous");
				assert.equal(existsSync(join(valDir, leafName)), false);
				assert.equal(existsSync(bakPath), true);
				assert.equal(existsSync(tmpPath), true);
				assert.equal(existsSync(txPath), true);
			}

			// 10. Explicitly empty rollback identity fields (`origDirId: ""`, `stagedFileId: ""`, or both `""`):
			const baseEmptyId = {
				v: 1,
				leaf: leafName,
				leafTag: tag,
				token: "badu0001",
				tempName: ".fht-safe-badu0001.tmp",
				backupName: `.fht-bak-${tag}-badu0001.tmp`,
				phase: "displacing",
			};
			for (const emptyIdPayload of [
				{ ...baseEmptyId, origDirId: "" },
				{ ...baseEmptyId, stagedFileId: "" },
				{ ...baseEmptyId, origDirId: "", stagedFileId: "" },
				{ ...baseEmptyId, origDirId: `${String(bSt.dev)}:${String(bSt.ino)}`, stagedFileId: "" },
				{ ...baseEmptyId, origDirId: "", stagedFileId: `${String(tSt.dev)}:${String(tSt.ino)}` },
			]) {
				writeFileSync(txPath, `${JSON.stringify(emptyIdPayload)}\n`, "utf8");
				assert.equal(recoverInterruptedSafeWrite(valDir, join(valDir, leafName)), "ambiguous");
				assert.equal(existsSync(join(valDir, leafName)), false);
				assert.equal(existsSync(bakPath), true);
				assert.equal(existsSync(tmpPath), true);
				assert.equal(existsSync(txPath), true);
			}
		}
	}

	// 9. POSIX stage verification & promotion run inside an exclusive `0700`/`0500` UID-owned vault directory descriptor
	//    via `renameat_fd` / `renameat_swap_fd`, and interrupted vaulted stages recover cleanly without leaving `.fht-vlt-*`.
	if (process.platform !== "win32") {
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.match(safepathSrc, /open_exclusive_stage_vault\(\$dh, \$token\)/);
		assert.match(safepathSrc, /renameat_fd\(\$dfd, \$temp_name, \$vfd, \$temp_name, \$linux_exch_nr\)/);
		assert.match(safepathSrc, /renameat_swap_fd\(\$vfd, \$temp_name, \$dfd, \$leaf, \$linux_exch_nr\)/);

		const vltDir = join(ws.root, "vaulted-stage-recovery");
		mkdirSync(vltDir, { recursive: true });
		const leafName = "vaulted-target";
		const tag = createHash("sha256").update(leafName, "utf8").digest("hex").slice(0, 12);
		const bakPath = join(vltDir, `.fht-bak-${tag}-vlt00001.tmp`);
		const vaultPath = join(vltDir, ".fht-vlt-vlt00001.d");
		const vaultedTmp = join(vaultPath, ".fht-safe-vlt00001.tmp");
		const txPath = join(vltDir, `.fht-tx-${tag}-vlt00001.json`);
		mkdirSync(bakPath, { recursive: true });
		writeFileSync(join(bakPath, "saved.txt"), "VAULT_RESTORED_ORIGINAL", "utf8");
		mkdirSync(vaultPath, { mode: 0o700 });
		writeFileSync(vaultedTmp, "VAULTED_STAGE_BYTES", "utf8");
		chmodSync(vaultPath, 0o500);
		const bSt = lstatSync(bakPath, { bigint: true });
		const tSt = lstatSync(vaultedTmp, { bigint: true });
		writeFileSync(
			txPath,
			`${JSON.stringify({
				v: 1,
				leaf: leafName,
				leafTag: tag,
				token: "vlt00001",
				tempName: ".fht-safe-vlt00001.tmp",
				backupName: `.fht-bak-${tag}-vlt00001.tmp`,
				phase: "displacing",
				origDirId: `${String(bSt.dev)}:${String(bSt.ino)}`,
				stagedFileId: `${String(tSt.dev)}:${String(tSt.ino)}`,
				vaultName: ".fht-vlt-vlt00001.d",
			})}\n`,
			"utf8",
		);
		assert.equal(recoverInterruptedSafeWrite(vltDir, join(vltDir, leafName)), "restored");
		assert.equal(readFileSync(join(vltDir, leafName, "saved.txt"), "utf8"), "VAULT_RESTORED_ORIGINAL");
		assert.deepEqual(readdirSync(vltDir), [leafName]);
	}
});

test("Pass-19 regressions: vacated backup names, pre-marker vault unwind, dotless-i volume probe, hard-link equivalence, regular-file marker cleanup, >2 MiB keepalive replay, Linux arch syscall, and live parent-mutation boundary", async (t) => {
	const ws = makeWorkspace("fht-wave-p19-");
	t.after(ws.clean);
	const safepathModuleUrl = pathToFileURL(fileURLToPath(new URL("../../packages/host/dist/safepath.js", import.meta.url))).href;
	const snapshotsModuleUrl = pathToFileURL(fileURLToPath(new URL("../../packages/host/dist/snapshots.js", import.meta.url))).href;
	const safepathSourcePath = fileURLToPath(new URL("../../packages/host/src/safepath.ts", import.meta.url));
	const safepathMod = (await import(safepathModuleUrl)) as {
		executeBrokeredSafeWrite: (
			broker: {
				send: (line: string, payload?: Uint8Array, timeoutMs?: number) => { ok: boolean; text?: string; error?: string };
				isDisposedOrDead: () => boolean;
			},
			params: {
				realRoot: string;
				driveRoot: string;
				winRootSegs: readonly string[];
				parentSegs: readonly string[];
				leafName: string;
				checked: string;
				tempName: string;
				data: Uint8Array;
			},
		) => {
			committed: true;
			pendingCleanupPath: string | null;
			pendingCleanup: {
				path: string;
				entryName: string;
				txName: string | null;
				markerOnly?: boolean;
				winEntryId?: string | null;
				winTxEntryId?: string | null;
				retryCleanup: () => void;
				disposeCleanupState: () => void;
			} | null;
			cleanupError: Error | null;
		};
		probeDirectoryCaseInsensitive: (dirPath: string) => boolean;
	};

	// 1. Vacated backup name reused by an independent user file is INCLUDED in subsequent checkpoints
	//    and removed from `.git/info/exclude`, while pending backup identity remains tracked for later return.
	{
		const snapWork = join(ws.root, "p19-vacated-name-work");
		const snapSess = join(ws.root, "p19-vacated-name-sess");
		const snapHome = join(ws.root, "p19-vacated-name-home");
		const outsidePark = join(ws.root, "p19-vacated-name-park");
		mkdirSync(snapWork, { recursive: true });
		mkdirSync(snapSess, { recursive: true });
		mkdirSync(snapHome, { recursive: true });
		mkdirSync(outsidePark, { recursive: true });
		writeFileSync(join(snapWork, "keep.txt"), "KEEP_V1\n", "utf8");
		const snaps = new Snapshots({ sessionDir: snapSess, workdir: snapWork, homeDir: snapHome });

		const listTree = (commit: string) =>
			execFileSync("git", [`--git-dir=${snaps.gitDir}`, "ls-tree", "-r", "--name-only", commit], {
				encoding: "utf8",
			})
				.trim()
				.split(/\r?\n/)
				.filter(Boolean)
				.sort();

		if (process.platform === "darwin") {
			const docTarget = join(snapWork, "doc");
			mkdirSync(docTarget, { recursive: true });
			writeFileSync(join(docTarget, "old"), "DISPLACED_SECRET\n", "utf8");
			execFileSync("chflags", ["uchg", join(docTarget, "old")]);
			try {
				const wr = safeWriteBytes(snapWork, docTarget, Buffer.from("DOC_REGULAR_V1\n", "utf8"));
				assert.equal(wr.committed, true);
				assert.ok(wr.pendingCleanup);
				const txName = wr.pendingCleanup.txName!;
				assert.ok(txName);
				(snaps as unknown as { recordPendingCleanup: (item: unknown) => void }).recordPendingCleanup(wr.pendingCleanup);

				// Rename displaced backup to `archive` and capture checkpoint #1 (excludes `archive`):
				const archivePath = join(snapWork, "archive");
				renameSync(wr.pendingCleanupPath!, archivePath);
				const cp1 = await snaps.checkpoint("cp1-with-displaced-archive");
				assert.ok(cp1);
				assert.deepEqual(listTree(cp1), ["doc", "keep.txt"]);

				// Park displaced `archive` outside worktree and create a brand-new user file named `archive`:
				const parkedArchive = join(outsidePark, "parked-archive");
				renameSync(archivePath, parkedArchive);
				writeFileSync(archivePath, "USER_ARCHIVE_FILE_V1\n", "utf8");
				writeFileSync(join(snapWork, "keep.txt"), "KEEP_V2\n", "utf8");

				const cp2 = await snaps.checkpoint("cp2-user-archive-reused-name");
				assert.ok(cp2);
				assert.deepEqual(
					listTree(cp2),
					["archive", "doc", "keep.txt"],
					"independent user file reusing vacated backup name `archive` must be captured in checkpoint",
				);
				const excludeText = readFileSync(join(snaps.gitDir, "info", "exclude"), "utf8");
				assert.equal(excludeText.includes("/archive\n"), false, "stale /archive rule must be removed from managed Git exclude block");
				assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), true);

				// Move displaced backup back into worktree as `returned-bak`: excluded from checkpoint #3 and drained after unlock!
				const returnedBak = join(snapWork, "returned-bak");
				renameSync(parkedArchive, returnedBak);
				writeFileSync(join(snapWork, "keep.txt"), "KEEP_V3\n", "utf8");
				const cp3 = await snaps.checkpoint("cp3-displaced-returned-under-new-name");
				assert.ok(cp3);
				assert.deepEqual(listTree(cp3), ["archive", "doc", "keep.txt"]);

				execFileSync("chflags", ["nouchg", join(returnedBak, "old")]);
				assert.equal(await snaps.drainPendingCleanups(), 1);
				assert.equal(existsSync(returnedBak), false);
				assert.equal(existsSync(join(snapWork, txName)), false);
				assert.equal(readFileSync(archivePath, "utf8"), "USER_ARCHIVE_FILE_V1\n");
				assert.equal(existsSync(join(snaps.gitDir, "pending-cleanups.json")), false);
			} finally {
				for (const d of [snapWork, outsidePark]) {
					try {
						execFileSync("chflags", ["-R", "nouchg", d]);
					} catch {}
				}
			}
		} else {
			writeFileSync(join(snapWork, "doc"), "DOC_REGULAR_V1\n", "utf8");
			const archivePath = join(snapWork, "archive");
			const txPath = join(snapWork, ".fht-tx-aabbccddeeff-vac1.json");
			mkdirSync(archivePath, { recursive: true });
			writeFileSync(join(archivePath, "old"), "DISPLACED_SECRET\n", "utf8");
			writeFileSync(txPath, '{"v":1}\n', "utf8");
			const pSt = lstatSync(snapWork, { bigint: true });
			const bSt = lstatSync(archivePath, { bigint: true });
			const txSt = lstatSync(txPath, { bigint: true });
			(snaps as unknown as { recordPendingCleanup: (item: Record<string, unknown>) => void }).recordPendingCleanup({
				path: archivePath,
				entryName: "archive",
				txName: ".fht-tx-aabbccddeeff-vac1.json",
				parentDev: String(pSt.dev),
				parentIno: String(pSt.ino),
				entryDev: String(bSt.dev),
				entryIno: String(bSt.ino),
				txEntryDev: String(txSt.dev),
				txEntryIno: String(txSt.ino),
			});
			const cp1 = await snaps.checkpoint("cp1-portable");
			assert.ok(cp1);
			assert.deepEqual(listTree(cp1), ["doc", "keep.txt"]);

			const parkedArchive = join(outsidePark, "parked-archive-portable");
			renameSync(archivePath, parkedArchive);
			writeFileSync(archivePath, "USER_ARCHIVE_FILE_V1\n", "utf8");
			writeFileSync(join(snapWork, "keep.txt"), "KEEP_V2\n", "utf8");
			const cp2 = await snaps.checkpoint("cp2-portable");
			assert.ok(cp2);
			assert.deepEqual(listTree(cp2), ["archive", "doc", "keep.txt"]);
			renameSync(parkedArchive, join(snapWork, "returned-bak"));
			assert.equal(await snaps.drainPendingCleanups(), 1);
			assert.equal(existsSync(join(snapWork, "returned-bak")), false);
			assert.equal(existsSync(txPath), false);
			assert.equal(readFileSync(archivePath, "utf8"), "USER_ARCHIVE_FILE_V1\n");
		}
	}

	// 2. Failed transaction-marker creation (e.g. expected `.fht-tx-*` reserved by a directory) unwinds the vaulted
	//    staged payload without leaking `.fht-vlt-*` or `.fht-safe-*`, and surfaces `SafeWriteAbortCleanupError` if vault removal fails.
	if (process.platform !== "win32") {
		const txColDir = join(ws.root, "p19-tx-marker-collision");
		mkdirSync(join(txColDir, "dest"), { recursive: true });
		writeFileSync(join(txColDir, "dest", "orig.txt"), "ORIGINAL_DIR_CONTENT", "utf8");
		let reservedTxDir = "";
		assert.throws(
			() =>
				safeWriteBytes(txColDir, join(txColDir, "dest"), Buffer.from("new material", "utf8"), {
					onBeforeMutate: () => {
						const stagedTmp = readdirSync(txColDir).find((n) => n.startsWith(".fht-safe-") && n.endsWith(".tmp"));
						assert.ok(stagedTmp, "expected staged temp file before promotion");
						const token = stagedTmp.slice(".fht-safe-".length, -".tmp".length);
						const ci = safepathMod.probeDirectoryCaseInsensitive(txColDir);
						const key = ci ? "dest".normalize("NFD").toUpperCase().toLowerCase().normalize("NFC") : "dest";
						const tag = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
						reservedTxDir = join(txColDir, `.fht-tx-${tag}-${token}.json`);
						mkdirSync(reservedTxDir);
						writeFileSync(join(reservedTxDir, "keep-marker-dir.txt"), "DO_NOT_DELETE", "utf8");
					},
				}),
			(err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "EEXIST"),
		);
		assert.equal(readFileSync(join(txColDir, "dest", "orig.txt"), "utf8"), "ORIGINAL_DIR_CONTENT");
		assert.equal(readFileSync(join(reservedTxDir, "keep-marker-dir.txt"), "utf8"), "DO_NOT_DELETE");
		const leftovers = readdirSync(txColDir).filter((n) => n.startsWith(".fht-vlt-") || n.startsWith(".fht-safe-") || n.startsWith(".fht-bak-"));
		assert.deepEqual(leftovers, [], `expected zero leaked vault or stage entries after marker collision, got ${leftovers.join(", ")}`);

		// Also verify `SafeWriteAbortCleanupError` handle when vaulted stage removal fails during pre-marker unwind:
		const vaultAbortProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
let blockVaultUnlinkOnce = true;
childProcess.execFileSync = (file, args, opts) => {
  if (blockVaultUnlinkOnce && file === "/usr/bin/perl" && Array.isArray(args) && args[0] === "-e" && typeof args[1] === "string" && args[1].includes("sub unwind_owned_vault_stage {")) {
    blockVaultUnlinkOnce = false;
    const patched = [...args];
    patched[1] = patched[1].replace(
      "if (!unlink($temp_name) && !$!{ENOENT})",
      "if (1) { $! = 1; } if (0)",
    ).replace(
      "unlink($temp_name);",
      "0;",
    );
    return origExecFileSync(file, patched, opts);
  }
  return origExecFileSync(file, args, opts);
};
syncBuiltinESMExports();

const { safeWriteBytes, SafeWriteAbortCleanupError, probeDirectoryCaseInsensitive } = await import(${JSON.stringify(safepathModuleUrl)});
const immVaultDir = ${JSON.stringify(join(ws.root, "p19-tx-marker-vault-abort-handle"))};
fs.mkdirSync(join(immVaultDir, "dest"), { recursive: true });
fs.writeFileSync(join(immVaultDir, "dest", "orig.txt"), "KEEP_ORIG", "utf8");

let caughtAbortErr = null;
try {
  safeWriteBytes(immVaultDir, join(immVaultDir, "dest"), Buffer.from("secret payload", "utf8"), {
    onBeforeMutate: () => {
      const stagedTmp = fs.readdirSync(immVaultDir).find((n) => n.startsWith(".fht-safe-") && n.endsWith(".tmp"));
      const token = stagedTmp.slice(".fht-safe-".length, -".tmp".length);
      const ci = probeDirectoryCaseInsensitive(immVaultDir);
      const key = ci ? "dest".normalize("NFD").toUpperCase().toLowerCase().normalize("NFC") : "dest";
      const tag = crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
      fs.mkdirSync(join(immVaultDir, ".fht-tx-" + tag + "-" + token + ".json"));
    },
  });
} catch (err) {
  assert.ok(err instanceof SafeWriteAbortCleanupError, "expected SafeWriteAbortCleanupError, got " + String(err));
  caughtAbortErr = err;
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
}

assert.ok(caughtAbortErr);
assert.equal(caughtAbortErr.cancellationError?.code, "EEXIST");
assert.ok(caughtAbortErr.pendingCleanupPath.includes(".fht-vlt-"));
assert.equal(fs.existsSync(caughtAbortErr.pendingCleanupPath), true);
caughtAbortErr.retryCleanup();
assert.equal(fs.existsSync(caughtAbortErr.pendingCleanupPath), false);
assert.equal(fs.readFileSync(join(immVaultDir, "dest", "orig.txt"), "utf8"), "KEEP_ORIG");
assert.deepEqual(
  fs.readdirSync(immVaultDir).filter((n) => n.startsWith(".fht-vlt-") || n.startsWith(".fht-safe-")),
  [],
);
`;
		const vSub = spawnSync(process.execPath, ["--input-type=module", "-e", vaultAbortProbe], { encoding: "utf8" });
		assert.equal(vSub.status, 0, `vault abort cleanup probe failed: ${vSub.stderr || vSub.stdout}`);
	}

	// 3. Fresh process starting in a directory containing ONLY dotless `ı` (`U+0131`) classifies APFS case-insensitivity
	//    accurately and enforces alias `EBUSY` locking between `file` and `FILE`.
	if (process.platform === "darwin") {
		const dotlessOnlyDir = join(ws.root, "123456");
		mkdirSync(dotlessOnlyDir, { recursive: true });
		writeFileSync(join(dotlessOnlyDir, "\u0131"), "DOTLESS_ONLY", "utf8");
		const probeScript = `
import assert from "node:assert/strict";
import { join } from "node:path";
const { safeWriteBytes, recoverInterruptedSafeWrite, probeDirectoryCaseInsensitive } = await import(${JSON.stringify(safepathModuleUrl)});
const { ignoresCase } = await import(${JSON.stringify(snapshotsModuleUrl)});
const dir = ${JSON.stringify(dotlessOnlyDir)};
assert.equal(probeDirectoryCaseInsensitive(dir), true);
assert.equal(ignoresCase(dir), true);
let sawBusy = false;
safeWriteBytes(dir, join(dir, "file"), Buffer.from("CASE_ALIAS_PAYLOAD", "utf8"), {
  onBeforeMutate: () => {
    assert.throws(
      () => recoverInterruptedSafeWrite(dir, join(dir, "FILE")),
      (err) => Boolean(err && typeof err === "object" && err.code === "EBUSY"),
    );
    sawBusy = true;
  },
});
assert.equal(sawBusy, true);
`;
		const sub = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], { encoding: "utf8" });
		assert.equal(sub.status, 0, `fresh dotless-i subprocess failed: ${sub.stderr || sub.stdout}`);
	}

	// 4. Separate hard-linked directory entries (`link-a` and `link-b`, `nlink == 2`) are NOT treated as aliases,
	//    while a case-variant spelling (`LINK-A`) of a multiply-linked entry STILL locks as an alias on case-insensitive volumes.
	if (process.platform !== "win32") {
		const hlDir = join(ws.root, "p19-hardlink-equivalence");
		const hlExtDir = join(ws.root, "p19-hardlink-ext");
		mkdirSync(hlDir, { recursive: true });
		mkdirSync(hlExtDir, { recursive: true });
		const linkA = join(hlDir, "link-a");
		const linkB = join(hlDir, "link-b");
		writeFileSync(linkA, "initial", "utf8");
		linkSync(linkA, linkB);

		let linkBRecoveryDuringWrite = "";
		let upperLinkBMismatchDuringWrite = "";
		safeWriteBytes(hlDir, linkA, Buffer.from("new", "utf8"), {
			onBeforeMutate: () => {
				linkBRecoveryDuringWrite = recoverInterruptedSafeWrite(hlDir, linkB);
				upperLinkBMismatchDuringWrite = recoverInterruptedSafeWrite(hlDir, join(hlDir, "LINK-B"));
			},
		});
		assert.equal(linkBRecoveryDuringWrite, "intact", "independent hard link `link-b` must not return EBUSY during write to `link-a`");
		if (safepathMod.probeDirectoryCaseInsensitive(hlDir)) {
			assert.equal(upperLinkBMismatchDuringWrite, "intact");
		}
		assert.equal(readFileSync(linkA, "utf8"), "new");
		assert.equal(readFileSync(linkB, "utf8"), "initial");

		// Multiply-linked `link-a` (linked to `../p19-hardlink-ext/ext-a` AND sibling `link-c`) still returns EBUSY for its own uppercase alias `LINK-A`!
		if (safepathMod.probeDirectoryCaseInsensitive(hlDir)) {
			linkSync(linkA, join(hlExtDir, "ext-a"));
			linkSync(linkA, join(hlDir, "link-c"));
			let sawOwnAliasBusy = false;
			safeWriteBytes(hlDir, linkA, Buffer.from("newer", "utf8"), {
				onBeforeMutate: () => {
					assert.throws(
						() => recoverInterruptedSafeWrite(hlDir, join(hlDir, "LINK-A")),
						(err: unknown) => Boolean(err && typeof err === "object" && (err as { code?: string }).code === "EBUSY"),
					);
					assert.equal(recoverInterruptedSafeWrite(hlDir, join(hlDir, "link-c")), "intact");
					sawOwnAliasBusy = true;
				},
			});
			assert.equal(sawOwnAliasBusy, true);
		}
	}

	// 5. Marker-only retry uses a dedicated regular-file operation (`CLEANUP_MARKER` / `DeleteMarkerRegularVerified` on Windows
	//    and regular-file-only marker unlink on POSIX), preserving any unrelated replacement directory and its contents.
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.match(safepathSrc, /private static void DeleteMarkerRegularVerified\(/);
		assert.match(safepathSrc, /else if \(op == \\"CLEANUP_MARKER\\" && cols\.Length == 7\)/);
		assert.match(safepathSrc, /if \(code == 0xC00000BAu\)/);

		const markerDir = join(ws.root, "p19-marker-replacement-dir");
		const markerSess = join(ws.root, "p19-marker-replacement-sess");
		const markerHome = join(ws.root, "p19-marker-replacement-home");
		mkdirSync(markerDir, { recursive: true });
		mkdirSync(markerSess, { recursive: true });
		mkdirSync(markerHome, { recursive: true });

		const markerPath = join(markerDir, ".fht-tx-444444444444-mrk1.json");
		writeFileSync(markerPath, '{"v":1}\n', "utf8");
		const pSt = lstatSync(markerDir, { bigint: true });
		const mSt = lstatSync(markerPath, { bigint: true });

		// Replace the marker file with a non-empty directory at the same name:
		unlinkSync(markerPath);
		mkdirSync(markerPath, { recursive: true });
		writeFileSync(join(markerPath, "precious.txt"), "NEVER_RECURSIVELY_DELETE_ME", "utf8");

		assert.throws(
			() =>
				retrySafeWriteCleanup(markerDir, {
					path: markerPath,
					entryName: ".fht-tx-444444444444-mrk1.json",
					txName: null,
					markerOnly: true,
					parentDev: String(pSt.dev),
					parentIno: String(pSt.ino),
					entryDev: String(mSt.dev),
					entryIno: String(mSt.ino),
					txEntryDev: String(mSt.dev),
					txEntryIno: String(mSt.ino),
				} as Parameters<typeof retrySafeWriteCleanup>[1]),
			(err: unknown) =>
				Boolean(
					err &&
						typeof err === "object" &&
						(err as { code?: string }).code === "ENOENT" &&
						(err as { cleanupOutcome?: string }).cleanupOutcome === "entry_replaced",
				),
		);
		assert.equal(readFileSync(join(markerPath, "precious.txt"), "utf8"), "NEVER_RECURSIVELY_DELETE_ME");

		// Even without a recorded marker inode (`entryDev: null`), `markerOnly: true` still refuses to delete a directory:
		const snaps = new Snapshots({ sessionDir: markerSess, workdir: markerDir, homeDir: markerHome });
		(snaps as unknown as { recordPendingCleanup: (item: Record<string, unknown>) => void }).recordPendingCleanup({
			path: markerPath,
			entryName: ".fht-tx-444444444444-mrk1.json",
			txName: null,
			markerOnly: true,
			parentDev: String(pSt.dev),
			parentIno: String(pSt.ino),
			entryDev: null,
			entryIno: null,
		});
		assert.equal(await snaps.drainPendingCleanups(), 1, "marker-only record replaced by a directory must retire without deleting the directory");
		assert.equal(readFileSync(join(markerPath, "precious.txt"), "utf8"), "NEVER_RECURSIVELY_DELETE_ME");
	}

	// 7. Out-of-window `cache_keepalive` followed by >2 MiB of trailing journal records is recovered once on `loadState()`.
	{
		const sOutWindow = join(ws.home, "sessions", "p19-out-of-window-keepalive");
		mkdirSync(join(sOutWindow, ".state"), { recursive: true });
		mkdirSync(join(sOutWindow, "log"), { recursive: true });
		writeFileSync(
			join(sOutWindow, "config.json"),
			JSON.stringify({
				...DEFAULT_CONFIG,
				provider: "anthropic",
				model: "claude-opus-5-5",
				auth: "none",
				workdir: ws.workdir,
			}),
			"utf8",
		);
		writeFileSync(join(sOutWindow, "prompt.md"), "Prompt", "utf8");
		const rawTranscript = Buffer.from(`${JSON.stringify({ items: [{ role: "user", content: "hi" }] }, null, 1)}\n`, "utf8");
		const transcriptSha = createHash("sha256").update(rawTranscript).digest("hex");
		writeFileSync(join(sOutWindow, "transcript.json"), rawTranscript);
		writeFileSync(
			join(sOutWindow, ".state", "meta.json"),
			JSON.stringify({
				turn: 1,
				t0: 100,
				status: "idle",
				transcript_sha: transcriptSha,
				model_calls: 1,
				input_tokens: 1000,
				cached_tokens: 0,
				cache_write_tokens: 4000,
				output_tokens: 100,
				reasoning_tokens: 0,
				cost_usd: 1.0,
				cost_known: true,
				last_context_tokens: 5000,
				model_latency_s: 1.0,
				tool_calls: 0,
				bash_calls: 0,
			}),
			"utf8",
		);
		const keepaliveLine = JSON.stringify({
			ts: Date.now() / 1000,
			turn: 1,
			kind: "cache_keepalive",
			ok: true,
			seq: 1,
			hit: true,
			input_tokens: 0,
			cached_tokens: 10_000,
			cache_write_tokens: 0,
			output_tokens: 0,
			reasoning_tokens: 0,
			cost_usd: 0.002,
			raw_cost_usd: 0.002,
			cost_known: true,
		});
		const trailingNoteLine = JSON.stringify({
			ts: Date.now() / 1000,
			turn: 1,
			kind: "note",
			msg: "x".repeat(2_200_000),
		});
		writeFileSync(join(sOutWindow, "log", "journal.jsonl"), `${keepaliveLine}\n${trailingNoteLine}\n`, "utf8");

		const a1 = new Agent({ sessionDir: sOutWindow, homeDir: ws.home, logToStderr: false });
		assert.equal(a1.loadState(), true);
		assert.equal(a1.meta.cache_keepalives, 1);
		assert.equal(a1.meta.cache_keepalive_cost_usd, 0.002);
		assert.equal(a1.meta.cost_usd, 1.002);

		// Repeated `loadState()` applies `seq: 1` strictly once:
		const a2 = new Agent({ sessionDir: sOutWindow, homeDir: ws.home, logToStderr: false });
		assert.equal(a2.loadState(), true);
		assert.equal(a2.meta.cache_keepalives, 1);
		assert.equal(a2.meta.cache_keepalive_cost_usd, 0.002);
		assert.equal(a2.meta.cost_usd, 1.002);
	}

	// 8 & 9. Architecture-derived Linux rename syscall selection (no `process.platform !== "linux"` gate),
	//        explicit writer-boundary documentation, hard-link (`st_nlink == 1`) stage rejection, and live concurrent parent mutation.
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.doesNotMatch(
			safepathSrc,
			/function linuxRenameat2SyscallNumber\(\)[^{]*\{\s*if \(process\.platform !== "linux"\)/,
			"linuxRenameat2SyscallNumber must not consult shadowed process.platform",
		);
		assert.match(safepathSrc, /Supported concurrent-writer boundary:/);

		if (process.platform !== "win32") {
			// 9a. Pre-vault hard-link injection (`st_nlink == 2` on `.fht-safe-*.tmp`) is rejected with `STAGE_REPLACED`,
			//     leaves the destination untouched, and removes the vaulted link + vault directory.
			const hlStageDir = join(ws.root, "p19-stage-hardlink-reject");
			mkdirSync(hlStageDir, { recursive: true });
			const targetFile = join(hlStageDir, "protected.txt");
			writeFileSync(targetFile, "ORIGINAL_PROTECTED", "utf8");
			const extHardLink = join(ws.root, "p19-captured-stage-hardlink");
			assert.throws(
				() =>
					safeWriteBytes(hlStageDir, targetFile, Buffer.from("NEW_STAGE", "utf8"), {
						onBeforeMutate: () => {
							const stagedName = readdirSync(hlStageDir).find((n) => n.startsWith(".fht-safe-") && n.endsWith(".tmp"))!;
							linkSync(join(hlStageDir, stagedName), extHardLink);
						},
					}),
				/Staged temporary file changed or disappeared before promotion/,
			);
			assert.equal(readFileSync(targetFile, "utf8"), "ORIGINAL_PROTECTED");
			assert.deepEqual(
				readdirSync(hlStageDir).filter((n) => n.startsWith(".fht-vlt-") || n.startsWith(".fht-safe-")),
				[],
			);

			// 9b. Live concurrent subprocess mutating the shared parent directory (racing to tamper with `.fht-safe-*.tmp`
			//     and concurrently writing sibling entries via `safeWriteBytes`) never installs unverified bytes or leaks vaults.
			const liveConcDir = join(ws.root, "p19-live-concurrent-parent");
			mkdirSync(liveConcDir, { recursive: true });
			const mutatorScript = `
import fs from "node:fs";
import { join } from "node:path";
const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(liveConcDir)};
const stopFile = join(dir, ".stop-mutator");
let i = 0;
while (!fs.existsSync(stopFile)) {
  i += 1;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".fht-safe-") && name.endsWith(".tmp")) {
        const p = join(dir, name);
        try {
          fs.unlinkSync(p);
          fs.writeFileSync(p, "TAMPERED_BY_CONCURRENT_PROCESS", "utf8");
        } catch {}
      }
    }
    safeWriteBytes(dir, join(dir, "sibling-" + (i % 4) + ".txt"), Buffer.from("SIBLING_" + i, "utf8"));
  } catch {}
}
`;
			const mutator = spawn(process.execPath, ["--input-type=module", "-e", mutatorScript], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			let committedCount = 0;
			let rejectedStageCount = 0;
			try {
				for (let iter = 0; iter < 24; iter += 1) {
					const target = join(liveConcDir, "main-target");
					if (iter % 3 === 0) {
						rmSync(target, { recursive: true, force: true });
						mkdirSync(target, { recursive: true });
						writeFileSync(join(target, "inner.txt"), `DIR_${iter}`, "utf8");
					}
					const expected = `VERIFIED_PAYLOAD_${iter}`;
					try {
						safeWriteBytes(liveConcDir, target, Buffer.from(expected, "utf8"));
						committedCount += 1;
						const actual = readFileSync(target, "utf8");
						assert.notEqual(actual, "TAMPERED_BY_CONCURRENT_PROCESS", "tampered stage bytes must never be promoted");
						assert.equal(actual, expected);
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						assert.match(msg, /Staged temporary file changed or disappeared before promotion/);
						rejectedStageCount += 1;
					}
				}
			} finally {
				writeFileSync(join(liveConcDir, ".stop-mutator"), "1", "utf8");
				await once(mutator, "exit");
			}
			assert.ok(committedCount + rejectedStageCount === 24);
			assert.deepEqual(
				readdirSync(liveConcDir).filter((n) => n.startsWith(".fht-vlt-")),
				[],
				"no orphan vault directories may remain after concurrent parent-directory activity",
			);
		}
	}
});

test("Pass-20 regressions: no-callback reconciliation, reconciled marker IDs, renamed marker exclusion/drain, write-only modes, hard-link case probes, post-marker abort handle, pinned staging fds, Windows exclusive stage handle, and damaged blob repair", async (t) => {
	const ws = makeWorkspace("fht-wave-p20-");
	t.after(ws.clean);

	const safepathModuleUrl = new URL("../../packages/host/dist/safepath.js", import.meta.url).href;
	const snapshotsModuleUrl = new URL("../../packages/host/dist/snapshots.js", import.meta.url).href;
	const safepathSourcePath = fileURLToPath(new URL("../../packages/host/src/safepath.ts", import.meta.url));

	// 1 & 2. Lost promotion acknowledgment (`ETIMEDOUT` after helper completion) on the no-callback path reconciles
	//        the committed directory replacement, cleans unobstructed artifacts, and preserves verified `(txEntryDev, txEntryIno)`
	//        on `pendingCleanup` when backup cleanup is obstructed.
	if (process.platform === "darwin") {
		const reconDir = join(ws.root, "p20-nocb-reconcile");
		mkdirSync(reconDir, { recursive: true });
		const reconProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
let timeoutNextFromSlash = false;
childProcess.execFileSync = (file, args, opts) => {
  const out = origExecFileSync(file, args, opts);
  if (
    timeoutNextFromSlash &&
    file === "/usr/bin/perl" &&
    Array.isArray(args) &&
    args[0] === "-e" &&
    typeof args[1] === "string" &&
    args[1].includes("walk_from_slash(") &&
    args[1].includes("promote_only(")
  ) {
    timeoutNextFromSlash = false;
    throw Object.assign(new Error("ETIMEDOUT: simulated acknowledgment loss after promotion"), { code: "ETIMEDOUT" });
  }
  return out;
};
syncBuiltinESMExports();

const { safeWriteBytes, retrySafeWriteCleanup } = await import(${JSON.stringify(safepathModuleUrl)});
const baseDir = ${JSON.stringify(reconDir)};

try {
  // 1a. Unobstructed no-callback directory replacement reconciles and cleans both backup and marker:
  const cleanTarget = join(baseDir, "clean-dir");
  fs.mkdirSync(cleanTarget, { recursive: true });
  fs.writeFileSync(join(cleanTarget, "old.txt"), "OLD_DIR_V1", "utf8");
  timeoutNextFromSlash = true;
  const cleanRes = safeWriteBytes(baseDir, cleanTarget, Buffer.from("NEW_FILE_NO_CB", "utf8"));
  assert.equal(cleanRes.committed, true);
  assert.equal(cleanRes.pendingCleanupPath, null);
  assert.equal(cleanRes.pendingCleanup, null);
  assert.equal(cleanRes.cleanupError, null);
  assert.equal(fs.readFileSync(cleanTarget, "utf8"), "NEW_FILE_NO_CB");
  assert.deepEqual(
    fs.readdirSync(baseDir).filter((n) => n.startsWith(".fht-bak-") || n.startsWith(".fht-tx-")),
    [],
  );

  // 1b & 2. Obstructed no-callback directory replacement reconciles and populates verified txEntryDev/txEntryIno:
  const obsTarget = join(baseDir, "obs-dir");
  fs.mkdirSync(obsTarget, { recursive: true });
  const lockedOld = join(obsTarget, "locked.txt");
  fs.writeFileSync(lockedOld, "LOCKED_OLD_DIR", "utf8");
  origExecFileSync("chflags", ["uchg", lockedOld]);
  timeoutNextFromSlash = true;
  const obsRes = safeWriteBytes(baseDir, obsTarget, Buffer.from("NEW_FILE_OBS_NO_CB", "utf8"));
  assert.equal(obsRes.committed, true);
  assert.equal(fs.readFileSync(obsTarget, "utf8"), "NEW_FILE_OBS_NO_CB");
  assert.ok(obsRes.pendingCleanup);
  assert.ok(obsRes.pendingCleanup.txName);
  const txPath = join(baseDir, obsRes.pendingCleanup.txName);
  const txSt = fs.lstatSync(txPath, { bigint: true });
  assert.equal(obsRes.pendingCleanup.txEntryDev, String(txSt.dev));
  assert.equal(obsRes.pendingCleanup.txEntryIno, String(txSt.ino));

  // Replacing the marker name with an unrelated regular file must NOT delete the replacement file on retryCleanup:
  const parkedTx = join(baseDir, "parked-orig-tx.json");
  fs.renameSync(txPath, parkedTx);
  fs.writeFileSync(txPath, "UNRELATED_USER_FILE_AT_TX_NAME", "utf8");
  origExecFileSync("chflags", ["nouchg", join(obsRes.pendingCleanupPath, "locked.txt")]);
  retrySafeWriteCleanup(baseDir, obsRes.pendingCleanup);
  assert.equal(fs.existsSync(obsRes.pendingCleanupPath), false);
  assert.equal(fs.readFileSync(txPath, "utf8"), "UNRELATED_USER_FILE_AT_TX_NAME");
  fs.unlinkSync(parkedTx);
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
  try {
    origExecFileSync("chflags", ["-R", "nouchg", baseDir]);
  } catch {}
}
`;
		const reconRun = spawnSync(process.execPath, ["--input-type=module", "-e", reconProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(reconRun.status, 0, `Pass-20 reconciliation probe failed: ${reconRun.stderr || reconRun.stdout}`);
	}

	// 3. Independent transaction-marker rename (`metadata`) while backup remains in place:
	//    - `checkpoint()` excludes `metadata` by its recorded `(txEntryDev, txEntryIno)` identity;
	//    - clearing the backup obstruction and calling `drainPendingCleanups()` deletes BOTH the backup and `metadata`;
	//    - if the marker's original identity is parked outside the worktree when draining, the backup is deleted while
	//      `drainPendingCleanups()` returns 0 and retains the unresolved marker identity until it can be retired.
	{
		const snapWorkA = join(ws.root, "p20-renamed-tx-direct");
		const snapSessA = join(ws.root, "p20-renamed-tx-sess-a");
		const snapHomeA = join(ws.root, "p20-renamed-tx-home-a");
		mkdirSync(snapWorkA, { recursive: true });
		mkdirSync(snapSessA, { recursive: true });
		mkdirSync(snapHomeA, { recursive: true });
		writeFileSync(join(snapWorkA, "keep"), "KEEP_V1\n", "utf8");
		const snapsA = new Snapshots({ sessionDir: snapSessA, workdir: snapWorkA, homeDir: snapHomeA });

		const listTree = (gitDir: string, commit: string) =>
			execFileSync("git", [`--git-dir=${gitDir}`, "ls-tree", "-r", "--name-only", commit], {
				encoding: "utf8",
			})
				.trim()
				.split(/\r?\n/)
				.filter(Boolean)
				.sort();

		if (process.platform === "darwin") {
			const docTarget = join(snapWorkA, "doc");
			mkdirSync(docTarget, { recursive: true });
			writeFileSync(join(docTarget, "old"), "SECRET_DISPLACED_OLD\n", "utf8");
			execFileSync("chflags", ["uchg", join(docTarget, "old")]);
			try {
				const wr = safeWriteBytes(snapWorkA, docTarget, Buffer.from("DOC_NEW\n", "utf8"));
				assert.equal(wr.committed, true);
				assert.ok(wr.pendingCleanup);
				assert.ok(wr.pendingCleanup.txName);
				(snapsA as unknown as { recordPendingCleanup: (item: unknown) => void }).recordPendingCleanup(wr.pendingCleanup);

				// Rename ONLY the transaction marker to `metadata`, leaving obstructed backup at its original path:
				const origTxPath = join(snapWorkA, wr.pendingCleanup.txName);
				const renamedMetaPath = join(snapWorkA, "metadata");
				renameSync(origTxPath, renamedMetaPath);

				const cp = await snapsA.checkpoint("cp-with-renamed-marker");
				assert.ok(cp);
				assert.deepEqual(listTree(snapsA.gitDir, cp), ["doc", "keep"], "renamed transaction marker `metadata` must not enter checkpoint");

				execFileSync("chflags", ["nouchg", join(wr.pendingCleanupPath!, "old")]);
				assert.equal(await snapsA.drainPendingCleanups(), 1);
				assert.equal(existsSync(wr.pendingCleanupPath!), false, "backup must be removed");
				assert.equal(existsSync(renamedMetaPath), false, "renamed marker `metadata` must be removed on drain");
				assert.equal(existsSync(join(snapsA.gitDir, "pending-cleanups.json")), false);
			} finally {
				try {
					execFileSync("chflags", ["-R", "nouchg", snapWorkA]);
				} catch {}
			}
		} else {
			writeFileSync(join(snapWorkA, "doc"), "DOC_NEW\n", "utf8");
			const bakPath = join(snapWorkA, ".fht-bak-112233445566-rtx1.tmp");
			const txPath = join(snapWorkA, ".fht-tx-112233445566-rtx1.json");
			mkdirSync(join(bakPath, "locked-sub"), { recursive: true });
			writeFileSync(join(bakPath, "locked-sub", "old"), "SECRET_DISPLACED_OLD\n", "utf8");
			writeFileSync(txPath, '{"v":1}\n', "utf8");
			const pSt = lstatSync(snapWorkA, { bigint: true });
			const bSt = lstatSync(bakPath, { bigint: true });
			const txSt = lstatSync(txPath, { bigint: true });
			(snapsA as unknown as { recordPendingCleanup: (item: Record<string, unknown>) => void }).recordPendingCleanup({
				path: bakPath,
				entryName: ".fht-bak-112233445566-rtx1.tmp",
				txName: ".fht-tx-112233445566-rtx1.json",
				parentDev: String(pSt.dev),
				parentIno: String(pSt.ino),
				entryDev: String(bSt.dev),
				entryIno: String(bSt.ino),
				txEntryDev: String(txSt.dev),
				txEntryIno: String(txSt.ino),
			});
			// Rename ONLY the marker to `metadata`; check stage exclusion before drain:
			const renamedMetaPath = join(snapWorkA, "metadata");
			renameSync(txPath, renamedMetaPath);
			const refreshed = (
				snapsA as unknown as {
					verifyAndRefreshPendingCleanupPathsBeforeStage: () => { allExcludedRelPaths: readonly string[] };
				}
			).verifyAndRefreshPendingCleanupPathsBeforeStage();
			assert.ok(refreshed.allExcludedRelPaths.includes("metadata"), "renamed marker `metadata` must be excluded before staging");
			assert.equal(await snapsA.drainPendingCleanups(), 1);
			assert.equal(existsSync(bakPath), false);
			assert.equal(existsSync(renamedMetaPath), false);
			assert.equal(existsSync(join(snapsA.gitDir, "pending-cleanups.json")), false);
		}

		// Subcase 3b: Marker identity parked outside worktree during drain retains unresolved marker-only record until retired:
		const snapWorkB = join(ws.root, "p20-parked-tx-work");
		const snapSessB = join(ws.root, "p20-parked-tx-sess");
		const snapHomeB = join(ws.root, "p20-parked-tx-home");
		const outsideParkB = join(ws.root, "p20-parked-tx-outside");
		mkdirSync(join(snapWorkB, "sub"), { recursive: true });
		mkdirSync(snapSessB, { recursive: true });
		mkdirSync(snapHomeB, { recursive: true });
		mkdirSync(outsideParkB, { recursive: true });
		writeFileSync(join(snapWorkB, "keep"), "KEEP_B\n", "utf8");
		writeFileSync(join(snapWorkB, "doc"), "DOC_B\n", "utf8");
		const bakB = join(snapWorkB, ".fht-bak-998877665544-ptx1.tmp");
		const txB = join(snapWorkB, ".fht-tx-998877665544-ptx1.json");
		mkdirSync(bakB, { recursive: true });
		writeFileSync(join(bakB, "old"), "OLD_B\n", "utf8");
		writeFileSync(txB, '{"v":1}\n', "utf8");
		const pStB = lstatSync(snapWorkB, { bigint: true });
		const bStB = lstatSync(bakB, { bigint: true });
		const txStB = lstatSync(txB, { bigint: true });
		const snapsB = new Snapshots({ sessionDir: snapSessB, workdir: snapWorkB, homeDir: snapHomeB });
		(snapsB as unknown as { recordPendingCleanup: (item: Record<string, unknown>) => void }).recordPendingCleanup({
			path: bakB,
			entryName: ".fht-bak-998877665544-ptx1.tmp",
			txName: ".fht-tx-998877665544-ptx1.json",
			parentDev: String(pStB.dev),
			parentIno: String(pStB.ino),
			entryDev: String(bStB.dev),
			entryIno: String(bStB.ino),
			txEntryDev: String(txStB.dev),
			txEntryIno: String(txStB.ino),
		});

		const parkedTxB = join(outsideParkB, "parked-marker.json");
		renameSync(txB, parkedTxB);
		assert.equal(await snapsB.drainPendingCleanups(), 0, "unaccounted owned marker identity must not count as fully drained");
		assert.equal(existsSync(bakB), false, "backup itself is removed");
		assert.equal(existsSync(join(snapsB.gitDir, "pending-cleanups.json")), true, "unresolved marker record must be retained");

		// Returning the parked marker into a subdirectory under a new name excludes it from checkpoint and retires it on next drain:
		const returnedTxB = join(snapWorkB, "sub", "returned-metadata");
		renameSync(parkedTxB, returnedTxB);
		const refreshedB = (
			snapsB as unknown as {
				verifyAndRefreshPendingCleanupPathsBeforeStage: () => { allExcludedRelPaths: readonly string[] };
			}
		).verifyAndRefreshPendingCleanupPathsBeforeStage();
		assert.ok(refreshedB.allExcludedRelPaths.includes("sub/returned-metadata"));
		assert.equal(await snapsB.drainPendingCleanups(), 1);
		assert.equal(existsSync(returnedTxB), false);
		assert.equal(existsSync(join(snapsB.gitDir, "pending-cleanups.json")), false);
	}

	// 4. Write-only (`0o200`) and zero-permission (`0o000`) output modes succeed both with and without `onBeforeMutate`,
	//    and overwriting an existing `0o200` / `0o000` regular file with `mode` omitted preserves the exact mode.
	if (process.platform !== "win32") {
		const modeDir = join(ws.root, "p20-write-only-modes");
		mkdirSync(modeDir, { recursive: true });
		try {
			for (const targetMode of [0o200, 0o000]) {
				for (const withCb of [false, true]) {
					const label = `${targetMode.toString(8)}-${withCb ? "cb" : "nocb"}`;
					const dest = join(modeDir, `file-${label}.bin`);
					const expected = `PAYLOAD_${label}`;
					let cbRan = false;
					const res = safeWriteBytes(
						modeDir,
						dest,
						Buffer.from(expected, "utf8"),
						withCb
							? {
									mode: targetMode,
									onBeforeMutate: () => {
										cbRan = true;
									},
								}
							: { mode: targetMode },
					);
					assert.equal(res.committed, true);
					if (withCb) assert.equal(cbRan, true);
					assert.equal(lstatSync(dest).mode & 0o777, targetMode, `expected mode 0o${targetMode.toString(8)} for ${label}`);

					// Also overwrite the existing 0o200/0o000 file without passing `mode`, proving inherited non-readable mode succeeds:
					const updated = `UPDATED_${label}`;
					const resInherit = safeWriteBytes(
						modeDir,
						dest,
						Buffer.from(updated, "utf8"),
						withCb ? { onBeforeMutate: () => {} } : undefined,
					);
					assert.equal(resInherit.committed, true);
					assert.equal(lstatSync(dest).mode & 0o777, targetMode, `inherited mode 0o${targetMode.toString(8)} must be preserved`);
					chmodSync(dest, 0o600);
					assert.equal(readFileSync(dest, "utf8"), updated);
				}
			}
		} finally {
			for (const entry of readdirSync(modeDir)) {
				try {
					chmodSync(join(modeDir, entry), 0o600);
				} catch {}
			}
		}
	}

	// 5. Hard-linked ASCII case variants (`a` and `A` sharing an inode with `nlink === 2`) do not misclassify a
	//    case-sensitive directory as case-insensitive in either `probeDirectoryCaseInsensitive` or `ignoresCase`.
	{
		const safepathMod = (await import(safepathModuleUrl)) as {
			probeDirectoryCaseInsensitive: (dirPath: string) => boolean;
		};
		const snapshotsMod = (await import(snapshotsModuleUrl)) as {
			ignoresCase: (folder: string) => boolean;
		};

		const hlCaseDir = join(ws.root, "p20-hardlink-case-probe");
		mkdirSync(hlCaseDir, { recursive: true });
		writeFileSync(join(hlCaseDir, "a"), "HL_CASE\n", "utf8");
		const nativeCaseInsensitive = existsSync(join(hlCaseDir, "A"));
		if (!nativeCaseInsensitive) {
			linkSync(join(hlCaseDir, "a"), join(hlCaseDir, "A"));
			assert.equal(lstatSync(join(hlCaseDir, "a")).nlink, 2);
		} else {
			linkSync(join(hlCaseDir, "a"), join(hlCaseDir, "b"));
			assert.equal(lstatSync(join(hlCaseDir, "a")).nlink, 2);
		}
		writeFileSync(join(hlCaseDir, "second"), "CHECK\n", "utf8");
		const actualIgnoreCase = existsSync(join(hlCaseDir, "SECOND"));
		unlinkSync(join(hlCaseDir, "second"));
		assert.equal(safepathMod.probeDirectoryCaseInsensitive(hlCaseDir), actualIgnoreCase);
		assert.equal(snapshotsMod.ignoresCase(hlCaseDir), actualIgnoreCase);

		// Portable deterministic simulation of a case-sensitive Linux mount containing ONLY hard-linked `a` and `A` (`nlink = 2n`):
		const simCaseProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

const origPlatformDesc = Object.getOwnPropertyDescriptor(process, "platform");
Object.defineProperty(process, "platform", { value: "linux", configurable: true });

const simDir = ${JSON.stringify(join(ws.root, "p20-sim-linux-hl-dir"))};
fs.mkdirSync(simDir, { recursive: true });

const origReaddirSync = fs.readdirSync;
const origLstatSync = fs.lstatSync;
const origStatSync = fs.statSync;
const origOpenSync = fs.openSync;
const origFstatSync = fs.fstatSync;
const origCloseSync = fs.closeSync;
const origMkdirSync = fs.mkdirSync;
const origUnlinkSync = fs.unlinkSync;
const origRmdirSync = fs.rmdirSync;

let createdProbeLower = null;
fs.readdirSync = (p, opts) => {
  if (p === simDir) return ["a", "A"];
  return origReaddirSync(p, opts);
};
const makeFakeStat = (dev, ino, nlink, isDir) => ({
  dev: BigInt(dev),
  ino: BigInt(ino),
  nlink: BigInt(nlink),
  isDirectory: () => isDir,
  isSymbolicLink: () => false,
  isFile: () => !isDir,
});
fs.statSync = (p, opts) => {
  if (p === simDir) return makeFakeStat(777, 1000, 2, true);
  return origStatSync(p, opts);
};
fs.lstatSync = (p, opts) => {
  if (p === simDir) return makeFakeStat(777, 1000, 2, true);
  if (p === join(simDir, "a") || p === join(simDir, "A")) {
    return makeFakeStat(777, 2000, 2, false);
  }
  if (typeof p === "string" && p.startsWith(simDir + "/") && basename(dirname(p)).startsWith(".fht-cip-")) {
    if (basename(p) === "a" && createdProbeLower === p) return makeFakeStat(777, 3000, 1, false);
    if (basename(p) === "A") {
      if (opts && opts.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
  }
  return origLstatSync(p, opts);
};
fs.mkdirSync = (p, opts) => {
  if (typeof p === "string" && p.startsWith(simDir + "/.fht-cip-")) return undefined;
  return origMkdirSync(p, opts);
};
fs.openSync = (p, flags, mode) => {
  if (typeof p === "string" && p.startsWith(simDir + "/.fht-cip-") && basename(p) === "a") {
    createdProbeLower = p;
    return 999991;
  }
  return origOpenSync(p, flags, mode);
};
fs.fstatSync = (fd, opts) => {
  if (fd === 999991) return makeFakeStat(777, 3000, 1, false);
  return origFstatSync(fd, opts);
};
fs.closeSync = (fd) => {
  if (fd === 999991) return;
  return origCloseSync(fd);
};
fs.unlinkSync = (p) => {
  if (p === createdProbeLower) { createdProbeLower = null; return; }
  return origUnlinkSync(p);
};
fs.rmdirSync = (p) => {
  if (typeof p === "string" && p.startsWith(simDir + "/.fht-cip-")) return;
  return origRmdirSync(p);
};
syncBuiltinESMExports();

try {
  const { probeDirectoryCaseInsensitive } = await import(${JSON.stringify(safepathModuleUrl)});
  const { ignoresCase } = await import(${JSON.stringify(snapshotsModuleUrl)});
  assert.equal(probeDirectoryCaseInsensitive(simDir), false, "probeDirectoryCaseInsensitive must not treat hard-linked a/A (nlink=2) as case-insensitive");
  assert.equal(ignoresCase(simDir), false, "ignoresCase must not treat hard-linked a/A (nlink=2) as case-insensitive");
} finally {
  if (origPlatformDesc) Object.defineProperty(process, "platform", origPlatformDesc);
}
`;
		const simRun = spawnSync(process.execPath, ["--input-type=module", "-e", simCaseProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(simRun.status, 0, `Simulated hard-link case probe failed: ${simRun.stderr || simRun.stdout}`);
	}

	// 6. Post-marker promotion failure combined with failed `unlink($tx_name)` in `unwind_owned_vault_stage`
	//    returns `SafeWriteAbortCleanupError` carrying `markerOnly: true` and the verified marker `(dev, ino)` until retried.
	if (process.platform !== "win32") {
		const postMarkerDir = join(ws.root, "p20-post-marker-abort");
		mkdirSync(join(postMarkerDir, "dest"), { recursive: true });
		writeFileSync(join(postMarkerDir, "dest", "orig.txt"), "KEEP_ORIGINAL_DIR", "utf8");
		const postMarkerProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
let injectOnce = true;
childProcess.execFileSync = (file, args, opts) => {
  if (
    injectOnce &&
    file === "/usr/bin/perl" &&
    Array.isArray(args) &&
    args[0] === "-e" &&
    typeof args[1] === "string" &&
    args[1].includes("sub unwind_owned_vault_stage {")
  ) {
    injectOnce = false;
    const patched = [...args];
    patched[1] = patched[1]
      .replace(
        "if (renameat_swap_fd($vfd, $temp_name, $dfd, $leaf, $linux_exch_nr)) {",
        "if (0 && renameat_swap_fd($vfd, $temp_name, $dfd, $leaf, $linux_exch_nr)) {",
      )
      .replace(
        "} elsif (!($!{ENOTSUP}",
        "} elsif (0 && !($!{ENOTSUP}",
      )
      .replace(
        "if (!rename($leaf, $bak_name)) {",
        "$! = 5; if (1) {",
      )
      .replace(
        "if (!unlink($tx_name) && !$!{ENOENT})",
        "if (1) { $! = 1; } if (0)",
      )
      .replace(
        "unlink($tx_name);",
        "0;",
      );
    return origExecFileSync(file, patched, opts);
  }
  return origExecFileSync(file, args, opts);
};
syncBuiltinESMExports();

const { safeWriteBytes, SafeWriteAbortCleanupError } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(postMarkerDir)};

let caught = null;
try {
  safeWriteBytes(dir, join(dir, "dest"), Buffer.from("NEVER_COMMITTED", "utf8"));
} catch (err) {
  caught = err;
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
}

assert.ok(caught instanceof SafeWriteAbortCleanupError, "expected SafeWriteAbortCleanupError, got " + String(caught));
assert.equal(fs.readFileSync(join(dir, "dest", "orig.txt"), "utf8"), "KEEP_ORIGINAL_DIR");
assert.deepEqual(
  fs.readdirSync(dir).filter((n) => n.startsWith(".fht-vlt-") || n.startsWith(".fht-safe-") || n.startsWith(".fht-bak-")),
  [],
  "vault and staged payload must already be unwound",
);
assert.equal(caught.pendingCleanup.markerOnly, true);
assert.ok(caught.pendingCleanup.entryName.startsWith(".fht-tx-"));
const markerSt = fs.lstatSync(caught.pendingCleanupPath, { bigint: true });
assert.equal(caught.pendingCleanup.entryDev, String(markerSt.dev));
assert.equal(caught.pendingCleanup.entryIno, String(markerSt.ino));
assert.equal(caught.pendingCleanup.txEntryDev, String(markerSt.dev));
assert.equal(caught.pendingCleanup.txEntryIno, String(markerSt.ino));

caught.retryCleanup();
assert.equal(fs.existsSync(caught.pendingCleanupPath), false, "retryCleanup must delete the owned transaction marker");
`;
		const pmRun = spawnSync(process.execPath, ["--input-type=module", "-e", postMarkerProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(pmRun.status, 0, `Post-marker abort cleanup probe failed: ${pmRun.stderr || pmRun.stdout}`);
	}

	// 7. macOS/Perl callback staging keeps a live file descriptor pinned via the keeper subprocess across `onBeforeMutate`
	//    and promotion (preventing inode reuse if unlinked mid-callback) and terminates the keeper cleanly afterward.
	if (process.platform === "darwin") {
		const pinDir = join(ws.root, "p20-pinned-stage-fd");
		mkdirSync(pinDir, { recursive: true });
		const pinProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
let observedKeeperPid = 0;
let observedStagedIno = "";
childProcess.execFileSync = (file, args, opts) => {
  const out = origExecFileSync(file, args, opts);
  if (typeof out === "string" && out.startsWith("STAGED\\t")) {
    const cols = out.trim().split("\\t");
    observedStagedIno = cols[2] || "";
    observedKeeperPid = Number.parseInt(cols[4] || "0", 10);
  }
  return out;
};
syncBuiltinESMExports();

const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(pinDir)};

try {
  // 7a. Normal callback write: keeper is alive during onBeforeMutate and terminated upon completion:
  let aliveDuringCallback = false;
  const okRes = safeWriteBytes(dir, join(dir, "pinned-ok.txt"), Buffer.from("PINNED_OK", "utf8"), {
    onBeforeMutate: () => {
      assert.ok(observedKeeperPid > 0, "expected positive keeper PID from staging helper");
      process.kill(observedKeeperPid, 0);
      aliveDuringCallback = true;
    },
  });
  assert.equal(okRes.committed, true);
  assert.equal(aliveDuringCallback, true);
  assert.equal(fs.readFileSync(join(dir, "pinned-ok.txt"), "utf8"), "PINNED_OK");
  const firstKeeper = observedKeeperPid;
  let exitedAfterOk = false;
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(firstKeeper, 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    } catch {
      exitedAfterOk = true;
      break;
    }
  }
  assert.equal(exitedAfterOk, true, "keeper process must exit immediately after promotion finishes");

  // 7b. Unlinking the staged file mid-callback cannot allow any newly created file to reuse the pinned inode:
  observedKeeperPid = 0;
  observedStagedIno = "";
  const allocatedInodes = new Set();
  assert.throws(
    () =>
      safeWriteBytes(dir, join(dir, "pinned-tamper.txt"), Buffer.from("ORIGINAL_PINNED", "utf8"), {
        onBeforeMutate: () => {
          assert.ok(observedKeeperPid > 0);
          process.kill(observedKeeperPid, 0);
          const staged = fs.readdirSync(dir).find((n) => n.startsWith(".fht-safe-") && n.endsWith(".tmp"));
          assert.ok(staged);
          fs.unlinkSync(join(dir, staged));
          for (let k = 0; k < 24; k += 1) {
            const p = join(dir, "alloc-" + k + ".txt");
            fs.writeFileSync(p, "ALLOC_" + k, "utf8");
            allocatedInodes.add(String(fs.lstatSync(p, { bigint: true }).ino));
          }
        },
      }),
    /Staged temporary file changed or disappeared before promotion/,
  );
  assert.equal(allocatedInodes.has(observedStagedIno), false, "pinned staged inode cannot be reused while descriptor is open");
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
}
`;
		const pinRun = spawnSync(process.execPath, ["--input-type=module", "-e", pinProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(pinRun.status, 0, `Pinned stage descriptor probe failed: ${pinRun.stderr || pinRun.stdout}`);
	}

	// 8. Windows NT broker retains the exclusive `ShareAccess = 0u` creation handle (`HeldStageHandle = tfh`,
	//    `new SafeFileHandle(tfh, false)`) across callback and `COMMIT`, verifying `tempInfo.NumberOfLinks != 1u` before rename.
	{
		const safepathSrc = readFileSync(safepathSourcePath, "utf8");
		assert.match(safepathSrc, /FILE_STAGE_ACCESS = 0x40110180u;/);
		assert.match(safepathSrc, /using \(var sfh = new SafeFileHandle\(tfh, false\)\)/);
		assert.match(
			safepathSrc,
			/StagedWrite stagedSlot = new StagedWrite \{ ParentDh = parentDh, HeldStageHandle = tfh,/,
		);
		assert.match(
			safepathSrc,
			/private static void PromoteRelativeOnly\(IntPtr parentDh, ref IntPtr heldStageHandle,/,
		);
		assert.match(safepathSrc, /tempInfo\.NumberOfLinks != 1u/);
		assert.doesNotMatch(
			safepathSrc,
			/RawNtOpen\(parentDh, tempName, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200060u, out tempH\)/,
		);
	}

	// 9. Reattaching valid image bytes repairs a truncated or corrupted content-addressed blob in `image-blobs/`.
	{
		const imgSessDir = join(ws.home, "sessions", "p20-image-blob-repair");
		mkdirSync(imgSessDir, { recursive: true });
		const ref = storeImageSnapshot(imgSessDir, VALID_PNG);
		assert.ok(ref.startsWith(IMAGE_SNAPSHOT_PREFIX));
		const digest = ref.slice(IMAGE_SNAPSHOT_PREFIX.length);
		const blobPath = join(imgSessDir, IMAGE_SNAPSHOT_DIRECTORY, digest);

		// 9a. Truncated existing blob is detected by reader and atomically repaired by `storeImageSnapshot`:
		writeFileSync(blobPath, Buffer.from("bad", "utf8"));
		assert.throws(() => readImageSnapshotBytes(imgSessDir, ref), /image snapshot has changed\./);
		const repairedRef1 = storeImageSnapshot(imgSessDir, VALID_PNG);
		assert.equal(repairedRef1, ref);
		const restored1 = readImageSnapshotBytes(imgSessDir, ref);
		assert.deepEqual(restored1.bytes, VALID_PNG);

		// 9b. Same-length byte corruption is also detected and atomically repaired by `storeImageSnapshot`:
		const corruptedSameLen = Buffer.from(VALID_PNG);
		const lastIdx = corruptedSameLen.length - 1;
		corruptedSameLen[lastIdx] = (corruptedSameLen[lastIdx] ?? 0) ^ 0xff;
		writeFileSync(blobPath, corruptedSameLen);
		assert.throws(() => readImageSnapshotBytes(imgSessDir, ref), /image snapshot has changed\./);
		const repairedRef2 = storeImageSnapshot(imgSessDir, VALID_PNG);
		assert.equal(repairedRef2, ref);
		const restored2 = readImageSnapshotBytes(imgSessDir, ref);
		assert.deepEqual(restored2.bytes, VALID_PNG);
	}
});

test("Pass-21 regressions: markerless no-callback timeout reconciliation, abrupt callback death cleanup, restrictive umask vaults, exclusive temp collision ownership, and reconciled displaced backup identity verification", async (t) => {
	const ws = makeWorkspace("fht-wave-p21-");
	t.after(ws.clean);

	const safepathModuleUrl = new URL("../../packages/host/dist/safepath.js", import.meta.url).href;
	const coreModuleUrl = new URL("../../packages/core/dist/index.js", import.meta.url).href;

	// 1 (Finding #2). No-callback macOS `safeWriteBytes` reconciles `ETIMEDOUT` after helper completion for BOTH
	//                 brand-new absent targets AND existing regular-file replacements via the pre-promotion receipt fd.
	if (process.platform === "darwin") {
		const markerlessDir = join(ws.root, "p21-nocb-regular-reconcile");
		mkdirSync(markerlessDir, { recursive: true });
		const markerlessProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
let timeoutNextFromSlash = false;
childProcess.execFileSync = (file, args, opts) => {
  const out = origExecFileSync(file, args, opts);
  if (
    timeoutNextFromSlash &&
    file === "/usr/bin/perl" &&
    Array.isArray(args) &&
    args[0] === "-e" &&
    typeof args[1] === "string" &&
    args[1].includes("walk_from_slash(") &&
    args[1].includes("promote_only(")
  ) {
    timeoutNextFromSlash = false;
    throw Object.assign(new Error("ETIMEDOUT: simulated acknowledgment loss after regular promotion"), { code: "ETIMEDOUT" });
  }
  return out;
};
syncBuiltinESMExports();

const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(markerlessDir)};

try {
  // (a) Absent target (new file creation) without callback:
  const newTarget = join(dir, "nested", "brand-new.txt");
  timeoutNextFromSlash = true;
  const newRes = safeWriteBytes(dir, newTarget, Buffer.from("NEW_FILE_RECONCILED", "utf8"));
  assert.equal(newRes.committed, true);
  assert.equal(newRes.atomicVisibility, true);
  assert.equal(newRes.pendingCleanup, null);
  assert.equal(fs.readFileSync(newTarget, "utf8"), "NEW_FILE_RECONCILED");

  // (b) Existing regular file replacement without callback:
  const existingTarget = join(dir, "existing-regular.txt");
  fs.writeFileSync(existingTarget, "BEFORE_REPLACEMENT", "utf8");
  timeoutNextFromSlash = true;
  const repRes = safeWriteBytes(dir, existingTarget, Buffer.from("REPLACED_REGULAR_RECONCILED", "utf8"));
  assert.equal(repRes.committed, true);
  assert.equal(repRes.atomicVisibility, true);
  assert.equal(repRes.pendingCleanup, null);
  assert.equal(fs.readFileSync(existingTarget, "utf8"), "REPLACED_REGULAR_RECONCILED");
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.startsWith(".fht-")),
    [],
  );
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
}
`;
		const mlRun = spawnSync(process.execPath, ["--input-type=module", "-e", markerlessProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(mlRun.status, 0, `Markerless no-callback reconciliation probe failed: ${mlRun.stderr || mlRun.stdout}`);
	}

	// 2 (Finding #3). Abrupt termination (`process.exit` and `SIGKILL`) of a callback writer before promotion removes
	//                 the abandoned `.fht-safe-*.tmp` so `recoverInterruptedSafeWrite` sees `intact` AND `Snapshots.checkpoint()`
	//                 never commits uncommitted staged bytes into the Git tree.
	if (process.platform !== "win32") {
		const abruptWork = join(ws.root, "p21-abrupt-cb-work");
		const abruptSess = join(ws.root, "p21-abrupt-cb-sess");
		const abruptHome = join(ws.root, "p21-abrupt-cb-home");
		mkdirSync(abruptWork, { recursive: true });
		mkdirSync(abruptSess, { recursive: true });
		mkdirSync(abruptHome, { recursive: true });
		const docFile = join(abruptWork, "doc.txt");
		writeFileSync(docFile, "ORIGINAL_COMMITTED_V1\n", "utf8");
		const snaps = new Snapshots({ sessionDir: abruptSess, workdir: abruptWork, homeDir: abruptHome });

		for (const deathExpr of ["process.exit(99)", "process.kill(process.pid, 'SIGKILL')"]) {
			const crashWriter = `
const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
safeWriteBytes(${JSON.stringify(abruptWork)}, ${JSON.stringify(docFile)}, Buffer.from("UNCOMMITTED_SECRET_STAGE\\n", "utf8"), {
  mode: 0o000,
  onBeforeMutate: () => {
    ${deathExpr};
  },
});
`;
			const crashRun = spawnSync(process.execPath, ["--input-type=module", "-e", crashWriter], {
				encoding: "utf8",
				timeout: 15_000,
			});
			assert.notEqual(crashRun.status, 0);

			// Wait briefly if needed (keeper polls at 5ms), AND immediately run recovery + real checkpoint:
			const recOutcome = recoverInterruptedSafeWrite(abruptWork, docFile);
			assert.equal(recOutcome, "intact");
			assert.equal(readFileSync(docFile, "utf8"), "ORIGINAL_COMMITTED_V1\n");

			const cp = await snaps.checkpoint(`after-${deathExpr}`);
			assert.ok(cp);
			const treeFiles = execFileSync("git", [`--git-dir=${snaps.gitDir}`, "ls-tree", "-r", "--name-only", cp], {
				encoding: "utf8",
			})
				.trim()
				.split(/\r?\n/)
				.filter(Boolean)
				.sort();
			assert.deepEqual(treeFiles, ["doc.txt"], `uncommitted staged temp must not enter checkpoint after ${deathExpr}`);
			assert.deepEqual(
				readdirSync(abruptWork).filter((n) => n.startsWith(".fht-safe-")),
				[],
			);
		}
	}

	// 3 (Finding #4). Restrictive process umasks (`0o477` and `0o777`) succeed when writing into an existing writable parent
	//                 (both regular writes with explicit modes like `0o200`/`0o600` and directory replacements), while still
	//                 preserving exact requested or umask-derived output file modes.
	if (process.platform !== "win32") {
		const umaskDir = join(ws.root, "p21-restrictive-umask");
		mkdirSync(join(umaskDir, "dir-0477"), { recursive: true });
		writeFileSync(join(umaskDir, "dir-0477", "old.txt"), "OLD_0477", "utf8");
		mkdirSync(join(umaskDir, "dir-0777"), { recursive: true });
		writeFileSync(join(umaskDir, "dir-0777", "old.txt"), "OLD_0777", "utf8");

		const umaskProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";

const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(umaskDir)};

for (const mask of [0o477, 0o777]) {
  const prev = process.umask(mask);
  try {
    const tag = "0" + mask.toString(8);
    // Explicit 0o200 and 0o600, with and without callback:
    const f200 = join(dir, "out-200-" + tag + ".bin");
    const r1 = safeWriteBytes(dir, f200, Buffer.from("M200_" + tag, "utf8"), { mode: 0o200 });
    assert.equal(r1.committed, true);
    assert.equal(fs.lstatSync(f200).mode & 0o777, 0o200);
    fs.chmodSync(f200, 0o600);
    assert.equal(fs.readFileSync(f200, "utf8"), "M200_" + tag);

    const f600 = join(dir, "out-600-" + tag + ".bin");
    const r2 = safeWriteBytes(dir, f600, Buffer.from("M600_" + tag, "utf8"), {
      mode: 0o600,
      onBeforeMutate: () => {},
    });
    assert.equal(r2.committed, true);
    assert.equal(fs.lstatSync(f600).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(f600, "utf8"), "M600_" + tag);

    // Omitted mode respects caller's umask on new file (0o666 & ~mask):
    const fDef = join(dir, "out-def-" + tag + ".bin");
    const r3 = safeWriteBytes(dir, fDef, Buffer.from("MDEF_" + tag, "utf8"));
    assert.equal(r3.committed, true);
    assert.equal(fs.lstatSync(fDef).mode & 0o777, 0o666 & ~mask);
    fs.chmodSync(fDef, 0o600);
    assert.equal(fs.readFileSync(fDef, "utf8"), "MDEF_" + tag);

    // Directory replacement under restrictive umask also succeeds and cleans internal marker/backup:
    const dTarget = join(dir, "dir-" + tag);
    const r4 = safeWriteBytes(dir, dTarget, Buffer.from("DIR_REPLACED_" + tag, "utf8"), { mode: 0o600 });
    assert.equal(r4.committed, true);
    assert.equal(r4.pendingCleanup, null);
    assert.equal(fs.readFileSync(dTarget, "utf8"), "DIR_REPLACED_" + tag);
  } finally {
    process.umask(prev);
  }
}
`;
		const umaskRun = spawnSync(process.execPath, ["--input-type=module", "-e", umaskProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(umaskRun.status, 0, `Restrictive umask probe failed: ${umaskRun.stderr || umaskRun.stdout}`);
	}

	// 4 (Finding #6). A `.img-<uuid>.tmp` name collision in `storeImageSnapshot` throws `EEXIST` without unlinking
	//                 the pre-existing file that `storeImageSnapshot` did not create.
	{
		const collisionSess = join(ws.home, "sessions", "p21-img-temp-collision");
		const blobsDir = join(collisionSess, IMAGE_SNAPSHOT_DIRECTORY);
		mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
		const fixedUuid = "11111111-2222-4333-8444-555555555555";
		const preExistingTemp = join(blobsDir, `.img-${fixedUuid}.tmp`);
		writeFileSync(preExistingTemp, "INDEPENDENT_PREEXISTING_TEMP_BYTES", "utf8");

		const collisionProbe = `
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const origRandomUUID = crypto.randomUUID;
crypto.randomUUID = () => ${JSON.stringify(fixedUuid)};
syncBuiltinESMExports();

try {
  const { storeImageSnapshot } = await import(${JSON.stringify(coreModuleUrl)});
  const png = Buffer.from(${JSON.stringify(VALID_PNG.toString("base64"))}, "base64");
  assert.throws(
    () => storeImageSnapshot(${JSON.stringify(collisionSess)}, png),
    (err) => Boolean(err && typeof err === "object" && err.code === "EEXIST"),
  );
} finally {
  crypto.randomUUID = origRandomUUID;
  syncBuiltinESMExports();
}
assert.equal(fs.existsSync(${JSON.stringify(preExistingTemp)}), true, "pre-existing temp file must not be deleted on EEXIST");
assert.equal(fs.readFileSync(${JSON.stringify(preExistingTemp)}, "utf8"), "INDEPENDENT_PREEXISTING_TEMP_BYTES");
`;
		const colRun = spawnSync(process.execPath, ["--input-type=module", "-e", collisionProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(colRun.status, 0, `Image temp collision probe failed: ${colRun.stderr || colRun.stdout}`);
	}

	// 5 (Finding #7). Timeout reconciliation uses the recorded `origDirId` from the validated marker rather than
	//                 `lstat($displaced)` (preserving an unrelated replacement entry at the backup path and retaining
	//                 the original identity unresolved), and vault-backed backups verify the recorded original inside
	//                 the held vault before removal.
	if (process.platform !== "win32") {
		const mismatchReconDir = join(ws.root, "p21-reconcile-orig-id");
		mkdirSync(mismatchReconDir, { recursive: true });
		const mismatchProbe = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
const dir = ${JSON.stringify(mismatchReconDir)};
const targetDir = join(dir, "replace-me");
fs.mkdirSync(targetDir, { recursive: true });
fs.writeFileSync(join(targetDir, "orig.txt"), "ORIGINAL_DIR_BYTES", "utf8");
const origDirSt = fs.lstatSync(targetDir, { bigint: true });
const parkedRealBackup = join(dir, "parked-real-backup");

let interceptOnce = true;
childProcess.execFileSync = (file, args, opts) => {
  const out = origExecFileSync(file, args, opts);
  if (
    interceptOnce &&
    file === "/usr/bin/perl" &&
    Array.isArray(args) &&
    args[0] === "-e" &&
    typeof args[1] === "string" &&
    args[1].includes("promote_only(") &&
    typeof out === "string" &&
    out.includes("COMMITTED\\t")
  ) {
    interceptOnce = false;
    // Before reconciliation runs, move the genuine displaced backup aside and plant an unrelated directory at its old name:
    const bakName = fs.readdirSync(dir).find((n) => n.startsWith(".fht-bak-") && n.endsWith(".tmp"));
    assert.ok(bakName, "expected displaced backup before simulated acknowledgment timeout");
    const bakFull = join(dir, bakName);
    fs.renameSync(bakFull, parkedRealBackup);
    fs.mkdirSync(bakFull, { recursive: true });
    fs.writeFileSync(join(bakFull, "unrelated.txt"), "DO_NOT_DELETE_STRANGER", "utf8");
    throw Object.assign(new Error("ETIMEDOUT: simulated post-commit timeout after backup swap"), { code: "ETIMEDOUT" });
  }
  return out;
};
syncBuiltinESMExports();

const { safeWriteBytes, retrySafeWriteCleanup } = await import(${JSON.stringify(safepathModuleUrl)});
let res;
try {
  res = safeWriteBytes(dir, targetDir, Buffer.from("COMMITTED_AFTER_SWAP", "utf8"), {
    onBeforeMutate: () => {},
  });
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
}

assert.equal(res.committed, true);
assert.equal(fs.readFileSync(targetDir, "utf8"), "COMMITTED_AFTER_SWAP");
assert.ok(res.pendingCleanup, "mismatched entry at backup path must retain unresolved pendingCleanup");
assert.equal(res.pendingCleanup.entryDev, String(origDirSt.dev), "reconciled pendingCleanup must carry recorded original dev");
assert.equal(res.pendingCleanup.entryIno, String(origDirSt.ino), "reconciled pendingCleanup must carry recorded original ino");
assert.equal(
  fs.readFileSync(join(res.pendingCleanupPath, "unrelated.txt"), "utf8"),
  "DO_NOT_DELETE_STRANGER",
  "unrelated directory occupying old backup name must not be deleted",
);

// Also verify vault-backed backup cleanup verifies the inner original directory identity inside the held vault:
const fakeVault = join(dir, ".fht-vlt-testtok1-deadbeef.d");
fs.mkdirSync(join(fakeVault, ".fht-safe-testtok1.tmp"), { recursive: true });
fs.writeFileSync(join(fakeVault, ".fht-safe-testtok1.tmp", "stranger.txt"), "KEEP_VAULT_STRANGER", "utf8");
const dirSt = fs.lstatSync(dir, { bigint: true });
assert.throws(
  () =>
    retrySafeWriteCleanup(dir, {
      path: fakeVault,
      entryName: ".fht-vlt-testtok1-deadbeef.d",
      txName: null,
      parentDev: String(dirSt.dev),
      parentIno: String(dirSt.ino),
      entryDev: String(origDirSt.dev),
      entryIno: String(origDirSt.ino),
    }),
  (err) => Boolean(err && typeof err === "object" && err.code === "ENOENT" && err.cleanupOutcome === "entry_replaced"),
);
assert.equal(fs.readFileSync(join(fakeVault, ".fht-safe-testtok1.tmp", "stranger.txt"), "utf8"), "KEEP_VAULT_STRANGER");

// Whereas placing the genuine displaced original directory inside the vault succeeds and removes the vault:
fs.rmSync(join(fakeVault, ".fht-safe-testtok1.tmp"), { recursive: true, force: true });
fs.renameSync(parkedRealBackup, join(fakeVault, ".fht-safe-testtok1.tmp"));
retrySafeWriteCleanup(dir, {
  path: fakeVault,
  entryName: ".fht-vlt-testtok1-deadbeef.d",
  txName: null,
  parentDev: String(dirSt.dev),
  parentIno: String(dirSt.ino),
  entryDev: String(origDirSt.dev),
  entryIno: String(origDirSt.ino),
});
assert.equal(fs.existsSync(fakeVault), false, "verified vault-backed backup should be removed cleanly");
`;
		const mmRun = spawnSync(process.execPath, ["--input-type=module", "-e", mismatchProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(mmRun.status, 0, `Reconciled displaced identity probe failed: ${mmRun.stderr || mmRun.stdout}`);
	}
});

test("Pass-22 regressions: receipt-safe macOS writes under broken TMPDIR and exhausted descriptors, Linux callback stage watcher verification and failure propagation, and empty-vault pending original retention", async (t) => {
	const ws = makeWorkspace("fht-wave-p22-");
	t.after(ws.clean);
	const safepathModuleUrl = new URL("../../packages/host/dist/safepath.js", import.meta.url).href;
	const snapshotsModuleUrl = new URL("../../packages/host/dist/snapshots.js", import.meta.url).href;

	// 1 (Finding #1). With `TMPDIR` pointing to a nonexistent directory, `safeWriteBytes` writes exact 7-byte payloads
	//                 across 4 successive parent depths (never appending a receipt `dev:ino\n` to staged fd 4); and when
	//                 receipt descriptor allocation itself fails (`EMFILE`), `safeWriteBytes` fails closed before staging
	//                 or modifying an existing destination.
	if (process.platform !== "win32") {
		const rcptDir = join(ws.root, "p22-receipt-safety");
		mkdirSync(rcptDir, { recursive: true });
		const missingTmpDir = join(ws.root, "nonexistent-tmpdir-for-p22");
		const rcptProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const root = ${JSON.stringify(rcptDir)};
const expected = Buffer.from("expected", "utf8");
for (const rel of ["d0.txt", "p1/d1.txt", "p1/p2/d2.txt", "p1/p2/p3/d3.txt"]) {
  const dest = join(root, rel);
  const created = safeWriteBytes(root, dest, expected);
  assert.equal(created.committed, true);
  assert.deepEqual(fs.readFileSync(dest), expected, "new file at " + rel + " must match exact 7-byte payload");
  const updated = safeWriteBytes(root, dest, expected);
  assert.equal(updated.committed, true);
  assert.deepEqual(fs.readFileSync(dest), expected, "replaced file at " + rel + " must match exact 7-byte payload");
}
`;
		const rcptRun = spawnSync(process.execPath, ["--input-type=module", "-e", rcptProbe], {
			env: { ...process.env, TMPDIR: missingTmpDir, TMP: missingTmpDir, TEMP: missingTmpDir },
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(rcptRun.status, 0, `Broken TMPDIR receipt probe failed: ${rcptRun.stderr || rcptRun.stdout}`);

		// Also exhaust remaining file descriptors under a tight soft `ulimit -n` so receipt allocation fails across all
		// candidate temp directories, verifying `safeWriteBytes` throws before spawning and leaves existing bytes intact:
		const emfileTarget = join(rcptDir, "emfile-existing.txt");
		writeFileSync(emfileTarget, "KEEP_BEFORE_EMFILE", "utf8");
		const emfileProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const target = ${JSON.stringify(emfileTarget)};
const root = ${JSON.stringify(rcptDir)};
const held = [];
try {
  while (true) {
    held.push(fs.openSync("/dev/null", fs.constants.O_RDONLY));
  }
} catch {
  // Reached soft descriptor limit.
}
try {
  assert.throws(() => safeWriteBytes(root, target, Buffer.from("expected", "utf8")));
} finally {
  for (const fd of held) {
    try { fs.closeSync(fd); } catch {}
  }
}
assert.equal(fs.readFileSync(target, "utf8"), "KEEP_BEFORE_EMFILE");
`;
		const emfileRun = spawnSync(
			"/bin/sh",
			["-c", 'ulimit -n 64 && exec "$1" --input-type=module -e "$2"', "sh", process.execPath, emfileProbe],
			{
				env: { ...process.env, TMPDIR: missingTmpDir },
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		assert.equal(emfileRun.status, 0, `Exhausted-fd receipt failure probe failed: ${emfileRun.stderr || emfileRun.stdout}`);
	}

	// 2 (Finding #2). `spawnLinuxCallbackStageWatcher` verifies both the directory descriptor on fd 3 and the regular-file
	//                 descriptor on fd 4 independently (succeeding on valid descriptors, propagating setup failure on
	//                 mismatched descriptors instead of returning null, and removing the abandoned `.fht-safe-*.tmp` on
	//                 abrupt owner death).
	if (process.platform !== "win32") {
		const watchDir = join(ws.root, "p22-linux-stage-watcher");
		mkdirSync(watchDir, { recursive: true });
		const committedFile = join(watchDir, "target.txt");
		writeFileSync(committedFile, "COMMITTED_BASELINE\n", "utf8");

		// 2a. Valid directory fd + regular file fd starts watcher cleanly, and mismatched identity throws rather than swallowing:
		const verifyWatcherProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
const { spawnLinuxCallbackStageWatcher } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(watchDir)};
const tempName = ".fht-safe-watchverify1.tmp";
const tempFull = join(dir, tempName);
const dirFd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
const tempFd = fs.openSync(tempFull, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
try {
  fs.writeFileSync(tempFd, "STAGED_BYTES");
  const dst = fs.fstatSync(dirFd, { bigint: true });
  const tst = fs.fstatSync(tempFd, { bigint: true });
  assert.throws(
    () =>
      spawnLinuxCallbackStageWatcher({
        dirFd,
        tempFd,
        dirDev: String(dst.dev),
        dirIno: String(dst.ino),
        stagedDev: String(tst.dev),
        stagedIno: String(tst.ino + 999999n),
        tempName,
        txName: ".fht-tx-000000000000-watchverify1.json",
      }),
    /IO_ERR:verify/,
  );
  const pid = spawnLinuxCallbackStageWatcher({
    dirFd,
    tempFd,
    dirDev: String(dst.dev),
    dirIno: String(dst.ino),
    stagedDev: String(tst.dev),
    stagedIno: String(tst.ino),
    tempName,
    txName: ".fht-tx-000000000000-watchverify1.json",
  });
  assert.ok(Number.isInteger(pid) && pid > 0, "expected active stage watcher PID");
  process.kill(pid, "SIGKILL");
} finally {
  try { fs.closeSync(tempFd); } catch {}
  try { fs.closeSync(dirFd); } catch {}
  fs.rmSync(tempFull, { force: true });
}
`;
		const vwRun = spawnSync(process.execPath, ["--input-type=module", "-e", verifyWatcherProbe], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(vwRun.status, 0, `Linux stage watcher verify probe failed: ${vwRun.stderr || vwRun.stdout}`);

		// 2b. Abrupt owner death (`SIGKILL`) after `spawnLinuxCallbackStageWatcher` removes the read-only staged temp file:
		const abruptTempFull = join(watchDir, ".fht-safe-watchkill2.tmp");
		const killWatcherOwner = `
import fs from "node:fs";
import { join } from "node:path";
const { spawnLinuxCallbackStageWatcher } = await import(${JSON.stringify(safepathModuleUrl)});
const dir = ${JSON.stringify(watchDir)};
const tempName = ".fht-safe-watchkill2.tmp";
const dirFd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
const tempFd = fs.openSync(join(dir, tempName), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o400);
fs.writeFileSync(tempFd, "UNCOMMITTED_LINUX_STAGE");
const dst = fs.fstatSync(dirFd, { bigint: true });
const tst = fs.fstatSync(tempFd, { bigint: true });
spawnLinuxCallbackStageWatcher({
  dirFd,
  tempFd,
  dirDev: String(dst.dev),
  dirIno: String(dst.ino),
  stagedDev: String(tst.dev),
  stagedIno: String(tst.ino),
  tempName,
  txName: ".fht-tx-000000000000-watchkill2.json",
});
process.kill(process.pid, "SIGKILL");
`;
		const kwRun = spawnSync(process.execPath, ["--input-type=module", "-e", killWatcherOwner], {
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.notEqual(kwRun.status, 0);
		const waitDeadline = Date.now() + 2_000;
		while (existsSync(abruptTempFull) && Date.now() < waitDeadline) {
			spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 15)"], { timeout: 1_000 });
		}
		assert.equal(existsSync(abruptTempFull), false, "Linux callback stage watcher must remove abandoned stage on owner SIGKILL");
		assert.equal(readFileSync(committedFile, "utf8"), "COMMITTED_BASELINE\n");
	}

	// 3 (Finding #3). Empty-vault cleanup refuses to retire a displaced original that has never been located (keeping the
	//                 transaction marker and pending record unresolved when the inner original was moved out), whereas a
	//                 prior owned deletion of the inner original (`VAULT_WRAPPER_ONLY`) records the empty wrapper's identity
	//                 so the subsequent retry removes both the wrapper and transaction marker cleanly.
	if (process.platform !== "win32") {
		const emptyVltWork = join(ws.root, "p22-empty-vault-work");
		const emptyVltSess = join(ws.root, "p22-empty-vault-sess");
		const emptyVltHome = join(ws.root, "p22-empty-vault-home");
		mkdirSync(emptyVltWork, { recursive: true });
		mkdirSync(emptyVltSess, { recursive: true });
		mkdirSync(emptyVltHome, { recursive: true });

		const emptyVaultProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
const { retrySafeWriteCleanup, getVaultWrapperOnlyCleanupId } = await import(${JSON.stringify(safepathModuleUrl)});
const { Snapshots } = await import(${JSON.stringify(snapshotsModuleUrl)});

const workdir = ${JSON.stringify(emptyVltWork)};
const sessionDir = ${JSON.stringify(emptyVltSess)};
const homeDir = ${JSON.stringify(emptyVltHome)};
fs.writeFileSync(join(workdir, "keep.txt"), "CLEAN_TREE\\n", "utf8");

// Case A: Inner displaced original was moved outside the vault before any owned deletion ran, leaving an empty vault:
const vaultA = join(workdir, ".fht-vlt-emptya1-deadbeef.d");
const innerA = join(vaultA, ".fht-safe-emptya1.tmp");
const txAName = ".fht-tx-111111111111-emptya1.json";
const txAFull = join(workdir, txAName);
const externalMovedOrig = join(${JSON.stringify(ws.root)}, "parked-outside-vault-orig");

fs.mkdirSync(innerA, { recursive: true });
fs.writeFileSync(join(innerA, "precious.txt"), "DISPLACED_ORIGINAL_A", "utf8");
fs.writeFileSync(txAFull, '{"phase":"committed"}\\n', "utf8");
const workSt = fs.lstatSync(workdir, { bigint: true });
const origASt = fs.lstatSync(innerA, { bigint: true });
const txASt = fs.lstatSync(txAFull, { bigint: true });

// Move inner original out of the vault externally, leaving .fht-vlt-emptya1-deadbeef.d empty:
fs.renameSync(innerA, externalMovedOrig);
assert.deepEqual(fs.readdirSync(vaultA), []);

assert.throws(
  () =>
    retrySafeWriteCleanup(workdir, {
      path: vaultA,
      entryName: ".fht-vlt-emptya1-deadbeef.d",
      txName: txAName,
      parentDev: String(workSt.dev),
      parentIno: String(workSt.ino),
      entryDev: String(origASt.dev),
      entryIno: String(origASt.ino),
      txEntryDev: String(txASt.dev),
      txEntryIno: String(txASt.ino),
    }),
  (err) => Boolean(err && typeof err === "object" && err.code === "ENOENT" && err.cleanupOutcome === "entry_missing"),
);
assert.equal(fs.existsSync(txAFull), true, "empty vault without prior owned deletion must NOT retire transaction marker");
assert.equal(fs.readFileSync(join(externalMovedOrig, "precious.txt"), "utf8"), "DISPLACED_ORIGINAL_A");

// Case B: Inner displaced original IS verified and deleted by us, while parent 0500 causes wrapper rmdir to fail
//         with VAULT_WRAPPER_ONLY; Snapshots records the owned deletion (wrapper identity) and retires both on retry:
const subParent = join(workdir, "owned-sub");
fs.mkdirSync(subParent, { recursive: true });
const vaultBName = ".fht-vlt-ownedb2-cafebabe.d";
const vaultB = join(subParent, vaultBName);
const innerB = join(vaultB, ".fht-safe-ownedb2.tmp");
const txBName = ".fht-tx-222222222222-ownedb2.json";
const txBFull = join(subParent, txBName);
fs.mkdirSync(innerB, { recursive: true });
fs.writeFileSync(join(innerB, "old.txt"), "OWNED_DELETE_ME", "utf8");
fs.writeFileSync(txBFull, '{"phase":"committed"}\\n', "utf8");

const subSt = fs.lstatSync(subParent, { bigint: true });
const vaultBSt = fs.lstatSync(vaultB, { bigint: true });
const origBSt = fs.lstatSync(innerB, { bigint: true });
const txBSt = fs.lstatSync(txBFull, { bigint: true });

const snaps = new Snapshots({ workdir, sessionDir, homeDir });
snaps.recordPendingCleanup({
  path: vaultB,
  entryName: vaultBName,
  txName: txBName,
  parentDev: String(subSt.dev),
  parentIno: String(subSt.ino),
  entryDev: String(origBSt.dev),
  entryIno: String(origBSt.ino),
  txEntryDev: String(txBSt.dev),
  txEntryIno: String(txBSt.ino),
});

fs.chmodSync(subParent, 0o500);
let wrapperErr = null;
try {
  try {
    retrySafeWriteCleanup(workdir, {
      path: vaultB,
      entryName: vaultBName,
      txName: txBName,
      parentDev: String(subSt.dev),
      parentIno: String(subSt.ino),
      entryDev: String(origBSt.dev),
      entryIno: String(origBSt.ino),
      txEntryDev: String(txBSt.dev),
      txEntryIno: String(txBSt.ino),
    });
  } catch (e) {
    wrapperErr = e;
  }
  const wrapperId = getVaultWrapperOnlyCleanupId(wrapperErr);
  assert.deepEqual(wrapperId, { dev: String(vaultBSt.dev), ino: String(vaultBSt.ino) });
  assert.equal(fs.existsSync(innerB), false, "inner displaced original was verified and deleted by owned cleanup");
  assert.equal(fs.existsSync(vaultB), true, "empty wrapper remains while parent is 0500");
  assert.equal(fs.existsSync(txBFull), true, "marker remains until wrapper removal completes");
} finally {
  fs.chmodSync(subParent, 0o700);
}

// Re-seed innerB once more under Snapshots to test Snapshots' own two-pass sync transition end-to-end:
fs.mkdirSync(innerB, { recursive: true });
fs.writeFileSync(join(innerB, "old2.txt"), "OWNED_BY_SNAPSHOTS", "utf8");
const origB2St = fs.lstatSync(innerB, { bigint: true });
snaps.recordPendingCleanup({
  path: vaultB,
  entryName: vaultBName,
  txName: txBName,
  parentDev: String(subSt.dev),
  parentIno: String(subSt.ino),
  entryDev: String(origB2St.dev),
  entryIno: String(origB2St.ino),
  txEntryDev: String(txBSt.dev),
  txEntryIno: String(txBSt.ino),
});
fs.chmodSync(subParent, 0o500);
try {
  snaps.syncPendingCleanups();
  assert.equal(fs.existsSync(innerB), false, "Snapshots pass 1 deleted verified inner original");
  assert.equal(fs.existsSync(vaultB), true);
  assert.equal(fs.existsSync(txBFull), true);
} finally {
  fs.chmodSync(subParent, 0o700);
}
// Clean up Case A's unresolved artifacts before checkpointing Case B:
fs.rmSync(vaultA, { recursive: true, force: true });
fs.rmSync(txAFull, { force: true });

const cp = await snaps.checkpoint("after-vault-wrapper-only-recovery");
assert.ok(cp);
assert.equal(fs.existsSync(vaultB), false, "Snapshots pass 2 retired empty wrapper after recorded owned deletion");
assert.equal(fs.existsSync(txBFull), false, "Snapshots pass 2 retired transaction marker after wrapper removal");
`;
		const evRun = spawnSync(process.execPath, ["--input-type=module", "-e", emptyVaultProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(evRun.status, 0, `Empty-vault cleanup probe failed: ${evRun.stderr || evRun.stdout}`);
	}
});

test("Pass-23 regressions: checkpoint preserves outer pending vault ownership, writeMergedFile persists marker-only retry transitions across restart, and create-only TMPDIR leaves zero leaked receipts", async (t) => {
	const ws = makeWorkspace("fht-wave-p23-");
	t.after(ws.clean);
	const safepathModuleUrl = new URL("../../packages/host/dist/safepath.js", import.meta.url).href;
	const snapshotsModuleUrl = new URL("../../packages/host/dist/snapshots.js", import.meta.url).href;

	// 1 (Finding #1). Checkpointing between an obstructed inner vault deletion and a later drain preserves the outer
	//                 `.fht-vlt-*.d` cleanup target so draining removes the inner directory, outer wrapper, transaction
	//                 marker, and pending-cleanup record file completely.
	if (process.platform !== "win32") {
		const modes = process.platform === "darwin" ? ["uchg", "portable"] : ["portable"];
		for (const obstructionMode of modes) {
			const vltOwnWork = join(ws.root, `p23-vault-own-work-${obstructionMode}`);
			const vltOwnSess = join(ws.root, `p23-vault-own-sess-${obstructionMode}`);
			const vltOwnHome = join(ws.root, `p23-vault-own-home-${obstructionMode}`);
			mkdirSync(vltOwnWork, { recursive: true });
			mkdirSync(vltOwnSess, { recursive: true });
			mkdirSync(vltOwnHome, { recursive: true });

			const vaultCheckpointProbe = `
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
const origUnlinkSync = fs.unlinkSync;
const origRmdirSync = fs.rmdirSync;
const obstructionMode = ${JSON.stringify(obstructionMode)};
const workdir = ${JSON.stringify(vltOwnWork)};
const sessionDir = ${JSON.stringify(vltOwnSess)};
const homeDir = ${JSON.stringify(vltOwnHome)};

fs.writeFileSync(join(workdir, "doc"), "NEW_DOC_FILE_BYTES\\n", "utf8");
const vaultName = ".fht-vlt-5a62b7f3-001ca3f9837aba3dd7b1db0e480e8758.d";
const vaultFull = join(workdir, vaultName);
const innerFull = join(vaultFull, ".fht-safe-5a62b7f3.tmp");
const lockedSubDir = join(innerFull, "nested");
const lockedLeaf = join(lockedSubDir, "immut.txt");
const txName = ".fht-tx-5a62b7f35a62-5a62b7f3.json";
const txFull = join(workdir, txName);

fs.mkdirSync(lockedSubDir, { recursive: true });
fs.writeFileSync(lockedLeaf, "DISPLACED_OLD_DIR_CONTENT\\n", "utf8");
fs.writeFileSync(txFull, '{"phase":"committed"}\\n', "utf8");

let portableObstructed = obstructionMode === "portable";
if (obstructionMode === "portable") {
  childProcess.execFileSync = (file, args, opts) => {
    if (
      portableObstructed &&
      file === "/usr/bin/perl" &&
      Array.isArray(args) &&
      args[0] === "-e" &&
      typeof args[1] === "string" &&
      args[1].includes("remove_displaced_at(")
    ) {
      throw Object.assign(new Error("EPERM: simulated inner vault deletion obstruction"), { code: "EPERM" });
    }
    return origExecFileSync(file, args, opts);
  };
  fs.unlinkSync = (p) => {
    if (portableObstructed && (String(p).includes(".fht-safe-5a62b7f3.tmp") || String(p).includes("/proc/self/fd/"))) {
      throw Object.assign(new Error("EPERM: simulated inner vault unlink obstruction"), { code: "EPERM" });
    }
    return origUnlinkSync(p);
  };
  fs.rmdirSync = (p, opts) => {
    if (portableObstructed && (String(p).includes(vaultName) || String(p).includes(".fht-safe-5a62b7f3.tmp"))) {
      throw Object.assign(new Error("EPERM: simulated vault rmdir obstruction"), { code: "EPERM" });
    }
    return origRmdirSync(p, opts);
  };
  syncBuiltinESMExports();
}

const { Snapshots } = await import(${JSON.stringify(snapshotsModuleUrl)});
const workSt = fs.lstatSync(workdir, { bigint: true });
const innerSt = fs.lstatSync(innerFull, { bigint: true });
const txSt = fs.lstatSync(txFull, { bigint: true });

const snaps = new Snapshots({ workdir, sessionDir, homeDir });
snaps.recordPendingCleanup({
  path: vaultFull,
  entryName: vaultName,
  txName,
  parentDev: String(workSt.dev),
  parentIno: String(workSt.ino),
  entryDev: String(innerSt.dev),
  entryIno: String(innerSt.ino),
  txEntryDev: String(txSt.dev),
  txEntryIno: String(txSt.ino),
});

if (obstructionMode === "uchg") {
  origExecFileSync("/usr/bin/chflags", ["uchg", lockedLeaf]);
}

try {
  // Explicitly verify the obstruction blocks cleanup before running checkpoint:
  const blockedDrain = await snaps.drainPendingCleanups();
  assert.equal(blockedDrain, 0, "obstruction must prevent vault cleanup prior to checkpoint");
  assert.equal(fs.existsSync(lockedLeaf), true);
  assert.equal(fs.existsSync(vaultFull), true);

  const cp = await snaps.checkpoint("pending");
  assert.ok(cp, "expected checkpoint commit while vault cleanup is obstructed");
  const treeFiles = origExecFileSync(
    "git",
    ["--git-dir=" + snaps.gitDir, "ls-tree", "-r", "--name-only", cp],
    { encoding: "utf8" },
  ).trim().split(/\\r?\\n/).filter(Boolean);
  assert.deepEqual(treeFiles, ["doc"], "checkpoint tree must exclude outer vault, inner stage, and tx marker");

  const persistedMid = snaps.readPendingCleanupRecords();
  assert.equal(persistedMid.length, 1);
  assert.equal(persistedMid[0].relPath, vaultName, "checkpoint must preserve outer vault as persisted cleanup target");
  assert.equal(persistedMid[0].entryName, vaultName);
} finally {
  if (obstructionMode === "uchg") {
    if (fs.existsSync(lockedLeaf)) {
      origExecFileSync("/usr/bin/chflags", ["nouchg", lockedLeaf]);
    }
  } else {
    portableObstructed = false;
    childProcess.execFileSync = origExecFileSync;
    fs.unlinkSync = origUnlinkSync;
    fs.rmdirSync = origRmdirSync;
    syncBuiltinESMExports();
  }
}

const drained = await snaps.drainPendingCleanups();
assert.equal(drained, 1, "drainPendingCleanups should retire the outer vault and marker");
assert.equal(fs.existsSync(innerFull), false);
assert.equal(fs.existsSync(vaultFull), false, "empty outer vault directory must not be orphaned after drain");
assert.equal(fs.existsSync(txFull), false, "transaction marker must be removed after drain");
assert.equal(fs.existsSync(snaps.pendingCleanupsPath), false, "pending cleanup metadata file must be removed");
assert.deepEqual(fs.readdirSync(workdir), ["doc"]);
`;
			const vcRun = spawnSync(process.execPath, ["--input-type=module", "-e", vaultCheckpointProbe], {
				encoding: "utf8",
				timeout: 20_000,
			});
			assert.equal(
				vcRun.status,
				0,
				`Vault checkpoint ownership probe (${obstructionMode}) failed: ${vcRun.stderr || vcRun.stdout}`,
			);
		}
	}

	// 2 (Finding #2). When `Snapshots.writeMergedFile`'s immediate cleanup retry deletes the displaced backup and fails
	//                 only on unlinking the transaction marker, it persists the marker-only state (verified across a fresh
	//                 `Snapshots` instance restart).
	if (process.platform === "darwin") {
		const mOnlyWork = join(ws.root, "p23-marker-only-work");
		const mOnlySess = join(ws.root, "p23-marker-only-sess");
		const mOnlyHome = join(ws.root, "p23-marker-only-home");
		mkdirSync(mOnlyWork, { recursive: true });
		mkdirSync(mOnlySess, { recursive: true });
		mkdirSync(mOnlyHome, { recursive: true });

		const markerOnlyRetryProbe = `
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origExecFileSync = childProcess.execFileSync;
const workdir = ${JSON.stringify(mOnlyWork)};
const sessionDir = ${JSON.stringify(mOnlySess)};
const homeDir = ${JSON.stringify(mOnlyHome)};

fs.mkdirSync(join(workdir, "doc"), { recursive: true });
fs.writeFileSync(join(workdir, "doc", "old.txt"), "OLD_DIRECTORY_CONTENT\\n", "utf8");

let cleanupCallCount = 0;
let lockedTxPath = "";
childProcess.execFileSync = (file, args, opts) => {
  if (
    file === "/usr/bin/perl" &&
    Array.isArray(args) &&
    args[0] === "-e" &&
    typeof args[1] === "string" &&
    args[1].includes("remove_displaced_at(")
  ) {
    cleanupCallCount += 1;
    if (cleanupCallCount === 1) {
      // Simulate timeout on initial post-promotion cleanup inside safeWriteBytes:
      const txCand = fs.readdirSync(workdir).find((n) => n.startsWith(".fht-tx-") && n.endsWith(".json"));
      assert.ok(txCand, "expected transaction marker on disk before first post-promotion cleanup");
      lockedTxPath = join(workdir, txCand);
      origExecFileSync("/usr/bin/chflags", ["uchg", lockedTxPath]);
      throw Object.assign(new Error("ETIMEDOUT: simulated first cleanup timeout"), { code: "ETIMEDOUT" });
    }
  }
  return origExecFileSync(file, args, opts);
};
syncBuiltinESMExports();

const { Snapshots } = await import(${JSON.stringify(snapshotsModuleUrl)});
try {
  const writerSnaps = new Snapshots({ workdir, sessionDir, homeDir });
  writerSnaps.writeMergedFile("doc", Buffer.from("MERGED_FILE_PAYLOAD\\n", "utf8"));

  assert.equal(fs.readFileSync(join(workdir, "doc"), "utf8"), "MERGED_FILE_PAYLOAD\\n");
  assert.ok(lockedTxPath.length > 0 && fs.existsSync(lockedTxPath), "immutable marker should remain after immediate retry");
  const leftBaks = fs.readdirSync(workdir).filter((n) => n.startsWith(".fht-bak-"));
  assert.deepEqual(leftBaks, [], "immediate retry should have removed the displaced backup directory");

  const savedRecs = writerSnaps.readPendingCleanupRecords();
  assert.equal(savedRecs.length, 1);
  assert.equal(savedRecs[0].markerOnly, true, "persisted record must transition to markerOnly: true");
  assert.equal(savedRecs[0].txName, null);
  assert.ok(savedRecs[0].entryName.startsWith(".fht-tx-"), "persisted entryName must be the remaining marker");
} finally {
  childProcess.execFileSync = origExecFileSync;
  syncBuiltinESMExports();
  if (lockedTxPath && fs.existsSync(lockedTxPath)) {
    origExecFileSync("/usr/bin/chflags", ["nouchg", lockedTxPath]);
  }
}

// Simulate full restart with a brand-new Snapshots instance:
const restartedSnaps = new Snapshots({ workdir, sessionDir, homeDir });
const drained = await restartedSnaps.drainPendingCleanups();
assert.equal(drained, 1, "restarted Snapshots drain must retire the persisted marker-only record");
assert.equal(fs.existsSync(lockedTxPath), false, "transaction marker must be deleted after clearing uchg");
assert.equal(fs.existsSync(restartedSnaps.pendingCleanupsPath), false, "pending cleanup record file must be deleted");
assert.deepEqual(fs.readdirSync(workdir), ["doc"]);
`;
		const moRun = spawnSync(process.execPath, ["--input-type=module", "-e", markerOnlyRetryProbe], {
			encoding: "utf8",
			timeout: 20_000,
		});
		assert.equal(moRun.status, 0, `Marker-only immediate retry probe failed: ${moRun.stderr || moRun.stdout}`);
	}

	// 3 (Finding #3). When `TMPDIR` permits file creation but denies child deletion (`deny delete_child` ACL on macOS),
	//                 no-callback `safeWriteBytes` skips `TMPDIR` before creating any `.fht-rcpt-*` file; and if post-create
	//                 receipt unlink still fails, `SafeWriteAbortCleanupError` retains and surfaces the receipt cleanup path.
	if (process.platform === "darwin") {
		const createOnlyTmp = join(ws.root, "p23-create-only-tmpdir");
		const targetWork = join(ws.root, "p23-create-only-work");
		mkdirSync(createOnlyTmp, { recursive: true });
		mkdirSync(targetWork, { recursive: true });
		const currentUser = userInfo().username;
		execFileSync("/bin/chmod", ["+a", `user:${currentUser} deny delete_child`, createOnlyTmp]);
		try {
			const aclProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
const { safeWriteBytes } = await import(${JSON.stringify(safepathModuleUrl)});
const workdir = ${JSON.stringify(targetWork)};
const tmp = ${JSON.stringify(createOnlyTmp)};
const dest = join(workdir, "example.txt");
const res = safeWriteBytes(workdir, dest, Buffer.from("example", "utf8"));
assert.equal(res.committed, true);
assert.equal(fs.readFileSync(dest, "utf8"), "example");
assert.deepEqual(fs.readdirSync(tmp), [], "create-only TMPDIR must remain completely empty");
`;
			const aclRun = spawnSync(process.execPath, ["--input-type=module", "-e", aclProbe], {
				env: { ...process.env, TMPDIR: createOnlyTmp, TMP: createOnlyTmp, TEMP: createOnlyTmp },
				encoding: "utf8",
				timeout: 15_000,
			});
			assert.equal(aclRun.status, 0, `Create-only TMPDIR ACL probe failed: ${aclRun.stderr || aclRun.stdout}`);
		} finally {
			try {
				execFileSync("/bin/chmod", ["-N", createOnlyTmp]);
			} catch {
				// Best-effort ACL cleanup.
			}
		}

		// Also verify that if post-create receipt `unlinkSync` still fails dynamically, `SafeWriteAbortCleanupError`
		// retains and surfaces `pendingCleanupPath` and removes the receipt upon `retryCleanup()`:
		const postUnlinkTmp = join(ws.root, "p23-post-create-unlink-tmp");
		const postUnlinkWork = join(ws.root, "p23-post-create-unlink-work");
		mkdirSync(postUnlinkTmp, { recursive: true });
		mkdirSync(postUnlinkWork, { recursive: true });
		const postUnlinkProbe = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origUnlinkSync = fs.unlinkSync;
let blockReceiptUnlinkOnce = true;
fs.unlinkSync = (p) => {
  if (blockReceiptUnlinkOnce && String(p).includes(".fht-rcpt-")) {
    blockReceiptUnlinkOnce = false;
    throw Object.assign(new Error("EACCES: simulated post-create receipt unlink failure"), { code: "EACCES" });
  }
  return origUnlinkSync(p);
};
syncBuiltinESMExports();

const { safeWriteBytes, SafeWriteAbortCleanupError } = await import(${JSON.stringify(safepathModuleUrl)});
const workdir = ${JSON.stringify(postUnlinkWork)};
const tmp = ${JSON.stringify(postUnlinkTmp)};
const dest = join(workdir, "untouched.txt");
let caught = null;
try {
  safeWriteBytes(workdir, dest, Buffer.from("example", "utf8"));
} catch (err) {
  caught = err;
} finally {
  fs.unlinkSync = origUnlinkSync;
  syncBuiltinESMExports();
}
assert.ok(caught instanceof SafeWriteAbortCleanupError, "expected SafeWriteAbortCleanupError when post-create receipt unlink fails");
assert.equal(fs.existsSync(dest), false, "destination must not be written when receipt unlink aborts");
assert.ok(caught.pendingCleanupPath.includes(".fht-rcpt-"), "surfacing exact receipt cleanup path");
assert.equal(fs.existsSync(caught.pendingCleanupPath), true);
caught.retryCleanup();
assert.equal(fs.existsSync(caught.pendingCleanupPath), false, "retryCleanup() must remove retained receipt file");
assert.deepEqual(fs.readdirSync(tmp), []);
`;
		const puRun = spawnSync(process.execPath, ["--input-type=module", "-e", postUnlinkProbe], {
			env: { ...process.env, TMPDIR: postUnlinkTmp, TMP: postUnlinkTmp, TEMP: postUnlinkTmp },
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(puRun.status, 0, `Post-create receipt unlink retention probe failed: ${puRun.stderr || puRun.stdout}`);
	}
});

test("Pass-24 regressions: cancelling a Copilot turn while context attribution is pending never dispatches sendMessages, while non-cancelled attribution errors fall back cleanly", async (t) => {
	const ws = makeWorkspace("fht-wave-p24-");
	t.after(ws.clean);

	const callLogPath = join(ws.root, "copilot-send-log.json");
	writeFileSync(callLogPath, JSON.stringify({ sendCalls: 0, attrCalls: 0 }), "utf8");

	installFakeCopilotSdk(
		ws.home,
		[
			"import fs from 'node:fs';",
			`const logFile = ${JSON.stringify(callLogPath)};`,
			"function bump(field) {",
			"  const cur = JSON.parse(fs.readFileSync(logFile, 'utf8'));",
			"  cur[field] = (cur[field] || 0) + 1;",
			"  fs.writeFileSync(logFile, JSON.stringify(cur), 'utf8');",
			"  return cur[field];",
			"}",
			"export const RuntimeConnection = { forSpawnedStdio: (opts) => ({ kind: 'spawned-stdio', ...opts }) };",
			"export class CopilotClient {",
			"  async getAuthStatus() { return { isAuthenticated: true, login: 'octocat' }; }",
			"  async listModels() { return []; }",
			"  async createSession() {",
			"    const handlers = [];",
			"    const emit = (ev) => { for (const fn of [...handlers]) fn(ev); };",
			"    return {",
			"      sessionId: 'copilot-cancel-attr-sess',",
			"      on(fn) { handlers.push(fn); return () => {}; },",
			"      async abort() {},",
			"      rpc: {",
			"        managedSettings: {",
			"          async refresh() { return { failClosed: false, managedKeys: [], bypassPermissionsDisabled: false, source: 'none' }; },",
			"        },",
			"        history: { async importConversation() {} },",
			"        metadata: {",
			"          getContextAttribution() {",
			"            const n = bump('attrCalls');",
			"            if (n === 1) {",
			"              return new Promise(() => {});",
			"            }",
			"            return Promise.reject(new Error('Method not found: metadata.getContextAttribution'));",
			"          },",
			"        },",
			"        async sendMessages() {",
			"          bump('sendCalls');",
			"          emit({ type: 'assistant.turn_start', data: { turnId: '1' } });",
			"          emit({ type: 'assistant.message', data: { messageId: 'm-ok', content: 'Fallback succeeded.', toolRequests: [] } });",
			"          emit({ type: 'assistant.usage', data: { model: 'gpt-5.4', inputTokens: 100, outputTokens: 10, finishReason: 'stop' } });",
			"          emit({ type: 'session.idle', data: {} });",
			"          return { messageIds: [] };",
			"        },",
			"      },",
			"    };",
			"  }",
			"  async deleteSession() {}",
			"  async stop() { return []; }",
			"  async forceStop() {}",
			"}",
		].join("\n"),
	);
	mkdirSync(copilotStoragePath(ws.home), { recursive: true });
	writeFileSync(join(copilotStoragePath(ws.home), "fixture-account.json"), "{}", "utf8");

	const prevToken = process.env["COPILOT_GITHUB_TOKEN"];
	process.env["COPILOT_GITHUB_TOKEN"] = "ghu_test_token";
	t.after(() => {
		if (prevToken === undefined) delete process.env["COPILOT_GITHUB_TOKEN"];
		else process.env["COPILOT_GITHUB_TOKEN"] = prevToken;
	});

	const baseCfg = parseAgentConfig({
		...DEFAULT_CONFIG,
		provider: "copilot",
		api_base: COPILOT_ENDPOINT,
		model: "gpt-5.4",
		reasoning_effort: "none",
		workdir: ws.workdir,
	});

	const makeCopilotSendCtx = (signal: AbortSignal, text: string) => ({
		homeDir: ws.home,
		cfg: baseCfg,
		prompt: "System prompt",
		items: [{ role: "user", content: text }],
		tools: [],
		sessionId: "copilot-p24-sess",
		token: null,
		credentialKind: "none" as const,
		signal,
		steerable: false,
		wsDisabled: true,
		requestEnds: [],
		noStreamOptions: false,
		setNoStreamOptions: () => {},
		updateRequestEnds: () => {},
		registerSteer: () => {},
		fallbackHttp: () => {},
		recordSending: () => {},
		recordAttemptFailure: () => {},
		accountIntermediate: () => {},
		onStream: () => {},
	});

	// 1. Abort after 10 ms while `getContextAttribution` is pending -> rejects with `CancelledError` and 0 `sendMessages` calls:
	const ac = new AbortController();
	const abortTimer = setTimeout(() => ac.abort(), 10);
	try {
		await assert.rejects(
			() => copilotTurn(makeCopilotSendCtx(ac.signal, "Cancel while attribution pending")),
			(err: unknown) => err instanceof CancelledError,
		);
	} finally {
		clearTimeout(abortTimer);
	}

	const afterCancelCounts = JSON.parse(readFileSync(callLogPath, "utf8")) as { sendCalls: number; attrCalls: number };
	assert.equal(afterCancelCounts.attrCalls, 1, "expected pending getContextAttribution to have started");
	assert.equal(afterCancelCounts.sendCalls, 0, "cancelling during context attribution must dispatch zero sendMessages calls");

	// 2. Non-cancelled unsupported `getContextAttribution` error still falls back cleanly and dispatches the turn:
	const okCtrl = new AbortController();
	const okRes = await copilotTurn(makeCopilotSendCtx(okCtrl.signal, "Fallback when attribution unsupported"));
	assert.equal(okRes.status, "completed");
	const afterOkCounts = JSON.parse(readFileSync(callLogPath, "utf8")) as { sendCalls: number; attrCalls: number };
	assert.equal(afterOkCounts.attrCalls, 2);
	assert.equal(afterOkCounts.sendCalls, 1);
});

test("Pass-29 regressions: runUserShell rapid-abort drains mid-fork pipe holders immediately, resolveSystemGitBinary honors PATH overrides, and putBack propagates SnapshotTimeout without losing backup", async (t) => {
	const ws = makeWorkspace("fht-wave-p29-");
	t.after(() => ws.clean());

	// 1. 20 rapid-fire `printf 'before-stop\n'; sleep 10` aborts settle promptly without 10s pipe retention:
	if (process.platform !== "win32") {
		for (let i = 0; i < 20; i += 1) {
			const ac = new AbortController();
			const startedAt = performance.now();
			const result = await runUserShell(
				"printf 'before-stop\\n'; sleep 10; printf 'never-after\\n'",
				ws.workdir,
				40_000,
				ac.signal,
				(tail) => {
					if (tail.includes("before-stop")) ac.abort();
				},
			);
			const elapsedMs = performance.now() - startedAt;
			assert.ok(elapsedMs < 2_500, `iteration ${i + 1} took ${elapsedMs.toFixed(1)}ms after abort`);
			assert.match(result.output, /before-stop/);
			assert.equal(result.output.includes("never-after"), false);
		}
	}

	// 2. resolveSystemGitBinary delegates custom PATH executables, skips non-regular directory shadows, and never falls through on empty PATH:
	if (process.platform !== "win32") {
		const fakeBinDir = join(ws.root, "custom-git-bin");
		mkdirSync(fakeBinDir, { recursive: true });
		const fakeGit = join(fakeBinDir, "git");
		writeFileSync(fakeGit, "#!/bin/sh\nprintf 'custom-git-probe\\n'\n", { mode: 0o755 });
		const customPath = `${fakeBinDir}:/usr/bin:/bin`;
		assert.equal(resolveSystemGitBinary(customPath), "git");
		const customOut = execFileSync(resolveSystemGitBinary(customPath), ["--version"], {
			env: { ...process.env, PATH: customPath },
			encoding: "utf8",
		}).trim();
		assert.equal(customOut, "custom-git-probe");

		const dirShadowBin = join(ws.root, "dir-shadow-bin");
		mkdirSync(join(dirShadowBin, "git"), { recursive: true });
		const shadowPath = `${dirShadowBin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
		const shadowSelected = resolveSystemGitBinary(shadowPath);
		assert.notEqual(shadowSelected, join(dirShadowBin, "git"));
		const shadowOut = execFileSync(shadowSelected, ["--version"], {
			env: { ...process.env, PATH: shadowPath },
			encoding: "utf8",
		}).trim();
		assert.match(shadowOut, /^git version /);
		if (process.platform === "darwin" && !process.env["DEVELOPER_DIR"] && !process.env["TOOLCHAINS"] && existsSync("/usr/bin/git")) {
			const darwinSysPath = `${dirShadowBin}:/usr/bin:/bin`;
			const resolvedSys = resolveSystemGitBinary(darwinSysPath);
			assert.ok(resolvedSys.length > 0);
			if (resolvedSys !== "git") {
				assert.equal(existsSync(resolvedSys), true);
			}
		}

		const emptyBinDir = join(ws.root, "empty-git-bin");
		mkdirSync(emptyBinDir, { recursive: true });
		assert.equal(resolveSystemGitBinary(emptyBinDir), "git");
		const missingSpawn = spawnSync(resolveSystemGitBinary(emptyBinDir), ["--version"], {
			env: { ...process.env, PATH: emptyBinDir },
			encoding: "utf8",
		});
		assert.equal(missingSpawn.error && "code" in missingSpawn.error ? missingSpawn.error.code : null, "ENOENT");

		// Relative or empty PATH entries preceding /usr/bin delegate to subprocess so child cwd determines lookup:
		const childRepoDir = join(ws.root, "child-cwd-repo");
		mkdirSync(join(childRepoDir, "local-bin"), { recursive: true });
		writeFileSync(
			join(childRepoDir, "local-bin", "git"),
			"#!/bin/sh\nprintf 'child-relative-git\\n'\n",
			{ mode: 0o755 },
		);
		assert.notEqual(process.cwd(), childRepoDir);
		const relPathEnv = "local-bin:/usr/bin:/bin";
		assert.equal(resolveSystemGitBinary(relPathEnv), "git");
		assert.equal(resolveSystemGitBinary(":/usr/bin:/bin"), "git");
		const relOut = execFileSync(resolveSystemGitBinary(relPathEnv), ["--version"], {
			cwd: childRepoDir,
			env: { ...process.env, PATH: relPathEnv },
			encoding: "utf8",
		}).trim();
		assert.equal(relOut, "child-relative-git");

		// Exercise the Linux branch explicitly so cross-platform behavior is verified even on Darwin hosts:
		const linkedWorktreeUrl = new URL("../../packages/host/dist/linked-worktree.js", import.meta.url).href;
		const linuxProbe = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`Object.defineProperty(process, "platform", { value: "linux" });
				const { resolveSystemGitBinary } = await import(${JSON.stringify(linkedWorktreeUrl)});
				if (resolveSystemGitBinary(${JSON.stringify(customPath)}) !== "git") process.exit(1);
				if (resolveSystemGitBinary(${JSON.stringify(emptyBinDir)}) !== "git") process.exit(2);`,
			],
			{ encoding: "utf8" },
		);
		assert.equal(linuxProbe.status, 0, linuxProbe.stderr || linuxProbe.stdout);
	}

	// 3. Snapshots.putBack() surfaces SnapshotTimeout when baseCommit cat-file check times out instead of falsely reporting missing baseline:
	if (process.platform !== "win32") {
		const snapWork = join(ws.root, "p29-putback-work");
		const snapSess = join(ws.root, "p29-putback-sess");
		mkdirSync(snapWork, { recursive: true });
		mkdirSync(snapSess, { recursive: true });
		writeFileSync(join(snapWork, "keep.txt"), "original\n", "utf8");

		const baseSnaps = new Snapshots({ workdir: snapWork, sessionDir: snapSess, homeDir: ws.home });
		const c1 = await baseSnaps.checkpoint("edit keep");
		assert.ok(c1);
		writeFileSync(join(snapWork, "keep.txt"), "agent\n", "utf8");
		await baseSnaps.finishTurn(c1, true);
		writeFileSync(join(snapWork, "keep.txt"), "user-conflict\n", "utf8");
		const forced = await baseSnaps.undo({ requireEnd: false, force: true });
		assert.ok(forced);
		assert.deepEqual(forced.overwritten, ["keep.txt"]);
		assert.equal(readFileSync(join(snapWork, "keep.txt"), "utf8"), "original\n");

		const realGit = resolveSystemGitBinary();
		const realGitPath = realGit === "git" ? execFileSync("which", ["git"], { encoding: "utf8" }).trim() : realGit;
		const slowCatGit = join(ws.root, "slow-cat-git");
		writeFileSync(
			slowCatGit,
			[
				"#!/bin/sh",
				'prev=""',
				'for arg in "$@"; do',
				'  if [ "$prev" = "cat-file" ] && [ "$arg" = "-e" ]; then',
				"    exec sleep 5",
				"  fi",
				'  prev="$arg"',
				"done",
				`exec "${realGitPath}" "$@"`,
			].join("\n"),
			{ mode: 0o755 },
		);

		const slowSnaps = new Snapshots({
			workdir: snapWork,
			sessionDir: snapSess,
			homeDir: ws.home,
			gitBin: slowCatGit,
			timeoutMs: 300,
		});
		await assert.rejects(
			() => slowSnaps.putBack(),
			(err: unknown) => err instanceof SnapshotTimeout,
		);
		assert.equal(readFileSync(join(snapWork, "keep.txt"), "utf8"), "original\n");

		// Subsequent putBack with normal git succeeds cleanly because backup was preserved:
		const restored = await baseSnaps.putBack();
		assert.equal(restored.length, 1);
		assert.equal(readFileSync(join(snapWork, "keep.txt"), "utf8"), "user-conflict\n");
	}
});
