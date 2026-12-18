import { formatModelJson } from "./providers/convert.js";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	type ResponseImagePart,
	type ViewedImageDimension,
} from "./types.js";

export const IMAGE_TOKENS_EST = 1500;
const VIEW_LABEL_CHARS = 400;

export function imageMime(data: Uint8Array): string {
	if (
		data.length >= 8 &&
		data[0] === 0x89 &&
		data[1] === 0x50 &&
		data[2] === 0x4e &&
		data[3] === 0x47 &&
		data[4] === 0x0d &&
		data[5] === 0x0a &&
		data[6] === 0x1a &&
		data[7] === 0x0a
	) {
		return "image/png";
	}
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		data.length >= 6 &&
		data[0] === 0x47 &&
		data[1] === 0x49 &&
		data[2] === 0x46 &&
		data[3] === 0x38 &&
		(data[4] === 0x37 || data[4] === 0x39) &&
		data[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		data.length >= 12 &&
		data[0] === 0x52 &&
		data[1] === 0x49 &&
		data[2] === 0x46 &&
		data[3] === 0x46 &&
		data[8] === 0x57 &&
		data[9] === 0x45 &&
		data[10] === 0x42 &&
		data[11] === 0x50
	) {
		return "image/webp";
	}
	return "";
}

export function imagePart(data: Uint8Array): ResponseImagePart | null {
	const mime = imageMime(data);
	if (!mime) {
		return null;
	}
	const b64 = Buffer.from(data).toString("base64");
	return {
		type: "input_image",
		image_url: `data:${mime};base64,${b64}`,
		detail: "auto",
	};
}

function isImageObject(v: JsonObject): boolean {
	const t = v["type"];
	if (t === "input_image" || t === "image" || t === "image_url") {
		return true;
	}
	if (isJsonObject(v["fileData"]) && typeof v["fileData"]["fileUri"] === "string" && v["fileData"]["fileUri"].startsWith("freehand-image:")) {
		return true;
	}
	return isJsonObject(v["inlineData"]);
}

export function textSize(value: JsonValue): { readonly chars: number; readonly images: number } {
	let images = 0;

	function strip(v: JsonValue | undefined): JsonValue {
		if (v === undefined || v === null || typeof v !== "object") {
			return v ?? null;
		}
		if (Array.isArray(v)) {
			return v.map((item) => strip(item));
		}
		const obj = v as JsonObject;
		if (isImageObject(obj)) {
			images += 1;
			return { type: obj["type"] ?? "inlineData" };
		}
		const out: Record<string, JsonValue> = {};
		for (const [k, child] of Object.entries(obj)) {
			if (child !== undefined) {
				out[k] = strip(child);
			}
		}
		return out;
	}

	return { chars: Array.from(formatModelJson(strip(value), { ensureAscii: false })).length, images };
}

export function estimateTokensAfterEdit(
	tokensBefore: number,
	before: readonly JsonObject[],
	after: readonly JsonObject[],
): {
	readonly estimate: number | null;
	readonly imagesBefore: number;
	readonly imagesAfter: number;
} {
	const b = textSize(before);
	const a = textSize(after);
	if (!tokensBefore || !b.chars) {
		return { estimate: null, imagesBefore: b.images, imagesAfter: a.images };
	}
	const textTokens = Math.max(tokensBefore - b.images * IMAGE_TOKENS_EST, 0);
	const estimate = Math.round((textTokens * a.chars) / b.chars + a.images * IMAGE_TOKENS_EST);
	return { estimate, imagesBefore: b.images, imagesAfter: a.images };
}

function extractImagePayload(part: JsonObject): string {
	if (part["type"] === "image" && isJsonObject(part["source"])) {
		const src = part["source"];
		return String(src["data"] ?? src["url"] ?? "");
	}
	if (isJsonObject(part["inlineData"])) {
		return String(part["inlineData"]["data"] ?? "");
	}
	if (isJsonObject(part["fileData"]) && typeof part["fileData"]["fileUri"] === "string") {
		return part["fileData"]["fileUri"];
	}
	const url = part["image_url"];
	if (isJsonObject(url)) {
		return String(url["url"] ?? "");
	}
	return typeof url === "string" ? url : "";
}

