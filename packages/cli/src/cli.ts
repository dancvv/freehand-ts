import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable, type Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	Agent,
	AuthError,
	AuthStore,
	CancelledError,
	CLOUD_PRESETS,
	cloudConnection,
	cloudEndpoint,
	connectionApiKey,
	needsScopedKey,
	convertTranscript,
	COPILOT_CONNECTION,
	copilotAvailable,
	copilotExistingStatus,
	copilotLogin,
	copilotLogout,
	copilotModels,
	copilotStatus,
	copilotStorageNotice,
	CORE_VERSION,
	DEFAULT_OAUTH_PORT,
	freehandHome,
	getProvider,
	hasCloudModelCatalog,
	isCloudService,
	isJsonObject,
	isProviderName,
	loginWithChatGpt,
	logoutChatGpt,
	parseAgentConfig,
	planSignsConfig,
	resolveConnectionCredentials,
	resolveShellBinary,
	TraceReader,
	traceDir,
	USAGE_URL,
	validateCredentialTarget,
	VERBATIM_PROMPT,
	withFileLock,
	type AgentConfig,
	type JsonObject,
	type ModelProvider,
	type MutableJsonObject,
	type ObserverEvent,
	type ProviderName,
	type ReasoningEffort,
} from "@freehandts/core";
import {
	allSessions,
	applyProfileToTopLevel,
	attachHooks,
	buildContextBlock,
	callAcpMcpTool,
	callMcpProxyEndpoint,
	collectUsageStats,
	configuredMcpServers,
	configuredSandboxMode,
	sessionSandboxConfig,
	createBashExecutor,
	createSession,
	credentialsProblem,
	checkWithinRoot,
	cloudCatalogMessage,
	DEFAULT_SESSION_MODEL,
	discoverSkills,
	expandSlashCommand,
	exportSessionHtml,
	exportSessionMarkdown,
	findSession,
	fitEffort,
	folderTrust,
	forkSession,
	formatMcpToolResultText,
	formatUsageStatsReport,
	gatewayRoute,
	gatewaySetting,
	hasPriorAcpMcpBinding,
	isMcpProxyAlive,
	listAcpMcpTools,
	listRemoteModels,
	loadSettings,
	LOGIN_SERVICES,
	lookupModelMetadata,
	McpClient,
	McpError,
	mcpEndpointAddress,
	mcpEndpointLockPath,
	modelEfforts,
	nativeSandbox,
	newSessionConfig,
	normalizeEffortInput,
	OutsideRootError,
	planActivateConnection,
	planSwitchProviderProfile,
	probeRemoteModels,
	readSessionConfig,
	readSettings,
	readTranscriptItems,
	refreshModelsCache,
	resolveActiveConnectionSettings,
	resolveSessionMcpServers,
	resumeConfig,
	runAcpMcpWorker,
	safeProbeError,
	safeRemove,
	sameConnectionService,
	savedModelsForConfig,
	SERVICES,
	SESSION_BOUND_OVERRIDES,
	saveLoginConnection,
	saveSetting,
	servePersistentMcpDaemon,
	SettingsError,
	settingsPath,
	sessionsForCwd,
	sessionsRootDir,
	skillDirs,
	syncModelCatalog,
	TRASHED_AT,
	trashSession,
	withSettingsLock,
	writeSettings,
	type McpServerSpec,
	type SandboxMode,
	type SessionMcpServerSpec,
} from "@freehandts/host";
import { CLIENT_COMMAND_CATALOG } from "@freehandts/host/client-ux";
import { FreehandSession, observeSession, runJsonlRpcServer } from "@freehandts/sdk";
import { createPlainHeadlessRenderer, formatHeadlessJsonEvent, type PlainHeadlessRenderer } from "./headless-output.js";

export const JSON_EVENT_SCHEMA = 1;

const UNTRUSTED_HEADLESS_NOTE =
	"This folder is not trusted, so its AGENTS.md and project skills are left out. " +
	"To load them, run `freehandts` here once and trust the folder.";

export interface CliIo {
	readonly stdin?: Readable;
	readonly stdout?: Writable;
	readonly stderr?: Writable;
	readonly cwd?: string;
	readonly homeDir?: string;
	readonly providerFactory?: (name: ProviderName) => ModelProvider;
	readonly cliEntryPath?: string;
	readonly removePathImpl?: (rootDir: string, targetPath: string) => void;
}

const SUBCOMMANDS = new Set([
	"acp",
	"web",
	"login",
	"logout",
	"status",
	"models",
	"sessions",
	"trace",
	"skills",
	"mcp",
	"stats",
	"doctor",
	"check",
	"gc",
	"update",
]);

function readAllStream(stream: Readable): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		const chunks: Buffer[] = [];
		stream.on("data", (chunk: Buffer | string) => {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
		});
		stream.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
		stream.on("error", rejectPromise);
	});
}

function readSecret(stream: Readable, promptText: string, errOut: Writable): Promise<string> {
	const isTty = Boolean((stream as { isTTY?: boolean }).isTTY);
	// Raw readline editing disables TTY echo. Discard its screen updates so typed keys stay private.
	const sink = isTty ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : undefined;
	const rl = createInterface({ input: stream, output: sink, terminal: isTty, historySize: 0, crlfDelay: Infinity });
	if (isTty) errOut.write(promptText);
	return new Promise((resolvePromise) => {
		rl.once("line", (line) => {
			resolvePromise(line.trim());
			rl.close();
		});
		rl.once("SIGINT", () => rl.close());
		rl.once("close", () => {
			sink?.end();
			if (isTty) errOut.write("\n");
			resolvePromise("");
		});
	});
}

async function readCloudField(input: Readable, output: Writable, label: string, fallback = ""): Promise<string> {
	const rl = createInterface({ input, output, terminal: true, historySize: 0 });
	try {
		const answer = await new Promise<string>((resolvePromise, rejectPromise) => {
			rl.once("SIGINT", () => rl.close());
			rl.once("close", () => rejectPromise(new Error("Sign-in cancelled.")));
			rl.question(`${label}${fallback ? ` [${fallback}]` : ""}: `, resolvePromise);
		});
		return answer.trim() || fallback;
	} finally {
		rl.close();
	}
}

function openExternalBrowserUrl(url: string, platform: NodeJS.Platform = process.platform): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		return;
	}
	const safeUrl = parsed.toString();
	const cmd = platform === "darwin" ? "open" : platform === "win32" ? "rundll32.exe" : "xdg-open";
	const args = platform === "win32" ? ["url.dll,FileProtocolHandler", safeUrl] : [safeUrl];
	try {
		const child = spawn(cmd, args, { stdio: "ignore", detached: true });
		child.on("error", () => {
			// Ignore missing browser launcher so URL/code stays visible and login polling continues.
		});
		child.unref();
	} catch {
		// Ignore synchronous spawn failures (e.g. missing launcher).
	}
}

function whichBinary(name: string): string | null {
	const pathEnv = process.env["PATH"] ?? "";
	const sep = process.platform === "win32" ? ";" : ":";
	const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
	for (const dir of pathEnv.split(sep)) {
		if (!dir) continue;
		for (const ext of exts) {
			const candidate = join(dir, `${name}${ext}`);
			try {
				if (existsSync(candidate) && statSync(candidate).isFile()) {
					return candidate;
				}
			} catch {
				continue;
			}
		}
	}
	return null;
}

function dirBytes(targetPath: string): number {
	let rootStat;
	try {
		rootStat = lstatSync(targetPath);
	} catch {
		return 0;
	}
	if (rootStat.isSymbolicLink()) return 0;
	if (rootStat.isFile()) return rootStat.size;
	if (!rootStat.isDirectory()) return 0;
	let total = 0;
	const stack = [targetPath];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		let children: string[];
		try {
			children = readdirSync(cur);
		} catch {
			continue;
		}
		for (const c of children) {
			const full = join(cur, c);
			try {
				const st = lstatSync(full);
				if (st.isSymbolicLink()) continue;
				if (st.isDirectory()) stack.push(full);
				else if (st.isFile()) total += st.size;
			} catch {
				continue;
			}
		}
	}
	return total;
}

function formatBytes(bytes: number): string {
	let n = bytes;
	for (const unit of ["B", "KB", "MB", "GB"] as const) {
		if (n < 1024 || unit === "GB") {
			return unit === "B" ? `${Math.round(n)} B` : `${n.toFixed(1)} ${unit}`;
		}
		n /= 1024;
	}
	return `${bytes} B`;
}

function describeMcpSpec(spec: McpServerSpec): string {
	if (spec.url) return spec.url;
	return [spec.command ?? "", ...(spec.args ?? [])].filter(Boolean).join(" ");
}

function printHelp(out: Writable): void {
	out.write(
		[
			`freehandts ${CORE_VERSION}`,
			"",
			"Usage:",
			"  freehandts [options] [initial-message]",
			"  freehandts -p <task | -> [--json] [options]",
			"  freehandts --rpc [options]",
			"  freehandts <command> [args]",
			"  fht is a short alias for freehandts.",
			"",
			"Options:",
			"  -p, --print <TASK>       Run TASK headlessly (stderr logs, stdout summary; '-' reads stdin)",
			"  --json                   With -p: stream schema v1 NDJSON events on stdout",
			"  --rpc                    Run newline-delimited JSON RPC server over stdin/stdout",
			"  -c, --continue           Continue the most recent session in this directory",
			"  --resume [ID]            Resume session by ID prefix, or open a session picker in a terminal",
			"  --fork                   Fork the resumed session into a new branch session",
			"  --sandbox <MODE>         Bash mode for this run: host, native, or docker",
			"                          Fresh installs use host (your account permissions).",
			"                          Existing installs keep their mode. Resumed sessions use their saved mode.",
			"  --model <SLUG>           Model slug for this session",
			"  --effort <LEVEL>         Reasoning effort: low, medium, high, xhigh, max",
			"  --provider <NAME>        Provider: openai-responses, anthropic, gemini, openai-chat, copilot",
			"  --api-base <URL>         Override API base URL",
			"  --api-key-env <VAR>      Environment variable holding the API key",
			"  --max-turns <N>          Per-run turn budget",
			"  --max-cost-usd <USD>     Per-run USD cost budget",
			"  -v, --version            Show version",
			"  -h, --help               Show this help",
			"",
			"Commands:",
			"  acp [--help]             Run Agent Client Protocol (ACP v1) server over stdio",
			"  web [dir] [--port N] [--host ADDR] [--no-open]  Launch local browser workspace (no Python required)",
			"  login [service]          Connect ChatGPT, Copilot, Bedrock, Azure, Vertex or an API-key service",
			"  login copilot [--allow-plaintext] [--default] [--new-account] [--no-browser]  Sign in with GitHub Copilot",
			"  login bedrock[-openai] [--region REGION]  Configure Amazon Bedrock",
			"  login azure[-claude] --resource NAME --deployment NAME  Configure Azure",
			"  login vertex[-claude] --project ID [--location LOCATION]  Use Google ADC",
			"  logout [service]         Remove saved credentials",
			"  status                   Show configured sign-in and API keys",
			"  models [--sync]          List available models or sync pricing/windows from catalog",
			"  sessions [list|export|rm] [--all] [--limit N]  Manage saved sessions",
			"  sessions export ID [--html|--format html|md] [-o PATH]  Export session transcript",
			"  sessions follow ID [--json] [--run ID --after N]  Observe an interactive run without submitting",
			"  trace [id] [--verify]    Inspect or verify content-addressed CallTrace requests",
			"  skills                   List skills visible in this folder",
			"  mcp [list|add|remove|tools|call] Manage or invoke MCP servers",
			"  stats [--days N]         Compare token usage across FreeHandTS, Codex, and Claude Code",
			"  doctor                   Offline environment and sandbox security self-check",
			"  check [service]          Live bounded provider & bash tool diagnostic (incurs API usage/cost)",
			"  gc [--days N] [--dry-run] Reclaim disk space under ~/.freehandts",
			"  update [target] [--check] Check for or install a FreeHandTS update",
			"",
		].join("\n"),
	);
}

interface ParsedRootFlags {
	help: boolean;
	version: boolean;
	rpc: boolean;
	asJson: boolean;
	cont: boolean;
	fork: boolean;
	resume: string | null;
	task: string | null;
	sandbox: SandboxMode | undefined;
	overrides: MutableJsonObject;
	subcommand: string | null;
	subArgs: string[];
	firstMessage: string | null;
}

