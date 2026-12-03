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

	public showFollowUps(active: boolean, items: readonly FollowUp[], restore: (id: string) => void): void {
		this.queue.hidden = !active && !items.length;
		this.queue.replaceChildren();
		if (active) {
			this.queue.append(element("p", "Add a message to the current turn. Unsent messages stay available as drafts.", "note"));
		}
		for (const item of items) {
			const row = element("div", "", "turn-queue-item");
			const queued = item.state !== "draft";
			row.append(element("span", item.state === "next" ? "Queued for next turn" : queued ? "Waiting to send in this turn" : "Unsent draft", "note"),
				element("p", [item.text, ...(item.content?.images ?? []).map((image) => `[Image: ${image.name}]`)].filter(Boolean).join("\n"), "message-text"), control(queued ? "Take back" : "Restore draft", () => restore(item.id)));
			this.queue.append(row);
		}
	}

	public failure(text: string, latest = false, retry?: () => void): HTMLElement {
		const entry = element("article", "", "turn-failure");
		entry.append(element("p", text, "message-text"));
		if (latest) entry.setAttribute("role", "alert");
		if (retry) {
			entry.append(control("Try again", retry), element("p", "Continue from this failed request. The model can use saved results and request new commands.", "note"));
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

function control(text: string, activate: () => void) {
	const button = element("button", text, "outline");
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
