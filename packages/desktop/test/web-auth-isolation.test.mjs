import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSession } from "@freehandts/host";
import { startWebServer } from "../dist/web-server.js";
import { WebTicketStore } from "../dist/web-tickets.js";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n", "ascii");

function rawHttp(port, method, path, headers = {}, body = "") {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const buf = Buffer.concat(chunks);
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					bytes: buf,
					text: buf.toString("utf8"),
				});
			});
		});
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

function openSseOnce(port, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, headers }, (res) => {
			let data = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => {
				data += chunk;
				if (data.includes("\n\n")) {
					req.destroy();
					resolve({ status: res.statusCode ?? 0, headers: res.headers, chunk: data });
				}
			});
			res.on("end", () => {
				resolve({ status: res.statusCode ?? 0, headers: res.headers, chunk: data });
			});
		});
		req.on("error", (err) => {
			if (err.code === "ECONNRESET") return;
			reject(err);
		});
		req.end();
	});
}

test("WebTicketStore enforces strict scope, single-use consumption, short TTL expiry, and safe media renewal", () => {
	let clock = 1_000_000;
	const store = new WebTicketStore({
		now: () => clock,
		sseTtlMs: 5_000,
		downloadTtlMs: 5_000,
		mediaTtlMs: 10_000,
	});

	// Single-use SSE ticket: valid once for exact windowId, rejected on replay or wrong windowId
	const sse = store.issue({ kind: "events", windowId: "win_alpha_1234" });
	assert.equal(store.verify(sse.ticket, { kind: "events", windowId: "win_other_5678" }), false);
	assert.equal(
		store.verify(sse.ticket, {
			kind: "artifact-image",
			sessionId: "sess-1",
			path: "a.png",
			windowId: "win_alpha_1234",
		}),
		false,
	);
	assert.equal(store.verify(sse.ticket, { kind: "events", windowId: "win_alpha_1234" }), true);
	assert.equal(store.verify(sse.ticket, { kind: "events", windowId: "win_alpha_1234" }), false);

	// Single-use download ticket: consumed on first verify
	const dl = store.issue({
		kind: "artifact-download",
		sessionId: "sess-1",
		path: "report.pdf",
		windowId: "win_alpha_1234",
	});
	assert.equal(
		store.verify(dl.ticket, {
			kind: "artifact-download",
			sessionId: "sess-1",
			path: "other.pdf",
			windowId: "win_alpha_1234",
		}),
		false,
	);
	assert.equal(
		store.verify(dl.ticket, {
			kind: "artifact-download",
			sessionId: "sess-1",
			path: "report.pdf",
			windowId: "win_alpha_1234",
		}),
		true,
	);
	assert.equal(
		store.verify(dl.ticket, {
			kind: "artifact-download",
			sessionId: "sess-1",
			path: "report.pdf",
			windowId: "win_alpha_1234",
		}),
		false,
	);

	// Multi-use media ticket: valid for exact scope, supports held renewal, expires cleanly
	const imgScope = {
		kind: "artifact-image",
		sessionId: "sess-1",
		path: "chart.png",
		windowId: "win_alpha_1234",
	};
	const img = store.issue(imgScope);
	assert.equal(store.verify(img.ticket, imgScope), true);
	assert.equal(store.verify(img.ticket, imgScope), true);
	assert.equal(store.verify(img.ticket, { ...imgScope, kind: "artifact-pdf" }), false);
	assert.equal(store.verify(img.ticket, { ...imgScope, sessionId: "sess-2" }), false);

	clock += 8_000;
	const renewed = store.issue(imgScope, img.ticket);
	assert.equal(renewed.ticket, img.ticket);
	clock += 5_000; // past original 10s TTL, within renewed TTL
	assert.equal(store.verify(img.ticket, imgScope), true);
	clock += 6_000; // now expired
	assert.equal(store.verify(img.ticket, imgScope), false);
});

