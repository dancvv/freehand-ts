import type { ComposerDraft } from "./composer-types.js";
import { el, errorMessage } from "./dom.js";
import { t } from "./i18n.js";
import type {
	HistoryActionsBridge,
	HistoryAskedTarget,
	HistoryInspection,
	HistoryRewindPreview,
	RewindMode,
} from "./history-actions-protocol.js";
import type { Reply, SettingsChange, Workspace } from "./protocol.js";

const STYLE_ID = "freehand-history-actions-style";
const STYLE_CSS = `
.history-actions-bar {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	margin-top: 6px;
}
.history-action {
	font-size: 11.5px;
	line-height: 1.3;
	padding: 2px 8px;
	border-radius: 999px;
	border: 1px solid transparent;
	background: transparent;
	color: var(--muted, inherit);
	cursor: pointer;
	transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.history-action:hover:not(:disabled),
.history-action:focus-visible:not(:disabled) {
	color: var(--ink, inherit);
	background: var(--hover, rgba(127, 127, 127, 0.14));
	border-color: var(--line, rgba(127, 127, 127, 0.28));
}
.history-action:focus-visible:not(:disabled) {
	outline: 2px solid var(--accent, currentColor);
	outline-offset: 1px;
}
.history-action:disabled {
	opacity: 0.4;
	cursor: not-allowed;
}
.history-try-again {
	color: var(--ink, inherit);
	border-color: var(--accent, currentColor);
	font-weight: 500;
}
.history-failure-actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	margin-top: 8px;
}
.rewind-dialog {
	max-width: 520px;
	width: min(92vw, 520px);
	padding: 18px 20px;
	border-radius: 12px;
}
.rewind-header {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	margin-bottom: 10px;
}
.rewind-header h2 {
	margin: 0;
	font-size: 16px;
}
.rewind-modes {
	display: grid;
	gap: 8px;
	margin: 12px 0;
	border: 0;
	padding: 0;
}
.rewind-mode-option {
	display: grid;
	grid-template-columns: auto 1fr;
	gap: 4px 10px;
	align-items: start;
	padding: 8px 10px;
	border: 1px solid var(--border, rgba(127, 127, 127, 0.35));
	border-radius: 8px;
	cursor: pointer;
}
.rewind-mode-option.disabled {
	opacity: 0.55;
	cursor: not-allowed;
}
.rewind-mode-option small {
	grid-column: 2;
	color: var(--muted, #666);
	font-size: 12px;
}
.rewind-files {
	max-height: 180px;
	overflow: auto;
	border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
	border-radius: 8px;
	padding: 6px 8px;
	margin: 8px 0;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 12px;
}
.rewind-files:empty {
	display: none;
}
.rewind-files.not-restoring {
	opacity: 0.5;
	text-decoration: line-through;
}
.rewind-file {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	padding: 3px 2px;
}
.rewind-file .file-name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.rewind-file .file-stat {
	flex: none;
	display: flex;
	gap: 6px;
}
.rewind-file .added {
	color: #1a7f37;
}
.rewind-file .removed {
	color: #cf222e;
}
.rewind-file .rewind-kept,
.rewind-file .rewind-conflict {
	font-size: 11px;
	white-space: nowrap;
	margin-left: auto;
	margin-right: 4px;
}
.rewind-file .rewind-kept {
	color: var(--muted, #666);
}
.rewind-file .rewind-conflict {
	color: var(--red, #cf222e);
	font-weight: 500;
}
.rewind-status {
	font-size: 12px;
	color: var(--muted, #666);
	margin: 8px 0;
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
}
.rewind-footer {
	display: flex;
	justify-content: flex-end;
	gap: 8px;
	margin-top: 14px;
}
.rewind-dialog .rewind-confirm.danger {
	background: var(--red, #cf222e);
	color: #fff;
	border-color: transparent;
}
.history-put-back-banner {
	position: fixed;
	bottom: 20px;
	right: 20px;
	z-index: 60;
	max-width: min(460px, calc(100vw - 32px));
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 10px;
	padding: 10px 14px;
	border-radius: 10px;
	border: 1px solid var(--border, rgba(127, 127, 127, 0.35));
	background: var(--panel, #1e1f22);
	color: var(--ink, inherit);
	box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
	font-size: 12.5px;
}
.history-put-back-banner .history-put-back-text {
	flex: 1 1 200px;
}
.history-put-back-banner .history-put-back-actions {
	display: flex;
	align-items: center;
	gap: 6px;
}
`;

