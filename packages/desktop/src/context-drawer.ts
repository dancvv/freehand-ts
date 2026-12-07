import type { DesktopBridge, Meter, ModelContextItem, ModelContextKind, ModelContextSnapshot } from "./protocol.js";

const KIND_ORDER: readonly ModelContextKind[] = ["user", "assistant", "reasoning", "call", "result", "note"];

const KIND_LABELS: Readonly<Record<ModelContextKind, string>> = {
	user: "You",
	assistant: "The model",
	reasoning: "Thinking",
	call: "Commands",
	result: "Output",
	note: "Notes",
};

const COALESCE_STRIP_THRESHOLD = 160;
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });

export function formatMeterCost(meter: {
	readonly costKnown?: boolean | null;
	readonly costUsd?: number | null;
}): string {
	const known = meter.costKnown === true && typeof meter.costUsd === "number" && Number.isFinite(meter.costUsd) && meter.costUsd >= 0;
	return known ? currency.format(meter.costUsd) : "Cost unknown";
}

export function formatContextTokens(count: number): string {
	if (!Number.isFinite(count) || count <= 0) return "0";
	if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`;
	if (count >= 1000) return `${(count / 1000).toFixed(count >= 1e5 ? 0 : 1)}K`;
	return String(Math.round(count));
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

export interface ContextDrawerOptions {
	readonly api: DesktopBridge;
	readonly menuWrap: HTMLElement;
	readonly menuButton: HTMLButtonElement;
	readonly menu: HTMLElement;
	readonly menuSummary: HTMLElement;
	readonly menuFindConversation?: HTMLButtonElement;
	readonly menuOpenContext: HTMLButtonElement;
	readonly menuCopyResume: HTMLButtonElement;
	readonly inspectButton: HTMLButtonElement;
	readonly drawer: HTMLElement;
	readonly body: HTMLElement;
	readonly copyPathButton: HTMLButtonElement;
	readonly refreshButton: HTMLButtonElement;
	readonly closeButton: HTMLButtonElement;
	readonly onOpenChange: (open: boolean) => void;
	readonly onCopyResume: () => void;
	readonly onFindConversation?: () => void;
	readonly onMenuOpen?: () => void;
}

export class ContextDrawer {
	private sessionId: string | null = null;
	private requestSeq = 0;
	private copySeq = 0;
	private copyTimer: ReturnType<typeof setTimeout> | null = null;
	private currentPath: string | null = null;
	private returnFocusTo: HTMLElement | null = null;
	private busy = false;

	public constructor(private readonly ui: ContextDrawerOptions) {

		ui.menuButton.addEventListener("click", () => {
			if (this.isMenuOpen()) this.closeMenu(false);
			else this.openMenu("first");
		});
		ui.menuButton.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				if (this.isMenuOpen()) this.closeMenu(false);
				else this.openMenu("first");
			} else if (event.key === "ArrowDown") {
				event.preventDefault();
				this.openMenu("first");
			} else if (event.key === "ArrowUp") {
				event.preventDefault();
				this.openMenu("last");
			}
		});
		ui.menu.addEventListener("keydown", (event) => this.onMenuKeydown(event));
		ui.menuFindConversation?.addEventListener("click", () => {
			this.closeMenu(false);
			ui.onFindConversation?.();
		});
		ui.menuOpenContext.addEventListener("click", () => {
			this.closeMenu(false);
			void this.open(ui.menuButton);
		});
		ui.menuCopyResume.addEventListener("click", () => {
			this.closeMenu(true);
			ui.onCopyResume();
		});
		ui.inspectButton.addEventListener("click", () => {
			this.closeMenu(false);
			void this.open(ui.inspectButton);
		});
		ui.closeButton.addEventListener("click", () => this.close(true));
		ui.refreshButton.addEventListener("click", () => {
			if (this.sessionId && this.isOpen()) void this.load(this.sessionId);
		});
		ui.copyPathButton.addEventListener("click", () => void this.copyPath());

		document.addEventListener("pointerdown", (event) => {
			if (!this.isMenuOpen()) return;
			if (event.target instanceof Node && ui.menuWrap.contains(event.target)) return;
			this.closeMenu(false);
		});
		document.addEventListener("focusin", (event) => {
			if (!this.isMenuOpen()) return;
			if (event.target instanceof Node && ui.menuWrap.contains(event.target)) return;
			this.closeMenu(false);
		});
	}

	public isOpen(): boolean {
		return !this.ui.drawer.hidden;
	}

	public isMenuOpen(): boolean {
		return !this.ui.menu.hidden;
	}

	public handleEscape(): boolean {
		if (this.isMenuOpen()) {
			this.closeMenu(true);
			return true;
		}
		if (this.isOpen()) {
			this.close(true);
			return true;
		}
		return false;
	}

	public setSession(sessionId: string | null, meter: Meter | null): void {
		const changed = sessionId !== this.sessionId;
		this.sessionId = sessionId;
		this.ui.menuWrap.hidden = sessionId === null;
		this.updateMenuSummary(meter);
		if (changed) {
			this.requestSeq++;
			this.closeMenu(false);
			this.close(false);
			this.clearCopyTimer();
			this.currentPath = null;
			this.ui.copyPathButton.hidden = true;
			this.ui.body.replaceChildren();
		}
	}

	public updateMeter(meter: Meter): void {
		if (meter.sessionId !== this.sessionId) return;
		this.updateMenuSummary(meter);
	}

	public setBusy(busy: boolean): void {
		this.busy = busy;
		this.ui.menuButton.disabled = busy || this.sessionId === null;
		this.ui.inspectButton.disabled = busy || this.sessionId === null;
		if (this.ui.menuFindConversation) this.ui.menuFindConversation.disabled = busy || this.sessionId === null;
		this.ui.menuCopyResume.disabled = busy || this.sessionId === null;
		this.ui.menuOpenContext.disabled = busy || this.sessionId === null;
		if (busy && this.isMenuOpen()) this.closeMenu(false);
	}

	public refreshIfOpen(): void {
		if (this.isOpen() && this.sessionId) {
			void this.load(this.sessionId);
		}
	}

	public async open(trigger?: HTMLElement): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId || this.busy) return;
		if (!this.isOpen()) {
			this.returnFocusTo = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : this.ui.menuButton);
		}
		this.ui.drawer.hidden = false;
		this.ui.onOpenChange(true);
		this.ui.closeButton.focus({ preventScroll: true });
		await this.load(sessionId);
	}

	public close(restoreFocus: boolean): void {
		const wasOpen = this.isOpen();
		const hadFocus = this.ui.drawer.contains(document.activeElement);
		this.requestSeq++;
		this.clearCopyTimer();
		this.ui.copyPathButton.textContent = "Copy the file's path";
		if (!wasOpen) return;
		this.ui.drawer.hidden = true;
		this.ui.onOpenChange(false);
		const target = this.returnFocusTo;
		this.returnFocusTo = null;
		if (restoreFocus && (hadFocus || target)) {
			const fallback = this.ui.menuButton.hidden ? null : this.ui.menuButton;
			const focusTarget = target && isFocusable(target) ? target : fallback && isFocusable(fallback) ? fallback : null;
			focusTarget?.focus({ preventScroll: true });
		}
	}

	public dispose(): void {
		this.requestSeq++;
		this.clearCopyTimer();
	}

	private async load(sessionId: string): Promise<void> {
		const request = ++this.requestSeq;
		this.currentPath = null;
		this.ui.copyPathButton.hidden = true;
		this.ui.copyPathButton.textContent = "Copy the file's path";
		this.ui.refreshButton.disabled = true;
		this.ui.body.replaceChildren(el("p", "Loading the model's context…", "ctx-status"));
		try {
			const reply = await this.ui.api.modelContext(sessionId);
			if (request !== this.requestSeq || sessionId !== this.sessionId || !this.isOpen()) return;
			if (!reply.ok) {
				this.renderFailure("Model context unavailable", reply.error);
				return;
			}
			this.renderSnapshot(reply.data);
		} catch (error) {
			if (request !== this.requestSeq || sessionId !== this.sessionId || !this.isOpen()) return;
			const message = error instanceof Error ? error.message : String(error);
			this.renderFailure("Model context unavailable", message);
		} finally {
			if (request === this.requestSeq) {
				this.ui.refreshButton.disabled = false;
			}
		}
	}

	private renderSnapshot(data: ModelContextSnapshot): void {
		this.currentPath = data.path;
		this.ui.copyPathButton.hidden = !data.path;
		this.ui.copyPathButton.disabled = false;
		this.ui.copyPathButton.textContent = "Copy the file's path";

		switch (data.state) {
			case "ready":
				this.renderReady(data);
				return;
			case "empty": {
				const windowCopy = data.window ? ` of ${formatContextTokens(data.window)}` : "";
				const lede = el(
					"p",
					`0 items${windowCopy}. This is the transcript the model reads on every step and edits itself. Nothing here changes it.`,
					"ctx-lede",
				);
				const note = el("div", undefined, "ctx-state");
				note.setAttribute("role", "status");
				note.append(el("p", data.message));
				this.ui.body.replaceChildren(lede, note);
				return;
			}
			case "invalid":
				this.renderFailure("Transcript could not be parsed", data.message, true);
				return;
			case "unreadable":
				this.renderFailure("Transcript could not be read", data.message, true);
				return;
		}
	}

	private renderReady(data: Extract<ModelContextSnapshot, { state: "ready" }>): void {
		const used = data.tokens || data.estimatedTokens;
		const ledeText = `${plural(data.items.length, "item")}, about ${formatContextTokens(used)} tokens`
			+ (data.window ? ` of ${formatContextTokens(data.window)}. ` : ". ")
			+ "This is the transcript the model reads on every step and edits itself: when something is no longer needed, "
			+ "it cuts it out. Nothing here changes it.";
		const lede = el("p", ledeText, "ctx-lede");

		const strip = el("div", undefined, "ctx-strip");
		strip.setAttribute("role", "img");
		const sums: Record<ModelContextKind, number> = {
			user: 0,
			assistant: 0,
			reasoning: 0,
			call: 0,
			result: 0,
			note: 0,
		};
		const coalesce = data.items.length > COALESCE_STRIP_THRESHOLD;
		let lastSeg: HTMLElement | null = null;
		let lastSegWeight = 0;

		for (const item of data.items) {
			sums[item.kind] += item.tokens;
			const weight = Math.max(item.tokens, 1);
			if (coalesce && lastSeg && lastSeg.dataset.kind === item.kind) {
				lastSegWeight += weight;
				lastSeg.style.flexGrow = String(lastSegWeight);
				continue;
			}
			const seg = el("i", undefined, "ctx-seg");
			seg.dataset.kind = item.kind;
			seg.style.flexGrow = String(weight);
			seg.title = `${KIND_LABELS[item.kind]} · ${formatContextTokens(item.tokens)}`;
			strip.append(seg);
			lastSeg = seg;
			lastSegWeight = weight;
		}

		const legend = el("div", undefined, "ctx-legend");
		const legendParts: string[] = [];
		for (const kind of KIND_ORDER) {
			const total = sums[kind];
			if (!total) continue;
			const label = KIND_LABELS[kind];
			const entry = el("span", undefined, "ctx-legend-item");
			entry.dataset.kind = kind;
			const dot = el("i", undefined, "ctx-dot");
			dot.setAttribute("aria-hidden", "true");
			entry.append(dot, `${label} ${formatContextTokens(total)}`);
			legend.append(entry);
			legendParts.push(`${label} ${formatContextTokens(total)}`);
		}
		strip.setAttribute("aria-label", `Context breakdown: ${legendParts.join(", ") || "0 tokens"}`);

		const table = el("table", undefined, "ctx-items");
		table.setAttribute("aria-label", "Native context items");
		const thead = el("thead", undefined, "sr-only");
		const headRow = el("tr");
		headRow.append(el("th", "Role"), el("th", "Tokens"), el("th", "Preview"));
		thead.append(headRow);
		const tbody = el("tbody");
		for (const item of data.items) {
			tbody.append(this.renderRow(item));
		}
		table.append(thead, tbody);

		const nodes: HTMLElement[] = [lede];
		if (data.transcriptEdits > 0) {
			nodes.push(el("p", `Transcript edited ${plural(data.transcriptEdits, "time")} in this session.`, "ctx-meta"));
		}
		nodes.push(strip, legend, table);
		this.ui.body.replaceChildren(...nodes);
	}

	private renderRow(item: ModelContextItem): HTMLTableRowElement {
		const row = el("tr");
		row.dataset.kind = item.kind;
		row.dataset.role = item.role;
		row.dataset.index = String(item.index);

		const kindCell = el("td", KIND_LABELS[item.kind], "ctx-kind");
		kindCell.dataset.kind = item.kind;
		kindCell.title = `Native role: ${item.role}`;

		const sizeCell = el("td", formatContextTokens(item.tokens), "ctx-size");
		sizeCell.title = `About ${item.tokens.toLocaleString()} tokens (${item.chars.toLocaleString()} chars)`;

		const imageBadge = item.images > 0 ? `[${plural(item.images, "image")}]` : "";
		const previewText = item.preview && imageBadge
			? `${item.preview}  ${imageBadge}`
			: item.preview || imageBadge;
		const prevCell = el("td", previewText || "—", "ctx-prev");
		if (previewText) prevCell.title = previewText;

		row.append(kindCell, sizeCell, prevCell);
		return row;
	}

	private renderFailure(title: string, message: string, readOnlyNote = false): void {
		const alert = el("div", undefined, "ctx-alert");
		alert.setAttribute("role", "alert");
		alert.append(el("h3", title), el("p", message));
		if (readOnlyNote) {
			alert.append(el("p", "Read-only view: nothing in the session was modified.", "ctx-alert-note"));
		}
		const retry = el("button", "Try again", "outline");
		retry.type = "button";
		retry.addEventListener("click", () => {
			if (this.sessionId && this.isOpen()) void this.load(this.sessionId);
		});
		alert.append(retry);
		this.ui.body.replaceChildren(alert);
	}

	private async copyPath(): Promise<void> {
		const path = this.currentPath;
		if (!path) return;
		const copyId = ++this.copySeq;
		try {
			const reply = await this.ui.api.copyCode(path);
			if (!reply.ok || copyId !== this.copySeq || this.currentPath !== path) return;
			this.ui.copyPathButton.textContent = "Path copied";
			this.clearCopyTimer();
			this.copyTimer = setTimeout(() => {
				this.copyTimer = null;
				if (this.currentPath === path) {
					this.ui.copyPathButton.textContent = "Copy the file's path";
				}
			}, 1500);
		} catch {
			// Ignore transient clipboard failures without disturbing the context view.
		}
	}

	private clearCopyTimer(): void {
		if (this.copyTimer !== null) {
			clearTimeout(this.copyTimer);
			this.copyTimer = null;
		}
	}

	private enabledMenuItems(): HTMLButtonElement[] {
		return [...this.ui.menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')].filter(
			(item) => !item.disabled && !item.hidden,
		);
	}

	private openMenu(focusTarget: "first" | "last"): void {
		if (this.busy || !this.sessionId) return;
		this.ui.onMenuOpen?.();
		this.ui.menu.hidden = false;
		this.ui.menuButton.setAttribute("aria-expanded", "true");
		const enabled = this.enabledMenuItems();
		const target = focusTarget === "last" ? enabled.at(-1) : enabled[0];
		target?.focus({ preventScroll: true });
	}

	public closeMenu(restoreFocus: boolean): void {
		if (!this.isMenuOpen()) return;
		this.ui.menu.hidden = true;
		this.ui.menuButton.setAttribute("aria-expanded", "false");
		if (restoreFocus && isFocusable(this.ui.menuButton)) {
			this.ui.menuButton.focus({ preventScroll: true });
		}
	}

	private onMenuKeydown(event: KeyboardEvent): void {
		const enabled = this.enabledMenuItems();
		if (!enabled.length) return;
		const active = document.activeElement;
		const current = active instanceof HTMLButtonElement ? enabled.indexOf(active) : -1;
		if (event.key === "ArrowDown") {
			event.preventDefault();
			enabled[(current + 1) % enabled.length]?.focus({ preventScroll: true });
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			enabled[(current - 1 + enabled.length) % enabled.length]?.focus({ preventScroll: true });
		} else if (event.key === "Home") {
			event.preventDefault();
			enabled[0]?.focus({ preventScroll: true });
		} else if (event.key === "End") {
			event.preventDefault();
			enabled.at(-1)?.focus({ preventScroll: true });
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopImmediatePropagation();
			this.closeMenu(true);
		} else if (event.key === "Tab") {
			this.closeMenu(false);
		}
	}

	private updateMenuSummary(meter: Meter | null): void {
		if (!meter) {
			this.ui.menuSummary.textContent = "";
			this.ui.menuSummary.hidden = true;
			return;
		}
		const hasWindow = meter.contextWindow !== null && meter.contextWindow > 0;
		const used = hasWindow
			? `${formatContextTokens(meter.lastContextTokens)} of ${formatContextTokens(meter.contextWindow ?? 0)} tokens in context`
			: `${formatContextTokens(meter.lastContextTokens)} tokens in context`;
		const cost = formatMeterCost(meter);
		this.ui.menuSummary.textContent = `${used} · ${cost}`;
		this.ui.menuSummary.hidden = false;
	}
}

function isFocusable(element: HTMLElement): boolean {
	if (!element.isConnected || element.hidden) return false;
	if (element instanceof HTMLButtonElement && element.disabled) return false;
	return element.getClientRects().length > 0;
}
