import { appendFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	appendAcceptedMessageRecord,
	appendPendingHarnessNote,
	askedMessages,
	consumePendingHarnessNotes,
	executeBranchSession,
	executeRewindSession,
	formatFileListing,
	HistoryActionError,
	previewRewindSession,
	storeSessionImageParts,
	TryAgainSendError,
	updateRecordedMessageCommit,
	type AskedMessage,
	type BranchResult,
	type HistorySelectionOptions,
	type RecordedMessageHandle,
	type RewindMode,
	type RewindOptions,
	type RewindPreview,
	type RewindResult,
} from "./history-actions.js";
import { TurnObservation } from "./observation.js";
export {
	askedMessages,
	computeCutPoint,
	extractInlineImagesFromUserItem,
	HistoryActionError,
	isRewindMode,
	listStoredImages,
	normalizeUserSelectionText,
	readMessageRecords,
	readStoredPicture,
	readStoredPictures,
	readTranscriptSha,
	stripLeadingContext,
	TryAgainSendError,
	userItemText,
	type AskedMessage,
	type BranchResult,
	type HistoryActionErrorCode,
	type HistorySelectionOptions,
	type MessageRecord,
	type RewindMode,
	type RewindOptions,
	type RewindPreview,
	type RewindResult,
	type StoredPicture,
} from "./history-actions.js";
import {
	Agent,
	CancelledError,
	DEFAULT_CONFIG,
	SessionBusyError,
	freehandHome,
	getProvider,
	isJsonObject,
	isProviderName,
	normalizePersistedCost,
	parseAgentConfig,
	type CompactionReason,
	type JsonObject,
	type JsonValue,
	type ModelProvider,
	type ObserverEvent,
	type ProviderName,
	type ReasoningEffort,
	type ResponseImagePart,
	type TurnResult,
	type ViewedImageDimension,
} from "@freehandts/core";
import {
	attachHooks,
	buildContextBlock,
	modelChanges,
	createBashExecutor,
	createSession,
	effortsText,
	exportSessionHtml,
	exportSessionMarkdown,
	fitEffort,
	forkSession,
	gatewayRoute,
	gatewaySetting,
	modelEfforts,
	normalizeEffortInput,
	sessionSandboxConfig,
	readSessionConfig,
	resumeConfig,
	SnapshotConflict,
	SnapshotError,
	Snapshots,
	writeSessionConfig,
	type OverwrittenBackup,
	type SandboxConfig,
	type SandboxMode,
	type SessionSurface,
	type SnapshotCheckpoint,
	type SnapshotDiffResult,
	type SnapshotRestorePreview,
} from "@freehandts/host";

export type SessionEvent =
	| { readonly type: "text_delta"; readonly delta: string }
	| { readonly type: "reasoning_delta"; readonly delta: string }
	| { readonly type: "model_call"; readonly turn: number }
	| { readonly type: "assistant_part"; readonly text: string }
	| {
			readonly type: "tool_start";
			readonly callId?: string;
			readonly name: string;
			readonly args: JsonObject;
			readonly outputPath: string | null;
	  }
	| {
			readonly type: "tool_end";
			readonly callId?: string;
			readonly name: string;
			readonly args: JsonObject;
			readonly result: string;
	  }
	| {
			readonly type: "context_edit";
			readonly when: "before the call" | "mid-turn" | "between turns";
			readonly before: number;
			readonly after: number;
			readonly bytesBefore: number;
			readonly bytesAfter: number;
			readonly tokensBefore: number | null;
			readonly tokensAfterEst: number | null;
			readonly imagesBefore: number;
			readonly imagesAfter: number;
			readonly viewed: readonly ViewedImageDimension[] | null;
	  }
	| {
			readonly type: "retry";
			readonly reason: string;
			readonly status: number | null;
			readonly waitS: number;
			readonly attempt: number;
			readonly maxRetries: number | null;
			readonly layer: "request" | "stream" | "connection" | "empty";
			readonly detail: string;
	  }
	| { readonly type: "transport_fallback"; readonly message: string; readonly detail: string }
	| { readonly type: "delivered"; readonly text: string; readonly id?: string; readonly steered?: boolean; readonly images?: number }
	| { readonly type: "compaction_start"; readonly tokensBefore: number; readonly reason: CompactionReason }
	| {
			readonly type: "compaction";
			readonly tokensBefore: number;
			readonly estimatedTokensAfter: number;
			readonly oldItems: number;
			readonly newItems: number;
			readonly archive: string;
			readonly reason: CompactionReason;
	  }
	| { readonly type: "compaction_failed"; readonly error: string }
	| { readonly type: "turn_result"; readonly result: TurnResult };

export type DiffScope = { readonly kind: "latest" | "session" | "worktree" } | { readonly kind: "turn"; readonly commit: string };