export function imageSize(payload: string): ViewedImageDimension {
	const b64 = payload.startsWith("data:") ? (payload.split("base64,", 2)[1] ?? "") : payload;
	const kb = Math.floor((b64.length * 3) / 4 / 1024);
	const slice = b64.slice(0, 87_384);
	const padded = slice + "=".repeat((4 - (slice.length % 4)) % 4);
	let head: Buffer;
	try {
		head = Buffer.from(padded, "base64");
	} catch {
		return { kb };
	}
	if (head.length >= 24 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return { kb, w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
	}
	if (
		head.length >= 10 &&
		(head.subarray(0, 6).equals(Buffer.from("GIF87a")) || head.subarray(0, 6).equals(Buffer.from("GIF89a")))
	) {
		return { kb, w: head.readUInt16LE(6), h: head.readUInt16LE(8) };
	}
	if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
		let i = 2;
		while (i + 9 < head.length && head[i] === 0xff) {
			const marker = head[i + 1] ?? 0;
			const length = head.readUInt16BE(i + 2);
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return { kb, h: head.readUInt16BE(i + 5), w: head.readUInt16BE(i + 7) };
			}
			i += 2 + length;
		}
	}
	return { kb };
}

type FlatToken = readonly ["t" | "i" | "u" | "o", string];

function flattenForEditDiff(value: JsonValue | undefined, out: FlatToken[]): void {
	if (value === undefined || value === null) {
		return;
	}
	if (typeof value === "string") {
		out.push(["t", value]);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			flattenForEditDiff(item, out);
		}
		return;
	}
	if (typeof value === "object") {
		const obj = value as JsonObject;
		if (isImageObject(obj)) {
			out.push(["i", extractImagePayload(obj)]);
			return;
		}
		const typ = obj["type"];
		if (
			(typ === undefined || typ === "text" || typ === "input_text" || typ === "output_text") &&
			typeof obj["text"] === "string" &&
			!("content" in obj) &&
			!("parts" in obj)
		) {
			out.push(["t", obj["text"]]);
			return;
		}
		const own: Record<string, JsonValue> = {};
		for (const key of Object.keys(obj).sort()) {
			if (key !== "content" && key !== "parts" && obj[key] !== undefined) {
				own[key] = obj[key] as JsonValue;
			}
		}
		const isUserMsg =
			(own["role"] === "user") && (own["type"] === undefined || own["type"] === "message");
		out.push([isUserMsg ? "u" : "o", JSON.stringify(own)]);
		flattenForEditDiff(obj["content"] ?? obj["parts"], out);
		return;
	}
	out.push(["o", JSON.stringify(value)]);
}

export function viewedImages(
	before: readonly JsonObject[],
	after: readonly JsonObject[],
): ViewedImageDimension[] | null {
	const a: FlatToken[] = [];
	const b: FlatToken[] = [];
	flattenForEditDiff(before, a);
	flattenForEditDiff(after, b);
	const had = new Set(a.filter((t) => t[0] === "i").map((t) => t[1]));
	const added = b.filter((t) => t[0] === "i" && !had.has(t[1])).map((t) => t[1]);
	if (added.length === 0) {
		return null;
	}
	const aNonImg = a.filter((t) => t[0] !== "i");
	const bNonImg = b.filter((t) => t[0] !== "i");
	let idx = 0;
	let labelChars = 0;
	for (const tok of bNonImg) {
		const match = aNonImg[idx];
		if (match && tok[0] === match[0] && tok[1] === match[1]) {
			idx += 1;
		} else if (tok[0] === "t") {
			labelChars += Array.from(tok[1]).length;
		} else if (tok[0] !== "u") {
			return null;
		}
	}
	if (idx < aNonImg.length || labelChars > VIEW_LABEL_CHARS) {
		return null;
	}
	return added.map(imageSize);
}

export function truncateMiddle(text: string, limit: number, fullPath: string | null): string {
	if (limit <= 0 || text.length <= limit) {
		return text;
	}
	const characters = Array.from(text);
	if (characters.length <= limit) return text;
	const head = Math.floor(limit / 2);
	const tail = limit - head;
	const removed = characters.length - limit;
	const where = fullPath ? `; full output: ${fullPath}` : "";
	return `${characters.slice(0, head).join("")}\n…[${removed} chars truncated${where}]…\n${characters.slice(-tail).join("")}`;
}
