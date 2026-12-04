import type { UserShellBridge, UserShellEvent } from "./user-shell-protocol.js";

interface ShellRecord {
	readonly runId: string;
	readonly sessionId: string;
	readonly command: string;
	readonly share: boolean;
	state: "running" | "done" | "error" | "stopped";
	output: string;
	exitCode: number | null;
	shared: boolean;
	error: string | null;
}

export interface UserShellFeedOptions {
	readonly api: UserShellBridge;
	readonly host: HTMLElement;
	readonly onStateChange: () => void;
	readonly onScrollToEnd: () => void;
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

export class UserShellFeed {
	private readonly api: UserShellBridge;
	private readonly host: HTMLElement;
	private readonly onStateChange: () => void;
	private readonly onScrollToEnd: () => void;
	private readonly records = new Map<string, ShellRecord[]>();
	private readonly running = new Set<string>();
	private readonly unsubscribe: () => void;
	private currentSessionId: string | null = null;

	public constructor(options: UserShellFeedOptions) {
		this.api = options.api;
		this.host = options.host;
		this.onStateChange = options.onStateChange;
		this.onScrollToEnd = options.onScrollToEnd;
		this.unsubscribe = this.api.onUserShellEvent((event) => this.handleEvent(event));
	}

	public setSession(sessionId: string | null): void {
		if (sessionId === this.currentSessionId) return;
		this.currentSessionId = sessionId;
		this.render();
	}

	public isRunning(sessionId: string | null): boolean {
		return sessionId !== null && this.running.has(sessionId);
	}

	public async run(sessionId: string, command: string, share: boolean): Promise<void> {
		const reply = await this.api.runUserShell({ sessionId, command, share });
		if (!reply.ok) throw new Error(reply.error);
	}

	public async stop(sessionId: string): Promise<void> {
		if (!this.running.has(sessionId)) return;
		const reply = await this.api.stopUserShell(sessionId);
		if (!reply.ok) throw new Error(reply.error);
	}

	public dispose(): void {
		this.unsubscribe();
		this.records.clear();
		this.running.clear();
		this.host.replaceChildren();
	}

	private sessionList(sessionId: string): ShellRecord[] {
		let list = this.records.get(sessionId);
		if (!list) {
			list = [];
			this.records.set(sessionId, list);
		}
		return list;
	}

	private handleEvent(event: UserShellEvent): void {
		const list = this.sessionList(event.sessionId);
		switch (event.kind) {
			case "started": {
				this.running.add(event.sessionId);
				list.push({
					runId: event.runId,
					sessionId: event.sessionId,
					command: event.command,
					share: event.share,
					state: "running",
					output: "",
					exitCode: null,
					shared: false,
					error: null,
				});
				if (event.sessionId === this.currentSessionId) {
					this.render();
					this.onScrollToEnd();
				}
				this.onStateChange();
				return;
			}
			case "output": {
				const record = list.find((item) => item.runId === event.runId);
				if (!record || record.state !== "running") return;
				record.output = event.tail;
				if (event.sessionId === this.currentSessionId) {
					const card = this.host.querySelector<HTMLElement>(`[data-shell-run="${CSS.escape(event.runId)}"]`);
					const pre = card?.querySelector<HTMLElement>(".user-shell-output");
					if (pre) {
						pre.textContent = event.tail || "Running…";
						pre.hidden = false;
					}
				}
				return;
			}
			case "finished": {
				this.running.delete(event.sessionId);
				let record = list.find((item) => item.runId === event.runId);
				if (!record) {
					record = {
						runId: event.runId,
						sessionId: event.sessionId,
						command: event.command,
						share: event.shared,
						state: "done",
						output: "",
						exitCode: null,
						shared: false,
						error: null,
					};
					list.push(record);
				}
				record.output = event.output;
				record.exitCode = event.exitCode;
				record.shared = event.shared;
				record.error = event.error;
				record.state = event.stopped ? "stopped" : event.error ? "error" : "done";
				if (event.sessionId === this.currentSessionId) {
					this.render();
					this.onScrollToEnd();
				}
				this.onStateChange();
				return;
			}
		}
	}

	private render(): void {
		const list = this.currentSessionId ? (this.records.get(this.currentSessionId) ?? []) : [];
		this.host.hidden = list.length === 0;
		if (list.length === 0) {
			this.host.replaceChildren();
			return;
		}
		this.host.replaceChildren(...list.map((record) => this.renderCard(record)));
	}

	private renderCard(record: ShellRecord): HTMLElement {
		const card = el("details", undefined, "user-shell-card");
		card.open = true;
		card.dataset.shellRun = record.runId;
		card.dataset.shellShare = String(record.shared || (record.state === "running" && record.share));
		card.dataset.shellState = record.state;

		const summary = el("summary", undefined, "user-shell-summary");
		const cmd = el("code", `$ ${record.command}`, "user-shell-cmd");
		const statusText = record.state === "running"
			? "Running… · Esc stops"
			: record.state === "stopped"
				? "Stopped"
				: record.state === "error"
					? "Failed"
					: `Exit ${record.exitCode ?? 0}`;
		const badge = el("span", statusText, `user-shell-status is-${record.state}`);
		summary.append(cmd, badge);

		if (record.state === "running") {
			const stopBtn = el("button", "Stop", "outline user-shell-stop");
			stopBtn.type = "button";
			stopBtn.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				void this.stop(record.sessionId);
			});
			summary.append(stopBtn);
		}
		card.append(summary);

		const body = el("div", undefined, "user-shell-body");
		const pre = el("pre", record.output || (record.state === "running" ? "Running…" : "(no output)"), "user-shell-output");
		const metaText = record.state === "running"
			? (record.share ? "Will share output with model on your next message" : "Local only · will not be shared with model")
			: record.state === "stopped"
				? (record.shared ? "Stopped · shared with model ([stopped])" : "Stopped · not shared with model")
				: record.error
					? record.error
					: record.shared
						? "Shared with model · included with your next message"
						: "Local only · not shared with model";
		const meta = el("p", metaText, "user-shell-meta");
		body.append(pre, meta);
		card.append(body);
		return card;
	}
}
