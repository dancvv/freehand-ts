import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Agent, getProvider, isJsonObject } from "@freehandts/core";
import {
	attachHooks,
	buildContextBlock,
	callMcpProxyEndpoint,
	collectUsageStats,
	createBashExecutor,
	createSession,
	exportSessionMarkdown,
	folderTrust,
	forkSession,
	formatMcpToolResultText,
	formatUsageStatsReport,
	listRemoteModels,
	McpClient,
	mcpEndpointAddress,
	SeatbeltBashExecutor,
	servePersistentMcpDaemon,
	setFolderTrust,
	SnapshotError,
	Snapshots,
	writeSettings,
} from "@freehandts/host";

test("SeatbeltBashExecutor allows workspace writes while blocking auth.json reads and outside writes", async (t) => {
	if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) {
		t.skip("macOS sandbox-exec not available");
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "fh-u4-sbx-"));
	try {
		const homeDir = join(root, "home");
		const workdir = join(root, "work");
		const outsideDir = join(root, "outside");
		const sessionDir = join(homeDir, "sessions", "s1");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(workdir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });

		const secretToken = "sk-top-secret-credential-999";
		const authPath = join(homeDir, "auth.json");
		const draftPath = join(homeDir, "ui", "draft.json");
		mkdirSync(join(homeDir, "ui"));
		writeFileSync(draftPath, "private draft");
		writeFileSync(authPath, JSON.stringify({ api_keys: { OPENAI_API_KEY: secretToken } }), { mode: 0o600 });

		const executor = createBashExecutor({ mode: "native", homeDir });
		assert.ok(executor instanceof SeatbeltBashExecutor);

		const out1 = join(sessionDir, "out1.txt");
		const res1 = await executor.execute({
			command: 'echo "hello-inside" > inside.txt && cat inside.txt',
			cwd: workdir,
			timeoutSec: 10,
			env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FREEHANDTS_SESSION: sessionDir },
			outputFilePath: out1,
			signal: new AbortController().signal,
		});
		assert.equal(res1.exitCode, 0);
		assert.equal(readFileSync(join(workdir, "inside.txt"), "utf8").trim(), "hello-inside");

		const out2 = join(sessionDir, "out2.txt");
		const res2 = await executor.execute({
			command: `cat "${authPath}" "${draftPath}"; echo changed > "${draftPath}"`,
			cwd: workdir,
			timeoutSec: 10,
			env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FREEHANDTS_SESSION: sessionDir },
			outputFilePath: out2,
			signal: new AbortController().signal,
		});
		assert.notEqual(res2.exitCode, 0);
		assert.ok(!readFileSync(out2, "utf8").includes(secretToken));
		assert.ok(!readFileSync(out2, "utf8").includes("private draft"));
		assert.equal(readFileSync(draftPath, "utf8"), "private draft");

		const outsideTarget = join(outsideDir, "escaped.txt");
		const out3 = join(sessionDir, "out3.txt");
		const res3 = await executor.execute({
			command: `echo "escaped" > "${outsideTarget}"`,
			cwd: workdir,
			timeoutSec: 10,
			env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FREEHANDTS_SESSION: sessionDir },
			outputFilePath: out3,
			signal: new AbortController().signal,
		});
		assert.notEqual(res3.exitCode, 0);
		assert.equal(existsSync(outsideTarget), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Snapshots borrows git objects, diffs without extra commits, undoes safely, and refuses post-turn conflicts", async () => {
	const root = mkdtempSync(join(tmpdir(), "fh-u4-snap-"));
	try {
		const homeDir = join(root, "home");
		const repoDir = join(root, "repo");
		const sessionDir = join(homeDir, "sessions", "s1");
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "config.json"), JSON.stringify({ workdir: repoDir }));

		execFileSync("git", ["init", "-q"], { cwd: repoDir });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "init"], {
			cwd: repoDir,
		});
		writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");

		const snaps = new Snapshots({ sessionDir, workdir: repoDir, homeDir });
		const cp1 = await snaps.checkpoint("turn 1");
		assert.ok(cp1);

		const alternatesPath = join(snaps.gitDir, "objects", "info", "alternates");
		assert.equal(existsSync(alternatesPath), true);

		const commitsBeforeDiff = Number(
			execFileSync("git", [`--git-dir=${snaps.gitDir}`, "rev-list", "--count", "HEAD"], {
				encoding: "utf8",
			}).trim(),
		);

		writeFileSync(join(repoDir, "app.ts"), "export const x = 2;\n", "utf8");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(join(repoDir, "src", "added.ts"), "export const y = 3;\n", "utf8");
		await new Promise((r) => setTimeout(r, 1020 - (Date.now() % 1000)));

		const d = await snaps.diff(cp1);
		assert.equal(d.files.length, 2);
		assert.ok(d.patch.includes("+export const x = 2;"));

		const commitsAfterDiff = Number(
			execFileSync("git", [`--git-dir=${snaps.gitDir}`, "rev-list", "--count", "HEAD"], {
				encoding: "utf8",
			}).trim(),
		);
		assert.equal(commitsAfterDiff, commitsBeforeDiff);

		await snaps.finishTurn(cp1);
		const undone = await snaps.undo({ requireEnd: true });
		assert.ok(undone);
		assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const x = 1;\n");
		assert.equal(existsSync(join(repoDir, "src", "added.ts")), false);

		const cp2 = await snaps.checkpoint("turn 2");
		assert.ok(cp2);
		writeFileSync(join(repoDir, "app.ts"), "export const x = 10;\n", "utf8");
		await snaps.finishTurn(cp2);

		writeFileSync(join(repoDir, "app.ts"), "export const x = 999; // manual user edit\n", "utf8");
		await assert.rejects(
			async () => {
				await snaps.undo({ requireEnd: true });
			},
			(err: unknown) => err instanceof SnapshotError,
		);
		assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), "export const x = 999; // manual user edit\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("McpClient and persistent MCP daemon list paginated tools and execute tool calls over Unix socket", async () => {
	const root = mkdtempSync(join(tmpdir(), "fh-u4-mcp-"));
	try {
		const homeDir = join(root, "home");
		const serverScript = join(root, "mock-mcp.mjs");
		const onePxPngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		writeFileSync(
			serverScript,
			[
				'import { createInterface } from "node:readline";',
				"const rl = createInterface({ input: process.stdin });",
				'rl.on("line", (line) => {',
				"  const msg = JSON.parse(line);",
				"  if (!('id' in msg)) return;",
				"  if (msg.method === 'initialize') {",
				"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock' } } }) + '\\n');",
				"  } else if (msg.method === 'tools/list') {",
				"    if (!msg.params?.cursor) {",
				"      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_text', description: 'Echoes text' }], nextCursor: 'p2' } }) + '\\n');",
				"    } else {",
				"      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'snap_img', description: 'Returns image' }] } }) + '\\n');",
				"    }",
				"  } else if (msg.method === 'tools/call') {",
				"    if (msg.params.name === 'echo_text') {",
				"      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `got:${msg.params.arguments.msg}` }] } }) + '\\n');",
				"    } else {",
				`      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'image', mimeType: 'image/png', data: '${onePxPngBase64}' }] } }) + '\\n');`,
				"    }",
				"  }",
				"});",
			].join("\n"),
			"utf8",
		);

		const spec = { command: process.execPath, args: [serverScript] };
		const direct = new McpClient(spec, 10_000);
		await direct.connect();
		const tools = await direct.listTools();
		assert.deepEqual(
			tools.map((t) => t["name"]),
			["echo_text", "snap_img"],
		);
		const imgRes = await direct.callTool("snap_img", {});
		const saveDir = join(root, "saved");
		mkdirSync(saveDir, { recursive: true });
		const formatted = formatMcpToolResultText(imgRes, saveDir);
		assert.match(formatted, /\[image \(image\/png\) saved to .*image-1\.png\]/);
		assert.equal(existsSync(join(saveDir, "image-1.png")), true);
		await direct.close();

		const endpoint = mcpEndpointAddress("demo", spec, homeDir);
		const daemonPromise = servePersistentMcpDaemon("demo", spec, { homeDir, idleMs: 30_000 });
		for (let i = 0; i < 40 && !existsSync(endpoint); i += 1) {
			await new Promise((r) => setTimeout(r, 25));
		}
		const ping = await callMcpProxyEndpoint(endpoint, { op: "ping" }, 5_000);
		assert.equal(ping["ok"], true);
		const callReply = await callMcpProxyEndpoint(
			endpoint,
			{ op: "call", tool: "echo_text", arguments: { msg: "via-daemon" } },
			5_000,
		);
		const inner = callReply["result"];
		assert.ok(isJsonObject(inner));
		assert.equal(formatMcpToolResultText(inner), "got:via-daemon");
		await callMcpProxyEndpoint(endpoint, { op: "stop" }, 5_000);
		await daemonPromise;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("folder trust gates repo AGENTS.md and skills, hooks block forbidden bash, and session fork + stats work", async () => {
	const root = mkdtempSync(join(tmpdir(), "fh-u4-sess-"));
	try {
		const homeDir = join(root, "home");
		const repoDir = join(root, "repo");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(join(repoDir, ".agents", "skills", "deploy-helper"), { recursive: true });
		mkdirSync(join(homeDir, "skills", "personal-skill"), { recursive: true });

		writeFileSync(join(homeDir, "AGENTS.md"), "Always run unit tests.\n", "utf8");
		writeFileSync(join(repoDir, "AGENTS.md"), "Repo secret rule: use npm test.\n", "utf8");
		writeFileSync(
			join(repoDir, ".agents", "skills", "deploy-helper", "SKILL.md"),
			"---\nname: deploy-helper\ndescription: Deploys staging builds\n---\nBody\n",
			"utf8",
		);
		writeFileSync(
			join(homeDir, "skills", "personal-skill", "SKILL.md"),
			"---\nname: personal-skill\ndescription: Personal notes\n---\nBody\n",
			"utf8",
		);

		const hookScript = join(root, "guard.mjs");
		writeFileSync(
			hookScript,
			[
				'import { readFileSync } from "node:fs";',
				'const ev = JSON.parse(readFileSync(0, "utf8"));',
				'if (String(ev.command || "").includes("rm -rf")) {',
				'  process.stderr.write("destructive rm refused by policy\\n");',
				"  process.exit(2);",
				"}",
			].join("\n"),
			"utf8",
		);

		writeSettings(
			{
				mcp_servers: { localdb: { command: "sqlite-mcp" } },
				hooks: {
					pre_bash: [{ command: `"${process.execPath}" "${hookScript}"`, timeout_s: 5 }],
				},
			},
			homeDir,
		);

		assert.equal(folderTrust(repoDir, homeDir), null);
		const untrustedCtx = buildContextBlock(repoDir, { project: false, homeDir });
		assert.ok(untrustedCtx.includes("<user_instructions"));
		assert.ok(untrustedCtx.includes("personal-skill"));
		assert.ok(untrustedCtx.includes("<mcp_servers>"));
		assert.equal(untrustedCtx.includes("Repo secret rule"), false);
		assert.equal(untrustedCtx.includes("deploy-helper"), false);

		await setFolderTrust(repoDir, true, homeDir);
		assert.equal(folderTrust(repoDir, homeDir), true);
		const trustedCtx = buildContextBlock(repoDir, { project: true, homeDir });
		assert.ok(trustedCtx.includes("Repo secret rule"));
		assert.ok(trustedCtx.includes("deploy-helper"));

		const s1 = createSession({
			cwd: repoDir,
			interactive: true,
			overrides: { model: "gpt-6-astra" },
			homeDir,
		});
		const agent = new Agent({ sessionDir: s1.dir, homeDir, logToStderr: false });
		agent.start();
		attachHooks(agent, s1.dir, repoDir, homeDir);
		assert.ok(agent.preBashHook);
		const blockedReason = await agent.preBashHook("rm -rf /tmp/foo");
		assert.equal(blockedReason, "destructive rm refused by policy");
		const allowedReason = await agent.preBashHook("echo safe");
		assert.equal(allowedReason, null);

		agent.items.push(
			getProvider(agent.cfg.provider).user([{ type: "input_text", text: `${trustedCtx}Fix the parser bug` }]),
		);
		agent.journal("user", { text: `${trustedCtx}Fix the parser bug` });
		agent.journal("assistant", { text: "Fixed parser.ts and verified tests." });
		agent.meta.turn = 2;
		agent.meta.model_calls = 2;
		agent.meta.input_tokens = 10_000;
		agent.meta.cached_tokens = 6_000;
		agent.meta.output_tokens = 500;
		agent.meta.cost_usd = 0.071;
		agent.saveTranscript();
		agent.saveMeta();

		const md = exportSessionMarkdown(s1.dir);
		assert.ok(md.includes("# Fix the parser bug"));
		assert.ok(md.includes("## Model"));
		assert.equal(md.includes("<environment>"), false);

		const forkedDir = forkSession(s1.dir, { homeDir });
		const forkedSessionJson = JSON.parse(readFileSync(join(forkedDir, "session.json"), "utf8")) as { title?: string };
		assert.equal(forkedSessionJson.title, "Fix the parser bug (branch)");

		const codexDir = join(root, "codex");
		mkdirSync(codexDir, { recursive: true });
		writeFileSync(
			join(codexDir, "rollout-1.jsonl"),
			[
				JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
				JSON.stringify({
					type: "event_msg",
					payload: {
						type: "token_count",
						info: { total_token_usage: { input_tokens: 20_000, cached_input_tokens: 10_000, output_tokens: 1_000 } },
					},
				}),
			].join("\n"),
			"utf8",
		);
		const stats = collectUsageStats({
			days: 7,
			homeDir,
			codexSessionsDir: codexDir,
			claudeProjectsDir: join(root, "empty-claude"),
		});
		const lines = formatUsageStatsReport(stats, false);
		assert.ok(lines.some((l) => l.startsWith("FreeHandTS")));
		assert.ok(lines.some((l) => l.startsWith("Codex")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("listRemoteModels parses native Google AI Studio /v1beta/models with x-goog-api-key header", async () => {
	let receivedGoogKey = "";
	const srv = createServer((req, res) => {
		receivedGoogKey = String(req.headers["x-goog-api-key"] ?? "");
		res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
		res.end(
			JSON.stringify({
				models: [
					{
						name: "models/gemini-3.5-flash-lite",
						displayName: "Gemini 3.5 Flash Lite",
						inputTokenLimit: 1_048_576,
					},
				],
			}),
		);
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
	const addr = srv.address();
	const port = addr && typeof addr === "object" ? addr.port : 0;
	try {
		const models = await listRemoteModels(
			"test-gem-key",
			`http://127.0.0.1:${port}/generativelanguage.googleapis.com/v1beta`,
		);
		assert.equal(receivedGoogKey, "test-gem-key");
		assert.deepEqual(models, [
			{ slug: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite", context_window: 1_048_576 },
		]);
	} finally {
		srv.closeAllConnections();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
});
