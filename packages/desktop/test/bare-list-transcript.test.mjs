import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createSession } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";
import { HistoryActionsService } from "../dist/history-actions-main.js";
import { renderSessionExport, searchSessionLibrary } from "../dist/session-library-core.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-bare-list-")));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	const previousHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (previousHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	});
	return { root, home, cwd };
}

test("desktop workspace, session library, and history-actions read bare-list transcript.json without mutating it", async (t) => {
	const { root, home, cwd } = fixture(t);
	const created = createSession({ cwd, homeDir: home, surface: "graphical", sandbox: "host" });
	const sid = basename(created.dir);
	writeFileSync(join(created.dir, "messages.json"), JSON.stringify([{ time: 1, text: "Bare list search needle" }]), "utf8");
	const barePayload = [
		{ role: "user", content: "<context>ignored context</context>\nBare list search needle" },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Unique bare list answer 98765" }] },
	];
	writeFileSync(join(created.dir, "transcript.json"), JSON.stringify(barePayload), "utf8");
	const before = readFileSync(join(created.dir, "transcript.json"));

	// 1. DesktopWorkspace.readSession replays bare-list transcript.json
	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"));
	workspace.setProject(cwd);
	const view = workspace.openSession(sid);
	assert.equal(view.session?.title, "Bare list search needle");
	assert.ok(
		view.session?.entries.some((entry) => entry.kind === "assistant" && entry.text.includes("Unique bare list answer 98765")),
		`expected bare-list assistant entry in workspace view, got: ${JSON.stringify(view.session?.entries)}`,
	);

	// 2. Session Library search & export extract bare-list transcript messages (preserving bounded reads)
	const search = searchSessionLibrary(
		{
			homeDir: home,
			activeSessionId: sid,
			openTabIds: [sid],
			registeredProjects: [cwd],
			runningSessionIds: new Set(),
		},
		"98765",
	);
	assert.equal(search.hits.length, 1);
	assert.equal(search.hits[0]?.item.id, sid);
	assert.equal(search.hits[0]?.matchIn, "body");

	const md = renderSessionExport({ homeDir: home, sessionId: sid, format: "md" });
	assert.match(md.content, /Bare list search needle/);
	assert.match(md.content, /Unique bare list answer 98765/);

	// 3. history-actions-main inspect resolves bare-list transcript.json
	const service = new HistoryActionsService({
		homeDir: home,
		resolveSession: () => ({
			sessionDir: created.dir,
			workdir: cwd,
			busy: false,
			entries: view.session?.entries ?? [],
			open: () => FreehandSession.open({ sessionDir: created.dir, homeDir: home, sandbox: "host" }),
		}),
		runningWorkdirs: () => [],
		openBranchedSession: () => workspace.view(),
		clearSessionError: () => {},
		submitTurn: () => {},
		view: () => workspace.view(),
		withEditLock: async (fn) => await fn(),
	});
	const inspected = service.inspect({ sessionId: sid });
	assert.equal(inspected.asked.length, 1);
	assert.equal(inspected.asked[0]?.text, "Bare list search needle");

	// Source transcript.json stays byte-for-byte untouched.
	assert.deepEqual(readFileSync(join(created.dir, "transcript.json")), before);
});
