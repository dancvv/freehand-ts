export interface TextMatchSpan {
	readonly start: number;
	readonly end: number;
}

const IGNORED_TAGS = new Set(["BUTTON", "SCRIPT", "STYLE", "TEMPLATE", "DIALOG", "NOSCRIPT"]);
const HIGHLIGHT_ALL = "conversation-find";
const HIGHLIGHT_ACTIVE = "conversation-find-active";

/**
 * Literal, case-insensitive substring matcher that never interprets regex metacharacters
 * and safely maps UTF-16 offsets even if Unicode case folding changes string length.
 */
export function findLiteralMatches(haystack: string, needle: string): TextMatchSpan[] {
	if (!haystack || !needle) return [];
	const query = needle.toLowerCase();
	if (!query) return [];
	const lowered = haystack.toLowerCase();
	if (lowered.length === haystack.length) {
		const spans: TextMatchSpan[] = [];
		let index = lowered.indexOf(query);
		while (index !== -1) {
			spans.push({ start: index, end: index + query.length });
			index = lowered.indexOf(query, index + query.length);
		}
		return spans;
	}
	// Fallback mapping when case folding expands/contracts UTF-16 code units (e.g. U+0130).
	const origStartForLowered: number[] = [];
	const origEndForLowered: number[] = [];
	let folded = "";
	for (let i = 0; i < haystack.length; ) {
		const codePoint = haystack.codePointAt(i)!;
		const charLen = codePoint > 0xffff ? 2 : 1;
		const piece = haystack.slice(i, i + charLen).toLowerCase();
		for (let k = 0; k < piece.length; k += 1) {
			origStartForLowered.push(i);
			origEndForLowered.push(i + charLen);
		}
		folded += piece;
		i += charLen;
	}
	const spans: TextMatchSpan[] = [];
	let index = folded.indexOf(query);
	while (index !== -1) {
		const start = origStartForLowered[index];
		const end = origEndForLowered[index + query.length - 1];
		if (start !== undefined && end !== undefined && end > start) {
			spans.push({ start, end });
		}
		index = folded.indexOf(query, index + query.length);
	}
	return spans;
}

export function stepMatchIndex(current: number, count: number, delta: 1 | -1): number {
	if (count <= 0) return -1;
	if (current < 0 || current >= count) return delta > 0 ? 0 : count - 1;
	return (current + delta + count) % count;
}

export function formatFindCount(query: string, activeIndex: number, count: number): string {
	if (!query) return "";
	if (count <= 0 || activeIndex < 0) return "No matches";
	return `${activeIndex + 1} of ${count}`;
}

export function isSearchableTranscriptElement(element: Element | null, boundary: Element): boolean {
	for (let node: Element | null = element; node && node !== boundary; node = node.parentElement) {
		if (IGNORED_TAGS.has(node.tagName)) return false;
		if (node instanceof HTMLElement && node.hidden) return false;
		if (node.getAttribute("aria-hidden") === "true") return false;
		if (node.getAttribute("data-find-ignore") === "true") return false;
		if (
			node.classList.contains("message-actions") ||
			node.classList.contains("history-actions") ||
			node.classList.contains("history-actions-bar") ||
			node.classList.contains("tool-output-meta") ||
			node.classList.contains("code-toolbar") ||
			node.classList.contains("markdown-code-bar") ||
			node.classList.contains("selection-quote-bar")
		) {
			return false;
		}
	}
	return true;
}

export interface ConversationFindOptions {
	readonly workbench: HTMLElement;
	readonly scrollContainer: HTMLElement;
	readonly timeline: HTMLElement;
	readonly fallbackFocus: HTMLElement;
	readonly mac: boolean;
	readonly hasActiveSession: () => boolean;
	readonly ensureConversationView: () => void;
}

export interface ConversationFindShortcutContext {
	readonly hasSession: boolean;
	readonly inTerminal: boolean;
	readonly changing: boolean;
	readonly composing: boolean;
}

interface HighlightRegistryLike {
	set(name: string, highlight: unknown): void;
	delete(name: string): void;
}

