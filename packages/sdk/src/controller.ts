import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	Agent,
	CancelledError,
	freehandHome,
	isJsonObject,
	type AgentConfig,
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
	contextWindowForModel,
	createBashExecutor,
	createSession,
	exportSessionHtml,
	exportSessionMarkdown,
	folderTrust,
	forkSession,
	gatewayRoute,
	gatewaySetting,
	loadSettings,
	Snapshots,
	type SandboxConfig,
	type SandboxMode,
	type SnapshotCheckpoint,
	type SnapshotDiffResult,
} from "@freehand/host";

export type SessionEvent =
	| { readonly type: "text_delta"; readonly delta: string }
	| { readonly type: "reasoning_delta"; readonly delta: string }
	| { readonly type: "model_call"; readonly turn: number }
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
	| { readonly type: "delivered"; readonly text: string; readonly steered?: boolean; readonly images?: number }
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

export interface OpenSessionOptions {
	readonly cwd?: string;
	readonly sessionDir?: string;
	readonly interactive?: boolean;
	readonly overrides?: JsonObject;
	readonly sandbox?: SandboxConfig | SandboxMode;
	readonly homeDir?: string;
	readonly logToStderr?: boolean;
	readonly mcpCliCommand?: string;
	readonly providerFactory?: (name: ProviderName) => ModelProvider;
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
	private readonly firePostTurn: (status: string, summary: string) => Promise<void>;

	private constructor(params: {
		readonly sessionDir: string;
		readonly workdir: string;
		readonly homeDir: string;
		readonly sandboxMode: SandboxMode;
		readonly agent: Agent;
		readonly snapshots: Snapshots;
		readonly mcpCliCommand?: string;
		readonly firePostTurn: (status: string, summary: string) => Promise<void>;
	}) {
		this.sessionDir = params.sessionDir;
		this.workdir = params.workdir;
		this.homeDir = params.homeDir;
		this.sandboxMode = params.sandboxMode;
		this.agent = params.agent;
		this.snapshots = params.snapshots;
		this.mcpCliCommand = params.mcpCliCommand;
		this.firePostTurn = params.firePostTurn;
	}

