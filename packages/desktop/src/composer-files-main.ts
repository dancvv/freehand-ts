import { execFile } from "node:child_process";
import { constants, realpathSync, watch, type FSWatcher } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { imageMime, isJsonObject } from "@freehandts/core";
import {
	commandDirs,
	discoverSlashCommands as hostDiscoverSlashCommands,
	expandSlashCommand as hostExpandSlashCommand,
	optimizeImageBytesAsync,
	type NativeImageOptimizer,
} from "@freehandts/host";
import { storeImageAsync } from "./composer-store.js";
import {
	classifyAttachment,
	fileSizeLabel,
	IMAGE_FILE_MAX_BYTES,
	IMAGE_INPUT_MAX_BYTES,
	TEXT_FILE_MAX_BYTES,
	THUMBNAIL_EXTENSION_RE,
} from "./composer-files-format.js";
import {
	composerFilesChannels as channels,
	type ComposerSlashCommand,
	type PickedComposerFile,
} from "./composer-files-protocol.js";

export { commandDirs };

const execFileAsync = promisify(execFile);

const MAX_INDEXED_FILES = 20_000;
const MAX_FILE_SUGGESTIONS = 30;
const MAX_THUMBNAIL_FILE_BYTES = 64_000_000;

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".mypy_cache",
	".pytest_cache",
	"dist",
	"build",
	".tox",
	".next",
	"target",
]);

const GENERATED_RE =
	/(^|\/)(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|node_modules)\/|\.py[co]$|\.DS_Store$/;

export const DESKTOP_UI_COMMAND_NAMES: ReadonlySet<string> = new Set([
	"new",
	"files",
	"instructions",
	"diff",
	"terminal",
	"context",
	"settings",
	"help",
]);

export function discoverSlashCommands(options: {
	readonly cwd: string;
	readonly project: boolean;
	readonly homeDir: string;
	readonly taken?: ReadonlySet<string>;
}): ComposerSlashCommand[] {
	return hostDiscoverSlashCommands({
		...options,
		taken: options.taken ?? DESKTOP_UI_COMMAND_NAMES,
	});
}

export function expandSlashCommand(options: {
	readonly cwd: string;
	readonly text: string;
	readonly project: boolean;
	readonly homeDir: string;
	readonly taken?: ReadonlySet<string>;
}): string | null {
	return hostExpandSlashCommand({
		...options,
		taken: options.taken ?? DESKTOP_UI_COMMAND_NAMES,
	});
}

async function listGitFiles(cwd: string): Promise<string[] | null> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["-c", "core.quotePath=false", "ls-files", "-z", "-co", "--exclude-standard"],
			{ cwd, timeout: 5_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
		);
		const out: string[] = [];
		for (const rawLine of stdout.split("\0")) {
			if (!rawLine || GENERATED_RE.test(rawLine)) continue;
			out.push(rawLine);
			if (out.length >= MAX_INDEXED_FILES) break;
		}
		return out;
	} catch {
		return null;
	}
}

interface IndexedWorkspace {
	readonly root: string;
	candidates: readonly string[];
	builtAt: number;
	stale: boolean;
	generation: number;
	watcher: FSWatcher | null;
}

const INDEX_TTL_MS = 30_000;
const INDEX_MAX_ROOTS = 16;

class ComposerFileIndex {
	private readonly buckets = new Map<string, IndexedWorkspace>();
	private readonly inFlight = new Map<string, Promise<readonly string[]>>();

	private canonicalRoot(cwd: string): string {
		try {
			return typeof realpathSync.native === "function" ? realpathSync.native(cwd) : realpathSync(cwd);
		} catch {
			return resolve(cwd);
		}
	}

	private evictIfNeeded(): void {
		while (this.buckets.size > INDEX_MAX_ROOTS) {
			const oldestKey = this.buckets.keys().next().value;
			if (!oldestKey) break;
			const evicted = this.buckets.get(oldestKey);
			this.buckets.delete(oldestKey);
			try { evicted?.watcher?.close(); } catch {}
		}
	}

