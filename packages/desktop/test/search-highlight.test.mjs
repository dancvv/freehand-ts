import assert from "node:assert/strict";
import test from "node:test";
import { computeRailModel } from "../dist/project-rail.js";
import { findSearchHighlightSpans, sliceSearchSnippet } from "../dist/search-highlight.js";

function markedPieces(result) {
	return result.spans.map((s) => result.text.slice(s.start, s.end));
}

function hasLoneSurrogate(str) {
	for (let i = 0; i < str.length; i += 1) {
		const code = str.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = str.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

test("sliceSearchSnippet preserves short results and trims long lines to keep matches in view", () => {
	// Short result stays intact with no leading ellipsis
	const shortPalette = sliceSearchSnippet("All done, nothing else.", "Nothing else", 24);
	assert.equal(shortPalette.text, "All done, nothing else.");
	assert.deepEqual(markedPieces(shortPalette), ["nothing else"]);

	const shortSidebar = sliceSearchSnippet("All done, nothing else.", "nothing else", 12);
	assert.equal(shortSidebar.text, "All done, nothing else.");
	assert.deepEqual(markedPieces(shortSidebar), ["nothing else"]);

	// Long line in Go anywhere (24 leading chars) vs narrow sidebar (12 leading chars)
	const longPalette = sliceSearchSnippet(`${"x".repeat(200)} Needle at the end`, "needle", 24);
	assert.equal(longPalette.text, `…${"x".repeat(23)} Needle at the end`);
	assert.deepEqual(markedPieces(longPalette), ["Needle"]);

	const longSidebar = sliceSearchSnippet(`${"x".repeat(200)} Needle`, "needle", 12);
	assert.equal(longSidebar.text, `…${"x".repeat(11)} Needle`);
	assert.deepEqual(markedPieces(longSidebar), ["Needle"]);
});

test("findSearchHighlightSpans and sliceSearchSnippet handle HTML/regex chars, multi-term queries, and Unicode safely", () => {
	// HTML tags and regex metacharacters are matched literally
	const xssLine = '<img src=x onerror=alert(1)> [a+b]*(c?) $1 & "quoted"';
	const xss = sliceSearchSnippet(xssLine, "<img src=x", 24);
	assert.equal(xss.text, xssLine);
	assert.deepEqual(markedPieces(xss), ["<img src=x"]);

	const regexChars = sliceSearchSnippet(xssLine, "[a+b]*(c?)", 12);
	assert.deepEqual(markedPieces(regexChars), ["[a+b]*(c?)"]);

	// Multi-term fallback highlights non-contiguous terms without overlap
	const multi = sliceSearchSnippet("Alpha archived body contains cerulean lantern.", "alpha lantern", 24);
	assert.deepEqual(markedPieces(multi), ["Alpha", "lantern"]);

	// Repeated matches on one line
	const repeated = sliceSearchSnippet("needle one and NEEDLE two", "needle", 24);
	assert.deepEqual(markedPieces(repeated), ["needle", "NEEDLE"]);

	// CJK Unicode
	const cjk = sliceSearchSnippet(`${"前文".repeat(20)}中文关键词匹配测试`, "中文关键词", 12);
	assert.equal(cjk.text, `…${"前文".repeat(6)}中文关键词匹配测试`);
	assert.deepEqual(markedPieces(cjk), ["中文关键词"]);

	// Emoji surrogate pairs never split into lone surrogates when trimming
	const emoji = sliceSearchSnippet(`${"🚀".repeat(20)} rocket match`, "rocket", 12);
	assert.equal(hasLoneSurrogate(emoji.text), false);
	assert.deepEqual(markedPieces(emoji), ["rocket"]);

	// Unicode case folding expansion (Turkish dotted capital İ, U+0130 -> i + U+0307)
	const turkish = sliceSearchSnippet("İSTANBUL report needle end", "needle", 24);
	assert.deepEqual(markedPieces(turkish), ["needle"]);
	assert.deepEqual(findSearchHighlightSpans("İSTANBUL", "İstanbul"), [{ start: 0, end: 8 }]);

	// Empty query yields no spans
	assert.deepEqual(sliceSearchSnippet("hello", "   ", 12), { text: "hello", spans: [] });
});

test("computeRailModel integrates body search snippets while preserving project and standalone scope rules", () => {
	const projA = "/work/alpha";
	const projB = "/work/beta";
	const sessA = { id: "s-a", cwd: projA, title: "Release checklist", project: projA, updated: 2 };
	const sessB = { id: "s-b", cwd: projB, title: "Release checklist", project: projB, updated: 1 };
	const loose = { id: "s-loose", cwd: "/home/workspaces/s-loose", title: "Scratch", project: null, updated: 3 };

	const snippets = new Map([
		["s-a", "All done, nothing else."],
		["s-loose", "Standalone nothing else."],
	]);

	// Project scope: s-a matches via body snippet even though title doesn't contain query; loose stays out of project scope
	const inProject = computeRailModel({
		project: projA,
		projectGroups: [
			{ path: projA, sessions: [sessA] },
			{ path: projB, sessions: [sessB] },
		],
		recent: [loose],
		activeSessionId: null,
		query: "nothing else",
		searchSnippets: snippets,
		isProjectExpanded: () => false,
		isRunning: () => false,
		isUnread: () => false,
		displayTitle: (_, title) => title,
	});
	assert.deepEqual(inProject.folders.map((f) => f.path), [projA]);
	assert.equal(inProject.folders[0].expanded, true);
	assert.deepEqual(inProject.folders[0].sessions.map((s) => s.id), ["s-a"]);
	assert.deepEqual(inProject.ungrouped, []);

	// Standalone (No project) scope: loose matches via body snippet
	const standalone = computeRailModel({
		project: null,
		projectGroups: [],
		recent: [loose],
		activeSessionId: null,
		query: "nothing else",
		searchSnippets: snippets,
		isProjectExpanded: () => true,
		isRunning: () => false,
		isUnread: () => false,
		displayTitle: (_, title) => title,
	});
	assert.deepEqual(standalone.ungrouped.map((s) => s.id), ["s-loose"]);
});
