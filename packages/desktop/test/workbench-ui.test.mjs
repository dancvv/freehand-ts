import assert from "node:assert/strict";
import { test } from "node:test";
import {
	composerHints,
	loadKeymapScheme,
	resolveGlobalShortcut,
	resolvePromptEnter,
	saveKeymapScheme,
} from "../dist/composer-keymap.js";
import {
	fingerprintSourceText,
	formatQuoteBlock,
	insertQuoteIntoDraft,
	LocalQuoteStore,
	orderQuotesByDraft,
	removeQuoteFromDraft,
	resolveQuotedEntry,
} from "../dist/quote-draft.js";
import { reorderTabIds, routeDesktopUpdate, SessionUiStore } from "../dist/session-state.js";
import { ComposerEditor } from "../dist/composer-editor.js";
import { emptyContent } from "../dist/composer-types.js";

function memoryStorage() {
	const map = new Map();
	return {
		getItem: (key) => map.get(key) ?? null,
		setItem: (key, value) => { map.set(key, String(value)); },
	};
}

test("composer keymap defaults to FreeHandTS semantics and supports optional Orca alternate", () => {
	const storage = memoryStorage();
	assert.equal(loadKeymapScheme(storage), "freehand");
	saveKeymapScheme("orca", storage);
	assert.equal(loadKeymapScheme(storage), "orca");

	const base = { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, composing: false };
	// Idle: both Enter and Cmd/Ctrl+Enter send once; Shift+Enter and IME do not.
	assert.equal(resolvePromptEnter({ ...base, running: false, scheme: "freehand" }), "send");
	assert.equal(resolvePromptEnter({ ...base, ctrlKey: true, running: false, scheme: "freehand" }), "send");
	assert.equal(resolvePromptEnter({ ...base, shiftKey: true, running: false, scheme: "freehand" }), "none");
	assert.equal(resolvePromptEnter({ ...base, composing: true, running: false, scheme: "freehand" }), "none");

	// Running in official FreeHand default: Enter steers, Cmd/Ctrl+Enter queues.
	assert.equal(resolvePromptEnter({ ...base, running: true, scheme: "freehand" }), "steer");
	assert.equal(resolvePromptEnter({ ...base, ctrlKey: true, running: true, scheme: "freehand" }), "queue");
	assert.equal(resolvePromptEnter({ ...base, metaKey: true, running: true, scheme: "freehand" }), "queue");
	assert.equal(resolvePromptEnter({ ...base, composing: true, running: true, scheme: "freehand" }), "none");

	// Running in optional Orca alternate: Enter queues, Cmd/Ctrl+Enter steers.
	assert.equal(resolvePromptEnter({ ...base, running: true, scheme: "orca" }), "queue");
	assert.equal(resolvePromptEnter({ ...base, ctrlKey: true, running: true, scheme: "orca" }), "steer");
	assert.equal(resolvePromptEnter({ ...base, metaKey: true, running: true, scheme: "orca" }), "steer");

	// Global shortcuts reflect scheme differences cleanly.
	assert.equal(resolveGlobalShortcut({ key: "k", code: "KeyK", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, scheme: "freehand" }), "jump");
	assert.equal(resolveGlobalShortcut({ key: "j", code: "KeyJ", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, scheme: "freehand" }), "terminal");
	assert.equal(resolveGlobalShortcut({ key: "j", code: "KeyJ", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, scheme: "orca" }), "jump");
	assert.equal(resolveGlobalShortcut({ key: "Tab", code: "Tab", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, scheme: "freehand" }), "tab-mru");
	assert.equal(resolveGlobalShortcut({ key: "[", code: "BracketLeft", ctrlKey: false, metaKey: true, shiftKey: true, altKey: false, scheme: "freehand" }), "tab-prev");
	assert.equal(resolveGlobalShortcut({ key: "]", code: "BracketRight", ctrlKey: false, metaKey: true, shiftKey: true, altKey: false, scheme: "freehand" }), "tab-next");
	assert.equal(resolveGlobalShortcut({ key: "Q", code: "KeyQ", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, scheme: "freehand" }), "quote-selection");

	// Composer hints clearly distinguish steer and next-turn targets.
	const officialHints = composerHints({ running: true, externalLocked: false, scheme: "freehand", mac: true });
	assert.equal(officialHints.sendLabel, "Add to turn");
	assert.equal(officialHints.queueLabel, "Queue next");
	assert.match(officialHints.sendTitle, /\(Enter\)/);
	assert.match(officialHints.queueTitle, /\(⌘Enter\)/);

	const orcaHints = composerHints({ running: true, externalLocked: false, scheme: "orca", mac: false });
	assert.match(orcaHints.sendTitle, /\(Ctrl\+Enter\)/);
	assert.match(orcaHints.queueTitle, /\(Enter\)/);
});

