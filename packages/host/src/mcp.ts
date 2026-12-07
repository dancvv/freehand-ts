import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
	type Stats,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
	CORE_VERSION,
	freehandHome,
	isJsonObject,
	iterSse,
	proxyFetch,
	withFileLock,
	type JsonObject,
	type JsonValue,
} from "@freehandts/core";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_MCP_TIMEOUT_MS = 120_000;
const DAEMON_IDLE_MS = 300_000;
const SAFE_EXT_RE = /^[a-z0-9]{1,10}$/;
const MAX_UNIX_SOCKET_BYTES = 96;
// `<shortName(<=20)>-<sig(12)>.sock` = 38 bytes; reserve 1 byte for path separator.
const MAX_PRIMARY_SOCKET_DIR_BYTES = MAX_UNIX_SOCKET_BYTES - 39;

export class McpError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "McpError";
	}
}

export interface McpServerSpec {
	readonly command?: string;
	readonly args?: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly url?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly persistent?: boolean;
	readonly literal?: boolean;
}

export function expandEnvPlaceholders(value: string): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => process.env[varName] ?? "");
}

export function configuredMcpServers(settings: JsonObject): Record<string, McpServerSpec> {
	const raw = settings["mcp_servers"];
	if (!isJsonObject(raw)) return {};
	const out: Record<string, McpServerSpec> = {};
	for (const [name, val] of Object.entries(raw)) {
		if (isJsonObject(val) && (typeof val["command"] === "string" || typeof val["url"] === "string")) {
			out[name] = val as unknown as McpServerSpec;
		}
	}
	return out;
}

export function mcpFirstMessageNote(serverNames: readonly string[], cliCommand: string): string {
	return (
		`<mcp_servers>\nMCP servers the person has set up, reached from bash: ` +
		`\`${cliCommand} tools <server>\` lists a server's tools, ` +
		`\`${cliCommand} tools <server> <tool>\` shows one with its input schema, and ` +
		`\`${cliCommand} call <server> <tool> '<JSON arguments>'\` calls it.\n` +
		serverNames.map((n) => `- ${n}`).join("\n") +
		`\n</mcp_servers>`
	);
}

interface McpTransport {
	isAlive(): boolean;
	send(msg: JsonObject, timeoutMs?: number): Promise<void>;
	receive(timeoutMs: number): Promise<JsonObject>;
	close(): Promise<void>;
}

class StdioMcpTransport implements McpTransport {
	private readonly proc: ChildProcessWithoutNullStreams;
	private readonly queue: Array<JsonObject | null> = [];
	private readonly waiters: Array<(item: JsonObject | null) => void> = [];
	private readonly stderrTail: string[] = [];
	private closed = false;

