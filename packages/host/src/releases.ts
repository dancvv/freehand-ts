import { isJsonObject, proxyFetch, type JsonObject } from "@freehandts/core";

export const DESKTOP_RELEASES_URL = "https://github.com/dancvv/freehand-ts/releases";
export const DESKTOP_RELEASES_API_URL = "https://api.github.com/repos/dancvv/freehand-ts/releases";
export const DEFAULT_NPM_REGISTRY_URL = "https://registry.npmjs.org";
export const FREEHANDTS_PACKAGE_NAME = "freehandts";
export const NPM_PACKAGE_URL = "https://www.npmjs.com/package/freehandts";

const DEFAULT_RELEASES_TIMEOUT_MS = 20_000;
const MAX_SEMVER_LENGTH = 256;
const MAX_RELEASE_URL_LENGTH = 2048;

const NUMERIC_IDENT_RE = /^(?:0|[1-9]\d*)$/;
const ALPHA_IDENT_RE = /^[0-9A-Za-z-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export type UpdateChannel = "stable" | "preview";

export interface Semver {
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
	readonly prerelease: readonly (number | string)[];
	readonly raw: string;
}

export interface ReleaseAsset {
	readonly name: string;
	readonly browser_download_url: string;
}

export interface PublishedRelease {
	readonly tag_name: string;
	readonly draft: boolean;
	readonly prerelease: boolean;
	readonly assets: readonly ReleaseAsset[];
}

export interface PublishedReleasesOptions {
	readonly fetchImpl?: typeof proxyFetch;
	readonly timeoutMs?: number;
	readonly apiBase?: string;
}

function parseSafeNumericIdent(raw: string): number | null {
	if (!NUMERIC_IDENT_RE.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : null;
}

export function parseSemver(raw: string): Semver | null {
	if (raw.length === 0 || raw.length > MAX_SEMVER_LENGTH) return null;
	if (CONTROL_CHAR_RE.test(raw) || /\s/.test(raw)) return null;

	const plusIdx = raw.indexOf("+");
	let main = raw;
	if (plusIdx >= 0) {
		const build = raw.slice(plusIdx + 1);
		if (build.length === 0 || build.includes("+")) return null;
		for (const part of build.split(".")) {
			if (!ALPHA_IDENT_RE.test(part)) return null;
		}
		main = raw.slice(0, plusIdx);
	}

	const dashIdx = main.indexOf("-");
	const coreText = dashIdx >= 0 ? main.slice(0, dashIdx) : main;
	const coreParts = coreText.split(".");
	if (coreParts.length !== 3) return null;

	const major = parseSafeNumericIdent(coreParts[0]!);
	const minor = parseSafeNumericIdent(coreParts[1]!);
	const patch = parseSafeNumericIdent(coreParts[2]!);
	if (major === null || minor === null || patch === null) return null;

	const prerelease: (number | string)[] = [];
	if (dashIdx >= 0) {
		const preText = main.slice(dashIdx + 1);
		if (preText.length === 0) return null;
		for (const part of preText.split(".")) {
			if (part.length === 0) return null;
			if (/^\d+$/.test(part)) {
				const num = parseSafeNumericIdent(part);
				if (num === null) return null;
				prerelease.push(num);
			} else if (ALPHA_IDENT_RE.test(part)) {
				prerelease.push(part);
			} else {
				return null;
			}
		}
	}

	return { major, minor, patch, prerelease, raw };
}

export function compareSemver(a: Semver, b: Semver): -1 | 0 | 1 {
	if (a.major !== b.major) return a.major < b.major ? -1 : 1;
	if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
	if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

	const aLen = a.prerelease.length;
	const bLen = b.prerelease.length;
	if (aLen === 0 && bLen === 0) return 0;
	if (aLen === 0) return 1;
	if (bLen === 0) return -1;

	const minLen = Math.min(aLen, bLen);
	for (let i = 0; i < minLen; i += 1) {
		const ai = a.prerelease[i]!;
		const bi = b.prerelease[i]!;
		if (ai === bi) continue;
		if (typeof ai === "number" && typeof bi === "number") {
			return ai < bi ? -1 : 1;
		}
		if (typeof ai === "number") return -1;
		if (typeof bi === "number") return 1;
		return ai < bi ? -1 : 1;
	}
	if (aLen === bLen) return 0;
	return aLen < bLen ? -1 : 1;
}

export function defaultUpdateChannel(currentVersion: string): UpdateChannel {
	const parsed = parseSemver(currentVersion);
	return parsed !== null && parsed.prerelease.length > 0 ? "preview" : "stable";
}

function isUpdateChannel(value: unknown): value is UpdateChannel {
	return value === "stable" || value === "preview";
}

function parseReleaseTagVersion(tag: string): Semver | null {
	if (!tag.startsWith("v")) return null;
	const version = tag.slice(1);
	if (version.includes("+")) return null;
	const parsed = parseSemver(version);
	return parsed !== null && parsed.raw === version ? parsed : null;
}

function hasRawCredentials(raw: string, parsed: URL): boolean {
	if (parsed.username !== "" || parsed.password !== "") return true;
	const afterScheme = raw.slice(parsed.protocol.length + 2);
	const authorityEnd = afterScheme.search(/[/?#]/);
	const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
	return authority.includes("@");
}

function isLoopbackHttpUrl(parsed: URL): boolean {
	return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
}

export function isAllowedReleaseUrl(raw: string, releasesBase: string = DESKTOP_RELEASES_URL): boolean {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RELEASE_URL_LENGTH) return false;
	if (typeof releasesBase !== "string" || releasesBase.length === 0 || releasesBase.length > MAX_RELEASE_URL_LENGTH) {
		return false;
	}
	if (CONTROL_CHAR_RE.test(raw) || /\s/.test(raw) || raw.includes("\\") || raw.includes("?") || raw.includes("#")) {
		return false;
	}
	if (CONTROL_CHAR_RE.test(releasesBase) || /\s/.test(releasesBase) || releasesBase.includes("\\")) {
		return false;
	}

	const normalizedBase = releasesBase.replace(/\/+$/, "");
	let base: URL;
	let target: URL;
	try {
		base = new URL(normalizedBase);
		target = new URL(raw);
	} catch {
		return false;
	}

	if (base.protocol !== "https:" && !isLoopbackHttpUrl(base)) return false;
	if (hasRawCredentials(normalizedBase, base) || base.search !== "" || base.hash !== "") return false;
	if (hasRawCredentials(raw, target) || target.search !== "" || target.hash !== "") return false;
	if (target.protocol !== base.protocol || target.origin !== base.origin) return false;

	const afterScheme = raw.slice(target.protocol.length + 2);
	const slashIdx = afterScheme.indexOf("/");
	const rawPath = slashIdx >= 0 ? afterScheme.slice(slashIdx) : "";
	if (rawPath.includes("..") || rawPath.includes("//") || rawPath.split("/").includes(".")) return false;
	if (rawPath !== target.pathname) return false;

	const basePath = base.pathname.replace(/\/+$/, "");
	if (target.pathname === basePath) return true;

	const tagPrefix = `${basePath}/tag/`;
	if (target.pathname.startsWith(tagPrefix)) {
		const tag = target.pathname.slice(tagPrefix.length);
		return !tag.includes("/") && parseReleaseTagVersion(tag) !== null;
	}

	const downloadPrefix = `${basePath}/download/`;
	if (target.pathname.startsWith(downloadPrefix)) {
		const rest = target.pathname.slice(downloadPrefix.length);
		const parts = rest.split("/");
		if (parts.length !== 2) return false;
		const tag = parts[0]!;
		const encodedName = parts[1]!;
		if (encodedName.length === 0 || encodedName.includes("..")) return false;
		if (parseReleaseTagVersion(tag) === null) return false;
		let decodedName: string;
		try {
			decodedName = decodeURIComponent(encodedName);
		} catch {
			return false;
		}
		if (
			decodedName.length === 0 ||
			decodedName === "." ||
			decodedName === ".." ||
			decodedName.includes("..") ||
			decodedName.includes("/") ||
			decodedName.includes("\\") ||
			CONTROL_CHAR_RE.test(decodedName)
		) {
			return false;
		}
		return true;
	}

	return false;
}

function parseReleaseAsset(raw: unknown): ReleaseAsset | null {
	if (!isJsonObject(raw)) return null;
	const name = raw["name"];
	const url = raw["browser_download_url"];
	if (typeof name !== "string" || typeof url !== "string") return null;
	return { name, browser_download_url: url };
}

function parsePublishedRelease(raw: JsonObject): PublishedRelease | null {
	const tagName = raw["tag_name"];
	const draft = raw["draft"];
	const prerelease = raw["prerelease"];
	if (typeof tagName !== "string" || typeof draft !== "boolean" || typeof prerelease !== "boolean") {
		return null;
	}
	const assets: ReleaseAsset[] = [];
	const rawAssets = raw["assets"];
	if (Array.isArray(rawAssets)) {
		for (const item of rawAssets) {
			const asset = parseReleaseAsset(item);
			if (asset !== null) assets.push(asset);
		}
	}
	return { tag_name: tagName, draft, prerelease, assets };
}

export async function publishedReleases(
	channel: UpdateChannel,
	options?: PublishedReleasesOptions,
): Promise<PublishedRelease[]> {
	if (!isUpdateChannel(channel)) {
		throw new Error("Invalid update channel");
	}
	const fetchImpl = options?.fetchImpl ?? proxyFetch;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_RELEASES_TIMEOUT_MS;
	const apiBase = (options?.apiBase ?? DESKTOP_RELEASES_API_URL).replace(/\/+$/, "");
	const url = channel === "stable" ? `${apiBase}/latest` : `${apiBase}?per_page=100`;

	// Unauthenticated GitHub Releases API request so no user token is leaked to release checks.
	const response = await fetchImpl(url, {
		method: "GET",
		headers: {
			accept: "application/vnd.github+json",
			"user-agent": "FreeHandTS-desktop",
		},
		signal: AbortSignal.timeout(timeoutMs),
	});

	if (response.status === 404 && channel === "stable") {
		await response.body?.cancel().catch(() => {});
		return [];
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`Release discovery failed (HTTP ${response.status})`);
	}

	let data: unknown;
	try {
		data = await response.json();
	} catch {
		throw new Error("Invalid release response");
	}

	if (channel === "stable") {
		if (!isJsonObject(data)) throw new Error("Invalid release response");
		const parsed = parsePublishedRelease(data);
		if (parsed === null) throw new Error("Invalid release response");
		return [parsed];
	}

	if (!Array.isArray(data)) {
		throw new Error("Invalid release response");
	}
	const releases: PublishedRelease[] = [];
	for (const entry of data) {
		if (!isJsonObject(entry)) continue;
		const parsed = parsePublishedRelease(entry);
		if (parsed !== null) releases.push(parsed);
	}
	return releases;
}

export function latestRelease(
	releases: readonly PublishedRelease[],
	currentVersion: string,
	channel: UpdateChannel,
): PublishedRelease | null {
	const current = parseSemver(currentVersion);
	if (current === null || !isUpdateChannel(channel)) {
		throw new Error("Invalid update settings");
	}
	const candidates: Array<{ readonly release: PublishedRelease; readonly semver: Semver }> = [];
	for (const release of releases) {
		if (release.draft) continue;
		if (typeof release.tag_name !== "string") continue;
		const parsed = parseReleaseTagVersion(release.tag_name);
		if (parsed === null) continue;
		if (channel !== "preview" && (release.prerelease || parsed.prerelease.length > 0)) continue;
		if (compareSemver(parsed, current) <= 0) continue;
		candidates.push({ release, semver: parsed });
	}
	candidates.sort((a, b) => compareSemver(b.semver, a.semver));
	return candidates[0]?.release ?? null;
}

export function installerNames(version: string, platform: NodeJS.Platform, arch: string): readonly string[] {
	if (platform === "darwin" && arch === "arm64") return [`freehandts-${version}-darwin-arm64.dmg`];
	if (platform === "darwin" && arch === "x64") return [`freehandts-${version}-darwin-x64.dmg`];
	if (platform === "linux" && arch === "x64") return [`freehandts-${version}-linux-x64.deb`];
	if (platform === "win32" && arch === "x64") return [`freehandts-${version}-win32-x64.zip`];
	return [];
}

export function installerUrl(
	release: PublishedRelease,
	platform: NodeJS.Platform,
	arch: string,
	releasesBase: string = DESKTOP_RELEASES_URL,
): string | null {
	if (typeof release.tag_name !== "string") return null;
	const parsed = parseReleaseTagVersion(release.tag_name);
	if (parsed === null) return null;
	const base = releasesBase.replace(/\/+$/, "");
	const names = installerNames(parsed.raw, platform, arch);
	for (const name of names) {
		const expectedUrl = `${base}/download/${release.tag_name}/${encodeURIComponent(name)}`;
		if (!isAllowedReleaseUrl(expectedUrl, base)) continue;
		if (release.assets.some((asset) => asset.name === name && asset.browser_download_url === expectedUrl)) {
			return expectedUrl;
		}
	}
	return null;
}

export function unsignedInstallReason(platform: NodeJS.Platform): string {
	return platform === "darwin"
		? "This Mac build cannot install updates in place: a Developer ID signature is required."
		: "This package cannot install updates in place.";
}
