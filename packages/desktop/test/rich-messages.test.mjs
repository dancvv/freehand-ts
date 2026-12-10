import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDraftImage, storeImage } from "../dist/composer-store.js";
import {
	readHistory,
	readHistoryReplay,
	readStoredSessionImage,
	readTranscriptSessionImage,
} from "../dist/history.js";
import {
	createMathMarkdown,
	isAllowedMathSource,
	looksLikeMath,
	MAX_MATH_SOURCE_LENGTH,
	renderMathToString,
} from "../dist/math-markdown.js";
import { createImageLoader, loadMessageImage } from "../dist/message-image-loader.js";
import { entriesEqual } from "../dist/timeline-cache.js";

const pngA = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
	"base64",
);
const pngB = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR42mP8z8AARAwMDAwAAgYBAf8H/2QAAAAASUVORK5CYII=",
	"base64",
);
const pngC = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAIAAADZSiLoAAAAFElEQVR42mNkYPj/nwEKGEHYCAIAAwQBA/1z0eUAAAAASUVORK5CYII=",
	"base64",
);

const pngADataUrl = `data:image/png;base64,${pngA.toString("base64")}`;
const pngBDataUrl = `data:image/png;base64,${pngB.toString("base64")}`;
const pngCDataUrl = `data:image/png;base64,${pngC.toString("base64")}`;

const md = createMathMarkdown();

function collectMathTokens(tokens, out = []) {
	for (const token of tokens ?? []) {
		if (!token || typeof token !== "object") continue;
		if (token.type === "mathBlock" || token.type === "mathInline") {
			out.push(token);
			continue;
		}
		if (Array.isArray(token.tokens)) collectMathTokens(token.tokens, out);
		if (Array.isArray(token.items)) {
			for (const item of token.items) collectMathTokens(item.tokens, out);
		}
		if (Array.isArray(token.header)) {
			for (const cell of token.header) collectMathTokens(cell.tokens, out);
		}
		if (Array.isArray(token.rows)) {
			for (const row of token.rows) {
				for (const cell of row) collectMathTokens(cell.tokens, out);
			}
		}
	}
	return out;
}

function collectCodeTexts(tokens, out = []) {
	for (const token of tokens ?? []) {
		if (!token || typeof token !== "object") continue;
		if (token.type === "code" || token.type === "codespan") {
			out.push({ type: token.type, text: token.text });
			continue;
		}
		if (Array.isArray(token.tokens)) collectCodeTexts(token.tokens, out);
		if (Array.isArray(token.items)) {
			for (const item of token.items) collectCodeTexts(item.tokens, out);
		}
		if (Array.isArray(token.header)) {
			for (const cell of token.header) collectCodeTexts(cell.tokens, out);
		}
		if (Array.isArray(token.rows)) {
			for (const row of token.rows) {
				for (const cell of row) collectCodeTexts(cell.tokens, out);
			}
		}
	}
	return out;
}

