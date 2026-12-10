import { el } from "./dom.js";
import { t } from "./i18n.js";
import { createImageLoader, loadMessageImage } from "./message-image-loader.js";
import { openImageLightbox, renderSafeMarkdown, type MessageActions } from "./message-content.js";
import type { ArtifactAction, ArtifactPreview, ArtifactRootKind, DesktopBridge } from "./protocol.js";

export interface PreviewPanelOptions {
	readonly api: DesktopBridge;
	readonly host: HTMLElement;
	readonly onOpenChange: (open: boolean) => void;
	readonly onOpenInEditor?: (path: string, line?: number) => Promise<string | void> | void;
}

interface PreviewTabState {
	readonly key: string;
	readonly sessionId: string;
	readonly requestedPath: string;
	requestedLine: number | null;
	label: string;
	mode: "rendered" | "source";
	status: "loading" | "ready" | "error";
	data: ArtifactPreview | null;
	error: string | null;
	scrollTop: number;
	blobUrl: string | null;
	needsTicketRefresh: boolean;
	requestSeq: number;
	generation: number;
	closed: boolean;
	readonly panel: HTMLDivElement;
}

function isTicketedWebPreview(data: ArtifactPreview | null): boolean {
	if (!data) return false;
	if (data.kind === "pdf") return Boolean(data.pdfUrl);
	if (data.kind === "image") return data.dataUrl.startsWith("/api/artifact-image?");
	return false;
}

interface SessionPreviewStore {
	readonly tabs: PreviewTabState[];
	activeKey: string | null;
}

const MAX_PREVIEW_TABS = 12;

const ROOT_BADGE: Readonly<Record<ArtifactRootKind, string>> = {
	project: "Project",
	session: "Session",
	temp: "Temp",
};

function isHtmlFile(name: string): boolean {
	return /\.html?$/iu.test(name);
}

function previewTypeBadge(tab: PreviewTabState): string {
	const name = tab.data?.name ?? tabBaseName(tab.requestedPath, tab.label);
	if (tab.data) {
		switch (tab.data.kind) {
			case "markdown": return "MD";
			case "table": return /\.tsv$/iu.test(name) ? "TSV" : "CSV";
			case "pdf": return "PDF";
			case "image": return "IMG";
			case "unsupported": return "BIN";
			default: break;
		}
	}
	const ext = /\.([a-z0-9]{1,5})$/iu.exec(name)?.[1]?.toUpperCase();
	if (!ext) return "FILE";
	if (ext === "HTM") return "HTML";
	if (ext === "MARKDOWN") return "MD";
	return ext;
}

