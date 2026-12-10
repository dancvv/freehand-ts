import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthStore, cloudConnection, CLOUD_PRESETS, connectionApiKey } from "@freehandts/core";
import { readSettings, writeSettings } from "@freehandts/host";
import {
	isConnectionReady,
	parseSettingsChange,
	probeDesktopConnection,
	readDesktopSettings,
	requireCredentials,
	saveDefaults,
} from "../dist/settings.js";
import { startWebServer } from "../dist/web-server.js";

function sandbox(t) {
	const dir = mkdtempSync(join(tmpdir(), "freehand-cloud-settings-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function environment(t, names) {
	for (const [name, value] of Object.entries(names)) {
		const prev = process.env[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
		t.after(() => {
			if (prev === undefined) delete process.env[name];
			else process.env[name] = prev;
		});
	}
}

test("desktop add/edit paths save all six cloud presets, preserve per-profile secrets, and preserve send_reasoning", async (t) => {
	const home = sandbox(t);
	environment(t, {
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		AZURE_OPENAI_API_KEY: undefined,
		ANTHROPIC_FOUNDRY_API_KEY: undefined,
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	writeSettings(
		{
			provider: "openai-responses",
			model: "gpt-6.1-sol",
			auth: "none",
			sandbox: "host",
			send_reasoning: false,
		},
		home,
	);

	const fixtures = [
		{ service: "bedrock", places: { region: "us-west-2" }, key: "bedrock-west-secret" },
		{ service: "bedrock-openai", places: { region: "eu-central-1" }, key: "bedrock-eu-secret" },
		{ service: "azure", places: { resource: "team-east", deployment: "gpt-deploy" }, key: "azure-east-secret" },
		{ service: "azure-claude", places: { resource: "team-west", deployment: "claude-deploy" }, key: "foundry-west-secret" },
		{ service: "vertex", places: { project: "team-dev", location: "global" }, key: undefined },
		{ service: "vertex-claude", places: { project: "team-dev", location: "us-central1" }, key: undefined },
	];

	for (const item of fixtures) {
		const built = cloudConnection(item.service, item.places);
		await saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: "",
				connectionName: built.name,
				provider: built.config.provider,
				endpoint: built.config.api_base,
				auth: built.config.auth,
				...(built.config.api_key_env ? { keyName: built.config.api_key_env } : {}),
				...(item.key ? { apiKey: item.key } : {}),
				model: built.config.model,
			}),
		);
	}

	const view = readDesktopSettings(home, null);
	// Original default + 6 new cloud profiles.
	assert.equal(view.connections.length, 7);
	assert.equal(readSettings(home).send_reasoning, false);
	assert.equal(readSettings(home).connections.current.config.send_reasoning, false);

	const auth = new AuthStore(home);
	const findByName = (name) => view.connections.find((c) => c.name === name);
	const bedrockView = findByName("Amazon Bedrock (us-west-2)");
	const bedrockOpenaiView = findByName("Bedrock (OpenAI API) (eu-central-1)");
	const azureView = findByName("Azure OpenAI (team-east)");
	const foundryView = findByName("Azure Foundry Claude (team-west)");
	assert.ok(bedrockView && bedrockOpenaiView && azureView && foundryView);
	assert.match(bedrockView.connection.keyName, /^FHT_CLOUD_BEDROCK_US_WEST_2__[A-Z0-9_]+$/);
	assert.match(bedrockOpenaiView.connection.keyName, /^FHT_CLOUD_BEDROCK_OPENAI_EU_CENTRAL_1__[A-Z0-9_]+$/);
	assert.match(azureView.connection.keyName, /^FHT_CLOUD_AZURE_TEAM_EAST__[A-Z0-9_]+$/);
	assert.match(foundryView.connection.keyName, /^FHT_CLOUD_AZURE_CLAUDE_TEAM_WEST__[A-Z0-9_]+$/);
	assert.equal(auth.resolveApiKey(bedrockView.connection.keyName), "bedrock-west-secret");
	assert.equal(auth.resolveApiKey(bedrockOpenaiView.connection.keyName), "bedrock-eu-secret");
	assert.equal(auth.resolveApiKey(azureView.connection.keyName), "azure-east-secret");
	assert.equal(auth.resolveApiKey(foundryView.connection.keyName), "foundry-west-secret");

	const vertexProfile = view.connections.find((c) => c.name === "Google Vertex AI (team-dev-global)");
	assert.ok(vertexProfile);
	assert.equal(vertexProfile.connection.auth, "google");
	assert.equal(vertexProfile.connection.keyName, "");
	assert.deepEqual(vertexProfile.models, [CLOUD_PRESETS.vertex.model]);

	// Edit existing Vertex profile model and activate it, then switch back and confirm send_reasoning survives.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: vertexProfile.id,
			model: "google/gemini-3.5-flash",
			makeDefault: true,
		}),
	);
	const afterEdit = readDesktopSettings(home, null);
	assert.equal(afterEdit.activeConnection, vertexProfile.id);
	const updatedVertex = afterEdit.connections.find((c) => c.id === vertexProfile.id);
	assert.equal(updatedVertex?.connection.model, "google/gemini-3.5-flash");
	assert.equal(updatedVertex?.connection.auth, "google");
	assert.deepEqual(updatedVertex?.models, [CLOUD_PRESETS.vertex.model, "google/gemini-3.5-flash"]);
	assert.equal(isConnectionReady(readSettings(home), home), true);
	assert.doesNotThrow(() => requireCredentials(readSettings(home), home));

	// Switch back to original profile and verify send_reasoning: false is still preserved.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			operation: "activate",
			connectionId: "current",
			model: "",
		}),
	);
	assert.equal(readSettings(home).send_reasoning, false);
	assert.equal(readSettings(home).connections.current.config.send_reasoning, false);

	// Edit existing Bedrock profile to rotate its secret without affecting Bedrock OpenAI.
	const bedrockProfile = afterEdit.connections.find((c) => c.name === "Amazon Bedrock (us-west-2)");
	assert.ok(bedrockProfile);
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: bedrockProfile.id,
			model: "global.anthropic.claude-sonnet-5-5",
			apiKey: "rotated-west-secret",
		}),
	);
	assert.equal(auth.resolveApiKey(bedrockProfile.connection.keyName), "rotated-west-secret");
	assert.equal(auth.resolveApiKey(bedrockOpenaiView.connection.keyName), "bedrock-eu-secret");
});