	public constructor(spec: McpServerSpec) {
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(process.env)) {
			if (v !== undefined) env[k] = v;
		}
		if (spec.env) {
			for (const [k, v] of Object.entries(spec.env)) {
				env[k] = spec.literal ? v : expandEnvPlaceholders(v);
			}
		}
		const cmd = spec.command ?? "";
		const args = [...(spec.args ?? [])];
		this.proc = spawn(cmd, args, {
			cwd: spec.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		const rlOut = createInterface({ input: this.proc.stdout });
		rlOut.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (isJsonObject(parsed)) {
					this.enqueue(parsed);
				} else {
					this.pushError(trimmed);
				}
			} catch {
				this.pushError(trimmed);
			}
		});
		rlOut.on("close", () => this.markClosed());
		this.proc.on("exit", () => this.markClosed());
		this.proc.on("error", (err) => {
			this.pushError(err.message);
			this.markClosed();
		});
		this.proc.stdin.on("error", () => this.markClosed());
		rlOut.on("error", () => this.markClosed());

		const rlErr = createInterface({ input: this.proc.stderr });
		rlErr.on("line", (line) => this.pushError(line));
		rlErr.on("error", () => this.markClosed());
	}

	public isAlive(): boolean {
		return !this.closed && this.proc.exitCode === null && this.proc.signalCode === null;
	}

	private markClosed(): void {
		if (this.closed) return;
		this.closed = true;
		this.enqueue(null);
	}

	private pushError(line: string): void {
		this.stderrTail.push(line);
		if (this.stderrTail.length > 40) this.stderrTail.shift();
	}

	private enqueue(item: JsonObject | null): void {
		const waiter = this.waiters.shift();
		if (waiter) waiter(item);
		else this.queue.push(item);
	}

	private saidSuffix(): string {
		const tail = this.stderrTail.join("\n").trim();
		return tail ? `; it said:\n${tail.slice(-2000)}` : "";
	}

	public async send(msg: JsonObject): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			this.proc.stdin.write(`${JSON.stringify(msg)}\n`, "utf8", (err) => {
				if (err) reject(new McpError(`the server stopped${this.saidSuffix()}`));
				else resolve();
			});
		});
	}

	public async receive(timeoutMs: number): Promise<JsonObject> {
		const next =
			this.queue.length > 0
				? this.queue.shift()!
				: !this.isAlive()
					? null
					: await new Promise<JsonObject | null>((resolve, reject) => {
							const timer = setTimeout(() => {
								reject(new McpError(`no answer from the server in ${timeoutMs / 1000}s${this.saidSuffix()}`));
							}, timeoutMs);
							this.waiters.push((val) => {
								clearTimeout(timer);
								resolve(val);
							});
						});
		if (next === null) {
			if (this.proc.exitCode === null && this.proc.signalCode === null) {
				await new Promise<void>((resolve) => {
					const waitMs = Math.min(timeoutMs, 100);
					const timer = setTimeout(() => {
						this.proc.off("exit", onExit);
						resolve();
					}, waitMs);
					const onExit = () => {
						clearTimeout(timer);
						resolve();
					};
					this.proc.once("exit", onExit);
				});
			}
			if (this.proc.exitCode === null && this.proc.signalCode === null) {
				throw new McpError(`the server closed its output before replying${this.saidSuffix()}`);
			}
			throw new McpError(
				`the server stopped (exit status ${this.proc.exitCode ?? this.proc.signalCode ?? "unknown"})${this.saidSuffix()}`,
			);
		}
		return next;
	}

	public async close(): Promise<void> {
		this.markClosed();
		if (this.proc.exitCode !== null || this.proc.signalCode !== null || this.proc.pid === undefined) {
			this.proc.stdin.destroy();
			this.proc.stdout.destroy();
			this.proc.stderr.destroy();
			return;
		}
		try {
			this.proc.stdin.end();
		} catch {
			// Ignore close errors.
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try {
					this.proc.kill("SIGKILL");
				} catch {
					// Already dead.
				}
				resolve();
			}, 2000);
			this.proc.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}

const MCP_HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_MCP_HTTP_REDIRECTS = 5;

class HttpMcpTransport implements McpTransport {
	private readonly url: string;
	private readonly baseHeaders: Record<string, string>;
	private sessionId: string | null = null;
	public protocolVersion: string | null = null;
	private readonly inbox: JsonObject[] = [];
	private readonly timeoutMs: number;
	private closed = false;

	public constructor(spec: McpServerSpec, timeoutMs: number) {
		this.url = spec.url ?? "";
		this.timeoutMs = timeoutMs;
		this.baseHeaders = {};
		if (spec.headers) {
			for (const [k, v] of Object.entries(spec.headers)) {
				this.baseHeaders[k] = spec.literal ? v : expandEnvPlaceholders(v);
			}
		}
	}

