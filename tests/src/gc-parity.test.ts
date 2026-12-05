import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { runCli } from "@freehandts/cli";
import { createSession, sessionsRootDir, TRASHED_AT, trashSession } from "@freehandts/host";

const OLD_AGE_MS = 45 * 86_400_000;

function makeFixture(t: TestContext): { readonly root: string; readonly homeDir: string; readonly cwd: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fh-gc-parity-")));
	const homeDir = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, homeDir, cwd };
}

function captureStream(): { readonly stream: Writable; text(): string } {
	const chunks: string[] = [];
	const stream = new Writable({
		write(chunk, _enc, cb) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
			cb();
		},
	});
	return {
		stream,
		text: () => chunks.join(""),
	};
}

async function runGc(
	args: readonly string[],
	homeDir: string,
	cwd: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	const out = captureStream();
	const err = captureStream();
	const code = await runCli(["gc", ...args], {
		stdout: out.stream,
		stderr: err.stream,
		homeDir,
		cwd,
	});
	return { code, stdout: out.text(), stderr: err.text() };
}

function setMtime(path: string, ms: number): void {
	const ts = new Date(ms);
	utimesSync(path, ts, ts);
}

test("TRASHED_AT is exported from @freehandts/host and retention starts when a session moves to Trash", async (t) => {
	assert.equal(TRASHED_AT, ".trashed-at");

	const { homeDir, cwd } = makeFixture(t);
	const oldMs = Date.now() - OLD_AGE_MS;

	// 1. A session whose directory mtime is 45 days old, moved to Trash via trashSession, is NOT deleted immediately.
	const created = createSession({ cwd, homeDir, surface: "tui" });
	setMtime(created.dir, oldMs);
	const dest = await trashSession(created.dir, homeDir);
	const marker = join(dest, TRASHED_AT);
	const trace = join(homeDir, "trace", created.id);
	mkdirSync(trace, { recursive: true });
	writeFileSync(join(trace, "calls.jsonl"), "keep-until-expired", "utf8");
	assert.equal(existsSync(marker), true, "trashSession must write .trashed-at before moving");
	assert.ok(statSync(marker).mtimeMs > Date.now() - 60_000, ".trashed-at mtime must be fresh");

	// Even when the trashed directory mtime is 45 days old, gc checks .trashed-at first.
	setMtime(dest, oldMs);
	const firstGc = await runGc([], homeDir, cwd);
	assert.equal(firstGc.code, 0, firstGc.stderr);
	assert.equal(existsSync(dest), true, "freshly trashed session must survive gc");
	assert.equal(existsSync(trace), true, "restorable session trace must survive gc");

	// 2. Once .trashed-at is backdated to 45 days old (even if directory mtime is fresh), gc deletes it.
	setMtime(marker, oldMs);
	setMtime(dest, Date.now());
	const expiredDry = await runGc(["--dry-run"], homeDir, cwd);
	assert.equal(expiredDry.code, 0, expiredDry.stderr);
	assert.ok(expiredDry.stdout.includes(`would remove trace/${created.id} (orphaned)`));
	assert.equal(existsSync(trace), true);
	const secondGc = await runGc([], homeDir, cwd);
	assert.equal(secondGc.code, 0, secondGc.stderr);
	assert.equal(existsSync(dest), false, "session with expired .trashed-at must be removed by gc");
	assert.equal(existsSync(trace), false, "expired session trace must be removed by gc");
	assert.match(secondGc.stdout, new RegExp(`^  removed trash/${basename(dest)} \\(`, "m"));

	// 3. Re-trashing a session with an existing old .trashed-at refreshes its mtime before rename.
	const retrash = createSession({ cwd, homeDir, surface: "tui" });
	const preMarker = join(retrash.dir, TRASHED_AT);
	writeFileSync(preMarker, "", "utf8");
	setMtime(preMarker, oldMs);
	setMtime(retrash.dir, oldMs);
	const retrashedDest = await trashSession(retrash.dir, homeDir);
	assert.ok(statSync(join(retrashedDest, TRASHED_AT)).mtimeMs > Date.now() - 60_000);
	const thirdGc = await runGc([], homeDir, cwd);
	assert.equal(thirdGc.code, 0, thirdGc.stderr);
	assert.equal(existsSync(retrashedDest), true, "re-trashed session must have refreshed .trashed-at");

	// 4. Legacy trash entries without .trashed-at (directories and non-directory files) fall back to entry mtime.
	const trashRoot = join(homeDir, "trash");
	const legacyOldDir = join(trashRoot, "legacy-old-dir");
	const legacyFreshDir = join(trashRoot, "legacy-fresh-dir");
	const legacyOldFile = join(trashRoot, "legacy-old-file.txt");
	const legacyFreshFile = join(trashRoot, "legacy-fresh-file.txt");
	mkdirSync(legacyOldDir, { recursive: true });
	writeFileSync(join(legacyOldDir, "note.txt"), "old-dir-payload", "utf8");
	setMtime(legacyOldDir, oldMs);
	mkdirSync(legacyFreshDir, { recursive: true });
	writeFileSync(join(legacyFreshDir, "note.txt"), "fresh-dir-payload", "utf8");
	writeFileSync(legacyOldFile, "x".repeat(321), "utf8");
	setMtime(legacyOldFile, oldMs);
	writeFileSync(legacyFreshFile, "keep-me", "utf8");

	const legacyGc = await runGc([], homeDir, cwd);
	assert.equal(legacyGc.code, 0, legacyGc.stderr);
	assert.equal(existsSync(legacyOldDir), false, "expired legacy trash dir must be deleted");
	assert.equal(existsSync(legacyFreshDir), true, "fresh legacy trash dir must be preserved");
	assert.equal(existsSync(legacyOldFile), false, "expired non-dir trash file must be deleted");
	assert.equal(existsSync(legacyFreshFile), true, "fresh non-dir trash file must be preserved");
	assert.match(legacyGc.stdout, /  removed trash\/legacy-old-dir \(15 B\)/);
	assert.match(legacyGc.stdout, /  removed trash\/legacy-old-file\.txt \(321 B\)/);
});

