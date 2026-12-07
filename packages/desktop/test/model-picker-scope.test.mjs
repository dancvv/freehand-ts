import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession, readSessionConfig, readSettings, writeSessionConfig, writeSettings } from "@freehandts/host";
import { readScopedModelList, writeScopedModelList } from "../dist/model-picker.js";
import {
	adhocConnectionScope,
	readDesktopSettings,
	resolveSessionConnectionScope,
	saveDefaults,
} from "../dist/settings.js";
import { DesktopWorkspace } from "../dist/workspace.js";
import { manufacturerGroups, manufacturerOf, modelMatchesSearch } from "../dist/model-manufacturer.js";

test("manufacturer browsing keeps gateway IDs intact and treats private deployment names as unknown", () => {
	const anthropic = "openrouter/anthropic/claude-sonnet-4.5";
	const distilled = "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B";
	assert.equal(manufacturerOf("eu.anthropic.claude-sonnet-4:0"), "Anthropic");
	assert.equal(manufacturerOf("omni-moderation-latest"), "OpenAI");
	assert.equal(manufacturerOf("tts-1-hd"), "OpenAI");
	assert.equal(manufacturerOf(distilled), "DeepSeek");
	assert.equal(manufacturerOf("constructor/custom"), "Other");
	assert.equal(manufacturerOf("my-not-anthropic-alias"), "Other");
	assert.equal(modelMatchesSearch(anthropic, "Anthropic sonnet"), true);
	assert.equal(modelMatchesSearch("gemini-3-pro", "谷歌 pro"), true);
	assert.equal(modelMatchesSearch("qwen3-coder", "阿里"), true);
	assert.equal(modelMatchesSearch("gpt-4o", "gpt-5"), false);
	const groups = manufacturerGroups(["private", distilled, anthropic], (model) => model);
	assert.deepEqual([...groups.keys()], ["Anthropic", "DeepSeek", "Other"]);
	assert.deepEqual(groups.get("Anthropic"), [anthropic]);
});

function makeHome(t, prefix = "fh-picker-scope-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const stateFile = join(root, "desktop-state.json");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const prevHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
	});
	return { root, home, cwd, stateFile };
}

function makeMemoryStorage(initial = {}) {
	const map = new Map(Object.entries(initial));
	return {
		map,
		getItem(key) {
			return map.has(key) ? map.get(key) : null;
		},
		setItem(key, value) {
			map.set(key, String(value));
		},
	};
}

test("a queued model change applies to the originating session after the active session changes", async (t) => {
	const { home, stateFile } = makeHome(t);
	writeSettings({ sandbox: "host", model: "gpt-6.1-sol", reasoning_effort: "medium", auth: "none" }, home);
	const workspace = new DesktopWorkspace(stateFile);
	const sessionA = workspace.newSession().session.meter.sessionId;
	const request = { scope: "session", sessionId: sessionA, model: "gpt-6.2-sol", reasoningEffort: "high" };
	const sessionB = workspace.newSession().session.meter.sessionId;
	const configB = () => readSessionConfig(join(home, "sessions", sessionB));
	const originalB = configB();
	const defaults = readSettings(home);

	const response = await workspace.saveSettings(request);

	assert.equal(response.session.meter.sessionId, sessionB);
	const updatedA = readSessionConfig(join(home, "sessions", sessionA));
	assert.equal(updatedA.model, request.model);
	assert.equal(updatedA.reasoning_effort, request.reasoningEffort);
	assert.deepEqual(configB(), originalB);
	assert.deepEqual(readSettings(home), defaults);
});

