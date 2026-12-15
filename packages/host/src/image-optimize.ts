import { execFile, spawnSync } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, imageMime, isJsonObject, type JsonObject } from "@freehandts/core";

export const MAX_IMAGE_INPUT_BYTES = 20_000_000;

const DIMENSION_LADDER = [2560, 2048, 1600, 1280, 1024, 768, 512, 384, 256] as const;
const QUALITY_LADDER = [85, 72, 60, 48] as const;
const SIPS_QUALITY_LADDER = [82, 62, 46] as const;
const OVERALL_TIMEOUT_MS = 20_000;

export interface NativeImageHandle {
	isEmpty(): boolean;
	getSize(): { readonly width: number; readonly height: number };
	resize(options: { readonly width?: number; readonly height?: number; readonly quality?: "good" | "better" | "best" }): NativeImageHandle;
	toJPEG(quality: number): Buffer;
	toPNG(): Buffer;
	toBitmap?(): Buffer;
}

export interface NativeImageOptimizer {
	createFromBuffer(buffer: Buffer): NativeImageHandle;
	createFromBitmap?(buffer: Buffer, options: { readonly width: number; readonly height: number }): NativeImageHandle;
}

export type ImageResizerFn = (
	bytes: Uint8Array,
	mime: string,
	maxBytes: number,
) => Uint8Array | null;

export interface OptimizeImageOptions {
	readonly maxInputBytes?: number;
	readonly nativeImage?: NativeImageOptimizer | null;
	readonly resizer?: ImageResizerFn | null;
	readonly timeoutMs?: number;
}

export interface ImageOptimizeResult {
	readonly bytes: Uint8Array;
	readonly mime: string;
	readonly optimized: boolean;
	readonly originalBytes: number;
}

function positiveInt(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return null;
	return Math.floor(value);
}

export function resolveImageMaxBytes(config: JsonObject | null | undefined, model?: string): number {
	if (!config) return DEFAULT_CONFIG.image_max_bytes;
	const targetModel = (model ?? (typeof config["model"] === "string" ? config["model"] : "")).trim();
	const options = config["model_options"];
	if (targetModel && isJsonObject(options)) {
		const modelEntry = options[targetModel];
		if (isJsonObject(modelEntry)) {
			const override = positiveInt(modelEntry["image_max_bytes"]);
			if (override !== null) return override;
		}
	}
	const configured = positiveInt(config["image_max_bytes"]);
	return configured ?? DEFAULT_CONFIG.image_max_bytes;
}

export function formatImageByteLimit(bytes: number): string {
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 1e6) return `${(bytes / 1000).toFixed(bytes % 1000 === 0 ? 0 : 1)} KB`;
	return `${(bytes / 1e6).toFixed(bytes % 1e6 === 0 ? 0 : 1)} MB`;
}