function parseRootArgs(argv: readonly string[]): ParsedRootFlags {
	const out: ParsedRootFlags = {
		help: false,
		version: false,
		rpc: false,
		asJson: false,
		cont: false,
		fork: false,
		resume: null,
		task: null,
		sandbox: undefined,
		overrides: {},
		subcommand: null,
		subArgs: [],
		firstMessage: null,
	};

	let i = 0;
	while (i < argv.length) {
		const arg = argv[i]!;
		if (arg === "-h" || arg === "--help") {
			out.help = true;
			i += 1;
			continue;
		}
		if (arg === "-v" || arg === "--version") {
			out.version = true;
			i += 1;
			continue;
		}
		if (arg === "--rpc") {
			out.rpc = true;
			i += 1;
			continue;
		}
		if (arg === "--json") {
			out.asJson = true;
			i += 1;
			continue;
		}
		if (arg === "-c" || arg === "--continue") {
			out.cont = true;
			i += 1;
			continue;
		}
		if (arg === "--fork" || arg === "--fork-session") {
			out.fork = true;
			i += 1;
			continue;
		}
		if (arg === "--resume") {
			const next = argv[i + 1];
			if (next && !next.startsWith("-") && !SUBCOMMANDS.has(next)) {
				out.resume = next;
				i += 2;
			} else {
				out.resume = "";
				i += 1;
			}
			continue;
		}
		if (arg === "-p" || arg === "--print") {
			const next = argv[i + 1];
			if (next === undefined) {
				throw new Error("-p / --print requires a TASK argument (or '-' for stdin)");
			}
			out.task = next;
			i += 2;
			continue;
		}
		if (arg === "--sandbox") {
			const next = argv[i + 1];
			if (next !== "native" && next !== "host" && next !== "docker") {
				throw new Error("--sandbox must be one of: native, host, docker");
			}
			out.sandbox = next;
			i += 2;
			continue;
		}
		if (arg === "--model") {
			const next = argv[i + 1];
			if (!next) throw new Error("--model requires a model slug");
			out.overrides["model"] = next;
			i += 2;
			continue;
		}
		if (arg === "--effort") {
			const next = argv[i + 1];
			const allowed: readonly string[] = ["none", "off", "on", "low", "medium", "high", "xhigh", "max"];
			if (!next || !allowed.includes(next.toLowerCase())) {
				throw new Error(`--effort must be one of: ${allowed.join(", ")}`);
			}
			out.overrides["reasoning_effort"] = next.toLowerCase();
			i += 2;
			continue;
		}
		if (arg === "--provider") {
			const next = argv[i + 1];
			if (!next || !isProviderName(next)) {
				throw new Error("--provider must be openai-responses, anthropic, gemini, openai-chat, or copilot");
			}
			out.overrides["provider"] = next;
			i += 2;
			continue;
		}
		if (arg === "--api-base") {
			const next = argv[i + 1];
			if (!next) throw new Error("--api-base requires a URL");
			out.overrides["api_base"] = next;
			i += 2;
			continue;
		}
		if (arg === "--api-key-env") {
			const next = argv[i + 1];
			if (!next) throw new Error("--api-key-env requires a variable name");
			out.overrides["api_key_env"] = next;
			i += 2;
			continue;
		}
		if (arg === "--max-turns") {
			const next = Number(argv[i + 1]);
			if (!Number.isSafeInteger(next) || next < 1) throw new Error("--max-turns must be a positive integer");
			out.overrides["max_turns"] = next;
			i += 2;
			continue;
		}
		if (arg === "--max-cost-usd") {
			const next = Number(argv[i + 1]);
			if (!Number.isFinite(next) || next <= 0) throw new Error("--max-cost-usd must be a positive number");
			out.overrides["max_cost_usd"] = next;
			i += 2;
			continue;
		}
		if (arg.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		}
		if (SUBCOMMANDS.has(arg) && out.firstMessage === null) {
			out.subcommand = arg;
			out.subArgs = argv.slice(i + 1);
			break;
		}
		if (out.firstMessage === null) {
			out.firstMessage = arg;
			i += 1;
			continue;
		}
		throw new Error(`Unexpected argument: ${arg}`);
	}
	if (out.task !== null && out.firstMessage !== null) {
		throw new Error("Pass either a positional prompt or -p/--prompt, not both.");
	}
	return out;
}

function findResumeTargetDir(
	flags: Pick<ParsedRootFlags, "resume" | "cont">,
	io: Required<Pick<CliIo, "stderr" | "cwd" | "homeDir">>,
	interactiveOnly: boolean,
): string | undefined | null {
	if (flags.resume) {
		const found = findSession(flags.resume, io.homeDir);
		if (!found) {
			io.stderr.write(`No single session matches ${JSON.stringify(flags.resume)} (see \`freehandts sessions --all\`).\n`);
			return null;
		}
		return found;
	}
	if (flags.cont || flags.resume === "") {
		const found = sessionsForCwd(io.cwd, { interactiveOnly, homeDir: io.homeDir })[0]?.path;
		if (!found) io.stderr.write("No earlier session in this directory; starting a new one.\n");
		return found;
	}
	return undefined;
}

function validateCliEffortOverride(
	overrides: MutableJsonObject,
	options: {
		readonly targetSessionDir: string | undefined;
		readonly interactive: boolean;
		readonly cwd: string;
		readonly homeDir: string;
		readonly stderr: Writable;
	},
): boolean {
	const rawEffort = overrides["reasoning_effort"];
	if (typeof rawEffort !== "string" || !rawEffort) return true;
	let probeCfg: JsonObject;
	let modelName: string;
	if (options.targetSessionDir) {
		const sessionCfg = readSessionConfig(options.targetSessionDir);
		modelName = typeof overrides["model"] === "string" && overrides["model"]
			? overrides["model"]
			: String(sessionCfg["model"] ?? "");
		probeCfg = { ...sessionCfg, model: modelName };
	} else {
		const withoutEffort: MutableJsonObject = {};
		for (const [k, v] of Object.entries(overrides)) {
			if (k !== "reasoning_effort") withoutEffort[k] = v;
		}
		probeCfg = newSessionConfig(options.cwd, {
			interactive: options.interactive,
			overrides: withoutEffort,
			homeDir: options.homeDir,
		});
		modelName = String(probeCfg["model"] ?? "");
	}
	const offered = modelEfforts(probeCfg, modelName, options.homeDir);
	const normalized = normalizeEffortInput(rawEffort, offered);
	if (offered.length === 0) {
		options.stderr.write(`The reasoning effort of ${modelName} cannot be set.\n`);
		return false;
	}
	if (!normalized || !offered.includes(normalized)) {
		options.stderr.write(`${modelName} takes the reasoning effort ${offered.join(", ")}.\n`);
		return false;
	}
	overrides["reasoning_effort"] = normalized;
	return true;
}

function warnBoundOverrides(overrides: JsonObject, stderr: Writable): void {
	const flags = SESSION_BOUND_OVERRIDES
		.filter((key) => overrides[key] !== undefined)
		.map((key) => `--${key.replaceAll("_", "-")}`);
	if (flags.length > 0) stderr.write(`Ignored for a resumed session: ${flags.join(", ")}.\n`);
}

class MissingSessionCredentials extends Error {}

async function runHeadlessCli(options: {
	readonly rawTask: string;
	readonly asJson: boolean;
	readonly cont: boolean;
	readonly resume: string | null;
	readonly fork: boolean;
	readonly sandbox: SandboxMode | undefined;
	readonly overrides: JsonObject;
	readonly io: Required<Pick<CliIo, "stdin" | "stdout" | "stderr" | "cwd" | "homeDir">> &
		Pick<CliIo, "providerFactory" | "cliEntryPath">;
}): Promise<number> {
	const { io } = options;
	let task = options.rawTask;
	if (task.trim() === "-") {
		task = await readAllStream(io.stdin);
	}
	const trimmedTask = task.trim();
	if (!trimmedTask) {
		io.stderr.write("No task: pass it after -p, or use `-p -` and pipe it on standard input.\n");
		return 2;
	}

	const expandTask = (cwd: string, trusted: () => boolean): string => {
		if (!trimmedTask.startsWith("/")) return trimmedTask;
		// Reserve shared, TUI-only, and Desktop-only UI commands and aliases.
		const taken = [
			...Object.values(CLIENT_COMMAND_CATALOG).flatMap((spec) => [spec.cmd, ...spec.aliases]),
			"effort", "thinking", "undo", "copy", "fork", "export", "history", "sessions",
			"status", "retract", "cancel", "login", "theme", "skills", "mcp", "quit",
			"exit", "branch", "terminal",
		];
		return expandSlashCommand({ cwd, text: trimmedTask, project: trusted(), homeDir: io.homeDir, taken }) ?? trimmedTask;
	};

	const targetDir = findResumeTargetDir(options, io, false);
	if (targetDir === null) return 2;
	const overrides: MutableJsonObject = { ...options.overrides };
	if (!validateCliEffortOverride(overrides, {
		targetSessionDir: targetDir,
		interactive: false,
		cwd: io.cwd,
		homeDir: io.homeDir,
		stderr: io.stderr,
	})) {
		return 2;
	}
	const sessionDir = targetDir && options.fork ? forkSession(targetDir, { homeDir: io.homeDir }) : targetDir;

	const mcpCmd = io.cliEntryPath ? `"${process.execPath}" "${io.cliEntryPath}" mcp` : "freehandts mcp";

	const emitJson = (obj: JsonObject) => {
		io.stdout.write(`${JSON.stringify(obj)}\n`);
	};

	const isResumed = sessionDir !== undefined;
	let activeDir: string;
	if (!sessionDir) {
		const trusted = folderTrust(io.cwd, io.homeDir) === true;
		if (!trusted) {
			const hasRepoSkills =
				discoverSkills(io.cwd, { project: true, homeDir: io.homeDir }).length >
				discoverSkills(io.cwd, { project: false, homeDir: io.homeDir }).length;
			if (existsSync(join(io.cwd, "AGENTS.md")) || existsSync(join(io.cwd, "CLAUDE.md")) || hasRepoSkills) {
				io.stderr.write(`${UNTRUSTED_HEADLESS_NOTE}\n`);
			}
		}
		const created = createSession({
			cwd: io.cwd,
			surface: "headless",
			sandbox: options.sandbox,
			overrides,
			homeDir: io.homeDir,
		});
		activeDir = created.dir;
		const cfgProbe: unknown = JSON.parse(readFileSync(join(activeDir, "config.json"), "utf8"));
		if (!io.providerFactory && isJsonObject(cfgProbe)) {
			const prob = credentialsProblem(cfgProbe, io.homeDir);
			if (prob) {
				try { safeRemove(io.homeDir, activeDir); } catch { /* ignore */ }
				const trace = traceDir(activeDir);
				try { safeRemove(io.homeDir, trace); } catch { /* ignore */ }
				io.stderr.write(`${prob}\n`);
				if (options.asJson) {
					emitJson({ type: "result", status: "error", summary: prob });
				}
				return 2;
			}
		}
		const expandedTask = expandTask(io.cwd, () => trusted);
		const ctx = buildContextBlock(io.cwd, {
			project: trusted,
			homeDir: io.homeDir,
			mcpCliCommand: mcpCmd,
			sandbox: sessionSandboxConfig(activeDir, io.homeDir),
		});
		writeFileSync(join(activeDir, "task.md"), `${ctx}${expandedTask}\n`, "utf8");
	} else {
		activeDir = sessionDir;
	}

	const saved = sessionSandboxConfig(activeDir, io.homeDir);
	const executor = createBashExecutor(options.sandbox ? { ...saved, mode: options.sandbox } : saved);
	const agent = new Agent({
		sessionDir: activeDir,
		homeDir: io.homeDir,
		bashExecutor: executor,
		logToStderr: false,
		steerable: false,
		...(io.providerFactory ? { providerFactory: io.providerFactory } : {}),
	});
	agent.loadConfig();
	let hooks = isResumed ? undefined : attachHooks(agent, activeDir, agent.cfg.workdir, io.homeDir);

	if (isResumed) {
		warnBoundOverrides(options.overrides, io.stderr);
	}

	let plainRenderer: PlainHeadlessRenderer | null = null;
	if (options.asJson) {
		emitJson({
			type: "session",
			schema: JSON_EVENT_SCHEMA,
			id: basename(activeDir),
			path: activeDir,
			version: CORE_VERSION,
			resumed: isResumed,
		});
		agent.observer = (ev: ObserverEvent) => {
			const formatted = formatHeadlessJsonEvent(ev);
			if (formatted) emitJson(formatted);
		};
	} else {
		plainRenderer = createPlainHeadlessRenderer(io.stderr);
		agent.observer = plainRenderer.observe;
	}

	let rc: number;
	let status: string;
	let summary: string;
	const interrupt = () => agent.cancel();
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	try {
		if (!isResumed) {
			rc = await agent.runHeadless();
			status = agent.meta.status;
			summary = agent.meta.finish_summary ?? "";
		} else {
			const res = await agent.submit(trimmedTask, [], false, {
				headless: true,
				onAccepted: () => hooks?.notifySessionStart(),
				prepare: () => {
					const workdir = agent.cfg.workdir;
					hooks = attachHooks(agent, activeDir, workdir, io.homeDir, false);
					const expandedTask = expandTask(workdir, () => {
						try {
							return readSessionConfig(activeDir)["project_instructions"] !== false && folderTrust(workdir, io.homeDir) === true;
						} catch {
							return false;
						}
					});
					const cfg = resumeConfig(agent.cfg, overrides, io.homeDir);
					if (!io.providerFactory) {
						const { provider, auth, api_base, api_key_env } = cfg;
						const problem = credentialsProblem({ provider, auth, api_base, api_key_env }, io.homeDir);
						if (problem) throw new MissingSessionCredentials(problem);
					}
					agent.cfg = cfg;
					return expandedTask;
				},
			});
			status = res.status;
			summary = res.summary;
			rc = status === "error" || status === "stopped_usage_limit" ? 1 : 0;
		}
	} catch (error) {
		if (error instanceof MissingSessionCredentials) {
			io.stderr.write(`${error.message}\n`);
			if (options.asJson) emitJson({ type: "result", status: "error", summary: error.message, session: activeDir });
			return 2;
		}
		if (!(error instanceof CancelledError)) throw error;
		plainRenderer?.interrupt();
		return 130;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}

	await hooks?.firePostTurn(status, summary);

	if (options.asJson) {
		const m = agent.meta;
		emitJson({
			type: "result",
			status,
			summary,
			session: activeDir,
			model: agent.cfg.model,
			usage: {
				model_calls: m.model_calls,
				tool_calls: m.tool_calls,
				input_tokens: m.input_tokens,
				cached_tokens: m.cached_tokens,
				cache_write_tokens: m.cache_write_tokens,
				output_tokens: m.output_tokens,
				cost_usd: m.cost_usd,
			},
		});
		return rc;
	}

	plainRenderer?.finish(agent, status, activeDir);
	if (summary) {
		if (rc === 0) io.stdout.write(`${summary}\n`);
		else io.stderr.write(`${summary}\n`);
	}
	return rc;
}

function presetKeyName(preset: (typeof SERVICES)[string] | undefined, requested: string | null | undefined): string | undefined {
	if (!preset) return requested ?? undefined;
	const cfg = { provider: preset.provider, api_base: preset.api_base ?? getProvider(preset.provider).defaultApiBase };
	return requested && !needsScopedKey(requested, cfg) ? requested : preset.api_key_env;
}

