import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	nativeTheme,
	type IpcMainInvokeEvent,
	type MenuItemConstructorOptions,
	type WebContents,
} from "electron";
import { isJsonObject } from "@freehandts/core";
import { BackgroundTurn } from "./background.js";
import { ExternalTurn } from "./external-turn.js";
import { channels, type DesktopUpdate, type Reply } from "./protocol.js";
import { SettingsRequiredError } from "./settings.js";
import { windowChannels } from "./window-protocol.js";
import {
	assertSessionTargetField,
	assertWindowSelectedSession,
	authorizeIpcFrame,
	WindowLifecycleCoordinator,
	type IpcFrameAuthCheck,
	type LifecycleWindowHandle,
} from "./window-state.js";
import { allowPreviewSubframeNavigation, parseBlockedPortsEnv } from "./web-preview-url.js";
import { errorMessage, type DesktopWorkspace } from "./workspace.js";

export { assertSessionTargetField, assertWindowSelectedSession, authorizeIpcFrame, type IpcFrameAuthCheck };

export interface ManagedWindow extends LifecycleWindowHandle {
	readonly id: string;
	readonly key: number;
	readonly browser: BrowserWindow;
	readonly external: ExternalTurn;
}

export type WindowIpcAction<T> = (value: unknown, win: ManagedWindow) => T | Promise<T>;

export interface WindowManagerOptions {
	readonly workspace: DesktopWorkspace;
	readonly pageUrl: string;
	readonly preloadPath: string;
	readonly iconPath: string;
	readonly onDispose?: () => void;
	readonly onWebContentsCreated?: (webContents: WebContents) => void;
	readonly onCheckUpdates?: (win: BrowserWindow | null) => Promise<void>;
}

export class DesktopWindowManager {
	private readonly lifecycle: WindowLifecycleCoordinator<ManagedWindow>;
	private readonly background: BackgroundTurn;
	private quitPromptOpen = false;
	private stoppingForQuit = false;
	private allowQuit = false;

	public constructor(private readonly options: WindowManagerOptions) {
		this.background = new BackgroundTurn(
			() => this.openOrFocusWindow(),
			() => this.stopAllAndQuit(),
			options.iconPath,
			() => { this.createWindow(); },
		);
		this.lifecycle = new WindowLifecycleCoordinator<ManagedWindow>({
			createWindow: (seedFromWindowId) => this.spawnWindow(seedFromWindowId),
			focusWindow: (target) => {
				if (target.browser.isMinimized()) target.browser.restore();
				if (process.env["FREEHANDTS_DESKTOP_NO_FOCUS"] !== "1") target.browser.focus();
			},
			focusedKey: () => {
				const focused = BrowserWindow.getFocusedWindow();
				if (!focused || focused.isDestroyed() || focused.webContents.isDestroyed()) return null;
				return focused.webContents.id;
			},
			unregisterWindow: (id) => this.options.workspace.unregisterWindow(id),
			onOpened: () => this.background.opened(),
			shouldReopen: () => !this.stoppingForQuit && !this.allowQuit,
		});
	}

	public registerCoreChannels(): void {
		this.handle(windowChannels.newWindow, (_value, win) => {
			this.createWindow(win.id);
		});
		this.handle(windowChannels.dismissFollowUp, (value, win) => {
			assertSessionTargetField(this.options.workspace.selectedSession(win.id), value);
			return this.options.workspace.dismissFollowUp(value);
		});
		this.handle(channels.externalOwner, (id, win) => {
			const sessionId = assertWindowSelectedSession(this.options.workspace.selectedSession(win.id), id);
			return win.external.owner(sessionId);
		});
		this.handle(channels.watchExternal, (value, win) => {
			if (value !== null) {
				assertSessionTargetField(this.options.workspace.selectedSession(win.id), value, "id");
			}
			return win.external.watch(value);
		});
	}

	public handle<T>(channel: string, action: WindowIpcAction<T>): void {
		ipcMain.handle(channel, async (event: IpcMainInvokeEvent, value: unknown): Promise<Reply<T>> => {
			const win = this.authorize(event);
			if (!win) {
				return { ok: false, error: "Unauthorized desktop request." };
			}
			try {
				const data = await this.options.workspace.runInWindow(win.id, () => action(value, win));
				return { ok: true, data };
			} catch (error) {
				return {
					ok: false,
					error: errorMessage(error),
					...(error instanceof SettingsRequiredError ? { recovery: error.scope } : {}),
				};
			}
		});
	}

