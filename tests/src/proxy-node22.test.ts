import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
	Agent,
	AnthropicProvider,
	AuthStore,
	CancelledError,
	GeminiProvider,
	HTTPStatusError,
	iterSse,
	OpenAIChatProvider,
	OpenAIResponsesProvider,
	proxyFetch,
	resolveProxyForUrl,
	shouldBypassProxy,
	type JsonObject,
	type ObserverEvent,
} from "@freehandts/core";
import { listRemoteModels, McpClient, probeConnectionModels, refreshModelsCache } from "@freehandts/host";

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CORE_DIST_URL = pathToFileURL(join(REPO_ROOT, "packages/core/dist/index.js")).href;
const HOST_DIST_URL = pathToFileURL(join(REPO_ROOT, "packages/host/dist/index.js")).href;

const PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"http_proxy",
	"HTTPS_PROXY",
	"https_proxy",
	"NO_PROXY",
	"no_proxy",
	"ALL_PROXY",
	"all_proxy",
] as const;

function makeTempDir(t: TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function withEnv<T>(
	overrides: Readonly<Record<string, string | undefined>>,
	fn: () => Promise<T>,
): Promise<T> {
	const keys = new Set<string>([...PROXY_ENV_KEYS, ...Object.keys(overrides)]);
	const previous = new Map<string, string | undefined>();
	for (const key of keys) {
		previous.set(key, process.env[key]);
		delete process.env[key];
	}
	for (const [key, value] of Object.entries(overrides)) {
		if (value !== undefined) process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function listenServer<T extends http.Server>(
	t: TestContext,
	server: T,
	host = "127.0.0.1",
): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, host, resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return (server.address() as AddressInfo).port;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise<Buffer>((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

interface RecordedProxyRequest {
	readonly kind: "http" | "connect";
	readonly method: string;
	readonly url: string;
	readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

async function startLoopbackProxy(
	t: TestContext,
	options?: {
		readonly requiredAuth?: string;
		readonly tls?: { readonly key: Buffer; readonly cert: Buffer };
		readonly onConnect?: (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => boolean;
	},
): Promise<{
	readonly port: number;
	readonly records: RecordedProxyRequest[];
	readonly tunnelSockets: Set<Duplex>;
	readonly upstreamSockets: Set<Duplex>;
}> {
	const records: RecordedProxyRequest[] = [];
	const tunnelSockets = new Set<Duplex>();
	const upstreamSockets = new Set<Duplex>();

	const handleHttp = (req: IncomingMessage, res: ServerResponse) => {
		records.push({
			kind: "http",
			method: req.method ?? "",
			url: req.url ?? "",
			headers: { ...req.headers },
		});
		if (options?.requiredAuth && req.headers["proxy-authorization"] !== options.requiredAuth) {
			req.resume();
			res.writeHead(407, "Proxy Authentication Required", {
				"Proxy-Authenticate": 'Basic realm="test"',
				"Content-Type": "text/plain",
			});
			res.end("proxy auth required");
			return;
		}
		let target: URL;
		try {
			target = new URL(req.url ?? "");
		} catch {
			req.resume();
			res.writeHead(400);
			res.end("expected absolute URI");
			return;
		}
		const forwardHeaders: http.OutgoingHttpHeaders = {};
		for (const [k, v] of Object.entries(req.headers)) {
			const lower = k.toLowerCase();
			if (lower === "proxy-authorization" || lower === "proxy-connection") continue;
			if (v !== undefined) forwardHeaders[k] = v;
		}
		forwardHeaders["host"] = target.host;
		const upstream = http.request(
			{
				hostname: target.hostname.replace(/^\[|\]$/g, ""),
				port: target.port ? Number(target.port) : 80,
				method: req.method,
				path: `${target.pathname}${target.search}`,
				headers: forwardHeaders,
				agent: new http.Agent({ keepAlive: false }),
			},
			(upRes) => {
				res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, upRes.rawHeaders);
				upRes.pipe(res);
				upRes.on("error", () => res.destroy());
			},
		);
		upstream.on("socket", (sock) => {
			upstreamSockets.add(sock);
			sock.once("close", () => upstreamSockets.delete(sock));
		});
		upstream.on("error", (err) => {
			if (!res.headersSent) {
				res.writeHead(502);
				res.end(err.message);
			} else {
				res.destroy();
			}
		});
		req.on("close", () => {
			if (!req.complete) upstream.destroy();
		});
		res.on("close", () => {
			if (!res.writableEnded) upstream.destroy();
		});
		req.pipe(upstream);
	};

	const server = options?.tls
		? createHttpsServer(options.tls, handleHttp)
		: createHttpServer(handleHttp);

	server.on("connect", (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
		tunnelSockets.add(clientSocket);
		clientSocket.once("close", () => tunnelSockets.delete(clientSocket));
		records.push({
			kind: "connect",
			method: req.method ?? "CONNECT",
			url: req.url ?? "",
			headers: { ...req.headers },
		});
		if (options?.onConnect?.(req, clientSocket, head)) {
			return;
		}
		if (options?.requiredAuth && req.headers["proxy-authorization"] !== options.requiredAuth) {
			clientSocket.end(
				"HTTP/1.1 407 Proxy Authentication Required\r\n" +
					'Proxy-Authenticate: Basic realm="test"\r\n' +
					"Retry-After: 3\r\n" +
					"\r\n",
			);
			return;
		}
		const authority = req.url ?? "";
		const parsed = new URL(`https://${authority}`);
		const remote = netConnect(
			Number(parsed.port || "443"),
			parsed.hostname.replace(/^\[|\]$/g, ""),
			() => {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length > 0) remote.write(head);
				remote.pipe(clientSocket);
				clientSocket.pipe(remote);
			},
		);
		tunnelSockets.add(remote);
		remote.once("close", () => tunnelSockets.delete(remote));
		remote.on("error", () => {
			if (!clientSocket.destroyed) {
				clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
			}
		});
		clientSocket.on("error", () => remote.destroy());
		clientSocket.once("close", () => remote.destroy());
		remote.once("close", () => clientSocket.destroy());
	});

	t.after(() => {
		for (const sock of tunnelSockets) sock.destroy();
		for (const sock of upstreamSockets) sock.destroy();
	});

	const port = await listenServer(t, server);
	return { port, records, tunnelSockets, upstreamSockets };
}

function generateTlsFixtures(dir: string): {
	readonly caPath: string;
	readonly leafKey: Buffer;
	readonly leafCert: Buffer;
	readonly wrongSanKey: Buffer;
	readonly wrongSanCert: Buffer;
	readonly selfSignedKey: Buffer;
	readonly selfSignedCert: Buffer;
} {
	const caKey = join(dir, "ca.key");
	const caPath = join(dir, "ca.crt");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-keyout",
			caKey,
			"-out",
			caPath,
			"-days",
			"1",
			"-nodes",
			"-subj",
			"/CN=FreeHandTS-Test-CA",
		],
		{ stdio: "ignore" },
	);
	const sign = (name: string, san: string): { readonly key: Buffer; readonly cert: Buffer } => {
		const key = join(dir, `${name}.key`);
		const csr = join(dir, `${name}.csr`);
		const cert = join(dir, `${name}.crt`);
		const ext = join(dir, `${name}.ext`);
		writeFileSync(
			ext,
			`subjectAltName=${san}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`,
		);
		execFileSync(
			"openssl",
			["req", "-newkey", "rsa:2048", "-keyout", key, "-out", csr, "-days", "1", "-nodes", "-subj", `/CN=${name}`],
			{ stdio: "ignore" },
		);
		execFileSync(
			"openssl",
			["x509", "-req", "-in", csr, "-CA", caPath, "-CAkey", caKey, "-CAcreateserial", "-out", cert, "-days", "1", "-extfile", ext],
			{ stdio: "ignore" },
		);
		return { key: readFileSync(key), cert: readFileSync(cert) };
	};
	const leaf = sign("loopback", "IP:127.0.0.1,DNS:localhost");
	const wrongSan = sign("wrong", "DNS:wrong.example.com");
	const selfKeyPath = join(dir, "self.key");
	const selfCertPath = join(dir, "self.crt");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-keyout",
			selfKeyPath,
			"-out",
			selfCertPath,
			"-days",
			"1",
			"-nodes",
			"-subj",
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	return {
		caPath,
		leafKey: leaf.key,
		leafCert: leaf.cert,
		wrongSanKey: wrongSan.key,
		wrongSanCert: wrongSan.cert,
		selfSignedKey: readFileSync(selfKeyPath),
		selfSignedCert: readFileSync(selfCertPath),
	};
}

function acceptWebSocket(req: IncomingMessage, socket: Duplex): void {
	const key = String(req.headers["sec-websocket-key"] ?? "");
	const accept = createHash("sha1")
		.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
		.digest("base64");
	socket.write(
		[
			"HTTP/1.1 101 Switching Protocols",
			"Upgrade: websocket",
			"Connection: Upgrade",
			`Sec-WebSocket-Accept: ${accept}`,
			"\r\n",
		].join("\r\n"),
	);
}

function encodeWsTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	if (payload.length < 126) {
		return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
	}
	const hdr = Buffer.alloc(4);
	hdr[0] = 0x81;
	hdr[1] = 126;
	hdr.writeUInt16BE(payload.length, 2);
	return Buffer.concat([hdr, payload]);
}

function createAgentWithConfig(
	t: TestContext,
	config: JsonObject,
	options?: { readonly steerable?: boolean },
): { readonly agent: Agent; readonly sessionDir: string } {
	const root = makeTempDir(t, "fh-proxy-agent-");
	const sessionDir = join(root, "session");
	const workdir = join(root, "work");
	mkdirSync(workdir, { recursive: true });
	const agent = new Agent({
		sessionDir,
		homeDir: join(root, "home"),
		logToStderr: false,
		...(options?.steerable !== undefined ? { steerable: options.steerable } : {}),
	});
	writeFileSync(
		join(sessionDir, "config.json"),
		JSON.stringify({
			provider: "openai-responses",
			model: "gpt-6-astra",
			auth: "none",
			workdir,
			stream: true,
			request_max_retries: 0,
			stream_max_retries: 0,
			unbounded_connection_retries: false,
			...config,
		}),
	);
	return { agent, sessionDir };
}

test("resolveProxyForUrl and shouldBypassProxy handle precedence, NO_PROXY patterns, and invalid schemes safely", () => {
	// Lowercase wins over uppercase; empty/whitespace values fall through.
	assert.equal(
		resolveProxyForUrl(new URL("http://api.example.com/v1"), {
			http_proxy: "http://lower:8001",
			HTTP_PROXY: "http://upper:8002",
		})?.href,
		"http://lower:8001/",
	);
	assert.equal(
		resolveProxyForUrl(new URL("http://api.example.com/v1"), {
			http_proxy: "   ",
			HTTP_PROXY: "http://upper:8002",
		})?.href,
		"http://upper:8002/",
	);
	assert.equal(
		resolveProxyForUrl(new URL("https://api.example.com/v1"), {
			https_proxy: "http://sec-lower:8443",
			HTTPS_PROXY: "http://sec-upper:9443",
		})?.href,
		"http://sec-lower:8443/",
	);

	// Strict per-scheme mapping: https/wss do not inherit HTTP_PROXY; ALL_PROXY is ignored.
	assert.equal(
		resolveProxyForUrl(new URL("https://api.example.com/v1"), { HTTP_PROXY: "http://p:8080" }),
		null,
	);
	assert.equal(
		resolveProxyForUrl(new URL("wss://api.example.com/v1"), { HTTPS_PROXY: "http://p:8443" })?.href,
		"http://p:8443/",
	);
	assert.equal(
		resolveProxyForUrl(new URL("ws://api.example.com/v1"), { HTTP_PROXY: "http://p:8080" })?.href,
		"http://p:8080/",
	);
	assert.equal(
		resolveProxyForUrl(new URL("http://api.example.com/v1"), { ALL_PROXY: "http://p:8080" }),
		null,
	);
	assert.equal(
		resolveProxyForUrl(new URL("data:text/plain,hi"), { HTTP_PROXY: "http://p:8080" }),
		null,
	);

	// NO_PROXY patterns.
	assert.equal(shouldBypassProxy(new URL("https://anywhere.example/"), { NO_PROXY: "*" }), true);
	assert.equal(
		shouldBypassProxy(new URL("http://api.example.com/"), { no_proxy: "other.com", NO_PROXY: "example.com" }),
		false,
	);
	assert.equal(
		shouldBypassProxy(new URL("http://api.example.com/"), { no_proxy: "", NO_PROXY: "example.com" }),
		true,
	);
	const noProxyEnv = {
		NO_PROXY: "example.com, .internal.local, *.corp.test, 127.0.0.1:8080, [::1]:9090, 0:0:0:0:0:0:0:2, 10.0.0.0/8, fd00::/8, 0.1, ., *., bad:port, [::1, 10.0.0.1/99",
	};
	assert.equal(shouldBypassProxy(new URL("http://example.com/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://sub.example.com/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://badexample.com/"), noProxyEnv), false);
	assert.equal(shouldBypassProxy(new URL("http://internal.local/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://api.internal.local./"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://notinternal.local/"), noProxyEnv), false);
	assert.equal(shouldBypassProxy(new URL("http://box.corp.test/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://a.b.corp.test/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://corp.test/"), noProxyEnv), false);
	assert.equal(shouldBypassProxy(new URL("http://127.0.0.1:8080/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://127.0.0.1:8081/"), noProxyEnv), false);
	assert.equal(shouldBypassProxy(new URL("http://[::1]:9090/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://[::1]:9091/"), noProxyEnv), false);
	assert.equal(shouldBypassProxy(new URL("http://[::2]:1234/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://10.24.0.5/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://192.168.1.1/"), noProxyEnv), false);
	assert.equal(shouldBypassProxy(new URL("http://[fd12::1]/"), noProxyEnv), true);
	assert.equal(shouldBypassProxy(new URL("http://127.0.0.1/"), { NO_PROXY: "127.0.0.1:80" }), true);
	assert.equal(shouldBypassProxy(new URL("https://api.host/"), { NO_PROXY: "api.host:443" }), true);
	assert.equal(shouldBypassProxy(new URL("http://api.host/"), { NO_PROXY: "api.host:443" }), false);

	// Unsupported / malformed proxy schemes throw without leaking credentials.
	for (const bad of [
		"socks5://alice:TOPSECRET_PW@127.0.0.1:1080",
		"socks4://alice:TOPSECRET_PW@127.0.0.1:1080",
		"ftp://alice:TOPSECRET_PW@127.0.0.1:21",
		"alice:TOPSECRET_PW@127.0.0.1:8080",
		"http://alice:TOPSECRET_PW@127.0.0.1:0",
	]) {
		assert.throws(
			() => resolveProxyForUrl(new URL("https://api.example.com/v1"), { HTTPS_PROXY: bad }),
			(err: unknown) =>
				err instanceof TypeError &&
				!err.message.includes("TOPSECRET_PW") &&
				!err.message.includes("alice"),
		);
	}
	// Bypassed target ignores unrelated socks5 proxy.
	assert.equal(
		resolveProxyForUrl(new URL("http://127.0.0.1:3000/v1"), {
			HTTP_PROXY: "socks5://alice:secret@127.0.0.1:1080",
			NO_PROXY: "127.0.0.1",
		}),
		null,
	);
});

test("HTTP forward proxy forwards absolute URI, isolates Proxy-Authorization, and streams SSE incrementally", async (t) => {
	let releaseSecondChunk!: () => void;
	const secondChunkGate = new Promise<void>((resolve) => {
		releaseSecondChunk = resolve;
	});
	const targetRequests: Array<{
		readonly method: string;
		readonly url: string;
		readonly headers: Readonly<Record<string, string | string[] | undefined>>;
		readonly body: string;
	}> = [];

	const target = createHttpServer(async (req, res) => {
		const body = (await readBody(req)).toString("utf8");
		targetRequests.push({
			method: req.method ?? "",
			url: req.url ?? "",
			headers: { ...req.headers },
			body,
		});
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
		res.write('event: delta\ndata: {"part":1}\n\n');
		await secondChunkGate;
		res.write('event: delta\ndata: {"part":2}\n\n');
		res.end();
	});
	const targetPort = await listenServer(t, target);

	const expectedBasic = `Basic ${Buffer.from("user@corp:s:ec/ret", "utf8").toString("base64")}`;
	const proxy = await startLoopbackProxy(t, { requiredAuth: expectedBasic });

	const env = {
		HTTP_PROXY: `http://user%40corp:s%3Aec%2Fret@127.0.0.1:${proxy.port}`,
	};
	const resp = await proxyFetch(
		`http://127.0.0.1:${targetPort}/v1/responses?x=1#frag`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer target-api-secret",
				// Caller-supplied Proxy-Authorization must be stripped/replaced by proxy config.
				"Proxy-Authorization": "Basic ZmFrZTpjcmVk",
			},
			body: JSON.stringify({ hello: "world" }),
		},
		{ env, forceNodeHttpProxy: true },
	);

	assert.equal(resp.status, 200);
	assert.ok(resp.body);
	const received: Array<{ readonly event: string | null; readonly data: string }> = [];
	const ac = new AbortController();
	for await (const ev of iterSse(resp.body, ac.signal, 5_000)) {
		received.push(ev);
		if (received.length === 1) {
			// Proves chunk 1 arrived BEFORE chunk 2 was sent by the origin server.
			releaseSecondChunk();
		}
	}
	assert.deepEqual(received, [
		{ event: "delta", data: '{"part":1}' },
		{ event: "delta", data: '{"part":2}' },
	]);

	assert.equal(proxy.records.length, 1);
	assert.equal(proxy.records[0]?.kind, "http");
	assert.equal(proxy.records[0]?.url, `http://127.0.0.1:${targetPort}/v1/responses?x=1`);
	assert.equal(proxy.records[0]?.headers["host"], `127.0.0.1:${targetPort}`);
	assert.equal(proxy.records[0]?.headers["proxy-authorization"], expectedBasic);

	assert.equal(targetRequests.length, 1);
	assert.equal(targetRequests[0]?.url, "/v1/responses?x=1");
	assert.equal(targetRequests[0]?.headers["authorization"], "Bearer target-api-secret");
	assert.equal(targetRequests[0]?.headers["proxy-authorization"], undefined);
	assert.equal(targetRequests[0]?.body, '{"hello":"world"}');
});

test("HTTP proxy decodes gzip/br responses, handles 204/HEAD null bodies, and preserves multiple Set-Cookie headers", async (t) => {
	const target = createHttpServer((req, res) => {
		req.resume();
		if (req.url === "/gzip") {
			res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
			res.end(zlib.gzipSync(Buffer.from('{"ok":"gzip"}')));
		} else if (req.url === "/br") {
			res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "br" });
			res.end(zlib.brotliCompressSync(Buffer.from('{"ok":"br"}')));
		} else if (req.url === "/empty") {
			res.writeHead(204, { "Set-Cookie": ["a=1", "b=2"] });
			res.end();
		} else {
			res.writeHead(200, { "Content-Length": "5" });
			if (req.method === "HEAD") res.end();
			else res.end("hello");
		}
	});
	const targetPort = await listenServer(t, target);
	const proxy = await startLoopbackProxy(t);
	const opts = { env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` }, forceNodeHttpProxy: true };

	const gz = await proxyFetch(`http://127.0.0.1:${targetPort}/gzip`, undefined, opts);
	assert.equal(gz.headers.get("content-encoding"), null);
	assert.equal(await gz.text(), '{"ok":"gzip"}');

	const br = await proxyFetch(`http://127.0.0.1:${targetPort}/br`, undefined, opts);
	assert.equal(br.headers.get("content-encoding"), null);
	assert.equal(await br.text(), '{"ok":"br"}');

	const empty = await proxyFetch(`http://127.0.0.1:${targetPort}/empty`, undefined, opts);
	assert.equal(empty.status, 204);
	assert.equal(empty.body, null);
	assert.deepEqual(empty.headers.getSetCookie(), ["a=1", "b=2"]);

	const head = await proxyFetch(`http://127.0.0.1:${targetPort}/head`, { method: "HEAD" }, opts);
	assert.equal(head.status, 200);
	assert.equal(head.body, null);
});

test("HTTPS CONNECT tunnel (HTTP and HTTPS proxies), strict TLS verification, auth isolation, and Node 22 natural startup", async (t) => {
	const tlsDir = makeTempDir(t, "fh-proxy-tls-");
	const certs = generateTlsFixtures(tlsDir);

	let seenSni: string | undefined;
	const targetHeaders: Array<Readonly<Record<string, string | string[] | undefined>>> = [];
	let tlsStreamClosed!: () => void;
	const tlsStreamClosedPromise = new Promise<void>((resolve) => {
		tlsStreamClosed = resolve;
	});
	const okTarget = createHttpsServer(
		{
			key: certs.leafKey,
			cert: certs.leafCert,
			SNICallback: (servername, cb) => {
				seenSni = servername;
				cb(null, undefined);
			},
		},
		(req, res) => {
			req.resume();
			targetHeaders.push({ ...req.headers });
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write('data: {"tunneled":true}\n\n');
			if (req.url === "/stream-abort") {
				res.once("close", () => tlsStreamClosed());
				return;
			}
			res.end();
		},
	);
	const okPort = await listenServer(t, okTarget);

	let wrongSanHits = 0;
	const wrongSanTarget = createHttpsServer(
		{ key: certs.wrongSanKey, cert: certs.wrongSanCert },
		(_req, res) => {
			wrongSanHits += 1;
			res.writeHead(200);
			res.end("should never reach");
		},
	);
	const wrongSanPort = await listenServer(t, wrongSanTarget);

	let selfSignedHits = 0;
	const selfSignedTarget = createHttpsServer(
		{ key: certs.selfSignedKey, cert: certs.selfSignedCert },
		(_req, res) => {
			selfSignedHits += 1;
			res.writeHead(200);
			res.end("should never reach");
		},
	);
	const selfSignedPort = await listenServer(t, selfSignedTarget);

	const plainTarget = createHttpServer((req, res) => {
		req.resume();
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end(`plain:${req.headers["proxy-authorization"] ?? "none"}`);
	});
	const plainPort = await listenServer(t, plainTarget);

	const proxyPass = "super-secret-p@ss!";
	const expectedBasic = `Basic ${Buffer.from(`proxyuser@corp:${proxyPass}`, "utf8").toString("base64")}`;
	const httpProxy = await startLoopbackProxy(t, { requiredAuth: expectedBasic });
	const httpsProxy = await startLoopbackProxy(t, {
		requiredAuth: expectedBasic,
		tls: { key: certs.leafKey, cert: certs.leafCert },
	});

	// Child script with NODE_EXTRA_CA_CERTS set naturally from process startup (no forceNodeHttpProxy!).
	const proxyUrlStr = `http://proxyuser%40corp:${encodeURIComponent(proxyPass)}@127.0.0.1:${httpProxy.port}`;
	const httpsProxyUrlStr = `https://proxyuser%40corp:${encodeURIComponent(proxyPass)}@127.0.0.1:${httpsProxy.port}`;
	const script = `
		import assert from "node:assert/strict";
		import { Agent, CancelledError, iterSse, ModelError, OpenAIResponsesProvider, proxyFetch } from ${JSON.stringify(CORE_DIST_URL)};
		import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
		import { tmpdir } from "node:os";
		import { join } from "node:path";

		const hdrs = {
			Authorization: "Bearer inner-api-token",
			"x-api-key": "anthropic-secret",
			"x-goog-api-key": "gemini-secret",
			Cookie: "sid=inner-cookie",
			"Proxy-Authorization": "Basic cm9ndWU6dG9rZW4=",
		};

		// 1. HTTPS target by IP literal via HTTP CONNECT proxy (natural startup HTTPS_PROXY).
		const r1 = await proxyFetch("https://127.0.0.1:${okPort}/v1/responses", { method: "POST", headers: hdrs, body: "{}" });
		assert.equal(r1.status, 200);
		assert.match(await r1.text(), /"tunneled":true/);

		// 2. HTTPS target by hostname (localhost) via HTTP CONNECT proxy (verifies DNS SAN + SNI).
		const r2 = await proxyFetch("https://localhost:${okPort}/v1/responses", { headers: hdrs });
		assert.equal(r2.status, 200);
		assert.match(await r2.text(), /"tunneled":true/);

		// 3. Wrong SAN signed by trusted CA must be rejected before inner request is sent.
		await assert.rejects(
			proxyFetch("https://127.0.0.1:${wrongSanPort}/v1", { headers: hdrs }, { forceNodeHttpProxy: true }),
			(err) => err instanceof TypeError && err.message === "fetch failed" && err.cause?.code === "ERR_TLS_CERT_ALTNAME_INVALID",
		);

		// 4. Untrusted self-signed cert must be rejected with 0 retries in Agent.callModel().
		const root = mkdtempSync(join(tmpdir(), "fh-proxy-tls-agent-"));
		try {
			const sessionDir = join(root, "session");
			const workdir = join(root, "work");
			mkdirSync(workdir, { recursive: true });
			const agent = new Agent({ sessionDir, homeDir: join(root, "home"), logToStderr: false });
			writeFileSync(join(sessionDir, "config.json"), JSON.stringify({
				provider: "openai-responses",
				model: "gpt-5",
				auth: "none",
				api_base: "https://127.0.0.1:${selfSignedPort}/v1",
				workdir,
				stream: false,
				request_max_retries: 3,
				stream_max_retries: 3,
				unbounded_connection_retries: true,
			}));
			agent.start();
			agent.items = [new OpenAIResponsesProvider().user([{ type: "input_text", text: "hi" }])];
			let retries = 0;
			agent.observer = (ev) => { if (ev.kind === "retry") retries += 1; };
			await assert.rejects(
				agent.callModel(),
				(err) => err instanceof ModelError && err.status === 0 && /certificate/i.test(err.body),
			);
			assert.equal(retries, 0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}

		// 5. HTTPS proxy (TLS to proxy) for both plain HTTP target and nested HTTPS CONNECT target.
		const rPlain = await proxyFetch(
			"http://127.0.0.1:${plainPort}/p",
			{ headers: { Authorization: "Bearer t" } },
			{ env: { HTTP_PROXY: ${JSON.stringify(httpsProxyUrlStr)} }, forceNodeHttpProxy: true },
		);
		assert.equal(await rPlain.text(), "plain:none");

		const rNested = await proxyFetch(
			"https://127.0.0.1:${okPort}/nested",
			{ headers: hdrs },
			{ env: { HTTPS_PROXY: ${JSON.stringify(httpsProxyUrlStr)} }, forceNodeHttpProxy: true },
		);
		assert.equal(rNested.status, 200);
		assert.match(await rNested.text(), /"tunneled":true/);

		// 6. Mid-stream abort over HTTPS CONNECT tunnel terminates iterSse and closes origin socket.
		const tlsAc = new AbortController();
		const rAbort = await proxyFetch("https://127.0.0.1:${okPort}/stream-abort", { headers: hdrs, signal: tlsAc.signal });
		await assert.rejects(async () => {
			for await (const ev of iterSse(rAbort.body, tlsAc.signal, 5_000)) {
				assert.match(ev.data, /"tunneled":true/);
				tlsAc.abort();
			}
		}, CancelledError);
		console.log("TLS_SUBPROCESS_OK");
	`;

	const child = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
		env: {
			PATH: process.env["PATH"] ?? "",
			HOME: process.env["HOME"] ?? tlsDir,
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			NODE_EXTRA_CA_CERTS: certs.caPath,
			HTTPS_PROXY: proxyUrlStr,
			HTTP_PROXY: proxyUrlStr,
		},
	});
	assert.equal(child.stdout.trim(), "TLS_SUBPROCESS_OK");
	// No experimental EnvHttpProxyAgent warning on stderr, and no proxy secrets anywhere.
	assert.equal(child.stderr.trim(), "");
	assert.equal(child.stdout.includes(proxyPass), false);
	assert.equal(child.stderr.includes(proxyPass), false);

	// SNI was sent for localhost (and not for IP literal).
	assert.equal(seenSni, "localhost");
	assert.equal(wrongSanHits, 0);
	assert.equal(selfSignedHits, 0);

	// CONNECT requests carry ONLY Proxy-Authorization + Host, NEVER target credentials.
	const connectRecs = [...httpProxy.records, ...httpsProxy.records].filter((r) => r.kind === "connect");
	assert.ok(connectRecs.length >= 4);
	for (const rec of connectRecs) {
		assert.equal(rec.headers["proxy-authorization"], expectedBasic);
		assert.equal(rec.headers["authorization"], undefined);
		assert.equal(rec.headers["x-api-key"], undefined);
		assert.equal(rec.headers["x-goog-api-key"], undefined);
		assert.equal(rec.headers["cookie"], undefined);
	}

	await tlsStreamClosedPromise;
	// Inner HTTPS target (behind dumb byte-piping CONNECT tunnel) received target creds and NEVER Proxy-Authorization.
	assert.equal(targetHeaders.length, 4);
	for (const h of targetHeaders) {
		assert.equal(h["authorization"], "Bearer inner-api-token");
		assert.equal(h["x-api-key"], "anthropic-secret");
		assert.equal(h["x-goog-api-key"], "gemini-secret");
		assert.equal(h["cookie"], "sid=inner-cookie");
		assert.equal(h["proxy-authorization"], undefined);
	}

	// Without NODE_EXTRA_CA_CERTS, HTTPS proxy itself must reject untrusted CA cert.
	await assert.rejects(
		proxyFetch(
			`http://127.0.0.1:${plainPort}/p`,
			undefined,
			{ env: { HTTP_PROXY: httpsProxyUrlStr }, forceNodeHttpProxy: true },
		),
		(err: unknown) => err instanceof TypeError && err.message === "fetch failed",
	);

	// Non-200 CONNECT (407 with Retry-After and reflected credentials in status text) maps to HTTPStatusError with credentials redacted.
	const reflectingProxy = await startLoopbackProxy(t, {
		onConnect: (_req, sock) => {
			sock.end(
				`HTTP/1.1 407 Denied for ${proxyPass} ${expectedBasic} http://u:${proxyPass}@127.0.0.1\r\n` +
					"Retry-After: 7\r\n\r\n",
			);
			return true;
		},
	});
	await assert.rejects(
		proxyFetch(
			`https://127.0.0.1:${okPort}/v1`,
			undefined,
			{
				env: {
					HTTPS_PROXY: `http://proxyuser%40corp:${encodeURIComponent(proxyPass)}@127.0.0.1:${reflectingProxy.port}`,
				},
				forceNodeHttpProxy: true,
			},
		),
		(err: unknown) => {
			assert.ok(err instanceof HTTPStatusError);
			assert.equal(err.status, 407);
			assert.equal(err.retryAfterSec, 7);
			assert.equal(err.message.includes(proxyPass), false);
			assert.equal(err.body.includes(proxyPass), false);
			assert.equal(err.body.includes(expectedBasic), false);
			assert.equal(err.body.includes(expectedBasic.slice(6)), false);
			return true;
		},
	);
});