async function handleLoginCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdin" | "stdout" | "stderr" | "homeDir">>,
): Promise<number> {
	let service = "chatgpt";
	const places: Record<string, string> = {};
	let keyEnv: string | null = null;
	let makeDefault = false;
	let newAccount = false;
	let noBrowser = false;
	let allowPlaintext = false;
	let port = DEFAULT_OAUTH_PORT;

	for (let i = 0; i < args.length; i += 1) {
		const a = args[i]!;
		if (a === "--default") makeDefault = true;
		else if (a === "--new-account") newAccount = true;
		else if (a === "--no-browser") noBrowser = true;
		else if (a === "--allow-plaintext") allowPlaintext = true;
		else if (a === "--key-env" && args[i + 1]) {
			keyEnv = args[i + 1]!;
			i += 1;
		} else if (["--region", "--resource", "--project", "--location", "--deployment", "--model"].includes(a)) {
			const value = args[++i];
			if (!value || value.startsWith("--")) {
				io.stderr.write(`Missing value for ${a}.\n`);
				return 2;
			}
			places[a.slice(2)] = value;
		} else if (a === "--port" && args[i + 1]) {
			port = Number(args[i + 1]);
			i += 1;
		} else if (!a.startsWith("-")) {
			service = a;
		}
	}

	if (service === "copilot" && !keyEnv) {
		try {
			if (!newAccount) {
				const existing = await copilotExistingStatus(io.homeDir).catch(() => null);
				if (existing?.authenticated) {
					configuredSandboxMode(io.homeDir);
					await saveLoginConnection("copilot", "GitHub Copilot", COPILOT_CONNECTION, makeDefault, io.homeDir);
					io.stdout.write(`Signed in with GitHub Copilot${existing.login ? ` as ${existing.login}` : ""}.\n`);
					io.stdout.write("Requests use your Copilot subscription and are subject to its usage limits and billing.\n");
					return 0;
				}
			}
			let consented = allowPlaintext;
			if (!consented) {
				io.stderr.write(`${copilotStorageNotice(io.homeDir)}\n`);
				if (!(io.stdin as { isTTY?: boolean }).isTTY) {
					io.stderr.write(
						"Copilot sign-in needs your agreement to store credentials in that file: pass --allow-plaintext, or use a supported environment token (COPILOT_GITHUB_TOKEN, GH_TOKEN, or GITHUB_TOKEN).\n",
					);
					return 1;
				}
				const answer = await readCloudField(io.stdin, io.stderr, "Keep the sign-in in that file? [y/N]");
				consented = /^(y|yes)$/i.test(answer.trim());
				if (!consented) {
					io.stdout.write("Nothing was saved.\n");
					return 1;
				}
			}
			const status = await copilotLogin(
				io.homeDir,
				(url, code) => {
					io.stderr.write(`Open ${url} and enter ${code}.\n`);
					if (!noBrowser) {
						openExternalBrowserUrl(url);
					}
				},
				{ allowPlaintext: true },
			);
			if (!status.authenticated) throw new Error("GitHub Copilot sign-in did not complete.");
			configuredSandboxMode(io.homeDir);
			await saveLoginConnection("copilot", "GitHub Copilot", COPILOT_CONNECTION, makeDefault, io.homeDir);
			io.stdout.write(`Signed in with GitHub Copilot${status.login ? ` as ${status.login}` : ""}.\n`);
			io.stdout.write("Requests use your Copilot subscription and are subject to its usage limits and billing.\n");
			return 0;
		} catch (error) {
			io.stderr.write(`${error instanceof Error ? error.message : "GitHub Copilot sign-in failed."}\n`);
			return 1;
		}
	}

	const store = new AuthStore(io.homeDir);
	if (isCloudService(service)) {
		try {
			const spec = CLOUD_PRESETS[service];
			const allowed = new Set<string>([
				spec.place,
				"model",
				...(spec.place === "project" ? ["location"] : spec.place === "resource" ? ["deployment"] : []),
			]);
			const extra = Object.keys(places).find((option) => !allowed.has(option));
			if (extra) throw new Error(`--${extra} does not apply to ${spec.label}.`);
			if ((io.stdin as { isTTY?: boolean }).isTTY) {
				if (!places[spec.place]) {
					const fallback =
						spec.place === "project"
							? process.env["GOOGLE_CLOUD_PROJECT"] || process.env["CLOUDSDK_CORE_PROJECT"] || process.env["GCLOUD_PROJECT"] || ""
							: spec.place === "region"
								? process.env["AWS_REGION"] || process.env["AWS_DEFAULT_REGION"] || "us-east-1"
								: "";
					places[spec.place] = await readCloudField(io.stdin, io.stderr, `${spec.label} ${spec.place}`, fallback);
				}
				if (spec.place === "resource" && !places["deployment"] && !places["model"]) {
					places["deployment"] = await readCloudField(io.stdin, io.stderr, "Deployment name", spec.model);
				}
			}
			const { id, name, config } = cloudConnection(service, places, process.env);
			if (keyEnv && (config.auth === "google" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv))) {
				throw new Error("Choose a valid API key variable for a key-based connection.");
			}
			const nextConfig = keyEnv && !needsScopedKey(keyEnv, config) ? { ...config, api_key_env: keyEnv } : config;
			validateCredentialTarget(nextConfig);
			configuredSandboxMode(io.homeDir);
			if (nextConfig.auth === "google") {
				await resolveConnectionCredentials(nextConfig, store, { signal: AbortSignal.timeout(20_000) });
			} else if (!connectionApiKey(nextConfig, store)) {
				const key = await readSecret(io.stdin, `${name} API key (not shown): `, io.stderr);
				if (!key) throw new Error("No key given; nothing was saved.");
				await store.setApiKey(nextConfig.api_key_env!, key);
			}
			await saveLoginConnection(id, name, nextConfig, makeDefault, io.homeDir);
			io.stdout.write(`Saved ${name} with model ${nextConfig.model}.\n`);
			return 0;
		} catch (error) {
			io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}
	}
	if (keyEnv || service !== "chatgpt") {
		const preset = SERVICES[service];
		if (!keyEnv && !preset) {
			io.stderr.write(`Unknown service ${JSON.stringify(service)}. Known: chatgpt, copilot, ${Object.keys(LOGIN_SERVICES).join(", ")}.\n`);
			return 2;
		}
		const targetEnv = presetKeyName(preset, keyEnv)!;
		const label = keyEnv ? targetEnv : preset!.label;
		const key = await readSecret(io.stdin, `${label} API key (not shown): `, io.stderr);
		if (!key) {
			io.stderr.write("No key given; nothing was saved.\n");
			return 1;
		}
		configuredSandboxMode(io.homeDir);
		await store.setApiKey(targetEnv, key);
		io.stdout.write(`Saved ${targetEnv} in ${store.path} (mode 0600).\n`);
		if (preset) {
			let switched = false;
			try {
				await withSettingsLock(() => {
					const data = readSettings(io.homeDir);
					if (!makeDefault && Object.keys(data).length > 0) return;
					const plan = planSwitchProviderProfile(data, {
						provider: preset.provider,
						apiBase: preset.api_base ?? null,
						apiKeyEnv: targetEnv,
						auth: "api_key",
						model: preset.model ?? null,
						label: keyEnv ? `${preset.label} (${targetEnv})` : preset.label,
					});
					writeSettings(plan.nextSettings, io.homeDir);
					switched = true;
				}, io.homeDir);
			} catch (err) {
				if (err instanceof SettingsError) {
					io.stderr.write(`${err.message}\n`);
					return 2;
				}
				throw err;
			}
			if (switched) {
				io.stdout.write(`New sessions now default to ${preset.label}.\n`);
			}
		}
		return 0;
	}

	try {
		configuredSandboxMode(io.homeDir);
		const { account } = await loginWithChatGpt(store, {
			newAccount,
			port,
			notify: (m) => io.stderr.write(`${m}\n`),
			openBrowser: noBrowser
				? undefined
				: (url) => {
						openExternalBrowserUrl(url);
					},
		});
		io.stdout.write(`Signed in with ChatGPT as ${account.email ?? account.subject}.\n`);
		if (!account.plan_usage) {
			io.stderr.write("Plan usage was not granted. Run freehandts login again and allow plan usage, or use freehandts login openai for an API key.\n");
			return 1;
		}
		io.stdout.write(`Using ChatGPT plan · Manage usage: ${USAGE_URL}\n`);
		if (makeDefault) {
			try {
				await withSettingsLock(() => {
					const data = readSettings(io.homeDir);
					const plan = planSwitchProviderProfile(data, {
						provider: "openai-responses",
						apiBase: null,
						apiKeyEnv: "OPENAI_API_KEY",
						auth: "chatgpt",
						model: DEFAULT_SESSION_MODEL,
						label: "ChatGPT",
					});
					writeSettings(plan.nextSettings, io.homeDir);
				}, io.homeDir);
			} catch (err) {
				if (err instanceof SettingsError) {
					io.stderr.write(`${err.message}\n`);
					return 2;
				}
				throw err;
			}
			io.stdout.write("New sessions now default to ChatGPT.\n");
		}
		return 0;
	} catch (err) {
		io.stderr.write(`Sign-in failed: ${err instanceof AuthError ? err.message : String(err)}\n`);
		return 1;
	}
}

async function handleLogoutCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdout" | "stderr" | "homeDir">>,
): Promise<number> {
	const store = new AuthStore(io.homeDir);
	const service = args.find((a) => !a.startsWith("-")) ?? "chatgpt";
	const keyEnvIdx = args.indexOf("--key-env");
	const keyEnv = keyEnvIdx >= 0 ? args[keyEnvIdx + 1] : undefined;

	if (service === "copilot" && !keyEnv) {
		try {
			const status = await copilotLogout(io.homeDir);
			io.stdout.write("Signed out of GitHub Copilot. Credentials are managed by the official SDK runtime.\n");
			if (status.authenticated) {
				io.stdout.write("Another credential source remains active; check COPILOT_GITHUB_TOKEN, GH_TOKEN, and GITHUB_TOKEN.\n");
			}
			io.stdout.write("To revoke authorization, use GitHub Settings > Applications > Authorized OAuth Apps.\n");
			return 0;
		} catch (error) {
			io.stderr.write(`${error instanceof Error ? error.message : "GitHub Copilot sign-out failed."}\n`);
			return 1;
		}
	}

	if (isCloudService(service)) {
		if (!CLOUD_PRESETS[service].key) {
			io.stdout.write("Vertex uses Google Application Default Credentials. Manage them with gcloud auth application-default.\n");
			return 0;
		}
		const places: Record<string, string> = { deployment: "unused" };
		for (const place of ["region", "resource"]) {
			const index = args.indexOf(`--${place}`);
			if (index >= 0 && args[index + 1]) places[place] = args[index + 1]!;
		}
		try {
			const active = parseAgentConfig(resolveActiveConnectionSettings(loadSettings(io.homeDir)));
			const route = cloudEndpoint(active.api_base, active.provider);
			const name =
				keyEnv ||
				(!places["region"] && !places["resource"] && route?.service === service
					? active.api_key_env
					: cloudConnection(service, places, process.env).config.api_key_env);
			const removed = name ? await store.setApiKey(name, null) : false;
			io.stdout.write(removed ? `Removed saved ${name}.\n` : "No saved key for this deployment.\n");
			return 0;
		} catch (error) {
			io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}
	}
	if (keyEnv || service !== "chatgpt") {
		const preset = SERVICES[service];
		const targetEnv = keyEnv ?? preset?.api_key_env;
		if (!targetEnv) {
			io.stderr.write(`Unknown service ${JSON.stringify(service)}.\n`);
			return 2;
		}
		const removed = await store.setApiKey(targetEnv, null);
		io.stdout.write(removed ? `Removed saved ${targetEnv}.\n` : `No saved key for ${targetEnv}.\n`);
		return 0;
	}
	const result = await logoutChatGpt(store);
	if (!result.signedIn) {
		io.stdout.write("Not signed in.\n");
		return 0;
	}
	io.stdout.write(
		result.revoked
			? "Signed out and revoked the ChatGPT session.\n"
			: "Signed out locally (could not confirm remote token revocation).\n",
	);
	return 0;
}

