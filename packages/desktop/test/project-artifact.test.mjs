import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	isPathWithinRoot,
	parseDelimitedTable,
	readArtifactExportBytes,
	readArtifactImage,
	readArtifactPreview,
	resolveArtifactFile,
} from "../dist/project-artifact.js";
import { markdownArtifactPath, parseArtifactReference } from "../dist/project-file-path.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVu8AAAAASUVORK5CYII=",
	"base64",
);

const SAMPLE_PDF = Buffer.from(
	"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
	"ascii",
);

test("parseArtifactReference and isPathWithinRoot enforce POSIX, Windows drive, and legitimate UNC canonical bounds", () => {
	// POSIX paths
	assert.deepEqual(parseArtifactReference("./docs/report%20v1.pdf", { platform: "darwin" }), {
		raw: "docs/report v1.pdf",
		absolute: false,
	});
	assert.deepEqual(parseArtifactReference("file:///tmp/chart%201.png", { platform: "darwin" }), {
		raw: "/tmp/chart 1.png",
		absolute: true,
	});
	assert.deepEqual(parseArtifactReference("file://localhost/tmp/out.txt", { platform: "linux" }), {
		raw: "/tmp/out.txt",
		absolute: true,
	});
	for (const rejected of [
		"https://example.invalid/pic.png",
		"http://127.0.0.1:9999/pic.png",
		"javascript:alert(1)",
		"data:image/png;base64,AA",
		"file://remote-host/share/secret.txt",
		"../outside.txt",
		"sub/../../outside.txt",
		".git/config",
		".ssh/id_rsa",
		"notes.txt#anchor",
		"notes.txt?raw=1",
		"//unc/on/posix.txt",
		"bad\x00path.txt",
		"%",
	]) {
		assert.equal(markdownArtifactPath(rejected, "darwin"), null, `expected reject: ${rejected}`);
	}

	// Windows drive and legitimate UNC paths
	assert.deepEqual(parseArtifactReference("C:\\work\\project\\chart.png", { platform: "win32" }), {
		raw: "C:\\work\\project\\chart.png",
		absolute: true,
	});
	assert.deepEqual(parseArtifactReference("file:///C:/work/project/report%201.pdf", { platform: "win32" }), {
		raw: "C:\\work\\project\\report 1.pdf",
		absolute: true,
	});
	assert.deepEqual(parseArtifactReference("\\\\fileserver\\team\\repo\\notes.md", { platform: "win32" }), {
		raw: "\\\\fileserver\\team\\repo\\notes.md",
		absolute: true,
	});
	assert.deepEqual(parseArtifactReference("file://fileserver/team/repo/notes.md", { platform: "win32" }), {
		raw: "\\\\fileserver\\team\\repo\\notes.md",
		absolute: true,
	});
	assert.equal(parseArtifactReference("\\\\fileserver\\team\\..\\other\\secret.txt", { platform: "win32" }), null);

	// Root containment checks (including Windows case-insensitivity and UNC share boundary)
	assert.equal(isPathWithinRoot("C:\\Work\\Project\\sub\\file.md", "c:\\work\\project", "win32"), true);
	assert.equal(isPathWithinRoot("C:\\Work\\Project-other\\file.md", "C:\\Work\\Project", "win32"), false);
	assert.equal(isPathWithinRoot("\\\\FileServer\\Team\\Repo\\out.png", "\\\\fileserver\\team\\repo", "win32"), true);
	assert.equal(isPathWithinRoot("\\\\FileServer\\OtherShare\\out.png", "\\\\fileserver\\team\\repo", "win32"), false);
	assert.equal(isPathWithinRoot("/tmp/work/a.txt", "/tmp/work", "darwin"), true);
	assert.equal(isPathWithinRoot("/tmp/work2/a.txt", "/tmp/work", "darwin"), false);
});

