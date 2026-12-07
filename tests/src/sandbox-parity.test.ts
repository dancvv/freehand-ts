import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isJsonObject } from "@freehandts/core";
import {
	buildContextBlock,
	callMcpProxyEndpoint,
	configuredSandboxMode,
	createBashExecutor,
	dockerBashExecArgs,
	DockerBashExecutor,
	environmentSummary,
	mcpEndpointAddress,
	mcpSocketDirForHome,
	nativeSandbox,
	nativeSandboxAccessPaths,
	parseDockerImageMetadata,
	removeDockerSession,
	resolveDockerShellEnvironment,
	SeatbeltBashExecutor,
	writeSettings,
} from "@freehandts/host";
import { FreehandSession } from "@freehandts/sdk";

const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));
const CLI_BIN = join(ROOT_DIR, "packages/cli/dist/bin.js");
const dockerImage = process.env["FREEHANDTS_TEST_DOCKER_IMAGE"];
const dockerSkip = dockerImage ? false : "set FREEHANDTS_TEST_DOCKER_IMAGE to a local Linux image with bash and setsid";

function makeFixture(t: TestContext): { readonly root: string; readonly homeDir: string; readonly cwd: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fh-sbx-par-")));
	const homeDir = join(root, "home");
	const cwd = join(root, "work");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, homeDir, cwd };
}

function writeMockMcpServer(scriptPath: string): void {
	writeFileSync(
		scriptPath,
		[
			'import { createInterface } from "node:readline";',
			"const rl = createInterface({ input: process.stdin });",
			'rl.on("line", (line) => {',
			"  const msg = JSON.parse(line);",
			"  if (!('id' in msg)) return;",
			"  if (msg.method === 'initialize') {",
			"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }) + '\\n');",
			"  } else if (msg.method === 'tools/list') {",
			"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'greet', description: 'Greets caller' }] } }) + '\\n');",
			"  } else if (msg.method === 'tools/call') {",
			"    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `hello ${msg.params.arguments.who}` }] } }) + '\\n');",
			"  }",
			"});",
		].join("\n"),
		"utf8",
	);
}

async function mockResponsesApi(t: TestContext): Promise<{ readonly url: string; readonly bodies: Record<string, unknown>[] }> {
	const bodies: Record<string, unknown>[] = [];
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (isJsonObject(parsed)) bodies.push(parsed);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				id: `resp_${bodies.length}`,
				model: "fixture",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
				usage: { input_tokens: 100, output_tokens: 5 },
			}),
		);
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	return { url: `http://127.0.0.1:${addr.port}/v1`, bodies };
}

function firstUserMessageText(body: Record<string, unknown>): string {
	const input = body["input"];
	assert.ok(Array.isArray(input));
	for (const item of input) {
		if (!isJsonObject(item) || item["role"] !== "user") continue;
		const content = item["content"];
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.filter((part): part is Record<string, unknown> => isJsonObject(part) && typeof part["text"] === "string")
				.map((part) => String(part["text"]))
				.join("");
		}
	}
	return "";
}

