import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { runCli } from "@freehandts/cli";
import { Agent, CancelledError, HTTPStatusError, OpenAIResponsesProvider, withFileLock, type NormalizedModelResponse, type ProviderSendContext } from "@freehandts/core";
import { createSession, readSessionConfig, setFolderTrust, writeSessionConfig, writeSettings } from "@freehandts/host";

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fht-session-lock-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const homeDir = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(cwd);
	return { root, homeDir, cwd };
}

test("cancellation holds the session lock until asynchronous cleanup saves the interrupted turn", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const { dir: sessionDir } = createSession({ homeDir, cwd, sandbox: "host" });
	const agent = new Agent({ sessionDir, homeDir, logToStderr: false });
	const next = new Agent({ sessionDir, homeDir, logToStderr: false });
	const lock = join(agent.stateDir, "session.lock");
	let handoff: Promise<void> | undefined;
	await assert.rejects(agent.submit("Interrupted task", [], true, {
		onAccepted: () => agent.cancel(),
		onCancel: async () => {
			assert.equal(await next.addUserContext("Rejected overlap"), false);
			handoff = withFileLock(lock, async () => {
				assert.equal(next.start(), true);
				assert.equal(next.meta.status, "idle");
				assert.match(JSON.stringify(next.items), /Interrupted task/);
				next.meta.finish_summary = "Saved by next writer";
				next.saveMeta();
			});
			await Promise.resolve();
			agent.interrupted();
		},
	}), CancelledError);
	assert.ok(handoff);
	await handoff;
	agent.loadState();
	assert.equal(agent.meta.finish_summary, "Saved by next writer");
	assert.doesNotMatch(JSON.stringify(agent.items), /Rejected overlap/);
	const journal = readFileSync(join(agent.logDir, "journal.jsonl"), "utf8");
	assert.equal(journal.match(/"kind":\s*"interrupt"/g)?.length, 1);
});

test("retry cancellation saves the interrupted state before the turn settles", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const { dir: sessionDir } = createSession({ homeDir, cwd, sandbox: "host", overrides: { auth: "none" } });
	class RejectedRequest extends OpenAIResponsesProvider {
		public override async send(): Promise<NormalizedModelResponse> {
			throw new HTTPStatusError(400, "Rejected request");
		}
	}
	const agent = new Agent({ sessionDir, homeDir, providerFactory: () => new RejectedRequest(), logToStderr: false });
	assert.equal((await agent.submit("First attempt")).status, "error");
	const failure = agent.meta.failed_request;
	assert.ok(failure);
	const stale = new Agent({ sessionDir, homeDir });
	assert.equal(stale.start(), true);
	await assert.rejects(agent.retryFailedRequest(failure.id, {
		onAccepted: () => agent.cancel(),
		onSettled: async () => {
			assert.equal(existsSync(join(agent.stateDir, "session.lock")), true);
			const reader = new Agent({ sessionDir, homeDir });
			assert.equal(reader.start(), true);
			assert.equal(reader.meta.status, "idle");
			assert.equal(reader.meta.failed_request, undefined);
		},
	}), CancelledError);
	assert.equal(await stale.addUserContext("Context after cancellation"), true);
	assert.equal(stale.meta.failed_request, undefined);
});

test("direct context insertion refuses a locked session and refreshes transcript and meta at handoff", async (t) => {
	const { homeDir, cwd } = fixture(t);
	const { dir: sessionDir } = createSession({ homeDir, cwd, sandbox: "host" });
	const owner = new Agent({ sessionDir, homeDir });
	const stale = new Agent({ sessionDir, homeDir });
	stale.start();
	assert.equal(await owner.addUserContext("Earlier context"), true);
	await owner.editSession(() => {
		owner.meta.turn = 12;
		owner.saveMeta();
		const files = [join(sessionDir, "transcript.json"), join(owner.stateDir, "meta.json"), join(owner.logDir, "journal.jsonl")];
		const before = files.map((file) => readFileSync(file));
		const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
			import { Agent } from "@freehandts/core";
			const [sessionDir, homeDir] = process.argv.slice(1);
			console.log(await new Agent({ sessionDir, homeDir }).addUserContext("Rejected overlap"));
		`, sessionDir, homeDir], { encoding: "utf8" });
		assert.equal(result.trim(), "false");
		assert.deepEqual(files.map((file) => readFileSync(file)), before);
	});
	assert.equal(await stale.addUserContext("Later context"), true);
	owner.loadState();
	assert.equal(owner.meta.turn, 12);
	assert.match(JSON.stringify(owner.items), /Earlier context.*Later context/);
});

test("headless resume and fork expand commands and run hooks in the saved project", async (t) => {
	const { homeDir, cwd, root } = fixture(t);
	const shellCwd = join(root, "caller");
	mkdirSync(shellCwd);
	writeSettings({ hooks: { post_turn: "pwd >> hook-dirs" } }, homeDir);
	await setFolderTrust(cwd, true, homeDir);
	const session = createSession({ cwd: shellCwd, homeDir, sandbox: "host", overrides: { auth: "none" } });
	writeSessionConfig(session.dir, { ...readSessionConfig(session.dir), workdir: cwd, project_instructions: true });
	for (const dir of [shellCwd, cwd]) {
		const commands = join(dir, ".freehandts", "commands");
		mkdirSync(commands, { recursive: true });
		writeFileSync(join(commands, "local.md"), `Loaded from ${dir}: $ARGUMENTS`);
	}
	let lastInput = "";
	class Provider extends OpenAIResponsesProvider {
		public override async send(ctx: ProviderSendContext): Promise<NormalizedModelResponse> {
			lastInput = JSON.stringify(ctx.items.at(-1));
			return {
				status: "completed", model: null, usage: null,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }],
			};
		}
	}
	for (const flags of [["--resume", session.id], ["--resume", session.id, "--fork"], ["-c"]]) {
		const rc = await runCli(["-p", "/local example", ...flags], {
			cwd: shellCwd, homeDir,
			stderr: new PassThrough(), stdout: new PassThrough(), providerFactory: () => new Provider(),
		});
		assert.equal(rc, 0);
		assert.ok(lastInput.includes(`Loaded from ${cwd}: example`), lastInput);
	}
	assert.deepEqual(readFileSync(join(cwd, "hook-dirs"), "utf8").trim().split("\n"), [cwd, cwd, cwd]);
	assert.equal(existsSync(join(shellCwd, "hook-dirs")), false);
});
