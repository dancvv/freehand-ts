import { emptyContent, messageFor, type ComposerContent, type ComposerDraft } from "./composer-types.js";
import { atomicWrite, attachedImages, content as parseContent, readDraft, recoverDraft, saveDraft, storeImage } from "./composer-store.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { freehandHome, isJsonObject, parseAgentConfig, readFailedRequest, type JsonObject, type SessionId } from "@freehand/core";
import { configuredSandboxMode, createSession, folderTrust, readSessionConfig, readSettings, sessionInfo, sessionSandboxMode, sessionsRootDir, setFolderTrust } from "@freehand/host";
import { FreehandSession, type SessionEdit, type SessionEvent } from "@freehand/sdk";
import { installedResumeCommand, type InstalledCli } from "./handoff.js";
import { liveOwner, readHistory } from "./history.js";
import { desktopSessionId, projectPath, sessionPath } from "./paths.js";
import { parseSettingsChange, readDesktopSettings, requireBash, requireCredentials, saveDefaults, saveKey } from "./settings.js";
import type { DesktopUpdate, Entry, FollowUp, HistoryPreview, Meter, Settings, Update, Workspace } from "./protocol.js";

const externalDraftNotice = "This session is already running in another Freehand process. Your message is saved as a draft.";

type LiveUpdate = Exclude<Update, { kind: "settled" }>;

type TurnRequest = { readonly kind: "submit"; readonly text: string; readonly content: ComposerContent } |
	{ readonly kind: "retry"; readonly failureId: string };

interface LiveTurn {
	readonly id: SessionId;
	readonly session: FreehandSession;
	readonly entries: Entry[];
	readonly queued: FollowUp[];
	startingFollowUp: FollowUp | undefined;
	readonly attemptIndices: number[];
	phase: string;
	deltaIndex: number | null;
	toolIndex: number | null;
	stopping: boolean;
	accepting: boolean;
	result: "pending" | "failure" | "finished";
}

export class DesktopWorkspace {
	private readonly home = resolve(freehandHome());
	private readonly root = sessionsRootDir(this.home);
	private project: string | null = null;
	private selected: SessionId | null = null;
	private running: LiveTurn | null = null;
	private readonly drafts = new Map<SessionId, FollowUp[]>();
	private readonly sessionErrors = new Map<SessionId, string>();
	private readonly snapshotFailures = new Map<SessionId, string>();
	private readonly activated = new Set<SessionId>();
	private editing = false;
	private revision = 0;

	public constructor(
		private readonly stateFile: string,
		private readonly send: (event: DesktopUpdate) => void = () => {},
	) {
		// Decide the first-install default before a trust or credential action writes the first config.
		if (!existsSync(join(this.home, "config.json"))) configuredSandboxMode(this.home);
		try {
			const saved: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
			if (isJsonObject(saved)) {
				if (Array.isArray(saved["drafts"])) {
					for (const item of saved["drafts"]) {
						if (!isJsonObject(item) || typeof item["id"] !== "string" || typeof item["text"] !== "string") continue;
						try {
							const id = desktopSessionId(item["sessionId"]);
							const list = this.drafts.get(id) ?? [];
							list.push({ id: item["id"], text: item["text"], state: "draft", content: item["content"] ? parseContent(item["content"]) : undefined });
							this.drafts.set(id, list);
						} catch { /* Other saved drafts can still be restored. */ }
					}
				}
				if (typeof saved["project"] === "string") this.project = projectPath(saved["project"]);
				if (saved["selected"]) {
					const id = desktopSessionId(saved["selected"]);
					sessionPath(this.root, id);
					this.selected = id;
				}
			}
		} catch {
			// Window state is optional. The session files remain the source of truth.
		}
	}

