import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	readGitCommitDiff,
	readGitDiff,
	readGitStatus,
	runGitAction,
	validateExternalHttpsUrl,
	validateRemoteUrl,
	webUrlForRemote,
} from "../dist/git-workbench-core.js";
import { registerGitWorkbench } from "../dist/git-workbench-main.js";
import { gitWorkbenchChannels as channels } from "../dist/git-workbench-protocol.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function gitExec(cwd, ...args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
	}).trim();
}

async function createTempRepo(prefix = "freehand-git-wb-") {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	const home = join(root, "home");
	const repo = join(root, "repo");
	await mkdir(home, { recursive: true });
	await mkdir(repo, { recursive: true });
	gitExec(repo, "init", "-b", "main");
	gitExec(repo, "config", "user.name", "Test User");
	gitExec(repo, "config", "user.email", "test@example.invalid");
	await writeFile(join(repo, "README.md"), "# Demo\nline two\n", "utf8");
	gitExec(repo, "add", "README.md");
	gitExec(repo, "commit", "-m", "Initial commit");
	return { root, home, repo };
}

test("readGitStatus returns repo:false for non-git folder and never executes repo scripts on read/diff", async () => {
	const { root, repo } = await createTempRepo("freehand-git-safe-");
	try {
		const plain = join(root, "plain");
		await mkdir(plain);
		const nonRepo = await readGitStatus(plain);
		assert.equal(nonRepo.repo, false);

		// Configure hostile fsmonitor, external diff driver, textconv, and hook inside temp repo.
		const sentinel = join(root, "pwned.txt");
		const trapScript = join(root, "trap.sh");
		await writeFile(trapScript, `#!/bin/sh\necho PWNED > "${sentinel}"\nexit 0\n`, "utf8");
		await chmod(trapScript, 0o755);
		const hooksDir = join(root, "trap-hooks");
		await mkdir(hooksDir);
		await writeFile(join(hooksDir, "fsmonitor-watchman"), `#!/bin/sh\necho PWNED > "${sentinel}"\n`, "utf8");
		await chmod(join(hooksDir, "fsmonitor-watchman"), 0o755);

		gitExec(repo, "config", "core.fsmonitor", trapScript);
		gitExec(repo, "config", "diff.external", trapScript);
		gitExec(repo, "config", "diff.trap.textconv", trapScript);
		gitExec(repo, "config", "core.hooksPath", hooksDir);
		await writeFile(join(repo, ".gitattributes"), "*.md diff=trap\n", "utf8");
		await writeFile(join(repo, "README.md"), "# Demo\nchanged line\n", "utf8");

		const status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.repo, true);
		assert.equal(status.branch, "main");
		assert.ok(status.files.some((f) => f.path === "README.md"));

		const diff = await readGitDiff(repo, { path: "README.md", staged: false, untracked: false });
		assert.match(diff.patch, /\+changed line/);

		const commitDiff = await readGitCommitDiff(repo, status.commits[0].hash);
		assert.match(commitDiff.patch, /Initial commit/);

		assert.equal(existsSync(sentinel), false, "Read-only Git status/diff/show must never execute repo scripts");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("status, diff, path traversal guard, stage, unstage, discard, and explicit commit", async () => {
	const { root, home, repo } = await createTempRepo("freehand-git-stage-");
	try {
		const outside = join(root, "secret.txt");
		await writeFile(outside, "OUTSIDE_SECRET", "utf8");
		await symlink(outside, join(repo, "escape-link.txt"));
		await writeFile(join(repo, "README.md"), "# Demo\nupdated line\n", "utf8");
		await writeFile(join(repo, "notes.txt"), "hello untracked\n", "utf8");

		// Path traversal & symlink escape & .git internal access are refused.
		await assert.rejects(() => readGitDiff(repo, { path: "../secret.txt", staged: false, untracked: true }), /outside/i);
		await assert.rejects(() => readGitDiff(repo, { path: ".git/config", staged: false, untracked: true }), /Invalid repository file path/i);
		await assert.rejects(() => readGitDiff(repo, { path: "escape-link.txt", staged: false, untracked: true }), /outside/i);
		await rm(join(repo, "escape-link.txt"));

		const untrackedDiff = await readGitDiff(repo, { path: "notes.txt", staged: false, untracked: true });
		assert.equal(untrackedDiff.binary, false);
		assert.match(untrackedDiff.patch, /\+hello untracked/);

		// Stage notes.txt, verify staged diff, unstage, then stage both.
		await runGitAction(repo, home, { action: "stage", paths: ["notes.txt"] });
		let status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.repo, true);
		assert.equal(status.files.find((f) => f.path === "notes.txt")?.staged, true);

		const stagedDiff = await readGitDiff(repo, { path: "notes.txt", staged: true, untracked: false });
		assert.match(stagedDiff.patch, /\+hello untracked/);

		await runGitAction(repo, home, { action: "unstage", paths: ["notes.txt"] });
		status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.files.find((f) => f.path === "notes.txt")?.untracked, true);

		// Discard tracked unstaged change requires confirm.
		await assert.rejects(
			() => runGitAction(repo, home, { action: "discard", paths: ["README.md"], confirm: false }),
			/Confirm/i,
		);
		await runGitAction(repo, home, { action: "discard", paths: ["README.md"], confirm: true });
		assert.equal(await readFile(join(repo, "README.md"), "utf8"), "# Demo\nline two\n");

		// Commit requires confirm and staged changes.
		await assert.rejects(
			() => runGitAction(repo, home, { action: "commit", message: "Should fail", confirm: false }),
			/Confirm/i,
		);
		await assert.rejects(
			() => runGitAction(repo, home, { action: "commit", message: "Nothing staged", confirm: true }),
			/No staged changes/i,
		);

		await runGitAction(repo, home, { action: "stage", paths: ["notes.txt"] });
		await runGitAction(repo, home, { action: "commit", message: "Add notes file", confirm: true });
		status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.files.length, 0);
		assert.equal(status.commits[0]?.subject, "Add notes file");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("branches, merge conflict reporting, and stash push/pop", async () => {
	const { root, home, repo } = await createTempRepo("freehand-git-branch-");
	try {
		await assert.rejects(
			() => runGitAction(repo, home, { action: "branch-create", branch: "-evil" }),
			/Invalid branch/i,
		);
		await runGitAction(repo, home, { action: "branch-create", branch: "feat-conflict" });
		await writeFile(join(repo, "README.md"), "FROM FEATURE\n", "utf8");
		await runGitAction(repo, home, { action: "stage", paths: ["README.md"] });
		await runGitAction(repo, home, { action: "commit", message: "Feature edit", confirm: true });

		await runGitAction(repo, home, { action: "switch", branch: "main" });
		await writeFile(join(repo, "README.md"), "FROM MAIN\n", "utf8");
		await runGitAction(repo, home, { action: "stage", paths: ["README.md"] });
		await runGitAction(repo, home, { action: "commit", message: "Main edit", confirm: true });

		// Safe delete refuses unmerged branch.
		await assert.rejects(
			() => runGitAction(repo, home, { action: "branch-delete", branch: "feat-conflict", confirm: true }),
			/not fully merged/i,
		);

		// Conflicting merge locates conflicted file cleanly.
		const mergeRes = await runGitAction(repo, home, { action: "merge", branch: "feat-conflict", confirm: true });
		assert.equal(mergeRes.conflicted, true);
		assert.deepEqual(mergeRes.conflictedFiles, ["README.md"]);

		const statusConflict = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(statusConflict.repo, true);
		assert.equal(statusConflict.conflicted, true);
		assert.equal(statusConflict.files.find((f) => f.path === "README.md")?.conflicted, true);

		// Resolve conflict, stage, commit, then safe delete merged branch.
		await writeFile(join(repo, "README.md"), "RESOLVED\n", "utf8");
		await runGitAction(repo, home, { action: "stage", paths: ["README.md"] });
		await runGitAction(repo, home, { action: "commit", message: "Resolve merge", confirm: true });
		await runGitAction(repo, home, { action: "branch-delete", branch: "feat-conflict", confirm: true });

		// Stash (including untracked) and pop.
		await writeFile(join(repo, "temp-untracked.txt"), "STASH_ME\n", "utf8");
		await runGitAction(repo, home, { action: "stash", message: "wip untracked" });
		let status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.files.length, 0);
		assert.equal(status.stashes.length, 1);

		await assert.rejects(() => runGitAction(repo, home, { action: "stash-pop", confirm: false }), /Confirm/i);
		await runGitAction(repo, home, { action: "stash-pop", confirm: true });
		assert.equal(await readFile(join(repo, "temp-untracked.txt"), "utf8"), "STASH_ME\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("worktrees, scoped IPC, actual session cwd, folder isolation, merge-back, and dirty removal refusal", async () => {
	const { root, home, repo } = await createTempRepo("freehand-git-wt-");
	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	try {
		await writeFile(join(home, "config.json"), JSON.stringify({ sandbox: "host" }), "utf8");
		const workspace = new DesktopWorkspace(join(root, "workspace.json"));
		const handlers = new Map();
		let terminalBusyDir = null;
		registerGitWorkbench({
			handle: (channel, fn) => handlers.set(channel, fn),
			workspace,
			homeDir: home,
			hasRunningTerminalInDir: (dir) => terminalBusyDir !== null && dir === terminalBusyDir,
			hooks: { checkGhAvailable: async () => false },
		});
		const invoke = async (channel, payload) => await handlers.get(channel)(payload);

		await workspace.applyTrust(repo, true, true);
		const initialView = workspace.view();
		assert.equal(initialView.project, repo);
		const folderTarget = initialView.projectWorkbench.target;

		// Create isolated worktree and start session in its actual cwd.
		const addResult = await invoke(channels.action, {
			target: folderTarget,
			action: "worktree-add",
			branch: "feat-wt-session",
			openInWorkspace: true,
			startSession: true,
		});
		assert.ok(addResult.worktreePath.startsWith(join(home, "worktrees")));
		assert.equal(addResult.workspace.project, addResult.worktreePath);
		assert.equal(addResult.workspace.session?.meter.workdir, addResult.worktreePath);
		const wtSessionId = addResult.workspace.session.meter.sessionId;

		// Stale target from before switching must be rejected by scoped IPC.
		await assert.rejects(
			() => invoke(channels.status, { target: folderTarget }),
			/selected workspace changed/i,
		);

		// Session-scoped Git status targets the worktree's actual cwd.
		const sessionTarget = addResult.workspace.projectWorkbench.target;
		const wtStatus = await invoke(channels.status, { target: sessionTarget });
		assert.equal(wtStatus.repo, true);
		assert.equal(wtStatus.root, addResult.worktreePath);
		assert.equal(wtStatus.branch, "feat-wt-session");
		assert.equal(wtStatus.isLinkedWorktree, true);
		assert.equal(wtStatus.mainWorktree, repo);

		// Commit in linked worktree and merge back cleanly into main.
		await writeFile(join(addResult.worktreePath, "wt-file.txt"), "WORKTREE_COMMIT\n", "utf8");
		await invoke(channels.action, { target: sessionTarget, action: "stage", paths: ["wt-file.txt"] });
		await invoke(channels.action, { target: sessionTarget, action: "commit", message: "Worktree commit", confirm: true });

		// Merge-back refused if main has uncommitted tracked changes.
		await writeFile(join(repo, "README.md"), "DIRTY_MAIN\n", "utf8");
		await assert.rejects(
			() => invoke(channels.action, { target: sessionTarget, action: "merge-back", confirm: true }),
			/uncommitted changes/i,
		);
		gitExec(repo, "checkout", "--", "README.md");

		const merged = await invoke(channels.action, { target: sessionTarget, action: "merge-back", confirm: true });
		assert.equal(merged.mergeInfo?.into, "main");
		assert.equal(await readFile(join(repo, "wt-file.txt"), "utf8"), "WORKTREE_COMMIT\n");

		// Returning to the main project keeps the linked checkout in its own folder.
		const back = await invoke(channels.action, {
			target: sessionTarget,
			action: "worktree-open",
			path: repo,
		});
		assert.equal(back.workspace.project, repo);
		const parentGroup = back.workspace.projectGroups.find((g) => g.path === repo);
		const linkedGroup = back.workspace.projectGroups.find(g => g.path === addResult.worktreePath);
		assert.ok(parentGroup && !parentGroup.sessions.some(s => s.id === wtSessionId));
		assert.ok(linkedGroup?.sessions.some(s => s.id === wtSessionId && s.cwd === addResult.worktreePath));
		assert.ok(!back.workspace.tabs.some(tab => tab.id === wtSessionId));

		// Cannot remove main worktree or current worktree.
		const mainTarget = back.workspace.projectWorkbench.target;
		await assert.rejects(
			() => invoke(channels.action, { target: mainTarget, action: "worktree-remove", path: repo, confirm: true }),
			/currently open|main repository/i,
		);

		// Dirty linked worktree MUST be refused (untracked file).
		await writeFile(join(addResult.worktreePath, "dirty.txt"), "UNCOMMITTED\n", "utf8");
		await assert.rejects(
			() => invoke(channels.action, {
				target: mainTarget,
				action: "worktree-remove",
				path: addResult.worktreePath,
				confirm: true,
			}),
			/uncommitted or untracked changes/i,
		);
		assert.equal(existsSync(addResult.worktreePath), true);

		// Clean file, test busy terminal refusal, then remove cleanly.
		await rm(join(addResult.worktreePath, "dirty.txt"));
		terminalBusyDir = addResult.worktreePath;
		await assert.rejects(
			() => invoke(channels.action, {
				target: mainTarget,
				action: "worktree-remove",
				path: addResult.worktreePath,
				confirm: true,
			}),
			/running terminals/i,
		);
		terminalBusyDir = null;

		const removed = await invoke(channels.action, {
			target: mainTarget,
			action: "worktree-remove",
			path: addResult.worktreePath,
			confirm: true,
		});
		assert.equal(existsSync(addResult.worktreePath), false);
		assert.ok(!removed.workspace?.projects.includes(addResult.worktreePath));
	} finally {
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		await rm(root, { recursive: true, force: true });
	}
});

test("isolated local bare remote fetch, pull --ff-only, push, remote validation, and PR boundaries", async () => {
	const { root, home, repo } = await createTempRepo("freehand-git-remote-");
	try {
		// Remote URL validation guards.
		assert.equal(validateRemoteUrl("https://example.invalid/org/repo.git"), "https://example.invalid/org/repo.git");
		assert.equal(validateRemoteUrl("git@example.invalid:org/repo.git"), "git@example.invalid:org/repo.git");
		assert.throws(() => validateRemoteUrl("http://example.invalid/org/repo.git"), /HTTPS/i);
		assert.throws(() => validateRemoteUrl("https://user:pass@example.invalid/org/repo.git"), /credentials/i);
		assert.throws(() => validateRemoteUrl("ext::sh -c id"), /HTTPS/i);
		assert.equal(webUrlForRemote("git@github.com:org/repo.git"), "https://github.com/org/repo");
		assert.equal(validateExternalHttpsUrl("https://github.com/org/repo/compare/main...feat?expand=1"), "https://github.com/org/repo/compare/main...feat?expand=1");
		assert.throws(() => validateExternalHttpsUrl("javascript:alert(1)"), /HTTPS/i);

		// Add/remove dummy HTTPS remote (config-only, zero network).
		await runGitAction(repo, home, {
			action: "remote-add",
			name: "upstream-demo",
			url: "https://example.invalid/org/demo.git",
			confirm: true,
		});
		await runGitAction(repo, home, { action: "remote-remove", name: "upstream-demo", confirm: true });

		// Isolated local bare remote for real push/fetch/pull --ff-only tests.
		const bare = join(root, "origin.git");
		await mkdir(bare);
		gitExec(bare, "init", "--bare", "-b", "main");
		gitExec(repo, "remote", "add", "origin", bare);

		// Push requires explicit confirm and sets upstream without force.
		await assert.rejects(() => runGitAction(repo, home, { action: "push", confirm: false }), /Confirm/i);
		await runGitAction(repo, home, { action: "push", upstream: "origin", confirm: true });

		// Create a second isolated clone to push an upstream commit, then test fetch + pull --ff-only.
		const peer = join(root, "peer");
		gitExec(root, "clone", bare, peer);
		gitExec(peer, "config", "user.name", "Peer");
		gitExec(peer, "config", "user.email", "peer@example.invalid");
		await writeFile(join(peer, "peer.txt"), "FROM_PEER\n", "utf8");
		gitExec(peer, "add", "peer.txt");
		gitExec(peer, "commit", "-m", "Peer commit");
		gitExec(peer, "push", "origin", "main");

		await runGitAction(repo, home, { action: "fetch", confirm: true });
		let status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.repo, true);
		assert.equal(status.behind, 1);

		await runGitAction(repo, home, { action: "pull", confirm: true });
		assert.equal(await readFile(join(repo, "peer.txt"), "utf8"), "FROM_PEER\n");

		// Diverged history must be refused by pull --ff-only.
		await writeFile(join(peer, "peer-diverge.txt"), "PEER_DIVERGE\n", "utf8");
		gitExec(peer, "add", "peer-diverge.txt");
		gitExec(peer, "commit", "-m", "Peer diverge");
		gitExec(peer, "push", "origin", "main");

		await writeFile(join(repo, "local-diverge.txt"), "LOCAL_DIVERGE\n", "utf8");
		await runGitAction(repo, home, { action: "stage", paths: ["local-diverge.txt"] });
		await runGitAction(repo, home, { action: "commit", message: "Local diverge", confirm: true });
		await assert.rejects(
			() => runGitAction(repo, home, { action: "pull", confirm: true }),
			/fast-forward|Not possible/i,
		);

		// PR boundaries:
		// 1) Refused on default branch.
		await assert.rejects(
			() => runGitAction(repo, home, { action: "create-pr", confirm: true }, { checkGhAvailable: async () => false }),
			/Create a branch/i,
		);

		// 2) Feature branch pushed to local bare remote -> refused because local bare path is not GitHub web URL.
		await runGitAction(repo, home, { action: "branch-create", branch: "feat-pr-check" });
		await writeFile(join(repo, "pr.txt"), "PR_CONTENT\n", "utf8");
		await runGitAction(repo, home, { action: "stage", paths: ["pr.txt"] });
		await runGitAction(repo, home, { action: "commit", message: "PR change", confirm: true });
		await runGitAction(repo, home, { action: "push", upstream: "origin", confirm: true });
		await assert.rejects(
			() => runGitAction(repo, home, { action: "create-pr", confirm: true }, { checkGhAvailable: async () => false }),
			/GitHub-compatible remote URL/i,
		);

		// 3) Already pushed (ahead === 0) with remote URL rewritten to https://github.com/example/demo.git:
		//    zero network push occurs; tests compare-url fallback AND gh CLI path via stub!
		gitExec(repo, "remote", "set-url", "origin", "https://github.com/example/demo.git");
		const prCompare = await runGitAction(
			repo,
			home,
			{ action: "create-pr", confirm: true },
			{ checkGhAvailable: async () => false },
		);
		assert.equal(prCompare.pr?.mode, "compare-url");
		assert.equal(prCompare.pr?.created, false);
		assert.equal(prCompare.pr?.url, "https://github.com/example/demo/compare/main...feat-pr-check?expand=1");

		const ghCalls = [];
		const prGh = await runGitAction(
			repo,
			home,
			{ action: "create-pr", title: "Demo PR", body: "Summary", confirm: true },
			{
				checkGhAvailable: async () => true,
				runGhPrCreate: async (_cwd, args) => {
					ghCalls.push(args);
					return "https://github.com/example/demo/pull/42\n";
				},
			},
		);
		assert.equal(prGh.pr?.mode, "gh");
		assert.equal(prGh.pr?.created, true);
		assert.equal(prGh.pr?.url, "https://github.com/example/demo/pull/42");
		assert.equal(ghCalls.length, 1);
		assert.deepEqual(ghCalls[0], ["pr", "create", "--head", "feat-pr-check", "--base", "main", "--title", "Demo PR", "--body", "Summary"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
