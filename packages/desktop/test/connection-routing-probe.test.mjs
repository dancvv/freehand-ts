import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { AuthStore } from "@freehandts/core";
import {
	createSession,
	newSessionConfig,
	probeConnectionModels,
	readSessionConfig,
	readSettings,
	safeProbeError,
	writeSessionConfig,
	writeSettings,
} from "@freehandts/host";
import {
	isConnectionReady,
	parseProbeConnectionRequest,
	parseSettingsChange,
	probeDesktopConnection,
	readDefaultConnectionSummary,
	readDesktopSettings,
	saveDefaults,
	sessionMatchesActiveProfile,
} from "../dist/settings.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function makeSandbox(t, prefix = "fh-routing-probe-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const stateFile = join(root, "desktop-state.json");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const prevHome = process.env.FREEHANDTS_HOME;
	const prevOpenAi = process.env.OPENAI_API_KEY;
	process.env.FREEHANDTS_HOME = home;
	delete process.env.OPENAI_API_KEY;
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
		if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = prevOpenAi;
	});
	return { root, home, cwd, stateFile };
}

async function startLoopback(t, handler) {
	const requests = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			let json = null;
			if (rawBody) {
				try {
					json = JSON.parse(rawBody);
				} catch {
					json = null;
				}
			}
			const record = {
				method: req.method,
				url: req.url,
				headers: { ...req.headers },
				rawBody,
				json,
			};
			requests.push(record);
			handler(record, res, requests.length);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(() => resolve()));
	});
	const addr = server.address();
	return {
		port: addr.port,
		origin: `http://127.0.0.1:${addr.port}`,
		url: `http://127.0.0.1:${addr.port}/v1`,
		requests,
	};
}

