import assert from "node:assert/strict";
import test from "node:test";
import { entriesEqual, TimelineCache } from "../dist/timeline-cache.js";

/** Minimal DOM mock covering DocumentFragment, dataset, childNodes, querySelector, and replaceChildren. */
class FakeNode {
	constructor(tag = "div") {
		this.tagName = tag.toUpperCase();
		this.dataset = {};
		this.classes = new Set();
		this.childNodes = [];
		this.parentNode = null;
		this.open = false;
		this.textContent = "";
	}
	get ownerDocument() {
		return fakeDocument;
	}
	append(...nodes) {
		for (const item of nodes) {
			if (item instanceof FakeFragment) {
				const moved = [...item.childNodes];
				item.childNodes.length = 0;
				for (const child of moved) this.append(child);
				continue;
			}
			if (item.parentNode) {
				const idx = item.parentNode.childNodes.indexOf(item);
				if (idx >= 0) item.parentNode.childNodes.splice(idx, 1);
			}
			item.parentNode = this;
			this.childNodes.push(item);
		}
	}
	replaceChildren(...nodes) {
		for (const child of this.childNodes) child.parentNode = null;
		this.childNodes.length = 0;
		this.append(...nodes);
	}
	querySelector(selector) {
		const cls = selector.startsWith(".") ? selector.slice(1) : null;
		for (const child of this.childNodes) {
			if (cls && child.classes.has(cls)) return child;
			const nested = child.querySelector(selector);
			if (nested) return nested;
		}
		return null;
	}
}

class FakeFragment extends FakeNode {
	constructor() {
		super("#fragment");
	}
}

const fakeDocument = {
	createDocumentFragment: () => new FakeFragment(),
};

function makeEntries(sessionTag, count) {
	return Array.from({ length: count }, (_, i) =>
		i % 2 === 0
			? { kind: "user", text: `${sessionTag} user ${i}` }
			: { kind: "assistant", text: `${sessionTag} reply ${i}` },
	);
}

function renderInto(timeline, entries, extra = {}) {
	const nodes = entries.map((entry, idx) => {
		const el = new FakeNode(entry.kind === "tool" ? "details" : "article");
		el.dataset.entryIndex = String(idx);
		el.textContent = entry.kind === "tool" ? entry.command : entry.text;
		if (extra.pendingImageAt === idx) {
			const spinner = new FakeNode("span");
			spinner.classes.add("markdown-image-status");
			el.append(spinner);
		}
		return el;
	});
	timeline.replaceChildren(...nodes);
	if (extra.historyDecorationKey) {
		timeline.dataset.historyDecorationKey = extra.historyDecorationKey;
	}
	return nodes;
}

test("TimelineCache reuses visited tab DOM, preserves collapsed nodes and decoration keys, and skips unchanged same-session rerenders", () => {
	const cache = new TimelineCache({ maxSessions: 4, maxEntries: 4000 });
	const timeline = new FakeNode("div");
	const entriesA = makeEntries("A", 120);
	const entriesB = makeEntries("B", 120);

	const metaA = { sessionId: "A", entries: entriesA, activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false };
	const metaB = { sessionId: "B", entries: entriesB, activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false };

	// Initial render A -> miss
	assert.equal(cache.prepare({ timeline, next: metaA, openTabIds: ["A", "B"] }), null);
	const nodesA = renderInto(timeline, entriesA, { historyDecorationKey: "A|sha1|60|0|0|-" });
	nodesA[0].open = true; // Simulate user-toggled disclosure state
	cache.commit(metaA, nodesA);

	// Same-session rerender with equal entries (cloned array, simulating IPC view refresh) -> skip without touching DOM!
	const clonedEntriesA = entriesA.map((e) => ({ ...e }));
	const sameHit = cache.prepare({ timeline, next: { ...metaA, entries: clonedEntriesA }, openTabIds: ["A", "B"] });
	assert.equal(sameHit, nodesA);
	assert.equal(cache.stats().sameSessionSkips, 1);

	// Switch A -> B -> stashes A, misses B
	assert.equal(cache.prepare({ timeline, next: metaB, openTabIds: ["A", "B"] }), null);
	assert.equal(cache.hasCached("A"), true);
	const nodesB = renderInto(timeline, entriesB, { historyDecorationKey: "B|sha2|60|0|0|-" });
	cache.commit(metaB, nodesB);

	// Switch B -> A -> cache HIT! Exact same DOM nodes and historyDecorationKey restored!
	const hitA = cache.prepare({ timeline, next: { ...metaA, entries: clonedEntriesA }, openTabIds: ["A", "B"] });
	assert.equal(hitA, nodesA);
	assert.equal(timeline.childNodes.length, 120);
	assert.equal(timeline.childNodes[0], nodesA[0]);
	assert.equal(timeline.childNodes[0].open, true);
	assert.equal(timeline.dataset.historyDecorationKey, "A|sha1|60|0|0|-");
	assert.equal(cache.hasCached("B"), true);
	assert.equal(cache.stats().hits, 1);
});

