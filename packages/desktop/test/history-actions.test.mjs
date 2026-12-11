import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBashExecutor, readTranscriptItems, saveSetting, sessionSandboxConfig, setFolderTrust } from "@freehandts/host";
import { Agent, withFileLock } from "@freehandts/core";
import { listStoredImages, readMessageRecords } from "@freehandts/sdk";
import { attachedImages, readDraft, saveDraft, storeImage } from "../dist/composer-store.js";
import { readHistory, readHistoryReplay } from "../dist/history.js";
import { HistoryActionsService } from "../dist/history-actions-main.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);
const PNG_SHA = createHash("sha256").update(PNG).digest("hex");
const MARKER = "alpha-marker-file";
const PREFIX = "Q-first";
const Q = "Q-second-with-picture";
const FIRST = "Answer-first";
const LAST = "Answer-second";

function git(cwd, ...args) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
	execFileSync(
		"git",
		["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
		{ cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" },
	);
}

function makeEnv(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-desktop-history-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const stateFile = join(root, "workspace.json");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(home, { recursive: true });
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "README.md"), "# desktop history fixture\n", "utf8");
	git(cwd, "add", "README.md");
	git(cwd, "commit", "-qm", "initial");
	return { root, cwd, home, stateFile };
}

async function startFixtureServer(t, cwd, actions) {
	const requests = [];
	const command = `printf 'one tool effect\\n' >> ${MARKER}`;
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		if (typeof body.instructions === "string" && body.instructions.startsWith("You name conversations.")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "resp_title",
					model: "fake",
					status: "completed",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture Session" }] }],
					usage: { input_tokens: 10, output_tokens: 2 },
				}),
			);
			return;
		}
		const step = requests.length;
		requests.push(body);
		const action = actions[step] ?? "tail";
		if (action === "error") {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "fixture denied" } }));
			return;
		}
		const output = action === "tool"
			? {
					type: "function_call",
					call_id: `call_${step}`,
					name: "bash",
					arguments: JSON.stringify({ command, description: "Write local fixture evidence", timeout_s: 5 }),
			  }
			: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: action === "text" ? FIRST : action === "last" ? LAST : "Branch-only-answer" }],
			  };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(
			`event: response.completed\ndata: ${JSON.stringify({
				type: "response.completed",
				response: { id: `resp_${step}`, model: "fake", status: "completed", output: [output], usage: { input_tokens: 99, output_tokens: 4 } },
			})}\n\n`,
		);
		res.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(() => resolve())));
	return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function createHostForWorkspace(workspace, homeDir, overrides = {}) {
	return {
		homeDir,
		resolveSession: (id) => {
			const wb = workspace.workbenchSession(id);
			const preview = workspace.previewSession(id);
			return {
				sessionDir: join(homeDir, "sessions", id),
				workdir: wb.workdir,
				busy: wb.busy,
				entries: preview.entries,
				open: wb.open,
			};
		},
		runningWorkdirs: (excludeId) => {
			if (overrides.runningWorkdirs) return overrides.runningWorkdirs(excludeId);
			const out = [];
			for (const runningId of workspace.view().runningSessionIds) {
				if (runningId === excludeId) continue;
				try {
					out.push(workspace.workbenchSession(runningId).workdir);
				} catch {}
			}
			return out;
		},
		openBranchedSession: (newId) => workspace.openSession(newId),
		clearSessionError: () => {},
		submitTurn: (id, content) => {
			if (overrides.submitTurn) return overrides.submitTurn(id, content);
			workspace.submit({ sessionId: id, content });
		},
		view: () => workspace.view(),
		withEditLock: async (action) => await action(),
	};
}

async function setupWorkspace(t, env, url) {
	const prevHome = process.env.FREEHANDTS_HOME;
	const prevKey = process.env.FH_LOCAL_TEST_KEY;
	process.env.FREEHANDTS_HOME = env.home;
	process.env.FH_LOCAL_TEST_KEY = "local-test-only";
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
		if (prevKey === undefined) delete process.env.FH_LOCAL_TEST_KEY;
		else process.env.FH_LOCAL_TEST_KEY = prevKey;
	});
	await setFolderTrust(env.cwd, true, env.home);
	await saveSetting("provider", "openai-responses", env.home);
	await saveSetting("model", "gpt-6.1-sol", env.home);
	await saveSetting("api_base", url, env.home);
	await saveSetting("api_key_env", "FH_LOCAL_TEST_KEY", env.home);
	await saveSetting("progress_updates", false, env.home);
	await saveSetting("sandbox", "host", env.home);

	const settled = [];
	const workspace = new DesktopWorkspace(env.stateFile, (ev) => {
		if (ev.change.kind === "settled") {
			const next = settled.shift();
			if (next) next(ev);
		}
	});
	const waitSettled = () => new Promise((resolve) => settled.push(resolve));
	workspace.setProject(env.cwd);
	const createdView = workspace.newSession(env.cwd);
	const sessionId = createdView.session.meter.sessionId;
	return { workspace, sessionId, waitSettled };
}

