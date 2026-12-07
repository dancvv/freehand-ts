import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	createSession,
	SnapshotConflict,
	SnapshotError,
	Snapshots,
	SnapshotStalePreviewError,
} from "@freehandts/host";

const LINES = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join("");

function git(cwd: string, ...args: string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return execFileSync(
		"git",
		[
			"-c", "user.name=Fixture",
			"-c", "user.email=fixture@localhost",
			"-c", "core.hooksPath=/dev/null",
			"-c", "commit.gpgsign=false",
			...args,
		],
		{
			cwd,
			env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	).trim();
}

function makeTurnsFixture(
	t: TestContext,
	initialFiles: Record<string, string | Buffer>,
	options?: { readonly initGitRepo?: boolean },
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-line-undo-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const work = join(root, "work");
	const homeDir = join(root, "home");
	mkdirSync(work, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	for (const [rel, content] of Object.entries(initialFiles)) {
		const full = join(work, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	if (options?.initGitRepo) {
		git(work, "init", "-q");
		git(work, "add", "-A");
		git(work, "commit", "-qm", "initial");
	}
	const { dir: sessionDir } = createSession({ cwd: work, sandbox: "host", homeDir });
	const snaps = new Snapshots({ sessionDir, workdir: work, homeDir });

	async function turn(label: string, edits: Record<string, string | Buffer | null>): Promise<string> {
		const commit = await snaps.checkpoint(label);
		assert.ok(commit, snaps.disabledReason ?? "expected checkpoint");
		for (const [rel, content] of Object.entries(edits)) {
			const full = join(work, rel);
			if (content === null) {
				rmSync(full, { recursive: true, force: true });
			} else {
				mkdirSync(join(full, ".."), { recursive: true });
				writeFileSync(full, content);
			}
		}
		assert.ok(await snaps.finishTurn(commit, true));
		return commit;
	}

	return {
		root,
		work,
		homeDir,
		sessionDir,
		snaps,
		reopen: () => new Snapshots({ sessionDir, workdir: work, homeDir }),
		turn,
	};
}

test("rewind takes back only the turns' lines and preserves disjoint user edits made between and after turns", async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(t, { "a.txt": LINES, "b.txt": "b0\n" });
	const c1 = await turn("turn 1", { "a.txt": LINES.replace("line 1\n", "agent 1\n") });
	writeFileSync(join(work, "a.txt"), readFileSync(join(work, "a.txt"), "utf8").replace("line 8\n", "mine 8\n"));
	await turn("turn 2", { "b.txt": "b1\n" });
	writeFileSync(join(work, "a.txt"), readFileSync(join(work, "a.txt"), "utf8").replace("line 5\n", "mine 5\n"));

	const commitsBeforePreview = Number(
		execFileSync("git", [`--git-dir=${snaps.gitDir}`, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim(),
	);
	const preview = await snaps.previewRestoreTo(c1);
	const commitsAfterPreview = Number(
		execFileSync("git", [`--git-dir=${snaps.gitDir}`, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim(),
	);
	assert.equal(commitsAfterPreview, commitsBeforePreview, "preview must remain read-only without extra commits");

	const byPath = new Map(preview.files.map((f) => [f.path, f]));
	assert.deepEqual(preview.conflicts, []);
	assert.equal(byPath.get("a.txt")?.kept, true);
	assert.equal(byPath.get("a.txt")?.conflict, false);
	assert.equal(byPath.get("a.txt")?.added, 1);
	assert.equal(byPath.get("a.txt")?.deleted, 1);
	assert.equal(byPath.get("b.txt")?.kept, false);
	assert.equal(byPath.get("b.txt")?.conflict, false);

	await snaps.restoreTo(c1, { requireEnd: true });
	assert.equal(
		readFileSync(join(work, "a.txt"), "utf8"),
		LINES.replace("line 8", "mine 8").replace("line 5", "mine 5"),
	);
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b0\n");
	assert.deepEqual(snaps.entries(), []);
	assert.equal(snaps.overwritten, null);
});

test("multi-turn edits on distinct lines in the same file plus user edits between and after turns merge cleanly", async (t) => {
	const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join("");
	const { work, snaps, turn } = makeTurnsFixture(t, { "code.txt": tenLines });
	const c1 = await turn("turn 1", { "code.txt": tenLines.replace("line 1\n", "agent1\n") });
	writeFileSync(join(work, "code.txt"), readFileSync(join(work, "code.txt"), "utf8").replace("line 10\n", "human10\n"));
	await turn("turn 2", { "code.txt": readFileSync(join(work, "code.txt"), "utf8").replace("line 4\n", "agent4\n") });
	writeFileSync(join(work, "code.txt"), readFileSync(join(work, "code.txt"), "utf8").replace("line 7\n", "human7\n"));

	const preview = await snaps.previewRestoreTo(c1);
	assert.deepEqual(preview.conflicts, []);
	assert.equal(preview.files[0]?.kept, true);

	await snaps.restoreTo(c1, { requireEnd: true });
	assert.equal(
		readFileSync(join(work, "code.txt"), "utf8"),
		tenLines.replace("line 7\n", "human7\n").replace("line 10\n", "human10\n"),
	);
});

test("plain undo preserves a later disjoint user edit in the same file and retains file permissions", async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(t, { "run.sh": LINES });
	if (process.platform !== "win32") chmodSync(join(work, "run.sh"), 0o755);
	await turn("turn 1", { "run.sh": LINES.replace("line 2\n", "agent 2\n") });
	writeFileSync(join(work, "run.sh"), readFileSync(join(work, "run.sh"), "utf8").replace("line 7\n", "mine 7\n"));

	const undone = await snaps.undo({ requireEnd: true });
	assert.ok(undone);
	assert.deepEqual(undone.overwritten, []);
	assert.equal(readFileSync(join(work, "run.sh"), "utf8"), LINES.replace("line 7", "mine 7"));
	if (process.platform !== "win32") {
		assert.equal(lstatSync(join(work, "run.sh")).mode & 0o777, 0o755);
	}
});

test("overlapping edits stop rewind until explicitly forced on current preview, persist backup across reopen, and support putBack", async (t) => {
	const { work, snaps, reopen, turn } = makeTurnsFixture(t, {
		"a.txt": "a0\n",
		"b.txt": "b0\n",
		"notes.txt": "n0\n",
	});
	const c1 = await turn("turn 1", { "a.txt": "a1-agent\n" });
	writeFileSync(join(work, "a.txt"), "a1-human\n");
	writeFileSync(join(work, "notes.txt"), "n1-human\n");
	await turn("turn 2", { "b.txt": "b1-agent\n" });

	const preview = await snaps.previewRestoreTo(c1);
	assert.deepEqual(preview.conflicts, ["a.txt"]);
	assert.deepEqual(
		preview.files.map((f) => [f.path, f.conflict]),
		[["a.txt", true], ["b.txt", false]],
	);

	await assert.rejects(
		snaps.restoreTo(c1, { requireEnd: true }),
		(err: unknown) => err instanceof SnapshotConflict && err.paths.length === 1 && err.paths[0] === "a.txt",
	);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-human\n");
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b1-agent\n");
	assert.equal(snaps.entries().length, 2);

	await snaps.restoreTo(c1, { requireEnd: true, force: true, expectedPreviewToken: preview.token });
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a0\n");
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b0\n");
	assert.equal(readFileSync(join(work, "notes.txt"), "utf8"), "n1-human\n");
	assert.deepEqual(snaps.overwritten?.paths, ["a.txt"]);

	// Reopening a fresh Snapshots instance must preserve the overwritten backup for Desktop/Web IPC calls.
	const fresh = reopen();
	assert.deepEqual(fresh.overwritten?.paths, ["a.txt"]);
	const putBackDone = await fresh.putBack();
	assert.deepEqual(putBackDone.map(([, p]) => p), ["a.txt"]);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-human\n");
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b0\n");
	assert.equal(fresh.overwritten, null);

	// Repeated putBack must fail cleanly without altering files.
	await assert.rejects(fresh.putBack(), /no overwritten changes/i);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-human\n");
});

test("post-preview edits invalidate a forced restore token and prevent silently overwriting unreviewed work", async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(t, { "a.txt": "a0\n", "b.txt": "b0\n" });
	const c1 = await turn("turn 1", { "a.txt": "a1-agent\n", "b.txt": "b1-agent\n" });
	writeFileSync(join(work, "a.txt"), "a1-human\n");

	const preview = await snaps.previewRestoreTo(c1);
	assert.deepEqual(preview.conflicts, ["a.txt"]);

	// User edits b.txt AFTER preview; old preview token must NOT authorize force-overwriting b.txt!
	writeFileSync(join(work, "b.txt"), "b1-human-after-preview\n");
	await assert.rejects(
		snaps.restoreTo(c1, { requireEnd: true, force: true, expectedPreviewToken: preview.token }),
		(err: unknown) => err instanceof SnapshotStalePreviewError && err.paths.includes("b.txt"),
	);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-human\n");
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b1-human-after-preview\n");
	assert.equal(snaps.entries().length, 1);

	// User also edits a.txt further after refreshing preview.
	const preview2 = await snaps.previewRestoreTo(c1);
	assert.deepEqual(preview2.conflicts, ["a.txt", "b.txt"]);
	writeFileSync(join(work, "a.txt"), "a1-human-v2\n");
	await assert.rejects(
		snaps.restoreTo(c1, { requireEnd: true, force: true, expectedPreviewToken: preview2.token }),
		SnapshotStalePreviewError,
	);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-human-v2\n");

	// Fresh preview matches live state and allows forced overwrite + full putBack of BOTH files!
	const preview3 = await snaps.previewRestoreTo(c1);
	await snaps.restoreTo(c1, { requireEnd: true, force: true, expectedPreviewToken: preview3.token });
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a0\n");
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b0\n");
	await snaps.putBack();
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-human-v2\n");
	assert.equal(readFileSync(join(work, "b.txt"), "utf8"), "b1-human-after-preview\n");
});

test("non-mergeable files (binary, agent-created+edited, deleted, renamed, symlink) conflict cleanly and put back accurately", async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(t, {
		"pic.bin": Buffer.from([0, 1, 2, 3]),
		"deleted.txt": "orig-del\n",
		"old-name.txt": "rename-base\n",
		"keep.txt": "k\n",
	});
	const c1 = await snaps.checkpoint("turn 1");
	assert.ok(c1);
	writeFileSync(join(work, "pic.bin"), Buffer.from([0, 4, 5, 6]));
	writeFileSync(join(work, "new.txt"), "agent\n");
	writeFileSync(join(work, "deleted.txt"), "agent-del-edit\n");
	renameSync(join(work, "old-name.txt"), join(work, "new-name.txt"));
	symlinkSync("keep.txt", join(work, "link.txt"));
	assert.ok(await snaps.finishTurn(c1, true));

	// Conflicting user changes across all non-mergeable types:
	writeFileSync(join(work, "pic.bin"), Buffer.from([0, 9, 9, 9]));
	writeFileSync(join(work, "new.txt"), "agent\nmine\n");
	unlinkSync(join(work, "deleted.txt"));
	writeFileSync(join(work, "new-name.txt"), "rename-base\nhuman-edit\n");
	unlinkSync(join(work, "link.txt"));
	symlinkSync("new.txt", join(work, "link.txt"));

	await assert.rejects(
		snaps.restoreTo(c1, { requireEnd: true }),
		(err: unknown) => {
			assert.ok(err instanceof SnapshotConflict);
			assert.deepEqual(err.paths, ["deleted.txt", "link.txt", "new-name.txt", "new.txt", "pic.bin"]);
			return true;
		},
	);
	assert.equal(existsSync(join(work, "old-name.txt")), false, "clean file must not change when another path conflicts");

	const preview = await snaps.previewRestoreTo(c1);
	await snaps.restoreTo(c1, { requireEnd: true, force: true, expectedPreviewToken: preview.token });
	assert.deepEqual(readFileSync(join(work, "pic.bin")), Buffer.from([0, 1, 2, 3]));
	assert.equal(existsSync(join(work, "new.txt")), false);
	assert.equal(readFileSync(join(work, "deleted.txt"), "utf8"), "orig-del\n");
	assert.equal(readFileSync(join(work, "old-name.txt"), "utf8"), "rename-base\n");
	assert.equal(existsSync(join(work, "new-name.txt")), false);
	assert.equal(lstatSync(join(work, "link.txt"), { throwIfNoEntry: false }), undefined);

	// Put back restores binary bytes, created+edited file, user's deletion, renamed+edited file, and symlink target!
	await snaps.putBack();
	assert.deepEqual(readFileSync(join(work, "pic.bin")), Buffer.from([0, 9, 9, 9]));
	assert.equal(readFileSync(join(work, "new.txt"), "utf8"), "agent\nmine\n");
	assert.equal(existsSync(join(work, "deleted.txt")), false);
	assert.equal(readFileSync(join(work, "new-name.txt"), "utf8"), "rename-base\nhuman-edit\n");
	assert.equal(readlinkSync(join(work, "link.txt")), "new.txt");
});

test("a file the person already put back manually is left alone", async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(t, { "a.txt": "a0\n" });
	const c1 = await turn("turn 1", { "a.txt": "a1\n" });
	writeFileSync(join(work, "a.txt"), "a0\n");

	const preview = await snaps.previewRestoreTo(c1);
	assert.deepEqual(preview.files, []);
	assert.deepEqual(preview.conflicts, []);
	assert.deepEqual(await snaps.restoreTo(c1, { requireEnd: true }), []);
});

test("legacy checkpoints without an end boundary are refused when requireEnd=true and restored whole when requireEnd=false", async (t) => {
	const { work, snaps } = makeTurnsFixture(t, { "a.txt": "a0\n" });
	const c1 = await snaps.checkpoint("legacy turn");
	assert.ok(c1);
	writeFileSync(join(work, "a.txt"), "a1-legacy\n");

	await assert.rejects(snaps.previewRestoreTo(c1), SnapshotError);
	await assert.rejects(snaps.restoreTo(c1, { requireEnd: true }), SnapshotError);
	await assert.rejects(snaps.undo({ requireEnd: true }), SnapshotError);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a1-legacy\n");

	const legacyPreview = await snaps.previewUndo({ requireEnd: false });
	assert.ok(legacyPreview);
	assert.deepEqual(legacyPreview.files.map((f) => f.path), ["a.txt"]);
	assert.deepEqual(legacyPreview.conflicts, []);

	const undone = await snaps.undo({ requireEnd: false });
	assert.ok(undone);
	assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "a0\n");
	assert.deepEqual(snaps.entries(), []);
});

test("line-aware undo and forced putBack leave the user's project Git index and HEAD untouched", async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(
		t,
		{ "app.txt": LINES, "staged.txt": "staged-v0\n" },
		{ initGitRepo: true },
	);
	// Stage a user change in the project's own Git index.
	writeFileSync(join(work, "staged.txt"), "staged-v1\n");
	git(work, "add", "staged.txt");
	const headBefore = git(work, "rev-parse", "HEAD");
	const indexBefore = readFileSync(join(work, ".git", "index"));

	const c1 = await turn("turn 1", { "app.txt": LINES.replace("line 1\n", "agent 1\n") });
	writeFileSync(join(work, "app.txt"), readFileSync(join(work, "app.txt"), "utf8").replace("line 8\n", "mine 8\n"));

	await snaps.previewRestoreTo(c1);
	await snaps.restoreTo(c1, { requireEnd: true });
	assert.equal(git(work, "rev-parse", "HEAD"), headBefore);
	assert.deepEqual(readFileSync(join(work, ".git", "index")), indexBefore);
	assert.equal(git(work, "diff", "--cached", "--name-only"), "staged.txt");
	assert.equal(readFileSync(join(work, "app.txt"), "utf8"), LINES.replace("line 8\n", "mine 8\n"));
});

test("partial failure during restore rolls back earlier touched files and keeps checkpoints intact", {
	skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (t) => {
	const { work, snaps, turn } = makeTurnsFixture(t, {
		"a-first.txt": LINES,
		"locked/z-second.txt": LINES,
	});
	const c1 = await turn("turn 1", {
		"a-first.txt": LINES.replace("line 1\n", "agent 1\n"),
		"locked/z-second.txt": LINES.replace("line 1\n", "agent locked 1\n"),
	});
	// Disjoint user edit in both files.
	writeFileSync(join(work, "a-first.txt"), readFileSync(join(work, "a-first.txt"), "utf8").replace("line 8\n", "human 8\n"));
	writeFileSync(join(work, "locked/z-second.txt"), readFileSync(join(work, "locked/z-second.txt"), "utf8").replace("line 8\n", "human locked 8\n"));

	const firstBefore = readFileSync(join(work, "a-first.txt"), "utf8");
	const secondBefore = readFileSync(join(work, "locked/z-second.txt"), "utf8");

	// Make locked/ read-only so writing merged temp file into locked/ fails AFTER a-first.txt was updated!
	chmodSync(join(work, "locked"), 0o555);
	try {
		await assert.rejects(snaps.restoreTo(c1, { requireEnd: true }), SnapshotError);
	} finally {
		chmodSync(join(work, "locked"), 0o755);
	}
	// Earlier touched file a-first.txt must have been rolled back to its exact pre-restore state!
	assert.equal(readFileSync(join(work, "a-first.txt"), "utf8"), firstBefore);
	assert.equal(readFileSync(join(work, "locked/z-second.txt"), "utf8"), secondBefore);
	assert.equal(snaps.entries().length, 1, "checkpoint must be preserved on failed restore");
	assert.equal(snaps.overwritten, null, "clean rollback leaves no dangling backup");
});
