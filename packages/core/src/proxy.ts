import http, { type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import https from "node:https";
import { BlockList, isIP, isIPv4, isIPv6 } from "node:net";
import { Readable, type Duplex } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import tls, { type TLSSocket } from "node:tls";
import zlib from "node:zlib";
import {
	ensureEnvProxy,
	HTTPStatusError,
	parseRetryAfter,
} from "./providers/base.js";

export type ProxyEnv = Readonly<Record<string, string | undefined>>;

export interface ProxyFetchOptions {
	readonly env?: ProxyEnv;
	readonly forceNodeHttpProxy?: boolean;
}

interface ProxySecrets {
	readonly authHeader: string | null;
	readonly authBase64: string | null;
	readonly rawPassword: string;
	readonly decodedPassword: string;
}

type NormalizedBody =
	| { readonly kind: "none" }
	| { readonly kind: "buffer"; readonly data: Buffer; readonly defaultContentType?: string }
	| { readonly kind: "stream"; readonly stream: ReadableStream<Uint8Array> };

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const CROSS_ORIGIN_STRIP_HEADERS = [
	"authorization",
	"cookie",
	"proxy-authorization",
	"x-api-key",
	"x-goog-api-key",
] as const;
const BODY_HEADERS = [
	"content-length",
	"content-type",
	"content-encoding",
	"content-language",
	"content-location",
] as const;

// Dedicated unpooled agents keep proxy socket connections isolated from http.globalAgent /
// https.globalAgent (which Node 24.5+ setGlobalProxyFromEnv replaces).
const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: false });
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: false });

function readEnv(
	env: ProxyEnv,
	lower: string,
	upper: string,
): { readonly name: string; readonly value: string } | null {
	const lv = env[lower]?.trim();
	if (lv) return { name: lower, value: lv };
	const uv = env[upper]?.trim();
	if (uv) return { name: upper, value: uv };
	return null;
}

function hasConfiguredProxyEnv(env: ProxyEnv): boolean {
	return Boolean(
		readEnv(env, "http_proxy", "HTTP_PROXY") ||
		readEnv(env, "https_proxy", "HTTPS_PROXY"),
	);
}

function stripBrackets(hostname: string): string {
	return hostname.startsWith("[") && hostname.endsWith("]")
		? hostname.slice(1, -1)
		: hostname;
}

function normalizeHost(raw: string): string {
	const trimmed = stripBrackets(raw.trim()).toLowerCase();
	if (!trimmed) return "";
	if (isIPv6(trimmed)) {
		try {
			return stripBrackets(new URL(`http://[${trimmed}]/`).hostname).toLowerCase();
		} catch {
			return trimmed;
		}
	}
	if (isIPv4(trimmed)) {
		return trimmed;
	}
	return trimmed.replace(/\.+$/, "");
}

function defaultPort(protocol: string): string {
	return protocol === "https:" || protocol === "wss:" ? "443" : "80";
}

function matchesCidr(entry: string, targetHost: string, targetIpVersion: number): boolean {
	const slash = entry.indexOf("/");
	if (slash < 0 || entry.indexOf("/", slash + 1) >= 0) return false;
	const rawIp = stripBrackets(entry.slice(0, slash).trim());
	const rawPrefix = entry.slice(slash + 1).trim();
	if (!/^\d+$/.test(rawPrefix)) return false;
	const ipVersion = isIP(rawIp);
	if (ipVersion === 0 || ipVersion !== targetIpVersion) return false;
	const prefix = Number(rawPrefix);
	const maxPrefix = ipVersion === 6 ? 128 : 32;
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return false;
	try {
		const family = ipVersion === 6 ? "ipv6" : "ipv4";
		const list = new BlockList();
		list.addSubnet(normalizeHost(rawIp), prefix, family);
		return list.check(targetHost, family);
	} catch {
		return false;
	}
}

