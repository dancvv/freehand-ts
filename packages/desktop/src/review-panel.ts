import { button, el as element } from "./dom.js";
import { t } from "./i18n.js";
import { parseReviewPatch, type ReviewHunk, type ReviewLine } from "./review-patch.js";
import type { ReviewComment, ReviewTurn, TurnReview, WorkbenchBridge } from "./workbench-protocol.js";

type SelectedRange = Omit<ReviewComment, "text">;
type ChangedLine = Extract<ReviewLine, { kind: "added" | "removed" }>;
type RangeAnchor = { readonly hunk: ReviewHunk; readonly line: ChangedLine };
type DiffViewMode = "unified" | "split";

const DIFF_VIEW_KEY = "freehand.review.viewMode";
const DIFF_WRAP_KEY = "freehand.review.wrap";

interface SplitDiffPair {
	readonly left: ReviewLine | null;
	readonly right: ReviewLine | null;
}

function pairHunkForSplit(lines: readonly ReviewLine[]): SplitDiffPair[] {
	const pairs: SplitDiffPair[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		if (line.kind === "context" || line.kind === "note") {
			pairs.push({ left: line, right: line });
			i += 1;
			continue;
		}
		const removed: ChangedLine[] = [];
		const added: ChangedLine[] = [];
		while (i < lines.length && lines[i]!.kind === "removed") {
			removed.push(lines[i]! as ChangedLine);
			i += 1;
		}
		while (i < lines.length && lines[i]!.kind === "added") {
			added.push(lines[i]! as ChangedLine);
			i += 1;
		}
		const max = Math.max(removed.length, added.length);
		for (let k = 0; k < max; k += 1) {
			pairs.push({ left: removed[k] ?? null, right: added[k] ?? null });
		}
	}
	return pairs;
}

