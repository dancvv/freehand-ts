import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	Agent,
	AnthropicProvider,
	AuthStore,
	DEFAULT_CONFIG,
	filterEnv,
	HTTPStatusError,
	logoutChatGpt,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	parseAgentConfig,
	type ProviderSendContext,
} from "@freehandts/core";
import { ProxiedWebSocket } from "../../packages/core/dist/ws-proxy.js";
import {
	autoTitleSession,
	cleanTitle,
	configuredSandboxMode,
	createSession,
	folderTrust,
	sessionInfo,
	sessionSandboxConfig,
	setFolderTrust,
} from "@freehandts/host";
import { runCli } from "@freehandts/cli";
import {
	AcpError,
	AcpTurnTranslator,
	convertAcpPromptBlocks,
	JSONRPC_INVALID_PARAMS,
} from "../../packages/cli/dist/acp-protocol.js";

const TINY_PNG = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
	"hex",
);

function makeTempDir(t: test.TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("Agent uses real transcript_path, preserves custom reasoning_effort, supports glob [...] filters, and keeps unknown-cost max_cost_usd running", async (t) => {
	const root = makeTempDir(t, "fht-align-p1-");
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });

	// Custom reasoning_effort preserved verbatim
	const parsed = parseAgentConfig({ reasoning_effort: "minimal" });
	assert.equal(parsed.reasoning_effort, "minimal");

	// Glob [...] and [!...] support in shell_environment_policy
	const filtered = filterEnv(
		{ APP_A: "1", APP_B: "2", APP_C: "3", KEEP_1: "ok" },
		{ inherit: "all", exclude: ["APP_[AB]"] },
	);
	assert.deepEqual(filtered, { APP_C: "3", KEEP_1: "ok" });

	const filteredNeg = filterEnv(
		{ VAR_1: "a", VAR_2: "b", VAR_9: "c" },
		{ inherit: "all", include_only: ["VAR_[!2]"] },
	);
	assert.deepEqual(filteredNeg, { VAR_1: "a", VAR_9: "c" });

	// Glob character class edge cases: [^a], []a], [!]a], and reversed range [z-a]
	const caretClass = filterEnv(
		{ "X^": "1", Xa: "2", "X\\": "3", Xb: "4" },
		{ inherit: "all", include_only: ["X[^a]"] },
	);
	assert.deepEqual(caretClass, { "X^": "1", Xa: "2" });

	const leadingBracket = filterEnv(
		{ "X]": "1", Xa: "2", Xb: "3" },
		{ inherit: "all", include_only: ["X[]a]"] },
	);
	assert.deepEqual(leadingBracket, { "X]": "1", Xa: "2" });

	const negatedLeadingBracket = filterEnv(
		{ "X]": "1", Xa: "2", Xb: "3", "XXa]": "4" },
		{ inherit: "all", include_only: ["X[!]a]"] },
	);
	assert.deepEqual(negatedLeadingBracket, { Xb: "3" });

	const reversedRange = filterEnv(
		{ A: "1", B: "2" },
		{ inherit: "all", exclude: ["[z-a]"] },
	);
	assert.deepEqual(reversedRange, { A: "1", B: "2" });

	// Real transcript_path + unknown-cost max_cost_usd does not abort after turn 1
	let calls = 0;
	const srv = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => { body += chunk; });
		req.on("end", () => {
			calls += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `resp_${calls}`,
					model: "custom-unknown-pricing-model",
					status: "completed",
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `ok-${calls}` }] }],
					usage: { input_tokens: 100, output_tokens: 10 },
				}),
			);
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(() => { srv.closeAllConnections(); srv.close(); });
	const addr = srv.address() as net.AddressInfo;

	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			...DEFAULT_CONFIG,
			provider: "openai-responses",
			model: "custom-unknown-pricing-model",
			api_base: `http://127.0.0.1:${addr.port}/v1`,
			auth: "none",
			stream: false,
			max_cost_usd: 1.0,
		}),
		"utf8",
	);
	const agent = new Agent({ sessionDir, homeDir: root, logToStderr: false });
	agent.start();
	assert.ok(agent.prompt.includes(join(sessionDir, "transcript.json")));
	assert.equal(agent.prompt.includes("$FREEHANDTS_SESSION/transcript.json"), false);

	const r1 = await agent.submit("first");
	assert.equal(r1.status, "replied");
	assert.equal(agent.meta.cost_known, false);
	const r2 = await agent.submit("second");
	assert.equal(r2.status, "replied");
	assert.equal(calls, 2);
});

