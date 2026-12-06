import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type {
	TerminalAttachment,
	TerminalCapability,
	TerminalEvent,
	TerminalSize,
	TerminalSummary,
	WorkbenchBridge,
} from "./workbench-protocol.js";

const UNAVAILABLE_PREFIX = "Interactive terminal is unavailable";
const DEFAULT_UNAVAILABLE_REASON = "Interactive terminal is unavailable in this installation. Use !<command> in chat instead.";

interface TerminalRuntimeModules {
	readonly Terminal: typeof import("@xterm/xterm").Terminal;
	readonly FitAddon: typeof import("@xterm/addon-fit").FitAddon;
}

let terminalRuntimePromise: Promise<TerminalRuntimeModules> | null = null;

function ensureXtermStylesheet(): void {
	if (typeof document === "undefined" || !document.head) return;
	if (document.head.querySelector('link[rel="stylesheet"][href="xterm.css"]')) return;
	const link = document.createElement("link");
	link.rel = "stylesheet";
	link.href = "xterm.css";
	document.head.append(link);
}

function loadTerminalRuntime(): Promise<TerminalRuntimeModules> {
	ensureXtermStylesheet();
	if (!terminalRuntimePromise) {
		terminalRuntimePromise = Promise.all([
			import("@xterm/xterm"),
			import("@xterm/addon-fit"),
		]).then(
			([xterm, fit]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon }),
			(error) => {
				terminalRuntimePromise = null;
				throw error;
			},
		);
	}
	return terminalRuntimePromise;
}

export class TerminalPanel {
	private readonly drawerBar = document.createElement("div");
	private readonly tabsList = document.createElement("div");
	private readonly host = document.createElement("div");
	private readonly controls = document.createElement("div");
	private readonly status = document.createElement("p");
	private readonly start = document.createElement("button");
	private readonly newTab = document.createElement("button");
	private readonly interrupt = document.createElement("button");
	private readonly add = document.createElement("button");
	private readonly hideBtn = document.createElement("button");
	private readonly observer: ResizeObserver;
	private readonly unsubscribe: () => void;
	private readonly activeTabBySession = new Map<string, string>();
	private readonly closingIds = new Set<string>();
	private sessionId: string | null = null;
	private tabs: TerminalSummary[] = [];
	private attachment: TerminalAttachment | null = null;
	private terminal: Terminal | null = null;
	private fit: FitAddon | null = null;
	private pending: TerminalEvent[] | null = null;
	private generation = 0;
	private lastSize: TerminalSize | undefined;
	private errorText: string | null = null;
	private capability: TerminalCapability | null = null;
	private capabilityInFlight: Promise<TerminalCapability | null> | null = null;
	private inputInFlight = false;
	private pendingInput: { readonly sessionId: string; readonly id: string; data: string } | null = null;
	private disposed = false;

