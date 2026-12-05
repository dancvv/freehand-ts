import { formatQueueHeaderHint, projectPendingItem, type PendingInput, type PendingPhase } from "@freehandts/host/client-ux";
import type { KeymapScheme } from "./composer-keymap.js";
import type { Entry, FollowUp, HistoryPreview } from "./protocol.js";

function toPendingInput(item: FollowUp): PendingInput {
	if (item.state === "draft") {
		return { id: item.id, state: "draft", origin: item.origin, reason: item.reason };
	}
	return { id: item.id, state: item.state, origin: item.origin };
}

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
			readonly checkHistory?: () => void;
			readonly phase?: PendingPhase;
			readonly scheme?: KeymapScheme;
			readonly isMac?: boolean;
		},
	): void {
		this.queue.hidden = !active && !items.length;
		this.queue.replaceChildren();
		const resumablePaused = !active && items.some((item) => item.state === "draft");
		const hasNeedsCheck = items.some((item) => item.state === "started" || item.state === "unconfirmed");
		const phase: PendingPhase = extra?.phase ?? (active ? "accepting" : "idle");
		const headerHint = formatQueueHeaderHint({
			count: items.length,
			active,
			hasResumable: resumablePaused,
			hasNeedsCheck,
			scheme: extra?.scheme ?? "freehand",
			mac: extra?.isMac ?? false,
		});
		if (active || resumablePaused || hasNeedsCheck) {
			const header = element("div", "", "turn-queue-header");
			const note = element("span", headerHint, "note");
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
		for (const item of items) {
			const projection = projectPendingItem(toPendingInput(item), phase);
			const row = element("div", "", "turn-queue-item");
			row.dataset.followUpId = item.id;
			row.dataset.followUpState = item.state;
			row.dataset.followUpKind = projection.kind;
			if (item.origin) row.dataset.followUpOrigin = item.origin;

			const head = element("div", "", "turn-queue-item-head");
			const meta = element("div", "", "turn-queue-meta");
			meta.append(element("span", projection.label, `turn-queue-badge is-${projection.kind}`));
			if (projection.detail) {
				meta.append(element("span", projection.detail, "turn-queue-detail"));
			}
			head.append(meta);

			const actions = element("div", "", "turn-queue-actions");
			for (const action of projection.actions) {
				if (action === "promote" && extra?.promote) {
					const promoteBtn = control("Move to this turn", () => extra.promote?.(item.id), "outline");
					promoteBtn.dataset.queueAction = "promote";
					actions.append(promoteBtn);
				} else if (action === "edit" && extra?.edit) {
					const editBtn = control("Edit", () => extra.edit?.(item), "quiet");
					editBtn.dataset.queueAction = "edit";
					actions.append(editBtn);
				} else if (action === "history" && extra?.checkHistory) {
					const checkBtn = control("Check history", () => extra.checkHistory?.(), "outline");
					checkBtn.dataset.queueAction = "check-history";
					actions.append(checkBtn);
				} else if (action === "moveToDraft") {
					const withdrawBtn = control("Move to draft", () => restore(item.id), "outline");
					withdrawBtn.dataset.queueAction = "withdraw";
					actions.append(withdrawBtn);
				} else if (action === "dismiss" && dismiss) {
					const dismissBtn = control("Dismiss", () => dismiss(item.id), "outline");
					dismissBtn.dataset.queueAction = "dismiss";
					actions.append(dismissBtn);
				} else if (action === "remove" && dismiss) {
					const del = control("×", () => dismiss(item.id), "quiet icon-button");
					del.dataset.queueAction = "dismiss";
					del.setAttribute("aria-label", "Remove pending message");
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
