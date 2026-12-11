import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { findRelatedWorktreeRoot } from "./linked-worktree.js";
import {
	isNativeWindowsExecutable,
	isRegularFileAccessible,
	splitPathEnv,
	windowsEnvDirs,
} from "./windows-launch.js";

export type ExternalEditorId = "code" | "cursor" | "windsurf" | "zed";

export interface ExternalEditorSpec {
	readonly id: ExternalEditorId;
	readonly name: string;
	readonly command: string;
}

export const EXTERNAL_EDITORS: readonly ExternalEditorSpec[] = [
	{ id: "code", name: "VS Code", command: "code" },
	{ id: "cursor", name: "Cursor", command: "cursor" },
	{ id: "windsurf", name: "Windsurf", command: "windsurf" },
	{ id: "zed", name: "Zed", command: "zed" },
];

const EDITOR_BY_ID: Readonly<Record<ExternalEditorId, ExternalEditorSpec>> = {
	code: EXTERNAL_EDITORS[0]!,
	cursor: EXTERNAL_EDITORS[1]!,
	windsurf: EXTERNAL_EDITORS[2]!,
	zed: EXTERNAL_EDITORS[3]!,
};

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const MAX_EDITOR_PATH_LENGTH = 4096;
const MAX_EDITOR_LINE = 10_000_000;

export function isExternalEditorId(value: unknown): value is ExternalEditorId {
	return value === "code" || value === "cursor" || value === "windsurf" || value === "zed";
}

export function parseExternalEditorId(value: unknown, fallback: ExternalEditorId = "code"): ExternalEditorId {
	return isExternalEditorId(value) ? value : fallback;
}

export function externalEditorSpec(id: ExternalEditorId): ExternalEditorSpec {
	return EDITOR_BY_ID[id];
}

export function externalEditorName(id: ExternalEditorId): string {
	return EDITOR_BY_ID[id].name;
}

export function buildExternalEditorArgs(
	editor: ExternalEditorId,
	targetPath: string,
	options: { readonly isFile: boolean; readonly line?: number | null },
): readonly string[] {
	const safeLine =
		typeof options.line === "number" && Number.isSafeInteger(options.line) && options.line >= 1
			? Math.min(options.line, MAX_EDITOR_LINE)
			: 1;
	if (editor === "zed") {
		return options.isFile ? [`${targetPath}:${safeLine}`] : [targetPath];
	}
	if (options.isFile) {
		return ["--reuse-window", "--goto", `${targetPath}:${safeLine}`];
	}
	return ["--reuse-window", targetPath];
}

interface WindowsEditorBinaryNames {
	readonly directExeNames: readonly string[];
	readonly parentExeNames: readonly string[];
}

const WINDOWS_EDITOR_BINARIES: Readonly<Record<ExternalEditorId, WindowsEditorBinaryNames>> = {
	code: {
		directExeNames: ["code.exe", "Code.exe"],
		parentExeNames: ["Code.exe"],
	},
	cursor: {
		directExeNames: ["cursor.exe", "Cursor.exe"],
		parentExeNames: ["Cursor.exe"],
	},
	windsurf: {
		directExeNames: ["windsurf.exe", "Windsurf.exe"],
		parentExeNames: ["Windsurf.exe"],
	},
	zed: {
		directExeNames: ["zed.exe", "Zed.exe"],
		parentExeNames: ["Zed.exe", "zed.exe"],
	},
};

function windowsDefaultEditorCandidates(editor: ExternalEditorId, env: NodeJS.ProcessEnv): string[] {
	const { localAppData, programFiles } = windowsEnvDirs(env);
	const out: string[] = [];
	const pushAll = (roots: readonly string[], relPaths: readonly (readonly string[])[]): void => {
		for (const root of roots) {
			for (const rel of relPaths) {
				out.push(join(root, ...rel));
			}
		}
	};

	switch (editor) {
		case "code":
			pushAll(localAppData, [
				["Programs", "Microsoft VS Code", "Code.exe"],
				["Programs", "Microsoft VS Code", "bin", "code.exe"],
			]);
			pushAll(programFiles, [
				["Microsoft VS Code", "Code.exe"],
				["Microsoft VS Code", "bin", "code.exe"],
			]);
			break;
		case "cursor":
			pushAll(localAppData, [
				["Programs", "cursor", "Cursor.exe"],
				["Programs", "Cursor", "Cursor.exe"],
			]);
			pushAll(programFiles, [
				["cursor", "Cursor.exe"],
				["Cursor", "Cursor.exe"],
			]);
			break;
		case "windsurf":
			pushAll(localAppData, [
				["Programs", "Windsurf", "Windsurf.exe"],
				["Programs", "windsurf", "Windsurf.exe"],
			]);
			pushAll(programFiles, [
				["Windsurf", "Windsurf.exe"],
				["windsurf", "Windsurf.exe"],
			]);
			break;
		case "zed":
			pushAll(localAppData, [
				["Programs", "Zed", "cli.exe"],
				["Programs", "Zed", "Zed.exe"],
				["Zed", "cli.exe"],
				["Zed", "Zed.exe"],
			]);
			pushAll(programFiles, [
				["Zed", "cli.exe"],
				["Zed", "Zed.exe"],
			]);
			break;
	}
	return out;
}

