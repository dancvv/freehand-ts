import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, posix as posixPath, relative, resolve, win32 as win32Path } from "node:path";
import { imageMime } from "@freehandts/core";
import { findRelatedWorktreeRoot } from "@freehandts/host";
import { parseArtifactReference } from "./project-file-path.js";
import type { ArtifactImage, ArtifactMeta, ArtifactPreview, ArtifactRootKind } from "./protocol.js";

export const MAX_REPLY_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_INSPECTOR_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_PDF_PREVIEW_BYTES = 30 * 1024 * 1024;
export const MAX_EXPORT_BYTES = 100 * 1024 * 1024;
const MAX_TABLE_ROWS = 1000;
const MAX_TABLE_COLS = 100;
const READ_CHUNK_BYTES = 64 * 1024;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
const SOURCE_ONLY_EXTENSIONS = new Set([".html", ".htm", ".svg", ".xhtml"]);
const BINARY_DOCUMENT_EXTENSIONS = new Set([
	".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".zip", ".tar", ".gz", ".tgz", ".7z", ".rar",
]);
const PREVIEW_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".tif", ".tiff", ".bmp", ".heic"]);
const OPEN_EXTENSIONS = new Set([
	...PREVIEW_EXTENSIONS,
	".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".rtf",
	".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".svg",
]);

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");

export interface ArtifactRoots {
	readonly cwd: string;
	readonly sessionDir: string;
	readonly homeDir?: string;
	readonly protectedPaths?: readonly string[];
	readonly otherProjectDirs?: readonly string[];
	readonly otherSessionDirs?: readonly string[];
	readonly tempDirs?: readonly string[];
}

export interface ResolvedArtifact {
	readonly path: string;
	readonly displayPath: string;
	readonly name: string;
	readonly rootKind: ArtifactRootKind;
	readonly rootPath: string;
	readonly size: number;
	readonly canOpen: boolean;
	readonly canPreview: boolean;
	readonly revealLabel: string;
}

interface CanonicalRoot {
	readonly kind: ArtifactRootKind;
	readonly path: string;
}

export function isPathWithinRoot(
	candidate: string,
	root: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const pathApi = platform === "win32" ? win32Path : posixPath;
	const normCandidate = pathApi.normalize(candidate);
	const normRoot = pathApi.normalize(root);
	const compareCandidate = platform === "win32" ? normCandidate.toLowerCase() : normCandidate;
	const compareRoot = platform === "win32" ? normRoot.toLowerCase() : normRoot;
	if (compareCandidate === compareRoot) return true;
	const sep = pathApi.sep;
	const prefix = compareRoot.endsWith(sep) ? compareRoot : compareRoot + sep;
	return compareCandidate.startsWith(prefix);
}

function isSamePath(
	a: string,
	b: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const pathApi = platform === "win32" ? win32Path : posixPath;
	const normA = pathApi.normalize(a);
	const normB = pathApi.normalize(b);
	return platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

async function canonicalDir(dir: string): Promise<string | null> {
	try {
		const canonical = await realpath(dir);
		const info = await lstat(canonical);
		return info.isDirectory() ? canonical : null;
	} catch {
		return null;
	}
}

async function canonicalPathBestEffort(raw: string): Promise<string | null> {
	if (!raw) return null;
	const abs = resolve(raw);
	try {
		return await realpath(abs);
	} catch {
		const tail: string[] = [];
		let current = abs;
		for (;;) {
			const parent = dirname(current);
			if (parent === current) return abs;
			tail.unshift(basename(current));
			current = parent;
			try {
				const resolvedParent = await realpath(current);
				return join(resolvedParent, ...tail);
			} catch {
				// Keep walking up to the nearest existing ancestor.
			}
		}
	}
}

async function resolveCanonicalPaths(rawPaths: readonly string[]): Promise<readonly string[]> {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawPaths) {
		const canonical = await canonicalPathBestEffort(raw);
		if (!canonical) continue;
		const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(canonical);
	}
	return result;
}

async function resolveCanonicalDirs(rawDirs: readonly string[]): Promise<readonly string[]> {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawDirs) {
		const canonical = await canonicalDir(raw);
		if (!canonical) continue;
		const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(canonical);
	}
	return result;
}