	public async send(msg: JsonObject, timeoutMs: number = this.timeoutMs): Promise<void> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"User-Agent": `freehandts/${CORE_VERSION}`,
			...this.baseHeaders,
		};
		if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
		if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;

		const sseAbort = new AbortController();
		const signal = AbortSignal.any([sseAbort.signal, AbortSignal.timeout(timeoutMs)]);
		const body = JSON.stringify(msg);
		let currentUrl = new URL(this.url);
		let method: "POST" | "GET" = "POST";
		let resp!: Response;
		for (let hop = 0; ; hop += 1) {
			resp = await proxyFetch(currentUrl, {
				method,
				headers,
				...(method === "POST" ? { body } : {}),
				redirect: "manual",
				signal,
			});
			const location = resp.headers.get("location");
			if (!MCP_HTTP_REDIRECT_STATUSES.has(resp.status) || !location) {
				break;
			}
			void resp.body?.cancel().catch(() => {});
			if (hop >= MAX_MCP_HTTP_REDIRECTS) {
				throw new McpError("MCP HTTP server exceeded maximum redirects");
			}
			let nextUrl: URL;
			try {
				nextUrl = new URL(location, currentUrl);
			} catch {
				throw new McpError("MCP HTTP server returned an invalid redirect location");
			}
			if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
				throw new McpError("MCP HTTP server redirected to an unsupported protocol");
			}
			if (nextUrl.username || nextUrl.password) {
				throw new McpError("MCP HTTP server redirect must not include credentials");
			}
			if (nextUrl.origin !== currentUrl.origin) {
				throw new McpError("MCP HTTP server attempted a cross-origin redirect");
			}
			if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
				method = "GET";
			}
			currentUrl = nextUrl;
		}
		if (!resp.ok) {
			const detail = (await resp.text()).slice(0, 500).trim();
			throw new McpError(`the server answered HTTP ${resp.status}${detail ? `: ${detail}` : ""}`);
		}
		this.sessionId = resp.headers.get("mcp-session-id") ?? this.sessionId;
		const ctype = (resp.headers.get("content-type") ?? "").split(";", 1)[0]?.trim();
		const wantedId = "method" in msg && "id" in msg ? msg["id"] : undefined;
		if (ctype === "text/event-stream" && resp.body) {
			try {
				for await (const { data } of iterSse(resp.body, sseAbort.signal, timeoutMs)) {
					this.ingestJsonText(data);
					if (
						wantedId !== undefined &&
						this.inbox.some(
							(m) => m["id"] === wantedId && !("method" in m) && ("result" in m || "error" in m),
						)
					) {
						sseAbort.abort();
						try {
							await resp.body.cancel();
						} catch {
							// Ignore cancel errors on already-closed SSE body.
						}
						break;
					}
				}
			} catch (err) {
				if (!sseAbort.signal.aborted) throw err;
			}
		} else {
			const text = await resp.text();
			if (text.trim()) this.ingestJsonText(text);
		}
	}

	private ingestJsonText(text: string): void {
		try {
			const parsed: unknown = JSON.parse(text);
			const list = Array.isArray(parsed) ? parsed : [parsed];
			for (const item of list) {
				if (isJsonObject(item)) this.inbox.push(item);
			}
		} catch {
			// Skip non-JSON payloads.
		}
	}

	public async receive(_timeoutMs: number): Promise<JsonObject> {
		const msg = this.inbox.shift();
		if (!msg) {
			throw new McpError("the server's answer did not hold the reply that was asked for");
		}
		return msg;
	}

	public isAlive(): boolean {
		return !this.closed;
	}

	public async close(): Promise<void> {
		this.closed = true;
	}
}

export class McpClient {
	private readonly transport: McpTransport;
	private readonly timeoutMs: number;
	private seq = 0;

	public constructor(spec: McpServerSpec, timeoutMs: number = DEFAULT_MCP_TIMEOUT_MS) {
		this.timeoutMs = timeoutMs;
		this.transport = spec.url ? new HttpMcpTransport(spec, timeoutMs) : new StdioMcpTransport(spec);
	}

	public isAlive(): boolean {
		return this.transport.isAlive();
	}

