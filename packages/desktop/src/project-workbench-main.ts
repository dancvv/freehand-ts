import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isJsonObject, type SessionId } from "@freehandts/core";
import {
	folderTrust,
	inspectWorkspaceInstructions,
	listWorkspaceDirectory,
	openInExternalEditor,
	parseExternalEditorId,
	previewWorkspaceFile,
	readSessionConfig,
	readWorkspaceRule,
	saveWorkspaceRule,
	searchWorkspaceFiles,
	type ExternalEditorId,
	type ExternalEditorLauncher,
	type InstructionScope,
	type OpenInExternalEditorResult,
	type WorkspaceFileResults,
} from "@freehandts/host";
import { desktopSessionId, projectPath, sessionPath } from "./paths.js";
import type {
	ProjectPreview,
	ProjectRule,
	ProjectWorkbenchContext,
	ProjectWorkbenchTarget,
	WorkspaceInstructions,
} from "./protocol.js";

export interface AuthoritativeSessionRoot {
	readonly cwd: string;
	readonly project: string | null;
	readonly configProjectInstructions: boolean | undefined;
}

export interface WorkbenchStateSnapshot {
	readonly home: string;
	readonly root: string;
	readonly project: string | null;
	readonly registeredProjects?: readonly string[];
	readonly selected: SessionId | null;
	readonly selection: number;
}

interface ResolvedWorkbenchTarget {
	readonly cwd: string;
	readonly project: string | null;
	readonly folderTrust: boolean | null;
	readonly projectEnabled: boolean;
	readonly canEdit: boolean;
	readonly scope: InstructionScope;
}

export function canonicalExistingDirectory(value: string): string | null {
	if (!value || value.includes("\0") || !isAbsolute(value)) return null;
	try {
		const canonical = realpathSync(value);
		return lstatSync(canonical).isDirectory() ? canonical : null;
	} catch {
		return null;
	}
}

function canonicalDirOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

export function isScratchWorkspaceDir(canonicalCwd: string, homeDir: string): boolean {
	const workspacesDir = canonicalDirOrResolved(join(canonicalDirOrResolved(homeDir), "workspaces"));
	const prefix = workspacesDir.endsWith(sep) ? workspacesDir : workspacesDir + sep;
	return canonicalCwd === workspacesDir || canonicalCwd.startsWith(prefix);
}

export function resolveSessionRoot(sessionDir: string, homeDir = dirname(dirname(sessionDir))): AuthoritativeSessionRoot | null {
	let rawSession: unknown;
	let rawConfig: ReturnType<typeof readSessionConfig>;
	try {
		rawSession = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8"));
		rawConfig = readSessionConfig(sessionDir);
	} catch {
		return null;
	}
	if (!isJsonObject(rawSession)) return null;

	const hasMetaCwd = Object.hasOwn(rawSession, "cwd") && rawSession["cwd"] !== undefined;
	let metaCwd: string | null = null;
	if (hasMetaCwd) {
		if (typeof rawSession["cwd"] !== "string") return null;
		metaCwd = canonicalExistingDirectory(rawSession["cwd"]);
		if (!metaCwd) return null;
	}

	const hasConfigWorkdir = Object.hasOwn(rawConfig, "workdir") && rawConfig["workdir"] !== undefined;
	let configWorkdir: string | null = null;
	if (hasConfigWorkdir) {
		if (typeof rawConfig["workdir"] !== "string") return null;
		configWorkdir = canonicalExistingDirectory(rawConfig["workdir"]);
		if (!configWorkdir) return null;
	}

	if (metaCwd !== null && configWorkdir !== null && metaCwd !== configWorkdir) {
		return null;
	}
	const cwd = metaCwd ?? configWorkdir;
	if (!cwd) return null;

	let project: string | null = !Object.hasOwn(rawSession, "project") && !isScratchWorkspaceDir(cwd, homeDir) ? cwd : null;
	if (Object.hasOwn(rawSession, "project") && rawSession["project"] !== undefined && rawSession["project"] !== null) {
		const rawProject = rawSession["project"];
		if (typeof rawProject === "string" && rawProject && !rawProject.includes("\0") && isAbsolute(rawProject)) {
			try {
				const canonicalProject = realpathSync(rawProject);
				if (!lstatSync(canonicalProject).isDirectory()) return null;
				project = canonicalProject;
			} catch {
				project = resolve(rawProject);
			}
		} else {
			return null;
		}
	}

	const rawProjectInstructions = rawConfig["project_instructions"];
	const configProjectInstructions = typeof rawProjectInstructions === "boolean" ? rawProjectInstructions : undefined;

	return { cwd, project, configProjectInstructions };
}