test("desktop isolates saved secrets for two same-region Bedrock accounts while preserving canonical and explicit shared env compatibility", async (t) => {
	const home = sandbox(t);
	environment(t, {
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		TEAM_SHARED_BEDROCK_KEY: "team-shared-env-secret",
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	// Pre-populate a legacy canonical Bedrock us-east-1 profile (as created by CLI or earlier versions).
	const east = cloudConnection("bedrock", { region: "us-east-1" }).config;
	const auth = new AuthStore(home);
	await auth.setApiKey("FHT_CLOUD_BEDROCK_US_EAST_1", "legacy-canonical-secret");
	writeSettings(
		{
			provider: "openai-responses",
			model: "gpt-6.1-sol",
			auth: "none",
			sandbox: "host",
			active_connection: "current",
			connections: {
				current: {
					name: "Default",
					config: { provider: "openai-responses", model: "gpt-6.1-sol", auth: "none" },
				},
				"legacy-east": {
					name: "Legacy Bedrock East",
					config: { ...east, api_key_env: "FHT_CLOUD_BEDROCK_US_EAST_1" },
				},
			},
		},
		home,
	);

	// Add two distinct Bedrock accounts in the exact same region (us-east-1).
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "",
			connectionName: "Bedrock Account A",
			provider: east.provider,
			endpoint: east.api_base,
			auth: "api_key",
			keyName: east.api_key_env,
			apiKey: "account-a-secret",
			model: east.model,
		}),
	);
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "",
			connectionName: "Bedrock Account B",
			provider: east.provider,
			endpoint: east.api_base,
			auth: "api_key",
			apiKey: "account-b-secret",
			model: east.model,
		}),
	);
	// Add a third profile using an explicit shared vendor env var and a fourth using a custom shared env var.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "",
			connectionName: "Bedrock Shared Vendor Env",
			provider: east.provider,
			endpoint: east.api_base,
			auth: "api_key",
			keyName: "AWS_BEARER_TOKEN_BEDROCK",
			model: east.model,
		}),
	);
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "",
			connectionName: "Bedrock Custom Shared Env",
			provider: east.provider,
			endpoint: east.api_base,
			auth: "api_key",
			keyName: "TEAM_SHARED_BEDROCK_KEY",
			model: east.model,
		}),
	);

	const view = readDesktopSettings(home, null);
	const legacy = view.connections.find((c) => c.id === "legacy-east");
	const acctA = view.connections.find((c) => c.name === "Bedrock Account A");
	const acctB = view.connections.find((c) => c.name === "Bedrock Account B");
	const sharedVendor = view.connections.find((c) => c.name === "Bedrock Shared Vendor Env");
	const sharedCustom = view.connections.find((c) => c.name === "Bedrock Custom Shared Env");
	assert.ok(legacy && acctA && acctB && sharedVendor && sharedCustom);

	assert.equal(legacy.connection.keyName, "FHT_CLOUD_BEDROCK_US_EAST_1");
	assert.match(acctA.connection.keyName, /^FHT_CLOUD_BEDROCK_US_EAST_1__[A-Z0-9_]+$/);
	assert.match(acctB.connection.keyName, /^FHT_CLOUD_BEDROCK_US_EAST_1__[A-Z0-9_]+$/);
	assert.notEqual(acctA.connection.keyName, acctB.connection.keyName);
	assert.equal(sharedVendor.connection.keyName, "AWS_BEARER_TOKEN_BEDROCK");
	assert.equal(sharedCustom.connection.keyName, "TEAM_SHARED_BEDROCK_KEY");

	// All three same-region secrets stay strictly isolated in AuthStore.
	const settings = readSettings(home);
	assert.equal(connectionApiKey(settings.connections["legacy-east"].config, auth), "legacy-canonical-secret");
	assert.equal(connectionApiKey(settings.connections[acctA.id].config, auth), "account-a-secret");
	assert.equal(connectionApiKey(settings.connections[acctB.id].config, auth), "account-b-secret");
	assert.equal(connectionApiKey(settings.connections[sharedCustom.id].config, auth), "team-shared-env-secret");
	assert.equal(sharedCustom.connection.keySource, "environment");

	// Editing legacy canonical profile in-place keeps its canonical key compatibility.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "legacy-east",
			model: "global.anthropic.claude-sonnet-5-5",
		}),
	);
	assert.equal(readSettings(home).connections["legacy-east"].config.api_key_env, "FHT_CLOUD_BEDROCK_US_EAST_1");
	assert.equal(auth.resolveApiKey("FHT_CLOUD_BEDROCK_US_EAST_1"), "legacy-canonical-secret");

	// Cross-endpoint and cross-vendor credential reuse are still rejected.
	await assert.rejects(
		saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: "",
				connectionName: "Stolen Region Key",
				provider: east.provider,
				endpoint: cloudConnection("bedrock", { region: "us-west-2" }).config.api_base,
				auth: "api_key",
				keyName: acctA.connection.keyName,
				model: east.model,
			}),
		),
		/different endpoint/,
	);
	await assert.rejects(
		saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: "",
				connectionName: "Wrong Vendor Key",
				provider: east.provider,
				endpoint: east.api_base,
				auth: "api_key",
				keyName: "AZURE_OPENAI_API_KEY",
				model: east.model,
			}),
		),
		/different endpoint/,
	);
});

