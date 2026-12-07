import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startWebServer } from "../dist/web-server.js";

function rpcCall(port, token, windowId, channel, value) {
	return new Promise((resolve, reject) => {
		const body = JSON.stringify(value === undefined ? {} : { value });
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method: "POST",
				path: `/api/rpc/${encodeURIComponent(channel)}`,
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					"Content-Length": String(Buffer.byteLength(body)),
					"X-Freehand-Window-Id": windowId,
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					try {
						resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
					} catch (err) {
						reject(err);
					}
				});
			},
		);
		req.on("error", reject);
		req.write(body);
		req.end();
	});
}

function openSse(port, token, windowId, options = {}) {
	const params = new URLSearchParams({ windowId });
	if (options.lastEventIdQuery) params.set("lastEventId", options.lastEventIdQuery);
	if (options.resync) params.set("resync", "1");
	const headers = { Authorization: `Bearer ${token}` };
	if (options.lastEventIdHeader) headers["Last-Event-ID"] = options.lastEventIdHeader;

	const frames = [];
	const waiters = [];
	let buffer = "";
	let closed = false;
	let req;
	let response;

	const notify = () => {
		while (waiters.length > 0) {
			const w = waiters[0];
			if (w.predicate(frames, closed)) {
				waiters.shift();
				w.resolve();
			} else {
				break;
			}
		}
	};

	const parseChunk = (text) => {
		buffer += text;
		for (;;) {
			const sep = buffer.indexOf("\n\n");
			if (sep < 0) break;
			const rawBlock = buffer.slice(0, sep);
			buffer = buffer.slice(sep + 2);
			let event = "message";
			let id = null;
			let retry = null;
			const dataLines = [];
			for (const line of rawBlock.split("\n")) {
				if (!line || line.startsWith(":")) continue;
				const idx = line.indexOf(":");
				const field = idx < 0 ? line : line.slice(0, idx);
				const val = idx < 0 ? "" : line.slice(idx + 1).replace(/^ /, "");
				if (field === "event") event = val;
				else if (field === "id") id = val;
				else if (field === "retry") retry = Number(val);
				else if (field === "data") dataLines.push(val);
			}
			if (dataLines.length > 0 || id !== null) {
				let parsed = null;
				const rawData = dataLines.join("\n");
				if (rawData) {
					try {
						parsed = JSON.parse(rawData);
					} catch {
						parsed = rawData;
					}
				}
				frames.push({ event, id, retry, data: parsed });
				notify();
			}
		}
	};

	const ready = new Promise((resolve, reject) => {
		req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method: "GET",
				path: `/api/events?${params.toString()}`,
				headers,
			},
			(res) => {
				response = res;
				if (res.statusCode !== 200) {
					reject(new Error(`Unexpected SSE status ${res.statusCode}`));
					return;
				}
				res.setEncoding("utf8");
				res.on("data", parseChunk);
				res.on("end", () => {
					closed = true;
					notify();
				});
				res.on("close", () => {
					closed = true;
					notify();
				});
				resolve();
			},
		);
		req.on("error", () => {
			closed = true;
			notify();
		});
		req.end();
	});

	const waitUntil = (predicate, label, timeoutMs = 10_000) =>
		new Promise((resolve, reject) => {
			if (predicate(frames, closed)) {
				resolve();
				return;
			}
			const timer = setTimeout(() => {
				reject(new Error(`Timed out waiting for ${label}. Got ${frames.length} frames, closed=${closed}`));
			}, timeoutMs);
			waiters.push({
				predicate,
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
			});
		});

	const close = () => {
		closed = true;
		try {
			req?.destroy();
			response?.destroy();
		} catch {}
	};

	return { ready, frames, waitUntil, close, isClosed: () => closed };
}

