import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthStore } from "@freehandts/core";
import { createSession, newSessionConfig, readSessionConfig, readSettings, writeSettings } from "@freehandts/host";
import { parseSettingsChange, readDesktopSettings, saveDefaults } from "../dist/settings.js";

function sandbox(t) {
	const root = mkdtempSync(join(tmpdir(), "freehand-desktop-tier-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { home, cwd };
}

test("desktop processing tier round-trip, clear, custom preservation, and existing session snapshot", async (t) => {
	const { home, cwd } = sandbox(t);
	writeSettings({ provider: "openai-responses", model: "custom", reasoning_effort: "high" }, home);
	const existing = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const existingBefore = readSessionConfig(existing.dir);

	assert.equal(readDesktopSettings(home, existingBefore).defaults.serviceTier, null);

	// Explicit priority.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", model: "custom", serviceTier: "priority",
	}));
	assert.equal(readSettings(home).service_tier, "priority");
	assert.equal(readSettings(home).reasoning_effort, "high");
	assert.equal(newSessionConfig(cwd, { interactive: true, homeDir: home }).service_tier, "priority");
	assert.deepEqual(readSessionConfig(existing.dir), existingBefore);

	// Explicit default is distinct from unset.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", model: "custom", serviceTier: "default",
	}));
	assert.equal(readSettings(home).service_tier, "default");
	assert.equal(readDesktopSettings(home, null).defaults.serviceTier, "default");

	// Clear removes service_tier key completely.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", model: "custom", serviceTier: null,
	}));
	assert.equal("service_tier" in readSettings(home), false);
	assert.equal(readDesktopSettings(home, null).defaults.serviceTier, null);

	// Custom/future tier name survives read and unrelated saves.
	writeSettings({ provider: "openai-responses", model: "custom", service_tier: "future-tier" }, home);
	assert.equal(readDesktopSettings(home, null).defaults.serviceTier, "future-tier");
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", model: "custom-next",
	}));
	assert.equal(readSettings(home).service_tier, "future-tier");
	assert.deepEqual(readSessionConfig(existing.dir), existingBefore);
});

test("per-model tier overrides support explicit values, inherit connection, preserve other model options, and clear on protocol switch", async (t) => {
	const { home, cwd } = sandbox(t);
	writeSettings({
		provider: "openai-responses",
		model: "custom-a",
		service_tier: "priority",
		model_options: {
			"custom-a": { max_output_tokens: 4096, service_tier: "flex" },
			"custom-b": { service_tier: "future-override" },
		},
	}, home);

	// Connection view shows connection default ("priority"), NOT custom-a's per-model override ("flex").
	const view = readDesktopSettings(home, null);
	assert.equal(view.defaults.serviceTier, "priority");
	assert.deepEqual(view.defaults.modelOptions, {
		"custom-a": { serviceTier: "flex" },
		"custom-b": { serviceTier: "future-override" },
	});

	// Setting custom-a to null ("Inherit connection") removes service_tier while preserving max_output_tokens.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		model: "custom-a",
		modelTierOverrides: { "custom-a": null, "custom-b": "future-override" },
	}));
	assert.deepEqual(readSettings(home).model_options, {
		"custom-a": { max_output_tokens: 4096 },
		"custom-b": { service_tier: "future-override" },
	});
	assert.equal(newSessionConfig(cwd, { interactive: true, homeDir: home }).service_tier, "priority");

	// Setting explicit "default" overrides connection "priority".
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		model: "custom-a",
		modelTierOverrides: { "custom-a": "default" },
	}));
	assert.deepEqual(readSettings(home).model_options, {
		"custom-a": { max_output_tokens: 4096, service_tier: "default" },
	});
	assert.equal(newSessionConfig(cwd, { interactive: true, homeDir: home }).service_tier, "default");

	// Switching protocol to openai-chat clears top-level service_tier and strips per-model service_tier while keeping max_output_tokens.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		provider: "openai-chat",
		endpoint: "http://localhost:9000/v1",
		auth: "none",
		model: "custom-a",
	}));
	const afterSwitch = readSettings(home);
	assert.equal("service_tier" in afterSwitch, false);
	assert.deepEqual(afterSwitch.model_options, { "custom-a": { max_output_tokens: 4096 } });
});

