import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeSync,
	type Stats,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
	freehandHome,
	isJsonObject,
	type JsonObject,
	type JsonValue,
	type MutableJsonObject,
} from "@freehandts/core";
import {
	configuredMcpServers,
	McpClient,
	McpError,
	mcpFirstMessageNote,
	mcpSocketDirForHome,
	type McpServerSpec,
} from "./mcp.js";
import { atomicWriteJson, loadSettings } from "./session.js";

export const ACP_MCP_MARKER = ".state/acp-mcp.json";
export const ACP_MCP_LOCK = ".state/acp.lock";
export const ACP_MCP_MAX_BYTES = 16 * 1024 * 1024;
export const ACP_MCP_MAX_SERVERS = 64;
export const ACP_MCP_MAX_TIMEOUT_MS = 120_000;

const MAX_CONCURRENT_REQUESTS = 32;
const SOCKET_READ_TIMEOUT_MS = 5_000;
const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const URL_USERINFO_RE = /^https?:\/\/[^/?#]*@/i;

export class AcpMcpValidationError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "AcpMcpValidationError";
	}
}

export class AcpMcpLeaseError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "AcpMcpLeaseError";
	}
}

export interface AcpMcpBinding {
	readonly names: readonly string[];
	readonly removed: readonly string[];
	readonly socket: string;
}

export interface SessionMcpServerSpec extends McpServerSpec {
	readonly acpSocket?: string;
	readonly acpRemoved?: boolean;
}

export interface AcpMcpBrokerOptions {
	readonly homeDir?: string;
	readonly workerCommand?: readonly string[];
	readonly writeJson?: (filePath: string, data: JsonValue) => void;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
		return code === "EPERM";
	}
}

export function validateAcpMcpServers(
	raw: unknown,
	cwd: string,
	homeDir: string = freehandHome(),
): Record<string, McpServerSpec> {
	if (!Array.isArray(raw) || raw.length > ACP_MCP_MAX_SERVERS) {
		throw new AcpMcpValidationError(`mcpServers must be a list of at most ${ACP_MCP_MAX_SERVERS} servers.`);
	}
	const out: Record<string, McpServerSpec> = {};
	const globalNames = new Set(Object.keys(configuredMcpServers(loadSettings(homeDir))));
	for (const item of raw) {
		if (!isJsonObject(item)) {
			throw new AcpMcpValidationError("Each MCP server must be an object.");
		}
		const name = item["name"];
		if (typeof name !== "string" || !SERVER_NAME_RE.test(name)) {
			throw new AcpMcpValidationError("MCP names must use letters, digits, underscore, dot or hyphen.");
		}
		if (Object.hasOwn(out, name) || globalNames.has(name)) {
			throw new AcpMcpValidationError("MCP server names must be unique and must not shadow global servers.");
		}
		const rawKind = item["type"];
		const kind = rawKind === undefined ? "stdio" : rawKind;
		if (kind !== "stdio" && kind !== "http") {
			throw new AcpMcpValidationError("Only MCP stdio and Streamable HTTP are supported, not legacy SSE.");
		}
		const field = kind === "http" ? "headers" : "env";
		const pairs = item[field];
		if (!Array.isArray(pairs)) {
			throw new AcpMcpValidationError("MCP env/headers must be lists of name/value pairs.");
		}
		const values: Record<string, string> = {};
		const lowerHeaderNames = new Set<string>();
		for (const pair of pairs) {
			if (
				!isJsonObject(pair) ||
				typeof pair["name"] !== "string" ||
				pair["name"].length === 0 ||
				typeof pair["value"] !== "string" ||
				pair["name"].includes("\0") ||
				pair["value"].includes("\0")
			) {
				throw new AcpMcpValidationError("Invalid MCP env/header pair.");
			}
			const pairName = pair["name"];
			const pairValue = pair["value"];
			if (kind === "http") {
				const lower = pairName.toLowerCase();
				if (
					lowerHeaderNames.has(lower) ||
					!HTTP_HEADER_NAME_RE.test(pairName) ||
					pairValue.includes("\r") ||
					pairValue.includes("\n")
				) {
					throw new AcpMcpValidationError("Invalid MCP HTTP header.");
				}
				lowerHeaderNames.add(lower);
			} else {
				if (Object.hasOwn(values, pairName) || pairName.includes("=")) {
					throw new AcpMcpValidationError("Invalid MCP env/header pair.");
				}
			}
			values[pairName] = pairValue;
		}
		if (kind === "http") {
			const url = item["url"];
			if (typeof url !== "string" || !url || url.includes("\0") || url.includes("#") || URL_USERINFO_RE.test(url)) {
				throw new AcpMcpValidationError("MCP URLs must use HTTP(S), without userinfo or fragments.");
			}
			let valid = false;
			try {
				const parsed = new URL(url);
				valid =
					(parsed.protocol === "http:" || parsed.protocol === "https:") &&
					parsed.hostname.length > 0 &&
					!parsed.hash &&
					!parsed.username &&
					!parsed.password &&
					parsed.port !== "0";
			} catch {
				valid = false;
			}
			if (!valid) {
				throw new AcpMcpValidationError("MCP URLs must use HTTP(S), without userinfo or fragments.");
			}
			out[name] = { url, headers: values, literal: true };
		} else {
			const command = item["command"];
			const args = item["args"];
			if (
				typeof command !== "string" ||
				command.length === 0 ||
				command.includes("\0") ||
				!Array.isArray(args) ||
				args.some((a) => typeof a !== "string" || a.includes("\0"))
			) {
				throw new AcpMcpValidationError("MCP stdio servers require command, args and env.");
			}
			out[name] = { command, args: [...(args as readonly string[])], env: values, cwd, literal: true };
		}
	}
	return out;
}

