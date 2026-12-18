import { button as btn, el, ensureStylesheet, errorMessage } from "./dom.js";
import { t } from "./i18n.js";
import { scopeKey } from "./project-workbench.js";
import { parseReviewPatch } from "./review-patch.js";
import type {
	DesktopBridge,
	ProjectWorkbenchContext,
	ProjectWorkbenchTarget,
	Workspace,
} from "./protocol.js";
import type {
	GitActionInput,
	GitDiffResult,
	GitFileEntry,
	GitPrResult,
	GitPushExpectation,
	GitPushPlanMode,
	GitStatusSnapshot,
} from "./git-workbench-protocol.js";

export type GitSubTab = "changes" | "branches" | "worktrees" | "remotes" | "history";

export interface GitWorkbenchState {
	readonly context: ProjectWorkbenchContext | null;
	readonly hasSession: boolean;
	readonly canStartSession: boolean;
	readonly canInsertDraft: boolean;
	readonly busy: boolean;
}

export interface GitWorkbenchPanelOptions {
	readonly api: DesktopBridge;
	readonly panel: HTMLElement;
	readonly insertPath: (path: string, target: ProjectWorkbenchTarget) => boolean;
	readonly onNewSession: () => void;
	readonly onBackToDraft: () => void;
	readonly onReviewChanges?: () => void;
	readonly onOpenInEditor?: (target: ProjectWorkbenchTarget, path: string, line?: number) => void;
	readonly onWorkspaceChanged: (workspace: Workspace) => void;
}

interface PendingConfirm {
	readonly title: string;
	readonly detail: string;
	readonly confirmLabel: string;
	readonly danger?: boolean;
	readonly run: () => Promise<void>;
}

function fileStatusCode(file: GitFileEntry): string {
	if (file.untracked) return "??";
	const raw = `${file.index}${file.worktree}`.trim();
	return raw || "M";
}

function syncSummary(status: Extract<GitStatusSnapshot, { repo: true }>): string {
	if (status.ahead > 0 || status.behind > 0) {
		const parts: string[] = [];
		if (status.ahead > 0) parts.push(`↑${status.ahead}`);
		if (status.behind > 0) parts.push(`↓${status.behind}`);
		return parts.join(" ");
	}
	return status.upstream ? "Up to date" : "No upstream";
}

export class GitWorkbenchPanel {
	private readonly api: DesktopBridge;
	private readonly panel: HTMLElement;
	private readonly insertPath: GitWorkbenchPanelOptions["insertPath"];
	private readonly onNewSession: () => void;
	private readonly onBackToDraft: () => void;
	private readonly onReviewChanges?: () => void;
	private readonly onOpenInEditor?: GitWorkbenchPanelOptions["onOpenInEditor"];
	private readonly onWorkspaceChanged: (workspace: Workspace) => void;

	private readonly root = el("div", undefined, "git-panel");
	private readonly header = el("header", undefined, "git-header");
	private readonly bannerSlot = el("div");
	private readonly confirmSlot = el("div");
	private readonly subtabsBar = el("div", undefined, "git-subtabs");
	private readonly body = el("div", undefined, "git-body");

	private state: GitWorkbenchState = {
		context: null,
		hasSession: false,
		canStartSession: false,
		canInsertDraft: false,
		busy: false,
	};
	private currentKey = "none";
	private active = false;
	private loading = false;
	private acting = false;
	private loadSeq = 0;
	private diffSeq = 0;
	private commitSeq = 0;

	private snapshot: GitStatusSnapshot | null = null;
	private subTab: GitSubTab = "changes";
	private chosenPaths = new Set<string>();
	private activeDiffFile: { readonly path: string; readonly staged: boolean; readonly untracked: boolean } | null = null;
	private activeDiffResult: GitDiffResult | null = null;
	private activeDiffError = "";
	private activeCommitHash: string | null = null;
	private activeCommitPatch = "";
	private activeCommitCut = false;
	private branchFilter = "";
	private lastPrResult: GitPrResult | null = null;
	private noticeText = "";
	private errorText = "";
	private pendingConfirm: PendingConfirm | null = null;
	private readonly commitDrafts = new Map<string, string>();

	public constructor(options: GitWorkbenchPanelOptions) {
		ensureStylesheet("git-workbench.css");
		this.api = options.api;
		this.panel = options.panel;
		this.insertPath = options.insertPath;
		this.onNewSession = options.onNewSession;
		this.onBackToDraft = options.onBackToDraft;
		this.onReviewChanges = options.onReviewChanges;
		this.onOpenInEditor = options.onOpenInEditor;
		this.onWorkspaceChanged = options.onWorkspaceChanged;

		this.panel.tabIndex = -1;
		this.subtabsBar.setAttribute("role", "tablist");
		this.subtabsBar.setAttribute("aria-label", "Git sections");
		this.root.append(this.header, this.bannerSlot, this.confirmSlot, this.subtabsBar, this.body);
		this.panel.replaceChildren(this.root);
		this.paint();
	}

	public setActive(active: boolean): void {
		const becameActive = active && !this.active;
		this.active = active;
		if (becameActive && this.state.context) {
			void this.refresh();
		}
	}

	public update(next: GitWorkbenchState): void {
		const nextKey = scopeKey(next.context);
		const changedScope = nextKey !== this.currentKey;
		this.state = next;

		if (changedScope) {
			this.currentKey = nextKey;
			this.loadSeq++;
			this.diffSeq++;
			this.commitSeq++;
			this.snapshot = null;
			this.chosenPaths.clear();
			this.activeDiffFile = null;
			this.activeDiffResult = null;
			this.activeDiffError = "";
			this.activeCommitHash = null;
			this.activeCommitPatch = "";
			this.activeCommitCut = false;
			this.lastPrResult = null;
			this.pendingConfirm = null;
			this.errorText = "";
			this.noticeText = "";
			this.paint();
			if (this.active && next.context) {
				void this.refresh();
			}
			return;
		}
		this.paint();
	}

	public focus(): void {
		const target = this.root.querySelector<HTMLElement>("button:not([disabled]):not([hidden]), input:not([disabled])");
		(target ?? this.panel).focus();
	}

	public dispose(): void {
		this.loadSeq++;
		this.diffSeq++;
		this.commitSeq++;
	}

	public async refresh(): Promise<void> {
		const ctx = this.state.context;
		if (!ctx) {
			this.snapshot = null;
			this.paint();
			return;
		}
		const seq = ++this.loadSeq;
		const key = this.currentKey;
		this.loading = true;
		this.errorText = "";
		this.paint();

		try {
			const reply = await this.api.gitStatus(ctx.target);
			if (seq !== this.loadSeq || key !== this.currentKey) return;
			this.loading = false;
			if (!reply.ok) {
				this.errorText = reply.error;
				this.paint();
				return;
			}
			this.snapshot = reply.data;
			if (reply.data.repo) {
				const validPaths = new Set(reply.data.files.map((f) => f.path));
				for (const existing of [...this.chosenPaths]) {
					if (!validPaths.has(existing)) this.chosenPaths.delete(existing);
				}
				if (this.activeDiffFile && !validPaths.has(this.activeDiffFile.path)) {
					this.activeDiffFile = null;
					this.activeDiffResult = null;
				}
				if (this.subTab === "changes") {
					if (!this.activeDiffFile && reply.data.files.length > 0) {
						const first = reply.data.files[0]!;
						void this.loadFileDiff(first, first.staged && !first.unstaged && !first.untracked);
					} else if (this.activeDiffFile) {
						const matched = reply.data.files.find((f) => f.path === this.activeDiffFile?.path);
						if (matched) {
							void this.loadFileDiff(matched, this.activeDiffFile.staged && matched.staged);
						}
					}
				}
			}
			this.paint();
		} catch (error) {
			if (seq !== this.loadSeq || key !== this.currentKey) return;
			this.loading = false;
			this.errorText = errorMessage(error);
			this.paint();
		}
	}

