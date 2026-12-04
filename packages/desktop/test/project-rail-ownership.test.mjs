import assert from "node:assert/strict";
import test from "node:test";
import { computeRailModel } from "../dist/project-rail.js";

function rail(project, projectGroups, recent = [], query = "") {
	return computeRailModel({
		project,
		projectGroups,
		recent,
		activeSessionId: null,
		query,
		isProjectExpanded: () => true,
		isRunning: () => false,
		isUnread: () => false,
		displayTitle: (_, title) => title,
	});
}

test("sidebar and filter preserve the host's checkout grouping and accessible empty folders", () => {
	const main = "/work/main";
	const linked = "/work/feature";
	const empty = "/other/feature";
	const task = { id: "t", cwd: linked + "/src", title: "Fix refresh", project: linked, updated: 1 };
	const groups = [{ path: main, sessions: [] }, { path: linked, sessions: [task] }, { path: empty, sessions: [] }];
	const model = rail(main, groups);
	assert.deepEqual(model.folders.map((f) => [f.path, f.isActiveProject, f.sessions.length]), [
		[main, true, 0], [linked, false, 1], [empty, false, 0],
	]);
	assert.notEqual(model.folders[1].label.fullLabel, model.folders[2].label.fullLabel);
	const filtered = rail(main, groups, [], "refresh");
	assert.deepEqual(filtered.folders.map((f) => f.path), [linked]);
	assert.equal(filtered.folders[0].isActiveProject, false);
});

test("standalone conversations have their own scope", () => {
	const note = { id: "scratch", cwd: "/home/workspaces/scratch", title: "Note", project: null, updated: 1 };
	assert.deepEqual(rail(null, [], [note]).ungrouped, [note]);
	assert.deepEqual(rail("/work", [{ path: "/work", sessions: [] }], [note]).ungrouped, []);
});

test("the rail shows the real account for a project in another user's home", () => {
	for (const path of ["/Users/another/work", "/home/another/work", "D:\\Users\\another\\work"]) {
		const [folder] = rail(path, [{ path, sessions: [] }]).folders;
		assert.equal(folder.displayPath.display, path);
		assert.equal(folder.displayPath.prefix + folder.displayPath.tail, path);
	}
});