async function makeTempDir(t) {
	const dir = await mkdtemp(join(tmpdir(), "freehand-rich-msg-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("offline math renders inline, block, matrices, cases, arrays, accents, equations, and annotations as pure MathML", () => {
	const samples = [
		["$x^2$", false, "<msup>"],
		[String.raw`\(\alpha + \beta\)`, false, "α"],
		[String.raw`$$\frac{a}{b}$$`, true, "<mfrac>"],
		[String.raw`\[\sqrt[3]{x}\]`, true, "<mroot>"],
		[String.raw`$$\sum_{i=1}^{n} x_i$$`, true, "<munderover>"],
		[String.raw`$\sum_{i=1}^{n} x_i$`, false, "<msubsup>"],
		[String.raw`$\binom{n}{k}$`, false, "<mfrac"],
		[String.raw`$\mathbb{R}^n + \mathcal{L} + \mathfrak{g}$`, false, "ℝ"],
		[String.raw`$\lvert x \rvert + \lVert v \rVert_2$`, false, "‖"],
		[String.raw`$\operatorname{arg\,max}_x$`, false, "max"],
		[String.raw`$$\begin{pmatrix} a & b \\ c & d \end{pmatrix}$$`, true, "<mtable"],
		[String.raw`$$\begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix}$$`, true, "<mtable"],
		[String.raw`$$\begin{aligned} a &= 1 \\ b + c &= 2 \end{aligned}$$`, true, "tml-right"],
		[String.raw`$$\begin{cases} x^2 & \text{if } x \ge 0 \\ -x & \text{otherwise} \end{cases}$$`, true, "<mtext>"],
		[String.raw`$$\begin{array}{c|c} \hline 1 & 2 \\ \hline 3 & 4 \\ \hline \end{array}$$`, true, "border-top"],
		[String.raw`$$\boxed{x = 1}$$`, true, "border:1px solid"],
		[String.raw`$\overline{x+y}$`, false, "tml-overline"],
		[String.raw`$\underline{a+b}$`, false, "tml-underline"],
		[String.raw`$\cancel{x}$`, false, "upstrike"],
		[String.raw`\begin{equation} E = mc^2 \end{equation}`, true, "tml-eqn"],
	];
	for (const [markdown, expectedDisplay, expectedFragment] of samples) {
		const tokens = md.lexer(markdown);
		const exprs = collectMathTokens(tokens);
		assert.equal(exprs.length, 1, `expected 1 formula for ${markdown}`);
		const expr = exprs[0];
		assert.equal(expr.display, expectedDisplay, `display mismatch for ${markdown}`);
		const mathml = renderMathToString(expr.text, expr.display);
		assert.ok(mathml, `expected MathML for ${markdown}`);
		assert.ok(mathml.includes("<math"), `missing <math> for ${markdown}`);
		assert.ok(mathml.includes('encoding="application/x-tex"'), `missing TeX annotation for ${markdown}`);
		assert.ok(mathml.includes(expectedFragment), `missing ${expectedFragment} in ${mathml}`);
		assert.ok(!/https?:\/\//i.test(mathml), `unexpected remote URL in ${mathml}`);
	}
});

test("real Markdown lexical boundaries keep indented code, multi-line codespans, and list-nested fenced tex literal with zero placeholders", () => {
	// 1. 4-space indented code block containing $x$ and $$y$$
	const indented = "Intro:\n\n    $x$\n    $$y$$\n\nAfter: $z^2$";
	const indentedTokens = md.lexer(indented);
	assert.ok(!JSON.stringify(indentedTokens).includes("FHTMATH"), "placeholder must never exist");
	const indentedCodes = collectCodeTexts(indentedTokens);
	assert.equal(indentedCodes.length, 1);
	assert.equal(indentedCodes[0].type, "code");
	assert.equal(indentedCodes[0].text, "$x$\n$$y$$");
	const indentedMath = collectMathTokens(indentedTokens);
	assert.equal(indentedMath.length, 1);
	assert.equal(indentedMath[0].text, "z^2");

	// 2. Multi-line backtick inline code span
	const multilineCode = "Check `$x$\n$y$` and ``$a$\n$b$`` then $c^2$.";
	const multilineTokens = md.lexer(multilineCode);
	assert.ok(!JSON.stringify(multilineTokens).includes("FHTMATH"));
	const multilineCodes = collectCodeTexts(multilineTokens);
	assert.equal(multilineCodes.length, 2);
	assert.equal(multilineCodes[0].text, "$x$ $y$");
	assert.equal(multilineCodes[1].text, "$a$ $b$");
	const multilineMath = collectMathTokens(multilineTokens);
	assert.equal(multilineMath.length, 1);
	assert.equal(multilineMath[0].text, "c^2");

	// 3. Fenced tex code inside list items + legitimate math after the list
	const listFenceLoose = [
		"- Example inside list:",
		"",
		"  ```tex",
		"  $x$",
		"  $$a + b$$",
		"  ```",
		"",
		"- Second item",
		"",
		"After list: $z^2 + 1$ and",
		"",
		"$$",
		"\\frac{1}{2}",
		"$$",
	].join("\n");
	const looseTokens = md.lexer(listFenceLoose);
	assert.ok(!JSON.stringify(looseTokens).includes("FHTMATH"));
	const looseCodes = collectCodeTexts(looseTokens);
	assert.equal(looseCodes.length, 1);
	assert.equal(looseCodes[0].text, "$x$\n$$a + b$$");
	const looseMath = collectMathTokens(looseTokens);
	assert.deepEqual(
		looseMath.map((t) => t.text),
		["z^2 + 1", "\\frac{1}{2}"],
	);

	// Tight list with fenced tex on first line of item
	const listFenceTight = [
		"- ```tex",
		"  $x$",
		"  ```",
		"",
		"Legitimate after: $\\alpha + \\beta$",
	].join("\n");
	const tightTokens = md.lexer(listFenceTight);
	assert.ok(!JSON.stringify(tightTokens).includes("FHTMATH"));
	assert.equal(collectCodeTexts(tightTokens).length, 1);
	assert.equal(collectCodeTexts(tightTokens)[0].text, "$x$");
	assert.deepEqual(
		collectMathTokens(tightTokens).map((t) => t.text),
		["\\alpha + \\beta"],
	);
});

test("short inline formulas match while currency, shell variables, code, and escaped dollars stay plain text", () => {
	const mathCases = [
		"$f(x)$", "$O(n)$", "$f'(x)$", "$(a, b)$", "$[a, b]$",
		"$x, y, z$", "$-x$", "$x!$", "$(a-b)/c$", "$0$",
	];
	for (const sample of mathCases) {
		const exprs = collectMathTokens(md.lexer(`so ${sample} holds`));
		assert.equal(exprs.length, 1, `expected math for ${sample}`);
		assert.ok(renderMathToString(exprs[0].text, false), `failed to compile ${sample}`);
	}

	const nonMathCases = [
		"costs $5 or $10",
		"echo $HOME and $PATH",
		"price: $5, tax $1.20.",
		"$3.50$ each",
		"`$x$` in code",
		"run `echo $$` for the pid",
		String.raw`\$x\$ and \$5`,
		String.raw`\$$x^2$$`,
		"an unfinished $x^2",
		"pay $5, then $10",
		"$5,$6 and $7",
		"cost is $5-$10",
		"$AU/$NZ rates",
		"set $a, $b and $c",
		"run $x; then $y",
		"got $20! and $30!",
		"$10 (was $12)",
		"$PATH:$HOME",
		"echo $a/$b",
		"$(pwd) and $(date)",
		"$f$(x) and the $n$th",
		"```latex\n$\\frac{x}{y}$\n```",
		"~~~tex\n\\begin{equation}\nx = 1\n\\end{equation}\n~~~",
		"    $x$\n    $$a + b$$",
		"`$x$\n$y$`",
		String.raw`write \begin{equation} to open one`,
		"\\begin{equation}\nx = 1",
		"$$\\frac{x}{",
	];
	for (const sample of nonMathCases) {
		const tokens = md.lexer(sample);
		assert.ok(!JSON.stringify(tokens).includes("FHTMATH"), `placeholder leaked for: ${sample}`);
		const exprs = collectMathTokens(tokens);
		assert.equal(exprs.length, 0, `unexpected math extracted from: ${sample}`);
	}
	assert.equal(looksLikeMath("3.50"), false);
	assert.equal(looksLikeMath("x^2"), true);
});

test("table cells preserve | and \\| inside math while keeping currency and code cells untouched", () => {
	const tableMd = [
		"| quantity | formula |",
		"|---|---|",
		"| absolute | $|x|$ |",
		"| conditional | $P(A | B)$ |",
		"| norm | $\\|x\\|$ |",
		"| price | tea $5 and cake $7 |",
		"| code | `a | b` and c \\| d |",
	].join("\n");
	const tokens = md.lexer(tableMd);
	const table = tokens.find((token) => token.type === "table");
	assert.ok(table && table.type === "table");
	assert.equal(table.rows.length, 5);
	for (const row of table.rows) {
		assert.equal(row.length, 2, "table row split unexpectedly on math pipe");
	}
	const exprs = collectMathTokens(tokens);
	assert.equal(exprs.length, 3);
	assert.deepEqual(
		exprs.map((e) => e.text),
		["|x|", "P(A | B)", "\\|x\\|"],
	);
	for (const expr of exprs) {
		assert.ok(renderMathToString(expr.text, false));
	}
});

test("display math works in list items, bare environments, trailing punctuation, and \\\\$$ endings", () => {
	const listMd = "- First item:\n  $$\n  E = mc^2\n  $$\n  and more\n- Second";
	const listExprs = collectMathTokens(md.lexer(listMd));
	assert.equal(listExprs.length, 1);
	assert.equal(listExprs[0].display, true);
	assert.equal(listExprs[0].text, "E = mc^2");

	const punctMd = "so:\n$$\n- x + y\n$$.\nnext";
	const punctTokens = md.lexer(punctMd);
	assert.ok(!punctTokens.some((tok) => tok.type === "list"), "math body must not become a Markdown list");
	const punctExprs = collectMathTokens(punctTokens);
	assert.equal(punctExprs.length, 1);
	assert.equal(punctExprs[0].display, true);

	const trailingSlash = collectMathTokens(md.lexer(String.raw`so $$a = 1 \\$$ holds`));
	assert.equal(trailingSlash.length, 1);
	assert.equal(trailingSlash[0].display, true);

	const bareEnv = collectMathTokens(md.lexer("Then:\n\n\\begin{equation}\nx = 1\n\\end{equation}\n\nafter"));
	assert.equal(bareEnv.length, 1);
	assert.equal(bareEnv[0].type, "mathBlock");
	assert.ok(renderMathToString(bareEnv[0].text, true));

	const multiLineParen = collectMathTokens(md.lexer("before\n\\(x +\ny\\)\nafter"));
	assert.equal(multiLineParen.length, 1);
	assert.equal(multiLineParen[0].display, false);
	assert.ok(renderMathToString(multiLineParen[0].text, false));
});

test("restrictive math defaults reject disallowed, malformed, deeply nested, and oversized TeX", () => {
	const rejected = [
		String.raw`\unknownmacro{x}`,
		String.raw`\frac{a}`,
		"x_{",
		String.raw`\begin{matrix}a&b\end{cases}`,
		String.raw`\begin{document}x\end{document}`,
		String.raw`\href{javascript:alert(1)}{x}`,
		String.raw`\url{https://evil.example}`,
		String.raw`\htmlClass{evil}{x}`,
		String.raw`\htmlStyle{color:red}{x}`,
		String.raw`\includegraphics{foo.png}`,
		String.raw`\input{/etc/passwd}`,
		String.raw`\newcommand{\x}{boom}\x`,
		String.raw`\def\x{boom}\x`,
		String.raw`\gdef\x{boom}\x`,
		"{".repeat(100) + "x" + "}".repeat(100),
		"x".repeat(MAX_MATH_SOURCE_LENGTH + 1),
	];
	for (const sample of rejected) {
		assert.equal(renderMathToString(sample, true), null, `expected fallback for: ${sample.slice(0, 60)}`);
	}
	assert.equal(isAllowedMathSource(String.raw`\href{javascript:alert(1)}{x}`), false);
	assert.equal(isAllowedMathSource(String.raw`\newcommand{\a}{b}`), false);
	assert.equal(isAllowedMathSource("x".repeat(MAX_MATH_SOURCE_LENGTH + 1)), false);
});

test("scoped draft, stored, and transcript session images validate bounds, roles, magic bytes, and symlinks", async (t) => {
	const root = await makeTempDir(t);
	const home = join(root, "home");
	const sessionA = join(home, "sessions", "sess-a");
	const sessionB = join(home, "sessions", "sess-b");
	await Promise.all([
		mkdir(join(sessionA, "images"), { recursive: true }),
		mkdir(join(sessionB, "images"), { recursive: true }),
	]);
	await writeFile(join(root, "secret.png"), pngC);

	const draftRef = storeImage(sessionA, "shot.png", pngA, home);
	const loadedDraft = readDraftImage(sessionA, draftRef.hash, home);
	assert.equal(loadedDraft.mime, "image/png");
	assert.equal(loadedDraft.dataUrl, pngADataUrl);

	assert.throws(() => readDraftImage(sessionB, draftRef.hash, home));
	assert.throws(() => readDraftImage(sessionA, "../secret.png", home));
	assert.throws(() => readDraftImage(sessionA, "not-a-hash", home));

	await writeFile(join(sessionA, "images", "0001.png"), pngB);
	const loadedStored = readStoredSessionImage(sessionA, "0001.png");
	assert.equal(loadedStored.mime, "image/png");
	assert.equal(loadedStored.name, "0001.png");
	assert.equal(loadedStored.dataUrl, pngBDataUrl);

	assert.throws(() => readStoredSessionImage(sessionA, "../secret.png"));
	assert.throws(() => readStoredSessionImage(sessionA, "sub/0001.png"));
	assert.throws(() => readStoredSessionImage(sessionB, "0001.png"));
	await writeFile(join(sessionA, "images", "0002.png"), Buffer.from("not an image"));
	assert.throws(() => readStoredSessionImage(sessionA, "0002.png"));
	if (process.platform !== "win32") {
		await symlink(join(root, "secret.png"), join(sessionA, "images", "0003.png"));
		assert.throws(() => readStoredSessionImage(sessionA, "0003.png"));
	}

	// Transcript-backed image validation
	await writeFile(
		join(sessionA, "transcript.json"),
		JSON.stringify({
			items: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "ok" },
						{ type: "input_image", image_url: pngBDataUrl },
						{ type: "input_image", image_url: "https://example.com/remote.png" },
						{ type: "input_image", image_url: `data:image/png;base64,${Buffer.from("not-png").toString("base64")}` },
					],
				},
				{
					role: "assistant",
					content: [{ type: "input_image", image_url: pngCDataUrl }],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
				},
			],
		}),
	);
	const loadedTranscript = readTranscriptSessionImage(sessionA, 0, 0, "steered.png");
	assert.equal(loadedTranscript.mime, "image/png");
	assert.equal(loadedTranscript.dataUrl, pngBDataUrl);
	assert.equal(loadedTranscript.name, "steered.png");
	// Reject remote URL, bad magic bytes, assistant role, tool_result user item, OOB/negative indices
	assert.throws(() => readTranscriptSessionImage(sessionA, 0, 1));
	assert.throws(() => readTranscriptSessionImage(sessionA, 0, 2));
	assert.throws(() => readTranscriptSessionImage(sessionA, 1, 0));
	assert.throws(() => readTranscriptSessionImage(sessionA, 2, 0));
	assert.throws(() => readTranscriptSessionImage(sessionA, -1, 0));
	assert.throws(() => readTranscriptSessionImage(sessionA, 99, 0));
	assert.throws(() => readTranscriptSessionImage(sessionA, 0, 99));
	if (process.platform !== "win32") {
		await symlink(join(sessionA, "transcript.json"), join(sessionB, "transcript.json"));
		assert.throws(() => readTranscriptSessionImage(sessionB, 0, 0));
	}
});

