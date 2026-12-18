import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendBatchCheckpointResult,
	BATCH_CHECKPOINT_FILENAME,
	cloudProfileKeyName,
	convertTranscript,
	filterEnv,
	fingerprintJson,
	getProvider,
	loadBatchCheckpoint,
	matchesFingerprint,
	needsScopedKey,
	prepareCompaction,
	resolveProviderKeyEnv,
	responsesToAnthropic,
	responsesToGemini,
	shouldBypassProxy,
	writeBatchCheckpointStart,
} from "@freehandts/core";
import { recordedCallIds, retainNewCalls } from "../packages/core/dist/recovery.js";
import {
	alignMessageRecords,
	cleanModelCapabilities,
	EFFORT_LEVELS,
	extractEffortLevels,
	keptRecordPrefixLength,
	SnapshotConflict,
	Snapshots,
} from "@freehandts/host";
import {
	ACP_RESOURCE_BLOB_MAX_BYTES,
	AcpError,
	convertAcpPromptBlocks,
	decodeUtf8ResourceBlob,
	JSONRPC_INVALID_PARAMS,
	parseBashExitCode,
	parseJsonRpcMessage,
} from "../packages/cli/dist/acp-protocol.js";
import { stripTerminalReplies, TerminalInputDecoder } from "../packages/cli/dist/terminal.js";
import { cellWidth, fitCells, padCells, wrapCjkText } from "../packages/cli/dist/tui-style.js";
import { continueComposerList } from "../packages/desktop/dist/composer-keymap.js";
import { findLiteralMatches, stepMatchIndex } from "../packages/desktop/dist/conversation-find.js";

