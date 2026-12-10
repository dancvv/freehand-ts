import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, posix as posixPath, win32 as win32Path } from "node:path";
import { isJsonObject } from "@freehandts/core";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

export interface ResolvedLaunchSpec {
	readonly executable: string;
	readonly prefixArgs: readonly string[];
	readonly envOverrides?: Readonly<Record<string, string>>;
}

export function pathEnvDelimiter(platform: NodeJS.Platform): string {
	return platform === "win32" ? ";" : ":";
}

export function splitPathEnv(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const raw = env["PATH"] ?? env["Path"] ?? "";
	const sep = pathEnvDelimiter(platform);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const part of raw.split(sep)) {
		let trimmed = part.trim();
		if (platform === "win32" && trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
			trimmed = trimmed.slice(1, -1).trim();
		}
		if (!trimmed) continue;
		const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

export function isRegularFileAccessible(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
	try {
		const info = lstatSync(candidate);
		if (info.isDirectory()) return false;
		if (info.isSymbolicLink()) {
			const realInfo = lstatSync(realpathSync(candidate));
			if (!realInfo.isFile()) return false;
		} else if (!info.isFile()) {
			return false;
		}
		accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function isNativeWindowsExecutable(candidate: string): boolean {
	return candidate.toLowerCase().endsWith(".exe");
}

function isWithinCanonicalDir(candidate: string, root: string, platform: NodeJS.Platform): boolean {
	const pathApi = platform === "win32" && /^[a-zA-Z]:|^\\\\/.test(root) ? win32Path : posixPath;
	const normCandidate = pathApi.normalize(candidate);
	const normRoot = pathApi.normalize(root);
	const left = platform === "win32" ? normCandidate.toLowerCase() : normCandidate;
	const right = platform === "win32" ? normRoot.toLowerCase() : normRoot;
	if (left === right) return true;
	const prefix = right.endsWith(pathApi.sep) ? right : right + pathApi.sep;
	return left.startsWith(prefix);
}

export function windowsUserProfileDir(env: NodeJS.ProcessEnv = process.env): string {
	const profile = env["USERPROFILE"]?.trim();
	if (profile) return profile;
	const homeDrive = env["HOMEDRIVE"]?.trim() ?? "";
	const homePath = env["HOMEPATH"]?.trim() ?? "";
	if (homeDrive && homePath) return `${homeDrive}${homePath}`;
	return homedir();
}

export function windowsEnvDirs(env: NodeJS.ProcessEnv = process.env): {
	readonly localAppData: string[];
	readonly appData: string[];
	readonly programFiles: string[];
	readonly userProfile: string;
} {
	const userProfile = windowsUserProfileDir(env);
	const dedupe = (values: readonly (string | undefined)[]): string[] => {
		const out: string[] = [];
		const seen = new Set<string>();
		for (const raw of values) {
			const trimmed = raw?.trim();
			if (!trimmed) continue;
			const key = trimmed.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(trimmed);
		}
		return out;
	};
	return {
		userProfile,
		localAppData: dedupe([env["LOCALAPPDATA"], join(userProfile, "AppData", "Local")]),
		appData: dedupe([env["APPDATA"], join(userProfile, "AppData", "Roaming")]),
		programFiles: dedupe([env["ProgramFiles"], env["PROGRAMFILES"], env["ProgramFiles(x86)"]]),
	};
}

export function findWindowsNodeRuntime(
	env: NodeJS.ProcessEnv = process.env,
	options: {
		readonly execPath?: string;
		readonly isElectron?: boolean;
		readonly platform?: NodeJS.Platform;
	} = {},
): { readonly executable: string; readonly envOverrides?: Readonly<Record<string, string>> } | null {
	const platform = options.platform ?? process.platform;
	const execPath = options.execPath ?? process.execPath;
	const isElectron = options.isElectron ?? Boolean(process.versions["electron"]);

	const searchDirs = splitPathEnv(env, platform);
	const { localAppData, programFiles } = windowsEnvDirs(env);
	const candidates: string[] = [];
	for (const dir of searchDirs) {
		candidates.push(join(dir, "node.exe"));
	}
	if (execPath) {
		try {
			candidates.push(join(dirname(realpathSync(execPath)), "node.exe"));
		} catch {
			candidates.push(join(dirname(execPath), "node.exe"));
		}
	}
	for (const pf of programFiles) {
		candidates.push(join(pf, "nodejs", "node.exe"));
	}
	for (const lad of localAppData) {
		candidates.push(join(lad, "Programs", "nodejs", "node.exe"));
	}

	const seen = new Set<string>();
	for (const candidate of candidates) {
		const key = candidate.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		if (isRegularFileAccessible(candidate, platform)) {
			return { executable: candidate };
		}
	}

	// Fallback: reuse the running host binary when it is standalone Node or packaged Electron (ELECTRON_RUN_AS_NODE=1).
	if (execPath && isRegularFileAccessible(execPath, platform)) {
		if (isElectron) {
			return { executable: execPath, envOverrides: { ELECTRON_RUN_AS_NODE: "1" } };
		}
		return { executable: execPath };
	}

	return null;
}

/**
 * Resolve a verified JS bin entrypoint from an installed npm package directory
 * (`<npmDir>/node_modules/<packageName>/package.json`) without executing `.cmd` shims.
 */
export function resolveInstalledNpmPackageJsBin(options: {
	readonly npmDir: string;
	readonly packageName: string;
	readonly binName: string;
	readonly platform?: NodeJS.Platform;
}): string | null {
	const platform = options.platform ?? process.platform;
	const pkgSegments = options.packageName.split("/").filter(Boolean);
	if (pkgSegments.length === 0) return null;

	const rawPkgDir = join(options.npmDir, "node_modules", ...pkgSegments);
	let canonicalPkgDir: string;
	try {
		canonicalPkgDir = realpathSync(rawPkgDir);
		if (!lstatSync(canonicalPkgDir).isDirectory()) return null;
	} catch {
		return null;
	}

	let rawManifest: unknown;
	try {
		rawManifest = JSON.parse(readFileSync(join(canonicalPkgDir, "package.json"), "utf8"));
	} catch {
		return null;
	}
	if (!isJsonObject(rawManifest)) return null;

	const rawBin = rawManifest["bin"];
	let binRel: string | null = null;
	if (typeof rawBin === "string") {
		binRel = rawBin.trim();
	} else if (isJsonObject(rawBin) && typeof rawBin[options.binName] === "string") {
		binRel = (rawBin[options.binName] as string).trim();
	}
	if (!binRel || CONTROL_CHAR_RE.test(binRel) || isAbsolute(binRel)) return null;
	if (binRel.replace(/\\/gu, "/").split("/").some((part) => part === "..")) return null;

	let canonicalEntry: string;
	try {
		canonicalEntry = realpathSync(join(canonicalPkgDir, binRel));
	} catch {
		return null;
	}
	if (!isWithinCanonicalDir(canonicalEntry, canonicalPkgDir, platform)) return null;
	if (!JS_EXTENSIONS.has(extname(canonicalEntry).toLowerCase())) return null;
	if (!isRegularFileAccessible(canonicalEntry, platform)) return null;
	return canonicalEntry;
}
