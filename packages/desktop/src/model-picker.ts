import type { ProviderName, ReasoningEffort } from "@freehandts/core";
import {
	canonicalizeEffort,
	DEFAULT_EFFORTS,
	effortUiLabel,
	formatEffortChangeNotice,
	type CanonicalEffort,
} from "./effort-ui.js";
import type { DefaultConnectionSummary, DesktopBridge, Meter, Settings, Workspace } from "./protocol.js";

const LEGACY_FAVORITES_KEY = "freehand.modelPicker.favorites";
const LEGACY_RECENT_KEY = "freehand.modelPicker.recent";
const FAVORITES_BY_CONNECTION_KEY = "freehand.modelPicker.favoritesByConnection";
const RECENT_BY_CONNECTION_KEY = "freehand.modelPicker.recentByConnection";
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type ModelListKind = "favorites" | "recent";

type BrandKind = "openai" | "anthropic" | "gemini" | "deepseek" | "generic";

function detectBrand(model: string): BrandKind {
	const low = model.toLowerCase();
	if (low.includes("claude") || low.includes("anthropic")) return "anthropic";
	if (low.includes("gemini") || low.includes("google/")) return "gemini";
	if (low.includes("deepseek")) return "deepseek";
	if (/^(?:openai\/)?(?:gpt-|o1|o3|o4|codex)/.test(low)) return "openai";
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

export interface ModelPickerOptions {
	readonly trigger: HTMLButtonElement;
	readonly popover: HTMLElement;
	readonly api: DesktopBridge;
	readonly scope?: "session" | "defaults";
	readonly onApplied: (workspace: Workspace, infoNotice?: string) => void;
	readonly onError: (message: string) => void;
	readonly onCloseFocus: () => void;
	readonly onOpenSettings?: () => void;
	readonly isBusy: () => boolean;
}

interface ProfileTarget {
	readonly connectionId: string;
	readonly connectionName: string;
	readonly model: string;
	readonly provider: ProviderName;
	readonly active: boolean;
}

interface PickerRow {
	readonly model: string;
	readonly group: "Connections" | "Favorites" | "Recent" | "All models";
	readonly connectionId?: string;
	readonly connectionName?: string;
}

export class ModelPicker {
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
	private currentConnectionScope: string | null = null;
	private defaultReady = true;
	private profileCount = 0;
	private hasSession = false;
	private open = false;
	private showSeq = 0;
	private profileTargets: ProfileTarget[] = [];
	private knownModels: string[] = [];
	private rows: PickerRow[] = [];
	private activeIdx = 0;

	private readonly searchInput: HTMLInputElement;
	private readonly effortRow: HTMLDivElement;
	private readonly listEl: HTMLDivElement;
	private readonly footWrap: HTMLDivElement;
	private readonly footHint: HTMLParagraphElement;

	public constructor(private readonly opts: ModelPickerOptions) {
		this.hasSession = opts.scope !== "defaults";
		const header = document.createElement("div");
		header.className = "model-picker-head";
		this.searchInput = document.createElement("input");
		this.searchInput.type = "search";
		this.searchInput.className = "model-picker-search";
		this.searchInput.placeholder = opts.scope === "defaults"
			? "Search connection or model ID…"
			: "Search or type any model ID…";
		this.searchInput.setAttribute(
			"aria-label",
			opts.scope === "defaults" ? "Search connection or enter model ID" : "Search or enter model ID",
		);
		this.searchInput.autocomplete = "off";
		header.append(this.searchInput);

		const effortWrap = document.createElement("div");
		effortWrap.className = "model-picker-effort-wrap";
		const effortLabel = document.createElement("span");
		effortLabel.className = "model-picker-section-label";
		effortLabel.textContent = "Reasoning effort";
		this.effortRow = document.createElement("div");
		this.effortRow.className = "model-picker-efforts";
		this.effortRow.setAttribute("role", "radiogroup");
		this.effortRow.setAttribute("aria-label", "Reasoning effort");
		effortWrap.append(effortLabel, this.effortRow);

		this.listEl = document.createElement("div");
		this.listEl.className = "model-picker-list";
		this.listEl.setAttribute("role", "listbox");
		this.listEl.setAttribute("aria-label", opts.scope === "defaults" ? "Connections and models" : "Models");

		this.footWrap = document.createElement("div");
		this.footWrap.className = "model-picker-foot-wrap";
		this.footHint = document.createElement("p");
		this.footHint.className = "model-picker-foot";
		this.footHint.textContent = "↑↓ move · Enter switch · ⌘/Ctrl+D star · Esc close";
		this.footWrap.append(this.footHint);
		if (opts.onOpenSettings) {
			const openSettings = opts.onOpenSettings;
			const configureBtn = document.createElement("button");
			configureBtn.type = "button";
			configureBtn.className = "model-picker-settings-btn";
			configureBtn.textContent = "Configure connections…";
			configureBtn.addEventListener("click", () => {
				this.close(false);
				openSettings();
			});
			this.footWrap.append(configureBtn);
		}

		opts.popover.replaceChildren(header, effortWrap, this.listEl, this.footWrap);

		opts.trigger.addEventListener("click", () => {
			if (this.open) this.close(true);
			else void this.show();
		});
		this.searchInput.addEventListener("input", () => {
			this.activeIdx = 0;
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

	private isDefaultsScope(): boolean {
		return this.opts.scope === "defaults" || !this.hasSession;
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
		const prevScope = this.currentConnectionScope;
		this.hasSession = meter !== null;
		this.currentModel = meter?.model ?? "";
		this.currentEffort = meter?.reasoningEffort ?? "high";
		this.currentEfforts = meter?.efforts ? [...meter.efforts] : [...this.defaultEfforts];
		if (meter) {
			this.currentConnectionId = meter.connectionId;
			this.currentConnectionScope = meter.connectionScope;
		} else {
			this.currentConnectionId = null;
			this.currentConnectionName = null;
			this.currentConnectionScope = null;
		}
		if (prevScope !== this.currentConnectionScope) {
			this.savedModels = null;
			this.discoveredModels = null;
			this.loadedScopeKey = null;
			this.modelEffortsMap = {};
		}
		this.renderTrigger();
		if (this.open) {
			this.renderEfforts();
			this.renderList();
		}
	}

	public updateDefaultConnection(summary: DefaultConnectionSummary | null): void {
		const prevCid = this.currentConnectionId;
		this.hasSession = false;
		this.currentConnectionId = summary?.connectionId ?? null;
		this.currentConnectionName = summary?.connectionName ?? null;
		this.currentConnectionScope = summary?.connectionId ?? null;
		this.currentModel = summary?.model ?? "";
		this.currentEffort = summary?.reasoningEffort ?? "high";
		this.currentEfforts = summary?.efforts ? [...summary.efforts] : [...this.defaultEfforts];
		this.defaultReady = summary?.ready ?? false;
		this.profileCount = summary?.profileCount ?? 0;
		if (prevCid !== this.currentConnectionId) {
			this.savedModels = null;
			this.discoveredModels = null;
			this.loadedScopeKey = null;
			this.modelEffortsMap = {};
		}
		this.renderTrigger();
		if (this.open) {
			this.renderEfforts();
			this.renderList();
		}
	}

	public async show(): Promise<void> {
		if (this.opts.isBusy()) {
			this.opts.onError("Stop the current turn before switching model or effort.");
			return;
		}
		if (this.opts.scope === "defaults" && !this.defaultReady && this.profileCount <= 1 && this.opts.onOpenSettings) {
			this.opts.onOpenSettings();
			return;
		}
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
		this.activeIdx = 0;
		this.renderEfforts();
		this.renderList();
		this.searchInput.focus({ preventScroll: true });

		const reply = await this.opts.api.settings();
		if (!this.open || seq !== this.showSeq || !reply.ok) return;
		this.ingestSettings(reply.data);
		this.loadedScopeKey = this.activeScopeKey();
		this.renderTrigger();
		this.renderEfforts();
		this.renderList();

		// When a connection has a saved model list, offer that exact list with zero network discovery requests.
		if (this.savedModels !== null) return;
		if (this.isDefaultsScope() && !this.defaultReady) return;
		const probeRequest = this.isDefaultsScope()
			? { scope: "defaults" as const, connectionId: reply.data.activeConnection }
			: { scope: "session" as const };
		try {
			const probe = await this.opts.api.probeConnection(probeRequest);
			if (!this.open || seq !== this.showSeq) return;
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
			this.profileCount = settings.connections.length;
			this.profileTargets = settings.connections.map((conn) => ({
				connectionId: conn.id,
				connectionName: conn.name,
				model: conn.connection.model.trim(),
				provider: conn.connection.provider,
				active: conn.active,
			}));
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
		const offered = this.effortsFor(this.currentModel);
		const effortText = offered.length > 0 ? effortUiLabel(this.currentEffort, offered) : "";
		if (this.opts.scope === "defaults") {
			btn.dataset.ready = String(this.defaultReady);
			btn.classList.toggle("needs-setup", !this.defaultReady);
			const icon = brandSvg(detectBrand(this.currentModel));
			const labelText = this.currentConnectionName && this.currentModel
				? `${this.currentConnectionName} · ${this.currentModel}`
				: this.currentModel || "Set up model";
			const name = document.createElement("span");
			name.className = "compose-model-name";
			name.textContent = labelText;
			if (!this.defaultReady) {
				const setup = document.createElement("span");
				setup.className = "compose-model-setup";
				setup.textContent = "Set up model";
				if (labelText === "Set up model") {
					btn.replaceChildren(icon, setup);
				} else {
					btn.replaceChildren(icon, name, setup);
				}
				btn.title = this.profileCount > 1
					? `${labelText} · setup needed (click or Alt+P to switch or configure)`
					: `${labelText} · configure a model connection (Alt+P)`;
				return;
			}
			const caret = document.createElement("span");
			caret.className = "compose-model-caret";
			caret.setAttribute("aria-hidden", "true");
			caret.textContent = "▾";
			if (effortText) {
				const effort = document.createElement("span");
				effort.className = "compose-model-effort";
				effort.textContent = effortText;
				btn.replaceChildren(icon, name, effort, caret);
				btn.title = `${labelText} · ${effortText} (Alt+P to switch)`;
			} else {
				btn.replaceChildren(icon, name, caret);
				btn.title = `${labelText} (Alt+P to switch)`;
			}
			return;
		}
		if (!this.currentModel) {
			btn.replaceChildren();
			btn.title = "Switch model and reasoning effort";
			return;
		}
		const icon = brandSvg(detectBrand(this.currentModel));
		const name = document.createElement("span");
		name.className = "compose-model-name";
		name.textContent = this.currentModel;
		const caret = document.createElement("span");
		caret.className = "compose-model-caret";
		caret.setAttribute("aria-hidden", "true");
		caret.textContent = "▾";
		if (effortText) {
			const effort = document.createElement("span");
			effort.className = "compose-model-effort";
			effort.textContent = effortText;
			btn.replaceChildren(icon, name, effort, caret);
			btn.title = `${this.currentModel} · ${effortText} (Alt+P to switch)`;
		} else {
			btn.replaceChildren(icon, name, caret);
			btn.title = `${this.currentModel} (Alt+P to switch)`;
		}
	}

	private renderEfforts(): void {
		const offered = this.effortsFor(this.currentModel);
		if (offered.length === 0) {
			const fixed = document.createElement("span");
			fixed.className = "model-effort-fixed";
			fixed.textContent = "Set by the model";
			this.effortRow.replaceChildren(fixed);
			return;
		}
		const currentCanonical = canonicalizeEffort(this.currentEffort);
		const buttons = offered.map((level) => {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "model-effort-pill";
			b.dataset.effort = level;
			b.textContent = effortUiLabel(level, offered);
			b.setAttribute("role", "radio");
			b.setAttribute("aria-checked", String(level === currentCanonical));
			b.addEventListener("click", () => void this.applyChange({ reasoningEffort: level }));
			return b;
		});
		this.effortRow.replaceChildren(...buttons);
	}

	private isCurrentRow(row: PickerRow): boolean {
		if (row.connectionId !== undefined) {
			return row.connectionId === this.currentConnectionId && row.model === this.currentModel;
		}
		if (this.isDefaultsScope() && this.profileTargets.length > 0) {
			return false;
		}
		return row.model === this.currentModel;
	}

	private renderList(): void {
		const query = this.searchInput.value.trim().toLowerCase();
		const exactList = this.savedModels !== null
			? [...this.savedModels]
			: this.discoveredModels !== null && this.discoveredModels.length > 0
				? [...this.discoveredModels]
				: null;
		const exactSet = exactList ? new Set(exactList) : null;
		const all = exactList ?? [...new Set([this.currentModel, ...this.knownModels].filter(Boolean))];
		const matches = (m: string) => !query || m.toLowerCase().includes(query);

		const connectionRows: PickerRow[] = this.isDefaultsScope()
			? this.profileTargets
				.filter((target) =>
					!query
					|| target.model.toLowerCase().includes(query)
					|| target.connectionName.toLowerCase().includes(query)
					|| target.connectionId.toLowerCase().includes(query))
				.map((target): PickerRow => ({
					model: target.model,
					group: "Connections",
					connectionId: target.connectionId,
					connectionName: target.connectionName,
				}))
			: [];

		const currentScope = this.activeScopeKey();
		const favorites = readScopedModelList("favorites", currentScope);
		const recent = readScopedModelList("recent", currentScope);
		const allowed = (m: string) => (exactSet ? exactSet.has(m) : true) && matches(m);
		const favList = favorites.filter((m) => allowed(m));
		const favSet = new Set(favList);
		const recList = recent.filter((m) => !favSet.has(m) && allowed(m));
		const shownSet = new Set([...favList, ...recList]);
		const restList = all.filter((m) => !shownSet.has(m) && matches(m));

		const nextRows: PickerRow[] = [
			...connectionRows,
			...favList.map((model): PickerRow => ({ model, group: "Favorites" })),
			...recList.map((model): PickerRow => ({ model, group: "Recent" })),
			...restList.map((model): PickerRow => ({ model, group: "All models" })),
		];
		this.rows = nextRows;
		if (this.activeIdx >= nextRows.length) this.activeIdx = Math.max(0, nextRows.length - 1);

		const frag = document.createDocumentFragment();
		if (nextRows.length === 0) {
			const empty = document.createElement("button");
			empty.type = "button";
			empty.className = "model-picker-custom";
			const typed = this.searchInput.value.trim();
			empty.textContent = typed ? `Use custom model "${typed}"` : "No models found";
			empty.disabled = !typed;
			if (typed) empty.addEventListener("click", () => void this.applyChange({ model: typed }));
			frag.append(empty);
		} else {
			let lastGroup: string | null = null;
			const favCache = new Map<string, Set<string>>([[currentScope, new Set(favorites)]]);
			const isStarredInScope = (scopeKey: string, model: string): boolean => {
				let set = favCache.get(scopeKey);
				if (!set) {
					set = new Set(readScopedModelList("favorites", scopeKey));
					favCache.set(scopeKey, set);
				}
				return set.has(model);
			};
			for (let i = 0; i < nextRows.length; i += 1) {
				const row = nextRows[i]!;
				if (row.group !== lastGroup) {
					lastGroup = row.group;
					const heading = document.createElement("div");
					heading.className = "model-picker-group";
					heading.textContent = row.group;
					frag.append(heading);
				}
				const rowScope = row.connectionId ?? currentScope;
				const isCurrent = this.isCurrentRow(row);
				const isFav = Boolean(row.model) && isStarredInScope(rowScope, row.model);
				const item = document.createElement("div");
				item.className = `model-picker-row${i === this.activeIdx ? " active" : ""}${isCurrent ? " current" : ""}`;
				item.setAttribute("role", "option");
				item.setAttribute("aria-selected", String(isCurrent));
				if (row.connectionId !== undefined) item.dataset.connectionId = row.connectionId;
				if (row.model) item.dataset.model = row.model;

				const choose = document.createElement("button");
				choose.type = "button";
				choose.className = "model-picker-choose";
				choose.append(brandSvg(detectBrand(row.model)));
				const label = document.createElement("span");
				label.className = "model-picker-label";
				label.textContent = row.model || "(default model)";
				choose.append(label);
				if (row.connectionName) {
					const badge = document.createElement("span");
					badge.className = "model-picker-badge";
					badge.textContent = row.connectionName;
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
					star.setAttribute("aria-label", isFav ? `Remove ${row.model} from favorites` : `Favorite ${row.model}`);
					star.title = isFav ? "Remove favorite (⌘/Ctrl+D)" : "Favorite (⌘/Ctrl+D)";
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
		this.listEl.querySelector<HTMLElement>(".model-picker-row.active")?.scrollIntoView({ block: "nearest" });
	}

	private toggleFavorite(model: string, scopeKey: string = this.activeScopeKey(), rowConnectionId?: string): void {
		if (!model) return;
		const existing = readScopedModelList("favorites", scopeKey);
		const next = existing.includes(model)
			? existing.filter((m) => m !== model)
			: [model, ...existing.filter((m) => m !== model)].slice(0, 20);
		writeScopedModelList("favorites", scopeKey, next);
		this.renderList();
		const nextIdx = this.rows.findIndex((r) => r.model === model && r.connectionId === rowConnectionId);
		if (nextIdx >= 0 && nextIdx !== this.activeIdx) {
			this.activeIdx = nextIdx;
			this.renderList();
		}
	}

	private recordRecent(model: string, scopeKey: string = this.activeScopeKey()): void {
		if (!model) return;
		const existing = readScopedModelList("recent", scopeKey);
		const next = [model, ...existing.filter((m) => m !== model)].slice(0, 6);
		writeScopedModelList("recent", scopeKey, next);
	}

	private async applyChange(change: {
		readonly model?: string;
		readonly connectionId?: string;
		readonly reasoningEffort?: ReasoningEffort;
	}): Promise<void> {
		const isDefaults = this.isDefaultsScope();
		const { model, connectionId, reasoningEffort } = change;
		const beforeEffort = this.currentEffort;
		const reply = isDefaults
			? connectionId !== undefined
				? await this.opts.api.saveSettings({
					scope: "defaults",
					operation: "activate",
					connectionId,
					model: model ?? "",
					...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
				})
				: await this.opts.api.saveSettings({
					scope: "defaults",
					model: model ?? "",
					...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
				})
			: await this.opts.api.saveSettings({
				scope: "session",
				model: model ?? "",
				syncDefaults: true,
				...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
			});
		if (!reply.ok) {
			this.opts.onError(reply.error);
			return;
		}
		if (connectionId !== undefined) {
			if (connectionId !== this.currentConnectionId) {
				this.savedModels = null;
				this.discoveredModels = null;
				this.loadedScopeKey = null;
				this.modelEffortsMap = {};
			}
			this.currentConnectionId = connectionId;
			this.currentConnectionScope = connectionId;
		} else if (isDefaults && reply.data.defaultConnection?.connectionId) {
			if (reply.data.defaultConnection.connectionId !== this.currentConnectionId) {
				this.savedModels = null;
				this.discoveredModels = null;
				this.loadedScopeKey = null;
				this.modelEffortsMap = {};
			}
			this.currentConnectionId = reply.data.defaultConnection.connectionId;
			this.currentConnectionScope = reply.data.defaultConnection.connectionId;
		} else if (!isDefaults && reply.data.session) {
			if (reply.data.session.meter.connectionScope !== this.currentConnectionScope) {
				this.savedModels = null;
				this.discoveredModels = null;
				this.loadedScopeKey = null;
				this.modelEffortsMap = {};
			}
			this.currentConnectionId = reply.data.session.meter.connectionId;
			this.currentConnectionScope = reply.data.session.meter.connectionScope;
		}
		const targetScope = isDefaults
			? (connectionId ?? reply.data.defaultConnection?.connectionId ?? this.activeScopeKey())
			: (reply.data.session?.meter.connectionScope ?? reply.data.session?.meter.connectionId ?? this.activeScopeKey());
		const appliedModel = model || (connectionId !== undefined ? reply.data.defaultConnection?.model ?? "" : "");
		if (appliedModel) this.recordRecent(appliedModel, targetScope);
		const afterModel = isDefaults
			? (reply.data.defaultConnection?.model ?? appliedModel ?? this.currentModel)
			: (reply.data.session?.meter.model ?? appliedModel ?? this.currentModel);
		const afterEffort = isDefaults
			? (reply.data.defaultConnection?.reasoningEffort ?? reasoningEffort ?? this.currentEffort)
			: (reply.data.session?.meter.reasoningEffort ?? reasoningEffort ?? this.currentEffort);
		const afterOffered = isDefaults
			? (reply.data.defaultConnection?.efforts ?? this.defaultEfforts)
			: (reply.data.session?.meter.efforts ?? this.defaultEfforts);
		this.currentModel = afterModel;
		this.currentEffort = afterEffort;
		this.currentEfforts = [...afterOffered];
		const infoNotice = (model !== undefined || connectionId !== undefined) && reasoningEffort === undefined
			? formatEffortChangeNotice(beforeEffort, afterEffort, afterModel, afterOffered)
			: null;
		this.opts.onApplied(reply.data, infoNotice ?? undefined);
		if (model !== undefined || connectionId !== undefined) this.close(true);
		else {
			this.renderTrigger();
			this.renderEfforts();
		}
	}

	private onKeyDown(event: KeyboardEvent): void {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.close(true);
			return;
		}
		if (event.key === "ArrowDown") {
			event.preventDefault();
			if (this.rows.length > 0) {
				this.activeIdx = (this.activeIdx + 1) % this.rows.length;
				this.renderList();
			}
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			if (this.rows.length > 0) {
				this.activeIdx = (this.activeIdx - 1 + this.rows.length) % this.rows.length;
				this.renderList();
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
			const typed = this.searchInput.value.trim();
			if (active) {
				void this.applyChange({
					model: active.model,
					...(active.connectionId !== undefined ? { connectionId: active.connectionId } : {}),
				});
			} else if (typed) {
				void this.applyChange({ model: typed });
			}
		}
	}
}
