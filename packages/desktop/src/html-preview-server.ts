import { randomBytes } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";

export const HTML_PREVIEW_EXTENSIONS = new Set([".html", ".htm"]);

const ASSET_MIME_TYPES: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".avif": "image/avif",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
};

const MAX_ASSET_BYTES = 30_000_000;
const MAX_GRANTS = 128;

function isPathInsideRoot(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && !rel.includes("\0");
}

export class HtmlPreviewServer {
	private server: Server | null = null;
	private port = 0;
	private starting: Promise<number> | null = null;
	private readonly grants = new Map<string, string>();
	private readonly rootToGrant = new Map<string, string>();

	public async mintUrl(filePath: string): Promise<string> {
		const port = await this.ensureStarted();
		const canonicalFile = await realpath(filePath);
		const root = dirname(canonicalFile);
		let grant = this.rootToGrant.get(root);
		if (!grant) {
			grant = randomBytes(24).toString("base64url");
			if (this.grants.size >= MAX_GRANTS) {
				const oldestGrant = this.grants.keys().next().value;
				if (oldestGrant !== undefined) {
					const oldestRoot = this.grants.get(oldestGrant);
					this.grants.delete(oldestGrant);
					if (oldestRoot) this.rootToGrant.delete(oldestRoot);
				}
			}
			this.grants.set(grant, root);
			this.rootToGrant.set(root, grant);
		}
		return `http://127.0.0.1:${port}/${grant}/${encodeURIComponent(basename(canonicalFile))}`;
	}

	public close(): void {
		const srv = this.server;
		this.server = null;
		this.port = 0;
		this.starting = null;
		this.grants.clear();
		this.rootToGrant.clear();
		if (srv) {
			srv.closeAllConnections?.();
			srv.close();
		}
	}

	private async ensureStarted(): Promise<number> {
		if (this.server && this.port > 0) return this.port;
		if (!this.starting) {
			this.starting = new Promise<number>((resolvePort, reject) => {
				const srv = createServer((req, res) => {
					void this.handleRequest(req, res);
				});
				srv.once("error", (err) => {
					this.starting = null;
					reject(err);
				});
				srv.listen(0, "127.0.0.1", () => {
					const addr = srv.address();
					if (!addr || typeof addr === "string") {
						srv.close();
						this.starting = null;
						reject(new Error("Could not bind HTML preview server."));
						return;
					}
					this.server = srv;
					this.port = addr.port;
					resolvePort(addr.port);
				});
			});
		}
		return await this.starting;
	}

	private respond(res: ServerResponse, status: number, body: Buffer | string, contentType = "text/plain; charset=utf-8", grant = ""): void {
		const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
		const source = grant ? `http://127.0.0.1:${this.port}/${grant}/` : "'none'";
		res.writeHead(status, {
			"Content-Type": contentType,
			"Content-Length": String(buf.byteLength),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"Access-Control-Allow-Origin": "*",
			"Content-Security-Policy":
				`sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' ${source}; style-src 'unsafe-inline' ${source}; ` +
				`img-src data: blob: ${source}; font-src data: ${source}; media-src ${source}; ` +
				`connect-src ${source}; base-uri 'none'; form-action 'none'; object-src 'none'`,
		});
		res.end(buf);
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			this.respond(res, 405, "Method not allowed.");
			return;
		}
		if (req.headers.host !== `127.0.0.1:${this.port}`) {
			this.respond(res, 403, "Not a local preview address.");
			return;
		}
		try {
			const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
			const rawParts = parsedUrl.pathname.split("/").slice(1);
			if (rawParts.length < 2) {
				this.respond(res, 404, "Preview file not found.");
				return;
			}
			const grant = rawParts[0] ?? "";
			const root = this.grants.get(grant);
			if (!root) {
				this.respond(res, 404, "Preview file not found.");
				return;
			}
			const relativeParts = rawParts.slice(1).map((segment) => decodeURIComponent(segment));
			if (
				relativeParts.length === 0 ||
				relativeParts.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith(".") || seg.includes("/") || seg.includes("\\") || /[\x00-\x1f]/.test(seg))
			) {
				this.respond(res, 404, "Preview file not found.");
				return;
			}
			const target = join(root, ...relativeParts);
			const canonical = await realpath(target);
			if (!isPathInsideRoot(canonical, root)) {
				this.respond(res, 404, "Preview file not found.");
				return;
			}
			const mime = ASSET_MIME_TYPES[extname(canonical).toLowerCase()];
			if (!mime) {
				this.respond(res, 404, "Preview file not found.");
				return;
			}
			const handle = await open(canonical, "r");
			try {
				const st = await handle.stat();
				if (!st.isFile()) {
					this.respond(res, 404, "Preview file not found.");
					return;
				}
				if (st.size > MAX_ASSET_BYTES) {
					this.respond(res, 413, "This preview asset is too large.");
					return;
				}
				const buf = Buffer.allocUnsafe(st.size);
				const read = st.size > 0 ? await handle.read(buf, 0, st.size, 0) : { bytesRead: 0 };
				const body = read.bytesRead === buf.byteLength ? buf : buf.subarray(0, read.bytesRead);
				if (req.method === "HEAD") {
					this.respond(res, 200, Buffer.alloc(0), mime, grant);
					return;
				}
				this.respond(res, 200, body, mime, grant);
			} finally {
				await handle.close();
			}
		} catch {
			this.respond(res, 404, "Preview file not found.");
		}
	}
}
