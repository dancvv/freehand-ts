import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	inspectWorkspaceInstructions,
	listWorkspaceDirectory,
	previewWorkspaceFile,
	readSessionConfig,
	readWorkspaceRule,
	saveWorkspaceRule,
	searchWorkspaceFiles,
	setFolderTrust,
	type InstructionScope,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "freehand-project-files-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const homeDir = join(root, "home");
	mkdirSync(cwd);
	mkdirSync(homeDir);
	return { root, cwd, homeDir };
}

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
		{ cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

test("plain directory browsing preserves duplicate filenames and Unicode path punctuation", async (t) => {
	const { cwd } = fixture(t);
	const file = process.platform === "win32" ? "项目/计划 #1 [draft].md" : "项目/计划 #1 ?.md";
	mkdirSync(join(cwd, "项目"));
	mkdirSync(join(cwd, "other"));
	mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
	writeFileSync(join(cwd, file), "路线 🧭\n");
	writeFileSync(join(cwd, "other", basename(file)), "different content");
	writeFileSync(join(cwd, "other", "payload.bin"), Buffer.from([0, 1, 2]));
	writeFileSync(join(cwd, ".github", "workflows", "test.yml"), "name: Test\n");
	assert.deepEqual(new Set((await listWorkspaceDirectory(cwd, "")).entries.map((entry) => entry.path)),
		new Set([".github", "other", "项目"]));
	assert.deepEqual(await listWorkspaceDirectory(cwd, "项目"), {
		entries: [{ kind: "file", path: file }], truncated: false,
	});
	assert.deepEqual(new Set((await searchWorkspaceFiles(cwd, "计划")).entries.map((entry) => entry.path)),
		new Set([file, `other/${basename(file)}`]));
	assert.deepEqual((await searchWorkspaceFiles(cwd, `other/${basename(file)}`)).entries,
		[{ kind: "file", path: `other/${basename(file)}` }]);
	assert.deepEqual(await previewWorkspaceFile(cwd, file), { kind: "text", text: "路线 🧭\n" });
	assert.deepEqual((await searchWorkspaceFiles(cwd, ".github/workflows")).entries,
		[{ kind: "file", path: ".github/workflows/test.yml" }]);
	assert.deepEqual((await searchWorkspaceFiles(cwd, "payload.bin")).entries,
		[{ kind: "file", path: "other/payload.bin" }]);
	await assert.rejects(previewWorkspaceFile(cwd, "other/payload.bin"));
});

test("linked worktree and nested project browsing use their own current directory", async (t) => {
	const { root, cwd, homeDir } = fixture(t);
	const worktree = join(root, "topic", "project");
	mkdirSync(join(root, "topic"));
	git(cwd, "init", "-q");
	mkdirSync(join(cwd, "src"));
	writeFileSync(join(cwd, "src", "same.md"), "main");
	git(cwd, "add", "src/same.md");
	git(cwd, "commit", "-qm", "Fixture");
	git(cwd, "worktree", "add", "-qb", "topic", worktree);
	writeFileSync(join(worktree, "src", "same.md"), "linked");
	writeFileSync(join(worktree, "untracked.txt"), "available now");
	assert.deepEqual(await previewWorkspaceFile(cwd, "src/same.md"), { kind: "text", text: "main" });
	assert.deepEqual(await previewWorkspaceFile(worktree, "src/same.md"), { kind: "text", text: "linked" });
	assert.deepEqual((await searchWorkspaceFiles(worktree, "untracked")).entries,
		[{ kind: "file", path: "untracked.txt" }]);
	assert.deepEqual((await searchWorkspaceFiles(join(worktree, "src"), "same")).entries,
		[{ kind: "file", path: "same.md" }]);
	assert.deepEqual((await searchWorkspaceFiles(join(worktree, "src"), "untracked")).entries, []);
	assert.deepEqual((await searchWorkspaceFiles(cwd, "HEAD")).entries, []);
	assert.ok(!(await listWorkspaceDirectory(worktree, "")).entries.some((entry) => entry.path === ".git"));
	await assert.rejects(listWorkspaceDirectory(cwd, ".git"));

	await setFolderTrust(cwd, true, homeDir);
	await setFolderTrust(worktree, true, homeDir);
	const scope = { cwd: worktree, homeDir, projectEnabled: true };
	const draft = await readWorkspaceRule(scope);
	await saveWorkspaceRule(scope, draft, "Only in the worktree");
	assert.equal(existsSync(join(cwd, "AGENTS.md")), false);
	assert.equal(readFileSync(join(worktree, "AGENTS.md"), "utf8"), "Only in the worktree");
});

test("workspace I/O rejects path escapes and links and bounds previews", async (t) => {
	const { root, cwd } = fixture(t);
	const outside = join(root, "project-outside");
	mkdirSync(outside);
	const secret = join(outside, "secret.txt");
	writeFileSync(secret, "secret");
	if (process.platform !== "win32") {
		symlinkSync(outside, join(cwd, "dir-link"));
		symlinkSync(secret, join(cwd, "file-link.txt"));
	}
	linkSync(secret, join(cwd, "hardlink.txt"));
	writeFileSync(join(cwd, "large.txt"), "x".repeat(128 * 1024 + 1));
	writeFileSync(join(cwd, "invalid.txt"), Buffer.from([0xff, 0xfe]));
	writeFileSync(join(cwd, "nul.txt"), Buffer.from([0x61, 0, 0x62]));
	writeFileSync(join(cwd, "forged.png"), "wrong format");
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	writeFileSync(join(cwd, "real.png"), Buffer.from(png, "base64"));
	assert.deepEqual(await previewWorkspaceFile(cwd, "real.png"), { kind: "image", dataUrl: `data:image/png;base64,${png}` });
	for (const path of [secret, "../project-outside/secret.txt", "..\\project-outside\\secret.txt", "dir-link/secret.txt",
		"file-link.txt", "hardlink.txt", "large.txt", "invalid.txt", "nul.txt", "forged.png"]) {
		await assert.rejects(previewWorkspaceFile(cwd, path), path);
	}
	assert.deepEqual((await searchWorkspaceFiles(cwd, "secret")).entries, []);
	await assert.rejects(listWorkspaceDirectory(cwd, "dir-link"));
	await assert.rejects(listWorkspaceDirectory(cwd, "../project-outside"));
	await assert.rejects(listWorkspaceDirectory("", ""));
	await assert.rejects(listWorkspaceDirectory(join(root, "absent"), ""));
});

test("file results report truncation when the result cap is reached", async (t) => {
	const { cwd } = fixture(t);
	const count = 1_500;
	for (let index = 0; index < count; index += 1) writeFileSync(join(cwd, `report-${index}.txt`), "");
	for (const result of [await listWorkspaceDirectory(cwd, ""), await searchWorkspaceFiles(cwd, "report-")]) {
		assert.equal(result.truncated, true);
		assert.ok(result.entries.length > 0 && result.entries.length < count);
		assert.equal(new Set(result.entries.map((entry) => entry.path)).size, result.entries.length);
	}
	assert.deepEqual(await searchWorkspaceFiles(cwd, "not-found"), { entries: [], truncated: false });
});

test("quick search reaches source files past large dependency folders that remain browsable", async (t) => {
	const { cwd } = fixture(t);
	const dependencies = join(cwd, "node_modules");
	const src = join(cwd, "app", "user", "src");
	mkdirSync(join(dependencies, "small"), { recursive: true });
	mkdirSync(src, { recursive: true });
	for (let index = 0; index < 10_050; index += 1) writeFileSync(join(dependencies, `dependency-${index}.js`), "");
	writeFileSync(join(dependencies, "needle.md"), "dependency match");
	writeFileSync(join(dependencies, "small", "needle.md"), "explicitly selected dependency match");
	writeFileSync(join(src, "needle.md"), "workspace match");
	assert.deepEqual((await searchWorkspaceFiles(cwd, "needle.md")).entries,
		[{ kind: "file", path: "app/user/src/needle.md" }]);
	assert.ok((await listWorkspaceDirectory(cwd, "")).entries.some((entry) => entry.path === "node_modules"));
	assert.ok((await listWorkspaceDirectory(cwd, "node_modules")).entries.length > 0);
	assert.deepEqual((await searchWorkspaceFiles(join(dependencies, "small"), "needle.md")).entries,
		[{ kind: "file", path: "needle.md" }]);
});

test("instruction sources honor project policy, same-level rule preference, and skill overrides", async (t) => {
	const { cwd, homeDir } = fixture(t);
	git(cwd, "init", "-q");
	const nested = join(cwd, "nested");
	mkdirSync(nested);
	writeFileSync(join(homeDir, "AGENTS.md"), "User rule");
	writeFileSync(join(cwd, "AGENTS.md"), "Ancestor rule");
	writeFileSync(join(cwd, "CLAUDE.md"), "Shadowed ancestor rule");
	writeFileSync(join(nested, "CLAUDE.md"), "Local fallback rule");
	const globalSkill = join(homeDir, "skills", "shared", "SKILL.md");
	const localSkill = join(nested, ".agents", "skills", "shared", "SKILL.md");
	for (const [file, detail] of [[globalSkill, "Global shared skill"], [localSkill, "Local shared skill"]] as const) {
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, `---\nname: shared\ndescription: ${detail}\n---\nFull private skill instructions`);
	}
	const scope: InstructionScope = { cwd: nested, homeDir, projectEnabled: true };
	await assert.rejects(readWorkspaceRule(scope));
	const retainedPolicy = await inspectWorkspaceInstructions(scope);
	assert.ok(retainedPolicy.some((entry) => entry.kind === "project" && entry.eligible));
	await setFolderTrust(cwd, true, homeDir);
	const enabled = await inspectWorkspaceInstructions(scope);
	const disabled = await inspectWorkspaceInstructions({ ...scope, projectEnabled: false });
	assert.ok(enabled.some((entry) => entry.kind === "user" && entry.eligible));
	assert.ok(disabled.some((entry) => entry.kind === "user" && entry.eligible));
	assert.deepEqual(enabled.filter((entry) => entry.kind === "project" && entry.eligible).map((entry) => entry.name),
		["AGENTS.md", "CLAUDE.md"]);
	assert.equal(disabled.filter((entry) => entry.kind === "project").length, enabled.filter((entry) => entry.kind === "project").length);
	assert.ok(disabled.some((entry) => entry.kind === "project" && !entry.eligible));
	assert.ok(!disabled.some((entry) => entry.kind === "project" && entry.eligible));
	assert.match(enabled.find((entry) => entry.kind === "skill" && entry.eligible)?.detail ?? "", /Local shared skill/);
	assert.match(disabled.find((entry) => entry.kind === "skill" && entry.eligible)?.detail ?? "", /Global shared skill/);
	assert.ok(!JSON.stringify(enabled).includes("Full private skill instructions"));
	assert.equal((await readWorkspaceRule(scope)).text, "Local fallback rule");
	await assert.rejects(readWorkspaceRule({ ...scope, projectEnabled: false }));
});

