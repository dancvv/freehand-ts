import {
	classifyAttachment,
	fileExtensionLabel,
	fileSizeLabel,
	isValidPreviewDataUrl,
	MAX_FILE_ATTACHMENTS,
	mergeFileAttachments,
	quotePath,
	TEXT_FILE_MAX_BYTES,
	type ComposerFileAttachment,
} from "./composer-files-format.js";
import type { PickedComposerFile } from "./composer-files-protocol.js";
import { emptyContent, maxImages, maxImageBytes, type ComposerContent, type ComposerDraft, type ImageReference, type ReviewComment } from "./composer-types.js";
import type { DesktopBridge, Reply } from "./protocol.js";

async function result<T>(request: Promise<Reply<T>>): Promise<T> {
	const reply = await request;
	if (!reply.ok) throw new Error(reply.error);
	return reply.data;
}

interface AttachmentRead {
	readonly id: number;
	readonly sessionId: string;
	readonly name: string;
	readonly kind: "image" | "text" | "binary";
	cancelled: boolean;
	error: string | null;
	promise: Promise<void> | null;
}

interface DeferredSessionAttachments {
	readonly files: ComposerFileAttachment[];
	readonly images: ImageReference[];
	readonly pendingImages: Array<{ readonly name: string; readonly bytes: Uint8Array }>;
}

type PathAttachment = Extract<ComposerFileAttachment, { readonly kind: "path" }>;

function bytesToImageDataUrl(bytes: Uint8Array): string {
	let mime = "";
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		mime = "image/png";
	} else if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		mime = "image/jpeg";
	} else if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		mime = "image/gif";
	} else if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
		bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
	) {
		mime = "image/webp";
	}
	if (!mime || typeof btoa !== "function") return "";
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return `data:${mime};base64,${btoa(binary)}`;
}

function textPreviewExcerpt(text: string): string {
	const normalized = text.replace(/\r\n?/g, "\n").trim();
	if (!normalized) return "(empty file)";
	const lines = normalized.split("\n").slice(0, 3);
	const joined = lines.join("\n");
	return joined.length > 220 ? `${joined.slice(0, 219)}…` : joined;
}

const LARGE_PASTE_UTF8_BYTES = 32_768;
const LARGE_PASTE_LINES = 200;

export type DraftPreviewRequest =
	| { readonly kind: "text"; readonly name: string; readonly text: string; readonly size: number }
	| { readonly kind: "image"; readonly name: string; readonly dataUrl: string };

function measureUtf8Bytes(text: string): number {
	return typeof TextEncoder === "function" ? new TextEncoder().encode(text).byteLength : text.length;
}

export class ComposerEditor {
	private sessionId: string | null = null;
	private version = 0;
	private generation = 0;
	private images: ImageReference[] = [];
	private files: ComposerFileAttachment[] = [];
	private comments: ReviewComment[] = [];
	private dirty = false;
	private persistSuspended = false;
	private saving: Promise<void> | null = null;
	private conflict: ComposerDraft | null = null;
	private reads: AttachmentRead[] = [];
	private nextReadId = 1;
	private mutationSeq = 0;
	private cancelledReadSeq = 0;
	private pastedTextSeq = 0;
	private shiftPastePending = false;
	private readonly deferredBySession = new Map<string, DeferredSessionAttachments>();
	private readonly imagePreviews = new Map<string, string>();