	public constructor(
		private readonly panel: HTMLElement,
		private readonly bridge: WorkbenchBridge,
		private readonly insertText: (text: string, sessionId: string) => void,
		private readonly shouldPassKey?: (event: KeyboardEvent) => boolean,
		private readonly onHide?: () => void,
		private readonly onCapabilityChange?: (capability: TerminalCapability) => void,
	) {
		this.drawerBar.className = "terminal-drawer-bar";
		this.tabsList.className = "terminal-tabs";
		this.tabsList.setAttribute("role", "tablist");
		this.tabsList.setAttribute("aria-label", "Terminal tabs");
		this.tabsList.hidden = true;
		this.tabsList.addEventListener("keydown", (event) => this.handleTabKeydown(event));

		this.controls.className = "workbench-tools terminal-drawer-controls";
		this.status.className = "workbench-status terminal-drawer-status";
		this.status.setAttribute("role", "status");

		this.start.className = this.newTab.className = this.add.className = "outline";
		this.interrupt.className = "quiet";
		this.hideBtn.className = "quiet icon-button terminal-drawer-hide";
		this.start.type = this.newTab.type = this.interrupt.type = this.add.type = this.hideBtn.type = "button";
		this.start.textContent = "Start terminal";
		this.newTab.textContent = "+ New terminal";
		this.newTab.setAttribute("aria-label", "New terminal");
		this.newTab.title = "New terminal";
		this.interrupt.textContent = "Ctrl+C";
		this.interrupt.setAttribute("aria-label", "Send Ctrl-C");
		this.interrupt.title = "Send Ctrl-C";
		this.add.textContent = "Add selection to draft";
		this.hideBtn.textContent = "×";
		this.hideBtn.setAttribute("aria-label", "Hide terminal");
		this.hideBtn.title = "Hide terminal (keeps running)";
		this.hideBtn.hidden = !this.onHide;

		this.start.addEventListener("click", () => {
			if (this.attachment && this.attachment.exitCode !== null) void this.restartActive();
			else void this.startNew();
		});
		this.newTab.addEventListener("click", () => void this.startNew());
		this.interrupt.addEventListener("click", () => this.sendInterrupt());
		this.add.addEventListener("click", () => {
			const sessionId = this.sessionId;
			const selection = this.terminal?.getSelection();
			if (sessionId && selection) this.insertText(selection, sessionId);
		});
		this.hideBtn.addEventListener("click", () => this.onHide?.());

		this.host.className = "human-terminal";
		this.host.setAttribute("aria-label", "Worktree terminal");
		this.controls.append(this.start, this.newTab, this.interrupt, this.add, this.hideBtn);
		this.drawerBar.append(this.tabsList, this.controls);
		panel.append(this.drawerBar, this.status, this.host);

		this.observer = new ResizeObserver(() => this.resize());
		this.observer.observe(this.host);
		this.unsubscribe = bridge.onTerminalEvent((event) => this.receive(event));
		this.renderTabs();
		this.showStatus();
		void this.refreshCapability();
	}

	public setSession(sessionId: string | null): void {
		if (this.sessionId === sessionId) return;
		this.sessionId = sessionId;
		this.generation += 1;
		this.tabs = [];
		this.closingIds.clear();
		this.pending = null;
		this.errorText = null;
		this.clearTerminal();
		this.renderTabs();
		this.showStatus();
		if (sessionId) void this.syncSession(sessionId, false);
	}

	public activate(autoStart = false): void {
		const sessionId = this.sessionId;
		if (!sessionId) return;
		if (autoStart) {
			if (this.attachment) {
				this.resize();
				this.terminal?.focus();
				return;
			}
			void this.syncSession(sessionId, true);
			return;
		}
		this.resize();
		if (this.attachment?.exitCode === null) this.terminal?.focus();
	}

	public dispose(): void {
		this.disposed = true;
		this.setSession(null);
		this.observer.disconnect();
		this.unsubscribe();
	}

	private setCapability(capability: TerminalCapability): void {
		const changed = this.capability?.available !== capability.available || this.capability?.reason !== capability.reason;
		this.capability = capability;
		if (changed) this.onCapabilityChange?.(capability);
		this.showStatus();
	}

	private refreshCapability(): Promise<TerminalCapability | null> {
		if (this.capability?.available) return Promise.resolve(this.capability);
		if (this.capabilityInFlight) return this.capabilityInFlight;
		const run = this.bridge
			.terminalCapability()
			.then((reply) => {
				if (this.disposed || !reply.ok) return null;
				this.setCapability(reply.data);
				return reply.data;
			})
			.catch(() => null)
			.finally(() => {
				if (this.capabilityInFlight === run) this.capabilityInFlight = null;
			});
		this.capabilityInFlight = run;
		return run;
	}

	private clearTerminal(): void {
		this.pendingInput = null;
		this.attachment = null;
		this.terminal?.dispose();
		this.terminal = null;
		this.fit = null;
		this.lastSize = undefined;
	}

	private async open(): Promise<Terminal> {
		if (this.terminal) return this.terminal;
		const { Terminal: TerminalCtor, FitAddon: FitAddonCtor } = await loadTerminalRuntime();
		if (this.terminal) return this.terminal;
		const terminal = new TerminalCtor({
			fontFamily: '"MesloLGS NF", "JetBrainsMono Nerd Font", "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", monospace',
			fontSize: 12,
			scrollback: 4_000,
			cursorBlink: true,
			allowProposedApi: false,
			overviewRuler: { width: 0 },
			theme: { background: "#141916", foreground: "#e5eee7", selectionBackground: "#53675b" },
		});
		if (this.shouldPassKey) {
			terminal.attachCustomKeyEventHandler((event) => !(event.type === "keydown" && this.shouldPassKey?.(event)));
		}
		this.fit = new FitAddonCtor();
		terminal.loadAddon(this.fit);
		terminal.open(this.host);
		terminal.onSelectionChange(() => { this.add.disabled = !terminal.hasSelection() || !this.sessionId; });
		terminal.onData((data) => this.sendData(data));
		this.terminal = terminal;
		return terminal;
	}

