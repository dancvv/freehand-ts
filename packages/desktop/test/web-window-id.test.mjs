import assert from "node:assert/strict";
import test from "node:test";
import {
	claimWebWindowId,
	WEB_WINDOW_ID_STORAGE_KEY,
	WEB_WINDOW_NAME_PREFIX,
} from "../dist/web-window-id.js";

function createFakeLockManager() {
	const held = new Map();
	const waiters = new Map();

	const grant = (name, callback, resolveReq, rejectReq) => {
		held.set(name, true);
		Promise.resolve()
			.then(() => callback({ name, mode: "exclusive" }))
			.then(
				(val) => {
					release(name);
					resolveReq(val);
				},
				(err) => {
					release(name);
					rejectReq(err);
				},
			);
	};

	const release = (name) => {
		held.delete(name);
		const queue = waiters.get(name);
		while (queue && queue.length > 0) {
			const next = queue.shift();
			if (next.canceled) continue;
			next.cleanup();
			grant(name, next.callback, next.resolve, next.reject);
			return;
		}
	};

	return {
		isHeld: (name) => held.has(name),
		request(name, options, callback) {
			const signal = options?.signal;
			if (signal?.aborted) {
				const err = new Error("Aborted");
				err.name = "AbortError";
				return Promise.reject(err);
			}
			if (!held.has(name)) {
				return new Promise((resolve, reject) => grant(name, callback, resolve, reject));
			}
			if (options?.ifAvailable) {
				return Promise.resolve().then(() => callback(null));
			}
			return new Promise((resolve, reject) => {
				const entry = {
					canceled: false,
					callback,
					resolve,
					reject,
					cleanup: () => {},
				};
				if (signal) {
					const onAbort = () => {
						entry.canceled = true;
						const err = new Error("Aborted");
						err.name = "AbortError";
						reject(err);
					};
					signal.addEventListener("abort", onAbort, { once: true });
					entry.cleanup = () => signal.removeEventListener("abort", onAbort);
				}
				const queue = waiters.get(name) ?? [];
				queue.push(entry);
				waiters.set(name, queue);
			});
		},
	};
}

function createFakeBroadcastHub({ asyncDelivery = true } = {}) {
	const channels = new Set();
	return {
		createChannel() {
			const ch = {
				onmessage: null,
				closed: false,
				postMessage(data) {
					if (ch.closed) return;
					for (const peer of [...channels]) {
						if (peer === ch || peer.closed) continue;
						const deliver = () => {
							if (!peer.closed && peer.onmessage) peer.onmessage({ data });
						};
						if (asyncDelivery) queueMicrotask(deliver);
						else deliver();
					}
				},
				close() {
					ch.closed = true;
					channels.delete(ch);
				},
			};
			channels.add(ch);
			return ch;
		},
	};
}

function makeTabEnv(overrides = {}) {
	const storage = new Map(overrides.initialStorage ?? []);
	let windowName = overrides.windowName ?? "";
	const replacedUrls = [];
	let seq = 0;
	const prefix = overrides.idPrefix ?? "web_generated_";
	return {
		storage,
		replacedUrls,
		getName: () => windowName,
		env: {
			href: overrides.href ?? "http://127.0.0.1:4173/",
			replaceUrl: (url) => replacedUrls.push(url),
			readStorage: (key) => storage.get(key) ?? null,
			writeStorage: (key, value) => storage.set(key, value),
			getWindowName: () => windowName,
			setWindowName: (value) => {
				windowName = value;
			},
			generateId: overrides.generateId ?? (() => `${prefix}${++seq}_12345678`),
			generateNonce: overrides.generateNonce,
			locks: overrides.locks === undefined ? null : overrides.locks,
			createChannel: overrides.createChannel,
			lockTimeoutMs: overrides.lockTimeoutMs ?? 40,
			broadcastProbeMs: overrides.broadcastProbeMs ?? 40,
		},
	};
}

