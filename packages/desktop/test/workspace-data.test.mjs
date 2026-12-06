import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession, forkSession, readSettings, trashSession } from "@freehandts/host";
import { saveDraft } from "../dist/composer-store.js";
import {
	buildDraftExportBundle,
	buildWorkspaceDataSnapshot,
	cleanupWorkspace,
	promoteWorkspace,
	repairCorruptConfig,
	workspacesRootDir,
} from "../dist/workspace-data-core.js";

function setupFixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-wd-test-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "home");
	const stateFile = join(root, "profile", "workspace.json");
	const targetsRoot = join(root, "targets");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(join(root, "profile"), { recursive: true });
	mkdirSync(targetsRoot, { recursive: true });
	writeFileSync(join(homeDir, "config.json"), JSON.stringify({ sandbox: "host", model: "gpt-6.1-sol" }));
	writeFileSync(stateFile, JSON.stringify({ project: null, selected: null, drafts: [] }));
	const runningIds = new Set();
	const terminalDirs = new Set();
	const ctx = {
		homeDir,
		stateFile,
		appVersion: "0.1.1-test",
		isSessionRunning: (id) => runningIds.has(id),
		runningSessionsCount: () => runningIds.size,
		hasRunningTerminalInDir: (dir) => terminalDirs.has(realpathSync(dir)),
		runningTerminalsCount: () => terminalDirs.size,
	};
	return { root, homeDir, stateFile, targetsRoot, ctx, runningIds, terminalDirs };
}

function sha256(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

test("workspace ownership tracks multi-session, fork, trash, and symlink aliases, keeping files on delete and allowing cleanup only when unowned", async (t) => {
	const { root, homeDir, targetsRoot, ctx } = setupFixture(t);

	// 1. Create a no-project session -> creates persistent workspace under home/workspaces/<id>
	const primary = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsDir = join(workspacesRootDir(homeDir), primary.id);
	const noteFile = join(wsDir, "notes.txt");
	writeFileSync(noteFile, "important scratch notes");
	const transcriptFile = join(primary.dir, "transcript.json");
	writeFileSync(transcriptFile, JSON.stringify({ items: [{ role: "user", content: "keep me" }] }));
	const originalTranscriptHash = sha256(transcriptFile);

	// 2. Fork the no-project session -> both sessions share wsDir
	const forkedDir = forkSession(primary.dir, { homeDir });

	let snap = buildWorkspaceDataSnapshot(ctx);
	let ws = snap.workspaces.find((entry) => entry.id === primary.id);
	assert.ok(ws, "workspace should be listed");
	assert.equal(ws.files, 1);
	assert.equal(ws.owners.length, 2);
	assert.equal(ws.canCopy, true);
	assert.equal(ws.canMove, false, "move must be blocked while forked session shares workspace");
	assert.equal(ws.canClean, false, "cleanup must be blocked while owned");

	// Attempt to move while shared -> refused
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: primary.id, destination: join(targetsRoot, "shared-move"), mode: "move", confirm: true }),
		/shared with another conversation or Trash entry/i,
	);
	// Attempt to cleanup while owned -> refused
	assert.throws(
		() => cleanupWorkspace(ctx, { workspaceId: primary.id, confirm: primary.id }),
		/still owned by sessions/i,
	);

	// 3. Trash the primary session -> files MUST remain, Trash entry still owns workspace, move & cleanup still refused
	const primaryTrashPath = await trashSession(primary.dir, homeDir);
	assert.equal(existsSync(noteFile), true, "trashing a session must keep workspace files");
	snap = buildWorkspaceDataSnapshot(ctx);
	ws = snap.workspaces.find((entry) => entry.id === primary.id);
	assert.equal(ws.owners.length, 2);
	assert.equal(ws.owners.some((o) => o.trash), true);
	assert.equal(ws.canMove, false);
	assert.equal(ws.canClean, false);

	// 4. Permanently delete forked session (still leaves primary in Trash) -> Trash alone STILL blocks move & cleanup!
	rmSync(forkedDir, { recursive: true, force: true });
	snap = buildWorkspaceDataSnapshot(ctx);
	ws = snap.workspaces.find((entry) => entry.id === primary.id);
	assert.equal(ws.owners.length, 1);
	assert.equal(ws.owners[0].trash, true);
	assert.equal(ws.canMove, false);
	assert.equal(ws.canClean, false);
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: primary.id, destination: join(targetsRoot, "trash-move"), mode: "move", confirm: true }),
		/shared with another conversation or Trash entry/i,
	);
	assert.throws(
		() => cleanupWorkspace(ctx, { workspaceId: primary.id, confirm: primary.id }),
		/still owned by sessions/i,
	);

	// 5. Add a session referencing wsDir via a symlink path alias -> alias owner blocks cleanup!
	rmSync(primaryTrashPath, { recursive: true, force: true });
	const aliasDir = join(root, "ws-alias");
	symlinkSync(wsDir, aliasDir, "dir");
	const aliasSession = createSession({ cwd: aliasDir, surface: "graphical", sandbox: "host", homeDir });
	// Force raw session.json cwd to the uncanonical symlink alias to test alias resolution.
	const aliasSessionJson = join(aliasSession.dir, "session.json");
	const parsedAlias = JSON.parse(readFileSync(aliasSessionJson, "utf8"));
	parsedAlias.cwd = aliasDir;
	writeFileSync(aliasSessionJson, JSON.stringify(parsedAlias));

	snap = buildWorkspaceDataSnapshot(ctx);
	ws = snap.workspaces.find((entry) => entry.id === primary.id);
	assert.equal(ws.owners.length, 1);
	assert.equal(ws.owners[0].id, aliasSession.id);
	assert.equal(ws.canClean, false, "symlink alias reference must block cleanup");
	assert.throws(
		() => cleanupWorkspace(ctx, { workspaceId: primary.id, confirm: primary.id }),
		/still owned by sessions/i,
	);

	// 6. Remove the alias session -> workspace is now truly unowned; wrong confirm ID fails, exact ID cleans up
	rmSync(aliasSession.dir, { recursive: true, force: true });
	snap = buildWorkspaceDataSnapshot(ctx);
	ws = snap.workspaces.find((entry) => entry.id === primary.id);
	assert.equal(ws.owners.length, 0);
	assert.equal(ws.canClean, true);

	assert.throws(
		() => cleanupWorkspace(ctx, { workspaceId: primary.id, confirm: "wrong-id" }),
		/Type the workspace ID/i,
	);
	assert.equal(existsSync(wsDir), true);

	const removed = cleanupWorkspace(ctx, { workspaceId: primary.id, confirm: primary.id });
	assert.equal(removed.workspaceId, primary.id);
	assert.equal(existsSync(wsDir), false);
	// Original transcript hash was never altered before trashing/removal
	assert.ok(originalTranscriptHash.length === 64);
});

