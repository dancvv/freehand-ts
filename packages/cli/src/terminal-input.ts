import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { imagePart, type ResponseImagePart } from "@freehandts/core";
import {
	MAX_IMAGE_INPUT_BYTES,
	optimizeImageBytes,
	optimizeImageFile,
	type OptimizeImageOptions,
} from "@freehandts/host";

export interface PromptMessage {
	readonly text: string;
	readonly images: readonly ResponseImagePart[];
}

export interface PlainRefSpan {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

export interface DraftInput {
	readonly text: string;
	readonly plainRefs: readonly PlainRefSpan[];
}

export function plainDraft(text: string, plainRefs: readonly PlainRefSpan[] = []): DraftInput {
	return { text, plainRefs };
}

export function sliceDraft(draft: DraftInput, offset: number): DraftInput {
	if (offset <= 0) return draft;
	const text = draft.text.slice(offset);
	if (draft.plainRefs.length === 0) return { text, plainRefs: [] };
	const plainRefs: PlainRefSpan[] = [];
	for (const span of draft.plainRefs) {
		const start = span.start - offset;
		const end = span.end - offset;
		if (start >= 0 && end <= text.length && end > start && text.slice(start, end) === span.text) {
			plainRefs.push({ start, end, text: span.text });
		}
	}
	return { text, plainRefs };
}

export function hasPlainRef(draft: DraftInput): boolean {
	if (draft.plainRefs.length === 0) return false;
	return draft.plainRefs.some(
		(span) =>
			span.start >= 0 &&
			span.end <= draft.text.length &&
			span.end > span.start &&
			draft.text.slice(span.start, span.end) === span.text,
	);
}

export function startsWithPlainRef(draft: DraftInput): boolean {
	if (draft.plainRefs.length === 0) return false;
	const first = draft.text.search(/\S/);
	if (first < 0) return false;
	return draft.plainRefs.some(
		(span) => span.start <= first && first < span.end && draft.text.slice(span.start, span.end) === span.text,
	);
}

function maskPlainRefs(text: string, plainRefs?: readonly PlainRefSpan[]): string {
	if (!plainRefs || plainRefs.length === 0) return text;
	const valid = plainRefs
		.filter(
			(span) =>
				span.start >= 0 &&
				span.end <= text.length &&
				span.end > span.start &&
				text.slice(span.start, span.end) === span.text,
		)
		.sort((a, b) => a.start - b.start);
	if (valid.length === 0) return text;
	let masked = "";
	let cursor = 0;
	for (const span of valid) {
		if (span.end <= cursor) continue;
		const start = Math.max(cursor, span.start);
		if (start > cursor) masked += text.slice(cursor, start);
		masked += "\n".repeat(span.end - start);
		cursor = span.end;
	}
	if (cursor < text.length) masked += text.slice(cursor);
	return masked;
}

const imageNames = /'([^'\n]+?\.(?:png|jpe?g|gif|webp))'|"([^"\n]+?\.(?:png|jpe?g|gif|webp))"|((?:[^\s'"\\]|[\u00a0\u202f]|\\.)+\.(?:png|jpe?g|gif|webp))(?=$|[\s,.;:)!?])/gi;