test("readHistory and readHistoryReplay replay journal rewind events accurately across queued/shared events", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "freehand-history-replay-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "log"), { recursive: true });
	const events = [
		{ ts: 1, turn: 0, kind: "user", text: "<context>env</context>first question", images: 0 },
		{ ts: 2, turn: 1, kind: "user", text: "mid-turn steer", queued: true, steered: true, images: 0 },
		{ ts: 3, turn: 1, kind: "assistant", text: "first answer" },
		{ ts: 4, turn: 1, kind: "user", text: "shared shell output", context_only: true },
		{ ts: 5, turn: 1, kind: "user", text: "second question", images: 1 },
		{ ts: 6, turn: 2, kind: "assistant", text: "second answer" },
		{ ts: 7, turn: 2, kind: "rewind", users: 1 },
		{ ts: 8, turn: 2, kind: "user", text: "replacement second", images: 0 },
		{ ts: 9, turn: 3, kind: "turn_end", status: "error", summary: "401 denied" },
	];
	writeFileSync(join(dir, "log", "journal.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

	const replay = readHistoryReplay({ directory: dir, items: [], provider: "openai-responses" });
	assert.deepEqual(
		replay.entries.map((e) => [e.kind, e.text]),
		[
			["user", "first question"],
			["user", "mid-turn steer"],
			["note", "Delivered to the active response"],
			["assistant", "first answer"],
			["user", "shared shell output"],
			["user", "replacement second"],
			["failure", "401 denied"],
		],
	);
	assert.equal(replay.anchors.length, 2);
	assert.equal(replay.anchors[0].entryIndex, 0);
	assert.equal(replay.anchors[0].replyEntryIndex, 3);
	assert.equal(replay.anchors[0].text, "first question");
	assert.equal(replay.anchors[1].entryIndex, 5);
	assert.equal(replay.anchors[1].replyEntryIndex, null);
	assert.equal(replay.anchors[1].text, "replacement second");
	assert.equal(replay.latestFailureIndex, 6);

	// Rewinding to users: 0 yields empty history cleanly.
	writeFileSync(
		join(dir, "log", "journal.jsonl"),
		`${[...events, { ts: 10, turn: 3, kind: "rewind", users: 0 }].map((e) => JSON.stringify(e)).join("\n")}\n`,
		"utf8",
	);
	assert.deepEqual(readHistory({ directory: dir, items: [], provider: "openai-responses" }), []);
});

test("HistoryActionsService tryAgain keeps workspace files and existing draft, and restores nonempty draft + image ref on failed resend", async (t) => {
	// Happy path: chat-only retry preserves workspace file and existing composer draft.
	{
		const env = makeEnv(t);
		const fake = await startFixtureServer(t, env.cwd, ["text", "tool", "error", "last"]);
		const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, fake.url);
		const service = new HistoryActionsService(createHostForWorkspace(workspace, env.home));
		const sessionDir = join(env.home, "sessions", sessionId);

		let done = waitSettled();
		workspace.submit({ sessionId, content: { text: PREFIX, images: [], comments: [] } });
		await done;

		const ref = storeImage(sessionDir, "pixel.png", PNG, env.home);
		done = waitSettled();
		workspace.submit({ sessionId, content: { text: Q, images: [ref], comments: [] } });
		await done;

		assert.equal(readFileSync(join(env.cwd, MARKER), "utf8"), "one tool effect\n");
		// Save an existing nonempty draft before clicking Try again.
		const savedDraft = await saveDraft(sessionDir, 0, { text: "draft before retry", images: [], comments: [] }, env.home);
		assert.equal(savedDraft.kind, "saved");

		const inspected = service.inspect({ sessionId });
		assert.equal(inspected.asked.length, 2);
		assert.ok(inspected.tryAgain);
		assert.equal(inspected.tryAgain.n, 1);
		assert.equal(inspected.tryAgain.text, Q);

		done = waitSettled();
		const retried = await service.tryAgain({
			sessionId,
			n: inspected.tryAgain.n,
			draftVersion: savedDraft.version,
			expectedText: inspected.tryAgain.text,
			expectedCount: inspected.askedCount,
			expectedTranscriptSha: inspected.transcriptSha,
		});
		assert.equal(retried.kind, "started");
		await done;

		assert.equal(fake.requests.length, 4);
		assert.equal(readFileSync(join(env.cwd, MARKER), "utf8"), "one tool effect\n");
		assert.equal(readDraft(sessionDir, env.home).text, "draft before retry");
		assert.deepEqual(listStoredImages(sessionDir), ["0001.png", "0002.png"]);
	}

	// Failed resend path: restores rewound prompt + original ImageReference while preserving nonempty draft!
	{
		const env = makeEnv(t);
		const fake = await startFixtureServer(t, env.cwd, ["text", "tool", "error"]);
		const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, fake.url);
		const sessionDir = join(env.home, "sessions", sessionId);

		let done = waitSettled();
		workspace.submit({ sessionId, content: { text: PREFIX, images: [], comments: [] } });
		await done;
		const ref = storeImage(sessionDir, "pixel.png", PNG, env.home);
		done = waitSettled();
		workspace.submit({ sessionId, content: { text: Q, images: [ref], comments: [] } });
		await done;

		const savedDraft = await saveDraft(sessionDir, 0, { text: "existing nonempty draft", images: [], comments: [] }, env.home);
		assert.equal(savedDraft.kind, "saved");

		const failingService = new HistoryActionsService(
			createHostForWorkspace(workspace, env.home, {
				submitTurn: () => {
					throw new Error("missing credentials before resend");
				},
			}),
		);
		const inspected = failingService.inspect({ sessionId });
		const res = await failingService.tryAgain({
			sessionId,
			n: 1,
			draftVersion: savedDraft.version,
			expectedText: Q,
			expectedCount: inspected.askedCount,
			expectedTranscriptSha: inspected.transcriptSha,
		});
		assert.equal(res.kind, "send_failed");
		assert.match(res.error, /missing credentials/);
		assert.ok(res.draft);
		assert.equal(res.draft.text, `${Q}\n\nexisting nonempty draft`);
		assert.equal(res.draft.images.length, 1);
		assert.equal(res.draft.images[0].hash, PNG_SHA);
		// Verify restored ImageReference is actually readable by attachedImages().
		const parts = attachedImages(sessionDir, res.draft.images, env.home);
		assert.equal(parts.length, 1);
		assert.ok(parts[0].image_url.includes(PNG.toString("base64")));
		// Workspace file remained untouched.
		assert.equal(readFileSync(join(env.cwd, MARKER), "utf8"), "one tool effect\n");
	}
});

