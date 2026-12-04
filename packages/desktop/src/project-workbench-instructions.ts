import type { DesktopBridge, ProjectRule, ProjectWorkbenchContext, WorkspaceInstructions } from "./protocol.js";
import type { ProjectWorkbenchState } from "./project-workbench.js";

type InstructionEntry = WorkspaceInstructions["entries"][number];
type RuleExpected = Pick<ProjectRule, "name" | "version">;

type CatalogueState =
	| { readonly kind: "idle" }
	| { readonly kind: "loading"; readonly data: WorkspaceInstructions | null }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "ready"; readonly data: WorkspaceInstructions };

type ConflictState =
	| { readonly kind: "none" }
	| { readonly kind: "error"; readonly message: string; readonly checking: boolean }
	| { readonly kind: "inspected"; readonly message: string; readonly fresh: ProjectRule };

type RuleViewState =
	| { readonly kind: "idle" }
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "summary"; readonly rule: ProjectRule; readonly notice: string | null }
	| {
			readonly kind: "editing";
			readonly expected: RuleExpected;
			readonly baseText: string;
			readonly draft: string;
			readonly saving: boolean;
			readonly notice: string | null;
			readonly conflict: ConflictState;
	  };

interface SavedDraft {
	readonly expected: RuleExpected;
	readonly baseText: string;
	readonly draft: string;
}

const INSTRUCTION_GROUPS: readonly {
	readonly kind: InstructionEntry["kind"];
	readonly title: string;
	readonly subtitle: string;
	readonly empty: string;
}[] = [
	{
		kind: "user",
		title: "User instructions",
		subtitle: "Global · Read-only",
		empty: "No user instruction files discovered.",
	},
	{
		kind: "project",
		title: "Project instructions",
		subtitle: "Workspace and ancestors · Ancestors read-only",
		empty: "No project instruction files discovered.",
	},
	{
		kind: "skill",
		title: "Skills",
		subtitle: "Discovered skills · Read-only",
		empty: "No skills discovered.",
	},
];

const INSTRUCTIONS_BODY_HTML = `
<section class="wb-card" aria-label="Instruction policy and eligibility">
	<dl class="wb-policy-list"></dl>
	<p class="wb-callout"></p>
</section>
<section class="wb-card wb-rule-section" aria-label="Working-folder rule">
	<div class="wb-section-head">
		<h3>Working-folder rule</h3>
		<span class="wb-badge" data-role="rule-badge">Read-only</span>
	</div>
	<div class="wb-rule-summary"></div>
	<div class="wb-rule-editor" hidden>
		<div class="wb-rule-editor-meta">
			<strong class="wb-rule-editor-title"></strong>
			<code class="wb-root-path" data-role="editor-path"></code>
		</div>
		<p class="wb-rule-status" role="status" hidden></p>
		<div class="wb-rule-conflict" role="alert" hidden></div>
		<label class="sr-only" for="wb-rule-textarea">Working-folder rule content</label>
		<textarea id="wb-rule-textarea" class="wb-rule-textarea" spellcheck="false" rows="10"></textarea>
		<div class="wb-rule-actions">
			<button type="button" class="primary" data-role="rule-save">Save rule</button>
			<button type="button" class="quiet" data-role="rule-cancel">Cancel</button>
		</div>
	</div>
</section>
<p class="wb-list-status" role="status"></p>
<p class="wb-inline-error" role="alert" hidden></p>
<div class="wb-inst-groups"></div>`;

let bodyTemplate: HTMLTemplateElement | null = null;

function cloneBody(): DocumentFragment {
	if (!bodyTemplate) {
		bodyTemplate = document.createElement("template");
		bodyTemplate.innerHTML = INSTRUCTIONS_BODY_HTML;
	}
	return bodyTemplate.content.cloneNode(true) as DocumentFragment;
}

