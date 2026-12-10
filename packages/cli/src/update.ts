import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix as posixPath } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { CORE_VERSION, isJsonObject, proxyFetch, type JsonObject } from "@freehandts/core";
import {
	compareSemver,
	DEFAULT_NPM_REGISTRY_URL,
	defaultUpdateChannel,
	DESKTOP_RELEASES_API_URL,
	DESKTOP_RELEASES_URL,
	FREEHANDTS_PACKAGE_NAME,
	installerUrl,
	latestRelease,
	parseSemver,
	publishedReleases,
	unsignedInstallReason,
	type PublishedRelease,
	type Semver,
	type UpdateChannel,
} from "@freehandts/host";

export const DEFAULT_REGISTRY_URL = DEFAULT_NPM_REGISTRY_URL;
export const PACKAGE_NAME = FREEHANDTS_PACKAGE_NAME;
export { compareSemver, DESKTOP_RELEASES_URL, parseSemver, type Semver };

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
// npm gives prefer-offline precedence over prefer-online when both are set.
const NPM_REFRESH_ARGS = ["--no-prefer-offline", "--prefer-online"];
const PREVIEW_TAGS = new Set(["preview", "next", "beta", "alpha", "canary"]);
const OPTIONAL_PTY_PACKAGE = "@lydell/node-pty";
const PTY_SUPPORTED_TARGETS = new Set([
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"win32-arm64",
	"win32-x64",
]);

const DIST_TAG_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TARGET_FORBIDDEN_RE = /[/\\:@?#]/;

export type PackageManager = "npm" | "pnpm" | "bun" | "yarn";
export type EphemeralRunner = "npx" | "pnpm-dlx" | "bunx";
export type DesktopPlatform = "darwin-arm64" | "darwin-x64" | "linux-x64" | "win32-x64" | "other";

export type Installation =
	| {
		readonly kind: "global-package";
		readonly manager: PackageManager;
		readonly packageDir: string;
		readonly prefix: string | null;
		readonly omitOptional: boolean;
	}
	| {
		readonly kind: "local-package";
		readonly manager: PackageManager;
		readonly packageDir: string;
		readonly projectDir: string;
	}
	| {
		readonly kind: "ephemeral";
		readonly runner: EphemeralRunner;
		readonly entryPath: string;
	}
	| {
		readonly kind: "desktop";
		readonly appPath: string;
		readonly target: DesktopPlatform;
	}
	| {
		readonly kind: "source";
		readonly repoDir: string;
	}
	| {
		readonly kind: "unknown";
		readonly entryPath: string;
	};

export type UpdateTarget =
	| { readonly kind: "tag"; readonly tag: string }
	| { readonly kind: "version"; readonly version: string };

export type VersionStatus = "up-to-date" | "update-available" | "ahead" | "downgrade" | "unknown";

export interface ParsedUpdateArgs {
	readonly help: boolean;
	readonly check: boolean;
	readonly dryRun: boolean;
	readonly json: boolean;
	readonly force: boolean;
	readonly registry: string | null;
	readonly target: UpdateTarget;
}

export interface UpgradeCommand {
	readonly executable: string;
	readonly args: readonly string[];
	readonly display: string;
	readonly useShell: boolean;
}

export interface UpdateReport {
	readonly currentVersion: string;
	readonly target: string;
	readonly latestVersion: string | null;
	readonly status: VersionStatus;
	readonly registry: string;
	readonly installation: Installation;
	readonly command: readonly string[] | null;
	readonly commandDisplay: string | null;
	readonly updated: boolean;
	readonly dryRun: boolean;
	readonly checkOnly: boolean;
	readonly message: string;
	readonly releaseUrl?: string;
	readonly downloadUrl?: string;
	readonly channel?: UpdateChannel;
}

export interface UpdateFs {
	readonly existsSync: (path: string) => boolean;
	readonly readFileSync: (path: string, encoding: "utf8") => string;
	readonly realpathSync: (path: string) => string;
}

export interface DetectInstallationOptions {
	readonly entryPath: string;
	readonly execPath?: string;
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly isElectron?: boolean;
	readonly fs?: UpdateFs;
}

export interface BuildUpgradeCommandOptions {
	readonly target: UpdateTarget;
	readonly registry: string | null;
	readonly execPath: string;
	readonly platform: NodeJS.Platform;
	readonly env: NodeJS.ProcessEnv;
	readonly fs?: UpdateFs;
}

export type SpawnResult =
	| { readonly kind: "exit"; readonly code: number; readonly signal: NodeJS.Signals | null }
	| { readonly kind: "error"; readonly code: string | undefined; readonly message: string };

export type CommandRunner = (
	command: UpgradeCommand,
	options: {
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly stdout: Writable;
		readonly stderr: Writable;
		readonly redirectStdoutToStderr: boolean;
	},
) => Promise<SpawnResult>;

export interface UpdateCommandIo {
	readonly stdout: Writable;
	readonly stderr: Writable;
	readonly cliEntryPath?: string;
	readonly execPath?: string;
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly currentVersion?: string;
	readonly isElectron?: boolean;
	readonly fs?: UpdateFs;
	readonly fetchImpl?: typeof proxyFetch;
	readonly timeoutMs?: number;
	readonly runCommand?: CommandRunner;
	readonly cwdForInstall?: string;
	readonly releasesApiUrl?: string;
	readonly releasesBaseUrl?: string;
}

export class UpdateArgError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UpdateArgError";
	}
}

interface OwnedPackage {
	readonly name: "freehandts" | "@freehandts/cli";
	readonly dir: string;
	readonly manifest: JsonObject;
}

const DEFAULT_FS: UpdateFs = {
	existsSync: (filePath) => existsSync(filePath),
	readFileSync: (filePath, encoding) => readFileSync(filePath, encoding),
	realpathSync: (filePath) => realpathSync(filePath),
};

function useBackslashes(platform: NodeJS.Platform, referencePath: string): boolean {
	return platform === "win32" && (process.platform === "win32" || referencePath.includes("\\"));
}

function toSlashes(filePath: string): string {
	const replaced = filePath.replaceAll("\\", "/");
	if (replaced.length === 0) return "";
	const isUnc = replaced.startsWith("//") && !replaced.startsWith("///");
	const normalized = isUnc
		? `//${posixPath.normalize(replaced.slice(2)).replace(/^\/+/, "")}`
		: posixPath.normalize(replaced);
	if (normalized === "/" || normalized === "//" || /^[a-zA-Z]:\/$/.test(normalized)) {
		return normalized;
	}
	return normalized.replace(/\/+$/, "");
}

function formatPath(slashPath: string, backslashes: boolean): string {
	return backslashes ? slashPath.replaceAll("/", "\\") : slashPath;
}

function dirnameOf(slashPath: string): string {
	if (slashPath === "" || slashPath === "/" || /^[a-zA-Z]:\/$/.test(slashPath)) {
		return slashPath;
	}
	if (/^[a-zA-Z]:$/.test(slashPath)) {
		return `${slashPath}/`;
	}
	const idx = slashPath.lastIndexOf("/");
	if (idx < 0) return ".";
	if (idx === 0) return "/";
	if (idx === 2 && /^[a-zA-Z]:/.test(slashPath)) {
		return slashPath.slice(0, 3);
	}
	if (idx === 1 && slashPath.startsWith("//")) {
		return "//";
	}
	return slashPath.slice(0, idx);
}

