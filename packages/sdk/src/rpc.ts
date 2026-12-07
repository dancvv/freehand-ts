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
import { FreehandSession, type OpenSessionOptions, type SessionEvent } from "./controller.js";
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
	| { readonly op: "undo"; readonly id?: string }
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
	| { readonly type: "error"; readonly id?: string; readonly op?: string; readonly message: string };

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
		case "undo":
			return { op: "undo", ...(id ? { id } : {}) };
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
				case "undo":
					await enqueueMutation(async () => {
						const undone = await session.undo();
						writeMsg({
							type: "response",
							...(cmd.id ? { id: cmd.id } : {}),
							op: "undo",
							ok: true,
							data: undone,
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
			writeMsg({
				type: "error",
				...(cmd.id ? { id: cmd.id } : {}),
				op: cmd.op,
				message: err instanceof Error ? err.message : String(err),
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
