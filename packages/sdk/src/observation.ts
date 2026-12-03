import { randomUUID } from "node:crypto";
import {
	closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync,
	readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, isProcessAlive, type JsonObject } from "@freehand/core";
import { sessionObservationDirectory } from "@freehand/host";
import type { SessionEvent } from "./controller.js";

export const SESSION_PROTOCOL_VERSION = 1;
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
type Run = { version: number; runId: string; pid: number; lockKey?: string; writtenNs: bigint };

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
	const { runId, pid, version, lockKey } = object.data;
	if (typeof runId !== "string" || !idPattern.test(runId) || typeof pid !== "number" ||
		!Number.isSafeInteger(pid) || pid < 1 || typeof version !== "number") return null;
	return { runId, pid, version, lockKey: typeof lockKey === "string" ? lockKey : undefined, writtenNs: object.info.mtimeNs };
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

/** A bounded, read-only feed for other processes. Its failure must never stop an accepted model turn. */
export class TurnObservation {
	private sequence = 0;
	private size = 0;
	private pending = "";
	private timer?: NodeJS.Timeout;
	private disabled = false;

	private constructor(private readonly file: string) {}

	static start(sessionDir: string, homeDir: string): TurnObservation | undefined {
		try {
			const directory = sessionObservationDirectory(sessionDir, homeDir, true);
			const previous = manifest(directory);
			const runId = randomUUID();
			const file = join(directory, runId + ".jsonl");
			writeFileSync(file, "", { flag: "wx", mode: 0o600 });
			const tmp = join(directory, runId + ".tmp");
			writeFileSync(tmp, JSON.stringify({ version: SESSION_PROTOCOL_VERSION, runId, pid: process.pid, lockKey: observationOwner(sessionDir)?.key }), { flag: "wx", mode: 0o600 });
			renameSync(tmp, join(directory, "current.json"));
			for (const name of readdirSync(directory)) {
				const id = name.split(".")[0] ?? "";
				if (idPattern.test(id) && id !== runId && id !== previous?.runId && /^[-a-f0-9]+\.(?:jsonl(?:\.previous)?|tmp)$/.test(name)) {
					rmSync(join(directory, name), { force: true });
				}
			}
			return new TurnObservation(file);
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
				renameSync(this.file, this.file + ".previous");
				writeFileSync(this.file, "", { flag: "wx", mode: 0o600 });
				this.size = 0;
			}
			const fd = openFile(this.file, constants.O_APPEND | constants.O_WRONLY);
			try { writeFileSync(fd, this.pending); } finally { closeSync(fd); }
			this.size += bytes;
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
	if (current.version !== SESSION_PROTOCOL_VERSION) throw new Error("Unsupported session observation protocol version.");
	const runId = cursor?.runId ?? current.runId;
	let sequence = cursor?.sequence ?? 0;
	if (!idPattern.test(runId) || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid observation cursor.");
	const file = join(directory, runId + ".jsonl");
	if (!existsSync(file) && !existsSync(file + ".previous")) throw new Error("This run is no longer available for replay.");
	const positions = new Map<string, PagePosition>();
	let detached = false;
	while (!signal?.aborted) {
		// A rotation can move the current page between the two opens. Read it first and replay both in sequence.
		const rows = readPage(file, positions).concat(readPage(file + ".previous", positions));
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