function joinSlash(base: string, ...parts: readonly string[]): string {
	let out = base;
	for (const part of parts) {
		const clean = part.replace(/^\/+|\/+$/g, "");
		if (!clean) continue;
		if (out === "" || out === ".") {
			out = clean;
		} else if (out.endsWith("/")) {
			out = `${out}${clean}`;
		} else {
			out = `${out}/${clean}`;
		}
	}
	return out;
}

function normalizeForCompare(filePath: string, platform: NodeJS.Platform): string {
	const slashed = toSlashes(filePath);
	return platform === "win32" ? slashed.toLowerCase() : slashed;
}

function isSameOrChildPath(candidate: string, parent: string, platform: NodeJS.Platform): boolean {
	const candCmp = normalizeForCompare(candidate, platform);
	const parentCmp = normalizeForCompare(parent, platform);
	if (!parentCmp) return false;
	if (parentCmp.endsWith("/")) return candCmp === parentCmp || candCmp.startsWith(parentCmp);
	return candCmp === parentCmp || candCmp.startsWith(`${parentCmp}/`);
}

function formatUpdateTarget(target: UpdateTarget): string {
	return target.kind === "version" ? target.version : target.tag;
}

export function parseUpdateTarget(raw: string): UpdateTarget {
	if (CONTROL_CHAR_RE.test(raw)) {
		throw new UpdateArgError("Invalid update target: control characters are not allowed.");
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new UpdateArgError("Invalid update target: value cannot be empty.");
	}
	if (trimmed.startsWith("-")) {
		throw new UpdateArgError(`Invalid update target ${JSON.stringify(trimmed)}: cannot start with '-'.`);
	}
	if (/\s/.test(trimmed) || TARGET_FORBIDDEN_RE.test(trimmed) || trimmed.includes("..")) {
		throw new UpdateArgError(`Invalid update target ${JSON.stringify(trimmed)}: contains disallowed characters.`);
	}

	if (/^v?\d/.test(trimmed)) {
		const candidate = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
		if (candidate.includes("+")) {
			throw new UpdateArgError(`Invalid update target ${JSON.stringify(trimmed)}: build metadata ('+') is not supported.`);
		}
		const parsed = parseSemver(candidate);
		if (parsed === null) {
			throw new UpdateArgError(`Invalid semver target ${JSON.stringify(trimmed)}: expected MAJOR.MINOR.PATCH (for example 0.2.0).`);
		}
		return { kind: "version", version: parsed.raw };
	}

	if (!DIST_TAG_RE.test(trimmed)) {
		throw new UpdateArgError(`Invalid dist-tag ${JSON.stringify(trimmed)}: must start with a letter and contain at most 64 [a-zA-Z0-9._-] characters.`);
	}
	return { kind: "tag", tag: trimmed };
}

export function normalizeRegistryUrl(raw: string): string {
	if (/[\r\n\0]/.test(raw) || CONTROL_CHAR_RE.test(raw.trim())) {
		throw new UpdateArgError("Invalid registry URL: control characters are not allowed.");
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new UpdateArgError("Invalid registry URL: value cannot be empty.");
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new UpdateArgError(`Invalid registry URL ${JSON.stringify(trimmed)}: must be a valid http or https URL.`);
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new UpdateArgError(`Invalid registry URL ${JSON.stringify(trimmed)}: protocol must be http: or https:.`);
	}
	const afterScheme = trimmed.slice(parsed.protocol.length + 2);
	const authorityEnd = afterScheme.search(/[/?#]/);
	const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
	if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
		throw new UpdateArgError("Invalid registry URL: embedded credentials are not allowed.");
	}
	if (parsed.search !== "" || parsed.hash !== "") {
		throw new UpdateArgError(`Invalid registry URL ${JSON.stringify(trimmed)}: query strings and fragments are not allowed.`);
	}

	return parsed.href.replace(/\/+$/, "");
}

export function resolveRegistryUrl(explicit: string | null, env: NodeJS.ProcessEnv): string {
	if (explicit !== null) {
		return normalizeRegistryUrl(explicit);
	}
	const freehandEnv = env["FREEHANDTS_NPM_REGISTRY"];
	if (typeof freehandEnv === "string" && freehandEnv.trim().length > 0) {
		return normalizeRegistryUrl(freehandEnv);
	}
	const npmEnv = env["npm_config_registry"];
	if (typeof npmEnv === "string" && npmEnv.trim().length > 0) {
		return normalizeRegistryUrl(npmEnv);
	}
	return DEFAULT_REGISTRY_URL;
}

export function parseUpdateArgs(argv: readonly string[]): ParsedUpdateArgs {
	let help = false;
	let check = false;
	let dryRun = false;
	let json = false;
	let force = false;
	let registry: string | null = null;
	let target: UpdateTarget | null = null;
	let positionalOnly = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		if (!positionalOnly) {
			if (arg === "--") {
				positionalOnly = true;
				continue;
			}
			if (arg === "-h" || arg === "--help") {
				help = true;
				continue;
			}
			if (arg === "--check") {
				check = true;
				continue;
			}
			if (arg === "--dry-run") {
				dryRun = true;
				continue;
			}
			if (arg === "--json") {
				json = true;
				continue;
			}
			if (arg === "--force") {
				force = true;
				continue;
			}
			if (arg === "--registry") {
				const next = argv[i + 1];
				if (next === undefined || next.startsWith("-")) {
					throw new UpdateArgError("--registry requires a URL.");
				}
				registry = normalizeRegistryUrl(next);
				i += 1;
				continue;
			}
			if (arg.startsWith("--registry=")) {
				const value = arg.slice("--registry=".length);
				if (value.trim().length === 0) {
					throw new UpdateArgError("--registry requires a URL.");
				}
				registry = normalizeRegistryUrl(value);
				continue;
			}
			if (arg.startsWith("-")) {
				throw new UpdateArgError(`Unknown option: ${arg}`);
			}
		}

		if (target !== null) {
			throw new UpdateArgError(`Unexpected argument: ${arg}`);
		}
		target = parseUpdateTarget(arg);
	}

	return {
		help,
		check,
		dryRun,
		json,
		force,
		registry,
		target: target ?? { kind: "tag", tag: "latest" },
	};
}

function toDesktopPlatform(platform: NodeJS.Platform, arch: string): DesktopPlatform {
	const key = `${platform}-${arch}`;
	switch (key) {
		case "darwin-arm64":
		case "darwin-x64":
		case "linux-x64":
		case "win32-x64":
			return key;
		default:
			return "other";
	}
}

function detectDesktopAppPath(
	entrySlash: string,
	isElectron: boolean,
	pathExists: (slashPath: string) => boolean,
): string | null {
	const macAppMatch = /^((?:.*\/)?[^/]+\.app)\/contents\/resources\/app(?:\/|$)/i.exec(entrySlash);
	if (isElectron) {
		if (macAppMatch) {
			return macAppMatch[1]!;
		}
		const resourcesMatch = /^(.*)\/resources\/app(?:\/|$)/i.exec(entrySlash);
		if (resourcesMatch) {
			return resourcesMatch[1] || "/";
		}
		return null;
	}

	const macCliMatch = /^((?:.*\/)?[^/]+\.app)\/contents\/resources\/app\/node_modules\/@freehandts\/cli(?:\/|$)/i.exec(entrySlash);
	if (macCliMatch) {
		return macCliMatch[1]!;
	}

	const genericCliMatch = /^(.*)\/resources\/app\/node_modules\/@freehandts\/cli(?:\/|$)/i.exec(entrySlash);
	if (genericCliMatch) {
		const appRoot = genericCliMatch[1] || "/";
		if (
			pathExists(joinSlash(appRoot, "FreeHandTS.exe")) ||
			pathExists(joinSlash(appRoot, "freehandts-desktop")) ||
			pathExists(joinSlash(appRoot, "Info.plist"))
		) {
			return appRoot;
		}
	}
	return null;
}

