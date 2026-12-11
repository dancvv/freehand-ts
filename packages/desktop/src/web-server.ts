import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_VERSION, freehandHome, isJsonObject } from "@freehandts/core";
import { ExternalTurn } from "./external-turn.js";
import { registerHostChannels, type HostTransport, type HostWindowContext } from "./host-runtime.js";
import { projectPath } from "./paths.js";
import { channels, type ArtifactImage, type ArtifactPreview, type DesktopUpdate, type Reply, type Workspace } from "./protocol.js";
import { decodeRpcValue, encodeRpcValue } from "./rpc-wire.js";
import { SettingsRequiredError } from "./settings.js";
import { createWebUpdates } from "./updates.js";
import { webPreviewChannels, type WebPreviewConfig } from "./web-preview-protocol.js";
import { parseBlockedPortsEnv, parseLocalPreviewUrl } from "./web-preview-url.js";
import { WebTicketStore, type WebTicketScope, type WebTicketStoreOptions } from "./web-tickets.js";
import { windowChannels } from "./window-protocol.js";
import { assertSessionTargetField, assertWindowSelectedSession } from "./window-state.js";
import { DesktopWorkspace, errorMessage } from "./workspace.js";

const MAX_RPC_BODY_BYTES = 32 * 1024 * 1024;
const MAX_TICKET_BODY_BYTES = 16 * 1024;
const CLIENT_WINDOW_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
export const SSE_RING_MAX_FRAMES = 256;
export const SSE_RING_MAX_BYTES = 2 * 1024 * 1024;

const STATIC_MIME: Readonly<Record<string, string>> = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".woff2": "font/woff2",
	".png": "image/png",
	".ico": "image/png",
};

const ALLOWED_TOP_LEVEL_ASSETS = new Set([
	"renderer.bundle.js",
	"web-bridge.js",
	"style.css",
	"Temml-Local.css",
	"Temml.woff2",
	"message-content.css",
	"session-library.css",
	"conversation-find.css",
	"workbench-feature.css",
	"git-workbench.css",
	"xterm.css",
	"app-icon.png",
]);

export interface StartWebServerOptions {
	readonly port?: number;
	readonly host?: string;
	readonly projectDir?: string;
	readonly stateFile?: string;
	readonly distDir?: string;
	readonly token?: string;
	readonly appVersion?: string;
	readonly sseRingMaxFrames?: number;
	readonly sseRingMaxBytes?: number;
	readonly ticketOptions?: WebTicketStoreOptions;
}

export interface RunningWebServer {
	readonly port: number;
	readonly host: string;
	readonly token: string;
	readonly baseUrl: string;
	readonly launchUrl: string;
	readonly closeSseClients: (clientKey?: string) => number;
	readonly close: () => Promise<void>;
}

interface SseRingEntry {
	readonly seq: number;
	readonly frame: string;
	readonly bytes: number;
}

interface WebClientWindow extends HostWindowContext {
	readonly clientKey: string;
	readonly external: ExternalTurn;
	readonly sseClients: Set<ServerResponse>;
	sseSeq: number;
	readonly sseRing: SseRingEntry[];
	sseRingBytes: number;
	copiedText?: string;
}

function parseSseEventId(
	raw: string,
	expectedEpoch: string,
): { readonly matchedEpoch: boolean; readonly seq: number | null } {
	const sepIdx = raw.indexOf(":");
	if (sepIdx <= 0) return { matchedEpoch: false, seq: null };
	const epoch = raw.slice(0, sepIdx);
	const seqRaw = raw.slice(sepIdx + 1);
	if (!/^\d+$/.test(seqRaw)) return { matchedEpoch: false, seq: null };
	const seq = Number(seqRaw);
	if (!Number.isSafeInteger(seq) || seq < 0) return { matchedEpoch: false, seq: null };
	return { matchedEpoch: epoch === expectedEpoch, seq };
}

type RpcHandler = (value: unknown, win: WebClientWindow) => unknown | Promise<unknown>;