test("disabled project skill candidates expose filesystem names without parsing private frontmatter", async (t) => {
	const { root, cwd, homeDir } = fixture(t);
	const skills = join(cwd, ".agents", "skills");
	mkdirSync(join(skills, "local-candidate"), { recursive: true });
	writeFileSync(join(skills, "local-candidate", "SKILL.md"), "---\nname: configured-name\ndescription: private metadata\n---\n");
	if (process.platform !== "win32") {
		const outside = join(root, "private-skill.md");
		writeFileSync(outside, "---\nname: outside-private-name\ndescription: outside secret metadata\n---\n");
		mkdirSync(join(skills, "linked-candidate"));
		symlinkSync(outside, join(skills, "linked-candidate", "SKILL.md"));
	}
	await setFolderTrust(cwd, true, homeDir);
	const scope = { cwd, homeDir, projectEnabled: false };
	const disabled = await inspectWorkspaceInstructions(scope);
	assert.ok(disabled.some((entry) => entry.name === "local-candidate" && !entry.eligible));
	assert.doesNotMatch(JSON.stringify(disabled), /configured-name|private metadata|outside-private-name|outside secret metadata/);
	const enabled = await inspectWorkspaceInstructions({ ...scope, projectEnabled: true });
	assert.ok(enabled.some((entry) => entry.name === "configured-name" && entry.eligible));
	assert.doesNotMatch(JSON.stringify(enabled), /outside-private-name|outside secret metadata/);
});