export function findExternalEditorExecutable(
	editor: ExternalEditorId,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const command = EDITOR_BY_ID[editor].command;
	const pathDirs = splitPathEnv(env, platform);

	if (platform === "win32") {
		const spec = WINDOWS_EDITOR_BINARIES[editor];
		const seen = new Set<string>();
		const checkNativeExe = (candidate: string): string | null => {
			if (!isNativeWindowsExecutable(candidate)) return null;
			const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
			if (seen.has(key)) return null;
			seen.add(key);
			return isRegularFileAccessible(candidate, "win32") ? candidate : null;
		};

		const isConfirmedZedInstallDir = (dir: string): boolean => {
			const folderName = pathApiFor(dir, "win32").basename(dir.replace(/[\\/]+$/, ""));
			return /^zed(?:$|\s|[-_])/iu.test(folderName);
		};

		const resolveConfirmedZedDir = (dir: string): string | null => {
			let zedExe: string | null = null;
			for (const name of ["zed.exe", "Zed.exe"]) {
				const found = checkNativeExe(join(dir, name));
				if (found) {
					zedExe = found;
					break;
				}
			}
			if (!zedExe) return null;
			// Only accept generic `cli.exe` inside a confirmed Zed installation directory
			// (never in arbitrary PATH directories or shared bin folders).
			if (isConfirmedZedInstallDir(dir)) {
				const cliExe = checkNativeExe(join(dir, "cli.exe"));
				if (cliExe) return cliExe;
			}
			return zedExe;
		};

		// Never spawn `.cmd` shims with `shell: false` on Windows: resolve either a native `.exe` on PATH,
		// the parent install's native `.exe` adjacent to a `bin\<cmd>.cmd` or `resources\app\bin\<cmd>.cmd` shim,
		// or standard Windows default install paths. For Zed, generic `cli.exe` is only accepted inside
		// confirmed Zed install directories (never arbitrary PATH directories).
		for (const dir of pathDirs) {
			if (editor === "zed") {
				const foundZed = resolveConfirmedZedDir(dir);
				if (foundZed) return foundZed;
			} else {
				for (const name of spec.directExeNames) {
					const found = checkNativeExe(join(dir, name));
					if (found) return found;
				}
			}
			const shimCmd = join(dir, `${command}.cmd`);
			if (isRegularFileAccessible(shimCmd, "win32")) {
				for (const parentRel of [[".."], ["..", "..", ".."]]) {
					const parentDir = join(dir, ...parentRel);
					if (editor === "zed") {
						const foundZed = resolveConfirmedZedDir(parentDir);
						if (foundZed) return foundZed;
					} else {
						for (const exeName of spec.parentExeNames) {
							const found = checkNativeExe(join(parentDir, exeName));
							if (found) return found;
						}
					}
				}
			}
		}

		for (const candidate of windowsDefaultEditorCandidates(editor, env)) {
			const found = checkNativeExe(candidate);
			if (found) return found;
		}
		return null;
	}

	for (const dir of pathDirs) {
		const candidate = join(dir, command);
		if (isRegularFileAccessible(candidate, platform)) return candidate;
	}

	const home = homedir();
	const fallbackCandidates: string[] = [];
	if (platform === "darwin") {
		const macAppBins: Readonly<Record<ExternalEditorId, readonly string[]>> = {
			code: [
				"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
				join(home, "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
			],
			cursor: [
				"/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
				join(home, "Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
			],
			windsurf: [
				"/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf",
				join(home, "Applications/Windsurf.app/Contents/Resources/app/bin/windsurf"),
			],
			zed: [
				"/Applications/Zed.app/Contents/MacOS/cli",
				join(home, "Applications/Zed.app/Contents/MacOS/cli"),
			],
		};
		fallbackCandidates.push(
			join(home, ".local", "bin", command),
			`/opt/homebrew/bin/${command}`,
			`/usr/local/bin/${command}`,
			...macAppBins[editor],
		);
	} else {
		fallbackCandidates.push(
			join(home, ".local", "bin", command),
			`/usr/local/bin/${command}`,
			`/usr/bin/${command}`,
		);
	}
	for (const candidate of fallbackCandidates) {
		if (isRegularFileAccessible(candidate, platform)) return candidate;
	}
	return null;
}

function pathApiFor(sample: string, platform: NodeJS.Platform): typeof posixPath {
	return platform === "win32" && (/^[a-zA-Z]:|^\\\\/.test(sample) || sample.includes("\\"))
		? win32Path
		: posixPath;
}

function isWithinDir(candidate: string, root: string, platform: NodeJS.Platform): boolean {
	const pathApi = pathApiFor(root, platform);
	const normCandidate = pathApi.normalize(candidate);
	const normRoot = pathApi.normalize(root);
	const left = platform === "win32" ? normCandidate.toLowerCase() : normCandidate;
	const right = platform === "win32" ? normRoot.toLowerCase() : normRoot;
	if (left === right) return true;
	const prefix = right.endsWith(pathApi.sep) ? right : right + pathApi.sep;
	return left.startsWith(prefix);
}

function containsProtectedGitSegment(candidate: string, root: string, platform: NodeJS.Platform): boolean {
	const pathApi = pathApiFor(root, platform);
	const rel = pathApi.relative(root, candidate);
	if (!rel || rel === ".") return false;
	return rel.split(/[\\/]+/u).some((part) => part.toLowerCase() === ".git");
}

export interface ValidatedEditorTarget {
	readonly canonicalPath: string;
	readonly canonicalRoot: string;
	readonly isFile: boolean;
}

export function validateExternalEditorTarget(options: {
	readonly workspaceRoot: string;
	readonly requestedPath?: string | null;
	readonly protectedRoots?: readonly string[];
	readonly allowSiblingWorktree?: boolean;
	readonly platform?: NodeJS.Platform;
}): ValidatedEditorTarget {
	const platform = options.platform ?? process.platform;
	if (!options.workspaceRoot || CONTROL_CHAR_RE.test(options.workspaceRoot) || !isAbsolute(options.workspaceRoot)) {
		throw new Error("Invalid workspace folder.");
	}
	let canonicalRoot: string;
	try {
		canonicalRoot = realpathSync(options.workspaceRoot);
		if (!lstatSync(canonicalRoot).isDirectory()) {
			throw new Error("Workspace folder is not a directory.");
		}
	} catch {
		throw new Error("The selected workspace folder does not exist.");
	}

	const raw = options.requestedPath;
	if (raw === undefined || raw === null || raw === "" || raw === ".") {
		return { canonicalPath: canonicalRoot, canonicalRoot, isFile: false };
	}
	if (typeof raw !== "string" || raw.length > MAX_EDITOR_PATH_LENGTH || CONTROL_CHAR_RE.test(raw)) {
		throw new Error("Invalid file path.");
	}

	let candidate: string;
	if (isAbsolute(raw)) {
		candidate = resolve(raw);
	} else {
		const cleaned = raw.replace(/\\/gu, "/");
		const segments = cleaned.split("/");
		if (segments.some((part) => part === "..")) {
			throw new Error("Only files inside the active workspace can be opened in an editor.");
		}
		candidate = resolve(canonicalRoot, raw);
	}

	let canonicalPath: string;
	let stat;
	try {
		canonicalPath = realpathSync(candidate);
		stat = lstatSync(canonicalPath);
	} catch {
		throw new Error("The requested file or folder does not exist.");
	}
	if (!stat.isFile() && !stat.isDirectory()) {
		throw new Error("Only regular workspace files or folders can be opened in an editor.");
	}

	let boundaryRoot: string | null = null;
	if (isWithinDir(canonicalPath, canonicalRoot, platform)) {
		boundaryRoot = canonicalRoot;
	} else if (options.allowSiblingWorktree) {
		const siblingRoot = findRelatedWorktreeRoot(canonicalRoot, canonicalPath);
		if (siblingRoot && isWithinDir(canonicalPath, siblingRoot, platform)) {
			boundaryRoot = siblingRoot;
		}
	}
	if (!boundaryRoot) {
		throw new Error("Only files inside the active workspace can be opened in an editor.");
	}

	if (containsProtectedGitSegment(canonicalPath, boundaryRoot, platform)) {
		throw new Error("Git internal metadata cannot be opened in an editor.");
	}

	if (options.protectedRoots) {
		for (const protectedRoot of options.protectedRoots) {
			let canonicalProtected: string;
			try {
				canonicalProtected = realpathSync(protectedRoot);
			} catch {
				canonicalProtected = resolve(protectedRoot);
			}
			// If the workspace itself lives inside a protected root (e.g. scratch workspace under $HOME/workspaces),
			// boundaryRoot containment already prevents escaping the scratch directory; otherwise reject hits.
			if (!isWithinDir(boundaryRoot, canonicalProtected, platform) && isWithinDir(canonicalPath, canonicalProtected, platform)) {
				throw new Error("Protected configuration files cannot be opened in an editor.");
			}
		}
	}

	return {
		canonicalPath,
		canonicalRoot: boundaryRoot,
		isFile: stat.isFile(),
	};
}

export interface OpenInExternalEditorResult {
	readonly editor: ExternalEditorId;
	readonly editorName: string;
	readonly path: string;
	readonly line: number | null;
}

export type ExternalEditorLauncher = (
	executable: string,
	args: readonly string[],
	cwd: string,
) => Promise<void> | void;

async function defaultSpawnEditor(executable: string, args: readonly string[], cwd: string): Promise<void> {
	await new Promise<void>((resolveSpawn, rejectSpawn) => {
		const child = spawn(executable, args, {
			cwd,
			stdio: "ignore",
			detached: true,
			shell: false,
			windowsHide: true,
		});
		let settled = false;
		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			rejectSpawn(err instanceof Error ? err : new Error(String(err)));
		});
		child.once("spawn", () => {
			if (settled) return;
			settled = true;
			child.unref();
			resolveSpawn();
		});
	});
}