export function isAnimatedImage(bytes: Uint8Array): boolean {
	// Animated PNG (APNG): PNG header containing an acTL chunk with num_frames > 1 before IDAT.
	if (
		bytes.byteLength >= 33 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		let offset = 8;
		while (offset + 12 <= bytes.byteLength) {
			const length =
				((bytes[offset]! << 24) |
					(bytes[offset + 1]! << 16) |
					(bytes[offset + 2]! << 8) |
					bytes[offset + 3]!) >>>
				0;
			const t0 = bytes[offset + 4]!;
			const t1 = bytes[offset + 5]!;
			const t2 = bytes[offset + 6]!;
			const t3 = bytes[offset + 7]!;
			const dataStart = offset + 8;
			// "acTL"
			if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4c && length >= 8 && dataStart + 4 <= bytes.byteLength) {
				const numFrames =
					((bytes[dataStart]! << 24) |
						(bytes[dataStart + 1]! << 16) |
						(bytes[dataStart + 2]! << 8) |
						bytes[dataStart + 3]!) >>>
					0;
				return numFrames > 1;
			}
			// "IDAT" or "IEND"
			if (
				(t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) ||
				(t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44)
			) {
				break;
			}
			const next = dataStart + length + 4;
			if (next <= offset) break;
			offset = next;
		}
		return false;
	}

	// Animated GIF: header GIF87a/GIF89a with >= 2 image descriptors (0x2c)
	if (
		bytes.byteLength >= 14 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		let offset = 13;
		const packed = bytes[10]!;
		if (packed & 0x80) {
			const gctSize = 3 * (1 << ((packed & 0x07) + 1));
			offset += gctSize;
		}
		let frames = 0;
		while (offset < bytes.byteLength) {
			const introducer = bytes[offset++]!;
			if (introducer === 0x3b) break;
			if (introducer === 0x2c) {
				frames += 1;
				if (frames >= 2) return true;
				if (offset + 9 > bytes.byteLength) break;
				const lctPacked = bytes[offset + 8]!;
				offset += 9;
				if (lctPacked & 0x80) {
					offset += 3 * (1 << ((lctPacked & 0x07) + 1));
				}
				if (offset >= bytes.byteLength) break;
				offset += 1; // LZW min code size
				while (offset < bytes.byteLength) {
					const subLen = bytes[offset++]!;
					if (subLen === 0) break;
					offset += subLen;
				}
				continue;
			}
			if (introducer === 0x21) {
				if (offset >= bytes.byteLength) break;
				offset += 1; // extension label
				while (offset < bytes.byteLength) {
					const subLen = bytes[offset++]!;
					if (subLen === 0) break;
					offset += subLen;
				}
				continue;
			}
			break;
		}
		return false;
	}

	// Animated WebP: RIFF....WEBP containing VP8X animation bit (0x02) or ANIM chunk
	if (
		bytes.byteLength >= 16 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		let offset = 12;
		while (offset + 8 <= bytes.byteLength) {
			const c0 = bytes[offset]!;
			const c1 = bytes[offset + 1]!;
			const c2 = bytes[offset + 2]!;
			const c3 = bytes[offset + 3]!;
			const size =
				(bytes[offset + 4]! |
					(bytes[offset + 5]! << 8) |
					(bytes[offset + 6]! << 16) |
					(bytes[offset + 7]! << 24)) >>>
				0;
			const dataStart = offset + 8;
			// "VP8X"
			if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58 && dataStart < bytes.byteLength) {
				if ((bytes[dataStart]! & 0x02) !== 0) return true;
			}
			// "ANIM"
			if (c0 === 0x41 && c1 === 0x4e && c2 === 0x49 && c3 === 0x4d) {
				return true;
			}
			offset = dataStart + size + (size & 1);
		}
	}
	return false;
}

function extForMime(mime: string): string {
	switch (mime) {
		case "image/png":
			return ".png";
		case "image/jpeg":
			return ".jpg";
		case "image/gif":
			return ".gif";
		case "image/webp":
			return ".webp";
		default:
			return ".img";
	}
}

function scaledDimensions(width: number, height: number, maxEdge: number): { width: number; height: number } {
	if (width <= 0 || height <= 0) return { width: maxEdge, height: maxEdge };
	if (width >= height) {
		return { width: maxEdge, height: Math.max(1, Math.round((height * maxEdge) / width)) };
	}
	return { width: Math.max(1, Math.round((width * maxEdge) / height)), height: maxEdge };
}

function flattenOnWhite(
	handle: NativeImageHandle,
	nativeImage: NativeImageOptimizer,
): NativeImageHandle {
	if (typeof handle.toBitmap !== "function" || typeof nativeImage.createFromBitmap !== "function") {
		return handle;
	}
	const { width, height } = handle.getSize();
	if (width <= 0 || height <= 0) return handle;
	const bitmap = handle.toBitmap();
	const expected = width * height * 4;
	if (bitmap.byteLength !== expected) return handle;
	let hasAlpha = false;
	for (let i = 3; i < expected; i += 4) {
		if (bitmap[i]! < 255) {
			hasAlpha = true;
			break;
		}
	}
	if (!hasAlpha) return handle;
	const flattened = Buffer.allocUnsafe(expected);
	for (let i = 0; i < expected; i += 4) {
		const a = bitmap[i + 3]!;
		if (a === 255) {
			flattened[i] = bitmap[i]!;
			flattened[i + 1] = bitmap[i + 1]!;
			flattened[i + 2] = bitmap[i + 2]!;
			flattened[i + 3] = 255;
		} else {
			const inv = 255 - a;
			flattened[i] = Math.min(255, bitmap[i]! + inv);
			flattened[i + 1] = Math.min(255, bitmap[i + 1]! + inv);
			flattened[i + 2] = Math.min(255, bitmap[i + 2]! + inv);
			flattened[i + 3] = 255;
		}
	}
	const result = nativeImage.createFromBitmap(flattened, { width, height });
	return result.isEmpty() ? handle : result;
}

