import type { ProviderName, ReasoningEffort } from "@freehandts/core";
import {
	canonicalizeEffort,
	DEFAULT_EFFORTS,
	effortUiLabel,
	formatEffortChangeNotice,
	type CanonicalEffort,
} from "./effort-ui.js";
import { errorMessage } from "./dom.js";
import { localizePhrase, t } from "./i18n.js";
import {
	manufacturerGroups,
	manufacturerLabel,
	manufacturerOf,
	modelMatchesSearch,
	syncManufacturerSelect,
} from "./model-manufacturer.js";
import type { DefaultConnectionSummary, DesktopBridge, Meter, Reply, Settings, SettingsChange, Workspace } from "./protocol.js";

const LEGACY_FAVORITES_KEY = "freehand.modelPicker.favorites";
const LEGACY_RECENT_KEY = "freehand.modelPicker.recent";
const FAVORITES_BY_CONNECTION_KEY = "freehand.modelPicker.favoritesByConnection";
const RECENT_BY_CONNECTION_KEY = "freehand.modelPicker.recentByConnection";
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type ModelListKind = "favorites" | "recent";

type BrandKind = "openai" | "anthropic" | "gemini" | "deepseek" | "generic";

function detectBrand(model: string): BrandKind {
	const maker = manufacturerOf(model);
	if (maker === "OpenAI") return "openai";
	if (maker === "Anthropic") return "anthropic";
	if (maker === "Google") return "gemini";
	if (maker === "DeepSeek") return "deepseek";
	return "generic";
}

function brandSvg(brand: BrandKind): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "0 0 16 16");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("class", `model-brand-icon brand-${brand}`);
	const addPath = (d: string, fill = "none") => {
		const p = document.createElementNS(ns, "path");
		p.setAttribute("d", d);
		if (fill !== "none") {
			p.setAttribute("fill", fill);
			p.setAttribute("stroke", "none");
		}
		svg.append(p);
	};
	switch (brand) {
		case "openai":
			addPath("M8 2.2 12.6 4.9v5.4L8 13.8 3.4 10.3V4.9Z");
			addPath("M8 5.2v5.6M5.5 6.6l5 2.8M10.5 6.6l-5 2.8");
			break;
		case "anthropic":
			addPath("M5.1 12.5 8 3.5l2.9 9M6.2 9.4h3.6");
			break;
		case "gemini":
			addPath("M8 2c.7 3.2 2.8 5.3 6 6-3.2.7-5.3 2.8-6 6-.7-3.2-2.8-5.3-6-6 3.2-.7 5.3-2.8 6-6Z", "currentColor");
			break;
		case "deepseek":
			addPath("M3 9.2c1.2-3.3 4.3-5.2 8.2-4.6 1.5.2 2.2 1.2 1.8 2.6-.5 1.8-2.2 3.3-4.6 4.1-2.2.7-4.2.2-5.4-2.1Z");
			addPath("M9.6 7.3a.7.7 0 1 0 .1 0", "currentColor");
			break;
		default:
			addPath("M8 2.5 9.6 6.4 13.5 8 9.6 9.6 8 13.5 6.4 9.6 2.5 8 6.4 6.4Z");
			break;
	}
	return svg;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage : null;
	} catch {
		return null;
	}
}

function cleanStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function readStringList(key: string, storage: Pick<Storage, "getItem"> | null = defaultStorage()): string[] {
	try {
		const raw = storage?.getItem(key);
		if (!raw) return [];
		return cleanStringList(JSON.parse(raw));
	} catch {
		return [];
	}
}

function readScopedModelMap(
	key: string,
	storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): Record<string, string[]> {
	const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	try {
		const raw = storage?.getItem(key);
		if (!raw) return out;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
		for (const [scopeKey, list] of Object.entries(parsed as Record<string, unknown>)) {
			if (!scopeKey || FORBIDDEN_MAP_KEYS.has(scopeKey) || !Array.isArray(list)) continue;
			out[scopeKey] = cleanStringList(list);
		}
	} catch {
		return out;
	}
	return out;
}

function scopedKeys(kind: ModelListKind): readonly [string, string] {
	return kind === "favorites"
		? [FAVORITES_BY_CONNECTION_KEY, LEGACY_FAVORITES_KEY]
		: [RECENT_BY_CONNECTION_KEY, LEGACY_RECENT_KEY];
}

export function readScopedModelList(
	kind: ModelListKind,
	scopeKey: string,
	storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): string[] {
	const [mapKey, legacyKey] = scopedKeys(kind);
	const normalizedScope = scopeKey && !FORBIDDEN_MAP_KEYS.has(scopeKey) ? scopeKey : "current";
	const map = readScopedModelMap(mapKey, storage);
	if (Object.hasOwn(map, normalizedScope)) {
		return [...map[normalizedScope]!];
	}
	return readStringList(legacyKey, storage);
}

export function writeScopedModelList(
	kind: ModelListKind,
	scopeKey: string,
	items: readonly string[],
	storage: Pick<Storage, "getItem" | "setItem"> | null = defaultStorage(),
): void {
	const [mapKey] = scopedKeys(kind);
	const normalizedScope = scopeKey && !FORBIDDEN_MAP_KEYS.has(scopeKey) ? scopeKey : "current";
	try {
		const map = readScopedModelMap(mapKey, storage);
		map[normalizedScope] = cleanStringList(items);
		const plain: Record<string, string[]> = {};
		for (const [k, v] of Object.entries(map)) {
			if (!FORBIDDEN_MAP_KEYS.has(k)) plain[k] = v;
		}
		storage?.setItem(mapKey, JSON.stringify(plain));
	} catch {}
}