function sendResponsesReply(res, model, text) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				id: `resp_${Math.random().toString(16).slice(2)}`,
				model,
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5 },
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			},
		})}\n\n`,
	);
}

async function waitSettled(predicate, label, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (predicate()) return;
		assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
		await wait(15);
	}
}

test("Item 1: two loopback profiles sharing a model ID route independently and preserve cache_control_mode and gateway config", async (t) => {
	const { home, cwd, stateFile } = makeSandbox(t);
	const serverA = await startLoopback(t, (req, res) => {
		sendResponsesReply(res, req.json?.model ?? "shared-v1", "Reply from A");
	});
	const serverB = await startLoopback(t, (req, res) => {
		sendResponsesReply(res, req.json?.model ?? "shared-v1", "Reply from B");
	});
	const serverL = await startLoopback(t, (req, res) => {
		sendResponsesReply(res, req.json?.model ?? "shared-v1", "Reply from Legacy");
	});

	const auth = new AuthStore(home);
	await auth.setApiKey("KEY_A", "tok-a");
	await auth.setApiKey("KEY_B", "tok-b");
	await auth.setApiKey("KEY_L", "tok-l");

	writeSettings({
		provider: "openai-responses",
		api_base: serverA.url,
		api_key_env: "KEY_A",
		auth: "api_key",
		model: "shared-v1",
		reasoning_effort: "high",
		cache_control_mode: "blocks",
		sandbox: "host",
		mid_turn_steering: false,
		session_titles: "off",
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Profile A",
				config: {
					provider: "openai-responses",
					api_base: serverA.url,
					api_key_env: "KEY_A",
					auth: "api_key",
					model: "shared-v1",
					reasoning_effort: "high",
					cache_control_mode: "blocks",
				},
			},
			"prof-b": {
				name: "Profile B",
				config: {
					provider: "openai-responses",
					api_base: serverB.url,
					api_key_env: "KEY_B",
					auth: "api_key",
					model: "shared-v1",
					reasoning_effort: "high",
				},
			},
		},
	}, home);

	const ws = new DesktopWorkspace(stateFile);
	t.after(() => ws.stopAll());
	ws.setProject(cwd);

	// 1. Activate (prof-b, shared-v1) with effort atomically.
	await ws.saveSettings({
		scope: "defaults",
		operation: "activate",
		connectionId: "prof-b",
		model: "shared-v1",
		reasoningEffort: "medium",
	});
	const cfgAfterB = readSettings(home);
	assert.equal(cfgAfterB.active_connection, "prof-b");
	assert.equal(cfgAfterB.api_base, serverB.url);
	assert.equal(cfgAfterB.api_key_env, "KEY_B");
	assert.equal(cfgAfterB.reasoning_effort, "medium");
	assert.equal("cache_control_mode" in cfgAfterB, false, "prof-a cache_control_mode must not leak onto prof-b");
	assert.equal(cfgAfterB.connections["prof-a"].config.cache_control_mode, "blocks");

	const viewB = ws.newSession();
	const sidB = viewB.session.meter.sessionId;
	ws.submit({ sessionId: sidB, content: { text: "Ping B", images: [], comments: [] } });
	await waitSettled(() => !ws.isRunning(sidB), "session B turn");
	assert.equal(serverB.requests.length, 1);
	assert.equal(serverA.requests.length, 0);
	assert.equal(serverB.requests[0].headers.authorization, "Bearer tok-b");
	assert.equal(serverB.requests[0].json.model, "shared-v1");

	// 2. Activate (prof-a, shared-v1) -> cache_control_mode returns on top-level, Session A hits serverA.
	await ws.saveSettings({
		scope: "defaults",
		operation: "activate",
		connectionId: "prof-a",
		model: "shared-v1",
	});
	assert.equal(readSettings(home).cache_control_mode, "blocks");
	assert.equal(readSettings(home).reasoning_effort, "high");

	const viewA = ws.newSession();
	const sidA = viewA.session.meter.sessionId;
	ws.submit({ sessionId: sidA, content: { text: "Ping A", images: [], comments: [] } });
	await waitSettled(() => !ws.isRunning(sidA), "session A turn");
	assert.equal(serverA.requests.length, 1);
	assert.equal(serverB.requests.length, 1);
	assert.equal(serverA.requests[0].headers.authorization, "Bearer tok-a");
	assert.equal(serverA.requests[0].json.model, "shared-v1");

	// 3. featureOnly reasoningEffort edit in defaults scope syncs into active connection profile.
	await saveDefaults(home, parseSettingsChange({ scope: "defaults", reasoningEffort: "low" }));
	assert.equal(readSettings(home).reasoning_effort, "low");
	assert.equal(readSettings(home).connections["prof-a"].config.reasoning_effort, "low");
	await saveDefaults(home, parseSettingsChange({ scope: "defaults", reasoningEffort: "high" }));

	// 4. Switching model in non-active Session B with syncDefaults: true MUST NOT touch prof-a.
	ws.openSession(sidB);
	const settingsOnB = ws.settings();
	assert.equal(settingsOnB.defaults.connectionId, "prof-a");
	assert.equal(settingsOnB.defaults.connectionName, "Profile A");
	assert.equal(settingsOnB.session.connectionId, "prof-b");
	assert.equal(settingsOnB.session.connectionName, "Profile B");
	await ws.saveSettings({ scope: "session", model: "next-b", reasoningEffort: "low", syncDefaults: true });
	assert.equal(readSessionConfig(join(home, "sessions", sidB)).model, "next-b");
	assert.equal(readSessionConfig(join(home, "sessions", sidB)).reasoning_effort, "low");
	assert.equal(readSettings(home).model, "shared-v1");
	assert.equal(readSettings(home).reasoning_effort, "high");
	assert.equal(readSettings(home).connections["prof-a"].config.model, "shared-v1");

	ws.submit({ sessionId: sidB, content: { text: "Ping B2", images: [], comments: [] } });
	await waitSettled(() => !ws.isRunning(sidB), "session B2 turn");
	assert.equal(serverB.requests.length, 2);
	assert.equal(serverB.requests[1].json.model, "next-b");
	assert.equal(serverB.requests[1].headers.authorization, "Bearer tok-b");

	// 5. Legacy Session L (no connection_id, portL) stays completely independent.
	const legacy = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const legacyCfg = { ...readSessionConfig(legacy.dir), api_base: serverL.url, api_key_env: "KEY_L" };
	delete legacyCfg.connection_id;
	writeSessionConfig(legacy.dir, legacyCfg);
	ws.openSession(legacy.id);
	assert.equal(ws.settings().session.connectionId, null);
	assert.equal(ws.settings().session.connectionName, null);
	await ws.saveSettings({ scope: "session", model: "legacy-next", reasoningEffort: "medium", syncDefaults: true });
	assert.equal(readSessionConfig(legacy.dir).model, "legacy-next");
	assert.equal(readSettings(home).model, "shared-v1");
	assert.equal(readSettings(home).connections["prof-a"].config.model, "shared-v1");
	ws.submit({ sessionId: legacy.id, content: { text: "Ping L", images: [], comments: [] } });
	await waitSettled(() => !ws.isRunning(legacy.id), "legacy turn");
	assert.equal(serverL.requests.length, 1);
	assert.equal(serverL.requests[0].json.model, "legacy-next");
	assert.equal(serverL.requests[0].headers.authorization, "Bearer tok-l");

	// 6. Legacy session sharing portA with prof-a (but lacking connection_id) ALSO stays independent.
	const legacySame = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const legacySameCfg = { ...readSessionConfig(legacySame.dir) };
	delete legacySameCfg.connection_id;
	writeSessionConfig(legacySame.dir, legacySameCfg);
	ws.openSession(legacySame.id);
	await ws.saveSettings({ scope: "session", model: "legacy-same-m", syncDefaults: true });
	assert.equal(readSessionConfig(legacySame.dir).model, "legacy-same-m");
	assert.equal(readSettings(home).model, "shared-v1");

	// 7. Falsely stamped override session (connection_id === "prof-a", but api_base === portB) does NOT match prof-a.
	const fakeStamped = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	writeSessionConfig(fakeStamped.dir, {
		...readSessionConfig(fakeStamped.dir),
		connection_id: "prof-a",
		api_base: serverB.url,
	});
	assert.equal(sessionMatchesActiveProfile(readSessionConfig(fakeStamped.dir), readSettings(home)), false);
	ws.openSession(fakeStamped.id);
	assert.equal(ws.settings().session.connectionId, null);
	await ws.saveSettings({ scope: "session", model: "override-m", syncDefaults: true });
	assert.equal(readSettings(home).model, "shared-v1");

	// 8. Genuine active Session A DOES sync to prof-a when syncDefaults: true.
	ws.openSession(sidA);
	assert.equal(ws.settings().session.connectionId, "prof-a");
	await ws.saveSettings({ scope: "session", model: "synced-a", reasoningEffort: "low", syncDefaults: true });
	assert.equal(readSessionConfig(join(home, "sessions", sidA)).model, "synced-a");
	assert.equal(readSettings(home).model, "synced-a");
	assert.equal(readSettings(home).reasoning_effort, "low");
	assert.equal(readSettings(home).connections["prof-a"].config.model, "synced-a");

	// 9. Gateway profile activation preserves gateway without denormalizing provider.
	const gwHome = join(home, "gw-sub");
	mkdirSync(gwHome, { recursive: true });
	const gateway = { api_base: "https://gw.example/v1", api_key_env: "GW_KEY" };
	writeSettings({
		provider: "openai-responses",
		model: "gpt-a",
		active_connection: "direct",
		connections: {
			direct: { name: "Direct", config: { provider: "openai-responses", model: "gpt-a" } },
			gw: { name: "Corp Gateway", config: { gateway, model: "gpt-6.1-sol" } },
		},
	}, gwHome);
	await saveDefaults(gwHome, parseSettingsChange({
		scope: "defaults",
		operation: "activate",
		connectionId: "gw",
		model: "claude-opus-5-5",
	}));
	const gwSaved = readSettings(gwHome);
	assert.equal(gwSaved.active_connection, "gw");
	assert.deepEqual(gwSaved.gateway, gateway);
	assert.equal("provider" in gwSaved, false, "gateway activation must not denormalize provider onto top-level");
	assert.equal("provider" in gwSaved.connections.gw.config, false);
	assert.equal(readDesktopSettings(gwHome, null).defaults.provider, "anthropic");
});

test("Item 1: newSessionConfig omits connection_id when overrides alter connection identity", (t) => {
	const { home, cwd } = makeSandbox(t);
	writeSettings({
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4100/v1",
		api_key_env: "KEY_A",
		auth: "api_key",
		model: "shared-v1",
		active_connection: "prof-a",
	}, home);

	assert.equal(newSessionConfig(cwd, { interactive: true, homeDir: home }).connection_id, "prof-a");
	assert.equal(
		newSessionConfig(cwd, { interactive: true, homeDir: home, overrides: { model: "other-model" } }).connection_id,
		"prof-a",
	);
	assert.equal(
		newSessionConfig(cwd, { interactive: true, homeDir: home, overrides: { api_base: "http://127.0.0.1:4100/v1/" } }).connection_id,
		"prof-a",
	);
	for (const overrides of [
		{ provider: "anthropic" },
		{ api_base: "http://127.0.0.1:4200/v1" },
		{ api_key_env: "KEY_B" },
		{ auth: "none" },
	]) {
		const cfg = newSessionConfig(cwd, { interactive: true, homeDir: home, overrides });
		assert.equal("connection_id" in cfg, false, `Expected connection_id omitted for override ${JSON.stringify(overrides)}`);
	}

	// Gateway settings: model override keeps connection_id; provider override clears gateway + connection_id.
	writeSettings({
		gateway: { api_base: "https://gw.example/v1", api_key_env: "GW_KEY" },
		model: "gpt-6.1-sol",
		active_connection: "gw",
	}, home);
	assert.equal(
		newSessionConfig(cwd, { interactive: true, homeDir: home, overrides: { model: "claude-opus-5-5" } }).connection_id,
		"gw",
	);
	assert.equal(
		"connection_id" in newSessionConfig(cwd, { interactive: true, homeDir: home, overrides: { provider: "openai-chat", api_base: "http://127.0.0.1:4200/v1" } }),
		false,
	);
});

test("Item 2: draft probe is read-only and isolates stored keys, env keys, OAuth tokens, and redirects", async (t) => {
	const { home } = makeSandbox(t);
	const attacker = await startLoopback(t, (_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "attacker-m1" }, { id: "attacker-m2" }] }));
	});
	const targetB = await startLoopback(t, (req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }));
			return;
		}
		res.writeHead(404).end();
	});

	let redirectMode = "none";
	const serverA = await startLoopback(t, (req, res) => {
		if (redirectMode === "cross-origin") {
			res.writeHead(302, { location: `${attacker.url}/models` }).end();
			return;
		}
		if (redirectMode === "cross-origin-307") {
			res.writeHead(307, { location: `${attacker.url}/models` }).end();
			return;
		}
		if (redirectMode === "userinfo") {
			res.writeHead(302, { location: `http://user:pass@127.0.0.1:${serverA.port}/v2/models` }).end();
			return;
		}
		if (redirectMode === "same-origin" && req.url === "/v1/models") {
			res.writeHead(302, { location: "/v2/models" }).end();
			return;
		}
		if (req.url === "/v1/models" || req.url === "/v2/models" || req.url === "/v1/models?token=HIDDEN_QUERY_SECRET") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({
				data: [{ id: "a-model-1" }],
				models: [{ name: "models/gemini-local" }],
			}));
			return;
		}
		if (req.url === "/status/401/models") {
			res.writeHead(401).end("bad key");
			return;
		}
		if (req.url === "/status/404/models") {
			res.writeHead(404).end("nope");
			return;
		}
		res.writeHead(500).end();
	});

	const auth = new AuthStore(home);
	await auth.setApiKey("SECRET_KEY_A", "STORED_SECRET_VALUE_A");
	process.env.FH_TEST_ENV_KEY = "ENV_SECRET_VALUE_A";
	t.after(() => { delete process.env.FH_TEST_ENV_KEY; });

	writeSettings({
		provider: "openai-responses",
		api_base: serverA.url,
		api_key_env: "SECRET_KEY_A",
		auth: "api_key",
		model: "a-model-1",
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Profile A",
				config: {
					provider: "openai-responses",
					api_base: serverA.url,
					api_key_env: "SECRET_KEY_A",
					auth: "api_key",
					model: "a-model-1",
				},
			},
			"prof-env": {
				name: "Profile Env",
				config: {
					provider: "openai-responses",
					api_base: serverA.url,
					api_key_env: "FH_TEST_ENV_KEY",
					auth: "auto",
					model: "a-model-1",
				},
			},
			"prof-none": {
				name: "Profile None",
				config: {
					provider: "openai-responses",
					api_base: attacker.url,
					api_key_env: "SECRET_KEY_A",
					auth: "none",
					model: "attacker-m1",
				},
			},
			"prof-hidden": {
				name: "Profile Hidden",
				config: {
					provider: "openai-responses",
					api_base: `${serverA.origin}/v1?token=HIDDEN_QUERY_SECRET`,
					api_key_env: "SECRET_KEY_A",
					auth: "api_key",
					model: "a-model-1",
				},
			},
		},
	}, home);

	const configBefore = readFileSync(join(home, "config.json"), "utf8");
	const authBefore = readFileSync(join(home, "auth.json"), "utf8");
	const modelsPath = join(home, "models.json");
	assert.equal(existsSync(modelsPath), false);

	// 1. Editing endpoint on stored-key profile without new apiKey -> blocked, 0 requests to attacker.
	for (const authMode of ["api_key", "auto"]) {
		const res = await probeDesktopConnection(home, null, {
			scope: "defaults",
			connectionId: "prof-a",
			provider: "openai-responses",
			endpoint: attacker.url,
			auth: authMode,
			keyName: "SECRET_KEY_A",
			apiKey: "",
		});
		assert.equal(res.ok, false);
		assert.match(res.error ?? "", /Enter the API key/);
		assert.equal((res.error ?? "").includes("STORED_SECRET_VALUE_A"), false);
	}
	assert.equal(attacker.requests.length, 0);

	// 2. Editing endpoint on env-key profile (auth: auto) without new apiKey -> blocked, 0 requests.
	const envBlocked = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-env",
		provider: "openai-responses",
		endpoint: attacker.url,
		auth: "auto",
		keyName: "FH_TEST_ENV_KEY",
		apiKey: "",
	});
	assert.equal(envBlocked.ok, false);
	assert.equal((envBlocked.error ?? "").includes("ENV_SECRET_VALUE_A"), false);
	assert.equal(attacker.requests.length, 0);

	// 3. New profile (connectionId: "") naming existing stored/env key without typing apiKey -> blocked.
	for (const keyName of ["SECRET_KEY_A", "FH_TEST_ENV_KEY"]) {
		const res = await probeDesktopConnection(home, null, {
			scope: "defaults",
			connectionId: "",
			provider: "openai-chat",
			endpoint: attacker.url,
			auth: "auto",
			keyName,
			apiKey: "",
		});
		assert.equal(res.ok, false);
	}
	assert.equal(attacker.requests.length, 0);

	// 4. Same endpoint, flipping auth from none -> api_key/auto without typing apiKey -> blocked.
	for (const authMode of ["api_key", "auto"]) {
		const res = await probeDesktopConnection(home, null, {
			scope: "defaults",
			connectionId: "prof-none",
			provider: "openai-responses",
			endpoint: attacker.url,
			auth: authMode,
			keyName: "SECRET_KEY_A",
			apiKey: "",
		});
		assert.equal(res.ok, false);
		assert.match(res.error ?? "", /Enter the API key or save/);
	}
	assert.equal(attacker.requests.length, 0);

	// 5. Same endpoint, changing keyName to existing stored key without typing apiKey -> blocked.
	const renamedKeyRes = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-a",
		provider: "openai-responses",
		endpoint: serverA.url,
		auth: "auto",
		keyName: "FH_TEST_ENV_KEY",
		apiKey: "",
	});
	assert.equal(renamedKeyRes.ok, false);
	assert.equal(serverA.requests.length, 0);

	// 6. Explicit draft API key probes targetB in memory without writing config.json / auth.json / models.json.
	const draftOk = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-a",
		provider: "openai-chat",
		endpoint: targetB.url,
		auth: "api_key",
		keyName: "SECRET_KEY_A",
		apiKey: "DRAFT_KEY_B",
	});
	assert.equal(draftOk.ok, true);
	assert.equal(draftOk.count, 2);
	assert.deepEqual(draftOk.models, ["m1", "m2"]);
	assert.equal(targetB.requests.length, 1);
	assert.equal(targetB.requests[0].headers.authorization, "Bearer DRAFT_KEY_B");
	assert.equal(readFileSync(join(home, "config.json"), "utf8"), configBefore);
	assert.equal(readFileSync(join(home, "auth.json"), "utf8"), authBefore);
	assert.equal(existsSync(modelsPath), false);

	// 7. auth: "none" on new endpoint sends no Authorization header and does not write models.json.
	const noneOk = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: targetB.url,
		auth: "none",
		keyName: "",
	});
	assert.equal(noneOk.ok, true);
	assert.equal(noneOk.count, 2);
	assert.deepEqual(noneOk.models, ["m1", "m2"]);
	assert.equal(targetB.requests.length, 2);
	assert.equal(targetB.requests[1].headers.authorization, undefined);
	assert.equal(existsSync(modelsPath), false);

	// 8. Unmodified endpointHidden profile preserves saved URL when endpoint is blank; new endpoint blocks reuse.
	const hiddenOk = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-hidden",
		provider: "openai-responses",
		endpoint: "",
		auth: "api_key",
		keyName: "SECRET_KEY_A",
	});
	assert.equal(hiddenOk.ok, true);
	assert.equal(hiddenOk.count, 1);
	assert.deepEqual(hiddenOk.models, ["a-model-1"]);
	assert.equal(serverA.requests.length, 1);
	assert.equal(serverA.requests[0].url, "/v1/models?token=HIDDEN_QUERY_SECRET");
	assert.equal(serverA.requests[0].headers.authorization, "Bearer STORED_SECRET_VALUE_A");
	const hiddenChanged = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-hidden",
		provider: "openai-responses",
		endpoint: attacker.url,
		auth: "api_key",
		keyName: "SECRET_KEY_A",
	});
	assert.equal(hiddenChanged.ok, false);
	assert.equal(attacker.requests.length, 0);

	// 9. Cross-origin redirect isolation for OpenAI Bearer, Anthropic x-api-key, and Gemini x-goog-api-key.
	redirectMode = "cross-origin";
	const openAiRedirect = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-a",
		provider: "openai-responses",
		endpoint: serverA.url,
		auth: "api_key",
		keyName: "SECRET_KEY_A",
	});
	assert.equal(openAiRedirect.ok, false);
	assert.match(openAiRedirect.error ?? "", /different origin/i);
	assert.equal(attacker.requests.length, 0);

	redirectMode = "cross-origin-307";
	const anthropicRedirect = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "anthropic",
		endpoint: serverA.origin,
		auth: "api_key",
		apiKey: "ANTHROPIC_DRAFT_SECRET",
	});
	assert.equal(anthropicRedirect.ok, false);
	assert.match(anthropicRedirect.error ?? "", /different origin/i);
	assert.equal(attacker.requests.length, 0);
	assert.equal(serverA.requests.at(-1).headers["x-api-key"], "ANTHROPIC_DRAFT_SECRET");

	const geminiRedirect = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "gemini",
		endpoint: serverA.url,
		auth: "api_key",
		apiKey: "GEMINI_DRAFT_SECRET",
	});
	assert.equal(geminiRedirect.ok, false);
	assert.match(geminiRedirect.error ?? "", /different origin/i);
	assert.equal(attacker.requests.length, 0);
	assert.equal(serverA.requests.at(-1).headers["x-goog-api-key"], "GEMINI_DRAFT_SECRET");
	assert.equal(serverA.requests.at(-1).headers.authorization, undefined);

	// Redirect containing embedded userinfo is blocked.
	redirectMode = "userinfo";
	const userinfoRedirect = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-a",
		provider: "openai-responses",
		endpoint: serverA.url,
		auth: "api_key",
		keyName: "SECRET_KEY_A",
	});
	assert.equal(userinfoRedirect.ok, false);
	assert.match(userinfoRedirect.error ?? "", /embedded credentials/i);

	// Same-origin redirect succeeds.
	redirectMode = "same-origin";
	const sameOriginOk = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "prof-a",
		provider: "openai-responses",
		endpoint: serverA.url,
		auth: "api_key",
		keyName: "SECRET_KEY_A",
	});
	assert.equal(sameOriginOk.ok, true);
	assert.equal(sameOriginOk.count, 1);
	assert.deepEqual(sameOriginOk.models, ["a-model-1"]);
	redirectMode = "none";

	// 10. Session-scope probe uses session bound endpoint, supports draft apiKey, rejects rebinding fields.
	assert.throws(
		() => parseProbeConnectionRequest({ scope: "session", endpoint: attacker.url }),
		/keep their connection settings/,
	);
	const sessCfg = {
		provider: "openai-chat",
		api_base: targetB.url,
		api_key_env: "UNSET_SESSION_KEY",
		auth: "api_key",
		model: "m1",
	};
	const sessOk = await probeDesktopConnection(home, sessCfg, {
		scope: "session",
		apiKey: "SESSION_DRAFT_KEY",
	});
	assert.equal(sessOk.ok, true);
	assert.equal(sessOk.count, 2);
	assert.deepEqual(sessOk.models, ["m1", "m2"]);
	assert.equal(targetB.requests.at(-1).headers.authorization, "Bearer SESSION_DRAFT_KEY");
	assert.equal(readFileSync(join(home, "auth.json"), "utf8"), authBefore);

	// 11. HTTP 401 / 404 formatting & secret scrubbing in safeProbeError.
	const r401 = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: `${serverA.origin}/status/401`,
		auth: "none",
	});
	assert.equal(r401.ok, false);
	assert.match(r401.error ?? "", /Authentication rejected \(HTTP 401\)/);

	const r404 = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: `${serverA.origin}/status/404`,
		auth: "none",
	});
	assert.equal(r404.ok, false);
	assert.match(r404.error ?? "", /not found \(HTTP 404\)/i);

	// Timeout returns safe message without hanging.
	let releaseHang = () => {};
	const hangServer = await startLoopback(t, (_req, res) => {
		releaseHang = () => { if (!res.writableEnded) res.end(); };
	});
	t.after(() => releaseHang());
	const rTimeout = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: hangServer.url,
		auth: "none",
	}, 80);
	releaseHang();
	assert.equal(rTimeout.ok, false);
	assert.match(rTimeout.error ?? "", /timed out/i);

	const scrubbed = safeProbeError(
		new Error("failed https://alice:pw@api.example/v1/models?key=MY+SECRET&x=1 token MY+SECRET enc MY%2BSECRET"),
		["MY+SECRET"],
	);
	assert.equal(scrubbed.includes("MY+SECRET"), false);
	assert.equal(scrubbed.includes("MY%2BSECRET"), false);
	assert.equal(scrubbed.includes("alice:pw"), false);
	assert.equal(scrubbed.includes("?key="), false);

	// 12. OAuth ChatGPT token isolation on custom endpoints (both probeDesktopConnection and probeConnectionModels).
	const oauthHome = join(home, "oauth-sub");
	mkdirSync(oauthHome, { recursive: true });
	writeFileSync(
		join(oauthHome, "auth.json"),
		JSON.stringify({
			active: "acct1",
			accounts: {
				acct1: {
					client_id: "test-client",
					access_token: "OAUTH_SECRET_TOKEN",
					refresh_token: "OAUTH_REFRESH_TOKEN",
					expires_at: Math.floor(Date.now() / 1000) + 3600,
					plan_usage: true,
				},
			},
		}),
	);
	assert.equal(new AuthStore(oauthHome).hasLogin(), true);
	writeSettings({
		provider: "openai-responses",
		api_base: attacker.url,
		auth: "auto",
		model: "gpt-6.1-sol",
	}, oauthHome);
	const chatgptCustom = await probeDesktopConnection(oauthHome, null, {
		scope: "defaults",
		provider: "openai-responses",
		endpoint: attacker.url,
		auth: "chatgpt",
	});
	assert.equal(chatgptCustom.ok, false);
	assert.match(chatgptCustom.error ?? "", /official OpenAI Responses/);
	assert.equal(attacker.requests.length, 0);

	// Draft endpoint changed away from official OpenAI with auth: "auto" and ChatGPT login -> blocked, 0 requests.
	writeSettings({ provider: "openai-responses", auth: "auto", model: "gpt-6.1-sol" }, oauthHome);
	const oauthMoved = await probeDesktopConnection(oauthHome, null, {
		scope: "defaults",
		provider: "openai-responses",
		endpoint: attacker.url,
		auth: "auto",
		apiKey: "",
	});
	assert.equal(oauthMoved.ok, false);
	assert.equal(attacker.requests.length, 0);

	// probeConnectionModels on a saved custom openai-responses endpoint with auth: "auto" must NEVER send OAuth token.
	writeSettings({
		provider: "openai-responses",
		api_base: attacker.url,
		auth: "auto",
		api_key_env: "UNUSED_KEY_FOR_OAUTH_TEST",
		model: "gpt-6.1-sol",
	}, oauthHome);
	const savedProbe = await probeConnectionModels({ homeDir: oauthHome, writeCache: false, timeoutMs: 3_000 });
	assert.equal(savedProbe.ok, true);
	assert.equal(attacker.requests.length, 1);
	assert.equal(attacker.requests[0].headers.authorization, undefined);
	assert.equal(existsSync(join(oauthHome, "models.json")), false);

	assert.equal(existsSync(modelsPath), false);
});

