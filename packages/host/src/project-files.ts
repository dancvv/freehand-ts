import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, opendir, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { withFileLock } from "@freehandts/core";
import {
	discoverSkills,
	folderTrust,
	isModelInvocationEnabled,
	parseSkillFrontMatter,
	projectInstructionFiles,
	skillDirs,
	type DiscoveredSkill,
} from "./session.js";

export interface WorkspaceFileEntry {
	readonly kind: "directory" | "file";
	readonly path: string;
}

export interface WorkspaceFileResults {
	readonly entries: readonly WorkspaceFileEntry[];
	readonly truncated: boolean;
}

export type WorkspaceFilePreview =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "image"; readonly dataUrl: string };

export interface InstructionScope {
	readonly cwd: string;
	readonly homeDir: string;
	readonly projectEnabled: boolean;
}

export interface InstructionEntry {
	readonly kind: "user" | "project" | "skill";
	readonly path: string;
	readonly name: string;
	readonly eligible: boolean;
	readonly detail: string;
}

export type WorkspaceRuleName = "AGENTS.md" | "CLAUDE.md";

export interface WorkspaceRuleDocument {
	readonly name: WorkspaceRuleName;
	readonly text: string;
	readonly version: string | null;
}

export interface WorkspaceRuleExpectation {
	readonly name: WorkspaceRuleName;
	readonly version: string | null;
}

const MAX_RELATIVE_PATH_LENGTH = 4096;
const MAX_TEXT_BYTES = 128 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_RULE_BYTES = 128 * 1024;
const MAX_LIST_ENTRIES = 500;
const MAX_LIST_SCAN = 4_000;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_CANDIDATES = 800;
const MAX_SEARCH_VISITED_ENTRIES = 10_000;
const MAX_SEARCH_VISITED_DIRS = 1_500;
const MAX_SEARCH_DEPTH = 32;
const READ_CHUNK_BYTES = 64 * 1024;

const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");
const JPEG_MAGIC = Buffer.from("ffd8ff", "hex");
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const TEXT_EXTENSIONS = new Set([
	".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".log",
	".css", ".js", ".ts", ".jsx", ".tsx", ".py", ".rs", ".go", ".java", ".sql", ".sh",
]);

