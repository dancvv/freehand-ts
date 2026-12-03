import { parseReviewPatch, type ReviewHunk, type ReviewLine } from "./review-patch.js";
import type { ReviewComment, ReviewTurn, TurnReview, WorkbenchBridge } from "./workbench-protocol.js";

type SelectedRange = Omit<ReviewComment, "text">;
type ChangedLine = Extract<ReviewLine, { kind: "added" | "removed" }>;
type RangeAnchor = { readonly hunk: ReviewHunk; readonly line: ChangedLine };

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.textContent = text;
	if (className) node.className = className;
	return node;
}

function button(text: string): HTMLButtonElement {
	const node = element("button", text, "outline");
	node.type = "button";
	return node;
}

function unavailable(state: ReviewTurn["state"]): string {
	switch (state) {
		case "ready": return "";
		case "no-bash": return "This turn did not run Bash.";
		case "incomplete": return "This turn has no completed end snapshot.";
		case "unknown": return "This checkpoint does not record whether Bash ran.";
	}
}

export class ReviewPanel {
	private readonly select = element("select");
	private readonly status = element("p", "", "workbench-status");
	private readonly snapshotWarning = element("p", "", "workbench-status");
	private readonly body = element("div", "", "review-patch");
	private readonly editor = element("form", "", "review-comment");
	private readonly location = element("label");
	private readonly comment = element("textarea");
	private readonly add = button("Add comment to draft");
	private sessionId: string | null = null;
	private running = false;
	private commit: string | null = null;
	private requestId = 0;
	private turnListRequestId = 0;
	private selected: SelectedRange | null = null;
	private anchor: RangeAnchor | null = null;
	private highlighted: HTMLButtonElement[] = [];

	public constructor(panel: HTMLElement, private readonly bridge: WorkbenchBridge, addComment: (comment: ReviewComment) => void) {
		this.select.setAttribute("aria-label", "Turn to review");
		this.select.addEventListener("change", () => this.selectTurn(this.select.value || null));
		this.status.setAttribute("role", "status");
		this.snapshotWarning.setAttribute("role", "status");
		this.snapshotWarning.hidden = true;
		this.comment.setAttribute("aria-label", "Inline review comment");
		this.comment.rows = 2;
		this.comment.maxLength = 20_000;
		this.comment.addEventListener("input", () => { this.add.disabled = !this.comment.value.trim(); });
		this.add.type = "submit";
		this.editor.addEventListener("submit", (event) => {
			event.preventDefault();
			const text = this.comment.value.trim();
			if (!this.selected || !text) return;
			addComment({ ...this.selected, text });
			this.resetSelection();
		});
		this.editor.append(this.location, this.comment, this.add);
		panel.append(this.select, this.snapshotWarning, this.status, this.body, this.editor);
		this.resetSelection();
		this.select.replaceChildren(new Option("Choose a turn", ""));
		this.select.disabled = true;
	}

	public setContext(sessionId: string | null, running: boolean): void {
		if (sessionId === this.sessionId && running === this.running) return;
		const changed = sessionId !== this.sessionId;
		this.sessionId = sessionId;
		this.running = running;
		if (changed) this.selectTurn(null);
		else if (this.commit) this.selectTurn(this.commit);
		else this.showPrompt();
		void this.loadTurns();
	}

	public selectTurn(commit: string | null): void {
		this.commit = commit;
		this.select.value = commit ?? "";
		++this.requestId;
		this.body.replaceChildren();
		this.resetSelection();
		if (this.sessionId && commit) void this.loadDiff(this.sessionId, commit, this.requestId);
		else this.showPrompt();
	}

	private showPrompt(): void {
		this.status.textContent = !this.sessionId ? "" : this.running ? "The current turn is still running." : "Choose a turn to review its changes.";
	}

	private async loadTurns(): Promise<void> {
		const requestId = ++this.turnListRequestId;
		this.select.replaceChildren(new Option("Choose a turn", ""));
		this.select.disabled = true;
		this.snapshotWarning.hidden = true;
		if (!this.sessionId) return;
		const response = await this.bridge.reviewTurns(this.sessionId);
		if (requestId !== this.turnListRequestId) return;
		if (!response.ok) {
			if (!this.commit) this.status.textContent = response.error;
			return;
		}
		const { turns, disabledReason } = response.data;
		this.snapshotWarning.textContent = disabledReason;
		this.snapshotWarning.hidden = !disabledReason;
		for (const [index, turn] of turns.entries()) {
			const label = turn.label.replace(/\s+/g, " ").trim();
			const number = turns.length - index;
			this.select.append(new Option(`Turn ${number}${label ? ` · ${label}` : ""}`, turn.commit));
		}
		this.select.value = this.commit ?? "";
		this.select.disabled = !turns.length;
		if (!turns.length && !this.running && !this.commit) this.status.textContent = disabledReason ? "" : "No saved turn checkpoints.";
	}

	private async loadDiff(sessionId: string, commit: string, requestId: number): Promise<void> {
		this.status.textContent = "Loading changes…";
		const response = await this.bridge.reviewDiff(sessionId, commit);
		if (requestId !== this.requestId) return;
		if (!response.ok) {
			this.status.textContent = response.error;
			return;
		}
		const review = response.data;
		if (review.kind === "unavailable") {
			this.status.textContent = unavailable(review.turn.state);
			return;
		}
		this.showDiff(review, sessionId, requestId);
	}