test("quote formatting preserves Chinese punctuation, existing drafts, removal, and per-session local origins", () => {
	const storage = memoryStorage();
	const excerpt = "两个请求各自启动了刷新。\n让后到的调用复用同一个 Promise，避免 401 竞态！";
	const block = formatQuoteBlock("assistant", excerpt);
	assert.equal(
		block,
		"> Quoted reply:\n> 两个请求各自启动了刷新。\n> 让后到的调用复用同一个 Promise，避免 401 竞态！",
	);

	// Inserting into an existing half-typed draft preserves the user's text.
	const inserted = insertQuoteIntoDraft("请补充超时场景。", block);
	assert.equal(inserted.text, `${block}\n\n请补充超时场景。`);
	assert.equal(inserted.caret, inserted.text.length);

	// Removing the quote restores the original half-typed draft cleanly.
	assert.equal(removeQuoteFromDraft(inserted.text, block), "请补充超时场景。");

	// Question quotes use distinct readable label.
	const qBlock = formatQuoteBlock("user", "Why did token refresh run twice?");
	assert.equal(qBlock, "> Quoted question:\n> Why did token refresh run twice?");

	// Local origin store isolates sessions and persists across reloads.
	const fpA = fingerprintSourceText("assistant", excerpt);
	const fpQ = fingerprintSourceText("user", "Why did token refresh run twice?");
	const store = new LocalQuoteStore(storage);
	const quote1 = { id: "q1", sessionId: "session-a", entryIndex: 1, role: "assistant", excerpt, blockText: block, sourceFingerprint: fpA };
	const quote2 = { id: "q2", sessionId: "session-a", entryIndex: 0, role: "user", excerpt: "Why did token refresh run twice?", blockText: qBlock, sourceFingerprint: fpQ };
	store.add(quote1);
	store.add(quote2);
	store.add({ id: "q-other", sessionId: "session-b", entryIndex: 0, role: "user", excerpt: "Other", blockText: qBlock, sourceFingerprint: fpQ });

	// Inserting a second quote keeps chronological order before user's typed text, matching pill order.
	const multi = insertQuoteIntoDraft(inserted.text, qBlock, [block]);
	assert.equal(multi.text, `${block}\n\n${qBlock}\n\n请补充超时场景。`);
	assert.deepEqual(
		orderQuotesByDraft([quote2, quote1], multi.text).map((item) => item.id),
		["q1", "q2"],
	);
	// If user manually reorders quotes in draft text, pill order follows the outgoing text order.
	const reversedDraft = `${qBlock}\n\n${block}\n\n请补充超时场景。`;
	assert.deepEqual(
		orderQuotesByDraft([quote1, quote2], reversedDraft).map((item) => item.id),
		["q2", "q1"],
	);

	// Stable anchor resolves valid message across reopen, and rejects rewind slot reuse at the same entryIndex.
	const originalCandidates = [
		{ index: 0, role: "user", fingerprint: fpQ, visibleText: "Why did token refresh run twice?" },
		{ index: 1, role: "assistant", fingerprint: fpA, visibleText: excerpt },
	];
	assert.equal(resolveQuotedEntry(quote1, originalCandidates)?.index, 1);

	const rewoundSameSlot = [
		{ index: 0, role: "user", fingerprint: fpQ, visibleText: "Why did token refresh run twice?" },
		{ index: 1, role: "assistant", fingerprint: fingerprintSourceText("assistant", "Rewound brand-new answer"), visibleText: "Rewound brand-new answer" },
	];
	assert.equal(resolveQuotedEntry(quote1, rewoundSameSlot), null);

	// Role mismatch at the same slot is also rejected.
	const roleChangedSlot = [
		{ index: 1, role: "user", fingerprint: fpA, visibleText: excerpt },
	];
	assert.equal(resolveQuotedEntry(quote1, roleChangedSlot), null);

	// Legacy anchor without sourceFingerprint safely requires matching role + excerpt and degrades on rewind.
	const legacyQuote = { id: "legacy", sessionId: "session-a", entryIndex: 1, role: "assistant", excerpt, blockText: block };
	assert.equal(resolveQuotedEntry(legacyQuote, originalCandidates)?.index, 1);
	assert.equal(resolveQuotedEntry(legacyQuote, rewoundSameSlot), null);

	const reloaded = new LocalQuoteStore(storage);
	assert.equal(reloaded.list("session-a").length, 2);
	assert.equal(reloaded.list("session-a")[0].sourceFingerprint, fpA);
	assert.equal(reloaded.list("session-b").length, 1);
	assert.deepEqual(reloaded.reconcile("session-a", ""), []);
	assert.deepEqual(reloaded.list("session-a"), []);
	assert.equal(reloaded.list("session-b").length, 1);
});

