import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { BUILTIN_SLASH_COMMANDS, expandSlashCommand, setFolderTrust } from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const callIds = ["call_check_1", "call_check_2"];

function jsonObject(text: string): JsonObject {
	const parsed: unknown = JSON.parse(text);
	assert.ok(isJsonObject(parsed));
	return parsed;
}

function latestUserText(body: JsonObject): string {
	const input = body["input"];
	assert.ok(Array.isArray(input));
	const message = input.filter(isJsonObject).findLast((item) => item["role"] === "user");
	assert.ok(message && Array.isArray(message["content"]));
	const part = message["content"].filter(isJsonObject).find((item) => item["type"] === "input_text");
	assert.ok(part && typeof part["text"] === "string");
	return part["text"];
}

async function fixture(t: TestContext, withTools = false) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-headless-commands-")));
	const cwd = join(root, "work");
	const homeDir = join(root, ".freehandts");
	mkdirSync(cwd);
	mkdirSync(join(homeDir, "commands"), { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const requests: JsonObject[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		requests.push(jsonObject(Buffer.concat(chunks).toString("utf8")));
		const output: JsonObject[] = withTools && requests.length === 1
			? callIds.map((call_id) => ({
				type: "function_call", call_id, name: "bash",
				arguments: JSON.stringify({ command: "printf fixture" }),
			}))
			: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }];
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const item of output) {
			res.write(`data: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`);
		}
		res.end(`data: ${JSON.stringify({
			type: "response.completed",
			response: { id: "resp_fixture", model: "gpt-6.1-sol", status: "completed", output },
		})}\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const api = `http://127.0.0.1:${address.port}/v1`;

	async function run(prompt: string, args: string[] = [], workdir = cwd, preload?: string) {
		const start = requests.length;
		const child = spawn(process.execPath, [
			...(preload ? ["--require", preload] : []), cli, "-p", prompt, "--json", "--sandbox", "host", ...args,
			...(args.includes("--resume") || args.includes("-c") ? [] : ["--api-base", api]),
		], {
			cwd: workdir, timeout: 15_000, killSignal: "SIGKILL",
			env: {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				HOME: root,
				USERPROFILE: root,
				FREEHANDTS_HOME: homeDir,
				FREEHANDTS_NO_SYSTEM_PROXY: "1",
				NO_PROXY: "127.0.0.1,localhost",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
		child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
		const code = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		assert.equal(code, 0, stderr);
		const rows = stdout.trim().split("\n").map(jsonObject);
		const id = rows[0]?.["id"];
		assert.ok(typeof id === "string");
		const request = requests[start];
		assert.ok(request);
		return { id, rows, text: latestUserText(request), stderr };
	}
	function userCommand(name: string, body: string) {
		writeFileSync(join(homeDir, "commands", `${name}.md`), body);
	}
	function projectCommand(name: string, body: string) {
		const dir = join(cwd, ".freehandts", "commands");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, `${name}.md`), body);
	}
	return { root, cwd, homeDir, api, run, userCommand, projectCommand };
}

test("live headless /check expands on turn one and emits matching call IDs for two bash calls", async (t) => {
	const f = await fixture(t, true);
	f.userCommand("check", "---\ndescription: Check the input\n---\nCheck this: $ARGUMENTS");
	const result = await f.run("/check hello");
	assert.ok(result.text.trimEnd().endsWith("Check this: hello"), result.text);
	assert.equal(result.rows[0]?.["schema"], 1);
	const tools = result.rows.filter((row) => row["type"] === "tool_start" || row["type"] === "tool_end");
	assert.deepEqual(tools.map((row) => [row["type"], row["call_id"]]), [
		["tool_start", callIds[0]], ["tool_end", callIds[0]],
		["tool_start", callIds[1]], ["tool_end", callIds[1]],
	]);
	t.diagnostic(`Captured turn one prompt suffix: Check this: hello; paired frames: ${JSON.stringify(tools.map((row) => [row["type"], row["call_id"]]))}`);
});

test("SDK streams the same call IDs", async (t) => {
	const f = await fixture(t, true);
	const session = FreehandSession.open({
		cwd: f.cwd, homeDir: f.homeDir, sandbox: "host",
		overrides: { api_base: f.api, auth: "none", provider: "openai-responses" },
	});
	const tools: [string, string | undefined][] = [];
	for await (const ev of session.submitStream("Check fixture")) {
		if (ev.type === "tool_start" || ev.type === "tool_end") tools.push([ev.type, ev.callId]);
	}
	assert.deepEqual(tools, [
		["tool_start", callIds[0]], ["tool_end", callIds[0]],
		["tool_start", callIds[1]], ["tool_end", callIds[1]],
	]);
});

test("built-in /review, user commands, UI commands, and literal paths", async (t) => {
	const f = await fixture(t);
	const review = BUILTIN_SLASH_COMMANDS["review"];
	assert.ok(review);
	assert.ok((await f.run("/review")).text.trimEnd().endsWith(review.body.replace("$ARGUMENTS", "").trimEnd()));
	f.userCommand("foo", "Arguments: $ARGUMENTS");
	const first = await f.run("  /foo bar  ");
	assert.ok(first.text.trimEnd().endsWith("Arguments: bar"));
	assert.equal((await f.run("/foo baz", ["--resume", first.id])).text, "Arguments: baz");
	assert.equal((await f.run("/foo again", ["-c"])).text, "Arguments: again");
	f.userCommand("model", "Should not expand");
	f.userCommand("terminal", "Should not expand");
	f.userCommand("tmp", "Should not expand");
	for (const prompt of ["/model foo", "/terminal", "/tmp/foo", "/Users/demo/file.txt"]) {
		assert.ok((await f.run(prompt)).text.trimEnd().endsWith(prompt), prompt);
	}
});

test("project commands require trust in the saved workdir and session", async (t) => {
	const f = await fixture(t);
	f.projectCommand("local", "Trusted expansion: $ARGUMENTS");
	const untrusted = await f.run("/local first");
	assert.ok(untrusted.text.trimEnd().endsWith("/local first"));
	const other = join(f.root, "other");
	mkdirSync(other);
	await setFolderTrust(other, true, f.homeDir);
	assert.equal((await f.run("/local second", ["--resume", untrusted.id], other)).text, "/local second");
	await setFolderTrust(f.cwd, true, f.homeDir);
	assert.equal((await f.run("/local third", ["--resume", untrusted.id])).text, "/local third");
	const trusted = await f.run("/local fourth");
	assert.ok(trusted.text.trimEnd().endsWith("Trusted expansion: fourth"));
	await setFolderTrust(other, false, f.homeDir);
	assert.equal((await f.run("/local fifth", ["--resume", trusted.id], other)).text, "Trusted expansion: fifth");
	await setFolderTrust(f.cwd, false, f.homeDir);
	assert.equal((await f.run("/local sixth", ["--resume", trusted.id])).text, "/local sixth");
});

test("non-slash prompts skip command discovery and expansion performs zero filesystem reads in under 0.5ms", async (t) => {
	const f = await fixture(t);
	f.userCommand("check", "Must not expand");
	const preload = join(f.root, "count-command-reads.cjs");
	writeFileSync(preload, `const fs = require("node:fs");
const { sep } = require("node:path");
let reads = 0;
for (const name of ["existsSync", "statSync", "readdirSync", "openSync", "readFileSync"]) {
	const original = fs[name];
	fs[name] = function (path, ...args) {
		if (typeof path === "string" && path.includes(sep + "commands")) reads++;
		return original.call(this, path, ...args);
	};
}
require("node:module").syncBuiltinESMExports();
process.on("exit", () => process.stderr.write("command reads: " + reads + "\\n"));
`);
	const first = await f.run("Plain prompt", [], f.cwd, preload);
	assert.ok(first.text.trimEnd().endsWith("Plain prompt"));
	assert.match(first.stderr, /command reads: 0\b/);
	assert.match((await f.run("Plain follow-up", ["--resume", first.id], f.cwd, preload)).stderr, /command reads: 0\b/);
	assert.match((await f.run("/check", [], f.cwd, preload)).stderr, /command reads: [1-9]\d*/);

	let reads = 0;
	const unexpectedRead = () => { reads++; throw new Error("Unexpected filesystem read"); };
	for (const name of ["existsSync", "statSync", "readdirSync", "openSync", "readFileSync", "readSync", "fstatSync"] as const) {
		t.mock.method(fs, name, unexpectedRead);
	}
	syncBuiltinESMExports();
	const iterations = 10_000;
	let elapsed: number;
	try {
		const options = { cwd: f.cwd, homeDir: f.homeDir, text: "Plain prompt", project: true };
		const start = performance.now();
		for (let i = 0; i < iterations; i++) assert.equal(expandSlashCommand(options), null);
		elapsed = (performance.now() - start) / iterations;
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.equal(reads, 0);
	assert.ok(elapsed < 0.5, `Mean expansion overhead: ${elapsed}ms`);
	t.diagnostic(`Mean expansion overhead: ${elapsed.toFixed(6)}ms; filesystem reads: ${reads}; CLI new/resumed command reads: 0`);
});