function req<T extends Element>(root: ParentNode, selector: string): T {
	const node = root.querySelector<T>(selector);
	if (!node) throw new Error(`Missing instructions workbench element: ${selector}`);
	return node;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text?: string,
	className?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function draftKey(context: ProjectWorkbenchContext | null): string | null {
	if (!context) return null;
	return context.target.kind === "session"
		? JSON.stringify(["session", context.target.sessionId, context.cwd])
		: JSON.stringify(["folder", context.cwd]);
}

function folderTrustLabel(trust: boolean | null): string {
	if (trust === true) return "Trusted";
	if (trust === false) return "Untrusted";
	return "Undecided";
}

export class ProjectWorkbenchInstructions {
	private readonly api: DesktopBridge;

	private readonly policyList: HTMLDListElement;
	private readonly eligibilityCallout: HTMLElement;
	private readonly ruleBadge: HTMLElement;
	private readonly ruleSummaryHost: HTMLElement;
	private readonly ruleEditorHost: HTMLElement;
	private readonly ruleEditorHeading: HTMLElement;
	private readonly ruleEditorPath: HTMLElement;
	private readonly ruleStatusLine: HTMLElement;
	private readonly ruleConflictBox: HTMLElement;
	private readonly ruleTextarea: HTMLTextAreaElement;
	private readonly ruleSaveButton: HTMLButtonElement;
	private readonly ruleCancelButton: HTMLButtonElement;
	private readonly listStatus: HTMLElement;
	private readonly errorBox: HTMLElement;
	private readonly groupsHost: HTMLElement;

	private readonly drafts = new Map<string, SavedDraft>();

	private state: ProjectWorkbenchState;
	private currentKey = "none";
	private scopeGen = 0;
	private instructionsSeq = 0;
	private ruleSeq = 0;
	private stale = false;

	private catalogue: CatalogueState = { kind: "idle" };
	private ruleState: RuleViewState = { kind: "idle" };
	private lastRule: ProjectRule | null = null;
	private ruleTriggerButton: HTMLButtonElement | null = null;

	public constructor(host: HTMLElement, api: DesktopBridge, initialState: ProjectWorkbenchState) {
		this.api = api;
		this.state = initialState;

		const frag = cloneBody();
		this.policyList = req<HTMLDListElement>(frag, ".wb-policy-list");
		this.eligibilityCallout = req<HTMLElement>(frag, ".wb-callout");
		this.ruleBadge = req<HTMLElement>(frag, '[data-role="rule-badge"]');
		this.ruleSummaryHost = req<HTMLElement>(frag, ".wb-rule-summary");
		this.ruleEditorHost = req<HTMLElement>(frag, ".wb-rule-editor");
		this.ruleEditorHeading = req<HTMLElement>(frag, ".wb-rule-editor-title");
		this.ruleEditorPath = req<HTMLElement>(frag, '[data-role="editor-path"]');
		this.ruleStatusLine = req<HTMLElement>(frag, ".wb-rule-status");
		this.ruleConflictBox = req<HTMLElement>(frag, ".wb-rule-conflict");
		this.ruleTextarea = req<HTMLTextAreaElement>(frag, ".wb-rule-textarea");
		this.ruleSaveButton = req<HTMLButtonElement>(frag, '[data-role="rule-save"]');
		this.ruleCancelButton = req<HTMLButtonElement>(frag, '[data-role="rule-cancel"]');
		this.listStatus = req<HTMLElement>(frag, ".wb-list-status");
		this.errorBox = req<HTMLElement>(frag, ".wb-inline-error");
		this.groupsHost = req<HTMLElement>(frag, ".wb-inst-groups");
		host.append(frag);

		this.ruleEditorHost.addEventListener("keydown", (event) => this.onRuleEditorKeydown(event));
		this.ruleTextarea.addEventListener("input", () => this.onDraftInput());
		this.ruleSaveButton.addEventListener("click", () => void this.saveCurrentRule());
		this.ruleCancelButton.addEventListener("click", () => this.closeRuleEditor(true));

		this.paintAll();
	}

	public resetForScope(state: ProjectWorkbenchState, key: string, scopeGen: number): void {
		this.state = state;
		this.currentKey = key;
		this.scopeGen = scopeGen;
		this.instructionsSeq++;
		this.ruleSeq++;
		this.stale = false;

		this.catalogue = { kind: "idle" };
		this.lastRule = null;
		this.ruleTriggerButton = null;

		const dKey = draftKey(state.context);
		const savedDraft = dKey ? this.drafts.get(dKey) : undefined;
		if (savedDraft) {
			this.ruleState = {
				kind: "editing",
				expected: savedDraft.expected,
				baseText: savedDraft.baseText,
				draft: savedDraft.draft,
				saving: false,
				notice: "Restored unsaved draft.",
				conflict: { kind: "none" },
			};
			this.ruleTextarea.value = savedDraft.draft;
		} else {
			this.ruleState = { kind: "idle" };
			this.ruleTextarea.value = "";
		}

		this.paintAll();
	}

	public updateState(state: ProjectWorkbenchState, refreshInstructions: boolean, isActive: boolean): void {
		this.state = state;
		this.paintPolicySummary();
		this.paintRuleSection();

		if (refreshInstructions) {
			if (isActive && state.context) {
				this.stale = false;
				void this.loadInstructions(this.ruleState.kind === "editing");
			} else {
				this.stale = true;
			}
		}
	}

	public ensureLoaded(): void {
		if (!this.state.context) return;
		if (this.catalogue.kind === "idle" || this.stale) {
			this.stale = false;
			void this.loadInstructions(this.ruleState.kind === "editing");
		}
	}

	public refresh(): void {
		if (!this.state.context) return;
		this.stale = false;
		void this.loadInstructions(this.ruleState.kind === "editing");
	}

	public dispose(): void {
		this.scopeGen++;
		this.instructionsSeq++;
		this.ruleSeq++;
	}

	private isCurrent(scope: number, key: string): boolean {
		return scope === this.scopeGen && key === this.currentKey;
	}

	private currentInstructions(): WorkspaceInstructions | null {
		return this.catalogue.kind === "ready" || this.catalogue.kind === "loading" ? this.catalogue.data : null;
	}

	private canEdit(): boolean {
		return Boolean(this.currentInstructions()?.canEdit);
	}

	private isDirtyEditor(): boolean {
		return this.ruleState.kind === "editing" && this.ruleState.draft !== this.ruleState.baseText;
	}

	private syncDraftStore(): void {
		const dKey = draftKey(this.state.context);
		if (!dKey) return;
		if (this.ruleState.kind === "editing" && this.ruleState.draft !== this.ruleState.baseText) {
			this.drafts.set(dKey, {
				expected: this.ruleState.expected,
				baseText: this.ruleState.baseText,
				draft: this.ruleState.draft,
			});
		} else {
			this.drafts.delete(dKey);
		}
	}

	private async loadInstructions(preserveEditor: boolean): Promise<void> {
		const target = this.state.context?.target;
		if (!target) return;
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.instructionsSeq;
		this.catalogue = { kind: "loading", data: this.currentInstructions() };
		this.paintPolicySummary();
		this.paintRuleSection();
		this.paintInstructionsList();
		try {
			const reply = await this.api.workspaceInstructions(target);
			if (!this.isCurrent(scope, key) || seq !== this.instructionsSeq) return;
			if (!reply.ok) {
				this.catalogue = { kind: "error", message: reply.error };
				this.paintAll();
				return;
			}
			this.catalogue = { kind: "ready", data: reply.data };
			const keepEditor =
				this.ruleState.kind === "editing" && (this.isDirtyEditor() || (preserveEditor && reply.data.canEdit));
			if (!keepEditor) {
				this.ruleState = { kind: "idle" };
				if (!reply.data.canEdit) this.lastRule = null;
			}
			this.paintAll();
			if (reply.data.canEdit && !keepEditor) {
				void this.loadRule();
			}
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.instructionsSeq) return;
			this.catalogue = { kind: "error", message: errorMessage(error) };
			this.paintAll();
		}
	}

	private async loadRule(): Promise<void> {
		const target = this.state.context?.target;
		if (!target || !this.canEdit()) return;
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.ruleSeq;
		this.ruleState = { kind: "loading" };
		this.paintRuleSection();
		try {
			const reply = await this.api.workspaceReadRule(target);
			if (!this.isCurrent(scope, key) || seq !== this.ruleSeq) return;
			if (!reply.ok) {
				this.lastRule = null;
				this.ruleState = { kind: "error", message: reply.error };
			} else {
				this.lastRule = reply.data;
				this.ruleState = { kind: "summary", rule: reply.data, notice: null };
			}
			this.paintRuleSection();
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.ruleSeq) return;
			this.lastRule = null;
			this.ruleState = { kind: "error", message: errorMessage(error) };
			this.paintRuleSection();
		}
	}

	private openRuleEditor(rule: ProjectRule): void {
		this.ruleSeq++;
		this.lastRule = rule;
		this.ruleState = {
			kind: "editing",
			expected: { name: rule.name, version: rule.version },
			baseText: rule.text,
			draft: rule.text,
			saving: false,
			notice: null,
			conflict: { kind: "none" },
		};
		this.ruleTextarea.value = rule.text;
		this.paintRuleSection();
		this.ruleTextarea.focus();
	}

	private closeRuleEditor(restoreFocus: boolean): void {
		this.ruleSeq++;
		const dKey = draftKey(this.state.context);
		if (dKey) this.drafts.delete(dKey);
		this.ruleTextarea.value = "";

		if (this.canEdit()) {
			if (this.lastRule) {
				this.ruleState = { kind: "summary", rule: this.lastRule, notice: null };
				this.paintRuleSection();
				if (restoreFocus) this.ruleTriggerButton?.focus();
			} else {
				this.ruleState = { kind: "idle" };
				void this.loadRule();
			}
		} else {
			this.ruleState = { kind: "idle" };
			this.paintRuleSection();
		}
	}

	private onRuleEditorKeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented || event.key !== "Escape" || this.ruleState.kind !== "editing") return;
		if (event.isComposing || event.keyCode === 229) {
			event.stopPropagation();
			return;
		}
		event.preventDefault();
		event.stopPropagation();

		const conflictDetails = this.ruleState.conflict.kind !== "none" && this.ruleState.conflict.kind !== "error"
			? this.ruleConflictBox.querySelector<HTMLDetailsElement>("details.wb-conflict-details")
			: null;
		if (conflictDetails?.open) {
			const focusInDetails = event.target instanceof Node && conflictDetails.contains(event.target);
			conflictDetails.open = false;
			if (!this.ruleTextarea.disabled) this.ruleTextarea.focus();
			else if (focusInDetails) conflictDetails.querySelector<HTMLElement>("summary")?.focus();
			return;
		}

		if (this.ruleState.saving || this.isDirtyEditor()) {
			if (!this.ruleTextarea.disabled) this.ruleTextarea.focus();
			return;
		}

		this.closeRuleEditor(true);
	}

	private onDraftInput(): void {
		if (this.ruleState.kind !== "editing") return;
		this.ruleState = {
			...this.ruleState,
			draft: this.ruleTextarea.value,
			notice: null,
		};
		this.syncDraftStore();
		this.paintRuleEditor();
	}

	private adoptFreshRule(fresh: ProjectRule): void {
		if (this.ruleState.kind !== "editing") return;
		this.lastRule = fresh;
		this.ruleState = {
			kind: "editing",
			expected: { name: fresh.name, version: fresh.version },
			baseText: fresh.text,
			draft: fresh.text,
			saving: false,
			notice: `Loaded latest ${fresh.name} from disk.`,
			conflict: { kind: "none" },
		};
		this.ruleTextarea.value = fresh.text;
		this.syncDraftStore();
		this.paintRuleEditor();
		this.ruleTextarea.focus();
	}

	private async saveCurrentRule(): Promise<void> {
		if (this.ruleState.kind !== "editing") return;
		await this.performSave(this.ruleState.expected);
	}

	private async retrySaveAgainstFresh(): Promise<void> {
		if (this.ruleState.kind !== "editing" || this.ruleState.conflict.kind !== "inspected") return;
		const { fresh } = this.ruleState.conflict;
		if (fresh.name !== this.ruleState.expected.name) return;
		await this.performSave({ name: fresh.name, version: fresh.version });
	}

	private async performSave(expected: RuleExpected): Promise<void> {
		const target = this.state.context?.target;
		if (this.ruleState.kind !== "editing" || !target || !this.canEdit() || this.ruleState.saving || this.state.busy) {
			return;
		}
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.ruleSeq;
		const text = this.ruleTextarea.value;
		this.ruleState = { ...this.ruleState, draft: text, saving: true, notice: null };
		this.syncDraftStore();
		this.paintRuleEditor();
		try {
			const reply = await this.api.workspaceSaveRule(target, expected, text);
			if (!this.isCurrent(scope, key) || seq !== this.ruleSeq || this.ruleState.kind !== "editing") return;
			if (!reply.ok) {
				this.ruleState = {
					...this.ruleState,
					saving: false,
					conflict: { kind: "error", message: reply.error, checking: false },
				};
				this.paintRuleEditor();
				return;
			}
			const saved = reply.data;
			this.lastRule = saved;
			this.ruleState = {
				kind: "editing",
				expected: { name: saved.name, version: saved.version },
				baseText: saved.text,
				draft: saved.text,
				saving: false,
				notice: expected.version === null ? `Created ${saved.name}.` : `Saved ${saved.name}.`,
				conflict: { kind: "none" },
			};
			this.ruleTextarea.value = saved.text;
			this.syncDraftStore();
			this.paintRuleEditor();
			void this.loadInstructions(true);
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.ruleSeq || this.ruleState.kind !== "editing") return;
			this.ruleState = {
				...this.ruleState,
				saving: false,
				conflict: { kind: "error", message: errorMessage(error), checking: false },
			};
			this.paintRuleEditor();
		}
	}

	private async checkLatestRule(): Promise<void> {
		const target = this.state.context?.target;
		if (
			this.ruleState.kind !== "editing" ||
			this.ruleState.conflict.kind !== "error" ||
			this.ruleState.conflict.checking ||
			this.ruleState.saving ||
			!target ||
			!this.canEdit()
		) {
			return;
		}
		const scope = this.scopeGen;
		const key = this.currentKey;
		const seq = ++this.ruleSeq;
		const conflictMessage = this.ruleState.conflict.message;
		this.ruleState = {
			...this.ruleState,
			conflict: { kind: "error", message: conflictMessage, checking: true },
		};
		this.paintRuleEditor();
		try {
			const reply = await this.api.workspaceReadRule(target);
			if (!this.isCurrent(scope, key) || seq !== this.ruleSeq || this.ruleState.kind !== "editing") return;
			this.ruleState = {
				...this.ruleState,
				conflict: reply.ok
					? { kind: "inspected", message: conflictMessage, fresh: reply.data }
					: { kind: "error", message: `Could not re-read rule from disk: ${reply.error}`, checking: false },
			};
			this.paintRuleEditor();
		} catch (error) {
			if (!this.isCurrent(scope, key) || seq !== this.ruleSeq || this.ruleState.kind !== "editing") return;
			this.ruleState = {
				...this.ruleState,
				conflict: {
					kind: "error",
					message: `Could not re-read rule from disk: ${errorMessage(error)}`,
					checking: false,
				},
			};
			this.paintRuleEditor();
		}
	}

	private paintAll(): void {
		this.paintPolicySummary();
		this.paintRuleSection();
		this.paintInstructionsList();
	}

	private paintPolicySummary(): void {
		const inst = this.currentInstructions();
		const fallback = this.catalogue.kind === "loading" ? "Checking…" : "Unavailable";
		const rows: readonly (readonly [string, string])[] = [
			[
				this.state.hasSession ? "Session instructions" : "New-session instructions",
				inst ? (inst.projectEnabled ? "Enabled" : "Disabled") : fallback,
			],
			["Folder trust", inst ? folderTrustLabel(inst.folderTrust) : fallback],
			[
				"Bash sandbox",
				this.state.sandboxMode
					? `${this.state.sandboxMode} · separate from instructions`
					: "Per session · separate from instructions",
			],
		];

		this.policyList.replaceChildren(
			...rows.map(([label, value]) => {
				const row = el("div", undefined, "wb-policy-row");
				row.append(el("dt", label), el("dd", value));
				return row;
			}),
		);

		let callout = "Current disk state only. Eligible entries apply only on the first user turn of an empty native history.";
		if (this.state.hasEntries) {
			callout += " This session already has history, so disk edits will not change prior turns.";
		} else if (!this.state.hasSession) {
			callout += " Start a session to apply them to a new history.";
		}
		this.eligibilityCallout.textContent = callout;
	}

	private paintRuleSection(): void {
		const canEdit = this.canEdit();
		this.ruleBadge.textContent = canEdit ? "Editable" : "Read-only";
		this.ruleBadge.dataset.editable = String(canEdit);

		if (this.ruleState.kind === "editing") {
			this.ruleSummaryHost.hidden = true;
			this.ruleEditorHost.hidden = false;
			this.paintRuleEditor();
			return;
		}

		this.ruleEditorHost.hidden = true;
		this.ruleSummaryHost.hidden = false;

		if (!this.currentInstructions()) {
			const msg = this.catalogue.kind === "loading" ? "Checking workspace instructions…" : "Unavailable.";
			this.ruleSummaryHost.replaceChildren(el("p", msg, "wb-muted"));
			return;
		}

		if (!canEdit) {
			const note =
				this.state.context?.project === null
					? "Read-only: scratch workspaces cannot edit repository rules here."
					: "Read-only: editing the working-folder rule requires a trusted local project folder.";
			this.ruleSummaryHost.replaceChildren(el("p", note, "wb-muted"));
			return;
		}

		switch (this.ruleState.kind) {
			case "loading":
				this.ruleSummaryHost.replaceChildren(el("p", "Checking working-folder rule…", "wb-muted"));
				return;
			case "error": {
				const wrap = el("div", undefined, "wb-rule-error-wrap");
				const msg = el("p", this.ruleState.message, "wb-inline-error");
				msg.setAttribute("role", "alert");
				const reload = el("button", "Reload rule", "outline");
				reload.type = "button";
				reload.disabled = this.state.busy;
				reload.addEventListener("click", () => void this.loadRule());
				wrap.append(msg, reload);
				this.ruleSummaryHost.replaceChildren(wrap);
				return;
			}
			case "idle": {
				const reload = el("button", "Check working-folder rule", "outline");
				reload.type = "button";
				reload.disabled = this.state.busy;
				reload.addEventListener("click", () => void this.loadRule());
				this.ruleSummaryHost.replaceChildren(reload);
				return;
			}
			case "summary": {
				const { rule, notice } = this.ruleState;
				const exists = rule.version !== null;
				const row = el("div", undefined, "wb-rule-summary-row");
				const copy = el("div", undefined, "wb-rule-summary-copy");
				copy.append(
					el("strong", exists ? rule.name : "No working-folder rule yet"),
					el(
						"p",
						exists ? "Preferred rule in this working folder." : "Neither AGENTS.md nor CLAUDE.md exists here.",
						"wb-muted",
					),
				);
				const action = el("button", exists ? `Edit ${rule.name}` : "Create AGENTS.md", "primary");
				action.type = "button";
				action.disabled = this.state.busy;
				action.addEventListener("click", () => this.openRuleEditor(rule));
				this.ruleTriggerButton = action;
				row.append(copy, action);

				const nodes: HTMLElement[] = [row];
				if (notice) {
					const status = el("p", notice, "wb-rule-status");
					status.setAttribute("role", "status");
					nodes.push(status);
				}
				this.ruleSummaryHost.replaceChildren(...nodes);
			}
		}
	}

	private paintRuleEditor(): void {
		if (this.ruleState.kind !== "editing") return;
		const { expected, saving, notice, conflict } = this.ruleState;
		const canEdit = this.canEdit();
		const cwd = this.state.context?.cwd ?? "";
		const creating = expected.version === null;
		const checking = conflict.kind === "error" && conflict.checking;

		this.ruleEditorHeading.textContent = creating ? "Creating AGENTS.md" : `Editing ${expected.name}`;
		this.ruleEditorPath.textContent = cwd ? `${cwd}/${expected.name}` : expected.name;

		const statusText = !canEdit
			? this.catalogue.kind === "loading"
				? "Checking folder edit permissions…"
				: "Read-only: Save is disabled while editing is disallowed. Your draft is preserved so you can copy it."
			: notice;
		this.ruleStatusLine.hidden = !statusText;
		this.ruleStatusLine.textContent = statusText ?? "";

		this.ruleSaveButton.textContent = saving
			? "Saving…"
			: creating
				? "Create AGENTS.md"
				: `Save ${expected.name}`;
		this.ruleSaveButton.disabled = !canEdit || saving || checking || this.state.busy;
		this.ruleCancelButton.disabled = saving;
		this.ruleTextarea.readOnly = saving || !canEdit;

		if (conflict.kind === "none") {
			this.ruleConflictBox.hidden = true;
			this.ruleConflictBox.replaceChildren();
			return;
		}

		this.ruleConflictBox.hidden = false;
		const nodes: HTMLElement[] = [
			el("strong", "Save failed — draft preserved"),
			el("p", conflict.message),
		];

		if (conflict.kind === "error") {
			const checkBtn = el("button", conflict.checking ? "Checking disk…" : "Check latest on disk", "outline");
			checkBtn.type = "button";
			checkBtn.disabled = conflict.checking || saving || this.state.busy || !canEdit;
			checkBtn.addEventListener("click", () => void this.checkLatestRule());
			nodes.push(checkBtn);
		} else {
			const { fresh } = conflict;
			const sameTarget = fresh.name === expected.name;
			const details = el("details", undefined, "wb-conflict-details");
			details.open = true;
			details.append(
				el(
					"summary",
					fresh.version === null
						? `Current disk state: ${fresh.name} does not exist`
						: `Current on-disk ${fresh.name}`,
				),
			);
			const pre = el("pre", fresh.version === null ? "(file not present on disk)" : fresh.text, "wb-conflict-pre");
			pre.tabIndex = 0;
			details.append(pre);
			nodes.push(details);

			const actions = el("div", undefined, "wb-conflict-actions");
			if (sameTarget) {
				const retryBtn = el(
					"button",
					fresh.version === null ? `Retry creating ${fresh.name}` : `Retry save against latest ${fresh.name}`,
					"primary",
				);
				retryBtn.type = "button";
				retryBtn.disabled = saving || this.state.busy || !canEdit;
				retryBtn.addEventListener("click", () => void this.retrySaveAgainstFresh());

				const discardBtn = el("button", "Discard draft and load disk version", "outline");
				discardBtn.type = "button";
				discardBtn.disabled = saving;
				discardBtn.addEventListener("click", () => this.adoptFreshRule(fresh));
				actions.append(retryBtn, discardBtn);
			} else {
				nodes.push(
					el(
						"p",
						`Preferred rule on disk changed from ${expected.name} to ${fresh.name}. Retrying into a different file is blocked; copy any needed text below before switching.`,
					),
				);
				const switchBtn = el("button", `Switch to ${fresh.name} (discard draft)`, "outline");
				switchBtn.type = "button";
				switchBtn.disabled = saving;
				switchBtn.addEventListener("click", () => this.adoptFreshRule(fresh));
				actions.append(switchBtn);
			}
			nodes.push(actions);
		}

		this.ruleConflictBox.replaceChildren(...nodes);
	}

	private paintInstructionsList(): void {
		switch (this.catalogue.kind) {
			case "idle":
				this.errorBox.hidden = true;
				this.errorBox.textContent = "";
				this.listStatus.textContent = "";
				this.groupsHost.replaceChildren();
				return;
			case "loading":
				this.errorBox.hidden = true;
				this.errorBox.textContent = "";
				this.listStatus.textContent = "Loading instructions and skills…";
				return;
			case "error":
				this.errorBox.hidden = false;
				this.errorBox.textContent = this.catalogue.message;
				this.listStatus.textContent = "";
				this.groupsHost.replaceChildren();
				return;
			case "ready":
				break;
		}

		this.errorBox.hidden = true;
		this.errorBox.textContent = "";

		const { entries } = this.catalogue.data;
		const eligibleCount = entries.filter((entry) => entry.eligible).length;
		this.listStatus.textContent = `${entries.length} discovered · ${eligibleCount} eligible`;

		const sections = INSTRUCTION_GROUPS.map((group) => {
			const matching = entries.filter((entry) => entry.kind === group.kind);
			const section = el("section", undefined, "wb-card wb-inst-group");
			const head = el("div", undefined, "wb-section-head");
			const wrap = el("div");
			wrap.append(el("h3", `${group.title} (${matching.length})`), el("p", group.subtitle, "wb-muted"));
			head.append(wrap);
			section.append(head);

			if (!matching.length) {
				section.append(el("p", group.empty, "wb-empty-note"));
				return section;
			}

			const list = el("ul", undefined, "wb-inst-list");
			for (const entry of matching) {
				const item = el("li", undefined, "wb-inst-item");
				const top = el("div", undefined, "wb-inst-item-head");
				const pill = el("span", entry.eligible ? "Eligible" : "Not eligible", "wb-badge wb-inst-pill");
				pill.dataset.eligible = String(entry.eligible);
				top.append(el("strong", entry.name, "wb-inst-name"), pill);

				const pathEl = el("code", entry.path, "wb-inst-path");
				pathEl.title = entry.path;
				item.append(top, pathEl);
				if (entry.detail) item.append(el("p", entry.detail, "wb-inst-detail"));
				list.append(item);
			}
			section.append(list);
			return section;
		});

		this.groupsHost.replaceChildren(...sections);
	}
}
