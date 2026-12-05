import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import electronPath from "electron";
import { _electron as electron } from "playwright-core";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function attachHmrWebSocket(server, onUpgrade) {
	const sockets = new Set();
	server.on("upgrade", (req, socket) => {
		onUpgrade(req);
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		const key = req.headers["sec-websocket-key"];
		if (!key) {
			socket.destroy();
			return;
		}
		const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		const payload = Buffer.from("hmr-ok", "utf8");
		socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
	});
	return () => {
		for (const socket of sockets) socket.destroy();
		sockets.clear();
	};
}

const appDir = fileURLToPath(new URL("..", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "freehand-shell-web-smoke-"));
const home = join(root, "home");
const project = join(root, "demo-app");
const output = resolve(process.env.FREEHANDTS_SHELL_PREVIEW_OUTPUT ?? join(tmpdir(), "freehandts-shell-web-shots"));
const model = "gpt-6.1-sol";

const modelRequests = [];
const dev1Headers = [];
const dev2Headers = [];
const ipv6Headers = [];
const dev1Counts = { html: 0, css: 0, js: 0, api: 0, redirectOk: 0, redirectTrap: 0, redirectExternal: 0, hmr: 0 };
const trapCounts = { previewHttp: 0, previewWs: 0, otherWindowHttp: 0 };
const problems = [];
const foreignUnexpectedRequests = [];
const foreignResponses = [];
const blockedByClientUrls = [];
let app;
let blockedServicePort = 0;

const modelServer = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/responses");
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		modelRequests.push(body);
		assert.deepEqual(body.tools.map((tool) => tool.name), ["bash"]);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model,
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Saw your shared shell output." }] }],
				usage: { input_tokens: 18, output_tokens: 12 },
			},
		})}\n\n`);
		res.end();
	} catch (error) {
		problems.push(error);
		res.end();
	}
});

const trapServer = createServer((req, res) => {
	if (req.url === "/other-window-check") {
		trapCounts.otherWindowHttp += 1;
		res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
		res.end("OTHER_WINDOW_OK");
		return;
	}
	trapCounts.previewHttp += 1;
	res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
	res.end("TRAP_HIT");
});
trapServer.on("upgrade", (_req, socket) => {
	trapCounts.previewWs += 1;
	socket.destroy();
});

const devServer1 = createServer((req, res) => {
	dev1Headers.push({ ...req.headers });
	if (req.url === "/app.css") {
		dev1Counts.css += 1;
		res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
		res.end("body{font-family:system-ui,sans-serif;padding:24px;margin:0;background:#f8faf9;color:#14201b}h1{margin:0 0 8px}#css-probe{color:rgb(15, 118, 110)}");
		return;
	}
	if (req.url === "/app.js") {
		dev1Counts.js += 1;
		res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
		res.end(`