export function buildWorkbenchContext(state: WorkbenchStateSnapshot): ProjectWorkbenchContext | undefined {
	if (state.selected !== null) {
		try {
			const directory = sessionPath(state.root, state.selected);
			const resolved = resolveSessionRoot(directory);
			if (!resolved) return undefined;
			return {
				target: { kind: "session", sessionId: state.selected, selection: state.selection },
				cwd: resolved.cwd,
				project: resolved.project,
			};
		} catch {
			return undefined;
		}
	}
	if (state.project !== null) {
		const cwd = canonicalExistingDirectory(state.project);
		if (!cwd || cwd !== state.project) return undefined;
		return {
			target: { kind: "folder", selection: state.selection },
			cwd,
			project: cwd,
		};
	}
	return undefined;
}

export function parseScopedSessionTarget(value: unknown): ProjectWorkbenchTarget {
	if (!isJsonObject(value)) throw new Error("Invalid workspace target.");
	const keys = Object.keys(value);
	const selection = value["selection"];
	if (typeof selection !== "number" || !Number.isSafeInteger(selection) || selection <= 0) {
		throw new Error("Invalid workspace selection.");
	}
	if (value["kind"] === "folder") {
		if (keys.some((key) => key !== "kind" && key !== "selection")) {
			throw new Error("Invalid workspace target.");
		}
		return { kind: "folder", selection };
	}
	if (value["kind"] === "session") {
		if (keys.some((key) => key !== "kind" && key !== "selection" && key !== "sessionId")) {
			throw new Error("Invalid workspace target.");
		}
		return { kind: "session", sessionId: desktopSessionId(value["sessionId"]), selection };
	}
	throw new Error("Invalid workspace target.");
}

function parseWorkbenchTarget(value: unknown): ProjectWorkbenchTarget {
	if (!isJsonObject(value)) throw new Error("Invalid workspace target.");
	const selection = value["selection"];
	if (typeof selection !== "number" || !Number.isSafeInteger(selection) || selection <= 0) {
		throw new Error("Invalid workspace selection.");
	}
	if (value["kind"] === "folder") {
		if (value["sessionId"] !== undefined) throw new Error("Invalid workspace target.");
		return { kind: "folder", selection };
	}
	if (value["kind"] === "session") {
		return { kind: "session", sessionId: desktopSessionId(value["sessionId"]), selection };
	}
	throw new Error("Invalid workspace target.");
}

function parseTargetOnly(request: unknown): ProjectWorkbenchTarget {
	if (!isJsonObject(request)) throw new Error("Invalid workspace request.");
	return parseWorkbenchTarget(request["target"]);
}

function parseListRequest(request: unknown): { readonly target: ProjectWorkbenchTarget; readonly directory: string } {
	if (!isJsonObject(request)) throw new Error("Invalid directory request.");
	const directory = request["directory"];
	if (typeof directory !== "string" || directory.length > 1024 || directory.includes("\0")) {
		throw new Error("Invalid workspace directory.");
	}
	return { target: parseWorkbenchTarget(request["target"]), directory };
}

function parseSearchRequest(request: unknown): { readonly target: ProjectWorkbenchTarget; readonly query: string } {
	if (!isJsonObject(request)) throw new Error("Invalid search request.");
	const query = request["query"];
	if (typeof query !== "string" || query.length > 512 || query.includes("\0")) {
		throw new Error("Invalid search query.");
	}
	return { target: parseWorkbenchTarget(request["target"]), query };
}

function parsePreviewRequest(request: unknown): { readonly target: ProjectWorkbenchTarget; readonly path: string } {
	if (!isJsonObject(request)) throw new Error("Invalid preview request.");
	const path = request["path"];
	if (typeof path !== "string" || !path || path.length > 1024 || path.includes("\0")) {
		throw new Error("Invalid workspace file path.");
	}
	return { target: parseWorkbenchTarget(request["target"]), path };
}

