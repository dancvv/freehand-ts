import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createSession, exportSessionMarkdown, McpClient, mcpEndpointAddress, McpError } from "@freehandts/host";

test("MCP HTTP SSE returns immediately upon matching JSON-RPC result on keep-alive stream (#122)", async (t) => {
	const openSockets: Array<{ end: () => void }> = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (c: string) => { raw += c; });
		req.on("end", () => {
			const body = JSON.parse(raw) as { id?: number; method?: string };
			if (body.method === "notifications/initialized") {
				res.writeHead(202).end();
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const payload =
				body.method === "initialize"
					? { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }
					: { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping_tool" }] } };
			res.write(`data: ${JSON.stringify(payload)}\n\n`);
			// Intentionally keep stream open without calling res.end()!
			openSockets.push(res);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(async () => {
		for (const s of openSockets) s.end();
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");

	const client = new McpClient({ url: `http://127.0.0.1:${addr.port}/mcp` }, 3000);
	const started = Date.now();
	await client.connect();
	const tools = await client.listTools();
	const elapsed = Date.now() - started;
	await client.close();
	assert.equal(tools.length, 1);
	assert.equal(tools[0]?.["name"], "ping_tool");
	assert.ok(elapsed < 1500, `Expected immediate SSE return, took ${elapsed}ms`);
});

test("MCP stdio reports closed stdout cleanly when server stays alive (#127)", async () => {
	// Node child closes stdout fd 1 immediately while staying alive for 2s.
	const script = "const fs=require('fs'); fs.closeSync(1); setTimeout(()=>{}, 2000);";
	const client = new McpClient({ command: process.execPath, args: ["-e", script] }, 1500);
	await assert.rejects(
		() => client.connect(),
		(err: unknown) => err instanceof McpError && /closed its output before replying/i.test(err.message),
	);
	await client.close();
});

test("MCP Unix socket path measures UTF-8 bytes for non-ASCII home paths (#135)", { skip: process.platform === "win32" }, (t) => {
	const root = mkdtempSync(join(tmpdir(), "fh-mcp-utf8-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	// 32 CJK chars = 32 UTF-16 code units but 96 UTF-8 bytes!
	const cjkHome = join(root, "测试目录".repeat(8));
	mkdirSync(cjkHome, { recursive: true });
	const sock = mcpEndpointAddress("demo", { command: "echo" }, cjkHome);
	assert.match(basename(sock), /^fht-mcp-/);
	assert.ok(Buffer.byteLength(sock, "utf8") <= 96, `Socket path exceeds 96 UTF-8 bytes: ${Buffer.byteLength(sock, "utf8")}`);
});

test("MCP listTools rejects cyclic cursors and >50 pages instead of silent truncation (#136)", async (t) => {
	let mode: "cyclic" | "overflow" = "cyclic";
	let counter = 0;
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (c: string) => { raw += c; });
		req.on("end", () => {
			const body = JSON.parse(raw) as { id?: number; method?: string };
			if (body.method === "notifications/initialized") {
				res.writeHead(202).end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (body.method === "initialize") {
				res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }));
				return;
			}
			counter += 1;
			const nextCursor = mode === "cyclic" ? "same-cursor" : `page-${counter}`;
			res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: `t${counter}` }], nextCursor } }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");

	const client = new McpClient({ url: `http://127.0.0.1:${addr.port}/mcp` }, 3000);
	await client.connect();
	await assert.rejects(
		() => client.listTools(),
		(err: unknown) => err instanceof McpError && /invalid or repeated tools\/list cursor/i.test(err.message),
	);

	mode = "overflow";
	counter = 0;
	await assert.rejects(
		() => client.listTools(),
		(err: unknown) => err instanceof McpError && /exceeded 50 pages/i.test(err.message),
	);
	await client.close();
});

test("exportMarkdown closes unclosed console fences for interrupted bash tool calls (#132)", (t) => {
	const root = mkdtempSync(join(tmpdir(), "fh-export-fence-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "proj");
	mkdirSync(home);
	mkdirSync(cwd);
	const created = createSession({ cwd, homeDir: home, interactive: true });
	const journalPath = join(created.dir, "log", "journal.jsonl");
	mkdirSync(join(created.dir, "log"), { recursive: true });
	const events = [
		{ kind: "user", text: "Run sleep" },
		{ kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "sleep 60" }) },
		{ kind: "interrupt" },
		{ kind: "user", text: "Second turn after interrupt" },
		{ kind: "tool_call", tool: "bash", args: JSON.stringify({ command: "tail -f /dev/null" }) },
	];
	writeFileSync(journalPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

	const md = exportSessionMarkdown(created.dir);
	const fenceMatches = md.match(/^````/gm) ?? [];
	assert.equal(fenceMatches.length % 2, 0, `Expected balanced code fences, got:\n${md}`);
	assert.ok(md.includes("$ sleep 60\n````\n\n> ⏹ interrupted"), `Expected closed fence before interrupt:\n${md}`);
	assert.ok(md.includes("$ tail -f /dev/null\n````\n"), `Expected closed fence at EOF:\n${md}`);
});
