import type { WebPreviewBridge } from "./web-preview-protocol.js";
import { parseLocalPreviewUrl } from "./web-preview-url.js";

const STORAGE_URLS_KEY = "freehand.webPreviewUrls";
const STORAGE_WIDTH_KEY = "freehand.webPreviewWidth";

export interface WebPreviewPanelOptions {
	readonly host: HTMLElement;
	readonly api: WebPreviewBridge;
	readonly onOpenTerminal: () => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text?: string,
	className?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

function loadSavedUrls(): Record<string, string> {
	try {
		const raw = localStorage.getItem(STORAGE_URLS_KEY);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return {};
		const result: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "string") result[key] = value;
		}
		return result;
	} catch {
		return {};
	}
}

function saveUrls(urls: Record<string, string>): void {
	try {
		localStorage.setItem(STORAGE_URLS_KEY, JSON.stringify(urls));
	} catch {
		// Ignore localStorage write errors.
	}
}

function loadNarrowPreference(): boolean {
	try {
		return localStorage.getItem(STORAGE_WIDTH_KEY) === "narrow";
	} catch {
		return false;
	}
}

function saveNarrowPreference(narrow: boolean): void {
	try {
		localStorage.setItem(STORAGE_WIDTH_KEY, narrow ? "narrow" : "wide");
	} catch {
		// Ignore localStorage write errors.
	}
}

export class WebPreviewPanel {
	private readonly api: WebPreviewBridge;
	private readonly onOpenTerminal: () => void;
	private readonly addressInput: HTMLInputElement;
	private readonly reloadButton: HTMLButtonElement;
	private readonly wideButton: HTMLButtonElement;
	private readonly narrowButton: HTMLButtonElement;
	private readonly openExternalButton: HTMLButtonElement;
	private readonly statusLine: HTMLParagraphElement;
	private readonly stage: HTMLDivElement;

	private savedUrls: Record<string, string> = loadSavedUrls();
	private sessionId: string | null = null;
	private blockedPorts: number[] = [];
	private narrow: boolean = loadNarrowPreference();
	private currentUrl: string | null = null;
	private frame: HTMLIFrameElement | null = null;

