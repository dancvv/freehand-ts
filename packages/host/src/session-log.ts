import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const SESSION_JOURNAL_LIMIT_BYTES = 2 * 1024 * 1024;
export const SESSION_JOURNAL_REWIND_LIMIT_BYTES = 32 * 1024 * 1024;
export const SESSION_TOOL_OUTPUT_FILE_RE = /^t\d+_c\d+\.txt$/;

export interface OpenedRegularFile {
	readonly fd: number;
	readonly size: number;
}

export interface RegularFileSlice {
	readonly text: string;
	readonly clipped: boolean;
	readonly size: number;
}

export interface SessionToolOutputLocation {
	readonly path: string;
	readonly fileName: string;
}

/**
 * Resolves `<sessionDir>/log` only when it is a real directory (not a symlink) inside
 * the canonicalized session directory.
 */
export function resolveSessionLogDir(sessionDir: string): string | null {
	if (!sessionDir) return null;
	let realSession: string;
	try {
		const sessionStat = lstatSync(sessionDir, { throwIfNoEntry: false });
		if (!sessionStat?.isDirectory()) return null;
		realSession = realpathSync(sessionDir);
	} catch {
		return null;
	}
	const logDir = join(realSession, "log");
	const logStat = lstatSync(logDir, { throwIfNoEntry: false });
	if (!logStat || !logStat.isDirectory() || logStat.isSymbolicLink()) return null;
	return logDir;
}

/**
 * Resolves `<sessionDir>/log/outputs` only when both `log` and `outputs` are real directories
 * (never symlinks) inside the current session.
 */
export function resolveSessionOutputsDir(sessionDir: string): string | null {
	const logDir = resolveSessionLogDir(sessionDir);
	if (!logDir) return null;
	const outDir = join(logDir, "outputs");
	const outStat = lstatSync(outDir, { throwIfNoEntry: false });
	if (!outStat || !outStat.isDirectory() || outStat.isSymbolicLink()) return null;
	return outDir;
}

/**
 * Resolves `<sessionDir>/log/journal.jsonl` inside a verified non-symlink `log` directory.
 */
export function resolveSessionJournalPath(sessionDir: string): string | null {
	const logDir = resolveSessionLogDir(sessionDir);
	return logDir ? join(logDir, "journal.jsonl") : null;
}

/**
 * Validates that `source` refers directly to a conventional tool output file
 * (`<sessionDir>/log/outputs/t<turn>_c<call>.txt`) belonging to the current session.
 * Rejects foreign paths, traversal, non-standard filenames, and symlinked log/outputs directories.
 */
export function resolveSessionToolOutputPath(
	sessionDir: string,
	source: unknown,
): SessionToolOutputLocation | null {
	if (typeof source !== "string" || !source) return null;
	const outDir = resolveSessionOutputsDir(sessionDir);
	if (!outDir) return null;
	const resolved = resolve(source);
	const expectedLexical = resolve(join(sessionDir, "log", "outputs"));
	const parent = dirname(resolved);
	if (parent !== outDir && parent !== expectedLexical) return null;
	const fileName = basename(resolved);
	if (!SESSION_TOOL_OUTPUT_FILE_RE.test(fileName)) return null;
	return { path: join(outDir, fileName), fileName };
}

/**
 * Opens an existing regular file read-only without following symlinks and without blocking
 * on FIFOs/pipes. Caller is responsible for closing `fd`.
 */
export function openRegularFileNoFollow(filePath: string): OpenedRegularFile | null {
	try {
		const lst = lstatSync(filePath);
		if (!lst.isFile() || lst.isSymbolicLink()) return null;
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		const fd = openSync(filePath, flags);
		try {
			const st = fstatSync(fd);
			if (!st.isFile()) {
				closeSync(fd);
				return null;
			}
			return { fd, size: st.size };
		} catch {
			closeSync(fd);
			return null;
		}
	} catch {
		return null;
	}
}

/**
 * Reads at most `limit` bytes from the head or tail of a regular file using safe
 * non-blocking no-follow file opening.
 */
export function readRegularFileSlice(
	filePath: string,
	limit: number,
	edge: "head" | "tail",
): RegularFileSlice | null {
	if (limit <= 0) return null;
	const opened = openRegularFileNoFollow(filePath);
	if (!opened) return null;
	const { fd, size } = opened;
	try {
		const toRead = Math.min(size, limit);
		const buffer = Buffer.alloc(toRead);
		const offset = edge === "tail" ? Math.max(0, size - limit) : 0;
		let got = 0;
		while (got < toRead) {
			const n = readSync(fd, buffer, got, toRead - got, offset + got);
			if (n <= 0) break;
			got += n;
		}
		const text = buffer.toString("utf8", 0, got);
		if (offset > 0) {
			const nl = text.indexOf("\n");
			return { text: nl >= 0 ? text.slice(nl + 1) : "", clipped: size > limit, size };
		}
		return { text, clipped: size > limit, size };
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/**
 * Reads `<sessionDir>/log/journal.jsonl` within a bounded byte budget, widening up to
 * `rewindLimitBytes` when a clipped tail contains a `"rewind"` event so turn indices remain exact.
 */
export function readBoundedSessionJournal(
	sessionDir: string,
	options?: { readonly limitBytes?: number; readonly rewindLimitBytes?: number },
): RegularFileSlice | null {
	const journalPath = resolveSessionJournalPath(sessionDir);
	if (!journalPath) return null;
	const limit = Math.max(1024, options?.limitBytes ?? SESSION_JOURNAL_LIMIT_BYTES);
	const rewindLimit = Math.max(limit, options?.rewindLimitBytes ?? SESSION_JOURNAL_REWIND_LIMIT_BYTES);
	let journal = readRegularFileSlice(journalPath, limit, "tail");
	if (journal?.clipped && journal.text.includes('"rewind"')) {
		journal = readRegularFileSlice(journalPath, rewindLimit, "tail");
	}
	return journal;
}