test("rule saves preserve fallback choice, concurrent changes, and trusted cwd", async (t) => {
	const { root, cwd, homeDir } = fixture(t);
	const scope = { cwd, homeDir, projectEnabled: true };
	const agents = join(cwd, "AGENTS.md");
	const claude = join(cwd, "CLAUDE.md");
	writeFileSync(claude, "fallback rule");
	await setFolderTrust(cwd, true, homeDir);
	const fallback = await readWorkspaceRule(scope);
	assert.equal(fallback.name, "CLAUDE.md");
	await saveWorkspaceRule(scope, fallback, "修改 fallback");
	assert.equal(existsSync(agents), false);
	assert.equal(readFileSync(claude, "utf8"), "修改 fallback");

	const old = await readWorkspaceRule(scope);
	writeFileSync(agents, "primary");
	await assert.rejects(saveWorkspaceRule(scope, old, "would edit former fallback"));
	const primary = await readWorkspaceRule(scope);
	assert.equal(primary.name, "AGENTS.md");
	writeFileSync(agents, "another");
	await assert.rejects(saveWorkspaceRule(scope, primary, "would overwrite external edit"));
	assert.equal(readFileSync(agents, "utf8"), "another");
	const beforeReplace = await readWorkspaceRule(scope);
	writeFileSync(join(cwd, "replacement"), beforeReplace.text);
	renameSync(join(cwd, "replacement"), agents);
	await assert.rejects(saveWorkspaceRule(scope, beforeReplace, "would overwrite replacement inode"));
	const current = await readWorkspaceRule(scope);
	const concurrent = await Promise.allSettled([
		saveWorkspaceRule(scope, current, "first mutation"), saveWorkspaceRule(scope, current, "second mutation"),
	]);
	assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
	const beforeRevocation = await readWorkspaceRule(scope);
	await setFolderTrust(cwd, false, homeDir);
	await assert.rejects(saveWorkspaceRule(scope, beforeRevocation, "permission revoked"));

	const scratch = join(homeDir, "workspaces", "scratch-session");
	mkdirSync(scratch, { recursive: true });
	await setFolderTrust(scratch, true, homeDir);
	await assert.rejects(readWorkspaceRule({ ...scope, cwd: scratch }));
	assert.ok(!existsSync(join(scratch, "AGENTS.md")));

	const externalRule = join(root, "external.md");
	writeFileSync(externalRule, "external");
	await setFolderTrust(cwd, true, homeDir);
	rmSync(agents);
	linkSync(externalRule, agents);
	await assert.rejects(readWorkspaceRule(scope));
	await assert.rejects(saveWorkspaceRule(scope, current, "would change external rule"));
	rmSync(agents);
	if (process.platform !== "win32") {
		symlinkSync(externalRule, agents);
		await assert.rejects(readWorkspaceRule(scope));
		await assert.rejects(saveWorkspaceRule(scope, current, "would change linked rule"));
	}
	assert.equal(readFileSync(externalRule, "utf8"), "external");
});

