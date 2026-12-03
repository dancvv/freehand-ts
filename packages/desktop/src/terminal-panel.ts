import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { TerminalAttachment, TerminalEvent, TerminalSize, WorkbenchBridge } from "./workbench-protocol.js";

export class TerminalPanel {
	private readonly host = document.createElement("div");
	private readonly controls = document.createElement("div");
	private readonly status = document.createElement("p");
	private readonly start = document.createElement("button");
	private readonly add = document.createElement("button");
	private readonly observer: ResizeObserver;
	private readonly unsubscribe: () => void;
	private sessionId: string | null = null;
	private attachment: TerminalAttachment | null = null;
	private terminal: Terminal | null = null;
	private fit: FitAddon | null = null;
	private pending: TerminalEvent[] | null = null;
	private lastSize: TerminalSize | undefined;

	public constructor(
		panel: HTMLElement,
		private readonly bridge: WorkbenchBridge,
		private readonly insertText: (text: string) => void,
	) {
		this.controls.className = "workbench-tools";
		this.status.className = "workbench-status";
		this.status.setAttribute("role", "status");
		this.start.className = this.add.className = "outline";
		this.start.type = this.add.type = "button";
		this.start.textContent = "Start terminal";
		this.add.textContent = "Add selection to draft";
		this.start.addEventListener("click", () => void this.attach(true));
		this.add.addEventListener("click", () => {
			const selection = this.terminal?.getSelection();
			if (selection) this.insertText(selection);
		});
		this.host.className = "human-terminal";
		this.host.setAttribute("aria-label", "Worktree terminal");
		this.controls.append(this.start, this.add);
		panel.append(this.controls, this.status, this.host);
		this.observer = new ResizeObserver(() => this.resize());
		this.observer.observe(this.host);
		this.unsubscribe = bridge.onTerminalEvent((event) => this.receive(event));
		this.showStatus();
	}

	public setSession(sessionId: string | null): void {
		if (this.sessionId === sessionId) return;
		this.sessionId = sessionId;
		this.attachment = null;
		this.pending = null;
		this.terminal?.dispose();
		this.terminal = null;
		this.fit = null;
		this.lastSize = undefined;
		this.showStatus();
		if (sessionId) void this.attach(false);
	}

	public dispose(): void {
		this.setSession(null);
		this.observer.disconnect();
		this.unsubscribe();
	}

	private open(): Terminal {
		if (this.terminal) return this.terminal;
		const terminal = new Terminal({
			fontFamily: "monospace", fontSize: 12, scrollback: 4_000, cursorBlink: true,
			allowProposedApi: false, overviewRuler: { width: 0 },
			theme: { background: "#141916", foreground: "#e5eee7", selectionBackground: "#53675b" },
		});
		this.fit = new FitAddon();
		terminal.loadAddon(this.fit);
		terminal.open(this.host);
		terminal.onSelectionChange(() => { this.add.disabled = !terminal.hasSelection(); });
		terminal.onData((data) => {
			const { sessionId, attachment } = this;
			if (!this.pending && sessionId && attachment?.exitCode === null) {
				void this.bridge.terminalInput(sessionId, attachment.id, data).then((result) => {
					if (!result.ok && this.sessionId === sessionId && this.attachment?.id === attachment.id && this.attachment.exitCode === null) {
						this.status.textContent = result.error;
					}
				});
			}
		});
		this.terminal = terminal;
		return terminal;
	}

	private async attach(start: boolean): Promise<void> {
		const sessionId = this.sessionId;
		if (!sessionId || this.pending) return;
		const pending: TerminalEvent[] = [];
		this.pending = pending;
		this.showStatus();
		const size = start ? this.measure(this.open()) : { cols: 80, rows: 24 };
		try {
			const result = await this.bridge.terminalAttach(sessionId, size, start);
			if (this.pending !== pending) return;
			if (!result.ok) throw new Error(result.error);
			const terminal = result.data ? this.open() : null;
			const attached = () => {
				if (this.pending !== pending) return;
				this.pending = null;
				this.attachment = result.data;
				for (const event of pending) this.receive(event);
				this.lastSize = start ? size : undefined;
				this.resize();
				if (start) terminal?.focus();
				this.showStatus();
			};
			terminal?.reset();
			if (terminal && result.data?.output) terminal.write(result.data.output, attached);
			else attached();
		} catch (error) {
			if (this.pending !== pending) return;
			this.pending = null;
			this.showStatus();
			this.status.textContent = error instanceof Error ? error.message : String(error);
		}
	}

	private receive(event: TerminalEvent): void {
		if (event.sessionId !== this.sessionId) return;
		if (this.pending) {
			this.pending.push(event);
			return;
		}
		const { attachment, terminal } = this;
		if (!terminal || attachment?.id !== event.id || event.sequence <= attachment.sequence) return;
		this.attachment = { ...attachment, sequence: event.sequence, exitCode: event.kind === "exit" ? event.exitCode : attachment.exitCode };
		if (event.kind === "data") terminal.write(event.data);
		else this.showStatus();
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

	private showStatus(): void {
		this.start.hidden = this.attachment?.exitCode === null;
		this.start.disabled = !this.sessionId || Boolean(this.pending);
		this.start.textContent = this.attachment ? "Restart terminal" : "Start terminal";
		this.add.disabled = !this.terminal?.hasSelection();
		this.status.textContent = this.pending ? "Connecting…" : this.attachment ? this.attachment.exitCode === null
			? this.attachment.workdir : `Terminal exited with code ${this.attachment.exitCode}.` : "";
	}
}
