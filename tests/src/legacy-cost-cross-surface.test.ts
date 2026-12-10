import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { normalizePersistedCost, type JsonObject } from "@freehandts/core";
import {
	collectUsageStats,
	createSession,
	exportSessionHtml,
	exportSessionMarkdown,
	formatUsageStatsReport,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

function makeSavedSessionFixture(
	t: TestContext,
	options: {
		readonly model?: string;
		readonly meta: JsonObject | null;
		readonly includeMessages?: boolean;
	},
) {
	const root = mkdtempSync(join(tmpdir(), "fht-legacy-cost-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeSettings(
		{
			model: options.model ?? "gpt-6-astra",
			api_base: "http://127.0.0.1:1/v1",
			auth: "none",
			sandbox: "host",
		},
		homeDir,
	);
	const created = createSession({
		cwd,
		homeDir,
		interactive: true,
		overrides: { model: options.model ?? "gpt-6-astra" },
	});
	mkdirSync(join(created.dir, "log"), { recursive: true });
	const now = Math.floor(Date.now() / 1000);
	writeFileSync(
		join(created.dir, "log", "journal.jsonl"),
		[
			JSON.stringify({ ts: now - 2, turn: 1, kind: "user", text: "Explain legacy cost handling" }),
			JSON.stringify({ ts: now - 1, turn: 1, kind: "assistant", text: "Checked persisted usage metadata." }),
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(
		join(created.dir, "transcript.json"),
		JSON.stringify({
			provider: "openai-responses",
			items: [
				{ role: "user", content: [{ type: "input_text", text: "Explain legacy cost handling" }] },
				{ role: "assistant", content: [{ type: "output_text", text: "Checked persisted usage metadata." }] },
			],
		}),
		"utf8",
	);
	if (options.includeMessages !== false) {
		writeFileSync(
			join(created.dir, "messages.json"),
			JSON.stringify([{ time: now - 2, text: "Explain legacy cost handling" }]),
			"utf8",
		);
	}
	const metaPath = join(created.dir, ".state", "meta.json");
	let serializedMeta: string | null = null;
	if (options.meta !== null) {
		mkdirSync(join(created.dir, ".state"), { recursive: true });
		serializedMeta = `${JSON.stringify(options.meta, null, "\t")}\n`;
		writeFileSync(metaPath, serializedMeta, "utf8");
	}
	return { root, homeDir, cwd, sessionDir: created.dir, sessionId: created.id, metaPath, serializedMeta };
}

test("single saved legacy session with usage and no cost fields reports unknown consistently across SDK, host exports, and usage summary without writing disk", (t) => {
	// Exact repro fixture from task: real old session with {model_calls:1,input_tokens:900,output_tokens:40} and no cost fields.
	const fx = makeSavedSessionFixture(t, {
		model: "gpt-6-astra",
		meta: { model_calls: 1, input_tokens: 900, output_tokens: 40 },
	});

	// 1. SDK statusSnapshot + export helpers
	const session = FreehandSession.open({
		sessionDir: fx.sessionDir,
		cwd: fx.cwd,
		homeDir: fx.homeDir,
		sandbox: "host",
	});
	const snap = session.statusSnapshot();
	assert.equal(snap.costKnown, false);
	assert.equal(snap.costUsd, 0);

	// 2. Host & SDK Markdown / HTML exports
	const hostMd = exportSessionMarkdown(fx.sessionDir);
	const hostHtml = exportSessionHtml(fx.sessionDir);
	const sdkMd = session.exportMarkdown();
	const sdkHtml = session.exportHtml();

	for (const [label, content] of [
		["host markdown", hostMd],
		["sdk markdown", sdkMd],
	] as const) {
		assert.match(content, /cost unknown/, `${label} must report cost unknown`);
		assert.doesNotMatch(content, /\$0\.00/, `${label} must not fabricate $0.00`);
	}
	for (const [label, content] of [
		["host html", hostHtml],
		["sdk html", sdkHtml],
	] as const) {
		assert.match(content, /<b>unknown<\/b>Cost/, `${label} must report unknown cost`);
		assert.doesNotMatch(content, /\$0\.00/, `${label} must not fabricate $0.00`);
	}

	// 3. Read-only aggregate usage summary (both grouped and by-model)
	const emptyExternal = join(fx.root, "empty-ext");
	const stats = collectUsageStats({
		days: 7,
		homeDir: fx.homeDir,
		codexSessionsDir: emptyExternal,
		claudeProjectsDir: emptyExternal,
	});
	const groupedRow = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS"));
	const byModelRow = formatUsageStatsReport(stats, true).find((line) => line.startsWith("FreeHandTS"));
	assert.ok(groupedRow, "expected FreeHandTS grouped usage row");
	assert.ok(byModelRow, "expected FreeHandTS by-model usage row");
	assert.match(groupedRow, /\bunknown\s*$/);
	assert.doesNotMatch(groupedRow, /\$0\.00/);
	assert.match(byModelRow, /\bunknown\s*$/);
	assert.doesNotMatch(byModelRow, /\$0\.00/);

	// 4. Zero-write read behavior: persisted meta.json on disk is untouched
	assert.equal(readFileSync(fx.metaPath, "utf8"), fx.serializedMeta);
});

test("persisted cost matrix preserves real zero, finite legacy cost, explicit false partial totals, truly unused, and empty/missing meta across surfaces", (t) => {
	// 1. Real numeric zero (free/zero-priced model) -> $0.00 known everywhere
	{
		const fx = makeSavedSessionFixture(t, {
			meta: { model_calls: 1, input_tokens: 900, output_tokens: 40, cost_usd: 0 },
		});
		const snap = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.homeDir, sandbox: "host" }).statusSnapshot();
		assert.equal(snap.costKnown, true);
		assert.equal(snap.costUsd, 0);
		assert.match(exportSessionMarkdown(fx.sessionDir), /\$0\.00 at API prices/);
		assert.match(exportSessionHtml(fx.sessionDir), /<b>\$0\.00<\/b>Cost/);
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\$0\.00\s*$/);
		assert.doesNotMatch(row, /unknown|unpriced/);
		assert.equal(readFileSync(fx.metaPath, "utf8"), fx.serializedMeta);
	}

	// 2. Finite legacy cost (cost_known omitted) -> $0.15 known everywhere
	{
		const fx = makeSavedSessionFixture(t, {
			meta: { model_calls: 1, input_tokens: 900, output_tokens: 40, cost_usd: 0.15 },
		});
		const snap = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.homeDir, sandbox: "host" }).statusSnapshot();
		assert.equal(snap.costKnown, true);
		assert.equal(snap.costUsd, 0.15);
		assert.match(exportSessionMarkdown(fx.sessionDir), /\$0\.15 at API prices/);
		assert.match(exportSessionHtml(fx.sessionDir), /<b>\$0\.15<\/b>Cost/);
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\$0\.15\s*$/);
		assert.doesNotMatch(row, /unknown|unpriced/);
		assert.equal(readFileSync(fx.metaPath, "utf8"), fx.serializedMeta);
	}

	// 3. Explicit cost_known=false with partial running total -> unknown in single-session views, partial sum in aggregate report
	{
		const fx = makeSavedSessionFixture(t, {
			meta: { model_calls: 2, input_tokens: 900, output_tokens: 40, cost_usd: 0.05, cost_known: false },
		});
		const snap = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.homeDir, sandbox: "host" }).statusSnapshot();
		assert.equal(snap.costKnown, false);
		assert.equal(snap.costUsd, 0.05);
		const md = exportSessionMarkdown(fx.sessionDir);
		const html = exportSessionHtml(fx.sessionDir);
		assert.match(md, /cost unknown/);
		assert.doesNotMatch(md, /\$0\.05|\$0\.00/);
		assert.match(html, /<b>unknown<\/b>Cost/);
		assert.doesNotMatch(html, /\$0\.05|\$0\.00/);
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\$0\.05 \+ unpriced\s*$/);
		assert.equal(readFileSync(fx.metaPath, "utf8"), fx.serializedMeta);
	}

	// 4. Aggregate partial sum across one known-cost session ($0.15) + one legacy unknown-cost session (no cost fields)
	{
		const fx = makeSavedSessionFixture(t, {
			model: "gpt-6-astra",
			meta: { model_calls: 1, input_tokens: 900, output_tokens: 40, cost_usd: 0.15 },
		});
		const second = createSession({ cwd: fx.cwd, homeDir: fx.homeDir, interactive: true, overrides: { model: "gpt-6-astra" } });
		mkdirSync(join(second.dir, ".state"), { recursive: true });
		writeFileSync(join(second.dir, "messages.json"), JSON.stringify([{ time: Math.floor(Date.now() / 1000), text: "Legacy turn" }]), "utf8");
		writeFileSync(join(second.dir, ".state", "meta.json"), JSON.stringify({ model_calls: 1, input_tokens: 900, output_tokens: 40 }), "utf8");
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\$0\.15 \+ unpriced\s*$/);
	}

	// 5. Truly unused legacy session with cost_known: null and absent cost_usd -> $0.00 known
	{
		const fx = makeSavedSessionFixture(t, {
			meta: {
				turn: 0,
				status: "idle",
				model_calls: 0,
				input_tokens: 0,
				cached_tokens: 0,
				cache_write_tokens: 0,
				output_tokens: 0,
				reasoning_tokens: 0,
				cost_known: null,
			},
		});
		const snap = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.homeDir, sandbox: "host" }).statusSnapshot();
		assert.equal(snap.costKnown, true);
		assert.equal(snap.costUsd, 0);
		assert.match(exportSessionMarkdown(fx.sessionDir), /\$0\.00 at API prices/);
		assert.match(exportSessionHtml(fx.sessionDir), /<b>\$0\.00<\/b>Cost/);
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\$0\.00\s*$/);
		assert.doesNotMatch(row, /unknown|unpriced/);
		assert.equal(readFileSync(fx.metaPath, "utf8"), fx.serializedMeta);
	}

	// 6. Empty or missing session meta is NOT treated as real usage
	for (const meta of [{}, null] as const) {
		const fx = makeSavedSessionFixture(t, { meta });
		const md = exportSessionMarkdown(fx.sessionDir);
		const html = exportSessionHtml(fx.sessionDir);
		assert.doesNotMatch(md, /cost unknown/);
		assert.doesNotMatch(md, /model calls/);
		assert.doesNotMatch(html, /<b>unknown<\/b>Cost/);
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\$0\.00\s*$/);
		assert.doesNotMatch(row, /unknown|unpriced/);
		if (meta === null) {
			assert.equal(existsSync(fx.metaPath), false);
		} else {
			assert.equal(readFileSync(fx.metaPath, "utf8"), fx.serializedMeta);
		}
	}

	// 7. Unknown cost with 0 input tokens (e.g. omitted usage on model_calls=1) still surfaces unknown in aggregate report
	{
		const fx = makeSavedSessionFixture(t, {
			meta: { model_calls: 1, input_tokens: 0, output_tokens: 0, cost_known: false },
		});
		const stats = collectUsageStats({ days: 7, homeDir: fx.homeDir, codexSessionsDir: join(fx.root, "no-c"), claudeProjectsDir: join(fx.root, "no-cl") });
		const row = formatUsageStatsReport(stats, false).find((line) => line.startsWith("FreeHandTS")) ?? "";
		assert.match(row, /\bunknown\s*$/);
		assert.doesNotMatch(row, /\$0\.00/);
	}

	// Direct pure helper sanity check
	assert.deepEqual(normalizePersistedCost({ model_calls: 1, input_tokens: 900, output_tokens: 40 }), { costUsd: 0, costKnown: false });
	assert.deepEqual(normalizePersistedCost({}), { costUsd: 0, costKnown: true });
});
