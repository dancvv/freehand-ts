import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeSettings } from "@freehandts/host";
import { inspectPickedFile } from "../dist/composer-files-main.js";
import { attachedImages, prepareAttachedImagesAsync, readDraftImage, storeImage } from "../dist/composer-store.js";
import {
	buildImageDownloadFilename,
	extensionForImageMime,
	imageSourceToBlob,
} from "../dist/image-lightbox.js";
import { boundedCanvasDimensions, isAnimatedImageBytes } from "../dist/image-optimize-browser.js";
import { MAX_SINGLE_ITEM_BYTES } from "../dist/model-context.js";
import { modelMatchesSearch } from "../dist/model-manufacturer.js";
import { resolveModelRowProvider } from "../dist/model-picker.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
	"base64",
);
const TINY_JPEG = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
	0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

function makeHome(t, prefix = "fht-desktop-img-") {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "work");
	const stateFile = join(root, "desktop-state.json");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const prevHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
	});
	return { root, home, cwd, stateFile };
}

test("storeImage and attachedImages respect smaller per-session budgets without touching originals", async (t) => {
	const { home, root } = makeHome(t);
	const sessionDir = join(home, "sessions", "s-budget");
	mkdirSync(sessionDir, { recursive: true });

	const mediumPng = Buffer.concat([TINY_PNG, Buffer.alloc(12_000)]);
	const shrunk = Buffer.concat([TINY_JPEG, Buffer.alloc(40)]);
	const resizer = (bytes, _mime, budget) => (bytes.byteLength > budget ? shrunk : bytes);

	// Stored under a 4 MB budget keeps exact PNG bytes.
	const stored = storeImage(sessionDir, "shot.png", mediumPng, home, { maxBytes: 4_000_000, resizer });
	assert.equal(stored.hash, createHash("sha256").update(mediumPng).digest("hex"));

	// Sending under a tighter 2 KB model budget re-optimizes on the fly and publishes a matching converted draft ref.
	const parts = attachedImages(sessionDir, [stored], home, { maxBytes: 2_000, resizer });
	assert.equal(parts.length, 1);
	assert.equal(parts[0].image_url, `data:image/jpeg;base64,${shrunk.toString("base64")}`);
	const prepared = await prepareAttachedImagesAsync(sessionDir, [stored], home, { maxBytes: 2_000, resizer });
	assert.equal(prepared.length, 1);
	assert.notEqual(prepared[0].ref.hash, stored.hash);
	assert.equal(readDraftImage(sessionDir, prepared[0].ref.hash, home).mime, "image/jpeg");

	// Stored under a 6 MB budget stays readable as a draft preview even if sending limit later drops below 4 MB.
	const fiveMbPng = Buffer.concat([TINY_PNG, Buffer.alloc(5_000_000)]);
	const storedLarge = storeImage(sessionDir, "five-mb.png", fiveMbPng, home, { maxBytes: 6_000_000, resizer });
	const draftPreview = readDraftImage(sessionDir, storedLarge.hash, home);
	assert.equal(draftPreview.mime, "image/png");

	// inspectPickedFile accepts >4 MB up to 20 MB and leaves original file untouched on disk.
	const bigFile = join(root, "large.png");
	const bigPayload = Buffer.concat([TINY_PNG, Buffer.alloc(5_000_000)]);
	writeFileSync(bigFile, bigPayload);
	const beforeHash = createHash("sha256").update(readFileSync(bigFile)).digest("hex");
	const mockNative = {
		createThumbnailFromPath: async () => ({ isEmpty: () => true, toDataURL: () => "" }),
		createFromBuffer() {
			return {
				isEmpty: () => false,
				getSize: () => ({ width: 2000, height: 1500 }),
				resize() { return this; },
				toJPEG: () => shrunk,
				toPNG: () => TINY_PNG,
			};
		},
	};
	const picked = await inspectPickedFile({
		filePath: bigFile,
		sessionDir,
		homeDir: home,
		imageMaxBytes: 1_000_000,
		nativeImage: mockNative,
	});
	assert.equal(picked.kind, "image");
	assert.ok(picked.size > 0 && picked.size <= 1_000_000);
	assert.equal(createHash("sha256").update(readFileSync(bigFile)).digest("hex"), beforeHash);
});

test("DesktopWorkspace exposes meter.connectionName and per-connection/per-model imageMaxBytes", (t) => {
	const { home, stateFile } = makeHome(t);
	writeSettings({
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4300/v1",
		auth: "none",
		model: "tight-vision",
		image_max_bytes: 2_500_000,
		model_options: {
			"tight-vision": { image_max_bytes: 800_000 },
		},
		sandbox: "host",
		active_connection: "work-gw",
		connections: {
			"work-gw": {
				name: "Work Gateway",
				config: {
					provider: "openai-responses",
					api_base: "http://127.0.0.1:4300/v1",
					auth: "none",
					model: "tight-vision",
					image_max_bytes: 2_500_000,
					model_options: {
						"tight-vision": { image_max_bytes: 800_000 },
					},
				},
				models: ["openai/gpt-5", "anthropic/claude-sonnet-4.5", "tight-vision"],
			},
		},
	}, home);

	const ws = new DesktopWorkspace(stateFile);
	const initial = ws.view();
	assert.equal(initial.defaultConnection.connectionName, "Work Gateway");
	assert.equal(initial.defaultConnection.imageMaxBytes, 800_000);

	const created = ws.newSession();
	assert.equal(created.session.meter.connectionId, "work-gw");
	assert.equal(created.session.meter.connectionName, "Work Gateway");
	assert.equal(created.session.meter.imageMaxBytes, 800_000);
	assert.equal(ws.composerSession(created.session.meter.sessionId).imageMaxBytes, 800_000);
});