	private attachWatcher(bucket: IndexedWorkspace): void {
		if (bucket.watcher) return;
		try {
			const watcher = watch(bucket.root, { persistent: false }, () => {
				bucket.stale = true;
			});
			watcher.on("error", () => {
				bucket.stale = true;
				try { watcher.close(); } catch {}
				bucket.watcher = null;
			});
			bucket.watcher = watcher;
		} catch {
			bucket.watcher = null;
		}
	}

	public async candidatesFor(cwd: string): Promise<readonly string[]> {
		const key = this.canonicalRoot(cwd);
		const existing = this.buckets.get(key);
		const now = Date.now();
		if (existing && !existing.stale && now - existing.builtAt < INDEX_TTL_MS) {
			// Touch LRU order
			this.buckets.delete(key);
			this.buckets.set(key, existing);
			return existing.candidates;
		}
		const active = this.inFlight.get(key);
		if (active) return active;

		const generation = (existing?.generation ?? 0) + 1;
		const scan = (async () => {
			const files = (await listGitFiles(key)) ?? (await walkWorkspaceFiles(key));
			const dirs = new Set<string>();
			for (const file of files) {
				let idx = file.indexOf("/");
				while (idx !== -1) {
					dirs.add(`${file.slice(0, idx)}/`);
					idx = file.indexOf("/", idx + 1);
				}
			}
			const candidates = [...files, ...[...dirs].sort()];
			const bucket: IndexedWorkspace = existing ?? {
				root: key,
				candidates,
				builtAt: Date.now(),
				stale: false,
				generation,
				watcher: null,
			};
			bucket.candidates = candidates;
			bucket.builtAt = Date.now();
			bucket.stale = false;
			bucket.generation = generation;
			this.buckets.delete(key);
			this.buckets.set(key, bucket);
			this.attachWatcher(bucket);
			this.evictIfNeeded();
			return candidates;
		})().finally(() => {
			if (this.inFlight.get(key) === scan) this.inFlight.delete(key);
		});
		this.inFlight.set(key, scan);
		return scan;
	}

	public invalidate(cwd?: string): void {
		if (!cwd) {
			for (const bucket of this.buckets.values()) {
				try { bucket.watcher?.close(); } catch {}
			}
			this.buckets.clear();
			this.inFlight.clear();
			return;
		}
		const key = this.canonicalRoot(cwd);
		const existing = this.buckets.get(key);
		if (existing) existing.stale = true;
	}
}

const composerFileIndex = new ComposerFileIndex();

export function invalidateComposerFileIndex(cwd?: string): void {
	composerFileIndex.invalidate(cwd);
}

async function walkWorkspaceFiles(cwd: string): Promise<string[]> {
	const found: string[] = [];
	const queue: string[] = [cwd];
	while (queue.length > 0 && found.length < MAX_INDEXED_FILES) {
		const current = queue.shift()!;
		let entries;
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (found.length >= MAX_INDEXED_FILES) break;
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
				queue.push(join(current, entry.name));
				continue;
			}
			if (!entry.isFile()) continue;
			const rel = relative(cwd, join(current, entry.name)).split(sep).join("/");
			if (!rel || GENERATED_RE.test(rel)) continue;
			found.push(rel);
		}
	}
	return found;
}

function rankFilePath(path: string, query: string): number | null {
	const normalized = path.replace(/\/$/, "");
	const lower = normalized.toLowerCase();
	const base = lower.slice(lower.lastIndexOf("/") + 1);
	if (!query) return 0;
	if (lower.startsWith(query)) return 0;
	if (base.startsWith(query)) return 1;
	if (base.includes(query)) return 2;
	if (lower.includes(query)) return 3;
	let pos = 0;
	for (let i = 0; i < lower.length && pos < query.length; i += 1) {
		if (lower[i] === query[pos]) pos += 1;
	}
	return pos === query.length ? 4 : null;
}