function isExplicitCurrentSessionArtifact(canonical: string, sessionRootPath: string): boolean {
	if (!isPathWithinRoot(canonical, sessionRootPath)) return false;
	const rel = relative(sessionRootPath, canonical);
	const segments = rel.split(/[\\/]+/u).filter(Boolean);
	if (segments.length < 2) return false;
	const first = segments[0]!.toLowerCase();
	if (first === "log") {
		return segments.length >= 3 && segments[1]!.toLowerCase() === "outputs";
	}
	return first === ".tmp" || first === "artifacts" || first === "outputs";
}

async function resolveOfficialRoots(roots: ArtifactRoots): Promise<readonly CanonicalRoot[]> {
	const result: CanonicalRoot[] = [];
	const seen = new Set<string>();
	const add = async (kind: ArtifactRootKind, raw: string) => {
		const canonical = await canonicalDir(raw);
		if (!canonical) return;
		const key = `${kind}:${process.platform === "win32" ? canonical.toLowerCase() : canonical}`;
		if (seen.has(key)) return;
		seen.add(key);
		result.push({ kind, path: canonical });
	};
	await add("project", roots.cwd);
	await add("session", roots.sessionDir);
	const temps = roots.tempDirs ?? (process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]);
	for (const dir of temps) {
		await add("temp", dir);
	}
	return result;
}

function makeArtifactMeta(resolved: ResolvedArtifact): ArtifactMeta {
	return {
		path: resolved.path,
		displayPath: resolved.displayPath,
		name: resolved.name,
		rootKind: resolved.rootKind,
		size: resolved.size,
		canOpen: resolved.canOpen,
		canPreview: resolved.canPreview,
		revealLabel: resolved.revealLabel,
	};
}

function formatDisplayPath(canonicalPath: string, root: CanonicalRoot): string {
	if (root.kind === "project") {
		const rel = relative(root.path, canonicalPath);
		return rel.split("\\").join("/") || basename(canonicalPath);
	}
	return canonicalPath;
}

function canOpenPath(filePath: string, mode: number): boolean {
	const ext = extname(filePath).toLowerCase();
	if (!OPEN_EXTENSIONS.has(ext)) return false;
	if (process.platform !== "win32" && (mode & 0o111) !== 0) return false;
	return true;
}

async function verifyNoEscapingSymlinkComponents(rootPath: string, relativeSegments: readonly string[]): Promise<void> {
	let current = rootPath;
	for (const segment of relativeSegments) {
		current = join(current, segment);
		const linkStat = await lstat(current);
		if (linkStat.isSymbolicLink()) {
			const target = await realpath(current);
			if (!isPathWithinRoot(target, rootPath)) {
				throw new Error("This file is outside the session's working, session and temporary directories.");
			}
		}
	}
}

