import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { projectPath } from "../dist/paths.js";
import { DesktopUserShell } from "../dist/user-shell-main.js";
import { parseUserShellInput } from "../dist/user-shell-protocol.js";
import {
	allowPreviewSubframeNavigation,
	allowPreviewSubframeRequest,
	parseBlockedPortsEnv,
	parseLocalPreviewResourceUrl,
	parseLocalPreviewUrl,
} from "../dist/web-preview-url.js";
import { DesktopWorkspace } from "../dist/workspace.js";

function makeTempDir(t, prefix = "freehand-shell-preview-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function waitUntil(predicate, label, timeoutMs = 8000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const hit = predicate();
		if (hit) return hit;
		assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
		await wait(15);
	}
}

test("parseUserShellInput distinguishes shared !cmd from local !!cmd", () => {
	assert.deepEqual(parseUserShellInput("!pwd"), { command: "pwd", share: true });
	assert.deepEqual(parseUserShellInput("  ! echo hi  "), { command: "echo hi", share: true });
	assert.deepEqual(parseUserShellInput("!!git status"), { command: "git status", share: false });
	assert.deepEqual(parseUserShellInput("  !!  ls -la "), { command: "ls -la", share: false });
	assert.equal(parseUserShellInput("!"), null);
	assert.equal(parseUserShellInput("!!   "), null);
	assert.equal(parseUserShellInput("hello !world"), null);
});

test("DesktopUserShell executes !cmd/!!cmd in session cwd, isolates targets, supports cancellation, and shares only !cmd via SDK", { timeout: 20_000 }, async (t) => {
	const root = makeTempDir(t);
	const home = join(root, "home");
	const dirA = join(root, "proj-a");
	const dirB = join(root, "proj-b");
	mkdirSync(home, { recursive: true });
	mkdirSync(dirA, { recursive: true });
	mkdirSync(dirB, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify({ sandbox: "host" }));
	writeFileSync(join(dirA, "marker.txt"), "FROM_A\n");
	writeFileSync(join(dirB, "marker.txt"), "FROM_B\n");

	const prevHome = process.env.FREEHANDTS_HOME;
	process.env.FREEHANDTS_HOME = home;
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
	});

	const workspace = new DesktopWorkspace(join(root, "desktop", "workspace.json"));
	workspace.setProject(dirA);
	const idA = workspace.newSession().session.meter.sessionId;
	workspace.setProject(dirB);
	const idB = workspace.newSession().session.meter.sessionId;
	workspace.openSession(idA);

	const events = [];
	const shell = new DesktopUserShell((id) => workspace.userShellSession(id), (event) => events.push(event));
	t.after(() => shell.dispose());

	// Wrong target session must be rejected (cannot misroute to unselected session B)
	assert.throws(() => shell.run({ sessionId: idB, command: "cat marker.txt", share: false }), /selected session changed/);

	// 1. Local !!cmd runs in session A's cwd and does NOT touch transcript.json
	const transcriptA = join(home, "sessions", idA, "transcript.json");
	const localRun = shell.run({ sessionId: idA, command: "pwd && cat marker.txt && exit 7", share: false });
	const localDone = await waitUntil(
		() => events.find((e) => e.kind === "finished" && e.runId === localRun.runId),
		"local !!cmd finish",
	);
	assert.equal(localDone.exitCode, 7);
	assert.equal(localDone.shared, false);
	assert.equal(localDone.stopped, false);
	assert.match(localDone.output, new RegExp(projectPath(dirA).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(localDone.output, /FROM_A/);
	assert.equal(existsSync(transcriptA), false);

	// 2. Shared !cmd writes output to transcript.json via SDK addSharedShellOutput
	const sharedRun = shell.run({ sessionId: idA, command: "cat marker.txt", share: true });
	const sharedDone = await waitUntil(
		() => events.find((e) => e.kind === "finished" && e.runId === sharedRun.runId),
		"shared !cmd finish",
	);
	assert.equal(sharedDone.exitCode, 0);
	assert.equal(sharedDone.shared, true);
	assert.equal(sharedDone.stopped, false);
	assert.equal(sharedDone.output, "FROM_A");
	const transcriptText = readFileSync(transcriptA, "utf8");
	assert.match(transcriptText, /I ran this command myself:/);
	assert.match(transcriptText, /\$ cat marker\.txt/);
	assert.match(transcriptText, /FROM_A/);
	assert.match(transcriptText, /\[exit 0\]/);

	// 3. Cancellation terminates process tree and shares stopped !cmd with "\n[stopped]" (control.py:817-825)
	const cancelRun = shell.run({ sessionId: idA, command: "printf 'before-stop\\n'; sleep 10; printf 'never-seen\\n'", share: true });
	await waitUntil(
		() => events.some((e) => e.kind === "output" && e.runId === cancelRun.runId && e.tail.includes("before-stop")),
		"live output before cancel",
	);
	shell.stop(idA);
	const cancelDone = await waitUntil(
		() => events.find((e) => e.kind === "finished" && e.runId === cancelRun.runId),
		"cancelled shell finish",
	);
	assert.equal(cancelDone.stopped, true);
	assert.equal(cancelDone.shared, true);
	assert.equal(cancelDone.output.includes("never-seen"), false);
	assert.match(cancelDone.output, /before-stop/);
	assert.match(cancelDone.output, /\[stopped\]/);
	const afterCancelTranscript = readFileSync(transcriptA, "utf8");
	const parsedAfterCancel = JSON.parse(afterCancelTranscript);
	const lastSharedText = parsedAfterCancel.items.at(-1).content[0].text;
	const sharedOutputBody = lastSharedText.split("\n").slice(2).join("\n");
	assert.match(sharedOutputBody, /^before-stop\n\n\[stopped\]\n\[exit -\d+\]$/);
	assert.equal(sharedOutputBody.includes("never-seen"), false);

	// 4. Cancelled local !!cmd still does NOT write to transcript.json
	const localCancelRun = shell.run({ sessionId: idA, command: "printf 'local-only-stop\\n'; sleep 10", share: false });
	await waitUntil(
		() => events.some((e) => e.kind === "output" && e.runId === localCancelRun.runId && e.tail.includes("local-only-stop")),
		"live output before local cancel",
	);
	shell.stop(idA);
	const localCancelDone = await waitUntil(
		() => events.find((e) => e.kind === "finished" && e.runId === localCancelRun.runId),
		"cancelled local shell finish",
	);
	assert.equal(localCancelDone.stopped, true);
	assert.equal(localCancelDone.shared, false);
	assert.equal(readFileSync(transcriptA, "utf8"), afterCancelTranscript);
});

