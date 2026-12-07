import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSession, SnapshotConflict, SnapshotError, Snapshots } from "@freehandts/host";

function git(cwd: string, ...args: string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
		"-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
		cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function repository(cwd: string): string {
	mkdirSync(cwd, { recursive: true });
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "tracked"), "committed\n");
	git(cwd, "add", "tracked");
	git(cwd, "commit", "-qm", "fixture");
	return git(cwd, "rev-parse", "HEAD");
}

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-restore-boundaries-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const homeDir = join(root, "home");
	repository(cwd);
	return { root, cwd, snapshots(workdir: string) {
		const { dir } = createSession({ cwd: workdir, sandbox: "host", homeDir });
		return new Snapshots({ sessionDir: dir, workdir, homeDir });
	} };
}

async function begin(snapshots: Snapshots, label: string): Promise<string> {
	const commit = await snapshots.checkpoint(label);
	assert.ok(commit, snapshots.disabledReason ?? "expected a checkpoint");
	return commit;
}

async function refusesUndo(snapshots: Snapshots, commit: string): Promise<void> {
	await assert.rejects(snapshots.undo({ expectedTurn: commit }), SnapshotError);
	assert.ok(snapshots.entries().some(entry => entry.commit === commit && entry.end), "refusal must keep the checkpoint");
}

test("concurrent turns in a repository and an aliased child cannot undo each other's files", async t => {
	const { cwd, root, snapshots } = fixture(t);
	const child = join(cwd, "src");
	mkdirSync(child);
	const alias = join(root, "alternate-project-path");
	symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
	const inner = snapshots(join(alias, "src")), outer = snapshots(cwd);
	const innerCommit = await begin(inner, "edit inside src");
	const outerCommit = await begin(outer, "edit from the repository root");
	writeFileSync(join(child, "from-child"), "child edit");
	writeFileSync(join(child, "from-root"), "root edit");
	assert.ok(await inner.finishTurn(innerCommit, true));
	assert.ok(await outer.finishTurn(outerCommit, true));

	await refusesUndo(outer, outerCommit);
	await refusesUndo(inner, innerCommit);
	assert.equal(readFileSync(join(child, "from-child"), "utf8"), "child edit");
	assert.equal(readFileSync(join(child, "from-root"), "utf8"), "root edit");
});

test("an older disjoint turn stays undoable after a later turn in a child directory", async t => {
	const { cwd, snapshots } = fixture(t);
	const child = join(cwd, "src");
	mkdirSync(child);
	const outer = snapshots(cwd), inner = snapshots(child);
	const selected = await begin(outer, "old isolated turn");
	writeFileSync(join(cwd, "old-change"), "old");
	assert.ok(await outer.finishTurn(selected, true));
	const next = await begin(inner, "later child turn");
	writeFileSync(join(child, "new-change"), "new");
	assert.ok(await inner.finishTurn(next, true));
	const latest = await begin(outer, "later parent turn");
	writeFileSync(join(cwd, "latest"), "latest");
	assert.ok(await outer.finishTurn(latest, true));

	assert.equal((await outer.undo({ expectedTurn: selected }))?.checkpoint.commit, selected);
	assert.equal(existsSync(join(cwd, "old-change")), false);
	assert.equal(readFileSync(join(child, "new-change"), "utf8"), "new");
	assert.equal(readFileSync(join(cwd, "latest"), "utf8"), "latest");
	assert.ok(outer.entries().some(entry => entry.commit === latest));
});

test("an unreadable index in the same checkout preserves review and blocks file restoration", async t => {
	const { cwd, snapshots } = fixture(t);
	const edited = snapshots(cwd);
	const other = snapshots(cwd);
	const commit = await begin(edited, "edit tracked");
	writeFileSync(join(cwd, "tracked"), "keep this change");
	assert.ok(await edited.finishTurn(commit, true));
	writeFileSync(other.indexPath, "{invalid");
	const entry = edited.entries()[0]!;
	assert.match(edited.overlapReason([entry]) ?? "", /Cannot verify/);
	const diff = await edited.diff(commit, { toRef: entry.end! });
	assert.ok(diff?.patch.includes("keep this change"));
	await refusesUndo(edited, commit);
	assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "keep this change");
});