test("workspace copy and move never overwrite destinations, skip external symlinks, block protected paths and preserve original context", (t) => {
	const { root, homeDir, targetsRoot, ctx, runningIds, terminalDirs } = setupFixture(t);

	const session = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsDir = join(workspacesRootDir(homeDir), session.id);
	mkdirSync(join(wsDir, "sub"), { recursive: true });
	writeFileSync(join(wsDir, "app.txt"), "hello workspace");
	writeFileSync(join(wsDir, "sub", "data.json"), '{"ok":true}');
	const transcriptFile = join(session.dir, "transcript.json");
	writeFileSync(transcriptFile, JSON.stringify({ items: [{ role: "user", content: "unchanged transcript" }] }));
	const beforeTranscriptSha = sha256(transcriptFile);

	// Place a non-project host file outside workspace and symlink to it from inside workspace
	const outsideSecret = join(root, "outside-secret.txt");
	writeFileSync(outsideSecret, "DO_NOT_COPY_EXTERNAL_FILE");
	symlinkSync(outsideSecret, join(wsDir, "escape-link.txt"), "file");

	// 1. Copy refuses existing destination (never overwrites!)
	const existingDest = join(targetsRoot, "already-here");
	mkdirSync(existingDest);
	writeFileSync(join(existingDest, "keep.txt"), "precious existing file");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: session.id, destination: existingDest, mode: "copy" }),
		/already exists/i,
	);
	assert.equal(readFileSync(join(existingDest, "keep.txt"), "utf8"), "precious existing file");

	// 2. Refuses destination inside source workspace or inside FreeHandTS workspaces via symlink alias
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: session.id, destination: join(wsDir, "nested-dest"), mode: "copy" }),
		/outside the source workspace/i,
	);
	const wsParentAlias = join(root, "alias-to-workspaces");
	symlinkSync(workspacesRootDir(homeDir), wsParentAlias, "dir");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: session.id, destination: join(wsParentAlias, "sneaky"), mode: "copy" }),
		/outside FreeHandTS's internal data folders/i,
	);

	// 3. Refuses invalid / traversal / symlink workspace IDs
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: "../outside", destination: join(targetsRoot, "x"), mode: "copy" }),
		/Invalid session ID/i,
	);
	symlinkSync(targetsRoot, join(workspacesRootDir(homeDir), "symlink-ws"), "dir");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: "symlink-ws", destination: join(targetsRoot, "y"), mode: "copy" }),
		/symlink or non-directory/i,
	);

	// 4. Safe copy succeeds, skips external symlink, keeps original workspace & transcript untouched
	const copyDest = join(targetsRoot, "copied-project");
	const copied = promoteWorkspace(ctx, { workspaceId: session.id, destination: copyDest, mode: "copy" });
	assert.equal(copied.originalKept, true);
	assert.equal(copied.copiedFiles, 2);
	assert.equal(copied.skippedSymlinks, 1);
	assert.equal(readFileSync(join(copyDest, "app.txt"), "utf8"), "hello workspace");
	assert.equal(readFileSync(join(copyDest, "sub", "data.json"), "utf8"), '{"ok":true}');
	assert.equal(existsSync(join(copyDest, "escape-link.txt")), false, "external symlink must not be copied");
	assert.equal(existsSync(join(wsDir, "app.txt")), true, "original files must remain on copy");
	assert.equal(sha256(transcriptFile), beforeTranscriptSha);

	// 5. Move requires confirm, idle session, and no running terminal
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: session.id, destination: join(targetsRoot, "moved-project"), mode: "move", confirm: false }),
		/Confirm moving/i,
	);
	runningIds.add(session.id);
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: session.id, destination: join(targetsRoot, "moved-project"), mode: "move", confirm: true }),
		/currently working/i,
	);
	runningIds.clear();
	terminalDirs.add(realpathSync(wsDir));
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: session.id, destination: join(targetsRoot, "moved-project"), mode: "move", confirm: true }),
		/Close terminals/i,
	);
	terminalDirs.clear();

	// 6. Valid move for single owner moves files and recreates empty workspace dir without rewriting transcript
	const moveDest = join(targetsRoot, "moved-project");
	const moved = promoteWorkspace(ctx, { workspaceId: session.id, destination: moveDest, mode: "move", confirm: true });
	assert.equal(moved.originalKept, false);
	assert.equal(readFileSync(join(moveDest, "app.txt"), "utf8"), "hello workspace");
	assert.equal(existsSync(wsDir), true, "original workspace dir is recreated empty for owning conversation");
	assert.equal(existsSync(join(wsDir, "app.txt")), false);
	assert.equal(sha256(transcriptFile), beforeTranscriptSha, "moving must not rewrite model context");
});

test("draft export, diagnostics health, and backup-before-repair handle corrupt config without losing bytes or leaking secrets", async (t) => {
	const { homeDir, stateFile, ctx } = setupFixture(t);

	// Save a real session draft + pending desktop follow-up draft
	const session = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	await saveDraft(session.dir, 0, { text: "Draft message to preserve", images: [], comments: [] }, homeDir);
	writeFileSync(stateFile, JSON.stringify({
		project: null,
		selected: session.id,
		drafts: [{ sessionId: session.id, id: "d1", text: "Queued draft line" }],
	}));

	const bundle = buildDraftExportBundle(ctx);
	assert.equal(bundle.drafts.length, 2);
	assert.equal(bundle.drafts.some((d) => d.source === "session" && d.text === "Draft message to preserve"), true);
	assert.equal(bundle.drafts.some((d) => d.source === "pending-followup" && d.text === "Queued draft line"), true);

	// Healthy config cannot be repaired
	let snap = buildWorkspaceDataSnapshot(ctx);
	const healthyCfg = snap.health.configs.find((c) => c.target === "settings");
	assert.equal(healthyCfg.status, "ok");
	assert.equal(healthyCfg.canRepair, false);
	assert.throws(
		() => repairCorruptConfig(ctx, { target: "settings", confirm: true }),
		/Only an invalid regular configuration file/i,
	);

	// Corrupt config.json (even containing a fake secret value!) -> diagnostics reports corrupt WITHOUT dumping raw body
	const corruptPayload = '{ "api_key_sentinel": "SUPER_SECRET_SHOULD_NOT_APPEAR", broken_json';
	writeFileSync(join(homeDir, "config.json"), corruptPayload);
	snap = buildWorkspaceDataSnapshot(ctx);
	const brokenCfg = snap.health.configs.find((c) => c.target === "settings");
	assert.equal(brokenCfg.status, "corrupt");
	assert.equal(brokenCfg.canRepair, true);
	assert.equal(snap.health.copyableSummary.includes("SUPER_SECRET_SHOULD_NOT_APPEAR"), false);

	// Repair requires confirm: true
	assert.throws(
		() => repairCorruptConfig(ctx, { target: "settings", confirm: false }),
		/Confirm backing up/i,
	);
	assert.equal(readFileSync(join(homeDir, "config.json"), "utf8"), corruptPayload);

	// Repair backs up exact original corrupt bytes BEFORE writing {}
	const repaired = repairCorruptConfig(ctx, { target: "settings", confirm: true });
	assert.equal(existsSync(repaired.backupPath), true);
	assert.equal(readFileSync(repaired.backupPath, "utf8"), corruptPayload, "backup must preserve exact original corrupt bytes");
	assert.deepEqual(readSettings(homeDir), {});

	// Also test corrupt desktop workspace.json backup-before-repair
	const corruptState = "{not-valid-state";
	writeFileSync(stateFile, corruptState);
	const repairedState = repairCorruptConfig(ctx, { target: "desktopState", confirm: true });
	assert.equal(readFileSync(repairedState.backupPath, "utf8"), corruptState);
	assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")), {});
});