const IMAGE_FORMATS = new Map<string, { readonly mime: string; readonly matches: (bytes: Buffer) => boolean }>([
	[".png", { mime: "image/png", matches: (bytes) => bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC) }],
	[".jpg", { mime: "image/jpeg", matches: (bytes) => bytes.length >= 3 && bytes.subarray(0, 3).equals(JPEG_MAGIC) }],
	[".jpeg", { mime: "image/jpeg", matches: (bytes) => bytes.length >= 3 && bytes.subarray(0, 3).equals(JPEG_MAGIC) }],
	[".gif", { mime: "image/gif", matches: (bytes) => bytes.length >= 6 && /^(GIF87a|GIF89a)$/.test(bytes.toString("ascii", 0, 6)) }],
	[".webp", { mime: "image/webp", matches: (bytes) => bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" }],
]);

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const WIN32_ILLEGAL_COMPONENT_PATTERN = /[<>:"|?*]/u;
const WIN32_TRAILING_DOT_OR_SPACE_PATTERN = /[. ]$/u;
const WIN32_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

class WorkspaceFileAccessError extends Error {
	public readonly reason: "unavailable" | "too_large" | "changed";

	public constructor(reason: "unavailable" | "too_large" | "changed", message: string) {
		super(message);
		this.reason = reason;
	}
}

interface VerifiedFileRead {
	readonly path: string;
	readonly bytes: Buffer;
	readonly stats: BigIntStats;
}

type RuleEntryProbe =
	| { readonly kind: "missing" }
	| { readonly kind: "directory" }
	| { readonly kind: "file"; readonly path: string; readonly stats: BigIntStats };

function unavailableError(): WorkspaceFileAccessError {
	return new WorkspaceFileAccessError("unavailable", "This file is unavailable inside the current project.");
}

function isErrnoError(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

function pathPrefix(base: string): string {
	return base.endsWith(sep) ? base : base + sep;
}

function isInsideRoot(root: string, candidate: string): boolean {
	return candidate.startsWith(pathPrefix(root));
}

function isSameOrInside(base: string, candidate: string): boolean {
	return candidate === base || candidate.startsWith(pathPrefix(base));
}

function comparePaths(a: string, b: string): number {
	const aLower = a.toLowerCase();
	const bLower = b.toLowerCase();
	if (aLower < bLower) return -1;
	if (aLower > bLower) return 1;
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

function isSafePathComponent(part: string): boolean {
	if (!part || part === "." || part === "..") return false;
	if (part.toLowerCase() === ".git") return false;
	if (part.includes("/") || part.includes("\\") || CONTROL_CHAR_PATTERN.test(part)) return false;
	if (process.platform === "win32" && (
		WIN32_ILLEGAL_COMPONENT_PATTERN.test(part)
		|| WIN32_TRAILING_DOT_OR_SPACE_PATTERN.test(part)
		|| WIN32_RESERVED_NAME_PATTERN.test(part)
	)) {
		return false;
	}
	return true;
}

function parseRelativePath(value: unknown, allowEmpty: boolean): readonly string[] {
	if (typeof value !== "string") {
		throw unavailableError();
	}
	if (value.length === 0) {
		if (allowEmpty) return [];
		throw unavailableError();
	}
	if (
		value.length > MAX_RELATIVE_PATH_LENGTH
		|| CONTROL_CHAR_PATTERN.test(value)
		|| value.includes("\\")
		|| value.startsWith("/")
		|| isAbsolute(value)
	) {
		throw unavailableError();
	}
	const components = value.split("/");
	for (const part of components) {
		if (!isSafePathComponent(part)) {
			throw unavailableError();
		}
	}
	return components;
}

function validateAbsoluteDirectoryInput(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000") || !isAbsolute(value)) {
		throw new Error(`${label} must be an explicit absolute path.`);
	}
	return value;
}

async function resolveWorkspaceRoot(cwd: string): Promise<string> {
	validateAbsoluteDirectoryInput(cwd, "Workspace directory");
	try {
		const canonical = await realpath(cwd);
		const rootStat = await lstat(canonical, { bigint: true });
		if (!rootStat.isDirectory()) {
			throw new Error("Workspace directory is unavailable.");
		}
		return canonical;
	} catch {
		throw new Error("Workspace directory is unavailable.");
	}
}

async function verifyDirectoryInRoot(root: string, components: readonly string[]): Promise<{ readonly path: string; readonly stats: BigIntStats }> {
	let current = root;
	try {
		const rootStat = await lstat(root, { bigint: true });
		if (!rootStat.isDirectory()) {
			throw unavailableError();
		}
		let currentStat = rootStat;
		for (const part of components) {
			current = join(current, part);
			currentStat = await lstat(current, { bigint: true });
			if (!currentStat.isDirectory()) {
				throw unavailableError();
			}
			const canonical = await realpath(current);
			if (!isInsideRoot(root, canonical)) {
				throw unavailableError();
			}
		}
		return { path: current, stats: currentStat };
	} catch (error) {
		if (error instanceof WorkspaceFileAccessError) throw error;
		throw unavailableError();
	}
}

async function verifyRegularFilePathInRoot(root: string, components: readonly string[]): Promise<{ readonly path: string; readonly stats: BigIntStats }> {
	if (components.length === 0) {
		throw unavailableError();
	}
	await verifyDirectoryInRoot(root, components.slice(0, -1));
	const filePath = join(root, ...components);
	try {
		const fileStat = await lstat(filePath, { bigint: true });
		if (!fileStat.isFile() || fileStat.nlink !== 1n) {
			throw unavailableError();
		}
		const canonical = await realpath(filePath);
		if (!isInsideRoot(root, canonical)) {
			throw unavailableError();
		}
		return { path: filePath, stats: fileStat };
	} catch (error) {
		if (error instanceof WorkspaceFileAccessError) throw error;
		throw unavailableError();
	}
}

async function readHandleBounded(
	handle: FileHandle,
	maxBytes: number,
	expectedSize: bigint,
	prefix = false,
): Promise<Buffer> {
	if (!prefix && expectedSize > BigInt(maxBytes)) {
		throw new WorkspaceFileAccessError("too_large", "This file is too large to read.");
	}
	const chunks: Buffer[] = [];
	let total = 0;
	if (prefix) {
		const targetBytes = expectedSize < BigInt(maxBytes) ? Number(expectedSize) : maxBytes;
		while (total < targetBytes) {
			const remaining = targetBytes - total;
			const toRead = Math.min(READ_CHUNK_BYTES, remaining);
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await handle.read(buf, 0, toRead, total);
			if (bytesRead === 0) break;
			total += bytesRead;
			chunks.push(buf.subarray(0, bytesRead));
		}
		if (total !== targetBytes) {
			throw new WorkspaceFileAccessError("changed", "This file changed while being read.");
		}
	} else {
		while (total <= maxBytes) {
			const remaining = maxBytes + 1 - total;
			const toRead = Math.min(READ_CHUNK_BYTES, remaining);
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await handle.read(buf, 0, toRead, total);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxBytes) {
				throw new WorkspaceFileAccessError("too_large", "This file is too large to read.");
			}
			chunks.push(buf.subarray(0, bytesRead));
		}
		if (BigInt(total) !== expectedSize) {
			throw new WorkspaceFileAccessError("changed", "This file changed while being read.");
		}
	}
	const first = chunks[0];
	return chunks.length === 1 && first ? first : Buffer.concat(chunks, total);
}

async function readVerifiedFileInRoot(
	root: string,
	components: readonly string[],
	maxBytes: number,
	options?: { readonly prefix?: boolean },
): Promise<VerifiedFileRead> {
	const before = await verifyRegularFilePathInRoot(root, components);
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let handle: FileHandle;
	try {
		handle = await open(before.path, flags);
	} catch {
		throw unavailableError();
	}
	try {
		const fdStat = await handle.stat({ bigint: true });
		const current = await verifyRegularFilePathInRoot(root, components);
		if (
			!fdStat.isFile()
			|| fdStat.nlink !== 1n
			|| before.stats.ino !== fdStat.ino
			|| before.stats.dev !== fdStat.dev
			|| current.stats.ino !== fdStat.ino
			|| current.stats.dev !== fdStat.dev
		) {
			throw unavailableError();
		}
		const bytes = await readHandleBounded(handle, maxBytes, fdStat.size, options?.prefix === true);
		const postStat = await handle.stat({ bigint: true });
		if (
			!postStat.isFile()
			|| postStat.nlink !== 1n
			|| postStat.ino !== fdStat.ino
			|| postStat.dev !== fdStat.dev
			|| postStat.size !== fdStat.size
			|| postStat.mtimeNs !== fdStat.mtimeNs
			|| postStat.ctimeNs !== fdStat.ctimeNs
		) {
			throw new WorkspaceFileAccessError("changed", "This file changed while being read.");
		}
		const after = await verifyRegularFilePathInRoot(root, components);
		if (after.stats.ino !== fdStat.ino || after.stats.dev !== fdStat.dev) {
			throw new WorkspaceFileAccessError("changed", "This file changed while being read.");
		}
		return { path: before.path, bytes, stats: postStat };
	} finally {
		await handle.close();
	}
}

function hasUtf8Bom(bytes: Buffer): boolean {
	return bytes.length >= UTF8_BOM.length && bytes.subarray(0, UTF8_BOM.length).equals(UTF8_BOM);
}

function decodeStrictUtf8NoNul(bytes: Buffer, binaryMessage: string, utf8Message: string): string {
	if (bytes.includes(0)) {
		throw new Error(binaryMessage);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new Error(utf8Message);
	}
}

function encodeStrictUtf8NoNul(text: string, maxBytes: number): Buffer {
	if (typeof text !== "string") {
		throw new Error("Rule content must be a string.");
	}
	if (text.includes("\u0000")) {
		throw new Error("Rule content cannot contain NUL bytes.");
	}
	if (Buffer.byteLength(text, "utf8") > maxBytes) {
		throw new Error("Rule content exceeds the maximum allowed size.");
	}
	const encoded = Buffer.from(text, "utf8");
	if (encoded.byteLength > maxBytes) {
		throw new Error("Rule content exceeds the maximum allowed size.");
	}
	if (encoded.includes(0)) {
		throw new Error("Rule content cannot contain NUL bytes.");
	}
	let roundTrip: string;
	try {
		roundTrip = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded);
	} catch {
		throw new Error("Rule content must be valid UTF-8 text.");
	}
	if (roundTrip !== text) {
		throw new Error("Rule content must be valid UTF-8 text.");
	}
	return encoded;
}

const SEARCH_SKIP_DIRS = new Set([
	"node_modules",
	".cache",
	"dist",
	"build",
	"coverage",
	".next",
	".nuxt",
	".output",
	".parcel-cache",
	".pnpm-store",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".svelte-kit",
	".turbo",
	".venv",
	".vite",
	".yarn",
	"__pycache__",
	"target",
]);

interface DirectoryEntryInfo {
	readonly name: string;
	isBlockDevice(): boolean;
	isCharacterDevice(): boolean;
	isDirectory(): boolean;
	isFIFO(): boolean;
	isFile(): boolean;
	isSocket(): boolean;
	isSymbolicLink(): boolean;
}

interface ScanBudget {
	visitedEntries: number;
	readonly maxEntries: number;
}

interface VerifiedDirectoryScanResult {
	readonly budgetExceeded: boolean;
	readonly stopped: boolean;
}

type DirentKind = "directory" | "file" | "unknown" | "skip";

function classifyDirent(dirent: DirectoryEntryInfo): DirentKind {
	if (dirent.isSymbolicLink()) return "skip";
	if (dirent.isDirectory()) return "directory";
	if (dirent.isFile()) return "file";
	if (
		dirent.isBlockDevice()
		|| dirent.isCharacterDevice()
		|| dirent.isFIFO()
		|| dirent.isSocket()
	) {
		return "skip";
	}
	return "unknown";
}

async function verifyDirectoryEntryInRoot(
	root: string,
	fullPath: string,
	hint: DirentKind,
): Promise<"directory" | "file" | null> {
	if (hint === "skip") return null;
	const entryStat = await lstat(fullPath, { bigint: true }).catch(() => null);
	if (!entryStat || entryStat.isSymbolicLink()) return null;

	let kind: "directory" | "file" | null = null;
	if (entryStat.isDirectory()) {
		kind = "directory";
	} else if (entryStat.isFile() && entryStat.nlink === 1n) {
		kind = "file";
	}
	if (!kind) return null;

	const canonical = await realpath(fullPath).catch(() => null);
	if (!canonical || !isInsideRoot(root, canonical)) return null;
	return kind;
}

async function verifyRegularCandidateInRoot(
	root: string,
	fullPath: string,
	existingStat?: BigIntStats | null,
): Promise<boolean> {
	const fileStat = existingStat ?? await lstat(fullPath, { bigint: true }).catch(() => null);
	if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1n) {
		return false;
	}
	const canonical = await realpath(fullPath).catch(() => null);
	return Boolean(canonical && isInsideRoot(root, canonical));
}

