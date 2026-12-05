import type { ReasoningEffort } from "@freehandts/core";
import type { DesktopBridge, Meter, Settings, Workspace } from "./protocol.js";

const FAVORITES_KEY = "freehand.modelPicker.favorites";
const RECENT_KEY = "freehand.modelPicker.recent";
const EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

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

function readStringList(key: string): string[] {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
	} catch {
		return [];
	}
}

function writeStringList(key: string, items: readonly string[]): void {
	try {
		localStorage.setItem(key, JSON.stringify(items));
	} catch {}
}

export interface ModelPickerOptions {
	readonly trigger: HTMLButtonElement;
	readonly popover: HTMLElement;
	readonly api: DesktopBridge;
	readonly onApplied: (workspace: Workspace) => void;
	readonly onError: (message: string) => void;
	readonly onCloseFocus: () => void;
	readonly isBusy: () => boolean;
}

interface PickerRow {
	readonly model: string;
	readonly group: "Favorites" | "Recent" | "All models";
}

export class ModelPicker {
	private currentModel = "";
	private currentEffort: ReasoningEffort = "high";
	private hasSession = false;
	private open = false;
	private knownModels: string[] = [];
	private favorites: string[] = readStringList(FAVORITES_KEY);
	private recent: string[] = readStringList(RECENT_KEY);
	private rows: PickerRow[] = [];
	private activeIdx = 0;

	private readonly searchInput: HTMLInputElement;
	private readonly effortRow: HTMLDivElement;
	private readonly listEl: HTMLDivElement;
	private readonly footHint: HTMLParagraphElement;