test("#186 profile safety: StoredProfile preserves saved models across Settings toggles, rename, activation, and delete", async (t) => {
	const { home } = makeHome(t);
	writeSettings({
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4101/v1",
		auth: "none",
		model: "shared-model",
		reasoning_effort: "high",
		sandbox: "host",
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Profile A",
				config: {
					provider: "openai-responses",
					api_base: "http://127.0.0.1:4101/v1",
					auth: "none",
					model: "shared-model",
					reasoning_effort: "high",
				},
				models: ["shared-model", "a-only-1", "a-only-2"],
			},
			"prof-b": {
				name: "Profile B",
				config: {
					provider: "openai-chat",
					api_base: "http://127.0.0.1:4102/v1",
					auth: "none",
					model: "shared-model",
					reasoning_effort: "medium",
				},
				models: ["shared-model", "b-only-1"],
			},
			"prof-c": {
				name: "Profile C",
				config: {
					provider: "openai-chat",
					api_base: "http://127.0.0.1:4103/v1",
					auth: "none",
					model: "c-model",
				},
				models: ["c-model"],
			},
		},
	}, home);

	// 1. Settings feature toggles (theme / language / reasoningEffort / nextQuestion)
	await saveDefaults(home, { scope: "defaults", model: "", theme: "light", language: "zh-CN", nextQuestion: true });
	let raw = readSettings(home);
	assert.deepEqual(raw.connections["prof-a"].models, ["shared-model", "a-only-1", "a-only-2"]);
	assert.deepEqual(raw.connections["prof-b"].models, ["shared-model", "b-only-1"]);
	assert.deepEqual(raw.connections["prof-c"].models, ["c-model"]);

	// 2. Rename & update model on Profile A
	await saveDefaults(home, {
		scope: "defaults",
		connectionId: "prof-a",
		connectionName: "Profile A Renamed",
		model: "a-only-1",
	});
	raw = readSettings(home);
	assert.equal(raw.connections["prof-a"].name, "Profile A Renamed");
	assert.deepEqual(raw.connections["prof-a"].models, ["shared-model", "a-only-1", "a-only-2"]);
	assert.deepEqual(raw.connections["prof-b"].models, ["shared-model", "b-only-1"]);

	// 3. Activate Profile B (must preserve models on BOTH outgoing prof-a and incoming prof-b!)
	await saveDefaults(home, {
		scope: "defaults",
		operation: "activate",
		connectionId: "prof-b",
		model: "b-only-1",
	});
	raw = readSettings(home);
	assert.equal(raw.active_connection, "prof-b");
	assert.deepEqual(raw.connections["prof-a"].models, ["shared-model", "a-only-1", "a-only-2"]);
	assert.deepEqual(raw.connections["prof-b"].models, ["shared-model", "b-only-1"]);
	assert.deepEqual(raw.connections["prof-c"].models, ["c-model"]);

	// 4. Delete Profile C (must preserve models on remaining profiles)
	await saveDefaults(home, {
		scope: "defaults",
		operation: "delete",
		connectionId: "prof-c",
		confirm: true,
		model: "",
	});
	raw = readSettings(home);
	assert.equal("prof-c" in raw.connections, false);
	assert.deepEqual(raw.connections["prof-a"].models, ["shared-model", "a-only-1", "a-only-2"]);
	assert.deepEqual(raw.connections["prof-b"].models, ["shared-model", "b-only-1"]);
});

test("#186 connection scope identity: explicit profiles, continued sessions, overrides, and zero credential leaks", (t) => {
	const { home, cwd, stateFile } = makeHome(t);
	writeSettings({
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4201/v1",
		api_key_env: "KEY_A",
		auth: "none",
		model: "shared-slug",
		sandbox: "host",
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Profile A",
				config: {
					provider: "openai-responses",
					api_base: "http://127.0.0.1:4201/v1",
					api_key_env: "KEY_A",
					auth: "none",
					model: "shared-slug",
				},
			},
			"prof-b": {
				name: "Profile B",
				config: {
					provider: "openai-responses",
					api_base: "http://127.0.0.1:4202/v1",
					api_key_env: "KEY_B",
					auth: "none",
					model: "shared-slug",
				},
			},
		},
	}, home);

	// Linked session on prof-a resolves to prof-a even if active default later changes
	const linkedA = resolveSessionConnectionScope({
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4201/v1",
		api_key_env: "KEY_A",
		auth: "none",
		model: "shared-slug",
		connection_id: "prof-a",
	}, home);
	assert.deepEqual(linkedA, { connectionId: "prof-a", connectionScope: "prof-a" });

	// Overridden session (same connection_id but different api_base) is unlinked -> adhoc scope
	const overridden = resolveSessionConnectionScope({
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4999/v1",
		api_key_env: "KEY_A",
		auth: "none",
		model: "shared-slug",
		connection_id: "prof-a",
	}, home);
	assert.equal(overridden.connectionId, null);
	assert.match(overridden.connectionScope, /^adhoc:[0-9a-f]{16}$/);

	// Two unlinked CLI sessions on Endpoints A and B with identical model slug get distinct adhoc scopes != "current"
	const unlinkedA = resolveSessionConnectionScope({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:5001/v1",
		api_key_env: "OPENAI_API_KEY",
		auth: "none",
		model: "shared-slug",
	}, home);
	const unlinkedATrailing = resolveSessionConnectionScope({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:5001/v1/",
		api_key_env: "OPENAI_API_KEY",
		auth: "none",
		model: "shared-slug",
	}, home);
	const unlinkedB = resolveSessionConnectionScope({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:5002/v1",
		api_key_env: "OPENAI_API_KEY",
		auth: "none",
		model: "shared-slug",
	}, home);
	assert.equal(unlinkedA.connectionId, null);
	assert.equal(unlinkedB.connectionId, null);
	assert.equal(unlinkedA.connectionScope, unlinkedATrailing.connectionScope);
	assert.notEqual(unlinkedA.connectionScope, unlinkedB.connectionScope);
	assert.notEqual(unlinkedA.connectionScope, "current");
	assert.notEqual(unlinkedB.connectionScope, "current");

	// Credentials in URLs or invalid key names must NEVER affect or appear in scope keys
	const cleanScope = adhocConnectionScope({
		provider: "openai-chat",
		api_base: "https://api.example.invalid/v1",
		api_key_env: "OPENAI_API_KEY",
		auth: "api_key",
	});
	const withCreds = adhocConnectionScope({
		provider: "openai-chat",
		api_base: "https://user:SUPER_SECRET_PASS@api.example.invalid/v1?api_key=sk-secret-123#frag",
		api_key_env: "OPENAI_API_KEY",
		auth: "api_key",
	});
	assert.equal(withCreds, cleanScope);
	assert.equal(withCreds.includes("SUPER_SECRET_PASS"), false);
	assert.equal(withCreds.includes("sk-secret-123"), false);
	assert.equal(withCreds.includes("api.example.invalid"), false);

	// DesktopWorkspace.view() populates Meter.connectionId & Meter.connectionScope for both linked and unlinked sessions
	const sLinked = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	writeSessionConfig(sLinked.dir, {
		...readSessionConfig(sLinked.dir),
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4201/v1",
		api_key_env: "KEY_A",
		auth: "none",
		model: "shared-slug",
		connection_id: "prof-a",
	});
	const sUnlinked = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const rawUnlinked = {
		...readSessionConfig(sUnlinked.dir),
		provider: "openai-chat",
		api_base: "http://127.0.0.1:5002/v1",
		api_key_env: "OPENAI_API_KEY",
		auth: "none",
		model: "shared-slug",
	};
	delete rawUnlinked["connection_id"];
	writeSessionConfig(sUnlinked.dir, rawUnlinked);

	const ws = new DesktopWorkspace(stateFile, () => {});
	ws.setProject(cwd);
	const viewLinked = ws.openSession(sLinked.id);
	assert.equal(viewLinked.session?.meter.connectionId, "prof-a");
	assert.equal(viewLinked.session?.meter.connectionScope, "prof-a");

	const viewUnlinked = ws.openSession(sUnlinked.id);
	assert.equal(viewUnlinked.session?.meter.connectionId, null);
	assert.equal(viewUnlinked.session?.meter.connectionScope, unlinkedB.connectionScope);

	const desktopSettings = readDesktopSettings(home, readSessionConfig(sUnlinked.dir));
	assert.equal(desktopSettings.session?.connectionId, null);
	assert.equal(desktopSettings.session?.connectionScope, unlinkedB.connectionScope);
	assert.equal(desktopSettings.defaults.connectionScope, "prof-a");
});

