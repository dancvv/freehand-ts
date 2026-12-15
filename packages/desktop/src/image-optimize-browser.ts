import { fileSizeLabel, IMAGE_FILE_MAX_BYTES, IMAGE_INPUT_MAX_BYTES } from "./composer-files-format.js";

const DIMENSION_LADDER = [2560, 2048, 1600, 1280, 1024, 768, 512, 384, 256] as const;
const QUALITY_LADDER = [0.85, 0.72, 0.6, 0.48] as const;
const MAX_CANVAS_EDGE = 4096;
const MAX_CANVAS_PIXELS = 12_000_000;

interface DecodedSurface {
	readonly width: number;
	readonly height: number;
	readonly source: CanvasImageSource;
	readonly dispose: () => void;
}

export function isAnimatedImageBytes(bytes: Uint8Array): boolean {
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
			if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4c && length >= 8 && dataStart + 4 <= bytes.byteLength) {
				const numFrames =
					((bytes[dataStart]! << 24) |
						(bytes[dataStart + 1]! << 16) |
						(bytes[dataStart + 2]! << 8) |
						bytes[dataStart + 3]!) >>>
					0;
				return numFrames > 1;
			}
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
		if (packed & 0x80) offset += 3 * (1 << ((packed & 0x07) + 1));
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
				if (lctPacked & 0x80) offset += 3 * (1 << ((lctPacked & 0x07) + 1));
				if (offset >= bytes.byteLength) break;
				offset += 1;
				while (offset < bytes.byteLength) {
					const subLen = bytes[offset++]!;
					if (subLen === 0) break;
					offset += subLen;
				}
				continue;
			}
			if (introducer === 0x21) {
				if (offset >= bytes.byteLength) break;
				offset += 1;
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
			if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58 && dataStart < bytes.byteLength) {
				if ((bytes[dataStart]! & 0x02) !== 0) return true;
			}
			if (c0 === 0x41 && c1 === 0x4e && c2 === 0x49 && c3 === 0x4d) {
				return true;
			}
			offset = dataStart + size + (size & 1);
		}
	}
	return false;
}

export function boundedCanvasDimensions(width: number, height: number): { readonly width: number; readonly height: number } {
	let w = Math.max(1, Math.round(width));
	let h = Math.max(1, Math.round(height));
	const maxSide = Math.max(w, h);
	if (maxSide > MAX_CANVAS_EDGE) {
		const ratio = MAX_CANVAS_EDGE / maxSide;
		w = Math.max(1, Math.round(w * ratio));
		h = Math.max(1, Math.round(h * ratio));
	}
	const pixels = w * h;
	if (pixels > MAX_CANVAS_PIXELS) {
		const ratio = Math.sqrt(MAX_CANVAS_PIXELS / pixels);
		w = Math.max(1, Math.floor(w * ratio));
		h = Math.max(1, Math.floor(h * ratio));
	}
	return { width: w, height: h };
}

async function decodeImageSource(blob: Blob): Promise<DecodedSurface | null> {
	if (typeof createImageBitmap === "function") {
		try {
			const bitmap = await createImageBitmap(blob);
			return {
				width: bitmap.width,
				height: bitmap.height,
				source: bitmap,
				dispose: () => bitmap.close(),
			};
		} catch {
			// Fall through to HTMLImageElement decoding.
		}
	}
	if (typeof Image !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
		return null;
	}
	const url = URL.createObjectURL(blob);
	try {
		const img = await new Promise<HTMLImageElement>((resolve, reject) => {
			const el = new Image();
			el.onload = () => resolve(el);
			el.onerror = () => reject(new Error("Could not decode image"));
			el.src = url;
		});
		return {
			width: img.naturalWidth,
			height: img.naturalHeight,
			source: img,
			dispose: () => URL.revokeObjectURL(url),
		};
	} catch {
		URL.revokeObjectURL(url);
		return null;
	}
}

async function encodeCanvasJpeg(
	source: CanvasImageSource,
	width: number,
	height: number,
	quality: number,
): Promise<Blob | null> {
	if (typeof document === "undefined") return null;
	const canvas = document.createElement("canvas");
	try {
		canvas.width = Math.max(1, width);
		canvas.height = Math.max(1, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
		return await new Promise<Blob | null>((resolve) => {
			if (typeof canvas.toBlob !== "function") {
				resolve(null);
				return;
			}
			canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
		});
	} finally {
		canvas.width = 0;
		canvas.height = 0;
	}
}

function scaledDimensions(width: number, height: number, maxEdge: number): { width: number; height: number } {
	if (width <= 0 || height <= 0) return { width: maxEdge, height: maxEdge };
	if (width >= height) {
		return { width: maxEdge, height: Math.max(1, Math.round((height * maxEdge) / width)) };
	}
	return { width: Math.max(1, Math.round((width * maxEdge) / height)), height: maxEdge };
}

export async function sha256HexBrowser(bytes: Uint8Array): Promise<string | null> {
	if (typeof globalThis.crypto?.subtle?.digest !== "function") return null;
	try {
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
		return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
	} catch {
		return null;
	}
}

export async function optimizeImageInBrowser(
	source: Blob,
	bytes: Uint8Array,
	maxBytes: number = IMAGE_FILE_MAX_BYTES,
): Promise<Uint8Array> {
	const budget = Number.isFinite(maxBytes) && maxBytes >= 1 ? Math.floor(maxBytes) : IMAGE_FILE_MAX_BYTES;
	if (bytes.byteLength > IMAGE_INPUT_MAX_BYTES) {
		throw new Error(`Too large · limit ${fileSizeLabel(IMAGE_INPUT_MAX_BYTES)}`);
	}
	if (bytes.byteLength <= budget) {
		return bytes;
	}
	if (isAnimatedImageBytes(bytes)) {
		throw new Error(`Animated image exceeds ${fileSizeLabel(budget)} and cannot be resized without losing animation.`);
	}
	const decoded = await decodeImageSource(source);
	if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
		return bytes;
	}
	try {
		const initial = boundedCanvasDimensions(decoded.width, decoded.height);
		const initialMaxSide = Math.max(initial.width, initial.height);
		for (const quality of QUALITY_LADDER) {
			const candidate = await encodeCanvasJpeg(decoded.source, initial.width, initial.height, quality);
			if (!candidate) break;
			if (candidate.size > 0 && candidate.size <= budget) {
				return new Uint8Array(await candidate.arrayBuffer());
			}
			if (candidate.size > budget * 3) break;
		}
		for (const edge of DIMENSION_LADDER) {
			if (edge >= initialMaxSide) continue;
			const next = scaledDimensions(initial.width, initial.height, edge);
			for (const quality of QUALITY_LADDER) {
				const candidate = await encodeCanvasJpeg(decoded.source, next.width, next.height, quality);
				if (!candidate) break;
				if (candidate.size > 0 && candidate.size <= budget) {
					return new Uint8Array(await candidate.arrayBuffer());
				}
				if (candidate.size > budget * 3) break;
			}
		}
		return bytes;
	} finally {
		decoded.dispose();
	}
}
