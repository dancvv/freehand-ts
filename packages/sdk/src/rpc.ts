import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
	isJsonObject,
	isProviderName,
	type JsonObject,
	type ProviderName,
	type ReasoningEffort,
	type ResponseImagePart,
} from "@freehandts/core";
import { SnapshotConflict, SnapshotStalePreviewError } from "@freehandts/host";
import { FreehandSession, HistoryActionError, isRewindMode, type OpenSessionOptions, type RewindMode, type SessionEvent } from "./controller.js";
import { observeSession, SESSION_PROTOCOL_VERSION, type ObservationCursor, type ObservationFrame } from "./observation.js";

export type RpcCommand =
	| {
			readonly op: "submit";
			readonly id?: string;
			readonly text: string;
			readonly images?: readonly ResponseImagePart[];
	  }
	| { readonly op: "steer"; readonly id?: string; readonly text: string }
	| { readonly op: "cancel"; readonly id?: string }
	| { readonly op: "undo_preview"; readonly id?: string }
	| { readonly op: "undo"; readonly id?: string; readonly force?: boolean; readonly expected_preview_token?: string }
	| { readonly op: "rewind_preview"; readonly id?: string; readonly n: number }
	| {
			readonly op: "rewind";
			readonly id?: string;
			readonly n: number;
			readonly what: RewindMode;
			readonly force?: boolean;
			readonly expected_preview_token?: string;
	  }
	| { readonly op: "put_back"; readonly id?: string }
	| { readonly op: "diff"; readonly id?: string; readonly path?: string }
	| {
			readonly op: "switch_model";
			readonly id?: string;
			readonly model: string;
			readonly provider?: ProviderName;
			readonly reasoning_effort?: ReasoningEffort;
	  }
	| { readonly op: "observe"; readonly id?: string; readonly cursor?: ObservationCursor }
	| { readonly op: "status"; readonly id?: string }
	| { readonly op: "ping"; readonly id?: string };

export type RpcOutboundMessage =
	| { readonly type: "ready"; readonly protocolVersion: number; readonly session: ReturnType<FreehandSession["statusSnapshot"]> }
	| { readonly type: "observation"; readonly id?: string; readonly frame: ObservationFrame }
	| { readonly type: "event"; readonly id?: string; readonly event: SessionEvent }
	| { readonly type: "response"; readonly id?: string; readonly op: RpcCommand["op"]; readonly ok: true; readonly data: unknown }
	| {
			readonly type: "error";
			readonly id?: string;
			readonly op?: string;
			readonly message: string;
			readonly code?: string;
			readonly conflictPaths?: readonly string[];
	  };

function isReasoningEffort(v: unknown): v is ReasoningEffort {
	return (
		v === "none" ||
		v === "off" ||
		v === "low" ||
		v === "medium" ||
		v === "high" ||
		v === "xhigh" ||
		v === "max"
	);
}

