import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { canonicalExistingDirectory, type AuthoritativeSessionRoot } from "./project-workbench-main.js";

const MAX_GIT_MARKER_BYTES = 8192;

export type DirectoryCheckout =
	| { readonly kind: "none" }
	| { readonly kind: "git-internal" }
	| { readonly kind: "malformed"; readonly markerRoot: string }
	| {
			readonly kind: "git";
			readonly checkoutRoot: string;
			readonly gitDir: string;
			readonly commonDir: string;
			readonly isLinked: boolean;
		};

export function isSegmentContained(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(sep) ? root : root + sep;
	return candidate.startsWith(prefix);
}

function canonicalDirOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function scratchWorkspacesDir(homeDir: string): string {
	return canonicalDirOrResolved(join(canonicalDirOrResolved(homeDir), "workspaces"));
}

function isErrnoWithCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function readSmallMarkerFile(filePath: string): string | null {
	let fd: number | null = null;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GIT_MARKER_BYTES) return null;
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const fdStat = fstatSync(fd);
		if (
			!fdStat.isFile() ||
			fdStat.dev !== stat.dev ||
			fdStat.ino !== stat.ino ||
			fdStat.size === 0 ||
			fdStat.size > MAX_GIT_MARKER_BYTES
		) {
			return null;
		}
		const buffer = Buffer.allocUnsafe(MAX_GIT_MARKER_BYTES + 1);
		let total = 0;
		while (total < buffer.length) {
			const bytesRead = readSync(fd, buffer, total, buffer.length - total, null);
			if (bytesRead <= 0) break;
			total += bytesRead;
		}
		if (total === 0 || total > MAX_GIT_MARKER_BYTES) return null;
		const slice = buffer.subarray(0, total);
		if (slice.includes(0)) return null;
		return slice.toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors on read-only file descriptors.
			}
		}
	}
}

function parseSingleLine(raw: string): string | null {
	const line = raw.replace(/(?:\r?\n)+$/, "");
	if (!line || line.includes("\n") || line.includes("\r") || line.includes("\0")) return null;
	return line;
}

function parseGitDirPointer(raw: string): string | null {
	const line = parseSingleLine(raw);
	if (!line) return null;
	const match = /^gitdir:[ \t]+(.+)$/.exec(line);
	if (!match) return null;
	const target = match[1];
	if (!target || target.trim().length === 0) return null;
	return target;
}

function parseCommonDirPointer(raw: string): string | null {
	const line = parseSingleLine(raw);
	if (!line || line.trim().length === 0) return null;
	return line;
}

class CheckoutClassifier {
	private readonly dirCache = new Map<string, DirectoryCheckout>();
	private readonly canonicalCache = new Map<string, string | null>();

	public canonicalDirectory(path: string): string | null {
		if (this.canonicalCache.has(path)) {
			return this.canonicalCache.get(path) ?? null;
		}
		const resolved = canonicalExistingDirectory(path);
		this.canonicalCache.set(path, resolved);
		return resolved;
	}

	public classify(canonicalDir: string): DirectoryCheckout {
		const cached = this.dirCache.get(canonicalDir);
		if (cached) return cached;

		const visited: string[] = [];
		let current = canonicalDir;

		while (true) {
			const hit = this.dirCache.get(current);
			if (hit) {
				this.cacheVisited(visited, hit);
				return this.dirCache.get(canonicalDir) ?? hit;
			}

			visited.push(current);
			const marker = this.inspectDotGit(current);
			if (marker !== null) {
				this.cacheVisited(visited, marker);
				return this.dirCache.get(canonicalDir) ?? marker;
			}

			const parent = dirname(current);
			if (parent === current) {
				const none: DirectoryCheckout = { kind: "none" };
				this.cacheVisited(visited, none);
				return none;
			}
			current = parent;
		}
	}