	public async connect(): Promise<void> {
		try {
			const hello = await this.request("initialize", {
				protocolVersion: MCP_PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "freehandts", version: CORE_VERSION },
			});
			if (this.transport instanceof HttpMcpTransport) {
				this.transport.protocolVersion =
					typeof hello["protocolVersion"] === "string" ? hello["protocolVersion"] : MCP_PROTOCOL_VERSION;
			}
			await this.transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		} catch (err) {
			await this.close();
			throw err;
		}
	}

	public async request(method: string, params?: JsonObject, timeoutMs: number = this.timeoutMs): Promise<JsonObject> {
		this.seq += 1;
		const id = this.seq;
		await this.transport.send(
			{
				jsonrpc: "2.0",
				id,
				method,
				...(params ? { params } : {}),
			},
			timeoutMs,
		);
		while (true) {
			const msg = await this.transport.receive(timeoutMs);
			if ("method" in msg) {
				if ("id" in msg && msg["id"] !== undefined) {
					const reply =
						msg["method"] === "ping"
							? { result: {} }
							: { error: { code: -32601, message: "not supported by this client" } };
					await this.transport.send({ jsonrpc: "2.0", id: msg["id"] as JsonValue, ...reply }, timeoutMs);
				}
				continue;
			}
			if (msg["id"] !== id) continue;
			if (msg["error"]) {
				const err = msg["error"];
				throw new McpError(isJsonObject(err) ? String(err["message"] ?? "MCP error") : String(err));
			}
			return isJsonObject(msg["result"]) ? msg["result"] : {};
		}
	}

	public async listTools(timeoutMs: number = this.timeoutMs): Promise<JsonObject[]> {
		const found: JsonObject[] = [];
		let cursor: string | null = null;
		const seenCursors = new Set<string>();
		for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
			const page = await this.request("tools/list", cursor ? { cursor } : undefined, timeoutMs);
			if (Array.isArray(page["tools"])) {
				for (const t of page["tools"]) {
					if (isJsonObject(t) && typeof t["name"] === "string" && t["name"]) {
						found.push(t);
					}
				}
			}
			const rawNext = page["nextCursor"];
			if (rawNext === undefined || rawNext === null || rawNext === "") {
				return found;
			}
			if (typeof rawNext !== "string" || seenCursors.has(rawNext)) {
				throw new McpError("the server returned an invalid or repeated tools/list cursor");
			}
			seenCursors.add(rawNext);
			cursor = rawNext;
		}
		throw new McpError("the server's tool list exceeded 50 pages; the list is incomplete");
	}

	public async callTool(name: string, args: JsonObject, timeoutMs: number = this.timeoutMs): Promise<JsonObject> {
		return await this.request("tools/call", { name, arguments: args }, timeoutMs);
	}

	public async close(): Promise<void> {
		await this.transport.close();
	}
}

function canonicalizePath(targetPath: string): string {
	const abs = resolve(targetPath);
	try {
		return realpathSync(abs);
	} catch {
		const missing: string[] = [];
		let cur = abs;
		while (true) {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			missing.unshift(basename(cur));
			cur = parent;
			try {
				return join(realpathSync(cur), ...missing);
			} catch {
				// Keep walking up until an existing ancestor can be canonicalized.
			}
		}
	}
}

function posixPrivateTmpBase(): string {
	try {
		return realpathSync("/tmp");
	} catch {
		return "/tmp";
	}
}

function ensurePrivateDir(dirPath: string): void {
	if (process.platform === "win32") {
		mkdirSync(dirPath, { recursive: true });
		return;
	}
	let st: Stats | null = null;
	try {
		st = lstatSync(dirPath);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code !== "ENOENT") throw err;
	}
	if (st === null) {
		let created = false;
		try {
			mkdirSync(dirPath, { mode: 0o700 });
			created = true;
		} catch (err) {
			const code = err instanceof Error && "code" in err ? err.code : undefined;
			if (code !== "EEXIST") throw err;
		}
		if (created) {
			chmodSync(dirPath, 0o700);
		}
		st = lstatSync(dirPath);
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new McpError(`MCP socket directory is not a private directory: ${dirPath}`);
	}
	const expectedUid = process.getuid?.();
	if (expectedUid !== undefined && st.uid !== expectedUid) {
		throw new McpError(`MCP socket directory is not owned by the current user: ${dirPath}`);
	}
	if ((st.mode & 0o077) !== 0) {
		throw new McpError(`MCP socket directory permissions are too open: ${dirPath}`);
	}
}