test("gc enforces full 5-category upstream parity in exact order for both --dry-run and real mode", async (t) => {
	const { root, homeDir, cwd } = makeFixture(t);
	const oldMs = Date.now() - OLD_AGE_MS;

	// Category 1: trash/<name>
	const expiredTrash = createSession({ cwd, homeDir, surface: "tui" });
	const expiredTrashDest = await trashSession(expiredTrash.dir, homeDir);
	setMtime(join(expiredTrashDest, TRASHED_AT), oldMs);
	setMtime(expiredTrashDest, Date.now());
	const expiredTrashName = basename(expiredTrashDest);

	const keptTrash = createSession({ cwd, homeDir, surface: "tui" });
	const keptTrashDest = await trashSession(keptTrash.dir, homeDir);
	setMtime(keptTrashDest, oldMs);

	const collision = createSession({ cwd, homeDir, surface: "tui" });
	const collisionPlaceholder = join(homeDir, "trash", collision.id);
	mkdirSync(collisionPlaceholder);
	const collisionDest = await trashSession(collision.dir, homeDir);
	assert.notEqual(basename(collisionDest), collision.id);
	rmSync(collisionPlaceholder, { recursive: true });

	// Sessions for Categories 2 & 3
	const sRoot = sessionsRootDir(homeDir);
	const activeSession = createSession({ cwd, homeDir, surface: "tui" });
	mkdirSync(join(activeSession.dir, "log", "outputs"), { recursive: true });
	writeFileSync(join(activeSession.dir, "log", "outputs", "keep.txt"), "a".repeat(200), "utf8");
	mkdirSync(join(activeSession.dir, ".state"), { recursive: true });
	writeFileSync(join(activeSession.dir, ".state", "meta.json"), "{}\n", "utf8");
	// Active session dir mtime is old, but .state/meta.json is fresh -> outputs must be preserved.
	setMtime(activeSession.dir, oldMs);

	const oldMetaSessionDir = join(sRoot, "20260101-000001-oldmeta");
	mkdirSync(join(oldMetaSessionDir, "log", "outputs"), { recursive: true });
	mkdirSync(join(oldMetaSessionDir, ".state"), { recursive: true });
	writeFileSync(join(oldMetaSessionDir, "session.json"), "{}\n", "utf8");
	writeFileSync(join(oldMetaSessionDir, ".state", "meta.json"), "{}\n", "utf8");
	writeFileSync(join(oldMetaSessionDir, "log", "outputs", "001.txt"), "o".repeat(400), "utf8");
	setMtime(join(oldMetaSessionDir, ".state", "meta.json"), oldMs);
	setMtime(oldMetaSessionDir, Date.now());

	const oldDirSessionDir = join(sRoot, "20260101-000002-olddir");
	mkdirSync(join(oldDirSessionDir, "log", "outputs"), { recursive: true });
	writeFileSync(join(oldDirSessionDir, "log", "outputs", "002.txt"), "d".repeat(300), "utf8");
	setMtime(oldDirSessionDir, oldMs);

	const oldEmptyOutputsDir = join(sRoot, "20260101-000003-empty");
	mkdirSync(join(oldEmptyOutputsDir, "log", "outputs"), { recursive: true });
	setMtime(oldEmptyOutputsDir, oldMs);

	// Category 2: trace/<name> (orphaned)
	const orphanTrace = join(homeDir, "trace", "orphan-session-id");
	mkdirSync(orphanTrace, { recursive: true });
	writeFileSync(join(orphanTrace, "calls.jsonl"), "t".repeat(150), "utf8");

	const activeTrace = join(homeDir, "trace", activeSession.id);
	mkdirSync(activeTrace, { recursive: true });
	writeFileSync(join(activeTrace, "calls.jsonl"), "keep-trace", "utf8");

	const keptTrace = join(homeDir, "trace", keptTrash.id);
	const collisionTrace = join(homeDir, "trace", collision.id);
	for (const trace of [keptTrace, collisionTrace]) {
		mkdirSync(trace, { recursive: true });
		writeFileSync(join(trace, "calls.jsonl"), "keep-trash-trace", "utf8");
	}

	// Category 4: snapshots/<name> (missing workdir) + active snapshot preserved
	const staleSnap = join(homeDir, "snapshots", "a-stale-snap");
	mkdirSync(staleSnap, { recursive: true });
	writeFileSync(join(staleSnap, "workdir"), `${join(root, "does-not-exist-workdir")}\n`, "utf8");
	writeFileSync(join(staleSnap, "payload.bin"), "s".repeat(250), "utf8");

	setMtime(staleSnap, oldMs);
	const freshSnap = join(homeDir, "snapshots", "c-fresh-snap");
	mkdirSync(freshSnap, { recursive: true });
	writeFileSync(join(freshSnap, "workdir"), `${join(root, "unmounted-workdir")}\n`, "utf8");

	const activeSnap = join(homeDir, "snapshots", "b-active-snap");
	mkdirSync(activeSnap, { recursive: true });
	execFileSync("git", ["init", "--bare", "-q", activeSnap]);
	writeFileSync(join(activeSnap, "workdir"), `${cwd}\n`, "utf8");

	// Category 5: rotated web.log.* (active web.log preserved)
	const activeLog = join(homeDir, "web.log");
	const rotLog1 = join(homeDir, "web.log.1");
	const rotLog2 = join(homeDir, "web.log.2");
	writeFileSync(activeLog, "active-log-bytes", "utf8");
	writeFileSync(rotLog1, "1".repeat(512), "utf8");
	writeFileSync(rotLog2, "2".repeat(2048), "utf8");

	// Dry-run: nothing deleted, reports exact upstream order and accurate file sizes.
	const dry = await runGc(["--dry-run"], homeDir, cwd);
	assert.equal(dry.code, 0, dry.stderr);
	const dryLines = dry.stdout.trimEnd().split("\n");
	assert.equal(dryLines.length, 8, `expected 7 action lines + summary, got:\n${dry.stdout}`);
	assert.match(dryLines[0]!, new RegExp(`^  would remove trash/${expiredTrashName} \\(`));
	assert.equal(dryLines[1], "  would remove trace/orphan-session-id (orphaned) (150 B)");
	assert.equal(dryLines[2], "  would remove sessions/20260101-000001-oldmeta/log/outputs (400 B)");
	assert.equal(dryLines[3], "  would remove sessions/20260101-000002-olddir/log/outputs (300 B)");
	assert.match(dryLines[4]!, /^  would remove snapshots\/a-stale-snap \(missing workdir\) \(/);
	assert.equal(dryLines[5], "  would remove web.log.1 (512 B)");
	assert.equal(dryLines[6], "  would remove web.log.2 (2.0 KB)");
	assert.match(dryLines[7]!, /^Would free /);

	// Everything still exists after --dry-run.
	for (const p of [
		expiredTrashDest,
		orphanTrace,
		join(oldMetaSessionDir, "log", "outputs"),
		join(oldDirSessionDir, "log", "outputs"),
		staleSnap,
		rotLog1,
		rotLog2,
	]) {
		assert.equal(existsSync(p), true, `dry-run must not delete ${p}`);
	}

	// Real mode: removes all 5 categories, preserves active/fresh counterparts.
	const real = await runGc([], homeDir, cwd);
	assert.equal(real.code, 0, real.stderr);
	const realLines = real.stdout.trimEnd().split("\n");
	assert.equal(realLines.length, 8, `expected 7 action lines + summary, got:\n${real.stdout}`);
	assert.match(realLines[0]!, new RegExp(`^  removed trash/${expiredTrashName} \\(`));
	assert.equal(realLines[1], "  removed trace/orphan-session-id (orphaned) (150 B)");
	assert.equal(realLines[2], "  removed sessions/20260101-000001-oldmeta/log/outputs (400 B)");
	assert.equal(realLines[3], "  removed sessions/20260101-000002-olddir/log/outputs (300 B)");
	assert.match(realLines[4]!, /^  removed snapshots\/a-stale-snap \(missing workdir\) \(/);
	assert.equal(realLines[5], "  removed web.log.1 (512 B)");
	assert.equal(realLines[6], "  removed web.log.2 (2.0 KB)");
	assert.equal(realLines[7], dryLines[7]!.replace(/^Would free /, "Freed "));

	// Targets removed.
	for (const p of [
		expiredTrashDest,
		orphanTrace,
		join(oldMetaSessionDir, "log", "outputs"),
		join(oldDirSessionDir, "log", "outputs"),
		staleSnap,
		rotLog1,
		rotLog2,
	]) {
		assert.equal(existsSync(p), false, `gc must remove ${p}`);
	}

	// Active/fresh entries and parent session directories preserved.
	for (const p of [
		keptTrashDest,
		collisionDest,
		keptTrace,
		collisionTrace,
		freshSnap,
		activeTrace,
		join(activeSession.dir, "log", "outputs", "keep.txt"),
		join(oldMetaSessionDir, "session.json"),
		join(oldMetaSessionDir, ".state", "meta.json"),
		join(oldEmptyOutputsDir, "log", "outputs"),
		activeSnap,
		activeLog,
	]) {
		assert.equal(existsSync(p), true, `gc must preserve ${p}`);
	}

	// Immediate follow-up run reports nothing to clean.
	const clean = await runGc([], homeDir, cwd);
	assert.equal(clean.code, 0, clean.stderr);
	assert.equal(clean.stdout, "Nothing to clean (threshold: 30 days).\n");
});

test(
	"gc runs git gc --auto --quiet on active snapshot repos only in real mode and ignores git errors",
	{ skip: process.platform === "win32" },
	async (t) => {
		const { root, homeDir, cwd } = makeFixture(t);
		const activeSnap = join(homeDir, "snapshots", "active-repo");
		mkdirSync(activeSnap, { recursive: true });
		writeFileSync(join(activeSnap, "HEAD"), "ref: refs/heads/main\n", "utf8");
		writeFileSync(join(activeSnap, "workdir"), `${cwd}\n`, "utf8");

		const staleSnap = join(homeDir, "snapshots", "stale-repo");
		mkdirSync(staleSnap, { recursive: true });
		writeFileSync(join(staleSnap, "HEAD"), "ref: refs/heads/main\n", "utf8");
		writeFileSync(join(staleSnap, "workdir"), `${join(root, "gone")}\n`, "utf8");

		setMtime(staleSnap, Date.now() - OLD_AGE_MS);

		const fakeBin = join(root, "bin");
		mkdirSync(fakeBin, { recursive: true });
		const logFile = join(root, "git-calls.log");
		const fakeGit = join(fakeBin, "git");
		writeFileSync(
			fakeGit,
			`#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexit 0\n`,
			"utf8",
		);
		chmodSync(fakeGit, 0o755);

		const origPath = process.env["PATH"];
		t.after(() => {
			if (origPath === undefined) delete process.env["PATH"];
			else process.env["PATH"] = origPath;
		});
		process.env["PATH"] = fakeBin;

		// Dry-run must not invoke git gc.
		const dry = await runGc(["--dry-run"], homeDir, cwd);
		assert.equal(dry.code, 0, dry.stderr);
		assert.equal(existsSync(logFile), false, "dry-run must not invoke git gc");

		// Real mode invokes git --git-dir=<activeSnap> gc --auto --quiet, and skips deleted stale repo.
		const real = await runGc([], homeDir, cwd);
		assert.equal(real.code, 0, real.stderr);
		assert.equal(existsSync(staleSnap), false);
		assert.equal(existsSync(activeSnap), true);
		assert.equal(readFileSync(logFile, "utf8").trim(), `--git-dir=${activeSnap} gc --auto --quiet`);

		// Failing git must not fail gc.
		writeFileSync(fakeGit, "#!/bin/sh\nexit 42\n", "utf8");
		chmodSync(fakeGit, 0o755);
		const failingGit = await runGc([], homeDir, cwd);
		assert.equal(failingGit.code, 0, failingGit.stderr);

		// Missing git on PATH must not fail gc.
		process.env["PATH"] = join(root, "empty-bin");
		const missingGit = await runGc([], homeDir, cwd);
		assert.equal(missingGit.code, 0, missingGit.stderr);
	},
);
