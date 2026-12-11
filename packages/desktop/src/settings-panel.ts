import {
	CLOUD_PRESETS,
	cloudConnection,
	cloudEndpoint,
	isCloudKeyForEndpoint,
	isCloudService,
	type CloudService,
} from "@freehandts/core/cloud-presets";
import type { AuthMode, CompactionSettings } from "@freehandts/core";
import type { SandboxMode } from "@freehandts/host";
import { activeUiLanguage, t } from "./i18n.js";
import {
	manufacturerGroups,
	manufacturerLabel,
	manufacturerOf,
	modelMatchesSearch,
	syncManufacturerSelect,
} from "./model-manufacturer.js";
import type { SidebarPlanLimitsContext } from "./plan-limits-ui.js";
import { WorkspaceDataPanel } from "./workspace-data-panel.js";
import type {
	Connection,
	ConnectionProfile,
	CopilotAuthState,
	DesktopBridge,
	McpServerView,
	ProbeConnectionRequest,
	Settings,
	SettingsChange,
	UserSkill,
	Workspace,
} from "./protocol.js";

export type SettingsSectionId =
	| "settings-sec-general"
	| "settings-controls"
	| "settings-compaction"
	| "settings-skills"
	| "settings-workspace-data";

export interface SettingsShowOptions {
	readonly section?: SettingsSectionId;
	readonly modelListConnection?: string | null | undefined;
}

const TIER_CHOICES: readonly (readonly [string, string])[] = [
	["default", "Standard (default)"],
	["priority", "Priority (fast mode)"],
	["auto", "Automatic (auto)"],
	["flex", "Flex (flex)"],
	["fast", "Fast (fast)"],
	["ultrafast", "Ultrafast (ultrafast)"],
	["scale", "Scale (scale)"],
];

interface ModelTierRow {
	readonly row: HTMLDivElement;
	readonly modelInput: HTMLInputElement;
	readonly tierSelect: HTMLSelectElement;
}

interface ModelListDraft {
	readonly checked: Set<string>;
	readonly added: string[];
}

export class SettingsPanel {
	private readonly dialog = field("settings-dialog", HTMLDialogElement);
	private readonly form = field("settings-form", HTMLFormElement);
	private readonly error = field("settings-error", HTMLParagraphElement);
	private readonly controls = field("settings-controls", HTMLFieldSetElement);
	private readonly close = field("settings-close", HTMLButtonElement);
	private readonly cancel = field("settings-cancel", HTMLButtonElement);
	private readonly save = field("settings-save", HTMLButtonElement);
	private readonly scope = field("settings-scope", HTMLSelectElement);
	private readonly current = field("settings-current", HTMLOptionElement);
	private readonly scopeHint = field("settings-scope-hint", HTMLElement);
	private readonly profilesWrap = field("settings-profiles", HTMLElement);
	private readonly profileSelect = field("settings-profile", HTMLSelectElement);
	private readonly profileNew = field("settings-profile-new", HTMLButtonElement);
	private readonly profileActivate = field("settings-profile-activate", HTMLButtonElement);
	private readonly profileDelete = field("settings-profile-delete", HTMLButtonElement);
	private readonly profileName = field("settings-profile-name", HTMLInputElement);
	private readonly profileDefaultWrap = field("settings-profile-default-wrap", HTMLElement);
	private readonly profileDefault = field("settings-profile-default", HTMLInputElement);
	private readonly model = field("settings-model", HTMLInputElement);
	private readonly provider = field("settings-provider", HTMLSelectElement);
	private readonly endpoint = field("settings-endpoint", HTMLInputElement);
	private readonly endpointHint = field("settings-endpoint-hint", HTMLElement);
	private readonly auth = field("settings-auth", HTMLSelectElement);
	private readonly keyName = field("settings-key-name", HTMLInputElement);
	private readonly key = field("settings-key", HTMLInputElement);
	private readonly keyHint = field("settings-key-hint", HTMLElement);
	private readonly copilotWrap = field("settings-copilot-wrap", HTMLElement);
	private readonly copilotStatusEl = field("settings-copilot-status", HTMLElement);
	private readonly copilotNoticeEl = field("settings-copilot-notice", HTMLElement);
	private readonly copilotConsentWrap = field("settings-copilot-consent-wrap", HTMLElement);
	private readonly copilotConsent = field("settings-copilot-consent", HTMLInputElement);
	private readonly copilotDeviceEl = field("settings-copilot-device", HTMLElement);
	private readonly copilotLoginBtn = field("settings-copilot-login", HTMLButtonElement);
	private readonly copilotCancelBtn = field("settings-copilot-cancel", HTMLButtonElement);
	private readonly copilotLogoutBtn = field("settings-copilot-logout", HTMLButtonElement);
	private readonly testConnection = field("settings-test-connection", HTMLButtonElement);
	private readonly probeStatus = field("settings-probe-status", HTMLElement);
	private readonly modelListWrap = field("settings-model-list-wrap", HTMLElement);
	private readonly modelListStatus = field("settings-model-list-status", HTMLElement);
	private readonly modelListFilter = field("settings-model-list-filter", HTMLInputElement);
	private readonly modelListManufacturer = document.createElement("select");
	private readonly modelListAddInput = field("settings-model-list-add-input", HTMLInputElement);
	private readonly modelListAddBtn = field("settings-model-list-add-btn", HTMLButtonElement);
	private readonly modelListSave = field("settings-model-list-save", HTMLButtonElement);
	private readonly modelListReset = field("settings-model-list-reset", HTMLButtonElement);
	private readonly modelListChecklist = field("settings-model-list-checklist", HTMLElement);
	private readonly cloudWrap = field("settings-cloud-wrap", HTMLElement);
	private readonly cloudPreset = field("settings-cloud-preset", HTMLSelectElement);
	private readonly cloudFields = field("settings-cloud-fields", HTMLElement);
	private readonly cloudPlaceLabel = field("settings-cloud-place-label", HTMLElement);
	private readonly cloudPlace = field("settings-cloud-place", HTMLInputElement);
	private readonly cloudLocationWrap = field("settings-cloud-location-wrap", HTMLElement);
	private readonly cloudLocation = field("settings-cloud-location", HTMLInputElement);
	private readonly tierWrap = field("settings-tier-wrap", HTMLElement);
	private readonly serviceTier = field("settings-service-tier", HTMLSelectElement);
	private readonly modelTiersWrap = field("settings-model-tiers-wrap", HTMLElement);
	private readonly modelTiersList = field("settings-model-tiers", HTMLElement);
	private readonly addModelTier = field("settings-add-model-tier", HTMLButtonElement);
	private readonly bash = field("settings-bash", HTMLElement);
	private readonly sandbox = field("settings-sandbox", HTMLSelectElement);
	private readonly sandboxHint = field("settings-sandbox-hint", HTMLElement);
	private readonly native = field("settings-native", HTMLOptionElement);
	private readonly compactionEnabled = field("settings-compaction-enabled", HTMLInputElement);
	private readonly compactionTuning = field("settings-compaction-tuning", HTMLElement);
	private readonly compactionThreshold = field("settings-compaction-threshold", HTMLInputElement);
	private readonly compactionReserve = field("settings-compaction-reserve", HTMLInputElement);
	private readonly compactionRecent = field("settings-compaction-recent", HTMLInputElement);
	private readonly compactionSave = field("settings-compaction-save", HTMLButtonElement);
	private readonly nextQuestionSwitch = field("settings-next-question", HTMLButtonElement);
	private readonly nextQuestionConsent = field("settings-next-question-consent", HTMLElement);
	private readonly nextQuestionConfirm = field("settings-next-question-confirm", HTMLButtonElement);
	private readonly nextQuestionCancel = field("settings-next-question-cancel", HTMLButtonElement);
	private readonly skillsWrap = field("settings-skills", HTMLElement);
	private readonly skillsList = field("settings-skills-list", HTMLElement);
	private readonly skillNew = field("settings-skill-new", HTMLButtonElement);
	private readonly skillEditor = field("settings-skill-editor", HTMLElement);
	private readonly skillName = field("settings-skill-name", HTMLInputElement);
	private readonly skillText = field("settings-skill-text", HTMLTextAreaElement);
	private readonly skillSave = field("settings-skill-save", HTMLButtonElement);
	private readonly skillCancel = field("settings-skill-cancel", HTMLButtonElement);
	private readonly mcpWrap = field("settings-mcp", HTMLElement);
	private readonly mcpList = field("settings-mcp-list", HTMLElement);
	private readonly mcpNew = field("settings-mcp-new", HTMLButtonElement);
	private readonly mcpEditor = field("settings-mcp-editor", HTMLElement);
	private readonly mcpName = field("settings-mcp-name", HTMLInputElement);
	private readonly mcpCommand = field("settings-mcp-command", HTMLInputElement);
	private readonly mcpUrl = field("settings-mcp-url", HTMLInputElement);
	private readonly mcpPairs = field("settings-mcp-pairs", HTMLInputElement);
	private readonly mcpSave = field("settings-mcp-save", HTMLButtonElement);
	private readonly mcpCancel = field("settings-mcp-cancel", HTMLButtonElement);
	private readonly nav = field("settings-nav", HTMLElement);
	private readonly scrollBody = field("settings-scroll-body", HTMLElement);
	private readonly workspaceData: WorkspaceDataPanel;