export async function openInExternalEditor(options: {
	readonly editor: unknown;
	readonly workspaceRoot: string;
	readonly requestedPath?: string | null;
	readonly line?: unknown;
	readonly protectedRoots?: readonly string[];
	readonly allowSiblingWorktree?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly launcher?: ExternalEditorLauncher;
}): Promise<OpenInExternalEditorResult> {
	if (!isExternalEditorId(options.editor)) {
		throw new Error("Choose a supported editor (VS Code, Cursor, Windsurf, or Zed).");
	}
	let line: number | null = null;
	if (options.line !== undefined && options.line !== null) {
		if (
			typeof options.line !== "number" ||
			!Number.isSafeInteger(options.line) ||
			options.line < 1 ||
			options.line > MAX_EDITOR_LINE
		) {
			throw new Error("Line number must be a positive integer.");
		}
		line = options.line;
	}

	const validated = validateExternalEditorTarget({
		workspaceRoot: options.workspaceRoot,
		requestedPath: options.requestedPath,
		...(options.protectedRoots ? { protectedRoots: options.protectedRoots } : {}),
		...(options.allowSiblingWorktree !== undefined ? { allowSiblingWorktree: options.allowSiblingWorktree } : {}),
		...(options.platform ? { platform: options.platform } : {}),
	});

	const spec = EDITOR_BY_ID[options.editor];
	const executable = findExternalEditorExecutable(options.editor, options.env, options.platform);
	if (!executable) {
		throw new Error(
			`${spec.name} CLI (${spec.command}) was not found. Install the '${spec.command}' command or choose another editor in Settings.`,
		);
	}

	const effectiveLine = validated.isFile ? (line ?? 1) : null;
	const args = buildExternalEditorArgs(options.editor, validated.canonicalPath, {
		isFile: validated.isFile,
		line: effectiveLine,
	});
	const launcher = options.launcher ?? defaultSpawnEditor;
	await launcher(executable, args, validated.canonicalRoot);

	return {
		editor: options.editor,
		editorName: spec.name,
		path: validated.canonicalPath,
		line: effectiveLine,
	};
}
