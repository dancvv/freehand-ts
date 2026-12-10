import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
	AuthError, CancelledError, convertTranscript, CORE_VERSION, HTTPStatusError, imageMime, isJsonObject,
	ModelError, withoutContextPrefix, type JsonObject, type ReasoningEffort, type TurnResult,
} from "@freehandts/core";
import {
	ACP_MCP_MAX_BYTES, AcpMcpBroker, AcpMcpLeaseError, AcpMcpValidationError, alignTranscriptInlineImages, allSessions,
	buildAcpMcpRefreshNote, discoverSlashCommands, expandSlashCommand, findSession, folderTrust, forEachJournalEvent,
	hasPriorAcpMcpBinding, loadSettings, readBoundedSessionFile, readModelsCache, readSessionConfig, readTranscriptItems,
	resolveSessionMcpServers, resolveTimelinePictures, safeReadBashOutput, sessionInfo, validateAcpMcpServers,
	type InlineImageData, type McpServerSpec, type TimelineUserForInlineMatch,
} from "@freehandts/host";
import { CLIENT_COMMAND_CATALOG } from "@freehandts/host/client-ux";
import { FreehandSession, type OpenSessionOptions } from "@freehandts/sdk";
import {
	AcpError, AcpTurnTranslator, ACP_AUTH_REQUIRED, ACP_RESOURCE_NOT_FOUND, JSONRPC_INTERNAL_ERROR,
	JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND,
	buildAvailableCommandsUpdate, buildCloseSessionResponse, buildConfigOptions, buildInitializeResponse,
	buildListSessionsResponse, buildLoadSessionResponse, buildNewSessionResponse, buildPromptResponse,
	buildResumeSessionResponse, buildSetConfigOptionResponse, buildUsageUpdate, convertAcpPromptBlocks,
	encodeJsonRpcError, encodeJsonRpcResult, encodeSessionUpdate, mapTurnStatusToStopReason,
	parseAuthenticateParams, parseCancelNotificationParams, parseCancelRequestParams, parseCloseSessionParams,
	parseInitializeRequest, parseJsonRpcMessage, parseListSessionsParams, parseLoadSessionParams,
	parseNewSessionParams, parsePromptParams, parseResumeSessionParams, parseSetConfigOptionParams,
	type AcpClientCapabilities, type AcpRequestId, type ParsedJsonRpcMessage,
} from "./acp-protocol.js";

export interface RunAcpServerOptions extends Pick<OpenSessionOptions, "sandbox" | "overrides" | "providerFactory"> {
	readonly stdin: Readable;
	readonly stdout: Writable;
	readonly stderr: Writable;
	readonly cwd: string;
	readonly homeDir: string;
	readonly cliEntryPath?: string;
}

type CancelMode = "none" | "session_cancel" | "cancel_request" | "close";
interface AcpSessionEntry {
	readonly id: string;
	readonly session: FreehandSession;
	broker: AcpMcpBroker | null;
	active: { id: AcpRequestId; cancel: CancelMode; promise: Promise<void>; stopTails: () => void } | null;
	lastUsageKey: string;
}

const MAX_OPEN_SESSIONS = 64;
const efforts: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "none", "off", "max"];
const taken = [
	...Object.values(CLIENT_COMMAND_CATALOG).flatMap((spec) => [spec.cmd, ...spec.aliases]),
	"effort", "thinking", "undo", "copy", "fork", "export", "history", "sessions",
	"status", "retract", "cancel", "login", "theme", "skills", "mcp", "quit", "exit", "branch", "terminal",
];

