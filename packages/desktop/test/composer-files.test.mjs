import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	classifyAttachment,
	formatFilesForModel,
	isTextFile,
	mergeFileAttachments,
	quotePath,
	splitMessageFiles,
	TEXT_FILE_MAX_BYTES,
} from "../dist/composer-files-format.js";
import {
	discoverSlashCommands,
	expandSlashCommand,
	inspectPickedFile,
	searchComposerFiles,
} from "../dist/composer-files-main.js";
import { ComposerFilesPopup } from "../dist/composer-files-popup.js";
import { ComposerEditor } from "../dist/composer-editor.js";
import { readDraft, saveDraft } from "../dist/composer-store.js";
import { emptyContent, messageFor } from "../dist/composer-types.js";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
	"base64",
);
const pngDataUrl = "data:image/png;base64," + png.toString("base64");

async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "freehand-composer-files-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("classifies images, text MIME/extensions, and Office/binary documents per upstream rules", () => {
	assert.equal(classifyAttachment({ name: "photo.png", type: "image/png" }), "image");
	assert.equal(classifyAttachment({ name: "photo.webp", type: "image/webp" }), "image");
	assert.equal(classifyAttachment({ name: "vector.svg", type: "image/svg+xml" }), "binary");

	const textMimes = [
		"text/plain",
		"application/json",
		"application/ld+json",
		"application/xml",
		"application/xhtml+xml",
		"application/yaml",
		"application/x-yaml",
		"application/toml",
		"application/javascript",
		"application/typescript",
		"application/x-sh",
		"application/sql",
	];
	for (const type of textMimes) {
		assert.equal(isTextFile({ name: "no-extension", type }), true, `expected text for ${type}`);
		assert.equal(classifyAttachment({ name: "no-extension", type }), "text");
	}
	assert.equal(classifyAttachment({ name: "Makefile", type: "" }), "text");
	assert.equal(classifyAttachment({ name: "notes.py", type: "" }), "text");

	// Office OpenXML ZIP containers must NOT match text MIME rules.
	assert.equal(
		classifyAttachment({
			name: "doc.docx",
			type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		}),
		"binary",
	);
	assert.equal(
		classifyAttachment({
			name: "sheet.xlsx",
			type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		}),
		"binary",
	);
	assert.equal(
		classifyAttachment({
			name: "deck.pptx",
			type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		}),
		"binary",
	);
	assert.equal(classifyAttachment({ name: "paper.pdf", type: "application/pdf" }), "binary");
});

test("formats text files with dynamic fences and local path cards matching upstream bbf24ccf", () => {
	const files = [
		{ kind: "path", name: "考勤统计-1.xls", size: 17, path: "/Users/example/drag/考勤统计-1.xls" },
		{ kind: "path", name: '月度 "final" 1.xlsx', size: 120, path: '/Users/example/drag/月度 "final" 1.xlsx' },
		{ kind: "text", name: "notes.py", size: 14, text: "print('```')\n" },
	];
	const formatted = formatFilesForModel("帮我分析考勤", files);
	assert.equal(
		formatted,
		[
			"帮我分析考勤",
			"/Users/example/drag/考勤统计-1.xls",
			JSON.stringify('/Users/example/drag/月度 "final" 1.xlsx'),
			"notes.py:\n````py\nprint('```')\n````",
		].join("\n\n"),
	);
	assert.equal(messageFor({ ...emptyContent, text: "帮我分析考勤", files }), formatted);
	assert.equal(quotePath("/tmp/a b.pdf"), '"/tmp/a b.pdf"');
	assert.equal(quotePath("/tmp/ab.pdf"), "/tmp/ab.pdf");

	const split = splitMessageFiles('Please inspect\n\n"/tmp/my report.pdf"\n\n```sh\n/tmp/not-a-card.pdf\n```');
	assert.deepEqual(split.files, [{ kind: "path", name: "my report.pdf", path: "/tmp/my report.pdf" }]);
	assert.equal(split.text, "Please inspect\n\n```sh\n/tmp/not-a-card.pdf\n```");
});