function imageFile(cwd: string, name: string): string | null {
	const literal = name.startsWith("~/") ? join(homedir(), name.slice(2)) : name;
	const candidates = [literal];
	if (process.platform === "linux" && win32.isAbsolute(literal) && /^(?:[a-z]:|\\\\)/i.test(literal)) {
		const translated = spawnSync("wslpath", ["-a", "-u", literal], { encoding: "utf8", timeout: 2000 });
		if (translated.status === 0 && translated.stdout.startsWith("/")) candidates.push(translated.stdout.trimEnd());
	} else {
		candidates.push(literal.replace(/\\([ '"\\])/g, "$1"));
	}
	for (const candidate of candidates) {
		const path = resolve(cwd, candidate);
		if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
	}
	return null;
}

function readImage(
	path: string,
	maxBytes: number,
	options?: OptimizeImageOptions,
): { readonly bytes: Uint8Array; readonly part: ResponseImagePart } {
	const result = optimizeImageFile(path, maxBytes, options);
	const part = imagePart(result.bytes);
	if (!part) throw new Error(`Unsupported image: ${path}`);
	return { bytes: result.bytes, part };
}

export class TerminalImages {
	private readonly clipboard = new Map<number, { readonly bytes: Uint8Array; readonly part: ResponseImagePart }>();
	private serial = 0;

	public constructor(private readonly optimizeOptions?: OptimizeImageOptions) {}

	public clear(): void {
		this.clipboard.clear();
	}

	private remember(entry: { readonly bytes: Uint8Array; readonly part: ResponseImagePart }): string {
		this.clipboard.set(++this.serial, entry);
		return `[Image #${this.serial}] `;
	}

	public fromPaste(text: string, cwd: string, limit: number): string {
		if (text.includes("\n")) return text;
		const name = text.trim().replace(/^'(.*)'$|^"(.*)"$/, (_match, single, double) => single ?? double);
		if (!/\.(?:png|jpe?g|gif|webp)$/i.test(name)) return text;
		const path = imageFile(cwd, name);
		return path ? this.remember(readImage(path, limit, this.optimizeOptions)) : text;
	}

	public fromClipboard(limit: number): string {
		const options = { timeout: 5000, maxBuffer: 2 * MAX_IMAGE_INPUT_BYTES + 1024 };
		let data: Buffer;
		if (process.platform === "darwin") {
			const result = spawnSync("osascript", ["-e", "the clipboard as «class PNGf»"], options);
			const hex = result.stdout?.toString("utf8").trim().match(/^«data PNGf([0-9a-f]+)»$/i)?.[1];
			data = hex ? Buffer.from(hex, "hex") : Buffer.alloc(0);
		} else if (process.platform === "win32") {
			const script = "Add-Type -AssemblyName System.Windows.Forms; $im=[Windows.Forms.Clipboard]::GetImage(); if($im){$ms=New-Object IO.MemoryStream; $im.Save($ms,[Drawing.Imaging.ImageFormat]::Png); [Console]::Write([Convert]::ToBase64String($ms.ToArray()))}";
			const result = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", script], options);
			data = Buffer.from(result.stdout?.toString().trim() ?? "", "base64");
		} else {
			const result = process.env["WAYLAND_DISPLAY"]
				? spawnSync("wl-paste", ["--type", "image/png"], options)
				: spawnSync("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"], options);
			data = result.status === 0 ? result.stdout : Buffer.alloc(0);
		}
		if (data.length === 0) throw new Error("No PNG image on the clipboard. You can also paste an image file path.");
		const optimized = optimizeImageBytes(data, limit, this.optimizeOptions);
		const image = imagePart(optimized.bytes);
		if (!image) throw new Error("No PNG image on the clipboard. You can also paste an image file path.");
		return this.remember({ bytes: optimized.bytes, part: image });
	}

	public message(
		text: string,
		cwd: string,
		limit: number,
		warn: (note: string) => void,
		plainRefs?: readonly PlainRefSpan[],
	): PromptMessage {
		const scanText = maskPlainRefs(text, plainRefs);
		const refs: Array<
			| { readonly offset: number; readonly kind: "token"; readonly id: number }
			| { readonly offset: number; readonly kind: "path"; readonly raw: string }
		> = [];
		for (const match of scanText.matchAll(/\[Image #(\d+)\]/g)) {
			refs.push({ offset: match.index ?? 0, kind: "token", id: Number(match[1]) });
		}
		for (const match of scanText.matchAll(imageNames)) {
			refs.push({ offset: match.index ?? 0, kind: "path", raw: match[1] ?? match[2] ?? match[3]! });
		}
		refs.sort((a, b) => a.offset - b.offset);

		const images: ResponseImagePart[] = [];
		const seenIds = new Set<number>();
		const seenPaths = new Set<string>();
		for (const ref of refs) {
			if (ref.kind === "token") {
				if (seenIds.has(ref.id)) continue;
				const entry = this.clipboard.get(ref.id);
				if (!entry) continue;
				seenIds.add(ref.id);
				try {
					if (entry.bytes.byteLength > limit) {
						const optimized = optimizeImageBytes(entry.bytes, limit, this.optimizeOptions);
						const part = imagePart(optimized.bytes);
						if (!part) throw new Error(`Unsupported image for [Image #${ref.id}].`);
						images.push(part);
					} else {
						images.push(entry.part);
					}
				} catch (error) {
					warn(error instanceof Error ? error.message : String(error));
				}
				continue;
			}
			try {
				const path = imageFile(cwd, ref.raw);
				if (path && !seenPaths.has(path)) {
					seenPaths.add(path);
					images.push(readImage(path, limit, this.optimizeOptions).part);
				}
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
			}
		}
		return { text, images };
	}
}

const ignored = /(^|\/)(?:node_modules|__pycache__|\.git|\.venv|\.pytest_cache|\.DS_Store)(?:\/|$)/;

export function projectCompletions(cwd: string, query: string): string[] {
	const list = spawnSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-co", "--exclude-standard", "-z"], {
		cwd, encoding: "utf8", timeout: 2000, maxBuffer: 8 * 1024 * 1024,
	});
	const names: string[] = [];
	if (list.status === 0) names.push(...list.stdout.split("\0").slice(0, 20000));
	else {
		const dirs = [""];
		for (let i = 0; i < dirs.length && i < 2000 && names.length < 20000; i++) {
			const dir = dirs[i]!;
			let entries;
			try { entries = readdirSync(join(cwd, dir), { withFileTypes: true }); } catch { continue; }
			for (const entry of entries) {
				const path = dir + entry.name;
				if (entry.name.startsWith(".") || ignored.test(path)) continue;
				if (entry.isDirectory()) dirs.push(path + "/");
				else if (entry.isFile()) names.push(path);
			}
		}
	}
	return names.filter((name) => name && !ignored.test(name) && !/[\x00-\x1f\x7f]/.test(name) &&
		name.toLowerCase().includes(query.toLowerCase())).sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 30);
}