test("readHistoryReplay recovers Steer now (queued) images for identical-text turns without cross-binding or base64 leakage", async (t) => {
	const root = await makeTempDir(t);
	const dir = join(root, "steer-session");
	await Promise.all([
		mkdir(join(dir, "log"), { recursive: true }),
		mkdir(join(dir, "images"), { recursive: true }),
	]);
	await writeFile(join(dir, "images", "0001.png"), pngA);
	await writeFile(join(dir, "images", "0002.png"), pngC);

	const journal = [
		{ kind: "user", text: "Same prompt", images: 1, ts: 10 },
		{ kind: "tool_call", call_id: "c1", name: "bash", args: JSON.stringify({ command: "echo hi" }) },
		{ kind: "tool_result", call_id: "c1", exit_code: 0, duration_s: 0.1 },
		{ kind: "user", text: "Same prompt", images: 1, queued: true, steered: true, ts: 15 },
		{ kind: "assistant", text: "First reply" },
		{ kind: "user", text: "Same prompt", images: 1, ts: 20 },
		{ kind: "assistant", text: "Second reply" },
	];
	const items = [
		{
			role: "user",
			content: [
				{ type: "input_text", text: "Same prompt" },
				{ type: "input_image", image_url: pngADataUrl },
			],
		},
		{ type: "function_call", call_id: "c1", name: "bash", arguments: JSON.stringify({ command: "echo hi" }) },
		{ type: "function_call_output", call_id: "c1", output: "hi" },
		{
			role: "user",
			content: [
				{ type: "input_text", text: "Same prompt" },
				{ type: "input_image", image_url: pngBDataUrl },
			],
		},
		{ role: "assistant", content: [{ type: "output_text", text: "First reply" }] },
		{
			role: "user",
			content: [
				{ type: "input_text", text: "Same prompt" },
				{ type: "input_image", image_url: pngCDataUrl },
			],
		},
		{ role: "assistant", content: [{ type: "output_text", text: "Second reply" }] },
	];
	await writeFile(join(dir, "log", "journal.jsonl"), journal.map((ev) => JSON.stringify(ev)).join("\n") + "\n");
	await writeFile(join(dir, "transcript.json"), JSON.stringify({ items }));
	await writeFile(
		join(dir, "messages.json"),
		JSON.stringify([
			{ items: 0, commit: null, text: "Same prompt", time: 10, pictures: ["0001.png"] },
			{ items: 5, commit: null, text: "Same prompt", time: 20, pictures: ["0002.png"] },
		]),
	);

	const replay = readHistoryReplay({ directory: dir, items, provider: "openai-responses" });
	assert.ok(!JSON.stringify(replay.entries).includes("data:image/"), "entries must never carry raw base64");
	const users = replay.entries.filter((entry) => entry.kind === "user");
	assert.equal(users.length, 3);
	assert.equal(users[0].text, "Same prompt");
	assert.deepEqual(users[0].images, [{ kind: "stored", file: "0001.png", name: "0001.png" }]);
	assert.equal(users[1].text, "Same prompt");
	assert.deepEqual(users[1].images, [{ kind: "transcript", itemIndex: 3, imageIndex: 0, name: "image-1.png" }]);
	assert.equal(users[2].text, "Same prompt");
	assert.deepEqual(users[2].images, [{ kind: "stored", file: "0002.png", name: "0002.png" }]);
	assert.equal(readTranscriptSessionImage(dir, 3, 0, "image-1.png").dataUrl, pngBDataUrl);

	// Ambiguity fail-closed: if transcript lost one of the 3 identical turns (compaction), B must NOT cross-bind A or C!
	const compactedItems = items.filter((_, idx) => idx !== 3);
	const ambiguousReplay = readHistoryReplay({ directory: dir, items: compactedItems, provider: "openai-responses" });
	const ambiguousUsers = ambiguousReplay.entries.filter((entry) => entry.kind === "user");
	assert.equal(ambiguousUsers.length, 3);
	assert.deepEqual(ambiguousUsers[0].images, [{ kind: "stored", file: "0001.png", name: "0001.png" }]);
	assert.equal(ambiguousUsers[1].images, undefined);
	assert.equal(ambiguousUsers[1].text, "Same prompt\n[1 image]");
	assert.deepEqual(ambiguousUsers[2].images, [{ kind: "stored", file: "0002.png", name: "0002.png" }]);

	// Rewind after Steer now (keep Turn 0 + Steered B, drop Turn 1 C)
	const rewindDir = join(root, "steer-rewind");
	await Promise.all([mkdir(join(rewindDir, "log"), { recursive: true }), mkdir(join(rewindDir, "images"), { recursive: true })]);
	await writeFile(join(rewindDir, "images", "0001.png"), pngA);
	const rewindJournal = [...journal, { kind: "rewind", users: 1 }];
	const rewindItems = items.slice(0, 5);
	await writeFile(join(rewindDir, "log", "journal.jsonl"), rewindJournal.map((ev) => JSON.stringify(ev)).join("\n") + "\n");
	await writeFile(join(rewindDir, "transcript.json"), JSON.stringify({ items: rewindItems }));
	await writeFile(
		join(rewindDir, "messages.json"),
		JSON.stringify([{ items: 0, commit: null, text: "Same prompt", time: 10, pictures: ["0001.png"] }]),
	);
	const rewound = readHistoryReplay({ directory: rewindDir, items: rewindItems, provider: "openai-responses" });
	const rewoundUsers = rewound.entries.filter((entry) => entry.kind === "user");
	assert.equal(rewoundUsers.length, 2);
	assert.deepEqual(rewoundUsers[0].images, [{ kind: "stored", file: "0001.png", name: "0001.png" }]);
	assert.deepEqual(rewoundUsers[1].images, [{ kind: "transcript", itemIndex: 3, imageIndex: 0, name: "image-1.png" }]);
	assert.equal(readTranscriptSessionImage(rewindDir, 3, 0).dataUrl, pngBDataUrl);
});