test("fresh load mints a window ID, binds sessionStorage and window.name, and same-tab reload preserves it", async () => {
	const locks = createFakeLockManager();
	const hub = createFakeBroadcastHub();

	const first = makeTabEnv({ locks, createChannel: () => hub.createChannel(), idPrefix: "web_first_" });
	const claim1 = await claimWebWindowId(first.env);
	assert.equal(claim1.windowId, "web_first_1_12345678");
	assert.equal(first.storage.get(WEB_WINDOW_ID_STORAGE_KEY), claim1.windowId);
	assert.equal(first.getName(), `${WEB_WINDOW_NAME_PREFIX}${claim1.windowId}`);
	assert.equal(locks.isHeld(`freehand_web_window:${claim1.windowId}`), true);

	// Simulate pagehide on reload -> lock released, storage + window.name retained.
	claim1.release();
	const reloaded = makeTabEnv({
		locks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: first.getName(),
		idPrefix: "web_reload_",
	});
	const claim2 = await claimWebWindowId(reloaded.env);
	assert.equal(claim2.windowId, claim1.windowId);
	claim2.release();
});

test("reload waits briefly when previous document releases its Web Lock a few ms after script start", async () => {
	const locks = createFakeLockManager();
	const tab1 = makeTabEnv({ locks, idPrefix: "web_orig_" });
	const claim1 = await claimWebWindowId(tab1.env);

	setTimeout(() => claim1.release(), 12);
	const reloaded = makeTabEnv({
		locks,
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_fresh_",
		lockTimeoutMs: 120,
	});
	const claim2 = await claimWebWindowId(reloaded.env);
	assert.equal(claim2.windowId, claim1.windowId);
	claim2.release();
});

test("?newWindow=1 strips only newWindow param and forces a fresh ID even if storage and window.name were cloned", async () => {
	const locks = createFakeLockManager();
	const existing = "web_existing_12345678";
	const tab = makeTabEnv({
		href: "http://127.0.0.1:4173/?foo=bar&newWindow=1#section",
		locks,
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, existing]],
		windowName: `${WEB_WINDOW_NAME_PREFIX}${existing}`,
		idPrefix: "web_new_",
	});
	const claim = await claimWebWindowId(tab.env);
	assert.deepEqual(tab.replacedUrls, ["/?foo=bar#section"]);
	assert.notEqual(claim.windowId, existing);
	assert.equal(tab.storage.get(WEB_WINDOW_ID_STORAGE_KEY), claim.windowId);
	assert.equal(tab.getName(), `${WEB_WINDOW_NAME_PREFIX}${claim.windowId}`);
	claim.release();
});

test("cloned sessionStorage with cleared window.name mints a distinct ID immediately", async () => {
	const locks = createFakeLockManager();
	const existing = "web_tab1_12345678";
	const dup = makeTabEnv({
		locks,
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, existing]],
		windowName: "",
		idPrefix: "web_dup_",
	});
	const claim = await claimWebWindowId(dup.env);
	assert.notEqual(claim.windowId, existing);
	assert.equal(dup.getName(), `${WEB_WINDOW_NAME_PREFIX}${claim.windowId}`);
	claim.release();
});

test("duplicate tab with BOTH sessionStorage AND window.name cloned still gets a distinct ID via Web Lock (even without BroadcastChannel)", async () => {
	const locks = createFakeLockManager();
	const tab1 = makeTabEnv({ locks, idPrefix: "web_tab1_" });
	const claim1 = await claimWebWindowId(tab1.env);

	// No BroadcastChannel provided -> simulates frozen/throttled Tab 1 main thread.
	const dup = makeTabEnv({
		locks,
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_dup_",
		lockTimeoutMs: 25,
	});
	const claim2 = await claimWebWindowId(dup.env);
	assert.notEqual(claim2.windowId, claim1.windowId);
	assert.equal(dup.storage.get(WEB_WINDOW_ID_STORAGE_KEY), claim2.windowId);
	assert.equal(dup.getName(), `${WEB_WINDOW_NAME_PREFIX}${claim2.windowId}`);

	claim1.release();
	claim2.release();
});

