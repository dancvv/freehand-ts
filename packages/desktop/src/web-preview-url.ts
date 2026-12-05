const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const HAS_SCHEME_AUTHORITY = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u;
const FORBIDDEN_SCHEME = /^(?:javascript|data|file|blob|about|chrome|mailto|tel|ftp|ws|wss|vbscript):/iu;
const EMBEDDED_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PREVIEW_RESOURCE_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const CHROMIUM_PDF_VIEWER_PREFIX = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/";
const MAX_URL_LENGTH = 2048;

export type ParsedPreviewUrl =
	| { readonly ok: true; readonly url: string; readonly host: string; readonly port: number; readonly protocol: string }
	| { readonly ok: false; readonly error: string };

export function parseLocalPreviewUrl(
	raw: unknown,
	options: { readonly blockedPorts?: readonly number[]; readonly allowIpv6Literal?: boolean } = {},
): ParsedPreviewUrl {
	if (typeof raw !== "string") {
		return { ok: false, error: "Enter a local loopback URL such as http://127.0.0.1:3000." };
	}
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
		return { ok: false, error: "Enter a valid local loopback URL such as http://127.0.0.1:3000." };
	}

	if (FORBIDDEN_SCHEME.test(trimmed)) {
		return { ok: false, error: "Only http:// or https:// loopback servers can be previewed here." };
	}
	const candidate = HAS_SCHEME_AUTHORITY.test(trimmed) ? trimmed : `http://${trimmed}`;
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		return { ok: false, error: "That address is not a valid URL. Example: http://127.0.0.1:3000" };
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: "Only http:// or https:// loopback servers can be previewed here." };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "Preview URLs cannot contain embedded credentials." };
	}
	const host = parsed.hostname.toLowerCase();
	if (!LOOPBACK_HOSTS.has(host)) {
		return { ok: false, error: "Only local loopback addresses (127.0.0.1 or localhost) can be previewed here." };
	}
	if (!parsed.port) {
		return { ok: false, error: "Include the local server port (for example, http://127.0.0.1:3000)." };
	}
	const port = Number(parsed.port);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		return { ok: false, error: "Invalid local port number." };
	}
	if (options.blockedPorts?.includes(port)) {
		return { ok: false, error: "FreeHandTS's own service port cannot be previewed here. Choose a different local dev server port." };
	}
	if (!options.allowIpv6Literal && !EMBEDDED_LOOPBACK_HOSTS.has(host)) {
		return {
			ok: false,
			error: `Embedded preview supports 127.0.0.1 and localhost (Chromium CSP does not allow [::1] in frame-src). Use ${parsed.protocol}//localhost:${port} or Open in browser.`,
		};
	}
	return { ok: true, url: parsed.href, host, port, protocol: parsed.protocol };
}

export function parseLocalPreviewResourceUrl(
	raw: unknown,
	options: { readonly blockedPorts?: readonly number[] } = {},
): ParsedPreviewUrl {
	if (typeof raw !== "string") {
		return { ok: false, error: "Invalid preview request URL." };
	}
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
		return { ok: false, error: "Invalid preview request URL." };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Invalid preview request URL." };
	}
	if (!PREVIEW_RESOURCE_PROTOCOLS.has(parsed.protocol)) {
		return { ok: false, error: "Only local loopback http/https/ws/wss requests are allowed in preview frames." };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "Preview requests cannot contain embedded credentials." };
	}
	const host = parsed.hostname.toLowerCase();
	if (!LOOPBACK_HOSTS.has(host)) {
		return { ok: false, error: "Preview frames can only access local loopback addresses (127.0.0.1, localhost, or [::1])." };
	}
	if (!parsed.port) {
		return { ok: false, error: "Preview requests must target an explicit local port." };
	}
	const port = Number(parsed.port);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		return { ok: false, error: "Invalid local port number." };
	}
	if (options.blockedPorts?.includes(port)) {
		return { ok: false, error: "Preview frames cannot access FreeHandTS's own service port." };
	}
	return { ok: true, url: parsed.href, host, port, protocol: parsed.protocol };
}

export function isAllowedLocalPreviewUrl(raw: unknown, blockedPorts?: readonly number[]): boolean {
	return parseLocalPreviewUrl(raw, { blockedPorts }).ok;
}

export function allowPreviewSubframeNavigation(url: string, blockedPorts?: readonly number[]): boolean {
	if (url === "about:blank" || url.startsWith("blob:")) return true;
	return isAllowedLocalPreviewUrl(url, blockedPorts);
}

export function allowPreviewSubframeRequest(
	url: string,
	options: { readonly blockedPorts?: readonly number[]; readonly resourceType?: string } = {},
): boolean {
	if (url === "about:blank" || url.startsWith("blob:")) return true;
	if (url.startsWith(CHROMIUM_PDF_VIEWER_PREFIX)) return true;
	if (url.startsWith("data:")) {
		return options.resourceType !== "subFrame" && options.resourceType !== "mainFrame";
	}
	if (options.resourceType === "subFrame") {
		return isAllowedLocalPreviewUrl(url, options.blockedPorts);
	}
	return parseLocalPreviewResourceUrl(url, { blockedPorts: options.blockedPorts }).ok;
}

export function parseBlockedPortsEnv(env: Readonly<Record<string, string | undefined>>): number[] {
	const ports = new Set<number>();
	for (const key of ["FREEHANDTS_SERVICE_PORT", "FREEHANDTS_WEB_PORT", "FREEHANDTS_BLOCKED_PREVIEW_PORTS"]) {
		const raw = env[key];
		if (!raw) continue;
		for (const token of raw.split(",")) {
			const n = Number(token.trim());
			if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.add(n);
		}
	}
	return [...ports];
}