	private sendData(data: string): void {
		const { sessionId, attachment } = this;
		if (this.pending || !sessionId || attachment?.exitCode !== null || !data) return;
		if (this.pendingInput && this.pendingInput.sessionId === sessionId && this.pendingInput.id === attachment.id) {
			this.pendingInput.data += data;
		} else {
			this.pendingInput = { sessionId, id: attachment.id, data };
		}
		if (!this.inputInFlight) this.flushInput();
	}

	private flushInput(): void {
		const next = this.pendingInput;
		if (!next || this.sessionId !== next.sessionId || this.attachment?.id !== next.id || this.attachment.exitCode !== null) {
			this.pendingInput = null;
			this.inputInFlight = false;
			return;
		}
		const maxChunk = 262_144;
		const chunk = next.data.length > maxChunk ? next.data.slice(0, maxChunk) : next.data;
		if (next.data.length > maxChunk) next.data = next.data.slice(maxChunk);
		else this.pendingInput = null;
		this.inputInFlight = true;
		void this.bridge.terminalInput(next.sessionId, next.id, chunk).then(
			(result) => {
				this.inputInFlight = false;
				if (!result.ok) {
					if (this.pendingInput?.sessionId === next.sessionId && this.pendingInput.id === next.id) {
						this.pendingInput = null;
					}
					if (this.sessionId === next.sessionId && this.attachment?.id === next.id && this.attachment.exitCode === null) {
						this.errorText = result.error;
						this.showStatus();
					}
				}
				if (this.pendingInput) this.flushInput();
			},
			(error: unknown) => {
				this.inputInFlight = false;
				if (this.pendingInput?.sessionId === next.sessionId && this.pendingInput.id === next.id) {
					this.pendingInput = null;
				}
				if (this.sessionId === next.sessionId && this.attachment?.id === next.id && this.attachment.exitCode === null) {
					this.errorText = error instanceof Error ? error.message : String(error);
					this.showStatus();
				}
				if (this.pendingInput) this.flushInput();
			},
		);
	}

	private sendInterrupt(): void {
		if (!this.attachment || this.attachment.exitCode !== null) return;
		this.sendData("\x03");
		this.terminal?.focus();
	}

	private async syncSession(sessionId: string, autoStart: boolean): Promise<void> {
		const gen = ++this.generation;
		const pending: TerminalEvent[] = [];
		this.pending = pending;
		this.errorText = null;
		this.renderTabs();
		this.showStatus();
		try {
			const [listed, capability] = await Promise.all([
				this.bridge.terminalList(sessionId),
				this.capability?.available ? Promise.resolve(this.capability) : this.refreshCapability(),
			]);
			if (gen !== this.generation || this.sessionId !== sessionId) return;
			if (!listed.ok) throw new Error(listed.error);
			this.tabs = [...listed.data];
			if (this.tabs.length === 0) {
				if (capability && !capability.available) {
					this.pending = null;
					this.clearTerminal();
					for (const event of pending) this.receive(event);
					this.renderTabs();
					this.showStatus();
					return;
				}
				if (autoStart) {
					await this.attachInFlight({ sessionId, gen, pending, start: true, create: true, focus: true });
					return;
				}
				this.pending = null;
				this.clearTerminal();
				for (const event of pending) this.receive(event);
				this.renderTabs();
				this.showStatus();
				return;
			}
			const preferred = this.activeTabBySession.get(sessionId);
			const target = this.tabs.find((tab) => tab.id === preferred) ?? this.tabs[0];
			if (!target) {
				this.pending = null;
				this.clearTerminal();
				this.renderTabs();
				this.showStatus();
				return;
			}
			await this.attachInFlight({ sessionId, gen, pending, id: target.id, start: false, focus: autoStart });
		} catch (error) {
			if (gen !== this.generation || this.sessionId !== sessionId) return;
			this.pending = null;
			if (!this.attachment) this.clearTerminal();
			const message = error instanceof Error ? error.message : String(error);
			if (message.startsWith(UNAVAILABLE_PREFIX)) {
				this.errorText = null;
				this.setCapability({ available: false, reason: message });
			} else {
				this.errorText = message;
			}
			this.renderTabs();
			this.showStatus();
		}
	}