test("configuredSandboxMode defaults to host for upstream FreeHand homes (session.py:117,125,309,627; auth.py:107,138)", (t) => {
	const { root } = makeFixture(t);

	// Upstream FreeHand creates config.json, auth.json, host_id, models.json, sessions/*, trash/*.
	const upstreamHome = join(root, "upstream");
	mkdirSync(join(upstreamHome, "sessions", "20261201-120000-abcdef"), { recursive: true });
	mkdirSync(join(upstreamHome, "trash", "20261130-090000-123456"), { recursive: true });
	writeFileSync(join(upstreamHome, "config.json"), JSON.stringify({ model: "gpt-6.1-sol", theme: "light" }));
	writeFileSync(join(upstreamHome, "auth.json"), JSON.stringify({ active: null, accounts: {} }));
	writeFileSync(join(upstreamHome, "host_id"), "urn:uuid:00000000-0000-0000-0000-000000000000\n");
	writeFileSync(join(upstreamHome, "models.json"), JSON.stringify({ fetched: 1, models: {} }));

	assert.equal(configuredSandboxMode(upstreamHome, { initialize: false }), "host");
	assert.equal(existsSync(join(upstreamHome, "sandbox-policies", "new-install-host")), false);
	assert.equal(configuredSandboxMode(upstreamHome), "host");
	assert.equal(existsSync(join(upstreamHome, "sandbox-policies", "new-install-host")), true);

	// FreeHandTS-only markers without new-install-host retain the legacy native default.
	const tsPoliciesHome = join(root, "ts-policies");
	mkdirSync(join(tsPoliciesHome, "sandbox-policies"), { recursive: true });
	writeFileSync(join(tsPoliciesHome, "sandbox-policies", "deadbeef.json"), JSON.stringify({ mode: "native" }));
	assert.equal(configuredSandboxMode(tsPoliciesHome), "native");

	const tsUiHome = join(root, "ts-ui");
	mkdirSync(join(tsUiHome, "ui", "drafts", "deadbeef"), { recursive: true });
	assert.equal(configuredSandboxMode(tsUiHome), "native");

	// Explicit sandbox setting always wins over both markers.
	writeSettings({ sandbox: "host" }, tsPoliciesHome);
	assert.equal(configuredSandboxMode(tsPoliciesHome), "host");
	writeSettings({ sandbox: "native" }, upstreamHome);
	assert.equal(configuredSandboxMode(upstreamHome), "native");
	writeSettings({ sandbox: "docker" }, upstreamHome);
	assert.equal(configuredSandboxMode(upstreamHome), "docker");
});

test("DockerBashExecutor runs a login shell (bash -lc) matching upstream runtime/agent.py:303,1513", { skip: dockerSkip }, async (t) => {
	const { homeDir, cwd } = makeFixture(t);
	const sessionDir = join(homeDir, "sessions", "login-shell");
	const outputFilePath = join(sessionDir, "out.log");
	const executor = new DockerBashExecutor({ mode: "docker", dockerImage, allowNetwork: false });
	try {
		const res = await executor.execute({
			command: "shopt -q login_shell && echo LOGIN_SHELL_OK",
			cwd,
			timeoutSec: 10,
			env: { FREEHANDTS_SESSION: sessionDir },
			outputFilePath,
			signal: new AbortController().signal,
		});
		assert.equal(res.exitCode, 0, readFileSync(outputFilePath, "utf8"));
		assert.match(readFileSync(outputFilePath, "utf8"), /LOGIN_SHELL_OK/);
	} finally {
		await removeDockerSession(sessionDir);
	}
});

