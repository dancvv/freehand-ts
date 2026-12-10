import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MutableJsonObject, ProviderName } from "@freehandts/core";
import type { SandboxMode } from "@freehandts/host";

export const ACP_USAGE =
	"Usage: fht acp [--sandbox MODE] [--model SLUG] [--effort LEVEL] [--provider NAME] [--api-base URL] [--api-key-env VAR]\nRun Agent Client Protocol v1 over stdin/stdout.\n";

const ACP_ALLOWED_FLAGS = new Set(["--sandbox", "--model", "--effort", "--provider", "--api-base", "--api-key-env"]);
const VALID_EFFORTS = new Set(["none", "off", "on", "low", "medium", "high", "xhigh", "max"]);
const VALID_PROVIDERS = new Set<ProviderName>(["openai-responses", "anthropic", "gemini", "openai-chat", "copilot"]);

export interface ParsedAcpFlagValues {
	readonly overrides: MutableJsonObject;
	readonly sandbox?: SandboxMode;
}

function parseSharedOption(
	flag: string,
	value: string | undefined,
	overrides: MutableJsonObject,
): SandboxMode | undefined {
	if (flag === "--sandbox") {
		if (value !== "native" && value !== "host" && value !== "docker") {
			throw new Error("--sandbox must be one of: native, host, docker");
		}
		return value;
	}
	if (flag === "--model") {
		if (!value) throw new Error("--model requires a model slug");
		overrides["model"] = value;
		return undefined;
	}
	if (flag === "--effort") {
		if (!value || !VALID_EFFORTS.has(value.toLowerCase())) {
			throw new Error("--effort must be one of: none, off, on, low, medium, high, xhigh, max");
		}
		overrides["reasoning_effort"] = value.toLowerCase();
		return undefined;
	}
	if (flag === "--provider") {
		if (!value || !VALID_PROVIDERS.has(value as ProviderName)) {
			throw new Error("--provider must be openai-responses, anthropic, gemini, openai-chat, or copilot");
		}
		overrides["provider"] = value;
		return undefined;
	}
	if (flag === "--api-base") {
		if (!value) throw new Error("--api-base requires a URL");
		overrides["api_base"] = value;
		return undefined;
	}
	if (flag === "--api-key-env") {
		if (!value) throw new Error("--api-key-env requires a variable name");
		overrides["api_key_env"] = value;
		return undefined;
	}
	throw new Error(`Invalid ACP option: ${flag}`);
}

export function parseAcpSubArgs(args: readonly string[]): ParsedAcpFlagValues {
	const overrides: MutableJsonObject = {};
	let sandbox: SandboxMode | undefined;
	for (let i = 0; i < args.length; i += 2) {
		const flag = args[i];
		const value = args[i + 1];
		if (!flag || !ACP_ALLOWED_FLAGS.has(flag) || !value || value.startsWith("-")) {
			throw new Error(`Invalid ACP option: ${flag}`);
		}
		const parsedSandbox = parseSharedOption(flag, value, overrides);
		if (parsedSandbox !== undefined) sandbox = parsedSandbox;
	}
	return { overrides, sandbox };
}

/**
 * Fast-path `fht [...rootFlags] acp [...subArgs]` directly from bin.ts without loading
 * cli.ts, @freehandts/core, @freehandts/host, or @freehandts/sdk prior to ACP handshake.
 * Returns null if argv is not an ACP invocation or uses root flags handled by cli.ts.
 */
export async function tryRunAcpCli(argv: readonly string[]): Promise<number | null> {
	const rootOverrides: MutableJsonObject = {};
	let rootSandbox: SandboxMode | undefined;
	let subArgs: readonly string[] | null = null;

	let i = 0;
	while (i < argv.length) {
		const arg = argv[i]!;
		if (arg === "acp") {
			subArgs = argv.slice(i + 1);
			break;
		}
		if (ACP_ALLOWED_FLAGS.has(arg)) {
			const next = argv[i + 1];
			try {
				const parsedSandbox = parseSharedOption(arg, next, rootOverrides);
				if (parsedSandbox !== undefined) rootSandbox = parsedSandbox;
			} catch {
				// Delegate invalid root flags to cli.ts so root error semantics stay identical.
				return null;
			}
			i += 2;
			continue;
		}
		if (arg === "--max-turns") {
			const next = Number(argv[i + 1]);
			if (!Number.isSafeInteger(next) || next < 1) return null;
			rootOverrides["max_turns"] = next;
			i += 2;
			continue;
		}
		if (arg === "--max-cost-usd") {
			const next = Number(argv[i + 1]);
			if (!Number.isFinite(next) || next <= 0) return null;
			rootOverrides["max_cost_usd"] = next;
			i += 2;
			continue;
		}
		// Any other flag (-h, --help, -v, -p, --rpc, unknown) or positional belongs to cli.ts.
		return null;
	}

	if (subArgs === null) return null;
	if (subArgs.includes("--help") || subArgs.includes("-h")) {
		process.stdout.write(ACP_USAGE);
		return 0;
	}

	try {
		const parsedSub = parseAcpSubArgs(subArgs);
		const { runAcpServer } = await import("./acp.js");
		const homeDir = resolve(process.env["FREEHANDTS_HOME"] || join(homedir(), ".freehandts"));
		return await runAcpServer({
			stdin: process.stdin,
			stdout: process.stdout,
			stderr: process.stderr,
			cwd: resolve(process.cwd()),
			homeDir,
			cliEntryPath: process.argv[1],
			overrides: { ...rootOverrides, ...parsedSub.overrides },
			sandbox: parsedSub.sandbox ?? rootSandbox,
		});
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}
}
