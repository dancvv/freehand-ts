import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { COPILOT_CONNECTION, COPILOT_SDK_VERSION } from "@freehandts/core";
import { loadSettings, withSettingsLock, writeSettings } from "@freehandts/host";
import { CopilotAuthController } from "../dist/copilot-auth.js";
import { probeDesktopConnection, readDesktopSettings, saveKey } from "../dist/settings.js";
import { DesktopWorkspace } from "../dist/workspace.js";
import { startWebServer } from "../dist/web-server.js";

function installFixtureSdk(home, moduleSource) {
	const pkgDir = join(home, "integrations", "copilot", "node_modules", "@microsoft", "copilot-sdk");
	const distDir = join(pkgDir, "dist");
	mkdirSync(distDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({
			name: "@microsoft/copilot-sdk",
			version: COPILOT_SDK_VERSION,
			type: "module",
			exports: { ".": { import: { default: "./dist/index.js" } } },
		}),
		"utf8",
	);
	writeFileSync(join(distDir, "index.js"), moduleSource, "utf8");
}

function fixtureModule(stateKey) {
	return `
const state = {
	authed: false,
	login: "",
	beginCalls: 0,
	canceledFlows: [],
	holdAdvance: false,
	releaseAdvance: null,
};
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	async start() {}
	async getAuthStatus() { return { isAuthenticated: state.authed, login: state.login }; }
	async listModels() { return [{ id: "auto", name: "Auto" }, { id: "gpt-5.4", name: "GPT-5.4" }]; }
	rpc = { account: { async logoutCurrent() { state.authed = false; state.login = ""; } } };
	internalRpc = {
		account: {
			deviceCodeLogin: {
				async begin() {
					state.beginCalls += 1;
					return {
						flowId: "desktop-flow-" + state.beginCalls,
						step: { kind: "device-code", verificationUri: "https://github.com/login/device", userCode: "DESK-4242" },
					};
				},
				async advance(req) {
					if (state.holdAdvance) {
						await new Promise((resolve) => { state.releaseAdvance = resolve; });
					}
					if (req.allowPlaintext === true) {
						state.authed = true;
						state.login = "desktop-octo";
						return { kind: "completed", result: { status: "completed" } };
					}
					return { kind: "completed", result: { status: "needs-plaintext-consent" } };
				},
				async cancel(req) {
					state.canceledFlows.push(req.flowId);
				},
			},
		},
	};
	async stop() { return []; }
	async forceStop() {}
}
`;
}

