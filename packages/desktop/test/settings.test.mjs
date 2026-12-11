import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthStore } from "@freehandts/core";
import { readSettings, writeSettings } from "@freehandts/host";
import { parseSettingsChange, readDesktopSettings, saveDefaults } from "../dist/settings.js";

function home(t) {
	const path = mkdtempSync(join(tmpdir(), "freehand-desktop-settings-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

test("desktop defaults to host sandbox mode across fresh and existing homes unless explicitly configured", (t) => {
	const fresh = home(t);
	assert.equal(readDesktopSettings(fresh, null).sandbox, "host");
	const upstream = home(t);
	writeSettings({ model: "existing" }, upstream);
	assert.equal(readDesktopSettings(upstream, null).sandbox, "host");
	const legacyTs = home(t);
	writeSettings({ model: "existing" }, legacyTs);
	mkdirSync(join(legacyTs, "sandbox-policies"), { recursive: true });
	writeFileSync(join(legacyTs, "sandbox-policies", "legacy.json"), JSON.stringify({ mode: "native" }));
	assert.equal(readDesktopSettings(legacyTs, null).sandbox, "host");
	for (const sandbox of ["host", "native", "docker"]) {
		writeSettings({ sandbox }, legacyTs);
		assert.equal(readDesktopSettings(legacyTs, null).sandbox, sandbox);
	}
});

test("desktop settings preserve unrelated configuration and never return existing keys", async (t) => {
	const directory = home(t);
	const auth = new AuthStore(directory);
	await auth.setApiKey("DESKTOP_TEST_OTHER_KEY", "other-existing-secret");
	writeSettings({ progress_updates: false, model_options: { custom: { max_output_tokens: 800 } } }, directory);
	await saveDefaults(directory, parseSettingsChange({
		scope: "defaults", provider: "anthropic", endpoint: "https://service.example/v1",
		model: "example-model", auth: "api_key", keyName: "DESKTOP_TEST_KEY", apiKey: "model-existing-secret",
		sandbox: "docker",
	}));
	const config = readSettings(directory);
	assert.deepEqual(config.model_options, { custom: { max_output_tokens: 800 } });
	assert.equal(config.progress_updates, false);
	assert.equal(config.sandbox, "docker");
	assert.equal(auth.resolveApiKey("DESKTOP_TEST_OTHER_KEY"), "other-existing-secret");
	const settings = readDesktopSettings(directory, { ...config, api_base: "https://service.example/v1?token=other-existing-secret" });
	assert.equal(settings.defaults.keySource, "saved");
	assert.equal(settings.session.endpointHidden, true);
	assert.equal(settings.session.endpoint, "");
	assert.doesNotMatch(JSON.stringify(settings), /existing-secret/);
});

test("gateway routing remains in effect when editing defaults", async (t) => {
	const directory = home(t);
	const gateway = { api_base: "https://gateway.example/v1", api_key_env: "DESKTOP_TEST_GATEWAY" };
	writeSettings({ gateway, model: "gpt-example", reasoning_effort: "medium" }, directory);
	await saveDefaults(directory, parseSettingsChange({ scope: "defaults", model: "vendor/claude-example", apiKey: "gateway-secret" }));
	assert.deepEqual(readSettings(directory).gateway, gateway);
	assert.equal(readSettings(directory).reasoning_effort, "medium");
	const view = readDesktopSettings(directory, null).defaults;
	assert.equal(view.provider, "anthropic");
	assert.equal(view.endpoint, "https://gateway.example");
	assert.equal(view.gateway, true);
	assert.equal(view.keySource, "saved");
	await assert.rejects(saveDefaults(directory, parseSettingsChange({
		scope: "defaults", model: "gpt-example", endpoint: "https://another.example/v1",
	})), /gateway settings/);
});

test("reject endpoint credentials and attempts to rebind saved sessions", () => {
	assert.throws(() => parseSettingsChange({
		scope: "defaults", model: "example", endpoint: "https://user:secret@service.example",
	}), /without embedded credentials/);
	assert.throws(() => parseSettingsChange({
		scope: "session", model: "example", provider: "gemini",
	}), /keep their connection settings/);
});

test("saving a key for a custom endpoint preserves the provider key", async (t) => {
	const directory = home(t);
	const store = new AuthStore(directory);
	await store.setApiKey("OPENAI_API_KEY", "provider-fixture");
	for (const connectionId of [undefined, ""]) {
		await saveDefaults(directory, parseSettingsChange({
			scope: "defaults", connectionId, makeDefault: connectionId === "" ? true : undefined,
			provider: "openai-responses", endpoint: "https://gateway.example/v1",
			model: "custom-model", auth: "api_key", apiKey: "gateway-fixture",
		}));
		const selected = readSettings(directory).api_key_env;
		assert.match(selected, /^FREEHANDTS_CONNECTION_/);
		assert.equal(store.apiKeys()[selected], "gateway-fixture");
		assert.equal(store.apiKeys().OPENAI_API_KEY, "provider-fixture");
	}
});

test("openai-chat provider default omits OPENAI_API_KEY so switching to custom endpoint does not leak it", async (t) => {
	const directory = home(t);
	const settings = readDesktopSettings(directory, null);
	const chatProvider = settings.providers.find((p) => p.name === "openai-chat");
	assert.ok(chatProvider);
	assert.equal(chatProvider.endpoint, "");
	assert.equal(chatProvider.keyName, "");
	await saveDefaults(directory, parseSettingsChange({
		scope: "defaults",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		auth: "auto",
	}));
	await saveDefaults(directory, parseSettingsChange({
		scope: "defaults",
		provider: "openai-chat",
		endpoint: "http://127.0.0.1:8080/v1",
		model: "local-model",
		auth: "auto",
	}));
	assert.equal(readSettings(directory).api_key_env, null);
});