test("draft store persists text and path attachments with validation and preserves backward compatibility", async (t) => {
	const home = await fixture(t);
	const sessionDir = join(home, "sessions", "S1");
	await mkdir(sessionDir, { recursive: true });

	const files = [
		{ kind: "text", name: "a.txt", size: 5, text: "hello" },
		{ kind: "path", name: "paper.pdf", size: 1024, path: "/external/paper.pdf", preview: pngDataUrl },
	];
	const saved = await saveDraft(sessionDir, 0, { ...emptyContent, text: "check", files }, home);
	assert.deepEqual(saved, { kind: "saved", version: 1 });

	const loaded = readDraft(sessionDir, home);
	assert.deepEqual(loaded.files, files);

	// Reject NUL bytes in text files and invalid preview URLs.
	await assert.rejects(
		saveDraft(
			sessionDir,
			1,
			{ ...emptyContent, files: [{ kind: "text", name: "bad.txt", size: 1, text: "\u0000" }] },
			home,
		),
	);
	await assert.rejects(
		saveDraft(
			sessionDir,
			1,
			{ ...emptyContent, files: [{ kind: "path", name: "x.pdf", path: "/tmp/x.pdf", preview: "javascript:alert(1)" }] },
			home,
		),
	);

	// Deduplicate path cards on merge while retaining distinct text files.
	const merged = mergeFileAttachments(
		[{ kind: "path", name: "paper.pdf", path: "/external/paper.pdf" }],
		[
			{ kind: "path", name: "paper.pdf", path: "/external/paper.pdf" },
			{ kind: "text", name: "notes.txt", size: 2, text: "ok" },
		],
	);
	assert.equal(merged.length, 2);
});

test("slash commands respect trust boundaries, override precedence, skills, and safe $ARGUMENTS expansion", async (t) => {
	const root = await fixture(t);
	const home = join(root, "home");
	const project = join(root, "repo");
	await Promise.all([
		mkdir(join(home, "commands"), { recursive: true }),
		mkdir(join(project, ".freehandts", "commands"), { recursive: true }),
		mkdir(join(project, ".freehandts", "skills", "audit-skill"), { recursive: true }),
	]);
	await writeFile(
		join(home, "commands", "greet.md"),
		"---\ndescription: user greeting\n---\nHello $ARGUMENTS from user.",
	);
	await writeFile(
		join(project, ".freehandts", "commands", "greet.md"),
		"---\ndescription: project greeting\n---\nProject hello $ARGUMENTS.",
	);
	await writeFile(
		join(project, ".freehandts", "commands", "secret.md"),
		"# Project only\nDo project work.",
	);
	await writeFile(
		join(project, ".freehandts", "skills", "audit-skill", "SKILL.md"),
		"---\nname: audit-skill\ndescription: Audit code carefully\n---\nSteps here.\n",
	);

	// Untrusted project: only builtins + user commands, NO project commands or project skills.
	const untrusted = discoverSlashCommands({ cwd: project, project: false, homeDir: home });
	assert.ok(untrusted.some((c) => c.name === "init" && c.kind === "builtin"));
	assert.ok(untrusted.some((c) => c.name === "review" && c.kind === "builtin"));
	assert.ok(untrusted.some((c) => c.name === "greet" && c.description === "user greeting"));
	assert.equal(untrusted.some((c) => c.name === "secret"), false);
	assert.equal(untrusted.some((c) => c.name === "audit-skill"), false);

	// Trusted project: project overrides user command and exposes project skills/commands.
	const trusted = discoverSlashCommands({ cwd: project, project: true, homeDir: home });
	assert.ok(trusted.some((c) => c.name === "greet" && c.description === "project greeting"));
	assert.ok(trusted.some((c) => c.name === "secret" && c.description === "Project only"));
	assert.ok(trusted.some((c) => c.name === "audit-skill" && c.kind === "skill"));

	// Expansion: preserves $& / $$ safely, appends trailing args when no $ARGUMENTS, skips leading-space.
	assert.equal(
		expandSlashCommand({ cwd: project, text: "/greet $& $$ world", project: true, homeDir: home }),
		"Project hello $& $$ world.",
	);
	assert.equal(
		expandSlashCommand({ cwd: project, text: "/secret extra context", project: true, homeDir: home }),
		"# Project only\nDo project work.\n\nextra context",
	);
	assert.match(
		expandSlashCommand({ cwd: project, text: "/audit-skill focus on auth", project: true, homeDir: home }),
		/^Use the `audit-skill` skill: read .*SKILL\.md first and follow it\.\n\nfocus on auth$/,
	);
	assert.equal(expandSlashCommand({ cwd: project, text: " /greet world", project: true, homeDir: home }), null);
	assert.equal(expandSlashCommand({ cwd: project, text: "/secret", project: false, homeDir: home }), null);
});