	public constructor(private readonly opts: ModelPickerOptions) {
		const header = document.createElement("div");
		header.className = "model-picker-head";
		this.searchInput = document.createElement("input");
		this.searchInput.type = "search";
		this.searchInput.className = "model-picker-search";
		this.searchInput.placeholder = "Search or type any model ID…";
		this.searchInput.setAttribute("aria-label", "Search or enter model ID");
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
		this.listEl.setAttribute("aria-label", "Models");

		this.footHint = document.createElement("p");
		this.footHint.className = "model-picker-foot";
		this.footHint.textContent = "↑↓ move · Enter switch · ⌘/Ctrl+D star · Esc close";

		opts.popover.replaceChildren(header, effortWrap, this.listEl, this.footHint);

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

	public isOpen(): boolean {
		return this.open;
	}

	public updateMeter(meter: Meter | null): void {
		this.hasSession = meter !== null;
		this.currentModel = meter?.model ?? "";
		this.currentEffort = meter?.reasoningEffort ?? "high";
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
		this.open = true;
		this.opts.popover.hidden = false;
		this.opts.trigger.setAttribute("aria-expanded", "true");
		this.searchInput.value = "";
		this.activeIdx = 0;
		this.renderEfforts();
		this.renderList();
		this.searchInput.focus({ preventScroll: true });

		const reply = await this.opts.api.settings();
		if (!this.open || !reply.ok) return;
		this.ingestSettings(reply.data);
		this.renderList();
	}

	public close(restoreFocus: boolean): void {
		if (!this.open) return;
		this.open = false;
		this.opts.popover.hidden = true;
		this.opts.trigger.setAttribute("aria-expanded", "false");
		if (restoreFocus) this.opts.onCloseFocus();
	}

	private ingestSettings(settings: Settings): void {
		const seen = new Set<string>();
		const list: string[] = [];
		const add = (m: string | undefined) => {
			const clean = m?.trim() ?? "";
			if (!clean || seen.has(clean)) return;
			seen.add(clean);
			list.push(clean);
		};
		add(this.currentModel);
		add(settings.session?.model);
		add(settings.defaults.model);
		for (const conn of settings.connections) add(conn.connection.model);
		for (const m of settings.knownModels ?? []) add(m);
		this.knownModels = list;
	}

	private renderTrigger(): void {
		const btn = this.opts.trigger;
		if (!this.currentModel) {
			btn.replaceChildren();
			btn.title = "Switch model and reasoning effort";
			return;
		}
		const icon = brandSvg(detectBrand(this.currentModel));
		const name = document.createElement("span");
		name.className = "compose-model-name";
		name.textContent = this.currentModel;
		const effort = document.createElement("span");
		effort.className = "compose-model-effort";
		effort.textContent = this.currentEffort;
		const caret = document.createElement("span");
		caret.className = "compose-model-caret";
		caret.setAttribute("aria-hidden", "true");
		caret.textContent = "▾";
		btn.replaceChildren(icon, name, effort, caret);
		btn.title = `${this.currentModel} · ${this.currentEffort} (Alt+P to switch)`;
	}

	private renderEfforts(): void {
		const buttons = EFFORTS.map((level) => {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "model-effort-pill";
			b.textContent = level;
			b.setAttribute("role", "radio");
			b.setAttribute("aria-checked", String(level === this.currentEffort));
			b.addEventListener("click", () => void this.applyChange(undefined, level));
			return b;
		});
		this.effortRow.replaceChildren(...buttons);
	}

	private renderList(): void {
		const query = this.searchInput.value.trim().toLowerCase();
		const all = [...new Set([this.currentModel, ...this.knownModels].filter(Boolean))];
		const matches = (m: string) => !query || m.toLowerCase().includes(query);

		const favList = this.favorites.filter((m) => matches(m));
		const favSet = new Set(favList);
		const recList = this.recent.filter((m) => !favSet.has(m) && matches(m));
		const shownSet = new Set([...favList, ...recList]);
		const restList = all.filter((m) => !shownSet.has(m) && matches(m));

		const nextRows: PickerRow[] = [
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
			if (typed) empty.addEventListener("click", () => void this.applyChange(typed, undefined));
			frag.append(empty);
		} else {
			let lastGroup: string | null = null;
			for (let i = 0; i < nextRows.length; i += 1) {
				const row = nextRows[i]!;
				if (row.group !== lastGroup) {
					lastGroup = row.group;
					const heading = document.createElement("div");
					heading.className = "model-picker-group";
					heading.textContent = row.group;
					frag.append(heading);
				}
				const isFav = this.favorites.includes(row.model);
				const item = document.createElement("div");
				item.className = `model-picker-row${i === this.activeIdx ? " active" : ""}${row.model === this.currentModel ? " current" : ""}`;
				item.setAttribute("role", "option");
				item.setAttribute("aria-selected", String(row.model === this.currentModel));

				const choose = document.createElement("button");
				choose.type = "button";
				choose.className = "model-picker-choose";
				choose.append(brandSvg(detectBrand(row.model)));
				const label = document.createElement("span");
				label.className = "model-picker-label";
				label.textContent = row.model;
				choose.append(label);
				if (row.model === this.currentModel) {
					const check = document.createElement("span");
					check.className = "model-picker-check";
					check.textContent = "✓";
					choose.append(check);
				}
				choose.addEventListener("click", () => void this.applyChange(row.model, undefined));

				const star = document.createElement("button");
				star.type = "button";
				star.className = `model-picker-star${isFav ? " starred" : ""}`;
				star.setAttribute("aria-label", isFav ? `Remove ${row.model} from favorites` : `Favorite ${row.model}`);
				star.title = isFav ? "Remove favorite (⌘/Ctrl+D)" : "Favorite (⌘/Ctrl+D)";
				star.textContent = isFav ? "★" : "☆";
				star.addEventListener("click", (ev) => {
					ev.stopPropagation();
					this.toggleFavorite(row.model);
				});

				item.append(choose, star);
				frag.append(item);
			}
		}
		this.listEl.replaceChildren(frag);
		this.listEl.querySelector<HTMLElement>(".model-picker-row.active")?.scrollIntoView({ block: "nearest" });
	}

	private toggleFavorite(model: string): void {
		if (this.favorites.includes(model)) {
			this.favorites = this.favorites.filter((m) => m !== model);
		} else {
			this.favorites = [model, ...this.favorites.filter((m) => m !== model)].slice(0, 20);
		}
		writeStringList(FAVORITES_KEY, this.favorites);
		this.renderList();
	}

	private recordRecent(model: string): void {
		this.recent = [model, ...this.recent.filter((m) => m !== model)].slice(0, 6);
		writeStringList(RECENT_KEY, this.recent);
	}

	private async applyChange(model: string | undefined, reasoningEffort: ReasoningEffort | undefined): Promise<void> {
		const scope = this.hasSession ? "session" : "defaults";
		const targetModel = model ?? (scope === "defaults" ? this.currentModel : "");
		const reply = await this.opts.api.saveSettings({
			scope,
			model: targetModel,
			syncDefaults: true,
			...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
		});
		if (!reply.ok) {
			this.opts.onError(reply.error);
			return;
		}
		if (model) this.recordRecent(model);
		this.opts.onApplied(reply.data);
		if (model) this.close(true);
		else this.renderEfforts();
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
			if (active) this.toggleFavorite(active.model);
			return;
		}
		if (event.key === "Enter" && document.activeElement === this.searchInput) {
			event.preventDefault();
			const active = this.rows[this.activeIdx];
			const typed = this.searchInput.value.trim();
			if (active) void this.applyChange(active.model, undefined);
			else if (typed) void this.applyChange(typed, undefined);
		}
	}
}