	public static open(options?: OpenSessionOptions): FreehandSession {
		const homeDir = options?.homeDir ?? freehandHome();
		const interactive = options?.interactive ?? true;
		const cwd = resolve(options?.cwd ?? process.cwd());

		let sessionDir: string;
		let workdir: string;
		if (options?.sessionDir) {
			sessionDir = resolve(options.sessionDir);
			workdir = cwd;
		} else {
			const created = createSession({
				cwd,
				interactive,
				overrides: options?.overrides,
				homeDir,
			});
			sessionDir = created.dir;
			workdir = created.cwd;
		}

		const settings = loadSettings(homeDir);
		const configuredMode =
			settings["sandbox"] === "host" || settings["sandbox"] === "native" || settings["sandbox"] === "docker"
				? settings["sandbox"]
				: "native";
		const sandboxCfg: SandboxConfig =
			typeof options?.sandbox === "string"
				? { mode: options.sandbox, homeDir }
				: options?.sandbox
					? { ...options.sandbox, homeDir: options.sandbox.homeDir ?? homeDir }
					: { mode: configuredMode, homeDir };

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
		if (options?.overrides) {
			if (typeof options.overrides["model"] === "string") agent.cfg.model = options.overrides["model"];
			if (
				options.overrides["reasoning_effort"] === "none" ||
				options.overrides["reasoning_effort"] === "off" ||
				options.overrides["reasoning_effort"] === "low" ||
				options.overrides["reasoning_effort"] === "medium" ||
				options.overrides["reasoning_effort"] === "high" ||
				options.overrides["reasoning_effort"] === "xhigh" ||
				options.overrides["reasoning_effort"] === "max"
			) {
				agent.cfg.reasoning_effort = options.overrides["reasoning_effort"];
			}
			if (typeof options.overrides["max_turns"] === "number" || options.overrides["max_turns"] === null) {
				agent.cfg.max_turns = options.overrides["max_turns"];
			}
			if (typeof options.overrides["max_cost_usd"] === "number" || options.overrides["max_cost_usd"] === null) {
				agent.cfg.max_cost_usd = options.overrides["max_cost_usd"];
			}
		}

		const hooks = attachHooks(agent, sessionDir, workdir, homeDir);
		const snapshots = new Snapshots({ sessionDir, workdir, homeDir });

		return new FreehandSession({
			sessionDir,
			workdir,
			homeDir,
			sandboxMode: sandboxCfg.mode,
			agent,
			snapshots,
			mcpCliCommand: options?.mcpCliCommand,
			firePostTurn: hooks.firePostTurn,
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
		writeFileSync(msgPath, `${JSON.stringify(list, null, 1)}\n`, "utf8");
	}

	private prepareUserText(rawText: string): string {
		if (this.agent.items.length > 0) {
			return rawText;
		}
		let trusted = folderTrust(this.workdir, this.homeDir) === true;
		try {
			const diskCfg: unknown = JSON.parse(readFileSync(join(this.sessionDir, "config.json"), "utf8"));
			if (isJsonObject(diskCfg) && typeof diskCfg["project_instructions"] === "boolean") {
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
		const queue = new AsyncEventQueue<SessionEvent>();
		const prevObserver = this.agent.observer;
		this.agent.observer = (ev: ObserverEvent) => {
			prevObserver?.(ev);
			const mapped = mapObserverEvent(ev);
			if (mapped) queue.push(mapped);
		};

		this.recordMessageTimestamp(text);
		const fullText = this.prepareUserText(text);
		const cp = this.snapshots.checkpointAsync(text);
		this.agent.toolsGate = cp.gate;

		let runErr: unknown = null;
		const runPromise = (async () => {
			let result: TurnResult | null = null;
			try {
				result = await this.agent.submit(fullText, images);
				queue.push({ type: "turn_result", result });
			} catch (err) {
				if (err instanceof CancelledError) {
					this.agent.interrupted();
					result = { status: "error", summary: "interrupted by the user" };
					queue.push({ type: "turn_result", result });
				} else {
					runErr = err;
				}
			} finally {
				this.agent.toolsGate = null;
				this.agent.observer = prevObserver;
				try {
					const commit = await cp.commitPromise;
					if (commit) {
						await this.snapshots.finishTurn(commit);
					}
				} catch {
					// Snapshot errors never drop a completed turn.
				}
				if (result) {
					await this.firePostTurn(result.status, result.summary);
				}
				queue.close();
			}
		})();

		for await (const ev of queue.iterate()) {
			yield ev;
		}
		await runPromise;
		if (runErr) {
			throw runErr;
		}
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

	public queueFollowUp(text: string, images: readonly ResponseImagePart[] = []): void {
		this.agent.queueMessage(text, images);
	}

	public cancel(): void {
		this.agent.cancel();
	}

	public addSharedShellOutput(command: string, output: string): void {
		this.agent.addUserContext(`$ ${command}\n${output}`);
	}

	public async undo(): Promise<{
		readonly checkpoint: SnapshotCheckpoint;
		readonly changes: ReadonlyArray<readonly [string, string]>;
	} | null> {
		return await this.snapshots.undo({ requireEnd: true });
	}

	public async diff(pathSpec?: string): Promise<SnapshotDiffResult | null> {
		const entries = this.snapshots.entries();
		const first = entries[0];
		if (!first) return null;
		return await this.snapshots.diff(first.commit, { pathSpec });
	}

	public switchModel(
		model: string,
		options?: { readonly provider?: ProviderName; readonly reasoningEffort?: ReasoningEffort },
	): void {
		const settings = loadSettings(this.homeDir);
		const gw = options?.provider ? null : gatewaySetting(settings);
		const routed = gw ? gatewayRoute(model, gw) : null;
		const nextProvider: ProviderName =
			options?.provider ??
			(routed && typeof routed["provider"] === "string"
				? (routed["provider"] as ProviderName)
				: this.agent.cfg.provider);
		const extra: Partial<AgentConfig> = {
			context_window: contextWindowForModel(model, this.homeDir),
			...(options?.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
			...(routed && typeof routed["api_base"] === "string" ? { api_base: routed["api_base"] } : {}),
			...(routed && typeof routed["api_key_env"] === "string" ? { api_key_env: routed["api_key_env"] } : {}),
		};
		this.agent.switchApi(model, nextProvider, extra);
		const cfgFile = join(this.sessionDir, "config.json");
		writeFileSync(cfgFile, `${JSON.stringify(this.agent.cfg, null, 1)}\n`, "utf8");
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