export async function resolveArtifactFile(rawPath: unknown, roots: ArtifactRoots): Promise<ResolvedArtifact> {
	const parsed = parseArtifactReference(rawPath, { allowParentTraversal: false });
	if (!parsed) {
		throw new Error("That is not a valid local file path.");
	}
	const official = await resolveOfficialRoots(roots);
	const projectRoot = official.find((r) => r.kind === "project");
	if (!projectRoot) {
		throw new Error("This session has no valid working folder.");
	}
	const sessionRoot = official.find((r) => r.kind === "session") ?? null;
	const tempRoots = official.filter((r) => r.kind === "temp");

	const protectedScopes = await resolveCanonicalPaths([
		...(roots.homeDir ? [roots.homeDir] : []),
		...(roots.protectedPaths ?? []),
	]);
	const otherSessionRoots = (await resolveCanonicalPaths(roots.otherSessionDirs ?? [])).filter(
		(dir) => !sessionRoot || !isSamePath(dir, sessionRoot.path),
	);
	const otherProjectRoots = (await resolveCanonicalDirs(roots.otherProjectDirs ?? [])).filter(
		(dir) => !isSamePath(dir, projectRoot.path),
	);

	let candidate: string;
	let lexicallyInProject = false;
	let lexicallyInSession = false;
	if (!parsed.absolute) {
		const segments = parsed.raw.split("/").filter(Boolean);
		candidate = join(projectRoot.path, ...segments);
		try {
			await verifyNoEscapingSymlinkComponents(projectRoot.path, segments);
		} catch (error) {
			if (error instanceof Error && error.message.includes("outside the session")) throw error;
			throw new Error("This file no longer exists, or is not a regular file.");
		}
		lexicallyInProject = true;
	} else {
		candidate = resolve(parsed.raw);
		const rawProject = resolve(roots.cwd);
		const rawSession = resolve(roots.sessionDir);
		const parentCanonical = await canonicalPathBestEffort(dirname(candidate));
		lexicallyInProject =
			isPathWithinRoot(candidate, projectRoot.path) ||
			isPathWithinRoot(candidate, rawProject) ||
			(parentCanonical !== null && isPathWithinRoot(parentCanonical, projectRoot.path));
		lexicallyInSession =
			sessionRoot !== null &&
			(isPathWithinRoot(candidate, sessionRoot.path) ||
				isPathWithinRoot(candidate, rawSession) ||
				(parentCanonical !== null && isPathWithinRoot(parentCanonical, sessionRoot.path)));
	}

	let canonical: string;
	let fileStat: Awaited<ReturnType<typeof lstat>>;
	try {
		canonical = await realpath(candidate);
		fileStat = await lstat(canonical);
	} catch {
		throw new Error("This file no longer exists, or is not a regular file.");
	}

	if (!fileStat.isFile()) {
		throw new Error("This file no longer exists, or is not a regular file.");
	}

	// 1. Decide FIRST on the canonical physical path against protected FreeHandTS data scopes and
	//    other sessions across ALL roots and aliases before classifying any project or temp file.
	if (otherSessionRoots.some((dir) => isPathWithinRoot(canonical, dir))) {
		throw new Error("This file is outside the session's working, session and temporary directories.");
	}

	const inCurrentSession = sessionRoot !== null && isPathWithinRoot(canonical, sessionRoot.path);
	const isCurrentSessionArtifact =
		inCurrentSession && isExplicitCurrentSessionArtifact(canonical, sessionRoot.path);
	const inProtectedScope = protectedScopes.some((scope) => isPathWithinRoot(canonical, scope));

	if (inProtectedScope || inCurrentSession) {
		if (!isCurrentSessionArtifact || !sessionRoot) {
			throw new Error("This file is outside the session's working, session and temporary directories.");
		}
		if (lexicallyInProject && !lexicallyInSession && !isPathWithinRoot(canonical, projectRoot.path)) {
			throw new Error("This file is outside the session's working, session and temporary directories.");
		}
		if (fileStat.nlink !== 1) {
			throw new Error("This file is unavailable inside the current project.");
		}
		const canOpen = canOpenPath(canonical, fileStat.mode);
		const ext = extname(canonical).toLowerCase();
		return {
			path: canonical,
			displayPath: formatDisplayPath(canonical, sessionRoot),
			name: basename(canonical),
			rootKind: sessionRoot.kind,
			rootPath: sessionRoot.path,
			size: fileStat.size,
			canOpen,
			canPreview: canOpen && process.platform === "darwin" && PREVIEW_EXTENSIONS.has(ext),
			revealLabel: process.platform === "darwin" ? "Show in Finder" : "Show in folder",
		};
	}

	// 2. Enforce root containment on the canonical path:
	//    - Paths lexically inside session/project (including via aliases) must stay inside that root.
	//    - Remaining absolute paths must resolve inside projectRoot, a live registered sibling Git
	//      worktree of projectRoot's repository, or tempRoots.
	let finalRoot: CanonicalRoot | null = null;
	let isRelatedWorktree = false;
	if (lexicallyInSession) {
		// Any valid file staying within sessionRoot was handled in step 1; reaching here means symlink escape.
		finalRoot = null;
	} else if (!parsed.absolute || lexicallyInProject) {
		if (isPathWithinRoot(canonical, projectRoot.path)) finalRoot = projectRoot;
	} else if (isPathWithinRoot(canonical, projectRoot.path)) {
		finalRoot = projectRoot;
	} else {
		const relatedRoot = findRelatedWorktreeRoot(projectRoot.path, canonical);
		if (relatedRoot) {
			finalRoot = { kind: "project", path: relatedRoot };
			isRelatedWorktree = true;
		} else {
			for (const root of tempRoots) {
				if (isPathWithinRoot(canonical, root.path)) {
					finalRoot = root;
					break;
				}
			}
		}
	}

	if (!finalRoot) {
		throw new Error(
			"This file is outside the session's working directory, its Git worktrees, and the session or temporary directories.",
		);
	}

	// 3. Enforce known project ownership so temp fallback (or a temp-root project) never crosses
	//    into another registered project or another session's working directory.
	if (finalRoot.kind === "temp") {
		if (otherProjectRoots.some((dir) => isPathWithinRoot(canonical, dir))) {
			throw new Error(
				"This file is outside the session's working directory, its Git worktrees, and the session or temporary directories.",
			);
		}
		if (fileStat.nlink !== 1) {
			throw new Error("This file is unavailable inside the current project.");
		}
		const relSegments = relative(finalRoot.path, canonical).split(/[\\/]+/u).filter(Boolean);
		if (relSegments.some((segment) => segment.toLowerCase() === ".git")) {
			throw new Error("This file is unavailable inside the current project.");
		}
	}

	// 4. Block .git internal files, multi-link hardlinks, and cross-project reads when project is a temp root.
	if (finalRoot.kind === "project") {
		if (
			!isRelatedWorktree &&
			tempRoots.some((tempRoot) => isSamePath(projectRoot.path, tempRoot.path)) &&
			otherProjectRoots.some((dir) => isPathWithinRoot(canonical, dir))
		) {
			throw new Error(
				"This file is outside the session's working directory, its Git worktrees, and the session or temporary directories.",
			);
		}
		if (fileStat.nlink !== 1) {
			throw new Error("This file is unavailable inside the current project.");
		}
		const relSegments = relative(finalRoot.path, canonical).split(/[\\/]+/u).filter(Boolean);
		if (relSegments.some((segment) => segment.toLowerCase() === ".git")) {
			throw new Error("This file is unavailable inside the current project.");
		}
	}

	const canOpen = canOpenPath(canonical, fileStat.mode);
	const ext = extname(canonical).toLowerCase();
	return {
		path: canonical,
		displayPath: isRelatedWorktree ? canonical : formatDisplayPath(canonical, finalRoot),
		name: basename(canonical),
		rootKind: finalRoot.kind,
		rootPath: finalRoot.path,
		size: fileStat.size,
		canOpen,
		canPreview: canOpen && process.platform === "darwin" && PREVIEW_EXTENSIONS.has(ext),
		revealLabel: process.platform === "darwin" ? "Show in Finder" : "Show in folder",
	};
}

