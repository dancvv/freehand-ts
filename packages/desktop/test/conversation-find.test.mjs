import assert from "node:assert/strict";
import { test } from "node:test";
import {
	findLiteralMatches,
	formatFindCount,
	stepMatchIndex,
} from "../dist/conversation-find.js";

test("findLiteralMatches finds case-insensitive, repeated, Chinese, and regex/HTML metacharacter literals safely", () => {
	assert.deepEqual(findLiteralMatches("Hello hello HELLO", "hello"), [
		{ start: 0, end: 5 },
		{ start: 6, end: 11 },
		{ start: 12, end: 17 },
	]);
	assert.deepEqual(findLiteralMatches("aaaa", "aa"), [
		{ start: 0, end: 2 },
		{ start: 2, end: 4 },
	]);
	assert.deepEqual(findLiteralMatches("中文检索日志里的中文检索结果", "中文检索"), [
		{ start: 0, end: 4 },
		{ start: 8, end: 12 },
	]);
	const literal = "prefix <script>a.*b[1]+(c)?^$|\\</script> suffix";
	const needle = "<script>a.*b[1]+(c)?^$|\\</script>";
	assert.deepEqual(findLiteralMatches(literal, needle), [
		{ start: 7, end: 7 + needle.length },
	]);
	assert.deepEqual(findLiteralMatches("abc", ""), []);
	assert.deepEqual(findLiteralMatches("", "abc"), []);
});

test("findLiteralMatches maps UTF-16 offsets safely when Unicode case folding changes length", () => {
	// U+0130 (Latin Capital Letter I With Dot Above) lowercases to 2 UTF-16 code units ("i\u0307").
	const haystack = "\u0130stanbul needle \u0130zmir NEEDLE";
	const matches = findLiteralMatches(haystack, "needle");
	assert.equal(matches.length, 2);
	for (const span of matches) {
		assert.ok(span.start >= 0 && span.end <= haystack.length);
		assert.equal(haystack.slice(span.start, span.end).toLowerCase(), "needle");
	}
});

test("stepMatchIndex wraps forward and backward and formatFindCount renders clear status labels", () => {
	assert.equal(stepMatchIndex(-1, 0, 1), -1);
	assert.equal(stepMatchIndex(-1, 3, 1), 0);
	assert.equal(stepMatchIndex(-1, 3, -1), 2);
	assert.equal(stepMatchIndex(0, 3, 1), 1);
	assert.equal(stepMatchIndex(2, 3, 1), 0);
	assert.equal(stepMatchIndex(0, 3, -1), 2);
	assert.equal(stepMatchIndex(1, 3, -1), 0);

	assert.equal(formatFindCount("", -1, 0), "");
	assert.equal(formatFindCount("missing", -1, 0), "No matches");
	assert.equal(formatFindCount("hit", 0, 4), "1 of 4");
	assert.equal(formatFindCount("hit", 3, 4), "4 of 4");
});
