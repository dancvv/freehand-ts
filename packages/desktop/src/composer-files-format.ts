function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const TEXT_FILE_MAX_BYTES = 200_000;
export const IMAGE_FILE_MAX_BYTES = 4_000_000;
export const IMAGE_INPUT_MAX_BYTES = 20_000_000;
export const MAX_FILE_ATTACHMENTS = 32;
export const MAX_FILE_PREVIEW_DATA_URL_CHARS = 512_000;

export type ComposerFileAttachment =
	| {
		readonly kind: "text";
		readonly name: string;
		readonly size: number;
		readonly text: string;
	  }
	| {
		readonly kind: "path";
		readonly name: string;
		readonly size?: number;
		readonly path: string;
		readonly preview?: string;
		readonly isDirectory?: boolean;
	  };

export type ComposerAttachmentKind = "image" | "text" | "binary";

// File attachment classification rules for image, inline text, and path-referenced binary attachments.
const TEXTISH_EXTENSION_RE = new RegExp(
	"\\.(txt|md|markdown|rst|log|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|env|xml|html?|css|" +
		"scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|m|mm|php|pl|lua|r|sql|sh|bash|" +
		"zsh|fish|ps1|bat|vue|svelte|tex|bib|diff|patch|proto|graphql|gradle|make|mk|cmake|dockerfile|gitignore|lock)$",
	"i",
);

// Match text media types, not substrings: Office ZIP containers also have "openxmlformats" in their MIME type.
const TEXT_MIME_RE =
	/^application\/(?:(?:[\w.-]+\+)?(?:json|xml)|(?:x-)?(?:yaml|toml|javascript|typescript|sh|sql))(?:;|$)/i;

const KNOWN_TEXT_BASENAME_RE =
	/^(?:Makefile|GNUmakefile|BSDmakefile|Dockerfile|Containerfile|LICENSE|LICENCE|UNLICENSE|NOTICE|COPYING|COPYRIGHT|README|CHANGELOG|CHANGES|AUTHORS|CONTRIBUTORS|MAINTAINERS|CODEOWNERS|OWNERS|Gemfile|Procfile|Rakefile|Justfile|Vagrantfile|Jenkinsfile|Brewfile|Earthfile|Caddyfile|Tiltfile|Snakefile|SConstruct|SConscript|BUILD|WORKSPACE|MODULE)$/i;
const IMAGE_MIME_RE = /^image\/(png|jpeg|gif|webp)$/i;
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|gif|webp)$/i;
export const THUMBNAIL_EXTENSION_RE = /\.(pdf|xlsx?|ods|docx?|odt|pptx?|odp|pages|numbers|key)$/i;

export function isSupportedImageFile(file: { readonly name: string; readonly type?: string }): boolean {
	const type = (file.type ?? "").trim();
	if (IMAGE_MIME_RE.test(type)) return true;
	if (!type || type.toLowerCase() === "application/octet-stream") {
		return IMAGE_EXTENSION_RE.test(file.name);
	}
	return false;
}

export function isTextFile(file: { readonly name: string; readonly type?: string }): boolean {
	const type = (file.type ?? "").trim();
	if (/^image\//i.test(type)) return false;
	return (
		/^text\//i.test(type) ||
		TEXT_MIME_RE.test(type) ||
		TEXTISH_EXTENSION_RE.test(file.name) ||
		KNOWN_TEXT_BASENAME_RE.test(file.name)
	);
}

export function classifyAttachment(file: { readonly name: string; readonly type?: string }): ComposerAttachmentKind {
	if (isSupportedImageFile(file)) return "image";
	if (isTextFile(file)) return "text";
	return "binary";
}

export function quotePath(filePath: string): string {
	return /[\s"'`|<>;$]/.test(filePath) ? JSON.stringify(filePath) : filePath;
}

// Model-facing attachment representation: local paths, or text contents fenced under their name.
export function formatFileAttachmentForModel(file: ComposerFileAttachment): string {
	if (file.kind === "path") {
		return quotePath(file.path);
	}
	let longest = 2;
	for (const match of file.text.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	const fence = "`".repeat(longest + 1);
	const lang = (file.name.match(/\.(\w+)$/)?.[1] ?? "").toLowerCase();
	return `${file.name}:\n${fence}${lang}\n${file.text.replace(/\n$/, "")}\n${fence}`;
}

export function formatFilesForModel(text: string, files: readonly ComposerFileAttachment[]): string {
	if (files.length === 0) return text;
	const blocks = files.map(formatFileAttachmentForModel);
	return [text, ...blocks].filter(Boolean).join("\n\n");
}

export function fileSizeLabel(bytes: number): string {
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 1e6) return `${(bytes / 1000).toFixed(1)} KB`;
	return `${(bytes / 1e6).toFixed(1)} MB`;
}

export function fileExtensionLabel(name: string): string {
	return (name.match(/\.([a-z0-9]{1,10})$/i)?.[1] ?? "").toUpperCase();
}

export function isValidPreviewDataUrl(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= MAX_FILE_PREVIEW_DATA_URL_CHARS &&
		/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value)
	);
}