async function scanVerifiedDirectory(
	root: string,
	components: readonly string[],
	budget: ScanBudget,
	onEntry: (entry: DirectoryEntryInfo, dirPath: string) => Promise<"continue" | "stop"> | "continue" | "stop",
): Promise<VerifiedDirectoryScanResult> {
	const beforeDir = await verifyDirectoryInRoot(root, components);
	let dir: Awaited<ReturnType<typeof opendir>>;
	try {
		dir = await opendir(beforeDir.path);
	} catch {
		throw unavailableError();
	}

	let budgetExceeded = false;
	let stopped = false;
	try {
		while (true) {
			let dirent: DirectoryEntryInfo | null;
			try {
				dirent = await dir.read();
			} catch {
				throw unavailableError();
			}
			if (!dirent) break;

			budget.visitedEntries += 1;
			if (budget.visitedEntries > budget.maxEntries) {
				budgetExceeded = true;
				break;
			}

			if (!isSafePathComponent(dirent.name)) continue;

			const action = await onEntry(dirent, beforeDir.path);
			if (action === "stop") {
				stopped = true;
				break;
			}
		}
	} finally {
		await dir.close();
	}

	const afterDir = await verifyDirectoryInRoot(root, components);
	if (afterDir.stats.ino !== beforeDir.stats.ino || afterDir.stats.dev !== beforeDir.stats.dev) {
		throw unavailableError();
	}

	return { budgetExceeded, stopped };
}

export async function listWorkspaceDirectory(cwd: string, directory: string): Promise<WorkspaceFileResults> {
	const root = await resolveWorkspaceRoot(cwd);
	const components = parseRelativePath(directory, true);
	const prefixRel = components.join("/");
	const entries: WorkspaceFileEntry[] = [];
	const budget: ScanBudget = { visitedEntries: 0, maxEntries: MAX_LIST_SCAN };
	let truncated = false;

	const scan = await scanVerifiedDirectory(root, components, budget, async (dirent, dirPath) => {
		const hint = classifyDirent(dirent);
		if (hint === "skip") return "continue";

		const kind = await verifyDirectoryEntryInRoot(root, join(dirPath, dirent.name), hint);
		if (!kind) return "continue";

		if (entries.length >= MAX_LIST_ENTRIES) {
			truncated = true;
			return "stop";
		}

		const relPath = prefixRel ? `${prefixRel}/${dirent.name}` : dirent.name;
		entries.push({ kind, path: relPath });
		return "continue";
	});

	if (scan.budgetExceeded) {
		truncated = true;
	}

	entries.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
		return comparePaths(a.path, b.path);
	});

	return { entries, truncated };
}

function rankSearchMatch(relPath: string, needle: string): number {
	if (!needle) return 0;
	const lowerPath = relPath.toLowerCase();
	const lastSlash = lowerPath.lastIndexOf("/");
	const lowerBase = lastSlash >= 0 ? lowerPath.slice(lastSlash + 1) : lowerPath;
	if (lowerBase === needle) return 0;
	if (lowerBase.startsWith(needle)) return 1;
	if (lowerBase.includes(needle)) return 2;
	if (lowerPath.startsWith(needle)) return 3;
	return 4;
}