test("parseLocalPreviewUrl, parseLocalPreviewResourceUrl, allowPreviewSubframeRequest, and CSP enforce loopback-only across 127.0.0.1, localhost, and [::1]", () => {
	const blocked = [8123, 9999];
	assert.deepEqual(parseLocalPreviewUrl("localhost:3000", { blockedPorts: blocked }), {
		ok: true,
		url: "http://localhost:3000/",
		host: "localhost",
		port: 3000,
		protocol: "http:",
	});
	assert.deepEqual(parseLocalPreviewUrl("http://127.0.0.1:4173/dashboard?tab=1", { blockedPorts: blocked }), {
		ok: true,
		url: "http://127.0.0.1:4173/dashboard?tab=1",
		host: "127.0.0.1",
		port: 4173,
		protocol: "http:",
	});
	// Embedded iframe preview matches Chromium's valid frame-src CSP (localhost & 127.0.0.1 only);
	// [::1] literals are rejected for embedded frames with guidance, and accepted for Open in browser.
	const ipv6Embedded = parseLocalPreviewUrl("http://[::1]:5173/", { blockedPorts: blocked });
	assert.equal(ipv6Embedded.ok, false);
	assert.match(ipv6Embedded.error, /localhost:5173/i);
	assert.deepEqual(parseLocalPreviewUrl("http://[::1]:5173/", { blockedPorts: blocked, allowIpv6Literal: true }), {
		ok: true,
		url: "http://[::1]:5173/",
		host: "[::1]",
		port: 5173,
		protocol: "http:",
	});
	assert.deepEqual(parseLocalPreviewUrl("[::1]:5173", { blockedPorts: blocked, allowIpv6Literal: true }), {
		ok: true,
		url: "http://[::1]:5173/",
		host: "[::1]",
		port: 5173,
		protocol: "http:",
	});
	assert.equal(parseLocalPreviewUrl("http://[::1]:8123/", { blockedPorts: blocked, allowIpv6Literal: true }).ok, false);

	for (const rejected of [
		"",
		"   ",
		"https://example.com:443",
		"http://192.168.1.5:3000",
		"http://0.0.0.0:3000",
		"http://127.0.0.2:3000",
		"http://[::2]:3000",
		"http://localhost.evil.com:3000",
		"http://localhost/",
		"http://127.0.0.1/",
		"http://[::1]/",
		"http://user:secret@127.0.0.1:3000",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,<h1>hi</h1>",
		"http://127.0.0.1:8123/",
		"http://localhost:9999/api",
		"http://[::1]:8123/",
	]) {
		const parsed = parseLocalPreviewUrl(rejected, { blockedPorts: blocked });
		assert.equal(parsed.ok, false, `expected reject: ${rejected}`);
	}

	assert.equal(allowPreviewSubframeNavigation("about:blank", blocked), true);
	assert.equal(allowPreviewSubframeNavigation("blob:null/1234", blocked), true);
	assert.equal(allowPreviewSubframeNavigation("http://127.0.0.1:3000/", blocked), true);
	assert.equal(allowPreviewSubframeNavigation("http://localhost:3000/", blocked), true);
	assert.equal(allowPreviewSubframeNavigation("http://[::1]:3000/", blocked), false);
	assert.equal(allowPreviewSubframeNavigation("http://127.0.0.1:8123/", blocked), false);
	assert.equal(allowPreviewSubframeNavigation("http://[::1]:8123/", blocked), false);
	assert.equal(allowPreviewSubframeNavigation("https://example.com/", blocked), false);
	assert.equal(allowPreviewSubframeNavigation("file:///etc/passwd", blocked), false);

	// Subresources, redirects, HMR WebSockets, and inert PDF blob support
	for (const allowedReq of [
		{ url: "http://127.0.0.1:3000/app.js", resourceType: "script" },
		{ url: "http://localhost:3000/app.css", resourceType: "stylesheet" },
		{ url: "http://[::1]:3000/api/status", resourceType: "xhr" },
		{ url: "https://[::1]:3443/api/status", resourceType: "xhr" },
		{ url: "ws://127.0.0.1:3000/hmr", resourceType: "webSocket" },
		{ url: "ws://localhost:3000/hmr", resourceType: "webSocket" },
		{ url: "ws://[::1]:3000/hmr", resourceType: "webSocket" },
		{ url: "wss://[::1]:3443/hmr", resourceType: "webSocket" },
		{ url: "blob:file:///pdf-1234", resourceType: "subFrame" },
		{ url: "about:blank", resourceType: "subFrame" },
		{ url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html", resourceType: "script" },
		{ url: "data:image/png;base64,AA", resourceType: "image" },
	]) {
		assert.equal(
			allowPreviewSubframeRequest(allowedReq.url, { blockedPorts: blocked, resourceType: allowedReq.resourceType }),
			true,
			`expected allow: ${allowedReq.url}`,
		);
	}

	for (const deniedReq of [
		{ url: "https://external.invalid:443/app.js", resourceType: "script" },
		{ url: "http://192.168.1.5:3000/api", resourceType: "xhr" },
		{ url: "http://169.254.169.254:80/latest/meta-data/", resourceType: "xhr" },
		{ url: "http://127.0.0.2:3000/api", resourceType: "xhr" },
		{ url: "http://0.0.0.0:3000/api", resourceType: "xhr" },
		{ url: "http://[::2]:3000/api", resourceType: "xhr" },
		{ url: "http://[::ffff:127.0.0.1]:3000/api", resourceType: "xhr" },
		{ url: "ws://external.invalid:8080/hmr", resourceType: "webSocket" },
		{ url: "wss://192.168.1.5:8080/hmr", resourceType: "webSocket" },
		{ url: "http://127.0.0.1:8123/api", resourceType: "xhr" },
		{ url: "http://localhost:8123/api", resourceType: "xhr" },
		{ url: "http://[::1]:8123/api", resourceType: "xhr" },
		{ url: "ws://127.0.0.1:8123/hmr", resourceType: "webSocket" },
		{ url: "ws://localhost:9999/hmr", resourceType: "webSocket" },
		{ url: "ws://[::1]:8123/hmr", resourceType: "webSocket" },
		{ url: "http://user:pass@127.0.0.1:3000/api", resourceType: "xhr" },
		{ url: "ws://user:pass@localhost:3000/hmr", resourceType: "webSocket" },
		{ url: "http://localhost/no-port", resourceType: "xhr" },
		{ url: "http://[::1]/no-port", resourceType: "xhr" },
		{ url: "ftp://127.0.0.1:21/file", resourceType: "other" },
		{ url: "file:///etc/passwd", resourceType: "xhr" },
		{ url: "data:text/html,<h1>nope</h1>", resourceType: "subFrame" },
		{ url: "ws://127.0.0.1:3000/hmr", resourceType: "subFrame" },
	]) {
		assert.equal(
			allowPreviewSubframeRequest(deniedReq.url, { blockedPorts: blocked, resourceType: deniedReq.resourceType }),
			false,
			`expected deny: ${deniedReq.url} (${deniedReq.resourceType})`,
		);
	}
	assert.equal(parseLocalPreviewResourceUrl("ws://[::1]:5173/hmr", { blockedPorts: blocked }).ok, true);
	assert.equal(parseLocalPreviewResourceUrl("ws://[::1]:8123/hmr", { blockedPorts: blocked }).ok, false);

	// Confirm index.html CSP frame-src matches valid Chromium host-source syntax (blob:, localhost, 127.0.0.1; no invalid [::1])
	const indexHtml = readFileSync(new URL("../src/index.html", import.meta.url), "utf8");
	const frameSrcMatch = indexHtml.match(/frame-src\s+([^";]+)/u);
	assert.ok(frameSrcMatch, "index.html CSP must declare frame-src");
	for (const token of [
		"blob:",
		"http://localhost:*",
		"http://127.0.0.1:*",
		"https://localhost:*",
		"https://127.0.0.1:*",
	]) {
		assert.ok(frameSrcMatch[1].includes(token), `index.html frame-src missing ${token}`);
	}
	assert.equal(frameSrcMatch[1].includes("[::1]"), false, "index.html frame-src must not contain invalid CSP token [::1]");

	assert.deepEqual(
		parseBlockedPortsEnv({ FREEHANDTS_SERVICE_PORT: "8123", FREEHANDTS_BLOCKED_PREVIEW_PORTS: "8123, 9001, bad, 70000" }).sort((a, b) => a - b),
		[8123, 9001],
	);
});
