import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession } from "@freehandts/host";
import { formatMeterCost } from "../dist/context-drawer.js";
import { renderSessionExport } from "../dist/session-library-core.js";
import { startWebServer } from "../dist/web-server.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function rawHttp(port, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				const buf = Buffer.concat(chunks);
				resolve({ status: res.statusCode ?? 0, text: buf.toString("utf8") });
			});
		});
		req.on("error", reject);
		req.end();
	});
}

test("formatMeterCost surfaces 'Cost unknown' for false, nullable, missing, negative, and non-finite legacy data", () => {
	assert.match(formatMeterCost({ costKnown: true, costUsd: 0.1234 }), /0\.1234/);
	assert.match(formatMeterCost({ costKnown: true, costUsd: 0 }), /0\.00/);
	assert.equal(formatMeterCost({ costKnown: false, costUsd: 0 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: false, costUsd: 1.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: null, costUsd: 0.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: undefined, costUsd: 0.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: null }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: undefined }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: -0.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: Number.NaN }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: Number.POSITIVE_INFINITY }), "Cost unknown");
});

test("DesktopWorkspace.readSession treats false, null, or missing legacy cost metadata accurately", (t) => {
	const root = mkdtempSync(join(tmpdir(), "fh-cost-meta-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const stateFile = join(root, "state.json");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol",
		api_base: "http://127.0.0.1:1/v1",
		auth: "none",
		sandbox: "host",
	}));

	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
	});

	const makeSessionWithMeta = (metaObj) => {
		const s = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
		if (metaObj !== null) {
			mkdirSync(join(s.dir, ".state"), { recursive: true });
			writeFileSync(join(s.dir, ".state", "meta.json"), JSON.stringify(metaObj));
		}
		return s;
	};

	const ws = new DesktopWorkspace(stateFile, () => {});
	ws.setProject(cwd);

	// 1. Explicit cost_known: false
	const sFalse = makeSessionWithMeta({ turn: 1, model_calls: 1, cost_usd: 0, cost_known: false, last_context_tokens: 420 });
	assert.equal(ws.openSession(sFalse.id).session?.meter.costKnown, false);

	// 2. Nullable cost_known: null with usage
	const sNullKnown = makeSessionWithMeta({ turn: 1, model_calls: 1, cost_usd: 0, cost_known: null, last_context_tokens: 420 });
	assert.equal(ws.openSession(sNullKnown.id).session?.meter.costKnown, false);

	// 3. Nullable cost_usd: null
	const sNullUsd = makeSessionWithMeta({ turn: 1, model_calls: 1, cost_usd: null, cost_known: true, last_context_tokens: 420 });
	assert.equal(ws.openSession(sNullUsd.id).session?.meter.costKnown, false);

	// 4. Legacy session with turns/calls but missing both cost_known and cost_usd
	const sMissingLegacy = makeSessionWithMeta({ turn: 2, model_calls: 2, last_context_tokens: 512 });
	assert.equal(ws.openSession(sMissingLegacy.id).session?.meter.costKnown, false);

	// 5. Legacy session with token evidence only and no cost fields
	const sTokenOnly = makeSessionWithMeta({ input_tokens: 900, output_tokens: 40 });
	assert.equal(ws.openSession(sTokenOnly.id).session?.meter.costKnown, false);

	// 6. Legacy session with numeric cost_usd and no cost_known field
	const sLegacyNumeric = makeSessionWithMeta({ turn: 2, model_calls: 2, cost_usd: 0.25, last_context_tokens: 512 });
	const vLegacyNumeric = ws.openSession(sLegacyNumeric.id);
	assert.equal(vLegacyNumeric.session?.meter.costKnown, true);
	assert.equal(vLegacyNumeric.session?.meter.costUsd, 0.25);

	// 7. Explicit cost_known: false preserves finite partial running total while reporting costKnown: false
	const sPartial = makeSessionWithMeta({ model_calls: 2, input_tokens: 900, output_tokens: 40, cost_usd: 0.05, cost_known: false });
	const vPartial = ws.openSession(sPartial.id);
	assert.equal(vPartial.session?.meter.costKnown, false);
	assert.equal(vPartial.session?.meter.costUsd, 0.05);
	assert.equal(formatMeterCost(vPartial.session?.meter ?? {}), "Cost unknown");

	// 8. Negative malformed cost_usd is normalized to 0 and unknown
	const sNegative = makeSessionWithMeta({ model_calls: 2, cost_usd: -1, cost_known: true });
	const vNegative = ws.openSession(sNegative.id);
	assert.equal(vNegative.session?.meter.costKnown, false);
	assert.equal(vNegative.session?.meter.costUsd, 0);

	// 9. Fresh session with empty/missing meta or truly unused null cost_known keeps costKnown: true ($0)
	const sFresh = makeSessionWithMeta({});
	assert.equal(ws.openSession(sFresh.id).session?.meter.costKnown, true);
	const sMissingMeta = makeSessionWithMeta(null);
	assert.equal(ws.openSession(sMissingMeta.id).session?.meter.costKnown, true);
	assert.equal(existsSync(join(sMissingMeta.dir, ".state", "meta.json")), false);
	const sUnusedNull = makeSessionWithMeta({ model_calls: 0, input_tokens: 0, output_tokens: 0, cost_known: null });
	assert.equal(ws.openSession(sUnusedNull.id).session?.meter.costKnown, true);
	assert.equal(ws.openSession(sUnusedNull.id).session?.meter.costUsd, 0);
});

