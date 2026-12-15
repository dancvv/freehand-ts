import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
	optimizeImageBytes,
	optimizeImageBytesAsync,
	sessionUiDirectory,
	type NativeImageOptimizer,
	type OptimizeImageOptions,
} from "@freehandts/host";
import { dirname, join } from "node:path";
import { imageMime, imagePart, isJsonObject, withFileLock, type ResponseImagePart } from "@freehandts/core";
import { MAX_FILE_ATTACHMENTS, parseFileAttachment } from "./composer-files-format.js";
import { emptyContent, maxImages, maxImageBytes, maxImageInputBytes, type ComposerContent, type ComposerDraft, type DraftSaved, type ImageReference, type ReviewComment } from "./composer-types.js";

const draftLimit = 9 * 1024 * 1024;
const draftSlotPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;

function draftFileName(slot?: string): string {
	if (!slot || slot === "main") return "ui-draft.json";
	if (!draftSlotPattern.test(slot)) throw new Error("Invalid draft window slot.");
	return `ui-draft.${slot}.json`;
}

export function hasDraftContent(body: ComposerContent): boolean {
	return Boolean(body.text.trim() || body.images.length > 0 || body.comments.length > 0 || (body.files?.length ?? 0) > 0);
}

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
	const rawFiles = value["files"];
	if (rawFiles !== undefined && (!Array.isArray(rawFiles) || rawFiles.length > MAX_FILE_ATTACHMENTS)) {
		throw new Error(`A message supports up to ${MAX_FILE_ATTACHMENTS} attached files.`);
	}
	const files = rawFiles ? rawFiles.map(parseFileAttachment) : [];
	return {
		text: stringField(value["text"], 1_000_000),
		images: value["images"].map(reference),
		comments: value["comments"].map(comment),
		...(files.length > 0 ? { files } : {}),
	};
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

export type DraftSlotReadResult =
	| { readonly kind: "missing" }
	| { readonly kind: "corrupt"; readonly error: unknown }
	| { readonly kind: "present"; readonly draft: ComposerDraft };