	private async loadFileDiff(file: GitFileEntry, staged: boolean): Promise<void> {
		const ctx = this.state.context;
		if (!ctx) return;
		const untracked = !staged && file.untracked;
		this.activeDiffFile = { path: file.path, staged, untracked };
		this.activeDiffError = "";
		const seq = ++this.diffSeq;
		const key = this.currentKey;
		if (this.subTab === "changes") this.paint();

		try {
			const reply = await this.api.gitDiff(ctx.target, { path: file.path, staged, untracked });
			if (seq !== this.diffSeq || key !== this.currentKey) return;
			if (!reply.ok) {
				this.activeDiffResult = null;
				this.activeDiffError = reply.error;
			} else {
				this.activeDiffResult = reply.data;
			}
			if (this.subTab === "changes") this.paint();
		} catch (error) {
			if (seq !== this.diffSeq || key !== this.currentKey) return;
			this.activeDiffResult = null;
			this.activeDiffError = errorMessage(error);
			if (this.subTab === "changes") this.paint();
		}
	}

	private async loadCommitDiff(commit: string): Promise<void> {
		const ctx = this.state.context;
		if (!ctx) return;
		this.activeCommitHash = commit;
		this.activeCommitPatch = "Loading commit diff…";
		this.activeCommitCut = false;
		const seq = ++this.commitSeq;
		const key = this.currentKey;
		if (this.subTab === "history") this.paint();

		try {
			const reply = await this.api.gitCommitDiff(ctx.target, commit);
			if (seq !== this.commitSeq || key !== this.currentKey) return;
			if (!reply.ok) {
				this.activeCommitPatch = reply.error;
			} else {
				this.activeCommitPatch = reply.data.patch || "Empty commit diff.";
				this.activeCommitCut = reply.data.cut;
			}
			if (this.subTab === "history") this.paint();
		} catch (error) {
			if (seq !== this.commitSeq || key !== this.currentKey) return;
			this.activeCommitPatch = errorMessage(error);
			if (this.subTab === "history") this.paint();
		}
	}

	private requestConfirm(confirm: PendingConfirm): void {
		this.pendingConfirm = confirm;
		this.errorText = "";
		this.paint();
		const confirmBtn = this.confirmSlot.querySelector<HTMLButtonElement>('[data-git-confirm="yes"]');
		confirmBtn?.focus();
	}

	private async executeAction(action: GitActionInput, successNote?: string): Promise<boolean> {
		const ctx = this.state.context;
		if (!ctx || this.acting) return false;
		this.acting = true;
		this.pendingConfirm = null;
		this.errorText = "";
		this.noticeText = "";
		this.paint();

		try {
			const reply = await this.api.gitAction(ctx.target, action);
			this.acting = false;
			if (!reply.ok) {
				this.errorText = reply.error;
				this.paint();
				return false;
			}
			const data = reply.data;
			if (data.pr) {
				this.lastPrResult = data.pr;
			}
			if (data.conflicted) {
				const filesNote = data.conflictedFiles?.length
					? ` Conflicted files: ${data.conflictedFiles.join(", ")}.`
					: "";
				this.noticeText = `Conflicts detected.${filesNote} Resolve them in your editor, then stage.`;
				this.subTab = "changes";
			} else if (successNote) {
				this.noticeText = successNote;
			} else if (data.output) {
				const lastLine = data.output.trim().split(/\r?\n/).at(-1) ?? "";
				this.noticeText = lastLine.slice(0, 240);
			}
			if (data.workspace) {
				this.onWorkspaceChanged(data.workspace);
				if (this.active && this.state.context) {
					void this.refresh();
				}
				return true;
			}
			await this.refresh();
			return true;
		} catch (error) {
			this.acting = false;
			this.errorText = errorMessage(error);
			this.paint();
			return false;
		}
	}

	private paint(): void {
		this.paintHeader();
		this.paintBanners();
		this.paintConfirmBar();
		this.paintSubtabs();
		this.paintBody();
	}

	private paintHeader(): void {
		const ctx = this.state.context;
		const snap = this.snapshot;
		const identity = el("div", undefined, "git-identity");
		const titleRow = el("div", undefined, "git-title-row");
		titleRow.append(el("h2", "Git & Worktrees"));

		if (snap?.repo) {
			titleRow.append(el("span", snap.branch || "Detached HEAD", "git-pill accent"));
			titleRow.append(el("span", syncSummary(snap), "git-pill"));
			if (snap.isLinkedWorktree) {
				titleRow.append(el("span", "Linked worktree", "git-pill warn"));
			}
		}
		identity.append(titleRow);

		const cwdRow = el("div", undefined, "git-meta-row");
		cwdRow.append(el("span", "Working folder:"), el("code", ctx?.cwd ?? "Unavailable"));
		if (ctx?.cwd) {
			const copyBtn = btn("Copy path", "quiet git-mini-btn");
			copyBtn.addEventListener("click", () => {
				void this.api.copyCode(ctx.cwd);
			});
			cwdRow.append(copyBtn);
		}
		identity.append(cwdRow);

		if (snap?.repo && snap.isLinkedWorktree) {
			const mainRow = el("div", undefined, "git-meta-row");
			mainRow.append(el("span", "Main repository:"), el("code", snap.mainWorktree));
			const backMain = btn("Open main project", "quiet git-mini-btn");
			backMain.disabled = this.acting || this.state.busy;
			backMain.addEventListener("click", () => {
				void this.executeAction({ action: "worktree-open", path: snap.mainWorktree }, "Opened main repository.");
			});
			mainRow.append(backMain);
			identity.append(mainRow);
		}

		const actions = el("div", undefined, "git-header-actions");
		if (!this.state.hasSession && ctx) {
			const newSessionBtn = btn("New session", "primary");
			newSessionBtn.disabled = !this.state.canStartSession || this.acting;
			newSessionBtn.addEventListener("click", () => this.onNewSession());
			actions.append(newSessionBtn);
		}
		const refreshBtn = btn(this.loading ? "Refreshing…" : "Refresh", "outline");
		refreshBtn.disabled = !ctx || this.loading || this.acting || this.state.busy;
		refreshBtn.addEventListener("click", () => void this.refresh());
		const backBtn = btn(this.state.hasSession ? "Back to draft" : "Back to overview", "outline");
		backBtn.addEventListener("click", () => this.onBackToDraft());
		actions.append(refreshBtn, backBtn);

		this.header.replaceChildren(identity, actions);
	}

