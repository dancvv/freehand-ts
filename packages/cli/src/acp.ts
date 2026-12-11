import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { JsonObject } from "@freehandts/core";
import { CORE_VERSION } from "@freehandts/core/runtime-info";
import type { OpenSessionOptions } from "@freehandts/sdk";
import {
	AcpError, ACP_AUTH_REQUIRED, ACP_RESOURCE_NOT_FOUND, JSONRPC_INTERNAL_ERROR,
	JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND,
	buildCloseSessionResponse, buildInitializeResponse, encodeJsonRpcError, encodeJsonRpcResult,
	encodeSessionUpdate, parseAuthenticateParams, parseCancelNotificationParams, parseCancelRequestParams,
	parseCloseSessionParams, parseInitializeRequest, parseJsonRpcMessage, parseListSessionsParams,
	parseLoadSessionParams, parseNewSessionParams, parsePromptParams, parseResumeSessionParams,
	parseSetConfigOptionParams,
	type AcpClientCapabilities, type AcpRequestId, type ParsedJsonRpcMessage,
} from "./acp-protocol.js";
import type { AcpRuntime } from "./acp-runtime.js";

export interface RunAcpServerOptions extends Pick<OpenSessionOptions, "sandbox" | "overrides" | "providerFactory"> {
	readonly stdin: Readable;
	readonly stdout: Writable;
	readonly stderr: Writable;
	readonly cwd: string;
	readonly homeDir: string;
	readonly cliEntryPath?: string;
}