	public handleSessionBound<T>(
		channel: string,
		action: WindowIpcAction<T>,
		field: string | "value" = "sessionId",
	): void {
		this.handle(channel, (value, win) => {
			const selected = this.options.workspace.selectedSession(win.id);
			if (field === "value") {
				assertWindowSelectedSession(selected, value);
			} else {
				assertSessionTargetField(selected, value, field);
			}
			return action(value, win);
		});
	}

	public scopedHandler(requireSessionField = false): <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void {
		return <T>(channel: string, action: (value: unknown) => T | Promise<T>) => {
			this.handle(channel, (value, win) => {
				if (requireSessionField && isJsonObject(value) && "sessionId" in value) {
					assertSessionTargetField(this.options.workspace.selectedSession(win.id), value, "sessionId");
				}
				return action(value);
			});
		};
	}

	public createWindow(seedFromWindowId?: string): ManagedWindow | null {
		return this.lifecycle.openNewWindow(seedFromWindowId);
	}

	private spawnWindow(seedFromWindowId?: string): ManagedWindow {
		this.background.opened();
		const seedWindow = seedFromWindowId
			? this.openWindows().find((item) => item.id === seedFromWindowId)
			: this.focusedManagedWindow();
		const id = this.options.workspace.registerWindow(seedWindow?.id);
		const mac = process.platform === "darwin";
		const seedBounds = seedWindow && !seedWindow.browser.isDestroyed() ? seedWindow.browser.getBounds() : null;
		const browser = new BrowserWindow({
			title: "FreeHandTS",
			icon: this.options.iconPath,
			width: 1280,
			height: 820,
			minWidth: 750,
			minHeight: 560,
			...(seedBounds ? { x: seedBounds.x + 28, y: seedBounds.y + 28 } : {}),
			show: false,
			backgroundColor: nativeTheme.shouldUseDarkColors ? "#1a1d1c" : "#fcfcfb",
			titleBarStyle: mac ? "hiddenInset" : "default",
			webPreferences: {
				preload: this.options.preloadPath,
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: true,
				spellcheck: false,
			},
		});

		const webContentsId = browser.webContents.id;
		const external = new ExternalTurn(
			(sessionId) => this.options.workspace.externalWork(sessionId),
			(update) => {
				if (!browser.isDestroyed() && !browser.webContents.isDestroyed()) {
					browser.webContents.send(channels.externalUpdate, update);
				}
			},
		);
		const managed: ManagedWindow = {
			id,
			key: webContentsId,
			browser,
			external,
			isDestroyed: () => browser.isDestroyed(),
			isWebContentsDestroyed: () => browser.isDestroyed() || browser.webContents.isDestroyed(),
		};
		this.lifecycle.register(managed);

		const noFocus = process.env["FREEHANDTS_DESKTOP_NO_FOCUS"] === "1";
		browser.once("ready-to-show", () => {
			if (!browser.isDestroyed()) {
				if (noFocus) browser.showInactive();
				else browser.show();
			}
		});
		if (!noFocus) void app.dock?.show();
		browser.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		browser.webContents.on("will-frame-navigate", (event) => {
			if (event.isMainFrame || event.frame === browser.webContents.mainFrame) {
				event.preventDefault();
				return;
			}
			if (!allowPreviewSubframeNavigation(event.url, parseBlockedPortsEnv(process.env))) {
				event.preventDefault();
			}
		});
		browser.webContents.on("will-attach-webview", (event) => event.preventDefault());
		this.options.onWebContentsCreated?.(browser.webContents);
		browser.on("focus", () => {
			if (this.lifecycle.noteFocused(webContentsId)) {
				this.options.workspace.focusWindow(id);
			}
		});
		browser.on("close", (event) => {
			if (!event.defaultPrevented) {
				this.lifecycle.markClosing(webContentsId);
			}
		});
		browser.webContents.once("destroyed", () => {
			this.lifecycle.markClosing(webContentsId);
		});
		browser.once("closed", () => {
			external.stop();
			void this.lifecycle.finishClose(webContentsId);
		});

		void browser.loadURL(this.options.pageUrl).catch((error: unknown) => {
			dialog.showErrorBox("FreeHandTS could not open", errorMessage(error));
			if (this.lifecycle.size() <= 1 && !this.options.workspace.isRunning()) {
				this.allowQuit = true;
				app.quit();
			} else if (!browser.isDestroyed()) {
				this.lifecycle.markClosing(webContentsId);
				browser.destroy();
			}
		});
		return managed;
	}