export interface OpenSessionOptions {
	readonly surface?: SessionSurface;
	readonly cwd?: string;
	readonly sessionDir?: string;
	readonly interactive?: boolean;
	readonly overrides?: JsonObject;
	readonly sandbox?: SandboxConfig | SandboxMode;
	readonly homeDir?: string;
	readonly logToStderr?: boolean;
	readonly mcpCliCommand?: string;
	readonly providerFactory?: (name: ProviderName) => ModelProvider;
	readonly hooks?: boolean;
	readonly notifySessionStart?: boolean;
}

export type ModelSwitchOptions = { readonly provider?: ProviderName; readonly reasoningEffort?: ReasoningEffort };

export interface SessionEdit {
	setProjectInstructions(enabled: boolean): void;
	switchModel(model: string, options?: ModelSwitchOptions): void;
	setReasoningEffort(effort: ReasoningEffort): void;
	addSharedShellOutput(command: string, output: string, exitCode?: number, options?: { readonly stopped?: boolean }): void;
}

type SessionTurn =
	| { readonly kind: "submit"; readonly text: string; readonly images: readonly ResponseImagePart[]; readonly onAccepted?: () => void }
	| { readonly kind: "retry"; readonly failureId: string };

export interface UndoOptions {
	readonly requireEnd?: boolean;
	readonly expectedTurn?: string;
	readonly force?: boolean;
	readonly expectedPreviewToken?: string;
}

export interface UndoResult {
	readonly checkpoint: SnapshotCheckpoint;
	readonly changes: ReadonlyArray<readonly [string, string]>;
	readonly overwritten: readonly string[];
}

export interface PutBackResult {
	readonly files: ReadonlyArray<{ readonly status: string; readonly path: string }>;
}

export interface SessionStatusSnapshot {
	readonly sessionId: string;
	readonly sessionDir: string;
	readonly workdir: string;
	readonly provider: ProviderName;
	readonly model: string;
	readonly reasoningEffort: ReasoningEffort;
	readonly sandboxMode: SandboxMode;
	readonly turn: number;
	readonly status: string;
	readonly inputTokens: number;
	readonly cachedTokens: number;
	readonly outputTokens: number;
	readonly lastContextTokens: number;
	readonly contextWindow: number | null;
	readonly costUsd: number;
	readonly costKnown: boolean;
}

class AsyncEventQueue<T> {
	private readonly items: Array<T | null> = [];
	private readonly waiters: Array<(item: T | null) => void> = [];

	public push(item: T): void {
		const waiter = this.waiters.shift();
		if (waiter) waiter(item);
		else this.items.push(item);
	}

	public close(): void {
		const waiter = this.waiters.shift();
		if (waiter) waiter(null);
		else this.items.push(null);
	}

	public async *iterate(): AsyncIterable<T> {
		while (true) {
			const next =
				this.items.length > 0
					? (this.items.shift() ?? null)
					: await new Promise<T | null>((resolve) => {
							this.waiters.push(resolve);
						});
			if (next === null) break;
			yield next;
		}
	}
}

/** Upstream control.py:519: image-only messages send "(see the image)". */
function normalizeImageOnlyText(text: string, images: readonly ResponseImagePart[]): string {
	return !text.trim() && images.length > 0 ? "(see the image)" : text;
}

/** Upstream control.py:817-820: share user shell output, appending "\n[stopped]" when interrupted. */
export function formatSharedShellOutput(
	command: string,
	output: string,
	exitCode = 0,
	options?: { readonly stopped?: boolean },
): string {
	const body = options?.stopped || exitCode < 0 ? `${output}\n[stopped]` : output;
	return `I ran this command myself:\n$ ${command}\n${body.trimEnd()}\n[exit ${exitCode}]`;
}

