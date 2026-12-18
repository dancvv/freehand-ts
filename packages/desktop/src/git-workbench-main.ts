import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { freehandHome, isJsonObject } from "@freehandts/core";
import { sessionsRootDir, setFolderTrust } from "@freehandts/host";
import { liveOwner } from "./history.js";
import { desktopSessionId, projectPath, sessionPath } from "./paths.js";
import { canonicalExistingDirectory, resolveSessionRoot } from "./project-workbench-main.js";
import type { ProjectWorkbenchTarget } from "./protocol.js";
import { isSegmentContained } from "./workspace-project-group.js";
import type { DesktopWorkspace } from "./workspace.js";
import {
	isWellFormedUnicodeString,
	readGitCommitDiff,
	readGitDiff,
	readGitStatus,
	runGitAction,
	validateExistingRemoteName,
	validateExternalHttpsUrl,
	validateRemoteName,
	type GitCommandHooks,
} from "./git-workbench-core.js";
import {
	gitWorkbenchChannels as channels,
	type GitActionInput,
	type GitActionResult,
	type GitCommitDiffResult,
	type GitDiffRequest,
	type GitDiffResult,
	type GitPrPlan,
	type GitPushExpectation,
	type GitPushPlanMode,
	type GitStatusSnapshot,
} from "./git-workbench-protocol.js";

function parseTarget(value: unknown): ProjectWorkbenchTarget {
	if (!isJsonObject(value)) throw new Error("Invalid Git workspace target.");
	const selection = value["selection"];
	if (typeof selection !== "number" || !Number.isSafeInteger(selection) || selection <= 0) {
		throw new Error("Invalid workspace selection.");
	}
	if (value["kind"] === "folder") {
		if (value["sessionId"] !== undefined) throw new Error("Invalid workspace target.");
		return { kind: "folder", selection };
	}
	if (value["kind"] === "session") {
		return { kind: "session", sessionId: desktopSessionId(value["sessionId"]), selection };
	}
	throw new Error("Invalid workspace target.");
}

function requireString(value: unknown, label: string, maxLen = 4096): string {
	if (typeof value !== "string" || value.length > maxLen) {
		throw new Error(`Invalid ${label}.`);
	}
	return value;
}

function optionalString(value: unknown, label: string, maxLen = 4096): string | undefined {
	if (value === undefined) return undefined;
	return requireString(value, label, maxLen);
}

function optionalPushPlanMode(value: unknown, label: string): GitPushPlanMode | undefined {
	if (value === undefined) return undefined;
	if (value === "policy" || value === "publish") return value;
	throw new Error(`Invalid ${label}.`);
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "boolean") return value;
	throw new Error(`Invalid ${label}.`);
}

function requirePushExpectation(value: unknown): GitPushExpectation {
	if (!isJsonObject(value)) {
		throw new Error("Missing or invalid push target expectation.");
	}
	const branch = requireString(value["branch"], "expected branch", 256);
	const remote = validateExistingRemoteName(requireString(value["remote"], "expected remote", 200));
	const into = requireString(value["into"], "expected destination branch", 256);
	if (!branch || !isWellFormedUnicodeString(branch) || !into || !isWellFormedUnicodeString(into)) {
		throw new Error("Invalid push branch expectation.");
	}
	const pushUrls = parseStringArray(value["pushUrls"], "expected push URLs");
	if (pushUrls.length === 0) {
		throw new Error("Push confirmation requires at least one destination URL.");
	}
	const mode = optionalPushPlanMode(value["mode"], "expected push mode");
	const setUpstream = optionalBoolean(value["setUpstream"], "expected upstream tracking flag");
	return {
		branch,
		remote,
		into,
		pushUrls,
		...(mode !== undefined ? { mode } : {}),
		...(setUpstream !== undefined ? { setUpstream } : {}),
	};
}

function requirePrPlanExpectation(value: unknown): GitPrPlan {
	if (!isJsonObject(value)) {
		throw new Error("Missing or invalid pull request plan expectation.");
	}
	const push = requirePushExpectation(value["push"]);
	const repoWebUrl = validateExternalHttpsUrl(value["repoWebUrl"]).replace(/\/$/, "");
	const base = requireString(value["base"], "expected pull request base branch", 256);
	const head = requireString(value["head"], "expected pull request head branch", 256);
	if (!base.trim() || !head.trim()) {
		throw new Error("Invalid pull request branch expectation.");
	}
	return { push, repoWebUrl, base, head };
}