function parseSaveRuleRequest(request: unknown): {
	readonly target: ProjectWorkbenchTarget;
	readonly expected: Pick<ProjectRule, "name" | "version">;
	readonly text: string;
} {
	if (!isJsonObject(request)) throw new Error("Invalid rule save request.");
	const expected = request["expected"];
	if (!isJsonObject(expected)) throw new Error("Invalid rule version metadata.");
	const name = expected["name"];
	if (name !== "AGENTS.md" && name !== "CLAUDE.md") {
		throw new Error("Only AGENTS.md and CLAUDE.md can be edited.");
	}
	const version = expected["version"];
	if (version !== null && (typeof version !== "string" || !version || version.length > 256 || version.includes("\0"))) {
		throw new Error("Invalid rule version.");
	}
	const text = request["text"];
	if (typeof text !== "string" || text.length > 1_000_000 || text.includes("\0")) {
		throw new Error("Invalid rule contents.");
	}
	return {
		target: parseWorkbenchTarget(request["target"]),
		expected: { name, version },
		text,
	};
}

function resolveWorkbenchTarget(
	state: WorkbenchStateSnapshot,
	target: ProjectWorkbenchTarget,
): ResolvedWorkbenchTarget {
	if (target.selection !== state.selection) {
		throw new Error("The selected workspace changed.");
	}
	if (target.kind === "folder") {
		if (state.selected !== null) {
			throw new Error("The selected workspace changed.");
		}
		if (state.project === null) {
			throw new Error("No project folder is selected.");
		}
		const cwd = projectPath(state.project);
		if (cwd !== state.project) {
			throw new Error("The selected project folder changed.");
		}
		const trust = folderTrust(cwd, state.home);
		const projectEnabled = trust === true;
		const canEdit = !isScratchWorkspaceDir(cwd, state.home) && projectEnabled;
		return {
			cwd,
			project: cwd,
			folderTrust: trust,
			projectEnabled,
			canEdit,
			scope: { cwd, homeDir: state.home, projectEnabled },
		};
	}

	if (state.selected === null || target.sessionId !== state.selected) {
		throw new Error("The selected session changed.");
	}
	const directory = sessionPath(state.root, state.selected);
	const resolved = resolveSessionRoot(directory);
	if (!resolved) {
		throw new Error("This session has no valid working folder.");
	}
	const trust = folderTrust(resolved.cwd, state.home);
	const projectEnabled = resolved.configProjectInstructions ?? (trust === true);
	const canEdit =
		resolved.project !== null &&
		!isScratchWorkspaceDir(resolved.cwd, state.home) &&
		projectEnabled &&
		trust === true;
	return {
		cwd: resolved.cwd,
		project: resolved.project,
		folderTrust: trust,
		projectEnabled,
		canEdit,
		scope: { cwd: resolved.cwd, homeDir: state.home, projectEnabled },
	};
}

function assertUnchanged(
	before: ResolvedWorkbenchTarget,
	after: ResolvedWorkbenchTarget,
	checkPolicy = false,
): void {
	if (after.cwd !== before.cwd || after.project !== before.project) {
		throw new Error("The selected workspace changed.");
	}
	if (
		checkPolicy &&
		(after.projectEnabled !== before.projectEnabled ||
			after.folderTrust !== before.folderTrust ||
			after.canEdit !== before.canEdit)
	) {
		throw new Error("The workspace instruction policy changed.");
	}
}

function assertCanEdit(state: WorkbenchStateSnapshot, resolved: ResolvedWorkbenchTarget): void {
	if (resolved.canEdit) return;
	if (resolved.project === null || isScratchWorkspaceDir(resolved.cwd, state.home)) {
		throw new Error("Rule editing is only available for local project folders.");
	}
	if (resolved.folderTrust !== true) {
		throw new Error("Trust this project folder before editing its instructions.");
	}
	throw new Error("Project instructions are disabled for this session.");
}

export async function runWorkspaceList(
	getState: () => WorkbenchStateSnapshot,
	request: unknown,
): Promise<WorkspaceFileResults> {
	const { target, directory } = parseListRequest(request);
	const before = resolveWorkbenchTarget(getState(), target);
	const result = await listWorkspaceDirectory(before.cwd, directory);
	assertUnchanged(before, resolveWorkbenchTarget(getState(), target));
	return result;
}

export async function runWorkspaceSearch(
	getState: () => WorkbenchStateSnapshot,
	request: unknown,
): Promise<WorkspaceFileResults> {
	const { target, query } = parseSearchRequest(request);
	const before = resolveWorkbenchTarget(getState(), target);
	const result = await searchWorkspaceFiles(before.cwd, query);
	assertUnchanged(before, resolveWorkbenchTarget(getState(), target));
	return result;
}

