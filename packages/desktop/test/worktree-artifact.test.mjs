import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { findRelatedWorktreeRoot, inRelatedWorktree } from "@freehandts/host";
import {
	readArtifactExportBytes,
	readArtifactImage,
	readArtifactPreview,
	resolveArtifactFile,
} from "../dist/project-artifact.js";
import { readProjectPreview } from "../dist/project-file-preview.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVu8AAAAASUVORK5CYII=",
	"base64",
);

const SAMPLE_PDF = Buffer.from(
	"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
	"ascii",
);

function git(cwd, ...args) {
	return execFileSync("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
		env: {
			...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
		encoding: "utf8",
	});
}

async function initRepo(dir, initialFile = "a.txt", content = "initial\n") {
	await mkdir(dir, { recursive: true });
	git(dir, "init", "-q");
	await writeFile(join(dir, initialFile), content);
	git(dir, "add", initialFile);
	git(dir, "commit", "-q", "-m", "init");
}

async function addWorktree(mainRepo, targetDir, branch) {
	git(mainRepo, "worktree", "add", "-q", "-b", branch, targetDir);
	const docsDir = join(targetDir, "docs");
	await mkdir(docsDir, { recursive: true });
	const notes = join(docsDir, "release notes 中文.md");
	await writeFile(notes, "# Release notes\n\nPrepared in an isolated worktree.\n", "utf8");
	return notes;
}

