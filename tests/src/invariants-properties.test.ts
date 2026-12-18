import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import type { ReadStream, WriteStream } from "node:tty";
import {
	AcpError,
	convertAcpPromptBlocks,
	decodeUtf8ResourceBlob,
	JSONRPC_INVALID_PARAMS,
	parseBashExitCode,
	parseJsonRpcMessage,
} from "../../packages/cli/dist/acp-protocol.js";
import { runAcpServer } from "../../packages/cli/dist/acp.js";
import {
	stripTerminalReplies,
	TerminalInputDecoder,
	TerminalPrompt,
	validateEditorCommand,
} from "../../packages/cli/dist/terminal.js";
import { cellWidth, fitCells, padCells, wrapCjkText } from "../../packages/cli/dist/tui-style.js";
import {
	appendBatchCheckpointResult,
	BATCH_CHECKPOINT_FILENAME,
	cloudProfileKeyName,
	computeUsageCost,
	convertTranscript,
	filterEnv,
	fingerprintJson,
	getProvider,
	isContextOverflowError,
	loadBatchCheckpoint,
	LONG_CONTEXT_ABOVE,
	matchesFingerprint,
	ModelError,
	needsScopedKey,
	normalizeChatImages,
	normalizePersistedCost,
	parseDarwinSystemProxy,
	prepareCompaction,
	rejectsTranscriptEdit,
	resolveProviderKeyEnv,
	responsesToAnthropic,
	responsesToGemini,
	shouldBypassProxy,
	writeBatchCheckpointStart,
	type JsonObject,
	type JsonValue,
	type ProviderName,
} from "@freehandts/core";
import {
	alignMessageRecords,
	allSessions,
	buildContextBlock,
	buildExternalEditorArgs,
	compareSemver,
	discoverSkills,
	findSession,
	firstUserText,
	isAllowedReleaseUrl,
	listWorkspaceDirectory,
	normalizeTranscriptItems,
	parseSemver,
	previewWorkspaceFile,
	recordMatchesUser,
	sessionInfo,
	SnapshotConflict,
	Snapshots,
	workspacesOverlap,
} from "@freehandts/host";

function createPrng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(1664525, state) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

function pick<T>(rand: () => number, items: readonly T[]): T {
	return items[Math.floor(rand() * items.length)]!;
}

test("property: stripTerminalReplies is chunk-invariant across arbitrary byte boundaries and preserves valid input", () => {
	const rand = createPrng(0x5eed11);
	const replies = [
		"\x1b]11;rgb:1d1d/2020/2222\x1b\\",
		"\x1b]11;rgb:ffff/ffff/ffff\x07",
		"\x1b]10;rgb:0000/1234/abcd\x1b\\",
		"\x1b]12;rgb:aaaa/bbbb/cccc\x07",
		"\x1b]4;0;rgb:1111/2222/3333\x1b\\",
		"\x1b[?1;2c",
		"\x1b[>0;276;0c",
		"\x1b[12;34R",
	];
	const userInputs = [
		"hello",
		"你好世界",
		"fix bug in src/index.ts",
		"\x1b[A",
		"\x1b[1;5C",
		"\x1b[200~line1\nline2\x1b[201~",
		"a",
		" ",
		"\n",
	];

	// Exhaustive 1-byte split-point check on every reply kind.
	for (const reply of replies) {
		for (let cut = 1; cut < reply.length; cut += 1) {
			const carry = { buf: "" };
			const out =
				stripTerminalReplies(reply.slice(0, cut), carry) +
				stripTerminalReplies(reply.slice(cut), carry) +
				carry.buf;
			assert.equal(out, "", `Reply ${JSON.stringify(reply)} leaked when split at index ${cut}`);
		}
	}

	// 600 randomized interleaved streams chunked at arbitrary boundaries.
	for (let trial = 0; trial < 600; trial += 1) {
		const parts: string[] = [];
		const expectedParts: string[] = [];
		const count = 2 + Math.floor(rand() * 8);
		for (let i = 0; i < count; i += 1) {
			if (rand() < 0.45) {
				parts.push(pick(rand, replies));
			} else {
				const token = pick(rand, userInputs);
				parts.push(token);
				expectedParts.push(token);
			}
		}
		const stream = parts.join("");
		const expected = expectedParts.join("");

		const wholeCarry = { buf: "" };
		const wholeOut = stripTerminalReplies(stream, wholeCarry) + wholeCarry.buf;
		assert.equal(wholeOut, expected, `Whole-stream mismatch on trial ${trial}`);

		const splitCarry = { buf: "" };
		let splitOut = "";
		let offset = 0;
		while (offset < stream.length) {
			const step = 1 + Math.floor(rand() * 5);
			splitOut += stripTerminalReplies(stream.slice(offset, offset + step), splitCarry);
			offset += step;
		}
		splitOut += splitCarry.buf;
		assert.equal(splitOut, expected, `Chunked-stream mismatch on trial ${trial}`);
	}
});