test("HistoryActionsService rewind merges nonempty draft + original image ref, respects folder overlap, and branch opens new tab", async (t) => {
	const env = makeEnv(t);
	const fake = await startFixtureServer(t, env.cwd, ["text", "tool", "last"]);
	const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, fake.url);
	const sessionDir = join(env.home, "sessions", sessionId);

	let done = waitSettled();
	workspace.submit({ sessionId, content: { text: PREFIX, images: [], comments: [] } });
	await done;
	const ref = storeImage(sessionDir, "pixel.png", PNG, env.home);
	done = waitSettled();
	workspace.submit({ sessionId, content: { text: Q, images: [ref], comments: [] } });
	await done;

	// Folder overlap guard: another running session in child directory blocks file revert but allows conversation-only.
	const childDir = join(env.cwd, "sub");
	mkdirSync(childDir, { recursive: true });
	const busyHostService = new HistoryActionsService(
		createHostForWorkspace(workspace, env.home, {
			runningWorkdirs: () => [childDir],
		}),
	);
	const overlapPreview = await busyHostService.rewindPreview({ sessionId, n: 1 });
	assert.equal(overlapPreview.canRevertFiles, false);
	assert.equal(overlapPreview.canRevertConversation, true);
	assert.match(overlapPreview.off, /Another conversation is working in this folder/);
	await assert.rejects(() => busyHostService.rewind({ sessionId, n: 1, what: "both" }), /Another conversation is working in this folder/);

	// Branch at reply 0 opens new tab without modifying source session.
	const service = new HistoryActionsService(createHostForWorkspace(workspace, env.home));
	const sourceTranscriptBefore = readFileSync(join(sessionDir, "transcript.json"));
	const branched = await service.branch({ sessionId, n: 0 });
	assert.notEqual(branched.sessionId, sessionId);
	assert.equal(branched.view.session.meter.sessionId, branched.sessionId);
	assert.deepEqual(
		branched.view.session.entries.filter((e) => e.kind === "user" || e.kind === "assistant").map((e) => [e.kind, e.text]),
		[["user", PREFIX], ["assistant", FIRST]],
	);
	assert.deepEqual(readFileSync(join(sessionDir, "transcript.json")), sourceTranscriptBefore);

	// Switch back to source session, write nonempty draft "DraftTail", then rewind "both" at message 1.
	workspace.openSession(sessionId);
	const savedDraft = await saveDraft(sessionDir, 0, { text: "DraftTail", images: [], comments: [] }, env.home);
	assert.equal(savedDraft.kind, "saved");
	const rewound = await service.rewind({ sessionId, n: 1, what: "both", draftVersion: savedDraft.version });
	assert.equal(rewound.conversation, true);
	assert.equal(rewound.fileCount, 1);
	assert.equal(existsSync(join(env.cwd, MARKER)), false);
	assert.ok(rewound.draft);
	assert.equal(rewound.draft.text, `${Q}\n\nDraftTail`);
	assert.equal(rewound.draft.images.length, 1);
	assert.equal(rewound.draft.images[0].hash, PNG_SHA);
	assert.deepEqual(
		rewound.view.session.entries.filter((e) => e.kind === "user" || e.kind === "assistant").map((e) => [e.kind, e.text]),
		[["user", PREFIX], ["assistant", FIRST]],
	);
});

