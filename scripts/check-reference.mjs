import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	AnthropicProvider,
	DEFAULT_CONFIG,
	ModelError,
	normalizeChatImages,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	parseAgentConfig,
	rejectsTranscriptEdit,
	toolSpecs,
	USER_AGENT,
} from "@freehandts/core";
import { buildContextBlock, createSession, modelChanges, newSessionConfig, readSessionConfig, SERVICES, CONTEXT_WINDOWS, TRASHED_AT } from "@freehandts/host";

const revision = "a60d2bf0c0f1d26d81b2767942be0ee86b394fa9";
const referencePaths = [
	"src/freehand/runtime",
	"src/freehand/prompt.md",
	"src/freehand/session.py",
	"src/freehand/__init__.py",
	"src/freehand/mcp.py",
	"src/freehand/modelmetadata.py",
	"src/freehand/model-metadata.json",
];
const checkout = process.argv[2];
const treeFlag = process.argv.indexOf("--tree");
const treePath = treeFlag >= 0 ? process.argv[treeFlag + 1] : null;
if (!checkout) throw new Error("Pass the path to a Microsoft/FreeHand Git checkout, or a source directory with --tree <github-tree.json>.");
const bundle = fileURLToPath(new URL("../dist/freehandts-runtime.mjs", import.meta.url));
const runFile = promisify(execFile);
const root = realpathSync(mkdtempSync(join(tmpdir(), "freehandts-compare-")));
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
	{ output: [bash("first", "cp edited.json \"${FREEHANDTS_SESSION:-$FREEHAND_SESSION}/transcript.json\" && printf ready > marker"),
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
	const userAgents = [];
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.url, "/v1/responses");
			userAgents.push(req.headers["user-agent"] ?? "");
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
			...(upstreamPrompt ? { FREEHAND_SESSION: session, FREEHAND_HOME: join(childHome, ".freehand") }
				: { FREEHANDTS_SESSION: session, FREEHANDTS_HOME: join(childHome, ".freehandts") }),
		} });
		const read = (path) => readFileSync(join(session, path), "utf8");
		const meta = JSON.parse(read(".state/meta.json"));
		const outputs = readdirSync(join(session, "log/outputs")).sort().map(f => read(`log/outputs/${f}`));
		return redactDurations({
			requests, userAgents, transcript: JSON.parse(read("transcript.json")), result: read("log/result.md"), outputs,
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
		"print(json.dumps({'entries': [entry(False,False),entry(True,False),entry(True,True)],'services':session.SERVICES,'windows':session.CONTEXT_WINDOWS,'trashed_at':session.TRASHED_AT}))",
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
	assert.equal(TRASHED_AT, upstream.trashed_at, "TRASHED_AT differs");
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
			items, prompt, tools: toolSpecs(), token: "fixture", sessionId: "1234567890abcdef1234567890abcdef",
			requestEnds: [], signal: new AbortController().signal,
			recordSending() {}, updateRequestEnds() {} });
		assert.deepEqual(wire, reference, "Anthropic request with native and path images differs");
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

