import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	cellsToAnsi,
	ContextSlam,
	DifferentialRegion,
	hexFromOklch,
	oklchFromHex,
	PALETTES,
	renderSlamStage,
	SLAM_ARM,
	SLAM_GO,
	SLAM_HIT,
	SLAM_TOTAL,
	SLAM_TRAVEL,
	SLAM_WAIT,
} from "@freehandts/cli";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { nativeSandbox, setFolderTrust } from "@freehandts/host";
import { FreehandSession, parseRpcCommand } from "@freehandts/sdk";

const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));
const CLI_BIN = join(ROOT_DIR, "packages/cli/dist/bin.js");

test("CLI registers only its TS command names and identifies them in help and version", () => {
	const manifest = JSON.parse(readFileSync(join(ROOT_DIR, "packages/cli/package.json"), "utf8"));
	assert.deepEqual(manifest.bin, { "freehandts": "./dist/bin.js", fht: "./dist/bin.js" });
	assert.equal(execFileSync(process.execPath, [CLI_BIN, "--version"], { encoding: "utf8" }).trim(), `freehandts ${manifest.version}`);
	const help = execFileSync(process.execPath, [CLI_BIN, "--help"], { encoding: "utf8" });
	assert.match(help, /freehandts --rpc/);
	assert.match(help, /\bfht\b/);
	assert.doesNotMatch(help, /^\s*(?:fh|freehand|fhts)\s/m);
});

async function withMockSseServer(
	handler: (req: IncomingMessage, bodyText: string, res: ServerResponse) => void,
	fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const srv = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			handler(req, Buffer.concat(chunks).toString("utf8"), res);
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
	const addr = srv.address();
	const port = addr && typeof addr === "object" ? addr.port : 0;
	try {
		await fn(`http://127.0.0.1:${port}/v1`);
	} finally {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
}

function writeResponsesSse(res: ServerResponse, events: readonly JsonObject[]): void {
	res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
	for (const ev of events) {
		res.write(`data: ${JSON.stringify(ev)}\n\n`);
	}
	res.end();
}

function runSubprocess(
	args: readonly string[],
	env: Record<string, string>,
	cwd: string,
	stdinText?: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CLI_BIN, ...args], {
			cwd,
			env: { ...process.env, ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const outChunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		child.stdout.on("data", (c: Buffer) => outChunks.push(c));
		child.stderr.on("data", (c: Buffer) => errChunks.push(c));
		child.on("error", reject);
		child.on("close", (code) => {
			resolve({
				code: code ?? 1,
				stdout: Buffer.concat(outChunks).toString("utf8"),
				stderr: Buffer.concat(errChunks).toString("utf8"),
			});
		});
		if (stdinText !== undefined) {
			child.stdin.end(stdinText, "utf8");
		} else {
			child.stdin.end();
		}
	});
}