function cleanupStaleEndpoint(endpoint: string): void {
	let st: Stats;
	try {
		st = lstatSync(endpoint);
	} catch (err) {
		const code = err instanceof Error && "code" in err ? err.code : undefined;
		if (code === "ENOENT") return;
		throw err;
	}
	if (st.isSymbolicLink()) {
		throw new McpError(`Refusing to remove symlink at MCP socket path: ${endpoint}`);
	}
	const expectedUid = process.getuid?.();
	if (expectedUid !== undefined && st.uid !== expectedUid) {
		throw new McpError(`Refusing to remove MCP socket owned by another user: ${endpoint}`);
	}
	rmSync(endpoint, { force: true });
}

function endpointFingerprint(name: string, spec: McpServerSpec): { readonly shortName: string; readonly sig: string } {
	const expandedEnv = Object.fromEntries(
		Object.entries(spec.env ?? {})
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => [k, expandEnvPlaceholders(v)]),
	);
	const sig = createHash("sha256")
		.update(
			JSON.stringify({
				name,
				command: spec.command ?? null,
				args: spec.args ?? [],
				cwd: spec.cwd ?? null,
				env: expandedEnv,
			}),
		)
		.digest("hex")
		.slice(0, 12);
	const shortName = name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 20) || "srv";
	return { shortName, sig };
}

export function mcpSocketDirForHome(
	homeDir: string = freehandHome(),
	options?: { readonly create?: boolean },
): string {
	const create = options?.create !== false;
	if (process.platform === "win32") {
		const dir = join(resolve(homeDir), "mcp");
		if (create) mkdirSync(dir, { recursive: true });
		return dir;
	}
	const canonicalHome = canonicalizePath(homeDir);
	const primaryDir = join(canonicalHome, "mcp");
	if (Buffer.byteLength(primaryDir, "utf8") <= MAX_PRIMARY_SOCKET_DIR_BYTES) {
		if (create) {
			try {
				lstatSync(canonicalHome);
			} catch (err) {
				const code = err instanceof Error && "code" in err ? err.code : undefined;
				if (code === "ENOENT") {
					mkdirSync(canonicalHome, { recursive: true });
				} else {
					throw err;
				}
			}
			ensurePrivateDir(primaryDir);
		}
		return primaryDir;
	}
	const uid = process.getuid?.() ?? 0;
	const userRoot = join(posixPrivateTmpBase(), `fht-${uid}`);
	const homeHash = createHash("sha256").update(canonicalHome).digest("hex").slice(0, 8);
	const fallbackDir = join(userRoot, homeHash);
	if (create) {
		ensurePrivateDir(userRoot);
		ensurePrivateDir(fallbackDir);
	}
	return fallbackDir;
}

