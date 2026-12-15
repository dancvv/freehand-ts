import { isJsonObject, parseAgentConfig, type JsonObject, type SessionId } from "@freehandts/core";
import { readSessionConfig, readTranscriptItems, Snapshots, workspacesOverlap } from "@freehandts/host";
import {
	askedMessages,
	isRewindMode,
	readTranscriptSha,
	type FreehandSession,
	type HistorySelectionOptions,
	type RewindMode,
	type StoredPicture,
} from "@freehandts/sdk";
import { readDraft, saveDraft, storeImageAsync } from "./composer-store.js";
import { maxImageInputBytes, maxImages, type ComposerContent, type ComposerDraft, type ImageReference } from "./composer-types.js";
import { readHistoryReplay } from "./history.js";
import {
	historyActionChannels as channels,
	type HistoryAskedTarget,
	type HistoryBranchResult,
	type HistoryInspection,
	type HistoryPutBackResult,
	type HistoryRewindPreview,
	type HistoryRewindResult,
	type HistoryTryAgainResult,
} from "./history-actions-protocol.js";
import { desktopSessionId } from "./paths.js";
import type { Entry, Workspace } from "./protocol.js";
import { SettingsRequiredError } from "./settings.js";

const FOLDER_BUSY_MESSAGE =
	"Another conversation is working in this folder. Uncheck 'Revert file changes' to undo the conversation only, or stop that conversation first.";

export interface HistoryActionsSession {
	readonly sessionDir: string;
	readonly workdir: string;
	readonly busy: boolean;
	readonly entries: readonly Entry[];
	readonly open: () => FreehandSession;
}

export interface HistoryActionsHost {
	readonly homeDir: string;
	readonly resolveSession: (id: SessionId) => HistoryActionsSession;
	readonly runningWorkdirs: (excludeSessionId: SessionId) => readonly string[];
	readonly openBranchedSession: (newSessionId: SessionId) => Workspace;
	readonly clearSessionError: (sessionId: SessionId) => void;
	readonly submitTurn: (sessionId: SessionId, content: ComposerContent) => void | Promise<void>;
	readonly draftSlot?: () => string | undefined;
	readonly recordDraftSession?: (sessionId: SessionId) => void;
	readonly view: () => Workspace;
	readonly withEditLock: <T>(action: () => Promise<T>) => Promise<T>;
}

function parseRequestObject(value: unknown): JsonObject {
	if (!isJsonObject(value)) throw new Error("Invalid history action request.");
	return value;
}

function parseNonNegativeIndex(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`Invalid ${label}.`);
	}
	return value;
}

function parseOptionalSelection(input: JsonObject): HistorySelectionOptions {
	const expectedText = input["expectedText"];
	const expectedCount = input["expectedCount"];
	const expectedTranscriptSha = input["expectedTranscriptSha"];
	if (expectedText !== undefined && (typeof expectedText !== "string" || expectedText.length > 1_000_000)) {
		throw new Error("Invalid expected message text.");
	}
	if (expectedCount !== undefined && (typeof expectedCount !== "number" || !Number.isSafeInteger(expectedCount) || expectedCount < 0)) {
		throw new Error("Invalid expected message count.");
	}
	if (expectedTranscriptSha !== undefined && (typeof expectedTranscriptSha !== "string" || !/^[0-9a-f]{0,64}$/.test(expectedTranscriptSha))) {
		throw new Error("Invalid expected transcript fingerprint.");
	}
	return {
		...(expectedText !== undefined ? { expectedText } : {}),
		...(expectedCount !== undefined ? { expectedCount } : {}),
		...(expectedTranscriptSha !== undefined ? { expectedTranscriptSha } : {}),
	};
}

function parseOptionalDraftVersion(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error("Invalid draft version.");
	}
	return value;
}

function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		throw new Error(`Invalid ${label}.`);
	}
	return value;
}