test("property: workspacesOverlap is reflexive, symmetric, case-safe, prefix-safe, and respects nested .git", () => {
	const root = mkdtempSync(join(tmpdir(), "freehand-prop-overlap-"));
	try {
		const a = join(root, "alpha");
		const aSibling = join(root, "alpha2");
		const aNested = join(a, "sub", "deep");
		const aGitlink = join(a, "vendor-repo");
		const aGitlinkChild = join(aGitlink, "src");
		const linkToA = join(root, "symlink-alpha");
		mkdirSync(aNested, { recursive: true });
		mkdirSync(aSibling, { recursive: true });
		mkdirSync(join(aGitlink, ".git"), { recursive: true });
		mkdirSync(aGitlinkChild, { recursive: true });
		symlinkSync(a, linkToA);

		const dirs = [root, a, aSibling, aNested, aGitlink, aGitlinkChild, linkToA];
		for (const x of dirs) {
			assert.equal(workspacesOverlap(x, x), true, `Reflexivity violated for ${x}`);
			for (const y of dirs) {
				assert.equal(
					workspacesOverlap(x, y),
					workspacesOverlap(y, x),
					`Symmetry violated for (${x}, ${y})`,
				);
			}
		}

		// Prefix collision must never falsely overlap.
		assert.equal(workspacesOverlap(a, aSibling), false);
		// Symlink to the same physical dir must overlap.
		assert.equal(workspacesOverlap(a, linkToA), true);
		assert.equal(workspacesOverlap(aNested, linkToA), true);
		// Nested git repository (gitlink) must NOT overlap its parent checkout.
		assert.equal(workspacesOverlap(a, aGitlink), false);
		assert.equal(workspacesOverlap(a, aGitlinkChild), false);
		assert.equal(workspacesOverlap(aGitlink, aGitlinkChild), true);

		// Symlink + `..` resolution: A/link -> B/sub means A/link/../target resolves to B/target, NOT A/target!
		const dirA = join(root, "dirA");
		const dirB = join(root, "dirB");
		const bSub = join(dirB, "sub");
		const aTarget = join(dirA, "target");
		const bTarget = join(dirB, "target");
		mkdirSync(aTarget, { recursive: true });
		mkdirSync(bSub, { recursive: true });
		mkdirSync(bTarget, { recursive: true });
		symlinkSync(bSub, join(dirA, "link"));
		// Do NOT use path.join(..., "..", ...) here because path.join collapses `..` lexically!
		const throughLink = `${dirA}/link/../target`;
		assert.equal(workspacesOverlap(throughLink, bTarget), true, "A/link/../target must overlap B/target");
		assert.equal(workspacesOverlap(throughLink, aTarget), false, "A/link/../target must NOT overlap A/target");

		// Case-insensitive filesystem canonicalization check on macOS/Windows.
		if (process.platform === "darwin" || process.platform === "win32") {
			const upperA = join(root, "ALPHA");
			if (workspacesOverlap(a, upperA)) {
				assert.equal(workspacesOverlap(aNested, join(upperA, "SUB")), true);
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("property: workspace file APIs reject all path traversal, .git access, control chars, and escaping symlinks", async () => {
	const root = mkdtempSync(join(tmpdir(), "freehand-prop-files-"));
	const outside = mkdtempSync(join(tmpdir(), "freehand-prop-outside-"));
	try {
		writeFileSync(join(outside, "secret.txt"), "top-secret");
		mkdirSync(join(root, ".git"), { recursive: true });
		writeFileSync(join(root, ".git", "config"), "[core]");
		writeFileSync(join(root, "ok.txt"), "safe");
		symlinkSync(join(outside, "secret.txt"), join(root, "escape-file.txt"));
		symlinkSync(outside, join(root, "escape-dir"));

		const adversarialPaths = [
			"..",
			"../secret.txt",
			"sub/../../secret.txt",
			"/etc/passwd",
			".git",
			".git/config",
			".GIT/config",
			"a\\b",
			"ok.txt\0.png",
			"ok\n.txt",
			"escape-file.txt",
			"escape-dir",
			"escape-dir/secret.txt",
		];

		for (const bad of adversarialPaths) {
			await assert.rejects(() => previewWorkspaceFile(root, bad), `Expected preview rejection for ${JSON.stringify(bad)}`);
			if (bad !== "") {
				await assert.rejects(
					() => listWorkspaceDirectory(root, bad),
					`Expected list rejection for ${JSON.stringify(bad)}`,
				);
			}
		}

		// Valid file inside root succeeds.
		const ok = await previewWorkspaceFile(root, "ok.txt");
		assert.equal(ok.kind, "text");
		assert.equal(ok.text, "safe");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("property: validateEditorCommand rejects relative executables and unclosed quotes while preserving valid commands", () => {
	const rand = createPrng(0x202604);
	const relativeBad = ["./evil", "../evil", "bin/evil", "'sub\\evil'", ".", "..", "C:evil"];
	for (const cmd of relativeBad) {
		assert.throws(
			() => validateEditorCommand(cmd, { rejectRelativeExecutable: true }),
			`Should reject relative editor executable ${cmd}`,
		);
	}
	assert.throws(() => validateEditorCommand('code --flag "unclosed'));
	assert.throws(() => validateEditorCommand("vim 'unclosed"));
	assert.throws(() => validateEditorCommand("   "));

	const validNames = ["code", "vim", "nvim", "nano", "/usr/local/bin/hx"];
	const flags = ["--wait", "-w", "--reuse-window", '"arg with spaces"', "'single quoted'"];
	for (let i = 0; i < 100; i += 1) {
		const bin = pick(rand, validNames);
		const f1 = pick(rand, flags);
		const parsed = validateEditorCommand(`${bin} ${f1}`, { rejectRelativeExecutable: true });
		assert.equal(parsed[0], bin);
		assert.equal(parsed.length, 2);
	}
});

test("property: TerminalInputDecoder preserves split UTF-8 bytes, drops 193-byte OSC 4 & slow OSC 11, and handles split bracketed paste", () => {
	// 1. Split 3-byte Chinese char "中" (e4 b8 ad) across 1+2 byte Buffer chunks -> zero U+FFFD!
	const decUtf8 = new TerminalInputDecoder();
	const buf = Buffer.from("中文🚀测试", "utf8");
	let reconstructed = "";
	for (let i = 0; i < buf.length; i += 1) {
		for (const ev of decUtf8.push(buf.subarray(i, i + 1))) {
			if (ev.kind === "text") reconstructed += ev.text;
		}
	}
	assert.equal(reconstructed, "中文🚀测试");

	// 2. 193-byte 9-color OSC 4 reply split at byte 137 must drop 100% cleanly with zero leakage.
	const osc4 = `\x1b]4;${Array.from({ length: 9 }, (_, i) => `${i};rgb:1111/2222/3333`).join(";")}\x07`;
	assert.ok(osc4.length >= 180);
	const decOsc = new TerminalInputDecoder();
	const ev1 = decOsc.push(Buffer.from(osc4.slice(0, 137)));
	assert.equal(decOsc.hasPendingBareEsc(), false, "Recognized OSC reply must never arm bare-ESC flush");
	const ev2 = decOsc.push(Buffer.from(osc4.slice(137)));
	const allOsc = [...ev1, ...ev2];
	assert.equal(allOsc.filter((e) => e.kind !== "reply_dropped").length, 0);

	// 3. Split bracketed paste with CRLF split across chunks emits exactly ONE paste event.
	const decPaste = new TerminalInputDecoder();
	const pasteBytes = Buffer.from("\x1b[200~line1\r\nline2\r\n中\x1b[201~", "utf8");
	const pasteEvents = [];
	for (let i = 0; i < pasteBytes.length; i += 1) {
		pasteEvents.push(...decPaste.push(pasteBytes.subarray(i, i + 1)));
	}
	assert.deepEqual(pasteEvents, [{ kind: "paste", text: "line1\nline2\n中", bracketed: true }]);
});

test("outer boundary: TerminalPrompt keeps 4-chunk unbracketed paste as draft, expands Ctrl+Enter paste, and suppresses suspended ESC", async () => {
	const input = new PassThrough() as unknown as ReadStream;
	Object.assign(input, { isTTY: true, isRaw: false, setRawMode: () => input });
	const output = new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as WriteStream;
	Object.assign(output, { isTTY: true, columns: 100 });

	const prompt = new TerminalPrompt(input, output);
	const submitted: string[] = [];
	const queued: string[] = [];
	let escapedCount = 0;
	prompt.onEscape(() => { escapedCount += 1; });
	prompt.setActions({
		isBusy: () => true,
		withdraw: () => null,
		clipboard: () => "",
		paste: (text) => text,
		complete: () => [],
		queueNext: (line) => { queued.push(line); },
		toggleToolOutput: () => {},
		openQuote: () => {},
	});
	prompt.reader.on("line", (line) => { submitted.push(line); });
	prompt.start();

	try {
		// 1. Unbracketed 4-chunk paste A\r B\r C\r D must produce 0 submits and 4-line draft.
		(input as unknown as PassThrough).write(Buffer.from("A\r"));
		(input as unknown as PassThrough).write(Buffer.from("B\r"));
		(input as unknown as PassThrough).write(Buffer.from("C\r"));
		(input as unknown as PassThrough).write(Buffer.from("D"));
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(submitted.length, 0, "4-chunk unbracketed paste must NOT trigger line submit");
		assert.equal(prompt.reader.line, "A\nB\nC\nD");

		// Clear draft cleanly
		Object.assign(prompt.reader, { line: "", cursor: 0 });

		// 2. Bracketed 1250-char paste followed by Ctrl+Enter must queue FULL expanded text, not placeholder!
		const big = "x".repeat(1250);
		(input as unknown as PassThrough).write(Buffer.from(`\x1b[200~${big}\x1b[201~`));
		assert.match(prompt.reader.line, /^\[Pasted text #\d+ · 1250 chars\]$/);
		(input as unknown as PassThrough).write(Buffer.from("\x1b[13;5u"));
		assert.equal(queued.length, 1);
		assert.equal(queued[0], big, "Ctrl+Enter queue must receive full expanded paste payload");
		assert.equal(prompt.reader.line, "");

		// 3. Manually typed literal placeholder stays literal!
		(input as unknown as PassThrough).write(Buffer.from("[Pasted text #1 · 1250 chars]"));
		(input as unknown as PassThrough).write(Buffer.from("\x1b[13;5u"));
		assert.equal(queued[1], "[Pasted text #1 · 1250 chars]");

		// 4. Slow OSC 11 split by 55ms must NOT leak or trigger Ctrl+G!
		(input as unknown as PassThrough).write(Buffer.from("\x1b]11;rgb:aa"));
		await new Promise((r) => setTimeout(r, 55));
		(input as unknown as PassThrough).write(Buffer.from("bb/ffff/eeee\x07"));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(prompt.reader.line, "");

		// 5. Bare ESC followed by withTerminal suspend within 20ms must NEVER fire onEscape while suspended.
		(input as unknown as PassThrough).write(Buffer.from("\x1b"));
		await new Promise((r) => setTimeout(r, 15));
		await prompt.withTerminal(async () => {
			await new Promise((r) => setTimeout(r, 90));
		});
		assert.equal(escapedCount, 0, "Stale ESC callback must never fire while suspended in withTerminal");

		// 6. clearDraftIfNonEmpty clears typed draft and pasted spans without closing prompt.
		assert.equal(prompt.clearDraftIfNonEmpty(), false);
		(input as unknown as PassThrough).write(Buffer.from("unsent draft text"));
		assert.equal(prompt.reader.line, "unsent draft text");
		assert.equal(prompt.clearDraftIfNonEmpty(), true);
		assert.equal(prompt.reader.line, "");
		assert.equal(prompt.clearDraftIfNonEmpty(), false);
	} finally {
		prompt.reader.close();
	}
});

test("Property: parseDarwinSystemProxy extracts HTTP/HTTPS/NO_PROXY safely and always preserves loopback bypass", () => {
	const parsed = parseDarwinSystemProxy(`
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : *.local
    2 : <local>
    3 : *.internal.example
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : ::1
}
`);
	assert.equal(parsed.httpProxy, "http://127.0.0.1:7897");
	assert.equal(parsed.httpsProxy, "http://[::1]:7897");
	assert.ok(parsed.noProxy);
	const noProxyEntries = parsed.noProxy.split(",");
	assert.ok(noProxyEntries.includes("localhost"));
	assert.ok(noProxyEntries.includes("127.0.0.1"));
	assert.ok(noProxyEntries.includes("::1"));
	assert.ok(noProxyEntries.includes("*.local"));
	assert.ok(noProxyEntries.includes("*.internal.example"));
	assert.equal(noProxyEntries.includes("<local>"), false);

	const disabled = parseDarwinSystemProxy(`
<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
}
`);
	assert.deepEqual(disabled, { httpProxy: null, httpsProxy: null, noProxy: null });
});

test("property: filterEnv wildcard totality, multiline '*' annihilation, default secret exclusion, and policy lattice", () => {
	const rand = createPrng(0x511e11);
	const alphabet = ["a", "z", "0", "*", "?", "[", "]", "!", "^", "-", "\\", "\n", "\r", "(", ")", "+", "$", "秘"];
	const sampleEnv: Record<string, string> = {
		PATH: "/usr/bin",
		HOME: "/Users/dev",
		MY_SECRET_VAL: "s1",
		"AWS_SECRET\nACCESS_KEY": "s2",
		"API\rTOKEN": "s3",
		"PRIVATE\u2028KEY": "s4",
		PLAIN_FLAG: "ok",
	};

	for (let trial = 0; trial < 800; trial += 1) {
		const len = Math.floor(rand() * 14);
		let pat = "";
		for (let i = 0; i < len; i += 1) pat += pick(rand, alphabet);
		const filtered = filterEnv(sampleEnv, { inherit: "all", exclude: [pat] });
		assert.equal(typeof filtered, "object");
	}

	assert.deepEqual(filterEnv(sampleEnv, { inherit: "all", exclude: ["*"] }), {});

	const defaultFiltered = filterEnv(sampleEnv, {
		inherit: "all",
		ignore_default_excludes: false,
		set: { EXPLICIT_TOKEN: "allowed-by-set" },
	});
	assert.equal("MY_SECRET_VAL" in defaultFiltered, false);
	assert.equal("AWS_SECRET\nACCESS_KEY" in defaultFiltered, false);
	assert.equal("API\rTOKEN" in defaultFiltered, false);
	assert.equal("PRIVATE\u2028KEY" in defaultFiltered, false);
	assert.equal(defaultFiltered["PLAIN_FLAG"], "ok");
	assert.equal(defaultFiltered["EXPLICIT_TOKEN"], "allowed-by-set");
	assert.deepEqual(filterEnv(sampleEnv, { inherit: "none" }), {});
});

test("property: cross-provider transcript conversion, Anthropic ID bijection, Gemini tool names, Chat image unwrap, and pairCalls idempotence", () => {
	// 1. Anthropic tool_use.id bijection under pre-image SHA-256 collision & arbitrary call IDs
	const rawCollision = "a:1";
	const validPreCollision = `a_1_${createHash("sha256").update(rawCollision).digest("hex").slice(0, 12)}`;
	const rand = createPrng(0xc0111de);
	const callIds = [validPreCollision, rawCollision, "call:view:1", "tool/with spaces/🚀", "x".repeat(120)];
	for (let i = 0; i < 40; i += 1) {
		callIds.push(`id:${i}:${Math.floor(rand() * 1000)}`);
	}
	const respItems: JsonObject[] = callIds.flatMap((cid, idx) => [
		{ type: "function_call", call_id: cid, name: idx % 2 === 0 ? "bash" : "view_image", arguments: '{"command":"true"}' },
		{ type: "function_call_output", call_id: cid, output: `out-${idx}` },
	]);
	const anth = responsesToAnthropic(respItems);
	const useIds: string[] = [];
	const resIds: string[] = [];
	for (const msg of anth) {
		const content = msg["content"];
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
			if (block["type"] === "tool_use" && typeof block["id"] === "string") useIds.push(block["id"]);
			if (block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") resIds.push(block["tool_use_id"]);
		}
	}
	assert.equal(useIds.length, callIds.length);
	assert.equal(new Set(useIds).size, callIds.length, "Distinct call_ids must map to distinct Anthropic tool_use.ids");
	assert.deepEqual(resIds, useIds);
	for (const id of useIds) assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/);

	// 2. Gemini functionResponse.name conservation across non-bash tools
	const gem = responsesToGemini(respItems.slice(0, 8));
	for (const msg of gem) {
		const parts = msg["parts"];
		if (!Array.isArray(parts)) continue;
		const namesById = new Map<string, string>();
		for (const p of parts) {
			if (typeof p !== "object" || p === null || Array.isArray(p)) continue;
			const fc = p["functionCall"];
			if (typeof fc === "object" && fc !== null && !Array.isArray(fc)) {
				namesById.set(String(fc["id"]), String(fc["name"]));
			}
		}
		for (const [id, name] of namesById) {
			const idx = callIds.indexOf(id);
			if (idx >= 0) assert.equal(name, idx % 2 === 0 ? "bash" : "view_image");
		}
	}
	const roundTripped = convertTranscript(gem, "gemini", "openai-responses");
	const rtOutputs = roundTripped.filter((it) => it["type"] === "function_call_output");
	assert.equal(rtOutputs.length, 4);

	// 3. normalizeChatImages idempotence on arbitrarily nested image_url wrappers
	const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=";
	const nestedChat: JsonObject[] = [
		{
			role: "user",
			content: [
				{ type: "text", text: "inspect" },
				{ type: "image_url", image_url: { image_url: { url: dataUrl, detail: "high" } } },
				{ type: "input_image", image_url: dataUrl },
			],
		},
	];
	const normOnce = normalizeChatImages(nestedChat);
	const normTwice = normalizeChatImages(normOnce);
	assert.deepEqual(normTwice, normOnce, "normalizeChatImages must be idempotent");

	// 4. pairCalls closure (openCalls === []) and idempotence across all 5 providers
	const providers: readonly ProviderName[] = ["openai-responses", "openai-chat", "copilot", "anthropic", "gemini"];
	for (const pName of providers) {
		const provider = getProvider(pName);
		const broken: JsonObject[] =
			pName === "openai-responses"
				? [{ type: "function_call", call_id: "", name: "bash", arguments: "{}" }, { type: "function_call", call_id: "c2", name: "view_image", arguments: "{}" }]
				: pName === "anthropic"
					? [{ role: "assistant", content: [{ type: "tool_use", id: "", name: "bash", input: {} }, { type: "tool_use", id: "t2", name: "view_image", input: {} }] }]
					: pName === "gemini"
						? [{ role: "model", parts: [{ functionCall: { id: "", name: "bash", args: {} } }, { functionCall: { args: {} } }] }]
						: [{ role: "assistant", content: "", tool_calls: [{ id: "", type: "function", function: { name: "bash", arguments: "{}" } }] }];
		const openBefore = provider.openCalls(broken);
		assert.ok(openBefore.length >= 1);
		const added = provider.pairCalls(broken, "[interrupted]");
		assert.equal(added, openBefore.length);
		assert.deepEqual(provider.openCalls(broken), []);
		const snap = structuredClone(broken);
		assert.equal(provider.pairCalls(broken, "[interrupted]"), 0);
		assert.deepEqual(broken, snap);
	}
});

test("Gemini interruption repair and compaction agree on missing, empty and explicit tool IDs", () => {
	const provider = getProvider("gemini");
	const responses = getProvider("openai-responses");
	for (const [call, id] of [
		[{ id: "", name: "view_image" }, "view_image"],
		[{}, "bash"],
		[{ name: "bash" }, "bash"],
		[{ id: "tool-123", name: "view_image" }, "tool-123"],
	] as const) {
		const next = { role: "user", parts: [{ text: "Continue" }] };
		const items: JsonObject[] = [
			{ role: "user", parts: [{ text: "Inspect" }] },
			{ role: "model", parts: [{ functionCall: { ...call, args: {} } }] },
			next,
		];
		assert.equal(prepareCompaction(items, 1), null);
		const converted = convertTranscript(items, "gemini", "openai-responses");
		assert.deepEqual(responses.openCalls(converted), [id]);
		assert.equal(responses.pairCalls(converted, "[interrupted]"), 1);
		assert.equal(provider.pairCalls(items, "[interrupted]"), 1);
		assert.deepEqual(provider.openCalls(items), []);
		assert.deepEqual(prepareCompaction(items, 1)?.kept, [next]);
		assert.deepEqual(convertTranscript(items, "gemini", "openai-responses"), converted);
	}
});

test("property: prepareCompaction closure, fingerprintJson key-order invariance, overflow vs 429 discrimination, and 422 rollback guard", () => {
	// 1. Concurrent fallback call IDs never orphan a tool result in kept
	const items: JsonObject[] = [
		{ role: "user", parts: [{ text: `Task ${"a".repeat(500)}` }] },
		{
			role: "model",
			parts: [
				{ functionCall: { name: "bash", args: { command: "echo 1" } } },
				{ functionCall: { name: "bash", args: { command: "echo 2" } } },
			],
		},
		{ role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "1" } } }] },
		{ role: "user", parts: [{ text: `Mid-batch note ${"b".repeat(250)}` }] },
		{ role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "2" } } }] },
		{ role: "model", parts: [{ text: "Completed." }] },
	];
	for (const keepTokens of [1, 20, 50, 120, 500]) {
		const plan = prepareCompaction(items, keepTokens);
		if (!plan) continue;
		assert.deepEqual([...plan.history, ...plan.prefix, ...plan.kept], items);
		let openCalls = 0;
		for (const it of plan.kept) {
			const parts = it["parts"];
			if (!Array.isArray(parts)) continue;
			for (const p of parts) {
				if (typeof p !== "object" || p === null || Array.isArray(p)) continue;
				if (p["functionCall"]) openCalls += 1;
				if (p["functionResponse"]) {
					assert.ok(openCalls > 0, `Orphaned functionResponse at keepTokens=${keepTokens}`);
					openCalls -= 1;
				}
			}
		}
	}

	// 2. Recursive key-permutation invariance of fingerprintJson
	const rand = createPrng(0xf196e7);
	function permuteKeys(val: JsonValue): JsonValue {
		if (Array.isArray(val)) return val.map(permuteKeys);
		if (typeof val === "object" && val !== null) {
			const entries = Object.entries(val);
			for (let i = entries.length - 1; i > 0; i -= 1) {
				const j = Math.floor(rand() * (i + 1));
				const tmp = entries[i]!;
				entries[i] = entries[j]!;
				entries[j] = tmp;
			}
			const out: Record<string, JsonValue> = {};
			for (const [k, v] of entries) {
				if (v !== undefined) out[k] = permuteKeys(v);
			}
			return out;
		}
		return val;
	}
	const baseObj: JsonValue = { alpha: 1, beta: { x: "中文", y: [1, { k2: true, k1: false }], z: null }, gamma: "ok" };
	const baseHash = fingerprintJson(baseObj);
	for (let i = 0; i < 100; i += 1) {
		const permuted = permuteKeys(baseObj);
		assert.equal(fingerprintJson(permuted), baseHash);
		assert.equal(matchesFingerprint(permuted, baseHash), true);
	}

	// 3. Rate-limit bodies NEVER classify as fatal context overflow even when mentioning token limits
	for (const ratePhrase of ["Rate limit reached for token limit", "Too many requests: exceeded model token limit", "Request throttled due to maximum prompt length"]) {
		assert.equal(isContextOverflowError(429, null, ratePhrase), false);
		assert.equal(isContextOverflowError(400, "context_length_exceeded", ratePhrase), false);
	}
	assert.equal(isContextOverflowError(413, null, "Payload too large"), true);
	assert.equal(isContextOverflowError(400, "context_length_exceeded", "context window exceeded"), true);

	// 4. 422 schema errors on tools/reasoning_effort/size do NOT reject user transcript edits
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"tools[0]: missing field `name`"}}')), false);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"reasoning_effort: invalid value"}}')), false);
	assert.equal(rejectsTranscriptEdit(new ModelError(422, '{"error":{"message":"messages[1].content: missing field `url`"}}')), true);
});