export function parseRpcCommand(raw: unknown): RpcCommand {
	if (!isJsonObject(raw) || typeof raw["op"] !== "string") {
		throw new Error('RPC command must be a JSON object with string "op"');
	}
	const id = typeof raw["id"] === "string" ? raw["id"] : undefined;
	if (raw["protocolVersion"] !== undefined && raw["protocolVersion"] !== SESSION_PROTOCOL_VERSION) {
		throw new Error(`Unsupported session protocol version. This runtime supports ${SESSION_PROTOCOL_VERSION}.`);
	}
	switch (raw["op"]) {
		case "submit": {
			if (typeof raw["text"] !== "string" || !raw["text"].trim()) {
				throw new Error('submit requires a non-empty "text" string');
			}
			const images: ResponseImagePart[] = [];
			if (Array.isArray(raw["images"])) {
				for (const img of raw["images"]) {
					if (isJsonObject(img) && typeof img["image_url"] === "string") {
						images.push({ type: "input_image", image_url: img["image_url"], detail: "auto" });
					}
				}
			}
			return { op: "submit", ...(id ? { id } : {}), text: raw["text"], ...(images.length > 0 ? { images } : {}) };
		}
		case "steer": {
			if (typeof raw["text"] !== "string" || !raw["text"].trim()) {
				throw new Error('steer requires a non-empty "text" string');
			}
			return { op: "steer", ...(id ? { id } : {}), text: raw["text"] };
		}
		case "cancel":
			return { op: "cancel", ...(id ? { id } : {}) };
		case "undo_preview":
			return { op: "undo_preview", ...(id ? { id } : {}) };
		case "undo": {
			const force = raw["force"];
			if (force !== undefined && typeof force !== "boolean") {
				throw new Error('undo "force" must be a boolean');
			}
			const token = raw["expected_preview_token"];
			if (token !== undefined && (typeof token !== "string" || !/^[0-9a-f]{1,128}$/.test(token))) {
				throw new Error('undo "expected_preview_token" must be a hex string');
			}
			return {
				op: "undo",
				...(id ? { id } : {}),
				...(force !== undefined ? { force } : {}),
				...(token !== undefined ? { expected_preview_token: token } : {}),
			};
		}
		case "rewind_preview": {
			const n = raw["n"];
			if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
				throw new Error('rewind_preview requires a non-negative integer "n"');
			}
			return { op: "rewind_preview", ...(id ? { id } : {}), n };
		}
		case "rewind": {
			const n = raw["n"];
			if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
				throw new Error('rewind requires a non-negative integer "n"');
			}
			const what = raw["what"];
			if (!isRewindMode(what)) {
				throw new Error('rewind requires "what" to be "conversation", "code", or "both"');
			}
			const force = raw["force"];
			if (force !== undefined && typeof force !== "boolean") {
				throw new Error('rewind "force" must be a boolean');
			}
			const token = raw["expected_preview_token"];
			if (token !== undefined && (typeof token !== "string" || !/^[0-9a-f]{1,128}$/.test(token))) {
				throw new Error('rewind "expected_preview_token" must be a hex string');
			}
			return {
				op: "rewind",
				...(id ? { id } : {}),
				n,
				what,
				...(force !== undefined ? { force } : {}),
				...(token !== undefined ? { expected_preview_token: token } : {}),
			};
		}
		case "put_back":
			return { op: "put_back", ...(id ? { id } : {}) };
		case "diff":
			return {
				op: "diff",
				...(id ? { id } : {}),
				...(typeof raw["path"] === "string" ? { path: raw["path"] } : {}),
			};
		case "switch_model": {
			if (typeof raw["model"] !== "string" || !raw["model"].trim()) {
				throw new Error('switch_model requires a non-empty "model" string');
			}
			const prov = raw["provider"];
			if (prov !== undefined && !isProviderName(prov)) {
				throw new Error(`unsupported provider: ${String(prov)}`);
			}
			const eff = raw["reasoning_effort"];
			if (eff !== undefined && !isReasoningEffort(eff)) {
				throw new Error(`unsupported reasoning_effort: ${String(eff)}`);
			}
			return {
				op: "switch_model",
				...(id ? { id } : {}),
				model: raw["model"],
				...(prov ? { provider: prov } : {}),
				...(eff ? { reasoning_effort: eff } : {}),
			};
		}
		case "status":
			return { op: "status", ...(id ? { id } : {}) };
		case "observe": {
			const cursor = raw["cursor"];
			if (cursor === undefined) return { op: "observe", id };
			if (!isJsonObject(cursor) || typeof cursor["runId"] !== "string" ||
				typeof cursor["sequence"] !== "number" || !Number.isSafeInteger(cursor["sequence"]) || cursor["sequence"] < 0) {
				throw new Error("observe requires a valid runId and sequence when a cursor is supplied.");
			}
			return { op: "observe", id, cursor: { runId: cursor["runId"], sequence: cursor["sequence"] } };
		}
		case "ping":
			return { op: "ping", ...(id ? { id } : {}) };
		default:
			throw new Error(`unknown RPC op: ${raw["op"]}`);
	}
}

export type JsonlRpcServerOptions = OpenSessionOptions | { readonly session: FreehandSession };

