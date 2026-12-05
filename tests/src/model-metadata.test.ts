import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildModelMetadataCatalog,
	bundledModelMetadata,
	contextWindowForModel,
	lookupModelMetadata,
	probeConnectionModels,
} from "@freehandts/host";

test("offline bundled model metadata loads 5000+ models and resolves exact, bare, and lowercase IDs", () => {
	const catalog = bundledModelMetadata();
	assert.ok(Object.keys(catalog).length >= 5000, `Expected >=5000 models, got ${Object.keys(catalog).length}`);

	// Exact + bare alias resolution via contextWindowForModel without any network call or models.json.
	const sampleKey = Object.keys(catalog).find((k) => k.includes("/") && typeof catalog[k]?.context_window === "number");
	assert.ok(sampleKey, "Expected a slash-prefixed model in bundled catalog");
	const expectedCw = catalog[sampleKey]!.context_window!;
	assert.equal(lookupModelMetadata(sampleKey)?.context_window, expectedCw);
	assert.equal(lookupModelMetadata(sampleKey.toUpperCase())?.context_window, expectedCw);

	const root = mkdtempSync(join(tmpdir(), "fh-meta-cw-"));
	try {
		assert.equal(contextWindowForModel(sampleKey, root), expectedCw);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("buildModelMetadataCatalog uses conservative minimum limits and intersected modalities", () => {
	const built = buildModelMetadataCatalog({
		hostA: {
			models: {
				"acme/model-x": {
					limit: { context: 200000, output: 16000 },
					modalities: { input: ["text", "image", "audio"] },
					reasoning: true,
				},
			},
		},
		hostB: {
			models: {
				"acme/model-x": {
					limit: { context: 128000, output: 32000 },
					modalities: { input: ["text", "image"] },
					reasoning: false,
				},
			},
		},
	});
	assert.deepEqual(built["acme/model-x"], {
		context_window: 128000,
		max_output_tokens: 16000,
		input_modalities: ["image", "text"],
		reasoning: false,
	});
	assert.deepEqual(built["model-x"], built["acme/model-x"]);
});

test("probeConnectionModels discovers remote models, enriches with offline limits, and fails safely", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "fh-probe-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	mkdirSync(home);

	let status = 200;
	const catalog = bundledModelMetadata();
	const knownModel = Object.keys(catalog).find((k) => typeof catalog[k]?.context_window === "number")!;
	const server = createServer((_req, res) => {
		if (status !== 200) {
			res.writeHead(status, { "content-type": "text/html" }).end("<html><body>Unauthorized secret HTML</body></html>");
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: knownModel }, { id: "custom-local-model", context_length: 65536 }] }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");

	writeFileSync(
		join(home, "config.json"),
		JSON.stringify({
			provider: "openai-chat",
			api_base: `http://127.0.0.1:${addr.port}/v1`,
			auth: "none",
			model: knownModel,
		}),
	);

	const okRes = await probeConnectionModels({ homeDir: home, timeoutMs: 3000 });
	assert.equal(okRes.ok, true);
	assert.equal(okRes.count, 2);
	const cached = JSON.parse(readFileSync(join(home, "models.json"), "utf8"));
	assert.equal(cached.models[knownModel].context_window, catalog[knownModel]!.context_window);
	assert.equal(cached.models["custom-local-model"].context_window, 65536);

	status = 401;
	const failRes = await probeConnectionModels({ homeDir: home, timeoutMs: 3000 });
	assert.equal(failRes.ok, false);
	assert.match(failRes.error ?? "", /Authentication rejected \(HTTP 401\)/);
	assert.equal((failRes.error ?? "").includes("<html>"), false);
});