export interface HistoryActionsSyncState {
	readonly sessionId: string | null;
	readonly running: boolean;
	readonly externalLocked: boolean;
	readonly timeline: HTMLElement;
	readonly entryNodes?: readonly HTMLElement[];
}

export interface HistoryActionsRendererOptions {
	readonly bridge: HistoryActionsBridge;
	readonly getSessionId: () => string | null;
	readonly getDraftVersion: () => number;
	readonly flushDraft: () => Promise<void>;
	readonly applyView: (view: Workspace) => void;
	readonly applyDraft: (sessionId: string, draft: ComposerDraft) => void;
	readonly focusComposer: () => void;
	readonly onError: (message: string, recovery?: SettingsChange["scope"]) => void;
	readonly onInfo?: (message: string) => void;
	readonly onNoticeClear?: () => void;
}

export interface HistoryActionsBinding {
	sync(state: HistoryActionsSyncState): void;
	dispose(): void;
}

async function unwrap<T>(call: () => Promise<Reply<T>>): Promise<T> {
	const reply = await call();
	if (!reply.ok) {
		const err = new Error(reply.error) as Error & { recovery?: SettingsChange["scope"] };
		if (reply.recovery) err.recovery = reply.recovery;
		throw err;
	}
	return reply.data;
}

function errorDetails(error: unknown): { readonly message: string; readonly recovery?: SettingsChange["scope"] } {
	const message = errorMessage(error);
	const recovery =
		error instanceof Error && "recovery" in error &&
		(error.recovery === "defaults" || error.recovery === "session")
			? error.recovery
			: undefined;
	return { message, ...(recovery ? { recovery } : {}) };
}

function ensureStyles(): void {
	if (document.getElementById(STYLE_ID)) return;
	const style = document.createElement("style");
	style.id = STYLE_ID;
	style.textContent = STYLE_CSS;
	document.head.append(style);
}

function clearDecorations(timeline: HTMLElement): void {
	delete timeline.dataset.historyDecorationKey;
	for (const node of timeline.querySelectorAll(".history-actions-bar, .history-try-again-wrap")) {
		node.remove();
	}
}

export function refreshHistoryActionCopy(button: HTMLButtonElement): void {
	switch (button.dataset.historyAction) {
		case "rewind":
			button.textContent = t("Rewind", "回退");
			button.setAttribute("aria-label", t("Rewind to before this message", "回退到这条消息之前"));
			button.title = t("Rewind conversation or files to before this message", "将对话或文件回退到这条消息之前");
			break;
		case "branch":
			button.textContent = t("Branch in new chat", "从此处新建会话");
			button.setAttribute("aria-label", button.textContent);
			button.title = t("Branch in new chat from this reply", "保留截至这条回复的对话，新建一个会话");
			break;
		case "try-again":
			button.textContent = t("Try again", "重试");
			button.title = t("Rewind the conversation to before your last message and send it again", "回到上一条消息之前，再发一次");
			break;
	}
}

function historyDecorationKey(inspection: HistoryInspection, disabled: boolean): string {
	return [
		inspection.sessionId,
		inspection.transcriptSha,
		inspection.askedCount,
		inspection.busy ? "1" : "0",
		disabled ? "1" : "0",
		inspection.tryAgain ? `${inspection.tryAgain.n}:${inspection.tryAgain.entryIndex}` : "-",
		inspection.overwrittenPaths.join(","),
	].join("|");
}