function parseOptionalPreviewToken(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !/^[0-9a-f]{1,128}$/.test(value)) {
		throw new Error("Invalid preview token.");
	}
	return value;
}

function parseRewindMode(value: unknown): RewindMode {
	if (!isRewindMode(value)) {
		throw new Error("Choose whether to rewind conversation, files, or both.");
	}
	return value;
}

function mergeDraftContent(
	current: ComposerDraft,
	restoredText: string,
	restoredImages: readonly ImageReference[],
): ComposerContent {
	const trimmedCurrent = current.text.trim();
	const text = restoredText
		? trimmedCurrent
			? `${restoredText}\n\n${current.text}`
			: restoredText
		: current.text;
	const seenHashes = new Set<string>();
	const images: ImageReference[] = [];
	for (const img of [...restoredImages, ...current.images]) {
		if (seenHashes.has(img.hash)) continue;
		seenHashes.add(img.hash);
		images.push(img);
	}
	if (images.length > maxImages) {
		throw new Error(`Restoring would exceed the ${maxImages}-image draft limit. Clear or send draft images first.`);
	}
	return {
		text,
		images,
		comments: [...current.comments],
		...(current.files && current.files.length > 0 ? { files: [...current.files] } : {}),
	};
}

export async function restoreRewoundDraft(params: {
	readonly sessionDir: string;
	readonly homeDir: string;
	readonly text: string;
	readonly pictures: readonly StoredPicture[];
	readonly imageRefs?: readonly ImageReference[];
	readonly draftVersion?: number;
	readonly draftSlot?: string;
}): Promise<ComposerDraft> {
	const { sessionDir, homeDir, text, pictures, draftVersion, draftSlot } = params;
	const restoredRefs: ImageReference[] = params.imageRefs
		? [...params.imageRefs]
		: [];
	if (!params.imageRefs) {
		for (const pic of pictures) {
			restoredRefs.push(await storeImageAsync(sessionDir, pic.name, pic.bytes, homeDir, { maxBytes: maxImageInputBytes }));
		}
	}

	const current = readDraft(sessionDir, homeDir, draftSlot);
	const merged = mergeDraftContent(current, text, restoredRefs);
	const firstBase = draftVersion ?? current.version;
	const saved = await saveDraft(sessionDir, firstBase, merged, homeDir, draftSlot);
	if (saved.kind === "saved") {
		return { ...merged, version: saved.version };
	}
	// If another write landed concurrently, merge against the latest saved draft so neither text nor images are lost.
	const retryMerged = mergeDraftContent(saved.current, text, restoredRefs);
	const retrySaved = await saveDraft(sessionDir, saved.current.version, retryMerged, homeDir, draftSlot);
	if (retrySaved.kind === "saved") {
		return { ...retryMerged, version: retrySaved.version };
	}
	throw new Error("Another window updated this draft while restoring your message. Refresh and try again.");
}

function errorText(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 4_000);
}

export class HistoryActionsService {
	public constructor(private readonly host: HistoryActionsHost) {}

	public inspect(value: unknown): HistoryInspection {
		const input = parseRequestObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const target = this.host.resolveSession(id);
		const rawCfg = readSessionConfig(target.sessionDir);
		const cfg = parseAgentConfig(rawCfg);
		const items = readTranscriptItems(target.sessionDir);
		const replay = readHistoryReplay({
			directory: target.sessionDir,
			items,
			provider: cfg.provider,
			checkInterrupted: true,
		});
		const askedList = askedMessages(target.sessionDir);
		const asked: HistoryAskedTarget[] = askedList.map((item) => {
			const anchor = replay.anchors[item.n];
			return {
				n: item.n,
				entryIndex: anchor ? anchor.entryIndex : -1,
				replyEntryIndex: anchor ? anchor.replyEntryIndex : null,
				text: item.text,
				pictures: item.pictures,
				hasCheckpoint: Boolean(item.record?.commit),
			};
		});

		const lastEntry = target.entries.at(-1);
		const lastAsked = askedList.at(-1);
		const tryAgain =
			!target.busy && lastAsked && lastEntry?.kind === "failure"
				? {
						n: lastAsked.n,
						entryIndex: target.entries.length - 1,
						text: lastAsked.text,
						pictures: lastAsked.pictures,
				  }
				: null;

		let overwrittenPaths: readonly string[] = [];
		try {
			overwrittenPaths =
				new Snapshots({
					sessionDir: target.sessionDir,
					workdir: target.workdir,
					homeDir: this.host.homeDir,
				}).overwritten?.paths ?? [];
		} catch {
			overwrittenPaths = [];
		}

		return {
			sessionId: id,
			busy: target.busy,
			askedCount: askedList.length,
			transcriptSha: readTranscriptSha(target.sessionDir),
			asked,
			tryAgain,
			overwrittenPaths,
		};
	}