test("NO_PROXY bypasses matching host/port and redirects re-evaluate proxy and strip cross-origin credentials", async (t) => {
	const seenB: Array<{
		readonly method: string;
		readonly headers: Readonly<Record<string, string | string[] | undefined>>;
		readonly body: string;
	}> = [];
	const serverB = createHttpServer(async (req, res) => {
		const body = (await readBody(req)).toString("utf8");
		seenB.push({ method: req.method ?? "", headers: { ...req.headers }, body });
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end(`B:${req.method}:${body}`);
	});
	const portB = await listenServer(t, serverB);

	const serverA = createHttpServer(async (req, res) => {
		const body = (await readBody(req)).toString("utf8");
		if (req.url === "/redir-to-b") {
			res.writeHead(302, { Location: `http://127.0.0.1:${portB}/dest` });
			res.end();
		} else if (req.url === "/redir-307") {
			res.writeHead(307, { Location: `http://127.0.0.1:${portB}/dest307` });
			res.end();
		} else if (req.url === "/loop") {
			res.writeHead(302, { Location: "/loop" });
			res.end();
		} else {
			res.writeHead(200);
			res.end(`A:${body}`);
		}
	});
	const portA = await listenServer(t, serverA);
	const proxy = await startLoopbackProxy(t);

	// Port-scoped bypass: portB bypasses proxy, portA goes through proxy.
	const envBypassB = {
		HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
		NO_PROXY: `127.0.0.1:${portB}`,
	};
	const directRes = await proxyFetch(`http://127.0.0.1:${portB}/direct`, undefined, {
		env: envBypassB,
		forceNodeHttpProxy: true,
	});
	assert.equal(await directRes.text(), "B:GET:");
	assert.equal(proxy.records.length, 0);

	// Proxied POST on A -> 302 cross-origin redirect to bypassed B:
	// hop 1 proxied, hop 2 direct, POST rewritten to GET, credentials stripped.
	const redirRes = await proxyFetch(
		`http://127.0.0.1:${portA}/redir-to-b`,
		{
			method: "POST",
			headers: {
				Authorization: "Bearer secret-a",
				"x-api-key": "key-a",
				"x-goog-api-key": "gkey-a",
				Cookie: "c=secret",
				"X-Safe": "keep-me",
				"Content-Type": "application/json",
			},
			body: '{"x":1}',
		},
		{ env: envBypassB, forceNodeHttpProxy: true },
	);
	assert.equal(redirRes.status, 200);
	assert.equal(redirRes.redirected, true);
	assert.equal(redirRes.url, `http://127.0.0.1:${portB}/dest`);
	assert.equal(await redirRes.text(), "B:GET:");
	assert.equal(proxy.records.length, 1);
	assert.equal(proxy.records[0]?.url, `http://127.0.0.1:${portA}/redir-to-b`);
	const lastB = seenB.at(-1)!;
	assert.equal(lastB.method, "GET");
	assert.equal(lastB.body, "");
	assert.equal(lastB.headers["authorization"], undefined);
	assert.equal(lastB.headers["x-api-key"], undefined);
	assert.equal(lastB.headers["x-goog-api-key"], undefined);
	assert.equal(lastB.headers["cookie"], undefined);
	assert.equal(lastB.headers["x-safe"], "keep-me");

	// Direct (NO_PROXY) 307 redirect on A -> proxied B preserves POST and body and uses proxy on hop 2.
	proxy.records.length = 0;
	const envBypassA = {
		HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
		NO_PROXY: `127.0.0.1:${portA}`,
	};
	const redir307 = await proxyFetch(
		`http://127.0.0.1:${portA}/redir-307`,
		{ method: "POST", body: "payload-307" },
		{ env: envBypassA, forceNodeHttpProxy: true },
	);
	assert.equal(await redir307.text(), "B:POST:payload-307");
	assert.equal(proxy.records.length, 1);
	assert.equal(proxy.records[0]?.url, `http://127.0.0.1:${portB}/dest307`);

	// redirect: "manual" and "error" and >20 hop loop guard.
	const envAll = { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` };
	const manual = await proxyFetch(
		`http://127.0.0.1:${portA}/redir-to-b`,
		{ redirect: "manual" },
		{ env: envAll, forceNodeHttpProxy: true },
	);
	assert.equal(manual.status, 302);
	assert.equal(manual.headers.get("location"), `http://127.0.0.1:${portB}/dest`);

	await assert.rejects(
		proxyFetch(`http://127.0.0.1:${portA}/redir-to-b`, { redirect: "error" }, { env: envAll, forceNodeHttpProxy: true }),
		(err: unknown) => err instanceof TypeError && err.message === "fetch failed",
	);
	await assert.rejects(
		proxyFetch(`http://127.0.0.1:${portA}/loop`, undefined, { env: envAll, forceNodeHttpProxy: true }),
		(err: unknown) => err instanceof TypeError && err.cause instanceof Error && /Redirect count exceeded/.test(err.cause.message),
	);
});