test("readHistoryReplay recovers headless native-embedded images without messages.json across all four providers", async (t) => {
	const root = await makeTempDir(t);
	const cases = [
		{
			name: "openai-responses",
			provider: "openai-responses",
			items: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: "Inspect responses" },
						{ type: "input_image", image_url: pngADataUrl },
					],
				},
				{ role: "assistant", content: [{ type: "output_text", text: "Done" }] },
			],
			expectedDataUrl: pngADataUrl,
		},
		{
			name: "openai-chat",
			provider: "openai-chat",
			items: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Inspect chat" },
						{ type: "image_url", image_url: { url: pngBDataUrl } },
					],
				},
				{ role: "assistant", content: "Done" },
			],
			expectedDataUrl: pngBDataUrl,
		},
		{
			name: "anthropic",
			provider: "anthropic",
			items: [
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "tu_1", content: "ok" },
						{ type: "text", text: "Inspect anthropic" },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: pngC.toString("base64") } },
					],
				},
				{ role: "assistant", content: [{ type: "text", text: "Done" }] },
			],
			expectedDataUrl: pngCDataUrl,
		},
		{
			name: "gemini",
			provider: "gemini",
			items: [
				{
					role: "user",
					parts: [
						{ text: "Inspect gemini" },
						{ inlineData: { mimeType: "image/png", data: pngB.toString("base64") } },
					],
				},
				{ role: "model", parts: [{ text: "Done" }] },
			],
			expectedDataUrl: pngBDataUrl,
		},
	];

	for (const tc of cases) {
		// Native-only (no journal, no messages.json, no images/)
		const nativeDir = join(root, `native-${tc.name}`);
		await mkdir(nativeDir, { recursive: true });
		await writeFile(join(nativeDir, "transcript.json"), JSON.stringify({ items: tc.items }));
		const nativeReplay = readHistoryReplay({ directory: nativeDir, items: tc.items, provider: tc.provider });
		const nativeUsers = nativeReplay.entries.filter((e) => e.kind === "user");
		assert.equal(nativeUsers.length, 1, `${tc.name}: expected 1 native user`);
		assert.equal(nativeUsers[0].images?.length, 1, `${tc.name}: expected transcript image ref`);
		assert.equal(nativeUsers[0].images[0].kind, "transcript");
		const loadedNative = readTranscriptSessionImage(
			nativeDir,
			nativeUsers[0].images[0].itemIndex,
			nativeUsers[0].images[0].imageIndex,
		);
		assert.equal(loadedNative.dataUrl, tc.expectedDataUrl, `${tc.name}: mismatched native image bytes`);

		// Journal-backed headless (with journal.jsonl + context_only entry, no messages.json, no images/)
		const journalDir = join(root, `journal-${tc.name}`);
		await mkdir(join(journalDir, "log"), { recursive: true });
		const itemsWithContext = [
			{ role: "user", content: "Ran `$ pwd`" },
			...tc.items,
		];
		await writeFile(join(journalDir, "transcript.json"), JSON.stringify({ items: itemsWithContext }));
		const promptText = `Inspect ${tc.name === "gemini" ? "gemini" : tc.name === "openai-responses" ? "responses" : tc.name === "openai-chat" ? "chat" : "anthropic"}`;
		await writeFile(
			join(journalDir, "log", "journal.jsonl"),
			[
				{ kind: "user", text: "Ran `$ pwd`", context_only: true },
				{ kind: "user", text: promptText, images: 1 },
				{ kind: "assistant", text: "Done" },
			]
				.map((ev) => JSON.stringify(ev))
				.join("\n") + "\n",
		);
		const journalReplay = readHistoryReplay({ directory: journalDir, items: itemsWithContext, provider: tc.provider });
		const journalUsers = journalReplay.entries.filter((e) => e.kind === "user");
		assert.equal(journalUsers.length, 2, `${tc.name}: expected context_only + user`);
		assert.equal(journalUsers[0].images, undefined, `${tc.name}: context_only must not receive images`);
		assert.equal(journalUsers[1].images?.length, 1, `${tc.name}: journal headless user should recover transcript image`);
		assert.equal(journalUsers[1].images[0].kind, "transcript");
		const loadedJournal = readTranscriptSessionImage(
			journalDir,
			journalUsers[1].images[0].itemIndex,
			journalUsers[1].images[0].imageIndex,
		);
		assert.equal(loadedJournal.dataUrl, tc.expectedDataUrl);
	}
});