	private paintBanners(): void {
		const nodes: HTMLElement[] = [];
		if (this.errorText) {
			const alert = el("div", undefined, "git-banner error");
			alert.setAttribute("role", "alert");
			alert.append(el("span", this.errorText));
			const dismiss = btn("Dismiss", "quiet git-mini-btn");
			dismiss.addEventListener("click", () => {
				this.errorText = "";
				this.paint();
			});
			alert.append(dismiss);
			nodes.push(alert);
		}
		if (this.noticeText) {
			const note = el("div", undefined, "git-banner");
			note.setAttribute("role", "status");
			note.append(el("span", this.noticeText));
			const dismiss = btn("Dismiss", "quiet git-mini-btn");
			dismiss.addEventListener("click", () => {
				this.noticeText = "";
				this.paint();
			});
			note.append(dismiss);
			nodes.push(note);
		}
		this.bannerSlot.replaceChildren(...nodes);
	}

	private paintConfirmBar(): void {
		if (!this.pendingConfirm) {
			this.confirmSlot.replaceChildren();
			return;
		}
		const pending = this.pendingConfirm;
		const bar = el("div", undefined, "git-confirm-bar");
		bar.setAttribute("role", "region");
		bar.setAttribute("aria-label", "Confirm Git action");
		const copy = el("div", undefined, "git-confirm-copy");
		copy.append(el("strong", pending.title), el("span", pending.detail));
		const actions = el("div", undefined, "git-confirm-actions");
		const cancelBtn = btn("Cancel", "quiet");
		cancelBtn.dataset.gitConfirm = "cancel";
		cancelBtn.disabled = this.acting;
		cancelBtn.addEventListener("click", () => {
			this.pendingConfirm = null;
			this.paint();
		});
		const yesBtn = btn(pending.confirmLabel, pending.danger ? "outline git-mini-btn danger" : "primary");
		yesBtn.dataset.gitConfirm = "yes";
		yesBtn.disabled = this.acting;
		yesBtn.addEventListener("click", () => void pending.run());
		actions.append(cancelBtn, yesBtn);
		bar.append(copy, actions);
		this.confirmSlot.replaceChildren(bar);
	}

	private paintSubtabs(): void {
		const snap = this.snapshot;
		if (!snap?.repo) {
			this.subtabsBar.hidden = true;
			this.subtabsBar.replaceChildren();
			return;
		}
		this.subtabsBar.hidden = false;
		const tabs: readonly { readonly id: GitSubTab; readonly label: string }[] = [
			{ id: "changes", label: `Changes (${snap.files.length})` },
			{ id: "branches", label: `Branches (${snap.branches.length})` },
			{ id: "worktrees", label: `Worktrees (${snap.worktrees.length})` },
			{ id: "remotes", label: `Remotes & PR (${snap.remotes.length})` },
			{ id: "history", label: `History & Stash (${snap.stashes.length})` },
		];
		this.subtabsBar.replaceChildren(
			...tabs.map((tab) => {
				const button = btn(tab.label, "git-subtab");
				button.setAttribute("role", "tab");
				button.setAttribute("aria-selected", String(this.subTab === tab.id));
				button.dataset.gitTab = tab.id;
				button.addEventListener("click", () => {
					this.subTab = tab.id;
					if (tab.id === "changes" && this.snapshot?.repo && !this.activeDiffFile && this.snapshot.files.length > 0) {
						const first = this.snapshot.files[0]!;
						void this.loadFileDiff(first, first.staged && !first.unstaged && !first.untracked);
						return;
					}
					this.paint();
				});
				return button;
			}),
		);
	}

	private paintBody(): void {
		const ctx = this.state.context;
		if (!ctx) {
			this.body.replaceChildren(el("p", "Choose a project folder or open a session to inspect Git and worktrees.", "git-empty-copy"));
			return;
		}
		if (this.loading && !this.snapshot) {
			this.body.replaceChildren(el("p", "Loading Git status…", "git-empty-copy"));
			return;
		}
		if (!this.snapshot) {
			this.body.replaceChildren(el("p", "Click Refresh to inspect Git status for this folder.", "git-empty-copy"));
			return;
		}
		if (!this.snapshot.repo) {
			this.body.replaceChildren(
				el("div", this.snapshot.reason ?? "This folder is not a Git repository.", "git-card git-empty-copy"),
			);
			return;
		}
		const snap = this.snapshot;
		switch (this.subTab) {
			case "changes":
				this.paintChanges(snap);
				break;
			case "branches":
				this.paintBranches(snap);
				break;
			case "worktrees":
				this.paintWorktrees(snap);
				break;
			case "remotes":
				this.paintRemotes(snap);
				break;
			case "history":
				this.paintHistory(snap);
				break;
			default: {
				const _exhaustive: never = this.subTab;
				throw new Error(`Unexpected Git tab: ${String(_exhaustive)}`);
			}
		}
	}

