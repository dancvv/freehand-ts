import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { imageMime, isJsonObject } from "@freehandts/core";
import { isAllowedReleaseUrl, MAX_IMAGE_INPUT_BYTES, NPM_PACKAGE_URL } from "@freehandts/host";
import { atomicWrite } from "./composer-store.js";
import { invalidateComposerFileIndex, registerComposerFiles, type NativeThumbnailProvider } from "./composer-files-main.js";
import { registerGitWorkbench } from "./git-workbench-main.js";
import { registerHistoryActions } from "./history-actions-main.js";
import { HTML_PREVIEW_EXTENSIONS, HtmlPreviewServer } from "./html-preview-server.js";
import { requireNonEmptyString, validateCloneUrl } from "./ipc-schema.js";
import { desktopSessionId, projectPath } from "./paths.js";
import { readArtifactExportBytes, readArtifactImage, readArtifactImageBytes, readArtifactPdfBytes, readArtifactPreview, resolveArtifactFile } from "./project-artifact.js";
import { readProjectPreview } from "./project-file-preview.js";
import { channels, type AppUpdateCheckResult, type ArtifactAction, type ArtifactActionResult, type Workspace } from "./protocol.js";
import { renderSessionExport, type RenderedSessionExport } from "./session-library-core.js";
import { registerSessionLibrary } from "./session-library-main.js";
import type { SessionExportFormat } from "./session-library-protocol.js";
import { registerUserShell } from "./user-shell-main.js";
import { assertSessionTargetField } from "./window-state.js";
import { registerWorkbench } from "./workbench-main.js";
import { buildDraftExportBundle, type WorkspaceDataContext } from "./workspace-data-core.js";
import { registerWorkspaceData } from "./workspace-data-main.js";
import { errorMessage, type DesktopWorkspace } from "./workspace.js";

const execFileAsync = promisify(execFile);

export interface HostWindowContext {
	readonly id: string;
	noteCopiedText?: (text: string) => void;
}

export interface HostTransport<W extends HostWindowContext = HostWindowContext> {
	handle<T>(channel: string, action: (value: unknown, win: W) => T | Promise<T>): void;
	handleSessionBound<T>(channel: string, action: (value: unknown, win: W) => T | Promise<T>, field?: string | "value"): void;
	scopedHandler(requireSessionField?: boolean): <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	broadcastChannel(channel: string, payload: unknown): void;
}

export interface SaveFileRequest {
	readonly title: string;
	readonly defaultPath: string;
	readonly filters?: ReadonlyArray<{ readonly name: string; readonly extensions: string[] }>;
}

export interface PickDirectoryRequest {
	readonly title: string;
	readonly defaultPath?: string;
	readonly createDirectory?: boolean;
}

export interface HostPlatform<W extends HostWindowContext = HostWindowContext> {
	readonly appVersion: string;
	readonly stateFile: string;
	readonly protectedDirs: readonly string[];
	readonly nativeImage?: NativeThumbnailProvider | null;
	readonly pickDirectory: (win: W | null, options: PickDirectoryRequest) => Promise<string | null>;
	readonly pickFiles: (defaultPath: string) => Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] } | null>;
	readonly saveFile: (win: W | null, options: SaveFileRequest) => Promise<string | null>;
	readonly chooseTrust: (win: W, path: string, selectProject: boolean, payload?: unknown) => Promise<Workspace | null>;
	readonly copyText: (text: string, win: W) => void;
	readonly copyImage?: (bytes: Uint8Array, win: W) => void | Promise<void>;
	readonly revealPath: (path: string) => void;
	readonly openPath: (path: string) => Promise<string>;
	readonly openExternal: (url: string) => Promise<void>;
	readonly allowExternalEditor?: boolean;
	readonly checkUpdates?: () => Promise<AppUpdateCheckResult>;
	readonly isWindowDestroyed?: (win: W) => boolean;
}

