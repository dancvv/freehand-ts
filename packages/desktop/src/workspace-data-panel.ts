import type { PlanLimitsItem } from "@freehandts/host";
import { el as node, errorMessage } from "./dom.js";
import { renderSettingsPlanLimitsBlock } from "./plan-limits-ui.js";
import type { DesktopBridge } from "./protocol.js";
import type {
	ConfigHealthEntry,
	WorkspaceDataSnapshot,
	WorkspaceOwnershipEntry,
} from "./workspace-data-protocol.js";

function formatBytes(bytes: number | null): string {
	if (bytes === null) return "Unknown";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function joinDestPath(parent: string, folderName: string): string {
	const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
	const trimmedParent = parent.endsWith(sep) ? parent.slice(0, -1) : parent;
	const cleanName = folderName.replace(/^[\\/]+/, "");
	return `${trimmedParent}${sep}${cleanName}`;
}

export interface WorkspaceDataPanelCallbacks {
	readonly onConfigRepaired: () => void;
}

export class WorkspaceDataPanel {
	private snapshot: WorkspaceDataSnapshot | null = null;
	private planLimitsItems: readonly PlanLimitsItem[] = [];
	private planLimitsLoading = false;
	private planLimitsError = "";
	private planLimitsSeq = 0;
	private requestSeq = 0;
	private busy = false;
	private statusText = "";
	private statusKind: "info" | "error" = "info";
	private activePromote: {
		readonly workspaceId: string;
		mode: "copy" | "move";
		parentDir: string;
		folderName: string;
		confirmed: boolean;
		lastMoveError: string | null;
	} | null = null;
	private activeCleanup: { readonly workspaceId: string; typedId: string } | null = null;
	private pendingRepair: ConfigHealthEntry | null = null;

	public constructor(
		private readonly api: DesktopBridge,
		private readonly root: HTMLElement,
		private readonly callbacks: WorkspaceDataPanelCallbacks,
	) {}

	public async refresh(): Promise<void> {
		const seq = ++this.requestSeq;
		this.renderLoading();
		void this.refreshPlanLimits(false);
		try {
			const reply = await this.api.workspaceDataSnapshot();
			if (seq !== this.requestSeq) return;
			if (!reply.ok) {
				this.setStatus(reply.error, "error");
				this.render();
				return;
			}
			this.snapshot = reply.data;
			this.render();
		} catch (error) {
			if (seq !== this.requestSeq) return;
			this.setStatus(errorMessage(error), "error");
			this.render();
		}
	}

	public async refreshPlanLimits(fresh: boolean): Promise<void> {
		const seq = ++this.planLimitsSeq;
		this.planLimitsLoading = true;
		this.planLimitsError = "";
		if (this.snapshot) this.render();
		try {
			const reply = await this.api.planLimits({ fresh });
			if (seq !== this.planLimitsSeq) return;
			this.planLimitsLoading = false;
			if (!reply.ok) {
				this.planLimitsError = reply.error;
			} else {
				this.planLimitsItems = reply.data.items;
			}
			if (this.snapshot) this.render();
		} catch (error) {
			if (seq !== this.planLimitsSeq) return;
			this.planLimitsLoading = false;
			this.planLimitsError = errorMessage(error);
			if (this.snapshot) this.render();
		}
	}

	public resetForms(): void {
		this.activePromote = null;
		this.activeCleanup = null;
		this.pendingRepair = null;
		this.statusText = "";
		this.statusKind = "info";
	}

	private setStatus(text: string, kind: "info" | "error" = "info"): void {
		this.statusText = text;
		this.statusKind = kind;
	}

	private renderLoading(): void {
		if (this.snapshot) return;
		this.root.replaceChildren(
			node("h3", "Data, Workspaces & Service Health", "section-label"),
			node("p", "Loading workspace storage and diagnostics…", "field-hint"),
		);
	}

	private render(): void {
		const frag = document.createDocumentFragment();
		const head = node("div", undefined, "settings-section-head");
		head.append(node("h3", "Data, Workspaces & Service Health", "section-label"));
		const refreshBtn = node("button", "Refresh", "outline");
		refreshBtn.type = "button";
		refreshBtn.id = "wd-refresh";
		refreshBtn.disabled = this.busy;
		refreshBtn.addEventListener("click", () => void this.refresh());
		head.append(refreshBtn);
		frag.append(head);

		if (this.statusText) {
			const banner = node("p", this.statusText, this.statusKind === "error" ? "settings-error wd-banner" : "wd-status-banner");
			banner.setAttribute("role", this.statusKind === "error" ? "alert" : "status");
			banner.id = "wd-status";
			frag.append(banner);
		}

		if (!this.snapshot) {
			this.root.replaceChildren(frag);
			return;
		}

		frag.append(
			renderSettingsPlanLimitsBlock(this.planLimitsItems, {
				loading: this.planLimitsLoading,
				error: this.planLimitsError,
				onRefresh: () => void this.refreshPlanLimits(true),
			}),
		);
		frag.append(this.renderWorkspacesSection(this.snapshot.workspaces));
		frag.append(this.renderDraftsSection());
		frag.append(this.renderHealthSection());
		this.root.replaceChildren(frag);
	}

	private renderWorkspacesSection(workspaces: readonly WorkspaceOwnershipEntry[]): HTMLElement {
		const box = node("div", undefined, "wd-block");
		box.id = "wd-workspaces";
		box.append(
			node("h4", "No-project workspaces & ownership", "wd-heading"),
			node(
				"p",
				"Each No-project conversation keeps a persistent folder under ~/.freehandts/workspaces/. Deleting a chat does not delete its files; only unowned folders with zero active, archived, forked, or Trash references can be cleaned up.",
				"field-hint",
			),
		);

		if (workspaces.length === 0) {
			box.append(node("p", "No standalone workspace folders yet.", "wd-empty"));
			return box;
		}

		const list = node("div", undefined, "wd-list");
		for (const ws of workspaces) {
			list.append(this.renderWorkspaceCard(ws));
		}
		box.append(list);
		return box;
	}

	private renderWorkspaceCard(ws: WorkspaceOwnershipEntry): HTMLElement {
		const card = node("div", undefined, "wd-card");
		card.dataset.workspaceId = ws.id;

		const top = node("div", undefined, "wd-card-head");
		const titleWrap = node("div", undefined, "wd-card-meta");
		titleWrap.append(
			node("strong", ws.id, "wd-mono"),
			node(
				"span",
				`${ws.files}${ws.partial ? "+" : ""} files · ${formatBytes(ws.bytes)}`,
				"wd-sub",
			),
		);
		top.append(titleWrap);

		const badge = node(
			"span",
			ws.ownershipUncertain ? "Ownership uncertain" : ws.owners.length === 0 ? "Unowned" : `${ws.owners.length} owner${ws.owners.length === 1 ? "" : "s"}`,
			ws.ownershipUncertain ? "wd-pill wd-owner-trash" : ws.owners.length === 0 ? "wd-pill wd-pill-free" : "wd-pill wd-pill-owned",
		);
		top.append(badge);
		card.append(top);

		const ownersWrap = node("div", undefined, "wd-owners");
		if (ws.owners.length === 0) {
			ownersWrap.append(
				node(
					"span",
					ws.ownershipUncertain
						? "Ownership could not be fully verified; destructive actions are paused while Copy remains available."
						: "No sessions or Trash entries reference this folder.",
					"wd-sub",
				),
			);
		} else {
			for (const owner of ws.owners) {
				const tags = [
					owner.trash ? "Trash" : owner.archived ? "Archived" : "Active",
					...(owner.running ? ["Running"] : []),
					...(owner.externalLocked ? ["External"] : []),
					...(owner.matchKind !== "exact" ? [owner.matchKind] : []),
				];
				const chip = node("span", `${owner.title} (${tags.join(" · ")})`, owner.trash ? "wd-owner wd-owner-trash" : "wd-owner");
				chip.title = `Session ID: ${owner.id}`;
				ownersWrap.append(chip);
			}
		}
		card.append(ownersWrap);

		const actions = node("div", undefined, "wd-actions");

		const copyBtn = node("button", "Copy to project…", "outline");
		copyBtn.type = "button";
		copyBtn.disabled = this.busy || !ws.canCopy;
		copyBtn.addEventListener("click", () => {
			this.activeCleanup = null;
			this.activePromote = { workspaceId: ws.id, mode: "copy", parentDir: "", folderName: ws.id, confirmed: false, lastMoveError: null };
			this.render();
		});
		actions.append(copyBtn);

		const moveBtn = node("button", "Move to project…", "outline");
		moveBtn.type = "button";
		moveBtn.disabled = this.busy || !ws.canMove;
		if (ws.moveBlockedReason) moveBtn.title = ws.moveBlockedReason;
		moveBtn.addEventListener("click", () => {
			this.activeCleanup = null;
			this.activePromote = { workspaceId: ws.id, mode: "move", parentDir: "", folderName: ws.id, confirmed: false, lastMoveError: null };
			this.render();
		});
		actions.append(moveBtn);

		const openBtn = node("button", "Open folder", "outline");
		openBtn.type = "button";
		openBtn.disabled = this.busy;
		openBtn.addEventListener("click", () => void this.runOpenFolder(ws.id));
		actions.append(openBtn);

		const cleanBtn = node("button", "Remove workspace", "outline wd-danger-btn");
		cleanBtn.type = "button";
		cleanBtn.disabled = this.busy || !ws.canClean;
		if (ws.cleanBlockedReason) cleanBtn.title = ws.cleanBlockedReason;
		cleanBtn.addEventListener("click", () => {
			this.activePromote = null;
			this.activeCleanup = { workspaceId: ws.id, typedId: "" };
			this.render();
		});
		actions.append(cleanBtn);

		card.append(actions);

		if (ws.moveBlockedReason && ws.owners.length > 0) {
			card.append(node("p", ws.moveBlockedReason, "field-hint"));
		} else if (ws.cleanBlockedReason) {
			card.append(node("p", ws.cleanBlockedReason, "field-hint"));
		}

		if (this.activePromote && this.activePromote.workspaceId === ws.id) {
			card.append(this.renderPromoteForm(this.activePromote));
		}
		if (this.activeCleanup && this.activeCleanup.workspaceId === ws.id) {
			card.append(this.renderCleanupForm(this.activeCleanup));
		}

		return card;
	}

	private renderPromoteForm(state: NonNullable<WorkspaceDataPanel["activePromote"]>): HTMLElement {
		const form = node("div", undefined, "wd-subform");
		form.dataset.role = "promote-form";
		const heading = state.mode === "move"
			? "Move workspace files to a new project folder"
			: "Copy workspace files to a new project folder";
		form.append(
			node("strong", heading),
			node(
				"p",
				state.mode === "move"
					? "Moves files to a brand-new folder that does not yet exist. Cross-volume moves only remove the original when the host can verify full metadata preservation; otherwise the original is retained and you can use Copy or open the folder in your system file manager."
					: "Copies regular files into a brand-new folder without overwriting anything or touching the original workspace.",
				"field-hint",
			),
		);

		const parentRow = node("div", undefined, "wd-input-row");
		const parentInput = node("input");
		parentInput.type = "text";
		parentInput.value = state.parentDir;
		parentInput.placeholder = "Choose destination parent folder…";
		parentInput.setAttribute("aria-label", "Destination parent folder");
		parentInput.addEventListener("input", () => { state.parentDir = parentInput.value; });

		const browseBtn = node("button", "Choose folder…", "outline");
		browseBtn.type = "button";
		browseBtn.disabled = this.busy;
		browseBtn.addEventListener("click", () => {
			void (async () => {
				const picked = await this.api.workspaceDataPickDestination(state.parentDir || undefined);
				if (picked.ok && picked.data) {
					state.parentDir = picked.data;
					this.render();
				}
			})();
		});
		parentRow.append(parentInput, browseBtn);
		form.append(parentRow);

		const nameLabel = node("label", "New folder name");
		const nameInput = node("input");
		nameInput.type = "text";
		nameInput.value = state.folderName;
		nameInput.setAttribute("aria-label", "New destination folder name");
		nameInput.addEventListener("input", () => { state.folderName = nameInput.value; });
		nameLabel.append(nameInput);
		form.append(nameLabel);

		if (state.mode === "move") {
			const confirmLabel = node("label", undefined, "settings-checkbox");
			const checkbox = node("input");
			checkbox.type = "checkbox";
			checkbox.checked = state.confirmed;
			checkbox.addEventListener("change", () => { state.confirmed = checkbox.checked; });
			confirmLabel.append(checkbox, "I understand moving empties this workspace while keeping the original conversation.");
			form.append(confirmLabel);
		}

		const buttons = node("div", undefined, "settings-inline-actions");
		const cancelBtn = node("button", "Cancel", "quiet");
		cancelBtn.type = "button";
		cancelBtn.addEventListener("click", () => {
			this.activePromote = null;
			this.render();
		});
		const submitBtn = node("button", state.mode === "move" ? "Move files" : "Copy files", "primary");
		submitBtn.type = "button";
		submitBtn.disabled = this.busy;
		submitBtn.addEventListener("click", () => {
			const parent = state.parentDir.trim();
			const folder = state.folderName.trim();
			if (!parent || !folder) {
				this.setStatus("Choose a parent folder and enter a new folder name.", "error");
				this.render();
				return;
			}
			const destination = joinDestPath(parent, folder);
			void this.runPromote(state.workspaceId, destination, state.mode, state.confirmed);
		});
		buttons.append(cancelBtn, submitBtn);
		form.append(buttons);

		if (state.mode === "move" && state.lastMoveError) {
			const recovery = node("div", undefined, "settings-inline-actions");
			recovery.dataset.role = "move-fallback-actions";
			const switchCopyBtn = node("button", "Switch to Copy", "outline");
			switchCopyBtn.type = "button";
			switchCopyBtn.disabled = this.busy;
			switchCopyBtn.addEventListener("click", () => {
				state.mode = "copy";
				state.confirmed = false;
				state.lastMoveError = null;
				this.setStatus("Switched to Copy; original workspace files remain untouched.");
				this.render();
			});
			const openFolderBtn = node("button", "Open in file manager", "outline");
			openFolderBtn.type = "button";
			openFolderBtn.disabled = this.busy;
			openFolderBtn.addEventListener("click", () => void this.runOpenFolder(state.workspaceId));
			recovery.append(switchCopyBtn, openFolderBtn);
			form.append(recovery);
		}
		return form;
	}

	private renderCleanupForm(state: NonNullable<WorkspaceDataPanel["activeCleanup"]>): HTMLElement {
		const form = node("div", undefined, "wd-subform");
		form.dataset.role = "cleanup-form";
		form.append(
			node("strong", `Permanently delete unowned workspace ${state.workspaceId}`),
			node("p", `Type "${state.workspaceId}" to confirm permanently removing this folder from disk.`, "field-hint"),
		);
		const input = node("input");
		input.type = "text";
		input.value = state.typedId;
		input.placeholder = state.workspaceId;
		input.setAttribute("aria-label", "Confirm workspace ID");
		input.addEventListener("input", () => { state.typedId = input.value; });
		form.append(input);

		const buttons = node("div", undefined, "settings-inline-actions");
		const cancelBtn = node("button", "Cancel", "quiet");
		cancelBtn.type = "button";
		cancelBtn.addEventListener("click", () => {
			this.activeCleanup = null;
			this.render();
		});
		const removeBtn = node("button", "Delete permanently", "primary");
		removeBtn.type = "button";
		removeBtn.disabled = this.busy;
		removeBtn.addEventListener("click", () => {
			void this.runCleanup(state.workspaceId, state.typedId.trim());
		});
		buttons.append(cancelBtn, removeBtn);
		form.append(buttons);
		return form;
	}

	private renderDraftsSection(): HTMLElement {
		const health = this.snapshot!.health;
		const box = node("div", undefined, "wd-block");
		box.id = "wd-drafts";
		const row = node("div", undefined, "settings-section-head");
		row.append(node("h4", "Draft backup & export", "wd-heading"));
		const exportBtn = node("button", "Export drafts…", "outline");
		exportBtn.type = "button";
		exportBtn.id = "wd-export-drafts";
		exportBtn.disabled = this.busy;
		exportBtn.addEventListener("click", () => void this.runExportDrafts());
		row.append(exportBtn);
		box.append(
			row,
			node(
				"p",
				`${health.draftsCount} saved draft${health.draftsCount === 1 ? "" : "s"}${health.unreadableDraftsCount > 0 ? ` · ${health.unreadableDraftsCount} unreadable draft file(s)` : ""}. Exports draft text, attachment names and comments as JSON without API keys or secrets.`,
				"field-hint",
			),
		);
		return box;
	}

	private renderHealthSection(): HTMLElement {
		const health = this.snapshot!.health;
		const box = node("div", undefined, "wd-block");
		box.id = "wd-health";

		const head = node("div", undefined, "settings-section-head");
		head.append(node("h4", "Service health, diagnostics & config recovery", "wd-heading"));
		const copyBtn = node("button", "Copy diagnostics", "outline");
		copyBtn.type = "button";
		copyBtn.id = "wd-copy-diagnostics";
		copyBtn.disabled = this.busy;
		copyBtn.addEventListener("click", () => {
			void (async () => {
				const res = await this.api.copyCode(health.copyableSummary);
				if (res.ok) {
					this.setStatus("Sanitized diagnostics copied to clipboard.");
					this.render();
				}
			})();
		});
		head.append(copyBtn);
		box.append(head);

		const dl = node("dl", undefined, "readings wd-readings");
		const pairs: readonly (readonly [string, string])[] = [
			["Version", `${health.appVersion} (Node ${health.nodeVersion})`],
			["FreeHandTS home", health.homeDir],
			["Disk free", formatBytes(health.diskFreeBytes)],
			["Git available", health.gitAvailable ? "Yes" : "No"],
			["Sessions", `${health.sessionsCount} active · ${health.archivedCount} archived · ${health.trashCount} Trash`],
			["Workspaces", `${health.workspacesCount} total · ${health.unownedWorkspacesCount} unowned`],
			["Active runtime", `${health.runningSessionsCount} running turns · ${health.runningTerminalsCount} terminals`],
		];
		for (const [label, value] of pairs) {
			const row = node("div");
			row.append(node("dt", label), node("dd", value));
			dl.append(row);
		}
		box.append(dl);

		const configsList = node("div", undefined, "wd-configs");
		for (const cfg of health.configs) {
			const row = node("div", undefined, "wd-config-row");
			row.dataset.configTarget = cfg.target;
			row.dataset.configStatus = cfg.status;
			const info = node("div", undefined, "wd-card-meta");
			info.append(
				node("strong", cfg.label),
				node("span", cfg.error ? `${cfg.status.toUpperCase()}: ${cfg.error}` : `${cfg.status.toUpperCase()} · ${cfg.path}`, "wd-sub"),
			);
			row.append(info);
			if (cfg.canRepair) {
				const repairBtn = node("button", "Back up & repair", "outline wd-danger-btn");
				repairBtn.type = "button";
				repairBtn.dataset.repairTarget = cfg.target;
				repairBtn.disabled = this.busy;
				repairBtn.addEventListener("click", () => {
					this.pendingRepair = cfg;
					this.render();
				});
				row.append(repairBtn);
			}
			configsList.append(row);
		}
		box.append(configsList);

		if (this.pendingRepair) {
			const target = this.pendingRepair;
			const confirmBox = node("div", undefined, "wd-subform");
			confirmBox.dataset.role = "repair-confirm";
			confirmBox.append(
				node("strong", `Back up and repair ${target.label}?`),
				node(
					"p",
					"The corrupt file will be moved to a timestamped *.recovery-*.json backup in the same directory first, then replaced with an empty {} configuration.",
					"field-hint",
				),
			);
			const btns = node("div", undefined, "settings-inline-actions");
			const cancel = node("button", "Cancel", "quiet");
			cancel.type = "button";
			cancel.addEventListener("click", () => { this.pendingRepair = null; this.render(); });
			const confirm = node("button", "Confirm backup & repair", "primary");
			confirm.type = "button";
			confirm.id = "wd-confirm-repair";
			confirm.disabled = this.busy;
			confirm.addEventListener("click", () => void this.runRepair(target.target));
			btns.append(cancel, confirm);
			confirmBox.append(btns);
			box.append(confirmBox);
		}

		return box;
	}

	private async runBusy(work: () => Promise<void>, onError?: (message: string) => void): Promise<void> {
		this.busy = true;
		this.render();
		try {
			await work();
		} catch (error) {
			const message = errorMessage(error);
			onError?.(message);
			this.setStatus(message, "error");
		} finally {
			this.busy = false;
			this.render();
		}
	}

	private async runPromote(workspaceId: string, destination: string, mode: "copy" | "move", confirm: boolean): Promise<void> {
		await this.runBusy(
			async () => {
				const reply = await this.api.workspaceDataPromote({ workspaceId, destination, mode, confirm });
				if (!reply.ok) throw new Error(reply.error);
				this.activePromote = null;
				const skippedNote = reply.data.skippedSymlinks > 0 ? ` (${reply.data.skippedSymlinks} symlink(s) skipped)` : "";
				this.setStatus(
					`${mode === "move" ? "Moved" : "Copied"} ${reply.data.copiedFiles} file(s) to ${reply.data.destination}${skippedNote}. Original conversation unchanged.`,
				);
				await this.refresh();
			},
			(message) => {
				if (mode === "move" && this.activePromote && this.activePromote.workspaceId === workspaceId) {
					this.activePromote.lastMoveError = message;
				}
			},
		);
	}

	private async runOpenFolder(workspaceId: string): Promise<void> {
		await this.runBusy(async () => {
			const reply = await this.api.workspaceDataOpenFolder(workspaceId);
			if (!reply.ok) throw new Error(reply.error);
			this.setStatus(`Opened workspace folder ${reply.data} in system file manager.`);
		});
	}

	private async runCleanup(workspaceId: string, confirm: string): Promise<void> {
		await this.runBusy(async () => {
			const reply = await this.api.workspaceDataCleanup({ workspaceId, confirm });
			if (!reply.ok) throw new Error(reply.error);
			this.activeCleanup = null;
			this.setStatus(`Removed unowned workspace ${reply.data.workspaceId}.`);
			await this.refresh();
		});
	}

	private async runExportDrafts(): Promise<void> {
		await this.runBusy(async () => {
			const reply = await this.api.workspaceDataExportDrafts();
			if (!reply.ok) throw new Error(reply.error);
			if (reply.data.kind === "saved") {
				this.setStatus(`Exported ${reply.data.draftsCount} draft(s) to ${reply.data.path}.`);
			}
		});
	}

	private async runRepair(target: ConfigHealthEntry["target"]): Promise<void> {
		await this.runBusy(async () => {
			const reply = await this.api.workspaceDataRepairConfig({ target, confirm: true });
			if (!reply.ok) throw new Error(reply.error);
			this.pendingRepair = null;
			this.setStatus(`Backed up corrupt config to ${reply.data.backupPath} and reset ${reply.data.repairedPath}.`);
			await this.refresh();
			this.callbacks.onConfigRepaired();
		});
	}
}
