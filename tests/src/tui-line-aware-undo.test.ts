import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isJsonObject, type JsonObject } from "@freehandts/core";
import { createSession, setFolderTrust, writeSettings } from "@freehandts/host";

const cli = fileURLToPath(new URL("../../packages/cli/dist/bin.js", import.meta.url));
const pythonAvailable = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;
const ptyHarness = [
	"import errno, fcntl, os, pty, select, signal, struct, sys, termios",
	"pid, master = pty.fork()",
	"if pid == 0:",
	"    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 120, 0, 0))",
	"    os.execv(sys.argv[1], sys.argv[1:])",
	"def stop(*args):",
	"    try: os.kill(pid, signal.SIGTERM)",
	"    except ProcessLookupError: pass",
	"signal.signal(signal.SIGTERM, stop)",
	"readers = [master, 0]",
	"while True:",
	"    ready, _, _ = select.select(readers, [], [])",
	"    if master in ready:",
	"        try: data = os.read(master, 65536)",
	"        except OSError as exc:",
	"            if exc.errno != errno.EIO: raise",
	"            data = b''",
	"        if not data: break",
	"        sys.stdout.buffer.write(data)",
	"        sys.stdout.buffer.flush()",
	"    if 0 in ready:",
	"        data = os.read(0, 65536)",
	"        if data: os.write(master, data)",
	"        else:",
	"            readers.remove(0)",
	"            stop()",
	"_, status = os.waitpid(pid, 0)",
	"sys.exit(os.waitstatus_to_exitcode(status))",
].join("\n");

async function until(predicate: () => boolean, message: () => string): Promise<void> {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (predicate()) return;
		await wait(20);
	}
	assert.fail(message());
}

