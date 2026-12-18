import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	planGitPush,
	readGitCommitDiff,
	readGitDiff,
	readGitStatus,
	resolvePushTarget,
	runGitAction,
	validateExternalHttpsUrl,
	validateRemoteUrl,
	webUrlForRemote,
} from "../dist/git-workbench-core.js";
import { parseGitActionRequest, registerGitWorkbench } from "../dist/git-workbench-main.js";
import { gitWorkbenchChannels as channels } from "../dist/git-workbench-protocol.js";
import { DesktopWorkspace } from "../dist/workspace.js";

async function startLoopbackHttpsGitServer(root, relRepoPath = "example/demo.git") {
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			join(root, "tls-key.pem"),
			"-out",
			join(root, "tls-cert.pem"),
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	const srvRoot = join(root, "https-git-srv");
	const bareDir = join(srvRoot, ...relRepoPath.split("/"));
	mkdirSync(bareDir, { recursive: true });
	gitExec(bareDir, "init", "--bare");
	gitExec(bareDir, "config", "http.receivepack", "true");
	const backendBin = join(gitExec(bareDir, "--exec-path"), process.platform === "win32" ? "git-http-backend.exe" : "git-http-backend");
	const server = https.createServer(
		{
			key: readFileSync(join(root, "tls-key.pem")),
			cert: readFileSync(join(root, "tls-cert.pem")),
		},
		(req, res) => {
			const parsed = new URL(req.url ?? "/", "https://127.0.0.1");
			const env = {
				PATH: process.env.PATH,
				GIT_PROJECT_ROOT: srvRoot,
				GIT_HTTP_EXPORT_ALL: "1",
				REQUEST_METHOD: req.method ?? "GET",
				PATH_INFO: parsed.pathname,
				QUERY_STRING: parsed.search.slice(1),
				REMOTE_USER: "test",
				REMOTE_ADDR: "127.0.0.1",
			};
			if (req.headers["content-type"]) env.CONTENT_TYPE = req.headers["content-type"];
			if (req.headers["content-length"]) env.CONTENT_LENGTH = req.headers["content-length"];
			const child = spawn(backendBin, [], { env });
			if (req.method === "GET" || req.method === "HEAD") child.stdin.end();
			else req.pipe(child.stdin);
			let headerDone = false;
			let buf = Buffer.alloc(0);
			child.stdout.on("data", (chunk) => {
				if (headerDone) {
					res.write(chunk);
					return;
				}
				buf = Buffer.concat([buf, chunk]);
				let idx = buf.indexOf("\r\n\r\n");
				let sepLen = 4;
				if (idx < 0) {
					idx = buf.indexOf("\n\n");
					sepLen = 2;
				}
				if (idx < 0) return;
				headerDone = true;
				const rawHdr = buf.subarray(0, idx).toString("utf8");
				let status = 200;
				const headers = { Connection: "close" };
				for (const line of rawHdr.split(/\r?\n/)) {
					const colon = line.indexOf(":");
					if (colon <= 0) continue;
					const key = line.slice(0, colon).trim();
					const val = line.slice(colon + 1).trim();
					if (key.toLowerCase() === "status") status = Number.parseInt(val, 10) || 200;
					else headers[key] = val;
				}
				res.writeHead(status, headers);
				const rest = buf.subarray(idx + sepLen);
				if (rest.length > 0) res.write(rest);
			});
			child.stdout.on("end", () => {
				if (!headerDone) res.writeHead(500);
				res.end();
			});
		},
	);
	await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const port = server.address().port;
	const repoPathNoGit = relRepoPath.replace(/\.git$/, "");
	return {
		bareDir,
		remoteUrl: `https://127.0.0.1:${port}/${relRepoPath}`,
		webBaseUrl: `https://127.0.0.1:${port}/${repoPathNoGit}`,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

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

test("status follows chained symbolic refs for local and remote HEAD and matches the push plan", async () => {
	const { root, repo } = await createTempRepo("freehand-git-symref-");
	try {
		gitExec(repo, "remote", "add", "origin", "https://example.com/team/repo.git");
		gitExec(repo, "config", "push.default", "current");
		await writeFile(join(repo, "README.md"), "changed\n");
		gitExec(repo, "stash", "push", "-m", "saved work");
		gitExec(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
		gitExec(repo, "symbolic-ref", "HEAD", "refs/heads/alias");
		gitExec(repo, "update-ref", "refs/remotes/origin/trunk", "HEAD");
		gitExec(repo, "symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/trunk");
		gitExec(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/alias");

		for (const packed of [false, true]) {
			if (packed) gitExec(repo, "pack-refs", "--all", "--prune");
			const status = await readGitStatus(repo, { checkGhAvailable: async () => false });
			assert.equal(status.repo, true);
			assert.equal(status.branch, "main");
			assert.equal(status.defaultBranch, "trunk");
			assert.equal(status.pushTo, "origin/main");
			assert.equal(status.stashes.length, 1);
			const plan = await planGitPush(repo);
			assert.equal(status.pushTarget.branch, plan.branch);
			assert.equal(status.pushTarget.into, plan.into);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("push planning rejects HEAD as a destination branch name", async () => {
	const { root, repo } = await createTempRepo("freehand-git-head-name-");
	try {
		gitExec(repo, "remote", "add", "origin", "https://example.com/team/repo.git");
		gitExec(repo, "config", "remote.origin.push", "HEAD:refs/heads/HEAD");
		const status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.pushTarget, null);
		await assert.rejects(() => planGitPush(repo), /does not name one branch/i);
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

		// 3) Real loopback HTTPS Git remote: idempotent push publishes to verified HTTPS destination
		//    and tests both compare-url fallback and gh CLI path via stub!
		const httpsGit = await startLoopbackHttpsGitServer(root, "example/demo.git");
		try {
			gitExec(repo, "config", "http.sslVerify", "false");
			gitExec(repo, "config", "http.proxy", "");
			gitExec(repo, "remote", "set-url", "origin", httpsGit.remoteUrl);
			const prCompare = await runGitAction(
				repo,
				home,
				{ action: "create-pr", confirm: true },
				{ checkGhAvailable: async () => false },
			);
			assert.equal(prCompare.pr?.mode, "compare-url");
			assert.equal(prCompare.pr?.created, false);
			assert.equal(prCompare.pr?.url, `${httpsGit.webBaseUrl}/compare/main...feat-pr-check?expand=1`);

			const ghCalls = [];
			const prGh = await runGitAction(
				repo,
				home,
				{ action: "create-pr", title: "Demo PR", body: "Summary", confirm: true },
				{
					checkGhAvailable: async () => true,
					runGhPrCreate: async (_cwd, args) => {
						ghCalls.push(args);
						return `${httpsGit.webBaseUrl}/pull/42\n`;
					},
				},
			);
			assert.equal(prGh.pr?.mode, "gh");
			assert.equal(prGh.pr?.created, true);
			assert.equal(prGh.pr?.url, `${httpsGit.webBaseUrl}/pull/42`);
			assert.equal(ghCalls.length, 1);
			assert.deepEqual(ghCalls[0], [
				"pr",
				"create",
				"--repo",
				httpsGit.webBaseUrl,
				"--head",
				"feat-pr-check",
				"--base",
				"main",
				"--title",
				"Demo PR",
				"--body",
				"Summary",
			]);
		} finally {
			httpsGit.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("workbench push honors push.gpgSign refusal semantics and status handles repository directories containing newlines", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-git-p21-")));
	try {
		const home = join(root, "home");
		await mkdir(home, { recursive: true });

		// 1. Repository-local push.gpgSign=true against a bare remote without signed-push support is refused
		//    and leaves the remote target ref absent (while if-asked and false follow Git's policy).
		const signedRepo = join(root, "signed-repo");
		const unsignedBare = join(root, "unsigned-origin.git");
		await mkdir(signedRepo, { recursive: true });
		await mkdir(unsignedBare, { recursive: true });
		gitExec(unsignedBare, "init", "--bare", "-b", "main");
		gitExec(signedRepo, "init", "-b", "main");
		gitExec(signedRepo, "config", "user.name", "Tester");
		gitExec(signedRepo, "config", "user.email", "tester@example.invalid");
		await writeFile(join(signedRepo, "hello.txt"), "SIGNED_CHECK\n", "utf8");
		gitExec(signedRepo, "add", "hello.txt");
		gitExec(signedRepo, "commit", "-m", "Initial commit");
		gitExec(signedRepo, "remote", "add", "origin", unsignedBare);
		gitExec(signedRepo, "config", "push.gpgSign", "true");

		const hasRemoteMain = () => {
			try {
				gitExec(unsignedBare, "show-ref", "--verify", "--quiet", "refs/heads/main");
				return true;
			} catch {
				return false;
			}
		};

		const planned = await planGitPush(signedRepo, "origin");
		await assert.rejects(
			() =>
				runGitAction(signedRepo, home, {
					action: "push",
					upstream: "origin",
					confirm: true,
					expect: {
						branch: planned.branch,
						remote: planned.remote,
						into: planned.into,
						pushUrls: planned.pushUrls,
					},
				}),
			/does not support --signed push|gpg failed to sign|signing failed/i,
		);
		assert.equal(hasRemoteMain(), false, "refused signed push must not create refs/heads/main on bare remote");

		// Invalid push.gpgSign values are also refused fail-closed via Git's native parser without mutating the remote ref:
		gitExec(signedRepo, "config", "push.gpgSign", "invalid-mode");
		await assert.rejects(
			() =>
				runGitAction(signedRepo, home, {
					action: "push",
					upstream: "origin",
					confirm: true,
					expect: {
						branch: planned.branch,
						remote: planned.remote,
						into: planned.into,
						pushUrls: planned.pushUrls,
					},
				}),
			/invalid value for 'push\.gpgsign'|bad boolean config value/i,
		);
		assert.equal(hasRemoteMain(), false);

		// Non-zero hex/scaled Git boolean spellings (`0x1`) also require signing and are refused against unsigned remotes:
		gitExec(signedRepo, "config", "push.gpgSign", "0x1");
		await assert.rejects(
			() =>
				runGitAction(signedRepo, home, {
					action: "push",
					upstream: "origin",
					confirm: true,
					expect: {
						branch: planned.branch,
						remote: planned.remote,
						into: planned.into,
						pushUrls: planned.pushUrls,
					},
				}),
			/does not support --signed push|gpg failed to sign|signing failed/i,
		);
		assert.equal(hasRemoteMain(), false);

		// Valid Git false integer spellings (`0x0` and `0k`) and `if-asked` are accepted natively by the workbench:
		for (const [idx, falseSpelling] of ["0x0", "0k", "if-asked"].entries()) {
			await writeFile(join(signedRepo, "hello.txt"), `SIGNED_CHECK_${idx}_${falseSpelling}\n`, "utf8");
			gitExec(signedRepo, "add", "hello.txt");
			gitExec(signedRepo, "commit", "-m", `Commit ${falseSpelling}`);
			gitExec(signedRepo, "config", "push.gpgSign", falseSpelling);
			const nextPlan = await planGitPush(signedRepo, "origin");
			await runGitAction(signedRepo, home, {
				action: "push",
				upstream: "origin",
				confirm: true,
				expect: {
					branch: nextPlan.branch,
					remote: nextPlan.remote,
					into: nextPlan.into,
					pushUrls: nextPlan.pushUrls,
				},
			});
			assert.equal(
				gitExec(unsignedBare, "rev-parse", "refs/heads/main"),
				gitExec(signedRepo, "rev-parse", "HEAD"),
				`push.gpgSign=${falseSpelling} should publish HEAD to refs/heads/main`,
			);
		}

		// 2. Repository directories containing an embedded newline (`line\nbreak`) or a POSIX trailing carriage return (`trailing-cr\r`)
		//    resolve status, staged entries, and diffs cleanly:
		if (process.platform !== "win32") {
			const controlRepo = join(root, "normal");
			const newlineRepo = join(root, "line\nbreak");
			const crRepo = join(root, "trailing-cr\r");
			for (const dir of [controlRepo, newlineRepo, crRepo]) {
				await mkdir(dir, { recursive: true });
				gitExec(dir, "init", "-b", "main");
				gitExec(dir, "config", "user.name", "Tester");
				gitExec(dir, "config", "user.email", "tester@example.invalid");
				await writeFile(join(dir, "sample"), "NEWLINE_REPO_SAMPLE\n", "utf8");
				gitExec(dir, "add", "sample");
			}
			const controlStatus = await readGitStatus(controlRepo, { checkGhAvailable: async () => false });
			for (const specialRepo of [newlineRepo, crRepo]) {
				const specialStatus = await readGitStatus(specialRepo, { checkGhAvailable: async () => false });
				assert.equal(specialStatus.repo, true);
				assert.equal(specialStatus.root, specialRepo);
				assert.equal(specialStatus.mainWorktree, specialRepo);
				assert.deepEqual(specialStatus.files, controlStatus.files);
				assert.equal(specialStatus.files.length, 1);
				assert.equal(specialStatus.files[0]?.path, "sample");
				assert.equal(specialStatus.files[0]?.staged, true);

				const stagedDiff = await readGitDiff(specialRepo, { path: "sample", staged: true });
				assert.match(stagedDiff.patch, /\+NEWLINE_REPO_SAMPLE/);
			}
		}

		// 3. `push.default` policy (`nothing`, `simple`, `current`, `upstream`) and `remote.<name>.push` / `mirror` are honored
		//    for a local branch (`topic`) tracking a differently named upstream (`origin/main`), verifying both plans and remote refs:
		{
			const policyRepo = join(root, "policy-repo");
			const policyBare = join(root, "policy-origin.git");
			await mkdir(policyRepo, { recursive: true });
			await mkdir(policyBare, { recursive: true });
			gitExec(policyBare, "init", "--bare", "-b", "main");
			gitExec(policyRepo, "init", "-b", "main");
			gitExec(policyRepo, "config", "user.name", "Tester");
			gitExec(policyRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(policyRepo, "base.txt"), "MAIN_BASE\n", "utf8");
			gitExec(policyRepo, "add", "base.txt");
			gitExec(policyRepo, "commit", "-m", "Base on main");
			const baseSha = gitExec(policyRepo, "rev-parse", "HEAD");
			gitExec(policyRepo, "remote", "add", "origin", policyBare);
			gitExec(policyRepo, "push", "-u", "origin", "main");
			assert.equal(gitExec(policyBare, "rev-parse", "refs/heads/main"), baseSha);

			gitExec(policyRepo, "checkout", "-b", "topic", "--track", "origin/main");
			await writeFile(join(policyRepo, "topic.txt"), "TOPIC_COMMIT\n", "utf8");
			gitExec(policyRepo, "add", "topic.txt");
			gitExec(policyRepo, "commit", "-m", "Commit on topic");
			const topicSha = gitExec(policyRepo, "rev-parse", "HEAD");
			assert.notEqual(topicSha, baseSha);

			const remoteRef = (ref) => {
				try {
					return gitExec(policyBare, "rev-parse", "--verify", "--quiet", ref);
				} catch {
					return null;
				}
			};

			// (a) `push.default=nothing` and `push.default=simple` both refuse `topic -> origin/main` and leave remote `main` untouched:
			for (const blockedPolicy of ["nothing", "simple"]) {
				gitExec(policyRepo, "config", "push.default", blockedPolicy);
				const st = await readGitStatus(policyRepo, { checkGhAvailable: async () => false });
				assert.equal(st.repo, true);
				assert.equal(st.pushTarget, null, `readGitStatus must return pushTarget=null under push.default=${blockedPolicy}`);
				assert.equal(st.pushTo, "");
				await assert.rejects(() => planGitPush(policyRepo), /does not name one branch/i);
				await assert.rejects(
					() =>
						runGitAction(policyRepo, home, {
							action: "push",
							confirm: true,
							expect: {
								branch: "topic",
								remote: "origin",
								into: "main",
								pushUrls: [policyBare],
							},
						}),
					/does not name one branch/i,
				);
				assert.equal(remoteRef("refs/heads/main"), baseSha, `remote main must stay at base under push.default=${blockedPolicy}`);
				assert.equal(remoteRef("refs/heads/topic"), null);
			}

			// (b) `push.default=current` plans and pushes `topic -> origin/topic` while keeping remote `main` at `baseSha`:
			gitExec(policyRepo, "config", "push.default", "current");
			const currentSt = await readGitStatus(policyRepo, { checkGhAvailable: async () => false });
			assert.equal(currentSt.repo, true);
			assert.deepEqual(currentSt.pushTarget, {
				branch: "topic",
				remote: "origin",
				into: "topic",
				pushUrls: [policyBare],
			});
			const currentPlan = await planGitPush(policyRepo);
			assert.equal(currentPlan.into, "topic");
			await runGitAction(policyRepo, home, {
				action: "push",
				confirm: true,
				expect: currentSt.pushTarget,
			});
			assert.equal(remoteRef("refs/heads/topic"), topicSha, "push.default=current must advance refs/heads/topic");
			assert.equal(remoteRef("refs/heads/main"), baseSha, "push.default=current must not advance refs/heads/main");

			// (c) Wildcard `remote.origin.push` and `remote.origin.mirror=true` refuse ambiguous multi-ref pushes:
			gitExec(policyRepo, "config", "remote.origin.push", "refs/heads/*:refs/heads/ns/*");
			assert.equal((await readGitStatus(policyRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			await assert.rejects(() => planGitPush(policyRepo), /does not name one branch/i);
			gitExec(policyRepo, "config", "--unset", "remote.origin.push");

			gitExec(policyRepo, "config", "remote.origin.mirror", "true");
			assert.equal((await readGitStatus(policyRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			await assert.rejects(() => planGitPush(policyRepo), /does not name one branch|mirror remote/i);
			gitExec(policyRepo, "config", "--unset", "remote.origin.mirror");

			// (d) `push.default=upstream` plans and pushes `topic -> origin/main`:
			gitExec(policyRepo, "config", "push.default", "upstream");
			const upstreamSt = await readGitStatus(policyRepo, { checkGhAvailable: async () => false });
			assert.equal(upstreamSt.repo, true);
			assert.deepEqual(upstreamSt.pushTarget, {
				branch: "topic",
				remote: "origin",
				into: "main",
				pushUrls: [policyBare],
			});
			await runGitAction(policyRepo, home, {
				action: "push",
				confirm: true,
				expect: upstreamSt.pushTarget,
			});
			assert.equal(remoteRef("refs/heads/main"), topicSha, "push.default=upstream should advance refs/heads/main");
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("workbench push planner matches Git refspec disambiguation, large config cutoffs, multi-merge refusal, and HEAD refspecs", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-git-p25-")));
	try {
		const home = join(root, "home");
		await mkdir(home, { recursive: true });

		const gitDryRun = (cwd) =>
			spawnSync("git", ["push", "--porcelain", "--dry-run"], {
				cwd,
				encoding: "utf8",
				env: {
					...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
			});

		// 1. Unqualified source collision (`topic` branch + `topic` local tag) and remote-only destination tag (`refs/tags/release`)
		//    are refused without creating remote branches, while unambiguous `topic:refs/heads/review` and source-only `HEAD` succeed:
		{
			const refRepo = join(root, "ref-repo");
			const refBare = join(root, "ref-origin.git");
			await mkdir(refRepo, { recursive: true });
			await mkdir(refBare, { recursive: true });
			gitExec(refBare, "init", "--bare", "-b", "main");
			gitExec(refRepo, "init", "-b", "main");
			gitExec(refRepo, "config", "user.name", "Tester");
			gitExec(refRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(refRepo, "f.txt"), "BASE\n", "utf8");
			gitExec(refRepo, "add", "f.txt");
			gitExec(refRepo, "commit", "-m", "Base");
			const baseSha = gitExec(refRepo, "rev-parse", "HEAD");
			gitExec(refRepo, "remote", "add", "origin", refBare);
			gitExec(refRepo, "push", "-u", "origin", "main");

			// Seed remote-only tags `refs/tags/release` and `refs/tags/topic` on bare remote (neither exists locally yet):
			gitExec(refBare, "update-ref", "refs/tags/release", baseSha);
			gitExec(refBare, "update-ref", "refs/tags/topic", baseSha);

			gitExec(refRepo, "checkout", "-b", "topic", "--track", "origin/main");
			await writeFile(join(refRepo, "f.txt"), "TOPIC_V1\n", "utf8");
			gitExec(refRepo, "add", "f.txt");
			gitExec(refRepo, "commit", "-m", "Topic v1");
			const topicSha1 = gitExec(refRepo, "rev-parse", "HEAD");

			const bareRef = (ref) => {
				try {
					return gitExec(refBare, "rev-parse", "--verify", "--quiet", ref);
				} catch {
					return null;
				}
			};

			// (1a) Remote-only `refs/tags/release` with unqualified destination `remote.origin.push=refs/heads/topic:release`:
			gitExec(refRepo, "config", "remote.origin.push", "refs/heads/topic:release");
			const remoteTagDry = gitDryRun(refRepo);
			assert.notEqual(remoteTagDry.status, 0, "native Git rejects pushing unqualified dst matching existing remote tag");
			assert.equal((await readGitStatus(refRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			await assert.rejects(() => planGitPush(refRepo), /does not name one branch/i);
			await assert.rejects(
				() =>
					runGitAction(refRepo, home, {
						action: "push",
						confirm: true,
						expect: {
							branch: "topic",
							remote: "origin",
							into: "release",
							pushUrls: [refBare],
						},
					}),
				/does not name one branch/i,
			);
			assert.equal(bareRef("refs/heads/release"), null, "must not create refs/heads/release on remote");
			assert.equal(bareRef("refs/tags/release"), baseSha, "remote refs/tags/release must remain untouched");

			// (1b) Source-only `remote.origin.push=HEAD` on attached `topic` matches Git porcelain `HEAD:refs/heads/topic`
			//      even when `refs/tags/topic` exists on the remote:
			gitExec(refRepo, "config", "remote.origin.push", "HEAD");
			const headDry = gitDryRun(refRepo);
			assert.equal(headDry.status, 0);
			assert.match(headDry.stdout, /HEAD:refs\/heads\/topic/);
			const headStatus = await readGitStatus(refRepo, { checkGhAvailable: async () => false });
			assert.deepEqual(headStatus.pushTarget, {
				branch: "topic",
				remote: "origin",
				into: "topic",
				pushUrls: [refBare],
			});
			const headPlan = await planGitPush(refRepo);
			assert.equal(headPlan.into, "topic");
			assert.equal(headPlan.setUpstream, false);
			await runGitAction(refRepo, home, {
				action: "push",
				confirm: true,
				expect: headStatus.pushTarget,
			});
			assert.equal(bareRef("refs/heads/topic"), topicSha1);
			assert.equal(bareRef("refs/tags/topic"), baseSha, "remote tag topic must remain untouched");

			// (1c) Unambiguous short source `topic:refs/heads/review` succeeds when no local `topic` tag exists
			//      (even with `refs/remotes/origin/topic` present locally), then refuses as soon as local `refs/tags/topic` is created:
			gitExec(refRepo, "update-ref", "refs/remotes/origin/topic", topicSha1);
			await writeFile(join(refRepo, "f.txt"), "TOPIC_V2\n", "utf8");
			gitExec(refRepo, "add", "f.txt");
			gitExec(refRepo, "commit", "-m", "Topic v2");
			const topicSha2 = gitExec(refRepo, "rev-parse", "HEAD");

			gitExec(refRepo, "config", "remote.origin.push", "topic:refs/heads/review");
			assert.equal(gitDryRun(refRepo).status, 0);
			const shortOkStatus = await readGitStatus(refRepo, { checkGhAvailable: async () => false });
			assert.deepEqual(shortOkStatus.pushTarget, {
				branch: "topic",
				remote: "origin",
				into: "review",
				pushUrls: [refBare],
			});
			await runGitAction(refRepo, home, {
				action: "push",
				confirm: true,
				expect: shortOkStatus.pushTarget,
			});
			assert.equal(bareRef("refs/heads/review"), topicSha2);

			// Add local tag `topic` -> collides with `refs/heads/topic`:
			gitExec(refRepo, "tag", "topic", baseSha);
			const localCollisionDry = gitDryRun(refRepo);
			assert.notEqual(localCollisionDry.status, 0);
			assert.match(localCollisionDry.stderr, /matches more than one/);
			assert.equal((await readGitStatus(refRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			await assert.rejects(() => planGitPush(refRepo), /does not name one branch/i);

			// Also verify `refs/%s` collision (`tags/v1` branch vs `refs/tags/v1` local tag):
			gitExec(refRepo, "tag", "v1", baseSha);
			gitExec(refRepo, "checkout", "-b", "tags/v1", "--track", "origin/main");
			gitExec(refRepo, "config", "remote.origin.push", "tags/v1:refs/heads/review2");
			assert.notEqual(gitDryRun(refRepo).status, 0);
			assert.equal((await readGitStatus(refRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			await assert.rejects(() => planGitPush(refRepo), /does not name one branch/i);
		}

		// 2. Multiple `branch.<name>.merge` entries refuse policies requiring one upstream (`upstream`, `tracking`, same-remote `simple`)
		//    while allowing `current` and triangular `simple`; explicit empty `pushRemote=""` also refuses:
		{
			const multiRepo = join(root, "multi-repo");
			const multiOrigin = join(root, "multi-origin.git");
			const multiFork = join(root, "multi-fork.git");
			await mkdir(multiRepo, { recursive: true });
			await mkdir(multiOrigin, { recursive: true });
			await mkdir(multiFork, { recursive: true });
			gitExec(multiOrigin, "init", "--bare", "-b", "main");
			gitExec(multiFork, "init", "--bare", "-b", "main");
			gitExec(multiRepo, "init", "-b", "main");
			gitExec(multiRepo, "config", "user.name", "Tester");
			gitExec(multiRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(multiRepo, "m.txt"), "MAIN\n", "utf8");
			gitExec(multiRepo, "add", "m.txt");
			gitExec(multiRepo, "commit", "-m", "Main");
			gitExec(multiRepo, "remote", "add", "origin", multiOrigin);
			gitExec(multiRepo, "remote", "add", "fork", multiFork);
			gitExec(multiRepo, "push", "-u", "origin", "main");

			gitExec(multiRepo, "checkout", "-b", "topic", "--track", "origin/main");
			gitExec(multiRepo, "config", "--add", "branch.topic.merge", "refs/heads/second");

			for (const blockedMode of ["upstream", "tracking", "simple"]) {
				gitExec(multiRepo, "config", "push.default", blockedMode);
				const dry = gitDryRun(multiRepo);
				assert.equal(dry.status, 128);
				assert.match(dry.stderr, /multiple upstream branches/);
				assert.equal((await readGitStatus(multiRepo, { checkGhAvailable: async () => false })).pushTarget, null);
				await assert.rejects(() => planGitPush(multiRepo), /does not name one branch/i);
			}

			gitExec(multiRepo, "config", "push.default", "current");
			assert.equal(gitDryRun(multiRepo).status, 0);
			assert.equal((await readGitStatus(multiRepo, { checkGhAvailable: async () => false })).pushTarget?.into, "topic");

			gitExec(multiRepo, "config", "push.default", "simple");
			gitExec(multiRepo, "config", "branch.topic.pushRemote", "fork");
			assert.equal(gitDryRun(multiRepo).status, 0);
			assert.deepEqual((await readGitStatus(multiRepo, { checkGhAvailable: async () => false })).pushTarget, {
				branch: "topic",
				remote: "fork",
				into: "topic",
				pushUrls: [multiFork],
			});

			gitExec(multiRepo, "config", "branch.topic.pushRemote", "");
			assert.equal(gitDryRun(multiRepo).status, 128);
			assert.equal((await readGitStatus(multiRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			await assert.rejects(() => planGitPush(multiRepo), /does not name one branch/i);
		}

		// 3. Decisive `push.default=nothing` placed beyond 1,000,000 bytes of preceding Git configuration is honored without truncation:
		{
			const bigRepo = join(root, "big-cfg-repo");
			const bigBare = join(root, "big-cfg-origin.git");
			await mkdir(bigRepo, { recursive: true });
			await mkdir(bigBare, { recursive: true });
			gitExec(bigBare, "init", "--bare", "-b", "main");
			gitExec(bigRepo, "init", "-b", "topic");
			gitExec(bigRepo, "config", "user.name", "Tester");
			gitExec(bigRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(bigRepo, "b.txt"), "BIG_CFG\n", "utf8");
			gitExec(bigRepo, "add", "b.txt");
			gitExec(bigRepo, "commit", "-m", "Topic commit");
			gitExec(bigRepo, "remote", "add", "origin", bigBare);
			gitExec(bigRepo, "push", "-u", "origin", "topic");

			// Baseline before padding: same-named tracking branch `topic -> origin/topic` plans `origin/topic` under default `simple`:
			assert.equal((await readGitStatus(bigRepo, { checkGhAvailable: async () => false })).pushTarget?.into, "topic");

			// Append >1.4 MB of valid unrelated branch descriptions followed by `[push]\n\tdefault = nothing\n`:
			const cfgPath = join(bigRepo, ".git", "config");
			const descVal = "x".repeat(4000);
			const chunks = [];
			for (let i = 0; i < 360; i += 1) {
				chunks.push(`[branch "pad-${i}"]\n\tdescription = ${descVal}\n`);
			}
			chunks.push("[push]\n\tdefault = nothing\n");
			appendFileSync(cfgPath, `\n${chunks.join("")}`, "utf8");
			assert.ok(statSync(cfgPath).size > 1_450_000, "config file must exceed the 1,000,000-character display cutoff");

			const bigDry = gitDryRun(bigRepo);
			assert.equal(bigDry.status, 128);
			const bigStatus = await readGitStatus(bigRepo, { checkGhAvailable: async () => false });
			assert.equal(bigStatus.repo, true);
			assert.equal(bigStatus.pushTarget, null, "push.default=nothing beyond 1 MB must still refuse pushTarget");
			assert.equal(bigStatus.pushTo, "");
			await assert.rejects(() => planGitPush(bigRepo), /does not name one branch/i);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("workbench push preserves exact non-ASCII whitespace branch bytes, revalidates policy confirmations, handles sole non-origin remotes, and honors push.autoSetupRemote", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-git-p26-")));
	try {
		const home = join(root, "home");
		await mkdir(home, { recursive: true });

		const gitDryRun = (cwd) =>
			spawnSync("git", ["push", "--porcelain", "--dry-run"], {
				cwd,
				encoding: "utf8",
				env: {
					...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1",
				},
			});

		const readBareRef = (bareDir, ref) => {
			try {
				return gitExec(bareDir, "rev-parse", "--verify", "--quiet", ref);
			} catch {
				return null;
			}
		};

		const readOptionalConfig = (repoDir, key) => {
			try {
				return gitExec(repoDir, "config", "--get", key);
			} catch {
				return "";
			}
		};

		// 1. Exact ref byte preservation: `topic` vs `topic\u00a0` (trailing nonbreaking space) never collapses or pushes the wrong branch,
		//    and non-UTF-8 branch refs fail closed:
		{
			const nbspRepo = join(root, "nbsp-repo");
			const nbspBare = join(root, "nbsp-origin.git");
			await mkdir(nbspRepo, { recursive: true });
			await mkdir(nbspBare, { recursive: true });
			gitExec(nbspBare, "init", "--bare", "-b", "main");
			gitExec(nbspRepo, "init", "-b", "topic");
			gitExec(nbspRepo, "config", "user.name", "Tester");
			gitExec(nbspRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(nbspRepo, "file.txt"), "TOPIC_BASE\n", "utf8");
			gitExec(nbspRepo, "add", "file.txt");
			gitExec(nbspRepo, "commit", "-m", "Base on topic");
			const baseTopicSha = gitExec(nbspRepo, "rev-parse", "HEAD");
			gitExec(nbspRepo, "remote", "add", "origin", nbspBare);
			gitExec(nbspRepo, "push", "-u", "origin", "topic");
			assert.equal(readBareRef(nbspBare, "refs/heads/topic"), baseTopicSha);

			// Add an unpublished commit on `topic`:
			await writeFile(join(nbspRepo, "file.txt"), "TOPIC_UNPUBLISHED\n", "utf8");
			gitExec(nbspRepo, "add", "file.txt");
			gitExec(nbspRepo, "commit", "-m", "Unpublished on topic");
			const unpublishedTopicSha = gitExec(nbspRepo, "rev-parse", "HEAD");

			// Create and check out `topic\u00a0` from `baseTopicSha` with its own distinct commit:
			const nbspBranch = "topic\u00a0";
			gitExec(nbspRepo, "checkout", "-b", nbspBranch, baseTopicSha);
			await writeFile(join(nbspRepo, "file.txt"), "NBSP_BRANCH_COMMIT\n", "utf8");
			gitExec(nbspRepo, "add", "file.txt");
			gitExec(nbspRepo, "commit", "-m", "Commit on nbsp branch");
			const nbspSha = gitExec(nbspRepo, "rev-parse", "HEAD");
			assert.notEqual(nbspSha, unpublishedTopicSha);

			gitExec(nbspRepo, "config", "push.default", "current");
			const nativeDry = gitDryRun(nbspRepo);
			assert.equal(nativeDry.status, 0);
			assert.ok(nativeDry.stdout.includes(`refs/heads/${nbspBranch}:refs/heads/${nbspBranch}`));

			const st = await readGitStatus(nbspRepo, { checkGhAvailable: async () => false });
			assert.equal(st.repo, true);
			assert.equal(st.branch, nbspBranch);
			assert.ok(st.branches.includes("topic"));
			assert.ok(st.branches.includes(nbspBranch));
			assert.deepEqual(st.pushTarget, {
				branch: nbspBranch,
				remote: "origin",
				into: nbspBranch,
				pushUrls: [nbspBare],
			});
			assert.equal(st.pushTargetMode, "policy");
			assert.equal(st.pushSetUpstream, false);

			const parsedReq = parseGitActionRequest({
				target: { kind: "folder", selection: 1 },
				action: "push",
				mode: st.pushTargetMode,
				expectSetUpstream: st.pushSetUpstream,
				expect: st.pushTarget,
				confirm: true,
			});
			await runGitAction(nbspRepo, home, parsedReq.action);
			assert.equal(
				readBareRef(nbspBare, `refs/heads/${nbspBranch}`),
				nbspSha,
				"checked-out topic\\u00a0 branch commit must be published to refs/heads/topic\\u00a0",
			);
			assert.equal(
				readBareRef(nbspBare, "refs/heads/topic"),
				baseTopicSha,
				"sibling refs/heads/topic on remote must NOT advance to its unpublished commit",
			);

			if (process.platform !== "win32") {
				const headPath = join(nbspRepo, ".git", "HEAD");
				const savedHead = readFileSync(headPath);
				await writeFile(
					headPath,
					Buffer.concat([Buffer.from("ref: refs/heads/nonutf8-", "utf8"), Buffer.from([0xfd]), Buffer.from("\n", "utf8")]),
				);
				try {
					const nonUtf8St = await readGitStatus(nbspRepo, { checkGhAvailable: async () => false });
					assert.equal(nonUtf8St.repo, true);
					assert.equal(nonUtf8St.pushTarget, null);
					await assert.rejects(() => planGitPush(nbspRepo), /non-UTF-8/i);
				} finally {
					await writeFile(headPath, savedHead);
				}
			}
		}

		// 2. Policy-derived push vs publish-and-set-upstream confirmation distinction:
		//    changing `push.default` from `current` to `nothing` (or changing `autoSetupRemote`) while confirmation is open refuses
		//    without publishing or mutating tracking config, and confirming `push.default=current` without `autoSetupRemote` keeps tracking unset:
		{
			const staleRepo = join(root, "stale-confirm-repo");
			const staleBare = join(root, "stale-confirm-origin.git");
			await mkdir(staleRepo, { recursive: true });
			await mkdir(staleBare, { recursive: true });
			gitExec(staleBare, "init", "--bare", "-b", "main");
			gitExec(staleRepo, "init", "-b", "topic");
			gitExec(staleRepo, "config", "user.name", "Tester");
			gitExec(staleRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(staleRepo, "s.txt"), "STALE_CHECK\n", "utf8");
			gitExec(staleRepo, "add", "s.txt");
			gitExec(staleRepo, "commit", "-m", "Initial topic");
			const topicSha = gitExec(staleRepo, "rev-parse", "HEAD");
			gitExec(staleRepo, "remote", "add", "origin", staleBare);

			// First check: unconfigured publish confirmation (`mode: "publish"`, `upstream: "origin"`) rejects if policy changes to `nothing` mid-dialog:
			const publishSt = await readGitStatus(staleRepo, { checkGhAvailable: async () => false });
			assert.equal(publishSt.repo, true);
			assert.equal(publishSt.pushTargetMode, "publish");
			assert.equal(publishSt.pushSetUpstream, true);
			gitExec(staleRepo, "config", "push.default", "nothing");
			const stalePublishAction = parseGitActionRequest({
				target: { kind: "folder", selection: 1 },
				action: "push",
				upstream: publishSt.pushTarget.remote,
				mode: publishSt.pushTargetMode,
				expectSetUpstream: publishSt.pushSetUpstream,
				expect: publishSt.pushTarget,
				confirm: true,
			}).action;
			await assert.rejects(() => runGitAction(staleRepo, home, stalePublishAction), /push configuration changed/i);
			assert.equal(readBareRef(staleBare, "refs/heads/topic"), null);
			assert.equal(readOptionalConfig(staleRepo, "branch.topic.merge"), "");

			// Second check: `push.default=current` (`mode: "policy"`, `setUpstream: false`) changed to `nothing` between display and confirmation:
			gitExec(staleRepo, "config", "push.default", "current");
			const currentSt = await readGitStatus(staleRepo, { checkGhAvailable: async () => false });
			assert.equal(currentSt.repo, true);
			assert.equal(currentSt.pushTargetMode, "policy");
			assert.equal(currentSt.pushSetUpstream, false);
			assert.deepEqual(currentSt.pushTarget, {
				branch: "topic",
				remote: "origin",
				into: "topic",
				pushUrls: [staleBare],
			});

			gitExec(staleRepo, "config", "push.default", "nothing");
			assert.equal(gitDryRun(staleRepo).status, 128);
			assert.equal((await readGitStatus(staleRepo, { checkGhAvailable: async () => false })).pushTarget, null);
			const panelPolicyAction = parseGitActionRequest({
				target: { kind: "folder", selection: 1 },
				action: "push",
				mode: currentSt.pushTargetMode,
				expectSetUpstream: currentSt.pushSetUpstream,
				expect: currentSt.pushTarget,
				confirm: true,
			}).action;
			await assert.rejects(() => runGitAction(staleRepo, home, panelPolicyAction), /does not name one branch/i);
			assert.equal(readBareRef(staleBare, "refs/heads/topic"), null, "stale confirmation must not create remote branch");
			assert.equal(readOptionalConfig(staleRepo, "branch.topic.remote"), "");
			assert.equal(readOptionalConfig(staleRepo, "branch.topic.merge"), "");

			// Third check: toggling `push.autoSetupRemote=true` while `pushSetUpstream=false` confirmation is open rejects on tracking mismatch:
			gitExec(staleRepo, "config", "push.default", "current");
			gitExec(staleRepo, "config", "push.autoSetupRemote", "true");
			await assert.rejects(() => runGitAction(staleRepo, home, panelPolicyAction), /push target changed/i);
			assert.equal(readBareRef(staleBare, "refs/heads/topic"), null);
			assert.equal(readOptionalConfig(staleRepo, "branch.topic.merge"), "");

			// Fourth check: confirming `push.default=current` cleanly publishes without setting upstream tracking:
			gitExec(staleRepo, "config", "--unset", "push.autoSetupRemote");
			await runGitAction(staleRepo, home, panelPolicyAction);
			assert.equal(readBareRef(staleBare, "refs/heads/topic"), topicSha);
			assert.equal(readOptionalConfig(staleRepo, "branch.topic.remote"), "");
			assert.equal(readOptionalConfig(staleRepo, "branch.topic.merge"), "");
		}

		// 3. Sole non-origin remote (`team`): `push.default=current` targets `team/topic`, while `push.default=simple` + `remote.pushDefault=team`
		//    is non-triangular and refuses without an upstream:
		{
			const soleRepo = join(root, "sole-team-repo");
			const teamBare = join(root, "team-only.git");
			await mkdir(soleRepo, { recursive: true });
			await mkdir(teamBare, { recursive: true });
			gitExec(teamBare, "init", "--bare", "-b", "main");
			gitExec(soleRepo, "init", "-b", "topic");
			gitExec(soleRepo, "config", "user.name", "Tester");
			gitExec(soleRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(soleRepo, "t.txt"), "SOLE_TEAM\n", "utf8");
			gitExec(soleRepo, "add", "t.txt");
			gitExec(soleRepo, "commit", "-m", "Sole team commit");
			const soleSha = gitExec(soleRepo, "rev-parse", "HEAD");
			gitExec(soleRepo, "remote", "add", "team", teamBare);

			// First check `push.default=simple` + `remote.pushDefault=team` (non-triangular against sole default fetch remote `team`):
			gitExec(soleRepo, "config", "push.default", "simple");
			gitExec(soleRepo, "config", "remote.pushDefault", "team");
			assert.equal(gitDryRun(soleRepo).status, 128);
			const blockedSoleSt = await readGitStatus(soleRepo, { checkGhAvailable: async () => false });
			assert.equal(blockedSoleSt.repo, true);
			assert.equal(blockedSoleSt.pushTarget, null);
			await assert.rejects(() => planGitPush(soleRepo), /does not name one branch/i);
			assert.equal(readBareRef(teamBare, "refs/heads/topic"), null);

			// Next check `push.default=current` (no `pushDefault`) selects `team/topic`:
			gitExec(soleRepo, "config", "--unset", "remote.pushDefault");
			gitExec(soleRepo, "config", "push.default", "current");
			assert.equal(gitDryRun(soleRepo).status, 0);
			const currentSoleSt = await readGitStatus(soleRepo, { checkGhAvailable: async () => false });
			assert.equal(currentSoleSt.repo, true);
			assert.deepEqual(currentSoleSt.pushTarget, {
				branch: "topic",
				remote: "team",
				into: "topic",
				pushUrls: [teamBare],
			});
			assert.equal(currentSoleSt.pushTargetMode, "policy");
			assert.equal(currentSoleSt.pushSetUpstream, false);
			await runGitAction(soleRepo, home, {
				action: "push",
				mode: currentSoleSt.pushTargetMode,
				expectSetUpstream: currentSoleSt.pushSetUpstream,
				expect: currentSoleSt.pushTarget,
				confirm: true,
			});
			assert.equal(readBareRef(teamBare, "refs/heads/topic"), soleSha);
			assert.equal(readOptionalConfig(soleRepo, "branch.topic.merge"), "");
		}

		// 4. `push.autoSetupRemote=true` plans eligible first pushes (`push.default=upstream`) and records tracking config on execution:
		{
			const autoRepo = join(root, "autosetup-repo");
			const autoBare = join(root, "autosetup-origin.git");
			await mkdir(autoRepo, { recursive: true });
			await mkdir(autoBare, { recursive: true });
			gitExec(autoBare, "init", "--bare", "-b", "main");
			gitExec(autoRepo, "init", "-b", "topic");
			gitExec(autoRepo, "config", "user.name", "Tester");
			gitExec(autoRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(autoRepo, "a.txt"), "AUTO_SETUP\n", "utf8");
			gitExec(autoRepo, "add", "a.txt");
			gitExec(autoRepo, "commit", "-m", "Auto setup commit");
			const autoSha = gitExec(autoRepo, "rev-parse", "HEAD");
			gitExec(autoRepo, "remote", "add", "origin", autoBare);
			gitExec(autoRepo, "config", "push.default", "upstream");
			gitExec(autoRepo, "config", "push.autoSetupRemote", "true");

			assert.equal(gitDryRun(autoRepo).status, 0);
			const autoSt = await readGitStatus(autoRepo, { checkGhAvailable: async () => false });
			assert.equal(autoSt.repo, true);
			assert.deepEqual(autoSt.pushTarget, {
				branch: "topic",
				remote: "origin",
				into: "topic",
				pushUrls: [autoBare],
			});
			assert.equal(autoSt.pushTargetMode, "policy");
			assert.equal(autoSt.pushSetUpstream, true);

			const autoPlan = await planGitPush(autoRepo);
			assert.equal(autoPlan.remote, "origin");
			assert.equal(autoPlan.into, "topic");
			assert.equal(autoPlan.setUpstream, true);
			assert.equal(autoPlan.mode, "policy");

			const autoAction = parseGitActionRequest({
				target: { kind: "folder", selection: 1 },
				action: "push",
				mode: autoSt.pushTargetMode,
				expectSetUpstream: autoSt.pushSetUpstream,
				expect: autoSt.pushTarget,
				confirm: true,
			}).action;
			await runGitAction(autoRepo, home, autoAction);
			assert.equal(readBareRef(autoBare, "refs/heads/topic"), autoSha);
			assert.equal(readOptionalConfig(autoRepo, "branch.topic.remote"), "origin");
			assert.equal(readOptionalConfig(autoRepo, "branch.topic.merge"), "refs/heads/topic");
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("workbench merge/worktree-add qualify local branch refs over colliding tags, slash-containing remotes resolve exact PR base, and false autoSetupRemote spellings preserve Publish", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "freehand-git-p27-")));
	try {
		const home = join(root, "home");
		await mkdir(home, { recursive: true });

		// 1. Same-named local branch (`refs/heads/release`) and tag (`refs/tags/release`) on distinct commits:
		//    merge, worktree-add base picker, and merge-back all target the local branch ref rather than the tag:
		{
			const collideRepo = join(root, "collide-repo");
			await mkdir(collideRepo, { recursive: true });
			gitExec(collideRepo, "init", "-b", "main");
			gitExec(collideRepo, "config", "user.name", "Tester");
			gitExec(collideRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(collideRepo, "base.txt"), "MAIN_BASE\n", "utf8");
			gitExec(collideRepo, "add", "base.txt");
			gitExec(collideRepo, "commit", "-m", "Base commit");
			const baseSha = gitExec(collideRepo, "rev-parse", "HEAD");

			// Local branch `refs/heads/release` on its own commit:
			gitExec(collideRepo, "checkout", "-b", "release", baseSha);
			await writeFile(join(collideRepo, "branch-only.txt"), "FROM_BRANCH\n", "utf8");
			gitExec(collideRepo, "add", "branch-only.txt");
			gitExec(collideRepo, "commit", "-m", "Branch release commit");
			const branchSha = gitExec(collideRepo, "rev-parse", "HEAD");

			// Separate commit tagged as `refs/tags/release`:
			gitExec(collideRepo, "checkout", "--detach", baseSha);
			await writeFile(join(collideRepo, "tag-only.txt"), "FROM_TAG\n", "utf8");
			gitExec(collideRepo, "add", "tag-only.txt");
			gitExec(collideRepo, "commit", "-m", "Tag release commit");
			const tagSha = gitExec(collideRepo, "rev-parse", "HEAD");
			gitExec(collideRepo, "tag", "release", tagSha);
			assert.notEqual(branchSha, tagSha);

			gitExec(collideRepo, "checkout", "main");
			assert.equal(gitExec(collideRepo, "rev-parse", "HEAD"), baseSha);

			// (1a) Worktree base picker passes `refs/heads/release` (and bare `release` is also disambiguated to the local branch):
			const wtFromQualified = await runGitAction(collideRepo, home, {
				action: "worktree-add",
				branch: "wt-from-qualified",
				base: "refs/heads/release",
			});
			assert.equal(gitExec(wtFromQualified.worktreePath, "rev-parse", "HEAD"), branchSha);

			const wtFromDisplay = await runGitAction(collideRepo, home, {
				action: "worktree-add",
				branch: "wt-from-display",
				base: "release",
			});
			assert.equal(gitExec(wtFromDisplay.worktreePath, "rev-parse", "HEAD"), branchSha);

			// (1b) Confirmed merge of selected local branch row `release` advances `main` to `branchSha`, NOT `tagSha`:
			await runGitAction(collideRepo, home, {
				action: "merge",
				branch: "release",
				confirm: true,
			});
			assert.equal(gitExec(collideRepo, "rev-parse", "HEAD"), branchSha);
			assert.equal(existsSync(join(collideRepo, "branch-only.txt")), true);
			assert.equal(existsSync(join(collideRepo, "tag-only.txt")), false);

			// (1c) `merge-back` from a linked worktree whose branch name (`wt-from-qualified`) also collides with a tag:
			await writeFile(join(wtFromQualified.worktreePath, "wt-extra.txt"), "FROM_LINKED_BRANCH\n", "utf8");
			gitExec(wtFromQualified.worktreePath, "add", "wt-extra.txt");
			gitExec(wtFromQualified.worktreePath, "commit", "-m", "Linked worktree branch commit");
			const wtBranchSha = gitExec(wtFromQualified.worktreePath, "rev-parse", "HEAD");
			gitExec(collideRepo, "tag", "wt-from-qualified", tagSha);

			await runGitAction(wtFromQualified.worktreePath, home, {
				action: "merge-back",
				confirm: true,
			});
			assert.equal(gitExec(collideRepo, "rev-parse", "HEAD^2"), wtBranchSha);
			assert.equal(existsSync(join(collideRepo, "wt-extra.txt")), true);
			assert.equal(existsSync(join(collideRepo, "tag-only.txt")), false);
		}

		// 2. Slash-containing remote name (`team/fork`) preserves full remote name and strips exact `refs/remotes/team/fork/` prefix for PR base:
		{
			const slashRepo = join(root, "slash-remote-repo");
			await mkdir(slashRepo, { recursive: true });
			gitExec(slashRepo, "init", "-b", "main");
			gitExec(slashRepo, "config", "user.name", "Tester");
			gitExec(slashRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(slashRepo, "readme.txt"), "SLASH_REMOTE\n", "utf8");
			gitExec(slashRepo, "add", "readme.txt");
			gitExec(slashRepo, "commit", "-m", "Main base");
			const mainSha = gitExec(slashRepo, "rev-parse", "HEAD");

			gitExec(slashRepo, "remote", "add", "team/fork", "https://git.example.test/team/project.git");
			gitExec(slashRepo, "update-ref", "refs/remotes/team/fork/main", mainSha);
			gitExec(slashRepo, "symbolic-ref", "refs/remotes/team/fork/HEAD", "refs/remotes/team/fork/main");
			gitExec(slashRepo, "checkout", "-b", "feature");
			await writeFile(join(slashRepo, "feat.txt"), "FEATURE_WORK\n", "utf8");
			gitExec(slashRepo, "add", "feat.txt");
			gitExec(slashRepo, "commit", "-m", "Feature work");
			const featSha = gitExec(slashRepo, "rev-parse", "HEAD");
			gitExec(slashRepo, "update-ref", "refs/remotes/team/fork/feature", featSha);
			gitExec(slashRepo, "config", "branch.feature.remote", "team/fork");
			gitExec(slashRepo, "config", "branch.feature.merge", "refs/heads/feature");

			const st = await readGitStatus(slashRepo, { checkGhAvailable: async () => true });
			assert.equal(st.repo, true);
			assert.equal(st.primaryRemote, "team/fork");
			assert.equal(st.defaultBranch, "main");
			assert.equal(st.pushTarget?.remote, "team/fork");
			assert.equal(st.pushTarget?.into, "feature");
			assert.deepEqual(st.prTarget, {
				push: {
					branch: "feature",
					remote: "team/fork",
					into: "feature",
					pushUrls: ["https://git.example.test/team/project.git"],
				},
				repoWebUrl: "https://git.example.test/team/project",
				base: "main",
				head: "feature",
			});
		}

		// 3. Equivalent false `push.autoSetupRemote` configurations (`false`, `true` overridden by `false`, and `0x0`) all preserve Publish,
		//    matching the single-false control while invalid boolean values still refuse:
		{
			const boolRepo = join(root, "bool-autosetup-repo");
			const boolBare = join(root, "bool-autosetup-origin.git");
			await mkdir(boolRepo, { recursive: true });
			await mkdir(boolBare, { recursive: true });
			gitExec(boolBare, "init", "--bare", "-b", "main");
			gitExec(boolRepo, "init", "-b", "feature");
			gitExec(boolRepo, "config", "user.name", "Tester");
			gitExec(boolRepo, "config", "user.email", "tester@example.invalid");
			await writeFile(join(boolRepo, "f.txt"), "FALSE_SPELLINGS\n", "utf8");
			gitExec(boolRepo, "add", "f.txt");
			gitExec(boolRepo, "commit", "-m", "Untracked feature");
			gitExec(boolRepo, "remote", "add", "origin", boolBare);

			const expectedTarget = {
				branch: "feature",
				remote: "origin",
				into: "feature",
				pushUrls: [boolBare],
			};

			for (const applyFalseConfig of [
				() => {
					gitExec(boolRepo, "config", "push.autoSetupRemote", "false");
				},
				() => {
					gitExec(boolRepo, "config", "push.autoSetupRemote", "true");
					gitExec(boolRepo, "config", "--add", "push.autoSetupRemote", "false");
				},
				() => {
					gitExec(boolRepo, "config", "push.autoSetupRemote", "0x0");
				},
			]) {
				try {
					gitExec(boolRepo, "config", "--unset-all", "push.autoSetupRemote");
				} catch {
					// Not yet set.
				}
				applyFalseConfig();
				assert.equal(gitExec(boolRepo, "config", "--type=bool", "--get", "push.autoSetupRemote"), "false");

				const st = await readGitStatus(boolRepo, { checkGhAvailable: async () => false });
				assert.equal(st.repo, true);
				assert.equal(st.pushTargetMode, "publish");
				assert.equal(st.pushSetUpstream, true);
				assert.deepEqual(st.pushTarget, expectedTarget);

				const plan = await planGitPush(boolRepo, "origin", { mode: "publish" });
				assert.equal(plan.mode, "publish");
				assert.equal(plan.setUpstream, true);
				assert.equal(plan.into, "feature");
			}

			gitExec(boolRepo, "config", "--replace-all", "push.autoSetupRemote", "not-a-bool");
			const badSt = await readGitStatus(boolRepo, { checkGhAvailable: async () => false });
			assert.equal(badSt.repo, true);
			assert.equal(badSt.pushTarget, null);
			await assert.rejects(() => planGitPush(boolRepo), /does not name one branch/i);
			gitExec(boolRepo, "config", "--unset-all", "push.autoSetupRemote");

			// 4. `push.default=current` (or `nothing`) overridden by a later `push.default=simple` uses the final validated mode `simple`
			//    and preserves Publish identically to single `push.default=simple`, while an invalid earlier `push.default` still fails closed:
			for (const applyEffectiveSimple of [
				() => {
					gitExec(boolRepo, "config", "push.default", "simple");
				},
				() => {
					gitExec(boolRepo, "config", "push.default", "current");
					gitExec(boolRepo, "config", "--add", "push.default", "simple");
				},
				() => {
					gitExec(boolRepo, "config", "push.default", "nothing");
					gitExec(boolRepo, "config", "--add", "push.default", "simple");
				},
			]) {
				try {
					gitExec(boolRepo, "config", "--unset-all", "push.default");
				} catch {
					// Not yet set.
				}
				applyEffectiveSimple();
				assert.equal(gitExec(boolRepo, "config", "--get", "push.default"), "simple");

				const st = await readGitStatus(boolRepo, { checkGhAvailable: async () => false });
				assert.equal(st.repo, true);
				assert.equal(st.pushTargetMode, "publish");
				assert.equal(st.pushSetUpstream, true);
				assert.deepEqual(st.pushTarget, expectedTarget);

				const implicitPublishPlan = await planGitPush(boolRepo);
				assert.equal(implicitPublishPlan.mode, "publish");
				assert.equal(implicitPublishPlan.setUpstream, true);
				assert.equal(implicitPublishPlan.into, "feature");

				const explicitPublishPlan = await planGitPush(boolRepo, "origin", { mode: "publish" });
				assert.equal(explicitPublishPlan.mode, "publish");
				assert.equal(explicitPublishPlan.setUpstream, true);
				assert.equal(explicitPublishPlan.into, "feature");
			}

			gitExec(boolRepo, "config", "--unset-all", "push.default");
			gitExec(boolRepo, "config", "push.default", "INVALID_EARLIER");
			gitExec(boolRepo, "config", "--add", "push.default", "simple");
			assert.equal(await resolvePushTarget(boolRepo, "feature"), null);
			await assert.rejects(
				() => readGitStatus(boolRepo, { checkGhAvailable: async () => false }),
				/malformed value for push\.default|bad config/i,
			);
			await assert.rejects(() => planGitPush(boolRepo), /malformed value for push\.default|does not name one branch/i);
			gitExec(boolRepo, "config", "--unset-all", "push.default");
		}

		// 4. PATH layout with a non-regular directory named `git`, an empty PATH, or a child-relative PATH wrapper ahead of /usr/bin:
		if (process.platform !== "win32") {
			const pathRepo = join(root, "path-layout-repo");
			await mkdir(pathRepo, { recursive: true });
			gitExec(pathRepo, "init", "-b", "main");
			const shadowBin = join(root, "shadow-bin");
			const emptyBin = join(root, "empty-bin");
			const relBin = join(pathRepo, "local-bin");
			const callLog = join(root, "wrapper-calls.log");
			await mkdir(join(shadowBin, "git"), { recursive: true });
			await mkdir(emptyBin, { recursive: true });
			await mkdir(relBin, { recursive: true });
			const realGitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
			await writeFile(
				join(relBin, "git"),
				`#!/bin/sh\nprintf '1\\n' >> "${callLog}"\nexec "${realGitPath}" "$@"\n`,
				{ mode: 0o755 },
			);
			assert.notEqual(process.cwd(), pathRepo);
			const origPath = process.env.PATH;
			try {
				process.env.PATH = `${shadowBin}:${origPath ?? "/usr/bin:/bin"}`;
				const shadowSt = await readGitStatus(pathRepo, { checkGhAvailable: async () => false });
				assert.equal(shadowSt.repo, true);

				process.env.PATH = emptyBin;
				const emptySt = await readGitStatus(pathRepo, { checkGhAvailable: async () => false });
				assert.equal(emptySt.repo, false);

				await writeFile(callLog, "", "utf8");
				process.env.PATH = `${relBin}:/usr/bin:/bin`;
				const absWrapSt = await readGitStatus(pathRepo, { checkGhAvailable: async () => false });
				assert.equal(absWrapSt.repo, true);
				const absCalls = (await readFile(callLog, "utf8")).trim().split("\n").filter(Boolean).length;
				assert.ok(absCalls > 0, "expected absolute PATH wrapper to be invoked");

				await writeFile(callLog, "", "utf8");
				process.env.PATH = "local-bin:/usr/bin:/bin";
				const relWrapSt = await readGitStatus(pathRepo, { checkGhAvailable: async () => false });
				assert.equal(relWrapSt.repo, true);
				const relCalls = (await readFile(callLog, "utf8")).trim().split("\n").filter(Boolean).length;
				assert.equal(relCalls, absCalls, "relative PATH wrapper in child cwd must record identical invocation count");
			} finally {
				if (origPath === undefined) delete process.env.PATH;
				else process.env.PATH = origPath;
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