function readSessionMetadata(sessionDir: string): MutableJsonObject {
	const file = join(sessionDir, "session.json");
	if (!existsSync(file)) return {};
	const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!isJsonObject(parsed)) {
		throw new Error("session.json must hold an object");
	}
	return { ...parsed };
}

export function hasAcpMcpMarker(sessionDir: string): boolean {
	return existsSync(join(sessionDir, ACP_MCP_MARKER));
}

export function hasPriorAcpMcpBinding(sessionDir: string): boolean {
	if (hasAcpMcpMarker(sessionDir)) return true;
	try {
		const info = readSessionMetadata(sessionDir);
		return Object.hasOwn(info, "acp_mcp_names");
	} catch {
		return true;
	}
}

export function readAcpMcpBinding(
	sessionDir: string,
	options?: { readonly reconnect?: boolean },
): AcpMcpBinding | null {
	const reconnect = options?.reconnect === true;
	try {
		const info = readSessionMetadata(sessionDir);
		const hasHistoric = Object.hasOwn(info, "acp_mcp_names");
		const rawHistoric = hasHistoric ? info["acp_mcp_names"] : [];
		if (!Array.isArray(rawHistoric)) {
			throw new Error("invalid acp_mcp_names");
		}
		const markerPath = join(sessionDir, ACP_MCP_MARKER);
		let rawData: unknown;
		if (!existsSync(markerPath)) {
			if (!hasHistoric) return null;
			if (!reconnect) throw new Error("missing binding marker");
			rawData = { names: [], removed: rawHistoric, socket: "" };
		} else {
			rawData = JSON.parse(readFileSync(markerPath, "utf8"));
		}
		if (!isJsonObject(rawData)) throw new Error("invalid binding marker");
		const rawNames = rawData["names"];
		const rawRemoved = rawData["removed"] ?? [];
		const socket = rawData["socket"];
		if (!Array.isArray(rawNames) || !Array.isArray(rawRemoved) || typeof socket !== "string") {
			throw new Error("invalid binding fields");
		}
		const allNames = [...rawNames, ...rawRemoved, ...rawHistoric];
		for (const name of allNames) {
			if (typeof name !== "string" || !SERVER_NAME_RE.test(name)) {
				throw new Error("invalid server name in binding");
			}
		}
		const names = rawNames as string[];
		const activeSet = new Set(names);
		const removed = [...new Set(allNames as string[])].filter((n) => !activeSet.has(n)).sort();
		return { names, removed, socket };
	} catch {
		throw new McpError("The session MCP binding is unreadable; reconnect the ACP client.");
	}
}