	private cacheVisited(visited: readonly string[], resolved: DirectoryCheckout): void {
		const dotGitEntry = resolved.kind === "git" ? join(resolved.checkoutRoot, ".git") : null;
		for (const dir of visited) {
			if (dotGitEntry !== null && isSegmentContained(dir, dotGitEntry)) {
				this.dirCache.set(dir, { kind: "git-internal" });
			} else {
				this.dirCache.set(dir, resolved);
			}
		}
	}

	private inspectDotGit(candidate: string): DirectoryCheckout | null {
		const dotGitPath = join(candidate, ".git");
		try {
			lstatSync(dotGitPath);
		} catch (error) {
			if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR")) {
				return null;
			}
			return { kind: "malformed", markerRoot: candidate };
		}

		let gitDir: string | null = null;
		try {
			const targetStat = statSync(dotGitPath);
			if (targetStat.isDirectory()) {
				gitDir = this.canonicalDirectory(dotGitPath);
			} else if (targetStat.isFile()) {
				const raw = readSmallMarkerFile(dotGitPath);
				const pointer = raw !== null ? parseGitDirPointer(raw) : null;
				if (pointer !== null) {
					gitDir = this.canonicalDirectory(resolve(candidate, pointer));
				}
			}
		} catch {
			return { kind: "malformed", markerRoot: candidate };
		}

		if (!gitDir) {
			return { kind: "malformed", markerRoot: candidate };
		}

		const commonDir = this.resolveCommonDir(gitDir);
		if (!commonDir) {
			return { kind: "malformed", markerRoot: candidate };
		}

		return {
			kind: "git",
			checkoutRoot: candidate,
			gitDir,
			commonDir,
			isLinked: commonDir !== gitDir,
		};
	}

	private resolveCommonDir(gitDir: string): string | null {
		const commonDirPath = join(gitDir, "commondir");
		try {
			lstatSync(commonDirPath);
		} catch (error) {
			if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR")) {
				return gitDir;
			}
			return null;
		}

		const raw = readSmallMarkerFile(commonDirPath);
		if (raw === null) return null;
		const pointer = parseCommonDirPointer(raw);
		if (pointer === null) return null;
		return this.canonicalDirectory(resolve(gitDir, pointer));
	}
}

/** Read the current checkout's HEAD without starting Git or running repository hooks. */
export function checkoutRef(cwd: string): string | null {
	const classifier = new CheckoutClassifier();
	const directory = classifier.canonicalDirectory(cwd);
	if (!directory) return null;
	const checkout = classifier.classify(directory);
	if (checkout.kind !== "git") return null;
	const raw = readSmallMarkerFile(join(checkout.gitDir, "HEAD"));
	if (!raw) return null;
	const head = parseSingleLine(raw);
	if (!head) return null;
	const branch = /^ref: refs\/heads\/([^\s\x00-\x1f\x7f]+)$/u.exec(head);
	if (branch) return branch[1] ?? null;
	return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head) ? head.slice(0, 10) : null;
}

/** Ownership is based on the actual working directory and its closest registered folder. */
export class ProjectFolderScope {
	private readonly classifier = new CheckoutClassifier();
	private readonly scratch: string;
	public readonly paths: readonly string[];
	private readonly closestFirst: readonly string[];

	public constructor(projects: readonly string[], home: string) {
		this.scratch = scratchWorkspacesDir(home);
		this.paths = projects.filter(path =>
			this.classifier.canonicalDirectory(path) === path &&
			!isSegmentContained(path, this.scratch) && this.classifier.classify(path).kind !== "git-internal");
		this.closestFirst = [...this.paths].sort((left, right) => right.length - left.length);
	}

	/** null identifies a private scratch conversation; undefined means unavailable or unregistered. */
	public ownerOf(session: AuthoritativeSessionRoot | null): string | null | undefined {
		if (!session) return undefined;
		if (session.project === null || isSegmentContained(session.cwd, this.scratch)) return null;
		const checkout = this.classifier.classify(session.cwd);
		return this.closestFirst.find(path =>
			isSegmentContained(session.cwd, path) && this.classifier.classify(path) === checkout);
	}
}
