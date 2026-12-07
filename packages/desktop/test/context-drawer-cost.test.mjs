import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession } from "@freehandts/host";
import { formatMeterCost } from "../dist/context-drawer.js";
import { DesktopWorkspace } from "../dist/workspace.js";

test("formatMeterCost surfaces 'Cost unknown' for false, nullable, missing, and non-finite legacy data", () => {
	assert.match(formatMeterCost({ costKnown: true, costUsd: 0.1234 }), /0\.1234/);
	assert.match(formatMeterCost({ costKnown: true, costUsd: 0 }), /0\.00/);
	assert.equal(formatMeterCost({ costKnown: false, costUsd: 0 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: false, costUsd: 1.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: null, costUsd: 0.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: undefined, costUsd: 0.5 }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: null }), "Cost unknown");
	assert.equal(formatMeterCost({ costKnown: true, costUsd: undefined }), "Cost unknown");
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
		mkdirSync(join(s.dir, ".state"), { recursive: true });
		writeFileSync(join(s.dir, ".state", "meta.json"), JSON.stringify(metaObj));
		return s.id;
	};

	const ws = new DesktopWorkspace(stateFile, () => {});
	ws.setProject(cwd);

	// 1. Explicit cost_known: false
	const sFalse = makeSessionWithMeta({ turn: 1, model_calls: 1, cost_usd: 0, cost_known: false, last_context_tokens: 420 });
	assert.equal(ws.openSession(sFalse).session?.meter.costKnown, false);

	// 2. Nullable cost_known: null
	const sNullKnown = makeSessionWithMeta({ turn: 1, model_calls: 1, cost_usd: 0, cost_known: null, last_context_tokens: 420 });
	assert.equal(ws.openSession(sNullKnown).session?.meter.costKnown, false);

	// 3. Nullable cost_usd: null
	const sNullUsd = makeSessionWithMeta({ turn: 1, model_calls: 1, cost_usd: null, cost_known: true, last_context_tokens: 420 });
	assert.equal(ws.openSession(sNullUsd).session?.meter.costKnown, false);

	// 4. Legacy session with turns/calls but missing both cost_known and cost_usd
	const sMissingLegacy = makeSessionWithMeta({ turn: 2, model_calls: 2, last_context_tokens: 512 });
	assert.equal(ws.openSession(sMissingLegacy).session?.meter.costKnown, false);

	// 5. Legacy session with numeric cost_usd and no cost_known field
	const sLegacyNumeric = makeSessionWithMeta({ turn: 2, model_calls: 2, cost_usd: 0.25, last_context_tokens: 512 });
	const vLegacyNumeric = ws.openSession(sLegacyNumeric);
	assert.equal(vLegacyNumeric.session?.meter.costKnown, true);
	assert.equal(vLegacyNumeric.session?.meter.costUsd, 0.25);

	// 6. Fresh session with 0 turns and 0 calls keeps costKnown: true ($0)
	const sFresh = makeSessionWithMeta({});
	assert.equal(ws.openSession(sFresh).session?.meter.costKnown, true);
});