test("invalid service_tier inputs and session-scoped connection mutations fail before writing", async (t) => {
	const { home } = sandbox(t);
	writeSettings({ provider: "openai-responses", model: "kept", service_tier: "priority" }, home);
	const before = readSettings(home);

	for (const bad of [true, 123, [], {}, "", " priority", "priority\n", "a".repeat(101)]) {
		assert.throws(
			() => parseSettingsChange({ scope: "defaults", model: "not-saved", serviceTier: bad }),
			/Service tier must be a nonempty name/,
		);
		assert.throws(
			() => parseSettingsChange({ scope: "defaults", model: "not-saved", modelTierOverrides: { custom: bad } }),
			/Service tier must be a nonempty name/,
		);
	}
	assert.throws(
		() => parseSettingsChange({ scope: "session", model: "custom", serviceTier: "priority" }),
		/keep their connection settings/,
	);
	assert.throws(
		() => parseSettingsChange({ scope: "session", operation: "activate", connectionId: "other" }),
		/keep their connection settings/,
	);
	assert.deepEqual(readSettings(home), before);
});

test("connection profiles materialize only on write, support CRUD/activate/delete, and isolate credentials and existing sessions", async (t) => {
	const { home, cwd } = sandbox(t);
	const auth = new AuthStore(home);

	// Reading settings on a fresh home never writes config.json.
	const fresh = readDesktopSettings(home, null);
	assert.equal(existsSync(join(home, "config.json")), false);
	assert.equal(fresh.activeConnection, "current");
	assert.equal(fresh.connections.length, 1);

	// Create first active connection with priority tier.
	writeSettings({ provider: "openai-responses", model: "gpt-a", service_tier: "priority" }, home);
	const sessionA = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const sessionABefore = readSessionConfig(sessionA.dir);

	// Add a second non-default profile without switching active_connection; gets isolated key variable.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		connectionId: "",
		connectionName: "Local Chat",
		makeDefault: false,
		provider: "openai-chat",
		endpoint: "http://127.0.0.1:11434/v1",
		auth: "api_key",
		apiKey: "local-profile-secret",
		model: "llama-local",
	}));
	const afterAdd = readDesktopSettings(home, null);
	assert.equal(afterAdd.connections.length, 2);
	assert.equal(afterAdd.activeConnection, "current");
	assert.equal(readSettings(home).service_tier, "priority");
	const added = afterAdd.connections.find((item) => item.name === "Local Chat");
	assert.ok(added && !added.active);
	assert.match(added.connection.keyName, /^FREEHANDTS_CONNECTION_[A-F0-9]+_API_KEY$/);
	assert.equal(auth.resolveApiKey(added.connection.keyName), "local-profile-secret");

	// Deleting the active profile is refused.
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({
			scope: "defaults", operation: "delete", connectionId: "current", confirm: true,
		})),
		/Choose another default connection before deleting/,
	);

	// Activating the second profile switches top-level settings for new sessions without changing existing sessionA.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", operation: "activate", connectionId: added.id,
	}));
	assert.equal(readDesktopSettings(home, null).activeConnection, added.id);
	assert.equal("service_tier" in readSettings(home), false);
	assert.equal(newSessionConfig(cwd, { interactive: true, homeDir: home }).provider, "openai-chat");
	assert.deepEqual(readSessionConfig(sessionA.dir), sessionABefore);

	// Reactivate original profile -> priority returns; delete inactive profile -> key and session remain intact.
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", operation: "activate", connectionId: "current",
	}));
	assert.equal(readSettings(home).service_tier, "priority");
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults", operation: "delete", connectionId: added.id, confirm: true,
	}));
	assert.equal(readDesktopSettings(home, null).connections.length, 1);
	assert.equal(auth.resolveApiKey(added.connection.keyName), "local-profile-secret");
	assert.deepEqual(readSessionConfig(sessionA.dir), sessionABefore);
});