function parseStringArray(value: unknown, label: string): readonly string[] {
	if (!Array.isArray(value) || value.length > 500) {
		throw new Error(`Invalid ${label}.`);
	}
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.length === 0 || item.length > 2048) {
			throw new Error(`Invalid ${label}.`);
		}
		result.push(item);
	}
	return result;
}

function parseDiffRequest(value: unknown): { readonly target: ProjectWorkbenchTarget; readonly diff: GitDiffRequest } {
	if (!isJsonObject(value)) throw new Error("Invalid Git diff request.");
	const target = parseTarget(value["target"]);
	const path = requireString(value["path"], "file path", 2048);
	const staged = value["staged"] === true;
	const untracked = value["untracked"] === true;
	return { target, diff: { path, staged, untracked } };
}

function parseCommitDiffRequest(value: unknown): { readonly target: ProjectWorkbenchTarget; readonly commit: string } {
	if (!isJsonObject(value)) throw new Error("Invalid Git commit request.");
	const target = parseTarget(value["target"]);
	const commit = requireString(value["commit"], "commit ID", 64);
	return { target, commit };
}

export function parseGitActionRequest(value: unknown): { readonly target: ProjectWorkbenchTarget; readonly action: GitActionInput } {
	if (!isJsonObject(value)) throw new Error("Invalid Git action request.");
	const target = parseTarget(value["target"]);
	const action = value["action"];
	if (typeof action !== "string") throw new Error("Missing Git action.");

	switch (action) {
		case "stage":
			return { target, action: { action, paths: parseStringArray(value["paths"], "paths") } };
		case "unstage":
			return { target, action: { action, paths: parseStringArray(value["paths"], "paths") } };
		case "discard":
			return {
				target,
				action: { action, paths: parseStringArray(value["paths"], "paths"), confirm: value["confirm"] === true },
			};
		case "commit":
			return {
				target,
				action: {
					action,
					message: requireString(value["message"], "commit message", 20_000),
					confirm: value["confirm"] === true,
				},
			};
		case "switch":
		case "branch-create":
			return { target, action: { action, branch: requireString(value["branch"], "branch name", 256) } };
		case "branch-delete":
		case "merge":
			return {
				target,
				action: {
					action,
					branch: requireString(value["branch"], "branch name", 256),
					confirm: value["confirm"] === true,
				},
			};
		case "merge-back":
		case "stash-pop":
		case "pull":
			return { target, action: { action, confirm: value["confirm"] === true } };
		case "stash":
			return { target, action: { action, message: optionalString(value["message"], "stash message", 256) } };
		case "remote-add":
			return {
				target,
				action: {
					action,
					name: validateRemoteName(requireString(value["name"], "remote name", 200)),
					url: requireString(value["url"], "remote URL", 2048),
					confirm: value["confirm"] === true,
				},
			};
		case "remote-remove":
			return {
				target,
				action: {
					action,
					name: validateRemoteName(requireString(value["name"], "remote name", 200)),
					confirm: value["confirm"] === true,
				},
			};
		case "fetch": {
			const rawRemote = optionalString(value["remote"], "remote name", 200);
			const trimmedAscii = rawRemote?.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
			return {
				target,
				action: {
					action,
					remote:
						rawRemote !== undefined && trimmedAscii !== ""
							? validateExistingRemoteName(rawRemote)
							: undefined,
					confirm: value["confirm"] === true,
				},
			};
		}
		case "push": {
			const expect = requirePushExpectation(value["expect"]);
			const rawUpstream = optionalString(value["upstream"], "upstream remote", 200);
			const trimmedAscii = rawUpstream?.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
			const mode = optionalPushPlanMode(value["mode"], "push plan mode");
			const expectSetUpstream = optionalBoolean(value["expectSetUpstream"], "expected upstream tracking flag");
			return {
				target,
				action: {
					action,
					upstream:
						rawUpstream !== undefined && trimmedAscii !== ""
							? validateExistingRemoteName(rawUpstream)
							: undefined,
					...(mode !== undefined ? { mode } : {}),
					...(expectSetUpstream !== undefined ? { expectSetUpstream } : {}),
					expect,
					confirm: value["confirm"] === true,
				},
			};
		}
		case "worktree-add":
			return {
				target,
				action: {
					action,
					branch: requireString(value["branch"], "branch name", 256),
					base: optionalString(value["base"], "base branch", 256),
					openInWorkspace: value["openInWorkspace"] === undefined ? true : value["openInWorkspace"] === true,
					startSession: value["startSession"] === true,
				},
			};
		case "worktree-open":
			return {
				target,
				action: { action, path: requireString(value["path"], "worktree path", 4096) },
			};
		case "worktree-remove":
			return {
				target,
				action: {
					action,
					path: requireString(value["path"], "worktree path", 4096),
					confirm: value["confirm"] === true,
				},
			};
		case "create-pr": {
			const expectPr = requirePrPlanExpectation(value["expectPr"]);
			const expectPushMode = optionalPushPlanMode(value["expectPushMode"], "pull request push mode");
			const expectSetUpstream = optionalBoolean(value["expectSetUpstream"], "pull request upstream tracking flag");
			return {
				target,
				action: {
					action,
					title: optionalString(value["title"], "PR title", 300),
					body: optionalString(value["body"], "PR description", 20_000),
					expect: expectPr.push,
					expectPr,
					...(expectPushMode !== undefined ? { expectPushMode } : {}),
					...(expectSetUpstream !== undefined ? { expectSetUpstream } : {}),
					confirm: value["confirm"] === true,
				},
			};
		}
		default:
			throw new Error("Unknown Git action.");
	}
}