function detectEphemeralRunner(entryCmp: string): EphemeralRunner | null {
	if (entryCmp.includes("/_npx/")) return "npx";
	if (entryCmp.includes("/pnpm/dlx/") || entryCmp.includes("/pnpm-dlx/") || entryCmp.includes("/pnpm-cache/dlx/")) {
		return "pnpm-dlx";
	}
	if (entryCmp.includes("/bunx-")) return "bunx";
	return null;
}

function detectOmitOptional(
	owned: OwnedPackage,
	platform: NodeJS.Platform,
	arch: string,
	pathExists: (slashPath: string) => boolean,
): boolean {
	const optionalDeps = owned.manifest["optionalDependencies"];
	if (!isJsonObject(optionalDeps) || typeof optionalDeps[OPTIONAL_PTY_PACKAGE] !== "string") {
		return false;
	}
	if (!PTY_SUPPORTED_TARGETS.has(`${platform}-${arch}`)) {
		return false;
	}
	const nestedPty = joinSlash(owned.dir, "node_modules", OPTIONAL_PTY_PACKAGE, "package.json");
	if (pathExists(nestedPty)) return false;
	const parentNodeModules = dirnameOf(owned.dir);
	const siblingPty = joinSlash(parentNodeModules, OPTIONAL_PTY_PACKAGE, "package.json");
	if (pathExists(siblingPty)) return false;
	return true;
}

function inferLocalManager(projectDirSlash: string, pathExists: (slashPath: string) => boolean): PackageManager {
	if (pathExists(joinSlash(projectDirSlash, "pnpm-lock.yaml"))) return "pnpm";
	if (pathExists(joinSlash(projectDirSlash, "bun.lock")) || pathExists(joinSlash(projectDirSlash, "bun.lockb"))) {
		return "bun";
	}
	if (pathExists(joinSlash(projectDirSlash, "yarn.lock"))) return "yarn";
	return "npm";
}

function isBunGlobalPackageDir(packageDirSlash: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
	const pkgCmp = normalizeForCompare(packageDirSlash, platform);
	if (pkgCmp.endsWith("/.bun/install/global/node_modules/freehandts")) {
		return true;
	}
	if (pkgCmp.includes("/.bun/install/global/node_modules/.bun/") && pkgCmp.endsWith("/node_modules/freehandts")) {
		return true;
	}
	const bunInstall = env["BUN_INSTALL"]?.trim();
	if (bunInstall) {
		const bunGlobalNm = joinSlash(toSlashes(bunInstall), "install", "global", "node_modules");
		const bunExact = joinSlash(bunGlobalNm, PACKAGE_NAME);
		if (normalizeForCompare(packageDirSlash, platform) === normalizeForCompare(bunExact, platform)) {
			return true;
		}
		if (
			isSameOrChildPath(packageDirSlash, joinSlash(bunGlobalNm, ".bun"), platform) &&
			pkgCmp.endsWith("/node_modules/freehandts")
		) {
			return true;
		}
	}
	return false;
}

function isPnpmGlobalPackageDir(packageDirSlash: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
	const pkgCmp = normalizeForCompare(packageDirSlash, platform);
	if (pkgCmp.includes("/pnpm/global/")) return true;
	const pnpmHome = env["PNPM_HOME"]?.trim();
	if (pnpmHome) {
		const pnpmGlobal = joinSlash(toSlashes(pnpmHome), "global");
		if (isSameOrChildPath(packageDirSlash, pnpmGlobal, platform)) return true;
	}
	return false;
}

function isYarnGlobalPackageDir(packageDirSlash: string, platform: NodeJS.Platform): boolean {
	const pkgCmp = normalizeForCompare(packageDirSlash, platform);
	return (
		pkgCmp.endsWith("/yarn/global/node_modules/freehandts") ||
		pkgCmp.endsWith("/yarn/data/global/node_modules/freehandts") ||
		pkgCmp.endsWith("/yarn/config/global/node_modules/freehandts")
	);
}

function detectNpmGlobalPrefix(
	packageDirSlash: string,
	platform: NodeJS.Platform,
	execPath: string,
	env: NodeJS.ProcessEnv,
	pathExists: (slashPath: string) => boolean,
): string | null {
	if (platform !== "win32") {
		const suffix = "/lib/node_modules/freehandts";
		if (!packageDirSlash.endsWith(suffix)) return null;
		const prefixSlash = packageDirSlash.slice(0, -suffix.length) || "/";
		if (pathExists(joinSlash(prefixSlash, "lib", "package.json"))) return null;
		return prefixSlash;
	}

	const pkgCmp = normalizeForCompare(packageDirSlash, platform);
	const suffix = "/node_modules/freehandts";
	if (!pkgCmp.endsWith(suffix)) return null;
	const rawPrefix = packageDirSlash.slice(0, -suffix.length);
	const prefixSlash = /^[a-zA-Z]:$/.test(rawPrefix) ? `${rawPrefix}/` : rawPrefix || "/";
	if (pathExists(joinSlash(prefixSlash, "package.json"))) return null;

	const prefixCmp = normalizeForCompare(prefixSlash, platform);
	const candidates: string[] = [];
	const appData = env["APPDATA"]?.trim();
	if (appData) candidates.push(joinSlash(toSlashes(appData), "npm"));
	const npmPrefix = (env["npm_config_prefix"] ?? env["NPM_CONFIG_PREFIX"])?.trim();
	if (npmPrefix) candidates.push(toSlashes(npmPrefix));
	const envPrefix = env["PREFIX"]?.trim();
	if (envPrefix) candidates.push(toSlashes(envPrefix));
	if (execPath.trim().length > 0) candidates.push(dirnameOf(toSlashes(execPath)));

	const matchesKnownPrefix = candidates.some((c) => normalizeForCompare(c, platform) === prefixCmp);
	if (
		matchesKnownPrefix ||
		pathExists(joinSlash(prefixSlash, "fht.cmd")) ||
		pathExists(joinSlash(prefixSlash, "freehandts.cmd"))
	) {
		return prefixSlash;
	}
	return null;
}

function detectLocalProjectDir(
	packageDirSlash: string,
	platform: NodeJS.Platform,
	pathExists: (slashPath: string) => boolean,
): string | null {
	const pkgCmp = normalizeForCompare(packageDirSlash, platform);
	const endSuffix = "/node_modules/freehandts";
	if (!pkgCmp.endsWith(endSuffix)) return null;

	const pnpmMarker = "/node_modules/.pnpm/";
	const pnpmIdx = pkgCmp.lastIndexOf(pnpmMarker);
	if (pnpmIdx >= 0) {
		const rawProject = packageDirSlash.slice(0, pnpmIdx);
		const projectDir = /^[a-zA-Z]:$/.test(rawProject) ? `${rawProject}/` : rawProject || "/";
		if (pathExists(joinSlash(projectDir, "package.json"))) {
			return projectDir;
		}
	}

	const rawProject = packageDirSlash.slice(0, -endSuffix.length);
	const projectDir = /^[a-zA-Z]:$/.test(rawProject) ? `${rawProject}/` : rawProject || "/";
	if (pathExists(joinSlash(projectDir, "package.json"))) {
		return projectDir;
	}
	return null;
}

