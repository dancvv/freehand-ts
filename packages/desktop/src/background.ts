import { app, Menu, nativeImage, Notification, Tray } from "electron";

export class BackgroundTurn {
	private tray: Tray | null = null;
	private finishTimer: ReturnType<typeof setTimeout> | null = null;

	public constructor(
		private readonly open: () => void,
		private readonly stop: () => void,
		private readonly icon: string,
		private readonly openNewWindow?: () => void,
	) {}

	public show(runningCount = 1): void {
		if (this.finishTimer) return;
		const count = Math.max(1, runningCount);
		const menu = Menu.buildFromTemplate([
			{ label: "Open FreeHandTS", click: this.open },
			...(this.openNewWindow ? [{ label: "New Window", click: this.openNewWindow }] : []),
			{ label: count > 1 ? "Stop all running turns" : "Stop current turn", click: this.stop },
		]);
		if (app.dock) {
			void app.dock.show();
			app.dock.setBadge(count > 1 ? String(count) : "•");
			app.dock.setMenu(menu);
		} else {
			const tooltip = count > 1 ? `FreeHandTS is running ${count} turns` : "FreeHandTS is running a turn";
			if (!this.tray) {
				try {
					this.tray = new Tray(nativeImage.createFromPath(this.icon).resize({ width: 16, height: 16 }));
					this.tray.on("click", this.open);
				} catch {
					app.setBadgeCount(count);
					return;
				}
			}
			this.tray.setToolTip(tooltip);
			this.tray.setContextMenu(menu);
		}
	}

	public opened(): void {
		if (this.finishTimer) clearTimeout(this.finishTimer);
		this.finishTimer = null;
		this.clearIndicator();
	}

	public complete(error: string | null, stopped: boolean, remainingCount = 0): void {
		if (remainingCount > 0) {
			this.show(remainingCount);
			if (!stopped && Notification.isSupported()) {
				const notice = new Notification({
					title: error ? "FreeHandTS turn needs attention" : "FreeHandTS turn completed",
					body: `${remainingCount} ${remainingCount === 1 ? "turn is" : "turns are"} still running in the background.`,
					icon: this.icon,
					silent: true,
				});
				notice.on("click", this.open);
				notice.show();
			}
			return;
		}
		this.clearIndicator();
		if (stopped || !Notification.isSupported()) {
			app.quit();
			return;
		}
		const notice = new Notification({
			title: error ? "FreeHandTS turn needs attention" : "FreeHandTS turn completed",
			body: "Open FreeHandTS to view the conversation.",
			icon: this.icon,
			silent: true,
		});
		notice.on("click", this.open);
		notice.show();
		this.finishTimer = setTimeout(() => {
			this.finishTimer = null;
			app.quit();
		}, 1200);
	}

	private clearIndicator(): void {
		if (app.dock) {
			app.dock.setBadge("");
			app.dock.setMenu(Menu.buildFromTemplate([]));
		}
		this.tray?.destroy();
		this.tray = null;
		if (!app.dock) app.setBadgeCount(0);
	}
}