test("workspace.historyActionsHost tryAgain awaits real admission and restores original prompt+image ahead of private draft on async lock loss", async (t) => {
	const env = makeEnv(t);
	const fake = await startFixtureServer(t, env.cwd, ["text", "tool", "error", "last"]);
	const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, fake.url);
	const sessionDir = join(env.home, "sessions", sessionId);

	let done = waitSettled();
	workspace.submit({ sessionId, content: { text: PREFIX, images: [], comments: [] } });
	await done;

	const qPic = storeImage(sessionDir, "orig.png", PNG, env.home);
	done = waitSettled();
	workspace.submit({ sessionId, content: { text: Q, images: [qPic], comments: [] } });
	await done;
	assert.equal(fake.requests.length, 3);
	assert.equal(readFileSync(join(env.cwd, MARKER), "utf8"), "one tool effect\n");

	// Create a distinct private draft + distinct private PNG in composer before clicking Try again.
	const PNG2 = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
		"base64",
	);
	const privatePic = storeImage(sessionDir, "private.png", PNG2, env.home);
	const savedDraft = await saveDraft(
		sessionDir,
		0,
		{ text: "private draft text", images: [privatePic], comments: [] },
		env.home,
	);
	assert.equal(savedDraft.kind, "saved");

	// Wrap the real workspace.historyActionsHost() so session.lock is held by an external lock holder
	// immediately after rewind completes and before startAndAwaitAdmission acquires the lock.
	const realHost = workspace.historyActionsHost();
	const lockPath = join(sessionDir, ".state", "session.lock");
	const service = new HistoryActionsService({
		...realHost,
		submitTurn: async (id, content) => {
			await withFileLock(
				lockPath,
				async () => {
					await realHost.submitTurn(id, content);
				},
				{ nonBlocking: true },
			);
		},
	});

	const inspected = service.inspect({ sessionId });
	const res = await service.tryAgain({
		sessionId,
		n: 1,
		draftVersion: savedDraft.version,
		expectedText: Q,
		expectedCount: inspected.askedCount,
		expectedTranscriptSha: inspected.transcriptSha,
	});

	assert.equal(res.kind, "send_failed");
	assert.match(res.error, /already running|another FreeHandTS process/i);
	assert.equal(fake.requests.length, 3);
	assert.equal(readFileSync(join(env.cwd, MARKER), "utf8"), "one tool effect\n");
	assert.deepEqual(res.view.followUps ?? [], []);
	assert.equal(res.view.running, null);
	assert.ok(res.draft);
	assert.equal(res.draft.text, `${Q}\n\nprivate draft text`);
	assert.equal(res.draft.images.length, 2);
	assert.equal(res.draft.images[0].hash, PNG_SHA);
	assert.equal(res.draft.images[1].hash, privatePic.hash);
	assert.equal(res.draft.images[1].name, "private.png");
	assert.equal(readDraft(sessionDir, env.home).text, `${Q}\n\nprivate draft text`);
});