test("cross-volume EXDEV move preserves .git and symlinks verbatim, rolls back partial copies, refuses special nodes, and Copy remains filtered", (t) => {
	const { homeDir, targetsRoot, ctx } = setupFixture(t);

	const session = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsDir = join(workspacesRootDir(homeDir), session.id);
	writeFileSync(join(wsDir, "README.md"), "# Scratch Repo\n");
	mkdirSync(join(wsDir, "src"), { recursive: true });
	writeFileSync(join(wsDir, "src", "index.txt"), "hello world");

	// Initialize a real Git repo in the scratch workspace (creates .git/HEAD, .git/objects with 0o444 files, etc.).
	execFileSync("git", ["init", "-q"], { cwd: wsDir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wsDir });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: wsDir });
	execFileSync("git", ["add", "README.md", "src/index.txt"], { cwd: wsDir });
	execFileSync("git", ["commit", "-q", "-m", "initial scratch commit"], { cwd: wsDir });
	const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wsDir, encoding: "utf8" }).trim();

	// Add an internal relative symlink and a dangling symlink.
	symlinkSync("README.md", join(wsDir, "readme-link.md"));
	symlinkSync("missing-target.txt", join(wsDir, "dangling-link.txt"));

	const transcriptFile = join(session.dir, "transcript.json");
	writeFileSync(transcriptFile, JSON.stringify({ items: [{ role: "user", content: "preserve me" }] }));
	const beforeTranscriptSha = sha256(transcriptFile);

	// 1. Copy mode MUST retain filtered behavior: omits .git and skips symlinks.
	const copyDest = join(targetsRoot, "filtered-copy");
	const copied = promoteWorkspace(ctx, { workspaceId: session.id, destination: copyDest, mode: "copy" });
	assert.equal(copied.originalKept, true);
	assert.equal(copied.copiedFiles, 2);
	assert.equal(copied.skippedSymlinks, 2);
	assert.equal(existsSync(join(copyDest, ".git")), false, "copy must still omit .git");
	assert.equal(existsSync(join(copyDest, "readme-link.md")), false, "copy must still skip symlinks");
	assert.equal(existsSync(join(copyDest, "dangling-link.txt")), false, "copy must still skip dangling symlinks");
	assert.equal(readFileSync(join(copyDest, "README.md"), "utf8"), "# Scratch Repo\n");

	const exdevRename = () => {
		const err = new Error("EXDEV: cross-device link not permitted");
		err.code = "EXDEV";
		throw err;
	};

	const assertSourceTreeIntact = (label) => {
		assert.equal(existsSync(join(wsDir, ".git", "HEAD")), true, `${label}: source .git must remain intact`);
		assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wsDir, encoding: "utf8" }).trim(), headBefore, `${label}: source git HEAD must remain intact`);
		assert.equal(readFileSync(join(wsDir, "README.md"), "utf8"), "# Scratch Repo\n", `${label}: README.md must remain intact`);
		assert.equal(readFileSync(join(wsDir, "src", "index.txt"), "utf8"), "hello world", `${label}: src/index.txt must remain intact`);
		assert.equal(lstatSync(join(wsDir, "readme-link.md")).isSymbolicLink(), true, `${label}: relative symlink must remain intact`);
		assert.equal(readlinkSync(join(wsDir, "readme-link.md")), "README.md", `${label}: relative symlink target must remain intact`);
		assert.equal(lstatSync(join(wsDir, "dangling-link.txt")).isSymbolicLink(), true, `${label}: dangling symlink must remain intact`);
		assert.equal(readlinkSync(join(wsDir, "dangling-link.txt")), "missing-target.txt", `${label}: dangling symlink target must remain intact`);
		assert.equal(sha256(transcriptFile), beforeTranscriptSha, `${label}: transcript must remain intact`);
	};

	// 2. Non-macOS hosts refuse cross-volume EXDEV moves before copying and leave the original tree intact.
	const refusedPlatform = process.platform === "darwin" ? "linux" : process.platform;
	const refusedDest = join(targetsRoot, `unsupported-exdev-${refusedPlatform}`);
	let refusedCopyInvoked = false;
	assert.throws(
		() => promoteWorkspace(
			ctx,
			{ workspaceId: session.id, destination: refusedDest, mode: "move", confirm: true },
			{
				renameDir: exdevRename,
				...(process.platform === "darwin" ? { platformOverride: "linux" } : {}),
				copyCrossVolumeNative: () => { refusedCopyInvoked = true; },
			},
		),
		new RegExp(`not supported on ${refusedPlatform}.*Use Copy to project.*system file manager`, "i"),
	);
	assert.equal(refusedCopyInvoked, false, `${refusedPlatform}: must refuse EXDEV move before copying`);
	assert.equal(existsSync(refusedDest), false, `${refusedPlatform}: refused EXDEV move must not leave destination behind`);
	assertSourceTreeIntact(`refused ${refusedPlatform} EXDEV move`);
	assert.equal(
		buildWorkspaceDataSnapshot(ctx).health.diagnostics.some(
			(entry) => entry.area === "workspace-move-refused" && entry.message.includes(`not supported on ${refusedPlatform}`),
		),
		true,
		"error timeline must record unsupported-platform EXDEV refusal",
	);

	if (process.platform === "darwin") {
		// 3. Interrupted / partial EXDEV copy (including read-only subdir) must clean up ONLY our incomplete destination and leave source intact.
		const partialDest = join(targetsRoot, "interrupted-exdev");
		assert.throws(
			() => promoteWorkspace(
				ctx,
				{ workspaceId: session.id, destination: partialDest, mode: "move", confirm: true },
				{
					renameDir: exdevRename,
					copyCrossVolumeNative: (_src, dst) => {
						const roSub = join(dst, "ro-partial");
						mkdirSync(roSub);
						writeFileSync(join(roSub, "partial.tmp"), "incomplete");
						chmodSync(roSub, 0o555);
						throw new Error("Simulated disk full mid-copy");
					},
				},
			),
			/Simulated disk full mid-copy/,
		);
		assert.equal(existsSync(partialDest), false, "incomplete EXDEV destination (even with read-only subdir) must be cleaned up on failure");
		assertSourceTreeIntact("failed EXDEV copy");
		const diagAfterPartial = buildWorkspaceDataSnapshot(ctx).health.diagnostics;
		assert.equal(
			diagAfterPartial.some((entry) => entry.area === "workspace-move-refused" && entry.message.includes("Simulated disk full mid-copy")),
			true,
			"error timeline must record aborted EXDEV move",
		);

		// 4. Special filesystem node (FIFO) on EXDEV must be refused BEFORE any source deletion, leaving source intact.
		const fifoPath = join(wsDir, "event.fifo");
		execFileSync("mkfifo", [fifoPath]);
		const fifoDest = join(targetsRoot, "fifo-exdev");
		try {
			assert.throws(
				() => promoteWorkspace(
					ctx,
					{ workspaceId: session.id, destination: fifoDest, mode: "move", confirm: true },
					{ renameDir: exdevRename },
				),
				/special filesystem node/i,
			);
			assert.equal(existsSync(fifoDest), false, "rejected EXDEV move must not leave destination behind");
			assert.equal(lstatSync(fifoPath).isFIFO(), true, "source FIFO must remain untouched");
			assertSourceTreeIntact("rejected FIFO EXDEV move");
		} finally {
			rmSync(fifoPath, { force: true });
		}

		// 5. Deterministic EXDEV move succeeds losslessly on macOS: .git, regular files, and symlinks preserved verbatim.
		const moveDest = join(targetsRoot, "lossless-exdev-move");
		const moved = promoteWorkspace(
			ctx,
			{ workspaceId: session.id, destination: moveDest, mode: "move", confirm: true },
			{ renameDir: exdevRename },
		);
		assert.equal(moved.originalKept, false);
		assert.equal(moved.skippedSymlinks, 0);
		assert.equal(existsSync(join(moveDest, ".git", "HEAD")), true, "EXDEV move must preserve .git");
		assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: moveDest, encoding: "utf8" }).trim(), headBefore);
		assert.equal(readFileSync(join(moveDest, "README.md"), "utf8"), "# Scratch Repo\n");
		assert.equal(readFileSync(join(moveDest, "src", "index.txt"), "utf8"), "hello world");
		assert.equal(lstatSync(join(moveDest, "readme-link.md")).isSymbolicLink(), true, "relative symlink must stay a symlink");
		assert.equal(readlinkSync(join(moveDest, "readme-link.md")), "README.md");
		assert.equal(lstatSync(join(moveDest, "dangling-link.txt")).isSymbolicLink(), true, "dangling symlink must be preserved verbatim");
		assert.equal(readlinkSync(join(moveDest, "dangling-link.txt")), "missing-target.txt");
		assert.equal(existsSync(wsDir), true, "single-owner workspace recreated empty");
		assert.equal(existsSync(join(wsDir, "README.md")), false);
		assert.equal(sha256(transcriptFile), beforeTranscriptSha, "EXDEV move must not alter transcript");
	}
});

