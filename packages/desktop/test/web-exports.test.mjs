import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession } from "@freehandts/host";
import { saveDraft } from "../dist/composer-store.js";
import { renderSessionExport } from "../dist/session-library-core.js";
import { registerSessionLibrary } from "../dist/session-library-main.js";
import { startWebServer } from "../dist/web-server.js";
import { registerWorkspaceData } from "../dist/workspace-data-main.js";

function rawHttp(port, method, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const buf = Buffer.concat(chunks);
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					bytes: buf,
					text: buf.toString("utf8"),
				});
			});
		});
		req.on("error", reject);
		req.end();
	});
}

test("web export endpoints enforce auth/validation and serve byte-exact HTML, Markdown, and drafts attachments", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-web-exports-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const stateFile = join(root, "web-workspace.json");
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });

	await writeFile(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol",
		api_base: "http://127.0.0.1:1/v1",
		auth: "none",
		sandbox: "host",
	}));

	const created = createSession({ cwd: project, homeDir: home, surface: "graphical", sandbox: "host" });
	await writeFile(
		join(created.dir, "transcript.json"),
		JSON.stringify({
			items: [
				{ role: "user", content: [{ type: "input_text", text: "Export test prompt with <script>alert(1)</script>" }] },
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Export test answer **bold**." }] },
			],
		}),
	);
	await writeFile(
		join(created.dir, "messages.json"),
		JSON.stringify([
			{ role: "user", text: "Export test prompt with <script>alert(1)</script>" },
			{ role: "assistant", text: "Export test answer **bold**." },
		]),
	);
	await saveDraft(created.dir, 0, { text: "Saved browser draft for export", images: [], comments: [] }, home, "main");

	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	let webServer = null;
	t.after(async () => {
		await webServer?.close();
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		await rm(root, { recursive: true, force: true });
	});

	webServer = await startWebServer({ port: 0, host: "127.0.0.1", projectDir: project, stateFile });
	const authHeaders = {
		Authorization: `Bearer ${webServer.token}`,
		"X-Freehand-Window-Id": "win_export_1234",
	};

	// Unauthenticated & cross-origin & bad host rejected
	assert.equal(
		(await rawHttp(webServer.port, "GET", `/api/session-export?sessionId=${created.id}&format=html`)).status,
		401,
	);
	assert.equal((await rawHttp(webServer.port, "GET", "/api/drafts-export")).status, 401);
	assert.equal(
		(await rawHttp(webServer.port, "GET", `/api/session-export?sessionId=${created.id}&format=html`, {
			...authHeaders,
			Origin: "https://evil.example",
		})).status,
		403,
	);
	assert.equal(
		(await rawHttp(webServer.port, "GET", "/api/drafts-export", {
			...authHeaders,
			Origin: "https://evil.example",
		})).status,
		403,
	);
	assert.equal(
		(await rawHttp(webServer.port, "GET", "/api/drafts-export", {
			...authHeaders,
			Host: "evil.example:80",
		})).status,
		403,
	);

	// Traversal / arbitrary paths / invalid format rejected
	for (const badId of ["../config.json", "/etc/passwd", "nonexistent_session_xyz", ""]) {
		const r = await rawHttp(
			webServer.port,
			"GET",
			`/api/session-export?sessionId=${encodeURIComponent(badId)}&format=md`,
			authHeaders,
		);
		assert.equal(r.status, 400, `Expected 400 for sessionId=${badId}`);
	}
	for (const badFmt of ["js", "txt", "json", ""]) {
		const r = await rawHttp(
			webServer.port,
			"GET",
			`/api/session-export?sessionId=${encodeURIComponent(created.id)}&format=${encodeURIComponent(badFmt)}`,
			authHeaders,
		);
		assert.equal(r.status, 400, `Expected 400 for format=${badFmt}`);
	}

	// HTML export matches renderSessionExport byte-for-byte with attachment/nosniff/no-store/sandbox headers
	const expectedHtml = renderSessionExport({ homeDir: home, sessionId: created.id, format: "html" });
	const htmlRes = await rawHttp(
		webServer.port,
		"GET",
		`/api/session-export?sessionId=${encodeURIComponent(created.id)}&format=html&windowId=win_export_1234`,
		authHeaders,
	);
	assert.equal(htmlRes.status, 200);
	assert.match(String(htmlRes.headers["content-type"]), /^text\/html;/);
	assert.match(String(htmlRes.headers["content-disposition"]), /^attachment; filename="/);
	assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");
	assert.equal(htmlRes.headers["cache-control"], "no-store");
	assert.equal(htmlRes.headers["content-security-policy"], "sandbox");
	assert.equal(decodeURIComponent(String(htmlRes.headers["x-freehand-export-filename"])), expectedHtml.defaultFilename);
	assert.equal(htmlRes.text, expectedHtml.content);

	// Markdown export matches renderSessionExport byte-for-byte
	const expectedMd = renderSessionExport({ homeDir: home, sessionId: created.id, format: "md" });
	const mdRes = await rawHttp(
		webServer.port,
		"GET",
		`/api/session-export?sessionId=${encodeURIComponent(created.id)}&format=md&windowId=win_export_1234`,
		authHeaders,
	);
	assert.equal(mdRes.status, 200);
	assert.match(String(mdRes.headers["content-type"]), /^text\/markdown;/);
	assert.match(String(mdRes.headers["content-disposition"]), /^attachment; filename="/);
	assert.equal(mdRes.headers["x-content-type-options"], "nosniff");
	assert.equal(mdRes.headers["cache-control"], "no-store");
	assert.equal(decodeURIComponent(String(mdRes.headers["x-freehand-export-filename"])), expectedMd.defaultFilename);
	assert.equal(mdRes.text, expectedMd.content);
	assert.ok(mdRes.text.includes("Export test answer **bold**."));

	// Drafts export returns valid JSON bundle containing saved draft
	const draftsRes = await rawHttp(
		webServer.port,
		"GET",
		"/api/drafts-export?windowId=win_export_1234",
		authHeaders,
	);
	assert.equal(draftsRes.status, 200);
	assert.match(String(draftsRes.headers["content-type"]), /^application\/json;/);
	assert.match(String(draftsRes.headers["content-disposition"]), /^attachment; filename="freehandts-drafts-\d{4}-\d{2}-\d{2}\.json"/);
	assert.equal(draftsRes.headers["x-content-type-options"], "nosniff");
	assert.equal(draftsRes.headers["cache-control"], "no-store");
	assert.equal(draftsRes.headers["x-freehand-drafts-count"], "1");
	assert.equal(draftsRes.headers["x-freehand-unreadable-count"], "0");
	const bundle = JSON.parse(draftsRes.text);
	assert.equal(bundle.formatVersion, 1);
	assert.equal(bundle.drafts.length, 1);
	assert.equal(bundle.drafts[0].text, "Saved browser draft for export");
});