test("desktop validates cloud credential targets, refuses keys on Google ADC, and reports unavailable catalogs offline", async (t) => {
	const home = sandbox(t);
	environment(t, {
		AWS_BEARER_TOKEN_BEDROCK: "env-aws-key",
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	writeSettings({ provider: "openai-responses", model: "gpt-6.1-sol", auth: "none", sandbox: "host" }, home);

	// Cannot save an API key on a Google ADC connection.
	const vertexCfg = cloudConnection("vertex", { project: "team-dev" }).config;
	await assert.rejects(
		saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: "",
				connectionName: "Vertex",
				provider: vertexCfg.provider,
				endpoint: vertexCfg.api_base,
				auth: "google",
				apiKey: "should-fail",
				model: vertexCfg.model,
			}),
		),
		/API key or Automatic authentication/,
	);

	// Cannot bind Google ADC to an arbitrary origin.
	await assert.rejects(
		saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: "",
				connectionName: "Bad Vertex",
				provider: "openai-chat",
				endpoint: "https://evil.example/v1",
				auth: "google",
				model: "google/gemini-4-neon",
			}),
		),
		/requires a Google Vertex/,
	);

	// Cannot reuse one region's FHT_CLOUD_* key on another region.
	const west = cloudConnection("bedrock", { region: "us-west-2" }).config;
	await assert.rejects(
		saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: "",
				connectionName: "Mismatched Bedrock",
				provider: west.provider,
				endpoint: west.api_base.replace("us-west-2", "eu-west-1"),
				auth: "api_key",
				keyName: west.api_key_env,
				model: west.model,
			}),
		),
		/different endpoint/,
	);

	// Vendor env fallback makes Bedrock ready and visible as environment keySource.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "",
			connectionName: "Bedrock Env",
			provider: west.provider,
			endpoint: west.api_base,
			auth: "api_key",
			keyName: west.api_key_env,
			model: west.model,
			makeDefault: true,
		}),
	);
	assert.equal(isConnectionReady(readSettings(home), home), true);
	const view = readDesktopSettings(home, null);
	assert.equal(view.defaults.keySource, "environment");

	// Probing Bedrock or Vertex reports unavailable without making any network call.
	t.mock.method(globalThis, "fetch", () => {
		throw new Error("unexpected network");
	});
	const bedrockProbe = await probeDesktopConnection(home, null, {
		scope: "defaults",
		provider: west.provider,
		endpoint: west.api_base,
		auth: "api_key",
		keyName: west.api_key_env,
		model: west.model,
	});
	assert.equal(bedrockProbe.ok, false);
	assert.equal(bedrockProbe.unavailable, true);
	assert.match(bedrockProbe.error ?? "", /no model-list endpoint/);

	const vertexProbe = await probeDesktopConnection(home, null, {
		scope: "defaults",
		provider: vertexCfg.provider,
		endpoint: vertexCfg.api_base,
		auth: "google",
		model: vertexCfg.model,
	});
	assert.equal(vertexProbe.ok, false);
	assert.equal(vertexProbe.unavailable, true);
	assert.match(vertexProbe.error ?? "", /no model-list endpoint/);
});

