import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveSystemGitBinary, sessionUiDirectory } from "@freehandts/host";
import { AttentionStore } from "../dist/attention.js";
import {
	formatFilesForModel,
	MAX_FILE_ATTACHMENTS,
	mergeFileAttachments,
	parseFileAttachment,
	splitMessageFiles,
} from "../dist/composer-files-format.js";
import { inspectPickedFile, invalidateComposerFileIndex, searchComposerFiles } from "../dist/composer-files-main.js";
import { continueComposerList, resolvePromptEnter } from "../dist/composer-keymap.js";
import { readDraft, saveDraft, takeWindowDraft } from "../dist/composer-store.js";
import { findLiteralMatches, stepMatchIndex } from "../dist/conversation-find.js";
import { planGitPush, resolvePushTarget, validateExternalHttpsUrl, webUrlForRemote } from "../dist/git-workbench-core.js";
import { validateCloneUrl } from "../dist/ipc-schema.js";
import {
	formatQuoteBlock,
	insertQuoteIntoDraft,
	LocalQuoteStore,
	removeQuoteFromDraft,
} from "../dist/quote-draft.js";
import { reconcileSessionFollowUps } from "../dist/window-state.js";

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

test("property: AttentionStore state machine preserves blocked errors on focus, ordering, and counts", () => {
	const rand = createPrng(0xa77e11);
	const sessionIds = ["s1", "s2", "s3", "s4", "s5"];

	for (let trial = 0; trial < 200; trial += 1) {
		const store = new AttentionStore(undefined, 0);
		const running = new Set();
		const phases = new Map();
		let focusedSession = null;
		let windowFocused = true;

		for (let step = 0; step < 30; step += 1) {
			const op = Math.floor(rand() * 5);
			const sid = pick(rand, sessionIds);

			if (op === 0) {
				if (rand() < 0.5) {
					running.add(sid);
					phases.set(sid, pick(rand, ["Thinking", "Running bash", "Calling model"]));
				} else {
					running.delete(sid);
					phases.delete(sid);
				}
				store.syncRunning(new Set(running), new Map(phases));
			} else if (op === 1) {
				running.delete(sid);
				store.syncRunning(new Set(running), new Map(phases));
				const kind = Math.floor(rand() * 3);
				if (kind === 0) store.recordSettled(sid, { error: "HTTP 429 rate limit", stopped: false });
				else if (kind === 1) store.recordSettled(sid, { error: null, stopped: true });
				else store.recordSettled(sid, { error: null, stopped: false });
			} else if (op === 2) {
				const beforeState = store.stateOf(sid);
				focusedSession = rand() < 0.2 ? null : sid;
				windowFocused = rand() < 0.7;
				store.setViewportFocus(focusedSession, windowFocused);
				// Formal invariant: focusing a window must NEVER silently clear a blocked error.
				if (beforeState === "blocked" && focusedSession === sid) {
					assert.equal(
						store.stateOf(sid),
						"blocked",
						`Trial ${trial} step ${step}: passive focus wiped blocked state for ${sid}`,
					);
				}
			} else if (op === 3) {
				const beforeState = store.stateOf(sid);
				store.acknowledge(sid);
				// Formal invariant: acknowledge must NEVER erase a working session.
				if (beforeState === "working") {
					assert.equal(store.stateOf(sid), "working");
				}
			} else {
				store.setTitles(sessionIds.map((id) => ({ id, title: `Title-${id}-${step}` })));
			}

			// Global structural invariants after every single step.
			const summary = store.summary();
			assert.equal(summary.blocked + summary.working + summary.done, summary.entries.length);
			const prio = { blocked: 0, working: 1, done: 2 };
			for (let i = 1; i < summary.entries.length; i += 1) {
				assert.ok(
					prio[summary.entries[i - 1].state] <= prio[summary.entries[i].state],
					"Attention entries must remain sorted by priority",
				);
			}
			const prefix = store.windowTitlePrefix();
			if (summary.blocked > 0) assert.ok(prefix.startsWith("[Needs attention ("));
			else if (summary.working > 0) assert.ok(prefix.startsWith("[Working ("));
			else if (summary.done > 0) assert.ok(prefix.startsWith("[Done ("));
			else assert.equal(prefix, "");
		}
		store.dispose();
	}
});