export function readDraftSlot(directory: string, homeDir?: string, slot?: string): DraftSlotReadResult {
	let raw: unknown;
	try {
		const dir = sessionUiDirectory(directory, "drafts", homeDir);
		raw = JSON.parse(readBounded(join(dir, draftFileName(slot)), draftLimit).toString("utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { kind: "missing" };
		}
		return { kind: "corrupt", error };
	}
	try {
		if (!isJsonObject(raw) || !positiveInt(raw["version"])) throw new Error("Invalid draft version.");
		return { kind: "present", draft: { ...content(raw), version: raw["version"] } };
	} catch (error) {
		return { kind: "corrupt", error };
	}
}

export function readDraft(directory: string, homeDir?: string, slot?: string): ComposerDraft {
	const res = readDraftSlot(directory, homeDir, slot);
	if (res.kind === "missing") return { ...emptyContent, version: 0 };
	if (res.kind === "corrupt") throw res.error;
	return res.draft;
}

export async function saveDraft(directory: string, baseVersion: unknown, body: unknown, homeDir?: string, slot?: string): Promise<DraftSaved> {
	if (baseVersion !== 0 && !positiveInt(baseVersion)) throw new Error("Invalid draft version.");
	const next = content(body);
	const fileName = draftFileName(slot);
	const dir = sessionUiDirectory(directory, "drafts", homeDir, true);
	return await withFileLock(join(dir, "ui-draft.lock"), async () => {
		const current = readDraft(directory, homeDir, slot);
		if (current.version !== baseVersion) return { kind: "conflict", current };
		for (const image of next.images) {
			if (!lstatSync(imagePath(dir, image.hash)).isFile()) throw new Error("An attached image is unavailable.");
		}
		const version = current.version + 1;
		const json = JSON.stringify({ ...next, version });
		if (Buffer.byteLength(json) > draftLimit) throw new Error("Draft is too large to save.");
		atomicWrite(join(dir, fileName), json);
		return { kind: "saved", version };
	});
}

export async function recoverDraft(directory: string, homeDir: string, slot?: string): Promise<ComposerDraft> {
	const fileName = draftFileName(slot);
	const dir = sessionUiDirectory(directory, "drafts", homeDir, true);
	return await withFileLock(join(dir, "ui-draft.lock"), async () => {
		try { return readDraft(directory, homeDir, slot); }
		catch {
			const path = join(dir, fileName);
			if (!lstatSync(path).isFile()) throw new Error("The draft path is unavailable.");
			renameSync(path, join(dir, `ui-draft.unreadable-${randomUUID()}.json`));
			return { ...emptyContent, version: 0 };
		}
	});
}

export function listWindowDraftSlots(directory: string, homeDir?: string): string[] {
	try {
		const dir = sessionUiDirectory(directory, "drafts", homeDir);
		const slots: string[] = [];
		for (const name of readdirSync(dir)) {
			const match = /^ui-draft\.([a-z0-9][a-z0-9-]{0,39})\.json$/.exec(name);
			if (match?.[1] && match[1] !== "main" && !match[1].startsWith("unreadable-")) {
				slots.push(match[1]);
			}
		}
		return slots;
	} catch {
		return [];
	}
}

export type WindowDraftPromoteMode = "never" | "if-primary-empty" | "replace-primary";

export interface TakeWindowDraftResult {
	readonly promoted: boolean;
	readonly content: ComposerContent | null;
	readonly displacedPrimary: ComposerContent | null;
	readonly transferId: string | null;
}

export async function takeWindowDraft(
	directory: string,
	homeDir: string,
	slot: string,
	promote: boolean | WindowDraftPromoteMode = false,
	onPersistBeforeCleanup?: (result: TakeWindowDraftResult) => void,
): Promise<TakeWindowDraftResult> {
	if (!slot || slot === "main") return { promoted: false, content: null, displacedPrimary: null, transferId: null };
	const mode: WindowDraftPromoteMode = promote === true ? "if-primary-empty" : promote === false ? "never" : promote;
	const fileName = draftFileName(slot);
	const dir = sessionUiDirectory(directory, "drafts", homeDir, true);
	return await withFileLock(join(dir, "ui-draft.lock"), async () => {
		const slotState = readDraftSlot(directory, homeDir, slot);
		if (slotState.kind === "corrupt") {
			return { promoted: false, content: null, displacedPrimary: null, transferId: null };
		}
		if (slotState.kind === "missing") {
			// Only promote an intentionally empty focused window when the caller supplies a durable
			// pre-cleanup persistence callback to save any displaced primary draft BEFORE clearing primary.
			if (mode === "replace-primary" && onPersistBeforeCleanup) {
				try {
					const primary = readDraft(directory, homeDir);
					const primaryBody: ComposerContent = {
						text: primary.text,
						images: primary.images,
						comments: primary.comments,
						...(primary.files?.length ? { files: primary.files } : {}),
					};
					if (hasDraftContent(primaryBody)) {
						const transferId = createHash("sha256")
							.update(`${directory}\0${slot}\0missing\0${primary.version}`)
							.digest("hex")
							.slice(0, 24);
						const outcome: TakeWindowDraftResult = {
							promoted: true,
							content: { ...emptyContent },
							displacedPrimary: primaryBody,
							transferId,
						};
						onPersistBeforeCleanup(outcome);
						atomicWrite(join(dir, "ui-draft.json"), JSON.stringify({ ...emptyContent, version: primary.version + 1 }));
						return outcome;
					}
				} catch {
					// Primary unreadable: leave untouched.
				}
			}
			return { promoted: false, content: null, displacedPrimary: null, transferId: null };
		}
		const loaded = slotState.draft;
		const slotPath = join(dir, fileName);
		const transferId = createHash("sha256")
			.update(`${directory}\0${slot}\0${loaded.version}`)
			.digest("hex")
			.slice(0, 24);
		const body: ComposerContent = {
			text: loaded.text,
			images: loaded.images,
			comments: loaded.comments,
			...(loaded.files?.length ? { files: loaded.files } : {}),
		};
		const hasContent = hasDraftContent(body);
		const safeRemoveSlot = () => {
			// Only unlink if the slot file has not been superseded by a newer version.
			const currentSlot = readDraftSlot(directory, homeDir, slot);
			if (currentSlot.kind === "present" && currentSlot.draft.version === loaded.version) {
				rmSync(slotPath, { force: true });
			}
		};
		if (!hasContent && mode !== "replace-primary") {
			safeRemoveSlot();
			return { promoted: false, content: null, displacedPrimary: null, transferId };
		}
		if (mode !== "never") {
			try {
				const primary = readDraft(directory, homeDir);
				const primaryBody: ComposerContent = {
					text: primary.text,
					images: primary.images,
					comments: primary.comments,
					...(primary.files?.length ? { files: primary.files } : {}),
				};
				const primaryHasContent = hasDraftContent(primaryBody);
				if (!hasContent && !primaryHasContent) {
					safeRemoveSlot();
					return { promoted: false, content: null, displacedPrimary: null, transferId };
				}
				if (!primaryHasContent || mode === "replace-primary") {
					const version = primary.version + 1;
					const json = JSON.stringify({ ...body, version });
					if (Buffer.byteLength(json) <= draftLimit) {
						const outcome: TakeWindowDraftResult = {
							promoted: true,
							content: body,
							displacedPrimary: primaryHasContent ? primaryBody : null,
							transferId,
						};
						// Commit displaced primary (if any) to caller ledger BEFORE overwriting primary and unlinking source.
						if (outcome.displacedPrimary) {
							onPersistBeforeCleanup?.(outcome);
						}
						atomicWrite(join(dir, "ui-draft.json"), json);
						safeRemoveSlot();
						return outcome;
					}
					// Keep the slot draft on disk if promoting into primary would exceed draftLimit.
					const oversizeOutcome: TakeWindowDraftResult = {
						promoted: false,
						content: body,
						displacedPrimary: null,
						transferId,
					};
					onPersistBeforeCleanup?.(oversizeOutcome);
					return oversizeOutcome;
				}
			} catch {
				// Primary unreadable or write failed: preserve the slot draft on disk while returning content.
				const fallbackOutcome: TakeWindowDraftResult = {
					promoted: false,
					content: body,
					displacedPrimary: null,
					transferId,
				};
				onPersistBeforeCleanup?.(fallbackOutcome);
				return fallbackOutcome;
			}
		}
		const nonPromoted: TakeWindowDraftResult = {
			promoted: false,
			content: body,
			displacedPrimary: null,
			transferId,
		};
		// Persist to caller ledger BEFORE unlinking source slot so a crash never loses the only copy.
		if (onPersistBeforeCleanup) {
			onPersistBeforeCleanup(nonPromoted);
			safeRemoveSlot();
		} else {
			safeRemoveSlot();
		}
		return nonPromoted;
	});
}

function imagePath(directory: string, hash: string): string {
	return join(directory, `ui-image-${hash}`);
}

export interface StoreImageOptions {
	readonly maxBytes?: number;
	readonly nativeImage?: NativeImageOptimizer | null;
	readonly resizer?: OptimizeImageOptions["resizer"];
}

export function storeImage(
	directory: string,
	name: unknown,
	bytes: unknown,
	homeDir?: string,
	options?: StoreImageOptions,
): ImageReference {
	if (!(bytes instanceof Uint8Array)) {
		throw new Error("Choose a PNG, JPEG, GIF or WebP image of up to 20 MB.");
	}
	const budget =
		typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 1
			? Math.floor(options.maxBytes)
			: maxImageBytes;
	const optimized = optimizeImageBytes(bytes, budget, {
		maxInputBytes: maxImageInputBytes,
		nativeImage: options?.nativeImage,
		resizer: options?.resizer,
	});
	const storedBytes = optimized.bytes;
	const result = { hash: createHash("sha256").update(storedBytes).digest("hex"), name: stringField(name, 255) };
	atomicWrite(imagePath(sessionUiDirectory(directory, "drafts", homeDir, true), result.hash), Buffer.from(storedBytes));
	return result;
}

export async function storeImageAsync(
	directory: string,
	name: unknown,
	bytes: unknown,
	homeDir?: string,
	options?: StoreImageOptions,
): Promise<ImageReference> {
	if (!(bytes instanceof Uint8Array)) {
		throw new Error("Choose a PNG, JPEG, GIF or WebP image of up to 20 MB.");
	}
	const budget =
		typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 1
			? Math.floor(options.maxBytes)
			: maxImageBytes;
	const optimized = await optimizeImageBytesAsync(bytes, budget, {
		maxInputBytes: maxImageInputBytes,
		nativeImage: options?.nativeImage,
		resizer: options?.resizer,
	});
	const storedBytes = optimized.bytes;
	const result = { hash: createHash("sha256").update(storedBytes).digest("hex"), name: stringField(name, 255) };
	atomicWrite(imagePath(sessionUiDirectory(directory, "drafts", homeDir, true), result.hash), Buffer.from(storedBytes));
	return result;
}

export function readDraftImage(
	directory: string,
	hash: unknown,
	homeDir?: string,
): { readonly mime: string; readonly dataUrl: string } {
	if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
		throw new Error("Invalid draft image reference.");
	}
	const dir = sessionUiDirectory(directory, "drafts", homeDir);
	const data = readBounded(imagePath(dir, hash), maxImageInputBytes);
	const mime = imageMime(data);
	if (!mime || createHash("sha256").update(data).digest("hex") !== hash) {
		throw new Error("This draft image is unavailable.");
	}
	return { mime, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
}

export interface PreparedAttachedImage {
	readonly part: ResponseImagePart;
	readonly ref: ImageReference;
}

export function needsImageConversion(
	directory: string,
	images: readonly ImageReference[],
	homeDir?: string,
	maxBytes?: number,
): boolean {
	if (images.length === 0) return false;
	const budget =
		typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes >= 1
			? Math.floor(maxBytes)
			: maxImageBytes;
	const dir = sessionUiDirectory(directory, "drafts", homeDir);
	for (const { hash } of images) {
		try {
			const size = statSync(imagePath(dir, hash)).size;
			if (size > budget) return true;
		} catch {
			// Let the normal read path report missing/corrupted files cleanly.
		}
	}
	return false;
}

function persistConvertedDraft(
	directory: string,
	original: ImageReference,
	finalBytes: Uint8Array,
	homeDir?: string,
): ImageReference {
	const nextHash = createHash("sha256").update(finalBytes).digest("hex");
	if (nextHash === original.hash) return original;
	const draftsDir = sessionUiDirectory(directory, "drafts", homeDir, true);
	atomicWrite(imagePath(draftsDir, nextHash), Buffer.from(finalBytes));
	return { hash: nextHash, name: original.name };
}

export function prepareAttachedImages(
	directory: string,
	images: readonly ImageReference[],
	homeDir?: string,
	options?: StoreImageOptions,
): PreparedAttachedImage[] {
	const budget =
		typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 1
			? Math.floor(options.maxBytes)
			: maxImageBytes;
	return images.map((ref) => {
		const data = readBounded(imagePath(sessionUiDirectory(directory, "drafts", homeDir), ref.hash), maxImageInputBytes);
		if (createHash("sha256").update(data).digest("hex") !== ref.hash) {
			throw new Error("A saved image changed. Remove it and attach it again.");
		}
		const converted = data.byteLength > budget;
		const finalBytes = converted
			? optimizeImageBytes(data, budget, {
					maxInputBytes: maxImageInputBytes,
					nativeImage: options?.nativeImage,
					resizer: options?.resizer,
				}).bytes
			: data;
		const part = imagePart(finalBytes);
		if (!part) throw new Error("A saved image changed. Remove it and attach it again.");
		const nextRef = converted ? persistConvertedDraft(directory, ref, finalBytes, homeDir) : ref;
		return { part, ref: nextRef };
	});
}

export async function prepareAttachedImagesAsync(
	directory: string,
	images: readonly ImageReference[],
	homeDir?: string,
	options?: StoreImageOptions,
): Promise<PreparedAttachedImage[]> {
	const budget =
		typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes >= 1
			? Math.floor(options.maxBytes)
			: maxImageBytes;
	const prepared: PreparedAttachedImage[] = [];
	for (const ref of images) {
		const data = readBounded(imagePath(sessionUiDirectory(directory, "drafts", homeDir), ref.hash), maxImageInputBytes);
		if (createHash("sha256").update(data).digest("hex") !== ref.hash) {
			throw new Error("A saved image changed. Remove it and attach it again.");
		}
		const converted = data.byteLength > budget;
		const finalBytes = converted
			? (
					await optimizeImageBytesAsync(data, budget, {
						maxInputBytes: maxImageInputBytes,
						nativeImage: options?.nativeImage,
						resizer: options?.resizer,
					})
				).bytes
			: data;
		const part = imagePart(finalBytes);
		if (!part) throw new Error("A saved image changed. Remove it and attach it again.");
		const nextRef = converted ? persistConvertedDraft(directory, ref, finalBytes, homeDir) : ref;
		prepared.push({ part, ref: nextRef });
	}
	return prepared;
}

export function attachedImages(
	directory: string,
	images: readonly ImageReference[],
	homeDir?: string,
	options?: StoreImageOptions,
): ResponseImagePart[] {
	return prepareAttachedImages(directory, images, homeDir, options).map((item) => item.part);
}

export async function attachedImagesAsync(
	directory: string,
	images: readonly ImageReference[],
	homeDir?: string,
	options?: StoreImageOptions,
): Promise<ResponseImagePart[]> {
	return (await prepareAttachedImagesAsync(directory, images, homeDir, options)).map((item) => item.part);
}