test("Electron native save-dialog paths remain intact and accurately report saved vs canceled", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-electron-export-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const outDir = join(root, "out");
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	await mkdir(outDir, { recursive: true });

	const created = createSession({ cwd: project, homeDir: home, surface: "graphical", sandbox: "host" });
	await saveDraft(created.dir, 0, { text: "Native dialog draft", images: [], comments: [] }, home, "main");

	const handlers = new Map();
	let nextSavePath = null;
	registerSessionLibrary({
		handle: (channel, fn) => handlers.set(channel, fn),
		host: {
			saveFile: async () => nextSavePath,
			context: () => ({
				homeDir: home,
				registeredProjects: [project],
				openSessionIds: [created.id],
				activeSessionId: created.id,
				runningSessionIds: [],
			}),
			isRunning: () => false,
			hasRunningTerminal: () => false,
			requireEditable: () => {},
			newNoProjectSession: () => { throw new Error("unused"); },
			afterSessionTrashed: () => { throw new Error("unused"); },
			afterSessionRestored: () => { throw new Error("unused"); },
			view: () => { throw new Error("unused"); },
		},
	});
	registerWorkspaceData({
		handle: (channel, fn) => handlers.set(channel, fn),
		host: {
			pickDirectory: async () => null,
			saveFile: async () => nextSavePath,
			openPath: async () => "",
			context: () => ({
				homeDir: home,
				stateFile: join(root, "state.json"),
				appVersion: "0.1.3",
				isSessionRunning: () => false,
				runningSessionsCount: () => 0,
				hasRunningTerminalInDir: () => false,
				runningTerminalsCount: () => 0,
			}),
		},
	});

	const exportSession = handlers.get("freehand:session-library-export");
	const exportDrafts = handlers.get("freehand:workspace-data-export-drafts");

	// Native cancel returns { kind: "canceled" }
	nextSavePath = null;
	assert.deepEqual(await exportSession({ sessionId: created.id, format: "md" }), { kind: "canceled" });
	assert.deepEqual(await exportDrafts(), { kind: "canceled" });

	// Native save writes file and returns { kind: "saved", path, ... }
	const mdDest = join(outDir, "exported.md");
	nextSavePath = mdDest;
	const savedMd = await exportSession({ sessionId: created.id, format: "md" });
	assert.equal(savedMd.kind, "saved");
	assert.equal(savedMd.path, mdDest);
	assert.ok((await readFile(mdDest, "utf8")).includes(created.id));

	const draftsDest = join(outDir, "drafts.json");
	nextSavePath = draftsDest;
	const savedDrafts = await exportDrafts();
	assert.equal(savedDrafts.kind, "saved");
	assert.equal(savedDrafts.path, draftsDest);
	assert.equal(savedDrafts.draftsCount, 1);
	assert.ok((await readFile(draftsDest, "utf8")).includes("Native dialog draft"));
});
