import { randomUUID } from "node:crypto";
import {
	closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync,
	readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, isProcessAlive, type JsonObject } from "@freehandts/core";
import { sessionObservationDirectory } from "@freehandts/host";
import type { SessionEvent } from "./controller.js";

export const SESSION_PROTOCOL_VERSION = 1;
const storageVersion = 2;
const pageLimit = 1024 * 1024;
const idPattern = /^[a-f0-9-]{36}$/;

export interface ObservationCursor {
	readonly runId: string;
	readonly sequence: number;
}

export type ObservationFrame = ObservationCursor & (
	| { readonly kind: "event"; readonly event: JsonObject }
	| { readonly kind: "gap" }
	| { readonly kind: "closed" }
	| { readonly kind: "interrupted" }
);

export interface ObservationOwner { readonly pid: number; readonly key: string }
type Run = { version: number; protocolVersion?: number; runId: string; pid: number; lockKey?: string; writtenNs: bigint };

function openFile(path: string, access: number): number {
	// O_NOFOLLOW is unavailable on some Windows hosts. Check the directory entry there too.
	if (lstatSync(path).isSymbolicLink()) throw new Error("Invalid session observation file.");
	return openSync(path, access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
}

function readSmallObject(path: string) {
	try {
		const fd = openFile(path, constants.O_RDONLY);
		try {
			const info = fstatSync(fd, { bigint: true });
			if (!info.isFile() || info.size > 4096n) return null;
			const bytes = Buffer.alloc(Number(info.size));
			const count = readSync(fd, bytes);
			const data: unknown = JSON.parse(bytes.toString("utf8", 0, count));
			if (isJsonObject(data)) return { data, info };
		} finally { closeSync(fd); }
	} catch {}
	return null;
}

function manifest(directory: string): Run | null {
	const object = readSmallObject(join(directory, "current.json"));
	if (!object) return null;
	const { runId, pid, version, protocolVersion, lockKey } = object.data;
	if (typeof runId !== "string" || !idPattern.test(runId) || typeof pid !== "number" ||
		!Number.isSafeInteger(pid) || pid < 1 || typeof version !== "number") return null;
	return { runId, pid, version, protocolVersion: typeof protocolVersion === "number" ? protocolVersion : undefined,
		lockKey: typeof lockKey === "string" ? lockKey : undefined, writtenNs: object.info.mtimeNs };
}

function readLock(sessionDir: string) {
	const lock = readSmallObject(join(sessionDir, ".state", "session.lock"));
	if (!lock) return null;
	const { pid, ts } = lock.data;
	if (typeof pid !== "number" || !isProcessAlive(pid)) return null;
	const { dev, ino, birthtimeNs, mtimeNs } = lock.info;
	return { pid, key: `${pid}:${typeof ts === "number" ? ts : ""}:${dev}:${ino}:${birthtimeNs}:${mtimeNs}`, writtenNs: mtimeNs };
}

export function observationOwner(sessionDir: string): ObservationOwner | null {
	const lock = readLock(sessionDir);
	return lock && { pid: lock.pid, key: lock.key };
}

function belongsTo(run: Run, lock: NonNullable<ReturnType<typeof readLock>>): boolean {
	// Older v1 manifests recorded the PID only. A later lock supersedes that manifest.
	return run.pid === lock.pid && (run.lockKey !== undefined ? run.lockKey === lock.key : run.writtenNs >= lock.writtenNs);
}

function pageName(runId: string, page: number): string {
	return `${runId}.${page}.jsonl`;
}

function numberedPages(names: readonly string[], runId: string): string[] {
	const prefix = runId + ".";
	return names.filter(name => name.startsWith(prefix) && /^(0|[1-9]\d*)\.jsonl$/.test(name.slice(prefix.length)))
		.sort((a, b) => a.length - b.length || a.localeCompare(b));
}

function replayPages(directory: string, runId: string): string[] {
	const names = readdirSync(directory);
	const pages = numberedPages(names, runId).slice(-2);
	if (pages.length) return pages.map(name => join(directory, name));
	// Existing v1 runs have one current file and, after rotation, a .previous file.
	return [runId + ".jsonl.previous", runId + ".jsonl"].filter(name => names.includes(name)).map(name => join(directory, name));
}

function discardPage(path: string, attempt = 0): void {
	try { rmSync(path, { force: true }); }
	catch (error) {
		// Windows can keep a retired page pinned until the observing process closes its handle.
		if (attempt < 5 && error instanceof Error && "code" in error && ["EPERM", "EBUSY", "EACCES"].includes(String(error.code))) {
			setTimeout(() => discardPage(path, attempt + 1), 100 * 2 ** attempt).unref();
		}
	}
}

function discardOldRuns(directory: string, runId: string, previousId?: string): void {
	let names: string[];
	try { names = readdirSync(directory); } catch { return; }
	const keep = new Set(previousId ? numberedPages(names, previousId).slice(-2) : []);
	for (const name of names) {
		const match = /^([-a-f0-9]{36})\.(?:(\d+)\.jsonl|jsonl(?:\.previous)?|tmp)$/.exec(name);
		if (!match || match[1] === runId) continue;
		if (match[1] === previousId && (keep.has(name) || (!match[2] && !name.endsWith(".tmp")))) continue;
		discardPage(join(directory, name));
	}
}

/** A bounded, read-only feed for other processes. Its failure must never stop an accepted model turn. */
export class TurnObservation {
	private page = 0;
	private sequence = 0;
	private size = 0;
	private pending = "";
	private timer?: NodeJS.Timeout;
	private disabled = false;

	private constructor(private readonly directory: string, private readonly runId: string) {}

	static start(sessionDir: string, homeDir: string): TurnObservation | undefined {
		try {
			const directory = sessionObservationDirectory(sessionDir, homeDir, true);
			const previous = manifest(directory);
			const runId = randomUUID();
			const file = join(directory, pageName(runId, 0));
			writeFileSync(file, "", { flag: "wx", mode: 0o600 });
			const tmp = join(directory, runId + ".tmp");
			writeFileSync(tmp, JSON.stringify({ version: storageVersion, protocolVersion: SESSION_PROTOCOL_VERSION,
				runId, pid: process.pid, lockKey: observationOwner(sessionDir)?.key }), { flag: "wx", mode: 0o600 });
			renameSync(tmp, join(directory, "current.json"));
			discardOldRuns(directory, runId, previous?.runId);
			return new TurnObservation(directory, runId);
		} catch { return undefined; }
	}

	publish(event: SessionEvent): void {
		if (this.disabled) return;
		const sequence = ++this.sequence;
		const line = JSON.stringify({ sequence, kind: "event", event }) + "\n";
		this.pending += Buffer.byteLength(line) > pageLimit
			? JSON.stringify({ sequence, kind: "gap" }) + "\n" : line;
		if (this.pending.length >= 32_768) this.flush();
		else this.timer ??= setTimeout(() => this.flush(), 40).unref();
	}

	close(interrupted: boolean): void {
		this.pending += JSON.stringify({ sequence: ++this.sequence, kind: interrupted ? "interrupted" : "closed" }) + "\n";
		this.flush();
	}

	private flush(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.disabled || !this.pending) return;
		try {
			const bytes = Buffer.byteLength(this.pending);
			if (this.size > 0 && this.size + bytes > pageLimit) {
				const next = this.page + 1;
				writeFileSync(join(this.directory, pageName(this.runId, next)), this.pending, { flag: "wx", mode: 0o600 });
				this.page = next;
				this.size = bytes;
				if (next >= 2) discardPage(join(this.directory, pageName(this.runId, next - 2)));
			} else {
				const fd = openFile(join(this.directory, pageName(this.runId, this.page)), constants.O_APPEND | constants.O_WRONLY);
				try { writeFileSync(fd, this.pending); } finally { closeSync(fd); }
				this.size += bytes;
			}
		} catch {
			this.disabled = true;
		} finally {
			this.pending = "";
		}
	}
}