test("web server serves cloud preset UI controls and handles cloud profile add/edit/probe RPCs", async (t) => {
	const home = sandbox(t);
	const project = sandbox(t);
	environment(t, { FREEHANDTS_HOME: home, FREEHANDTS_NO_SYSTEM_PROXY: "1", NO_PROXY: "127.0.0.1,localhost" });
	writeSettings({ provider: "openai-responses", model: "gpt-6.1-sol", auth: "none", sandbox: "host" }, home);

	const server = await startWebServer({
		port: 0,
		host: "127.0.0.1",
		projectDir: project,
		stateFile: join(home, "web-state.json"),
	});
	t.after(() => server.close());

	const launch = new URL(server.launchUrl);
	const token = new URLSearchParams(launch.hash.slice(1)).get("token");
	assert.ok(token);
	const htmlRes = await fetch(launch);
	assert.equal(htmlRes.status, 200);
	assert.equal(htmlRes.headers.get("set-cookie"), null);
	const html = await htmlRes.text();
	assert.match(html, /id="settings-cloud-preset"/);
	assert.match(html, /id="settings-cloud-place"/);
	assert.match(html, /id="settings-cloud-location"/);
	assert.match(html, /<option value="google">Google Application Default Credentials<\/option>/);

	const rpc = async (channel, arg) => {
		const res = await fetch(`${server.baseUrl}/api/rpc/${encodeURIComponent(channel)}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				origin: launch.origin,
				"content-type": "application/json",
				"x-freehand-window-id": "cloud_test_win",
			},
			body: JSON.stringify(arg === undefined ? {} : { value: arg }),
		});
		assert.equal(res.status, 200);
		return await res.json();
	};

	const vc = cloudConnection("vertex-claude", { project: "team-dev", location: "us-central1" });
	const saved = await rpc("freehand:save-settings", {
		scope: "defaults",
		connectionId: "",
		connectionName: vc.name,
		provider: vc.config.provider,
		endpoint: vc.config.api_base,
		auth: vc.config.auth,
		model: vc.config.model,
	});
	assert.equal(saved.ok, true, JSON.stringify(saved));

	const probed = await rpc("freehand:probe-connection", {
		scope: "defaults",
		provider: vc.config.provider,
		endpoint: vc.config.api_base,
		auth: vc.config.auth,
		model: vc.config.model,
	});
	assert.equal(probed.ok, true);
	assert.equal(probed.data.ok, false);
	assert.equal(probed.data.unavailable, true);
	assert.match(probed.data.error, /no model-list endpoint/);

	const bundle = readFileSync(new URL("../dist/renderer.bundle.js", import.meta.url), "utf8");
	assert.ok(bundle.includes("Amazon Bedrock"), "Expected cloud presets in browser renderer bundle");
	assert.ok(bundle.includes("Vertex AI Claude"), "Expected Vertex AI Claude in browser renderer bundle");
	assert.ok(!bundle.includes("node:worker_threads"), "Browser bundle must stay Node-free");
});

function installSettingsDom(t) {
	class FakeElement {
		constructor(tag = "div", id = "") {
			this.tagName = tag.toUpperCase();
			this.id = id;
			this.hidden = false;
			this.disabled = false;
			this.value = "";
			this.checked = false;
			this.placeholder = "";
			this.textContent = "";
			this.className = "";
			this.type = "";
			this.label = "";
			this.open = false;
			this.dataset = {};
			this.attributes = new Map();
			this.children = [];
			this.listeners = new Map();
			this.classList = {
				_set: new Set(),
				add: (...names) => names.forEach((n) => this.classList._set.add(n)),
				remove: (...names) => names.forEach((n) => this.classList._set.delete(n)),
				toggle: (name, force) => {
					const on = force === undefined ? !this.classList._set.has(name) : Boolean(force);
					if (on) this.classList._set.add(name);
					else this.classList._set.delete(name);
					return on;
				},
				contains: (name) => this.classList._set.has(name),
			};
		}
		get options() {
			const out = [];
			const walk = (nodes) => {
				for (const node of nodes) {
					if (node.tagName === "OPTION") out.push(node);
					else if (node.children?.length) walk(node.children);
				}
			};
			walk(this.children);
			return out;
		}
		addEventListener(type, fn) {
			const list = this.listeners.get(type) ?? [];
			list.push(fn);
			this.listeners.set(type, list);
		}
		dispatch(type, extra = {}) {
			const event = { type, target: this, currentTarget: this, preventDefault() {}, ...extra };
			for (const fn of this.listeners.get(type) ?? []) fn(event);
		}
		append(...nodes) {
			for (const node of nodes) {
				if (typeof node === "string") this.textContent += node;
				else this.children.push(node);
			}
		}
		replaceChildren(...nodes) {
			this.children = [];
			this.append(...nodes);
		}
		after(..._nodes) {}
		remove() {}
		focus() {
			globalThis.document.activeElement = this;
		}
		scrollIntoView() {}
		showModal() {
			this.open = true;
		}
		close() {
			this.open = false;
		}
		setAttribute(k, v) {
			this.attributes.set(k, String(v));
		}
		getAttribute(k) {
			return this.attributes.get(k) ?? null;
		}
		removeAttribute(k) {
			this.attributes.delete(k);
		}
		querySelector() {
			return null;
		}
		querySelectorAll() {
			return [];
		}
		contains(target) {
			return target === this || this.children.some((c) => c.contains?.(target));
		}
	}
	class FakeDialogElement extends FakeElement {}
	class FakeFormElement extends FakeElement {}
	class FakeParagraphElement extends FakeElement {}
	class FakeFieldSetElement extends FakeElement {}
	class FakeButtonElement extends FakeElement {}
	class FakeSelectElement extends FakeElement {}
	class FakeOptionElement extends FakeElement {
		constructor(text = "", value = text) {
			super("option");
			this.textContent = text;
			this.value = value;
		}
	}
	class FakeInputElement extends FakeElement {}
	class FakeTextAreaElement extends FakeElement {}

	const ids = new Map();
	const make = (id, Ctor, tag) => {
		const el = new Ctor(tag, id);
		ids.set(id, el);
		return el;
	};
	make("settings-dialog", FakeDialogElement, "dialog");
	make("settings-form", FakeFormElement, "form");
	make("settings-error", FakeParagraphElement, "p");
	make("settings-controls", FakeFieldSetElement, "fieldset");
	for (const id of [
		"settings-close",
		"settings-cancel",
		"settings-save",
		"settings-profile-new",
		"settings-profile-activate",
		"settings-profile-delete",
		"settings-test-connection",
		"settings-model-list-add-btn",
		"settings-model-list-save",
		"settings-model-list-reset",
		"settings-add-model-tier",
		"settings-compaction-save",
		"settings-next-question",
		"settings-next-question-confirm",
		"settings-next-question-cancel",
		"settings-skill-new",
		"settings-skill-save",
		"settings-skill-cancel",
		"settings-mcp-new",
		"settings-mcp-save",
		"settings-mcp-cancel",
		"settings-copilot-login",
		"settings-copilot-cancel",
		"settings-copilot-logout",
	]) {
		make(id, FakeButtonElement, "button");
	}
	for (const id of [
		"settings-scope",
		"settings-profile",
		"settings-provider",
		"settings-auth",
		"settings-cloud-preset",
		"settings-service-tier",
		"settings-sandbox",
	]) {
		make(id, FakeSelectElement, "select");
	}
	for (const id of ["settings-current", "settings-native"]) {
		make(id, FakeOptionElement, "option");
	}
	for (const id of [
		"settings-profile-name",
		"settings-profile-default",
		"settings-model",
		"settings-endpoint",
		"settings-key-name",
		"settings-key",
		"settings-copilot-consent",
		"settings-model-list-filter",
		"settings-model-list-add-input",
		"settings-cloud-place",
		"settings-cloud-location",
		"settings-compaction-enabled",
		"settings-compaction-threshold",
		"settings-compaction-reserve",
		"settings-compaction-recent",
		"settings-skill-name",
		"settings-mcp-name",
		"settings-mcp-command",
		"settings-mcp-url",
		"settings-mcp-pairs",
	]) {
		make(id, FakeInputElement, "input");
	}
	make("settings-skill-text", FakeTextAreaElement, "textarea");
	for (const id of [
		"settings-scope-hint",
		"settings-profiles",
		"settings-profile-default-wrap",
		"settings-endpoint-hint",
		"settings-key-hint",
		"settings-copilot-wrap",
		"settings-copilot-status",
		"settings-copilot-notice",
		"settings-copilot-consent-wrap",
		"settings-copilot-device",
		"settings-probe-status",
		"settings-model-list-wrap",
		"settings-model-list-status",
		"settings-model-list-checklist",
		"settings-cloud-wrap",
		"settings-cloud-fields",
		"settings-cloud-place-label",
		"settings-cloud-location-wrap",
		"settings-tier-wrap",
		"settings-model-tiers-wrap",
		"settings-model-tiers",
		"settings-bash",
		"settings-sandbox-hint",
		"settings-compaction-tuning",
		"settings-next-question-consent",
		"settings-skills",
		"settings-skills-list",
		"settings-skill-editor",
		"settings-mcp",
		"settings-mcp-list",
		"settings-mcp-editor",
		"settings-nav",
		"settings-scroll-body",
		"settings-workspace-data",
	]) {
		make(id, FakeElement, "div");
	}

	const globals = {
		HTMLElement: FakeElement,
		HTMLDialogElement: FakeDialogElement,
		HTMLFormElement: FakeFormElement,
		HTMLParagraphElement: FakeParagraphElement,
		HTMLFieldSetElement: FakeFieldSetElement,
		HTMLButtonElement: FakeButtonElement,
		HTMLSelectElement: FakeSelectElement,
		HTMLOptionElement: FakeOptionElement,
		HTMLInputElement: FakeInputElement,
		HTMLTextAreaElement: FakeTextAreaElement,
		Option: FakeOptionElement,
		document: {
			activeElement: null,
			documentElement: { lang: "en" },
			getElementById: (id) => ids.get(id) ?? null,
			createDocumentFragment: () => new FakeElement("fragment"),
			createElement: (tag) => {
				if (tag === "select") return new FakeSelectElement(tag);
				if (tag === "option") return new FakeOptionElement("", "");
				if (tag === "input") return new FakeInputElement(tag);
				if (tag === "button") return new FakeButtonElement(tag);
				if (tag === "p") return new FakeParagraphElement(tag);
				return new FakeElement(tag);
			},
		},
	};
	const saved = new Map();
	for (const [key, value] of Object.entries(globals)) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	t.after(() => {
		for (const [key, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else delete globalThis[key];
		}
	});
	return ids;
}

test("SettingsPanel UI adds, validates, probes, and edits cloud presets offline", async (t) => {
	const home = sandbox(t);
	environment(t, {
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		AZURE_OPENAI_API_KEY: undefined,
		ANTHROPIC_FOUNDRY_API_KEY: undefined,
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	writeSettings(
		{
			provider: "openai-responses",
			model: "gpt-6.1-sol",
			auth: "none",
			sandbox: "host",
			send_reasoning: false,
		},
		home,
	);
	const dom = installSettingsDom(t);
	const { SettingsPanel } = await import("../dist/settings-panel.js");
	let savedCount = 0;
	const api = {
		settings: async () => ({ ok: true, data: readDesktopSettings(home, null) }),
		saveSettings: async (change) => {
			try {
				await saveDefaults(home, parseSettingsChange(change));
				return { ok: true, data: {} };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
		probeConnection: async (req) => ({ ok: true, data: await probeDesktopConnection(home, null, req) }),
		workspaceDataStatus: async () => ({ ok: true, data: { entries: [] } }),
	};
	const panel = new SettingsPanel(api, () => {
		savedCount += 1;
	});

	// Verify all six cloud presets plus GitHub Copilot are grouped into 4 vendor optgroups.
	const presetSelect = dom.get("settings-cloud-preset");
	assert.deepEqual(
		presetSelect.children.map((g) => g.label),
		["Amazon Web Services", "Microsoft Azure", "Google Cloud", "GitHub"],
	);
	assert.deepEqual(
		presetSelect.options.map((o) => o.value),
		[...Object.keys(CLOUD_PRESETS), "copilot"],
	);

	// 1. Open dialog, start new profile, select Vertex AI Claude, fill project & location, probe, save.
	await panel.show("defaults");
	dom.get("settings-profile-new").dispatch("click");
	assert.equal(dom.get("settings-cloud-wrap").hidden, false);
	presetSelect.value = "vertex-claude";
	presetSelect.dispatch("change");
	dom.get("settings-cloud-place").value = "team-dev";
	dom.get("settings-cloud-place").dispatch("input");
	dom.get("settings-cloud-location").value = "us-central1";
	dom.get("settings-cloud-location").dispatch("input");

	assert.equal(dom.get("settings-provider").value, "anthropic");
	assert.equal(dom.get("settings-provider").disabled, true);
	assert.equal(
		dom.get("settings-endpoint").value,
		"https://us-central1-aiplatform.googleapis.com/v1/projects/team-dev/locations/us-central1",
	);
	assert.equal(dom.get("settings-endpoint").disabled, true);
	assert.equal(dom.get("settings-auth").value, "google");
	assert.equal(dom.get("settings-auth").disabled, true);
	assert.equal(dom.get("settings-key-name").disabled, true);
	assert.equal(dom.get("settings-key").disabled, true);
	assert.match(dom.get("settings-key-hint").textContent, /Google Application Default Credentials/);

	dom.get("settings-test-connection").dispatch("click");
	await new Promise((r) => setTimeout(r, 20));
	assert.match(dom.get("settings-probe-status").textContent, /no model-list endpoint/i);

	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 1);

	// 2. Add Azure OpenAI preset: missing deployment fails validation, filled deployment + key saves.
	await panel.show("defaults");
	dom.get("settings-profile-new").dispatch("click");
	presetSelect.value = "azure";
	presetSelect.dispatch("change");
	dom.get("settings-cloud-place").value = "team-east";
	dom.get("settings-cloud-place").dispatch("input");
	assert.equal(dom.get("settings-model").value, "");
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-error").hidden, false);
	assert.match(dom.get("settings-error").textContent, /deployment name/i);
	assert.equal(dom.get("settings-dialog").open, true);

	dom.get("settings-model").value = "gpt-deploy";
	dom.get("settings-key").value = "ui-azure-secret";
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 2);

	// 3. Re-open settings, select saved Vertex AI Claude profile: cloud fields are visible & prefilled, edit model & location, save.
	await panel.show("defaults");
	const profileSelect = dom.get("settings-profile");
	const vcOpt = profileSelect.options.find((o) => o.textContent.includes("Vertex AI Claude"));
	assert.ok(vcOpt, "Expected saved Vertex AI Claude profile");
	profileSelect.value = vcOpt.value;
	profileSelect.dispatch("change");
	assert.equal(dom.get("settings-cloud-wrap").hidden, false);
	assert.equal(dom.get("settings-cloud-fields").hidden, false);
	assert.equal(presetSelect.value, "vertex-claude");
	assert.equal(dom.get("settings-cloud-place").value, "team-dev");
	assert.equal(dom.get("settings-cloud-location").value, "us-central1");
	assert.equal(dom.get("settings-key-name").disabled, true);
	assert.equal(dom.get("settings-key").disabled, true);
	dom.get("settings-model").value = "claude-sonnet-5-5";
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 3);

	// 4. Create two Bedrock profiles in the same region (us-east-1), then edit region to us-west-2 and reselect credentials.
	await panel.show("defaults");
	dom.get("settings-profile-new").dispatch("click");
	presetSelect.value = "bedrock";
	presetSelect.dispatch("change");
	dom.get("settings-profile-name").value = "Bedrock Acct 1";
	dom.get("settings-cloud-place").value = "us-east-1";
	dom.get("settings-cloud-place").dispatch("input");
	assert.equal(dom.get("settings-key-name").disabled, false);
	dom.get("settings-key").value = "ui-bedrock-acct-1";
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 4);

	await panel.show("defaults");
	dom.get("settings-profile-new").dispatch("click");
	presetSelect.value = "bedrock";
	presetSelect.dispatch("change");
	dom.get("settings-profile-name").value = "Bedrock Acct 2";
	dom.get("settings-cloud-place").value = "us-east-1";
	dom.get("settings-cloud-place").dispatch("input");
	dom.get("settings-key").value = "ui-bedrock-acct-2";
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 5);

	const beforeRegionEdit = readSettings(home);
	const acct1Entry = Object.entries(beforeRegionEdit.connections).find(([, p]) => p.name === "Bedrock Acct 1");
	const acct2Entry = Object.entries(beforeRegionEdit.connections).find(([, p]) => p.name === "Bedrock Acct 2");
	assert.ok(acct1Entry && acct2Entry);
	const acct1EastKey = acct1Entry[1].config.api_key_env;
	const acct2EastKey = acct2Entry[1].config.api_key_env;
	assert.notEqual(acct1EastKey, acct2EastKey);
	assert.equal(new AuthStore(home).resolveApiKey(acct1EastKey), "ui-bedrock-acct-1");
	assert.equal(new AuthStore(home).resolveApiKey(acct2EastKey), "ui-bedrock-acct-2");

	// Edit Bedrock Acct 1 region us-east-1 -> us-west-2 (cloud fields prefilled; old key auto-cleared so save succeeds).
	await panel.show("defaults");
	profileSelect.value = acct1Entry[0];
	profileSelect.dispatch("change");
	assert.equal(dom.get("settings-cloud-wrap").hidden, false);
	assert.equal(presetSelect.value, "bedrock");
	assert.equal(dom.get("settings-cloud-place").value, "us-east-1");
	assert.equal(dom.get("settings-key-name").value, acct1EastKey);
	dom.get("settings-cloud-place").value = "us-west-2";
	dom.get("settings-cloud-place").dispatch("input");
	assert.equal(dom.get("settings-endpoint").value, "https://bedrock-runtime.us-west-2.amazonaws.com/anthropic");
	assert.equal(dom.get("settings-key-name").value, "");
	dom.get("settings-key").value = "ui-bedrock-acct-1-west";
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-error").hidden, true, dom.get("settings-error").textContent);
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 6);

	// Edit Bedrock Acct 2 to explicitly reselect shared env var AWS_BEARER_TOKEN_BEDROCK.
	await panel.show("defaults");
	profileSelect.value = acct2Entry[0];
	profileSelect.dispatch("change");
	assert.equal(dom.get("settings-key-name").disabled, false);
	dom.get("settings-key-name").value = "AWS_BEARER_TOKEN_BEDROCK";
	dom.get("settings-key-name").dispatch("input");
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-error").hidden, true, dom.get("settings-error").textContent);
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 7);

	// 5. Edit saved Azure OpenAI profile resource team-east -> team-west and deployment name.
	const azureEntry = Object.entries(readSettings(home).connections).find(([, p]) => p.name === "Azure OpenAI");
	assert.ok(azureEntry, "Expected saved Azure OpenAI profile");
	const azureEastKey = azureEntry[1].config.api_key_env;
	assert.equal(new AuthStore(home).resolveApiKey(azureEastKey), "ui-azure-secret");

	await panel.show("defaults");
	profileSelect.value = azureEntry[0];
	profileSelect.dispatch("change");
	assert.equal(dom.get("settings-cloud-wrap").hidden, false);
	assert.equal(presetSelect.value, "azure");
	assert.equal(dom.get("settings-cloud-place").value, "team-east");
	dom.get("settings-cloud-place").value = "team-west";
	dom.get("settings-cloud-place").dispatch("input");
	assert.equal(dom.get("settings-endpoint").value, "https://team-west.openai.azure.com/openai/v1");
	assert.equal(dom.get("settings-key-name").value, "");
	dom.get("settings-model").value = "gpt-west-deploy";
	dom.get("settings-key").value = "ui-azure-west-secret";
	dom.get("settings-form").dispatch("submit");
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(dom.get("settings-error").hidden, true, dom.get("settings-error").textContent);
	assert.equal(dom.get("settings-dialog").open, false);
	assert.equal(savedCount, 8);

	const finalSettings = readSettings(home);
	const auth = new AuthStore(home);
	assert.equal(finalSettings.send_reasoning, false);
	assert.equal(finalSettings.connections[vcOpt.value].config.model, "claude-sonnet-5-5");
	assert.equal(finalSettings.connections[vcOpt.value].config.auth, "google");
	assert.equal(finalSettings.connections[vcOpt.value].config.api_key_env, null);

	const acct1WestCfg = finalSettings.connections[acct1Entry[0]].config;
	assert.equal(acct1WestCfg.api_base, "https://bedrock-runtime.us-west-2.amazonaws.com/anthropic");
	assert.match(acct1WestCfg.api_key_env, /^FHT_CLOUD_BEDROCK_US_WEST_2__[A-Z0-9_]+$/);
	assert.equal(auth.resolveApiKey(acct1WestCfg.api_key_env), "ui-bedrock-acct-1-west");
	assert.equal(auth.resolveApiKey(acct1EastKey), "ui-bedrock-acct-1");
	assert.equal(finalSettings.connections[acct2Entry[0]].config.api_key_env, "AWS_BEARER_TOKEN_BEDROCK");

	const azureWestCfg = finalSettings.connections[azureEntry[0]].config;
	assert.equal(azureWestCfg.api_base, "https://team-west.openai.azure.com/openai/v1");
	assert.equal(azureWestCfg.model, "gpt-west-deploy");
	assert.match(azureWestCfg.api_key_env, /^FHT_CLOUD_AZURE_TEAM_WEST__[A-Z0-9_]+$/);
	assert.equal(auth.resolveApiKey(azureWestCfg.api_key_env), "ui-azure-west-secret");
	assert.equal(auth.resolveApiKey(azureEastKey), "ui-azure-secret");
});

test("desktop splits shared legacy canonical keys on edit, avoids case/separator ID key collisions, and preserves saved-only gateways", async (t) => {
	const home = sandbox(t);
	environment(t, {
		AWS_BEARER_TOKEN_BEDROCK: undefined,
		TEAM_SHARED_KEY: undefined,
		FREEHANDTS_NO_SYSTEM_PROXY: "1",
	});
	const east = cloudConnection("bedrock", { region: "us-east-1" }).config;
	const auth = new AuthStore(home);
	await auth.setApiKey("FHT_CLOUD_BEDROCK_US_EAST_1", "legacy-shared-secret");
	await auth.setApiKey("TEAM_SHARED_KEY", "explicit-shared-initial");

	writeSettings(
		{
			active_connection: "gw-demo",
			sandbox: "host",
			connections: {
				"gw-demo": {
					name: "Demo Gateway",
					models: ["claude-opus-5-5", "gpt-5.4"],
					config: {
						gateway: { api_base: "https://gw.demo.local/v1", api_key_env: "GW_DEMO_KEY" },
						model: "claude-opus-5-5",
					},
				},
				"legacy-a": {
					name: "Legacy A",
					config: { ...east, api_key_env: "FHT_CLOUD_BEDROCK_US_EAST_1" },
				},
				"legacy-b": {
					name: "Legacy B",
					config: { ...east, api_key_env: "FHT_CLOUD_BEDROCK_US_EAST_1" },
				},
				"shared-a": {
					name: "Shared Explicit A",
					config: { ...east, api_key_env: "TEAM_SHARED_KEY" },
				},
				"shared-b": {
					name: "Shared Explicit B",
					config: { ...east, api_key_env: "TEAM_SHARED_KEY" },
				},
				"team-a": {
					name: "Team Hyphen",
					config: { ...east, api_key_env: "AWS_BEARER_TOKEN_BEDROCK" },
				},
				team_a: {
					name: "Team Underscore",
					config: { ...east, api_key_env: "AWS_BEARER_TOKEN_BEDROCK" },
				},
				TeamA: {
					name: "Team Upper",
					config: { ...east, api_key_env: "AWS_BEARER_TOKEN_BEDROCK" },
				},
				teama: {
					name: "Team Lower",
					config: { ...east, api_key_env: "AWS_BEARER_TOKEN_BEDROCK" },
				},
			},
		},
		home,
	);

	// 1. Saved-only active_connection=gw-demo renders as gateway in readDesktopSettings and survives featureOnly reasoningEffort edit.
	const initialView = readDesktopSettings(home, null);
	assert.equal(initialView.activeConnection, "gw-demo");
	assert.equal(initialView.defaults.gateway, true);
	assert.equal(initialView.defaults.model, "claude-opus-5-5");
	await saveDefaults(home, parseSettingsChange({ scope: "defaults", reasoningEffort: "medium" }));
	const afterEffort = readSettings(home);
	assert.deepEqual(afterEffort.connections["gw-demo"].config.gateway, {
		api_base: "https://gw.demo.local/v1",
		api_key_env: "GW_DEMO_KEY",
	});
	assert.equal(afterEffort.connections["gw-demo"].config.model, "claude-opus-5-5");
	assert.equal(afterEffort.connections["gw-demo"].config.reasoning_effort, "medium");
	assert.deepEqual(afterEffort.connections["gw-demo"].models, ["claude-opus-5-5", "gpt-5.4"]);

	// 2. Two legacy same-endpoint profiles sharing canonical FHT_CLOUD_BEDROCK_US_EAST_1 isolate on key edit.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "legacy-b",
			model: east.model,
			apiKey: "legacy-b-rotated-secret",
		}),
	);
	const afterBEdit = readSettings(home);
	const legacyAKey = afterBEdit.connections["legacy-a"].config.api_key_env;
	const legacyBKey = afterBEdit.connections["legacy-b"].config.api_key_env;
	assert.equal(legacyAKey, "FHT_CLOUD_BEDROCK_US_EAST_1");
	assert.match(legacyBKey, /^FHT_CLOUD_BEDROCK_US_EAST_1__[A-Z0-9_]+$/);
	assert.notEqual(legacyAKey, legacyBKey);
	assert.equal(connectionApiKey(afterBEdit.connections["legacy-a"].config, auth), "legacy-shared-secret");
	assert.equal(connectionApiKey(afterBEdit.connections["legacy-b"].config, auth), "legacy-b-rotated-secret");

	// Editing legacy-a afterwards keeps both accounts isolated.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "legacy-a",
			model: east.model,
			apiKey: "legacy-a-rotated-secret",
		}),
	);
	const afterAEdit = readSettings(home);
	assert.equal(connectionApiKey(afterAEdit.connections["legacy-a"].config, auth), "legacy-a-rotated-secret");
	assert.equal(connectionApiKey(afterAEdit.connections["legacy-b"].config, auth), "legacy-b-rotated-secret");

	// 3. Explicit shared env var (TEAM_SHARED_KEY) stays shared when edited.
	await saveDefaults(
		home,
		parseSettingsChange({
			scope: "defaults",
			connectionId: "shared-b",
			model: east.model,
			apiKey: "explicit-shared-updated",
		}),
	);
	const afterShared = readSettings(home);
	assert.equal(afterShared.connections["shared-a"].config.api_key_env, "TEAM_SHARED_KEY");
	assert.equal(afterShared.connections["shared-b"].config.api_key_env, "TEAM_SHARED_KEY");
	assert.equal(connectionApiKey(afterShared.connections["shared-a"].config, auth), "explicit-shared-updated");
	assert.equal(connectionApiKey(afterShared.connections["shared-b"].config, auth), "explicit-shared-updated");

	// 4. Colliding legal profile IDs (team-a / team_a, TeamA / teama) with auto keyName ("") get strictly distinct isolated secrets.
	const ids = ["team-a", "team_a", "TeamA", "teama"];
	for (const id of ids) {
		await saveDefaults(
			home,
			parseSettingsChange({
				scope: "defaults",
				connectionId: id,
				model: east.model,
				keyName: "",
				apiKey: `secret-for-${id}`,
			}),
		);
	}
	const afterCollisions = readSettings(home);
	const allocatedKeys = ids.map((id) => afterCollisions.connections[id].config.api_key_env);
	assert.equal(new Set(allocatedKeys).size, 4, `expected 4 unique keys, got ${JSON.stringify(allocatedKeys)}`);
	for (const id of ids) {
		assert.match(afterCollisions.connections[id].config.api_key_env, /^FHT_CLOUD_BEDROCK_US_EAST_1__[A-Z0-9_]+$/);
		assert.equal(connectionApiKey(afterCollisions.connections[id].config, auth), `secret-for-${id}`);
	}
});