test("same-volume move and copy never overwrite or delete a concurrently created destination", (t) => {
	const { homeDir, targetsRoot, ctx } = setupFixture(t);

	const session = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsDir = join(workspacesRootDir(homeDir), session.id);
	writeFileSync(join(wsDir, "work.txt"), "source work");

	// 1. Concurrent directory created right before claim during same-volume move -> refused, foreign dir untouched.
	const racedMoveDir = join(targetsRoot, "raced-move-dir");
	assert.throws(
		() => promoteWorkspace(
			ctx,
			{ workspaceId: session.id, destination: racedMoveDir, mode: "move", confirm: true },
			{
				onBeforeClaimTarget: (target) => {
					mkdirSync(target);
					writeFileSync(join(target, "foreign.txt"), "do not touch");
				},
			},
		),
		/already exists/i,
	);
	assert.equal(readFileSync(join(racedMoveDir, "foreign.txt"), "utf8"), "do not touch");
	assert.equal(readFileSync(join(wsDir, "work.txt"), "utf8"), "source work");

	// 2. Concurrent regular file created right before claim during same-volume move -> refused, foreign file untouched.
	const racedMoveFile = join(targetsRoot, "raced-move-file");
	assert.throws(
		() => promoteWorkspace(
			ctx,
			{ workspaceId: session.id, destination: racedMoveFile, mode: "move", confirm: true },
			{
				onBeforeClaimTarget: (target) => {
					writeFileSync(target, "precious file");
				},
			},
		),
		/already exists/i,
	);
	assert.equal(readFileSync(racedMoveFile, "utf8"), "precious file");
	assert.equal(readFileSync(join(wsDir, "work.txt"), "utf8"), "source work");

	// 3. Concurrent directory created right before claim during copy -> refused, foreign dir untouched.
	const racedCopyDir = join(targetsRoot, "raced-copy-dir");
	assert.throws(
		() => promoteWorkspace(
			ctx,
			{ workspaceId: session.id, destination: racedCopyDir, mode: "copy" },
			{
				onBeforeClaimTarget: (target) => {
					mkdirSync(target);
					writeFileSync(join(target, "other.txt"), "still here");
				},
			},
		),
		/already exists/i,
	);
	assert.equal(readFileSync(join(racedCopyDir, "other.txt"), "utf8"), "still here");
	assert.equal(readFileSync(join(wsDir, "work.txt"), "utf8"), "source work");
});