export async function searchComposerFiles(cwd: string, query: string, limit = MAX_FILE_SUGGESTIONS): Promise<string[]> {
	if (!cwd) return [];
	const candidates = await composerFileIndex.candidatesFor(cwd);
	const q = query.trim().toLowerCase();
	const scored: Array<{ readonly rank: number; readonly path: string }> = [];
	for (const candidate of candidates) {
		const rank = rankFilePath(candidate, q);
		if (rank !== null) scored.push({ rank, path: candidate });
	}
	scored.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path));
	return scored.slice(0, limit).map((item) => item.path);
}

export interface NativeThumbnailProvider {
	createThumbnailFromPath(path: string, size: { readonly width: number; readonly height: number }): Promise<{
		isEmpty(): boolean;
		toDataURL(): string;
	}>;
	createFromBuffer?: NativeImageOptimizer["createFromBuffer"];
	createFromBitmap?: NativeImageOptimizer["createFromBitmap"];
}

export async function createNativeThumbnail(
	filePath: unknown,
	nativeImage: NativeThumbnailProvider | null | undefined,
): Promise<string> {
	if (
		!nativeImage ||
		(process.platform !== "darwin" && process.platform !== "win32") ||
		typeof filePath !== "string" ||
		filePath.includes("\0") ||
		!isAbsolute(filePath) ||
		/^(?:\\\\|\/\/)/.test(filePath) ||
		!THUMBNAIL_EXTENSION_RE.test(filePath)
	) {
		return "";
	}
	try {
		const info = await stat(filePath);
		if (!info.isFile() || info.size > MAX_THUMBNAIL_FILE_BYTES) return "";
		const image = await nativeImage.createThumbnailFromPath(filePath, { width: 320, height: 180 });
		return image.isEmpty() ? "" : image.toDataURL();
	} catch {
		return "";
	}
}

async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer> {
	const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("Only regular files can be attached.");
		if (info.size > maxBytes) throw new Error(`Too large · limit ${fileSizeLabel(maxBytes)}`);
		const buffer = Buffer.alloc(info.size);
		let offset = 0;
		while (offset < info.size) {
			const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		return buffer.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

export async function inspectPickedFile(options: {
	readonly filePath: string;
	readonly sessionDir: string;
	readonly homeDir: string;
	readonly imageMaxBytes?: number;
	readonly nativeImage?: NativeThumbnailProvider | null;
}): Promise<PickedComposerFile> {
	const name = basename(options.filePath) || "file";
	let info;
	try {
		info = await stat(options.filePath);
	} catch {
		return { kind: "error", name, error: "Could not read this file" };
	}
	if (info.isDirectory()) {
		return {
			kind: "path",
			name,
			size: 0,
			path: options.filePath,
			isDirectory: true,
		};
	}
	if (!info.isFile()) {
		return { kind: "error", name, error: "Only regular files or folders can be attached" };
	}
	const kind = classifyAttachment({ name });
	if (kind === "image") {
		const budget =
			typeof options.imageMaxBytes === "number" && Number.isFinite(options.imageMaxBytes) && options.imageMaxBytes >= 1
				? Math.floor(options.imageMaxBytes)
				: IMAGE_FILE_MAX_BYTES;
		if (info.size > IMAGE_INPUT_MAX_BYTES) {
			return { kind: "error", name, error: `Too large · limit ${fileSizeLabel(IMAGE_INPUT_MAX_BYTES)}` };
		}
		try {
			const bytes = new Uint8Array(await readBoundedFile(options.filePath, IMAGE_INPUT_MAX_BYTES));
			const mime = imageMime(bytes);
			if (!mime) return { kind: "error", name, error: "Could not read this image" };
			const nativeOptimizer: NativeImageOptimizer | null =
				options.nativeImage && typeof options.nativeImage.createFromBuffer === "function"
					? {
							createFromBuffer: options.nativeImage.createFromBuffer.bind(options.nativeImage),
							...(typeof options.nativeImage.createFromBitmap === "function"
								? { createFromBitmap: options.nativeImage.createFromBitmap.bind(options.nativeImage) }
								: {}),
						}
					: null;
			const optimized = await optimizeImageBytesAsync(bytes, budget, {
				maxInputBytes: IMAGE_INPUT_MAX_BYTES,
				nativeImage: nativeOptimizer,
			});
			const image = await storeImageAsync(options.sessionDir, name, optimized.bytes, options.homeDir, {
				maxBytes: budget,
				nativeImage: nativeOptimizer,
			});
			const preview = `data:${optimized.mime};base64,${Buffer.from(optimized.bytes).toString("base64")}`;
			return { kind: "image", name, size: optimized.bytes.byteLength, path: options.filePath, image, preview };
		} catch (error) {
			return { kind: "error", name, error: error instanceof Error ? error.message : "Could not read this image" };
		}
	}
	if (kind === "text") {
		if (info.size > TEXT_FILE_MAX_BYTES) {
			return { kind: "error", name, error: `Too large · limit ${fileSizeLabel(TEXT_FILE_MAX_BYTES)}` };
		}
		try {
			const bytes = await readBoundedFile(options.filePath, TEXT_FILE_MAX_BYTES);
			if (bytes.includes(0)) return { kind: "error", name, error: "Not a text file" };
			const text = bytes.toString("utf8");
			return { kind: "text", name, size: info.size, path: options.filePath, text };
		} catch (error) {
			return { kind: "error", name, error: error instanceof Error ? error.message : "Could not read this file" };
		}
	}
	const preview = await createNativeThumbnail(options.filePath, options.nativeImage);
	return {
		kind: "path",
		name,
		size: info.size,
		path: options.filePath,
		...(preview ? { preview } : {}),
	};
}

export interface ComposerSessionContext {
	readonly sessionDir: string;
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly homeDir: string;
	readonly imageMaxBytes?: number;
}

export interface RegisterComposerFilesOptions {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly resolveSession: (sessionId: unknown) => ComposerSessionContext;
	readonly showOpenDialog: (defaultPath: string) => Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] } | null>;
	readonly nativeImage?: NativeThumbnailProvider | null;
}