export function detectInstallation(opts: DetectInstallationOptions): Installation {
	const platform = opts.platform ?? process.platform;
	const arch = opts.arch ?? process.arch;
	const execPath = opts.execPath ?? process.execPath;
	const env = opts.env ?? process.env;
	const fs = opts.fs ?? DEFAULT_FS;
	const isElectron = opts.isElectron ?? Boolean(process.versions["electron"] || env["ELECTRON_RUN_AS_NODE"] === "1");

	if (opts.entryPath.trim().length === 0) {
		return { kind: "unknown", entryPath: opts.entryPath };
	}

	let resolvedEntry = opts.entryPath;
	try {
		resolvedEntry = fs.realpathSync(opts.entryPath);
	} catch {
		resolvedEntry = opts.entryPath;
	}

	const backslashes = useBackslashes(platform, resolvedEntry) || useBackslashes(platform, opts.entryPath);
	const entrySlash = toSlashes(resolvedEntry);
	const toOut = (slashPath: string) => formatPath(slashPath, backslashes);
	const pathExists = (slashPath: string): boolean => {
		try {
			return fs.existsSync(formatPath(slashPath, backslashes));
		} catch {
			return false;
		}
	};
	const readPackageJson = (dirSlash: string): JsonObject | null => {
		const manifestPath = joinSlash(dirSlash, "package.json");
		if (!pathExists(manifestPath)) return null;
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(formatPath(manifestPath, backslashes), "utf8"));
			return isJsonObject(parsed) ? parsed : null;
		} catch {
			return null;
		}
	};

	let owned: OwnedPackage | null = null;
	let cursor = dirnameOf(entrySlash);
	while (cursor.length > 0 && cursor !== ".") {
		const manifest = readPackageJson(cursor);
		if (manifest && (manifest["name"] === "freehandts" || manifest["name"] === "@freehandts/cli")) {
			owned = { name: manifest["name"], dir: cursor, manifest };
			break;
		}
		const parent = dirnameOf(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}

	const desktopApp = detectDesktopAppPath(entrySlash, isElectron, pathExists);
	if (desktopApp !== null) {
		return {
			kind: "desktop",
			appPath: toOut(desktopApp),
			target: toDesktopPlatform(platform, arch),
		};
	}

	if (owned !== null && owned.name === "@freehandts/cli") {
		const dirCmp = normalizeForCompare(owned.dir, platform);
		if (dirCmp.endsWith("/packages/cli")) {
			const repoDir = dirnameOf(dirnameOf(owned.dir));
			const repoManifest = readPackageJson(repoDir);
			if (repoManifest && (repoManifest["name"] === "freehandts" || Array.isArray(repoManifest["workspaces"]))) {
				return { kind: "source", repoDir: toOut(repoDir) };
			}
		}
	}

	const ephemeral = detectEphemeralRunner(normalizeForCompare(entrySlash, platform));
	if (ephemeral !== null) {
		return { kind: "ephemeral", runner: ephemeral, entryPath: toOut(entrySlash) };
	}

	if (owned !== null && owned.name === "freehandts") {
		if (isBunGlobalPackageDir(owned.dir, platform, env)) {
			return {
				kind: "global-package",
				manager: "bun",
				packageDir: toOut(owned.dir),
				prefix: null,
				omitOptional: detectOmitOptional(owned, platform, arch, pathExists),
			};
		}

		if (isPnpmGlobalPackageDir(owned.dir, platform, env)) {
			return {
				kind: "global-package",
				manager: "pnpm",
				packageDir: toOut(owned.dir),
				prefix: null,
				omitOptional: detectOmitOptional(owned, platform, arch, pathExists),
			};
		}

		if (isYarnGlobalPackageDir(owned.dir, platform)) {
			return {
				kind: "global-package",
				manager: "yarn",
				packageDir: toOut(owned.dir),
				prefix: null,
				omitOptional: detectOmitOptional(owned, platform, arch, pathExists),
			};
		}

		const npmPrefix = detectNpmGlobalPrefix(owned.dir, platform, execPath, env, pathExists);
		if (npmPrefix !== null) {
			return {
				kind: "global-package",
				manager: "npm",
				packageDir: toOut(owned.dir),
				prefix: toOut(npmPrefix),
				omitOptional: detectOmitOptional(owned, platform, arch, pathExists),
			};
		}

		const projectDir = detectLocalProjectDir(owned.dir, platform, pathExists);
		if (projectDir !== null) {
			return {
				kind: "local-package",
				manager: inferLocalManager(projectDir, pathExists),
				packageDir: toOut(owned.dir),
				projectDir: toOut(projectDir),
			};
		}
	}

	return { kind: "unknown", entryPath: toOut(entrySlash) };
}

