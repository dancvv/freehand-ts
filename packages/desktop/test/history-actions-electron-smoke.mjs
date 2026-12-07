import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import electronPath from "electron";
import { build } from "esbuild";
import { _electron as electron } from "playwright-core";
import { expect } from "@playwright/test";
import { saveSetting, setFolderTrust } from "@freehandts/host";
import { listStoredImages } from "@freehandts/sdk";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-history-electron-smoke-")));
const cwd = join(root, "project");
const home = join(root, "home");
const profile = join(root, "profile");
const harnessDir = join(root, "harness");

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

function git(dir, ...args) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
	execFileSync(
		"git",
		["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
		{ cwd: dir, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" },
	);
}

mkdirSync(cwd, { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(harnessDir, { recursive: true });
git(cwd, "init", "-q");
writeFileSync(join(cwd, "README.md"), "# electron history smoke\n", "utf8");
git(cwd, "add", "README.md");
git(cwd, "commit", "-qm", "initial");

// Scripted sequence:
// 0: Q-first -> Answer-first
// 1: Q-second-with-picture -> bash writes alpha-marker-file
// 2: after bash -> 401 error (produces both retryFailureId & Try again)
// 3: Try again resend -> Answer-second (chat-only retry: alpha-marker-file already existed before C2)
// 4: Branch-only-question -> Branch-only-answer
// 5: Turn with bash creating beta-file -> tool
// 6: after beta bash -> Beta-done
// 7: Turn with bash editing notes.txt (line 1) & conflict.txt -> tool
// 8: after line-aware bash -> Merge-done
const actions = ["text", "tool", "error", "last", "branch", "beta-tool", "beta-done", "merge-tool", "merge-done"];
const requests = [];
const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
	const step = requests.length;
	requests.push(body);
	const action = actions[step] ?? "branch";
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
				arguments: JSON.stringify({ command: `printf 'one tool effect\\n' >> ${MARKER}`, description: "Write marker", timeout_s: 5 }),
		  }
		: action === "beta-tool"
			? {
					type: "function_call",
					call_id: `call_${step}`,
					name: "bash",
					arguments: JSON.stringify({ command: "printf 'beta effect\\n' > beta-file", description: "Write beta", timeout_s: 5 }),
			  }
			: action === "merge-tool"
				? {
						type: "function_call",
						call_id: `call_${step}`,
						name: "bash",
						arguments: JSON.stringify({
							command: "python3 -c 's=open(\"notes.txt\").read().replace(\"line 1\\n\",\"agent 1\\n\"); open(\"notes.txt\",\"w\").write(s); open(\"conflict.txt\",\"w\").write(\"agent-conflict\\n\")'",
							description: "Edit notes and conflict",
							timeout_s: 10,
						}),
				  }
				: {
						type: "message",
						role: "assistant",
						content: [{
							type: "output_text",
							text: action === "text"
								? FIRST
								: action === "last"
									? LAST
									: action === "beta-done"
										? "Beta-done"
										: action === "merge-done"
											? "Merge-done"
											: "Branch-only-answer",
						}],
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
const apiUrl = `http://127.0.0.1:${server.address().port}`;

await setFolderTrust(cwd, true, home);
await saveSetting("provider", "openai-responses", home);
await saveSetting("model", "gpt-6.1-sol", home);
await saveSetting("api_base", apiUrl, home);
await saveSetting("api_key_env", "FH_LOCAL_TEST_KEY", home);
await saveSetting("progress_updates", false, home);
await saveSetting("sandbox", "host", home);

// Build a minimal Electron harness that mounts the ACTUAL production modules:
// - dist/history-actions-main.js
// - dist/history-actions-preload.js
// - dist/history-actions-renderer.js
// - dist/turn-activity.js
// - dist/composer-editor.js
// - dist/workspace.js
const distPath = (name) => join(desktopDir, "dist", name);

writeFileSync(
	join(harnessDir, "preload-entry.ts"),
	`import { contextBridge, ipcRenderer } from "electron";
import { createHistoryActionsBridge } from ${JSON.stringify(distPath("history-actions-preload.js"))};
contextBridge.exposeInMainWorld("freehand", {
	...createHistoryActionsBridge(ipcRenderer),
	view: () => ipcRenderer.invoke("view"),
	newSession: (project) => ipcRenderer.invoke("new-session", project),
	openSession: (id) => ipcRenderer.invoke("open-session", id),
	saveDraft: (req) => ipcRenderer.invoke("save-draft", req),
	addImage: (req) => ipcRenderer.invoke("add-image", req),
	submit: (req) => ipcRenderer.invoke("submit", req),
	retryReply: (req) => ipcRenderer.invoke("retry-reply", req),
	onUpdate: (listener) => {
		const receive = (_event, update) => listener(update);
		ipcRenderer.on("update", receive);
		return () => ipcRenderer.off("update", receive);
	},
});
`,
	"utf8",
);

writeFileSync(
	join(harnessDir, "renderer-entry.ts"),
	`import { bindHistoryActions } from ${JSON.stringify(distPath("history-actions-renderer.js"))};
import { TurnActivity } from ${JSON.stringify(distPath("turn-activity.js"))};

const api = (window as unknown as { freehand: Record<string, (...args: unknown[]) => unknown> }).freehand;
const timeline = document.getElementById("timeline") as HTMLElement;
const form = document.getElementById("composer") as HTMLFormElement;
const prompt = document.getElementById("prompt") as HTMLTextAreaElement;
const chips = document.getElementById("composer-chips") as HTMLElement;
const notice = document.getElementById("notice") as HTMLElement;
const sessionLabel = document.getElementById("session-id") as HTMLElement;

interface DraftState {
	text: string;
	images: readonly { hash: string; name: string }[];
	comments: readonly unknown[];
	version: number;
}

let view: {
	session: {
		meter: { sessionId: string };
		draft?: DraftState;
		entries: readonly { kind: string; text?: string; command?: string; status?: string }[];
		retryFailureId?: string;
	} | null;
	running: unknown;
} = { session: null, running: null };

let draftSessionId: string | null = null;
let draftVersion = 0;
let draftImages: readonly { hash: string; name: string }[] = [];
let draftComments: readonly unknown[] = [];
let draftDirty = false;

function paintChips() {
	chips.replaceChildren(
		...draftImages.map((img) => {
			const span = document.createElement("span");
			span.className = "chip";
			span.textContent = img.name;
			return span;
		}),
	);
}

function selectDraft(sessionId: string | null, draft?: DraftState) {
	if (sessionId === draftSessionId && (draftDirty || draftVersion >= (draft?.version ?? 0))) return;
	draftSessionId = sessionId;
	draftVersion = draft?.version ?? 0;
	prompt.value = draft?.text ?? "";
	draftImages = draft?.images ?? [];
	draftComments = draft?.comments ?? [];
	draftDirty = false;
	paintChips();
}

async function flushDraft(): Promise<void> {
	if (!draftSessionId || !draftDirty) return;
	const res = (await api["saveDraft"]!({
		sessionId: draftSessionId,
		version: draftVersion,
		content: { text: prompt.value, images: draftImages, comments: draftComments },
	})) as { ok: boolean; data?: { kind: string; version?: number; current?: DraftState } };
	if (res.ok && res.data?.kind === "saved" && typeof res.data.version === "number") {
		draftVersion = res.data.version;
		draftDirty = false;
	}
}

prompt.addEventListener("input", () => { draftDirty = true; });

const activity = new TurnActivity(form);

const historyActions = bindHistoryActions({
	bridge: api as never,
	getSessionId: () => view.session?.meter.sessionId ?? null,
	getDraftVersion: () => draftVersion,
	flushDraft,
	applyView: (next) => render(next as typeof view),
	applyDraft: (sessionId, draft) => selectDraft(sessionId, draft as DraftState),
	focusComposer: () => prompt.focus(),
	onError: (msg) => { notice.textContent = msg; },
	onNoticeClear: () => { notice.textContent = ""; },
});

function render(next: typeof view) {
	view = next;
	const session = next.session;
	sessionLabel.textContent = session?.meter.sessionId ?? "";
	const entries = session?.entries ?? [];
	const last = entries[entries.length - 1];
	const nodes: HTMLElement[] = entries.map((entry) => {
		if (entry.kind === "user") {
			const el = document.createElement("article");
			el.className = "message user";
			const p = document.createElement("p");
			p.className = "message-text";
			p.textContent = entry.text ?? "";
			el.append(p);
			return el;
		}
		if (entry.kind === "assistant") {
			const el = document.createElement("article");
			el.className = "message assistant";
			const div = document.createElement("div");
			div.className = "message-text";
			div.textContent = entry.text ?? "";
			el.append(div);
			return el;
		}
		if (entry.kind === "failure") {
			const isLatest = session && !next.running && entry === last;
			return activity.failure(
				entry.text ?? "",
				Boolean(isLatest),
				isLatest && session?.retryFailureId
					? () => void api["retryReply"]!({ sessionId: session.meter.sessionId, failureId: session.retryFailureId })
					: undefined,
			);
		}
		const p = document.createElement("p");
		p.className = "note";
		p.textContent = entry.text ?? entry.command ?? "";
		return p;
	});
	timeline.replaceChildren(...nodes);
	selectDraft(session?.meter.sessionId ?? null, session?.draft);
	historyActions.sync({
		sessionId: session?.meter.sessionId ?? null,
		running: next.running !== null,
		externalLocked: false,
		timeline,
		entryNodes: nodes,
	});
}

(api["onUpdate"] as (cb: (u: { change: { kind: string; view?: typeof view } }) => void) => void)((update) => {
	if (update.change.kind === "settled" && update.change.view) render(update.change.view);
});

(window as unknown as Record<string, unknown>)["__smoke"] = {
	renderFromMain: async () => {
		const r = (await api["view"]!()) as { ok: boolean; data: typeof view };
		if (r.ok) render(r.data);
		return r.data;
	},
	openSession: async (id: string) => {
		const r = (await api["openSession"]!(id)) as { ok: boolean; data: typeof view };
		if (r.ok) render(r.data);
		return r.data;
	},
	getView: () => view,
	flushDraft,
	getDraftImages: () => draftImages,
};

void (async () => {
	const r = (await api["view"]!()) as { ok: boolean; data: typeof view };
	if (r.ok) render(r.data);
})();
`,
	"utf8",
);

await build({
	entryPoints: [join(harnessDir, "preload-entry.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["electron"],
	outfile: join(harnessDir, "preload.cjs"),
});
await build({
	entryPoints: [join(harnessDir, "renderer-entry.ts")],
	bundle: true,
	platform: "browser",
	format: "esm",
	outfile: join(harnessDir, "renderer.bundle.js"),
});

writeFileSync(
	join(harnessDir, "index.html"),
	`<!doctype html>
<html>
<head><meta charset="utf-8"><title>History Actions Smoke</title></head>
<body>
  <div id="session-id"></div>
  <div id="notice"></div>
  <div id="timeline"></div>
  <form id="composer">
    <div id="composer-chips"></div>
    <textarea id="prompt"></textarea>
  </form>
  <script type="module" src="./renderer.bundle.js"></script>
</body>
</html>`,
	"utf8",
);

writeFileSync(
	join(harnessDir, "package.json"),
	JSON.stringify({ name: "history-actions-smoke", private: true, type: "module", main: "./main.mjs" }),
	"utf8",
);

writeFileSync(
	join(harnessDir, "main.mjs"),
	`import { app, BrowserWindow, ipcMain } from "electron";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHistoryActions } from ${JSON.stringify(pathToFileURL(distPath("history-actions-main.js")).href)};
import { DesktopWorkspace, errorMessage } from ${JSON.stringify(pathToFileURL(distPath("workspace.js")).href)};

const userData = app.commandLine.getSwitchValue("user-data-dir");
if (userData && isAbsolute(userData)) {
	mkdirSync(userData, { recursive: true });
	app.setPath("userData", userData);
}

const home = process.env.FREEHANDTS_HOME;
const project = process.env.SMOKE_PROJECT;
let win = null;

function handle(channel, action) {
	ipcMain.handle(channel, async (_ev, value) => {
		try { return { ok: true, data: await action(value) }; }
		catch (err) { return { ok: false, error: errorMessage(err) }; }
	});
}

void app.whenReady().then(() => {
	const workspace = new DesktopWorkspace(join(app.getPath("userData"), "workspace.json"), (event) => {
		if (win && !win.webContents.isDestroyed()) win.webContents.send("update", event);
	});
	workspace.setProject(project);
	workspace.newSession(project);

	registerHistoryActions({
		handle,
		host: {
			homeDir: home,
			resolveSession: (id) => {
				const wb = workspace.workbenchSession(id);
				const preview = workspace.previewSession(id);
				return { sessionDir: join(home, "sessions", id), workdir: wb.workdir, busy: wb.busy, entries: preview.entries, open: wb.open };
			},
			runningWorkdirs: (exclude) => {
				const out = [];
				for (const rid of workspace.view().runningSessionIds) {
					if (rid === exclude) continue;
					try { out.push(workspace.workbenchSession(rid).workdir); } catch {}
				}
				return out;
			},
			openBranchedSession: (newId) => workspace.openSession(newId),
			clearSessionError: () => {},
			submitTurn: (id, content) => workspace.submit({ sessionId: id, content }),
			view: () => workspace.view(),
			withEditLock: async (fn) => await fn(),
		},
	});

	handle("view", () => workspace.view());
	handle("new-session", (p) => workspace.newSession(p));
	handle("open-session", (id) => workspace.openSession(id));
	handle("save-draft", (req) => workspace.saveDraft(req));
	handle("add-image", (req) => workspace.addImage(req));
	handle("submit", (req) => workspace.submit(req));
	handle("retry-reply", (req) => workspace.retryReply(req));

	win = new BrowserWindow({
		width: 1000,
		height: 760,
		show: false,
		webPreferences: {
			preload: join(${JSON.stringify(harnessDir)}, "preload.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	void win.loadFile(join(${JSON.stringify(harnessDir)}, "index.html"));
});
`,
	"utf8",
);

const electronApp = await electron.launch({
	executablePath: String(electronPath),
	args: [harnessDir, `--user-data-dir=${profile}`],
	timeout: 30_000,
	env: { ...process.env, FREEHANDTS_HOME: home, FH_LOCAL_TEST_KEY: "local-test-only", SMOKE_PROJECT: cwd },
});

try {
	const page = await electronApp.firstWindow();
	const initialView = await page.evaluate(() => window.__smoke.renderFromMain());
	const sid = initialView.session.meter.sessionId;
	assert.ok(sid);

	// Turn 0: Q-first -> Answer-first
	await page.evaluate(async ({ sid, text }) => {
		await window.freehand.submit({ sessionId: sid, content: { text, images: [], comments: [] } });
	}, { sid, text: PREFIX });
	await expect(page.locator(".message.assistant")).toContainText(FIRST, { timeout: 10_000 });

	// Turn 1: Q-second-with-picture + PNG -> Bash writes marker -> 401 failure
	await page.evaluate(async ({ sid, text, bytes }) => {
		const img = await window.freehand.addImage({ sessionId: sid, name: "pixel.png", bytes: new Uint8Array(bytes) });
		if (!img.ok) throw new Error(img.error);
		await window.freehand.submit({ sessionId: sid, content: { text, images: [img.data], comments: [] } });
	}, { sid, text: Q, bytes: Array.from(PNG) });

	// Wait for failure card with BOTH official "Try again" AND independently labeled "Continue failed request".
	const tryAgainBtn = page.locator('[data-history-action="try-again"]');
	const continueBtn = page.locator('[data-history-action="continue-failed"]');
	await expect(tryAgainBtn).toBeVisible({ timeout: 10_000 });
	await expect(tryAgainBtn).toHaveText("Try again");
	await expect(continueBtn).toBeVisible();
	await expect(continueBtn).toHaveText("Continue failed request");
	assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");

	// Type a nonempty draft BEFORE clicking official Try again, then click Try again!
	await page.fill("#prompt", "draft before retry");
	await tryAgainBtn.click();
	await expect(page.locator(".message.assistant").last()).toContainText(LAST, { timeout: 10_000 });
	assert.equal(requests.length, 4);
	assert.equal(readFileSync(join(cwd, MARKER), "utf8"), "one tool effect\n");
	assert.equal(await page.inputValue("#prompt"), "draft before retry");
	const retryJson = JSON.stringify(requests[3].input);
	assert.ok(retryJson.includes(PNG_BASE64));
	assert.ok(!retryJson.includes("printf 'one tool effect"));
	assert.deepEqual(listStoredImages(join(home, "sessions", sid)), ["0001.png", "0002.png"]);

	// Wait for 2 Rewind buttons and 2 "Branch in new chat" buttons!
	await expect(page.locator('[data-history-action="rewind"]')).toHaveCount(2, { timeout: 10_000 });
	await expect(page.locator('[data-history-action="branch"]')).toHaveCount(2, { timeout: 10_000 });

	// Click "Branch in new chat" on reply 0!
	const srcTranscriptBefore = readFileSync(join(home, "sessions", sid, "transcript.json"));
	await page.locator('[data-history-action="branch"]').first().click();
	await expect(page.locator("#session-id")).not.toHaveText(sid, { timeout: 10_000 });
	const childSid = await page.locator("#session-id").textContent();
	assert.ok(childSid && childSid !== sid);
	await expect(page.locator(".message.assistant")).toHaveCount(1);
	await expect(page.locator(".message.assistant").first()).toContainText(FIRST);
	assert.deepEqual(readFileSync(join(home, "sessions", sid, "transcript.json")), srcTranscriptBefore);

	// Send a turn on the child branch and verify prefix!
	await page.evaluate(async ({ childSid }) => {
		await window.freehand.submit({ sessionId: childSid, content: { text: "Branch-only-question", images: [], comments: [] } });
	}, { childSid });
	await expect(page.locator(".message.assistant").last()).toContainText("Branch-only-answer", { timeout: 10_000 });
	const branchReq = JSON.stringify(requests[4].input);
	assert.ok(branchReq.includes(PREFIX) && branchReq.includes(FIRST) && !branchReq.includes(Q) && !branchReq.includes(LAST));
	assert.deepEqual(readFileSync(join(home, "sessions", sid, "transcript.json")), srcTranscriptBefore);

	// Switch back to source session, type "DraftTail", open Rewind modal on retried question 1!
	// Because Try again was chat-only, alpha-marker-file already existed before the retried turn's checkpoint,
	// so question 1 legitimately has "No file changes to revert." and auto-selects "Conversation only".
	await page.evaluate((id) => window.__smoke.openSession(id), sid);
	await expect(page.locator('[data-history-action="rewind"]')).toHaveCount(2, { timeout: 10_000 });
	await page.fill("#prompt", "DraftTail");
	await page.locator('[data-history-action="rewind"]').nth(1).click();

	const dialog = page.locator("dialog.rewind-dialog");
	await expect(dialog).toBeVisible();
	await expect(dialog.locator(".rewind-status")).toContainText("No file changes to revert.", { timeout: 10_000 });
	await expect(dialog.locator('input[name="rewind-mode"][value="conversation"]')).toBeChecked();
	await dialog.locator(".rewind-confirm").click();
	await expect(dialog).not.toBeVisible({ timeout: 10_000 });

	// Conversation rewound to turn 0, alpha-marker-file stays, composer restored Q + DraftTail + original PNG ref!
	await expect(page.locator(".message.user")).toHaveCount(1);
	assert.equal(existsSync(join(cwd, MARKER)), true);
	assert.equal(await page.inputValue("#prompt"), `${Q}\n\nDraftTail`);
	const restoredImages = await page.evaluate(() => window.__smoke.getDraftImages());
	assert.equal(restoredImages.length, 1);
	await expect(page.locator("#composer-chips")).toContainText("0002.png");

	// Now submit a turn that creates beta-file via Bash, then test disk-safe scope preview + "Files only" ("code") mode!
	await page.evaluate(async ({ sid }) => {
		await window.freehand.submit({ sessionId: sid, content: { text: "Create beta", images: [], comments: [] } });
	}, { sid });
	await expect(page.locator(".message.assistant").last()).toContainText("Beta-done", { timeout: 10_000 });
	assert.equal(readFileSync(join(cwd, "beta-file"), "utf8"), "beta effect\n");

	await page.locator('[data-history-action="rewind"]').nth(1).click();
	await expect(dialog).toBeVisible();
	await expect(dialog.locator(".rewind-files")).toContainText("beta-file", { timeout: 10_000 });
	await expect(dialog.locator('input[name="rewind-mode"][value="both"]')).toBeEnabled();
	await expect(dialog.locator('input[name="rewind-mode"][value="conversation"]')).toBeEnabled();
	await expect(dialog.locator('input[name="rewind-mode"][value="code"]')).toBeEnabled();
	await dialog.locator('input[name="rewind-mode"][value="code"]').check();
	await dialog.locator(".rewind-confirm").click();
	await expect(dialog).not.toBeVisible({ timeout: 10_000 });
	assert.equal(existsSync(join(cwd, "beta-file")), false);
	await expect(page.locator(".message.user")).toHaveCount(2);

	// #218 Line-aware UI: disjoint "Keeps your changes", conflict "Overwrites your changes",
	// "Revert anyway" toggle, cancel path, post-preview edit refresh, explicit force + "Put them back"!
	const baseNotes = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join("");
	writeFileSync(join(cwd, "notes.txt"), baseNotes, "utf8");
	writeFileSync(join(cwd, "conflict.txt"), "base\n", "utf8");
	await page.evaluate(async ({ sid }) => {
		await window.freehand.submit({ sessionId: sid, content: { text: "Edit notes and conflict", images: [], comments: [] } });
	}, { sid });
	await expect(page.locator(".message.assistant").last()).toContainText("Merge-done", { timeout: 10_000 });

	// Disjoint user edit to notes.txt (line 8) + conflicting edit to conflict.txt.
	writeFileSync(
		join(cwd, "notes.txt"),
		readFileSync(join(cwd, "notes.txt"), "utf8").replace("line 8\n", "user 8\n"),
	);
	writeFileSync(join(cwd, "conflict.txt"), "human-conflict\n");

	await page.locator('[data-history-action="rewind"]').nth(2).click();
	await expect(dialog).toBeVisible();
	await expect(dialog.locator(".rewind-conflict")).toHaveText("Overwrites your changes", { timeout: 10_000 });
	await expect(dialog.locator(".rewind-kept")).toHaveText("Keeps your changes");
	await expect(dialog.locator(".rewind-status")).toContainText("1 file also changed after the agent edited it");
	await expect(dialog.locator(".rewind-confirm")).toHaveText("Revert anyway");
	await expect(dialog.locator(".rewind-confirm")).toHaveClass(/danger/);

	// Switching to Conversation only resets button label & danger style!
	await dialog.locator('input[name="rewind-mode"][value="conversation"]').check();
	await expect(dialog.locator(".rewind-confirm")).toHaveText("Confirm rewind");
	await expect(dialog.locator(".rewind-confirm")).not.toHaveClass(/danger/);

	// Switching to Files only restores "Revert anyway" + danger!
	await dialog.locator('input[name="rewind-mode"][value="code"]').check();
	await expect(dialog.locator(".rewind-confirm")).toHaveText("Revert anyway");
	await expect(dialog.locator(".rewind-confirm")).toHaveClass(/danger/);

	// Cancel path never modifies files.
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).not.toBeVisible();
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "human-conflict\n");

	// Re-open, edit conflict.txt AFTER preview, click "Revert anyway" -> dialog stays open, refreshes preview, does NOT overwrite!
	await page.locator('[data-history-action="rewind"]').nth(2).click();
	await expect(dialog).toBeVisible();
	await expect(dialog.locator(".rewind-confirm")).toHaveText("Revert anyway", { timeout: 10_000 });
	await dialog.locator('input[name="rewind-mode"][value="code"]').check();
	writeFileSync(join(cwd, "conflict.txt"), "human-after-preview\n");
	await dialog.locator(".rewind-confirm").click();
	await expect(dialog).toBeVisible();
	await expect(dialog.locator(".rewind-status")).toContainText("Files changed since the preview was loaded", { timeout: 10_000 });
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "human-after-preview\n");

	// Explicitly click "Revert anyway" on the refreshed preview -> preserves notes.txt user edit, overwrites conflict.txt, shows Put them back!
	await expect(dialog.locator(".rewind-confirm")).toBeEnabled({ timeout: 10_000 });
	await dialog.locator(".rewind-confirm").click();
	await expect(dialog).not.toBeVisible({ timeout: 10_000 });
	assert.equal(readFileSync(join(cwd, "notes.txt"), "utf8"), baseNotes.replace("line 8\n", "user 8\n"));
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "base\n");

	const putBackBtn = page.locator('[data-history-action="put-back"]');
	await expect(putBackBtn).toBeVisible({ timeout: 10_000 });
	await expect(putBackBtn).toHaveText("Put them back");

	// Post-revert edit to conflict.txt: clicking "Put them back" surfaces the conflict, preserves the edit, and retains the banner/backup!
	writeFileSync(join(cwd, "conflict.txt"), "edited-after-revert\n");
	await putBackBtn.click();
	await expect(page.locator("#notice")).toContainText("changed after the forced revert", { timeout: 10_000 });
	await expect(putBackBtn).toBeVisible();
	await expect(putBackBtn).toBeEnabled();
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "edited-after-revert\n");

	// After restoring the baseline, clicking the retained "Put them back" button restores human-after-preview!
	writeFileSync(join(cwd, "conflict.txt"), "base\n");
	await putBackBtn.click();
	await expect(putBackBtn).toBeHidden({ timeout: 10_000 });
	assert.equal(readFileSync(join(cwd, "conflict.txt"), "utf8"), "human-after-preview\n");
	assert.equal(readFileSync(join(cwd, "notes.txt"), "utf8"), baseNotes.replace("line 8\n", "user 8\n"));

	process.stdout.write("history-actions-electron-smoke ok\n");
} finally {
	await electronApp.close();
	await new Promise((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
}