(async () => {
  let parentBlocked = false;
  try {
    parentBlocked = typeof window.parent.freehand === "undefined";
  } catch {
    parentBlocked = true;
  }
  document.getElementById("bridge-probe").textContent =
    "bridge=" + (typeof window.freehand) + " parentBlocked=" + String(parentBlocked);

  const apiRes = await fetch("/api/status").then((r) => r.json());
  const redirOkRes = await fetch("/redirect-ok").then((r) => r.json());

  const hmrMsg = await new Promise((resolve) => {
    const ws = new WebSocket("ws://" + location.host + "/hmr");
    ws.onmessage = (ev) => { ws.close(); resolve(String(ev.data)); };
    ws.onerror = () => resolve("hmr-error");
  });

  async function expectBlockedFetch(url) {
    try {
      await fetch(url);
      return "UNEXPECTED_OK";
    } catch {
      return "blocked";
    }
  }
  function expectBlockedWs(url) {
    return new Promise((resolve) => {
      let opened = false;
      const ws = new WebSocket(url);
      ws.onopen = () => { opened = true; ws.close(); resolve("UNEXPECTED_OPEN"); };
      ws.onerror = () => { if (!opened) resolve("blocked"); };
      ws.onclose = () => { if (!opened) resolve("blocked"); };
    });
  }

  const trapPort = document.body.dataset.trapPort;
  const directTrap = await expectBlockedFetch("http://127.0.0.1:" + trapPort + "/direct-api");
  const redirTrap = await expectBlockedFetch("/redirect-trap");
  const wsTrap = await expectBlockedWs("ws://127.0.0.1:" + trapPort + "/ws");
  const extSub = await expectBlockedFetch("http://non-loopback.invalid:8080/subresource");
  const redirExt = await expectBlockedFetch("/redirect-external");
  const wsExt = await expectBlockedWs("ws://non-loopback.invalid:8080/ws");

  const cssColor = getComputedStyle(document.getElementById("css-probe")).color;
  document.getElementById("guard-probe").textContent = JSON.stringify({
    api: apiRes.ok,
    redirOk: redirOkRes.ok,
    hmr: hmrMsg,
    css: cssColor,
    directTrap,
    redirTrap,
    wsTrap,
    extSub,
    redirExt,
    wsExt,
  });
})();
`);
		return;
	}
	if (req.url === "/api/status") {
		dev1Counts.api += 1;
		res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify({ ok: true, server: "alpha" }));
		return;
	}
	if (req.url === "/redirect-ok") {
		dev1Counts.redirectOk += 1;
		res.writeHead(302, { location: "/api/status" });
		res.end();
		return;
	}
	if (req.url === "/redirect-trap") {
		dev1Counts.redirectTrap += 1;
		res.writeHead(302, { location: `http://127.0.0.1:${blockedServicePort}/from-redirect` });
		res.end();
		return;
	}
	if (req.url === "/redirect-external") {
		dev1Counts.redirectExternal += 1;
		res.writeHead(302, { location: "http://non-loopback.invalid:8080/from-redirect" });
		res.end();
		return;
	}
	dev1Counts.html += 1;
	res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
	res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Local App Alpha</title>
<link rel="stylesheet" href="/app.css">
</head>
<body data-trap-port="${blockedServicePort}">
  <h1>Local App Alpha</h1>
  <p id="css-probe">styled</p>
  <p id="bridge-probe">probing</p>
  <pre id="guard-probe">running</pre>
  <iframe id="nested-redir-trap" src="/redirect-trap" width="1" height="1" style="border:0"></iframe>
  <script src="/app.js"></script>
</body>
</html>`);
});
const closeDev1Sockets = attachHmrWebSocket(devServer1, () => { dev1Counts.hmr += 1; });

function createSimpleDevServer(title, headerLog) {
	return createServer((req, res) => {
		headerLog.push({ ...req.headers });
		if (req.url === "/ping.json") {
			res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: true, title }));
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;padding:24px;margin:0;background:#f8faf9;color:#14201b}h1{margin:0 0 8px}</style>
</head>
<body>
  <h1>${title}</h1>
  <p id="bridge-probe">probing</p>
  <p id="api-probe">pending</p>
  <script>
    let parentBlocked = false;
    try {
      parentBlocked = typeof window.parent.freehand === "undefined";
    } catch {
      parentBlocked = true;
    }
    document.getElementById("bridge-probe").textContent =
      "bridge=" + (typeof window.freehand) + " parentBlocked=" + String(parentBlocked);
    fetch("/ping.json").then((r) => r.json()).then((d) => {
      document.getElementById("api-probe").textContent = d.ok ? "api-ok" : "api-fail";
    });
  </script>
</body>
</html>`);
	});
}

const devServer2 = createSimpleDevServer("Local App Beta", dev2Headers);
const devServerIpv6 = createSimpleDevServer("Local App IPv6", ipv6Headers);
let ipv6Port = 0;

