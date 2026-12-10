const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[/\\]/u;
const WINDOWS_FILE_DRIVE_PATTERN = /^\/[a-zA-Z]:\//u;
const WINDOWS_UNC_PATTERN = /^\\\\[^\\/]+\\[^\\/]+/u;
const MAX_ARTIFACT_PATH_LENGTH = 4096;

export function projectFilePath(value: unknown): string | null {
	if (typeof value !== "string" || !value || value.length > 1024 || /[\\:?#\u0000-\u001f\u007f]/u.test(value)) {
		return null;
	}
	const relative = value.replace(/^(?:\.\/)+/u, "");
	const components = relative.split("/");
	return components.every((part) => part && !part.startsWith(".") && part.trim() === part && !part.endsWith("."))
		? relative : null;
}

export function markdownProjectFile(href: string): string | null {
	try {
		return projectFilePath(decodeURIComponent(href));
	} catch {
		return null;
	}
}

export interface ParsedArtifactRef {
	readonly raw: string;
	readonly absolute: boolean;
}

/**
 * Parse a local file reference from Markdown links/images or host IPC.
 * Supports relative project paths, OS-native absolute paths, local `file://` URLs,
 * and Windows drive / UNC paths when `platform === "win32"`.
 * Rejects remote URLs, executable schemes, control characters, and relative `..` traversal.
 */
function defaultPlatform(): NodeJS.Platform {
	if (typeof process !== "undefined" && typeof process.platform === "string") {
		return process.platform;
	}
	if (typeof navigator !== "undefined" && typeof navigator.platform === "string" && /^win/iu.test(navigator.platform)) {
		return "win32";
	}
	return "darwin";
}

export function parseArtifactReference(
	value: unknown,
	options: { readonly platform?: NodeJS.Platform; readonly allowParentTraversal?: boolean } = {},
): ParsedArtifactRef | null {
	const platform = options.platform ?? defaultPlatform();
	const isWin = platform === "win32";
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_ARTIFACT_PATH_LENGTH) {
		return null;
	}
	if (CONTROL_CHAR_PATTERN.test(value)) return null;

	let raw = value;
	if (/^file:/iu.test(raw)) {
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			return null;
		}
		if (parsed.protocol !== "file:") return null;
		if (parsed.search || parsed.hash) return null;
		let decodedPath: string;
		try {
			decodedPath = decodeURIComponent(parsed.pathname);
		} catch {
			return null;
		}
		if (CONTROL_CHAR_PATTERN.test(decodedPath)) return null;
		const host = parsed.hostname.toLowerCase();
		if (host === "" || host === "localhost") {
			if (!decodedPath.startsWith("/")) return null;
			if (isWin && WINDOWS_FILE_DRIVE_PATTERN.test(decodedPath)) {
				raw = decodedPath.slice(1).replace(/\//g, "\\");
			} else {
				raw = decodedPath;
			}
		} else if (isWin) {
			// Legitimate Windows UNC file://server/share/path URL.
			const uncRest = decodedPath.replace(/\//g, "\\");
			raw = `\\\\${parsed.hostname}${uncRest}`;
			if (!WINDOWS_UNC_PATTERN.test(raw)) return null;
		} else {
			return null;
		}
	} else {
		if (raw.startsWith("#") || raw.includes("?") || raw.includes("#")) return null;
		if (URI_SCHEME_PATTERN.test(raw) && !(isWin && WINDOWS_DRIVE_PATTERN.test(raw))) {
			return null;
		}
		try {
			raw = decodeURIComponent(raw);
		} catch {
			return null;
		}
		if (CONTROL_CHAR_PATTERN.test(raw)) return null;
	}

	if (!raw) return null;

	if (isWin) {
		if (WINDOWS_UNC_PATTERN.test(raw)) {
			const segments = raw.slice(2).split(/[\\/]+/u).filter(Boolean);
			if (segments.length < 3) return null;
			if (!options.allowParentTraversal && segments.some((part) => part === "..")) return null;
			return { raw, absolute: true };
		}
		if (WINDOWS_DRIVE_PATTERN.test(raw)) {
			const segments = raw.slice(3).split(/[\\/]+/u).filter(Boolean);
			if (segments.length === 0) return null;
			if (!options.allowParentTraversal && segments.some((part) => part === "..")) return null;
			return { raw, absolute: true };
		}
		if (raw.startsWith("/") || raw.startsWith("\\")) return null;
		const normalized = raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/u, "");
		if (!normalized) return null;
		const segments = normalized.split("/");
		if (segments.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
			return null;
		}
		return { raw: normalized, absolute: false };
	}

	// POSIX
	if (raw.startsWith("//") || raw.includes("\\")) return null;
	if (raw.startsWith("/")) {
		const segments = raw.split("/").filter(Boolean);
		if (segments.length === 0) return null;
		if (!options.allowParentTraversal && segments.some((part) => part === "..")) return null;
		return { raw, absolute: true };
	}
	const normalized = raw.replace(/^(?:\.\/)+/u, "");
	if (!normalized) return null;
	const segments = normalized.split("/");
	if (segments.some((part) => !part || part === "." || part === ".." || part === ".git" || part === ".ssh")) {
		return null;
	}
	return { raw: normalized, absolute: false };
}

export interface ParsedArtifactLinkLocation {
	readonly path: string;
	readonly line: number | null;
}

const HASH_LINE_SUFFIX_RE = /#L(\d{1,7})(?:C\d{1,6})?(?:-L?\d{1,7}(?:C\d{1,6})?)?$/iu;
const COLON_LINE_SUFFIX_RE = /:(\d{1,7})(?::\d{1,6})?$/u;

export function parseArtifactLinkLocation(
	href: string,
	platform: NodeJS.Platform = defaultPlatform(),
): ParsedArtifactLinkLocation | null {
	if (typeof href !== "string" || href.length === 0 || href.length > MAX_ARTIFACT_PATH_LENGTH) {
		return null;
	}
	if (CONTROL_CHAR_PATTERN.test(href)) return null;

	let candidate = href;
	let line: number | null = null;
	const hashMatch = HASH_LINE_SUFFIX_RE.exec(candidate);
	if (hashMatch?.[1]) {
		const parsedLine = Number(hashMatch[1]);
		if (Number.isSafeInteger(parsedLine) && parsedLine >= 1) {
			line = parsedLine;
			candidate = candidate.slice(0, hashMatch.index);
		}
	} else {
		const colonMatch = COLON_LINE_SUFFIX_RE.exec(candidate);
		if (colonMatch?.[1] && colonMatch.index > 0) {
			const prefix = candidate.slice(0, colonMatch.index);
			// Avoid stripping drive letters like C:\foo or URI schemes like http:80
			if (!(platform === "win32" && /^[a-zA-Z]$/u.test(prefix))) {
				const parsedLine = Number(colonMatch[1]);
				if (Number.isSafeInteger(parsedLine) && parsedLine >= 1) {
					line = parsedLine;
					candidate = prefix;
				}
			}
		}
	}

	const parsed = parseArtifactReference(candidate, { platform, allowParentTraversal: false });
	if (!parsed) return null;
	return { path: parsed.raw, line };
}

export function markdownArtifactPath(href: string, platform: NodeJS.Platform = defaultPlatform()): string | null {
	const parsed = parseArtifactReference(href, { platform, allowParentTraversal: false });
	return parsed ? parsed.raw : null;
}