test("proxyFetch handles pre-abort, CONNECT abort, timeout, mid-stream abort, reader cancel, and premature close", async (t) => {
	let targetStreamClosed!: () => void;
	const targetStreamClosedPromise = new Promise<void>((resolve) => {
		targetStreamClosed = resolve;
	});
	let cancelClosed!: () => void;
	const cancelClosedPromise = new Promise<void>((resolve) => {
		cancelClosed = resolve;
	});

	const target = createHttpServer((req, res) => {
		req.resume();
		if (req.url === "/hang-headers") {
			// Intentionally never send headers until closed.
			return;
		}
		if (req.url === "/stream-abort") {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write("data: first\n\n");
			res.once("close", () => targetStreamClosed());
			return;
		}
		if (req.url === "/stream-cancel") {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write("data: one\n\n");
			res.once("close", () => cancelClosed());
			return;
		}
		if (req.url === "/truncate") {
			res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "100" });
			res.write("partial");
			setTimeout(() => res.socket?.destroy(), 20);
			return;
		}
		res.end("ok");
	});
	const targetPort = await listenServer(t, target);

	let connectSocketClosed!: () => void;
	const connectSocketClosedPromise = new Promise<void>((resolve) => {
		connectSocketClosed = resolve;
	});
	const proxy = await startLoopbackProxy(t, {
		onConnect: (_req, sock) => {
			// Stall CONNECT response until client aborts. Node HTTP server sockets use allowHalfOpen: true.
			sock.resume();
			sock.once("end", () => sock.destroy());
			sock.once("close", () => connectSocketClosed());
			return true;
		},
	});
	const env = {
		HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
		HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
	};

	// 1. Pre-aborted signal never contacts proxy.
	const pre = new AbortController();
	pre.abort();
	await assert.rejects(
		proxyFetch(`http://127.0.0.1:${targetPort}/ok`, { signal: pre.signal }, { env, forceNodeHttpProxy: true }),
		(err: unknown) => err instanceof Error && err.name === "AbortError",
	);
	assert.equal(proxy.records.length, 0);

	// 2. Abort during stalled CONNECT handshake closes proxy socket.
	const connectAc = new AbortController();
	setTimeout(() => connectAc.abort(), 40);
	await assert.rejects(
		proxyFetch(`https://127.0.0.1:${targetPort}/v1`, { signal: connectAc.signal }, { env, forceNodeHttpProxy: true }),
		(err: unknown) => err instanceof Error && err.name === "AbortError",
	);
	await connectSocketClosedPromise;

	// 3. Timeout waiting for response headers produces TimeoutError.
	await assert.rejects(
		proxyFetch(
			`http://127.0.0.1:${targetPort}/hang-headers`,
			{ signal: AbortSignal.timeout(60) },
			{ env, forceNodeHttpProxy: true },
		),
		(err: unknown) => err instanceof Error && err.name === "TimeoutError",
	);

	// 4. Mid-stream abort terminates iterSse with CancelledError and closes origin socket.
	const streamAc = new AbortController();
	const streamResp = await proxyFetch(
		`http://127.0.0.1:${targetPort}/stream-abort`,
		{ signal: streamAc.signal },
		{ env, forceNodeHttpProxy: true },
	);
	assert.ok(streamResp.body);
	const chunks: string[] = [];
	await assert.rejects(async () => {
		for await (const ev of iterSse(streamResp.body!, streamAc.signal, 5_000)) {
			chunks.push(ev.data);
			streamAc.abort();
		}
	}, CancelledError);
	assert.deepEqual(chunks, ["first"]);
	await targetStreamClosedPromise;

	// 5. Explicit reader cancel tears down upstream socket cleanly.
	const cancelResp = await proxyFetch(
		`http://127.0.0.1:${targetPort}/stream-cancel`,
		undefined,
		{ env, forceNodeHttpProxy: true },
	);
	const reader = cancelResp.body!.getReader();
	const first = await reader.read();
	assert.equal(first.done, false);
	await reader.cancel();
	await cancelClosedPromise;

	// 6. Premature close before Content-Length rejects rather than silently succeeding.
	const truncResp = await proxyFetch(
		`http://127.0.0.1:${targetPort}/truncate`,
		undefined,
		{ env, forceNodeHttpProxy: true },
	);
	await assert.rejects(truncResp.text());
});