export function resolveSessionMcpServers(
	settings: JsonObject,
	sessionDir: string,
): Record<string, SessionMcpServerSpec> {
	const known: Record<string, SessionMcpServerSpec> = { ...configuredMcpServers(settings) };
	const bound = readAcpMcpBinding(sessionDir, { reconnect: false });
	if (bound !== null) {
		const active = new Set(bound.names);
		for (const name of new Set([...bound.names, ...bound.removed])) {
			known[name] = { acpSocket: bound.socket, acpRemoved: !active.has(name) };
		}
	}
	return known;
}

export function buildAcpMcpRefreshNote(serverNames: readonly string[], cliCommand: string): string {
	return (
		"<context>\nMCP connections have been refreshed for this session. " +
		"The current server list replaces the earlier list.\n" +
		(serverNames.length > 0 ? mcpFirstMessageNote(serverNames, cliCommand) : "No MCP servers.") +
		"\n</context>"
	);
}

export async function callAcpMcpRemote(
	name: string,
	spec: SessionMcpServerSpec,
	payload: JsonObject,
	timeoutMs: number = ACP_MCP_MAX_TIMEOUT_MS,
): Promise<JsonValue> {
	if (spec.acpRemoved) {
		throw new McpError("This MCP server is no longer supplied by the ACP client.");
	}
	const endpoint = spec.acpSocket;
	if (!endpoint) {
		throw new McpError("Session MCP request failed or disconnected; reconnect the ACP client.");
	}
	const effectiveTimeoutMs = Math.max(100, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : ACP_MCP_MAX_TIMEOUT_MS, ACP_MCP_MAX_TIMEOUT_MS));
	const requestLine = `${JSON.stringify({ name, timeout: effectiveTimeoutMs / 1000, ...payload })}\n`;
	try {
		const response = await new Promise<JsonObject>((resolve, reject) => {
			const sock = createConnection(endpoint);
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let settled = false;
			const finish = (err: Error | null, value?: JsonObject) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				sock.destroy();
				if (err) reject(err);
				else resolve(value!);
			};
			const timer = setTimeout(() => {
				finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
			}, effectiveTimeoutMs + 2_000);

			sock.on("connect", () => {
				sock.write(requestLine, "utf8");
			});
			sock.on("data", (chunk: Buffer) => {
				totalBytes += chunk.length;
				if (totalBytes > ACP_MCP_MAX_BYTES) {
					finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
					return;
				}
				chunks.push(chunk);
				const newlineIdx = chunk.indexOf(0x0a);
				if (newlineIdx !== -1) {
					const full = Buffer.concat(chunks);
					const end = full.indexOf(0x0a);
					const line = full.subarray(0, end).toString("utf8");
					try {
						const parsed: unknown = JSON.parse(line);
						if (!isJsonObject(parsed)) {
							finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
							return;
						}
						finish(null, parsed);
					} catch {
						finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
					}
				}
			});
			sock.on("error", () => {
				finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
			});
			sock.on("close", () => {
				if (settled) return;
				const raw = Buffer.concat(chunks).toString("utf8").trim();
				if (!raw) {
					finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
					return;
				}
				try {
					const parsed: unknown = JSON.parse(raw);
					if (!isJsonObject(parsed)) {
						finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
						return;
					}
					finish(null, parsed);
				} catch {
					finish(new McpError("Session MCP request failed or disconnected; reconnect the ACP client."));
				}
			});
		});
		if (!Object.hasOwn(response, "result") || response["error"] !== undefined) {
			throw new McpError("Session MCP request failed or disconnected; reconnect the ACP client.");
		}
		return response["result"] as JsonValue;
	} catch (err) {
		if (err instanceof McpError) throw err;
		throw new McpError("Session MCP request failed or disconnected; reconnect the ACP client.");
	}
}

export async function listAcpMcpTools(
	name: string,
	spec: SessionMcpServerSpec,
	timeoutMs: number = ACP_MCP_MAX_TIMEOUT_MS,
): Promise<JsonObject[]> {
	const result = await callAcpMcpRemote(name, spec, { method: "tools" }, timeoutMs);
	if (!Array.isArray(result)) {
		throw new McpError("Session MCP request failed or disconnected; reconnect the ACP client.");
	}
	return result.filter(isJsonObject);
}

