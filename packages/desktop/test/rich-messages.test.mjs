import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Marked } from "marked";
import { readDraftImage, storeImage } from "../dist/composer-store.js";
import { readHistory, readHistoryReplay, readStoredSessionImage } from "../dist/history.js";
import {
	extractMathFromMarkdown,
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

async function makeTempDir(t) {
	const dir = await mkdtemp(join(tmpdir(), "freehand-rich-msg-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("offline math renders inline, block, matrices, cases, arrays, and annotations as pure MathML", () => {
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
	];
	for (const [markdown, expectedDisplay, expectedFragment] of samples) {
		const extracted = extractMathFromMarkdown(markdown);
		assert.equal(extracted.expressions.length, 1, `expected 1 formula for ${markdown}`);
		const expr = extracted.expressions[0];
		assert.equal(expr.display, expectedDisplay, `display mismatch for ${markdown}`);
		const mathml = renderMathToString(expr.source, expr.display);
		assert.ok(mathml, `expected MathML for ${markdown}`);
		assert.ok(mathml.includes("<math"), `missing <math> for ${markdown}`);
		assert.ok(mathml.includes('encoding="application/x-tex"'), `missing TeX annotation for ${markdown}`);
		assert.ok(mathml.includes(expectedFragment), `missing ${expectedFragment} in ${mathml}`);
		assert.ok(!/https?:\/\//i.test(mathml), `unexpected remote URL in ${mathml}`);
	}
});

test("short inline formulas match while currency, shell variables, code, and escaped dollars stay plain text", () => {
	const mathCases = [
		"$f(x)$", "$O(n)$", "$f'(x)$", "$(a, b)$", "$[a, b]$",
		"$x, y, z$", "$-x$", "$x!$", "$(a-b)/c$", "$0$",
	];
	for (const sample of mathCases) {
		const extracted = extractMathFromMarkdown(`so ${sample} holds`);
		assert.equal(extracted.expressions.length, 1, `expected math for ${sample}`);
		assert.ok(renderMathToString(extracted.expressions[0].source, false), `failed to compile ${sample}`);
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
		String.raw`write \begin{equation} to open one`,
		"\\begin{equation}\nx = 1",
		"$$\\frac{x}{",
	];
	for (const sample of nonMathCases) {
		const extracted = extractMathFromMarkdown(sample);
		assert.equal(extracted.expressions.length, 0, `unexpected math extracted from: ${sample}`);
	}
	assert.equal(looksLikeMath("3.50"), false);
	assert.equal(looksLikeMath("x^2"), true);
});

test("table cells preserve | and \\| inside math while keeping currency cells untouched", () => {
	const md = [
		"| quantity | formula |",
		"|---|---|",
		"| absolute | $|x|$ |",
		"| conditional | $P(A | B)$ |",
		"| norm | $\\|x\\|$ |",
		"| price | tea $5 and cake $7 |",
		"| code | `a | b` and c \\| d |",
	].join("\n");
	const extracted = extractMathFromMarkdown(md);
	assert.equal(extracted.expressions.length, 3);
	assert.deepEqual(
		extracted.expressions.map((e) => e.source),
		["|x|", "P(A | B)", "\\|x\\|"],
	);
	for (const expr of extracted.expressions) {
		assert.ok(renderMathToString(expr.source, false));
	}
	const marked = new Marked({ gfm: true });
	const tokens = marked.lexer(extracted.text);
	const table = tokens.find((token) => token.type === "table");
	assert.ok(table && table.type === "table");
	assert.equal(table.rows.length, 5);
	for (const row of table.rows) {
		assert.equal(row.length, 2, "table row split unexpectedly on math pipe");
	}
});

test("display math works in list items, bare environments, trailing punctuation, and \\\\$$ endings", () => {
	const listMd = "- First item:\n  $$\n  E = mc^2\n  $$\n  and more\n- Second";
	const listRes = extractMathFromMarkdown(listMd);
	assert.equal(listRes.expressions.length, 1);
	assert.equal(listRes.expressions[0].block, true);
	assert.equal(listRes.expressions[0].source, "E = mc^2");

	const punctMd = "so:\n$$\n- x + y\n$$.\nnext";
	const punctRes = extractMathFromMarkdown(punctMd);
	assert.equal(punctRes.expressions.length, 1);
	assert.equal(punctRes.expressions[0].display, true);
	assert.equal(punctRes.expressions[0].block, false);
	const marked = new Marked({ gfm: true });
	assert.ok(!marked.lexer(punctRes.text).some((tok) => tok.type === "list"));

	const trailingSlash = extractMathFromMarkdown(String.raw`so $$a = 1 \\$$ holds`);
	assert.equal(trailingSlash.expressions.length, 1);
	assert.equal(trailingSlash.expressions[0].display, true);

	const bareEnv = extractMathFromMarkdown("Then:\n\n\\begin{equation}\nx = 1\n\\end{equation}\n\nafter");
	assert.equal(bareEnv.expressions.length, 1);
	assert.equal(bareEnv.expressions[0].block, true);
	assert.ok(renderMathToString(bareEnv.expressions[0].source, true));

	const multiLineParen = extractMathFromMarkdown("before\n\\(x +\ny\\)\nafter");
	assert.equal(multiLineParen.expressions.length, 1);
	assert.equal(multiLineParen.expressions[0].display, false);
	assert.ok(renderMathToString(multiLineParen.expressions[0].source, false));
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

test("scoped draft and stored session images validate hashes, filenames, symlinks, and integrity", async (t) => {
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
	assert.equal(loadedDraft.dataUrl, `data:image/png;base64,${pngA.toString("base64")}`);

	// Cross-session draft read fails
	assert.throws(() => readDraftImage(sessionB, draftRef.hash, home));
	// Malformed draft hash fails
	assert.throws(() => readDraftImage(sessionA, "../secret.png", home));
	assert.throws(() => readDraftImage(sessionA, "not-a-hash", home));

	// Stored session image read succeeds for valid regular file
	await writeFile(join(sessionA, "images", "0001.png"), pngB);
	const loadedStored = readStoredSessionImage(sessionA, "0001.png");
	assert.equal(loadedStored.mime, "image/png");
	assert.equal(loadedStored.name, "0001.png");
	assert.equal(loadedStored.dataUrl, `data:image/png;base64,${pngB.toString("base64")}`);

	// Path traversal, non-images, cross-session, and symlinks are rejected
	assert.throws(() => readStoredSessionImage(sessionA, "../secret.png"));
	assert.throws(() => readStoredSessionImage(sessionA, "sub/0001.png"));
	assert.throws(() => readStoredSessionImage(sessionB, "0001.png"));
	await writeFile(join(sessionA, "images", "0002.png"), Buffer.from("not an image"));
	assert.throws(() => readStoredSessionImage(sessionA, "0002.png"));
	if (process.platform !== "win32") {
		await symlink(join(root, "secret.png"), join(sessionA, "images", "0003.png"));
		assert.throws(() => readStoredSessionImage(sessionA, "0003.png"));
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

	// Rewind scenario: Turn 0 (2 images), Turn 1 (1 image) rewound, then new Turn 1 (2 images) + hostile refs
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

test("TimelineCache entriesEqual distinguishes user turns with different image references", () => {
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
	const plainEntry = { kind: "user", text: "Check images" };
	assert.equal(entriesEqual([draftEntry], [draftEntry]), true);
	assert.equal(entriesEqual([draftEntry], [storedEntry]), false);
	assert.equal(entriesEqual([draftEntry], [plainEntry]), false);
	assert.equal(entriesEqual([storedEntry], [{ ...storedEntry }]), true);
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
