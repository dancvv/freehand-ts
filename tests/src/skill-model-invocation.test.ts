import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { isJsonObject } from "@freehandts/core";
import {
	buildContextBlock,
	discoverSkills,
	discoverSlashCommands,
	expandSlashCommand,
	inspectWorkspaceInstructions,
	isModelInvocationEnabled,
	setFolderTrust,
} from "@freehandts/host";
import { runCli } from "@freehandts/cli";

function fixture(t: TestContext): { readonly root: string; readonly homeDir: string; readonly cwd: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fh-skills-200-")));
	const homeDir = join(root, "home");
	const cwd = join(root, "repo");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, homeDir, cwd };
}

function writeSkill(rootDir: string, dirName: string, frontMatter: string, body = "# body\n"): string {
	const dir = join(rootDir, dirName);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(file, `---\n${frontMatter}\n---\n${body}`, "utf8");
	return file;
}

async function mockResponsesApi(t: TestContext): Promise<{ readonly url: string; readonly bodies: Record<string, unknown>[] }> {
	const bodies: Record<string, unknown>[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (isJsonObject(parsed)) bodies.push(parsed);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `resp_${bodies.length}`,
				model: "fixture",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
				usage: { input_tokens: 10, output_tokens: 5 },
			}),
		);
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	return { url: `http://127.0.0.1:${addr.port}/v1`, bodies };
}

test("isModelInvocationEnabled parses true/yes/1 with case, quotes, and inline comments (#200)", () => {
	for (const disabled of ["true", "TRUE", "True", "yes", "YES", "1", '"1"', "'true'", "true # manual only", '"true" # comment', "'yes' # manual"]) {
		assert.equal(isModelInvocationEnabled(disabled), false, `expected disabled for ${JSON.stringify(disabled)}`);
	}
	for (const enabled of [undefined, "", "false", "FALSE", "no", "0", "false # true", "# true"]) {
		assert.equal(isModelInvocationEnabled(enabled), true, `expected enabled for ${JSON.stringify(enabled)}`);
	}
});

test("disable-model-invocation keeps skill out of model context while keeping slash menu and CLI expansion (#200)", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const userSkills = join(homeDir, "skills");
	const manualPath = writeSkill(
		userSkills,
		"manual-skill",
		"name: manual-skill\ndescription: only run by hand\ndisable-model-invocation: true # comment",
	);
	writeSkill(userSkills, "normal-skill", "name: normal-skill\ndescription: for the model");
	writeSkill(userSkills, "s-yes", "description: yes variant\ndisable-model-invocation: yes");
	writeSkill(userSkills, "s-upper", "description: upper variant\ndisable-model-invocation: TRUE");
	writeSkill(userSkills, "s-one", 'description: quoted one variant\ndisable-model-invocation: "1"');

	const block = buildContextBlock(cwd, { project: false, homeDir });
	assert.ok(block.includes("normal-skill"));
	for (const hidden of ["manual-skill", "only run by hand", "s-yes", "s-upper", "s-one"]) {
		assert.equal(block.includes(hidden), false, `${hidden} leaked into <skills> context block`);
	}

	// All manual skills stay available as slash commands and expand properly.
	const commands = discoverSlashCommands({ cwd, project: false, homeDir });
	const names = commands.map((c) => c.name);
	for (const expected of ["manual-skill", "normal-skill", "s-yes", "s-upper", "s-one"]) {
		assert.ok(names.includes(expected), `${expected} missing from slash commands`);
	}
	const expanded = expandSlashCommand({ cwd, text: "/manual-skill extra args", project: false, homeDir });
	assert.ok(expanded && expanded.includes(manualPath) && expanded.includes("extra args"));

	// Real CLI headless `-p "/manual-skill run now"`: omits manual-skill from <skills>, still expands /manual-skill!
	const api = await mockResponsesApi(t);
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	let errText = "";
	stderr.on("data", (c: Buffer) => {
		errText += c.toString("utf8");
	});
	const rc = await runCli(
		["-p", "/manual-skill run now", "--sandbox", "host", "--api-base", api.url, "--model", "fixture"],
		{ stdin: new PassThrough(), stdout, stderr, cwd, homeDir },
	);
	assert.equal(rc, 0, errText);
	assert.equal(api.bodies.length, 1);
	const sent = JSON.stringify(api.bodies[0]);
	assert.ok(sent.includes("normal-skill"), "normal skill should be in <skills>");
	assert.ok(sent.includes("Use the `manual-skill` skill:"), "explicit /manual-skill should expand in user prompt");
	assert.equal(sent.includes("only run by hand"), false, "manual-skill description must not appear in <skills>");
});

