import type { Entry, FollowUp, HistoryPreview } from "./protocol.js";

export class TurnActivity {
	private readonly queue = element("div", "", "turn-queue");
	private readonly history = element("dialog", "", "settings-dialog turn-history");
	private readonly historyTitle = element("h2");
	private readonly historyBody = element("div", "", "settings-fields");

	public constructor(composer: HTMLFormElement) {
		this.queue.hidden = true;
		this.queue.setAttribute("aria-label", "Pending messages");
		composer.prepend(this.queue);
		this.historyTitle.id = "turn-history-title";
		this.history.setAttribute("aria-labelledby", this.historyTitle.id);
		const close = control("Close history", () => this.history.close());
		const header = element("header", "", "settings-header");
		const form = element("form");
		form.addEventListener("submit", (event) => event.preventDefault());
		header.append(this.historyTitle, close);
		form.append(header, this.historyBody);
		this.history.append(form);
		document.body.append(this.history);
	}

	public showFollowUps(
		active: boolean,
		items: readonly FollowUp[],
		restore: (id: string) => void,
		dismiss?: (id: string) => void,
		extra?: {
			readonly promote?: (id: string) => void;
			readonly edit?: (item: FollowUp) => void;
			readonly resume?: () => void;
		},
	): void {
		this.queue.hidden = !active && !items.length;
		this.queue.replaceChildren();
		const resumablePaused = !active && items.some((item) => item.state === "draft");
		if (active || resumablePaused) {
			const header = element("div", "", "turn-queue-header");
			const note = element(
				"span",
				active
					? items.length > 0
						? `${items.length} queued · Enter steers, ⌘/Ctrl+Enter queues`
						: "Turn running · Enter steers, ⌘/Ctrl+Enter queues next turn"
					: "Paused follow-up messages",
				"note",
			);
			header.append(note);
			if (resumablePaused && extra?.resume) {
				const resumeBtn = element("button", "Resume queue", "primary");
				resumeBtn.type = "button";
				resumeBtn.id = "resume-queue-btn";
				resumeBtn.addEventListener("click", () => extra.resume?.());
				header.append(resumeBtn);
			}
			this.queue.append(header);
		}
		let nextIdx = 0;
		for (const item of items) {
			const row = element("div", "", "turn-queue-item");
			row.dataset.followUpId = item.id;
			row.dataset.followUpState = item.state;
			if (item.origin) row.dataset.followUpOrigin = item.origin;
			const isActiveQueued = item.state === "queued" || item.state === "next";
			const isStarted = item.state === "started";
			const isUnconfirmed = item.state === "unconfirmed";
			if (item.state === "next") nextIdx += 1;

			const badgeLabel =
				item.state === "next"
					? "Queued for next turn"
					: item.state === "queued"
						? "Waiting to send in this turn"
						: isStarted
							? "Started before exit (unsettled) · Check history"
							: isUnconfirmed
								? "Delivery unconfirmed · Check history"
								: item.reason === "paused"
									? "Paused after failure"
									: item.reason === "closed-window"
										? "Saved from closed window"
										: item.origin === "next-turn" && item.reason === "stopped"
											? "Not sent · Queued for next turn before exit"
											: item.reason === "stopped"
												? "Paused · Unsent draft"
												: "Unsent draft";

			const head = element("div", "", "turn-queue-item-head");
			head.append(element("span", badgeLabel, "turn-queue-badge"));
			const actions = element("div", "", "turn-queue-actions");
			if (active && item.state === "next" && extra?.promote) {
				actions.append(control("Send now", () => extra.promote?.(item.id), "outline"));
			}
			if ((isActiveQueued || item.state === "draft") && extra?.edit) {
				actions.append(control("Edit", () => extra.edit?.(item), "quiet"));
			}
			const restoreLabel = isActiveQueued
				? "Take back"
				: isStarted || isUnconfirmed
					? "Restore to draft"
					: "Restore draft";
			actions.append(control(restoreLabel, () => restore(item.id), "outline"));
			if (dismiss) {
				if (isStarted || isUnconfirmed) {
					actions.append(control("Dismiss", () => dismiss(item.id), "outline"));
				} else {
					const del = control("×", () => dismiss(item.id), "quiet icon-button");
					del.setAttribute("aria-label", "Remove queued message");
					del.title = "Remove";
					actions.append(del);
				}
			}
			head.append(actions);

			const previewParts = [
				item.text,
				...(item.content?.images ?? []).map((image) => `[Image: ${image.name}]`),
				...(item.content?.files ?? []).map((file) => `[File: ${file.name}]`),
			].filter(Boolean);
			row.append(head, element("p", previewParts.join("\n"), "turn-queue-body message-text"));
			this.queue.append(row);
		}
	}

	public failure(text: string, latest = false, retry?: () => void): HTMLElement {
		const entry = element("article", "", "turn-failure");
		entry.append(element("p", text, "message-text"));
		if (latest) entry.setAttribute("role", "alert");
		if (retry) {
			entry.append(control("Continue failed request", retry), element("p", "Continue from this failed request. The model can use saved results and request new commands.", "note"));
		} else if (latest) {
			entry.append(element("p", "This request can’t be resumed. You can send a new message.", "note"));
		}
		return entry;
	}

	public showHistory(preview: HistoryPreview, present: (entry: Entry) => HTMLElement): void {
		this.historyTitle.textContent = preview.title;
		this.historyBody.replaceChildren(element("p", "Read-only history. The active turn continues in its session.", "note"),
			...preview.entries.map(present));
		if (!this.history.open) this.history.showModal();
	}
}

function control(text: string, activate: () => void, className = "outline") {
	const button = element("button", text, className);
	button.type = "button";
	button.addEventListener("click", activate);
	return button;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
	const result = document.createElement(tag);
	result.textContent = text;
	result.className = className;
	return result;
}
