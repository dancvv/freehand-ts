import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionUiDirectory } from "@freehandts/host";
import { test } from "node:test";
import { attachedImages, readDraft, saveDraft, storeImage } from "../dist/composer-store.js";
import { emptyContent, messageFor } from "../dist/composer-types.js";
import { readHistory } from "../dist/history.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==", "base64");
async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "freehand-composer-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("two writers preserve the committed draft, processed attachment and line references", async (t) => {
	const home = await fixture(t);
	const dir = join(home, "sessions", "A");
	const b = join(home, "sessions", "B");
	await Promise.all([dir, b].map((path) => mkdir(path, { recursive: true })));
	const image = storeImage(dir, "测试.png", png);
	const comment = { path: "inner/example.ts", side: "old", startLine: 8, endLine: 10, text: "保留缩进" };
	const first = { text: "  开始\n    第二行", images: [image], comments: [comment] };
	assert.deepEqual(await saveDraft(dir, 0, first), { kind: "saved", version: 1 });
	const outcomes = await Promise.all(["甲", "乙"].map((text) => saveDraft(dir, 1, { ...first, text })));
	const saved = readDraft(dir);
	assert.deepEqual(outcomes.map((x) => x.kind).sort(), ["conflict", "saved"]);
	assert.deepEqual(outcomes.find((x) => x.kind === "conflict").current, saved);
	assert.deepEqual(saved.images, [image]);
	assert.deepEqual(saved.comments, [comment]);
	assert.match(messageFor(saved), /inner\/example.ts:8-10 \(old\)\n保留缩进/);
	assert.equal(attachedImages(dir, [image])[0].image_url, "data:image/png;base64," + png.toString("base64"));
	await assert.rejects(saveDraft(b, 0, first));
	assert.deepEqual(readDraft(b), { ...emptyContent, version: 0 });
	assert.throws(() => storeImage(dir, "not-image", Buffer.from("hello")));
	await writeFile(join(sessionUiDirectory(dir, "drafts", home), "ui-image-" + image.hash), Buffer.concat([png, Buffer.of(1)]));
	assert.throws(() => attachedImages(dir, [image]), /changed/);
});

test("interrupted journal results are reconciled only by recorded native call ID", async (t) => {
	const dir = await fixture(t);
	await Promise.all(["log", ".state"].map((name) => mkdir(join(dir, name))));
	const journal = join(dir, "log", "journal.jsonl");
	const events = [{ kind: "user", text: "work" }];
	for (const [id, complete] of [["saved", true], ["finished", true], ["unknown", false]]) {
		events.push({ kind: "tool_call", call_id: id, args: JSON.stringify({ command: id }) });
		if (complete) events.push({ kind: "tool_result", call_id: id, exit_code: 0 });
	}
	const write = () => writeFile(journal, events.map((x) => JSON.stringify(x)).join("\n") + "\n");
	await write();
	const read = () => readHistory({ directory: dir, items: [{ type: "function_call_output", call_id: "saved", output: "ok" }], provider: "openai-responses", checkInterrupted: true }).filter((x) => x.kind === "note").map((x) => x.text);
	assert.equal(read().length, 2);
	assert.match(read()[0], /journal records a result.*finished/);
	assert.match(read()[1], /outcome is unknown.*unknown/);
	await writeFile(join(dir, ".state", "session.lock"), JSON.stringify({ pid: process.pid }));
	assert.deepEqual(read(), []);
	await rm(join(dir, ".state", "session.lock"));
	events.push({ kind: "turn_end", status: "replied" });
	await write();
	assert.deepEqual(read(), []);
	assert.ok((await readFile(journal, "utf8")).includes("unknown"));
});

test("late saves, image bytes and attachment replies cannot write into a newly selected editor", async (t) => {
	const { ComposerEditor } = await import("../dist/composer-editor.js");
	const original = globalThis.document;
	globalThis.document = { createElement: () => ({}) };
	t.after(() => { if (original === undefined) delete globalThis.document; else globalThis.document = original; });
	const prompt = Object.assign(new EventTarget(), { value: "", closest: () => null });
	const chips = { replaceChildren(...rows) { this.rows = rows; } };
	const errors = [];
	const writes = [];
	const uploads = [];
	const api = {
		saveDraft(request) {
			const reply = Promise.withResolvers();
			writes.push({ ...request, reply });
			return reply.promise;
		},
		addImage(request) {
			const reply = Promise.withResolvers();
			uploads.push({ ...request, reply });
			return reply.promise;
		},
	};
	const editor = new ComposerEditor(api, prompt, chips, () => {}, (error) => errors.push(error));
	const set = (text) => { prompt.value = text; prompt.dispatchEvent(new Event("input")); };
	const tick = () => new Promise((done) => setImmediate(done));
	const ok = (data) => ({ ok: true, data });
	editor.select("a", { ...emptyContent, version: 2 });
	set("A");
	const bytes = Promise.withResolvers();
	editor.attach([{ name: "slow-read.png", size: 9, arrayBuffer: () => bytes.promise },
		{ name: "slow-upload.png", size: 9, arrayBuffer: async () => png }]);
	await tick();
	assert.equal(uploads.length, 1);
	assert.equal(writes[0].sessionId, "a");
	editor.select("b", { ...emptyContent, text: "B old", version: 10 });
	assert.equal(editor.importing, false);
	set("B new");
	assert.equal(writes[1].sessionId, "b");
	assert.equal(writes[1].version, 10);
	assert.equal(writes[1].content.text, "B new");
	writes[0].reply.resolve(ok({ kind: "conflict", current: { ...emptyContent, text: "A peer", version: 99 } }));
	uploads[0].reply.resolve(ok({ hash: "a".repeat(64), name: "A.png" }));
	bytes.resolve(png);
	await tick();
	assert.equal(uploads.length, 1);
	assert.equal(editor.savedVersion, 10);
	assert.equal(editor.unsettled, true);
	assert.deepEqual(chips.rows, []);
	writes[1].reply.resolve(ok({ kind: "saved", version: 11 }));
	await editor.flush();
	assert.deepEqual(editor.value(), { ...emptyContent, text: "B new" });
	assert.equal(editor.savedVersion, 11);
	assert.equal(editor.unsettled, false);
	editor.attach([{ name: "before-clear.png", size: 9, arrayBuffer: async () => png }]);
	await tick();
	set("B final");
	editor.clear();
	uploads[1].reply.resolve(ok({ hash: "b".repeat(64), name: "B.png" }));
	writes[2].reply.resolve(ok({ kind: "saved", version: 12 }));
	await tick();
	assert.equal(writes[3].version, 12);
	assert.deepEqual(writes[3].content, emptyContent);
	writes[3].reply.resolve(ok({ kind: "saved", version: 13 }));
	await editor.flush();
	assert.deepEqual(editor.value(), emptyContent);
	assert.deepEqual(errors, []);

	// Follow-up scratch editing with setPersistSuspended(true) must NOT overwrite persisted draft on disk.
	const writesBeforeScratch = writes.length;
	editor.setPersistSuspended(true);
	editor.applyContent({ ...emptyContent, text: "Editing pending item" }, "b", false);
	set("Editing pending item modified");
	await editor.flushSave();
	assert.equal(writes.length, writesBeforeScratch);
	editor.setPersistSuspended(false);
	editor.applyContent({ ...emptyContent, text: "Restored draft" }, "b", false);
	assert.equal(writes.length, writesBeforeScratch);
	assert.equal(editor.value().text, "Restored draft");
});