function directoriesOverlap(a: string, b: string): boolean {
	return isSegmentContained(a, b) || isSegmentContained(b, a);
}

function resolveBoundCwd(workspace: DesktopWorkspace, target: ProjectWorkbenchTarget): string {
	if (target.selection !== workspace.selectionGeneration()) {
		throw new Error("The selected workspace changed.");
	}
	const current = workspace.view();
	const wb = current.projectWorkbench;
	if (!wb) {
		throw new Error("Choose a project folder or open a session first.");
	}
	if (wb.target.kind !== target.kind || wb.target.selection !== target.selection) {
		throw new Error("The selected workspace changed.");
	}
	if (target.kind === "session") {
		if (wb.target.kind !== "session" || wb.target.sessionId !== target.sessionId) {
			throw new Error("The selected session changed.");
		}
		if (current.session?.meter.sessionId !== target.sessionId) {
			throw new Error("The selected session changed.");
		}
	} else if (current.session !== null) {
		throw new Error("The selected workspace changed.");
	}
	return projectPath(wb.cwd);
}

function assertIdleDirectory(
	workspace: DesktopWorkspace,
	homeDir: string,
	dir: string,
	hasRunningTerminalInDir?: (dir: string) => boolean,
	checkTerminals = false,
): void {
	const canonicalTarget = canonicalExistingDirectory(dir) ?? resolve(dir);
	if (workspace.busy) {
		throw new Error("Wait for the current workspace change to finish before running Git operations.");
	}
	if (checkTerminals && hasRunningTerminalInDir?.(canonicalTarget)) {
		throw new Error("Close running terminals in this worktree before removing it.");
	}
	const current = workspace.view();
	for (const runningId of current.runningSessionIds) {
		try {
			const session = workspace.workbenchSession(runningId);
			const runningCwd = canonicalExistingDirectory(session.workdir);
			if (runningCwd && directoriesOverlap(canonicalTarget, runningCwd)) {
				throw new Error("A session is currently running in this folder. Wait for it to finish before running Git write operations.");
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes("currently running")) throw error;
		}
	}
	const sessionsRoot = sessionsRootDir(homeDir);
	let entries: string[];
	try {
		entries = readdirSync(sessionsRoot);
	} catch {
		return;
	}
	for (const name of entries) {
		try {
			const id = desktopSessionId(name);
			const dirPath = sessionPath(sessionsRoot, id);
			const owner = liveOwner(dirPath);
			if (owner === null || owner === process.pid) continue;
			const resolved = resolveSessionRoot(dirPath, homeDir);
			if (resolved && directoriesOverlap(canonicalTarget, resolved.cwd)) {
				throw new Error("Another FreeHandTS process is currently running in this folder.");
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes("Another FreeHandTS process")) throw error;
		}
	}
}