	public async rewindPreview(value: unknown): Promise<HistoryRewindPreview> {
		const input = parseRequestObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const n = parseNonNegativeIndex(input["n"], "message index");
		const selection = parseOptionalSelection(input);
		const target = this.host.resolveSession(id);
		if (target.busy) throw new Error("This waits until the model is done.");
		const session = target.open();
		const preview = await session.rewindPreview(n, selection);
		const overlappingOther = this.host
			.runningWorkdirs(id)
			.some((otherDir) => workspacesOverlap(otherDir, target.workdir));
		if (overlappingOther) {
			return {
				sessionId: id,
				n: preview.n,
				text: preview.text,
				pictures: preview.pictures,
				canRevertConversation: preview.canRevertConversation,
				canRevertFiles: false,
				files: [],
				conflicts: [],
				previewToken: null,
				off: FOLDER_BUSY_MESSAGE,
			};
		}
		return {
			sessionId: id,
			...preview,
		};
	}

	public async rewind(value: unknown): Promise<HistoryRewindResult> {
		const input = parseRequestObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const n = parseNonNegativeIndex(input["n"], "message index");
		const what = parseRewindMode(input["what"]);
		const force = parseOptionalBoolean(input["force"], "force flag");
		const expectedPreviewToken = parseOptionalPreviewToken(input["expectedPreviewToken"]);
		const draftVersion = parseOptionalDraftVersion(input["draftVersion"]);
		const selection = parseOptionalSelection(input);

		return await this.host.withEditLock(async () => {
			const target = this.host.resolveSession(id);
			if (target.busy) throw new Error("This waits until the model is done.");
			if (
				(what === "code" || what === "both") &&
				this.host.runningWorkdirs(id).some((otherDir) => workspacesOverlap(otherDir, target.workdir))
			) {
				throw new Error(FOLDER_BUSY_MESSAGE);
			}
			const session = target.open();
			const result = await session.rewind(n, what, {
				...selection,
				...(force !== undefined ? { force } : {}),
				...(expectedPreviewToken !== undefined ? { expectedPreviewToken } : {}),
			});
			let draft: ComposerDraft | null = null;
			if (result.conversation) {
				this.host.clearSessionError(id);
				if (result.text || result.pictures.length > 0) {
					const draftSlot = this.host.draftSlot?.();
					try {
						draft = await restoreRewoundDraft({
							sessionDir: target.sessionDir,
							homeDir: this.host.homeDir,
							text: result.text,
							pictures: result.pictures,
							draftVersion,
							...(draftSlot !== undefined ? { draftSlot } : {}),
						});
						this.host.recordDraftSession?.(id);
					} catch (error) {
						throw new Error(
							`History was rewound, but restoring the message to your draft failed: ${errorText(error)}`,
						);
					}
				}
			}
			return {
				sessionId: id,
				n: result.n,
				what: result.what,
				conversation: result.conversation,
				text: result.text,
				fileCount: result.fileCount,
				files: result.files,
				overwritten: result.overwritten,
				draft,
				view: this.host.view(),
			};
		});
	}