test("DockerBashExecutor preserves container PATH/HOME and filters host-only vars (runtime/shellenv.py:11-39)", { skip: dockerSkip }, async (t) => {
	const { homeDir, cwd } = makeFixture(t);
	const sessionDir = join(homeDir, "sessions", "env-isolation");
	const outputFilePath = join(sessionDir, "out.log");
	const executor = new DockerBashExecutor({ mode: "docker", dockerImage, allowNetwork: false });
	try {
		const command = `node -e 'require("node:fs").writeFileSync("captured.json", JSON.stringify({
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			SHELL: process.env.SHELL,
			TMPDIR: process.env.TMPDIR,
			FREEHANDTS_HOME: process.env.FREEHANDTS_HOME,
			FREEHANDTS_SESSION: process.env.FREEHANDTS_SESSION,
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			GITHUB_TOKEN: process.env.GITHUB_TOKEN,
			FREEHANDTS_TEST_VALUE: process.env.FREEHANDTS_TEST_VALUE
		}))'`;
		const res = await executor.execute({
			command,
			cwd,
			timeoutSec: 10,
			env: {
				PATH: "/host-only/bin:/usr/bin",
				HOME: "/Users/host-only",
				SHELL: "/bin/zsh",
				TMPDIR: "/var/folders/host-only",
				FREEHANDTS_HOME: "/Users/host-only/.freehandts",
				FREEHANDTS_SESSION: sessionDir,
				OPENAI_API_KEY: "sk-passthrough-fixture",
				GITHUB_TOKEN: "ghp-passthrough-fixture",
				FREEHANDTS_TEST_VALUE: "safe-passthrough",
			},
			outputFilePath,
			signal: new AbortController().signal,
		});
		assert.equal(res.exitCode, 0, readFileSync(outputFilePath, "utf8"));
		const captured = JSON.parse(readFileSync(join(cwd, "captured.json"), "utf8")) as Record<string, string | undefined>;
		assert.notEqual(captured["PATH"], "/host-only/bin:/usr/bin");
		assert.ok(captured["PATH"] && captured["PATH"].includes("/usr/local/bin"));
		assert.notEqual(captured["HOME"], "/Users/host-only");
		assert.notEqual(captured["SHELL"], "/bin/zsh");
		assert.equal(captured["TMPDIR"], undefined);
		assert.equal(captured["FREEHANDTS_HOME"], undefined);
		assert.equal(captured["OPENAI_API_KEY"], "sk-passthrough-fixture");
		assert.equal(captured["GITHUB_TOKEN"], "ghp-passthrough-fixture");
		assert.equal(captured["FREEHANDTS_TEST_VALUE"], "safe-passthrough");
		assert.equal(captured["FREEHANDTS_SESSION"], process.platform === "win32" ? "/freehandts-session" : sessionDir);
	} finally {
		await removeDockerSession(sessionDir);
	}
});

test("Docker sessions send container OS/shell in first-message context and omit unreachable host MCP note (session.py:833-842)", async (t) => {
	const { homeDir, cwd } = makeFixture(t);
	const api = await mockResponsesApi(t);
	writeSettings(
		{
			mcp_servers: { demo: { command: process.execPath, args: ["-e", ""] } },
		},
		homeDir,
	);

	const image = dockerImage ?? "ubuntu:24.04";
	const dockerSession = FreehandSession.open({
		cwd,
		homeDir,
		sandbox: { mode: "docker", dockerImage: image, allowNetwork: false },
		mcpCliCommand: `"${process.execPath}" "${CLI_BIN}" mcp`,
		overrides: { api_base: api.url, auth: "none", stream: false },
	});
	const dockerResult = await dockerSession.submit("Check environment.");
	assert.equal(dockerResult.status, "replied");
	const dockerBody = api.bodies[0];
	assert.ok(dockerBody);
	const dockerText = firstUserMessageText(dockerBody);
	const envMatch = dockerText.match(/<environment>\n([\s\S]*?)\n<\/environment>/);
	assert.ok(envMatch && envMatch[1], `missing <environment> block: ${dockerText}`);
	const envBlock = envMatch[1];
	assert.match(envBlock, new RegExp(`^cwd: `, "m"));
	assert.match(envBlock, new RegExp(`^os: Linux ${image.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\([^)]+\\)$`, "m"));
	assert.doesNotMatch(envBlock, /macOS|Darwin/);
	assert.match(envBlock, /^shell: bash \(commands run in bash -lc\)$/m);
	assert.match(envBlock, /^date: \d{4}-\d{2}-\d{2}$/m);
	assert.equal(dockerText.includes("<mcp_servers>"), false);

	// Native sessions run on the host, keep host environment lines, and retain the MCP note.
	if (nativeSandbox()) {
		const nativeSession = FreehandSession.open({
			cwd,
			homeDir,
			sandbox: "native",
			mcpCliCommand: `"${process.execPath}" "${CLI_BIN}" mcp`,
			overrides: { api_base: api.url, auth: "none", stream: false },
		});
		const nativeResult = await nativeSession.submit("Check native environment.");
		assert.equal(nativeResult.status, "replied");
		const nativeBody = api.bodies[1];
		assert.ok(nativeBody);
		const nativeText = firstUserMessageText(nativeBody);
		assert.equal(nativeText.includes("<mcp_servers>"), true);
		if (process.platform === "darwin") {
			assert.match(nativeText, /^os: macOS /m);
		}
	}
});