test("readHistoryReplay aligns restored user images across rewinds, mixed history, and hostile entries", async (t) => {
	const root = await makeTempDir(t);
	const dir = join(root, "session");
	await Promise.all([
		mkdir(join(dir, "log"), { recursive: true }),
		mkdir(join(dir, "images"), { recursive: true }),
	]);
	await writeFile(join(dir, "images", "0001.png"), pngA);
	await writeFile(join(dir, "images", "0002.png"), pngB);
	await writeFile(join(dir, "images", "0003.png"), pngC);
	await writeFile(join(dir, "images", "0004.png"), pngA);
	await writeFile(join(dir, "images", "0005.png"), pngB);
	await writeFile(join(root, "outside.png"), pngC);
	if (process.platform !== "win32") {
		await symlink(join(root, "outside.png"), join(dir, "images", "0099.png"));
	}

	const journal = [
		{ kind: "user", text: "First turn", images: 2, ts: 10 },
		{ kind: "assistant", text: "First answer" },
		{ kind: "user", text: "Rewound turn", images: 1, ts: 20 },
		{ kind: "assistant", text: "Rewound answer" },
		{ kind: "rewind", users: 1 },
		{ kind: "user", text: "Replacement turn", images: 2, ts: 30 },
		{ kind: "assistant", text: "Replacement answer" },
	];
	await writeFile(join(dir, "log", "journal.jsonl"), journal.map((ev) => JSON.stringify(ev)).join("\n") + "\n");
	await writeFile(
		join(dir, "messages.json"),
		JSON.stringify([
			{ items: 0, commit: null, text: "First turn", time: 10, pictures: ["0001.png", "0002.png", "../outside.png"] },
			{ items: 2, commit: null, text: "Replacement turn", time: 30, pictures: ["0004.png", "0099.png"] },
		]),
	);

	const replay = readHistoryReplay({ directory: dir, items: [], provider: "openai-responses" });
	const users = replay.entries.filter((entry) => entry.kind === "user");
	assert.equal(users.length, 2);
	assert.equal(users[0].text, "First turn");
	assert.deepEqual(users[0].images, [
		{ kind: "stored", file: "0001.png", name: "0001.png" },
		{ kind: "stored", file: "0002.png", name: "0002.png" },
	]);
	assert.equal(users[1].text, "Replacement turn");
	assert.deepEqual(users[1].images, [
		{ kind: "stored", file: "0004.png", name: "0004.png" },
	]);

	// Mixed history: Turn 0 URL-only (no stored pictures) followed by Turn 1 local PNGs
	const mixedDir = join(root, "mixed");
	await Promise.all([
		mkdir(join(mixedDir, "log"), { recursive: true }),
		mkdir(join(mixedDir, "images"), { recursive: true }),
	]);
	await writeFile(join(mixedDir, "images", "0001.png"), pngA);
	await writeFile(join(mixedDir, "images", "0002.png"), pngB);
	await writeFile(
		join(mixedDir, "log", "journal.jsonl"),
		[
			{ kind: "user", text: "Remote URL image", images: 1, ts: 10 },
			{ kind: "assistant", text: "Remote reply" },
			{ kind: "user", text: "Local images", images: 2, ts: 20 },
			{ kind: "assistant", text: "Local reply" },
		]
			.map((ev) => JSON.stringify(ev))
			.join("\n") + "\n",
	);
	await writeFile(
		join(mixedDir, "messages.json"),
		JSON.stringify([
			{ items: 0, commit: null, text: "Remote URL image", time: 10 },
			{ items: 2, commit: null, text: "Local images", time: 20, pictures: ["0001.png", "0002.png"] },
		]),
	);

	const mixedEntries = readHistory({ directory: mixedDir, items: [], provider: "openai-responses" });
	const mixedUsers = mixedEntries.filter((entry) => entry.kind === "user");
	assert.equal(mixedUsers.length, 2);
	assert.equal(mixedUsers[0].text, "Remote URL image\n[1 image]");
	assert.equal(mixedUsers[0].images, undefined);
	assert.equal(mixedUsers[1].text, "Local images");
	assert.deepEqual(mixedUsers[1].images, [
		{ kind: "stored", file: "0001.png", name: "0001.png" },
		{ kind: "stored", file: "0002.png", name: "0002.png" },
	]);
});