test("@ file search stays strictly inside workspace cwd and respects .gitignore", async (t) => {
	const root = await fixture(t);
	const project = join(root, "project");
	const outside = join(root, "outside");
	await Promise.all([
		mkdir(join(project, "src"), { recursive: true }),
		mkdir(outside, { recursive: true }),
	]);
	await writeFile(join(project, ".gitignore"), "ignored.log\n");
	await writeFile(join(project, "ignored.log"), "secret");
	await writeFile(join(project, "src", "helper.ts"), "export const x = 1;\n");
	await writeFile(join(project, "README.md"), "# Project\n");
	await writeFile(join(project, 'quoted"name.ts'), "export const q = 1;\n");
	await writeFile(join(project, "中文.ts"), "export const zh = 1;\n");
	await writeFile(join(outside, "outside-secret.txt"), "external");

	execFileSync("git", ["init", "-q"], { cwd: project });

	const all = await searchComposerFiles(project, "");
	assert.ok(all.includes("src/helper.ts"));
	assert.ok(all.includes("src/"));
	assert.ok(all.includes("README.md"));
	assert.ok(all.includes('quoted"name.ts'), `Expected unescaped quoted filename, got: ${JSON.stringify(all)}`);
	assert.ok(all.includes("中文.ts"), `Expected unescaped Unicode filename, got: ${JSON.stringify(all)}`);
	assert.equal(all.includes("ignored.log"), false);
	assert.equal(all.some((entry) => entry.includes("outside")), false);

	const matches = await searchComposerFiles(project, "help");
	assert.equal(matches[0], "src/helper.ts");
	const quotedMatches = await searchComposerFiles(project, 'quoted"');
	assert.equal(quotedMatches[0], 'quoted"name.ts');
	const unicodeMatches = await searchComposerFiles(project, "中文");
	assert.equal(unicodeMatches[0], "中文.ts");
});

test("inspectPickedFile handles external image, text, oversized/NUL errors, and binary path cards", async (t) => {
	const root = await fixture(t);
	const home = join(root, "home");
	const sessionDir = join(home, "sessions", "S2");
	const external = join(root, "external");
	await Promise.all([mkdir(sessionDir, { recursive: true }), mkdir(external, { recursive: true })]);

	const imgPath = join(external, "shot.png");
	const txtPath = join(external, "notes.ts");
	const nulPath = join(external, "nul.txt");
	const bigPath = join(external, "big.txt");
	const pdfPath = join(external, "report.pdf");
	await Promise.all([
		writeFile(imgPath, png),
		writeFile(txtPath, "const ok = true;\n"),
		writeFile(nulPath, Buffer.from([65, 0, 66])),
		writeFile(bigPath, "x".repeat(TEXT_FILE_MAX_BYTES + 1)),
		writeFile(pdfPath, Buffer.from("%PDF-1.4\nbinary")),
	]);

	const imgRes = await inspectPickedFile({ filePath: imgPath, sessionDir, homeDir: home });
	assert.equal(imgRes.kind, "image");
	assert.equal(imgRes.image.name, "shot.png");

	const txtRes = await inspectPickedFile({ filePath: txtPath, sessionDir, homeDir: home });
	assert.equal(txtRes.kind, "text");
	assert.equal(txtRes.text, "const ok = true;\n");

	const nulRes = await inspectPickedFile({ filePath: nulPath, sessionDir, homeDir: home });
	assert.equal(nulRes.kind, "error");
	assert.equal(nulRes.error, "Not a text file");

	const bigRes = await inspectPickedFile({ filePath: bigPath, sessionDir, homeDir: home });
	assert.equal(bigRes.kind, "error");
	assert.match(bigRes.error, /Too large/);

	const fakeNativeImage = {
		async createThumbnailFromPath() {
			return { isEmpty: () => false, toDataURL: () => pngDataUrl };
		},
	};
	const pdfRes = await inspectPickedFile({
		filePath: pdfPath,
		sessionDir,
		homeDir: home,
		nativeImage: fakeNativeImage,
	});
	assert.equal(pdfRes.kind, "path");
	assert.equal(pdfRes.path, pdfPath);
	if (process.platform === "darwin" || process.platform === "win32") {
		assert.equal(pdfRes.preview, pngDataUrl);
	}
});

