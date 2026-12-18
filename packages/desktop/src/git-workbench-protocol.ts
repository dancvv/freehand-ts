import type { ProjectWorkbenchTarget, Reply, Workspace } from "./protocol.js";

export const gitWorkbenchChannels = {
	status: "freehand:git-status",
	diff: "freehand:git-diff",
	commitDiff: "freehand:git-commit-diff",
	action: "freehand:git-action",
	openExternalUrl: "freehand:git-open-external",
} as const;

export interface GitFileEntry {
	readonly index: string;
	readonly worktree: string;
	readonly path: string;
	readonly from: string | null;
	readonly staged: boolean;
	readonly unstaged: boolean;
	readonly untracked: boolean;
	readonly conflicted: boolean;
	readonly unchecked?: boolean;
}

export interface GitWorktreeEntry {
	readonly path: string;
	readonly head: string;
	readonly branch: string | null;
	readonly detached: boolean;
	readonly bare: boolean;
	readonly locked?: boolean;
	readonly prunable: boolean;
	readonly isCurrent: boolean;
	readonly isMain: boolean;
}

export interface GitRemoteEntry {
	readonly name: string;
	readonly fetchUrl: string;
	readonly pushUrl: string;
	readonly pushUrls?: readonly string[];
}

export type GitPushPlanMode = "policy" | "publish";

export interface GitPushExpectation {
	readonly branch: string;
	readonly remote: string;
	readonly into: string;
	readonly pushUrls: readonly string[];
	readonly mode?: GitPushPlanMode;
	readonly setUpstream?: boolean;
}

export interface GitPrPlan {
	readonly push: GitPushExpectation;
	readonly repoWebUrl: string;
	readonly base: string;
	readonly head: string;
}

export interface GitCommitEntry {
	readonly hash: string;
	readonly author: string;
	readonly relativeDate: string;
	readonly subject: string;
}

export interface GitStashEntry {
	readonly ref: string;
	readonly summary: string;
}

export type GitStatusSnapshot =
	| {
			readonly repo: false;
			readonly cwd: string;
			readonly reason?: string;
	  }
	| {
			readonly repo: true;
			readonly cwd: string;
			readonly root: string;
			readonly mainWorktree: string;
			readonly isLinkedWorktree: boolean;
			readonly branch: string;
			readonly detached: boolean;
			readonly defaultBranch: string;
			readonly branches: readonly string[];
			readonly upstream: string;
			readonly pushTo?: string;
			readonly pushTarget?: GitPushExpectation | null;
			readonly pushTargetMode?: GitPushPlanMode;
			readonly pushSetUpstream?: boolean;
			readonly prTarget?: GitPrPlan | null;
			readonly prDisabledReason?: string;
			readonly ahead: number;
			readonly behind: number;
			readonly files: readonly GitFileEntry[];
			readonly conflicted: boolean;
			readonly commits: readonly GitCommitEntry[];
			readonly worktrees: readonly GitWorktreeEntry[];
			readonly remotes: readonly GitRemoteEntry[];
			readonly stashes: readonly GitStashEntry[];
			readonly primaryRemote: string;
			readonly webUrl: string | null;
			readonly ghAvailable: boolean;
	  };

export interface GitDiffRequest {
	readonly path: string;
	readonly staged: boolean;
	readonly untracked: boolean;
}

export interface GitDiffResult {
	readonly path: string;
	readonly staged: boolean;
	readonly untracked: boolean;
	readonly patch: string;
	readonly cut: boolean;
	readonly binary: boolean;
}

export interface GitCommitDiffResult {
	readonly commit: string;
	readonly patch: string;
	readonly cut: boolean;
}

export type GitActionInput =
	| { readonly action: "stage"; readonly paths: readonly string[] }
	| { readonly action: "unstage"; readonly paths: readonly string[] }
	| { readonly action: "discard"; readonly paths: readonly string[]; readonly confirm: boolean }
	| { readonly action: "commit"; readonly message: string; readonly confirm: boolean }
	| { readonly action: "switch"; readonly branch: string }
	| { readonly action: "branch-create"; readonly branch: string }
	| { readonly action: "branch-delete"; readonly branch: string; readonly confirm: boolean }
	| { readonly action: "merge"; readonly branch: string; readonly confirm: boolean }
	| { readonly action: "merge-back"; readonly confirm: boolean }
	| { readonly action: "stash"; readonly message?: string }
	| { readonly action: "stash-pop"; readonly confirm: boolean }
	| { readonly action: "remote-add"; readonly name: string; readonly url: string; readonly confirm: boolean }
	| { readonly action: "remote-remove"; readonly name: string; readonly confirm: boolean }
	| { readonly action: "fetch"; readonly remote?: string; readonly confirm: boolean }
	| { readonly action: "pull"; readonly confirm: boolean }
	| {
			readonly action: "push";
			readonly upstream?: string;
			readonly mode?: GitPushPlanMode;
			readonly expectSetUpstream?: boolean;
			readonly expect?: GitPushExpectation;
			readonly confirm: boolean;
	  }
	| {
			readonly action: "worktree-add";
			readonly branch: string;
			readonly base?: string;
			readonly openInWorkspace?: boolean;
			readonly startSession?: boolean;
	  }
	| { readonly action: "worktree-open"; readonly path: string }
	| { readonly action: "worktree-remove"; readonly path: string; readonly confirm: boolean }
	| {
			readonly action: "create-pr";
			readonly title?: string;
			readonly body?: string;
			readonly expect?: GitPushExpectation;
			readonly expectPr?: GitPrPlan;
			readonly expectPushMode?: GitPushPlanMode;
			readonly expectSetUpstream?: boolean;
			readonly confirm: boolean;
	  };

export interface GitPrResult {
	readonly url: string;
	readonly created: boolean;
	readonly mode: "gh" | "compare-url";
	readonly base: string;
	readonly head: string;
}

export interface GitMergeBackInfo {
	readonly branch: string;
	readonly into: string;
	readonly main: string;
}

export interface GitActionResult {
	readonly output: string;
	readonly worktreePath?: string;
	readonly workspace?: Workspace;
	readonly pr?: GitPrResult;
	readonly mergeInfo?: GitMergeBackInfo;
	readonly conflicted?: boolean;
	readonly conflictedFiles?: readonly string[];
}

export interface GitWorkbenchBridge {
	gitStatus(target: ProjectWorkbenchTarget): Promise<Reply<GitStatusSnapshot>>;
	gitDiff(target: ProjectWorkbenchTarget, request: GitDiffRequest): Promise<Reply<GitDiffResult>>;
	gitCommitDiff(target: ProjectWorkbenchTarget, commit: string): Promise<Reply<GitCommitDiffResult>>;
	gitAction(target: ProjectWorkbenchTarget, action: GitActionInput): Promise<Reply<GitActionResult>>;
	gitOpenExternalUrl(url: string): Promise<Reply<void>>;
}