async function handleStatusCommand(
	io: Required<Pick<CliIo, "stdout" | "homeDir">>,
	args: readonly string[] = [],
): Promise<number> {
	let copilotSignedIn = false;
	if (args.includes("copilot") || copilotAvailable(io.homeDir)) {
		try {
			const status = await copilotStatus(io.homeDir);
			copilotSignedIn = status.authenticated;
			io.stdout.write(`GitHub Copilot: ${status.authenticated ? status.login || "signed in" : "signed out"}\n`);
		} catch (error) {
			io.stdout.write(`${error instanceof Error ? error.message : "GitHub Copilot status unavailable."}\n`);
		}
		if (args.includes("copilot")) return copilotSignedIn ? 0 : 1;
	}
	const store = new AuthStore(io.homeDir);
	const acct = store.activeAccount();
	const signedIn = Boolean(acct?.refresh_token);
	if (signedIn && acct) {
		io.stdout.write(`Signed in with ChatGPT as ${acct.email ?? acct.subject}\n`);
		const leftMin = Math.floor(((acct.expires_at ?? 0) - Date.now() / 1000) / 60);
		io.stdout.write(`Access token: ${leftMin > 0 ? `valid for ${leftMin} min` : "expired"} (auto-refreshed)\n`);
	} else {
		io.stdout.write("Not signed in with ChatGPT (`freehandts login`).\n");
	}
	const saved = store.apiKeys();
	const settings = resolveActiveConnectionSettings(loadSettings(io.homeDir));
	const gw = gatewaySetting(settings);
	const activeKeyNames: string[] = [];
	if (typeof settings["api_key_env"] === "string" && settings["api_key_env"]) {
		activeKeyNames.push(settings["api_key_env"]);
	}
	if (gw && typeof gw["api_key_env"] === "string" && gw["api_key_env"]) {
		activeKeyNames.push(gw["api_key_env"]);
	}
	const allEnvNames = new Set<string>([
		...Object.values(SERVICES).map((s) => s.api_key_env),
		...Object.values(CLOUD_PRESETS).flatMap((s) => (s.key ? [s.key] : [])),
		...activeKeyNames,
		...Object.keys(saved),
	]);
	const found: Array<readonly [string, string]> = [];
	for (const envName of [...allEnvNames].sort()) {
		if (process.env[envName]) found.push([envName, "environment"]);
		else if (saved[envName]) found.push([envName, "saved"]);
	}
	for (const [name, source] of found) {
		io.stdout.write(`API key ${name}: ${source}\n`);
	}
	if (found.length === 0) {
		io.stdout.write("No API keys configured.\n");
	}
	let googleSignedIn = false;
	if (settings["auth"] === "google") {
		try {
			const cfg = parseAgentConfig(settings);
			await resolveConnectionCredentials(cfg, store, { signal: AbortSignal.timeout(5_000) });
			googleSignedIn = true;
			io.stdout.write("Google Application Default Credentials: available.\n");
		} catch {
			io.stdout.write("Google Application Default Credentials: unavailable. Run gcloud auth application-default login or configure a workload identity.\n");
		}
	}
	const gwModel = typeof settings["model"] === "string" && settings["model"] ? settings["model"] : DEFAULT_SESSION_MODEL;
	const prov = gw
		? String(gatewayRoute(gwModel, gw)["provider"] ?? "openai-responses")
		: typeof settings["provider"] === "string"
			? settings["provider"]
			: "openai-responses";
	io.stdout.write(`Default provider: ${prov}${gw ? " (via gateway)" : ""}\n`);
	io.stdout.write(`Credentials path: ${store.path}\n`);
	return googleSignedIn || copilotSignedIn || signedIn || found.length > 0 ? 0 : 1;
}