export interface ModelPickerAppliedContext {
	readonly scope: "session" | "defaults";
	readonly sessionId: string | null;
	readonly shouldFocus: boolean;
}

export interface ModelPickerOptions {
	readonly trigger: HTMLButtonElement;
	readonly popover: HTMLElement;
	readonly api: DesktopBridge;
	readonly scope?: "session" | "defaults";
	readonly onApplied: (workspace: Workspace, infoNotice?: string, context?: ModelPickerAppliedContext) => boolean | void;
	readonly onError: (message: string) => void;
	readonly onCloseFocus: () => void;
	readonly onOpenSettings?: (scope: "defaults" | "session", modelListConnection?: string | null) => void;
	readonly isBusy: () => boolean;
}

interface ModelTarget {
	readonly model: string;
	readonly connectionId?: string;
	readonly connectionName?: string;
	readonly provider?: ProviderName | null;
	readonly gateway?: boolean;
}

export function resolveModelRowProvider(target: Pick<ModelTarget, "model" | "provider" | "gateway">): ProviderName | null {
	if (target.gateway) {
		return target.model.includes("claude-")
			? "anthropic"
			: target.model.includes("gemini-")
				? "openai-chat"
				: "openai-responses";
	}
	return target.provider ?? null;
}

function providerDisplayName(provider: ProviderName | null | undefined): string | null {
	return provider === "openai-responses" ? "OpenAI Responses"
		: provider === "openai-chat" ? "OpenAI Chat"
		: provider === "anthropic" ? "Anthropic"
		: provider === "copilot" ? "GitHub Copilot"
		: provider === "gemini" ? "Gemini"
		: null;
}

interface PickerRow extends ModelTarget {
	readonly group: string;
}

export class ModelPicker {
	private scope: "session" | "defaults";
	private currentModel = "";
	private currentEffort: ReasoningEffort = "high";
	private currentEfforts: readonly CanonicalEffort[] = [...DEFAULT_EFFORTS];
	private defaultEfforts: readonly CanonicalEffort[] = [...DEFAULT_EFFORTS];
	private modelEffortsMap: Record<string, readonly CanonicalEffort[]> = {};
	private savedModels: readonly string[] | null = null;
	private discoveredModels: readonly string[] | null = null;
	private loadedScopeKey: string | null = null;
	private currentConnectionId: string | null = null;
	private currentConnectionName: string | null = null;
	private currentProvider: ProviderName | null = null;
	private currentGateway = false;
	private currentConnectionScope: string | null = null;
	private defaultReady = true;
	private profileCount = 0;
	private hasSession = false;
	private currentSessionId: string | null = null;
	private open = false;
	private showSeq = 0;
	private contextSeq = 0;
	private applySeq = 0;
	private readonly pendingSaves = new Map<string, Promise<Reply<Workspace>>>();
	private profileTargets: ModelTarget[] = [];
	private knownModels: string[] = [];
	private rows: PickerRow[] = [];
	private activeIdx = 0;
	private highlighted?: ModelTarget | undefined;

	private readonly scopeHeading: HTMLElement;
	private readonly searchInput: HTMLInputElement;
	private readonly makerSelect: HTMLSelectElement;
	private readonly effortLabel: HTMLSpanElement;
	private readonly effortRow: HTMLDivElement;
	private readonly listEl: HTMLDivElement;
	private readonly footWrap: HTMLDivElement;
	private readonly footHint: HTMLParagraphElement;
	private readonly configureBtn: HTMLButtonElement | null = null;

	public constructor(private readonly opts: ModelPickerOptions) {
		this.scope = opts.scope ?? "session";
		this.hasSession = this.scope !== "defaults";
		const header = document.createElement("div");
		header.className = "model-picker-head";
		this.scopeHeading = document.createElement("strong");
		this.scopeHeading.className = "model-picker-scope";
		const controls = document.createElement("div");
		controls.className = "model-picker-controls";
		this.searchInput = document.createElement("input");
		this.searchInput.type = "search";
		this.searchInput.className = "model-picker-search";
		this.searchInput.autocomplete = "off";
		this.makerSelect = document.createElement("select");
		this.makerSelect.className = "model-picker-maker";
		this.makerSelect.hidden = true;
		controls.append(this.searchInput, this.makerSelect);
		header.append(this.scopeHeading, controls);

		const effortWrap = document.createElement("div");
		effortWrap.className = "model-picker-effort-wrap";
		this.effortLabel = document.createElement("span");
		this.effortLabel.className = "model-picker-section-label";
		this.effortRow = document.createElement("div");
		this.effortRow.className = "model-picker-efforts";
		this.effortRow.setAttribute("role", "radiogroup");
		effortWrap.append(this.effortLabel, this.effortRow);

		this.listEl = document.createElement("div");
		this.listEl.className = "model-picker-list";
		this.listEl.setAttribute("role", "listbox");
		this.listEl.id = `${opts.popover.id}-models`;
		this.searchInput.setAttribute("aria-controls", this.listEl.id);
		this.searchInput.setAttribute("aria-autocomplete", "list");

		this.footWrap = document.createElement("div");
		this.footWrap.className = "model-picker-foot-wrap";
		this.footHint = document.createElement("p");
		this.footHint.className = "model-picker-foot";
		this.footWrap.append(this.footHint);
		if (opts.onOpenSettings) {
			const openSettings = opts.onOpenSettings;
			const configureBtn = document.createElement("button");
			configureBtn.type = "button";
			configureBtn.className = "model-picker-settings-btn";

			configureBtn.addEventListener("click", () => {
				this.close(false);
				openSettings(this.scope, this.currentConnectionId);
			});
			this.configureBtn = configureBtn;
			this.footWrap.append(configureBtn);
		}

		opts.popover.replaceChildren(header, this.listEl, effortWrap, this.footWrap);
		this.syncScopeCopy();

		opts.trigger.addEventListener("click", () => {
			if (this.open) this.close(true);
			else void this.show();
		});
		this.searchInput.addEventListener("input", () => {
			this.highlighted = undefined;
			this.renderList();
		});
		this.makerSelect.addEventListener("change", () => {
			this.highlighted = undefined;
			this.renderList();
		});
		opts.popover.addEventListener("keydown", (event) => this.onKeyDown(event));
		document.addEventListener("mousedown", (event) => {
			if (!this.open) return;
			const target = event.target;
			if (target instanceof Node && !opts.popover.contains(target) && !opts.trigger.contains(target)) {
				this.close(false);
			}
		});
	}

