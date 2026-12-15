import { app, type BrowserWindow, clipboard, ClipboardItem, dialog, nativeImage, session, shell, type WebContents } from "electron";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultUpdateChannel } from "@freehandts/host";
import { registerHostChannels } from "./host-runtime.js";
import { createDesktopUpdates } from "./updates.js";
import { registerWebPreview } from "./web-preview-main.js";
import { DesktopWindowManager } from "./window-manager.js";
import { DesktopWorkspace, errorMessage } from "./workspace.js";

const appIcon = fileURLToPath(new URL("app-icon.png", import.meta.url));
const page = new URL("index.html", import.meta.url);
const preload = fileURLToPath(new URL("preload.cjs", import.meta.url));

app.setName("FreeHandTS");

const userData = app.commandLine.getSwitchValue("user-data-dir");
if (userData && isAbsolute(userData)) {
	mkdirSync(userData, { recursive: true });
	app.setPath("userData", userData);
}

async function chooseTrust(workspace: DesktopWorkspace, target: BrowserWindow, path: string, selectProject: boolean) {
	if (target.isDestroyed() || workspace.busy) return null;
	const trusted = workspace.trustFor(path);
	const { response } = await dialog.showMessageBox(target, {
		title: "Project trust",
		message: "Allow FreeHandTS to use this folder’s instructions?",
		detail: `${path}\n\nTrust loads project instructions and skills into new sessions. Bash still follows your selected runtime mode.`,
		buttons: ["Open without instructions", "Trust instructions", "Cancel"],
		defaultId: trusted ? 1 : 0,
		cancelId: 2,
		noLink: true,
	});
	return response === 2 ? null : await workspace.applyTrust(path, response === 1, selectProject);
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	void app.whenReady().then(() => {
		if (!app.isPackaged) app.dock?.setIcon(appIcon);
		app.setAboutPanelOptions({
			applicationName: "FreeHandTS",
			credits: "An unofficial, community-maintained TypeScript port of Microsoft FreeHand. Microsoft does not sponsor or endorse this port.",
			authors: ["FreeHandTS contributors (independent community port of Microsoft FreeHand)"],
			website: "https://github.com/dancvv/freehand-ts",
			iconPath: appIcon,
		});
		let windows!: DesktopWindowManager;
		const userDataDir = app.getPath("userData");
		const stateFile = join(userDataDir, "workspace.json");
		const workspace = new DesktopWorkspace(
			stateFile,
			(event) => {
				windows?.broadcastUpdate(event);
			},
			app.isPackaged ? { executable: process.execPath, resources: process.resourcesPath } : undefined,
			nativeImage,
		);
		let disposeWorkbench: (() => void) | undefined;
		let attachWebPreview: ((webContents: WebContents) => void) | undefined;
		let updateDialogParent: BrowserWindow | null = null;
		let menuUpdateCheckActive = false;
		const showMessage = (parent: BrowserWindow | null, opts: Electron.MessageBoxOptions) =>
			parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts);
		const currentVersion = app.getVersion();
		const desktopUpdates = createDesktopUpdates({
			currentVersion,
			channel: defaultUpdateChannel(currentVersion),
			platform: process.platform,
			arch: app.runningUnderARM64Translation ? "arm64" : process.arch,
			showDialog: (opts) =>
				showMessage(updateDialogParent ?? windows.currentBrowserWindow(), {
					type: opts.type,
					message: opts.message,
					detail: opts.detail,
					buttons: [...opts.buttons],
					cancelId: opts.cancelId,
					noLink: true,
				}),
			openExternal: (url) => shell.openExternal(url),
		});
		windows = new DesktopWindowManager({
			workspace,
			pageUrl: page.href,
			preloadPath: preload,
			iconPath: appIcon,
			onDispose: () => disposeWorkbench?.(),
			onWebContentsCreated: (webContents) => attachWebPreview?.(webContents),
			onCheckUpdates: async (win) => {
				if (menuUpdateCheckActive) return;
				menuUpdateCheckActive = true;
				updateDialogParent = win;
				try {
					const result = await desktopUpdates.checkInteractive();
					await showMessage(win ?? windows.currentBrowserWindow(), {
						type: "info",
						message: result.message,
					});
				} finally {
					updateDialogParent = null;
					menuUpdateCheckActive = false;
				}
			},
		});
		windows.registerCoreChannels();
		windows.installApplicationMenu();
		const handle = windows.scopedHandler(false);
		const webPreview = registerWebPreview({ handle });
		attachWebPreview = (webContents) => webPreview.attachWebContents(webContents);

		const runtime = registerHostChannels({
			workspace,
			transport: windows,
			platform: {
				appVersion: app.getVersion(),
				stateFile,
				protectedDirs: [userDataDir],
				nativeImage,
				pickDirectory: async (win, options) => {
					const target = win?.browser ?? windows.currentBrowserWindow();
					if (!target || target.isDestroyed()) return null;
					const result = await dialog.showOpenDialog(target, {
						title: options.title,
						...(options.defaultPath ? { defaultPath: options.defaultPath } : {}),
						properties: options.createDirectory ? ["openDirectory", "createDirectory"] : ["openDirectory"],
					});
					const choice = result.filePaths[0];
					return result.canceled || !choice ? null : choice;
				},
				pickFiles: async (defaultPath) => {
					const target = windows.currentBrowserWindow();
					if (!target || target.isDestroyed()) return null;
					return await dialog.showOpenDialog(target, {
						title: "Attach files",
						...(defaultPath ? { defaultPath } : {}),
						properties: ["openFile", "multiSelections"],
					});
				},
				saveFile: async (win, options) => {
					const target = win?.browser ?? windows.currentBrowserWindow();
					if (!target || target.isDestroyed()) return null;
					const choice = await dialog.showSaveDialog(target, {
						title: options.title,
						defaultPath: options.defaultPath,
						...(options.filters ? { filters: options.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })) } : {}),
					});
					return choice.canceled || !choice.filePath ? null : choice.filePath;
				},
				chooseTrust: (win, path, selectProject) => chooseTrust(workspace, win.browser, path, selectProject),
				copyText: (text) => clipboard.writeText(text),
				copyImage: async (bytes) => {
					const img = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
					if (img.isEmpty()) throw new Error("Could not decode image for clipboard.");
					const png = img.toPNG();
					await clipboard.write([
						new ClipboardItem({ "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) }),
					]);
				},
				revealPath: (path) => shell.showItemInFolder(path),
				openPath: (path) => shell.openPath(path),
				openExternal: (url) => shell.openExternal(url),
				checkUpdates: () => desktopUpdates.checkStatus(),
				isWindowDestroyed: (win) => win.browser.isDestroyed(),
			},
		});
		disposeWorkbench = () => runtime.dispose();

		session.defaultSession.setPermissionRequestHandler((_contents, _permission, decide) => decide(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		windows.bindAppLifecycle();
		windows.openOrFocusWindow();
	}).catch((error: unknown) => {
		dialog.showErrorBox("FreeHandTS could not start", errorMessage(error));
		app.quit();
	});
}