function resolveUserNode(
	state: HistoryActionsSyncState,
	target: HistoryAskedTarget,
	fallbackUsers: readonly HTMLElement[],
	fallbackOrder: number,
): HTMLElement | null {
	if (state.entryNodes && target.entryIndex >= 0 && target.entryIndex < state.entryNodes.length) {
		const direct = state.entryNodes[target.entryIndex];
		if (direct && direct.isConnected && direct.classList.contains("user")) return direct;
	}
	return fallbackUsers[fallbackOrder] ?? null;
}

function resolveReplyNode(
	state: HistoryActionsSyncState,
	target: HistoryAskedTarget,
): HTMLElement | null {
	if (
		state.entryNodes &&
		target.replyEntryIndex !== null &&
		target.replyEntryIndex >= 0 &&
		target.replyEntryIndex < state.entryNodes.length
	) {
		const direct = state.entryNodes[target.replyEntryIndex];
		if (direct && direct.isConnected && direct.classList.contains("assistant")) return direct;
	}
	return null;
}

function resolveFailureNode(
	state: HistoryActionsSyncState,
	entryIndex: number,
): HTMLElement | null {
	if (state.entryNodes && entryIndex >= 0 && entryIndex < state.entryNodes.length) {
		const direct = state.entryNodes[entryIndex];
		if (direct && direct.isConnected && direct.classList.contains("turn-failure")) return direct;
	}
	const all = state.timeline.querySelectorAll<HTMLElement>(":scope > article.turn-failure");
	return all.length > 0 ? all[all.length - 1]! : null;
}

