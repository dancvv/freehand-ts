import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildExternalEditorArgs,
	clearPlanLimitsCache,
	createSession,
	openInExternalEditor,
	readChatgptPlanLimits,
	validateExternalEditorTarget,
} from "@freehandts/host";
import { parseArtifactLinkLocation } from "../dist/project-file-path.js";
import { SidebarPlanLimitsController } from "../dist/plan-limits-ui.js";
import { readDesktopSettings, saveDefaults } from "../dist/settings.js";
import { DesktopWorkspace } from "../dist/workspace.js";

test("readChatgptPlanLimits speaks JSONL initialize/initialized -> account/read -> account/rateLimits/read with scoped buckets, caching, coalescing, and failure modes", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-limits-test-"));
	t.after(async () => {
		clearPlanLimitsCache();
		await rm(root, { recursive: true, force: true });
	});

	const countFile = join(root, "invocations.txt");
	const logFile = join(root, "requests.jsonl");
	const fakeCodexScript = join(root, "fake-codex.mjs");
	await writeFile(
		fakeCodexScript,
		`import { appendFileSync } from "node:fs";
import readline from "node:readline";
const mode = process.env.FAKE_CODEX_MODE || "ok";
const delayMs = Number(process.env.FAKE_CODEX_DELAY_MS || "0");
appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
rl.on("line", (line) => {
	if (!line.trim()) return;
	appendFileSync(${JSON.stringify(logFile)}, line + "\\n");
	const msg = JSON.parse(line);
	const respond = (payload) => {
		const write = () => process.stdout.write(JSON.stringify(payload) + "\\n");
		if (delayMs > 0) setTimeout(write, delayMs);
		else write();
	};
	if (msg.method === "initialize") {
		if (mode === "exit_after_init") {
			process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: "codex-app-server" } } }) + "\\n", () => {
				process.exit(0);
			});
			return;
		}
		respond({ id: msg.id, result: { serverInfo: { name: "codex-app-server" } } });
		return;
	}
	if (msg.method === "initialized") {
		initialized = true;
		return;
	}
	if (!initialized) {
		respond({ id: msg.id, error: { code: -32002, message: "not initialized" } });
		return;
	}
	if (mode === "hang") return;
	if (mode === "early_close") {
		process.exit(0);
	}
	if (msg.method === "account/read") {
		if (mode === "signed_out_account") {
			respond({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } });
			return;
		}
		respond({
			id: msg.id,
			result: {
				account: { type: "chatgpt", email: "alice@example.com", planType: "plus" },
			},
		});
		return;
	}
	if (msg.method === "account/rateLimits/read") {
		if (mode === "signed_out") {
			respond({ id: msg.id, error: { code: 401, message: "Unauthorized: not logged in" } });
			return;
		}
		if (mode === "signed_out_account") {
			respond({ id: msg.id, result: {} });
			return;
		}
		if (mode === "empty_windows") {
			respond({ id: msg.id, result: { rateLimitsByLimitId: { codex: { planType: "plus" } } } });
			return;
		}
		const usedPrimary = mode === "refreshed" ? 32 : 12;
		respond({
			id: msg.id,
			result: {
				rateLimits: {
					planType: "wrong_fallback",
					primary: { usedPercent: 99, windowDurationMins: 60, resetsAt: 1790000000 },
				},
				rateLimitsByLimitId: {
					other_bucket: {
						planType: "other",
						primary: { usedPercent: 88, windowDurationMins: 120, resetsAt: 1790000000 },
					},
					codex: {
						planType: "pro",
						primary: { usedPercent: usedPrimary, windowDurationMins: 300, resetsAt: 1796487151 },
						secondary: { usedPercent: 45.5, windowDurationMins: 10080, resetsAt: 1797000000000 },
					},
				},
			},
		});
	}
});
`,
	);

	// 1. Missing Codex CLI
	clearPlanLimitsCache();
	const missing = await readChatgptPlanLimits({ codexCommand: null, fresh: true });
	assert.equal(missing.state, "missing");
	assert.equal(missing.source, "Codex CLI");
	assert.equal(missing.installCommand, "npm install -g @openai/codex");
	assert.equal(missing.loginCommand, "codex login");

	// 2. Normal OK response + concurrent coalescing + 60s cache + fresh refresh
	clearPlanLimitsCache();
	let clock = 10_000_000;
	const [r1, r2] = await Promise.all([
		readChatgptPlanLimits({
			codexCommand: [process.execPath, fakeCodexScript],
			env: { ...process.env, FAKE_CODEX_MODE: "ok", FAKE_CODEX_DELAY_MS: "40" },
			now: () => clock,
		}),
		readChatgptPlanLimits({
			codexCommand: [process.execPath, fakeCodexScript],
			env: { ...process.env, FAKE_CODEX_MODE: "ok", FAKE_CODEX_DELAY_MS: "40" },
			now: () => clock,
		}),
	]);
	assert.equal(r1.state, "ok");
	assert.equal(r2.state, "ok");
	assert.equal(r1.plan, "pro");
	assert.equal(r1.account, "alice@example.com");
	assert.equal(r1.source, "Codex CLI");
	assert.equal(r1.windows.length, 2);
	assert.deepEqual(r1.windows[0], { id: "primary", minutes: 300, usedPercent: 12, resetsAt: 1796487151 });
	assert.deepEqual(r1.windows[1], { id: "secondary", minutes: 10080, usedPercent: 45.5, resetsAt: 1797000000 });

	// Verify exact JSONL handshake messages
	const sent = (await readFile(logFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(
		sent.map((m) => m.method),
		["initialize", "initialized", "account/read", "account/rateLimits/read"],
	);
	assert.deepEqual(sent[2].params, { refreshToken: true });

	// Coalesced: only 1 spawn for both concurrent requests
	const countAfterCoalesce = (await readFile(countFile, "utf8")).trim().split("\n").length;
	assert.equal(countAfterCoalesce, 1);

	// Cache hit within 60s does not spawn again
	clock += 30_000;
	const cached = await readChatgptPlanLimits({
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "refreshed" },
		now: () => clock,
	});
	assert.equal(cached.state, "ok");
	assert.equal(cached.windows[0].usedPercent, 12);
	assert.equal((await readFile(countFile, "utf8")).trim().split("\n").length, 1);

	// Fresh bypasses 60s cache and updates value
	const refreshed = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "refreshed" },
		now: () => clock,
	});
	assert.equal(refreshed.state, "ok");
	assert.equal(refreshed.windows[0].usedPercent, 32);
	assert.equal((await readFile(countFile, "utf8")).trim().split("\n").length, 2);

	// 3. Signed-out modes (401 error & null account requiring auth)
	const signedOut = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "signed_out" },
	});
	assert.equal(signedOut.state, "signed_out");
	assert.equal(signedOut.loginCommand, "codex login");

	const signedOutAccount = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "signed_out_account" },
	});
	assert.equal(signedOutAccount.state, "signed_out");

	// 4. Empty windows, early close, and bounded timeout
	const emptyWin = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "empty_windows" },
	});
	assert.equal(emptyWin.state, "error");
	assert.match(emptyWin.detail, /no limits/i);

	const closedEarly = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "early_close" },
	});
	assert.equal(closedEarly.state, "error");
	assert.match(closedEarly.detail, /closed before answering/i);

	// Subprocess exiting immediately after initialize reply (triggers EPIPE on stdin write) must not crash host
	const epipeRes = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "exit_after_init" },
	});
	assert.equal(epipeRes.state, "error");
	assert.match(epipeRes.detail, /closed before answering|EPIPE|ERR_STREAM_DESTROYED/i);

	const startedAt = Date.now();
	const timedOut = await readChatgptPlanLimits({
		fresh: true,
		codexCommand: [process.execPath, fakeCodexScript],
		env: { ...process.env, FAKE_CODEX_MODE: "hang" },
		timeoutMs: 350,
	});
	assert.equal(timedOut.state, "error");
	assert.match(timedOut.detail, /timed out/i);
	assert.ok(Date.now() - startedAt < 4_000, "Hanging Codex app-server must terminate within bounded time");
});