async function compareServiceTier() {
	const project = join(root, "project");
	const sessionId = "1234567890abcdef1234567890abcdef";
	const scenarios = [
		{ name: "unset", settings: { provider: "openai-responses", model: "custom-a" }, overrides: {}, switches: [] },
		{ name: "explicit-default", settings: { provider: "openai-responses", model: "custom-a", service_tier: "default" }, overrides: {}, switches: [] },
		{ name: "explicit-priority", settings: { provider: "openai-responses", model: "custom-a", service_tier: "priority" }, overrides: {}, switches: [] },
		{ name: "per-model-default-none", settings: { provider: "openai-responses", model: "custom-a", service_tier: null,
			model_options: { "custom-a": { service_tier: "default" }, "custom-b": { service_tier: "flex" }, "custom-c": { service_tier: null } } },
			overrides: {}, switches: ["custom-b", "other", "custom-c", "custom-a"] },
		{ name: "per-model-default-priority", settings: { provider: "openai-responses", model: "custom-a", service_tier: "priority",
			model_options: { "custom-a": { service_tier: "default" }, "custom-b": { service_tier: "flex" }, "custom-c": { service_tier: null } } },
			overrides: {}, switches: ["custom-b", "other", "custom-c", "custom-a"] },
		{ name: "override-anthropic", settings: { provider: "openai-responses", model: "custom-a", service_tier: "priority" }, overrides: { provider: "anthropic" }, switches: [] },
		{ name: "override-chat", settings: { provider: "openai-responses", model: "custom-a", service_tier: "priority" }, overrides: { provider: "openai-chat" }, switches: [] },
	];
	const tiers = [null, "default", "priority", "future-tier", "", "custom tier", true, 123];
	const upstream = JSON.parse(execFileSync("python3", ["-c", [
		"import json, sys, tempfile", "from pathlib import Path", "from types import SimpleNamespace",
		"from freehand import session", "from freehand.runtime import providers",
		"from freehand.runtime.agent import DEFAULT_CONFIG, tool_specs",
		"payload = json.load(sys.stdin)",
		"configs = {}",
		"for sc in payload['scenarios']:",
		"    with tempfile.TemporaryDirectory() as home:",
		"        Path(home, 'config.json').write_text(json.dumps(sc['settings']), encoding='utf-8')",
		"        import os; os.environ['FREEHAND_HOME'] = home",
		"        cfg = session.new_config(Path(payload['project']), interactive=True, overrides=sc['overrides'])",
		"        switched = []",
		"        cur = dict(cfg)",
		"        for m in sc['switches']:",
		"            ch = session.model_changes(cur, m)",
		"            cur.update(ch); cur['model'] = m",
		"            switched.append(ch)",
		"        configs[sc['name']] = {'config': cfg, 'switches': switched}",
		"responses = {}",
		"for plan in (False, True):",
		"    for idx, tier in enumerate(payload['tiers']):",
		"        cfg = {**DEFAULT_CONFIG, 'model': 'custom-model', 'reasoning_effort': 'high', 'stream': False,",
		"               'max_output_tokens': 123, 'request_extra': {'service_tier': 'ignored'}, 'service_tier': tier}",
		"        agent = SimpleNamespace(cfg=cfg, items=[], prompt='Check tier.', tools=tool_specs(), meta={'session_id': payload['sessionId']})",
		"        responses[f'{plan}:{idx}'] = providers.Responses().body(agent, plan)",
		"chat_cfg = {**DEFAULT_CONFIG, 'provider': 'openai-chat', 'api_base': 'https://example.invalid/v1', 'model': 'custom-model', 'stream': False, 'service_tier': 'priority'}",
		"chat_agent = SimpleNamespace(cfg=chat_cfg, items=[], prompt='Check tier.', tools=tool_specs(), meta={'session_id': payload['sessionId']})",
		"chat = providers.Chat().body(chat_agent)",
		"anth_cfg = {**DEFAULT_CONFIG, 'provider': 'anthropic', 'model': 'claude-opus-5-5', 'stream': True, 'service_tier': 'priority'}",
		"anth_agent = SimpleNamespace(cfg=anth_cfg, items=[], prompt='Check tier.', tools=tool_specs(), meta={'session_id': payload['sessionId']})",
		"anth = dict(providers.Anthropic().params(anth_agent), stream=True)",
		"print(json.dumps({'default_service_tier': DEFAULT_CONFIG['service_tier'], 'configs': configs, 'responses': responses, 'chat': chat, 'anthropic': anth}))",
	].join("\n")], { encoding: "utf8", input: JSON.stringify({ project, sessionId, scenarios, tiers }), env: {
		PATH: process.env.PATH, HOME: root, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(root, "src"),
	} }));

	assert.equal(DEFAULT_CONFIG.service_tier, upstream.default_service_tier, "DEFAULT_CONFIG.service_tier differs");
	for (const sc of scenarios) {
		const homeDir = join(root, `tier-home-${sc.name}`);
		mkdirSync(homeDir, { recursive: true });
		writeFileSync(join(homeDir, "config.json"), JSON.stringify(sc.settings));
		const cfg = newSessionConfig(project, { interactive: true, overrides: sc.overrides, homeDir });
		const expectedCfg = upstream.configs[sc.name].config;
		if (sc.overrides.provider && sc.overrides.provider !== sc.settings.provider) {
			// P1-1 omits connection_id when overrides switch away from the active connection.
			assert.equal("connection_id" in cfg, false, `service_tier config ${sc.name} should omit connection_id`);
			assert.equal(expectedCfg.connection_id, "current");
			assert.deepEqual({ ...cfg, connection_id: expectedCfg.connection_id }, expectedCfg, `service_tier config ${sc.name} differs`);
		} else {
			assert.deepEqual(cfg, expectedCfg, `service_tier config ${sc.name} differs`);
		}
		let cur = { ...cfg };
		for (const [idx, model] of sc.switches.entries()) {
			const changed = modelChanges(cur, model, homeDir);
			assert.deepEqual(changed, upstream.configs[sc.name].switches[idx], `service_tier switch ${sc.name}:${model} differs`);
			cur = { ...cur, ...changed, model };
		}
	}

	let captured;
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		captured = JSON.parse(Buffer.concat(chunks));
		res.writeHead(200, { "Content-Type": "application/json" });
		if (req.url === "/v1/responses") {
			res.end(JSON.stringify({ id: "r0", model: "custom-model", status: "completed", output: [message("ok")] }));
		} else if (req.url === "/v1/chat/completions") {
			res.end(JSON.stringify({ model: "custom-model", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }));
		} else {
			res.end(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
		}
	});
	await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.address().port}/v1`;
	const sendCtx = (cfg, credentialKind = "api_key") => ({
		cfg: { ...cfg, api_base: base }, prompt: "Check tier.", items: [], tools: toolSpecs(),
		sessionId, token: "fixture", credentialKind, signal: new AbortController().signal,
		steerable: false, wsDisabled: false, requestEnds: [], noStreamOptions: false,
		setNoStreamOptions() {}, updateRequestEnds() {}, registerSteer() {}, fallbackHttp() {},
		recordSending() {}, recordAttemptFailure() {}, accountIntermediate() {}, onStream() {},
	});
	try {
		for (const plan of [false, true]) {
			for (const [idx, tier] of tiers.entries()) {
				const parsedCfg = parseAgentConfig({
					model: "custom-model", reasoning_effort: "high", stream: false,
					max_output_tokens: 123, request_extra: { service_tier: "ignored" }, service_tier: tier,
				});
				await new OpenAIResponsesProvider().send(sendCtx(parsedCfg, plan ? "chatgpt" : "api_key"));
				// PR-3 aligns the wire cache key with the UUID session header.
				assert.equal(captured.prompt_cache_key, "12345678-90ab-cdef-1234-567890abcdef");
				const expected = upstream.responses[`${plan ? "True" : "False"}:${idx}`];
				assert.equal(expected.prompt_cache_key, sessionId);
				assert.deepEqual({ ...captured, prompt_cache_key: sessionId }, expected,
					`Responses service_tier body differs for plan=${plan} tier=${JSON.stringify(tier)}`);
			}
		}
		await new OpenAIChatProvider().send(sendCtx({
			...DEFAULT_CONFIG, provider: "openai-chat", model: "custom-model", stream: false, service_tier: "priority",
		}));
		assert.deepEqual(captured, upstream.chat, "Chat body changed when service_tier was set");
		await new AnthropicProvider().send(sendCtx({
			...DEFAULT_CONFIG, provider: "anthropic", model: "claude-opus-5-5", stream: true, service_tier: "priority",
		}));
		assert.deepEqual(captured, upstream.anthropic, "Anthropic body changed when service_tier was set");
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

function stageVerifiedArchive(sourceDir, githubTreePath, destination) {
	const tree = JSON.parse(readFileSync(githubTreePath, "utf8"));
	// Pin the selected paths, modes and blob IDs from Git tree 6b52a935.
	// GitHub accepts both commit and tree identifiers for the recursive listing.
	const blobs = tree.tree.filter(entry => entry.type === "blob" && referencePaths.some(
		prefix => entry.path === prefix || entry.path.startsWith(prefix + "/"),
	));
	const manifest = blobs.map(entry => [entry.path, entry.mode, entry.sha].join(" ")).sort().join("\n");
	assert.equal(createHash("sha256").update(manifest).digest("hex"),
		"b1b0df791b9bbb4f262863e14d437cdb861215c9cb53ece411f53daef89ce4e6",
		"The source manifest must match the selected files at the pinned FreeHand revision");
	for (const { path: relPath, sha: expectedSha } of blobs) {
		const data = readFileSync(join(sourceDir, relPath));
		const actualSha = createHash("sha1").update(`blob ${data.byteLength}\0`).update(data).digest("hex");
		assert.equal(actualSha, expectedSha, `Blob SHA mismatch for ${relPath}`);
		const target = join(destination, relPath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, data);
	}
}

function compareChatImagesAndRollback() {
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u0AAAAASUVORK5CYII=";
	const url = `data:image/png;base64,${data}`;
	const native = { type: "image_url", image_url: { url } };
	const items = [{
		role: "user",
		content: [
			{ type: "text", text: "Check all image wrappers." },
			native,
			{ type: "image_url", image_url: native },
			{ type: "image_url", image_url: { image_url: { ...native, image_url: { url, detail: "high" } } }, cache_control: { type: "ephemeral" } },
			{ type: "image_url", image_url: url, detail: "low" },
			{ type: "input_image", image_url: url, detail: "auto" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data } },
			{ type: "image", source: { type: "url", url } },
			{ type: "image_url", image_url: "", cache_control: { type: "ephemeral" } },
			{ type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "AAAA" } },
		],
	}];
	const errorCases = [
		[400, '{"error":{"message":"invalid item"}}'],
		[422, '{"error":{"message":"Failed to deserialize the JSON body into the target type: messages[1].content: missing field `url`"}}'],
		[422, '{"error":{"message":"input[0].content: unknown variant `bad`"}}'],
		[422, '{"error":{"message":"tools[0]: missing field `name`"}}'],
		[422, '{"error":{"message":"reasoning_effort: invalid value"}}'],
		[422, '{"error":{"message":"messages[1].content: exceeds the service size limit"}}'],
		[422, '{"error":{"message":"missing field `url`"}}'],
		[200, '{"error":{"code":"validation_error","message":"No tool call found for function call output with call_id orphan."}}'],
		[200, '{"error":{"code":"validation_error","message":"Unsupported service tier"}}'],
	];
	const reference = JSON.parse(execFileSync("python3", ["-c", [
		"import copy, json, sys",
		"from freehand.runtime import agent as runtime, providers",
		"payload = json.load(sys.stdin)",
		"normalized = providers.Chat.normalize_images(payload['items'])",
		"stripped_items = copy.deepcopy(payload['items'])",
		"stripped_count = providers.Chat().strip_images(stripped_items)",
		"rejects = [runtime.ModelError(status, body).rejects_transcript_edit() for status, body in payload['errors']]",
		"print(json.dumps({'user_agent': runtime.Agent.user_agent, 'normalized': normalized, 'stripped_count': stripped_count, 'stripped_items': stripped_items, 'rejects': rejects}))",
	].join("\n")], { encoding: "utf8", input: JSON.stringify({ items, errors: errorCases }), env: {
		PATH: process.env.PATH, HOME: root, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: join(root, "src"),
	} }));
	assert.equal(USER_AGENT, reference.user_agent, "Agent User-Agent differs");
	assert.deepEqual(normalizeChatImages(items), reference.normalized, "Chat.normalize_images differs");
	const strippedItems = structuredClone(items);
	const strippedCount = new OpenAIChatProvider().stripImages(strippedItems);
	assert.equal(strippedCount, reference.stripped_count, "Chat.strip_images count differs");
	assert.deepEqual(strippedItems, reference.stripped_items, "Chat.strip_images items differ");
	const actualRejects = errorCases.map(([status, body]) => rejectsTranscriptEdit(new ModelError(status, body)));
	assert.deepEqual(actualRejects, reference.rejects, "ModelError.rejects_transcript_edit differs");
}

try {
	if (treePath) {
		stageVerifiedArchive(checkout, treePath, root);
	} else {
		const archive = execFileSync("git", ["-C", checkout, "archive", revision, ...referencePaths],
			{ maxBuffer: 16 * 1024 * 1024 });
		execFileSync("tar", ["-xf", "-", "-C", root], { input: archive });
	}
	const ref = join(root, "src/freehand");
	compareFirstMessage();
	compareSurfaces();
	await compareAnthropicAttachment();
	await compareServiceTier();
	compareChatImagesAndRollback();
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
	const expectedTranscriptPath = join(session, "transcript.json");
	for (const [i, req] of expected.requests.entries()) {
		const normalizedExpected = typeof req.instructions === "string"
			? { ...req, instructions: req.instructions.replaceAll(expectedTranscriptPath, "$FREEHANDTS_SESSION/transcript.json") }
			: req;
		assert.deepEqual(actual.requests[i], normalizedExpected, `model request ${i + 1} differs`);
	}
	assert.equal(actual.requests.length, expected.requests.length);
	assert.deepEqual(actual.userAgents, expected.userAgents, "userAgents");
	for (const key of ["meta", "result", "transcript", "outputs"]) assert.deepEqual(actual[key], expected[key], key);
	console.log(`Matched FreeHand ${revision.slice(0, 12)}: ${turns.length} model requests, User-Agent, native transcript, tool outputs, usage, final result, trusted/untrusted first-message context, all three entry prompts and configs, service presets, context windows, TRASHED_AT, service_tier config/model-switching/provider parity, Chat image normalization/rollback parity, and an Anthropic attachment request.`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