	private paintChanges(snap: Extract<GitStatusSnapshot, { repo: true }>): void {
		const nodes: HTMLElement[] = [];

		if (snap.conflicted) {
			const conflictedFiles = snap.files.filter((f) => f.conflicted).map((f) => f.path);
			const warn = el("div", undefined, "git-banner warn");
			warn.setAttribute("role", "alert");
			warn.append(
				el(
					"span",
					`Merge conflicts in ${conflictedFiles.join(", ")}. Resolve conflicting files in your editor, then stage them.`,
				),
			);
			nodes.push(warn);
		}

		const grid = el("div", undefined, "git-changes-grid");
		const leftCard = el("section", undefined, "git-card");
		leftCard.setAttribute("aria-label", "Changed files");
		leftCard.append(el("h3", "Changed files"));

		const list = el("div", undefined, "git-file-list");
		if (snap.files.length === 0) {
			list.append(el("p", "Working tree clean. Nothing to commit.", "git-empty-copy"));
		} else {
			for (const file of snap.files) {
				const row = el("div", undefined, "git-file-row");
				row.dataset.gitPath = file.path;
				if (this.activeDiffFile?.path === file.path) row.classList.add("selected");

				const checkbox = document.createElement("input");
				checkbox.type = "checkbox";
				checkbox.checked = this.chosenPaths.has(file.path);
				checkbox.setAttribute("aria-label", `Select ${file.path}`);
				checkbox.addEventListener("change", () => {
					if (checkbox.checked) this.chosenPaths.add(file.path);
					else this.chosenPaths.delete(file.path);
					this.paint();
				});

				const code = fileStatusCode(file);
				const codeBadge = el(
					"span",
					code,
					`git-status-code${file.conflicted ? " conflict" : file.untracked ? " untracked" : ""}`,
				);
				const pathBtn = btn("", "git-file-btn");
				pathBtn.append(codeBadge, el("span", file.from ? `${file.from} → ${file.path}` : file.path, "git-file-path"));
				if (file.unchecked) {
					row.title = t(
						"A content filter this repository configures was not run, so this file may not have changed.",
						"此仓库配置的内容过滤器未运行，该文件可能并未改动。",
					);
					pathBtn.append(el("span", t("not checked", "未计算"), "git-unchecked"));
				}
				pathBtn.addEventListener("click", () => {
					const defaultStaged = file.staged && !file.unstaged && !file.untracked;
					void this.loadFileDiff(file, defaultStaged);
				});

				const rowActions = el("div", undefined, "git-row-actions");
				if (file.staged) {
					const stagedDiffBtn = btn("Staged diff", "git-mini-btn");
					stagedDiffBtn.addEventListener("click", () => void this.loadFileDiff(file, true));
					rowActions.append(stagedDiffBtn);
				}
				if (file.unstaged || file.untracked || file.conflicted) {
					const stageOne = btn("Stage", "git-mini-btn");
					stageOne.disabled = this.acting || this.state.busy;
					stageOne.setAttribute("aria-label", `Stage ${file.path}`);
					stageOne.addEventListener("click", () => {
						void this.executeAction({ action: "stage", paths: [file.path] }, `Staged ${file.path}.`);
					});
					rowActions.append(stageOne);
				}
				if (file.staged) {
					const unstageOne = btn("Unstage", "git-mini-btn");
					unstageOne.disabled = this.acting || this.state.busy;
					unstageOne.setAttribute("aria-label", `Unstage ${file.path}`);
					unstageOne.addEventListener("click", () => {
						void this.executeAction({ action: "unstage", paths: [file.path] }, `Unstaged ${file.path}.`);
					});
					rowActions.append(unstageOne);
				}

				row.append(checkbox, pathBtn, rowActions);
				list.append(row);
			}
		}
		leftCard.append(list);

		if (snap.files.length > 0) {
			const toolbar = el("div", undefined, "git-toolbar");
			const hasSelection = this.chosenPaths.size > 0;
			const stageSel = btn("Stage selected", "outline git-mini-btn");
			stageSel.disabled = !hasSelection || this.acting || this.state.busy;
			stageSel.addEventListener("click", () => {
				const paths = [...this.chosenPaths];
				void this.executeAction({ action: "stage", paths }, `Staged ${paths.length} file(s).`);
			});

			const unstageSel = btn("Unstage selected", "outline git-mini-btn");
			unstageSel.disabled = !hasSelection || this.acting || this.state.busy;
			unstageSel.addEventListener("click", () => {
				const paths = [...this.chosenPaths];
				void this.executeAction({ action: "unstage", paths }, `Unstaged ${paths.length} file(s).`);
			});

			const discardSel = btn("Discard unstaged…", "outline git-mini-btn danger");
			discardSel.disabled = !hasSelection || this.acting || this.state.busy;
			discardSel.addEventListener("click", () => {
				const paths = [...this.chosenPaths];
				this.requestConfirm({
					title: `Discard unstaged changes in ${paths.length} file(s)?`,
					detail: `${paths.join(", ")}. Tracked unstaged edits will be reverted.`,
					confirmLabel: "Discard changes",
					danger: true,
					run: async () => {
						await this.executeAction({ action: "discard", paths, confirm: true }, "Discarded unstaged changes.");
					},
				});
			});
			toolbar.append(stageSel, unstageSel, discardSel);
			leftCard.append(toolbar);
		}

		// Explicit Commit box
		const commitBox = el("div", undefined, "git-pr-box");
		const commitLabel = el("label", "Commit message (staged changes only)");
		const commitArea = el("textarea", undefined, "git-textarea");
		commitArea.rows = 2;
		commitArea.maxLength = 10_000;
		commitArea.placeholder = "Describe staged changes…";
		commitArea.setAttribute("aria-label", "Commit message");
		commitArea.value = this.commitDrafts.get(snap.root) ?? "";
		commitArea.addEventListener("input", () => {
			this.commitDrafts.set(snap.root, commitArea.value);
		});
		const stagedCount = snap.files.filter((f) => f.staged).length;
		const commitBtn = btn(stagedCount > 0 ? `Commit staged (${stagedCount})…` : "Commit staged…", "primary");
		commitBtn.disabled = stagedCount === 0 || this.acting || this.state.busy;
		commitBtn.addEventListener("click", () => {
			const message = (this.commitDrafts.get(snap.root) ?? "").trim();
			if (!message) {
				this.errorText = "Write a commit message before committing.";
				this.paint();
				commitArea.focus();
				return;
			}
			this.requestConfirm({
				title: `Commit ${stagedCount} staged file(s)?`,
				detail: "Only staged index changes are committed. Your Git identity, hooks, and signing settings apply.",
				confirmLabel: "Confirm commit",
				run: async () => {
					const ok = await this.executeAction({ action: "commit", message, confirm: true }, "Committed staged changes.");
					if (ok) this.commitDrafts.delete(snap.root);
				},
			});
		});
		commitBox.append(commitLabel, commitArea, commitBtn);
		leftCard.append(commitBox);

		// Right side: Diff viewer
		const rightCard = el("section", undefined, "git-card");
		rightCard.setAttribute("aria-label", "Selected file diff");
		const diffHead = el("div", undefined, "git-diff-head");
		if (this.activeDiffFile) {
			const modeLabel = this.activeDiffFile.staged
				? "Staged diff"
				: this.activeDiffFile.untracked
					? "Untracked file"
					: "Working tree diff";
			diffHead.append(el("strong", `${this.activeDiffFile.path} · ${modeLabel}`));

			const diffActions = el("div", undefined, "git-row-actions");
			const currentEntry = snap.files.find((f) => f.path === this.activeDiffFile?.path);
			if (currentEntry && currentEntry.staged && (currentEntry.unstaged || currentEntry.untracked)) {
				const toggleBtn = btn(this.activeDiffFile.staged ? "Show unstaged" : "Show staged", "git-mini-btn");
				toggleBtn.addEventListener("click", () => {
					void this.loadFileDiff(currentEntry, !this.activeDiffFile?.staged);
				});
				diffActions.append(toggleBtn);
			}
			if (this.onOpenInEditor && this.state.context) {
				const openEditorBtn = btn(t("Open in editor", "在编辑器中打开"), "git-mini-btn git-open-editor");
				const filePath = this.activeDiffFile.path;
				const target = this.state.context.target;
				openEditorBtn.addEventListener("click", () => {
					let line = 1;
					if (this.activeDiffResult?.patch) {
						const parsedFiles = parseReviewPatch(this.activeDiffResult.patch, this.activeDiffResult.cut);
						const allLines = parsedFiles.flatMap((f) => f.hunks).flatMap((h) => h.lines);
						const addedLine = allLines.find((l) => l.kind === "added");
						const contextLine = allLines.find((l) => l.kind === "context");
						const found = addedLine && addedLine.kind === "added"
							? addedLine.number
							: contextLine && contextLine.kind === "context"
								? contextLine.newLine
								: 1;
						if (found >= 1) line = found;
					}
					this.onOpenInEditor?.(target, filePath, line);
				});
				diffActions.append(openEditorBtn);
			}
			if (this.state.canInsertDraft && this.state.context) {
				const addPathBtn = btn("Add path to draft", "git-mini-btn");
				const filePath = this.activeDiffFile.path;
				const target = this.state.context.target;
				addPathBtn.addEventListener("click", () => {
					this.insertPath(filePath, target);
				});
				diffActions.append(addPathBtn);
			}
			diffHead.append(diffActions);
		} else {
			diffHead.append(el("strong", "File diff"));
		}
		rightCard.append(diffHead);

		if (this.activeDiffError) {
			rightCard.append(el("p", this.activeDiffError, "git-banner error"));
		} else if (!this.activeDiffFile) {
			rightCard.append(el("p", "Select a changed file to view its diff.", "git-empty-copy"));
		} else if (!this.activeDiffResult) {
			rightCard.append(el("p", "Loading diff…", "git-empty-copy"));
		} else if (this.activeDiffResult.binary) {
			rightCard.append(el("p", this.activeDiffResult.patch || "Binary file.", "git-empty-copy"));
		} else if (!this.activeDiffResult.patch.trim()) {
			rightCard.append(el("p", "No textual difference in this view.", "git-empty-copy"));
		} else {
			const diffBody = el("div", undefined, "git-diff-body");
			diffBody.tabIndex = 0;
			const parsed = parseReviewPatch(this.activeDiffResult.patch, this.activeDiffResult.cut);
			if (parsed.length === 0) {
				diffBody.append(el("pre", this.activeDiffResult.patch, "git-commit-patch"));
			} else {
				for (const file of parsed) {
					for (const hunk of file.hunks) {
						diffBody.append(el("div", hunk.header, "git-diff-line hunk"));
						for (const line of hunk.lines) {
							if (line.kind === "added") {
								diffBody.append(el("div", `${line.number} + ${line.text}`, "git-diff-line added"));
							} else if (line.kind === "removed") {
								diffBody.append(el("div", `${line.number} − ${line.text}`, "git-diff-line removed"));
							} else if (line.kind === "context") {
								diffBody.append(el("div", `${line.oldLine} ${line.newLine}   ${line.text}`, "git-diff-line context"));
							} else {
								diffBody.append(el("div", line.text, "git-diff-line context"));
							}
						}
					}
				}
			}
			rightCard.append(diffBody);
			if (this.activeDiffResult.cut) {
				rightCard.append(el("p", "Diff output was truncated at 400 KB.", "git-empty-copy"));
			}
		}

		grid.append(leftCard, rightCard);
		nodes.push(grid);
		this.body.replaceChildren(...nodes);
	}

