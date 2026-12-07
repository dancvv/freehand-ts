import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInteractiveTui } from "@freehandts/cli";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { createSession, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

async function until(predicate: () => boolean, message: () => string, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await wait(20);
	}
	assert.fail(message());
}

function startTuiHarness(session: FreehandSession) {
	const input = new PassThrough();
	const output = new PassThrough();
	let text = "";
	output.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
	const done = runInteractiveTui({ session, resumed: true, input, output });
	return {
		send: (line: string) => { input.write(`${line}\n`); },
		output: () => text,
		see: (needle: string, from = 0) =>
			until(
				() => text.includes(needle, from),
				() => `Missing output ${JSON.stringify(needle)} in ${JSON.stringify(text.slice(Math.max(from, text.length - 2000)))}`,
			),
		done,
	};
}

async function runStatusCommand(session: FreehandSession): Promise<string> {
	const tui = startTuiHarness(session);
	tui.send("/status");
	await tui.see("Tokens:");
	tui.send("/quit");
	assert.equal(await tui.done, 0);
	const tokensLine = tui.output().split("\n").find((line) => line.startsWith("Tokens:"));
	assert.ok(tokensLine, `Expected Tokens: status line in ${JSON.stringify(tui.output())}`);
	return tokensLine;
}

function makeFixture(t: TestContext, prefix: string, overrides?: JsonObject) {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeSettings({ api_base: "http://127.0.0.1:1/v1", auth: "none", sandbox: "host" }, home);
	const created = createSession({
		cwd,
		homeDir: home,
		interactive: true,
		overrides: { mid_turn_steering: false, ...(overrides ?? {}) },
	});
	return { root, home, cwd, sessionDir: created.dir };
}

test("TUI /status prints 'cost unknown' when cost_known is false (zero or accumulated cost)", async (t) => {
	const fx = makeFixture(t, "freehand-tui-status-unknown-");
	const session = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	session.agent.meta.input_tokens = 1200;
	session.agent.meta.cached_tokens = 200;
	session.agent.meta.output_tokens = 85;
	session.agent.meta.cost_usd = 0;
	session.agent.meta.cost_known = false;
	session.agent.saveMeta();

	const outZero = await runStatusCommand(session);
	assert.match(outZero, /Tokens: in 1,200 \(cached 200\), out 85 · cost unknown/);
	assert.doesNotMatch(outZero, /\$0\.00/);

	// Even when earlier turns accumulated known cost, cost_known=false must still display 'cost unknown'.
	session.agent.meta.cost_usd = 0.37;
	session.agent.meta.cost_known = false;
	session.agent.saveMeta();

	const outAccum = await runStatusCommand(session);
	assert.match(outAccum, /Tokens: in 1,200 \(cached 200\), out 85 · cost unknown/);
	assert.doesNotMatch(outAccum, /\$0\.37/);
});

test("TUI /status preserves explicit zero ($0.00) and positive known cost", async (t) => {
	const fx = makeFixture(t, "freehand-tui-status-zero-");
	const session = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	session.agent.meta.input_tokens = 500;
	session.agent.meta.cached_tokens = 0;
	session.agent.meta.output_tokens = 25;
	session.agent.meta.cost_usd = 0;
	session.agent.meta.cost_known = true;
	session.agent.saveMeta();

	const outZero = await runStatusCommand(session);
	assert.match(outZero, /Tokens: in 500 \(cached 0\), out 25 · \$0\.00/);
	assert.doesNotMatch(outZero, /cost unknown/);

	session.agent.meta.cost_usd = 0.42;
	session.agent.saveMeta();

	const outPaid = await runStatusCommand(session);
	assert.match(outPaid, /Tokens: in 500 \(cached 0\), out 25 · \$0\.42/);
	assert.doesNotMatch(outPaid, /cost unknown/);
});