test("TimelineCache prevents stale content after external CLI writes, history rewind, retry replacement, and live streaming", () => {
	const cache = new TimelineCache({ maxSessions: 4, maxEntries: 4000 });
	const timeline = new FakeNode("div");
	const entriesA = makeEntries("A", 10);
	const entriesB = makeEntries("B", 10);
	const metaA = { sessionId: "A", entries: entriesA, activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false };
	const metaB = { sessionId: "B", entries: entriesB, activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false };

	cache.prepare({ timeline, next: metaA, openTabIds: ["A", "B"] });
	cache.commit(metaA, renderInto(timeline, entriesA, { historyDecorationKey: "A|old" }));
	// Switch to B so A is cached
	cache.prepare({ timeline, next: metaB, openTabIds: ["A", "B"] });
	cache.commit(metaB, renderInto(timeline, entriesB));
	assert.equal(cache.hasCached("A"), true);

	// 1. External CLI appended a turn to A -> MUST miss cache and clear stale decoration key!
	const cliUpdatedA = [...entriesA, { kind: "user", text: "from cli" }, { kind: "assistant", text: "cli reply" }];
	assert.equal(
		cache.prepare({ timeline, next: { ...metaA, entries: cliUpdatedA }, openTabIds: ["A", "B"] }),
		null,
	);
	assert.equal(timeline.dataset.historyDecorationKey, undefined);
	cache.commit({ ...metaA, entries: cliUpdatedA }, renderInto(timeline, cliUpdatedA));

	// Switch to B, then simulate history rewind (truncated A) -> MUST miss cache!
	cache.prepare({ timeline, next: metaB, openTabIds: ["A", "B"] });
	cache.commit(metaB, renderInto(timeline, entriesB));
	const rewoundA = entriesA.slice(0, 4);
	assert.equal(
		cache.prepare({ timeline, next: { ...metaA, entries: rewoundA }, openTabIds: ["A", "B"] }),
		null,
	);
	cache.commit({ ...metaA, entries: rewoundA }, renderInto(timeline, rewoundA));

	// Switch to B, then simulate retryFailureId change on A -> MUST miss cache!
	cache.prepare({ timeline, next: metaB, openTabIds: ["A", "B"] });
	cache.commit(metaB, renderInto(timeline, entriesB));
	assert.equal(
		cache.prepare({ timeline, next: { ...metaA, entries: rewoundA, retryFailureId: "fail-1" }, openTabIds: ["A", "B"] }),
		null,
	);
	cache.commit({ ...metaA, entries: rewoundA, retryFailureId: "fail-1" }, renderInto(timeline, rewoundA));

	// Live streaming invalidation prevents caching half-streamed DOM when switching away
	cache.invalidate("A");
	cache.prepare({ timeline, next: metaB, openTabIds: ["A", "B"] });
	assert.equal(cache.hasCached("A"), false);
});

test("TimelineCache enforces strict memory bounds across many 1800-row tabs, releases closed tabs, and skips pending inline images", () => {
	const cache = new TimelineCache({ maxSessions: 4, maxEntries: 4000, maxSingleSessionEntries: 4000 });
	const timeline = new FakeNode("div");
	const tabIds = ["S0", "S1", "S2", "S3", "S4", "S5"];

	// Visit 6 distinct 1800-message tabs: cache must never exceed 4000 inactive entries (at most 2 inactive 1800-row tabs!)
	for (const id of tabIds) {
		const entries = makeEntries(id, 1800);
		const meta = { sessionId: id, entries, activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false };
		assert.equal(cache.prepare({ timeline, next: meta, openTabIds: tabIds }), null);
		cache.commit(meta, renderInto(timeline, entries));
		assert.ok(cache.stats().totalEntries <= 4000, `Expected <= 4000 cached entries, got ${cache.stats().totalEntries}`);
		assert.ok(cache.stats().sessions <= 2, `Expected <= 2 cached 1800-row sessions, got ${cache.stats().sessions}`);
	}
	assert.equal(cache.hasCached("S0"), false);
	assert.equal(cache.hasCached("S4"), true);
	assert.equal(cache.hasCached("S3"), true);
	assert.ok(cache.stats().evictions >= 3);

	// Closing S4 immediately releases its cached DOM
	cache.prune(["S5", "S3"], "S5");
	assert.equal(cache.hasCached("S4"), false);
	assert.equal(cache.stats().totalEntries, 1800);

	// A session with an in-flight inline image placeholder is NOT stashed so it reloads cleanly on return
	const imgEntries = makeEntries("IMG", 4);
	const imgMeta = { sessionId: "IMG", entries: imgEntries, activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false };
	cache.prepare({ timeline, next: imgMeta, openTabIds: ["IMG", "S5"] });
	cache.commit(imgMeta, renderInto(timeline, imgEntries, { pendingImageAt: 1 }));
	cache.prepare({ timeline, next: { sessionId: "S5", entries: makeEntries("S5", 10), activeIndex: null, running: false, retryFailureId: undefined, externalLocked: false }, openTabIds: ["IMG", "S5"] });
	assert.equal(cache.hasCached("IMG"), false);
});

test("entriesEqual detects tool output, status, and text replacements accurately", () => {
	const base = [
		{ kind: "user", text: "hi" },
		{ kind: "tool", command: "ls", output: "a.txt", status: "Exit 0 · 0.1s" },
		{ kind: "assistant", text: "done" },
	];
	assert.equal(entriesEqual(base, base.map((e) => ({ ...e }))), true);
	assert.equal(entriesEqual(base, [base[0], { ...base[1], output: "b.txt" }, base[2]]), false);
	assert.equal(entriesEqual(base, [base[0], { ...base[1], status: "Failed" }, base[2]]), false);
	for (const change of [{ description: "Read project files" }, { state: "stopped" }, { outputFile: "0001.txt" }, { truncated: true }]) {
		assert.equal(entriesEqual(base, [base[0], { ...base[1], ...change }, base[2]]), false);
	}
	assert.equal(entriesEqual(base, [base[0], base[1], { kind: "failure", text: "done" }]), false);
});
