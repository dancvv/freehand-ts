import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession, readSessionConfig, readSettings, writeSessionConfig, writeSettings } from "@freehandts/host";
import {
	effortUiLabel,
	fitEffortClient,
	formatEffortChangeNotice,
} from "../dist/effort-ui.js";
import {
	parseSettingsChange,
	readDefaultConnectionSummary,
	readDesktopSettings,
	saveDefaults,
} from "../dist/settings.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function makeHome(t, prefix = "fh-wave2a-desktop-") {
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

test("#113 operation=models validates bounds, cleans/dedups, resets on [], never leaks to top-level or sessions, and handles malformed hand-edits", async (t) => {
	const { home, cwd, stateFile } = makeHome(t);
	writeSettings({
		provider: "openai-chat",
		api_base: "http://127.0.0.1:9101/v1",
		auth: "none",
		model: "one",
		sandbox: "host",
		active_connection: "prof-a",
		connections: {
			"prof-a": {
				name: "Endpoint A",
				config: { provider: "openai-chat", api_base: "http://127.0.0.1:9101/v1", auth: "none", model: "one" },
			},
			"prof-b": {
				name: "Endpoint B",
				config: { provider: "openai-chat", api_base: "http://127.0.0.1:9102/v1", auth: "none", model: "one" },
			},
		},
	}, home);

	// Invalid payloads rejected cleanly
	assert.throws(() => parseSettingsChange({ scope: "session", operation: "models", connectionId: "prof-a", models: ["one"] }), /keep their connection settings/);
	assert.throws(() => parseSettingsChange({ scope: "defaults", operation: "models", models: ["one"] }), /Choose a connection/);
	assert.throws(() => parseSettingsChange({ scope: "defaults", operation: "models", connectionId: "prof-a", models: "bad" }), /list of model IDs/);
	assert.throws(() => parseSettingsChange({ scope: "defaults", operation: "models", connectionId: "prof-a", models: ["ok", 42] }), /list of model IDs/);
	assert.throws(() => parseSettingsChange({ scope: "defaults", operation: "models", connectionId: "prof-a", models: ["m".repeat(1001)] }), /1-1000 characters \(got 1001\)/);
	assert.throws(() => parseSettingsChange({ scope: "defaults", operation: "models", connectionId: "prof-a", models: ["a\nb"] }), /single line without control characters/);
	assert.throws(() => parseSettingsChange({ scope: "defaults", operation: "models", connectionId: "prof-a", models: Array.from({ length: 1001 }, (_, i) => `m${i}`) }), /up to 1000 model IDs \(got 1001\)/);
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({ scope: "defaults", operation: "models", connectionId: "missing", models: ["x"] })),
		/Connection not found/,
	);

	// Clean, dedup, save per profile without touching top-level or other profile
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		operation: "models",
		connectionId: "prof-a",
		models: [" one ", "two", "one", "", "three"],
	}));
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		operation: "models",
		connectionId: "prof-b",
		models: ["one", "b-only"],
	}));
	let raw = readSettings(home);
	assert.equal("models" in raw, false, "models must never be mirrored to top-level config.json");
	assert.deepEqual(raw.connections["prof-a"].models, ["one", "two", "three"]);
	assert.deepEqual(raw.connections["prof-b"].models, ["one", "b-only"]);

	const ws = new DesktopWorkspace(stateFile);
	ws.setProject(cwd);
	const created = ws.newSession();
	const sid = created.session.meter.sessionId;
	const sessCfg = readSessionConfig(join(home, "sessions", sid));
	assert.equal("models" in sessCfg, false, "models must never leak into session config.json");
	assert.equal(sessCfg.connection_id, "prof-a");

	let desktopSettings = ws.settings();
	assert.equal(desktopSettings.persisted, true);
	assert.deepEqual(desktopSettings.defaultModels, ["one", "two", "three"]);
	assert.deepEqual(desktopSettings.sessionModels, ["one", "two", "three"]);
	assert.deepEqual(desktopSettings.connections.find((c) => c.id === "prof-a")?.models, ["one", "two", "three"]);
	assert.deepEqual(desktopSettings.connections.find((c) => c.id === "prof-b")?.models, ["one", "b-only"]);

	// Renaming or changing model on the same service keeps prof-a's saved list
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		connectionId: "prof-a",
		connectionName: "Endpoint A Renamed",
		model: "two",
	}));
	raw = readSettings(home);
	assert.deepEqual(raw.connections["prof-a"].models, ["one", "two", "three"]);

	// PR#209: moving prof-a to another endpoint drops its stale saved list so discovery runs for the new service
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		connectionId: "prof-a",
		connectionName: "Endpoint A Moved",
		model: "one",
		endpoint: "http://127.0.0.1:9199/v1",
	}));
	raw = readSettings(home);
	assert.equal("models" in raw.connections["prof-a"], false, "changing endpoint must drop saved model list");
	desktopSettings = ws.settings();
	assert.equal(desktopSettings.sessionModels, null, "old session after endpoint edit must fall back to discovery");
	assert.equal(desktopSettings.defaultModels, null, "new sessions on moved profile must not inherit old endpoint models");

	// Re-save models on the new endpoint, hand-edit flat api_base to another host, and verify rename drops stale models
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		operation: "models",
		connectionId: "prof-a",
		models: ["one", "new-two"],
	}));
	assert.deepEqual(readSettings(home).connections["prof-a"].models, ["one", "new-two"]);
	const handEdited = readSettings(home);
	handEdited.api_base = "http://127.0.0.1:9200/v1";
	writeSettings(handEdited, home);
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		connectionId: "prof-a",
		connectionName: "Renamed After Hand Edit",
		model: "one",
	}));
	assert.equal("models" in readSettings(home).connections["prof-a"], false, "rename after hand-edited top-level endpoint must drop stale models");

	// Re-save models on the hand-edited endpoint, then verify reset with models: [] removes key cleanly
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		operation: "models",
		connectionId: "prof-a",
		models: ["one", "new-two"],
	}));
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		operation: "models",
		connectionId: "prof-a",
		models: [],
	}));
	raw = readSettings(home);
	assert.equal("models" in raw.connections["prof-a"], false);
	assert.equal(readDesktopSettings(home, null).defaultModels, null);

	// Hand-edited malformed models ("abc" / 5) are ignored in overview and dropped on rename/save without splitting!
	raw.connections["prof-a"].models = "abc";
	raw.connections["prof-b"].models = 5;
	writeSettings(raw, home);
	const overviewMalformed = readDesktopSettings(home, null);
	assert.equal(overviewMalformed.connections.find((c) => c.id === "prof-a")?.models, null);
	assert.equal(overviewMalformed.connections.find((c) => c.id === "prof-b")?.models, null);
	await saveDefaults(home, parseSettingsChange({
		scope: "defaults",
		connectionId: "prof-a",
		connectionName: "Renamed A",
		model: "one",
	}));
	assert.equal("models" in readSettings(home).connections["prof-a"], false);
});