async function handleModelsCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdout" | "stderr" | "homeDir">>,
): Promise<number> {
	configuredSandboxMode(io.homeDir);
	if (args.includes("--sync")) {
		const urlIdx = args.indexOf("--catalog-url");
		const catalogUrl = urlIdx >= 0 ? args[urlIdx + 1] : undefined;
		try {
			const count = await syncModelCatalog({ url: catalogUrl, homeDir: io.homeDir });
			io.stdout.write(
				count > 0
					? `Synced ${count} model entries into ${join(io.homeDir, "models.json")}.\n`
					: "Catalog sync disabled or returned 0 entries.\n",
			);
			return 0;
		} catch (err) {
			io.stderr.write(`Could not sync model catalog: ${err instanceof Error ? err.message : String(err)}\n`);
			return 1;
		}
	}
	const provIdx = args.indexOf("--provider");
	const explicitProv = provIdx >= 0 ? args[provIdx + 1] : undefined;
	const rawSettings = loadSettings(io.homeDir);
	const settings = resolveActiveConnectionSettings(rawSettings);
	const gw = gatewaySetting(settings);
	const gwModel = typeof settings["model"] === "string" && settings["model"] ? settings["model"] : DEFAULT_SESSION_MODEL;
	const routed = gw ? { ...settings, ...gatewayRoute(gwModel, gw) } : settings;
	const rawName = explicitProv ?? routed["provider"] ?? "openai-responses";
	const provName: ProviderName = isProviderName(rawName) ? rawName : "openai-responses";
	const formatCaps = (slug: string, cw?: number): string => {
		const meta = lookupModelMetadata(slug);
		const ctx = cw ?? meta?.context_window;
		const parts: string[] = [];
		if (ctx) parts.push(`${Math.round(ctx / 1000)}k ctx`);
		if (meta?.max_output_tokens) parts.push(`${Math.round(meta.max_output_tokens / 1000)}k out`);
		if (meta?.reasoning) parts.push("reasoning");
		if (meta?.input_modalities?.includes("image")) parts.push("vision");
		return parts.length > 0 ? `  [${parts.join(", ")}]` : "";
	};
	if (provName === "copilot") {
		try {
			for (const model of await copilotModels(io.homeDir)) {
				io.stdout.write(
					`${model.slug}${model.name === model.slug ? "" : `  (${model.name})`}${formatCaps(model.slug)}\n`,
				);
			}
			return 0;
		} catch (error) {
			io.stderr.write(`${error instanceof Error ? error.message : "GitHub Copilot models unavailable."}\n`);
			return 1;
		}
	}
	const prov = getProvider(provName);
	const sameProtocol = !explicitProv || explicitProv === (routed["provider"] ?? "openai-responses");
	const connection = sameProtocol ? routed : {};
	const base =
		typeof connection["api_base"] === "string" && connection["api_base"] ? connection["api_base"] : prov.defaultApiBase;
	const store = new AuthStore(io.homeDir);
	try {
		const cfg = parseAgentConfig({ ...connection, provider: provName, api_base: base });
		validateCredentialTarget(cfg);
		const route = cloudEndpoint(base, provName);
		if (route && !hasCloudModelCatalog(route.service)) {
			io.stderr.write(`${cloudCatalogMessage(route.spec.label)}\n`);
			const saved =
				savedModelsForConfig({ ...settings, connection_id: rawSettings["active_connection"] }, io.homeDir, rawSettings) ?? [];
			for (const model of new Set([cfg.model, ...saved])) {
				io.stdout.write(`${model}\n`);
			}
			return 0;
		}
		const { token, kind } = await resolveConnectionCredentials(cfg, store);
		if (provName === "anthropic" || kind === "chatgpt") {
			const models = await refreshModelsCache({ token, apiBase: base, provider: provName, homeDir: io.homeDir, timeoutMs: 5_000 });
			for (const m of models) {
				const label = m.slug === m.display_name ? m.slug : `${m.slug}  (${m.display_name})`;
				io.stdout.write(`${label}${formatCaps(m.slug, m.context_window)}\n`);
			}
			return 0;
		}
		const models = await listRemoteModels(token, base, 5_000, provName);
		for (const m of models) {
			const label = m.slug === m.name ? m.slug : `${m.slug}  (${m.name})`;
			io.stdout.write(`${label}${formatCaps(m.slug, m.context_window)}\n`);
		}
		return 0;
	} catch (err) {
		io.stderr.write(`Could not list models: ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	}
}

async function handleSessionsCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdout" | "stderr" | "cwd" | "homeDir">>,
): Promise<number> {
	const firstArg = args[0];
	const isSubAction =
		firstArg === "list" ||
		firstArg === "export" ||
		firstArg === "rm" ||
		firstArg === "delete" ||
		firstArg === "follow";
	const action = isSubAction ? firstArg : "list";
	const actionArgs = isSubAction ? args.slice(1) : args;

	if (action === "export") {
		let idPrefix: string | undefined;
		let outPath: string | undefined;
		let htmlFlag = false;
		let formatFlag: "html" | "md" | undefined;
		for (let i = 0; i < actionArgs.length; i += 1) {
			const a = actionArgs[i]!;
			if (a === "--html") {
				htmlFlag = true;
			} else if (a === "--format" || a.startsWith("--format=")) {
				const rawFmt = a === "--format" ? actionArgs[++i] : a.slice("--format=".length);
				const fmt = rawFmt?.toLowerCase();
				if (fmt === "html" || fmt === "htm") formatFlag = "html";
				else if (fmt === "md" || fmt === "markdown") formatFlag = "md";
				else {
					io.stderr.write(`Invalid --format ${JSON.stringify(rawFmt ?? "")} (expected html or md).\n`);
					return 2;
				}
			} else if (a === "-o" || a === "--output") {
				outPath = actionArgs[++i];
				if (!outPath) {
					io.stderr.write(`${a} requires an output path.\n`);
					return 2;
				}
			} else if (a.startsWith("-")) {
				io.stderr.write(`Unknown option for sessions export: ${a}\n`);
				return 2;
			} else if (idPrefix === undefined) {
				idPrefix = a;
			} else {
				io.stderr.write(`Unexpected argument for sessions export: ${a}\n`);
				return 2;
			}
		}
		if (!idPrefix) {
			io.stderr.write("Usage: freehandts sessions export <session-id-prefix> [--html | --format html|md] [-o <path>]\n");
			return 2;
		}
		const found = findSession(idPrefix, io.homeDir);
		if (!found) {
			io.stderr.write(`No single session matches ${JSON.stringify(idPrefix)}.\n`);
			return 1;
		}
		const html = formatFlag !== undefined
			? formatFlag === "html"
			: htmlFlag || Boolean(outPath && /\.html?$/i.test(outPath));
		const text = html ? exportSessionHtml(found) : exportSessionMarkdown(found);
		if (outPath) {
			writeFileSync(outPath, text, "utf8");
			io.stdout.write(`Exported to ${outPath}\n`);
		} else {
			io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
		}
		return 0;
	}

	if (action === "rm" || action === "delete" || action === "follow") {
		const idPrefix = actionArgs.find((arg) => !arg.startsWith("-"));
		if (!idPrefix) {
			io.stderr.write(`Usage: freehandts sessions ${action} <session-id-prefix>\n`);
			return 2;
		}
		const found = findSession(idPrefix, io.homeDir);
		if (!found) {
			io.stderr.write(`No single session matches ${JSON.stringify(idPrefix)}.\n`);
			return 1;
		}
		if (action === "follow") {
			const argsAfterId = actionArgs.slice(1);
			const runIndex = argsAfterId.indexOf("--run");
			const afterIndex = argsAfterId.indexOf("--after");
			const runId = argsAfterId[runIndex + 1];
			const rawSequence = argsAfterId[afterIndex + 1];
			const sequence = rawSequence && /^\d+$/.test(rawSequence) ? Number(rawSequence) : NaN;
			if ((runIndex >= 0 || afterIndex >= 0) && (runIndex < 0 || afterIndex < 0 || !runId || !Number.isSafeInteger(sequence) || sequence < 0)) {
				io.stderr.write("To reconnect, pass both --run RUN_ID and --after SEQUENCE.\n");
				return 2;
			}
			let receivedText = false;
			try {
				for await (const frame of observeSession(found, runIndex >= 0 && runId ? { runId, sequence } : undefined, undefined, io.homeDir)) {
					if (argsAfterId.includes("--json")) io.stdout.write(JSON.stringify(frame) + "\n");
					else if (frame.kind === "event") {
						const e = frame.event;
						if (e["type"] === "text_delta" && typeof e["delta"] === "string") {
							io.stdout.write(e["delta"]);
							receivedText = true;
						}
						if (e["type"] === "turn_result" && isJsonObject(e["result"]) && typeof e["result"]["summary"] === "string") {
							if (e["result"]["status"] === "error") io.stderr.write("\n" + e["result"]["summary"] + "\n");
							else if (!receivedText) io.stdout.write(e["result"]["summary"]);
						}
						if (e["type"] === "tool_start" && isJsonObject(e["args"])) io.stderr.write(`\n$ ${String(e["args"]["command"] ?? e["name"])}\n`);
						if (e["type"] === "tool_end" && typeof e["result"] === "string") io.stderr.write(e["result"] + "\n");
					} else if (frame.kind === "gap") io.stderr.write("\nEarlier events are outside the live replay window.\n");
					else if (frame.kind === "interrupted") io.stderr.write("\nThe session owner disconnected before recording the end of this turn.\n");
					else io.stdout.write("\n");
				}
				return 0;
			} catch (error) {
				io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
				return 1;
			}
		}
		if (action === "delete") {
			try {
				const checkedTrace = checkWithinRoot(io.homeDir, traceDir(found));
				const trashed = await trashSession(found, io.homeDir);
				safeRemove(io.homeDir, trashed);
				safeRemove(io.homeDir, checkedTrace);
				io.stdout.write(`Deleted ${basename(found)}\n`);
				return 0;
			} catch (error) {
				io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
				return 1;
			}
		}
		try {
			const trashed = await trashSession(found, io.homeDir);
			io.stdout.write(`Moved ${basename(found)} to ${trashed}\n`);
			return 0;
		} catch (error) {
			io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}
	}

	let showAll = false;
	let limit = 30;
	for (let i = 0; i < actionArgs.length; i += 1) {
		const a = actionArgs[i]!;
		if (a === "--all") {
			showAll = true;
		} else if (a === "--limit" || a.startsWith("--limit=")) {
			const rawLimit = a === "--limit" ? actionArgs[++i] : a.slice("--limit=".length);
			const parsedLimit = rawLimit !== undefined && /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN;
			if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 0) {
				io.stderr.write(`Invalid --limit value: ${rawLimit ?? ""} (expected a non-negative integer).\n`);
				return 2;
			}
			limit = parsedLimit;
		} else if (a.startsWith("-")) {
			io.stderr.write(`Unknown option for sessions: ${a}\n`);
			return 2;
		} else {
			io.stderr.write(`Unexpected argument for sessions: ${a}\n`);
			return 2;
		}
	}

	const rows = allSessions(io.homeDir).filter((r) => showAll || resolve(r.cwd) === resolve(io.cwd));
	if (rows.length === 0) {
		io.stdout.write(showAll ? "No sessions yet.\n" : "No sessions here yet.\n");
		return 0;
	}
	for (const r of rows.slice(0, limit)) {
		const m = r.meta;
		const when = new Date(r.updated * 1000).toISOString().slice(0, 16).replace("T", " ");
		const calls = typeof m["model_calls"] === "number" ? m["model_calls"] : 0;
		const inM = ((typeof m["input_tokens"] === "number" ? m["input_tokens"] : 0) / 1e6).toFixed(2);
		const where = showAll ? `  ${r.cwd}` : "";
		io.stdout.write(`${r.id}  ${when}  ${String(calls).padStart(4)} calls  ${inM.padStart(6)}M in  ${(r.title || "(untitled)").slice(0, 60)}${where}\n`);
	}
	return 0;
}

function handleTraceCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdout" | "stderr" | "cwd" | "homeDir">>,
): number {
	let idArg: string | undefined;
	let reqArg: string | undefined;
	let outPath: string | undefined;
	let verify = false;
	for (let i = 0; i < args.length; i += 1) {
		const a = args[i]!;
		if (a === "--request" || a.startsWith("--request=")) {
			reqArg = a === "--request" ? args[++i] : a.slice("--request=".length);
			if (!reqArg) {
				io.stderr.write("--request requires a request number.\n");
				return 2;
			}
		} else if (a === "-o" || a === "--output") {
			outPath = args[++i];
			if (!outPath) {
				io.stderr.write(`${a} requires an output path.\n`);
				return 2;
			}
		} else if (a === "--verify") {
			verify = true;
		} else if (a.startsWith("-")) {
			io.stderr.write(`Unknown option for trace: ${a}\n`);
			return 2;
		} else if (idArg === undefined) {
			idArg = a;
		} else {
			io.stderr.write(`Unexpected argument for trace: ${a}\n`);
			return 2;
		}
	}
	let dir: string | null = null;
	if (idArg) {
		dir = findSession(idArg, io.homeDir);
	} else {
		const here = sessionsForCwd(io.cwd, { interactiveOnly: false, homeDir: io.homeDir });
		dir = here[0]?.path ?? null;
	}
	if (!dir) {
		io.stderr.write("No matching session found.\n");
		return 1;
	}
	const tDir = traceDir(dir);
	const reader = new TraceReader(tDir);
	if (reader.requests.size === 0) {
		io.stderr.write(`${basename(dir)} has no call trace.\n`);
		return 1;
	}
	if (reqArg !== undefined) {
		const reqNum = Number(reqArg);
		if (!Number.isSafeInteger(reqNum) || !reader.requests.has(reqNum)) {
			io.stderr.write(`No request ${reqArg} in trace.\n`);
			return 1;
		}
		const text = `${JSON.stringify(reader.body(reqNum), null, 1)}\n`;
		if (outPath) {
			writeFileSync(outPath, text, "utf8");
			io.stdout.write(`Request ${reqNum} written to ${outPath}\n`);
		} else {
			io.stdout.write(text);
		}
		return 0;
	}
	if (verify) {
		const bad: number[] = [];
		for (const n of reader.requests.keys()) {
			if (!reader.verify(n)) bad.push(n);
		}
		io.stdout.write(
			`${reader.requests.size - bad.length} of ${reader.requests.size} requests rebuild byte-for-byte${bad.length > 0 ? `; mismatches: ${bad.join(", ")}` : ""}\n`,
		);
		return bad.length > 0 ? 1 : 0;
	}
	io.stdout.write(`${basename(dir)} · ${reader.requests.size} requests · ${reader.edits.length} context edits\n`);
	for (const [n, rec] of reader.requests.entries()) {
		const resList = reader.responses.get(n) ?? [];
		const last = resList.at(-1);
		const ok = last && last["ok"] === true;
		io.stdout.write(`  #${n}  turn ${rec.turn}  items ${rec.itemHashes.length}  ${ok ? "ok" : "failed"}\n`);
	}
	return 0;
}

async function ensurePersistentMcpRunning(
	name: string,
	spec: McpServerSpec,
	homeDir: string,
	cliEntryPath?: string,
): Promise<string> {
	const endpoint = mcpEndpointAddress(name, spec, homeDir);
	if (await isMcpProxyAlive(endpoint, 1_500)) return endpoint;

	const lockPath = mcpEndpointLockPath(name, spec, homeDir);
	return await withFileLock(
		lockPath,
		async () => {
			if (await isMcpProxyAlive(endpoint, 1_500)) return endpoint;
			const entry = cliEntryPath ?? process.argv[1];
			if (!entry) {
				throw new McpError("cannot locate the FreeHandTS CLI entrypoint for persistent MCP daemon");
			}
			const child = spawn(process.execPath, [entry, "mcp", "_daemon", name], {
				env: { ...process.env, FREEHANDTS_HOME: homeDir },
				stdio: "ignore",
				detached: true,
			});
			let childExited = false;
			child.once("exit", () => {
				childExited = true;
			});
			child.unref();
			for (let i = 0; i < 120; i += 1) {
				await new Promise((r) => setTimeout(r, 50));
				if (await isMcpProxyAlive(endpoint, 1_000)) return endpoint;
				if (childExited) {
					if (await isMcpProxyAlive(endpoint, 1_000)) return endpoint;
					break;
				}
			}
			throw new McpError(`persistent MCP daemon for ${name} did not become ready`);
		},
		{ timeoutMs: 20_000 },
	);
}

function isSandboxMaskedSettingsFile(homeDir: string): boolean {
	const file = settingsPath(homeDir);
	try {
		const st = statSync(file);
		if (st.isCharacterDevice() || st.size === 0) return true;
	} catch (err) {
		const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
		if (code === "EACCES" || code === "EPERM") return true;
		return false;
	}
	try {
		readFileSync(file, "utf8");
		return false;
	} catch (err) {
		const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
		return code === "EACCES" || code === "EPERM";
	}
}

function readMcpSettings(homeDir: string, sessionDir: string | undefined, allowSessionFallback: boolean): MutableJsonObject {
	try {
		return readSettings(homeDir);
	} catch (err) {
		if (
			err instanceof SettingsError &&
			allowSessionFallback &&
			sessionDir &&
			hasPriorAcpMcpBinding(sessionDir) &&
			isSandboxMaskedSettingsFile(homeDir)
		) {
			return {};
		}
		throw err;
	}
}

async function handleMcpCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdin" | "stdout" | "stderr" | "homeDir">> & Pick<CliIo, "cliEntryPath">,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "_acp_worker") {
		return await runAcpMcpWorker(io.stdin, io.stdout, { exitOnStdinClose: io.stdin === process.stdin });
	}

	const sessionDir = process.env["FREEHANDTS_SESSION"];
	const sessionReadOp = action === "list" || action === "tools" || action === "call";
	let settings: MutableJsonObject;
	try {
		settings = readMcpSettings(io.homeDir, sessionDir, sessionReadOp);
	} catch (err) {
		if (err instanceof SettingsError) {
			io.stderr.write(`${err.message}\n`);
			return 2;
		}
		throw err;
	}
	const rawServers: JsonObject = isJsonObject(settings["mcp_servers"]) ? settings["mcp_servers"] : {};
	let known: Record<string, SessionMcpServerSpec> = configuredMcpServers(settings);
	if (sessionReadOp && sessionDir) {
		try {
			known = resolveSessionMcpServers(settings, sessionDir);
		} catch (err) {
			io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
			return 1;
		}
	}

	if (action === "list") {
		const entries = Object.entries(known);
		if (entries.length === 0) {
			io.stdout.write("No MCP servers. Add one with `freehandts mcp add NAME -- COMMAND [ARGS...]` or `--url URL`.\n");
			return 0;
		}
		for (const [name, spec] of entries) {
			const label = spec.acpSocket !== undefined ? "ACP session server" : describeMcpSpec(spec);
			io.stdout.write(`${name}  ${label}${spec.persistent ? " (persistent)" : ""}\n`);
		}
		return 0;
	}

	if (action === "add") {
		const serverName = args[1];
		if (!serverName || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(serverName)) {
			io.stderr.write("Server name must start with alphanumeric and contain only letters, digits, _, ., -.\n");
			return 2;
		}
		const dashDash = args.indexOf("--");
		const flagSlice = dashDash >= 0 ? args.slice(2, dashDash) : args.slice(2);
		const cmdSlice = dashDash >= 0 ? args.slice(dashDash + 1) : [];

		let url: string | undefined;
		let persistent = false;
		const envMap: Record<string, string> = {};
		const headerMap: Record<string, string> = {};

		for (let i = 0; i < flagSlice.length; i += 1) {
			const f = flagSlice[i]!;
			if (f === "--persistent") persistent = true;
			else if (f === "--url" && flagSlice[i + 1]) {
				url = flagSlice[i + 1]!;
				i += 1;
			} else if (f === "--env" && flagSlice[i + 1]) {
				const eq = flagSlice[i + 1]!.indexOf("=");
				if (eq <= 0) {
					io.stderr.write(`Invalid --env ${flagSlice[i + 1]} (expected NAME=VALUE)\n`);
					return 2;
				}
				envMap[flagSlice[i + 1]!.slice(0, eq)] = flagSlice[i + 1]!.slice(eq + 1);
				i += 1;
			} else if (f === "--header" && flagSlice[i + 1]) {
				const eq = flagSlice[i + 1]!.indexOf("=");
				if (eq <= 0) {
					io.stderr.write(`Invalid --header ${flagSlice[i + 1]} (expected NAME=VALUE)\n`);
					return 2;
				}
				headerMap[flagSlice[i + 1]!.slice(0, eq)] = flagSlice[i + 1]!.slice(eq + 1);
				i += 1;
			}
		}

		if (Boolean(url) === (cmdSlice.length > 0)) {
			io.stderr.write("Provide either `--url URL` or `-- COMMAND [ARGS...]`.\n");
			return 2;
		}
		const spec: JsonObject = url
			? { url, ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}) }
			: {
					command: cmdSlice[0]!,
					args: cmdSlice.slice(1),
					...(Object.keys(envMap).length > 0 ? { env: envMap } : {}),
					...(persistent ? { persistent: true } : {}),
				};
		configuredSandboxMode(io.homeDir);
		await saveSetting("mcp_servers", { ...rawServers, [serverName]: spec }, io.homeDir);
		io.stdout.write(`Added ${serverName}: ${describeMcpSpec(spec as unknown as McpServerSpec)}\n`);
		return 0;
	}

	if (action === "remove") {
		const serverName = args[1];
		if (!serverName || !(serverName in rawServers)) {
			io.stderr.write(`No MCP server named ${JSON.stringify(serverName ?? "")}.\n`);
			return 1;
		}
		const copy: MutableJsonObject = { ...rawServers };
		delete copy[serverName];
		await saveSetting("mcp_servers", copy, io.homeDir);
		io.stdout.write(`Removed ${serverName}.\n`);
		return 0;
	}

	const serverName = args[1];
	const spec = serverName ? known[serverName] : undefined;
	if (!serverName || !spec) {
		io.stderr.write(`No MCP server named ${JSON.stringify(serverName ?? "")}.\n`);
		return 2;
	}

	if (action === "_daemon") {
		if (spec.acpSocket !== undefined) {
			io.stderr.write(`No global persistent MCP server named ${JSON.stringify(serverName)}.\n`);
			return 2;
		}
		await servePersistentMcpDaemon(serverName, spec, { homeDir: io.homeDir });
		return 0;
	}

	const timeoutIdx = args.indexOf("--timeout");
	const parsedTimeoutMs = timeoutIdx >= 0 && args[timeoutIdx + 1] ? Number(args[timeoutIdx + 1]) * 1000 : 120_000;
	const timeoutMs = Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0 ? parsedTimeoutMs : 120_000;

	try {
		if (action === "tools") {
			const asJson = args.includes("--json");
			const toolFilter = args[2] && !args[2].startsWith("-") ? args[2] : undefined;
			let tools: JsonObject[];
			if (spec.acpSocket !== undefined) {
				tools = await listAcpMcpTools(serverName, spec, timeoutMs);
			} else if (spec.persistent && !spec.url) {
				const endpoint = await ensurePersistentMcpRunning(serverName, spec, io.homeDir, io.cliEntryPath);
				const reply = await callMcpProxyEndpoint(endpoint, { op: "tools" }, timeoutMs);
				tools = Array.isArray(reply["tools"]) ? reply["tools"].filter(isJsonObject) : [];
			} else {
				const client = new McpClient(spec, timeoutMs);
				await client.connect();
				try {
					tools = await client.listTools();
				} finally {
					await client.close();
				}
			}
			if (asJson) {
				io.stdout.write(`${JSON.stringify(tools, null, 1)}\n`);
				return 0;
			}
			if (toolFilter) {
				const found = tools.find((t) => t["name"] === toolFilter);
				if (!found) {
					io.stderr.write(`${serverName} has no tool ${JSON.stringify(toolFilter)}.\n`);
					return 1;
				}
				io.stdout.write(
					`${String(found["name"])}\n${String(found["description"] ?? "").trim()}\n\nInput schema:\n${JSON.stringify(found["inputSchema"] ?? {}, null, 1)}\n`,
				);
				return 0;
			}
			if (tools.length === 0) {
				io.stdout.write(`${serverName} offers no tools.\n`);
				return 0;
			}
			for (const t of tools) {
				const firstLine = (String(t["description"] ?? "").trim().split(/\r?\n/, 1)[0] ?? "").slice(0, 160);
				io.stdout.write(`${String(t["name"])}  ${firstLine}\n`);
			}
			return 0;
		}

		if (action === "call") {
			const toolName = args[2];
			if (!toolName) {
				io.stderr.write("Usage: freehandts mcp call <server> <tool> ['{\"k\":\"v\"}']\n");
				return 2;
			}
			const rawJsonArg = args[3] && !args[3].startsWith("--") ? args[3] : "{}";
			const jsonText = rawJsonArg === "-" ? await readAllStream(io.stdin) : rawJsonArg;
			let parsedArgs: unknown;
			try {
				parsedArgs = JSON.parse(jsonText || "{}");
			} catch (err) {
				io.stderr.write(`Arguments are not valid JSON (${err instanceof Error ? err.message : String(err)}).\n`);
				return 2;
			}
			if (!isJsonObject(parsedArgs)) {
				io.stderr.write("Arguments must be a JSON object.\n");
				return 2;
			}

			let result: JsonObject;
			if (spec.acpSocket !== undefined) {
				result = await callAcpMcpTool(serverName, spec, toolName, parsedArgs, timeoutMs);
			} else if (spec.persistent && !spec.url) {
				const endpoint = await ensurePersistentMcpRunning(serverName, spec, io.homeDir, io.cliEntryPath);
				const reply = await callMcpProxyEndpoint(
					endpoint,
					{ op: "call", tool: toolName, arguments: parsedArgs },
					timeoutMs,
				);
				result = isJsonObject(reply["result"]) ? reply["result"] : {};
			} else {
				const client = new McpClient(spec, timeoutMs);
				await client.connect();
				try {
					result = await client.callTool(toolName, parsedArgs);
				} finally {
					await client.close();
				}
			}
			io.stdout.write(`${formatMcpToolResultText(result)}\n`);
			return result["isError"] === true ? 1 : 0;
		}
	} catch (err) {
		io.stderr.write(`${serverName}: ${err instanceof McpError || err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	}

	io.stderr.write(`Unknown mcp subcommand: ${action}\n`);
	return 2;
}

export function redactProxyDisplay(value: string): string {
	const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(value);
	const start = scheme ? scheme[0].length : 0;
	const at = value.lastIndexOf("@");
	return at >= start ? `${value.slice(0, start)}***${value.slice(at)}` : value;
}

function handleDoctorCommand(io: Required<Pick<CliIo, "stdout" | "cwd" | "homeDir">>, requestedMode?: SandboxMode): number {
	let ok = true;
	const row = (passed: boolean | null, label: string, detail: string) => {
		if (passed === false) ok = false;
		const mark = passed === true ? "✓" : passed === null ? "!" : "✗";
		io.stdout.write(`  ${mark} ${label.padEnd(16)} ${detail}\n`);
	};

	io.stdout.write(`freehandts ${CORE_VERSION} doctor (${process.platform}, Node ${process.version})\n`);

	const gitBin = whichBinary("git");
	if (gitBin) {
		const ver = execFileSync(gitBin, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
		row(true, "git", ver);
	} else {
		row(null, "git", "not found (/undo snapshots disabled)");
	}

	const mode = requestedMode ?? configuredSandboxMode(io.homeDir, { initialize: false });
	if (mode === "docker") {
		const docker = whichBinary("docker");
		row(Boolean(docker), "sandbox", docker ? `docker — CLI installed at ${docker}` : "docker — Docker CLI not found on PATH");
	} else {
		const { bin } = resolveShellBinary();
		const shell = isAbsolute(bin) ? bin : whichBinary(bin);
		row(Boolean(shell), "shell", shell ?? `${bin} not found on PATH`);
		if (mode === "host") {
			row(Boolean(shell), "sandbox", "host — current user permissions");
		} else {
			const sandbox = nativeSandbox();
			row(sandbox !== null, "sandbox", sandbox === "seatbelt" ? "native — macOS Seatbelt (/usr/bin/sandbox-exec)" :
				sandbox === "bubblewrap" ? "native — Linux Bubblewrap (bwrap)" : "native unavailable (choose --sandbox docker or --sandbox host)");
		}
	}

	const cfg = newSessionConfig(io.cwd, { interactive: true, homeDir: io.homeDir });
	const prob = credentialsProblem(cfg, io.homeDir);
	row(prob === null, "credentials", prob === null ? "configured" : "not configured (run `freehandts login` or set API key)");

	for (const fname of ["auth.json", "web.json"]) {
		const fp = join(io.homeDir, fname);
		if (existsSync(fp) && process.platform !== "win32") {
			const mode = statSync(fp).mode & 0o777;
			const safe = (mode & 0o077) === 0;
			row(safe, fname, `mode 0o${mode.toString(8)}${safe ? "" : ` (too open; run chmod 600 ${fp})`}`);
		}
	}

	const proxyKeys = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"] as const;
	const proxies: string[] = [];
	for (const key of proxyKeys) {
		const val = process.env[key] || process.env[key.toLowerCase()];
		if (val) proxies.push(`${key}=${redactProxyDisplay(val)}`);
	}
	row(true, "proxy", proxies.length > 0 ? proxies.join(", ") : "none");

	const sizes: Record<string, number> = {
		sessions: dirBytes(join(io.homeDir, "sessions")),
		trace: dirBytes(join(io.homeDir, "trace")),
		snapshots: dirBytes(join(io.homeDir, "snapshots")),
		trash: dirBytes(join(io.homeDir, "trash")),
	};
	const total = Object.values(sizes).reduce((a, b) => a + b, 0);
	const nonZero = Object.entries(sizes)
		.filter(([, v]) => v > 0)
		.map(([k, v]) => `${k} ${formatBytes(v)}`)
		.join(", ");
	row(total > 1_000_000_000 ? null : true, "disk", nonZero ? `${formatBytes(total)} (${nonZero})` : "0 B (empty)");
	return ok ? 0 : 1;
}

function checkConnectionSettings(settings: JsonObject, service: string | undefined, overrides: JsonObject): JsonObject {
	const profiles = settings["connections"];
	if (service?.startsWith("conn:")) return planActivateConnection(settings, service.slice(5)).nextSettings;
	const active = settings["active_connection"];
	const selected = typeof active === "string" && isJsonObject(profiles) && Object.hasOwn(profiles, active)
		? planActivateConnection(settings, active).nextSettings : settings;
	if (!service) return selected;

	function savedMatch(matches: (config: JsonObject) => boolean): JsonObject | undefined {
		if (matches(selected)) return selected;
		const ids = Object.entries(isJsonObject(profiles) ? profiles : {})
			.filter(([, entry]) => isJsonObject(entry) && isJsonObject(entry["config"]) && matches(entry["config"]))
			.map(([id]) => id);
		if (ids.length > 1) throw new SettingsError(`Choose a saved connection: ${ids.map((id) => `conn:${id}`).join(", ")}.`);
		return ids[0] ? planActivateConnection(settings, ids[0]).nextSettings : undefined;
	}

	let profile: JsonObject;
	if (isCloudService(service)) {
		const spec = CLOUD_PRESETS[service];
		const base = typeof overrides["api_base"] === "string" ? overrides["api_base"].replace(/\/+$/, "") : null;
		const endpoint = base ? cloudEndpoint(base, spec.provider) : null;
		if ((base && endpoint?.service !== service) || (overrides["provider"] && overrides["provider"] !== spec.provider)) {
			throw new SettingsError(`Choose a valid ${spec.label} endpoint and protocol.`);
		}
		const saved = savedMatch((config) => {
			const url = config["api_base"];
			return !gatewaySetting(config) && typeof url === "string" && (!base || base === url.replace(/\/+$/, "")) &&
				config["provider"] === spec.provider && cloudEndpoint(url, spec.provider)?.service === service;
		});
		if (saved) return saved;
		const model = typeof overrides["model"] === "string" ? overrides["model"] : undefined;
		if (spec.place === "resource" && (!endpoint || !model)) {
			throw new SettingsError(`Use fht login ${service} first, or pass --api-base and --model with your deployment name.`);
		}
		profile = endpoint ? {
			provider: spec.provider, api_base: base, api_key_env: endpoint.keyName,
			auth: spec.key ? "api_key" : "google", model: model ?? spec.model,
		} : cloudConnection(service, model ? { model } : {}, process.env).config;
	} else {
		if (service === "copilot") {
			profile = COPILOT_CONNECTION;
		} else {
			const preset = Object.hasOwn(SERVICES, service) ? SERVICES[service] : undefined;
			if (!preset) throw new SettingsError(`Unknown service ${JSON.stringify(service)}. Known: copilot, ${Object.keys(LOGIN_SERVICES).join(", ")}.`);
			profile = {
				provider: preset.provider, api_base: preset.api_base ?? getProvider(preset.provider).defaultApiBase,
				api_key_env: preset.api_key_env, auth: "api_key", ...(preset.model ? { model: preset.model } : {}),
			};
		}
		const saved = savedMatch((config) => sameConnectionService(config, profile));
		if (saved) return saved;
	}

	const ephemeral = { ...settings };
	applyProfileToTopLevel(ephemeral, profile);
	delete ephemeral["active_connection"];
	return ephemeral;
}

async function handleCheckCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdout" | "stderr" | "cwd" | "homeDir">> & Pick<CliIo, "providerFactory">,
	rootOverrides: JsonObject,
	rootSandbox?: SandboxMode,
): Promise<number> {
	let service: string | undefined;
	let sandbox = rootSandbox;
	const subOverrides: MutableJsonObject = {};
	for (let i = 0; i < args.length; i += 1) {
		const a = args[i]!;
		if (a === "-h" || a === "--help") {
			io.stdout.write(
				[
					`freehandts ${CORE_VERSION} check`,
					"",
					"Usage:",
					"  freehandts check [service|conn:ID] [--provider NAME] [--api-base URL] [--api-key-env VAR] [--model SLUG] [--effort LEVEL] [--sandbox MODE]",
					"",
					"Runs a bounded live provider diagnostic in an isolated temporary directory without modifying the current worktree.",
					"Note: this sends live model requests to your configured provider and may incur API costs or plan usage.",
					"",
				].join("\n"),
			);
			return 0;
		}
		if (a === "--provider") {
			const next = args[++i];
			if (!next || !isProviderName(next)) {
				io.stderr.write("--provider must be openai-responses, anthropic, gemini, openai-chat, or copilot\n");
				return 2;
			}
			subOverrides["provider"] = next;
		} else if (a === "--api-base") {
			const next = args[++i];
			if (!next) {
				io.stderr.write("--api-base requires a URL\n");
				return 2;
			}
			subOverrides["api_base"] = next;
		} else if (a === "--api-key-env") {
			const next = args[++i];
			if (!next) {
				io.stderr.write("--api-key-env requires a variable name\n");
				return 2;
			}
			subOverrides["api_key_env"] = next;
		} else if (a === "--model") {
			const next = args[++i];
			if (!next) {
				io.stderr.write("--model requires a model slug\n");
				return 2;
			}
			subOverrides["model"] = next;
		} else if (a === "--effort") {
			const next = args[++i];
			const allowed: readonly string[] = ["none", "off", "on", "low", "medium", "high", "xhigh", "max"];
			if (!next || !allowed.includes(next.toLowerCase())) {
				io.stderr.write(`--effort must be one of: ${allowed.join(", ")}\n`);
				return 2;
			}
			subOverrides["reasoning_effort"] = next.toLowerCase();
		} else if (a === "--sandbox") {
			const next = args[++i];
			if (next !== "native" && next !== "host" && next !== "docker") {
				io.stderr.write("--sandbox must be one of: native, host, docker\n");
				return 2;
			}
			sandbox = next;
		} else if (a.startsWith("-")) {
			io.stderr.write(`Unknown option for check: ${a}\n`);
			return 2;
		} else if (service === undefined) {
			service = a;
		} else {
			io.stderr.write(`Unexpected argument for check: ${a}\n`);
			return 2;
		}
	}

	const overrides = { ...rootOverrides, ...subOverrides };
	let cfg: MutableJsonObject;
	let connection: AgentConfig;
	try {
		const provider = overrides["provider"];
		const target = service ?? (provider === "copilot" ? "copilot" : undefined);
		const settings = checkConnectionSettings(readSettings(io.homeDir), target, overrides);
		if (target && provider && provider !== settings["provider"] && (provider === "copilot" || settings["provider"] === "copilot")) {
			throw new SettingsError(`The selected connection and --provider ${provider} use different providers.`);
		}
		cfg = newSessionConfig(io.cwd, { interactive: false, overrides, homeDir: io.homeDir, settings });
		connection = parseAgentConfig(cfg);
		if (connection.provider === "copilot" && overrides["api_key_env"] && overrides["api_key_env"] !== COPILOT_CONNECTION.api_key_env) {
			throw new SettingsError("GitHub Copilot uses the SDK account. Omit --api-key-env to use its configured credentials.");
		}
		validateCredentialTarget(connection);
	} catch (error) {
		io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}
	const provName = connection.provider;
	const apiBase = connection.api_base || getProvider(provName).defaultApiBase;
	const store = new AuthStore(io.homeDir);
	const useChatGpt = planSignsConfig(connection, store);
	const acct = useChatGpt ? store.activeAccount() : null;

	if (!io.providerFactory) {
		const prob = credentialsProblem(cfg, io.homeDir);
		if (prob) {
			io.stderr.write(`${prob}\n`);
			return 1;
		}
	}

	let ok = true;
	const report = (passed: boolean, text: string) => {
		ok = ok && passed;
		io.stdout.write(`  ${passed ? "✓" : "✗"} ${text}\n`);
	};

	if (provName === "copilot") {
		io.stdout.write(`freehandts ${CORE_VERSION} check: GitHub Copilot SDK\n`);
		io.stdout.write("  Cost notice: these model requests count toward usage on your GitHub Copilot account.\n");
	} else if (useChatGpt && acct) {
		io.stdout.write(`freehandts ${CORE_VERSION} check: Sign in with ChatGPT as ${acct.email ?? acct.subject}\n`);
		io.stdout.write(`  Using ChatGPT plan · Manage usage: ${USAGE_URL}\n`);
		io.stdout.write("  Cost notice: this sends live model requests on your ChatGPT plan (counts toward plan usage).\n");
	} else {
		io.stdout.write(`freehandts ${CORE_VERSION} check: ${provName} at ${apiBase}\n`);
		io.stdout.write("  Cost notice: this sends live model requests to your configured provider and may incur API costs.\n");
	}

	let listedSlugs: string[] = [];
	const route = cloudEndpoint(apiBase, provName);
	if (route && !hasCloudModelCatalog(route.service)) {
		io.stdout.write(`  · ${cloudCatalogMessage(route.spec.label)}\n`);
	} else if (!io.providerFactory && apiBase) {
		let token: string | null = null;
		try {
			token = (await resolveConnectionCredentials(connection, store, { signal: AbortSignal.timeout(5_000) })).token;
			const models = await probeRemoteModels({ token, apiBase, provider: provName, homeDir: io.homeDir, timeoutMs: 5_000 });
			listedSlugs = models.map((m) => m.slug).filter(Boolean);
			if (listedSlugs.length > 0) {
				report(true, `${listedSlugs.length} models listed (sample: ${listedSlugs.slice(0, 6).join(", ")})`);
			} else {
				io.stdout.write("  · model list returned 0 models\n");
			}
		} catch (err) {
			io.stdout.write(`  · model list skipped (${safeProbeError(err, [token])})\n`);
		}
	}

	const model = (typeof cfg["model"] === "string" && cfg["model"]) || listedSlugs[0] || "";
	if (!model) {
		io.stderr.write("Pass --model MODEL (none configured and model list returned none).\n");
		return 1;
	}
	const requestedEffort = typeof overrides["reasoning_effort"] === "string" ? overrides["reasoning_effort"] : "low";
	const offeredEfforts = modelEfforts({ ...cfg, model }, model, io.homeDir);
	const effort = fitEffort(
		normalizeEffortInput(requestedEffort, offeredEfforts) ?? (typeof cfg["reasoning_effort"] === "string" ? cfg["reasoning_effort"] : "low"),
		offeredEfforts,
	);
	io.stdout.write(`  model for the run: ${model} (reasoning effort ${effort}, max 4 turns, isolated temp workspace)\n`);

	const expectedCommand = "echo freehandts-check && cat check_token.txt";
	const token = `check-${randomBytes(6).toString("hex")}`;
	const checkTask =
		`This is a connectivity check of the FreeHandTS harness. Call the bash tool with command ` +
		`'${expectedCommand}' right now, then reply with its output.`;

	const tempRoot = mkdtempSync(join(tmpdir(), "freehandts-check-"));
	const sdir = join(tempRoot, "session");
	const work = join(tempRoot, "work");
	const streamEvents = new Map<string, number>();
	const observedToolOutputs: string[] = [];
	const disallowedTools: string[] = [];
	const recordDisallowed = (label: string) => {
		if (!disallowedTools.includes(label)) disallowedTools.push(label);
	};
	let validDiagnosticCalls = 0;
	let rc = 1;
	let meta: {
		status: string;
		finish_summary: string | null;
		model_calls: number;
		bash_calls: number;
		input_tokens: number;
		cached_tokens: number;
		output_tokens: number;
	} = {
		status: "error",
		finish_summary: null,
		model_calls: 0,
		bash_calls: 0,
		input_tokens: 0,
		cached_tokens: 0,
		output_tokens: 0,
	};
	let transcriptOutputs: string[] = [];

	try {
		mkdirSync(sdir, { recursive: true });
		mkdirSync(work, { recursive: true });
		writeFileSync(join(work, "check_token.txt"), `${token}\n`, "utf8");
		writeFileSync(join(sdir, "prompt.md"), VERBATIM_PROMPT, "utf8");

		const sandboxMode = sandbox ?? configuredSandboxMode(io.homeDir, { initialize: false });
		const sandboxCfg = { mode: sandboxMode, boundWorkdir: work, homeDir: io.homeDir };
		const ctx = buildContextBlock(work, {
			project: false,
			homeDir: io.homeDir,
			mcpNames: [],
			sandbox: sandboxCfg,
		});
		writeFileSync(join(sdir, "task.md"), `${ctx}${checkTask}\n`, "utf8");

		const runCfg: MutableJsonObject = {
			...cfg,
			model,
			reasoning_effort: effort,
			workdir: work,
			max_turns: 4,
			request_max_retries: 1,
			stream_max_retries: 1,
			unbounded_connection_retries: false,
			compaction: { enabled: false },
		};
		writeFileSync(join(sdir, "config.json"), `${JSON.stringify(runCfg, null, 1)}\n`, "utf8");

		const executor = createBashExecutor(sandboxCfg);
		const agent = new Agent({
			sessionDir: sdir,
			homeDir: io.homeDir,
			bashExecutor: executor,
			logToStderr: false,
			steerable: false,
			...(io.providerFactory ? { providerFactory: io.providerFactory } : {}),
		});
		agent.loadConfig();
		agent.preBashHook = (cmd: string) => {
			if (cmd.trim() !== expectedCommand) {
				recordDisallowed(`bash: ${cmd.trim() || "(empty)"}`);
				return `only '${expectedCommand}' is allowed during fht check`;
			}
			return null;
		};
		agent.observer = (ev: ObserverEvent) => {
			if (ev.kind === "stream") {
				streamEvents.set(ev.event.kind, (streamEvents.get(ev.event.kind) ?? 0) + 1);
			} else if (ev.kind === "tool_start") {
				if (ev.name !== "bash") {
					recordDisallowed(ev.name);
				} else {
					const cmd = typeof ev.args["command"] === "string" ? ev.args["command"].trim() : "";
					if (cmd !== expectedCommand) {
						recordDisallowed(`bash: ${cmd || "(missing command)"}`);
					} else {
						validDiagnosticCalls += 1;
					}
				}
			} else if (ev.kind === "tool_end" && ev.name === "bash") {
				observedToolOutputs.push(ev.result);
			}
		};

		const interrupt = () => agent.cancel();
		process.on("SIGINT", interrupt);
		process.on("SIGTERM", interrupt);
		try {
			rc = await agent.runHeadless();
		} catch (error) {
			if (error instanceof CancelledError) {
				io.stderr.write("Check cancelled.\n");
				return 130;
			}
			throw error;
		} finally {
			process.off("SIGINT", interrupt);
			process.off("SIGTERM", interrupt);
		}

		meta = {
			status: agent.meta.status,
			finish_summary: agent.meta.finish_summary,
			model_calls: agent.meta.model_calls,
			bash_calls: agent.meta.bash_calls,
			input_tokens: agent.meta.input_tokens,
			cached_tokens: agent.meta.cached_tokens,
			output_tokens: agent.meta.output_tokens,
		};
		const rawItems = readTranscriptItems(sdir);
		const normalized = (() => {
			try {
				return convertTranscript(rawItems, provName, "openai-responses");
			} catch {
				return rawItems;
			}
		})();
		for (const item of normalized) {
			if (item["type"] !== "function_call") continue;
			const name = typeof item["name"] === "string" ? item["name"] : "(unknown)";
			if (name !== "bash") {
				recordDisallowed(name);
				continue;
			}
			let parsedArgs: unknown;
			try {
				parsedArgs = JSON.parse(String(item["arguments"] ?? "{}"));
			} catch {
				recordDisallowed("bash: (invalid arguments)");
				continue;
			}
			const cmd = isJsonObject(parsedArgs) && typeof parsedArgs["command"] === "string" ? parsedArgs["command"].trim() : "";
			if (cmd !== expectedCommand) {
				recordDisallowed(`bash: ${cmd || "(missing command)"}`);
			}
		}
		transcriptOutputs = normalized
			.filter((item) => item["type"] === "function_call_output" && typeof item["output"] === "string")
			.map((item) => String(item["output"]));
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}

	const done = rc === 0 && (meta.status === "done" || meta.status === "replied");
	const summary = (meta.finish_summary ?? "").trim();
	report(
		done,
		`agent run: status ${meta.status} after ${meta.model_calls} model calls` +
			(done || !summary ? "" : ` — ${summary.slice(0, 400)}`),
	);
	const completedResponses = streamEvents.get("response.completed") ?? 0;
	const totalStreamEvents = [...streamEvents.values()].reduce((a, b) => a + b, 0);
	report(
		completedResponses >= 1 || (done && meta.model_calls >= 1),
		completedResponses >= 1
			? `streaming: ${completedResponses} completed responses, ${totalStreamEvents} events`
			: `provider responses: ${meta.model_calls} model calls`,
	);
	const guardPassed = disallowedTools.length === 0;
	if (!guardPassed) {
		report(false, `diagnostic tool guard: rejected unexpected tool call (${disallowedTools.join(", ").slice(0, 240)})`);
	}
	const allOutputs = [...observedToolOutputs, ...transcriptOutputs];
	const toolMatched =
		guardPassed &&
		meta.bash_calls >= 1 &&
		validDiagnosticCalls >= 1 &&
		allOutputs.some((output) => output.includes("freehandts-check") && output.includes(token));
	report(toolMatched, "function tool call (bash) accepted and executed in isolated workspace");
	const tokenEchoed = summary.includes(token);
	const followUpPassed = done && guardPassed && meta.model_calls >= 2 && tokenEchoed;
	report(
		followUpPassed,
		tokenEchoed
			? `follow-up turn after tool result echoed check token (${meta.model_calls} model calls)`
			: `follow-up turn after tool result did not echo the check token (${meta.model_calls} model calls)`,
	);
	io.stdout.write(
		`  tokens: input ${meta.input_tokens.toLocaleString("en-US")} (cached ${meta.cached_tokens.toLocaleString("en-US")}), output ${meta.output_tokens.toLocaleString("en-US")}\n`,
	);
	io.stdout.write(ok && rc === 0 ? "All checks passed.\n" : "Some checks failed.\n");
	return ok && rc === 0 ? 0 : 1;
}

function handleGcCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdout" | "homeDir">> & Pick<CliIo, "removePathImpl">,
): number {
	const dry = args.includes("--dry-run");
	const daysIdx = args.indexOf("--days");
	const days = daysIdx >= 0 && args[daysIdx + 1] ? Number(args[daysIdx + 1]) : 30;
	const cutoffMs = Date.now() - Math.max(0, days) * 86_400_000;
	const removeFn = io.removePathImpl ?? safeRemove;
	let freed = 0;
	let failures = 0;
	const actions: string[] = [];

	const removePath = (p: string, label: string): boolean => {
		let checked: string;
		try {
			checked = checkWithinRoot(io.homeDir, p);
		} catch (err) {
			if (err instanceof OutsideRootError || err instanceof Error) {
				actions.push(`  skipped ${label}: it is reached through a link or is not under ${io.homeDir}`);
				return false;
			}
			throw err;
		}
		const st = lstatSync(checked, { throwIfNoEntry: false });
		if (!st) return false;
		const size = st.isSymbolicLink() ? 0 : dirBytes(checked);
		if (dry) {
			freed += size;
			actions.push(`  would remove ${label} (${formatBytes(size)})`);
			return true;
		}
		try {
			removeFn(io.homeDir, checked);
			freed += size;
			actions.push(`  removed ${label} (${formatBytes(size)})`);
			return true;
		} catch (err) {
			failures += 1;
			actions.push(`  could not remove ${label}: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}
	};

	// 1. Trash entries older than --days
	const trashDir = join(io.homeDir, "trash");
	const expiredTrash = new Set<string>();
	const initialTrashStat = lstatSync(trashDir, { throwIfNoEntry: false });
	if (initialTrashStat?.isDirectory() && !initialTrashStat.isSymbolicLink()) {
		for (const name of readdirSync(trashDir).sort()) {
			const full = join(trashDir, name);
			try {
				const fullStat = lstatSync(full);
				const markerStat = fullStat.isDirectory() && !fullStat.isSymbolicLink()
					? lstatSync(join(full, TRASHED_AT), { throwIfNoEntry: false })
					: undefined;
				const trashedAtMs =
					markerStat && !markerStat.isSymbolicLink() ? markerStat.mtimeMs : fullStat.mtimeMs;
				if (trashedAtMs < cutoffMs) {
					if (removePath(full, `trash/${name}`)) {
						expiredTrash.add(name);
					}
				}
			} catch {
				continue;
			}
		}
	}

	// 2. Orphaned traces (session deleted)
	const sRoot = sessionsRootDir(io.homeDir);
	const sessionsDirExists = existsSync(sRoot) && statSync(sRoot).isDirectory();
	const knownIds = new Set<string>(
		sessionsDirExists
			? readdirSync(sRoot).filter((name) => {
					try {
						return statSync(join(sRoot, name)).isDirectory();
					} catch {
						return false;
					}
				})
			: [],
	);
	const trashRootStat = lstatSync(trashDir, { throwIfNoEntry: false });
	if (trashRootStat?.isDirectory() && !trashRootStat.isSymbolicLink()) {
		for (const name of readdirSync(trashDir)) {
			if (expiredTrash.has(name)) continue;
			const full = join(trashDir, name);
			try {
				const fullStat = lstatSync(full);
				if (fullStat.isSymbolicLink() || !fullStat.isDirectory()) continue;
				knownIds.add(name);
				// A collision suffix can outlive the metadata.
				knownIds.add(name.replace(/-\d{10,}$/, ""));
				const infoPath = join(full, "session.json");
				const infoStat = lstatSync(infoPath, { throwIfNoEntry: false });
				if (infoStat?.isFile() && !infoStat.isSymbolicLink()) {
					const info: unknown = JSON.parse(readFileSync(infoPath, "utf8"));
					if (isJsonObject(info) && typeof info["id"] === "string") knownIds.add(info["id"]);
				}
			} catch {
				// Keep the directory IDs even if metadata cannot be read.
			}
		}
	}
	const traceRoot = join(io.homeDir, "trace");
	const traceRootStat = lstatSync(traceRoot, { throwIfNoEntry: false });
	if (traceRootStat?.isDirectory() && !traceRootStat.isSymbolicLink()) {
		for (const name of readdirSync(traceRoot).sort()) {
			const full = join(traceRoot, name);
			try {
				const fullStat = lstatSync(full);
				if ((fullStat.isSymbolicLink() || fullStat.isDirectory()) && !knownIds.has(name)) {
					removePath(full, `trace/${name} (orphaned)`);
				}
			} catch {
				continue;
			}
		}
	}

	// 3. Large tool outputs in sessions older than --days
	if (sessionsDirExists) {
		for (const name of readdirSync(sRoot).sort()) {
			const entry = join(sRoot, name);
			try {
				const entryStat = lstatSync(entry);
				if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
				const outDir = join(entry, "log", "outputs");
				if (!existsSync(outDir)) continue;
				const metaPath = join(entry, ".state", "meta.json");
				const metaStat = lstatSync(metaPath, { throwIfNoEntry: false });
				const mtimeMs =
					metaStat?.isFile() && !metaStat.isSymbolicLink() ? metaStat.mtimeMs : entryStat.mtimeMs;
				if (mtimeMs < cutoffMs && (lstatSync(outDir).isSymbolicLink() || readdirSync(outDir).length > 0)) {
					removePath(outDir, `sessions/${name}/log/outputs`);
				}
			} catch {
				continue;
			}
		}
	}

	// 4. Stale snapshot repos (workdir gone) + git gc --auto on active ones
	const snapsRoot = join(io.homeDir, "snapshots");
	const snapsRootStat = lstatSync(snapsRoot, { throwIfNoEntry: false });
	if (snapsRootStat?.isDirectory() && !snapsRootStat.isSymbolicLink()) {
		const gitBin = !dry ? whichBinary("git") : null;
		for (const name of readdirSync(snapsRoot).sort()) {
			const repo = join(snapsRoot, name);
			try {
				const repoStat = lstatSync(repo);
				if (repoStat.isSymbolicLink() || !repoStat.isDirectory()) continue;
				const wf = join(repo, "workdir");
				const wfStat = lstatSync(wf, { throwIfNoEntry: false });
				if (wfStat?.isFile() && !wfStat.isSymbolicLink()) {
					const target = readFileSync(wf, "utf8").trim();
					if (!existsSync(target)) {
						if (repoStat.mtimeMs < cutoffMs) removePath(repo, `snapshots/${name} (missing workdir)`);
						continue;
					}
				}
				if (!dry && gitBin && existsSync(join(repo, "HEAD"))) {
					try {
						execFileSync(gitBin, [`--git-dir=${repo}`, "gc", "--auto", "--quiet"], {
							stdio: "ignore",
							timeout: 60_000,
						});
					} catch {
						// Ignore errors if git fails or times out.
					}
				}
			} catch {
				continue;
			}
		}
	}

	// 5. Rotated web.log.*
	if (existsSync(io.homeDir) && statSync(io.homeDir).isDirectory()) {
		for (const name of readdirSync(io.homeDir).sort()) {
			if (name.startsWith("web.log.")) {
				removePath(join(io.homeDir, name), name);
			}
		}
	}

	if (actions.length > 0) {
		io.stdout.write(`${actions.join("\n")}\n${dry ? "Would free" : "Freed"} ${formatBytes(freed)}.\n`);
	} else {
		io.stdout.write(`Nothing to clean (threshold: ${days} days).\n`);
	}
	return failures > 0 ? 1 : 0;
}