	private paintBranches(snap: Extract<GitStatusSnapshot, { repo: true }>): void {
		const nodes: HTMLElement[] = [];

		// Create & switch branch
		const createCard = el("section", undefined, "git-card");
		createCard.append(el("h3", "Create & switch branch"));
		const createRow = el("form", undefined, "git-form-row");
		const branchInput = el("input", undefined, "git-input");
		branchInput.type = "text";
		branchInput.placeholder = "New branch name (e.g. feat/worktree-ui)";
		branchInput.setAttribute("aria-label", "New branch name");
		const createBtn = btn("Create & switch", "primary");
		createBtn.type = "submit";
		createBtn.disabled = this.acting || this.state.busy;
		createRow.addEventListener("submit", (event) => {
			event.preventDefault();
			const name = branchInput.value.trim();
			if (!name) {
				this.errorText = "Enter a branch name.";
				this.paint();
				return;
			}
			void this.executeAction({ action: "branch-create", branch: name }, `Created and switched to ${name}.`);
		});
		createRow.append(branchInput, createBtn);
		createCard.append(createRow);
		nodes.push(createCard);

		if (snap.isLinkedWorktree && snap.branch) {
			const mergeBackCard = el("section", undefined, "git-card");
			mergeBackCard.append(
				el("h3", "Linked worktree merge-back"),
				el(
					"p",
					`Merge commits from ${snap.branch} back into the branch checked out in ${snap.mainWorktree}. Refused if either worktree has uncommitted tracked changes; conflicts abort cleanly.`,
					"git-empty-copy",
				),
			);
			const mergeBackBtn = btn("Merge back into main…", "outline");
			mergeBackBtn.disabled = this.acting || this.state.busy;
			mergeBackBtn.addEventListener("click", () => {
				this.requestConfirm({
					title: `Merge ${snap.branch} into main worktree?`,
					detail: `Runs a non-fast-forward merge in ${snap.mainWorktree}. Conflicts abort cleanly leaving the main folder unchanged.`,
					confirmLabel: "Merge back",
					run: async () => {
						await this.executeAction({ action: "merge-back", confirm: true }, `Merged ${snap.branch} into main worktree.`);
					},
				});
			});
			const row = el("div", undefined, "git-toolbar");
			row.append(mergeBackBtn);
			mergeBackCard.append(row);
			nodes.push(mergeBackCard);
		}

		// Search & list branches
		const listCard = el("section", undefined, "git-card");
		listCard.append(el("h3", "Local branches"));
		const filterInput = el("input", undefined, "git-input");
		filterInput.type = "search";
		filterInput.placeholder = "Search branches…";
		filterInput.setAttribute("aria-label", "Search branches");
		filterInput.value = this.branchFilter;
		filterInput.addEventListener("input", () => {
			this.branchFilter = filterInput.value;
			this.renderBranchList(listContainer, snap);
		});
		const listContainer = el("div", undefined, "git-item-list");
		this.renderBranchList(listContainer, snap);
		listCard.append(filterInput, listContainer);
		nodes.push(listCard);

		this.body.replaceChildren(...nodes);
	}

	private renderBranchList(container: HTMLElement, snap: Extract<GitStatusSnapshot, { repo: true }>): void {
		const query = this.branchFilter.trim().toLowerCase();
		const filtered = snap.branches.filter((b) => !query || b.toLowerCase().includes(query));
		if (filtered.length === 0) {
			container.replaceChildren(el("p", query ? "No branches match that search." : "No local branches yet.", "git-empty-copy"));
			return;
		}
		container.replaceChildren(
			...filtered.map((branch) => {
				const row = el("div", undefined, "git-item-row");
				row.dataset.gitBranch = branch;
				const info = el("div", undefined, "git-item-info");
				const title = el("div", undefined, "git-item-title");
				title.append(el("code", branch));
				if (branch === snap.branch) title.append(el("span", "Current", "git-pill accent"));
				if (branch === snap.defaultBranch) title.append(el("span", "Default", "git-pill"));
				info.append(title);

				const actions = el("div", undefined, "git-row-actions");
				const switchBtn = btn("Switch", "git-mini-btn");
				switchBtn.disabled = branch === snap.branch || this.acting || this.state.busy;
				switchBtn.addEventListener("click", () => {
					void this.executeAction({ action: "switch", branch }, `Switched to ${branch}.`);
				});

				const mergeBtn = btn("Merge…", "git-mini-btn");
				mergeBtn.disabled = branch === snap.branch || snap.detached || this.acting || this.state.busy;
				mergeBtn.addEventListener("click", () => {
					this.requestConfirm({
						title: `Merge ${branch} into ${snap.branch}?`,
						detail: "If conflicts occur, conflicting files will be highlighted in Changes.",
						confirmLabel: "Merge branch",
						run: async () => {
							await this.executeAction({ action: "merge", branch, confirm: true }, `Merged ${branch} into ${snap.branch}.`);
						},
					});
				});

				const deleteBtn = btn("Delete…", "git-mini-btn danger");
				deleteBtn.disabled = branch === snap.branch || this.acting || this.state.busy;
				deleteBtn.addEventListener("click", () => {
					this.requestConfirm({
						title: `Delete merged branch "${branch}"?`,
						detail: "Uses safe delete (--delete). Unmerged branches are refused.",
						confirmLabel: "Delete branch",
						danger: true,
						run: async () => {
							await this.executeAction({ action: "branch-delete", branch, confirm: true }, `Deleted branch ${branch}.`);
						},
					});
				});

				actions.append(switchBtn, mergeBtn, deleteBtn);
				row.append(info, actions);
				return row;
			}),
		);
	}