test("TimelineCache entriesEqual distinguishes draft, stored, and transcript user image references", () => {
	const draftEntry = {
		kind: "user",
		text: "Check images",
		images: [{ kind: "draft", hash: "a".repeat(64), name: "a.png" }],
	};
	const storedEntry = {
		kind: "user",
		text: "Check images",
		images: [{ kind: "stored", file: "0001.png", name: "0001.png" }],
	};
	const transcriptEntryA = {
		kind: "user",
		text: "Check images",
		images: [{ kind: "transcript", itemIndex: 1, imageIndex: 0, name: "image-1.png" }],
	};
	const transcriptEntryB = {
		kind: "user",
		text: "Check images",
		images: [{ kind: "transcript", itemIndex: 3, imageIndex: 0, name: "image-1.png" }],
	};
	const plainEntry = { kind: "user", text: "Check images" };
	assert.equal(entriesEqual([draftEntry], [draftEntry]), true);
	assert.equal(entriesEqual([draftEntry], [storedEntry]), false);
	assert.equal(entriesEqual([draftEntry], [plainEntry]), false);
	assert.equal(entriesEqual([storedEntry], [{ ...storedEntry }]), true);
	assert.equal(entriesEqual([transcriptEntryA], [{ ...transcriptEntryA }]), true);
	assert.equal(entriesEqual([transcriptEntryA], [transcriptEntryB]), false);
	assert.equal(entriesEqual([transcriptEntryA], [storedEntry]), false);
});