	public constructor(options: WebPreviewPanelOptions) {
		this.api = options.api;
		this.onOpenTerminal = options.onOpenTerminal;

		const root = el("div", undefined, "web-preview");
		const form = el("form", undefined, "web-preview-bar");

		this.reloadButton = el("button", "Reload", "quiet");
		this.reloadButton.type = "button";
		this.reloadButton.dataset.webPreviewAction = "reload";
		this.reloadButton.disabled = true;
		this.reloadButton.addEventListener("click", () => this.reload());

		this.addressInput = el("input", undefined, "web-preview-address");
		this.addressInput.id = "web-preview-url";
		this.addressInput.type = "text";
		this.addressInput.spellcheck = false;
		this.addressInput.autocomplete = "off";
		this.addressInput.placeholder = "http://127.0.0.1:3000";
		this.addressInput.setAttribute("aria-label", "Local development server URL");

		const loadButton = el("button", "Open", "primary");
		loadButton.type = "submit";
		loadButton.dataset.webPreviewAction = "load";

		const widthGroup = el("div", undefined, "web-preview-widths");
		widthGroup.setAttribute("role", "group");
		widthGroup.setAttribute("aria-label", "Preview width");
		this.wideButton = el("button", "Desktop", "quiet");
		this.wideButton.type = "button";
		this.wideButton.dataset.webPreviewWidth = "wide";
		this.wideButton.addEventListener("click", () => this.setNarrow(false));
		this.narrowButton = el("button", "Mobile", "quiet");
		this.narrowButton.type = "button";
		this.narrowButton.dataset.webPreviewWidth = "narrow";
		this.narrowButton.addEventListener("click", () => this.setNarrow(true));
		widthGroup.append(this.wideButton, this.narrowButton);

		this.openExternalButton = el("button", "Open in browser", "outline");
		this.openExternalButton.type = "button";
		this.openExternalButton.dataset.webPreviewAction = "open-external";
		this.openExternalButton.addEventListener("click", () => void this.openInBrowser());

		form.append(this.reloadButton, this.addressInput, loadButton, widthGroup, this.openExternalButton);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			this.connect();
		});

		this.statusLine = el("p", "", "web-preview-status");
		this.statusLine.id = "web-preview-status";
		this.statusLine.setAttribute("role", "status");

		this.stage = el("div", undefined, "web-preview-stage");
		root.append(form, this.statusLine, this.stage);
		options.host.replaceChildren(root);

		this.applyWidth();
		this.renderEmpty();
		void this.loadConfig();
	}

	public setSession(sessionId: string | null): void {
		if (sessionId === this.sessionId) return;
		this.sessionId = sessionId;
		this.currentUrl = null;
		this.frame = null;
		this.reloadButton.disabled = true;
		const remembered = sessionId ? (this.savedUrls[sessionId] ?? "") : "";
		this.addressInput.value = remembered;
		this.statusLine.textContent = "";
		this.statusLine.classList.remove("error");
		this.renderEmpty();
	}

	public dispose(): void {
		this.frame = null;
		this.currentUrl = null;
		this.stage.replaceChildren();
	}

	private async loadConfig(): Promise<void> {
		try {
			const reply = await this.api.webPreviewConfig();
			if (reply.ok) {
				const ownPort = location.port ? Number(location.port) : 0;
				const ports = new Set<number>(reply.data.blockedPorts);
				if (Number.isInteger(ownPort) && ownPort >= 1 && ownPort <= 65535) ports.add(ownPort);
				this.blockedPorts = [...ports];
			}
		} catch {
			// Default blockedPorts stays empty unless ownPort is set.
		}
	}

	private setNarrow(narrow: boolean): void {
		this.narrow = narrow;
		saveNarrowPreference(narrow);
		this.applyWidth();
	}

	private applyWidth(): void {
		this.stage.classList.toggle("narrow", this.narrow);
		this.wideButton.setAttribute("aria-pressed", String(!this.narrow));
		this.narrowButton.setAttribute("aria-pressed", String(this.narrow));
	}

	private renderEmpty(): void {
		const box = el("div", undefined, "web-preview-empty");
		box.append(
			el("h3", "Preview a local web server"),
			el(
				"p",
				"Start your dev server in the Terminal tab or your own shell, then enter its loopback URL above. FreeHandTS never starts a server automatically and only connects to local loopback addresses (127.0.0.1 or localhost; use localhost or Open in browser for [::1]).",
			),
		);
		const row = el("div", undefined, "web-preview-empty-actions");
		const openTerminal = el("button", "Open terminal", "outline");
		openTerminal.type = "button";
		openTerminal.addEventListener("click", () => this.onOpenTerminal());
		const connectBtn = el("button", "Open", "primary");
		connectBtn.type = "button";
		connectBtn.addEventListener("click", () => this.connect());
		row.append(openTerminal, connectBtn);
		box.append(row);
		this.stage.replaceChildren(box);
	}

	private validateInput(allowIpv6Literal = false): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string } {
		const raw = this.addressInput.value.trim();
		if (!raw) {
			return { ok: false, error: "Enter a local server address such as http://127.0.0.1:3000." };
		}
		const ownPort = location.port ? Number(location.port) : 0;
		const blocked = Number.isInteger(ownPort) && ownPort > 0
			? [...new Set([...this.blockedPorts, ownPort])]
			: this.blockedPorts;
		const parsed = parseLocalPreviewUrl(raw, { blockedPorts: blocked, allowIpv6Literal });
		if (!parsed.ok) return { ok: false, error: parsed.error };
		return { ok: true, url: parsed.url };
	}

	private setStatus(text: string, isError = false): void {
		this.statusLine.textContent = text;
		this.statusLine.classList.toggle("error", isError);
	}

	private createSandboxFrame(url: string): HTMLIFrameElement {
		const frame = el("iframe", undefined, "web-preview-frame");
		frame.title = "Local development server";
		frame.setAttribute("sandbox", "allow-scripts allow-forms allow-same-origin allow-modals");
		frame.setAttribute("credentialless", "");
		frame.referrerPolicy = "no-referrer";
		frame.src = url;
		return frame;
	}

	private connect(): void {
		const validated = this.validateInput();
		if (!validated.ok) {
			this.setStatus(validated.error, true);
			return;
		}
		this.addressInput.value = validated.url;
		this.currentUrl = validated.url;
		if (this.sessionId) {
			this.savedUrls[this.sessionId] = validated.url;
			saveUrls(this.savedUrls);
		}
		const frame = this.createSandboxFrame(validated.url);
		this.frame = frame;
		this.reloadButton.disabled = false;
		const viewport = el("div", undefined, "web-preview-viewport");
		viewport.append(frame);
		this.stage.replaceChildren(viewport);
		this.setStatus(
			`Connected to ${validated.url} (isolated loopback frame). If blank, the server may refuse framing — use Open in browser.`,
			false,
		);
	}

	private reload(): void {
		if (!this.currentUrl) {
			this.connect();
			return;
		}
		const frame = this.createSandboxFrame(this.currentUrl);
		this.frame = frame;
		const viewport = el("div", undefined, "web-preview-viewport");
		viewport.append(frame);
		this.stage.replaceChildren(viewport);
	}

	private async openInBrowser(): Promise<void> {
		const validated = this.validateInput(true);
		if (!validated.ok) {
			this.setStatus(validated.error, true);
			return;
		}
		try {
			const reply = await this.api.webPreviewOpenExternal(validated.url);
			if (!reply.ok) throw new Error(reply.error);
			this.setStatus(`Opened ${validated.url} in your default browser.`, false);
		} catch (error) {
			this.setStatus(error instanceof Error ? error.message : "Could not open in browser.", true);
		}
	}
}