const ACP_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export async function runAcpServer(options: RunAcpServerOptions): Promise<number> {
	const closedIds = new Set<string>();
	const inFlightLifecycle = new Set<string>();
	const inFlightRequestIds = new Set<string>();
	const pending = new Set<Promise<void>>();
	let capabilities: AcpClientCapabilities | null = null;
	let stopping = false;
	let runtime: AcpRuntime | null = null;
	let runtimePromise: Promise<AcpRuntime> | null = null;
	const currentRuntime = (): AcpRuntime | null => runtime;

	const write = (line: string) => { if (!stopping) options.stdout.write(line + "\n"); };
	const update = (id: string, value: JsonObject) => write(encodeSessionUpdate(id, value));
	const reply = (id: AcpRequestId, result: JsonObject) => write(encodeJsonRpcResult(id, result));
	const fail = (id: AcpRequestId, error: unknown) => {
		if (error instanceof AcpError) {
			write(encodeJsonRpcError(id, error.code, error.message, error.data));
			return;
		}
		const rawMessage = error instanceof Error && error.message.trim() ? error.message.trim() : "Session operation failed";
		const auth = (currentRuntime()?.isAuthError(error) ?? false) ||
			/^(?:not signed in\b|the chatgpt sign-in is no longer valid\b|no key for [^\n]+?\b|google application default credentials are unavailable\b|vertex authentication requires google-auth-library\b|no api key was sent to [^\n]+? \(HTTP 401\)|github copilot sign-in expired\b)/i.test(rawMessage) ||
			/^[^\n]+? (?:did not accept the (?:ChatGPT sign-in|Google Cloud sign-in|API key) \(HTTP 401\)|answered HTTP (?:401|403))[: ,]/.test(rawMessage);
		write(
			encodeJsonRpcError(
				id,
				auth ? ACP_AUTH_REQUIRED : JSONRPC_INTERNAL_ERROR,
				auth ? rawMessage : "Freehand could not complete the request.",
			),
		);
	};

	const loadRuntime = async (): Promise<AcpRuntime> => {
		if (runtime) return runtime;
		if (!runtimePromise) {
			runtimePromise = import("./acp-runtime.js").then((mod) => {
				const created = mod.createAcpRuntime({
					options,
					closedIds,
					inFlightLifecycle,
					isStopping: () => stopping,
					update,
					reply,
					fail,
				});
				runtime = created;
				return created;
			}).catch((err: unknown) => {
				runtimePromise = null;
				throw err;
			});
		}
		return await runtimePromise;
	};

	async function request(msg: Extract<ParsedJsonRpcMessage, { kind: "request" }>): Promise<void> {
		const { id, method, params } = msg;
		try {
			if (method === "initialize") {
				if (capabilities) throw new AcpError(JSONRPC_INVALID_REQUEST, "Already initialized");
				capabilities = parseInitializeRequest(params).clientCapabilities;
				reply(id, buildInitializeResponse({ version: CORE_VERSION }));
				return;
			}
			if (!capabilities) throw new AcpError(JSONRPC_INVALID_REQUEST, "Initialize first");
			switch (method) {
				case "authenticate":
					parseAuthenticateParams(params);
					reply(id, {});
					break;
				case "session/new": {
					const parsed = parseNewSessionParams(params);
					const cwd = directory(parsed.cwd);
					const rt = await loadRuntime();
					if (stopping) return;
					await rt.sessionNew(id, parsed, cwd);
					break;
				}
				case "session/load":
				case "session/resume": {
					const parsed = method === "session/load" ? parseLoadSessionParams(params) : parseResumeSessionParams(params);
					const cwd = directory(parsed.cwd);
					if (inFlightLifecycle.has(parsed.sessionId)) throw new AcpError(JSONRPC_INVALID_REQUEST, "Session is busy");
					inFlightLifecycle.add(parsed.sessionId);
					try {
						const rt = await loadRuntime();
						if (stopping) return;
						await rt.sessionLoadOrResume(method, id, parsed, cwd);
					} finally {
						inFlightLifecycle.delete(parsed.sessionId);
					}
					break;
				}
				case "session/list": {
					const parsed = parseListSessionsParams(params);
					if (parsed.cursor !== undefined || parsed.archived !== undefined) throw new AcpError(JSONRPC_INVALID_PARAMS, "Unsupported filter or cursor");
					const rt = await loadRuntime();
					if (stopping) return;
					rt.sessionList(id, parsed);
					break;
				}
				case "session/close": {
					const { sessionId } = parseCloseSessionParams(params);
					closedIds.add(sessionId);
					const rt = currentRuntime();
					if (rt) await rt.sessionClose(sessionId);
					reply(id, buildCloseSessionResponse());
					break;
				}
				case "session/set_config_option": {
					const parsed = parseSetConfigOptionParams(params);
					const rt = currentRuntime();
					if (!rt) throw notFound(parsed.sessionId);
					await rt.setConfigOption(id, parsed);
					break;
				}
				case "session/prompt": {
					const parsed = parsePromptParams(params);
					const rt = currentRuntime();
					if (!rt) throw notFound(parsed.sessionId);
					await rt.prompt(id, parsed, capabilities);
					break;
				}
				default:
					throw new AcpError(JSONRPC_METHOD_NOT_FOUND, "Method not found");
			}
		} catch (error) { fail(id, error); }
	}

	const lines = createInterface({ input: options.stdin, crlfDelay: Infinity, terminal: false });
	const stop = () => {
		stopping = true;
		currentRuntime()?.cancelAll();
		lines.close();
		options.stdin.pause();
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		await new Promise<void>((done) => {
			lines.on("line", (line) => {
				if (stopping || !line.trim()) return;
				if (Buffer.byteLength(line, "utf8") > ACP_MAX_MESSAGE_BYTES) {
					write(encodeJsonRpcError(null, JSONRPC_INVALID_REQUEST, "ACP message exceeds 16 MiB."));
					return;
				}
				const msg = parseJsonRpcMessage(line);
				switch (msg.kind) {
					case "error": write(encodeJsonRpcError(msg.id, msg.code, msg.message, msg.data)); break;
					case "request": {
						const idKey = `${typeof msg.id}:${String(msg.id)}`;
						if (inFlightRequestIds.has(idKey)) {
							write(encodeJsonRpcError(msg.id, JSONRPC_INVALID_REQUEST, "Duplicate in-flight request id"));
							break;
						}
						inFlightRequestIds.add(idKey);
						const task = request(msg);
						pending.add(task);
						void task.finally(() => {
							inFlightRequestIds.delete(idKey);
							pending.delete(task);
						});
						break;
					}
					case "notification": {
						if (msg.invalidParams) break;
						if (msg.method === "session/cancel") {
							const parsed = parseCancelNotificationParams(msg.params);
							if (parsed) currentRuntime()?.cancelSession(parsed.sessionId);
						} else if (msg.method === "$/cancel_request") {
							const parsed = parseCancelRequestParams(msg.params);
							if (parsed) currentRuntime()?.cancelRequest(parsed.requestId);
						}
						break;
					}
					case "response": break;
				}
			});
			lines.once("error", stop);
			lines.once("close", done);
		});
	} finally {
		stop();
		await Promise.allSettled(pending);
		currentRuntime()?.closeAll();
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
	return 0;
}

function notFound(sessionId: string): AcpError {
	return new AcpError(ACP_RESOURCE_NOT_FOUND, "Session not found", { sessionId });
}

function directory(cwd: string): string {
	if (!isAbsolute(cwd) || cwd.includes("\0")) {
		throw new AcpError(JSONRPC_INVALID_PARAMS, "cwd must be an existing absolute directory");
	}
	try {
		const path = realpathSync(cwd);
		if (statSync(path).isDirectory()) return path;
	} catch { /* Invalid client directory. */ }
	throw new AcpError(JSONRPC_INVALID_PARAMS, "cwd must be an existing absolute directory");
}
