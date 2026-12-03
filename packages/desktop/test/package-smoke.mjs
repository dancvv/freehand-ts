import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";

const [executable, arch = process.arch] = process.argv.slice(2);
assert.ok(executable, "Pass the installed executable path and expected architecture.");
const root = await mkdtemp(join(tmpdir(), "freehand-package-smoke-"));
const cwd = await realpath(root);
const home = join(cwd, "Freehand 'home' ‚ ‛ & $ files");
const profile = join(cwd, "profile");
const marker = "freehand-packaged-bash";
const terminalPrompt = "Continue from the packaged terminal.";
const terminalReply = "The packaged terminal continued the desktop session.";
const handoffReply = "The packaged desktop read the terminal reply.";
const problems = [];
let calls = 0;

const server = createServer(async (request, response) => {
	try {
		assert.equal(request.url, "/responses");
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const { input, tools } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		assert.deepEqual(tools.map(({ name }) => name), ["bash"]);
		const last = input.findLast((item) => item.role !== "developer");
		let output;
		calls += 1;
		if (calls === 1) {
			assert.equal(last.role, "user");
			output = [{
				type: "function_call", name: "bash", call_id: "packaged-tool",
				arguments: JSON.stringify({ command: `printf '%s\\n' '${marker}'`, timeout_s: 10 }),
			}];
		} else if (calls === 2) {
			assert.equal(last.type, "function_call_output");
			assert.match(last.output, new RegExp(marker));
			output = reply("Packaged runtime passed.");
		} else if (calls === 3) {
			assert.match(JSON.stringify(last), new RegExp(terminalPrompt));
			assert.match(JSON.stringify(input), /Packaged runtime passed/);
			output = reply(terminalReply);
		} else {
			assert.equal(calls, 4);
			assert.ok(JSON.stringify(input).includes(terminalReply));
			output = reply(handoffReply);
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(`data: ${JSON.stringify({
			type: "response.completed", response: { status: "completed", model: "gpt-6.1-sol", output },
		})}\n\n`);
	} catch (error) {
		problems.push(error);
		response.writeHead(500).end("Package smoke fixture failed.");
	}
});

function reply(text) {
	return [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }];
}

async function submitTurn(page, prompt) {
	return await page.evaluate(async (text) => {
		let unsubscribe;
		let timer;
		const settled = new Promise((done) => {
			unsubscribe = window.freehand.onUpdate(({ change }) => {
				if (change.kind === "settled") done(change);
			});
		});
		try {
			const result = await window.freehand.submit(text);
			if (!result.ok) throw new Error(result.error);
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("Packaged turn did not settle.")), 30_000);
			});
			const change = await Promise.race([settled, timeout]);
			if (change.error) throw new Error(change.error);
			return change.view;
		} finally {
			clearTimeout(timer);
			unsubscribe();
		}
	}, prompt);
}

function terminal(file, args, options, input = "") {
	return new Promise((done, reject) => {
		const child = execFile(file, args, { timeout: 30_000, ...options }, (error, stdout, stderr) => {
			if (error) reject(new Error(`${error.message}\n${stdout}\n${stderr}`, { cause: error }));
			else done(stdout);
		});
		child.stdin.end(input);
	});
}

async function checkTerminal(app, page, executable, id) {
	const windows = process.platform === "win32";
	const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
	const env = { ...process.env, PATH: windows ? system : "/usr/bin:/bin" };
	delete env.FREEHAND_HOME;
	const directory = dirname(executable);
	const cli = (args) => windows
		? terminal(join(system, "cmd.exe"), ["/d", "/s", "/c", `freehand.cmd ${args.join(" ")}`], {
			cwd: directory, env: { ...env, FREEHAND_HOME: home }, windowsVerbatimArguments: true,
		})
		: terminal(join(directory, "freehand"), args, { cwd, env: { ...env, FREEHAND_HOME: home } });
	assert.match(await cli(["--help"]), /--resume/);
	assert.ok((await cli(["sessions", "list", "--all"])).includes(id));

	await app.evaluate(({ clipboard }) => {
		const original = clipboard.writeText;
		globalThis.packageSmokeClipboard = { original, text: "" };
		clipboard.writeText = (text) => { globalThis.packageSmokeClipboard.text = text; };
	});
	const handoff = await page.evaluate(() => window.freehand.copyResume());
	const command = await app.evaluate(({ clipboard }) => {
		const callback = globalThis.packageSmokeClipboard;
		clipboard.writeText = callback.original;
		delete globalThis.packageSmokeClipboard;
		return callback.text;
	});
	assert.ok(handoff.ok, JSON.stringify(handoff));
	assert.ok(command.includes(id));
	const input = `${terminalPrompt}\n`;
	const output = windows
		? await terminal(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), [
			"-NoProfile", "-NonInteractive", "-Command", `${command}; exit $global:LASTEXITCODE`,
		], { cwd, env }, input)
		: await terminal("/bin/sh", ["-c", command], { cwd, env }, input);
	assert.ok(output.includes(`Resumed ${id}`), output);
	assert.ok(output.includes(terminalReply), output);
}