export function bindHistoryActions(options: HistoryActionsRendererOptions): HistoryActionsBinding {
	ensureStyles();
	let syncGeneration = 0;
	let actionBusy = false;
	let activeDialog: HTMLDialogElement | null = null;
	let putBackBanner: HTMLElement | null = null;
	let putBackBannerKey = "";
	let dismissedPutBackKey = "";
	let disposed = false;

	const closeDialog = () => {
		if (activeDialog) {
			if (activeDialog.open) activeDialog.close();
			activeDialog.remove();
			activeDialog = null;
		}
	};

	const hidePutBackBanner = () => {
		if (putBackBanner) {
			putBackBanner.remove();
			putBackBanner = null;
		}
		putBackBannerKey = "";
	};

	const showPutBackBanner = (sessionId: string, paths: readonly string[], fresh: boolean) => {
		if (disposed || paths.length === 0 || options.getSessionId() !== sessionId) {
			hidePutBackBanner();
			return;
		}
		const key = `${sessionId}|${paths.join(",")}`;
		if (!fresh && dismissedPutBackKey === key) return;
		if (fresh) dismissedPutBackKey = "";
		if (putBackBanner && putBackBannerKey === key && putBackBanner.isConnected) return;
		hidePutBackBanner();

		const banner = el("div", "", "history-put-back-banner");
		banner.setAttribute("role", "status");
		banner.dataset.sessionId = sessionId;
		const listed =
			paths.slice(0, 3).join(", ") +
			(paths.length > 3 ? ` and ${paths.length - 3} more` : "");
		const text = el(
			"span",
			`Rewound; your changes to ${paths.length} file${paths.length === 1 ? "" : "s"} were replaced (${listed}).`,
			"history-put-back-text",
		);
		const actions = el("div", "", "history-put-back-actions");
		const putBackBtn = el("button", "Put them back", "history-put-back-btn");
		putBackBtn.type = "button";
		putBackBtn.dataset.historyAction = "put-back";
		const dismissBtn = el("button", "Dismiss", "outline history-put-back-dismiss");
		dismissBtn.type = "button";

		dismissBtn.addEventListener("click", () => {
			dismissedPutBackKey = key;
			hidePutBackBanner();
		});

		putBackBtn.addEventListener("click", () => {
			if (actionBusy || disposed || options.getSessionId() !== sessionId) return;
			actionBusy = true;
			putBackBtn.disabled = true;
			dismissBtn.disabled = true;
			options.onNoticeClear?.();
			void (async () => {
				try {
					const result = await unwrap(() => options.bridge.historyPutBack({ sessionId }));
					if (disposed || options.getSessionId() !== sessionId) return;
					dismissedPutBackKey = "";
					hidePutBackBanner();
					options.applyView(result.view);
					options.onInfo?.(
						`Put back ${result.files.length} file${result.files.length === 1 ? "" : "s"}.`,
					);
					options.focusComposer();
				} catch (error) {
					if (disposed || options.getSessionId() !== sessionId) return;
					putBackBtn.disabled = false;
					dismissBtn.disabled = false;
					const { message, recovery } = errorDetails(error);
					options.onError(message, recovery);
				} finally {
					actionBusy = false;
				}
			})();
		});

		actions.append(putBackBtn, dismissBtn);
		banner.append(text, actions);
		document.body.append(banner);
		putBackBanner = banner;
		putBackBannerKey = key;
	};

	const openRewindDialog = (
		sessionId: string,
		target: HistoryAskedTarget,
		inspection: HistoryInspection,
		onConfirm: (choice: {
			readonly what: RewindMode;
			readonly force: boolean;
			readonly previewToken: string | null;
		}) => Promise<
			| { readonly ok: true }
			| { readonly ok: false; readonly retryPreview: boolean; readonly message: string; readonly recovery?: SettingsChange["scope"] }
		>,
	): Promise<void> => {
		closeDialog();
		return new Promise<void>((resolveDone) => {
			const dialog = el("dialog", "", "settings-dialog rewind-dialog");
			activeDialog = dialog;
			const form = el("form");
			const header = el("div", "", "rewind-header");
			const title = el("h2", "Rewind to before this message");
			title.id = "rewind-dialog-title";
			dialog.setAttribute("aria-labelledby", title.id);
			const closeBtn = el("button", "Close", "outline rewind-close");
			closeBtn.type = "button";
			header.append(title, closeBtn);

			const previewText = target.text.trim().slice(0, 120);
			const subtitle = el(
				"p",
				previewText
					? `Message: “${previewText}${target.text.trim().length > 120 ? "…" : ""}”`
					: "Rewind to before this attached image message.",
				"note",
			);

			const modesFieldset = el("fieldset", "", "rewind-modes");
			const legend = el("legend", "Choose what to rewind", "sr-only");
			modesFieldset.append(legend);

			const modeDefs: readonly {
				readonly mode: RewindMode;
				readonly label: string;
				readonly description: string;
			}[] = [
				{
					mode: "both",
					label: "Conversation and files",
					description: "Rewind chat to before this message and revert workspace file changes.",
				},
				{
					mode: "conversation",
					label: "Conversation only",
					description: "Rewind chat to before this message; keep all workspace files as they are.",
				},
				{
					mode: "code",
					label: "Files only",
					description: "Revert workspace file changes made since this message; keep chat history.",
				},
			];

			const radios = new Map<RewindMode, { readonly input: HTMLInputElement; readonly row: HTMLLabelElement }>();
			let selectedMode: RewindMode = "both";
			let loading = true;
			let submitting = false;
			let conflicts = 0;
			let previewToken: string | null = null;

			for (const def of modeDefs) {
				const row = el("label", "", "rewind-mode-option");
				const input = el("input");
				input.type = "radio";
				input.name = "rewind-mode";
				input.value = def.mode;
				input.checked = def.mode === selectedMode;
				row.append(input, el("span", def.label), el("small", def.description));
				radios.set(def.mode, { input, row });
				modesFieldset.append(row);
			}

			const listing = el("div", "", "rewind-files");
			const status = el("p", "Loading file scope preview…", "rewind-status");
			status.setAttribute("role", "status");

			const footer = el("div", "", "rewind-footer");
			const cancelBtn = el("button", "Cancel", "outline");
			cancelBtn.type = "button";
			const confirmBtn = el("button", "Confirm rewind", "rewind-confirm");
			confirmBtn.type = "submit";
			confirmBtn.disabled = true;
			footer.append(cancelBtn, confirmBtn);

			form.append(header, subtitle, modesFieldset, listing, status, footer);
			dialog.append(form);
			document.body.append(dialog);

			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (activeDialog === dialog) activeDialog = null;
				if (dialog.open) dialog.close();
				dialog.remove();
				resolveDone();
			};

			const isActive = () =>
				!disposed && !settled && dialog.open && dialog.isConnected && options.getSessionId() === sessionId;

			const willOverwriteConflicts = () => {
				const chosen = radios.get(selectedMode);
				const revertsFiles = selectedMode === "both" || selectedMode === "code";
				return conflicts > 0 && revertsFiles && Boolean(chosen && !chosen.input.disabled);
			};

			const updateConfirmState = () => {
				const chosen = radios.get(selectedMode);
				const revertsFiles = selectedMode === "both" || selectedMode === "code";
				const danger = willOverwriteConflicts();
				listing.classList.toggle("not-restoring", !revertsFiles);
				confirmBtn.textContent = danger ? "Revert anyway" : "Confirm rewind";
				confirmBtn.classList.toggle("danger", danger);
				confirmBtn.disabled = submitting || !chosen || chosen.input.disabled || (loading && revertsFiles);
				cancelBtn.disabled = submitting;
				closeBtn.disabled = submitting;
			};

			for (const [mode, { input }] of radios) {
				input.addEventListener("change", () => {
					if (input.checked) {
						selectedMode = mode;
						updateConfirmState();
					}
				});
			}

			closeBtn.addEventListener("click", () => { if (!submitting) finish(); });
			cancelBtn.addEventListener("click", () => { if (!submitting) finish(); });
			dialog.addEventListener("cancel", (event) => {
				event.preventDefault();
				if (!submitting) finish();
			});

			const renderPreview = (data: HistoryRewindPreview, staleBanner?: string) => {
				listing.replaceChildren();
				for (const file of data.files) {
					const row = el("div", "", "rewind-file");
					const name = el("span", file.path, "file-name");
					name.title = file.path;
					row.append(name);
					if (file.conflict) {
						row.append(el("span", "Overwrites your changes", "rewind-conflict"));
					} else if (file.kept) {
						row.append(el("span", "Keeps your changes", "rewind-kept"));
					}
					const stat = el("span", "", "file-stat");
					if (file.status === "A") {
						stat.append(el("span", "Delete", "removed"));
					} else if (file.status === "D" || file.binary) {
						stat.append(el("span", "Restore", "added"));
					} else {
						stat.append(el("span", `+${file.added}`, "added"), el("span", `−${file.deleted}`, "removed"));
					}
					row.append(stat);
					listing.append(row);
				}

				conflicts = data.files.filter((file) => file.conflict).length;
				previewToken = data.previewToken;

				const allowFiles = data.canRevertFiles && !data.off && data.files.length > 0;
				const allowTalk = data.canRevertConversation;
				const availability: Record<RewindMode, boolean> = {
					both: allowTalk && allowFiles,
					conversation: allowTalk,
					code: allowFiles,
				};

				for (const [mode, { input, row }] of radios) {
					const ok = availability[mode];
					input.disabled = !ok;
					row.classList.toggle("disabled", !ok);
				}

				if (!availability[selectedMode]) {
					const fallback = (["both", "conversation", "code"] as const).find((mode) => availability[mode]);
					if (fallback) {
						selectedMode = fallback;
						radios.get(fallback)!.input.checked = true;
					}
				}

				const conflictNote = conflicts > 0
					? `${conflicts} file${conflicts === 1 ? "" : "s"} also changed after the agent edited ${conflicts === 1 ? "it" : "them"}, in the same places. Reverting replaces those changes; you can put them back afterwards.`
					: "";
				let summaryText: string;
				if (!allowTalk && allowFiles) {
					summaryText = conflictNote
						? `A context edit took this message out of the transcript; only the files can go back. ${conflictNote}`
						: "A context edit took this message out of the transcript; only the files can go back.";
				} else if (!allowTalk && !allowFiles) {
					summaryText = data.off ?? "This message can no longer be rewound.";
				} else if (data.off) {
					summaryText = data.off;
				} else if (conflictNote) {
					summaryText = conflictNote;
				} else if (data.files.length === 0) {
					summaryText = "No file changes to revert.";
				} else if (data.files.some((file) => file.kept)) {
					summaryText = `${data.files.length} file${data.files.length === 1 ? "" : "s"} will be reverted if you include files; your later edits in other lines will be kept.`;
				} else {
					summaryText = `${data.files.length} file${data.files.length === 1 ? "" : "s"} will be reverted if you include files.`;
				}
				status.textContent = staleBanner ? `${staleBanner} ${summaryText}` : summaryText;
				status.hidden = !status.textContent;
			};

			const loadPreview = async (staleBanner?: string) => {
				loading = true;
				status.textContent = staleBanner ? `${staleBanner} Refreshing preview…` : "Loading file scope preview…";
				status.hidden = false;
				updateConfirmState();
				try {
					const data = await unwrap(() =>
						options.bridge.historyRewindPreview({
							sessionId,
							n: target.n,
							expectedText: target.text,
							expectedCount: inspection.askedCount,
						}),
					);
					if (!isActive()) return;
					renderPreview(data, staleBanner);
				} catch (error) {
					if (!isActive()) return;
					const { message } = errorDetails(error);
					status.replaceChildren(
						el("span", `File preview unavailable: ${message}`),
					);
					const retryBtn = el("button", "Retry preview", "outline");
					retryBtn.type = "button";
					retryBtn.addEventListener("click", () => void loadPreview());
					status.append(retryBtn);
				} finally {
					loading = false;
					if (isActive()) updateConfirmState();
				}
			};

			form.addEventListener("submit", (event) => {
				event.preventDefault();
				if (confirmBtn.disabled || submitting || !isActive()) return;
				const choice = {
					what: selectedMode,
					force: willOverwriteConflicts(),
					previewToken,
				};
				submitting = true;
				updateConfirmState();
				void (async () => {
					const outcome = await onConfirm(choice);
					if (!isActive()) {
						finish();
						return;
					}
					submitting = false;
					if (outcome.ok) {
						finish();
						return;
					}
					if (outcome.retryPreview) {
						void loadPreview(outcome.message);
						return;
					}
					finish();
					options.onError(outcome.message, outcome.recovery);
				})();
			});

			dialog.showModal();
			void loadPreview();
		});
	};

	const runRewind = async (sessionId: string, target: HistoryAskedTarget, inspection: HistoryInspection) => {
		if (actionBusy || options.getSessionId() !== sessionId) return;
		await openRewindDialog(sessionId, target, inspection, async (choice) => {
			if (actionBusy || disposed || options.getSessionId() !== sessionId) {
				return { ok: false, retryPreview: false, message: "The session changed." };
			}
			actionBusy = true;
			options.onNoticeClear?.();
			try {
				await options.flushDraft();
				if (disposed || options.getSessionId() !== sessionId) {
					return { ok: false, retryPreview: false, message: "The session changed." };
				}
				const result = await unwrap(() =>
					options.bridge.historyRewind({
						sessionId,
						n: target.n,
						what: choice.what,
						...(choice.force ? { force: true } : {}),
						...(choice.previewToken ? { expectedPreviewToken: choice.previewToken } : {}),
						draftVersion: options.getDraftVersion(),
						expectedText: target.text,
						expectedCount: inspection.askedCount,
						expectedTranscriptSha: inspection.transcriptSha,
					}),
				);
				if (disposed || options.getSessionId() !== sessionId) return { ok: true };
				options.applyView(result.view);
				if (result.draft) {
					options.applyDraft(sessionId, result.draft);
				}
				if (result.overwritten.length > 0) {
					showPutBackBanner(sessionId, result.overwritten, true);
				} else if (choice.what === "code" || choice.what === "both") {
					hidePutBackBanner();
					options.onInfo?.(
						result.conversation
							? "Rewound."
							: `${result.fileCount} file${result.fileCount === 1 ? "" : "s"} restored.`,
					);
				}
				options.focusComposer();
				return { ok: true };
			} catch (error) {
				const { message, recovery } = errorDetails(error);
				const retryPreview =
					/Files changed since the preview|changed after the agent edited/i.test(message);
				return { ok: false, retryPreview, message, ...(recovery ? { recovery } : {}) };
			} finally {
				actionBusy = false;
			}
		});
	};

	const runBranch = async (sessionId: string, target: HistoryAskedTarget, inspection: HistoryInspection) => {
		if (actionBusy || options.getSessionId() !== sessionId) return;
		actionBusy = true;
		options.onNoticeClear?.();
		try {
			await options.flushDraft();
			if (disposed || options.getSessionId() !== sessionId) return;
			const result = await unwrap(() =>
				options.bridge.historyBranch({
					sessionId,
					n: target.n,
					expectedText: target.text,
					expectedCount: inspection.askedCount,
					expectedTranscriptSha: inspection.transcriptSha,
				}),
			);
			if (disposed || options.getSessionId() !== sessionId) return;
			options.applyView(result.view);
			options.focusComposer();
		} catch (error) {
			if (disposed || options.getSessionId() !== sessionId) return;
			const { message, recovery } = errorDetails(error);
			options.onError(message, recovery);
		} finally {
			actionBusy = false;
		}
	};

	const runTryAgain = async (
		sessionId: string,
		inspection: HistoryInspection,
	) => {
		const target = inspection.tryAgain;
		if (!target || actionBusy || options.getSessionId() !== sessionId) return;
		actionBusy = true;
		options.onNoticeClear?.();
		try {
			await options.flushDraft();
			if (disposed || options.getSessionId() !== sessionId) return;
			const result = await unwrap(() =>
				options.bridge.historyTryAgain({
					sessionId,
					n: target.n,
					draftVersion: options.getDraftVersion(),
					expectedText: target.text,
					expectedCount: inspection.askedCount,
					expectedTranscriptSha: inspection.transcriptSha,
				}),
			);
			if (disposed || options.getSessionId() !== sessionId) return;
			options.applyView(result.view);
			if (result.kind === "send_failed") {
				if (result.draft) {
					options.applyDraft(sessionId, result.draft);
				}
				options.onError(result.error, result.recovery);
			}
			options.focusComposer();
		} catch (error) {
			if (disposed || options.getSessionId() !== sessionId) return;
			const { message, recovery } = errorDetails(error);
			options.onError(message, recovery);
		} finally {
			actionBusy = false;
		}
	};

	const decorate = (state: HistoryActionsSyncState, inspection: HistoryInspection) => {
		const disabled = state.running || state.externalLocked || inspection.busy;
		const key = historyDecorationKey(inspection, disabled);
		if (
			state.timeline.dataset.historyDecorationKey === key &&
			(inspection.asked.length === 0 || state.timeline.querySelector(".history-actions-bar") !== null)
		) {
			return;
		}
		clearDecorations(state.timeline);
		const fallbackUsers = Array.from(state.timeline.querySelectorAll<HTMLElement>(":scope > article.message.user"));

		inspection.asked.forEach((target, idx) => {
			const userNode = resolveUserNode(state, target, fallbackUsers, idx);
			if (userNode) {
				const bar = el("div", "", "history-actions-bar");
				const rewindBtn = el("button", "", "history-action history-rewind");
				rewindBtn.type = "button";
				rewindBtn.dataset.historyAction = "rewind";
				rewindBtn.dataset.historyN = String(target.n);
				refreshHistoryActionCopy(rewindBtn);
				rewindBtn.disabled = disabled;
				rewindBtn.addEventListener("click", () => void runRewind(inspection.sessionId, target, inspection));
				bar.append(rewindBtn);
				userNode.append(bar);
			}

			const replyNode = resolveReplyNode(state, target);
			if (replyNode) {
				const foot = el("div", "", "history-actions-bar history-reply-foot");
				const branchBtn = el("button", "", "history-action history-branch");
				branchBtn.type = "button";
				branchBtn.dataset.historyAction = "branch";
				branchBtn.dataset.historyN = String(target.n);
				refreshHistoryActionCopy(branchBtn);
				branchBtn.disabled = disabled;
				branchBtn.addEventListener("click", () => void runBranch(inspection.sessionId, target, inspection));
				foot.append(branchBtn);
				replyNode.append(foot);
			}
		});

		if (inspection.tryAgain) {
			const failureNode = resolveFailureNode(state, inspection.tryAgain.entryIndex);
			if (failureNode) {
				for (const existing of failureNode.querySelectorAll<HTMLButtonElement>("button")) {
					const label = existing.textContent?.trim();
					if ((label === "Try again" || label === "Continue failed request") && !existing.dataset.historyAction) {
						existing.textContent = "Continue failed request";
						existing.dataset.historyAction = "continue-failed";
					}
				}
				const wrap = el("div", "", "history-try-again-wrap");
				const row = el("div", "", "history-failure-actions");
				const againBtn = el("button", "", "outline history-action history-try-again");
				againBtn.type = "button";
				againBtn.dataset.historyAction = "try-again";
				againBtn.dataset.historyN = String(inspection.tryAgain.n);
				refreshHistoryActionCopy(againBtn);
				againBtn.disabled = disabled;
				againBtn.addEventListener("click", () => void runTryAgain(inspection.sessionId, inspection));
				row.append(againBtn);
				const note = el(
					"p",
					t("Rewind the conversation to before your last message and send it again. Existing workspace files stay as they are.", "回到上一条消息之前，再发一次。保留当前工作区文件。"),
					"note",
				);
				wrap.append(row, note);
				const firstButton = failureNode.querySelector("button");
				if (firstButton) failureNode.insertBefore(wrap, firstButton);
				else failureNode.append(wrap);
			}
		}
		state.timeline.dataset.historyDecorationKey = key;
	};

	return {
		sync(state: HistoryActionsSyncState): void {
			if (disposed) return;
			const generation = ++syncGeneration;
			const sessionId = state.sessionId;
			if (!sessionId) {
				closeDialog();
				hidePutBackBanner();
				clearDecorations(state.timeline);
				return;
			}
			if (activeDialog && options.getSessionId() !== sessionId) {
				closeDialog();
			}
			if (putBackBanner && putBackBanner.dataset.sessionId !== sessionId) {
				hidePutBackBanner();
			}
			if (state.running) {
				hidePutBackBanner();
				clearDecorations(state.timeline);
				return;
			}
			void unwrap(() => options.bridge.historyInspect(sessionId))
				.then((inspection) => {
					if (disposed || generation !== syncGeneration || options.getSessionId() !== sessionId) return;
					decorate(state, inspection);
					if (inspection.overwrittenPaths.length > 0 && !inspection.busy && !state.externalLocked) {
						showPutBackBanner(sessionId, inspection.overwrittenPaths, false);
					} else {
						hidePutBackBanner();
					}
				})
				.catch(() => {
					// Inspection is read-only; leave existing timeline intact if unavailable.
				});
		},
		dispose(): void {
			disposed = true;
			closeDialog();
			hidePutBackBanner();
		},
	};
}
