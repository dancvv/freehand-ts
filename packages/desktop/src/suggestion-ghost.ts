import type { ComposerEditor } from "./composer-editor.js";
import type { DesktopBridge, SuggestionResult } from "./protocol.js";

export interface SuggestionViewState {
	readonly sessionId: string | null;
	readonly nextQuestion: boolean;
	readonly turn: string | null;
	readonly busy: boolean;
}

export class SuggestionGhost {
	private sessionId: string | null = null;
	private nextQuestion = false;
	private turn: string | null = null;
	private busy = false;
	private visibleText = "";
	private readonly cached = new Map<string, SuggestionResult>();
	private readonly dismissed = new Set<string>();
	private readonly inflight = new Set<string>();

	public constructor(
		private readonly api: DesktopBridge,
		private readonly prompt: HTMLTextAreaElement,
		private readonly editor: ComposerEditor,
		private readonly container: HTMLElement,
		private readonly textNode: HTMLElement,
	) {
		this.container.addEventListener("mousedown", (event) => {
			event.preventDefault();
			this.prompt.focus();
		});
		this.container.addEventListener("click", () => {
			this.prompt.focus();
		});
		this.prompt.addEventListener("compositionstart", () => {
			this.dismissPendingOrVisible(true);
		});
	}

	private key(sessionId: string, turn: string): string {
		return `${sessionId}:${turn}`;
	}

	private hasDraft(): boolean {
		const content = this.editor.value();
		return Boolean(content.text.length > 0 || content.images.length > 0 || content.comments.length > 0);
	}

	private setGhost(text: string): void {
		this.visibleText = text;
		this.textNode.textContent = text;
		this.container.hidden = !text;
		if (text) {
			this.prompt.setAttribute("aria-describedby", "next-question-text");
		} else if (this.prompt.getAttribute("aria-describedby") === "next-question-text") {
			this.prompt.setAttribute("aria-describedby", "compose-shortcuts");
		}
	}

	private cancelPendingFor(sessionId: string | null, turn: string | null): void {
		if (!sessionId || !turn) return;
		const k = this.key(sessionId, turn);
		if (!this.inflight.has(k)) return;
		this.inflight.delete(k);
		void this.api.suggest({ sessionId, turn, cancel: true });
	}

	private dismissPendingOrVisible(cancelRemote: boolean): void {
		const sid = this.sessionId;
		const turn = this.turn;
		this.setGhost("");
		if (!sid || !turn) return;
		const k = this.key(sid, turn);
		if (cancelRemote) {
			this.dismissed.add(k);
			this.inflight.delete(k);
			this.cached.set(k, { turn, status: "cancelled", text: "" });
			void this.api.suggest({ sessionId: sid, turn, cancel: true });
		}
	}

	public sync(next: SuggestionViewState): void {
		const prevSession = this.sessionId;
		const prevTurn = this.turn;
		if (prevSession !== next.sessionId || prevTurn !== next.turn) {
			// Switching away cancels any pending request, while preserving ready cached results.
			this.cancelPendingFor(prevSession, prevTurn);
		}
		this.sessionId = next.sessionId;
		this.nextQuestion = next.nextQuestion;
		this.turn = next.turn;
		this.busy = next.busy;
		this.evaluate();
	}

	public onDraftChanged(): void {
		if (this.hasDraft()) {
			const sid = this.sessionId;
			const turn = this.turn;
			this.setGhost("");
			if (sid && turn) {
				this.cancelPendingFor(sid, turn);
			}
			return;
		}
		this.evaluate();
	}

	public receive(sessionId: string, result: SuggestionResult): void {
		const k = this.key(sessionId, result.turn);
		this.inflight.delete(k);
		this.cached.set(k, result);
		if (sessionId !== this.sessionId || result.turn !== this.turn) return;
		this.evaluate();
	}

	public handleKeydown(event: KeyboardEvent, composing: boolean): boolean {
		if (!this.visibleText) return false;
		if (composing || event.isComposing || event.keyCode === 229) return false;
		if (event.key === "Escape") {
			event.preventDefault();
			this.dismissPendingOrVisible(true);
			return true;
		}
		if (
			(event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) ||
			(event.key === "ArrowRight" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && this.prompt.value === "")
		) {
			if (this.hasDraft()) return false;
			event.preventDefault();
			const accepted = this.visibleText;
			this.setGhost("");
			// Accepting fills the draft ONLY — never submits!
			this.editor.replaceDraftText(accepted, accepted.length, this.sessionId ?? undefined);
			return true;
		}
		return false;
	}

	private evaluate(): void {
		const sid = this.sessionId;
		const turn = this.turn;
		if (!sid || !turn || !this.nextQuestion || this.busy || this.hasDraft()) {
			this.setGhost("");
			return;
		}
		const k = this.key(sid, turn);
		if (this.dismissed.has(k)) {
			this.setGhost("");
			return;
		}
		const existing = this.cached.get(k);
		if (existing) {
			this.setGhost(existing.status === "ready" ? existing.text : "");
			return;
		}
		if (this.inflight.has(k)) {
			this.setGhost("");
			return;
		}
		this.inflight.add(k);
		this.setGhost("");
		void this.api.suggest({ sessionId: sid, turn }).then((reply) => {
			if (!reply.ok) {
				this.inflight.delete(k);
				return;
			}
			const result = reply.data;
			if (result.status !== "pending") {
				this.inflight.delete(k);
				this.cached.set(k, result);
				if (sid === this.sessionId && turn === this.turn) {
					this.evaluate();
				}
			}
		}).catch(() => {
			this.inflight.delete(k);
		});
	}
}