function buildSandboxedHtmlSrcdoc(html: string): string {
	const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;">`;
	if (/<head\b[^>]*>/iu.test(html)) {
		return html.replace(/<head\b[^>]*>/iu, (match) => `${match}${csp}`);
	}
	return `<!doctype html><html><head><meta charset="utf-8">${csp}</head><body>${html}</body></html>`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function tabBaseName(path: string, fallback: string): string {
	const base = path.split(/[/\\]/u).filter(Boolean).at(-1);
	return base || fallback || path;
}

export class PreviewPanel {
	private readonly api: DesktopBridge;
	private readonly host: HTMLElement;
	private readonly onOpenChange: (open: boolean) => void;
	private readonly onOpenInEditor?: PreviewPanelOptions["onOpenInEditor"];
	private readonly sessions = new Map<string, SessionPreviewStore>();

	private readonly tabList: HTMLDivElement;
	private readonly closeButton: HTMLButtonElement;
	private readonly rootBadge: HTMLSpanElement;
	private readonly pathLabel: HTMLElement;
	private readonly toggleModeButton: HTMLButtonElement;
	private readonly refreshButton: HTMLButtonElement;
	private readonly openEditorButton: HTMLButtonElement;
	private readonly saveAsButton: HTMLButtonElement;
	private readonly openAppButton: HTMLButtonElement;
	private readonly revealButton: HTMLButtonElement;
	private readonly copyPathButton: HTMLButtonElement;
	private readonly statusLine: HTMLParagraphElement;
	private readonly panelsContainer: HTMLDivElement;

	private currentSessionId: string | null = null;
	private requestCounter = 0;
	private viewGeneration = 0;
	private statusTimer: ReturnType<typeof setTimeout> | null = null;

	public constructor(options: PreviewPanelOptions) {
		this.api = options.api;
		this.host = options.host;
		this.onOpenChange = options.onOpenChange;
		this.onOpenInEditor = options.onOpenInEditor;

		const header = el("header", undefined, "preview-header");
		this.tabList = el("div", undefined, "preview-tabs");
		this.tabList.setAttribute("role", "tablist");
		this.tabList.setAttribute("aria-label", "Open document previews");
		this.tabList.addEventListener("keydown", (event) => this.onTabListKeyDown(event));

		this.closeButton = el("button", "Close", "quiet preview-close");
		this.closeButton.id = "preview-close";
		this.closeButton.type = "button";
		this.closeButton.dataset.previewAction = "close-panel";
		this.closeButton.setAttribute("aria-label", "Close document preview");
		this.closeButton.addEventListener("click", () => this.closeAll());
		header.append(this.tabList, this.closeButton);

		const toolbar = el("div", undefined, "preview-toolbar");
		const location = el("div", undefined, "preview-location");
		this.rootBadge = el("span", "", "preview-root-badge");
		this.rootBadge.hidden = true;
		this.pathLabel = el("code", "", "preview-path");
		location.append(this.rootBadge, this.pathLabel);

		const actions = el("div", undefined, "preview-actions");
		this.toggleModeButton = this.actionButton("Source", "toggle-mode", () => this.toggleMode());
		this.toggleModeButton.hidden = true;
		this.refreshButton = this.actionButton("Refresh", "refresh", () => this.refreshActive());
		this.openEditorButton = this.actionButton(t("Open in editor", "在编辑器中打开"), "open-editor", () => void this.runOpenInEditor());
		this.openEditorButton.hidden = !this.onOpenInEditor;
		this.saveAsButton = this.actionButton("Save As", "save-as", () => void this.runAction("save-as"));
		this.openAppButton = this.actionButton("Open in app", "open", () => void this.runAction("open"));
		this.revealButton = this.actionButton("Show in folder", "reveal", () => void this.runAction("reveal"));
		this.copyPathButton = this.actionButton("Copy path", "copy-path", () => void this.runAction("copy-path"));
		actions.append(
			this.toggleModeButton,
			this.refreshButton,
			this.openEditorButton,
			this.saveAsButton,
			this.openAppButton,
			this.revealButton,
			this.copyPathButton,
		);
		toolbar.append(location, actions);

		this.statusLine = el("p", "", "preview-status");
		this.statusLine.setAttribute("role", "status");
		this.statusLine.hidden = true;

		this.panelsContainer = el("div", undefined, "preview-panels");
		this.panelsContainer.dataset.previewBody = "true";

		this.host.replaceChildren(header, toolbar, this.statusLine, this.panelsContainer);
		this.host.hidden = true;
	}

	public isOpen(): boolean {
		return !this.host.hidden;
	}

	public activeDocumentPath(): string | null {
		const store = this.currentStore();
		return store?.activeKey ?? null;
	}

	public setSession(sessionId: string | null): void {
		if (sessionId === this.currentSessionId) return;
		this.captureActiveScroll();
		this.currentSessionId = sessionId;
		this.viewGeneration += 1;
		this.clearStatus();
		this.syncSessionDom();
	}

	public open(sessionId: string, path: string, label?: string, line?: number | null): void {
		if (sessionId !== this.currentSessionId) {
			this.setSession(sessionId);
		}
		if (!this.currentSessionId) return;
		const store = this.ensureStore(sessionId);
		const existing = store.tabs.find((tab) => tab.key === path || tab.data?.path === path);
		if (existing) {
			if (typeof line === "number" && Number.isSafeInteger(line) && line >= 1) {
				existing.requestedLine = line;
			}
			this.activateTab(store, existing.key);
			if (existing.status === "error") {
				void this.loadTab(existing, false);
			}
			return;
		}

		const panel = el("div", undefined, "preview-tab-panel");
		panel.dataset.previewPanel = path;
		panel.tabIndex = 0;
		const tab: PreviewTabState = {
			key: path,
			sessionId,
			requestedPath: path,
			requestedLine: typeof line === "number" && Number.isSafeInteger(line) && line >= 1 ? line : null,
			label: label || tabBaseName(path, path),
			mode: isHtmlFile(path) ? "source" : "rendered",
			status: "loading",
			data: null,
			error: null,
			scrollTop: 0,
			blobUrl: null,
			needsTicketRefresh: false,
			requestSeq: 0,
			generation: 0,
			closed: false,
			panel,
		};
		panel.addEventListener("scroll", () => {
			if (!panel.hidden) tab.scrollTop = panel.scrollTop;
		});
		store.tabs.push(tab);
		while (store.tabs.length > MAX_PREVIEW_TABS) {
			const evictIdx = store.tabs.findIndex((candidate) => candidate.key !== tab.key && candidate.key !== store.activeKey);
			const targetIdx = evictIdx === -1 ? 0 : evictIdx;
			const [evicted] = store.tabs.splice(targetIdx, 1);
			if (evicted) {
				evicted.closed = true;
				evicted.generation += 1;
				evicted.data = null;
				this.revokeBlob(evicted);
				evicted.panel.remove();
			}
		}
		this.panelsContainer.append(panel);
		this.activateTab(store, tab.key);
		void this.loadTab(tab, false);
	}

	public closeAll(): void {
		const store = this.currentStore();
		this.viewGeneration += 1;
		if (store) {
			for (const tab of store.tabs) {
				tab.closed = true;
				tab.generation += 1;
				tab.data = null;
				this.revokeBlob(tab);
				tab.panel.remove();
			}
			store.tabs.length = 0;
			store.activeKey = null;
		}
		this.clearStatus();
		this.syncSessionDom();
	}

	public handleEscape(): boolean {
		if (this.host.hidden) return false;
		if (!matchMedia("(max-width: 1030px)").matches && !this.host.contains(document.activeElement)) {
			return false;
		}
		this.closeAll();
		return true;
	}

	public dispose(): void {
		this.viewGeneration += 1;
		this.clearStatus();
		for (const store of this.sessions.values()) {
			for (const tab of store.tabs) {
				tab.closed = true;
				tab.generation += 1;
				tab.data = null;
				this.revokeBlob(tab);
				tab.panel.remove();
			}
		}
		this.sessions.clear();
		this.currentSessionId = null;
		this.host.hidden = true;
	}

	private actionButton(label: string, action: string, onClick: () => void): HTMLButtonElement {
		const btn = el("button", label, "quiet preview-action-btn");
		btn.type = "button";
		btn.dataset.previewAction = action;
		btn.addEventListener("click", onClick);
		return btn;
	}

	private currentStore(): SessionPreviewStore | null {
		return this.currentSessionId ? (this.sessions.get(this.currentSessionId) ?? null) : null;
	}

	private ensureStore(sessionId: string): SessionPreviewStore {
		let store = this.sessions.get(sessionId);
		if (!store) {
			store = { tabs: [], activeKey: null };
			this.sessions.set(sessionId, store);
		}
		return store;
	}

	private activeTab(): PreviewTabState | null {
		const store = this.currentStore();
		if (!store || !store.activeKey) return null;
		return store.tabs.find((tab) => tab.key === store.activeKey) ?? null;
	}

	private captureActiveScroll(): void {
		const tab = this.activeTab();
		if (tab && !tab.panel.hidden) {
			tab.scrollTop = tab.panel.scrollTop;
		}
	}

	private activateTab(store: SessionPreviewStore, key: string): void {
		this.captureActiveScroll();
		if (store.activeKey !== key) {
			this.viewGeneration += 1;
		}
		store.activeKey = key;
		this.clearStatus();
		this.syncSessionDom();
	}

	private closeTab(key: string): void {
		const store = this.currentStore();
		if (!store) return;
		const index = store.tabs.findIndex((tab) => tab.key === key);
		if (index === -1) return;
		this.viewGeneration += 1;
		const [removed] = store.tabs.splice(index, 1);
		if (removed) {
			removed.closed = true;
			removed.generation += 1;
			removed.data = null;
			this.revokeBlob(removed);
			removed.panel.remove();
		}
		if (store.activeKey === key) {
			const next = store.tabs[index] ?? store.tabs[index - 1] ?? null;
			store.activeKey = next ? next.key : null;
		}
		this.clearStatus();
		this.syncSessionDom();
		const nextTabButton = this.tabList.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
		nextTabButton?.focus({ preventScroll: true });
	}

	private syncSessionDom(): void {
		const store = this.currentStore();
		const tabs = store?.tabs ?? [];
		const open = tabs.length > 0;
		const wasOpen = !this.host.hidden;
		this.host.hidden = !open;

		const desiredPanels = new Set<HTMLElement>(tabs.map((tab) => tab.panel));
		// Before detaching a Web ticketed PDF/image panel from another session, unload its ticketed DOM
		// so re-attaching later never fires a request with an expired ticket (Electron blob:/data: stays intact).
		for (const [sid, sessionStore] of this.sessions) {
			if (sid === this.currentSessionId) continue;
			for (const otherTab of sessionStore.tabs) {
				if (otherTab.panel.parentElement === this.panelsContainer && isTicketedWebPreview(otherTab.data)) {
					otherTab.needsTicketRefresh = true;
					otherTab.panel.replaceChildren(el("p", "Loading document preview…", "preview-loading"));
				}
			}
		}
		if (!open) {
			this.tabList.replaceChildren();
			this.panelsContainer.replaceChildren();
			if (wasOpen) this.onOpenChange(false);
			return;
		}

		// Ensure only current session's panels are attached to panelsContainer, preserving live DOM nodes (e.g. Electron blob PDF iframes).
		for (const child of Array.from(this.panelsContainer.children)) {
			if (child instanceof HTMLElement && !desiredPanels.has(child)) {
				child.remove();
			}
		}
		let tabToRenew: PreviewTabState | null = null;
		for (const tab of tabs) {
			if (tab.panel.parentElement !== this.panelsContainer) {
				this.panelsContainer.append(tab.panel);
			}
			const isActive = tab.key === store!.activeKey;
			tab.panel.hidden = !isActive;
			if (isActive) {
				tab.panel.scrollTop = tab.scrollTop;
				if (tab.needsTicketRefresh && !tab.closed) {
					tab.needsTicketRefresh = false;
					tabToRenew = tab;
				}
			}
		}

		this.renderTabBar(tabs, store!.activeKey);
		this.renderToolbar(this.activeTab());
		if (!wasOpen) this.onOpenChange(true);
		if (tabToRenew) {
			void this.loadTab(tabToRenew, true);
		}
	}

	private renderTabBar(tabs: readonly PreviewTabState[], activeKey: string | null): void {
		const items = tabs.map((tab) => {
			const wrap = el("div", undefined, "preview-tab-item");
			const selected = tab.key === activeKey;
			wrap.classList.toggle("active", selected);

			const name = tab.data?.name ?? tabBaseName(tab.requestedPath, tab.label);
			const btn = el("button", undefined, "preview-tab");
			btn.type = "button";
			btn.setAttribute("role", "tab");
			btn.setAttribute("aria-selected", String(selected));
			btn.tabIndex = selected ? 0 : -1;
			btn.dataset.previewTab = tab.key;
			btn.title = tab.data?.displayPath ?? tab.requestedPath;
			const badge = el("span", previewTypeBadge(tab), "preview-type-badge");
			badge.setAttribute("aria-hidden", "true");
			const text = el("span", name, "preview-tab-name");
			btn.append(badge, text);
			btn.addEventListener("click", () => {
				const store = this.currentStore();
				if (store) this.activateTab(store, tab.key);
			});

			const close = el("button", "×", "preview-tab-close");
			close.type = "button";
			close.setAttribute("aria-label", `Close ${name}`);
			close.title = `Close ${name}`;
			close.addEventListener("click", (event) => {
				event.stopPropagation();
				this.closeTab(tab.key);
			});

			wrap.append(btn, close);
			return wrap;
		});
		this.tabList.replaceChildren(...items);
	}

	private renderToolbar(tab: PreviewTabState | null): void {
		if (!tab) return;
		const data = tab.status === "ready" ? tab.data : null;
		if (data) {
			this.rootBadge.textContent = ROOT_BADGE[data.rootKind];
			this.rootBadge.hidden = false;
			this.pathLabel.textContent = data.displayPath;
			this.pathLabel.title = `${data.path} · ${formatBytes(data.size)}`;
			this.revealButton.textContent = data.revealLabel;
			this.openAppButton.hidden = !data.canOpen;
			this.openAppButton.disabled = !data.canOpen;
			this.saveAsButton.disabled = false;
			this.revealButton.disabled = false;
			this.copyPathButton.disabled = false;
			const canOpenEditor = Boolean(this.onOpenInEditor && data.rootKind === "project");
			this.openEditorButton.hidden = !canOpenEditor;
			this.openEditorButton.disabled = !canOpenEditor;
			this.openEditorButton.textContent = tab.requestedLine
				? t(`Open in editor (:${tab.requestedLine})`, `在编辑器中打开 (:${tab.requestedLine})`)
				: t("Open in editor", "在编辑器中打开");
		} else {
			this.rootBadge.textContent = "";
			this.rootBadge.hidden = true;
			this.pathLabel.textContent = tab.requestedPath;
			this.pathLabel.title = tab.requestedPath;
			this.openAppButton.hidden = true;
			this.openAppButton.disabled = true;
			this.openEditorButton.hidden = true;
			this.openEditorButton.disabled = true;
			this.saveAsButton.disabled = true;
			this.revealButton.disabled = true;
			this.copyPathButton.disabled = true;
		}

		if (data?.kind === "markdown") {
			this.toggleModeButton.hidden = false;
			this.toggleModeButton.disabled = false;
			this.toggleModeButton.textContent = tab.mode === "rendered" ? "Source" : "Rendered";
			this.toggleModeButton.setAttribute("aria-pressed", String(tab.mode === "source"));
		} else if (data?.kind === "table") {
			this.toggleModeButton.hidden = false;
			this.toggleModeButton.disabled = false;
			this.toggleModeButton.textContent = tab.mode === "rendered" ? "Raw" : "Table";
			this.toggleModeButton.setAttribute("aria-pressed", String(tab.mode === "source"));
		} else if (data?.kind === "text" && data.sourceOnly && isHtmlFile(data.name)) {
			this.toggleModeButton.hidden = false;
			this.toggleModeButton.disabled = false;
			this.toggleModeButton.textContent = tab.mode === "rendered" ? "Source" : "Rendered";
			this.toggleModeButton.setAttribute("aria-pressed", String(tab.mode === "rendered"));
		} else {
			this.toggleModeButton.hidden = true;
			this.toggleModeButton.disabled = true;
			this.toggleModeButton.setAttribute("aria-pressed", "false");
		}
		this.refreshButton.disabled = tab.status === "loading";
	}

	private toggleMode(): void {
		const tab = this.activeTab();
		if (!tab || tab.closed || tab.status !== "ready" || !tab.data) {
			return;
		}
		const canToggle =
			tab.data.kind === "markdown" ||
			tab.data.kind === "table" ||
			(tab.data.kind === "text" && tab.data.sourceOnly && isHtmlFile(tab.data.name));
		if (!canToggle) return;
		tab.scrollTop = tab.panel.scrollTop;
		tab.mode = tab.mode === "rendered" ? "source" : "rendered";
		this.renderTabBody(tab);
		tab.panel.scrollTop = tab.scrollTop;
		this.renderToolbar(tab);
	}

	private refreshActive(): void {
		const tab = this.activeTab();
		if (!tab || tab.closed) return;
		tab.scrollTop = tab.panel.scrollTop;
		void this.loadTab(tab, true);
	}

	private async loadTab(tab: PreviewTabState, preserveScroll: boolean): Promise<void> {
		if (tab.closed) return;
		const seq = ++this.requestCounter;
		tab.requestSeq = seq;
		const tabGen = ++tab.generation;
		const wasError = tab.status === "error";
		const savedScroll = preserveScroll && !wasError ? tab.scrollTop : 0;
		tab.status = "loading";
		if (!preserveScroll || wasError) {
			tab.panel.replaceChildren(el("p", "Loading document preview…", "preview-loading"));
		}
		if (this.activeTab() === tab) {
			this.clearStatus();
			this.renderToolbar(tab);
		}

		try {
			const reply = await this.api.artifactPreview(tab.sessionId, tab.requestedPath);
			if (tab.closed || tab.requestSeq !== seq || tab.generation !== tabGen) return;
			if (!reply.ok) throw new Error(reply.error);
			tab.data = reply.data;
			tab.error = null;
			tab.status = "ready";
			tab.needsTicketRefresh = false;
			if (tab.sessionId !== this.currentSessionId && isTicketedWebPreview(tab.data)) {
				tab.needsTicketRefresh = true;
				tab.panel.replaceChildren(el("p", "Loading document preview…", "preview-loading"));
			} else {
				this.renderTabBody(tab);
				if (preserveScroll && !wasError) {
					tab.scrollTop = savedScroll;
					tab.panel.scrollTop = savedScroll;
				}
			}
		} catch (error) {
			if (tab.closed || tab.requestSeq !== seq || tab.generation !== tabGen) return;
			this.revokeBlob(tab);
			tab.data = null;
			tab.error = error instanceof Error ? error.message : "Preview unavailable.";
			tab.status = "error";
			tab.panel.replaceChildren(el("p", tab.error, "preview-error"));
		}

		if (!tab.closed && tab.sessionId === this.currentSessionId) {
			const store = this.currentStore();
			if (store && store.tabs.includes(tab)) {
				this.renderTabBar(store.tabs, store.activeKey);
				if (this.activeTab() === tab) this.renderToolbar(tab);
			}
		}
	}

	private renderTabBody(tab: PreviewTabState): void {
		const data = tab.data;
		if (!data) return;
		this.revokeBlob(tab);

		switch (data.kind) {
			case "markdown": {
				if (tab.mode === "source") {
					const pre = el("pre", undefined, "preview-source");
					pre.append(el("code", data.text));
					tab.panel.replaceChildren(pre);
				} else {
					const doc = el("article", undefined, "preview-markdown");
					const actions: MessageActions = {
						copy: (text) => this.api.copyCode(text),
						preview: (sid, p) => this.api.projectPreview(sid, p),
						loadImage: (sid, p) => this.api.artifactImage(sid, p),
						...(this.api.renewArtifactImage ? { renewImage: this.api.renewArtifactImage } : {}),
						openDocument: (sid, p, lbl, ln) => this.open(sid, p, lbl, ln),
						isCurrentSession: (sid) => sid === this.currentSessionId,
						session: tab.sessionId,
					};
					renderSafeMarkdown(doc, data.text, actions);
					tab.panel.replaceChildren(doc);
				}
				return;
			}
			case "text": {
				const nodes: HTMLElement[] = [];
				if (data.sourceOnly && isHtmlFile(data.name) && tab.mode === "rendered") {
					const frame = el("iframe", undefined, "preview-html-frame");
					frame.title = `${data.name} (sandboxed preview)`;
					frame.setAttribute("referrerpolicy", "no-referrer");
					if (data.previewUrl) {
						nodes.push(el("p", "Isolated sandboxed preview with local relative assets.", "preview-source-note"));
						frame.setAttribute("sandbox", "allow-scripts");
						frame.src = data.previewUrl;
					} else {
						nodes.push(el("p", "Isolated sandboxed preview. Scripts and network requests are blocked.", "preview-source-note"));
						frame.setAttribute("sandbox", "");
						frame.srcdoc = buildSandboxedHtmlSrcdoc(data.text);
					}
					nodes.push(frame);
					tab.panel.replaceChildren(...nodes);
					return;
				}
				if (data.sourceOnly) {
					nodes.push(el("p", "Displayed as inert source text. HTML and SVG are never executed.", "preview-source-note"));
				}
				const pre = el("pre", undefined, "preview-source");
				pre.append(el("code", data.text));
				nodes.push(pre);
				tab.panel.replaceChildren(...nodes);
				return;
			}
			case "table": {
				if (tab.mode === "source") {
					const pre = el("pre", undefined, "preview-source");
					pre.append(el("code", data.text));
					tab.panel.replaceChildren(pre);
					return;
				}
				const nodes: HTMLElement[] = [];
				if (data.truncated) {
					nodes.push(el("p", "Showing the first 1,000 rows × 100 columns. Use Save As or Open in app for the full table.", "preview-source-note"));
				}
				const wrap = el("div", undefined, "preview-table-wrap");
				const table = el("table", undefined, "preview-table");
				const [headerRow, ...bodyRows] = data.rows;
				if (headerRow) {
					const thead = table.createTHead();
					const tr = el("tr");
					for (const cell of headerRow) tr.append(el("th", cell));
					thead.append(tr);
				}
				const tbody = table.createTBody();
				for (const row of bodyRows) {
					const tr = el("tr");
					for (const cell of row) tr.append(el("td", cell));
					tbody.append(tr);
				}
				wrap.append(table);
				nodes.push(wrap);
				tab.panel.replaceChildren(...nodes);
				return;
			}
			case "pdf": {
				const frame = el("iframe", undefined, "preview-pdf");
				frame.title = data.name;
				if (data.pdfUrl) {
					frame.src = `${data.pdfUrl}#toolbar=0&navpanes=0&pagemode=none&view=FitH`;
				} else {
					const bytesCopy = new Uint8Array(data.bytes.byteLength);
					bytesCopy.set(data.bytes);
					const url = URL.createObjectURL(new Blob([bytesCopy], { type: "application/pdf" }));
					tab.blobUrl = url;
					frame.src = `${url}#toolbar=0&navpanes=0&pagemode=none&view=FitH`;
				}
				tab.panel.replaceChildren(frame);
				return;
			}
			case "image": {
				const stage = el("div", undefined, "preview-image-stage");
				const btn = el("button", undefined, "markdown-image-trigger");
				btn.type = "button";
				btn.setAttribute("aria-label", `Open image: ${data.name}`);
				const img = el("img", undefined, "preview-image");
				img.alt = data.name;
				const current = () => !tab.closed && tab.sessionId === this.currentSessionId && tab.data === data;
				const load = createImageLoader(async (failedUrl) => {
					if (!current()) throw new Error("Session changed.");
					if (failedUrl && this.api.renewArtifactImage) return this.api.renewArtifactImage(tab.sessionId, failedUrl);
					return data.dataUrl;
				}, data.dataUrl);
				void loadMessageImage(img, load, current).catch(() => {
					if (current()) btn.title = t("Could not load this image. Click to retry.", "图片加载失败，点击重试。");
				});
				btn.append(img);
				btn.addEventListener("click", () => {
					openImageLightbox({
						images: [{ load, label: data.name, displayPath: data.displayPath }],
						returnFocusTo: btn,
					});
				});
				stage.append(btn);
				tab.panel.replaceChildren(stage);
				return;
			}
			case "unsupported": {
				const card = el("div", undefined, "preview-unavailable");
				card.append(
					el("strong", data.name),
					el("p", data.reason),
					el("p", `${formatBytes(data.size)} · ${data.displayPath}`, "preview-unavailable-meta"),
				);
				const row = el("div", undefined, "preview-unavailable-actions");
				row.append(
					this.actionButton("Save As", "card-save-as", () => void this.runAction("save-as")),
					...(data.canOpen ? [this.actionButton("Open in app", "card-open", () => void this.runAction("open"))] : []),
					this.actionButton(data.revealLabel, "card-reveal", () => void this.runAction("reveal")),
				);
				card.append(row);
				tab.panel.replaceChildren(card);
				return;
			}
		}
	}

	private isActionTargetCurrent(
		tab: PreviewTabState,
		sessionId: string,
		viewGen: number,
		tabGen: number,
	): boolean {
		return (
			!tab.closed &&
			this.currentSessionId === sessionId &&
			this.viewGeneration === viewGen &&
			tab.generation === tabGen &&
			this.activeTab() === tab
		);
	}

	private async runOpenInEditor(): Promise<void> {
		if (!this.onOpenInEditor) return;
		const tab = this.activeTab();
		if (!tab || tab.closed || tab.status !== "ready" || !tab.data) return;
		const sessionId = tab.sessionId;
		const viewGen = this.viewGeneration;
		const tabGen = tab.generation;
		const targetPath = tab.data.path;
		const line = tab.requestedLine ?? 1;
		try {
			const detail = await this.onOpenInEditor(targetPath, line);
			if (!this.isActionTargetCurrent(tab, sessionId, viewGen, tabGen)) return;
			if (typeof detail === "string" && detail) this.showStatus(detail);
		} catch (error) {
			if (!this.isActionTargetCurrent(tab, sessionId, viewGen, tabGen)) return;
			this.showStatus(error instanceof Error ? error.message : t("Could not open in editor.", "无法在编辑器中打开。"));
		}
	}

	private async runAction(action: ArtifactAction): Promise<void> {
		const tab = this.activeTab();
		if (!tab || tab.closed || tab.status !== "ready" || !tab.data) return;
		const sessionId = tab.sessionId;
		const viewGen = this.viewGeneration;
		const tabGen = tab.generation;
		const targetPath = tab.data.path;
		try {
			const reply = await this.api.artifactAction(sessionId, targetPath, action);
			if (!this.isActionTargetCurrent(tab, sessionId, viewGen, tabGen)) return;
			if (!reply.ok) throw new Error(reply.error);
			if (reply.data.kind === "saved") {
				this.showStatus(`Saved copy to ${reply.data.path}`);
			} else if (reply.data.kind === "done" && reply.data.detail) {
				this.showStatus(reply.data.detail);
			}
		} catch (error) {
			if (!this.isActionTargetCurrent(tab, sessionId, viewGen, tabGen)) return;
			this.showStatus(error instanceof Error ? error.message : "File action failed.");
		}
	}

	private showStatus(text: string): void {
		this.clearStatus();
		this.statusLine.textContent = text;
		this.statusLine.hidden = false;
		this.statusTimer = setTimeout(() => this.clearStatus(), 4000);
	}

	private clearStatus(): void {
		if (this.statusTimer) {
			clearTimeout(this.statusTimer);
			this.statusTimer = null;
		}
		this.statusLine.textContent = "";
		this.statusLine.hidden = true;
	}

	private revokeBlob(tab: PreviewTabState): void {
		if (tab.blobUrl) {
			URL.revokeObjectURL(tab.blobUrl);
			tab.blobUrl = null;
		}
	}

	private onTabListKeyDown(event: KeyboardEvent): void {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		const store = this.currentStore();
		if (!store || store.tabs.length < 2) return;
		const currentIndex = store.tabs.findIndex((tab) => tab.key === store.activeKey);
		if (currentIndex === -1) return;
		event.preventDefault();
		const delta = event.key === "ArrowRight" ? 1 : -1;
		const nextIndex = (currentIndex + delta + store.tabs.length) % store.tabs.length;
		const nextTab = store.tabs[nextIndex];
		if (!nextTab) return;
		this.activateTab(store, nextTab.key);
		const btn = this.tabList.querySelector<HTMLButtonElement>(`[data-preview-tab="${CSS.escape(nextTab.key)}"]`);
		btn?.focus({ preventScroll: true });
	}
}
