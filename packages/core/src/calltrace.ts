import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isJsonObject, type JsonObject, type JsonValue } from "./types.js";

const HOLE = "<items>";

export function traceDir(sessionRoot: string): string {
	const parent = dirname(sessionRoot);
	const name = basename(sessionRoot);
	if (basename(parent) === "sessions") {
		return join(dirname(parent), "trace", name);
	}
	return join(parent, `.${name}.trace`);
}

function sha256(input: string | Uint8Array): string {
	return createHash("sha256").update(input).digest("hex");
}

function compactJson(value: JsonValue): string {
	return JSON.stringify(value);
}

export function markCachePoints(items: readonly JsonObject[], points?: readonly number[] | null): JsonObject[] {
	if (!points || points.length === 0) {
		return [...items];
	}
	const out = [...items];
	for (const idx of points) {
		const target = out[idx];
		if (!target || !Array.isArray(target["content"]) || target["content"].length === 0) {
			continue;
		}
		const content = [...(target["content"] as readonly JsonValue[])];
		const last = content.at(-1);
		if (isJsonObject(last)) {
			content[content.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
			out[idx] = { ...target, content };
		}
	}
	return out;
}

function readJsonLines(filePath: string): JsonObject[] {
	if (!existsSync(filePath)) {
		return [];
	}
	const lines = readFileSync(filePath, "utf8").split("\n");
	const out: JsonObject[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (isJsonObject(parsed)) {
				out.push(parsed);
			}
		} catch {
			continue;
		}
	}
	return out;
}

export class CallTrace {
	public readonly dir: string;
	private readonly blobsPath: string;
	private readonly requestsPath: string;
	private readonly seen = new Set<string>();
	private count = 0;
	private lastHashes: string[] = [];

	public constructor(directory: string) {
		this.dir = directory;
		mkdirSync(this.dir, { recursive: true });
		this.blobsPath = join(this.dir, "blobs.jsonl");
		this.requestsPath = join(this.dir, "requests.jsonl");
		if (existsSync(this.blobsPath)) {
			for (const line of readFileSync(this.blobsPath, "utf8").split("\n")) {
				if (line.startsWith('{"h":"') && line.length >= 70) {
					this.seen.add(line.slice(6, 70));
				}
			}
		}
		for (const rec of readJsonLines(this.requestsPath)) {
			if (rec["kind"] === "request" && typeof rec["n"] === "number" && typeof rec["keep"] === "number") {
				const add = Array.isArray(rec["add"])
					? rec["add"].filter((x): x is string => typeof x === "string")
					: [];
				this.count = rec["n"];
				this.lastHashes = [...this.lastHashes.slice(0, rec["keep"]), ...add];
			}
		}
	}

	public put(value: JsonValue): string {
		const text = compactJson(value);
		const hash = sha256(text);
		if (!this.seen.has(hash)) {
			appendFileSync(this.blobsPath, `{"h":"${hash}","v":${text}}\n`, "utf8");
			this.seen.add(hash);
		}
		return hash;
	}

	public request(
		body: JsonObject,
		key: string,
		turn: number,
		cachePoints?: readonly number[] | null,
	): { readonly reqNum: number; readonly wireJson: string } {
		const rawList = Array.isArray(body[key]) ? (body[key] as readonly JsonObject[]) : [];
		const hashes = rawList.map((item) => this.put(item));
		let keep = 0;
		const maxCommon = Math.min(hashes.length, this.lastHashes.length);
		while (keep < maxCommon && hashes[keep] === this.lastHashes[keep]) {
			keep += 1;
		}
		const sentBody: JsonObject =
			cachePoints && cachePoints.length > 0
				? { ...body, [key]: markCachePoints(rawList, cachePoints) }
				: body;
		const wireJson = JSON.stringify(sentBody);
		const frameObj: Record<string, JsonValue> = {};
		for (const [k, v] of Object.entries(body)) {
			if (v !== undefined) {
				frameObj[k] = k === key ? HOLE : v;
			}
		}
		this.count += 1;
		this.writeRecord({
			n: this.count,
			kind: "request",
			ts: Math.round(Date.now()) / 1000,
			turn,
			frame: this.put(frameObj),
			key,
			keep,
			add: hashes.slice(keep),
			items: hashes.length,
			sha: sha256(wireJson),
			bytes: Buffer.byteLength(wireJson, "utf8"),
			...(cachePoints && cachePoints.length > 0 ? { cache_points: [...cachePoints] } : {}),
		});
		this.lastHashes = hashes;
		return { reqNum: this.count, wireJson };
	}