function matchesNoProxyEntry(
	rawEntry: string,
	targetHost: string,
	targetIpVersion: number,
	targetPort: string,
): boolean {
	const entry = rawEntry.trim();
	if (!entry) return false;
	if (entry === "*") return true;
	if (entry.includes("/")) {
		return matchesCidr(entry, targetHost, targetIpVersion);
	}

	let patternHost = entry;
	let patternPort: string | null = null;
	if (entry.startsWith("[")) {
		const closeIdx = entry.indexOf("]");
		if (closeIdx < 0) return false;
		patternHost = entry.slice(1, closeIdx);
		const rest = entry.slice(closeIdx + 1);
		if (rest.length > 0) {
			if (!rest.startsWith(":") || !/^\d+$/.test(rest.slice(1))) return false;
			patternPort = rest.slice(1);
		}
	} else {
		const firstColon = entry.indexOf(":");
		if (firstColon >= 0 && entry.indexOf(":", firstColon + 1) < 0) {
			const portPart = entry.slice(firstColon + 1);
			if (!/^\d+$/.test(portPart)) return false;
			patternHost = entry.slice(0, firstColon);
			patternPort = portPart;
		}
	}

	if (patternPort !== null && patternPort !== targetPort) {
		return false;
	}
	if (patternHost === "*") {
		return true;
	}
	if (patternHost.startsWith("*.")) {
		const suffix = normalizeHost(patternHost.slice(2));
		if (!suffix || targetIpVersion !== 0 || isIP(suffix) !== 0) return false;
		return targetHost.endsWith(`.${suffix}`);
	}
	if (patternHost.startsWith(".")) {
		const suffix = normalizeHost(patternHost.slice(1));
		if (!suffix || targetIpVersion !== 0 || isIP(suffix) !== 0) return false;
		return targetHost === suffix || targetHost.endsWith(`.${suffix}`);
	}

	const normalized = normalizeHost(patternHost);
	if (!normalized) return false;
	if (targetHost === normalized) return true;
	if (targetIpVersion === 0 && isIP(normalized) === 0) {
		return targetHost.endsWith(`.${normalized}`);
	}
	return false;
}

export function shouldBypassProxy(url: URL, env?: ProxyEnv): boolean {
	const activeEnv = env ?? (ensureEnvProxy(), process.env);
	const raw = readEnv(activeEnv, "no_proxy", "NO_PROXY");
	if (!raw) return false;
	const targetHost = normalizeHost(url.hostname);
	if (!targetHost) return false;
	const targetIpVersion = isIP(targetHost);
	const targetPort = url.port || defaultPort(url.protocol);
	for (const entry of raw.value.split(/[\s,]+/)) {
		if (entry && matchesNoProxyEntry(entry, targetHost, targetIpVersion, targetPort)) {
			return true;
		}
	}
	return false;
}

function parseProxyUrl(raw: string, envName: string): URL {
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(raw);
	if (!schemeMatch?.[1]) {
		throw new TypeError(`Invalid proxy URL in ${envName}: expected an http:// or https:// URL.`);
	}
	const scheme = `${schemeMatch[1].toLowerCase()}:`;
	if (scheme !== "http:" && scheme !== "https:") {
		throw new TypeError(
			`Unsupported proxy protocol "${scheme}" in ${envName}; only http: and https: proxies are supported.`,
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new TypeError(`Invalid proxy URL in ${envName}: malformed http(s) proxy URL.`);
	}
	if (!parsed.hostname) {
		throw new TypeError(`Invalid proxy URL in ${envName}: missing proxy host.`);
	}
	if (parsed.port) {
		const port = Number(parsed.port);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new TypeError(`Invalid proxy URL in ${envName}: invalid proxy port.`);
		}
	}
	return parsed;
}