test("readArtifactImage and readArtifactPreview enforce official roots, symlinks, file types, and inert HTML/SVG", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "freehand-artifact-unit-"));
	t.after(() => rm(base, { recursive: true, force: true }));

	const projectA = join(base, "proj-a");
	const projectB = join(base, "proj-b");
	const sessionDir = join(base, "session-a");
	const allowedTemp = join(base, "allowed-temp");
	const unauthorized = join(base, "unauthorized");
	await Promise.all([
		mkdir(join(projectA, ".git"), { recursive: true }),
		mkdir(projectB, { recursive: true }),
		mkdir(join(sessionDir, "log", "outputs"), { recursive: true }),
		mkdir(allowedTemp, { recursive: true }),
		mkdir(unauthorized, { recursive: true }),
	]);

	await Promise.all([
		writeFile(join(projectA, "same.txt"), "Content from Project A"),
		writeFile(join(projectB, "same.txt"), "Content from Project B"),
		writeFile(join(projectA, "notes.md"), "# Heading\n\nParagraph text.\n"),
		writeFile(join(projectA, "report.pdf"), SAMPLE_PDF),
		writeFile(join(projectA, "fake.pdf"), "NOT A PDF"),
		writeFile(join(projectA, "sheet.csv"), 'name,value\n"alpha, 1",42\n"beta ""quoted""",99\n'),
		writeFile(join(projectA, "sheet.tsv"), "col1\tcol2\nfoo\tbar\n"),
		writeFile(join(projectA, "page.html"), "<script>window.__xss = 1;</script><p>Hello</p>"),
		writeFile(join(projectA, "vector.svg"), "<svg onload='window.__xss=2'><circle r='4'/></svg>"),
		writeFile(join(projectA, "chart.png"), TINY_PNG),
		writeFile(join(projectA, "fake.png"), "<svg onload='nope'/>"),
		writeFile(join(projectA, "budget.xlsx"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01])),
		writeFile(join(projectA, "run.sh"), "#!/bin/sh\necho hi\n"),
		writeFile(join(projectA, ".git", "config"), "[core]\n"),
		writeFile(join(sessionDir, "log", "outputs", "t001_c0.txt"), "$ echo ok\nok\n"),
		writeFile(join(allowedTemp, "plot.png"), TINY_PNG),
		writeFile(join(allowedTemp, "summary.txt"), "Temporary output artifact\n"),
		writeFile(join(unauthorized, "secret.txt"), "TOP SECRET"),
		writeFile(join(unauthorized, "secret.png"), TINY_PNG),
	]);
	if (process.platform !== "win32") {
		await chmod(join(projectA, "run.sh"), 0o755);
		await symlink(join(unauthorized, "secret.txt"), join(projectA, "escape-link.txt"));
		await symlink(join(allowedTemp, "summary.txt"), join(projectA, "temp-escape-link.txt"));
	}
	await link(join(unauthorized, "secret.txt"), join(projectA, "hardlink.txt"));

	const rootsA = { cwd: projectA, sessionDir, tempDirs: [allowedTemp] };
	const rootsB = { cwd: projectB, sessionDir, tempDirs: [allowedTemp] };

	// Same-named file resolves strictly to each session's own cwd
	const sameA = await readArtifactPreview("same.txt", rootsA);
	const sameB = await readArtifactPreview("same.txt", rootsB);
	assert.equal(sameA.kind, "text");
	assert.equal(sameA.text, "Content from Project A");
	assert.equal(sameA.rootKind, "project");
	assert.equal(sameB.kind, "text");
	assert.equal(sameB.text, "Content from Project B");

	// Session directory and allowed temp directory outputs are readable via absolute path and file:// URL
	const sessionLog = await readArtifactPreview(join(sessionDir, "log", "outputs", "t001_c0.txt"), rootsA);
	assert.equal(sessionLog.kind, "text");
	assert.equal(sessionLog.rootKind, "session");
	assert.match(sessionLog.text, /echo ok/);

	const tempImg = await readArtifactImage(join(allowedTemp, "plot.png"), rootsA);
	assert.equal(tempImg.kind, "image");
	assert.equal(tempImg.rootKind, "temp");
	assert.equal(tempImg.mime, "image/png");
	assert.ok(tempImg.dataUrl.startsWith("data:image/png;base64,"));

	const fileUrlTemp = await readArtifactPreview(`file://${join(allowedTemp, "summary.txt")}`, rootsA);
	assert.equal(fileUrlTemp.kind, "text");
	assert.equal(fileUrlTemp.rootKind, "temp");
	assert.equal(fileUrlTemp.text, "Temporary output artifact\n");

	// Markdown, PDF, CSV, TSV, inert HTML/SVG, unsupported office doc, fake PDF/PNG
	const md = await readArtifactPreview("notes.md", rootsA);
	assert.equal(md.kind, "markdown");
	assert.match(md.text, /# Heading/);

	const pdf = await readArtifactPreview("report.pdf", rootsA);
	assert.equal(pdf.kind, "pdf");
	assert.equal(pdf.canOpen, true);
	assert.ok(pdf.bytes.byteLength > 20);

	const fakePdf = await readArtifactPreview("fake.pdf", rootsA);
	assert.equal(fakePdf.kind, "unsupported");
	assert.match(fakePdf.reason, /valid PDF/i);

	const csv = await readArtifactPreview("sheet.csv", rootsA);
	assert.equal(csv.kind, "table");
	assert.equal(csv.delimiter, ",");
	assert.equal(csv.truncated, false);
	assert.deepEqual(csv.rows, [
		["name", "value"],
		["alpha, 1", "42"],
		['beta "quoted"', "99"],
	]);

	const tsv = await readArtifactPreview("sheet.tsv", rootsA);
	assert.equal(tsv.kind, "table");
	assert.equal(tsv.delimiter, "\t");
	assert.deepEqual(tsv.rows, [["col1", "col2"], ["foo", "bar"]]);

	const html = await readArtifactPreview("page.html", rootsA);
	assert.equal(html.kind, "text");
	assert.equal(html.sourceOnly, true);
	assert.equal(html.canOpen, false);

	const svg = await readArtifactPreview("vector.svg", rootsA);
	assert.equal(svg.kind, "text");
	assert.equal(svg.sourceOnly, true);

	// SVG and fake PNG must NEVER pass readArtifactImage
	await assert.rejects(readArtifactImage("vector.svg", rootsA), /not a supported raster image/);
	await assert.rejects(readArtifactImage("fake.png", rootsA), /not a supported raster image/);

	const xlsx = await readArtifactPreview("budget.xlsx", rootsA);
	assert.equal(xlsx.kind, "unsupported");
	assert.equal(xlsx.canOpen, true);

	// Executable scripts cannot be opened automatically
	const scriptInfo = await resolveArtifactFile("run.sh", rootsA);
	assert.equal(scriptInfo.canOpen, false);

	// Security rejections: unauthorized root, symlink escapes (including project->temp), hardlink, .git
	await assert.rejects(readArtifactPreview(join(unauthorized, "secret.txt"), rootsA), /outside the session/);
	await assert.rejects(readArtifactImage(join(unauthorized, "secret.png"), rootsA), /outside the session/);
	await assert.rejects(readArtifactPreview(".git/config", rootsA), /valid local file path|unavailable/);
	await assert.rejects(readArtifactPreview("hardlink.txt", rootsA), /unavailable/);
	if (process.platform !== "win32") {
		await assert.rejects(readArtifactPreview("escape-link.txt", rootsA), /outside the session/);
		await assert.rejects(readArtifactPreview("temp-escape-link.txt", rootsA), /outside the session/);
	}

	// Safe export read returns exact bytes for valid artifacts and rejects unauthorized paths
	const exported = await readArtifactExportBytes("report.pdf", rootsA);
	assert.deepEqual(exported.bytes, SAMPLE_PDF);
	await assert.rejects(readArtifactExportBytes(join(unauthorized, "secret.txt"), rootsA), /outside the session/);
});

