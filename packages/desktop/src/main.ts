import { app, type BrowserWindow, clipboard, dialog, nativeImage, session, shell, type WebContents } from "electron";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isJsonObject } from "@freehand/core";
import { atomicWrite } from "./composer-store.js";
import { requireNonEmptyString, validateCloneUrl } from "./ipc-schema.js";
import { desktopSessionId, projectPath } from "./paths.js";
import { readArtifactExportBytes, readArtifactImage, readArtifactPreview, resolveArtifactFile } from "./project-artifact.js";
import { readProjectPreview } from "./project-file-preview.js";
import { channels, type ArtifactAction, type ArtifactActionResult } from "./protocol.js";
import { registerSessionLibrary } from "./session-library-main.js";
import { registerWorkbench } from "./workbench-main.js";
import { registerGitWorkbench } from "./git-workbench-main.js";
import { registerHistoryActions } from "./history-actions-main.js";
import { invalidateComposerFileIndex, registerComposerFiles } from "./composer-files-main.js";

const execFileAsync = promisify(execFile);
import { registerWorkspaceData } from "./workspace-data-main.js";
import { registerUserShell } from "./user-shell-main.js";
import { registerWebPreview } from "./web-preview-main.js";
import { assertSessionTargetField, DesktopWindowManager } from "./window-manager.js";
import { DesktopWorkspace, errorMessage } from "./workspace.js";

