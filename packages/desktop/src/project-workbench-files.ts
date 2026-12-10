import { el, errorMessage, requireSelector as req } from "./dom.js";
import { t } from "./i18n.js";
import type { DesktopBridge, ProjectPreview, ProjectWorkbenchTarget } from "./protocol.js";
import type { ProjectWorkbenchState } from "./project-workbench.js";

type ReplyData<T> = Extract<T, { readonly ok: true }> extends { readonly data: infer Data } ? Data : never;
type WorkspaceFileResults = ReplyData<Awaited<ReturnType<DesktopBridge["workspaceList"]>>>;
type WorkspaceFileEntry = WorkspaceFileResults["entries"][number];

type ListState =
	| { readonly kind: "idle" }
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "ready"; readonly entries: readonly WorkspaceFileEntry[]; readonly truncated: boolean };

type PreviewState =
	| { readonly kind: "none" }
	| { readonly kind: "loading"; readonly path: string }
	| { readonly kind: "ready"; readonly path: string; readonly preview: ProjectPreview }
	| { readonly kind: "unsupported"; readonly path: string; readonly message: string };

export interface ProjectWorkbenchFilesOptions {
	readonly api: DesktopBridge;
	readonly initialState: ProjectWorkbenchState;
	readonly insertPath: (path: string, target: ProjectWorkbenchTarget) => boolean;
	readonly onNewSession: () => void;
	readonly onOpenInEditor?: (target: ProjectWorkbenchTarget, path: string, line?: number) => void;
}

const FILES_BODY_HTML = `
<div class="wb-files-toolbar">
	<div class="wb-search-box">
		<label class="sr-only" for="wb-file-search">Search files by name or path</label>
		<input id="wb-file-search" class="wb-search-input" type="search" spellcheck="false" autocomplete="off" placeholder="Search files by name or relative path…">
		<button type="button" class="quiet wb-search-clear" hidden>Clear</button>
	</div>
	<div class="wb-nav-row">
		<button type="button" class="outline wb-up-button" disabled>Up</button>
		<nav class="wb-breadcrumbs" aria-label="Folder breadcrumbs"></nav>
	</div>
</div>
<div class="wb-files-split">
	<div class="wb-files-list-pane">
		<p class="wb-list-status" role="status"></p>
		<p class="wb-inline-error" role="alert" hidden></p>
		<div class="wb-file-list" role="group" aria-label="Workspace files"></div>
	</div>
	<section class="wb-preview-pane" aria-label="File preview">
		<div class="wb-preview-empty">Select a file to preview and add its relative path to your draft.</div>
		<div class="wb-preview-content" hidden>
			<div class="wb-preview-header">
				<div class="wb-preview-file">
					<strong class="wb-preview-name"></strong>
					<code class="wb-preview-path"></code>
				</div>
				<div class="wb-preview-actions">
					<button type="button" class="outline wb-open-editor" hidden>Open in editor</button>
					<button type="button" class="primary wb-add-path">Add path to draft</button>
				</div>
			</div>
			<div class="wb-preview-hint" hidden>
				<span class="wb-muted" data-role="hint-text"></span>
				<button type="button" class="outline" data-role="hint-new-session" hidden>New session</button>
			</div>
			<div class="wb-preview-body"></div>
		</div>
	</section>
</div>`;

let bodyTemplate: HTMLTemplateElement | null = null;

function cloneBody(): DocumentFragment {
	if (!bodyTemplate) {
		bodyTemplate = document.createElement("template");
		bodyTemplate.innerHTML = FILES_BODY_HTML;
	}
	return bodyTemplate.content.cloneNode(true) as DocumentFragment;
}