export async function runJsonlRpcServer(
	input: Readable,
	output: Writable,
	options?: JsonlRpcServerOptions,
): Promise<void> {
	const session =
		options && "session" in options ? options.session : FreehandSession.open({ notifySessionStart: false, ...(options ?? {}), logToStderr: false });

	const writeMsg = (msg: RpcOutboundMessage) => {
		output.write(`${JSON.stringify(msg)}\n`);
	};

	writeMsg({ type: "ready", protocolVersion: SESSION_PROTOCOL_VERSION, session: session.statusSnapshot() });
	const disconnected = new AbortController();
	const onDisconnect = () => disconnected.abort();
	output.once("close", onDisconnect);

	const activeTasks = new Set<Promise<void>>();
	let mutationChain = Promise.resolve();
	const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });

	const enqueueMutation = (fn: () => Promise<void>): Promise<void> => {
		const next = mutationChain.then(fn, fn);
		mutationChain = next;
		return next;
	};

	const handleLine = async (line: string): Promise<void> => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed: JsonObject;
		try {
			const raw: unknown = JSON.parse(trimmed);
			if (!isJsonObject(raw)) throw new Error("expected JSON object");
			parsed = raw;
		} catch (err) {
			writeMsg({ type: "error", message: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` });
			return;
		}

		const rawId = typeof parsed["id"] === "string" ? parsed["id"] : undefined;
		const rawOp = typeof parsed["op"] === "string" ? parsed["op"] : undefined;

		let cmd: RpcCommand;
		try {
			cmd = parseRpcCommand(parsed);
		} catch (err) {
			writeMsg({
				type: "error",
				...(rawId ? { id: rawId } : {}),
				...(rawOp ? { op: rawOp } : {}),
				message: err instanceof Error ? err.message : String(err),
			});
			return;
		}

		try {
			switch (cmd.op) {
				case "observe":
					for await (const frame of observeSession(session.sessionDir, cmd.cursor, disconnected.signal, session.homeDir)) {
						if (disconnected.signal.aborted) return;
						writeMsg({ type: "observation", id: cmd.id, frame });
					}
					if (!disconnected.signal.aborted) writeMsg({ type: "response", id: cmd.id, op: cmd.op, ok: true, data: null });
					return;
				case "ping":
					writeMsg({ type: "response", ...(cmd.id ? { id: cmd.id } : {}), op: "ping", ok: true, data: { pong: true } });
					return;
				case "status":
					writeMsg({
						type: "response",
						...(cmd.id ? { id: cmd.id } : {}),
						op: "status",
						ok: true,
						data: session.statusSnapshot(),
					});
					return;
				case "steer":
					session.steer(cmd.text);
					writeMsg({
						type: "response",
						...(cmd.id ? { id: cmd.id } : {}),
						op: "steer",
						ok: true,
						data: { queued: true },
					});
					return;
				case "cancel":
					session.cancel();
					writeMsg({
						type: "response",
						...(cmd.id ? { id: cmd.id } : {}),
						op: "cancel",
						ok: true,
						data: { cancelled: true },
					});
					return;
				case "undo_preview":
					await enqueueMutation(async () => {
						const preview = await session.undoPreview();
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "undo_preview",
							ok: true,
							data: preview,
						});
					});
					return;
				case "undo":
					await enqueueMutation(async () => {
						const undone = await session.undo({
							...(cmd.force !== undefined ? { force: cmd.force } : {}),
							...(cmd.expected_preview_token !== undefined ? { expectedPreviewToken: cmd.expected_preview_token } : {}),
						});
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "undo",
							ok: true,
							data: undone,
						});
					});
					return;
				case "rewind_preview":
					await enqueueMutation(async () => {
						const preview = await session.rewindPreview(cmd.n);
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "rewind_preview",
							ok: true,
							data: preview,
						});
					});
					return;
				case "rewind":
					await enqueueMutation(async () => {
						const result = await session.rewind(cmd.n, cmd.what, {
							...(cmd.force !== undefined ? { force: cmd.force } : {}),
							...(cmd.expected_preview_token !== undefined ? { expectedPreviewToken: cmd.expected_preview_token } : {}),
						});
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "rewind",
							ok: true,
							data: {
								n: result.n,
								what: result.what,
								conversation: result.conversation,
								text: result.text,
								fileCount: result.fileCount,
								files: result.files,
								overwritten: result.overwritten,
							},
						});
					});
					return;
				case "put_back":
					await enqueueMutation(async () => {
						const restored = await session.putBack();
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "put_back",
							ok: true,
							data: restored,
						});
					});
					return;
				case "diff":
					await enqueueMutation(async () => {
						const d = await session.diff(cmd.path);
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "diff",
							ok: true,
							data: d,
						});
					});
					return;
				case "switch_model":
					await enqueueMutation(async () => {
						await session.switchModel(cmd.model, {
							provider: cmd.provider,
							reasoningEffort: cmd.reasoning_effort,
						});
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "switch_model",
							ok: true,
							data: session.statusSnapshot(),
						});
					});
					return;
				case "submit":
					await enqueueMutation(async () => {
						let finalResult: unknown = null;
						for await (const ev of session.submitStream(cmd.text, cmd.images)) {
							if (ev.type === "model_call") session.notifySessionStart();
							writeMsg({ type: "event", ...(cmd.id ? { id: cmd.id } : {}), event: ev });
							if (ev.type === "turn_result") {
								finalResult = ev.result;
							}
						}
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "submit",
							ok: true,
							data: finalResult,
						});
					});
					return;
			}
		} catch (err) {
			const code =
				err instanceof HistoryActionError
					? err.code
					: err instanceof SnapshotConflict
						? "snapshot_conflict"
						: err instanceof SnapshotStalePreviewError
							? "stale_preview"
							: undefined;
			const conflictPaths =
				err instanceof HistoryActionError
					? err.conflictPaths
					: err instanceof SnapshotConflict || err instanceof SnapshotStalePreviewError
						? err.paths
						: undefined;
			writeMsg({
				type: "error",
				...(cmd.id ? { id: cmd.id } : {}),
				op: cmd.op,
				message: err instanceof Error ? err.message : String(err),
				...(code ? { code } : {}),
				...(conflictPaths ? { conflictPaths } : {}),
			});
		}
	};

	await new Promise<void>((resolveClosed) => {
		rl.on("line", (line) => {
			const p = handleLine(line).finally(() => {
				activeTasks.delete(p);
			});
			activeTasks.add(p);
		});
		rl.on("close", () => resolveClosed());
	});

	if (activeTasks.size > 0) {
		await Promise.allSettled([...activeTasks]);
	}
	output.off("close", onDisconnect);
}
