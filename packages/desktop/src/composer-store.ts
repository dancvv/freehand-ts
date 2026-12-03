import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { sessionUiDirectory } from "@freehand/host";
import { dirname, join } from "node:path";
import { imageMime, imagePart, isJsonObject, withFileLock, type ResponseImagePart } from "@freehand/core";
import { emptyContent, maxImages, maxImageBytes, type ComposerContent, type ComposerDraft, type DraftSaved, type ImageReference, type ReviewComment } from "./composer-types.js";

const draftLimit = 9 * 1024 * 1024;

function stringField(value: unknown, max: number): string {
	if (typeof value !== "string" || value.length > max) throw new Error("Invalid or oversized draft field.");
	return value;
}

function positiveInt(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

function reference(value: unknown): ImageReference {
	if (!isJsonObject(value) || typeof value["hash"] !== "string" || !/^[a-f0-9]{64}$/.test(value["hash"])) {
		throw new Error("Invalid image reference.");
	}
	return { hash: value["hash"], name: stringField(value["name"], 255) };
}

function comment(value: unknown): ReviewComment {
	if (!isJsonObject(value) || (value["side"] !== "old" && value["side"] !== "new") || !positiveInt(value["startLine"]) || !positiveInt(value["endLine"]) || value["endLine"] < value["startLine"]) {
		throw new Error("Invalid review selection.");
	}
	return { startLine: value["startLine"], endLine: value["endLine"], side: value["side"],
		path: stringField(value["path"], 4096), text: stringField(value["text"], 32_000) };
}

export function content(value: unknown): ComposerContent {
	if (!isJsonObject(value) || !Array.isArray(value["comments"]) || value["comments"].length > 64 ||
		!Array.isArray(value["images"]) || value["images"].length > maxImages) throw new Error("A message supports up to 8 images and 64 review comments.");
	return { text: stringField(value["text"], 1_000_000), images: value["images"].map(reference), comments: value["comments"].map(comment) };
}

function readBounded(path: string, max: number): Buffer {
	if (lstatSync(path).isSymbolicLink()) throw new Error("Invalid saved draft path.");
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > max) throw new Error("Saved draft file is invalid or too large.");
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < stat.size) {
			const count = readSync(fd, bytes, offset, stat.size - offset, offset);
			if (!count) throw new Error("The saved draft file changed while reading.");
			offset += count;
		}
		return bytes;
	} finally { closeSync(fd); }
}

export function atomicWrite(path: string, bytes: Buffer | string): void {
	const tmp = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
		renameSync(tmp, path);
		if (process.platform !== "win32") {
			const parent = openSync(dirname(path), "r");
			try { fsyncSync(parent); } finally { closeSync(parent); }
		}
	} finally { rmSync(tmp, { force: true }); }
}

export function readDraft(directory: string, homeDir?: string): ComposerDraft {
	let raw: unknown;
	try {
		const dir = sessionUiDirectory(directory, "drafts", homeDir);
		raw = JSON.parse(readBounded(join(dir, "ui-draft.json"), draftLimit).toString("utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { ...emptyContent, version: 0 };
		throw error;
	}
	if (!isJsonObject(raw) || !positiveInt(raw["version"])) throw new Error("Invalid draft version.");
	return { ...content(raw), version: raw["version"] };
}

export async function saveDraft(directory: string, baseVersion: unknown, body: unknown, homeDir?: string): Promise<DraftSaved> {
	if (baseVersion !== 0 && !positiveInt(baseVersion)) throw new Error("Invalid draft version.");
	const next = content(body);
	const dir = sessionUiDirectory(directory, "drafts", homeDir, true);
	return await withFileLock(join(dir, "ui-draft.lock"), async () => {
		const current = readDraft(directory, homeDir);
		if (current.version !== baseVersion) return { kind: "conflict", current };
		for (const image of next.images) {
			if (!lstatSync(imagePath(dir, image.hash)).isFile()) throw new Error("An attached image is unavailable.");
		}
		const version = current.version + 1;
		const json = JSON.stringify({ ...next, version });
		if (Buffer.byteLength(json) > draftLimit) throw new Error("Draft is too large to save.");
		atomicWrite(join(dir, "ui-draft.json"), json);
		return { kind: "saved", version };
	});
}

export async function recoverDraft(directory: string, homeDir: string): Promise<ComposerDraft> {
	const dir = sessionUiDirectory(directory, "drafts", homeDir, true);
	return await withFileLock(join(dir, "ui-draft.lock"), async () => {
		try { return readDraft(directory, homeDir); }
		catch {
			const path = join(dir, "ui-draft.json");
			if (!lstatSync(path).isFile()) throw new Error("The draft path is unavailable.");
			renameSync(path, join(dir, `ui-draft.unreadable-${randomUUID()}.json`));
			return { ...emptyContent, version: 0 };
		}
	});
}

function imagePath(directory: string, hash: string): string {
	return join(directory, `ui-image-${hash}`);
}

export function storeImage(directory: string, name: unknown, bytes: unknown, homeDir?: string): ImageReference {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxImageBytes || !imageMime(bytes)) {
		throw new Error("Choose a PNG, JPEG, GIF or WebP image of up to 8 MB.");
	}
	const result = { hash: createHash("sha256").update(bytes).digest("hex"), name: stringField(name, 255) };
	atomicWrite(imagePath(sessionUiDirectory(directory, "drafts", homeDir, true), result.hash), Buffer.from(bytes));
	return result;
}

export function attachedImages(directory: string, images: readonly ImageReference[], homeDir?: string): ResponseImagePart[] {
	return images.map(({ hash }) => {
		const data = readBounded(imagePath(sessionUiDirectory(directory, "drafts", homeDir), hash), maxImageBytes);
		const part = imagePart(data);
		if (!part || createHash("sha256").update(data).digest("hex") !== hash) throw new Error("A saved image changed. Remove it and attach it again.");
		return part;
	});
}