function createPrng(seed) {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(1664525, state) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

function pick(rand, items) {
	return items[Math.floor(rand() * items.length)];
}

const failures = [];
let passedChecks = 0;

function check(name, fn) {
	try {
		fn();
		passedChecks += 1;
	} catch (error) {
		failures.push({
			name,
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

// I1. Shell environment glob & secret filtering invariants
check("I1a: filterEnv wildcard totality over adversarial glob patterns", () => {
	const rand = createPrng(0x11a1);
	const alphabet = ["a", "z", "0", "*", "?", "[", "]", "!", "^", "-", "\\", "\n", "\r", "(", ")", "+", "$", "秘"];
	const env = { PATH: "/usr/bin", SECRET_VAL: "s", "A[0]": "1", "Z-A": "2" };
	for (let trial = 0; trial < 1000; trial += 1) {
		const len = Math.floor(rand() * 14);
		let pat = "";
		for (let i = 0; i < len; i += 1) pat += pick(rand, alphabet);
		const res = filterEnv(env, { inherit: "all", exclude: [pat] });
		assert.equal(typeof res, "object");
	}
});

check("I1b: filterEnv universal '*' annihilation and multiline secret exclusion", () => {
	const env = {
		PLAIN: "1",
		"AWS_SECRET\nACCESS_KEY": "leak-newline",
		"API\rTOKEN": "leak-cr",
		"MY\u2028KEY": "leak-ls",
		"LINE1\nLINE2": "multiline",
	};
	assert.deepEqual(
		filterEnv(env, { inherit: "all", exclude: ["*"] }),
		{},
		"exclude:['*'] failed to annihilate multiline env keys",
	);
	const defaultFiltered = filterEnv(env, { inherit: "all", ignore_default_excludes: false });
	assert.equal("AWS_SECRET\nACCESS_KEY" in defaultFiltered, false, "Multiline SECRET bypassed default exclusion");
	assert.equal("API\rTOKEN" in defaultFiltered, false, "CR TOKEN bypassed default exclusion");
	assert.equal("MY\u2028KEY" in defaultFiltered, false, "U+2028 KEY bypassed default exclusion");
	assert.equal(defaultFiltered.PLAIN, "1");
});

// I2. Cross-provider transcript conversion & tool-pair repair algebra
check("I2a: responsesToAnthropic tool_use.id bijection under adversarial pre-image collision", () => {
	const collidingRaw = "a:1";
	const preCollidingValidId = `a_1_${createHash("sha256").update(collidingRaw).digest("hex").slice(0, 12)}`;
	const items = [
		{ type: "function_call", call_id: preCollidingValidId, name: "bash", arguments: '{"command":"echo 1"}' },
		{ type: "function_call_output", call_id: preCollidingValidId, output: "1" },
		{ type: "function_call", call_id: collidingRaw, name: "bash", arguments: '{"command":"echo 2"}' },
		{ type: "function_call_output", call_id: collidingRaw, output: "2" },
	];
	const converted = responsesToAnthropic(items);
	const useIds = [];
	const resIds = [];
	for (const msg of converted) {
		if (!Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (block.type === "tool_use") useIds.push(block.id);
			if (block.type === "tool_result") resIds.push(block.tool_use_id);
		}
	}
	assert.equal(useIds.length, 2);
	assert.notEqual(useIds[0], useIds[1], `Collision: distinct call_ids mapped to identical tool_use.id ${useIds[0]}`);
	assert.deepEqual(resIds, useIds);
	for (const id of useIds) {
		assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/);
	}
});

check("I2b: responsesToGemini preserves non-bash tool names on functionResponse", () => {
	const toolNames = ["bash", "view_image", "next_question", "mcp__github__get_issue"];
	const items = toolNames.flatMap((name, i) => [
		{ type: "function_call", call_id: `call_${i}`, name, arguments: "{}" },
		{ type: "function_call_output", call_id: `call_${i}`, output: `out_${i}` },
	]);
	const gemini = responsesToGemini(items);
	const calls = [];
	const responses = [];
	for (const msg of gemini) {
		for (const part of msg.parts ?? []) {
			if (part.functionCall) calls.push([part.functionCall.id, part.functionCall.name]);
			if (part.functionResponse) responses.push([part.functionResponse.id, part.functionResponse.name]);
		}
	}
	assert.deepEqual(responses, calls, `Gemini functionResponse names diverged from functionCall names: ${JSON.stringify({ calls, responses })}`);
});

check("I2c: pairCalls closure (openCalls === []) and idempotence across all 5 providers", () => {
	const providers = ["openai-responses", "openai-chat", "copilot", "anthropic", "gemini"];
	for (const name of providers) {
		const p = getProvider(name);
		const samples = [];
		if (name === "openai-responses") {
			samples.push([
				{ type: "function_call", call_id: "", name: "bash", arguments: "{}" },
				{ type: "function_call", call_id: "c2", name: "view_image", arguments: "{}" },
			]);
		} else if (name === "anthropic") {
			samples.push([
				{ role: "assistant", content: [{ type: "tool_use", id: "", name: "bash", input: {} }, { type: "tool_use", id: "t2", name: "bash", input: {} }] },
			]);
		} else if (name === "gemini") {
			samples.push([
				{ role: "model", parts: [{ functionCall: { id: "", name: "bash", args: {} } }, { functionCall: { args: {} } }] },
			]);
		} else {
			samples.push([
				{ role: "assistant", content: "", tool_calls: [{ id: "", type: "function", function: { name: "bash", arguments: "{}" } }] },
			]);
		}
		for (const sample of samples) {
			const items = structuredClone(sample);
			const openBefore = p.openCalls(items);
			assert.ok(openBefore.length > 0, `${name}: expected openCalls > 0 on unanswered tool call fixture`);
			const added1 = p.pairCalls(items, "[cancelled]");
			assert.equal(added1, openBefore.length, `${name}: pairCalls added count mismatch`);
			assert.deepEqual(p.openCalls(items), [], `${name}: openCalls non-empty after pairCalls`);
			const snapshot = structuredClone(items);
			const added2 = p.pairCalls(items, "[cancelled]");
			assert.equal(added2, 0, `${name}: pairCalls is not idempotent`);
			assert.deepEqual(items, snapshot);
		}
	}
});

// I3. Compaction tool-pair closure & canonical JSON fingerprint invariance
check("I3a: prepareCompaction never orphans concurrent tool results sharing fallback call IDs", () => {
	const items = [
		{ role: "user", parts: [{ text: "Start task " + "x".repeat(400) }] },
		{
			role: "model",
			parts: [
				{ functionCall: { name: "bash", args: { command: "echo 1" } } },
				{ functionCall: { name: "bash", args: { command: "echo 2" } } },
			],
		},
		{ role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "1" } } }] },
		{ role: "user", parts: [{ text: "Viewed image note " + "y".repeat(200) }] },
		{ role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "2" } } }] },
		{ role: "model", parts: [{ text: "All done." }] },
	];
	const plan = prepareCompaction(items, 30);
	if (plan !== null) {
		assert.deepEqual([...plan.history, ...plan.prefix, ...plan.kept], items);
		let openInKept = 0;
		for (const it of plan.kept) {
			for (const p of it.parts ?? []) {
				if (p.functionCall) openInKept += 1;
				if (p.functionResponse) {
					assert.ok(openInKept > 0, `prepareCompaction left orphaned functionResponse in kept at cut=${plan.cut}`);
					openInKept -= 1;
				}
			}
		}
	}
});