export async function callAcpMcpTool(
	name: string,
	spec: SessionMcpServerSpec,
	tool: string,
	args: JsonObject,
	timeoutMs: number = ACP_MCP_MAX_TIMEOUT_MS,
): Promise<JsonObject> {
	const result = await callAcpMcpRemote(name, spec, { method: "call", tool, arguments: args }, timeoutMs);
	if (!isJsonObject(result)) {
		throw new McpError("Session MCP request failed or disconnected; reconnect the ACP client.");
	}
	return result;
}

const activeLocalLeaseTokens = new Set<string>();

interface AcpSessionLease {
	release(): void;
}

function acquireAcpLease(sessionDir: string): AcpSessionLease {
	const stateDir = join(sessionDir, ".state");
	mkdirSync(stateDir, { recursive: true });
	const lockPath = join(sessionDir, ACP_MCP_LOCK);
	const token = randomBytes(12).toString("hex");
	const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() });

	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeSync(fd, Buffer.from(payload, "utf8"));
			} finally {
				closeSync(fd);
			}
			activeLocalLeaseTokens.add(token);
			let released = false;
			return {
				release() {
					if (released) return;
					released = true;
					activeLocalLeaseTokens.delete(token);
					try {
						const cur = readFileSync(lockPath, "utf8");
						const parsed: unknown = JSON.parse(cur);
						if (isJsonObject(parsed) && parsed["pid"] === process.pid && parsed["token"] === token) {
							rmSync(lockPath, { force: true });
						}
					} catch {
						// Lock already removed or replaced.
					}
				},
			};
		} catch (err) {
			const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
			if (code !== "EEXIST") throw err;
			let holderStale = false;
			try {
				const raw = readFileSync(lockPath, "utf8");
				const parsed: unknown = JSON.parse(raw);
				const holderPid = isJsonObject(parsed) && typeof parsed["pid"] === "number" ? parsed["pid"] : 0;
				const holderToken = isJsonObject(parsed) && typeof parsed["token"] === "string" ? parsed["token"] : "";
				if (holderPid === process.pid) {
					if (!activeLocalLeaseTokens.has(holderToken)) {
						holderStale = true;
					}
				} else if (holderPid > 0 && !isProcessAlive(holderPid)) {
					holderStale = true;
				}
			} catch {
				// Unreadable/corrupt lock: check if it disappeared or wait a tick.
				if (!existsSync(lockPath)) continue;
			}
			if (holderStale) {
				try {
					rmSync(lockPath, { force: true });
				} catch {
					// Race on unlink.
				}
				continue;
			}
			throw new AcpMcpLeaseError("This session is already connected to another ACP client.");
		}
	}
	throw new AcpMcpLeaseError("This session is already connected to another ACP client.");
}

type WorkerProcess = ChildProcessByStdio<Writable, Readable, null>;

function killWorkerProcess(proc: WorkerProcess): void {
	const pid = proc.pid;
	if (pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Process group already dead.
		}
	}
	try {
		proc.kill("SIGKILL");
	} catch {
		// Process already dead.
	}
	try {
		proc.stdin.destroy();
		proc.stdout.destroy();
	} catch {
		// Streams already destroyed.
	}
}

