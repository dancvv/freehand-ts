import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { TurnObservation } from "./observation.js";
import {
	Agent,
	CancelledError,
	SessionBusyError,
	freehandHome,
	getProvider,
	isJsonObject,
	isProviderName,
	parseAgentConfig,
	type JsonObject,
	type ModelProvider,
	type ObserverEvent,
	type ProviderName,
	type ReasoningEffort,
	type ResponseImagePart,
	type TurnResult,
	type ViewedImageDimension,
} from "@freehand/core";
import {
	attachHooks,
	buildContextBlock,
	modelChanges,
	createBashExecutor,
	createSession,
	exportSessionHtml,
	exportSessionMarkdown,
	folderTrust,
	forkSession,
	gatewayRoute,
	gatewaySetting,
	sessionSandboxConfig,
	readSessionConfig,
	resumeConfig,
	Snapshots,
	writeSessionConfig,
	type SandboxConfig,
	type SandboxMode,
	type SessionSurface,
	type SnapshotCheckpoint,
	type SnapshotDiffResult,
} from "@freehand/host";

export type SessionEvent =
	| { readonly type: "text_delta"; readonly delta: string }
	| { readonly type: "reasoning_delta"; readonly delta: string }
	| { readonly type: "model_call"; readonly turn: number }
	| { readonly type: "assistant_part"; readonly text: string }
	| {
			readonly type: "tool_start";
			readonly name: string;
			readonly args: JsonObject;
			readonly outputPath: string | null;
	  }
	| {
			readonly type: "tool_end";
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
	| { readonly type: "compaction_start"; readonly tokensBefore: number; readonly reason: "threshold" | "overflow" }
	| {
			readonly type: "compaction";
			readonly tokensBefore: number;
			readonly estimatedTokensAfter: number;
			readonly oldItems: number;
			readonly newItems: number;
			readonly archive: string;
			readonly reason: "threshold" | "overflow";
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

type ModelSwitchOptions = { readonly provider?: ProviderName; readonly reasoningEffort?: ReasoningEffort };

export interface SessionEdit {
	setProjectInstructions(enabled: boolean): void;
	switchModel(model: string, options?: ModelSwitchOptions): void;
	setReasoningEffort(effort: ReasoningEffort): void;
	addSharedShellOutput(command: string, output: string, exitCode?: number): void;
}

type SessionTurn =
	| { readonly kind: "submit"; readonly text: string; readonly images: readonly ResponseImagePart[] }
	| { readonly kind: "retry"; readonly failureId: string };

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
			return { type: "tool_start", name: ev.name, args: ev.args, outputPath: ev.outputPath };
		case "tool_end":
			return { type: "tool_end", name: ev.name, args: ev.args, result: ev.result };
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
	private busy = false;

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
		agent.start();
		if (options?.sessionDir && agent.cfg.workdir) {
			workdir = resolve(agent.cfg.workdir);
		}
		if (options?.sessionDir && options.overrides) {
			agent.cfg = resumeConfig(agent.cfg, options.overrides);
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

	private recordMessageTimestamp(text: string): void {
		const msgPath = join(this.sessionDir, "messages.json");
		let list: JsonObject[] = [];
		if (existsSync(msgPath)) {
			try {
				const raw: unknown = JSON.parse(readFileSync(msgPath, "utf8"));
				if (Array.isArray(raw)) list = raw.filter(isJsonObject);
			} catch {
				list = [];
			}
		}
		list.push({ time: Date.now() / 1000, text: text.slice(0, 500) });
		const pending = `${msgPath}.${randomUUID()}.tmp`;
		writeFileSync(pending, `${JSON.stringify(list, null, 1)}\n`, "utf8");
		renameSync(pending, msgPath);
	}

	private prepareUserText(rawText: string): string {
		if (this.agent.items.length > 0) {
			return rawText;
		}
		let trusted = folderTrust(this.workdir, this.homeDir) === true;
		try {
			const diskCfg = readSessionConfig(this.sessionDir);
			if (typeof diskCfg["project_instructions"] === "boolean") {
				trusted = diskCfg["project_instructions"];
			}
		} catch {}
		const ctx = buildContextBlock(this.workdir, {
			project: trusted,
			homeDir: this.homeDir,
			mcpCliCommand: this.mcpCliCommand,
		});
		return `${ctx}${rawText}`;
	}

	public async *submitStream(
		text: string,
		images: readonly ResponseImagePart[] = [],
	): AsyncIterable<SessionEvent> {
		yield* this.streamTurn({ kind: "submit", text, images });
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
		const prevObserver = this.agent.observer;
		this.agent.observer = (ev: ObserverEvent) => {
			prevObserver?.(ev);
			const mapped = mapObserverEvent(ev);
			if (mapped) emit(mapped);
		};

		let checkpoint: ReturnType<Snapshots["checkpointAsync"]> | null = null;
		let bashStarted = false;
		let runErr: unknown = null;
		const runPromise = (async () => {
			let result: TurnResult | null = null;
			try {
				const hooks = {
					onAccepted: () => {
						observation = TurnObservation.start(this.sessionDir, this.homeDir);
						if (turn.kind === "submit") this.recordMessageTimestamp(turn.text);
						const before = this.snapshots.checkpointAsync(turn.kind === "submit" ? turn.text : "Retry reply");
						checkpoint = before;
						this.agent.toolsGate = before.gate;
						this.agent.onBashStart = () => { bashStarted = true; };
					},
					onSettled: async (result: TurnResult | null) => {
						try {
							const commit = await checkpoint?.commitPromise;
							if (commit) {
								if (bashStarted || result?.status === "replied" || result?.status === "done") {
									await this.snapshots.finishTurn(commit, bashStarted);
								} else {
									await this.snapshots.discardCheckpoint(commit);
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
						prepare: (text) => this.prepareUserText(text),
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
			return await this.agent.editSession(() => change({
				setProjectInstructions: (enabled) => {
					this.updateConfig({ project_instructions: enabled });
				},
				switchModel: (model, options) => this.applyModelSwitch(model, options),
				setReasoningEffort: (effort) => {
					this.updateConfig({ reasoning_effort: effort });
					this.agent.cfg.reasoning_effort = effort;
				},
				addSharedShellOutput: (command, output, exitCode = 0) => {
					this.agent.addUserContext(`I ran this command myself:\n$ ${command}\n${output.trimEnd()}\n[exit ${exitCode}]`);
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
		this.agent.queueMessage(text, images, id);
	}

	public cancel(): void {
		this.agent.cancel();
	}

	public async addSharedShellOutput(command: string, output: string, exitCode = 0): Promise<void> {
		await this.editSession((edit) => edit.addSharedShellOutput(command, output, exitCode));
	}

	public async undo(): Promise<{
		readonly checkpoint: SnapshotCheckpoint;
		readonly changes: ReadonlyArray<readonly [string, string]>;
	} | null> {
		return await this.editSession(() => this.snapshots.undo({ requireEnd: true }));
	}

	public async undoTurn(commit: string) {
		return await this.editSession(() => this.snapshots.undo({ requireEnd: true, expectedTurn: commit }));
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
		const changes: JsonObject = {
			...(changingProvider ? {
				api_base: provider.defaultApiBase,
				api_key_env: provider.defaultApiKeyEnv,
				auth: "auto",
				request_extra: null,
				accounts: null,
			} : {}),
			...route,
			model,
			provider: nextProvider,
			...modelChanges(saved, model, this.homeDir),
			...(options?.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
			...(options?.provider ? { gateway: null } : {}),
		};
		const next = parseAgentConfig({ ...this.agent.cfg, ...changes });
		if (changingProvider && !next.api_base) {
			throw new Error(`Provide an API base for ${nextProvider} in a new session or use a configured gateway.`);
		}
		if (changingProvider) this.agent.switchApi(model, nextProvider, next);
		else this.agent.cfg = next;
		writeSessionConfig(this.sessionDir, { ...saved, ...changes });
	}

	public fork(): string {
		return forkSession(this.sessionDir, { homeDir: this.homeDir });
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
			costUsd: m.cost_usd,
			costKnown: m.cost_known,
		};
	}
}