async function readBoundedBytes(filePath: string, maxBytes: number): Promise<{ readonly bytes: Buffer; readonly size: number }> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let handle: FileHandle | null = null;
	try {
		handle = await open(filePath, flags);
		const stat = await handle.stat();
		if (!stat.isFile()) {
			throw new Error("This file no longer exists, or is not a regular file.");
		}
		if (stat.size > maxBytes) {
			throw new RangeError(`File exceeds limit of ${maxBytes} bytes.`);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const chunkSize = Math.min(Math.max(stat.size, 4096), READ_CHUNK_BYTES);
		const buffer = Buffer.allocUnsafe(chunkSize);
		for (;;) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxBytes) {
				throw new RangeError(`File grew beyond limit of ${maxBytes} bytes.`);
			}
			chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
		}
		return { bytes: Buffer.concat(chunks, total), size: total };
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

export async function readArtifactImage(rawPath: unknown, roots: ArtifactRoots): Promise<ArtifactImage> {
	const resolved = await resolveArtifactFile(rawPath, roots);
	if (resolved.size > MAX_REPLY_IMAGE_BYTES) {
		throw new Error("The image is too large to display inline (limit 20 MB).");
	}
	let data: { readonly bytes: Buffer; readonly size: number };
	try {
		data = await readBoundedBytes(resolved.path, MAX_REPLY_IMAGE_BYTES);
	} catch (error) {
		if (error instanceof RangeError) {
			throw new Error("The image is too large to display inline (limit 20 MB).");
		}
		throw new Error("This image could not be read.");
	}
	const mime = imageMime(data.bytes);
	if (!mime) {
		throw new Error("That file is not a supported raster image.");
	}
	return {
		kind: "image",
		...makeArtifactMeta({ ...resolved, size: data.size }),
		mime,
		dataUrl: `data:${mime};base64,${data.bytes.toString("base64")}`,
	};
}

