import { randomBytes } from "node:crypto";

export const DEFAULT_SSE_TICKET_TTL_MS = 60_000;
export const DEFAULT_DOWNLOAD_TICKET_TTL_MS = 60_000;
export const DEFAULT_MEDIA_TICKET_TTL_MS = 300_000;
const MAX_ACTIVE_TICKETS = 512;

export type WebTicketScope =
	| {
			readonly kind: "events";
			readonly windowId: string;
	  }
	| {
			readonly kind: "artifact-download";
			readonly sessionId: string;
			readonly path: string;
			readonly windowId: string;
	  }
	| {
			readonly kind: "artifact-image";
			readonly sessionId: string;
			readonly path: string;
			readonly windowId: string;
	  }
	| {
			readonly kind: "artifact-pdf";
			readonly sessionId: string;
			readonly path: string;
			readonly windowId: string;
	  };

interface TicketEntry {
	readonly scope: WebTicketScope;
	readonly singleUse: boolean;
	expiresAt: number;
}

export interface IssuedWebTicket {
	readonly ticket: string;
	readonly expiresInMs: number;
}

export interface WebTicketStoreOptions {
	readonly now?: () => number;
	readonly sseTtlMs?: number;
	readonly downloadTtlMs?: number;
	readonly mediaTtlMs?: number;
	readonly maxTickets?: number;
}

function sameScope(a: WebTicketScope, b: WebTicketScope): boolean {
	if (a.kind !== b.kind || a.windowId !== b.windowId) return false;
	if (a.kind === "events" && b.kind === "events") return true;
	if (a.kind !== "events" && b.kind !== "events") {
		return a.sessionId === b.sessionId && a.path === b.path;
	}
	return false;
}

export class WebTicketStore {
	private readonly tickets = new Map<string, TicketEntry>();
	private readonly now: () => number;
	private readonly sseTtlMs: number;
	private readonly downloadTtlMs: number;
	private readonly mediaTtlMs: number;
	private readonly maxTickets: number;

	public constructor(options: WebTicketStoreOptions = {}) {
		this.now = options.now ?? (() => Date.now());
		this.sseTtlMs = Math.max(1_000, options.sseTtlMs ?? DEFAULT_SSE_TICKET_TTL_MS);
		this.downloadTtlMs = Math.max(1_000, options.downloadTtlMs ?? DEFAULT_DOWNLOAD_TICKET_TTL_MS);
		this.mediaTtlMs = Math.max(1_000, options.mediaTtlMs ?? DEFAULT_MEDIA_TICKET_TTL_MS);
		this.maxTickets = Math.max(16, options.maxTickets ?? MAX_ACTIVE_TICKETS);
	}

	private ttlFor(scope: WebTicketScope): number {
		switch (scope.kind) {
			case "events":
				return this.sseTtlMs;
			case "artifact-download":
				return this.downloadTtlMs;
			case "artifact-image":
			case "artifact-pdf":
				return this.mediaTtlMs;
		}
	}

	private isSingleUse(scope: WebTicketScope): boolean {
		return scope.kind === "events" || scope.kind === "artifact-download";
	}

	private prune(currentTime: number): void {
		for (const [key, entry] of this.tickets) {
			if (entry.expiresAt <= currentTime) {
				this.tickets.delete(key);
			}
		}
		while (this.tickets.size >= this.maxTickets) {
			const oldest = this.tickets.keys().next().value;
			if (oldest === undefined) break;
			this.tickets.delete(oldest);
		}
	}

	public issue(scope: WebTicketScope, held?: string): IssuedWebTicket {
		const currentTime = this.now();
		this.prune(currentTime);
		const ttl = this.ttlFor(scope);
		const singleUse = this.isSingleUse(scope);

		// Multi-use media tickets can safely renew a still-valid held ticket for the exact same scope.
		if (!singleUse && held && held.length > 0 && held.length <= 128) {
			const existing = this.tickets.get(held);
			if (existing && !existing.singleUse && existing.expiresAt > currentTime && sameScope(existing.scope, scope)) {
				existing.expiresAt = currentTime + ttl;
				return { ticket: held, expiresInMs: ttl };
			}
		}

		const ticket = randomBytes(24).toString("base64url");
		this.tickets.set(ticket, {
			scope,
			singleUse,
			expiresAt: currentTime + ttl,
		});
		return { ticket, expiresInMs: ttl };
	}

	public verify(ticket: string | null | undefined, expectedScope: WebTicketScope): boolean {
		if (!ticket || ticket.length > 128) return false;
		const currentTime = this.now();
		const entry = this.tickets.get(ticket);
		if (!entry) return false;
		if (entry.expiresAt <= currentTime) {
			this.tickets.delete(ticket);
			return false;
		}
		if (!sameScope(entry.scope, expectedScope)) {
			return false;
		}
		if (entry.singleUse) {
			this.tickets.delete(ticket);
		}
		return true;
	}

	public clear(): void {
		this.tickets.clear();
	}
}