	public view(): Workspace {
		const live = this.running;
		const result: Workspace["session"] = live ? {
			title: sessionInfo(live.session.sessionDir)?.title || "New session",
			meter: meterFor(live.session),
			elapsedSeconds: live.session.agent.meta.elapsed_s ?? 0,
			entries: live.entries,
		} : this.selected ? this.readSession(this.selected) : null;
		const history = result?.entries ?? [];
		if (this.selected && this.sessionErrors.get(this.selected) === externalDraftNotice && this.externalWork(this.selected).owner === null) {
			this.sessionErrors.delete(this.selected);
		}
		const failure = this.selected ? this.sessionErrors.get(this.selected) : undefined;
		const finalEntry = history.at(-1);
		const appendFailure = failure !== undefined && (finalEntry?.kind !== "failure" || finalEntry.text !== failure);
		return {
			revision: this.revision,
			project: this.project,
			projectTrust: this.project === null ? null : this.trustFor(this.project),
			recent: this.recent(),
			running: live ? { phase: live.phase, deltaIndex: live.deltaIndex, attemptIndices: live.attemptIndices, stopping: live.stopping } : null,
			followUps: this.selected ? this.followUps(this.selected) : [],
			session: result ? {
				...result,
				...(this.selected ? this.composerDraft(this.selected) : {}),
				entries: appendFailure ? [...history, { kind: "failure", text: failure }] : history,
				retryFailureId: live || appendFailure || finalEntry?.kind !== "failure" ? undefined : result.retryFailureId,
			} : null,
		};
	}

	public setProject(path: string | null): Workspace {
		this.requireIdle();
		this.select(path === null ? null : projectPath(path), null);
		return this.view();
	}

	public trustFor(path: string): boolean | null {
		return folderTrust(path, this.home);
	}

	public externalWork(value: unknown) {
		const directory = sessionPath(this.root, this.requireSelected(value));
		const owner = liveOwner(directory);
		return { directory, homeDir: this.home, owner: owner === process.pid ? null : owner };
	}

	public workbenchSession(value: unknown) {
		const id = this.requireSelected(value);
		const info = sessionInfo(sessionPath(this.root, id));
		if (!info) throw new Error("This session is unavailable.");
		return {
			workdir: info.cwd,
			busy: this.busy || this.externalWork(id).owner !== null,
			snapshotFailure: this.running?.id === id ? this.running.session.snapshots.disabledReason : this.snapshotFailures.get(id) ?? null,
			open: () => this.open(id),
			undoTurn: (commit: string) => this.edit(async () => { await this.open(this.requireSelected(id)).undoTurn(commit); }),
		};
	}

	public currentProject(): string | null {
		return this.project;
	}

	public projectForPreview(value: unknown): string {
		const id = desktopSessionId(value);
		if (id !== this.selected) throw new Error("Open this session before previewing a file.");
		const project = sessionInfo(sessionPath(this.root, id))?.project;
		if (!project) throw new Error("This session has no project folder.");
		return project;
	}

	public async applyTrust(path: string, trusted: boolean, selectProject: boolean): Promise<Workspace> {
		return await this.edit(async () => {
			const cwd = projectPath(path);
			await setFolderTrust(cwd, trusted, this.home);
			if (selectProject && cwd !== this.project) this.select(cwd, null);
			if (cwd === this.project && this.selected) {
				await this.editSession(this.selected, (session, edit) => {
					if (session.workdir === cwd && session.agent.items.length === 0) {
						edit.setProjectInstructions(trusted);
					}
				});
			}
			return this.view();
		});
	}

	public settings(): Settings {
		return readDesktopSettings(this.home, this.selected ? readSessionConfig(sessionPath(this.root, this.selected)) : null);
	}

	public async saveSettings(value: unknown): Promise<Workspace> {
		const change = parseSettingsChange(value);
		return await this.edit(async () => {
			if (change.scope === "defaults") {
				await saveDefaults(this.home, change);
			} else {
				if (!this.selected) throw new Error("Open a session first.");
				await this.editSession(this.selected, async (session, edit) => {
					if (change.model !== session.agent.cfg.model) edit.switchModel(change.model);
					await saveKey(this.home, readSessionConfig(session.sessionDir), change.apiKey);
				});
			}
			return this.view();
		});
	}