function quoteArg(token: string, platform: NodeJS.Platform): string {
	if (token.length === 0) return '""';
	if (platform === "win32") {
		if (!/[\s"&|<>^()]/.test(token)) return token;
		const escaped = token
			.replace(/(\\*)"/g, '$1$1\\"')
			.replace(/(\\+)$/, "$1$1");
		return `"${escaped}"`;
	}
	if (!/[\s"'\\$`&|<>()?*[\]{};!~]/.test(token)) return token;
	if (!token.includes("'")) return `'${token}'`;
	return `"${token
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("$", "\\$")
		.replaceAll("`", "\\`")}"`;
}

function formatCommandDisplay(executable: string, args: readonly string[], platform: NodeJS.Platform): string {
	return [executable, ...args].map((part) => quoteArg(part, platform)).join(" ");
}

export function buildUpgradeCommand(
	install: Extract<Installation, { kind: "global-package" }>,
	opts: BuildUpgradeCommandOptions,
): UpgradeCommand {
	const fs = opts.fs ?? DEFAULT_FS;
	const spec = `${PACKAGE_NAME}@${formatUpdateTarget(opts.target)}`;
	const registryArgs = opts.registry !== null ? ["--registry", opts.registry] : [];
	const backslashes = useBackslashes(opts.platform, opts.execPath) || useBackslashes(opts.platform, install.packageDir);
	const nodeDirSlash = dirnameOf(toSlashes(opts.execPath));
	const exists = (slashPath: string): boolean => {
		try {
			return fs.existsSync(formatPath(slashPath, backslashes));
		} catch {
			return false;
		}
	};

	switch (install.manager) {
		case "npm": {
			const npmArgs = [
				"install",
				"-g",
				...NPM_REFRESH_ARGS,
				...(install.prefix !== null ? ["--prefix", install.prefix] : []),
				...(install.omitOptional ? ["--omit=optional"] : []),
				...registryArgs,
				spec,
			];
			if (opts.platform === "win32") {
				const npmCliSlash = joinSlash(nodeDirSlash, "node_modules", "npm", "bin", "npm-cli.js");
				if (exists(npmCliSlash)) {
					// Run npm-cli.js via node.exe on Windows to avoid cmd.exe quoting issues and CVE-2024-27980.
					return {
						executable: opts.execPath,
						args: [formatPath(npmCliSlash, backslashes), ...npmArgs],
						display: formatCommandDisplay("npm", npmArgs, opts.platform),
						useShell: false,
					};
				}
				return {
					executable: "npm.cmd",
					args: npmArgs,
					display: formatCommandDisplay("npm", npmArgs, opts.platform),
					useShell: true,
				};
			}

			const siblingNpm = joinSlash(nodeDirSlash, "npm");
			const prefixNpm = install.prefix !== null ? joinSlash(toSlashes(install.prefix), "bin", "npm") : null;
			const executable = exists(siblingNpm)
				? siblingNpm
				: prefixNpm !== null && exists(prefixNpm)
					? prefixNpm
					: "npm";
			return {
				executable,
				args: npmArgs,
				display: formatCommandDisplay(executable, npmArgs, opts.platform),
				useShell: false,
			};
		}
		case "pnpm": {
			const args = [
				"add",
				"-g",
				...(install.omitOptional ? ["--no-optional"] : []),
				...registryArgs,
				spec,
			];
			const executable = opts.platform === "win32" ? "pnpm.cmd" : "pnpm";
			return {
				executable,
				args,
				display: formatCommandDisplay(executable, args, opts.platform),
				useShell: opts.platform === "win32",
			};
		}
		case "bun": {
			const args = [
				"add",
				"-g",
				...(install.omitOptional ? ["--omit=optional"] : []),
				...registryArgs,
				spec,
			];
			const executable = opts.platform === "win32" ? "bun.exe" : "bun";
			return {
				executable,
				args,
				display: formatCommandDisplay(executable, args, opts.platform),
				useShell: false,
			};
		}
		case "yarn": {
			const args = [
				"global",
				"add",
				...(install.omitOptional ? ["--ignore-optional"] : []),
				...registryArgs,
				spec,
			];
			const executable = opts.platform === "win32" ? "yarn.cmd" : "yarn";
			return {
				executable,
				args,
				display: formatCommandDisplay(executable, args, opts.platform),
				useShell: opts.platform === "win32",
			};
		}
		default: {
			const _exhaustive: never = install.manager;
			return _exhaustive;
		}
	}
}

export function classifyVersionStatus(
	currentVersion: string,
	resolvedVersion: string,
	target: UpdateTarget,
): VersionStatus {
	const cur = parseSemver(currentVersion);
	const res = parseSemver(resolvedVersion);
	if (cur === null || res === null) return "unknown";
	const cmp = compareSemver(cur, res);
	if (cmp === 0) return "up-to-date";
	if (cmp < 0) return "update-available";
	return target.kind === "version" ? "downgrade" : "ahead";
}

function formatErrorMessage(err: unknown): string {
	if (err instanceof Error) {
		if (err.name === "TimeoutError") {
			return err.message || "request timed out";
		}
		return err.message;
	}
	return String(err);
}

export async function fetchRegistryVersion(
	registry: string,
	target: UpdateTarget,
	fetchImpl: typeof proxyFetch = proxyFetch,
	timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<string> {
	const normalizedRegistry = normalizeRegistryUrl(registry);
	const targetStr = formatUpdateTarget(target);
	const url = `${normalizedRegistry}/${PACKAGE_NAME}/${encodeURIComponent(targetStr)}`;

	let response: Response;
	try {
		response = await fetchImpl(url, {
			method: "GET",
			headers: {
				accept: "application/vnd.npm.install-v1+json, application/json",
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		if (err instanceof Error && err.name === "TimeoutError") {
			throw new Error(`Registry request timed out after ${timeoutMs}ms (${url})`);
		}
		throw new Error(`Registry request failed: ${formatErrorMessage(err)}`);
	}

	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		if (response.status === 404) {
			throw new Error(`HTTP 404: ${PACKAGE_NAME}@${targetStr} was not found at ${normalizedRegistry}`);
		}
		const statusLabel = response.statusText ? `${response.status} ${response.statusText}` : `${response.status}`;
		throw new Error(`HTTP ${statusLabel} from ${normalizedRegistry} for ${PACKAGE_NAME}@${targetStr}`);
	}

	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new Error(`Invalid JSON response from ${normalizedRegistry} for ${PACKAGE_NAME}@${targetStr}`);
	}

	if (!isJsonObject(body) || typeof body["version"] !== "string" || parseSemver(body["version"]) === null) {
		throw new Error(`Registry response for ${PACKAGE_NAME}@${targetStr} is missing a valid semver version`);
	}
	return body["version"];
}

const defaultRunCommand: CommandRunner = (command, options) => {
	return new Promise((resolvePromise) => {
		const inheritAll =
			!options.redirectStdoutToStderr &&
			options.stdout === process.stdout &&
			options.stderr === process.stderr;
		const inheritStderr = options.stderr === process.stderr;
		const stdio: ["ignore", "inherit" | "pipe", "inherit" | "pipe"] = inheritAll
			? ["ignore", "inherit", "inherit"]
			: ["ignore", "pipe", inheritStderr ? "inherit" : "pipe"];

		if (command.useShell) {
			for (const part of [command.executable, ...command.args]) {
				if (CONTROL_CHAR_RE.test(part)) {
					resolvePromise({ kind: "error", code: "EINVAL", message: "Control characters are not allowed in shell command arguments." });
					return;
				}
			}
		}

		const child = command.useShell
			? spawn(formatCommandDisplay(command.executable, command.args, process.platform), {
				cwd: options.cwd,
				env: options.env,
				shell: true,
				stdio,
			})
			: spawn(command.executable, [...command.args], {
				cwd: options.cwd,
				env: options.env,
				shell: false,
				stdio,
			});

		if (child.stdout) {
			const target = options.redirectStdoutToStderr ? options.stderr : options.stdout;
			child.stdout.on("data", (chunk: Buffer | string) => {
				target.write(chunk);
			});
		}
		if (child.stderr) {
			child.stderr.on("data", (chunk: Buffer | string) => {
				options.stderr.write(chunk);
			});
		}

		let settled = false;
		child.once("error", (err: NodeJS.ErrnoException) => {
			if (settled) return;
			settled = true;
			resolvePromise({ kind: "error", code: err.code, message: err.message });
		});
		child.once("close", (code, signal) => {
			if (settled) return;
			settled = true;
			resolvePromise({ kind: "exit", code: code ?? 1, signal });
		});
	});
};

function printUpdateHelp(out: Writable): void {
	out.write(
		[
			`freehandts update (${CORE_VERSION})`,
			"",
			"Usage:",
			"  fht update [target] [options]",
			"",
			"Arguments:",
			"  target                   Dist-tag (default: latest) or exact semver version (for example 0.2.0)",
			"",
			"Options:",
			"  --check                  Check latest version (npm registry, or GitHub Releases for desktop installs) without installing",
			"  --dry-run                Show planned upgrade command without installing",
			"  --json                   Write a single JSON report object to stdout",
			"  --force                  Reinstall even when up to date, ahead, or registry lookup fails",
			"  --registry <URL>         Override npm registry URL (env: FREEHANDTS_NPM_REGISTRY, npm_config_registry)",
			"  -h, --help               Show this help",
			"",
			"Exit codes:",
			"  0  Updated, already up to date, check/dry-run completed, or manual upgrade guidance printed",
			"  1  Version lookup failed or package manager command failed",
			"  2  Invalid arguments or registry URL",
			"",
		].join("\n"),
	);
}

function resolveDesktopChannel(target: UpdateTarget, currentVersion: string): UpdateChannel {
	if (defaultUpdateChannel(currentVersion) === "preview") return "preview";
	if (target.kind === "version") {
		const parsed = parseSemver(target.version);
		return parsed !== null && parsed.prerelease.length > 0 ? "preview" : "stable";
	}
	return PREVIEW_TAGS.has(target.tag.toLowerCase()) ? "preview" : "stable";
}

async function runDesktopReleaseUpdate(params: {
	readonly io: UpdateCommandIo;
	readonly args: ParsedUpdateArgs;
	readonly installation: Extract<Installation, { kind: "desktop" }>;
	readonly currentVersion: string;
	readonly targetStr: string;
	readonly registry: string;
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	readonly effectiveFetch: typeof proxyFetch;
}): Promise<number> {
	const { io, args, installation, currentVersion, targetStr, registry, platform, arch, effectiveFetch } = params;
	const releasesBase = (io.releasesBaseUrl ?? DESKTOP_RELEASES_URL).replace(/\/+$/, "");
	const releasesApi = (io.releasesApiUrl ?? DESKTOP_RELEASES_API_URL).replace(/\/+$/, "");
	const channel = resolveDesktopChannel(args.target, currentVersion);
	const reason = unsignedInstallReason(platform);

	let releases: readonly PublishedRelease[] = [];
	let lookupError: string | null = null;
	try {
		const discoveryChannel: UpdateChannel = args.target.kind === "version" ? "preview" : channel;
		releases = await publishedReleases(discoveryChannel, {
			fetchImpl: effectiveFetch,
			...(io.timeoutMs !== undefined ? { timeoutMs: io.timeoutMs } : {}),
			apiBase: releasesApi,
		});
	} catch (err) {
		lookupError = formatErrorMessage(err).replace(/\.+$/, "");
	}

	let selected: PublishedRelease | null = null;
	let selectedStatus: VersionStatus = "up-to-date";
	let selectedVersion: string | null = null;
	if (lookupError === null) {
		if (args.target.kind === "version") {
			const expectedTag = `v${args.target.version}`;
			const match = releases.find((item) => !item.draft && item.tag_name === expectedTag) ?? null;
			if (match === null) {
				lookupError = `Release ${expectedTag} was not found at ${releasesBase}`;
			} else {
				selected = match;
				selectedVersion = args.target.version;
				selectedStatus = classifyVersionStatus(currentVersion, selectedVersion, args.target);
			}
		} else {
			try {
				selected = latestRelease(releases, currentVersion, channel);
			} catch (err) {
				lookupError = formatErrorMessage(err).replace(/\.+$/, "");
			}
			if (lookupError === null && selected !== null) {
				selectedVersion = selected.tag_name.slice(1);
				selectedStatus = "update-available";
			}
		}
	}

	if (lookupError !== null) {
		if (args.check) {
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion: null,
				status: "unknown",
				registry,
				installation,
				command: null,
				commandDisplay: null,
				updated: false,
				dryRun: args.dryRun,
				checkOnly: true,
				message: `Failed to check GitHub Releases (${releasesBase}) on the ${channel} channel: ${lookupError}`,
				releaseUrl: releasesBase,
				channel,
			};
			emitReport(io, report, args.json, true);
			return 1;
		}
		if (args.dryRun && !args.json) {
			io.stderr.write(`Warning: release lookup failed (${lookupError}).\n`);
		}
		const report: UpdateReport = {
			currentVersion,
			target: targetStr,
			latestVersion: null,
			status: "unknown",
			registry,
			installation,
			command: null,
			commandDisplay: null,
			updated: false,
			dryRun: args.dryRun,
			checkOnly: false,
			message: [
				`Current version: ${currentVersion} (release lookup failed: ${lookupError}).`,
				`Desktop app installation detected at ${installation.appPath}.`,
				reason,
				`Download the latest release from: ${releasesBase}`,
			].join("\n"),
			releaseUrl: releasesBase,
			channel,
		};
		emitReport(io, report, args.json);
		return 0;
	}

	if (selected === null || selectedVersion === null) {
		const report: UpdateReport = {
			currentVersion,
			target: targetStr,
			latestVersion: currentVersion,
			status: "up-to-date",
			registry,
			installation,
			command: null,
			commandDisplay: null,
			updated: false,
			dryRun: args.dryRun,
			checkOnly: args.check,
			message: `FreeHandTS ${currentVersion} is up to date on the ${channel} channel (${releasesBase}).`,
			releaseUrl: releasesBase,
			channel,
		};
		emitReport(io, report, args.json);
		return 0;
	}

	const tagUrl = `${releasesBase}/tag/${selected.tag_name}`;
	if (selectedStatus === "up-to-date" && !args.force) {
		const report: UpdateReport = {
			currentVersion,
			target: targetStr,
			latestVersion: selectedVersion,
			status: "up-to-date",
			registry,
			installation,
			command: null,
			commandDisplay: null,
			updated: false,
			dryRun: args.dryRun,
			checkOnly: args.check,
			message: `FreeHandTS ${currentVersion} is up to date on the ${channel} channel (${tagUrl}).`,
			releaseUrl: tagUrl,
			channel,
		};
		emitReport(io, report, args.json);
		return 0;
	}

	const verifiedDownload = installerUrl(selected, platform, arch, releasesBase);
	const lead =
		selectedStatus === "downgrade"
			? `Target ${selectedVersion} is older than installed version ${currentVersion}.`
			: selectedStatus === "up-to-date"
				? `FreeHandTS ${currentVersion} matches release ${selected.tag_name}.`
				: `Update available: ${currentVersion} -> ${selectedVersion} (${channel} channel).`;
	const lines = [
		lead,
		`Desktop app installation detected at ${installation.appPath}.`,
		reason,
		verifiedDownload !== null
			? `Download verified installer: ${verifiedDownload}`
			: `No matching installer was found for ${platform}-${arch}. Open the release page: ${tagUrl}`,
		...(verifiedDownload !== null ? [`Release page: ${tagUrl}`] : []),
	];
	const report: UpdateReport = {
		currentVersion,
		target: targetStr,
		latestVersion: selectedVersion,
		status: selectedStatus,
		registry,
		installation,
		command: null,
		commandDisplay: null,
		updated: false,
		dryRun: args.dryRun,
		checkOnly: args.check,
		message: lines.join("\n"),
		releaseUrl: tagUrl,
		...(verifiedDownload !== null ? { downloadUrl: verifiedDownload } : {}),
		channel,
	};
	emitReport(io, report, args.json);
	return 0;
}

function summarizeVersionLine(
	currentVersion: string,
	targetStr: string,
	latestVersion: string | null,
	status: VersionStatus,
	lookupError: string | null,
): string {
	if (latestVersion === null) {
		return `Current version: ${currentVersion} (registry lookup failed: ${lookupError ?? "unknown error"}).`;
	}
	switch (status) {
		case "up-to-date":
			return `freehandts ${currentVersion} is up to date (${targetStr}: ${latestVersion}).`;
		case "update-available":
			return `Update available: ${currentVersion} -> ${latestVersion} (${targetStr}).`;
		case "ahead":
			return `Installed version ${currentVersion} is ahead of ${targetStr} (${latestVersion}).`;
		case "downgrade":
			return `Target ${targetStr} (${latestVersion}) is older than installed version ${currentVersion}.`;
		case "unknown":
			return `Current version: ${currentVersion}; resolved ${targetStr}: ${latestVersion}.`;
	}
}

function emitReport(io: Pick<UpdateCommandIo, "stdout" | "stderr">, report: UpdateReport, asJson: boolean, toStderr = false): void {
	if (asJson) {
		io.stdout.write(`${JSON.stringify(report)}\n`);
		return;
	}
	const stream = toStderr ? io.stderr : io.stdout;
	stream.write(`${report.message}\n`);
}

function buildNonGlobalReport(params: {
	readonly installation: Exclude<Installation, { kind: "global-package" }>;
	readonly currentVersion: string;
	readonly targetStr: string;
	readonly latestVersion: string | null;
	readonly status: VersionStatus;
	readonly registry: string;
	readonly commandRegistry: string | null;
	readonly platform: NodeJS.Platform;
	readonly dryRun: boolean;
	readonly checkOnly: boolean;
	readonly lookupError: string | null;
	readonly releasesBaseUrl?: string;
}): UpdateReport {
	const {
		installation,
		currentVersion,
		targetStr,
		latestVersion,
		status,
		registry,
		commandRegistry,
		platform,
		dryRun,
		checkOnly,
		lookupError,
	} = params;
	const spec = `${PACKAGE_NAME}@${targetStr}`;
	const registryArgs = commandRegistry !== null ? ["--registry", commandRegistry] : [];
	const versionLine = summarizeVersionLine(currentVersion, targetStr, latestVersion, status, lookupError);

	switch (installation.kind) {
		case "desktop": {
			const releaseUrl = (params.releasesBaseUrl ?? DESKTOP_RELEASES_URL).replace(/\/+$/, "");
			const lines = [
				versionLine,
				`Desktop app installation detected at ${installation.appPath}.`,
				unsignedInstallReason(platform),
				`Download the latest release from: ${releaseUrl}`,
			];
			return {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: null,
				commandDisplay: null,
				updated: false,
				dryRun,
				checkOnly,
				message: lines.join("\n"),
				releaseUrl,
			};
		}
		case "source": {
			const display = "git pull && npm run build";
			const lines = [
				versionLine,
				`Source checkout detected at ${installation.repoDir}.`,
				`Update from the repository root: ${display}`,
			];
			return {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: null,
				commandDisplay: display,
				updated: false,
				dryRun,
				checkOnly,
				message: lines.join("\n"),
			};
		}
		case "local-package": {
			const localArgv: readonly string[] =
				installation.manager === "npm"
					? ["npm", "install", ...NPM_REFRESH_ARGS, ...registryArgs, spec]
					: [installation.manager, "add", ...registryArgs, spec];
			const display = formatCommandDisplay(localArgv[0]!, localArgv.slice(1), platform);
			const lines = [
				versionLine,
				`Local project installation detected in ${installation.projectDir}.`,
				"Local project dependencies are not modified automatically.",
				`Update in that project: ${display}`,
			];
			return {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: localArgv,
				commandDisplay: display,
				updated: false,
				dryRun,
				checkOnly,
				message: lines.join("\n"),
			};
		}
		case "ephemeral": {
			const rerunArgv: readonly string[] =
				installation.runner === "npx"
					? ["npx", "-y", ...NPM_REFRESH_ARGS, ...registryArgs, spec]
					: installation.runner === "pnpm-dlx"
						? ["pnpm", "dlx", spec]
						: ["bunx", spec];
			const rerunDisplay = formatCommandDisplay(rerunArgv[0]!, rerunArgv.slice(1), platform);
			const globalInstall = formatCommandDisplay("npm", ["install", "-g", ...NPM_REFRESH_ARGS, ...registryArgs, PACKAGE_NAME], platform);
			const lines = [
				versionLine,
				`Ephemeral runner (${installation.runner}) detected at ${installation.entryPath}.`,
				`Re-run with: ${rerunDisplay}`,
				`Or install globally: ${globalInstall}`,
			];
			return {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: rerunArgv,
				commandDisplay: rerunDisplay,
				updated: false,
				dryRun,
				checkOnly,
				message: lines.join("\n"),
			};
		}
		case "unknown": {
			const installArgv: readonly string[] = ["npm", "install", "-g", ...NPM_REFRESH_ARGS, ...registryArgs, spec];
			const display = formatCommandDisplay("npm", installArgv.slice(1), platform);
			const lines = [
				versionLine,
				`Could not determine installation method for ${installation.entryPath}.`,
				`To install or upgrade globally with npm: ${display}`,
			];
			return {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: installArgv,
				commandDisplay: display,
				updated: false,
				dryRun,
				checkOnly,
				message: lines.join("\n"),
			};
		}
		default: {
			const _exhaustive: never = installation;
			return _exhaustive;
		}
	}
}

export async function runUpdateCommand(subArgs: readonly string[], io: UpdateCommandIo): Promise<number> {
	let args: ParsedUpdateArgs;
	try {
		args = parseUpdateArgs(subArgs);
	} catch (err) {
		io.stderr.write(`${formatErrorMessage(err)}\nRun \`fht update --help\` for usage.\n`);
		return 2;
	}

	if (args.help) {
		printUpdateHelp(io.stdout);
		return 0;
	}

	const env = io.env ?? process.env;
	let registry: string;
	try {
		registry = resolveRegistryUrl(args.registry, env);
	} catch (err) {
		io.stderr.write(`${formatErrorMessage(err)}\n`);
		return 2;
	}

	const platform = io.platform ?? process.platform;
	const arch = io.arch ?? process.arch;
	const execPath = io.execPath ?? process.execPath;
	const fsAdapter = io.fs ?? DEFAULT_FS;
	const currentVersion = io.currentVersion ?? CORE_VERSION;
	const entryPath = io.cliEntryPath ?? process.argv[1] ?? fileURLToPath(import.meta.url);
	const targetStr = formatUpdateTarget(args.target);
	const commandRegistry = args.registry !== null || registry !== DEFAULT_REGISTRY_URL ? registry : null;

	const installation = detectInstallation({
		entryPath,
		execPath,
		platform,
		arch,
		env,
		isElectron: io.isElectron,
		fs: fsAdapter,
	});

	const effectiveFetch: typeof proxyFetch =
		io.fetchImpl ?? (io.env ? (input, init) => proxyFetch(input, init, { env: io.env }) : proxyFetch);

	if (installation.kind === "desktop" && args.registry === null) {
		return await runDesktopReleaseUpdate({
			io,
			args,
			installation,
			currentVersion,
			targetStr,
			registry,
			platform,
			arch,
			effectiveFetch,
		});
	}

	let latestVersion: string | null = null;
	let lookupError: string | null = null;
	try {
		latestVersion = await fetchRegistryVersion(registry, args.target, effectiveFetch, io.timeoutMs);
	} catch (err) {
		lookupError = formatErrorMessage(err).replace(/^Registry request failed:\s*/i, "").replace(/\.+$/, "");
	}

	const status: VersionStatus =
		latestVersion !== null ? classifyVersionStatus(currentVersion, latestVersion, args.target) : "unknown";

	if (installation.kind !== "global-package") {
		if (args.check && lookupError !== null) {
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion: null,
				status: "unknown",
				registry,
				installation,
				command: null,
				commandDisplay: null,
				updated: false,
				dryRun: args.dryRun,
				checkOnly: true,
				message: `Failed to check ${registry} for ${PACKAGE_NAME}@${targetStr}: ${lookupError}`,
				...(installation.kind === "desktop" ? { releaseUrl: DESKTOP_RELEASES_URL } : {}),
			};
			emitReport(io, report, args.json, true);
			return 1;
		}
		if (args.dryRun && lookupError !== null && !args.json) {
			io.stderr.write(`Warning: registry lookup failed (${lookupError}).\n`);
		}
		const report = buildNonGlobalReport({
			installation,
			currentVersion,
			targetStr,
			latestVersion,
			status,
			registry,
			commandRegistry,
			platform,
			dryRun: args.dryRun,
			checkOnly: args.check,
			lookupError,
			...(io.releasesBaseUrl !== undefined ? { releasesBaseUrl: io.releasesBaseUrl } : {}),
		});
		emitReport(io, report, args.json);
		return 0;
	}

	const upgradeCmd = buildUpgradeCommand(installation, {
		target: installation.manager === "npm" && args.target.kind === "tag" && latestVersion !== null
			? { kind: "version", version: latestVersion }
			: args.target,
		registry: commandRegistry,
		execPath,
		platform,
		env,
		fs: fsAdapter,
	});
	const cmdArgv: readonly string[] = [upgradeCmd.executable, ...upgradeCmd.args];

	if (lookupError !== null) {
		if (args.check) {
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion: null,
				status: "unknown",
				registry,
				installation,
				command: cmdArgv,
				commandDisplay: upgradeCmd.display,
				updated: false,
				dryRun: args.dryRun,
				checkOnly: true,
				message: `Failed to check ${registry} for ${PACKAGE_NAME}@${targetStr}: ${lookupError}`,
			};
			emitReport(io, report, args.json, true);
			return 1;
		}
		if (args.dryRun) {
			if (!args.json) {
				io.stderr.write(`Warning: registry lookup failed (${lookupError}).\n`);
			}
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion: null,
				status: "unknown",
				registry,
				installation,
				command: cmdArgv,
				commandDisplay: upgradeCmd.display,
				updated: false,
				dryRun: true,
				checkOnly: false,
				message: [
					`Current version: ${currentVersion} (registry lookup failed: ${lookupError}).`,
					`Would run: ${upgradeCmd.display}`,
				].join("\n"),
			};
			emitReport(io, report, args.json);
			return 0;
		}
		if (!args.force) {
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion: null,
				status: "unknown",
				registry,
				installation,
				command: cmdArgv,
				commandDisplay: upgradeCmd.display,
				updated: false,
				dryRun: false,
				checkOnly: false,
				message: `Failed to check ${registry} for ${PACKAGE_NAME}@${targetStr}: ${lookupError}. Pass --force to install anyway, or --registry <url> to use another registry.`,
			};
			emitReport(io, report, args.json, true);
			return 1;
		}
		if (!args.json) {
			io.stderr.write(`Warning: registry lookup failed (${lookupError}); continuing because --force was passed.\n`);
		}
	} else {
		if (args.check) {
			const versionLine = summarizeVersionLine(currentVersion, targetStr, latestVersion, status, null);
			const hint =
				status === "update-available" || status === "downgrade"
					? `\nRun \`fht update${targetStr === "latest" ? "" : ` ${targetStr}`}\` or \`${upgradeCmd.display}\`.`
					: "";
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: cmdArgv,
				commandDisplay: upgradeCmd.display,
				updated: false,
				dryRun: args.dryRun,
				checkOnly: true,
				message: `${versionLine}${hint}`,
			};
			emitReport(io, report, args.json);
			return 0;
		}
		if (args.dryRun) {
			const versionLine = summarizeVersionLine(currentVersion, targetStr, latestVersion, status, null);
			const actionLine =
				!args.force && (status === "up-to-date" || status === "ahead")
					? `No changes needed (pass --force to run: ${upgradeCmd.display}).`
					: `Would run: ${upgradeCmd.display}`;
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: cmdArgv,
				commandDisplay: upgradeCmd.display,
				updated: false,
				dryRun: true,
				checkOnly: false,
				message: `${versionLine}\n${actionLine}`,
			};
			emitReport(io, report, args.json);
			return 0;
		}
		if (!args.force && (status === "up-to-date" || status === "ahead")) {
			const message =
				status === "up-to-date"
					? `Already up to date (freehandts ${currentVersion}).`
					: `Installed version ${currentVersion} is ahead of ${latestVersion}; pass --force to reinstall.`;
			const report: UpdateReport = {
				currentVersion,
				target: targetStr,
				latestVersion,
				status,
				registry,
				installation,
				command: null,
				commandDisplay: null,
				updated: false,
				dryRun: false,
				checkOnly: false,
				message,
			};
			emitReport(io, report, args.json);
			return 0;
		}
	}

	const runner = io.runCommand ?? defaultRunCommand;
	// Run installer from tmpdir so a deleted working directory or Windows directory lock never fails the upgrade.
	const result = await runner(upgradeCmd, {
		cwd: io.cwdForInstall ?? tmpdir(),
		env,
		stdout: io.stdout,
		stderr: io.stderr,
		redirectStdoutToStderr: args.json,
	});

	if (result.kind === "error") {
		const message =
			result.code === "ENOENT"
				? `Installer executable not found: ${upgradeCmd.executable}. Run manually: ${upgradeCmd.display}`
				: `Failed to execute ${upgradeCmd.executable}: ${result.message}. Run manually: ${upgradeCmd.display}`;
		const report: UpdateReport = {
			currentVersion,
			target: targetStr,
			latestVersion,
			status,
			registry,
			installation,
			command: cmdArgv,
			commandDisplay: upgradeCmd.display,
			updated: false,
			dryRun: false,
			checkOnly: false,
			message,
		};
		emitReport(io, report, args.json, true);
		return 1;
	}

	if (result.code !== 0 || result.signal !== null) {
		const exitCode = result.code !== 0 ? result.code : 1;
		const reason = result.signal !== null ? `terminated by signal ${result.signal}` : `exited with code ${result.code}`;
		const report: UpdateReport = {
			currentVersion,
			target: targetStr,
			latestVersion,
			status,
			registry,
			installation,
			command: cmdArgv,
			commandDisplay: upgradeCmd.display,
			updated: false,
			dryRun: false,
			checkOnly: false,
			message: `Upgrade command ${reason}: ${upgradeCmd.display}`,
		};
		emitReport(io, report, args.json, true);
		return exitCode;
	}

	const successMessage =
		latestVersion === null
			? `Installed ${PACKAGE_NAME}@${targetStr}.`
			: status === "downgrade"
				? `Downgraded ${PACKAGE_NAME}: ${currentVersion} -> ${latestVersion}.`
				: status === "up-to-date"
					? `Reinstalled ${PACKAGE_NAME} ${latestVersion}.`
					: status === "ahead"
						? `Installed ${PACKAGE_NAME}@${targetStr} (${currentVersion} -> ${latestVersion}).`
						: `Updated ${PACKAGE_NAME}: ${currentVersion} -> ${latestVersion}.`;

	const report: UpdateReport = {
		currentVersion,
		target: targetStr,
		latestVersion,
		status,
		registry,
		installation,
		command: cmdArgv,
		commandDisplay: upgradeCmd.display,
		updated: true,
		dryRun: false,
		checkOnly: false,
		message: successMessage,
	};
	emitReport(io, report, args.json);
	return 0;
}