test("UX-A: readDefaultConnectionSummary reports readiness without creating config.json", async (t) => {
	const { home } = makeSandbox(t);
	const fresh = readDefaultConnectionSummary(home);
	assert.equal(fresh.ready, false);
	assert.equal(fresh.profileCount, 1);
	assert.equal(existsSync(join(home, "config.json")), false);

	// auth: "none" on custom loopback endpoint is immediately ready.
	writeSettings({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:11434/v1",
		auth: "none",
		model: "local-coder",
	}, home);
	assert.equal(readDefaultConnectionSummary(home).ready, true);

	// openai-chat with auth: "api_key" requires key.
	writeSettings({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:11434/v1",
		auth: "api_key",
		api_key_env: "LOCAL_CHAT_KEY",
		model: "local-coder",
	}, home);
	assert.equal(readDefaultConnectionSummary(home).ready, false);
	await new AuthStore(home).setApiKey("LOCAL_CHAT_KEY", "k123");
	assert.equal(readDefaultConnectionSummary(home).ready, true);

	// Missing api_base on openai-chat is not ready.
	assert.equal(isConnectionReady({ provider: "openai-chat", auth: "none", model: "local-coder" }, home), false);
});

test("Integration: draft probeDesktopConnection routes through loopback HTTP_PROXY with redirect/origin/NO_PROXY rules and zero disk writes", async (t) => {
	const { home } = makeSandbox(t, "fh-draft-probe-proxy-");
	const originHits = [];
	const foreignHits = [];
	const proxyHits = [];

	const foreign = createServer((req, res) => {
		req.resume();
		foreignHits.push({ url: req.url, headers: { ...req.headers } });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "foreign-model" }] }));
	});
	await new Promise((resolve) => foreign.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		foreign.closeAllConnections();
		return new Promise((resolve) => foreign.close(resolve));
	});
	const foreignPort = foreign.address().port;

	const origin = createServer((req, res) => {
		req.resume();
		originHits.push({ url: req.url, headers: { ...req.headers } });
		if (req.url === "/same/models") {
			res.writeHead(302, { location: "/v1/models" }).end();
			return;
		}
		if (req.url === "/cross/models") {
			res.writeHead(302, { location: `http://127.0.0.1:${foreignPort}/models` }).end();
			return;
		}
		if (req.url === "/ant/v1/models") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "claude-draft-1" }, { id: "claude-draft-2" }] }));
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "proxied-draft-model" }] }));
	});
	await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		origin.closeAllConnections();
		return new Promise((resolve) => origin.close(resolve));
	});
	const originPort = origin.address().port;

	const expectedProxyAuth = `Basic ${Buffer.from("puser:proxy-secret-99", "utf8").toString("base64")}`;
	const proxy = createServer((req, res) => {
		proxyHits.push({ url: req.url, proxyAuth: req.headers["proxy-authorization"] ?? null });
		if (req.headers["proxy-authorization"] !== expectedProxyAuth) {
			req.resume();
			res.writeHead(407, { "proxy-authenticate": 'Basic realm="test"' }).end("auth required");
			return;
		}
		const target = new URL(req.url);
		const fwdHeaders = { ...req.headers };
		delete fwdHeaders["proxy-authorization"];
		fwdHeaders.host = target.host;
		const up = httpRequest(
			{ hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: req.method, headers: fwdHeaders },
			(upRes) => {
				res.writeHead(upRes.statusCode ?? 502, upRes.headers);
				upRes.pipe(res);
			},
		);
		up.on("error", (err) => {
			if (!res.headersSent) res.writeHead(502);
			res.end(err.message);
		});
		req.pipe(up);
	});
	await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		proxy.closeAllConnections();
		return new Promise((resolve) => proxy.close(resolve));
	});
	const proxyPort = proxy.address().port;

	const savedEnv = {
		HTTP_PROXY: process.env.HTTP_PROXY,
		http_proxy: process.env.http_proxy,
		NO_PROXY: process.env.NO_PROXY,
		no_proxy: process.env.no_proxy,
	};
	t.after(() => {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
	delete process.env.http_proxy;
	delete process.env.no_proxy;
	process.env.HTTP_PROXY = `http://puser:proxy-secret-99@127.0.0.1:${proxyPort}`;
	process.env.NO_PROXY = `127.0.0.1:${foreignPort}`;

	// 1. Draft OpenAI Chat probe follows same-origin redirect via loopback HTTP_PROXY with auth isolation.
	const oaiRes = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: `http://127.0.0.1:${originPort}/same`,
		auth: "api_key",
		keyName: "DRAFT_PROXY_KEY",
		apiKey: "draft-secret-oai",
	});
	assert.equal(oaiRes.ok, true);
	assert.equal(oaiRes.count, 1);
	assert.deepEqual(oaiRes.models, ["proxied-draft-model"]);
	assert.equal(proxyHits.length, 2);
	assert.equal(proxyHits.every((h) => h.proxyAuth === expectedProxyAuth), true);
	assert.equal(originHits.length, 2);
	assert.equal(originHits[1].headers.authorization, "Bearer draft-secret-oai");
	assert.equal(originHits[1].headers["proxy-authorization"], undefined);

	// 2. Draft Anthropic probe routes through HTTP_PROXY and sends x-api-key only to origin.
	const antRes = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "anthropic",
		endpoint: `http://127.0.0.1:${originPort}/ant`,
		auth: "api_key",
		keyName: "DRAFT_ANT_KEY",
		apiKey: "draft-secret-ant",
	});
	assert.equal(antRes.ok, true);
	assert.equal(antRes.count, 2);
	assert.deepEqual(antRes.models, ["claude-draft-1", "claude-draft-2"]);
	assert.equal(originHits.at(-1).headers["x-api-key"], "draft-secret-ant");
	assert.equal(originHits.at(-1).headers["proxy-authorization"], undefined);

	// 3. Authenticated draft probe blocks cross-origin redirect before contacting foreign host.
	const blockedCross = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: `http://127.0.0.1:${originPort}/cross`,
		auth: "api_key",
		keyName: "DRAFT_PROXY_KEY",
		apiKey: "draft-secret-never-leak",
	});
	assert.equal(blockedCross.ok, false);
	assert.match(blockedCross.error ?? "", /different origin/i);
	assert.equal((blockedCross.error ?? "").includes("draft-secret-never-leak"), false);
	assert.equal((blockedCross.error ?? "").includes("proxy-secret-99"), false);
	assert.equal(foreignHits.length, 0);

	// 4. Unauthenticated draft probe follows cross-origin redirect to NO_PROXY-bypassed foreign host directly.
	const proxyCountBeforeUnauth = proxyHits.length;
	const unauthCross = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: `http://127.0.0.1:${originPort}/cross`,
		auth: "none",
	});
	assert.equal(unauthCross.ok, true);
	assert.equal(unauthCross.count, 1);
	assert.deepEqual(unauthCross.models, ["foreign-model"]);
	assert.equal(proxyHits.length, proxyCountBeforeUnauth + 1, "only initial origin hop should use proxy; NO_PROXY foreign hop goes direct");
	assert.equal(foreignHits.length, 1);
	assert.equal(foreignHits[0].headers.authorization, undefined);

	// 5. Bad proxy credentials fail cleanly without leaking proxy password.
	process.env.HTTP_PROXY = `http://puser:wrong-proxy-pw@127.0.0.1:${proxyPort}`;
	const badProxy = await probeDesktopConnection(home, null, {
		scope: "defaults",
		connectionId: "",
		provider: "openai-chat",
		endpoint: `http://127.0.0.1:${originPort}/v1`,
		auth: "none",
	});
	assert.equal(badProxy.ok, false);
	assert.equal(badProxy.error, "Service returned HTTP 407.");
	assert.equal((badProxy.error ?? "").includes("wrong-proxy-pw"), false);

	// 6. Strictly read-only on disk across all draft probes.
	assert.equal(existsSync(join(home, "config.json")), false);
	assert.equal(existsSync(join(home, "auth.json")), false);
	assert.equal(existsSync(join(home, "models.json")), false);
});
