import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, type IpcMainInvokeEvent } from "electron";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BackgroundTurn } from "./background.js";
import { projectPath } from "./paths.js";
import { readProjectPreview } from "./project-file-preview.js";
import { channels, type Reply } from "./protocol.js";
import { SettingsRequiredError } from "./settings.js";
import { ExternalTurn } from "./external-turn.js";
import { registerWorkbench } from "./workbench-main.js";
import { DesktopWorkspace, errorMessage } from "./workspace.js";

const page = new URL("index.html", import.meta.url);
const preload = fileURLToPath(new URL("preload.cjs", import.meta.url));
let window: BrowserWindow | null = null;

const userData = app.commandLine.getSwitchValue("user-data-dir");
if (userData && isAbsolute(userData)) {
	mkdirSync(userData, { recursive: true });
	app.setPath("userData", userData);
}

function handle<T>(channel: string, action: (value: unknown) => T | Promise<T>) {
	ipcMain.handle(channel, async (event: IpcMainInvokeEvent, value: unknown): Promise<Reply<T>> => {
		const contents = window?.webContents;
		const source = event.senderFrame;
		if (!contents || event.sender !== contents || !source || source !== contents.mainFrame || source.url !== page.href) {
			return { ok: false, error: "Unauthorized desktop request." };
		}
		try {
			return { ok: true, data: await action(value) };
		} catch (error) {
			return {
				ok: false,
				error: errorMessage(error),
				...(error instanceof SettingsRequiredError ? { recovery: error.scope } : {}),
			};
		}
	});
}

async function chooseTrust(workspace: DesktopWorkspace, path: string, selectProject: boolean) {
	if (!window || workspace.busy) return null;
	const trusted = workspace.trustFor(path);
	const { response } = await dialog.showMessageBox(window, {
		title: "Project trust",
		message: "Allow Freehand to use this folder’s instructions?",
		detail: `${path}\n\nTrust loads project instructions and skills into new sessions. Bash still follows your selected runtime mode.`,
		buttons: ["Open without instructions", "Trust instructions", "Cancel"],
		defaultId: trusted ? 1 : 0,
		cancelId: 2,
		noLink: true,
	});
	return response === 2 ? null : await workspace.applyTrust(path, response === 1, selectProject);
}

function createWindow() {
	const mac = process.platform === "darwin";
	const next = new BrowserWindow({
		title: "Freehand TS",
		width: 1280,
		height: 820,
		minWidth: 750,
		minHeight: 560,
		show: false,
		backgroundColor: nativeTheme.shouldUseDarkColors ? "#1a1d1c" : "#fcfcfb",
		titleBarStyle: mac ? "hiddenInset" : "default",
		webPreferences: {
			preload,
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
			spellcheck: false,
		},
	});
	window = next;
	next.once("ready-to-show", () => next.show());
	void app.dock?.show();
	next.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	next.webContents.on("will-frame-navigate", (event) => event.preventDefault());
	next.webContents.on("will-attach-webview", (event) => event.preventDefault());
	next.on("closed", () => { window = null; });
	void next.loadURL(page.href).catch((error: unknown) => {
		dialog.showErrorBox("Freehand TS could not open", errorMessage(error));
		app.quit();
	});
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	void app.whenReady().then(() => {
		const workspace = new DesktopWorkspace(join(app.getPath("userData"), "workspace.json"), (event) => {
			if (window && !window.webContents.isDestroyed()) window.webContents.send(channels.update, event);
			else if (event.change.kind === "settled") background.complete(event.change.error, event.change.stopped);
		});
		const observer = new ExternalTurn((id) => workspace.externalWork(id), (update) => {
			if (window && !window.webContents.isDestroyed()) window.webContents.send(channels.externalUpdate, update);
		});
		app.on("browser-window-created", (_event, created) => created.on("closed", () => observer.stop()));
		handle(channels.externalOwner, (id) => observer.owner(id));
		handle(channels.watchExternal, (value) => observer.watch(value));
		const workbench = registerWorkbench({
			handle, resolveSession: (id) => workspace.workbenchSession(id),
			send: (channel, event) => {
				if (window && !window.webContents.isDestroyed()) window.webContents.send(channel, event);
			},
		});
		app.on("will-quit", () => workbench.dispose());
		const openWindow = () => {
			background.opened();
			if (!window) createWindow();
			if (window?.isMinimized()) window.restore();
			window?.focus();
		};
		const background = new BackgroundTurn(openWindow, () => workspace.stop());
		session.defaultSession.setPermissionRequestHandler((_contents, _permission, decide) => decide(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		handle(channels.view, () => workspace.view());
		handle(channels.pickProject, async () => {
			if (!window) return null;
			const result = await dialog.showOpenDialog(window, { title: "Open project folder", properties: ["openDirectory"] });
			const choice = result.filePaths[0];
			if (result.canceled || !choice) return null;
			const path = projectPath(choice);
			if (workspace.trustFor(path) === null) return await chooseTrust(workspace, path, true);
			return path === workspace.currentProject() ? workspace.view() : workspace.setProject(path);
		});
		handle(channels.projectTrust, async () => {
			const project = workspace.currentProject();
			return project ? await chooseTrust(workspace, project, false) : null;
		});
		handle(channels.clearProject, () => workspace.setProject(null));
		handle(channels.newSession, async () => {
			const project = workspace.currentProject();
			if (project && workspace.trustFor(project) === null) {
				if (!await chooseTrust(workspace, project, false)) return workspace.view();
				if (workspace.currentProject() !== project) return workspace.view();
			}
			return workspace.newSession();
		});
		handle(channels.openSession, (id) => workspace.openSession(id));
		handle(channels.previewSession, (id) => workspace.previewSession(id));
		handle(channels.recoverDraft, (id) => workspace.recoverDraft(id));
		handle(channels.saveDraft, (value) => workspace.saveDraft(value));
		handle(channels.addImage, (value) => workspace.addImage(value));
		handle(channels.submit, (text) => workspace.submit(text));
		handle(channels.steer, (value) => workspace.steer(value));
		handle(channels.restoreDraft, (value) => workspace.restoreDraft(value));
		handle(channels.retryReply, (id) => workspace.retryReply(id));
		handle(channels.stop, () => workspace.stop());
		handle(channels.copyResume, () => clipboard.writeText(workspace.resumeCommand(app.isPackaged
			? { executable: process.execPath, resources: process.resourcesPath }
			: undefined)));
		handle(channels.copyCode, (text) => {
			if (typeof text !== "string" || text.length > 1_000_000) throw new Error("This code block is too large to copy.");
			clipboard.writeText(text);
		});
		handle(channels.projectPreview, (request) => readProjectPreview(request, (id) => workspace.projectForPreview(id)));
		handle(channels.settings, () => workspace.settings());
		handle(channels.saveSettings, (change) => workspace.saveSettings(change));
		app.on("activate", openWindow);
		app.on("second-instance", openWindow);
		app.on("before-quit", (event) => {
			if (workspace.isRunning()) {
				event.preventDefault();
				window?.close();
			}
		});
		app.on("window-all-closed", () => {
			if (workspace.isRunning()) background.show();
			else app.quit();
		});
		openWindow();
	}).catch((error: unknown) => {
		dialog.showErrorBox("Freehand TS could not start", errorMessage(error));
		app.quit();
	});
}