	private data: Settings | null = null;
	private activeSection: SettingsSectionId = "settings-sec-general";
	private selectedProfileId = "current";
	private creatingProfile = false;
	private autoClearedKeyName = false;
	private keyNameEdited = false;
	private editingSkillName: string | null = null;
	private modelTierRows: ModelTierRow[] = [];
	private readonly modelListDrafts = new Map<string, ModelListDraft>();
	private readonly discoveredModelsByConnection = new Map<string, readonly string[]>();
	private saving = false;
	private loadSeq = 0;
	private probeSeq = 0;
	private copilotState: CopilotAuthState | null = null;
	private copilotPollTimer: ReturnType<typeof setTimeout> | null = null;
	private copilotStatusCheckedSeq = 0;

	public constructor(private readonly api: DesktopBridge, private readonly onSaved: (view: Workspace) => void) {
		this.workspaceData = new WorkspaceDataPanel(api, field("settings-workspace-data", HTMLElement), {
			onConfigRepaired: () => { void this.loadSettings("defaults"); },
		});
		this.close.addEventListener("click", () => this.dialog.close());
		this.cancel.addEventListener("click", () => this.dialog.close());
		this.testConnection.addEventListener("click", () => { void this.runConnectionProbe(); });
		this.dialog.addEventListener("cancel", (event) => {
			if (this.saving) {
				event.preventDefault();
				return;
			}
			if (!this.nextQuestionConsent.hidden) {
				event.preventDefault();
				this.nextQuestionConsent.hidden = true;
			}
		});
		this.dialog.addEventListener("close", () => {
			this.loadSeq += 1;
			this.copilotStatusCheckedSeq = 0;
			this.copilotState = null;
			this.stopCopilotPolling();
			this.copilotConsent.checked = false;
			this.resetProbeState();
			this.key.value = "";
			this.modelListFilter.value = "";
			this.modelListManufacturer.value = "";
			this.modelListAddInput.value = "";
			this.nextQuestionConsent.hidden = true;
			this.skillEditor.hidden = true;
			this.mcpEditor.hidden = true;
			this.workspaceData.resetForms();
		});
		this.nav.addEventListener("click", (event) => {
			const btn = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-settings-section]") : null;
			const targetId = btn?.dataset.settingsSection as SettingsSectionId | undefined;
			if (!targetId) return;
			this.activateSection(targetId);
		});
		this.modelListManufacturer.id = "settings-model-manufacturer";
		this.modelListManufacturer.hidden = true;
		this.modelListFilter.after(this.modelListManufacturer);
		this.modelListFilter.addEventListener("input", () => this.renderModelList());
		this.modelListManufacturer.addEventListener("change", () => this.renderModelList());
		this.modelListAddBtn.addEventListener("click", () => this.addCustomModelId());
		this.modelListAddInput.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				this.addCustomModelId();
			}
		});
		this.modelListSave.addEventListener("click", () => {
			const profile = this.selectedProfile();
			if (!profile || this.existing || this.creatingProfile) return;
			const names = this.selectedModelListNames(profile);
			if (names.length === 0) return;
			void this.mutateInline(
				{
					scope: "defaults",
					operation: "models",
					connectionId: profile.id,
					models: names,
					model: "",
				},
				() => {
					this.modelListDrafts.delete(profile.id);
				},
			);
		});
		this.modelListReset.addEventListener("click", () => {
			const profile = this.selectedProfile();
			if (!profile || this.existing || this.creatingProfile || !profile.models?.length) return;
			void this.mutateInline(
				{
					scope: "defaults",
					operation: "models",
					connectionId: profile.id,
					models: [],
					model: "",
				},
				() => {
					this.modelListDrafts.delete(profile.id);
				},
			);
		});
		this.form.addEventListener("submit", (event) => { event.preventDefault(); void this.apply(); });
		this.scope.addEventListener("change", () => {
			this.creatingProfile = false;
			this.nextQuestionConsent.hidden = true;
			if (this.data) this.selectedProfileId = this.data.activeConnection;
			this.modelListFilter.value = "";
			this.modelListManufacturer.value = "";
			this.modelListAddInput.value = "";
			this.resetProbeState();
			this.fill();
		});
		this.profileSelect.addEventListener("change", () => {
			this.creatingProfile = false;
			this.selectedProfileId = this.profileSelect.value;
			this.modelListFilter.value = "";
			this.modelListManufacturer.value = "";
			this.modelListAddInput.value = "";
			this.resetProbeState();
			this.fill();
		});
		this.profileNew.addEventListener("click", () => this.startNewProfile());
		this.profileActivate.addEventListener("click", () => {
			if (this.creatingProfile || !this.selectedProfileId) return;
			void this.mutateInline({
				scope: "defaults",
				operation: "activate",
				connectionId: this.selectedProfileId,
				model: "",
			});
		});
		this.profileDelete.addEventListener("click", () => {
			if (this.creatingProfile || !this.selectedProfileId) return;
			void this.mutateInline({
				scope: "defaults",
				operation: "delete",
				connectionId: this.selectedProfileId,
				confirm: true,
				model: "",
			});
		});
		this.addModelTier.addEventListener("click", () => {
			const entry = this.appendModelTierRow("", "");
			entry.modelInput.focus();
		});
		this.compactionEnabled.addEventListener("change", () => {
			this.compactionTuning.hidden = !this.compactionEnabled.checked;
		});
		this.compactionSave.addEventListener("click", () => {
			try {
				const compaction = this.readCompactionForm();
				void this.mutateInline({
					scope: this.existing ? "session" : "defaults",
					model: "",
					compaction,
				});
			} catch (error) {
				this.showError(error);
			}
		});
		this.nextQuestionSwitch.addEventListener("click", () => {
			const currentlyOn = this.nextQuestionSwitch.getAttribute("aria-checked") === "true";
			if (currentlyOn) {
				this.nextQuestionConsent.hidden = true;
				void this.mutateInline({
					scope: this.existing ? "session" : "defaults",
					model: "",
					nextQuestion: false,
				});
			} else {
				this.nextQuestionConsent.hidden = false;
				this.nextQuestionConfirm.focus();
			}
		});
		this.nextQuestionCancel.addEventListener("click", () => {
			this.nextQuestionConsent.hidden = true;
			this.nextQuestionSwitch.focus();
		});
		this.nextQuestionConfirm.addEventListener("click", () => {
			this.nextQuestionConsent.hidden = true;
			void this.mutateInline({
				scope: this.existing ? "session" : "defaults",
				model: "",
				nextQuestion: true,
			});
		});
		this.skillNew.addEventListener("click", () => this.openSkillEditor(null));
		this.skillCancel.addEventListener("click", () => {
			this.skillEditor.hidden = true;
			this.editingSkillName = null;
		});
		this.skillSave.addEventListener("click", () => {
			const name = this.skillName.value.trim();
			const text = this.skillText.value;
			const exists = Boolean(this.data?.skills.some((item) => item.name === name));
			void this.mutateInline(
				{
					scope: "defaults",
					model: "",
					skill: { operation: "save", name, text, replace: exists || this.editingSkillName === name },
				},
				() => {
					this.skillEditor.hidden = true;
					this.editingSkillName = null;
				},
			);
		});
		this.mcpNew.addEventListener("click", () => this.openMcpEditor(null));
		this.mcpCancel.addEventListener("click", () => { this.mcpEditor.hidden = true; });
		this.mcpSave.addEventListener("click", () => {
			void this.mutateInline(
				{
					scope: "defaults",
					model: "",
					mcp: {
						operation: "save",
						name: this.mcpName.value.trim(),
						commandLine: this.mcpCommand.value.trim(),
						url: this.mcpUrl.value.trim(),
						pairsLine: this.mcpPairs.value.trim(),
					},
				},
				() => {
					this.mcpEditor.hidden = true;
				},
			);
		});
		const vendorGroups = new Map<string, HTMLOptGroupElement>();
		const addPreset = (vendor: string, label: string, id: string) => {
			let group = vendorGroups.get(vendor);
			if (!group) {
				group = document.createElement("optgroup");
				group.label = vendor;
				vendorGroups.set(vendor, group);
				this.cloudPreset.append(group);
			}
			group.append(new Option(label, id));
		};
		for (const [id, spec] of Object.entries(CLOUD_PRESETS)) {
			addPreset({ region: "Amazon Web Services", resource: "Microsoft Azure", project: "Google Cloud" }[spec.place], spec.label, id);
		}
		addPreset("GitHub", "GitHub Copilot", "copilot");
		this.copilotConsent.addEventListener("change", () => this.renderCopilotControls());
		this.copilotLoginBtn.addEventListener("click", () => { void this.startCopilotLogin(); });
		this.copilotCancelBtn.addEventListener("click", () => { void this.cancelCopilotLogin(); });
		this.copilotLogoutBtn.addEventListener("click", () => { void this.logoutCopilot(); });
		this.cloudPreset.addEventListener("change", () => {
			const service = this.cloudPreset.value;
			if (service === "copilot") {
				const provider = this.data?.providers.find((item) => item.name === "copilot");
				if (!provider) return;
				this.cloudFields.hidden = true;
				this.profileName.value = "GitHub Copilot";
				this.provider.value = "copilot";
				this.model.value = "auto";
				this.model.placeholder = "Model ID";
				this.endpoint.value = provider.endpoint;
				this.keyName.value = provider.keyName;
				this.key.value = "";
				this.auth.value = "auto";
				for (const input of [this.provider, this.endpoint, this.auth, this.keyName]) input.disabled = true;
				this.resetProbeState();
				this.updateTierVisibility();
				this.describeKey();
				return;
			}
			if (!isCloudService(service)) {
				if (this.creatingProfile) {
					this.startNewProfile();
					return;
				}
				this.cloudFields.hidden = true;
				this.model.placeholder = "";
				if (this.keyName.value.trim().startsWith("FHT_CLOUD_")) {
					this.keyName.value = "";
					this.keyName.placeholder = "Auto-generated per connection";
					this.autoClearedKeyName = true;
				}
				this.resetProbeState();
				this.updateTierVisibility();
				this.describeKey();
				return;
			}
			const spec = CLOUD_PRESETS[service];
			this.applyCloudPresetChrome(service);
			if (this.creatingProfile) {
				this.cloudPlace.value = spec.place === "region" ? "us-east-1" : "";
				this.cloudLocation.value = "global";
				this.model.value = spec.place === "resource" ? "" : spec.model;
				this.profileName.value = spec.label;
				this.provider.value = spec.provider;
				this.auth.value = spec.key ? "api_key" : "google";
				this.keyName.value = "";
				this.keyName.placeholder = spec.key ? "Auto-generated per connection" : "";
				this.autoClearedKeyName = false;
				this.key.value = "";
			} else {
				const original = this.connection();
				const originalCloud = original ? cloudEndpoint(original.endpoint, original.provider) : null;
				this.provider.value = spec.provider;
				this.auth.value = spec.key ? "api_key" : "google";
				this.key.value = "";
				if (originalCloud?.service === service) {
					this.cloudPlace.value = originalCloud.placeValue;
					this.cloudLocation.value = originalCloud.location ?? "global";
					this.keyName.value = original?.keyName ?? "";
					this.keyName.placeholder = spec.key ? "Auto-generated per connection" : "";
					this.autoClearedKeyName = false;
				} else {
					if (!originalCloud || CLOUD_PRESETS[originalCloud.service].place !== spec.place) {
						this.cloudPlace.value = spec.place === "region" ? "us-east-1" : "";
						this.cloudLocation.value = "global";
					}
					const currentKey = this.keyName.value.trim();
					const wrongVendorKey = Object.values(CLOUD_PRESETS).some((s) => s.key === currentKey && s.key !== spec.key);
					if (!spec.key || currentKey.startsWith("FHT_CLOUD_") || wrongVendorKey) {
						this.keyName.value = "";
						this.autoClearedKeyName = Boolean(spec.key);
					}
					this.keyName.placeholder = spec.key ? "Auto-generated per connection" : "";
				}
			}
			this.updateTierVisibility();
			this.updateCloudFields(false);
			this.describeKey();
			this.cloudPlace.focus();
		});
		for (const input of [this.cloudPlace, this.cloudLocation]) {
			input.addEventListener("input", () => this.updateCloudFields(false));
		}
		this.auth.addEventListener("change", () => {
			this.resetProbeState();
			this.describeKey();
		});
		this.keyName.addEventListener("input", () => {
			this.autoClearedKeyName = false;
			this.keyNameEdited = true;
			this.resetProbeState();
			this.describeKey();
		});
		this.endpoint.addEventListener("input", () => this.resetProbeState());
		this.endpoint.addEventListener("change", () => this.resetProbeState());
		this.key.addEventListener("input", () => this.resetProbeState());
		this.model.addEventListener("input", () => this.resetProbeState());
		this.sandbox.addEventListener("change", () => this.describeBash());
		this.provider.addEventListener("change", () => {
			const provider = this.data?.providers.find((item) => item.name === this.provider.value);
			if (!provider) return;
			this.endpoint.value = provider.endpoint;
			this.keyName.value = this.creatingProfile && provider.name !== "copilot" ? "" : provider.keyName;
			this.keyNameEdited = false;
			this.autoClearedKeyName = false;
			this.model.value = provider.name === "copilot" ? "auto" : "";
			this.auth.value = "auto";
			this.key.value = "";
			this.resetProbeState();
			this.updateTierVisibility();
			this.describeKey();
		});
	}

	public async show(scope: SettingsChange["scope"], options?: SettingsShowOptions): Promise<void> {
		if (this.dialog.open) {
			if (options?.section) {
				const navBtn = this.activateSection(options.section, true);
				if (options.section === "settings-controls" && !this.controls.disabled) {
					(scope === "session" && !this.key.disabled ? this.key : this.model).focus();
				} else navBtn?.focus({ preventScroll: true });
			}
			return;
		}
		this.data = null;
		this.creatingProfile = false;
		this.editingSkillName = null;
		this.modelListFilter.value = "";
		this.modelListManufacturer.value = "";
		this.modelListAddInput.value = "";
		this.nextQuestionConsent.hidden = true;
		this.skillEditor.hidden = true;
		this.mcpEditor.hidden = true;
		this.error.hidden = true;
		this.resetProbeState();
		this.controls.disabled = true;
		this.save.disabled = true;
		this.dialog.showModal();
		const initialFocus = this.activateSection(options?.section ?? "settings-sec-general", true);
		initialFocus?.focus({ preventScroll: true });
		void this.workspaceData.refresh();
		await this.loadSettings(scope, options, initialFocus);
	}

	public syncPlanLimits(context: SidebarPlanLimitsContext): void {
		void this.workspaceData.syncPlanLimitsScope(context, this.dialog.open);
	}

	private activateSection(sectionId: SettingsSectionId, scroll = true): HTMLButtonElement | null {
		this.activeSection = sectionId;
		let activeBtn: HTMLButtonElement | null = null;
		for (const item of this.nav.querySelectorAll<HTMLButtonElement>(".settings-nav-item")) {
			const active = item.dataset.settingsSection === sectionId;
			item.classList.toggle("is-active", active);
			if (active) {
				item.setAttribute("aria-current", "location");
				activeBtn = item;
			} else {
				item.removeAttribute("aria-current");
			}
		}
		if (scroll) document.getElementById(sectionId)?.scrollIntoView({ block: "start" });
		return activeBtn;
	}

	private resetProbeState(): void {
		this.probeSeq += 1;
		this.probeStatus.textContent = "";
		this.testConnection.disabled = false;
	}

	private async loadSettings(scope: SettingsChange["scope"], options?: SettingsShowOptions, initialFocus: HTMLElement | null = null): Promise<void> {
		const reqId = ++this.loadSeq;
		const initialScrollTop = this.scrollBody.scrollTop;
		this.error.hidden = true;
		try {
			const result = await this.api.settings();
			if (!result.ok) throw new Error(result.error);
			if (!this.dialog.open || reqId !== this.loadSeq) return;
			this.data = result.data;
			this.current.disabled = this.data.session === null;
			const focusUnchanged = initialFocus !== null && document.activeElement === initialFocus;
			const userScrolled = Math.abs(this.scrollBody.scrollTop - initialScrollTop) > 1;
			const manage = options?.modelListConnection !== undefined;
			const targetId = options?.modelListConnection ?? (scope === "defaults" ? this.data.activeConnection : null);
			const profile = manage && this.data.persisted ? this.data.connections.find((c) => c.id === targetId) : undefined;
			this.selectedProfileId = profile?.id ?? this.data.activeConnection;
			this.scope.value = !profile && scope === "session" && this.data.session ? "session" : "defaults";
			this.controls.disabled = false;
			this.save.disabled = false;
			this.fill();
			const section = options?.section;
			if (section && this.activeSection === section && focusUnchanged && !userScrolled) {
				if (profile && !this.modelListWrap.hidden) {
					this.modelListWrap.scrollIntoView({ block: "start" });
					(this.modelListFilter.hidden ? this.modelListAddInput : this.modelListFilter).focus({ preventScroll: true });
				} else {
					document.getElementById(section)?.scrollIntoView({ block: "start" });
					if (section === "settings-controls") (this.existing && !manage && !this.key.disabled ? this.key : this.model).focus();
				}
			}
		} catch (error) {
			if (!this.dialog.open || reqId !== this.loadSeq) return;
			this.showError(error);
		}
	}

	private get existing(): boolean {
		return this.scope.value === "session";
	}

	private selectedProfile(): ConnectionProfile | undefined {
		if (!this.data || this.creatingProfile) return undefined;
		return this.data.connections.find((item) => item.id === this.selectedProfileId)
			?? this.data.connections.find((item) => item.id === this.data?.activeConnection)
			?? this.data.connections[0];
	}

	private connection(): Connection | undefined {
		if (this.existing) return this.data?.session ?? undefined;
		return this.selectedProfile()?.connection ?? this.data?.defaults;
	}

	private currentCompaction(): CompactionSettings {
		if (!this.data) {
			return { enabled: false, threshold_tokens: null, reserve_tokens: 16_384, keep_recent_tokens: 20_000, model_overrides: {} };
		}
		return this.existing && this.data.sessionCompaction ? this.data.sessionCompaction : this.data.compactionDefaults;
	}

	private readCompactionForm(): CompactionSettings {
		const base = this.currentCompaction();
		const thresholdRaw = this.compactionThreshold.value.trim();
		const threshold = thresholdRaw === "" ? null : Number(thresholdRaw);
		const reserve = Number(this.compactionReserve.value.trim() || "16384");
		const recent = Number(this.compactionRecent.value.trim() || "20000");
		if (threshold !== null && (!Number.isSafeInteger(threshold) || threshold < 1)) {
			throw new Error("compaction.threshold_tokens must be an integer >= 1");
		}
		if (!Number.isSafeInteger(reserve) || reserve < 0) {
			throw new Error("compaction.reserve_tokens must be an integer >= 0");
		}
		if (!Number.isSafeInteger(recent) || recent < 0) {
			throw new Error("compaction.keep_recent_tokens must be an integer >= 0");
		}
		return {
			enabled: this.compactionEnabled.checked,
			threshold_tokens: threshold,
			reserve_tokens: reserve,
			keep_recent_tokens: recent,
			model_overrides: base.model_overrides,
		};
	}

	private fillProfileOptions(): void {
		if (!this.data) return;
		this.profileSelect.replaceChildren();
		for (const item of this.data.connections) {
			const option = document.createElement("option");
			option.value = item.id;
			option.textContent = item.active ? `${item.name} (default)` : item.name;
			this.profileSelect.append(option);
		}
		if (this.creatingProfile) {
			const draft = document.createElement("option");
			draft.value = "";
			draft.textContent = "New connection (unsaved)";
			this.profileSelect.append(draft);
			this.profileSelect.value = "";
		} else {
			this.profileSelect.value = this.selectedProfile()?.id ?? this.data.activeConnection;
		}
	}

	private applyCloudPresetChrome(service: CloudService): void {
		const spec = CLOUD_PRESETS[service];
		this.cloudFields.hidden = false;
		this.cloudPlaceLabel.textContent = {
			resource: t("Azure resource name", "Azure 资源名称"),
			region: t("AWS region", "AWS 区域"),
			project: t("Google Cloud project ID", "Google Cloud 项目 ID"),
		}[spec.place];
		this.cloudLocationWrap.hidden = spec.place !== "project";
		this.model.placeholder =
			spec.place === "resource"
				? t(`Deployment name (e.g. ${spec.model})`, `部署名称（例如 ${spec.model}）`)
				: "Model ID";
	}

	private updateCloudFields(validate: boolean): void {
		if (this.existing || this.cloudWrap.hidden || !isCloudService(this.cloudPreset.value)) return;
		this.resetProbeState();
		const service = this.cloudPreset.value;
		const place = CLOUD_PRESETS[service].place;
		try {
			const { config } = cloudConnection(service, {
				[place]: this.cloudPlace.value.trim(),
				location: this.cloudLocation.value.trim() || "global",
				model: this.model.value.trim() || (validate && place === "resource" ? "" : CLOUD_PRESETS[service].model),
			});
			this.endpoint.value = config.api_base;
			if (config.auth === "google") {
				this.keyName.value = "";
				this.keyName.placeholder = "";
				this.autoClearedKeyName = false;
			} else {
				const route = cloudEndpoint(config.api_base, config.provider);
				const currentKeyName = this.keyName.value.trim();
				const original = this.creatingProfile ? undefined : this.connection();
				if (currentKeyName.startsWith("FHT_CLOUD_") && !isCloudKeyForEndpoint(currentKeyName, route?.keyName)) {
					this.keyName.value = "";
					this.keyName.placeholder = "Auto-generated per connection";
					this.autoClearedKeyName = true;
				} else if (
					!currentKeyName
					&& this.autoClearedKeyName
					&& original
					&& config.api_base === original.endpoint
					&& isCloudKeyForEndpoint(original.keyName, route?.keyName)
				) {
					this.keyName.value = original.keyName;
					this.autoClearedKeyName = false;
				} else if (!currentKeyName) {
					this.keyName.placeholder = "Auto-generated per connection";
				}
			}
			this.describeKey();
		} catch (error) {
			this.endpoint.value = "";
			if (this.keyName.value.trim().startsWith("FHT_CLOUD_")) {
				this.keyName.value = "";
				this.autoClearedKeyName = true;
			}
			this.describeKey();
			if (validate) throw error;
		}
	}

	private startNewProfile(): void {
		if (!this.data || this.existing) return;
		this.creatingProfile = true;
		this.autoClearedKeyName = false;
		this.keyNameEdited = false;
		this.cloudWrap.hidden = false;
		this.cloudPreset.value = "";
		this.cloudFields.hidden = true;
		this.model.placeholder = "";
		this.error.hidden = true;
		this.modelListFilter.value = "";
		this.modelListManufacturer.value = "";
		this.modelListAddInput.value = "";
		this.resetProbeState();
		this.fillProfileOptions();
		this.profileName.value = "";
		this.profileName.disabled = false;
		this.profileActivate.disabled = true;
		this.profileDelete.disabled = true;
		this.profileDefaultWrap.hidden = false;
		this.profileDefault.checked = false;
		const defaultProvider = this.data.providers.find((item) => item.name === "openai-responses") ?? this.data.providers[0];
		this.provider.value = defaultProvider?.name ?? "openai-responses";
		this.endpoint.value = defaultProvider?.endpoint ?? "";
		this.model.value = "";
		this.auth.value = "api_key";
		this.keyName.value = "";
		this.keyName.placeholder = "Auto-generated per connection";
		this.key.value = "";
		for (const input of [this.provider, this.endpoint, this.auth, this.keyName]) input.disabled = false;
		fillTierSelect(this.serviceTier, "", false);
		this.renderModelTierRows({});
		this.updateTierVisibility();
		this.renderModelList();
		this.describeKey();
		this.profileName.focus();
	}

	private fill(): void {
		const connection = this.connection();
		if (!connection || !this.data) return;
		const profile = this.selectedProfile();
		this.autoClearedKeyName = false;
		this.keyNameEdited = false;
		const fixed = this.existing || connection.gateway;
		const existingCloud = !fixed ? cloudEndpoint(connection.endpoint, connection.provider) : null;
		if (existingCloud) {
			this.cloudWrap.hidden = false;
			this.cloudPreset.value = existingCloud.service;
			this.applyCloudPresetChrome(existingCloud.service);
			this.cloudPlace.value = existingCloud.placeValue;
			this.cloudLocation.value = existingCloud.location ?? "global";
		} else {
			this.cloudWrap.hidden = true;
			this.cloudFields.hidden = true;
			this.cloudPreset.value = "";
			this.model.placeholder = "";
		}
		this.scopeHint.textContent = this.existing
			? "This session keeps its saved connection. You can change its model, key, compaction, or suggestions."
			: "These defaults apply to sessions you create after saving.";
		this.profilesWrap.hidden = this.existing;
		if (!this.existing) {
			this.fillProfileOptions();
			this.profileName.value = profile?.name ?? "";
			this.profileName.disabled = false;
			const isActive = Boolean(profile?.active);
			this.profileActivate.disabled = this.creatingProfile || isActive;
			this.profileDelete.disabled = this.creatingProfile || isActive;
			this.profileDefaultWrap.hidden = isActive;
			this.profileDefault.checked = false;
		}
		this.model.value = connection.model;
		this.provider.value = connection.provider;
		this.endpoint.value = connection.endpoint;
		this.auth.value = connection.auth;
		this.keyName.value = connection.keyName;
		this.keyName.placeholder = existingCloud?.keyName ? "Auto-generated per connection" : "";
		for (const input of [this.provider, this.endpoint, this.auth, this.keyName]) input.disabled = fixed;
		this.endpointHint.textContent = connection.endpointHidden
			? "The saved address contains private parameters. Leave blank to keep it."
			: connection.gateway ? "The configured FreeHandTS gateway routes this connection by model."
			: "Include the API prefix if your service requires it, such as /v1.";
		fillTierSelect(this.serviceTier, connection.serviceTier ?? "", false);
		this.renderModelTierRows(connection.modelOptions);
		this.updateTierVisibility();
		this.renderModelList();
		this.bash.hidden = this.existing;
		this.sandbox.value = this.data.sandbox;
		this.native.disabled = this.data.nativeSandbox === null;
		this.native.textContent = this.data.nativeSandbox === null ? "Native sandbox (unavailable)" : "Native sandbox";
		const host = this.sandbox.querySelector<HTMLOptionElement>('option[value="host"]');
		if (host) host.textContent = this.data.windows ? "Git Bash (host)" : "Host Bash";
		this.key.value = "";
		this.fillCompaction();
		this.fillSuggestions();
		this.skillsWrap.hidden = this.existing;
		this.mcpWrap.hidden = this.existing;
		if (!this.existing) {
			this.renderSkills(this.data.skills);
			this.renderMcpServers(this.data.mcpServers);
		}
		this.describeKey();
		this.describeBash();
	}

	private fillCompaction(): void {
		const compaction = this.currentCompaction();
		this.compactionEnabled.checked = compaction.enabled;
		this.compactionTuning.hidden = !compaction.enabled;
		this.compactionThreshold.value = compaction.threshold_tokens === null ? "" : String(compaction.threshold_tokens);
		this.compactionReserve.value = String(compaction.reserve_tokens);
		this.compactionRecent.value = String(compaction.keep_recent_tokens);
	}

	private fillSuggestions(): void {
		const enabled = this.existing
			? Boolean(this.data?.sessionNextQuestion)
			: Boolean(this.data?.nextQuestionDefaults);
		this.nextQuestionSwitch.setAttribute("aria-checked", String(enabled));
		this.nextQuestionSwitch.textContent = enabled ? "On" : "Off";
		this.nextQuestionConsent.hidden = true;
	}

	private openSkillEditor(skill: UserSkill | null): void {
		this.editingSkillName = skill?.name ?? null;
		this.skillName.value = skill?.name ?? "";
		this.skillName.disabled = skill !== null;
		this.skillText.value = skill?.text ?? "";
		this.skillEditor.hidden = false;
		(skill ? this.skillText : this.skillName).focus();
	}

	private renderSkills(skills: readonly UserSkill[]): void {
		this.skillsList.replaceChildren();
		if (skills.length === 0) {
			const empty = document.createElement("p");
			empty.className = "field-hint";
			empty.textContent = "No user skills saved yet.";
			this.skillsList.append(empty);
			return;
		}
		for (const skill of skills) {
			const row = document.createElement("div");
			row.className = "settings-item-row";
			const info = document.createElement("div");
			info.className = "settings-item-info";
			const title = document.createElement("strong");
			title.textContent = skill.name;
			const desc = document.createElement("span");
			desc.textContent = skill.description || skill.path;
			info.append(title, desc);
			const actions = document.createElement("div");
			actions.className = "settings-item-actions";
			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "outline";
			editBtn.textContent = "Edit";
			editBtn.addEventListener("click", () => this.openSkillEditor(skill));
			const removeBtn = document.createElement("button");
			removeBtn.type = "button";
			removeBtn.className = "quiet";
			removeBtn.textContent = "Remove";
			removeBtn.addEventListener("click", () => {
				void this.mutateInline({
					scope: "defaults",
					model: "",
					skill: { operation: "remove", name: skill.name, confirm: true },
				});
			});
			actions.append(editBtn, removeBtn);
			row.append(info, actions);
			this.skillsList.append(row);
		}
	}

	private openMcpEditor(server: McpServerView | null): void {
		this.mcpName.value = server?.name ?? "";
		this.mcpCommand.value = server?.commandLine ?? "";
		this.mcpUrl.value = server?.url ?? "";
		this.mcpPairs.value = server?.pairsLine ?? "";
		this.mcpEditor.hidden = false;
		(server ? this.mcpCommand : this.mcpName).focus();
	}

	private renderMcpServers(servers: readonly McpServerView[]): void {
		this.mcpList.replaceChildren();
		if (servers.length === 0) {
			const empty = document.createElement("p");
			empty.className = "field-hint";
			empty.textContent = "No MCP servers configured.";
			this.mcpList.append(empty);
			return;
		}
		for (const server of servers) {
			const row = document.createElement("div");
			row.className = "settings-item-row";
			const info = document.createElement("div");
			info.className = "settings-item-info";
			const title = document.createElement("strong");
			title.textContent = server.name;
			const desc = document.createElement("span");
			desc.textContent = server.transport === "http" ? server.url : server.commandLine;
			info.append(title, desc);
			const actions = document.createElement("div");
			actions.className = "settings-item-actions";
			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "outline";
			editBtn.textContent = "Edit";
			editBtn.addEventListener("click", () => this.openMcpEditor(server));
			const removeBtn = document.createElement("button");
			removeBtn.type = "button";
			removeBtn.className = "quiet";
			removeBtn.textContent = "Remove";
			removeBtn.addEventListener("click", () => {
				void this.mutateInline({
					scope: "defaults",
					model: "",
					mcp: { operation: "remove", name: server.name, confirm: true },
				});
			});
			actions.append(editBtn, removeBtn);
			row.append(info, actions);
			this.mcpList.append(row);
		}
	}

	private renderModelTierRows(options: Connection["modelOptions"]): void {
		this.modelTiersList.replaceChildren();
		this.modelTierRows = [];
		for (const [modelId, entry] of Object.entries(options)) {
			this.appendModelTierRow(modelId, entry.serviceTier ?? "");
		}
	}

	private appendModelTierRow(modelId: string, tierValue: string): ModelTierRow {
		const row = document.createElement("div");
		row.className = "settings-model-tier-row";
		const modelInput = document.createElement("input");
		modelInput.type = "text";
		modelInput.maxLength = 1000;
		modelInput.spellcheck = false;
		modelInput.placeholder = "Exact model ID";
		modelInput.setAttribute("aria-label", "Override model ID");
		modelInput.value = modelId;
		const tierSelect = document.createElement("select");
		tierSelect.setAttribute("aria-label", "Override service_tier");
		fillTierSelect(tierSelect, tierValue, true);
		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "quiet";
		remove.textContent = "Remove";
		remove.setAttribute("aria-label", "Remove model override");
		const entry: ModelTierRow = { row, modelInput, tierSelect };
		remove.addEventListener("click", () => {
			row.remove();
			this.modelTierRows = this.modelTierRows.filter((item) => item !== entry);
		});
		row.append(modelInput, tierSelect, remove);
		this.modelTiersList.append(row);
		this.modelTierRows.push(entry);
		return entry;
	}

	private updateTierVisibility(): void {
		const isResponses = this.provider.value === "openai-responses";
		this.tierWrap.hidden = !isResponses;
		this.serviceTier.disabled = this.existing;
		this.modelTiersWrap.hidden = !isResponses || this.existing;
	}

	private describeKey(): void {
		const connection = this.creatingProfile ? undefined : this.connection();
		const sdkAccount = this.provider.value === "copilot";
		const presetLocked = !this.existing && !this.cloudWrap.hidden &&
			(isCloudService(this.cloudPreset.value) || this.cloudPreset.value === "copilot");
		const fixed = this.existing || Boolean(connection?.gateway);
		this.provider.disabled = fixed || presetLocked;
		for (const input of [this.endpoint, this.auth]) {
			input.disabled = fixed || presetLocked || sdkAccount;
		}
		this.keyName.disabled = fixed || sdkAccount || this.auth.value === "google";
		this.key.disabled = sdkAccount || this.auth.value === "google" || this.auth.value === "none" || this.auth.value === "chatgpt";
		if (this.key.disabled) this.key.value = "";
		const trimmedKeyName = this.keyName.value.trim();
		const sameSavedTarget = Boolean(
			connection
			&& trimmedKeyName !== ""
			&& connection.keyName === trimmedKeyName
			&& (connection.endpointHidden ? this.endpoint.value.trim() === "" : this.endpoint.value.trim() === connection.endpoint),
		);
		if (sdkAccount) {
			this.keyHint.textContent = t(
				"Sign in with GitHub Copilot below (or set COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN), then test this connection.",
				"在下方登录 GitHub Copilot（或设置 COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN），再测试此连接。",
			);
		} else if (this.auth.value === "google") {
			this.keyHint.textContent = t(
				"Uses Google Application Default Credentials. Run gcloud auth application-default login or configure a workload identity.",
				"使用 Google 应用默认凭据。请运行 gcloud auth application-default login，或配置工作负载身份。",
			);
		} else if (this.auth.value === "chatgpt") {
			this.keyHint.textContent = this.data?.signedIn ? "This device has a saved ChatGPT sign-in." :
				"No ChatGPT sign-in is saved. For a new connection, choose API key.";
		} else if (this.auth.value === "none") {
			this.keyHint.textContent = "Use this for a service that does not require credentials.";
		} else if (sameSavedTarget && connection?.keySource === "environment") {
			this.keyHint.textContent = "The environment variable takes priority over any key saved here.";
		} else if (sameSavedTarget && connection?.keySource === "saved") {
			this.keyHint.textContent = "A key is saved on this device. Leave this field blank to keep it.";
		} else {
			this.keyHint.textContent = "Paste the key from your model service. FreeHandTS stores it on this device.";
		}
		this.renderCopilotControls();
	}

	private stopCopilotPolling(): void {
		if (this.copilotPollTimer !== null) {
			clearTimeout(this.copilotPollTimer);
			this.copilotPollTimer = null;
		}
	}

	private renderCopilotControls(): void {
		const isCopilot = this.provider.value === "copilot";
		this.copilotWrap.hidden = !isCopilot;
		if (!isCopilot) {
			this.stopCopilotPolling();
			return;
		}
		const live = this.copilotState;
		const summary = this.data?.copilot;
		const available = live?.available ?? summary?.available ?? false;
		const authenticated = live?.authenticated ?? summary?.authenticated ?? false;
		const verified = live?.verified ?? summary?.verified ?? false;
		const authState = live?.authState ?? summary?.authState ?? (available ? "unauthenticated" : "unavailable");
		const login = live?.login ?? summary?.login ?? "";
		const envToken = live?.envToken ?? summary?.envToken ?? false;
		const savedState = live?.savedState ?? summary?.savedState ?? false;
		const statusError = live?.statusError ?? summary?.statusError;
		const storageNotice = live?.storageNotice ?? summary?.storageNotice ?? "";
		const installHint = live?.installHint ?? summary?.installHint ?? "";
		const flow = live?.flow ?? { state: "idle" as const };

		if (
			available &&
			flow.state === "idle" &&
			this.dialog.open &&
			this.copilotStatusCheckedSeq !== this.loadSeq &&
			typeof this.api.copilotAuth === "function"
		) {
			this.copilotStatusCheckedSeq = this.loadSeq;
			const reqSeq = this.loadSeq;
			void this.api.copilotAuth({ action: "status" }).then((res) => {
				if (!this.dialog.open || reqSeq !== this.loadSeq || !res.ok) return;
				this.copilotState = res.data;
				this.renderCopilotControls();
			}).catch(() => {});
		}

		if (!available) {
			const envSuffix = envToken ? " (Environment token is set, but the SDK is not installed.)" : "";
			this.copilotStatusEl.textContent =
				`${installHint || "Install @microsoft/copilot-sdk@2.0.8 to enable GitHub Copilot."}${envSuffix}`;
			this.copilotNoticeEl.textContent = "";
			this.copilotConsentWrap.hidden = true;
			this.copilotDeviceEl.hidden = true;
			this.copilotLoginBtn.disabled = true;
			this.copilotCancelBtn.hidden = true;
			this.copilotLogoutBtn.hidden = true;
			return;
		}

		this.copilotNoticeEl.textContent = storageNotice;
		const inProgress = flow.state === "starting" || flow.state === "device-code";
		this.copilotConsentWrap.hidden = inProgress;
		this.copilotLoginBtn.textContent = authenticated ? "Switch GitHub account" : "Sign in with GitHub";
		this.copilotLoginBtn.disabled = inProgress || !this.copilotConsent.checked;
		this.copilotCancelBtn.hidden = !inProgress;
		this.copilotLogoutBtn.hidden = inProgress || (!authenticated && !savedState);

		const credParts: string[] = [];
		if (envToken) credParts.push("environment token present");
		if (savedState) credParts.push("saved sign-in file present");
		const credTag = credParts.length > 0 ? ` (${credParts.join(", ")})` : "";

		if (flow.state === "starting") {
			this.copilotStatusEl.textContent = "Starting GitHub Copilot sign-in…";
			this.copilotDeviceEl.hidden = true;
		} else if (flow.state === "device-code") {
			this.copilotStatusEl.textContent = "Waiting for GitHub authorization…";
			this.copilotDeviceEl.hidden = false;
			this.copilotDeviceEl.replaceChildren();
			const lead = document.createTextNode("Open ");
			const link = document.createElement("a");
			link.href = flow.url;
			link.target = "_blank";
			link.rel = "noopener noreferrer";
			link.textContent = flow.url;
			const mid = document.createTextNode(" and enter code ");
			const codeEl = document.createElement("strong");
			codeEl.textContent = flow.code;
			const tail = document.createTextNode(".");
			this.copilotDeviceEl.append(lead, link, mid, codeEl, tail);
		} else if (flow.state === "completed") {
			this.copilotStatusEl.textContent = `Signed in with GitHub Copilot${flow.login ? ` as ${flow.login}` : ""}.`;
			this.copilotDeviceEl.hidden = true;
		} else if (flow.state === "error") {
			this.copilotStatusEl.textContent = flow.message;
			this.copilotDeviceEl.hidden = true;
		} else if (authState === "offline") {
			this.copilotStatusEl.textContent = `GitHub Copilot status unavailable/offline${credTag}: ${statusError ?? "check runtime or network."}`;
			this.copilotDeviceEl.hidden = true;
		} else if (authState === "invalid") {
			this.copilotStatusEl.textContent = envToken
				? `GitHub Copilot: credentials rejected or invalid${credTag}. Check your token or sign in again.`
				: `GitHub Copilot: saved sign-in is expired or invalid${credTag}. Sign in again.`;
			this.copilotDeviceEl.hidden = true;
		} else if (authState === "unverified") {
			this.copilotStatusEl.textContent = `GitHub Copilot: credentials detected${credTag}, not yet verified by runtime.`;
			this.copilotDeviceEl.hidden = true;
		} else if (authenticated) {
			const prefix = verified ? "GitHub Copilot: signed in" : "GitHub Copilot: last verified";
			this.copilotStatusEl.textContent = login
				? `${prefix} as ${login}${credTag}.`
				: `${prefix}${credTag}.`;
			this.copilotDeviceEl.hidden = true;
		} else {
			this.copilotStatusEl.textContent = "Not signed in with GitHub Copilot (no credentials configured).";
			this.copilotDeviceEl.hidden = true;
		}
	}

	private scheduleCopilotPoll(): void {
		this.stopCopilotPolling();
		this.copilotPollTimer = setTimeout(() => {
			this.copilotPollTimer = null;
			void this.pollCopilotLogin();
		}, 1_000);
	}

	private async startCopilotLogin(): Promise<void> {
		if (!this.copilotConsent.checked) {
			this.showError("Confirm file storage before starting GitHub Copilot sign-in.");
			return;
		}
		this.error.hidden = true;
		const res = await this.api.copilotAuth({
			action: "begin-login",
			allowPlaintext: true,
			makeDefault: this.creatingProfile ? this.profileDefault.checked : false,
		});
		if (!this.dialog.open) return;
		if (!res.ok) {
			this.showError(res.error);
			return;
		}
		this.copilotState = res.data;
		this.renderCopilotControls();
		if (res.data.flow.state === "starting" || res.data.flow.state === "device-code") {
			this.scheduleCopilotPoll();
		} else if (res.data.flow.state === "completed") {
			await this.refreshAfterCopilotAuth();
		}
	}

	private async pollCopilotLogin(): Promise<void> {
		if (!this.dialog.open) return;
		const res = await this.api.copilotAuth({ action: "poll-login" });
		if (!this.dialog.open) return;
		if (!res.ok) {
			this.showError(res.error);
			return;
		}
		this.copilotState = res.data;
		this.renderCopilotControls();
		if (res.data.flow.state === "starting" || res.data.flow.state === "device-code") {
			this.scheduleCopilotPoll();
		} else if (res.data.flow.state === "completed") {
			await this.refreshAfterCopilotAuth();
		}
	}

	private async cancelCopilotLogin(): Promise<void> {
		this.stopCopilotPolling();
		const res = await this.api.copilotAuth({ action: "cancel-login" });
		if (!this.dialog.open) return;
		if (res.ok) {
			this.copilotState = res.data;
			this.renderCopilotControls();
		}
	}

	private async logoutCopilot(): Promise<void> {
		this.stopCopilotPolling();
		this.error.hidden = true;
		const res = await this.api.copilotAuth({ action: "logout" });
		if (!this.dialog.open) return;
		if (!res.ok) {
			this.showError(res.error);
			return;
		}
		this.copilotState = res.data;
		this.copilotConsent.checked = false;
		this.renderCopilotControls();
	}

	private async refreshAfterCopilotAuth(): Promise<void> {
		const viewRes = await this.api.view();
		if (viewRes.ok) {
			this.onSaved(viewRes.data);
		}
	}

	private describeBash(): void {
		switch (this.sandbox.value) {
			case "docker":
				this.sandboxHint.textContent = "Install and start Docker. FreeHandTS uses an Ubuntu container and needs access to the project folder.";
				break;
			case "host":
				this.sandboxHint.textContent = this.data?.windows
					? "Install Git for Windows with Git Bash. Commands run with your user permissions outside a Bash sandbox."
					: "Commands run with your user permissions outside a Bash sandbox.";
				break;
			default:
				this.sandboxHint.textContent = this.data?.nativeSandbox === "seatbelt"
					? "Uses the macOS Seatbelt sandbox."
					: this.data?.nativeSandbox === "bubblewrap" ? "Uses Bubblewrap on Linux."
					: this.data?.windows ? "Choose Docker or Git Bash before starting a session on Windows."
					: "Install Bubblewrap for native isolation, or explicitly choose Docker or Host Bash.";
		}
	}

	private collectModelTierOverrides(): Record<string, string | null> {
		const overrides: Record<string, string | null> = {};
		for (const item of this.modelTierRows) {
			const id = item.modelInput.value.trim();
			if (!id || Object.hasOwn(overrides, id)) {
				throw new Error("Each override needs a unique model ID.");
			}
			overrides[id] = item.tierSelect.value || null;
		}
		return overrides;
	}

	private async mutateInline(request: SettingsChange, onSuccess?: () => void): Promise<void> {
		if (!this.data || this.saving) return;
		this.saving = true;
		this.error.hidden = true;
		this.resetProbeState();
		for (const control of [this.controls, this.save, this.close, this.cancel]) control.disabled = true;
		try {
			const result = await this.api.saveSettings(request);
			if (!result.ok) throw new Error(result.error);
			const refreshed = await this.api.settings();
			if (!refreshed.ok) throw new Error(refreshed.error);
			this.data = refreshed.data;
			this.creatingProfile = false;
			const prevProfileId = this.selectedProfileId;
			if (request.operation === "delete" || !this.data.connections.some((item) => item.id === this.selectedProfileId)) {
				this.selectedProfileId = this.data.activeConnection;
			}
			if (this.selectedProfileId !== prevProfileId) {
				this.modelListFilter.value = "";
				this.modelListManufacturer.value = "";
				this.modelListAddInput.value = "";
			}
			onSuccess?.();
			this.fill();
			this.onSaved(result.data);
		} catch (error) {
			this.showError(error);
		} finally {
			this.saving = false;
			for (const control of [this.controls, this.save, this.close, this.cancel]) control.disabled = false;
		}
	}

	private async apply(): Promise<void> {
		try {
			this.updateCloudFields(true);
		} catch (error) {
			this.showError(error);
			return;
		}
		const original = this.connection();
		if ((!original && !this.creatingProfile) || !this.data || this.saving) return;
		const chosenProvider = this.data.providers.find(({ name }) => name === this.provider.value)?.name;
		const authModes: readonly AuthMode[] = ["auto", "api_key", "none", "chatgpt", "google"];
		const auth = authModes.find((mode) => mode === this.auth.value);
		const sandboxModes: readonly SandboxMode[] = ["native", "docker", "host"];
		const sandbox = sandboxModes.find((mode) => mode === this.sandbox.value);
		const editConnection = !this.existing && (this.creatingProfile || !original?.gateway);
		const isResponses = this.provider.value === "openai-responses";
		let modelTierOverrides: Record<string, string | null> | undefined;
		let compaction: CompactionSettings | undefined;
		try {
			if (!this.existing && isResponses) {
				modelTierOverrides = this.collectModelTierOverrides();
			}
			const nextCompaction = this.readCompactionForm();
			if (JSON.stringify(nextCompaction) !== JSON.stringify(this.currentCompaction())) {
				compaction = nextCompaction;
			}
		} catch (error) {
			this.showError(error);
			return;
		}

		const profile = this.selectedProfile();
		const typedName = this.profileName.value.trim();
		const useProfileFields = !this.existing && (
			this.creatingProfile
			|| this.data.connections.length > 1
			|| (profile !== undefined && (!profile.active || (typedName.length > 0 && typedName !== profile.name)))
			|| this.profileDefault.checked
		);

		const serviceTierValue = isResponses ? (this.serviceTier.value || null) : null;
		const includeServiceTier = !this.existing && (
			this.creatingProfile
			|| (editConnection && !isResponses)
			|| (isResponses && serviceTierValue !== (original?.serviceTier ?? null))
		);
		const includeModelOverrides = !this.existing && isResponses && (
			this.creatingProfile
			|| this.modelTierRows.length > 0
			|| Object.keys(original?.modelOptions ?? {}).length > 0
		);

		const request: SettingsChange = {
			scope: this.existing ? "session" : "defaults",
			model: this.model.value,
			apiKey: this.key.disabled ? undefined : this.key.value,
			...(useProfileFields ? {
				connectionId: this.creatingProfile ? "" : (profile?.id ?? this.data.activeConnection),
				...(typedName ? { connectionName: typedName } : {}),
				...(this.profileDefault.checked ? { makeDefault: true } : {}),
			} : {}),
			...(editConnection && {
				...(this.creatingProfile || chosenProvider !== original?.provider ? { provider: chosenProvider } : {}),
				...(this.creatingProfile || this.endpoint.value.trim() !== original?.endpoint ? { endpoint: this.endpoint.value.trim() } : {}),
				...(auth !== "google" && (this.creatingProfile
					? this.keyName.value.trim() !== ""
					: (this.keyNameEdited || this.autoClearedKeyName) && this.keyName.value.trim() !== (original?.keyName ?? ""))
					? { keyName: this.keyName.value.trim() } : {}),
				...(this.creatingProfile || auth !== original?.auth ? { auth } : {}),
			}),
			...(includeServiceTier ? { serviceTier: serviceTierValue } : {}),
			...(includeModelOverrides && modelTierOverrides !== undefined ? { modelTierOverrides } : {}),
			...(compaction !== undefined ? { compaction } : {}),
			...(!this.existing && sandbox !== this.data.sandbox ? { sandbox } : {}),
		};
		this.saving = true;
		this.error.hidden = true;
		this.resetProbeState();
		for (const control of [this.controls, this.save, this.close, this.cancel]) control.disabled = true;
		try {
			const result = await this.api.saveSettings(request);
			if (!result.ok) throw new Error(result.error);
			this.key.value = "";
			this.dialog.close();
			this.onSaved(result.data);
		} catch (error) {
			this.showError(error);
		} finally {
			this.saving = false;
			for (const control of [this.controls, this.save, this.close, this.cancel]) control.disabled = false;
		}
	}

	private buildProbeRequest(): ProbeConnectionRequest | undefined {
		if (!this.data) return undefined;
		const model = this.model.value.trim();
		const apiKey = this.key.disabled ? undefined : this.key.value;
		if (this.existing) {
			return {
				scope: "session",
				model,
				...(apiKey !== undefined ? { apiKey } : {}),
			};
		}
		const original = this.connection();
		const profile = this.selectedProfile();
		const connectionId = this.creatingProfile ? "" : (profile?.id ?? this.data.activeConnection);
		if (!this.creatingProfile && original?.gateway) {
			return {
				scope: "defaults",
				connectionId,
				model,
				...(apiKey !== undefined ? { apiKey } : {}),
			};
		}
		const chosenProvider = this.data.providers.find(({ name }) => name === this.provider.value)?.name;
		const authModes: readonly AuthMode[] = ["auto", "api_key", "none", "chatgpt", "google"];
		const auth = authModes.find((mode) => mode === this.auth.value);
		const endpointTrimmed = this.endpoint.value.trim();
		const preserveHidden = !this.creatingProfile
			&& Boolean(original?.endpointHidden)
			&& chosenProvider === original?.provider
			&& endpointTrimmed === "";
		return {
			scope: "defaults",
			connectionId,
			...(chosenProvider !== undefined ? { provider: chosenProvider } : {}),
			...(preserveHidden ? {} : { endpoint: endpointTrimmed }),
			...(auth !== undefined ? { auth } : {}),
			keyName: this.keyName.value.trim(),
			...(apiKey !== undefined ? { apiKey } : {}),
			model,
		};
	}

	private async runConnectionProbe(): Promise<void> {
		try {
			this.updateCloudFields(true);
		} catch (error) {
			this.showError(error);
			return;
		}
		const request = this.buildProbeRequest();
		if (!request) return;
		const seq = ++this.probeSeq;
		const targetConnectionId = request.scope === "defaults" ? request.connectionId : undefined;
		this.testConnection.disabled = true;
		this.probeStatus.textContent = "Checking model list…";
		try {
			const res = await this.api.probeConnection(request);
			if (seq !== this.probeSeq || !this.dialog.open) return;
			if (!res.ok) {
				this.probeStatus.textContent = `Check failed: ${res.error}`;
				return;
			}
			this.probeStatus.textContent = res.data.ok
				? `Connected · ${res.data.count} model(s) discovered`
				: res.data.unavailable
					? t(
							res.data.error ?? "Model list unavailable.",
							"此服务不提供模型列表。可选择已配置的模型或输入模型 ID，首次请求将验证部署权限。",
						)
					: `Connection check failed: ${res.data.error ?? "unreachable"}`;
			if (res.data.ok && Array.isArray(res.data.models) && !this.existing && !this.creatingProfile) {
				const profile = this.selectedProfile();
				if (profile && targetConnectionId === profile.id && this.matchesSavedProfileIdentity(profile)) {
					this.discoveredModelsByConnection.set(profile.id, [...res.data.models]);
					this.renderModelList();
				}
			}
		} catch (error) {
			if (seq !== this.probeSeq || !this.dialog.open) return;
			this.probeStatus.textContent = `Check failed: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			if (seq === this.probeSeq) {
				this.testConnection.disabled = false;
			}
		}
	}

	private showError(error: unknown): void {
		this.error.textContent = error instanceof Error ? error.message : String(error);
		this.error.hidden = false;
	}

	private matchesSavedProfileIdentity(profile: ConnectionProfile): boolean {
		const conn = profile.connection;
		if (conn.gateway) return true;
		const endpointTrimmed = this.endpoint.value.trim();
		const endpointMatches = conn.endpointHidden
			? endpointTrimmed === ""
			: endpointTrimmed === conn.endpoint;
		return (
			this.provider.value === conn.provider
			&& endpointMatches
			&& this.auth.value === conn.auth
			&& this.keyName.value.trim() === conn.keyName
		);
	}

	private getOrCreateModelListDraft(profile: ConnectionProfile): ModelListDraft {
		let draft = this.modelListDrafts.get(profile.id);
		if (!draft) {
			draft = { checked: new Set(profile.models ?? []), added: [] };
			this.modelListDrafts.set(profile.id, draft);
		}
		return draft;
	}

	private candidateModelNames(profile: ConnectionProfile): string[] {
		const currentModel = profile.connection.model.trim();
		const discovered = this.discoveredModelsByConnection.get(profile.id) ?? [];
		const draft = this.modelListDrafts.get(profile.id);
		return [...new Set([
			...(currentModel ? [currentModel] : []),
			...(profile.models ?? []),
			...discovered,
			...(draft?.added ?? []),
		])];
	}

	private selectedModelListNames(profile: ConnectionProfile): string[] {
		const currentModel = profile.connection.model.trim();
		const draft = this.modelListDrafts.get(profile.id);
		const checked = draft ? draft.checked : new Set(profile.models ?? []);
		return this.candidateModelNames(profile).filter((name) => name === currentModel || checked.has(name));
	}

	private addCustomModelId(): void {
		const profile = this.selectedProfile();
		if (!profile || this.existing || this.creatingProfile) return;
		const name = this.modelListAddInput.value.trim();
		if (!name) return;
		const draft = this.getOrCreateModelListDraft(profile);
		if (!draft.added.includes(name)) {
			draft.added.push(name);
		}
		draft.checked.add(name);
		this.modelListAddInput.value = "";
		if (this.modelListManufacturer.value && manufacturerOf(name) !== this.modelListManufacturer.value) {
			this.modelListManufacturer.value = "";
		}
		const query = this.modelListFilter.value.trim();
		if (query && !modelMatchesSearch(name, query)) {
			this.modelListFilter.value = "";
		}
		this.renderModelList();
	}

	private updateModelListButtons(profile: ConnectionProfile): void {
		const zh = activeUiLanguage() === "zh-CN";
		const names = this.selectedModelListNames(profile);
		let reason = "";
		if (names.length === 0) {
			reason = zh ? "勾选要提供的模型 —— 最多 1000 个。" : "Tick the models to offer — up to 1000.";
		} else if (names.length > 1000) {
			reason = zh ? `最多 1000 个模型；已勾选 ${names.length} 个。` : `At most 1000 models; ${names.length} are ticked.`;
		} else if (names.some((name) => name.length > 1000)) {
			reason = zh ? "每个模型 ID 最多 1000 个字符。" : "Each model ID is at most 1000 characters.";
		} else if (JSON.stringify(names).length > 100_000) {
			reason = zh ? "列表过大，无法保存。" : "The list is too large to save.";
		}
		this.modelListSave.disabled = Boolean(reason);
		this.modelListSave.title = reason;
		const hasSaved = Boolean(profile.models && profile.models.length > 0);
		this.modelListReset.disabled = !hasSaved;
		this.modelListReset.title = hasSaved ? "" : (zh ? "没有可移除的已保存列表" : "No saved list to remove");
	}

	private renderModelList(): void {
		const profile = this.selectedProfile();
		const show = Boolean(profile && !this.existing && !this.creatingProfile && this.data?.persisted);
		this.modelListWrap.hidden = !show;
		if (!show || !profile) {
			this.modelListChecklist.replaceChildren();
			this.modelListManufacturer.value = "";
			this.modelListManufacturer.hidden = true;
			return;
		}
		const zh = activeUiLanguage() === "zh-CN";
		const currentModel = profile.connection.model.trim();
		const savedSet = new Set(profile.models ?? []);
		const discovered = this.discoveredModelsByConnection.get(profile.id);
		const discoveredSet = discovered ? new Set(discovered) : null;
		const draft = this.modelListDrafts.get(profile.id);
		const addedSet = new Set(draft?.added ?? []);
		const all = this.candidateModelNames(profile);
		const allGroups = manufacturerGroups(all, (name) => name);
		const selectedMaker = syncManufacturerSelect(this.modelListManufacturer, allGroups.keys());
		const query = this.modelListFilter.value.trim();

		const activeEl = document.activeElement;
		const focusedName = activeEl instanceof HTMLInputElement && this.modelListChecklist.contains(activeEl)
			? activeEl.dataset.modelName ?? null
			: null;
		const prevScrollTop = this.modelListChecklist.scrollTop;

		const renderRow = (name: string): HTMLLabelElement => {
			const row = document.createElement("label");
			row.className = "settings-model-checklist-row";
			const box = document.createElement("input");
			box.type = "checkbox";
			box.dataset.modelName = name;
			const isDefault = name === currentModel;
			box.checked = isDefault || (draft ? draft.checked.has(name) : savedSet.has(name));
			box.disabled = isDefault;
			box.addEventListener("change", () => {
				const d = this.getOrCreateModelListDraft(profile);
				if (box.checked) d.checked.add(name);
				else d.checked.delete(name);
				this.updateModelListButtons(profile);
			});
			const nameSpan = document.createElement("span");
			nameSpan.className = "settings-model-checklist-name";
			nameSpan.textContent = name;
			row.append(box, nameSpan);
			if (savedSet.has(name)) {
				const mark = document.createElement("span");
				mark.className = "settings-model-checklist-mark";
				mark.textContent = zh ? "已保存" : "saved";
				row.append(mark);
			}
			if (discoveredSet && !discoveredSet.has(name) && !addedSet.has(name)) {
				const mark = document.createElement("span");
				mark.className = "settings-model-checklist-mark";
				mark.textContent = zh ? "服务未列出" : "not listed by the service";
				row.append(mark);
			}
			return row;
		};

		const frag = document.createDocumentFragment();
		for (const [maker, names] of allGroups) {
			if (selectedMaker && maker !== selectedMaker) continue;
			const visible = names.filter((name) => modelMatchesSearch(name, query));
			if (!visible.length) continue;
			const rows = visible.map(renderRow);
			if (allGroups.size === 1) {
				frag.append(...rows);
				continue;
			}
			const group = document.createElement("div");
			group.className = "settings-model-checklist-group";
			group.dataset.manufacturer = maker;
			group.setAttribute("role", "group");
			group.setAttribute("aria-label", manufacturerLabel(maker));
			const heading = document.createElement("label");
			heading.className = "section-label settings-model-checklist-group-label";
			const toggle = document.createElement("input");
			toggle.type = "checkbox";
			toggle.className = "settings-model-group-toggle";
			toggle.setAttribute("aria-label", t(`Select visible ${maker} models`, `选择可见的 ${manufacturerLabel(maker)} 模型`));
			heading.append(toggle, manufacturerLabel(maker));
			group.append(heading, ...rows);
			const boxes = group.querySelectorAll<HTMLInputElement>("input[data-model-name]:enabled");
			const syncToggle = () => {
				const checked = [...boxes].filter((box) => box.checked).length;
				toggle.disabled = boxes.length === 0;
				toggle.checked = checked === boxes.length;
				toggle.indeterminate = checked > 0 && checked < boxes.length;
			};
			toggle.addEventListener("change", () => {
				const draft = this.getOrCreateModelListDraft(profile);
				for (const box of boxes) {
					const name = box.dataset.modelName!;
					box.checked = toggle.checked;
					if (box.checked) draft.checked.add(name);
					else draft.checked.delete(name);
				}
				this.updateModelListButtons(profile);
			});
			group.addEventListener("change", syncToggle);
			syncToggle();
			frag.append(group);
		}
		if (!frag.childElementCount) frag.append(t("No matching models", "没有匹配的模型"));
		this.modelListChecklist.replaceChildren(frag);
		if (focusedName) {
			for (const input of this.modelListChecklist.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
				if (input.dataset.modelName === focusedName) {
					input.focus({ preventScroll: true });
					break;
				}
			}
			this.modelListChecklist.scrollTop = prevScrollTop;
		}
		this.modelListFilter.hidden = all.length <= 10 && allGroups.size <= 1 && !query;
		this.modelListStatus.textContent = savedSet.size > 0
			? (zh
				? `已保存列表：${savedSet.size} 个模型 —— 选择器无需询问服务即可使用`
				: `Saved list: ${savedSet.size} model${savedSet.size === 1 ? "" : "s"} — pickers use it without asking the service`)
			: (zh
				? "没有已保存列表 —— 选择器会询问服务"
				: "No saved list — pickers ask the service");
		this.updateModelListButtons(profile);
	}
}

function fillTierSelect(select: HTMLSelectElement, value: string, inherited: boolean): void {
	select.replaceChildren();
	const choices: Array<readonly [string, string]> = [
		["", inherited ? "Inherit connection" : "Unspecified (server default)"],
		...TIER_CHOICES,
	];
	if (value && !choices.some(([key]) => key === value)) {
		choices.push([value, value]);
	}
	for (const [key, label] of choices) {
		const option = document.createElement("option");
		option.value = key;
		option.textContent = label;
		select.append(option);
	}
	select.value = value;
}

function field<T extends HTMLElement>(id: string, type: { new(): T }): T {
	const value = document.getElementById(id);
	if (value instanceof type) return value;
	throw new Error(`Missing settings control: ${id}`);
}
