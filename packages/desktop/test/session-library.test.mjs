import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSession, sessionsRootDir } from "@freehandts/host";
import {
	buildSessionLibrarySnapshot,
	disambiguateProjectNames,
	emptyTrashInLibrary,
	purgeTrashEntryInLibrary,
	renameSessionInLibrary,
	renderSessionExport,
	restoreSessionInLibrary,
	searchSessionLibrary,
	setSessionFlagInLibrary,
	trashRootDir,
	trashSessionInLibrary,
	workspacesRootDir,
} from "../dist/session-library-core.js";
import { EMPTY_TRASH_CONFIRM } from "../dist/session-library-protocol.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

function makeTempRoot(prefix) {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeJson(file, data) {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`, "utf8");
}

function seedConversation(sessionDir, { userText, assistantText, bashCmd, bashOut, extraJournal = [], updatedTs = 1_700_000_000 }) {
	mkdirSync(join(sessionDir, "log", "outputs"), { recursive: true });
	mkdirSync(join(sessionDir, ".state"), { recursive: true });
	const outFile = join(sessionDir, "log", "outputs", "t1_c1.txt");
	if (bashCmd) {
		writeFileSync(outFile, `$ ${bashCmd}\n${bashOut ?? ""}\n`, "utf8");
	}
	const journalLines = [
		{ ts: updatedTs - 2, turn: 1, kind: "user", text: `<context>\n<environment>\ncwd: /ignored\n</environment>\n</context>\n\n${userText}`, images: 0 },
		...(bashCmd
			? [
					{ ts: updatedTs - 1.5, turn: 1, kind: "tool_call", tool: "bash", call_id: "call_1", args: JSON.stringify({ command: bashCmd, description: "Inspect fixture" }) },
					{ ts: updatedTs - 1.2, turn: 1, kind: "tool_result", tool: "bash", call_id: "call_1", exit_code: 0, duration_s: 0.2, output: outFile },
				]
			: []),
		{ ts: updatedTs - 1, turn: 1, kind: "assistant", text: assistantText },
		...extraJournal,
	];
	writeFileSync(join(sessionDir, "log", "journal.jsonl"), `${journalLines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
	writeJson(join(sessionDir, "messages.json"), [{ time: updatedTs, text: userText }]);
	writeJson(join(sessionDir, ".state", "meta.json"), {
		turn: 1,
		status: "idle",
		model_calls: 1,
		tool_calls: bashCmd ? 1 : 0,
		input_tokens: 1200,
		cached_tokens: 600,
		output_tokens: 180,
		cost_usd: 0.042,
		cost_known: true,
		transcript_edits: 0,
	});
	writeJson(join(sessionDir, "transcript.json"), {
		provider: "openai-responses",
		items: [
			{ role: "user", content: [{ type: "input_text", text: userText }] },
			{ role: "assistant", content: [{ type: "output_text", text: assistantText }] },
		],
	});
}

test("session library handles legacy sessions, two same-named projects, pin/archive flags, and archived full-text search", () => {
	const root = makeTempRoot("freehand-session-lib-unit-");
	try {
		const homeDir = join(root, "home");
		const projAlpha = join(root, "alpha", "report");
		const projBeta = join(root, "beta", "report");
		const missingLegacyProj = join(root, "deleted", "legacy-repo");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(projAlpha, { recursive: true });
		mkdirSync(projBeta, { recursive: true });

		// 1. Two same-named projects
		const alphaSession = createSession({ cwd: projAlpha, surface: "graphical", sandbox: "host", homeDir });
		seedConversation(alphaSession.dir, {
			userText: "Check alpha metrics",
			assistantText: "Alpha summary contains unique-archive-needle-7741.",
			updatedTs: 1_700_000_200,
		});

		const betaSession = createSession({ cwd: projBeta, surface: "graphical", sandbox: "host", homeDir });
		seedConversation(betaSession.dir, {
			userText: "Check beta metrics",
			assistantText: "Beta reply mentions beta-signal.",
			updatedTs: 1_700_000_300,
		});

		// 2. No-project session with persistent workspace artifact
		const looseSession = createSession({ cwd: null, surface: "graphical", sandbox: "host", homeDir });
		seedConversation(looseSession.dir, {
			userText: "Scratch pad note",
			assistantText: "Stored scratch artifact outside any project.",
			updatedTs: 1_700_000_400,
		});
		const looseArtifact = join(looseSession.cwd, "scratch-output.txt");
		writeFileSync(looseArtifact, "KEEP_NO_PROJECT_ARTIFACT\n", "utf8");

		// 3. Legacy session (no project key, no surface key, no messages.json, no journal.jsonl — transcript.json only!)
		const legacyId = "20250101-120000-legacy";
		const legacyDir = join(sessionsRootDir(homeDir), legacyId);
		mkdirSync(legacyDir, { recursive: true });
		writeJson(join(legacyDir, "session.json"), {
			id: legacyId,
			cwd: missingLegacyProj,
			created: "2025-01-01T12:00:00Z",
			interactive: true,
		});
		writeJson(join(legacyDir, "config.json"), {
			provider: "openai-responses",
			model: "gpt-6.1-sol",
			workdir: missingLegacyProj,
		});
		writeJson(join(legacyDir, "transcript.json"), {
			provider: "openai-responses",
			items: [
				{ role: "user", content: [{ type: "input_text", text: "<context>ignore-me-ctx</context>\nOld legacy question" }] },
				{ role: "assistant", content: [{ type: "output_text", text: "Legacy transcript phrase obsidian-falcon-99" }] },
			],
		});

		// Verify disambiguation of two same-named projects
		const disambig = disambiguateProjectNames([projAlpha, projBeta]);
		assert.equal(disambig.get(projAlpha), "alpha/report");
		assert.equal(disambig.get(projBeta), "beta/report");

		const ctx = {
			homeDir,
			activeSessionId: betaSession.id,
			openTabIds: [betaSession.id, looseSession.id],
			registeredProjects: [projAlpha, projBeta],
			runningSessionIds: new Set(),
		};

		// Pin alphaSession, then archive it -> archive must clear pin!
		const pinned = setSessionFlagInLibrary({ homeDir, sessionId: alphaSession.id, flag: "pinned", on: true, owner: { localRunning: false } });
		assert.equal(pinned.pinned, true);
		assert.equal(pinned.archived, false);

		let snap = buildSessionLibrarySnapshot(ctx);
		assert.equal(snap.pinned.length, 1);
		assert.equal(snap.pinned[0]?.id, alphaSession.id);
		assert.equal(snap.pinned[0]?.projectName, "alpha/report");
		assert.equal(snap.open.map((s) => s.id).join(","), `${betaSession.id},${looseSession.id}`);
		assert.equal(snap.noProject.length, 1);
		assert.equal(snap.noProject[0]?.id, looseSession.id);
		assert.equal(snap.noProject[0]?.projectName, "No project");

		// Legacy session is visible and flagged legacy + missingCwd
		const legacyFromSnap = Object.values(snap.projectSessions).flat().find((s) => s.id === legacyId);
		assert.ok(legacyFromSnap);
		assert.equal(legacyFromSnap.legacy, true);
		assert.equal(legacyFromSnap.missingCwd, true);

		// Archive alphaSession -> clears pinned, moves out of pinned & projectSessions into archived
		const archived = setSessionFlagInLibrary({ homeDir, sessionId: alphaSession.id, flag: "archived", on: true, owner: { localRunning: false } });
		assert.equal(archived.archived, true);
		assert.equal(archived.pinned, false);
		assert.throws(
			() => setSessionFlagInLibrary({ homeDir, sessionId: alphaSession.id, flag: "pinned", on: true, owner: { localRunning: false } }),
			/Unarchive this session before pinning it/,
		);

		snap = buildSessionLibrarySnapshot(ctx);
		assert.equal(snap.pinned.length, 0);
		assert.equal(snap.archived.length, 1);
		assert.equal(snap.archived[0]?.id, alphaSession.id);
		assert.equal(snap.projects.find((p) => p.path === projAlpha)?.archivedCount, 1);
		assert.equal((snap.projectSessions[projAlpha] ?? []).length, 0);

		// Full-text search finds archived session by body phrase only!
		const archiveSearch = searchSessionLibrary(ctx, "unique-archive-needle-7741");
		assert.equal(archiveSearch.hits.length, 1);
		assert.equal(archiveSearch.hits[0]?.item.id, alphaSession.id);
		assert.equal(archiveSearch.hits[0]?.item.archived, true);
		assert.equal(archiveSearch.hits[0]?.matchIn, "body");
		assert.ok(archiveSearch.hits[0]?.snippet.includes("unique-archive-needle-7741"));

		// Full-text search finds legacy session via transcript.json fallback, ignoring <context> boilerplate!
		const legacySearch = searchSessionLibrary(ctx, "obsidian-falcon-99");
		assert.equal(legacySearch.hits.length, 1);
		assert.equal(legacySearch.hits[0]?.item.id, legacyId);
		assert.equal(legacySearch.hits[0]?.matchIn, "body");
		assert.equal(searchSessionLibrary(ctx, "ignore-me-ctx").hits.length, 0);

		// Search by disambiguated project name finds exact project & session
		const betaSearch = searchSessionLibrary(ctx, "beta/report");
		assert.ok(betaSearch.projects.some((p) => p.path === projBeta && p.name === "beta/report"));
		assert.ok(betaSearch.hits.some((h) => h.item.id === betaSession.id));

		// Unarchive brings alpha back into projectSessions
		setSessionFlagInLibrary({ homeDir, sessionId: alphaSession.id, flag: "archived", on: false, owner: { localRunning: false } });
		snap = buildSessionLibrarySnapshot(ctx);
		assert.equal(snap.archived.length, 0);
		assert.equal(snap.projectSessions[projAlpha]?.[0]?.id, alphaSession.id);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("library and search group historical sessions by their working folder", () => {
	const root = makeTempRoot("fht-library-folders-");
	try {
		const homeDir = join(root, "home");
		const parent = join(root, "app");
		const child = join(parent, "client");
		const other = join(root, "other-checkout");
		const cwd = join(child, "src");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(other);
		const ctx = { homeDir, registeredProjects: [parent, child], activeSessionId: null, openTabIds: [], runningSessionIds: new Set() };
		const fixtures = [cwd, other].map((workdir) => {
			const session = createSession({ cwd: workdir, surface: "graphical", sandbox: "host", homeDir });
			const path = join(session.dir, "session.json");
			writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), project: parent });
			seedConversation(session.dir, { userText: "folder attribution", assistantText: "Answer" });
			return session.id;
		});
		const snapshot = buildSessionLibrarySnapshot(ctx);
		assert.deepEqual(snapshot.projectSessions[parent], []);
		assert.deepEqual(snapshot.projectSessions[child]?.map(s => s.id), [fixtures[0]]);
		assert.deepEqual(snapshot.projectSessions[other]?.map(s => s.id), [fixtures[1]]);
		const results = searchSessionLibrary(ctx, "folder attribution");
		assert.deepEqual(new Set(results.hits.map(hit => hit.item.project)), new Set([child, other]));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("active owner rules restrict mutations while allowing read/search/export, and export strips rewound turns & escapes HTML", async () => {
	const root = makeTempRoot("freehand-session-lib-owner-");
	try {
		const homeDir = join(root, "home");
		const project = join(root, "repo");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		const s = createSession({ cwd: project, surface: "graphical", sandbox: "host", homeDir });

		// Store an image for HTML export embedding
		mkdirSync(join(s.dir, "images"), { recursive: true });
		writeFileSync(join(s.dir, "images", "0001.png"), TINY_PNG);

		seedConversation(s.dir, {
			userText: "First kept turn",
			assistantText: "Kept answer with <script>alert(1)</script> and **bold** text.",
			bashCmd: "echo kept-output",
			bashOut: "kept-output",
			extraJournal: [
				{ ts: 1_700_000_010, turn: 2, kind: "user", text: "Second turn to rewind", images: 0 },
				{ ts: 1_700_000_011, turn: 2, kind: "assistant", text: "REWOUND_PHRASE_MUST_NOT_APPEAR" },
				{ ts: 1_700_000_012, turn: 2, kind: "rewind", users: 1 },
				{ ts: 1_700_000_013, kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "sleep 10" }) },
				{ ts: 1_700_000_014, kind: "interrupt" },
			],
		});
		// Patch first user event in journal to have images: 1 so HTML embeds 0001.png
		const jPath = join(s.dir, "log", "journal.jsonl");
		writeFileSync(jPath, readFileSync(jPath, "utf8").replace('"images":0', '"images":1'), "utf8");

		// 1. Local running turn blocks archive & trash, allows rename/export
		assert.throws(
			() => setSessionFlagInLibrary({ homeDir, sessionId: s.id, flag: "archived", on: true, owner: { localRunning: true } }),
			/Stop this session before archiving/,
		);
		await assert.rejects(
			() => trashSessionInLibrary({ homeDir, sessionId: s.id, owner: { localRunning: true } }),
			/Stop this session before moving it to Trash/,
		);
		// Running integrated terminal blocks trash
		await assert.rejects(
			() => trashSessionInLibrary({ homeDir, sessionId: s.id, owner: { localRunning: false, hasRunningTerminal: true } }),
			/running terminal/,
		);

		// 2. Active external owner (use live parent PID !== process.pid) blocks rename, pin, archive, trash
		const externalPid = process.ppid;
		writeJson(join(s.dir, ".state", "session.lock"), { pid: externalPid, ts: Date.now() });

		assert.throws(
			() => renameSessionInLibrary({ homeDir, sessionId: s.id, title: "Blocked rename", owner: { localRunning: false } }),
			/another FreeHandTS process/,
		);
		assert.throws(
			() => setSessionFlagInLibrary({ homeDir, sessionId: s.id, flag: "pinned", on: true, owner: { localRunning: false } }),
			/another FreeHandTS process/,
		);
		assert.throws(
			() => setSessionFlagInLibrary({ homeDir, sessionId: s.id, flag: "archived", on: true, owner: { localRunning: false } }),
			/another FreeHandTS process/,
		);
		await assert.rejects(
			() => trashSessionInLibrary({ homeDir, sessionId: s.id, owner: { localRunning: false } }),
			/another FreeHandTS process/,
		);

		// 3. Read, search, and HTML/Markdown export remain available while externally owned, and omit rewound turns!
		const ctx = {
			homeDir,
			activeSessionId: s.id,
			openTabIds: [s.id],
			registeredProjects: [project],
			runningSessionIds: new Set(),
		};
		const snap = buildSessionLibrarySnapshot(ctx);
		assert.equal(snap.open[0]?.externalOwnerPid, externalPid);
		assert.equal(searchSessionLibrary(ctx, "REWOUND_PHRASE_MUST_NOT_APPEAR").hits.length, 0);
		assert.equal(searchSessionLibrary(ctx, "First kept turn").hits.length, 1);

		const mdExport = renderSessionExport({ homeDir, sessionId: s.id, format: "md" });
		assert.ok(mdExport.content.includes("First kept turn"));
		assert.ok(mdExport.content.includes("echo kept-output"));
		assert.ok(mdExport.content.includes("$ sleep 10\n[interrupted]"));
		assert.ok(mdExport.content.includes("kept-output"));
		assert.equal(mdExport.content.includes("REWOUND_PHRASE_MUST_NOT_APPEAR"), false);
		assert.equal(mdExport.content.includes("<environment>"), false);

		const htmlExport = renderSessionExport({ homeDir, sessionId: s.id, format: "html" });
		assert.ok(htmlExport.content.startsWith("<!doctype html>"));
		assert.ok(htmlExport.content.includes("First kept turn"));
		assert.ok(htmlExport.content.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
		assert.equal(htmlExport.content.includes("<script>alert(1)</script>"), false);
		assert.ok(htmlExport.content.includes("<strong>bold</strong>"));
		assert.ok(htmlExport.content.includes("data:image/png;base64,"));
		assert.equal(htmlExport.content.includes("REWOUND_PHRASE_MUST_NOT_APPEAR"), false);

		// Removing lock restores rename capability
		rmSync(join(s.dir, ".state", "session.lock"), { force: true });
		const renamed = renameSessionInLibrary({ homeDir, sessionId: s.id, title: "  Clean   Session   Title  ", owner: { localRunning: false } });
		assert.equal(renamed.title, "Clean Session Title");
		assert.throws(
			() => renameSessionInLibrary({ homeDir, sessionId: s.id, title: "   ", owner: { localRunning: false } }),
			/Enter a title/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("trash, restore, purge, and empty trash isolate data directories and preserve project files and no-project artifacts", async () => {
	const root = makeTempRoot("freehand-session-lib-trash-");
	const prevHome = process.env["FREEHANDTS_HOME"];
	try {
		const homeDir = join(root, "home");
		const project = join(root, "user-project");
		const stateFile = join(root, "workspace.json");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		const projectFile = join(project, "important-source.ts");
		writeFileSync(projectFile, "export const untouched = true;\n", "utf8");

		process.env["FREEHANDTS_HOME"] = homeDir;
		const workspace = new DesktopWorkspace(stateFile);

		// Create a project session & a no-project session
		workspace.setProject(project);
		const projView = workspace.newSession();
		const projId = projView.session?.meter.sessionId;
		assert.ok(projId);
		const projDir = join(sessionsRootDir(homeDir), projId);
		seedConversation(projDir, { userText: "Edit project", assistantText: "Project answer", updatedTs: 1_700_001_000 });

		const looseView = workspace.newNoProjectSession();
		const looseId = looseView.session?.meter.sessionId;
		assert.ok(looseId);
		const looseDir = join(sessionsRootDir(homeDir), looseId);
		seedConversation(looseDir, { userText: "Scratch work", assistantText: "Scratch answer", updatedTs: 1_700_002_000 });
		const looseWorkspaceDir = join(workspacesRootDir(homeDir), looseId);
		const looseArtifact = join(looseWorkspaceDir, "artifact.txt");
		writeFileSync(looseArtifact, "NO_PROJECT_ARTIFACT_DATA\n", "utf8");

		// Trash project session -> moved to trash/, tab closed, project file intact
		await trashSessionInLibrary({ homeDir, sessionId: projId, owner: { localRunning: false } });
		const afterTrashView = workspace.afterSessionTrashed(projId);
		assert.equal(afterTrashView.tabs.some((t) => t.id === projId), false);
		assert.equal(existsSync(projDir), false);
		assert.equal(existsSync(join(trashRootDir(homeDir), projId, "session.json")), true);
		assert.equal(existsSync(join(trashRootDir(homeDir), projId, ".trashed-at")), true);
		assert.equal(readFileSync(projectFile, "utf8"), "export const untouched = true;\n");

		// Restore project session -> history intact & reopened
		const restored = restoreSessionInLibrary({ homeDir, trashId: projId });
		assert.equal(restored.sessionId, projId);
		const afterRestoreView = workspace.afterSessionRestored(projId);
		assert.equal(afterRestoreView.session?.meter.sessionId, projId);
		assert.ok(afterRestoreView.session?.entries.some((e) => e.kind === "assistant" && e.text.includes("Project answer")));

		// Trash both sessions to test confirmation guards + empty trash in temp dir
		await trashSessionInLibrary({ homeDir, sessionId: projId, owner: { localRunning: false } });
		workspace.afterSessionTrashed(projId);
		await trashSessionInLibrary({ homeDir, sessionId: looseId, owner: { localRunning: false } });
		workspace.afterSessionTrashed(looseId);

		// Plant a symlink inside trash/ pointing to the user's project directory — emptyTrash MUST NOT follow or delete it!
		const symlinkTrap = join(trashRootDir(homeDir), "20260101-000000-symlink");
		symlinkSync(project, symlinkTrap);

		// Single purge requires exact ID confirmation
		assert.throws(
			() => purgeTrashEntryInLibrary({ homeDir, trashId: projId, confirm: "wrong" }),
			new RegExp(`Type ${projId}`),
		);
		purgeTrashEntryInLibrary({ homeDir, trashId: projId, confirm: projId });
		assert.equal(existsSync(join(trashRootDir(homeDir), projId)), false);
		assert.equal(readFileSync(projectFile, "utf8"), "export const untouched = true;\n");

		// Empty Trash requires explicit EMPTY_TRASH confirmation
		assert.throws(
			() => emptyTrashInLibrary({ homeDir, confirm: "" }),
			/Explicit confirmation is required/,
		);
		const emptied = emptyTrashInLibrary({ homeDir, confirm: EMPTY_TRASH_CONFIRM });
		assert.deepEqual(emptied.removedIds, [looseId]);

		// User project file AND no-project workspace artifact MUST STILL EXIST AND BE INTACT!
		assert.equal(readFileSync(projectFile, "utf8"), "export const untouched = true;\n");
		assert.equal(readFileSync(looseArtifact, "utf8"), "NO_PROJECT_ARTIFACT_DATA\n");
		assert.equal(existsSync(join(trashRootDir(homeDir), looseId)), false);
	} finally {
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		rmSync(root, { recursive: true, force: true });
	}
});

test("PR#155 & PR#215: HTML export preserves image pairing across rewind and labels fallback compaction", () => {
	const root = makeTempRoot("fht-export-rewind-img-");
	try {
		const homeDir = join(root, "home");
		const project = join(root, "project");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		const { id, dir } = createSession({ cwd: project, homeDir, interactive: true });
		const secondPng = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=",
			"base64",
		);
		mkdirSync(join(dir, "images"), { recursive: true });
		writeFileSync(join(dir, "images", "001-abandoned.png"), TINY_PNG);
		writeFileSync(join(dir, "images", "002-kept.png"), secondPng);
		mkdirSync(join(dir, "log"), { recursive: true });
		const journal = [
			{ ts: 1, turn: 1, kind: "user", text: "Abandoned with first image", images: 1 },
			{ ts: 1.5, turn: 1, kind: "user", text: "Queued image before rewind", queued: true, images: 1 },
			{ ts: 2, turn: 1, kind: "assistant", text: "Old answer" },
			{ ts: 3, turn: 1, kind: "rewind", users: 0 },
			{ ts: 3.5, turn: 2, kind: "user", text: "Surviving queued image", queued: true, images: 1 },
			{ ts: 4, turn: 2, kind: "user", text: "Replacement with second image", images: 1 },
			{ ts: 5, turn: 2, kind: "compaction", tokens_before: 5000, estimated_tokens_after: 900, fallback: true },
			{ ts: 6, turn: 2, kind: "assistant", text: "New answer" },
		];
		writeFileSync(join(dir, "log", "journal.jsonl"), `${journal.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
		writeJson(join(dir, ".state", "meta.json"), { turn: 2, status: "idle", model_calls: 2, tool_calls: 0, input_tokens: 100, cached_tokens: 0, output_tokens: 20, cost_usd: 0, cost_known: true });

		const rendered = renderSessionExport({ homeDir, sessionId: id, format: "html" });
		assert.equal(rendered.content.includes("Abandoned with first image"), false);
		assert.ok(rendered.content.includes("Replacement with second image"));
		assert.equal(rendered.content.includes(TINY_PNG.toString("base64")), false, "must not attach rewound message's image");
		assert.ok(rendered.content.includes(secondPng.toString("base64")), "must attach replacement message's own image");
		const replacementIdx = rendered.content.indexOf("Replacement with second image");
		const imgIdx = rendered.content.indexOf(secondPng.toString("base64"));
		assert.ok(imgIdx > replacementIdx, "surviving queued message must not steal replacement message's image");
		assert.ok(rendered.content.includes("Context nearly full, compacted as a fallback"));

		// Records-aware session: a URL-only image message (omitted pictures) followed by a local PNG must keep the PNG on the second message.
		const recSession = createSession({ cwd: project, homeDir, interactive: true });
		mkdirSync(join(recSession.dir, "images"), { recursive: true });
		writeFileSync(join(recSession.dir, "images", "0001.png"), secondPng);
		mkdirSync(join(recSession.dir, "log"), { recursive: true });
		writeFileSync(
			join(recSession.dir, "log", "journal.jsonl"),
			[
				{ ts: 1, turn: 1, kind: "user", text: "Remote URL picture", images: 1 },
				{ ts: 2, turn: 1, kind: "assistant", text: "First reply" },
				{ ts: 3, turn: 2, kind: "user", text: "Local PNG picture", images: 1 },
				{ ts: 4, turn: 2, kind: "assistant", text: "Second reply" },
			].map((e) => JSON.stringify(e)).join("\n") + "\n",
			"utf8",
		);
		writeJson(join(recSession.dir, "messages.json"), [
			{ items: 0, commit: null, text: "Remote URL picture", time: 1 },
			{ items: 2, commit: null, text: "Local PNG picture", time: 3, pictures: ["0001.png"] },
		]);
		writeJson(join(recSession.dir, ".state", "meta.json"), { turn: 2, status: "idle", model_calls: 2, tool_calls: 0, input_tokens: 50, cached_tokens: 0, output_tokens: 10, cost_usd: 0, cost_known: true });
		const recHtml = renderSessionExport({ homeDir, sessionId: recSession.id, format: "html" }).content;
		const localIdx = recHtml.indexOf("Local PNG picture");
		const pngIdx = recHtml.indexOf(secondPng.toString("base64"));
		assert.ok(pngIdx > localIdx, "local PNG must render under the second message, not the earlier URL-only message");

		// Mixed SDK + unrecorded headless CLI resume turns must keep each recorded PNG on its own turn.
		const mixedSession = createSession({ cwd: project, homeDir, interactive: true });
		mkdirSync(join(mixedSession.dir, "images"), { recursive: true });
		writeFileSync(join(mixedSession.dir, "images", "0001.png"), TINY_PNG);
		writeFileSync(join(mixedSession.dir, "images", "0002.png"), secondPng);
		mkdirSync(join(mixedSession.dir, "log"), { recursive: true });
		writeFileSync(
			join(mixedSession.dir, "log", "journal.jsonl"),
			[
				{ ts: 10, turn: 1, kind: "user", text: "SDK first", images: 1 },
				{ ts: 11, turn: 1, kind: "assistant", text: "R1" },
				{ ts: 20, turn: 2, kind: "user", text: "CLI middle text", images: 0 },
				{ ts: 21, turn: 2, kind: "assistant", text: "R2" },
				{ ts: 30, turn: 3, kind: "user", text: "SDK second", images: 1 },
				{ ts: 31, turn: 3, kind: "assistant", text: "R3" },
				{ ts: 40, turn: 4, kind: "user", text: "CLI trailing text", images: 0 },
				{ ts: 41, turn: 4, kind: "assistant", text: "R4" },
			].map((e) => JSON.stringify(e)).join("\n") + "\n",
			"utf8",
		);
		writeJson(join(mixedSession.dir, "messages.json"), [
			{ items: 0, commit: null, text: "SDK first", time: 10, pictures: ["0001.png"] },
			{ items: 4, commit: null, text: "SDK second", time: 30, pictures: ["0002.png"] },
		]);
		writeJson(join(mixedSession.dir, ".state", "meta.json"), { turn: 4, status: "idle", model_calls: 4, tool_calls: 0, input_tokens: 50, cached_tokens: 0, output_tokens: 10, cost_usd: 0, cost_known: true });
		const mixedHtml = renderSessionExport({ homeDir, sessionId: mixedSession.id, format: "html" }).content;
		const mixedPairs = Array.from(
			mixedHtml.matchAll(/<div class="you">([^<]*)<\/div>((?:<img[^>]*>)*)/g),
			(m) => [m[1], [...m[2].matchAll(/alt="([^"]+)"/g)].map((x) => x[1])],
		);
		assert.deepEqual(mixedPairs, [
			["SDK first", ["0001.png"]],
			["CLI middle text", []],
			["SDK second", ["0002.png"]],
			["CLI trailing text", []],
		]);

		// Literal <context>...</context> in user turn 1 must still match messages.json without double-stripping.
		const ctxSession = createSession({ cwd: project, homeDir, interactive: true });
		mkdirSync(join(ctxSession.dir, "images"), { recursive: true });
		writeFileSync(join(ctxSession.dir, "images", "0001.png"), secondPng);
		mkdirSync(join(ctxSession.dir, "log"), { recursive: true });
		writeFileSync(
			join(ctxSession.dir, "log", "journal.jsonl"),
			[
				{ ts: 1, turn: 1, kind: "user", text: "<context>cwd: /tmp</context>\n\n<context>Reference</context>Describe", images: 1 },
				{ ts: 2, turn: 2, kind: "user", text: "Local photo", images: 1 },
			].map((e) => JSON.stringify(e)).join("\n") + "\n",
			"utf8",
		);
		writeJson(join(ctxSession.dir, "messages.json"), [
			{ items: 0, commit: null, text: "<context>Reference</context>Describe", time: 1 },
			{ items: 2, commit: null, text: "Local photo", time: 2, pictures: ["0001.png"] },
		]);
		const ctxPairs = Array.from(
			renderSessionExport({ homeDir, sessionId: ctxSession.id, format: "html" }).content.matchAll(
				/<div class="you">([\s\S]*?)<\/div>((?:<img[^>]*>)*)/g,
			),
			(m) => [m[1], [...m[2].matchAll(/alt="([^"]+)"/g)].map((x) => x[1])],
		);
		assert.deepEqual(ctxPairs, [
			["&lt;context&gt;Reference&lt;/context&gt;Describe", []],
			["Local photo", ["0001.png"]],
		]);

		// Follow-up SDK turns captioned with unclosed <context> or >4000-char <context>...</context> must still attach their PNG after a URL-only turn.
		for (const caption of ["<context>", `<context>${"included source text\n".repeat(210)}</context>Review the screenshot`]) {
			const follow = createSession({ cwd: project, homeDir, interactive: true });
			mkdirSync(join(follow.dir, "images"), { recursive: true });
			writeFileSync(join(follow.dir, "images", "0001.png"), secondPng);
			mkdirSync(join(follow.dir, "log"), { recursive: true });
			writeFileSync(
				join(follow.dir, "log", "journal.jsonl"),
				[
					{ ts: 1, turn: 1, kind: "user", text: "<context>\ncwd: /tmp\n</context>\n\nReference image", images: 1 },
					{ ts: 2, turn: 2, kind: "user", text: caption, images: 1 },
				].map((e) => JSON.stringify(e)).join("\n") + "\n",
				"utf8",
			);
			writeJson(join(follow.dir, "messages.json"), [
				{ items: 0, commit: null, text: "Reference image", time: 1 },
				{ items: 2, commit: null, text: caption.slice(0, 4000), time: 2, pictures: ["0001.png"] },
			]);
			const followAlts = Array.from(
				renderSessionExport({ homeDir, sessionId: follow.id, format: "html" }).content.matchAll(
					/<div class="you">[\s\S]*?<\/div>((?:<img[^>]*>)*)/g,
				),
				(m) => [...m[1].matchAll(/alt="([^"]+)"/g)].map((x) => x[1]),
			);
			assert.deepEqual(followAlts, [[], ["0001.png"]]);
		}

		// Missing journal falls back to transcript.json (undefined image counts) and still emits recorded PNGs.
		const noJournal = createSession({ cwd: project, homeDir, interactive: true });
		mkdirSync(join(noJournal.dir, "images"), { recursive: true });
		writeFileSync(join(noJournal.dir, "images", "0001.png"), TINY_PNG);
		writeFileSync(join(noJournal.dir, "images", "0002.png"), secondPng);
		writeJson(join(noJournal.dir, "transcript.json"), {
			items: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "First photo" }] },
				{ type: "message", role: "user", content: [{ type: "input_text", text: "Second photo" }] },
			],
		});
		writeJson(join(noJournal.dir, "messages.json"), [
			{ items: 0, commit: null, text: "First photo", time: 1, pictures: ["0001.png"] },
			{ items: 2, commit: null, text: "Second photo", time: 2, pictures: ["0002.png"] },
		]);
		const noJournalPairs = Array.from(
			renderSessionExport({ homeDir, sessionId: noJournal.id, format: "html" }).content.matchAll(
				/<div class="you">([^<]*)<\/div>((?:<img[^>]*>)*)/g,
			),
			(m) => [m[1], [...m[2].matchAll(/alt="([^"]+)"/g)].map((x) => x[1])],
		);
		assert.deepEqual(noJournalPairs, [
			["First photo", ["0001.png"]],
			["Second photo", ["0002.png"]],
		]);

		// Large session (> 500 turns) with identical text uses timestamps to avoid consuming CLI turn for SDK URL-only record.
		const largeSession = createSession({ cwd: project, homeDir, interactive: true });
		mkdirSync(join(largeSession.dir, "images"), { recursive: true });
		writeFileSync(join(largeSession.dir, "images", "0001.png"), secondPng);
		mkdirSync(join(largeSession.dir, "log"), { recursive: true });
		const largeRows = [
			{ ts: 1, turn: 1, kind: "user", text: "same", images: 0 },
			{ ts: 2, turn: 2, kind: "user", text: "same", images: 1 },
			{ ts: 3, turn: 3, kind: "user", text: "local PNG", images: 1 },
		];
		const largeRecs = [
			{ items: 2, commit: null, text: "same", time: 2 },
			{ items: 4, commit: null, text: "local PNG", time: 3, pictures: ["0001.png"] },
		];
		for (let i = 0; i < 499; i++) {
			largeRows.push({ ts: i + 4, turn: i + 4, kind: "user", text: `regular ${i}`, images: 0 });
			largeRecs.push({ items: (i + 3) * 2, commit: null, text: `regular ${i}`, time: i + 4 });
		}
		writeFileSync(join(largeSession.dir, "log", "journal.jsonl"), largeRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
		writeJson(join(largeSession.dir, "messages.json"), largeRecs);
		const largePairs = Array.from(
			renderSessionExport({ homeDir, sessionId: largeSession.id, format: "html" }).content.matchAll(
				/<div class="you">([^<]*)<\/div>((?:<img[^>]*>)*)/g,
			),
			(m) => [m[1], [...m[2].matchAll(/alt="([^"]+)"/g)].map((x) => x[1])],
		).slice(0, 3);
		assert.deepEqual(largePairs, [
			["same", []],
			["same", []],
			["local PNG", ["0001.png"]],
		]);

		// Excess trailing messages.json records (e.g. 16 MiB journal cap) keep 0001.png on turn 2 on both sides of 2M cells and on greedy fallback.
		for (const { users: userCount, forceGreedy } of [
			{ users: 1400, forceGreedy: false },
			{ users: 1415, forceGreedy: false },
			{ users: 1420, forceGreedy: true },
		]) {
			const trunc = createSession({ cwd: project, homeDir, interactive: true });
			mkdirSync(join(trunc.dir, "images"), { recursive: true });
			writeFileSync(join(trunc.dir, "images", "0001.png"), secondPng);
			mkdirSync(join(trunc.dir, "log"), { recursive: true });
			const tRows = [
				{ ts: 1, turn: 1, kind: "user", text: "remote pic", images: 1 },
				{ ts: 2, turn: 2, kind: "user", text: "local pic", images: 1 },
			];
			const tRecs = [
				{ items: 0, commit: null, text: "remote pic", time: 1 },
				{ items: 2, commit: null, text: "local pic", time: 2, pictures: ["0001.png"] },
			];
			for (let i = 2; i < userCount; i++) {
				tRows.push({ ts: i + 1, turn: i + 1, kind: "user", text: forceGreedy && i === 10 ? "cli unrecorded" : `t${i}`, images: 0 });
				tRecs.push({ items: i * 2, commit: null, text: `t${i}`, time: i + 1 });
			}
			tRecs.push({ items: userCount * 2, commit: null, text: "truncated trailing", time: userCount + 1 });
			writeFileSync(join(trunc.dir, "log", "journal.jsonl"), tRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
			writeJson(join(trunc.dir, "messages.json"), tRecs);
			const tPairs = Array.from(
				renderSessionExport({ homeDir, sessionId: trunc.id, format: "html" }).content.matchAll(
					/<div class="you">([^<]*)<\/div>((?:<img[^>]*>)*)/g,
				),
				(m) => [m[1], [...m[2].matchAll(/alt="([^"]+)"/g)].map((x) => x[1])],
			).slice(0, 2);
			assert.deepEqual(
				tPairs,
				[
					["remote pic", []],
					["local pic", ["0001.png"]],
				],
				`users=${userCount} forceGreedy=${forceGreedy}`,
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