function pathBase(path: string): string {
	return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

function pathParent(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash === -1 ? "" : path.slice(0, slash);
}

export class ProjectWorkbenchFiles {
	private readonly api: DesktopBridge;
	private readonly insertPath: (path: string, target: ProjectWorkbenchTarget) => boolean;
	private readonly onNewSession: () => void;
	private readonly onOpenInEditor?: ProjectWorkbenchFilesOptions["onOpenInEditor"];

	private readonly searchInput: HTMLInputElement;
	private readonly searchClear: HTMLButtonElement;
	private readonly upButton: HTMLButtonElement;
	private readonly breadcrumbs: HTMLElement;
	private readonly listStatus: HTMLElement;
	private readonly listErrorBox: HTMLElement;
	private readonly fileList: HTMLElement;
	private readonly previewEmpty: HTMLElement;
	private readonly previewContent: HTMLElement;
	private readonly previewName: HTMLElement;
	private readonly previewPath: HTMLElement;
	private readonly openEditorButton: HTMLButtonElement;
	private readonly addPathButton: HTMLButtonElement;
	private readonly previewHintRow: HTMLElement;
	private readonly previewHintText: HTMLElement;
	private readonly previewNewSession: HTMLButtonElement;
	private readonly previewBody: HTMLElement;

	private state: ProjectWorkbenchState;
	private currentKey = "none";
	private scopeGen = 0;
	private browseSeq = 0;
	private previewSeq = 0;
	private searchTimer: number | null = null;

	private currentDir = "";
	private searchQuery = "";
	private listState: ListState = { kind: "idle" };
	private previewState: PreviewState = { kind: "none" };

	public constructor(host: HTMLElement, options: ProjectWorkbenchFilesOptions) {
		this.api = options.api;
		this.state = options.initialState;
		this.insertPath = options.insertPath;
		this.onNewSession = options.onNewSession;
		this.onOpenInEditor = options.onOpenInEditor;

		const frag = cloneBody();
		this.searchInput = req<HTMLInputElement>(frag, ".wb-search-input");
		this.searchClear = req<HTMLButtonElement>(frag, ".wb-search-clear");
		this.upButton = req<HTMLButtonElement>(frag, ".wb-up-button");
		this.breadcrumbs = req<HTMLElement>(frag, ".wb-breadcrumbs");
		this.listStatus = req<HTMLElement>(frag, ".wb-list-status");
		this.listErrorBox = req<HTMLElement>(frag, ".wb-inline-error");
		this.fileList = req<HTMLElement>(frag, ".wb-file-list");
		this.previewEmpty = req<HTMLElement>(frag, ".wb-preview-empty");
		this.previewContent = req<HTMLElement>(frag, ".wb-preview-content");
		this.previewName = req<HTMLElement>(frag, ".wb-preview-name");
		this.previewPath = req<HTMLElement>(frag, ".wb-preview-path");
		this.openEditorButton = req<HTMLButtonElement>(frag, ".wb-open-editor");
		this.addPathButton = req<HTMLButtonElement>(frag, ".wb-add-path");
		this.previewHintRow = req<HTMLElement>(frag, ".wb-preview-hint");
		this.previewHintText = req<HTMLElement>(frag, '[data-role="hint-text"]');
		this.previewNewSession = req<HTMLButtonElement>(frag, '[data-role="hint-new-session"]');
		this.previewBody = req<HTMLElement>(frag, ".wb-preview-body");
		host.append(frag);

		this.searchInput.addEventListener("input", () => this.onSearchInput());
		this.searchInput.addEventListener("keydown", (event) => this.onSearchKeydown(event));
		this.searchClear.addEventListener("click", () => this.clearSearch(true));
		this.upButton.addEventListener("click", () => {
			if (!this.searchQuery && this.currentDir) void this.loadDirectory(pathParent(this.currentDir), true);
		});
		this.fileList.addEventListener("keydown", (event) => this.onFileListKeydown(event));
		this.openEditorButton.addEventListener("click", () => this.onOpenEditor());
		this.addPathButton.addEventListener("click", () => this.onAddPath());
		this.previewNewSession.addEventListener("click", () => this.onNewSession());

		this.paintAll();
	}

	public resetForScope(state: ProjectWorkbenchState, key: string, scopeGen: number): void {
		this.cancelSearchTimer();
		this.state = state;
		this.currentKey = key;
		this.scopeGen = scopeGen;
		this.browseSeq++;
		this.previewSeq++;

		this.currentDir = "";
		this.searchQuery = "";
		this.searchInput.value = "";
		this.searchClear.hidden = true;
		this.listState = { kind: "idle" };
		this.previewState = { kind: "none" };
		this.paintAll();
	}

	public updateState(state: ProjectWorkbenchState): void {
		this.state = state;
		this.paintPreviewControls();
	}

	public ensureLoaded(): void {
		if (!this.state.context || this.listState.kind !== "idle") return;
		void this.loadDirectory(this.currentDir, false);
	}

	public refresh(): void {
		if (!this.state.context) return;
		if (this.searchQuery) {
			this.cancelSearchTimer();
			void this.runSearch(this.searchQuery, ++this.browseSeq);
		} else {
			void this.loadDirectory(this.currentDir, false);
		}
	}

	public focus(): void {
		this.searchInput.focus();
	}

	public dispose(): void {
		this.cancelSearchTimer();
		this.scopeGen++;
		this.browseSeq++;
		this.previewSeq++;
	}

	private cancelSearchTimer(): void {
		if (this.searchTimer !== null) {
			window.clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
	}

	private isCurrent(scope: number, key: string): boolean {
		return scope === this.scopeGen && key === this.currentKey;
	}

	private selectedPath(): string | null {
		return this.previewState.kind === "none" ? null : this.previewState.path;
	}

	private onSearchInput(): void {
		const raw = this.searchInput.value;
		this.searchClear.hidden = raw.length === 0;
		this.cancelSearchTimer();
		const query = raw.trim();
		if (!query) {
			this.searchQuery = "";
			void this.loadDirectory(this.currentDir, false);
			return;
		}
		this.searchQuery = query;
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.browseSeq;
		this.listState = { kind: "loading" };
		this.paintBreadcrumbs();
		this.paintFileList(false);
		this.searchTimer = window.setTimeout(() => {
			this.searchTimer = null;
			if (!this.isCurrent(scope, key) || seq !== this.browseSeq) return;
			void this.runSearch(query, seq);
		}, 180);
	}

	private onSearchKeydown(event: KeyboardEvent): void {
		if (event.key === "Enter") {
			if (event.isComposing || event.keyCode === 229) return;
			event.preventDefault();
			const query = this.searchInput.value.trim();
			this.cancelSearchTimer();
			if (!query) {
				this.searchQuery = "";
				void this.loadDirectory(this.currentDir, false);
			} else {
				this.searchQuery = query;
				void this.runSearch(query, ++this.browseSeq);
			}
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			if (this.searchInput.value.length > 0 || this.searchQuery.length > 0) {
				this.clearSearch(true);
			}
		}
	}

	private clearSearch(restoreFocus: boolean): void {
		this.cancelSearchTimer();
		this.searchInput.value = "";
		this.searchClear.hidden = true;
		const wasSearching = this.searchQuery.length > 0;
		this.searchQuery = "";
		if (wasSearching) void this.loadDirectory(this.currentDir, false);
		else this.paintBreadcrumbs();
		if (restoreFocus) this.searchInput.focus();
	}

	private async loadDirectory(directory: string, focusList: boolean): Promise<void> {
		const target = this.state.context?.target;
		if (!target) return;
		this.cancelSearchTimer();
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.browseSeq;
		this.currentDir = directory;
		this.listState = { kind: "loading" };
		this.paintBreadcrumbs();
		this.paintFileList(false);
		try {
			const reply = await this.api.workspaceList(target, directory);
			if (!this.isCurrent(scope, key) || seq !== this.browseSeq) return;
			this.listState = reply.ok
				? { kind: "ready", entries: reply.data.entries, truncated: reply.data.truncated }
				: { kind: "error", message: reply.error };
			this.paintFileList(focusList);
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.browseSeq) return;
			this.listState = { kind: "error", message: errorMessage(error) };
			this.paintFileList(focusList);
		}
	}

	private async runSearch(query: string, seq: number): Promise<void> {
		const target = this.state.context?.target;
		if (!target) return;
		const scope = this.scopeGen;
		const key = this.currentKey;
		this.listState = { kind: "loading" };
		this.paintBreadcrumbs();
		this.paintFileList(false);
		try {
			const reply = await this.api.workspaceSearch(target, query);
			if (!this.isCurrent(scope, key) || seq !== this.browseSeq) return;
			this.listState = reply.ok
				? { kind: "ready", entries: reply.data.entries, truncated: reply.data.truncated }
				: { kind: "error", message: reply.error };
			this.paintFileList(false);
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.browseSeq) return;
			this.listState = { kind: "error", message: errorMessage(error) };
			this.paintFileList(false);
		}
	}

	private async selectFile(path: string): Promise<void> {
		const target = this.state.context?.target;
		if (!target) return;
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.previewSeq;
		this.previewState = { kind: "loading", path };
		this.paintSelection();
		this.paintPreview();
		try {
			const reply = await this.api.workspacePreview(target, path);
			if (!this.isCurrent(scope, key) || seq !== this.previewSeq) return;
			this.previewState = reply.ok
				? { kind: "ready", path, preview: reply.data }
				: { kind: "unsupported", path, message: reply.error };
			this.paintPreview();
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.previewSeq) return;
			this.previewState = { kind: "unsupported", path, message: errorMessage(error) };
			this.paintPreview();
		}
	}

	private onAddPath(): void {
		const target = this.state.context?.target;
		const path = this.selectedPath();
		if (!target || !path || !this.state.canInsertDraft || this.state.busy) return;
		this.insertPath(path, target);
	}

	private onOpenEditor(): void {
		const target = this.state.context?.target;
		const path = this.selectedPath();
		if (!target || !path || !this.onOpenInEditor) return;
		this.onOpenInEditor(target, path, 1);
	}

	private onFileListKeydown(event: KeyboardEvent): void {
		const buttons = Array.from(this.fileList.querySelectorAll<HTMLButtonElement>("button.wb-file-row"));
		if (!buttons.length) return;
		const index = document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
		if (index === -1) return;
		let nextIndex = -1;
		if (event.key === "ArrowDown") nextIndex = Math.min(buttons.length - 1, index + 1);
		else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
		else if (event.key === "Home") nextIndex = 0;
		else if (event.key === "End") nextIndex = buttons.length - 1;
		if (nextIndex !== -1 && nextIndex !== index) {
			event.preventDefault();
			buttons[nextIndex]?.focus();
		}
	}

	private paintAll(): void {
		this.paintBreadcrumbs();
		this.paintFileList(false);
		this.paintPreview();
	}

	private paintBreadcrumbs(): void {
		const ctx = this.state.context;
		this.upButton.disabled = !ctx || Boolean(this.searchQuery) || this.currentDir === "";

		const items: HTMLElement[] = [];
		const rootButton = el("button", ctx ? pathBase(ctx.cwd) || ctx.cwd : "Root", "quiet wb-crumb");
		rootButton.type = "button";
		rootButton.title = ctx?.cwd ?? "";
		if (!this.searchQuery && this.currentDir === "") rootButton.setAttribute("aria-current", "location");
		rootButton.addEventListener("click", () => {
			if (this.searchQuery) {
				this.searchInput.value = "";
				this.searchClear.hidden = true;
				this.searchQuery = "";
			}
			void this.loadDirectory("", true);
		});
		items.push(rootButton);

		if (this.searchQuery) {
			items.push(el("span", "·", "wb-crumb-sep"), el("span", "Search", "wb-crumb-search"));
		} else if (this.currentDir) {
			const segments = this.currentDir.split("/").filter(Boolean);
			let acc = "";
			segments.forEach((segment, index) => {
				acc = acc ? `${acc}/${segment}` : segment;
				const targetDir = acc;
				items.push(el("span", "/", "wb-crumb-sep"));
				const button = el("button", segment, "quiet wb-crumb");
				button.type = "button";
				button.title = targetDir;
				if (index === segments.length - 1) button.setAttribute("aria-current", "location");
				button.addEventListener("click", () => void this.loadDirectory(targetDir, true));
				items.push(button);
			});
		}

		this.breadcrumbs.replaceChildren(...items);
	}

	private paintFileList(focusFirst: boolean): void {
		switch (this.listState.kind) {
			case "idle":
				this.listErrorBox.hidden = true;
				this.listErrorBox.textContent = "";
				this.listStatus.textContent = "";
				this.fileList.replaceChildren();
				return;
			case "loading":
				this.listErrorBox.hidden = true;
				this.listErrorBox.textContent = "";
				this.listStatus.textContent = this.searchQuery ? `Searching for "${this.searchQuery}"…` : "Loading folder…";
				return;
			case "error":
				this.listErrorBox.hidden = false;
				this.listErrorBox.textContent = this.listState.message;
				this.listStatus.textContent = "";
				this.fileList.replaceChildren();
				return;
			case "ready":
				break;
		}

		this.listErrorBox.hidden = true;
		this.listErrorBox.textContent = "";

		const { entries, truncated } = this.listState;
		const count = entries.length;
		if (this.searchQuery) {
			const unit = count === 1 ? "match" : "matches";
			this.listStatus.textContent = truncated
				? `Showing first ${count} ${unit} (truncated — refine search)`
				: `${count} ${unit}`;
		} else {
			const unit = count === 1 ? "item" : "items";
			this.listStatus.textContent = truncated ? `Showing first ${count} ${unit} (truncated)` : `${count} ${unit}`;
		}

		if (count === 0) {
			this.fileList.replaceChildren(
				el(
					"p",
					this.searchQuery ? `No files match "${this.searchQuery}".` : "This folder is empty.",
					"wb-empty-note",
				),
			);
			return;
		}

		const baseCounts = new Map<string, number>();
		for (const entry of entries) {
			const base = pathBase(entry.path);
			baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
		}

		const selected = this.selectedPath();
		const rows = entries.map((entry) => {
			const button = el("button", undefined, "wb-file-row");
			button.type = "button";
			button.dataset.kind = entry.kind;
			button.dataset.path = entry.path;
			button.title = entry.path;
			if (entry.kind === "file" && entry.path === selected) button.setAttribute("aria-current", "true");

			const kindSr = el("span", entry.kind === "directory" ? "Folder: " : "File: ", "sr-only");

			const base = pathBase(entry.path);
			const isDuplicate = (baseCounts.get(base) ?? 0) > 1;
			const main = el("span", undefined, "wb-entry-main");
			main.append(el("span", entry.kind === "directory" ? `${base}/` : base, "wb-entry-name"));
			if (this.searchQuery || pathParent(entry.path) || isDuplicate) {
				main.append(el("span", entry.path, isDuplicate ? "wb-entry-path duplicate" : "wb-entry-path"));
			}

			button.append(kindSr, main);
			button.addEventListener("click", () => {
				if (entry.kind === "directory") {
					if (this.searchQuery) {
						this.searchInput.value = "";
						this.searchClear.hidden = true;
						this.searchQuery = "";
					}
					void this.loadDirectory(entry.path, true);
				} else {
					void this.selectFile(entry.path);
				}
			});
			return button;
		});

		this.fileList.replaceChildren(...rows);
		if (focusFirst) rows[0]?.focus();
	}

	private paintSelection(): void {
		const selected = this.selectedPath();
		for (const button of this.fileList.querySelectorAll<HTMLButtonElement>("button.wb-file-row")) {
			if (button.dataset.kind === "file" && button.dataset.path === selected) {
				button.setAttribute("aria-current", "true");
			} else {
				button.removeAttribute("aria-current");
			}
		}
	}

	private paintPreviewControls(): void {
		const hasSelected = this.previewState.kind !== "none";
		const canOpenEditor = Boolean(hasSelected && this.state.context && this.onOpenInEditor);
		this.openEditorButton.hidden = !canOpenEditor;
		this.openEditorButton.disabled = !canOpenEditor;
		this.openEditorButton.textContent = t("Open in editor", "在编辑器中打开");
		this.addPathButton.disabled = !hasSelected || !this.state.canInsertDraft || this.state.busy;
		this.previewHintRow.hidden = !hasSelected || this.state.canInsertDraft;
		this.previewHintText.textContent = this.state.insertDisabledReason;
		this.previewNewSession.hidden = this.state.hasSession || !this.state.context;
		this.previewNewSession.disabled = !this.state.canStartSession;
	}

	private paintPreview(): void {
		if (this.previewState.kind === "none") {
			this.previewEmpty.hidden = false;
			this.previewContent.hidden = true;
			this.previewBody.replaceChildren();
			this.paintPreviewControls();
			return;
		}

		const { path } = this.previewState;
		this.previewEmpty.hidden = true;
		this.previewContent.hidden = false;
		this.previewName.textContent = pathBase(path);
		this.previewPath.textContent = path;
		this.previewPath.title = path;
		this.paintPreviewControls();

		switch (this.previewState.kind) {
			case "loading": {
				const loading = el("p", "Loading preview…", "wb-muted");
				loading.setAttribute("role", "status");
				this.previewBody.replaceChildren(loading);
				break;
			}
			case "ready": {
				const { preview } = this.previewState;
				if (preview.kind === "text") {
					const pre = el("pre", preview.text, "wb-preview-text");
					pre.tabIndex = 0;
					this.previewBody.replaceChildren(pre);
				} else {
					const wrap = el("div", undefined, "wb-preview-image-wrap");
					const img = el("img", undefined, "wb-preview-image");
					img.src = preview.dataUrl;
					img.alt = path;
					wrap.append(img, el("p", "Adds relative path as plain text.", "wb-muted"));
					this.previewBody.replaceChildren(wrap);
				}
				break;
			}
			case "unsupported": {
				const box = el("div", undefined, "wb-preview-unsupported");
				box.setAttribute("role", "status");
				box.append(el("strong", "Preview unavailable"), el("p", this.previewState.message));
				this.previewBody.replaceChildren(box);
				break;
			}
		}
	}
}