class AcpMcpSlot {
	private proc: WorkerProcess | null = null;
	private busy = false;
	private waiter: {
		resolve: (line: string) => void;
		reject: (err: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;
	private readonly bufferedLines: string[] = [];
	private partialChunks: Buffer[] = [];
	private partialBytes = 0;

	public constructor(
		private readonly name: string,
		private readonly spec: McpServerSpec,
		private readonly workerCommand: readonly string[],
	) {}

	public isActive(): boolean {
		return this.busy;
	}

	public workerPid(): number | null {
		return this.proc?.pid ?? null;
	}

	public stop(): void {
		const proc = this.proc;
		this.proc = null;
		this.bufferedLines.length = 0;
		this.partialChunks = [];
		this.partialBytes = 0;
		const waiter = this.waiter;
		this.waiter = null;
		if (waiter) {
			clearTimeout(waiter.timer);
			waiter.reject(new McpError("Session MCP request cancelled."));
		}
		if (proc) {
			killWorkerProcess(proc);
		}
	}

	private ensureWorker(): WorkerProcess {
		if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
			return this.proc;
		}
		this.stop();
		const [cmd, ...args] = this.workerCommand;
		if (!cmd) {
			throw new McpError("Session MCP worker command is not configured.");
		}
		const proc: WorkerProcess = spawn(cmd, args, {
			stdio: ["pipe", "pipe", "ignore"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		this.proc = proc;
		this.bufferedLines.length = 0;
		this.partialChunks = [];
		this.partialBytes = 0;

		const failWorker = () => {
			if (this.proc === proc) {
				this.proc = null;
			}
			const waiter = this.waiter;
			this.waiter = null;
			if (waiter) {
				clearTimeout(waiter.timer);
				waiter.reject(new McpError("Session MCP request failed."));
			}
		};

		proc.stdout.on("data", (chunk: Buffer) => {
			if (this.proc !== proc) return;
			let start = 0;
			while (start < chunk.length) {
				const nl = chunk.indexOf(0x0a, start);
				if (nl === -1) {
					const rest = chunk.subarray(start);
					this.partialBytes += rest.length;
					if (this.partialBytes > ACP_MCP_MAX_BYTES) {
						this.stop();
						return;
					}
					this.partialChunks.push(rest);
					break;
				}
				const piece = chunk.subarray(start, nl);
				if (this.partialBytes + piece.length > ACP_MCP_MAX_BYTES) {
					this.stop();
					return;
				}
				const line =
					this.partialChunks.length > 0
						? Buffer.concat([...this.partialChunks, piece]).toString("utf8")
						: piece.toString("utf8");
				this.partialChunks = [];
				this.partialBytes = 0;
				start = nl + 1;

				const waiter = this.waiter;
				if (waiter) {
					this.waiter = null;
					clearTimeout(waiter.timer);
					waiter.resolve(line);
				} else {
					this.bufferedLines.push(line);
				}
			}
		});
		proc.on("exit", failWorker);
		proc.on("error", failWorker);
		proc.stdin.on("error", failWorker);
		proc.stdout.on("error", failWorker);

		const hello = `${JSON.stringify({ name: this.name, spec: this.spec })}\n`;
		proc.stdin.write(hello, "utf8");
		return proc;
	}

	private readReply(timeoutMs: number): Promise<string> {
		const queued = this.bufferedLines.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		return new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.waiter?.reject === reject) {
					this.waiter = null;
				}
				reject(new McpError("Session MCP request timed out."));
			}, timeoutMs);
			this.waiter = { resolve, reject, timer };
		});
	}

	public async request(msg: JsonObject, isAllowed: () => boolean): Promise<JsonValue> {
		if (this.busy) {
			throw new McpError("This session MCP server is busy.");
		}
		if (!isAllowed()) {
			throw new McpError("Session MCP request cancelled.");
		}
		this.busy = true;
		try {
			const rawTimeoutS = typeof msg["timeout"] === "number" && Number.isFinite(msg["timeout"]) ? msg["timeout"] : 120;
			const timeoutMs = Math.max(100, Math.min(rawTimeoutS * 1000, ACP_MCP_MAX_TIMEOUT_MS));
			const proc = this.ensureWorker();
			if (!isAllowed()) {
				throw new McpError("Session MCP request cancelled.");
			}
			const replyPromise = this.readReply(timeoutMs);
			await new Promise<void>((resolve, reject) => {
				proc.stdin.write(`${JSON.stringify(msg)}\n`, "utf8", (err) => {
					if (err) reject(new McpError("Session MCP request failed."));
					else resolve();
				});
			});
			const rawLine = await replyPromise;
			if (!isAllowed()) {
				throw new McpError("Session MCP request cancelled.");
			}
			const parsed: unknown = JSON.parse(rawLine);
			if (!isJsonObject(parsed) || parsed["error"] !== undefined || !Object.hasOwn(parsed, "result")) {
				throw new McpError("Session MCP request failed.");
			}
			return parsed["result"] as JsonValue;
		} catch (err) {
			this.stop();
			throw err;
		} finally {
			this.busy = false;
		}
	}
}

export class AcpMcpBroker {
	public readonly sessionDir: string;
	public readonly socketPath: string;
	private readonly server: Server;
	private readonly lease: AcpSessionLease;
	private readonly slots: Map<string, AcpMcpSlot>;
	private readonly activeConnections = new Set<Socket>();
	private readonly boundStat: Stats | null;
	private closed = false;
	private epoch = 0;
	private inFlight = 0;