test("duplicate tab with BOTH sessionStorage AND window.name cloned aborts promptly via BroadcastChannel held reply", async () => {
	const locks = createFakeLockManager();
	const hub = createFakeBroadcastHub({ asyncDelivery: false });
	const tab1 = makeTabEnv({ locks, createChannel: () => hub.createChannel(), idPrefix: "web_tab1_" });
	const claim1 = await claimWebWindowId(tab1.env);

	const start = Date.now();
	const dup = makeTabEnv({
		locks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_dup_",
		lockTimeoutMs: 2_000,
	});
	const claim2 = await claimWebWindowId(dup.env);
	const elapsed = Date.now() - start;
	assert.notEqual(claim2.windowId, claim1.windowId);
	assert.ok(elapsed < 500, `Expected BroadcastChannel held reply to abort fast, took ${elapsed}ms`);

	claim1.release();
	claim2.release();
});

test("non-secure HTTP fallback (no navigator.locks) isolates duplicate tabs via BroadcastChannel, preserves reload, and tie-breaks simultaneous probes", async () => {
	const hub = createFakeBroadcastHub();
	const tab1 = makeTabEnv({
		locks: null,
		createChannel: () => hub.createChannel(),
		idPrefix: "web_lan1_",
		broadcastProbeMs: 25,
	});
	const claim1 = await claimWebWindowId(tab1.env);

	// Duplicate tab with cloned sessionStorage AND cloned window.name.
	const dup = makeTabEnv({
		locks: null,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_lan_dup_",
		broadcastProbeMs: 25,
	});
	const claimDup = await claimWebWindowId(dup.env);
	assert.notEqual(claimDup.windowId, claim1.windowId);
	claimDup.release();

	// Reload after tab1 releases preserves windowId.
	claim1.release();
	const reload = makeTabEnv({
		locks: null,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_lan_rel_",
		broadcastProbeMs: 25,
	});
	const claimRel = await claimWebWindowId(reload.env);
	assert.equal(claimRel.windowId, claim1.windowId);
	claimRel.release();

	// Simultaneous probes for the same cloned candidate tie-break cleanly to two distinct IDs.
	const sharedId = "web_race_12345678";
	const sharedName = `${WEB_WINDOW_NAME_PREFIX}${sharedId}`;
	const raceA = makeTabEnv({
		locks: null,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, sharedId]],
		windowName: sharedName,
		generateNonce: () => "nonce_a",
		idPrefix: "web_race_a_",
		broadcastProbeMs: 30,
	});
	const raceB = makeTabEnv({
		locks: null,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, sharedId]],
		windowName: sharedName,
		generateNonce: () => "nonce_b",
		idPrefix: "web_race_b_",
		broadcastProbeMs: 30,
	});
	const [resA, resB] = await Promise.all([claimWebWindowId(raceA.env), claimWebWindowId(raceB.env)]);
	assert.notEqual(resA.windowId, resB.windowId);
	assert.equal(resA.windowId, sharedId);
	resA.release();
	resB.release();
});

test("SecurityError from navigator.locks falls back to BroadcastChannel without dropping reload identity", async () => {
	const hub = createFakeBroadcastHub();
	const throwingLocks = {
		request() {
			const err = new Error("Locks disabled");
			err.name = "SecurityError";
			return Promise.reject(err);
		},
	};
	const existing = "web_sec_12345678";
	const tab = makeTabEnv({
		locks: throwingLocks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, existing]],
		windowName: `${WEB_WINDOW_NAME_PREFIX}${existing}`,
		idPrefix: "web_sec_new_",
		broadcastProbeMs: 20,
	});
	const claim = await claimWebWindowId(tab.env);
	assert.equal(claim.windowId, existing);
	claim.release();
});

