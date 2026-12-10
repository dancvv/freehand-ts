import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
	AuthStore, OpenAIResponsesProvider, cloudConnection, cloudProfileKeyName,
	type NormalizedModelResponse, type ProviderSendContext,
} from "@freehandts/core";
import { readSettings, writeSettings } from "@freehandts/host";
import { runCli } from "../../packages/cli/dist/cli.js";

test("check uses the requested account and deployment without changing the default connection", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-check-connections-"));
	t.after(() => rmSync(home, { force: true, recursive: true }));
	const azure = cloudConnection("azure", { resource: "test-resource", deployment: "test-deployment" });
	const second = cloudConnection("azure", { resource: "second-resource", deployment: "other-deployment" });
	const keys = {
		first: cloudProfileKeyName(azure.config.api_key_env!, "first"),
		teammate: cloudProfileKeyName(azure.config.api_key_env!, "teammate"),
	};
	const config = {
		active_connection: "openai",
		connections: {
			openai: {
				name: "OpenAI API",
				config: { provider: "openai-responses", auth: "api_key", api_key_env: "FHT_TEST_SELECTED_KEY", model: "default-model" },
			},
			first: { name: "First account", config: { ...azure.config, api_key_env: keys.first } },
			teammate: { name: "Team account", config: { ...azure.config, api_key_env: keys.teammate } },
			second,
		},
	};
	writeSettings(config, home);
	new AuthStore(home).save({
		active: "fixture",
		accounts: { fixture: {
			subject: "fixture", client_id: "fixture", ext_agent_host_id: "fixture", plan_usage: true,
			access_token: "fixture-plan-token", refresh_token: "fixture-refresh", expires_at: Date.now() / 1000 + 3600,
		} },
		api_keys: {
			FHT_TEST_SELECTED_KEY: "fixture-api-key",
			[keys.first]: "fixture-deployment-key",
			[keys.teammate]: "fixture-team-key",
			[second.config.api_key_env!]: "fixture-second-key",
		},
	});

	const seen: string[][] = [];
	class Recorder extends OpenAIResponsesProvider {
		public override async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
			seen.push([ctx.credentialKind, ctx.token ?? "", ctx.cfg.model, ctx.cfg.api_base]);
			return {
				model: ctx.cfg.model, status: "completed", usage: null,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Recorded" }] }],
			};
		}
	}
	async function check(...args: string[]) {
		const output = new PassThrough();
		let text = "";
		output.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
		const code = await runCli(["check", ...args, "--sandbox", "host"], {
			cwd: home, homeDir: home, stdout: output, stderr: output, providerFactory: () => new Recorder(),
		});
		return { code, text };
	}

	assert.match((await check()).text, /may incur API costs/);
	assert.deepEqual(seen[0], ["api_key", "fixture-api-key", "default-model", "https://api.openai.com/v1"]);
	const ambiguous = await check("azure");
	assert.equal(ambiguous.code, 2);
	assert.match(ambiguous.text, /conn:first.*conn:second/);
	assert.equal(seen.length, 1);
	await check("conn:first");
	assert.deepEqual(seen[1], ["api_key", "fixture-deployment-key", "test-deployment", azure.config.api_base]);
	assert.equal((await check("azure", "--api-base", azure.config.api_base)).code, 2);
	await check("conn:teammate");
	assert.deepEqual(seen[2], ["api_key", "fixture-team-key", "test-deployment", azure.config.api_base]);
	assert.equal((await check("toString")).code, 2);
	await check("azure", "--api-base", second.config.api_base, "--model", "updated-deployment");
	assert.deepEqual(seen[3], ["api_key", "fixture-second-key", "updated-deployment", second.config.api_base]);
	assert.equal((await check("azure", "--api-base", "https://example.invalid/v1")).code, 2);
	assert.deepEqual(readSettings(home), config);
});

test("check lists native Gemini models with the selected API key and leaves the catalog untouched", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-check-model-list-"));
	t.after(() => rmSync(home, { force: true, recursive: true }));
	let catalogKey: string | string[] | undefined;
	const server = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/v1beta/models") {
			catalogKey = req.headers["x-goog-api-key"];
			res.end(JSON.stringify({ models: [{ name: "models/local-gemini-model" }] }));
		} else {
			res.writeHead(400);
			res.end(JSON.stringify({ error: { message: "End of local fixture" } }));
		}
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
		server.closeAllConnections();
	}));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const keyName = "FHT_TEST_CHECK_GEMINI";
	await new AuthStore(home).setApiKey(keyName, "fixture-gemini-key");
	writeSettings({
		provider: "gemini", auth: "api_key", api_key_env: keyName,
		api_base: `http://127.0.0.1:${address.port}/v1beta`, model: "local-gemini-model",
	}, home);
	const output = new PassThrough();
	let text = "";
	output.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
	const code = await runCli(["check", "--sandbox", "host"], { cwd: home, homeDir: home, stdout: output, stderr: output });
	assert.equal(code, 1);
	assert.equal(catalogKey, "fixture-gemini-key");
	assert.match(text, /1 models listed .*local-gemini-model/);
	assert.equal(existsSync(join(home, "models.json")), false);
});