function parseMessageFileToken(
	token: string,
	knownSet?: ReadonlySet<string>,
): Extract<ComposerFileAttachment, { kind: "path" }> | null {
	let parsed: unknown = token;
	if (token.startsWith('"')) {
		try {
			parsed = JSON.parse(token);
		} catch {
			return null;
		}
	} else if (/[\s"'`|<>;$]/.test(token)) {
		return null;
	}
	if (
		typeof parsed !== "string" ||
		/[\x00-\x1f\x7f]/.test(parsed) ||
		!/^(?:\/(?!\/)|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)/i.test(parsed)
	) {
		return null;
	}
	const trimmedForName = parsed.replace(/[\\/]+$/, "");
	const name = trimmedForName.startsWith("/")
		? trimmedForName.split("/").pop()
		: trimmedForName.split(/[\\/]/).pop();
	if (knownSet?.has(parsed)) {
		return { kind: "path", name: name || parsed, path: parsed };
	}
	if (!name || name === "." || name === ".." || /[\\/]$/.test(parsed)) return null;
	const hasExtension = /\.[a-z0-9]{1,12}$/i.test(name);
	const isDotFile = /^\.[a-z0-9][a-z0-9._-]{0,31}$/i.test(name);
	const isKnownBasename = KNOWN_TEXT_BASENAME_RE.test(name);
	if (!hasExtension && !isDotFile && !isKnownBasename) return null;
	return { kind: "path", name, path: parsed };
}

// Recognize standalone absolute file references while keeping prose and code blocks verbatim.
export function splitMessageFiles(
	text: string,
	knownPaths?: Iterable<string>,
): {
	readonly text: string;
	readonly files: readonly Extract<ComposerFileAttachment, { kind: "path" }>[];
} {
	const fullRaw = String(text || "");
	const imageFallbackMatch = /((?:\r?\n)+\[\d+ images?\])$/.exec(fullRaw);
	const raw = imageFallbackMatch ? fullRaw.slice(0, fullRaw.length - imageFallbackMatch[1]!.length) : fullRaw;
	const imageFallbackSuffix = imageFallbackMatch ? imageFallbackMatch[1]! : "";
	const knownSet = knownPaths ? new Set(knownPaths) : undefined;
	const chunks = raw.split(/(\r?\n[ \t]*\r?\n)/);
	const files: Extract<ComposerFileAttachment, { kind: "path" }>[] = [];
	let fence: string | null = null;
	for (let i = 0; i < chunks.length; i += 2) {
		const block = chunks[i] ?? "";
		const inCode = Boolean(fence);
		for (const line of block.split(/\r?\n/)) {
			const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
			if (!match) continue;
			const marker = match[1]!;
			const trailing = match[2] ?? "";
			if (!fence) fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length && !trailing.trim()) fence = null;
		}
		if (inCode || fence || /^(?: {4}|\t)/m.test(block)) continue;
		const source = block.trim();
		const tokens: string[] = [];
		const tokenRe = /(?:"(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+|$)/gy;
		let match: RegExpExecArray | null;
		let end = 0;
		while ((match = tokenRe.exec(source))) {
			tokens.push(match[0].trim());
			end = tokenRe.lastIndex;
		}
		if (tokens.length === 0 || end !== source.length) continue;
		const refs = tokens.map((tok) => parseMessageFileToken(tok, knownSet));
		if (refs.some((item) => item === null)) continue;
		for (const ref of refs) {
			if (ref) files.push(ref);
		}
		chunks[i] = "";
		if (i > 0) chunks[i - 1] = "";
		else if (i + 1 < chunks.length) chunks[i + 1] = "";
	}
	if (files.length === 0) {
		return { text: fullRaw, files };
	}
	const strippedText = chunks.join("").trim();
	const restoredText = imageFallbackSuffix
		? [strippedText, imageFallbackSuffix.trim()].filter(Boolean).join("\n")
		: strippedText;
	return { text: restoredText, files };
}

function utf8ByteLength(text: string): number {
	return typeof Buffer !== "undefined" ? Buffer.byteLength(text, "utf8") : new TextEncoder().encode(text).byteLength;
}

export function parseFileAttachment(value: unknown): ComposerFileAttachment {
	if (!isRecord(value)) throw new Error("Invalid file attachment.");
	const kind = value["kind"];
	const name = value["name"];
	if (typeof name !== "string" || name.length === 0 || name.length > 255 || /[\0\r\n]/.test(name)) {
		throw new Error("Invalid file attachment name.");
	}
	if (kind === "text") {
		const text = value["text"];
		const size = value["size"];
		if (
			typeof text !== "string" ||
			utf8ByteLength(text) > TEXT_FILE_MAX_BYTES ||
			text.includes("\0") ||
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size < 0 ||
			size > TEXT_FILE_MAX_BYTES
		) {
			throw new Error("Invalid or oversized text file attachment.");
		}
		return { kind: "text", name, size, text };
	}
	if (kind === "path") {
		const filePath = value["path"];
		if (typeof filePath !== "string" || filePath.length === 0 || filePath.length > 4096 || filePath.includes("\0")) {
			throw new Error("Invalid local file attachment path.");
		}
		const rawSize = value["size"];
		if (rawSize !== undefined && (typeof rawSize !== "number" || !Number.isFinite(rawSize) || rawSize < 0)) {
			throw new Error("Invalid local file attachment size.");
		}
		const rawPreview = value["preview"];
		if (rawPreview !== undefined && !isValidPreviewDataUrl(rawPreview)) {
			throw new Error("Invalid local file preview.");
		}
		const rawDir = value["isDirectory"];
		return {
			kind: "path",
			name,
			path: filePath,
			...(rawSize !== undefined ? { size: rawSize } : {}),
			...(rawPreview !== undefined ? { preview: rawPreview } : {}),
			...(rawDir === true ? { isDirectory: true } : {}),
		};
	}
	throw new Error("Unknown file attachment kind.");
}

export function countUniqueFileAttachments(
	primary: readonly ComposerFileAttachment[],
	secondary: readonly ComposerFileAttachment[],
): number {
	const seenPaths = new Set<string>();
	const seenTexts = new Set<string>();
	let count = 0;
	for (const item of [...primary, ...secondary]) {
		if (item.kind === "path") {
			if (seenPaths.has(item.path)) continue;
			seenPaths.add(item.path);
		} else {
			const key = `${item.name}\0${item.size}\0${item.text}`;
			if (seenTexts.has(key)) continue;
			seenTexts.add(key);
		}
		count += 1;
	}
	return count;
}

export function mergeFileAttachments(
	primary: readonly ComposerFileAttachment[],
	secondary: readonly ComposerFileAttachment[],
): ComposerFileAttachment[] {
	const merged: ComposerFileAttachment[] = [];
	const seenPaths = new Set<string>();
	const seenTexts = new Set<string>();
	for (const item of [...primary, ...secondary]) {
		if (merged.length >= MAX_FILE_ATTACHMENTS) break;
		if (item.kind === "path") {
			if (seenPaths.has(item.path)) continue;
			seenPaths.add(item.path);
		} else {
			const key = `${item.name}\0${item.size}\0${item.text}`;
			if (seenTexts.has(key)) continue;
			seenTexts.add(key);
		}
		merged.push(item);
	}
	return merged;
}
