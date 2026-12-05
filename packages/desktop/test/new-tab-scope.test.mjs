import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { createSession } from "@freehandts/host";
import { projectPath } from "../dist/paths.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function makeTempDir(t, prefix = "freehand-new-tab-") {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function withIsolatedHome(t, root, config = { sandbox: "host" }) {
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify(config));
	const previous = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previous;
	});
	return home;
}

function git(cwd, root, ...args) {
	execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: join(root, "missing-git-config"),
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
}

function sessionCount(home) {
	try {
		return readdirSync(join(home, "sessions")).length;
	} catch {
		return 0;
	}
}

test("newSessionForTarget resolves active tab A real cwd even after registering project B", (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const rawProjectA = join(root, "project-a");
	const rawProjectB = join(root, "project-b");
	mkdirSync(rawProjectA, { recursive: true });
	mkdirSync(rawProjectB, { recursive: true });
	const projectA = projectPath(rawProjectA);
	const projectB = projectPath(rawProjectB);

	const workspace = new DesktopWorkspace(join(root, "workspace.json"));
	workspace.setProject(projectA);
	const viewA = workspace.newSession();
	const idA = viewA.session.meter.sessionId;
	assert.equal(viewA.session.meter.workdir, projectA);

	// Register B last (sidebar active project becomes B, selected becomes null).
	const viewRegB = workspace.setProject(projectB);
	assert.equal(viewRegB.project, projectB);
	assert.equal(viewRegB.session, null);

	// Open A from another project, switching its folder and session together.
	const returnedA = workspace.openSession(idA);
	assert.equal(returnedA.project, projectA);
	assert.equal(returnedA.session.meter.sessionId, idA);
	assert.equal(returnedA.projectWorkbench?.target.kind, "session");
	assert.equal(returnedA.projectWorkbench?.target.sessionId, idA);

	// Scoped tab '+' creates session C in A (NOT B).
	const viewC = workspace.newSessionForTarget(returnedA.projectWorkbench.target);
	const idC = viewC.session.meter.sessionId;
	assert.notEqual(idC, idA);
	assert.equal(viewC.session.meter.workdir, projectA);
	assert.equal(viewC.projectWorkbench?.cwd, projectA);
	assert.equal(viewC.projectWorkbench?.project, projectA);
	assert.equal(viewC.project, projectA);
	assert.deepEqual(viewC.projects, [projectA, projectB]);

	const groupA = viewC.projectGroups.find((group) => group.path === projectA);
	const groupB = viewC.projectGroups.find((group) => group.path === projectB);
	assert.ok(groupA?.sessions.some((item) => item.id === idC), "session C belongs to project A");
	assert.equal(groupB?.sessions.some((item) => item.id === idC), false, "session C must not belong to project B");

	// Explicit sidebar '+' on B (selectProject(B) + newSession()) still creates in B.
	workspace.selectRegisteredProject(projectB);
	const viewD = workspace.newSession();
	assert.equal(viewD.session.meter.workdir, projectB);
	assert.ok(viewD.projectGroups.find((group) => group.path === projectB)?.sessions.some((item) => item.id === viewD.session.meter.sessionId));
});

test("newSessionForTarget opens a linked worktree in its own folder", (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const mainRepo = join(root, "repo-main");
	const linkedWorktree = join(root, "repo-feature-wt");
	const projectB = join(root, "project-b");
	mkdirSync(mainRepo, { recursive: true });
	mkdirSync(projectB, { recursive: true });

	git(mainRepo, root, "init");
	git(mainRepo, root, "config", "user.name", "Test User");
	git(mainRepo, root, "config", "user.email", "test@example.com");
	writeFileSync(join(mainRepo, "README.md"), "# main\n");
	git(mainRepo, root, "add", "README.md");
	git(mainRepo, root, "commit", "-m", "initial");
	git(mainRepo, root, "worktree", "add", "-b", "feature-wt", linkedWorktree);

	const canonicalMain = projectPath(mainRepo);
	const canonicalWt = projectPath(linkedWorktree);
	const canonicalB = projectPath(projectB);

	const wtSession = createSession({ cwd: canonicalWt, surface: "graphical", sandbox: "host", homeDir: home });
	const workspace = new DesktopWorkspace(join(root, "workspace.json"));
	workspace.setProject(canonicalMain);
	workspace.setProject(canonicalB);

	const openedWt = workspace.openSession(wtSession.id);
	assert.equal(openedWt.project, canonicalWt);
	assert.equal(openedWt.projectWorkbench?.cwd, canonicalWt);
	assert.equal(openedWt.projectWorkbench?.checkoutRef, "feature-wt");
	assert.equal(openedWt.projectWorkbench?.project, canonicalMain);

	const nextWt = workspace.newSessionForTarget(openedWt.projectWorkbench.target);
	const nextId = nextWt.session.meter.sessionId;
	assert.notEqual(nextId, wtSession.id);
	assert.equal(nextWt.session.meter.workdir, canonicalWt, "must inherit linked worktree cwd, not main repo or project B");
	assert.equal(nextWt.projectWorkbench?.cwd, canonicalWt);
	assert.equal(nextWt.projectWorkbench?.project, canonicalMain);
	assert.deepEqual(nextWt.projects, [canonicalMain, canonicalB, canonicalWt]);
	const mainGroup = nextWt.projectGroups.find((group) => group.path === canonicalMain);
	assert.deepEqual(mainGroup.sessions, []);
	const checkout = nextWt.projectGroups.find((group) => group.path === canonicalWt);
	assert.ok(checkout.sessions.some((item) => item.id === nextId && item.project === canonicalWt));
});