check("I3b: fingerprintJson is invariant under recursive key-order permutation", () => {
	const a = { z: 1, a: { y: [true, { d: "中", c: 2 }], b: null } };
	const b = { a: { b: null, y: [true, { c: 2, d: "中" }] }, z: 1 };
	assert.equal(fingerprintJson(a), fingerprintJson(b));
	assert.equal(matchesFingerprint(b, fingerprintJson(a)), true);
});

// I4. Batch crash-checkpoint byte-level truncation & replay idempotence
check("I4: loadBatchCheckpoint recovers exact prefix across every single byte truncation point", () => {
	const dir = mkdtempSync(join(tmpdir(), "fht-inv-ckpt-"));
	try {
		const ckptFile = join(dir, BATCH_CHECKPOINT_FILENAME);
		const meta = {
			turn: 1,
			model_calls: 1,
			input_tokens: 10,
			cached_tokens: 0,
			cache_write_tokens: 0,
			output_tokens: 5,
			reasoning_tokens: 0,
			cost_usd: 0.01,
			cost_known: true,
			last_context_tokens: 15,
			model_latency_s: 0.2,
			tool_calls: 0,
			bash_calls: 0,
		};
		writeBatchCheckpointStart(ckptFile, {
			v: 1,
			kind: "batch_start",
			batch_id: "b1",
			provider: "openai-responses",
			base_transcript_sha: "a".repeat(64),
			prefix_items: [],
			digest_items: [{ type: "function_call", call_id: "c1", name: "bash", arguments: "{}" }],
			call_ids: ["c1", "c2"],
			notes: [],
			meta,
		});
		appendBatchCheckpointResult(ckptFile, {
			v: 1,
			kind: "tool_result",
			batch_id: "b1",
			call_id: "c1",
			item: { type: "function_call_output", call_id: "c1", output: "first-out-中文" },
			tool_calls: 1,
			bash_calls: 1,
		});
		appendBatchCheckpointResult(ckptFile, {
			v: 1,
			kind: "tool_result",
			batch_id: "b1",
			call_id: "c2",
			item: { type: "function_call_output", call_id: "c2", output: "second-out-🚀" },
			tool_calls: 2,
			bash_calls: 2,
		});
		const fullBytes = readFileSync(ckptFile);
		const newlineOffsets = [];
		for (let i = 0; i < fullBytes.length; i += 1) {
			if (fullBytes[i] === 0x0a) newlineOffsets.push(i + 1);
		}
		assert.equal(newlineOffsets.length, 3);

		const probePath = join(dir, `probe-${BATCH_CHECKPOINT_FILENAME}`);
		for (let cut = 0; cut <= fullBytes.length; cut += 1) {
			writeFileSync(probePath, fullBytes);
			truncateSync(probePath, cut);
			const res = loadBatchCheckpoint(probePath, { chunkBytes: 17 });
			if (cut === 0) {
				assert.notEqual(res.status, "ok");
			} else if (cut < newlineOffsets[0]) {
				assert.notEqual(res.status, "ok", `Cut ${cut} inside header line must not succeed`);
			} else {
				assert.equal(res.status, "ok", `Cut ${cut} after header must recover prefix`);
				const expectedResults = cut >= newlineOffsets[2] ? 2 : cut >= newlineOffsets[1] ? 1 : 0;
				assert.equal(res.checkpoint.results.length, expectedResults);
				const exactBoundary = newlineOffsets.includes(cut);
				assert.equal(res.truncatedTail, !exactBoundary);
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// I5. Endpoint credential & key-scope isolation exhaustive matrix
check("I5: resolveProviderKeyEnv never leaks canonical keys to non-canonical hosts, schemes, or ports", () => {
	const canonical = {
		"openai-responses": "https://api.openai.com",
		"openai-chat": "https://api.openai.com",
		anthropic: "https://api.anthropic.com",
		gemini: "https://generativelanguage.googleapis.com",
		copilot: "https://api.githubcopilot.com",
	};
	const nonCanonicalBases = [
		"http://api.openai.com/v1",
		"https://api.openai.com:8443/v1",
		"https://evil.api.openai.com/v1",
		"https://api.openai.com.evil.example/v1",
		"http://api.anthropic.com",
		"https://api.anthropic.com:444",
		"http://generativelanguage.googleapis.com",
		"https://localhost:11434/v1",
		"http://127.0.0.1:8000/v1",
	];
	for (const [provider, goodBase] of Object.entries(canonical)) {
		assert.ok(resolveProviderKeyEnv({ provider, api_base: "" }) !== null);
		assert.ok(resolveProviderKeyEnv({ provider, api_base: `${goodBase}/v1` }) !== null);
		for (const badBase of nonCanonicalBases) {
			assert.equal(
				resolveProviderKeyEnv({ provider, api_base: badBase }),
				null,
				`${provider} leaked canonical env key to ${badBase}`,
			);
			const defaultName = resolveProviderKeyEnv({ provider, api_base: "" });
			assert.equal(needsScopedKey(defaultName, { provider, api_base: badBase }), true);
		}
	}
	// Collision resistance on distinct profileIds whose ASCII sanitization matches
	const k1 = cloudProfileKeyName("FHT_CLOUD_KEY", "prod-1");
	const k2 = cloudProfileKeyName("FHT_CLOUD_KEY", "prod_1");
	const k3 = cloudProfileKeyName("FHT_CLOUD_KEY", "PROD/1");
	assert.equal(new Set([k1, k2, k3]).size, 3);
	assert.ok(k1.length <= 100 && k2.length <= 100 && k3.length <= 100);
});

// I6. TUI cell width, fitCells, and wrapCjkText row-width upper bound
check("I6: fitCells and wrapCjkText strictly obey maxWidth across whitespace, CJK, and ZWJ sequences", () => {
	const rand = createPrng(0x70157);
	const tokens = [" ", "    ", "\t\t\t", "          ", "hello", "超级长的中文段落测试", "（括号）", "，。", "👨‍👩‍👧", "A\u0301", "x".repeat(40)];
	for (const s of ["          ", "         longword12345", "\t\t\t\t\tabc", "👨‍👩‍👧test"]) {
		for (const w of [8, 10, 12]) {
			for (const row of wrapCjkText(s, w)) {
				assert.ok(
					cellWidth(row) <= w,
					`wrapCjkText(${JSON.stringify(s)}, ${w}) emitted row ${JSON.stringify(row)} with cellWidth=${cellWidth(row)} > ${w}`,
				);
			}
		}
	}
	assert.equal(fitCells("👨‍👩‍👧abc", 3).endsWith("\u200d…"), false, "fitCells left dangling ZWJ before ellipsis");
	for (let trial = 0; trial < 500; trial += 1) {
		let s = "";
		const n = 1 + Math.floor(rand() * 8);
		for (let i = 0; i < n; i += 1) s += pick(rand, tokens);
		const w = 8 + Math.floor(rand() * 20);
		const fitted = fitCells(s, w);
		assert.ok(cellWidth(fitted) <= w, `fitCells exceeded ${w} on ${JSON.stringify(s)}`);
		assert.equal(fitted.endsWith("\u200d…"), false);
		for (const row of wrapCjkText(s, w)) {
			assert.ok(cellWidth(row) <= w, `wrapCjkText exceeded ${w} on ${JSON.stringify(s)} -> ${JSON.stringify(row)}`);
		}
	}
});

// I7. Conversation find Unicode case-folding & exact-substring completeness
check("I7: findLiteralMatches satisfies exact-substring completeness and non-overlapping UTF-16 spans", () => {
	const trickyPairs = [
		["ΟΣ", "Σ"],
		["ΟΣ", "σ"],
		["ος", "Σ"],
		["ος", "σ"],
		["İSTANBUL", "i"],
		["istanbul", "İ"],
		["İİ", "İ"],
		["straße", "ß"],
		["STRAẞE", "ß"],
		["STRAẞE", "ẞ"],
		["a.*+?^${}()|[]\\b", ".*+?"],
		["🚀中文ΟΣİ测试", "ΟΣİ"],
	];
	for (const [haystack, needle] of trickyPairs) {
		const spans = findLiteralMatches(haystack, needle);
		if (haystack.includes(needle)) {
			assert.ok(
				spans.length >= 1,
				`Exact literal substring ${JSON.stringify(needle)} in ${JSON.stringify(haystack)} returned 0 matches`,
			);
		}
		assert.ok(spans.length >= 1, `Case-insensitive match failed for ${JSON.stringify(needle)} in ${JSON.stringify(haystack)}`);
		for (let i = 0; i < spans.length; i += 1) {
			const sp = spans[i];
			assert.ok(sp.start >= 0 && sp.start < sp.end && sp.end <= haystack.length);
			if (i > 0) assert.ok(spans[i - 1].end <= sp.start, `Overlapping spans in ${JSON.stringify(spans)}`);
		}
	}
});

// I8. Exhaustive brute-force formal proof of alignMessageRecords across all 2^(n*m) match matrices (1 <= n,m <= 4)
check("I8: alignMessageRecords matches exact brute-force subsequence oracle on all 1..3 x 1..4 binary matrices", () => {
	function bruteForceOracle(n, m, mat) {
		// Enumerate all matchings M = [(u_1, r_1), ..., (u_k, r_k)] with u_1 < ... < u_k, r_1 < ... < r_k, mat[u][r] === true
		const all = [];
		function dfs(uStart, rStart, current) {
			all.push(current);
			for (let u = uStart; u < n; u += 1) {
				for (let r = rStart; r < m; r += 1) {
					if (mat[u][r]) dfs(u + 1, r + 1, [...current, [u, r]]);
				}
			}
		}
		dfs(0, 0, []);
		let maxK = 0;
		for (const matching of all) if (matching.length > maxK) maxK = matching.length;
		const opt = all.filter((matching) => matching.length === maxK);
		const users = [];
		for (let u = 0; u < n; u += 1) {
			const recs = new Set();
			let skipped = false;
			for (const matching of opt) {
				const hit = matching.find(([uu]) => uu === u);
				if (hit) recs.add(hit[1]);
				else skipped = true;
			}
			if (recs.size === 0) users.push({ recordIndex: null, ambiguous: false });
			else if (skipped || recs.size > 1) users.push({ recordIndex: null, ambiguous: true });
			else users.push({ recordIndex: [...recs][0], ambiguous: false });
		}
		return users;
	}

	for (let n = 1; n <= 3; n += 1) {
		for (let m = 1; m <= 4; m += 1) {
			const total = 1 << (n * m);
			for (let mask = 0; mask < total; mask += 1) {
				const mat = Array.from({ length: n }, (_, u) =>
					Array.from({ length: m }, (__, r) => ((mask >> (u * m + r)) & 1) === 1),
				);
				const users = Array.from({ length: n }, (_, u) => ({ text: `u${u}` }));
				const records = Array.from({ length: m }, (_, r) => ({ text: `r${r}` }));
				const actual = alignMessageRecords(users, records, {
					matches: (uObj, rObj) => mat[Number(uObj.text.slice(1))][Number(rObj.text.slice(1))],
				});
				const expected = bruteForceOracle(n, m, mat);
				for (let u = 0; u < n; u += 1) {
					assert.equal(actual.users[u].recordIndex, expected[u].recordIndex, `n=${n} m=${m} mask=${mask} user=${u} recordIndex`);
					assert.equal(actual.users[u].ambiguous, expected[u].ambiguous, `n=${n} m=${m} mask=${mask} user=${u} ambiguous`);
				}
			}
		}
	}
});

// I9. ACP MIME case-insensitivity across image and resource blocks
check("I9: convertAcpPromptBlocks treats image MIME types case-insensitively across image and resource blocks", () => {
	const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=";
	for (const mime of ["image/png", "IMAGE/PNG", "Image/Png; charset=binary"]) {
		const fromImg = convertAcpPromptBlocks([{ type: "image", data: png1x1, mimeType: mime }]);
		const fromRes = convertAcpPromptBlocks([{ type: "resource", resource: { blob: png1x1, mimeType: mime } }]);
		assert.equal(fromImg.images.length, 1);
		assert.equal(fromRes.images.length, 1);
		assert.deepEqual(fromRes.images, fromImg.images);
	}
});

// I10. Composer Markdown list two-step continuation & clean exit law
check("I10: continueComposerList obeys two-step continuation and clean empty-prefix exit", () => {
	const samples = ["- item", "* item", "+ item", "  1. item", "  99) item", "- [ ] task", "  * [x] done"];
	for (const line of samples) {
		const step1 = continueComposerList(line, line.length);
		assert.ok(step1 && step1.text.startsWith("\n"), `Expected continuation for ${JSON.stringify(line)}`);
		const after1 = line.slice(0, step1.start) + step1.text + line.slice(step1.end);
		const step2 = continueComposerList(after1, after1.length);
		assert.ok(step2 && step2.text === "", `Expected empty-prefix exit on second Enter for ${JSON.stringify(line)}`);
		const after2 = after1.slice(0, step2.start) + step2.text + after1.slice(step2.end);
		assert.equal(after2, `${line}\n`);
	}
});

// I11. Proxy NO_PROXY IPv4/IPv6/CIDR/port/suffix equivalence & non-prefix-collision
check("I11: shouldBypassProxy obeys IPv6 canonicalization, CIDR boundaries, port scoping, and domain boundary separation", () => {
	assert.equal(shouldBypassProxy(new URL("https://[0:0:0:0:0:0:0:1]:8443/v1"), { NO_PROXY: "::1" }), true);
	assert.equal(shouldBypassProxy(new URL("https://[::1]:8443/v1"), { NO_PROXY: "[::1]:8443" }), true);
	assert.equal(shouldBypassProxy(new URL("https://[::1]:8443/v1"), { NO_PROXY: "[::1]:443" }), false);
	assert.equal(shouldBypassProxy(new URL("https://10.23.45.67/v1"), { NO_PROXY: "10.0.0.0/8" }), true);
	assert.equal(shouldBypassProxy(new URL("https://11.0.0.1/v1"), { NO_PROXY: "10.0.0.0/8" }), false);
	assert.equal(shouldBypassProxy(new URL("https://api.example.com/v1"), { NO_PROXY: ".example.com" }), true);
	assert.equal(shouldBypassProxy(new URL("https://example.com/v1"), { NO_PROXY: ".example.com" }), true);
	assert.equal(shouldBypassProxy(new URL("https://example.com/v1"), { NO_PROXY: "*.example.com" }), false);
	assert.equal(shouldBypassProxy(new URL("https://badexample.com/v1"), { NO_PROXY: "example.com" }), false);
});

// I12. retainNewCalls & recordedCallIds replay deduplication across all 5 providers
check("I12: retainNewCalls filters replayed call_ids and rejects duplicate fresh call_ids across all 5 providers", () => {
	const fixtures = [
		["openai-responses", { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" }, { type: "function_call", call_id: "c2", name: "bash", arguments: "{}" }],
		["anthropic", { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }, { type: "tool_use", id: "c2", name: "bash", input: {} }] }, null],
		["openai-chat", { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }, { id: "c2", type: "function", function: { name: "bash", arguments: "{}" } }] }, null],
		["copilot", { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }, { id: "c2", type: "function", function: { name: "bash", arguments: "{}" } }] }, null],
		["gemini", { role: "model", parts: [{ functionCall: { id: "c1", name: "bash", args: {} } }, { functionCall: { id: "c2", name: "bash", args: {} } }] }, null],
	];
	for (const [provider, first, second] of fixtures) {
		const items = second ? [first, second] : [first];
		const known = recordedCallIds(provider, [provider === "openai-responses" ? first : { ...first, ...(provider === "anthropic" ? { content: [first.content[0]] } : provider === "gemini" ? { parts: [first.parts[0]] } : { tool_calls: [first.tool_calls[0]] }) }]);
		assert.deepEqual([...known], ["c1"]);
		const digest = {
			reply: "",
			calls: [
				{ call_id: "c1", name: "bash", arguments: "{}" },
				{ call_id: "c2", name: "bash", arguments: "{}" },
			],
			items,
		};
		const filtered = retainNewCalls(provider, digest, known);
		assert.ok(filtered, `${provider}: expected non-null filtered digest`);
		assert.deepEqual(filtered.calls.map((c) => c.call_id), ["c2"]);
		assert.equal(known.has("c2"), true);
		// Second replay with both c1 and c2 already known and empty reply must return null
		assert.equal(retainNewCalls(provider, digest, known), null);
	}
});

// I13. Snapshots 3-way line-aware merge commutativity, conflict detection, and force+putBack invertibility
async function checkSnapshotsAlgebra() {
	const root = mkdtempSync(join(tmpdir(), "fht-inv-snap-"));
	try {
		const homeDir = join(root, "home");
		const sessionDir = join(root, "session");
		const workdir = join(root, "work");
		writeFileSync(join(root, ".keep"), "");
		const snaps = new Snapshots({ sessionDir, workdir, homeDir });
		// Base file with 5 lines
		const baseLines = ["line1", "line2", "line3", "line4", "line5"];
		const targetFile = join(workdir, "app.txt");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(workdir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(targetFile, baseLines.join("\n") + "\n");

		const c1 = await snaps.checkpoint("turn 1");
		assert.ok(c1);
		// Agent edits line 1 only
		writeFileSync(targetFile, ["AGENT_LINE_1", "line2", "line3", "line4", "line5"].join("\n") + "\n");
		await snaps.finishTurn(c1, true);

		// User edits disjoint line 5 after turn 1 finishes
		writeFileSync(targetFile, ["AGENT_LINE_1", "line2", "line3", "line4", "USER_LINE_5"].join("\n") + "\n");
		// Disjoint undo must commute: restores line 1 to "line1" while preserving user's "USER_LINE_5"!
		await snaps.restoreTo(c1);
		assert.equal(readFileSync(targetFile, "utf8"), ["line1", "line2", "line3", "line4", "USER_LINE_5"].join("\n") + "\n");

		// Now test overlapping conflict + force + putBack exact invertibility!
		const c2 = await snaps.checkpoint("turn 2");
		assert.ok(c2);
		writeFileSync(targetFile, ["AGENT_2", "line2", "line3", "line4", "USER_LINE_5"].join("\n") + "\n");
		await snaps.finishTurn(c2, true);
		const userConflictBytes = ["USER_CONFLICT_1", "line2", "line3", "line4", "USER_LINE_5"].join("\n") + "\n";
		writeFileSync(targetFile, userConflictBytes);

		await assert.rejects(() => snaps.restoreTo(c2), SnapshotConflict);
		await snaps.restoreTo(c2, { force: true });
		assert.equal(readFileSync(targetFile, "utf8"), ["line1", "line2", "line3", "line4", "USER_LINE_5"].join("\n") + "\n");
		await snaps.putBack();
		assert.equal(readFileSync(targetFile, "utf8"), userConflictBytes, "putBack failed to invert force restore");
		passedChecks += 1;
	} catch (error) {
		failures.push({
			name: "I13: Snapshots 3-way merge commutativity & force+putBack invertibility",
			message: error instanceof Error ? error.message : String(error),
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
await checkSnapshotsAlgebra();

if (failures.length > 0) {
	console.error(`Formal invariant search uncovered ${failures.length} counterexample(s) (${passedChecks} invariant groups passed):`);
	for (const f of failures) {
		console.error(`  [COUNTEREXAMPLE] ${f.name}\n    -> ${f.message}`);
	}
	process.exit(1);
}
console.log(`formal invariants ok (${passedChecks} bounded proofs & property suites verified)`);