function optimizeWithNativeImage(
	bytes: Uint8Array,
	maxBytes: number,
	nativeImage: NativeImageOptimizer,
	deadline?: number,
): Uint8Array | null {
	try {
		if (deadline !== undefined && remainingBudgetMs(deadline) <= 0) return null;
		const base = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
		if (base.isEmpty()) return null;
		const { width, height } = base.getSize();
		const maxSide = Math.max(width, height);
		const flatBase = flattenOnWhite(base, nativeImage);

		for (const quality of QUALITY_LADDER) {
			if (deadline !== undefined && remainingBudgetMs(deadline) <= 0) return null;
			const jpeg = flatBase.toJPEG(quality);
			if (jpeg.byteLength > 0 && jpeg.byteLength <= maxBytes && imageMime(jpeg)) {
				return new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
			}
			if (jpeg.byteLength > maxBytes * 3) break;
		}

		for (const targetEdge of DIMENSION_LADDER) {
			if (deadline !== undefined && remainingBudgetMs(deadline) <= 0) return null;
			if (maxSide > 0 && targetEdge >= maxSide) continue;
			const next = scaledDimensions(width, height, targetEdge);
			const resized = flatBase.resize({ width: next.width, height: next.height, quality: "best" });
			if (resized.isEmpty()) continue;
			for (const quality of QUALITY_LADDER) {
				if (deadline !== undefined && remainingBudgetMs(deadline) <= 0) return null;
				const jpeg = resized.toJPEG(quality);
				if (jpeg.byteLength > 0 && jpeg.byteLength <= maxBytes && imageMime(jpeg)) {
					return new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
				}
				if (jpeg.byteLength > maxBytes * 3) break;
			}
		}
	} catch {
		return null;
	}
	return null;
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function optimizeWithNativeImageAsync(
	bytes: Uint8Array,
	maxBytes: number,
	nativeImage: NativeImageOptimizer,
	deadline: number,
): Promise<Uint8Array | null> {
	try {
		await yieldToEventLoop();
		if (remainingBudgetMs(deadline) <= 0) return null;
		const base = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
		if (base.isEmpty()) return null;
		const { width, height } = base.getSize();
		const maxSide = Math.max(width, height);
		await yieldToEventLoop();
		if (remainingBudgetMs(deadline) <= 0) return null;
		const flatBase = flattenOnWhite(base, nativeImage);

		for (const quality of QUALITY_LADDER) {
			await yieldToEventLoop();
			if (remainingBudgetMs(deadline) <= 0) return null;
			const jpeg = flatBase.toJPEG(quality);
			if (jpeg.byteLength > 0 && jpeg.byteLength <= maxBytes && imageMime(jpeg)) {
				return new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
			}
			if (jpeg.byteLength > maxBytes * 3) break;
		}

		for (const targetEdge of DIMENSION_LADDER) {
			if (maxSide > 0 && targetEdge >= maxSide) continue;
			await yieldToEventLoop();
			if (remainingBudgetMs(deadline) <= 0) return null;
			const next = scaledDimensions(width, height, targetEdge);
			const resized = flatBase.resize({ width: next.width, height: next.height, quality: "best" });
			if (resized.isEmpty()) continue;
			for (const quality of QUALITY_LADDER) {
				await yieldToEventLoop();
				if (remainingBudgetMs(deadline) <= 0) return null;
				const jpeg = resized.toJPEG(quality);
				if (jpeg.byteLength > 0 && jpeg.byteLength <= maxBytes && imageMime(jpeg)) {
					return new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
				}
				if (jpeg.byteLength > maxBytes * 3) break;
			}
		}
	} catch {
		return null;
	}
	return null;
}

function readValidOutput(path: string, maxBytes: number): Uint8Array | null {
	try {
		const buf = readFileSync(path);
		if (buf.byteLength > 0 && buf.byteLength <= maxBytes && imageMime(buf)) {
			return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
		}
	} catch {
		return null;
	}
	return null;
}

async function readValidOutputAsync(path: string, maxBytes: number): Promise<Uint8Array | null> {
	try {
		const buf = await readFile(path);
		if (buf.byteLength > 0 && buf.byteLength <= maxBytes && imageMime(buf)) {
			return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
		}
	} catch {
		return null;
	}
	return null;
}

function remainingBudgetMs(deadline: number): number {
	return Math.max(0, deadline - Date.now());
}

const POWERSHELL_CONVERTER_SCRIPT = [
	"Add-Type -AssemblyName System.Drawing;",
	"$inPath = $env:FHT_IMG_IN; $outPath = $env:FHT_IMG_OUT; $limit = [int64]$env:FHT_IMG_MAX;",
	"$codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1;",
	"if (-not $codec) { exit 2 }",
	"$img = [Drawing.Image]::FromFile($inPath);",
	"try {",
	"  if ($img.PropertyIdList -contains 0x0112) {",
	"    $orient = [BitConverter]::ToUInt16($img.GetPropertyItem(0x0112).Value, 0);",
	"    switch ($orient) {",
	"      2 { $img.RotateFlip([Drawing.RotateFlipType]::RotateNoneFlipX) }",
	"      3 { $img.RotateFlip([Drawing.RotateFlipType]::Rotate180FlipNone) }",
	"      4 { $img.RotateFlip([Drawing.RotateFlipType]::Rotate180FlipX) }",
	"      5 { $img.RotateFlip([Drawing.RotateFlipType]::Rotate90FlipX) }",
	"      6 { $img.RotateFlip([Drawing.RotateFlipType]::Rotate90FlipNone) }",
	"      7 { $img.RotateFlip([Drawing.RotateFlipType]::Rotate270FlipX) }",
	"      8 { $img.RotateFlip([Drawing.RotateFlipType]::Rotate270FlipNone) }",
	"    }",
	"    $img.RemovePropertyItem(0x0112);",
	"  }",
	"  $w = $img.Width; $h = $img.Height; $maxSide = [Math]::Max($w, $h);",
	"  $edges = @(0, 2560, 2048, 1600, 1280, 1024, 768, 512, 384, 256);",
	"  $quals = @(85, 72, 60, 48);",
	"  foreach ($edge in $edges) {",
	"    if ($edge -gt 0 -and $edge -ge $maxSide) { continue }",
	"    $nw = $w; $nh = $h;",
	"    if ($edge -gt 0) {",
	"      if ($w -ge $h) { $nw = $edge; $nh = [Math]::Max(1, [int][Math]::Round($h * $edge / $w)) }",
	"      else { $nh = $edge; $nw = [Math]::Max(1, [int][Math]::Round($w * $edge / $h)) }",
	"    }",
	"    $bmp = New-Object Drawing.Bitmap($nw, $nh);",
	"    try {",
	"      $g = [Drawing.Graphics]::FromImage($bmp);",
	"      try {",
	"        $g.Clear([Drawing.Color]::White);",
	"        $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;",
	"        $g.DrawImage($img, 0, 0, $nw, $nh);",
	"      } finally { $g.Dispose() }",
	"      foreach ($q in $quals) {",
	"        $ep = New-Object Drawing.Imaging.EncoderParameters(1);",
	"        $ep.Param[0] = New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality, [int64]$q);",
	"        $ms = New-Object IO.MemoryStream;",
	"        try {",
	"          $bmp.Save($ms, $codec, $ep);",
	"          if ($ms.Length -gt 0 -and $ms.Length -le $limit) {",
	"            [IO.File]::WriteAllBytes($outPath, $ms.ToArray());",
	"            exit 0;",
	"          }",
	"          if ($ms.Length -gt ($limit * 3)) { break }",
	"        } finally { $ms.Dispose(); $ep.Dispose() }",
	"      }",
	"    } finally { $bmp.Dispose() }",
	"  }",
	"  exit 1;",
	"} finally { $img.Dispose() }",
].join(" ");

const PYTHON_CONVERTER_SCRIPT = [
	"import io, sys",
	"from PIL import Image, ImageOps",
	"in_path, out_path, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])",
	"img = ImageOps.exif_transpose(Image.open(in_path))",
	"if img.mode not in ('RGB', 'L'):",
	"    bg = Image.new('RGB', img.size, (255, 255, 255))",
	"    rgba = img.convert('RGBA')",
	"    bg.paste(rgba, mask=rgba.split()[3])",
	"    img = bg",
	"elif img.mode == 'L':",
	"    img = img.convert('RGB')",
	"w, h = img.size",
	"max_side = max(w, h)",
	"for edge in (0, 2560, 2048, 1600, 1280, 1024, 768, 512, 384, 256):",
	"    if edge > 0 and edge >= max_side: continue",
	"    cand = img",
	"    if edge > 0:",
	"        if w >= h: nw, nh = edge, max(1, round(h * edge / w))",
	"        else: nw, nh = max(1, round(w * edge / h)), edge",
	"        cand = img.resize((nw, nh), Image.Resampling.LANCZOS)",
	"    for q in (85, 72, 60, 48):",
	"        buf = io.BytesIO()",
	"        cand.save(buf, format='JPEG', quality=q, optimize=True)",
	"        data = buf.getvalue()",
	"        if 0 < len(data) <= limit:",
	"            open(out_path, 'wb').write(data)",
	"            sys.exit(0)",
	"        if len(data) > limit * 3: break",
	"sys.exit(1)",
].join("\n");

function runExecAsync(
	file: string,
	args: readonly string[],
	options: { readonly cwd: string; readonly timeout: number; readonly env?: NodeJS.ProcessEnv },
): Promise<{ readonly ok: boolean; readonly timedOut: boolean; readonly stdout: string }> {
	return new Promise((resolve) => {
		if (options.timeout <= 0) {
			resolve({ ok: false, timedOut: true, stdout: "" });
			return;
		}
		execFile(
			file,
			args,
			{
				cwd: options.cwd,
				timeout: options.timeout,
				env: options.env,
				encoding: "utf8",
				maxBuffer: 1024 * 1024,
			},
			(error, stdout) => {
				if (!error) {
					resolve({ ok: true, timedOut: false, stdout: stdout ?? "" });
					return;
				}
				const killed = Boolean((error as NodeJS.ErrnoException & { killed?: boolean }).killed);
				resolve({ ok: false, timedOut: killed, stdout: "" });
			},
		);
	});
}

function optimizeWithSipsSync(dir: string, inPath: string, outPath: string, maxBytes: number, deadline: number): Uint8Array | null {
	let maxSide = 0;
	const infoTimeout = Math.min(3_000, remainingBudgetMs(deadline));
	if (infoTimeout <= 0) return null;
	const info = spawnSync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", inPath], {
		cwd: dir,
		encoding: "utf8",
		timeout: infoTimeout,
	});
	if (info.status === 0 && info.stdout) {
		const w = Number(info.stdout.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
		const h = Number(info.stdout.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 0);
		if (Number.isFinite(w) && Number.isFinite(h)) maxSide = Math.max(w, h);
	}

	const runSips = (args: string[]): { readonly size: number | null; readonly timedOut: boolean } => {
		const rem = remainingBudgetMs(deadline);
		if (rem <= 0) return { size: null, timedOut: true };
		const res = spawnSync("/usr/bin/sips", args, {
			cwd: dir,
			timeout: rem,
			stdio: "ignore",
		});
		if (res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
			return { size: null, timedOut: true };
		}
		if (res.status !== 0) return { size: null, timedOut: false };
		try {
			return { size: readFileSync(outPath).byteLength, timedOut: false };
		} catch {
			return { size: null, timedOut: false };
		}
	};

	for (const edge of [0, ...DIMENSION_LADDER]) {
		if (edge > 0 && maxSide > 0 && edge >= maxSide) continue;
		for (const quality of SIPS_QUALITY_LADDER) {
			const args = edge > 0
				? ["-Z", String(edge), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), inPath, "--out", outPath]
				: ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), inPath, "--out", outPath];
			const { size, timedOut } = runSips(args);
			if (timedOut) return null;
			if (size === null) break;
			if (size <= maxBytes) {
				const valid = readValidOutput(outPath, maxBytes);
				if (valid) return valid;
			}
			if (size > maxBytes * 2.5) break;
		}
	}
	return null;
}

