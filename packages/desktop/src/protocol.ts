import type { WorkbenchBridge } from "./workbench-protocol.js";
import type { ComposerContent, ComposerDraft, DraftSaved, ImageReference } from "./composer-types.js";
import type { ObservationCursor, ObservationFrame, ObservationOwner, SessionStatusSnapshot } from "@freehand/sdk";
import type { AuthMode, ProviderName } from "@freehand/core";
import type { NativeSandbox, SandboxMode } from "@freehand/host";

export const channels = {
	view: "freehand:view",
	pickProject: "freehand:pick-project",
	projectTrust: "freehand:project-trust",
	clearProject: "freehand:clear-project",
	newSession: "freehand:new-session",
	openSession: "freehand:open-session",
	submit: "freehand:submit",
	saveDraft: "freehand:save-draft",
	recoverDraft: "freehand:recover-draft",
	externalOwner: "freehand:external-owner",
	watchExternal: "freehand:watch-external",
	externalUpdate: "freehand:external-update",
	addImage: "freehand:add-image",
	steer: "freehand:steer",
	restoreDraft: "freehand:restore-draft",
	retryReply: "freehand:retry-reply",
	previewSession: "freehand:preview-session",
	stop: "freehand:stop",
	copyResume: "freehand:copy-resume",
	copyCode: "freehand:copy-code",
	projectPreview: "freehand:project-preview",
	settings: "freehand:settings",
	saveSettings: "freehand:save-settings",
	update: "freehand:update",
};

export type Reply<T> = { readonly ok: true; readonly data: T } |
	{ readonly ok: false; readonly error: string; readonly recovery?: SettingsChange["scope"] };

export type ProjectPreview =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "image"; readonly dataUrl: string };

export interface Connection {
	readonly provider: ProviderName;
	readonly model: string;
	readonly endpoint: string;
	readonly endpointHidden: boolean;
	readonly keyName: string;
	readonly auth: AuthMode;
	readonly keySource: "environment" | "saved" | "missing";
	readonly gateway: boolean;
}

export interface Settings {
	readonly defaults: Connection;
	readonly session: Connection | null;
	readonly sandbox: SandboxMode;
	readonly nativeSandbox: NativeSandbox | null;
	readonly windows: boolean;
	readonly signedIn: boolean;
	readonly providers: readonly {
		readonly name: ProviderName;
		readonly endpoint: string;
		readonly keyName: string;
	}[];
}

export type SettingsChange = {
	readonly scope: "defaults" | "session";
	readonly model: string;
	readonly provider?: ProviderName;
	readonly endpoint?: string;
	readonly keyName?: string;
	readonly auth?: AuthMode;
	readonly apiKey?: string;
	readonly sandbox?: SandboxMode;
};

export interface RecentSession {
	readonly id: string;
	readonly title: string;
	readonly project: string | null;
	readonly updated: number;
}

export type Entry =
	| { readonly kind: "user" | "assistant" | "reasoning" | "note" | "failure"; readonly text: string }
	| { readonly kind: "tool"; readonly command: string; readonly output: string; readonly status: string };

export interface FollowUp {
	readonly id: string;
	readonly text: string;
	readonly state: "queued" | "next" | "draft";
	readonly content?: ComposerContent;
}

export interface HistoryPreview {
	readonly title: string;
	readonly entries: readonly Entry[];
}

export interface TurnTarget {
	readonly sessionId: string;
	readonly id: string;
}

export type Meter = Omit<SessionStatusSnapshot, "sessionDir">;

export type Update =
	| { readonly kind: "phase"; readonly text: string }
	| { readonly kind: "entry"; readonly entry: Entry }
	| { readonly kind: "delta"; readonly role: "assistant" | "reasoning"; readonly text: string }
	| { readonly kind: "reset-delta" }
	| { readonly kind: "tool-result"; readonly entry: Extract<Entry, { kind: "tool" }> }
	| { readonly kind: "meter"; readonly meter: Meter }
	| { readonly kind: "follow-ups"; readonly items: readonly FollowUp[] }
	| { readonly kind: "settled"; readonly view: Workspace | null; readonly error: string | null; readonly stopped: boolean };

export interface DesktopUpdate {
	readonly revision: number;
	readonly change: Update;
}

export interface Workspace {
	readonly revision: number;
	readonly project: string | null;
	readonly projectTrust: boolean | null;
	readonly recent: readonly RecentSession[];
	readonly running: {
		readonly phase: string;
		readonly deltaIndex: number | null;
		readonly attemptIndices?: readonly number[];
		readonly stopping: boolean;
	} | null;
	readonly followUps?: readonly FollowUp[];
	readonly session: {
		readonly title: string;
		readonly draft?: ComposerDraft;
		readonly draftError?: string;
		readonly meter: Meter;
		readonly elapsedSeconds: number;
		readonly entries: readonly Entry[];
		readonly retryFailureId?: string;
	} | null;
}

export type ExternalUpdate = { token: string; frame: ObservationFrame } | { token: string; error: string };
export interface DesktopBridge extends WorkbenchBridge {
	externalOwner(id: string): Promise<Reply<ObservationOwner | null>>;
	watchExternal(options: { id: string; token: string; cursor?: ObservationCursor; ownerKey?: string } | null): Promise<Reply<void>>;
	onExternalUpdate(listener: (event: ExternalUpdate) => void): () => void;
	view(): Promise<Reply<Workspace>>;
	pickProject(): Promise<Reply<Workspace | null>>;
	projectTrust(): Promise<Reply<Workspace | null>>;
	clearProject(): Promise<Reply<Workspace>>;
	newSession(): Promise<Reply<Workspace>>;
	openSession(id: string): Promise<Reply<Workspace>>;
	previewSession(id: string): Promise<Reply<HistoryPreview>>;
	recoverDraft(sessionId: string): Promise<Reply<ComposerDraft>>;
	saveDraft(options: { sessionId: string; version: number; content: ComposerContent }): Promise<Reply<DraftSaved>>;
	addImage(options: { sessionId: string; name: string; bytes: Uint8Array }): Promise<Reply<ImageReference>>;
	submit(text: string | { sessionId: string; content: ComposerContent; draftOnly?: boolean }): Promise<Reply<void>>;
	steer(options: { readonly sessionId: string; readonly content: ComposerContent; readonly nextTurn: boolean }): Promise<Reply<void>>;
	restoreDraft(options: TurnTarget & { version: number }): Promise<Reply<ComposerDraft>>;
	retryReply(options: { readonly sessionId: string; readonly failureId: string }): Promise<Reply<void>>;
	stop(): Promise<Reply<void>>;
	copyResume(): Promise<Reply<void>>;
	copyCode(text: string): Promise<Reply<void>>;
	projectPreview(sessionId: string, path: string): Promise<Reply<ProjectPreview>>;
	settings(): Promise<Reply<Settings>>;
	saveSettings(change: SettingsChange): Promise<Reply<Workspace>>;
	onUpdate(listener: (update: DesktopUpdate) => void): () => void;
}