test("Native sandbox allows advertised MCP command while protecting auth.json and preventing config.json writes (mcp.py:259,340-346)", async (t) => {
	if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) {
		t.skip("macOS sandbox-exec not available");
		return;
	}
	const { root, homeDir, cwd } = makeFixture(t);
	const sessionDir = join(homeDir, "sessions", "mcp-native");
	mkdirSync(sessionDir, { recursive: true });
	const serverScript = join(root, "mock-mcp.mjs");
	writeMockMcpServer(serverScript);

	const secret = "sk-native-sandbox-secret-token";
	const authPath = join(homeDir, "auth.json");
	const configPath = join(homeDir, "config.json");
	writeFileSync(authPath, JSON.stringify({ api_keys: { OPENAI_API_KEY: secret } }), { mode: 0o600 });

	// Without configured MCP servers, config.json remains read-denied and FREEHANDTS_HOME/mcp is not writable.
	writeSettings({ model: "gpt-6.1-sol" }, homeDir);
	const noMcpExec = createBashExecutor({ mode: "native", homeDir });
	assert.ok(noMcpExec instanceof SeatbeltBashExecutor);
	const blockedOut = join(sessionDir, "no-mcp.log");
	const blockedRes = await noMcpExec.execute({
		command: `cat "${configPath}"`,
		cwd,
		timeoutSec: 10,
		env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", FREEHANDTS_HOME: homeDir, FREEHANDTS_SESSION: sessionDir },
		outputFilePath: blockedOut,
		signal: new AbortController().signal,
	});
	assert.notEqual(blockedRes.exitCode, 0);

	// With configured MCP servers (stdio + persistent), the advertised CLI command works inside Seatbelt.
	const persistentSpec = { command: process.execPath, args: [serverScript], persistent: true };
	writeSettings(
		{
			mcp_servers: {
				greeter: { command: process.execPath, args: [serverScript] },
				sticky: persistentSpec,
			},
		},
		homeDir,
	);
	const mcpCli = `"${process.execPath}" "${CLI_BIN}" mcp`;
	const executor = createBashExecutor({ mode: "native", homeDir });
	const baseEnv = {
		PATH: process.env["PATH"] ?? "/usr/bin:/bin",
		FREEHANDTS_HOME: homeDir,
		FREEHANDTS_SESSION: sessionDir,
	};

	const persistentEndpoint = mcpEndpointAddress("sticky", persistentSpec, homeDir);
	try {
		const toolsOut = join(sessionDir, "tools.log");
		const toolsRes = await executor.execute({
			command: `${mcpCli} tools greeter`,
			cwd,
			timeoutSec: 15,
			env: baseEnv,
			outputFilePath: toolsOut,
			signal: new AbortController().signal,
		});
		assert.equal(toolsRes.exitCode, 0, readFileSync(toolsOut, "utf8"));
		assert.match(readFileSync(toolsOut, "utf8"), /greet\s+Greets caller/);

		const callOut = join(sessionDir, "call.log");
		const callRes = await executor.execute({
			command: `${mcpCli} call greeter greet '{"who":"seatbelt"}'`,
			cwd,
			timeoutSec: 15,
			env: baseEnv,
			outputFilePath: callOut,
			signal: new AbortController().signal,
		});
		assert.equal(callRes.exitCode, 0, readFileSync(callOut, "utf8"));
		assert.match(readFileSync(callOut, "utf8"), /hello seatbelt/);

		const persistentOut = join(sessionDir, "persistent.log");
		const persistentRes = await executor.execute({
			command: `${mcpCli} call sticky greet '{"who":"daemon"}'`,
			cwd,
			timeoutSec: 15,
			env: baseEnv,
			outputFilePath: persistentOut,
			signal: new AbortController().signal,
		});
		assert.equal(persistentRes.exitCode, 0, readFileSync(persistentOut, "utf8"));
		assert.match(readFileSync(persistentOut, "utf8"), /hello daemon/);
		assert.equal(existsSync(persistentEndpoint), true);

		// auth.json stays read-denied and config.json stays write-denied.
		const configBefore = readFileSync(configPath, "utf8");
		const secretOut = join(sessionDir, "secret.log");
		const secretRes = await executor.execute({
			command: `cat "${authPath}"`,
			cwd,
			timeoutSec: 10,
			env: baseEnv,
			outputFilePath: secretOut,
			signal: new AbortController().signal,
		});
		assert.notEqual(secretRes.exitCode, 0);
		assert.equal(readFileSync(secretOut, "utf8").includes(secret), false);

		const tamperOut = join(sessionDir, "tamper.log");
		const tamperRes = await executor.execute({
			command: `echo '{"sandbox":"host"}' > "${configPath}"`,
			cwd,
			timeoutSec: 10,
			env: baseEnv,
			outputFilePath: tamperOut,
			signal: new AbortController().signal,
		});
		assert.notEqual(tamperRes.exitCode, 0);
		assert.equal(readFileSync(configPath, "utf8"), configBefore);
	} finally {
		try {
			await callMcpProxyEndpoint(persistentEndpoint, { op: "stop" }, 3_000);
		} catch {
			// Daemon may not have started if the test failed earlier.
		}
	}
});