test("property: formatFilesForModel <-> splitMessageFiles round-trips paths with metacharacters and mergeFileAttachments is idempotent", () => {
	const rand = createPrng(0xf11e5);
	const dirs = ["/tmp", "/Users/alice/my docs", "/var/data$1", "/opt/a'b", '/srv/q"uote', "/work/semi;colon"];
	const stems = ["report", "file with spaces", "a$b", "x'y", 'say"hi"', "pipe|test", "考勤统计-1", "semi;name"];
	const exts = ["txt", "pdf", "xlsx", "ts", "md", "json"];

	for (let trial = 0; trial < 400; trial += 1) {
		const count = 1 + Math.floor(rand() * 4);
		const files = [];
		const seen = new Set();
		for (let i = 0; i < count; i += 1) {
			const name = `${pick(rand, stems)}.${pick(rand, exts)}`;
			const fullPath = `${pick(rand, dirs)}/${name}`;
			if (seen.has(fullPath)) continue;
			seen.add(fullPath);
			files.push({ kind: "path", name, path: fullPath });
		}
		const serialized = formatFilesForModel("", files);
		const parsed = splitMessageFiles(serialized);
		assert.deepEqual(
			parsed.files.map((f) => f.path),
			files.map((f) => f.path),
			`Round-trip failed on trial ${trial}: ${serialized}`,
		);
		assert.equal(parsed.text, "");
	}

	// Idempotence and cap bound of mergeFileAttachments across both path and text kinds.
	for (let trial = 0; trial < 100; trial += 1) {
		const items = [];
		const n = Math.floor(rand() * (MAX_FILE_ATTACHMENTS + 10));
		for (let i = 0; i < n; i += 1) {
			if (rand() < 0.5) {
				const k = Math.floor(rand() * 12);
				items.push({ kind: "path", name: `f${k}.ts`, path: `/tmp/f${k}.ts` });
			} else {
				const k = Math.floor(rand() * 12);
				items.push({ kind: "text", name: `t${k}.txt`, size: 4, text: `body${k}` });
			}
		}
		const once = mergeFileAttachments(items, []);
		const twice = mergeFileAttachments(once, once);
		assert.ok(once.length <= MAX_FILE_ATTACHMENTS);
		assert.deepEqual(twice, once, "mergeFileAttachments must be idempotent for both path and text files");
	}

	// Filename newline / NUL injection and UTF-8 byte overflow (>200,000 bytes) must always be rejected.
	for (const badName of ["foo.ts\n```", "foo.ts\rbar", "foo\0bar.ts", ""]) {
		assert.throws(() => parseFileAttachment({ kind: "text", name: badName, size: 1, text: "x" }));
		assert.throws(() => parseFileAttachment({ kind: "path", name: badName, path: "/tmp/a.ts" }));
	}
	// 100,000 Chinese chars = 300,000 UTF-8 bytes > 200,000 TEXT_FILE_MAX_BYTES even though .length === 100,000.
	assert.throws(() =>
		parseFileAttachment({ kind: "text", name: "big-zh.txt", size: 1, text: "中".repeat(100_000) }),
	);
});