interface WebServerModule {
	startWebServer(options: {
		readonly port?: number;
		readonly host?: string;
		readonly projectDir?: string;
		readonly appVersion?: string;
	}): Promise<{
		readonly port: number;
		readonly host: string;
		readonly baseUrl: string;
		readonly launchUrl: string;
		readonly close: () => Promise<void>;
	}>;
}

async function handleWebCommand(
	subArgs: readonly string[],
	io: { stdout: Writable; stderr: Writable; cwd: string; homeDir: string },
): Promise<number> {
	let explicitPort: number | undefined;
	let host = "127.0.0.1";
	let noOpen = false;
	let projectDir: string | undefined;

	for (let i = 0; i < subArgs.length; i += 1) {
		const arg = subArgs[i]!;
		if (arg === "-h" || arg === "--help") {
			io.stdout.write(
				[
					`freehandts web (${CORE_VERSION})`,
					"",
					"Usage:",
					"  freehandts web [dir] [--port N] [--host ADDR] [--no-open]",
					"",
					"Options:",
					"  -p, --port <N>     Port to bind (default: 4173, falls back to an available port)",
					"  --host <ADDR>      Host address to bind (default: 127.0.0.1)",
					"  --no-open          Do not automatically open the browser",
					"  -h, --help         Show this help",
					"",
				].join("\n"),
			);
			return 0;
		}
		if (arg === "--no-open") {
			noOpen = true;
			continue;
		}
		if (arg === "--port" || arg === "-p") {
			const raw = subArgs[++i];
			const parsed = Number(raw);
			if (!raw || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
				io.stderr.write(`Invalid --port value: ${raw ?? ""}\n`);
				return 2;
			}
			explicitPort = parsed;
			continue;
		}
		if (arg === "--host") {
			const raw = subArgs[++i];
			if (!raw) {
				io.stderr.write("Missing value for --host.\n");
				return 2;
			}
			host = raw.trim();
			continue;
		}
		if (arg.startsWith("-")) {
			io.stderr.write(`Unknown option for web: ${arg}\n`);
			return 2;
		}
		if (projectDir !== undefined) {
			io.stderr.write(`Unexpected extra argument: ${arg}\n`);
			return 2;
		}
		projectDir = resolve(io.cwd, arg);
	}

	const cliDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		resolve(cliDir, "web/web-server.mjs"),
		resolve(cliDir, "../web/web-server.mjs"),
		resolve(cliDir, "../../desktop/dist/web-server.js"),
		resolve(cliDir, "../../../../dist/web-server.js"),
	];
	const serverEntry = candidates.find((candidate) => existsSync(candidate));
	if (!serverEntry) {
		io.stderr.write("Web UI assets were not found in this installation. Run `npm run build` first or install the desktop package.\n");
		return 1;
	}

	const prevHome = process.env["FREEHANDTS_HOME"];
	process.env["FREEHANDTS_HOME"] = io.homeDir;
	try {
		const mod = (await import(pathToFileURL(serverEntry).href)) as WebServerModule;
		const targetProject = projectDir ?? io.cwd;
		let running;
		try {
			running = await mod.startWebServer({
				port: explicitPort ?? 4173,
				host,
				projectDir: targetProject,
				appVersion: CORE_VERSION,
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (explicitPort === undefined && code === "EADDRINUSE") {
				running = await mod.startWebServer({
					port: 0,
					host,
					projectDir: targetProject,
					appVersion: CORE_VERSION,
				});
			} else {
				throw error;
			}
		}

		let stopping = false;
		let resolveStop!: () => void;
		const stopped = new Promise<void>((resolvePromise) => {
			resolveStop = resolvePromise;
		});
		const shutdown = () => {
			if (stopping) return;
			stopping = true;
			process.off("SIGINT", shutdown);
			process.off("SIGTERM", shutdown);
			void running.close().finally(resolveStop);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);

		io.stdout.write(`FreeHandTS Web running at ${running.baseUrl}\n`);
		io.stdout.write(`Open: ${running.launchUrl}\n`);
		io.stdout.write("Press Ctrl+C to stop.\n");

		if (!noOpen) {
			openExternalBrowserUrl(running.launchUrl);
		}

		await stopped;
		return 0;
	} finally {
		if (prevHome === undefined) delete process.env["FREEHANDTS_HOME"];
		else process.env["FREEHANDTS_HOME"] = prevHome;
	}
}

async function handleAcpCommand(
	args: readonly string[],
	io: Required<Pick<CliIo, "stdin" | "stdout" | "stderr" | "cwd" | "homeDir">> & Pick<CliIo, "providerFactory" | "cliEntryPath">,
	overrides: JsonObject,
	sandbox?: SandboxMode,
): Promise<number> {
	const { ACP_USAGE, parseAcpSubArgs } = await import("./acp-entry.js");
	if (args.includes("--help") || args.includes("-h")) {
		io.stdout.write(ACP_USAGE);
		return 0;
	}
	try {
		const parsed = parseAcpSubArgs(args);
		const { runAcpServer } = await import("./acp.js");
		return await runAcpServer({ ...io, overrides: { ...overrides, ...parsed.overrides }, sandbox: parsed.sandbox ?? sandbox });
	} catch (error) {
		io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}
}

export async function runCli(argv: readonly string[], customIo?: CliIo): Promise<number> {
	const stdout = customIo?.stdout ?? process.stdout;
	const stderr = customIo?.stderr ?? process.stderr;

	let parsed: ParsedRootFlags;
	try {
		parsed = parseRootArgs(argv);
	} catch (err) {
		stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
		return 2;
	}

	if (parsed.help) {
		printHelp(stdout);
		return 0;
	}
	if (parsed.version) {
		stdout.write(`freehandts ${CORE_VERSION}\n`);
		return 0;
	}

	const io = {
		stdin: customIo?.stdin ?? process.stdin,
		stdout,
		stderr,
		cwd: resolve(customIo?.cwd ?? process.cwd()),
		homeDir: resolve(customIo?.homeDir ?? freehandHome({ initialize: parsed.subcommand !== "doctor" })),
		providerFactory: customIo?.providerFactory,
		cliEntryPath: customIo?.cliEntryPath ?? process.argv[1],
		removePathImpl: customIo?.removePathImpl,
	};

	if (parsed.subcommand === "mcp") {
		return await handleMcpCommand(parsed.subArgs, io);
	}
	if (parsed.subcommand === "update") {
		const { runUpdateCommand } = await import("./update.js");
		return await runUpdateCommand(parsed.subArgs, io);
	}

	if (parsed.subcommand !== "web") {
		try {
			readSettings(io.homeDir);
		} catch (err) {
			if (err instanceof SettingsError) {
				io.stderr.write(`${err.message}\n`);
				return 2;
			}
			throw err;
		}
	}

	if (parsed.subcommand) {
		switch (parsed.subcommand) {
			case "acp":
				return await handleAcpCommand(parsed.subArgs, io, parsed.overrides, parsed.sandbox);
			case "web":
				return await handleWebCommand(parsed.subArgs, io);
			case "login":
				return await handleLoginCommand(parsed.subArgs, io);
			case "logout":
				return await handleLogoutCommand(parsed.subArgs, io);
			case "status":
				return await handleStatusCommand(io, parsed.subArgs);
			case "models":
				return await handleModelsCommand(parsed.subArgs, io);
			case "sessions":
				return await handleSessionsCommand(parsed.subArgs, io);
			case "trace":
				return handleTraceCommand(parsed.subArgs, io);
			case "skills": {
				const trusted = folderTrust(io.cwd, io.homeDir) === true;
				const found = discoverSkills(io.cwd, { project: trusted, homeDir: io.homeDir });
				for (const sk of found) {
					io.stdout.write(`${sk.name}  ${sk.description.slice(0, 100)}\n    ${sk.path}\n`);
				}
				if (found.length === 0) {
					io.stdout.write("No skills discovered. Checked:\n");
					for (const d of skillDirs(io.cwd, { project: trusted, homeDir: io.homeDir })) {
						io.stdout.write(`  ${d}\n`);
					}
				}
				return 0;
			}
			case "mcp":
				return await handleMcpCommand(parsed.subArgs, io);
			case "stats": {
				const daysIdx = parsed.subArgs.indexOf("--days");
				const days = daysIdx >= 0 && parsed.subArgs[daysIdx + 1] ? Number(parsed.subArgs[daysIdx + 1]) : 7;
				const byModel = parsed.subArgs.includes("--by-model");
				const buckets = collectUsageStats({ days, homeDir: io.homeDir });
				io.stdout.write(`Token use in the last ${days} days (FreeHandTS, Codex, and Claude Code)\n`);
				if (buckets.size === 0) {
					io.stdout.write("Nothing recorded in this period.\n");
				} else {
					for (const line of formatUsageStatsReport(buckets, byModel)) {
						io.stdout.write(`${line}\n`);
					}
				}
				return 0;
			}
			case "doctor":
				return handleDoctorCommand(io, parsed.sandbox);
			case "check":
				return await handleCheckCommand(parsed.subArgs, io, parsed.overrides, parsed.sandbox);
			case "gc":
				return handleGcCommand(parsed.subArgs, io);
		}
	}

	if (parsed.task !== null) {
		return await runHeadlessCli({
			rawTask: parsed.task,
			asJson: parsed.asJson,
			cont: parsed.cont,
			resume: parsed.resume,
			fork: parsed.fork,
			sandbox: parsed.sandbox,
			overrides: parsed.overrides,
			io,
		});
	}

	const tuiMod = parsed.rpc ? null : await import("./tui.js");
	let targetDir: string | undefined | null;
	if (!parsed.rpc && parsed.resume === "" && !parsed.cont) {
		targetDir = await tuiMod!.pickResumeSession({
			cwd: io.cwd,
			homeDir: io.homeDir,
			input: io.stdin,
			output: io.stdout,
			stderr: io.stderr,
		});
	} else {
		targetDir = findResumeTargetDir(parsed, io, !parsed.rpc);
	}
	if (targetDir === null) return 2;
	if (!validateCliEffortOverride(parsed.overrides, {
		targetSessionDir: targetDir,
		interactive: true,
		cwd: io.cwd,
		homeDir: io.homeDir,
		stderr: io.stderr,
	})) {
		return 2;
	}
	const resumeDir = targetDir && parsed.fork ? forkSession(targetDir, { homeDir: io.homeDir }) : targetDir;
	if (resumeDir) warnBoundOverrides(parsed.overrides, io.stderr);

	const mcpCmd = io.cliEntryPath ? `"${process.execPath}" "${io.cliEntryPath}" mcp` : "freehandts mcp";
	const openSession = (sessionDir?: string, cwd = io.cwd) =>
		FreehandSession.open({
			cwd,
			sessionDir,
			surface: "tui",
			overrides: parsed.overrides,
			sandbox: parsed.sandbox,
			homeDir: io.homeDir,
			mcpCliCommand: mcpCmd,
			notifySessionStart: !parsed.rpc,
			providerFactory: io.providerFactory,
		});

	const session = openSession(resumeDir);
	if (parsed.rpc) {
		await runJsonlRpcServer(io.stdin, io.stdout, { session });
		return 0;
	}

	return await tuiMod!.runInteractiveTui({
		session,
		resumed: resumeDir !== undefined,
		initialMessage: parsed.firstMessage ?? undefined,
		input: io.stdin,
		output: io.stdout,
		onNewSession: (cwd) => openSession(undefined, cwd),
		onResumeSession: (sessionDir) => openSession(sessionDir),
	});
}