export interface RenderedDraftExport {
	readonly filename: string;
	readonly content: string;
	readonly bytes: number;
	readonly draftsCount: number;
	readonly unreadableCount: number;
}

export interface HostRuntime {
	readonly htmlPreviews: HtmlPreviewServer;
	readonly readBoundArtifactExport: (request: unknown) => Promise<Awaited<ReturnType<typeof readArtifactExportBytes>>>;
	readonly readBoundArtifactImage: (request: unknown) => Promise<Awaited<ReturnType<typeof readArtifactImageBytes>>>;
	readonly readBoundArtifactPdf: (request: unknown) => Promise<Awaited<ReturnType<typeof readArtifactPdfBytes>>>;
	readonly renderSessionExport: (request: { readonly sessionId: unknown; readonly format: unknown }) => RenderedSessionExport;
	readonly buildDraftExport: () => RenderedDraftExport;
	readonly dispose: () => void;
}

export function registerHostChannels<W extends HostWindowContext>(options: {
	readonly workspace: DesktopWorkspace;
	readonly transport: HostTransport<W>;
	readonly platform: HostPlatform<W>;
}): HostRuntime {
	const { workspace, transport, platform } = options;
	const handle = transport.scopedHandler(false);
	const handleScoped = transport.scopedHandler(true);

	registerHistoryActions({ handle: handleScoped, host: workspace.historyActionsHost() });
	registerComposerFiles({
		handle: handleScoped,
		resolveSession: (id) => workspace.composerSession(id),
		showOpenDialog: (defaultPath) => platform.pickFiles(defaultPath),
		nativeImage: platform.nativeImage ?? null,
	});
	const workbench = registerWorkbench({
		handle: handleScoped,
		resolveSession: (id) => workspace.workbenchSession(id),
		send: (channel, event) => transport.broadcastChannel(channel, event),
	});
	const userShell = registerUserShell({
		handle: handleScoped,
		resolveSession: (id) => workspace.userShellSession(id),
		send: (channel, event) => transport.broadcastChannel(channel, event),
	});
	const htmlPreviews = new HtmlPreviewServer();

	registerGitWorkbench({
		handle,
		workspace,
		openExternal: (url) => platform.openExternal(url),
		hasRunningTerminalInDir: (dir) => workbench.hasRunningTerminalInDir(dir),
	});
	registerSessionLibrary({
		handle,
		host: {
			saveFile: (saveOptions) => platform.saveFile(null, saveOptions),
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
	const workspaceDataContext = (): WorkspaceDataContext => ({
		homeDir: workspace.libraryContext().homeDir,
		stateFile: platform.stateFile,
		appVersion: platform.appVersion,
		isSessionRunning: (id) => workspace.isRunning(id),
		runningSessionsCount: () => workspace.runningCount(),
		hasRunningTerminalInDir: (dir) => workbench.hasRunningTerminalInDir(dir),
		runningTerminalsCount: () => {
			let count = 0;
			for (const item of workspace.view().recent) {
				try {
					if (workbench.hasRunningTerminal(desktopSessionId(item.id))) count += 1;
				} catch {
					/* ignore invalid session IDs */
				}
			}
			return count;
		},
	});

	registerWorkspaceData({
		handle,
		host: {
			pickDirectory: (defaultPath) =>
				platform.pickDirectory(null, {
					title: "Choose destination parent folder",
					...(defaultPath ? { defaultPath } : {}),
					createDirectory: true,
				}),
			saveFile: (saveOptions) => platform.saveFile(null, saveOptions),
			openPath: (target) => platform.openPath(target),
			context: workspaceDataContext,
		},
	});

	handle(channels.view, () => workspace.view());
	transport.handle(channels.pickProject, async (_value, win) => {
		if (platform.isWindowDestroyed?.(win)) return null;
		const choice = await platform.pickDirectory(win, { title: "Open project folder" });
		if (!choice) return null;
		const path = projectPath(choice);
		if (workspace.trustFor(path) === null) return await platform.chooseTrust(win, path, true);
		return path === workspace.currentProject() ? workspace.ensureProject(path) : workspace.setProject(path);
	});
	handle(channels.addProjectPath, (value) => {
		const raw = requireNonEmptyString(value, "folder path", 4096);
		const expanded =
			raw === "~" ? homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? join(homedir(), raw.slice(2)) : raw;
		if (!isAbsolute(expanded)) throw new Error("Enter an absolute folder path (or start with ~/).");
		let info;
		try {
			info = statSync(expanded);
		} catch {
			throw new Error(`Folder does not exist: ${expanded}`);
		}
		if (!info.isDirectory()) throw new Error(`Path is not a directory: ${expanded}`);
		const normalized = projectPath(expanded);
		return normalized === workspace.currentProject() ? workspace.ensureProject(normalized) : workspace.setProject(normalized);
	});
	handle(channels.cloneProject, async (value) => {
		if (!isJsonObject(value)) throw new Error("Invalid clone request.");
		const url = validateCloneUrl(value["url"]);
		const rawParent =
			typeof value["parentDir"] === "string" && value["parentDir"].trim()
				? value["parentDir"].trim()
				: join(homedir(), "Projects");
		const expandedParent =
			rawParent === "~"
				? homedir()
				: rawParent.startsWith("~/") || rawParent.startsWith("~\\")
					? join(homedir(), rawParent.slice(2))
					: rawParent;
		if (!isAbsolute(expandedParent)) throw new Error("Destination directory must be an absolute path.");
		mkdirSync(expandedParent, { recursive: true });
		const derivedName =
			typeof value["folderName"] === "string" && value["folderName"].trim()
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
			try {
				rmSync(targetPath, { recursive: true, force: true });
			} catch {}
			throw new Error(`git clone failed: ${errorMessage(error)}`);
		}
		const normalized = projectPath(targetPath);
		return workspace.setProject(normalized);
	});
	handle(channels.selectProject, (value) => workspace.selectRegisteredProject(value));
	handle(channels.removeProject, (value) => workspace.removeProject(value));
	transport.handle(channels.projectTrust, async (value, win) => {
		const project = workspace.currentProject();
		return project ? await platform.chooseTrust(win, project, false, value) : null;
	});
	handle(channels.clearProject, () => workspace.setProject(null));
	transport.handle(channels.newSession, async (_value, win) => {
		const project = workspace.currentProject();
		if (project && workspace.trustFor(project) === null) {
			if (!(await platform.chooseTrust(win, project, false))) return workspace.view();
			if (workspace.currentProject() !== project) return workspace.view();
		}
		return workspace.newSession();
	});
	transport.handle(channels.newSessionForTarget, async (value, win) => {
		workspace.assertEditable();
		const resolved = workspace.resolveNewSessionTarget(value);
		if (resolved.cwd !== null && workspace.trustFor(resolved.cwd) === null) {
			if (!(await platform.chooseTrust(win, resolved.cwd, false))) return workspace.view();
			const rechecked = workspace.resolveNewSessionTarget(value);
			if (rechecked.cwd !== resolved.cwd) throw new Error("The selected workspace changed.");
		}
		return workspace.newSessionForTarget(value);
	});
	handle(channels.openSession, (id) => workspace.openSession(id));
	handle(channels.closeTab, (id) => workspace.closeTab(id));
	handle(channels.reorderTabs, (ids) => workspace.reorderTabs(ids));
	handle(channels.previewSession, (id) => workspace.previewSession(id));
	transport.handleSessionBound(channels.recoverDraft, (id) => workspace.recoverDraft(id), "value");
	transport.handleSessionBound(channels.saveDraft, (value) => workspace.saveDraft(value));
	transport.handleSessionBound(channels.addImage, (value) => workspace.addImage(value));
	transport.handleSessionBound(channels.sessionImage, (value) => workspace.readSessionImage(value));
	transport.handle(channels.submit, (value, win) => {
		if (isJsonObject(value)) assertSessionTargetField(workspace.selectedSession(win.id), value);
		return workspace.submit(value);
	});
	transport.handleSessionBound(channels.steer, (value) => workspace.steer(value));
	transport.handleSessionBound(channels.promoteFollowUp, (value) => workspace.promoteFollowUp(value));
	transport.handleSessionBound(channels.updateFollowUp, (value) => workspace.updateFollowUp(value));
	transport.handleSessionBound(channels.resumeFollowUps, (value) => workspace.resumeFollowUps(value));
	transport.handleSessionBound(channels.restoreDraft, (value) => workspace.restoreDraft(value));
	transport.handleSessionBound(channels.retryReply, (value) => workspace.retryReply(value));
	handle(channels.stop, (sessionId) => workspace.stop(sessionId));
	transport.handle(channels.copyResume, (_value, win) => {
		const cmd = workspace.resumeCommand();
		platform.copyText(cmd, win);
	});
	transport.handle(channels.copyCode, (text, win) => {
		if (typeof text !== "string" || text.length > 1_000_000) throw new Error("This code block is too large to copy.");
		platform.copyText(text, win);
	});
	transport.handle(channels.copyImage, async (bytes, win) => {
		if (!platform.copyImage) {
			throw new Error("Native image clipboard copy is unavailable.");
		}
		if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_INPUT_BYTES || !imageMime(bytes)) {
			throw new Error("Invalid image payload.");
		}
		await platform.copyImage(bytes, win);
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

	const withBoundArtifact = async <T>(
		request: unknown,
		run: (roots: ReturnType<DesktopWorkspace["artifactRoots"]>, path: unknown) => Promise<T>,
	): Promise<T> => {
		if (!isJsonObject(request)) throw new Error("Invalid artifact request.");
		const roots = workspace.artifactRoots(request["sessionId"], platform.protectedDirs);
		const selection = workspace.selectionGeneration();
		const result = await run(roots, request["path"]);
		if (workspace.selectionGeneration() !== selection) {
			throw new Error("The selected session changed.");
		}
		const after = workspace.artifactRoots(request["sessionId"], platform.protectedDirs);
		if (after.cwd !== roots.cwd || after.sessionDir !== roots.sessionDir) {
			throw new Error("The selected session changed.");
		}
		return result;
	};

	handle(channels.artifactImage, (request) => withBoundArtifact(request, (roots, path) => readArtifactImage(path, roots)));
	handle(channels.artifactPreview, (request) =>
		withBoundArtifact(request, async (roots, path) => {
			const preview = await readArtifactPreview(path, roots);
			if (
				preview.kind === "text" &&
				preview.sourceOnly &&
				HTML_PREVIEW_EXTENSIONS.has(preview.name.slice(preview.name.lastIndexOf(".")).toLowerCase())
			) {
				const previewUrl = await htmlPreviews.mintUrl(preview.path);
				return { ...preview, previewUrl };
			}
			return preview;
		}),
	);
	transport.handle(channels.artifactAction, async (request, win): Promise<ArtifactActionResult> => {
		if (!isJsonObject(request)) throw new Error("Invalid file action request.");
		const action = request["action"];
		if (action !== "open" && action !== "reveal" && action !== "save-as" && action !== "copy-path") {
			throw new Error("Unknown file action.");
		}
		const typedAction: ArtifactAction = action;
		if (typedAction === "save-as") {
			const exported = await withBoundArtifact(request, (roots, path) => readArtifactExportBytes(path, roots));
			if (platform.isWindowDestroyed?.(win)) return { kind: "canceled" };
			const filePath = await platform.saveFile(win, {
				title: "Save a copy",
				defaultPath: exported.resolved.name,
			});
			if (!filePath) return { kind: "canceled" };
			atomicWrite(filePath, exported.bytes);
			return { kind: "saved", path: filePath };
		}
		const resolved = await withBoundArtifact(request, (roots, path) => resolveArtifactFile(path, roots));
		if (typedAction === "copy-path") {
			platform.copyText(resolved.path, win);
			return { kind: "done", detail: "Path copied" };
		}
		if (typedAction === "reveal") {
			platform.revealPath(resolved.path);
			return { kind: "done", detail: resolved.revealLabel };
		}
		if (!resolved.canOpen) {
			throw new Error("This file type cannot be opened automatically. Use Save As or Show in folder instead.");
		}
		const openError = await platform.openPath(resolved.path);
		if (openError) throw new Error(`Could not open this file: ${openError}`);
		return { kind: "done", detail: "Opened in default app" };
	});
	handle(channels.workspaceList, (request) => workspace.workspaceList(request));
	handle(channels.workspaceSearch, (request) => workspace.workspaceSearch(request));
	handle(channels.workspacePreview, (request) => workspace.workspacePreview(request));
	handle(channels.workspaceInstructions, (request) => workspace.workspaceInstructions(request));
	handle(channels.workspaceReadRule, (request) => workspace.workspaceReadRule(request));
	handle(channels.workspaceSaveRule, (request) => workspace.workspaceSaveRule(request));
	handle(channels.openInEditor, async (request) => {
		if (platform.allowExternalEditor === false) {
			throw new Error("Opening external editors is only available on the local machine.");
		}
		return await workspace.openInEditor(request, { protectedRoots: platform.protectedDirs });
	});
	handle(channels.planLimits, (request) => workspace.planLimits(request));
	handle(channels.modelContext, (id) => workspace.modelContext(id));
	handle(channels.toolOutput, (request) => workspace.readToolOutput(request));
	handle(channels.settings, () => workspace.settings());
	handle(channels.saveSettings, (change) => workspace.saveSettings(change));
	handle(channels.probeConnection, (request) => workspace.probeConnection(request));
	handle(channels.copilotAuth, (request) => workspace.copilotAuth(request));
	handle(channels.suggest, (request) => workspace.suggest(request));
	handle(channels.checkUpdates, async (): Promise<AppUpdateCheckResult> => {
		if (!platform.checkUpdates) {
			throw new Error("Update checks are not available in this host.");
		}
		return await platform.checkUpdates();
	});
	handle(channels.openReleaseUrl, async (value): Promise<void> => {
		const url = requireNonEmptyString(value, "release URL", 2048);
		if (!isAllowedReleaseUrl(url) && url !== NPM_PACKAGE_URL) {
			throw new Error("Only official FreeHandTS release URLs can be opened.");
		}
		await platform.openExternal(url);
	});

	return {
		htmlPreviews,
		readBoundArtifactExport: (request) => withBoundArtifact(request, (roots, path) => readArtifactExportBytes(path, roots)),
		readBoundArtifactImage: (request) => withBoundArtifact(request, (roots, path) => readArtifactImageBytes(path, roots)),
		readBoundArtifactPdf: (request) => withBoundArtifact(request, (roots, path) => readArtifactPdfBytes(path, roots)),
		renderSessionExport: (request) => {
			const id = desktopSessionId(request.sessionId);
			if (request.format !== "html" && request.format !== "md") {
				throw new Error("Export format must be html or md.");
			}
			const format: SessionExportFormat = request.format;
			return renderSessionExport({
				homeDir: workspace.libraryContext().homeDir,
				sessionId: id,
				format,
			});
		},
		buildDraftExport: () => {
			const bundle = buildDraftExportBundle(workspaceDataContext());
			const stamp = new Date().toISOString().slice(0, 10);
			const filename = `freehandts-drafts-${stamp}.json`;
			const content = `${JSON.stringify(bundle, null, 2)}\n`;
			return {
				filename,
				content,
				bytes: Buffer.byteLength(content, "utf8"),
				draftsCount: bundle.drafts.length,
				unreadableCount: bundle.unreadableDrafts.length,
			};
		},
		dispose: () => {
			invalidateComposerFileIndex();
			htmlPreviews.close();
			userShell.dispose();
			workbench.dispose();
		},
	};
}