	public newSession(): Workspace {
		this.requireIdle();
		readSettings(this.home);
		requireBash(this.home);
		const cwd = this.project === null ? null : projectPath(this.project);
		const { id } = createSession({ cwd, surface: "graphical", sandbox: configuredSandboxMode(this.home), homeDir: this.home });
		this.select(cwd, id);
		return this.view();
	}

	public openSession(value: unknown): Workspace {
		this.requireIdle();
		const id = desktopSessionId(value);
		this.readSession(id);
		this.select(this.project, id);
		return this.view();
	}

	public resumeCommand(installation?: InstalledCli): string {
		if (!this.selected) throw new Error("Open a session first.");
		if (installation) return installedResumeCommand(installation, this.home, this.selected);
		return `freehand --resume ${this.selected}`;
	}

	public previewSession(value: unknown): HistoryPreview {
		const id = desktopSessionId(value);
		const { title, entries } = this.readSession(id);
		return { title, entries };
	}

	private readSession(id: SessionId): NonNullable<Workspace["session"]> {
		const directory = sessionPath(this.root, id);
		const info = sessionInfo(directory);
		if (!info) throw new Error("This session could not be read.");
		const raw = readSessionConfig(directory);
		const config = parseAgentConfig(raw);
		let items: JsonObject[] = [];
		try {
			const transcript: unknown = JSON.parse(readFileSync(join(directory, "transcript.json"), "utf8"));
			if (isJsonObject(transcript) && Array.isArray(transcript["items"])) {
				items = transcript["items"].filter(isJsonObject);
			}
		} catch {
			// The journal can still be read when no transcript snapshot is available.
		}
		const number = (name: string) => {
			const value = info.meta[name];
			return typeof value === "number" ? value : 0;
		};
		return {
			title: info.title || "New session",
			entries: readHistory({ directory, items, provider: config.provider, checkInterrupted: true }),
			retryFailureId: readFailedRequest(info.meta)?.id,
			elapsedSeconds: number("elapsed_s"),
			meter: {
				sessionId: id,
				workdir: typeof raw["workdir"] === "string" && raw["workdir"] ? resolve(raw["workdir"]) : info.cwd,
				provider: config.provider,
				model: config.model,
				reasoningEffort: config.reasoning_effort,
				sandboxMode: sessionSandboxMode(directory, this.home),
				turn: number("turn"),
				status: typeof info.meta["status"] === "string" ? info.meta["status"] : "idle",
				inputTokens: number("input_tokens"),
				cachedTokens: number("cached_tokens"),
				outputTokens: number("output_tokens"),
				lastContextTokens: number("last_context_tokens"),
				contextWindow: config.context_window,
				costUsd: number("cost_usd"),
				costKnown: info.meta["cost_known"] !== false,
			},
		};
	}

	private composerDraft(id: SessionId): Pick<NonNullable<Workspace["session"]>, "draft" | "draftError"> {
		try { return { draft: readDraft(sessionPath(this.root, id), this.home) }; }
		catch (error) { return { draftError: `Unable to read the saved draft. ${errorMessage(error)}` }; }
	}

	public recoverDraft(value: unknown): Promise<ComposerDraft> {
		return recoverDraft(sessionPath(this.root, this.requireSelected(value)), this.home);
	}

	public saveDraft(value: unknown) {
		if (!isJsonObject(value)) throw new Error("Invalid draft.");
		return saveDraft(sessionPath(this.root, this.requireSelected(value["sessionId"])), value["version"], value["content"], this.home);
	}

	public addImage(value: unknown) {
		if (!value || typeof value !== "object" || !("sessionId" in value) || !("bytes" in value) || !("name" in value)) throw new Error("Invalid attachment.");
		return storeImage(sessionPath(this.root, this.requireSelected(value.sessionId)), value.name, value.bytes, this.home);
	}