export function resolveProxyForUrl(url: URL, env?: ProxyEnv): URL | null {
	const activeEnv = env ?? (ensureEnvProxy(), process.env);
	const protocol = url.protocol;
	if (protocol !== "http:" && protocol !== "https:" && protocol !== "ws:" && protocol !== "wss:") {
		return null;
	}
	if (shouldBypassProxy(url, activeEnv)) {
		return null;
	}
	const entry =
		protocol === "https:" || protocol === "wss:"
			? readEnv(activeEnv, "https_proxy", "HTTPS_PROXY")
			: readEnv(activeEnv, "http_proxy", "HTTP_PROXY");
	if (!entry) return null;
	return parseProxyUrl(entry.value, entry.name);
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function buildProxySecrets(proxyUrl: URL): ProxySecrets {
	if (!proxyUrl.username && !proxyUrl.password) {
		return { authHeader: null, authBase64: null, rawPassword: "", decodedPassword: "" };
	}
	const user = safeDecode(proxyUrl.username);
	const decodedPassword = safeDecode(proxyUrl.password);
	const authBase64 = Buffer.from(`${user}:${decodedPassword}`, "utf8").toString("base64");
	return {
		authHeader: `Basic ${authBase64}`,
		authBase64,
		rawPassword: proxyUrl.password,
		decodedPassword,
	};
}

function scrubProxySecrets(text: string, secrets: ProxySecrets): string {
	let out = text
		.replace(/(proxy-authorization\s*:\s*)(?:basic\s+)?[^\r\n,;]+/gi, "$1[REDACTED]")
		.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1[REDACTED]@");
	if (secrets.authHeader) out = out.replaceAll(secrets.authHeader, "[REDACTED]");
	if (secrets.authBase64 && secrets.authBase64.length >= 6) {
		out = out.replaceAll(secrets.authBase64, "[REDACTED]");
	}
	if (secrets.rawPassword.length >= 3) out = out.replaceAll(secrets.rawPassword, "[REDACTED]");
	if (secrets.decodedPassword.length >= 3) out = out.replaceAll(secrets.decodedPassword, "[REDACTED]");
	return out;
}

function wrapNetworkError(err: unknown, secrets: ProxySecrets): TypeError {
	if (err instanceof Error) {
		const cleaned = scrubProxySecrets(err.message, secrets);
		if (cleaned === err.message) {
			return new TypeError("fetch failed", { cause: err });
		}
		const details = err as Error & { readonly code?: unknown; readonly errno?: unknown; readonly syscall?: unknown };
		const cause = new Error(cleaned);
		cause.name = err.name;
		if (details.code !== undefined) (cause as Error & { code?: unknown }).code = details.code;
		if (details.errno !== undefined) (cause as Error & { errno?: unknown }).errno = details.errno;
		if (details.syscall !== undefined) (cause as Error & { syscall?: unknown }).syscall = details.syscall;
		return new TypeError("fetch failed", { cause });
	}
	return new TypeError("fetch failed", { cause: new Error(scrubProxySecrets(String(err), secrets)) });
}

function getAbortReason(signal: AbortSignal): unknown {
	return signal.reason !== undefined
		? signal.reason
		: new DOMException("The operation was aborted.", "AbortError");
}

function proxyPortOf(proxyUrl: URL): number {
	return proxyUrl.port ? Number(proxyUrl.port) : (proxyUrl.protocol === "https:" ? 443 : 80);
}

function requestToProxy(
	proxyUrl: URL,
	method: string,
	path: string,
	headers: OutgoingHttpHeaders,
): http.ClientRequest {
	const proxyHost = stripBrackets(proxyUrl.hostname);
	const proxyPort = proxyPortOf(proxyUrl);
	if (proxyUrl.protocol === "https:") {
		return https.request({
			hostname: proxyHost,
			port: proxyPort,
			method,
			path,
			headers,
			agent: DIRECT_HTTPS_AGENT,
			rejectUnauthorized: true,
			...(isIP(proxyHost) ? {} : { servername: proxyHost }),
		});
	}
	return http.request({
		hostname: proxyHost,
		port: proxyPort,
		method,
		path,
		headers,
		agent: DIRECT_HTTP_AGENT,
	});
}

function buildHeadersFromRaw(rawHeaders: readonly string[], omitEncodingHeaders: boolean): Headers {
	const headers = new Headers();
	for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
		const key = rawHeaders[i]!;
		const value = rawHeaders[i + 1]!;
		if (omitEncodingHeaders) {
			const lower = key.toLowerCase();
			if (lower === "content-encoding" || lower === "content-length") continue;
		}
		headers.append(key, value);
	}
	return headers;
}

function attachResponseMeta(response: Response, url: string, redirected: boolean): Response {
	Object.defineProperties(response, {
		url: { value: url, enumerable: true, configurable: true },
		redirected: { value: redirected, enumerable: true, configurable: true },
	});
	return response;
}