test("newSessionForTarget creates a brand-new private scratch directory for no-project sessions", (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const projectB = join(root, "project-b");
	mkdirSync(projectB, { recursive: true });
	const canonicalB = projectPath(projectB);

	const workspace = new DesktopWorkspace(join(root, "workspace.json"));
	const scratchA = workspace.newNoProjectSession();
	const idA = scratchA.session.meter.sessionId;
	const dirA = scratchA.session.meter.workdir;
	const workspacesPrefix = `${realpathSync(join(home, "workspaces"))}${sep}`;
	assert.ok(dirA.startsWith(workspacesPrefix), `expected scratch dir under workspaces/: ${dirA}`);
	assert.equal(scratchA.projectWorkbench?.project, null);

	// Register B, then return to no-project session A.
	workspace.setProject(canonicalB);
	const returned = workspace.openSession(idA);
	assert.equal(returned.project, null);
	assert.equal(returned.projectWorkbench?.target.kind, "session");
	assert.equal(returned.projectWorkbench?.project, null);

	// Scoped tab '+' creates a brand-new private scratch directory (NOT reusing dirA, NOT using projectB).
	const scratchB = workspace.newSessionForTarget(returned.projectWorkbench.target);
	const idB = scratchB.session.meter.sessionId;
	const dirB = scratchB.session.meter.workdir;
	assert.notEqual(idB, idA);
	assert.notEqual(dirB, dirA, "must create a fresh private scratch directory instead of reusing previous session dir");
	assert.notEqual(dirB, canonicalB, "must not leak into registered project B");
	assert.ok(dirB.startsWith(workspacesPrefix), `expected fresh scratch dir under workspaces/: ${dirB}`);
	assert.equal(scratchB.projectWorkbench?.project, null);
});

test("newSessionForTarget rejects stale selections, wrong window/session ownership, and arbitrary path payloads", (t) => {
	const root = makeTempDir(t);
	const home = withIsolatedHome(t, root);
	const projectA = join(root, "project-a");
	const projectB = join(root, "project-b");
	const outsideDir = join(root, "outside-secret");
	mkdirSync(projectA, { recursive: true });
	mkdirSync(projectB, { recursive: true });
	mkdirSync(outsideDir, { recursive: true });

	const workspace = new DesktopWorkspace(join(root, "workspace.json"));
	workspace.setProject(projectA);
	const viewA = workspace.newSession();
	const idA = viewA.session.meter.sessionId;
	const staleTargetA = viewA.projectWorkbench.target;

	workspace.setProject(projectB);
	const folderTargetB = workspace.view().projectWorkbench.target;
	assert.equal(folderTargetB.kind, "folder");
	const viewB = workspace.newSessionForTarget(folderTargetB);
	const idB = viewB.session.meter.sessionId;
	assert.equal(viewB.session.meter.workdir, projectPath(projectB));
	const currentSelection = viewB.projectWorkbench.target.selection;

	const countBefore = sessionCount(home);

	// 1. Stale selection generation from earlier A view.
	assert.throws(() => workspace.newSessionForTarget(staleTargetA), /selected workspace changed/i);

	// 2. Non-selected sessionId with forged current selection generation.
	assert.throws(
		() => workspace.newSessionForTarget({ kind: "session", sessionId: idA, selection: currentSelection }),
		/selected session changed/i,
	);

	// 3. Folder target while a session is actively selected.
	assert.throws(
		() => workspace.newSessionForTarget({ kind: "folder", selection: currentSelection }),
		/selected workspace changed/i,
	);

	// 4. Multi-window ownership: window 2 has A selected while window 1 has B selected.
	const win1 = workspace.registerWindow();
	const win2 = workspace.registerWindow(win1);
	assert.notEqual(win2, win1);
	const win2ViewA = workspace.runInWindow(win2, () => workspace.openSession(idA));
	const win2TargetA = win2ViewA.projectWorkbench.target;
	assert.throws(
		() => workspace.runInWindow(win1, () => workspace.newSessionForTarget(win2TargetA)),
		/selected (workspace|session) changed/i,
	);
	assert.throws(
		() => workspace.runInWindow(win2, () => workspace.newSessionForTarget(viewB.projectWorkbench.target)),
		/selected (workspace|session) changed/i,
	);

	// 5. Arbitrary path / malformed payloads from renderer must always be rejected.
	const invalidPayloads = [
		outsideDir,
		null,
		undefined,
		{ path: outsideDir },
		{ cwd: outsideDir },
		{ kind: "session", sessionId: idB, selection: currentSelection, path: outsideDir },
		{ kind: "session", sessionId: idB, selection: currentSelection, cwd: outsideDir },
		{ kind: "folder", selection: currentSelection, path: outsideDir },
		{ kind: "session", sessionId: "../escape", selection: currentSelection },
		{ kind: "session", sessionId: idB, selection: 0 },
		{ kind: "path", path: outsideDir, selection: currentSelection },
	];
	for (const payload of invalidPayloads) {
		assert.throws(
			() => workspace.newSessionForTarget(payload),
			/Invalid/i,
			`payload should be rejected: ${JSON.stringify(payload)}`,
		);
	}

	assert.equal(sessionCount(home), countBefore, "rejected requests must create zero sessions");
});