test("resolveArtifactFile allows registered sibling Git worktree files (incl. spaces/quotes/non-ASCII) and preserves all protections", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "freehand-wt-artifact-"));
	t.after(() => rm(base, { recursive: true, force: true }));

	const allowedTemp = join(base, "allowed-temp");
	const homeDir = join(base, "home");
	const curSession = join(homeDir, "sessions", "sess-cur");
	const otherSession = join(homeDir, "sessions", "sess-other");
	const mainRepo = join(base, "main-repo");
	const otherRepo = join(base, "other-repo");
	const otherRepoWt = join(base, "other-repo-wt");

	await Promise.all([
		mkdir(allowedTemp, { recursive: true }),
		mkdir(join(curSession, "log", "outputs"), { recursive: true }),
		mkdir(join(otherSession, "log", "outputs"), { recursive: true }),
	]);
	await writeFile(join(homeDir, "auth.json"), JSON.stringify({ token: "SYNTH_PRIVATE" }));
	await writeFile(join(otherSession, "log", "outputs", "t001_c0.txt"), "OTHER_SESSION_SECRET");

	await initRepo(mainRepo, "a.txt", "main repo content\n");
	await initRepo(otherRepo, "private.md", "Other repo private content\n");
	git(otherRepo, "worktree", "add", "-q", "-b", "other-wt", otherRepoWt);

	const releaseWt = join(base, 'release "quoted" 中文');
	const notes = await addWorktree(mainRepo, releaseWt, "release-demo");
	const chart = join(releaseWt, "docs", "chart 中文.png");
	const reportPdf = join(releaseWt, "docs", "report.pdf");
	const demoHtml = join(releaseWt, "docs", "demo.html");
	await Promise.all([
		writeFile(chart, TINY_PNG),
		writeFile(reportPdf, SAMPLE_PDF),
		writeFile(demoHtml, "<h1>Worktree HTML</h1>"),
	]);

	const reviewWt = join(base, "review worktree");
	await addWorktree(mainRepo, reviewWt, "review-demo");
	const reviewSub = join(reviewWt, "docs");

	// Prefix-collision directory next to releaseWt
	const prefixOther = join(base, 'release "quoted" 中文-other');
	await mkdir(prefixOther, { recursive: true });
	const prefixSecret = join(prefixOther, "private.md");
	await writeFile(prefixSecret, "Prefix collision secret\n");

	// Nested unrelated git repo inside the sibling worktree
	const nestedUnrelated = join(releaseWt, "nested-unrelated");
	await initRepo(nestedUnrelated, "secret.txt", "Nested unrelated repo secret\n");

	// Hardlink inside sibling worktree pointing to unrelated repo
	const hardlinkInWt = join(releaseWt, "docs", "hardlink.txt");
	await link(join(otherRepo, "private.md"), hardlinkInWt);

	// Symlinks for escape checks
	const escapeFromWt = join(releaseWt, "docs", "escape.md");
	const escapeToHome = join(releaseWt, "docs", "escape-home.json");
	const escapeToOtherSession = join(releaseWt, "docs", "escape-session.txt");
	const mainToWtSymlink = join(mainRepo, "link-to-wt.md");
	if (process.platform !== "win32") {
		await symlink(join(otherRepo, "private.md"), escapeFromWt);
		await symlink(join(homeDir, "auth.json"), escapeToHome);
		await symlink(join(otherSession, "log", "outputs", "t001_c0.txt"), escapeToOtherSession);
		await symlink(notes, mainToWtSymlink);
	}

	// Roots with isolated tempDirs (so temp fallback never masks denials) AND sibling worktree listed in otherProjectDirs
	const roots = {
		cwd: mainRepo,
		sessionDir: curSession,
		homeDir,
		otherProjectDirs: [mainRepo, releaseWt, reviewWt, otherRepo, otherRepoWt],
		otherSessionDirs: [otherSession],
		tempDirs: [allowedTemp],
	};

	// 1. Ordinary accessible files in sibling worktree (absolute path & file:// URL)
	for (const ref of [notes, pathToFileURL(notes).href]) {
		const md = await readArtifactPreview(ref, roots);
		assert.equal(md.kind, "markdown");
		assert.equal(md.rootKind, "project");
		assert.equal(md.text, "# Release notes\n\nPrepared in an isolated worktree.\n");
		assert.equal(md.name, "release notes 中文.md");
	}
	const img = await readArtifactImage(chart, roots);
	assert.equal(img.kind, "image");
	assert.equal(img.rootKind, "project");
	assert.equal(img.mime, "image/png");

	const pdf = await readArtifactPreview(reportPdf, roots);
	assert.equal(pdf.kind, "pdf");
	assert.equal(pdf.rootKind, "project");

	const html = await readArtifactPreview(demoHtml, roots);
	assert.equal(html.kind, "text");
	assert.equal(html.sourceOnly, true);
	assert.equal(html.rootKind, "project");

	const exported = await readArtifactExportBytes(notes, roots);
	assert.equal(exported.bytes.toString("utf8"), "# Release notes\n\nPrepared in an isolated worktree.\n");

	// Even when base IS in tempDirs and releaseWt is in otherProjectDirs, sibling worktree is allowed while otherRepo stays blocked!
	const tempBaseRoots = { ...roots, tempDirs: [base] };
	const viaTempBase = await readArtifactPreview(notes, tempBaseRoots);
	assert.equal(viaTempBase.kind, "markdown");
	assert.equal(viaTempBase.rootKind, "project");
	await assert.rejects(readArtifactPreview(join(otherRepo, "private.md"), tempBaseRoots), /outside the session/);
	await assert.rejects(readArtifactPreview(join(otherRepoWt, "private.md"), tempBaseRoots), /outside the session/);

	// 2. Worktree session can read main worktree and another sibling worktree,
	//    but starting in a subdirectory of a worktree does NOT widen to its own worktree's parent!
	const wtRoots = { ...roots, cwd: reviewWt };
	const mainFromWt = await readArtifactPreview(join(mainRepo, "a.txt"), wtRoots);
	assert.equal(mainFromWt.kind, "text");
	assert.equal(mainFromWt.text, "main repo content\n");

	const subWtRoots = { ...roots, cwd: reviewSub };
	const siblingFromSub = await readArtifactPreview(notes, subWtRoots);
	assert.equal(siblingFromSub.kind, "markdown");
	await assert.rejects(readArtifactPreview(join(reviewWt, "a.txt"), subWtRoots), /outside the session/);

	// 3. Git internals stay blocked in both sibling worktrees and main worktree (even if tempDirs includes base!)
	await assert.rejects(readArtifactPreview(join(releaseWt, ".git"), roots), /unavailable/);
	await assert.rejects(readArtifactPreview(join(releaseWt, ".git"), tempBaseRoots), /unavailable/);
	await assert.rejects(readArtifactPreview(join(mainRepo, ".git", "config"), wtRoots), /unavailable|outside the session/);
	await assert.rejects(
		readArtifactPreview(join(mainRepo, ".git", "config"), { ...wtRoots, tempDirs: [base], otherProjectDirs: [] }),
		/unavailable/,
	);

	// 4. Denied cases: other repo, prefix collision, nested unrelated repo, hardlink, symlinks, relative .., protected scopes
	for (const blocked of [
		join(otherRepo, "private.md"),
		join(otherRepoWt, "private.md"),
		prefixSecret,
		join(nestedUnrelated, "secret.txt"),
		hardlinkInWt,
		join(homeDir, "auth.json"),
		join(otherSession, "log", "outputs", "t001_c0.txt"),
		'../release "quoted" 中文/docs/release notes 中文.md',
	]) {
		await assert.rejects(
			readArtifactPreview(blocked, roots),
			/outside the session|unavailable|valid local file path/,
			`expected blocked path: ${blocked}`,
		);
	}
	if (process.platform !== "win32") {
		for (const escaped of [escapeFromWt, escapeToHome, escapeToOtherSession, mainToWtSymlink]) {
			await assert.rejects(
				readArtifactPreview(escaped, roots),
				/outside the session|unavailable/,
				`expected escaped symlink blocked: ${escaped}`,
			);
		}
	}

	// 5. Dynamic discovery of newly added worktree
	const lateWt = join(base, "late-worktree");
	await assert.rejects(readArtifactPreview(join(lateWt, "a.txt"), roots), /no longer exists|outside the session/);
	const lateNotes = await addWorktree(mainRepo, lateWt, "late-demo");
	assert.equal((await readArtifactPreview(lateNotes, roots)).kind, "markdown");

	// 6. readProjectPreview (non-reply workbench helper) is NOT widened to sibling worktrees
	await assert.rejects(
		readProjectPreview({ sessionId: "s1", path: notes }, () => mainRepo),
		/unavailable inside the current project/,
	);
});