test("thumbnail and lightbox share in-flight reads, recover from an offline RPC, and renew an expired ticket only once", async () => {
	const expired = "/api/artifact-image?ticket=expired";
	const fresh = "/api/artifact-image?ticket=fresh";
	const calls = [];
	let online = false;
	const load = createImageLoader(async (failed) => {
		calls.push(failed);
		if (!online) throw new Error("Offline");
		return failed === expired ? fresh : expired;
	});
	await assert.rejects(load(), /Offline/);
	online = true;
	const img = () => ({
		src: "",
		async decode() { if (this.src !== fresh) throw new Error("Expired"); },
	});
	const thumb = img(), gallery = img();
	await Promise.all([thumb, gallery].map((target) => loadMessageImage(target, load, () => true)));
	assert.equal(thumb.src, fresh);
	assert.equal(gallery.src, fresh);
	assert.deepEqual(calls, [undefined, undefined, expired]);

	const broken = { src: "", async decode() { throw new Error("Cannot decode"); } };
	const failures = [];
	await assert.rejects(loadMessageImage(broken, async (failed) => {
		failures.push(failed);
		return failed ? fresh : expired;
	}, () => true), /Cannot decode/);
	assert.deepEqual(failures, [undefined, expired]);

	const dataReads = [];
	await assert.rejects(loadMessageImage(broken, async (failed) => {
		dataReads.push(failed);
		return "data:image/png;base64,";
	}, () => true), /Cannot decode/);
	assert.deepEqual(dataReads, [undefined]);
});