	private showDiff(review: Extract<TurnReview, { kind: "ready" }>, sessionId: string, requestId: number): void {
		const { diff, turn } = review;
		const parsed = parseReviewPatch(diff.patch, diff.cut);
		const files = new Map(diff.files.map((stat) => [stat.path, stat]));
		const paths = new Set([...files.keys(), ...parsed.map((file) => file.path)]);
		const fileCount = paths.size;
		if (!fileCount) {
			this.status.textContent = "No file changes during this turn.";
			return;
		}
		this.status.textContent = `${fileCount} changed ${fileCount === 1 ? "file" : "files"} during this turn.`;
		if (diff.cut) this.body.append(element("p", "The displayed patch is shortened. All changed files are listed.", "workbench-status"));
		if (turn.canUndo && !this.running) this.body.append(this.undoControl(turn.commit, sessionId, requestId));
		const hunksByPath = new Map(parsed.map((file) => [file.path, file.hunks]));
		for (const path of paths) {
			const stat = files.get(path);
			const hunks = hunksByPath.get(path) ?? [];
			const details = element("details", "", "review-file");
			const summary = element("summary", path);
			if (stat) summary.append(element("span", stat.binary ? " · Binary" : ` · +${stat.added} −${stat.deleted}`, "workbench-status"));
			details.append(summary);
			const lines = element("div", "", "review-lines");
			const renderLines = () => {
				if (lines.childElementCount) return;
				if (!hunks.length) lines.append(element("p", "No text lines available for review.", "workbench-status"));
				else for (const hunk of hunks) this.appendHunk(lines, path, hunk);
			};
			details.append(lines);
			details.addEventListener("toggle", () => { if (details.open) renderLines(); });
			if (fileCount === 1) {
				details.open = true;
				renderLines();
			}
			this.body.append(details);
		}
	}

	private undoControl(commit: string, sessionId: string, requestId: number): HTMLElement {
		const controls = element("div", "", "workbench-tools");
		const undo = button("Undo this turn’s file changes");
		const confirm = button("Confirm undo");
		const cancel = button("Cancel");
		confirm.hidden = cancel.hidden = true;
		controls.append(undo, confirm, cancel);
		undo.addEventListener("click", () => {
			undo.hidden = true;
			confirm.hidden = cancel.hidden = false;
			this.status.textContent = "Undo restores the listed files. It checks for overlapping sessions and newer edits first.";
			cancel.focus();
		});
		cancel.addEventListener("click", () => {
			undo.hidden = false;
			confirm.hidden = cancel.hidden = true;
			undo.focus();
			this.status.textContent = "Undo canceled.";
		});
		confirm.addEventListener("click", async () => {
			confirm.disabled = cancel.disabled = true;
			const response = await this.bridge.reviewUndo(sessionId, commit);
			if (this.requestId !== requestId) return;
			if (response.ok) {
				this.selectTurn(null);
				this.status.textContent = "This turn’s file changes were undone.";
				void this.loadTurns();
			} else {
				confirm.disabled = cancel.disabled = false;
				this.status.textContent = response.error;
			}
		});
		return controls;
	}

	private appendHunk(parent: HTMLElement, path: string, hunk: ReviewHunk): void {
		const fragment = document.createDocumentFragment();
		fragment.append(element("div", hunk.header, "review-hunk"));
		const rowButtons = new Map<ChangedLine, HTMLButtonElement>();
		for (const line of hunk.lines) {
			if (line.kind === "note" || line.kind === "context") {
				const prefix = line.kind === "context" ? `${line.oldLine} ${line.newLine}  ` : "";
				fragment.append(element("div", prefix + line.text, "review-context"));
				continue;
			}
			const row = element("button", `${line.number} ${line.kind === "added" ? "+" : "−"} ${line.text}`, `review-line ${line.kind}`);
			row.type = "button";
			row.setAttribute("aria-pressed", "false");
			row.title = "Select a changed line. Shift-click to select a range.";
			row.addEventListener("click", (event) => {
				let start = line.number;
				let end = line.number;
				const anchor = this.anchor;
				if (event.shiftKey && anchor?.hunk === hunk && anchor.line.kind === line.kind) {
					const low = Math.min(anchor.line.number, line.number);
					const high = Math.max(anchor.line.number, line.number);
					const count = [...rowButtons.keys()].filter((candidate) => candidate.kind === line.kind && candidate.number >= low && candidate.number <= high).length;
					if (count === high - low + 1) [start, end] = [low, high];
				}
				this.clearHighlight();
				for (const [candidate, control] of rowButtons) {
					if (candidate.kind === line.kind && candidate.number >= start && candidate.number <= end) this.highlighted.push(control);
				}
				for (const control of this.highlighted) control.setAttribute("aria-pressed", "true");
				this.anchor = { hunk, line };
				this.selected = { path, side: line.kind === "added" ? "new" : "old", startLine: start, endLine: end };
				this.location.textContent = `${path} · ${this.selected.side === "new" ? "New" : "Old"} line ${start === end ? start : `${start}–${end}`}`;
				row.after(this.editor);
				this.editor.hidden = false;
			});
			rowButtons.set(line, row);
			fragment.append(row);
		}
		parent.append(fragment);
	}

	private clearHighlight(): void {
		for (const row of this.highlighted) row.setAttribute("aria-pressed", "false");
		this.highlighted = [];
	}

	private resetSelection(): void {
		this.clearHighlight();
		this.anchor = this.selected = null;
		this.editor.hidden = true;
		this.comment.value = "";
		this.add.disabled = true;
	}
}