test("#186 scoped localStorage lists preserve legacy fallback without deleting legacy keys", () => {
	const storage = makeMemoryStorage({
		"freehand.modelPicker.favorites": JSON.stringify(["shared-slug"]),
		"freehand.modelPicker.recent": JSON.stringify(["shared-slug"]),
	});

	// Both prof-a and prof-b inherit legacy lists until written
	assert.deepEqual(readScopedModelList("favorites", "prof-a", storage), ["shared-slug"]);
	assert.deepEqual(readScopedModelList("favorites", "prof-b", storage), ["shared-slug"]);
	assert.deepEqual(readScopedModelList("recent", "prof-a", storage), ["shared-slug"]);
	assert.deepEqual(readScopedModelList("recent", "prof-b", storage), ["shared-slug"]);

	// Unstar shared-slug on prof-b only -> prof-b becomes [], prof-a still inherits legacy, legacy key intact!
	writeScopedModelList("favorites", "prof-b", [], storage);
	assert.deepEqual(readScopedModelList("favorites", "prof-b", storage), []);
	assert.deepEqual(readScopedModelList("favorites", "prof-a", storage), ["shared-slug"]);
	assert.equal(storage.getItem("freehand.modelPicker.favorites"), JSON.stringify(["shared-slug"]));

	// Record recent on prof-b -> prof-a unaffected, unlinked adhoc scopes isolated
	writeScopedModelList("recent", "prof-b", ["b-model"], storage);
	assert.deepEqual(readScopedModelList("recent", "prof-b", storage), ["b-model"]);
	assert.deepEqual(readScopedModelList("recent", "prof-a", storage), ["shared-slug"]);
	assert.equal(storage.getItem("freehand.modelPicker.recent"), JSON.stringify(["shared-slug"]));

	// Adhoc scopes stay isolated from each other and from "current"
	writeScopedModelList("favorites", "adhoc:aaaaaaaaaaaaaaaa", ["shared-slug"], storage);
	writeScopedModelList("favorites", "adhoc:bbbbbbbbbbbbbbbb", [], storage);
	assert.deepEqual(readScopedModelList("favorites", "adhoc:aaaaaaaaaaaaaaaa", storage), ["shared-slug"]);
	assert.deepEqual(readScopedModelList("favorites", "adhoc:bbbbbbbbbbbbbbbb", storage), []);

	// Prototype keys are safely normalized without throwing or polluting Object.prototype
	writeScopedModelList("favorites", "__proto__", ["proto-safe"], storage);
	assert.deepEqual(readScopedModelList("favorites", "current", storage), ["proto-safe"]);
	assert.equal(({}).hasOwnProperty.call(Object.prototype, "proto-safe"), false);
});