function safeTokenEqual(candidate: string, expected: string): boolean {
	const a = Buffer.from(candidate, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function normalizeClientKey(rawClientKey: string | undefined): string {
	return rawClientKey && CLIENT_WINDOW_ID_RE.test(rawClientKey) ? rawClientKey : "web_default_window";
}

function isJsonContentType(header: string | undefined): boolean {
	if (!header) return false;
	const mediaType = header.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	return mediaType === "application/json";
}

function isSameOriginHeader(req: IncomingMessage, hostHeader: string): boolean {
	const origin = req.headers.origin;
	if (!origin) return true;
	return origin === `http://${hostHeader}` || origin === `https://${hostHeader}`;
}

function isLoopbackHost(host: string): boolean {
	const lower = host.toLowerCase();
	return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function hostUrlPart(host: string): string {
	return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function allowedHostValues(host: string, port: number): Set<string> {
	const values = new Set<string>([`${hostUrlPart(host)}:${port}`]);
	if (isLoopbackHost(host)) {
		values.add(`127.0.0.1:${port}`);
		values.add(`localhost:${port}`);
		values.add(`[::1]:${port}`);
	}
	return values;
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<string> {
	return new Promise((resolveBody, rejectBody) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let tooLarge = false;
		req.on("data", (chunk: Buffer) => {
			if (tooLarge) return;
			total += chunk.byteLength;
			if (total > maxBytes) {
				tooLarge = true;
				rejectBody(Object.assign(new Error("Request body too large."), { statusCode: 413 }));
				req.resume();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!tooLarge) resolveBody(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", rejectBody);
	});
}

function patchIndexHtmlForWeb(template: string): string {
	let patched = template.replace(
		/(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*?)(")/i,
		(_match, prefix: string, content: string, suffix: string) => {
			let updated = content;
			if (!updated.includes("connect-src")) {
				updated = `${updated}; connect-src 'self'`;
			}
			updated = updated.replace(/\bimg-src\s+data:/i, "img-src 'self' data: blob:");
			updated = updated.replace(/\bframe-src\s+(?!'self')/i, "frame-src 'self' ");
			return `${prefix}${updated}${suffix}`;
		},
	);
	patched = patched.replace(
		'<script type="module" src="renderer.bundle.js"></script>',
		'<script src="web-bridge.js"></script>\n\t<script type="module" src="renderer.bundle.js"></script>',
	);
	return patched;
}

function isInsideDir(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && !rel.includes("\0");
}

function spawnDetached(command: string, args: readonly string[]): void {
	const child = spawn(command, args, { stdio: "ignore", detached: true });
	child.unref();
}

export async function startWebServer(options: StartWebServerOptions = {}): Promise<RunningWebServer> {
	const host = options.host?.trim() || "127.0.0.1";
	const requestedPort = options.port ?? 0;
	const token = options.token || randomBytes(32).toString("base64url");
	const distDir = realpathSync(options.distDir ?? dirname(fileURLToPath(import.meta.url)));
	const indexHtml = patchIndexHtmlForWeb(readFileSync(join(distDir, "index.html"), "utf8"));
	const homeDir = freehandHome();
	mkdirSync(homeDir, { recursive: true });
	const stateFile = options.stateFile ?? join(homeDir, "web-workspace.json");
	const loopback = isLoopbackHost(host);

	const windowsByClientKey = new Map<string, WebClientWindow>();
	const handlers = new Map<string, RpcHandler>();
	const tickets = new WebTicketStore(options.ticketOptions);
	const serverEpoch = randomBytes(8).toString("hex");
	const ringMaxFrames = Math.max(0, Math.min(SSE_RING_MAX_FRAMES, options.sseRingMaxFrames ?? SSE_RING_MAX_FRAMES));
	const ringMaxBytes = Math.max(0, Math.min(SSE_RING_MAX_BYTES, options.sseRingMaxBytes ?? SSE_RING_MAX_BYTES));
	let boundPort = 0;

	const appendSseRing = (win: WebClientWindow, seq: number, frame: string): void => {
		const bytes = Buffer.byteLength(frame, "utf8");
		if (ringMaxFrames <= 0 || ringMaxBytes <= 0 || bytes > ringMaxBytes) {
			win.sseRing.length = 0;
			win.sseRingBytes = 0;
			return;
		}
		win.sseRing.push({ seq, frame, bytes });
		win.sseRingBytes += bytes;
		while (win.sseRing.length > ringMaxFrames || win.sseRingBytes > ringMaxBytes) {
			const evicted = win.sseRing.shift();
			if (!evicted) break;
			win.sseRingBytes = Math.max(0, win.sseRingBytes - evicted.bytes);
		}
	};

	const sendSseToWindow = (win: WebClientWindow, channel: string, payload: unknown): void => {
		const seq = ++win.sseSeq;
		const frame = `id: ${serverEpoch}:${seq}\ndata: ${JSON.stringify({ channel, payload: encodeRpcValue(payload) })}\n\n`;
		appendSseRing(win, seq, frame);
		if (win.sseClients.size === 0) return;
		for (const res of [...win.sseClients]) {
			if (res.writableEnded || res.destroyed) {
				win.sseClients.delete(res);
				continue;
			}
			try {
				res.write(frame);
			} catch {
				win.sseClients.delete(res);
			}
		}
	};

	const broadcastChannel = (channel: string, payload: unknown): void => {
		for (const win of windowsByClientKey.values()) {
			sendSseToWindow(win, channel, payload);
		}
	};

	const workspace = new DesktopWorkspace(stateFile, (event: DesktopUpdate) => {
		for (const win of windowsByClientKey.values()) {
			if (event.change.kind === "settled" || event.change.kind === "title") {
				let perWindowView = event.change.view;
				try {
					perWindowView = workspace.view(win.id);
				} catch {
					perWindowView = null;
				}
				sendSseToWindow(win, channels.update, {
					...event,
					change: { ...event.change, view: perWindowView },
				});
			} else {
				sendSseToWindow(win, channels.update, event);
			}
		}
	});

	if (options.projectDir) {
		const resolvedProject = projectPath(resolve(options.projectDir));
		if (existsSync(resolvedProject)) {
			try {
				if (resolvedProject === workspace.currentProject()) workspace.ensureProject(resolvedProject);
				else workspace.setProject(resolvedProject);
			} catch {
				/* keep existing workspace if projectDir cannot be set */
			}
		}
	}

	const ensureClientWindow = (rawClientKey: string | undefined): WebClientWindow => {
		const clientKey = normalizeClientKey(rawClientKey);
		let existing = windowsByClientKey.get(clientKey);
		if (existing) return existing;
		const workspaceWindowId = workspace.registerWindow();
		const sseClients = new Set<ServerResponse>();
		const win: WebClientWindow = {
			id: workspaceWindowId,
			clientKey,
			sseClients,
			sseSeq: 0,
			sseRing: [],
			sseRingBytes: 0,
			external: new ExternalTurn(
				(sessionId) => workspace.externalWork(sessionId),
				(update) => sendSseToWindow(win, channels.externalUpdate, update),
			),
			noteCopiedText: (text) => {
				win.copiedText = text;
			},
		};
		windowsByClientKey.set(clientKey, win);
		return win;
	};

	const transport: HostTransport<WebClientWindow> = {
		handle(channel, action) {
			handlers.set(channel, action);
		},
		handleSessionBound(channel, action, field = "sessionId") {
			handlers.set(channel, (value, win) => {
				const selected = workspace.selectedSession(win.id);
				if (field === "value") {
					assertWindowSelectedSession(selected, value);
				} else {
					assertSessionTargetField(selected, value, field);
				}
				return action(value, win);
			});
		},
		scopedHandler(requireSessionField = false) {
			return (channel, action) => {
				handlers.set(channel, (value, win) => {
					if (requireSessionField && isJsonObject(value) && "sessionId" in value) {
						assertSessionTargetField(workspace.selectedSession(win.id), value, "sessionId");
					}
					return action(value);
				});
			};
		},
		broadcastChannel,
	};

	// Register window & external-turn core channels
	transport.handle(windowChannels.dismissFollowUp, (value, win) => {
		assertSessionTargetField(workspace.selectedSession(win.id), value);
		return workspace.dismissFollowUp(value);
	});
	transport.handle(channels.externalOwner, (id, win) => {
		const sessionId = assertWindowSelectedSession(workspace.selectedSession(win.id), id);
		return win.external.owner(sessionId);
	});
	transport.handle(channels.watchExternal, (value, win) => {
		if (value !== null) {
			assertSessionTargetField(workspace.selectedSession(win.id), value, "id");
		}
		return win.external.watch(value);
	});

	// Register web preview channels without Electron
	const blockedPorts = (): readonly number[] => {
		const merged = new Set<number>(parseBlockedPortsEnv(process.env));
		if (boundPort > 0) merged.add(boundPort);
		return [...merged];
	};
	transport.handle(webPreviewChannels.config, (): WebPreviewConfig => ({ blockedPorts: blockedPorts() }));
	transport.handle(webPreviewChannels.openExternal, (value) => {
		const rawUrl = isJsonObject(value) ? value["url"] : value;
		const parsed = parseLocalPreviewUrl(rawUrl, { blockedPorts: blockedPorts(), allowIpv6Literal: true });
		if (!parsed.ok) throw new Error(parsed.error);
	});

	const runtime = registerHostChannels({
		workspace,
		transport,
		platform: {
			appVersion: options.appVersion ?? CORE_VERSION,
			stateFile,
			protectedDirs: [dirname(stateFile)],
			nativeImage: null,
			pickDirectory: async () => null,
			pickFiles: async () => null,
			saveFile: async () => null,
			chooseTrust: async (_win, path, selectProject, payload) => {
				if (workspace.busy) return null;
				const explicit = isJsonObject(payload) && typeof payload["trust"] === "boolean" ? payload["trust"] : null;
				// Never auto-trust implicitly; only trust when explicitly confirmed by the user.
				return await workspace.applyTrust(path, explicit === true, selectProject);
			},
			copyText: (text, win) => {
				win.noteCopiedText?.(text);
			},
			revealPath: (target) => {
				if (!loopback) throw new Error("Show in folder is only available on the local machine.");
				if (process.platform === "darwin") spawnDetached("open", ["-R", target]);
				else if (process.platform === "win32") spawnDetached("explorer", [`/select,${target}`]);
				else spawnDetached("xdg-open", [dirname(target)]);
			},
			openPath: async (target) => {
				if (!loopback) return "Opening local apps is only available on the local machine.";
				if (process.platform === "darwin") spawnDetached("open", [target]);
				else if (process.platform === "win32") spawnDetached("cmd", ["/c", "start", "", target]);
				else spawnDetached("xdg-open", [target]);
				return "";
			},
			openExternal: async () => {
				// Browser opens validated external links directly in a new tab.
			},
			allowExternalEditor: loopback,
			checkUpdates: createWebUpdates({ currentVersion: options.appVersion ?? CORE_VERSION }),
		},
	});

	const buildScopedArtifactUrl = (
		endpoint: "/api/artifact-image" | "/api/artifact-pdf",
		scopeKind: "artifact-image" | "artifact-pdf",
		sessionId: string,
		resolvedPath: string,
		windowId: string,
	): string => {
		const { ticket } = tickets.issue({
			kind: scopeKind,
			sessionId,
			path: resolvedPath,
			windowId,
		});
		const params = new URLSearchParams({
			sessionId,
			path: resolvedPath,
			windowId,
			ticket,
		});
		return `${endpoint}?${params.toString()}`;
	};

	const baseArtifactImageHandler = handlers.get(channels.artifactImage);
	if (baseArtifactImageHandler) {
		handlers.set(channels.artifactImage, async (value, win) => {
			const image = (await baseArtifactImageHandler(value, win)) as ArtifactImage;
			const sessionId = isJsonObject(value) && typeof value["sessionId"] === "string" ? value["sessionId"] : "";
			if (!sessionId || !image || image.kind !== "image") return image;
			return {
				...image,
				dataUrl: buildScopedArtifactUrl("/api/artifact-image", "artifact-image", sessionId, image.path, win.clientKey),
			};
		});
	}

	const baseArtifactPreviewHandler = handlers.get(channels.artifactPreview);
	if (baseArtifactPreviewHandler) {
		handlers.set(channels.artifactPreview, async (value, win) => {
			const preview = (await baseArtifactPreviewHandler(value, win)) as ArtifactPreview;
			const sessionId = isJsonObject(value) && typeof value["sessionId"] === "string" ? value["sessionId"] : "";
			if (!sessionId || !preview) return preview;
			if (preview.kind === "image") {
				return {
					...preview,
					dataUrl: buildScopedArtifactUrl("/api/artifact-image", "artifact-image", sessionId, preview.path, win.clientKey),
				};
			}
			if (preview.kind === "pdf") {
				return {
					...preview,
					bytes: new Uint8Array(0),
					pdfUrl: buildScopedArtifactUrl("/api/artifact-pdf", "artifact-pdf", sessionId, preview.path, win.clientKey),
				};
			}
			return preview;
		});
	}

	const isMasterAuthenticated = (req: IncomingMessage): boolean => {
		const auth = req.headers.authorization;
		if (auth && auth.startsWith("Bearer ")) {
			const bearer = auth.slice(7).trim();
			if (bearer && safeTokenEqual(bearer, token)) return true;
		}
		return false;
	};

	const sendJson = (
		res: ServerResponse,
		status: number,
		body: unknown,
		extraHeaders: Record<string, string> = {},
	): void => {
		const payload = Buffer.from(JSON.stringify(body), "utf8");
		res.writeHead(status, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(payload.byteLength),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			...extraHeaders,
		});
		res.end(payload);
	};

	const sendText = (res: ServerResponse, status: number, text: string, contentType = "text/plain; charset=utf-8"): void => {
		const payload = Buffer.from(text, "utf8");
		res.writeHead(status, {
			"Content-Type": contentType,
			"Content-Length": String(payload.byteLength),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
		});
		res.end(payload);
	};

	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const hostHeader = req.headers.host ?? "";
		if (!allowedHostValues(host, boundPort).has(hostHeader)) {
			sendText(res, 403, "Forbidden host.");
			return;
		}
		const url = new URL(req.url ?? "/", `http://${hostHeader}`);
		const pathname = url.pathname;

		// Never accept or propagate the master token in query parameters.
		if (url.searchParams.has("token")) {
			sendText(res, 400, "Pass the token in the URL fragment (#token=...), not the query string.");
			return;
		}

		// Shell HTML page (master token arrives client-side via #token=... fragment into sessionStorage)
		if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
			const payload = Buffer.from(indexHtml, "utf8");
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": String(payload.byteLength),
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			});
			res.end(payload);
			return;
		}

		// Issue narrow, short-lived, read-only scoped tickets (requires master Bearer token)
		if (req.method === "POST" && pathname === "/api/ticket") {
			if (!isMasterAuthenticated(req)) {
				sendJson(res, 401, { ok: false, error: "Unauthorized." });
				return;
			}
			if (!isSameOriginHeader(req, hostHeader)) {
				sendJson(res, 403, { ok: false, error: "Cross-origin request rejected." });
				return;
			}
			if (!isJsonContentType(req.headers["content-type"])) {
				sendJson(res, 415, { ok: false, error: "Content-Type must be application/json." });
				return;
			}
			let rawBody: string;
			try {
				rawBody = await readJsonBody(req, MAX_TICKET_BODY_BYTES);
			} catch (error) {
				const status = typeof (error as { statusCode?: number }).statusCode === "number"
					? (error as { statusCode: number }).statusCode
					: 400;
				sendJson(res, status, { ok: false, error: errorMessage(error) });
				return;
			}
			let parsedBody: Record<string, unknown>;
			try {
				const parsed = JSON.parse(rawBody || "{}");
				if (!isJsonObject(parsed)) {
					sendJson(res, 400, { ok: false, error: "Invalid ticket request." });
					return;
				}
				parsedBody = parsed;
			} catch {
				sendJson(res, 400, { ok: false, error: "Invalid JSON body." });
				return;
			}
			const scopeName = parsedBody["scope"];
			const windowHeader = typeof req.headers["x-freehand-window-id"] === "string"
				? req.headers["x-freehand-window-id"]
				: undefined;
			const rawWindowId = typeof parsedBody["windowId"] === "string" ? parsedBody["windowId"] : windowHeader;
			const windowId = normalizeClientKey(rawWindowId);
			const held = typeof parsedBody["held"] === "string" ? parsedBody["held"] : undefined;

			let ticketScope: WebTicketScope;
			if (scopeName === "events") {
				ticketScope = { kind: "events", windowId };
			} else if (
				scopeName === "artifact-download" ||
				scopeName === "artifact-image" ||
				scopeName === "artifact-pdf"
			) {
				const sessionId = typeof parsedBody["sessionId"] === "string" ? parsedBody["sessionId"].trim() : "";
				const artifactPath = typeof parsedBody["path"] === "string" ? parsedBody["path"] : "";
				if (!sessionId || sessionId.length > 256 || !artifactPath || artifactPath.length > 4096 || artifactPath.includes("\0")) {
					sendJson(res, 400, { ok: false, error: "Invalid artifact ticket scope." });
					return;
				}
				ticketScope = { kind: scopeName, sessionId, path: artifactPath, windowId };
			} else {
				sendJson(res, 400, { ok: false, error: "Unsupported ticket scope." });
				return;
			}

			const issued = tickets.issue(ticketScope, held);
			sendJson(res, 200, { ok: true, ticket: issued.ticket, expiresInMs: issued.expiresInMs });
			return;
		}

		// SSE event stream (per-window monotonic IDs, bounded ring replay, durable resync on gap/restart)
		if (req.method === "GET" && pathname === "/api/events") {
			if (!isSameOriginHeader(req, hostHeader)) {
				sendJson(res, 403, { ok: false, error: "Cross-origin request rejected." });
				return;
			}
			const rawClientKey = url.searchParams.get("windowId") ?? undefined;
			const clientKey = normalizeClientKey(rawClientKey);
			const ticket = url.searchParams.get("ticket");
			const allowed =
				isMasterAuthenticated(req) ||
				tickets.verify(ticket, { kind: "events", windowId: clientKey });
			if (!allowed) {
				sendJson(res, 401, { ok: false, error: "Unauthorized." });
				return;
			}
			const win = ensureClientWindow(clientKey);
			res.socket?.setNoDelay?.(true);
			res.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});
			res.write("retry: 500\n");

			const headerLastId = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"].trim() : "";
			const queryLastId = (url.searchParams.get("lastEventId") ?? "").trim();
			const rawLastId = headerLastId || queryLastId;
			const forceResync = url.searchParams.get("resync") === "1";

			const writeResync = (resetRevision: boolean): void => {
				let resyncView: Workspace | null = null;
				try {
					resyncView = workspace.view(win.id);
				} catch {
					resyncView = null;
				}
				const payload = encodeRpcValue({ view: resyncView, resetRevision });
				res.write(`id: ${serverEpoch}:${win.sseSeq}\ndata: ${JSON.stringify({ channel: channels.sseResync, payload })}\n\n`);
			};

			if (!rawLastId && !forceResync) {
				res.write(`event: connected\nid: ${serverEpoch}:${win.sseSeq}\ndata: {}\n\n`);
			} else if (forceResync) {
				writeResync(true);
			} else {
				const parsed = parseSseEventId(rawLastId, serverEpoch);
				if (parsed.matchedEpoch && parsed.seq === win.sseSeq) {
					res.write(`event: connected\nid: ${serverEpoch}:${win.sseSeq}\ndata: {}\n\n`);
				} else if (
					parsed.matchedEpoch &&
					parsed.seq !== null &&
					parsed.seq < win.sseSeq &&
					win.sseRing.length > 0 &&
					win.sseRing[0]!.seq <= parsed.seq + 1 &&
					win.sseRing[win.sseRing.length - 1]!.seq === win.sseSeq
				) {
					for (const entry of win.sseRing) {
						if (entry.seq > parsed.seq) {
							res.write(entry.frame);
						}
					}
				} else {
					const resetRevision = !parsed.matchedEpoch || (parsed.seq !== null && parsed.seq > win.sseSeq);
					writeResync(resetRevision);
				}
			}

			res.flushHeaders?.();
			win.sseClients.add(res);
			let cleaned = false;
			const timer = setInterval(() => {
				if (res.writableEnded || res.destroyed) {
					cleanup();
					return;
				}
				try {
					res.write(": ping\n\n");
				} catch {
					cleanup();
				}
			}, 25_000);
			const cleanup = (): void => {
				if (cleaned) return;
				cleaned = true;
				clearInterval(timer);
				win.sseClients.delete(res);
			};
			req.on("close", cleanup);
			res.on("close", cleanup);
			return;
		}

		// Authenticated artifact download for browser Save As (short-lived single-use scoped ticket or master Bearer)
		if (req.method === "GET" && pathname === "/api/artifact-download") {
			if (!isSameOriginHeader(req, hostHeader)) {
				sendText(res, 403, "Cross-origin request rejected.");
				return;
			}
			const sessionId = url.searchParams.get("sessionId") ?? "";
			const artifactPath = url.searchParams.get("path") ?? "";
			const clientKey = normalizeClientKey(url.searchParams.get("windowId") ?? undefined);
			const ticket = url.searchParams.get("ticket");
			const allowed =
				isMasterAuthenticated(req) ||
				tickets.verify(ticket, { kind: "artifact-download", sessionId, path: artifactPath, windowId: clientKey });
			if (!allowed) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			const win = ensureClientWindow(clientKey);
			try {
				const exported = await workspace.runInWindow(win.id, () =>
					runtime.readBoundArtifactExport({ sessionId, path: artifactPath }),
				);
				const safeName = exported.resolved.name.replace(/[^\x20-\x7e]|["\\]/g, "_") || "download";
				res.writeHead(200, {
					"Content-Type": "application/octet-stream",
					"Content-Length": String(exported.bytes.byteLength),
					"Content-Disposition": `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(exported.resolved.name)}`,
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
				});
				res.end(exported.bytes);
			} catch (error) {
				sendText(res, 400, errorMessage(error));
			}
			return;
		}

		// Read-only scoped artifact image endpoint (short-lived scoped ticket or master Bearer)
		if (req.method === "GET" && pathname === "/api/artifact-image") {
			if (!isSameOriginHeader(req, hostHeader)) {
				sendText(res, 403, "Cross-origin request rejected.");
				return;
			}
			const sessionId = url.searchParams.get("sessionId") ?? "";
			const artifactPath = url.searchParams.get("path") ?? "";
			const clientKey = normalizeClientKey(url.searchParams.get("windowId") ?? undefined);
			const ticket = url.searchParams.get("ticket");
			const allowed =
				isMasterAuthenticated(req) ||
				tickets.verify(ticket, { kind: "artifact-image", sessionId, path: artifactPath, windowId: clientKey });
			if (!allowed) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			const win = ensureClientWindow(clientKey);
			try {
				const image = await workspace.runInWindow(win.id, () =>
					runtime.readBoundArtifactImage({ sessionId, path: artifactPath }),
				);
				res.writeHead(200, {
					"Content-Type": image.mime,
					"Content-Length": String(image.bytes.byteLength),
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
					"Content-Security-Policy": "default-src 'none'; sandbox",
				});
				res.end(image.bytes);
			} catch (error) {
				sendText(res, 400, errorMessage(error));
			}
			return;
		}

		// Read-only scoped artifact PDF endpoint (short-lived scoped ticket or master Bearer)
		if (req.method === "GET" && pathname === "/api/artifact-pdf") {
			if (!isSameOriginHeader(req, hostHeader)) {
				sendText(res, 403, "Cross-origin request rejected.");
				return;
			}
			const sessionId = url.searchParams.get("sessionId") ?? "";
			const artifactPath = url.searchParams.get("path") ?? "";
			const clientKey = normalizeClientKey(url.searchParams.get("windowId") ?? undefined);
			const ticket = url.searchParams.get("ticket");
			const allowed =
				isMasterAuthenticated(req) ||
				tickets.verify(ticket, { kind: "artifact-pdf", sessionId, path: artifactPath, windowId: clientKey });
			if (!allowed) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			const win = ensureClientWindow(clientKey);
			try {
				const pdf = await workspace.runInWindow(win.id, () =>
					runtime.readBoundArtifactPdf({ sessionId, path: artifactPath }),
				);
				res.writeHead(200, {
					"Content-Type": "application/pdf",
					"Content-Length": String(pdf.bytes.byteLength),
					"Content-Disposition": "inline",
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
					"Content-Security-Policy": "sandbox; frame-ancestors 'self'",
				});
				res.end(pdf.bytes);
			} catch (error) {
				sendText(res, 400, errorMessage(error));
			}
			return;
		}

		// Authenticated session export (HTML / Markdown) for browser download (master Bearer only)
		if (req.method === "GET" && pathname === "/api/session-export") {
			if (!isMasterAuthenticated(req)) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			if (!isSameOriginHeader(req, hostHeader)) {
				sendText(res, 403, "Cross-origin request rejected.");
				return;
			}
			const sessionId = url.searchParams.get("sessionId") ?? "";
			const format = url.searchParams.get("format") ?? "";
			const windowHeader = typeof req.headers["x-freehand-window-id"] === "string"
				? req.headers["x-freehand-window-id"]
				: undefined;
			const win = ensureClientWindow(windowHeader ?? (url.searchParams.get("windowId") ?? undefined));
			try {
				const rendered = workspace.runInWindow(win.id, () =>
					runtime.renderSessionExport({ sessionId, format }),
				);
				const bytes = Buffer.from(rendered.content, "utf8");
				const safeName = rendered.defaultFilename.replace(/["\\\r\n/]/g, "_");
				const contentType = rendered.format === "html" ? "text/html; charset=utf-8" : "text/markdown; charset=utf-8";
				res.writeHead(200, {
					"Content-Type": contentType,
					"Content-Length": String(bytes.byteLength),
					"Content-Disposition": `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(rendered.defaultFilename)}`,
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
					...(rendered.format === "html" ? { "Content-Security-Policy": "sandbox" } : {}),
					"X-Freehand-Export-Filename": encodeURIComponent(rendered.defaultFilename),
					"X-Freehand-Export-Bytes": String(bytes.byteLength),
					"X-Freehand-Export-Session-Id": rendered.sessionId,
				});
				res.end(bytes);
			} catch (error) {
				sendText(res, 400, errorMessage(error));
			}
			return;
		}

		// Authenticated saved drafts export (JSON) for browser download (master Bearer only)
		if (req.method === "GET" && pathname === "/api/drafts-export") {
			if (!isMasterAuthenticated(req)) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			if (!isSameOriginHeader(req, hostHeader)) {
				sendText(res, 403, "Cross-origin request rejected.");
				return;
			}
			const windowHeader = typeof req.headers["x-freehand-window-id"] === "string"
				? req.headers["x-freehand-window-id"]
				: undefined;
			const win = ensureClientWindow(windowHeader ?? (url.searchParams.get("windowId") ?? undefined));
			try {
				const exported = workspace.runInWindow(win.id, () => runtime.buildDraftExport());
				const bytes = Buffer.from(exported.content, "utf8");
				const safeName = exported.filename.replace(/["\\\r\n/]/g, "_");
				res.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Length": String(bytes.byteLength),
					"Content-Disposition": `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
					"X-Freehand-Export-Filename": encodeURIComponent(exported.filename),
					"X-Freehand-Drafts-Count": String(exported.draftsCount),
					"X-Freehand-Unreadable-Count": String(exported.unreadableCount),
				});
				res.end(bytes);
			} catch (error) {
				sendText(res, 400, errorMessage(error));
			}
			return;
		}

		// RPC endpoint (master Bearer token only; tickets and cookies are never accepted)
		if (req.method === "POST" && pathname.startsWith("/api/rpc/")) {
			if (!isMasterAuthenticated(req)) {
				sendJson(res, 401, { ok: false, error: "Unauthorized." });
				return;
			}
			if (!isSameOriginHeader(req, hostHeader)) {
				sendJson(res, 403, { ok: false, error: "Cross-origin request rejected." });
				return;
			}
			if (!isJsonContentType(req.headers["content-type"])) {
				sendJson(res, 415, { ok: false, error: "Content-Type must be application/json." });
				return;
			}
			let channel: string;
			try {
				channel = decodeURIComponent(pathname.slice("/api/rpc/".length));
			} catch {
				sendJson(res, 400, { ok: false, error: "Invalid RPC channel." });
				return;
			}
			const handler = handlers.get(channel);
			if (!handler) {
				sendJson(res, 404, { ok: false, error: `Unknown channel: ${channel}` });
				return;
			}
			let rawBody: string;
			try {
				rawBody = await readJsonBody(req, MAX_RPC_BODY_BYTES);
			} catch (error) {
				const status = typeof (error as { statusCode?: number }).statusCode === "number"
					? (error as { statusCode: number }).statusCode
					: 400;
				sendJson(res, status, { ok: false, error: errorMessage(error) });
				return;
			}
			let parsedBody: Record<string, unknown> = {};
			if (rawBody.trim()) {
				try {
					const parsed = JSON.parse(rawBody);
					if (isJsonObject(parsed)) parsedBody = parsed;
				} catch {
					sendJson(res, 400, { ok: false, error: "Invalid JSON body." });
					return;
				}
			}
			const value = "value" in parsedBody ? decodeRpcValue(parsedBody["value"]) : undefined;
			const windowHeader = typeof req.headers["x-freehand-window-id"] === "string"
				? req.headers["x-freehand-window-id"]
				: undefined;
			const win = ensureClientWindow(windowHeader);
			workspace.focusWindow(win.id);
			win.copiedText = undefined;
			try {
				const data = await workspace.runInWindow(win.id, () => handler(value, win));
				const reply: Reply<unknown> = { ok: true, data: encodeRpcValue(data) };
				const extraHeaders: Record<string, string> = {};
				if (win.copiedText !== undefined) {
					extraHeaders["X-Freehand-Copied"] = encodeURIComponent(win.copiedText);
				}
				sendJson(res, 200, reply, extraHeaders);
			} catch (error) {
				const reply: Reply<never> = {
					ok: false,
					error: errorMessage(error),
					...(error instanceof SettingsRequiredError ? { recovery: error.scope } : {}),
				};
				sendJson(res, 200, reply);
			}
			return;
		}

		// Static client shell assets (strictly allowlisted, Host-checked, no user data)
		if (req.method === "GET" || req.method === "HEAD") {
			const assetPath = pathname === "/favicon.ico" ? "app-icon.png" : pathname.replace(/^\/+/, "");
			const isChunk = assetPath.startsWith("chunks/") && !assetPath.includes("..") && assetPath.endsWith(".js");
			if (!ALLOWED_TOP_LEVEL_ASSETS.has(assetPath) && !isChunk) {
				sendText(res, 404, "Not found.");
				return;
			}
			try {
				const full = realpathSync(join(distDir, assetPath));
				if (!isInsideDir(full, distDir)) {
					sendText(res, 404, "Not found.");
					return;
				}
				const mime = STATIC_MIME[extname(full).toLowerCase()];
				if (!mime) {
					sendText(res, 404, "Not found.");
					return;
				}
				const bytes = await readFile(full);
				res.writeHead(200, {
					"Content-Type": mime,
					"Content-Length": String(bytes.byteLength),
					"Cache-Control": isChunk ? "public, max-age=31536000, immutable" : "no-store",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
				});
				res.end(req.method === "HEAD" ? undefined : bytes);
			} catch {
				sendText(res, 404, "Not found.");
			}
			return;
		}

		sendText(res, 405, "Method not allowed.");
	};

	const server: Server = createServer((req, res) => {
		void handleRequest(req, res).catch((error) => {
			if (!res.headersSent) {
				sendText(res, 500, errorMessage(error));
			} else if (!res.writableEnded) {
				res.end();
			}
		});
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(requestedPort, host, () => {
			server.off("error", rejectListen);
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				rejectListen(new Error("Could not determine bound web server port."));
				return;
			}
			boundPort = addr.port;
			resolveListen();
		});
	});

	const baseUrl = `http://${hostUrlPart(host)}:${boundPort}`;
	const launchUrl = `${baseUrl}/#token=${encodeURIComponent(token)}`;
	let closed = false;

	const closeSseClients = (clientKey?: string): number => {
		let count = 0;
		const targets = clientKey
			? [windowsByClientKey.get(clientKey)].filter((win): win is WebClientWindow => win !== undefined)
			: [...windowsByClientKey.values()];
		for (const win of targets) {
			for (const sse of [...win.sseClients]) {
				win.sseClients.delete(sse);
				count += 1;
				try {
					sse.destroy();
				} catch {}
			}
		}
		return count;
	};

	return {
		port: boundPort,
		host,
		token,
		baseUrl,
		launchUrl,
		closeSseClients,
		close: async () => {
			if (closed) return;
			closed = true;
			for (const win of windowsByClientKey.values()) {
				win.external.stop();
				for (const sse of win.sseClients) {
					try {
						sse.end();
					} catch {}
				}
				win.sseClients.clear();
				win.sseRing.length = 0;
				win.sseRingBytes = 0;
				workspace.unregisterWindow(win.id);
			}
			windowsByClientKey.clear();
			tickets.clear();
			runtime.dispose();
			workspace.stopAll();
			server.closeAllConnections?.();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}