let app;
try {
	await mkdir(home);
	await new Promise((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", done);
	});
	await writeFile(join(home, "config.json"), JSON.stringify({
		model: "gpt-6.1-sol", api_base: `http://127.0.0.1:${server.address().port}`, auth: "none",
		sandbox: process.platform === "linux" ? "host" : "native", progress_updates: false,
	}));
	app = await electron.launch({
		executablePath: resolve(executable), cwd, args: [`--user-data-dir=${profile}`], chromiumSandbox: true,
		env: { ...process.env, FREEHAND_HOME: home }, timeout: 45_000,
	});
	const page = await app.firstWindow();
	page.on("pageerror", (error) => problems.push(error));
	await page.waitForLoadState("load");
	assert.equal(await page.title(), "Freehand TS");
	const runtime = await app.evaluate(({ app, BrowserWindow }) => ({
		packaged: app.isPackaged, appPath: app.getAppPath(), executable: process.execPath, cwd: process.cwd(), arch: process.arch,
		sandbox: BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences().sandbox,
	}));
	assert.equal(runtime.packaged, true);
	assert.equal(runtime.cwd, cwd);
	assert.equal(runtime.arch, arch);
	assert.equal(runtime.sandbox, true);
	assert.match(runtime.appPath, /[\\/]resources[\\/]app$/i);
	for (const file of ["index.html", "style.css", "message-content.css", "renderer.bundle.js", "marked-LICENSE.txt", "preload.cjs"]) {
		assert.ok((await readFile(join(runtime.appPath, "dist", file))).length, file);
	}
	assert.equal(await realpath(fileURLToPath(page.url())), await realpath(join(runtime.appPath, "dist", "index.html")));
	const initial = await page.evaluate(() => window.freehand.view());
	assert.ok(initial.ok, JSON.stringify(initial));
	if (process.platform === "win32") {
		const blocked = await page.evaluate(() => window.freehand.newSession());
		assert.equal(blocked.ok, false);
		assert.equal(blocked.recovery, "defaults");
		assert.match(blocked.error, /native Bash sandbox is unavailable/i);
		const settings = await page.evaluate(() => window.freehand.saveSettings({
			scope: "defaults", model: "gpt-6.1-sol", sandbox: "host",
		}));
		assert.ok(settings.ok, JSON.stringify(settings));
	}
	const session = await page.evaluate(() => window.freehand.newSession());
	assert.ok(session.ok, JSON.stringify(session));
	const id = session.data.session.meter.sessionId;
	const completed = await submitTurn(page, "Run the package smoke command.");
	assert.equal(calls, 2);
	assert.match(JSON.stringify(completed), /Packaged runtime passed/);
	await checkTerminal(app, page, runtime.executable, id);
	const shared = await page.evaluate(() => window.freehand.view());
	assert.ok(shared.ok, JSON.stringify(shared));
	assert.ok(JSON.stringify(shared.data.session.entries).includes(terminalReply));
	const continued = await submitTurn(page, "Confirm the packaged terminal handoff.");
	assert.equal(calls, 4);
	assert.ok(JSON.stringify(continued).includes(handoffReply));
	assert.deepEqual(await readdir(join(home, "sessions")), [id]);
	const transcript = await readFile(join(home, "sessions", id, "transcript.json"), "utf8");
	for (const text of [terminalPrompt, terminalReply, handoffReply]) assert.ok(transcript.includes(text));
	assert.deepEqual(problems, []);
	process.stdout.write(`Packaged Electron ${arch}, renderer, preload, SDK, Bash and terminal handoff passed from ${cwd}\n`);
} finally {
	try {
		if (app) await app.close();
	} finally {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		await rm(root, { recursive: true, force: true });
	}
}
