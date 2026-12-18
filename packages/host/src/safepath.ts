import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	accessSync,
	type BigIntStats,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
	type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

export type SafeWriteCleanupUnlocatedReason = "parent_unlocated" | "entry_missing" | "entry_replaced";

function createUnlocatedCleanupError(message: string, cleanupOutcome: SafeWriteCleanupUnlocatedReason): Error {
	return Object.assign(new Error(message), {
		code: "ENOENT",
		cleanupOutcome,
	});
}

export class OutsideRootError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "OutsideRootError";
	}
}

export interface PersistedSafeWriteCleanup {
	readonly path: string;
	readonly entryName: string;
	readonly txName?: string | null;
	readonly markerOnly?: boolean;
	readonly parentDev?: string;
	readonly parentIno?: string;
	readonly winParentId?: string;
	readonly winEntryId?: string | null;
	readonly winTxEntryId?: string | null;
	readonly entryDev?: string | null;
	readonly entryIno?: string | null;
	readonly txEntryDev?: string | null;
	readonly txEntryIno?: string | null;
}

export interface SafeWritePendingCleanup extends PersistedSafeWriteCleanup {
	readonly txName: string | null;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
	readonly retryCleanup: () => void;
	readonly disposeCleanupState: () => void;
}

export interface SafeWriteResult {
	readonly committed: true;
	readonly atomicVisibility: boolean;
	readonly pendingCleanupPath: string | null;
	readonly pendingCleanup: SafeWritePendingCleanup | null;
	readonly cleanupError: Error | null;
}

export class SafeWriteAbortCleanupError extends AggregateError {
	public readonly cancellationError: unknown;
	public readonly cleanupError: Error;
	public readonly pendingCleanupPath: string;
	public readonly pendingCleanup?: PersistedSafeWriteCleanup;
	public readonly slotId?: string;
	private readonly retryFn: () => void;
	private readonly disposeFn?: () => void;

	public constructor(params: {
		readonly message: string;
		readonly cancellationError: unknown;
		readonly cleanupError: Error;
		readonly pendingCleanupPath: string;
		readonly pendingCleanup?: PersistedSafeWriteCleanup;
		readonly slotId?: string;
		readonly retry: () => void;
		readonly dispose?: () => void;
	}) {
		super([params.cancellationError, params.cleanupError], params.message, {
			cause: params.cancellationError,
		});
		this.name = "SafeWriteAbortCleanupError";
		this.cancellationError = params.cancellationError;
		this.cleanupError = params.cleanupError;
		this.pendingCleanupPath = params.pendingCleanupPath;
		this.pendingCleanup = params.pendingCleanup;
		this.slotId = params.slotId;
		this.retryFn = params.retry;
		this.disposeFn = params.dispose;
	}

	public retryCleanup(): void {
		this.retryFn();
	}

	public disposeCleanupState(): void {
		this.disposeFn?.();
	}
}

const retainedFdFinalizer = new FinalizationRegistry<number>((fd) => {
	if (typeof fd === "number" && fd >= 0) {
		try {
			closeSync(fd);
		} catch {
			// Already closed.
		}
	}
});

interface ActiveParentWriteEntry {
	readonly dirPath: string;
	readonly dev: bigint;
	readonly leafName: string;
}

const pendingCleanupRegistry = new Map<string, SafeWritePendingCleanup>();
const activeDestinationCounts = new Map<string, number>();
const activeParentWrites = new Map<string, ActiveParentWriteEntry[]>();
const volumeNamePairEquivalenceCache = new Map<string, boolean>();

function enterActiveDestination(destKey: string): void {
	activeDestinationCounts.set(destKey, (activeDestinationCounts.get(destKey) ?? 0) + 1);
}

function leaveActiveDestination(destKey: string): void {
	const next = (activeDestinationCounts.get(destKey) ?? 1) - 1;
	if (next <= 0) {
		activeDestinationCounts.delete(destKey);
	} else {
		activeDestinationCounts.set(destKey, next);
	}
}

function enterActiveParentWrite(parentDev: bigint, parentIno: bigint, dirPath: string, leafName: string): () => void {
	const key = `${String(parentDev)}:${String(parentIno)}`;
	const entry: ActiveParentWriteEntry = { dirPath, dev: parentDev, leafName };
	const list = activeParentWrites.get(key);
	if (list) {
		list.push(entry);
	} else {
		activeParentWrites.set(key, [entry]);
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const cur = activeParentWrites.get(key);
		if (!cur) return;
		const idx = cur.indexOf(entry);
		if (idx >= 0) cur.splice(idx, 1);
		if (cur.length === 0) activeParentWrites.delete(key);
	};
}

function registerPendingCleanup(entry: SafeWritePendingCleanup): void {
	const existing = pendingCleanupRegistry.get(entry.path);
	if (existing && existing !== entry) {
		existing.disposeCleanupState();
	}
	if (pendingCleanupRegistry.size >= 256 && !pendingCleanupRegistry.has(entry.path)) {
		const oldestKey = pendingCleanupRegistry.keys().next().value;
		if (typeof oldestKey === "string") {
			const oldest = pendingCleanupRegistry.get(oldestKey);
			pendingCleanupRegistry.delete(oldestKey);
			oldest?.disposeCleanupState();
		}
	}
	pendingCleanupRegistry.set(entry.path, entry);
}

function createRetainedFdController(initialFd: number): {
	readonly token: object;
	readonly getFd: () => number;
	readonly close: () => void;
} {
	let currentFd = initialFd;
	const token = {};
	if (currentFd >= 0) {
		retainedFdFinalizer.register(token, currentFd, token);
	}
	return {
		token,
		getFd: () => currentFd,
		close: () => {
			if (currentFd >= 0) {
				const fdToClose = currentFd;
				currentFd = -1;
				retainedFdFinalizer.unregister(token);
				try {
					closeSync(fdToClose);
				} catch {
					// Already closed.
				}
			}
		},
	};
}

function foldSafeWriteCaseKey(value: string): string {
	return value
		.normalize("NFD")
		.replace(/\u0131/g, "\0\u0131")
		.toUpperCase()
		.toLowerCase()
		.replace(/\0\u0131/g, "\u0131")
		.normalize("NFC");
}

function computeAllowedSafeWriteTagsForLeaf(leafSpelling: string, caseInsensitive: boolean): readonly string[] {
	if (!caseInsensitive) {
		return [computeSafeWriteLeafTag(leafSpelling)];
	}
	const tags = new Set<string>([
		computeSafeWriteLeafTag(foldSafeWriteCaseKey(leafSpelling)),
		computeSafeWriteLeafTag(leafSpelling),
		computeSafeWriteLeafTag(leafSpelling.normalize("NFC").toLowerCase()),
		computeSafeWriteLeafTag(leafSpelling.normalize("NFD").toUpperCase().toLowerCase().normalize("NFC")),
	]);
	return [...tags];
}

function areNamesEquivalentInDirectory(
	dirPath: string,
	dirDev: bigint,
	nameA: string,
	nameB: string,
	caseInsensitive: boolean,
): boolean {
	if (nameA === nameB) return true;
	if (!caseInsensitive) return false;
	if (!isPlainSegment(nameA) || !isPlainSegment(nameB)) return false;
	try {
		const stA = lstatSync(join(dirPath, nameA), { bigint: true, throwIfNoEntry: false });
		const stB = lstatSync(join(dirPath, nameB), { bigint: true, throwIfNoEntry: false });
		if (stA !== undefined && stB !== undefined) {
			if (stA.dev !== stB.dev || stA.ino !== stB.ino) {
				return false;
			}
			if (stA.isDirectory() || stA.nlink <= 1n) {
				return true;
			}
			const entries = readdirSync(dirPath);
			if (entries.includes(nameA) && entries.includes(nameB)) {
				return false;
			}
			let sameInodeEntries = 0;
			for (const entry of entries) {
				const est = lstatSync(join(dirPath, entry), { bigint: true, throwIfNoEntry: false });
				if (est && est.dev === stA.dev && est.ino === stA.ino) {
					sameInodeEntries += 1;
					if (sameInodeEntries >= 2) break;
				}
			}
			if (sameInodeEntries === 1) {
				return true;
			}
		} else if (stA !== undefined) {
			const againA = lstatSync(join(dirPath, nameA), { bigint: true, throwIfNoEntry: false });
			if (againA && againA.dev === stA.dev && againA.ino === stA.ino) {
				return false;
			}
		} else if (stB !== undefined) {
			const againB = lstatSync(join(dirPath, nameB), { bigint: true, throwIfNoEntry: false });
			if (againB && againB.dev === stB.dev && againB.ino === stB.ino) {
				return false;
			}
		}
	} catch {
		// Fall through to cached or disposable directory probe.
	}
	const pairKey =
		nameA < nameB
			? `${String(dirDev)}\0${nameA}\0${nameB}`
			: `${String(dirDev)}\0${nameB}\0${nameA}`;
	const cached = volumeNamePairEquivalenceCache.get(pairKey);
	if (cached !== undefined) return cached;

	let decided: boolean | null = null;
	const probeDir = join(dirPath, `.fht-eqp-${randomUUID().slice(0, 8)}`);
	let createdProbeDir = false;
	try {
		mkdirSync(probeDir, { mode: 0o700 });
		createdProbeDir = true;
		const probeA = join(probeDir, nameA);
		const pfd = openSync(
			probeA,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		let stA: { readonly dev: bigint; readonly ino: bigint };
		try {
			stA = fstatSync(pfd, { bigint: true });
		} finally {
			closeSync(pfd);
		}
		try {
			const stB = lstatSync(join(probeDir, nameB), { bigint: true, throwIfNoEntry: false });
			decided = Boolean(stB && stB.dev === stA.dev && stB.ino === stA.ino);
		} finally {
			try {
				unlinkSync(probeA);
			} catch {
				// Ignore cleanup failure.
			}
		}
	} catch {
		decided = null;
	} finally {
		if (createdProbeDir) {
			try {
				rmdirSync(probeDir);
			} catch {
				// Ignore cleanup failure.
			}
		}
	}

	const result = decided ?? foldSafeWriteCaseKey(nameA) === foldSafeWriteCaseKey(nameB);
	if (decided !== null) {
		if (volumeNamePairEquivalenceCache.size >= 1024) {
			const first = volumeNamePairEquivalenceCache.keys().next().value;
			if (typeof first === "string") volumeNamePairEquivalenceCache.delete(first);
		}
		volumeNamePairEquivalenceCache.set(pairKey, result);
	}
	return result;
}

function hasActiveParentWriteConflict(
	parentDev: bigint,
	parentIno: bigint,
	dirPath: string,
	queryLeafName: string,
	caseInsensitive: boolean,
): boolean {
	const list = activeParentWrites.get(`${String(parentDev)}:${String(parentIno)}`);
	if (!list || list.length === 0) return false;
	for (const active of list) {
		if (areNamesEquivalentInDirectory(dirPath || active.dirPath, parentDev, active.leafName, queryLeafName, caseInsensitive)) {
			return true;
		}
	}
	return false;
}

function flipFirstAsciiAlpha(value: string): string | null {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code >= 0x41 && code <= 0x5a) {
			return `${value.slice(0, i)}${String.fromCharCode(code + 0x20)}${value.slice(i + 1)}`;
		}
		if (code >= 0x61 && code <= 0x7a) {
			return `${value.slice(0, i)}${String.fromCharCode(code - 0x20)}${value.slice(i + 1)}`;
		}
	}
	return null;
}

const darwinVolumeCaseInsensitiveCache = new Map<string, boolean>();

function runControlledAsciiCaseProbe(dirPath: string): boolean | null {
	const probeDir = join(dirPath, `.fht-cip-${randomBytes(4).toString("hex")}`);
	let createdDir = false;
	try {
		mkdirSync(probeDir, { mode: 0o700 });
		createdDir = true;
		const lowerPath = join(probeDir, "a");
		const fd = openSync(
			lowerPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		let lowerSt: { readonly dev: bigint; readonly ino: bigint };
		try {
			lowerSt = fstatSync(fd, { bigint: true });
		} finally {
			closeSync(fd);
		}
		try {
			const upperSt = lstatSync(join(probeDir, "A"), { bigint: true, throwIfNoEntry: false });
			return Boolean(upperSt && upperSt.dev === lowerSt.dev && upperSt.ino === lowerSt.ino);
		} finally {
			try {
				unlinkSync(lowerPath);
			} catch {
				// Ignore cleanup failure.
			}
		}
	} catch {
		return null;
	} finally {
		if (createdDir) {
			try {
				rmdirSync(probeDir);
			} catch {
				// Ignore cleanup failure.
			}
		}
	}
}

function probeExistingDirectoryCaseInsensitive(
	dirPath: string,
	dirStat: { readonly dev: bigint; readonly ino: bigint },
): boolean {
	const devKey = String(dirStat.dev);
	if (process.platform === "darwin") {
		const cached = darwinVolumeCaseInsensitiveCache.get(devKey);
		if (cached !== undefined) return cached;
	}

	let decided: boolean | null = null;
	try {
		const entries = readdirSync(dirPath);
		for (const entry of entries) {
			const flipped = flipFirstAsciiAlpha(entry);
			if (!flipped || flipped === entry) continue;
			const origPath = join(dirPath, entry);
			const origSt = lstatSync(origPath, { bigint: true, throwIfNoEntry: false });
			if (!origSt) continue;
			const altSt = lstatSync(join(dirPath, flipped), { bigint: true, throwIfNoEntry: false });
			if (altSt) {
				if (altSt.dev === origSt.dev && altSt.ino === origSt.ino) {
					if (origSt.isDirectory() || origSt.nlink === 1n) {
						decided = true;
						break;
					}
					continue;
				}
				const origAfter = lstatSync(origPath, { bigint: true, throwIfNoEntry: false });
				if (origAfter && origAfter.dev === origSt.dev && origAfter.ino === origSt.ino) {
					decided = false;
					break;
				}
				continue;
			}
			const origAfter = lstatSync(origPath, { bigint: true, throwIfNoEntry: false });
			if (origAfter && origAfter.dev === origSt.dev && origAfter.ino === origSt.ino) {
				decided = false;
				break;
			}
		}
	} catch {
		// Fall through to same-device ancestor, pathconf, or controlled ASCII probe.
	}

	if (decided === null) {
		const isLinuxHost = process.platform === "linux" || existsSync("/proc/self/fd");
		let curPath = dirPath;
		let curSt: { readonly dev: bigint; readonly ino: bigint } = dirStat;
		while (true) {
			const parentPath = dirname(curPath);
			if (!parentPath || parentPath === curPath) break;
			const pSt = lstatSync(parentPath, { bigint: true, throwIfNoEntry: false });
			if (!pSt || pSt.isSymbolicLink() || !pSt.isDirectory() || pSt.dev !== dirStat.dev) break;
			const base = parse(curPath).base;
			const flipped = flipFirstAsciiAlpha(base);
			if (flipped && flipped !== base) {
				const altSt = lstatSync(join(parentPath, flipped), { bigint: true, throwIfNoEntry: false });
				if (altSt && altSt.dev === curSt.dev && altSt.ino === curSt.ino) {
					decided = true;
					break;
				}
				if (!isLinuxHost) {
					if (altSt) {
						decided = false;
						break;
					}
					const curAfter = lstatSync(curPath, { bigint: true, throwIfNoEntry: false });
					if (curAfter && curAfter.dev === curSt.dev && curAfter.ino === curSt.ino) {
						decided = false;
						break;
					}
				}
			}
			curPath = parentPath;
			curSt = pSt;
		}
	}

	if (decided === null && process.platform === "darwin" && existsSync("/usr/bin/perl") && hasChildProcessPermission()) {
		try {
			const out = execFileSync(
				"/usr/bin/perl",
				["-MPOSIX", "-e", "my $v = POSIX::pathconf($ARGV[0], 11); print(!defined($v) ? '' : (int($v) == 0 ? '1' : '0'));", dirPath],
				{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
			).trim();
			if (out === "1" || out === "0") {
				decided = out === "1";
			}
		} catch {
			// Fall through to controlled ASCII probe.
		}
	}

	if (decided === null) {
		decided = runControlledAsciiCaseProbe(dirPath);
	}

	if (process.platform === "darwin" && decided !== null) {
		darwinVolumeCaseInsensitiveCache.set(devKey, decided);
	}
	return decided ?? process.platform === "win32";
}

export function probeDirectoryCaseInsensitive(dirPath: string): boolean {
	try {
		const st = statSync(dirPath, { bigint: true, throwIfNoEntry: false });
		if (!st || !st.isDirectory()) {
			return process.platform === "win32" || process.platform === "darwin";
		}
		return probeExistingDirectoryCaseInsensitive(dirPath, st);
	} catch {
		return false;
	}
}

function resolveDestinationEquivalence(
	realRoot: string,
	parts: readonly string[],
): {
	readonly caseInsensitive: boolean;
	readonly leafTag: string;
	readonly destKey: string;
	readonly parentExists: boolean;
	readonly deepestDir: string;
	readonly deepestSt: { readonly dev: bigint; readonly ino: bigint };
} {
	const rootSt = lstatSync(realRoot, { bigint: true });
	let deepestDir = realRoot;
	let deepestSt: { readonly dev: bigint; readonly ino: bigint } = rootSt;
	let deepestIdx = 0;
	for (let i = 0; i < parts.length - 1; i += 1) {
		const candidate = join(deepestDir, parts[i]!);
		const st = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) break;
		deepestDir = candidate;
		deepestSt = st;
		deepestIdx = i + 1;
	}
	const caseInsensitive = probeExistingDirectoryCaseInsensitive(deepestDir, deepestSt);
	const effectiveParts = caseInsensitive ? parts.map(foldSafeWriteCaseKey) : parts;
	const leafKey = effectiveParts[effectiveParts.length - 1]!;
	const remainingEffectiveParts = effectiveParts.slice(deepestIdx);
	return {
		caseInsensitive,
		leafTag: computeSafeWriteLeafTag(leafKey),
		destKey: `${String(deepestSt.dev)}:${String(deepestSt.ino)}\0${remainingEffectiveParts.join("/")}`,
		parentExists: deepestIdx === parts.length - 1,
		deepestDir,
		deepestSt,
	};
}

function computeSafeWriteLeafTag(leafKey: string): string {
	return createHash("sha256").update(leafKey, "utf8").digest("hex").slice(0, 12);
}

function extractSafeWriteToken(tempName: string): string {
	return tempName.startsWith(".fht-safe-") && tempName.endsWith(".tmp") && tempName.length > 14
		? tempName.slice(10, -4)
		: randomUUID().slice(0, 8);
}

function errorCode(err: unknown): string | undefined {
	return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

function isRelativeWithin(rel: string): boolean {
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const WIN32_SAFE_WRITE_SERVER_PS = [
	"$ErrorActionPreference = 'Stop'",
	"Add-Type -TypeDefinition @'",
	"using System;",
	"using System.Collections.Generic;",
	"using System.IO;",
	"using System.Runtime.InteropServices;",
	"using System.Text;",
	"using Microsoft.Win32.SafeHandles;",
	"public static class FhtNtWriteServer {",
	"  private const uint DIR_TRAVERSE_ATTR_ACCESS = 0x000000A0u;",
	"  private const uint DIR_LIST_ACCESS = 0x001000A1u;",
	"  private const uint DIR_CREATE_ACCESS = 0x001000A6u;",
	"  private const uint FILE_STAGE_ACCESS = 0x40110180u;",
	"  private const uint DELETE_ATTR_SYNC = 0x00110180u;",
	"  private const uint READ_ATTR_SYNC = 0x00100080u;",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct UNICODE_STRING { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct OBJECT_ATTRIBUTES {",
	"    public int Length; public IntPtr RootDirectory; public IntPtr ObjectName;",
	"    public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;",
	"  }",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct IO_STATUS_BLOCK { public IntPtr Status; public IntPtr Information; }",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct BY_HANDLE_FILE_INFORMATION {",
	"    public uint FileAttributes; public uint CreationTimeLow; public uint CreationTimeHigh;",
	"    public uint LastAccessTimeLow; public uint LastAccessTimeHigh; public uint LastWriteTimeLow; public uint LastWriteTimeHigh;",
	"    public uint VolumeSerialNumber; public uint FileSizeHigh; public uint FileSizeLow;",
	"    public uint NumberOfLinks; public uint FileIndexHigh; public uint FileIndexLow;",
	"  }",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct FILE_ID_INFO {",
	"    public ulong VolumeSerialNumber;",
	"    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] FileId;",
	"  }",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct FILE_BASIC_INFO {",
	"    public long CreationTime; public long LastAccessTime; public long LastWriteTime; public long ChangeTime;",
	"    public uint FileAttributes; public uint Reserved;",
	"  }",
	"  [StructLayout(LayoutKind.Sequential)]",
	"  private struct FILE_DISPOSITION_INFO { [MarshalAs(UnmanagedType.U1)] public bool DeleteFile; }",
	"  private sealed class StagedWrite {",
	"    public IntPtr ParentDh; public IntPtr HeldStageHandle; public string ParentId; public string TempEntryId; public string DriveRoot;",
	"    public string[] RootSegs; public string[] ParentSegs; public string TempName; public string LeafName;",
	"    public bool WantReadOnly; public bool CaseFold;",
	"  }",
	"  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
	"  private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareAccess, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern uint GetFileType(IntPtr hFile);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool GetFileInformationByHandleEx(IntPtr hFile, int FileInformationClass, out FILE_ID_INFO lpFileInformation, uint dwBufferSize);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool SetFileInformationByHandle(IntPtr hFile, int FileInformationClass, ref FILE_BASIC_INFO lpFileInformation, uint dwBufferSize);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool SetFileInformationByHandle(IntPtr hFile, int FileInformationClass, ref FILE_DISPOSITION_INFO lpFileInformation, uint dwBufferSize);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool CloseHandle(IntPtr hObject);",
	"  [DllImport(\"ntdll.dll\")]",
	"  private static extern int NtCreateFile(out IntPtr FileHandle, uint DesiredAccess, ref OBJECT_ATTRIBUTES ObjectAttributes, out IO_STATUS_BLOCK IoStatusBlock, IntPtr AllocationSize, uint FileAttributes, uint ShareAccess, uint CreateDisposition, uint CreateOptions, IntPtr EaBuffer, uint EaLength);",
	"  [DllImport(\"ntdll.dll\")]",
	"  private static extern int NtQueryDirectoryFile(IntPtr FileHandle, IntPtr Event, IntPtr ApcRoutine, IntPtr ApcContext, out IO_STATUS_BLOCK IoStatusBlock, IntPtr FileInformation, uint Length, int FileInformationClass, [MarshalAs(UnmanagedType.U1)] bool ReturnSingleEntry, IntPtr FileName, [MarshalAs(UnmanagedType.U1)] bool RestartScan);",
	"  [DllImport(\"ntdll.dll\")]",
	"  private static extern int NtQueryInformationFile(IntPtr FileHandle, out IO_STATUS_BLOCK IoStatusBlock, IntPtr FileInformation, uint Length, int FileInformationClass);",
	"  [DllImport(\"ntdll.dll\")]",
	"  private static extern int NtSetInformationFile(IntPtr FileHandle, out IO_STATUS_BLOCK IoStatusBlock, IntPtr FileInformation, uint Length, int FileInformationClass);",
	"  private static string[] SplitSegs(string raw) {",
	"    if (string.IsNullOrEmpty(raw)) return new string[0];",
	"    return raw.Split(new char[] { '\\n' });",
	"  }",
	"  private static string DecodeB64(string b64) {",
	"    if (string.IsNullOrEmpty(b64)) return string.Empty;",
	"    return Encoding.UTF8.GetString(Convert.FromBase64String(b64));",
	"  }",
	"  private static void ValidateSeg(string name) {",
	"    if (string.IsNullOrEmpty(name) || name == \".\" || name == \"..\" || name.IndexOf('\\\\') >= 0 || name.IndexOf('/') >= 0 || name.IndexOf(':') >= 0 || name.IndexOf('\\0') >= 0 || name.Length * 2 > 65530)",
	"      throw new InvalidOperationException(\"OUTSIDE\");",
	"  }",
	"  private static bool IsParentCaseInsensitive(IntPtr parentDh) {",
	"    IntPtr buf = Marshal.AllocHGlobal(4);",
	"    try {",
	"      Marshal.WriteInt32(buf, 0, 0);",
	"      IO_STATUS_BLOCK iosb;",
	"      int st = NtQueryInformationFile(parentDh, out iosb, buf, 4u, 71);",
	"      if (st == 0) return (Marshal.ReadInt32(buf, 0) & 1) == 0;",
	"      return true;",
	"    } finally {",
	"      Marshal.FreeHGlobal(buf);",
	"    }",
	"  }",
	"  private static string FoldLeafKey(string leafName, bool caseFold) {",
	"    if (!caseFold) return leafName;",
	"    return leafName.Normalize(NormalizationForm.FormD).Replace(\"\\u0131\", \"\\0\\u0131\").ToUpperInvariant().ToLowerInvariant().Replace(\"\\0\\u0131\", \"\\u0131\").Normalize(NormalizationForm.FormC);",
	"  }",
	"  private static string InspectDirHandle(IntPtr h) {",
	"    if (GetFileType(h) != 1u) throw new InvalidOperationException(\"OUTSIDE\");",
	"    BY_HANDLE_FILE_INFORMATION info;",
	"    if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"OUTSIDE\");",
	"    if ((info.FileAttributes & 0x400u) != 0 || (info.FileAttributes & 0x10u) == 0) throw new InvalidOperationException(\"OUTSIDE\");",
	"    FILE_ID_INFO id128;",
	"    if (GetFileInformationByHandleEx(h, 0x12, out id128, (uint)Marshal.SizeOf(typeof(FILE_ID_INFO))) && id128.VolumeSerialNumber != 0 && id128.FileId != null && id128.FileId.Length == 16) {",
	"      for (int i = 0; i < 16; i++) {",
	"        if (id128.FileId[i] != 0)",
	"          return id128.VolumeSerialNumber.ToString(\"x16\") + \":\" + BitConverter.ToString(id128.FileId).Replace(\"-\", \"\").ToLowerInvariant();",
	"      }",
	"    }",
	"    ulong fid = ((ulong)info.FileIndexHigh << 32) | info.FileIndexLow;",
	"    if (info.VolumeSerialNumber == 0 || fid == 0) throw new InvalidOperationException(\"OUTSIDE\");",
	"    return info.VolumeSerialNumber.ToString(\"x8\") + \":\" + fid.ToString(\"x16\");",
	"  }",
	"  private static string InspectAnyHandleId(IntPtr h) {",
	"    if (GetFileType(h) != 1u) throw new InvalidOperationException(\"IO_ERR\");",
	"    BY_HANDLE_FILE_INFORMATION info;",
	"    if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"    FILE_ID_INFO id128;",
	"    if (GetFileInformationByHandleEx(h, 0x12, out id128, (uint)Marshal.SizeOf(typeof(FILE_ID_INFO))) && id128.VolumeSerialNumber != 0 && id128.FileId != null && id128.FileId.Length == 16) {",
	"      for (int i = 0; i < 16; i++) {",
	"        if (id128.FileId[i] != 0)",
	"          return id128.VolumeSerialNumber.ToString(\"x16\") + \":\" + BitConverter.ToString(id128.FileId).Replace(\"-\", \"\").ToLowerInvariant();",
	"      }",
	"    }",
	"    ulong fid = ((ulong)info.FileIndexHigh << 32) | info.FileIndexLow;",
	"    if (info.VolumeSerialNumber == 0 || fid == 0) throw new InvalidOperationException(\"IO_ERR\");",
	"    return info.VolumeSerialNumber.ToString(\"x8\") + \":\" + fid.ToString(\"x16\");",
	"  }",
	"  private static string ProbeExistingIdRelative(IntPtr parentDh, string name) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, READ_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) return null;",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try { return InspectAnyHandleId(h); } finally { CloseHandle(h); }",
	"  }",
	"  private static string ProbeExistingIdAndLinksRelative(IntPtr parentDh, string name, out uint numLinks, out bool isDir) {",
	"    numLinks = 0u;",
	"    isDir = false;",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, READ_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) return null;",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      numLinks = info.NumberOfLinks;",
	"      isDir = (info.FileAttributes & 0x10u) != 0 && (info.FileAttributes & 0x400u) == 0;",
	"      return InspectAnyHandleId(h);",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static IntPtr AcquireDestLockRelative(IntPtr parentDh, string leafTag) {",
	"    string lockName = \".fht-lock-\" + leafTag + \".lock\";",
	"    for (int attempt = 0; attempt < 13; attempt++) {",
	"      IntPtr lh;",
	"      int st = RawNtOpen(parentDh, lockName, 0xC0110080u, 0x80u, 0u, 3u, 0x00201060u, out lh);",
	"      if (st == 0) {",
	"        BY_HANDLE_FILE_INFORMATION info;",
	"        if (!GetFileInformationByHandle(lh, out info) || (info.FileAttributes & 0x410u) != 0) {",
	"          CloseHandle(lh);",
	"          throw new InvalidOperationException(\"OUTSIDE\");",
	"        }",
	"        return lh;",
	"      }",
	"      uint code = (uint)st;",
	"      if (code == 0xC0000043u || code == 0xC0000056u || code == 0xC0000035u) {",
	"        System.Threading.Thread.Sleep(15);",
	"        continue;",
	"      }",
	"      if (code == 0xC0000022u) throw new InvalidOperationException(\"EACCES\");",
	"      throw new InvalidOperationException(\"OUTSIDE\");",
	"    }",
	"    throw new InvalidOperationException(\"EBUSY\");",
	"  }",
	"  private static IntPtr OpenDriveRoot(string driveRoot, bool forListing) {",
	"    uint access = forListing ? DIR_LIST_ACCESS : DIR_TRAVERSE_ATTR_ACCESS;",
	"    IntPtr h = CreateFileW(driveRoot, access, 0x00000007u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero);",
	"    if (h == IntPtr.Zero || h == new IntPtr(-1)) {",
	"      int werr = Marshal.GetLastWin32Error();",
	"      if (werr == 5) throw new InvalidOperationException(\"EACCES\");",
	"      if (werr == 32 || werr == 33) throw new InvalidOperationException(\"EBUSY\");",
	"      if (werr == 2 || werr == 3 || werr == 267) throw new InvalidOperationException(\"OUTSIDE\");",
	"      throw new InvalidOperationException(\"IO_ERR\");",
	"    }",
	"    try { InspectDirHandle(h); return h; } catch { CloseHandle(h); throw; }",
	"  }",
	"  private static int RawNtOpen(IntPtr parent, string name, uint access, uint fileAttrs, uint share, uint disp, uint opts, out IntPtr child) {",
	"    ValidateSeg(name);",
	"    IntPtr namePtr = Marshal.StringToHGlobalUni(name);",
	"    IntPtr uPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));",
	"    try {",
	"      UNICODE_STRING u = new UNICODE_STRING { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = namePtr };",
	"      Marshal.StructureToPtr(u, uPtr, false);",
	"      OBJECT_ATTRIBUTES oa = new OBJECT_ATTRIBUTES { Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)), RootDirectory = parent, ObjectName = uPtr, Attributes = 0x00000040u, SecurityDescriptor = IntPtr.Zero, SecurityQualityOfService = IntPtr.Zero };",
	"      IO_STATUS_BLOCK iosb;",
	"      return NtCreateFile(out child, access, ref oa, out iosb, IntPtr.Zero, fileAttrs, share, disp, opts, IntPtr.Zero, 0u);",
	"    } finally {",
	"      Marshal.FreeHGlobal(uPtr);",
	"      Marshal.FreeHGlobal(namePtr);",
	"    }",
	"  }",
	"  private static IntPtr OpenRelativeDir(IntPtr parent, string name, bool createIfMissing, bool forListing, bool isRootSeg, out string dirId) {",
	"    uint openAccess = forListing ? DIR_LIST_ACCESS : DIR_TRAVERSE_ATTR_ACCESS;",
	"    uint openOpts = forListing ? 0x00200021u : 0x00200001u;",
	"    IntPtr child;",
	"    int st = RawNtOpen(parent, name, openAccess, 0u, 7u, 1u, openOpts, out child);",
	"    if (st != 0 && createIfMissing && (uint)st == 0xC0000034u) {",
	"      uint createAccess = forListing ? (DIR_CREATE_ACCESS | 0x0001u) : DIR_CREATE_ACCESS;",
	"      st = RawNtOpen(parent, name, createAccess, 0x80u, 7u, 2u, 0x00200021u, out child);",
	"      if (st != 0 && (uint)st == 0xC0000035u) {",
	"        st = RawNtOpen(parent, name, openAccess, 0u, 7u, 1u, openOpts, out child);",
	"      }",
	"    }",
	"    if (st != 0) {",
	"      uint code = (uint)st;",
	"      if (code == 0xC0000022u) throw new InvalidOperationException(\"EACCES\");",
	"      if (code == 0xC0000034u || code == 0xC000003Au) throw new InvalidOperationException(isRootSeg ? \"OUTSIDE\" : \"PARENT_MISSING\");",
	"      if (code == 0xC0000103u || code == 0xC0000275u || code == 0xC0000033u || code == 0xC0000039u) throw new InvalidOperationException(\"OUTSIDE\");",
	"      if (code == 0xC0000043u || code == 0xC0000056u) throw new InvalidOperationException(\"EBUSY\");",
	"      throw new InvalidOperationException(\"IO_ERR\");",
	"    }",
	"    try { dirId = InspectDirHandle(child); return child; }",
	"    catch { if (child != IntPtr.Zero && child != new IntPtr(-1)) CloseHandle(child); throw; }",
	"  }",
	"  private static IntPtr WalkParentDir(string driveRoot, string[] rootSegs, string[] parentSegs, bool createParents, bool openFinalForList, out string dirId) {",
	"    int totalSegs = rootSegs.Length + parentSegs.Length;",
	"    IntPtr dh = OpenDriveRoot(driveRoot, openFinalForList && totalSegs == 0);",
	"    dirId = InspectDirHandle(dh);",
	"    int idx = 0;",
	"    try {",
	"      foreach (string seg in rootSegs) {",
	"        idx++;",
	"        IntPtr next = OpenRelativeDir(dh, seg, false, openFinalForList && idx == totalSegs, true, out dirId);",
	"        CloseHandle(dh);",
	"        dh = next;",
	"      }",
	"      foreach (string seg in parentSegs) {",
	"        idx++;",
	"        IntPtr next = OpenRelativeDir(dh, seg, createParents, openFinalForList && idx == totalSegs, false, out dirId);",
	"        CloseHandle(dh);",
	"        dh = next;",
	"      }",
	"      return dh;",
	"    } catch {",
	"      CloseHandle(dh);",
	"      throw;",
	"    }",
	"  }",
	"  private static IntPtr LocateParentDirByIdentity(string driveRoot, string[] rootSegs, string targetDirId) {",
	"    string rootId;",
	"    IntPtr rootDh = WalkParentDir(driveRoot, rootSegs, new string[0], false, true, out rootId);",
	"    if (string.Equals(rootId, targetDirId, StringComparison.Ordinal)) return rootDh;",
	"    var seenIds = new HashSet<string>(StringComparer.Ordinal);",
	"    seenIds.Add(rootId);",
	"    var qHandles = new Queue<IntPtr>();",
	"    qHandles.Enqueue(rootDh);",
	"    int visited = 0;",
	"    bool inconclusive = false;",
	"    try {",
	"      while (qHandles.Count > 0) {",
	"        if (visited >= 65536) { inconclusive = true; break; }",
	"        IntPtr cur = qHandles.Dequeue();",
	"        visited++;",
	"        try {",
	"          List<string> children;",
	"          try { children = EnumerateHandleChildren(cur); } catch { inconclusive = true; continue; }",
	"          foreach (string name in children) {",
	"            IntPtr sub;",
	"            int st = RawNtOpen(cur, name, DIR_LIST_ACCESS, 0u, 7u, 1u, 0x00200021u, out sub);",
	"            if (st != 0) {",
	"              uint code = (uint)st;",
	"              if (code != 0xC0000034u && code != 0xC0000103u && code != 0xC0000275u) inconclusive = true;",
	"              continue;",
	"            }",
	"            string subId;",
	"            try { subId = InspectDirHandle(sub); }",
	"            catch { CloseHandle(sub); continue; }",
	"            if (string.Equals(subId, targetDirId, StringComparison.Ordinal)) return sub;",
	"            if (seenIds.Add(subId)) {",
	"              qHandles.Enqueue(sub);",
	"            } else {",
	"              CloseHandle(sub);",
	"            }",
	"          }",
	"        } finally {",
	"          CloseHandle(cur);",
	"        }",
	"      }",
	"      throw new InvalidOperationException(inconclusive ? \"PARENT_SEARCH_INCONCLUSIVE\" : \"PARENT_NOT_LOCATED\");",
	"    } finally {",
	"      while (qHandles.Count > 0) CloseHandle(qHandles.Dequeue());",
	"    }",
	"  }",
	"  private static void SetExactAttributes(IntPtr h, uint attrs, string errTag) {",
	"    uint nextAttrs = attrs == 0 ? 0x80u : attrs;",
	"    FILE_BASIC_INFO bi = new FILE_BASIC_INFO { FileAttributes = nextAttrs };",
	"    if (!SetFileInformationByHandle(h, 0, ref bi, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)))) {",
	"      throw new InvalidOperationException(errTag);",
	"    }",
	"  }",
	"  private static void ClearReadOnlyChecked(IntPtr h, uint attrs) {",
	"    if ((attrs & 1u) != 0) SetExactAttributes(h, attrs & ~1u, \"ATTR_ERR\");",
	"  }",
	"  private static string ComputeSha256Tag12(string key) {",
	"    byte[] hash;",
	"    using (var sha = System.Security.Cryptography.SHA256.Create()) {",
	"      hash = sha.ComputeHash(Encoding.UTF8.GetBytes(key));",
	"    }",
	"    var sb = new StringBuilder(12);",
	"    for (int i = 0; i < 6; i++) sb.Append(hash[i].ToString(\"x2\"));",
	"    return sb.ToString();",
	"  }",
	"  private static string ComputeLeafTag(string leafName, bool caseFold) {",
	"    return ComputeSha256Tag12(FoldLeafKey(leafName, caseFold));",
	"  }",
	"  private static HashSet<string> ComputeSeedTagsForLeaf(string leafSpelling, bool caseFold) {",
	"    var tags = new HashSet<string>(StringComparer.Ordinal);",
	"    if (!caseFold) {",
	"      tags.Add(ComputeSha256Tag12(leafSpelling));",
	"      return tags;",
	"    }",
	"    tags.Add(ComputeLeafTag(leafSpelling, true));",
	"    tags.Add(ComputeSha256Tag12(leafSpelling));",
	"    tags.Add(ComputeSha256Tag12(leafSpelling.Normalize(NormalizationForm.FormC).ToLowerInvariant()));",
	"    return tags;",
	"  }",
	"  private static HashSet<string> ComputeAllowedTagsForLeaf(string leafSpelling, bool caseFold) {",
	"    var tags = ComputeSeedTagsForLeaf(leafSpelling, caseFold);",
	"    if (caseFold) {",
	"      tags.Add(ComputeSha256Tag12(leafSpelling.Normalize(NormalizationForm.FormD).ToUpperInvariant().ToLowerInvariant().Normalize(NormalizationForm.FormC)));",
	"    }",
	"    return tags;",
	"  }",
	"  private static bool AreNamesEquivalentRelative(IntPtr parentDh, string nameA, string nameB, bool caseFold) {",
	"    if (string.Equals(nameA, nameB, StringComparison.Ordinal)) return true;",
	"    if (!caseFold) return false;",
	"    try { ValidateSeg(nameA); ValidateSeg(nameB); } catch { return false; }",
	"    try {",
	"      uint linksA, linksB;",
	"      bool dirA, dirB;",
	"      string idA = ProbeExistingIdAndLinksRelative(parentDh, nameA, out linksA, out dirA);",
	"      string idB = ProbeExistingIdAndLinksRelative(parentDh, nameB, out linksB, out dirB);",
	"      if (idA != null && idB != null) {",
	"        if (!string.Equals(idA, idB, StringComparison.Ordinal)) return false;",
	"        if (dirA || linksA <= 1u) return true;",
	"        List<string> children = EnumerateHandleChildren(parentDh);",
	"        bool sawA = false, sawB = false;",
	"        foreach (string child in children) {",
	"          if (string.Equals(child, nameA, StringComparison.Ordinal)) sawA = true;",
	"          if (string.Equals(child, nameB, StringComparison.Ordinal)) sawB = true;",
	"        }",
	"        if (sawA && sawB) return false;",
	"        int sameIdCount = 0;",
	"        foreach (string child in children) {",
	"          string cid = null;",
	"          try { cid = ProbeExistingIdRelative(parentDh, child); } catch {}",
	"          if (cid != null && string.Equals(cid, idA, StringComparison.Ordinal)) {",
	"            sameIdCount++;",
	"            if (sameIdCount >= 2) break;",
	"          }",
	"        }",
	"        if (sameIdCount == 1) return true;",
	"      } else if (idA != null) {",
	"        string againA = ProbeExistingIdRelative(parentDh, nameA);",
	"        if (againA != null && string.Equals(againA, idA, StringComparison.Ordinal)) return false;",
	"      } else if (idB != null) {",
	"        string againB = ProbeExistingIdRelative(parentDh, nameB);",
	"        if (againB != null && string.Equals(againB, idB, StringComparison.Ordinal)) return false;",
	"      }",
	"    } catch {}",
	"    string probeDirName = \".fht-eqp-\" + Guid.NewGuid().ToString(\"N\").Substring(0, 8);",
	"    IntPtr pdh;",
	"    int dst = RawNtOpen(parentDh, probeDirName, DIR_CREATE_ACCESS | 0x00010000u, 0x10u, 7u, 2u, 0x00204021u, out pdh);",
	"    if (dst == 0) {",
	"      try {",
	"        IntPtr pfh;",
	"        int fst = RawNtOpen(pdh, nameA, READ_ATTR_SYNC | 0x00010000u, 0x80u, 7u, 2u, 0x00200060u, out pfh);",
	"        if (fst == 0) {",
	"          string createdId = null;",
	"          try { createdId = InspectAnyHandleId(pfh); } finally { CloseHandle(pfh); }",
	"          string otherId = null;",
	"          try { otherId = ProbeExistingIdRelative(pdh, nameB); } catch {}",
	"          try { DeleteRelativeSingleChecked(pdh, nameA); } catch {}",
	"          if (createdId != null) return otherId != null && string.Equals(createdId, otherId, StringComparison.Ordinal);",
	"        }",
	"      } finally {",
	"        try {",
	"          FILE_DISPOSITION_INFO ddisp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"          SetFileInformationByHandle(pdh, 4, ref ddisp, 1u);",
	"        } catch {}",
	"        CloseHandle(pdh);",
	"      }",
	"    }",
	"    return string.Equals(nameA, nameB, StringComparison.OrdinalIgnoreCase);",
	"  }",
	"  private static string ExtractToken(string tempName) {",
	"    if (tempName.StartsWith(\".fht-safe-\") && tempName.EndsWith(\".tmp\") && tempName.Length > 14) {",
	"      return tempName.Substring(10, tempName.Length - 14);",
	"    }",
	"    return Guid.NewGuid().ToString(\"N\").Substring(0, 8);",
	"  }",
	"  private static string ComputeBackupName(string leafName, string tempName, bool caseFold) {",
	"    return \".fht-bak-\" + ComputeLeafTag(leafName, caseFold) + \"-\" + ExtractToken(tempName) + \".tmp\";",
	"  }",
	"  private static string ComputeTxName(string leafName, string tempName, bool caseFold) {",
	"    return \".fht-tx-\" + ComputeLeafTag(leafName, caseFold) + \"-\" + ExtractToken(tempName) + \".json\";",
	"  }",
	"  private static string EscapeJsonStr(string s) {",
	"    var sb = new StringBuilder(s.Length + 8);",
	"    foreach (char c in s) {",
	"      if (c == '\\\\') sb.Append(\"\\\\\\\\\");",
	"      else if (c == '\"') sb.Append(\"\\\\\\\"\");",
	"      else if (c < 0x20) sb.Append(\"\\\\u\" + ((int)c).ToString(\"x4\"));",
	"      else sb.Append(c);",
	"    }",
	"    return sb.ToString();",
	"  }",
	"  private static string BuildTxJson(string leafName, string tag, string tempName, string backupName, string phase, string origDirId, string stagedFileId, int atomicMode) {",
	"    string tok = ExtractToken(tempName);",
	"    string atomicTail = atomicMode == 1 ? \",\\\"atomic\\\":true\" : (atomicMode == 0 ? \",\\\"atomic\\\":false\" : string.Empty);",
	"    return \"{\\\"v\\\":1,\\\"leaf\\\":\\\"\" + EscapeJsonStr(leafName) + \"\\\",\\\"leafTag\\\":\\\"\" + tag + \"\\\",\\\"token\\\":\\\"\" + EscapeJsonStr(tok) + \"\\\",\\\"tempName\\\":\\\"\" + EscapeJsonStr(tempName) + \"\\\",\\\"backupName\\\":\\\"\" + EscapeJsonStr(backupName) + \"\\\",\\\"phase\\\":\\\"\" + phase + \"\\\",\\\"origDirId\\\":\\\"\" + EscapeJsonStr(origDirId ?? string.Empty) + \"\\\",\\\"stagedFileId\\\":\\\"\" + EscapeJsonStr(stagedFileId ?? string.Empty) + \"\\\"\" + atomicTail + \"}\\n\";",
	"  }",
	"  private static void SkipJsonWs(string s, ref int pos) {",
	"    while (pos < s.Length && (s[pos] == ' ' || s[pos] == '\\t' || s[pos] == '\\r' || s[pos] == '\\n')) pos++;",
	"  }",
	"  private static bool TryReadJsonString(string s, ref int pos, out string val) {",
	"    val = null;",
	"    if (pos >= s.Length || s[pos] != '\"') return false;",
	"    pos++;",
	"    var sb = new StringBuilder();",
	"    while (pos < s.Length) {",
	"      char c = s[pos++];",
	"      if (c == '\"') { val = sb.ToString(); return true; }",
	"      if (c < 0x20) return false;",
	"      if (c == '\\\\') {",
	"        if (pos >= s.Length) return false;",
	"        char e = s[pos++];",
	"        if (e == '\"' || e == '\\\\' || e == '/') sb.Append(e);",
	"        else if (e == 'b') sb.Append('\\b');",
	"        else if (e == 'f') sb.Append('\\f');",
	"        else if (e == 'n') sb.Append('\\n');",
	"        else if (e == 'r') sb.Append('\\r');",
	"        else if (e == 't') sb.Append('\\t');",
	"        else if (e == 'u') {",
	"          if (pos + 4 > s.Length) return false;",
	"          int codeUnit;",
	"          if (!int.TryParse(s.Substring(pos, 4), System.Globalization.NumberStyles.AllowHexSpecifier, System.Globalization.CultureInfo.InvariantCulture, out codeUnit)) return false;",
	"          pos += 4;",
	"          if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {",
	"            if (pos + 6 > s.Length || s[pos] != '\\\\' || s[pos + 1] != 'u') return false;",
	"            int lowUnit;",
	"            if (!int.TryParse(s.Substring(pos + 2, 4), System.Globalization.NumberStyles.AllowHexSpecifier, System.Globalization.CultureInfo.InvariantCulture, out lowUnit) || lowUnit < 0xDC00 || lowUnit > 0xDFFF) return false;",
	"            sb.Append((char)codeUnit);",
	"            sb.Append((char)lowUnit);",
	"            pos += 6;",
	"          } else if (codeUnit >= 0xDC00 && codeUnit <= 0xDFFF) {",
	"            return false;",
	"          } else {",
	"            sb.Append((char)codeUnit);",
	"          }",
	"        } else return false;",
	"      } else sb.Append(c);",
	"    }",
	"    return false;",
	"  }",
	"  private static bool IsAllowedTxKey(string key) {",
	"    return key == \"v\" || key == \"leaf\" || key == \"leafTag\" || key == \"token\" || key == \"tempName\" || key == \"backupName\" || key == \"phase\" || key == \"origDirId\" || key == \"stagedFileId\" || key == \"atomic\";",
	"  }",
	"  private static bool IsHex12(string s) {",
	"    if (string.IsNullOrEmpty(s) || s.Length != 12) return false;",
	"    for (int i = 0; i < 12; i++) {",
	"      char c = s[i];",
	"      if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;",
	"    }",
	"    return true;",
	"  }",
	"  private static bool TryPeekTxLeaf(string raw, out string leafVal) {",
	"    leafVal = null;",
	"    if (string.IsNullOrEmpty(raw) || raw.Length > 16384) return false;",
	"    int pos = 0;",
	"    SkipJsonWs(raw, ref pos);",
	"    if (pos >= raw.Length || raw[pos] != '{') return false;",
	"    pos++;",
	"    while (pos < raw.Length) {",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos >= raw.Length || raw[pos] == '}') break;",
	"      string k;",
	"      if (!TryReadJsonString(raw, ref pos, out k)) return false;",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos >= raw.Length || raw[pos] != ':') return false;",
	"      pos++;",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos >= raw.Length) return false;",
	"      if (raw[pos] == '\"') {",
	"        string sv;",
	"        if (!TryReadJsonString(raw, ref pos, out sv)) return false;",
	"        if (k == \"leaf\") { leafVal = sv; return true; }",
	"      } else {",
	"        while (pos < raw.Length && raw[pos] != ',' && raw[pos] != '}') pos++;",
	"      }",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos < raw.Length && raw[pos] == ',') { pos++; continue; }",
	"      break;",
	"    }",
	"    return false;",
	"  }",
	"  private static bool TryParseStrictTxJson(IntPtr parentDh, string raw, string expectedLeaf, string fileTag, string expectedTok, bool caseFold, out string actualLeaf, out string actualTag, out string phase, out string backupName, out string tempName, out string origDirId, out string stagedFileId, out int atomicMode) {",
	"    actualLeaf = null; actualTag = null; phase = null; backupName = null; tempName = null; origDirId = string.Empty; stagedFileId = string.Empty; atomicMode = -1;",
	"    if (string.IsNullOrEmpty(raw) || raw.Length > 16384) return false;",
	"    int pos = 0;",
	"    SkipJsonWs(raw, ref pos);",
	"    if (pos >= raw.Length || raw[pos] != '{') return false;",
	"    pos++;",
	"    SkipJsonWs(raw, ref pos);",
	"    if (pos < raw.Length && raw[pos] == '}') return false;",
	"    var fields = new Dictionary<string, string>(StringComparer.Ordinal);",
	"    int versionVal = -1;",
	"    int parsedAtomic = -1;",
	"    while (true) {",
	"      SkipJsonWs(raw, ref pos);",
	"      string key;",
	"      if (!TryReadJsonString(raw, ref pos, out key) || !IsAllowedTxKey(key) || fields.ContainsKey(key) || (key == \"v\" && versionVal != -1) || (key == \"atomic\" && parsedAtomic != -1)) return false;",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos >= raw.Length || raw[pos] != ':') return false;",
	"      pos++;",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos >= raw.Length) return false;",
	"      if (key == \"v\") {",
	"        int start = pos;",
	"        if (raw[pos] == '-') pos++;",
	"        if (pos >= raw.Length) return false;",
	"        if (raw[pos] == '0') {",
	"          pos++;",
	"          if (pos < raw.Length && raw[pos] >= '0' && raw[pos] <= '9') return false;",
	"        } else if (raw[pos] >= '1' && raw[pos] <= '9') {",
	"          pos++;",
	"          while (pos < raw.Length && raw[pos] >= '0' && raw[pos] <= '9') pos++;",
	"        } else return false;",
	"        if (pos < raw.Length && raw[pos] == '.') {",
	"          pos++;",
	"          if (pos >= raw.Length || raw[pos] < '0' || raw[pos] > '9') return false;",
	"          while (pos < raw.Length && raw[pos] >= '0' && raw[pos] <= '9') pos++;",
	"        }",
	"        if (pos < raw.Length && (raw[pos] == 'e' || raw[pos] == 'E')) {",
	"          pos++;",
	"          if (pos < raw.Length && (raw[pos] == '+' || raw[pos] == '-')) pos++;",
	"          if (pos >= raw.Length || raw[pos] < '0' || raw[pos] > '9') return false;",
	"          while (pos < raw.Length && raw[pos] >= '0' && raw[pos] <= '9') pos++;",
	"        }",
	"        double numVal;",
	"        if (!double.TryParse(raw.Substring(start, pos - start), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out numVal) || numVal != 1.0) return false;",
	"        versionVal = 1;",
	"      } else if (key == \"atomic\") {",
	"        if (pos + 4 <= raw.Length && raw.Substring(pos, 4) == \"true\") { parsedAtomic = 1; pos += 4; }",
	"        else if (pos + 5 <= raw.Length && raw.Substring(pos, 5) == \"false\") { parsedAtomic = 0; pos += 5; }",
	"        else return false;",
	"      } else {",
	"        string sval;",
	"        if (!TryReadJsonString(raw, ref pos, out sval)) return false;",
	"        fields[key] = sval;",
	"      }",
	"      SkipJsonWs(raw, ref pos);",
	"      if (pos >= raw.Length) return false;",
	"      if (raw[pos] == ',') { pos++; continue; }",
	"      if (raw[pos] == '}') { pos++; break; }",
	"      return false;",
	"    }",
	"    SkipJsonWs(raw, ref pos);",
	"    if (pos != raw.Length || versionVal != 1) return false;",
	"    string fLeaf, fTag, fTok, fTmp, fBak, fPh;",
	"    if (!fields.TryGetValue(\"leaf\", out fLeaf) || !fields.TryGetValue(\"leafTag\", out fTag) || !fields.TryGetValue(\"token\", out fTok) || !fields.TryGetValue(\"tempName\", out fTmp) || !fields.TryGetValue(\"backupName\", out fBak) || !fields.TryGetValue(\"phase\", out fPh)) return false;",
	"    try { ValidateSeg(fLeaf); } catch { return false; }",
	"    string wantTmp = \".fht-safe-\" + expectedTok + \".tmp\";",
	"    string wantBak = \".fht-bak-\" + fileTag + \"-\" + expectedTok + \".tmp\";",
	"    bool leafMatches = AreNamesEquivalentRelative(parentDh, fLeaf, expectedLeaf, caseFold);",
	"    HashSet<string> allowedLeafTags = ComputeAllowedTagsForLeaf(fLeaf, caseFold);",
	"    bool tagAllowed = string.Equals(fTag, fileTag, StringComparison.Ordinal) && allowedLeafTags.Contains(fTag);",
	"    if (!leafMatches || !tagAllowed || !string.Equals(fTok, expectedTok, StringComparison.Ordinal) || !string.Equals(fTmp, wantTmp, StringComparison.Ordinal)) return false;",
	"    if (fPh != \"displacing\" && fPh != \"committed\") return false;",
	"    if (!string.Equals(fBak, wantBak, StringComparison.Ordinal) && !(fPh == \"committed\" && string.Equals(fBak, wantTmp, StringComparison.Ordinal))) return false;",
	"    bool hasOrigKey = fields.ContainsKey(\"origDirId\");",
	"    bool hasStagedKey = fields.ContainsKey(\"stagedFileId\");",
	"    if (hasOrigKey != hasStagedKey) return false;",
	"    if (hasOrigKey) {",
	"      origDirId = fields[\"origDirId\"];",
	"      stagedFileId = fields[\"stagedFileId\"];",
	"      if (string.IsNullOrEmpty(origDirId) || string.IsNullOrEmpty(stagedFileId)) return false;",
	"    } else {",
	"      origDirId = string.Empty;",
	"      stagedFileId = string.Empty;",
	"    }",
	"    actualLeaf = fLeaf; actualTag = fTag; phase = fPh; backupName = fBak; tempName = fTmp; atomicMode = parsedAtomic;",
	"    return true;",
	"  }",
	"  private static void WriteUtf8Relative(IntPtr parentDh, string fileName, string content, bool replaceExisting) {",
	"    string unusedId;",
	"    WriteUtf8Relative(parentDh, fileName, content, replaceExisting, out unusedId);",
	"  }",
	"  private static void WriteUtf8Relative(IntPtr parentDh, string fileName, string content, bool replaceExisting, out string writtenEntryId) {",
	"    writtenEntryId = string.Empty;",
	"    byte[] data = Encoding.UTF8.GetBytes(content);",
	"    string stageName = replaceExisting ? (\".fht-txu-\" + Guid.NewGuid().ToString(\"N\").Substring(0, 10) + \".tmp\") : fileName;",
	"    IntPtr fh;",
	"    int st = RawNtOpen(parentDh, stageName, FILE_STAGE_ACCESS, 0x80u, 0u, 2u, 0x00200060u, out fh);",
	"    if (st != 0) throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : ((uint)st == 0xC0000035u ? \"EEXIST\" : \"IO_ERR\"));",
	"    try {",
	"      writtenEntryId = InspectAnyHandleId(fh);",
	"      using (var sfh = new SafeFileHandle(fh, true))",
	"      using (var fs = new FileStream(sfh, FileAccess.Write, 4096, false)) {",
	"        if (data.Length > 0) fs.Write(data, 0, data.Length);",
	"        fs.Flush();",
	"      }",
	"    } catch {",
	"      try { DeleteRelativeSingleChecked(parentDh, stageName); } catch {}",
	"      throw;",
	"    }",
	"    if (replaceExisting) {",
	"      IntPtr rh;",
	"      int rst = RawNtOpen(parentDh, stageName, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200060u, out rh);",
	"      if (rst != 0) { try { DeleteRelativeSingleChecked(parentDh, stageName); } catch {} throw new InvalidOperationException(\"IO_ERR\"); }",
	"      try {",
	"        writtenEntryId = InspectAnyHandleId(rh);",
	"        NtRenameOnParent(rh, parentDh, fileName, true);",
	"      } catch { try { DeleteRelativeSingleChecked(parentDh, stageName); } catch {} throw; } finally { CloseHandle(rh); }",
	"    }",
	"  }",
	"  private static bool ProbeRegularFileRelative(IntPtr parentDh, string name) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, READ_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) return false;",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      return (info.FileAttributes & 0x410u) == 0;",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static bool ExistsRelative(IntPtr parentDh, string name) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, READ_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st == 0) { CloseHandle(h); return true; }",
	"    if ((uint)st == 0xC0000034u) return false;",
	"    throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"  }",
	"  private static string ReadBoundedRegularUtf8Relative(IntPtr parentDh, string name, uint maxBytes) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, 0x80100080u, 0u, 7u, 1u, 0x00200060u, out h);",
	"    if (st != 0) return null;",
	"    BY_HANDLE_FILE_INFORMATION info;",
	"    if (!GetFileInformationByHandle(h, out info) || (info.FileAttributes & 0x410u) != 0 || info.FileSizeHigh != 0u || info.FileSizeLow == 0u || info.FileSizeLow > maxBytes) {",
	"      CloseHandle(h);",
	"      return null;",
	"    }",
	"    int exactLen = (int)info.FileSizeLow;",
	"    byte[] buf = new byte[exactLen];",
	"    using (var sfh = new SafeFileHandle(h, true))",
	"    using (var fs = new FileStream(sfh, FileAccess.Read, 4096, false)) {",
	"      int off = 0;",
	"      while (off < exactLen) {",
	"        int n = fs.Read(buf, off, exactLen - off);",
	"        if (n <= 0) return null;",
	"        off += n;",
	"      }",
	"      if (fs.ReadByte() != -1) return null;",
	"    }",
	"    try { return new UTF8Encoding(false, true).GetString(buf); } catch { return null; }",
	"  }",
	"  private static bool ProbeExistingRegularLeafReadOnly(IntPtr parentDh, string leafName) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, leafName, 0x00000080u, 0u, 7u, 1u, 0x00200000u, out h);",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) return false;",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      if ((info.FileAttributes & 0x400u) != 0 || (info.FileAttributes & 0x10u) != 0) return false;",
	"      return (info.FileAttributes & 1u) != 0;",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static void NtRenameOnParent(IntPtr h, IntPtr parentDh, string targetName, bool replaceIfExists) {",
	"    byte[] nameBytes = Encoding.Unicode.GetBytes(targetName);",
	"    int nameOff = IntPtr.Size * 2 + 4;",
	"    int totalLen = Math.Max(24, Math.Max(IntPtr.Size * 3, nameOff + nameBytes.Length));",
	"    IntPtr buf = Marshal.AllocHGlobal(totalLen);",
	"    try {",
	"      for (int i = 0; i < totalLen; i++) Marshal.WriteByte(buf, i, 0);",
	"      Marshal.WriteByte(buf, 0, replaceIfExists ? (byte)1 : (byte)0);",
	"      Marshal.WriteIntPtr(buf, IntPtr.Size, parentDh);",
	"      Marshal.WriteInt32(buf, IntPtr.Size * 2, nameBytes.Length);",
	"      Marshal.Copy(nameBytes, 0, IntPtr.Add(buf, nameOff), nameBytes.Length);",
	"      IO_STATUS_BLOCK iosb;",
	"      int rst = NtSetInformationFile(h, out iosb, buf, (uint)totalLen, 10);",
	"      if (rst != 0) {",
	"        uint code = (uint)rst;",
	"        if (code == 0xC0000022u) throw new InvalidOperationException(\"EACCES\");",
	"        if (code == 0xC0000035u) throw new InvalidOperationException(\"EEXIST\");",
	"        throw new InvalidOperationException(\"IO_ERR\");",
	"      }",
	"    } finally {",
	"      Marshal.FreeHGlobal(buf);",
	"    }",
	"  }",
	"  private static List<string> EnumerateHandleChildren(IntPtr dirDh) {",
	"    var names = new List<string>();",
	"    const int bufLen = 65536;",
	"    IntPtr qBuf = Marshal.AllocHGlobal(bufLen);",
	"    try {",
	"      bool restart = true;",
	"      while (true) {",
	"        IO_STATUS_BLOCK iosb;",
	"        int st = NtQueryDirectoryFile(dirDh, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out iosb, qBuf, (uint)bufLen, 1, false, IntPtr.Zero, restart);",
	"        restart = false;",
	"        if ((uint)st == 0x80000006u) break;",
	"        if (st != 0) throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"        int off = 0;",
	"        while (true) {",
	"          IntPtr cur = IntPtr.Add(qBuf, off);",
	"          int nextOff = Marshal.ReadInt32(cur, 0);",
	"          int nameBytes = Marshal.ReadInt32(cur, 60);",
	"          if (nameBytes > 0) {",
	"            string child = Marshal.PtrToStringUni(IntPtr.Add(cur, 64), nameBytes / 2);",
	"            if (child != \".\" && child != \"..\") names.Add(child);",
	"          }",
	"          if (nextOff == 0) break;",
	"          off += nextOff;",
	"        }",
	"      }",
	"    } finally {",
	"      Marshal.FreeHGlobal(qBuf);",
	"    }",
	"    return names;",
	"  }",
	"  private static void RemoveRelativeTree(IntPtr parentDh, string name) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, DELETE_ATTR_SYNC | 0x0001u, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0 && (uint)st != 0xC0000034u) {",
	"      st = RawNtOpen(parentDh, name, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    }",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) return;",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      bool isReparse = (info.FileAttributes & 0x400u) != 0;",
	"      bool isDir = (info.FileAttributes & 0x10u) != 0;",
	"      if (isDir && !isReparse) {",
	"        foreach (string child in EnumerateHandleChildren(h)) {",
	"          RemoveRelativeTree(h, child);",
	"        }",
	"      }",
	"      ClearReadOnlyChecked(h, info.FileAttributes);",
	"      FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"      if (!SetFileInformationByHandle(h, 4, ref disp, 1u)) throw new InvalidOperationException(\"IO_ERR\");",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static void RemoveRelativeTreeVerified(IntPtr parentDh, string name, string expectedEntryId, bool requirePresent) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, DELETE_ATTR_SYNC | 0x0001u, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0 && (uint)st != 0xC0000034u) {",
	"      st = RawNtOpen(parentDh, name, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    }",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) {",
	"        if (requirePresent) throw new InvalidOperationException(\"ENTRY_NOT_LOCATED\");",
	"        return;",
	"      }",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      if (!string.IsNullOrEmpty(expectedEntryId)) {",
	"        string actualId = InspectAnyHandleId(h);",
	"        if (!string.Equals(actualId, expectedEntryId, StringComparison.Ordinal)) {",
	"          throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"        }",
	"      }",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      bool isReparse = (info.FileAttributes & 0x400u) != 0;",
	"      bool isDir = (info.FileAttributes & 0x10u) != 0;",
	"      if (isDir && !isReparse) {",
	"        foreach (string child in EnumerateHandleChildren(h)) {",
	"          RemoveRelativeTree(h, child);",
	"        }",
	"      }",
	"      ClearReadOnlyChecked(h, info.FileAttributes);",
	"      FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"      if (!SetFileInformationByHandle(h, 4, ref disp, 1u)) throw new InvalidOperationException(\"IO_ERR\");",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static void RemoveRelativeTreeVerifiedWithRetry(IntPtr parentDh, string name, string expectedEntryId, bool requirePresent) {",
	"    for (int attempt = 0; ; attempt++) {",
	"      try {",
	"        RemoveRelativeTreeVerified(parentDh, name, expectedEntryId, requirePresent);",
	"        return;",
	"      } catch (Exception ex) {",
	"        if (ex.Message == \"ENTRY_NOT_LOCATED\" || ex.Message == \"ENTRY_REPLACED\" || attempt >= 2) throw;",
	"        System.Threading.Thread.Sleep(attempt == 0 ? 15 : 30);",
	"      }",
	"    }",
	"  }",
	"  private static void DeleteMarkerRegularVerified(IntPtr parentDh, string txName, string expectedTxEntryId, bool requirePresent) {",
	"    ValidateSeg(txName);",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, txName, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200060u, out h);",
	"    if (st != 0) {",
	"      uint code = (uint)st;",
	"      if (code == 0xC0000034u) {",
	"        if (requirePresent) throw new InvalidOperationException(\"ENTRY_NOT_LOCATED\");",
	"        return;",
	"      }",
	"      if (code == 0xC00000BAu) {",
	"        throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"      }",
	"      IntPtr ph;",
	"      int pst = RawNtOpen(parentDh, txName, READ_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out ph);",
	"      if (pst == 0) {",
	"        try {",
	"          BY_HANDLE_FILE_INFORMATION pInfo;",
	"          if (GetFileInformationByHandle(ph, out pInfo) && (pInfo.FileAttributes & 0x410u) != 0) {",
	"            throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"          }",
	"          if (!string.IsNullOrEmpty(expectedTxEntryId)) {",
	"            string pId = InspectAnyHandleId(ph);",
	"            if (!string.Equals(pId, expectedTxEntryId, StringComparison.Ordinal)) {",
	"              throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"            }",
	"          }",
	"        } finally {",
	"          CloseHandle(ph);",
	"        }",
	"      }",
	"      throw new InvalidOperationException(code == 0xC0000022u ? \"EACCES\" : ((code == 0xC0000043u || code == 0xC0000056u) ? \"EBUSY\" : \"IO_ERR\"));",
	"    }",
	"    try {",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      if ((info.FileAttributes & 0x410u) != 0) {",
	"        throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"      }",
	"      if (!string.IsNullOrEmpty(expectedTxEntryId)) {",
	"        string actualId = InspectAnyHandleId(h);",
	"        if (!string.Equals(actualId, expectedTxEntryId, StringComparison.Ordinal)) {",
	"          throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"        }",
	"      }",
	"      ClearReadOnlyChecked(h, info.FileAttributes);",
	"      FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"      if (!SetFileInformationByHandle(h, 4, ref disp, 1u)) throw new InvalidOperationException(\"IO_ERR\");",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static void DeleteMarkerRegularVerifiedWithRetry(IntPtr parentDh, string txName, string expectedTxEntryId, bool requirePresent) {",
	"    for (int attempt = 0; ; attempt++) {",
	"      try {",
	"        DeleteMarkerRegularVerified(parentDh, txName, expectedTxEntryId, requirePresent);",
	"        return;",
	"      } catch (Exception ex) {",
	"        if (ex.Message == \"ENTRY_NOT_LOCATED\" || ex.Message == \"ENTRY_REPLACED\" || attempt >= 2) throw;",
	"        System.Threading.Thread.Sleep(attempt == 0 ? 15 : 30);",
	"      }",
	"    }",
	"  }",
	"  private static void CleanCommittedRelative(IntPtr parentDh, string txFile, string displacedName, string expectedOrigId) {",
	"    try {",
	"      RemoveRelativeTreeVerifiedWithRetry(parentDh, displacedName, expectedOrigId ?? string.Empty, false);",
	"      if (!ExistsRelative(parentDh, displacedName)) {",
	"        DeleteMarkerRegularVerified(parentDh, txFile, string.Empty, false);",
	"      }",
	"    } catch {}",
	"  }",
	"  private static void DeleteRelativeSingleVerified(IntPtr parentDh, string name, string expectedEntryId) {",
	"    if (string.IsNullOrEmpty(expectedEntryId)) throw new InvalidOperationException(\"IO_ERR\");",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) throw new InvalidOperationException(\"ENTRY_NOT_LOCATED\");",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      string actualId = InspectAnyHandleId(h);",
	"      if (!string.Equals(actualId, expectedEntryId, StringComparison.Ordinal)) {",
	"        throw new InvalidOperationException(\"ENTRY_REPLACED\");",
	"      }",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      ClearReadOnlyChecked(h, info.FileAttributes);",
	"      FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"      if (!SetFileInformationByHandle(h, 4, ref disp, 1u)) throw new InvalidOperationException(\"IO_ERR\");",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static void DeleteRelativeSingleChecked(IntPtr parentDh, string name) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, name, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out h);",
	"    if (st != 0) {",
	"      if ((uint)st == 0xC0000034u) return;",
	"      throw new InvalidOperationException((uint)st == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"    }",
	"    try {",
	"      BY_HANDLE_FILE_INFORMATION info;",
	"      if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"      ClearReadOnlyChecked(h, info.FileAttributes);",
	"      FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"      if (!SetFileInformationByHandle(h, 4, ref disp, 1u)) throw new InvalidOperationException(\"IO_ERR\");",
	"    } finally {",
	"      CloseHandle(h);",
	"    }",
	"  }",
	"  private static void RestoreBackupRelative(IntPtr parentDh, string backupName, string leafName) {",
	"    IntPtr bh;",
	"    int st = RawNtOpen(parentDh, backupName, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out bh);",
	"    if (st != 0) throw new InvalidOperationException(\"RESTORE_ERR\");",
	"    try {",
	"      NtRenameOnParent(bh, parentDh, leafName, false);",
	"    } finally {",
	"      CloseHandle(bh);",
	"    }",
	"  }",
	"  private static void RestoreLeafAttributes(IntPtr parentDh, string leafName, uint origAttrs) {",
	"    IntPtr h;",
	"    int st = RawNtOpen(parentDh, leafName, 0x00100180u, 0u, 7u, 1u, 0x00200060u, out h);",
	"    if (st != 0) throw new InvalidOperationException(\"RESTORE_ERR\");",
	"    try { SetExactAttributes(h, origAttrs, \"RESTORE_ERR\"); } finally { CloseHandle(h); }",
	"  }",
	"  private static void DeleteHeldStageHandle(ref IntPtr h) {",
	"    if (h == IntPtr.Zero || h == new IntPtr(-1)) return;",
	"    BY_HANDLE_FILE_INFORMATION hInfo;",
	"    if (!GetFileInformationByHandle(h, out hInfo)) throw new InvalidOperationException(\"IO_ERR\");",
	"    ClearReadOnlyChecked(h, hInfo.FileAttributes);",
	"    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"    if (!SetFileInformationByHandle(h, 4, ref disp, 1u)) throw new InvalidOperationException(\"IO_ERR\");",
	"    CloseHandle(h);",
	"    h = IntPtr.Zero;",
	"  }",
	"  private static void PromoteRelativeOnly(IntPtr parentDh, ref IntPtr heldStageHandle, string tempName, string expectedTempEntryId, string leafName, bool wantReadOnly, bool caseFold, out bool atomicVis, out string displacedBackup, out string committedTxName, out string displacedEntryId, out string committedTxEntryId) {",
	"    ValidateSeg(leafName);",
	"    atomicVis = true;",
	"    displacedBackup = null;",
	"    committedTxName = null;",
	"    displacedEntryId = null;",
	"    committedTxEntryId = null;",
	"    string leafTag = ComputeLeafTag(leafName, caseFold);",
	"    IntPtr lockH = AcquireDestLockRelative(parentDh, leafTag);",
	"    try {",
	"      if (heldStageHandle == IntPtr.Zero || heldStageHandle == new IntPtr(-1)) {",
	"        throw new InvalidOperationException(\"STAGE_REPLACED\");",
	"      }",
	"      IntPtr tempH = heldStageHandle;",
	"      string stagedTempId = string.Empty;",
	"      string backupName = null;",
	"      string txName = null;",
	"      string txEntryId = null;",
	"      string origDirId = null;",
	"      bool hadReadOnlyRegular = false;",
	"      uint origLeafAttrs = 0u;",
	"      BY_HANDLE_FILE_INFORMATION tempInfo;",
	"      if (!GetFileInformationByHandle(tempH, out tempInfo)) throw new InvalidOperationException(\"IO_ERR\");",
	"      if ((tempInfo.FileAttributes & 0x410u) != 0 || tempInfo.NumberOfLinks != 1u) throw new InvalidOperationException(\"STAGE_REPLACED\");",
	"      stagedTempId = InspectAnyHandleId(tempH);",
	"      string namedTempId = ProbeExistingIdRelative(parentDh, tempName);",
	"      if (string.IsNullOrEmpty(stagedTempId) || string.IsNullOrEmpty(namedTempId) || !string.Equals(stagedTempId, namedTempId, StringComparison.Ordinal) || (!string.IsNullOrEmpty(expectedTempEntryId) && !string.Equals(stagedTempId, expectedTempEntryId, StringComparison.Ordinal))) {",
	"        throw new InvalidOperationException(\"STAGE_REPLACED\");",
	"      }",
	"      if (wantReadOnly) SetExactAttributes(tempH, 1u, \"ATTR_ERR\");",
	"      IntPtr leafH;",
	"      int lst = RawNtOpen(parentDh, leafName, DELETE_ATTR_SYNC, 0u, 7u, 1u, 0x00200020u, out leafH);",
	"      if (lst != 0) {",
	"        if ((uint)lst != 0xC0000034u) {",
	"          throw new InvalidOperationException((uint)lst == 0xC0000022u ? \"EACCES\" : \"IO_ERR\");",
	"        }",
	"      } else {",
	"        try {",
	"          BY_HANDLE_FILE_INFORMATION info;",
	"          if (!GetFileInformationByHandle(leafH, out info)) throw new InvalidOperationException(\"IO_ERR\");",
	"          bool isReparse = (info.FileAttributes & 0x400u) != 0;",
	"          bool isDir = (info.FileAttributes & 0x10u) != 0;",
	"          if (isReparse || isDir) {",
	"            atomicVis = false;",
	"            origDirId = InspectAnyHandleId(leafH);",
	"            string candidate = ComputeBackupName(leafName, tempName, caseFold);",
	"            string candidateTx = ComputeTxName(leafName, tempName, caseFold);",
	"            string initTxId;",
	"            WriteUtf8Relative(parentDh, candidateTx, BuildTxJson(leafName, leafTag, tempName, candidate, \"displacing\", origDirId, stagedTempId, -1), false, out initTxId);",
	"            try {",
	"              NtRenameOnParent(leafH, parentDh, candidate, false);",
	"            } catch {",
	"              try { DeleteMarkerRegularVerified(parentDh, candidateTx, initTxId, false); } catch {}",
	"              throw;",
	"            }",
	"            backupName = candidate;",
	"            txName = candidateTx;",
	"            txEntryId = initTxId;",
	"          } else if ((info.FileAttributes & 1u) != 0) {",
	"            origLeafAttrs = info.FileAttributes;",
	"            ClearReadOnlyChecked(leafH, origLeafAttrs);",
	"            hadReadOnlyRegular = true;",
	"          }",
	"        } finally {",
	"          CloseHandle(leafH);",
	"        }",
	"      }",
	"      try {",
	"        NtRenameOnParent(tempH, parentDh, leafName, true);",
	"      } catch {",
	"        if (backupName != null) {",
	"          try {",
	"            RestoreBackupRelative(parentDh, backupName, leafName);",
	"            backupName = null;",
	"            if (txName != null) { try { DeleteMarkerRegularVerified(parentDh, txName, txEntryId ?? string.Empty, false); } catch {} txName = null; txEntryId = null; }",
	"          } catch {",
	"            throw new InvalidOperationException(\"RESTORE_ERR\");",
	"          }",
	"        } else if (hadReadOnlyRegular) {",
	"          try {",
	"            RestoreLeafAttributes(parentDh, leafName, origLeafAttrs);",
	"            hadReadOnlyRegular = false;",
	"          } catch {",
	"            throw new InvalidOperationException(\"RESTORE_ERR\");",
	"          }",
	"        }",
	"        throw;",
	"      }",
	"      CloseHandle(tempH);",
	"      heldStageHandle = IntPtr.Zero;",
	"      if (backupName != null && txName != null) {",
	"        committedTxEntryId = txEntryId;",
	"        try {",
	"          string updatedTxId;",
	"          WriteUtf8Relative(parentDh, txName, BuildTxJson(leafName, leafTag, tempName, backupName, \"committed\", origDirId, stagedTempId, 0), true, out updatedTxId);",
	"          if (!string.IsNullOrEmpty(updatedTxId)) committedTxEntryId = updatedTxId;",
	"        } catch {}",
	"        displacedBackup = backupName;",
	"        committedTxName = txName;",
	"        displacedEntryId = origDirId;",
	"      }",
	"    } finally {",
	"      CloseHandle(lockH);",
	"    }",
	"  }",
	"  private static string ReadLineUtf8(Stream s) {",
	"    using (var ms = new MemoryStream()) {",
	"      while (true) {",
	"        int b = s.ReadByte();",
	"        if (b < 0) return ms.Length == 0 ? null : Encoding.UTF8.GetString(ms.ToArray()).TrimEnd('\\r');",
	"        if (b == 10) return Encoding.UTF8.GetString(ms.ToArray()).TrimEnd('\\r');",
	"        if (ms.Length > 1048576) throw new InvalidOperationException(\"IO_ERR\");",
	"        ms.WriteByte((byte)b);",
	"      }",
	"    }",
	"  }",
	"  private static byte[] ReadExactBytes(Stream s, int count) {",
	"    byte[] data = new byte[count];",
	"    int off = 0;",
	"    while (off < count) {",
	"      int n = s.Read(data, off, count - off);",
	"      if (n <= 0) throw new InvalidOperationException(\"IO_ERR\");",
	"      off += n;",
	"    }",
	"    return data;",
	"  }",
	"  private static void WriteLineUtf8(Stream s, string line) {",
	"    byte[] bytes = Encoding.UTF8.GetBytes(line + \"\\n\");",
	"    s.Write(bytes, 0, bytes.Length);",
	"    s.Flush();",
	"  }",
	"  public static void RunServer() {",
	"    var slots = new Dictionary<int, StagedWrite>();",
	"    int nextSlot = 1;",
	"    Stream stdin = Console.OpenStandardInput();",
	"    Stream stdout = Console.OpenStandardOutput();",
	"    try {",
	"      while (true) {",
	"        string line = ReadLineUtf8(stdin);",
	"        if (line == null) break;",
	"        string[] cols = line.Split('\\t');",
	"        string op = cols[0];",
	"        if (op == \"QUIT\") { WriteLineUtf8(stdout, \"OK\\t0\"); break; }",
	"        try {",
	"          if (op == \"STAGE\" && cols.Length == 8) {",
	"            string driveRoot = DecodeB64(cols[1]);",
	"            string[] rootSegs = SplitSegs(DecodeB64(cols[2]));",
	"            string[] parentSegs = SplitSegs(DecodeB64(cols[3]));",
	"            string leafName = DecodeB64(cols[4]);",
	"            string tempName = DecodeB64(cols[5]);",
	"            string modeStr = cols[6];",
	"            int byteLen = int.Parse(cols[7]);",
	"            byte[] payload = byteLen > 0 ? ReadExactBytes(stdin, byteLen) : new byte[0];",
	"            ValidateSeg(leafName); ValidateSeg(tempName);",
	"            string parentId;",
	"            IntPtr parentDh;",
	"            try {",
	"              parentDh = WalkParentDir(driveRoot, rootSegs, parentSegs, true, false, out parentId);",
	"            } catch (Exception walkEx) {",
	"              if (walkEx.Message == \"PARENT_MISSING\") throw new InvalidOperationException(\"OUTSIDE\");",
	"              throw;",
	"            }",
	"            try {",
	"              bool caseFold = IsParentCaseInsensitive(parentDh);",
	"              bool wantReadOnly = modeStr.Length > 0 ? ((int.Parse(modeStr) & 128) == 0) : ProbeExistingRegularLeafReadOnly(parentDh, leafName);",
	"              IntPtr tfh;",
	"              int tst = RawNtOpen(parentDh, tempName, FILE_STAGE_ACCESS, 0x80u, 0u, 2u, 0x00200060u, out tfh);",
	"              if (tst != 0) {",
	"                uint code = (uint)tst;",
	"                if (code == 0xC0000022u) throw new InvalidOperationException(\"EACCES\");",
	"                if (code == 0xC0000035u) throw new InvalidOperationException(\"EEXIST\");",
	"                throw new InvalidOperationException(\"IO_ERR\");",
	"              }",
	"              string tempEntryId;",
	"              try {",
	"                tempEntryId = InspectAnyHandleId(tfh);",
	"                if (string.IsNullOrEmpty(tempEntryId)) throw new InvalidOperationException(\"IO_ERR\");",
	"              } catch {",
	"                bool deleted = false;",
	"                try {",
	"                  BY_HANDLE_FILE_INFORMATION tmpInfo;",
	"                  if (GetFileInformationByHandle(tfh, out tmpInfo)) {",
	"                    ClearReadOnlyChecked(tfh, tmpInfo.FileAttributes);",
	"                  }",
	"                } catch {}",
	"                try {",
	"                  FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO { DeleteFile = true };",
	"                  deleted = SetFileInformationByHandle(tfh, 4, ref disp, 1u);",
	"                } catch { deleted = false; }",
	"                if (deleted) {",
	"                  CloseHandle(tfh);",
	"                  throw new InvalidOperationException(\"IO_ERR\");",
	"                }",
	"                int errId = nextSlot++;",
	"                slots[errId] = new StagedWrite { ParentDh = parentDh, HeldStageHandle = tfh, ParentId = parentId, TempEntryId = string.Empty, DriveRoot = driveRoot, RootSegs = rootSegs, ParentSegs = parentSegs, TempName = tempName, LeafName = leafName, WantReadOnly = wantReadOnly, CaseFold = caseFold };",
	"                WriteLineUtf8(stdout, \"ERR\\tSTAGE_CLEANUP_ERR:\" + errId.ToString() + \":IO_ERR:\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(parentId)) + \":\");",
	"                continue;",
	"              }",
	"              int id = nextSlot++;",
	"              StagedWrite stagedSlot = new StagedWrite { ParentDh = parentDh, HeldStageHandle = tfh, ParentId = parentId, TempEntryId = tempEntryId, DriveRoot = driveRoot, RootSegs = rootSegs, ParentSegs = parentSegs, TempName = tempName, LeafName = leafName, WantReadOnly = wantReadOnly, CaseFold = caseFold };",
	"              slots[id] = stagedSlot;",
	"              bool retainOnStageErr = false;",
	"              try {",
	"                using (var sfh = new SafeFileHandle(tfh, false))",
	"                using (var fs = new FileStream(sfh, FileAccess.Write, 65536, false)) {",
	"                  if (payload.Length > 0) fs.Write(payload, 0, payload.Length);",
	"                  fs.Flush();",
	"                }",
	"              } catch {",
	"                try {",
	"                  DeleteHeldStageHandle(ref stagedSlot.HeldStageHandle);",
	"                } catch {",
	"                  retainOnStageErr = true;",
	"                  WriteLineUtf8(stdout, \"ERR\\tSTAGE_CLEANUP_ERR:\" + id.ToString() + \":IO_ERR:\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(parentId)) + \":\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(tempEntryId)));",
	"                  continue;",
	"                }",
	"                slots.Remove(id);",
	"                throw;",
	"              }",
	"              if (!retainOnStageErr) WriteLineUtf8(stdout, \"OK\\t\" + id.ToString() + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(parentId)) + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(tempEntryId)));",
	"            } catch {",
	"              CloseHandle(parentDh);",
	"              throw;",
	"            }",
	"          } else if (op == \"COMMIT\" && cols.Length == 2) {",
	"            int id = int.Parse(cols[1]);",
	"            StagedWrite sw;",
	"            if (!slots.TryGetValue(id, out sw)) throw new InvalidOperationException(\"OUTSIDE\");",
	"            string recheckId;",
	"            IntPtr recheckDh = IntPtr.Zero;",
	"            bool valid = false;",
	"            try {",
	"              recheckDh = WalkParentDir(sw.DriveRoot, sw.RootSegs, sw.ParentSegs, false, false, out recheckId);",
	"              valid = string.Equals(recheckId, sw.ParentId, StringComparison.Ordinal);",
	"            } catch { valid = false; }",
	"            finally { if (recheckDh != IntPtr.Zero && recheckDh != new IntPtr(-1)) CloseHandle(recheckDh); }",
	"            if (!valid) {",
	"              try {",
	"                if (sw.HeldStageHandle != IntPtr.Zero && sw.HeldStageHandle != new IntPtr(-1)) {",
	"                  DeleteHeldStageHandle(ref sw.HeldStageHandle);",
	"                } else {",
	"                  DeleteRelativeSingleVerified(sw.ParentDh, sw.TempName, sw.TempEntryId);",
	"                }",
	"              } catch {",
	"                WriteLineUtf8(stdout, \"ERR\\tCLEANUP_ERR:OUTSIDE\");",
	"                continue;",
	"              }",
	"              slots.Remove(id);",
	"              CloseHandle(sw.ParentDh);",
	"              throw new InvalidOperationException(\"OUTSIDE\");",
	"            }",
	"            bool atomicVis;",
	"            string displacedBackup;",
	"            string committedTxName;",
	"            string displacedEntryId;",
	"            string committedTxEntryId;",
	"            try {",
	"              PromoteRelativeOnly(sw.ParentDh, ref sw.HeldStageHandle, sw.TempName, sw.TempEntryId, sw.LeafName, sw.WantReadOnly, sw.CaseFold, out atomicVis, out displacedBackup, out committedTxName, out displacedEntryId, out committedTxEntryId);",
	"            } catch (Exception renEx) {",
	"              string origTag = (renEx.Message == \"OUTSIDE\" || renEx.Message == \"EACCES\" || renEx.Message == \"EEXIST\" || renEx.Message == \"EBUSY\" || renEx.Message == \"ATTR_ERR\" || renEx.Message == \"RESTORE_ERR\" || renEx.Message == \"STAGE_REPLACED\") ? renEx.Message : \"IO_ERR\";",
	"              string maybeTx = ComputeTxName(sw.LeafName, sw.TempName, sw.CaseFold);",
	"              bool preserveStage = origTag == \"RESTORE_ERR\" || origTag == \"STAGE_REPLACED\";",
	"              if (!preserveStage) {",
	"                try { preserveStage = ProbeRegularFileRelative(sw.ParentDh, maybeTx); } catch { preserveStage = true; }",
	"              }",
	"              if (!preserveStage) {",
	"                try {",
	"                  if (sw.HeldStageHandle != IntPtr.Zero && sw.HeldStageHandle != new IntPtr(-1)) {",
	"                    DeleteHeldStageHandle(ref sw.HeldStageHandle);",
	"                  } else {",
	"                    DeleteRelativeSingleVerified(sw.ParentDh, sw.TempName, sw.TempEntryId);",
	"                  }",
	"                } catch {",
	"                  WriteLineUtf8(stdout, \"ERR\\tCLEANUP_ERR:\" + origTag);",
	"                  continue;",
	"                }",
	"              } else if (sw.HeldStageHandle != IntPtr.Zero && sw.HeldStageHandle != new IntPtr(-1)) {",
	"                CloseHandle(sw.HeldStageHandle);",
	"                sw.HeldStageHandle = IntPtr.Zero;",
	"              }",
	"              slots.Remove(id);",
	"              CloseHandle(sw.ParentDh);",
	"              throw;",
	"            }",
	"            string savedParentId = sw.ParentId;",
	"            slots.Remove(id);",
	"            CloseHandle(sw.ParentDh);",
	"            if (displacedBackup != null) {",
	"              WriteLineUtf8(stdout, \"OK\\t\" + (atomicVis ? \"1\" : \"0\") + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(displacedBackup)) + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(committedTxName ?? string.Empty)) + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(savedParentId)) + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(displacedEntryId ?? string.Empty)) + \"\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(committedTxEntryId ?? string.Empty)));",
	"            } else {",
	"              WriteLineUtf8(stdout, \"OK\\t\" + (atomicVis ? \"1\" : \"0\"));",
	"            }",
	"          } else if (op == \"CLEANUP_BACKUP\" && (cols.Length == 7 || cols.Length == 8 || cols.Length == 9)) {",
	"            string driveRoot = DecodeB64(cols[1]);",
	"            string[] rootSegs = SplitSegs(DecodeB64(cols[2]));",
	"            string[] parentSegs = SplitSegs(DecodeB64(cols[3]));",
	"            string expectedParentId = DecodeB64(cols[4]);",
	"            string backupName = DecodeB64(cols[5]);",
	"            string txName = DecodeB64(cols[6]);",
	"            string expectedEntryId = cols.Length >= 8 ? DecodeB64(cols[7]) : string.Empty;",
	"            string expectedTxEntryId = cols.Length >= 9 ? DecodeB64(cols[8]) : string.Empty;",
	"            ValidateSeg(backupName);",
	"            if (!string.IsNullOrEmpty(txName)) ValidateSeg(txName);",
	"            string actualParentId = \"\";",
	"            IntPtr parentDh = IntPtr.Zero;",
	"            bool walkedOk = false;",
	"            try {",
	"              parentDh = WalkParentDir(driveRoot, rootSegs, parentSegs, false, false, out actualParentId);",
	"              walkedOk = true;",
	"            } catch (Exception walkEx) {",
	"              if (string.IsNullOrEmpty(expectedParentId)) {",
	"                if (walkEx.Message == \"PARENT_MISSING\") throw new InvalidOperationException(\"PARENT_NOT_LOCATED\");",
	"                throw;",
	"              }",
	"            }",
	"            if (!string.IsNullOrEmpty(expectedParentId) && (!walkedOk || !string.Equals(actualParentId, expectedParentId, StringComparison.Ordinal))) {",
	"              if (walkedOk) { CloseHandle(parentDh); parentDh = IntPtr.Zero; }",
	"              parentDh = LocateParentDirByIdentity(driveRoot, rootSegs, expectedParentId);",
	"            }",
	"            try {",
	"              RemoveRelativeTreeVerifiedWithRetry(parentDh, backupName, expectedEntryId, true);",
	"              if (!string.IsNullOrEmpty(txName)) {",
	"                try {",
	"                  DeleteMarkerRegularVerifiedWithRetry(parentDh, txName, expectedTxEntryId, false);",
	"                } catch (Exception txEx) {",
	"                  if (txEx.Message != \"ENTRY_REPLACED\") {",
	"                    throw new InvalidOperationException(\"TX_UNLINK_ERR\");",
	"                  }",
	"                }",
	"              }",
	"              WriteLineUtf8(stdout, \"OK\\t0\");",
	"            } finally {",
	"              if (parentDh != IntPtr.Zero && parentDh != new IntPtr(-1)) CloseHandle(parentDh);",
	"            }",
	"          } else if (op == \"CLEANUP_MARKER\" && cols.Length == 7) {",
	"            string driveRoot = DecodeB64(cols[1]);",
	"            string[] rootSegs = SplitSegs(DecodeB64(cols[2]));",
	"            string[] parentSegs = SplitSegs(DecodeB64(cols[3]));",
	"            string expectedParentId = DecodeB64(cols[4]);",
	"            string txName = DecodeB64(cols[5]);",
	"            string expectedTxEntryId = DecodeB64(cols[6]);",
	"            ValidateSeg(txName);",
	"            string actualParentId = \"\";",
	"            IntPtr parentDh = IntPtr.Zero;",
	"            bool walkedOk = false;",
	"            try {",
	"              parentDh = WalkParentDir(driveRoot, rootSegs, parentSegs, false, false, out actualParentId);",
	"              walkedOk = true;",
	"            } catch (Exception walkEx) {",
	"              if (string.IsNullOrEmpty(expectedParentId)) {",
	"                if (walkEx.Message == \"PARENT_MISSING\") throw new InvalidOperationException(\"PARENT_NOT_LOCATED\");",
	"                throw;",
	"              }",
	"            }",
	"            if (!string.IsNullOrEmpty(expectedParentId) && (!walkedOk || !string.Equals(actualParentId, expectedParentId, StringComparison.Ordinal))) {",
	"              if (walkedOk) { CloseHandle(parentDh); parentDh = IntPtr.Zero; }",
	"              parentDh = LocateParentDirByIdentity(driveRoot, rootSegs, expectedParentId);",
	"            }",
	"            try {",
	"              DeleteMarkerRegularVerifiedWithRetry(parentDh, txName, expectedTxEntryId, true);",
	"              WriteLineUtf8(stdout, \"OK\\t0\");",
	"            } finally {",
	"              if (parentDh != IntPtr.Zero && parentDh != new IntPtr(-1)) CloseHandle(parentDh);",
	"            }",
	"          } else if (op == \"INSPECT_DIR\" && cols.Length == 4) {",
	"            string driveRoot = DecodeB64(cols[1]);",
	"            string[] rootSegs = SplitSegs(DecodeB64(cols[2]));",
	"            string[] parentSegs = SplitSegs(DecodeB64(cols[3]));",
	"            string inspectedId;",
	"            IntPtr inspectedDh = WalkParentDir(driveRoot, rootSegs, parentSegs, false, false, out inspectedId);",
	"            CloseHandle(inspectedDh);",
	"            WriteLineUtf8(stdout, \"OK\\t\" + Convert.ToBase64String(Encoding.UTF8.GetBytes(inspectedId)));",
	"          } else if (op == \"RECOVER\" && cols.Length == 5) {",
	"            string driveRoot = DecodeB64(cols[1]);",
	"            string[] rootSegs = SplitSegs(DecodeB64(cols[2]));",
	"            string[] parentSegs = SplitSegs(DecodeB64(cols[3]));",
	"            string leafName = DecodeB64(cols[4]);",
	"            ValidateSeg(leafName);",
	"            string parentId;",
	"            IntPtr parentDh;",
	"            try { parentDh = WalkParentDir(driveRoot, rootSegs, parentSegs, false, true, out parentId); }",
	"            catch (Exception walkEx) {",
	"              if (walkEx.Message == \"PARENT_MISSING\") {",
	"                WriteLineUtf8(stdout, \"OK\\tmissing\");",
	"                continue;",
	"              }",
	"              throw;",
	"            }",
	"            var lockHandles = new List<IntPtr>();",
	"            var lockedTags = new HashSet<string>(StringComparer.Ordinal);",
	"            try {",
	"              bool caseFold = IsParentCaseInsensitive(parentDh);",
	"              string primaryTag = ComputeLeafTag(leafName, caseFold);",
	"              lockHandles.Add(AcquireDestLockRelative(parentDh, primaryTag));",
	"              lockedTags.Add(primaryTag);",
	"              var candTags = ComputeSeedTagsForLeaf(leafName, caseFold);",
	"              candTags.Add(primaryTag);",
	"              List<string> all = new List<string>();",
	"              for (int lockRound = 0; lockRound < 4; lockRound++) {",
	"                all = EnumerateHandleChildren(parentDh);",
	"                if (caseFold) {",
	"                  foreach (string entry in all) {",
	"                    if (entry.StartsWith(\".fht-tx-\") && entry.EndsWith(\".json\") && entry.Length > 26 && entry[20] == '-') {",
	"                      string maybeTag = entry.Substring(8, 12);",
	"                      if (IsHex12(maybeTag) && !candTags.Contains(maybeTag)) {",
	"                        string peekRaw = ReadBoundedRegularUtf8Relative(parentDh, entry, 16384u);",
	"                        string peekLeaf;",
	"                        if (TryPeekTxLeaf(peekRaw, out peekLeaf) && AreNamesEquivalentRelative(parentDh, peekLeaf, leafName, true)) {",
	"                          var peekAllowed = ComputeAllowedTagsForLeaf(peekLeaf, true);",
	"                          if (peekAllowed.Contains(maybeTag)) {",
	"                            foreach (string lt in peekAllowed) candTags.Add(lt);",
	"                          }",
	"                        }",
	"                      }",
	"                    }",
	"                  }",
	"                }",
	"                var presentExtra = new List<string>();",
	"                foreach (string entry in all) {",
	"                  string et = null;",
	"                  if ((entry.StartsWith(\".fht-tx-\") && entry.Length > 20 && entry[20] == '-') || (entry.StartsWith(\".fht-bak-\") && entry.Length > 21 && entry[21] == '-')) {",
	"                    et = entry.StartsWith(\".fht-tx-\") ? entry.Substring(8, 12) : entry.Substring(9, 12);",
	"                  } else if (entry.StartsWith(\".fht-lock-\") && entry.EndsWith(\".lock\") && entry.Length == 27) {",
	"                    et = entry.Substring(10, 12);",
	"                  }",
	"                  if (et != null && IsHex12(et) && candTags.Contains(et) && !lockedTags.Contains(et) && !presentExtra.Contains(et)) {",
	"                    presentExtra.Add(et);",
	"                  }",
	"                }",
	"                if (presentExtra.Count == 0) break;",
	"                presentExtra.Sort(StringComparer.Ordinal);",
	"                foreach (string et in presentExtra) {",
	"                  lockHandles.Add(AcquireDestLockRelative(parentDh, et));",
	"                  lockedTags.Add(et);",
	"                }",
	"                all = EnumerateHandleChildren(parentDh);",
	"              }",
	"              var baks = new HashSet<string>(StringComparer.Ordinal);",
	"              var displacing = new List<string[]>();",
	"              var committed = new List<string[]>();",
	"              var preDisplacement = new List<string[]>();",
	"              var plannedTxUpdates = new List<string[]>();",
	"              var recordedBaks = new HashSet<string>(StringComparer.Ordinal);",
	"              bool corruptOrAmbiguous = false;",
	"              foreach (string entry in all) {",
	"                if (entry.StartsWith(\".fht-bak-\") && entry.EndsWith(\".tmp\") && entry.Length > 26 && entry[21] == '-') {",
	"                  string bTag = entry.Substring(9, 12);",
	"                  if (candTags.Contains(bTag)) baks.Add(entry);",
	"                }",
	"              }",
	"              string currentLeafId = ProbeExistingIdRelative(parentDh, leafName);",
	"              bool leafExists = currentLeafId != null;",
	"              foreach (string entry in all) {",
	"                if (entry.StartsWith(\".fht-tx-\") && entry.EndsWith(\".json\") && entry.Length > 26 && entry[20] == '-') {",
	"                  string fileTag = entry.Substring(8, 12);",
	"                  if (!candTags.Contains(fileTag)) continue;",
	"                  string tok = entry.Substring(21, entry.Length - 26);",
	"                  string raw = ReadBoundedRegularUtf8Relative(parentDh, entry, 16384u);",
	"                  string fActualLeaf, fActualTag, fPh, fBak, fTmp, fOrigId, fStagedId;",
	"                  int fAtomicMode;",
	"                  if (!TryParseStrictTxJson(parentDh, raw, leafName, fileTag, tok, caseFold, out fActualLeaf, out fActualTag, out fPh, out fBak, out fTmp, out fOrigId, out fStagedId, out fAtomicMode)) {",
	"                    corruptOrAmbiguous = true;",
	"                    continue;",
	"                  }",
	"                  recordedBaks.Add(fBak);",
	"                  if (fPh == \"committed\") {",
	"                    committed.Add(new string[] { entry, fBak, fOrigId });",
	"                    continue;",
	"                  }",
	"                  bool hasIds = !string.IsNullOrEmpty(fOrigId) && !string.IsNullOrEmpty(fStagedId);",
	"                  string curTmpId = ProbeExistingIdRelative(parentDh, fTmp);",
	"                  bool tmpExists = curTmpId != null;",
	"                  string curBakId = ProbeExistingIdRelative(parentDh, fBak);",
	"                  bool bakExists = curBakId != null;",
	"                  if (hasIds && leafExists && string.Equals(currentLeafId, fOrigId, StringComparison.Ordinal) && !bakExists && (!tmpExists || string.Equals(curTmpId, fStagedId, StringComparison.Ordinal))) {",
	"                    preDisplacement.Add(new string[] { entry, fTmp, fStagedId });",
	"                  } else if (hasIds && tmpExists && string.Equals(curTmpId, fOrigId, StringComparison.Ordinal) && !bakExists && (!leafExists || !string.Equals(currentLeafId, fOrigId, StringComparison.Ordinal))) {",
	"                    plannedTxUpdates.Add(new string[] { entry, BuildTxJson(fActualLeaf, fActualTag, fTmp, fTmp, \"committed\", fOrigId, fStagedId, 1) });",
	"                    committed.Add(new string[] { entry, fTmp, fOrigId });",
	"                  } else if (hasIds && leafExists && string.Equals(currentLeafId, fStagedId, StringComparison.Ordinal) && !tmpExists) {",
	"                    plannedTxUpdates.Add(new string[] { entry, BuildTxJson(fActualLeaf, fActualTag, fTmp, fBak, \"committed\", fOrigId, fStagedId, 0) });",
	"                    committed.Add(new string[] { entry, fBak, fOrigId });",
	"                  } else if (!leafExists && bakExists && tmpExists && (!hasIds || (string.Equals(curBakId, fOrigId, StringComparison.Ordinal) && string.Equals(curTmpId, fStagedId, StringComparison.Ordinal)))) {",
	"                    displacing.Add(new string[] { entry, fBak, fTmp, fOrigId, fStagedId, fActualLeaf });",
	"                  } else {",
	"                    corruptOrAmbiguous = true;",
	"                  }",
	"                }",
	"              }",
	"              bool hasUnrecorded = false;",
	"              foreach (string b in baks) { if (!recordedBaks.Contains(b)) { hasUnrecorded = true; break; } }",
	"              if (corruptOrAmbiguous || hasUnrecorded || displacing.Count > 1 || (leafExists && displacing.Count > 0)) {",
	"                WriteLineUtf8(stdout, \"OK\\tambiguous\");",
	"                continue;",
	"              }",
	"              foreach (string[] upd in plannedTxUpdates) {",
	"                try { WriteUtf8Relative(parentDh, upd[0], upd[1], true); } catch {}",
	"              }",
	"              foreach (string[] pre in preDisplacement) {",
	"                try {",
	"                  if (!string.IsNullOrEmpty(pre[2]) && ExistsRelative(parentDh, pre[1])) DeleteRelativeSingleVerified(parentDh, pre[1], pre[2]);",
	"                  if (!ExistsRelative(parentDh, pre[1])) DeleteRelativeSingleChecked(parentDh, pre[0]);",
	"                } catch {}",
	"              }",
	"              if (!leafExists) {",
	"                if (displacing.Count == 1) {",
	"                  RestoreBackupRelative(parentDh, displacing[0][1], displacing[0][5]);",
	"                  try {",
	"                    if (!string.IsNullOrEmpty(displacing[0][4])) DeleteRelativeSingleVerified(parentDh, displacing[0][2], displacing[0][4]);",
	"                    else DeleteRelativeSingleChecked(parentDh, displacing[0][2]);",
	"                  } catch {}",
	"                  if (!ExistsRelative(parentDh, displacing[0][2])) {",
	"                    try { DeleteRelativeSingleChecked(parentDh, displacing[0][0]); } catch {}",
	"                  }",
	"                  foreach (string[] c in committed) CleanCommittedRelative(parentDh, c[0], c[1], c[2]);",
	"                  WriteLineUtf8(stdout, \"OK\\trestored\");",
	"                  continue;",
	"                }",
	"                foreach (string[] c in committed) CleanCommittedRelative(parentDh, c[0], c[1], c[2]);",
	"                WriteLineUtf8(stdout, \"OK\\tmissing\");",
	"                continue;",
	"              }",
	"              foreach (string[] c in committed) CleanCommittedRelative(parentDh, c[0], c[1], c[2]);",
	"              WriteLineUtf8(stdout, \"OK\\tintact\");",
	"            } finally {",
	"              for (int li = lockHandles.Count - 1; li >= 0; li--) {",
	"                IntPtr lh = lockHandles[li];",
	"                if (lh != IntPtr.Zero && lh != new IntPtr(-1)) CloseHandle(lh);",
	"              }",
	"              CloseHandle(parentDh);",
	"            }",
	"          } else if (op == \"ABORT\" && cols.Length == 2) {",
	"            int id = int.Parse(cols[1]);",
	"            StagedWrite sw;",
	"            if (!slots.TryGetValue(id, out sw)) {",
	"              throw new InvalidOperationException(\"ENTRY_NOT_LOCATED\");",
	"            }",
	"            if (sw.HeldStageHandle != IntPtr.Zero && sw.HeldStageHandle != new IntPtr(-1)) {",
	"              DeleteHeldStageHandle(ref sw.HeldStageHandle);",
	"            } else {",
	"              DeleteRelativeSingleVerified(sw.ParentDh, sw.TempName, sw.TempEntryId);",
	"            }",
	"            slots.Remove(id);",
	"            CloseHandle(sw.ParentDh);",
	"            WriteLineUtf8(stdout, \"OK\\t0\");",
	"          } else {",
	"            WriteLineUtf8(stdout, \"ERR\\tOUTSIDE\");",
	"          }",
	"        } catch (Exception ex) {",
	"          string tag = (ex.Message == \"OUTSIDE\" || ex.Message == \"EACCES\" || ex.Message == \"EEXIST\" || ex.Message == \"EBUSY\" || ex.Message == \"ATTR_ERR\" || ex.Message == \"RESTORE_ERR\" || ex.Message == \"STAGE_REPLACED\" || ex.Message == \"TX_UNLINK_ERR\" || ex.Message == \"NOT_LOCATED\" || ex.Message == \"PARENT_NOT_LOCATED\" || ex.Message == \"PARENT_SEARCH_INCONCLUSIVE\" || ex.Message == \"ENTRY_NOT_LOCATED\" || ex.Message == \"ENTRY_REPLACED\") ? ex.Message : \"IO_ERR\";",
	"          WriteLineUtf8(stdout, \"ERR\\t\" + tag);",
	"        }",
	"      }",
	"    } finally {",
	"      foreach (StagedWrite sw in slots.Values) {",
	"        string maybeTx = ComputeTxName(sw.LeafName, sw.TempName, sw.CaseFold);",
	"        bool preserveStage = false;",
	"        try { preserveStage = ProbeRegularFileRelative(sw.ParentDh, maybeTx); } catch { preserveStage = true; }",
	"        if (sw.HeldStageHandle != IntPtr.Zero && sw.HeldStageHandle != new IntPtr(-1)) {",
	"          if (!preserveStage) {",
	"            try { DeleteHeldStageHandle(ref sw.HeldStageHandle); } catch { CloseHandle(sw.HeldStageHandle); sw.HeldStageHandle = IntPtr.Zero; }",
	"          } else {",
	"            CloseHandle(sw.HeldStageHandle);",
	"            sw.HeldStageHandle = IntPtr.Zero;",
	"          }",
	"        } else if (!preserveStage && !string.IsNullOrEmpty(sw.TempEntryId)) {",
	"          try { DeleteRelativeSingleVerified(sw.ParentDh, sw.TempName, sw.TempEntryId); } catch {}",
	"        }",
	"        if (sw.ParentDh != IntPtr.Zero && sw.ParentDh != new IntPtr(-1)) CloseHandle(sw.ParentDh);",
	"      }",
	"      slots.Clear();",
	"    }",
	"  }",
	"}",
	"'@",
	"[FhtNtWriteServer]::RunServer()",
].join("\r\n");

const WIN32_WRITE_PS_STDIN_BOOTSTRAP = [
	"$ErrorActionPreference = 'Stop'",
	"$s = [Console]::OpenStandardInput()",
	"$h = New-Object byte[] 8",
	"$o = 0; while ($o -lt 8) { $k = $s.Read($h, $o, 8 - $o); if ($k -le 0) { exit 1 }; $o += $k }",
	"$n = [int][Text.Encoding]::ASCII.GetString($h)",
	"$b = New-Object byte[] $n",
	"$o = 0; while ($o -lt $n) { $k = $s.Read($b, $o, $n - $o); if ($k -le 0) { exit 1 }; $o += $k }",
	"Invoke-Expression ([Text.Encoding]::UTF8.GetString($b))",
].join("\r\n");

export const WIN32_WRITE_PS_STDIN_BOOTSTRAP_ENCODED = Buffer.from(WIN32_WRITE_PS_STDIN_BOOTSTRAP, "utf16le").toString("base64");

const WIN32_WRITE_BROKER_WORKER_ESM = `
import { spawn } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";

const bootSig = new Int32Array(workerData.bootSigBuf);
let pending = null;

function finishPending(res) {
  if (!pending) return;
  const cur = pending;
  pending = null;
  if (cur.hbTimer) clearInterval(cur.hbTimer);
  cur.replyPort.postMessage(res);
  Atomics.store(cur.sig, 0, 1);
  Atomics.notify(cur.sig, 0);
}

function abortFatal(reason) {
  Atomics.store(bootSig, 0, -1);
  Atomics.notify(bootSig, 0);
  finishPending({ ok: false, error: reason || "IO_ERR" });
}

process.on("uncaughtException", () => { abortFatal("IO_ERR"); process.exit(1); });
process.on("unhandledRejection", () => { abortFatal("IO_ERR"); process.exit(1); });

let child;
try {
  child = spawn(workerData.cmd, workerData.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  if (typeof child.pid === "number" && child.pid > 0) Atomics.store(bootSig, 1, child.pid);
  if (typeof workerData.bootScript === "string" && workerData.bootScript.length > 0) {
    const bootBytes = Buffer.from(workerData.bootScript, "utf8");
    const bootHdr = Buffer.from(String(bootBytes.length).padStart(8, "0"), "ascii");
    child.stdin.write(bootHdr);
    child.stdin.write(bootBytes);
  }
} catch {
  abortFatal("IO_ERR");
  process.exit(1);
}

let headerScratch = Buffer.allocUnsafe(256);
let headerLen = 0;
let protocolBroken = false;
let childExited = false;

function killChildHard() {
  try {
    child.kill("SIGKILL");
  } catch {
    try {
      child.kill();
    } catch {}
  }
}

function failProtocol(tag) {
  protocolBroken = true;
  headerLen = 0;
  killChildHard();
  finishPending({ ok: false, error: tag });
}

child.stdout.on("data", (chunk) => {
  let offset = 0;
  while (offset < chunk.length) {
    if (!pending) { failProtocol("IO_ERR"); return; }
    const nl = chunk.indexOf(10, offset);
    if (nl < 0) {
      const avail = chunk.length - offset;
      if (headerLen + avail > 256) { failProtocol("IO_ERR"); return; }
      chunk.copy(headerScratch, headerLen, offset, chunk.length);
      headerLen += avail;
      return;
    }
    const partLen = nl - offset;
    if (headerLen + partLen > 256) { failProtocol("IO_ERR"); return; }
    if (partLen > 0) { chunk.copy(headerScratch, headerLen, offset, nl); headerLen += partLen; }
    offset = nl + 1;
    if (headerLen > 0 && headerScratch[headerLen - 1] === 13) headerLen -= 1;
    const hdr = headerScratch.toString("utf8", 0, headerLen);
    headerLen = 0;
    if (hdr.startsWith("ERR\\t")) finishPending({ ok: false, error: hdr.slice(4) });
    else if (hdr.startsWith("OK\\t")) finishPending({ ok: true, text: hdr.slice(3) });
    else { failProtocol("IO_ERR"); return; }
  }
});

child.on("error", () => {
  protocolBroken = true;
  if (typeof child.pid !== "number" || child.pid <= 0) {
    childExited = true;
    Atomics.store(bootSig, 1, 0);
  }
  headerLen = 0;
  finishPending({ ok: false, error: "IO_ERR" });
});

child.on("exit", () => {
  protocolBroken = true;
  childExited = true;
  Atomics.store(bootSig, 1, 0);
  headerLen = 0;
  finishPending({ ok: false, error: "IO_ERR" });
});

child.on("close", () => {
  protocolBroken = true;
  if (child.exitCode !== null || child.signalCode !== null) {
    childExited = true;
    Atomics.store(bootSig, 1, 0);
  }
  headerLen = 0;
  finishPending({ ok: false, error: "IO_ERR" });
});

parentPort.on("message", (msg) => {
  if (msg.op === "shutdown") {
    let finished = false;
    const finishShutdown = (confirmedExited) => {
      if (finished) return;
      finished = true;
      if (confirmedExited) {
        Atomics.store(bootSig, 1, 0);
      }
      if (msg.sigBuf) {
        const sig = new Int32Array(msg.sigBuf);
        Atomics.store(sig, 0, 1);
        Atomics.notify(sig, 0);
      }
      process.exit(0);
    };
    if (childExited || child.exitCode !== null || child.signalCode !== null || typeof child.pid !== "number" || child.pid <= 0) {
      finishShutdown(true);
      return;
    }
    child.once("exit", () => finishShutdown(true));
    const immediateKill = Boolean(msg.forceKill) || protocolBroken;
    setTimeout(() => {
      killChildHard();
      setTimeout(() => finishShutdown(false), 180).unref();
    }, immediateKill ? 0 : 40).unref();
    if (immediateKill) {
      killChildHard();
    } else {
      try {
        if (child.stdin.writable) {
          child.stdin.write("QUIT\\n");
          child.stdin.end();
        } else {
          killChildHard();
        }
      } catch {
        killChildHard();
      }
    }
    return;
  }
  const sig = new Int32Array(msg.sigBuf);
  Atomics.store(sig, 1, 1);
  Atomics.notify(sig, 1);
  if (protocolBroken || childExited || pending || !child.stdin.writable) {
    msg.replyPort.postMessage({ ok: false, error: "IO_ERR" });
    Atomics.store(sig, 0, 1);
    Atomics.notify(sig, 0);
    return;
  }
  const hbTimer = setInterval(() => { Atomics.add(sig, 2, 1); Atomics.notify(sig, 2); }, 25);
  pending = { replyPort: msg.replyPort, sig, hbTimer };
  try {
    child.stdin.write(msg.line + "\\n");
    if (msg.payload && msg.payload.byteLength > 0) {
      child.stdin.write(Buffer.from(msg.payload.buffer, msg.payload.byteOffset, msg.payload.byteLength));
    }
  } catch {
    protocolBroken = true;
    killChildHard();
    finishPending({ ok: false, error: "IO_ERR" });
  }
});

Atomics.store(bootSig, 0, 1);
Atomics.notify(bootSig, 0);
`;

const WIN32_WRITE_BROKER_WORKER_URL = new URL(
	`data:text/javascript;base64,${Buffer.from(WIN32_WRITE_BROKER_WORKER_ESM, "utf8").toString("base64")}`,
);

function resolveWin32PowerShellExecutable(): string {
	const systemRoot = process.env["SystemRoot"] || "C:\\Windows";
	return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export class Win32SafeWriteBroker {
	private worker: Worker | null = null;
	private bootSig: Int32Array | null = null;
	private disposed = false;
	private workerDead = false;
	private forceKillHelper = false;
	private readonly spawnCmd: string;
	private readonly spawnArgs: readonly string[];
	private readonly bootScript: string;
	private readonly defaultTimeoutMs: number;

	public constructor(
		psExeOrCustom:
			| string
			| {
					readonly command: string;
					readonly args: readonly string[];
					readonly bootScript?: string;
					readonly requestTimeoutMs?: number;
			  },
	) {
		if (typeof psExeOrCustom === "string") {
			this.spawnCmd = psExeOrCustom;
			this.spawnArgs = ["-NoProfile", "-NonInteractive", "-EncodedCommand", WIN32_WRITE_PS_STDIN_BOOTSTRAP_ENCODED];
			this.bootScript = WIN32_SAFE_WRITE_SERVER_PS;
			this.defaultTimeoutMs = 20_000;
		} else {
			this.spawnCmd = psExeOrCustom.command;
			this.spawnArgs = psExeOrCustom.args;
			this.bootScript = psExeOrCustom.bootScript ?? "";
			this.defaultTimeoutMs =
				typeof psExeOrCustom.requestTimeoutMs === "number" && psExeOrCustom.requestTimeoutMs > 0
					? psExeOrCustom.requestTimeoutMs
					: 20_000;
		}
	}

	public get helperPid(): number {
		return this.bootSig ? Atomics.load(this.bootSig, 1) : 0;
	}

	public isDisposedOrDead(): boolean {
		return this.disposed || this.workerDead;
	}

	private ensureWorker(): Worker {
		if (this.disposed || this.workerDead) throw new Error("Safe write helper unavailable.");
		if (!this.worker) {
			const bootSigBuf = new SharedArrayBuffer(8);
			const bootSig = new Int32Array(bootSigBuf);
			this.bootSig = bootSig;
			const w = new Worker(WIN32_WRITE_BROKER_WORKER_URL, {
				workerData: {
					cmd: this.spawnCmd,
					args: [...this.spawnArgs],
					bootScript: this.bootScript,
					bootSigBuf,
				},
			});
			const onFatal = () => {
				this.workerDead = true;
				Atomics.store(bootSig, 0, -1);
				Atomics.notify(bootSig, 0);
			};
			w.on("error", onFatal);
			w.on("exit", onFatal);
			w.unref();
			this.worker = w;
			const bootRes = Atomics.wait(bootSig, 0, 0, 5_000);
			if (bootRes === "timed-out" || Atomics.load(bootSig, 0) !== 1 || this.workerDead) {
				this.workerDead = true;
				this.dispose();
				throw new Error("Safe write helper failed to initialize.");
			}
		}
		return this.worker;
	}

	public send(
		line: string,
		payload?: Uint8Array,
		timeoutMs = this.defaultTimeoutMs,
	): { readonly ok: boolean; readonly text?: string; readonly error?: string } {
		const worker = this.ensureWorker();
		const sigBuf = new SharedArrayBuffer(12);
		const sig = new Int32Array(sigBuf);
		const { port1, port2 } = new MessageChannel();
		try {
			worker.postMessage({ op: "cmd", line, payload, sigBuf, replyPort: port2 }, [port2]);
			if (Atomics.load(sig, 1) === 0 && Atomics.load(sig, 0) === 0) {
				Atomics.wait(sig, 1, 0, Math.min(300, timeoutMs));
			}
			if (Atomics.load(sig, 1) === 0 && Atomics.load(sig, 0) === 0) {
				this.workerDead = true;
				this.dispose();
				return { ok: false, error: "IO_ERR" };
			}
			const deadline = Date.now() + timeoutMs;
			let lastTick = Atomics.load(sig, 2);
			let lastTickAt = Date.now();
			while (Atomics.load(sig, 0) === 0) {
				const rem = deadline - Date.now();
				if (rem <= 0) {
					this.forceKillHelper = true;
					this.dispose();
					return { ok: false, error: "ETIMEDOUT" };
				}
				Atomics.wait(sig, 0, 0, Math.min(50, rem));
				if (Atomics.load(sig, 0) !== 0) break;
				const curTick = Atomics.load(sig, 2);
				const now = Date.now();
				if (curTick !== lastTick) {
					lastTick = curTick;
					lastTickAt = now;
				} else if (now - lastTickAt > 600) {
					this.workerDead = true;
					this.dispose();
					return { ok: false, error: "IO_ERR" };
				}
			}
			const received = receiveMessageOnPort(port1);
			if (!received || typeof received.message !== "object" || received.message === null) {
				return { ok: false, error: "IO_ERR" };
			}
			return received.message as { readonly ok: boolean; readonly text?: string; readonly error?: string };
		} finally {
			port1.close();
		}
	}

	public dispose(): void {
		if (this.disposed && (this.bootSig === null || Atomics.load(this.bootSig, 1) <= 0)) return;
		this.disposed = true;
		const w = this.worker;
		this.worker = null;
		if (w && !this.workerDead) {
			try {
				const sigBuf = new SharedArrayBuffer(4);
				const sig = new Int32Array(sigBuf);
				w.postMessage({ op: "shutdown", forceKill: this.forceKillHelper, sigBuf });
				Atomics.wait(sig, 0, 0, 350);
			} catch {
				// Retain ownership in bootSig[1] through a failed shutdown.
			}
		}
		if (this.bootSig) {
			const unconfirmedPid = Atomics.load(this.bootSig, 1);
			if (unconfirmedPid > 0) {
				let signaledOrExited = false;
				try {
					process.kill(unconfirmedPid, "SIGKILL");
					signaledOrExited = true;
				} catch (err) {
					if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ESRCH") {
						signaledOrExited = true;
					} else {
						try {
							process.kill(unconfirmedPid);
							signaledOrExited = true;
						} catch (fallbackErr) {
							if (
								fallbackErr &&
								typeof fallbackErr === "object" &&
								"code" in fallbackErr &&
								(fallbackErr as { code?: string }).code === "ESRCH"
							) {
								signaledOrExited = true;
							}
						}
					}
				}
				if (signaledOrExited) {
					Atomics.compareExchange(this.bootSig, 1, unconfirmedPid, 0);
				}
			}
		}
		if (w) void w.terminate();
	}
}

type HeldParentCleanupMethod = "procfs" | "perl";

function hasChildProcessPermission(): boolean {
	const perm = (process as { readonly permission?: { readonly has?: (scope: string, reference?: string) => boolean } })
		.permission;
	if (!perm || typeof perm.has !== "function") return true;
	return perm.has("child");
}

function hasFsPermission(scope: "fs.read" | "fs.write", targetPath: string): boolean {
	const perm = (process as { readonly permission?: { readonly has?: (s: string, reference?: string) => boolean } })
		.permission;
	if (!perm || typeof perm.has !== "function") return true;
	return perm.has(scope, targetPath);
}

function probeHeldParentCapability(
	heldParentFd: number,
	parentDev: bigint,
	parentIno: bigint,
): HeldParentCleanupMethod | null {
	if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
		return null;
	}
	const procDir = `/proc/self/fd/${heldParentFd}`;
	if (
		existsSync("/proc/self/fd") &&
		hasFsPermission("fs.read", procDir) &&
		hasFsPermission("fs.write", `${procDir}/.fht-cap-check`)
	) {
		try {
			const fdDirStat = statSync(procDir, { bigint: true, throwIfNoEntry: false });
			if (fdDirStat && fdDirStat.isDirectory() && fdDirStat.dev === parentDev && fdDirStat.ino === parentIno) {
				return "procfs";
			}
		} catch {
			// Fall through to non-destructive Perl descriptor check.
		}
	}
	try {
		execFileSync(
			"/usr/bin/perl",
			[
				"-e",
				"open(my $dh, '<&=', 3) or die $!; chdir($dh) or die $!; my @st = stat($dh) or die $!; die 'MISMATCH' if !-d _ || $st[0] != $ARGV[0] || $st[1] != $ARGV[1];",
				String(parentDev),
				String(parentIno),
			],
			{ stdio: ["ignore", "ignore", "pipe", heldParentFd], timeout: 5_000 },
		);
		return "perl";
	} catch {
		return null;
	}
}

export function hasFallbackDirectoryHandleCapability(dirPath: string): boolean {
	let dfd = -1;
	try {
		const st = lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
		dfd = openSync(
			dirPath,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
		);
		const fst = fstatSync(dfd, { bigint: true });
		if (!fst.isDirectory() || fst.dev !== st.dev || fst.ino !== st.ino) return false;
		return probeHeldParentCapability(dfd, st.dev, st.ino) !== null;
	} catch {
		return false;
	} finally {
		if (dfd >= 0) {
			try {
				closeSync(dfd);
			} catch {
				// Ignore double-close.
			}
		}
	}
}

function unlinkViaHeldParentFd(method: HeldParentCleanupMethod, heldParentFd: number, tempName: string): void {
	if (method === "procfs") {
		try {
			unlinkSync(`/proc/self/fd/${heldParentFd}/${tempName}`);
			return;
		} catch (err) {
			if (errorCode(err) === "ENOENT") return;
			throw err;
		}
	}
	execFileSync(
		"/usr/bin/perl",
		[
			"-e",
			"open(my $dh, '<&=', 3) or die $!; chdir($dh) or die $!; unlink($ARGV[0]) or ($!{ENOENT} ? exit 0 : die $!);",
			tempName,
		],
		{ stdio: ["ignore", "ignore", "pipe", heldParentFd], timeout: 5_000 },
	);
}

function relativeUnderCanonicalRoot(realRoot: string, resolvedTarget: string): string | null {
	const parsed = parse(resolvedTarget);
	const segments = resolvedTarget
		.slice(parsed.root.length)
		.split(sep)
		.filter(Boolean);
	let prefix = parsed.root;
	for (let i = 0; i <= segments.length; i += 1) {
		try {
			if (realpathSync(prefix) === realRoot) {
				return segments.slice(i).join(sep);
			}
		} catch {
			return null;
		}
		if (i < segments.length) {
			prefix = join(prefix, segments[i]!);
		}
	}
	return null;
}

function isPlainSegment(seg: string): boolean {
	if (!seg || seg === "." || seg === ".." || seg.includes("/")) return false;
	if (process.platform === "win32" && seg.includes("\\")) return false;
	return true;
}

function assertPlainSegment(seg: string, rootDir: string): void {
	if (!isPlainSegment(seg)) {
		throw new OutsideRootError(`${seg} is not a plain path segment under ${rootDir}`);
	}
}

interface ResolvedWithinRoot {
	readonly realRoot: string;
	readonly rootSegments: readonly string[];
	readonly checked: string;
	readonly parts: readonly string[];
}

function resolveWithinSingleRoot(
	rootDir: string,
	targetPath: string,
	options?: { readonly allowRoot?: boolean },
): ResolvedWithinRoot {
	const givenRoot = resolve(rootDir);
	let realRoot: string;
	try {
		realRoot = realpathSync(givenRoot);
	} catch {
		throw new OutsideRootError(`${givenRoot} is not a directory`);
	}
	let rootStat: Stats;
	try {
		rootStat = statSync(realRoot);
	} catch {
		throw new OutsideRootError(`${realRoot} is not a directory`);
	}
	if (!rootStat.isDirectory()) {
		throw new OutsideRootError(`${realRoot} is not a directory`);
	}

	const resolvedTarget = resolve(targetPath);
	const relGiven = relative(givenRoot, resolvedTarget);
	const relReal = relative(realRoot, resolvedTarget);
	const rel = isRelativeWithin(relReal)
		? relReal
		: isRelativeWithin(relGiven)
			? relGiven
			: relativeUnderCanonicalRoot(realRoot, resolvedTarget);
	if (rel === null) {
		throw new OutsideRootError(`${targetPath} is outside ${rootDir}`);
	}
	if (rel === "" && !options?.allowRoot) {
		throw new OutsideRootError(`${targetPath} is the root itself`);
	}

	const parts = rel ? rel.split(sep).filter(Boolean) : [];
	if (parts.some((part) => !isPlainSegment(part))) {
		throw new OutsideRootError(`${targetPath} is not a plain path under ${rootDir}`);
	}

	let current = realRoot;
	for (let i = 0; i < parts.length - 1; i += 1) {
		current = join(current, parts[i]!);
		let st: Stats;
		try {
			st = lstatSync(current);
		} catch (err) {
			if (errorCode(err) === "ENOENT") {
				break;
			}
			throw err;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new OutsideRootError(`${current} is a link or not a directory`);
		}
	}

	const rootSegments = process.platform === "win32" ? [] : realRoot.split("/").filter(Boolean);
	for (const seg of rootSegments) {
		assertPlainSegment(seg, realRoot);
	}
	const checked = parts.length === 0 ? realRoot : join(realRoot, ...parts);
	return { realRoot, rootSegments, checked, parts };
}

/**
 * Verifies that `targetPath` lies underneath `rootDir` through real directories only
 * (resolving `rootDir` itself once, then refusing any symbolic link or non-directory
 * intermediate component underneath it). The final path segment is not followed.
 */
export function checkWithinRoot(
	rootDir: string,
	targetPath: string,
	options?: { readonly allowRoot?: boolean },
): string {
	return resolveWithinSingleRoot(rootDir, targetPath, options).checked;
}

interface AnchoredRootIdentity {
	readonly fd: number;
	readonly dev: number;
	readonly ino: number;
	readonly realRoot: string;
	readonly rootSegments: readonly string[];
}

const DARWIN_WALK_FROM_SLASH_SUB_PERL = [
	"sub walk_from_slash {",
	"  my ($slash_dev, $slash_ino, $rsegs_ref) = @_;",
	"  open(my $dh, '<&=', 3) or die \"OUTSIDE:/\\n\";",
	"  my @sst = stat($dh);",
	"  die \"OUTSIDE:/\\n\" if !@sst || !-d _ || $sst[0] != $slash_dev || $sst[1] != $slash_ino;",
	"  chdir($dh) or die $!;",
	"  for my $rseg (@$rsegs_ref) {",
	"    die \"OUTSIDE:$rseg\\n\" if !defined($rseg) || $rseg eq '' || $rseg eq '.' || $rseg eq '..' || index($rseg, '/') >= 0;",
	"    my $rnext;",
	"    if (!sysopen($rnext, $rseg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"      die \"OUTSIDE:$rseg\\n\";",
	"    }",
	"    close($dh);",
	"    $dh = $rnext;",
	"    chdir($dh) or die $!;",
	"  }",
	"  return $dh;",
	"}",
].join("\n");

const DARWIN_VERIFY_ROOT_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	"my ($slash_dev, $slash_ino, $exp_dev, $exp_ino, @root_segs) = @ARGV;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	"my @rst = stat($dh);",
	"close($dh);",
	"die \"OUTSIDE:root\\n\" if !@rst || !-d _ || $rst[0] != $exp_dev || $rst[1] != $exp_ino;",
].join("\n");

function openTrustedSlashDirectory(): { readonly fd: number; readonly dev: number; readonly ino: number } {
	let fd: number;
	try {
		fd = openSync("/", constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
	} catch {
		throw new OutsideRootError("/ is not a directory");
	}
	try {
		const st = fstatSync(fd);
		if (!st.isDirectory()) {
			throw new OutsideRootError("/ is not a directory");
		}
		return { fd, dev: st.dev, ino: st.ino };
	} catch (err) {
		closeSync(fd);
		throw err;
	}
}

function openAnchoredPosixRoot(realRoot: string, rootSegments: readonly string[]): AnchoredRootIdentity {
	if (process.platform === "linux") {
		const slash = openTrustedSlashDirectory();
		let fd = slash.fd;
		for (let i = 0; i < rootSegments.length; i += 1) {
			const seg = rootSegments[i]!;
			assertPlainSegment(seg, realRoot);
			let nextFd: number;
			try {
				nextFd = openSync(
					`/proc/self/fd/${fd}/${seg}`,
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
				);
			} catch {
				closeSync(fd);
				throw new OutsideRootError(`/${rootSegments.slice(0, i + 1).join("/")} is a link or not a directory`);
			}
			closeSync(fd);
			fd = nextFd;
		}
		const st = fstatSync(fd);
		if (!st.isDirectory()) {
			closeSync(fd);
			throw new OutsideRootError(`${realRoot} is not a directory`);
		}
		return { fd, dev: st.dev, ino: st.ino, realRoot, rootSegments };
	}

	// macOS (used only when an in-process callback runs between root pinning and write):
	// hold `fd` open so `(dev, ino)` cannot be recycled, and prove via a component-by-component,
	// descriptor-relative `O_NOFOLLOW | O_DIRECTORY` walk from `/` (`slash.fd` on fd 3) that
	// `/` -> `rootSegments` resolves strictly through real directories to `fd`'s exact vnode.
	let fd: number;
	try {
		fd = openSync(
			realRoot,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
		);
	} catch {
		throw new OutsideRootError(`${realRoot} is a link or not a directory`);
	}
	try {
		const st = fstatSync(fd);
		if (!st.isDirectory()) {
			throw new OutsideRootError(`${realRoot} is not a directory`);
		}
		const slash = openTrustedSlashDirectory();
		try {
			runDarwinPerlMutation(DARWIN_VERIFY_ROOT_FROM_SLASH_PERL, slash.fd, [
				String(slash.dev),
				String(slash.ino),
				String(st.dev),
				String(st.ino),
				...rootSegments,
			]);
		} finally {
			closeSync(slash.fd);
		}
		return { fd, dev: st.dev, ino: st.ino, realRoot, rootSegments };
	} catch (err) {
		closeSync(fd);
		throw err;
	}
}

const DARWIN_OPEN_INHERITED_ROOT_PERL = [
	"sub open_anchored_root {",
	"  my ($exp_dev, $exp_ino) = @_;",
	"  open(my $dh, '<&=', 3) or die \"OUTSIDE:root\\n\";",
	"  my @rst = stat($dh);",
	"  die \"OUTSIDE:root\\n\" if !@rst || !-d _ || $rst[0] != $exp_dev || $rst[1] != $exp_ino;",
	"  chdir($dh) or die $!;",
	"  return $dh;",
	"}",
].join("\n");

const DARWIN_MAKE_PARENTS_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	"my ($slash_dev, $slash_ino, $root_count, @rest) = @ARGV;",
	"die \"OUTSIDE:args\\n\" if !defined($root_count) || $root_count < 0 || scalar(@rest) < $root_count;",
	"my @root_segs = splice(@rest, 0, $root_count);",
	"my @parts = @rest;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	"for (my $i = 0; $i < $#parts; $i++) {",
	"  my $seg = $parts[$i];",
	"  die \"OUTSIDE:$seg\\n\" if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  mkdir($seg);",
	"  my $next;",
	"  if (!sysopen($next, $seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    die \"OUTSIDE:$seg\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"    die $!;",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die $!;",
	"}",
	"close($dh);",
].join("\n");

const DARWIN_REMOVE_AT_SUB_PERL = [
	"sub remove_at {",
	"  my ($parent_fh, $name, $can_chmod_parent, $exp_dev, $exp_ino) = @_;",
	"  chdir($parent_fh) or die $!;",
	"  my @st = lstat($name);",
	"  if (!@st) { return if $!{ENOENT}; die $!; }",
	"  if (defined($exp_dev) && $exp_dev ne '' && defined($exp_ino) && $exp_ino ne '' && ($st[0] != $exp_dev || $st[1] != $exp_ino)) {",
	"    die \"ENTRY_REPLACED:$name\\n\";",
	"  }",
	"  if (-l _ || !-d _) {",
	"    if (!unlink($name)) {",
	"      return if $!{ENOENT};",
	"      if ($can_chmod_parent && ($!{EACCES} || $!{EPERM})) {",
	"        chmod(0700, $parent_fh);",
	"        unlink($name) or ($!{ENOENT} ? return : die $!);",
	"        return;",
	"      }",
	"      die $!;",
	"    }",
	"    return;",
	"  }",
	"  my $sub;",
	"  if (!sysopen($sub, $name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    return if $!{ENOENT};",
	"    die \"OUTSIDE:$name\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"    if (($!{EACCES} || $!{EPERM}) && $^O eq 'darwin') {",
	"      my $name_z = $name . \"\\0\";",
	"      syscall(467, fileno($parent_fh), $name_z, 0700, 0x0020);",
	"      if (!sysopen($sub, $name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"        return if $!{ENOENT};",
	"        die \"OUTSIDE:$name\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"        die $!;",
	"      }",
	"    } else {",
	"      die $!;",
	"    }",
	"  }",
	"  my @sst = stat($sub);",
	"  if (!@sst || !-d _ || (defined($exp_dev) && $exp_dev ne '' && defined($exp_ino) && $exp_ino ne '' && ($sst[0] != $exp_dev || $sst[1] != $exp_ino))) {",
	"    close($sub);",
	"    die \"ENTRY_REPLACED:$name\\n\";",
	"  }",
	"  chdir($sub) or do { close($sub); die $!; };",
	"  my $dirh;",
	"  if (!opendir($dirh, '.')) {",
	"    if ($!{EACCES} || $!{EPERM}) {",
	"      chmod(0700, $sub) or do { close($sub); die $!; };",
	"      opendir($dirh, '.') or do { close($sub); die $!; };",
	"    } else {",
	"      my $e = $!;",
	"      close($sub);",
	"      die $e;",
	"    }",
	"  }",
	"  my @entries = grep { $_ ne '.' && $_ ne '..' } readdir($dirh);",
	"  closedir($dirh);",
	"  for my $child (@entries) {",
	"    remove_at($sub, $child, 1);",
	"  }",
	"  chdir($parent_fh) or do { close($sub); die $!; };",
	"  if (!rmdir($name)) {",
	"    if ($!{ENOENT}) { close($sub); return; }",
	"    if ($!{EACCES} || $!{EPERM}) {",
	"      chmod(0700, $sub);",
	"      if ($can_chmod_parent) { chmod(0700, $parent_fh); }",
	"      close($sub);",
	"      rmdir($name) or ($!{ENOENT} ? return : die $!);",
	"      return;",
	"    }",
	"    my $e = $!;",
	"    close($sub);",
	"    die $e;",
	"  }",
	"  close($sub);",
	"}",
	"sub remove_displaced_at {",
	"  my ($dh, $displaced, $exp_dev, $exp_ino) = @_;",
	"  chdir($dh) or die $!;",
	"  if ($displaced =~ /\\A\\.fht-vlt-.+\\.d\\z/s) {",
	"    my @vst0 = lstat($displaced);",
	"    if (!@vst0) { die \"ENTRY_NOT_LOCATED:$displaced\\n\"; }",
	"    if (-l _ || !-d _) { die \"ENTRY_REPLACED:$displaced\\n\"; }",
	"    my $vdh;",
	"    if (!sysopen($vdh, $displaced, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"      die \"ENTRY_NOT_LOCATED:$displaced\\n\" if $!{ENOENT};",
	"      die \"ENTRY_REPLACED:$displaced\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"      die $!;",
	"    }",
	"    my @vst = stat($vdh);",
	"    if (!@vst || !-d _ || $vst[0] != $vst0[0] || $vst[1] != $vst0[1] || $vst[4] != $>) {",
	"      close($vdh);",
	"      die \"ENTRY_REPLACED:$displaced\\n\";",
	"    }",
	"    chmod(0700, $vdh);",
	"    chdir($vdh) or do { my $ce = $!; close($vdh); die $ce; };",
	"    my $dirh;",
	"    if (!opendir($dirh, '.')) {",
	"      my $oe = $!;",
	"      chdir($dh);",
	"      close($vdh);",
	"      die $oe;",
	"    }",
	"    my @kids = grep { $_ ne '.' && $_ ne '..' } readdir($dirh);",
	"    closedir($dirh);",
	"    my $has_exp = (defined($exp_dev) && $exp_dev ne '' && defined($exp_ino) && $exp_ino ne '') ? 1 : 0;",
	"    if (scalar(@kids) == 0) {",
	"      if ($has_exp && ($vst[0] != $exp_dev || $vst[1] != $exp_ino)) {",
	"        chdir($dh);",
	"        close($vdh);",
	"        die \"ENTRY_NOT_LOCATED:$displaced\\n\";",
	"      }",
	"      chdir($dh) or do { close($vdh); die $!; };",
	"      close($vdh);",
	"      rmdir($displaced) or ($!{ENOENT} ? 1 : die $!);",
	"      return;",
	"    }",
	"    my $inner = $kids[0];",
	"    my @ist = (scalar(@kids) == 1 && $inner =~ /\\A\\.fht-safe-.+\\.tmp\\z/s) ? lstat($inner) : ();",
	"    if (!@ist || ($has_exp && ($ist[0] != $exp_dev || $ist[1] != $exp_ino))) {",
	"      chdir($dh);",
	"      close($vdh);",
	"      die \"ENTRY_REPLACED:$displaced\\n\";",
	"    }",
	"    eval { remove_at($vdh, $inner, 0, $exp_dev, $exp_ino); 1; } or do {",
	"      my $re = $@;",
	"      chdir($dh);",
	"      close($vdh);",
	"      die $re;",
	"    };",
	"    chdir($dh) or do {",
	"      my $ce = $!;",
	"      close($vdh);",
	"      die \"VAULT_WRAPPER_ONLY:$vst[0]:$vst[1]:$ce\\n\";",
	"    };",
	"    close($vdh);",
	"    if (!rmdir($displaced) && !$!{ENOENT}) {",
	"      die \"ENTRY_REPLACED:$displaced\\n\" if $!{ENOTEMPTY} || $!{EEXIST};",
	"      die \"VAULT_WRAPPER_ONLY:$vst[0]:$vst[1]:$!\\n\";",
	"    }",
	"    return;",
	"  }",
	"  my @est = lstat($displaced);",
	"  if (!@est) { die \"ENTRY_NOT_LOCATED:$displaced\\n\"; }",
	"  remove_at($dh, $displaced, 0, $exp_dev, $exp_ino);",
	"}",
].join("\n");

const DARWIN_VALIDATE_TX_SUB_PERL = [
	"sub sha256_tag12 {",
	"  my ($msg) = @_;",
	"  my @K = (",
	"    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,",
	"    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,",
	"    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,",
	"    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,",
	"    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,",
	"    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,",
	"    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,",
	"    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2",
	"  );",
	"  my @H = (0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19);",
	"  my $len = length($msg);",
	"  my $bit_hi = int(($len * 8) / 4294967296);",
	"  my $bit_lo = ($len * 8) % 4294967296;",
	"  my $pad = $msg . \"\\x80\";",
	"  $pad .= \"\\x00\" x ((56 - (length($pad) % 64)) % 64);",
	"  $pad .= pack('NN', $bit_hi, $bit_lo);",
	"  for (my $off = 0; $off < length($pad); $off += 64) {",
	"    my @W = unpack('N16', substr($pad, $off, 64));",
	"    for (my $i = 16; $i < 64; $i++) {",
	"      my $x = $W[$i - 15];",
	"      my $s0 = ((($x >> 7) | (($x & 0x7f) << 25)) ^ (($x >> 18) | (($x & 0x3ffff) << 14)) ^ ($x >> 3)) & 0xffffffff;",
	"      my $y = $W[$i - 2];",
	"      my $s1 = ((($y >> 17) | (($y & 0x1ffff) << 15)) ^ (($y >> 19) | (($y & 0x7ffff) << 13)) ^ ($y >> 10)) & 0xffffffff;",
	"      $W[$i] = ($W[$i - 16] + $s0 + $W[$i - 7] + $s1) % 4294967296;",
	"    }",
	"    my ($a,$b,$c,$d,$e,$f,$g,$h) = @H;",
	"    for (my $i = 0; $i < 64; $i++) {",
	"      my $S1 = ((($e >> 6) | (($e & 0x3f) << 26)) ^ (($e >> 11) | (($e & 0x7ff) << 21)) ^ (($e >> 25) | (($e & 0x1ffffff) << 7))) & 0xffffffff;",
	"      my $ch = (($e & $f) ^ ((~$e & 0xffffffff) & $g)) & 0xffffffff;",
	"      my $t1 = ($h + $S1 + $ch + $K[$i] + $W[$i]) % 4294967296;",
	"      my $S0 = ((($a >> 2) | (($a & 0x3) << 30)) ^ (($a >> 13) | (($a & 0x1fff) << 19)) ^ (($a >> 22) | (($a & 0x3fffff) << 10))) & 0xffffffff;",
	"      my $maj = (($a & $b) ^ ($a & $c) ^ ($b & $c)) & 0xffffffff;",
	"      my $t2 = ($S0 + $maj) % 4294967296;",
	"      $h = $g; $g = $f; $f = $e; $e = ($d + $t1) % 4294967296;",
	"      $d = $c; $c = $b; $b = $a; $a = ($t1 + $t2) % 4294967296;",
	"    }",
	"    $H[0] = ($H[0] + $a) % 4294967296; $H[1] = ($H[1] + $b) % 4294967296;",
	"    $H[2] = ($H[2] + $c) % 4294967296; $H[3] = ($H[3] + $d) % 4294967296;",
	"    $H[4] = ($H[4] + $e) % 4294967296; $H[5] = ($H[5] + $f) % 4294967296;",
	"    $H[6] = ($H[6] + $g) % 4294967296; $H[7] = ($H[7] + $h) % 4294967296;",
	"  }",
	"  return substr(sprintf('%08x%08x', $H[0], $H[1]), 0, 12);",
	"}",
	"sub encode_cp_utf8 {",
	"  my ($cp) = @_;",
	"  return undef if $cp < 0 || $cp > 0x10ffff || ($cp >= 0xd800 && $cp <= 0xdfff);",
	"  return pack('C', $cp) if $cp <= 0x7f;",
	"  return pack('CC', 0xc0 | ($cp >> 6), 0x80 | ($cp & 0x3f)) if $cp <= 0x7ff;",
	"  return pack('CCC', 0xe0 | ($cp >> 12), 0x80 | (($cp >> 6) & 0x3f), 0x80 | ($cp & 0x3f)) if $cp <= 0xffff;",
	"  return pack('CCCC', 0xf0 | ($cp >> 18), 0x80 | (($cp >> 12) & 0x3f), 0x80 | (($cp >> 6) & 0x3f), 0x80 | ($cp & 0x3f));",
	"}",
	"sub is_valid_utf8_bytes {",
	"  my ($s) = @_;",
	"  return 0 if !defined($s) || utf8::is_utf8($s);",
	"  pos($s) = 0;",
	"  my $len = length($s);",
	"  while (pos($s) < $len) {",
	"    return 0 unless $s =~ /\\G(?:[\\x00-\\x7f]+|[\\xc2-\\xdf][\\x80-\\xbf]|\\xe0[\\xa0-\\xbf][\\x80-\\xbf]|[\\xe1-\\xec][\\x80-\\xbf]{2}|\\xed[\\x80-\\x9f][\\x80-\\xbf]|[\\xee-\\xef][\\x80-\\xbf]{2}|\\xf0[\\x90-\\xbf][\\x80-\\xbf]{2}|[\\xf1-\\xf3][\\x80-\\xbf]{3}|\\xf4[\\x80-\\x8f][\\x80-\\xbf]{2})/gc;",
	"  }",
	"  return 1;",
	"}",
	"sub parse_json_str_at {",
	"  my ($s, $pos_ref) = @_;",
	"  my $len = length($s);",
	"  return (0, '') if $$pos_ref >= $len || substr($s, $$pos_ref, 1) ne '\"';",
	"  $$pos_ref++;",
	"  my $out = '';",
	"  while ($$pos_ref < $len) {",
	"    my $ch = substr($s, $$pos_ref, 1);",
	"    my $b = ord($ch);",
	"    $$pos_ref++;",
	"    if ($b == 0x22) {",
	"      return is_valid_utf8_bytes($out) ? (1, $out) : (0, '');",
	"    }",
	"    return (0, '') if $b < 0x20;",
	"    if ($b == 0x5c) {",
	"      return (0, '') if $$pos_ref >= $len;",
	"      my $e = substr($s, $$pos_ref, 1);",
	"      $$pos_ref++;",
	"      if ($e eq '\"' || $e eq '\\\\' || $e eq '/') { $out .= $e; }",
	"      elsif ($e eq 'b') { $out .= \"\\x08\"; }",
	"      elsif ($e eq 'f') { $out .= \"\\x0c\"; }",
	"      elsif ($e eq 'n') { $out .= \"\\x0a\"; }",
	"      elsif ($e eq 'r') { $out .= \"\\x0d\"; }",
	"      elsif ($e eq 't') { $out .= \"\\x09\"; }",
	"      elsif ($e eq 'u') {",
	"        return (0, '') if $$pos_ref + 4 > $len;",
	"        my $hex = substr($s, $$pos_ref, 4);",
	"        return (0, '') if $hex !~ /\\A[0-9a-fA-F]{4}\\z/;",
	"        $$pos_ref += 4;",
	"        my $cp = hex($hex);",
	"        if ($cp >= 0xd800 && $cp <= 0xdbff) {",
	"          return (0, '') if $$pos_ref + 6 > $len || substr($s, $$pos_ref, 2) ne '\\\\u';",
	"          my $hex2 = substr($s, $$pos_ref + 2, 4);",
	"          return (0, '') if $hex2 !~ /\\A[0-9a-fA-F]{4}\\z/;",
	"          my $low = hex($hex2);",
	"          return (0, '') if $low < 0xdc00 || $low > 0xdfff;",
	"          $$pos_ref += 6;",
	"          $cp = 0x10000 + (($cp - 0xd800) << 10) + ($low - 0xdc00);",
	"        } elsif ($cp >= 0xdc00 && $cp <= 0xdfff) {",
	"          return (0, '');",
	"        }",
	"        my $enc = encode_cp_utf8($cp);",
	"        return (0, '') if !defined($enc);",
	"        $out .= $enc;",
	"      } else { return (0, ''); }",
	"    } else {",
	"      $out .= $ch;",
	"    }",
	"  }",
	"  return (0, '');",
	"}",
	"sub skip_json_ws {",
	"  my ($s, $pos_ref) = @_;",
	"  my $len = length($s);",
	"  while ($$pos_ref < $len) {",
	"    my $b = ord(substr($s, $$pos_ref, 1));",
	"    last unless $b == 0x20 || $b == 0x09 || $b == 0x0a || $b == 0x0d;",
	"    $$pos_ref++;",
	"  }",
	"}",
	"sub parse_strict_tx_json {",
	"  my ($raw) = @_;",
	"  return undef if !defined($raw) || length($raw) <= 0 || length($raw) > 16384;",
	"  return undef if !is_valid_utf8_bytes($raw);",
	"  my $len = length($raw);",
	"  my $pos = 0;",
	"  skip_json_ws($raw, \\$pos);",
	"  return undef if $pos >= $len || substr($raw, $pos, 1) ne '{';",
	"  $pos++;",
	"  skip_json_ws($raw, \\$pos);",
	"  return undef if $pos >= $len || substr($raw, $pos, 1) eq '}';",
	"  my %allowed = map { $_ => 1 } qw(v leaf leafTag token tempName backupName phase origDirId stagedFileId atomic vaultName);",
	"  my %seen;",
	"  my %fields;",
	"  my $v_ok = 0;",
	"  my $atomic_val = '';",
	"  while (1) {",
	"    skip_json_ws($raw, \\$pos);",
	"    my ($kok, $key) = parse_json_str_at($raw, \\$pos);",
	"    return undef if !$kok || !$allowed{$key} || $seen{$key};",
	"    $seen{$key} = 1;",
	"    skip_json_ws($raw, \\$pos);",
	"    return undef if $pos >= $len || substr($raw, $pos, 1) ne ':';",
	"    $pos++;",
	"    skip_json_ws($raw, \\$pos);",
	"    return undef if $pos >= $len;",
	"    if ($key eq 'v') {",
	"      my $rest = substr($raw, $pos);",
	"      return undef if $rest !~ /\\A(-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/;",
	"      my $num_tok = $1;",
	"      $pos += length($num_tok);",
	"      return undef if ($num_tok + 0) != 1;",
	"      $v_ok = 1;",
	"    } elsif ($key eq 'atomic') {",
	"      if (substr($raw, $pos, 4) eq 'true') { $atomic_val = '1'; $pos += 4; }",
	"      elsif (substr($raw, $pos, 5) eq 'false') { $atomic_val = '0'; $pos += 5; }",
	"      else { return undef; }",
	"    } else {",
	"      my ($vok, $sval) = parse_json_str_at($raw, \\$pos);",
	"      return undef if !$vok;",
	"      $fields{$key} = $sval;",
	"    }",
	"    skip_json_ws($raw, \\$pos);",
	"    return undef if $pos >= $len;",
	"    my $sep = substr($raw, $pos, 1);",
	"    if ($sep eq ',') { $pos++; next; }",
	"    if ($sep eq '}') { $pos++; last; }",
	"    return undef;",
	"  }",
	"  skip_json_ws($raw, \\$pos);",
	"  return undef if $pos != $len || !$v_ok;",
	"  $fields{_atomic} = $atomic_val;",
	"  return \\%fields;",
	"}",
	"sub read_and_validate_tx_record {",
	"  my ($tx_name, $auth_pairs_ref, $file_tag, $exp_tok) = @_;",
	"  return undef if !defined($exp_tok) || $exp_tok eq '' || index($exp_tok, '/') >= 0 || index($exp_tok, \"\\0\") >= 0;",
	"  my $fh;",
	"  if (!sysopen($fh, $tx_name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) { return undef; }",
	"  my @fst = stat($fh);",
	"  if (!@fst || !-f _ || $fst[7] <= 0 || $fst[7] > 16384) { close($fh); return undef; }",
	"  my $raw = '';",
	"  my $read_ok = 1;",
	"  while (length($raw) <= 16384) {",
	"    my $n = sysread($fh, my $chunk, 4096);",
	"    if (!defined($n)) { $read_ok = 0; last; }",
	"    last if $n == 0;",
	"    $raw .= $chunk;",
	"  }",
	"  close($fh);",
	"  return undef if !$read_ok || length($raw) != $fst[7] || length($raw) <= 0 || length($raw) > 16384;",
	"  my $fields = parse_strict_tx_json($raw);",
	"  return undef if !defined($fields);",
	"  for my $req (qw(leaf leafTag token tempName backupName phase)) {",
	"    return undef if !exists($fields->{$req});",
	"  }",
	"  my $f_leaf = $fields->{leaf};",
	"  my $f_tag = $fields->{leafTag};",
	"  my $f_tok = $fields->{token};",
	"  my $f_tmp = $fields->{tempName};",
	"  my $f_bak = $fields->{backupName};",
	"  my $f_ph = $fields->{phase};",
	"  my $has_orig_key = exists($fields->{origDirId}) ? 1 : 0;",
	"  my $has_staged_key = exists($fields->{stagedFileId}) ? 1 : 0;",
	"  return undef if $has_orig_key != $has_staged_key;",
	"  my $f_orig = '';",
	"  my $f_staged = '';",
	"  if ($has_orig_key) {",
	"    $f_orig = $fields->{origDirId};",
	"    $f_staged = $fields->{stagedFileId};",
	"    return undef if $f_orig eq '' || $f_staged eq '';",
	"  }",
	"  my $f_atomic = $fields->{_atomic};",
	"  my $f_vault = exists($fields->{vaultName}) ? $fields->{vaultName} : '';",
	"  if (exists($fields->{vaultName})) {",
	"    return undef if $f_vault eq '' || $f_vault eq '.' || $f_vault eq '..' || index($f_vault, '/') >= 0 || index($f_vault, \"\\0\") >= 0 || index($f_vault, '.fht-vlt-' . $exp_tok) != 0 || substr($f_vault, -2) ne '.d';",
	"  }",
	"  return undef if $f_leaf eq '' || $f_leaf eq '.' || $f_leaf eq '..' || index($f_leaf, '/') >= 0 || index($f_leaf, \"\\0\") >= 0;",
	"  return undef if $f_tag ne $file_tag || !$auth_pairs_ref->{\"$f_tag/$f_leaf\"};",
	"  my $want_tmp = '.fht-safe-' . $exp_tok . '.tmp';",
	"  my $want_bak = '.fht-bak-' . $file_tag . '-' . $exp_tok . '.tmp';",
	"  return undef if $f_tok ne $exp_tok || $f_tmp ne $want_tmp;",
	"  return undef if $f_ph ne 'displacing' && $f_ph ne 'committed';",
	"  return undef if $f_bak ne $want_bak && !($f_ph eq 'committed' && ($f_bak eq $want_tmp || ($f_vault ne '' && $f_bak eq $f_vault)));",
	"  return [$f_leaf, $f_tag, $f_ph, $f_bak, $f_tmp, $f_orig, $f_staged, $f_atomic, $f_vault, $fst[0], $fst[1]];",
	"}",
].join("\n");

const DARWIN_PROMOTE_ONLY_SUB_PERL = [
	"sub json_escape_str {",
	"  my ($s) = @_;",
	"  $s = '' if !defined($s);",
	"  $s =~ s/\\\\/\\\\\\\\/g;",
	"  $s =~ s/\"/\\\\\"/g;",
	"  $s =~ s/([\\x00-\\x1f])/sprintf('\\\\u%04x', ord($1))/ge;",
	"  return $s;",
	"}",
	"sub write_tx_record {",
	"  my ($leaf, $leaf_tag, $token, $temp_name, $bak_name, $tx_name, $phase, $orig_id, $staged_id, $replace, $atomic_flag, $vault_name) = @_;",
	"  my $atomic_tail = (defined($atomic_flag) && $atomic_flag eq '1') ? ',\"atomic\":true' : ((defined($atomic_flag) && $atomic_flag eq '0') ? ',\"atomic\":false' : '');",
	"  my $vault_tail = (defined($vault_name) && $vault_name ne '') ? ',\"vaultName\":\"' . json_escape_str($vault_name) . '\"' : '';",
	"  my $json = '{\"v\":1,\"leaf\":\"' . json_escape_str($leaf) . '\",\"leafTag\":\"' . $leaf_tag . '\",\"token\":\"' . json_escape_str($token) . '\",\"tempName\":\"' . json_escape_str($temp_name) . '\",\"backupName\":\"' . json_escape_str($bak_name) . '\",\"phase\":\"' . $phase . '\",\"origDirId\":\"' . json_escape_str($orig_id) . '\",\"stagedFileId\":\"' . json_escape_str($staged_id) . '\"' . $atomic_tail . $vault_tail . '}' . \"\\n\";",
	"  my @candidates = $replace ? ('.fht-txu-' . $token . '-' . $$ . '-' . int(rand(1000000)) . '.tmp', '.fht-txu-' . $token . '-' . $$ . '-' . int(rand(1000000)) . '.tmp', $tx_name . '.upd') : ($tx_name);",
	"  my $fh;",
	"  my $stage;",
	"  my $open_err = '';",
	"  for my $cand (@candidates) {",
	"    my $old_umask = umask(0077);",
	"    my $opened = sysopen($fh, $cand, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);",
	"    my $oerr = $!;",
	"    umask($old_umask);",
	"    $! = $oerr;",
	"    if ($opened) {",
	"      chmod(0600, $fh);",
	"      $stage = $cand;",
	"      last;",
	"    }",
	"    if (!$replace && $!{EEXIST}) {",
	"      $open_err = \"EEXIST:$cand\\n\";",
	"    } elsif (!$replace && ($!{EACCES} || $!{EPERM})) {",
	"      $open_err = \"EACCES:$cand\\n\";",
	"    } else {",
	"      $open_err = \"$!\";",
	"    }",
	"    last unless $replace;",
	"  }",
	"  die($open_err || $!) if !defined($stage);",
	"  binmode($fh);",
	"  my $len = length($json);",
	"  my $off = 0;",
	"  while ($off < $len) {",
	"    my $w = syswrite($fh, $json, $len - $off, $off);",
	"    if (!defined($w)) { my $e = $!; close($fh); unlink($stage); die $e; }",
	"    $off += $w;",
	"  }",
	"  my @tx_st = stat($fh);",
	"  if (!@tx_st) { close($fh); unlink($stage); die \"IO_ERR:stat\\n\"; }",
	"  close($fh) or do { my $e = $!; unlink($stage); die $e; };",
	"  if ($replace) {",
	"    rename($stage, $tx_name) or do { my $e = $!; unlink($stage); die $e; };",
	"  }",
	"  return \"$tx_st[0]:$tx_st[1]\";",
	"}",
	"sub acquire_dest_lock {",
	"  my ($lock_name) = @_;",
	"  for my $attempt (0..12) {",
	"    my $lfh;",
	"    my $old_umask = umask(0077);",
	"    my $opened = sysopen($lfh, $lock_name, O_RDWR | O_CREAT | O_NOFOLLOW, 0600);",
	"    my $oerr = $!;",
	"    umask($old_umask);",
	"    $! = $oerr;",
	"    if (!$opened) {",
	"      die \"OUTSIDE:$lock_name\\n\" if $!{ELOOP};",
	"      die $!;",
	"    }",
	"    chmod(0600, $lfh);",
	"    my @fst = stat($lfh);",
	"    if (!@fst || !-f _) {",
	"      close($lfh);",
	"      die \"OUTSIDE:$lock_name\\n\";",
	"    }",
	"    if (!flock($lfh, LOCK_EX | LOCK_NB)) {",
	"      my $busy = ($!{EWOULDBLOCK} || $!{EAGAIN}) ? 1 : 0;",
	"      my $fe = $!;",
	"      close($lfh);",
	"      if ($busy) {",
	"        select(undef, undef, undef, 0.015);",
	"        next;",
	"      }",
	"      die $fe;",
	"    }",
	"    my @lst = lstat($lock_name);",
	"    if (!@lst || -l _ || !-f _ || $lst[0] != $fst[0] || $lst[1] != $fst[1]) {",
	"      flock($lfh, LOCK_UN);",
	"      close($lfh);",
	"      next;",
	"    }",
	"    return $lfh;",
	"  }",
	"  die \"EBUSY:$lock_name\\n\";",
	"}",
	"sub release_dest_lock {",
	"  my ($lfh, $lock_name) = @_;",
	"  return if !defined($lfh);",
	"  my @fst = stat($lfh);",
	"  my @lst = lstat($lock_name);",
	"  if (@fst && @lst && !-l _ && $lst[0] == $fst[0] && $lst[1] == $fst[1]) {",
	"    unlink($lock_name);",
	"  }",
	"  flock($lfh, LOCK_UN);",
	"  close($lfh);",
	"}",
	"sub renameat_fd {",
	"  my ($from_fd, $from_name, $to_fd, $to_name, $linux_exch_nr) = @_;",
	"  my $fz = $from_name . \"\\0\";",
	"  my $tz = $to_name . \"\\0\";",
	"  if ($^O eq 'darwin') {",
	"    return syscall(465, int($from_fd), $fz, int($to_fd), $tz) == 0 ? 1 : 0;",
	"  }",
	"  if ($^O eq 'linux' && defined($linux_exch_nr) && $linux_exch_nr ne '' && int($linux_exch_nr) > 0) {",
	"    return syscall(int($linux_exch_nr), int($from_fd), $fz, int($to_fd), $tz, 0) == 0 ? 1 : 0;",
	"  }",
	"  $! = ($^O eq 'darwin' ? 45 : 95);",
	"  return 0;",
	"}",
	"sub renameat_noreplace_fd {",
	"  my ($from_fd, $from_name, $to_fd, $to_name, $linux_exch_nr) = @_;",
	"  my $fz = $from_name . \"\\0\";",
	"  my $tz = $to_name . \"\\0\";",
	"  if ($^O eq 'darwin') {",
	"    return syscall(488, int($from_fd), $fz, int($to_fd), $tz, 4) == 0 ? 1 : 0;",
	"  }",
	"  if ($^O eq 'linux' && defined($linux_exch_nr) && $linux_exch_nr ne '' && int($linux_exch_nr) > 0) {",
	"    return syscall(int($linux_exch_nr), int($from_fd), $fz, int($to_fd), $tz, 1) == 0 ? 1 : 0;",
	"  }",
	"  $! = ($^O eq 'darwin' ? 45 : 95);",
	"  return 0;",
	"}",
	"sub renameat_swap_fd {",
	"  my ($from_fd, $from_name, $to_fd, $to_name, $linux_exch_nr) = @_;",
	"  my $fz = $from_name . \"\\0\";",
	"  my $tz = $to_name . \"\\0\";",
	"  if ($^O eq 'darwin') {",
	"    return syscall(488, int($from_fd), $fz, int($to_fd), $tz, 2) == 0 ? 1 : 0;",
	"  }",
	"  if ($^O eq 'linux' && defined($linux_exch_nr) && $linux_exch_nr ne '' && int($linux_exch_nr) > 0) {",
	"    return syscall(int($linux_exch_nr), int($from_fd), $fz, int($to_fd), $tz, 2) == 0 ? 1 : 0;",
	"  }",
	"  $! = ($^O eq 'darwin' ? 45 : 95);",
	"  return 0;",
	"}",
	"sub cleanup_empty_vault {",
	"  my ($dh, $vault_name, $v_dev, $v_ino) = @_;",
	"  chdir($dh);",
	"  my @cvst = lstat($vault_name);",
	"  if (@cvst && !-l _ && -d _ && $cvst[0] == $v_dev && $cvst[1] == $v_ino) {",
	"    rmdir($vault_name);",
	"  }",
	"}",
	"sub promote_vault_to_leaf {",
	"  my ($vdh, $vfd, $temp_name, $dfd, $leaf, $linux_exch_nr) = @_;",
	"  chmod(0700, $vdh) or return 0;",
	"  return renameat_fd($vfd, $temp_name, $dfd, $leaf, $linux_exch_nr);",
	"}",
	"sub open_exclusive_stage_vault {",
	"  my ($dh, $token) = @_;",
	"  my $rand_hex = '';",
	"  if (sysopen(my $urfh, '/dev/urandom', O_RDONLY)) {",
	"    my $rbuf = '';",
	"    my $rn = sysread($urfh, $rbuf, 16);",
	"    close($urfh);",
	"    if (defined($rn) && $rn == 16) {",
	"      $rand_hex = unpack('H*', $rbuf);",
	"    }",
	"  }",
	"  chdir($dh) or die $!;",
	"  my @cands = $rand_hex ne '' ? ('.fht-vlt-' . $token . '-' . $rand_hex . '.d', '.fht-vlt-' . $token . '.d') : ('.fht-vlt-' . $token . '-' . $$ . '.d', '.fht-vlt-' . $token . '.d');",
	"  for my $cand (@cands) {",
	"    my $old_umask = umask(0077);",
	"    my $mk_ok = mkdir($cand, 0700);",
	"    my $mk_err = $!;",
	"    umask($old_umask);",
	"    if (!$mk_ok) {",
	"      $! = $mk_err;",
	"      next if $!{EEXIST};",
	"      die $!;",
	"    }",
	"    my $vdh;",
	"    if (!sysopen($vdh, $cand, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"      my $oe = $!;",
	"      rmdir($cand);",
	"      die $oe;",
	"    }",
	"    if (!chmod(0700, $vdh)) {",
	"      my $ce = $!;",
	"      close($vdh);",
	"      rmdir($cand);",
	"      die $ce;",
	"    }",
	"    my @vst = stat($vdh);",
	"    if (!@vst || !-d _ || $vst[4] != $> || ($vst[2] & 0077) != 0) {",
	"      close($vdh);",
	"      rmdir($cand);",
	"      die \"OUTSIDE:$cand\\n\";",
	"    }",
	"    return ($cand, $vdh, fileno($vdh), $vst[0], $vst[1]);",
	"  }",
	"  die \"EEXIST:.fht-vlt-$token.d\\n\";",
	"}",
	"sub unwind_owned_vault_stage {",
	"  my ($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, $created_tx_id, $err) = @_;",
	"  if (defined($sfh)) { close($sfh); }",
	"  my $stage_left = 0;",
	"  if (defined($vdh)) {",
	"    chmod(0700, $vdh);",
	"    if (chdir($vdh)) {",
	"      my @vst = lstat($temp_name);",
	"      if (@vst) {",
	"        if (!-l _ && -f _ && (!defined($staged_id) || $staged_id eq '' || \"$vst[0]:$vst[1]\" eq $staged_id)) {",
	"          if (!unlink($temp_name) && !$!{ENOENT}) {",
	"            if (sysopen(my $wfh, $temp_name, O_RDONLY | O_NOFOLLOW)) {",
	"              my @wst = stat($wfh);",
	"              if (@wst && -f _ && $wst[0] == $vst[0] && $wst[1] == $vst[1]) { chmod(0600, $wfh); }",
	"              close($wfh);",
	"            }",
	"            unlink($temp_name);",
	"          }",
	"        }",
	"      }",
	"      my @rem = lstat($temp_name);",
	"      $stage_left = @rem ? 1 : 0;",
	"    } else {",
	"      $stage_left = 1;",
	"    }",
	"    chdir($dh);",
	"    close($vdh);",
	"  }",
	"  chdir($dh);",
	"  my $tx_left = 0;",
	"  if (defined($created_tx_id) && $created_tx_id ne '' && defined($tx_name) && $tx_name ne '') {",
	"    my @tcur = lstat($tx_name);",
	"    if (@tcur && !-l _ && -f _ && \"$tcur[0]:$tcur[1]\" eq $created_tx_id) {",
	"      if (!unlink($tx_name) && !$!{ENOENT}) {",
	"        if ($!{EACCES} || $!{EPERM}) {",
	"          if (sysopen(my $mfh, $tx_name, O_RDONLY | O_NOFOLLOW)) {",
	"            my @mfst = stat($mfh);",
	"            if (@mfst && -f _ && \"$mfst[0]:$mfst[1]\" eq $created_tx_id) { chmod(0600, $mfh); }",
	"            close($mfh);",
	"          }",
	"        }",
	"        unlink($tx_name);",
	"      }",
	"      my @trem = lstat($tx_name);",
	"      if (@trem && !-l _ && -f _ && \"$trem[0]:$trem[1]\" eq $created_tx_id) {",
	"        $tx_left = 1;",
	"      }",
	"    }",
	"  }",
	"  my @cvst = lstat($vault_name);",
	"  my $vault_left = 0;",
	"  if (@cvst && !-l _ && -d _ && $cvst[0] == $v_dev && $cvst[1] == $v_ino) {",
	"    if (!rmdir($vault_name) && !$!{ENOENT}) {",
	"      $vault_left = 1;",
	"    }",
	"  }",
	"  if ($stage_left || $vault_left || $tx_left) {",
	"    my $clean_orig = defined($err) ? \"$err\" : 'IO_ERR';",
	"    $clean_orig =~ s/[\\r\\n\\t]+/ /g;",
	"    $clean_orig =~ s/\\A\\s+|\\s+\\z//g;",
	"    my $sid = defined($staged_id) ? $staged_id : '';",
	"    my $out_vname = ($stage_left || $vault_left) ? $vault_name : '';",
	"    my $out_tx_name = $tx_left ? $tx_name : '';",
	"    my $out_tx_id = $tx_left ? $created_tx_id : '';",
	"    die \"VAULT_ABORT_CLEANUP_ERR\\t$out_vname\\t$v_dev\\t$v_ino\\t$temp_name\\t$sid\\t$out_tx_name\\t$out_tx_id\\t$clean_orig\\n\";",
	"  }",
	"  die $err;",
	"}",
	"sub promote_only {",
	"  my ($dh, $temp_name, $leaf, $bak_name, $tx_name, $leaf_tag, $token, $exp_staged_id, $linux_exch_nr, $final_mode_arg) = @_;",
	"  chdir($dh) or die $!;",
	"  my @pst = stat($dh) or die $!;",
	"  my $dfd = fileno($dh);",
	"  my $lock_name = '.fht-lock-' . $leaf_tag . '.lock';",
	"  my $lfh = acquire_dest_lock($lock_name);",
	"  my $atomic = 1;",
	"  my $displaced = '';",
	"  my $out_tx = '';",
	"  my $tx_meta_err = '';",
	"  my $final_tx_id = '';",
	"  my @dst;",
	"  eval {",
	"    my ($vault_name, $vdh, $vfd, $v_dev, $v_ino) = open_exclusive_stage_vault($dh, $token);",
	"    if (!renameat_fd($dfd, $temp_name, $vfd, $temp_name, $linux_exch_nr)) {",
	"      my $me = $!;",
	"      my $replaced = ($!{ENOENT} || $!{EISDIR} || $!{ENOTEMPTY} || $!{ENOTDIR}) ? 1 : 0;",
	"      my $denied = ($!{EACCES} || $!{EPERM}) ? 1 : 0;",
	"      close($vdh);",
	"      cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      die \"STAGE_REPLACED:$temp_name\\n\" if $replaced;",
	"      die \"EACCES:$temp_name\\n\" if $denied;",
	"      die $me;",
	"    }",
	"    if (!chmod(0500, $vdh)) {",
	"      my $ce = $!;",
	"      renameat_noreplace_fd($vfd, $temp_name, $dfd, $temp_name, $linux_exch_nr);",
	"      close($vdh);",
	"      cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      die $ce;",
	"    }",
	"    chdir($vdh) or do { my $ce = $!; chmod(0700, $vdh); renameat_noreplace_fd($vfd, $temp_name, $dfd, $temp_name, $linux_exch_nr); close($vdh); cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino); die $ce; };",
	"    my @tst = lstat($temp_name);",
	"    my $staged_id = @tst ? \"$tst[0]:$tst[1]\" : '';",
	"    if (!@tst || -l _ || !-f _ || (defined($exp_staged_id) && $exp_staged_id ne '' && $staged_id ne $exp_staged_id)) {",
	"      chmod(0700, $vdh);",
	"      renameat_noreplace_fd($vfd, $temp_name, $dfd, $temp_name, $linux_exch_nr);",
	"      close($vdh);",
	"      cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      die \"STAGE_REPLACED:$temp_name\\n\";",
	"    }",
	"    my $sfh;",
	"    if (!sysopen($sfh, $temp_name, O_RDONLY | O_NOFOLLOW)) {",
	"      my $soe = $!;",
	"      unwind_owned_vault_stage($dh, $vdh, undef, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', $soe);",
	"    }",
	"    my @sfst = stat($sfh);",
	"    if (!@sfst || !-f _ || \"$sfst[0]:$sfst[1]\" ne $staged_id || $sfst[3] != 1 || $tst[3] != 1) {",
	"      unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', \"STAGE_REPLACED:$temp_name\\n\");",
	"    }",
	"    if (defined($final_mode_arg) && $final_mode_arg ne '') {",
	"      my $fmode = int($final_mode_arg);",
	"      if (($sfst[2] & 07777) != ($fmode & 07777)) {",
	"        if (!chmod($fmode, $sfh)) {",
	"          my $ame = $!;",
	"          unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', \"ATTR_ERR:$ame\\n\");",
	"        }",
	"      }",
	"    }",
	"    chdir($dh) or do { my $ce = $!; unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', $ce); };",
	"    my @cur = lstat($leaf);",
	"    if (!@cur || -l _ || !-d _) {",
	"      if (!promote_vault_to_leaf($vdh, $vfd, $temp_name, $dfd, $leaf, $linux_exch_nr)) {",
	"        my $pe = $!;",
	"        unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', $pe);",
	"      }",
	"      close($sfh);",
	"      close($vdh);",
	"      cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      $atomic = 1;",
	"      return 1;",
	"    }",
	"    my $orig_id = \"$cur[0]:$cur[1]\";",
	"    if (lstat($bak_name)) {",
	"      unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', \"EEXIST:$bak_name\\n\");",
	"    }",
	"    my $created_tx_id = '';",
	"    my $tx_init_ok = eval {",
	"      $created_tx_id = write_tx_record($leaf, $leaf_tag, $token, $temp_name, $bak_name, $tx_name, 'displacing', $orig_id, $staged_id, 0, '', $vault_name);",
	"      1;",
	"    };",
	"    if (!$tx_init_ok) {",
	"      my $te = $@ || 'IO_ERR';",
	"      unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, '', $te);",
	"    }",
	"    $final_tx_id = $created_tx_id;",
	"    chmod(0700, $vdh) or do {",
	"      my $ce = $!;",
	"      unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, $created_tx_id, $ce);",
	"    };",
	"    my $swapped = 0;",
	"    if (renameat_swap_fd($vfd, $temp_name, $dfd, $leaf, $linux_exch_nr)) {",
	"      $swapped = 1;",
	"      $atomic = 1;",
	"    } elsif (!($!{ENOTSUP} || $!{EOPNOTSUPP} || $!{EINVAL} || $!{ENOSYS} || $!{EXDEV} || int($!) == 45 || int($!) == 95)) {",
	"      my $se = $!;",
	"      unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, $created_tx_id, $se);",
	"    }",
	"    if ($swapped) {",
	"      close($sfh);",
	"      my $kept_vault = '';",
	"      if (renameat_noreplace_fd($vfd, $temp_name, $dfd, $bak_name, $linux_exch_nr)) {",
	"        $displaced = $bak_name;",
	"        close($vdh);",
	"        cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      } elsif (renameat_noreplace_fd($vfd, $temp_name, $dfd, $temp_name, $linux_exch_nr)) {",
	"        $displaced = $temp_name;",
	"        close($vdh);",
	"        cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      } else {",
	"        close($vdh);",
	"        chdir($dh);",
	"        $displaced = $vault_name;",
	"        $kept_vault = $vault_name;",
	"      }",
	"      $out_tx = $tx_name;",
	"      my $upd_tx_id = '';",
	"      my $uok = eval { $upd_tx_id = write_tx_record($leaf, $leaf_tag, $token, $temp_name, $displaced, $tx_name, 'committed', $orig_id, $staged_id, 1, '1', $kept_vault); 1; };",
	"      if ($uok && $upd_tx_id ne '') { $final_tx_id = $upd_tx_id; }",
	"      if (!$uok) { $tx_meta_err = \"$@\" || 'tx_update_failed'; $tx_meta_err =~ s/[\\r\\n\\t]+/ /g; }",
	"    } else {",
	"      chmod(0500, $vdh);",
	"      chdir($dh) or do { my $ce = $!; unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, $created_tx_id, $ce); };",
	"      if (!rename($leaf, $bak_name)) {",
	"        my $e = $!;",
	"        unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, $created_tx_id, $e);",
	"      }",
	"      if (!promote_vault_to_leaf($vdh, $vfd, $temp_name, $dfd, $leaf, $linux_exch_nr)) {",
	"        my $ren_err = \"$!\";",
	"        if (!rename($bak_name, $leaf)) {",
	"          close($sfh);",
	"          close($vdh);",
	"          die \"RESTORE_ERR:$!\\n\";",
	"        }",
	"        unwind_owned_vault_stage($dh, $vdh, $sfh, $vault_name, $v_dev, $v_ino, $temp_name, $staged_id, $tx_name, $created_tx_id, \"$ren_err\\n\");",
	"      }",
	"      close($sfh);",
	"      close($vdh);",
	"      cleanup_empty_vault($dh, $vault_name, $v_dev, $v_ino);",
	"      $atomic = 0;",
	"      $displaced = $bak_name;",
	"      $out_tx = $tx_name;",
	"      my $upd_tx_id = '';",
	"      my $uok = eval { $upd_tx_id = write_tx_record($leaf, $leaf_tag, $token, $temp_name, $bak_name, $tx_name, 'committed', $orig_id, $staged_id, 1, '0', ''); 1; };",
	"      if ($uok && $upd_tx_id ne '') { $final_tx_id = $upd_tx_id; }",
	"      if (!$uok) { $tx_meta_err = \"$@\" || 'tx_update_failed'; $tx_meta_err =~ s/[\\r\\n\\t]+/ /g; }",
	"    }",
	"    @dst = ($cur[0], $cur[1]);",
	"    1;",
	"  } or do {",
	"    my $err = $@;",
	"    chdir($dh);",
	"    release_dest_lock($lfh, $lock_name);",
	"    die $err;",
	"  };",
	"  chdir($dh);",
	"  release_dest_lock($lfh, $lock_name);",
	"  my $d_dev = @dst ? $dst[0] : '';",
	"  my $d_ino = @dst ? $dst[1] : '';",
	"  my ($tx_dev, $tx_ino) = $final_tx_id ne '' ? split(/:/, $final_tx_id, 2) : ('', '');",
	"  $tx_dev = '' if !defined($tx_dev);",
	"  $tx_ino = '' if !defined($tx_ino);",
	"  print \"COMMITTED\\t$atomic\\t$pst[0]\\t$pst[1]\\t$displaced\\t$d_dev\\t$d_ino\\t$out_tx\\t$tx_meta_err\\t$tx_dev\\t$tx_ino\\n\";",
	"}",
].join("\n");

const DARWIN_SAFE_REMOVE_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	DARWIN_REMOVE_AT_SUB_PERL,
	"my ($slash_dev, $slash_ino, $root_count, @rest) = @ARGV;",
	"die \"OUTSIDE:args\\n\" if !defined($root_count) || $root_count < 0 || scalar(@rest) <= $root_count;",
	"my @root_segs = splice(@rest, 0, $root_count);",
	"my @parts = @rest;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	"for (my $i = 0; $i < $#parts; $i++) {",
	"  my $seg = $parts[$i];",
	"  die \"OUTSIDE:$seg\\n\" if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  my $next;",
	"  if (!sysopen($next, $seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    exit(0) if $!{ENOENT};",
	"    die \"OUTSIDE:$seg\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"    die $!;",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die $!;",
	"}",
	"my $leaf = $parts[$#parts];",
	"die \"OUTSIDE:$leaf\\n\" if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"remove_at($dh, $leaf, 0);",
	"close($dh);",
].join("\n");

const DARWIN_SAFE_WRITE_BODY_PERL = [
	"for (my $i = 0; $i < $#parts; $i++) {",
	"  my $seg = $parts[$i];",
	"  die \"OUTSIDE:$seg\\n\" if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  if ($create_parents eq '1') { mkdir($seg); }",
	"  my $next;",
	"  if (!sysopen($next, $seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    die \"OUTSIDE:$seg\\n\" if $!{ELOOP} || $!{ENOTDIR} || $!{ENOENT};",
	"    die $!;",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die $!;",
	"}",
	"my $leaf = $parts[$#parts];",
	"die \"OUTSIDE:$leaf\\n\" if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"my $mode = $mode_arg eq '' ? undef : int($mode_arg);",
	"if (!defined($mode)) {",
	"  my @init = lstat($leaf);",
	"  if (@init && -f _ && !-l _) { $mode = $init[2] & 0777; }",
	"}",
	"my $tfh;",
	"if (!sysopen($tfh, $temp_name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, defined($mode) ? (($mode & 07777) | 0600) : 0666)) {",
	"  die \"EEXIST:$temp_name\\n\" if $!{EEXIST};",
	"  die \"EACCES:$temp_name\\n\" if $!{EACCES} || $!{EPERM};",
	"  die $!;",
	"}",
	"binmode(STDIN);",
	"binmode($tfh);",
	"my @staged_st;",
	"eval {",
	"  while (1) {",
	"    my $n = sysread(STDIN, my $buf, 65536);",
	"    die $! if !defined($n);",
	"    last if $n == 0;",
	"    my $off = 0;",
	"    while ($off < $n) {",
	"      my $w = syswrite($tfh, $buf, $n - $off, $off);",
	"      die $! if !defined($w);",
	"      $off += $w;",
	"    }",
	"  }",
	"  @staged_st = stat($tfh);",
	"  die \"IO_ERR:stat\\n\" if !@staged_st;",
	"  if (defined($mode)) {",
	"    chmod($mode, $tfh) or die \"ATTR_ERR:$!\\n\";",
	"    if (($mode & 0400) == 0) { chmod(($mode & 07777) | 0400, $tfh) or die \"ATTR_ERR:$!\\n\"; }",
	"  } elsif (($staged_st[2] & 0400) == 0) {",
	"    $mode = $staged_st[2] & 0777;",
	"    chmod($mode | 0400, $tfh) or die \"ATTR_ERR:$!\\n\";",
	"  }",
	"  1;",
	"} or do {",
	"  my $err = $@;",
	"  if (defined($rcpt_fh)) { close($rcpt_fh); }",
	"  close($tfh);",
	"  chdir($dh);",
	"  unlink($temp_name);",
	"  die $err;",
	"};",
	"my $exp_staged_id = \"$staged_st[0]:$staged_st[1]\";",
	"my $rcpt_payload = \"$exp_staged_id\\n\";",
	"my $rcpt_off = 0;",
	"my $rcpt_len = length($rcpt_payload);",
	"my $rcpt_err = '';",
	"while ($rcpt_off < $rcpt_len) {",
	"  my $rw = syswrite($rcpt_fh, $rcpt_payload, $rcpt_len - $rcpt_off, $rcpt_off);",
	"  if (!defined($rw) || $rw <= 0) {",
	"    $rcpt_err = \"$!\";",
	"    last;",
	"  }",
	"  $rcpt_off += $rw;",
	"}",
	"close($rcpt_fh) or ($rcpt_err ||= \"$!\");",
	"undef $rcpt_fh;",
	"if ($rcpt_err ne '' || $rcpt_off != $rcpt_len) {",
	"  close($tfh);",
	"  chdir($dh);",
	"  unlink($temp_name);",
	"  close($dh);",
	"  die \"IO_ERR:receipt_write:$rcpt_err\\n\";",
	"}",
	"my $eff_mode_arg = defined($mode) ? \"$mode\" : '';",
	"eval {",
	"  promote_only($dh, $temp_name, $leaf, $bak_name, $tx_name, $leaf_tag, $token, $exp_staged_id, $linux_exch_nr, $eff_mode_arg);",
	"  close($tfh);",
	"  1;",
	"} or do {",
	"  my $err = $@;",
	"  close($tfh);",
	"  chdir($dh);",
	"  my @tx_chk = lstat($tx_name);",
	"  if (!(@tx_chk && !-l _ && -f _)) {",
	"    my @cur_tst = lstat($temp_name);",
	"    if (@staged_st && @cur_tst && !-l _ && -f _ && $cur_tst[0] == $staged_st[0] && $cur_tst[1] == $staged_st[1]) {",
	"      unlink($temp_name);",
	"    }",
	"  }",
	"  die $err;",
	"};",
	"close($dh);",
].join("\n");

const DARWIN_SAFE_WRITE_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_WRONLY O_RDWR O_CREAT O_EXCL O_DIRECTORY O_NOFOLLOW :flock);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	DARWIN_PROMOTE_ONLY_SUB_PERL,
	"my ($slash_dev, $slash_ino, $exp_rcpt_id, $mode_arg, $temp_name, $bak_name, $tx_name, $leaf_tag, $token, $create_parents, $linux_exch_nr, $root_count, @rest) = @ARGV;",
	"die \"OUTSIDE:args\\n\" if !defined($exp_rcpt_id) || $exp_rcpt_id !~ /\\A\\d+:\\d+\\z/ || !defined($root_count) || $root_count < 0 || scalar(@rest) <= $root_count;",
	"open(my $rcpt_fh, '>&=', 4) or die \"IO_ERR:receipt:$!\\n\";",
	"binmode($rcpt_fh);",
	"my @rcpt_st = stat($rcpt_fh);",
	"if (!@rcpt_st || (($rcpt_st[2] & 0170000) != 0100000) || \"$rcpt_st[0]:$rcpt_st[1]\" ne $exp_rcpt_id) {",
	"  close($rcpt_fh);",
	"  die \"IO_ERR:receipt:mismatch\\n\";",
	"}",
	"my @root_segs = splice(@rest, 0, $root_count);",
	"my @parts = @rest;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	DARWIN_SAFE_WRITE_BODY_PERL,
].join("\n");

const DARWIN_STAGE_TEMP_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use POSIX ();",
	"use Fcntl qw(O_RDONLY O_WRONLY O_CREAT O_EXCL O_DIRECTORY O_NOFOLLOW);",
	DARWIN_OPEN_INHERITED_ROOT_PERL,
	"my ($exp_dev, $exp_ino, $mode_arg, $temp_name, $leaf, $owner_pid, $tx_name) = @ARGV;",
	"die \"OUTSIDE:$leaf\\n\" if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"my $dh = open_anchored_root($exp_dev, $exp_ino);",
	"my $mode = $mode_arg eq '' ? undef : int($mode_arg);",
	"if (!defined($mode)) {",
	"  my @init = lstat($leaf);",
	"  if (@init && -f _ && !-l _) { $mode = $init[2] & 0777; }",
	"}",
	"my $tfh;",
	"if (!sysopen($tfh, $temp_name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, defined($mode) ? (($mode & 07777) | 0600) : 0666)) {",
	"  die \"EEXIST:$temp_name\\n\" if $!{EEXIST};",
	"  die \"EACCES:$temp_name\\n\" if $!{EACCES} || $!{EPERM};",
	"  die $!;",
	"}",
	"binmode(STDIN);",
	"binmode($tfh);",
	"my @tst;",
	"my $kpid = 0;",
	"eval {",
	"  while (1) {",
	"    my $n = sysread(STDIN, my $buf, 65536);",
	"    die $! if !defined($n);",
	"    last if $n == 0;",
	"    my $off = 0;",
	"    while ($off < $n) {",
	"      my $w = syswrite($tfh, $buf, $n - $off, $off);",
	"      die $! if !defined($w);",
	"      $off += $w;",
	"    }",
	"  }",
	"  @tst = stat($tfh);",
	"  die \"IO_ERR:stat\\n\" if !@tst;",
	"  if (defined($mode)) {",
	"    chmod($mode, $tfh) or die \"ATTR_ERR:$!\\n\";",
	"    if (($mode & 0400) == 0) { chmod(($mode & 07777) | 0400, $tfh) or die \"ATTR_ERR:$!\\n\"; }",
	"  } elsif (($tst[2] & 0400) == 0) {",
	"    $mode = $tst[2] & 0777;",
	"    chmod($mode | 0400, $tfh) or die \"ATTR_ERR:$!\\n\";",
	"  }",
	"  if (defined($owner_pid) && $owner_pid =~ /\\A\\d+\\z/ && int($owner_pid) > 0) {",
	"    my $s_dev = $tst[0];",
	"    my $s_ino = $tst[1];",
	"    pipe(my $kr, my $kw) or die \"IO_ERR:pipe:$!\\n\";",
	"    $SIG{TERM} = sub {",
	"      if ($kpid > 0) { kill('KILL', $kpid); }",
	"      close($tfh);",
	"      chdir($dh);",
	"      unlink($temp_name);",
	"      POSIX::_exit(143);",
	"    };",
	"    my $pid = fork();",
	"    if (!defined($pid)) { $SIG{TERM} = 'DEFAULT'; close($kr); close($kw); die \"IO_ERR:fork:$!\\n\"; }",
	"    if ($pid == 0) {",
	"      $SIG{INT} = 'IGNORE';",
	"      $SIG{HUP} = 'IGNORE';",
	"      $SIG{PIPE} = 'IGNORE';",
	"      $SIG{TERM} = sub { close($tfh); close($dh); POSIX::_exit(0); };",
	"      close($kr);",
	"      open(STDIN, '<', '/dev/null');",
	"      open(STDOUT, '>', '/dev/null');",
	"      open(STDERR, '>', '/dev/null');",
	"      chdir('/');",
	"      syswrite($kw, '1', 1);",
	"      close($kw);",
	"      my $opid = int($owner_pid);",
	"      while (kill(0, $opid)) {",
	"        select(undef, undef, undef, 0.005);",
	"      }",
	"      if (chdir($dh)) {",
	"        my @pst = stat($dh);",
	"        if (@pst && -d _ && $pst[0] == $exp_dev && $pst[1] == $exp_ino) {",
	"          my @tx_st = (defined($tx_name) && $tx_name ne '') ? lstat($tx_name) : ();",
	"          if (!(@tx_st && !-l _ && -f _)) {",
	"            my @cur = lstat($temp_name);",
	"            if (@cur && !-l _ && -f _ && $cur[0] == $s_dev && $cur[1] == $s_ino) {",
	"              if (!unlink($temp_name) && ($!{EACCES} || $!{EPERM})) {",
	"                chmod(0600, $tfh);",
	"                unlink($temp_name);",
	"              }",
	"            }",
	"          }",
	"        }",
	"      }",
	"      close($tfh);",
	"      close($dh);",
	"      POSIX::_exit(0);",
	"    }",
	"    $kpid = $pid;",
	"    close($kw);",
	"    my $ack = '';",
	"    my $rn = sysread($kr, $ack, 1);",
	"    close($kr);",
	"    if (!defined($rn) || $rn != 1) {",
	"      kill('KILL', $pid);",
	"      waitpid($pid, 0);",
	"      $kpid = 0;",
	"      die \"IO_ERR:pin_ack\\n\";",
	"    }",
	"  }",
	"  close($tfh) or die $!;",
	"  1;",
	"} or do {",
	"  my $err = $@;",
	"  if ($kpid > 0) { kill('KILL', $kpid); waitpid($kpid, 0); }",
	"  close($tfh);",
	"  chdir($dh);",
	"  unlink($temp_name);",
	"  die $err;",
	"};",
	"my $t_dev = @tst ? $tst[0] : '';",
	"my $t_ino = @tst ? $tst[1] : '';",
	"my $out_mode = defined($mode) ? \"$mode\" : '';",
	"print \"STAGED\\t$t_dev\\t$t_ino\\t$out_mode\\t$kpid\\n\";",
	"close($dh);",
].join("\n");

const LINUX_WATCH_STAGE_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use POSIX ();",
	"my ($exp_dev, $exp_ino, $s_dev, $s_ino, $temp_name, $tx_name, $owner_pid) = @ARGV;",
	"open(my $dh, '<&=', 3) or die \"IO_ERR:dh\\n\";",
	"open(my $tfh, '<&=', 4) or do { close($dh); die \"IO_ERR:tfh\\n\"; };",
	"my @pst0 = stat($dh);",
	"my $dh_ok = (@pst0 && (($pst0[2] & 0170000) == 0040000) && $pst0[0] == $exp_dev && $pst0[1] == $exp_ino) ? 1 : 0;",
	"my @tst0 = stat($tfh);",
	"my $tfh_ok = (@tst0 && (($tst0[2] & 0170000) == 0100000) && $tst0[0] == $s_dev && $tst0[1] == $s_ino) ? 1 : 0;",
	"if (!$dh_ok || !$tfh_ok) {",
	"  close($tfh);",
	"  close($dh);",
	"  die \"IO_ERR:verify\\n\";",
	"}",
	"pipe(my $kr, my $kw) or do { my $pe = $!; close($tfh); close($dh); die \"IO_ERR:pipe:$pe\\n\"; };",
	"my $pid = fork();",
	"if (!defined($pid)) { close($kr); close($kw); close($tfh); close($dh); die \"IO_ERR:fork:$!\\n\"; }",
	"if ($pid == 0) {",
	"  $SIG{INT} = 'IGNORE';",
	"  $SIG{HUP} = 'IGNORE';",
	"  $SIG{PIPE} = 'IGNORE';",
	"  $SIG{TERM} = sub { close($tfh); close($dh); POSIX::_exit(0); };",
	"  close($kr);",
	"  open(STDIN, '<', '/dev/null');",
	"  open(STDOUT, '>', '/dev/null');",
	"  open(STDERR, '>', '/dev/null');",
	"  chdir('/');",
	"  syswrite($kw, '1', 1);",
	"  close($kw);",
	"  my $opid = int($owner_pid);",
	"  while (kill(0, $opid)) {",
	"    select(undef, undef, undef, 0.005);",
	"  }",
	"  if (chdir($dh)) {",
	"    my @pst = stat($dh);",
	"    if (@pst && (($pst[2] & 0170000) == 0040000) && $pst[0] == $exp_dev && $pst[1] == $exp_ino) {",
	"      my @tx_st = (defined($tx_name) && $tx_name ne '') ? lstat($tx_name) : ();",
	"      if (!(@tx_st && (($tx_st[2] & 0170000) == 0100000))) {",
	"        my @cur = lstat($temp_name);",
	"        if (@cur && (($cur[2] & 0170000) == 0100000) && $cur[0] == $s_dev && $cur[1] == $s_ino) {",
	"          if (!unlink($temp_name) && ($!{EACCES} || $!{EPERM})) {",
	"            chmod(0600, $tfh);",
	"            unlink($temp_name);",
	"          }",
	"        }",
	"      }",
	"    }",
	"  }",
	"  close($tfh);",
	"  close($dh);",
	"  POSIX::_exit(0);",
	"}",
	"close($kw);",
	"my $ack = '';",
	"my $rn = sysread($kr, $ack, 1);",
	"close($kr);",
	"close($tfh);",
	"close($dh);",
	"if (!defined($rn) || $rn != 1) {",
	"  kill('KILL', $pid);",
	"  waitpid($pid, 0);",
	"  die \"IO_ERR:pin_ack\\n\";",
	"}",
	"print \"WATCHING\\t$pid\\n\";",
].join("\n");

const DARWIN_COMMIT_TEMP_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_WRONLY O_RDWR O_CREAT O_EXCL O_DIRECTORY O_NOFOLLOW :flock);",
	DARWIN_OPEN_INHERITED_ROOT_PERL,
	DARWIN_PROMOTE_ONLY_SUB_PERL,
	"my ($exp_dev, $exp_ino, $temp_name, $leaf, $bak_name, $tx_name, $leaf_tag, $token, $exp_staged_id, $linux_exch_nr, $final_mode_arg) = @ARGV;",
	"die \"OUTSIDE:$leaf\\n\" if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"my $dh = open_anchored_root($exp_dev, $exp_ino);",
	"promote_only($dh, $temp_name, $leaf, $bak_name, $tx_name, $leaf_tag, $token, $exp_staged_id, $linux_exch_nr, $final_mode_arg);",
	"close($dh);",
].join("\n");

const DARWIN_CLEANUP_DISPLACED_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	DARWIN_OPEN_INHERITED_ROOT_PERL,
	DARWIN_REMOVE_AT_SUB_PERL,
	"my ($exp_dev, $exp_ino, $displaced, $exp_entry_dev, $exp_entry_ino, $tx_name, $require_present, $exp_tx_dev, $exp_tx_ino) = @ARGV;",
	"die 'OUTSIDE:displaced' if !defined($displaced) || $displaced eq '' || index($displaced, '/') >= 0;",
	"open(my $raw_dh, '<&=', 3) or die \"PARENT_NOT_LOCATED:$displaced\\n\";",
	"my @rst = stat($raw_dh);",
	"if (!@rst || !-d _ || ($exp_dev ne '' && $exp_ino ne '' && ($rst[0] != $exp_dev || $rst[1] != $exp_ino))) {",
	"  close($raw_dh);",
	"  die \"PARENT_NOT_LOCATED:$displaced\\n\";",
	"}",
	"chdir($raw_dh) or do { close($raw_dh); die $!; };",
	"my $dh = $raw_dh;",
	"my $has_tx = (defined($tx_name) && $tx_name ne '' && index($tx_name, '/') < 0) ? 1 : 0;",
	"eval { remove_displaced_at($dh, $displaced, $exp_entry_dev, $exp_entry_ino); 1; } or do {",
	"  my $re = $@;",
	"  close($dh);",
	"  die $re;",
	"};",
	"chdir($dh) or die $!;",
	"if ($has_tx) {",
	"  my @tst2 = lstat($tx_name);",
	"  if (@tst2 && !-l _ && -f _) {",
	"    my $tx_id_ok = (!defined($exp_tx_dev) || $exp_tx_dev eq '' || !defined($exp_tx_ino) || $exp_tx_ino eq '' || ($tst2[0] == $exp_tx_dev && $tst2[1] == $exp_tx_ino)) ? 1 : 0;",
	"    if ($tx_id_ok && !unlink($tx_name) && !$!{ENOENT}) {",
	"      my $uerr = $!;",
	"      close($dh);",
	"      die \"TX_UNLINK_ERR:$uerr\\n\";",
	"    }",
	"  }",
	"}",
	"close($dh);",
].join("\n");

const DARWIN_CLEANUP_DISPLACED_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	DARWIN_REMOVE_AT_SUB_PERL,
	"my ($slash_dev, $slash_ino, $exp_dev, $exp_ino, $displaced, $exp_entry_dev, $exp_entry_ino, $tx_name, $require_present, $exp_tx_dev, $exp_tx_ino, $root_count, @rest) = @ARGV;",
	"die 'OUTSIDE:displaced' if !defined($displaced) || $displaced eq '' || index($displaced, '/') >= 0;",
	"die 'OUTSIDE:args' if !defined($root_count) || $root_count < 0 || scalar(@rest) < $root_count;",
	"my @root_segs = splice(@rest, 0, $root_count);",
	"my @parent_parts = @rest;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	"for my $seg (@parent_parts) {",
	"  die \"OUTSIDE:$seg\\n\" if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  my $next;",
	"  if (!sysopen($next, $seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    close($dh);",
	"    die \"PARENT_NOT_LOCATED:$displaced\\n\" if $!{ENOENT};",
	"    die \"OUTSIDE:$seg\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"    die $!;",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die $!;",
	"}",
	"my @pst = stat($dh) or die $!;",
	"if ($exp_dev ne '' && $exp_ino ne '' && ($pst[0] != $exp_dev || $pst[1] != $exp_ino)) {",
	"  close($dh);",
	"  die \"PARENT_NOT_LOCATED:$displaced\\n\";",
	"}",
	"my $has_tx = (defined($tx_name) && $tx_name ne '' && index($tx_name, '/') < 0) ? 1 : 0;",
	"eval { remove_displaced_at($dh, $displaced, $exp_entry_dev, $exp_entry_ino); 1; } or do {",
	"  my $re = $@;",
	"  close($dh);",
	"  die $re;",
	"};",
	"chdir($dh) or die $!;",
	"if ($has_tx) {",
	"  my @tst2 = lstat($tx_name);",
	"  if (@tst2 && !-l _ && -f _) {",
	"    my $tx_id_ok = (!defined($exp_tx_dev) || $exp_tx_dev eq '' || !defined($exp_tx_ino) || $exp_tx_ino eq '' || ($tst2[0] == $exp_tx_dev && $tst2[1] == $exp_tx_ino)) ? 1 : 0;",
	"    if ($tx_id_ok && !unlink($tx_name) && !$!{ENOENT}) {",
	"      my $uerr = $!;",
	"      close($dh);",
	"      die \"TX_UNLINK_ERR:$uerr\\n\";",
	"    }",
	"  }",
	"}",
	"close($dh);",
].join("\n");

const DARWIN_CLEANUP_MARKER_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	"my ($exp_dev, $exp_ino, $marker_name, $exp_entry_dev, $exp_entry_ino, $require_present) = @ARGV;",
	"die 'OUTSIDE:marker' if !defined($marker_name) || $marker_name eq '' || index($marker_name, '/') >= 0;",
	"open(my $dh, '<&=', 3) or die \"PARENT_NOT_LOCATED:$marker_name\\n\";",
	"my @rst = stat($dh);",
	"if (!@rst || !-d _ || ($exp_dev ne '' && $exp_ino ne '' && ($rst[0] != $exp_dev || $rst[1] != $exp_ino))) {",
	"  close($dh);",
	"  die \"PARENT_NOT_LOCATED:$marker_name\\n\";",
	"}",
	"chdir($dh) or do { close($dh); die $!; };",
	"my @mst = lstat($marker_name);",
	"if (!@mst) {",
	"  if (defined($require_present) && $require_present eq '1') { close($dh); die \"ENTRY_NOT_LOCATED:$marker_name\\n\"; }",
	"  close($dh);",
	"  exit 0;",
	"}",
	"if (-l _ || !-f _) {",
	"  close($dh);",
	"  die \"ENTRY_REPLACED:$marker_name\\n\";",
	"}",
	"if (defined($exp_entry_dev) && $exp_entry_dev ne '' && defined($exp_entry_ino) && $exp_entry_ino ne '') {",
	"  if ($mst[0] != $exp_entry_dev || $mst[1] != $exp_entry_ino) {",
	"    close($dh);",
	"    die \"ENTRY_REPLACED:$marker_name\\n\";",
	"  }",
	"}",
	"if (!unlink($marker_name) && !$!{ENOENT}) {",
	"  if ($!{EACCES} || $!{EPERM}) {",
	"    if (sysopen(my $mfh, $marker_name, O_RDONLY | O_NOFOLLOW)) {",
	"      my @fst = stat($mfh);",
	"      if (@fst && -f _ && $fst[0] == $mst[0] && $fst[1] == $mst[1]) { chmod(0600, $mfh); }",
	"      close($mfh);",
	"    }",
	"  }",
	"  unlink($marker_name) or ($!{ENOENT} ? 1 : do { my $e = $!; close($dh); die $e; });",
	"}",
	"close($dh);",
].join("\n");

const DARWIN_CLEANUP_MARKER_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	"my ($slash_dev, $slash_ino, $exp_dev, $exp_ino, $marker_name, $exp_entry_dev, $exp_entry_ino, $require_present, $root_count, @rest) = @ARGV;",
	"die 'OUTSIDE:marker' if !defined($marker_name) || $marker_name eq '' || index($marker_name, '/') >= 0;",
	"die 'OUTSIDE:args' if !defined($root_count) || $root_count < 0 || scalar(@rest) < $root_count;",
	"my @root_segs = splice(@rest, 0, $root_count);",
	"my @parent_parts = @rest;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	"for my $seg (@parent_parts) {",
	"  die \"OUTSIDE:$seg\\n\" if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  my $next;",
	"  if (!sysopen($next, $seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    close($dh);",
	"    die \"PARENT_NOT_LOCATED:$marker_name\\n\" if $!{ENOENT};",
	"    die \"OUTSIDE:$seg\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"    die $!;",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die $!;",
	"}",
	"my @pst = stat($dh) or die $!;",
	"if ($exp_dev ne '' && $exp_ino ne '' && ($pst[0] != $exp_dev || $pst[1] != $exp_ino)) {",
	"  close($dh);",
	"  die \"PARENT_NOT_LOCATED:$marker_name\\n\";",
	"}",
	"my @mst = lstat($marker_name);",
	"if (!@mst) {",
	"  if (defined($require_present) && $require_present eq '1') { close($dh); die \"ENTRY_NOT_LOCATED:$marker_name\\n\"; }",
	"  close($dh);",
	"  exit 0;",
	"}",
	"if (-l _ || !-f _) {",
	"  close($dh);",
	"  die \"ENTRY_REPLACED:$marker_name\\n\";",
	"}",
	"if (defined($exp_entry_dev) && $exp_entry_dev ne '' && defined($exp_entry_ino) && $exp_entry_ino ne '') {",
	"  if ($mst[0] != $exp_entry_dev || $mst[1] != $exp_entry_ino) {",
	"    close($dh);",
	"    die \"ENTRY_REPLACED:$marker_name\\n\";",
	"  }",
	"}",
	"if (!unlink($marker_name) && !$!{ENOENT}) {",
	"  if ($!{EACCES} || $!{EPERM}) {",
	"    if (sysopen(my $mfh, $marker_name, O_RDONLY | O_NOFOLLOW)) {",
	"      my @fst = stat($mfh);",
	"      if (@fst && -f _ && $fst[0] == $mst[0] && $fst[1] == $mst[1]) { chmod(0600, $mfh); }",
	"      close($mfh);",
	"    }",
	"  }",
	"  unlink($marker_name) or ($!{ENOENT} ? 1 : do { my $e = $!; close($dh); die $e; });",
	"}",
	"close($dh);",
].join("\n");

const DARWIN_CLEANUP_VAULT_STAGE_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	"my ($exp_dev, $exp_ino, $vault_name, $exp_v_dev, $exp_v_ino, $temp_name, $exp_t_dev, $exp_t_ino, $require_present) = @ARGV;",
	"die 'OUTSIDE:vault' if !defined($vault_name) || $vault_name eq '' || index($vault_name, '/') >= 0;",
	"die 'OUTSIDE:temp' if !defined($temp_name) || $temp_name eq '' || index($temp_name, '/') >= 0;",
	"open(my $dh, '<&=', 3) or die \"PARENT_NOT_LOCATED:$vault_name\\n\";",
	"my @rst = stat($dh);",
	"if (!@rst || !-d _ || ($exp_dev ne '' && $exp_ino ne '' && ($rst[0] != $exp_dev || $rst[1] != $exp_ino))) {",
	"  close($dh);",
	"  die \"PARENT_NOT_LOCATED:$vault_name\\n\";",
	"}",
	"chdir($dh) or do { close($dh); die $!; };",
	"my @vst = lstat($vault_name);",
	"if (!@vst) {",
	"  if (defined($require_present) && $require_present eq '1') { close($dh); die \"ENTRY_NOT_LOCATED:$vault_name\\n\"; }",
	"  close($dh);",
	"  exit 0;",
	"}",
	"if (-l _ || !-d _ || ($exp_v_dev ne '' && $exp_v_ino ne '' && ($vst[0] != $exp_v_dev || $vst[1] != $exp_v_ino))) {",
	"  close($dh);",
	"  die \"ENTRY_REPLACED:$vault_name\\n\";",
	"}",
	"my $vdh;",
	"if (!sysopen($vdh, $vault_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"  my $oe = $!;",
	"  close($dh);",
	"  die \"ENTRY_NOT_LOCATED:$vault_name\\n\" if $!{ENOENT};",
	"  die \"ENTRY_REPLACED:$vault_name\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"  die $oe;",
	"}",
	"my @ovst = stat($vdh);",
	"if (!@ovst || !-d _ || $ovst[0] != $vst[0] || $ovst[1] != $vst[1]) {",
	"  close($vdh);",
	"  close($dh);",
	"  die \"ENTRY_REPLACED:$vault_name\\n\";",
	"}",
	"chmod(0700, $vdh);",
	"chdir($vdh) or do { my $ce = $!; close($vdh); close($dh); die $ce; };",
	"my @tst = lstat($temp_name);",
	"if (@tst) {",
	"  if (-l _ || !-f _ || ($exp_t_dev ne '' && $exp_t_ino ne '' && ($tst[0] != $exp_t_dev || $tst[1] != $exp_t_ino))) {",
	"    chdir($dh);",
	"    close($vdh);",
	"    close($dh);",
	"    die \"ENTRY_REPLACED:$temp_name\\n\";",
	"  }",
	"  if (!unlink($temp_name) && !$!{ENOENT}) {",
	"    if (sysopen(my $tfh, $temp_name, O_RDONLY | O_NOFOLLOW)) {",
	"      my @tfst = stat($tfh);",
	"      if (@tfst && -f _ && $tfst[0] == $tst[0] && $tfst[1] == $tst[1]) { chmod(0600, $tfh); }",
	"      close($tfh);",
	"    }",
	"    unlink($temp_name) or ($!{ENOENT} ? 1 : do { my $ue = $!; chdir($dh); close($vdh); close($dh); die $ue; });",
	"  }",
	"}",
	"chdir($dh) or do { my $ce = $!; close($vdh); close($dh); die $ce; };",
	"close($vdh);",
	"rmdir($vault_name) or ($!{ENOENT} ? 1 : do { my $re = $!; close($dh); die $re; });",
	"close($dh);",
].join("\n");

const DARWIN_CLEANUP_TEMP_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);",
	"my ($exp_dev, $exp_ino, $temp_name, $exp_entry_dev, $exp_entry_ino, $require_present, $preserve_if_tx) = @ARGV;",
	"die 'OUTSIDE:temp' if !defined($temp_name) || $temp_name eq '' || index($temp_name, '/') >= 0;",
	"open(my $dh, '<&=', 3) or die \"PARENT_NOT_LOCATED:$temp_name\\n\";",
	"my @rst = stat($dh);",
	"if (!@rst || !-d _ || ($exp_dev ne '' && $exp_ino ne '' && ($rst[0] != $exp_dev || $rst[1] != $exp_ino))) {",
	"  close($dh);",
	"  die \"PARENT_NOT_LOCATED:$temp_name\\n\";",
	"}",
	"chdir($dh) or do { close($dh); die $!; };",
	"if (defined($preserve_if_tx) && $preserve_if_tx ne '' && index($preserve_if_tx, '/') < 0) {",
	"  my @ptx = lstat($preserve_if_tx);",
	"  if (@ptx && !-l _ && -f _) {",
	"    close($dh);",
	"    exit 0;",
	"  }",
	"}",
	"my @st = lstat($temp_name);",
	"if (!@st) {",
	"  if (defined($require_present) && $require_present eq '1') { close($dh); die \"ENTRY_NOT_LOCATED:$temp_name\\n\"; }",
	"  close($dh);",
	"  exit 0;",
	"}",
	"if (defined($exp_entry_dev) && $exp_entry_dev ne '' && defined($exp_entry_ino) && $exp_entry_ino ne '') {",
	"  if ($st[0] != $exp_entry_dev || $st[1] != $exp_entry_ino) {",
	"    close($dh);",
	"    exit 0 if !defined($require_present) || $require_present ne '1';",
	"    die \"ENTRY_REPLACED:$temp_name\\n\";",
	"  }",
	"}",
	"unlink($temp_name) or ($!{ENOENT} && (!defined($require_present) || $require_present ne '1') ? exit 0 : die $!);",
	"close($dh);",
].join("\n");

const DARWIN_CHECK_TX_COMMITTED_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW O_NONBLOCK);",
	DARWIN_OPEN_INHERITED_ROOT_PERL,
	DARWIN_VALIDATE_TX_SUB_PERL,
	"my ($exp_dev, $exp_ino, $tx_name, $leaf, $leaf_tag, $token, $exp_staged_id) = @ARGV;",
	"my $dh = open_anchored_root($exp_dev, $exp_ino);",
	"my %auth = (\"$leaf_tag/$leaf\" => 1);",
	"my $rec = read_and_validate_tx_record($tx_name, \\%auth, $leaf_tag, $token);",
	"if (!defined($rec)) {",
	"  if (defined($exp_staged_id) && $exp_staged_id ne '') {",
	"    my @lst = lstat($leaf);",
	"    my $want_tmp = '.fht-safe-' . $token . '.tmp';",
	"    if (@lst && !-l _ && -f _ && \"$lst[0]:$lst[1]\" eq $exp_staged_id && !lstat($want_tmp)) {",
	"      print \"RECONCILED\\t1\\t\\t\\t\\t\\t\\n\";",
	"      close($dh);",
	"      exit 0;",
	"    }",
	"  }",
	"  close($dh);",
	"  exit 1;",
	"}",
	"my ($f_leaf, $f_tag, $f_ph, $f_bak, $f_tmp, $f_orig, $f_staged, $f_atomic, $f_vault, $tx_dev, $tx_ino) = @$rec;",
	"my $committed = 0;",
	"my $atomic = 0;",
	"my $displaced = $f_bak;",
	"if ($f_ph eq 'committed') {",
	"  $committed = 1;",
	"  $atomic = ($f_atomic eq '1') ? 1 : 0;",
	"  $displaced = $f_bak;",
	"} elsif ($f_ph eq 'displacing') {",
	"  my @lst = lstat($leaf);",
	"  my @tst = lstat($f_tmp);",
	"  my $tid_in_vault = 0;",
	"  if (!@tst && $f_vault ne '' && sysopen(my $vdh, $f_vault, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    chdir($vdh);",
	"    @tst = lstat($f_tmp);",
	"    $tid_in_vault = @tst ? 1 : 0;",
	"    chdir($dh);",
	"    close($vdh);",
	"  }",
	"  my @bst = lstat($f_bak);",
	"  my $lid = @lst ? \"$lst[0]:$lst[1]\" : '';",
	"  my $tid = @tst ? \"$tst[0]:$tst[1]\" : '';",
	"  if ($f_staged ne '' && $lid ne '' && $lid eq $f_staged && !@tst) {",
	"    $committed = 1;",
	"    $atomic = 0;",
	"    $displaced = $f_bak;",
	"  } elsif ($f_orig ne '' && $tid ne '' && $tid eq $f_orig && !@bst && $lid ne $f_orig) {",
	"    $committed = 1;",
	"    $atomic = 1;",
	"    $displaced = $tid_in_vault ? $f_vault : $f_tmp;",
	"  }",
	"}",
	"if (!$committed) { close($dh); exit 1; }",
	"my ($d_dev, $d_ino) = (defined($f_orig) && $f_orig =~ /\\A([^:]+):(.+)\\z/s) ? ($1, $2) : ('', '');",
	"$tx_dev = '' if !defined($tx_dev);",
	"$tx_ino = '' if !defined($tx_ino);",
	"print \"RECONCILED\\t$atomic\\t$displaced\\t$d_dev\\t$d_ino\\t$tx_dev\\t$tx_ino\\n\";",
	"close($dh);",
].join("\n");

interface VaultAbortCleanupPayload {
	readonly vaultName: string;
	readonly vaultDev: string;
	readonly vaultIno: string;
	readonly tempName: string;
	readonly tempDev: string | null;
	readonly tempIno: string | null;
	readonly txName: string | null;
	readonly txDev: string | null;
	readonly txIno: string | null;
	readonly origError: Error;
}

function mapPerlStderrToError(stderr: string, fallbackErr?: unknown): Error {
	if (stderr.startsWith("OUTSIDE:")) {
		return new OutsideRootError(`${stderr.slice("OUTSIDE:".length)} is a link or outside root`);
	}
	if (stderr.startsWith("EEXIST:")) {
		return Object.assign(new Error(`EEXIST: file already exists, open '${stderr.slice("EEXIST:".length)}'`), {
			code: "EEXIST",
		});
	}
	if (stderr.startsWith("EACCES:")) {
		return Object.assign(new Error(`EACCES: permission denied, open '${stderr.slice("EACCES:".length)}'`), {
			code: "EACCES",
		});
	}
	if (stderr.startsWith("EBUSY:")) {
		return Object.assign(new Error(`EBUSY: destination is busy '${stderr.slice("EBUSY:".length)}'`), {
			code: "EBUSY",
		});
	}
	if (stderr.startsWith("PARENT_NOT_LOCATED:")) {
		return createUnlocatedCleanupError(
			`ENOENT: original parent directory for pending cleanup '${stderr.slice("PARENT_NOT_LOCATED:".length)}' could not be located`,
			"parent_unlocated",
		);
	}
	if (stderr.startsWith("ENTRY_REPLACED:")) {
		return createUnlocatedCleanupError(
			`ENOENT: pending cleanup entry identity changed '${stderr.slice("ENTRY_REPLACED:".length)}'`,
			"entry_replaced",
		);
	}
	if (stderr.startsWith("ENTRY_NOT_LOCATED:") || stderr.startsWith("NOT_LOCATED:")) {
		const label = stderr.startsWith("ENTRY_NOT_LOCATED:")
			? stderr.slice("ENTRY_NOT_LOCATED:".length)
			: stderr.slice("NOT_LOCATED:".length);
		return createUnlocatedCleanupError(
			`ENOENT: original pending cleanup entry could not be located '${label}'`,
			"entry_missing",
		);
	}
	if (stderr.startsWith("ATTR_ERR:")) {
		return Object.assign(new Error(`Failed to apply file attributes: ${stderr.slice("ATTR_ERR:".length)}`), {
			code: "EPERM",
		});
	}
	if (stderr.startsWith("STAGE_REPLACED:")) {
		return new Error(`Staged temporary file changed or disappeared before promotion: ${stderr.slice("STAGE_REPLACED:".length)}`);
	}
	if (stderr.startsWith("TX_UNLINK_ERR:")) {
		return Object.assign(new Error(`Failed to remove transaction marker: ${stderr.slice("TX_UNLINK_ERR:".length)}`), {
			txOnlyRemaining: true,
		});
	}
	if (stderr.startsWith("VAULT_WRAPPER_ONLY:")) {
		const rest = stderr.slice("VAULT_WRAPPER_ONLY:".length);
		const m = /^(\d+):(\d+):(.*)$/s.exec(rest);
		if (m) {
			return Object.assign(new Error(`Failed to remove empty displaced vault wrapper: ${m[3]}`), {
				vaultWrapperOnly: { dev: m[1]!, ino: m[2]! },
			});
		}
	}
	if (stderr.startsWith("RESTORE_ERR:")) {
		return new Error(`Failed to commit safe write and failed to restore original destination: ${stderr.slice("RESTORE_ERR:".length)}`);
	}
	return new Error(stderr || (fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr ?? "IO_ERR")));
}

function getVaultAbortCleanupPayload(err: unknown): VaultAbortCleanupPayload | null {
	if (err && typeof err === "object" && "vaultAbortCleanup" in err) {
		const payload = (err as { vaultAbortCleanup?: unknown }).vaultAbortCleanup;
		if (payload && typeof payload === "object") {
			return payload as VaultAbortCleanupPayload;
		}
	}
	return null;
}

function runDarwinPerlMutation(
	script: string,
	rootFd: number,
	args: readonly string[],
	input?: Uint8Array,
	timeoutMs = 30_000,
	extraFds?: readonly number[],
): string {
	try {
		const out = execFileSync("/usr/bin/perl", ["-e", script, ...args], {
			input,
			encoding: "utf8",
			stdio: [input ? "pipe" : "ignore", "pipe", "pipe", rootFd, ...(extraFds ?? [])],
			timeout: timeoutMs,
		});
		return out;
	} catch (err) {
		if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ETIMEDOUT") {
			throw err;
		}
		const stderr =
			err && typeof err === "object" && "stderr" in err && Buffer.isBuffer((err as { stderr?: unknown }).stderr)
				? (err as { stderr: Buffer }).stderr.toString("utf8").trim()
				: typeof (err as { stderr?: unknown })?.stderr === "string"
					? ((err as { stderr: string }).stderr.trim())
					: "";
		if (stderr.startsWith("VAULT_ABORT_CLEANUP_ERR\t")) {
			const cols = stderr.split("\t");
			const vaultName = cols[1] ?? "";
			const vaultDev = cols[2] ?? "";
			const vaultIno = cols[3] ?? "";
			const tempName = cols[4] ?? "";
			const stagedId = cols[5] ?? "";
			const txName = cols[6] ?? "";
			const txId = cols[7] ?? "";
			const rawOrig = cols.slice(8).join("\t").trim();
			const [tDev = "", tIno = ""] = stagedId.includes(":") ? stagedId.split(":", 2) : ["", ""];
			const [txDev = "", txIno = ""] = txId.includes(":") ? txId.split(":", 2) : ["", ""];
			const origError = mapPerlStderrToError(rawOrig);
			const payload: VaultAbortCleanupPayload = {
				vaultName,
				vaultDev,
				vaultIno,
				tempName,
				tempDev: tDev || null,
				tempIno: tIno || null,
				txName: txName || null,
				txDev: txDev || null,
				txIno: txIno || null,
				origError,
			};
			const desc = vaultName ? `staged vault ${vaultName}/${tempName}` : `transaction marker ${txName}`;
			throw Object.assign(
				new Error(`${origError.message}; failed to unwind ${desc}`),
				{ vaultAbortCleanup: payload },
			);
		}
		throw mapPerlStderrToError(stderr, err);
	}
}

interface ParsedDarwinPromotion {
	readonly atomicVisibility: boolean;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly displaced: string;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
	readonly txName: string | null;
	readonly txMetaError: string | null;
	readonly txEntryDev: string | null;
	readonly txEntryIno: string | null;
}

function parseDarwinPromotionOutput(stdout: string): ParsedDarwinPromotion {
	const line = stdout
		.split(/\r?\n/)
		.find((l) => l.startsWith("COMMITTED\t"));
	if (!line) {
		return {
			atomicVisibility: true,
			parentDev: "",
			parentIno: "",
			displaced: "",
			entryDev: null,
			entryIno: null,
			txName: null,
			txMetaError: null,
			txEntryDev: null,
			txEntryIno: null,
		};
	}
	const cols = line.split("\t");
	return {
		atomicVisibility: cols[1] !== "0",
		parentDev: cols[2] ?? "",
		parentIno: cols[3] ?? "",
		displaced: cols[4] ?? "",
		entryDev: cols[5] ? cols[5] : null,
		entryIno: cols[6] ? cols[6] : null,
		txName: cols[7] ? cols[7] : null,
		txMetaError: cols[8] ? cols[8] : null,
		txEntryDev: cols[9] ? cols[9] : null,
		txEntryIno: cols[10] ? cols[10] : null,
	};
}

function parseDarwinStagedIdentity(stdout: string): {
	readonly entryDev: string | null;
	readonly entryIno: string | null;
	readonly effectiveMode: string;
	readonly keeperPid: number | null;
} {
	const line = stdout
		.split(/\r?\n/)
		.find((l) => l.startsWith("STAGED\t"));
	if (!line) return { entryDev: null, entryIno: null, effectiveMode: "", keeperPid: null };
	const cols = line.split("\t");
	const rawPid = cols[4] ? Number.parseInt(cols[4], 10) : 0;
	return {
		entryDev: cols[1] ? cols[1] : null,
		entryIno: cols[2] ? cols[2] : null,
		effectiveMode: cols[3] ? cols[3] : "",
		keeperPid: Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null,
	};
}

function terminateStagedKeeper(keeperPid: number | null): void {
	if (keeperPid === null || keeperPid <= 0) return;
	try {
		process.kill(keeperPid, "SIGKILL");
	} catch {
		// Already exited.
	}
}

const DARWIN_CHECK_ADD_AND_DELETE_CHILD_PERL = [
	"use strict;",
	"use warnings;",
	"my ($p) = @ARGV;",
	"die 'bad' if !defined($p) || $p eq '';",
	"my $desc = pack('I i i i', 16, (1 << 9) | (1 << 14), 0, 0) . $p . \"\\0\";",
	"my $err = pack('i', -1);",
	"my $rc = syscall(284, $desc, length($desc), $err, 0);",
	"my $res = unpack('i', $err);",
	"exit(($rc == 0 && $res == 0) ? 0 : 1);",
].join("\n");

const darwinReceiptDirPermCache = new Map<string, boolean>();

function darwinDirectoryAllowsCreateAndDeleteChild(realDirPath: string, st: BigIntStats): boolean {
	if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
		return true;
	}
	const uid = typeof process.geteuid === "function" ? process.geteuid() : 0;
	const cacheKey = `${realDirPath}\0${String(st.dev)}:${String(st.ino)}:${String(st.ctimeNs)}:${uid}`;
	const cached = darwinReceiptDirPermCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}
	const probe = spawnSync("/usr/bin/perl", ["-e", DARWIN_CHECK_ADD_AND_DELETE_CHILD_PERL, realDirPath], {
		encoding: "utf8",
		timeout: 5_000,
	});
	const allowed = probe.status === 0;
	if (darwinReceiptDirPermCache.size >= 64) {
		const oldest = darwinReceiptDirPermCache.keys().next().value;
		if (typeof oldest === "string") {
			darwinReceiptDirPermCache.delete(oldest);
		}
	}
	darwinReceiptDirPermCache.set(cacheKey, allowed);
	return allowed;
}

function buildReceiptUnlinkAbortCleanupError(params: {
	readonly realBase: string;
	readonly baseSt: BigIntStats;
	readonly rcptName: string;
	readonly candidatePath: string;
	readonly rcptSt: BigIntStats;
	readonly unlinkErr: unknown;
}): SafeWriteAbortCleanupError {
	const cleanupError = params.unlinkErr instanceof Error ? params.unlinkErr : new Error(String(params.unlinkErr));
	const parentDev = String(params.baseSt.dev);
	const parentIno = String(params.baseSt.ino);
	const entryDev = String(params.rcptSt.dev);
	const entryIno = String(params.rcptSt.ino);
	let retainedBaseFd = -1;
	try {
		retainedBaseFd = openSync(
			params.realBase,
			constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
		);
	} catch {
		retainedBaseFd = -1;
	}
	const controller = createRetainedFdController(retainedBaseFd);
	let cleaned = false;
	return new SafeWriteAbortCleanupError({
		message: `Failed to unlink temporary stage receipt ${params.candidatePath}: ${cleanupError.message}`,
		cancellationError: cleanupError,
		cleanupError,
		pendingCleanupPath: params.candidatePath,
		pendingCleanup: {
			path: params.candidatePath,
			entryName: params.rcptName,
			txName: null,
			markerOnly: true,
			parentDev,
			parentIno,
			entryDev,
			entryIno,
			txEntryDev: entryDev,
			txEntryIno: entryIno,
		},
		retry: () => {
			if (cleaned) return;
			const fd = controller.getFd();
			if (fd >= 0 && process.platform !== "win32" && existsSync("/usr/bin/perl") && hasChildProcessPermission()) {
				runDarwinPerlMutation(DARWIN_CLEANUP_MARKER_ON_PARENT_PERL, fd, [
					parentDev,
					parentIno,
					params.rcptName,
					entryDev,
					entryIno,
					"1",
				]);
			} else {
				const curPst = lstatSync(params.realBase, { bigint: true, throwIfNoEntry: false });
				if (!curPst || curPst.isSymbolicLink() || !curPst.isDirectory() || String(curPst.dev) !== parentDev || String(curPst.ino) !== parentIno) {
					throw createUnlocatedCleanupError(
						`ENOENT: original parent directory for pending cleanup '${params.candidatePath}' could not be located`,
						"parent_unlocated",
					);
				}
				const curEst = lstatSync(params.candidatePath, { bigint: true, throwIfNoEntry: false });
				if (!curEst) {
					throw createUnlocatedCleanupError(
						`ENOENT: original pending cleanup entry could not be located '${params.candidatePath}'`,
						"entry_missing",
					);
				}
				if (curEst.isSymbolicLink() || !curEst.isFile() || String(curEst.dev) !== entryDev || String(curEst.ino) !== entryIno) {
					throw createUnlocatedCleanupError(
						`ENOENT: pending cleanup entry identity changed '${params.candidatePath}'`,
						"entry_replaced",
					);
				}
				unlinkSync(params.candidatePath);
			}
			cleaned = true;
			controller.close();
		},
		dispose: () => {
			controller.close();
		},
	});
}

function openAnonymousStageReceiptFd(token: string): { readonly fd: number; readonly id: string } {
	let rawTmp = "";
	try {
		rawTmp = tmpdir();
	} catch {
		rawTmp = "";
	}
	const candidateDirs = [...new Set([rawTmp, "/tmp", "/var/tmp"].filter((d) => typeof d === "string" && d.length > 0))];
	let lastErr: unknown = null;
	for (const baseDir of candidateDirs) {
		let realBase: string;
		let baseSt: BigIntStats | undefined;
		try {
			realBase = realpathSync(baseDir);
			baseSt = lstatSync(realBase, { bigint: true, throwIfNoEntry: false });
		} catch (dirErr) {
			lastErr = dirErr;
			continue;
		}
		if (!baseSt || baseSt.isSymbolicLink() || !baseSt.isDirectory()) {
			lastErr = Object.assign(new Error(`ENOTDIR: invalid temporary directory '${baseDir}'`), { code: "ENOTDIR" });
			continue;
		}
		if (process.platform === "darwin") {
			if (!darwinDirectoryAllowsCreateAndDeleteChild(realBase, baseSt)) {
				lastErr = Object.assign(
					new Error(`EACCES: temporary directory denies child creation or deletion '${realBase}'`),
					{ code: "EACCES" },
				);
				continue;
			}
		} else {
			try {
				accessSync(realBase, constants.W_OK | constants.X_OK);
			} catch (accErr) {
				lastErr = accErr;
				continue;
			}
		}
		const rcptName = `.fht-rcpt-${process.pid}-${token}-${randomBytes(4).toString("hex")}`;
		const candidate = join(realBase, rcptName);
		let fd = -1;
		try {
			fd = openSync(
				candidate,
				constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
				0o600,
			);
			const st = fstatSync(fd, { bigint: true });
			try {
				unlinkSync(candidate);
			} catch (uErr) {
				darwinReceiptDirPermCache.clear();
				try {
					closeSync(fd);
				} catch {
					// Already closed.
				}
				fd = -1;
				throw buildReceiptUnlinkAbortCleanupError({
					realBase,
					baseSt,
					rcptName,
					candidatePath: candidate,
					rcptSt: st,
					unlinkErr: uErr,
				});
			}
			if (!st.isFile()) {
				try {
					closeSync(fd);
				} catch {
					// Already closed.
				}
				lastErr = new Error("Stage receipt descriptor did not resolve to a regular file");
				continue;
			}
			return { fd, id: `${String(st.dev)}:${String(st.ino)}` };
		} catch (err) {
			if (err instanceof SafeWriteAbortCleanupError) {
				throw err;
			}
			lastErr = err;
			if (fd >= 0) {
				try {
					closeSync(fd);
				} catch {
					// Ignore double-close.
				}
			}
		}
	}
	throw lastErr instanceof Error
		? lastErr
		: new Error("Failed to allocate anonymous stage receipt descriptor");
}

function readStageReceiptId(rcptFd: number): string {
	if (rcptFd < 0) return "";
	try {
		const buf = Buffer.allocUnsafe(128);
		const n = readSync(rcptFd, buf, 0, buf.length, 0);
		if (n <= 0) return "";
		const raw = buf.subarray(0, n).toString("utf8").trim();
		return /^\d+:\d+$/.test(raw) ? raw : "";
	} catch {
		return "";
	}
}

export function spawnLinuxCallbackStageWatcher(params: {
	readonly dirFd: number;
	readonly tempFd: number;
	readonly dirDev: string;
	readonly dirIno: string;
	readonly stagedDev: string;
	readonly stagedIno: string;
	readonly tempName: string;
	readonly txName: string;
	readonly ownerPid?: number;
}): number {
	if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
		throw new Error("Callback safe write requires /usr/bin/perl with child-process permission to supervise staged file cleanup.");
	}
	const out = runDarwinPerlMutation(
		LINUX_WATCH_STAGE_ON_PARENT_PERL,
		params.dirFd,
		[
			params.dirDev,
			params.dirIno,
			params.stagedDev,
			params.stagedIno,
			params.tempName,
			params.txName,
			String(params.ownerPid ?? process.pid),
		],
		undefined,
		5_000,
		[params.tempFd],
	);
	const line = out.split(/\r?\n/).find((l) => l.startsWith("WATCHING\t"));
	const pid = line ? Number.parseInt(line.split("\t")[1] ?? "0", 10) : 0;
	if (!Number.isInteger(pid) || pid <= 0) {
		throw new Error("Failed to start callback stage cleanup watcher.");
	}
	return pid;
}

function tryReconcileTimedOutPromotionOnParent(params: {
	readonly parentFd: number;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly txName: string;
	readonly leafName: string;
	readonly leafTag: string;
	readonly token: string;
	readonly backupName: string;
	readonly expectedStagedId?: string;
}): ParsedDarwinPromotion | null {
	try {
		const recOut = runDarwinPerlMutation(DARWIN_CHECK_TX_COMMITTED_ON_PARENT_PERL, params.parentFd, [
			params.parentDev,
			params.parentIno,
			params.txName,
			params.leafName,
			params.leafTag,
			params.token,
			params.expectedStagedId ?? "",
		]);
		const recLine = recOut.split(/\r?\n/).find((l) => l.startsWith("RECONCILED\t"));
		if (!recLine) return null;
		const rcols = recLine.split("\t");
		const hasDisplaced = Boolean(rcols[2]) || Boolean(rcols[5]);
		const displaced = hasDisplaced ? (rcols[2] || params.backupName) : "";
		return {
			atomicVisibility: rcols[1] === "1",
			parentDev: params.parentDev,
			parentIno: params.parentIno,
			displaced,
			entryDev: rcols[3] ? rcols[3] : null,
			entryIno: rcols[4] ? rcols[4] : null,
			txName: hasDisplaced ? params.txName : null,
			txMetaError: null,
			txEntryDev: rcols[5] ? rcols[5] : null,
			txEntryIno: rcols[6] ? rcols[6] : null,
		};
	} catch {
		return null;
	}
}

function makeParentsFromResolved(
	realRoot: string,
	rootSegments: readonly string[],
	parts: readonly string[],
): void {
	if (parts.length <= 1) {
		return;
	}

	if (process.platform === "linux") {
		const anchored = openAnchoredPosixRoot(realRoot, rootSegments);
		let dirFd = anchored.fd;
		try {
			for (let i = 0; i < parts.length - 1; i += 1) {
				const seg = parts[i]!;
				assertPlainSegment(seg, realRoot);
				try {
					mkdirSync(`/proc/self/fd/${dirFd}/${seg}`);
				} catch (err) {
					if (errorCode(err) !== "EEXIST") throw err;
				}
				let nextFd: number;
				try {
					nextFd = openSync(
						`/proc/self/fd/${dirFd}/${seg}`,
						constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
					);
				} catch (err) {
					const code = errorCode(err);
					if (code === "ELOOP" || code === "ENOTDIR") {
						throw new OutsideRootError(`${join(realRoot, ...parts.slice(0, i + 1))} is a link or not a directory`);
					}
					throw err;
				}
				closeSync(dirFd);
				dirFd = nextFd;
			}
		} finally {
			try {
				closeSync(dirFd);
			} catch {
				// Already closed.
			}
		}
		return;
	}

	if (process.platform === "darwin") {
		const slash = openTrustedSlashDirectory();
		try {
			runDarwinPerlMutation(DARWIN_MAKE_PARENTS_FROM_SLASH_PERL, slash.fd, [
				String(slash.dev),
				String(slash.ino),
				String(rootSegments.length),
				...rootSegments,
				...parts,
			]);
		} finally {
			closeSync(slash.fd);
		}
		return;
	}

	let current = realRoot;
	for (let i = 0; i < parts.length - 1; i += 1) {
		current = join(current, parts[i]!);
		try {
			mkdirSync(current);
		} catch (err) {
			if (errorCode(err) === "EEXIST") {
				const st = lstatSync(current);
				if (st.isSymbolicLink() || !st.isDirectory()) {
					throw new OutsideRootError(`${current} is a link or not a directory`);
				}
				continue;
			}
			throw err;
		}
	}
}

export function makeParentsWithinRoot(rootDir: string, targetPath: string): string {
	const { realRoot, rootSegments, checked, parts } = resolveWithinSingleRoot(rootDir, targetPath);
	makeParentsFromResolved(realRoot, rootSegments, parts);
	return checked;
}

function checkCleanupDeadline(deadlineMs: number | undefined, targetName: string): void {
	if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
		throw Object.assign(
			new Error(`ETIMEDOUT: post-commit cleanup deadline exceeded while removing '${targetName}'`),
			{ code: "ETIMEDOUT" },
		);
	}
}

function unlinkAtLinuxDirFd(dirFd: number, name: string, canChmodParent: boolean, deadlineMs?: number): void {
	checkCleanupDeadline(deadlineMs, name);
	const entryPath = `/proc/self/fd/${dirFd}/${name}`;
	try {
		unlinkSync(entryPath);
	} catch (err) {
		const code = errorCode(err);
		if (code === "ENOENT") return;
		if (canChmodParent && (code === "EACCES" || code === "EPERM")) {
			fchmodSync(dirFd, 0o700);
			try {
				unlinkSync(entryPath);
				return;
			} catch (retryErr) {
				if (errorCode(retryErr) === "ENOENT") return;
				throw retryErr;
			}
		}
		throw err;
	}
}

function removeAtLinuxDirFd(parentFd: number, name: string, canChmodParent = false, deadlineMs?: number): void {
	checkCleanupDeadline(deadlineMs, name);
	const entryPath = `/proc/self/fd/${parentFd}/${name}`;
	const st = lstatSync(entryPath, { throwIfNoEntry: false });
	if (!st) return;
	if (st.isSymbolicLink() || !st.isDirectory()) {
		unlinkAtLinuxDirFd(parentFd, name, canChmodParent, deadlineMs);
		return;
	}

	checkCleanupDeadline(deadlineMs, name);
	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0);
	let subFd: number;
	try {
		subFd = openSync(entryPath, openFlags);
	} catch (err) {
		const code = errorCode(err);
		if (code === "ENOENT") return;
		if (code === "ELOOP" || code === "ENOTDIR") {
			throw new OutsideRootError(`${name} was replaced by a link during removal`);
		}
		if (code === "EACCES" || code === "EPERM") {
			const O_PATH_LINUX = 0x00200000;
			let pathFd = -1;
			try {
				pathFd = openSync(entryPath, O_PATH_LINUX | (constants.O_NOFOLLOW ?? 0));
				const pst = fstatSync(pathFd);
				if (pst.isDirectory()) {
					chmodSync(`/proc/self/fd/${pathFd}`, 0o700);
				}
			} catch {
				// Re-attempt open below to surface original error if recovery could not run.
			} finally {
				if (pathFd >= 0) {
					try {
						closeSync(pathFd);
					} catch {
						// Ignore double-close.
					}
				}
			}
			subFd = openSync(entryPath, openFlags);
		} else {
			throw err;
		}
	}

	try {
		checkCleanupDeadline(deadlineMs, name);
		let children: string[];
		try {
			children = readdirSync(`/proc/self/fd/${subFd}`);
		} catch (err) {
			const code = errorCode(err);
			if (code === "EACCES" || code === "EPERM") {
				fchmodSync(subFd, 0o700);
				children = readdirSync(`/proc/self/fd/${subFd}`);
			} else {
				throw err;
			}
		}
		for (const child of children) {
			checkCleanupDeadline(deadlineMs, child);
			removeAtLinuxDirFd(subFd, child, true, deadlineMs);
		}
		checkCleanupDeadline(deadlineMs, name);
		try {
			rmdirSync(entryPath);
		} catch (err) {
			const code = errorCode(err);
			if (code === "ENOENT") return;
			if (code === "EACCES" || code === "EPERM") {
				fchmodSync(subFd, 0o700);
				if (canChmodParent) {
					fchmodSync(parentFd, 0o700);
				}
				rmdirSync(entryPath);
				return;
			}
			throw err;
		}
	} finally {
		closeSync(subFd);
	}
}

function makeWritableRegularFileByDescriptorWin32(target: string, expectedStat: Stats): void {
	let fd: number | null = null;
	for (const flags of [
		constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
	]) {
		try {
			fd = openSync(target, flags);
			break;
		} catch {
			// Try read-only descriptor fallback if read-write was denied by FILE_ATTRIBUTE_READONLY.
		}
	}
	if (fd === null) {
		throw new OutsideRootError(`${target} could not be opened without following links`);
	}
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile()) {
			throw new OutsideRootError(`${target} is not a regular file`);
		}
		if (
			expectedStat.ino !== 0 &&
			fdStat.ino !== 0 &&
			(fdStat.dev !== expectedStat.dev || fdStat.ino !== expectedStat.ino)
		) {
			throw new OutsideRootError(`${target} changed during permission update`);
		}
		fchmodSync(fd, 0o666);
	} finally {
		closeSync(fd);
	}
}

function unlinkLeafNoFollowWin32(target: string): void {
	try {
		unlinkSync(target);
	} catch (err) {
		const code = errorCode(err);
		if (code === "ENOENT") return;
		const st = lstatSync(target, { throwIfNoEntry: false });
		if (!st) return;
		if ((code === "EPERM" || code === "EISDIR") && st.isSymbolicLink()) {
			rmdirSync(target);
			return;
		}
		if (st.isFile() && !st.isSymbolicLink() && (code === "EACCES" || code === "EPERM")) {
			makeWritableRegularFileByDescriptorWin32(target, st);
			unlinkSync(target);
			return;
		}
		throw err;
	}
}

function tryRepairDirectoryByVerifiedHandle(
	target: string,
	expectedStat: Stats,
): { readonly fd: number; readonly origMode: number; readonly entries: string[] } | null {
	let dfd = -1;
	let keepOpen = false;
	try {
		dfd = openSync(
			target,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
		);
		const fst = fstatSync(dfd);
		if (!fst.isDirectory()) return null;
		if (expectedStat.ino !== 0 && fst.ino !== 0 && (fst.dev !== expectedStat.dev || fst.ino !== expectedStat.ino)) {
			throw new OutsideRootError(`${target} changed during permission update`);
		}
		const procDir = `/proc/self/fd/${dfd}`;
		if (!hasFsPermission("fs.read", procDir)) {
			return null;
		}
		const procStat = statSync(procDir, { throwIfNoEntry: false });
		if (!procStat || !procStat.isDirectory() || procStat.dev !== fst.dev || procStat.ino !== fst.ino) {
			return null;
		}
		const origMode = fst.mode & 0o7777;
		fchmodSync(dfd, 0o700);
		try {
			const entries = readdirSync(procDir);
			keepOpen = true;
			return { fd: dfd, origMode, entries };
		} catch {
			try {
				fchmodSync(dfd, origMode);
			} catch {
				// Best-effort restore on failed enumeration.
			}
			return null;
		}
	} catch (err) {
		if (err instanceof OutsideRootError) throw err;
		return null;
	} finally {
		if (dfd >= 0 && !keepOpen) {
			try {
				closeSync(dfd);
			} catch {
				// Ignore double-close.
			}
		}
	}
}

function removeTreeNoFollowWin32(target: string): void {
	const st = lstatSync(target, { throwIfNoEntry: false });
	if (!st) return;
	if (st.isSymbolicLink() || !st.isDirectory()) {
		unlinkLeafNoFollowWin32(target);
		return;
	}
	let entries: string[];
	let repairedHandle: { readonly fd: number; readonly origMode: number; readonly entries: string[] } | null = null;
	try {
		entries = readdirSync(target);
	} catch (err) {
		const code = errorCode(err);
		if (code === "EACCES" || code === "EPERM") {
			// Verify descriptor and procfs enumeration capability before mutating directory permissions.
			repairedHandle = tryRepairDirectoryByVerifiedHandle(target, st);
			if (repairedHandle === null) {
				throw err;
			}
			entries = repairedHandle.entries;
		} else {
			throw err;
		}
	}
	try {
		for (const name of entries) {
			const child = join(target, name);
			const childStat = lstatSync(child, { throwIfNoEntry: false });
			if (!childStat) continue;
			if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
				removeTreeNoFollowWin32(child);
			} else {
				unlinkLeafNoFollowWin32(child);
			}
		}
		try {
			rmdirSync(target);
		} catch (err) {
			const code = errorCode(err);
			if (code === "ENOENT") return;
			throw err;
		}
	} catch (remErr) {
		if (repairedHandle) {
			try {
				fchmodSync(repairedHandle.fd, repairedHandle.origMode);
			} catch {
				// Best-effort restore when removal cannot complete.
			}
		}
		throw remErr;
	} finally {
		if (repairedHandle) {
			try {
				closeSync(repairedHandle.fd);
			} catch {
				// Ignore double-close.
			}
		}
	}
}

/**
 * Removes `targetPath` under `rootDir` using handle-relative no-follow traversal on POSIX
 * (`openat`/`fchdir` + single-component `unlink`/`rmdir` and descriptor-only `fchmod`) so
 * concurrent ancestor or leaf replacement cannot redirect mutations outside `rootDir`.
 */
export function safeRemove(rootDir: string, targetPath: string): void {
	const { realRoot, rootSegments, checked, parts } = resolveWithinSingleRoot(rootDir, targetPath);
	if (parts.length === 0) {
		throw new OutsideRootError(`${targetPath} is the root itself`);
	}

	if (process.platform === "linux") {
		const anchored = openAnchoredPosixRoot(realRoot, rootSegments);
		let dirFd = anchored.fd;
		try {
			for (let i = 0; i < parts.length - 1; i += 1) {
				const seg = parts[i]!;
				assertPlainSegment(seg, realRoot);
				let nextFd: number;
				try {
					nextFd = openSync(
						`/proc/self/fd/${dirFd}/${seg}`,
						constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
					);
				} catch (err) {
					const code = errorCode(err);
					if (code === "ENOENT") return;
					if (code === "ELOOP" || code === "ENOTDIR") {
						throw new OutsideRootError(`${join(realRoot, ...parts.slice(0, i + 1))} is a link or not a directory`);
					}
					throw err;
				}
				closeSync(dirFd);
				dirFd = nextFd;
			}
			const leafName = parts[parts.length - 1]!;
			assertPlainSegment(leafName, realRoot);
			removeAtLinuxDirFd(dirFd, leafName);
		} finally {
			try {
				closeSync(dirFd);
			} catch {
				// Already closed.
			}
		}
		return;
	}

	if (process.platform === "darwin") {
		const slash = openTrustedSlashDirectory();
		try {
			runDarwinPerlMutation(DARWIN_SAFE_REMOVE_FROM_SLASH_PERL, slash.fd, [
				String(slash.dev),
				String(slash.ino),
				String(rootSegments.length),
				...rootSegments,
				...parts,
			]);
		} finally {
			closeSync(slash.fd);
		}
		return;
	}

	removeTreeNoFollowWin32(checked);
}

function linuxRenameat2SyscallNumber(): number | null {
	if (process.arch === "x64") return 316;
	if (process.arch === "arm64" || process.arch === "riscv64" || process.arch === "loong64") return 276;
	if (process.arch === "ia32") return 353;
	if (process.arch === "arm") return 382;
	if (process.arch === "ppc64") return 357;
	if (process.arch === "s390x") return 347;
	return null;
}

interface ProcfsPromoteOutcome {
	readonly atomicVisibility: boolean;
	readonly displacedName: string | null;
	readonly txName: string | null;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
	readonly txEntryDev: string | null;
	readonly txEntryIno: string | null;
}

export function getVaultWrapperOnlyCleanupId(err: unknown): { readonly dev: string; readonly ino: string } | null {
	if (err && typeof err === "object" && "vaultWrapperOnly" in err) {
		const val = (err as { vaultWrapperOnly?: unknown }).vaultWrapperOnly;
		if (
			val &&
			typeof val === "object" &&
			typeof (val as { dev?: unknown }).dev === "string" &&
			typeof (val as { ino?: unknown }).ino === "string" &&
			(val as { dev: string }).dev.length > 0 &&
			(val as { ino: string }).ino.length > 0
		) {
			return { dev: (val as { dev: string }).dev, ino: (val as { ino: string }).ino };
		}
	}
	return null;
}

function isTxUnlinkOnlyError(err: unknown): boolean {
	return Boolean(
		err &&
			typeof err === "object" &&
			"txOnlyRemaining" in err &&
			(err as { txOnlyRemaining?: unknown }).txOnlyRemaining === true,
	);
}

function promoteOnlyAtProcfsDirFd(
	dirFd: number,
	tempName: string,
	leafName: string,
	backupName: string,
	txName: string,
	leafTag: string,
	expectedStagedId: string,
	finalMode?: number,
): ProcfsPromoteOutcome {
	if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
		throw new Error("Safe atomic write requires kernel flock support (/usr/bin/perl with child-process permission).");
	}
	if (!expectedStagedId) {
		throw new Error("Safe atomic write requires a verified staged entry identity before promotion.");
	}
	const token = extractSafeWriteToken(tempName);
	const pst = fstatSync(dirFd);
	const parentDev = String(pst.dev);
	const parentIno = String(pst.ino);
	let parsed: ParsedDarwinPromotion | null = null;
	try {
		const out = runDarwinPerlMutation(DARWIN_COMMIT_TEMP_ON_PARENT_PERL, dirFd, [
			parentDev,
			parentIno,
			tempName,
			leafName,
			backupName,
			txName,
			leafTag,
			token,
			expectedStagedId,
			String(linuxRenameat2SyscallNumber() ?? 0),
			finalMode === undefined ? "" : String(finalMode),
		]);
		parsed = parseDarwinPromotionOutput(out);
	} catch (commitErr) {
		if (errorCode(commitErr) === "ETIMEDOUT") {
			parsed = tryReconcileTimedOutPromotionOnParent({
				parentFd: dirFd,
				parentDev,
				parentIno,
				txName,
				leafName,
				leafTag,
				token,
				backupName,
				expectedStagedId,
			});
		}
		if (!parsed) throw commitErr;
	}
	return {
		atomicVisibility: parsed.atomicVisibility,
		displacedName: parsed.displaced || null,
		txName: parsed.txName,
		entryDev: parsed.entryDev,
		entryIno: parsed.entryIno,
		txEntryDev: parsed.txEntryDev,
		txEntryIno: parsed.txEntryIno,
	};
}

function removeVerifiedDisplacedAtLinuxDirFd(
	dirFd: number,
	displacedName: string,
	fullPath: string,
	expDev: string | null,
	expIno: string | null,
	deadlineMs?: number,
): void {
	checkCleanupDeadline(deadlineMs, displacedName);
	const entryPath = `/proc/self/fd/${dirFd}/${displacedName}`;
	if (displacedName.startsWith(".fht-vlt-") && displacedName.endsWith(".d")) {
		const vst0 = lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
		if (!vst0) {
			throw createUnlocatedCleanupError(
				`ENOENT: original pending cleanup entry could not be located '${fullPath}'`,
				"entry_missing",
			);
		}
		if (vst0.isSymbolicLink() || !vst0.isDirectory()) {
			throw createUnlocatedCleanupError(
				`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
				"entry_replaced",
			);
		}
		let vfd = -1;
		try {
			vfd = openSync(
				entryPath,
				constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
			);
		} catch (err) {
			const code = errorCode(err);
			if (code === "ENOENT") {
				throw createUnlocatedCleanupError(
					`ENOENT: original pending cleanup entry could not be located '${fullPath}'`,
					"entry_missing",
				);
			}
			if (code === "ELOOP" || code === "ENOTDIR") {
				throw createUnlocatedCleanupError(
					`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
					"entry_replaced",
				);
			}
			throw err;
		}
		try {
			const vst = fstatSync(vfd, { bigint: true });
			const myUid = typeof process.geteuid === "function" ? BigInt(process.geteuid()) : vst.uid;
			if (!vst.isDirectory() || vst.dev !== vst0.dev || vst.ino !== vst0.ino || vst.uid !== myUid) {
				throw createUnlocatedCleanupError(
					`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
					"entry_replaced",
				);
			}
			try {
				fchmodSync(vfd, 0o700);
			} catch {
				// Best-effort restore before inspecting held vault.
			}
			const kids = readdirSync(`/proc/self/fd/${vfd}`);
			if (kids.length === 0) {
				if (expDev !== null && expIno !== null && (String(vst.dev) !== expDev || String(vst.ino) !== expIno)) {
					throw createUnlocatedCleanupError(
						`ENOENT: original pending cleanup entry could not be located '${fullPath}'`,
						"entry_missing",
					);
				}
				closeSync(vfd);
				vfd = -1;
				try {
					rmdirSync(entryPath);
				} catch (rmErr) {
					if (errorCode(rmErr) !== "ENOENT") throw rmErr;
				}
				return;
			}
			const inner = kids[0]!;
			const ist =
				kids.length === 1 && inner.startsWith(".fht-safe-") && inner.endsWith(".tmp")
					? lstatSync(`/proc/self/fd/${vfd}/${inner}`, { bigint: true, throwIfNoEntry: false })
					: undefined;
			if (
				!ist ||
				(expDev !== null && expIno !== null && (String(ist.dev) !== expDev || String(ist.ino) !== expIno))
			) {
				throw createUnlocatedCleanupError(
					`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
					"entry_replaced",
				);
			}
			removeAtLinuxDirFd(vfd, inner, false, deadlineMs);
			const wrapperId = { dev: String(vst.dev), ino: String(vst.ino) };
			closeSync(vfd);
			vfd = -1;
			try {
				rmdirSync(entryPath);
			} catch (rmErr) {
				const code = errorCode(rmErr);
				if (code === "ENOENT") return;
				if (code === "ENOTEMPTY" || code === "EEXIST") {
					throw createUnlocatedCleanupError(
						`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
						"entry_replaced",
					);
				}
				throw Object.assign(
					rmErr instanceof Error ? rmErr : new Error(String(rmErr)),
					{ vaultWrapperOnly: wrapperId },
				);
			}
			return;
		} finally {
			if (vfd >= 0) {
				try {
					closeSync(vfd);
				} catch {
					// Already closed.
				}
			}
		}
	}

	const est = lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
	if (!est) {
		throw createUnlocatedCleanupError(
			`ENOENT: original pending cleanup entry could not be located '${fullPath}'`,
			"entry_missing",
		);
	}
	if (expDev !== null && expIno !== null && (String(est.dev) !== expDev || String(est.ino) !== expIno)) {
		throw createUnlocatedCleanupError(
			`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
			"entry_replaced",
		);
	}
	removeAtLinuxDirFd(dirFd, displacedName, false, deadlineMs);
}

function unlinkMarkerRegularAtLinuxDirFd(
	dirFd: number,
	markerName: string,
	fullPath: string,
	expDev: string | null,
	expIno: string | null,
	requirePresent: boolean,
): void {
	const entryPath = `/proc/self/fd/${dirFd}/${markerName}`;
	const est = lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
	if (!est) {
		if (requirePresent) {
			throw createUnlocatedCleanupError(
				`ENOENT: original pending cleanup entry could not be located '${fullPath}'`,
				"entry_missing",
			);
		}
		return;
	}
	if (est.isSymbolicLink() || !est.isFile()) {
		if (!requirePresent) return;
		throw createUnlocatedCleanupError(
			`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
			"entry_replaced",
		);
	}
	if (expDev !== null && expIno !== null && (String(est.dev) !== expDev || String(est.ino) !== expIno)) {
		if (!requirePresent) return;
		throw createUnlocatedCleanupError(
			`ENOENT: pending cleanup entry identity changed at '${fullPath}'`,
			"entry_replaced",
		);
	}
	unlinkAtLinuxDirFd(dirFd, markerName, false);
}

function buildProcfsPendingCleanup(params: {
	readonly retainedFd: number;
	readonly parentPath: string;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly displacedName: string;
	readonly txName: string | null;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
	readonly txEntryDev?: string | null;
	readonly txEntryIno?: string | null;
	readonly markerOnly?: boolean;
}): SafeWritePendingCleanup {
	const controller = createRetainedFdController(params.retainedFd);
	const markerOnly = Boolean(params.markerOnly && params.txName);
	const primaryName = markerOnly ? params.txName! : params.displacedName;
	const secondaryTx = markerOnly ? null : params.txName;
	let effEntryDev = markerOnly ? (params.txEntryDev ?? null) : params.entryDev;
	let effEntryIno = markerOnly ? (params.txEntryIno ?? null) : params.entryIno;
	const fullPath = join(params.parentPath, primaryName);
	let displacedRemovedByUs = false;
	let cleaned = false;
	const entry: { -readonly [K in keyof SafeWritePendingCleanup]: SafeWritePendingCleanup[K] } = {
		path: fullPath,
		entryName: primaryName,
		txName: secondaryTx,
		...(markerOnly ? { markerOnly: true } : {}),
		parentDev: params.parentDev,
		parentIno: params.parentIno,
		entryDev: effEntryDev,
		entryIno: effEntryIno,
		txEntryDev: params.txEntryDev ?? null,
		txEntryIno: params.txEntryIno ?? null,
		retryCleanup: () => {
			if (cleaned) return;
			const fd = controller.getFd();
			if (fd < 0) {
				throw new Error(`Cleanup state for ${fullPath} was already disposed before removal completed`);
			}
			const pst = fstatSync(fd, { bigint: true });
			if (!pst.isDirectory() || String(pst.dev) !== params.parentDev || String(pst.ino) !== params.parentIno) {
				throw createUnlocatedCleanupError(
					`ENOENT: parent directory identity changed for '${fullPath}'`,
					"parent_unlocated",
				);
			}
			if (markerOnly) {
				unlinkMarkerRegularAtLinuxDirFd(fd, primaryName, fullPath, effEntryDev, effEntryIno, true);
				cleaned = true;
				pendingCleanupRegistry.delete(fullPath);
				controller.close();
				return;
			}
			if (!displacedRemovedByUs) {
				try {
					removeVerifiedDisplacedAtLinuxDirFd(fd, primaryName, fullPath, effEntryDev, effEntryIno);
				} catch (dispErr) {
					const wrapperOnly = getVaultWrapperOnlyCleanupId(dispErr);
					if (wrapperOnly) {
						effEntryDev = wrapperOnly.dev;
						effEntryIno = wrapperOnly.ino;
					}
					throw dispErr;
				}
				displacedRemovedByUs = true;
			}
			if (secondaryTx) {
				try {
					unlinkMarkerRegularAtLinuxDirFd(
						fd,
						secondaryTx,
						join(params.parentPath, secondaryTx),
						params.txEntryDev ?? null,
						params.txEntryIno ?? null,
						false,
					);
				} catch (txErr) {
					if (errorCode(txErr) !== "ENOENT") {
						throw Object.assign(
							txErr instanceof Error ? txErr : new Error(String(txErr)),
							{ txOnlyRemaining: true },
						);
					}
				}
			}
			cleaned = true;
			pendingCleanupRegistry.delete(fullPath);
			controller.close();
		},
		disposeCleanupState: () => {
			pendingCleanupRegistry.delete(fullPath);
			controller.close();
		},
	};
	registerPendingCleanup(entry);
	return entry;
}

function buildPerlPendingCleanup(params: {
	readonly retainedFd: number;
	readonly parentPath: string;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly displacedName: string;
	readonly txName: string | null;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
	readonly txEntryDev?: string | null;
	readonly txEntryIno?: string | null;
	readonly markerOnly?: boolean;
}): SafeWritePendingCleanup {
	const controller = createRetainedFdController(params.retainedFd);
	const markerOnly = Boolean(params.markerOnly && params.txName);
	const primaryName = markerOnly ? params.txName! : params.displacedName;
	const secondaryTx = markerOnly ? null : params.txName;
	let effEntryDev = markerOnly ? (params.txEntryDev ?? null) : params.entryDev;
	let effEntryIno = markerOnly ? (params.txEntryIno ?? null) : params.entryIno;
	const fullPath = join(params.parentPath, primaryName);
	let displacedRemovedByUs = false;
	let cleaned = false;
	const entry: { -readonly [K in keyof SafeWritePendingCleanup]: SafeWritePendingCleanup[K] } = {
		path: fullPath,
		entryName: primaryName,
		txName: secondaryTx,
		...(markerOnly ? { markerOnly: true } : {}),
		parentDev: params.parentDev,
		parentIno: params.parentIno,
		entryDev: effEntryDev,
		entryIno: effEntryIno,
		txEntryDev: params.txEntryDev ?? null,
		txEntryIno: params.txEntryIno ?? null,
		retryCleanup: () => {
			if (cleaned) return;
			const fd = controller.getFd();
			if (fd < 0) {
				throw new Error(`Cleanup state for ${fullPath} was already disposed before removal completed`);
			}
			if (markerOnly) {
				runDarwinPerlMutation(DARWIN_CLEANUP_MARKER_ON_PARENT_PERL, fd, [
					params.parentDev,
					params.parentIno,
					primaryName,
					effEntryDev ?? "",
					effEntryIno ?? "",
					"1",
				]);
			} else if (displacedRemovedByUs && secondaryTx) {
				runDarwinPerlMutation(DARWIN_CLEANUP_MARKER_ON_PARENT_PERL, fd, [
					params.parentDev,
					params.parentIno,
					secondaryTx,
					params.txEntryDev ?? "",
					params.txEntryIno ?? "",
					"0",
				]);
			} else {
				try {
					runDarwinPerlMutation(DARWIN_CLEANUP_DISPLACED_ON_PARENT_PERL, fd, [
						params.parentDev,
						params.parentIno,
						primaryName,
						effEntryDev ?? "",
						effEntryIno ?? "",
						secondaryTx ?? "",
						"1",
						params.txEntryDev ?? "",
						params.txEntryIno ?? "",
					]);
				} catch (err) {
					const wrapperOnly = getVaultWrapperOnlyCleanupId(err);
					if (wrapperOnly) {
						effEntryDev = wrapperOnly.dev;
						effEntryIno = wrapperOnly.ino;
					}
					if (isTxUnlinkOnlyError(err)) {
						displacedRemovedByUs = true;
					}
					throw err;
				}
			}
			cleaned = true;
			pendingCleanupRegistry.delete(fullPath);
			controller.close();
		},
		disposeCleanupState: () => {
			pendingCleanupRegistry.delete(fullPath);
			controller.close();
		},
	};
	registerPendingCleanup(entry);
	return entry;
}

function buildVaultAbortCleanupError(params: {
	readonly payload: VaultAbortCleanupPayload;
	readonly cleanErr: unknown;
	readonly retainedFd: number;
	readonly parentPath: string;
	readonly parentDev: string;
	readonly parentIno: string;
}): SafeWriteAbortCleanupError {
	const cleanupError = params.cleanErr instanceof Error ? params.cleanErr : new Error(String(params.cleanErr));
	const markerOnly = !params.payload.vaultName && Boolean(params.payload.txName);
	const primaryName = markerOnly ? params.payload.txName! : params.payload.vaultName;
	const secondaryTx = markerOnly ? null : params.payload.txName;
	const pendingPath = join(params.parentPath, primaryName);
	const controller = createRetainedFdController(params.retainedFd);
	let vaultCleaned = markerOnly;
	let cleaned = false;
	const label = markerOnly ? "transaction marker" : "staged vault";
	const pendingDesc: { -readonly [K in keyof PersistedSafeWriteCleanup]: PersistedSafeWriteCleanup[K] } = {
		path: pendingPath,
		entryName: primaryName,
		txName: secondaryTx,
		...(markerOnly ? { markerOnly: true } : {}),
		parentDev: params.parentDev,
		parentIno: params.parentIno,
		entryDev: markerOnly ? params.payload.txDev : (params.payload.vaultDev || null),
		entryIno: markerOnly ? params.payload.txIno : (params.payload.vaultIno || null),
		txEntryDev: params.payload.txDev,
		txEntryIno: params.payload.txIno,
	};
	return new SafeWriteAbortCleanupError({
		message: `${params.payload.origError.message}; failed to clean ${label} ${pendingPath}: ${cleanupError.message}`,
		cancellationError: params.payload.origError,
		cleanupError,
		pendingCleanupPath: pendingPath,
		pendingCleanup: pendingDesc,
		retry: () => {
			if (cleaned) return;
			const fd = controller.getFd();
			if (fd < 0) {
				throw new Error(`Cleanup state for ${pendingDesc.path} was already disposed before ${label} removal`);
			}
			if (markerOnly) {
				runDarwinPerlMutation(DARWIN_CLEANUP_MARKER_ON_PARENT_PERL, fd, [
					params.parentDev,
					params.parentIno,
					primaryName,
					params.payload.txDev ?? "",
					params.payload.txIno ?? "",
					"1",
				]);
			} else {
				if (!vaultCleaned) {
					runDarwinPerlMutation(DARWIN_CLEANUP_VAULT_STAGE_ON_PARENT_PERL, fd, [
						params.parentDev,
						params.parentIno,
						params.payload.vaultName,
						params.payload.vaultDev,
						params.payload.vaultIno,
						params.payload.tempName,
						params.payload.tempDev ?? "",
						params.payload.tempIno ?? "",
						"1",
					]);
					vaultCleaned = true;
				}
				if (secondaryTx) {
					try {
						runDarwinPerlMutation(DARWIN_CLEANUP_MARKER_ON_PARENT_PERL, fd, [
							params.parentDev,
							params.parentIno,
							secondaryTx,
							params.payload.txDev ?? "",
							params.payload.txIno ?? "",
							"0",
						]);
					} catch (txErr) {
						throw Object.assign(
							txErr instanceof Error ? txErr : new Error(String(txErr)),
							{ txOnlyRemaining: true },
						);
					}
				}
			}
			cleaned = true;
			controller.close();
		},
		dispose: () => {
			controller.close();
		},
	});
}

function buildProcfsAbortCleanupError(params: {
	readonly preErr: unknown;
	readonly cleanErr: unknown;
	readonly retainedFd: number;
	readonly parentPath: string;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly tempName: string;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
}): SafeWriteAbortCleanupError {
	const cleanupError = params.cleanErr instanceof Error ? params.cleanErr : new Error(String(params.cleanErr));
	const pendingPath = join(params.parentPath, params.tempName);
	const controller = createRetainedFdController(params.retainedFd);
	let cleaned = false;
	return new SafeWriteAbortCleanupError({
		message: `${params.preErr instanceof Error ? params.preErr.message : String(params.preErr)}; failed to clean staged file ${pendingPath}: ${cleanupError.message}`,
		cancellationError: params.preErr,
		cleanupError,
		pendingCleanupPath: pendingPath,
		pendingCleanup: {
			path: pendingPath,
			entryName: params.tempName,
			txName: null,
			parentDev: params.parentDev,
			parentIno: params.parentIno,
			entryDev: params.entryDev,
			entryIno: params.entryIno,
		},
		retry: () => {
			if (cleaned) return;
			const fd = controller.getFd();
			if (fd < 0) {
				throw new Error(`Cleanup state for ${pendingPath} was already disposed before staged file removal`);
			}
			const pst = fstatSync(fd, { bigint: true });
			if (!pst.isDirectory() || String(pst.dev) !== params.parentDev || String(pst.ino) !== params.parentIno) {
				throw createUnlocatedCleanupError(
					`ENOENT: parent directory identity changed for '${pendingPath}'`,
					"parent_unlocated",
				);
			}
			const tempEntry = `/proc/self/fd/${fd}/${params.tempName}`;
			const est = lstatSync(tempEntry, { bigint: true, throwIfNoEntry: false });
			if (!est) {
				throw createUnlocatedCleanupError(
					`ENOENT: original staged file could not be located '${pendingPath}'`,
					"entry_missing",
				);
			}
			if (params.entryDev !== null && params.entryIno !== null) {
				if (String(est.dev) !== params.entryDev || String(est.ino) !== params.entryIno) {
					throw createUnlocatedCleanupError(
						`ENOENT: staged file identity changed at '${pendingPath}'`,
						"entry_replaced",
					);
				}
			}
			unlinkSync(tempEntry);
			cleaned = true;
			controller.close();
		},
		dispose: () => {
			controller.close();
		},
	});
}

function buildPerlAbortCleanupError(params: {
	readonly preErr: unknown;
	readonly cleanErr: unknown;
	readonly retainedFd: number;
	readonly parentPath: string;
	readonly parentDev: string;
	readonly parentIno: string;
	readonly tempName: string;
	readonly entryDev: string | null;
	readonly entryIno: string | null;
}): SafeWriteAbortCleanupError {
	const cleanupError = params.cleanErr instanceof Error ? params.cleanErr : new Error(String(params.cleanErr));
	const pendingPath = join(params.parentPath, params.tempName);
	const controller = createRetainedFdController(params.retainedFd);
	let cleaned = false;
	return new SafeWriteAbortCleanupError({
		message: `${params.preErr instanceof Error ? params.preErr.message : String(params.preErr)}; failed to clean staged file ${pendingPath}: ${cleanupError.message}`,
		cancellationError: params.preErr,
		cleanupError,
		pendingCleanupPath: pendingPath,
		pendingCleanup: {
			path: pendingPath,
			entryName: params.tempName,
			txName: null,
			parentDev: params.parentDev,
			parentIno: params.parentIno,
			entryDev: params.entryDev,
			entryIno: params.entryIno,
		},
		retry: () => {
			if (cleaned) return;
			const fd = controller.getFd();
			if (fd < 0) {
				throw new Error(`Cleanup state for ${pendingPath} was already disposed before staged file removal`);
			}
			runDarwinPerlMutation(DARWIN_CLEANUP_TEMP_ON_PARENT_PERL, fd, [
				params.parentDev,
				params.parentIno,
				params.tempName,
				params.entryDev ?? "",
				params.entryIno ?? "",
				"1",
			]);
			cleaned = true;
			controller.close();
		},
		dispose: () => {
			controller.close();
		},
	});
}

function locateDirectorySegmentsByIdentityWithinRoot(
	realRoot: string,
	targetDev: string,
	targetIno: string,
): readonly string[] | null {
	const rootSt = lstatSync(realRoot, { bigint: true, throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;
	if (String(rootSt.dev) === targetDev && String(rootSt.ino) === targetIno) {
		return [];
	}
	const seenIds = new Set<string>([`${String(rootSt.dev)}:${String(rootSt.ino)}`]);
	const queue: Array<{ readonly dirPath: string; readonly segs: readonly string[] }> = [
		{ dirPath: realRoot, segs: [] },
	];
	let visited = 0;
	while (queue.length > 0 && visited < 65_536) {
		const cur = queue.shift()!;
		visited += 1;
		let names: string[];
		try {
			names = readdirSync(cur.dirPath);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!isPlainSegment(name)) continue;
			const subPath = join(cur.dirPath, name);
			const st = lstatSync(subPath, { bigint: true, throwIfNoEntry: false });
			if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
			const nextSegs = [...cur.segs, name];
			if (String(st.dev) === targetDev && String(st.ino) === targetIno) {
				return nextSegs;
			}
			const idKey = `${String(st.dev)}:${String(st.ino)}`;
			if (seenIds.has(idKey)) continue;
			seenIds.add(idKey);
			queue.push({ dirPath: subPath, segs: nextSegs });
		}
	}
	return null;
}

export function disposeRegisteredPendingCleanup(desc: {
	readonly path?: string;
	readonly entryDev?: string | null;
	readonly entryIno?: string | null;
	readonly winEntryId?: string | null;
}): void {
	if (desc.path) {
		const byPath = pendingCleanupRegistry.get(desc.path);
		if (byPath) {
			byPath.disposeCleanupState();
		}
	}
	const wantPosixId = Boolean(desc.entryDev && desc.entryIno);
	const wantWinId = Boolean(desc.winEntryId);
	if (!wantPosixId && !wantWinId) return;
	for (const entry of [...pendingCleanupRegistry.values()]) {
		const matchesPosix =
			wantPosixId && entry.entryDev === desc.entryDev && entry.entryIno === desc.entryIno;
		const matchesWin = wantWinId && entry.winEntryId === desc.winEntryId;
		if (matchesPosix || matchesWin) {
			entry.disposeCleanupState();
		}
	}
}

export function inspectNativeDirectoryIdentity(
	rootDir: string,
	targetDir: string,
	brokerOverride?: Pick<Win32SafeWriteBroker, "send">,
): string | null {
	const { realRoot, parts } = resolveWithinSingleRoot(rootDir, targetDir, { allowRoot: true });
	const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
	if (brokerOverride) {
		const parsedRoot = parse(realRoot);
		const driveRoot = parsedRoot.root || sep;
		const winRootSegs = realRoot.slice(parsedRoot.root.length).split(/[\\/]+/).filter(Boolean);
		const res = brokerOverride.send(
			["INSPECT_DIR", b64(driveRoot), b64(winRootSegs.join("\n")), b64(parts.join("\n"))].join("\t"),
		);
		if (!res.ok || !res.text) return null;
		return Buffer.from(res.text.trim(), "base64").toString("utf8") || null;
	}
	const winPsExe = resolveWin32PowerShellExecutable();
	if (process.platform !== "win32" || !existsSync(winPsExe)) {
		return null;
	}
	const parsedRoot = parse(realRoot);
	if (!parsedRoot.root) return null;
	const winRootSegs = realRoot.slice(parsedRoot.root.length).split(/[\\/]+/).filter(Boolean);
	const broker = new Win32SafeWriteBroker(winPsExe);
	try {
		const res = broker.send(
			["INSPECT_DIR", b64(parsedRoot.root), b64(winRootSegs.join("\n")), b64(parts.join("\n"))].join("\t"),
		);
		if (!res.ok || !res.text) return null;
		return Buffer.from(res.text.trim(), "base64").toString("utf8") || null;
	} catch {
		return null;
	} finally {
		broker.dispose();
	}
}

export function retrySafeWriteCleanup(
	rootDir: string,
	pending: string | SafeWritePendingCleanup | SafeWriteResult | PersistedSafeWriteCleanup,
): void {
	if (typeof pending === "object" && pending !== null && "committed" in pending) {
		if (!pending.pendingCleanup && !pending.pendingCleanupPath) return;
		if (pending.pendingCleanup) {
			pending.pendingCleanup.retryCleanup();
			return;
		}
		retrySafeWriteCleanup(rootDir, pending.pendingCleanupPath!);
		return;
	}
	if (typeof pending === "object" && pending !== null && "retryCleanup" in pending && typeof pending.retryCleanup === "function") {
		pending.retryCleanup();
		return;
	}
	const pathStr = typeof pending === "string" ? pending : pending.path;
	const registered = pendingCleanupRegistry.get(pathStr);
	if (registered) {
		const compatible =
			typeof pending === "string" ||
			((!pending.entryName || pending.entryName === registered.entryName) &&
				Boolean(pending.markerOnly) === Boolean(registered.markerOnly) &&
				(pending.txName === undefined || pending.txName === registered.txName) &&
				(pending.entryDev === undefined || pending.entryDev === registered.entryDev) &&
				(pending.entryIno === undefined || pending.entryIno === registered.entryIno));
		if (compatible) {
			registered.retryCleanup();
			return;
		}
		registered.disposeCleanupState();
	}

	const desc: PersistedSafeWriteCleanup =
		typeof pending === "string"
			? { path: pending, entryName: parse(pending).base }
			: pending;
	retrySafeWriteCleanupByDescriptor(rootDir, desc);
	disposeRegisteredPendingCleanup(desc);
}

function retrySafeWriteCleanupByDescriptor(rootDir: string, desc: PersistedSafeWriteCleanup): void {
	const rootOnly = resolveWithinSingleRoot(rootDir, rootDir, { allowRoot: true });
	const realRoot = rootOnly.realRoot;
	const rootSegments = rootOnly.rootSegments;
	let parentParts: readonly string[];
	let entryName: string;
	try {
		const resolved = resolveWithinSingleRoot(rootDir, desc.path);
		if (resolved.parts.length === 0) {
			throw new OutsideRootError(`${desc.path} is the root itself`);
		}
		entryName = desc.entryName || resolved.parts[resolved.parts.length - 1]!;
		parentParts = resolved.parts.slice(0, -1);
	} catch (err) {
		if (err instanceof OutsideRootError && desc.parentDev && desc.parentIno && desc.entryName) {
			const givenRoot = resolve(rootDir);
			const resolvedTarget = resolve(desc.path);
			const relReal = relative(realRoot, resolvedTarget);
			const relGiven = relative(givenRoot, resolvedTarget);
			if (!isRelativeWithin(relReal) && !isRelativeWithin(relGiven)) {
				throw err;
			}
			entryName = desc.entryName;
			assertPlainSegment(entryName, realRoot);
			const located = locateDirectorySegmentsByIdentityWithinRoot(realRoot, desc.parentDev, desc.parentIno);
			if (located === null) {
				throw createUnlocatedCleanupError(
					`ENOENT: original parent directory for pending cleanup '${desc.path}' could not be located`,
					"parent_unlocated",
				);
			}
			parentParts = located;
		} else {
			throw err;
		}
	}
	assertPlainSegment(entryName, realRoot);

	if (desc.parentDev && desc.parentIno) {
		const candDir = parentParts.length === 0 ? realRoot : join(realRoot, ...parentParts);
		const candSt = lstatSync(candDir, { bigint: true, throwIfNoEntry: false });
		if (
			!candSt ||
			candSt.isSymbolicLink() ||
			!candSt.isDirectory() ||
			String(candSt.dev) !== desc.parentDev ||
			String(candSt.ino) !== desc.parentIno
		) {
			const located = locateDirectorySegmentsByIdentityWithinRoot(realRoot, desc.parentDev, desc.parentIno);
			if (located === null) {
				throw createUnlocatedCleanupError(
					`ENOENT: original parent directory for pending cleanup '${desc.path}' could not be located`,
					"parent_unlocated",
				);
			}
			parentParts = located;
		}
	}

	const isMarkerOnly = Boolean(desc.markerOnly);
	const markerExpDev = isMarkerOnly ? (desc.txEntryDev ?? desc.entryDev ?? null) : (desc.txEntryDev ?? null);
	const markerExpIno = isMarkerOnly ? (desc.txEntryIno ?? desc.entryIno ?? null) : (desc.txEntryIno ?? null);
	const markerExpWinId = isMarkerOnly ? (desc.winTxEntryId ?? desc.winEntryId ?? "") : (desc.winTxEntryId ?? "");

	if (process.platform === "darwin") {
		const slash = openTrustedSlashDirectory();
		try {
			if (isMarkerOnly) {
				runDarwinPerlMutation(DARWIN_CLEANUP_MARKER_FROM_SLASH_PERL, slash.fd, [
					String(slash.dev),
					String(slash.ino),
					desc.parentDev ?? "",
					desc.parentIno ?? "",
					entryName,
					markerExpDev ?? "",
					markerExpIno ?? "",
					"1",
					String(rootSegments.length),
					...rootSegments,
					...parentParts,
				]);
			} else {
				runDarwinPerlMutation(DARWIN_CLEANUP_DISPLACED_FROM_SLASH_PERL, slash.fd, [
					String(slash.dev),
					String(slash.ino),
					desc.parentDev ?? "",
					desc.parentIno ?? "",
					entryName,
					desc.entryDev ?? "",
					desc.entryIno ?? "",
					desc.txName ?? "",
					"1",
					markerExpDev ?? "",
					markerExpIno ?? "",
					String(rootSegments.length),
					...rootSegments,
					...parentParts,
				]);
			}
		} finally {
			closeSync(slash.fd);
		}
		return;
	}

	if (process.platform === "linux") {
		const anchored = openAnchoredPosixRoot(realRoot, rootSegments);
		let dirFd = anchored.fd;
		let ownsDirFd = false;
		try {
			for (const seg of parentParts) {
				assertPlainSegment(seg, realRoot);
				let nextFd: number;
				try {
					nextFd = openSync(
						`/proc/self/fd/${dirFd}/${seg}`,
						constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
					);
				} catch (err) {
					const code = errorCode(err);
					if (code === "ENOENT") {
						throw createUnlocatedCleanupError(
							`ENOENT: original parent directory for pending cleanup '${desc.path}' could not be located`,
							"parent_unlocated",
						);
					}
					if (code === "ELOOP" || code === "ENOTDIR") {
						throw new OutsideRootError(`${seg} is a link or not a directory`);
					}
					throw err;
				}
				if (ownsDirFd) closeSync(dirFd);
				dirFd = nextFd;
				ownsDirFd = true;
			}
			if (desc.parentDev && desc.parentIno) {
				const pst = fstatSync(dirFd, { bigint: true });
				if (String(pst.dev) !== desc.parentDev || String(pst.ino) !== desc.parentIno) {
					throw createUnlocatedCleanupError(
						`ENOENT: parent directory identity changed for '${desc.path}'`,
						"parent_unlocated",
					);
				}
			}
			if (isMarkerOnly) {
				unlinkMarkerRegularAtLinuxDirFd(dirFd, entryName, desc.path, markerExpDev, markerExpIno, true);
			} else {
				removeVerifiedDisplacedAtLinuxDirFd(
					dirFd,
					entryName,
					desc.path,
					desc.entryDev ?? null,
					desc.entryIno ?? null,
				);
				if (desc.txName) {
					try {
						unlinkMarkerRegularAtLinuxDirFd(
							dirFd,
							desc.txName,
							join(dirname(desc.path), desc.txName),
							markerExpDev,
							markerExpIno,
							false,
						);
					} catch (txErr) {
						if (errorCode(txErr) !== "ENOENT") {
							throw Object.assign(
								txErr instanceof Error ? txErr : new Error(String(txErr)),
								{ txOnlyRemaining: true },
							);
						}
					}
				}
			}
		} finally {
			if (ownsDirFd) {
				try {
					closeSync(dirFd);
				} catch {
					// Already closed.
				}
			}
			try {
				closeSync(anchored.fd);
			} catch {
				// Already closed.
			}
		}
		return;
	}

	const winPsExe = resolveWin32PowerShellExecutable();
	if (process.platform === "win32" && existsSync(winPsExe)) {
		const parsedRoot = parse(realRoot);
		const winRootSegs = realRoot.slice(parsedRoot.root.length).split(/[\\/]+/).filter(Boolean);
		const broker = new Win32SafeWriteBroker(winPsExe);
		try {
			const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
			const cmdLine = isMarkerOnly
				? [
						"CLEANUP_MARKER",
						b64(parsedRoot.root),
						b64(winRootSegs.join("\n")),
						b64(parentParts.join("\n")),
						b64(desc.winParentId ?? ""),
						b64(entryName),
						b64(markerExpWinId),
					].join("\t")
				: [
						"CLEANUP_BACKUP",
						b64(parsedRoot.root),
						b64(winRootSegs.join("\n")),
						b64(parentParts.join("\n")),
						b64(desc.winParentId ?? ""),
						b64(entryName),
						b64(desc.txName ?? ""),
						b64(desc.winEntryId ?? ""),
						...(markerExpWinId ? [b64(markerExpWinId)] : []),
					].join("\t");
			const res = broker.send(cmdLine);
			if (!res.ok) {
				if (res.error === "PARENT_NOT_LOCATED") {
					throw createUnlocatedCleanupError(
						`ENOENT: original parent directory for pending cleanup '${desc.path}' could not be located`,
						"parent_unlocated",
					);
				}
				if (res.error === "ENTRY_REPLACED") {
					throw createUnlocatedCleanupError(
						`ENOENT: pending cleanup entry identity changed '${desc.path}'`,
						"entry_replaced",
					);
				}
				if (res.error === "ENTRY_NOT_LOCATED" || res.error === "NOT_LOCATED") {
					throw createUnlocatedCleanupError(
						`ENOENT: pending cleanup entry could not be located '${desc.path}'`,
						"entry_missing",
					);
				}
				if (res.error === "TX_UNLINK_ERR") {
					throw Object.assign(
						new Error(`Failed to remove transaction marker for ${desc.path} (TX_UNLINK_ERR)`),
						{ txOnlyRemaining: true },
					);
				}
				throw new Error(`Failed to remove pending cleanup entry ${desc.path} (${res.error ?? "IO_ERR"})`);
			}
			return;
		} finally {
			broker.dispose();
		}
	}

	const resolvedParent = parentParts.length === 0 ? realRoot : join(realRoot, ...parentParts);
	const pst = lstatSync(resolvedParent, { bigint: true, throwIfNoEntry: false });
	if (!pst || pst.isSymbolicLink() || !pst.isDirectory()) {
		throw createUnlocatedCleanupError(
			`ENOENT: original parent directory for pending cleanup '${desc.path}' could not be located`,
			"parent_unlocated",
		);
	}
	const resolvedEntry = join(resolvedParent, entryName);
	const est = lstatSync(resolvedEntry, { bigint: true, throwIfNoEntry: false });
	if (!est) {
		throw createUnlocatedCleanupError(
			`ENOENT: pending cleanup entry could not be located '${desc.path}'`,
			"entry_missing",
		);
	}
	if (isMarkerOnly) {
		if (est.isSymbolicLink() || !est.isFile()) {
			throw createUnlocatedCleanupError(
				`ENOENT: pending cleanup entry identity changed '${desc.path}'`,
				"entry_replaced",
			);
		}
		if (markerExpDev && markerExpIno && (String(est.dev) !== markerExpDev || String(est.ino) !== markerExpIno)) {
			throw createUnlocatedCleanupError(
				`ENOENT: pending cleanup entry identity changed '${desc.path}'`,
				"entry_replaced",
			);
		}
		unlinkLeafNoFollowWin32(resolvedEntry);
		return;
	}
	if (desc.entryDev && desc.entryIno && (String(est.dev) !== desc.entryDev || String(est.ino) !== desc.entryIno)) {
		throw createUnlocatedCleanupError(
			`ENOENT: pending cleanup entry identity changed '${desc.path}'`,
			"entry_replaced",
		);
	}
	safeRemove(realRoot, resolvedEntry);
	const resolvedTx = desc.txName ? join(resolvedParent, desc.txName) : null;
	if (resolvedTx) {
		try {
			const tst = lstatSync(resolvedTx, { bigint: true, throwIfNoEntry: false });
			if (
				tst &&
				!tst.isSymbolicLink() &&
				tst.isFile() &&
				(!markerExpDev || !markerExpIno || (String(tst.dev) === markerExpDev && String(tst.ino) === markerExpIno))
			) {
				unlinkLeafNoFollowWin32(resolvedTx);
			}
		} catch (txErr) {
			if (errorCode(txErr) !== "ENOENT") {
				throw Object.assign(
					txErr instanceof Error ? txErr : new Error(String(txErr)),
					{ txOnlyRemaining: true },
				);
			}
		}
	}
}

const DARWIN_RECOVER_SUB_PERL = [
	"sub probe_tx_stage {",
	"  my ($dh, $tmp_name, $vault_name) = @_;",
	"  chdir($dh) or die $!;",
	"  my @tst = lstat($tmp_name);",
	"  if (@tst) {",
	"    return (1, \"$tst[0]:$tst[1]\", 0);",
	"  }",
	"  if (defined($vault_name) && $vault_name ne '') {",
	"    my $vdh;",
	"    if (sysopen($vdh, $vault_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"      chdir($vdh);",
	"      @tst = lstat($tmp_name);",
	"      chdir($dh) or do { close($vdh); die $!; };",
	"      close($vdh);",
	"      if (@tst) {",
	"        return (1, \"$tst[0]:$tst[1]\", 1);",
	"      }",
	"    }",
	"  }",
	"  return (0, '', 0);",
	"}",
	"sub clean_tx_stage {",
	"  my ($dh, $tmp_name, $vault_name, $exp_id) = @_;",
	"  chdir($dh) or die $!;",
	"  my @ptst = lstat($tmp_name);",
	"  if (@ptst && (!defined($exp_id) || $exp_id eq '' || \"$ptst[0]:$ptst[1]\" eq $exp_id)) {",
	"    my ($sdev, $sino) = defined($exp_id) && $exp_id ne '' ? split(/:/, $exp_id, 2) : ('', '');",
	"    eval { remove_at($dh, $tmp_name, 0, $sdev, $sino); };",
	"    chdir($dh) or die $!;",
	"  }",
	"  if (defined($vault_name) && $vault_name ne '') {",
	"    my $vdh;",
	"    if (sysopen($vdh, $vault_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"      chmod(0700, $vdh);",
	"      chdir($vdh);",
	"      my @vtst = lstat($tmp_name);",
	"      if (@vtst && (!defined($exp_id) || $exp_id eq '' || \"$vtst[0]:$vtst[1]\" eq $exp_id)) {",
	"        my ($sdev, $sino) = defined($exp_id) && $exp_id ne '' ? split(/:/, $exp_id, 2) : ('', '');",
	"        eval { remove_at($vdh, $tmp_name, 0, $sdev, $sino); };",
	"      }",
	"      chdir($dh) or do { close($vdh); die $!; };",
	"      close($vdh);",
	"      rmdir($vault_name);",
	"    }",
	"  }",
	"  my ($still_there) = probe_tx_stage($dh, $tmp_name, $vault_name);",
	"  if (!$still_there && defined($vault_name) && $vault_name ne '' && lstat($vault_name)) {",
	"    rmdir($vault_name);",
	"  }",
	"  return !$still_there;",
	"}",
	"sub clean_committed_in_parent {",
	"  my ($dh, $ctxf, $cdisp, $corig_id, $cvault, $ctmp) = @_;",
	"  chdir($dh) or die $!;",
	"  if (defined($cvault) && $cvault ne '' && $cdisp eq $cvault) {",
	"    my @vst = lstat($cvault);",
	"    if (!@vst) {",
	"      unlink($ctxf);",
	"      return;",
	"    }",
	"    my $vdh;",
	"    if (!sysopen($vdh, $cvault, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"      unlink($ctxf) if $!{ENOENT};",
	"      return;",
	"    }",
	"    chmod(0700, $vdh);",
	"    chdir($vdh);",
	"    my @iest = (defined($ctmp) && $ctmp ne '') ? lstat($ctmp) : ();",
	"    if (!@iest) {",
	"      chdir($dh) or do { close($vdh); die $!; };",
	"      close($vdh);",
	"      if (!defined($corig_id) || $corig_id eq '' || \"$vst[0]:$vst[1]\" eq $corig_id) {",
	"        rmdir($cvault);",
	"        unlink($ctxf) if !lstat($cvault);",
	"      }",
	"      return;",
	"    }",
	"    my $edev = '';",
	"    my $eino = '';",
	"    if (defined($corig_id) && $corig_id ne '') {",
	"      if (\"$iest[0]:$iest[1]\" ne $corig_id) {",
	"        chdir($dh);",
	"        close($vdh);",
	"        return;",
	"      }",
	"      ($edev, $eino) = split(/:/, $corig_id, 2);",
	"    }",
	"    my $vok = eval { remove_at($vdh, $ctmp, 0, $edev, $eino); 1; };",
	"    chdir($dh) or do { close($vdh); die $!; };",
	"    close($vdh);",
	"    rmdir($cvault);",
	"    if ($vok && !lstat($cvault)) {",
	"      unlink($ctxf);",
	"    }",
	"    return;",
	"  }",
	"  my @est = lstat($cdisp);",
	"  if (!@est) {",
	"    unlink($ctxf);",
	"    return;",
	"  }",
	"  my $edev = '';",
	"  my $eino = '';",
	"  if (defined($corig_id) && $corig_id ne '') {",
	"    if (\"$est[0]:$est[1]\" ne $corig_id) {",
	"      return;",
	"    }",
	"    ($edev, $eino) = split(/:/, $corig_id, 2);",
	"  }",
	"  my $ok = eval { remove_at($dh, $cdisp, 0, $edev, $eino); chdir($dh) or die $!; 1; };",
	"  chdir($dh) or die $!;",
	"  if ($ok && !lstat($cdisp)) {",
	"    unlink($ctxf);",
	"  }",
	"}",
	"sub release_lock_stack {",
	"  my ($dh, $locks_ref) = @_;",
	"  chdir($dh);",
	"  for (my $i = $#$locks_ref; $i >= 0; $i--) {",
	"    my ($fh, $lname) = @{$locks_ref->[$i]};",
	"    release_dest_lock($fh, $lname);",
	"  }",
	"}",
	"sub recover_in_parent {",
	"  my ($dh, $leaf, $primary_tag, $cand_tags_ref, $auth_pairs_ref) = @_;",
	"  chdir($dh) or die $!;",
	"  my @held_locks;",
	"  my $primary_lock = '.fht-lock-' . $primary_tag . '.lock';",
	"  my $primary_lfh = acquire_dest_lock($primary_lock);",
	"  push @held_locks, [$primary_lfh, $primary_lock];",
	"  my $outcome = 'missing';",
	"  eval {",
	"    my %cand_tag_set = map { $_ => 1 } @$cand_tags_ref;",
	"    $cand_tag_set{$primary_tag} = 1;",
	"    my %auth_pair_set = map { $_ => 1 } @$auth_pairs_ref;",
	"    $auth_pair_set{\"$primary_tag/$leaf\"} = 1;",
	"    my %locked_tags = ($primary_tag => 1);",
	"    my @all;",
	"    for my $round (0..3) {",
	"      opendir(my $dirh, '.') or die $!;",
	"      @all = grep { $_ ne '.' && $_ ne '..' } readdir($dirh);",
	"      closedir($dirh);",
	"      my %present_extra_tags;",
	"      for my $e (@all) {",
	"        if ($e =~ /\\A\\.fht-(?:tx|bak)-([0-9a-f]{12})-/s && !$locked_tags{$1} && $cand_tag_set{$1}) {",
	"          $present_extra_tags{$1} = 1;",
	"        } elsif ($e =~ /\\A\\.fht-lock-([0-9a-f]{12})\\.lock\\z/s && !$locked_tags{$1} && $cand_tag_set{$1}) {",
	"          $present_extra_tags{$1} = 1;",
	"        }",
	"      }",
	"      my @to_lock = sort keys %present_extra_tags;",
	"      last if !@to_lock;",
	"      for my $etag (@to_lock) {",
	"        my $elock = '.fht-lock-' . $etag . '.lock';",
	"        my $elfh = acquire_dest_lock($elock);",
	"        push @held_locks, [$elfh, $elock];",
	"        $locked_tags{$etag} = 1;",
	"      }",
	"      opendir(my $dirh2, '.') or die $!;",
	"      @all = grep { $_ ne '.' && $_ ne '..' } readdir($dirh2);",
	"      closedir($dirh2);",
	"    }",
	"    my %baks;",
	"    for my $e (@all) {",
	"      if ($e =~ /\\A\\.fht-bak-([0-9a-f]{12})-(.+)\\.tmp\\z/s && $cand_tag_set{$1}) {",
	"        $baks{$e} = 1;",
	"      }",
	"    }",
	"    my @lst = lstat($leaf);",
	"    my $leaf_exists = scalar(@lst) > 0 ? 1 : 0;",
	"    my $cur_leaf_id = $leaf_exists ? \"$lst[0]:$lst[1]\" : '';",
	"    my @displacing;",
	"    my @committed;",
	"    my @pre_disp;",
	"    my @planned_tx_updates;",
	"    my @empty_vaults;",
	"    my %recorded_baks;",
	"    my $corrupt_or_ambiguous = 0;",
	"    for my $e (@all) {",
	"      next unless $e =~ /\\A\\.fht-tx-([0-9a-f]{12})-(.+)\\.json\\z/s;",
	"      my ($file_tag, $tok) = ($1, $2);",
	"      next unless $cand_tag_set{$file_tag};",
	"      my $rec = read_and_validate_tx_record($e, \\%auth_pair_set, $file_tag, $tok);",
	"      if (!defined($rec)) {",
	"        $corrupt_or_ambiguous = 1;",
	"        next;",
	"      }",
	"      my ($f_leaf, $f_tag, $f_ph, $f_bak, $f_tmp, $f_orig, $f_staged, $f_atomic, $f_vault) = @$rec;",
	"      $recorded_baks{$f_bak} = 1;",
	"      if ($f_ph eq 'committed') {",
	"        push @committed, [$e, $f_bak, $f_orig, $f_vault, $f_tmp];",
	"        next;",
	"      }",
	"      my $has_ids = ($f_orig ne '' && $f_staged ne '') ? 1 : 0;",
	"      my ($tmp_exists, $cur_tmp_id, $tmp_in_vault) = probe_tx_stage($dh, $f_tmp, $f_vault);",
	"      my @bst = lstat($f_bak);",
	"      my $bak_exists = scalar(@bst) > 0 ? 1 : 0;",
	"      my $cur_bak_id = $bak_exists ? \"$bst[0]:$bst[1]\" : '';",
	"      if ($has_ids && $leaf_exists && $cur_leaf_id eq $f_orig && !$bak_exists && (!$tmp_exists || $cur_tmp_id eq $f_staged)) {",
	"        push @pre_disp, [$e, $f_tmp, $f_vault, $f_staged];",
	"      } elsif ($has_ids && $tmp_exists && $cur_tmp_id eq $f_orig && !$bak_exists && (!$leaf_exists || $cur_leaf_id ne $f_orig)) {",
	"        my $disp_target = $tmp_in_vault ? $f_vault : $f_tmp;",
	"        my $kept_vault = $tmp_in_vault ? $f_vault : '';",
	"        push @planned_tx_updates, [$f_leaf, $f_tag, $tok, $f_tmp, $disp_target, $e, 'committed', $f_orig, $f_staged, 1, '1', $kept_vault];",
	"        push @committed, [$e, $disp_target, $f_orig, $kept_vault, $f_tmp];",
	"      } elsif ($has_ids && $leaf_exists && $cur_leaf_id eq $f_staged && !$tmp_exists) {",
	"        if ($f_vault ne '') { push @empty_vaults, $f_vault; }",
	"        push @planned_tx_updates, [$f_leaf, $f_tag, $tok, $f_tmp, $f_bak, $e, 'committed', $f_orig, $f_staged, 1, '0', ''];",
	"        push @committed, [$e, $f_bak, $f_orig, '', $f_tmp];",
	"      } elsif (!$leaf_exists && $bak_exists && $tmp_exists && (!$has_ids || ($cur_bak_id eq $f_orig && $cur_tmp_id eq $f_staged))) {",
	"        push @displacing, [$e, $f_bak, $f_tmp, $f_vault, $f_orig, $f_staged, $f_leaf];",
	"      } else {",
	"        $corrupt_or_ambiguous = 1;",
	"      }",
	"    }",
	"    my $has_unrecorded = 0;",
	"    for my $b (keys %baks) { if (!$recorded_baks{$b}) { $has_unrecorded = 1; last; } }",
	"    if ($corrupt_or_ambiguous || $has_unrecorded || scalar(@displacing) > 1 || ($leaf_exists && scalar(@displacing) > 0)) {",
	"      $outcome = 'ambiguous';",
	"    } else {",
	"      for my $ev (@empty_vaults) {",
	"        chdir($dh); rmdir($ev);",
	"      }",
	"      for my $upd (@planned_tx_updates) {",
	"        eval { write_tx_record(@$upd); };",
	"      }",
	"      for my $p (@pre_disp) {",
	"        my ($ptxf, $ptmp, $pvault, $pstaged) = @$p;",
	"        if (clean_tx_stage($dh, $ptmp, $pvault, $pstaged)) { unlink($ptxf); }",
	"      }",
	"      if (!$leaf_exists) {",
	"        if (scalar(@displacing) == 1) {",
	"          my ($txf, $bakf, $tmpf, $vaultf, $orig_id, $staged_id, $rec_leaf) = @{$displacing[0]};",
	"          chdir($dh) or die $!;",
	"          rename($bakf, $rec_leaf) or die $!;",
	"          if (clean_tx_stage($dh, $tmpf, $vaultf, $staged_id)) { unlink($txf); }",
	"          for my $c (@committed) { clean_committed_in_parent($dh, @$c); }",
	"          $outcome = 'restored';",
	"        } else {",
	"          for my $c (@committed) { clean_committed_in_parent($dh, @$c); }",
	"          $outcome = 'missing';",
	"        }",
	"      } else {",
	"        for my $c (@committed) { clean_committed_in_parent($dh, @$c); }",
	"        $outcome = 'intact';",
	"      }",
	"    }",
	"    1;",
	"  } or do {",
	"    my $err = $@;",
	"    release_lock_stack($dh, \\@held_locks);",
	"    die $err;",
	"  };",
	"  release_lock_stack($dh, \\@held_locks);",
	"  print \"OUTCOME\\t$outcome\\n\";",
	"}",
].join("\n");

const DARWIN_RECOVER_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_WRONLY O_RDWR O_CREAT O_EXCL O_DIRECTORY O_NOFOLLOW O_NONBLOCK :flock);",
	DARWIN_WALK_FROM_SLASH_SUB_PERL,
	DARWIN_REMOVE_AT_SUB_PERL,
	DARWIN_VALIDATE_TX_SUB_PERL,
	DARWIN_PROMOTE_ONLY_SUB_PERL,
	DARWIN_RECOVER_SUB_PERL,
	"my ($slash_dev, $slash_ino, $primary_tag, $tag_count, @rest) = @ARGV;",
	"die \"OUTSIDE:args\\n\" if !defined($tag_count) || $tag_count < 1 || scalar(@rest) <= $tag_count;",
	"my @cand_tags = splice(@rest, 0, int($tag_count));",
	"my $pair_count = shift(@rest);",
	"die \"OUTSIDE:args\\n\" if !defined($pair_count) || $pair_count < 1 || scalar(@rest) <= $pair_count;",
	"my @auth_pairs = splice(@rest, 0, int($pair_count));",
	"my $root_count = shift(@rest);",
	"die \"OUTSIDE:args\\n\" if !defined($root_count) || $root_count < 0 || scalar(@rest) <= $root_count;",
	"my @root_segs = splice(@rest, 0, $root_count);",
	"my @parts = @rest;",
	"my $dh = walk_from_slash($slash_dev, $slash_ino, \\@root_segs);",
	"for (my $i = 0; $i < $#parts; $i++) {",
	"  my $seg = $parts[$i];",
	"  die \"OUTSIDE:$seg\\n\" if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  my $next;",
	"  if (!sysopen($next, $seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)) {",
	"    if ($!{ENOENT}) { close($dh); print \"OUTCOME\\tmissing\\n\"; exit 0; }",
	"    die \"OUTSIDE:$seg\\n\" if $!{ELOOP} || $!{ENOTDIR};",
	"    die $!;",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die $!;",
	"}",
	"my $leaf = $parts[$#parts];",
	"die \"OUTSIDE:$leaf\\n\" if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"recover_in_parent($dh, $leaf, $primary_tag, \\@cand_tags, \\@auth_pairs);",
	"close($dh);",
].join("\n");

const DARWIN_RECOVER_ON_PARENT_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_WRONLY O_RDWR O_CREAT O_EXCL O_DIRECTORY O_NOFOLLOW O_NONBLOCK :flock);",
	DARWIN_OPEN_INHERITED_ROOT_PERL,
	DARWIN_REMOVE_AT_SUB_PERL,
	DARWIN_VALIDATE_TX_SUB_PERL,
	DARWIN_PROMOTE_ONLY_SUB_PERL,
	DARWIN_RECOVER_SUB_PERL,
	"my ($exp_dev, $exp_ino, $leaf, $primary_tag, $tag_count, @rest) = @ARGV;",
	"die \"OUTSIDE:$leaf\\n\" if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"die \"OUTSIDE:args\\n\" if !defined($tag_count) || $tag_count < 1 || scalar(@rest) < $tag_count + 1;",
	"my @cand_tags = splice(@rest, 0, int($tag_count));",
	"my $pair_count = shift(@rest);",
	"die \"OUTSIDE:args\\n\" if !defined($pair_count) || $pair_count < 1 || scalar(@rest) != int($pair_count);",
	"my @auth_pairs = @rest;",
	"my $dh = open_anchored_root($exp_dev, $exp_ino);",
	"recover_in_parent($dh, $leaf, $primary_tag, \\@cand_tags, \\@auth_pairs);",
	"close($dh);",
].join("\n");

const MAX_TX_DISCOVERY_BYTES = 16_384;
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function peekTxLeafField(raw: string): string | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			parsed &&
			typeof parsed === "object" &&
			!Array.isArray(parsed) &&
			typeof (parsed as { leaf?: unknown }).leaf === "string"
		) {
			return (parsed as { leaf: string }).leaf;
		}
		return null;
	} catch {
		const m = /"leaf"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
		if (!m) return null;
		try {
			const val: unknown = JSON.parse(`"${m[1]}"`);
			return typeof val === "string" ? val : null;
		} catch {
			return null;
		}
	}
}

function collectPosixRecoveryCandidates(
	parentDirOrProcPath: string | null,
	parentDev: bigint | null,
	leafName: string,
	primaryTag: string,
	caseInsensitive: boolean,
): {
	readonly candidateTags: readonly string[];
	readonly authPairs: readonly string[];
} {
	if (!caseInsensitive) {
		return { candidateTags: [primaryTag], authPairs: [`${primaryTag}/${leafName}`] };
	}
	const seedTags = [
		primaryTag,
		computeSafeWriteLeafTag(leafName),
		computeSafeWriteLeafTag(leafName.normalize("NFC").toLowerCase()),
	];
	const tagSet = new Set<string>(seedTags);
	const authPairSet = new Set<string>();
	for (const st of seedTags) {
		authPairSet.add(`${st}/${leafName}`);
	}
	const targetFolded = foldSafeWriteCaseKey(leafName);
	if (parentDirOrProcPath) {
		let entries: string[] = [];
		try {
			entries = readdirSync(parentDirOrProcPath);
		} catch {
			entries = [];
		}
		const readBuf = Buffer.allocUnsafe(MAX_TX_DISCOVERY_BYTES + 1);
		for (const name of entries) {
			const m = /^\.fht-tx-([0-9a-f]{12})-(.+)\.json$/s.exec(name);
			if (!m) continue;
			const candTag = m[1]!;
			let fd = -1;
			try {
				fd = openSync(
					join(parentDirOrProcPath, name),
					constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
				);
				const st = fstatSync(fd);
				if (!st.isFile() || st.size <= 0 || st.size > MAX_TX_DISCOVERY_BYTES) continue;
				let total = 0;
				let readFailed = false;
				while (total <= MAX_TX_DISCOVERY_BYTES) {
					let n = 0;
					try {
						n = readSync(fd, readBuf, total, MAX_TX_DISCOVERY_BYTES + 1 - total, null);
					} catch (readErr) {
						if (errorCode(readErr) === "EINTR") continue;
						readFailed = true;
						break;
					}
					if (n === 0) break;
					total += n;
				}
				if (readFailed || total <= 0 || total > MAX_TX_DISCOVERY_BYTES || total !== st.size) continue;
				const raw = strictUtf8Decoder.decode(readBuf.subarray(0, total));
				const recLeaf = peekTxLeafField(raw);
				if (recLeaf && isPlainSegment(recLeaf)) {
					const equivalent =
						parentDev !== null
							? areNamesEquivalentInDirectory(parentDirOrProcPath, parentDev, recLeaf, leafName, true)
							: foldSafeWriteCaseKey(recLeaf) === targetFolded;
					if (equivalent) {
						const allowedForRec = computeAllowedSafeWriteTagsForLeaf(recLeaf, true);
						if (allowedForRec.includes(candTag)) {
							tagSet.add(candTag);
							for (const allowedTag of allowedForRec) {
								authPairSet.add(`${allowedTag}/${recLeaf}`);
							}
						}
					}
				}
			} catch {
				// Any malformed record under an already-matched tag is scanned and rejected by Perl.
			} finally {
				if (fd >= 0) {
					try {
						closeSync(fd);
					} catch {
						// Ignore double-close.
					}
				}
			}
		}
	}
	const extraTags = [...tagSet].filter((t) => t !== primaryTag).sort();
	return {
		candidateTags: [primaryTag, ...extraTags],
		authPairs: [...authPairSet],
	};
}

function recoverAtProcfsDirFd(
	dirFd: number,
	leafName: string,
	leafTag: string,
	caseInsensitive: boolean,
): "intact" | "restored" | "missing" | "ambiguous" {
	if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
		throw new Error("Safe write recovery requires kernel flock support (/usr/bin/perl with child-process permission).");
	}
	const pst = fstatSync(dirFd, { bigint: true });
	const { candidateTags, authPairs } = collectPosixRecoveryCandidates(
		`/proc/self/fd/${dirFd}`,
		pst.dev,
		leafName,
		leafTag,
		caseInsensitive,
	);
	const out = runDarwinPerlMutation(DARWIN_RECOVER_ON_PARENT_PERL, dirFd, [
		String(pst.dev),
		String(pst.ino),
		leafName,
		leafTag,
		String(candidateTags.length),
		...candidateTags,
		String(authPairs.length),
		...authPairs,
	]);
	return parseDarwinRecoverOutput(out);
}

function parseDarwinRecoverOutput(stdout: string): "intact" | "restored" | "missing" | "ambiguous" {
	const line = stdout.split(/\r?\n/).find((l) => l.startsWith("OUTCOME\t"));
	const val = line ? line.slice("OUTCOME\t".length).trim() : "missing";
	if (val === "intact" || val === "restored" || val === "ambiguous") return val;
	return "missing";
}

/**
 * Recovers an interrupted two-step directory-to-file replacement on platforms or filesystems
 * lacking an atomic file-directory exchange syscall. Uses handle-relative no-follow traversal,
 * serializes with active cooperating transactions on the same destination via per-destination
 * kernel `flock` / NT exclusive lock handles and in-process parent-write tracking, selects backups
 * strictly from durable `.fht-tx-<leafTag>-<token>.json` transaction phase records (`displacing`
 * vs `committed`), refuses to resurrect committed backups of an intentionally removed destination,
 * and preserves all candidates untouched (`"ambiguous"`) whenever backup ownership is ambiguous.
 *
 * Supported writer boundary: shares the `safeWriteBytes` concurrency boundary (cooperating
 * same-UID callers + non-cooperating other-UID/GID processes in shared parent directories;
 * uncooperative processes sharing the caller's POSIX effective UID share its kernel DAC principal).
 */
export function recoverInterruptedSafeWrite(
	rootDir: string,
	targetPath: string,
): "intact" | "restored" | "missing" | "ambiguous" {
	const { realRoot, rootSegments, checked, parts } = resolveWithinSingleRoot(rootDir, targetPath);
	if (parts.length === 0) {
		throw new OutsideRootError(`${targetPath} is the root itself`);
	}
	const leafName = parts[parts.length - 1]!;
	assertPlainSegment(leafName, realRoot);
	const { caseInsensitive, leafTag, destKey, parentExists } = resolveDestinationEquivalence(realRoot, parts);
	if (!parentExists && (activeDestinationCounts.get(destKey) ?? 0) > 0) {
		throw Object.assign(new Error(`EBUSY: active safe write transaction in progress for '${checked}'`), {
			code: "EBUSY",
		});
	}

	if (process.platform === "linux") {
		if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
			throw new Error("Safe write recovery requires kernel flock support (/usr/bin/perl with child-process permission).");
		}
		const anchored = openAnchoredPosixRoot(realRoot, rootSegments);
		let dirFd = anchored.fd;
		let ownsDirFd = false;
		try {
			for (let i = 0; i < parts.length - 1; i += 1) {
				const seg = parts[i]!;
				assertPlainSegment(seg, realRoot);
				let nextFd: number;
				try {
					nextFd = openSync(
						`/proc/self/fd/${dirFd}/${seg}`,
						constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
					);
				} catch (err) {
					const code = errorCode(err);
					if (code === "ENOENT") return "missing";
					if (code === "ELOOP" || code === "ENOTDIR") {
						throw new OutsideRootError(`${join(realRoot, ...parts.slice(0, i + 1))} is a link or not a directory`);
					}
					throw err;
				}
				if (ownsDirFd) closeSync(dirFd);
				dirFd = nextFd;
				ownsDirFd = true;
			}
			const pStat = fstatSync(dirFd, { bigint: true });
			if (hasActiveParentWriteConflict(pStat.dev, pStat.ino, `/proc/self/fd/${dirFd}`, leafName, caseInsensitive)) {
				throw Object.assign(new Error(`EBUSY: active safe write transaction in progress for '${checked}'`), {
					code: "EBUSY",
				});
			}
			return recoverAtProcfsDirFd(dirFd, leafName, leafTag, caseInsensitive);
		} finally {
			if (ownsDirFd) {
				try {
					closeSync(dirFd);
				} catch {
					// Already closed.
				}
			}
			try {
				closeSync(anchored.fd);
			} catch {
				// Already closed.
			}
		}
	}

	if (process.platform === "darwin") {
		let candidateParent: string | null = realRoot;
		for (let i = 0; i < parts.length - 1; i += 1) {
			const nextDir = join(candidateParent, parts[i]!);
			const st = lstatSync(nextDir, { bigint: true, throwIfNoEntry: false });
			if (!st) {
				candidateParent = null;
				break;
			}
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new OutsideRootError(`${nextDir} is a link or not a directory`);
			}
			candidateParent = nextDir;
		}
		let candidateParentDev: bigint | null = null;
		if (candidateParent !== null) {
			const pSt = lstatSync(candidateParent, { bigint: true, throwIfNoEntry: false });
			if (pSt && !pSt.isSymbolicLink() && pSt.isDirectory()) {
				candidateParentDev = pSt.dev;
				if (hasActiveParentWriteConflict(pSt.dev, pSt.ino, candidateParent, leafName, caseInsensitive)) {
					throw Object.assign(new Error(`EBUSY: active safe write transaction in progress for '${checked}'`), {
						code: "EBUSY",
					});
				}
			}
		}
		const { candidateTags, authPairs } = collectPosixRecoveryCandidates(
			candidateParent,
			candidateParentDev,
			leafName,
			leafTag,
			caseInsensitive,
		);
		const slash = openTrustedSlashDirectory();
		try {
			const out = runDarwinPerlMutation(DARWIN_RECOVER_FROM_SLASH_PERL, slash.fd, [
				String(slash.dev),
				String(slash.ino),
				leafTag,
				String(candidateTags.length),
				...candidateTags,
				String(authPairs.length),
				...authPairs,
				String(rootSegments.length),
				...rootSegments,
				...parts,
			]);
			return parseDarwinRecoverOutput(out);
		} finally {
			closeSync(slash.fd);
		}
	}

	const winPsExe = resolveWin32PowerShellExecutable();
	if (process.platform === "win32" && existsSync(winPsExe)) {
		if (parentExists) {
			const winParentDir = dirname(checked);
			const winPst = lstatSync(winParentDir, { bigint: true, throwIfNoEntry: false });
			if (
				winPst &&
				!winPst.isSymbolicLink() &&
				winPst.isDirectory() &&
				hasActiveParentWriteConflict(winPst.dev, winPst.ino, winParentDir, leafName, caseInsensitive)
			) {
				throw Object.assign(new Error(`EBUSY: active safe write transaction in progress for '${checked}'`), {
					code: "EBUSY",
				});
			}
		}
		const parsedRoot = parse(realRoot);
		const winRootSegs = realRoot.slice(parsedRoot.root.length).split(/[\\/]+/).filter(Boolean);
		const parentSegs = parts.slice(0, -1);
		const broker = new Win32SafeWriteBroker(winPsExe);
		try {
			const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
			const res = broker.send(
				[
					"RECOVER",
					b64(parsedRoot.root),
					b64(winRootSegs.join("\n")),
					b64(parentSegs.join("\n")),
					b64(leafName),
				].join("\t"),
			);
			if (!res.ok) {
				if (res.error === "OUTSIDE") throw new OutsideRootError(`${checked} lies outside ${realRoot}`);
				if (res.error === "EACCES") {
					throw Object.assign(new Error(`EACCES: permission denied, recover '${checked}'`), {
						code: "EACCES",
					});
				}
				if (res.error === "EBUSY") {
					throw Object.assign(new Error(`EBUSY: active safe write transaction in progress for '${checked}'`), {
						code: "EBUSY",
					});
				}
				throw new Error(`Failed to recover safe write state for ${checked} (${res.error ?? "IO_ERR"})`);
			}
			const val = (res.text ?? "missing").trim();
			if (val === "intact" || val === "restored" || val === "ambiguous") return val;
			return "missing";
		} finally {
			broker.dispose();
		}
	}

	let curDir = realRoot;
	for (let i = 0; i < parts.length - 1; i += 1) {
		const seg = parts[i]!;
		assertPlainSegment(seg, realRoot);
		curDir = join(curDir, seg);
		const st = lstatSync(curDir, { throwIfNoEntry: false });
		if (!st) return "missing";
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new OutsideRootError(`${curDir} is a link or not a directory`);
		}
	}
	const parentSt = lstatSync(curDir, { bigint: true, throwIfNoEntry: false });
	if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
		throw new OutsideRootError(`${curDir} is not a directory`);
	}
	if (hasActiveParentWriteConflict(parentSt.dev, parentSt.ino, curDir, leafName, caseInsensitive)) {
		throw Object.assign(new Error(`EBUSY: active safe write transaction in progress for '${checked}'`), {
			code: "EBUSY",
		});
	}
	let heldParentFd: number;
	try {
		heldParentFd = openSync(
			curDir,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
		);
	} catch {
		throw new Error("Safe write recovery requires an open parent directory descriptor.");
	}
	try {
		const fst = fstatSync(heldParentFd, { bigint: true });
		if (!fst.isDirectory() || fst.dev !== parentSt.dev || fst.ino !== parentSt.ino) {
			throw new OutsideRootError(`${curDir} changed during recovery`);
		}
		const method = probeHeldParentCapability(heldParentFd, parentSt.dev, parentSt.ino);
		if (method === null) {
			throw new Error("Safe write recovery requires a usable directory-handle primitive.");
		}
		if (method === "procfs") {
			return recoverAtProcfsDirFd(heldParentFd, leafName, leafTag, caseInsensitive);
		}
		const { candidateTags, authPairs } = collectPosixRecoveryCandidates(
			curDir,
			parentSt.dev,
			leafName,
			leafTag,
			caseInsensitive,
		);
		const out = runDarwinPerlMutation(DARWIN_RECOVER_ON_PARENT_PERL, heldParentFd, [
			String(parentSt.dev),
			String(parentSt.ino),
			leafName,
			leafTag,
			String(candidateTags.length),
			...candidateTags,
			String(authPairs.length),
			...authPairs,
		]);
		return parseDarwinRecoverOutput(out);
	} finally {
		try {
			closeSync(heldParentFd);
		} catch {
			// Already closed.
		}
	}
}

/**
 * Writes `data` to `targetPath` under `rootDir` as a regular file using handle-relative
 * no-follow parent creation and descriptor-only permission application.
 *
 * Visibility & recovery contract:
 * - Regular-file (and POSIX symlink) replacement is single-rename atomic (`atomicVisibility: true`).
 * - Directory-to-file replacement uses an atomic kernel exchange (`renameatx_np(..., RENAME_SWAP)`
 *   on macOS, `renameat2(..., RENAME_EXCHANGE)` on Linux) wherever supported (`atomicVisibility: true`).
 * - Where the OS or filesystem lacks atomic file-directory exchange (such as Windows NTFS or
 *   non-exchange mounts), directory-to-file replacement uses two renames (`atomicVisibility: false`)
 *   tracked by a durable `.fht-tx-<leafTag>-<token>.json` transaction record, so concurrent readers
 *   may briefly observe `ENOENT` between renames and `recoverInterruptedSafeWrite(rootDir, targetPath)`
 *   deterministically recovers an interruption between renames.
 * - File promotion is acknowledged separately from bounded post-commit backup cleanup: post-commit
 *   cleanup failure or timeout never throws a failed-write error, instead returning
 *   `{ committed: true, pendingCleanupPath, pendingCleanup, cleanupError }` for retry via `retrySafeWriteCleanup`.
 *
 * Supported concurrent-writer boundary:
 * - Cooperating concurrent writers (across threads and processes, including under the same UID)
 *   are serialized per-destination via kernel `flock` (`.fht-lock-<leafTag>.lock`) / Windows NT
 *   exclusive lock handles plus in-process parent-write tracking. Pre-vault replacement or
 *   hard-linking of `.fht-safe-<token>.tmp` in the shared parent directory is rejected fail-closed
 *   (`STAGE_REPLACED`, enforcing `(dev, ino)` identity and `st_nlink === 1` on an open `O_NOFOLLOW`
 *   descriptor inside an exclusive `0700`/`0500` `euid`-owned vault directory).
 * - Non-cooperating writers running under other UIDs/GIDs in shared or group-writable parent
 *   directories cannot traverse or mutate the `0700` `euid`-owned vault directory on POSIX, and
 *   cannot access the `ShareAccess = 0` handle-bound staged file on Windows NT.
 * - On unprivileged POSIX, discretionary access control (`0700`/`0500`) applies per effective UID
 *   across all processes of that UID and POSIX `renameat*` lacks an fd-source `frenameat` syscall
 *   (requiring owner-write on the source directory descriptor at the instant of rename); therefore,
 *   uncooperative/adversarial processes running under the same POSIX effective UID share the
 *   caller's kernel DAC principal and are outside unprivileged POSIX DAC isolation.
 */
export function safeWriteBytes(
	rootDir: string,
	targetPath: string,
	data: Uint8Array,
	options?: {
		readonly mode?: number;
		readonly onBeforeMutate?: () => void;
		readonly cleanupTimeoutMs?: number;
	},
): SafeWriteResult {
	const { realRoot, rootSegments, checked, parts } = resolveWithinSingleRoot(rootDir, targetPath);
	if (parts.length === 0) {
		throw new OutsideRootError(`${targetPath} is the root itself`);
	}
	const leafName = parts[parts.length - 1]!;
	assertPlainSegment(leafName, realRoot);
	const { leafTag, destKey, parentExists, deepestDir, deepestSt } = resolveDestinationEquivalence(realRoot, parts);
	const token = randomUUID().slice(0, 8);
	const tempName = `.fht-safe-${token}.tmp`;
	const backupName = `.fht-bak-${leafTag}-${token}.tmp`;
	const txName = `.fht-tx-${leafTag}-${token}.json`;
	const cleanupTimeoutMs =
		typeof options?.cleanupTimeoutMs === "number" && options.cleanupTimeoutMs > 0
			? options.cleanupTimeoutMs
			: 30_000;
	const enteredKeys: string[] = [];
	const parentCleanups: Array<() => void> = [];
	if (parentExists) {
		parentCleanups.push(enterActiveParentWrite(deepestSt.dev, deepestSt.ino, deepestDir, leafName));
	} else {
		enteredKeys.push(destKey);
		enterActiveDestination(destKey);
	}
	const registerResolvedParentWrite = (pDev: bigint, pIno: bigint, pDirPath: string): void => {
		parentCleanups.push(enterActiveParentWrite(pDev, pIno, pDirPath, leafName));
	};
	try {
		if (process.platform === "linux") {
			if (!existsSync("/usr/bin/perl") || !hasChildProcessPermission()) {
				throw new Error("Safe atomic write requires kernel flock support before staging.");
			}
			const anchored = openAnchoredPosixRoot(realRoot, rootSegments);
			let dirFd = anchored.fd;
			let ownsDirFd = false;
			let retainDirFd = false;
			try {
				for (let i = 0; i < parts.length - 1; i += 1) {
					const seg = parts[i]!;
					assertPlainSegment(seg, realRoot);
					try {
						mkdirSync(`/proc/self/fd/${dirFd}/${seg}`);
					} catch (err) {
						if (errorCode(err) !== "EEXIST") throw err;
					}
					let nextFd: number;
					try {
						nextFd = openSync(
							`/proc/self/fd/${dirFd}/${seg}`,
							constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
						);
					} catch (err) {
						const code = errorCode(err);
						if (code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT") {
							throw new OutsideRootError(`${join(realRoot, ...parts.slice(0, i + 1))} is a link or not a directory`);
						}
						throw err;
					}
					if (ownsDirFd) closeSync(dirFd);
					dirFd = nextFd;
					ownsDirFd = true;
				}
				const dirStat = fstatSync(dirFd, { bigint: true });
				if (!dirStat.isDirectory()) {
					throw new OutsideRootError(`${dirname(checked)} is not a directory`);
				}
				registerResolvedParentWrite(dirStat.dev, dirStat.ino, `/proc/self/fd/${dirFd}`);
				const tempEntry = `/proc/self/fd/${dirFd}/${tempName}`;
				const leafEntry = `/proc/self/fd/${dirFd}/${leafName}`;
				let mode = options?.mode;
				if (mode === undefined) {
					const init = lstatSync(leafEntry, { throwIfNoEntry: false });
					if (init && init.isFile() && !init.isSymbolicLink()) {
						mode = init.mode & 0o777;
					}
				}
				const tempFd = openSync(
					tempEntry,
					constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
					mode !== undefined ? ((mode & 0o7777) | 0o600) : 0o666,
				);
				let stagedEntryDev: string | null = null;
				let stagedEntryIno: string | null = null;
				let commitAttempted = false;
				let committed = false;
				let tempFdOpen = true;
				try {
					writeFileSync(tempFd, data);
					const tst = fstatSync(tempFd, { bigint: true });
					if (mode !== undefined) {
						fchmodSync(tempFd, mode);
						if ((mode & 0o400) === 0) {
							fchmodSync(tempFd, (mode & 0o7777) | 0o400);
						}
					} else if ((Number(tst.mode) & 0o400) === 0) {
						mode = Number(tst.mode) & 0o777;
						fchmodSync(tempFd, mode | 0o400);
					}
					stagedEntryDev = String(tst.dev);
					stagedEntryIno = String(tst.ino);
					const linuxWatcherPid = options?.onBeforeMutate
						? spawnLinuxCallbackStageWatcher({
								dirFd,
								tempFd,
								dirDev: String(dirStat.dev),
								dirIno: String(dirStat.ino),
								stagedDev: stagedEntryDev,
								stagedIno: stagedEntryIno,
								tempName,
								txName,
							})
						: null;
					try {
						if (options?.onBeforeMutate) {
							options.onBeforeMutate();
							let checkFd = anchored.fd;
							let ownsCheckFd = false;
							try {
								for (let i = 0; i < parts.length - 1; i += 1) {
									const seg = parts[i]!;
									let nextFd: number;
									try {
										nextFd = openSync(
											`/proc/self/fd/${checkFd}/${seg}`,
											constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
										);
									} catch (err) {
										const code = errorCode(err);
										if (code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT") {
											throw new OutsideRootError(`${join(realRoot, ...parts.slice(0, i + 1))} is a link or not a directory`);
										}
										throw err;
									}
									if (ownsCheckFd) closeSync(checkFd);
									checkFd = nextFd;
									ownsCheckFd = true;
								}
								const checkStat = fstatSync(checkFd, { bigint: true });
								if (!checkStat.isDirectory() || checkStat.dev !== dirStat.dev || checkStat.ino !== dirStat.ino) {
									throw new OutsideRootError(`${dirname(checked)} changed during write`);
								}
							} finally {
								if (ownsCheckFd) {
									try {
										closeSync(checkFd);
									} catch {
										// Already closed.
									}
								}
							}
						}
						commitAttempted = true;
						const promoted = promoteOnlyAtProcfsDirFd(
							dirFd,
							tempName,
							leafName,
							backupName,
							txName,
							leafTag,
							`${stagedEntryDev}:${stagedEntryIno}`,
							mode,
						);
						committed = true;
						tempFdOpen = false;
						closeSync(tempFd);
						terminateStagedKeeper(linuxWatcherPid);
						if (!promoted.displacedName) {
							return {
								committed: true,
								atomicVisibility: promoted.atomicVisibility,
								pendingCleanupPath: null,
								pendingCleanup: null,
								cleanupError: null,
							};
						}
						const cleanupDeadlineMs = performance.now() + cleanupTimeoutMs;
						let displacedRemoved = false;
						try {
							removeVerifiedDisplacedAtLinuxDirFd(
								dirFd,
								promoted.displacedName,
								join(dirname(checked), promoted.displacedName),
								promoted.entryDev,
								promoted.entryIno,
								cleanupDeadlineMs,
							);
							displacedRemoved = true;
						if (promoted.txName) {
							checkCleanupDeadline(cleanupDeadlineMs, promoted.txName);
							unlinkMarkerRegularAtLinuxDirFd(
								dirFd,
								promoted.txName,
								join(dirname(checked), promoted.txName),
								promoted.txEntryDev,
								promoted.txEntryIno,
								false,
							);
						}
						return {
							committed: true,
							atomicVisibility: promoted.atomicVisibility,
							pendingCleanupPath: null,
							pendingCleanup: null,
							cleanupError: null,
						};
					} catch (cleanErr) {
						const wrapperOnly = getVaultWrapperOnlyCleanupId(cleanErr);
						const retainedFd = ownsDirFd
							? dirFd
							: openSync(`/proc/self/fd/${dirFd}`, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
						if (ownsDirFd) retainDirFd = true;
						const pendingCleanup = buildProcfsPendingCleanup({
							retainedFd,
							parentPath: dirname(checked),
							parentDev: String(dirStat.dev),
							parentIno: String(dirStat.ino),
							displacedName: promoted.displacedName,
							txName: promoted.txName,
							entryDev: wrapperOnly ? wrapperOnly.dev : promoted.entryDev,
							entryIno: wrapperOnly ? wrapperOnly.ino : promoted.entryIno,
							txEntryDev: promoted.txEntryDev,
							txEntryIno: promoted.txEntryIno,
							markerOnly: displacedRemoved,
						});
						return {
							committed: true,
							atomicVisibility: promoted.atomicVisibility,
							pendingCleanupPath: pendingCleanup.path,
							pendingCleanup,
							cleanupError: cleanErr instanceof Error ? cleanErr : new Error(String(cleanErr)),
						};
					}
					} finally {
						terminateStagedKeeper(linuxWatcherPid);
					}
				} catch (preErr) {
					if (tempFdOpen) {
						tempFdOpen = false;
						try {
							closeSync(tempFd);
						} catch {
							// Already closed.
						}
					}
					const vaultPayload = !committed ? getVaultAbortCleanupPayload(preErr) : null;
					if (vaultPayload) {
						const retainedFd = ownsDirFd
							? dirFd
							: openSync(`/proc/self/fd/${dirFd}`, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
						if (ownsDirFd) retainDirFd = true;
						throw buildVaultAbortCleanupError({
							payload: vaultPayload,
							cleanErr: preErr,
							retainedFd,
							parentPath: dirname(checked),
							parentDev: String(dirStat.dev),
							parentIno: String(dirStat.ino),
						});
					}
					if (!committed) {
						const txSt = commitAttempted
							? lstatSync(`/proc/self/fd/${dirFd}/${txName}`, { throwIfNoEntry: false })
							: undefined;
						const txPresent = Boolean(txSt && !txSt.isSymbolicLink() && txSt.isFile());
						if (!txPresent) {
							const curTmp = lstatSync(tempEntry, { bigint: true, throwIfNoEntry: false });
							const matchesStaged =
								curTmp === undefined ||
								(!curTmp.isSymbolicLink() &&
									curTmp.isFile() &&
									(stagedEntryDev === null ||
										(String(curTmp.dev) === stagedEntryDev && String(curTmp.ino) === stagedEntryIno)));
							if (matchesStaged) {
								try {
									unlinkViaHeldParentFd("procfs", dirFd, tempName);
								} catch (cleanErr) {
									const retainedFd = ownsDirFd
										? dirFd
										: openSync(`/proc/self/fd/${dirFd}`, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
									if (ownsDirFd) retainDirFd = true;
									throw buildProcfsAbortCleanupError({
										preErr,
										cleanErr,
										retainedFd,
										parentPath: dirname(checked),
										parentDev: String(dirStat.dev),
										parentIno: String(dirStat.ino),
										tempName,
										entryDev: stagedEntryDev,
										entryIno: stagedEntryIno,
									});
								}
							}
						}
					}
					throw preErr;
				}
			} finally {
				if (ownsDirFd && !retainDirFd) {
					try {
						closeSync(dirFd);
					} catch {
						// Already closed.
					}
				}
				try {
					closeSync(anchored.fd);
				} catch {
					// Already closed.
				}
			}
		}

		if (process.platform === "darwin") {
			const parentParts = parts.slice(0, -1);
			const parentPath = parentParts.length === 0 ? realRoot : join(realRoot, ...parentParts);
			const parentSegments = [...rootSegments, ...parentParts];
			if (!options?.onBeforeMutate) {
				const receipt = openAnonymousStageReceiptFd(token);
				let slash: ReturnType<typeof openTrustedSlashDirectory> | null = null;
				let promoted: ParsedDarwinPromotion | null = null;
				let reconciledParent: ReturnType<typeof openAnchoredPosixRoot> | null = null;
				try {
					slash = openTrustedSlashDirectory();
					const out = runDarwinPerlMutation(
						DARWIN_SAFE_WRITE_FROM_SLASH_PERL,
						slash.fd,
						[
							String(slash.dev),
							String(slash.ino),
							receipt.id,
							options?.mode === undefined ? "" : String(options.mode),
							tempName,
							backupName,
							txName,
							leafTag,
							token,
							"1",
							String(linuxRenameat2SyscallNumber() ?? 0),
							String(rootSegments.length),
							...rootSegments,
							...parts,
						],
						data,
						undefined,
						[receipt.fd],
					);
					promoted = parseDarwinPromotionOutput(out);
				} catch (noCbErr) {
					if (errorCode(noCbErr) === "ETIMEDOUT") {
						const receiptStagedId = readStageReceiptId(receipt.fd);
						try {
							reconciledParent = openAnchoredPosixRoot(parentPath, parentSegments);
							promoted = tryReconcileTimedOutPromotionOnParent({
								parentFd: reconciledParent.fd,
								parentDev: String(reconciledParent.dev),
								parentIno: String(reconciledParent.ino),
								txName,
								leafName,
								leafTag,
								token,
								backupName,
								...(receiptStagedId ? { expectedStagedId: receiptStagedId } : {}),
							});
							if (!promoted && receiptStagedId) {
								const [rDev = "", rIno = ""] = receiptStagedId.split(":", 2);
								try {
									runDarwinPerlMutation(DARWIN_CLEANUP_TEMP_ON_PARENT_PERL, reconciledParent.fd, [
										String(reconciledParent.dev),
										String(reconciledParent.ino),
										tempName,
										rDev,
										rIno,
										"0",
										txName,
									]);
								} catch {
									// Best-effort unpromoted stage cleanup on helper timeout.
								}
							}
						} catch {
							// Parent directory not created or unavailable before timeout; rethrow original timeout below.
						}
						if (!promoted && reconciledParent) {
							try {
								closeSync(reconciledParent.fd);
							} catch {
								// Already closed.
							}
							reconciledParent = null;
						}
					}
					if (!promoted) {
						const vaultPayload = getVaultAbortCleanupPayload(noCbErr);
						if (vaultPayload) {
							const anchoredAbortParent = openAnchoredPosixRoot(parentPath, parentSegments);
							throw buildVaultAbortCleanupError({
								payload: vaultPayload,
								cleanErr: noCbErr,
								retainedFd: anchoredAbortParent.fd,
								parentPath,
								parentDev: String(anchoredAbortParent.dev),
								parentIno: String(anchoredAbortParent.ino),
							});
						}
						throw noCbErr;
					}
				} finally {
					try {
						closeSync(receipt.fd);
					} catch {
						// Already closed.
					}
					if (slash) {
						try {
							closeSync(slash.fd);
						} catch {
							// Already closed.
						}
					}
				}
				if (!promoted.displaced) {
					if (reconciledParent) {
						try {
							closeSync(reconciledParent.fd);
						} catch {
							// Already closed.
						}
					}
					return {
						committed: true,
						atomicVisibility: promoted.atomicVisibility,
						pendingCleanupPath: null,
						pendingCleanup: null,
						cleanupError: null,
					};
				}
				const anchoredParent = reconciledParent ?? openAnchoredPosixRoot(parentPath, parentSegments);
				let retainParent = false;
				try {
					try {
						runDarwinPerlMutation(
							DARWIN_CLEANUP_DISPLACED_ON_PARENT_PERL,
							anchoredParent.fd,
							[
								promoted.parentDev || String(anchoredParent.dev),
								promoted.parentIno || String(anchoredParent.ino),
								promoted.displaced,
								promoted.entryDev ?? "",
								promoted.entryIno ?? "",
								promoted.txName ?? "",
								"0",
								promoted.txEntryDev ?? "",
								promoted.txEntryIno ?? "",
							],
							undefined,
							cleanupTimeoutMs,
						);
						return {
							committed: true,
							atomicVisibility: promoted.atomicVisibility,
							pendingCleanupPath: null,
							pendingCleanup: null,
							cleanupError: null,
						};
					} catch (cleanErr) {
						const wrapperOnly = getVaultWrapperOnlyCleanupId(cleanErr);
						retainParent = true;
						const pendingCleanup = buildPerlPendingCleanup({
							retainedFd: anchoredParent.fd,
							parentPath,
							parentDev: promoted.parentDev || String(anchoredParent.dev),
							parentIno: promoted.parentIno || String(anchoredParent.ino),
							displacedName: promoted.displaced,
							txName: promoted.txName,
							entryDev: wrapperOnly ? wrapperOnly.dev : promoted.entryDev,
							entryIno: wrapperOnly ? wrapperOnly.ino : promoted.entryIno,
							txEntryDev: promoted.txEntryDev,
							txEntryIno: promoted.txEntryIno,
							markerOnly: isTxUnlinkOnlyError(cleanErr),
						});
						return {
							committed: true,
							atomicVisibility: promoted.atomicVisibility,
							pendingCleanupPath: pendingCleanup.path,
							pendingCleanup,
							cleanupError: cleanErr instanceof Error ? cleanErr : new Error(String(cleanErr)),
						};
					}
				} finally {
					if (!retainParent) {
						closeSync(anchoredParent.fd);
					}
				}
			}

			if (parts.length > 1) {
				makeParentsFromResolved(realRoot, rootSegments, parts);
			}
			const anchoredParent = openAnchoredPosixRoot(parentPath, parentSegments);
			const anchoredParentBig = fstatSync(anchoredParent.fd, { bigint: true });
			registerResolvedParentWrite(anchoredParentBig.dev, anchoredParentBig.ino, parentPath);
			let retainParent = false;
			try {
				const stageOut = runDarwinPerlMutation(
					DARWIN_STAGE_TEMP_ON_PARENT_PERL,
					anchoredParent.fd,
					[
						String(anchoredParent.dev),
						String(anchoredParent.ino),
						options?.mode === undefined ? "" : String(options.mode),
						tempName,
						leafName,
						String(process.pid),
						txName,
					],
					data,
				);
				const stagedId = parseDarwinStagedIdentity(stageOut);
				if (!stagedId.entryDev || !stagedId.entryIno) {
					terminateStagedKeeper(stagedId.keeperPid);
					throw new Error(`Failed to capture staged entry identity for ${checked}`);
				}
				const expectedStagedId = `${stagedId.entryDev}:${stagedId.entryIno}`;
				let promoted: ParsedDarwinPromotion | null = null;
				let commitAttempted = false;
				try {
					options.onBeforeMutate();
					const slash = openTrustedSlashDirectory();
					try {
						runDarwinPerlMutation(DARWIN_VERIFY_ROOT_FROM_SLASH_PERL, slash.fd, [
							String(slash.dev),
							String(slash.ino),
							String(anchoredParent.dev),
							String(anchoredParent.ino),
							...parentSegments,
						]);
					} finally {
						closeSync(slash.fd);
					}
					commitAttempted = true;
					try {
						const out = runDarwinPerlMutation(DARWIN_COMMIT_TEMP_ON_PARENT_PERL, anchoredParent.fd, [
							String(anchoredParent.dev),
							String(anchoredParent.ino),
							tempName,
							leafName,
							backupName,
							txName,
							leafTag,
							token,
							expectedStagedId,
							String(linuxRenameat2SyscallNumber() ?? 0),
							stagedId.effectiveMode,
						]);
						promoted = parseDarwinPromotionOutput(out);
					} catch (commitErr) {
						if (errorCode(commitErr) === "ETIMEDOUT") {
							promoted = tryReconcileTimedOutPromotionOnParent({
								parentFd: anchoredParent.fd,
								parentDev: String(anchoredParent.dev),
								parentIno: String(anchoredParent.ino),
								txName,
								leafName,
								leafTag,
								token,
								backupName,
								expectedStagedId,
							});
						}
						if (!promoted) throw commitErr;
					}
				} catch (err) {
					const vaultPayload = getVaultAbortCleanupPayload(err);
					if (vaultPayload) {
						retainParent = true;
						throw buildVaultAbortCleanupError({
							payload: vaultPayload,
							cleanErr: err,
							retainedFd: anchoredParent.fd,
							parentPath,
							parentDev: String(anchoredParent.dev),
							parentIno: String(anchoredParent.ino),
						});
					}
					try {
						runDarwinPerlMutation(DARWIN_CLEANUP_TEMP_ON_PARENT_PERL, anchoredParent.fd, [
							String(anchoredParent.dev),
							String(anchoredParent.ino),
							tempName,
							stagedId.entryDev ?? "",
							stagedId.entryIno ?? "",
							"0",
							commitAttempted ? txName : "",
						]);
					} catch (cleanErr) {
						retainParent = true;
						throw buildPerlAbortCleanupError({
							preErr: err,
							cleanErr,
							retainedFd: anchoredParent.fd,
							parentPath,
							parentDev: String(anchoredParent.dev),
							parentIno: String(anchoredParent.ino),
							tempName,
							entryDev: stagedId.entryDev,
							entryIno: stagedId.entryIno,
						});
					}
					throw err;
				} finally {
					terminateStagedKeeper(stagedId.keeperPid);
				}

				if (!promoted.displaced) {
					return {
						committed: true,
						atomicVisibility: promoted.atomicVisibility,
						pendingCleanupPath: null,
						pendingCleanup: null,
						cleanupError: null,
					};
				}
				try {
					runDarwinPerlMutation(
						DARWIN_CLEANUP_DISPLACED_ON_PARENT_PERL,
						anchoredParent.fd,
						[
							String(anchoredParent.dev),
							String(anchoredParent.ino),
							promoted.displaced,
							promoted.entryDev ?? "",
							promoted.entryIno ?? "",
							promoted.txName ?? "",
							"0",
							promoted.txEntryDev ?? "",
							promoted.txEntryIno ?? "",
						],
						undefined,
						cleanupTimeoutMs,
					);
					return {
						committed: true,
						atomicVisibility: promoted.atomicVisibility,
						pendingCleanupPath: null,
						pendingCleanup: null,
						cleanupError: null,
					};
				} catch (cleanErr) {
					const wrapperOnly = getVaultWrapperOnlyCleanupId(cleanErr);
					retainParent = true;
					const pendingCleanup = buildPerlPendingCleanup({
						retainedFd: anchoredParent.fd,
						parentPath,
						parentDev: String(anchoredParent.dev),
						parentIno: String(anchoredParent.ino),
						displacedName: promoted.displaced,
						txName: promoted.txName,
						entryDev: wrapperOnly ? wrapperOnly.dev : promoted.entryDev,
						entryIno: wrapperOnly ? wrapperOnly.ino : promoted.entryIno,
						txEntryDev: promoted.txEntryDev,
						txEntryIno: promoted.txEntryIno,
						markerOnly: isTxUnlinkOnlyError(cleanErr),
					});
					return {
						committed: true,
						atomicVisibility: promoted.atomicVisibility,
						pendingCleanupPath: pendingCleanup.path,
						pendingCleanup,
						cleanupError: cleanErr instanceof Error ? cleanErr : new Error(String(cleanErr)),
					};
				}
			} finally {
				if (!retainParent) {
					closeSync(anchoredParent.fd);
				}
			}
		}

		const winPsExe = resolveWin32PowerShellExecutable();
		if (process.platform === "win32" && existsSync(winPsExe)) {
			const parsedRoot = parse(realRoot);
			if (!parsedRoot.root) {
				throw new OutsideRootError(`${realRoot} has no drive or UNC root`);
			}
			const winRootSegs = realRoot
				.slice(parsedRoot.root.length)
				.split(/[\\/]+/)
				.filter(Boolean);
			const parentSegs = parts.slice(0, -1);
			if (
				[...winRootSegs, ...parentSegs, leafName].some(
					(s) => !s || s === "." || s === ".." || s.includes(":") || s.includes("\n") || s.includes("\r") || s.includes("\0"),
				)
			) {
				throw new OutsideRootError(`${targetPath} contains an invalid Windows path component`);
			}
			const broker = new Win32SafeWriteBroker(winPsExe);
			let retainBrokerForRetry = false;
			try {
				return executeBrokeredSafeWrite(broker, {
					realRoot,
					driveRoot: parsedRoot.root,
					winRootSegs,
					parentSegs,
					leafName,
					checked,
					tempName,
					data,
					mode: options?.mode,
					onStageReady: () => {
						const winParentPath = dirname(checked);
						const pSt = lstatSync(winParentPath, { bigint: true, throwIfNoEntry: false });
						if (pSt && !pSt.isSymbolicLink() && pSt.isDirectory()) {
							registerResolvedParentWrite(pSt.dev, pSt.ino, winParentPath);
						}
					},
					onBeforeMutate: options?.onBeforeMutate,
					cleanupTimeoutMs,
					onRetainForCleanupRetry: () => {
						retainBrokerForRetry = true;
					},
					disposeRetainedBroker: () => {
						broker.dispose();
					},
				});
			} finally {
				if (!retainBrokerForRetry) {
					broker.dispose();
				}
			}
		}

		makeParentsFromResolved(realRoot, rootSegments, parts);
		const rootStat = lstatSync(realRoot, { bigint: true, throwIfNoEntry: false });
		if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			throw new OutsideRootError(`${realRoot} is not a directory`);
		}
		const chainIds: Array<{ readonly path: string; readonly dev: bigint; readonly ino: bigint }> = [
			{ path: realRoot, dev: rootStat.dev, ino: rootStat.ino },
		];
		let curDir = realRoot;
		for (let i = 0; i < parts.length - 1; i += 1) {
			const seg = parts[i]!;
			assertPlainSegment(seg, realRoot);
			curDir = join(curDir, seg);
			const segStat = lstatSync(curDir, { bigint: true, throwIfNoEntry: false });
			if (!segStat || segStat.isSymbolicLink() || !segStat.isDirectory()) {
				throw new OutsideRootError(`${curDir} is a link or not a directory`);
			}
			chainIds.push({ path: curDir, dev: segStat.dev, ino: segStat.ino });
		}
		const parentEntry = chainIds[chainIds.length - 1]!;
		const parent = parentEntry.path;
		registerResolvedParentWrite(parentEntry.dev, parentEntry.ino, parent);
		let heldParentFd: number;
		try {
			heldParentFd = openSync(
				parent,
				constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
			);
		} catch {
			throw new Error("Safe atomic write requires an open parent directory descriptor before staging.");
		}

		let retainHeldParent = false;
		try {
			const heldStat = fstatSync(heldParentFd, { bigint: true });
			if (!heldStat.isDirectory() || heldStat.dev !== parentEntry.dev || heldStat.ino !== parentEntry.ino) {
				throw new OutsideRootError(`${parent} changed during write`);
			}
			const handleMethod = probeHeldParentCapability(heldParentFd, parentEntry.dev, parentEntry.ino);
			if (handleMethod === null) {
				throw new Error("Safe atomic write requires a usable directory-handle cleanup primitive before staging.");
			}

			const verifyChainUnchanged = () => {
				const rootAliasNow = statSync(rootDir, { bigint: true, throwIfNoEntry: false });
				if (!rootAliasNow || !rootAliasNow.isDirectory() || rootAliasNow.dev !== rootStat.dev || rootAliasNow.ino !== rootStat.ino) {
					throw new OutsideRootError(`${rootDir} changed during write`);
				}
				for (let i = 1; i < chainIds.length; i += 1) {
					const expected = chainIds[i]!;
					const actual = lstatSync(expected.path, { bigint: true, throwIfNoEntry: false });
					if (
						!actual ||
						actual.isSymbolicLink() ||
						!actual.isDirectory() ||
						actual.dev !== expected.dev ||
						actual.ino !== expected.ino
					) {
						throw new OutsideRootError(`${expected.path} changed during write`);
					}
				}
			};

			if (handleMethod === "procfs") {
				const leafEntry = `/proc/self/fd/${heldParentFd}/${leafName}`;
				const tempEntry = `/proc/self/fd/${heldParentFd}/${tempName}`;
				let mode = options?.mode;
				if (mode === undefined) {
					const init = lstatSync(leafEntry, { throwIfNoEntry: false });
					if (init && init.isFile() && !init.isSymbolicLink()) {
						mode = init.mode & 0o777;
					}
				}
				const tempFd = openSync(
					tempEntry,
					constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
					mode !== undefined ? ((mode & 0o7777) | 0o600) : 0o666,
				);
				let stagedEntryDev: string | null = null;
				let stagedEntryIno: string | null = null;
				let commitAttempted = false;
				let committed = false;
				let tempFdOpen = true;
				try {
					writeFileSync(tempFd, data);
					const tst = fstatSync(tempFd, { bigint: true });
					if (mode !== undefined) {
						fchmodSync(tempFd, mode);
						if ((mode & 0o400) === 0) {
							fchmodSync(tempFd, (mode & 0o7777) | 0o400);
						}
					} else if ((Number(tst.mode) & 0o400) === 0) {
						mode = Number(tst.mode) & 0o777;
						fchmodSync(tempFd, mode | 0o400);
					}
					stagedEntryDev = String(tst.dev);
					stagedEntryIno = String(tst.ino);
					const fallbackWatcherPid = options?.onBeforeMutate
						? spawnLinuxCallbackStageWatcher({
								dirFd: heldParentFd,
								tempFd,
								dirDev: String(parentEntry.dev),
								dirIno: String(parentEntry.ino),
								stagedDev: stagedEntryDev,
								stagedIno: stagedEntryIno,
								tempName,
								txName,
							})
						: null;
					try {
						options?.onBeforeMutate?.();
						verifyChainUnchanged();
						commitAttempted = true;
						const promoted = promoteOnlyAtProcfsDirFd(
							heldParentFd,
							tempName,
							leafName,
							backupName,
							txName,
							leafTag,
							`${stagedEntryDev}:${stagedEntryIno}`,
							mode,
						);
						committed = true;
						tempFdOpen = false;
						closeSync(tempFd);
						terminateStagedKeeper(fallbackWatcherPid);
						if (!promoted.displacedName) {
							return {
								committed: true,
								atomicVisibility: promoted.atomicVisibility,
								pendingCleanupPath: null,
								pendingCleanup: null,
								cleanupError: null,
							};
						}
						const cleanupDeadlineMs = performance.now() + cleanupTimeoutMs;
						let displacedRemoved = false;
						try {
							removeVerifiedDisplacedAtLinuxDirFd(
								heldParentFd,
								promoted.displacedName,
								join(parent, promoted.displacedName),
								promoted.entryDev,
								promoted.entryIno,
								cleanupDeadlineMs,
							);
							displacedRemoved = true;
						if (promoted.txName) {
							checkCleanupDeadline(cleanupDeadlineMs, promoted.txName);
							unlinkMarkerRegularAtLinuxDirFd(
								heldParentFd,
								promoted.txName,
								join(parent, promoted.txName),
								promoted.txEntryDev,
								promoted.txEntryIno,
								false,
							);
						}
						return {
							committed: true,
							atomicVisibility: promoted.atomicVisibility,
							pendingCleanupPath: null,
							pendingCleanup: null,
							cleanupError: null,
						};
					} catch (cleanErr) {
						const wrapperOnly = getVaultWrapperOnlyCleanupId(cleanErr);
						retainHeldParent = true;
						const pendingCleanup = buildProcfsPendingCleanup({
							retainedFd: heldParentFd,
							parentPath: parent,
							parentDev: String(parentEntry.dev),
							parentIno: String(parentEntry.ino),
							displacedName: promoted.displacedName,
							txName: promoted.txName,
							entryDev: wrapperOnly ? wrapperOnly.dev : promoted.entryDev,
							entryIno: wrapperOnly ? wrapperOnly.ino : promoted.entryIno,
							txEntryDev: promoted.txEntryDev,
							txEntryIno: promoted.txEntryIno,
							markerOnly: displacedRemoved,
						});
						return {
							committed: true,
							atomicVisibility: promoted.atomicVisibility,
							pendingCleanupPath: pendingCleanup.path,
							pendingCleanup,
							cleanupError: cleanErr instanceof Error ? cleanErr : new Error(String(cleanErr)),
						};
					}
					} finally {
						terminateStagedKeeper(fallbackWatcherPid);
					}
				} catch (preErr) {
					if (tempFdOpen) {
						tempFdOpen = false;
						try {
							closeSync(tempFd);
						} catch {
							// Already closed.
						}
					}
					const vaultPayload = !committed ? getVaultAbortCleanupPayload(preErr) : null;
					if (vaultPayload) {
						retainHeldParent = true;
						throw buildVaultAbortCleanupError({
							payload: vaultPayload,
							cleanErr: preErr,
							retainedFd: heldParentFd,
							parentPath: parent,
							parentDev: String(parentEntry.dev),
							parentIno: String(parentEntry.ino),
						});
					}
					if (!committed) {
						const txSt = commitAttempted
							? lstatSync(`/proc/self/fd/${heldParentFd}/${txName}`, { throwIfNoEntry: false })
							: undefined;
						const txPresent = Boolean(txSt && !txSt.isSymbolicLink() && txSt.isFile());
						if (!txPresent) {
							const curTmp = lstatSync(tempEntry, { bigint: true, throwIfNoEntry: false });
							const matchesStaged =
								curTmp === undefined ||
								(!curTmp.isSymbolicLink() &&
									curTmp.isFile() &&
									(stagedEntryDev === null ||
										(String(curTmp.dev) === stagedEntryDev && String(curTmp.ino) === stagedEntryIno)));
							if (matchesStaged) {
								try {
									unlinkViaHeldParentFd("procfs", heldParentFd, tempName);
								} catch (cleanErr) {
									retainHeldParent = true;
									throw buildProcfsAbortCleanupError({
										preErr,
										cleanErr,
										retainedFd: heldParentFd,
										parentPath: parent,
										parentDev: String(parentEntry.dev),
										parentIno: String(parentEntry.ino),
										tempName,
										entryDev: stagedEntryDev,
										entryIno: stagedEntryIno,
									});
								}
							}
						}
					}
					throw preErr;
				}
			}

			// handleMethod === "perl": stage, promote, and bounded cleanup exclusively relative to heldParentFd.
			const stageOut = runDarwinPerlMutation(
				DARWIN_STAGE_TEMP_ON_PARENT_PERL,
				heldParentFd,
				[
					String(parentEntry.dev),
					String(parentEntry.ino),
					options?.mode === undefined ? "" : String(options.mode),
					tempName,
					leafName,
					String(process.pid),
					txName,
				],
				data,
			);
			const stagedId = parseDarwinStagedIdentity(stageOut);
			if (!stagedId.entryDev || !stagedId.entryIno) {
				terminateStagedKeeper(stagedId.keeperPid);
				throw new Error(`Failed to capture staged entry identity for ${checked}`);
			}
			const expectedStagedId = `${stagedId.entryDev}:${stagedId.entryIno}`;
			let promoted: ParsedDarwinPromotion | null = null;
			let commitAttempted = false;
			try {
				options?.onBeforeMutate?.();
				verifyChainUnchanged();
				commitAttempted = true;
				try {
					const out = runDarwinPerlMutation(DARWIN_COMMIT_TEMP_ON_PARENT_PERL, heldParentFd, [
						String(parentEntry.dev),
						String(parentEntry.ino),
						tempName,
						leafName,
						backupName,
						txName,
						leafTag,
						token,
						expectedStagedId,
						String(linuxRenameat2SyscallNumber() ?? 0),
						stagedId.effectiveMode,
					]);
					promoted = parseDarwinPromotionOutput(out);
				} catch (commitErr) {
					if (errorCode(commitErr) === "ETIMEDOUT") {
						promoted = tryReconcileTimedOutPromotionOnParent({
							parentFd: heldParentFd,
							parentDev: String(parentEntry.dev),
							parentIno: String(parentEntry.ino),
							txName,
							leafName,
							leafTag,
							token,
							backupName,
							expectedStagedId,
						});
					}
					if (!promoted) throw commitErr;
				}
			} catch (preErr) {
				const vaultPayload = getVaultAbortCleanupPayload(preErr);
				if (vaultPayload) {
					retainHeldParent = true;
					throw buildVaultAbortCleanupError({
						payload: vaultPayload,
						cleanErr: preErr,
						retainedFd: heldParentFd,
						parentPath: parent,
						parentDev: String(parentEntry.dev),
						parentIno: String(parentEntry.ino),
					});
				}
				try {
					runDarwinPerlMutation(DARWIN_CLEANUP_TEMP_ON_PARENT_PERL, heldParentFd, [
						String(parentEntry.dev),
						String(parentEntry.ino),
						tempName,
						stagedId.entryDev ?? "",
						stagedId.entryIno ?? "",
						"0",
						commitAttempted ? txName : "",
					]);
				} catch (cleanErr) {
					retainHeldParent = true;
					throw buildPerlAbortCleanupError({
						preErr,
						cleanErr,
						retainedFd: heldParentFd,
						parentPath: parent,
						parentDev: String(parentEntry.dev),
						parentIno: String(parentEntry.ino),
						tempName,
						entryDev: stagedId.entryDev,
						entryIno: stagedId.entryIno,
					});
				}
				throw preErr;
			} finally {
				terminateStagedKeeper(stagedId.keeperPid);
			}

			if (!promoted.displaced) {
				return {
					committed: true,
					atomicVisibility: promoted.atomicVisibility,
					pendingCleanupPath: null,
					pendingCleanup: null,
					cleanupError: null,
				};
			}
			try {
				runDarwinPerlMutation(
					DARWIN_CLEANUP_DISPLACED_ON_PARENT_PERL,
					heldParentFd,
					[
						String(parentEntry.dev),
						String(parentEntry.ino),
						promoted.displaced,
						promoted.entryDev ?? "",
						promoted.entryIno ?? "",
						promoted.txName ?? "",
						"0",
						promoted.txEntryDev ?? "",
						promoted.txEntryIno ?? "",
					],
					undefined,
					cleanupTimeoutMs,
				);
				return {
					committed: true,
					atomicVisibility: promoted.atomicVisibility,
					pendingCleanupPath: null,
					pendingCleanup: null,
					cleanupError: null,
				};
			} catch (cleanErr) {
				const wrapperOnly = getVaultWrapperOnlyCleanupId(cleanErr);
				retainHeldParent = true;
				const pendingCleanup = buildPerlPendingCleanup({
					retainedFd: heldParentFd,
					parentPath: parent,
					parentDev: String(parentEntry.dev),
					parentIno: String(parentEntry.ino),
					displacedName: promoted.displaced,
					txName: promoted.txName,
					entryDev: wrapperOnly ? wrapperOnly.dev : promoted.entryDev,
					entryIno: wrapperOnly ? wrapperOnly.ino : promoted.entryIno,
					txEntryDev: promoted.txEntryDev,
					txEntryIno: promoted.txEntryIno,
					markerOnly: isTxUnlinkOnlyError(cleanErr),
				});
				return {
					committed: true,
					atomicVisibility: promoted.atomicVisibility,
					pendingCleanupPath: pendingCleanup.path,
					pendingCleanup,
					cleanupError: cleanErr instanceof Error ? cleanErr : new Error(String(cleanErr)),
				};
			}
		} finally {
			if (!retainHeldParent) {
				try {
					closeSync(heldParentFd);
				} catch {
					// Already closed.
				}
			}
		}
	} finally {
		for (let i = parentCleanups.length - 1; i >= 0; i -= 1) {
			parentCleanups[i]!();
		}
		for (let i = enteredKeys.length - 1; i >= 0; i -= 1) {
			leaveActiveDestination(enteredKeys[i]!);
		}
	}
}

function mapBrokerFailureTag(tag: string, checked: string): Error {
	if (tag === "OUTSIDE") {
		return new OutsideRootError(`${checked} changed during write`);
	}
	if (tag === "EACCES") {
		return Object.assign(new Error(`EACCES: permission denied, commit '${checked}'`), {
			code: "EACCES",
		});
	}
	if (tag === "EBUSY") {
		return Object.assign(new Error(`EBUSY: destination is busy '${checked}'`), {
			code: "EBUSY",
		});
	}
	if (tag === "ATTR_ERR") {
		return new Error(`Failed to apply file attributes while writing ${checked}`);
	}
	if (tag === "RESTORE_ERR") {
		return new Error(`Failed to commit safe write and failed to restore original destination for ${checked}`);
	}
	if (tag === "STAGE_REPLACED") {
		return new Error(`Staged temporary file changed or disappeared before promotion for ${checked}`);
	}
	if (tag === "ETIMEDOUT") {
		return Object.assign(new Error(`ETIMEDOUT: safe write commit timed out for '${checked}'`), {
			code: "ETIMEDOUT",
		});
	}
	return new Error(`Failed to commit safe write for ${checked}`);
}

export function executeBrokeredSafeWrite(
	broker: Win32SafeWriteBroker,
	params: {
		readonly realRoot: string;
		readonly driveRoot: string;
		readonly winRootSegs: readonly string[];
		readonly parentSegs: readonly string[];
		readonly leafName: string;
		readonly checked: string;
		readonly tempName: string;
		readonly data: Uint8Array;
		readonly mode?: number;
		readonly onStageReady?: () => void;
		readonly onBeforeMutate?: () => void;
		readonly cleanupTimeoutMs?: number;
		readonly onRetainForCleanupRetry?: () => void;
		readonly disposeRetainedBroker?: () => void;
	},
): SafeWriteResult {
	const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
	const modeArg = params.mode === undefined ? "" : String(params.mode);
	const pendingTempPath = join(dirname(params.checked), params.tempName);
	const makeAbortRetryForSlot = (targetSlotId: string) => {
		let cleaned = false;
		return () => {
			if (cleaned) return;
			const retryRes = broker.send(`ABORT\t${targetSlotId}`);
			if (!retryRes.ok) {
				if (retryRes.error === "PARENT_NOT_LOCATED") {
					throw createUnlocatedCleanupError(
						`ENOENT: original parent directory for staged temporary file could not be located '${pendingTempPath}'`,
						"parent_unlocated",
					);
				}
				if (retryRes.error === "ENTRY_REPLACED") {
					throw createUnlocatedCleanupError(
						`ENOENT: staged temporary file identity changed '${pendingTempPath}'`,
						"entry_replaced",
					);
				}
				if (retryRes.error === "ENTRY_NOT_LOCATED" || retryRes.error === "NOT_LOCATED") {
					throw createUnlocatedCleanupError(
						`ENOENT: original staged temporary file could not be located '${pendingTempPath}'`,
						"entry_missing",
					);
				}
				throw new Error(
					`Failed to delete staged temporary file ${pendingTempPath} (${retryRes.error ?? "IO_ERR"})`,
				);
			}
			cleaned = true;
			params.disposeRetainedBroker?.();
		};
	};

	const stageLine = [
		"STAGE",
		b64(params.driveRoot),
		b64(params.winRootSegs.join("\n")),
		b64(params.parentSegs.join("\n")),
		b64(params.leafName),
		b64(params.tempName),
		modeArg,
		String(params.data.byteLength),
	].join("\t");
	const stageRes = broker.send(stageLine, params.data);
	if (!stageRes.ok || !stageRes.text) {
		const rawStageErr = stageRes.error ?? "IO_ERR";
		if (rawStageErr.startsWith("STAGE_CLEANUP_ERR:")) {
			const partsErr = rawStageErr.split(":");
			const retainedSlotId = partsErr[1] ?? "";
			const origStageTag = partsErr[2] ?? "IO_ERR";
			const errWinParentId = partsErr[3] ? Buffer.from(partsErr[3], "base64").toString("utf8") : "";
			const errWinEntryId = partsErr[4] ? Buffer.from(partsErr[4], "base64").toString("utf8") : null;
			const stageError = new Error(`Failed to stage safe write for ${params.checked} (${origStageTag})`);
			params.onRetainForCleanupRetry?.();
			const cleanupError = new Error(`Failed to delete staged temporary file ${pendingTempPath}`);
			throw new SafeWriteAbortCleanupError({
				message: `${stageError.message}; ${cleanupError.message}`,
				cancellationError: stageError,
				cleanupError,
				pendingCleanupPath: pendingTempPath,
				pendingCleanup: {
					path: pendingTempPath,
					entryName: params.tempName,
					txName: null,
					...(errWinParentId ? { winParentId: errWinParentId } : {}),
					...(errWinEntryId ? { winEntryId: errWinEntryId } : {}),
				},
				slotId: retainedSlotId,
				retry: makeAbortRetryForSlot(retainedSlotId),
				dispose: params.disposeRetainedBroker,
			});
		}
		if (rawStageErr === "OUTSIDE") {
			throw new OutsideRootError(`${params.checked} is a link or outside ${params.realRoot}`);
		}
		if (rawStageErr === "EACCES") {
			throw Object.assign(new Error(`EACCES: permission denied, open '${pendingTempPath}'`), {
				code: "EACCES",
			});
		}
		if (rawStageErr === "EEXIST") {
			throw Object.assign(new Error(`EEXIST: file already exists, open '${pendingTempPath}'`), {
				code: "EEXIST",
			});
		}
		if (rawStageErr === "EBUSY") {
			throw Object.assign(new Error(`EBUSY: destination is busy '${params.checked}'`), {
				code: "EBUSY",
			});
		}
		throw new Error(`Failed to stage safe write for ${params.checked}`);
	}
	const stageCols = stageRes.text.split("\t");
	const slotId = stageCols[0]!;
	const stagedWinParentId = stageCols[1] ? Buffer.from(stageCols[1], "base64").toString("utf8") : "";
	const stagedWinEntryId = stageCols[2] ? Buffer.from(stageCols[2], "base64").toString("utf8") : null;
	params.onStageReady?.();
	try {
		params.onBeforeMutate?.();
	} catch (cbErr) {
		const abortRes = broker.send(`ABORT\t${slotId}`);
		if (!abortRes.ok) {
			params.onRetainForCleanupRetry?.();
			const cleanupError = new Error(
				`Failed to delete staged temporary file ${pendingTempPath} (${abortRes.error ?? "IO_ERR"})`,
			);
			throw new SafeWriteAbortCleanupError({
				message: `${cbErr instanceof Error ? cbErr.message : String(cbErr)}; ${cleanupError.message}`,
				cancellationError: cbErr,
				cleanupError,
				pendingCleanupPath: pendingTempPath,
				pendingCleanup: {
					path: pendingTempPath,
					entryName: params.tempName,
					txName: null,
					...(stagedWinParentId ? { winParentId: stagedWinParentId } : {}),
					...(stagedWinEntryId ? { winEntryId: stagedWinEntryId } : {}),
				},
				slotId,
				retry: makeAbortRetryForSlot(slotId),
				dispose: params.disposeRetainedBroker,
			});
		}
		throw cbErr;
	}
	const commitRes = broker.send(`COMMIT\t${slotId}`);
	if (!commitRes.ok) {
		const rawErr = commitRes.error ?? "IO_ERR";
		if (rawErr.startsWith("CLEANUP_ERR:")) {
			const origTag = rawErr.slice("CLEANUP_ERR:".length);
			const origError = mapBrokerFailureTag(origTag, params.checked);
			params.onRetainForCleanupRetry?.();
			const cleanupError = new Error(`Failed to delete staged temporary file ${pendingTempPath}`);
			throw new SafeWriteAbortCleanupError({
				message: `${origError.message}; ${cleanupError.message}`,
				cancellationError: origError,
				cleanupError,
				pendingCleanupPath: pendingTempPath,
				pendingCleanup: {
					path: pendingTempPath,
					entryName: params.tempName,
					txName: null,
					...(stagedWinParentId ? { winParentId: stagedWinParentId } : {}),
					...(stagedWinEntryId ? { winEntryId: stagedWinEntryId } : {}),
				},
				slotId,
				retry: makeAbortRetryForSlot(slotId),
				dispose: params.disposeRetainedBroker,
			});
		}
		throw mapBrokerFailureTag(rawErr, params.checked);
	}
	const cols = (commitRes.text ?? "1").split("\t");
	const atomicVisibility = cols[0] !== "0";
	const pendingBackupB64 = cols[1] ?? "";
	if (pendingBackupB64.length === 0) {
		return {
			committed: true,
			atomicVisibility,
			pendingCleanupPath: null,
			pendingCleanup: null,
			cleanupError: null,
		};
	}

	const backupFileName = Buffer.from(pendingBackupB64, "base64").toString("utf8");
	const backupFullPath = join(dirname(params.checked), backupFileName);
	// 4-column legacy/fixture response `OK\t0\t<b64(bak)>\t<errTag>` vs 5/6/7-column separated `OK\t0\t<b64(bak)>\t<b64(tx)>\t<b64(parentId)>[\t<b64(entryId)>[\t<b64(txEntryId)>]]`:
	if (cols.length >= 4) {
		const txFileName = Buffer.from(cols[2] ?? "", "base64").toString("utf8") || null;
		const expectedParentId = Buffer.from(cols[3] ?? "", "base64").toString("utf8");
		const expectedEntryId = cols[4] ? Buffer.from(cols[4], "base64").toString("utf8") : "";
		const expectedTxEntryId = cols[5] ? Buffer.from(cols[5], "base64").toString("utf8") : "";
		const parentDirPath = dirname(params.checked);
		const buildBrokerCleanupCmd = (markerOnlyMode: boolean) =>
			markerOnlyMode && txFileName
				? [
						"CLEANUP_MARKER",
						b64(params.driveRoot),
						b64(params.winRootSegs.join("\n")),
						b64(params.parentSegs.join("\n")),
						b64(expectedParentId),
						b64(txFileName),
						b64(expectedTxEntryId),
					].join("\t")
				: [
						"CLEANUP_BACKUP",
						b64(params.driveRoot),
						b64(params.winRootSegs.join("\n")),
						b64(params.parentSegs.join("\n")),
						b64(expectedParentId),
						b64(backupFileName),
						b64(txFileName ?? ""),
						b64(expectedEntryId),
						...(expectedTxEntryId ? [b64(expectedTxEntryId)] : []),
					].join("\t");
		const cleanRes = broker.send(buildBrokerCleanupCmd(false), undefined, params.cleanupTimeoutMs);
		if (cleanRes.ok) {
			return {
				committed: true,
				atomicVisibility,
				pendingCleanupPath: null,
				pendingCleanup: null,
				cleanupError: null,
			};
		}
		const failTag = cleanRes.error ?? "IO_ERR";
		let backupDeletedByUs = failTag === "TX_UNLINK_ERR" && Boolean(txFileName);
		const initialPrimaryName = backupDeletedByUs && txFileName ? txFileName : backupFileName;
		const initialFullPath = join(parentDirPath, initialPrimaryName);
		const cleanupError = Object.assign(
			new Error(`Post-commit backup cleanup failed (${failTag}) for ${initialFullPath}`),
			failTag === "ETIMEDOUT"
				? { code: "ETIMEDOUT" }
				: failTag === "TX_UNLINK_ERR"
					? { txOnlyRemaining: true }
					: {},
		);
		let cleaned = false;
		const winPst = lstatSync(parentDirPath, { bigint: true, throwIfNoEntry: false });
		const winBst = backupDeletedByUs
			? undefined
			: lstatSync(backupFullPath, { bigint: true, throwIfNoEntry: false });
		const winTxSt = txFileName
			? lstatSync(join(parentDirPath, txFileName), { bigint: true, throwIfNoEntry: false })
			: undefined;
		const validTxSt = winTxSt && !winTxSt.isSymbolicLink() && winTxSt.isFile() ? winTxSt : undefined;
		const pendingCleanup: SafeWritePendingCleanup = {
			path: initialFullPath,
			entryName: initialPrimaryName,
			txName: backupDeletedByUs ? null : txFileName,
			...(backupDeletedByUs ? { markerOnly: true } : {}),
			parentDev: winPst && !winPst.isSymbolicLink() && winPst.isDirectory() ? String(winPst.dev) : "",
			parentIno: winPst && !winPst.isSymbolicLink() && winPst.isDirectory() ? String(winPst.ino) : "",
			winParentId: expectedParentId,
			winEntryId: backupDeletedByUs ? (expectedTxEntryId || null) : (expectedEntryId || null),
			winTxEntryId: expectedTxEntryId || null,
			entryDev: backupDeletedByUs
				? (validTxSt ? String(validTxSt.dev) : null)
				: (winBst ? String(winBst.dev) : null),
			entryIno: backupDeletedByUs
				? (validTxSt ? String(validTxSt.ino) : null)
				: (winBst ? String(winBst.ino) : null),
			txEntryDev: validTxSt ? String(validTxSt.dev) : null,
			txEntryIno: validTxSt ? String(validTxSt.ino) : null,
			retryCleanup: () => {
				if (cleaned) return;
				const markerOnlyNow = backupDeletedByUs && Boolean(txFileName);
				const activeTargetFullPath = markerOnlyNow && txFileName ? join(parentDirPath, txFileName) : backupFullPath;
				if (!broker.isDisposedOrDead()) {
					const retryRes = broker.send(buildBrokerCleanupCmd(markerOnlyNow), undefined, params.cleanupTimeoutMs);
					if (!retryRes.ok) {
						if (markerOnlyNow && (retryRes.error === "ENTRY_NOT_LOCATED" || retryRes.error === "NOT_LOCATED")) {
							cleaned = true;
							pendingCleanupRegistry.delete(initialFullPath);
							return;
						}
						if (retryRes.error === "TX_UNLINK_ERR" && txFileName) {
							backupDeletedByUs = true;
							throw Object.assign(
								new Error(`Failed to remove transaction marker for ${join(parentDirPath, txFileName)} (TX_UNLINK_ERR)`),
								{ txOnlyRemaining: true },
							);
						}
						if (retryRes.error === "PARENT_NOT_LOCATED") {
							throw createUnlocatedCleanupError(
								`ENOENT: original parent directory for pending cleanup '${activeTargetFullPath}' could not be located`,
								"parent_unlocated",
							);
						}
						if (retryRes.error === "ENTRY_REPLACED") {
							throw createUnlocatedCleanupError(
								`ENOENT: pending cleanup entry identity changed '${activeTargetFullPath}'`,
								"entry_replaced",
							);
						}
						if (retryRes.error === "ENTRY_NOT_LOCATED" || retryRes.error === "NOT_LOCATED") {
							throw createUnlocatedCleanupError(
								`ENOENT: pending cleanup entry could not be located '${activeTargetFullPath}'`,
								"entry_missing",
							);
						}
						throw new Error(
							`Failed to remove pending cleanup entry ${activeTargetFullPath} (${retryRes.error ?? "IO_ERR"})`,
						);
					}
					cleaned = true;
					pendingCleanupRegistry.delete(initialFullPath);
					return;
				}
				try {
					retrySafeWriteCleanupByDescriptor(params.realRoot, {
						path: activeTargetFullPath,
						entryName: markerOnlyNow && txFileName ? txFileName : backupFileName,
						txName: markerOnlyNow ? null : txFileName,
						...(markerOnlyNow ? { markerOnly: true } : {}),
						winParentId: expectedParentId,
						winEntryId: markerOnlyNow ? (expectedTxEntryId || null) : (expectedEntryId || null),
						winTxEntryId: expectedTxEntryId || null,
						entryDev: markerOnlyNow ? (validTxSt ? String(validTxSt.dev) : null) : (winBst ? String(winBst.dev) : null),
						entryIno: markerOnlyNow ? (validTxSt ? String(validTxSt.ino) : null) : (winBst ? String(winBst.ino) : null),
						txEntryDev: validTxSt ? String(validTxSt.dev) : null,
						txEntryIno: validTxSt ? String(validTxSt.ino) : null,
					});
				} catch (descErr) {
					if (
						markerOnlyNow &&
						errorCode(descErr) === "ENOENT" &&
						descErr &&
						typeof descErr === "object" &&
						"cleanupOutcome" in descErr &&
						(descErr as { cleanupOutcome?: unknown }).cleanupOutcome === "entry_missing"
					) {
						cleaned = true;
						pendingCleanupRegistry.delete(initialFullPath);
						return;
					}
					if (isTxUnlinkOnlyError(descErr) && txFileName) {
						backupDeletedByUs = true;
					}
					throw descErr;
				}
				cleaned = true;
				pendingCleanupRegistry.delete(initialFullPath);
			},
			disposeCleanupState: () => {
				pendingCleanupRegistry.delete(initialFullPath);
			},
		};
		registerPendingCleanup(pendingCleanup);
		return {
			committed: true,
			atomicVisibility,
			pendingCleanupPath: initialFullPath,
			pendingCleanup,
			cleanupError,
		};
	}

	const legacyTag = cols[2] ?? "IO_ERR";
	const cleanupError = new Error(`Post-commit backup cleanup failed (${legacyTag}) for ${backupFullPath}`);
	let legacyCleaned = false;
	const pendingCleanup: SafeWritePendingCleanup = {
		path: backupFullPath,
		entryName: backupFileName,
		txName: null,
		parentDev: "",
		parentIno: "",
		entryDev: null,
		entryIno: null,
		retryCleanup: () => {
			if (legacyCleaned) return;
			retrySafeWriteCleanupByDescriptor(params.realRoot, {
				path: backupFullPath,
				entryName: backupFileName,
				txName: null,
			});
			legacyCleaned = true;
			pendingCleanupRegistry.delete(backupFullPath);
		},
		disposeCleanupState: () => {
			pendingCleanupRegistry.delete(backupFullPath);
		},
	};
	registerPendingCleanup(pendingCleanup);
	return {
		committed: true,
		atomicVisibility,
		pendingCleanupPath: backupFullPath,
		pendingCleanup,
		cleanupError,
	};
}
