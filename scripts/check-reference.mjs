import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AnthropicProvider, DEFAULT_CONFIG, toolSpecs } from "@freehand/core";
import { buildContextBlock, createSession, readSessionConfig, SERVICES, CONTEXT_WINDOWS } from "@freehand/host";

const revision = "bce1caca2b0344693f3335288b000fea919edae6";
const checkout = process.argv[2];
if (!checkout) throw new Error("Pass the path to a Microsoft/FreeHand Git checkout.");
const bundle = fileURLToPath(new URL("../dist/freehand-runtime.mjs", import.meta.url));
const runFile = promisify(execFile);
const root = realpathSync(mkdtempSync(join(tmpdir(), "freehand-compare-")));
const runDir = join(root, "run");
const session = join(runDir, "session");
const workdir = join(runDir, "work");
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9p8AAAAASUVORK5CYII=";
const edited = [{ type: "message", role: "user", content: [
	{ type: "input_text", text: "Keep the picture and check the previous command." },
	{ type: "input_image", image_url: image, detail: "auto" },
] }];
const fullOutput = "图🌲".repeat(50);
const task = "Inspect the fixture and maintain your own context.";

function bash(id, command, timeout_s = 4) {
	return { type: "function_call", id: `item_${id}`, call_id: id, name: "bash",
		arguments: JSON.stringify({ command, timeout_s, description: "Check the fixture" }) };
}
function message(text) {
	return { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
}
const turns = [
	{ output: [bash("first", "cp edited.json \"$FREEHAND_SESSION/transcript.json\" && printf ready > marker"),
		bash("second", "test \"$(cat marker)\" = ready && cat output.txt")] },
	{ output: [bash("timeout", "sleep 5", 1)] },
	{ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message("Part one.")] },
	{ output: [] },
	{ output: [message("The fixture is ready.")] },
];
const totals = ["status", "finish_summary", "turn", "model_calls", "bash_calls", "tool_calls", "transcript_edits",
	"last_context_tokens", "input_tokens", "cached_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens",
	"cost_usd", "cost_known"];

function redactDurations(value) {
	return JSON.parse(JSON.stringify(value, (_, v) => typeof v === "string" ? v
		.replace(/(\[exit -?\d+, )[\d.]+s\]/g, "$1<time>s]")
		.replace(/\| [\d.]+ min elapsed/g, "| <time> min elapsed") : v));
}

async function run(binary, args, upstreamPrompt) {
	mkdirSync(session, { recursive: true });
	mkdirSync(workdir);
	const childHome = join(runDir, "home");
	mkdirSync(childHome);
	const requests = [];
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.url, "/v1/responses");
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks));
			const idx = requests.length;
			requests.push(body);
			const turn = turns[idx];
			assert.ok(turn, "unexpected extra model call");
			const usage = { input_tokens: 20000 + 100 * idx, input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 50 },
				output_tokens: 250, output_tokens_details: { reasoning_tokens: 30 } };
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ id: `r${idx}`, model: "fixture", status: "completed", usage, ...turn }));
		} catch (err) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: String(err) } }));
		}
	});
	await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	try {
		const cfg = {
			api_base: `http://127.0.0.1:${server.address().port}/v1`, model: "fixture", auth: "none",
			stream: false, prompt_cache_key: false, workdir, context_window: 18000, tool_output_max_chars: 23,
			pricing_per_token: { input: 0.000001, cached_input: 0.0000005, output: 0.000005,
				long_above: 20050, long: { input: 0.000002, output: 0.000007 } },
			request_max_retries: 0, stream_max_retries: 0, unbounded_connection_retries: false,
		};
		writeFileSync(join(session, "config.json"), JSON.stringify(cfg));
		writeFileSync(join(session, "task.md"), task);
		if (upstreamPrompt) writeFileSync(join(session, "prompt.md"), upstreamPrompt);
		writeFileSync(join(workdir, "edited.json"), JSON.stringify({ items: edited }));
		writeFileSync(join(workdir, "output.txt"), fullOutput);
		await runFile(binary, args, { cwd: workdir, timeout: 20000, env: {
			PATH: process.env.PATH, HOME: childHome, LANG: "en_US.UTF-8", PYTHONDONTWRITEBYTECODE: "1",
			FREEHAND_SESSION: session, FREEHAND_HOME: join(childHome, ".freehand"),
		} });
		const read = (path) => readFileSync(join(session, path), "utf8");
		const meta = JSON.parse(read(".state/meta.json"));
		const outputs = readdirSync(join(session, "log/outputs")).sort().map(f => read(`log/outputs/${f}`));
		return redactDurations({
			requests, transcript: JSON.parse(read("transcript.json")), result: read("log/result.md"), outputs,
			meta: Object.fromEntries(totals.map(k => [k, meta[k]])),
		});
	} finally {
		await new Promise(resolve => server.close(resolve));
		rmSync(runDir, { recursive: true, force: true });
	}
}

function compareFirstMessage() {
	const project = join(root, "project");
	const homeDir = join(root, "user");
	mkdirSync(homeDir);
	const skill = join(project, ".agents/skills/example");
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(homeDir, "AGENTS.md"), "Use metric units.");
	writeFileSync(join(project, "AGENTS.md"), "Run the project checks.");
	writeFileSync(join(skill, "SKILL.md"), "---\nname: inspect\ndescription: inspect sample data\n---\n");
	const reference = execFileSync("python3", ["-c", [
		"import json, sys", "from pathlib import Path", "from freehand.session import context_block",
		"print(json.dumps([context_block(Path(sys.argv[1]), project=trusted) for trusted in (False, True)]))",
	].join("\n"), project], { encoding: "utf8", env: {
		...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(root, "src"), FREEHAND_HOME: homeDir,
	} });
	const contexts = [false, true].map(trusted => buildContextBlock(project, { project: trusted, homeDir }));
	assert.deepEqual(contexts, JSON.parse(reference), "first user message context differs");
}