test("parseDelimitedTable caps rows at 1000 and columns at 100 with truncated flag", () => {
	const wideHeader = Array.from({ length: 120 }, (_, i) => `c${i}`).join(",");
	const manyRows = Array.from({ length: 1005 }, (_, i) => `r${i},v${i}`).join("\n");
	const wide = parseDelimitedTable(wideHeader, ",");
	assert.equal(wide.truncated, true);
	assert.equal(wide.rows[0].length, 100);

	const tall = parseDelimitedTable(manyRows, ",");
	assert.equal(tall.truncated, true);
	assert.equal(tall.rows.length, 1000);
	assert.deepEqual(tall.rows[0], ["r0", "v0"]);
});

test("resolveArtifactFile protects FreeHandTS home inside project, all aliases, private session state, and sibling projects under temp", async (t) => {
	const base = await mkdtemp(join(tmpdir(), "freehand-artifact-scope-"));
	t.after(() => rm(base, { recursive: true, force: true }));

	// Synthetic scenario 1: FREEHANDTS_HOME resides INSIDE the selected project directory
	const nestedProject = join(base, "nested-project");
	const nestedHome = join(nestedProject, ".freehandts-synth");
	const curSession = join(nestedHome, "sessions", "sess-cur");
	const otherSession = join(nestedHome, "sessions", "sess-other");
	const profileDir = join(base, "synth-profile");
	const siblingProjectInTemp = join(base, "sibling-project-in-temp");
	const standaloneTempOut = join(base, "standalone-temp-out");

	await Promise.all([
		mkdir(join(curSession, "log", "outputs"), { recursive: true }),
		mkdir(join(curSession, ".tmp"), { recursive: true }),
		mkdir(join(curSession, ".state"), { recursive: true }),
		mkdir(join(otherSession, "log", "outputs"), { recursive: true }),
		mkdir(profileDir, { recursive: true }),
		mkdir(siblingProjectInTemp, { recursive: true }),
		mkdir(standaloneTempOut, { recursive: true }),
	]);

	await Promise.all([
		writeFile(join(nestedProject, "readme.md"), "# Public project file\n"),
		writeFile(join(nestedHome, "auth.json"), JSON.stringify({ token: "SYNTH_PRIVATE_TOKEN" })),
		writeFile(join(nestedHome, "config.json"), JSON.stringify({ api_key: "SYNTH_KEY" })),
		writeFile(join(curSession, "config.json"), JSON.stringify({ model: "synth" })),
		writeFile(join(curSession, "session.json"), JSON.stringify({ id: "sess-cur" })),
		writeFile(join(curSession, "transcript.json"), JSON.stringify([])),
		writeFile(join(curSession, ".state", "meta.json"), JSON.stringify({ status: "idle" })),
		writeFile(join(curSession, "log", "journal.jsonl"), '{"type":"internal"}\n'),
		writeFile(join(curSession, "log", "outputs", "t001_c0.txt"), "$ echo synth\nsynth\n"),
		writeFile(join(curSession, ".tmp", "plot.png"), TINY_PNG),
		writeFile(join(otherSession, "log", "outputs", "t001_c0.txt"), "OTHER_SESSION_OUTPUT"),
		writeFile(join(profileDir, "workspace.json"), JSON.stringify({ synth: true })),
		writeFile(join(siblingProjectInTemp, "secret.txt"), "SIBLING_PROJECT_SECRET"),
		writeFile(join(standaloneTempOut, "standalone.txt"), "GENUINE_TEMP_ARTIFACT"),
	]);

	if (process.platform !== "win32") {
		await symlink(nestedHome, join(nestedProject, "home-alias"));
		await symlink(nestedHome, join(base, "external-home-alias"));
		await symlink(nestedProject, join(base, "project-alias"));
		await symlink(join(standaloneTempOut, "standalone.txt"), join(nestedProject, "escape-to-temp.txt"));
		await symlink(join(nestedProject, "readme.md"), join(curSession, "log", "outputs", "escape-out.md"));
		await symlink(join(siblingProjectInTemp, "secret.txt"), join(standaloneTempOut, "link-to-sibling.txt"));
	}
	await link(join(nestedHome, "auth.json"), join(standaloneTempOut, "hardlink-auth.txt"));
	await link(join(nestedHome, "auth.json"), join(curSession, "log", "outputs", "hardlink-auth.txt"));

	const roots = {
		cwd: nestedProject,
		sessionDir: curSession,
		homeDir: nestedHome,
		protectedPaths: [profileDir],
		otherProjectDirs: [nestedProject, siblingProjectInTemp],
		otherSessionDirs: [otherSession],
		tempDirs: [base],
	};

	// Ordinary project file and genuine standalone temp artifact remain allowed
	const readme = await readArtifactPreview("readme.md", roots);
	assert.equal(readme.kind, "markdown");
	assert.equal(readme.rootKind, "project");

	const tempOut = await readArtifactPreview(join(standaloneTempOut, "standalone.txt"), roots);
	assert.equal(tempOut.kind, "text");
	assert.equal(tempOut.rootKind, "temp");
	assert.equal(tempOut.text, "GENUINE_TEMP_ARTIFACT");

	// Explicit artifacts of the CURRENT session remain allowed even though homeDir is protected
	const curOut = await readArtifactPreview(join(curSession, "log", "outputs", "t001_c0.txt"), roots);
	assert.equal(curOut.kind, "text");
	assert.equal(curOut.rootKind, "session");
	assert.match(curOut.text, /echo synth/);

	const curTmpImg = await readArtifactImage(join(curSession, ".tmp", "plot.png"), roots);
	assert.equal(curTmpImg.kind, "image");
	assert.equal(curTmpImg.rootKind, "session");

	// FreeHandTS home inside project must NEVER be classified as project or temp across any root/alias
	for (const blocked of [
		".freehandts-synth/auth.json",
		".freehandts-synth/config.json",
		join(nestedHome, "auth.json"),
		`file://${join(nestedHome, "auth.json")}`,
		join(nestedHome, "config.json"),
		// Private files inside current session directory
		".freehandts-synth/sessions/sess-cur/config.json",
		join(curSession, "config.json"),
		join(curSession, "session.json"),
		join(curSession, "transcript.json"),
		join(curSession, ".state", "meta.json"),
		join(curSession, "log", "journal.jsonl"),
		// Other session's artifacts (even explicit outputs)
		".freehandts-synth/sessions/sess-other/log/outputs/t001_c0.txt",
		join(otherSession, "log", "outputs", "t001_c0.txt"),
		// Protected profile dir inside temp
		join(profileDir, "workspace.json"),
		// Other registered project living under tempDirs must NEVER be readable via temp fallback
		join(siblingProjectInTemp, "secret.txt"),
		`file://${join(siblingProjectInTemp, "secret.txt")}`,
		// Hardlinks into temp or session outputs
		join(standaloneTempOut, "hardlink-auth.txt"),
		join(curSession, "log", "outputs", "hardlink-auth.txt"),
	]) {
		await assert.rejects(
			readArtifactPreview(blocked, roots),
			/outside the session|unavailable|valid local file path/,
			`expected blocked path: ${blocked}`,
		);
	}

	if (process.platform !== "win32") {
		for (const aliasBlocked of [
			"home-alias/auth.json",
			join(nestedProject, "home-alias", "auth.json"),
			join(base, "external-home-alias", "auth.json"),
			join(base, "project-alias", "escape-to-temp.txt"),
			join(curSession, "log", "outputs", "escape-out.md"),
			join(standaloneTempOut, "link-to-sibling.txt"),
		]) {
			await assert.rejects(
				readArtifactPreview(aliasBlocked, roots),
				/outside the session|unavailable/,
				`expected alias blocked path: ${aliasBlocked}`,
			);
		}
	}
});