test("web SSE replays contiguous missed mid-turn frames, isolates windows, resyncs on ring eviction & server restart", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-web-sse-replay-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const stateFile = join(root, "web-workspace.json");
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });

	let holdRelease = null;
	const model = "gpt-6.1-sol";
	const fakeApi = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const lastUser = [...(body.input ?? [])].reverse().find((item) => item.role === "user");
		const text = JSON.stringify(lastUser ?? "");
		res.writeHead(200, { "content-type": "text/event-stream" });

		if (text.includes("HOLD_REPLAY")) {
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Part 1. " })}\n\n`);
			await new Promise((resolve) => {
				holdRelease = resolve;
			});
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Part 2. " })}\n\n`);
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Part 3 complete." })}\n\n`);
			res.write(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Part 1. Part 2. Part 3 complete." }] }],
					usage: { input_tokens: 15, output_tokens: 15 },
				},
			})}\n\n`);
			res.end();
			return;
		}

		if (text.includes("BURST_OVERFLOW")) {
			let full = "";
			for (let i = 0; i < 20; i += 1) {
				const piece = `chunk-${i} `;
				full += piece;
				res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: piece })}\n\n`);
			}
			res.write(`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					model,
					output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: full.trim() }] }],
					usage: { input_tokens: 20, output_tokens: 40 },
				},
			})}\n\n`);
			res.end();
			return;
		}

		const reply = `Echo reply (${text.includes("WIN_B") ? "B" : "A"})`;
		res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: reply })}\n\n`);
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }],
				usage: { input_tokens: 10, output_tokens: 8 },
			},
		})}\n\n`);
		res.end();
	});
	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${fakeApi.address().port}`,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	}));

	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	let webServer = null;
	const openStreams = [];
	t.after(async () => {
		holdRelease?.();
		for (const s of openStreams) s.close();
		await webServer?.close();
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		fakeApi.closeAllConnections?.();
		await new Promise((done) => fakeApi.close(done));
		await rm(root, { recursive: true, force: true });
	});

	webServer = await startWebServer({
		port: 0,
		host: "127.0.0.1",
		projectDir: project,
		stateFile,
		sseRingMaxFrames: 12,
	});
	const winA = "win_aaaa_1111";
	const winB = "win_bbbb_2222";

	// Create distinct sessions in Window A and Window B
	const newA = await rpcCall(webServer.port, webServer.token, winA, "freehand:new-session");
	assert.equal(newA.json.ok, true);
	const sessionA = newA.json.data.session.meter.sessionId;
	const newB = await rpcCall(webServer.port, webServer.token, winB, "freehand:new-session");
	assert.equal(newB.json.ok, true);
	const sessionB = newB.json.data.session.meter.sessionId;
	assert.notEqual(sessionA, sessionB);

	// Connect both windows to /api/events
	const sseA = openSse(webServer.port, webServer.token, winA);
	const sseB = openSse(webServer.port, webServer.token, winB);
	openStreams.push(sseA, sseB);
	await Promise.all([sseA.ready, sseB.ready]);
	await sseA.waitUntil((f) => f.some((x) => x.event === "connected"), "winA connected");
	await sseB.waitUntil((f) => f.some((x) => x.event === "connected"), "winB connected");
	assert.equal(sseA.frames[0].retry, 500);
	assert.match(String(sseA.frames[0].id), /^[0-9a-f]{16}:0$/);

	// 1. Mid-turn forced disconnect on Window A ONLY -> Window B stays connected, Window A replays exact missed frames!
	const subA = await rpcCall(webServer.port, webServer.token, winA, "freehand:submit", "HOLD_REPLAY");
	assert.equal(subA.json.ok, true);
	await sseA.waitUntil(
		(f) => f.some((x) => x.data?.payload?.change?.kind === "delta" && x.data.payload.change.text.includes("Part 1.")),
		"Part 1 delta on winA",
	);
	const lastSeenIdA = sseA.frames.at(-1).id;
	assert.ok(lastSeenIdA, "Expected monotonic SSE id on delta frame");

	// Drop ONLY winA's SSE stream
	assert.equal(webServer.closeSseClients(winA), 1);
	await sseA.waitUntil((_f, closed) => closed, "winA closed");
	assert.equal(sseB.isClosed(), false, "Closing winA must not disconnect winB");

	// Let turn complete while winA is disconnected
	holdRelease?.();
	holdRelease = null;
	// Wait until server settles sessionA (we can verify via winB seeing settled or brief poll)
	await sseB.waitUntil(
		(f) => f.some((x) => x.data?.payload?.sessionId === sessionA && x.data?.payload?.change?.kind === "settled"),
		"sessionA settled observed",
	);

	// Reconnect winA with Last-Event-ID -> receives exact contiguous replay of Part 2, Part 3, and settled!
	const sseAReplay = openSse(webServer.port, webServer.token, winA, { lastEventIdHeader: lastSeenIdA });
	openStreams.push(sseAReplay);
	await sseAReplay.ready;
	await sseAReplay.waitUntil(
		(f) => f.some((x) => x.data?.channel === "freehand:update" && x.data?.payload?.change?.kind === "settled"),
		"winA contiguous replay settled",
	);
	const replayedDeltas = sseAReplay.frames
		.filter((x) => x.data?.channel === "freehand:update" && x.data?.payload?.change?.kind === "delta")
		.map((x) => x.data.payload.change.text)
		.join("");
	assert.equal(replayedDeltas, "Part 2. Part 3 complete.");
	const replayedSettled = sseAReplay.frames.find((x) => x.data?.payload?.change?.kind === "settled");
	assert.equal(replayedSettled.data.payload.change.view.session.meter.sessionId, sessionA);
	assert.equal(replayedSettled.data.payload.change.view.windowId, newA.json.data.windowId);
	const idBeforeOverflow = sseAReplay.frames.at(-1).id;
	sseAReplay.close();

	// 2. Ring eviction gap (> 12 frames while disconnected) -> reconnect receives freehand:sse-resync with window-isolated view!
	const subOverflow = await rpcCall(webServer.port, webServer.token, winA, "freehand:submit", "BURST_OVERFLOW");
	assert.equal(subOverflow.json.ok, true);
	await sseB.waitUntil(
		(f) => f.filter((x) => x.data?.payload?.sessionId === sessionA && x.data?.payload?.change?.kind === "settled").length >= 2,
		"overflow turn settled",
	);

	const sseAGap = openSse(webServer.port, webServer.token, winA, { lastEventIdHeader: idBeforeOverflow });
	openStreams.push(sseAGap);
	await sseAGap.ready;
	await sseAGap.waitUntil(
		(f) => f.some((x) => x.data?.channel === "freehand:sse-resync"),
		"winA gap resync frame",
	);
	const gapResync = sseAGap.frames.find((x) => x.data?.channel === "freehand:sse-resync");
	assert.equal(gapResync.data.payload.resetRevision, false);
	assert.equal(gapResync.data.payload.view.session.meter.sessionId, sessionA);
	assert.equal(gapResync.data.payload.view.running, null);
	assert.ok(
		gapResync.data.payload.view.session.entries.some((e) => e.kind === "assistant" && e.text.includes("chunk-19")),
		"Gap resync view must contain full completed transcript",
	);
	const idBeforeRestart = gapResync.id;
	sseAGap.close();
	sseB.close();

	// 3. Server restart on same port & stateFile -> old serverEpoch triggers freehand:sse-resync with resetRevision: true!
	const prevPort = webServer.port;
	const prevToken = webServer.token;
	await webServer.close();
	webServer = await startWebServer({
		port: prevPort,
		host: "127.0.0.1",
		token: prevToken,
		projectDir: project,
		stateFile,
	});
	const sseARestart = openSse(webServer.port, webServer.token, winA, { lastEventIdHeader: idBeforeRestart });
	openStreams.push(sseARestart);
	await sseARestart.ready;
	await sseARestart.waitUntil(
		(f) => f.some((x) => x.data?.channel === "freehand:sse-resync"),
		"winA restart resync frame",
	);
	const restartResync = sseARestart.frames.find((x) => x.data?.channel === "freehand:sse-resync");
	assert.equal(restartResync.data.payload.resetRevision, true);
	assert.ok(restartResync.data.payload.view, "Restart resync must include authoritative workspace view");
	assert.notEqual(restartResync.id.split(":")[0], idBeforeRestart.split(":")[0], "New server must use a fresh epoch");
	sseARestart.close();
	await wait(10);
});

test("web SSE byte-bounded ring evicts oversized frames and keeps per-window resync strictly isolated", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-web-sse-bytes-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const stateFile = join(root, "web-workspace.json");
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });

	const model = "gpt-6.1-sol";
	const bigReply = "X".repeat(2048);
	const fakeApi = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: bigReply })}\n\n`);
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: bigReply }] }],
				usage: { input_tokens: 10, output_tokens: 100 },
			},
		})}\n\n`);
		res.end();
	});
	await new Promise((done) => fakeApi.listen(0, "127.0.0.1", done));
	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${fakeApi.address().port}`,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	}));

	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	let webServer = null;
	const openStreams = [];
	t.after(async () => {
		for (const s of openStreams) s.close();
		await webServer?.close();
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		fakeApi.closeAllConnections?.();
		await new Promise((done) => fakeApi.close(done));
		await rm(root, { recursive: true, force: true });
	});

	webServer = await startWebServer({
		port: 0,
		host: "127.0.0.1",
		projectDir: project,
		stateFile,
		sseRingMaxFrames: 256,
		sseRingMaxBytes: 512,
	});
	const winA = "win_bytes_aaaa";
	const winB = "win_bytes_bbbb";
	const newA = await rpcCall(webServer.port, webServer.token, winA, "freehand:new-session");
	const newB = await rpcCall(webServer.port, webServer.token, winB, "freehand:new-session");
	const sessionA = newA.json.data.session.meter.sessionId;
	const sessionB = newB.json.data.session.meter.sessionId;

	const sseA = openSse(webServer.port, webServer.token, winA);
	const sseB = openSse(webServer.port, webServer.token, winB);
	openStreams.push(sseA, sseB);
	await Promise.all([sseA.ready, sseB.ready]);
	await Promise.all([
		sseA.waitUntil((f) => f.some((x) => x.event === "connected"), "winA connected"),
		sseB.waitUntil((f) => f.some((x) => x.event === "connected"), "winB connected"),
	]);
	const initialIdA = sseA.frames[0].id;
	const initialIdB = sseB.frames[0].id;
	sseA.close();
	sseB.close();

	// Submit a turn whose frames exceed 512 bytes on Window A
	const sub = await rpcCall(webServer.port, webServer.token, winA, "freehand:submit", "BIG_REPLY");
	assert.equal(sub.json.ok, true);
	// Wait until sessionA settles on server
	const deadline = Date.now() + 10_000;
	for (;;) {
		const v = await rpcCall(webServer.port, webServer.token, winA, "freehand:view");
		if (v.json.data.running === null && v.json.data.session.entries.some((e) => e.kind === "assistant" && e.text.length >= 2048)) {
			break;
		}
		assert.ok(Date.now() < deadline, "Timed out waiting for big reply to settle");
		await wait(25);
	}

	// Reconnect both windows with their old IDs -> oversized frames evicted the 512B ring, so BOTH get isolated resync views!
	const resyncA = openSse(webServer.port, webServer.token, winA, { lastEventIdQuery: initialIdA });
	const resyncB = openSse(webServer.port, webServer.token, winB, { lastEventIdQuery: initialIdB });
	openStreams.push(resyncA, resyncB);
	await Promise.all([resyncA.ready, resyncB.ready]);
	await Promise.all([
		resyncA.waitUntil((f) => f.some((x) => x.data?.channel === "freehand:sse-resync"), "winA byte-cap resync"),
		resyncB.waitUntil((f) => f.some((x) => x.data?.channel === "freehand:sse-resync"), "winB byte-cap resync"),
	]);
	const frameA = resyncA.frames.find((x) => x.data?.channel === "freehand:sse-resync");
	const frameB = resyncB.frames.find((x) => x.data?.channel === "freehand:sse-resync");
	assert.equal(frameA.data.payload.view.session.meter.sessionId, sessionA);
	assert.equal(frameB.data.payload.view.session.meter.sessionId, sessionB);
	assert.equal(frameA.data.payload.view.windowId, newA.json.data.windowId);
	assert.equal(frameB.data.payload.view.windowId, newB.json.data.windowId);
	assert.equal(frameA.data.payload.view.session.entries.some((e) => e.kind === "assistant" && e.text === bigReply), true);
	assert.equal(frameB.data.payload.view.session.entries.some((e) => e.kind === "assistant" && e.text === bigReply), false);
});