test("leaving the session or stepping past a slide drops its pending ticket renewal", async () => {
	const renewing = Promise.withResolvers();
	const nextUrl = Promise.withResolvers();
	const expired = "/api/artifact-image?ticket=outdated";
	let current = true;
	const img = { src: "", async decode() { throw new Error("Expired"); } };
	const finished = loadMessageImage(img, async (failed) => {
		if (!failed) return expired;
		renewing.resolve();
		return nextUrl.promise;
	}, () => current);
	await renewing.promise;
	current = false;
	nextUrl.resolve("/api/artifact-image?ticket=new");
	await finished;
	assert.equal(img.src, expired);
});

test("a rewind beyond the journal preview uses the surviving transcript turns", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "fht-history-rewind-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await mkdir(join(directory, "log"));
	const journal = join(directory, "log", "journal.jsonl");
	await writeFile(journal, "");
	await truncate(journal, 33 * 1024 * 1024);
	await appendFile(journal, "\n" + [
		{ kind: "user", text: "withdrawn question" },
		{ kind: "rewind", users: 1 },
		{ kind: "user", text: "replacement" },
	].map((event) => JSON.stringify(event)).join("\n") + "\n");
	const items = ["retained", "replacement"].map((text) => ({ role: "user", content: text }));
	const history = readHistoryReplay({ directory, items, provider: "openai-responses" });
	assert.deepEqual(history.entries.filter((entry) => entry.kind === "user").map((entry) => entry.text), ["retained", "replacement"]);
});