test("OpenAIResponsesProvider preserves direct WebSocket on unproxied/NO_PROXY targets and falls back per-target when proxied", async (t) => {
	let wsUpgrades = 0;
	let httpHits = 0;
	const wsSockets = new Set<Duplex>();
	const target = createHttpServer((req, res) => {
		req.resume();
		req.on("end", () => {
			httpHits += 1;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const finalResp = {
				id: `resp_http_${httpHits}`,
				model: "gpt-6-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "proxied-http-reply" }] }],
			};
			res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "proxied-http-reply" })}\n\n`);
			res.write(`data: ${JSON.stringify({ type: "response.completed", response: finalResp })}\n\n`);
			res.end();
		});
	});
	target.on("upgrade", (req, socket) => {
		wsUpgrades += 1;
		wsSockets.add(socket);
		socket.once("close", () => wsSockets.delete(socket));
		acceptWebSocket(req, socket);
		socket.once("data", () => {
			const finalResp = {
				id: `resp_ws_${wsUpgrades}`,
				model: "gpt-6-astra",
				status: "completed",
				output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "direct-ws-reply" }] }],
			};
			socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.created", response: { id: finalResp.id } })));
			socket.write(encodeWsTextFrame(JSON.stringify({ type: "response.completed", response: finalResp })));
		});
	});
	t.after(() => {
		for (const s of wsSockets) s.destroy();
	});
	const targetPort = await listenServer(t, target);
	const proxySecret = "ws-proxy-secret-99";
	const expectedBasic = `Basic ${Buffer.from(`wsuser:${proxySecret}`, "utf8").toString("base64")}`;
	const proxy = await startLoopbackProxy(t, { requiredAuth: expectedBasic });

	// Case A: NO_PROXY bypasses target -> stays on direct WebSocket with 0 proxy hits and 0 fallbacks.
	await withEnv(
		{
			HTTP_PROXY: `http://wsuser:${proxySecret}@127.0.0.1:${proxy.port}`,
			NO_PROXY: "127.0.0.1",
		},
		async () => {
			const { agent } = createAgentWithConfig(
				t,
				{ api_base: `http://127.0.0.1:${targetPort}/v1`, mid_turn_steering: true },
				{ steerable: true },
			);
			agent.start();
			const fallbacks: ObserverEvent[] = [];
			agent.observer = (ev) => {
				if (ev.kind === "transport_fallback") fallbacks.push(ev);
			};
			const res = await agent.submit("hello direct ws");
			assert.equal(res.status, "replied");
			assert.equal(res.summary, "direct-ws-reply");
			assert.equal(wsUpgrades, 1);
			assert.equal(httpHits, 0);
			assert.equal(proxy.records.length, 0);
			assert.equal(fallbacks.length, 0);
		},
	);

	// Case B: Proxy applies to target -> explicit transport_fallback without leaking creds or opening direct WS.
	await withEnv(
		{
			HTTP_PROXY: `http://wsuser:${proxySecret}@127.0.0.1:${proxy.port}`,
		},
		async () => {
			const { agent, sessionDir } = createAgentWithConfig(
				t,
				{ api_base: `http://127.0.0.1:${targetPort}/v1`, mid_turn_steering: true },
				{ steerable: true },
			);
			agent.start();
			const fallbacks: Array<{ readonly message: string; readonly detail: string }> = [];
			agent.observer = (ev) => {
				if (ev.kind === "transport_fallback") fallbacks.push({ message: ev.message, detail: ev.detail });
			};
			const res = await agent.submit("hello proxied");
			assert.equal(res.status, "replied");
			assert.equal(res.summary, "proxied-http-reply");
			assert.equal(wsUpgrades, 1); // No new direct WS attempt.
			assert.equal(httpHits, 1);
			assert.equal(proxy.records.length, 1);
			assert.equal(fallbacks.length, 1);
			assert.match(fallbacks[0]!.detail, /proxy/i);
			assert.equal(fallbacks[0]!.detail.includes(proxySecret), false);
			assert.equal(fallbacks[0]!.detail.includes("wsuser"), false);
			const logPath = join(sessionDir, ".state", "harness.log");
			try {
				const log = readFileSync(logPath, "utf8");
				assert.equal(log.includes(proxySecret), false);
				assert.equal(log.includes(expectedBasic), false);
			} catch {
				// Log file may not be created if unused.
			}
		},
	);

	// Case C: Unsupported socks5 proxy rejects before attempting direct WebSocket (zero leak, zero secret logged).
	await withEnv(
		{
			HTTP_PROXY: `socks5://wsuser:${proxySecret}@127.0.0.1:1080`,
		},
		async () => {
			const { agent } = createAgentWithConfig(
				t,
				{ api_base: `http://127.0.0.1:${targetPort}/v1`, mid_turn_steering: true },
				{ steerable: true },
			);
			agent.start();
			agent.items = [new OpenAIResponsesProvider().user([{ type: "input_text", text: "blocked" }])];
			await assert.rejects(
				agent.callModel(),
				(err: unknown) =>
					err instanceof TypeError &&
					/socks5:/.test(err.message) &&
					!err.message.includes(proxySecret) &&
					!err.message.includes("wsuser"),
			);
			assert.equal(wsUpgrades, 1);
		},
	);
});