	public submit(value: unknown): void {
		this.requireIdle();
		if (!this.selected) throw new Error("Start a session before sending a message.");
		const id = isJsonObject(value) ? this.requireSelected(value["sessionId"]) : this.selected;
		const content = isJsonObject(value) ? parseContent(value["content"]) : { ...emptyContent, text: messageText(value) };
		const request = submitRequest(content);
		if ((isJsonObject(value) && value["draftOnly"] === true) || this.externalWork(id).owner !== null) {
			const earlier = this.drafts.get(id) ?? [];
			this.drafts.set(id, [...earlier, { id: randomUUID(), text: request.text, content, state: "draft" }]);
			try { this.saveState(this.project, this.selected); }
			catch (error) { this.drafts.set(id, earlier); throw error; }
			this.sessionErrors.set(id, externalDraftNotice);
			this.revision++;
			this.send({ revision: this.revision, change: { kind: "settled", view: this.view(), error: null, stopped: false } });
			return;
		}
		this.start(id, this.open(id), request);
	}

	public retryReply(value: unknown): void {
		this.requireIdle();
		if (!isJsonObject(value) || typeof value["failureId"] !== "string" || value["failureId"].length > 80) {
			throw new Error("Choose a failed reply to retry.");
		}
		const id = this.requireSelected(value["sessionId"]);
		if (this.externalWork(id).owner !== null) throw new Error("Wait for the external turn to finish before retrying.");
		this.start(id, this.open(id), { kind: "retry", failureId: value["failureId"] });
	}

	public steer(value: unknown): void {
		if (!isJsonObject(value)) throw new Error("Choose the running session before adding a message.");
		const id = this.requireSelected(value["sessionId"]);
		const content = value["content"] ? parseContent(value["content"]) : { ...emptyContent, text: messageText(value["text"]) };
		const { text } = submitRequest(content);
		const turn = this.running;
		if (!turn || turn.id !== id || turn.stopping || !turn.accepting) {
			throw new Error("This turn has ended or is stopping. Your message is still in the composer.");
		}
		const next = value["nextTurn"] === true;
		const images = attachedImages(turn.session.sessionDir, content.images, this.home);
		const pending: FollowUp = { id: randomUUID(), text, content, state: next ? "next" : "queued" };
		turn.queued.push(pending);
		try { this.saveState(this.project, this.selected); }
		catch (error) { turn.queued.pop(); throw error; }
		if (!next) turn.session.queueFollowUp(text, images, pending.id);
		this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
	}

	public async restoreDraft(value: unknown): Promise<ComposerDraft> {
		if (!isJsonObject(value) || typeof value["id"] !== "string") throw new Error("Choose a message to restore.");
		const id = this.requireSelected(value["sessionId"]);
		const directory = sessionPath(this.root, id);
		const key = value["id"];
		const turn = this.running;
		const queued = turn?.queued.find((item) => item.id === key);
		if (turn && queued) {
			if (queued.state !== "next" && !turn.session.agent.unqueueMessage(queued.text, queued.id)) throw new Error("This message is already being delivered.");
			turn.queued.splice(turn.queued.indexOf(queued), 1);
			this.drafts.set(id, [...(this.drafts.get(id) ?? []), { ...queued, state: "draft" }]);
			this.saveState(this.project, this.selected);
			this.publish(turn, { kind: "follow-ups", items: this.followUps(id) });
		}
		const source = this.drafts.get(id)?.find((item) => item.id === key);
		if (!source) throw new Error("That draft is unavailable.");
		const old = readDraft(directory, this.home);
		const body = source.content ?? { ...emptyContent, text: source.text };
		const merged = {
			text: [body.text, old.text].filter(Boolean).join("\n\n"),
			images: [...body.images, ...old.images],
			comments: [...body.comments, ...old.comments],
		};
		const saved = await saveDraft(directory, value["version"], merged, this.home);
		if (saved.kind === "conflict") throw new Error("Another window saved this draft. Refresh the session before restoring the message.");
		this.drafts.set(id, (this.drafts.get(id) ?? []).filter((item) => item.id !== key));
		this.saveState(this.project, this.selected);
		this.send({ revision: ++this.revision, change: { kind: "follow-ups", items: this.followUps(id) } });
		return { ...merged, version: saved.version };
	}