const appIcon = fileURLToPath(new URL("app-icon.png", import.meta.url));
const page = new URL("index.html", import.meta.url);
const preload = fileURLToPath(new URL("preload.cjs", import.meta.url));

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
		message: "Allow Freehand to use this folder’s instructions?",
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
			applicationName: "FreeHand TS",
			credits: "An unofficial, community-maintained TypeScript port of Microsoft FreeHand. Microsoft does not sponsor or endorse this port.",
			authors: ["FreeHand TS contributors (independent community port of Microsoft FreeHand)"],
			website: "https://github.com/dancvv/freehand-ts",
			iconPath: appIcon,
		});
		let windows!: DesktopWindowManager;
		const stateFile = join(app.getPath("userData"), "workspace.json");
		const workspace = new DesktopWorkspace(stateFile, (event) => {
			windows?.broadcastUpdate(event);
		}, app.isPackaged ? { executable: process.execPath, resources: process.resourcesPath } : undefined);
		let disposeWorkbench: (() => void) | undefined;
		let attachWebPreview: ((webContents: WebContents) => void) | undefined;
		windows = new DesktopWindowManager({
			workspace,
			pageUrl: page.href,
			preloadPath: preload,
			iconPath: appIcon,
			onDispose: () => disposeWorkbench?.(),
			onWebContentsCreated: (webContents) => attachWebPreview?.(webContents),
		});
		windows.registerCoreChannels();
		windows.installApplicationMenu();
		const handle = windows.scopedHandler(false);
		registerHistoryActions({ handle: windows.scopedHandler(true), host: workspace.historyActionsHost() });
		registerComposerFiles({
			handle: windows.scopedHandler(true),
			resolveSession: (id) => workspace.composerSession(id),
			showOpenDialog: async (defaultPath) => {
				const target = windows.currentBrowserWindow();
				if (!target) return null;
				return await dialog.showOpenDialog(target, {
					title: "Attach files",
					...(defaultPath ? { defaultPath } : {}),
					properties: ["openFile", "multiSelections"],
				});
			},
			nativeImage,
		});
		const workbench = registerWorkbench({
			handle: windows.scopedHandler(true),
			resolveSession: (id) => workspace.workbenchSession(id),
			send: (channel, event) => windows.broadcastChannel(channel, event),
		});
		const userShell = registerUserShell({
			handle: windows.scopedHandler(true),
			resolveSession: (id) => workspace.userShellSession(id),
			send: (channel, event) => windows.broadcastChannel(channel, event),
		});
		const webPreview = registerWebPreview({ handle });
		attachWebPreview = (webContents) => webPreview.attachWebContents(webContents);
		disposeWorkbench = () => {
			invalidateComposerFileIndex();
			userShell.dispose();
			workbench.dispose();
		};
		registerGitWorkbench({
			handle,
			workspace,
			openExternal: (url) => shell.openExternal(url),
			hasRunningTerminalInDir: (dir) => workbench.hasRunningTerminalInDir(dir),
		});
		registerSessionLibrary({
			handle,
			host: {
				getWindow: () => windows.currentBrowserWindow(),
				context: () => workspace.libraryContext(),
				isRunning: (id) => workspace.isRunning(id),
				hasRunningTerminal: (id) => workbench.hasRunningTerminal(id),
				requireEditable: () => workspace.assertEditable(),
				newNoProjectSession: () => workspace.newNoProjectSession(),
				afterSessionTrashed: (id) => workspace.afterSessionTrashed(id),
				afterSessionRestored: (id) => workspace.afterSessionRestored(id),
				view: () => workspace.view(),
			},
		});
		registerWorkspaceData({
			handle,
			host: {
				getWindow: () => windows.currentBrowserWindow(),
				context: () => ({
					homeDir: workspace.libraryContext().homeDir,
					stateFile,
					appVersion: app.getVersion(),
					isSessionRunning: (id) => workspace.isRunning(id),
					runningSessionsCount: () => workspace.runningCount(),
					hasRunningTerminalInDir: (dir) => workbench.hasRunningTerminalInDir(dir),
					runningTerminalsCount: () => {
						let count = 0;
						for (const item of workspace.view().recent) {
							try {
								if (workbench.hasRunningTerminal(desktopSessionId(item.id))) count += 1;
							} catch { /* ignore invalid session IDs */ }
						}
						return count;
					},
				}),
			},
		});
		session.defaultSession.setPermissionRequestHandler((_contents, _permission, decide) => decide(false));
		session.defaultSession.setPermissionCheckHandler(() => false);
		handle(channels.view, () => workspace.view());
		windows.handle(channels.pickProject, async (_value, win) => {
			if (win.browser.isDestroyed()) return null;
			const result = await dialog.showOpenDialog(win.browser, { title: "Open project folder", properties: ["openDirectory"] });
			const choice = result.filePaths[0];
			if (result.canceled || !choice) return null;
			const path = projectPath(choice);
			if (workspace.trustFor(path) === null) return await chooseTrust(workspace, win.browser, path, true);
			return path === workspace.currentProject() ? workspace.ensureProject(path) : workspace.setProject(path);
		});
		handle(channels.addProjectPath, (value) => {
			const raw = requireNonEmptyString(value, "folder path", 4096);
			const expanded = raw === "~" ? homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? join(homedir(), raw.slice(2)) : raw;
			if (!isAbsolute(expanded)) throw new Error("Enter an absolute folder path (or start with ~/).");
			let info;
			try { info = statSync(expanded); } catch { throw new Error(`Folder does not exist: ${expanded}`); }
			if (!info.isDirectory()) throw new Error(`Path is not a directory: ${expanded}`);
			const normalized = projectPath(expanded);
			// Decoupled trust: adding a path never auto-trusts instructions; user controls trust explicitly.
			return normalized === workspace.currentProject() ? workspace.ensureProject(normalized) : workspace.setProject(normalized);
		});
		handle(channels.cloneProject, async (value) => {
			if (!isJsonObject(value)) throw new Error("Invalid clone request.");
			const url = validateCloneUrl(value["url"]);
			const rawParent = typeof value["parentDir"] === "string" && value["parentDir"].trim()
				? value["parentDir"].trim()
				: join(homedir(), "Projects");
			const expandedParent = rawParent === "~" ? homedir() : rawParent.startsWith("~/") || rawParent.startsWith("~\\") ? join(homedir(), rawParent.slice(2)) : rawParent;
			if (!isAbsolute(expandedParent)) throw new Error("Destination directory must be an absolute path.");
			mkdirSync(expandedParent, { recursive: true });
			const derivedName = (typeof value["folderName"] === "string" && value["folderName"].trim())
				? value["folderName"].trim()
				: basename(url.replace(/\/+$/, "").replace(/\.git$/i, ""));
			if (!derivedName || derivedName === "." || derivedName === ".." || /[/\\\0]/.test(derivedName)) {
				throw new Error("Invalid target folder name.");
			}
			const targetPath = join(expandedParent, derivedName);
			if (existsSync(targetPath)) {
				throw new Error(`Target folder already exists: ${targetPath}`);
			}
			try {
				await execFileAsync("git", ["clone", "--", url, targetPath], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
			} catch (error) {
				try { rmSync(targetPath, { recursive: true, force: true }); } catch {}
				throw new Error(`git clone failed: ${errorMessage(error)}`);
			}
			const normalized = projectPath(targetPath);
			return workspace.setProject(normalized);
		});
		handle(channels.selectProject, (value) => workspace.selectRegisteredProject(value));
		handle(channels.removeProject, (value) => workspace.removeProject(value));
		windows.handle(channels.projectTrust, async (_value, win) => {
			const project = workspace.currentProject();
			return project ? await chooseTrust(workspace, win.browser, project, false) : null;
		});
		handle(channels.clearProject, () => workspace.setProject(null));
		windows.handle(channels.newSession, async (_value, win) => {
			const project = workspace.currentProject();
			if (project && workspace.trustFor(project) === null) {
				if (!await chooseTrust(workspace, win.browser, project, false)) return workspace.view();
				if (workspace.currentProject() !== project) return workspace.view();
			}
			return workspace.newSession();
		});
		windows.handle(channels.newSessionForTarget, async (value, win) => {
			workspace.assertEditable();
			const resolved = workspace.resolveNewSessionTarget(value);
			if (resolved.cwd !== null && workspace.trustFor(resolved.cwd) === null) {
				if (!await chooseTrust(workspace, win.browser, resolved.cwd, false)) return workspace.view();
				const rechecked = workspace.resolveNewSessionTarget(value);
				if (rechecked.cwd !== resolved.cwd) throw new Error("The selected workspace changed.");
			}
			return workspace.newSessionForTarget(value);
		});
		handle(channels.openSession, (id) => workspace.openSession(id));
		handle(channels.closeTab, (id) => workspace.closeTab(id));
		handle(channels.reorderTabs, (ids) => workspace.reorderTabs(ids));
		handle(channels.previewSession, (id) => workspace.previewSession(id));
		windows.handleSessionBound(channels.recoverDraft, (id) => workspace.recoverDraft(id), "value");
		windows.handleSessionBound(channels.saveDraft, (value) => workspace.saveDraft(value));
		windows.handleSessionBound(channels.addImage, (value) => workspace.addImage(value));
		windows.handle(channels.submit, (value, win) => {
			if (isJsonObject(value)) assertSessionTargetField(workspace.selectedSession(win.id), value);
			return workspace.submit(value);
		});
		windows.handleSessionBound(channels.steer, (value) => workspace.steer(value));
		windows.handleSessionBound(channels.promoteFollowUp, (value) => workspace.promoteFollowUp(value));
		windows.handleSessionBound(channels.updateFollowUp, (value) => workspace.updateFollowUp(value));
		windows.handleSessionBound(channels.resumeFollowUps, (value) => workspace.resumeFollowUps(value));
		windows.handleSessionBound(channels.restoreDraft, (value) => workspace.restoreDraft(value));
		windows.handleSessionBound(channels.retryReply, (value) => workspace.retryReply(value));
		handle(channels.stop, (sessionId) => workspace.stop(sessionId));
		handle(channels.copyResume, () => clipboard.writeText(workspace.resumeCommand()));
		handle(channels.copyCode, (text) => {
			if (typeof text !== "string" || text.length > 1_000_000) throw new Error("This code block is too large to copy.");
			clipboard.writeText(text);
		});
		handle(channels.projectPreview, async (request) => {
			const bound: { sessionId?: unknown; root?: string; selection?: number } = {};
			const preview = await readProjectPreview(request, (id) => {
				const root = workspace.projectForPreview(id);
				bound.sessionId = id;
				bound.root = root;
				bound.selection = workspace.selectionGeneration();
				return root;
			});
			if (
				bound.root === undefined ||
				bound.selection === undefined ||
				workspace.selectionGeneration() !== bound.selection ||
				workspace.projectForPreview(bound.sessionId) !== bound.root
			) {
				throw new Error("The selected session changed.");
			}
			return preview;
		});
		const userDataDir = app.getPath("userData");
		const withBoundArtifact = async <T>(
			request: unknown,
			run: (roots: ReturnType<DesktopWorkspace["artifactRoots"]>, path: unknown) => Promise<T>,
		): Promise<T> => {
			if (!isJsonObject(request)) throw new Error("Invalid artifact request.");
			const roots = workspace.artifactRoots(request["sessionId"], [userDataDir]);
			const selection = workspace.selectionGeneration();
			const result = await run(roots, request["path"]);
			if (workspace.selectionGeneration() !== selection) {
				throw new Error("The selected session changed.");
			}
			const after = workspace.artifactRoots(request["sessionId"], [userDataDir]);
			if (after.cwd !== roots.cwd || after.sessionDir !== roots.sessionDir) {
				throw new Error("The selected session changed.");
			}
			return result;
		};
		handle(channels.artifactImage, (request) =>
			withBoundArtifact(request, (roots, path) => readArtifactImage(path, roots)),
		);
		handle(channels.artifactPreview, (request) =>
			withBoundArtifact(request, (roots, path) => readArtifactPreview(path, roots)),
		);
		windows.handle(channels.artifactAction, async (request, win): Promise<ArtifactActionResult> => {
			if (!isJsonObject(request)) throw new Error("Invalid file action request.");
			const action = request["action"];
			if (action !== "open" && action !== "reveal" && action !== "save-as" && action !== "copy-path") {
				throw new Error("Unknown file action.");
			}
			const typedAction: ArtifactAction = action;
			if (typedAction === "save-as") {
				const exported = await withBoundArtifact(request, (roots, path) => readArtifactExportBytes(path, roots));
				if (win.browser.isDestroyed()) return { kind: "canceled" };
				const choice = await dialog.showSaveDialog(win.browser, {
					title: "Save a copy",
					defaultPath: exported.resolved.name,
				});
				if (choice.canceled || !choice.filePath) return { kind: "canceled" };
				atomicWrite(choice.filePath, exported.bytes);
				return { kind: "saved", path: choice.filePath };
			}
			const resolved = await withBoundArtifact(request, (roots, path) => resolveArtifactFile(path, roots));
			if (typedAction === "copy-path") {
				clipboard.writeText(resolved.path);
				return { kind: "done", detail: "Path copied" };
			}
			if (typedAction === "reveal") {
				shell.showItemInFolder(resolved.path);
				return { kind: "done", detail: resolved.revealLabel };
			}
			if (!resolved.canOpen) {
				throw new Error("This file type cannot be opened automatically. Use Save As or Show in folder instead.");
			}
			const openError = await shell.openPath(resolved.path);
			if (openError) throw new Error(`Could not open this file: ${openError}`);
			return { kind: "done", detail: "Opened in default app" };
		});
		handle(channels.workspaceList, (request) => workspace.workspaceList(request));
		handle(channels.workspaceSearch, (request) => workspace.workspaceSearch(request));
		handle(channels.workspacePreview, (request) => workspace.workspacePreview(request));
		handle(channels.workspaceInstructions, (request) => workspace.workspaceInstructions(request));
		handle(channels.workspaceReadRule, (request) => workspace.workspaceReadRule(request));
		handle(channels.workspaceSaveRule, (request) => workspace.workspaceSaveRule(request));
		handle(channels.modelContext, (id) => workspace.modelContext(id));
		handle(channels.toolOutput, (request) => workspace.readToolOutput(request));
		handle(channels.settings, () => workspace.settings());
		handle(channels.saveSettings, (change) => workspace.saveSettings(change));
		handle(channels.suggest, (request) => workspace.suggest(request));
		windows.bindAppLifecycle();
		windows.openOrFocusWindow();
	}).catch((error: unknown) => {
		dialog.showErrorBox("Freehand TS could not start", errorMessage(error));
		app.quit();
	});
}