test("session update routing, tab reordering, and per-session UI state stay isolated", () => {
	assert.equal(routeDesktopUpdate({ updateRevision: 4, currentRevision: 5, updateSessionId: "a", activeSessionId: "a" }), "ignore-stale");
	assert.equal(routeDesktopUpdate({ updateRevision: 6, currentRevision: 5, updateSessionId: "a", activeSessionId: "a" }), "apply-active");
	assert.equal(routeDesktopUpdate({ updateRevision: 6, currentRevision: 5, updateSessionId: "a", activeSessionId: "b" }), "apply-background");
	assert.equal(routeDesktopUpdate({ updateRevision: 6, currentRevision: 5, updateSessionId: null, activeSessionId: "b" }), "apply-active");

	assert.deepEqual(reorderTabIds(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
	assert.equal(reorderTabIds(["a", "b"], "a", "a"), null);
	assert.equal(reorderTabIds(["a", "b"], "x", "b"), null);

	const storage = memoryStorage();
	const ui = new SessionUiStore(storage);
	ui.capture("a", { scrollTop: 420, activeViewId: "turn-review" });
	ui.capture("b", { scrollTop: 90, activeViewId: "scroll" });
	ui.setProjectExpanded("/work/alpha", false);
	ui.recordMru("a", ["a", "b"]);
	ui.recordMru("b", ["a", "b"]);
	assert.equal(ui.previousMruTab("b", ["a", "b"]), "a");

	ui.syncMru(["x", "y"], "x");
	ui.syncMru(["a", "b", "c"], "c");
	assert.equal(ui.previousMruTab("c", ["a", "b", "c"]), "b");
	assert.equal(ui.previousMruTab("x", ["x", "y"]), "y");

	const reloaded = new SessionUiStore(storage);
	assert.equal(reloaded.get("a").scrollTop, 420);
	assert.equal(reloaded.get("a").activeViewId, "turn-review");
	assert.equal(reloaded.get("b").scrollTop, 90);
	assert.equal(reloaded.isProjectExpanded("/work/alpha"), false);
	assert.equal(reloaded.isProjectExpanded("/work/beta"), true);
	assert.equal(reloaded.previousMruTab("b", ["a", "b"]), "a");
});

test("ComposerEditor rejects stale writes targeted at a previously selected session", () => {
	const originalDoc = globalThis.document;
	globalThis.document = { createElement: () => ({}) };
	try {
		const prompt = Object.assign(new EventTarget(), {
			value: "",
			readOnly: false,
			selectionStart: 0,
			selectionEnd: 0,
			closest: () => null,
			focus: () => {},
			setRangeText(text) { this.value += text; },
			setSelectionRange() {},
		});
		const chips = { replaceChildren() {} };
		const saved = [];
		const api = {
			saveDraft(req) {
				saved.push(req);
				return Promise.resolve({ ok: true, data: { kind: "saved", version: req.version + 1 } });
			},
			addImage() {
				return Promise.resolve({ ok: false, error: "unused" });
			},
		};
		const editor = new ComposerEditor(api, prompt, chips, () => {}, () => {});
		editor.select("session-a", { ...emptyContent, text: "Draft A", version: 1 });
		editor.select("session-b", { ...emptyContent, text: "Draft B", version: 2 });

		assert.equal(editor.insertText("stale", "session-a"), false);
		assert.equal(editor.replaceDraftText("stale", 5, "session-a"), false);
		assert.equal(editor.clear("session-a"), false);
		assert.equal(prompt.value, "Draft B");

		assert.equal(editor.replaceDraftText("Updated B", 9, "session-b"), true);
		assert.equal(prompt.value, "Updated B");
		assert.equal(saved.at(-1).sessionId, "session-b");
	} finally {
		if (originalDoc === undefined) delete globalThis.document;
		else globalThis.document = originalDoc;
	}
});
