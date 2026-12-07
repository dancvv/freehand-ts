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
import { channels, type DesktopUpdate, type Reply, type Workspace } from "./protocol.js";
import { decodeRpcValue, encodeRpcValue } from "./rpc-wire.js";
import { SettingsRequiredError } from "./settings.js";
import { createWebUpdates } from "./updates.js";
import { webPreviewChannels, type WebPreviewConfig } from "./web-preview-protocol.js";
import { parseBlockedPortsEnv, parseLocalPreviewUrl } from "./web-preview-url.js";
import { windowChannels } from "./window-protocol.js";
import { assertSessionTargetField, assertWindowSelectedSession } from "./window-state.js";
import { DesktopWorkspace, errorMessage } from "./workspace.js";

const COOKIE_NAME = "freehand_web_token";
const MAX_RPC_BODY_BYTES = 32 * 1024 * 1024;
const CLIENT_WINDOW_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
export const SSE_RING_MAX_FRAMES = 256;
export const SSE_RING_MAX_BYTES = 2 * 1024 * 1024;

const STATIC_MIME: Readonly<Record<string, string>> = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".png": "image/png",
	".ico": "image/png",
};

const ALLOWED_TOP_LEVEL_ASSETS = new Set([
	"renderer.bundle.js",
	"web-bridge.js",
	"style.css",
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

function parseCookies(header: string | undefined): Map<string, string> {
	const out = new Map<string, string>();
	if (!header) return out;
	for (const part of header.split(";")) {
		const idx = part.indexOf("=");
		if (idx <= 0) continue;
		const key = part.slice(0, idx).trim();
		const value = part.slice(idx + 1).trim();
		if (key) out.set(key, value);
	}
	return out;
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
		/(<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*?)(">)/i,
		(match, prefix: string, suffix: string) => {
			if (prefix.includes("connect-src")) return match;
			return `${prefix}; connect-src 'self'${suffix}`;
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
			if (event.change.kind === "settled") {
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
		const clientKey = rawClientKey && CLIENT_WINDOW_ID_RE.test(rawClientKey) ? rawClientKey : "web_default_window";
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
	transport.handle(windowChannels.newWindow, () => undefined);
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
			checkUpdates: createWebUpdates({ currentVersion: options.appVersion ?? CORE_VERSION }),
		},
	});

	const isAuthenticated = (req: IncomingMessage): boolean => {
		const cookies = parseCookies(req.headers.cookie);
		const cookieToken = cookies.get(COOKIE_NAME);
		if (cookieToken && safeTokenEqual(cookieToken, token)) return true;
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

		// Token exchange endpoint: GET /?token=<tok> -> sets HttpOnly SameSite=Strict cookie & strips token from URL
		if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
			const queryToken = url.searchParams.get("token");
			if (queryToken !== null) {
				if (!safeTokenEqual(queryToken, token)) {
					sendText(res, 401, "Invalid FreeHandTS web token.");
					return;
				}
				const redirectTarget = url.searchParams.get("newWindow") === "1" ? "/?newWindow=1" : "/";
				res.writeHead(302, {
					Location: redirectTarget,
					"Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`,
					"Cache-Control": "no-store",
				});
				res.end();
				return;
			}
			if (!isAuthenticated(req)) {
				sendText(
					res,
					401,
					"<!doctype html><meta charset='utf-8'><title>FreeHandTS Web</title><body style='font-family:system-ui,sans-serif;padding:40px'><h2>Authentication required</h2><p>Open the tokenized URL printed by <code>fht web</code> to sign in to this local workspace.</p></body>",
					"text/html; charset=utf-8",
				);
				return;
			}
			const payload = Buffer.from(indexHtml, "utf8");
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": String(payload.byteLength),
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			res.end(payload);
			return;
		}

		// SSE event stream (per-window monotonic IDs, bounded ring replay, durable resync on gap/restart)
		if (req.method === "GET" && pathname === "/api/events") {
			if (!isAuthenticated(req)) {
				sendJson(res, 401, { ok: false, error: "Unauthorized." });
				return;
			}
			const clientKey = url.searchParams.get("windowId") ?? undefined;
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

		// Authenticated artifact download for browser Save As
		if (req.method === "GET" && pathname === "/api/artifact-download") {
			if (!isAuthenticated(req)) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			const sessionId = url.searchParams.get("sessionId") ?? "";
			const artifactPath = url.searchParams.get("path") ?? "";
			const win = ensureClientWindow(url.searchParams.get("windowId") ?? undefined);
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
				});
				res.end(exported.bytes);
			} catch (error) {
				sendText(res, 400, errorMessage(error));
			}
			return;
		}

		// Authenticated session export (HTML / Markdown) for browser download
		if (req.method === "GET" && pathname === "/api/session-export") {
			if (!isAuthenticated(req)) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			const origin = req.headers.origin;
			if (origin && origin !== `http://${hostHeader}` && origin !== `https://${hostHeader}`) {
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

		// Authenticated saved drafts export (JSON) for browser download
		if (req.method === "GET" && pathname === "/api/drafts-export") {
			if (!isAuthenticated(req)) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
			const origin = req.headers.origin;
			if (origin && origin !== `http://${hostHeader}` && origin !== `https://${hostHeader}`) {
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

		// RPC endpoint
		if (req.method === "POST" && pathname.startsWith("/api/rpc/")) {
			if (!isAuthenticated(req)) {
				sendJson(res, 401, { ok: false, error: "Unauthorized." });
				return;
			}
			const origin = req.headers.origin;
			if (origin && origin !== `http://${hostHeader}` && origin !== `https://${hostHeader}`) {
				sendJson(res, 403, { ok: false, error: "Cross-origin request rejected." });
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

		// Static client assets (strictly allowlisted, auth-required)
		if (req.method === "GET" || req.method === "HEAD") {
			if (!isAuthenticated(req)) {
				sendText(res, 401, "Unauthorized.");
				return;
			}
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
	const launchUrl = `${baseUrl}/?token=${encodeURIComponent(token)}`;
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
			runtime.dispose();
			workspace.stopAll();
			server.closeAllConnections?.();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}
