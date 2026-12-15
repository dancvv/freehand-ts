import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { imageMime } from "@freehandts/core";
import {
	isAnimatedImage,
	MAX_IMAGE_INPUT_BYTES,
	modelChanges,
	newSessionConfig,
	optimizeImageBytes,
	optimizeImageBytesAsync,
	optimizeImageFile,
	resolveImageMaxBytes,
	writeSettings,
	type NativeImageOptimizer,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { TerminalImages } from "@freehandts/cli";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WX4tQAAAABJRU5ErkJggg==",
	"base64",
);
const TINY_JPEG = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
	0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

function crc32(buf: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		crc ^= buf[i]!;
		for (let bit = 0; bit < 8; bit += 1) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const typeBuf = Buffer.from(type, "ascii");
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.byteLength, 0);
	const body = Buffer.concat([typeBuf, data]);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([lenBuf, body, crcBuf]);
}

function makeLargePng(width: number, height: number): Buffer {
	const stride = width * 3 + 1;
	const raw = Buffer.alloc(stride * height);
	let seed = 0x12345678;
	for (let y = 0; y < height; y += 1) {
		const rowOffset = y * stride;
		raw[rowOffset] = 0;
		for (let x = 0; x < width; x += 1) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			const px = rowOffset + 1 + x * 3;
			raw[px] = (seed >>> 24) & 0xff;
			raw[px + 1] = (seed >>> 16) & 0xff;
			raw[px + 2] = (seed >>> 8) & 0xff;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	const idat = deflateSync(raw, { level: 0 });
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", idat),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

test("optimizeImageBytes preserves under-budget images byte-for-byte and rejects >20 MB inputs", () => {
	const kept = optimizeImageBytes(TINY_PNG, 4_000_000);
	assert.equal(kept.optimized, false);
	assert.equal(kept.mime, "image/png");
	assert.equal(kept.bytes, TINY_PNG);

	const oversized = Buffer.alloc(MAX_IMAGE_INPUT_BYTES + 1);
	TINY_PNG.copy(oversized, 0);
	assert.throws(() => optimizeImageBytes(oversized, 4_000_000), /20 MB/);
	assert.throws(() => optimizeImageBytes(oversized, 25_000_000), /20 MB/);
	assert.throws(() => optimizeImageBytes(Buffer.from("plain text"), 4_000_000), /Unsupported image/);
});

test("top-level image_max_bytes does not block saved active profile hydration", (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-img-profile-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const settings = {
		image_max_bytes: 2_000_000,
		active_connection: "anth",
		connections: {
			anth: {
				name: "Anthropic Saved",
				config: {
					provider: "anthropic",
					api_base: "https://api.anthropic.com",
					model: "claude-sonnet-4-5",
					auth: "api_key",
					api_key_env: "ANTHROPIC_API_KEY",
				},
			},
		},
	};
	const cfg = newSessionConfig(home, { interactive: true, homeDir: home, settings });
	assert.equal(cfg["provider"], "anthropic");
	assert.equal(cfg["model"], "claude-sonnet-4-5");
	assert.equal(cfg["connection_id"], "anth");
	assert.equal(cfg["image_max_bytes"], 2_000_000);
});

test("optimizeImageBytes flattens transparent pixels onto white for nativeImage and rejects oversized animated images", async () => {
	let flattenedBuffer: Buffer | null = null;
	const mockNative: NativeImageOptimizer = {
		createFromBuffer() {
			return {
				isEmpty: () => false,
				getSize: () => ({ width: 1, height: 1 }),
				resize() { return this; },
				toBitmap: () => Buffer.from([0, 0, 0, 0]),
				toJPEG: () => TINY_JPEG,
				toPNG: () => TINY_PNG,
			};
		},
		createFromBitmap(buf) {
			flattenedBuffer = Buffer.from(buf);
			return {
				isEmpty: () => false,
				getSize: () => ({ width: 1, height: 1 }),
				resize() { return this; },
				toJPEG: () => TINY_JPEG,
				toPNG: () => TINY_PNG,
			};
		},
	};
	const oversized = Buffer.concat([TINY_PNG, Buffer.alloc(1000)]);
	const out = optimizeImageBytes(oversized, 500, { nativeImage: mockNative });
	assert.equal(out.optimized, true);
	assert.deepEqual(flattenedBuffer, Buffer.from([255, 255, 255, 255]));
	const asyncOut = await optimizeImageBytesAsync(oversized, 500, { resizer: () => TINY_JPEG });
	assert.equal(asyncOut.optimized, true);

	// Minimal two-frame APNG (IHDR + acTL with num_frames = 2 + IEND)
	const actlData = Buffer.alloc(8);
	actlData.writeUInt32BE(2, 0);
	actlData.writeUInt32BE(0, 4);
	const ihdrData = Buffer.alloc(13);
	ihdrData.writeUInt32BE(1, 0);
	ihdrData.writeUInt32BE(1, 4);
	ihdrData[8] = 8;
	ihdrData[9] = 2;
	const animatedPng = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdrData),
		pngChunk("acTL", actlData),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
	assert.equal(isAnimatedImage(animatedPng), true);
	assert.equal(optimizeImageBytes(animatedPng, 1000).optimized, false);
	assert.throws(() => optimizeImageBytes(animatedPng, 10), /Animated image/);

	// Minimal two-frame GIF89a (2 image descriptors 0x2c)
	const animatedGif = Buffer.from([
		0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
		0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
		0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
		0x3b,
	]);
	assert.equal(isAnimatedImage(animatedGif), true);
	assert.equal(optimizeImageBytes(animatedGif, 1000).optimized, false);
	assert.throws(() => optimizeImageBytes(animatedGif, 10), /Animated image/);
});

test("explicit provider switch resets prior provider image_max_bytes", (t) => {
	const root = mkdtempSync(join(tmpdir(), "fht-sdk-img-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeSettings(
		{
			provider: "openai-responses",
			api_base: "https://api.openai.com/v1",
			auth: "none",
			model: "tight-model",
			image_max_bytes: 500_000,
			model_options: {
				"tight-model": { image_max_bytes: 123_456 },
			},
		},
		root,
	);
	const session = FreehandSession.open({ cwd: root, homeDir: root });
	assert.equal(session.agent.cfg.image_max_bytes, 123_456);
	session.switchModel("claude-sonnet-4-5", { provider: "anthropic" });
	assert.equal(session.agent.cfg.provider, "anthropic");
	assert.equal(session.agent.cfg.image_max_bytes, 4_000_000);
});

test("optimizeImageBytes uses nativeImage optimizer progressively until fitting smaller budgets", () => {
	const oversized = Buffer.concat([TINY_PNG, Buffer.alloc(600_000)]);
	const seenSizes: Array<{ width: number; height: number }> = [];
	const mockNative: NativeImageOptimizer = {
		createFromBuffer() {
			const makeHandle = (width: number, height: number) => ({
				isEmpty: () => false,
				getSize: () => ({ width, height }),
				resize(opts: { readonly width?: number; readonly height?: number }) {
					const nextW = opts.width ?? width;
					const nextH = opts.height ?? height;
					seenSizes.push({ width: nextW, height: nextH });
					return makeHandle(nextW, nextH);
				},
				toJPEG(quality: number) {
					const approx = Math.floor((width * height * quality) / 1000);
					return Buffer.concat([TINY_JPEG, Buffer.alloc(approx)]);
				},
				toPNG: () => TINY_PNG,
			});
			return makeHandle(3200, 2400);
		},
	};

	const result = optimizeImageBytes(oversized, 120_000, { nativeImage: mockNative });
	assert.equal(result.optimized, true);
	assert.equal(result.mime, "image/jpeg");
	assert.ok(result.bytes.byteLength <= 120_000);
	assert.ok(seenSizes.length > 0);
	assert.ok(seenSizes.every((s) => Math.abs(s.width / s.height - 4 / 3) < 0.02));
});

test("optimizeImageFile resizes a >4 MB PNG without mutating the original file on disk", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "fht-img-opt-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const largePng = makeLargePng(1400, 1100);
	assert.ok(largePng.byteLength > 4_000_000, `expected >4MB synthetic PNG, got ${largePng.byteLength}`);
	const filePath = join(dir, "capture.png");
	writeFileSync(filePath, largePng);
	const beforeHash = sha256(readFileSync(filePath));

	const resizer = process.platform === "darwin" ? undefined : () => TINY_JPEG;
	const optimized = optimizeImageFile(filePath, 4_000_000, resizer ? { resizer } : undefined);
	assert.equal(optimized.optimized, true);
	assert.ok(optimized.bytes.byteLength <= 4_000_000);
	assert.ok(imageMime(optimized.bytes));
	assert.equal(sha256(readFileSync(filePath)), beforeHash);
});

test("per-connection and per-model image_max_bytes propagate through newSessionConfig and modelChanges", (t) => {
	const home = mkdtempSync(join(tmpdir(), "fht-img-cfg-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const settings = {
		provider: "openai-responses",
		api_base: "http://127.0.0.1:4100/v1",
		auth: "none",
		model: "model-small",
		image_max_bytes: 2_000_000,
		model_options: {
			"model-small": { image_max_bytes: 750_000 },
		},
	};
	const cfg = newSessionConfig(home, { interactive: true, homeDir: home, settings });
	assert.equal(cfg["image_max_bytes"], 750_000);
	assert.equal(resolveImageMaxBytes(cfg, "model-small"), 750_000);

	const switched = modelChanges(cfg, "model-default", home);
	assert.equal(switched["image_max_bytes"], 2_000_000);
	assert.equal(resolveImageMaxBytes({ ...cfg, ...switched }, "model-default"), 2_000_000);

	// SDK overrides with both connection image_max_bytes and per-model image_max_bytes must match UI and sender,
	// while keeping the connection override in model_defaults for subsequent model switches.
	const fromOverrides = newSessionConfig(home, {
		interactive: true,
		homeDir: home,
		overrides: {
			model: "small",
			image_max_bytes: 10_000,
			model_options: { small: { image_max_bytes: 1_000 } },
		},
	});
	assert.equal(fromOverrides["image_max_bytes"], 1_000);
	assert.equal(resolveImageMaxBytes(fromOverrides, "small"), 1_000);
	const switchedOverride = modelChanges(fromOverrides, "other-model", home);
	assert.equal(switchedOverride["image_max_bytes"], 10_000);
});

test("TerminalImages preserves inline attachment order across pasted tokens and file paths and re-optimizes on tighter budget", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "fht-tui-img-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const firstPath = join(dir, "first.png");
	const pastedPath = join(dir, "middle.png");
	const lastPath = join(dir, "last.png");
	const imgFirst = Buffer.concat([TINY_PNG, Buffer.alloc(10)]);
	const imgMiddle = Buffer.concat([TINY_PNG, Buffer.alloc(500)]);
	const imgLast = Buffer.concat([TINY_PNG, Buffer.alloc(20)]);
	writeFileSync(firstPath, imgFirst);
	writeFileSync(pastedPath, imgMiddle);
	writeFileSync(lastPath, imgLast);

	const shrunkMiddle = Buffer.concat([TINY_JPEG, Buffer.alloc(5)]);
	const images = new TerminalImages({
		resizer: (bytes, _mime, maxBytes) => (bytes.byteLength > maxBytes ? shrunkMiddle : bytes),
	});
	const token = images.fromPaste(pastedPath, dir, 4_000_000).trim();
	assert.equal(token, "[Image #1]");

	const warnings: string[] = [];
	const prompt = images.message(`Compare first.png with ${token} and last.png`, dir, 200, (w) => warnings.push(w));
	assert.deepEqual(warnings, []);
	assert.equal(prompt.images.length, 3);
	assert.equal(prompt.images[0]!.image_url, `data:image/png;base64,${imgFirst.toString("base64")}`);
	assert.equal(prompt.images[1]!.image_url, `data:image/jpeg;base64,${shrunkMiddle.toString("base64")}`);
	assert.equal(prompt.images[2]!.image_url, `data:image/png;base64,${imgLast.toString("base64")}`);
});