test("desktop history view, session-library exports, and web download endpoints match normalized legacy cost without writing disk", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "fh-desktop-legacy-export-"));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const stateFile = join(root, "state.json");
	const webStateFile = join(root, "web-state.json");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol",
		api_base: "http://127.0.0.1:1/v1",
		auth: "none",
		sandbox: "host",
	}));

	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	let webServer = null;
	t.after(async () => {
		await webServer?.close();
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		rmSync(root, { recursive: true, force: true });
	});

	const seedSaved = (metaObj) => {
		const s = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
		mkdirSync(join(s.dir, "log"), { recursive: true });
		const now = Math.floor(Date.now() / 1000);
		writeFileSync(
			join(s.dir, "log", "journal.jsonl"),
			[
				JSON.stringify({ ts: now - 2, turn: 1, kind: "user", text: "Check legacy session cost" }),
				JSON.stringify({ ts: now - 1, turn: 1, kind: "assistant", text: "Legacy session inspected." }),
			].join("\n") + "\n",
			"utf8",
		);
		writeFileSync(
			join(s.dir, "transcript.json"),
			JSON.stringify({
				provider: "openai-responses",
				items: [
					{ role: "user", content: [{ type: "input_text", text: "Check legacy session cost" }] },
					{ role: "assistant", content: [{ type: "output_text", text: "Legacy session inspected." }] },
				],
			}),
			"utf8",
		);
		writeFileSync(join(s.dir, "messages.json"), JSON.stringify([{ time: now - 2, text: "Check legacy session cost" }]), "utf8");
		const metaPath = join(s.dir, ".state", "meta.json");
		let serialized = null;
		if (metaObj !== null) {
			mkdirSync(join(s.dir, ".state"), { recursive: true });
			serialized = `${JSON.stringify(metaObj, null, "\t")}\n`;
			writeFileSync(metaPath, serialized, "utf8");
		}
		return { ...s, metaPath, serialized };
	};

	// Exact repro legacy session: {model_calls: 1, input_tokens: 900, output_tokens: 40} with no cost fields
	const legacy = seedSaved({ model_calls: 1, input_tokens: 900, output_tokens: 40 });
	// Real numeric zero, finite legacy cost, explicit false partial total, empty meta
	const zeroKnown = seedSaved({ model_calls: 1, input_tokens: 900, output_tokens: 40, cost_usd: 0 });
	const finiteLegacy = seedSaved({ model_calls: 1, input_tokens: 900, output_tokens: 40, cost_usd: 0.15 });
	const explicitFalse = seedSaved({ model_calls: 2, input_tokens: 900, output_tokens: 40, cost_usd: 0.05, cost_known: false });
	const emptyMeta = seedSaved({});

	const ws = new DesktopWorkspace(stateFile, () => {});
	ws.setProject(cwd);
	const openedLegacy = ws.openSession(legacy.id);
	assert.equal(openedLegacy.session?.meter.costKnown, false);
	assert.equal(openedLegacy.session?.meter.costUsd, 0);
	assert.equal(formatMeterCost(openedLegacy.session?.meter ?? {}), "Cost unknown");

	const legacyMd = renderSessionExport({ homeDir: home, sessionId: legacy.id, format: "md" });
	const legacyHtml = renderSessionExport({ homeDir: home, sessionId: legacy.id, format: "html" });
	assert.match(legacyMd.content, /cost unknown/);
	assert.doesNotMatch(legacyMd.content, /\$0\.00/);
	assert.match(legacyHtml.content, /<b>unknown<\/b>Cost/);
	assert.doesNotMatch(legacyHtml.content, /\$0\.00/);

	// Verify actual web server download endpoints serve matching unknown-cost exports
	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: cwd, stateFile: webStateFile });
	const authHeaders = {
		Authorization: `Bearer ${webServer.token}`,
		"X-Freehand-Window-Id": "win_legacy_cost",
	};
	const dlMd = await rawHttp(webServer.port, `/api/session-export?sessionId=${encodeURIComponent(legacy.id)}&format=md`, authHeaders);
	const dlHtml = await rawHttp(webServer.port, `/api/session-export?sessionId=${encodeURIComponent(legacy.id)}&format=html`, authHeaders);
	assert.equal(dlMd.status, 200);
	assert.equal(dlHtml.status, 200);
	assert.equal(dlMd.text, legacyMd.content);
	assert.equal(dlHtml.text, legacyHtml.content);
	assert.match(dlMd.text, /cost unknown/);
	assert.doesNotMatch(dlMd.text, /\$0\.00/);
	assert.match(dlHtml.text, /<b>unknown<\/b>Cost/);
	assert.doesNotMatch(dlHtml.text, /\$0\.00/);

	// Real numeric zero -> $0.00
	assert.match(renderSessionExport({ homeDir: home, sessionId: zeroKnown.id, format: "md" }).content, /\$0\.00 at API prices/);
	assert.match(renderSessionExport({ homeDir: home, sessionId: zeroKnown.id, format: "html" }).content, /<b>\$0\.00<\/b>Cost/);

	// Finite legacy cost -> $0.15
	assert.match(renderSessionExport({ homeDir: home, sessionId: finiteLegacy.id, format: "md" }).content, /\$0\.15 at API prices/);
	assert.match(renderSessionExport({ homeDir: home, sessionId: finiteLegacy.id, format: "html" }).content, /<b>\$0\.15<\/b>Cost/);

	// Explicit false partial total -> unknown (never leaks $0.05 or $0.00)
	const falseMd = renderSessionExport({ homeDir: home, sessionId: explicitFalse.id, format: "md" }).content;
	const falseHtml = renderSessionExport({ homeDir: home, sessionId: explicitFalse.id, format: "html" }).content;
	assert.match(falseMd, /cost unknown/);
	assert.doesNotMatch(falseMd, /\$0\.05|\$0\.00/);
	assert.match(falseHtml, /<b>unknown<\/b>Cost/);
	assert.doesNotMatch(falseHtml, /\$0\.05|\$0\.00/);

	// Empty meta -> no stats block, not treated as real usage
	assert.doesNotMatch(renderSessionExport({ homeDir: home, sessionId: emptyMeta.id, format: "md" }).content, /cost unknown|model calls/);
	assert.doesNotMatch(renderSessionExport({ homeDir: home, sessionId: emptyMeta.id, format: "html" }).content, /<b>unknown<\/b>/);

	// Zero-write read verification
	assert.equal(readFileSync(legacy.metaPath, "utf8"), legacy.serialized);
	assert.equal(readFileSync(explicitFalse.metaPath, "utf8"), explicitFalse.serialized);
});