type PagePosition = { identity: string; offset: number };

function readPage(path: string, positions: Map<string, PagePosition>): JsonObject[] {
	let fd: number;
	try { fd = openFile(path, constants.O_RDONLY); }
	catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	try {
		const info = fstatSync(fd, { bigint: true });
		const size = Number(info.size);
		if (!info.isFile() || size > 2 * pageLimit) throw new Error("Invalid session observation page.");
		const identity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
		const prior = positions.get(path);
		const offset = prior?.identity === identity && prior.offset <= size ? prior.offset : 0;
		if (size === offset) return [];
		const bytes = Buffer.allocUnsafe(size - offset);
		const read = readSync(fd, bytes, 0, bytes.length, offset);
		const complete = bytes.subarray(0, read).lastIndexOf(10) + 1;
		positions.set(path, { identity, offset: offset + complete });
		const records: JsonObject[] = [];
		for (const line of bytes.toString("utf8", 0, complete).split("\n")) {
			if (!line) continue;
			const record: unknown = JSON.parse(line);
			if (!isJsonObject(record)) throw new Error("Invalid session observation record.");
			records.push(record);
		}
		return records;
	} finally {
		closeSync(fd);
	}
}

/** Attach without creating a controller, acquiring the session lock, or submitting a message. */
export async function* observeSession(
	sessionDir: string, cursor?: ObservationCursor, signal?: AbortSignal, homeDir?: string, expectedOwner?: string,
): AsyncGenerator<ObservationFrame> {
	let directory = "";
	let current: Run | null = null;
	let owner = cursor ? null : readLock(sessionDir);
	if (!cursor && expectedOwner && owner?.key !== expectedOwner) throw new Error("The external operation has changed.");
	const waitingForLock = !cursor && existsSync(join(sessionDir, ".state", "session.lock"));
	const deadline = Date.now() + 1500;
	while (!signal?.aborted) {
		try { directory = sessionObservationDirectory(sessionDir, homeDir); } catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
		current = directory ? manifest(directory) : null;
		if (!waitingForLock || (current && owner && belongsTo(current, owner))) break;
		const latest = readLock(sessionDir);
		if (owner && owner.key !== latest?.key) throw new Error("The external operation changed before its observation stream opened.");
		owner ??= latest;
		if (Date.now() >= deadline) throw new Error("This external operation has no observation stream.");
		await delay(50, undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
	}
	if (signal?.aborted) return;
	if (!current) throw new Error("This session has no observed interactive run.");
	if (current.version !== 1 && current.version !== storageVersion) throw new Error("Unsupported session observation storage version.");
	if (current.version === storageVersion && current.protocolVersion !== SESSION_PROTOCOL_VERSION) throw new Error("Unsupported session observation protocol version.");
	const runId = cursor?.runId ?? current.runId;
	let sequence = cursor?.sequence ?? 0;
	if (!idPattern.test(runId) || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid observation cursor.");
	if (!replayPages(directory, runId).length) throw new Error("This run is no longer available for replay.");
	const positions = new Map<string, PagePosition>();
	let detached = false;
	while (!signal?.aborted) {
		const pages = replayPages(directory, runId);
		for (const path of positions.keys()) if (!pages.includes(path)) positions.delete(path);
		const rows = pages.flatMap(path => readPage(path, positions));
		rows.sort((a, b) => Number(a["sequence"]) - Number(b["sequence"]));
		for (const row of rows) {
			const n = row["sequence"];
			if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error("Invalid observation sequence.");
			if (n <= sequence) {
				if (row["kind"] === "closed" || row["kind"] === "interrupted") return;
				continue;
			}
			if (n > sequence + 1) yield { runId, sequence: n - 1, kind: "gap" };
			sequence = n;
			if (row["kind"] === "closed" || row["kind"] === "interrupted") { yield { runId, sequence, kind: row["kind"] }; return; }
			if (row["kind"] === "gap") yield { runId, sequence, kind: "gap" };
			else if (row["kind"] === "event" && isJsonObject(row["event"])) yield { runId, sequence, kind: "event", event: row["event"] };
			else throw new Error("Invalid observation event.");
		}
		const lock = readLock(sessionDir);
		const done = !lock || !belongsTo(current, lock) || manifest(directory)?.runId !== runId;
		// Read the pages once more after an unlock or owner change to catch its final flush.
		if (done && detached) {
			yield { runId, sequence, kind: "interrupted" }; return;
		}
		detached = done;
		try { await delay(100, undefined, { signal }); }
		catch (error) { if (signal?.aborted) return; throw error; }
	}
}