export async function searchWorkspaceFiles(cwd: string, query: string): Promise<WorkspaceFileResults> {
	const root = await resolveWorkspaceRoot(cwd);
	if (typeof query !== "string") {
		throw new Error("Search query must be a string.");
	}
	if (query.includes("\u0000")) {
		return { entries: [], truncated: false };
	}
	const needle = query.trim().toLowerCase();

	interface SearchDirNode {
		readonly components: readonly string[];
		readonly relPath: string;
		readonly depth: number;
	}

	const queue: SearchDirNode[] = [{ components: [], relPath: "", depth: 0 }];
	const matches: WorkspaceFileEntry[] = [];
	const budget: ScanBudget = { visitedEntries: 0, maxEntries: MAX_SEARCH_VISITED_ENTRIES };
	let queueIndex = 0;
	let visitedDirs = 0;
	let truncated = false;
	let stop = false;

	while (queueIndex < queue.length && !stop) {
		if (visitedDirs >= MAX_SEARCH_VISITED_DIRS) {
			truncated = true;
			break;
		}
		const current = queue[queueIndex];
		queueIndex += 1;
		if (!current) continue;

		const localMatches: WorkspaceFileEntry[] = [];
		const localSubdirs: SearchDirNode[] = [];
		let localTruncated = false;
		let localStop = false;

		let scan: VerifiedDirectoryScanResult;
		try {
			scan = await scanVerifiedDirectory(root, current.components, budget, async (dirent, dirPath) => {
				const hint = classifyDirent(dirent);
				if (hint === "skip") return "continue";

				const name = dirent.name;
				const childRelPath = current.relPath ? `${current.relPath}/${name}` : name;
				const childFullPath = join(dirPath, name);

				let resolvedKind: "directory" | "file";
				let cachedStat: BigIntStats | null = null;
				if (hint === "unknown") {
					cachedStat = await lstat(childFullPath, { bigint: true }).catch(() => null);
					if (!cachedStat || cachedStat.isSymbolicLink()) return "continue";
					if (cachedStat.isDirectory()) {
						resolvedKind = "directory";
					} else if (cachedStat.isFile()) {
						resolvedKind = "file";
					} else {
						return "continue";
					}
				} else {
					resolvedKind = hint;
				}

				if (resolvedKind === "directory") {
					if (SEARCH_SKIP_DIRS.has(name.toLowerCase())) {
						return "continue";
					}
					if (current.depth + 1 > MAX_SEARCH_DEPTH) {
						const validDir = await verifyDirectoryEntryInRoot(root, childFullPath, "directory");
						if (validDir === "directory") {
							localTruncated = true;
						}
						return "continue";
					}
					localSubdirs.push({
						components: [...current.components, name],
						relPath: childRelPath,
						depth: current.depth + 1,
					});
					return "continue";
				}

				if (needle.length > 0 && !childRelPath.toLowerCase().includes(needle)) {
					return "continue";
				}

				const validFile = await verifyRegularCandidateInRoot(root, childFullPath, cachedStat);
				if (!validFile) return "continue";

				if (matches.length + localMatches.length >= MAX_SEARCH_CANDIDATES) {
					localTruncated = true;
					localStop = true;
					return "stop";
				}
				localMatches.push({ kind: "file", path: childRelPath });
				return "continue";
			});
		} catch (error) {
			if (current.depth === 0) {
				throw error instanceof WorkspaceFileAccessError ? error : unavailableError();
			}
			if (budget.visitedEntries > budget.maxEntries) {
				truncated = true;
				break;
			}
			continue;
		}

		visitedDirs += 1;
		for (const item of localMatches) {
			matches.push(item);
		}
		localSubdirs.sort((a, b) => comparePaths(a.relPath, b.relPath));
		for (const sub of localSubdirs) {
			queue.push(sub);
		}
		if (localTruncated || scan.budgetExceeded) {
			truncated = true;
		}
		if (localStop || scan.budgetExceeded) {
			stop = true;
		}
	}

	matches.sort((a, b) => {
		const rankDiff = rankSearchMatch(a.path, needle) - rankSearchMatch(b.path, needle);
		if (rankDiff !== 0) return rankDiff;
		if (a.path.length !== b.path.length) return a.path.length - b.path.length;
		return comparePaths(a.path, b.path);
	});

	if (matches.length > MAX_SEARCH_RESULTS) {
		truncated = true;
		return { entries: matches.slice(0, MAX_SEARCH_RESULTS), truncated };
	}

	return { entries: matches, truncated };
}

export async function previewWorkspaceFile(cwd: string, path: string): Promise<WorkspaceFilePreview> {
	const root = await resolveWorkspaceRoot(cwd);
	const components = parseRelativePath(path, false);
	const fileName = components[components.length - 1] ?? "";
	const extension = extname(fileName).toLowerCase();
	const image = IMAGE_FORMATS.get(extension);
	if (!image && !TEXT_EXTENSIONS.has(extension)) {
		await verifyRegularFilePathInRoot(root, components);
		throw new Error("This file type has no in-app preview.");
	}

	const maxBytes = image ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
	let verified: VerifiedFileRead;
	try {
		verified = await readVerifiedFileInRoot(root, components, maxBytes);
	} catch (error) {
		if (error instanceof WorkspaceFileAccessError) {
			if (error.reason === "too_large") {
				throw new Error("This file is too large to preview.");
			}
			if (error.reason === "changed") {
				throw new Error("This file changed while opening the preview.");
			}
			throw error;
		}
		throw unavailableError();
	}

	if (image) {
		if (!image.matches(verified.bytes)) {
			throw new Error("The image data does not match its file type.");
		}
		return {
			kind: "image",
			dataUrl: `data:${image.mime};base64,${verified.bytes.toString("base64")}`,
		};
	}

	const text = decodeStrictUtf8NoNul(
		verified.bytes,
		"This file does not contain plain text.",
		"This file does not contain UTF-8 text.",
	);
	return { kind: "text", text };
}

function validateHomeDir(homeDir: string): string {
	validateAbsoluteDirectoryInput(homeDir, "Home directory");
	return resolve(homeDir);
}

