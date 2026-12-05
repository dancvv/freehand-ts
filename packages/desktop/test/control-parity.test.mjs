import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { saveSetting, setFolderTrust } from "@freehandts/host";
import { storeImage } from "../dist/composer-store.js";
import { DesktopUserShell } from "../dist/user-shell-main.js";
import { DesktopWorkspace } from "../dist/workspace.js";

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);

async function waitUntil(predicate, label, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const hit = predicate();
		if (hit) return hit;
		assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
		await wait(15);
	}
}

function makeEnv(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-desktop-control-parity-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const stateFile = join(root, "desktop", "workspace.json");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(home, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync(
		"git",
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init"],
		{ cwd },
	);
	const prevHome = process.env.FREEHANDTS_HOME;
	const prevKey = process.env.FH_LOCAL_TEST_KEY;
	process.env.FREEHANDTS_HOME = home;
	process.env.FH_LOCAL_TEST_KEY = "local-test-only";
	t.after(() => {
		if (prevHome === undefined) delete process.env.FREEHANDTS_HOME;
		else process.env.FREEHANDTS_HOME = prevHome;
		if (prevKey === undefined) delete process.env.FH_LOCAL_TEST_KEY;
		else process.env.FH_LOCAL_TEST_KEY = prevKey;
	});
	return { root, cwd, home, stateFile };
}

async function startServer(t, handler) {
	const bodies = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = JSON.parse(raw || "{}");
			const idx = bodies.length;
			bodies.push(body);
			handler(body, res, idx);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(() => resolve())));
	return { url: `http://127.0.0.1:${server.address().port}`, bodies };
}

function sendReply(res, text) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				model: "gpt-6-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
			},
		})}\n\n`,
	);
}

function sendBash(res, callId, command) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				model: "gpt-6-astra",
				status: "completed",
				output: [
					{
						type: "function_call",
						call_id: callId,
						name: "bash",
						arguments: JSON.stringify({ command, description: "desktop fixture bash", timeout_s: 30 }),
					},
				],
			},
		})}\n\n`,
	);
}

test("DesktopWorkspace image-only submit and steer send '(see the image)' (control.py:519, app.js:3905)", async (t) => {
	const env = makeEnv(t);
	await setFolderTrust(env.cwd, true, env.home);
	const server = await startServer(t, (_body, res, idx) => {
		if (idx === 0) sendBash(res, "c_img_wait", "sleep 0.4");
		else sendReply(res, "Checked images.");
	});
	await saveSetting("sandbox", "host", env.home);
	await saveSetting("provider", "openai-responses", env.home);
	await saveSetting("model", "gpt-6-astra", env.home);
	await saveSetting("api_base", server.url, env.home);
	await saveSetting("api_key_env", "FH_LOCAL_TEST_KEY", env.home);
	await saveSetting("mid_turn_steering", false, env.home);

	const workspace = new DesktopWorkspace(env.stateFile);
	t.after(() => workspace.stopAll());
	workspace.setProject(env.cwd);
	const sid = workspace.newSession().session.meter.sessionId;
	const sessionDir = join(env.home, "sessions", sid);
	const imgRef = storeImage(sessionDir, "shot.png", PNG, env.home);

	workspace.submit({ sessionId: sid, content: { text: "", images: [imgRef], comments: [] } });
	await waitUntil(() => server.bodies.length >= 1, "first image-only model request");
	workspace.steer({ sessionId: sid, content: { text: "   ", images: [imgRef], comments: [] } });
	await waitUntil(() => !workspace.isRunning(sid), "desktop turn settled");

	assert.equal(server.bodies.length, 2);
	const firstUser = server.bodies[0].input[0];
	const firstText = firstUser.content.find((p) => p.type === "input_text")?.text;
	assert.match(firstText, /<\/context>\n\n\(see the image\)$/);

	const hasSteeredFallback = server.bodies[1].input.some(
		(item) =>
			item.role === "user" &&
			Array.isArray(item.content) &&
			item.content.some((p) => p.type === "input_text" && p.text === "(see the image)"),
	);
	assert.equal(hasSteeredFallback, true, "steered image-only message must send '(see the image)'");
});