	private start(id: SessionId, session: FreehandSession, request: TurnRequest, queued: FollowUp[] = [], startingFollowUp?: FollowUp): void {
		projectPath(session.workdir);
		requireBash(this.home, session.sandboxMode);
		requireCredentials(readSessionConfig(session.sessionDir), this.home);
		this.sessionErrors.delete(id);
		const turn: LiveTurn = {
			id, session, entries: sessionHistory(session), phase: "Starting turn", queued, startingFollowUp, attemptIndices: [],
			deltaIndex: null, toolIndex: null, stopping: false, accepting: true, result: "pending",
		};
		this.running = turn;
		void this.run(turn, request).then((error) => this.settle(turn, error, request));
	}

	private requireSelected(value: unknown): SessionId {
		const id = desktopSessionId(value);
		if (id !== this.selected) throw new Error("The selected session changed. Select it again to continue.");
		return id;
	}

	private followUps(id: SessionId): FollowUp[] {
		return [...(this.running?.id === id ? this.running.queued : []), ...(this.drafts.get(id) ?? [])];
	}

	public stop(): void {
		if (!this.running) return;
		this.running.stopping = true;
		this.publish(this.running, { kind: "phase", text: "Stopping turn" });
		this.running.session.cancel();
	}

	public isRunning(): boolean {
		return this.running !== null;
	}

	public get busy(): boolean {
		return this.running !== null || this.editing;
	}

	private requireIdle(): void {
		if (this.running) throw new Error("Stop the current turn or wait for it to finish.");
		if (this.editing) throw new Error("Wait for the current session change to finish.");
	}

	private open(id: SessionId): FreehandSession {
		const directory = sessionPath(this.root, id);
		const info = sessionInfo(directory);
		if (!info) throw new Error("This session could not be read.");
		readSessionConfig(directory);
		return FreehandSession.open({
			sessionDir: directory, cwd: info.cwd, surface: "graphical", homeDir: this.home, notifySessionStart: false,
		});
	}

	private async edit<T>(change: () => Promise<T>): Promise<T> {
		this.requireIdle();
		this.editing = true;
		try {
			return await change();
		} finally {
			this.editing = false;
		}
	}

	private async editSession(id: SessionId, change: (session: FreehandSession, edit: SessionEdit) => void | Promise<void>): Promise<void> {
		const session = this.open(id);
		await session.editSession((edit) => change(session, edit));
	}

	private select(project: string | null, selected: SessionId | null): void {
		this.saveState(project, selected);
		this.project = project;
		this.selected = selected;
	}

	private saveState(project: string | null, selected: SessionId | null): void {
		mkdirSync(dirname(this.stateFile), { recursive: true });
		const drafts = [...this.drafts].flatMap(([sessionId, items]) => items.map(({ id, text, content }) => ({ sessionId, id, text, content })));
		if (this.running) {
			const sessionId = this.running.id;
			const waiting = this.running.startingFollowUp ? [this.running.startingFollowUp, ...this.running.queued] : this.running.queued;
			drafts.push(...waiting.map(({ id, text, content }) => ({ sessionId, id, text, content })));
		}
		atomicWrite(this.stateFile, JSON.stringify({ project, selected, drafts }));
	}

	private recent(): Workspace["recent"] {
		let names: string[];
		try {
			names = readdirSync(this.root);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
			throw error;
		}
		const result = [];
		for (const name of names) {
			try {
				const id = desktopSessionId(name);
				const info = sessionInfo(sessionPath(this.root, id));
				if (!info || (this.project !== null && info.project !== this.project)) continue;
				result.push({ id, project: info.project, title: info.title || "New session", updated: info.asked });
			} catch {
				continue;
			}
		}
		return result.sort((a, b) => b.updated - a.updated);
	}