test("HistoryActionsService line-aware rewind preserves disjoint edits, guards stale preview, forces conflict, and puts back across fresh session open", async (t) => {
	const env = makeEnv(t);
	const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join("");
	writeFileSync(join(env.cwd, "story.txt"), lines, "utf8");
	writeFileSync(join(env.cwd, "conflict.txt"), "orig\n", "utf8");

	const requests = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
		const step = requests.length - 1;
		const output = step === 0
			? {
					type: "function_call",
					call_id: "call_line_aware",
					name: "bash",
					arguments: JSON.stringify({
						command: "python3 -c 's=open(\"story.txt\").read().replace(\"line 1\\n\",\"agent 1\\n\"); open(\"story.txt\",\"w\").write(s); open(\"conflict.txt\",\"w\").write(\"agent-conflict\\n\")'",
						description: "Edit story and conflict",
						timeout_s: 10,
					}),
			  }
			: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: `Reply-${step}` }],
			  };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(
			`event: response.completed\ndata: ${JSON.stringify({
				type: "response.completed",
				response: { id: `resp_${step}`, model: "fake", status: "completed", output: [output], usage: { input_tokens: 40, output_tokens: 4 } },
			})}\n\n`,
		);
		res.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(() => resolve())));
	const url = `http://127.0.0.1:${server.address().port}`;

	const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, url);
	const service = new HistoryActionsService(createHostForWorkspace(workspace, env.home));

	let done = waitSettled();
	workspace.submit({ sessionId, content: { text: "Edit both files", images: [], comments: [] } });
	await done;

	// Disjoint user edit to story.txt + conflicting user edit to conflict.txt.
	writeFileSync(
		join(env.cwd, "story.txt"),
		readFileSync(join(env.cwd, "story.txt"), "utf8").replace("line 8\n", "user 8\n"),
	);
	writeFileSync(join(env.cwd, "conflict.txt"), "human-v1\n");

	const preview = await service.rewindPreview({ sessionId, n: 0 });
	assert.equal(preview.canRevertFiles, true);
	assert.equal(preview.off, null);
	assert.deepEqual(preview.conflicts, ["conflict.txt"]);
	assert.ok(preview.previewToken);
	const byPath = new Map(preview.files.map((f) => [f.path, f]));
	assert.equal(byPath.get("story.txt")?.kept, true);
	assert.equal(byPath.get("story.txt")?.conflict, false);
	assert.equal(byPath.get("conflict.txt")?.conflict, true);

	// Unforced rewind refuses cleanly.
	await assert.rejects(() => service.rewind({ sessionId, n: 0, what: "code" }), /changed after the agent edited it/);
	assert.equal(readFileSync(join(env.cwd, "conflict.txt"), "utf8"), "human-v1\n");

	// Post-preview edit invalidates the old previewToken.
	writeFileSync(join(env.cwd, "conflict.txt"), "human-v2\n");
	await assert.rejects(
		() => service.rewind({ sessionId, n: 0, what: "code", force: true, expectedPreviewToken: preview.previewToken }),
		/Files changed since the preview was loaded/,
	);
	assert.equal(readFileSync(join(env.cwd, "conflict.txt"), "utf8"), "human-v2\n");

	// Fresh preview + explicit force reverts story.txt line 1 (keeping user 8) and overwrites conflict.txt.
	const freshPreview = await service.rewindPreview({ sessionId, n: 0 });
	const rewound = await service.rewind({
		sessionId,
		n: 0,
		what: "code",
		force: true,
		expectedPreviewToken: freshPreview.previewToken,
	});
	assert.deepEqual(rewound.overwritten, ["conflict.txt"]);
	assert.equal(readFileSync(join(env.cwd, "story.txt"), "utf8"), lines.replace("line 8\n", "user 8\n"));
	assert.equal(readFileSync(join(env.cwd, "conflict.txt"), "utf8"), "orig\n");
	assert.deepEqual(service.inspect({ sessionId }).overwrittenPaths, ["conflict.txt"]);

	// Folder-busy guard blocks putBack while another conversation is running in the same workspace.
	const busyService = new HistoryActionsService(
		createHostForWorkspace(workspace, env.home, { runningWorkdirs: () => [env.cwd] }),
	);
	await assert.rejects(() => busyService.putBack({ sessionId }), /Another conversation is working in this folder/);
	assert.equal(readFileSync(join(env.cwd, "conflict.txt"), "utf8"), "orig\n");

	// Post-revert overlapping edit blocks putBack cleanly and retains overwrittenPaths!
	writeFileSync(join(env.cwd, "conflict.txt"), "edited-after-revert\n");
	await assert.rejects(() => service.putBack({ sessionId }), /changed after the forced revert/);
	assert.equal(readFileSync(join(env.cwd, "conflict.txt"), "utf8"), "edited-after-revert\n");
	assert.deepEqual(service.inspect({ sessionId }).overwrittenPaths, ["conflict.txt"]);

	// Once baseline is restored, putBack works across fresh FreehandSession.open() calls, restores human-v2, and clears overwrittenPaths!
	writeFileSync(join(env.cwd, "conflict.txt"), "orig\n");
	const restored = await service.putBack({ sessionId });
	assert.deepEqual(restored.files.map((f) => f.path), ["conflict.txt"]);
	assert.equal(readFileSync(join(env.cwd, "conflict.txt"), "utf8"), "human-v2\n");
	assert.equal(readFileSync(join(env.cwd, "story.txt"), "utf8"), lines.replace("line 8\n", "user 8\n"));
	assert.deepEqual(service.inspect({ sessionId }).overwrittenPaths, []);

	// Repeated putBack rejects cleanly.
	await assert.rejects(() => service.putBack({ sessionId }), /no overwritten changes/i);
});

