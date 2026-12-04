type Panel = { readonly body: HTMLElement; readonly toggle: HTMLButtonElement };

export class WorkbenchPanels {
	private readonly compact = matchMedia("(max-width: 760px)");
	private readonly overlay = matchMedia("(max-width: 1030px)");
	private sidebarOpen: boolean | undefined;
	private detailsOpen: boolean | undefined;
	private drawerOpen = false;
	private onCloseDrawer: (() => void) | null = null;
	private onBeforeEscape: (() => boolean) | null = null;

	public constructor(
		private readonly sidebar: Panel,
		private readonly details: Panel,
		private readonly workbench: HTMLElement,
		private readonly scrim: HTMLElement,
	) {
		sidebar.toggle.addEventListener("click", () => {
			this.sidebarOpen = sidebar.body.hidden;
			if (this.compact.matches && this.sidebarOpen) {
				this.detailsOpen = false;
				if (this.drawerOpen) this.onCloseDrawer?.();
			}
			this.render();
			if (this.compact.matches && this.sidebarOpen) this.focus(sidebar);
		});
		details.toggle.addEventListener("click", () => {
			if (this.drawerOpen) {
				this.onCloseDrawer?.();
				this.detailsOpen = true;
			} else {
				this.detailsOpen = details.body.hidden;
			}
			if (this.compact.matches && this.detailsOpen) this.sidebarOpen = false;
			this.render();
			if (this.overlay.matches && this.detailsOpen) this.focus(details);
		});
		this.compact.addEventListener("change", () => {
			this.sidebarOpen = undefined;
			this.render();
		});
		this.overlay.addEventListener("change", () => {
			this.detailsOpen = undefined;
			this.render();
		});
		scrim.addEventListener("click", () => this.closeOverlay());
		window.addEventListener("keydown", (event) => {
			if (event.key === "Escape" && !document.querySelector("dialog[open]") && (this.onBeforeEscape?.() || this.closeOverlay())) {
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		}, { capture: true });
		this.render();
	}

	public showSession(hasSession: boolean): void {
		if (!hasSession) this.closeDetails();
	}

	public setDrawerHandler(handler: () => void, beforeEscape?: () => boolean): void {
		this.onCloseDrawer = handler;
		this.onBeforeEscape = beforeEscape ?? null;
	}

	public setDrawerOpen(open: boolean): void {
		if (this.drawerOpen === open) return;
		this.drawerOpen = open;
		if (open && this.compact.matches && !this.sidebar.body.hidden) {
			this.sidebarOpen = false;
		}
		this.render();
	}

	public closeDetails(): void {
		if (this.details.body.hidden) return;
		this.detailsOpen = false;
		this.render();
	}

	public leaveSidebar(): void {
		if (!this.compact.matches || this.sidebar.body.hidden) return;
		this.sidebarOpen = false;
		this.render();
	}

	private closeOverlay(): boolean {
		if (this.drawerOpen) {
			this.onCloseDrawer?.();
			return true;
		}
		if (this.compact.matches && !this.sidebar.body.hidden) {
			this.leaveSidebar();
			return true;
		}
		if (this.overlay.matches && !this.details.body.hidden) {
			this.detailsOpen = false;
			this.render();
			return true;
		}
		return false;
	}

	private render(): void {
		this.setOpen(this.sidebar, this.sidebarOpen ?? !this.compact.matches);
		const wantDetails = !this.drawerOpen && this.detailsOpen === true;
		this.setOpen(this.details, wantDetails);
		const covered = (this.compact.matches && !this.sidebar.body.hidden) ||
			(this.overlay.matches && (!this.details.body.hidden || this.drawerOpen));
		this.scrim.hidden = !covered;
		this.workbench.inert = covered;
	}

	private setOpen(panel: Panel, open: boolean): void {
		if (!open && panel.body.contains(document.activeElement)) panel.toggle.focus();
		panel.body.hidden = !open;
		panel.toggle.setAttribute("aria-expanded", String(open));
	}

	private focus(panel: Panel): void {
		const button = panel.body.querySelector<HTMLButtonElement>("button:not([disabled]):not([hidden])");
		(button ?? panel.body).focus();
	}
}

export function bindAppearance(
	mode: HTMLSelectElement,
	onSave?: (theme: "dark" | "light" | "system") => void,
): (theme: "dark" | "light" | "system") => void {
	const key = "freehand.appearance";
	const apply = (value: "dark" | "light" | "system") => {
		mode.value = value;
		document.documentElement.dataset.theme = value;
		localStorage.setItem(key, value);
	};
	const saved = localStorage.getItem(key);
	const initial = saved === "light" || saved === "system" ? saved : "dark";
	mode.value = initial;
	document.documentElement.dataset.theme = initial;
	mode.addEventListener("change", () => {
		const next = mode.value === "light" || mode.value === "system" ? mode.value : "dark";
		apply(next);
		onSave?.(next);
	});
	return apply;
}