async function normalizeRequestBody(body: RequestInit["body"]): Promise<NormalizedBody> {
	if (body === undefined || body === null) {
		return { kind: "none" };
	}
	if (typeof body === "string") {
		return { kind: "buffer", data: Buffer.from(body, "utf8"), defaultContentType: "text/plain;charset=UTF-8" };
	}
	if (body instanceof URLSearchParams) {
		return {
			kind: "buffer",
			data: Buffer.from(body.toString(), "utf8"),
			defaultContentType: "application/x-www-form-urlencoded;charset=UTF-8",
		};
	}
	if (body instanceof ArrayBuffer) {
		return { kind: "buffer", data: Buffer.from(body) };
	}
	if (ArrayBuffer.isView(body)) {
		return { kind: "buffer", data: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
	}
	if (body instanceof Blob) {
		return {
			kind: "buffer",
			data: Buffer.from(await body.arrayBuffer()),
			...(body.type ? { defaultContentType: body.type } : {}),
		};
	}
	if (body instanceof FormData) {
		const encoded = new Response(body);
		const contentType = encoded.headers.get("content-type");
		return {
			kind: "buffer",
			data: Buffer.from(await encoded.arrayBuffer()),
			...(contentType ? { defaultContentType: contentType } : {}),
		};
	}
	if (body instanceof ReadableStream) {
		return { kind: "stream", stream: body as ReadableStream<Uint8Array> };
	}
	return { kind: "buffer", data: Buffer.from(String(body), "utf8") };
}

interface ConnectTunnel {
	readonly socket: TLSSocket;
	readonly takeEarlyError: () => Error | null;
}

function openConnectTunnel(
	targetUrl: URL,
	proxyUrl: URL,
	secrets: ProxySecrets,
	signal: AbortSignal | undefined,
): Promise<ConnectTunnel> {
	return new Promise<ConnectTunnel>((resolve, reject) => {
		if (signal?.aborted) {
			reject(getAbortReason(signal));
			return;
		}
		const targetPort = targetUrl.port || "443";
		const authority = `${targetUrl.hostname}:${targetPort}`;
		const targetHost = stripBrackets(targetUrl.hostname);

		// Only Host and optional Proxy-Authorization are ever sent on CONNECT; target credentials stay isolated.
		const connectHeaders: OutgoingHttpHeaders = { Host: authority };
		if (secrets.authHeader) {
			connectHeaders["Proxy-Authorization"] = secrets.authHeader;
		}

		let settled = false;
		let connectSocket: Duplex | null = null;
		let tlsSocket: TLSSocket | null = null;

		const cleanupListeners = () => {
			signal?.removeEventListener("abort", onAbort);
		};

		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			cleanupListeners();
			if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
			if (connectSocket && !connectSocket.destroyed) connectSocket.destroy();
			if (!connectReq.destroyed) connectReq.destroy();
			reject(err);
		};

		const onAbort = () => {
			fail(getAbortReason(signal!));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const connectReq = requestToProxy(proxyUrl, "CONNECT", authority, connectHeaders);

		connectReq.on("socket", (sock) => {
			connectSocket = sock;
		});

		connectReq.on("error", (err) => {
			fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
		});

		connectReq.on("close", () => {
			if (!settled && tlsSocket === null) {
				fail(
					signal?.aborted
						? getAbortReason(signal)
						: wrapNetworkError(Object.assign(new Error("proxy tunnel closed before CONNECT completed"), { code: "ECONNRESET" }), secrets),
				);
			}
		});

		connectReq.once("connect", (connectRes, socket, head) => {
			connectSocket = socket;
			socket.on("error", (err) => {
				fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
			});
			if (signal?.aborted) {
				fail(getAbortReason(signal));
				return;
			}
			const status = connectRes.statusCode ?? 0;
			if (status < 200 || status >= 300) {
				const reason = connectRes.statusMessage
					? ` ${scrubProxySecrets(connectRes.statusMessage, secrets).trim()}`
					: "";
				const respHeaders = buildHeadersFromRaw(connectRes.rawHeaders, false);
				fail(
					new HTTPStatusError(
						status || 502,
						`Proxy CONNECT to ${authority} failed (HTTP ${status}${reason})`,
						parseRetryAfter(respHeaders),
					),
				);
				return;
			}
			if (socket.destroyed) {
				fail(wrapNetworkError(Object.assign(new Error("proxy tunnel socket closed"), { code: "ECONNRESET" }), secrets));
				return;
			}
			if (head.length > 0) {
				socket.unshift(head);
			}

			const upgraded = tls.connect({
				socket,
				host: targetHost,
				...(isIP(targetHost) ? {} : { servername: targetHost }),
				rejectUnauthorized: true,
				ALPNProtocols: ["http/1.1"],
			});
			tlsSocket = upgraded;

			const onTlsError = (err: Error) => {
				fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
			};
			const onTlsClose = () => {
				if (!settled) {
					fail(
						signal?.aborted
							? getAbortReason(signal)
							: wrapNetworkError(Object.assign(new Error("TLS handshake closed unexpectedly"), { code: "ECONNRESET" }), secrets),
					);
				}
			};
			upgraded.once("error", onTlsError);
			upgraded.once("close", onTlsClose);
			upgraded.once("secureConnect", () => {
				if (settled) return;
				if (signal?.aborted) {
					fail(getAbortReason(signal));
					return;
				}
				if (!upgraded.authorized) {
					const authErr = upgraded.authorizationError;
					const errObj = authErr instanceof Error ? authErr : new Error(String(authErr || "TLS authorization failed"));
					fail(wrapNetworkError(errObj, secrets));
					return;
				}
				settled = true;
				cleanupListeners();
				let earlyError: Error | null = null;
				const onEarlyError = (err: Error) => {
					earlyError = err;
				};
				upgraded.on("error", onEarlyError);
				upgraded.removeListener("error", onTlsError);
				upgraded.removeListener("close", onTlsClose);
				resolve({
					socket: upgraded,
					takeEarlyError: () => {
						upgraded.removeListener("error", onEarlyError);
						return earlyError;
					},
				});
			});
		});

		connectReq.end();
	});
}

function decodeResponseStream(
	res: IncomingMessage,
	method: string,
	status: number,
): { readonly stream: Readable; readonly chain: readonly Readable[]; readonly decoded: boolean } {
	if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
		return { stream: res, chain: [res], decoded: false };
	}
	const raw = res.headers["content-encoding"];
	const header = Array.isArray(raw) ? raw.join(",") : raw;
	if (!header) {
		return { stream: res, chain: [res], decoded: false };
	}
	const encodings = header
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part.length > 0 && part !== "identity");
	if (encodings.length === 0) {
		return { stream: res, chain: [res], decoded: false };
	}

	const transforms: Duplex[] = [];
	for (let i = encodings.length - 1; i >= 0; i -= 1) {
		const enc = encodings[i]!;
		if (enc === "gzip" || enc === "x-gzip") {
			transforms.push(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH }));
		} else if (enc === "deflate") {
			transforms.push(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }));
		} else if (enc === "br") {
			transforms.push(zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH }));
		} else {
			for (const t of transforms) t.destroy();
			return { stream: res, chain: [res], decoded: false };
		}
	}

	const chain: Readable[] = [res];
	let current: Readable = res;
	for (let i = 0; i < transforms.length; i += 1) {
		const transform = transforms[i]!;
		if (i > 0) {
			current.on("error", (err) => {
				if (!transform.destroyed) transform.destroy(err);
			});
		}
		current.pipe(transform);
		chain.push(transform);
		current = transform;
	}
	return { stream: current, chain, decoded: true };
}

