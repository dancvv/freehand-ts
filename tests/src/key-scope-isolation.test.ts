import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Agent, AuthStore, getProvider, parseAgentConfig, resolveProviderKeyEnv, type ProviderName } from "@freehandts/core";
import { newSessionConfig, probeConnectionModels, writeSettings } from "@freehandts/host";

const hosts = {
	"openai-responses": "api.openai.com",
	"openai-chat": "api.openai.com",
	anthropic: "api.anthropic.com",
	gemini: "generativelanguage.googleapis.com",
} as const satisfies Partial<Record<ProviderName, string>>;

for (const provider of Object.keys(hosts) as Array<keyof typeof hosts>) {
	test(`${provider} scopes its implicit API key to its own host`, () => {
		const host = hosts[provider];
		const name = getProvider(provider).defaultApiKeyEnv;
		for (const base of ["", `https://${host.toUpperCase()}/v1`]) {
			assert.equal(parseAgentConfig({ provider, api_base: base }).api_key_env, name);
			assert.equal(resolveProviderKeyEnv({ provider, api_base: base, api_key_env: null }), null);
		}
		for (const other of [...Object.values(hosts).filter((candidate) => candidate !== host), `${host}.example`, "localhost"]) {
			const cfg = { provider, api_base: `https://${other}/v1` };
			assert.equal(parseAgentConfig(cfg).api_key_env, null);
			assert.equal(resolveProviderKeyEnv({ ...cfg, api_key_env: "GATEWAY_KEY" }), "GATEWAY_KEY");
		}
		for (const base of ["invalid URL", `https://${host}@localhost`, `http://${host}`, `blob:https://${host}/id`]) {
			assert.equal(resolveProviderKeyEnv({ provider, api_base: base }), null);
		}
	});
}

test("model discovery sends a saved key to loopback only when the endpoint selects it", async (t) => {
	const homeDir = mkdtempSync(join(tmpdir(), "fht-key-scope-"));
	t.after(() => rmSync(homeDir, { recursive: true, force: true }));
	const received: Array<string | undefined> = [];
	const server = createServer((req, res) => {
		received.push(req.headers.authorization);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const api_base = `http://127.0.0.1:${address.port}/v1`;
	const store = new AuthStore(homeDir);
	await store.setApiKey("OPENAI_API_KEY", "saved-provider-key");
	const previous = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "env-provider-key";
	t.after(() => {
		if (previous === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previous;
	});
	for (const api_key_env of [undefined, null, "OPENAI_API_KEY"]) {
		writeSettings({ api_base, api_key_env, auth: "auto" }, homeDir);
		assert.equal((await probeConnectionModels({ homeDir, writeCache: false })).ok, true);
	}
	assert.deepEqual(received, [undefined, undefined, "Bearer env-provider-key"]);
	const cfg = newSessionConfig(homeDir, {
		interactive: false, homeDir, settings: { api_key_env: "OPENAI_API_KEY" }, overrides: { api_base },
	});
	assert.equal(cfg.api_key_env, null);
});

test("a 401 from a keyless endpoint explains how to select a key", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "fht-keyless-401-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const server = createServer((req, res) => {
		assert.equal(req.headers.authorization, undefined);
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "Authentication required" } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	writeFileSync(join(dir, "config.json"), JSON.stringify({
		api_base: `http://127.0.0.1:${address.port}/v1`, workdir: dir, stream: false, request_max_retries: 0,
	}));
	const agent = new Agent({ sessionDir: dir, homeDir: dir, logToStderr: false });
	agent.start();
	const result = await agent.submit("hello");
	assert.equal(result.status, "error");
	assert.match(result.summary, /No API key was sent to 127\.0\.0\.1.*--api-key-env <VAR>.*"api_key_env".*config\.json/);
});