test("new rule creation refuses a newly appeared fallback and only creates AGENTS.md", async (t) => {
	const { cwd, homeDir } = fixture(t);
	const scope = { cwd, homeDir, projectEnabled: true };
	await setFolderTrust(cwd, true, homeDir);
	const none = await readWorkspaceRule(scope);
	assert.deepEqual(none, { name: "AGENTS.md", text: "", version: null });
	const claude = join(cwd, "CLAUDE.md");
	writeFileSync(claude, "existing fallback");
	await assert.rejects(saveWorkspaceRule(scope, none, "would shadow fallback"));
	assert.equal(existsSync(join(cwd, "AGENTS.md")), false);
	rmSync(claude);
	await assert.rejects(saveWorkspaceRule(scope, { name: "CLAUDE.md", version: null }, "unsupported creation"));
	const proposed = ["Use 中文\n", "Use English\n"];
	const attempts = await Promise.allSettled(proposed.map((text) => saveWorkspaceRule(scope, none, text)));
	assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
	const created = await readWorkspaceRule(scope);
	assert.equal(created.name, "AGENTS.md");
	assert.ok(proposed.includes(created.text));
	assert.ok(created.version);
	await assert.rejects(saveWorkspaceRule(scope, none, "would replace created rule"));
	await assert.rejects(saveWorkspaceRule(scope, created, "bad\0text"));
	await assert.rejects(saveWorkspaceRule(scope, created, "界".repeat(512 * 1024)));
	assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), created.text);
	assert.deepEqual((await listWorkspaceDirectory(cwd, "")).entries, [{ kind: "file", path: "AGENTS.md" }]);
	writeFileSync(join(cwd, "AGENTS.md"), Buffer.from([0xff]));
	await assert.rejects(readWorkspaceRule(scope));
});