	public async putBack(value: unknown): Promise<HistoryPutBackResult> {
		const input = parseRequestObject(value);
		const id = desktopSessionId(input["sessionId"]);

		return await this.host.withEditLock(async () => {
			const target = this.host.resolveSession(id);
			if (target.busy) throw new Error("This waits until the model is done.");
			if (this.host.runningWorkdirs(id).some((otherDir) => workspacesOverlap(otherDir, target.workdir))) {
				throw new Error(FOLDER_BUSY_MESSAGE);
			}
			const session = target.open();
			const result = await session.putBack();
			return {
				sessionId: id,
				files: result.files,
				view: this.host.view(),
			};
		});
	}

	public async branch(value: unknown): Promise<HistoryBranchResult> {
		const input = parseRequestObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const n = parseNonNegativeIndex(input["n"], "reply index");
		const selection = parseOptionalSelection(input);

		return await this.host.withEditLock(async () => {
			const target = this.host.resolveSession(id);
			if (target.busy) throw new Error("This waits until the model is done.");
			const session = target.open();
			const branched = await session.branch(n, selection);
			const view = this.host.openBranchedSession(branched.sessionId);
			return {
				sourceSessionId: id,
				sessionId: branched.sessionId,
				branchedAt: branched.branchedAt,
				view,
			};
		});
	}

	public async tryAgain(value: unknown): Promise<HistoryTryAgainResult> {
		const input = parseRequestObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const n = parseNonNegativeIndex(input["n"], "message index");
		const draftVersion = parseOptionalDraftVersion(input["draftVersion"]);
		const selection = parseOptionalSelection(input);

		return await this.host.withEditLock(async () => {
			const target = this.host.resolveSession(id);
			if (target.busy) throw new Error("This waits until the model is done.");
			const session = target.open();
			const rewound = await session.rewindForTryAgain(n, selection);
			this.host.clearSessionError(id);

			const imageRefs: ImageReference[] = [];
			for (const pic of rewound.pictures) {
				imageRefs.push(await storeImageAsync(target.sessionDir, pic.name, pic.bytes, this.host.homeDir, { maxBytes: maxImageInputBytes }));
			}
			const resendContent: ComposerContent = {
				text: rewound.text,
				images: imageRefs,
				comments: [],
			};
			try {
				await this.host.submitTurn(id, resendContent);
				return {
					kind: "started",
					sessionId: id,
					n: rewound.n,
					view: this.host.view(),
				};
			} catch (error) {
				let draft: ComposerDraft | null = null;
				if (rewound.text || imageRefs.length > 0) {
					const draftSlot = this.host.draftSlot?.();
					draft = await restoreRewoundDraft({
						sessionDir: target.sessionDir,
						homeDir: this.host.homeDir,
						text: rewound.text,
						pictures: rewound.pictures,
						imageRefs,
						draftVersion,
						...(draftSlot !== undefined ? { draftSlot } : {}),
					});
					this.host.recordDraftSession?.(id);
				}
				return {
					kind: "send_failed",
					sessionId: id,
					n: rewound.n,
					error: errorText(error),
					...(error instanceof SettingsRequiredError ? { recovery: error.scope } : {}),
					draft,
					view: this.host.view(),
				};
			}
		});
	}
}

export function registerHistoryActions(options: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly host: HistoryActionsHost;
}): HistoryActionsService {
	const service = new HistoryActionsService(options.host);
	options.handle(channels.inspect, (value) => service.inspect(value));
	options.handle(channels.rewindPreview, (value) => service.rewindPreview(value));
	options.handle(channels.rewind, (value) => service.rewind(value));
	options.handle(channels.putBack, (value) => service.putBack(value));
	options.handle(channels.branch, (value) => service.branch(value));
	options.handle(channels.tryAgain, (value) => service.tryAgain(value));
	return service;
}