test("ComposerEditor blocks send while reading, cancels reads, isolates sessions, and handles Shift+drop & native path cards", async (t) => {
	const originalDoc = globalThis.document;
	globalThis.document = { createElement: () => ({}) };
	t.after(() => {
		if (originalDoc === undefined) delete globalThis.document;
		else globalThis.document = originalDoc;
	});

	const prompt = Object.assign(new EventTarget(), {
		value: "",
		readOnly: false,
		selectionStart: 0,
		selectionEnd: 0,
		closest: () => null,
		focus: () => {},
		setRangeText(text, start, end) {
			this.value = this.value.slice(0, start) + text + this.value.slice(end);
		},
		setSelectionRange(start, end) {
			this.selectionStart = start;
			this.selectionEnd = end;
		},
	});
	const chips = { rows: [], hidden: true, replaceChildren(...rows) { this.rows = rows; } };
	const saves = [];
	const thumbnailPromises = [];
	const paths = new Map();
	const api = {
		saveDraft(req) {
			saves.push(req);
			return Promise.resolve({ ok: true, data: { kind: "saved", version: req.version + 1 } });
		},
		addImage() {
			return Promise.resolve({ ok: true, data: { hash: "a".repeat(64), name: "img.png" } });
		},
		composerFilePath(file) {
			return paths.get(file) ?? "";
		},
		composerFileThumbnail(file) {
			const deferred = Promise.withResolvers();
			thumbnailPromises.push({ file, deferred });
			return deferred.promise;
		},
	};
	const tick = () => new Promise((resolve) => setImmediate(resolve));

	const editor = new ComposerEditor(api, prompt, chips, () => {}, () => {});
	editor.select("sess-a", { ...emptyContent, version: 0 });

	// 1. Slow text read blocks sending; cancel discards late resolution.
	const cancelledRead = Promise.withResolvers();
	editor.attach([{ name: "cancel.txt", type: "text/plain", size: 5, text: () => cancelledRead.promise }]);
	assert.equal(editor.importing, true);
	assert.equal(chips.rows.length, 1);
	chips.rows[0].onclick(); // Cancel read
	assert.equal(editor.importing, false);
	assert.equal(chips.rows.length, 0);
	cancelledRead.resolve("late content");
	await tick();
	assert.equal(editor.value().files, undefined);

	// 2. Slow text read survives switch A -> B -> A without leaking into B.
	const slowA = Promise.withResolvers();
	editor.attach([{ name: "slow-a.txt", type: "text/plain", size: 7, text: () => slowA.promise }]);
	assert.equal(editor.importing, true);
	editor.select("sess-b", { ...emptyContent, text: "Draft B", version: 1 });
	assert.equal(editor.importing, false);
	assert.equal(chips.rows.length, 0);

	slowA.resolve("from A\n");
	await tick();
	assert.equal(editor.value().text, "Draft B");
	assert.equal(editor.value().files, undefined);

	// Return to A: slow-a.txt appears in A and saves cleanly.
	editor.select("sess-a", { ...emptyContent, text: "Draft A", version: 2 });
	await tick();
	assert.equal(editor.importing, false);
	assert.deepEqual(editor.value().files, [{ kind: "text", name: "slow-a.txt", size: 7, text: "from A\n" }]);

	// 3. Binary file with native path creates non-blocking card; removal wins over late thumbnail; Shift+drop inserts path.
	const pdfFile = { name: "my report.pdf", type: "application/pdf", size: 1200 };
	paths.set(pdfFile, "/Users/test/my report.pdf");
	editor.attach([pdfFile]);
	assert.equal(editor.importing, false);
	assert.equal(editor.value().files?.length, 2);
	assert.equal(editor.value().files?.[1].kind, "path");
	await tick();
	assert.equal(thumbnailPromises.length, 1);
	// Remove the path card before thumbnail arrives
	chips.rows[1].onclick();
	assert.equal(editor.value().files?.length, 1);
	thumbnailPromises[0].deferred.resolve({ ok: true, data: pngDataUrl });
	await tick();
	assert.equal(editor.value().files?.length, 1);

	// Shift+drop inserts quoted path directly without creating a card or requesting thumbnail.
	prompt.value = "Inspect";
	prompt.selectionStart = 7;
	prompt.selectionEnd = 7;
	editor.attach([pdfFile], { asPaths: true });
	assert.equal(prompt.value, 'Inspect "/Users/test/my report.pdf"');
	assert.equal(editor.value().files?.length, 1);
	assert.equal(thumbnailPromises.length, 1);

	// 4. Failed attachment blocks only its own session.
	editor.attach([{ name: "no-path.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 10 }]);
	assert.equal(editor.hasAttachmentError, true);
	editor.select("sess-b", { ...emptyContent, text: "Draft B", version: 2 });
	assert.equal(editor.hasAttachmentError, false);
});

test("ComposerFilesPopup ignores stale async @ responses after Escape or session switch", async (t) => {
	const originalDoc = globalThis.document;
	const prompt = Object.assign(new EventTarget(), {
		value: "@hel",
		readOnly: false,
		selectionStart: 4,
		selectionEnd: 4,
	});
	globalThis.document = {
		activeElement: prompt,
		createElement: () => ({
			setAttribute() {},
			append() {},
			addEventListener() {},
		}),
	};
	t.after(() => {
		if (originalDoc === undefined) delete globalThis.document;
		else globalThis.document = originalDoc;
	});

	const popupEl = {
		hidden: true,
		children: [],
		replaceChildren(...nodes) { this.children = nodes; },
		append(node) { this.children.push(node); },
		querySelector() { return null; },
	};
	let activeSession = "sess-a";
	const searches = [];
	const notices = [];
	let ranUi = false;
	const calls = [];

	const popup = new ComposerFilesPopup({
		prompt,
		popup: popupEl,
		activeSessionId: () => activeSession,
		getCommands: () => [{ name: "greet", description: "Say hi", kind: "file" }],
		searchFiles: (sessionId, query) => {
			const deferred = Promise.withResolvers();
			searches.push({ sessionId, query, deferred });
			return deferred.promise;
		},
		uiCommands: [
			{
				key: "/diff",
				aliases: ["/review"],
				tier: "core",
				detail: "Review diff",
				run: (call) => {
					ranUi = true;
					calls.push(call);
				},
			},
			{
				key: "/quote",
				tier: "extra",
				detail: "Quote latest",
				run: (call) => {
					calls.push(call);
					return "retainDraft";
				},
			},
		],
		replaceText: (text) => { prompt.value = text; return true; },
		onNotice: (msg) => notices.push(msg),
	});

	const first = popup.suggest();
	assert.equal(popup.isPending, true);
	// User switches session before search completes.
	activeSession = "sess-b";
	searches[0].deferred.resolve(["src/helper.ts"]);
	await first;
	assert.equal(popup.isOpen, false);
	assert.equal(popupEl.hidden, true);

	// Bare `/` opens only core UI commands plus custom commands; typing `/qu` surfaces extra commands.
	prompt.value = "/";
	prompt.selectionStart = 1;
	prompt.selectionEnd = 1;
	await popup.suggest();
	assert.equal(popup.isOpen, true);
	assert.equal(popupEl.children.length, 2); // /diff (core) + /greet (custom), NOT /quote (extra)

	prompt.value = "/qu";
	prompt.selectionStart = 3;
	prompt.selectionEnd = 3;
	await popup.suggest();
	assert.equal(popup.isOpen, true);
	assert.equal(popupEl.children.length, 1); // /quote matches typed query

	// Slash resolution: UI command runs (with aliases + preserved args), retainDraft preserves draft,
	// model commands and literal paths pass through, unknown commands block with notice.
	assert.equal(popup.resolveSubmit("/diff   HEAD~1  --stat"), "handled");
	assert.equal(ranUi, true);
	assert.equal(calls.at(-1)?.token, "/diff");
	assert.equal(calls.at(-1)?.rawArgs, "HEAD~1  --stat");
	assert.equal(popup.resolveSubmit("/review"), "handled");
	assert.equal(calls.at(-1)?.token, "/review");
	assert.equal(popup.resolveSubmit("/quote"), "retainDraft");
	assert.equal(popup.resolveSubmit("/greet world"), "message");
	assert.equal(popup.resolveSubmit("/usr/local/bin/tool"), "message");
	assert.equal(popup.resolveSubmit(" /unknown"), "message");
	assert.equal(popup.resolveSubmit("/unknown"), "unknown");
	assert.match(notices[0], /\/unknown is not a command here/);
});

test("attached native images convert into upstream Responses, Chat Completions, and Anthropic blocks", async (t) => {
	const { getProvider } = await import("@freehandts/core");
	const { attachedImages, storeImage } = await import("../dist/composer-store.js");
	const home = await fixture(t);
	const sessionDir = join(home, "sessions", "IMG1");
	await mkdir(sessionDir, { recursive: true });

	const stored = storeImage(sessionDir, "shot.png", png, home);
	const imageParts = attachedImages(sessionDir, [stored], home);
	const parts = [{ type: "input_text", text: "Describe this" }, ...imageParts];

	const responsesMsg = getProvider("openai-responses").user(parts);
	assert.equal(responsesMsg.content[1].type, "input_image");
	assert.equal(responsesMsg.content[1].image_url, pngDataUrl);

	const chatMsg = getProvider("openai-chat").user(parts);
	assert.equal(chatMsg.content[1].type, "image_url");
	assert.equal(chatMsg.content[1].image_url.url, pngDataUrl);

	const anthropicMsg = getProvider("anthropic").user(parts);
	assert.deepEqual(anthropicMsg.content[1], {
		type: "image",
		source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
	});
});