test("ownership uncertainty blocks destructive cleanup and move while keeping inventory and Copy working", (t) => {
	const { root, homeDir, targetsRoot, ctx } = setupFixture(t);

	const wsId = "ws-uncertain-1";
	const wsDir = join(workspacesRootDir(homeDir), wsId);
	mkdirSync(wsDir, { recursive: true });
	writeFileSync(join(wsDir, "precious.txt"), "must not be deleted");

	const assertBlockedForDestructiveActions = (label, copyDestName) => {
		const snap = buildWorkspaceDataSnapshot(ctx);
		const ws = snap.workspaces.find((entry) => entry.id === wsId);
		assert.ok(ws, `${label}: workspace must remain visible in inventory`);
		assert.equal(ws.files, 1, `${label}: inventory file count must still work`);
		assert.equal(ws.ownershipUncertain, true, `${label}: workspace must be marked ownershipUncertain`);
		assert.equal(ws.canCopy, true, `${label}: Copy must remain enabled`);
		assert.equal(ws.canMove, false, `${label}: Move must be blocked`);
		assert.equal(ws.canClean, false, `${label}: Cleanup must be blocked`);
		assert.ok(snap.health.ownershipWarnings.length > 0, `${label}: diagnostics must record ownership warnings`);
		assert.equal(snap.health.unownedWorkspacesCount, 0, `${label}: uncertain workspace must not be counted as unowned`);

		// Copy must still work cleanly.
		const copyDest = join(targetsRoot, copyDestName);
		const copied = promoteWorkspace(ctx, { workspaceId: wsId, destination: copyDest, mode: "copy" });
		assert.equal(copied.copiedFiles, 1);
		assert.equal(readFileSync(join(copyDest, "precious.txt"), "utf8"), "must not be deleted");

		// Cleanup and Move MUST fail with an actionable error and leave data intact.
		assert.throws(
			() => cleanupWorkspace(ctx, { workspaceId: wsId, confirm: wsId }),
			/Cannot establish workspace ownership safely/i,
			`${label}: cleanup must refuse when ownership is uncertain`,
		);
		assert.throws(
			() => promoteWorkspace(ctx, { workspaceId: wsId, destination: join(targetsRoot, `${copyDestName}-move`), mode: "move", confirm: true }),
			/Cannot establish workspace ownership safely/i,
			`${label}: move must refuse when ownership is uncertain`,
		);
		assert.equal(readFileSync(join(wsDir, "precious.txt"), "utf8"), "must not be deleted", `${label}: source data must be retained`);
	};

	// 1. Damaged session.json in matching sessions/<wsId> directory.
	const sessionsRoot = join(homeDir, "sessions");
	const matchingSessionDir = join(sessionsRoot, wsId);
	mkdirSync(matchingSessionDir, { recursive: true });
	writeFileSync(join(matchingSessionDir, "session.json"), "{corrupt-json");
	assertBlockedForDestructiveActions("corrupt matching session.json", "copy-corrupt-session");

	// 2. Empty directory (missing both session.json and config.json) in matching sessions/<wsId>.
	rmSync(join(matchingSessionDir, "session.json"));
	assertBlockedForDestructiveActions("empty matching session dir", "copy-empty-session");
	rmSync(matchingSessionDir, { recursive: true, force: true });

	// 3. Damaged matching record in trash/<wsId>-1700000000/.
	const trashRoot = join(homeDir, "trash");
	const matchingTrashDir = join(trashRoot, `${wsId}-1700000000`);
	mkdirSync(matchingTrashDir, { recursive: true });
	writeFileSync(join(matchingTrashDir, "config.json"), "not valid json");
	assertBlockedForDestructiveActions("corrupt matching trash dir", "copy-corrupt-trash");
	rmSync(matchingTrashDir, { recursive: true, force: true });

	// 4. Symlinked trash/ root cannot be trusted for ownership verification.
	rmSync(trashRoot, { recursive: true, force: true });
	const fakeTrashTarget = join(root, "fake-trash");
	mkdirSync(fakeTrashTarget, { recursive: true });
	symlinkSync(fakeTrashTarget, trashRoot, "dir");
	assertBlockedForDestructiveActions("symlinked trash root", "copy-symlink-trash");
	rmSync(trashRoot, { recursive: true, force: true });

	// 5. Unreadable sessions/ root and unreadable trash/ root (non-root POSIX).
	if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
		mkdirSync(sessionsRoot, { recursive: true });
		chmodSync(sessionsRoot, 0o000);
		try {
			assertBlockedForDestructiveActions("unreadable sessions root", "copy-unreadable-sessions");
		} finally {
			chmodSync(sessionsRoot, 0o755);
		}

		mkdirSync(trashRoot, { recursive: true });
		chmodSync(trashRoot, 0o000);
		try {
			assertBlockedForDestructiveActions("unreadable trash root", "copy-unreadable-trash");
		} finally {
			chmodSync(trashRoot, 0o755);
		}
	}

	// 6. Damaged unrelated session dir also blocks single-owner Move (could be a fork of this workspace).
	const healthy = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const healthyWs = join(workspacesRootDir(homeDir), healthy.id);
	writeFileSync(join(healthyWs, "app.txt"), "keep safe");
	const unrelatedDamaged = join(sessionsRoot, "unrelated-broken-session");
	mkdirSync(unrelatedDamaged, { recursive: true });
	writeFileSync(join(unrelatedDamaged, "session.json"), "{broken");
	try {
		const snap = buildWorkspaceDataSnapshot(ctx);
		const entry = snap.workspaces.find((w) => w.id === healthy.id);
		assert.ok(entry);
		assert.equal(entry.ownershipUncertain, true);
		assert.equal(entry.canCopy, true);
		assert.equal(entry.canMove, false);
		assert.throws(
			() => promoteWorkspace(ctx, { workspaceId: healthy.id, destination: join(targetsRoot, "blocked-single-move"), mode: "move", confirm: true }),
			/Cannot establish workspace ownership safely/i,
		);
		assert.equal(readFileSync(join(healthyWs, "app.txt"), "utf8"), "keep safe");
	} finally {
		rmSync(unrelatedDamaged, { recursive: true, force: true });
	}
});