for (const location of ["sibling", "nested"] as const) {
	test(`overlapping turns in a checkout and its ${location} linked worktree can undo their own edits`, async t => {
		const { cwd, root, snapshots } = fixture(t);
		const other = join(location === "sibling" ? root : cwd, "other");
		git(cwd, "worktree", "add", "--detach", "-q", other, "HEAD");
		const main = snapshots(cwd), linked = snapshots(other);
		const a = await begin(main, "main turn"), b = await begin(linked, "linked turn");
		writeFileSync(join(cwd, "tracked"), "main edit");
		writeFileSync(join(other, "tracked"), "linked edit");
		assert.ok(await main.finishTurn(a, true));
		assert.ok(await linked.finishTurn(b, true));

		assert.equal((await linked.undo({ expectedTurn: b }))?.checkpoint.commit, b);
		assert.equal(readFileSync(join(other, "tracked"), "utf8"), "committed\n");
		assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "main edit");
		assert.equal((await main.undo({ expectedTurn: a }))?.checkpoint.commit, a);
		assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "committed\n");
	});
}

test("a regular directory replacing a file can be restored when its contents still belong to the turn", async t => {
	const { cwd, snapshots } = fixture(t);
	const slot = join(cwd, "slot");
	writeFileSync(slot, "original file");
	const session = snapshots(cwd);
	const commit = await begin(session, "replace a file with a plain directory");
	unlinkSync(slot);
	mkdirSync(join(slot, "sub"), { recursive: true });
	writeFileSync(join(slot, "sub", "created"), "new nested file");
	assert.ok(await session.finishTurn(commit, true));
	assert.equal((await session.undo({ expectedTurn: commit }))?.checkpoint.commit, commit);
	assert.equal(readFileSync(slot, "utf8"), "original file");
});

test("a file replacing an ordinary directory restores its former nested files", async t => {
	const { cwd, snapshots } = fixture(t);
	const slot = join(cwd, "slot");
	mkdirSync(join(slot, "sub"), { recursive: true });
	writeFileSync(join(slot, "sub", "original"), "original nested file");
	const session = snapshots(cwd);
	const commit = await begin(session, "replace a plain directory with a file");
	rmSync(slot, { recursive: true });
	writeFileSync(slot, "replacement file");
	assert.ok(await session.finishTurn(commit, true));
	assert.equal((await session.undo({ expectedTurn: commit }))?.checkpoint.commit, commit);
	assert.equal(readFileSync(join(slot, "sub", "original"), "utf8"), "original nested file");
});

test("undoing an added directory symlink leaves the external Git checkout untouched", async t => {
	const { cwd, root, snapshots } = fixture(t);
	const external = join(root, "external"), link = join(cwd, "checkout-link");
	const head = repository(external);
	writeFileSync(join(external, "uncommitted"), "uncommitted external content");
	const session = snapshots(cwd);
	const commit = await begin(session, "add reference to another checkout");
	try {
		symlinkSync(external, link, "dir");
	} catch (error) {
		if (process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EPERM") {
			t.skip("requires permission to create directory symlinks on Windows");
			return;
		}
		throw error;
	}
	assert.ok(await session.finishTurn(commit, true));
	const mode = lstatSync(external).mode & 0o777;
	try {
		if (process.platform !== "win32") chmodSync(external, 0);
		assert.equal((await session.undo({ expectedTurn: commit }))?.checkpoint.commit, commit);
		assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
	} finally {
		if (process.platform !== "win32") chmodSync(external, mode);
	}
	assert.equal(git(external, "rev-parse", "HEAD"), head);
	assert.equal(readFileSync(join(external, "uncommitted"), "utf8"), "uncommitted external content");
});