test("property: loadBatchCheckpoint recovers exact committed WAL prefix across every byte truncation offset", () => {
	const dir = mkdtempSync(join(tmpdir(), "freehand-prop-wal-"));
	try {
		const cpFile = join(dir, BATCH_CHECKPOINT_FILENAME);
		const meta = {
			turn: 2,
			model_calls: 2,
			input_tokens: 100,
			cached_tokens: 20,
			cache_write_tokens: 10,
			output_tokens: 30,
			reasoning_tokens: 5,
			cost_usd: 0.02,
			cost_known: true,
			last_context_tokens: 100,
			model_latency_s: 0.5,
			tool_calls: 0,
			bash_calls: 0,
		};
		writeBatchCheckpointStart(cpFile, {
			v: 1,
			kind: "batch_start",
			batch_id: "wal-prop",
			provider: "openai-responses",
			base_transcript_sha: "b".repeat(64),
			prefix_items: [],
			digest_items: [{ type: "function_call", call_id: "c1", name: "bash", arguments: "{}" }],
			call_ids: ["c1", "c2"],
			notes: [],
			meta,
		});
		appendBatchCheckpointResult(cpFile, {
			v: 1,
			kind: "tool_result",
			batch_id: "wal-prop",
			call_id: "c1",
			item: { type: "function_call_output", call_id: "c1", output: "多字节输出-1-🚀" },
			tool_calls: 1,
			bash_calls: 1,
		});
		appendBatchCheckpointResult(cpFile, {
			v: 1,
			kind: "tool_result",
			batch_id: "wal-prop",
			call_id: "c2",
			item: { type: "function_call_output", call_id: "c2", output: "多字节输出-2-🌲" },
			tool_calls: 2,
			bash_calls: 2,
		});
		const fullBytes = readFileSync(cpFile);
		const commits: number[] = [];
		for (let i = 0; i < fullBytes.length; i += 1) {
			if (fullBytes[i] === 0x0a) commits.push(i + 1);
		}
		assert.equal(commits.length, 3);

		const probeFile = join(dir, "probe.jsonl");
		for (let cut = 0; cut <= fullBytes.length; cut += 1) {
			writeFileSync(probeFile, fullBytes);
			truncateSync(probeFile, cut);
			const loaded = loadBatchCheckpoint(probeFile, { chunkBytes: 19 });
			if (cut < commits[0]!) {
				assert.notEqual(loaded.status, "ok");
			} else {
				assert.equal(loaded.status, "ok");
				const expectedCount = cut >= commits[2]! ? 2 : cut >= commits[1]! ? 1 : 0;
				assert.equal(loaded.checkpoint.results.length, expectedCount);
				assert.equal(loaded.truncatedTail, !commits.includes(cut));
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("property: credential endpoint scoping, proxy NO_PROXY algebra, and sticky unknown-cost monoid laws", () => {
	// 1. Endpoint key isolation across all 5 providers
	const canonical: Readonly<Record<ProviderName, string>> = {
		"openai-responses": "https://api.openai.com/v1",
		"openai-chat": "https://api.openai.com/v1",
		anthropic: "https://api.anthropic.com",
		gemini: "https://generativelanguage.googleapis.com/v1beta",
		copilot: "https://api.githubcopilot.com",
	};
	const foreign = [
		"http://api.openai.com/v1",
		"https://api.openai.com:8443/v1",
		"https://sub.api.openai.com/v1",
		"https://api.openai.com.attacker.test/v1",
		"http://api.anthropic.com",
		"https://api.anthropic.com:9443",
		"http://127.0.0.1:11434/v1",
	];
	for (const [provider, good] of Object.entries(canonical) as ReadonlyArray<readonly [ProviderName, string]>) {
		const defKey = resolveProviderKeyEnv({ provider, api_base: "" });
		assert.ok(defKey);
		assert.equal(resolveProviderKeyEnv({ provider, api_base: good }), defKey);
		for (const bad of foreign) {
			assert.equal(resolveProviderKeyEnv({ provider, api_base: bad }), null);
			assert.equal(needsScopedKey(defKey, { provider, api_base: bad }), true);
		}
	}
	assert.notEqual(cloudProfileKeyName("FHT_CLOUD_KEY", "team-a"), cloudProfileKeyName("FHT_CLOUD_KEY", "team_a"));

	// 2. NO_PROXY IPv4/IPv6 CIDR, port, and domain suffix separation
	assert.equal(shouldBypassProxy(new URL("https://[0:0:0:0:0:0:0:1]:8443/v1"), { NO_PROXY: "::1" }), true);
	assert.equal(shouldBypassProxy(new URL("https://[::1]:8443/v1"), { NO_PROXY: "[::1]:443" }), false);
	assert.equal(shouldBypassProxy(new URL("https://192.168.42.9/v1"), { NO_PROXY: "192.168.0.0/16" }), true);
	assert.equal(shouldBypassProxy(new URL("https://192.169.0.1/v1"), { NO_PROXY: "192.168.0.0/16" }), false);
	assert.equal(shouldBypassProxy(new URL("https://evil-example.com/v1"), { NO_PROXY: "example.com,.example.com" }), false);

	// 3. Pricing monotonicity, long-context tier step, and persisted unknown-cost normalization
	const rand = createPrng(0xc057);
	for (let i = 0; i < 200; i += 1) {
		const inp1 = Math.floor(rand() * 100_000);
		const inp2 = inp1 + Math.floor(rand() * 50_000);
		const out1 = Math.floor(rand() * 10_000);
		const out2 = out1 + Math.floor(rand() * 5_000);
		const c1 = computeUsageCost({
			model: "gpt-6.2-sol",
			overridePricing: null,
			usage: { input_tokens: inp1, output_tokens: out1, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
		});
		const c2 = computeUsageCost({
			model: "gpt-6.2-sol",
			overridePricing: null,
			usage: { input_tokens: inp2, output_tokens: out2, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
		});
		assert.equal(c1.known, true);
		assert.ok(c1.costUsd >= 0 && c2.costUsd >= c1.costUsd);
	}
	const belowLong = computeUsageCost({
		model: "gpt-6.2-sol",
		overridePricing: null,
		usage: { input_tokens: LONG_CONTEXT_ABOVE, output_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
	});
	const aboveLong = computeUsageCost({
		model: "gpt-6.2-sol",
		overridePricing: null,
		usage: { input_tokens: LONG_CONTEXT_ABOVE + 1, output_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
	});
	assert.ok(aboveLong.costUsd > belowLong.costUsd * 1.9, "Long-context tier must step up above LONG_CONTEXT_ABOVE");
	assert.equal(
		computeUsageCost({
			model: "unlisted-custom-gateway-model",
			overridePricing: null,
			usage: { input_tokens: 500, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
		}).known,
		false,
	);
	assert.equal(normalizePersistedCost({ cost_usd: 1.25, cost_known: false, model_calls: 3 }).costKnown, false);
	assert.equal(normalizePersistedCost({ cost_known: null, model_calls: 1 }).costKnown, false);
	assert.equal(normalizePersistedCost({ cost_usd: 0, cost_known: null, model_calls: 0 }).costKnown, true);
});

test("property: alignMessageRecords exhaustive brute-force equivalence, recordMatchesUser context/4000-char/image laws, and bare-list transcript normalization", () => {
	function bruteForceAlign(n: number, m: number, mat: readonly (readonly boolean[])[]) {
		const all: Array<ReadonlyArray<readonly [number, number]>> = [];
		const dfs = (uStart: number, rStart: number, cur: ReadonlyArray<readonly [number, number]>) => {
			all.push(cur);
			for (let u = uStart; u < n; u += 1) {
				for (let r = rStart; r < m; r += 1) {
					if (mat[u]![r]) dfs(u + 1, r + 1, [...cur, [u, r] as const]);
				}
			}
		};
		dfs(0, 0, []);
		let maxLen = 0;
		for (const x of all) if (x.length > maxLen) maxLen = x.length;
		const opt = all.filter((x) => x.length === maxLen);
		return Array.from({ length: n }, (_, u) => {
			const recs = new Set<number>();
			let skipped = false;
			for (const matching of opt) {
				const hit = matching.find(([uu]) => uu === u);
				if (hit) recs.add(hit[1]);
				else skipped = true;
			}
			if (recs.size === 0) return { recordIndex: null, ambiguous: false };
			if (skipped || recs.size > 1) return { recordIndex: null, ambiguous: true };
			return { recordIndex: [...recs][0]!, ambiguous: false };
		});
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
					matches: (uObj, rObj) => mat[Number((uObj.text ?? "u0").slice(1))]![Number(rObj.text.slice(1))]!,
				});
				const expected = bruteForceAlign(n, m, mat);
				for (let u = 0; u < n; u += 1) {
					assert.equal(actual.users[u]!.recordIndex, expected[u]!.recordIndex);
					assert.equal(actual.users[u]!.ambiguous, expected[u]!.ambiguous);
				}
			}
		}
	}

	// Raw <context> prefix and 4000-char record truncation invariants
	const longPrompt = `Fix bug: ${"x".repeat(4500)}`;
	const withCtx = `<context>\nWorking directory: /app\n</context>\n\n${longPrompt}`;
	assert.equal(recordMatchesUser({ rawText: withCtx, images: 1 }, { text: longPrompt.slice(0, 4000), pictures: ["0001.png"] }), true);
	assert.equal(recordMatchesUser({ rawText: withCtx, images: 0 }, { text: longPrompt.slice(0, 4000), pictures: ["0001.png"] }), false);

	// Bare-list vs wrapped transcript normalization
	const sampleItems: JsonObject[] = [{ role: "user", content: "hi" }];
	assert.deepEqual(normalizeTranscriptItems(sampleItems), sampleItems);
	assert.deepEqual(normalizeTranscriptItems({ items: sampleItems }), sampleItems);
	assert.equal(normalizeTranscriptItems([123], { strict: true }), null);
	assert.deepEqual(normalizeTranscriptItems([sampleItems[0], 123]), sampleItems);
});

test("session summaries isolate nested metadata and refresh when files appear, change or disappear", (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-session-summary-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const dir = join(home, "sessions", "one");
	assert.deepEqual(allSessions(home), []);
	assert.equal(findSession("one", home), null);
	mkdirSync(join(dir, ".state"), { recursive: true });
	assert.equal(sessionInfo(dir), null);
	writeFileSync(join(dir, "session.json"), "{}");
	assert.equal(sessionInfo(dir)?.title, "");
	assert.deepEqual(allSessions(home), []);

	const meta = { turn: 1, usage: { buckets: [{ tokens: 17 }] } };
	const metaFile = join(dir, ".state", "meta.json");
	writeFileSync(metaFile, JSON.stringify(meta));
	const transcript = join(dir, "transcript.json");
	writeFileSync(transcript, JSON.stringify({ items: [
		{ role: "user", content: "First question" },
		{ role: "assistant", content: "x".repeat(40_000) },
	] }));
	for (let i = 0; i < 2; i += 1) {
		const info = sessionInfo(dir);
		assert.ok(info);
		assert.equal(info.title, "First question");
		assert.deepEqual(info.meta, meta);
		const bucket = info.meta.usage.buckets[0];
		assert.ok(bucket);
		bucket.tokens = 123;
	}
	assert.deepEqual(allSessions(home)[0]?.meta, meta);
	writeFileSync(transcript, JSON.stringify([{ role: "user", content: "Edited" }]));
	assert.equal(sessionInfo(dir)?.title, "Edited");
	rmSync(transcript);
	assert.equal(sessionInfo(dir)?.title, "");
	rmSync(metaFile);
	assert.deepEqual(allSessions(home), []);
});

test("an inaccessible session entry degrades independently and recovers after access returns", (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs POSIX permission checks");
	const home = mkdtempSync(join(tmpdir(), "fht-session-permission-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const dir = join(home, "sessions", "one");
	const state = join(dir, ".state");
	const sibling = join(home, "sessions", "two");
	mkdirSync(state, { recursive: true });
	mkdirSync(sibling);
	for (const path of [dir, sibling]) {
		writeFileSync(join(path, "session.json"), "{}");
		writeFileSync(join(path, "messages.json"), '[{"time":1}]');
	}
	writeFileSync(join(state, "meta.json"), '{"turn":7}');
	writeFileSync(join(dir, "transcript.json"), '[{"role":"user","content":"Visible"}]');
	assert.equal(sessionInfo(dir)?.turns, 7);
	chmodSync(state, 0);
	try {
		assert.deepEqual(sessionInfo(dir)?.meta, {});
		assert.equal(allSessions(home).length, 2);
	} finally {
		chmodSync(state, 0o700);
	}
	assert.equal(sessionInfo(dir)?.turns, 7);
	chmodSync(dir, 0);
	try {
		assert.equal(firstUserText(dir), "");
		assert.equal(sessionInfo(dir), null);
		assert.deepEqual(allSessions(home).map((row) => row.id), ["two"]);
	} finally {
		chmodSync(dir, 0o700);
	}
	assert.equal(firstUserText(dir), "Visible");
	assert.equal(allSessions(home).length, 2);
});

test("property: skill project-override disablement, semver total-order axioms, release URL guards, and editor line bounds", () => {
	// 1. Project skill overriding home skill with disable-model-invocation: true suppresses model invocation
	const root = mkdtempSync(join(tmpdir(), "freehand-prop-skills-"));
	try {
		const homeDir = join(root, "home");
		const projectDir = join(root, "proj");
		mkdirSync(join(homeDir, "skills", "deploy"), { recursive: true });
		mkdirSync(join(projectDir, ".git"), { recursive: true });
		mkdirSync(join(projectDir, ".agents", "skills", "deploy"), { recursive: true });
		writeFileSync(join(homeDir, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: home deploy\n---\n");
		writeFileSync(
			join(projectDir, ".agents", "skills", "deploy", "SKILL.md"),
			"---\nname: deploy\ndescription: project deploy\ndisable-model-invocation: true\n---\n",
		);
		const all = discoverSkills(projectDir, { project: true, homeDir });
		assert.equal(all.length, 1);
		assert.equal(all[0]?.description, "project deploy");
		assert.equal(all[0]?.modelInvocation, false);
		assert.equal(buildContextBlock(projectDir, { project: true, homeDir }).includes("deploy"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	// 2. Semver total-order axioms (reflexivity, antisymmetry, transitivity, prerelease < release, numeric comparison)
	const rawVersions = [
		"0.0.1-alpha.1",
		"0.0.1-alpha.2",
		"0.0.1-alpha.10",
		"0.0.1-beta",
		"0.0.1",
		"0.1.9",
		"0.1.10-rc.1+build.42",
		"0.1.10",
		"1.0.0-0",
		"1.0.0",
		"2.10.3",
	];
	const parsed = rawVersions.map((v) => {
		const sv = parseSemver(v);
		assert.ok(sv, `Expected valid semver for ${v}`);
		return sv;
	});
	for (let i = 0; i < parsed.length; i += 1) {
		assert.equal(compareSemver(parsed[i]!, parsed[i]!), 0);
		for (let j = i + 1; j < parsed.length; j += 1) {
			assert.equal(compareSemver(parsed[i]!, parsed[j]!), -1, `${parsed[i]!.raw} must be < ${parsed[j]!.raw}`);
			assert.equal(compareSemver(parsed[j]!, parsed[i]!), 1);
			for (let k = j + 1; k < parsed.length; k += 1) {
				assert.equal(compareSemver(parsed[i]!, parsed[k]!), -1);
			}
		}
	}
	for (const bad of ["", "01.1.0", "1.02.0", "1.0", "1.0.0-", "1.0.0+", "1.0.0+a+b", "1.0.0\n"]) {
		assert.equal(parseSemver(bad), null);
	}
	assert.equal(isAllowedReleaseUrl("https://github.com/dancvv/freehand-ts/releases/download/v0.1.10/FreeHandTS.dmg"), true);
	assert.equal(isAllowedReleaseUrl("https://user:pass@github.com/dancvv/freehand-ts/releases/download/v0.1.10/a.dmg"), false);
	assert.equal(isAllowedReleaseUrl("https://github.com/dancvv/freehand-ts/releases/download/v0.1.10/a.dmg?token=1"), false);
	assert.equal(isAllowedReleaseUrl("https://evil.github.com/dancvv/freehand-ts/releases/download/v0.1.10/a.dmg"), false);

	// 3. External editor line argument clamping
	assert.deepEqual(buildExternalEditorArgs("zed", "/app/a.ts", { isFile: true, line: -5 }), ["/app/a.ts:1"]);
	assert.deepEqual(buildExternalEditorArgs("code", "/app/a.ts", { isFile: true, line: 99_999_999 }), [
		"--reuse-window",
		"--goto",
		"/app/a.ts:10000000",
	]);
});

test("property: TUI cellWidth/fitCells/wrapCjkText bounds, PlainRefSpan edits, and ACP MIME/auth/framing laws", async () => {
	// 1. TUI fitCells, padCells, and wrapCjkText strict width bounds
	const rand = createPrng(0x701c11);
	const pieces = [" ", "     ", "\t\t\t", "          ", "word", "中文段落折行属性验证", "（括号）", "，。！？", "👨‍👩‍👧", "e\u0301", "z".repeat(35)];
	for (let trial = 0; trial < 400; trial += 1) {
		let text = "";
		const count = 1 + Math.floor(rand() * 7);
		for (let i = 0; i < count; i += 1) text += pick(rand, pieces);
		const width = 8 + Math.floor(rand() * 24);
		const fitted = fitCells(text, width);
		assert.ok(cellWidth(fitted) <= width);
		assert.equal(fitted.endsWith("\u200d…"), false);
		const padded = padCells(fitted, width);
		assert.equal(cellWidth(padded), width);
		for (const row of wrapCjkText(text, width)) {
			assert.ok(cellWidth(row) <= width, `Row ${JSON.stringify(row)} exceeded width ${width}`);
		}
	}

	// 2. TerminalPrompt PlainRefSpan integrity across insert, prependBlock, and subprompt park/unpark
	const input = new PassThrough() as unknown as ReadStream;
	Object.assign(input, { isTTY: true, isRaw: false, setRawMode: () => input });
	const output = new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as WriteStream;
	Object.assign(output, { isTTY: true, columns: 100 });
	const prompt = new TerminalPrompt(input, output);
	prompt.start();
	try {
		prompt.insert("@src/index.ts ", 0, { plainRefs: [{ start: 0, end: 13, text: "@src/index.ts" }] });
		prompt.insert("check ", 0);
		prompt.prependBlock("> quoted context", [{ start: 2, end: 8, text: "quoted" }]);
		prompt.setSubprompt("Password:", true);
		prompt.insert("secret-typed");
		prompt.setSubprompt(null);
		const draftPromise = new Promise<ReturnType<typeof prompt.submittedDraft>>((resolve) => {
			prompt.reader.once("line", (line) => {
				resolve(prompt.submittedDraft(line));
			});
		});
		(input as unknown as PassThrough).write(Buffer.from("\r"));
		const draft = await draftPromise;
		assert.ok(draft.plainRefs.length >= 2);
		for (const span of draft.plainRefs) {
			assert.ok(span.start >= 0 && span.start < span.end && span.end <= draft.text.length);
			assert.equal(draft.text.slice(span.start, span.end), span.text);
		}
	} finally {
		prompt.reader.close();
	}

	// 3. ACP MIME case-insensitivity, binary blob guard, bash exit code parser, and auth-required (-32000) mapping
	const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=";
	for (const mime of ["image/png", "IMAGE/PNG", " Image/Png ; charset=binary "]) {
		const a = convertAcpPromptBlocks([{ type: "image", data: png1x1, mimeType: mime }]);
		const b = convertAcpPromptBlocks([{ type: "resource", resource: { blob: png1x1, mimeType: mime } }]);
		assert.equal(a.images.length, 1);
		assert.deepEqual(a.images, b.images);
	}
	assert.throws(
		() => convertAcpPromptBlocks([{ type: "image", data: png1x1, mimeType: "image/jpeg" }]),
		(err: unknown) => err instanceof AcpError && err.code === JSONRPC_INVALID_PARAMS,
	);
	assert.equal(decodeUtf8ResourceBlob(Buffer.from("hello\0world").toString("base64"), "text/plain"), null);
	assert.equal(decodeUtf8ResourceBlob(Buffer.from("hello", "utf8").toString("base64"), "application/pdf"), null);
	assert.equal(parseJsonRpcMessage('{"jsonrpc":"2.0","method":"notify","params":123}').kind, "notification");
	assert.equal(parseBashExitCode("out\n[exit 42, 0.12s]").exitCode, 42);
	assert.equal(parseBashExitCode("out\n[killed by SIGTERM]").signal, "SIGTERM");

	// Verify runAcpServer protocol state machine rejects pre-initialize requests cleanly
	const acpIn = new PassThrough();
	const acpLines: string[] = [];
	const acpOut = new Writable({
		write(chunk, _enc, cb) {
			acpLines.push(Buffer.from(chunk).toString("utf8"));
			cb();
		},
	});
	const acpErr = new Writable({ write(_c, _e, cb) { cb(); } });
	const serverPromise = runAcpServer({
		stdin: acpIn,
		stdout: acpOut,
		stderr: acpErr,
		cwd: process.cwd(),
		homeDir: mkdtempSync(join(tmpdir(), "freehand-acp-prop-")),
	});
	acpIn.write('{"jsonrpc":"2.0","id":1,"method":"authenticate","params":{"methodId":"x"}}\n');
	acpIn.end();
	await serverPromise;
	const resp = JSON.parse(acpLines.join("").trim()) as JsonObject;
	assert.equal((resp["error"] as JsonObject)?.["code"], -32600);
});

test("property: Snapshots 3-way line-aware merge commutes on disjoint hunks and inverts force restore via putBack", async () => {
	const root = mkdtempSync(join(tmpdir(), "freehand-prop-snap3-"));
	try {
		const homeDir = join(root, "home");
		const sessionDir = join(root, "session");
		const workdir = join(root, "work");
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(workdir, { recursive: true });
		const file = join(workdir, "module.ts");
		writeFileSync(file, ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n") + "\n");

		const snaps = new Snapshots({ sessionDir, workdir, homeDir });
		const c1 = await snaps.checkpoint("turn 1");
		assert.ok(c1);
		writeFileSync(file, ["const a = 100;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 5;"].join("\n") + "\n");
		await snaps.finishTurn(c1, true);

		// Disjoint user edit on line 5 commutes with reverting agent edit on line 1
		writeFileSync(file, ["const a = 100;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 500;"].join("\n") + "\n");
		await snaps.restoreTo(c1);
		assert.equal(
			readFileSync(file, "utf8"),
			["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 500;"].join("\n") + "\n",
		);

		// Overlapping edit conflicts without force, and force + putBack restores exact user bytes
		const c2 = await snaps.checkpoint("turn 2");
		assert.ok(c2);
		writeFileSync(file, ["const a = 200;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 500;"].join("\n") + "\n");
		await snaps.finishTurn(c2, true);
		const userConflict = ["const a = 999;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 500;"].join("\n") + "\n";
		writeFileSync(file, userConflict);

		await assert.rejects(() => snaps.restoreTo(c2), SnapshotConflict);
		await snaps.restoreTo(c2, { force: true });
		assert.equal(
			readFileSync(file, "utf8"),
			["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "const e = 500;"].join("\n") + "\n",
		);
		await snaps.putBack();
		assert.equal(readFileSync(file, "utf8"), userConflict);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