async function isScratchWorkspace(rawCwd: string, realCwd: string, resolvedHome: string): Promise<boolean> {
	const rawResolved = resolve(rawCwd);
	const candidateBases = new Set<string>([join(resolvedHome, "workspaces")]);

	const realHome = await realpath(resolvedHome).catch(() => null);
	if (realHome) {
		candidateBases.add(join(realHome, "workspaces"));
	}
	const realWorkspaces = await realpath(join(resolvedHome, "workspaces")).catch(() => null);
	if (realWorkspaces) {
		candidateBases.add(realWorkspaces);
	}

	for (const base of candidateBases) {
		if (isSameOrInside(base, realCwd) || isSameOrInside(base, rawResolved)) {
			return true;
		}
	}
	return false;
}

function isFolderTrustedForScope(rawCwd: string, realCwd: string, resolvedHome: string): boolean {
	const rawResolved = resolve(rawCwd);
	const direct = folderTrust(rawResolved, resolvedHome);
	const canonical = realCwd !== rawResolved ? folderTrust(realCwd, resolvedHome) : direct;
	if (direct === false || canonical === false) {
		return false;
	}
	return direct === true || canonical === true;
}

const MAX_SKILL_PREFIX_BYTES = 32 * 1024;
const MAX_SKILL_FRONTMATTER_CHARS = 8_000;
const MAX_SKILL_SCAN_ENTRIES = MAX_LIST_SCAN;

function trimIncompleteTrailingUtf8(bytes: Buffer): Buffer {
	if (bytes.length === 0) return bytes;
	let idx = bytes.length - 1;
	let contCount = 0;
	while (idx >= 0 && contCount < 3 && ((bytes[idx] ?? 0) & 0xc0) === 0x80) {
		idx -= 1;
		contCount += 1;
	}
	if (idx < 0) return bytes;
	const lead = bytes[idx] ?? 0;
	let expectedLen = 1;
	if ((lead & 0x80) === 0x00) expectedLen = 1;
	else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
	else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
	else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
	else return bytes;

	const actualLen = bytes.length - idx;
	return actualLen < expectedLen ? bytes.subarray(0, idx) : bytes;
}

function decodeUtf8PrefixNoNul(bytes: Buffer, truncated: boolean): string | null {
	if (bytes.includes(0)) return null;
	const decodable = truncated ? trimIncompleteTrailingUtf8(bytes) : bytes;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(decodable);
	} catch {
		return null;
	}
}