test("removed, prunable, stale-replaced, symlink-replaced, and fake-pointer worktrees stay blocked", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "freehand-wt-lifecycle-"));
	t.after(() => rm(base, { recursive: true, force: true }));

	const allowedTemp = join(base, "allowed-temp");
	const sessionDir = join(base, "session");
	const mainRepo = join(base, "main-repo");
	await Promise.all([
		mkdir(allowedTemp, { recursive: true }),
		mkdir(sessionDir, { recursive: true }),
	]);
	await initRepo(mainRepo);

	const roots = { cwd: mainRepo, sessionDir, tempDirs: [allowedTemp] };

	// A. Removed worktree replaced with a new unrelated folder at the same path
	const removedWt = join(base, "removed-wt");
	const removedNotes = await addWorktree(mainRepo, removedWt, "removed-branch");
	assert.equal((await resolveArtifactFile(removedNotes, roots)).rootKind, "project");
	git(mainRepo, "worktree", "remove", "--force", removedWt);
	await mkdir(join(removedWt, "docs"), { recursive: true });
	await writeFile(removedNotes, "Replacement folder at old worktree path\n");
	await assert.rejects(readArtifactPreview(removedNotes, roots), /outside the session/);

	// B. Prunable worktree (deleted on disk without git worktree remove, then pruned)
	const prunableWt = join(base, "prunable-wt");
	const prunableNotes = await addWorktree(mainRepo, prunableWt, "prunable-branch");
	assert.equal((await resolveArtifactFile(prunableNotes, roots)).rootKind, "project");
	await rm(prunableWt, { recursive: true, force: true });
	const porcelain = git(mainRepo, "worktree", "list", "--porcelain", "-z");
	assert.match(porcelain, /\0prunable/);
	await assert.rejects(readArtifactPreview(prunableNotes, roots), /no longer exists|outside the session/);
	// Recreating a plain directory at the prunable path must STILL fail closed!
	await mkdir(join(prunableWt, "docs"), { recursive: true });
	await writeFile(prunableNotes, "Unrelated dir recreated at stale path\n");
	await assert.rejects(readArtifactPreview(prunableNotes, roots), /outside the session/);
	await rm(prunableWt, { recursive: true, force: true });
	git(mainRepo, "worktree", "prune");
	await mkdir(join(prunableWt, "docs"), { recursive: true });
	await writeFile(prunableNotes, "Recreated after prune\n");
	await assert.rejects(readArtifactPreview(prunableNotes, roots), /outside the session/);

	// C. Stale registration where .git pointer is replaced by a different repo
	const replacedWt = join(base, "replaced-wt");
	const replacedNotes = await addWorktree(mainRepo, replacedWt, "replaced-branch");
	await unlink(join(replacedWt, ".git"));
	await initRepo(replacedWt, "other.txt", "different repo\n");
	await assert.rejects(readArtifactPreview(replacedNotes, roots), /outside the session/);

	// D. Replaced worktree symlink pointing to another repository
	if (process.platform !== "win32") {
		const symWt = join(base, "symlinked-wt");
		const symNotes = await addWorktree(mainRepo, symWt, "sym-branch");
		const movedTarget = join(base, "moved-unrelated");
		await rename(symWt, movedTarget);
		await unlink(join(movedTarget, ".git"));
		await initRepo(movedTarget, "other.txt", "unrelated\n");
		await symlink(movedTarget, symWt);
		await assert.rejects(readArtifactPreview(symNotes, roots), /outside the session/);
	}

	// E. Fake worktree with copied .git pointer but no registration in git worktree list
	const liveWt = join(base, "live-wt");
	await addWorktree(mainRepo, liveWt, "live-branch");
	const fakeWt = join(base, "fake-wt");
	await mkdir(fakeWt, { recursive: true });
	await writeFile(join(fakeWt, ".git"), await readFile(join(liveWt, ".git")));
	const fakeFile = join(fakeWt, "private.md");
	await writeFile(fakeFile, "Not registered\n");
	await assert.rejects(readArtifactPreview(fakeFile, roots), /outside the session/);
});

