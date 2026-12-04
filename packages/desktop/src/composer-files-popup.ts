import type { ComposerSlashCommand } from "./composer-files-protocol.js";

export interface UiSlashCommand {
	readonly key: string;
	readonly detail: string;
	readonly run: () => void;
}

interface PopupOption {
	readonly key: string;
	readonly detail: string;
	readonly kind: "ui-command" | "message-command" | "file";
	readonly run?: () => void;
}

export interface ComposerFilesPopupOptions {
	readonly prompt: HTMLTextAreaElement;
	readonly popup: HTMLElement;
	readonly activeSessionId: () => string | null;
	readonly getCommands: () => readonly ComposerSlashCommand[];
	readonly searchFiles: (sessionId: string, query: string) => Promise<readonly string[]>;
	readonly uiCommands: readonly UiSlashCommand[];
	readonly replaceText: (text: string, caret: number, sessionId: string) => boolean;
	readonly onNotice: (message: string) => void;
}

export class ComposerFilesPopup {
	private items: PopupOption[] = [];
	private activeIndex = 0;
	private querySeq = 0;
	private fileSuggestPending = false;
	private pickHandler: ((item: PopupOption) => void) | null = null;
	private blurTimer: ReturnType<typeof setTimeout> | null = null;

	public constructor(private readonly options: ComposerFilesPopupOptions) {
		options.prompt.addEventListener("input", () => {
			void this.suggest();
		});
		options.prompt.addEventListener("blur", () => {
			this.blurTimer = setTimeout(() => {
				this.blurTimer = null;
				this.hide();
			}, 150);
		});
		options.prompt.addEventListener("focus", () => {
			if (this.blurTimer !== null) {
				clearTimeout(this.blurTimer);
				this.blurTimer = null;
			}
		});
	}

	public get isOpen(): boolean {
		return this.items.length > 0;
	}

	public get isPending(): boolean {
		return this.fileSuggestPending;
	}

	public hide(): void {
		this.querySeq += 1;
		this.fileSuggestPending = false;
		this.items = [];
		this.activeIndex = 0;
		this.pickHandler = null;
		this.options.popup.hidden = true;
		this.options.popup.replaceChildren();
	}

	public async suggest(): Promise<void> {
		const seq = ++this.querySeq;
		this.fileSuggestPending = false;
		const sessionId = this.options.activeSessionId();
		if (!sessionId || this.options.prompt.readOnly) {
			this.hide();
			return;
		}
		const caret = this.options.prompt.selectionStart ?? this.options.prompt.value.length;
		const before = this.options.prompt.value.slice(0, caret);

		if (/^\/[\w-]*$/.test(before)) {
			const word = before.toLowerCase();
			const uiItems: PopupOption[] = this.options.uiCommands
				.filter((cmd) => cmd.key.startsWith(word))
				.map((cmd) => ({ key: cmd.key, detail: cmd.detail, kind: "ui-command", run: cmd.run }));
			const messageItems: PopupOption[] = this.options
				.getCommands()
				.filter((cmd) => `/${cmd.name}`.startsWith(word))
				.map((cmd) => ({
					key: `/${cmd.name}`,
					detail: cmd.description,
					kind: "message-command",
				}));
			const combined = [...uiItems, ...messageItems];
			this.show(combined, (item) => {
				const currentSession = this.options.activeSessionId();
				this.hide();
				if (!currentSession) return;
				const currentCaret = this.options.prompt.selectionStart ?? this.options.prompt.value.length;
				const rest = this.options.prompt.value.slice(currentCaret).replace(/^\s+/, "");
				if (item.kind === "message-command") {
					const next = `${item.key} ${rest}`;
					this.options.replaceText(next, item.key.length + 1, currentSession);
					return;
				}
				this.options.replaceText(rest, 0, currentSession);
				item.run?.();
			});
			return;
		}

		const mention = before.match(/(^|\s)@([^\s@]*)$/);
		if (mention) {
			const query = mention[2] ?? "";
			this.fileSuggestPending = true;
			let files: readonly string[];
			try {
				files = await this.options.searchFiles(sessionId, query);
			} catch {
				files = [];
			}
			if (seq !== this.querySeq) return;
			this.fileSuggestPending = false;
			if (
				this.options.activeSessionId() !== sessionId ||
				(typeof document !== "undefined" && document.activeElement !== this.options.prompt) ||
				this.options.prompt.value.slice(0, this.options.prompt.selectionStart ?? 0) !== before
			) {
				return;
			}
			const options: PopupOption[] = files.map((file) => ({
				key: file,
				detail: "",
				kind: "file",
			}));
			this.show(options, (item) => {
				const currentSession = this.options.activeSessionId();
				if (!currentSession || currentSession !== sessionId) {
					this.hide();
					return;
				}
				const currentCaret = this.options.prompt.selectionStart ?? this.options.prompt.value.length;
				const currentBefore = this.options.prompt.value.slice(0, currentCaret);
				const currentMention = currentBefore.match(/(^|\s)@([^\s@]*)$/);
				if (!currentMention) {
					this.hide();
					return;
				}
				const start = currentBefore.length - (currentMention[2]?.length ?? 0) - 1;
				const next =
					this.options.prompt.value.slice(0, start) +
					item.key +
					" " +
					this.options.prompt.value.slice(currentCaret);
				this.hide();
				this.options.replaceText(next, start + item.key.length + 1, currentSession);
			});
			return;
		}

		this.hide();
	}

