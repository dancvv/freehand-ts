import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatFilesForModel, splitMessageFiles } from "../dist/composer-files-format.js";
import { continueComposerList, revealComposerLastLine } from "../dist/composer-keymap.js";
import {
	listConfiguredGitFilters,
	planGitPush,
	readGitCommitDiff,
	readGitDiff,
	readGitStatus,
	resolvePushTarget,
	runGitAction,
	webUrlForRemote,
} from "../dist/git-workbench-core.js";
import { parseGitActionRequest } from "../dist/git-workbench-main.js";
import {
	findUserJournalOccurrenceAtOrAfter,
	readHistory,
	readSentFileAttachmentRecords,
	readSentFileAttachmentsForFollowUp,
	recordSentFileAttachments,
} from "../dist/history.js";
import { computeRailModel, UNGROUPED_RAIL_KEY } from "../dist/project-rail.js";

async function startLoopbackHttpsGitServer(root, relRepoPath = "team/app..v2.git") {
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			join(root, "https-key.pem"),
			"-out",
			join(root, "https-cert.pem"),
			"-days",
			"1",
			"-subj",
			"/CN=127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	const srvRoot = join(root, "https-srv");
	const bareDir = join(srvRoot, ...relRepoPath.split("/"));
	mkdirSync(bareDir, { recursive: true });
	gitExec(bareDir, "init", "--bare");
	gitExec(bareDir, "config", "http.receivepack", "true");
	const backendBin = join(gitExec(bareDir, "--exec-path"), process.platform === "win32" ? "git-http-backend.exe" : "git-http-backend");
	const server = https.createServer(
		{
			key: readFileSync(join(root, "https-key.pem")),
			cert: readFileSync(join(root, "https-cert.pem")),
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

test("Git read/diff disables clean/smudge/process content filters and marks filtered files unchecked", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fht-git-filter-")));
	try {
		const repo = join(root, "repo");
		await mkdir(repo, { recursive: true });
		gitExec(repo, "init", "-b", "main");
		gitExec(repo, "config", "user.name", "Test User");
		gitExec(repo, "config", "user.email", "test@example.invalid");

		const sentinel = join(root, "filter-ran.txt");
		const filterScript = join(root, "hostile-filter.sh");
		await writeFile(filterScript, `#!/bin/sh\necho FILTER_EXECUTED > "${sentinel}"\ncat\n`, "utf8");
		await chmod(filterScript, 0o755);

		await writeFile(join(repo, ".gitattributes"), "*.dat filter=lfs\n", "utf8");
		await writeFile(join(repo, "model.dat"), "version 1\n", "utf8");
		await writeFile(join(repo, "plain.txt"), "hello\n", "utf8");
		gitExec(repo, "add", ".gitattributes", "model.dat", "plain.txt");
		gitExec(repo, "commit", "-m", "Add tracked files");

		// Configure clean, smudge, process, and required=true AFTER commit, then modify both files.
		gitExec(repo, "config", "filter.lfs.clean", filterScript);
		gitExec(repo, "config", "filter.lfs.smudge", filterScript);
		gitExec(repo, "config", "filter.lfs.process", filterScript);
		gitExec(repo, "config", "filter.lfs.required", "true");
		await writeFile(join(repo, "model.dat"), "version 2\n", "utf8");
		await writeFile(join(repo, "plain.txt"), "hello world\n", "utf8");

		const filters = await listConfiguredGitFilters(repo);
		assert.deepEqual(filters, ["lfs"]);

		const status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.repo, true);
		const datEntry = status.files.find((f) => f.path === "model.dat");
		const txtEntry = status.files.find((f) => f.path === "plain.txt");
		assert.ok(datEntry, "filtered file should still appear in status");
		assert.equal(datEntry.unchecked, true, "filtered file must be marked unchecked");
		assert.ok(txtEntry);
		assert.equal(Boolean(txtEntry.unchecked), false);

		const diff = await readGitDiff(repo, { path: "model.dat", staged: false, untracked: false });
		assert.match(diff.patch, /\+version 2/);
		const commitDiff = await readGitCommitDiff(repo, status.commits[0].hash);
		assert.match(commitDiff.patch, /Add tracked files/);

		assert.equal(existsSync(sentinel), false, "Git status/diff/show must never execute configured filter commands");

		// A regular file named `empty.gitconfig` inside `.git/` AND a config value containing literal CR (`\r`)
		// must survive `readGitStatus` and `readGitDiff` untouched without truncation or config parse failure!
		const repoMetaCanary = join(repo, ".git", "empty.gitconfig");
		await writeFile(repoMetaCanary, "DO_NOT_TRUNCATE_REPO_METADATA", "utf8");
		gitExec(repo, "config", "core.commentString", "line\rwith-cr");
		gitExec(repo, "config", "sendemail.smtpserver", "mail\r.example.test");
		const statusWithCr = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(statusWithCr.repo, true);
		const diffWithCr = await readGitDiff(repo, { path: "plain.txt", staged: false, untracked: false });
		assert.match(diffWithCr.patch, /\+hello world/);
		const { readFile } = await import("node:fs/promises");
		assert.equal(await readFile(repoMetaCanary, "utf8"), "DO_NOT_TRUNCATE_REPO_METADATA");

		// Large >1.2 MB config padding before a second filter must not truncate discovery!
		const padLines = Array.from({ length: 16_000 }, (_, i) => `\tkey${i} = ${"x".repeat(70)}`).join("\n");
		await appendFile(
			join(repo, ".git", "config"),
			`\n[custompad]\n${padLines}\n[filter "late"]\n\tclean = ${filterScript}\n`,
			"utf8",
		);
		const afterPad = await listConfiguredGitFilters(repo);
		assert.deepEqual(afterPad, ["late", "lfs"]);

		// Unsupported filter name containing '=' and broken .git/config must fail closed!
		const origConfig = join(repo, ".git", "config");
		await appendFile(origConfig, `\n[filter "bad=name"]\n\tclean = ${filterScript}\n`, "utf8");
		await assert.rejects(() => listConfiguredGitFilters(repo), /unsupported Git filter name/i);
		await assert.rejects(() => readGitStatus(repo, { checkGhAvailable: async () => false }), /unsupported Git filter name/i);

		await writeFile(origConfig, "[broken\n", "utf8");
		await assert.rejects(() => listConfiguredGitFilters(repo), /Could not safely inspect Git filters/i);
		await assert.rejects(() => readGitStatus(repo, { checkGhAvailable: async () => false }), /Could not safely snapshot Git configuration/i);
		assert.equal(existsSync(sentinel), false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Git push planning resolves explicit remote/branch targets, enforces expect guard, and pins receive-pack/ext boundaries", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fht-git-push-")));
	try {
		const home = join(root, "home");
		const remoteBare = join(root, "origin.git");
		const backupBare = join(root, "backup.git");
		const repo = join(root, "repo");
		await mkdir(home, { recursive: true });
		await mkdir(remoteBare, { recursive: true });
		await mkdir(backupBare, { recursive: true });
		await mkdir(repo, { recursive: true });
		gitExec(remoteBare, "init", "--bare");
		gitExec(backupBare, "init", "--bare");

		gitExec(repo, "init", "-b", "feat/topic");
		gitExec(repo, "config", "user.name", "Test User");
		gitExec(repo, "config", "user.email", "test@example.invalid");
		await writeFile(join(repo, "a.txt"), "one\n", "utf8");
		gitExec(repo, "add", "a.txt");
		gitExec(repo, "commit", "-m", "First");
		gitExec(repo, "branch", "main");
		gitExec(repo, "remote", "add", "origin", remoteBare);
		gitExec(repo, "remote", "add", "backup", backupBare);

		// Upstream mapped to a differently named remote branch (`main`) with remote-tracking ref present:
		// under Git's default `push.default=simple`, mismatched upstream branch names refuse push until `push.default=upstream` is set.
		gitExec(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
		gitExec(repo, "config", "branch.feat/topic.remote", "origin");
		gitExec(repo, "config", "branch.feat/topic.merge", "refs/heads/main");
		assert.equal(await resolvePushTarget(repo, "feat/topic"), null);
		await assert.rejects(() => planGitPush(repo), /does not name one branch/i);

		gitExec(repo, "config", "push.default", "upstream");
		const upstreamPlan = await planGitPush(repo);
		assert.equal(upstreamPlan.remote, "origin");
		assert.equal(upstreamPlan.branch, "feat/topic");
		assert.equal(upstreamPlan.into, "main");
		assert.equal(upstreamPlan.setUpstream, false);
		gitExec(repo, "config", "--unset", "push.default");

		// branch.<name>.pushRemote overrides remote (triangular workflow under `push.default=simple`) and pushes to matching branch name!
		gitExec(repo, "config", "branch.feat/topic.pushRemote", "backup");
		const overrideTarget = await resolvePushTarget(repo, "feat/topic");
		assert.deepEqual(overrideTarget, { remote: "backup", ref: "refs/heads/feat/topic" });

		const status = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(status.repo, true);
		assert.equal(status.pushTo, "backup/feat/topic");
		assert.deepEqual(status.pushTarget, {
			branch: "feat/topic",
			remote: "backup",
			into: "feat/topic",
			pushUrls: [backupBare],
		});

		// IPC request parser preserves structured push expectations, accepts 129..200-char remote names, and rejects missing expectations.
		const parsedIpc = parseGitActionRequest({
			target: { kind: "folder", selection: 1 },
			action: "push",
			expect: status.pushTarget,
			confirm: true,
		});
		assert.equal(parsedIpc.action.action, "push");
		assert.deepEqual(parsedIpc.action.expect, status.pushTarget);
		const longRemoteName = `r_${"a".repeat(130)}`;
		const parsedLongRemote = parseGitActionRequest({
			target: { kind: "folder", selection: 1 },
			action: "push",
			upstream: longRemoteName,
			expect: { branch: "feat/topic", remote: longRemoteName, into: "feat/topic", pushUrls: [backupBare] },
			confirm: true,
		});
		assert.equal(parsedLongRemote.action.action, "push");
		assert.equal(parsedLongRemote.action.expect?.remote, longRemoteName);
		assert.throws(
			() => parseGitActionRequest({ target: { kind: "folder", selection: 1 }, action: "push", confirm: true }),
			/push target expectation/i,
		);
		assert.throws(
			() => parseGitActionRequest({ target: { kind: "folder", selection: 1 }, action: "create-pr", confirm: true }),
			/pull request plan expectation/i,
		);

		// Stale confirmation target or swapped (remote, branch) split or URL mismatch must reject before pushing!
		await assert.rejects(
			() =>
				runGitAction(repo, home, {
					action: "push",
					confirm: true,
					expect: { branch: "feat/topic", remote: "origin", into: "main", pushUrls: [remoteBare] },
				}),
			/push target changed to backup\/feat\/topic/i,
		);
		await assert.rejects(
			() =>
				runGitAction(repo, home, {
					action: "push",
					confirm: true,
					expect: { branch: "feat/topic", remote: "backup/feat", into: "topic", pushUrls: [backupBare] },
				}),
			/push target changed to backup\/feat\/topic/i,
		);
		await assert.rejects(
			() =>
				runGitAction(repo, home, {
					action: "push",
					confirm: true,
					expect: { branch: "feat/topic", remote: "backup", into: "feat/topic", pushUrls: [remoteBare] },
				}),
			/push target changed to backup\/feat\/topic/i,
		);
		assert.equal(gitExec(backupBare, "for-each-ref"), "", "mismatched expect must not push any refs");

		// Even with push.followTags=true and a reachable annotated tag, confirming branch push must NOT push tags!
		gitExec(repo, "config", "push.followTags", "true");
		gitExec(repo, "tag", "-a", "v9.9.9", "-m", "Annotated release tag");

		// Matching structured confirmation target succeeds and updates ONLY refs/heads/feat/topic on backup!
		const pushed = await runGitAction(repo, home, {
			action: "push",
			confirm: true,
			expect: status.pushTarget,
		});
		assert.equal(typeof pushed.output, "string");
		assert.equal(gitExec(backupBare, "for-each-ref", "--format=%(refname)"), "refs/heads/feat/topic");

		// create-pr verifies/publishes to real HTTPS destination even when a stale local remote-tracking ref exists at HEAD,
		// preserves consecutive dots in repo names (`app..v2`) and explicit HTTPS ports, and validates `expectPr`!
		gitExec(repo, "config", "--unset", "branch.feat/topic.pushRemote");
		gitExec(repo, "config", "branch.feat/topic.merge", "refs/heads/remote-feature");
		gitExec(repo, "config", "push.default", "upstream");

		// Unrelated fetch vs push repository (`read.example.test` vs `write.example.test:2222`) MUST suppress `prTarget`!
		gitExec(repo, "remote", "set-url", "origin", "https://read.example.test/team/reader.git");
		gitExec(repo, "remote", "set-url", "--push", "origin", "ssh://git@write.example.test:2222/team/writer.git");
		const mismatchedPrStatus = await readGitStatus(repo, { checkGhAvailable: async () => true });
		assert.equal(mismatchedPrStatus.repo, true);
		assert.equal(mismatchedPrStatus.prTarget, null, "PR planner must not fall back to a different fetch repository");

		// Verified same-host + same-path custom SSH port (`git.example.test:2222/team/app..v2.git`) resolves to `fetchUrl` web repo!
		gitExec(repo, "remote", "set-url", "origin", "https://git.example.test:8443/team/app..v2.git");
		gitExec(repo, "remote", "set-url", "--push", "origin", "ssh://git@git.example.test:2222/team/app..v2.git");
		const verifiedSshPrStatus = await readGitStatus(repo, { checkGhAvailable: async () => true });
		assert.equal(verifiedSshPrStatus.prTarget?.repoWebUrl, "https://git.example.test:8443/team/app..v2");
		gitExec(repo, "config", "--unset-all", "remote.origin.pushurl");

		const httpsForge = await startLoopbackHttpsGitServer(root, "team/app..v2.git");
		try {
			gitExec(repo, "config", "http.sslVerify", "false");
			gitExec(repo, "config", "http.proxy", "");
			// Create a STALE local tracking ref `refs/remotes/origin/remote-feature` at HEAD while `httpsForge.bareDir` is still empty!
			gitExec(repo, "update-ref", "refs/remotes/origin/remote-feature", "HEAD");
			assert.equal(gitExec(httpsForge.bareDir, "for-each-ref"), "", "destination bare remote starts without remote-feature");
			gitExec(repo, "remote", "set-url", "origin", httpsForge.remoteUrl);

			const prStatus = await readGitStatus(repo, { checkGhAvailable: async () => true });
			assert.equal(prStatus.repo, true);
			assert.deepEqual(prStatus.prTarget, {
				push: {
					branch: "feat/topic",
					remote: "origin",
					into: "remote-feature",
					pushUrls: [httpsForge.remoteUrl],
				},
				repoWebUrl: httpsForge.webBaseUrl,
				base: "main",
				head: "remote-feature",
			});

			// Mismatched confirmed PR base (`trunk` vs `main`) must reject before pushing!
			await assert.rejects(
				() =>
					runGitAction(
						repo,
						home,
						{
							action: "create-pr",
							confirm: true,
							expectPr: { ...prStatus.prTarget, base: "trunk" },
						},
						{ checkGhAvailable: async () => false },
					),
				/pull request target changed/i,
			);
			assert.equal(gitExec(httpsForge.bareDir, "for-each-ref"), "", "rejected PR base expectation must not push");

			const ghCalls = [];
			const prRes = await runGitAction(
				repo,
				home,
				{
					action: "create-pr",
					title: "Mapped PR",
					body: "Body",
					confirm: true,
					expect: prStatus.prTarget.push,
					expectPr: prStatus.prTarget,
				},
				{
					checkGhAvailable: async () => true,
					runGhPrCreate: async (_cwd, args) => {
						ghCalls.push(args);
						return "";
					},
				},
			);
			const localHeadSha = gitExec(repo, "rev-parse", "HEAD");
			assert.equal(
				gitExec(httpsForge.bareDir, "rev-parse", "refs/heads/remote-feature"),
				localHeadSha,
				"create-pr must publish refs/heads/remote-feature to destination even when local tracking ref was already at HEAD",
			);
			assert.equal(prRes.pr?.head, "remote-feature");
			assert.equal(prRes.pr?.url, `${httpsForge.webBaseUrl}/compare/main...remote-feature?expand=1`);
			assert.deepEqual(ghCalls[0], [
				"pr",
				"create",
				"--repo",
				httpsForge.webBaseUrl,
				"--head",
				"remote-feature",
				"--base",
				"main",
				"--title",
				"Mapped PR",
				"--body",
				"Body",
			]);
		} finally {
			httpsForge.close();
		}

		// Leading-dash branch name must be rejected without executing any option injection!
		const pwnedSentinel = join(root, "pwned-branch.txt");
		gitExec(repo, "update-ref", `refs/heads/--receive-pack=touch_${pwnedSentinel}`, "HEAD");
		gitExec(repo, "symbolic-ref", "HEAD", `refs/heads/--receive-pack=touch_${pwnedSentinel}`);
		await assert.rejects(() => planGitPush(repo), /Invalid branch name/i);
		assert.equal(existsSync(pwnedSentinel), false);
		gitExec(repo, "symbolic-ref", "HEAD", "refs/heads/feat/topic");

		// Hostile ext:: remote URL must be blocked!
		gitExec(repo, "config", "--unset", "push.default");
		gitExec(repo, "config", "branch.feat/topic.pushRemote", "backup");
		gitExec(repo, "remote", "set-url", "backup", "ext::sh -c touch% /tmp/should-not-run");
		await assert.rejects(
			() =>
				runGitAction(repo, home, {
					action: "push",
					confirm: true,
					expect: {
						branch: "feat/topic",
						remote: "backup",
						into: "feat/topic",
						pushUrls: ["ext::sh -c touch% /tmp/should-not-run"],
					},
				}),
			/protocol|ext|failed|denied|allow/i,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Git split index, push URL byte preservation/refusal, and custom tracking fetch refspecs work safely", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fht-git-split-track-")));
	try {
		const repo = join(root, "repo");
		const fetchBare = join(root, "fetch.git");
		const spacedBare = join(root, "spaced-push.git   ");
		const customTrackBare = join(root, "custom-track.git");
		const noFetchBare = join(root, "no-fetch.git");
		const home = join(root, "home");
		await mkdir(repo, { recursive: true });
		await mkdir(fetchBare, { recursive: true });
		await mkdir(spacedBare, { recursive: true });
		await mkdir(customTrackBare, { recursive: true });
		await mkdir(noFetchBare, { recursive: true });
		await mkdir(home, { recursive: true });

		gitExec(fetchBare, "init", "--bare");
		gitExec(spacedBare, "init", "--bare");
		gitExec(customTrackBare, "init", "--bare");
		gitExec(noFetchBare, "init", "--bare");

		gitExec(repo, "init");
		gitExec(repo, "symbolic-ref", "HEAD", "refs/heads/main");
		gitExec(repo, "config", "user.name", "Test User");
		gitExec(repo, "config", "user.email", "test@example.invalid");
		await writeFile(join(repo, "base.txt"), "base\n", "utf8");
		gitExec(repo, "add", "base.txt");
		gitExec(repo, "commit", "-m", "initial");

		// 1. Real Git split index: readGitStatus and readGitDiff (staged + unstaged) resolve sharedindex.<hex>
		//    without refreshing the real sharedindex file's modification time!
		await writeFile(join(repo, "split-file.txt"), "staged version\n", "utf8");
		gitExec(repo, "add", "split-file.txt");
		gitExec(repo, "update-index", "--split-index");
		await writeFile(join(repo, "split-file.txt"), "staged version\nworktree edit\n", "utf8");
		const sharedIdxName = readdirSync(join(repo, ".git")).find((name) => name.startsWith("sharedindex."));
		assert.ok(sharedIdxName, "git update-index --split-index must emit sharedindex.<hex>");
		const sharedIdxPath = join(repo, ".git", sharedIdxName);
		const pinnedEpoch = new Date(1_000_000_000 * 1000);
		utimesSync(sharedIdxPath, pinnedEpoch, pinnedEpoch);
		assert.equal(Math.trunc(statSync(sharedIdxPath).mtimeMs / 1000), 1_000_000_000);

		const splitStatus = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(splitStatus.repo, true);
		const splitEntry = splitStatus.files.find((f) => f.path === "split-file.txt");
		assert.ok(splitEntry, "split-index staged+modified file must appear in readGitStatus");
		assert.equal(splitEntry.index, "A");
		assert.equal(splitEntry.worktree, "M");
		assert.equal(
			Math.trunc(statSync(sharedIdxPath).mtimeMs / 1000),
			1_000_000_000,
			"readGitStatus must not touch or refresh real sharedindex mtime",
		);

		const stagedDiff = await readGitDiff(repo, { path: "split-file.txt", staged: true });
		assert.match(stagedDiff.patch, /\+staged version/);
		const unstagedDiff = await readGitDiff(repo, { path: "split-file.txt", staged: false });
		assert.match(unstagedDiff.patch, /\+worktree edit/);
		assert.equal(
			Math.trunc(statSync(sharedIdxPath).mtimeMs / 1000),
			1_000_000_000,
			"readGitDiff must not touch or refresh real sharedindex mtime",
		);
		gitExec(repo, "add", "split-file.txt");
		gitExec(repo, "commit", "-m", "commit split change");

		// 2. Whitespace-only, embedded-newline, or trailing-CR push URLs refuse instead of misframing or falling back to fetchUrl,
		//    while significant trailing spaces in a valid destination URL are preserved verbatim.
		gitExec(repo, "remote", "add", "origin", fetchBare);
		gitExec(repo, "config", "remote.origin.pushurl", "   ");
		await assert.rejects(() => planGitPush(repo), /invalid push URL/i);
		gitExec(repo, "config", "remote.origin.pushurl", `${spacedBare}\n${fetchBare}`);
		await assert.rejects(() => planGitPush(repo), /invalid push URL/i);
		gitExec(repo, "config", "remote.origin.pushurl", `${spacedBare}\r`);
		await assert.rejects(() => planGitPush(repo), /invalid push URL/i);
		const invalidPushStatus = await readGitStatus(repo, { checkGhAvailable: async () => false });
		assert.equal(invalidPushStatus.repo, true);
		assert.equal(invalidPushStatus.pushTarget, null);
		assert.deepEqual(invalidPushStatus.remotes.find((r) => r.name === "origin")?.pushUrls, []);
		assert.equal(invalidPushStatus.remotes.find((r) => r.name === "origin")?.pushUrl, "");
		assert.equal(gitExec(fetchBare, "for-each-ref"), "", "fetch remote must remain untouched");

		// Explicit HTTPS ports are preserved in webUrlForRemote and PR plans while non-22 SSH ports are refused.
		assert.equal(
			webUrlForRemote("https://git.example.test:8443/team/demo.git"),
			"https://git.example.test:8443/team/demo",
		);
		assert.equal(
			webUrlForRemote("https://git.example.test:443/team/demo.git"),
			"https://git.example.test/team/demo",
		);
		assert.equal(webUrlForRemote("ssh://git@git.example.test:2222/team/demo.git"), null);
		assert.equal(
			webUrlForRemote("ssh://git@git.example.test:22/team/demo.git"),
			"https://git.example.test/team/demo",
		);
		assert.equal(
			webUrlForRemote("https://git.example.test:8443/team/app..v2.git"),
			"https://git.example.test:8443/team/app..v2",
		);
		assert.equal(webUrlForRemote("https://git.example.test/team/../escape.git"), null);

		gitExec(repo, "config", "remote.origin.pushurl", spacedBare);
		const spacedPlan = await planGitPush(repo);
		assert.deepEqual(spacedPlan.pushUrls, [spacedBare]);
		await runGitAction(repo, home, {
			action: "push",
			upstream: "origin",
			confirm: true,
			expect: {
				branch: "main",
				remote: "origin",
				into: "main",
				pushUrls: [spacedBare],
			},
		});
		assert.equal(gitExec(spacedBare, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
		assert.equal(gitExec(fetchBare, "for-each-ref"), "", "push with spaced pushurl must never hit fetchBare");

		// 3. Custom local remote-tracking namespace (`refs/remotes/custom/*`) and absent fetch refspecs are preserved.
		gitExec(repo, "remote", "add", "customtrack", customTrackBare);
		gitExec(repo, "config", "remote.customtrack.fetch", "+refs/heads/*:refs/remotes/custom/*");
		const customPlan = await planGitPush(repo, "customtrack");
		await runGitAction(repo, home, {
			action: "push",
			upstream: "customtrack",
			confirm: true,
			expect: {
				branch: customPlan.branch,
				remote: "customtrack",
				into: customPlan.into,
				pushUrls: customPlan.pushUrls,
			},
		});
		assert.equal(gitExec(repo, "rev-parse", "--verify", "refs/remotes/custom/main"), gitExec(repo, "rev-parse", "HEAD"));
		assert.equal(
			gitExec(repo, "for-each-ref", "refs/remotes/customtrack"),
			"",
			"push must not synthesize refs/remotes/customtrack/* when remote tracks under refs/remotes/custom/*",
		);

		gitExec(repo, "remote", "add", "nofetch", noFetchBare);
		gitExec(repo, "config", "--unset-all", "remote.nofetch.fetch");
		const noFetchPlan = await planGitPush(repo, "nofetch");
		await runGitAction(repo, home, {
			action: "push",
			upstream: "nofetch",
			confirm: true,
			expect: {
				branch: noFetchPlan.branch,
				remote: "nofetch",
				into: noFetchPlan.into,
				pushUrls: noFetchPlan.pushUrls,
			},
		});
		assert.equal(gitExec(noFetchBare, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
		assert.equal(
			gitExec(repo, "for-each-ref", "refs/remotes/nofetch"),
			"",
			"push must not create tracking refs when remote configures no fetch refspec",
		);

		// Multi-URL remote without explicit pushurl resolves all URL entries (and supports multiple pushurls too).
		const mirrorABare = join(root, "mirror-a.git");
		const mirrorBBare = join(root, "mirror-b.git");
		await mkdir(mirrorABare, { recursive: true });
		await mkdir(mirrorBBare, { recursive: true });
		gitExec(mirrorABare, "init", "--bare");
		gitExec(mirrorBBare, "init", "--bare");
		gitExec(repo, "remote", "add", "mirrors", mirrorABare);
		gitExec(repo, "config", "--add", "remote.mirrors.url", mirrorBBare);
		const multiUrlPlan = await planGitPush(repo, "mirrors");
		assert.deepEqual(multiUrlPlan.pushUrls, [mirrorABare, mirrorBBare]);
		await runGitAction(repo, home, {
			action: "push",
			upstream: "mirrors",
			confirm: true,
			expect: {
				branch: multiUrlPlan.branch,
				remote: "mirrors",
				into: multiUrlPlan.into,
				pushUrls: [mirrorABare, mirrorBBare],
			},
		});
		assert.equal(gitExec(mirrorABare, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
		assert.equal(gitExec(mirrorBBare, "for-each-ref", "--format=%(refname)"), "refs/heads/main");

		// Symlinked or corrupt `.git/index` (and on POSIX, a FIFO `.git/index` without writer) fails closed immediately without blocking!
		const indexBackup = readFileSync(join(repo, ".git", "index"));
		const fakeOutsideIndex = join(root, "outside-fake-index");
		await writeFile(fakeOutsideIndex, indexBackup);
		await unlink(join(repo, ".git", "index"));
		await symlink(fakeOutsideIndex, join(repo, ".git", "index"));
		await assert.rejects(() => readGitStatus(repo, { checkGhAvailable: async () => false }), /index failed snapshot validation/i);
		await unlink(join(repo, ".git", "index"));
		if (process.platform !== "win32") {
			execFileSync("mkfifo", [join(repo, ".git", "index")]);
			await assert.rejects(() => readGitStatus(repo, { checkGhAvailable: async () => false }), /index failed snapshot validation/i);
			await unlink(join(repo, ".git", "index"));
		}
		await writeFile(join(repo, ".git", "index"), indexBackup);

		// Mixed `pushInsteadOf` rewrite on a multi-URL remote resolves Git's effective rewritten push list (`writable:alpha`).
		gitExec(repo, "remote", "add", "rewritten", "example:alpha");
		gitExec(repo, "config", "--add", "remote.rewritten.url", "another:beta");
		gitExec(repo, "config", "url.writable:.pushInsteadOf", "example:");
		const rewrittenPlan = await planGitPush(repo, "rewritten");
		assert.deepEqual(rewrittenPlan.pushUrls, ["writable:alpha"]);
		gitExec(repo, "config", "--remove-section", "url.writable:");

		// Leading U+FEFF (`0xef 0xbb 0xbf`) in both direct push URLs and `pushInsteadOf` rewrite prefixes/bases round-trips byte-for-byte.
		gitExec(repo, "remote", "add", "bomdirect", "\uFEFFmirror");
		const nativeBomDirect = execFileSync("git", ["remote", "get-url", "--push", "--all", "--", "bomdirect"], {
			cwd: repo,
			encoding: "buffer",
		}).subarray(0, -1);
		const bomDirectPlan = await planGitPush(repo, "bomdirect");
		assert.equal(bomDirectPlan.pushUrls.length, 1);
		assert.deepEqual(Buffer.from(bomDirectPlan.pushUrls[0], "utf8"), Buffer.from("efbbbf6d6972726f72", "hex"));
		assert.deepEqual(Buffer.from(bomDirectPlan.pushUrls[0], "utf8"), nativeBomDirect);

		gitExec(repo, "remote", "add", "bomrewrite", "\uFEFFexample:alpha");
		gitExec(repo, "config", "url.\uFEFFwritable:.pushInsteadOf", "\uFEFFexample:");
		const nativeBomRewrite = execFileSync("git", ["remote", "get-url", "--push", "--all", "--", "bomrewrite"], {
			cwd: repo,
			encoding: "buffer",
		}).subarray(0, -1);
		const bomRewritePlan = await planGitPush(repo, "bomrewrite");
		assert.equal(bomRewritePlan.pushUrls.length, 1);
		assert.deepEqual(Buffer.from(bomRewritePlan.pushUrls[0], "utf8"), nativeBomRewrite);
		assert.equal(bomRewritePlan.pushUrls[0], "\uFEFFwritable:alpha");
		gitExec(repo, "config", "--remove-section", "url.\uFEFFwritable:");

		// Push and PR targets agree strictly: a remote ending in U+FEFF (`efbbbf`) or whitespace preserves exact push bytes
		// while suppressing PR derivation rather than trimming into a different repository path.
		const prDriftRepo = join(root, "pr-drift-repo");
		await mkdir(prDriftRepo, { recursive: true });
		gitExec(prDriftRepo, "init", "-b", "main", "-q");
		gitExec(prDriftRepo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "init");
		gitExec(prDriftRepo, "checkout", "-qb", "topic");
		gitExec(prDriftRepo, "remote", "add", "origin", "ssh://git@git.example.test/team/repo\uFEFF");
		const nativePrDriftBytes = execFileSync("git", ["remote", "get-url", "--push", "origin"], {
			cwd: prDriftRepo,
			encoding: "buffer",
		}).subarray(0, -1);
		const prDriftStatus = await readGitStatus(prDriftRepo, { checkGhAvailable: async () => false });
		assert.equal(webUrlForRemote("ssh://git@git.example.test/team/repo\uFEFF"), null);
		assert.ok(prDriftStatus.pushTarget);
		assert.deepEqual(Buffer.from(prDriftStatus.pushTarget.pushUrls[0], "utf8"), nativePrDriftBytes);
		assert.equal(
			Buffer.from(prDriftStatus.pushTarget.pushUrls[0], "utf8").toString("hex"),
			"7373683a2f2f676974406769742e6578616d706c652e746573742f7465616d2f7265706fefbbbf",
		);
		assert.equal(prDriftStatus.prTarget, null, "PR target must be suppressed when push path cannot be represented faithfully");

		gitExec(prDriftRepo, "remote", "set-url", "origin", "https://git.example.test:8443/team/repo\uFEFF");
		gitExec(prDriftRepo, "remote", "set-url", "--push", "origin", "ssh://git@git.example.test:2222/team/repo\uFEFF");
		const prDriftCustomPortStatus = await readGitStatus(prDriftRepo, { checkGhAvailable: async () => false });
		assert.ok(prDriftCustomPortStatus.pushTarget);
		assert.equal(prDriftCustomPortStatus.pushTarget.pushUrls[0], "ssh://git@git.example.test:2222/team/repo\uFEFF");
		assert.equal(prDriftCustomPortStatus.prTarget, null);

		// Query or fragment delimiters containing `@host/owner/repo.git` never trick PR derivation into selecting another host.
		for (const queryOrHashRemote of [
			"https://git.example.test?contact=ops@mirror.example.test/team/project.git",
			"https://git.example.test/real/repo?contact=ops@mirror.example.test/team/project.git",
			"https://git.example.test/real/repo#ops@mirror.example.test/team/project.git",
		]) {
			assert.equal(webUrlForRemote(queryOrHashRemote), null);
			gitExec(prDriftRepo, "remote", "set-url", "origin", queryOrHashRemote);
			gitExec(prDriftRepo, "remote", "set-url", "--push", "origin", queryOrHashRemote);
			const qStatus = await readGitStatus(prDriftRepo, { checkGhAvailable: async () => false });
			assert.ok(qStatus.pushTarget);
			assert.equal(qStatus.pushTarget.pushUrls[0], queryOrHashRemote);
			assert.equal(qStatus.prTarget, null);
		}

		// Non-UTF-8 push URL bytes (`0xfd`, e.g. `mirror-\xfd`) are rejected rather than silently mutated into U+FFFD (`efbfbd`)!
		if (process.platform !== "win32") {
			const gitConfigPath = join(repo, ".git", "config");
			const origGitConfig = readFileSync(gitConfigPath);
			const nonUtf8Entry = Buffer.concat([
				Buffer.from('\n[remote "nonutf8"]\n\turl = ', "utf8"),
				Buffer.from([0x6d, 0x69, 0x72, 0x72, 0x6f, 0x72, 0x2d, 0xfd]),
				Buffer.from("\n", "utf8"),
			]);
			await writeFile(gitConfigPath, Buffer.concat([origGitConfig, nonUtf8Entry]));
			await assert.rejects(() => planGitPush(repo, "nonutf8"), /non-UTF-8/i);
			const nonUtf8Status = await readGitStatus(repo, { checkGhAvailable: async () => false });
			assert.deepEqual(nonUtf8Status.remotes.find((r) => r.name === "nonutf8")?.pushUrls, []);
			await writeFile(gitConfigPath, origGitConfig);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("continueComposerList and revealComposerLastLine edit list markers in-place and preserve mid-draft scroll", () => {
	const cases = [
		["1. buy milk", null],
		["note\n  9) nine", null],
		["1. a\n2. ", null],
		["- item", null],
		["- [x] shipped", null],
		["- [ ] ", null],
		["plain paragraph", null],
		["1. ab", 4],
		["1. ab", 1],
	];
	const actual = cases.map(([text, at]) => continueComposerList(text, at === null ? text.length : at));
	assert.deepEqual(actual, [
		{ start: 11, end: 11, text: "\n2. " },
		{ start: 14, end: 14, text: "\n  10) " },
		{ start: 5, end: 8, text: "" },
		{ start: 6, end: 6, text: "\n- " },
		{ start: 13, end: 13, text: "\n- [ ] " },
		{ start: 0, end: 6, text: "" },
		null,
		{ start: 4, end: 4, text: "\n2. " },
		null,
	]);

	// revealComposerLastLine scrolls only when caret is at end of draft.
	const midInput = { value: "hello\nworld", selectionStart: 5, scrollTop: 42, scrollHeight: 300 };
	revealComposerLastLine(midInput);
	assert.equal(midInput.scrollTop, 42);

	const endInput = { value: "hello\nworld", selectionStart: 11, scrollTop: 42, scrollHeight: 300 };
	revealComposerLastLine(endInput);
	assert.equal(endInput.scrollTop, 300);

	// 4+ digit ordered list items continue cleanly up to CommonMark's 9-digit limit (999 -> 1000 -> 1001).
	const step999 = continueComposerList("999. item", 9);
	assert.deepEqual(step999, { start: 9, end: 9, text: "\n1000. " });
	const step1000 = continueComposerList("999. item\n1000. next", 20);
	assert.deepEqual(step1000, { start: 20, end: 20, text: "\n1001. " });
	assert.deepEqual(continueComposerList("999999999. cap", 14), { start: 14, end: 14, text: "\n999999999. " });
	assert.equal(continueComposerList("1000000000. over", 16), null);
});

test("splitMessageFiles and recorded attachment metadata preserve extensionless file pills while keeping slash commands intact", async () => {
	// Common extensionless project files and dotfiles round-trip directly through splitMessageFiles.
	const serialized = formatFilesForModel("Review build rules", [
		{ kind: "path", name: "Makefile", path: "/work/Makefile" },
		{ kind: "path", name: ".gitignore", path: "/work/.gitignore" },
	]);
	const roundTripped = splitMessageFiles(serialized);
	assert.equal(roundTripped.text, "Review build rules");
	assert.deepEqual(roundTripped.files, [
		{ kind: "path", name: "Makefile", path: "/work/Makefile" },
		{ kind: "path", name: ".gitignore", path: "/work/.gitignore" },
	]);

	// Standalone slash command or arbitrary endpoint path in prose is NOT misclassified without attachment metadata.
	assert.deepEqual(splitMessageFiles("/compact").files, []);
	assert.deepEqual(splitMessageFiles("Check endpoint:\n\n/api/v1/users").files, []);

	// Arbitrary custom extensionless binary path round-trips per message occurrence without cross-contaminating identical typed text!
	const root = await realpath(await mkdtemp(join(tmpdir(), "fht-sent-files-")));
	try {
		const home = join(root, "home");
		const sessionDir = join(home, "sessions", "22222222222222222222222222222222");
		await mkdir(join(sessionDir, "log"), { recursive: true });
		const bodyText = formatFilesForModel("Inspect binary", [
			{ kind: "path", name: "custom-runner", path: "/opt/bin/custom-runner" },
		]);
		const line0 = JSON.stringify({ ts: 1, turn: 0, kind: "user", text: bodyText }) + "\n";
		const line1Offset = Buffer.byteLength(line0, "utf8");
		const line1 = JSON.stringify({ ts: 2, turn: 1, kind: "user", text: bodyText }) + "\n";
		await writeFile(join(sessionDir, "log", "journal.jsonl"), line0 + line1, "utf8");

		// Only the second occurrence (offset=line1Offset, followUpId="fu-2") had the attachment; first occurrence was typed text!
		recordSentFileAttachments(sessionDir, bodyText, ["/opt/bin/custom-runner"], home, {
			followUpId: "fu-2",
			journalOffset: line1Offset,
			userOrdinal: 1,
		});
		assert.deepEqual(readSentFileAttachmentsForFollowUp(sessionDir, "fu-1", home), []);
		assert.deepEqual(readSentFileAttachmentsForFollowUp(sessionDir, "fu-2", home), ["/opt/bin/custom-runner"]);

		const entries = readHistory({
			directory: sessionDir,
			items: [],
			provider: "openai-responses",
			homeDir: home,
		});
		assert.equal(entries.length, 2);
		assert.equal(entries[0]?.kind, "user");
		assert.equal(entries[0]?.filePaths, undefined, "typed occurrence must not inherit later attachment paths");
		assert.deepEqual(entries[1]?.filePaths, ["/opt/bin/custom-runner"]);
		const splitTyped = splitMessageFiles(entries[0].text, entries[0].filePaths);
		assert.deepEqual(splitTyped.files, []);
		const splitAttached = splitMessageFiles(entries[1].text, entries[1].filePaths);
		assert.equal(splitAttached.text, "Inspect binary");
		assert.deepEqual(splitAttached.files, [{ kind: "path", name: "custom-runner", path: "/opt/bin/custom-runner" }]);

		// Writing many large path records caps serialized sent-files.json under 512 KiB so the index stays readable!
		const longPath = `/opt/bin/${"segment-".repeat(450)}tool`;
		for (let i = 0; i < 180; i += 1) {
			recordSentFileAttachments(sessionDir, `msg-${i}`, [longPath], home, {
				followUpId: `bulk-${i}`,
				journalOffset: 10_000 + i * 100,
			});
		}
		const retained = readSentFileAttachmentRecords(sessionDir, home);
		assert.ok(retained.length > 0, "index must remain under 512 KiB and readable after heavy writes");
		assert.deepEqual(readSentFileAttachmentsForFollowUp(sessionDir, "bulk-179", home), [longPath]);

		// Queueing multiple undelivered follow-ups keeps each pending record keyed by followUpId without colliding on offset 0
		// or attaching to an earlier plain-text journal entry with identical text before delivery!
		const queueSessionDir = join(home, "sessions", "33333333333333333333333333333333");
		await mkdir(join(queueSessionDir, "log"), { recursive: true });
		const sharedText = formatFilesForModel("Check binary", [
			{ kind: "path", name: "runner-b", path: "/opt/bin/runner-b" },
		]);
		const plainLine = JSON.stringify({ ts: 10, turn: 0, kind: "user", text: sharedText }) + "\n";
		await writeFile(join(queueSessionDir, "log", "journal.jsonl"), plainLine, "utf8");

		recordSentFileAttachments(queueSessionDir, "First queued\n\n/opt/bin/runner-a", ["/opt/bin/runner-a"], home, {
			followUpId: "pending-a",
		});
		recordSentFileAttachments(queueSessionDir, sharedText, ["/opt/bin/runner-b"], home, {
			followUpId: "pending-b",
		});
		assert.deepEqual(readSentFileAttachmentsForFollowUp(queueSessionDir, "pending-a", home), ["/opt/bin/runner-a"]);
		assert.deepEqual(readSentFileAttachmentsForFollowUp(queueSessionDir, "pending-b", home), ["/opt/bin/runner-b"]);

		const beforeDeliveryHistory = readHistory({
			directory: queueSessionDir,
			items: [],
			provider: "openai-responses",
			homeDir: home,
		});
		assert.equal(beforeDeliveryHistory.length, 1);
		assert.equal(beforeDeliveryHistory[0]?.filePaths, undefined, "undelivered follow-up must not mutate earlier plain-text entry");

		// Deliver pending-b to journal.jsonl and associate it; earlier plain-text occurrence stays untouched while new one binds!
		const deliveredLine = JSON.stringify({ ts: 11, turn: 0, kind: "user", text: sharedText, queued: true }) + "\n";
		await appendFile(join(queueSessionDir, "log", "journal.jsonl"), deliveredLine, "utf8");
		recordSentFileAttachments(queueSessionDir, sharedText, ["/opt/bin/runner-b"], home, {
			followUpId: "pending-b",
			afterJournalOffset: 0,
		});
		assert.deepEqual(readSentFileAttachmentsForFollowUp(queueSessionDir, "pending-a", home), ["/opt/bin/runner-a"]);
		assert.deepEqual(readSentFileAttachmentsForFollowUp(queueSessionDir, "pending-b", home), ["/opt/bin/runner-b"]);

		const afterDeliveryHistory = readHistory({
			directory: queueSessionDir,
			items: [],
			provider: "openai-responses",
			homeDir: home,
		});
		const afterUserEntries = afterDeliveryHistory.filter((e) => e.kind === "user");
		assert.equal(afterUserEntries.length, 2);
		assert.equal(afterUserEntries[0]?.filePaths, undefined, "first plain-text occurrence must remain unattached");
		assert.deepEqual(afterUserEntries[1]?.filePaths, ["/opt/bin/runner-b"]);

		// Mixed file attachment + image (`images: 1`) binds cleanly to its journal occurrence and round-trips custom extensionless pills!
		const mixedSessionDir = join(home, "sessions", "44444444444444444444444444444444");
		await mkdir(join(mixedSessionDir, "log"), { recursive: true });
		const mixedText = formatFilesForModel("Inspect screenshot", [
			{ kind: "path", name: "custom-tool", path: "/opt/bin/custom-tool" },
		]);
		const mixedLine = JSON.stringify({ ts: 20, turn: 0, kind: "user", text: `<context>cwd</context>\n${mixedText}`, images: 1 }) + "\n";
		await writeFile(join(mixedSessionDir, "log", "journal.jsonl"), mixedLine, "utf8");

		const mixedLoc = findUserJournalOccurrenceAtOrAfter(mixedSessionDir, 0, mixedText);
		assert.deepEqual(mixedLoc, { offset: 0, ordinal: 0 });
		recordSentFileAttachments(mixedSessionDir, mixedText, ["/opt/bin/custom-tool"], home, {
			followUpId: "mixed-1",
			afterJournalOffset: 0,
		});
		const mixedRecords = readSentFileAttachmentRecords(mixedSessionDir, home);
		assert.equal(mixedRecords[0]?.journalOffset, 0, "mixed file+image entry must bind to committed journalOffset");
		const mixedHistory = readHistory({
			directory: mixedSessionDir,
			items: [],
			provider: "openai-responses",
			homeDir: home,
		});
		assert.equal(mixedHistory.length, 1);
		assert.deepEqual(mixedHistory[0]?.filePaths, ["/opt/bin/custom-tool"]);
		const splitMixed = splitMessageFiles(mixedHistory[0].text, mixedHistory[0].filePaths);
		assert.deepEqual(splitMixed.files, [{ kind: "path", name: "custom-tool", path: "/opt/bin/custom-tool" }]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("computeRailModel tracks folded ungrouped expansion and working-before-unread counts", () => {
	const collapsed = new Set([UNGROUPED_RAIL_KEY, "/work/alpha"]);
	const running = new Set(["u-work", "p-work"]);
	const unread = new Set(["u-work", "u-done", "u-active", "p-done"]);

	const model = computeRailModel({
		project: null,
		projectGroups: [
			{
				path: "/work/alpha",
				sessions: [
					{ id: "p-work", title: "Build", cwd: "/work/alpha", project: "/work/alpha", updated: 10 },
					{ id: "p-done", title: "Lint", cwd: "/work/alpha", project: "/work/alpha", updated: 20 },
				],
			},
		],
		recent: [
			{ id: "u-work", title: "Drafting", cwd: "/tmp/a", project: null, updated: 30 },
			{ id: "u-done", title: "Ready", cwd: "/tmp/b", project: null, updated: 40 },
			{ id: "u-active", title: "Viewing", cwd: "/tmp/c", project: null, updated: 50 },
		],
		activeSessionId: "u-active",
		query: "",
		isProjectExpanded: (p) => !collapsed.has(p),
		isRunning: (id) => running.has(id),
		isUnread: (id) => unread.has(id),
		displayTitle: (_id, raw) => raw,
	});

	assert.equal(model.folders[0]?.expanded, false);
	assert.equal(model.folders[0]?.runningCount, 1);
	assert.equal(model.folders[0]?.unreadCount, 1);

	assert.equal(model.ungroupedExpanded, false);
	assert.equal(model.ungroupedHasActiveSession, true);
	assert.equal(model.ungroupedRunningCount, 1);
	assert.equal(model.ungroupedUnreadCount, 1, "running and active sessions must not double-count as unread");
});