async function optimizeWithSipsAsync(dir: string, inPath: string, outPath: string, maxBytes: number, deadline: number): Promise<Uint8Array | null> {
	let maxSide = 0;
	const info = await runExecAsync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", inPath], {
		cwd: dir,
		timeout: Math.min(3_000, remainingBudgetMs(deadline)),
	});
	if (info.ok && info.stdout) {
		const w = Number(info.stdout.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
		const h = Number(info.stdout.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 0);
		if (Number.isFinite(w) && Number.isFinite(h)) maxSide = Math.max(w, h);
	}

	for (const edge of [0, ...DIMENSION_LADDER]) {
		if (edge > 0 && maxSide > 0 && edge >= maxSide) continue;
		for (const quality of SIPS_QUALITY_LADDER) {
			const args = edge > 0
				? ["-Z", String(edge), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), inPath, "--out", outPath]
				: ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), inPath, "--out", outPath];
			const res = await runExecAsync("/usr/bin/sips", args, {
				cwd: dir,
				timeout: remainingBudgetMs(deadline),
			});
			if (res.timedOut) return null;
			if (!res.ok) break;
			try {
				const buf = await readFile(outPath);
				if (buf.byteLength > 0 && buf.byteLength <= maxBytes && imageMime(buf)) {
					return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
				}
				if (buf.byteLength > maxBytes * 2.5) break;
			} catch {
				break;
			}
		}
	}
	return null;
}