	public openOrFocusWindow(): void {
		this.lifecycle.openOrFocus();
	}

	public broadcastUpdate(event: DesktopUpdate): void {
		const openWindows = this.openWindows();
		if (openWindows.length === 0) {
			if (event.change.kind === "settled") {
				if (this.stoppingForQuit) {
					if (!this.options.workspace.isRunning()) {
						this.allowQuit = true;
						app.quit();
					}
					return;
				}
				if (this.lifecycle.hasPendingReopen()) {
					return;
				}
				this.background.complete(
					event.change.error,
					event.change.stopped,
					this.options.workspace.runningCount(),
				);
			}
			return;
		}

		for (const win of openWindows) {
			if (event.change.kind === "settled") {
				let perWindowView = event.change.view;
				try {
					perWindowView = this.options.workspace.view(win.id);
				} catch {
					perWindowView = null;
				}
				win.browser.webContents.send(channels.update, {
					...event,
					change: { ...event.change, view: perWindowView },
				});
			} else {
				win.browser.webContents.send(channels.update, event);
			}
		}

		if (this.stoppingForQuit && event.change.kind === "settled" && !this.options.workspace.isRunning()) {
			this.allowQuit = true;
			app.quit();
		}
	}

	public broadcastChannel(channel: string, payload: unknown): void {
		for (const win of this.openWindows()) {
			win.browser.webContents.send(channel, payload);
		}
	}

	public installApplicationMenu(): void {
		const mac = process.platform === "darwin";
		const newWindowItem: MenuItemConstructorOptions = {
			label: "New Window",
			accelerator: "CmdOrCtrl+Shift+N",
			click: () => {
				this.createWindow(this.lifecycle.lastFocusedWindowId() ?? undefined);
			},
		};
		const closeWindowItem: MenuItemConstructorOptions = {
			label: "Close Window",
			accelerator: "CmdOrCtrl+Shift+W",
			click: () => {
				this.focusedManagedWindow()?.browser.close();
			},
		};
		const checkUpdatesItem: MenuItemConstructorOptions = {
			label: "Check for Updates…",
			enabled: Boolean(this.options.onCheckUpdates),
			click: () => {
				void this.options.onCheckUpdates?.(this.currentBrowserWindow());
			},
		};
		const template: MenuItemConstructorOptions[] = [
			...(mac
				? [
						{
							label: app.name,
							submenu: [
								{ role: "about" as const },
								checkUpdatesItem,
								{ type: "separator" as const },
								{ role: "services" as const },
								{ type: "separator" as const },
								{ role: "hide" as const },
								{ role: "hideOthers" as const },
								{ role: "unhide" as const },
								{ type: "separator" as const },
								{ role: "quit" as const },
							],
						},
				  ]
				: []),
			{
				label: "File",
				submenu: [
					newWindowItem,
					closeWindowItem,
					...(mac ? [] : [{ type: "separator" as const }, { role: "quit" as const }]),
				],
			},
			{
				label: "Edit",
				submenu: [
					{ role: "undo" },
					{ role: "redo" },
					{ type: "separator" },
					{ role: "cut" },
					{ role: "copy" },
					{ role: "paste" },
					{ role: "selectAll" },
				],
			},
			{
				label: "View",
				submenu: [
					{ role: "resetZoom" },
					{ role: "zoomIn" },
					{ role: "zoomOut" },
					{ type: "separator" },
					{ role: "togglefullscreen" },
				],
			},
			{
				label: "Window",
				submenu: [
					{ label: "New Window", click: () => { this.createWindow(this.lifecycle.lastFocusedWindowId() ?? undefined); } },
					{ type: "separator" },
					{ role: "minimize" },
					...(mac
						? [{ role: "zoom" as const }, { type: "separator" as const }, { role: "front" as const }]
						: [closeWindowItem]),
				],
			},
			{
				label: "Help",
				submenu: [checkUpdatesItem],
			},
		];
		Menu.setApplicationMenu(Menu.buildFromTemplate(template));
	}