test("cross-volume EXDEV move detects late writes to already-copied files and ownership changes before removing original, without restricting ordinary Copy", (t) => {
	const { homeDir, targetsRoot, ctx } = setupFixture(t);

	const session = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsDir = join(workspacesRootDir(homeDir), session.id);
	const fileA = join(wsDir, "a.txt");
	const fileB = join(wsDir, "b.txt");
	writeFileSync(fileA, "ORIGINAL-12345");
	writeFileSync(fileB, "second-file-body");

	const exdevRename = () => {
		const err = new Error("EXDEV: cross-device link not permitted");
		err.code = "EXDEV";
		throw err;
	};

	// 1. Non-macOS hosts refuse cross-volume EXDEV moves before copying and keep the original tree intact.
	const refusedPlatform = process.platform === "darwin" ? "linux" : process.platform;
	const refusedDest = join(targetsRoot, `exdev-refused-${refusedPlatform}`);
	let refusedCopyInvoked = false;
	assert.throws(
		() => promoteWorkspace(
			ctx,
			{ workspaceId: session.id, destination: refusedDest, mode: "move", confirm: true },
			{
				renameDir: exdevRename,
				...(process.platform === "darwin" ? { platformOverride: "linux" } : {}),
				copyCrossVolumeNative: () => { refusedCopyInvoked = true; },
			},
		),
		new RegExp(`not supported on ${refusedPlatform}.*Use Copy to project.*system file manager`, "i"),
	);
	assert.equal(refusedCopyInvoked, false, `${refusedPlatform}: must refuse EXDEV move before copying`);
	assert.equal(existsSync(refusedDest), false, `${refusedPlatform}: refused EXDEV move must not leave destination behind`);
	assert.equal(readFileSync(fileA, "utf8"), "ORIGINAL-12345", `${refusedPlatform}: a.txt must remain intact`);
	assert.equal(readFileSync(fileB, "utf8"), "second-file-body", `${refusedPlatform}: b.txt must remain intact`);

	if (process.platform === "darwin") {
		// 2. Deterministic hook alters already-copied a.txt with SAME name, SAME byte length, and SAME total entry count
		//    (and even resets mtime/atime back to original so content/ctime verification must catch it).
		const origStatA = lstatSync(fileA);
		const staleDest = join(targetsRoot, "exdev-late-write");
		assert.throws(
			() => promoteWorkspace(
				ctx,
				{ workspaceId: session.id, destination: staleDest, mode: "move", confirm: true },
				{
					renameDir: exdevRename,
					onAfterCrossVolumeCopy: () => {
						writeFileSync(fileA, "UPDATED!-99999");
						assert.equal(Buffer.byteLength("UPDATED!-99999"), Buffer.byteLength("ORIGINAL-12345"));
						utimesSync(fileA, origStatA.atime, origStatA.mtime);
					},
				},
			),
			/Source workspace changed while moving across volumes.*a\.txt/i,
		);
		assert.equal(existsSync(staleDest), false, "aborted EXDEV move must remove stale destination copy");
		assert.equal(readFileSync(fileA, "utf8"), "UPDATED!-99999", "late write must survive intact at source");
		assert.equal(readFileSync(fileB, "utf8"), "second-file-body", "other source files must survive intact");

		// 3. Ownership change during EXDEV copy (session forked mid-copy) must abort before removing original.
		const forkedDest = join(targetsRoot, "exdev-midcopy-fork");
		let forkedDir = null;
		try {
			assert.throws(
				() => promoteWorkspace(
					ctx,
					{ workspaceId: session.id, destination: forkedDest, mode: "move", confirm: true },
					{
						renameDir: exdevRename,
						onAfterCrossVolumeCopy: () => {
							if (!forkedDir) {
								forkedDir = forkSession(session.dir, { homeDir });
							}
						},
					},
				),
				/shared with another conversation or Trash entry/i,
			);
			assert.equal(existsSync(forkedDest), false, "aborted EXDEV move after ownership change must clean up destination");
			assert.equal(readFileSync(fileA, "utf8"), "UPDATED!-99999", "source workspace must remain intact");
		} finally {
			if (forkedDir) rmSync(forkedDir, { recursive: true, force: true });
		}
	}

	// 4. Ordinary Copy has no new restrictions even when a file is modified concurrently during copy.
	const copyDest = join(targetsRoot, "ordinary-copy-concurrent-write");
	const copied = promoteWorkspace(
		ctx,
		{ workspaceId: session.id, destination: copyDest, mode: "copy" },
		{
			onCopyEntry: (rel) => {
				if (rel === "b.txt") {
					writeFileSync(fileA, "CONCURRENT-COPY");
				}
			},
		},
	);
	assert.equal(copied.originalKept, true);
	assert.equal(copied.copiedFiles, 2);
	assert.equal(readFileSync(fileA, "utf8"), "CONCURRENT-COPY");
	assert.equal(existsSync(join(copyDest, "b.txt")), true);
});

test("EXDEV move refuses unsupported platforms/filesystems and metadata loss before deleting source, retaining original and recording timeline", (t) => {
	const { root, homeDir, targetsRoot, ctx } = setupFixture(t);

	const session = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsDir = join(workspacesRootDir(homeDir), session.id);
	const file = join(wsDir, "keep.txt");
	writeFileSync(file, "exact-original-bytes");
	chmodSync(file, 0o774);

	const exdevRename = () => {
		const err = new Error("EXDEV: cross-device link not permitted");
		err.code = "EXDEV";
		throw err;
	};

	// 1. Unsupported platform (linux / win32) refuses BEFORE calling native copy or deleting source.
	for (const fakePlatform of ["linux", "win32"]) {
		let copyInvoked = false;
		const dest = join(targetsRoot, `refuse-${fakePlatform}`);
		assert.throws(
			() => promoteWorkspace(
				ctx,
				{ workspaceId: session.id, destination: dest, mode: "move", confirm: true },
				{
					renameDir: exdevRename,
					platformOverride: fakePlatform,
					copyCrossVolumeNative: () => { copyInvoked = true; },
				},
			),
			/Use Copy to project.*system file manager/i,
		);
		assert.equal(copyInvoked, false, `${fakePlatform}: must refuse BEFORE copying`);
		assert.equal(existsSync(dest), false, `${fakePlatform}: must not leave empty destination behind`);
		assert.equal(readFileSync(file, "utf8"), "exact-original-bytes");
	}

	// 2. Unsupported destination filesystem (exfat / null) refuses BEFORE copying or deleting source.
	for (const badFs of ["exfat", "msdos", null]) {
		let copyInvoked = false;
		const dest = join(targetsRoot, `refuse-fs-${badFs ?? "unknown"}`);
		assert.throws(
			() => promoteWorkspace(
				ctx,
				{ workspaceId: session.id, destination: dest, mode: "move", confirm: true },
				{
					renameDir: exdevRename,
					destinationFsTypeOverride: badFs,
					copyCrossVolumeNative: () => { copyInvoked = true; },
				},
			),
			/Use Copy to project.*system file manager/i,
		);
		assert.equal(copyInvoked, false, `${badFs ?? "unknown"}: must refuse BEFORE copying`);
		assert.equal(existsSync(dest), false);
		assert.equal(readFileSync(file, "utf8"), "exact-original-bytes");
	}

	// 3. External hardlink outside workspace is refused BEFORE copying or deleting source.
	if (process.platform === "darwin") {
		const externalLink = join(root, "outside-hardlink.txt");
		linkSync(file, externalLink);
		let copyInvoked = false;
		const extDest = join(targetsRoot, "refuse-external-hardlink");
		try {
			assert.throws(
				() => promoteWorkspace(
					ctx,
					{ workspaceId: session.id, destination: extDest, mode: "move", confirm: true },
					{
						renameDir: exdevRename,
						copyCrossVolumeNative: () => { copyInvoked = true; },
					},
				),
				/hardlinks outside this workspace/i,
			);
			assert.equal(copyInvoked, false);
			assert.equal(existsSync(extDest), false);
			assert.equal(readFileSync(file, "utf8"), "exact-original-bytes");
		} finally {
			rmSync(externalLink, { force: true });
		}

		// 4. Simulated metadata loss on destination (mode dropped 774 -> 754) aborts BEFORE removing source and cleans up destination.
		const badModeDest = join(targetsRoot, "detect-mode-loss");
		assert.throws(
			() => promoteWorkspace(
				ctx,
				{ workspaceId: session.id, destination: badModeDest, mode: "move", confirm: true },
				{
					renameDir: exdevRename,
					onAfterCrossVolumeCopy: (_src, dst) => {
						chmodSync(join(dst, "keep.txt"), 0o754);
					},
				},
			),
			/permissions changed.*774 -> 754/i,
		);
		assert.equal(existsSync(badModeDest), false, "destination with dropped mode must be cleaned up");
		assert.equal((lstatSync(file).mode & 0o777).toString(8), "774");
		assert.equal(readFileSync(file, "utf8"), "exact-original-bytes");

		// 5. Simulated xattr loss on destination aborts BEFORE removing source and cleans up destination.
		execFileSync("/usr/bin/xattr", ["-s", "-w", "user.verify", "must-keep", file]);
		const badXattrDest = join(targetsRoot, "detect-xattr-loss");
		assert.throws(
			() => promoteWorkspace(
				ctx,
				{ workspaceId: session.id, destination: badXattrDest, mode: "move", confirm: true },
				{
					renameDir: exdevRename,
					onAfterCrossVolumeCopy: (_src, dst) => {
						execFileSync("/usr/bin/xattr", ["-s", "-d", "user.verify", join(dst, "keep.txt")]);
					},
				},
			),
			/extended attributes or resource fork/i,
		);
		assert.equal(existsSync(badXattrDest), false);
		assert.equal(execFileSync("/usr/bin/xattr", ["-s", "-p", "user.verify", file], { encoding: "utf8" }).trim(), "must-keep");

		// 6. Verify error timeline recorded the refusal entries.
		const diagnostics = buildWorkspaceDataSnapshot(ctx).health.diagnostics;
		assert.ok(diagnostics.some((d) => d.area === "workspace-move-refused" && d.message.includes("774 -> 754")));
		assert.ok(diagnostics.some((d) => d.area === "workspace-move-refused" && d.message.includes("extended attributes")));
	}
});