test("web server isolates master token per-origin (no cookies, no query propagation) and scopes read-only tickets", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "fh-web-auth-iso-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const stateFile = join(home, "web-workspace.json");
	await mkdir(home, { recursive: true });
	await mkdir(project, { recursive: true });
	await writeFile(join(project, "chart.png"), TINY_PNG);
	await writeFile(join(project, "doc.pdf"), TINY_PDF);
	await writeFile(join(project, "notes.txt"), "hello scoped download\n");
	await writeFile(
		join(home, "config.json"),
		JSON.stringify({
			model: "gpt-6.1-sol",
			api_base: "http://127.0.0.1:1/v1",
			auth: "none",
			sandbox: "host",
		}),
	);

	const created = createSession({ cwd: project, homeDir: home, surface: "graphical", sandbox: "host" });
	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = home;
	let webServer = null;
	t.after(async () => {
		await webServer?.close();
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
		await rm(root, { recursive: true, force: true });
	});

	let clock = 2_000_000;
	webServer = await startWebServer({
		port: 0,
		host: "127.0.0.1",
		projectDir: project,
		stateFile,
		ticketOptions: { now: () => clock, sseTtlMs: 30_000, downloadTtlMs: 30_000, mediaTtlMs: 30_000 },
	});

	// 1. launchUrl uses fragment (#token=...), never query (?token=...)
	const launchParsed = new URL(webServer.launchUrl);
	assert.equal(launchParsed.search, "");
	assert.equal(launchParsed.hash, `#token=${encodeURIComponent(webServer.token)}`);

	// 2. Query ?token= is rejected with 400 and never sets a cookie
	const queryTokResp = await rawHttp(webServer.port, "GET", `/?token=${encodeURIComponent(webServer.token)}`);
	assert.equal(queryTokResp.status, 400);
	assert.equal(queryTokResp.headers["set-cookie"], undefined);

	// 3. Static shell HTML serves cleanly without setting cookies
	const shellResp = await rawHttp(webServer.port, "GET", "/");
	assert.equal(shellResp.status, 200);
	assert.equal(shellResp.headers["set-cookie"], undefined);
	assert.equal(shellResp.headers["referrer-policy"], "no-referrer");
	assert.match(shellResp.text, /img-src 'self' data: blob:/);
	assert.match(shellResp.text, /frame-src 'self' /);

	// 4. Cookie auth is completely ignored/rejected on all privileged & read-only endpoints
	const cookieHeaders = {
		Cookie: `freehand_web_token=${webServer.token}`,
		"Content-Type": "application/json",
		"X-Freehand-Window-Id": "win_iso_1234",
	};
	assert.equal((await rawHttp(webServer.port, "POST", "/api/rpc/freehand%3Aview", cookieHeaders, "{}")).status, 401);
	assert.equal((await rawHttp(webServer.port, "POST", "/api/ticket", cookieHeaders, JSON.stringify({ scope: "events" }))).status, 401);
	assert.equal((await rawHttp(webServer.port, "GET", "/api/events?windowId=win_iso_1234", cookieHeaders)).status, 401);
	assert.equal(
		(await rawHttp(webServer.port, "GET", `/api/artifact-image?sessionId=${created.id}&path=chart.png&windowId=win_iso_1234`, cookieHeaders)).status,
		401,
	);
	assert.equal(
		(await rawHttp(webServer.port, "GET", `/api/artifact-pdf?sessionId=${created.id}&path=doc.pdf&windowId=win_iso_1234`, cookieHeaders)).status,
		401,
	);

	// 5. Bearer master token works for RPC and ticket minting; open session first
	const bearerHeaders = {
		Authorization: `Bearer ${webServer.token}`,
		"Content-Type": "application/json",
		"X-Freehand-Window-Id": "win_iso_1234",
	};
	const openResp = await rawHttp(
		webServer.port,
		"POST",
		"/api/rpc/freehand%3Aopen-session",
		bearerHeaders,
		JSON.stringify({ value: created.id }),
	);
	assert.equal(openResp.status, 200);
	assert.equal(JSON.parse(openResp.text).ok, true);

	// Unsupported ticket scope rejected
	const badScopeResp = await rawHttp(
		webServer.port,
		"POST",
		"/api/ticket",
		bearerHeaders,
		JSON.stringify({ scope: "rpc", windowId: "win_iso_1234" }),
	);
	assert.equal(badScopeResp.status, 400);

	// 6. SSE single-use ticket connects once, cannot be replayed, cannot call RPC or mint tickets
	const sseTicketResp = await rawHttp(
		webServer.port,
		"POST",
		"/api/ticket",
		bearerHeaders,
		JSON.stringify({ scope: "events", windowId: "win_iso_1234" }),
	);
	assert.equal(sseTicketResp.status, 200);
	const sseTicket = JSON.parse(sseTicketResp.text).ticket;
	assert.ok(sseTicket && sseTicket !== webServer.token);

	// Ticket cannot be used as Bearer for RPC or /api/ticket
	assert.equal(
		(await rawHttp(
			webServer.port,
			"POST",
			"/api/rpc/freehand%3Aview",
			{ Authorization: `Bearer ${sseTicket}`, "Content-Type": "application/json", "X-Freehand-Window-Id": "win_iso_1234" },
			"{}",
		)).status,
		401,
	);
	assert.equal(
		(await rawHttp(
			webServer.port,
			"POST",
			"/api/ticket",
			{ Authorization: `Bearer ${sseTicket}`, "Content-Type": "application/json", "X-Freehand-Window-Id": "win_iso_1234" },
			JSON.stringify({ scope: "events", windowId: "win_iso_1234" }),
		)).status,
		401,
	);

	// Wrong windowId rejected without consuming the ticket for the right windowId
	assert.equal(
		(await rawHttp(webServer.port, "GET", `/api/events?windowId=win_wrong_9999&ticket=${encodeURIComponent(sseTicket)}`)).status,
		401,
	);
	const sseOk = await openSseOnce(webServer.port, `/api/events?windowId=win_iso_1234&ticket=${encodeURIComponent(sseTicket)}`);
	assert.equal(sseOk.status, 200);
	assert.match(sseOk.chunk, /event: connected/);

	// Replaying consumed SSE ticket returns 401; rotated fresh ticket succeeds
	assert.equal(
		(await rawHttp(webServer.port, "GET", `/api/events?windowId=win_iso_1234&ticket=${encodeURIComponent(sseTicket)}`)).status,
		401,
	);
	const sseTicket2Resp = await rawHttp(
		webServer.port,
		"POST",
		"/api/ticket",
		bearerHeaders,
		JSON.stringify({ scope: "events", windowId: "win_iso_1234" }),
	);
	const sseTicket2 = JSON.parse(sseTicket2Resp.text).ticket;
	assert.notEqual(sseTicket2, sseTicket);
	const sseOk2 = await openSseOnce(webServer.port, `/api/events?windowId=win_iso_1234&ticket=${encodeURIComponent(sseTicket2)}`);
	assert.equal(sseOk2.status, 200);

	// 7. Artifact image & PDF RPC return ticketed read-only URLs without master token
	const imgRpc = await rawHttp(
		webServer.port,
		"POST",
		"/api/rpc/freehand%3Aartifact-image",
		bearerHeaders,
		JSON.stringify({ value: { sessionId: created.id, path: "chart.png" } }),
	);
	assert.equal(imgRpc.status, 200);
	const imgData = JSON.parse(imgRpc.text).data;
	assert.match(imgData.dataUrl, /^\/api\/artifact-image\?/);
	assert.ok(!imgData.dataUrl.includes(webServer.token));

	const imgFetch = await rawHttp(webServer.port, "GET", imgData.dataUrl);
	assert.equal(imgFetch.status, 200);
	assert.equal(imgFetch.headers["content-type"], "image/png");
	assert.equal(imgFetch.headers["x-content-type-options"], "nosniff");
	assert.equal(imgFetch.headers["referrer-policy"], "no-referrer");
	assert.equal(imgFetch.bytes.equals(TINY_PNG), true);

	// Using image ticket against PDF endpoint or different path fails with 401
	const imgTicketParam = new URL(imgData.dataUrl, webServer.baseUrl).searchParams.get("ticket");
	assert.equal(
		(await rawHttp(
			webServer.port,
			"GET",
			`/api/artifact-pdf?sessionId=${encodeURIComponent(created.id)}&path=${encodeURIComponent(imgData.path)}&windowId=win_iso_1234&ticket=${encodeURIComponent(imgTicketParam)}`,
		)).status,
		401,
	);

	const pdfRpc = await rawHttp(
		webServer.port,
		"POST",
		"/api/rpc/freehand%3Aartifact-preview",
		bearerHeaders,
		JSON.stringify({ value: { sessionId: created.id, path: "doc.pdf" } }),
	);
	assert.equal(pdfRpc.status, 200);
	const pdfData = JSON.parse(pdfRpc.text).data;
	assert.equal(pdfData.kind, "pdf");
	assert.match(pdfData.pdfUrl, /^\/api\/artifact-pdf\?/);
	assert.ok(!pdfData.pdfUrl.includes(webServer.token));

	const pdfFetch = await rawHttp(webServer.port, "GET", pdfData.pdfUrl);
	assert.equal(pdfFetch.status, 200);
	assert.equal(pdfFetch.headers["content-type"], "application/pdf");
	assert.equal(pdfFetch.headers["content-disposition"], "inline");
	assert.match(String(pdfFetch.headers["content-security-policy"]), /sandbox/);
	assert.equal(pdfFetch.bytes.equals(TINY_PDF), true);

	// 8. Download ticket works once and rejects replay
	const dlTicketResp = await rawHttp(
		webServer.port,
		"POST",
		"/api/ticket",
		bearerHeaders,
		JSON.stringify({ scope: "artifact-download", sessionId: created.id, path: "notes.txt", windowId: "win_iso_1234" }),
	);
	const dlTicket = JSON.parse(dlTicketResp.text).ticket;
	const dlUrl = `/api/artifact-download?sessionId=${encodeURIComponent(created.id)}&path=notes.txt&windowId=win_iso_1234&ticket=${encodeURIComponent(dlTicket)}`;
	const dlOk = await rawHttp(webServer.port, "GET", dlUrl);
	assert.equal(dlOk.status, 200);
	assert.equal(dlOk.text, "hello scoped download\n");
	assert.equal((await rawHttp(webServer.port, "GET", dlUrl)).status, 401);

	// 9. Expired media ticket fails with 401
	clock += 31_000;
	assert.equal((await rawHttp(webServer.port, "GET", imgData.dataUrl)).status, 401);
	assert.equal((await rawHttp(webServer.port, "GET", pdfData.pdfUrl)).status, 401);
});