/** Upstream ui.py:1175-1184 (`said_item`), plus native Gemini contents format. */
export function saidItem(provider: ProviderName, text: string): JsonObject | null {
	switch (provider) {
		case "openai-responses":
			return { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
		case "openai-chat":
		case "copilot":
			return { role: "assistant", content: text };
		case "anthropic":
			return { role: "assistant", content: [{ type: "text", text }] };
		case "gemini":
			return { role: "model", parts: [{ text }] };
		default: {
			const _exhaustive: never = provider;
			return _exhaustive;
		}
	}
}

function mapObserverEvent(ev: ObserverEvent): SessionEvent | null {
	switch (ev.kind) {
		case "log":
			return null;
		case "stream":
			if (ev.event.kind === "response.output_text.delta") {
				return { type: "text_delta", delta: ev.event.delta };
			}
			if (ev.event.kind === "response.reasoning_summary_text.delta") {
				return { type: "reasoning_delta", delta: ev.event.delta };
			}
			return null;
		case "model_call":
			return { type: "model_call", turn: ev.turn };
		case "assistant_part":
			return { type: "assistant_part", text: ev.text };
		case "tool_start":
			return { type: "tool_start", name: ev.name, args: ev.args, outputPath: ev.outputPath, ...(ev.callId ? { callId: ev.callId } : {}) };
		case "tool_end":
			return { type: "tool_end", name: ev.name, args: ev.args, result: ev.result, ...(ev.callId ? { callId: ev.callId } : {}) };
		case "transcript_edit":
			return {
				type: "context_edit",
				when: ev.when,
				before: ev.before,
				after: ev.after,
				bytesBefore: ev.bytesBefore,
				bytesAfter: ev.bytesAfter,
				tokensBefore: ev.tokensBefore,
				tokensAfterEst: ev.tokensAfterEst,
				imagesBefore: ev.imagesBefore,
				imagesAfter: ev.imagesAfter,
				viewed: ev.viewed,
			};
		case "retry":
			return {
				type: "retry",
				reason: ev.reason,
				status: ev.status,
				waitS: ev.waitS,
				attempt: ev.attempt,
				maxRetries: ev.maxRetries,
				layer: ev.layer,
				detail: ev.detail,
			};
		case "transport_fallback":
			return { type: "transport_fallback", message: ev.message, detail: ev.detail };
		case "delivered":
			return {
				type: "delivered",
				text: ev.text,
				...(ev.id === undefined ? {} : { id: ev.id }),
				...(ev.steered !== undefined ? { steered: ev.steered } : {}),
				...(ev.images !== undefined ? { images: ev.images } : {}),
			};
		case "compaction_start":
			return { type: "compaction_start", tokensBefore: ev.tokensBefore, reason: ev.reason };
		case "compaction":
			return {
				type: "compaction",
				tokensBefore: ev.tokensBefore,
				estimatedTokensAfter: ev.estimatedTokensAfter,
				oldItems: ev.oldItems,
				newItems: ev.newItems,
				archive: ev.archive,
				reason: ev.reason,
			};
		case "compaction_failed":
			return { type: "compaction_failed", error: ev.error };
	}
}

export class FreehandSession {
	public readonly sessionDir: string;
	public readonly workdir: string;
	public readonly homeDir: string;
	public readonly sandboxMode: SandboxMode;
	public readonly agent: Agent;
	public readonly snapshots: Snapshots;

	private readonly mcpCliCommand: string | undefined;
	private readonly hooks: ReturnType<typeof attachHooks> | null;
	private mcpNames: readonly string[] | null = null;
	private mcpRefreshNote: string | null = null;
	private busy = false;
	private turnRunning = false;
	private pendingBoundaryWrite: Promise<void> = Promise.resolve();

	private constructor(params: {
		readonly sessionDir: string;
		readonly workdir: string;
		readonly homeDir: string;
		readonly sandboxMode: SandboxMode;
		readonly agent: Agent;
		readonly snapshots: Snapshots;
		readonly mcpCliCommand?: string;
		readonly hooks: ReturnType<typeof attachHooks> | null;
	}) {
		this.sessionDir = params.sessionDir;
		this.workdir = params.workdir;
		this.homeDir = params.homeDir;
		this.sandboxMode = params.sandboxMode;
		this.agent = params.agent;
		this.snapshots = params.snapshots;
		this.mcpCliCommand = params.mcpCliCommand;
		this.hooks = params.hooks;
	}

	public static open(options?: OpenSessionOptions): FreehandSession {
		const homeDir = options?.homeDir ?? freehandHome();
		const surface = options?.surface ?? (options?.interactive === false ? "headless" : "tui");
		const interactive = surface !== "headless";
		const cwd = resolve(options?.cwd ?? process.cwd());

		let sessionDir: string;
		let workdir: string;
		if (options?.sessionDir) {
			sessionDir = resolve(options.sessionDir);
			workdir = cwd;
		} else {
			const created = createSession({
				cwd,
				surface,
				sandbox: options?.sandbox,
				overrides: options?.overrides,
				homeDir,
			});
			sessionDir = created.dir;
			workdir = created.cwd;
		}

		const saved = sessionSandboxConfig(sessionDir, homeDir);
		const override = options?.sessionDir ? options.sandbox : undefined;
		const sandboxCfg: SandboxConfig = !override ? saved : typeof override === "string"
			? { ...saved, mode: override }
			: { ...saved, ...override, homeDir: override.homeDir ?? homeDir };

		const executor = createBashExecutor(sandboxCfg);
		const agent = new Agent({
			sessionDir,
			homeDir,
			bashExecutor: executor,
			logToStderr: options?.logToStderr ?? false,
			steerable: interactive,
			...(options?.providerFactory ? { providerFactory: options.providerFactory } : {}),
		});
		const resumed = agent.start();
		// Upstream control.py:205 fallback for pre-existing sessions without meta.context_sent.
		if (typeof agent.meta.context_sent !== "boolean") {
			agent.meta.context_sent = resumed && agent.items.length > 0;
		}
		if (options?.sessionDir && agent.cfg.workdir) {
			workdir = resolve(agent.cfg.workdir);
		}
		if (options?.sessionDir) {
			if (options.overrides) {
				agent.cfg = resumeConfig(agent.cfg, options.overrides, homeDir);
			} else {
				const offered = modelEfforts(
					{ provider: agent.cfg.provider, api_base: agent.cfg.api_base, model: agent.cfg.model },
					agent.cfg.model,
					homeDir,
				);
				agent.cfg.reasoning_effort = fitEffort(agent.cfg.reasoning_effort, offered);
			}
		}

		const hooks = options?.hooks === false ? null :
			attachHooks(agent, sessionDir, workdir, homeDir, options?.notifySessionStart);
		const snapshotDir = sandboxCfg.mode === "host" ? workdir : sandboxCfg.boundWorkdir ?? workdir;
		const snapshots = new Snapshots({ sessionDir, workdir: snapshotDir, homeDir });

		return new FreehandSession({
			sessionDir,
			workdir,
			homeDir,
			sandboxMode: sandboxCfg.mode,
			agent,
			snapshots,
			mcpCliCommand: options?.mcpCliCommand,
			hooks,
		});
	}

	public isFresh(): boolean {
		return this.agent.meta.context_sent !== true;
	}

	public setMcpContext(options: { readonly names?: readonly string[] | null; readonly refreshNote?: string | null }): void {
		if (options.names !== undefined) this.mcpNames = options.names;
		if (options.refreshNote !== undefined) this.mcpRefreshNote = options.refreshNote;
	}

	private prepareUserText(rawText: string): { readonly text: string; readonly sentContext: boolean } {
		if (this.agent.meta.context_sent === true) {
			const refresh = this.mcpRefreshNote;
			this.mcpRefreshNote = null;
			return { text: refresh ? `${refresh}\n\n${rawText}` : rawText, sentContext: false };
		}
		// Upstream control.py:676-679: missing project_instructions defaults to trusted (is not False).
		let trusted = true;
		try {
			const diskCfg = readSessionConfig(this.sessionDir);
			trusted = diskCfg["project_instructions"] !== false;
		} catch {}
		const ctx = buildContextBlock(this.workdir, {
			project: trusted,
			homeDir: this.homeDir,
			mcpCliCommand: this.mcpCliCommand,
			...(this.mcpNames !== null ? { mcpNames: this.mcpNames } : {}),
			sandbox: { ...sessionSandboxConfig(this.sessionDir, this.homeDir), mode: this.sandboxMode },
		});
		this.mcpRefreshNote = null;
		this.agent.meta.context_sent = true;
		this.agent.meta.context_item = this.agent.items.length + (this.agent.notes.length > 0 ? 1 : 0);
		this.agent.saveMeta();
		return { text: `${ctx}${rawText}`, sentContext: true };
	}

	public async *submitStream(
		text: string,
		images: readonly ResponseImagePart[] = [],
		options?: { readonly onAccepted?: () => void },
	): AsyncIterable<SessionEvent> {
		yield* this.streamTurn({
			kind: "submit",
			text: normalizeImageOnlyText(text, images),
			images,
			...(options?.onAccepted ? { onAccepted: options.onAccepted } : {}),
		});
	}

	public async *retryReplyStream(failureId: string): AsyncIterable<SessionEvent> {
		yield* this.streamTurn({ kind: "retry", failureId });
	}

	private async *streamTurn(turn: SessionTurn): AsyncIterable<SessionEvent> {
		this.requireIdle();
		this.busy = true;
		try {
			yield* this.runTurn(turn);
		} finally {
			this.turnRunning = false;
			this.busy = false;
		}
	}

	private async *runTurn(turn: SessionTurn): AsyncIterable<SessionEvent> {
		const queue = new AsyncEventQueue<SessionEvent>();
		let observation: TurnObservation | undefined;
		const emit = (event: SessionEvent) => {
			queue.push(event);
			observation?.publish(event);
		};
		// Upstream control.py:420-465,683-694: track streamed reply text for the current call.
		let said = "";
		let saidAt = -1;
		const prevObserver = this.agent.observer;
		this.agent.observer = (ev: ObserverEvent) => {
			if (ev.kind === "model_call") {
				said = "";
				saidAt = this.agent.items.length;
			} else if (ev.kind === "stream" && ev.event.kind === "response.output_text.delta") {
				said += ev.event.delta;
			} else if (ev.kind === "retry" || ev.kind === "transport_fallback") {
				said = "";
			}
			prevObserver?.(ev);
			const mapped = mapObserverEvent(ev);
			if (mapped) emit(mapped);
		};

		let checkpoint: ReturnType<Snapshots["checkpointAsync"]> | null = null;
		let bashStarted = false;
		let sentContextThisTurn = false;
		let runErr: unknown = null;
		let acceptedItemsBefore = 0;
		let acceptedTime = 0;
		let recordedHandle: RecordedMessageHandle | null = null;
		const runPromise = (async () => {
			let result: TurnResult | null = null;
			try {
				await this.pendingBoundaryWrite;
				const hooks = {
					onAccepted: () => {
						this.turnRunning = true;
						observation = TurnObservation.start(this.sessionDir, this.homeDir);
						if (turn.kind === "submit") {
							if (sentContextThisTurn) {
								const actualIndex = this.agent.items.length - 1;
								if (this.agent.meta.context_item !== actualIndex) {
									this.agent.meta.context_item = actualIndex;
									this.agent.saveMeta();
								}
							}
							const pictures = storeSessionImageParts(this.sessionDir, turn.images);
							recordedHandle = appendAcceptedMessageRecord(this.sessionDir, {
								items: acceptedItemsBefore,
								commit: null,
								text: turn.text,
								time: acceptedTime || Date.now() / 1000,
								pictures,
							});
						}
						const before = this.snapshots.checkpointAsync(turn.kind === "submit" ? turn.text : "Retry reply");
						checkpoint = before;
						if (recordedHandle) {
							const handle = recordedHandle;
							this.pendingBoundaryWrite = this.pendingBoundaryWrite
								.then(async () => {
									const commit = await before.commitPromise;
									if (commit) updateRecordedMessageCommit(this.sessionDir, handle, commit);
								})
								.catch(() => {});
						}
						this.agent.toolsGate = before.gate;
						this.agent.onBashStart = () => { bashStarted = true; };
						this.agent.interruptedReply = () => {
							const cut = this.agent.items.length === saidAt ? said.trim() : "";
							said = "";
							const item = cut ? saidItem(this.agent.cfg.provider, cut) : null;
							return item ? { text: cut, item } : null;
						};
						if (turn.kind === "submit") turn.onAccepted?.();
					},
					onSettled: async (result: TurnResult | null) => {
						this.turnRunning = false;
						try {
							const commit = await checkpoint?.commitPromise;
							await this.pendingBoundaryWrite;
							if (commit) {
								if (bashStarted || result?.status === "replied" || result?.status === "done") {
									await this.snapshots.finishTurn(commit, bashStarted);
									if (recordedHandle) updateRecordedMessageCommit(this.sessionDir, recordedHandle, commit);
								} else {
									await this.snapshots.discardCheckpoint(commit);
									if (recordedHandle) updateRecordedMessageCommit(this.sessionDir, recordedHandle, null);
								}
							}
						} catch {
							// A snapshot failure must not replace the turn result.
						}
					},
				};
				result = turn.kind === "retry"
					? await this.agent.retryFailedRequest(turn.failureId, hooks)
					: await this.agent.submit(turn.text, turn.images, true, {
						...hooks,
						prepare: (text) => {
							acceptedItemsBefore = this.agent.items.length;
							acceptedTime = Date.now() / 1000;
							consumePendingHarnessNotes(this.sessionDir, this.agent.notes);
							const prepared = this.prepareUserText(text);
							sentContextThisTurn = prepared.sentContext;
							return prepared.text;
						},
					});
				emit({ type: "turn_result", result });
			} catch (err) {
				if (err instanceof CancelledError) {
					result = { status: "error", summary: "interrupted by the user" };
					emit({ type: "turn_result", result });
				} else {
					runErr = err;
				}
			} finally {
				this.agent.toolsGate = null;
				this.agent.onBashStart = null;
				this.agent.interruptedReply = null;
				this.agent.observer = prevObserver;
				observation?.close(result === null);
				try {
					if (result) await this.hooks?.firePostTurn(result.status, result.summary);
				} catch (error) {
					runErr = error;
				} finally {
					queue.close();
				}
			}
		})();

		try {
			yield* queue.iterate();
		} finally {
			await runPromise;
		}
		if (runErr) {
			throw runErr;
		}
	}

	private requireIdle(): void {
		if (this.busy) throw new SessionBusyError("This session is already running a turn or updating its state.");
	}

	public notifySessionStart(): void {
		this.hooks?.notifySessionStart();
	}

	public async editSession<T>(change: (edit: SessionEdit) => T | Promise<T>): Promise<T> {
		this.requireIdle();
		this.busy = true;
		try {
			return await this.agent.editSession((addContext) => change({
				setProjectInstructions: (enabled) => {
					this.updateConfig({ project_instructions: enabled });
				},
				switchModel: (model, options) => this.applyModelSwitch(model, options),
				setReasoningEffort: (effort) => {
					const savedCfg = readSessionConfig(this.sessionDir);
					const offered = modelEfforts(
						{ ...savedCfg, provider: this.agent.cfg.provider, api_base: this.agent.cfg.api_base, model: this.agent.cfg.model },
						this.agent.cfg.model,
						this.homeDir,
					);
					if (offered.length === 0) {
						throw new Error(`The reasoning effort of ${this.agent.cfg.model} cannot be set.`);
					}
					const normalized = normalizeEffortInput(effort, offered);
					if (!normalized || !offered.includes(normalized)) {
						throw new Error(`${this.agent.cfg.model} takes the effort ${effortsText(offered)}.`);
					}
					this.updateConfig({ reasoning_effort: normalized });
					this.agent.cfg.reasoning_effort = normalized;
				},
				addSharedShellOutput: (command, output, exitCode = 0, options) => {
					addContext(formatSharedShellOutput(command, output, exitCode, options));
				},
			}));
		} finally {
			this.busy = false;
		}
	}

	private updateConfig(changes: JsonObject): void {
		writeSessionConfig(this.sessionDir, { ...readSessionConfig(this.sessionDir), ...changes });
	}

	public async setProjectInstructions(enabled: boolean): Promise<void> {
		await this.editSession((edit) => edit.setProjectInstructions(enabled));
	}

	public async submit(text: string, images: readonly ResponseImagePart[] = []): Promise<TurnResult> {
		let lastResult: TurnResult = { status: "error", summary: "turn produced no result" };
		for await (const ev of this.submitStream(text, images)) {
			if (ev.type === "turn_result") {
				lastResult = ev.result;
			}
		}
		return lastResult;
	}

	public steer(text: string): void {
		this.agent.queueMessage(text);
	}

	public queueFollowUp(text: string, images: readonly ResponseImagePart[] = [], id?: string): void {
		this.agent.queueMessage(normalizeImageOnlyText(text, images), images, id);
	}

	public cancel(): void {
		this.agent.cancel();
	}

	public async addSharedShellOutput(
		command: string,
		output: string,
		exitCode = 0,
		options?: { readonly stopped?: boolean },
	): Promise<void> {
		// Upstream control.py:821-825: deliver via queueMessage while a turn is running.
		if (this.turnRunning) {
			this.agent.queueMessage(formatSharedShellOutput(command, output, exitCode, options));
			return;
		}
		try {
			await this.editSession((edit) => edit.addSharedShellOutput(command, output, exitCode, options));
		} catch (error) {
			if (error instanceof SessionBusyError) {
				throw new SessionBusyError(`Command output was not shared while the session is busy. ${error.message}`);
			}
			throw error;
		}
	}

	private async runUndo(options: UndoOptions): Promise<UndoResult | null> {
		return await this.editSession(async () => {
			const undone = await this.snapshots.undo(options);
			if (undone && undone.changes.length > 0) {
				// Upstream control.py:864-867 (undo) and 886-889 (revert_files).
				const note =
					`[harness] the user undid the file changes made since their message ` +
					`“${undone.checkpoint.label}”; these files are back to their earlier state: ${formatFileListing(undone.changes)}.`;
				this.agent.notes.push(note);
				appendPendingHarnessNote(this.sessionDir, note);
			}
			return undone;
		});
	}

	public overwrittenBackup(): OverwrittenBackup | null {
		return this.snapshots.overwritten;
	}

	public async undoPreview(options?: {
		readonly requireEnd?: boolean;
		readonly expectedTurn?: string;
	}): Promise<SnapshotRestorePreview | null> {
		await this.pendingBoundaryWrite;
		return await this.editSession(async () =>
			await this.snapshots.previewUndo({
				requireEnd: options?.requireEnd ?? true,
				...(options?.expectedTurn !== undefined ? { expectedTurn: options.expectedTurn } : {}),
			}),
		);
	}

	public async undo(options?: {
		readonly requireEnd?: boolean;
		readonly force?: boolean;
		readonly expectedPreviewToken?: string;
	}): Promise<UndoResult | null> {
		return await this.runUndo({
			requireEnd: options?.requireEnd ?? true,
			...(options?.force !== undefined ? { force: options.force } : {}),
			...(options?.expectedPreviewToken !== undefined ? { expectedPreviewToken: options.expectedPreviewToken } : {}),
		});
	}

	public async undoTurn(
		commit: string,
		options?: { readonly force?: boolean; readonly expectedPreviewToken?: string },
	): Promise<UndoResult | null> {
		return await this.runUndo({
			requireEnd: true,
			expectedTurn: commit,
			...(options?.force !== undefined ? { force: options.force } : {}),
			...(options?.expectedPreviewToken !== undefined ? { expectedPreviewToken: options.expectedPreviewToken } : {}),
		});
	}

	public async putBack(): Promise<PutBackResult> {
		await this.pendingBoundaryWrite;
		return await this.editSession(async () => {
			if (!this.snapshots.overwritten) {
				throw new HistoryActionError("There are no overwritten changes to put back.", "no_overwritten_changes");
			}
			let done: ReadonlyArray<readonly [string, string]>;
			try {
				done = await this.snapshots.putBack();
			} catch (error) {
				if (error instanceof SnapshotConflict) {
					throw new HistoryActionError(error.message, "snapshot_conflict", error.paths);
				}
				if (error instanceof SnapshotError) {
					throw new HistoryActionError(`The files could not be restored: ${error.message}`, "snapshot_error");
				}
				throw error;
			}
			if (done.length > 0) {
				const note = `[harness] the user put back their own changes to these files: ${formatFileListing(done)}.`;
				this.agent.notes.push(note);
				appendPendingHarnessNote(this.sessionDir, note);
			}
			return { files: done.map(([status, path]) => ({ status, path })) };
		});
	}

	public async diff(pathSpec?: string): Promise<SnapshotDiffResult | null> {
		return await this.diffScope({ kind: "latest" }, pathSpec);
	}

	public async diffScope(scope: DiffScope, pathSpec?: string): Promise<SnapshotDiffResult | null> {
		const entries = this.snapshots.entries();
		if (scope.kind === "worktree") return await this.snapshots.worktreeDiff(pathSpec);
		if (scope.kind === "turn") {
			const entry = entries.find(e => e.commit === scope.commit);
			return entry?.end ? await this.snapshots.diff(entry.commit, { toRef: entry.end, pathSpec }) : null;
		}
		const from = scope.kind === "session" ? entries[0] : entries.at(-1);
		return from ? await this.snapshots.diff(from.commit, { pathSpec }) : null;
	}

	public async switchModel(model: string, options?: ModelSwitchOptions): Promise<void> {
		await this.editSession((edit) => edit.switchModel(model, options));
	}

	private applyModelSwitch(model: string, options?: ModelSwitchOptions): void {
		const saved = readSessionConfig(this.sessionDir);
		const gateway = options?.provider ? null : gatewaySetting(saved);
		const route = gateway ? gatewayRoute(model, gateway) : {};
		const routedProvider = route["provider"];
		const nextProvider = options?.provider ??
			(isProviderName(routedProvider) ? routedProvider : this.agent.cfg.provider);
		const changingProvider = nextProvider !== this.agent.cfg.provider;
		const provider = getProvider(nextProvider);
		const explicitProviderSwitch = Boolean(options?.provider) && changingProvider;
		const targetApiBase =
			typeof route["api_base"] === "string" && route["api_base"]
				? route["api_base"]
				: changingProvider
					? provider.defaultApiBase
					: (typeof saved["api_base"] === "string" && saved["api_base"] ? saved["api_base"] : this.agent.cfg.api_base);
		const modelChangesBase: JsonObject = explicitProviderSwitch
			? {
				provider: nextProvider,
				api_base: targetApiBase,
				reasoning_effort: this.agent.cfg.reasoning_effort,
			}
			: {
				...saved,
				...route,
				provider: nextProvider,
				api_base: targetApiBase,
				reasoning_effort: this.agent.cfg.reasoning_effort,
			};
		const modelPatch = modelChanges(modelChangesBase, model, this.homeDir);
		let validatedEffort: ReasoningEffort | undefined;
		if (options?.reasoningEffort !== undefined) {
			const offered = modelEfforts({ provider: nextProvider, api_base: targetApiBase, model }, model, this.homeDir);
			if (offered.length === 0) {
				throw new Error(`The reasoning effort of ${model} cannot be set.`);
			}
			const normalized = normalizeEffortInput(options.reasoningEffort, offered);
			if (!normalized || !offered.includes(normalized)) {
				throw new Error(`${model} takes the effort ${effortsText(offered)}.`);
			}
			validatedEffort = normalized;
		}
		const changes: Record<string, JsonValue | undefined> = {
			...(changingProvider ? {
				api_base: provider.defaultApiBase,
				api_key_env: provider.defaultApiKeyEnv,
				auth: "auto",
				request_extra: null,
				service_tier: null,
				accounts: null,
			} : {}),
			...route,
			model,
			provider: nextProvider,
			...modelPatch,
			...(changingProvider && nextProvider !== "openai-responses" ? { service_tier: null } : {}),
			...(explicitProviderSwitch ? {
				image_max_bytes: DEFAULT_CONFIG.image_max_bytes,
				model_options: null,
				model_defaults: {
					reasoning_effort: validatedEffort ?? this.agent.cfg.reasoning_effort,
					context_window: null,
					max_output_tokens: null,
					request_extra: null,
					service_tier: null,
				},
			} : {}),
			...(validatedEffort !== undefined ? { reasoning_effort: validatedEffort } : {}),
			...(options?.provider ? { gateway: null } : {}),
		};
		const next = parseAgentConfig({ ...this.agent.cfg, ...changes });
		if (changingProvider && !next.api_base) {
			throw new Error(`Provide an API base for ${nextProvider} in a new session or use a configured gateway.`);
		}
		if (validatedEffort === undefined) {
			const offered = modelEfforts({ provider: next.provider, api_base: next.api_base, model: next.model }, next.model, this.homeDir);
			const fitted = fitEffort(next.reasoning_effort, offered);
			if (fitted !== next.reasoning_effort) {
				next.reasoning_effort = fitted;
				changes["reasoning_effort"] = fitted;
			}
		}
		if (changingProvider) this.agent.switchApi(model, nextProvider, next);
		else this.agent.cfg = next;
		const persisted: Record<string, JsonValue | undefined> = { ...saved, ...changes };
		if (explicitProviderSwitch) {
			delete persisted["model_options"];
			delete persisted["image_max_bytes"];
			if (nextProvider !== "openai-responses") delete persisted["service_tier"];
		}
		writeSessionConfig(this.sessionDir, persisted);
	}

	public fork(): string {
		return forkSession(this.sessionDir, { homeDir: this.homeDir });
	}

	public askedMessages(): readonly AskedMessage[] {
		return askedMessages(this.sessionDir);
	}

	public async rewindPreview(n: number, options?: HistorySelectionOptions): Promise<RewindPreview> {
		await this.pendingBoundaryWrite;
		return await this.editSession(async () =>
			await previewRewindSession({
				sessionDir: this.sessionDir,
				agent: this.agent,
				snapshots: this.snapshots,
				n,
				options,
			}),
		);
	}

	public async rewind(n: number, what: RewindMode, options?: RewindOptions): Promise<RewindResult> {
		await this.pendingBoundaryWrite;
		return await this.editSession(async () =>
			await executeRewindSession({
				sessionDir: this.sessionDir,
				agent: this.agent,
				snapshots: this.snapshots,
				n,
				what,
				options,
			}),
		);
	}

	public async branch(n: number, options?: HistorySelectionOptions): Promise<BranchResult> {
		await this.pendingBoundaryWrite;
		return await this.editSession(() =>
			executeBranchSession({
				sessionDir: this.sessionDir,
				homeDir: this.homeDir,
				agent: this.agent,
				n,
				options,
			}),
		);
	}

	public async rewindForTryAgain(n?: number, options?: HistorySelectionOptions): Promise<RewindResult> {
		await this.pendingBoundaryWrite;
		return await this.editSession(async () => {
			const targetN = n ?? askedMessages(this.sessionDir).length - 1;
			return await executeRewindSession({
				sessionDir: this.sessionDir,
				agent: this.agent,
				snapshots: this.snapshots,
				n: targetN,
				what: "conversation",
				options,
				verifyPicturesBeforeMutating: true,
			});
		});
	}

	public async *tryAgainStream(
		n?: number,
		options?: HistorySelectionOptions,
	): AsyncIterable<SessionEvent> {
		const rewound = await this.rewindForTryAgain(n, options);
		const imageParts = rewound.pictures.map((pic) => pic.part);
		try {
			yield* this.submitStream(rewound.text, imageParts);
		} catch (error) {
			throw new TryAgainSendError(rewound, error);
		}
	}

	public async tryAgain(
		n?: number,
		options?: HistorySelectionOptions,
	): Promise<{ readonly rewound: RewindResult; readonly result: TurnResult }> {
		const rewound = await this.rewindForTryAgain(n, options);
		const imageParts = rewound.pictures.map((pic) => pic.part);
		try {
			const result = await this.submit(rewound.text, imageParts);
			return { rewound, result };
		} catch (error) {
			throw new TryAgainSendError(rewound, error);
		}
	}

	public exportMarkdown(): string {
		return exportSessionMarkdown(this.sessionDir);
	}

	public exportHtml(): string {
		return exportSessionHtml(this.sessionDir);
	}

	public appendLog(line: string): void {
		appendFileSync(join(this.agent.logDir, "harness.log"), `${line}\n`, "utf8");
	}

	public statusSnapshot(): SessionStatusSnapshot {
		const m = this.agent.meta;
		const { costUsd, costKnown } = normalizePersistedCost(m);
		return {
			sessionId: basename(this.sessionDir),
			sessionDir: this.sessionDir,
			workdir: this.workdir,
			provider: this.agent.cfg.provider,
			model: this.agent.cfg.model,
			reasoningEffort: this.agent.cfg.reasoning_effort,
			sandboxMode: this.sandboxMode,
			turn: m.turn,
			status: m.status,
			inputTokens: m.input_tokens,
			cachedTokens: m.cached_tokens,
			outputTokens: m.output_tokens,
			lastContextTokens: m.last_context_tokens,
			contextWindow: this.agent.cfg.context_window,
			costUsd,
			costKnown,
		};
	}
}