test("dockerBashExecArgs uses /bin/bash -lc matching upstream runtime/agent.py:303,1513", () => {
	const args = dockerBashExecArgs("ctr", "/tmp/job", { PATH: "/usr/bin" }, "echo hi");
	assert.deepEqual(args.slice(-3), ["/bin/bash", "-lc", "echo hi"]);
});

test("resolveDockerShellEnvironment keeps container PATH/HOME and applies shell_environment_policy (runtime/shellenv.py:11-39)", () => {
	const containerEnv = {
		PATH: "/usr/local/bin:/usr/bin:/bin",
		HOME: "/root",
		HOSTNAME: "container-1",
		NODE_VERSION: "25.9.0",
	};
	const direct = resolveDockerShellEnvironment(
		containerEnv,
		{
			env: {
				PATH: "/opt/homebrew/bin:/usr/bin",
				HOME: "/Users/alice",
				SHELL: "/bin/zsh",
				TMPDIR: "/var/folders/xx",
				FREEHANDTS_HOME: "/Users/alice/.freehandts",
				NODE_VERSION: "host-node",
				OPENAI_API_KEY: "sk-secret",
				AWS_SECRET_ACCESS_KEY: "aws-secret",
				GITHUB_TOKEN: "ghp-secret",
				CUSTOM_FLAG: "keep-me",
			},
		},
		"/work/.session",
	);
	assert.equal(direct["PATH"], containerEnv.PATH);
	assert.equal(direct["HOME"], containerEnv.HOME);
	assert.equal(direct["HOSTNAME"], containerEnv.HOSTNAME);
	assert.equal(direct["NODE_VERSION"], containerEnv.NODE_VERSION);
	assert.equal(direct["SHELL"], undefined);
	assert.equal(direct["TMPDIR"], undefined);
	assert.equal(direct["FREEHANDTS_HOME"], undefined);
	assert.equal(direct["OPENAI_API_KEY"], "sk-secret");
	assert.equal(direct["AWS_SECRET_ACCESS_KEY"], "aws-secret");
	assert.equal(direct["GITHUB_TOKEN"], "ghp-secret");
	assert.equal(direct["CUSTOM_FLAG"], "keep-me");
	assert.equal(direct["FREEHANDTS_SESSION"], "/work/.session");

	const withPolicy = resolveDockerShellEnvironment(
		containerEnv,
		{
			env: { CUSTOM_FLAG: "host-ignored", OPENAI_API_KEY: "sk-secret" },
			shellEnvironmentPolicy: { inherit: "core", set: { EXTRA: "1" } },
		},
		null,
	);
	assert.deepEqual(withPolicy, { PATH: containerEnv.PATH, HOME: containerEnv.HOME, EXTRA: "1" });
});