export async function runWorkspacePreview(
	getState: () => WorkbenchStateSnapshot,
	request: unknown,
): Promise<ProjectPreview> {
	const { target, path } = parsePreviewRequest(request);
	const before = resolveWorkbenchTarget(getState(), target);
	const result = await previewWorkspaceFile(before.cwd, path);
	assertUnchanged(before, resolveWorkbenchTarget(getState(), target));
	return result;
}

export async function runWorkspaceInstructions(
	getState: () => WorkbenchStateSnapshot,
	request: unknown,
): Promise<WorkspaceInstructions> {
	const target = parseTargetOnly(request);
	const before = resolveWorkbenchTarget(getState(), target);
	const entries = await inspectWorkspaceInstructions(before.scope);
	const after = resolveWorkbenchTarget(getState(), target);
	assertUnchanged(before, after, true);
	return {
		entries,
		projectEnabled: after.projectEnabled,
		folderTrust: after.folderTrust,
		canEdit: after.canEdit,
	};
}

export async function runWorkspaceReadRule(
	getState: () => WorkbenchStateSnapshot,
	request: unknown,
): Promise<ProjectRule> {
	const target = parseTargetOnly(request);
	const state = getState();
	const before = resolveWorkbenchTarget(state, target);
	assertCanEdit(state, before);
	const rule = await readWorkspaceRule(before.scope);
	assertUnchanged(before, resolveWorkbenchTarget(getState(), target), true);
	return rule;
}

export async function runWorkspaceSaveRule(
	getState: () => WorkbenchStateSnapshot,
	withSaveLock: <T>(action: () => Promise<T>) => Promise<T>,
	request: unknown,
): Promise<ProjectRule> {
	const { target, expected, text } = parseSaveRuleRequest(request);
	return await withSaveLock(async () => {
		const state = getState();
		const before = resolveWorkbenchTarget(state, target);
		assertCanEdit(state, before);
		const saved = await saveWorkspaceRule(before.scope, expected, text);
		const after = resolveWorkbenchTarget(getState(), target);
		assertUnchanged(before, after, true);
		return saved;
	});
}

function parseOpenInEditorRequest(
	request: unknown,
	defaultEditor: ExternalEditorId,
): {
	readonly target: ProjectWorkbenchTarget;
	readonly path: string | undefined;
	readonly line: number | undefined;
	readonly editor: unknown;
} {
	if (!isJsonObject(request)) throw new Error("Invalid open-in-editor request.");
	const rawPath = request["path"];
	if (rawPath !== undefined && (typeof rawPath !== "string" || rawPath.length > 4096 || rawPath.includes("\0"))) {
		throw new Error("Invalid workspace file path.");
	}
	const rawLine = request["line"];
	if (rawLine !== undefined && (typeof rawLine !== "number" || !Number.isSafeInteger(rawLine) || rawLine < 1)) {
		throw new Error("Line number must be a positive integer.");
	}
	const editor = request["editor"] === undefined ? defaultEditor : request["editor"];
	return {
		target: parseWorkbenchTarget(request["target"]),
		path: rawPath,
		line: rawLine,
		editor,
	};
}

export async function runWorkspaceOpenInEditor(
	getState: () => WorkbenchStateSnapshot,
	request: unknown,
	options: {
		readonly defaultEditor?: unknown;
		readonly protectedRoots?: readonly string[];
		readonly launcher?: ExternalEditorLauncher;
	} = {},
): Promise<OpenInExternalEditorResult> {
	const defaultEditor = parseExternalEditorId(options.defaultEditor, "code");
	const parsed = parseOpenInEditorRequest(request, defaultEditor);
	const state = getState();
	const before = resolveWorkbenchTarget(state, parsed.target);
	if (
		parsed.target.kind === "folder" &&
		state.registeredProjects &&
		!state.registeredProjects.includes(before.cwd)
	) {
		throw new Error("Only registered workspace folders can be opened in an editor.");
	}
	assertUnchanged(before, resolveWorkbenchTarget(getState(), parsed.target));
	return await openInExternalEditor({
		editor: parsed.editor,
		workspaceRoot: before.cwd,
		...(parsed.path !== undefined ? { requestedPath: parsed.path } : {}),
		...(parsed.line !== undefined ? { line: parsed.line } : {}),
		protectedRoots: [state.home, ...(options.protectedRoots ?? [])],
		allowSiblingWorktree: parsed.target.kind === "session",
		...(options.launcher ? { launcher: options.launcher } : {}),
	});
}