	public bindAppLifecycle(): void {
		app.on("activate", () => this.openOrFocusWindow());
		app.on("second-instance", () => this.openOrFocusWindow());
		app.on("before-quit", (event) => this.handleBeforeQuit(event));
		app.on("window-all-closed", () => this.handleWindowAllClosed());
		app.on("will-quit", () => {
			for (const win of this.lifecycle.allWindows()) {
				win.external.stop();
			}
			this.options.onDispose?.();
		});
	}

	public windowCount(): number {
		return this.openWindows().length;
	}

	public currentBrowserWindow(): BrowserWindow | null {
		const activeId = this.options.workspace.activeWindowId();
		for (const win of this.openWindows()) {
			if (win.id === activeId) return win.browser;
		}
		return this.focusedManagedWindow()?.browser ?? null;
	}

	private handleBeforeQuit(event: Electron.Event): void {
		if (this.allowQuit || !this.options.workspace.isRunning()) {
			return;
		}
		event.preventDefault();
		if (this.stoppingForQuit || this.quitPromptOpen) {
			return;
		}
		this.quitPromptOpen = true;
		const count = this.options.workspace.runningCount();
		const preferred = this.focusedManagedWindow();
		const preferredId = preferred?.id ?? this.lifecycle.lastFocusedWindowId();
		const parent = preferred?.browser;
		const messageOptions = {
			type: "question" as const,
			title: "Quit FreeHandTS",
			message: count === 1 ? "1 task is still running." : `${count} tasks are still running.`,
			detail: "Keep running in the background (reopen from the Dock or tray), or stop all running tasks and quit.",
			buttons: ["Keep running in background", "Stop all and quit", "Cancel"],
			defaultId: 0,
			cancelId: 2,
			noLink: true,
		};
		const prompt = parent && !parent.isDestroyed()
			? dialog.showMessageBox(parent, messageOptions)
			: dialog.showMessageBox(messageOptions);
		void prompt.then(({ response }) => {
			this.quitPromptOpen = false;
			if (!this.options.workspace.isRunning()) {
				if (response !== 2) {
					this.allowQuit = true;
					app.quit();
				}
				return;
			}
			if (response === 0) {
				// Keep running in background: close all visible windows and show background indicator.
				const windows = this.lifecycle.markAllActiveClosing();
				if (windows.length === 0) {
					if (!this.lifecycle.hasInFlightTeardown()) {
						this.background.show(this.options.workspace.runningCount());
					}
				} else {
					if (preferredId) {
						this.options.workspace.beginBackgroundClose(preferredId);
					}
					for (const win of windows) {
						if (!win.browser.isDestroyed()) {
							win.browser.close();
						}
					}
				}
			} else if (response === 1) {
				this.stopAllAndQuit();
			}
		}).catch(() => {
			this.quitPromptOpen = false;
		});
	}

	private handleWindowAllClosed(): void {
		if (this.stoppingForQuit) {
			if (!this.options.workspace.isRunning()) {
				this.allowQuit = true;
				app.quit();
			}
			return;
		}
		if (this.lifecycle.hasPendingReopen()) {
			return;
		}
		if (this.options.workspace.isRunning()) {
			this.background.show(this.options.workspace.runningCount());
		} else {
			this.allowQuit = true;
			app.quit();
		}
	}

	private stopAllAndQuit(): void {
		this.stoppingForQuit = true;
		this.lifecycle.cancelPendingReopen();
		this.options.workspace.stopAll();
		if (!this.options.workspace.isRunning()) {
			this.allowQuit = true;
			app.quit();
		}
	}

	private authorize(event: IpcMainInvokeEvent): ManagedWindow | null {
		const win = this.lifecycle.getByKey(event.sender.id);
		if (!win) return null;
		const destroyed = win.browser.isDestroyed() || win.browser.webContents.isDestroyed();
		const contents = destroyed ? null : win.browser.webContents;
		const source = event.senderFrame;
		const ok = authorizeIpcFrame({
			registered: true,
			destroyed,
			senderMatches: contents !== null && event.sender === contents,
			hasMainFrame: source !== null && contents !== null,
			frameIsMain: contents !== null && source !== null && source === contents.mainFrame,
			frameUrl: source?.url ?? "",
			expectedUrl: this.options.pageUrl,
		});
		return ok ? win : null;
	}

	private openWindows(): ManagedWindow[] {
		return this.lifecycle.activeWindows();
	}

	private focusedManagedWindow(): ManagedWindow | null {
		return this.lifecycle.focusedWindow();
	}
}