test("#184-ui Desktop per-service efforts: same model on two endpoints, stale effort fitting, explicit rejection, and blank first-use isolation", async (t) => {
	const { home, cwd, stateFile } = makeHome(t);

	// Blank install: persisted === false, defaultReady === false
	const blankSettings = readDesktopSettings(home, null);
	assert.equal(blankSettings.persisted, false);
	assert.equal(readDefaultConnectionSummary(home).ready, false);

	// Configure two profiles sharing the same model slug "kimi-k3.1-pro":
	// Profile A points at direct api.moonshot.ai (takes low, high, max)
	// Profile B points at a local gateway 127.0.0.1:4000 (takes default low, medium, high, xhigh, max)
	writeSettings({
		provider: "openai-chat",
		api_base: "https://api.moonshot.ai/v1",
		auth: "none",
		model: "kimi-k3.1-pro",
		reasoning_effort: "medium", // stale/unavailable for Moonshot -> must fit to "high"!
		sandbox: "host",
		active_connection: "moon",
		connections: {
			moon: {
				name: "Moonshot",
				config: {
					provider: "openai-chat",
					api_base: "https://api.moonshot.ai/v1",
					auth: "none",
					model: "kimi-k3.1-pro",
					reasoning_effort: "medium",
				},
				models: ["kimi-k3.1-pro", "kimi-k2.6", "kimi-k2.7-code"],
			},
			gw: {
				name: "Local Gateway",
				config: {
					provider: "openai-chat",
					api_base: "http://127.0.0.1:4000/v1",
					auth: "none",
					model: "kimi-k3.1-pro",
					reasoning_effort: "medium",
				},
				models: ["kimi-k3.1-pro"],
			},
		},
	}, home);

	const summaryMoon = readDefaultConnectionSummary(home);
	assert.equal(summaryMoon.reasoningEffort, "high");
	assert.deepEqual(summaryMoon.efforts, ["low", "high", "max"]);

	const settingsMoon = readDesktopSettings(home, null);
	assert.deepEqual(settingsMoon.defaultModelEfforts?.["kimi-k3.1-pro"], ["low", "high", "max"]);
	assert.deepEqual(settingsMoon.defaultModelEfforts?.["kimi-k2.6"], ["none", "high"]);
	assert.deepEqual(settingsMoon.defaultModelEfforts?.["kimi-k2.7-code"], []);
	// Same model on Local Gateway gets full default efforts!
	const gwProfile = settingsMoon.connections.find((c) => c.id === "gw");
	assert.deepEqual(gwProfile?.connection.efforts, ["low", "medium", "high", "xhigh", "max"]);
	assert.equal(gwProfile?.connection.reasoningEffort, "medium");

	// Explicit unsupported effort on Moonshot is rejected in defaults and session scope
	await assert.rejects(
		saveDefaults(home, parseSettingsChange({ scope: "defaults", reasoningEffort: "medium" })),
		/kimi-k3\.1-pro takes the effort low, high or max/,
	);

	const ws = new DesktopWorkspace(stateFile);
	ws.setProject(cwd);
	const v1 = ws.newSession();
	assert.deepEqual(v1.session.meter.efforts, ["low", "high", "max"]);
	assert.equal(v1.session.meter.reasoningEffort, "high");

	await assert.rejects(
		ws.saveSettings({ scope: "session", model: "", reasoningEffort: "medium" }),
		/kimi-k3\.1-pro takes the effort low, high or max/,
	);

	// Switch to toggle-only kimi-k2.6 -> effort fits max/high -> high ("On"), allows "off" alias -> "none"
	await ws.saveSettings({ scope: "session", model: "", reasoningEffort: "max" });
	const vToggle = await ws.saveSettings({ scope: "session", model: "kimi-k2.6" });
	assert.deepEqual(vToggle.session.meter.efforts, ["none", "high"]);
	assert.equal(vToggle.session.meter.reasoningEffort, "high");
	const vOff = await ws.saveSettings({ scope: "session", model: "", reasoningEffort: "off" });
	assert.equal(vOff.session.meter.reasoningEffort, "none");

	// Switch to fixed-effort kimi-k2.7-code -> efforts === [], setting effort rejected
	const vFixed = await ws.saveSettings({ scope: "session", model: "kimi-k2.7-code" });
	assert.deepEqual(vFixed.session.meter.efforts, []);
	await assert.rejects(
		ws.saveSettings({ scope: "session", model: "", reasoningEffort: "high" }),
		/cannot be set/,
	);

	// Stale session on disk (written with unsupported effort) displays fitted effort without mutating disk
	const staleSession = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	writeSessionConfig(staleSession.dir, {
		...readSessionConfig(staleSession.dir),
		model: "kimi-k3.1-pro",
		reasoning_effort: "medium",
	});
	const vStale = ws.openSession(staleSession.id);
	assert.equal(vStale.session.meter.reasoningEffort, "high");
	assert.equal(readSessionConfig(staleSession.dir).reasoning_effort, "medium", "read-only open must not rewrite disk");

	// Pure client effort UI helpers
	assert.equal(effortUiLabel("none", ["none", "high"]), "Off");
	assert.equal(effortUiLabel("high", ["none", "high"]), "On");
	assert.equal(effortUiLabel("xhigh", ["low", "medium", "high", "xhigh", "max"]), "Extra high");
	assert.equal(fitEffortClient("medium", ["low", "high", "max"]), "high");
	assert.equal(fitEffortClient("low", ["none", "high"]), "high");
	assert.equal(
		formatEffortChangeNotice("medium", "high", "gpt-sol", ["low", "high", "max"]),
		"Reasoning effort Medium → High (gpt-sol takes Low, High, Max)",
	);
	assert.equal(formatEffortChangeNotice("high", "high", "gpt-sol", ["low", "high", "max"]), null);
	assert.equal(formatEffortChangeNotice("high", "high", "gpt-fixed", []), null);
});