test("TUI /status preserves legacy stored cost, fresh unused sessions, and shows 'cost unknown' when usage exists without valid cost", async (t) => {
	const fx = makeFixture(t, "freehand-tui-status-legacy-");
	const initial = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	initial.agent.meta.input_tokens = 900;
	initial.agent.meta.output_tokens = 40;
	initial.agent.meta.cost_usd = 0.15;
	initial.agent.saveMeta();

	const metaPath = join(fx.sessionDir, ".state", "meta.json");
	const rawMeta: unknown = JSON.parse(readFileSync(metaPath, "utf8"));
	assert.ok(isJsonObject(rawMeta));

	// Legacy session: real stored numeric cost_usd preserved when cost_known flag is absent.
	const withoutCostKnown: Record<string, unknown> = { ...rawMeta };
	delete withoutCostKnown["cost_known"];
	writeFileSync(metaPath, `${JSON.stringify(withoutCostKnown, null, "\t")}\n`, "utf8");

	const reopenedLegacy = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	assert.equal(reopenedLegacy.statusSnapshot().costKnown, true);
	assert.equal(reopenedLegacy.statusSnapshot().costUsd, 0.15);
	const outLegacy = await runStatusCommand(reopenedLegacy);
	assert.match(outLegacy, /Tokens: in 900 \(cached 0\), out 40 · \$0\.15/);
	assert.doesNotMatch(outLegacy, /cost unknown/);

	// Historical session with actual usage (900 in, 40 out), cost_known: null, and no saved cost -> 'cost unknown' (NOT $0.00).
	const withNullCostKnown: Record<string, unknown> = { ...withoutCostKnown, cost_known: null };
	delete withNullCostKnown["cost_usd"];
	writeFileSync(metaPath, `${JSON.stringify(withNullCostKnown, null, "\t")}\n`, "utf8");

	const reopenedNull = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	assert.equal(reopenedNull.statusSnapshot().costKnown, false);
	const outNull = await runStatusCommand(reopenedNull);
	assert.match(outNull, /Tokens: in 900 \(cached 0\), out 40 · cost unknown/);
	assert.doesNotMatch(outNull, /\$0\.00/);

	// Historical session with actual usage and invalid cost_usd (null) -> 'cost unknown'.
	const withNullCostUsd: Record<string, unknown> = { ...withoutCostKnown, cost_usd: null };
	writeFileSync(metaPath, `${JSON.stringify(withNullCostUsd, null, "\t")}\n`, "utf8");

	const reopenedNullCost = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	assert.equal(reopenedNullCost.statusSnapshot().costKnown, false);
	const outNullCost = await runStatusCommand(reopenedNullCost);
	assert.match(outNullCost, /Tokens: in 900 \(cached 0\), out 40 · cost unknown/);
	assert.doesNotMatch(outNullCost, /\$0\.00/);

	// Fresh unused session (zero tokens and zero model calls) keeps $0.00 even if legacy meta lacks cost fields.
	const freshMeta: Record<string, unknown> = {
		...withoutCostKnown,
		model_calls: 0,
		input_tokens: 0,
		cached_tokens: 0,
		cache_write_tokens: 0,
		output_tokens: 0,
		reasoning_tokens: 0,
		cost_known: null,
	};
	delete freshMeta["cost_usd"];
	writeFileSync(metaPath, `${JSON.stringify(freshMeta, null, "\t")}\n`, "utf8");

	const reopenedFresh = FreehandSession.open({ sessionDir: fx.sessionDir, cwd: fx.cwd, homeDir: fx.home, sandbox: "host" });
	assert.equal(reopenedFresh.statusSnapshot().costKnown, true);
	assert.equal(reopenedFresh.statusSnapshot().costUsd, 0);
	const outFresh = await runStatusCommand(reopenedFresh);
	assert.match(outFresh, /Tokens: in 0 \(cached 0\), out 0 · \$0\.00/);
	assert.doesNotMatch(outFresh, /cost unknown/);
});

test("TUI /status reflects live unpriced model turn as 'cost unknown' vs zero-priced model as '$0.00'", async (t) => {
	let responseModel = "custom-unpriced-model";
	const server = createServer((req, res: ServerResponse) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (chunk: string) => { raw += chunk; });
		req.on("end", () => {
			assert.ok(raw.length > 0);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						status: "completed",
						model: responseModel,
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "turn-ok" }] }],
						usage: {
							input_tokens: 150,
							input_tokens_details: { cached_tokens: 50 },
							output_tokens: 20,
						},
					},
				})}\n\n`,
			);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const apiBase = `http://127.0.0.1:${addr.port}/v1`;

	// 1. Unpriced custom model -> cost_known becomes false -> /status shows 'cost unknown'.
	responseModel = "custom-unpriced-model";
	const unpricedFx = makeFixture(t, "freehand-tui-live-unpriced-", {
		api_base: apiBase,
		model: "custom-unpriced-model",
		pricing_per_token: null,
	});
	const unpricedSession = FreehandSession.open({
		sessionDir: unpricedFx.sessionDir,
		cwd: unpricedFx.cwd,
		homeDir: unpricedFx.home,
		sandbox: "host",
	});
	const unpricedTui = startTuiHarness(unpricedSession);
	unpricedTui.send("hello unpriced");
	await unpricedTui.see("turn-ok");
	unpricedTui.send("/status");
	await unpricedTui.see("Tokens:");
	unpricedTui.send("/quit");
	assert.equal(await unpricedTui.done, 0);
	assert.equal(unpricedSession.statusSnapshot().costKnown, false);
	assert.match(unpricedTui.output(), /Tokens: in 150 \(cached 50\), out 20 · cost unknown/);

	// 2. Explicit zero pricing_per_token -> cost_known stays true, cost_usd === 0 -> /status shows '$0.00'.
	responseModel = "custom-free-model";
	const freeFx = makeFixture(t, "freehand-tui-live-zero-", {
		api_base: apiBase,
		model: "custom-free-model",
		pricing_per_token: { input: 0, cached_input: 0, output: 0 },
	});
	const freeSession = FreehandSession.open({
		sessionDir: freeFx.sessionDir,
		cwd: freeFx.cwd,
		homeDir: freeFx.home,
		sandbox: "host",
	});
	const freeTui = startTuiHarness(freeSession);
	freeTui.send("hello free");
	await freeTui.see("turn-ok");
	freeTui.send("/status");
	await freeTui.see("Tokens:");
	freeTui.send("/quit");
	assert.equal(await freeTui.done, 0);
	assert.equal(freeSession.statusSnapshot().costKnown, true);
	assert.equal(freeSession.statusSnapshot().costUsd, 0);
	assert.match(freeTui.output(), /Tokens: in 150 \(cached 50\), out 20 · \$0\.00/);
	assert.doesNotMatch(freeTui.output(), /cost unknown/);
});