test("Provider headers scope x-session-id to OpenRouter and WebSocket tunnels through HTTP CONNECT proxy", async (t) => {
	// 1. Header parity for Anthropic vs OpenAI Chat vs OpenRouter
	const seenHeaders: Array<{ path: string; headers: http.IncomingHttpHeaders }> = [];
	const srv = http.createServer((req, res) => {
		req.resume();
		seenHeaders.push({ path: req.url ?? "", headers: req.headers });
		res.writeHead(200, { "Content-Type": "application/json" });
		if ((req.url ?? "").includes("/messages")) {
			res.end(JSON.stringify({ id: "m1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }));
		} else {
			res.end(JSON.stringify({ id: "c1", model: "gpt-4o", choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
		}
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(() => { srv.closeAllConnections(); srv.close(); });
	const addr = srv.address() as net.AddressInfo;

	const baseCtx = (provider: "anthropic" | "openai-chat"): ProviderSendContext => ({
		cfg: {
			...DEFAULT_CONFIG,
			provider,
			api_base: `http://127.0.0.1:${addr.port}/v1`,
			model: provider === "anthropic" ? "claude-sonnet-4-6" : "gpt-4o",
			auth: "none",
			stream: false,
			prompt_cache_key: true,
		},
		prompt: "sys",
		items: [provider === "anthropic" ? { role: "user", content: [{ type: "text", text: "hi" }] } : { role: "user", content: "hi" }],
		tools: [],
		sessionId: "sess-hdr-check",
		token: null,
		credentialKind: "none",
		signal: new AbortController().signal,
		steerable: false,
		wsDisabled: true,
		requestEnds: [],
		noStreamOptions: false,
		setNoStreamOptions() {},
		updateRequestEnds() {},
		registerSteer() {},
		fallbackHttp() {},
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
	});

	await new AnthropicProvider().send(baseCtx("anthropic"));
	await new OpenAIChatProvider().send(baseCtx("openai-chat"));
	assert.equal(seenHeaders[0]?.headers["x-session-id"], undefined);
	assert.equal(seenHeaders[1]?.headers["x-session-id"], undefined);

	// 2. WebSocket live response.steer through an HTTP CONNECT proxy
	const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
	const encodeServerText = (text: string): Buffer => {
		const payload = Buffer.from(text, "utf8");
		const header = payload.length < 126
			? Buffer.from([0x81, payload.length])
			: Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
		return Buffer.concat([header, payload]);
	};
	let wsUpgraded = false;
	const wsServer = http.createServer((_req, res) => {
		res.writeHead(404);
		res.end();
	});
	const upgradedSockets = new Set<net.Socket>();
	wsServer.on("upgrade", (req, socket) => {
		wsUpgraded = true;
		upgradedSockets.add(socket as net.Socket);
		socket.once("close", () => upgradedSockets.delete(socket as net.Socket));
		const key = String(req.headers["sec-websocket-key"] ?? "");
		const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		socket.once("data", () => {
			socket.write(
				encodeServerText(
					JSON.stringify({
						type: "response.completed",
						response: {
							id: "resp_ws_proxy_1",
							model: "gpt-6-astra",
							status: "completed",
							output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "via-proxy-ws" }] }],
							usage: { input_tokens: 10, output_tokens: 5 },
						},
					}),
				),
			);
		});
	});
	await new Promise<void>((resolve) => wsServer.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		for (const s of upgradedSockets) s.destroy();
		wsServer.closeAllConnections();
		wsServer.close();
	});
	const wsAddr = wsServer.address() as net.AddressInfo;

	let connectCount = 0;
	const proxyServer = http.createServer((_req, res) => {
		res.writeHead(405);
		res.end();
	});
	const proxySockets = new Set<net.Socket>();
	proxyServer.on("connect", (req, clientSocket, head) => {
		connectCount += 1;
		const [host, portStr] = String(req.url ?? "").split(":");
		const upstream = net.connect(Number(portStr), host, () => {
			proxySockets.add(clientSocket as net.Socket);
			proxySockets.add(upstream);
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});
		upstream.on("close", () => { proxySockets.delete(upstream); clientSocket.destroy(); });
		clientSocket.on("close", () => { proxySockets.delete(clientSocket as net.Socket); upstream.destroy(); });
		upstream.on("error", () => clientSocket.destroy());
		clientSocket.on("error", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		for (const s of proxySockets) s.destroy();
		proxyServer.closeAllConnections();
		proxyServer.close();
	});
	const proxyAddr = proxyServer.address() as net.AddressInfo;

	const prevHttpProxy = process.env["HTTP_PROXY"];
	const prevNoProxy = process.env["NO_PROXY"];
	process.env["HTTP_PROXY"] = `http://127.0.0.1:${proxyAddr.port}`;
	process.env["NO_PROXY"] = "";
	t.after(() => {
		if (prevHttpProxy === undefined) delete process.env["HTTP_PROXY"];
		else process.env["HTTP_PROXY"] = prevHttpProxy;
		if (prevNoProxy === undefined) delete process.env["NO_PROXY"];
		else process.env["NO_PROXY"] = prevNoProxy;
	});

	let transport = "";
	const resp = await new OpenAIResponsesProvider().send({
		cfg: {
			...DEFAULT_CONFIG,
			provider: "openai-responses",
			api_base: `http://127.0.0.1:${wsAddr.port}/v1`,
			model: "gpt-6-astra",
			auth: "none",
			stream: true,
			mid_turn_steering: true,
		},
		prompt: "sys",
		items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
		tools: [],
		sessionId: "sess-ws-proxy",
		token: null,
		credentialKind: "none",
		signal: new AbortController().signal,
		steerable: true,
		wsDisabled: false,
		requestEnds: [],
		noStreamOptions: false,
		setNoStreamOptions() {},
		updateRequestEnds() {},
		registerSteer() {},
		fallbackHttp() {},
		setTransport(tr) { transport = tr; },
		recordSending() {},
		recordAttemptFailure() {},
		accountIntermediate() {},
		onStream() {},
	});
	assert.equal(connectCount, 1);
	assert.equal(wsUpgraded, true);
	assert.equal(transport, "websocket");
	assert.equal(resp.response_id, "resp_ws_proxy_1");

	// Non-101 split-packet JSON error body + Retry-After header propagation
	const errSockets = new Set<net.Socket>();
	const errTarget = net.createServer((sock) => {
		errSockets.add(sock);
		sock.on("close", () => errSockets.delete(sock));
		sock.once("data", () => {
			const payload = JSON.stringify({ error: { code: "usage_limit_reached", message: "Plan quota exhausted" } });
			const headers = [
				"HTTP/1.1 429 Too Many Requests",
				"Content-Type: application/json",
				"Retry-After: 42",
				`Content-Length: ${Buffer.byteLength(payload)}`,
				"",
				"",
			].join("\r\n");
			sock.write(headers);
			setTimeout(() => {
				if (!sock.destroyed) sock.end(payload);
			}, 25);
		});
	});
	await new Promise<void>((resolve) => errTarget.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		for (const s of errSockets) s.destroy();
		errTarget.close();
	});
	const errAddr = errTarget.address() as net.AddressInfo;

	const wsErr = await new Promise<unknown>((resolve) => {
		const ws = new ProxiedWebSocket(
			`ws://127.0.0.1:${errAddr.port}/v1/responses`,
			{},
			new URL(`http://127.0.0.1:${proxyAddr.port}`),
		);
		ws.addEventListener("error", (ev) => resolve(ev.error));
	});
	assert.ok(wsErr instanceof HTTPStatusError);
	assert.equal(wsErr.status, 429);
	assert.equal(wsErr.retryAfterSec, 42);
	assert.match(wsErr.body, /usage_limit_reached/);
});

test("ChatGPT logout revokes refresh_token and clears tokens while preserving client registration", async (t) => {
	const home = makeTempDir(t, "fht-align-logout-");
	let revokedToken = "";
	const srv = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => { body += c; });
		req.on("end", () => {
			if (req.url === "/.well-known/openid-configuration") {
				const addr = srv.address() as net.AddressInfo;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ revocation_endpoint: `http://127.0.0.1:${addr.port}/revoke` }));
				return;
			}
			if (req.url === "/revoke") {
				revokedToken = new URLSearchParams(body).get("token") ?? "";
				res.writeHead(200);
				res.end("");
				return;
			}
			res.writeHead(404);
			res.end();
		});
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	t.after(() => { srv.closeAllConnections(); srv.close(); });
	const addr = srv.address() as net.AddressInfo;
	const prevAuthBase = process.env["FREEHANDTS_AUTH_BASE"];
	process.env["FREEHANDTS_AUTH_BASE"] = `http://127.0.0.1:${addr.port}`;
	t.after(() => {
		if (prevAuthBase === undefined) delete process.env["FREEHANDTS_AUTH_BASE"];
		else process.env["FREEHANDTS_AUTH_BASE"] = prevAuthBase;
	});

	const store = new AuthStore(home);
	store.save({
		active: "sub-1",
		accounts: {
			"sub-1": {
				subject: "sub-1",
				email: "one@example.com",
				client_id: "client-1",
				ext_agent_host_id: "host-1",
				access_token: "at-1",
				refresh_token: "rt-secret-123",
				plan_usage: true,
				expires_at: Math.floor(Date.now() / 1000) + 3600,
			},
			"sub-2": {
				subject: "sub-2",
				email: "two@example.com",
				client_id: "client-2",
				ext_agent_host_id: "host-1",
				access_token: "at-2",
				refresh_token: "rt-other-456",
				plan_usage: true,
				expires_at: Math.floor(Date.now() / 1000) + 3600,
			},
		},
		api_keys: {},
	});
	const res = await logoutChatGpt(store);
	assert.deepEqual(res, { signedIn: true, revoked: true });
	assert.equal(revokedToken, "rt-secret-123");
	assert.equal(store.hasLogin(), false);
	const after = store.activeAccount();
	assert.ok(after);
	assert.equal(after.subject, "sub-1");
	assert.equal(after.client_id, "client-1");
	assert.equal(after.refresh_token, undefined);
	assert.equal(after.access_token, undefined);
});