async function inspectProjectSkills(
	realCwd: string,
	resolvedHome: string,
	projectEnabled: boolean,
): Promise<readonly DiscoveredSkill[]> {
	const userSkillDirs = new Set(skillDirs(realCwd, { project: false, homeDir: resolvedHome }));
	const projectSkillDirs = skillDirs(realCwd, { project: true, homeDir: resolvedHome })
		.filter((dir) => !userSkillDirs.has(dir));

	const discovered: DiscoveredSkill[] = [];
	const budget: ScanBudget = { visitedEntries: 0, maxEntries: MAX_SKILL_SCAN_ENTRIES };

	for (const skillDir of projectSkillDirs) {
		if (budget.visitedEntries > budget.maxEntries) break;

		const parentDir = dirname(skillDir);
		const baseDir = dirname(parentDir);
		const containerName = basename(parentDir);
		const skillsDirName = basename(skillDir);
		if (!isSafePathComponent(containerName) || !isSafePathComponent(skillsDirName)) {
			continue;
		}

		const canonicalBase = await realpath(baseDir).catch(() => null);
		if (!canonicalBase) continue;

		const childDirs: string[] = [];
		try {
			await scanVerifiedDirectory(canonicalBase, [containerName, skillsDirName], budget, (dirent) => {
				const hint = classifyDirent(dirent);
				if (hint === "directory" || hint === "unknown") {
					childDirs.push(dirent.name);
				}
				return "continue";
			});
		} catch {
			continue;
		}

		childDirs.sort();

		for (const childName of childDirs) {
			const skillComponents = [containerName, skillsDirName, childName, "SKILL.md"] as const;
			const skillPath = join(canonicalBase, ...skillComponents);

			if (!projectEnabled) {
				const verified = await verifyRegularFilePathInRoot(canonicalBase, skillComponents).catch(() => null);
				if (!verified) continue;
				discovered.push({
					name: childName,
					description: "",
					path: skillPath,
					modelInvocation: true,
				});
				continue;
			}

			const readResult = await readVerifiedFileInRoot(
				canonicalBase,
				skillComponents,
				MAX_SKILL_PREFIX_BYTES,
				{ prefix: true },
			).catch(() => null);
			if (!readResult) continue;

			const truncated = BigInt(readResult.bytes.length) < readResult.stats.size;
			const decoded = decodeUtf8PrefixNoNul(readResult.bytes, truncated);
			if (decoded === null) continue;

			const meta = parseSkillFrontMatter(decoded.slice(0, MAX_SKILL_FRONTMATTER_CHARS));
			const name = meta["name"] || childName;
			const description = (meta["description"] ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
			const modelInvocation = isModelInvocationEnabled(meta["disable-model-invocation"]);
			discovered.push({
				name,
				description,
				path: skillPath,
				modelInvocation,
			});
		}
	}

	return discovered;
}

function formatSkillDetail(
	skill: DiscoveredSkill,
	origin: "user" | "project",
	eligible: boolean,
	options: {
		readonly manualOnly?: boolean;
		readonly overriddenBy?: string;
		readonly overridesUser?: boolean;
		readonly projectDisabled?: boolean;
	},
): string {
	const parts: string[] = [];
	if (origin === "user") {
		parts.push("User skill (read-only).");
		if (eligible) {
			parts.push("Eligible on the first user turn of an empty session.");
		} else if (options.manualOnly) {
			parts.push(`Manual invocation only (excluded from model context; invoke with /${skill.name}).`);
		} else if (options.overriddenBy) {
			parts.push(`Overridden by same-name project skill (${options.overriddenBy}).`);
		} else {
			parts.push("Overridden by a same-name project skill.");
		}
	} else {
		parts.push("Project skill (read-only).");
		if (eligible) {
			if (options.overridesUser) {
				parts.push("Overrides same-name user skill. Eligible on the first user turn of an empty session.");
			} else {
				parts.push("Eligible on the first user turn of an empty session.");
			}
		} else if (options.manualOnly) {
			if (options.overridesUser) {
				parts.push(`Overrides same-name user skill. Manual invocation only (excluded from model context; invoke with /${skill.name}).`);
			} else {
				parts.push(`Manual invocation only (excluded from model context; invoke with /${skill.name}).`);
			}
		} else if (options.projectDisabled) {
			parts.push("Ineligible while project instructions and skills are disabled.");
		} else {
			parts.push("Shadowed by another skill with the same name.");
		}
	}
	if (skill.description) {
		parts.push(skill.description);
	}
	return parts.join(" ");
}

export async function inspectWorkspaceInstructions(scope: InstructionScope): Promise<readonly InstructionEntry[]> {
	const realCwd = await resolveWorkspaceRoot(scope.cwd);
	const resolvedHome = validateHomeDir(scope.homeDir);
	const entries: InstructionEntry[] = [];

	const userInstructionsPath = join(resolvedHome, "AGENTS.md");
	const userStat = await stat(userInstructionsPath).catch(() => null);
	if (userStat?.isFile()) {
		entries.push({
			kind: "user",
			path: userInstructionsPath,
			name: "AGENTS.md",
			eligible: true,
			detail: "User rule (read-only). Eligible on the first user turn of an empty session.",
		});
	}

	const activeProjectFiles = projectInstructionFiles(realCwd);
	for (const filePath of activeProjectFiles) {
		const dir = dirname(filePath);
		const fileName = basename(filePath);
		const isLocal = dir === realCwd;
		const fallbackPath = fileName === "AGENTS.md" ? join(dir, "CLAUDE.md") : null;
		const fallbackStat = fallbackPath ? await stat(fallbackPath).catch(() => null) : null;
		const hasFallback = Boolean(fallbackStat?.isFile());

		const scopeLabel = isLocal ? "Workspace project rule" : "Ancestor project rule (read-only)";
		const precedenceNote = hasFallback ? "; takes precedence over CLAUDE.md in the same directory" : "";
		const eligibilityNote = scope.projectEnabled
			? ". Eligible on the first user turn of an empty session."
			: ". Ineligible while project instructions are disabled.";

		entries.push({
			kind: "project",
			path: filePath,
			name: fileName,
			eligible: scope.projectEnabled,
			detail: `${scopeLabel}${precedenceNote}${eligibilityNote}`,
		});

		if (fallbackPath && hasFallback) {
			entries.push({
				kind: "project",
				path: fallbackPath,
				name: "CLAUDE.md",
				eligible: false,
				detail: `${scopeLabel}; shadowed by AGENTS.md in the same directory.`,
			});
		}
	}

	const globalSkills = discoverSkills(realCwd, { project: false, homeDir: resolvedHome });
	const projectSkills = await inspectProjectSkills(realCwd, resolvedHome, scope.projectEnabled);

	const effectiveByName = new Map<string, DiscoveredSkill>();
	for (const skill of globalSkills) {
		effectiveByName.set(skill.name, skill);
	}
	if (scope.projectEnabled) {
		for (const skill of projectSkills) {
			effectiveByName.set(skill.name, skill);
		}
	}

	const globalByName = new Map(globalSkills.map((skill) => [skill.name, skill]));
	const seenSkillPaths = new Set<string>();

	for (const skill of globalSkills) {
		seenSkillPaths.add(skill.path);
		const winner = effectiveByName.get(skill.name);
		const active = winner?.path === skill.path;
		const eligible = active && skill.modelInvocation;
		entries.push({
			kind: "skill",
			path: skill.path,
			name: skill.name,
			eligible,
			detail: formatSkillDetail(skill, "user", eligible, {
				manualOnly: active && !skill.modelInvocation,
				overriddenBy: !active ? winner?.path : undefined,
			}),
		});
	}

	for (const skill of projectSkills) {
		if (seenSkillPaths.has(skill.path)) continue;
		seenSkillPaths.add(skill.path);
		const winner = effectiveByName.get(skill.name);
		const active = scope.projectEnabled && winner?.path === skill.path;
		const eligible = active && skill.modelInvocation;
		entries.push({
			kind: "skill",
			path: skill.path,
			name: skill.name,
			eligible,
			detail: formatSkillDetail(skill, "project", eligible, {
				manualOnly: active && !skill.modelInvocation,
				overridesUser: globalByName.has(skill.name),
				projectDisabled: !scope.projectEnabled,
			}),
		});
	}

	return entries;
}

function computeRuleVersion(stats: BigIntStats, bytes: Buffer): string {
	const hash = createHash("sha256").update(bytes).digest("hex");
	return `v1:${stats.dev.toString(16)}:${stats.ino.toString(16)}:${stats.size.toString(16)}:${stats.mtimeNs.toString(16)}:${stats.ctimeNs.toString(16)}:${hash}`;
}

async function ensureRuleEditingAllowed(scope: InstructionScope): Promise<{ readonly realCwd: string; readonly resolvedHome: string }> {
	const realCwd = await resolveWorkspaceRoot(scope.cwd);
	const resolvedHome = validateHomeDir(scope.homeDir);

	if (await isScratchWorkspace(scope.cwd, realCwd, resolvedHome)) {
		throw new Error("Scratch workspaces do not allow editing project rules.");
	}
	if (!scope.projectEnabled) {
		throw new Error("Project instructions are disabled for this session.");
	}
	if (!isFolderTrustedForScope(scope.cwd, realCwd, resolvedHome)) {
		throw new Error("Project folder is not trusted for editing rules.");
	}

	return { realCwd, resolvedHome };
}

async function probeRuleEntry(realCwd: string, name: WorkspaceRuleName): Promise<RuleEntryProbe> {
	const filePath = join(realCwd, name);
	let entryStat: BigIntStats;
	try {
		entryStat = await lstat(filePath, { bigint: true });
	} catch (error) {
		if (isErrnoError(error, "ENOENT")) {
			return { kind: "missing" };
		}
		throw new Error(`Project rule file ${name} is unavailable for safe editing.`);
	}

	if (entryStat.isDirectory()) {
		let canonical: string;
		try {
			canonical = await realpath(filePath);
		} catch {
			throw new Error(`Project rule file ${name} is unavailable for safe editing.`);
		}
		if (!isInsideRoot(realCwd, canonical)) {
			throw new Error(`Project rule file ${name} is outside the current project.`);
		}
		return { kind: "directory" };
	}

	if (!entryStat.isFile() || entryStat.nlink !== 1n) {
		throw new Error(`Project rule file ${name} is not a safe regular file.`);
	}

	let canonical: string;
	try {
		canonical = await realpath(filePath);
	} catch {
		throw new Error(`Project rule file ${name} is unavailable for safe editing.`);
	}
	if (!isInsideRoot(realCwd, canonical)) {
		throw new Error(`Project rule file ${name} is outside the current project.`);
	}

	return { kind: "file", path: filePath, stats: entryStat };
}

async function resolveCurrentRuleTarget(
	realCwd: string,
): Promise<{ readonly name: WorkspaceRuleName; readonly exists: boolean }> {
	const agents = await probeRuleEntry(realCwd, "AGENTS.md");
	if (agents.kind === "file") {
		return { name: "AGENTS.md", exists: true };
	}
	const claude = await probeRuleEntry(realCwd, "CLAUDE.md");
	if (claude.kind === "file") {
		return { name: "CLAUDE.md", exists: true };
	}
	if (agents.kind !== "missing") {
		throw new Error("Project rule file AGENTS.md is not a safe regular file.");
	}
	if (claude.kind !== "missing") {
		throw new Error("Project rule file CLAUDE.md is not a safe regular file.");
	}
	return { name: "AGENTS.md", exists: false };
}

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
	let offset = 0;
	while (offset < data.byteLength) {
		const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset, offset);
		if (bytesWritten === 0) {
			throw new Error("Failed to write project rule file.");
		}
		offset += bytesWritten;
	}
}