test("existing rule edits preserve a UTF-8 signature and never shadow a filename occupied by a directory", async (t) => {
	const { cwd, homeDir } = fixture(t);
	const scope = { cwd, homeDir, projectEnabled: true };
	await setFolderTrust(cwd, true, homeDir);
	const agents = join(cwd, "AGENTS.md");
	const claude = join(cwd, "CLAUDE.md");
	mkdirSync(agents);
	await assert.rejects(readWorkspaceRule(scope));
	writeFileSync(claude, "\uFEFFExisting instructions\n", { mode: 0o640 });
	const originalMode = statSync(claude).mode & 0o777;
	const rule = await readWorkspaceRule(scope);
	assert.equal(rule.name, "CLAUDE.md");
	await saveWorkspaceRule(scope, rule, `${rule.text}Another instruction\n`);
	assert.equal(readFileSync(claude, "utf8"), "\uFEFFExisting instructions\nAnother instruction\n");
	assert.equal(statSync(claude).mode & 0o777, originalMode);
});

test("browsing sends no provider data and the native session only injects current rules into its first turn", async (t) => {
	const { cwd, homeDir } = fixture(t);
	const requests: string[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => { body += chunk; });
		request.on("end", () => {
			requests.push(body);
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", model: "gpt-6.1-sol",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
			} })}\n\n`);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const apiBase = `http://127.0.0.1:${address.port}`;
	await setFolderTrust(cwd, true, homeDir);
	writeFileSync(join(cwd, "AGENTS.md"), "First workspace rule.");
	writeFileSync(join(cwd, "private.md"), "PRIVATE_BROWSED_CONTENT");
	const session = FreehandSession.open({ cwd, homeDir, sandbox: "host", overrides: { api_base: apiBase, auth: "none" } });
	const scope = { cwd, homeDir, projectEnabled: readSessionConfig(session.sessionDir)["project_instructions"] === true };
	await inspectWorkspaceInstructions(scope);
	await previewWorkspaceFile(cwd, "private.md");
	assert.equal(requests.length, 0);
	assert.equal((await session.submit("First task.")).status, "replied");
	assert.match(requests[0] ?? "", /First workspace rule/);
	assert.doesNotMatch(requests[0] ?? "", /PRIVATE_BROWSED_CONTENT/);
	const draft = await readWorkspaceRule(scope);
	await saveWorkspaceRule(scope, draft, "New current disk rule.");
	const resumed = FreehandSession.open({ sessionDir: session.sessionDir, homeDir, sandbox: "host" });
	assert.equal((await resumed.submit("Second task.")).status, "replied");
	assert.equal(requests.length, 2);
	assert.doesNotMatch(requests[1] ?? "", /New current disk rule|PRIVATE_BROWSED_CONTENT/);
});