function getHighlightRegistry(): { readonly registry: HighlightRegistryLike; readonly HighlightCtor: new (...ranges: Range[]) => unknown } | null {
	const cssObj = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS;
	const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
	if (!cssObj?.highlights || typeof HighlightCtor !== "function") return null;
	return { registry: cssObj.highlights, HighlightCtor };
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

export class ConversationFind {
	private readonly bar: HTMLElement;
	private readonly input: HTMLInputElement;
	private readonly countEl: HTMLElement;
	private readonly prevBtn: HTMLButtonElement;
	private readonly nextBtn: HTMLButtonElement;
	private readonly closeBtn: HTMLButtonElement;

	private sessionId: string | null = null;
	private readonly savedQueryBySession = new Map<string, string>();
	private matches: Range[] = [];
	private activeIndex = -1;
	private activeBlock: HTMLElement | null = null;
	private returnFocusTo: HTMLElement | null = null;
	private inputComposing = false;
	private pendingRaf: number | null = null;

	public constructor(private readonly opts: ConversationFindOptions) {
		const mod = opts.mac ? "⌘" : "Ctrl+";

		this.bar = el("div", undefined, "conversation-find-bar");
		this.bar.id = "conversation-find-bar";
		this.bar.setAttribute("role", "search");
		this.bar.setAttribute("aria-label", "Find in conversation");
		this.bar.dataset.matchCount = "0";
		this.bar.dataset.activeIndex = "-1";
		this.bar.hidden = true;

		const scope = el("span", "In chat", "conversation-find-scope");
		scope.setAttribute("aria-hidden", "true");

		this.input = el("input", undefined, "conversation-find-input");
		this.input.id = "conversation-find-input";
		this.input.type = "search";
		this.input.placeholder = "Find in this conversation";
		this.input.setAttribute("aria-label", "Find in this conversation");
		this.input.autocomplete = "off";
		this.input.spellcheck = false;

		this.countEl = el("span", "", "conversation-find-count");
		this.countEl.id = "conversation-find-count";
		this.countEl.setAttribute("role", "status");
		this.countEl.setAttribute("aria-live", "polite");

		this.prevBtn = el("button", "↑", "quiet icon-button conversation-find-btn");
		this.prevBtn.id = "conversation-find-prev";
		this.prevBtn.type = "button";
		this.prevBtn.setAttribute("aria-label", "Previous match");
		this.prevBtn.title = `Previous match (Shift+Enter / ${mod}Shift+G)`;

		this.nextBtn = el("button", "↓", "quiet icon-button conversation-find-btn");
		this.nextBtn.id = "conversation-find-next";
		this.nextBtn.type = "button";
		this.nextBtn.setAttribute("aria-label", "Next match");
		this.nextBtn.title = `Next match (Enter / ${mod}G)`;

		this.closeBtn = el("button", "×", "quiet icon-button conversation-find-btn");
		this.closeBtn.id = "conversation-find-close";
		this.closeBtn.type = "button";
		this.closeBtn.setAttribute("aria-label", "Close find in conversation");
		this.closeBtn.title = "Close (Esc)";

		this.bar.append(scope, this.input, this.countEl, this.prevBtn, this.nextBtn, this.closeBtn);
		opts.workbench.append(this.bar);

		this.input.addEventListener("compositionstart", () => {
			this.inputComposing = true;
		});
		this.input.addEventListener("compositionend", () => {
			this.inputComposing = false;
			this.onQueryChanged();
		});
		this.input.addEventListener("input", () => {
			if (this.inputComposing) return;
			this.onQueryChanged();
		});
		this.input.addEventListener("keydown", (event) => this.onInputKeydown(event));
		this.prevBtn.addEventListener("click", () => this.step(-1));
		this.nextBtn.addEventListener("click", () => this.step(1));
		this.closeBtn.addEventListener("click", () => this.close(true));
	}

	public isOpen(): boolean {
		return !this.bar.hidden;
	}

	public handleEscape(): boolean {
		if (!this.isOpen() || this.inputComposing) return false;
		this.close(true);
		return true;
	}

	public open(returnFocusTarget?: HTMLElement | null): void {
		if (!this.opts.hasActiveSession()) return;
		this.opts.ensureConversationView();
		if (!this.isOpen()) {
			if (returnFocusTarget !== undefined) {
				this.returnFocusTo = returnFocusTarget;
			} else {
				const active = document.activeElement;
				this.returnFocusTo = active instanceof HTMLElement && !this.bar.contains(active) ? active : null;
			}
		}
		if (this.sessionId) {
			const remembered = this.savedQueryBySession.get(this.sessionId);
			if (remembered !== undefined && this.input.value !== remembered) {
				this.input.value = remembered;
			}
		}
		this.bar.hidden = false;
		this.input.focus();
		this.input.select();
		this.runSearch({ resetActive: false, reveal: true });
	}

	public close(restoreFocus = true): void {
		this.cancelScheduledRefresh();
		const wasOpen = this.isOpen();
		if (this.sessionId && wasOpen) {
			if (this.input.value) this.savedQueryBySession.set(this.sessionId, this.input.value);
			else this.savedQueryBySession.delete(this.sessionId);
		}
		this.bar.hidden = true;
		this.clearMatches();
		if (!restoreFocus || !wasOpen) {
			this.returnFocusTo = null;
			return;
		}
		const target = this.returnFocusTo;
		this.returnFocusTo = null;
		if (target && target.isConnected && !target.hasAttribute("disabled") && target.offsetParent !== null) {
			target.focus();
		} else if (this.opts.fallbackFocus.isConnected) {
			this.opts.fallbackFocus.focus();
		}
	}

	public setSession(nextSessionId: string | null): void {
		if (nextSessionId === this.sessionId) {
			if (this.isOpen()) this.notifyTimelineChanged({ streamed: true });
			return;
		}
		this.cancelScheduledRefresh();
		if (this.sessionId && this.isOpen()) {
			if (this.input.value) this.savedQueryBySession.set(this.sessionId, this.input.value);
			else this.savedQueryBySession.delete(this.sessionId);
		}
		this.sessionId = nextSessionId;
		this.bar.hidden = true;
		this.returnFocusTo = null;
		this.inputComposing = false;
		this.input.value = nextSessionId ? (this.savedQueryBySession.get(nextSessionId) ?? "") : "";
		this.clearMatches();
	}

	public notifyTimelineChanged(options: { readonly streamed: boolean }): void {
		if (!this.isOpen() || !this.input.value) return;
		if (this.pendingRaf !== null) return;
		const schedule = typeof requestAnimationFrame === "function"
			? requestAnimationFrame
			: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
		this.pendingRaf = schedule(() => {
			this.pendingRaf = null;
			if (!this.isOpen()) return;
			this.runSearch({ resetActive: false, reveal: !options.streamed });
		});
	}

	public step(delta: 1 | -1): void {
		if (!this.isOpen()) return;
		if (!this.input.value) {
			this.clearMatches();
			return;
		}
		if (this.matches.length === 0) {
			this.runSearch({ resetActive: true, reveal: true });
			return;
		}
		// Verify active ranges are still connected to the current timeline before stepping.
		if (this.matches.some((range) => !range.startContainer.isConnected)) {
			this.runSearch({ resetActive: false, reveal: false });
			if (this.matches.length === 0) return;
		}
		this.activeIndex = stepMatchIndex(this.activeIndex, this.matches.length, delta);
		this.applyHighlights({ reveal: true });
	}

	public handleGlobalKeydown(event: KeyboardEvent, ctx: ConversationFindShortcutContext): boolean {
		if (event.defaultPrevented || document.querySelector("dialog[open]")) return false;
		if (ctx.composing || this.inputComposing || event.isComposing || event.keyCode === 229) return false;

		if (event.key === "Escape" && this.isOpen()) {
			event.preventDefault();
			event.stopPropagation();
			this.close(true);
			return true;
		}

		const primary = event.metaKey || event.ctrlKey;
		if (!primary || event.altKey) return false;
		const key = event.key.toLowerCase();

		if (key === "f" && !event.shiftKey) {
			if (!ctx.hasSession || ctx.changing || ctx.inTerminal) return false;
			event.preventDefault();
			event.stopPropagation();
			this.open();
			return true;
		}

		if (key === "g" && this.isOpen()) {
			event.preventDefault();
			event.stopPropagation();
			this.step(event.shiftKey ? -1 : 1);
			return true;
		}

		return false;
	}

	private onQueryChanged(): void {
		if (this.sessionId) {
			if (this.input.value) this.savedQueryBySession.set(this.sessionId, this.input.value);
			else this.savedQueryBySession.delete(this.sessionId);
		}
		this.runSearch({ resetActive: true, reveal: true });
	}

	private onInputKeydown(event: KeyboardEvent): void {
		if (this.inputComposing || event.isComposing || event.keyCode === 229) return;
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			this.step(event.shiftKey ? -1 : 1);
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.close(true);
			return;
		}
		const primary = event.metaKey || event.ctrlKey;
		if (primary && !event.altKey) {
			const key = event.key.toLowerCase();
			if (key === "f" && !event.shiftKey) {
				event.preventDefault();
				event.stopPropagation();
				this.input.select();
			} else if (key === "g") {
				event.preventDefault();
				event.stopPropagation();
				this.step(event.shiftKey ? -1 : 1);
			}
		}
	}

	private runSearch(options: { readonly resetActive: boolean; readonly reveal: boolean }): void {
		const query = this.input.value;
		const ranges: Range[] = [];
		if (query) {
			const walker = document.createTreeWalker(this.opts.timeline, NodeFilter.SHOW_TEXT);
			for (let current = walker.nextNode(); current; current = walker.nextNode()) {
				const textNode = current as Text;
				if (!textNode.data) continue;
				if (!isSearchableTranscriptElement(textNode.parentElement, this.opts.timeline)) continue;
				const spans = findLiteralMatches(textNode.data, query);
				for (const span of spans) {
					const range = document.createRange();
					range.setStart(textNode, span.start);
					range.setEnd(textNode, span.end);
					ranges.push(range);
				}
			}
		}
		this.matches = ranges;
		if (ranges.length === 0) {
			this.activeIndex = -1;
		} else if (options.resetActive || this.activeIndex < 0) {
			this.activeIndex = 0;
		} else {
			this.activeIndex = Math.min(this.activeIndex, ranges.length - 1);
		}
		this.applyHighlights({ reveal: options.reveal });
	}

	private applyHighlights(options: { readonly reveal: boolean }): void {
		const query = this.input.value;
		const activeRange = this.activeIndex >= 0 ? this.matches[this.activeIndex] ?? null : null;

		const hl = getHighlightRegistry();
		if (hl) {
			if (this.matches.length > 0) {
				hl.registry.set(HIGHLIGHT_ALL, new hl.HighlightCtor(...this.matches));
			} else {
				hl.registry.delete(HIGHLIGHT_ALL);
			}
			if (activeRange) {
				hl.registry.set(HIGHLIGHT_ACTIVE, new hl.HighlightCtor(activeRange));
			} else {
				hl.registry.delete(HIGHLIGHT_ACTIVE);
			}
		}

		this.countEl.textContent = formatFindCount(query, this.activeIndex, this.matches.length);
		this.countEl.classList.toggle("is-empty", Boolean(query) && this.matches.length === 0);
		this.bar.dataset.matchCount = String(this.matches.length);
		this.bar.dataset.activeIndex = String(this.activeIndex);
		this.prevBtn.disabled = this.matches.length === 0;
		this.nextBtn.disabled = this.matches.length === 0;

		if (this.activeBlock) {
			delete this.activeBlock.dataset.findActiveMatch;
			this.activeBlock = null;
		}

		if (!activeRange) return;

		const startElement = activeRange.startContainer.parentElement;
		const block =
			startElement?.closest<HTMLElement>(
				"pre, p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, summary, article, .note, .message-text",
			) ?? startElement;
		if (block && this.opts.timeline.contains(block)) {
			block.dataset.findActiveMatch = "true";
			this.activeBlock = block;
		}

		if (!options.reveal || !startElement) return;

		// Expand every collapsed ancestor <details> (including inner Bash step and outer .tool-group).
		for (let node: HTMLElement | null = startElement; node && node !== this.opts.timeline; node = node.parentElement) {
			if (node instanceof HTMLDetailsElement && !node.open) {
				node.open = true;
			}
		}

		// Center the active match range through every clipping scroll container from innermost out to #scroll.
		let scrolledAny = false;
		for (let node: HTMLElement | null = startElement; node; node = node.parentElement) {
			const style = getComputedStyle(node);
			const rect = activeRange.getClientRects()[0] ?? activeRange.getBoundingClientRect();
			const box = node.getBoundingClientRect();
			if (rect.width > 0 || rect.height > 0) {
				if (/auto|scroll/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
					node.scrollTop += rect.top + rect.height / 2 - box.top - node.clientTop - node.clientHeight / 2;
					scrolledAny = true;
				}
				if (/auto|scroll/.test(style.overflowX) && node.scrollWidth > node.clientWidth) {
					node.scrollLeft += rect.left + rect.width / 2 - box.left - node.clientLeft - node.clientWidth / 2;
					scrolledAny = true;
				}
			}
			if (node === this.opts.scrollContainer) break;
		}
		if (!scrolledAny && block && typeof block.scrollIntoView === "function") {
			block.scrollIntoView({ block: "center", inline: "nearest" });
		}
	}

	private clearMatches(): void {
		this.matches = [];
		this.activeIndex = -1;
		this.countEl.textContent = "";
		this.countEl.classList.remove("is-empty");
		this.bar.dataset.matchCount = "0";
		this.bar.dataset.activeIndex = "-1";
		this.prevBtn.disabled = true;
		this.nextBtn.disabled = true;
		if (this.activeBlock) {
			delete this.activeBlock.dataset.findActiveMatch;
			this.activeBlock = null;
		}
		const hl = getHighlightRegistry();
		if (hl) {
			hl.registry.delete(HIGHLIGHT_ALL);
			hl.registry.delete(HIGHLIGHT_ACTIVE);
		}
	}

	private cancelScheduledRefresh(): void {
		if (this.pendingRaf === null) return;
		if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.pendingRaf);
		else clearTimeout(this.pendingRaf);
		this.pendingRaf = null;
	}
}