function terminal(t: TestContext, args: string[], cwd: string, home: string) {
	const child = spawn("python3", ["-u", "-c", ptyHarness, process.execPath, cli, ...args], {
		cwd,
		env: { ...process.env, FREEHANDTS_HOME: home, TERM: "xterm-256color", OPENAI_API_KEY: "local-test-only" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (part: string) => { output += part; });
	child.stderr.setEncoding("utf8").on("data", (part: string) => { output += part; });
	const done = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	t.after(async () => {
		if (child.exitCode === null) {
			child.kill("SIGTERM");
			await Promise.race([
				done,
				wait(2000).then(() => {
					if (child.exitCode === null) child.kill("SIGKILL");
				}),
			]);
		}
		await Promise.race([done, wait(1000)]);
	});
	return {
		send: (keys: string) => child.stdin.write(keys),
		see: (text: string, from = 0) =>
			until(
				() => output.includes(text, from),
				() => `Missing terminal output ${JSON.stringify(text)} in ${JSON.stringify(output.slice(Math.max(from, output.length - 4000)))}`,
			),
		output: () => output,
		done,
	};
}

function reply(res: ServerResponse, textOrCall: string | JsonObject): void {
	const item =
		typeof textOrCall === "string"
			? ({ type: "message", role: "assistant", content: [{ type: "output_text", text: textOrCall }] } satisfies JsonObject)
			: textOrCall;
	res.write(
		`data: ${JSON.stringify({
			type: "response.completed",
			response: {
				status: "completed",
				model: "gpt-6.1-sol",
				output: [item],
				usage: { input_tokens: 100, output_tokens: 15, cost_usd: 0.002 },
			},
		})}\n\n`,
	);
	res.end();
}

function bash(res: ServerResponse, id: string, command: string): void {
	reply(res, {
		type: "function_call",
		call_id: id,
		name: "bash",
		arguments: JSON.stringify({ command, timeout_s: 10 }),
	});
}

async function mockProvider(t: TestContext) {
	const requests: Array<{ body: JsonObject; response: ServerResponse }> = [];
	const server = createServer((req, response) => {
		let raw = "";
		req.setEncoding("utf8").on("data", (part: string) => { raw += part; });
		req.on("end", () => {
			const body: unknown = JSON.parse(raw);
			assert.ok(isJsonObject(body));
			if (typeof body["instructions"] === "string" && body["instructions"].startsWith("You name conversations.")) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						id: "resp_title",
						model: "gpt-6.1-sol",
						status: "completed",
						output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Undo Session" }] }],
						usage: { input_tokens: 10, output_tokens: 2 },
					}),
				);
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			requests.push({ body, response });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return {
		url: `http://127.0.0.1:${address.port}/v1`,
		request: async (index: number) => {
			await until(() => requests.length > index, () => `Timed out waiting for request ${index}`);
			return requests[index]!;
		},
	};
}

test("TUI /undo preserves disjoint user edits, asks with No-first on conflict, allows force + next-/undo put-back, and notifies model", {
	skip: !pythonAvailable && "Python 3 and a POSIX PTY are required",
	timeout: 45000,
}, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "freehand-tui-undo-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(cwd);
	const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}\n`).join("");
	writeFileSync(join(cwd, "disjoint.txt"), lines, "utf8");
	writeFileSync(join(cwd, "keep.txt"), "original\n", "utf8");

	const provider = await mockProvider(t);
	await setFolderTrust(cwd, true, home);
	writeSettings({ api_base: provider.url, auth: "none", sandbox: "host", model: "gpt-6.1-sol" }, home);
	const created = createSession({ cwd, homeDir: home, interactive: true });

	const live = terminal(t, ["--resume", created.id], cwd, home);
	await live.see("\x1b[?2004h");

	// Turn 1: agent edits keep.txt ("changed\n")
	const turn1Start = live.output().length;
	live.send("change keep file\r");
	const req0 = await provider.request(0);
	bash(req0.response, "call_1", "printf 'changed\\n' > keep.txt");
	const req1 = await provider.request(1);
	reply(req1.response, "Changed keep.txt.");
	await live.see("Worked for ", turn1Start);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "changed\n");

	// Turn 2: agent edits line 1 of disjoint.txt
	const turn2Start = live.output().length;
	live.send("edit disjoint file\r");
	const req2 = await provider.request(2);
	bash(
		req2.response,
		"call_2",
		"python3 -c 's=open(\"disjoint.txt\").read().replace(\"line 1\\n\",\"agent 1\\n\"); open(\"disjoint.txt\",\"w\").write(s)'",
	);
	const req3 = await provider.request(3);
	reply(req3.response, "Edited disjoint.txt.");
	await live.see("Worked for ", turn2Start);

	// User edits line 8 of disjoint.txt (disjoint!) and runs /undo -> keeps user's line 8 automatically!
	writeFileSync(
		join(cwd, "disjoint.txt"),
		readFileSync(join(cwd, "disjoint.txt"), "utf8").replace("line 8\n", "mine 8\n"),
	);
	const disjointUndoStart = live.output().length;
	live.send("/undo\r");
	await live.see("kept your edits in other lines", disjointUndoStart);
	assert.equal(readFileSync(join(cwd, "disjoint.txt"), "utf8"), lines.replace("line 8\n", "mine 8\n"));

	// User makes a conflicting edit to keep.txt!
	writeFileSync(join(cwd, "keep.txt"), "mine\n", "utf8");

	// First /undo: shows exact conflicting file and defaults to "No, keep my changes".
	const declineStart = live.output().length;
	live.send("/undo\r");
	await live.see("keep.txt changed after the agent edited it, in the same places", declineStart);
	await live.see("Overwrite those changes too?", declineStart);
	live.send("\r"); // Enter selects first option: "No, keep my changes"
	await live.see("Kept.", declineStart);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "mine\n");

	// Second /undo: test post-preview stale guard! Edit keep.txt while prompt is open, then confirm overwrite.
	const staleStart = live.output().length;
	live.send("/undo\r");
	await live.see("Overwrite those changes too?", staleStart);
	writeFileSync(join(cwd, "keep.txt"), "mine-after-prompt\n", "utf8");
	live.send("\x1b[B\r"); // Select "Yes, overwrite them"
	await live.see("Files changed since the preview was loaded", staleStart);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "mine-after-prompt\n");

	// Third /undo: explicitly confirm overwrite on the live version -> overwrites to original!
	const forceStart = live.output().length;
	live.send("/undo\r");
	await live.see("Overwrite those changes too?", forceStart);
	live.send("\x1b[B\r"); // Move down to "Yes, overwrite them" and Enter
	await live.see("Restored 1 file(s)", forceStart);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "original\n");

	// Post-revert overlapping edit stops /undo put-back cleanly and keeps the backup for retry!
	writeFileSync(join(cwd, "keep.txt"), "post-revert-edit\n", "utf8");
	const putBackConflictStart = live.output().length;
	live.send("/undo\r");
	await live.see("Put back your changes to keep.txt", putBackConflictStart);
	live.send("\x1b[B\r"); // Move down to "Yes, put them back" and Enter
	await live.see("changed after the forced revert", putBackConflictStart);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "post-revert-edit\n");

	// Once user puts keep.txt back to the reverted baseline, the retained backup puts back cleanly!
	writeFileSync(join(cwd, "keep.txt"), "original\n", "utf8");
	const putBackStart = live.output().length;
	live.send("/undo\r");
	await live.see("Put back your changes to keep.txt", putBackStart);
	live.send("\x1b[B\r"); // Move down to "Yes, put them back" and Enter
	await live.see("Put back 1 file.", putBackStart);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "mine-after-prompt\n");

	// Next user turn carries the harness note telling the model the user put their changes back.
	const followStart = live.output().length;
	live.send("what now?\r");
	const req4 = await provider.request(4);
	assert.ok(JSON.stringify(req4.body).includes("put back their own changes to these files: keep.txt"));
	reply(req4.response, "Understood.");
	await live.see("Worked for ", followStart);

	live.send("\x15/quit\r");
	assert.equal(await live.done, 0);
});
