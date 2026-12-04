export type AttentionState = "blocked" | "working" | "done" | "idle";

export interface AttentionEntry {
	readonly sessionId: string;
	readonly title: string;
	readonly state: Exclude<AttentionState, "idle">;
	readonly detail: string;
	readonly updatedAt: number;
}

export interface AttentionSummary {
	readonly blocked: number;
	readonly working: number;
	readonly done: number;
	readonly entries: readonly AttentionEntry[];
}

const PRIORITY: Readonly<Record<Exclude<AttentionState, "idle">, number>> = {
	blocked: 0,
	working: 1,
	done: 2,
};

export class AttentionStore {
	private readonly states = new Map<string, AttentionEntry>();
	private readonly titles = new Map<string, string>();
	private activeSessionId: string | null = null;
	private windowFocused = true;
	private ackTimer: ReturnType<typeof setTimeout> | null = null;

	public constructor(
		private readonly onChange?: () => void,
		private readonly autoAckDelayMs = 350,
	) {}

	public setTitles(items: readonly { readonly id: string; readonly title: string }[]): void {
		for (const item of items) {
			const clean = item.title.trim();
			if (clean) this.titles.set(item.id, clean);
		}
		let updated = false;
		for (const [id, entry] of this.states) {
			const nextTitle = this.titles.get(id);
			if (nextTitle && nextTitle !== entry.title) {
				this.states.set(id, { ...entry, title: nextTitle });
				updated = true;
			}
		}
		if (updated) this.onChange?.();
	}

	public syncRunning(runningIds: ReadonlySet<string>, phases: ReadonlyMap<string, string>): void {
		let changed = false;
		for (const id of runningIds) {
			const detail = phases.get(id) || "Working…";
			const prev = this.states.get(id);
			if (!prev || prev.state !== "working" || prev.detail !== detail) {
				this.states.set(id, {
					sessionId: id,
					title: this.titles.get(id) ?? prev?.title ?? id,
					state: "working",
					detail,
					updatedAt: Date.now(),
				});
				changed = true;
			}
		}
		for (const [id, entry] of this.states) {
			if (entry.state === "working" && !runningIds.has(id)) {
				this.states.delete(id);
				changed = true;
			}
		}
		if (changed) this.onChange?.();
	}

	public recordSettled(sessionId: string, options: { readonly error: string | null; readonly stopped: boolean }): void {
		const isForeground = this.windowFocused && this.activeSessionId === sessionId;
		if (options.error) {
			this.states.set(sessionId, {
				sessionId,
				title: this.titles.get(sessionId) ?? sessionId,
				state: "blocked",
				detail: options.error.slice(0, 120),
				updatedAt: Date.now(),
			});
			this.onChange?.();
			return;
		}
		if (options.stopped || isForeground) {
			if (this.states.delete(sessionId)) this.onChange?.();
			return;
		}
		this.states.set(sessionId, {
			sessionId,
			title: this.titles.get(sessionId) ?? sessionId,
			state: "done",
			detail: "Finished in background",
			updatedAt: Date.now(),
		});
		this.onChange?.();
	}

	public setViewportFocus(sessionId: string | null, focused: boolean): void {
		const unchanged = sessionId === this.activeSessionId && focused === this.windowFocused;
		this.activeSessionId = sessionId;
		this.windowFocused = focused;
		if (unchanged && this.ackTimer !== null) return;
		if (this.ackTimer) {
			clearTimeout(this.ackTimer);
			this.ackTimer = null;
		}
		if (!sessionId || !focused) return;
		const current = this.states.get(sessionId);
		// Only passive completion ("done") auto-acknowledges on view; "blocked" errors require explicit user action or a new run.
		if (!current || current.state !== "done") return;
		const expectedUpdatedAt = current.updatedAt;
		if (this.autoAckDelayMs <= 0) {
			this.acknowledgeDone(sessionId, expectedUpdatedAt);
			return;
		}
		this.ackTimer = setTimeout(() => {
			this.ackTimer = null;
			if (this.windowFocused && this.activeSessionId === sessionId) {
				this.acknowledgeDone(sessionId, expectedUpdatedAt);
			}
		}, this.autoAckDelayMs);
	}

	private acknowledgeDone(sessionId: string, expectedUpdatedAt: number): void {
		const entry = this.states.get(sessionId);
		if (!entry || entry.state !== "done" || entry.updatedAt !== expectedUpdatedAt) return;
		this.states.delete(sessionId);
		this.onChange?.();
	}

	public acknowledge(sessionId: string): void {
		const entry = this.states.get(sessionId);
		if (!entry || entry.state === "working") return;
		this.states.delete(sessionId);
		this.onChange?.();
	}

	public stateOf(sessionId: string): AttentionState {
		return this.states.get(sessionId)?.state ?? "idle";
	}

	public summary(): AttentionSummary {
		let blocked = 0;
		let working = 0;
		let done = 0;
		const entries = Array.from(this.states.values()).sort((a, b) => {
			const prio = PRIORITY[a.state] - PRIORITY[b.state];
			return prio !== 0 ? prio : b.updatedAt - a.updatedAt;
		});
		for (const item of entries) {
			if (item.state === "blocked") blocked += 1;
			else if (item.state === "working") working += 1;
			else done += 1;
		}
		return { blocked, working, done, entries };
	}

	public nextActionable(currentSessionId: string | null): AttentionEntry | null {
		const { entries } = this.summary();
		const preferred = entries.find((e) => e.sessionId !== currentSessionId && (e.state === "blocked" || e.state === "done"));
		if (preferred) return preferred;
		return entries.find((e) => e.sessionId !== currentSessionId) ?? entries[0] ?? null;
	}

	public windowTitlePrefix(): string {
		const { blocked, working, done } = this.summary();
		if (blocked > 0) return `[Needs attention (${blocked})] `;
		if (working > 0) return `[Working (${working})] `;
		if (done > 0) return `[Done (${done})] `;
		return "";
	}

	public dispose(): void {
		if (this.ackTimer) {
			clearTimeout(this.ackTimer);
			this.ackTimer = null;
		}
	}
}