test("findRelatedWorktreeRoot fails closed on truncated, bare, prunable, or unavailable git output", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "freehand-wt-porcelain-"));
	t.after(() => rm(base, { recursive: true, force: true }));

	const mainRepo = join(base, "main-repo");
	await initRepo(mainRepo);
	const releaseWt = join(base, 'release "quoted" 中文');
	const notes = await addWorktree(mainRepo, releaseWt, "porcelain-branch");

	assert.ok(findRelatedWorktreeRoot(mainRepo, notes));
	assert.equal(inRelatedWorktree(mainRepo, notes), true);

	const realListing = git(mainRepo, "worktree", "list", "--porcelain", "-z");
	const realRevParse = (folder) =>
		git(folder, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir");

	for (const mode of ["truncated", "bare", "prunable", "prunable-reason", "error"]) {
		const fakeGit = (folder, args) => {
			if (mode === "error") return null;
			if (args[0] === "worktree") {
				if (mode === "truncated") return realListing.slice(0, -1);
				if (mode === "bare") return realListing.replaceAll("\0\0", "\0bare\0\0");
				if (mode === "prunable") return realListing.replaceAll("\0\0", "\0prunable\0\0");
				return realListing.replaceAll("\0\0", "\0prunable gitdir file points to non-existent location\0\0");
			}
			return realRevParse(folder);
		};
		assert.equal(findRelatedWorktreeRoot(mainRepo, notes, fakeGit), null, `expected fail closed for ${mode}`);
		assert.equal(inRelatedWorktree(mainRepo, notes, fakeGit), false, `expected false for ${mode}`);
	}
});