test("external editor validates workspace boundary, builds direct argv with window reuse, and works via DesktopWorkspace", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-editor-test-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const siblingWt = join(root, "project-wt");
	const outside = join(root, "outside");
	const binDir = join(root, "bin");
	t.after(() => rm(root, { recursive: true, force: true }));

	await Promise.all([
		mkdir(home, { recursive: true }),
		mkdir(join(project, "src"), { recursive: true }),
		mkdir(outside, { recursive: true }),
		mkdir(binDir, { recursive: true }),
	]);
	const specialFile = join(project, "src", `hello "world" $(id);.ts`);
	await writeFile(specialFile, "export const line1 = 1;\nexport const line2 = 2;\n");
	await writeFile(join(outside, "secret.txt"), "outside secret\n");
	await writeFile(join(home, "auth.json"), "{}");
	await symlink(join(outside, "secret.txt"), join(project, "src", "escape-link.txt"));

	// Init git repo + linked sibling worktree
	execFileSync("git", ["init", "-q"], { cwd: project });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: project });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: project });
	execFileSync("git", ["add", "."], { cwd: project });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: project });
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", siblingWt], { cwd: project });
	const siblingFile = join(siblingWt, "wt.ts");
	await writeFile(siblingFile, "export const wt = true;\n");

	// Create executable stubs for all 4 editors on PATH
	for (const cmd of ["code", "cursor", "windsurf", "zed"]) {
		const bin = join(binDir, cmd);
		await writeFile(bin, "#!/bin/sh\nexit 0\n");
		await chmod(bin, 0o755);
	}
	const fakeEnv = { ...process.env, PATH: binDir };

	// 1. Argv formatting for all 4 editors (file + line and folder)
	assert.deepEqual(buildExternalEditorArgs("code", "/repo/a.ts", { isFile: true, line: 42 }), [
		"--reuse-window",
		"--goto",
		"/repo/a.ts:42",
	]);
	assert.deepEqual(buildExternalEditorArgs("cursor", "/repo/a.ts", { isFile: true, line: 7 }), [
		"--reuse-window",
		"--goto",
		"/repo/a.ts:7",
	]);
	assert.deepEqual(buildExternalEditorArgs("windsurf", "/repo", { isFile: false }), ["--reuse-window", "/repo"]);
	assert.deepEqual(buildExternalEditorArgs("zed", "/repo/a.ts", { isFile: true, line: 19 }), ["/repo/a.ts:19"]);
	assert.deepEqual(buildExternalEditorArgs("zed", "/repo", { isFile: false }), ["/repo"]);

	// 2. Direct argv launch with special filename characters
	const calls = [];
	const launcher = (executable, args, cwd) => {
		calls.push({ executable, args, cwd });
	};
	const canonicalSpecial = await realpath(specialFile);
	const canonicalProject = await realpath(project);
	for (const editor of ["code", "cursor", "windsurf", "zed"]) {
		const res = await openInExternalEditor({
			editor,
			workspaceRoot: project,
			requestedPath: `src/hello "world" $(id);.ts`,
			line: 2,
			protectedRoots: [home],
			env: fakeEnv,
			launcher,
		});
		assert.equal(res.editor, editor);
		assert.equal(res.path, canonicalSpecial);
		assert.equal(res.line, 2);
	}
	assert.equal(calls.length, 4);
	assert.deepEqual(calls[0].args, ["--reuse-window", "--goto", `${canonicalSpecial}:2`]);
	assert.deepEqual(calls[3].args, [`${canonicalSpecial}:2`]);
	assert.equal(calls[0].cwd, canonicalProject);

	// 3. Boundary validation blocks traversal, symlinks, outside files, protected home, and .git
	assert.throws(
		() => validateExternalEditorTarget({ workspaceRoot: project, requestedPath: "../outside/secret.txt" }),
		/inside the active workspace/i,
	);
	assert.throws(
		() => validateExternalEditorTarget({ workspaceRoot: project, requestedPath: "src/escape-link.txt" }),
		/inside the active workspace/i,
	);
	assert.throws(
		() => validateExternalEditorTarget({ workspaceRoot: project, requestedPath: join(outside, "secret.txt") }),
		/inside the active workspace/i,
	);
	assert.throws(
		() => validateExternalEditorTarget({ workspaceRoot: project, requestedPath: ".git/config" }),
		/Git internal metadata/i,
	);
	assert.throws(
		() =>
			validateExternalEditorTarget({
				workspaceRoot: project,
				requestedPath: join(home, "auth.json"),
				protectedRoots: [home],
			}),
		/inside the active workspace/i,
	);
	// Sibling registered worktree file is allowed when allowSiblingWorktree is enabled
	const wtValidated = validateExternalEditorTarget({
		workspaceRoot: project,
		requestedPath: siblingFile,
		allowSiblingWorktree: true,
	});
	assert.equal(wtValidated.canonicalPath, await realpath(siblingFile));

	// 4. Artifact link line parser handles :line and #Lline and rejects unsafe URLs
	assert.deepEqual(parseArtifactLinkLocation("src/app.ts:42"), { path: "src/app.ts", line: 42 });
	assert.deepEqual(parseArtifactLinkLocation("src/app.ts:42:9"), { path: "src/app.ts", line: 42 });
	assert.deepEqual(parseArtifactLinkLocation("src/app.ts#L18"), { path: "src/app.ts", line: 18 });
	assert.deepEqual(parseArtifactLinkLocation("src/app.ts#L18-L24"), { path: "src/app.ts", line: 18 });
	assert.equal(parseArtifactLinkLocation("https://example.com:443/app.ts"), null);
	assert.equal(parseArtifactLinkLocation("../outside.ts:10"), null);

	// 5. Desktop settings persistence & DesktopWorkspace registered workspace enforcement
	await saveDefaults(home, { scope: "defaults", model: "", editor: "cursor" });
	assert.equal(readDesktopSettings(home).editor, "cursor");

	const prevHome = process.env["FREEHANDTS_HOME"];
	const prevPath = process.env["PATH"];
	process.env["FREEHANDTS_HOME"] = home;
	process.env["PATH"] = `${binDir}:${prevPath ?? ""}`;
	try {
		const ws = new DesktopWorkspace(join(root, "state.json"), () => {});
		ws.setProject(project);
		const view = ws.view();
		assert.ok(view.projectWorkbench);
		const captured = [];
		const opened = await ws.openInEditor(
			{ target: view.projectWorkbench.target, path: `src/hello "world" $(id);.ts`, line: 2 },
			{
				protectedRoots: [home],
				launcher: (exe, args, cwd) => {
					captured.push({ exe, args, cwd });
				},
			},
		);
		assert.equal(opened.editor, "cursor");
		assert.deepEqual(captured[0].args, ["--reuse-window", "--goto", `${canonicalSpecial}:2`]);

		// Stale selection rejected
		await assert.rejects(
			() =>
				ws.openInEditor({
					target: { ...view.projectWorkbench.target, selection: view.projectWorkbench.target.selection + 99 },
					path: ".",
				}),
			/changed/i,
		);

		// planLimits returns empty when not signed in to ChatGPT
		const emptyLimits = await ws.planLimits();
		assert.deepEqual(emptyLimits, { items: [] });

		// Create session so we also verify session-scoped openInEditor
		const created = createSession({ cwd: project, homeDir: home, surface: "graphical", sandbox: "host" });
		const sessionView = ws.openSession(created.id);
		const openedInSession = await ws.openInEditor(
			{ target: sessionView.projectWorkbench.target, path: siblingFile, line: 1, editor: "zed" },
			{
				protectedRoots: [home],
				launcher: (exe, args, cwd) => {
					captured.push({ exe, args, cwd });
				},
			},
		);
		assert.equal(openedInSession.editor, "zed");
		assert.deepEqual(captured[1].args, [`${await realpath(siblingFile)}:1`]);
	} finally {
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		if (prevPath === undefined) delete process.env["PATH"];
		else process.env["PATH"] = prevPath;
	}
});