function lineGutter(oldLine: number | null, newLine: number | null, sign: string): string {
	return [oldLine, newLine].map(value => String(value ?? "").padStart(3)).join(" ") + " " + sign;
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
	private readonly toolbar = element("div", "", "review-toolbar");
	private readonly select = element("select");
	private readonly unifiedBtn = element("button", "Unified", "quiet");
	private readonly splitBtn = element("button", "Side by side", "quiet");
	private readonly wrapBtn = element("button", "Wrap", "quiet");
	private readonly foldBtn = element("button", "Expand all", "quiet");
	private readonly status = element("p", "", "workbench-status");
	private readonly snapshotWarning = element("p", "", "workbench-status");
	private readonly body = element("div", "", "review-patch");
	private readonly editor = element("form", "", "review-comment");
	private readonly location = element("label");
	private readonly comment = element("textarea");
	private readonly add = button("Add comment to draft");
	private viewMode: DiffViewMode = localStorage.getItem(DIFF_VIEW_KEY) === "split" ? "split" : "unified";
	private wrapLines = localStorage.getItem(DIFF_WRAP_KEY) !== "false";
	private lastReview: { readonly review: Extract<TurnReview, { kind: "ready" }>; readonly sessionId: string; readonly requestId: number } | null = null;
	private readonly commentCounts = new Map<string, number>();
	private readonly commentBadges = new Map<string, HTMLElement>();
	private sessionId: string | null = null;
	private running = false;
	private visible = false;
	private latestReady: string | null = null;
	private commit: string | null = null;
	private requestId = 0;
	private turnListRequestId = 0;
	private selected: SelectedRange | null = null;
	private anchor: RangeAnchor | null = null;
	private highlighted: HTMLButtonElement[] = [];

	public constructor(
		panel: HTMLElement,
		private readonly bridge: WorkbenchBridge,
		addComment: (comment: ReviewComment) => void,
		private readonly onOpenInEditor?: (path: string, line: number) => void,
	) {
		this.select.setAttribute("aria-label", "Turn to review");
		this.select.addEventListener("change", () => this.selectTurn(this.select.value || null));

		const viewGroup = element("div", "", "review-view-group");
		viewGroup.setAttribute("role", "group");
		viewGroup.setAttribute("aria-label", "Diff layout");
		this.unifiedBtn.type = "button";
		this.unifiedBtn.dataset.reviewView = "unified";
		this.splitBtn.type = "button";
		this.splitBtn.dataset.reviewView = "split";
		this.unifiedBtn.addEventListener("click", () => this.setViewMode("unified"));
		this.splitBtn.addEventListener("click", () => this.setViewMode("split"));
		viewGroup.append(this.unifiedBtn, this.splitBtn);

		this.wrapBtn.type = "button";
		this.wrapBtn.dataset.reviewWrap = "true";
		this.wrapBtn.addEventListener("click", () => {
			this.wrapLines = !this.wrapLines;
			localStorage.setItem(DIFF_WRAP_KEY, String(this.wrapLines));
			this.syncToolbarState();
		});

		this.foldBtn.type = "button";
		this.foldBtn.dataset.reviewFold = "true";
		this.foldBtn.addEventListener("click", () => this.toggleAllFiles());

		this.toolbar.append(this.select, viewGroup, this.wrapBtn, this.foldBtn);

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
			const commentedPath = this.selected.path;
			addComment({ ...this.selected, text });
			const nextCount = (this.commentCounts.get(commentedPath) ?? 0) + 1;
			this.commentCounts.set(commentedPath, nextCount);
			const badge = this.commentBadges.get(commentedPath);
			if (badge) {
				badge.textContent = `${nextCount} ${nextCount === 1 ? "comment" : "comments"}`;
				badge.hidden = false;
			}
			this.resetSelection();
		});
		this.editor.append(this.location, this.comment, this.add);
		panel.append(this.toolbar, this.snapshotWarning, this.status, this.body, this.editor);
		this.syncToolbarState();
		this.resetSelection();
		this.select.replaceChildren(new Option("Choose a turn", ""));
		this.select.disabled = true;
	}

	private setViewMode(mode: DiffViewMode): void {
		if (this.viewMode === mode) return;
		this.viewMode = mode;
		localStorage.setItem(DIFF_VIEW_KEY, mode);
		this.syncToolbarState();
		if (this.lastReview) {
			const openPaths = new Set(
				Array.from(this.body.querySelectorAll<HTMLDetailsElement>("details.review-file[open]"))
					.map((d) => d.dataset.reviewFile)
					.filter((p): p is string => Boolean(p)),
			);
			this.body.replaceChildren();
			this.resetSelection();
			this.showDiff(this.lastReview.review, this.lastReview.sessionId, this.lastReview.requestId, openPaths);
		}
	}

	private syncToolbarState(): void {
		this.unifiedBtn.setAttribute("aria-pressed", String(this.viewMode === "unified"));
		this.splitBtn.setAttribute("aria-pressed", String(this.viewMode === "split"));
		this.wrapBtn.setAttribute("aria-pressed", String(this.wrapLines));
		this.body.classList.toggle("is-nowrap", !this.wrapLines);
		this.body.classList.toggle("is-split-diff", this.viewMode === "split");
		this.syncFoldLabel();
	}

	private syncFoldLabel(): void {
		const files = Array.from(this.body.querySelectorAll<HTMLDetailsElement>("details.review-file"));
		this.foldBtn.hidden = files.length <= 1;
		if (files.length <= 1) return;
		const allOpen = files.every((d) => d.open);
		this.foldBtn.textContent = allOpen ? "Collapse all" : "Expand all";
	}

	private toggleAllFiles(): void {
		const files = Array.from(this.body.querySelectorAll<HTMLDetailsElement>("details.review-file"));
		if (files.length === 0) return;
		const shouldOpen = !files.every((d) => d.open);
		for (const d of files) {
			d.open = shouldOpen;
		}
		this.syncFoldLabel();
	}

	public setContext(sessionId: string | null, running: boolean): void {
		if (sessionId === this.sessionId && running === this.running) return;
		const changed = sessionId !== this.sessionId;
		this.sessionId = sessionId;
		this.running = running;
		if (changed) {
			this.latestReady = null;
			this.selectTurn(null);
		}
		else if (this.commit) this.selectTurn(this.commit);
		else this.showPrompt();
		void this.loadTurns();
	}

	public setVisible(visible: boolean): void {
		if (this.visible === visible) return;
		this.visible = visible;
		if (visible && !this.commit && this.latestReady) this.selectTurn(this.latestReady);
	}

	public selectTurn(commit: string | null): void {
		this.commit = commit;
		this.select.value = commit ?? "";
		++this.requestId;
		this.lastReview = null;
		this.commentCounts.clear();
		this.commentBadges.clear();
		this.body.replaceChildren();
		this.resetSelection();
		this.syncFoldLabel();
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
		this.latestReady = turns.find(turn => turn.state === "ready")?.commit ?? null;
		if (this.visible && !this.commit && this.latestReady) this.selectTurn(this.latestReady);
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

	private showDiff(
		review: Extract<TurnReview, { kind: "ready" }>,
		sessionId: string,
		requestId: number,
		preserveOpenPaths?: ReadonlySet<string>,
	): void {
		this.lastReview = { review, sessionId, requestId };
		this.commentBadges.clear();
		const { diff, turn } = review;
		const parsed = parseReviewPatch(diff.patch, diff.cut);
		const files = new Map(diff.files.map((stat) => [stat.path, stat]));
		const paths = new Set([...files.keys(), ...parsed.map((file) => file.path)]);
		const fileCount = paths.size;
		if (!fileCount) {
			this.status.textContent = "No file changes during this turn.";
			this.syncFoldLabel();
			return;
		}
		this.status.textContent = `${fileCount} changed ${fileCount === 1 ? "file" : "files"} during this turn.`;
		if (diff.cut) this.body.append(element("p", "The displayed patch is shortened. All changed files are listed.", "workbench-status"));
		if (review.overlapReason) {
			this.body.append(element("p", review.overlapReason, "workbench-status"));
		}
		const hunksByPath = new Map(parsed.map((file) => [file.path, file.hunks]));
		let firstFile = true;
		for (const path of paths) {
			const stat = files.get(path);
			const hunks = hunksByPath.get(path) ?? [];
			const details = element("details", "", "review-file");
			details.dataset.reviewFile = path;
			const summary = element("summary", path);
			if (stat) summary.append(element("span", stat.binary ? " · Binary" : ` · +${stat.added} −${stat.deleted}`, "workbench-status"));
			const count = this.commentCounts.get(path) ?? 0;
			const commentBadge = element("span", count > 0 ? `${count} ${count === 1 ? "comment" : "comments"}` : "", "review-comment-badge");
			commentBadge.hidden = count === 0;
			this.commentBadges.set(path, commentBadge);
			summary.append(commentBadge);
			if (this.onOpenInEditor) {
				const openEditorBtn = element("button", t("Open in editor", "在编辑器中打开"), "quiet review-open-editor");
				openEditorBtn.type = "button";
				openEditorBtn.dataset.reviewOpenEditor = path;
				openEditorBtn.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					const selectedLine = this.selected?.path === path ? this.selected.startLine : null;
					const allLines = hunks.flatMap((h) => h.lines);
					const addedLine = allLines.find((l) => l.kind === "added");
					const contextLine = allLines.find((l) => l.kind === "context");
					const firstChangedLine = addedLine && addedLine.kind === "added"
						? addedLine.number
						: contextLine && contextLine.kind === "context"
							? contextLine.newLine
							: 1;
					this.onOpenInEditor?.(path, selectedLine ?? firstChangedLine);
				});
				summary.append(openEditorBtn);
			}
			details.append(summary);
			const lines = element("div", "", "review-lines");
			const renderLines = () => {
				if (lines.childElementCount) return;
				if (!hunks.length) lines.append(element("p", "No text lines available for review.", "workbench-status"));
				else for (const hunk of hunks) this.appendHunk(lines, path, hunk);
			};
			details.append(lines);
			details.addEventListener("toggle", () => {
				if (details.open) renderLines();
				this.syncFoldLabel();
			});
			const shouldOpen = preserveOpenPaths ? preserveOpenPaths.has(path) : firstFile;
			if (firstFile) firstFile = false;
			if (shouldOpen) {
				details.open = true;
				renderLines();
			}
			this.body.append(details);
		}
		this.syncFoldLabel();
		if (turn.canUndo && !this.running && !review.overlapReason) {
			this.body.append(this.undoControl(turn.commit, sessionId, requestId));
		}
	}

	private undoControl(commit: string, sessionId: string, requestId: number): HTMLElement {
		const controls = element("div", "", "workbench-tools");
		const undo = button("Undo this turn’s file changes");
		const confirm = button("Confirm undo");
		const cancel = button("Cancel");
		confirm.hidden = cancel.hidden = true;
		controls.append(undo, confirm, cancel);
		let previewToken: string | undefined;
		let hasConflicts = false;

		const loadUndoPreview = async (prefix?: string) => {
			undo.hidden = true;
			confirm.hidden = cancel.hidden = false;
			confirm.disabled = true;
			cancel.disabled = false;
			this.status.textContent = prefix ? `${prefix} Checking current files…` : "Checking current files…";
			const previewRes = await this.bridge.reviewUndoPreview(sessionId, commit);
			if (this.requestId !== requestId) return;
			if (!previewRes.ok) {
				undo.hidden = false;
				confirm.hidden = cancel.hidden = true;
				this.status.textContent = previewRes.error;
				return;
			}
			const preview = previewRes.data;
			if (!preview || preview.files.length === 0) {
				undo.hidden = false;
				confirm.hidden = cancel.hidden = true;
				this.status.textContent = "No file changes to undo for this turn.";
				return;
			}
			previewToken = preview.token;
			hasConflicts = preview.conflicts.length > 0;
			confirm.textContent = hasConflicts ? "Revert anyway" : "Confirm undo";
			confirm.classList.toggle("danger", hasConflicts);
			confirm.disabled = false;
			if (hasConflicts) {
				const listed = preview.conflicts.slice(0, 5).join(", ") +
					(preview.conflicts.length > 5 ? ` and ${preview.conflicts.length - 5} more` : "");
				const conflictText =
					`${listed} changed after this turn in the same places. Reverting replaces those changes; you can put them back afterwards.`;
				this.status.textContent = prefix ? `${prefix} ${conflictText}` : conflictText;
			} else if (preview.files.some((file) => file.kept)) {
				const keptText = "Undo reverts only this turn’s lines and keeps your later edits in other lines.";
				this.status.textContent = prefix ? `${prefix} ${keptText}` : keptText;
			} else {
				const cleanText = "Undo restores the listed files. It checks for overlapping sessions and newer edits first.";
				this.status.textContent = prefix ? `${prefix} ${cleanText}` : cleanText;
			}
			cancel.focus();
		};

		undo.addEventListener("click", () => {
			void loadUndoPreview();
		});
		cancel.addEventListener("click", () => {
			undo.hidden = false;
			confirm.hidden = cancel.hidden = true;
			confirm.classList.remove("danger");
			confirm.textContent = "Confirm undo";
			previewToken = undefined;
			hasConflicts = false;
			undo.focus();
			this.status.textContent = "Undo canceled.";
		});
		confirm.addEventListener("click", async () => {
			confirm.disabled = cancel.disabled = true;
			const response = await this.bridge.reviewUndo(sessionId, commit, {
				...(hasConflicts ? { force: true } : {}),
				...(previewToken ? { expectedPreviewToken: previewToken } : {}),
			});
			if (this.requestId !== requestId) return;
			if (response.ok) {
				const overwritten = response.data.overwritten;
				this.selectTurn(null);
				if (overwritten.length > 0) {
					const putBack = button("Put them back");
					this.status.replaceChildren(
						element(
							"span",
							`This turn’s file changes were undone; your changes to ${overwritten.length} file${overwritten.length === 1 ? "" : "s"} were replaced. `,
						),
						putBack,
					);
					putBack.addEventListener("click", async () => {
						putBack.disabled = true;
						const restored = await this.bridge.reviewPutBack(sessionId);
						if (restored.ok) {
							this.status.textContent = `Put back ${restored.data.files.length} file${restored.data.files.length === 1 ? "" : "s"}.`;
							void this.loadTurns();
						} else {
							putBack.disabled = false;
							this.status.textContent = restored.error;
						}
					});
				} else {
					this.status.textContent = "This turn’s file changes were undone.";
				}
				void this.loadTurns();
			} else if (/Files changed since the preview|changed after the agent edited/i.test(response.error)) {
				void loadUndoPreview(response.error);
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
		const bindSelect = (line: ChangedLine, control: HTMLButtonElement, anchorHost: HTMLElement) => {
			rowButtons.set(line, control);
			control.addEventListener("click", (event) => {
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
				for (const [candidate, btn] of rowButtons) {
					if (candidate.kind === line.kind && candidate.number >= start && candidate.number <= end) this.highlighted.push(btn);
				}
				for (const btn of this.highlighted) btn.setAttribute("aria-pressed", "true");
				this.anchor = { hunk, line };
				this.selected = { path, side: line.kind === "added" ? "new" : "old", startLine: start, endLine: end };
				this.location.textContent = `${path} · ${this.selected.side === "new" ? "New" : "Old"} line ${start === end ? start : `${start}–${end}`}`;
				anchorHost.after(this.editor);
				this.editor.hidden = false;
				this.comment.focus({ preventScroll: true });
			});
		};

		if (this.viewMode === "split") {
			for (const pair of pairHunkForSplit(hunk.lines)) {
				const splitRow = element("div", "", "review-split-row");
				const makeCell = (sideLine: ReviewLine | null, side: "old" | "new"): HTMLElement => {
					if (!sideLine) return element("div", "", "review-split-empty");
					if (sideLine.kind === "context" || sideLine.kind === "note") {
						const cell = element("div", sideLine.text, "review-context review-split-cell");
						if (sideLine.kind === "context") {
							const num = side === "old" ? sideLine.oldLine : sideLine.newLine;
							cell.dataset.gutter = `${String(num).padStart(3)}  `;
						}
						return cell;
					}
					const added = sideLine.kind === "added";
					const sign = added ? "+" : "−";
					const btn = element("button", sideLine.text, `review-line review-split-cell ${sideLine.kind}`);
					btn.dataset.gutter = `${String(sideLine.number).padStart(3)} ${sign}`;
					btn.setAttribute("aria-label", `${sideLine.number} ${sign} ${sideLine.text}`);
					btn.type = "button";
					btn.setAttribute("aria-pressed", "false");
					btn.title = "Select a changed line. Shift-click to select a range.";
					bindSelect(sideLine, btn, splitRow);
					return btn;
				};
				splitRow.append(makeCell(pair.left, "old"), makeCell(pair.right, "new"));
				fragment.append(splitRow);
			}
			parent.append(fragment);
			return;
		}

		for (const line of hunk.lines) {
			if (line.kind === "note" || line.kind === "context") {
				const context = element("div", line.text, "review-context");
				if (line.kind === "context") context.dataset.gutter = lineGutter(line.oldLine, line.newLine, " ");
				fragment.append(context);
				continue;
			}
			const added = line.kind === "added";
			const sign = added ? "+" : "−";
			const row = element("button", line.text, `review-line ${line.kind}`);
			row.dataset.gutter = lineGutter(added ? null : line.number, added ? line.number : null, sign);
			row.setAttribute("aria-label", `${line.number} ${sign} ${line.text}`);
			row.type = "button";
			row.setAttribute("aria-pressed", "false");
			row.title = "Select a changed line. Shift-click to select a range.";
			bindSelect(line, row, row);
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