	private paintWorktrees(snap: Extract<GitStatusSnapshot, { repo: true }>): void {
		const nodes: HTMLElement[] = [];

		const createCard = el("section", undefined, "git-card");
		createCard.append(
			el("h3", "New isolated worktree"),
			el(
				"p",
				"Creates a linked Git worktree under FreeHandTS worktrees with its own working directory and index. Tasks started there run in the worktree’s actual cwd and stay grouped under the parent project.",
				"git-empty-copy",
			),
		);

		const form = el("form", undefined, "git-form-row");
		const branchInput = el("input", undefined, "git-input");
		branchInput.type = "text";
		branchInput.placeholder = "New branch name (e.g. feat/isolated-task)";
		branchInput.setAttribute("aria-label", "New worktree branch name");

		const baseSelect = el("select", undefined, "git-select");
		baseSelect.setAttribute("aria-label", "Worktree base branch");
		baseSelect.append(new Option("Base: current HEAD", ""));
		for (const branch of snap.branches) {
			baseSelect.append(new Option(`Base: ${branch}`, `refs/heads/${branch}`));
		}

		const createOpenBtn = btn("Create & open worktree", "primary");
		createOpenBtn.type = "submit";
		createOpenBtn.disabled = this.acting || this.state.busy;

		const createStartBtn = btn("Create & start session", "outline");
		createStartBtn.disabled = this.acting || this.state.busy || !this.state.canStartSession;

		const submitCreate = (startSession: boolean) => {
			const branch = branchInput.value.trim();
			if (!branch) {
				this.errorText = "Enter a new branch name for the worktree.";
				this.paint();
				branchInput.focus();
				return;
			}
			const base = baseSelect.value || undefined;
			void this.executeAction(
				{ action: "worktree-add", branch, base, openInWorkspace: true, startSession },
				startSession
					? `Created worktree "${branch}" and started a session in its cwd.`
					: `Created and opened isolated worktree "${branch}".`,
			);
		};

		form.addEventListener("submit", (event) => {
			event.preventDefault();
			submitCreate(false);
		});
		createStartBtn.addEventListener("click", () => submitCreate(true));
		form.append(branchInput, baseSelect, createOpenBtn, createStartBtn);
		createCard.append(form);
		nodes.push(createCard);

		const listCard = el("section", undefined, "git-card");
		listCard.append(el("h3", "Repository worktrees"));
		const list = el("div", undefined, "git-item-list");
		for (const wt of snap.worktrees) {
			const row = el("div", undefined, "git-item-row");
			row.dataset.gitWorktree = wt.path;
			const info = el("div", undefined, "git-item-info");
			const title = el("div", undefined, "git-item-title");
			title.append(el("code", wt.branch ?? (wt.detached ? "Detached HEAD" : "Worktree")));
			if (wt.isMain) title.append(el("span", "Main", "git-pill"));
			if (wt.isCurrent) title.append(el("span", "Current", "git-pill accent"));
			if (wt.prunable) title.append(el("span", "Prunable", "git-pill warn"));
			info.append(title, el("span", wt.path, "git-item-sub"));

			const actions = el("div", undefined, "git-row-actions");
			if (wt.isCurrent) {
				const reviewBtn = btn("Review diff", "git-mini-btn");
				reviewBtn.dataset.gitAction = "worktree-review";
				reviewBtn.disabled = this.acting;
				reviewBtn.addEventListener("click", () => {
					if (this.state.hasSession && this.onReviewChanges) {
						this.onReviewChanges();
					} else {
						this.subTab = "changes";
						if (this.snapshot?.repo && !this.activeDiffFile && this.snapshot.files.length > 0) {
							const first = this.snapshot.files[0]!;
							void this.loadFileDiff(first, first.staged && !first.unstaged && !first.untracked);
							return;
						}
						this.paint();
					}
				});
				actions.append(reviewBtn);

				if (!wt.isMain && snap.isLinkedWorktree && snap.branch) {
					const branchName = snap.branch;
					const mergeBtn = btn("Merge back…", "git-mini-btn");
					mergeBtn.dataset.gitAction = "worktree-merge-back";
					mergeBtn.disabled = this.acting || this.state.busy;
					mergeBtn.addEventListener("click", () => {
						this.requestConfirm({
							title: `Merge ${branchName} into main worktree?`,
							detail: `Runs a non-fast-forward merge in ${snap.mainWorktree}. Conflicts abort cleanly leaving the main folder unchanged.`,
							confirmLabel: "Merge back",
							run: async () => {
								await this.executeAction({ action: "merge-back", confirm: true }, `Merged ${branchName} into main worktree.`);
							},
						});
					});
					actions.append(mergeBtn);
				}
			}

			const openBtn = btn(wt.isMain ? "Open main project" : "Open worktree", "git-mini-btn");
			openBtn.disabled = wt.isCurrent || this.acting || this.state.busy;
			openBtn.addEventListener("click", () => {
				void this.executeAction(
					{ action: "worktree-open", path: wt.path },
					wt.isMain ? "Opened main repository project." : `Opened worktree ${wt.branch ?? wt.path}.`,
				);
			});

			const removeBtn = btn("Remove…", "git-mini-btn danger");
			removeBtn.disabled = wt.isCurrent || wt.isMain || this.acting || this.state.busy;
			removeBtn.addEventListener("click", () => {
				this.requestConfirm({
					title: `Remove clean worktree "${wt.branch ?? wt.path}"?`,
					detail: `Path: ${wt.path}. Dirty worktrees and folders with running sessions or terminals are refused; never force-removed. Branch history is preserved.`,
					confirmLabel: "Remove worktree",
					danger: true,
					run: async () => {
						await this.executeAction({ action: "worktree-remove", path: wt.path, confirm: true }, "Removed clean worktree.");
					},
				});
			});

			actions.append(openBtn, removeBtn);
			row.append(info, actions);
			list.append(row);
		}
		listCard.append(list);
		nodes.push(listCard);

		this.body.replaceChildren(...nodes);
	}