test("SidebarPlanLimitsController invalidates in-flight replies on logout/switch and refreshes immediately within 60s", async () => {
	let clock = 1_000_000;
	const pending = [];
	const renderedStates = [];

	const makeItem = (account, usedPercent) => ({
		service: "chatgpt",
		serviceName: "ChatGPT plan",
		source: "Codex CLI",
		manageUrl: "https://chatgpt.com/settings/usage",
		account,
		checkedAt: clock,
		state: "ok",
		plan: "plus",
		windows: [{ id: "primary", minutes: 300, usedPercent, resetsAt: 1796487151 }],
	});

	const controller = new SidebarPlanLimitsController(
		(opts) =>
			new Promise((resolve) => {
				pending.push({ opts, resolve });
			}),
		(state) => {
			renderedStates.push(state);
		},
		() => clock,
		60_000,
	);

	// 1. Account A starts fetching (delayed, cold load reuses server cache), then user logs out before reply arrives
	const fetchA = controller.sync({ active: true, scopeKey: "signedin|connA|chatgpt|connA" });
	assert.equal(pending.length, 1);
	assert.equal(pending[0].opts.fresh, false);
	assert.equal(controller.state().visible, true);
	assert.equal(controller.state().loading, true);

	await controller.sync({ active: false, scopeKey: "" });
	assert.equal(controller.state().visible, false);
	assert.equal(controller.state().item, null);

	// Account A's delayed response arrives after logout -> MUST NOT repaint Account A
	pending[0].resolve({ ok: true, data: { items: [makeItem("old-account@example.com", 20)] } });
	await fetchA;
	assert.equal(controller.state().visible, false);
	assert.equal(controller.state().item, null);

	// 2. Within 10 seconds (< 60s), user signs in / switches to Account B -> MUST fetch immediately (cache cleared)
	clock += 10_000;
	const fetchB = controller.sync({ active: true, scopeKey: "signedin|connB|chatgpt|connB" });
	assert.equal(pending.length, 2, "Expected fresh fetch for Account B within 60s after logout");
	assert.equal(pending[1].opts.fresh, true);
	pending[1].resolve({ ok: true, data: { items: [makeItem("account-b@example.com", 35)] } });
	await fetchB;
	assert.equal(controller.state().visible, true);
	assert.equal(controller.state().item?.account, "account-b@example.com");

	// 3. Switch from Account B to Account C within 10s while a manual refresh for B is in flight
	clock += 10_000;
	const slowRefreshB = controller.sync({ active: true, scopeKey: "signedin|connB|chatgpt|connB" }, true);
	assert.equal(pending.length, 3);
	const fetchC = controller.sync({ active: true, scopeKey: "signedin|connC|chatgpt|connC" });
	assert.equal(pending.length, 4);
	assert.equal(pending[3].opts.fresh, true);
	pending[3].resolve({ ok: true, data: { items: [makeItem("account-c@example.com", 10)] } });
	await fetchC;
	assert.equal(controller.state().item?.account, "account-c@example.com");

	// Late Account B reply must NOT overwrite Account C
	pending[2].resolve({ ok: true, data: { items: [makeItem("account-b@example.com", 90)] } });
	await slowRefreshB;
	assert.equal(controller.state().item?.account, "account-c@example.com");
	assert.equal(controller.state().visible, true);
});