test("HistoryActionsService keeps inspect, preview, rewind, and branch aligned after a headless turn", async (t) => {
	const env = makeEnv(t);
	const PNG_SECOND = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
		"base64",
	);
	const PNG_SECOND_SHA = createHash("sha256").update(PNG_SECOND).digest("hex");

	const steps = [
		{ kind: "tool", command: "printf 'v1\\n' > app.txt", description: "Write v1" },
		{ kind: "text", text: "Turn 0 done." },
		{ kind: "tool", command: "printf 'v2\\n' > app.txt", description: "Write v2" },
		{ kind: "text", text: "Turn 1 done." },
		{ kind: "tool", command: "printf 'v3\\n' > cli.txt", description: "Write headless file" },
		{ kind: "text", text: "Turn 2 headless done." },
	];
	let stepIdx = 0;
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
		if (typeof body.instructions === "string" && body.instructions.startsWith("You name conversations.")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "resp_title",
					model: "fake",
					status: "completed",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Mixed Session" }] }],
					usage: { input_tokens: 10, output_tokens: 2 },
				}),
			);
			return;
		}
		const step = steps[stepIdx++] ?? { kind: "text", text: "Done." };
		const output = step.kind === "tool"
			? {
					type: "function_call",
					call_id: `call_desk_mix_${stepIdx}`,
					name: "bash",
					arguments: JSON.stringify({ command: step.command, description: step.description, timeout_s: 10 }),
			  }
			: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: step.text }],
			  };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(
			`event: response.completed\ndata: ${JSON.stringify({
				type: "response.completed",
				response: { id: `resp_desk_mix_${stepIdx}`, model: "fake", status: "completed", output: [output], usage: { input_tokens: 40, output_tokens: 4 } },
			})}\n\n`,
		);
		res.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(() => resolve())));
	const url = `http://127.0.0.1:${server.address().port}`;

	const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, url);
	const service = new HistoryActionsService(createHostForWorkspace(workspace, env.home));
	const sessionDir = join(env.home, "sessions", sessionId);

	const ref0 = storeImage(sessionDir, "first.png", PNG, env.home);
	let done = waitSettled();
	workspace.submit({ sessionId, content: { text: "Desktop turn 0", images: [ref0], comments: [] } });
	await done;
	assert.equal(readFileSync(join(env.cwd, "app.txt"), "utf8"), "v1\n");

	const ref1 = storeImage(sessionDir, "second.png", PNG_SECOND, env.home);
	done = waitSettled();
	workspace.submit({ sessionId, content: { text: "Desktop turn 1", images: [ref1], comments: [] } });
	await done;
	assert.equal(readFileSync(join(env.cwd, "app.txt"), "utf8"), "v2\n");

	// Continue the session with a headless turn that writes journal.jsonl without messages.json.
	const headlessAgent = new Agent({
		sessionDir,
		homeDir: env.home,
		bashExecutor: createBashExecutor(sessionSandboxConfig(sessionDir, env.home)),
		logToStderr: false,
		steerable: false,
	});
	headlessAgent.start();
	const headlessResult = await headlessAgent.submit("Headless turn 2", [], true, { headless: true });
	assert.equal(headlessResult.status, "replied");
	assert.equal(readFileSync(join(env.cwd, "cli.txt"), "utf8"), "v3\n");

	const inspected = service.inspect({ sessionId });
	assert.equal(inspected.asked.length, 3);
	assert.equal(inspected.asked[0].hasCheckpoint, true);
	assert.deepEqual(inspected.asked[0].pictures, ["0001.png"]);
	assert.equal(inspected.asked[1].hasCheckpoint, true);
	assert.deepEqual(inspected.asked[1].pictures, ["0002.png"]);
	assert.equal(inspected.asked[2].hasCheckpoint, false);
	assert.deepEqual(inspected.asked[2].pictures, []);

	const previewHeadless = await service.rewindPreview({ sessionId, n: 2 });
	assert.equal(previewHeadless.canRevertConversation, true);
	assert.equal(previewHeadless.canRevertFiles, false);
	assert.match(previewHeadless.off, /No saved file checkpoint/);

	const branched = await service.branch({ sessionId, n: 1 });
	const branchedDir = join(env.home, "sessions", branched.sessionId);
	assert.equal(readMessageRecords(branchedDir).length, 2);

	workspace.openSession(sessionId);
	const rewound = await service.rewind({ sessionId, n: 1, what: "both" });
	assert.equal(rewound.conversation, true);
	assert.equal(readFileSync(join(env.cwd, "app.txt"), "utf8"), "v1\n");
	assert.equal(readFileSync(join(env.cwd, "cli.txt"), "utf8"), "v3\n");
	assert.ok(rewound.draft);
	assert.equal(rewound.draft.text, "Desktop turn 1");
	assert.equal(rewound.draft.images.length, 1);
	assert.equal(rewound.draft.images[0].hash, PNG_SECOND_SHA);
	assert.equal(readMessageRecords(sessionDir).length, 1);
});