	private paintRemotes(snap: Extract<GitStatusSnapshot, { repo: true }>): void {
		const nodes: HTMLElement[] = [];

		// Sync controls
		const syncCard = el("section", undefined, "git-card");
		syncCard.append(
			el("h3", "Remote sync"),
			el(
				"p",
				"Remote actions run only when you explicitly confirm them. Pull is fast-forward only (--ff-only); push never force-pushes.",
				"git-empty-copy",
			),
		);
		const syncBar = el("div", undefined, "git-toolbar");
		const hasRemotes = snap.remotes.length > 0;

		const upstreamSelect = el("select", undefined, "git-select");
		upstreamSelect.setAttribute("aria-label", "Push target remote");
		for (const remote of snap.remotes) {
			upstreamSelect.append(new Option(remote.name, remote.name));
		}
		if (snap.primaryRemote) upstreamSelect.value = snap.primaryRemote;

		const fetchBtn = btn("Fetch…", "outline");
		fetchBtn.disabled = !hasRemotes || this.acting || this.state.busy;
		fetchBtn.addEventListener("click", () => {
			this.requestConfirm({
				title: "Fetch from remote?",
				detail: "Downloads remote refs without changing your working tree. Uses your Git credentials.",
				confirmLabel: "Fetch",
				run: async () => {
					await this.executeAction({ action: "fetch", confirm: true }, "Fetched remote updates.");
				},
			});
		});

		const pullBtn = btn("Pull (fast-forward only)…", "outline");
		pullBtn.disabled = !hasRemotes || snap.detached || this.acting || this.state.busy;
		pullBtn.addEventListener("click", () => {
			this.requestConfirm({
				title: "Pull fast-forward updates?",
				detail: "Runs git pull --ff-only. Refuses diverged branches instead of creating an implicit merge.",
				confirmLabel: "Pull --ff-only",
				run: async () => {
					await this.executeAction({ action: "pull", confirm: true }, "Pulled fast-forward updates.");
				},
			});
		});

		const isPolicyBranch = Boolean(snap.upstream) || snap.pushTargetMode === "policy";
		const resolveSelectedPushSelection = (): {
			readonly expect: GitPushExpectation;
			readonly mode: GitPushPlanMode;
			readonly setUpstream: boolean;
		} | null => {
			if (snap.detached || !snap.branch) return null;
			if (isPolicyBranch) {
				if (!snap.pushTarget || snap.pushTarget.pushUrls.length === 0) return null;
				return {
					expect: snap.pushTarget,
					mode: "policy",
					setUpstream: snap.pushSetUpstream ?? false,
				};
			}
			const chosenRemote = upstreamSelect.value || snap.primaryRemote;
			if (!chosenRemote) return null;
			if (chosenRemote === snap.primaryRemote) {
				if (!snap.pushTarget || snap.pushTarget.pushUrls.length === 0) return null;
				return {
					expect: snap.pushTarget,
					mode: "publish",
					setUpstream: true,
				};
			}
			const remoteEntry = snap.remotes.find((r) => r.name === chosenRemote);
			const urls = remoteEntry?.pushUrls ?? (remoteEntry?.pushUrl ? [remoteEntry.pushUrl] : []);
			if (urls.length === 0) return null;
			return {
				expect: {
					branch: snap.branch,
					remote: chosenRemote,
					into: snap.branch,
					pushUrls: urls,
				},
				mode: "publish",
				setUpstream: true,
			};
		};

		const pushBtn = btn("Push…", "outline");
		const updatePushDisabled = () => {
			pushBtn.disabled = !hasRemotes || snap.detached || this.acting || this.state.busy || resolveSelectedPushSelection() === null;
		};
		updatePushDisabled();
		upstreamSelect.addEventListener("change", updatePushDisabled);
		pushBtn.addEventListener("click", () => {
			const selection = resolveSelectedPushSelection();
			if (!selection) {
				this.errorText = "Git's configuration does not name one remote branch and URL this push would update.";
				this.paint();
				return;
			}
			const { expect, mode, setUpstream } = selection;
			const upstream = mode === "publish" ? expect.remote : undefined;
			const targetLabel = `${expect.remote}/${expect.into}`;
			this.requestConfirm({
				title: `Push "${expect.branch}" to ${targetLabel}?`,
				detail: `Destination: ${expect.pushUrls.join(", ")}. Uses your configured Git credentials and hooks. Never force-pushes.`,
				confirmLabel: "Push",
				run: async () => {
					await this.executeAction(
						{
							action: "push",
							...(upstream !== undefined ? { upstream } : {}),
							mode,
							expectSetUpstream: setUpstream,
							expect,
							confirm: true,
						},
						`Pushed ${expect.branch}.`,
					);
				},
			});
		});

		if (!isPolicyBranch && hasRemotes) syncBar.append(upstreamSelect);
		syncBar.append(fetchBtn, pullBtn, pushBtn);
		syncCard.append(syncBar);
		nodes.push(syncCard);

		// Create PR card
		const prCard = el("section", undefined, "git-card");
		prCard.append(el("h3", "Pull request"));
		const prBox = el("div", undefined, "git-pr-box");
		const prPlan = snap.prTarget ?? null;
		const canPr = prPlan !== null;
		const prReason = prPlan
			? snap.ghAvailable
				? `Ready to push to ${prPlan.push.remote}/${prPlan.push.into} and create a PR (${prPlan.head} → ${prPlan.base} on ${prPlan.repoWebUrl}) using gh CLI.`
				: `Ready to push to ${prPlan.push.remote}/${prPlan.push.into} and generate a compare URL (${prPlan.head} → ${prPlan.base} on ${prPlan.repoWebUrl}).`
			: (snap.prDisabledReason || "Switch to a feature branch with a GitHub-compatible remote before creating a pull request.");
		prBox.append(el("p", prReason, "git-empty-copy"));

		const prTitle = el("input", undefined, "git-input");
		prTitle.type = "text";
		prTitle.placeholder = "PR title (optional; blank uses --fill)";
		prTitle.setAttribute("aria-label", "Pull request title");
		const prBody = el("textarea", undefined, "git-textarea");
		prBody.rows = 2;
		prBody.placeholder = "PR description (optional)";
		prBody.setAttribute("aria-label", "Pull request description");
		const prBtn = btn(snap.ghAvailable ? "Create PR…" : "Prepare PR compare URL…", "outline");
		prBtn.disabled = !canPr || this.acting || this.state.busy;
		prBtn.addEventListener("click", () => {
			if (!prPlan) return;
			const targetPush = `${prPlan.push.remote}/${prPlan.push.into}`;
			this.requestConfirm({
				title: `Create pull request for "${prPlan.head}" into "${prPlan.base}"?`,
				detail: `Repository: ${prPlan.repoWebUrl}. Pushes "${prPlan.push.branch}" to ${targetPush} (${prPlan.push.pushUrls.join(", ")}) first.`,
				confirmLabel: "Create PR",
				run: async () => {
					await this.executeAction(
						{
							action: "create-pr",
							title: prTitle.value.trim() || undefined,
							body: prBody.value.trim() || undefined,
							expect: prPlan.push,
							expectPr: prPlan,
							...(snap.pushTargetMode !== undefined ? { expectPushMode: snap.pushTargetMode } : {}),
							...(snap.pushSetUpstream !== undefined ? { expectSetUpstream: snap.pushSetUpstream } : {}),
							confirm: true,
						},
						"Pull request action completed.",
					);
				},
			});
		});
		prBox.append(prTitle, prBody, prBtn);

		if (this.lastPrResult) {
			const prRow = el("div", undefined, "git-banner");
			prRow.append(
				el("span", `${this.lastPrResult.created ? "PR created" : "Compare URL"}: ${this.lastPrResult.url}`),
			);
			const prActions = el("div", undefined, "git-row-actions");
			const copyUrlBtn = btn("Copy URL", "git-mini-btn");
			const url = this.lastPrResult.url;
			copyUrlBtn.addEventListener("click", () => void this.api.copyCode(url));
			const openUrlBtn = btn("Open in browser", "git-mini-btn");
			openUrlBtn.addEventListener("click", () => void this.api.gitOpenExternalUrl(url));
			prActions.append(copyUrlBtn, openUrlBtn);
			prRow.append(prActions);
			prBox.append(prRow);
		}
		prCard.append(prBox);
		nodes.push(prCard);

		// Configured remotes list + add remote
		const remotesCard = el("section", undefined, "git-card");
		remotesCard.append(
			el("h3", "Configured remotes"),
			el("p", "Do not put passwords or tokens in remote URLs. Use HTTPS or user@host:repository.", "git-empty-copy"),
		);
		const remoteList = el("div", undefined, "git-item-list");
		if (snap.remotes.length === 0) {
			remoteList.append(el("p", "No remotes configured.", "git-empty-copy"));
		} else {
			for (const remote of snap.remotes) {
				const row = el("div", undefined, "git-item-row");
				row.dataset.gitRemote = remote.name;
				const info = el("div", undefined, "git-item-info");
				info.append(el("div", remote.name, "git-item-title"), el("span", remote.fetchUrl, "git-item-sub"));
				const removeBtn = btn("Remove…", "git-mini-btn danger");
				removeBtn.disabled = this.acting || this.state.busy;
				removeBtn.addEventListener("click", () => {
					this.requestConfirm({
						title: `Remove remote "${remote.name}"?`,
						detail: "Local branches and commits are preserved.",
						confirmLabel: "Remove remote",
						danger: true,
						run: async () => {
							await this.executeAction({ action: "remote-remove", name: remote.name, confirm: true }, `Removed remote ${remote.name}.`);
						},
					});
				});
				row.append(info, removeBtn);
				remoteList.append(row);
			}
		}
		const addForm = el("form", undefined, "git-form-row");
		const nameInput = el("input", undefined, "git-input");
		nameInput.type = "text";
		nameInput.placeholder = "Remote name (e.g. origin)";
		nameInput.setAttribute("aria-label", "Remote name");
		const urlInput = el("input", undefined, "git-input");
		urlInput.type = "text";
		urlInput.placeholder = "https://github.com/org/repo.git or git@host:org/repo.git";
		urlInput.setAttribute("aria-label", "Remote URL");
		const addBtn = btn("Add remote…", "outline");
		addBtn.type = "submit";
		addBtn.disabled = this.acting || this.state.busy;
		addForm.addEventListener("submit", (event) => {
			event.preventDefault();
			const name = nameInput.value.trim();
			const url = urlInput.value.trim();
			if (!name || !url) {
				this.errorText = "Enter both remote name and URL.";
				this.paint();
				return;
			}
			this.requestConfirm({
				title: `Add remote "${name}"?`,
				detail: `URL: ${url}`,
				confirmLabel: "Add remote",
				run: async () => {
					await this.executeAction({ action: "remote-add", name, url, confirm: true }, `Added remote ${name}.`);
				},
			});
		});
		addForm.append(nameInput, urlInput, addBtn);
		remotesCard.append(remoteList, addForm);
		nodes.push(remotesCard);

		this.body.replaceChildren(...nodes);
	}