function compareSurfaces() {
	const project = join(root, "project");
	const homeDir = join(root, "surface-home");
	mkdirSync(homeDir);
	const settings = { model: "fixture", reasoning_effort: "low", context_window: 64000,
		model_options: { fixture: { max_output_tokens: 5000, reasoning_effort: "high" } } };
	writeFileSync(join(homeDir, "config.json"), JSON.stringify(settings));
	const upstream = JSON.parse(execFileSync("python3", ["-c", [
		"import json, sys", "from pathlib import Path", "from freehand import session",
		"def entry(interactive, web):",
		"    d = session.create(Path(sys.argv[1]), interactive=interactive, web=web)",
		"    return {'prompt': (d/'prompt.md').read_text(), 'config': json.loads((d/'config.json').read_text())}",
		"print(json.dumps({'entries': [entry(False,False),entry(True,False),entry(True,True)],'services':session.SERVICES,'windows':session.CONTEXT_WINDOWS}))",
	].join("\n"), project], { encoding: "utf8", env: {
		PATH: process.env.PATH, HOME: homeDir, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(root, "src"), FREEHAND_HOME: homeDir,
	} }));
	for (const [i, surface] of ["headless", "tui", "graphical"].entries()) {
		const { dir } = createSession({ cwd: project, homeDir, surface });
		assert.deepEqual({ prompt: readFileSync(join(dir, "prompt.md"), "utf8"), config: readSessionConfig(dir) },
			upstream.entries[i], surface + " session prompt and config differ");
	}
	for (const [name, spec] of Object.entries(upstream.services)) assert.deepEqual(SERVICES[name], spec, name);
	for (const [name, tokens] of Object.entries(upstream.windows)) assert.equal(CONTEXT_WINDOWS[name], tokens, name);
}

async function compareAnthropicAttachment() {
	const project = join(root, "project");
	writeFileSync(join(project, "figure.gif"), Buffer.from("GIF89a" + "pixels"));
	const items = [{ role: "user", content: [
		{ type: "tool_result", tool_use_id: "fixture", content: [{ type: "image", path: "figure.gif" }] },
		{ type: "image", path: "missing" }, { type: "image", source: { type: "url", url: "https://example.invalid/image" } },
	] }];
	const cfg = { ...DEFAULT_CONFIG, model: "claude-opus-5-5", workdir: project, stream: true };
	const prompt = "Inspect the attachments.";
	const reference = JSON.parse(execFileSync("python3", ["-c", [
		"import json, sys", "from types import SimpleNamespace", "from freehand.runtime.providers import Anthropic",
		"from freehand.runtime.agent import tool_specs",
		"agent = SimpleNamespace(**json.load(sys.stdin), tools=tool_specs())",
		"print(json.dumps(dict(Anthropic().params(agent), stream=True)))", // upstream sends with client.beta.messages.stream
	].join("\n")], { encoding: "utf8", input: JSON.stringify({ cfg, items, prompt }), env: {
		PATH: process.env.PATH, HOME: root, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(root, "src"),
	} }));
	let wire;
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		wire = JSON.parse(Buffer.concat(chunks));
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] }));
	});
	await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	try {
		await new AnthropicProvider().send({ cfg: { ...cfg, api_base: `http://127.0.0.1:${server.address().port}/v1` },
			items, prompt, tools: toolSpecs(), token: "fixture", requestEnds: [], signal: new AbortController().signal,
			recordSending() {}, updateRequestEnds() {} });
		assert.deepEqual(wire, reference, "Anthropic request with native and path images differs");
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

try {
	const archive = execFileSync("git", ["-C", checkout, "archive", revision, "src/freehand/runtime", "src/freehand/prompt.md",
		"src/freehand/session.py", "src/freehand/__init__.py", "src/freehand/mcp.py"],
		{ maxBuffer: 8 * 1024 * 1024 });
	execFileSync("tar", ["-xf", "-", "-C", root], { input: archive });
	const ref = join(root, "src/freehand");
	compareFirstMessage();
	compareSurfaces();
	await compareAnthropicAttachment();
	const expected = await run("python3", [join(ref, "runtime/agent.py")], readFileSync(join(ref, "prompt.md")));
	const actual = await run(process.execPath, [bundle]);
	assert.equal(expected.requests.length, turns.length);
	assert.deepEqual(expected.requests[1].input[0], edited[0]);
	assert.equal(expected.meta.bash_calls, 3);
	assert.equal(expected.meta.transcript_edits, 1);
	assert.equal(expected.meta.status, "done");
	assert.equal(expected.meta.finish_summary, "The fixture is ready.");
	const log = expected.outputs.find(text => text.endsWith(fullOutput));
	assert.ok(log);
	const shellOutput = log.slice(log.indexOf("\n") + 1);
	const omitted = [...shellOutput].length - 23;
	const context = JSON.stringify(expected.requests[2].input);
	assert.ok(context.includes(`${omitted} chars truncated`));
	assert.ok(context.includes("[killed after 1s timeout]"));
	for (const [i, req] of expected.requests.entries()) {
		assert.deepEqual(actual.requests[i], req, `model request ${i + 1} differs`);
	}
	assert.equal(actual.requests.length, expected.requests.length);
	for (const key of ["meta", "result", "transcript", "outputs"]) assert.deepEqual(actual[key], expected[key], key);
	console.log(`Matched FreeHand ${revision.slice(0, 12)}: ${turns.length} model requests, native transcript, tool outputs, usage, final result, trusted/untrusted first-message context, all three entry prompts and configs, service presets, context windows and an Anthropic attachment request.`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