function optimizeWithPowerShellSync(dir: string, inPath: string, outPath: string, maxBytes: number, deadline: number): Uint8Array | null {
	const rem = remainingBudgetMs(deadline);
	if (rem <= 0) return null;
	const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_CONVERTER_SCRIPT], {
		cwd: dir,
		env: {
			...process.env,
			FHT_IMG_IN: inPath,
			FHT_IMG_OUT: outPath,
			FHT_IMG_MAX: String(maxBytes),
		},
		timeout: rem,
		stdio: "ignore",
	});
	if (res.status !== 0) return null;
	return readValidOutput(outPath, maxBytes);
}

async function optimizeWithPowerShellAsync(dir: string, inPath: string, outPath: string, maxBytes: number, deadline: number): Promise<Uint8Array | null> {
	const res = await runExecAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_CONVERTER_SCRIPT], {
		cwd: dir,
		env: {
			...process.env,
			FHT_IMG_IN: inPath,
			FHT_IMG_OUT: outPath,
			FHT_IMG_MAX: String(maxBytes),
		},
		timeout: remainingBudgetMs(deadline),
	});
	if (!res.ok) return null;
	return await readValidOutputAsync(outPath, maxBytes);
}

function optimizeWithLinuxToolsSync(dir: string, inPath: string, outPath: string, maxBytes: number, deadline: number): Uint8Array | null {
	const pyRem = remainingBudgetMs(deadline);
	if (pyRem <= 0) return null;
	const py = spawnSync("python3", ["-I", "-c", PYTHON_CONVERTER_SCRIPT, inPath, outPath, String(maxBytes)], {
		cwd: dir,
		timeout: pyRem,
		stdio: "ignore",
	});
	if (py.status === 0) {
		const valid = readValidOutput(outPath, maxBytes);
		if (valid) return valid;
	}
	if (py.error && (py.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return null;

	for (const bin of ["magick", "convert"]) {
		const probeRem = Math.min(2_000, remainingBudgetMs(deadline));
		if (probeRem <= 0) return null;
		const probe = spawnSync(bin, ["-version"], { cwd: dir, timeout: probeRem, stdio: "ignore" });
		if (probe.status !== 0) continue;
		const src = `${inPath}[0]`;
		for (const edge of [0, ...DIMENSION_LADDER]) {
			for (const q of SIPS_QUALITY_LADDER) {
				const rem = remainingBudgetMs(deadline);
				if (rem <= 0) return null;
				const args = [src, "-auto-orient", "-background", "white", "-alpha", "remove", "-alpha", "off"];
				if (edge > 0) args.push("-resize", `${edge}x${edge}>`);
				args.push("-strip", "-quality", String(q), `jpeg:${outPath}`);
				const res = spawnSync(bin, args, { cwd: dir, timeout: rem, stdio: "ignore" });
				if (res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return null;
				if (res.status !== 0) break;
				try {
					const buf = readFileSync(outPath);
					if (buf.byteLength > 0 && buf.byteLength <= maxBytes && imageMime(buf)) {
						return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
					}
					if (buf.byteLength > maxBytes * 2.5) break;
				} catch {
					break;
				}
			}
		}
		return null;
	}

	const ffProbeRem = Math.min(2_000, remainingBudgetMs(deadline));
	if (ffProbeRem <= 0) return null;
	const ffProbe = spawnSync("ffmpeg", ["-version"], { cwd: dir, timeout: ffProbeRem, stdio: "ignore" });
	if (ffProbe.status === 0) {
		for (const edge of [0, ...DIMENSION_LADDER]) {
			for (const qv of ["4", "8", "14"]) {
				const rem = remainingBudgetMs(deadline);
				if (rem <= 0) return null;
				const args = ["-y", "-loglevel", "error", "-i", inPath, "-frames:v", "1"];
				if (edge > 0) {
					args.push("-vf", `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease`);
				}
				args.push("-q:v", qv, outPath);
				const res = spawnSync("ffmpeg", args, { cwd: dir, timeout: rem, stdio: "ignore" });
				if (res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return null;
				if (res.status !== 0) break;
				const valid = readValidOutput(outPath, maxBytes);
				if (valid) return valid;
			}
		}
	}
	return null;
}

async function optimizeWithLinuxToolsAsync(dir: string, inPath: string, outPath: string, maxBytes: number, deadline: number): Promise<Uint8Array | null> {
	const py = await runExecAsync("python3", ["-I", "-c", PYTHON_CONVERTER_SCRIPT, inPath, outPath, String(maxBytes)], {
		cwd: dir,
		timeout: remainingBudgetMs(deadline),
	});
	if (py.ok) {
		const valid = await readValidOutputAsync(outPath, maxBytes);
		if (valid) return valid;
	}
	if (py.timedOut) return null;

	for (const bin of ["magick", "convert"]) {
		const probe = await runExecAsync(bin, ["-version"], {
			cwd: dir,
			timeout: Math.min(2_000, remainingBudgetMs(deadline)),
		});
		if (!probe.ok) continue;
		const src = `${inPath}[0]`;
		for (const edge of [0, ...DIMENSION_LADDER]) {
			for (const q of SIPS_QUALITY_LADDER) {
				const args = [src, "-auto-orient", "-background", "white", "-alpha", "remove", "-alpha", "off"];
				if (edge > 0) args.push("-resize", `${edge}x${edge}>`);
				args.push("-strip", "-quality", String(q), `jpeg:${outPath}`);
				const res = await runExecAsync(bin, args, { cwd: dir, timeout: remainingBudgetMs(deadline) });
				if (res.timedOut) return null;
				if (!res.ok) break;
				try {
					const buf = await readFile(outPath);
					if (buf.byteLength > 0 && buf.byteLength <= maxBytes && imageMime(buf)) {
						return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
					}
					if (buf.byteLength > maxBytes * 2.5) break;
				} catch {
					break;
				}
			}
		}
		return null;
	}

	const ffProbe = await runExecAsync("ffmpeg", ["-version"], {
		cwd: dir,
		timeout: Math.min(2_000, remainingBudgetMs(deadline)),
	});
	if (ffProbe.ok) {
		for (const edge of [0, ...DIMENSION_LADDER]) {
			for (const qv of ["4", "8", "14"]) {
				const args = ["-y", "-loglevel", "error", "-i", inPath, "-frames:v", "1"];
				if (edge > 0) {
					args.push("-vf", `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease`);
				}
				args.push("-q:v", qv, outPath);
				const res = await runExecAsync("ffmpeg", args, { cwd: dir, timeout: remainingBudgetMs(deadline) });
				if (res.timedOut) return null;
				if (!res.ok) break;
				const valid = await readValidOutputAsync(outPath, maxBytes);
				if (valid) return valid;
			}
		}
	}
	return null;
}

function optimizeWithPlatformToolsSync(bytes: Uint8Array, mime: string, maxBytes: number, deadline: number): Uint8Array | null {
	const dir = mkdtempSync(join(tmpdir(), "freehandts-img-"));
	try {
		const inPath = join(dir, `source${extForMime(mime)}`);
		const outPath = join(dir, "optimized.jpg");
		writeFileSync(inPath, bytes);
		if (process.platform === "darwin") {
			return optimizeWithSipsSync(dir, inPath, outPath, maxBytes, deadline);
		}
		if (process.platform === "win32") {
			return optimizeWithPowerShellSync(dir, inPath, outPath, maxBytes, deadline);
		}
		return optimizeWithLinuxToolsSync(dir, inPath, outPath, maxBytes, deadline);
	} catch {
		return null;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function optimizeWithPlatformToolsAsync(bytes: Uint8Array, mime: string, maxBytes: number, deadline: number): Promise<Uint8Array | null> {
	const dir = await mkdtemp(join(tmpdir(), "freehandts-img-"));
	try {
		const inPath = join(dir, `source${extForMime(mime)}`);
		const outPath = join(dir, "optimized.jpg");
		await writeFile(inPath, bytes);
		if (process.platform === "darwin") {
			return await optimizeWithSipsAsync(dir, inPath, outPath, maxBytes, deadline);
		}
		if (process.platform === "win32") {
			return await optimizeWithPowerShellAsync(dir, inPath, outPath, maxBytes, deadline);
		}
		return await optimizeWithLinuxToolsAsync(dir, inPath, outPath, maxBytes, deadline);
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function validateAndCheckPassthrough(
	bytes: Uint8Array,
	maxBytes: number,
	options?: OptimizeImageOptions,
): { readonly budget: number; readonly mime: string; readonly passthrough?: ImageOptimizeResult } {
	const budget = positiveInt(maxBytes) ?? DEFAULT_CONFIG.image_max_bytes;
	const maxInput = positiveInt(options?.maxInputBytes) ?? MAX_IMAGE_INPUT_BYTES;
	if (bytes.byteLength > maxInput) {
		throw new Error(`Image exceeds the ${formatImageByteLimit(maxInput)} maximum input limit.`);
	}
	const mime = imageMime(bytes);
	if (!mime) {
		throw new Error("Unsupported image format. Choose a PNG, JPEG, GIF, or WebP image.");
	}
	if (bytes.byteLength <= budget) {
		return {
			budget,
			mime,
			passthrough: {
				bytes,
				mime,
				optimized: false,
				originalBytes: bytes.byteLength,
			},
		};
	}
	if (isAnimatedImage(bytes)) {
		throw new Error(
			`Animated image (${formatImageByteLimit(bytes.byteLength)}) exceeds the ${formatImageByteLimit(budget)} sending limit and cannot be resized without losing animation.`,
		);
	}
	return { budget, mime };
}

function finalizeOptimized(
	candidate: Uint8Array | null,
	originalBytes: number,
	budget: number,
): ImageOptimizeResult {
	if (candidate && candidate.byteLength > 0 && candidate.byteLength <= budget) {
		const nextMime = imageMime(candidate);
		if (nextMime) {
			return {
				bytes: candidate,
				mime: nextMime,
				optimized: true,
				originalBytes,
			};
		}
	}
	throw new Error(
		`Image (${formatImageByteLimit(originalBytes)}) exceeds the ${formatImageByteLimit(budget)} sending limit and could not be resized to fit.`,
	);
}

export function optimizeImageBytes(
	bytes: Uint8Array,
	maxBytes: number,
	options?: OptimizeImageOptions,
): ImageOptimizeResult {
	const check = validateAndCheckPassthrough(bytes, maxBytes, options);
	if (check.passthrough) return check.passthrough;

	const deadline = Date.now() + (positiveInt(options?.timeoutMs) ?? OVERALL_TIMEOUT_MS);
	let candidate: Uint8Array | null = null;
	if (options?.resizer) {
		candidate = options.resizer(bytes, check.mime, check.budget);
	}
	if (!candidate && options?.nativeImage) {
		candidate = optimizeWithNativeImage(bytes, check.budget, options.nativeImage, deadline);
	}
	if (!candidate && !options?.resizer) {
		candidate = optimizeWithPlatformToolsSync(bytes, check.mime, check.budget, deadline);
	}
	return finalizeOptimized(candidate, bytes.byteLength, check.budget);
}

export async function optimizeImageBytesAsync(
	bytes: Uint8Array,
	maxBytes: number,
	options?: OptimizeImageOptions,
): Promise<ImageOptimizeResult> {
	const check = validateAndCheckPassthrough(bytes, maxBytes, options);
	if (check.passthrough) return check.passthrough;

	const deadline = Date.now() + (positiveInt(options?.timeoutMs) ?? OVERALL_TIMEOUT_MS);
	let candidate: Uint8Array | null = null;
	if (options?.resizer) {
		candidate = options.resizer(bytes, check.mime, check.budget);
	}
	if (!candidate && !options?.resizer) {
		candidate = await optimizeWithPlatformToolsAsync(bytes, check.mime, check.budget, deadline);
	}
	if (!candidate && options?.nativeImage && remainingBudgetMs(deadline) > 0) {
		candidate = await optimizeWithNativeImageAsync(bytes, check.budget, options.nativeImage, deadline);
	}
	return finalizeOptimized(candidate, bytes.byteLength, check.budget);
}

export function optimizeImageFile(
	filePath: string,
	maxBytes: number,
	options?: OptimizeImageOptions,
): ImageOptimizeResult {
	const budget = positiveInt(maxBytes) ?? DEFAULT_CONFIG.image_max_bytes;
	const maxInput = positiveInt(options?.maxInputBytes) ?? MAX_IMAGE_INPUT_BYTES;
	const fd = openSync(filePath, "r");
	try {
		const { size } = fstatSync(fd);
		if (size > maxInput) {
			throw new Error(`Image exceeds the ${formatImageByteLimit(maxInput)} maximum input limit: ${filePath}`);
		}
		const data = Buffer.alloc(size);
		let read = 0;
		while (read < size) {
			const count = readSync(fd, data, read, size - read, null);
			if (count === 0) break;
			read += count;
		}
		return optimizeImageBytes(data.subarray(0, read), budget, { ...options, maxInputBytes: maxInput });
	} finally {
		closeSync(fd);
	}
}