export function parseDelimitedTable(
	text: string,
	delimiter: "," | "\t",
	maxRows = MAX_TABLE_ROWS,
	maxCols = MAX_TABLE_COLS,
): { readonly rows: readonly (readonly string[])[]; readonly truncated: boolean } {
	const rows: string[][] = [];
	let truncated = false;
	let row: string[] = [];
	let field = "";
	let inQuotes = false;
	let i = 0;

	const pushField = () => {
		if (row.length < maxCols) row.push(field);
		else truncated = true;
		field = "";
	};

	const pushRow = () => {
		pushField();
		if (rows.length < maxRows) {
			rows.push(row);
		} else {
			truncated = true;
		}
		row = [];
	};

	while (i < text.length) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 2;
				} else {
					inQuotes = false;
					i += 1;
				}
			} else {
				field += ch;
				i += 1;
			}
			continue;
		}
		if (ch === '"' && field.length === 0) {
			inQuotes = true;
			i += 1;
			continue;
		}
		if (ch === delimiter) {
			pushField();
			i += 1;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			pushRow();
			if (ch === "\r" && text[i + 1] === "\n") i += 2;
			else i += 1;
			if (rows.length >= maxRows && i < text.length) {
				truncated = true;
				break;
			}
			continue;
		}
		field += ch;
		i += 1;
	}
	if ((field.length > 0 || row.length > 0) && rows.length < maxRows) {
		pushRow();
	} else if (field.length > 0 || row.length > 0) {
		truncated = true;
	}
	return { rows, truncated };
}

function decodeSafeUtf8Text(bytes: Buffer): string | null {
	const body = bytes.length >= 3 && bytes.subarray(0, 3).equals(UTF8_BOM) ? bytes.subarray(3) : bytes;
	let text: string;
	try {
		text = UTF8_DECODER.decode(body);
	} catch {
		return null;
	}
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code < 32 && code !== 9 && code !== 10 && code !== 12 && code !== 13) {
			return null;
		}
	}
	return text;
}

export async function readArtifactPreview(rawPath: unknown, roots: ArtifactRoots): Promise<ArtifactPreview> {
	const resolved = await resolveArtifactFile(rawPath, roots);
	const meta = makeArtifactMeta(resolved);
	const ext = extname(resolved.path).toLowerCase();

	if (BINARY_DOCUMENT_EXTENSIONS.has(ext)) {
		return {
			kind: "unsupported",
			...meta,
			reason: "This document type has no inline preview. Save a copy or open it with an app instead.",
		};
	}

	if (ext === ".pdf") {
		if (resolved.size > MAX_PDF_PREVIEW_BYTES) {
			return {
				kind: "unsupported",
				...meta,
				reason: "PDF preview is limited to 30 MB. Save a copy or open it with an app instead.",
			};
		}
		let data: { readonly bytes: Buffer; readonly size: number };
		try {
			data = await readBoundedBytes(resolved.path, MAX_PDF_PREVIEW_BYTES);
		} catch (error) {
			if (error instanceof RangeError) {
				return {
					kind: "unsupported",
					...meta,
					reason: "PDF preview is limited to 30 MB. Save a copy or open it with an app instead.",
				};
			}
			throw new Error("This file could not be read.");
		}
		if (data.bytes.length < 5 || !data.bytes.subarray(0, 5).equals(PDF_MAGIC)) {
			return {
				kind: "unsupported",
				...meta,
				size: data.size,
				reason: "This file does not look like a valid PDF document.",
			};
		}
		return {
			kind: "pdf",
			...meta,
			size: data.size,
			bytes: new Uint8Array(data.bytes),
		};
	}

	if (IMAGE_EXTENSIONS.has(ext)) {
		if (resolved.size > MAX_INSPECTOR_IMAGE_BYTES) {
			return {
				kind: "unsupported",
				...meta,
				reason: "This image is too large to preview (limit 4 MB). Save a copy or open it with an app instead.",
			};
		}
		let data: { readonly bytes: Buffer; readonly size: number };
		try {
			data = await readBoundedBytes(resolved.path, MAX_INSPECTOR_IMAGE_BYTES);
		} catch (error) {
			if (error instanceof RangeError) {
				return {
					kind: "unsupported",
					...meta,
					reason: "This image is too large to preview (limit 4 MB). Save a copy or open it with an app instead.",
				};
			}
			throw new Error("This file could not be read.");
		}
		const mime = imageMime(data.bytes);
		if (!mime) {
			return {
				kind: "unsupported",
				...meta,
				size: data.size,
				reason: "This file's contents do not match a supported raster image.",
			};
		}
		return {
			kind: "image",
			...meta,
			size: data.size,
			mime,
			dataUrl: `data:${mime};base64,${data.bytes.toString("base64")}`,
		};
	}

	if (resolved.size > MAX_TEXT_PREVIEW_BYTES) {
		return {
			kind: "unsupported",
			...meta,
			reason: "This file is too large to preview (limit 2 MB). Save a copy or open it with an app instead.",
		};
	}

	let data: { readonly bytes: Buffer; readonly size: number };
	try {
		data = await readBoundedBytes(resolved.path, MAX_TEXT_PREVIEW_BYTES);
	} catch (error) {
		if (error instanceof RangeError) {
			return {
				kind: "unsupported",
				...meta,
				reason: "This file is too large to preview (limit 2 MB). Save a copy or open it with an app instead.",
			};
		}
		throw new Error("This file could not be read.");
	}

	const text = decodeSafeUtf8Text(data.bytes);
	if (text === null) {
		return {
			kind: "unsupported",
			...meta,
			size: data.size,
			reason: "This is a binary file or not UTF-8 text. Save a copy or open it with an app instead.",
		};
	}

	if (SOURCE_ONLY_EXTENSIONS.has(ext)) {
		return {
			kind: "text",
			...meta,
			size: data.size,
			text,
			sourceOnly: true,
		};
	}

	if (MARKDOWN_EXTENSIONS.has(ext)) {
		return {
			kind: "markdown",
			...meta,
			size: data.size,
			text,
		};
	}

	if (ext === ".csv" || ext === ".tsv") {
		const delimiter: "," | "\t" = ext === ".tsv" ? "\t" : ",";
		const table = parseDelimitedTable(text, delimiter);
		return {
			kind: "table",
			...meta,
			size: data.size,
			delimiter,
			rows: table.rows,
			truncated: table.truncated,
			text,
		};
	}

	return {
		kind: "text",
		...meta,
		size: data.size,
		text,
		sourceOnly: false,
	};
}