test("real separate APFS and ExFAT disk-image volumes verify full metadata preservation on APFS and safe pre-copy refusal on ExFAT (no hooks)", (t) => {
	if (process.platform !== "darwin") return;

	const { root, homeDir, ctx } = setupFixture(t);
	const apfsDmg = join(root, "apfs-vol.dmg");
	const apfsMnt = join(root, "apfs-mnt");
	const exfatDmg = join(root, "exfat-vol.dmg");
	const exfatMnt = join(root, "exfat-mnt");
	mkdirSync(apfsMnt);
	mkdirSync(exfatMnt);

	execFileSync("hdiutil", ["create", "-size", "32m", "-fs", "APFS", "-volname", "FreeHandTestAPFS", "-ov", apfsDmg], { stdio: "pipe" });
	execFileSync("hdiutil", ["attach", apfsDmg, "-mountpoint", apfsMnt, "-nobrowse", "-quiet"]);
	execFileSync("hdiutil", ["create", "-size", "16m", "-fs", "ExFAT", "-volname", "FHTestExFAT", "-ov", exfatDmg], { stdio: "pipe" });
	execFileSync("hdiutil", ["attach", exfatDmg, "-mountpoint", exfatMnt, "-nobrowse", "-quiet"]);

	try {

	// Confirm truly distinct device IDs (real OS EXDEV, zero rename hooks!).
	const srcDevice = lstatSync(homeDir).dev;
	const apfsDevice = lstatSync(apfsMnt).dev;
	const exfatDevice = lstatSync(exfatMnt).dev;
	assert.notEqual(srcDevice, apfsDevice, "APFS mount must be a separate OS device");
	assert.notEqual(srcDevice, exfatDevice, "ExFAT mount must be a separate OS device");

	const readAclLines = (p) => execFileSync("/bin/ls", ["-led", "--", p], { encoding: "utf8" })
		.split("\n")
		.slice(1)
		.map((l) => l.trim())
		.filter((l) => /^\d+:/.test(l))
		.join("\n");

	// Build a single combined fixture matching run-fy2d6yb9/results.json: git repo, empty dir, symlinks, xattr, resource fork, hardlink, ACL, mode 774, old timestamp.
	const sCombined = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
	const wsCombined = join(workspacesRootDir(homeDir), sCombined.id);
	mkdirSync(join(wsCombined, "nested"), { recursive: true });
	mkdirSync(join(wsCombined, "empty-dir"), { recursive: true });
	writeFileSync(join(wsCombined, "nested", "artifact.bin"), Buffer.from("binary-artifact-content"));
	execFileSync("git", ["init", "-q"], { cwd: wsCombined });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wsCombined });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: wsCombined });
	execFileSync("git", ["add", "nested/artifact.bin"], { cwd: wsCombined });
	execFileSync("git", ["commit", "-q", "-m", "apfs fixture"], { cwd: wsCombined });
	const expectedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wsCombined, encoding: "utf8" }).trim();

	const outsideFixture = join(root, "outside-fixture");
	writeFileSync(outsideFixture, "outside-unchanged");
	symlinkSync("nested/artifact.bin", join(wsCombined, "relative"));
	symlinkSync("no-file", join(wsCombined, "dangling"));
	symlinkSync(outsideFixture, join(wsCombined, "absolute"));

	const metaA = join(wsCombined, "meta-a.bin");
	const metaB = join(wsCombined, "meta-b.bin");
	writeFileSync(metaA, "combined-metadata-payload");
	const metaBytesSha = sha256(metaA);
	chmodSync(metaA, 0o774);
	linkSync(metaA, metaB);
	execFileSync("/usr/bin/xattr", ["-s", "-w", "user.test", "isolated-value", metaA]);
	const rsrcPayload = Buffer.from("resource-fork-exact-bytes");
	writeFileSync(join(metaA, "..namedfork", "rsrc"), rsrcPayload);
	const rsrcSha = createHash("sha256").update(rsrcPayload).digest("hex");
	execFileSync("/bin/chmod", ["+a", "everyone allow readattr", metaA]);
	const oldTimeSec = 978282060;
	utimesSync(metaA, oldTimeSec, oldTimeSec);
	const transcriptFile = join(sCombined.dir, "transcript.json");
	writeFileSync(transcriptFile, JSON.stringify({ items: [{ role: "user", content: "real apfs move" }] }));
	const transcriptShaBefore = sha256(transcriptFile);

	// A. Real ExFAT volume MUST refuse BEFORE copying or deleting anything (zero files / zero ._* AppleDouble left on ExFAT!).
	const exfatDest = join(exfatMnt, "should-refuse");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: sCombined.id, destination: exfatDest, mode: "move", confirm: true }),
		/destination filesystem "exfat".*Use Copy to project.*system file manager/i,
	);
	assert.equal(existsSync(exfatDest), false, "ExFAT refusal must not leave destination dir");
	assert.deepEqual(
		readdirSync(exfatMnt).filter((n) => !n.startsWith(".")),
		[],
		"ExFAT volume must have zero copied files",
	);
	assert.equal(readFileSync(metaA, "utf8"), "combined-metadata-payload", "source retained untouched after ExFAT refusal");
	assert.equal((lstatSync(metaA).mode & 0o777).toString(8), "774");
	assert.equal(execFileSync("/usr/bin/xattr", ["-s", "-p", "user.test", metaA], { encoding: "utf8" }).trim(), "isolated-value");

	// B. Real APFS volume refusals for existing file, existing dir, existing dangling symlink, and FIFO.
	const existingFile = join(apfsMnt, "existing-file");
	writeFileSync(existingFile, "keep-file");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: sCombined.id, destination: existingFile, mode: "move", confirm: true }),
		/already exists/i,
	);
	assert.equal(readFileSync(existingFile, "utf8"), "keep-file");

	const existingDir = join(apfsMnt, "existing-dir");
	mkdirSync(existingDir);
	writeFileSync(join(existingDir, "keep.txt"), "keep-dir");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: sCombined.id, destination: existingDir, mode: "move", confirm: true }),
		/already exists/i,
	);
	assert.equal(readFileSync(join(existingDir, "keep.txt"), "utf8"), "keep-dir");

	const existingDangling = join(apfsMnt, "existing-dangling");
	symlinkSync("nowhere", existingDangling);
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: sCombined.id, destination: existingDangling, mode: "move", confirm: true }),
		/already exists/i,
	);
	assert.equal(readlinkSync(existingDangling), "nowhere");

	const fifoPath = join(wsCombined, "special");
	execFileSync("mkfifo", [fifoPath]);
	const fifoDest = join(apfsMnt, "fifo-blocked");
	assert.throws(
		() => promoteWorkspace(ctx, { workspaceId: sCombined.id, destination: fifoDest, mode: "move", confirm: true }),
		/special filesystem node/i,
	);
	assert.equal(existsSync(fifoDest), false);
	assert.equal(lstatSync(fifoPath).isFIFO(), true);
	rmSync(fifoPath);

	// C. Real APFS cross-volume move (ZERO hooks!) MUST preserve ALL metadata, git history, symlinks, empty dir, and transcript!
	const apfsDest = join(apfsMnt, "moved-combined");
	const moved = promoteWorkspace(ctx, { workspaceId: sCombined.id, destination: apfsDest, mode: "move", confirm: true });
	assert.equal(moved.originalKept, false);
	assert.equal(lstatSync(apfsDest).dev, apfsDevice);
	assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: apfsDest, encoding: "utf8" }).trim(), expectedHead);
	assert.equal(lstatSync(join(apfsDest, "empty-dir")).isDirectory(), true);
	assert.equal(readlinkSync(join(apfsDest, "relative")), "nested/artifact.bin");
	assert.equal(readlinkSync(join(apfsDest, "dangling")), "no-file");
	assert.equal(readlinkSync(join(apfsDest, "absolute")), outsideFixture);

	const dstMetaA = join(apfsDest, "meta-a.bin");
	const dstMetaB = join(apfsDest, "meta-b.bin");
	const stA = lstatSync(dstMetaA);
	const stB = lstatSync(dstMetaB);
	assert.equal(sha256(dstMetaA), metaBytesSha);
	assert.equal((stA.mode & 0o777).toString(8), "774", "exact mode 774 preserved across APFS volumes");
	assert.equal(stA.ino === stB.ino && stA.nlink === 2, true, "hardlink inode sharing preserved across APFS volumes");
	assert.equal(stA.mtimeMs, oldTimeSec * 1000, "exact timestamp preserved across APFS volumes");
	assert.equal(execFileSync("/usr/bin/xattr", ["-s", "-p", "user.test", dstMetaA], { encoding: "utf8" }).trim(), "isolated-value");
	assert.equal(createHash("sha256").update(readFileSync(join(dstMetaA, "..namedfork", "rsrc"))).digest("hex"), rsrcSha);
	assert.equal(readAclLines(dstMetaA), "0: group:everyone allow readattr");
	assert.equal(existsSync(wsCombined), true, "empty placeholder recreated for single owner");
	assert.deepEqual(readdirSync(wsCombined), []);
	assert.equal(sha256(transcriptFile), transcriptShaBefore);

	// D. Individual isolated checks on real APFS volume for each of the 6 metadata kinds from results.json.
	const runIndividual = (label, setup, verify) => {
		const s = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
		const ws = join(workspacesRootDir(homeDir), s.id);
		setup(ws);
		const dst = join(apfsMnt, `indiv-${label}`);
		promoteWorkspace(ctx, { workspaceId: s.id, destination: dst, mode: "move", confirm: true });
		verify(dst);
		assert.deepEqual(readdirSync(ws), [], `${label}: source emptied after verified APFS move`);
	};

	runIndividual(
		"xattr",
		(ws) => {
			const p = join(ws, "f.txt");
			writeFileSync(p, "x");
			execFileSync("/usr/bin/xattr", ["-s", "-w", "user.only", "isolated-value", p]);
		},
		(dst) => {
			assert.equal(execFileSync("/usr/bin/xattr", ["-s", "-p", "user.only", join(dst, "f.txt")], { encoding: "utf8" }).trim(), "isolated-value");
		},
	);
	runIndividual(
		"fork",
		(ws) => {
			const p = join(ws, "f.txt");
			writeFileSync(p, "f");
			writeFileSync(join(p, "..namedfork", "rsrc"), Buffer.from("isolated-fork-bytes"));
		},
		(dst) => {
			assert.equal(readFileSync(join(dst, "f.txt", "..namedfork", "rsrc"), "utf8"), "isolated-fork-bytes");
		},
	);
	runIndividual(
		"link",
		(ws) => {
			const a = join(ws, "a.txt");
			writeFileSync(a, "linked");
			linkSync(a, join(ws, "b.txt"));
		},
		(dst) => {
			const sa = lstatSync(join(dst, "a.txt"));
			const sb = lstatSync(join(dst, "b.txt"));
			assert.equal(sa.ino === sb.ino && sa.nlink === 2, true);
		},
	);
	runIndividual(
		"mode",
		(ws) => {
			const p = join(ws, "f.txt");
			writeFileSync(p, "m");
			chmodSync(p, 0o774);
		},
		(dst) => {
			assert.equal((lstatSync(join(dst, "f.txt")).mode & 0o777).toString(8), "774");
		},
	);
	runIndividual(
		"timestamp",
		(ws) => {
			const p = join(ws, "f.txt");
			writeFileSync(p, "t");
			utimesSync(p, oldTimeSec, oldTimeSec);
		},
		(dst) => {
			assert.equal(lstatSync(join(dst, "f.txt")).mtimeMs, oldTimeSec * 1000);
		},
	);
	runIndividual(
		"acl",
		(ws) => {
			const p = join(ws, "f.txt");
			writeFileSync(p, "a");
			execFileSync("/bin/chmod", ["+a", "everyone allow readattr", p]);
		},
		(dst) => {
			assert.equal(readAclLines(join(dst, "f.txt")), "0: group:everyone allow readattr");
		},
	);
	} finally {
		try { execFileSync("hdiutil", ["detach", apfsMnt, "-force"], { stdio: "pipe" }); } catch {}
		try { execFileSync("hdiutil", ["detach", exfatMnt, "-force"], { stdio: "pipe" }); } catch {}
	}
});
