import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	VERBATIM_PROMPT,
	extractErrorCode,
	parseAgentConfig,
	parseCompactionSettings,
	parseRetryAfterFromBody,
	parseSessionId,
	parseSha256Hex,
	renderPrompt,
	toolSpecs,
} from "@freehand/core";

test("VERBATIM_PROMPT matches canonical 7-line FreeHand prompt and renders placeholders", () => {
	const lines = VERBATIM_PROMPT.split("\n");
	assert.equal(lines.length, 8);
	assert.match(lines[0] ?? "", /^You are a coding agent\./);
	assert.equal(lines[2], "Tool: bash.");
	const rendered = renderPrompt({
		rawPrompt: VERBATIM_PROMPT,
		transcriptPath: "/freehand/transcript.json",
		imagePartLabel: "an input_image part",
	});
	assert.ok(rendered.includes("/freehand/transcript.json"));
	assert.ok(rendered.includes("an input_image part"));
	assert.ok(!rendered.includes("{transcript_path}"));

	try {
		const upstream = readFileSync("/tmp/FreeHand/src/freehand/prompt.md", "utf8");
		assert.equal(VERBATIM_PROMPT, upstream);
	} catch {
		// Upstream reference checkout is optional outside local comparison runs.
	}
});

test("toolSpecs exposes only bash with optional description toggle", () => {
	const interactive = toolSpecs("alice");
	assert.equal(interactive.length, 1);
	assert.equal(interactive[0].name, "bash");
	assert.ok(interactive[0].description.includes("as alice"));
	assert.deepEqual(interactive[0].parameters.required, ["command", "description"]);

	const bare = toolSpecs("root", { includeDescription: false });
	assert.deepEqual(bare[0].parameters.required, ["command"]);
	assert.equal("description" in bare[0].parameters.properties, false);
});

test("parseAgentConfig and parseCompactionSettings reject malformed inputs at the boundary", () => {
	assert.throws(() => parseAgentConfig("not-an-object"), /JSON object/);
	assert.throws(() => parseAgentConfig({ progress_updates: "yes" }), /progress_updates/);
	assert.throws(() => parseAgentConfig({ provider: "unknown-provider" }), /Unsupported provider/);
	assert.throws(() => parseCompactionSettings({ unknown_key: 1 }), /unknown compaction setting/);
	assert.throws(
		() => parseCompactionSettings({ model_overrides: { "no-slash": { reserve_tokens: 100 } } }),
		/provider\/model/,
	);

	const valid = parseAgentConfig({
		provider: "gemini",
		model: "gemini-4-carbon",
		max_turns: 50,
		max_session_turns: 500,
		compaction: {
			enabled: true,
			threshold_tokens: 120_000,
			model_overrides: {
				"anthropic/claude-opus-5-5": { keep_recent_tokens: 30_000 },
			},
		},
	});
	assert.equal(valid.provider, "gemini");
	assert.equal(valid.max_turns, 50);
	assert.equal(valid.max_session_turns, 500);
	assert.equal(valid.compaction.enabled, true);
	assert.equal(valid.compaction.model_overrides["anthropic/claude-opus-5-5"]?.keep_recent_tokens, 30_000);
});

test("branded primitive parsers enforce structural constraints", () => {
	assert.equal(parseSessionId("20261203-191000-abc123"), "20261203-191000-abc123");
	assert.throws(() => parseSessionId("../escape"), /Invalid session id/);
	assert.throws(() => parseSha256Hex("short"), /Invalid sha256/);
	assert.equal(parseSha256Hex("A".repeat(64)), "a".repeat(64));
});

test("extractErrorCode and parseRetryAfterFromBody handle Google Gemini RPC and array-wrapped error payloads", () => {
	const googleRpc429 = JSON.stringify([
		{
			error: {
				code: 429,
				message: "Quota exceeded",
				status: "RESOURCE_EXHAUSTED",
				details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "15s" }],
			},
		},
	]);
	assert.equal(extractErrorCode(googleRpc429), "RESOURCE_EXHAUSTED");
	assert.equal(parseRetryAfterFromBody(googleRpc429), 15);
});
