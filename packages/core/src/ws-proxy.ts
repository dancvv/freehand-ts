// Minimal zero-dependency RFC 6455 WebSocket client over an HTTP(S) CONNECT proxy tunnel.
// Keeps OpenAI Responses live `response.steer` active when a system or HTTP(S) proxy is configured.

import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { openProxyTunnelSocket } from "./proxy.js";
import { HTTPStatusError, parseRetryAfter } from "./providers/base.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HANDSHAKE_BYTES = 65_536;

export interface WebSocketLike {
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
	addEventListener(type: "error", listener: (ev: { readonly error?: unknown; readonly message?: string }) => void): void;
	addEventListener(type: "close", listener: (ev: { readonly code: number; readonly reason: string }) => void): void;
	send(data: string): void;
	close(code?: number): void;
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
	const len = payload.length;
	let headerLen = 2 + 4;
	if (len >= 126 && len < 65_536) headerLen += 2;
	else if (len >= 65_536) headerLen += 8;
	const frame = Buffer.allocUnsafe(headerLen + len);
	frame[0] = 0x80 | (opcode & 0x0f);
	let offset = 2;
	if (len < 126) {
		frame[1] = 0x80 | len;
	} else if (len < 65_536) {
		frame[1] = 0x80 | 126;
		frame.writeUInt16BE(len, offset);
		offset += 2;
	} else {
		frame[1] = 0x80 | 127;
		frame.writeBigUInt64BE(BigInt(len), offset);
		offset += 8;
	}
	const mask = randomBytes(4);
	mask.copy(frame, offset);
	offset += 4;
	for (let i = 0; i < len; i += 1) {
		frame[offset + i] = payload[i]! ^ mask[i & 3]!;
	}
	return frame;
}

export class ProxiedWebSocket implements WebSocketLike {
	private readonly listeners = new Map<string, Array<(ev: never) => void>>();
	private socket: Duplex | null = null;
	private closed = false;
	private handshakeDone = false;
	private buf: Buffer = Buffer.alloc(0);
	private fragOpcode: number | null = null;
	private fragChunks: Buffer[] = [];
	private pendingHttpError: {
		readonly status: number;
		readonly retryAfter: number | null;
		readonly targetBytes: number | null;
		body: Buffer;
		timer: ReturnType<typeof setTimeout> | null;
	} | null = null;

	public constructor(
		wsUrl: string,
		headers: Readonly<Record<string, string>>,
		proxyUrl: URL,
		signal?: AbortSignal,
	) {
		void this.connect(wsUrl, headers, proxyUrl, signal);
	}

