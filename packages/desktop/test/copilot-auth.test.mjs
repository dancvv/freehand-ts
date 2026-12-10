import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { COPILOT_CONNECTION, COPILOT_SDK_VERSION } from "@freehandts/core";
import { loadSettings } from "@freehandts/host";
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

	// Bootstrap auth cookie/session from server launchUrl.
	const bootstrapRes = await fetch(server.launchUrl, { redirect: "manual" });
	const rawCookie = bootstrapRes.headers.get("set-cookie") ?? "";
	const cookie = rawCookie.split(";")[0] ?? "";
	assert.ok(cookie.length > 0, "Expected web session cookie");

	async function rpc(channel, value) {
		const res = await fetch(`${server.baseUrl}/api/rpc/${encodeURIComponent(channel)}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: cookie,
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