test("HistoryActionsService preserves shared shell and identical-text queued follow-up, and rejects removed edited turns before mutating", async (t) => {
	// Part 1: shared shell substring and identical-text queued follow-up stay intact across rewind and branch.
	{
		const env = makeEnv(t);
		const steps = [
			{ kind: "tool", command: "printf 'step0\\n' > step0.txt", description: "Step 0" },
			{ kind: "text", text: "Turn 0 reply after queued follow-up." },
			{ kind: "text", text: "Turn 1 reply." },
		];
		let stepIdx = 0;
		const server = createServer(async (req, res) => {
			for await (const _chunk of req) { /* drain */ }
			const step = steps[stepIdx++] ?? { kind: "text", text: "Done." };
			const output = step.kind === "tool"
				? {
						type: "function_call",
						call_id: `call_desk_q_${stepIdx}`,
						name: "bash",
						arguments: JSON.stringify({ command: step.command, description: step.description, timeout_s: 10 }),
				  }
				: {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: step.text }],
				  };
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: response.completed\ndata: ${JSON.stringify({
					type: "response.completed",
					response: { id: `resp_desk_q_${stepIdx}`, model: "fake", status: "completed", output: [output], usage: { input_tokens: 40, output_tokens: 4 } },
				})}\n\n`,
			);
			res.end();
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise((resolve) => server.close(() => resolve())));
		const url = `http://127.0.0.1:${server.address().port}`;

		const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, url);
		const service = new HistoryActionsService(createHostForWorkspace(workspace, env.home));
		const sessionDir = join(env.home, "sessions", sessionId);

		const openSession = workspace.workbenchSession(sessionId).open();
		let queuedDelivered = false;
		for await (const ev of openSession.submitStream("Investigate failure")) {
			if (ev.type === "tool_start" && !queuedDelivered) {
				openSession.queueFollowUp("tests/auth.py::test_login");
			}
			if (ev.type === "delivered") queuedDelivered = true;
		}
		assert.equal(queuedDelivered, true);
		await openSession.addSharedShellOutput("pytest -q", "FAILED tests/auth.py::test_login\n", 1);
		const beforeTurn1 = readTranscriptItems(sessionDir).length;

		let done = waitSettled();
		workspace.submit({ sessionId, content: { text: "tests/auth.py::test_login", images: [], comments: [] } });
		await done;

		const branched = await service.branch({ sessionId, n: 0 });
		const branchedItems = readTranscriptItems(join(env.home, "sessions", branched.sessionId));
		assert.equal(branchedItems.length, beforeTurn1);
		assert.ok(JSON.stringify(branchedItems).includes("I ran this command myself"));
		assert.ok(JSON.stringify(branchedItems).includes("Turn 0 reply after queued follow-up."));

		workspace.openSession(sessionId);
		const rewound = await service.rewind({ sessionId, n: 1, what: "conversation" });
		assert.equal(rewound.conversation, true);
		assert.equal(rewound.draft?.text, "tests/auth.py::test_login");
		const afterRewind = readTranscriptItems(sessionDir);
		assert.equal(afterRewind.length, beforeTurn1);
		assert.ok(JSON.stringify(afterRewind).includes("I ran this command myself"));
		assert.ok(JSON.stringify(afterRewind).includes("Turn 0 reply after queued follow-up."));
	}

	// Part 2: edited transcript pruning an earlier duplicate turn rejects removed turn before mutating files,
	// history, or creating a branch, while allowing rewind of the unique surviving duplicate turn.
	{
		const env = makeEnv(t);
		const steps = [
			{ kind: "tool", command: "printf 'ok\\n' > setup.txt", description: "Setup" },
			{ kind: "text", text: "Setup done." },
			{ kind: "tool", command: "printf 'fail\\n' > test.log", description: "Fail" },
			{ kind: "text", text: "Tests failed." },
			{ kind: "tool", command: "printf 'patched\\n' > app.ts", description: "Patch" },
			{ kind: "text", text: "Patch applied." },
			{ kind: "tool", command: "printf 'pass\\n' > test.log", description: "Pass" },
			{ kind: "text", text: "Tests passed." },
		];
		let stepIdx = 0;
		const server = createServer(async (req, res) => {
			for await (const _chunk of req) { /* drain */ }
			const step = steps[stepIdx++] ?? { kind: "text", text: "Done." };
			const output = step.kind === "tool"
				? {
						type: "function_call",
						call_id: `call_desk_edit_${stepIdx}`,
						name: "bash",
						arguments: JSON.stringify({ command: step.command, description: step.description, timeout_s: 10 }),
				  }
				: {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: step.text }],
				  };
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: response.completed\ndata: ${JSON.stringify({
					type: "response.completed",
					response: { id: `resp_desk_edit_${stepIdx}`, model: "fake", status: "completed", output: [output], usage: { input_tokens: 40, output_tokens: 4 } },
				})}\n\n`,
			);
			res.end();
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(() => new Promise((resolve) => server.close(() => resolve())));
		const url = `http://127.0.0.1:${server.address().port}`;

		const { workspace, sessionId, waitSettled } = await setupWorkspace(t, env, url);
		const service = new HistoryActionsService(createHostForWorkspace(workspace, env.home));
		const sessionDir = join(env.home, "sessions", sessionId);

		for (const prompt of ["fix setup", "run tests", "apply patch", "run tests"]) {
			const done = waitSettled();
			workspace.submit({ sessionId, content: { text: prompt, images: [], comments: [] } });
			await done;
		}

		const recs = readMessageRecords(sessionDir);
		const fullItems = readTranscriptItems(sessionDir);
		const editedItems = [...fullItems.slice(0, recs[1].items), ...fullItems.slice(recs[2].items)];
		writeFileSync(join(sessionDir, "transcript.json"), `${JSON.stringify({ items: editedItems }, null, 1)}\n`, "utf8");

		const transcriptBefore = readFileSync(join(sessionDir, "transcript.json"));
		const messagesBefore = readFileSync(join(sessionDir, "messages.json"));
		const sessionsBefore = readdirSync(join(env.home, "sessions")).sort();

		const preview1 = await service.rewindPreview({ sessionId, n: 1 });
		assert.equal(preview1.canRevertConversation, false);

		await assert.rejects(() => service.branch({ sessionId, n: 0 }), /took the next message out of the transcript/);
		await assert.rejects(() => service.rewind({ sessionId, n: 1, what: "both" }), /took this message out of the transcript/);
		assert.equal(readFileSync(join(env.cwd, "app.ts"), "utf8"), "patched\n");
		assert.deepEqual(readFileSync(join(sessionDir, "transcript.json")), transcriptBefore);
		assert.deepEqual(readFileSync(join(sessionDir, "messages.json")), messagesBefore);
		assert.deepEqual(readdirSync(join(env.home, "sessions")).sort(), sessionsBefore);

		const preview3 = await service.rewindPreview({ sessionId, n: 3 });
		assert.equal(preview3.canRevertConversation, true);
		const rewound3 = await service.rewind({ sessionId, n: 3, what: "conversation" });
		assert.equal(rewound3.conversation, true);
		assert.equal(rewound3.draft?.text, "run tests");
		assert.ok(JSON.stringify(readTranscriptItems(sessionDir)).includes("apply patch"));
		assert.ok(!JSON.stringify(readTranscriptItems(sessionDir)).includes("Tests passed."));
	}
});