	private constructor(params: {
		readonly sessionDir: string;
		readonly socketPath: string;
		readonly server: Server;
		readonly lease: AcpSessionLease;
		readonly slots: Map<string, AcpMcpSlot>;
		readonly boundStat: Stats | null;
	}) {
		this.sessionDir = params.sessionDir;
		this.socketPath = params.socketPath;
		this.server = params.server;
		this.lease = params.lease;
		this.slots = params.slots;
		this.boundStat = params.boundStat;
	}

	public static async create(
		sessionDir: string,
		specs: Readonly<Record<string, McpServerSpec>>,
		options?: AcpMcpBrokerOptions,
	): Promise<AcpMcpBroker> {
		const homeDir = options?.homeDir ?? freehandHome();
		const writeJson = options?.writeJson ?? atomicWriteJson;
		const workerCommand =
			options?.workerCommand ??
			(process.argv[1] ? [process.execPath, process.argv[1], "mcp", "_acp_worker"] : []);

		const lease = acquireAcpLease(sessionDir);
		let socketPath = "";
		let server: Server | null = null;
		let boundStat: Stats | null = null;

		try {
			const old = readAcpMcpBinding(sessionDir, { reconnect: true }) ?? { names: [], removed: [], socket: "" };
			const socketDir = process.platform === "win32" ? "" : mcpSocketDirForHome(homeDir);
			if (process.platform !== "win32" && old.socket && dirname(old.socket) === socketDir) {
				try {
					const st = lstatSync(old.socket);
					const uid = process.getuid?.();
					if (!st.isSymbolicLink() && st.isSocket() && (uid === undefined || st.uid === uid)) {
						rmSync(old.socket, { force: true });
					}
				} catch {
					// Already removed or inaccessible.
				}
			}
			socketPath =
				process.platform === "win32"
					? `\\\\.\\pipe\\freehandts-acp-${randomBytes(8).toString("hex")}`
					: join(socketDir, `acp-${randomBytes(6).toString("hex")}.sock`);

			const slots = new Map<string, AcpMcpSlot>();
			for (const [name, spec] of Object.entries(specs)) {
				slots.set(name, new AcpMcpSlot(name, spec, workerCommand));
			}

			let broker!: AcpMcpBroker;
			server = createServer((conn) => {
				broker.handleConnection(conn);
			});

			await new Promise<void>((resolveListen, rejectListen) => {
				const onError = (err: Error) => {
					server!.off("listening", onListening);
					rejectListen(err);
				};
				const onListening = () => {
					server!.off("error", onError);
					resolveListen();
				};
				server!.once("error", onError);
				server!.once("listening", onListening);
				const prevUmask = process.platform !== "win32" ? process.umask(0o177) : null;
				try {
					server!.listen(socketPath);
				} finally {
					if (prevUmask !== null) process.umask(prevUmask);
				}
			});

			if (process.platform !== "win32") {
				chmodSync(socketPath, 0o600);
				boundStat = lstatSync(socketPath);
			}

			const newNames = Object.keys(specs);
			const newNameSet = new Set(newNames);
			const removed = [...new Set([...old.names, ...old.removed])].filter((n) => !newNameSet.has(n)).sort();
			const info = readSessionMetadata(sessionDir);
			info["acp_mcp_names"] = [...new Set([...removed, ...newNames])].sort();
			writeJson(join(sessionDir, "session.json"), info);
			writeJson(join(sessionDir, ACP_MCP_MARKER), {
				socket: socketPath,
				names: newNames,
				removed,
			});

			broker = new AcpMcpBroker({
				sessionDir,
				socketPath,
				server,
				lease,
				slots,
				boundStat,
			});
			server.on("error", () => {
				broker.close();
			});
			return broker;
		} catch (err) {
			if (server) {
				try {
					server.close();
				} catch {
					// Ignore close errors during rollback.
				}
			}
			if (process.platform !== "win32" && socketPath) {
				try {
					if (boundStat !== null) {
						const cur = lstatSync(socketPath);
						if (cur.dev === boundStat.dev && cur.ino === boundStat.ino) {
							rmSync(socketPath, { force: true });
						}
					} else if (existsSync(socketPath)) {
						rmSync(socketPath, { force: true });
					}
				} catch {
					// Ignore cleanup errors during rollback.
				}
			}
			lease.release();
			throw err;
		}
	}

