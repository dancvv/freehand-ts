type Panel = { readonly body: HTMLElement; readonly toggle: HTMLButtonElement };

export class WorkbenchPanels {
	private readonly compact = matchMedia("(max-width: 760px)");
	private readonly overlay = matchMedia("(max-width: 1030px)");
	private sidebarOpen: boolean | undefined;
	private detailsOpen: boolean | undefined;
	private hasSession = false;

	public constructor(
		private readonly sidebar: Panel,
		private readonly details: Panel,
		private readonly workbench: HTMLElement,
		private readonly scrim: HTMLElement,
	) {
		sidebar.toggle.addEventListener("click", () => {
			this.sidebarOpen = sidebar.body.hidden;
			if (this.compact.matches && this.sidebarOpen) this.detailsOpen = false;
			this.render();
			if (this.compact.matches && this.sidebarOpen) this.focus(sidebar);
		});
		details.toggle.addEventListener("click", () => {
			this.detailsOpen = details.body.hidden;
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
			if (event.key === "Escape" && !document.querySelector("dialog[open]") && this.closeOverlay()) {
				event.preventDefault();
				event.stopImmediatePropagation();
			}
		}, { capture: true });
		this.render();
	}

	public showSession(hasSession: boolean): void {
		this.hasSession = hasSession;
		this.render();
	}

	public leaveSidebar(): void {
		if (!this.compact.matches || this.sidebar.body.hidden) return;
		this.sidebarOpen = false;
		this.render();
	}

	private closeOverlay(): boolean {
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
		this.setOpen(this.details, this.detailsOpen ?? (this.hasSession && !this.overlay.matches));
		const covered = (this.compact.matches && !this.sidebar.body.hidden) ||
			(this.overlay.matches && !this.details.body.hidden);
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

export function bindAppearance(mode: HTMLSelectElement): void {
	const key = "freehand.appearance";
	const saved = localStorage.getItem(key);
	mode.value = saved === "light" || saved === "dark" ? saved : "system";
	document.documentElement.dataset.theme = mode.value;
	mode.addEventListener("change", () => {
		document.documentElement.dataset.theme = mode.value;
		localStorage.setItem(key, mode.value);
	});
}