test("image lightbox helpers sanitize filenames, align MIME extensions, and decode data URLs", async () => {
	assert.equal(extensionForImageMime("image/png"), ".png");
	assert.equal(extensionForImageMime("image/jpeg; charset=utf-8"), ".jpg");
	assert.equal(extensionForImageMime("image/webp"), ".webp");
	assert.equal(extensionForImageMime("image/gif"), ".gif");

	assert.equal(buildImageDownloadFilename("Chart 1", "charts/report:final?.png", "image/png"), "report_final_.png");
	assert.equal(buildImageDownloadFilename("Screenshot", undefined, "image/jpeg"), "Screenshot.jpg");
	assert.equal(buildImageDownloadFilename("photo.png", undefined, "image/jpeg"), "photo.jpg");
	assert.equal(buildImageDownloadFilename("photo.jpeg", undefined, "image/jpeg"), "photo.jpeg");
	assert.equal(buildImageDownloadFilename("...", undefined, "image/webp"), "image.webp");

	const dataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
	const blob = await imageSourceToBlob(dataUrl);
	assert.equal(blob.type, "image/png");
	assert.deepEqual(Buffer.from(await blob.arrayBuffer()), TINY_PNG);
});

test("modelMatchesSearch and resolveModelRowProvider handle gateway routing, prefixes, and canvas bounds", () => {
	assert.equal(modelMatchesSearch("anthropic/claude-sonnet-4.5", "Work Gateway", "Work Gateway", "work-gw", "OpenAI Responses"), true);
	assert.equal(modelMatchesSearch("anthropic/claude-sonnet-4.5", "anthropic", "Work Gateway", "work-gw"), true);
	assert.equal(modelMatchesSearch("custom-internal-v1", "GitHub Copilot", "Company", "corp", "GitHub Copilot"), true);
	assert.equal(modelMatchesSearch("gpt-5", "openai", "Personal"), true);

	assert.equal(resolveModelRowProvider({ model: "gemini-2.5-pro", provider: "openai-responses", gateway: true }), "openai-chat");
	assert.equal(resolveModelRowProvider({ model: "claude-sonnet-4", provider: "openai-responses", gateway: true }), "anthropic");
	assert.equal(resolveModelRowProvider({ model: "gpt-5", provider: "openai-responses", gateway: true }), "openai-responses");

	const bounded = boundedCanvasDimensions(12_000, 12_000);
	assert.ok(bounded.width <= 4096 && bounded.height <= 4096);
	assert.ok(bounded.width * bounded.height <= 12_000_000);

	assert.ok(MAX_SINGLE_ITEM_BYTES >= 8 * Math.ceil(20_000_000 / 3) * 4);

	// Browser animation detector detects APNG acTL with multiple frames (sig + IHDR + acTL).
	const apng = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, ...new Array(13).fill(0), 0, 0, 0, 0]),
		Buffer.from([0x00, 0x00, 0x00, 0x08, 0x61, 0x63, 0x54, 0x4c, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
	]);
	assert.equal(isAnimatedImageBytes(apng), true);
	assert.equal(isAnimatedImageBytes(TINY_PNG), false);
});

test("ComposerEditor preserves batch attachment order across draft restore and session switches", async (t) => {
	const { ComposerEditor } = await import("../dist/composer-editor.js");
	const originalDoc = globalThis.document;
	globalThis.document = { createElement: () => ({}) };
	t.after(() => {
		if (originalDoc === undefined) delete globalThis.document;
		else globalThis.document = originalDoc;
	});
	const prompt = Object.assign(new EventTarget(), { value: "", closest: () => null });
	const chips = { replaceChildren() {} };
	const uploads = new Map();
	let savedDraft = { text: "", images: [], comments: [], version: 0 };
	const api = {
		async saveDraft(req) {
			savedDraft = {
				text: req.content.text,
				images: req.content.images.map((img) => ({ hash: img.hash, name: img.name })),
				comments: [...req.content.comments],
				version: req.version + 1,
			};
			return { ok: true, data: { kind: "saved", version: savedDraft.version } };
		},
		addImage(req) {
			const deferred = Promise.withResolvers();
			uploads.set(req.name, deferred);
			return deferred.promise;
		},
	};
	const editor = new ComposerEditor(api, prompt, chips, () => {}, () => {});
	editor.select("sess-a", { text: "", images: [], comments: [], version: 0 });
	editor.attach([
		{ name: "first.png", size: TINY_PNG.byteLength, arrayBuffer: async () => TINY_PNG },
		{ name: "second.png", size: TINY_PNG.byteLength, arrayBuffer: async () => TINY_PNG },
	]);
	await new Promise((done) => setImmediate(done));
	assert.ok(uploads.has("first.png") && uploads.has("second.png"));

	// second.png finishes first and saves to draft; then user switches to sess-b while first.png completes.
	uploads.get("second.png").resolve({ ok: true, data: { hash: "2".repeat(64), name: "second.png" } });
	await new Promise((done) => setTimeout(done, 25));
	editor.select("sess-b", { text: "", images: [], comments: [], version: 0 });
	uploads.get("first.png").resolve({ ok: true, data: { hash: "1".repeat(64), name: "first.png" } });
	await new Promise((done) => setTimeout(done, 25));

	// Switching back to sess-a deserializes savedDraft ([second.png]) and merges deferred first.png BEFORE second.png.
	editor.select("sess-a", structuredClone(savedDraft));
	await editor.flush();
	assert.deepEqual(
		editor.value().images.map((img) => img.name),
		["first.png", "second.png"],
	);
});