	public response(reqNum: number, ok: boolean, fields: JsonObject): void {
		const copy: Record<string, JsonValue> = { ...fields } as Record<string, JsonValue>;
		if (Array.isArray(fields["output"])) {
			copy["output"] = (fields["output"] as readonly JsonValue[]).map((item) => this.put(item));
		}
		this.writeRecord({
			n: reqNum,
			kind: "response",
			ts: Math.round(Date.now()) / 1000,
			ok,
			...copy,
		});
	}

	public note(reqNum: number | null, kind: string, fields: JsonObject): void {
		this.writeRecord({
			n: reqNum,
			kind,
			ts: Math.round(Date.now()) / 1000,
			...(fields as Record<string, JsonValue>),
		});
	}

	public edit(turn: number, when: string, oldItems: readonly JsonObject[], newItems: readonly JsonObject[]): void {
		const before = oldItems.map((it) => this.put(it));
		const after = newItems.map((it) => this.put(it));
		const beforeSet = new Set(before);
		const afterSet = new Set(after);
		this.writeRecord({
			kind: "edit",
			ts: Math.round(Date.now()) / 1000,
			turn,
			when,
			removed: before.filter((h) => !afterSet.has(h)),
			added: after.filter((h) => !beforeSet.has(h)),
			after,
		});
	}

	private writeRecord(rec: JsonObject): void {
		appendFileSync(this.requestsPath, `${compactJson(rec)}\n`, "utf8");
	}
}

export interface RebuiltTraceRequest {
	readonly n: number;
	readonly turn: number;
	readonly key: string;
	readonly frameHash: string;
	readonly itemHashes: readonly string[];
	readonly sha: string;
	readonly cachePoints?: readonly number[];
}

export class TraceReader {
	public readonly blobs = new Map<string, JsonValue>();
	public readonly requests = new Map<number, RebuiltTraceRequest>();
	public readonly responses = new Map<number, JsonObject[]>();
	public readonly edits: JsonObject[] = [];
	public readonly notes: JsonObject[] = [];

	public constructor(directory: string) {
		for (const rec of readJsonLines(join(directory, "blobs.jsonl"))) {
			if (typeof rec["h"] === "string" && rec["v"] !== undefined) {
				this.blobs.set(rec["h"], rec["v"]);
			}
		}
		let last: string[] = [];
		for (const rec of readJsonLines(join(directory, "requests.jsonl"))) {
			const kind = rec["kind"];
			if (kind === "request" && typeof rec["n"] === "number" && typeof rec["keep"] === "number") {
				const add = Array.isArray(rec["add"])
					? rec["add"].filter((x): x is string => typeof x === "string")
					: [];
				last = [...last.slice(0, rec["keep"]), ...add];
				const cp = Array.isArray(rec["cache_points"])
					? rec["cache_points"].filter((x): x is number => typeof x === "number")
					: undefined;
				this.requests.set(rec["n"], {
					n: rec["n"],
					turn: typeof rec["turn"] === "number" ? rec["turn"] : 0,
					key: String(rec["key"] ?? "input"),
					frameHash: String(rec["frame"] ?? ""),
					itemHashes: last,
					sha: String(rec["sha"] ?? ""),
					...(cp ? { cachePoints: cp } : {}),
				});
			} else if (kind === "edit") {
				this.edits.push(rec);
			} else if (kind === "response" && typeof rec["n"] === "number") {
				const list = this.responses.get(rec["n"]) ?? [];
				list.push(rec);
				this.responses.set(rec["n"], list);
			} else {
				this.notes.push(rec);
			}
		}
	}

	public body(n: number): JsonObject {
		const req = this.requests.get(n);
		if (!req) {
			throw new Error(`Trace request ${n} not found`);
		}
		const frame = this.blobs.get(req.frameHash);
		if (!isJsonObject(frame)) {
			throw new Error(`Trace frame blob ${req.frameHash} missing or invalid`);
		}
		const items = req.itemHashes.map((h) => {
			const v = this.blobs.get(h);
			if (!isJsonObject(v)) {
				throw new Error(`Trace item blob ${h} missing or invalid`);
			}
			return v;
		});
		const marked = markCachePoints(items, req.cachePoints);
		return { ...frame, [req.key]: marked };
	}

	public verify(n: number): boolean {
		const req = this.requests.get(n);
		if (!req) return false;
		return sha256(JSON.stringify(this.body(n))) === req.sha;
	}
}