interface RawHopResult {
	readonly status: number;
	readonly statusText: string;
	readonly headers: Headers;
	readonly response: Response | null;
}

async function sendProxiedHop(
	targetUrl: URL,
	proxyUrl: URL,
	method: string,
	headers: Headers,
	body: NormalizedBody,
	signal: AbortSignal | undefined,
	discardRedirectBody: boolean,
): Promise<RawHopResult> {
	if (signal?.aborted) {
		throw getAbortReason(signal);
	}
	const secrets = buildProxySecrets(proxyUrl);
	const isHttpsTarget = targetUrl.protocol === "https:";
	const tunnel = isHttpsTarget
		? await openConnectTunnel(targetUrl, proxyUrl, secrets, signal)
		: null;
	const tlsSocket = tunnel?.socket ?? null;

	if (signal?.aborted) {
		tunnel?.takeEarlyError();
		tlsSocket?.destroy();
		throw getAbortReason(signal);
	}

	const outHeaders: OutgoingHttpHeaders = {};
	headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (lower === "host" || lower === "proxy-authorization" || lower === "proxy-connection") {
			return;
		}
		outHeaders[lower] = value;
	});
	outHeaders["host"] = targetUrl.host;
	if (!isHttpsTarget && secrets.authHeader) {
		outHeaders["proxy-authorization"] = secrets.authHeader;
	}
	if (body.kind === "buffer") {
		if (body.defaultContentType && !headers.has("content-type")) {
			outHeaders["content-type"] = body.defaultContentType;
		}
		if (!headers.has("content-length") && !headers.has("transfer-encoding")) {
			outHeaders["content-length"] = String(body.data.byteLength);
		}
	} else if (body.kind === "none") {
		if (
			(method === "POST" || method === "PUT" || method === "PATCH") &&
			!headers.has("content-length") &&
			!headers.has("transfer-encoding")
		) {
			outHeaders["content-length"] = "0";
		}
	}

	return await new Promise<RawHopResult>((resolve, reject) => {
		let settled = false;
		let cleaned = false;
		let resRef: IncomingMessage | null = null;
		let resEnded = false;
		let streamEnded = false;
		let outputStream: Readable | null = null;
		let streamChain: readonly Readable[] = [];
		let bodyNodeStream: Readable | null = null;

		const cleanup = (forceDestroy: boolean) => {
			if (cleaned && !forceDestroy) return;
			cleaned = true;
			signal?.removeEventListener("abort", onAbort);
			if (bodyNodeStream && !bodyNodeStream.destroyed) bodyNodeStream.destroy();
			for (const s of streamChain) {
				if ((forceDestroy || !streamEnded) && !s.destroyed) s.destroy();
			}
			if (resRef && (forceDestroy || !resEnded) && !resRef.destroyed) resRef.destroy();
			if (!req.destroyed && (forceDestroy || !resRef?.complete || !resEnded)) req.destroy();
			if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
		};

		const fail = (err: unknown) => {
			if (!settled) {
				settled = true;
				cleanup(true);
				reject(err);
				return;
			}
			if (outputStream && !streamEnded && !outputStream.destroyed) {
				outputStream.destroy(err instanceof Error ? err : new Error(String(err)));
			}
			cleanup(true);
		};

		const onAbort = () => {
			fail(getAbortReason(signal!));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		if (tlsSocket && tunnel) {
			tlsSocket.on("error", (err) => {
				fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
			});
			const earlyError = tunnel.takeEarlyError();
			if (earlyError) {
				fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(earlyError, secrets));
				return;
			}
			if (tlsSocket.destroyed) {
				fail(
					wrapNetworkError(
						Object.assign(new Error("TLS tunnel closed before request was sent"), { code: "ECONNRESET" }),
						secrets,
					),
				);
				return;
			}
		}

		let req: http.ClientRequest;
		if (tlsSocket) {
			// Pass createConnection without `agent` so http.request reuses the verified TLSSocket directly
			// and does not touch http.globalAgent (even when Node 24.5+ setGlobalProxyFromEnv is active).
			req = http.request({
				hostname: stripBrackets(targetUrl.hostname),
				port: targetUrl.port ? Number(targetUrl.port) : 443,
				method,
				path: `${targetUrl.pathname}${targetUrl.search}`,
				headers: outHeaders,
				createConnection: () => tlsSocket,
			});
		} else {
			const absoluteTarget = `${targetUrl.origin}${targetUrl.pathname}${targetUrl.search}`;
			req = requestToProxy(proxyUrl, method, absoluteTarget, outHeaders);
		}

		req.on("error", (err) => {
			fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
		});

		req.once("response", (res) => {
			resRef = res;
			const status = res.statusCode ?? 0;
			const statusText = res.statusMessage ?? "";
			if (status < 200 || status > 599) {
				fail(wrapNetworkError(new Error(`Invalid HTTP response status ${status}`), secrets));
				return;
			}
			if (signal?.aborted) {
				fail(getAbortReason(signal));
				return;
			}

			const rawHeaders = buildHeadersFromRaw(res.rawHeaders, false);
			const isRedirect = discardRedirectBody && REDIRECT_STATUSES.has(status) && rawHeaders.has("location");
			if (isRedirect) {
				settled = true;
				res.resume();
				cleanup(true);
				resolve({
					status,
					statusText,
					headers: rawHeaders,
					response: null,
				});
				return;
			}

			const isNullBody = method === "HEAD" || NULL_BODY_STATUSES.has(status);
			if (isNullBody) {
				settled = true;
				resEnded = true;
				streamEnded = true;
				res.resume();
				res.once("close", () => cleanup(false));
				const response = new Response(null, { status, statusText, headers: rawHeaders });
				resolve({
					status,
					statusText,
					headers: rawHeaders,
					response,
				});
				return;
			}

			const { stream, chain, decoded } = decodeResponseStream(res, method, status);
			outputStream = stream;
			streamChain = chain;
			const respHeaders = decoded ? buildHeadersFromRaw(res.rawHeaders, true) : rawHeaders;

			res.once("end", () => {
				resEnded = true;
			});
			stream.once("end", () => {
				streamEnded = true;
			});
			res.on("error", (err) => {
				const mapped = signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets);
				if (!stream.destroyed) {
					stream.destroy(mapped instanceof Error ? mapped : new Error(String(mapped)));
				}
			});
			res.once("close", () => {
				if (!res.complete && !resEnded && !cleaned && !stream.destroyed) {
					const cause = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
					stream.destroy(new TypeError("terminated", { cause }));
				}
			});
			stream.once("close", () => {
				cleanup(false);
			});

			const webBody = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
			settled = true;
			const response = new Response(webBody, { status, statusText, headers: respHeaders });
			resolve({
				status,
				statusText,
				headers: respHeaders,
				response,
			});
		});

		if (body.kind === "buffer") {
			req.end(body.data);
		} else if (body.kind === "stream") {
			bodyNodeStream = Readable.fromWeb(body.stream as unknown as NodeReadableStream);
			bodyNodeStream.on("error", (err) => {
				fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
			});
			bodyNodeStream.pipe(req);
		} else {
			req.end();
		}
	});
}