test("property: LocalQuoteStore.reconcile never leaves orphaned pills and removeQuoteFromDraft respects occurrence index", () => {
	const rand = createPrng(0x9007e);
	const excerpts = ["hello world", "line1\nline2", "const x = 1;", "中文引用内容"];

	for (let trial = 0; trial < 150; trial += 1) {
		const mem = new Map();
		const storage = {
			getItem: (k) => mem.get(k) ?? null,
			setItem: (k, v) => { mem.set(k, v); },
		};
		const store = new LocalQuoteStore(storage, "main");
		let draft = "User intro text";

		const quoteCount = 1 + Math.floor(rand() * 4);
		for (let i = 0; i < quoteCount; i += 1) {
			const role = rand() < 0.5 ? "assistant" : "user";
			const excerpt = pick(rand, excerpts);
			const blockText = formatQuoteBlock(role, excerpt);
			const existingBlocks = store.list("S1").map((q) => q.blockText);
			draft = insertQuoteIntoDraft(draft, blockText, existingBlocks).text;
			store.add({ id: `q${i}`, sessionId: "S1", entryIndex: i, role, excerpt, blockText });
		}

		// Randomly drop one quote block directly from draft text (simulating manual user edit).
		const before = store.list("S1");
		const victim = pick(rand, before);
		draft = removeQuoteFromDraft(draft, victim.blockText);
		const after = store.reconcile("S1", draft);

		// Invariant: for every distinct blockText, surviving pill count <= occurrences in draft.
		const counts = new Map();
		for (const q of after) counts.set(q.blockText, (counts.get(q.blockText) ?? 0) + 1);
		for (const [block, pillCount] of counts) {
			let occ = 0;
			let pos = 0;
			while ((pos = draft.indexOf(block, pos)) >= 0) {
				occ += 1;
				pos += block.length;
			}
			assert.ok(pillCount <= occ, `Orphaned quote pill remained on trial ${trial}`);
		}
	}

	// Targeted duplicate removal: removing occurrence 1 leaves occurrence 0 untouched,
	// missing occurrence is a strict no-op, and short quote `x` never slices longer quote `xy`.
	const b = formatQuoteBlock("assistant", "dup");
	const d = `${b}\n\nmiddle\n\n${b}\n\ntail`;
	const removedSecond = removeQuoteFromDraft(d, b, 1);
	assert.equal(removedSecond, `${b}\n\nmiddle\n\ntail`);
	assert.equal(removeQuoteFromDraft(removedSecond, b, 1), removedSecond, "Missing occurrence must be a no-op");

	const shortQ = formatQuoteBlock("assistant", "x");
	const longQ = formatQuoteBlock("assistant", "xy");
	assert.equal(removeQuoteFromDraft(longQ, shortQ, 0), longQ, "Short quote must never match prefix of longer quote");
	const fenced = `\`\`\`md\n${shortQ}\n\`\`\`\n\nreal text`;
	assert.equal(removeQuoteFromDraft(fenced, shortQ, 0), fenced, "Quote inside fenced code block must never be removed");
});