test("Coupled provider, OAuth refresh, model probe, and HTTP MCP transports all route through HTTP_PROXY", async (t) => {
	const target = createHttpServer(async (req, res) => {
		const raw = (await readBody(req)).toString("utf8");
		assert.equal(req.headers["proxy-authorization"], undefined);
		if (req.url === "/v1/chat/completions") {
			assert.equal(req.headers["authorization"], "Bearer chat-key");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chat_1",
					model: "m-chat",
					choices: [{ message: { role: "assistant", content: "chat-ok" }, finish_reason: "stop" }],
				}),
			);
			return;
		}
		if (req.url?.startsWith("/v1/messages")) {
			assert.equal(req.headers["x-api-key"], "ant-key");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-test",
					content: [{ type: "text", text: "ant-ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
			);
			return;
		}
		if (req.url?.startsWith("/v1beta/models/gemini-test:generateContent")) {
			assert.equal(req.headers["x-goog-api-key"], "gem-key");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					candidates: [{ content: { role: "model", parts: [{ text: "gem-ok" }] }, finishReason: "STOP" }],
				}),
			);
			return;
		}
		if (req.url === "/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "model-alpha", display_name: "Alpha" }] }));
			return;
		}
		if (req.url === "/api/accounts/oauth/token") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					access_token: "fresh-access-tok",
					refresh_token: "fresh-refresh-tok",
					expires_in: 3600,
				}),
			);
			return;
		}
		if (req.url === "/mcp") {
			const parsed = JSON.parse(raw) as { readonly id?: number; readonly method?: string };
			if (parsed.method === "initialize") {
				res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "sess-1" });
				res.write(
					`data: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-06-18", capabilities: {} } })}\n\n`,
				);
				// Leave stream open until client cancels after receiving matching response.
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(parsed.id !== undefined ? JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { tools: [] } }) : "");
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});
	const targetPort = await listenServer(t, target);
	const expectedBasic = `Basic ${Buffer.from("u:coupled-secret", "utf8").toString("base64")}`;
	const proxy = await startLoopbackProxy(t, { requiredAuth: expectedBasic });
	const base = `http://127.0.0.1:${targetPort}`;
	const home = makeTempDir(t, "fh-proxy-coupled-home-");

	await withEnv(
		{
			HTTP_PROXY: `http://u:coupled-secret@127.0.0.1:${proxy.port}`,
			FREEHANDTS_AUTH_BASE: base,
		},
		async () => {
			// OpenAI Chat, Anthropic, and Gemini providers via Agent.
			for (const [provider, key, apiBase, model, expected] of [
				["openai-chat", "chat-key", `${base}/v1`, "m-chat", "chat-ok"],
				["anthropic", "ant-key", base, "claude-test", "ant-ok"],
				["gemini", "gem-key", `${base}/v1beta`, "gemini-test", "gem-ok"],
			] as const) {
				const envKey = `TEST_KEY_${provider.replace("-", "_").toUpperCase()}`;
				process.env[envKey] = key;
				try {
					const { agent } = createAgentWithConfig(t, {
						provider,
						api_base: apiBase,
						api_key_env: envKey,
						auth: "api_key",
						model,
						stream: false,
					});
					agent.start();
					const out = await agent.submit("ping");
					assert.equal(out.summary, expected);
				} finally {
					delete process.env[envKey];
				}
			}
			assert.ok(OpenAIChatProvider && AnthropicProvider && GeminiProvider);

			// Host model listing, Anthropic cache refresh, and probeConnectionModels.
			const listed = await listRemoteModels("tok", `${base}/v1`, 5_000);
			assert.equal(listed[0]?.slug, "model-alpha");

			const antListed = await refreshModelsCache({
				token: "ant-key",
				apiBase: base,
				provider: "anthropic",
				homeDir: home,
				timeoutMs: 5_000,
			});
			assert.equal(antListed[0]?.slug, "model-alpha");

			writeFileSync(
				join(home, "config.json"),
				JSON.stringify({ provider: "openai-chat", api_base: `${base}/v1`, auth: "none" }),
			);
			const probe = await probeConnectionModels({ homeDir: home, timeoutMs: 5_000 });
			assert.deepEqual(probe, { ok: true, count: 1 });

			// OAuth token refresh.
			writeFileSync(
				join(home, "auth.json"),
				JSON.stringify({
					version: 1,
					active: "sub_1",
					accounts: {
						sub_1: {
							subject: "sub_1",
							client_id: "cid",
							access_token: "expired-tok",
							refresh_token: "rtok",
							expires_at: 1,
						},
					},
					api_keys: {},
				}),
			);
			const store = new AuthStore(home);
			const refreshed = await store.accessToken();
			assert.equal(refreshed, "fresh-access-tok");

			// HTTP MCP client (including SSE initialize response cancellation).
			const mcp = new McpClient({ url: `${base}/mcp` }, 5_000);
			await mcp.connect();
			const toolsResp = await mcp.request("tools/list");
			assert.deepEqual(toolsResp, { tools: [] });
			await mcp.close();
		},
	);

	// Confirm every single call hit the proxy (3 providers + 3 probe/list + 1 OAuth + 3 MCP = 10 requests).
	assert.equal(proxy.records.length, 10);
	for (const rec of proxy.records) {
		assert.equal(rec.headers["proxy-authorization"], expectedBasic);
	}

	// Probe error when proxy returns 407 omits proxy credentials.
	await withEnv(
		{
			HTTP_PROXY: `http://u:wrong-secret-xyz@127.0.0.1:${proxy.port}`,
		},
		async () => {
			const failedProbe = await probeConnectionModels({ homeDir: home, timeoutMs: 5_000 });
			assert.equal(failedProbe.ok, false);
			assert.equal(failedProbe.error, "Service returned HTTP 407.");
			assert.equal(failedProbe.error?.includes("wrong-secret-xyz"), false);
		},
	);
});

