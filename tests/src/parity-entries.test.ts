import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInteractiveTui } from "@freehandts/cli";
import { isJsonObject, renderPrompt, SessionBusyError, VERBATIM_PROMPT, type JsonObject } from "@freehandts/core";
import { createBashExecutor, DockerBashExecutor, dockerBindMounts, nativeSandbox, readSessionConfig, removeDockerSession, trashSession, writeSettings } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));

function workdir(t: TestContext): { cwd: string; homeDir: string } {
	const root = mkdtempSync(join(tmpdir(), "freehand-entry-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	mkdirSync(cwd);
	return { cwd, homeDir: join(root, "home") };
}

function complete(res: ServerResponse, item: JsonObject): void {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(`data: ${JSON.stringify({
		type: "response.completed",
		response: { status: "completed", model: "gpt-6.1-sol", output: [item] },
	})}\n\n`);
}

function reply(res: ServerResponse, text: string = "Done."): void {
	complete(res, { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
}

async function model(t: TestContext, send: (res: ServerResponse, body: JsonObject) => void): Promise<string> {
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (text: string) => { raw += text; });
		req.on("end", () => {
			const body: unknown = JSON.parse(raw);
			assert.ok(isJsonObject(body));
			send(res, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

function run(args: string[], root: ReturnType<typeof workdir>, input: string = "") {
	const child = spawn(process.execPath, [cli, ...args, "--sandbox", "host"], {
		cwd: root.cwd,
		env: { ...process.env, FREEHANDTS_HOME: root.homeDir, OPENAI_API_KEY: "test-key" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
	child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
	child.stdin.end(input);
	const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stdout, stderr }));
	});
	return { child, done };
}

function events(stdout: string): JsonObject[] {
	return stdout.trim().split("\n").map((line) => {
		const event: unknown = JSON.parse(line);
		assert.ok(isJsonObject(event));
		return event;
	});
}

test("headless CLI sends the base prompt and preserves a large result at the JSONL boundary", async (t) => {
	const root = workdir(t);
	writeFileSync(join(root.cwd, "AGENTS.md"), "Not yet trusted.");
	const answer = "x".repeat(120_000);
	let body: JsonObject = {};
	const api = await model(t, (res, request) => { body = request; reply(res, answer); });
	const result = await run(["-p", "Review the output.", "--json", "--api-base", api], root).done;
	assert.equal(result.code, 0, result.stderr);
	const rows = events(result.stdout);
	assert.equal(rows.at(-1)?.["summary"], answer);
	const sessionIds = readdirSync(join(root.homeDir, "sessions"));
	assert.equal(sessionIds.length, 1);
	assert.equal(body["instructions"], renderPrompt({
		rawPrompt: VERBATIM_PROMPT,
		transcriptPath: join(root.homeDir, "sessions", sessionIds[0]!, "transcript.json"),
		imagePartLabel: "an input_image part",
	}));
	assert.match(JSON.stringify(body["input"]), /<environment>/);
	assert.doesNotMatch(JSON.stringify(body["input"]), /Not yet trusted/);
	const tools = body["tools"];
	assert.ok(Array.isArray(tools) && tools.length === 1 && isJsonObject(tools[0]));
	assert.equal(tools[0]["name"], "bash");
});

test("headless CLI cancellation waits for the Bash process group and records interruption", async (t) => {
	const root = workdir(t);
	const api = await model(t, (res) => complete(res, {
		type: "function_call",
		call_id: "review_cancel",
		name: "bash",
		arguments: JSON.stringify({ command: "touch started; sleep 1.5; touch finished", description: "Run a short task" }),
	}));
	const { child, done } = run(["-p", "Run a short task.", "--json", "--api-base", api], root);
	t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
	for (let i = 0; i < 1000 && !existsSync(join(root.cwd, "started")); i += 1) await wait(10);
	assert.ok(existsSync(join(root.cwd, "started")));
	child.kill("SIGINT");
	const result = await done;
	assert.equal(result.code, 130, result.stderr);
	await wait(1_600);
	assert.equal(existsSync(join(root.cwd, "finished")), false);
	const rows = events(result.stdout);
	assert.ok(rows.every((row) => row["type"] !== "result"));
	const log = readFileSync(join(String(rows[0]?.["path"]), "log", "journal.jsonl"), "utf8");
	assert.match(log, /"kind":"interrupt"/);
});

test("TUI trust approval is applied to its first request and RPC reuses that session", async (t) => {
	const root = workdir(t);
	writeFileSync(join(root.cwd, "AGENTS.md"), "Project-only instructions.");
	const input = new PassThrough();
	const output = new PassThrough();
	output.resume();
	const bodies: JsonObject[] = [];
	const api = await model(t, (res, body) => {
		bodies.push(body);
		reply(res);
		if (bodies.length === 1) input.end();
	});
	const session = FreehandSession.open({
		...root,
		sandbox: "host",
		overrides: { api_base: api, auth: "none", mid_turn_steering: false },
	});
	const tui = runInteractiveTui({ session, initialMessage: "First message.", input, output });
	input.write("yes\n");
	assert.equal(await tui, 0);
	assert.equal(readSessionConfig(session.sessionDir)["project_instructions"], true);
	assert.match(JSON.stringify(bodies[0]?.["input"]), /Project-only instructions/);
	assert.match(String(bodies[0]?.["instructions"]), /## Progress updates/);

	const rpc = await run(["--rpc", "--resume", session.statusSnapshot().sessionId, "--api-base", "http://127.0.0.1:1", "--effort", "low"], root,
		'{"op":"submit","text":"Second message."}\n').done;
	assert.equal(rpc.code, 0, rpc.stderr);
	assert.match(rpc.stderr, /Ignored for a resumed session: --api-base/);
	const ready = events(rpc.stdout)[0]?.["session"];
	assert.ok(isJsonObject(ready));
	assert.equal(ready["sessionId"], session.statusSnapshot().sessionId);
	assert.equal(ready["reasoningEffort"], "low");
	assert.equal(bodies.length, 2);
	const text = JSON.stringify(bodies[1]?.["input"]);
	assert.match(text, /First message/);
	assert.match(text, /Second message/);
	assert.equal(text.match(/Project-only instructions/g)?.length, 1);
});

test("SDK rejects overlapping submissions before making snapshots and uses new provider defaults on switch", async (t) => {
	const root = workdir(t);
	let release: (res: ServerResponse) => void = () => {};
	const request = new Promise<ServerResponse>((resolve) => { release = resolve; });
	const api = await model(t, (res) => { release(res); });
	const session = FreehandSession.open({
		...root,
		sandbox: "host",
		overrides: { api_base: api, api_key_env: "TEST_FIRST_KEY", auth: "none", mid_turn_steering: false },
	});
	const active = session.submit("First task.");
	const res = await request;
	try {
		await assert.rejects(session.submit("Second task."), SessionBusyError);
		await assert.rejects(session.switchModel("claude-opus-5-5", { provider: "anthropic" }), SessionBusyError);
	} finally {
		reply(res);
	}
	await active;
	assert.deepEqual(session.snapshots.entries().map((entry) => entry.label), ["First task."]);
	await session.switchModel("claude-opus-5-5", { provider: "anthropic" });
	assert.equal(session.agent.cfg.api_base, "https://api.anthropic.com");
	assert.equal(session.agent.cfg.api_key_env, "ANTHROPIC_API_KEY");
	assert.equal(readSessionConfig(session.sessionDir)["project_instructions"], false);
});

test("a second SDK client cannot write before the session lock and refreshes on handoff", async (t) => {
	const root = workdir(t);
	let acceptFirst: (response: ServerResponse) => void = () => {};
	const firstRequest = new Promise<ServerResponse>((resolve) => { acceptFirst = resolve; });
	const bodies: JsonObject[] = [];
	const api = await model(t, (response, body) => {
		bodies.push(body);
		if (bodies.length === 1) acceptFirst(response);
		else reply(response);
	});
	const first = FreehandSession.open({
		...root, sandbox: "host", overrides: { api_base: api, auth: "none", mid_turn_steering: false },
	});
	const second = FreehandSession.open({ ...root, sessionDir: first.sessionDir, sandbox: "host" });
	const active = first.submit("Initial request.");
	const response = await firstRequest;
	try {
		await assert.rejects(second.submit("Rejected overlap."), SessionBusyError);
		await assert.rejects(second.switchModel("not-applied"), SessionBusyError);
		await assert.rejects(second.addSharedShellOutput("rejected", "not written"), SessionBusyError);
	} finally {
		reply(response, "First reply.");
	}
	await active;
	await first.editSession((edit) => edit.setReasoningEffort("high"));
	await second.submit("After handoff.");
	assert.equal(bodies.length, 2);
	const next = bodies[1];
	assert.ok(next);
	const history = JSON.stringify(next["input"]);
	assert.equal(history.match(/<context>/g)?.length, 1);
	assert.match(history, /First reply/);
	assert.match(history, /After handoff/);
	assert.doesNotMatch(history, /Rejected overlap|not written/);
	const reasoning = next["reasoning"];
	assert.ok(isJsonObject(reasoning));
	assert.equal(reasoning["effort"], "high");
	const timestamps: unknown = JSON.parse(readFileSync(join(first.sessionDir, "messages.json"), "utf8"));
	assert.ok(Array.isArray(timestamps));
	assert.deepEqual(timestamps.map((item) => item.text), ["Initial request.", "After handoff."]);
	assert.deepEqual(second.snapshots.entries().map((entry) => entry.label), ["Initial request.", "After handoff."]);

	await first.switchModel("claude-opus-5-5", { provider: "anthropic" });
	await second.switchModel("gpt-6-astra", { provider: "openai-responses" });
	const restored = readFileSync(join(first.sessionDir, "transcript.json"), "utf8");
	assert.match(restored, /"type": "input_text"/);
	assert.match(restored, /After handoff/);
	assert.equal(readSessionConfig(first.sessionDir)["provider"], "openai-responses");
});

test("failed requests keep an undo checkpoint only when Bash could have changed files", async (t) => {
	const root = workdir(t);
	let requests = 0;
	const api = await model(t, (response) => {
		if (++requests === 2) {
			complete(response, {
				type: "function_call", call_id: "change-files", name: "bash",
				arguments: JSON.stringify({ command: "touch changed", timeout_s: 5 }),
			});
			return;
		}
		response.writeHead(400, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { message: "Fixture rejected this request" } }));
	});
	const session = FreehandSession.open({
		...root, sandbox: "host", overrides: { api_base: api, auth: "none", mid_turn_steering: false },
	});
	assert.equal((await session.submit("Rejected by the model.")).status, "error");
	assert.deepEqual(session.snapshots.entries(), []);
	assert.equal(existsSync(join(session.agent.stateDir, "session.lock")), false);
	assert.equal((await session.submit("A tool ran before model failure.")).status, "error");
	assert.equal(existsSync(join(root.cwd, "changed")), true);
	assert.deepEqual(session.snapshots.entries().map((entry) => entry.label), ["A tool ran before model failure."]);
	assert.ok(await session.undo());
	assert.equal(existsSync(join(root.cwd, "changed")), false);
});

test("opening a session can defer the start hook or disable user hooks entirely", async (t) => {
	const root = workdir(t);
	const api = await model(t, (response) => reply(response));
	writeSettings({
		hooks: {
			on_session_start: "printf 'start\\n' >> starts",
			post_turn: "touch posted",
		},
	}, root.homeDir);
	const session = FreehandSession.open({
		...root, sandbox: "host", notifySessionStart: false,
		overrides: { api_base: api, auth: "none", mid_turn_steering: false },
	});
	const quiet = FreehandSession.open({ ...root, sessionDir: session.sessionDir, sandbox: "host", hooks: false });
	quiet.notifySessionStart();
	await quiet.submit("Test without hooks.");
	const starts = join(root.cwd, "starts");
	assert.equal(existsSync(starts), false);
	assert.equal(existsSync(join(root.cwd, "posted")), false);
	session.notifySessionStart();
	session.notifySessionStart();
	await session.submit("Test with hooks.");
	assert.equal(readFileSync(starts, "utf8"), "start\n");
	assert.equal(existsSync(join(root.cwd, "posted")), true);
});

const startBackground = "nohup bash -c 'for ((i=0; i<750; i++)); do [ ! -f release ] || { touch background-done; exit; }; sleep 0.02; done' </dev/null > background.log 2>&1 &";
const finishBackground = "touch release; while [ ! -f background-done ]; do sleep 0.02; done";

test("host and native Bash let a background job outlive its original call", async (t) => {
	for (const mode of ["host", "native"] as const) {
		await t.test(mode, { skip: mode === "native" && nativeSandbox() === null }, async (sub) => {
			const root = workdir(sub);
			const sessionDir = join(root.homeDir, "session");
			const executor = createBashExecutor({ mode, homeDir: root.homeDir });
			const req = {
				cwd: root.cwd,
				env: { FREEHANDTS_SESSION: sessionDir },
				signal: new AbortController().signal,
				timeoutSec: 10,
				outputFilePath: join(sessionDir, "out.log"),
			};
			try {
				const detached = await executor.execute({ ...req, command: startBackground });
				assert.equal(detached.exitCode, 0);
				assert.equal(existsSync(join(root.cwd, "background-done")), false);
				const next = await executor.execute({ ...req, command: finishBackground });
				assert.equal(next.exitCode, 0);
				assert.equal(existsSync(join(root.cwd, "background-done")), true);
			} finally {
				writeFileSync(join(root.cwd, "release"), "");
			}
		});
	}
});

const dockerImage = process.env["FREEHANDTS_TEST_DOCKER_IMAGE"];
const dockerSkip = dockerImage ? false : "set FREEHANDTS_TEST_DOCKER_IMAGE to a local Linux image with bash and setsid";

function sessionContainers(sessionDir: string): string {
	const owner = createHash("sha256").update(sessionDir).digest("hex");
	return execFileSync(
		"docker", ["container", "ls", "--all", "--quiet", "--filter", `label=org.freehandts.session=${owner}`],
		{ encoding: "utf8" },
	).trim();
}

test("Docker bind mounts keep Windows sources and use absolute POSIX targets", () => {
	const cwd = String.raw`C:\Users\Someone\My work, demo`;
	const session = String.raw`D:\FreeHandTS data\sessions\s1`;
	const mounts = dockerBindMounts(cwd, session, "win32");
	assert.equal(mounts.workdir, "/work");
	assert.equal(mounts.sessionDir, "/freehandts-session");
	assert.ok(posix.isAbsolute(mounts.sessionDir));
	assert.deepEqual(mounts.args, [
		"--mount", `"type=bind","source=${cwd}","target=/work"`,
		"--mount", `"type=bind","source=${session}","target=/freehandts-session"`,
	]);
});

test("Docker updates the explicit environment for each direct Bash execution", { skip: dockerSkip }, async (t) => {
	const root = workdir(t);
	const cwd = join(root.cwd, "project, with spaces");
	const sessionDir = join(root.homeDir, "session, with spaces");
	const executor = new DockerBashExecutor({ mode: "docker", dockerImage, allowNetwork: false });
	const outputFilePath = join(sessionDir, "out.log");
	const command = [
		'printf "%s\\n" "$FREEHANDTS_TEST_VALUE" > value.txt',
		'printf "%s\\n" "$HOSTNAME" > hostname.txt',
		'printf "%s\\n" "$FREEHANDTS_SESSION" > "$FREEHANDTS_SESSION/mount.txt"',
		'command -v node > tool.txt',
	].join(" && ");
	let hostname: string | undefined;
	try {
		for (const value of ["first value ='quoted'\nsecond line", "updated value"]) {
			const result = await executor.execute({
				command, cwd, outputFilePath, timeoutSec: 10, signal: new AbortController().signal,
				env: { FREEHANDTS_SESSION: sessionDir, FREEHANDTS_TEST_VALUE: value },
			});
			assert.equal(result.exitCode, 0, readFileSync(outputFilePath, "utf8"));
			assert.equal(readFileSync(join(cwd, "value.txt"), "utf8"), `${value}\n`);
			const currentHost = readFileSync(join(cwd, "hostname.txt"), "utf8").trim();
			assert.ok(currentHost);
			if (hostname !== undefined) assert.equal(currentHost, hostname);
			hostname = currentHost;
			const mount = readFileSync(join(sessionDir, "mount.txt"), "utf8").trim();
			assert.equal(mount, process.platform === "win32" ? "/freehandts-session" : sessionDir);
			assert.match(readFileSync(join(cwd, "tool.txt"), "utf8"), /\/node\n$/);
		}
	} finally {
		await removeDockerSession(sessionDir);
	}
});

test("Docker applies the Agent shell policy to the container environment", { skip: dockerSkip }, async (t) => {
	const root = workdir(t);
	const keys = [
		"HOME", "PATH", "NODE_VERSION", "FREEHANDTS_SESSION", "FREEHANDTS_TEST_VALUE", "FREEHANDTS_HOST_ONLY",
		"OPENAI_API_KEY", "DOCKER_HOST", "DOCKER_CONTEXT",
	];
	const command = `node -e 'const env = Object.fromEntries(${JSON.stringify(keys)}.map((key) => [key, process.env[key]]));
		require("node:fs").writeFileSync("env.json", JSON.stringify(env));'`;
	let calls = 0;
	const api = await model(t, (res) => {
		if (++calls === 1) {
			complete(res, { type: "function_call", name: "bash", call_id: "docker-env", arguments: JSON.stringify({ command }) });
		} else {
			reply(res);
		}
	});
	const configured = {
		FREEHANDTS_TEST_VALUE: "container fixture",
		DOCKER_HOST: "unix:///nonexistent-freehand-test.sock",
		DOCKER_CONTEXT: "nonexistent-freehand-test-context",
	};
	const session = FreehandSession.open({
		...root,
		sandbox: { mode: "docker", dockerImage, allowNetwork: false },
		overrides: {
			api_base: api, auth: "none",
			shell_environment_policy: { exclude: ["NODE_*"], set: { ...configured, FREEHANDTS_SESSION: String.raw`C:\fake-session` } },
		},
	});
	const previous = { FREEHANDTS_HOST_ONLY: process.env["FREEHANDTS_HOST_ONLY"], OPENAI_API_KEY: process.env["OPENAI_API_KEY"] };
	process.env["FREEHANDTS_HOST_ONLY"] = "host-only fixture";
	process.env["OPENAI_API_KEY"] = "host-only fake credential";
	try {
		assert.equal((await session.submit("Capture the container environment.")).status, "replied");
		assert.equal(calls, 2);
		const container = sessionContainers(session.sessionDir);
		assert.ok(container);
		const baseline: unknown = JSON.parse(execFileSync("docker", [
			"exec", container, "node", "-pe", "JSON.stringify({ HOME: process.env.HOME, PATH: process.env.PATH })",
		], { encoding: "utf8" }));
		assert.ok(isJsonObject(baseline));
		assert.deepEqual(JSON.parse(readFileSync(join(root.cwd, "env.json"), "utf8")), {
			...baseline, ...configured,
			FREEHANDTS_SESSION: process.platform === "win32" ? "/freehandts-session" : session.sessionDir,
		});
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await removeDockerSession(session.sessionDir);
	}
});

test("Docker preserves detached jobs across executor reopen, stops current commands and removes a trashed session container", {
	skip: dockerSkip,
}, async (t) => {
	const root = workdir(t);
	const sessionDir = join(root.homeDir, "session");
	const config = { mode: "docker", dockerImage, allowNetwork: false } as const;
	const req = {
		cwd: root.cwd,
		env: { FREEHANDTS_SESSION: sessionDir },
		signal: new AbortController().signal,
		timeoutSec: 10,
		outputFilePath: join(sessionDir, "out.log"),
	};
	try {
		const detached = await new DockerBashExecutor(config).execute({ ...req, command: startBackground });
		assert.equal(detached.exitCode, 0);
		assert.ok(sessionContainers(sessionDir));

		const reopened = new DockerBashExecutor(config);
		const timeout = await reopened.execute({ ...req, timeoutSec: 0.7, command: "touch started; sleep 1.5; touch timed-out" });
		assert.equal(timeout.killedByTimeout, true);
		assert.equal(existsSync(join(root.cwd, "started")), true);

		const cancel = new AbortController();
		const blocked = reopened.execute({ ...req, signal: cancel.signal, command: "touch cancel-started; sleep 1.5; touch cancelled" });
		for (let i = 0; i < 500 && !existsSync(join(root.cwd, "cancel-started")); i += 1) await wait(10);
		assert.ok(existsSync(join(root.cwd, "cancel-started")));
		cancel.abort();
		assert.equal((await blocked).killedByTimeout, false);

		const continuation = await reopened.execute({ ...req, command: finishBackground });
		assert.equal(continuation.exitCode, 0);
		assert.equal(existsSync(join(root.cwd, "background-done")), true);
		await wait(1_400);
		assert.equal(existsSync(join(root.cwd, "timed-out")), false);
		assert.equal(existsSync(join(root.cwd, "cancelled")), false);
		const trashed = await trashSession(sessionDir, root.homeDir);
		assert.equal(existsSync(trashed), true);
		assert.equal(sessionContainers(sessionDir), "");
	} finally {
		await removeDockerSession(sessionDir);
	}
});