test("duplicate tab with async BroadcastChannel held reply never passes AbortSignal or queues pending Web Locks", async () => {
	const baseLocks = createFakeLockManager();
	let usedSignal = false;
	let queuedWithoutIfAvailable = 0;
	const strictLocks = {
		isHeld: (name) => baseLocks.isHeld(name),
		request(name, options, callback) {
			if (options?.signal) usedSignal = true;
			if (!options?.ifAvailable && baseLocks.isHeld(name)) {
				// Simulate Chromium's dropped-abort Web Locks bug: queued requests with
				// AbortSignal can ignore an immediate abort and hang forever.
				queuedWithoutIfAvailable += 1;
				return new Promise(() => {});
			}
			return baseLocks.request(name, options, callback);
		},
	};
	const hub = createFakeBroadcastHub({ asyncDelivery: true });
	const tab1 = makeTabEnv({ locks: strictLocks, createChannel: () => hub.createChannel(), idPrefix: "web_tab1_" });
	const claim1 = await claimWebWindowId(tab1.env);

	const start = Date.now();
	const dup = makeTabEnv({
		locks: strictLocks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_dup_",
		lockTimeoutMs: 2_000,
	});
	const claim2 = await claimWebWindowId(dup.env);
	const elapsed = Date.now() - start;

	assert.equal(usedSignal, false, "claimWebWindowId must not pass AbortSignal to navigator.locks.request");
	assert.equal(queuedWithoutIfAvailable, 0, "claimWebWindowId must not queue pending lock requests");
	assert.notEqual(claim2.windowId, claim1.windowId);
	assert.ok(elapsed < 500, `Expected async BroadcastChannel held reply to abort fast, took ${elapsed}ms`);
	assert.equal(strictLocks.isHeld(`freehand_web_window:${claim1.windowId}`), true);
	assert.equal(strictLocks.isHeld(`freehand_web_window:${claim2.windowId}`), true);

	// Reloading tab1 afterwards still preserves claim1.windowId with zero interference from dup.
	claim1.release();
	const reloaded = makeTabEnv({
		locks: strictLocks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, claim1.windowId]],
		windowName: tab1.getName(),
		idPrefix: "web_reload_",
	});
	const claim1Reloaded = await claimWebWindowId(reloaded.env);
	assert.equal(claim1Reloaded.windowId, claim1.windowId);

	claim1Reloaded.release();
	claim2.release();
});

test("competing simultaneous clones with Web Locks and BroadcastChannel resolve to distinct locked IDs", async () => {
	const locks = createFakeLockManager();
	const hub = createFakeBroadcastHub({ asyncDelivery: true });
	const sharedId = "web_race_lock_12345678";
	const sharedName = `${WEB_WINDOW_NAME_PREFIX}${sharedId}`;

	const raceA = makeTabEnv({
		locks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, sharedId]],
		windowName: sharedName,
		generateNonce: () => "nonce_a",
		idPrefix: "web_lock_race_a_",
		lockTimeoutMs: 60,
	});
	const raceB = makeTabEnv({
		locks,
		createChannel: () => hub.createChannel(),
		initialStorage: [[WEB_WINDOW_ID_STORAGE_KEY, sharedId]],
		windowName: sharedName,
		generateNonce: () => "nonce_b",
		idPrefix: "web_lock_race_b_",
		lockTimeoutMs: 60,
	});

	const [resA, resB] = await Promise.all([claimWebWindowId(raceA.env), claimWebWindowId(raceB.env)]);
	assert.notEqual(resA.windowId, resB.windowId);
	assert.ok(resA.windowId === sharedId || resB.windowId === sharedId);
	assert.equal(locks.isHeld(`freehand_web_window:${resA.windowId}`), true);
	assert.equal(locks.isHeld(`freehand_web_window:${resB.windowId}`), true);

	resA.release();
	resB.release();
});
