import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSession } from "@freehandts/host";
import { DesktopWorkspace } from "../dist/workspace.js";

function setup(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-navigation-")));
	const home = join(root, "home");
	const project = join(root, "project");
	mkdirSync(home);
	mkdirSync(project);
	writeFileSync(join(home, "config.json"), '{"sandbox":"host"}');
	const previous = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previous;
		rmSync(root, { recursive: true, force: true });
	});
	const workspace = new DesktopWorkspace(join(root, "navigation.json"));
	workspace.setProject(project);
	const create = () => createSession({ cwd: project, surface: "graphical", homeDir: home });
	return { workspace, create, root, project };
}

function update(file, fields) {
	const data = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file + ".next", JSON.stringify({ ...data, ...fields }));
	renameSync(file + ".next", file);
}

test("repeated sidebar views do not read unrelated transcripts", (t) => {
	const { workspace, create } = setup(t);
	const [a, b] = [create(), create()].map(session => join(session.dir, "transcript.json"));
	const text = value => JSON.stringify({ items: [{ role: "user", content: value }] });
	writeFileSync(a, text("Before"));
	writeFileSync(b, text("Other"));
	assert.equal(workspace.view().recent.length, 2);
	const reads = [];
	const original = fs.readFileSync;
	const spy = t.mock.method(fs, "readFileSync", function (file, ...rest) {
		if (file === a || file === b) reads.push(file);
		return original.call(this, file, ...rest);
	});
	syncBuiltinESMExports();
	try {
		workspace.view();
		assert.deepEqual(reads, []);
		writeFileSync(a, text("After"));
		assert.ok(workspace.view().recent.some(row => row.title === "After"));
		assert.equal(reads.includes(b), false);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

test("the live sidebar observes history edits, metadata replacement, trash and restore", (t) => {
	const { workspace, create, root } = setup(t);
	const a = create();
	const file = join(a.dir, "transcript.json");
	const transcript = text => JSON.stringify({ items: [{ role: "user", content: text }] });
	writeFileSync(file, transcript("Title A"));
	const stableDate = new Date("2024-01-01T00:00:00Z");
	utimesSync(file, stableDate, stableDate);
	assert.equal(workspace.view().recent[0].title, "Title A");
	const b = create();
	writeFileSync(join(b.dir, "messages.json"), JSON.stringify([{ time: 2_200_000_000 }]));
	assert.equal(workspace.view().recent[0].id, b.id);

	// An external editor can change an existing file in place and restore its original mtime.
	writeFileSync(file, transcript("Title B"));
	utimesSync(file, stableDate, stableDate);
	assert.equal(workspace.view().recent.find(row => row.id === a.id).title, "Title B");
	writeFileSync(join(a.dir, "messages.json"), JSON.stringify([{ time: 2_200_000_100 }]));
	assert.equal(workspace.view().recent[0].id, a.id);
	const session = join(b.dir, "session.json");
	update(session, { title: "New name", pinned: true });
	assert.equal(workspace.view().recent[0].title, "New name");
	update(session, { archived: true });
	assert.deepEqual(workspace.view().recent.map(row => row.id), [a.id]);
	update(session, { archived: false });
	const trash = join(root, "trashed");
	renameSync(b.dir, trash);
	assert.deepEqual(workspace.view().recent.map(row => row.id), [a.id]);
	renameSync(trash, b.dir);
	assert.equal(workspace.view().recent[0].id, b.id);
	mkdirSync(join(b.dir, ".state"), { recursive: true });
	const meta = join(b.dir, ".state", "meta.json");
	writeFileSync(meta, "{");
	// Corrupt runtime .state/meta.json falls back to {} instead of hiding a valid session (#192).
	assert.equal(workspace.view().recent[0].id, b.id);
	writeFileSync(meta, "{}");
	assert.equal(workspace.view().recent[0].id, b.id);
	const savedSessionJson = readFileSync(session, "utf8");
	writeFileSync(session, "{");
	assert.deepEqual(workspace.view().recent.map(row => row.id), [a.id]);
	writeFileSync(session, savedSessionJson);
	assert.equal(workspace.view().recent[0].id, b.id);
});

test("working-directory availability is rechecked even when no session metadata changed", (t) => {
	const { workspace, create, root, project } = setup(t);
	const a = create();
	workspace.setProject(project);
	const contains = () => workspace.view().projectGroups.find(group => group.path === project)?.sessions.some(row => row.id === a.id) ?? false;
	assert.equal(contains(), true);
	const other = join(root, "moved");
	renameSync(project, other);
	assert.equal(contains(), false);
	renameSync(other, project);
	assert.equal(contains(), true);
	mkdirSync(other);
	const alias = join(root, "alias");
	symlinkSync(project, alias, "junction");
	update(join(a.dir, "session.json"), { cwd: alias, project: alias });
	update(join(a.dir, "config.json"), { workdir: alias });
	assert.equal(contains(), true);
	rmSync(alias);
	symlinkSync(other, alias, "junction");
	assert.equal(contains(), false);
	assert.equal(workspace.setProject(other).recent[0].cwd, other);
});

test("replacement of an optional log file with a symlink invalidates a cached session", { skip: process.platform === "win32" }, (t) => {
	const { workspace, create, root } = setup(t);
	const a = create();
	const log = join(a.dir, "log");
	mkdirSync(log, { recursive: true });
	const name = join(log, "harness.log");
	writeFileSync(name, "activity");
	assert.equal(workspace.view().recent[0].id, a.id);
	const target = join(root, "outside.log");
	renameSync(name, target);
	symlinkSync(target, name);
	assert.deepEqual(workspace.view().recent, []);
	rmSync(name);
	renameSync(target, name);
	assert.equal(workspace.view().recent[0].id, a.id);
});