	private syncScopeCopy(): void {
		const isDefaults = this.isDefaultsScope();
		const shortcutsHint = localizePhrase("↑↓ move · Enter switch · ⌘/Ctrl+D star · Esc close");
		this.scopeHeading.textContent = localizePhrase(isDefaults ? "Model for new sessions" : "Model for this session");
		this.searchInput.placeholder = isDefaults
			? t("Search models or connections", "搜索模型或连接")
			: t("Search models or enter an ID", "搜索模型或输入 ID");
		this.searchInput.setAttribute(
			"aria-label",
			localizePhrase(isDefaults ? "Search connection or enter model ID" : "Search or enter model ID"),
		);
		this.searchInput.title = shortcutsHint;
		this.makerSelect.setAttribute("aria-label", t("Manufacturer", "厂商"));
		this.makerSelect.title = t("Filter by manufacturer", "按厂商筛选");
		const effortText = localizePhrase("Reasoning effort");
		this.effortLabel.textContent = effortText;
		this.effortRow.setAttribute("aria-label", effortText);
		this.listEl.setAttribute("aria-label", localizePhrase(isDefaults ? "Connections and models" : "Models"));
		this.footHint.textContent = t("↑↓ Navigate · Enter to select", "↑↓ 选择 · Enter 切换");
		this.footHint.title = shortcutsHint;
		if (this.configureBtn) {
			this.configureBtn.textContent = t("Manage models…", "管理模型…");
		}
	}

	private resetConnectionCache(): void {
		this.savedModels = null;
		this.discoveredModels = null;
		this.loadedScopeKey = null;
		this.modelEffortsMap = {};
	}

	public refreshCopy(): void {
		this.syncScopeCopy();
		this.renderTrigger();
		if (this.open) {
			this.renderEfforts();
			this.renderList();
		}
	}

	private isDefaultsScope(): boolean {
		return this.scope === "defaults" || !this.hasSession;
	}

	public isOpen(): boolean {
		return this.open;
	}

	private activeScopeKey(): string {
		return this.currentConnectionScope ?? this.currentConnectionId ?? "current";
	}

	private effortsFor(model: string): readonly CanonicalEffort[] {
		const trimmed = model.trim();
		if (trimmed && trimmed === this.currentModel) {
			return this.currentEfforts;
		}
		if (trimmed && Object.hasOwn(this.modelEffortsMap, trimmed)) {
			return this.modelEffortsMap[trimmed]!;
		}
		return this.defaultEfforts;
	}

	public updateMeter(meter: Meter | null): void {
		const scopeChanged = this.scope !== "session";
		const nextSessionId = meter?.sessionId ?? null;
		const sessionChanged = this.currentSessionId !== nextSessionId;
		const prevScope = this.currentConnectionScope;
		if (scopeChanged || sessionChanged) {
			this.contextSeq += 1;
			if (this.open) this.close(false);
			else this.showSeq += 1;
		}
		this.scope = "session";
		this.hasSession = meter !== null;
		this.currentSessionId = nextSessionId;
		this.profileTargets = [];
		this.currentModel = meter?.model ?? "";
		this.currentProvider = meter?.provider ?? null;
		this.currentGateway = meter?.gateway === true;
		this.currentEffort = meter?.reasoningEffort ?? "high";
		this.currentEfforts = meter?.efforts ? [...meter.efforts] : [...this.defaultEfforts];
		if (meter) {
			this.currentConnectionId = meter.connectionId;
			this.currentConnectionName = meter.connectionName ?? null;
			this.currentConnectionScope = meter.connectionScope;
		} else {
			this.currentConnectionId = null;
			this.currentConnectionName = null;
			this.currentConnectionScope = null;
		}
		if (scopeChanged || sessionChanged || prevScope !== this.currentConnectionScope) {
			this.resetConnectionCache();
		}
		this.syncScopeCopy();
		this.renderTrigger();
		if (this.open) {
			this.renderEfforts();
			this.renderList();
		}
	}

	public updateDefaultConnection(summary: DefaultConnectionSummary | null): void {
		const scopeChanged = this.scope !== "defaults";
		const sessionChanged = this.currentSessionId !== null;
		const prevCid = this.currentConnectionId;
		if (scopeChanged || sessionChanged) {
			this.contextSeq += 1;
			if (this.open) this.close(false);
			else this.showSeq += 1;
		}
		this.scope = "defaults";
		this.hasSession = false;
		this.currentSessionId = null;
		this.currentConnectionId = summary?.connectionId ?? null;
		this.currentConnectionName = summary?.connectionName ?? null;
		this.currentConnectionScope = summary?.connectionId ?? null;
		this.currentModel = summary?.model ?? "";
		this.currentProvider = summary?.provider ?? null;
		this.currentGateway = summary?.gateway === true;
		this.currentEffort = summary?.reasoningEffort ?? "high";
		this.currentEfforts = summary?.efforts ? [...summary.efforts] : [...this.defaultEfforts];
		this.defaultReady = summary?.ready ?? false;
		this.profileCount = summary?.profileCount ?? 0;
		if (scopeChanged || sessionChanged || prevCid !== this.currentConnectionId) {
			this.profileTargets = [];
			this.resetConnectionCache();
		}
		this.syncScopeCopy();
		this.renderTrigger();
		if (this.open) {
			this.renderEfforts();
			this.renderList();
		}
	}