	private async run(turn: LiveTurn, request: TurnRequest): Promise<string | null> {
		const { session } = turn;
		let failure: string | null = null;
		try {
			if (request.kind === "submit") this.publish(turn, { kind: "entry", entry: { kind: "user", text: visibleMessage(request.content) } });
			this.publish(turn, { kind: "phase", text: request.kind === "retry" ? "Retrying reply" : "Starting turn" });
			this.publish(turn, { kind: "follow-ups", items: this.followUps(turn.id) });
			const events = request.kind === "retry" ? session.retryReplyStream(request.failureId) : session.submitStream(request.text, attachedImages(session.sessionDir, request.content.images, this.home));
			for await (const event of events) {
				if (event.type === "model_call" && turn.startingFollowUp) {
					turn.startingFollowUp = undefined;
					this.saveState(this.project, this.selected);
				}
				if (event.type === "model_call" && !this.activated.has(turn.id)) {
					this.activated.add(turn.id);
					session.notifySessionStart();
				}
				if (event.type === "retry" || event.type === "transport_fallback") {
					this.publish(turn, { kind: "reset-delta" });
				}
				if (event.type === "delivered") {
					const index = turn.queued.findIndex((item) => item.state === "queued" && item.id === event.id);
					const [delivered] = index !== -1 ? turn.queued.splice(index, 1) : [];
					this.saveState(this.project, this.selected);
					this.publish(turn, { kind: "follow-ups", items: this.followUps(turn.id) });
					this.publish(turn, { kind: "entry", entry: { kind: "user", text: delivered?.content ? visibleMessage(delivered.content) : event.text } });
					this.publish(turn, { kind: "entry", entry: { kind: "note", text: event.steered ? "Delivered to the active response" : "Delivered at the next model request" } });
				}
				if (event.type === "turn_result") {
					turn.accepting = false;
					turn.result = event.result.status === "error" ? "failure" : "finished";
					if (event.result.status !== "replied" && event.result.status !== "done" &&
						event.result.summary !== "interrupted by the user") failure = event.result.summary || event.result.status;
				}
				const update = displayEvent(event);
				if (update) this.publish(turn, update);
				if (event.type === "tool_start" || event.type === "model_call" || event.type === "turn_result") {
					this.publish(turn, { kind: "meter", meter: meterFor(session) });
				}
			}
		} catch (error) {
			failure = errorMessage(error);
		}
		return failure;
	}

	private publish(turn: LiveTurn, change: LiveUpdate): void {
		applyUpdate(turn, change);
		this.send({ revision: ++this.revision, change });
	}

	private settle(turn: LiveTurn, error: string | null, request: TurnRequest): void {
		const snapshotFailure = turn.session.snapshots.disabledReason;
		if (snapshotFailure) this.snapshotFailures.set(turn.id, snapshotFailure);
		else this.snapshotFailures.delete(turn.id);
		const unsent = turn.session.agent.takePending();
		const drafts: FollowUp[] = unsent.map(({ id, text }) => ({
			...turn.queued.find((item) => item.state === "queued" && item.id === id),
			id: id ?? randomUUID(), text, state: "draft",
		}));
		const following = turn.queued.filter((item) => item.state === "next");
		const next = !error && !turn.stopping ? following.shift() : undefined;
		if (!next) drafts.push(...following.map((item): FollowUp => ({ ...item, state: "draft" })));
		this.running = null;
		if (error) {
			this.sessionErrors.set(turn.id, error);
			if (turn.result === "pending" && request.kind === "submit") {
				drafts.unshift({ id: randomUUID(), text: request.text, content: request.content, state: "draft" });
			}
		}
		if (drafts.length) this.drafts.set(turn.id, [...(this.drafts.get(turn.id) ?? []), ...drafts]);
		if (next) {
			const body = next.content ?? { ...emptyContent, text: next.text };
			try {
				this.start(turn.id, turn.session, submitRequest(body), following, next);
				return;
			} catch (failure) {
				error = errorMessage(failure);
				this.drafts.set(turn.id, [...(this.drafts.get(turn.id) ?? []), ...[next, ...following].map((item): FollowUp => ({ ...item, state: "draft" }))]);
			}
		}
		try {
			this.saveState(this.project, this.selected);
		} catch (failure) {
			error = [error, `Could not save unsent drafts: ${errorMessage(failure)}`].filter(Boolean).join("\n");
			this.sessionErrors.set(turn.id, error);
		}
		const revision = ++this.revision;
		let view: Workspace | null = null;
		try {
			view = this.view();
		} catch (failure) {
			error = error ? `${error}\n${errorMessage(failure)}` : errorMessage(failure);
		}
		this.send({ revision, change: { kind: "settled", view, error, stopped: turn.stopping } });
	}
}