test("Desktop & Web Copilot auth enforces plaintext consent, surfaces device code, persists connection, probes models, and supports cancel/logout", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-desktop-copilot-"));
	const cwd = mkdtempSync(join(tmpdir(), "fht-desktop-copilot-cwd-"));
	const stateKey = "__fhDesktopCopilotState";
	const prevHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		delete globalThis[stateKey];
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	installFixtureSdk(home, fixtureModule(stateKey));
	const workspace = new DesktopWorkspace(join(home, "ui", "state.json"));
	t.after(() => workspace.stopAll());

	// 1. Settings exposes copilot summary + copilot provider.
	const initialSettings = readDesktopSettings(home, null);
	assert.ok(initialSettings.providers.some((p) => p.name === "copilot" && p.endpoint === COPILOT_CONNECTION.api_base));
	assert.equal(initialSettings.copilot?.available, true);
	assert.equal(initialSettings.copilot?.authenticated, false);

	// 2. saveKey refuses saving an API key for copilot.
	await assert.rejects(() => saveKey(home, COPILOT_CONNECTION, "sk-not-allowed"), /GitHub Copilot/);

	// 3. begin-login without allowPlaintext: true is rejected BEFORE creating copilot-sdk/ or calling begin().
	await assert.rejects(
		() => workspace.copilotAuth({ action: "begin-login", allowPlaintext: false }),
		/Confirm file storage/,
	);
	assert.equal(existsSync(join(home, "copilot-sdk")), false);
	assert.equal(globalThis[stateKey], undefined);

	// 4. Start Web server and exercise /api/rpc/freehand:copilot-auth over real HTTP loopback!
	const server = await startWebServer({ cwd, host: "127.0.0.1", port: 0, homeDir: home });
	t.after(async () => {
		await server.close();
	});

	const launch = new URL(server.launchUrl);
	const token = new URLSearchParams(launch.hash.slice(1)).get("token");
	assert.ok(token);

	async function rpc(channel, value) {
		const res = await fetch(`${server.baseUrl}/api/rpc/${encodeURIComponent(channel)}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				"X-Freehand-Window-Id": "win-test",
			},
			body: JSON.stringify(value === undefined ? {} : { value }),
		});
		return await res.json();
	}

	// Web RPC rejects begin-login without consent and does not create copilot-sdk/.
	const denied = await rpc("freehand:copilot-auth", { action: "begin-login", allowPlaintext: false });
	assert.equal(denied.ok, false);
	assert.match(denied.error, /Confirm file storage/);
	assert.equal(existsSync(join(home, "copilot-sdk")), false);

	// Pause advance so we can observe the device code staying visible on poll-login before completing.
	const statusRes = await rpc("freehand:copilot-auth", { action: "status" });
	assert.equal(statusRes.ok, true);
	assert.equal(statusRes.data.authenticated, false);

	const state = globalThis[stateKey];
	state.holdAdvance = true;

	const began = await rpc("freehand:copilot-auth", {
		action: "begin-login",
		allowPlaintext: true,
		makeDefault: true,
	});
	assert.equal(began.ok, true, began.error);
	assert.deepEqual(began.data.flow, {
		state: "device-code",
		url: "https://github.com/login/device",
		code: "DESK-4242",
	});

	// Polling keeps showing the device code until authorization finishes.
	const polled = await rpc("freehand:copilot-auth", { action: "poll-login" });
	assert.equal(polled.ok, true);
	assert.deepEqual(polled.data.flow, {
		state: "device-code",
		url: "https://github.com/login/device",
		code: "DESK-4242",
	});

	// Complete authorization and verify needs-plaintext-consent finishes + connection persisted.
	state.holdAdvance = false;
	state.releaseAdvance();
	let done = null;
	for (let i = 0; i < 30; i += 1) {
		const p = await rpc("freehand:copilot-auth", { action: "poll-login" });
		if (p.ok && p.data.flow.state === "completed") {
			done = p.data;
			break;
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.ok(done, "Expected Copilot login to reach completed state");
	assert.equal(done.authenticated, true);
	assert.equal(done.login, "desktop-octo");

	const saved = loadSettings(home);
	assert.equal(saved.provider, "copilot");
	assert.equal(saved.active_connection, "copilot");

	// Probe connection discovers models and rejects typed API key.
	const badProbe = await probeDesktopConnection(home, null, {
		scope: "defaults",
		provider: "copilot",
		endpoint: COPILOT_CONNECTION.api_base,
		auth: "auto",
		apiKey: "sk-typed",
	});
	assert.equal(badProbe.ok, false);
	assert.match(badProbe.error ?? "", /environment token|Sign in/);

	const goodProbe = await probeDesktopConnection(home, null, {
		scope: "defaults",
		provider: "copilot",
		endpoint: COPILOT_CONNECTION.api_base,
		auth: "auto",
	});
	assert.equal(goodProbe.ok, true, goodProbe.error);
	assert.deepEqual(goodProbe.models, ["auto", "gpt-5.4"]);

	// Logout clears active runtime sign-in.
	const loggedOut = await rpc("freehand:copilot-auth", { action: "logout" });
	assert.equal(loggedOut.ok, true, loggedOut.error);
	assert.equal(loggedOut.data.authenticated, false);

	// Cancel-login cancels an in-flight device flow cleanly.
	state.holdAdvance = true;
	const startedAgain = await rpc("freehand:copilot-auth", { action: "begin-login", allowPlaintext: true });
	assert.equal(startedAgain.ok, true);
	assert.equal(startedAgain.data.flow.state, "device-code");
	const canceled = await rpc("freehand:copilot-auth", { action: "cancel-login" });
	assert.equal(canceled.ok, true);
	assert.equal(canceled.data.flow.state, "idle");
	await new Promise((r) => setTimeout(r, 30));
	assert.ok(state.canceledFlows.length >= 1, "Expected cancel-login to cancel the SDK flow");
});

test("Desktop settings.lock race: canceling or superseding a flow while blocked on settings.lock never overwrites the existing gateway default", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-desktop-copilot-race-"));
	const stateKey = "__fhDesktopCopilotRaceState";
	t.after(() => {
		delete globalThis[stateKey];
		rmSync(home, { recursive: true, force: true });
	});

	installFixtureSdk(home, fixtureModule(stateKey));
	const gatewayConfig = {
		provider: "openai-responses",
		model: "gw-model",
		auth: "api_key",
		api_base: "https://gw.example.test/v1",
		gateway: { api_base: "https://gw.example.test/v1" },
		active_connection: "gw",
		connections: {
			gw: {
				name: "Corporate Gateway",
				config: {
					provider: "openai-responses",
					model: "gw-model",
					auth: "api_key",
					api_base: "https://gw.example.test/v1",
					gateway: { api_base: "https://gw.example.test/v1" },
				},
			},
		},
	};
	writeSettings(gatewayConfig, home);

	const controller = new CopilotAuthController(home);
	t.after(() => controller.dispose());

	// 1. Hold settings.lock (config.lock) while begin-login (makeDefault: true) finishes SDK auth and waits to commit config.json.
	let releaseLock = null;
	const lockAcquired = new Promise((resolve) => {
		void withSettingsLock(async () => {
			resolve();
			await new Promise((r) => { releaseLock = r; });
		}, home);
	});
	await lockAcquired;

	let savedCallbacks = 0;
	const began = await controller.handle({ action: "begin-login", allowPlaintext: true, makeDefault: true }, () => {
		savedCallbacks += 1;
	});
	assert.equal(began.flow.state, "device-code");

	// Give the background flow time to complete SDK advance() and block on settings.lock.
	await new Promise((r) => setTimeout(r, 80));

	// Cancel while blocked on settings.lock.
	const afterCancel = await controller.handle({ action: "cancel-login" });
	assert.equal(afterCancel.flow.state, "idle");

	// Release settings.lock and verify the canceled flow does NOT switch default away from the gateway.
	releaseLock();
	await new Promise((r) => setTimeout(r, 120));

	const afterRelease = loadSettings(home);
	assert.equal(afterRelease.active_connection, "gw", "Canceled login must not switch active_connection to copilot");
	assert.equal(afterRelease.provider, "openai-responses");
	assert.equal(savedCallbacks, 0);

	// 2. Superseded flow race: Flow 1 (makeDefault: true) blocks on settings.lock; Flow 2 (makeDefault: false) starts before lock releases.
	let releaseLock2 = null;
	const lockAcquired2 = new Promise((resolve) => {
		void withSettingsLock(async () => {
			resolve();
			await new Promise((r) => { releaseLock2 = r; });
		}, home);
	});
	await lockAcquired2;

	await controller.handle({ action: "begin-login", allowPlaintext: true, makeDefault: true });
	await new Promise((r) => setTimeout(r, 80));

	// Supersede with Flow 2 (makeDefault: false).
	const state = globalThis[stateKey];
	state.holdAdvance = true;
	const flow2 = await controller.handle({ action: "begin-login", allowPlaintext: true, makeDefault: false });
	assert.equal(flow2.flow.state, "device-code");

	// Release lock so stale Flow 1 wakes up first — it must NOT commit makeDefault: true!
	releaseLock2();
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(loadSettings(home).active_connection, "gw", "Superseded makeDefault:true flow must not overwrite default");

	// Now let Flow 2 (makeDefault: false) finish: copilot is added to connections, but gateway stays default.
	state.holdAdvance = false;
	state.releaseAdvance();
	for (let i = 0; i < 30; i += 1) {
		const snap = await controller.handle({ action: "poll-login" });
		if (snap.flow.state === "completed") break;
		await new Promise((r) => setTimeout(r, 20));
	}
	const finalSettings = loadSettings(home);
	assert.equal(finalSettings.active_connection, "gw", "Flow 2 with makeDefault:false must preserve gateway as default");
	assert.ok(finalSettings.connections?.copilot, "Flow 2 should still save copilot profile");
});

test("Desktop/Web distinguishes credential presence (envToken/savedState) from verified authState (unauthenticated/unverified/invalid/offline/authenticated) and supports connect reuse", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-desktop-copilot-states-"));
	const stateKey = "__fhDesktopCopilotStates";
	const prevToken = process.env.COPILOT_GITHUB_TOKEN;
	delete process.env.COPILOT_GITHUB_TOKEN;
	t.after(() => {
		delete globalThis[stateKey];
		if (prevToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
		else process.env.COPILOT_GITHUB_TOKEN = prevToken;
		rmSync(home, { recursive: true, force: true });
	});

	installFixtureSdk(
		home,
		`
const state = { mode: "env" };
globalThis[${JSON.stringify(stateKey)}] = state;
export const RuntimeConnection = { forSpawnedStdio: (o) => ({ kind: "spawned-stdio", ...o }) };
export class CopilotClient {
	constructor(opts) { this.opts = opts; }
	async getAuthStatus() {
		if (state.mode === "offline") throw new Error("network down");
		const tok = this.opts.runtime.env.COPILOT_GITHUB_TOKEN || "";
		if (tok === "ghu_good") return { isAuthenticated: true, login: "env-verified" };
		return { isAuthenticated: false, login: "" };
	}
	async stop() { return []; }
	async forceStop() {}
}
`,
	);

	const controller = new CopilotAuthController(home);
	t.after(() => controller.dispose());

	// 1. No env token, no saved state -> unauthenticated.
	const noCred = readDesktopSettings(home, null).copilot;
	assert.equal(noCred?.authenticated, false);
	assert.equal(noCred?.envToken, false);
	assert.equal(noCred?.savedState, false);
	assert.equal(noCred?.authState, "unauthenticated");

	// 2. Invalid env token set -> before live check: unverified (NOT authenticated!).
	process.env.COPILOT_GITHUB_TOKEN = "ghu_bad";
	const unverified = readDesktopSettings(home, null).copilot;
	assert.equal(unverified?.authenticated, false, "Env token presence alone must never mark authenticated:true");
	assert.equal(unverified?.envToken, true);
	assert.equal(unverified?.verified, false);
	assert.equal(unverified?.authState, "unverified");

	// 3. Live SDK check rejects invalid env token -> invalid (NOT authenticated!), and copilot-sdk/ is still not created.
	const invalid = await controller.handle({ action: "status" });
	assert.equal(invalid.authenticated, false);
	assert.equal(invalid.envToken, true);
	assert.equal(invalid.verified, true);
	assert.equal(invalid.authState, "invalid");
	assert.equal(existsSync(join(home, "copilot-sdk")), false);

	// 4. Runtime offline/error -> offline (NOT authenticated!).
	globalThis[stateKey].mode = "offline";
	const offline = await controller.handle({ action: "status" });
	assert.equal(offline.authenticated, false);
	assert.equal(offline.envToken, true);
	assert.equal(offline.verified, false);
	assert.equal(offline.authState, "offline");
	assert.ok(offline.statusError);

	// 5. Valid env token -> live status reports authenticated + verified, and `connect` reuses it without plaintext consent or copilot-sdk/.
	globalThis[stateKey].mode = "env";
	process.env.COPILOT_GITHUB_TOKEN = "ghu_good";
	const valid = await controller.handle({ action: "status" });
	assert.equal(valid.authenticated, true);
	assert.equal(valid.envToken, true);
	assert.equal(valid.verified, true);
	assert.equal(valid.authState, "authenticated");
	assert.equal(valid.login, "env-verified");

	const selected = { ...COPILOT_CONNECTION, model: "gpt-5.4" };
	const profile = { name: "Team account", config: selected, models: ["gpt-5.4"] };
	writeSettings({ ...selected, active_connection: "team", connections: { team: profile } }, home);
	const connected = await controller.handle({ action: "connect", makeDefault: true });
	assert.equal(connected.authenticated, true);
	assert.equal(connected.flow.state, "completed");
	assert.equal(existsSync(join(home, "copilot-sdk")), false);
	assert.equal(loadSettings(home).active_connection, "team");
	assert.equal(loadSettings(home).model, "gpt-5.4");
	assert.deepEqual(loadSettings(home).connections.team, profile);

	delete process.env.COPILOT_GITHUB_TOKEN;
	mkdirSync(join(home, "copilot-sdk", "cwd"), { recursive: true });
	const stale = readDesktopSettings(home, null).copilot;
	assert.equal(stale.savedState, false);
	assert.equal(stale.authState, "unauthenticated");
	assert.equal(stale.authenticated, false);
});
