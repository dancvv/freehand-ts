import { emptyContent, maxImages, maxImageBytes, type ComposerContent, type ComposerDraft, type ReviewComment } from "./composer-types.js";
import type { DesktopBridge, Reply } from "./protocol.js";

async function result<T>(request: Promise<Reply<T>>): Promise<T> {
	const reply = await request;
	if (!reply.ok) throw new Error(reply.error);
	return reply.data;
}

export class ComposerEditor {
	private sessionId: string | null = null;
	private version = 0;
	private generation = 0;
	private images: ComposerContent["images"] = [];
	private comments: ComposerContent["comments"] = [];
	private dirty = false;
	private saving: Promise<void> | null = null;
	private conflict: ComposerDraft | null = null;
	private imports = new Set<Promise<void>>();

	public constructor(
		private readonly api: DesktopBridge,
		private readonly prompt: HTMLTextAreaElement,
		private readonly chips: HTMLElement,
		private readonly onChange: () => void,
		private readonly onError: (error: unknown) => void,
	) {
		prompt.addEventListener("input", () => this.changed());
		const form = prompt.closest("form");
		form?.addEventListener("paste", (event) => {
			const files = Array.from(event.clipboardData?.files ?? []);
			if (files.length) { event.preventDefault(); this.attach(files); }
		});
		form?.addEventListener("dragover", (event) => {
			if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
		});
		form?.addEventListener("drop", (event) => {
			event.preventDefault();
			this.attach(Array.from(event.dataTransfer?.files ?? []));
		});
	}

	public select(id: string | null, draft?: ComposerDraft): void {
		if (id === this.sessionId && (this.unsettled || this.version >= (draft?.version ?? 0))) return;
		this.sessionId = id;
		this.load(draft ?? { ...emptyContent, version: 0 });
	}

	private load(draft: ComposerDraft): void {
		this.generation++;
		this.saving = null;
		this.imports = new Set();
		this.version = draft.version;
		this.prompt.value = draft.text;
		this.images = draft.images;
		this.comments = draft.comments;
		this.dirty = false;
		this.conflict = null;
		this.paint();
	}

	public get unsettled(): boolean { return this.dirty || this.saving !== null || this.imports.size > 0; }
	public get identity(): number { return this.generation; }
	public get savedVersion(): number { return this.version; }
	public get importing(): boolean { return this.imports.size > 0; }
	public get hasMessage(): boolean { return Boolean(this.prompt.value.trim() || this.images.length || this.comments.length); }
	public value(): ComposerContent { return { text: this.prompt.value, images: this.images, comments: this.comments }; }
	public clear(): void {
		this.imports = new Set();
		this.prompt.value = "";
		this.images = [];
		this.comments = [];
		this.paint();
		this.changed();
	}

	public insertText(text: string): void {
		if (!this.sessionId || this.prompt.readOnly) return;
		this.prompt.setRangeText(text, this.prompt.selectionStart, this.prompt.selectionEnd, "end");
		this.changed();
		this.prompt.focus();
	}

	public addComment(comment: ReviewComment): void {
		if (!this.sessionId || this.prompt.readOnly) return;
		this.comments = [...this.comments, comment];
		this.paint();
		this.changed();
	}

	private changed(): void {
		this.dirty = true;
		this.onChange();
		void this.save().catch(this.onError);
	}

	private save(): Promise<void> {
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

	public async flush(): Promise<void> {
		const generation = this.generation;
		const batch = this.imports;
		try { await Promise.all(batch); }
		catch (error) { if (batch === this.imports) throw error; }
		if (generation === this.generation) await this.save();
	}

	public attach(files: readonly File[]): void {
		const sessionId = this.sessionId;
		if (!sessionId || this.prompt.readOnly) return;
		const batch = this.imports;
		for (const file of files) {
			if (this.images.length + this.imports.size >= maxImages || file.size > maxImageBytes) {
				this.onError(new Error("Attach up to 8 images of at most 8 MB each."));
				break;
			}
			const operation = (async () => {
				const bytes = new Uint8Array(await file.arrayBuffer());
				if (this.imports !== batch) return;
				const image = await result(this.api.addImage({ sessionId, name: file.name, bytes }));
				if (this.imports !== batch) return;
				this.images = [...this.images, image];
				this.paint();
				this.changed();
			})();
			batch.add(operation);
			void operation.catch((error) => { if (this.imports === batch) this.onError(error); }).finally(() => {
				batch.delete(operation);
				if (this.imports === batch) this.onChange();
			});
		}
		this.onChange();
	}

	private paint(): void {
		const nodes: HTMLElement[] = [];
		const button = (label: string, act: () => void) => {
			const el = document.createElement("button");
			el.type = "button";
			el.className = "outline";
			el.textContent = label;
			el.onclick = act;
			return el;
		};
		this.images.forEach(({ name }, index) => nodes.push(button(`Remove image: ${name}`, () => {
			this.images = this.images.filter((_, i) => i !== index); this.paint(); this.changed();
		})));
		this.comments.forEach((item, index) => {
			const chip = button(`Remove comment: ${item.path}:${item.startLine}-${item.endLine} · ${item.text}`, () => {
				this.comments = this.comments.filter((_, i) => i !== index); this.paint(); this.changed();
			});
			nodes.push(chip);
		});
		if (this.conflict) {
			const current = this.conflict;
			nodes.push(button("Load saved draft", () => { this.load(current); this.onChange(); }),
				button("Save my draft instead", () => { this.version = current.version; this.conflict = null; this.paint(); this.changed(); }));
		}
		this.chips.replaceChildren(...nodes);
		this.chips.hidden = !nodes.length;
	}
}
