export const WEB_WINDOW_ID_STORAGE_KEY = "freehand_web_window_id";
export const WEB_WINDOW_HISTORY_STATE_KEY = "freehandWebWindowId";
export const WEB_WINDOW_NAME_PREFIX = "freehand_win:";
export const WEB_WINDOW_LOCK_PREFIX = "freehand_web_window:";
export const WEB_WINDOW_CHANNEL_NAME = "freehand_web_window_claim";
export const WEB_WINDOW_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

const DEFAULT_LOCK_TIMEOUT_MS = 50;
const DEFAULT_LOCK_RETRY_MS = 5;
const DEFAULT_BROADCAST_PROBE_MS = 120;

export interface LockManagerLike {
	request<T>(
		name: string,
		options: { readonly mode?: "exclusive" | "shared"; readonly ifAvailable?: boolean; readonly signal?: AbortSignal },
		callback: (lock: unknown) => Promise<T> | T,
	): Promise<T>;
}

export interface BroadcastChannelLike {
	onmessage: ((event: { readonly data: unknown }) => void) | null;
	postMessage(message: unknown): void;
	close(): void;
}

export interface WebWindowIdEnv {
	readonly href: string;
	readonly replaceUrl: (cleanUrl: string) => void;
	readonly readStorage: (key: string) => string | null;
	readonly writeStorage: (key: string, value: string) => void;
	readonly getWindowName: () => string;
	readonly setWindowName: (value: string) => void;
	readonly readHistoryWindowId?: () => string | null;
	readonly writeHistoryWindowId?: (value: string) => void;
	readonly generateId: () => string;
	readonly generateNonce?: () => string;
	readonly locks?: LockManagerLike | null;
	readonly createChannel?: (name: string) => BroadcastChannelLike | null;
	readonly lockTimeoutMs?: number;
	readonly broadcastProbeMs?: number;
}

export interface WebWindowIdClaim {
	readonly windowId: string;
	readonly release: () => void;
	readonly reacquire: () => Promise<void>;
}

type ClaimMessage =
	| { readonly type: "probe"; readonly windowId: string; readonly nonce: string }
	| { readonly type: "held"; readonly windowId: string; readonly nonce: string };

type LockResult =
	| { readonly status: "acquired"; readonly release: () => void }
	| { readonly status: "busy" }
	| { readonly status: "unsupported" };

function parseClaimMessage(raw: unknown): ClaimMessage | null {
	if (!raw || typeof raw !== "object") return null;
	const record = raw as Record<string, unknown>;
	const type = record["type"];
	const windowId = record["windowId"];
	const nonce = record["nonce"];
	if ((type !== "probe" && type !== "held") || typeof windowId !== "string" || typeof nonce !== "string") {
		return null;
	}
	return { type, windowId, nonce };
}