test("DesktopUserShell shares stopped !cmd with '\\n[stopped]' and queues !cmd during a running turn (control.py:817-825)", async (t) => {
	const env = makeEnv(t);
	await setFolderTrust(env.cwd, true, env.home);
	const gateFile = join(env.cwd, "release-bash");
	const server = await startServer(t, (_body, res, idx) => {
		if (idx === 0) {
			sendBash(res, "c_wait_shell", `while [ ! -f "${gateFile}" ]; do sleep 0.05; done; echo released`);
		} else {
			sendReply(res, "Saw queued shell command.");
		}
	});
	await saveSetting("sandbox", "host", env.home);
	await saveSetting("provider", "openai-responses", env.home);
	await saveSetting("model", "gpt-6-astra", env.home);
	await saveSetting("api_base", server.url, env.home);
	await saveSetting("api_key_env", "FH_LOCAL_TEST_KEY", env.home);
	await saveSetting("mid_turn_steering", false, env.home);

	const workspace = new DesktopWorkspace(env.stateFile);
	t.after(() => {
		try {
			writeFileSync(gateFile, "cleanup\n", "utf8");
		} catch {}
		workspace.stopAll();
	});
	workspace.setProject(env.cwd);
	const sid = workspace.newSession().session.meter.sessionId;
	const events = [];
	const shell = new DesktopUserShell((id) => workspace.userShellSession(id), (ev) => events.push(ev));
	t.after(() => shell.dispose());

	// Start a model turn that blocks in Bash until we release it.
	workspace.submit({ sessionId: sid, content: { text: "Wait for shell", images: [], comments: [] } });
	await waitUntil(() => server.bodies.length >= 1, "turn started");

	// Run !cmd while the turn is running AND stop it mid-run; it must NOT be refused and must queue with "\n[stopped]".
	const busyRun = shell.run({
		sessionId: sid,
		command: "printf 'live-before-stop\\n'; sleep 10; printf 'after-stop\\n'",
		share: true,
	});
	await waitUntil(
		() => events.some((e) => e.kind === "output" && e.runId === busyRun.runId && e.tail.includes("live-before-stop")),
		"live output before stopping busy !cmd",
	);
	shell.stop(sid);
	const busyDone = await waitUntil(
		() => events.find((e) => e.kind === "finished" && e.runId === busyRun.runId),
		"stopped busy !cmd finish",
	);
	assert.equal(busyDone.stopped, true);
	assert.equal(busyDone.shared, true);
	assert.equal(busyDone.error, null);
	assert.match(busyDone.output, /live-before-stop/);
	assert.match(busyDone.output, /\[stopped\]/);

	// Release the model's bash tool so the next model request carries the queued shell output.
	writeFileSync(gateFile, "go\n", "utf8");
	await waitUntil(() => !workspace.isRunning(sid), "desktop turn finished");

	assert.equal(server.bodies.length, 2);
	const queuedShellItem = server.bodies[1].input.find(
		(item) =>
			item.role === "user" &&
			Array.isArray(item.content) &&
			item.content.some((p) => p.type === "input_text" && p.text.startsWith("I ran this command myself:\n")),
	);
	assert.ok(queuedShellItem, "expected queued !cmd item in second model request");
	const sharedText = queuedShellItem.content.find((p) => p.type === "input_text").text;
	const sharedOutputOnly = sharedText.split("\n").slice(2).join("\n");
	assert.match(sharedOutputOnly, /^live-before-stop\n\n\[stopped\]\n\[exit -\d+\]$/);
	assert.equal(sharedOutputOnly.includes("after-stop"), false);
	assert.equal(existsSync(join(env.home, "sessions", sid, "transcript.json")), true);
	const transcript = readFileSync(join(env.home, "sessions", sid, "transcript.json"), "utf8");
	assert.match(transcript, /\[stopped\]/);
});