test("Sandbox defaults to host without policy file, linked worktree does not auto-inherit trust, and autoTitleSession names session", async (t) => {
	const home = makeTempDir(t, "fht-align-p3-home-");
	const work = makeTempDir(t, "fht-align-p3-repo-");

	// Legacy home without sandbox-policies/new-install-host still defaults to host
	mkdirSync(join(home, "ui", "drafts", "old"), { recursive: true });
	assert.equal(configuredSandboxMode(home), "host");

	// Session missing sandbox-policies/<hash>.json falls back to host (not native)
	const created = createSession({ cwd: work, homeDir: home });
	rmSync(join(home, "sandbox-policies"), { recursive: true, force: true });
	assert.equal(sessionSandboxConfig(created.dir, home).mode, "host");

	// Linked worktree does NOT inherit main repo trust automatically
	execFileSync("git", ["init", "-q"], { cwd: work });
	execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: work });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: work });
	writeFileSync(join(work, "a.txt"), "hi\n", "utf8");
	execFileSync("git", ["add", "a.txt"], { cwd: work });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: work });
	const wt = join(makeTempDir(t, "fht-align-wt-"), "branch-wt");
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wt], { cwd: work });
	t.after(() => {
		try { execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: work }); } catch {}
	});

	await setFolderTrust(work, true, home);
	assert.equal(folderTrust(work, home), true);
	assert.equal(folderTrust(wt, home), null);

	// cleanTitle + autoTitleSession
	assert.equal(cleanTitle('**Title: "Fix WebSocket proxy tunneling."**'), "Fix WebSocket proxy tunneling");
	const titleSrv = http.createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: "t1",
				model: "gpt-6-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Fix Proxy Tunnel" }] }],
				usage: { input_tokens: 15, output_tokens: 4 },
			}),
		);
	});
	await new Promise<void>((resolve) => titleSrv.listen(0, "127.0.0.1", resolve));
	t.after(() => { titleSrv.closeAllConnections(); titleSrv.close(); });
	const addr = titleSrv.address() as net.AddressInfo;

	const s = createSession({
		cwd: work,
		homeDir: home,
		overrides: {
			provider: "openai-responses",
			model: "gpt-6-astra",
			api_base: `http://127.0.0.1:${addr.port}/v1`,
			auth: "none",
			stream: false,
		},
	});
	mkdirSync(join(s.dir, "log"), { recursive: true });
	writeFileSync(
		join(s.dir, "log", "journal.jsonl"),
		`${JSON.stringify({ kind: "user", text: "Please fix proxy tunnel" })}\n${JSON.stringify({ kind: "assistant", text: "Sure, I will fix it." })}\n`,
		"utf8",
	);
	const generated = await autoTitleSession(s.dir, { homeDir: home });
	assert.equal(generated, "Fix Proxy Tunnel");
	assert.equal(sessionInfo(s.dir)?.title, "Fix Proxy Tunnel");
});