test("trusted project override with disable-model-invocation masks user skill before model filtering, while untrusted project does not (#200)", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const userSkillPath = writeSkill(
		join(homeDir, "skills"),
		"deploy",
		"name: deploy\ndescription: user auto deploy skill",
	);
	const projectSkillPath = writeSkill(
		join(cwd, ".agents", "skills"),
		"deploy",
		"name: deploy\ndescription: project manual-only deploy\ndisable-model-invocation: true",
	);

	// Untrusted project (project: false): user skill remains in <skills> and slash command points to user skill.
	const untrustedBlock = buildContextBlock(cwd, { project: false, homeDir });
	assert.ok(untrustedBlock.includes("deploy: user auto deploy skill"), "untrusted project must not mask user skill");
	assert.equal(untrustedBlock.includes("project manual-only deploy"), false);
	const untrustedExpand = expandSlashCommand({ cwd, text: "/deploy", project: false, homeDir });
	assert.ok(untrustedExpand && untrustedExpand.includes(userSkillPath));

	// Trusted project (project: true): project skill overrides user skill first, then model filtering removes deploy from <skills>.
	const trustedDiscovered = discoverSkills(cwd, { project: true, homeDir });
	const deploy = trustedDiscovered.find((s) => s.name === "deploy");
	assert.ok(deploy);
	assert.equal(deploy.path, projectSkillPath);
	assert.equal(deploy.modelInvocation, false);

	const trustedBlock = buildContextBlock(cwd, { project: true, homeDir });
	assert.equal(trustedBlock.includes("deploy"), false, "trusted manual-only override must mask user skill from <skills>");
	assert.equal(trustedBlock.includes("<skills>"), false, "empty filtered skill list should omit <skills> section");

	// Slash command still exists and resolves to the project override!
	const trustedExpand = expandSlashCommand({ cwd, text: "/deploy prod", project: true, homeDir });
	assert.ok(trustedExpand && trustedExpand.includes(projectSkillPath) && trustedExpand.includes("prod"));

	// Project Workbench (inspectWorkspaceInstructions) accurately labels manual-only skills and override masking.
	await setFolderTrust(cwd, true, homeDir);
	const entries = await inspectWorkspaceInstructions({ cwd, homeDir, projectEnabled: true });
	const projectEntry = entries.find((e) => e.kind === "skill" && e.path === projectSkillPath);
	const userEntry = entries.find((e) => e.kind === "skill" && e.path === userSkillPath);
	assert.ok(projectEntry);
	assert.equal(projectEntry.eligible, false);
	assert.match(projectEntry.detail, /Overrides same-name user skill/);
	assert.match(projectEntry.detail, /Manual invocation only/);
	assert.ok(userEntry);
	assert.equal(userEntry.eligible, false);
	assert.match(userEntry.detail, /Overridden by same-name project skill/);

	// When projectEnabled is false, untrusted project skill stays disabled and user skill remains eligible.
	const disabledEntries = await inspectWorkspaceInstructions({ cwd, homeDir, projectEnabled: false });
	const disabledUser = disabledEntries.find((e) => e.kind === "skill" && e.path === userSkillPath);
	const disabledProject = disabledEntries.find((e) => e.kind === "skill" && e.path === projectSkillPath);
	assert.equal(disabledUser?.eligible, true);
	assert.equal(disabledProject?.eligible, false);
	assert.match(disabledProject?.detail ?? "", /Ineligible while project instructions and skills are disabled/);
});