test("property: takeWindowDraft never wipes primary on missing slot and preserves slot draft when primary is unreadable", async () => {
	const home = mkdtempSync(join(tmpdir(), "freehand-prop-store-"));
	try {
		const sessionDir = join(home, "sessions", "S-ATOMIC");
		mkdirSync(sessionDir, { recursive: true });
		// 1. Missing secondary slot with replace-primary must NEVER clear non-empty primary draft!
		const pSaved = await saveDraft(sessionDir, 0, { text: "primary stays intact", images: [], comments: [] }, home);
		assert.equal(pSaved.kind, "saved");
		const missingRes = await takeWindowDraft(sessionDir, home, "never-saved-slot", "replace-primary");
		assert.equal(missingRes.promoted, false);
		assert.equal(missingRes.content, null);
		assert.equal(readDraft(sessionDir, home).text, "primary stays intact");

		// 2. Corrupt primary preserves slot draft on disk and emits deterministic transferId.
		const saved = await saveDraft(sessionDir, 0, { text: "important unsaved note", images: [], comments: [] }, home, "win-2");
		assert.equal(saved.kind, "saved");

		const draftsDir = sessionUiDirectory(sessionDir, "drafts", home);
		const primaryPath = join(draftsDir, "ui-draft.json");
		const slotPath = join(draftsDir, "ui-draft.win-2.json");
		writeFileSync(primaryPath, "{corrupted-json");

		const res1 = await takeWindowDraft(sessionDir, home, "win-2", "if-primary-empty");
		const res2 = await takeWindowDraft(sessionDir, home, "win-2", "if-primary-empty");
		assert.equal(res1.promoted, false);
		assert.equal(res1.content?.text, "important unsaved note");
		assert.ok(res1.transferId && res1.transferId === res2.transferId, "Repeated recovery must yield identical transferId");
		assert.equal(existsSync(slotPath), true, "Slot draft must not be deleted when promotion fails");
		const stillReadable = readDraft(sessionDir, home, "win-2");
		assert.equal(stillReadable.text, "important unsaved note");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("property: reconcileSessionFollowUps consumes each journal delivery at most once and checks exact image count", () => {
	const home = mkdtempSync(join(tmpdir(), "freehand-prop-reconcile-"));
	try {
		const sessionDir = join(home, "sessions", "S-REC");
		mkdirSync(join(sessionDir, "log"), { recursive: true });
		writeFileSync(
			join(sessionDir, "log", "journal.jsonl"),
			[
				JSON.stringify({ kind: "user", text: "继续", images: 0 }),
				JSON.stringify({ kind: "turn_end" }),
				JSON.stringify({ kind: "user", text: "with-image", images: 1 }),
				JSON.stringify({ kind: "turn_end" }),
			].join("\n") + "\n",
		);

		// Two identical queued "继续" items against ONE journaled "继续": only ONE may be reconciled as delivered!
		const out = reconcileSessionFollowUps(
			[
				{ sessionId: "S-REC", id: "q1", text: "继续", state: "queued", ownerPid: 99999999, journalBytes: 0 },
				{ sessionId: "S-REC", id: "q2", text: "继续", state: "queued", ownerPid: 99999999, journalBytes: 0 },
				// 0-image expectation must NOT match 1-image journal entry!
				{ sessionId: "S-REC", id: "q3", text: "with-image", state: "queued", ownerPid: 99999999, journalBytes: 0 },
			],
			sessionDir,
		);
		assert.deepEqual(
			out.map((item) => [item.id, item.state]),
			[
				["q2", "unconfirmed"],
				["q3", "unconfirmed"],
			],
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("property: validateCloneUrl blocks option injection and file:// URLs, and folder drop returns zero-upload path card", async () => {
	for (const bad of ["-u/evil", "--upload-pack=sh", "file:///etc/passwd", "javascript:alert(1)", "https://a.b/c\nfoo", ""]) {
		assert.throws(() => validateCloneUrl(bad), `Expected rejection for ${JSON.stringify(bad)}`);
	}
	assert.equal(validateCloneUrl("https://github.com/dancvv/freehand-ts.git"), "https://github.com/dancvv/freehand-ts.git");
	assert.equal(validateCloneUrl("git@github.com:dancvv/freehandts.git"), "git@github.com:dancvv/freehandts.git");

	const root = mkdtempSync(join(tmpdir(), "freehand-prop-folder-"));
	try {
		const folder = join(root, "docs-folder");
		const sessionDir = join(root, "session");
		mkdirSync(folder, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(folder, "a.ts"), "export const a = 1;\n");
		const picked = await inspectPickedFile({ filePath: folder, sessionDir, homeDir: root });
		assert.equal(picked.kind, "path");
		assert.equal(picked.isDirectory, true);
		assert.equal(picked.size, 0);
		assert.equal(picked.path, folder);

		// Verify cached @ search finds files and refreshes after invalidation.
		const hit1 = await searchComposerFiles(folder, "a.ts");
		assert.deepEqual(hit1, ["a.ts"]);
		writeFileSync(join(folder, "b.ts"), "export const b = 2;\n");
		invalidateComposerFileIndex(folder);
		const hit2 = await searchComposerFiles(folder, "b.ts");
		assert.deepEqual(hit2, ["b.ts"]);
	} finally {
		invalidateComposerFileIndex();
		rmSync(root, { recursive: true, force: true });
	}
});

test("property: resolvePromptEnter satisfies exhaustive decision table independent of shortcut scheme", () => {
	const bools = [false, true];
	for (const shiftKey of bools) {
		for (const ctrlKey of bools) {
			for (const metaKey of bools) {
				for (const altKey of bools) {
					for (const composing of bools) {
						for (const running of bools) {
							const fh = resolvePromptEnter({
								key: "Enter",
								shiftKey,
								ctrlKey,
								metaKey,
								altKey,
								composing,
								running,
								scheme: "freehand",
							});
							const orca = resolvePromptEnter({
								key: "Enter",
								shiftKey,
								ctrlKey,
								metaKey,
								altKey,
								composing,
								running,
								scheme: "orca",
							});
							if (shiftKey || altKey || composing) {
								assert.equal(fh, "none");
								assert.equal(orca, "none");
							} else if (!running) {
								assert.equal(fh, "send");
								assert.equal(orca, "send");
							} else {
								const expected = ctrlKey || metaKey ? "queue" : "steer";
								assert.equal(fh, expected);
								assert.equal(orca, expected);
							}
						}
					}
				}
			}
		}
	}
});

test("property: findLiteralMatches obeys Unicode case-folding symmetry, literal completeness, non-overlap, and cyclic stepMatchIndex", () => {
	const cases = [
		["ΟΣ", "Σ"],
		["ΟΣ", "σ"],
		["ος", "Σ"],
		["ος", "σ"],
		["İSTANBUL", "istanbul"],
		["istanbul", "İ"],
		["İSTANBUL", "i"],
		["İİ", "İ"],
		["STRAẞE", "ß"],
		["straße", "ẞ"],
		["[a-z]+.*(foo|bar)$^", ".*(foo|bar)"],
		["🚀中文ΟΣİ测试🚀", "ΟΣİ"],
	];
	for (const [haystack, needle] of cases) {
		const spans = findLiteralMatches(haystack, needle);
		assert.ok(spans.length >= 1, `Expected match for ${JSON.stringify(needle)} in ${JSON.stringify(haystack)}`);
		for (let i = 0; i < spans.length; i += 1) {
			const sp = spans[i];
			assert.ok(sp.start >= 0 && sp.start < sp.end && sp.end <= haystack.length);
			if (i > 0) assert.ok(spans[i - 1].end <= sp.start);
		}
	}

	const rand = createPrng(0xf19d);
	const chars = ["a", "A", "Σ", "σ", "ς", "İ", "i", "ß", "ẞ", "中", "🚀", ".", "*", "["];
	for (let trial = 0; trial < 300; trial += 1) {
		let hay = "";
		const n = 4 + Math.floor(rand() * 20);
		for (let i = 0; i < n; i += 1) hay += pick(rand, chars);
		const cps = [...hay];
		const a = Math.floor(rand() * cps.length);
		const b = a + 1 + Math.floor(rand() * Math.min(4, cps.length - a));
		const sub = cps.slice(a, b).join("");
		const spans = findLiteralMatches(hay, sub);
		assert.ok(spans.length >= 1, `Exact substring ${JSON.stringify(sub)} not found in ${JSON.stringify(hay)}`);
		for (let i = 1; i < spans.length; i += 1) {
			assert.ok(spans[i - 1].end <= spans[i].start);
		}
	}

	for (let count = 1; count <= 12; count += 1) {
		for (let idx = 0; idx < count; idx += 1) {
			assert.equal(stepMatchIndex(stepMatchIndex(idx, count, 1), count, -1), idx);
			assert.equal(stepMatchIndex(stepMatchIndex(idx, count, -1), count, 1), idx);
		}
	}
});

test("property: continueComposerList obeys two-press continuation and clean empty-item exit across randomized list prefixes", () => {
	const rand = createPrng(0x1157);
	const indents = ["", " ", "  ", "\t", "    "];
	const bullets = ["-", "*", "+", "•"];
	const numbers = [1, 2, 9, 42, 999_999_998, 999_999_999];
	const puncts = [".", ")"];
	const tasks = ["[ ]", "[x]", "[X]"];

	for (let trial = 0; trial < 250; trial += 1) {
		const indent = pick(rand, indents);
		const spaces = " ".repeat(1 + Math.floor(rand() * 3));
		const kind = Math.floor(rand() * 3);
		let prefix;
		if (kind === 0) {
			prefix = `${indent}${pick(rand, bullets)}${spaces}`;
		} else if (kind === 1) {
			prefix = `${indent}${pick(rand, numbers)}${pick(rand, puncts)}${spaces}`;
		} else {
			prefix = `${indent}${pick(rand, ["-", "*", "+"])}${spaces}${pick(rand, tasks)}${spaces}`;
		}
		const body = `item-${trial}`;
		const line = `${prefix}${body}`;

		const step1 = continueComposerList(line, line.length);
		assert.ok(step1 && step1.text.startsWith("\n"));
		if (kind === 2) assert.ok(step1.text.includes("[ ]"), "Continued task item must reset checkbox to unchecked");
		const after1 = line.slice(0, step1.start) + step1.text + line.slice(step1.end);

		const step2 = continueComposerList(after1, after1.length);
		assert.ok(step2 && step2.text === "", "Second Enter on empty continued item must exit list");
		const after2 = after1.slice(0, step2.start) + step2.text + after1.slice(step2.end);
		assert.equal(after2, `${line}\n`);
	}
});

test("property: Git push policy multi-occurrence overrides, boolean synonyms, sole non-origin remote, and remote web URL safety", async () => {
	const gitBin = resolveSystemGitBinary();
	const root = mkdtempSync(join(tmpdir(), "freehand-prop-gitpolicy-"));
	try {
		const remoteDir = join(root, "upstream.git");
		const repoDir = join(root, "repo");
		mkdirSync(remoteDir, { recursive: true });
		mkdirSync(repoDir, { recursive: true });
		const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
		const git = (cwd, ...args) =>
			execFileSync(gitBin, args, {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
				encoding: "utf8",
				env: { ...gitEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull },
			});
		git(remoteDir, "init", "--bare");
		git(repoDir, "init", "-b", "feat/prop");
		git(repoDir, "config", "user.name", "Test");
		git(repoDir, "config", "user.email", "test@example.invalid");
		writeFileSync(join(repoDir, "a.txt"), "hello\n");
		git(repoDir, "add", "a.txt");
		git(repoDir, "commit", "-m", "init");
		// Sole non-origin remote named "upstream"
		git(repoDir, "remote", "add", "upstream", remoteDir);

		// Multi-occurrence push.default: `current` overridden by `simple` + false autoSetupRemote synonym (`off`)
		git(repoDir, "config", "--add", "push.default", "current");
		git(repoDir, "config", "--add", "push.default", "simple");
		git(repoDir, "config", "--add", "push.autoSetupRemote", "yes");
		git(repoDir, "config", "--add", "push.autoSetupRemote", "off");

		// Untracked branch with effective push.default=simple and autoSetupRemote=off has no implicit policy target,
		// so explicit publish ("upstream/feat/prop") must remain allowed!
		assert.equal(await resolvePushTarget(repoDir, "feat/prop"), null);
		const publishPlan = await planGitPush(repoDir, "upstream", { mode: "publish" });
		assert.equal(publishPlan.remote, "upstream");
		assert.equal(publishPlan.into, "feat/prop");
		assert.equal(publishPlan.setUpstream, true);

		// Overriding autoSetupRemote with `on` turns implicit policy back on for sole remote `upstream`!
		git(repoDir, "config", "--add", "push.autoSetupRemote", "on");
		const autoTarget = await resolvePushTarget(repoDir, "feat/prop");
		assert.deepEqual(autoTarget, { remote: "upstream", ref: "refs/heads/feat/prop" });

		// Remote web URL conversion & HTTPS URL validation invariants
		assert.equal(webUrlForRemote("git@github.com:dancvv/freehand-ts.git"), "https://github.com/dancvv/freehand-ts");
		assert.equal(webUrlForRemote("ssh://git@github.com:22/dancvv/freehand-ts.git"), "https://github.com/dancvv/freehand-ts");
		assert.throws(() => validateExternalHttpsUrl("javascript:alert(1)"));
		assert.throws(() => validateExternalHttpsUrl("http://insecure.example.com/pr"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