export function registerGitWorkbench(options: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly workspace: DesktopWorkspace;
	readonly openExternal?: (url: string) => Promise<void>;
	readonly hasRunningTerminalInDir?: (dir: string) => boolean;
	readonly homeDir?: string;
	readonly hooks?: Omit<GitCommandHooks, "assertTargetIdle">;
}): void {
	const { handle, workspace, openExternal, hasRunningTerminalInDir } = options;
	const homeDir = resolve(options.homeDir ?? freehandHome());
	let writeChain: Promise<unknown> = Promise.resolve();

	const withWriteLock = <T>(task: () => Promise<T>): Promise<T> => {
		const next = writeChain.then(task, task);
		writeChain = next.catch(() => {});
		return next;
	};

	const hooks: GitCommandHooks = {
		...options.hooks,
		assertTargetIdle: (dir, opts) => {
			assertIdleDirectory(workspace, homeDir, dir, hasRunningTerminalInDir, opts?.checkTerminals ?? false);
		},
	};

	handle(channels.status, async (value): Promise<GitStatusSnapshot> => {
		if (!isJsonObject(value)) throw new Error("Invalid Git status request.");
		const target = parseTarget(value["target"]);
		const cwd = resolveBoundCwd(workspace, target);
		const result = await readGitStatus(cwd, hooks);
		if (resolveBoundCwd(workspace, target) !== cwd) {
			throw new Error("The selected workspace changed.");
		}
		return result;
	});

	handle(channels.diff, async (value): Promise<GitDiffResult> => {
		const { target, diff } = parseDiffRequest(value);
		const cwd = resolveBoundCwd(workspace, target);
		const result = await readGitDiff(cwd, diff);
		if (resolveBoundCwd(workspace, target) !== cwd) {
			throw new Error("The selected workspace changed.");
		}
		return result;
	});

	handle(channels.commitDiff, async (value): Promise<GitCommitDiffResult> => {
		const { target, commit } = parseCommitDiffRequest(value);
		const cwd = resolveBoundCwd(workspace, target);
		const result = await readGitCommitDiff(cwd, commit);
		if (resolveBoundCwd(workspace, target) !== cwd) {
			throw new Error("The selected workspace changed.");
		}
		return result;
	});

	handle(channels.action, async (value): Promise<GitActionResult> => {
		const { target, action } = parseGitActionRequest(value);
		return await withWriteLock(async () => {
			const cwd = resolveBoundCwd(workspace, target);
			const result = await runGitAction(cwd, homeDir, action, hooks);

			if (action.action === "worktree-open" && result.worktreePath) {
				const nextView = workspace.setProject(result.worktreePath);
				return { ...result, workspace: nextView };
			}
			if (action.action === "worktree-add" && result.worktreePath && action.openInWorkspace !== false) {
				const parentTrust = workspace.trustFor(cwd);
				if (parentTrust !== null) {
					await setFolderTrust(result.worktreePath, parentTrust, homeDir);
				}
				let nextView = workspace.setProject(result.worktreePath);
				if (action.startSession && workspace.trustFor(result.worktreePath) !== null) {
					nextView = workspace.newSession();
				}
				return { ...result, workspace: nextView };
			}
			if (action.action === "worktree-remove" && result.worktreePath) {
				const currentView = workspace.view();
				const removed = result.worktreePath;
				const isRegistered = currentView.projects.some((entry) => entry === removed);
				if (isRegistered && currentView.project !== removed) {
					const nextView = workspace.removeProject(removed);
					return { ...result, workspace: nextView };
				}
			}
			return result;
		});
	});

	handle(channels.openExternalUrl, async (value): Promise<void> => {
		if (!isJsonObject(value)) throw new Error("Invalid external URL request.");
		const url = validateExternalHttpsUrl(value["url"]);
		if (!openExternal) {
			throw new Error("Opening external URLs is unavailable.");
		}
		await openExternal(url);
	});
}