	private async startNew(): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId || this.pending || this.capability?.available === false) return;
		const gen = ++this.generation;
		const pending: TerminalEvent[] = [];
		this.pending = pending;
		this.errorText = null;
		this.renderTabs();
		this.showStatus();
		const capability = await this.refreshCapability();
		if (gen !== this.generation || this.sessionId !== sessionId) return;
		if (capability && !capability.available) {
			this.pending = null;
			for (const event of pending) this.receive(event);
			this.renderTabs();
			this.showStatus();
			return;
		}
		await this.attachInFlight({ sessionId, gen, pending, start: true, create: true, focus: true });
	}

	private async restartActive(): Promise<void> {
		const sessionId = this.sessionId;
		const target = this.attachment;
		if (!sessionId || !target || target.exitCode === null || this.pending || this.capability?.available === false) return;
		const gen = ++this.generation;
		const pending: TerminalEvent[] = [];
		this.pending = pending;
		this.errorText = null;
		const replaceIndex = this.tabs.findIndex((tab) => tab.id === target.id);
		this.renderTabs();
		this.showStatus();
		const capability = await this.refreshCapability();
		if (gen !== this.generation || this.sessionId !== sessionId) return;
		if (capability && !capability.available) {
			this.pending = null;
			for (const event of pending) this.receive(event);
			this.renderTabs();
			this.showStatus();
			return;
		}
		await this.attachInFlight({
			sessionId,
			gen,
			pending,
			id: target.id,
			start: true,
			focus: true,
			replacedId: target.id,
			replaceIndex,
		});
	}

	private async selectTab(id: string): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId || this.closingIds.has(id)) return;
		if (this.attachment?.id === id && !this.pending) {
			this.resize();
			this.terminal?.focus();
			return;
		}
		const gen = ++this.generation;
		const pending: TerminalEvent[] = [];
		this.pending = pending;
		this.errorText = null;
		this.activeTabBySession.set(sessionId, id);
		this.renderTabs();
		this.showStatus();
		await this.attachInFlight({ sessionId, gen, pending, id, start: false, focus: true });
	}

	private async attachInFlight(options: {
		readonly sessionId: string;
		readonly gen: number;
		readonly pending: TerminalEvent[];
		readonly id?: string;
		readonly start: boolean;
		readonly create?: boolean;
		readonly focus: boolean;
		readonly replacedId?: string;
		readonly replaceIndex?: number;
	}): Promise<void> {
		const { sessionId, gen, pending, id, start, create, focus, replacedId, replaceIndex } = options;
		try {
			const size = start ? this.measure(await this.open()) : { cols: 80, rows: 24 };
			if (gen !== this.generation || this.sessionId !== sessionId) return;
			const result = await this.bridge.terminalAttach(sessionId, size, start, {
				...(id !== undefined ? { id } : {}),
				...(create ? { create: true } : {}),
			});
			if (gen !== this.generation || this.sessionId !== sessionId) return;
			if (!result.ok) throw new Error(result.error);
			const data = result.data;
			if (!data) {
				this.pending = null;
				if (id) {
					this.handleTabClosed(sessionId, id);
				} else {
					this.clearTerminal();
					for (const event of pending) this.receive(event);
					this.renderTabs();
					this.showStatus();
				}
				return;
			}
			const terminal = await this.open();
			if (gen !== this.generation || this.sessionId !== sessionId) return;
			const attached = () => {
				if (gen !== this.generation || this.sessionId !== sessionId) return;
				this.pending = null;
				this.attachment = data;
				this.activeTabBySession.set(sessionId, data.id);
				this.syncTabSummary(data, replacedId, replaceIndex);
				for (const event of pending) this.receive(event);
				this.lastSize = start ? size : undefined;
				this.resize();
				if (focus && this.attachment?.exitCode === null) terminal.focus();
				this.renderTabs();
				this.showStatus();
			};
			terminal.reset();
			if (data.output) terminal.write(data.output, attached);
			else attached();
		} catch (error) {
			if (gen !== this.generation || this.sessionId !== sessionId) return;
			this.pending = null;
			if (!this.attachment) this.clearTerminal();
			const message = error instanceof Error ? error.message : String(error);
			if (message.startsWith(UNAVAILABLE_PREFIX)) {
				this.errorText = null;
				this.setCapability({ available: false, reason: message });
			} else {
				this.errorText = message;
			}
			this.renderTabs();
			this.showStatus();
		}
	}

	private async closeTab(id: string): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId || this.closingIds.has(id)) return;
		const closedIndex = this.tabs.findIndex((tab) => tab.id === id);
		this.closingIds.add(id);
		this.errorText = null;
		this.renderTabs();
		try {
			const result = await this.bridge.terminalClose(sessionId, id);
			this.closingIds.delete(id);
			if (this.sessionId !== sessionId) return;
			if (!result.ok) {
				this.errorText = result.error;
				this.renderTabs();
				this.showStatus();
				return;
			}
			this.handleTabClosed(sessionId, id, closedIndex);
		} catch (error) {
			this.closingIds.delete(id);
			if (this.sessionId !== sessionId) return;
			this.errorText = error instanceof Error ? error.message : String(error);
			this.renderTabs();
			this.showStatus();
		}
	}

	private handleTabClosed(sessionId: string, id: string, preferredIndex?: number): void {
		if (this.sessionId !== sessionId) return;
		const existingIndex = this.tabs.findIndex((tab) => tab.id === id);
		if (existingIndex >= 0) this.tabs.splice(existingIndex, 1);
		if (this.activeTabBySession.get(sessionId) === id) this.activeTabBySession.delete(sessionId);

		if (this.attachment?.id === id) {
			const fallbackIndex = existingIndex >= 0 ? existingIndex : (preferredIndex ?? 0);
			this.clearTerminal();
			const nextTab = this.tabs[Math.min(fallbackIndex, this.tabs.length - 1)] ?? this.tabs[0];
			if (nextTab) {
				void this.selectTab(nextTab.id);
				return;
			}
		}
		this.renderTabs();
		this.showStatus();
	}

	private syncTabSummary(summary: TerminalSummary, replacedId?: string, replaceIndex?: number): void {
		if (replacedId) {
			const oldIdx = this.tabs.findIndex((tab) => tab.id === replacedId);
			if (oldIdx >= 0) this.tabs.splice(oldIdx, 1);
		}
		const currentIdx = this.tabs.findIndex((tab) => tab.id === summary.id);
		const normalized: TerminalSummary = {
			id: summary.id,
			title: summary.title,
			workdir: summary.workdir,
			exitCode: summary.exitCode,
		};
		if (currentIdx >= 0) {
			this.tabs[currentIdx] = normalized;
			return;
		}
		if (replaceIndex !== undefined && replaceIndex >= 0 && replaceIndex <= this.tabs.length) {
			this.tabs.splice(replaceIndex, 0, normalized);
		} else {
			this.tabs.push(normalized);
		}
	}

	private receive(event: TerminalEvent): void {
		if (event.sessionId !== this.sessionId) return;
		if (this.pending) {
			this.pending.push(event);
			return;
		}
		switch (event.kind) {
			case "started": {
				this.syncTabSummary(event.terminal);
				this.renderTabs();
				if (!this.attachment) {
					void this.selectTab(event.terminal.id);
				} else {
					this.showStatus();
				}
				return;
			}
			case "closed": {
				this.handleTabClosed(event.sessionId, event.id);
				return;
			}
			case "data": {
				const { attachment, terminal } = this;
				if (!terminal || attachment?.id !== event.id || event.sequence <= attachment.sequence) return;
				this.attachment = { ...attachment, sequence: event.sequence };
				terminal.write(event.data);
				return;
			}
			case "exit": {
				const tabIdx = this.tabs.findIndex((tab) => tab.id === event.id);
				const tab = tabIdx >= 0 ? this.tabs[tabIdx] : undefined;
				if (tab) {
					this.tabs[tabIdx] = { ...tab, exitCode: event.exitCode };
					this.renderTabs();
				}
				const { attachment } = this;
				if (attachment && attachment.id === event.id && event.sequence > attachment.sequence) {
					this.attachment = { ...attachment, sequence: event.sequence, exitCode: event.exitCode };
					this.showStatus();
				}
				return;
			}
			default: {
				const _exhaustive: never = event;
				return _exhaustive;
			}
		}
	}

	private resize(): void {
		const { sessionId, terminal, attachment } = this;
		if (!sessionId || !terminal || !attachment || attachment.exitCode !== null || !this.host.clientWidth || !this.host.clientHeight) return;
		const size = this.measure(terminal);
		if (size.cols === this.lastSize?.cols && size.rows === this.lastSize.rows) return;
		this.lastSize = size;
		void this.bridge.terminalResize(sessionId, attachment.id, size);
	}

	private measure(terminal: Terminal): TerminalSize {
		if (this.host.clientWidth && this.host.clientHeight) this.fit?.fit();
		return { cols: terminal.cols, rows: terminal.rows };
	}

	private handleTabKeydown(event: KeyboardEvent): void {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		const buttons = Array.from(this.tabsList.querySelectorAll<HTMLButtonElement>("button.terminal-tab-select"));
		const current = document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
		if (current < 0 || buttons.length < 2) return;
		event.preventDefault();
		const delta = event.key === "ArrowRight" ? 1 : -1;
		const next = buttons[(current + delta + buttons.length) % buttons.length];
		next?.focus();
		next?.click();
	}

	private renderTabs(): void {
		this.tabsList.hidden = this.tabs.length === 0;
		const activeId = this.attachment?.id ?? (this.sessionId ? this.activeTabBySession.get(this.sessionId) : undefined);
		this.tabsList.replaceChildren(
			...this.tabs.map((tab) => {
				const active = tab.id === activeId;
				const closing = this.closingIds.has(tab.id);
				const wrap = document.createElement("div");
				wrap.className = `terminal-tab${active ? " is-active" : ""}${tab.exitCode !== null ? " is-exited" : ""}`;
				wrap.dataset.terminalId = tab.id;

				const select = document.createElement("button");
				select.type = "button";
				select.className = "terminal-tab-select";
				select.setAttribute("role", "tab");
				select.setAttribute("aria-selected", String(active));
				select.disabled = closing;
				select.addEventListener("click", () => void this.selectTab(tab.id));

				const label = document.createElement("span");
				label.className = "terminal-tab-title";
				label.textContent = tab.title;
				select.append(label);

				if (tab.exitCode !== null) {
					const badge = document.createElement("span");
					badge.className = `terminal-tab-exit ${tab.exitCode === 0 ? "is-ok" : "is-error"}`;
					badge.dataset.exitCode = String(tab.exitCode);
					badge.textContent = `Exit ${tab.exitCode}`;
					select.append(badge);
				}

				const close = document.createElement("button");
				close.type = "button";
				close.className = "terminal-tab-close";
				close.textContent = "×";
				close.setAttribute("aria-label", `Close ${tab.title}`);
				close.title = `Close ${tab.title}`;
				close.disabled = closing;
				close.addEventListener("click", (event) => {
					event.stopPropagation();
					void this.closeTab(tab.id);
				});

				wrap.append(select, close);
				return wrap;
			}),
		);
	}

	private showStatus(): void {
		const hasTabs = this.tabs.length > 0;
		const active = this.attachment;
		const running = active?.exitCode === null;
		const unavailable = this.capability !== null && !this.capability.available;
		this.panel.dataset.terminalAvailable = this.capability === null ? "unknown" : String(this.capability.available);
		this.start.hidden = running || (hasTabs && !active);
		this.start.disabled = !this.sessionId || Boolean(this.pending) || unavailable;
		this.start.textContent = active ? "Restart terminal" : "Start terminal";
		this.newTab.hidden = !hasTabs;
		this.newTab.disabled = !this.sessionId || Boolean(this.pending) || unavailable;
		this.interrupt.hidden = !running;
		this.interrupt.disabled = !running || Boolean(this.pending);
		this.add.disabled = !this.terminal?.hasSelection() || !this.sessionId;
		this.status.textContent = this.errorText
			?? (unavailable && !active && !hasTabs ? (this.capability?.reason ?? DEFAULT_UNAVAILABLE_REASON)
				: this.pending ? "Connecting…"
				: active ? (active.exitCode === null ? active.workdir : `Terminal exited with code ${active.exitCode}.`)
				: "");
	}
}