function monotonicNow(): number {
	return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function defaultGenerateId(): string {
	return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
		? `web_${crypto.randomUUID().replace(/-/g, "")}`
		: `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

function stripLegacyWindowFlag(href: string, replaceUrl: (cleanUrl: string) => void): void {
	try {
		const url = new URL(href);
		if (!url.searchParams.has("newWindow")) return;
		url.searchParams.delete("newWindow");
		const search = url.searchParams.toString();
		replaceUrl(`${url.pathname}${search ? `?${search}` : ""}${url.hash}`);
	} catch {}
}

function tryAcquireLock(locks: LockManagerLike, windowId: string): Promise<LockResult> {
	return new Promise((resolve) => {
		let settled = false;
		let pending: Promise<void>;
		try {
			pending = locks.request(
				`${WEB_WINDOW_LOCK_PREFIX}${windowId}`,
				{ mode: "exclusive", ifAvailable: true },
				(lock) => {
					if (!lock) {
						if (!settled) {
							settled = true;
							resolve({ status: "busy" });
						}
						return;
					}
					return new Promise<void>((release) => {
						if (!settled) {
							settled = true;
							resolve({ status: "acquired", release });
						} else {
							release();
						}
					});
				},
			);
		} catch {
			if (!settled) {
				settled = true;
				resolve({ status: "unsupported" });
			}
			return;
		}
		pending.then(
			() => {
				if (!settled) {
					settled = true;
					resolve({ status: "unsupported" });
				}
			},
			() => {
				if (!settled) {
					settled = true;
					resolve({ status: "unsupported" });
				}
			},
		);
	});
}

function openChannel(env: WebWindowIdEnv): BroadcastChannelLike | null {
	if (!env.createChannel) return null;
	try {
		return env.createChannel(WEB_WINDOW_CHANNEL_NAME);
	} catch {
		return null;
	}
}

export async function claimWebWindowId(env: WebWindowIdEnv): Promise<WebWindowIdClaim> {
	stripLegacyWindowFlag(env.href, env.replaceUrl);
	const lockTimeoutMs = env.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const broadcastProbeMs = env.broadcastProbeMs ?? DEFAULT_BROADCAST_PROBE_MS;
	const nonceFactory = env.generateNonce ?? env.generateId;

	let candidate: string | null = null;
	try {
		const stored = env.readStorage(WEB_WINDOW_ID_STORAGE_KEY);
		if (
			stored &&
			WEB_WINDOW_ID_RE.test(stored) &&
			(env.getWindowName() === `${WEB_WINDOW_NAME_PREFIX}${stored}` || env.readHistoryWindowId?.() === stored)
		) {
			candidate = stored;
		}
	} catch {
		candidate = null;
	}

	let channel = openChannel(env);
	let ownedId: string | null = null;
	let releaseLock: (() => void) | null = null;
	let activeProbe: {
		readonly windowId: string;
		readonly nonce: string;
		readonly onConflict: () => void;
	} | null = null;

	const attachChannelHandler = (ch: BroadcastChannelLike | null): void => {
		if (!ch) return;
		ch.onmessage = (event) => {
			const msg = parseClaimMessage(event.data);
			if (!msg) return;
			if (msg.type === "probe") {
				if (ownedId !== null && msg.windowId === ownedId) {
					try {
						ch.postMessage({ type: "held", windowId: ownedId, nonce: msg.nonce } satisfies ClaimMessage);
					} catch {
						/* channel closed */
					}
					return;
				}
				if (activeProbe && msg.windowId === activeProbe.windowId && msg.nonce !== activeProbe.nonce) {
					if (activeProbe.nonce < msg.nonce) {
						try {
							ch.postMessage({ type: "held", windowId: activeProbe.windowId, nonce: msg.nonce } satisfies ClaimMessage);
						} catch {
							/* channel closed */
						}
					} else {
						activeProbe.onConflict();
					}
				}
				return;
			}
			if (activeProbe && msg.windowId === activeProbe.windowId && msg.nonce === activeProbe.nonce) {
				activeProbe.onConflict();
			}
		};
	};
	attachChannelHandler(channel);

	const probeViaBroadcast = (id: string): Promise<boolean> => {
		const ch = channel;
		if (!ch) return Promise.resolve(true);
		const nonce = nonceFactory();
		return new Promise((resolve) => {
			let done = false;
			const finish = (available: boolean) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				if (activeProbe?.nonce === nonce) activeProbe = null;
				resolve(available);
			};
			activeProbe = { windowId: id, nonce, onConflict: () => finish(false) };
			const timer = setTimeout(() => finish(true), broadcastProbeMs);
			try {
				ch.postMessage({ type: "probe", windowId: id, nonce } satisfies ClaimMessage);
			} catch {
				finish(true);
			}
		});
	};

	const tryClaimCandidate = async (id: string): Promise<boolean> => {
		const locks = env.locks ?? null;
		if (locks) {
			// Use non-blocking `ifAvailable: true` lock attempts instead of passing an
			// `AbortSignal` to `navigator.locks.request`: Chromium can drop an abort that
			// fires right after `locks.request()`, leaving the promise hung indefinitely
			// and an orphaned pending lock queued in the browser process.
			let peerConflict = false;
			const sleepState: { wake: (() => void) | null } = { wake: null };
			const wakePendingSleep = (): void => {
				const wake = sleepState.wake;
				sleepState.wake = null;
				wake?.();
			};
			const nonce = nonceFactory();
			if (channel) {
				activeProbe = {
					windowId: id,
					nonce,
					onConflict: () => {
						peerConflict = true;
						wakePendingSleep();
					},
				};
				try {
					channel.postMessage({ type: "probe", windowId: id, nonce } satisfies ClaimMessage);
				} catch {
					/* ignore */
				}
			}
			const sleepOrConflict = (ms: number): Promise<void> => {
				if (peerConflict || ms <= 0) return Promise.resolve();
				return new Promise((resolve) => {
					const finish = () => {
						clearTimeout(timer);
						if (sleepState.wake === finish) sleepState.wake = null;
						resolve();
					};
					const timer = setTimeout(finish, ms);
					sleepState.wake = finish;
				});
			};
			let fallbackToBroadcast = false;
			try {
				const deadline = monotonicNow() + Math.max(0, lockTimeoutMs);
				for (;;) {
					if (peerConflict) return false;
					const result = await tryAcquireLock(locks, id);
					if (result.status === "acquired") {
						if (peerConflict) {
							result.release();
							return false;
						}
						releaseLock = result.release;
						return true;
					}
					if (result.status === "unsupported") {
						fallbackToBroadcast = true;
						break;
					}
					if (peerConflict) return false;
					const remaining = deadline - monotonicNow();
					if (remaining <= 0) return false;
					await sleepOrConflict(Math.min(DEFAULT_LOCK_RETRY_MS, remaining));
				}
			} finally {
				wakePendingSleep();
				if (activeProbe?.nonce === nonce) activeProbe = null;
			}
			if (!fallbackToBroadcast || peerConflict) return false;
		}
		return await probeViaBroadcast(id);
	};

	let claimed: string | null = null;
	if (candidate && (await tryClaimCandidate(candidate))) {
		claimed = candidate;
	}

	if (!claimed) {
		// Acquire the exclusive lock before writing sessionStorage/window.name so a
		// concurrent duplicate tab can never observe the new ID before we own it.
		for (let attempt = 0; attempt < 4; attempt++) {
			const fresh = env.generateId();
			if (env.locks) {
				const acquired = await tryAcquireLock(env.locks, fresh);
				if (acquired.status === "busy") continue;
				if (acquired.status === "acquired") releaseLock = acquired.release;
			}
			claimed = fresh;
			break;
		}
		if (!claimed) claimed = env.generateId();
	}

	ownedId = claimed;
	try {
		env.writeStorage(WEB_WINDOW_ID_STORAGE_KEY, claimed);
	} catch {
		/* storage unavailable */
	}
	try {
		env.setWindowName(`${WEB_WINDOW_NAME_PREFIX}${claimed}`);
	} catch {
		/* ignore */
	}
	try {
		env.writeHistoryWindowId?.(claimed);
	} catch {
		/* ignore */
	}

	const release = (): void => {
		ownedId = null;
		const rel = releaseLock;
		releaseLock = null;
		rel?.();
		const ch = channel;
		channel = null;
		if (ch) {
			ch.onmessage = null;
			try {
				ch.close();
			} catch {
				/* ignore */
			}
		}
	};

	const reacquire = async (): Promise<void> => {
		if (!channel) {
			channel = openChannel(env);
			attachChannelHandler(channel);
		}
		if (!releaseLock && env.locks) {
			const res = await tryAcquireLock(env.locks, claimed);
			if (res.status === "acquired") releaseLock = res.release;
		}
		ownedId = claimed;
	};

	return { windowId: claimed, release, reacquire };
}

function readBrowserHistoryWindowId(): string | null {
	const state: unknown = window.history.state;
	if (!state || typeof state !== "object" || !(WEB_WINDOW_HISTORY_STATE_KEY in state)) return null;
	const value: unknown = (state as Record<string, unknown>)[WEB_WINDOW_HISTORY_STATE_KEY];
	return typeof value === "string" ? value : null;
}

function writeBrowserHistoryWindowId(windowId: string): void {
	const state: unknown = window.history.state;
	const nextState =
		state && typeof state === "object" && !Array.isArray(state)
			? { ...(state as Record<string, unknown>), [WEB_WINDOW_HISTORY_STATE_KEY]: windowId }
			: { [WEB_WINDOW_HISTORY_STATE_KEY]: windowId };
	window.history.replaceState(nextState, "");
}

export function claimBrowserWebWindowId(): Promise<WebWindowIdClaim> {
	const locks =
		typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function"
			? (navigator.locks as unknown as LockManagerLike)
			: null;
	return claimWebWindowId({
		href: window.location.href,
		replaceUrl: (cleanUrl) => window.history.replaceState(window.history.state, "", cleanUrl),
		readStorage: (key) => window.sessionStorage.getItem(key),
		writeStorage: (key, value) => window.sessionStorage.setItem(key, value),
		getWindowName: () => window.name,
		setWindowName: (value) => {
			window.name = value;
		},
		readHistoryWindowId: readBrowserHistoryWindowId,
		writeHistoryWindowId: writeBrowserHistoryWindowId,
		generateId: defaultGenerateId,
		locks,
		createChannel: (name) =>
			typeof BroadcastChannel === "function" ? (new BroadcastChannel(name) as unknown as BroadcastChannelLike) : null,
	});
}