try {
	await Promise.all([
		mkdir(project, { recursive: true }),
		mkdir(home, { recursive: true }),
		mkdir(output, { recursive: true }),
	]);
	await writeFile(join(project, "cwd-marker.txt"), "PROJECT_CWD_OK\n");

	await Promise.all([
		new Promise((done) => modelServer.listen(0, "127.0.0.1", done)),
		new Promise((done) => trapServer.listen(0, "127.0.0.1", done)),
		new Promise((done) => devServer1.listen(0, "127.0.0.1", done)),
		new Promise((done) => devServer2.listen(0, "127.0.0.1", done)),
		new Promise((done) => {
			devServerIpv6.once("error", () => done());
			devServerIpv6.listen(0, "::1", () => {
				ipv6Port = devServerIpv6.address().port;
				done();
			});
		}),
	]);

	const modelPort = modelServer.address().port;
	blockedServicePort = trapServer.address().port;
	const devPort1 = devServer1.address().port;
	const devPort2 = devServer2.address().port;

	await writeFile(join(home, "config.json"), JSON.stringify({
		model,
		api_base: `http://127.0.0.1:${modelPort}`,
		auth: "none",
		sandbox: "host",
		progress_updates: false,
	}));

	app = await electron.launch({
		executablePath: electronPath,
		args: [appDir, `--user-data-dir=${join(root, "profile")}`],
		env: {
			...process.env,
			FREEHANDTS_HOME: home,
			FREEHANDTS_SERVICE_PORT: String(blockedServicePort),
		},
	});
	const page = await app.firstWindow();
	const cspErrors = [];
	page.on("pageerror", (error) => problems.push(error));
	page.on("console", (msg) => {
		if (/Content Security Policy/i.test(msg.text())) cspErrors.push(msg.text());
	});
	page.on("request", (req) => {
		const u = req.url();
		if (/^https?:/i.test(u) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):/i.test(u)) {
			if (!u.startsWith("http://non-loopback.invalid:8080/")) {
				foreignUnexpectedRequests.push(u);
			}
		}
	});
	page.on("response", (res) => {
		const u = res.url();
		if (/^https?:/i.test(u) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):/i.test(u)) {
			foreignResponses.push(u);
		}
	});
	page.on("requestfailed", (req) => {
		if (req.failure()?.errorText === "net::ERR_BLOCKED_BY_CLIENT") {
			blockedByClientUrls.push(req.url());
		}
	});
	await expect(page.locator("#phase")).toHaveText("Ready");

	await app.evaluate(({ dialog, shell }, folder) => {
		globalThis.externalOpened = [];
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
		shell.openExternal = async (target) => { globalThis.externalOpened.push(target); };
	}, project);

	await page.locator("#pick-project").click();
	await page.locator("#add-project-browse").click();
	await expect(page.locator("#project-name")).toHaveText("demo-app");
	await page.locator("#new-session").click();
	await expect(page.locator("#prompt")).toBeVisible();

	// --- Part 1: Real desktop input for !!cmd (local only), !cmd (shared), and Esc cancellation ---
	const prompt = page.locator("#prompt");
	const shellFeed = page.locator("#user-shell-feed");

	// Real input #1: !!cmd (local only, zero model requests)
	await prompt.fill("!!printf 'LOCAL_ONLY_SECRET_99\\n' && cat cwd-marker.txt");
	await prompt.press("Enter");
	await expect(shellFeed.locator('[data-shell-state="done"]').first()).toContainText("LOCAL_ONLY_SECRET_99");
	await expect(shellFeed.locator('[data-shell-state="done"]').first()).toContainText("PROJECT_CWD_OK");
	await expect(shellFeed.locator('[data-shell-state="done"]').first()).toContainText("Local only · not shared with model");
	assert.equal(modelRequests.length, 0);

	// Real input #2: !cmd (shared with next model message, still zero model requests itself)
	await prompt.fill("!printf 'SHARED_MARKER_42\\n' && cat cwd-marker.txt");
	await prompt.press("Enter");
	const sharedCard = shellFeed.locator('[data-shell-share="true"][data-shell-state="done"]');
	await expect(sharedCard).toContainText("SHARED_MARKER_42");
	await expect(sharedCard).toContainText("Shared with model · included with your next message");
	assert.equal(modelRequests.length, 0);

	// Real cancellation via Escape: stopped !cmd shares output with [stopped] (control.py:817-825)
	await prompt.fill("!printf 'STOPPED_SHARED_MARKER\\n'; sleep 10");
	await prompt.press("Enter");
	const runningSharedCard = shellFeed.locator('[data-shell-state="running"]');
	await expect(runningSharedCard).toBeVisible();
	await expect(runningSharedCard).toContainText("STOPPED_SHARED_MARKER");
	await page.keyboard.press("Escape");
	const stoppedSharedCard = shellFeed.locator('[data-shell-state="stopped"][data-shell-share="true"]');
	await expect(stoppedSharedCard).toContainText("Stopped");
	await expect(stoppedSharedCard).toContainText("shared with model ([stopped])");
	assert.equal(modelRequests.length, 0);

	// Real cancellation via Escape: stopped !!cmd must never share output
	await prompt.fill("!!printf 'CANCELLED_NEVER_SHARE\\n'; sleep 10");
	await prompt.press("Enter");
	const runningLocalCard = shellFeed.locator('[data-shell-state="running"]');
	await expect(runningLocalCard).toBeVisible();
	await expect(runningLocalCard).toContainText("CANCELLED_NEVER_SHARE");
	await page.keyboard.press("Escape");
	const stoppedLocalCard = shellFeed.locator('[data-shell-state="stopped"][data-shell-share="false"]');
	await expect(stoppedLocalCard).toContainText("Stopped");
	await expect(stoppedLocalCard).toContainText("not shared with model");
	assert.equal(modelRequests.length, 0);

	// Follow-up real message triggers exactly 1 model request containing ONLY !cmd outputs (not !!cmd)
	await prompt.fill("Summarize what I ran");
	await prompt.press("Enter");
	await expect(page.locator(".assistant .message-text")).toContainText("Saw your shared shell output.");
	await expect(page.locator("#phase")).toHaveText("Ready");
	assert.equal(modelRequests.length, 1);

	const serializedOutbound = JSON.stringify(modelRequests[0].input);
	assert.match(serializedOutbound, /I ran this command myself:/);
	assert.match(serializedOutbound, /SHARED_MARKER_42/);
	assert.match(serializedOutbound, /STOPPED_SHARED_MARKER/);
	assert.match(serializedOutbound, /\[stopped\]/);
	assert.equal(serializedOutbound.includes("LOCAL_ONLY_SECRET_99"), false);
	assert.equal(serializedOutbound.includes("CANCELLED_NEVER_SHARE"), false);
	await page.screenshot({ path: join(output, "01-user-shell.png") });

	// --- Part 2: Local Web Preview across two local loopback endpoints, isolation, wide/narrow, open in browser ---
	await page.locator("#view-more-button").click();
	await page.locator("#view-web-preview").click();
	const previewPanel = page.locator("#web-preview-panel");
	await expect(previewPanel).toBeVisible();
	// FreeHandTS never auto-starts or pre-connects servers
	assert.equal(dev1Headers.length, 0);
	assert.equal(dev2Headers.length, 0);

	const urlInput = page.locator("#web-preview-url");
	const statusLine = page.locator("#web-preview-status");

	// Reject FreeHandTS's own blocked service port
	await urlInput.fill(`http://127.0.0.1:${blockedServicePort}/`);
	await urlInput.press("Enter");
	await expect(statusLine).toContainText("own service port");
	await expect(previewPanel.locator("iframe.web-preview-frame")).toHaveCount(0);

	// Reject non-loopback public host
	await urlInput.fill("https://example.com:443/");
	await urlInput.press("Enter");
	await expect(statusLine).toContainText("loopback");
	await expect(previewPanel.locator("iframe.web-preview-frame")).toHaveCount(0);

	// Connect to Endpoint 1 (Wide / Desktop mode): verifies same-server JS, CSS, API, redirect, HMR WS,
	// AND blocks direct/redirect/WS/nested-iframe requests to the real loopback trap port and non-loopback hosts!
	await urlInput.fill(`http://127.0.0.1:${devPort1}/`);
	await urlInput.press("Enter");
	const frame1 = page.frameLocator("iframe.web-preview-frame");
	await expect(frame1.locator("h1")).toHaveText("Local App Alpha");
	await expect(frame1.locator("#bridge-probe")).toHaveText("bridge=undefined parentBlocked=true");
	await expect(frame1.locator("#guard-probe")).not.toHaveText("running");
	const guardProbe = JSON.parse(await frame1.locator("#guard-probe").textContent());
	assert.deepEqual(guardProbe, {
		api: true,
		redirOk: true,
		hmr: "hmr-ok",
		css: "rgb(15, 118, 110)",
		directTrap: "blocked",
		redirTrap: "blocked",
		wsTrap: "blocked",
		extSub: "blocked",
		redirExt: "blocked",
		wsExt: "blocked",
	});
	assert.ok(dev1Counts.html >= 1);
	assert.ok(dev1Counts.css >= 1);
	assert.ok(dev1Counts.js >= 1);
	assert.ok(dev1Counts.api >= 2);
	assert.ok(dev1Counts.redirectOk >= 1);
	assert.ok(dev1Counts.hmr >= 1);
	assert.equal(trapCounts.previewHttp, 0, "blocked service trap must receive 0 HTTP requests from preview frame");
	assert.equal(trapCounts.previewWs, 0, "blocked service trap must receive 0 WS upgrades from preview frame");
	assert.ok(dev1Headers.length >= 1);
	for (const hdrs of dev1Headers) {
		assert.equal(hdrs["authorization"], undefined);
		assert.equal(hdrs["cookie"], undefined);
		assert.equal(hdrs["x-freehand-token"], undefined);
	}
	const wideWidth = await previewPanel.locator(".web-preview-viewport").evaluate((el) => el.getBoundingClientRect().width);
	assert.ok(wideWidth > 450, `expected wide viewport > 450px, got ${wideWidth}`);
	await page.screenshot({ path: join(output, "02-web-preview-wide.png") });

	// Switch to Narrow / Mobile width
	await previewPanel.locator('[data-web-preview-width="narrow"]').click();
	await expect(previewPanel.locator(".web-preview-stage")).toHaveClass(/narrow/);
	await expect.poll(() =>
		previewPanel.locator(".web-preview-viewport").evaluate((el) => el.getBoundingClientRect().width),
	).toBeLessThanOrEqual(395);
	await page.screenshot({ path: join(output, "03-web-preview-narrow.png") });

	// Switch to Endpoint 2 via localhost and verify Open in browser
	await urlInput.fill(`http://localhost:${devPort2}/`);
	await urlInput.press("Enter");
	await expect(page.frameLocator("iframe.web-preview-frame").locator("h1")).toHaveText("Local App Beta");
	await expect(page.frameLocator("iframe.web-preview-frame").locator("#bridge-probe")).toHaveText("bridge=undefined parentBlocked=true");
	await expect(page.frameLocator("iframe.web-preview-frame").locator("#api-probe")).toHaveText("api-ok");
	assert.ok(dev2Headers.length >= 1);
	for (const hdrs of dev2Headers) {
		assert.equal(hdrs["authorization"], undefined);
		assert.equal(hdrs["cookie"], undefined);
		assert.equal(hdrs["x-freehand-token"], undefined);
	}

	await previewPanel.locator('[data-web-preview-action="open-external"]').click();
	await expect.poll(() => app.evaluate(() => globalThis.externalOpened)).toEqual([`http://localhost:${devPort2}/`]);

	// Verify aligned IPv6 [::1] handling:
	// 1. Direct [::1] literal is cleanly rejected for embedded iframe (matching valid Chromium CSP) with localhost guidance,
	//    while still accepted by "Open in browser".
	// 2. http://localhost:<ipv6Port>/ connects to the real ::1-only IPv6 server inside the embedded iframe cleanly!
	if (ipv6Port > 0) {
		await urlInput.fill(`http://[::1]:${ipv6Port}/`);
		await urlInput.press("Enter");
		await expect(statusLine).toContainText(`http://localhost:${ipv6Port}`);
		await previewPanel.locator('[data-web-preview-action="open-external"]').click();
		await expect.poll(() => app.evaluate(() => globalThis.externalOpened)).toEqual([
			`http://localhost:${devPort2}/`,
			`http://[::1]:${ipv6Port}/`,
		]);

		await urlInput.fill(`http://localhost:${ipv6Port}/`);
		await urlInput.press("Enter");
		await expect(page.frameLocator("iframe.web-preview-frame").locator("h1")).toHaveText("Local App IPv6");
		await expect(page.frameLocator("iframe.web-preview-frame").locator("#bridge-probe")).toHaveText("bridge=undefined parentBlocked=true");
		await expect(page.frameLocator("iframe.web-preview-frame").locator("#api-probe")).toHaveText("api-ok");
		assert.ok(ipv6Headers.length >= 1);
		for (const hdrs of ipv6Headers) {
			assert.equal(hdrs["authorization"], undefined);
			assert.equal(hdrs["cookie"], undefined);
			assert.equal(hdrs["x-freehand-token"], undefined);
		}
	}

	assert.deepEqual(cspErrors, []);

	// Verify guard does NOT interfere with an unattached Electron BrowserWindow
	const otherWinResult = await app.evaluate(async ({ BrowserWindow }, trapPort) => {
		const win = new BrowserWindow({ show: false });
		try {
			await win.loadURL(`http://127.0.0.1:${trapPort}/other-window-check`);
			return await win.webContents.executeJavaScript("document.body.textContent");
		} finally {
			win.destroy();
		}
	}, blockedServicePort);
	assert.equal(otherWinResult, "OTHER_WINDOW_OK");
	assert.equal(trapCounts.otherWindowHttp, 1);
	assert.equal(trapCounts.previewHttp, 0);
	assert.equal(trapCounts.previewWs, 0);

	// Verify all blocked trap & non-loopback probes were actively cancelled with ERR_BLOCKED_BY_CLIENT
	for (const expectedBlocked of [
		`http://127.0.0.1:${blockedServicePort}/direct-api`,
		`http://127.0.0.1:${blockedServicePort}/from-redirect`,
		"http://non-loopback.invalid:8080/subresource",
		"http://non-loopback.invalid:8080/from-redirect",
	]) {
		assert.ok(
			blockedByClientUrls.includes(expectedBlocked),
			`expected ERR_BLOCKED_BY_CLIENT for ${expectedBlocked}, got: ${JSON.stringify(blockedByClientUrls)}`,
		);
	}

	// Still exactly 1 model request total, zero foreign responses, zero unexpected foreign attempts, zero page errors
	assert.equal(modelRequests.length, 1);
	assert.deepEqual(foreignUnexpectedRequests, []);
	assert.deepEqual(foreignResponses, []);
	assert.deepEqual(problems, []);
	process.stdout.write(`Electron user-shell & web-preview smoke passed. Screenshots: ${output}\n`);
} finally {
	await app?.close();
	closeDev1Sockets();
	modelServer.closeAllConnections();
	trapServer.closeAllConnections();
	devServer1.closeAllConnections();
	devServer2.closeAllConnections();
	devServerIpv6.closeAllConnections();
	const closeServer = (srv) => (srv.listening ? new Promise((done) => srv.close(done)) : Promise.resolve());
	await Promise.all([
		closeServer(modelServer),
		closeServer(trapServer),
		closeServer(devServer1),
		closeServer(devServer2),
		closeServer(devServerIpv6),
		rm(root, { recursive: true, force: true }),
	]);
}