test("natural startup HTTP_PROXY shares unified forward transport, port/CIDR NO_PROXY, cross-origin credential stripping, and probeRemoteModels redirects on Node 22 and 24", async (t) => {
	const hitsA: Array<{ readonly url: string; readonly headers: http.IncomingHttpHeaders }> = [];
	const hitsB: Array<{ readonly url: string; readonly headers: http.IncomingHttpHeaders }> = [];

	const targetB = createHttpServer((req, res) => {
		req.resume();
		hitsB.push({ url: req.url ?? "", headers: { ...req.headers } });
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "model-b" }] }));
	});
	const portB = await listenServer(t, targetB);

	const targetA = createHttpServer((req, res) => {
		req.resume();
		const url = req.url ?? "";
		hitsA.push({ url, headers: { ...req.headers } });
		if (url === "/redir-b" || url === "/cross/models" || url === "/cross/v1/models") {
			res.writeHead(302, { Location: `http://127.0.0.1:${portB}/models` });
			res.end();
			return;
		}
		if (url === "/same/models") {
			res.writeHead(302, { Location: "/v1/models" });
			res.end();
			return;
		}
		if (url === "/same-ant/v1/models") {
			res.writeHead(302, { Location: "/v1/ant-models" });
			res.end();
			return;
		}
		if (url === "/v1/ant-models") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "claude-proxied", display_name: "Claude Proxied" }] }));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "model-a" }] }));
	});
	const portA = await listenServer(t, targetA);

	const expectedBasic = `Basic ${Buffer.from("startup:s3cr3t!", "utf8").toString("base64")}`;
	const proxy = await startLoopbackProxy(t, { requiredAuth: expectedBasic });
	const proxyUrlStr = `http://startup:s3cr3t%21@127.0.0.1:${proxy.port}`;

	// 1. Natural startup HTTP_PROXY + port-scoped NO_PROXY=127.0.0.1:<portB> (no forceNodeHttpProxy).
	const childPortScript = `
		import assert from "node:assert/strict";
		import { proxyFetch } from ${JSON.stringify(CORE_DIST_URL)};
		import { probeRemoteModels } from ${JSON.stringify(HOST_DIST_URL)};

		const authHeaders = {
			Authorization: "Bearer api-secret",
			Cookie: "sid=cookie-secret",
			"x-api-key": "anth-secret",
			"x-goog-api-key": "gem-secret",
			"Proxy-Authorization": "Basic cm9ndWU6dG9rZW4=",
		};

		// Plain HTTP must use forward absolute-URI request (not CONNECT) and accept caller Proxy-Authorization by stripping it.
		const r1 = await proxyFetch("http://127.0.0.1:${portA}/v1/models", { headers: authHeaders });
		assert.equal(r1.status, 200);
		await r1.text();

		// Port-scoped NO_PROXY bypasses portB directly.
		const rBypass = await proxyFetch("http://127.0.0.1:${portB}/direct");
		assert.equal(rBypass.status, 200);
		await rBypass.text();

		// Cross-origin redirect from proxied portA to NO_PROXY-bypassed portB strips all credential headers.
		const rRedir = await proxyFetch("http://127.0.0.1:${portA}/redir-b", { headers: authHeaders });
		assert.equal(rRedir.status, 200);
		await rRedir.text();

		// probeRemoteModels (OpenAI + Anthropic) follows same-origin redirects via HTTP_PROXY.
		const sameOai = await probeRemoteModels({
			token: "oai-probe-tok",
			apiBase: "http://127.0.0.1:${portA}/same",
			provider: "openai-chat",
			timeoutMs: 5_000,
		});
		assert.deepEqual(sameOai.map((m) => m.slug), ["model-a"]);

		const sameAnt = await probeRemoteModels({
			token: "ant-probe-tok",
			apiBase: "http://127.0.0.1:${portA}/same-ant",
			provider: "anthropic",
			timeoutMs: 5_000,
		});
		assert.deepEqual(sameAnt.map((m) => m.slug), ["claude-proxied"]);

		// Authenticated probeRemoteModels blocks cross-origin redirect without hitting portB.
		await assert.rejects(
			() => probeRemoteModels({
				token: "must-not-leak",
				apiBase: "http://127.0.0.1:${portA}/cross",
				provider: "openai-responses",
				timeoutMs: 5_000,
			}),
			/different origin/i,
		);
		await assert.rejects(
			() => probeRemoteModels({
				token: "must-not-leak-ant",
				apiBase: "http://127.0.0.1:${portA}/cross",
				provider: "anthropic",
				timeoutMs: 5_000,
			}),
			/different origin/i,
		);

		// Unauthenticated probeRemoteModels follows cross-origin redirect and re-evaluates NO_PROXY for portB.
		const unauthCross = await probeRemoteModels({
			token: null,
			apiBase: "http://127.0.0.1:${portA}/cross",
			provider: "openai-chat",
			timeoutMs: 5_000,
		});
		assert.deepEqual(unauthCross.map((m) => m.slug), ["model-b"]);
	`;

	await execFileAsync(process.execPath, ["--input-type=module", "-e", childPortScript], {
		env: {
			PATH: process.env["PATH"] ?? "",
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			HTTP_PROXY: proxyUrlStr,
			NO_PROXY: `127.0.0.1:${portB}`,
		},
		timeout: 15_000,
	});

	assert.equal(proxy.records.every((rec) => rec.kind === "http"), true, "plain HTTP must use forward proxy, never CONNECT");
	assert.equal(proxy.records.every((rec) => rec.headers["proxy-authorization"] === expectedBasic), true);
	assert.equal(proxy.records.some((rec) => rec.url.includes(`:${portB}`)), false, "port-scoped NO_PROXY target must never hit proxy");
	assert.equal(hitsA.every((hit) => hit.headers["proxy-authorization"] === undefined), true);

	// Target B saw exactly 3 direct requests: /direct, /models (from /redir-b), /models (from unauthCross); 0 from blocked auth probes.
	assert.equal(hitsB.length, 3);
	const redirHit = hitsB[1]!;
	for (const hdr of ["authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key"]) {
		assert.equal(redirHit.headers[hdr], undefined, `cross-origin redirect leaked ${hdr}`);
	}

	// 2. Natural startup CIDR NO_PROXY=127.0.0.0/8 bypasses loopback cleanly without proxy hits.
	const beforeCidrProxyCount = proxy.records.length;
	const cidrScript = `
		import assert from "node:assert/strict";
		import { proxyFetch } from ${JSON.stringify(CORE_DIST_URL)};
		const r = await proxyFetch("http://127.0.0.1:${portA}/cidr-check");
		assert.equal(r.status, 200);
		await r.text();
	`;
	await execFileAsync(process.execPath, ["--input-type=module", "-e", cidrScript], {
		env: {
			PATH: process.env["PATH"] ?? "",
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			HTTP_PROXY: proxyUrlStr,
			NO_PROXY: "127.0.0.0/8",
		},
		timeout: 15_000,
	});
	assert.equal(proxy.records.length, beforeCidrProxyCount, "CIDR NO_PROXY must bypass proxy at natural startup");

	// 3. Natural startup proxied -> proxied cross-origin redirect strips x-api-key and x-goog-api-key too.
	hitsB.length = 0;
	const proxiedRedirScript = `
		import assert from "node:assert/strict";
		import { proxyFetch } from ${JSON.stringify(CORE_DIST_URL)};
		const r = await proxyFetch("http://127.0.0.1:${portA}/redir-b", {
			headers: {
				Authorization: "Bearer tok",
				Cookie: "sid=1",
				"x-api-key": "anth-key",
				"x-goog-api-key": "gem-key",
			},
		});
		assert.equal(r.status, 200);
		await r.text();
	`;
	await execFileAsync(process.execPath, ["--input-type=module", "-e", proxiedRedirScript], {
		env: {
			PATH: process.env["PATH"] ?? "",
			FREEHANDTS_NO_SYSTEM_PROXY: "1",
			HTTP_PROXY: proxyUrlStr,
		},
		timeout: 15_000,
	});
	assert.equal(hitsB.length, 1);
	for (const hdr of ["authorization", "cookie", "proxy-authorization", "x-api-key", "x-goog-api-key"]) {
		assert.equal(hitsB[0]!.headers[hdr], undefined, `proxied cross-origin redirect leaked ${hdr}`);
	}
});