export interface ProxyTunnelSocket {
	readonly socket: Duplex;
	readonly takeEarlyError: () => Error | null;
}

export function openProxyTunnelSocket(
	targetUrl: URL,
	proxyUrl: URL,
	useTls: boolean,
	signal: AbortSignal | undefined,
): Promise<ProxyTunnelSocket> {
	const secrets = buildProxySecrets(proxyUrl);
	if (useTls) {
		return openConnectTunnel(targetUrl, proxyUrl, secrets, signal).then((tunnel) => ({
			socket: tunnel.socket,
			takeEarlyError: () => {
				const err = tunnel.takeEarlyError();
				return err ? wrapNetworkError(err, secrets) : null;
			},
		}));
	}
	return new Promise<ProxyTunnelSocket>((resolve, reject) => {
		if (signal?.aborted) {
			reject(getAbortReason(signal));
			return;
		}
		const targetPort = targetUrl.port || "80";
		const authority = `${targetUrl.hostname}:${targetPort}`;
		const connectHeaders: OutgoingHttpHeaders = { Host: authority };
		if (secrets.authHeader) {
			connectHeaders["Proxy-Authorization"] = secrets.authHeader;
		}
		let settled = false;
		let connectSocket: Duplex | null = null;
		const cleanupListeners = () => signal?.removeEventListener("abort", onAbort);
		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			cleanupListeners();
			if (connectSocket && !connectSocket.destroyed) connectSocket.destroy();
			if (!connectReq.destroyed) connectReq.destroy();
			reject(err);
		};
		const onAbort = () => fail(getAbortReason(signal!));
		signal?.addEventListener("abort", onAbort, { once: true });
		const connectReq = requestToProxy(proxyUrl, "CONNECT", authority, connectHeaders);
		connectReq.on("socket", (sock) => {
			connectSocket = sock;
		});
		connectReq.on("error", (err) => fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets)));
		connectReq.on("close", () => {
			if (!settled) {
				fail(
					signal?.aborted
						? getAbortReason(signal)
						: wrapNetworkError(Object.assign(new Error("proxy tunnel closed before CONNECT completed"), { code: "ECONNRESET" }), secrets),
				);
			}
		});
		connectReq.once("connect", (connectRes, socket, head) => {
			connectSocket = socket;
			const onConnectError = (err: Error) => {
				fail(signal?.aborted ? getAbortReason(signal) : wrapNetworkError(err, secrets));
			};
			socket.on("error", onConnectError);
			if (signal?.aborted) {
				fail(getAbortReason(signal));
				return;
			}
			const status = connectRes.statusCode ?? 0;
			if (status < 200 || status >= 300) {
				const reason = connectRes.statusMessage
					? ` ${scrubProxySecrets(connectRes.statusMessage, secrets).trim()}`
					: "";
				const respHeaders = buildHeadersFromRaw(connectRes.rawHeaders, false);
				fail(
					new HTTPStatusError(
						status || 502,
						`Proxy CONNECT to ${authority} failed (HTTP ${status}${reason})`,
						parseRetryAfter(respHeaders),
					),
				);
				return;
			}
			if (socket.destroyed) {
				fail(wrapNetworkError(Object.assign(new Error("proxy tunnel socket closed"), { code: "ECONNRESET" }), secrets));
				return;
			}
			if (head.length > 0) socket.unshift(head);
			settled = true;
			cleanupListeners();
			let earlyError: Error | null = null;
			const onEarlyError = (err: Error) => {
				earlyError = wrapNetworkError(err, secrets);
			};
			socket.on("error", onEarlyError);
			socket.removeListener("error", onConnectError);
			resolve({
				socket,
				takeEarlyError: () => {
					socket.removeListener("error", onEarlyError);
					return earlyError;
				},
			});
		});
		connectReq.end();
	});
}