	public constructor(
		private readonly api: DesktopBridge,
		private readonly prompt: HTMLTextAreaElement,
		private readonly chips: HTMLElement,
		private readonly onChange: () => void,
		private readonly onError: (error: unknown) => void,
		private readonly hooks?: {
			readonly onNotice?: (text: string) => void;
			readonly onPreview?: (item: DraftPreviewRequest) => void;
		},
	) {
		prompt.addEventListener("input", () => {
			this.mutationSeq += 1;
			this.changed();
		});
		prompt.addEventListener("keydown", (event) => {
			if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "v") {
				this.shiftPastePending = true;
				setTimeout(() => { this.shiftPastePending = false; }, 120);
			}
		});
		const form = prompt.closest("form");
		form?.addEventListener("paste", (event) => {
			const files = Array.from(event.clipboardData?.files ?? []);
			if (files.length) {
				event.preventDefault();
				this.attach(files);
				return;
			}
			const forceInline = this.shiftPastePending;
			this.shiftPastePending = false;
			if (forceInline || !this.sessionId || this.prompt.readOnly) return;
			const rawText = event.clipboardData?.getData("text/plain") ?? "";
			if (!rawText) return;
			const normalized = rawText.replace(/\r\n?/g, "\n");
			const bytes = measureUtf8Bytes(normalized);
			const lineCount = normalized.split("\n").length;
			if (bytes <= LARGE_PASTE_UTF8_BYTES && lineCount <= LARGE_PASTE_LINES) return;
			if (bytes > TEXT_FILE_MAX_BYTES) {
				this.hooks?.onNotice?.(`Pasted text (${fileSizeLabel(bytes)}) exceeds ${fileSizeLabel(TEXT_FILE_MAX_BYTES)} attachment limit; pasted inline.`);
				return;
			}
			if (this.files.length >= MAX_FILE_ATTACHMENTS) return;
			event.preventDefault();
			const seq = ++this.pastedTextSeq;
			const name = `Pasted text #${seq}.txt`;
			this.files = [...this.files, { kind: "text", name, size: bytes, text: normalized }];
			this.paint();
			this.changed();
			this.hooks?.onNotice?.(`Converted large paste (${fileSizeLabel(bytes)}, ${lineCount} lines) to attachment · Cmd/Ctrl+Shift+V pastes inline.`);
		});
		form?.addEventListener("dragover", (event) => {
			if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
		});
		form?.addEventListener("drop", (event) => {
			const files = Array.from(event.dataTransfer?.files ?? []);
			if (!files.length) return;
			event.preventDefault();
			event.stopPropagation();
			this.attach(files, { asPaths: event.shiftKey });
		});
	}

	public select(id: string | null, draft?: ComposerDraft): void {
		if (id === this.sessionId && (this.unsettled || this.version >= (draft?.version ?? 0))) return;
		this.persistSuspended = false;
		this.sessionId = id;
		this.load(draft ?? { ...emptyContent, version: 0 });
	}

	private load(draft: ComposerDraft): void {
		this.generation++;
		this.saving = null;
		this.version = draft.version;
		this.prompt.value = draft.text;
		this.images = [...draft.images];
		this.files = [...(draft.files ?? [])];
		this.comments = [...draft.comments];
		this.dirty = false;
		this.conflict = null;

		const id = this.sessionId;
		let mergedDeferred = false;
		let pendingUploads: Array<{ readonly name: string; readonly bytes: Uint8Array }> = [];
		if (id) {
			const deferred = this.deferredBySession.get(id);
			if (deferred) {
				this.deferredBySession.delete(id);
				if (deferred.files.length > 0) {
					this.files = mergeFileAttachments(this.files, deferred.files);
					mergedDeferred = true;
				}
				if (deferred.images.length > 0) {
					const room = Math.max(0, maxImages - this.images.length);
					if (room > 0) {
						this.images = [...this.images, ...deferred.images.slice(0, room)];
						mergedDeferred = true;
					}
				}
				pendingUploads = [...deferred.pendingImages];
			}
		}

		this.paint();
		if (mergedDeferred) {
			this.changed();
		}
		if (id && pendingUploads.length > 0) {
			for (const pending of pendingUploads) {
				this.startImageUpload(id, pending.name, pending.bytes);
			}
		}
	}

	public get currentSessionId(): string | null { return this.sessionId; }
	public get unsettled(): boolean { return this.dirty || this.saving !== null || this.importing; }
	public get identity(): number { return this.generation; }
	public get editSeq(): number { return this.mutationSeq; }
	public get readCancelSeq(): number { return this.cancelledReadSeq; }
	public get savedVersion(): number { return this.version; }
	public get importing(): boolean {
		return this.sessionId !== null && this.reads.some((read) => read.sessionId === this.sessionId && !read.cancelled && !read.error);
	}
	public get hasAttachmentError(): boolean {
		return this.sessionId !== null && this.reads.some((read) => read.sessionId === this.sessionId && !read.cancelled && Boolean(read.error));
	}
	public get hasMessage(): boolean {
		return Boolean(this.prompt.value.trim() || this.images.length || this.files.length || this.comments.length);
	}

	public value(): ComposerContent {
		return {
			text: this.prompt.value,
			images: this.images,
			comments: this.comments,
			...(this.files.length > 0 ? { files: this.files } : {}),
		};
	}

	public setPersistSuspended(suspended: boolean): void {
		this.persistSuspended = suspended;
	}

	public applyContent(body: ComposerContent, expectedSessionId?: string, persist = true): boolean {
		if (!this.canInsert(expectedSessionId)) return false;
		this.prompt.value = body.text;
		this.images = [...body.images];
		this.files = [...(body.files ?? [])];
		this.comments = [...body.comments];
		this.paint();
		if (persist) {
			this.changed();
		} else {
			this.mutationSeq += 1;
			this.onChange();
		}
		this.prompt.focus?.();
		return true;
	}

	public clear(expectedSessionId?: string): boolean {
		if (expectedSessionId && this.sessionId !== expectedSessionId) return false;
		const activeId = this.sessionId;
		if (activeId) {
			this.cancelSessionReads(activeId);
			this.deferredBySession.delete(activeId);
		}
		this.prompt.value = "";
		this.images = [];
		this.files = [];
		this.comments = [];
		this.paint();
		this.changed();
		return true;
	}

	public canInsert(expectedSessionId?: string): boolean {
		return Boolean(this.sessionId && (!expectedSessionId || this.sessionId === expectedSessionId) && !this.prompt.readOnly);
	}

	public selectionRange(): readonly [number, number] | null {
		if (typeof this.prompt.selectionStart !== "number" || typeof this.prompt.selectionEnd !== "number") return null;
		return [this.prompt.selectionStart, this.prompt.selectionEnd];
	}

	public restoreSelection(range: readonly [number, number] | null): void {
		if (!range || typeof this.prompt.setSelectionRange !== "function") return;
		const max = this.prompt.value.length;
		const start = Math.max(0, Math.min(max, range[0]));
		const end = Math.max(start, Math.min(max, range[1]));
		try {
			this.prompt.setSelectionRange(start, end);
		} catch {
			// Ignore selection errors when textarea is hidden.
		}
	}

	public insertText(text: string, expectedSessionId?: string): boolean {
		if (!this.canInsert(expectedSessionId)) return false;
		this.prompt.setRangeText(text, this.prompt.selectionStart, this.prompt.selectionEnd, "end");
		this.changed();
		this.prompt.focus();
		return true;
	}

	public replaceDraftText(text: string, caret?: number, expectedSessionId?: string): boolean {
		if (!this.canInsert(expectedSessionId)) return false;
		this.prompt.value = text;
		if (typeof caret === "number" && typeof this.prompt.setSelectionRange === "function") {
			const pos = Math.max(0, Math.min(text.length, caret));
			try {
				this.prompt.setSelectionRange(pos, pos);
			} catch {
				// Ignore selection errors when textarea is hidden.
			}
		}
		this.changed();
		this.prompt.focus();
		return true;
	}

	public insertPath(path: string, expectedSessionId?: string): boolean {
		if (!path || !this.canInsert(expectedSessionId)) return false;
		const value = this.prompt.value;
		const start = this.prompt.selectionStart ?? value.length;
		const end = this.prompt.selectionEnd ?? start;
		const before = value.slice(0, start);
		const after = value.slice(end);
		const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
		const suffix = after.length > 0 && !/^\s/.test(after) ? " " : "";
		const inserted = `${prefix}${path}${suffix}`;
		if (typeof this.prompt.setRangeText === "function") {
			this.prompt.setRangeText(inserted, start, end, "end");
		} else {
			this.prompt.value = before + inserted + after;
		}
		const caret = start + prefix.length + path.length + (suffix ? 1 : 0);
		if (typeof this.prompt.setSelectionRange === "function") {
			try {
				this.prompt.setSelectionRange(caret, caret);
			} catch {
				// Ignore selection errors when textarea is hidden.
			}
		}
		this.changed();
		this.prompt.focus?.();
		return true;
	}

	public addComment(comment: ReviewComment, expectedSessionId?: string): boolean {
		if (!this.canInsert(expectedSessionId)) return false;
		this.comments = [...this.comments, comment];
		this.paint();
		this.changed();
		return true;
	}

	private changed(): void {
		if (this.persistSuspended) {
			this.onChange();
			return;
		}
		this.dirty = true;
		this.onChange();
		void this.save().catch(this.onError);
	}

	private save(): Promise<void> {
		if (this.persistSuspended) return Promise.resolve();
		if (this.saving) return this.saving;
		if (!this.dirty || !this.sessionId) return Promise.resolve();
		if (this.conflict) return Promise.reject(new Error("Resolve the draft conflict before leaving or sending."));
		const sessionId = this.sessionId;
		const generation = this.generation;
		this.saving = (async () => {
			while (this.generation === generation && this.dirty) {
				this.dirty = false;
				try {
					const response = await result(this.api.saveDraft({ sessionId, version: this.version, content: this.value() }));
					if (this.generation !== generation) return;
					if (response.kind === "conflict") {
						this.conflict = response.current;
						this.paint();
						throw new Error("Another window saved this draft. Choose which version to keep.");
					}
					this.version = response.version;
				} catch (error) {
					if (this.generation !== generation) return;
					this.dirty = true;
					throw error;
				}
			}
		})().finally(() => { if (this.generation === generation) this.saving = null; });
		return this.saving;
	}

	public async flushSave(): Promise<void> {
		const generation = this.generation;
		if (generation === this.generation) await this.save();
	}

	public async flush(): Promise<void> {
		const generation = this.generation;
		const activeId = this.sessionId;
		const activeReads = activeId
			? this.reads.filter((read) => read.sessionId === activeId && !read.cancelled && read.promise !== null)
			: [];
		if (activeReads.length > 0) {
			await Promise.all(activeReads.map((read) => read.promise));
		}
		if (generation === this.generation) await this.save();
	}

	public attachPicked(items: readonly PickedComposerFile[], expectedSessionId?: string): void {
		const targetSessionId = expectedSessionId ?? this.sessionId;
		if (!targetSessionId) return;
		const isActive = this.sessionId === targetSessionId;
		if (isActive && this.prompt.readOnly) return;

		let changedActive = false;
		for (const item of items) {
			if (item.kind === "error") {
				this.reads.push({
					id: this.nextReadId++,
					sessionId: targetSessionId,
					name: item.name,
					kind: "text",
					cancelled: false,
					error: item.error,
					promise: null,
				});
				continue;
			}
			if (item.kind === "image") {
				if (isActive) {
					if (this.images.length >= maxImages) {
						this.reads.push({
							id: this.nextReadId++,
							sessionId: targetSessionId,
							name: item.name,
							kind: "image",
							cancelled: false,
							error: "Eight images at most",
							promise: null,
						});
						continue;
					}
					if (item.preview && /^data:image\/(png|jpeg|gif|webp);base64,/.test(item.preview)) {
						this.imagePreviews.set(item.image.hash, item.preview);
					}
					this.images = [...this.images, item.image];
					changedActive = true;
				} else {
					this.deferredFor(targetSessionId).images.push(item.image);
				}
				continue;
			}
			const attachment: ComposerFileAttachment =
				item.kind === "text"
					? { kind: "text", name: item.name, size: item.size, text: item.text }
					: {
							kind: "path",
							name: item.name,
							size: item.size,
							path: item.path,
							...(item.preview && isValidPreviewDataUrl(item.preview) ? { preview: item.preview } : {}),
							...(item.isDirectory ? { isDirectory: true } : {}),
						};
			if (isActive) {
				if (attachment.kind === "path" && this.files.some((f) => f.kind === "path" && f.path === attachment.path)) {
					continue;
				}
				if (this.files.length >= MAX_FILE_ATTACHMENTS) {
					this.reads.push({
						id: this.nextReadId++,
						sessionId: targetSessionId,
						name: item.name,
						kind: "text",
						cancelled: false,
						error: `At most ${MAX_FILE_ATTACHMENTS} files`,
						promise: null,
					});
					continue;
				}
				this.files = [...this.files, attachment];
				changedActive = true;
			} else {
				this.deferredFor(targetSessionId).files.push(attachment);
			}
		}

		if (isActive) {
			this.paint();
			if (changedActive) this.changed();
			else this.onChange();
		}
	}

	public attach(files: readonly File[], options?: { readonly asPaths?: boolean }): void {
		const sessionId = this.sessionId;
		if (!sessionId || this.prompt.readOnly) return;
		const asPaths = options?.asPaths === true;
		const pathsToInsert: string[] = [];
		let filesChanged = false;

		for (const file of files) {
			const name = file.name || "file";
			const nativePath = this.resolvePath(file);
			if (nativePath && asPaths) {
				pathsToInsert.push(quotePath(nativePath));
				continue;
			}
			const kind = classifyAttachment({ name, type: file.type });
			// Detect dropped directories cleanly via native path inspection (zero-upload folder path card).
			if (
				nativePath &&
				!file.type &&
				file.size === 0 &&
				typeof this.api.composerInspectDroppedPath === "function"
			) {
				const read: AttachmentRead = {
					id: this.nextReadId++,
					sessionId,
					name,
					kind: "binary",
					cancelled: false,
					error: null,
					promise: null,
				};
				this.reads.push(read);
				const op = (async () => {
					const inspected = await result(this.api.composerInspectDroppedPath(sessionId, nativePath));
					if (read.cancelled) return;
					this.removeRead(read);
					this.attachPicked([inspected], sessionId);
				})().catch((error: unknown) => {
					if (read.cancelled) return;
					read.error = error instanceof Error && error.message ? error.message : "Could not inspect dropped item";
					if (this.sessionId === sessionId) {
						this.paint();
						this.onChange();
					}
				});
				read.promise = op;
				continue;
			}
			if (kind === "binary") {
				if (nativePath) {
					if (this.files.some((item) => item.kind === "path" && item.path === nativePath)) continue;
					if (this.files.length >= MAX_FILE_ATTACHMENTS) {
						this.reads.push({
							id: this.nextReadId++,
							sessionId,
							name,
							kind: "binary",
							cancelled: false,
							error: `At most ${MAX_FILE_ATTACHMENTS} files`,
							promise: null,
						});
						continue;
					}
					const card: PathAttachment = {
						kind: "path",
						name,
						...(Number.isFinite(file.size) ? { size: file.size } : {}),
						path: nativePath,
					};
					this.files = [...this.files, card];
					filesChanged = true;
					this.requestPathThumbnail(sessionId, card, file);
					continue;
				}
				this.reads.push({
					id: this.nextReadId++,
					sessionId,
					name,
					kind: "binary",
					cancelled: false,
					error: "Requires a local file path",
					promise: null,
				});
				continue;
			}

			if (kind === "text") {
				const read: AttachmentRead = {
					id: this.nextReadId++,
					sessionId,
					name,
					kind: "text",
					cancelled: false,
					error: null,
					promise: null,
				};
				this.reads.push(read);
				if (file.size > TEXT_FILE_MAX_BYTES) {
					read.error = `Too large · limit ${fileSizeLabel(TEXT_FILE_MAX_BYTES)}`;
					continue;
				}
				const pendingFiles = this.reads.filter(
					(item) => item.sessionId === sessionId && item.kind === "text" && !item.cancelled && !item.error,
				).length;
				if (this.files.length + pendingFiles > MAX_FILE_ATTACHMENTS) {
					read.error = `At most ${MAX_FILE_ATTACHMENTS} files`;
					continue;
				}
				const operation = (async () => {
					const text = await file.text();
					if (read.cancelled) return;
					if (text.includes("\u0000")) {
						read.error = "Not a text file";
						if (this.sessionId === sessionId) {
							this.paint();
							this.onChange();
						}
						return;
					}
					this.removeRead(read);
					const attachment: ComposerFileAttachment = { kind: "text", name, size: file.size, text };
					if (this.sessionId === sessionId) {
						this.files = [...this.files, attachment];
						this.paint();
						this.changed();
					} else {
						this.deferredFor(sessionId).files.push(attachment);
					}
				})().catch((error: unknown) => {
					if (read.cancelled) return;
					read.error = error instanceof Error && error.message ? error.message : "Could not read this file";
					if (this.sessionId === sessionId) {
						this.paint();
						this.onChange();
					}
				});
				read.promise = operation;
				continue;
			}

			// kind === "image"
			const read: AttachmentRead = {
				id: this.nextReadId++,
				sessionId,
				name: file.name || "image",
				kind: "image",
				cancelled: false,
				error: null,
				promise: null,
			};
			this.reads.push(read);
			if (file.size > maxImageBytes) {
				read.error = `Too large · limit ${fileSizeLabel(maxImageBytes)}`;
				continue;
			}
			const pendingImages = this.reads.filter(
				(item) => item.sessionId === sessionId && item.kind === "image" && !item.cancelled && !item.error,
			).length;
			if (this.images.length + pendingImages > maxImages) {
				read.error = "Eight images at most";
				continue;
			}
			const operation = (async () => {
				const bytes = new Uint8Array(await file.arrayBuffer());
				if (read.cancelled) return;
				if (this.sessionId !== sessionId) {
					this.removeRead(read);
					this.deferredFor(sessionId).pendingImages.push({ name: read.name, bytes });
					return;
				}
				const image = await result(this.api.addImage({ sessionId, name: read.name, bytes }));
				if (read.cancelled) return;
				this.removeRead(read);
				this.rememberImagePreview(image.hash, file, bytes);
				if (this.sessionId === sessionId) {
					this.images = [...this.images, image];
					this.paint();
					this.changed();
				} else {
					this.deferredFor(sessionId).images.push(image);
				}
			})().catch((error: unknown) => {
				if (read.cancelled) return;
				read.error = error instanceof Error && error.message ? error.message : "Could not read this image";
				if (this.sessionId === sessionId) {
					this.paint();
					this.onChange();
				}
			});
			read.promise = operation;
		}

		if (pathsToInsert.length > 0) {
			this.insertPath(pathsToInsert.join(" "), sessionId);
		}
		this.paint();
		if (filesChanged) {
			this.changed();
		} else {
			this.onChange();
		}
	}

	private startImageUpload(sessionId: string, name: string, bytes: Uint8Array): void {
		const read: AttachmentRead = {
			id: this.nextReadId++,
			sessionId,
			name,
			kind: "image",
			cancelled: false,
			error: null,
			promise: null,
		};
		this.reads.push(read);
		const operation = (async () => {
			const image = await result(this.api.addImage({ sessionId, name, bytes }));
			if (read.cancelled) return;
			this.removeRead(read);
			this.rememberImagePreview(image.hash, null, bytes);
			if (this.sessionId === sessionId) {
				if (this.images.length < maxImages) {
					this.images = [...this.images, image];
					this.paint();
					this.changed();
				}
			} else {
				this.deferredFor(sessionId).images.push(image);
			}
		})().catch((error: unknown) => {
			if (read.cancelled) return;
			read.error = error instanceof Error && error.message ? error.message : "Could not read this image";
			if (this.sessionId === sessionId) {
				this.paint();
				this.onChange();
			}
		});
		read.promise = operation;
		this.paint();
		this.onChange();
	}

	private requestPathThumbnail(sessionId: string, card: PathAttachment, file: File): void {
		if (typeof this.api.composerFileThumbnail !== "function") return;
		void Promise.resolve()
			.then(() => this.api.composerFileThumbnail(file))
			.then((reply) => {
				if (!reply?.ok || !isValidPreviewDataUrl(reply.data)) return;
				if (this.sessionId === sessionId) {
					const index = this.files.indexOf(card);
					if (index < 0) return;
					const updated: PathAttachment = { ...card, preview: reply.data };
					this.files = this.files.map((item, i) => (i === index ? updated : item));
					this.paint();
					this.changed();
				} else {
					const deferred = this.deferredBySession.get(sessionId);
					if (!deferred) return;
					const index = deferred.files.indexOf(card);
					if (index >= 0) deferred.files[index] = { ...card, preview: reply.data };
				}
			})
			.catch(() => {
				// Unavailable native thumbnails fall back silently to the icon/card without blocking send.
			});
	}

	private resolvePath(file: File): string {
		if (typeof this.api.composerFilePath !== "function") return "";
		try {
			return this.api.composerFilePath(file) || "";
		} catch {
			return "";
		}
	}

	private rememberImagePreview(hash: string, _file: File | null, bytes: Uint8Array): void {
		if (this.imagePreviews.has(hash)) return;
		const url = bytesToImageDataUrl(bytes);
		if (url) this.imagePreviews.set(hash, url);
	}

	private deferredFor(sessionId: string): DeferredSessionAttachments {
		let entry = this.deferredBySession.get(sessionId);
		if (!entry) {
			entry = { files: [], images: [], pendingImages: [] };
			this.deferredBySession.set(sessionId, entry);
		}
		return entry;
	}

	private removeRead(read: AttachmentRead): void {
		const index = this.reads.indexOf(read);
		if (index >= 0) this.reads.splice(index, 1);
	}

	private cancelSessionReads(sessionId: string): void {
		for (const read of this.reads) {
			if (read.sessionId === sessionId) read.cancelled = true;
		}
		this.reads = this.reads.filter((read) => read.sessionId !== sessionId);
	}

	private paint(): void {
		const nodes: HTMLElement[] = [];
		const makeButton = (label: string, act: () => void, className = "outline", ariaLabel?: string): HTMLButtonElement => {
			const el = document.createElement("button");
			el.type = "button";
			el.className = className;
			el.textContent = label;
			if (ariaLabel && typeof el.setAttribute === "function") {
				el.setAttribute("aria-label", ariaLabel);
			}
			el.onclick = act;
			return el;
		};

		const canComposeDom = typeof document.createElement("div").append === "function";

		// 1. Attached text files and native local path cards
		this.files.forEach((file, index) => {
			if (!canComposeDom) {
				nodes.push(makeButton(`Remove file: ${file.name}`, () => {
					this.files = this.files.filter((_, i) => i !== index);
					this.paint();
					this.changed();
				}));
				return;
			}
			if (file.kind === "path") {
				const card = document.createElement("figure");
				card.className = file.isDirectory ? "file-card is-folder" : "file-card";
				card.title = file.path;
				card.dataset.filePath = file.path;

				const preview = document.createElement("img");
				preview.className = "file-card-preview";
				preview.alt = "";
				preview.hidden = true;
				if (file.preview && isValidPreviewDataUrl(file.preview)) {
					preview.onload = () => { preview.hidden = false; };
					preview.onerror = () => { preview.hidden = true; };
					preview.src = file.preview;
				}

				const caption = document.createElement("figcaption");
				caption.className = "file-card-caption";

				const info = document.createElement("div");
				info.className = "file-card-info";
				const nameEl = document.createElement("span");
				nameEl.className = "file-card-name";
				nameEl.textContent = file.isDirectory ? `📁 ${file.name}` : file.name;
				const metaEl = document.createElement("small");
				metaEl.className = "file-card-meta";
				const ext = fileExtensionLabel(file.name);
				const details = [ext, typeof file.size === "number" && !file.isDirectory ? fileSizeLabel(file.size) : ""].filter(Boolean);
				metaEl.textContent = file.isDirectory
					? "Folder · Local path"
					: details.length > 0 ? `Local file · ${details.join(" · ")}` : "Local file";
				info.append(nameEl, metaEl);

				const remove = makeButton("×", () => {
					this.mutationSeq += 1;
					this.files = this.files.filter((_, i) => i !== index);
					this.paint();
					this.changed();
					this.prompt.focus?.();
				}, "quiet icon-button file-card-remove", `Remove file: ${file.name}`);
				remove.title = `Remove ${file.name}`;

				caption.append(info, remove);
				card.append(preview, caption);
				nodes.push(card);
				return;
			}

			// Text file attachment: show filename, metadata, and visible content preview so user sees what will be sent.
			const card = document.createElement("div");
			card.className = this.hooks?.onPreview ? "composer-file-chip is-clickable" : "composer-file-chip";
			card.title = `${file.name} · ${file.text.length.toLocaleString()} characters · click to preview`;
			card.dataset.fileName = file.name;
			if (this.hooks?.onPreview) {
				card.addEventListener("click", (event) => {
					if (event.target instanceof Element && event.target.closest("button")) return;
					this.hooks?.onPreview?.({ kind: "text", name: file.name, text: file.text, size: file.size });
				});
			}

			const head = document.createElement("div");
			head.className = "composer-file-head";
			const nameEl = document.createElement("span");
			nameEl.className = "composer-file-name";
			nameEl.textContent = file.name;
			const metaEl = document.createElement("small");
			metaEl.className = "composer-file-meta";
			metaEl.textContent = `Contents · ${file.size ? fileSizeLabel(file.size) : `${file.text.length} chars`}`;
			const remove = makeButton("×", () => {
				this.mutationSeq += 1;
				this.files = this.files.filter((_, i) => i !== index);
				this.paint();
				this.changed();
				this.prompt.focus?.();
			}, "quiet icon-button composer-chip-remove", `Remove file: ${file.name}`);
			remove.title = `Remove ${file.name}`;
			head.append(nameEl, metaEl, remove);

			const preview = document.createElement("pre");
			preview.className = "composer-file-preview";
			preview.textContent = textPreviewExcerpt(file.text);

			card.append(head, preview);
			nodes.push(card);
		});

		// 2. Attached images
		this.images.forEach(({ name, hash }, index) => {
			if (!canComposeDom) {
				nodes.push(makeButton(`Remove image: ${name}`, () => {
					this.images = this.images.filter((_, i) => i !== index);
					this.paint();
					this.changed();
				}));
				return;
			}
			const chip = document.createElement("figure");
			const thumbUrl = this.imagePreviews.get(hash);
			chip.className = thumbUrl && this.hooks?.onPreview ? "composer-image-chip is-clickable" : "composer-image-chip";
			if (thumbUrl) {
				const img = document.createElement("img");
				img.className = "composer-image-thumb";
				img.src = thumbUrl;
				img.alt = name;
				chip.append(img);
				if (this.hooks?.onPreview) {
					chip.addEventListener("click", (event) => {
						if (event.target instanceof Element && event.target.closest("button")) return;
						this.hooks?.onPreview?.({ kind: "image", name, dataUrl: thumbUrl });
					});
				}
			}
			const label = document.createElement("figcaption");
			label.className = "composer-image-name";
			label.textContent = name;
			const remove = makeButton("×", () => {
				this.mutationSeq += 1;
				this.images = this.images.filter((_, i) => i !== index);
				this.paint();
				this.changed();
				this.prompt.focus?.();
			}, "quiet icon-button composer-chip-remove", `Remove image: ${name}`);
			remove.title = `Remove image: ${name}`;
			chip.append(label, remove);
			nodes.push(chip);
		});

		// 3. Active pending reads and attachment errors for this session
		const activeReads = this.sessionId
			? this.reads.filter((read) => read.sessionId === this.sessionId && !read.cancelled)
			: [];
		for (const read of activeReads) {
			if (!canComposeDom) {
				nodes.push(makeButton(
					read.error ? `Remove failed attachment: ${read.name}` : `Cancel attachment: ${read.name}`,
					() => {
						read.cancelled = true;
						this.removeRead(read);
						this.paint();
						this.onChange();
					},
				));
				continue;
			}
			const chip = document.createElement("span");
			chip.className = read.error ? "composer-file-chip is-error" : "composer-file-chip is-reading";
			chip.dataset.readName = read.name;
			const nameEl = document.createElement("span");
			nameEl.className = "composer-file-name";
			nameEl.textContent = read.name;
			const statusEl = document.createElement("small");
			statusEl.className = "composer-file-meta";
			statusEl.textContent = read.error ?? "Reading contents…";
			const cancel = makeButton(
				"×",
				() => {
					read.cancelled = true;
					this.cancelledReadSeq += 1;
					this.removeRead(read);
					this.paint();
					this.onChange();
					this.prompt.focus?.();
				},
				"quiet icon-button composer-chip-remove",
				read.error ? `Remove failed attachment: ${read.name}` : `Cancel attachment: ${read.name}`,
			);
			cancel.title = read.error ? `Remove ${read.name}` : `Cancel ${read.name}`;
			chip.append(nameEl, statusEl, cancel);
			nodes.push(chip);
		}

		// 4. Review comments
		this.comments.forEach((item, index) => {
			const chip = makeButton(`Remove comment: ${item.path}:${item.startLine}-${item.endLine} · ${item.text}`, () => {
				this.comments = this.comments.filter((_, i) => i !== index);
				this.paint();
				this.changed();
			});
			nodes.push(chip);
		});

		// 5. Draft conflict controls
		if (this.conflict) {
			const current = this.conflict;
			nodes.push(
				makeButton("Load saved draft", () => { this.load(current); this.onChange(); }),
				makeButton("Save my draft instead", () => {
					this.version = current.version;
					this.conflict = null;
					this.paint();
					this.changed();
				}),
			);
		}

		this.chips.replaceChildren(...nodes);
		this.chips.hidden = !nodes.length;
	}
}