	public handleKeydown(event: KeyboardEvent, composing: boolean): boolean {
		if (composing || event.isComposing || event.keyCode === 229) return false;
		if (this.items.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const count = this.items.length;
				this.activeIndex = (this.activeIndex + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
				this.paint();
				return true;
			}
			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				event.preventDefault();
				const chosen = this.items[this.activeIndex];
				if (chosen && this.pickHandler) this.pickHandler(chosen);
				return true;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				this.hide();
				return true;
			}
			return false;
		}
		if (this.fileSuggestPending && event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.hide();
			return true;
		}
		return false;
	}

	public resolveSubmit(rawValue: string): "ran" | "message" | "unknown" {
		if (!rawValue.startsWith("/")) return "message";
		const trimmed = rawValue.trim();
		const head = trimmed.split(/\s/)[0] ?? "";
		const uiMatch = this.options.uiCommands.find((cmd) => cmd.key === head);
		if (uiMatch) {
			this.hide();
			uiMatch.run();
			return "ran";
		}
		const lowered = head.toLowerCase();
		const discovered = this.options.getCommands();
		if (discovered.some((cmd) => `/${cmd.name}` === lowered)) {
			return "message";
		}
		if (head === "/" || head.slice(1).includes("/")) {
			return "message";
		}
		const allKeys = [...this.options.uiCommands.map((c) => c.key), ...discovered.map((c) => `/${c.name}`)];
		const near = allKeys.find((candidate) => candidate.slice(1, 3) === lowered.slice(1, 3));
		this.options.onNotice(
			`${head} is not a command here${near ? ` (${near}?)` : ""}. Type / to see them; start with a space to send it to the model as it is.`,
		);
		return "unknown";
	}

	private show(items: PopupOption[], pick: (item: PopupOption) => void): void {
		this.items = items;
		this.pickHandler = pick;
		this.activeIndex = Math.min(this.activeIndex, Math.max(items.length - 1, 0));
		this.paint();
	}

	private paint(): void {
		const popup = this.options.popup;
		popup.replaceChildren();
		popup.hidden = this.items.length === 0;
		for (let i = 0; i < this.items.length; i += 1) {
			const item = this.items[i]!;
			const button = document.createElement("button");
			button.type = "button";
			button.className = i === this.activeIndex ? "composer-popup-item is-active" : "composer-popup-item";
			button.setAttribute("role", "option");
			button.setAttribute("aria-selected", String(i === this.activeIndex));
			const keyEl = document.createElement("span");
			keyEl.className = "composer-popup-key";
			keyEl.textContent = item.key;
			button.append(keyEl);
			if (item.detail) {
				const detailEl = document.createElement("span");
				detailEl.className = "composer-popup-detail";
				detailEl.textContent = item.detail;
				button.append(detailEl);
			}
			button.addEventListener("mousedown", (event) => {
				event.preventDefault();
				if (this.pickHandler) this.pickHandler(item);
			});
			popup.append(button);
		}
		popup.querySelector<HTMLElement>(".is-active")?.scrollIntoView?.({ block: "nearest" });
	}
}