export async function proxyFetch(
	input: string | URL,
	init?: RequestInit,
	options?: ProxyFetchOptions,
): Promise<Response> {
	const env = options?.env ?? (ensureEnvProxy(), process.env);
	let currentUrl = input instanceof URL ? new URL(input.href) : new URL(input);
	if (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") {
		return await globalThis.fetch(input, init);
	}
	if (currentUrl.username || currentUrl.password) {
		throw new TypeError("Request cannot be constructed from a URL that includes credentials.");
	}

	const signal = init?.signal ?? undefined;
	if (signal?.aborted) {
		throw getAbortReason(signal);
	}

	const redirectMode = init?.redirect ?? "follow";
	let currentProxy = resolveProxyForUrl(currentUrl, env);

	if (currentProxy === null && (!hasConfiguredProxyEnv(env) || redirectMode !== "follow")) {
		return await globalThis.fetch(input, init);
	}

	let method = (init?.method ?? "GET").toUpperCase();
	const headers = new Headers(init?.headers);
	let normalizedBody: NormalizedBody | null = null;
	let redirectCount = 0;

	while (true) {
		if (signal?.aborted) {
			throw getAbortReason(signal);
		}

		let status: number;
		let respHeaders: Headers;
		let response: Response | null;

		if (currentProxy === null) {
			const directInit: RequestInit =
				redirectCount === 0
					? { ...init, redirect: "manual" }
					: {
							method,
							headers,
							...(normalizedBody?.kind === "buffer"
								? { body: new Uint8Array(normalizedBody.data) }
								: normalizedBody?.kind === "stream"
									? { body: normalizedBody.stream }
									: {}),
							...(signal ? { signal } : {}),
							redirect: "manual",
						};
			const directResp = await globalThis.fetch(currentUrl, directInit);
			status = directResp.status;
			respHeaders = directResp.headers;
			response = directResp;
			if (!REDIRECT_STATUSES.has(status) || !respHeaders.has("location") || redirectMode !== "follow") {
				return redirectCount > 0 ? attachResponseMeta(directResp, currentUrl.href, true) : directResp;
			}
			void directResp.body?.cancel().catch(() => {});
		} else {
			if (normalizedBody === null) {
				normalizedBody = await normalizeRequestBody(init?.body);
			}
			const hop = await sendProxiedHop(
				currentUrl,
				currentProxy,
				method,
				headers,
				normalizedBody,
				signal,
				redirectMode !== "manual",
			);
			status = hop.status;
			respHeaders = hop.headers;
			response = hop.response;
			if (REDIRECT_STATUSES.has(status) && respHeaders.has("location")) {
				if (redirectMode === "error") {
					throw new TypeError("fetch failed", { cause: new Error("Unexpected redirect") });
				}
				if (redirectMode === "manual") {
					return attachResponseMeta(response!, currentUrl.href, redirectCount > 0);
				}
			} else {
				return attachResponseMeta(response!, currentUrl.href, redirectCount > 0);
			}
		}

		redirectCount += 1;
		if (redirectCount > MAX_REDIRECTS) {
			throw new TypeError("fetch failed", { cause: new Error("Redirect count exceeded") });
		}

		const location = respHeaders.get("location")!;
		let nextUrl: URL;
		try {
			nextUrl = new URL(location, currentUrl);
		} catch {
			throw new TypeError("fetch failed", { cause: new Error("Invalid redirect location") });
		}
		if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
			throw new TypeError(`Unsupported redirect protocol "${nextUrl.protocol}".`);
		}
		if (nextUrl.username || nextUrl.password) {
			throw new TypeError("Redirect location cannot include credentials.");
		}

		if (
			(status === 303 && method !== "GET" && method !== "HEAD") ||
			((status === 301 || status === 302) && method === "POST")
		) {
			method = "GET";
			normalizedBody = { kind: "none" };
			for (const name of BODY_HEADERS) headers.delete(name);
		} else if (normalizedBody === null) {
			if (init?.body instanceof ReadableStream) {
				throw new TypeError("Cannot follow redirect with a streaming request body.");
			}
			normalizedBody = await normalizeRequestBody(init?.body);
		} else if (normalizedBody.kind === "stream") {
			throw new TypeError("Cannot follow redirect with a streaming request body.");
		}

		if (nextUrl.origin !== currentUrl.origin) {
			for (const name of CROSS_ORIGIN_STRIP_HEADERS) headers.delete(name);
		}

		currentUrl = nextUrl;
		currentProxy = resolveProxyForUrl(currentUrl, env);
	}
}