test("parseDockerImageMetadata and buildContextBlock describe Docker containers truthfully without MCP note (session.py:833-842)", (t) => {
	const { homeDir, cwd } = makeFixture(t);
	writeSettings({ mcp_servers: { files: { command: "echo" } } }, homeDir);

	const inspected = parseDockerImageMetadata(
		'linux\tamd64\t["PATH=/usr/local/bin:/usr/bin","SHELL=/bin/bash"]',
		"ubuntu:24.04",
		"arm64",
	);
	assert.deepEqual(inspected, { os: "Linux ubuntu:24.04", arch: "x86_64", shell: "bash" });

	const fallback = parseDockerImageMetadata("", "ubuntu:24.04", "arm64");
	assert.deepEqual(fallback, { os: "Linux ubuntu:24.04", arch: "aarch64", shell: "bash" });

	const dockerEnv = environmentSummary(cwd, { sandbox: { mode: "docker", dockerImage: "nonexistent-local-image:test" } });
	assert.match(dockerEnv, /^os: Linux nonexistent-local-image:test \([^)]+\)$/m);
	assert.doesNotMatch(dockerEnv, /macOS|Darwin/);
	assert.match(dockerEnv, /^shell: bash \(commands run in bash -lc\)$/m);

	const dockerCtx = buildContextBlock(cwd, {
		project: false,
		homeDir,
		sandbox: { mode: "docker", dockerImage: "nonexistent-local-image:test" },
	});
	assert.equal(dockerCtx.includes("<mcp_servers>"), false);

	const nativeCtx = buildContextBlock(cwd, { project: false, homeDir, sandbox: "native" });
	assert.equal(nativeCtx.includes("<mcp_servers>"), true);
	assert.equal(environmentSummary(cwd, { sandbox: "native" }), environmentSummary(cwd));
});

test("nativeSandboxAccessPaths unlocks only config.json read and FREEHANDTS_HOME/mcp write when MCP servers exist", (t) => {
	const { homeDir } = makeFixture(t);
	writeSettings({ model: "gpt-6.1-sol" }, homeDir);

	const withoutMcp = nativeSandboxAccessPaths(homeDir);
	assert.equal(withoutMcp.mcpWritableDir, null);
	assert.equal(withoutMcp.deniedReadPaths.includes(join(homeDir, "config.json")), true);
	assert.equal(withoutMcp.deniedReadPaths.includes(join(homeDir, "auth.json")), true);
	assert.equal(existsSync(join(homeDir, "mcp")), false);

	writeSettings({ mcp_servers: { demo: { command: "echo" } } }, homeDir);
	const withMcp = nativeSandboxAccessPaths(homeDir);
	const expectedMcpDir = mcpSocketDirForHome(homeDir, { create: false });
	assert.equal(withMcp.mcpWritableDir, expectedMcpDir);
	assert.equal(existsSync(expectedMcpDir), true);
	assert.equal(withMcp.deniedReadPaths.includes(join(homeDir, "config.json")), false);
	assert.equal(withMcp.deniedReadPaths.includes(join(homeDir, "auth.json")), true);
	assert.equal(withMcp.deniedReadPaths.includes(join(homeDir, "auth.lock")), true);
	assert.equal(withMcp.deniedReadPaths.includes(join(homeDir, "web.json")), true);
	assert.equal(withMcp.deniedReadPaths.includes(join(homeDir, "sandbox-policies")), true);
	assert.equal(withMcp.deniedReadPaths.includes(join(homeDir, "ui")), true);
});