for (const layout of ["new repository", "repository replacing a file", "linked worktree deep inside a replaced file"] as const) {
	test(`restoring a turn preserves a ${layout} and every other file in the restore plan`, async t => {
		const { cwd, root, snapshots } = fixture(t);
		const destination = join(cwd, "z-slot"), ordinary = join(cwd, "a-addition");
		if (layout !== "new repository") writeFileSync(destination, "original file");
		const session = snapshots(cwd);
		const commit = await begin(session, "change more than one path");
		writeFileSync(ordinary, "keep the entire turn");
		if (layout !== "new repository") unlinkSync(destination);
		let repo = destination;
		let head: string;
		if (layout === "linked worktree deep inside a replaced file") {
			mkdirSync(destination);
			writeFileSync(join(destination, "turn-file"), "changed by the turn");
			assert.ok(await session.finishTurn(commit, true));
			// This checkout arrived after the turn. Its path is not among that turn's changed files.
			const backing = join(root, "source");
			head = repository(backing);
			repo = join(destination, "vendor", "lib");
			mkdirSync(join(destination, "vendor"));
			git(backing, "worktree", "add", "--detach", "-q", repo, "HEAD");
		} else {
			head = repository(repo);
			assert.ok(await session.finishTurn(commit, true));
		}
		writeFileSync(join(repo, "uncommitted"), "only copy");

		await refusesUndo(session, commit);
		assert.equal(readFileSync(ordinary, "utf8"), "keep the entire turn");
		assert.equal(readFileSync(join(repo, "tracked"), "utf8"), "committed\n");
		assert.equal(readFileSync(join(repo, "uncommitted"), "utf8"), "only copy");
		assert.equal(realpathSync(git(repo, "rev-parse", "--show-toplevel")), repo);
		assert.equal(git(repo, "rev-parse", "HEAD"), head);
		if (layout === "linked worktree deep inside a replaced file") {
			assert.equal(readFileSync(join(destination, "turn-file"), "utf8"), "changed by the turn");
		}
	});
}

test("a range preview is read-only and the restore rolls back two turns while retaining the older turn", async t => {
	const { cwd, snapshots } = fixture(t);
	const session = snapshots(cwd);
	const older = await begin(session, "establish an older checkpoint");
	writeFileSync(join(cwd, "keep"), "older turn");
	assert.ok(await session.finishTurn(older, true));

	const selected = await begin(session, "first selected turn");
	writeFileSync(join(cwd, "tracked"), "first edit");
	assert.ok(await session.finishTurn(selected, true));
	const latest = await begin(session, "last selected turn");
	writeFileSync(join(cwd, "tracked"), "second edit");
	writeFileSync(join(cwd, "new"), "latest turn");
	assert.ok(await session.finishTurn(latest, true));
	writeFileSync(join(cwd, "external-note"), "after all turns");
	const index = readFileSync(session.indexPath);
	const preview = await session.previewRestoreTo(selected);
	assert.deepEqual(preview.files.map((file) => file.path).sort(), ["new", "tracked"]);
	assert.deepEqual(preview.conflicts, []);
	assert.deepEqual(readFileSync(session.indexPath), index);
	assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "second edit");
	assert.equal(readFileSync(join(cwd, "new"), "utf8"), "latest turn");

	const restored = await session.restoreTo(selected);
	assert.deepEqual(
		restored.map(([status, path]) => [status, path]).sort(),
		preview.files.map((file) => [file.status, file.path]).sort(),
	);
	assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "committed\n");
	assert.equal(existsSync(join(cwd, "new")), false);
	assert.equal(readFileSync(join(cwd, "keep"), "utf8"), "older turn");
	assert.equal(readFileSync(join(cwd, "external-note"), "utf8"), "after all turns");
	assert.deepEqual(session.entries().map(entry => entry.commit), [older]);
});