	public addEventListener(type: "open", listener: () => void): void;
	public addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
	public addEventListener(type: "error", listener: (ev: { readonly error?: unknown; readonly message?: string }) => void): void;
	public addEventListener(type: "close", listener: (ev: { readonly code: number; readonly reason: string }) => void): void;
	public addEventListener(type: string, listener: (ev: never) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	private emit(type: string, ev: unknown): void {
		const list = this.listeners.get(type);
		if (!list) return;
		for (const fn of [...list]) {
			fn(ev as never);
		}
	}

	public send(data: string): void {
		if (this.closed || !this.socket || !this.handshakeDone) {
			throw new Error("WebSocket is not open");
		}
		this.socket.write(encodeClientFrame(0x1, Buffer.from(data, "utf8")));
	}

	public close(code: number = 1000): void {
		if (this.closed) return;
		this.closed = true;
		if (this.pendingHttpError?.timer) {
			clearTimeout(this.pendingHttpError.timer);
		}
		this.pendingHttpError = null;
		if (this.socket && !this.socket.destroyed) {
			if (this.handshakeDone) {
				try {
					const payload = Buffer.allocUnsafe(2);
					payload.writeUInt16BE(code, 0);
					this.socket.write(encodeClientFrame(0x8, payload));
				} catch {
					// Ignore write error on close.
				}
			}
			this.socket.destroy();
		}
	}

	private async connect(
		wsUrl: string,
		headers: Readonly<Record<string, string>>,
		proxyUrl: URL,
		signal?: AbortSignal,
	): Promise<void> {
		let parsed: URL;
		try {
			parsed = new URL(wsUrl);
		} catch (err) {
			this.emit("error", { error: err, message: err instanceof Error ? err.message : String(err) });
			this.emit("close", { code: 1006, reason: "invalid websocket url" });
			return;
		}
		const useTls = parsed.protocol === "wss:";
		const targetHttpUrl = new URL(
			`${useTls ? "https:" : "http:"}//${parsed.host}${parsed.pathname}${parsed.search}`,
		);
		let tunnel: Awaited<ReturnType<typeof openProxyTunnelSocket>>;
		try {
			tunnel = await openProxyTunnelSocket(targetHttpUrl, proxyUrl, useTls, signal);
		} catch (err) {
			if (!this.closed) {
				this.closed = true;
				this.emit("error", { error: err, message: err instanceof Error ? err.message : String(err) });
				this.emit("close", { code: 1006, reason: err instanceof Error ? err.message : String(err) });
			}
			return;
		}
		if (this.closed) {
			tunnel.socket.destroy();
			return;
		}
		const sock = tunnel.socket;
		this.socket = sock;
		const earlyErr = tunnel.takeEarlyError();
		if (earlyErr) {
			this.closed = true;
			sock.destroy();
			this.emit("error", { error: earlyErr, message: earlyErr.message });
			this.emit("close", { code: 1006, reason: earlyErr.message });
			return;
		}

		const wsKey = randomBytes(16).toString("base64");
		const expectedAccept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
		const pathWithQuery = `${parsed.pathname || "/"}${parsed.search}`;
		const lines = [
			`GET ${pathWithQuery} HTTP/1.1`,
			`Host: ${parsed.host}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			`Sec-WebSocket-Key: ${wsKey}`,
			"Sec-WebSocket-Version: 13",
		];
		for (const [k, v] of Object.entries(headers)) {
			const lower = k.toLowerCase();
			if (
				lower === "host" ||
				lower === "upgrade" ||
				lower === "connection" ||
				lower === "sec-websocket-key" ||
				lower === "sec-websocket-version" ||
				lower === "proxy-authorization"
			) {
				continue;
			}
			if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) continue;
			lines.push(`${k}: ${v}`);
		}
		lines.push("", "");

		sock.on("data", (chunk: Buffer) => {
			if (this.closed) return;
			if (this.pendingHttpError) {
				const remaining = MAX_HANDSHAKE_BYTES - this.pendingHttpError.body.length;
				if (remaining > 0) {
					this.pendingHttpError.body = Buffer.concat([
						this.pendingHttpError.body,
						chunk.subarray(0, remaining),
					]);
				}
				const target = this.pendingHttpError.targetBytes;
				if (
					(target !== null && this.pendingHttpError.body.length >= target) ||
					this.pendingHttpError.body.length >= MAX_HANDSHAKE_BYTES
				) {
					this.finalizePendingHttpError();
				}
				return;
			}
			this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
			if (!this.handshakeDone) {
				this.processHandshake(expectedAccept);
			}
			if (this.handshakeDone) {
				this.processFrames();
			}
		});
		sock.on("end", () => {
			if (this.pendingHttpError) {
				this.finalizePendingHttpError();
			}
		});
		sock.on("error", (err) => {
			if (this.pendingHttpError) {
				this.finalizePendingHttpError();
				return;
			}
			if (this.closed) return;
			this.closed = true;
			this.emit("error", { error: err, message: err.message });
			this.emit("close", { code: 1006, reason: err.message });
		});
		sock.on("close", () => {
			if (this.pendingHttpError) {
				this.finalizePendingHttpError();
				return;
			}
			if (this.closed) return;
			this.closed = true;
			this.emit("close", { code: 1006, reason: "" });
		});
		sock.write(lines.join("\r\n"), "utf8");
	}

	private finalizePendingHttpError(): void {
		const pending = this.pendingHttpError;
		if (!pending || this.closed) return;
		this.pendingHttpError = null;
		if (pending.timer) clearTimeout(pending.timer);
		const bodyText =
			pending.body.toString("utf8").slice(0, 2000).trim() ||
			`WebSocket upgrade failed (HTTP ${pending.status})`;
		const err = new HTTPStatusError(pending.status || 502, bodyText, pending.retryAfter);
		this.closed = true;
		this.socket?.destroy();
		this.emit("error", { error: err, message: err.message });
		this.emit("close", { code: 1006, reason: err.message });
	}

	private processHandshake(expectedAccept: string): void {
		const sep = this.buf.indexOf("\r\n\r\n");
		if (sep < 0) {
			if (this.buf.length > MAX_HANDSHAKE_BYTES) {
				const err = new Error("WebSocket handshake response headers exceeded 64 KiB.");
				this.closed = true;
				this.socket?.destroy();
				this.emit("error", { error: err, message: err.message });
				this.emit("close", { code: 1006, reason: err.message });
			}
			return;
		}
		const headStr = this.buf.subarray(0, sep).toString("latin1");
		const rest = this.buf.subarray(sep + 4);
		const headerLines = headStr.split("\r\n");
		const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(headerLines[0] ?? "");
		const status = statusMatch ? Number(statusMatch[1]) : 0;
		const respHeaders = new Map<string, string>();
		const webHeaders = new Headers();
		for (const line of headerLines.slice(1)) {
			const idx = line.indexOf(":");
			if (idx > 0) {
				const k = line.slice(0, idx).trim().toLowerCase();
				const v = line.slice(idx + 1).trim();
				respHeaders.set(k, v);
				try {
					webHeaders.append(k, v);
				} catch {
					// Ignore malformed header values.
				}
			}
		}
		if (status !== 101) {
			const rawCl = respHeaders.get("content-length")?.trim() ?? "";
			const contentLength = /^\d+$/.test(rawCl) ? Number(rawCl) : null;
			const targetBytes = contentLength !== null ? Math.min(contentLength, MAX_HANDSHAKE_BYTES) : null;
			const retryAfter = parseRetryAfter(webHeaders);
			this.buf = Buffer.alloc(0);
			this.pendingHttpError = {
				status,
				retryAfter,
				targetBytes,
				body: rest.subarray(0, MAX_HANDSHAKE_BYTES),
				timer: null,
			};
			if (
				targetBytes === 0 ||
				(targetBytes !== null && this.pendingHttpError.body.length >= targetBytes) ||
				this.pendingHttpError.body.length >= MAX_HANDSHAKE_BYTES
			) {
				this.finalizePendingHttpError();
			} else {
				const timer = setTimeout(() => this.finalizePendingHttpError(), 2_000);
				timer.unref();
				this.pendingHttpError.timer = timer;
			}
			return;
		}
		const accept = respHeaders.get("sec-websocket-accept");
		if (accept !== expectedAccept) {
			const err = new Error("WebSocket handshake rejected: invalid Sec-WebSocket-Accept header.");
			this.closed = true;
			this.socket?.destroy();
			this.emit("error", { error: err, message: err.message });
			this.emit("close", { code: 1006, reason: err.message });
			return;
		}
		this.handshakeDone = true;
		this.buf = rest;
		this.emit("open", undefined);
	}

	private processFrames(): void {
		while (!this.closed && this.buf.length >= 2) {
			const b0 = this.buf[0]!;
			const b1 = this.buf[1]!;
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;
			if (payloadLen === 126) {
				if (this.buf.length < offset + 2) return;
				payloadLen = this.buf.readUInt16BE(offset);
				offset += 2;
			} else if (payloadLen === 127) {
				if (this.buf.length < offset + 8) return;
				const big = this.buf.readBigUInt64BE(offset);
				if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
					this.close(1009);
					return;
				}
				payloadLen = Number(big);
				offset += 8;
			}
			const maskLen = masked ? 4 : 0;
			if (this.buf.length < offset + maskLen + payloadLen) return;
			const maskKey = masked ? this.buf.subarray(offset, offset + 4) : null;
			offset += maskLen;
			let payload = this.buf.subarray(offset, offset + payloadLen);
			this.buf = this.buf.subarray(offset + payloadLen);
			if (maskKey) {
				const unmasked = Buffer.allocUnsafe(payload.length);
				for (let i = 0; i < payload.length; i += 1) {
					unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
				}
				payload = unmasked;
			}

			if (opcode === 0x8) {
				// Close frame
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
				const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
				if (!this.closed) {
					this.closed = true;
					try {
						this.socket?.write(encodeClientFrame(0x8, payload.subarray(0, 2)));
					} catch {
						// Ignore write errors.
					}
					this.socket?.destroy();
					this.emit("close", { code, reason });
				}
				return;
			}
			if (opcode === 0x9) {
				// Ping -> reply with Pong
				try {
					this.socket?.write(encodeClientFrame(0xa, payload));
				} catch {
					// Ignore write errors.
				}
				continue;
			}
			if (opcode === 0xa) {
				// Pong -> ignore
				continue;
			}
			if (opcode === 0x1 || opcode === 0x2) {
				if (fin) {
					this.emit("message", { data: opcode === 0x1 ? payload.toString("utf8") : payload });
				} else {
					this.fragOpcode = opcode;
					this.fragChunks = [Buffer.from(payload)];
				}
			} else if (opcode === 0x0 && this.fragOpcode !== null) {
				this.fragChunks.push(Buffer.from(payload));
				if (fin) {
					const full = Buffer.concat(this.fragChunks);
					const origOp = this.fragOpcode;
					this.fragOpcode = null;
					this.fragChunks = [];
					this.emit("message", { data: origOp === 0x1 ? full.toString("utf8") : full });
				}
			}
		}
	}
}