export function registerComposerFiles(options: RegisterComposerFilesOptions): void {
	options.handle(channels.files, async (value) => {
		if (!isJsonObject(value)) throw new Error("Invalid file search request.");
		const query = value["query"];
		if (typeof query !== "string" || query.length > 500) throw new Error("Invalid file query.");
		const session = options.resolveSession(value["sessionId"]);
		return await searchComposerFiles(session.cwd, query);
	});

	options.handle(channels.commands, (value) => {
		if (!isJsonObject(value)) throw new Error("Invalid command discovery request.");
		const session = options.resolveSession(value["sessionId"]);
		return discoverSlashCommands({
			cwd: session.cwd,
			project: session.projectTrusted,
			homeDir: session.homeDir,
		});
	});

	options.handle(channels.pickFiles, async (value) => {
		if (!isJsonObject(value)) throw new Error("Invalid file picker request.");
		const session = options.resolveSession(value["sessionId"]);
		const choice = await options.showOpenDialog(session.cwd);
		if (!choice || choice.canceled || choice.filePaths.length === 0) return null;
		const items: PickedComposerFile[] = [];
		for (const filePath of choice.filePaths) {
			items.push(
				await inspectPickedFile({
					filePath,
					sessionDir: session.sessionDir,
					homeDir: session.homeDir,
					imageMaxBytes: session.imageMaxBytes,
					nativeImage: options.nativeImage,
				}),
			);
		}
		return items;
	});

	options.handle(channels.thumbnail, async (value) => {
		return await createNativeThumbnail(value, options.nativeImage);
	});

	options.handle(channels.inspectPath, async (value) => {
		if (!isJsonObject(value) || typeof value["filePath"] !== "string" || !isAbsolute(value["filePath"]) || value["filePath"].includes("\0")) {
			throw new Error("Invalid dropped path.");
		}
		const session = options.resolveSession(value["sessionId"]);
		return await inspectPickedFile({
			filePath: value["filePath"],
			sessionDir: session.sessionDir,
			homeDir: session.homeDir,
			imageMaxBytes: session.imageMaxBytes,
			nativeImage: options.nativeImage,
		});
	});
}
