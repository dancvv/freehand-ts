import { app, Menu, nativeImage, Notification, Tray } from "electron";

export class BackgroundTurn {
	private tray: Tray | null = null;
	private finishTimer: ReturnType<typeof setTimeout> | null = null;

	public constructor(private readonly open: () => void, private readonly stop: () => void) {}

	public show(): void {
		if (this.finishTimer) return;
		const menu = Menu.buildFromTemplate([
			{ label: "Open Freehand TS", click: this.open },
			{ label: "Stop current turn", click: this.stop },
		]);
		if (app.dock) {
			void app.dock.show();
			app.dock.setBadge("•");
			app.dock.setMenu(menu);
		} else if (!this.tray) {
			try {
				this.tray = new Tray(trayIcon());
				this.tray.setToolTip("Freehand TS is running a turn");
				this.tray.setContextMenu(menu);
				this.tray.on("click", this.open);
			} catch {
				app.setBadgeCount(1);
			}
		}
	}

	public opened(): void {
		if (this.finishTimer) clearTimeout(this.finishTimer);
		this.finishTimer = null;
		this.clearIndicator();
	}

	public complete(error: string | null, stopped: boolean): void {
		this.clearIndicator();
		if (stopped || !Notification.isSupported()) {
			app.quit();
			return;
		}
		const notice = new Notification({
			title: error ? "Freehand turn needs attention" : "Freehand turn completed",
			body: "Open Freehand TS to view the conversation.",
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

function trayIcon() {
	const size = 16;
	const pixels = Buffer.alloc(size * size * 4);
	for (let y = 1; y < size - 1; y++) {
		for (let x = 1; x < size - 1; x++) {
			const offset = (y * size + x) * 4;
			const mark = (x < 8 && x === 7 - Math.abs(y - 7) && y > 3 && y < 11) ||
				(y === 10 && x >= 9 && x <= 12);
			pixels.set(mark ? [255, 255, 255, 255] : [153, 82, 36, 255], offset);
		}
	}
	return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}