	public async show(): Promise<void> {
		if (this.opts.isBusy()) {
			this.opts.onError(localizePhrase("Stop the current turn before switching model or effort."));
			return;
		}
		if (this.scope === "defaults" && !this.defaultReady && this.profileCount <= 1 && this.opts.onOpenSettings) {
			this.opts.onOpenSettings("defaults");
			return;
		}
		const isDefaults = this.isDefaultsScope();
		const targetSessionId = isDefaults ? null : this.currentSessionId;
		const myContextSeq = this.contextSeq;
		const seq = ++this.showSeq;
		this.open = true;
		this.discoveredModels = null;
		if (this.loadedScopeKey !== this.activeScopeKey()) {
			this.savedModels = null;
			this.modelEffortsMap = {};
		}
		this.opts.popover.hidden = false;
		this.opts.trigger.setAttribute("aria-expanded", "true");
		this.searchInput.value = "";
		this.makerSelect.value = "";
		this.highlighted = undefined;
		this.renderEfforts();
		this.renderList();
		this.searchInput.focus({ preventScroll: true });

		const reply = await this.opts.api.settings();
		if (
			!this.open ||
			seq !== this.showSeq ||
			myContextSeq !== this.contextSeq ||
			this.opts.isBusy() ||
			!reply.ok
		) return;
		if (isDefaults ? !this.isDefaultsScope() : (this.isDefaultsScope() || this.currentSessionId !== targetSessionId || !reply.data.session)) {
			return;
		}
		this.ingestSettings(reply.data);
		const loadedScope = this.activeScopeKey();
		this.loadedScopeKey = loadedScope;
		this.renderTrigger();
		this.renderEfforts();
		this.renderList();

		// When a connection has a saved model list, offer that exact list with zero network discovery requests.
		if (this.savedModels !== null) return;
		if (isDefaults && !this.defaultReady) return;
		const probeRequest = isDefaults
			? { scope: "defaults" as const, connectionId: reply.data.activeConnection }
			: { scope: "session" as const, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
		try {
			const probe = await this.opts.api.probeConnection(probeRequest);
			if (
				!this.open ||
				seq !== this.showSeq ||
				myContextSeq !== this.contextSeq ||
				this.opts.isBusy() ||
				(isDefaults ? !this.isDefaultsScope() : (this.isDefaultsScope() || this.currentSessionId !== targetSessionId)) ||
				this.activeScopeKey() !== loadedScope
			) return;
			if (probe.ok && probe.data.ok && Array.isArray(probe.data.models) && probe.data.models.length > 0) {
				this.discoveredModels = [...probe.data.models];
				if (probe.data.efforts) {
					this.modelEffortsMap = { ...this.modelEffortsMap, ...probe.data.efforts };
					if (this.currentModel && Object.hasOwn(probe.data.efforts, this.currentModel)) {
						this.currentEfforts = [...probe.data.efforts[this.currentModel]!];
					}
				}
				this.renderTrigger();
				this.renderEfforts();
				this.renderList();
			}
		} catch {
			// Offline or service without /models: keep knownModels fallback quietly.
		}
	}

	public close(restoreFocus: boolean): void {
		if (!this.open) return;
		this.showSeq += 1;
		this.open = false;
		this.opts.popover.hidden = true;
		this.opts.trigger.setAttribute("aria-expanded", "false");
		if (restoreFocus) this.opts.onCloseFocus();
	}

	private ingestSettings(settings: Settings): void {
		this.defaultEfforts = settings.defaultEfforts ? [...settings.defaultEfforts] : [...DEFAULT_EFFORTS];
		const seen = new Set<string>();
		const list: string[] = [];
		const add = (m: string | undefined) => {
			const clean = m?.trim() ?? "";
			if (!clean || seen.has(clean)) return;
			seen.add(clean);
			list.push(clean);
		};
		if (this.isDefaultsScope()) {
			this.currentConnectionId = settings.activeConnection;
			this.currentConnectionScope = settings.activeConnection;
			const activeProfile = settings.connections.find((item) => item.id === settings.activeConnection);
			this.currentConnectionName = activeProfile?.name ?? settings.defaults.connectionName ?? null;
			this.currentGateway = settings.defaults.gateway === true;
			this.profileCount = settings.connections.length;
			this.profileTargets = settings.connections.flatMap((conn) => {
				if (conn.id === settings.activeConnection) return [];
				const models = conn.models?.length ? conn.models : [conn.connection.model.trim()];
				return [...new Set(models)].map((model) => ({
					model,
					connectionId: conn.id,
					connectionName: conn.name,
					provider: conn.connection.provider,
					gateway: conn.connection.gateway === true,
				}));
			});
			this.savedModels = settings.defaultModels ? [...settings.defaultModels] : null;
			this.modelEffortsMap = settings.defaultModelEfforts ? { ...settings.defaultModelEfforts } : {};
			if (settings.defaults.efforts) {
				this.currentEfforts = [...settings.defaults.efforts];
			}
			if (settings.defaults.reasoningEffort) {
				this.currentEffort = settings.defaults.reasoningEffort;
			}
			add(this.currentModel);
			add(settings.defaults.model);
			for (const m of settings.knownModels ?? []) add(m);
		} else {
			this.profileTargets = [];
			this.currentConnectionId = settings.session?.connectionId ?? null;
			this.currentConnectionName = settings.session?.connectionName ?? null;
			this.currentGateway = settings.session?.gateway === true;
			this.currentConnectionScope =
				settings.session?.connectionScope ?? settings.session?.connectionId ?? this.currentConnectionScope;
			this.savedModels = settings.sessionModels ? [...settings.sessionModels] : null;
			this.modelEffortsMap = settings.sessionModelEfforts ? { ...settings.sessionModelEfforts } : {};
			if (settings.session?.efforts) {
				this.currentEfforts = [...settings.session.efforts];
			}
			if (settings.session?.reasoningEffort) {
				this.currentEffort = settings.session.reasoningEffort;
			}
			add(this.currentModel);
			add(settings.session?.model);
			if (settings.session?.connectionId) {
				const bound = settings.connections.find((conn) => conn.id === settings.session?.connectionId);
				add(bound?.connection.model);
			}
			for (const m of settings.knownModels ?? []) add(m);
		}
		this.knownModels = list;
	}

	private renderTrigger(): void {
		const btn = this.opts.trigger;
		const isDefaults = this.isDefaultsScope();
		btn.dataset.scope = isDefaults ? "defaults" : "session";
		btn.dataset.model = this.currentModel;
		if (this.currentConnectionName) btn.dataset.connectionName = this.currentConnectionName;
		else delete btn.dataset.connectionName;
		if (isDefaults) {
			btn.dataset.ready = String(this.defaultReady);
			btn.classList.toggle("needs-setup", !this.defaultReady);
		} else {
			delete btn.dataset.ready;
			btn.classList.remove("needs-setup");
			if (!this.currentModel) {
				delete btn.dataset.effort;
				btn.replaceChildren();
				const fallback = localizePhrase("Switch model and reasoning effort");
				btn.title = fallback;
				btn.setAttribute("aria-label", fallback);
				return;
			}
		}

		const scopeLabel = localizePhrase(isDefaults ? "New sessions" : "This session");
		const provider = providerDisplayName(this.currentProvider);
		const scope = document.createElement("span");
		scope.className = "compose-model-scope";
		scope.textContent = provider ? `${scopeLabel} · ${provider}` : scopeLabel;

		const offered = this.effortsFor(this.currentModel);
		const effortText = offered.length > 0 ? localizePhrase(effortUiLabel(this.currentEffort, offered)) : "";
		if (effortText) btn.dataset.effort = effortText;
		else delete btn.dataset.effort;

		const icon = brandSvg(detectBrand(this.currentModel));
		const setupText = localizePhrase("Set up model");
		const hasConnAndModel = Boolean(this.currentConnectionName && this.currentModel);
		const labelText = hasConnAndModel
			? `${this.currentConnectionName} · ${this.currentModel}`
			: this.currentModel || setupText;

		const name = document.createElement("span");
		name.className = "compose-model-name";
		if (hasConnAndModel) {
			const conn = document.createElement("span");
			conn.className = "compose-model-conn";
			conn.textContent = this.currentConnectionName!;
			const id = document.createElement("span");
			id.className = "compose-model-id";
			id.textContent = this.currentModel;
			name.append(conn, " · ", id);
		} else {
			name.textContent = labelText;
		}
		const model = document.createElement("span");
		model.className = "compose-model-current";
		model.append(name, scope);

		if (isDefaults && !this.defaultReady) {
			const setup = document.createElement("span");
			setup.className = "compose-model-setup";
			setup.textContent = setupText;
			if (!this.currentModel) btn.replaceChildren(icon, setup);
			else btn.replaceChildren(icon, model, setup);
			const hint = this.profileCount > 1
				? t(`${labelText} · setup needed (Alt+P to switch or configure)`, `${labelText} · 需要配置（Alt+P 切换或配置）`)
				: t(`${labelText} · configure a model connection (Alt+P)`, `${labelText} · 配置模型连接（Alt+P）`);
			btn.title = hint;
			btn.setAttribute("aria-label", hint);
			return;
		}

		const caret = document.createElement("span");
		caret.className = "compose-model-caret";
		caret.setAttribute("aria-hidden", "true");
		caret.textContent = "▾";
		const summary = effortText ? `${scope.textContent} · ${labelText} · ${effortText}` : `${scope.textContent} · ${labelText}`;
		if (effortText) {
			const effort = document.createElement("span");
			effort.className = "compose-model-effort";
			effort.textContent = effortText;
			btn.replaceChildren(icon, model, effort, caret);
		} else {
			btn.replaceChildren(icon, model, caret);
		}
		btn.title = t(`${summary} (Alt+P to switch)`, `${summary}（Alt+P 切换）`);
		btn.setAttribute("aria-label", summary);
	}

	private renderEfforts(): void {
		const offered = this.effortsFor(this.currentModel);
		if (offered.length === 0) {
			const fixed = document.createElement("span");
			fixed.className = "model-effort-fixed";
			fixed.textContent = localizePhrase("Set by the model");
			this.effortRow.replaceChildren(fixed);
			return;
		}
		const currentCanonical = canonicalizeEffort(this.currentEffort);
		const buttons = offered.map((level) => {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "model-effort-pill";
			b.dataset.effort = level;
			b.textContent = localizePhrase(effortUiLabel(level, offered));
			b.setAttribute("role", "radio");
			b.setAttribute("aria-checked", String(level === currentCanonical));
			b.addEventListener("click", () => void this.applyChange({ reasoningEffort: level }));
			return b;
		});
		this.effortRow.replaceChildren(...buttons);
	}

	private isCurrentRow(row: ModelTarget): boolean {
		if (row.connectionId !== undefined) {
			return row.connectionId === this.currentConnectionId && row.model === this.currentModel;
		}
		return row.model === this.currentModel;
	}

	private renderList(): void {
		const query = this.searchInput.value.trim();
		const currentScope = this.activeScopeKey();
		const history = new Map<string, { favorites: string[]; recent: string[] }>();
		const listsFor = (scope: string) => {
			let lists = history.get(scope);
			if (!lists) {
				lists = { favorites: readScopedModelList("favorites", scope), recent: readScopedModelList("recent", scope) };
				history.set(scope, lists);
			}
			return lists;
		};
		const { favorites, recent } = listsFor(currentScope);
		const activeModels = this.savedModels ?? (this.discoveredModels?.length ? this.discoveredModels :
			cleanStringList([this.currentModel, ...this.knownModels, ...favorites, ...recent]));
		const connection: Partial<ModelTarget> = {
			...(this.isDefaultsScope() && this.currentConnectionId ? { connectionId: this.currentConnectionId } : {}),
			...(this.currentConnectionName ? { connectionName: this.currentConnectionName } : {}),
			...(this.currentProvider ? { provider: this.currentProvider } : {}),
			...(this.currentGateway ? { gateway: true } : {}),
		};
		const targets: ModelTarget[] = activeModels.map((model) => ({ ...connection, model }));
		if (this.isDefaultsScope()) targets.push(...this.profileTargets);

		const groups = manufacturerGroups(targets, (target) => target.model);
		// Start the unfiltered catalog with the current model's family, keeping Other last.
		const currentMaker = manufacturerOf(this.currentModel);
		const firstGroup = groups.get(currentMaker);
		const ordered = [...groups];
		if (!query && firstGroup && currentMaker !== "Other") {
			ordered.splice(ordered.findIndex(([maker]) => maker === currentMaker), 1);
			ordered.unshift([currentMaker, firstGroup]);
		}
		const selectedMaker = syncManufacturerSelect(this.makerSelect, groups.keys());
		const favoriteRows: ModelTarget[] = [];
		const recentRows: ModelTarget[] = [];
		const otherRows: PickerRow[] = [];
		for (const [maker, items] of ordered) {
			if (selectedMaker && maker !== selectedMaker) continue;
			for (const item of items) {
				const scope = item.connectionId ?? currentScope;
				const lists = listsFor(scope);
				if (!selectedMaker && !query) {
					if (lists.favorites.includes(item.model)) { favoriteRows.push(item); continue; }
					if (lists.recent.includes(item.model)) { recentRows.push(item); continue; }
				}
				const providerLabel = providerDisplayName(resolveModelRowProvider(item)) ?? undefined;
				if (!modelMatchesSearch(item.model, query, item.connectionName, item.connectionId, providerLabel)) continue;
				otherRows.push({ ...item, group: groups.size > 1 ? manufacturerLabel(maker) : "" });
			}
		}
		const pinned = (items: ModelTarget[], kind: ModelListKind, group: string): PickerRow[] => {
			const rank = (item: ModelTarget) => listsFor(item.connectionId ?? currentScope)[kind].indexOf(item.model);
			return items.sort((a, b) => rank(a) - rank(b)).map((item) => ({ ...item, group }));
		};
		const nextRows = [
			...pinned(favoriteRows, "favorites", localizePhrase("Favorites")),
			...pinned(recentRows, "recent", localizePhrase("Recent")),
			...otherRows.map((row) => !row.group && (favoriteRows.length || recentRows.length)
				? { ...row, group: localizePhrase("All models") } : row),
		];
		this.rows = nextRows;
		const typed = query.toLowerCase();
		const exact = (row: PickerRow) => row.model.toLowerCase() === typed;
		const chosen = this.highlighted;
		const same = chosen ? nextRows.findIndex((row) => row.model === chosen.model && row.connectionId === chosen.connectionId) : -1;
		const preferred = query
			? nextRows.findIndex((row) => exact(row) && (row.connectionId === undefined || row.connectionId === this.currentConnectionId))
			: nextRows.findIndex((row) => this.isCurrentRow(row));
		this.activeIdx = same >= 0 ? same : preferred >= 0 ? preferred : Math.max(0, query ? nextRows.findIndex(exact) : 0);

		const frag = document.createDocumentFragment();
		if (nextRows.length === 0) {
			const empty = document.createElement("button");
			empty.type = "button";
			empty.className = "model-picker-custom";
			const custom = !selectedMaker || manufacturerOf(query) === selectedMaker ? query : "";
			const searchAll = Boolean(query && selectedMaker && !custom);
			empty.textContent = custom
				? t(`Use custom model "${custom}"`, `使用自定义模型 "${custom}"`)
				: searchAll ? t("Search all manufacturers", "在全部厂商中搜索") : localizePhrase("No models found");
			empty.disabled = !custom && !searchAll;
			if (searchAll) empty.addEventListener("click", () => {
				this.makerSelect.value = "";
				this.renderList();
				this.searchInput.focus();
			});
			if (custom) empty.addEventListener("click", () => void this.applyChange({ model: custom }));
			frag.append(empty);
		} else {
			let lastGroup: string | null = null;
			for (let i = 0; i < nextRows.length; i += 1) {
				const row = nextRows[i]!;
				if (row.group && row.group !== lastGroup) {
					lastGroup = row.group;
					const heading = document.createElement("div");
					heading.className = "model-picker-group";
					heading.textContent = row.group;
					frag.append(heading);
				}
				const rowScope = row.connectionId ?? currentScope;
				const isCurrent = this.isCurrentRow(row);
				const isFav = Boolean(row.model) && listsFor(rowScope).favorites.includes(row.model);
				const item = document.createElement("div");
				item.className = `model-picker-row${i === this.activeIdx ? " active" : ""}${isCurrent ? " current" : ""}`;
				item.setAttribute("role", "option");
				item.id = `${this.listEl.id}-${i}`;
				item.setAttribute("aria-selected", String(isCurrent));
				if (row.connectionId !== undefined) item.dataset.connectionId = row.connectionId;
				if (row.model) item.dataset.model = row.model;

				const choose = document.createElement("button");
				choose.type = "button";
				choose.className = "model-picker-choose";
				choose.append(brandSvg(detectBrand(row.model)));
				const label = document.createElement("span");
				label.className = "model-picker-label";
				const displayModel = row.model || localizePhrase("(default model)");
				label.textContent = displayModel;
				choose.append(label);
				const makerText = row.model ? manufacturerLabel(manufacturerOf(row.model)) : "";
				choose.title = [displayModel, makerText, row.connectionName].filter(Boolean).join(" · ");
				if (row.connectionName) {
					const badge = document.createElement("span");
					badge.className = "model-picker-badge";
					badge.textContent = row.connectionName;
					badge.title = row.connectionName;
					choose.append(badge);
				}
				if (isCurrent) {
					const check = document.createElement("span");
					check.className = "model-picker-check";
					check.textContent = "✓";
					choose.append(check);
				}
				choose.addEventListener("click", () => void this.applyChange({
					model: row.model,
					...(row.connectionId !== undefined ? { connectionId: row.connectionId } : {}),
				}));

				item.append(choose);
				if (row.model) {
					const star = document.createElement("button");
					star.type = "button";
					star.className = `model-picker-star${isFav ? " starred" : ""}`;
					star.setAttribute("aria-pressed", String(isFav));
					star.setAttribute(
						"aria-label",
						(isFav ? t(`Remove ${row.model} from favorites`, `取消收藏 ${row.model}`)
							: t(`Favorite ${row.model}`, `收藏 ${row.model}`)) + (row.connectionName ? ` · ${row.connectionName}` : ""),
					);
					star.title = localizePhrase(isFav ? "Remove favorite (⌘/Ctrl+D)" : "Favorite (⌘/Ctrl+D)");
					star.textContent = isFav ? "★" : "☆";
					star.addEventListener("click", (ev) => {
						ev.stopPropagation();
						this.toggleFavorite(row.model, rowScope, row.connectionId);
					});
					item.append(star);
				}
				frag.append(item);
			}
		}
		this.listEl.replaceChildren(frag);
		this.focusRow();
	}

	private focusRow(): void {
		const active = document.getElementById(`${this.listEl.id}-${this.activeIdx}`);
		if (active) {
			active.classList.add("active");
			this.searchInput.setAttribute("aria-activedescendant", active.id);
			active.scrollIntoView({ block: "nearest" });
		} else {
			this.searchInput.removeAttribute("aria-activedescendant");
		}
	}

	private toggleFavorite(model: string, scopeKey: string = this.activeScopeKey(), connectionId?: string): void {
		if (!model) return;
		const existing = readScopedModelList("favorites", scopeKey);
		const next = existing.includes(model)
			? existing.filter((m) => m !== model)
			: [model, ...existing].slice(0, 20);
		writeScopedModelList("favorites", scopeKey, next);
		this.highlighted = connectionId === undefined ? { model } : { model, connectionId };
		this.renderList();
	}

	private recordRecent(model: string, scopeKey: string = this.activeScopeKey()): void {
		if (!model) return;
		const existing = readScopedModelList("recent", scopeKey);
		const next = [model, ...existing.filter((m) => m !== model)].slice(0, 6);
		writeScopedModelList("recent", scopeKey, next);
	}

	private async saveInOrder(change: SettingsChange): Promise<Reply<Workspace>> {
		const key = change.sessionId ?? "defaults";
		const previous = this.pendingSaves.get(key);
		const save = () => this.opts.api.saveSettings(change);
		const pending = previous ? previous.then(save, save) : save();
		this.pendingSaves.set(key, pending);
		try {
			return await pending;
		} finally {
			if (this.pendingSaves.get(key) === pending) this.pendingSaves.delete(key);
		}
	}

	private async applyChange(change: {
		readonly model?: string;
		readonly connectionId?: string;
		readonly reasoningEffort?: ReasoningEffort;
	}): Promise<void> {
		const isDefaults = this.isDefaultsScope();
		const targetSessionId = isDefaults ? null : this.currentSessionId;
		if (!isDefaults && !targetSessionId) return;
		const originScopeKey = this.activeScopeKey();
		const myContextSeq = this.contextSeq;
		const myPopoverSeq = this.showSeq;
		const myApplySeq = ++this.applySeq;
		const { model, connectionId, reasoningEffort } = change;
		const beforeEffort = this.currentEffort;
		const payload: SettingsChange = {
			scope: isDefaults ? "defaults" : "session",
			...(targetSessionId !== null ? { sessionId: targetSessionId } : {}),
			...(isDefaults && connectionId !== undefined ? { operation: "activate", connectionId } : {}),
			model: model ?? "",
			...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
		};
		const isCurrent = (): boolean =>
			myContextSeq === this.contextSeq &&
			myApplySeq === this.applySeq &&
			(isDefaults
				? this.isDefaultsScope()
				: (!this.isDefaultsScope() && this.currentSessionId === targetSessionId));
		let reply: Reply<Workspace>;
		try {
			reply = await this.saveInOrder(payload);
		} catch (error) {
			if (isCurrent()) this.opts.onError(errorMessage(error));
			return;
		}
		const isStillCurrent = isCurrent();
		if (!reply.ok) {
			if (isStillCurrent) this.opts.onError(reply.error);
			return;
		}
		const responseMatchesTarget = isDefaults
			? reply.data.session === null
			: reply.data.session?.meter.sessionId === targetSessionId;
		const targetScope = isDefaults
			? (connectionId ?? (responseMatchesTarget ? reply.data.defaultConnection?.connectionId : undefined) ?? originScopeKey)
			: ((responseMatchesTarget ? (reply.data.session?.meter.connectionScope ?? reply.data.session?.meter.connectionId) : undefined) ?? originScopeKey);
		const appliedModel = model || (connectionId !== undefined && responseMatchesTarget ? reply.data.defaultConnection?.model ?? "" : "");
		if (appliedModel) this.recordRecent(appliedModel, targetScope);
		if (!isStillCurrent || !responseMatchesTarget) return;

		const afterModel = isDefaults
			? (reply.data.defaultConnection?.model ?? appliedModel ?? this.currentModel)
			: (reply.data.session?.meter.model ?? appliedModel ?? this.currentModel);
		const afterEffort = isDefaults
			? (reply.data.defaultConnection?.reasoningEffort ?? reasoningEffort ?? this.currentEffort)
			: (reply.data.session?.meter.reasoningEffort ?? reasoningEffort ?? this.currentEffort);
		const afterOffered = isDefaults
			? (reply.data.defaultConnection?.efforts ?? this.defaultEfforts)
			: (reply.data.session?.meter.efforts ?? this.defaultEfforts);
		const infoNotice = (model !== undefined || connectionId !== undefined) && reasoningEffort === undefined
			? formatEffortChangeNotice(beforeEffort, afterEffort, afterModel, afterOffered)
			: null;
		const shouldClose = model !== undefined || connectionId !== undefined;
		const samePopoverOpen = this.open && myPopoverSeq === this.showSeq;
		const accepted = this.opts.onApplied(reply.data, infoNotice ?? undefined, {
			scope: isDefaults ? "defaults" : "session",
			sessionId: targetSessionId,
			shouldFocus: samePopoverOpen || !shouldClose,
		}) !== false;
		if (!accepted) return;

		if (connectionId !== undefined) {
			if (connectionId !== this.currentConnectionId) this.resetConnectionCache();
			this.currentConnectionId = connectionId;
			this.currentConnectionScope = connectionId;
			if (isDefaults && reply.data.defaultConnection) {
				this.currentConnectionName = reply.data.defaultConnection.connectionName;
				this.currentProvider = reply.data.defaultConnection.provider;
				this.currentGateway = reply.data.defaultConnection.gateway === true;
			}
		} else if (isDefaults && reply.data.defaultConnection?.connectionId) {
			if (reply.data.defaultConnection.connectionId !== this.currentConnectionId) this.resetConnectionCache();
			this.currentConnectionId = reply.data.defaultConnection.connectionId;
			this.currentConnectionName = reply.data.defaultConnection.connectionName;
			this.currentProvider = reply.data.defaultConnection.provider;
			this.currentGateway = reply.data.defaultConnection.gateway === true;
			this.currentConnectionScope = reply.data.defaultConnection.connectionId;
		} else if (!isDefaults && reply.data.session) {
			if (reply.data.session.meter.connectionScope !== this.currentConnectionScope) this.resetConnectionCache();
			this.currentConnectionId = reply.data.session.meter.connectionId;
			this.currentConnectionName = reply.data.session.meter.connectionName ?? null;
			this.currentProvider = reply.data.session.meter.provider;
			this.currentGateway = reply.data.session.meter.gateway === true;
			this.currentConnectionScope = reply.data.session.meter.connectionScope;
		}
		this.currentModel = afterModel;
		this.currentEffort = afterEffort;
		this.currentEfforts = [...afterOffered];
		if (shouldClose) {
			if (this.open && myPopoverSeq === this.showSeq) this.close(true);
		} else if (this.open && myPopoverSeq === this.showSeq) {
			this.renderTrigger();
			this.renderEfforts();
		} else {
			this.renderTrigger();
		}
	}

	private onKeyDown(event: KeyboardEvent): void {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.close(true);
			return;
		}
		if (event.target !== this.searchInput && !this.listEl.contains(event.target as Node)) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			if (this.rows.length) {
				document.getElementById(`${this.listEl.id}-${this.activeIdx}`)?.classList.remove("active");
				const step = event.key === "ArrowDown" ? 1 : -1;
				this.activeIdx = (this.activeIdx + step + this.rows.length) % this.rows.length;
				this.highlighted = this.rows[this.activeIdx];
				this.searchInput.focus({ preventScroll: true });
				this.focusRow();
			}
			return;
		}
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d") {
			event.preventDefault();
			const active = this.rows[this.activeIdx];
			if (active?.model) {
				this.toggleFavorite(active.model, active.connectionId ?? this.activeScopeKey(), active.connectionId);
			}
			return;
		}
		if (event.key === "Enter" && document.activeElement === this.searchInput) {
			event.preventDefault();
			const active = this.rows[this.activeIdx];
			if (active) {
				void this.applyChange({
					model: active.model,
					...(active.connectionId !== undefined ? { connectionId: active.connectionId } : {}),
				});
			} else {
				this.listEl.querySelector<HTMLButtonElement>(".model-picker-custom")?.click();
			}
		}
	}
}