export function mcpEndpointAddress(name: string, spec: McpServerSpec, homeDir: string = freehandHome()): string {
	const { shortName, sig } = endpointFingerprint(name, spec);
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\freehandts-mcp-${shortName}-${sig}`;
	}
	const socketDir = mcpSocketDirForHome(homeDir);
	const primaryDir = join(canonicalizePath(homeDir), "mcp");
	if (socketDir === primaryDir) {
		return join(socketDir, `${shortName}-${sig}.sock`);
	}
	const shortTag = shortName.replace(/^_+|_+$/g, "").slice(0, 8) || "srv";
	return join(socketDir, `fht-mcp-${shortTag}-${sig}.sock`);
}

export function mcpEndpointLockPath(name: string, spec: McpServerSpec, homeDir: string = freehandHome()): string {
	if (process.platform === "win32") {
		const { shortName, sig } = endpointFingerprint(name, spec);
		return join(mcpSocketDirForHome(homeDir), `${shortName}-${sig}.lock`);
	}
	return mcpEndpointAddress(name, spec, homeDir).replace(/\.sock$/, ".lock");
}

export async function isMcpProxyAlive(endpoint: string, timeoutMs: number = 1_000): Promise<boolean> {
	try {
		const pong = await callMcpProxyEndpoint(endpoint, { op: "ping" }, timeoutMs);
		return pong["ok"] === true;
	} catch {
		return false;
	}
}

export async function callMcpProxyEndpoint(
	endpoint: string,
	payload: JsonObject,
	timeoutMs: number = DEFAULT_MCP_TIMEOUT_MS,
): Promise<JsonObject> {
	return await new Promise<JsonObject>((resolve, reject) => {
		const sock = createConnection(endpoint);
		let raw = "";
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new McpError("MCP proxy timed out"));
		}, timeoutMs);

		sock.on("connect", () => {
			sock.write(`${JSON.stringify(payload)}\n`, "utf8");
		});
		sock.on("data", (chunk: Buffer) => {
			raw += chunk.toString("utf8");
		});
		sock.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		sock.on("close", () => {
			clearTimeout(timer);
			if (!raw.trim()) {
				reject(new McpError("the persistent MCP proxy closed without answering"));
				return;
			}
			try {
				const parsed: unknown = JSON.parse(raw.trim());
				if (!isJsonObject(parsed)) {
					reject(new McpError("invalid MCP proxy response"));
					return;
				}
				if (parsed["error"]) {
					reject(new McpError(String(parsed["error"])));
					return;
				}
				resolve(parsed);
			} catch (err) {
				reject(err);
			}
		});
	});
}

export async function servePersistentMcpDaemon(
	name: string,
	spec: McpServerSpec,
	options?: { readonly homeDir?: string; readonly idleMs?: number },
): Promise<void> {
	const endpoint = mcpEndpointAddress(name, spec, options?.homeDir);
	if (await isMcpProxyAlive(endpoint, 500)) {
		return;
	}
	const bindLockPath = mcpEndpointLockPath(name, spec, options?.homeDir).replace(/\.lock$/, ".bind.lock");
	let client = new McpClient({ ...spec, persistent: false });
	await client.connect();

	let lastActive = Date.now();
	const idleMs = options?.idleMs ?? DAEMON_IDLE_MS;
	let serialChain = Promise.resolve();
	let boundStat: Stats | null = null;

	try {
		let resolveDone!: () => void;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		let idleTimer: ReturnType<typeof setInterval> | null = null;
		const finish = () => {
			if (idleTimer !== null) {
				clearInterval(idleTimer);
				idleTimer = null;
			}
			resolveDone();
		};

		const srv = createServer({ allowHalfOpen: true }, (conn) => {
			lastActive = Date.now();
			let buf = "";
			conn.on("data", (chunk: Buffer) => {
				buf += chunk.toString("utf8");
				if (buf.includes("\n")) {
					const line = buf.split("\n", 1)[0] ?? "{}";
					buf = "";
					serialChain = serialChain.then(async () => {
						lastActive = Date.now();
						let reply: JsonObject;
						try {
							const req: unknown = JSON.parse(line);
							const op = isJsonObject(req) ? req["op"] : null;
							if ((op === "tools" || op === "call") && !client.isAlive()) {
								await client.close();
								client = new McpClient({ ...spec, persistent: false });
								await client.connect();
							}
							if (op === "ping") {
								reply = { ok: true };
							} else if (op === "tools") {
								reply = { tools: await client.listTools() };
							} else if (op === "call" && isJsonObject(req)) {
								const toolName = String(req["tool"] ?? "");
								const toolArgs = isJsonObject(req["arguments"]) ? req["arguments"] : {};
								reply = { result: await client.callTool(toolName, toolArgs) };
							} else if (op === "stop") {
								conn.end('{"ok":true}\n');
								if (idleTimer !== null) {
									clearInterval(idleTimer);
									idleTimer = null;
								}
								srv.close(() => finish());
								return;
							} else {
								reply = { error: `unknown op ${String(op)}` };
							}
						} catch (err) {
							reply = { error: err instanceof Error ? err.message : String(err) };
						}
						conn.end(`${JSON.stringify(reply)}\n`, "utf8");
					});
				}
			});
		});

		const bindResult = await withFileLock(
			bindLockPath,
			async () => {
				if (await isMcpProxyAlive(endpoint, 500)) {
					return "already_running" as const;
				}
				if (process.platform !== "win32") {
					cleanupStaleEndpoint(endpoint);
				}
				const listenTarget =
					process.platform !== "win32"
						? join(dirname(endpoint), `.b-${process.pid.toString(36)}-${randomBytes(3).toString("hex")}.s`)
						: endpoint;
				return await new Promise<Stats | null>((resolveBind, rejectBind) => {
					const onError = (err: Error) => {
						srv.off("listening", onListening);
						if (listenTarget !== endpoint) {
							rmSync(listenTarget, { force: true });
						}
						rejectBind(err);
					};
					const onListening = () => {
						srv.off("error", onError);
						if (process.platform !== "win32") {
							try {
								chmodSync(listenTarget, 0o600);
							} catch {
								// Ignore chmod failures.
							}
							try {
								if (listenTarget !== endpoint) {
									renameSync(listenTarget, endpoint);
								}
								resolveBind(lstatSync(endpoint));
							} catch (err) {
								if (listenTarget !== endpoint) {
									rmSync(listenTarget, { force: true });
								}
								rejectBind(err instanceof Error ? err : new Error(String(err)));
							}
						} else {
							resolveBind(null);
						}
					};
					srv.once("error", onError);
					srv.once("listening", onListening);
					const prevUmask = process.platform !== "win32" ? process.umask(0o177) : null;
					try {
						srv.listen(listenTarget);
					} finally {
						if (prevUmask !== null) process.umask(prevUmask);
					}
				});
			},
			{ timeoutMs: 15_000 },
		);

		if (bindResult === "already_running") {
			return;
		}
		boundStat = bindResult;
		srv.on("error", () => {
			srv.close(() => finish());
		});

		idleTimer = setInterval(() => {
			if (Date.now() - lastActive >= idleMs) {
				if (idleTimer !== null) {
					clearInterval(idleTimer);
					idleTimer = null;
				}
				srv.close(() => finish());
			}
		}, Math.min(5_000, Math.max(200, Math.floor(idleMs / 4))));

		await done;
	} finally {
		await client.close();
		if (process.platform !== "win32" && boundStat !== null) {
			try {
				const cur = lstatSync(endpoint);
				if (cur.dev === boundStat.dev && cur.ino === boundStat.ino) {
					rmSync(endpoint, { force: true });
				}
			} catch {
				// Socket already removed.
			}
		}
	}
}

export function formatMcpToolResultText(result: JsonObject, saveDir?: string): string {
	const out: string[] = [];
	const parts = Array.isArray(result["content"]) ? result["content"] : [];
	for (const part of parts) {
		if (!isJsonObject(part)) continue;
		const kind = part["type"];
		if (kind === "text") {
			out.push(String(part["text"] ?? ""));
		} else if ((kind === "image" || kind === "audio") && typeof part["data"] === "string") {
			const mime = typeof part["mimeType"] === "string" ? part["mimeType"] : "application/octet-stream";
			const subtype = mime.includes("/") ? (mime.split("/", 2)[1] ?? "bin") : mime;
			const rawExt = (subtype.split("+", 1)[0] ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
			const ext = SAFE_EXT_RE.test(rawExt) ? rawExt : "bin";
			const folder = saveDir ?? mkdtempSync(join(tmpdir(), "freehandts-mcp-"));
			const filePath = join(folder, `${kind}-${out.length + 1}.${ext}`);
			writeFileSync(filePath, Buffer.from(part["data"], "base64"));
			out.push(`[${kind} (${mime}) saved to ${filePath}]`);
		} else if (kind === "resource" && isJsonObject(part["resource"])) {
			const res = part["resource"];
			out.push(typeof res["text"] === "string" ? res["text"] : `[resource ${String(res["uri"] ?? "")}]`);
		} else if (kind === "resource_link") {
			out.push(`[resource ${String(part["uri"] ?? "")}]`);
		} else {
			out.push(JSON.stringify(part));
		}
	}
	if (out.length === 0 && result["structuredContent"] !== undefined) {
		out.push(JSON.stringify(result["structuredContent"], null, 1));
	}
	return out.join("\n");
}
