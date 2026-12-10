import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isJsonObject } from "@freehandts/core";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const answer = "The fixture answer.";

async function fixture(t: TestContext, respond: (res: ServerResponse, count: number) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-headless-entry-")));
	const cwd = join(root, "work");
	const home = join(root, "freehand-home");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));

	let requests = 0;
	const server = createServer((req, res) => {
		req.on("end", () => respond(res, ++requests));
		req.resume();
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

	function run(args: string[], options: { require?: string; env?: NodeJS.ProcessEnv } = {}) {
		const preload = options.require ? ["--require", options.require] : [];
		const child = spawn(process.execPath, [...preload, cli, "--sandbox", "host", ...args], {
			cwd, timeout: 15_000, killSignal: "SIGKILL",
			env: {
				PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
				FREEHANDTS_HOME: home, FREEHANDTS_NO_SYSTEM_PROXY: "1", NO_PROXY: "127.0.0.1,localhost", ...options.env,
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
		child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
		const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code) => resolve({ code, stdout, stderr }));
		});
		child.stdin.end("Review this file.\n保留换行。");
		return { child, done };
	}
	return { run, root, home, api, server, requestCount: () => requests };
}

function reply(res: ServerResponse) {
	const response = {
		id: "resp_ok", status: "completed", model: "gpt-6.1-sol",
		output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }],
	};
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: answer })}\n\n`);
	res.end(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
}

function events(stdout: string) {
	return stdout.trimEnd().split("\n").map((line) => {
		const row: unknown = JSON.parse(line);
		assert.ok(isJsonObject(row));
		return row;
	});
}

test("headless resume with a removed key reports a startup error before accepting the message", async (t) => {
	const f = await fixture(t, reply);
	// Preflight is specific to public endpoints. Route even an erroneous fetch to our local server.
	const preload = join(f.root, "fixture.cjs");
	writeFileSync(preload, `const request = globalThis.fetch;
globalThis.fetch = (url, options) => {
	if (new URL(url).origin !== "https://api.openai.com") throw new Error("Unexpected provider");
	return request(${JSON.stringify(f.api + "/responses")}, options);
};
`);
	const flags = ["-p", "-", "--json", "--api-key-env", "FREEHANDTS_PARITY_KEY"];
	const first = await f.run(flags, { require: preload, env: { FREEHANDTS_PARITY_KEY: "fixture" } }).done;
	assert.equal(first.code, 0, first.stderr);
	const path = events(first.stdout)[0]?.["path"];
	assert.ok(typeof path === "string");
	const transcript = join(path, "transcript.json");
	const before = readFileSync(transcript, "utf8");
	const result = await f.run(["-p", "-", "--json", "--resume", basename(path)], { require: preload }).done;
	assert.equal(result.code, 2, result.stderr);
	assert.equal(f.requestCount(), 1);
	const [header, error, ...extra] = events(result.stdout);
	assert.equal(header?.["type"], "session");
	assert.equal(header?.["resumed"], true);
	assert.match(result.stderr, /freehandts login/);
	assert.deepEqual(error, { type: "result", status: "error", session: path, summary: result.stderr.trimEnd() });
	assert.deepEqual(extra, []);
	assert.equal(readFileSync(transcript, "utf8"), before);
});

test("headless JSONL retains retry details when a throttled request succeeds", async (t) => {
	const f = await fixture(t, (res, count) => {
		if (count > 1) return reply(res);
		res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
		res.end(JSON.stringify({ error: { message: "slow down" } }));
	});
	const started = Date.now() / 1_000;
	const result = await f.run(["-p", "-", "--json", "--api-base", f.api]).done;
	assert.equal(result.code, 0, result.stderr);
	const rows = events(result.stdout);
	assert.deepEqual(rows.map((row) => row["type"]), ["session", "model_call", "retry", "text", "result"]);
	const retry = rows[2]!;
	assert.deepEqual({ ...retry, retry_at: null }, {
		type: "retry", reason: "HTTP 429", status: 429, wait_s: 0, attempt: 1, detail: "slow down",
		layer: "stream", max_retries: 5, retry_at: null, waiting_for_network: false,
	});
	const at = retry["retry_at"];
	assert.ok(typeof at === "number" && at >= started && at <= Date.now() / 1_000);
	assert.equal(rows.at(-1)?.["summary"], answer);
	assert.equal(f.requestCount(), 2);
});

test("a SIGINT during headless JSONL stops at the last observed event", { skip: process.platform === "win32" }, async (t) => {
	const f = await fixture(t, () => { /* Hold the active model request until the signal arrives. */ });
	const accepting = once(f.server, "request");
	const { child, done } = f.run(["-p", "-", "--json", "--api-base", f.api]);
	await Promise.race([accepting, done.then((result) => assert.fail(`CLI exited before the request: ${result.stderr}`))]);
	child.kill("SIGINT");
	const result = await done;
	assert.equal(result.code, 130, result.stderr);
	assert.deepEqual(events(result.stdout).map((row) => row["type"]), ["session", "model_call"]);
	assert.equal(result.stderr, "");
});

test("plain headless output includes the resumable session path and activity on stderr", async (t) => {
	const f = await fixture(t, reply);
	const result = await f.run(["-p", "-", "--api-base", f.api]).done;
	assert.equal(result.code, 0, result.stderr);
	assert.equal(result.stdout, answer + "\n");
	const sessions = join(f.home, "sessions");
	const [id] = readdirSync(sessions);
	assert.ok(id);
	assert.ok(result.stderr.includes(answer), result.stderr);
	assert.ok(result.stderr.includes(join(sessions, id)), result.stderr);
});