	private handleConnection(conn: Socket): void {
		if (this.closed || this.inFlight >= MAX_CONCURRENT_REQUESTS) {
			conn.destroy();
			return;
		}
		this.inFlight += 1;
		this.activeConnections.add(conn);
		let released = false;
		const releaseConn = () => {
			if (released) return;
			released = true;
			this.inFlight = Math.max(0, this.inFlight - 1);
			this.activeConnections.delete(conn);
		};
		conn.once("close", releaseConn);
		conn.on("error", () => {
			conn.destroy();
		});

		const reqEpoch = this.epoch;
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let lineHandled = false;

		const readTimer = setTimeout(() => {
			if (!lineHandled) {
				conn.destroy();
			}
		}, SOCKET_READ_TIMEOUT_MS);

		const finishWithJson = (payload: JsonObject) => {
			try {
				if (!conn.destroyed) {
					conn.end(`${JSON.stringify(payload)}\n`, "utf8");
				}
			} catch {
				conn.destroy();
			}
		};

		conn.on("data", (chunk: Buffer) => {
			if (lineHandled) return;
			totalBytes += chunk.length;
			if (totalBytes > ACP_MCP_MAX_BYTES) {
				lineHandled = true;
				clearTimeout(readTimer);
				conn.destroy();
				return;
			}
			chunks.push(chunk);
			const nl = chunk.indexOf(0x0a);
			if (nl === -1) return;

			lineHandled = true;
			clearTimeout(readTimer);
			const full = Buffer.concat(chunks);
			const end = full.indexOf(0x0a);
			const line = full.subarray(0, end).toString("utf8");

			void (async () => {
				try {
					const parsed: unknown = JSON.parse(line);
					if (this.closed || !isJsonObject(parsed) || typeof parsed["name"] !== "string") {
						finishWithJson({ error: "Session MCP request failed." });
						return;
					}
					const slot = this.slots.get(parsed["name"]);
					if (!slot) {
						finishWithJson({ error: "Session MCP request failed." });
						return;
					}
					const result = await slot.request(parsed, () => !this.closed && this.epoch === reqEpoch);
					finishWithJson({ result });
				} catch {
					// Never echo server headers, URLs, or raw transport errors to the model.
					finishWithJson({ error: "Session MCP request failed." });
				}
			})();
		});
	}

	public slotWorkerPid(name: string): number | null {
		return this.slots.get(name)?.workerPid() ?? null;
	}

	public cancel(): void {
		this.epoch += 1;
		for (const slot of this.slots.values()) {
			if (slot.isActive()) {
				slot.stop();
			}
		}
	}

	public close(): void {
		if (this.closed) return;
		this.closed = true;
		this.epoch += 1;
		for (const conn of this.activeConnections) {
			conn.destroy();
		}
		this.activeConnections.clear();
		try {
			this.server.close();
		} catch {
			// Ignore close errors.
		}
		for (const slot of this.slots.values()) {
			slot.stop();
		}
		if (process.platform !== "win32" && this.boundStat !== null) {
			try {
				const cur = lstatSync(this.socketPath);
				if (cur.dev === this.boundStat.dev && cur.ino === this.boundStat.ino) {
					rmSync(this.socketPath, { force: true });
				}
			} catch {
				// Socket already removed.
			}
		}
		this.lease.release();
	}
}

