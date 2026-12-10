import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthStore } from "@freehandts/core";
import {
	buildExternalEditorArgs,
	clearPlanLimitsCache,
	createSession,
	openInExternalEditor,
	readChatgptPlanLimits,
	validateExternalEditorTarget,
} from "@freehandts/host";
import { parseArtifactLinkLocation } from "../dist/project-file-path.js";
import { SettingsPlanLimitsController, SidebarPlanLimitsController } from "../dist/plan-limits-ui.js";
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

test("Real controllers + DesktopWorkspace + host limits cache isolate manual refresh, logout/login, account switch, and cache lifecycle with mocked Codex JSONL subprocess only", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fh-limits-real-stack-")));
	const home = join(root, "home");
	const stateFile = join(home, "desktop-state.json");
	const codexStateFile = join(root, "codex-state.json");
	const codexCallsFile = join(root, "codex-calls.jsonl");
	const fakeCodexScript = join(root, "fake-codex-stateful.mjs");
	const prevHome = process.env["FREEHANDTS_HOME"];
	t.after(async () => {
		clearPlanLimitsCache();
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		await rm(root, { recursive: true, force: true });
	});

	await mkdir(home, { recursive: true });
	await writeFile(
		fakeCodexScript,
		`import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";
const stateFile = ${JSON.stringify(codexStateFile)};
const callsFile = ${JSON.stringify(codexCallsFile)};
const snapshot = JSON.parse(readFileSync(stateFile, "utf8"));
appendFileSync(callsFile, JSON.stringify({ tag: snapshot.tag, account: snapshot.account }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
async function waitForGate(gateFile) {
	if (!gateFile) return;
	while (!existsSync(gateFile)) {
		await new Promise((r) => setTimeout(r, 15));
	}
}
rl.on("line", async (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: "codex-app-server" } } }) + "\\n");
		return;
	}
	if (msg.method === "initialized") {
		initialized = true;
		return;
	}
	if (!initialized) {
		process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32002, message: "not initialized" } }) + "\\n");
		return;
	}
	if (msg.method === "account/read") {
		await waitForGate(snapshot.gateFile);
		process.stdout.write(JSON.stringify({
			id: msg.id,
			result: {
				account: { type: "chatgpt", email: snapshot.account, planType: snapshot.plan },
			},
		}) + "\\n");
		return;
	}
	if (msg.method === "account/rateLimits/read") {
		process.stdout.write(JSON.stringify({
			id: msg.id,
			result: {
				rateLimitsByLimitId: {
					codex: {
						planType: snapshot.plan,
						primary: { usedPercent: snapshot.usedPrimary, windowDurationMins: 300, resetsAt: 1796487151 },
						secondary: { usedPercent: snapshot.usedSecondary ?? 40, windowDurationMins: 10080, resetsAt: 1797000000 },
					},
				},
			},
		}) + "\\n");
	}
});
`,
	);

	const writeCodexState = (state) => writeFile(codexStateFile, JSON.stringify(state));
	const readCodexCalls = async () => {
		try {
			const text = (await readFile(codexCallsFile, "utf8")).trim();
			return text ? text.split("\n").map((line) => JSON.parse(line)) : [];
		} catch {
			return [];
		}
	};
	const waitForCallCount = async (expected) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			if ((await readCodexCalls()).length >= expected) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error(`Timed out waiting for ${expected} Codex invocations`);
	};

	const authStore = new AuthStore(home);
	const saveAccount = (subject, email, savedAt, secretSuffix) => {
		authStore.save({
			active: subject,
			accounts: {
				[subject]: {
					subject,
					email,
					client_id: `client-${subject}`,
					ext_agent_host_id: "urn:uuid:00000000-0000-4000-8000-000000000001",
					access_token: `SECRET_ACCESS_${secretSuffix}`,
					refresh_token: `SECRET_REFRESH_${secretSuffix}`,
					id_token: `SECRET_ID_${secretSuffix}`,
					plan_usage: true,
					saved_at: savedAt,
				},
			},
		});
	};
	const logoutAuth = () => {
		authStore.save({ active: null, accounts: {} });
	};

	process.env["FREEHANDTS_HOME"] = home;
	clearPlanLimitsCache();
	saveAccount("sub-a", "alice@example.com", "2026-12-10T10:00:00.000Z", "TOKEN_A");
	await writeCodexState({ tag: "A-init", account: "codex-alice@example.com", plan: "plus", usedPrimary: 10 });

	let clock = 20_000_000;
	const ws = new DesktopWorkspace(stateFile);
	const fetchViaWorkspace = async (opts) => ({
		ok: true,
		data: await ws.planLimits(opts, {
			codexCommand: [process.execPath, fakeCodexScript],
			now: () => clock,
			cacheTtlMs: 60_000,
			timeoutMs: 5_000,
		}),
	});
	const scopeFromView = () => {
		const snap = ws.view();
		const active = Boolean(snap.chatgptAuthScope || snap.chatgptSignedIn || snap.defaultConnection?.auth === "chatgpt");
		return { active, scopeKey: active ? (snap.chatgptAuthScope ?? "") : "" };
	};

	const sidebar = new SidebarPlanLimitsController(fetchViaWorkspace, () => {}, () => clock, 60_000);
	const settings = new SettingsPlanLimitsController(fetchViaWorkspace, () => {});

	// Verify auth scope never leaks OAuth tokens
	const scopeA = scopeFromView();
	assert.equal(scopeA.active, true);
	assert.ok(scopeA.scopeKey.includes("sub-a"));
	assert.equal(scopeA.scopeKey.includes("SECRET_ACCESS_TOKEN_A"), false);
	assert.equal(scopeA.scopeKey.includes("SECRET_REFRESH_TOKEN_A"), false);
	assert.equal(scopeA.scopeKey.includes("SECRET_ID_TOKEN_A"), false);

	// 1. Same-account concurrent non-fresh reads (Sidebar + Settings) coalesce into 1 Codex subprocess
	await settings.syncScope(scopeA, { open: false });
	await Promise.all([sidebar.sync(scopeA, false), settings.refresh(false)]);
	assert.equal((await readCodexCalls()).length, 1);
	assert.equal(sidebar.state().item?.account, "codex-alice@example.com");
	assert.equal(sidebar.state().item?.source, "Codex CLI");
	assert.equal(sidebar.state().item?.state, "ok");
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 10);
	assert.equal(settings.state().items[0]?.account, "codex-alice@example.com");

	// 2. Account A starts manual refresh (fresh:true) held on gateA -> logs out -> logs in as Account B
	const gateA = join(root, "gate-a.txt");
	await writeCodexState({ tag: "A-manual-slow", account: "codex-alice@example.com", plan: "plus", usedPrimary: 15, gateFile: gateA });
	const slowManualA_sidebar = sidebar.sync(scopeA, true);
	const slowManualA_settings = settings.refresh(true);
	await waitForCallCount(2);

	// Logout Account A while Account A's manual refresh is STILL IN FLIGHT
	logoutAuth();
	const scopeLoggedOut = scopeFromView();
	assert.equal(scopeLoggedOut.active, false);
	await Promise.all([
		sidebar.sync(scopeLoggedOut, false),
		settings.syncScope(scopeLoggedOut, { open: true }),
	]);
	assert.equal(sidebar.state().visible, false);
	assert.equal(sidebar.state().item, null);
	assert.deepEqual(settings.state().items, []);

	// Login Account B immediately (within 5s) while Account A's fresh request is STILL IN FLIGHT
	clock += 5_000;
	saveAccount("sub-b", "bob@example.com", "2026-12-10T10:00:05.000Z", "TOKEN_B");
	await writeCodexState({ tag: "B-fresh", account: "codex-bob@example.com", plan: "pro", usedPrimary: 44 });
	const scopeB = scopeFromView();
	assert.equal(scopeB.active, true);
	assert.notEqual(scopeB.scopeKey, scopeA.scopeKey);
	assert.equal(scopeB.scopeKey.includes("SECRET_REFRESH_TOKEN_B"), false);

	// Account B MUST NOT reuse Account A's in-flight fresh Promise; both Sidebar and Settings show Account B
	await Promise.all([
		sidebar.sync(scopeB, false),
		settings.syncScope(scopeB, { open: true }),
	]);
	assert.equal(sidebar.state().visible, true);
	assert.equal(sidebar.state().item?.account, "codex-bob@example.com");
	assert.equal(sidebar.state().item?.source, "Codex CLI");
	assert.equal(sidebar.state().item?.state, "ok");
	assert.equal(sidebar.state().item?.plan, "pro");
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 44);
	assert.equal(settings.state().items[0]?.account, "codex-bob@example.com");
	assert.equal(settings.state().items[0]?.state, "ok");
	assert.equal(settings.state().items[0]?.windows[0].usedPercent, 44);

	// Release Account A's slow manual refresh -> MUST NOT overwrite Account B in Sidebar, Settings, or host cache
	await writeFile(gateA, "release");
	await Promise.all([slowManualA_sidebar, slowManualA_settings]);
	assert.equal(sidebar.state().item?.account, "codex-bob@example.com");
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 44);
	assert.equal(settings.state().items[0]?.account, "codex-bob@example.com");
	assert.equal(settings.state().items[0]?.windows[0].usedPercent, 44);

	// Non-fresh host cache check for Account B hits B's cached value without spawning again
	const callsBeforeCacheHit = (await readCodexCalls()).length;
	const cachedB = await fetchViaWorkspace({ fresh: false });
	assert.equal(cachedB.data.items[0]?.account, "codex-bob@example.com");
	assert.equal(cachedB.data.items[0]?.windows[0].usedPercent, 44);
	assert.equal((await readCodexCalls()).length, callsBeforeCacheHit);

	// 3. Logout + re-login as the SAME Account B within 60s -> new auth generation invalidates cache and refreshes
	logoutAuth();
	await Promise.all([
		sidebar.sync(scopeFromView(), false),
		settings.syncScope(scopeFromView(), { open: true }),
	]);
	clock += 5_000;
	saveAccount("sub-b", "bob@example.com", "2026-12-10T10:00:10.000Z", "TOKEN_B2");
	await writeCodexState({ tag: "B-relogin", account: "codex-bob@example.com", plan: "pro", usedPrimary: 52 });
	const scopeB2 = scopeFromView();
	assert.notEqual(scopeB2.scopeKey, scopeB.scopeKey);
	await Promise.all([
		sidebar.sync(scopeB2, false),
		settings.syncScope(scopeB2, { open: true }),
	]);
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 52);
	assert.equal(settings.state().items[0]?.windows[0].usedPercent, 52);

	// 4. Direct Account B -> Account C switch (Settings closed during switch, then opened)
	clock += 5_000;
	saveAccount("sub-c", "carol@example.com", "2026-12-10T10:00:15.000Z", "TOKEN_C");
	await writeCodexState({ tag: "C-direct", account: "codex-carol@example.com", plan: "plus", usedPrimary: 66 });
	const scopeC = scopeFromView();
	assert.notEqual(scopeC.scopeKey, scopeB2.scopeKey);
	await settings.syncScope(scopeC, { open: false });
	assert.deepEqual(settings.state().items, [], "Settings must clear old Account B items immediately on account switch");
	await sidebar.sync(scopeC, false);
	assert.equal(sidebar.state().item?.account, "codex-carol@example.com");
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 66);
	await settings.refresh(false);
	assert.equal(settings.state().items[0]?.account, "codex-carol@example.com");
	assert.equal(settings.state().items[0]?.windows[0].usedPercent, 66);

	// 5. Same-account TTL expiry (> 60s) and explicit fresh refresh bypassing an older in-flight fresh refresh
	clock += 65_000;
	await writeCodexState({ tag: "C-expired", account: "codex-carol@example.com", plan: "plus", usedPrimary: 70 });
	await sidebar.sync(scopeC, false);
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 70);

	const gateC = join(root, "gate-c.txt");
	const callsBeforeOverlap = (await readCodexCalls()).length;
	await writeCodexState({ tag: "C-slow-fresh", account: "codex-carol@example.com", plan: "plus", usedPrimary: 71, gateFile: gateC });
	const slowFreshC = sidebar.sync(scopeC, true);
	await waitForCallCount(callsBeforeOverlap + 1);
	await writeCodexState({ tag: "C-newer-fresh", account: "codex-carol@example.com", plan: "plus", usedPrimary: 83 });
	await sidebar.sync(scopeC, true);
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 83);
	await writeFile(gateC, "release");
	await slowFreshC;
	assert.equal(sidebar.state().item?.windows[0].usedPercent, 83);
	const cachedAfterOverlap = await fetchViaWorkspace({ fresh: false });
	assert.equal(cachedAfterOverlap.data.items[0]?.windows[0].usedPercent, 83);
});