test("ACP validates prompt media and emits retry notices, and CLI rejects positional + -p", async (t) => {
	// ACP rejects invalid image magic bytes
	assert.throws(
		() => convertAcpPromptBlocks([{ type: "image", data: Buffer.from("not-a-png").toString("base64"), mimeType: "image/png" }]),
		(err: unknown) => err instanceof AcpError && err.code === JSONRPC_INVALID_PARAMS,
	);
	// ACP enforces max 8 images
	const nineImages = Array.from({ length: 9 }, () => ({
		type: "image",
		data: TINY_PNG.toString("base64"),
		mimeType: "image/png",
	}));
	assert.throws(
		() => convertAcpPromptBlocks(nineImages),
		(err: unknown) => err instanceof AcpError && err.code === JSONRPC_INVALID_PARAMS,
	);
	// ACP rejects non-image binary embedded resource
	assert.throws(
		() => convertAcpPromptBlocks([{
			type: "resource",
			resource: { uri: "file:///tmp/a.bin", mimeType: "application/octet-stream", blob: Buffer.from([0, 1, 2, 3]).toString("base64") },
		}]),
		(err: unknown) => err instanceof AcpError && err.code === JSONRPC_INVALID_PARAMS,
	);
	// ACP emits retry notice
	const translator = new AcpTurnTranslator({ terminalOutput: false, sessionCompaction: false });
	const updates = translator.translate({ type: "retry", reason: "502", status: 502, waitS: 1, attempt: 1, maxRetries: 3, layer: "request", detail: "bad gateway" });
	assert.equal(updates.length, 1);
	assert.ok(JSON.stringify(updates[0]).includes("[Retrying the model request; partial output may repeat.]"));

	// CLI rejects both positional prompt and -p
	const home = makeTempDir(t, "fht-align-cli-");
	let errText = "";
	const code = await runCli(["positional", "-p", "flag-prompt"], {
		homeDir: home,
		cwd: home,
		stdout: { write: () => true } as unknown as NodeJS.WriteStream,
		stderr: { write: (s: string) => { errText += s; return true; } } as unknown as NodeJS.WriteStream,
	});
	assert.equal(code, 2);
	assert.match(errText, /not both/i);
});