test("a range containing a protected checkout refuses preview and restore before changing any file or checkpoint", async t => {
	const { cwd, snapshots } = fixture(t);
	const session = snapshots(cwd);
	const selected = await begin(session, "change an ordinary path");
	writeFileSync(join(cwd, "a-addition"), "first turn");
	assert.ok(await session.finishTurn(selected, true));
	const next = await begin(session, "a later turn adds a repository");
	const repo = join(cwd, "z-checkout");
	const head = repository(repo);
	assert.ok(await session.finishTurn(next, true));
	writeFileSync(join(repo, "uncommitted"), "outside the outer history");
	const index = readFileSync(session.indexPath);

	for (const op of ["previewRestoreTo", "restoreTo"] as const) {
		await assert.rejects(session[op](selected), SnapshotError);
		assert.deepEqual(readFileSync(session.indexPath), index);
		assert.equal(readFileSync(join(cwd, "a-addition"), "utf8"), "first turn");
		assert.equal(readFileSync(join(repo, "uncommitted"), "utf8"), "outside the outer history");
		assert.equal(readFileSync(join(repo, "tracked"), "utf8"), "committed\n");
		assert.equal(git(repo, "rev-parse", "HEAD"), head);
	}
});

test("a manual edit between two selected turns survives preview and unforced restore, and can be forced and put back", async t => {
	const { cwd, snapshots } = fixture(t);
	const session = snapshots(cwd);
	const first = await begin(session, "edit tracked");
	writeFileSync(join(cwd, "tracked"), "from first turn");
	assert.ok(await session.finishTurn(first, true));
	writeFileSync(join(cwd, "tracked"), "user edit between turns");
	const second = await begin(session, "work on another file");
	writeFileSync(join(cwd, "other"), "from second turn");
	assert.ok(await session.finishTurn(second, true));
	const index = readFileSync(session.indexPath);

	const preview = await session.previewRestoreTo(first);
	assert.deepEqual(preview.conflicts, ["tracked"]);
	assert.deepEqual(
		preview.files.map((f) => [f.path, f.conflict, f.kept]),
		[["other", false, false], ["tracked", true, false]],
	);
	assert.deepEqual(readFileSync(session.indexPath), index);
	assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "user edit between turns");
	assert.equal(readFileSync(join(cwd, "other"), "utf8"), "from second turn");

	await assert.rejects(
		session.restoreTo(first),
		(err: unknown) => err instanceof SnapshotConflict && err.paths.length === 1 && err.paths[0] === "tracked",
	);
	assert.deepEqual(readFileSync(session.indexPath), index);
	assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "user edit between turns");
	assert.equal(readFileSync(join(cwd, "other"), "utf8"), "from second turn");
});

for (const name of ["user-file", "ignored.log"]) {
	test(`a successful preview cannot authorize overwriting a later ${name} below a directory being replaced`, async t => {
		const { cwd, snapshots } = fixture(t);
		const slot = join(cwd, "slot");
		writeFileSync(join(cwd, ".gitignore"), "*.log\n");
		writeFileSync(slot, "original file");
		const session = snapshots(cwd);
		const selected = await begin(session, "replace file with directory");
		unlinkSync(slot);
		mkdirSync(slot);
		writeFileSync(join(slot, "turn-file"), "turn content");
		assert.ok(await session.finishTurn(selected, true));
		const index = readFileSync(session.indexPath);
		const preview = await session.previewRestoreTo(selected);
		assert.ok(preview.files.length);

		writeFileSync(join(slot, name), "created after preview");
		await assert.rejects(session.restoreTo(selected), SnapshotError);
		await assert.rejects(session.restoreTo(selected, { force: true }), SnapshotError);
		assert.deepEqual(readFileSync(session.indexPath), index);
		assert.equal(readFileSync(join(slot, name), "utf8"), "created after preview");
		assert.equal(readFileSync(join(slot, "turn-file"), "utf8"), "turn content");
	});
}