	private paintHistory(snap: Extract<GitStatusSnapshot, { repo: true }>): void {
		const nodes: HTMLElement[] = [];

		// Stash card
		const stashCard = el("section", undefined, "git-card");
		stashCard.append(el("h3", "Stashes"));
		const stashForm = el("form", undefined, "git-form-row");
		const stashMsg = el("input", undefined, "git-input");
		stashMsg.type = "text";
		stashMsg.placeholder = "Optional stash message";
		stashMsg.setAttribute("aria-label", "Stash message");
		const stashBtn = btn("Stash changes (incl. untracked)", "outline");
		stashBtn.type = "submit";
		stashBtn.disabled = snap.files.length === 0 || this.acting || this.state.busy;
		const popBtn = btn("Pop latest stash…", "outline");
		popBtn.disabled = snap.stashes.length === 0 || this.acting || this.state.busy;
		stashForm.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.executeAction(
				{ action: "stash", message: stashMsg.value.trim() || undefined },
				"Stashed working tree changes.",
			);
		});
		popBtn.addEventListener("click", () => {
			this.requestConfirm({
				title: "Pop latest stash?",
				detail: "Applies and drops stash@{0}. Any conflicts will appear in Changes.",
				confirmLabel: "Pop stash",
				run: async () => {
					await this.executeAction({ action: "stash-pop", confirm: true }, "Popped latest stash.");
				},
			});
		});
		stashForm.append(stashMsg, stashBtn, popBtn);
		stashCard.append(stashForm);

		if (snap.stashes.length === 0) {
			stashCard.append(el("p", "No stashes saved.", "git-empty-copy"));
		} else {
			const stashList = el("div", undefined, "git-item-list");
			for (const entry of snap.stashes) {
				const row = el("div", undefined, "git-item-row");
				row.append(el("code", entry.ref), el("span", entry.summary, "git-item-sub"));
				stashList.append(row);
			}
			stashCard.append(stashList);
		}
		nodes.push(stashCard);

		// Commit history card
		const historyCard = el("section", undefined, "git-card");
		historyCard.append(el("h3", "Recent commits"));
		if (snap.commits.length === 0) {
			historyCard.append(el("p", "No commits yet.", "git-empty-copy"));
		} else {
			const list = el("div", undefined, "git-item-list");
			for (const commit of snap.commits) {
				const rowBtn = btn("", "git-item-row");
				rowBtn.dataset.gitCommit = commit.hash;
				const info = el("div", undefined, "git-item-info");
				const title = el("div", undefined, "git-item-title");
				title.append(el("code", commit.hash), el("span", commit.subject));
				info.append(title, el("span", `${commit.author} · ${commit.relativeDate}`, "git-item-sub"));
				rowBtn.append(info);
				rowBtn.addEventListener("click", () => void this.loadCommitDiff(commit.hash));
				list.append(rowBtn);
			}
			historyCard.append(list);
			if (this.activeCommitHash) {
				historyCard.append(
					el("h3", `Commit ${this.activeCommitHash}`),
					el("pre", this.activeCommitPatch + (this.activeCommitCut ? "\n[Truncated]" : ""), "git-commit-patch"),
				);
			}
		}
		nodes.push(historyCard);

		this.body.replaceChildren(...nodes);
	}
}
