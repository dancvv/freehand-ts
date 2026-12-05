import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import type { ReadStream, WriteStream } from "node:tty";
import {
	stripTerminalReplies,
	TerminalInputDecoder,
	TerminalPrompt,
	validateEditorCommand,
} from "../../packages/cli/dist/terminal.js";
import { parseDarwinSystemProxy } from "@freehandts/core";
import { listWorkspaceDirectory, previewWorkspaceFile, workspacesOverlap } from "@freehandts/host";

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