test("FreehandSession SDK streams events, prepends Turn 1 context, supports unified undo, and converts transcript on switchModel", async () => {
	const root = mkdtempSync(join(tmpdir(), "fh-u5-sdk-"));
	try {
		const homeDir = join(root, "home");
		const repoDir = join(root, "repo");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(repoDir, { recursive: true });

		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "init"], {
			cwd: repoDir,
		});
		writeFileSync(join(repoDir, "AGENTS.md"), "Always verify SDK outputs.\n", "utf8");
		await setFolderTrust(repoDir, true, homeDir);

		const seenBodies: JsonObject[] = [];
		let callIdx = 0;

		await withMockSseServer(
			(_req, bodyText, res) => {
				callIdx += 1;
				const parsed: unknown = JSON.parse(bodyText);
				if (isJsonObject(parsed)) seenBodies.push(parsed);
				if (callIdx === 1) {
					const callItem: JsonObject = {
						type: "function_call",
						call_id: "c_sdk_1",
						name: "bash",
						arguments: JSON.stringify({ command: 'echo "sdk-wrote-this" > hello.txt' }),
					};
					writeResponsesSse(res, [
						{ type: "response.output_item.done", item: callItem },
						{
							type: "response.completed",
							response: {
								model: "gpt-6-astra",
								status: "completed",
								output: [callItem],
								usage: {
									input_tokens: 1200,
									input_tokens_details: { cached_tokens: 0 },
									output_tokens: 40,
									output_tokens_details: { reasoning_tokens: 0 },
								},
							},
						},
					]);
				} else {
					const msgItem: JsonObject = {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: "Created hello.txt." }],
					};
					writeResponsesSse(res, [
						{ type: "response.output_text.delta", delta: "Created hello.txt." },
						{ type: "response.output_item.done", item: msgItem },
						{
							type: "response.completed",
							response: {
								model: "gpt-6-astra",
								status: "completed",
								output: [msgItem],
								usage: {
									input_tokens: 1500,
									input_tokens_details: { cached_tokens: 1000 },
									output_tokens: 20,
									output_tokens_details: { reasoning_tokens: 0 },
								},
							},
						},
					]);
				}
			},
			async (baseUrl) => {
				const session = FreehandSession.open({
					cwd: repoDir,
					interactive: true,
					sandbox: "host",
					homeDir,
					overrides: {
						provider: "openai-responses",
						model: "gpt-6-astra",
						api_base: baseUrl,
						auth: "none",
						mid_turn_steering: false,
					},
				});

				const eventTypes: string[] = [];
				for await (const ev of session.submitStream("Create hello.txt")) {
					eventTypes.push(ev.type);
				}

				assert.ok(eventTypes.includes("model_call"));
				assert.ok(eventTypes.includes("tool_start"));
				assert.ok(eventTypes.includes("tool_end"));
				assert.ok(eventTypes.includes("text_delta"));
				assert.ok(eventTypes.includes("turn_result"));
				assert.equal(readFileSync(join(repoDir, "hello.txt"), "utf8").trim(), "sdk-wrote-this");

				const firstInput = JSON.stringify(seenBodies[0]?.["input"] ?? []);
				assert.ok(firstInput.includes("<context>"));
				assert.ok(firstInput.includes("Always verify SDK outputs."));

				const diffBeforeUndo = await session.diff();
				assert.ok(diffBeforeUndo);
				assert.equal(diffBeforeUndo.files.length, 1);

				const undone = await session.undo();
				assert.ok(undone);
				assert.equal(existsSync(join(repoDir, "hello.txt")), false);

				await session.switchModel("claude-opus-5-5", { provider: "anthropic" });
				assert.equal(session.agent.cfg.provider, "anthropic");
				const diskTranscript: unknown = JSON.parse(
					readFileSync(join(session.sessionDir, "transcript.json"), "utf8"),
				);
				assert.ok(isJsonObject(diskTranscript) && Array.isArray(diskTranscript["items"]));
				assert.ok(JSON.stringify(diskTranscript["items"]).includes("tool_use"));
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("CLI --rpc JSONL server and -p --json headless, trace --verify, persistent mcp, and doctor work end-to-end", async () => {
	const root = mkdtempSync(join(tmpdir(), "fh-u5-cli-"));
	try {
		const homeDir = join(root, "home");
		const workdir = join(root, "work");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(workdir, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: workdir });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "init"], {
			cwd: workdir,
		});

		assert.throws(() => parseRpcCommand({ op: "submit", text: "" }));
		assert.throws(() => parseRpcCommand({ op: "unknown_op" }));

		let reqCount = 0;
		await withMockSseServer(
			(_req, _bodyText, res) => {
				reqCount += 1;
				if (reqCount % 2 === 1) {
					const callItem: JsonObject = {
						type: "function_call",
						call_id: `call_${reqCount}`,
						name: "bash",
						arguments: JSON.stringify({ command: 'echo "cli-ok" > out.txt' }),
					};
					writeResponsesSse(res, [
						{ type: "response.output_item.done", item: callItem },
						{
							type: "response.completed",
							response: {
								model: "gpt-6-astra",
								status: "completed",
								output: [callItem],
								usage: {
									input_tokens: 800,
									input_tokens_details: { cached_tokens: 0 },
									output_tokens: 30,
									output_tokens_details: { reasoning_tokens: 0 },
								},
							},
						},
					]);
				} else {
					const msgItem: JsonObject = {
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: "Done writing out.txt." }],
					};
					writeResponsesSse(res, [
						{ type: "response.output_text.delta", delta: "Done writing out.txt." },
						{ type: "response.output_item.done", item: msgItem },
						{
							type: "response.completed",
							response: {
								model: "gpt-6-astra",
								status: "completed",
								output: [msgItem],
								usage: {
									input_tokens: 950,
									input_tokens_details: { cached_tokens: 600 },
									output_tokens: 15,
									output_tokens_details: { reasoning_tokens: 0 },
								},
							},
						},
					]);
				}
			},
			async (baseUrl) => {
				const env = { FREEHANDTS_HOME: homeDir, OPENAI_API_KEY: "sk-test-local" };

				const headless = await runSubprocess(
					["-p", "Write out.txt", "--json", "--sandbox", "host", "--api-base", baseUrl, "--model", "gpt-6-astra"],
					env,
					workdir,
				);
				assert.equal(headless.code, 0, headless.stderr);
				const jsonLines = headless.stdout
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l) as JsonObject);
				assert.equal(jsonLines[0]?.["type"], "session");
				assert.equal(jsonLines[0]?.["schema"], 1);
				assert.ok(jsonLines.some((l) => l["type"] === "tool_start"));
				assert.ok(jsonLines.some((l) => l["type"] === "text"));
				assert.equal(jsonLines.at(-1)?.["type"], "result");
				assert.equal(jsonLines.at(-1)?.["status"], "done");
				assert.equal(readFileSync(join(workdir, "out.txt"), "utf8").trim(), "cli-ok");

				const traceCheck = await runSubprocess(["trace", "--verify"], env, workdir);
				assert.equal(traceCheck.code, 0, traceCheck.stderr);
				assert.match(traceCheck.stdout, /2 of 2 requests rebuild byte-for-byte/);

				const sessionId = String(jsonLines[0]?.["id"] ?? "");
				const htmlPath = join(root, "export.html");
				const expRes = await runSubprocess(
					["sessions", "export", sessionId.slice(0, 12), "-o", htmlPath],
					env,
					workdir,
				);
				assert.equal(expRes.code, 0, expRes.stderr);
				assert.ok(readFileSync(htmlPath, "utf8").includes("<!doctype html>"));

				rmSync(join(workdir, "out.txt"), { force: true });
				const rpcScript = [
					JSON.stringify({ id: "1", op: "ping" }),
					JSON.stringify({ id: "2", op: "submit", text: "Write out.txt via RPC" }),
					JSON.stringify({ id: "3", op: "undo" }),
					JSON.stringify({ id: "4", op: "bad_op" }),
				].join("\n") + "\n";

				const rpcRes = await runSubprocess(
					["--rpc", "--sandbox", "host", "--api-base", baseUrl, "--model", "gpt-6-astra"],
					env,
					workdir,
					rpcScript,
				);
				assert.equal(rpcRes.code, 0, rpcRes.stderr);
				const rpcMsgs = rpcRes.stdout
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l) as JsonObject);
				assert.equal(rpcMsgs[0]?.["type"], "ready");
				assert.ok(rpcMsgs.some((m) => m["type"] === "response" && m["id"] === "1" && m["ok"] === true));
				assert.ok(rpcMsgs.some((m) => m["type"] === "response" && m["id"] === "2" && m["ok"] === true));
				assert.ok(rpcMsgs.some((m) => m["type"] === "response" && m["id"] === "3" && m["ok"] === true));
				assert.ok(rpcMsgs.some((m) => m["type"] === "error" && m["id"] === "4"));
				assert.equal(existsSync(join(workdir, "out.txt")), false);

				const mockMcpPath = join(root, "cli-mcp.mjs");
				writeFileSync(
					mockMcpPath,
					[
						'import { createInterface } from "node:readline";',
						"const rl = createInterface({ input: process.stdin });",
						'rl.on("line", (line) => {',
						"  const msg = JSON.parse(line);",
						"  if (!('id' in msg)) return;",
						"  if (msg.method === 'initialize') {",
						"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }) + '\\n');",
						"  } else if (msg.method === 'tools/list') {",
						"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'greet', description: 'Greets user' }] } }) + '\\n');",
						"  } else if (msg.method === 'tools/call') {",
						"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `hello ${msg.params.arguments.who}` }] } }) + '\\n');",
						"  }",
						"});",
					].join("\n"),
					"utf8",
				);

				const addMcp = await runSubprocess(
					["mcp", "add", "greeter", "--", process.execPath, mockMcpPath],
					env,
					workdir,
				);
				assert.equal(addMcp.code, 0, addMcp.stderr);

				const listTools = await runSubprocess(["mcp", "tools", "greeter"], env, workdir);
				assert.equal(listTools.code, 0, listTools.stderr);
				assert.match(listTools.stdout, /greet\s+Greets user/);

				const callTool = await runSubprocess(
					["mcp", "call", "greeter", "greet", '{"who":"freehandts"}'],
					env,
					workdir,
				);
				assert.equal(callTool.code, 0, callTool.stderr);
				assert.equal(callTool.stdout.trim(), "hello freehandts");

				const docRes = await runSubprocess(["doctor"], env, workdir);
				assert.equal(docRes.code, 0, docRes.stdout + docRes.stderr);
				assert.match(docRes.stdout, /sandbox\s+host/);
				const fresh = join(root, "doctor-home");
				const freshEnv = { ...env, FREEHANDTS_HOME: fresh };
				const freshDoctor = await runSubprocess(["doctor"], freshEnv, workdir);
				assert.equal(freshDoctor.code, 0, freshDoctor.stdout + freshDoctor.stderr);
				assert.equal(existsSync(fresh), false);
				const native = await runSubprocess(["--sandbox", "native", "doctor"], freshEnv, workdir);
				assert.equal(native.code, nativeSandbox() ? 0 : 1, native.stdout + native.stderr);
				assert.match(native.stdout, /sandbox\s+native/);
			},
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("OKLCH color roundtrip, ContextSlam keyframes, and CSI-2026 DifferentialRegion behave deterministically", () => {
	for (const sample of ["#6ea8fe", "#e6e8ee", "#57ab5a", "#e5534b"]) {
		const [L, C, h] = oklchFromHex(sample);
		const rebuilt = hexFromOklch(L, C, h);
		assert.equal(rebuilt, sample);
	}

	const slam = new ContextSlam({
		beforeShare: 0.75,
		afterShare: 0.2,
		note: "60 -> 12 items",
		startSec: 100,
	});
	assert.equal(slam.edge(0), 75);
	assert.ok(slam.edge(SLAM_ARM + (SLAM_GO - SLAM_ARM) / 2) > 75);
	assert.ok(Math.abs(slam.edge(SLAM_HIT) - 20) < 0.01);
	assert.equal(slam.isDone(100 + SLAM_TOTAL / 30), true);

	const hitSec = 100 + (SLAM_TRAVEL + SLAM_WAIT + SLAM_HIT + 2) / 30;
	const rows = renderSlamStage({
		slam,
		width: 80,
		palette: PALETTES.dark,
		originCol: 20,
		originWidth: 24,
		nowSec: hitSec,
	});
	assert.equal(rows.length, 4);
	const ansi = rows.map(cellsToAnsi).join("\n");
	assert.ok(ansi.includes("The model edited its own context"));

	const stream = new PassThrough();
	const chunks: string[] = [];
	stream.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));
	const region = new DifferentialRegion(stream, true);
	region.update(["line-a", "line-b"]);
	region.update(["line-a", "line-b"]);
	assert.equal(chunks.length, 1);
	assert.ok(chunks[0]?.startsWith("\x1b[?2026h"));
	assert.ok(chunks[0]?.endsWith("\x1b[?2026l"));
});