export async function runAcpMcpWorker(
	stdin: Readable = process.stdin,
	stdout: Writable = process.stdout,
	options?: { readonly exitOnStdinClose?: boolean },
): Promise<number> {
	const exitOnStdinClose = options?.exitOnStdinClose === true;
	let client: McpClient | null = null;
	let closed = false;
	let stdinClosed = false;

	const shutdown = async (exitCode: number): Promise<void> => {
		if (closed) return;
		closed = true;
		const activeClient = client;
		client = null;
		if (activeClient) {
			await Promise.race([
				activeClient.close().catch(() => {}),
				new Promise<void>((resolve) => setTimeout(resolve, 250)),
			]);
		}
		if (exitOnStdinClose) {
			if (process.platform !== "win32") {
				try {
					process.kill(-process.pid, "SIGKILL");
				} catch {
					// Not a process group leader; fall through to process.exit.
				}
			}
			process.exit(exitCode);
		}
	};

	const lineQueue: Array<string | null> = [];
	const lineWaiters: Array<(line: string | null) => void> = [];
	const pushLine = (line: string | null) => {
		const waiter = lineWaiters.shift();
		if (waiter) waiter(line);
		else lineQueue.push(line);
	};
	const nextLine = (): Promise<string | null> => {
		if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift() ?? null);
		if (stdinClosed) return Promise.resolve(null);
		return new Promise<string | null>((resolve) => {
			lineWaiters.push(resolve);
		});
	};

	let partialChunks: Buffer[] = [];
	let partialBytes = 0;
	let overflowed = false;

	const onStdinEnd = () => {
		if (stdinClosed) return;
		stdinClosed = true;
		pushLine(null);
		if (exitOnStdinClose) {
			void shutdown(0);
		}
	};

	stdin.on("data", (rawChunk: Buffer | string) => {
		if (overflowed || stdinClosed) return;
		const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
		let start = 0;
		while (start < chunk.length) {
			const nl = chunk.indexOf(0x0a, start);
			if (nl === -1) {
				const rest = chunk.subarray(start);
				partialBytes += rest.length;
				if (partialBytes > ACP_MCP_MAX_BYTES) {
					overflowed = true;
					onStdinEnd();
					return;
				}
				partialChunks.push(rest);
				break;
			}
			const piece = chunk.subarray(start, nl);
			if (partialBytes + piece.length > ACP_MCP_MAX_BYTES) {
				overflowed = true;
				onStdinEnd();
				return;
			}
			const line =
				partialChunks.length > 0
					? Buffer.concat([...partialChunks, piece]).toString("utf8")
					: piece.toString("utf8");
			partialChunks = [];
			partialBytes = 0;
			start = nl + 1;
			pushLine(line);
		}
	});
	stdin.once("end", onStdinEnd);
	stdin.once("close", onStdinEnd);
	stdin.once("error", onStdinEnd);

	const writeReply = (payload: JsonObject): Promise<void> =>
		new Promise<void>((resolve) => {
			stdout.write(`${JSON.stringify(payload)}\n`, "utf8", () => resolve());
		});

	try {
		const helloLine = await nextLine();
		if (helloLine === null) {
			await shutdown(0);
			return 0;
		}
		const hello: unknown = JSON.parse(helloLine);
		if (!isJsonObject(hello) || !isJsonObject(hello["spec"])) {
			await writeReply({ error: "Session MCP request failed." });
			await shutdown(1);
			return 1;
		}
		const spec = hello["spec"] as unknown as McpServerSpec;
		client = new McpClient({ ...spec, literal: true }, ACP_MCP_MAX_TIMEOUT_MS);
		await client.connect();

		while (true) {
			const rawLine = await nextLine();
			if (rawLine === null) break;
			if (!rawLine.trim()) continue;
			try {
				const msg: unknown = JSON.parse(rawLine);
				if (!isJsonObject(msg)) {
					await writeReply({ error: "Session MCP request failed." });
					continue;
				}
				const rawTimeoutS = typeof msg["timeout"] === "number" && Number.isFinite(msg["timeout"]) ? msg["timeout"] : 120;
				const callTimeoutMs = Math.max(100, Math.min(rawTimeoutS * 1000, ACP_MCP_MAX_TIMEOUT_MS));
				const method = msg["method"];
				let result: JsonValue;
				if (method === "tools") {
					result = await client.listTools(callTimeoutMs);
				} else if (method === "call" && typeof msg["tool"] === "string") {
					const args = isJsonObject(msg["arguments"]) ? msg["arguments"] : {};
					result = await client.callTool(msg["tool"], args, callTimeoutMs);
				} else {
					throw new McpError("Unsupported session MCP method.");
				}
				await writeReply({ result });
			} catch {
				await writeReply({ error: "Session MCP request failed." });
			}
		}
		await shutdown(0);
		return 0;
	} catch {
		await writeReply({ error: "Session MCP request failed." }).catch(() => {});
		await shutdown(1);
		return 1;
	}
}