export async function readArtifactExportBytes(rawPath: unknown, roots: ArtifactRoots): Promise<{
	readonly resolved: ResolvedArtifact;
	readonly bytes: Buffer;
}> {
	const resolved = await resolveArtifactFile(rawPath, roots);
	if (resolved.size > MAX_EXPORT_BYTES) {
		throw new Error("This file is too large to export in-app (limit 100 MB).");
	}
	try {
		const { bytes } = await readBoundedBytes(resolved.path, MAX_EXPORT_BYTES);
		return { resolved, bytes };
	} catch (error) {
		if (error instanceof RangeError) {
			throw new Error("This file is too large to export in-app (limit 100 MB).");
		}
		throw new Error("This file could not be read for export.");
	}
}

export async function readArtifactImageBytes(rawPath: unknown, roots: ArtifactRoots): Promise<{
	readonly resolved: ResolvedArtifact;
	readonly mime: string;
	readonly bytes: Buffer;
}> {
	const resolved = await resolveArtifactFile(rawPath, roots);
	const ext = extname(resolved.path).toLowerCase();
	if (!IMAGE_EXTENSIONS.has(ext)) {
		throw new Error("Not a supported raster image.");
	}
	if (resolved.size > MAX_REPLY_IMAGE_BYTES) {
		throw new Error("This image is too large to preview.");
	}
	let data: { readonly bytes: Buffer; readonly size: number };
	try {
		data = await readBoundedBytes(resolved.path, MAX_REPLY_IMAGE_BYTES);
	} catch (error) {
		if (error instanceof RangeError) {
			throw new Error("This image is too large to preview.");
		}
		throw new Error("This image could not be read.");
	}
	const mime = imageMime(data.bytes);
	if (!mime) {
		throw new Error("This file's contents do not match a supported raster image.");
	}
	return { resolved, mime, bytes: data.bytes };
}

export async function readArtifactPdfBytes(rawPath: unknown, roots: ArtifactRoots): Promise<{
	readonly resolved: ResolvedArtifact;
	readonly bytes: Buffer;
}> {
	const resolved = await resolveArtifactFile(rawPath, roots);
	const ext = extname(resolved.path).toLowerCase();
	if (ext !== ".pdf") {
		throw new Error("Not a PDF document.");
	}
	if (resolved.size > MAX_PDF_PREVIEW_BYTES) {
		throw new Error("PDF preview is limited to 30 MB.");
	}
	let data: { readonly bytes: Buffer; readonly size: number };
	try {
		data = await readBoundedBytes(resolved.path, MAX_PDF_PREVIEW_BYTES);
	} catch (error) {
		if (error instanceof RangeError) {
			throw new Error("PDF preview is limited to 30 MB.");
		}
		throw new Error("This PDF could not be read.");
	}
	if (data.bytes.length < 5 || !data.bytes.subarray(0, 5).equals(PDF_MAGIC)) {
		throw new Error("This file does not look like a valid PDF document.");
	}
	return { resolved, bytes: data.bytes };
}