export async function readWorkspaceRule(scope: InstructionScope): Promise<WorkspaceRuleDocument> {
	const { realCwd } = await ensureRuleEditingAllowed(scope);
	const target = await resolveCurrentRuleTarget(realCwd);

	if (!target.exists) {
		return { name: "AGENTS.md", text: "", version: null };
	}

	let verified: VerifiedFileRead;
	try {
		verified = await readVerifiedFileInRoot(realCwd, [target.name], MAX_RULE_BYTES);
	} catch (error) {
		if (error instanceof WorkspaceFileAccessError) {
			if (error.reason === "too_large") {
				throw new Error("Project rule file exceeds the maximum editable size.");
			}
			if (error.reason === "changed") {
				throw new Error("Project rule file changed while being read.");
			}
			throw new Error(`Project rule file ${target.name} is unavailable for safe editing.`);
		}
		throw error;
	}

	const text = decodeStrictUtf8NoNul(
		verified.bytes,
		"Project rule file does not contain plain text.",
		"Project rule file does not contain valid UTF-8 text.",
	);

	return {
		name: target.name,
		text,
		version: computeRuleVersion(verified.stats, verified.bytes),
	};
}

interface StagedTempFile {
	readonly path: string;
	readonly stats: BigIntStats;
}

async function stageRuleTempFile(
	realCwd: string,
	payload: Buffer,
	mode: number | null,
): Promise<StagedTempFile> {
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	let tempPath = "";
	let handle: FileHandle | null = null;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		tempPath = join(realCwd, `.freehandts-rule-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
		try {
			handle = await open(tempPath, flags, 0o600);
			break;
		} catch (error) {
			if (isErrnoError(error, "EEXIST") && attempt < 3) {
				continue;
			}
			throw new Error("Failed to stage temporary project rule file.");
		}
	}
	if (!handle) {
		throw new Error("Failed to stage temporary project rule file.");
	}

	let keepTemp = false;
	try {
		await writeAll(handle, payload);
		if (mode !== null) {
			await handle.chmod(mode);
		}
		await handle.sync();
		const stats = await handle.stat({ bigint: true });
		if (!stats.isFile() || stats.nlink !== 1n) {
			throw new Error("Temporary project rule file is not a safe regular file.");
		}
		await handle.close();
		handle = null;
		keepTemp = true;
		return { path: tempPath, stats };
	} finally {
		if (handle) {
			await handle.close().catch(() => {});
		}
		if (!keepTemp) {
			await unlink(tempPath).catch(() => {});
		}
	}
}

async function readVerifiedRuleForSave(realCwd: string, name: WorkspaceRuleName): Promise<VerifiedFileRead> {
	try {
		return await readVerifiedFileInRoot(realCwd, [name], MAX_RULE_BYTES);
	} catch (error) {
		if (error instanceof WorkspaceFileAccessError) {
			if (error.reason === "too_large") {
				throw new Error("Project rule file exceeds the maximum editable size.");
			}
			if (error.reason === "changed") {
				throw new Error("Project rule file changed on disk. Reload before saving.");
			}
			throw new Error(`Project rule file ${name} is unavailable for safe editing.`);
		}
		throw error;
	}
}

interface VerifiedWorkspaceRoot {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

async function captureVerifiedWorkspaceRoot(realCwd: string): Promise<VerifiedWorkspaceRoot> {
	let canonical: string;
	let stats: BigIntStats;
	try {
		canonical = await realpath(realCwd);
		stats = await lstat(canonical, { bigint: true });
	} catch {
		throw new Error("Workspace directory is unavailable.");
	}
	if (canonical !== realCwd || !stats.isDirectory()) {
		throw new Error("Workspace directory changed while saving.");
	}
	return { path: canonical, dev: stats.dev, ino: stats.ino };
}

async function assertVerifiedWorkspaceRoot(
	scope: InstructionScope,
	expectedRoot: VerifiedWorkspaceRoot,
): Promise<void> {
	const fresh = await ensureRuleEditingAllowed(scope);
	if (fresh.realCwd !== expectedRoot.path) {
		throw new Error("Workspace directory changed while saving.");
	}
	let canonical: string;
	let stats: BigIntStats;
	try {
		canonical = await realpath(expectedRoot.path);
		stats = await lstat(expectedRoot.path, { bigint: true });
	} catch {
		throw new Error("Workspace directory changed while saving.");
	}
	if (
		canonical !== expectedRoot.path
		|| !stats.isDirectory()
		|| stats.ino !== expectedRoot.ino
		|| stats.dev !== expectedRoot.dev
	) {
		throw new Error("Workspace directory changed while saving.");
	}
}

async function verifyStagedTempFile(
	verifiedRoot: VerifiedWorkspaceRoot,
	staged: StagedTempFile,
): Promise<void> {
	let entryStat: BigIntStats;
	let canonicalPath: string;
	try {
		entryStat = await lstat(staged.path, { bigint: true });
		canonicalPath = await realpath(staged.path);
	} catch {
		throw new Error("Temporary project rule file is not a safe regular file.");
	}
	if (
		!entryStat.isFile()
		|| entryStat.nlink !== 1n
		|| entryStat.ino !== staged.stats.ino
		|| entryStat.dev !== staged.stats.dev
		|| !isInsideRoot(verifiedRoot.path, canonicalPath)
	) {
		throw new Error("Temporary project rule file is not a safe regular file.");
	}
}

export async function saveWorkspaceRule(
	scope: InstructionScope,
	expected: WorkspaceRuleExpectation,
	text: string,
): Promise<WorkspaceRuleDocument> {
	if (!expected || (expected.name !== "AGENTS.md" && expected.name !== "CLAUDE.md")) {
		throw new Error("Unsupported project rule target.");
	}
	if (expected.version !== null && (typeof expected.version !== "string" || expected.version.length === 0)) {
		throw new Error("Invalid project rule version.");
	}
	if (expected.name === "CLAUDE.md" && expected.version === null) {
		throw new Error("Only AGENTS.md can be created when no local rule file exists.");
	}

	const encoded = encodeStrictUtf8NoNul(text, MAX_RULE_BYTES);
	const { realCwd, resolvedHome } = await ensureRuleEditingAllowed(scope);
	const verifiedRoot = await captureVerifiedWorkspaceRoot(realCwd);

	const lockHome = await realpath(resolvedHome).catch(() => resolvedHome);
	const lockKey = createHash("sha256").update(realCwd).digest("hex").slice(0, 32);
	const lockPath = join(lockHome, "locks", `rule-${lockKey}.lock`);

	return await withFileLock(lockPath, async () => {
		await assertVerifiedWorkspaceRoot(scope, verifiedRoot);

		const currentTarget = await resolveCurrentRuleTarget(realCwd);

		if (!currentTarget.exists) {
			if (expected.name !== "AGENTS.md" || expected.version !== null) {
				throw new Error("Project rule file changed on disk. Reload before saving.");
			}

			await assertVerifiedWorkspaceRoot(scope, verifiedRoot);
			const staged = await stageRuleTempFile(realCwd, encoded, null);
			let tempRemoved = false;
			try {
				await assertVerifiedWorkspaceRoot(scope, verifiedRoot);
				const recheckTarget = await resolveCurrentRuleTarget(realCwd);
				if (recheckTarget.exists) {
					throw new Error("Project rule file changed on disk. Reload before saving.");
				}
				await assertVerifiedWorkspaceRoot(scope, verifiedRoot);
				await verifyStagedTempFile(verifiedRoot, staged);

				const targetPath = join(realCwd, "AGENTS.md");
				try {
					await link(staged.path, targetPath);
				} catch (error) {
					if (isErrnoError(error, "EEXIST")) {
						throw new Error("Project rule file changed on disk. Reload before saving.");
					}
					throw new Error("Failed to create AGENTS.md.");
				}

				await unlink(staged.path);
				tempRemoved = true;

				const published = await probeRuleEntry(realCwd, "AGENTS.md");
				if (
					published.kind !== "file"
					|| published.stats.ino !== staged.stats.ino
					|| published.stats.dev !== staged.stats.dev
				) {
					throw new Error("Project rule file changed while saving.");
				}
				return {
					name: "AGENTS.md",
					text,
					version: computeRuleVersion(published.stats, encoded),
				};
			} finally {
				if (!tempRemoved) {
					await unlink(staged.path).catch(() => {});
				}
			}
		}

		if (expected.version === null || expected.name !== currentTarget.name) {
			throw new Error("Project rule file changed on disk. Reload before saving.");
		}

		const existing = await readVerifiedRuleForSave(realCwd, currentTarget.name);
		if (computeRuleVersion(existing.stats, existing.bytes) !== expected.version) {
			throw new Error("Project rule file changed on disk. Reload before saving.");
		}

		const payload = hasUtf8Bom(existing.bytes) && !hasUtf8Bom(encoded)
			? Buffer.concat([UTF8_BOM, encoded])
			: encoded;
		if (payload.byteLength > MAX_RULE_BYTES) {
			throw new Error("Rule content exceeds the maximum allowed size.");
		}

		const existingMode = Number(existing.stats.mode & 0o777n);
		await assertVerifiedWorkspaceRoot(scope, verifiedRoot);
		const staged = await stageRuleTempFile(realCwd, payload, existingMode);
		let tempRemoved = false;
		try {
			await assertVerifiedWorkspaceRoot(scope, verifiedRoot);
			const recheckTarget = await resolveCurrentRuleTarget(realCwd);
			if (!recheckTarget.exists || recheckTarget.name !== currentTarget.name) {
				throw new Error("Project rule file changed on disk. Reload before saving.");
			}
			const recheckExisting = await readVerifiedRuleForSave(realCwd, currentTarget.name);
			if (computeRuleVersion(recheckExisting.stats, recheckExisting.bytes) !== expected.version) {
				throw new Error("Project rule file changed on disk. Reload before saving.");
			}
			await assertVerifiedWorkspaceRoot(scope, verifiedRoot);
			await verifyStagedTempFile(verifiedRoot, staged);

			const targetPath = join(realCwd, currentTarget.name);
			await rename(staged.path, targetPath);
			tempRemoved = true;

			const published = await probeRuleEntry(realCwd, currentTarget.name);
			if (
				published.kind !== "file"
				|| published.stats.ino !== staged.stats.ino
				|| published.stats.dev !== staged.stats.dev
			) {
				throw new Error("Project rule file changed while saving.");
			}
			return {
				name: currentTarget.name,
				text,
				version: computeRuleVersion(published.stats, payload),
			};
		} finally {
			if (!tempRemoved) {
				await unlink(staged.path).catch(() => {});
			}
		}
	});
}