function applyUpdate(turn: LiveTurn, change: LiveUpdate): void {
	switch (change.kind) {
		case "phase":
			if (change.text === "Waiting for model") {
				turn.deltaIndex = null;
				turn.attemptIndices.length = 0;
			}
			if (!turn.stopping || change.text === "Stopping turn") turn.phase = change.text;
			break;
		case "entry":
			turn.deltaIndex = null;
			if (change.entry.kind === "tool") {
				turn.toolIndex = turn.entries.length;
				if (!turn.stopping) turn.phase = "Running Bash";
			}
			turn.entries.push(change.entry);
			break;
		case "tool-result":
			if (turn.toolIndex !== null) turn.entries[turn.toolIndex] = change.entry;
			else turn.entries.push(change.entry);
			turn.toolIndex = null;
			break;
		case "delta": {
			if (!turn.stopping) turn.phase = change.role === "assistant" ? "Writing reply" : "Reasoning";
			const index = turn.deltaIndex;
			const entry = index === null ? undefined : turn.entries[index];
			if (index !== null && entry?.kind === change.role) {
				turn.entries[index] = { kind: change.role, text: entry.text + change.text };
			} else {
				turn.deltaIndex = turn.entries.length;
				turn.attemptIndices.push(turn.deltaIndex);
				turn.entries.push({ kind: change.role, text: change.text });
			}
			break;
		}
		case "reset-delta":
			for (const index of turn.attemptIndices.splice(0).reverse()) turn.entries.splice(index, 1);
			turn.deltaIndex = null;
			break;
		case "meter":
		case "follow-ups":
			break;
	}
}

function visibleMessage(body: ComposerContent): string {
	return [messageFor(body), ...body.images.map(({ name }) => `[Image: ${name}]`)].filter(Boolean).join("\n");
}

function submitRequest(body: ComposerContent): Extract<TurnRequest, { kind: "submit" }> {
	const text = messageFor(body);
	if ((!text.trim() && !body.images.length) || text.length > 1_000_000) throw new Error("Enter a message or attach an image.");
	return { kind: "submit", text, content: body };
}

function messageText(value: unknown): string {
	if (typeof value !== "string" || value.length > 1_000_000 || !value.trim()) {
		throw new Error("Enter a message of up to 1,000,000 characters.");
	}
	return value.trim();
}

function sessionHistory(session: FreehandSession) {
	return readHistory({
		directory: session.sessionDir,
		items: session.agent.items,
		provider: session.agent.cfg.provider,
	});
}

export function errorMessage(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 4_000);
}

function meterFor(session: FreehandSession): Meter {
	const { sessionDir, ...meter } = session.statusSnapshot();
	return meter;
}

function displayEvent(event: SessionEvent): LiveUpdate | null {
	switch (event.type) {
		case "text_delta":
		case "reasoning_delta":
			return { kind: "delta", role: event.type === "text_delta" ? "assistant" : "reasoning", text: event.delta };
		case "model_call":
			return { kind: "phase", text: "Waiting for model" };
		case "tool_start":
		case "tool_end": {
			const command = typeof event.args["command"] === "string" ? event.args["command"] : event.name;
			if (event.type === "tool_start") {
				return { kind: "entry", entry: { kind: "tool", command, output: "", status: "Running" } };
			}
			return { kind: "tool-result", entry: { kind: "tool", command, output: event.result, status: "Finished" } };
		}
		case "context_edit":
			return { kind: "entry", entry: { kind: "note", text: `Context edited · ${event.before} → ${event.after} items` } };
		case "retry":
			return { kind: "phase", text: `Retrying in ${Number(event.waitS.toFixed(1))}s · ${event.reason}` };
		case "transport_fallback":
			return { kind: "phase", text: "Reconnecting to model" };
		case "turn_result":
			return { kind: "phase", text: "Saving session" };
		default:
			return null;
	}
}