export async function runAcpServer(options: RunAcpServerOptions): Promise<number> {
	const sessions = new Map<string, AcpSessionEntry>();
	const closedIds = new Set<string>();
	const inFlightLifecycle = new Set<string>();
	const pending = new Set<Promise<void>>();
	let capabilities: AcpClientCapabilities | null = null;
	let stopping = false;
	const mcpCliCommand = options.cliEntryPath ? `"${process.execPath}" "${options.cliEntryPath}" mcp` : "freehandts mcp";
	const workerCommand = options.cliEntryPath
		? [process.execPath, options.cliEntryPath, "mcp", "_acp_worker"]
		: undefined;
	const write = (line: string) => { if (!stopping) options.stdout.write(line + "\n"); };
	const update = (id: string, value: JsonObject) => write(encodeSessionUpdate(id, value));
	const reply = (id: AcpRequestId, result: JsonObject) => write(encodeJsonRpcResult(id, result));
	const fail = (id: AcpRequestId, error: unknown) => {
		if (error instanceof AcpError) {
			write(encodeJsonRpcError(id, error.code, error.message, error.data));
			return;
		}
		const message = error instanceof Error && error.message.trim() ? error.message.trim() : "Session operation failed";
		const auth = error instanceof AuthError ||
			((error instanceof ModelError || error instanceof HTTPStatusError) && (error.status === 401 || error.status === 403)) ||
			/^not signed in\b/i.test(message) ||
			/^[^\n]+? (?:did not accept the (?:ChatGPT sign-in|API key) \(HTTP 401\)|answered HTTP (?:401|403))[: ,]/.test(message);
		write(encodeJsonRpcError(id, auth ? ACP_AUTH_REQUIRED : JSONRPC_INTERNAL_ERROR, message));
	};
	const get = (id: string): AcpSessionEntry => {
		const entry = sessions.get(id);
		if (!entry || closedIds.has(id)) throw notFound(id);
		return entry;
	};
	const validateMcpSpecs = (raw: readonly JsonObject[], cwd: string): Record<string, McpServerSpec> => {
		try {
			return validateAcpMcpServers(raw, cwd, options.homeDir);
		} catch (error) {
			if (error instanceof AcpMcpValidationError) {
				throw new AcpError(JSONRPC_INVALID_PARAMS, error.message);
			}
			throw error;
		}
	};
	const createBroker = async (sessionDir: string, specs: Readonly<Record<string, McpServerSpec>>): Promise<AcpMcpBroker> => {
		try {
			return await AcpMcpBroker.create(sessionDir, specs, {
				homeDir: options.homeDir,
				...(workerCommand ? { workerCommand } : {}),
			});
		} catch (error) {
			if (error instanceof AcpMcpLeaseError) {
				throw new AcpError(JSONRPC_INVALID_REQUEST, error.message);
			}
			throw error;
		}
	};
	const applyMcpContext = (entry: AcpSessionEntry, hasClientMcpBinding: boolean, isReconnect: boolean): void => {
		if (!hasClientMcpBinding) {
			entry.session.setMcpContext({ names: null, refreshNote: null });
			return;
		}
		const known = resolveSessionMcpServers(loadSettings(options.homeDir), entry.session.sessionDir);
		const activeNames = Object.entries(known)
			.filter(([, spec]) => !spec.acpRemoved)
			.map(([name]) => name);
		if (entry.session.isFresh()) {
			entry.session.setMcpContext({ names: activeNames, refreshNote: null });
		} else if (isReconnect && entry.session.sandboxMode !== "docker") {
			entry.session.setMcpContext({
				names: activeNames,
				refreshNote: buildAcpMcpRefreshNote(activeNames, mcpCliCommand),
			});
		} else {
			entry.session.setMcpContext({ names: activeNames, refreshNote: null });
		}
	};
	const attach = (cwd: string, sessionDir?: string, broker: AcpMcpBroker | null = null): AcpSessionEntry => {
		const session = FreehandSession.open({
			cwd, sessionDir, surface: "tui", interactive: true, homeDir: options.homeDir,
			sandbox: options.sandbox, overrides: options.overrides, providerFactory: options.providerFactory,
			logToStderr: false, notifySessionStart: false,
			mcpCliCommand,
		});
		const entry: AcpSessionEntry = { id: basename(session.sessionDir), session, broker, active: null, lastUsageKey: "" };
		sessions.set(entry.id, entry);
		return entry;
	};
	const config = (entry: AcpSessionEntry) => configOptions(entry.session, options.homeDir);
	const slashOptions = (entry: AcpSessionEntry) => ({
		cwd: entry.session.workdir, homeDir: options.homeDir, taken,
		project: readSessionConfig(entry.session.sessionDir).project_instructions !== false && folderTrust(entry.session.workdir, options.homeDir) === true,
	});
	const commands = (entry: AcpSessionEntry) => buildAvailableCommandsUpdate(discoverSlashCommands(slashOptions(entry)));
	const cancel = (entry: AcpSessionEntry, mode: CancelMode) => {
		if (!entry.active) return;
		if (entry.active.cancel !== "close") entry.active.cancel = mode;
		entry.active.stopTails();
		entry.broker?.cancel();
		entry.session.cancel();
	};

	async function prompt(entry: AcpSessionEntry, id: AcpRequestId, params: ReturnType<typeof parsePromptParams>, client: AcpClientCapabilities) {
		const session = entry.session;
		const converted = convertAcpPromptBlocks(params.prompt, session.workdir);
		const text = converted.text.trimStart().startsWith("/")
			? expandSlashCommand({ ...slashOptions(entry), text: converted.text.trim() }) ?? converted.text
			: converted.text;
		const translator = new AcpTurnTranslator({ ...client, cwd: session.workdir });
		const emit = (updates: readonly JsonObject[]) => { for (const value of updates) update(entry.id, value); };
		const tails = new Map<string, ReturnType<typeof watchOutput>>();
		const before = session.statusSnapshot();
		const stopTails = (final: boolean) => {
			for (const tail of tails.values()) tail.stop(final);
			tails.clear();
		};
		const running: NonNullable<AcpSessionEntry["active"]> = {
			id, cancel: "none", promise: Promise.resolve(), stopTails: () => stopTails(false),
		};
		entry.active = running;
		running.promise = (async () => {
			let result: TurnResult | undefined;
			let failure: unknown;
			try {
				for await (const ev of session.submitStream(text, converted.images, {
					onAccepted: () => { if (running.cancel !== "none") session.cancel(); },
				})) {
					if (running.cancel !== "none") continue;
					if (ev.type === "tool_end" && ev.callId) {
						tails.get(ev.callId)?.stop(true);
						tails.delete(ev.callId);
					}
					emit(translator.translate(ev));
					if (ev.type === "tool_start" && ev.name === "bash" && ev.callId && ev.outputPath) {
						const callId = ev.callId;
						tails.set(callId, watchOutput(ev.outputPath, (chunk) => {
							if (running.cancel !== "none") return;
							const value = translator.appendToolOutput(callId, chunk);
							if (value) update(entry.id, value);
						}));
					}
					if (ev.type === "turn_result") result = ev.result;
				}
			} catch (error) {
				failure = error;
			} finally {
				stopTails(running.cancel === "none");
				const cancelled = running.cancel !== "none" || failure instanceof CancelledError;
				emit(translator.closeOpenTools("failed", cancelled ? "Cancelled" : "Turn ended"));
				entry.active = null;
				if (cancelled) reply(id, buildPromptResponse("cancelled"));
				else if (failure || !result || result.status === "error") fail(id, failure ?? new Error(result?.summary));
				else {
					const after = session.statusSnapshot();
					if (after.contextWindow && after.lastContextTokens > 0) {
						const cost = after.costKnown ? { amount: after.costUsd, currency: "USD" } : undefined;
						const usage = buildUsageUpdate(after.lastContextTokens, after.contextWindow, cost);
						const key = JSON.stringify(usage);
						if (entry.lastUsageKey !== key) {
							entry.lastUsageKey = key;
							update(entry.id, usage);
						}
					}
					const inputTokens = Math.max(0, after.inputTokens - before.inputTokens);
					const outputTokens = Math.max(0, after.outputTokens - before.outputTokens);
					reply(id, buildPromptResponse(mapTurnStatusToStopReason(result.status), {
						inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
						cachedReadTokens: Math.max(0, after.cachedTokens - before.cachedTokens),
					}));
				}
			}
		})();
		await running.promise;
	}

	async function request(msg: Extract<ParsedJsonRpcMessage, { kind: "request" }>): Promise<void> {
		const { id, method, params } = msg;
		try {
			if (method === "initialize") {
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
					if (sessions.size >= MAX_OPEN_SESSIONS) throw new AcpError(JSONRPC_INVALID_REQUEST, "Too many open sessions");
					const specs = validateMcpSpecs(parsed.mcpServers, cwd);
					const hasClientMcp = Object.keys(specs).length > 0;
					const entry = attach(cwd);
					try {
						if (hasClientMcp) {
							entry.broker = await createBroker(entry.session.sessionDir, specs);
						}
						applyMcpContext(entry, hasClientMcp, false);
					} catch (error) {
						entry.broker?.close();
						entry.broker = null;
						sessions.delete(entry.id);
						try {
							rmSync(entry.session.sessionDir, { recursive: true, force: true });
						} catch {
							// Best-effort cleanup of freshly created session directory.
						}
						throw error;
					}
					if (stopping) {
						entry.broker?.close();
						entry.broker = null;
						sessions.delete(entry.id);
						return;
					}
					const available = commands(entry);
					reply(id, buildNewSessionResponse(entry.id, config(entry)));
					update(entry.id, available);
					break;
				}
				case "session/load":
				case "session/resume": {
					const parsed = method === "session/load" ? parseLoadSessionParams(params) : parseResumeSessionParams(params);
					const cwd = directory(parsed.cwd);
					if (inFlightLifecycle.has(parsed.sessionId)) throw new AcpError(JSONRPC_INVALID_REQUEST, "Session is busy");
					inFlightLifecycle.add(parsed.sessionId);
					try {
						const existing = sessions.get(parsed.sessionId);
						if (existing && closedIds.has(parsed.sessionId)) throw new AcpError(JSONRPC_INVALID_REQUEST, "Session is closing");
						if (existing?.active) throw new AcpError(JSONRPC_INVALID_REQUEST, "Session is busy");
						if (!existing && sessions.size >= MAX_OPEN_SESSIONS) throw new AcpError(JSONRPC_INVALID_REQUEST, "Too many open sessions");
						const sessionPath = existing ? existing.session.sessionDir : findSession(parsed.sessionId, options.homeDir);
						if (!sessionPath || basename(sessionPath) !== parsed.sessionId) throw notFound(parsed.sessionId);
						const savedWorkdir = existing ? existing.session.workdir : savedSessionWorkdir(sessionPath);
						if (savedWorkdir && canonicalPath(savedWorkdir) !== canonicalPath(cwd)) {
							throw new AcpError(JSONRPC_INVALID_PARAMS, "cwd does not match the saved session directory");
						}
						const specs = validateMcpSpecs(parsed.mcpServers ?? [], cwd);
						const needsBroker = Object.keys(specs).length > 0 || hasPriorAcpMcpBinding(sessionPath);
						let entry: AcpSessionEntry;
						if (existing) {
							existing.broker?.close();
							existing.broker = null;
							if (needsBroker) {
								existing.broker = await createBroker(sessionPath, specs);
							}
							applyMcpContext(existing, needsBroker, true);
							entry = existing;
						} else {
							const broker = needsBroker ? await createBroker(sessionPath, specs) : null;
							let attached: AcpSessionEntry | null = null;
							try {
								attached = attach(cwd, sessionPath, broker);
								applyMcpContext(attached, needsBroker, true);
							} catch (error) {
								broker?.close();
								if (attached) sessions.delete(attached.id);
								throw error;
							}
							entry = attached;
						}
						if (stopping) {
							entry.broker?.close();
							entry.broker = null;
							sessions.delete(entry.id);
							return;
						}
						closedIds.delete(parsed.sessionId);
						if (method === "session/load") {
							const available = commands(entry);
							replayHistory(entry.session, (value) => update(parsed.sessionId, value));
							reply(id, buildLoadSessionResponse(config(entry)));
							update(entry.id, available);
						} else reply(id, buildResumeSessionResponse(config(entry)));
					} finally {
						inFlightLifecycle.delete(parsed.sessionId);
					}
					break;
				}
				case "session/list": {
					const parsed = parseListSessionsParams(params);
					if (parsed.cursor !== undefined || parsed.archived !== undefined) throw new AcpError(JSONRPC_INVALID_PARAMS, "Unsupported filter or cursor");
					const items = new Map(allSessions(options.homeDir).map((item) => [item.id, item]));
					for (const entry of sessions.values()) {
						const info = sessionInfo(entry.session.sessionDir);
						if (info) items.set(entry.id, info);
					}
					const cwd = parsed.cwd === undefined ? undefined : canonicalPath(resolve(options.cwd, parsed.cwd));
					reply(id, buildListSessionsResponse([...items.values()].filter((item) => cwd === undefined || canonicalPath(item.cwd) === cwd)
						.map((item) => ({ sessionId: item.id, cwd: resolve(item.cwd), title: item.title, updatedAt: new Date(item.updated * 1000).toISOString() }))));
					break;
				}
				case "session/close": {
					const { sessionId } = parseCloseSessionParams(params);
					const entry = sessions.get(sessionId);
					closedIds.add(sessionId);
					if (entry) {
						if (entry.active) {
							cancel(entry, "close");
							await entry.active.promise;
						}
						entry.broker?.close();
						entry.broker = null;
						sessions.delete(sessionId);
					}
					reply(id, buildCloseSessionResponse());
					break;
				}
				case "session/set_config_option": {
					const { sessionId, configId, value } = parseSetConfigOptionParams(params);
					const entry = get(sessionId);
					if (entry.active || inFlightLifecycle.has(sessionId)) throw new AcpError(JSONRPC_INVALID_REQUEST, "Session is busy");
					if (configId === "model" && typeof value === "string" && models(entry.session, options.homeDir).includes(value)) {
						if (entry.session.agent.cfg.model !== value) await entry.session.switchModel(value);
					} else if (configId === "thought_level") {
						const effort = efforts.find((item) => item === value);
						if (!effort) throw new AcpError(JSONRPC_INVALID_PARAMS, "Invalid effort");
						await entry.session.editSession((edit) => edit.setReasoningEffort(effort));
					} else throw new AcpError(JSONRPC_INVALID_PARAMS, "Unknown configId or value");
					reply(id, buildSetConfigOptionResponse(config(entry)));
					break;
				}
				case "session/prompt": {
					const parsed = parsePromptParams(params);
					const entry = get(parsed.sessionId);
					if (entry.active || inFlightLifecycle.has(parsed.sessionId)) throw new AcpError(JSONRPC_INVALID_REQUEST, "A prompt is already in progress for this session");
					await prompt(entry, id, parsed, capabilities);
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
		for (const entry of sessions.values()) cancel(entry, "close");
		lines.close();
		options.stdin.pause();
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		await new Promise<void>((done) => {
			lines.on("line", (line) => {
				if (stopping || !line.trim()) return;
				if (Buffer.byteLength(line, "utf8") > ACP_MCP_MAX_BYTES) {
					write(encodeJsonRpcError(null, JSONRPC_INVALID_REQUEST, "ACP message exceeds 16 MiB."));
					return;
				}
				const msg = parseJsonRpcMessage(line);
				switch (msg.kind) {
					case "error": write(encodeJsonRpcError(msg.id, msg.code, msg.message, msg.data)); break;
					case "request": {
						const task = request(msg);
						pending.add(task);
						void task.finally(() => pending.delete(task));
						break;
					}
					case "notification": {
						if (msg.invalidParams) break;
						if (msg.method === "session/cancel") {
							const parsed = parseCancelNotificationParams(msg.params);
							const entry = parsed && sessions.get(parsed.sessionId);
							if (entry) cancel(entry, "session_cancel");
						} else if (msg.method === "$/cancel_request") {
							const parsed = parseCancelRequestParams(msg.params);
							if (parsed) for (const entry of sessions.values()) {
								if (entry.active?.id === parsed.requestId) cancel(entry, "cancel_request");
							}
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
		for (const entry of sessions.values()) {
			entry.broker?.close();
			entry.broker = null;
		}
		sessions.clear();
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
	return 0;
}

function notFound(sessionId: string): AcpError {
	return new AcpError(ACP_RESOURCE_NOT_FOUND, "Session not found", { sessionId });
}

function canonicalPath(path: string): string {
	try { return realpathSync(path); } catch { return resolve(path); }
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

function savedSessionWorkdir(sessionDir: string): string | null {
	try {
		const cfg = readSessionConfig(sessionDir);
		if (typeof cfg["workdir"] === "string" && cfg["workdir"]) return cfg["workdir"];
	} catch { /* Fall back to session.json. */ }
	const info = sessionInfo(sessionDir);
	return info?.cwd ?? null;
}

function models(session: FreehandSession, homeDir: string): string[] {
	const cache = readModelsCache(homeDir)["models"];
	const configured = readSessionConfig(session.sessionDir)["model_options"];
	return [...new Set([session.agent.cfg.model, ...Object.keys(isJsonObject(configured) ? configured : {}),
		...Object.keys(isJsonObject(cache) ? cache : {})])];
}

function configOptions(session: FreehandSession, homeDir: string): JsonObject[] {
	return buildConfigOptions({
		currentModel: session.agent.cfg.model, currentEffort: session.agent.cfg.reasoning_effort,
		models: models(session, homeDir).map((id) => ({ id, name: id })),
		efforts: efforts.map((value) => ({ value, name: value })),
	});
}

const MAX_REPLAY_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REPLAY_TOOL_OUTPUT_CHARS = 20_000;

type ReplayTimelineEvent =
	| {
		readonly kind: "user";
		readonly text: string;
		readonly rawText: string;
		readonly ts: number | null;
		readonly queued: boolean;
		readonly contextOnly: boolean;
		readonly images: number;
		readonly imagesKnown: boolean;
		readonly imageStart: number;
		readonly inlineImages?: readonly InlineImageData[];
	}
	| { readonly kind: "assistant"; readonly text: string }
	| { readonly kind: "reasoning"; readonly text: string }
	| { readonly kind: "tool_start"; readonly callId: string; readonly name: string; readonly args: JsonObject }
	| { readonly kind: "tool_end"; readonly callId: string; readonly name: string; readonly args: JsonObject; readonly result: string }
	| { readonly kind: "interrupt" };

function clipReplayOutput(text: string): string {
	const trimmed = text.replace(/\n+$/, "");
	if (trimmed.length <= MAX_REPLAY_TOOL_OUTPUT_CHARS) return trimmed;
	const half = Math.floor(MAX_REPLAY_TOOL_OUTPUT_CHARS / 2);
	return `${trimmed.slice(0, half)}\n… ${trimmed.length - MAX_REPLAY_TOOL_OUTPUT_CHARS} characters …\n${trimmed.slice(-half)}`;
}

function formatReplayBashResult(sessionDir: string, event: JsonObject, command: string): string {
	const stored = safeReadBashOutput(sessionDir, event.output, command);
	const output = stored ? clipReplayOutput(stored) : "";
	let trailer = "";
	if (event.killed) {
		trailer = typeof event.duration_s === "number" ? `[killed after ${event.duration_s}s timeout]` : "[killed]";
	} else if (typeof event.exit_code === "number") {
		trailer = typeof event.duration_s === "number"
			? `[exit ${event.exit_code}, ${event.duration_s}s]`
			: `[exit ${event.exit_code}]`;
	}
	if (output && trailer) return `${output}\n${trailer}`;
	return output || trailer || "Completed";
}

function parseDataUrlImage(url: string): InlineImageData | null {
	const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
	if (!match?.[1] || !match[2]) return null;
	try {
		const bytes = Buffer.from(match[2], "base64");
		if (bytes.length === 0 || bytes.length > MAX_REPLAY_IMAGE_BYTES) return null;
		const mime = imageMime(bytes);
		if (!mime) return null;
		return { mimeType: mime, data: bytes.toString("base64") };
	} catch {
		return null;
	}
}

function effectiveReplayTranscriptItems(session: FreehandSession): readonly JsonObject[] {
	const disk = readTranscriptItems(session.sessionDir);
	return disk.length > 0 ? disk : session.agent.items;
}

function extractTranscriptToolOutputsByCallId(session: FreehandSession): Map<string, string> {
	const rawItems = effectiveReplayTranscriptItems(session);
	const outputs = new Map<string, string>();
	const record = (callId: unknown, output: unknown) => {
		if (typeof callId !== "string" || !callId || outputs.has(callId)) return;
		if (typeof output === "string") {
			outputs.set(callId, output);
		} else if (Array.isArray(output)) {
			const text = output
				.map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
				.filter(Boolean)
				.join("\n");
			if (text) outputs.set(callId, text);
		}
	};
	let normalized: readonly JsonObject[];
	try {
		normalized = convertTranscript(rawItems, session.agent.cfg.provider, "openai-responses");
	} catch {
		normalized = rawItems;
	}
	for (const item of normalized) {
		if (item["type"] === "function_call_output") {
			record(item["call_id"], item["output"]);
		}
	}
	for (const item of rawItems) {
		if (item["type"] === "function_call_output") {
			record(item["call_id"], item["output"]);
		} else if (item["role"] === "tool") {
			record(item["tool_call_id"], item["content"]);
		} else if (item["role"] === "user" && Array.isArray(item["content"])) {
			for (const block of item["content"]) {
				if (isJsonObject(block) && block["type"] === "tool_result") {
					record(block["tool_use_id"], block["content"]);
				}
			}
		} else if (item["role"] === "user" && Array.isArray(item["parts"])) {
			for (const part of item["parts"]) {
				if (isJsonObject(part) && isJsonObject(part["functionResponse"])) {
					const fr = part["functionResponse"];
					const resp = fr["response"];
					const text = isJsonObject(resp) && typeof resp["result"] === "string"
						? resp["result"]
						: typeof resp === "string"
							? resp
							: "";
					if (text) record(fr["id"], text);
				}
			}
		}
	}
	return outputs;
}

function readStoredReplayImage(sessionDir: string, name: string): InlineImageData | null {
	const data = readBoundedSessionFile(join(sessionDir, "images", name), MAX_REPLAY_IMAGE_BYTES + 1);
	if (!data || data.length === 0 || data.length > MAX_REPLAY_IMAGE_BYTES) return null;
	const mimeType = imageMime(data);
	if (!mimeType) return null;
	return { mimeType, data: data.toString("base64") };
}

function replayHistoryFromTranscript(session: FreehandSession): ReplayTimelineEvent[] {
	const rawItems = effectiveReplayTranscriptItems(session);
	let normalized: readonly JsonObject[];
	try {
		normalized = convertTranscript(rawItems, session.agent.cfg.provider, "openai-responses");
	} catch {
		normalized = rawItems;
	}
	const entries: ReplayTimelineEvent[] = [];
	const calls = new Map<string, { name: string; args: JsonObject }>();
	let imageCursor = 0;
	for (const item of normalized) {
		if (item["role"] === "user" || item["role"] === "assistant") {
			const content = item["content"];
			let rawText = "";
			const inlineImages: InlineImageData[] = [];
			if (typeof content === "string") {
				rawText = content;
			} else if (Array.isArray(content)) {
				for (const block of content) {
					if (!isJsonObject(block)) continue;
					if (typeof block["text"] === "string") rawText += block["text"];
					else if (block["type"] === "input_image" && typeof block["image_url"] === "string") {
						const parsed = parseDataUrlImage(block["image_url"]);
						if (parsed) inlineImages.push(parsed);
					}
				}
			}
			if (item["role"] === "user") {
				if (rawText.trimStart().startsWith("[harness]")) continue;
				const text = withoutContextPrefix(rawText).trim();
				if (!text && inlineImages.length === 0) continue;
				const imageStart = imageCursor;
				imageCursor += inlineImages.length;
				entries.push({
					kind: "user",
					text,
					rawText,
					ts: null,
					queued: false,
					contextOnly: false,
					images: inlineImages.length,
					imagesKnown: true,
					imageStart,
					inlineImages,
				});
			} else if (rawText) {
				entries.push({ kind: "assistant", text: rawText });
			}
		} else if (item["type"] === "function_call" && typeof item["call_id"] === "string" && typeof item["name"] === "string") {
			let args: unknown;
			try { args = JSON.parse(String(item["arguments"] ?? "{}")); } catch { args = {}; }
			const call = { name: item["name"], args: isJsonObject(args) ? args : {} };
			calls.set(item["call_id"], call);
			entries.push({ kind: "tool_start", callId: item["call_id"], ...call });
		} else if (item["type"] === "function_call_output" && typeof item["call_id"] === "string") {
			const call = calls.get(item["call_id"]);
			if (!call) continue;
			calls.delete(item["call_id"]);
			const rawOutput = typeof item["output"] === "string" ? item["output"] : "";
			entries.push({ kind: "tool_end", callId: item["call_id"], ...call, result: rawOutput || "Completed" });
		}
	}
	return entries;
}

function replayHistory(session: FreehandSession, emit: (value: JsonObject) => void): void {
	const entries: ReplayTimelineEvent[] = [];
	const userStartIndices: number[] = [];
	const calls = new Map<string, { name: string; args: JsonObject }>();
	let imageCursor = 0;
	let sawRewind = false;
	let syntheticCallSeq = 0;

	const rebuildOpenCalls = () => {
		calls.clear();
		for (const entry of entries) {
			if (entry.kind === "tool_start") {
				calls.set(entry.callId, { name: entry.name, args: entry.args });
			} else if (entry.kind === "tool_end") {
				calls.delete(entry.callId);
			} else if (entry.kind === "interrupt") {
				calls.clear();
			}
		}
	};

	forEachJournalEvent(join(session.agent.logDir, "journal.jsonl"), (event) => {
		if (event.kind === "rewind") {
			sawRewind = true;
			const users = typeof event.users === "number" && Number.isInteger(event.users) && event.users >= 0 ? event.users : 0;
			const cut = users < userStartIndices.length ? (userStartIndices[users] ?? entries.length) : entries.length;
			entries.length = cut;
			userStartIndices.length = Math.min(users, userStartIndices.length);
			rebuildOpenCalls();
		} else if (event.kind === "user") {
			const rawText = typeof event.text === "string" ? event.text : "";
			const contextOnly = Boolean(event.context_only);
			const queued = !contextOnly && Boolean(event.queued || event.steered);
			const imagesKnown = !contextOnly && typeof event.images === "number" && Number.isInteger(event.images) && event.images >= 0;
			const images = imagesKnown ? (event.images as number) : 0;
			const imageStart = imageCursor;
			if (!contextOnly && !queued) {
				imageCursor += images;
				userStartIndices.push(entries.length);
			}
			const text = contextOnly ? rawText : withoutContextPrefix(rawText).trim();
			entries.push({
				kind: "user",
				text,
				rawText,
				ts: typeof event.ts === "number" && Number.isFinite(event.ts) ? event.ts : null,
				queued,
				contextOnly,
				images,
				imagesKnown,
				imageStart,
			});
		} else if (event.kind === "assistant" && typeof event.text === "string" && event.text) {
			entries.push({ kind: "assistant", text: event.text });
		} else if (event.kind === "reasoning" && typeof event.text === "string" && event.text) {
			entries.push({ kind: "reasoning", text: event.text });
		} else if (event.kind === "tool_call" && typeof event.tool === "string") {
			const callId = typeof event.call_id === "string" && event.call_id ? event.call_id : `replay_call_${++syntheticCallSeq}`;
			let args: unknown;
			try { args = typeof event.args === "string" ? JSON.parse(event.args) : event.args; } catch { args = {}; }
			const call = { name: event.tool, args: isJsonObject(args) ? args : {} };
			calls.set(callId, call);
			entries.push({ kind: "tool_start", callId, ...call });
		} else if (event.kind === "tool_result" || event.kind === "tool_error") {
			let callId = typeof event.call_id === "string" && event.call_id ? event.call_id : undefined;
			let call = callId ? calls.get(callId) : undefined;
			if (!call && typeof event.tool === "string") {
				for (const [id, candidate] of calls) {
					if (candidate.name === event.tool) {
						callId = id;
						call = candidate;
						break;
					}
				}
			}
			if (!callId || !call) return;
			calls.delete(callId);
			let result: string;
			if (event.kind === "tool_error") {
				result = typeof event.error === "string" ? event.error : "Tool error";
			} else if (call.name === "bash") {
				const command = typeof call.args.command === "string" ? call.args.command : "";
				result = formatReplayBashResult(session.sessionDir, event, command);
			} else if (typeof event.error === "string") {
				result = event.error;
			} else if (typeof event.result === "string") {
				result = event.result;
			} else if (typeof event.output === "string") {
				result = event.output;
			} else {
				result = "Completed";
			}
			entries.push({ kind: "tool_end", callId, ...call, result });
		} else if (event.kind === "interrupt") {
			calls.clear();
			entries.push({ kind: "interrupt" });
		}
	});

	const finalEntries = entries.length === 0 && !sawRewind ? replayHistoryFromTranscript(session) : entries;
	const acceptedUsers = finalEntries.filter((entry): entry is Extract<ReplayTimelineEvent, { kind: "user" }> =>
		entry.kind === "user" && !entry.queued && !entry.contextOnly,
	);
	const resolvedPictures = resolveTimelinePictures(session.sessionDir, acceptedUsers);

	const allTimelineUsers: TimelineUserForInlineMatch[] = [];
	const timelineUserIndexByEntry = new Map<number, number>();
	let needsInlineFallback = false;
	let acceptedScan = 0;
	const closedCallIds = new Set<string>();
	let hasUnclosedToolStart = false;
	for (const entry of finalEntries) {
		if (entry.kind === "tool_end") closedCallIds.add(entry.callId);
	}
	for (let i = 0; i < finalEntries.length; i += 1) {
		const entry = finalEntries[i]!;
		if (entry.kind === "user") {
			timelineUserIndexByEntry.set(i, allTimelineUsers.length);
			allTimelineUsers.push({
				text: entry.text,
				rawText: entry.rawText,
				images: entry.images,
				imagesKnown: entry.imagesKnown,
				contextOnly: entry.contextOnly,
				queued: entry.queued,
			});
			if (!entry.contextOnly) {
				const storedCount = entry.queued ? 0 : (resolvedPictures[acceptedScan++]?.length ?? 0);
				if (storedCount === 0 && !entry.inlineImages?.length && (entry.images > 0 || entry.queued || !entry.imagesKnown)) {
					needsInlineFallback = true;
				}
			}
		} else if (entry.kind === "tool_start" && !closedCallIds.has(entry.callId)) {
			hasUnclosedToolStart = true;
		}
	}
	const inlineImagesByUser = needsInlineFallback
		? alignTranscriptInlineImages(effectiveReplayTranscriptItems(session), allTimelineUsers, MAX_REPLAY_IMAGE_BYTES)
		: [];
	const transcriptToolOutputs = hasUnclosedToolStart ? extractTranscriptToolOutputsByCallId(session) : new Map<string, string>();

	const translator = new AcpTurnTranslator({ terminalOutput: false, sessionCompaction: false, cwd: session.workdir });
	let acceptedIndex = 0;
	for (let i = 0; i < finalEntries.length; i += 1) {
		const entry = finalEntries[i]!;
		switch (entry.kind) {
			case "user": {
				if (entry.text) {
					emit({ sessionUpdate: "user_message_chunk", content: { type: "text", text: entry.text } });
				}
				if (!entry.contextOnly) {
					let emittedImages = 0;
					if (!entry.queued) {
						const turnIndex = acceptedIndex++;
						const picNames = resolvedPictures[turnIndex] ?? [];
						for (const name of picNames) {
							const img = readStoredReplayImage(session.sessionDir, name);
							if (img) {
								emit({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: img.mimeType, data: img.data } });
								emittedImages += 1;
							}
						}
					}
					if (emittedImages === 0) {
						const userIdx = timelineUserIndexByEntry.get(i);
						const fallback = entry.inlineImages?.length
							? entry.inlineImages
							: (userIdx !== undefined ? (inlineImagesByUser[userIdx] ?? []) : []);
						for (const img of fallback) {
							emit({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: img.mimeType, data: img.data } });
						}
					}
				}
				break;
			}
			case "assistant":
				emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: entry.text } });
				break;
			case "reasoning":
				emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: entry.text } });
				break;
			case "tool_start": {
				for (const value of translator.translate({ type: "tool_start", callId: entry.callId, name: entry.name, args: entry.args, outputPath: null })) emit(value);
				if (!closedCallIds.has(entry.callId)) {
					const backfilled = transcriptToolOutputs.get(entry.callId);
					if (backfilled !== undefined) {
						for (const value of translator.translate({ type: "tool_end", callId: entry.callId, name: entry.name, args: entry.args, result: backfilled })) emit(value);
					}
				}
				break;
			}
			case "tool_end":
				for (const value of translator.translate({ type: "tool_end", callId: entry.callId, name: entry.name, args: entry.args, result: entry.result })) emit(value);
				break;
			case "interrupt":
				for (const value of translator.closeOpenTools("failed", "Interrupted")) emit(value);
				break;
		}
	}
	for (const value of translator.closeOpenTools("failed", "Tool call did not complete.")) emit(value);
}

function watchOutput(path: string, emit: (chunk: string) => void) {
	const maxBytes = 20 * 1024;
	const decoder = new StringDecoder("utf8");
	let offset = 0;
	const read = () => {
		if (offset >= maxBytes) return;
		try {
			const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile()) return;
				const size = Math.min(stat.size - offset, maxBytes - offset);
				if (size <= 0) return;
				const buffer = Buffer.alloc(size);
				const count = readSync(fd, buffer, 0, size, offset);
				offset += count;
				const chunk = decoder.write(buffer.subarray(0, count));
				if (chunk) emit(chunk);
			} finally { closeSync(fd); }
		} catch { /* The tool may not have created the output file yet. */ }
	};
	const timer = setInterval(read, 120);
	return { stop(final: boolean) {
		clearInterval(timer);
		if (final) {
			read();
			const chunk = decoder.end();
			if (chunk) emit(chunk);
		}
	} };
}
