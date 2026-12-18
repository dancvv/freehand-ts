import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { imageMime } from "./media.js";
import { parseDataUrl } from "./providers/base.js";
import { isJsonObject, type JsonObject, type JsonValue, type ProviderName } from "./types.js";

export const IMAGE_SNAPSHOT_PREFIX = "freehand-image:";
export const IMAGE_SNAPSHOT_DIRECTORY = "image-blobs";
export const MAX_LOCAL_IMAGE_BYTES = 20_000_000;

const SNAPSHOT_DIGEST_RE = /^[0-9a-f]{64}$/;

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
	const rel = relative(rootDir, candidatePath);
	return Boolean(rel) && rel !== "." && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function tryRealpath(dirPath: string): string | null {
	try {
		return realpathSync(dirPath);
	} catch {
		return null;
	}
}

function expandHomePrefix(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || (process.platform === "win32" && rawPath.startsWith("~\\"))) {
		return join(homedir(), rawPath.slice(2));
	}
	return rawPath;
}

function isNonFileUriScheme(raw: string): boolean {
	if (/^file:/i.test(raw)) return false;
	if (/^[a-zA-Z]:[\\/]/.test(raw)) return false;
	return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
}

const DARWIN_O_EXEC = 0x40000000;
const LINUX_O_PATH = 0x00200000;

function openLinuxTraverseDir(entryPath: string): number {
	const baseFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0);
	try {
		return openSync(entryPath, constants.O_RDONLY | baseFlags);
	} catch (err) {
		if (fsErrorCode(err) !== "EACCES") {
			throw err;
		}
	}
	const fd = openSync(entryPath, LINUX_O_PATH | baseFlags);
	try {
		if (!fstatSync(fd).isDirectory()) {
			closeSync(fd);
			const notDir = Object.assign(new Error("Not a directory"), { code: "ENOTDIR" });
			throw notDir;
		}
		return fd;
	} catch (err) {
		try {
			closeSync(fd);
		} catch {
			// Already closed.
		}
		throw err;
	}
}

const DARWIN_VERIFY_DIR_FROM_SLASH_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_DIRECTORY O_NOFOLLOW);",
	"my $O_SEARCH_NOFOLLOW = 0x40000000 | O_DIRECTORY | O_NOFOLLOW;",
	"my ($slash_dev, $slash_ino, $exp_dev, $exp_ino, @root_segs) = @ARGV;",
	"open(my $dh, '<&=', 3) or die 'OUTSIDE\\n';",
	"my @sst = stat($dh);",
	"die 'OUTSIDE\\n' if !@sst || !-d _ || $sst[0] != $slash_dev || $sst[1] != $slash_ino;",
	"chdir($dh) or die 'OUTSIDE\\n';",
	"for my $rseg (@root_segs) {",
	"  die 'OUTSIDE\\n' if !defined($rseg) || $rseg eq '' || $rseg eq '.' || $rseg eq '..' || index($rseg, '/') >= 0;",
	"  my $rnext;",
	"  sysopen($rnext, $rseg, $O_SEARCH_NOFOLLOW) or die 'OUTSIDE\\n';",
	"  close($dh);",
	"  $dh = $rnext;",
	"  chdir($dh) or die 'OUTSIDE\\n';",
	"}",
	"my @rst = stat($dh);",
	"close($dh);",
	"die 'OUTSIDE\\n' if !@rst || !-d _ || $rst[0] != $exp_dev || $rst[1] != $exp_ino;",
].join("\n");

const DARWIN_HANDLE_READ_PERL = [
	"use strict;",
	"use warnings;",
	"use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW O_NONBLOCK);",
	"my $O_SEARCH_NOFOLLOW = 0x40000000 | O_DIRECTORY | O_NOFOLLOW;",
	"my ($exp_dev, $exp_ino, $limit, @parts) = @ARGV;",
	"die 'OUTSIDE\\n' if !@parts;",
	"open(my $dh, '<&=', 3) or die 'OUTSIDE\\n';",
	"my @rst = stat($dh);",
	"die 'OUTSIDE\\n' if !@rst || !-d _ || $rst[0] != $exp_dev || $rst[1] != $exp_ino;",
	"chdir($dh) or die 'OUTSIDE\\n';",
	"for (my $i = 0; $i < $#parts; $i++) {",
	"  my $seg = $parts[$i];",
	"  die 'OUTSIDE\\n' if !defined($seg) || $seg eq '' || $seg eq '.' || $seg eq '..' || index($seg, '/') >= 0;",
	"  my $next;",
	"  if (!sysopen($next, $seg, $O_SEARCH_NOFOLLOW)) {",
	"    die 'MISSING\\n' if $!{ENOENT};",
	"    die 'OUTSIDE\\n';",
	"  }",
	"  close($dh);",
	"  $dh = $next;",
	"  chdir($dh) or die 'OUTSIDE\\n';",
	"}",
	"my $leaf = $parts[$#parts];",
	"die 'OUTSIDE\\n' if !defined($leaf) || $leaf eq '' || $leaf eq '.' || $leaf eq '..' || index($leaf, '/') >= 0;",
	"my $fh;",
	"if (!sysopen($fh, $leaf, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)) {",
	"  die 'OUTSIDE\\n' if $!{ELOOP};",
	"  die 'MISSING\\n';",
	"}",
	"my @st = stat($fh);",
	"die 'MISSING\\n' if !@st || !-f _;",
	"die 'TOO_LARGE\\n' if $st[7] > $limit;",
	"binmode(STDOUT);",
	"my $total = 0;",
	"while ($total <= $limit) {",
	"  my $want = ($limit + 1 - $total) > 65536 ? 65536 : ($limit + 1 - $total);",
	"  my $n = sysread($fh, my $buf, $want);",
	"  die 'MISSING\\n' if !defined($n);",
	"  last if $n == 0;",
	"  $total += $n;",
	"  die 'TOO_LARGE\\n' if $total > $limit;",
	"  print STDOUT $buf;",
	"}",
	"close($fh);",
].join("\n");

function fsErrorCode(err: unknown): string | undefined {
	return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

const WIN32_NT_HANDLE_SERVER_PS = [
	"$ErrorActionPreference = 'Stop'",
	"Add-Type -TypeDefinition @'",
	"using System;",
	"using System.Collections.Generic;",
	"using System.IO;",
	"using System.Runtime.InteropServices;",
	"using System.Text;",
	"using Microsoft.Win32.SafeHandles;",
	"public static class FhtNtServer {",
	"  private const uint DIR_TRAVERSE_ATTR_ACCESS = 0x000000A0u;",
	"  private const uint FILE_READ_DATA_ATTR_SYNC = 0x00100081u;",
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
	"  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
	"  private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareAccess, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern uint GetFileType(IntPtr hFile);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);",
	"  [DllImport(\"kernel32.dll\", SetLastError = true)]",
	"  private static extern bool CloseHandle(IntPtr hObject);",
	"  [DllImport(\"ntdll.dll\")]",
	"  private static extern int NtCreateFile(out IntPtr FileHandle, uint DesiredAccess, ref OBJECT_ATTRIBUTES ObjectAttributes, out IO_STATUS_BLOCK IoStatusBlock, IntPtr AllocationSize, uint FileAttributes, uint ShareAccess, uint CreateDisposition, uint CreateOptions, IntPtr EaBuffer, uint EaLength);",
	"  private static string[] SplitSegs(string raw) {",
	"    if (string.IsNullOrEmpty(raw)) return new string[0];",
	"    return raw.Split(new char[] { '\\n' });",
	"  }",
	"  private static string DecodeB64(string b64) {",
	"    if (string.IsNullOrEmpty(b64)) return string.Empty;",
	"    return Encoding.UTF8.GetString(Convert.FromBase64String(b64));",
	"  }",
	"  private static void InspectHandle(IntPtr h, bool expectDir, out long size) {",
	"    if (GetFileType(h) != 1u) throw new InvalidOperationException(\"OUTSIDE\");",
	"    BY_HANDLE_FILE_INFORMATION info;",
	"    if (!GetFileInformationByHandle(h, out info)) throw new InvalidOperationException(\"OUTSIDE\");",
	"    if ((info.FileAttributes & 0x400u) != 0) throw new InvalidOperationException(\"OUTSIDE\");",
	"    bool isDir = (info.FileAttributes & 0x10u) != 0;",
	"    if (expectDir && !isDir) throw new InvalidOperationException(\"OUTSIDE\");",
	"    if (!expectDir && isDir) throw new InvalidOperationException(\"MISSING\");",
	"    size = ((long)info.FileSizeHigh << 32) | (long)(ulong)info.FileSizeLow;",
	"  }",
	"  private static IntPtr OpenDriveRoot(string driveRoot) {",
	"    IntPtr h = CreateFileW(driveRoot, DIR_TRAVERSE_ATTR_ACCESS, 0x00000007u, IntPtr.Zero, 3u, 0x42200000u, IntPtr.Zero);",
	"    if (h == IntPtr.Zero || h == new IntPtr(-1)) throw new InvalidOperationException(\"OUTSIDE\");",
	"    try { long sz; InspectHandle(h, true, out sz); return h; }",
	"    catch { CloseHandle(h); throw; }",
	"  }",
	"  private static IntPtr OpenRelative(IntPtr parent, string name, bool expectDir, out long size) {",
	"    if (string.IsNullOrEmpty(name) || name == \".\" || name == \"..\" || name.IndexOf('\\\\') >= 0 || name.IndexOf('/') >= 0 || name.IndexOf(':') >= 0 || name.IndexOf('\\0') >= 0 || name.Length * 2 > 65530)",
	"      throw new InvalidOperationException(\"OUTSIDE\");",
	"    IntPtr namePtr = Marshal.StringToHGlobalUni(name);",
	"    IntPtr uPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));",
	"    IntPtr child = IntPtr.Zero;",
	"    try {",
	"      UNICODE_STRING u = new UNICODE_STRING { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = namePtr };",
	"      Marshal.StructureToPtr(u, uPtr, false);",
	"      OBJECT_ATTRIBUTES oa = new OBJECT_ATTRIBUTES { Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)), RootDirectory = parent, ObjectName = uPtr, Attributes = 0x00000040u, SecurityDescriptor = IntPtr.Zero, SecurityQualityOfService = IntPtr.Zero };",
	"      IO_STATUS_BLOCK iosb;",
	"      uint access = expectDir ? DIR_TRAVERSE_ATTR_ACCESS : FILE_READ_DATA_ATTR_SYNC;",
	"      uint share = 0x00000007u;",
	"      uint opts = expectDir ? (0x00200000u | 0x00000001u) : (0x00000020u | 0x00200000u | 0x00000040u);",
	"      int st = NtCreateFile(out child, access, ref oa, out iosb, IntPtr.Zero, 0u, share, 1u, opts, IntPtr.Zero, 0u);",
	"      if (st != 0) {",
	"        uint code = (uint)st;",
	"        if (code == 0xC0000034u || code == 0xC000003Au) throw new InvalidOperationException(\"MISSING\");",
	"        throw new InvalidOperationException(\"OUTSIDE\");",
	"      }",
	"      InspectHandle(child, expectDir, out size);",
	"      return child;",
	"    } catch {",
	"      if (child != IntPtr.Zero && child != new IntPtr(-1)) CloseHandle(child);",
	"      throw;",
	"    } finally {",
	"      Marshal.FreeHGlobal(uPtr);",
	"      Marshal.FreeHGlobal(namePtr);",
	"    }",
	"  }",
	"  private static IntPtr OpenRootChain(string driveRoot, string rawRootSegs) {",
	"    long sz;",
	"    IntPtr dh = OpenDriveRoot(driveRoot);",
	"    try {",
	"      foreach (string seg in SplitSegs(rawRootSegs)) {",
	"        IntPtr next = OpenRelative(dh, seg, true, out sz);",
	"        CloseHandle(dh);",
	"        dh = next;",
	"      }",
	"      return dh;",
	"    } catch {",
	"      CloseHandle(dh);",
	"      throw;",
	"    }",
	"  }",
	"  private static byte[] ReadFromHeldRoot(IntPtr rootDh, string rawRelParts, long limit) {",
	"    string[] relParts = SplitSegs(rawRelParts);",
	"    if (relParts.Length == 0 || rootDh == IntPtr.Zero || rootDh == new IntPtr(-1)) throw new InvalidOperationException(\"OUTSIDE\");",
	"    long sz;",
	"    IntPtr dh = rootDh;",
	"    bool ownsDh = false;",
	"    try {",
	"      for (int i = 0; i < relParts.Length - 1; i++) {",
	"        IntPtr next = OpenRelative(dh, relParts[i], true, out sz);",
	"        if (ownsDh) CloseHandle(dh);",
	"        dh = next;",
	"        ownsDh = true;",
	"      }",
	"      IntPtr fh = OpenRelative(dh, relParts[relParts.Length - 1], false, out sz);",
	"      using (var sfh = new SafeFileHandle(fh, true)) {",
	"        if (sz > limit) throw new InvalidOperationException(\"TOO_LARGE\");",
	"        using (var fs = new FileStream(sfh, FileAccess.Read, 65536, false))",
	"        using (var ms = new MemoryStream((int)Math.Min(Math.Max(sz, 0L), Math.Min(limit + 1L, 65536L)))) {",
	"          byte[] buf = new byte[65536];",
	"          long total = 0;",
	"          while (total <= limit) {",
	"            int want = (int)Math.Min(65536L, limit + 1 - total);",
	"            int n = fs.Read(buf, 0, want);",
	"            if (n <= 0) break;",
	"            total += n;",
	"            if (total > limit) throw new InvalidOperationException(\"TOO_LARGE\");",
	"            ms.Write(buf, 0, n);",
	"          }",
	"          return ms.ToArray();",
	"        }",
	"      }",
	"    } finally {",
	"      if (ownsDh) CloseHandle(dh);",
	"    }",
	"  }",
	"  private static string ReadLineUtf8(Stream s) {",
	"    using (var ms = new MemoryStream()) {",
	"      while (true) {",
	"        int b = s.ReadByte();",
	"        if (b < 0) return ms.Length == 0 ? null : Encoding.UTF8.GetString(ms.ToArray()).TrimEnd('\\r');",
	"        if (b == 10) return Encoding.UTF8.GetString(ms.ToArray()).TrimEnd('\\r');",
	"        if (ms.Length > 1048576) throw new InvalidOperationException(\"OUTSIDE\");",
	"        ms.WriteByte((byte)b);",
	"      }",
	"    }",
	"  }",
	"  private static void WriteLineUtf8(Stream s, string line) {",
	"    byte[] bytes = Encoding.UTF8.GetBytes(line + \"\\n\");",
	"    s.Write(bytes, 0, bytes.Length);",
	"    s.Flush();",
	"  }",
	"  public static void RunServer() {",
	"    var slots = new Dictionary<int, IntPtr>();",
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
	"          if (op == \"OPEN\" && cols.Length == 3) {",
	"            IntPtr dh = OpenRootChain(DecodeB64(cols[1]), DecodeB64(cols[2]));",
	"            int id = nextSlot++;",
	"            slots[id] = dh;",
	"            WriteLineUtf8(stdout, \"OK\\t\" + id.ToString());",
	"          } else if (op == \"READ\" && cols.Length == 4) {",
	"            int id = int.Parse(cols[1]);",
	"            long lim = long.Parse(cols[2]);",
	"            IntPtr rootDh;",
	"            if (!slots.TryGetValue(id, out rootDh)) throw new InvalidOperationException(\"OUTSIDE\");",
	"            byte[] data = ReadFromHeldRoot(rootDh, DecodeB64(cols[3]), lim);",
	"            byte[] hdr = Encoding.UTF8.GetBytes(\"OK\\t\" + data.Length.ToString() + \"\\n\");",
	"            stdout.Write(hdr, 0, hdr.Length);",
	"            if (data.Length > 0) stdout.Write(data, 0, data.Length);",
	"            stdout.Flush();",
	"          } else if (op == \"CLOSE\" && cols.Length == 2) {",
	"            int id = int.Parse(cols[1]);",
	"            IntPtr h;",
	"            if (slots.TryGetValue(id, out h)) {",
	"              slots.Remove(id);",
	"              if (h != IntPtr.Zero && h != new IntPtr(-1)) CloseHandle(h);",
	"            }",
	"            WriteLineUtf8(stdout, \"OK\\t0\");",
	"          } else {",
	"            WriteLineUtf8(stdout, \"ERR\\tOUTSIDE\");",
	"          }",
	"        } catch (Exception ex) {",
	"          string tag = (ex.Message == \"TOO_LARGE\" || ex.Message == \"MISSING\") ? ex.Message : \"OUTSIDE\";",
	"          WriteLineUtf8(stdout, \"ERR\\t\" + tag);",
	"        }",
	"      }",
	"    } finally {",
	"      foreach (IntPtr h in slots.Values) {",
	"        if (h != IntPtr.Zero && h != new IntPtr(-1)) CloseHandle(h);",
	"      }",
	"      slots.Clear();",
	"    }",
	"  }",
	"}",
	"'@",
	"[FhtNtServer]::RunServer()",
].join("\r\n");

const WIN32_PS_STDIN_BOOTSTRAP = [
	"$ErrorActionPreference = 'Stop'",
	"$s = [Console]::OpenStandardInput()",
	"$h = New-Object byte[] 8",
	"$o = 0; while ($o -lt 8) { $k = $s.Read($h, $o, 8 - $o); if ($k -le 0) { exit 1 }; $o += $k }",
	"$n = [int][Text.Encoding]::ASCII.GetString($h)",
	"$b = New-Object byte[] $n",
	"$o = 0; while ($o -lt $n) { $k = $s.Read($b, $o, $n - $o); if ($k -le 0) { exit 1 }; $o += $k }",
	"Invoke-Expression ([Text.Encoding]::UTF8.GetString($b))",
].join("\r\n");

export const WIN32_PS_STDIN_BOOTSTRAP_ENCODED = Buffer.from(WIN32_PS_STDIN_BOOTSTRAP, "utf16le").toString("base64");

const WIN32_BROKER_WORKER_ESM = `
import { spawn } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";

const bootSig = new Int32Array(workerData.bootSigBuf);
let pending = null;

function finishPending(res, transferList) {
  if (!pending) return;
  const cur = pending;
  pending = null;
  if (cur.hbTimer) {
    clearInterval(cur.hbTimer);
  }
  if (transferList && transferList.length > 0) {
    cur.replyPort.postMessage(res, transferList);
  } else {
    cur.replyPort.postMessage(res);
  }
  Atomics.store(cur.sig, 0, 1);
  Atomics.notify(cur.sig, 0);
}

function abortFatal(reason) {
  Atomics.store(bootSig, 0, -1);
  Atomics.notify(bootSig, 0);
  finishPending({ ok: false, error: reason || "OUTSIDE" });
}

process.on("uncaughtException", () => {
  abortFatal("OUTSIDE");
  process.exit(1);
});
process.on("unhandledRejection", () => {
  abortFatal("OUTSIDE");
  process.exit(1);
});

let child;
try {
  child = spawn(workerData.cmd, workerData.args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (typeof child.pid === "number" && child.pid > 0) {
    Atomics.store(bootSig, 1, child.pid);
  }
  if (typeof workerData.bootScript === "string" && workerData.bootScript.length > 0) {
    const bootBytes = Buffer.from(workerData.bootScript, "utf8");
    const bootHdr = Buffer.from(String(bootBytes.length).padStart(8, "0"), "ascii");
    child.stdin.write(bootHdr);
    child.stdin.write(bootBytes);
  }
} catch {
  abortFatal("OUTSIDE");
  process.exit(1);
}

const MAX_HEADER_BYTES = 256;
const headerScratch = Buffer.allocUnsafe(MAX_HEADER_BYTES);
let headerLen = 0;
let bodyOut = null;
let bodyView = null;
let bodyFilled = 0;
let stderrTail = "";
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
  bodyOut = null;
  bodyView = null;
  bodyFilled = 0;
  killChildHard();
  finishPending({ ok: false, error: tag });
}

function consumeStdoutChunk(chunk) {
  let offset = 0;
  while (offset < chunk.length) {
    if (!pending) {
      failProtocol("OUTSIDE");
      return;
    }
    if (bodyView !== null) {
      const need = bodyView.length - bodyFilled;
      const avail = chunk.length - offset;
      const take = Math.min(need, avail);
      if (take > 0) {
        chunk.copy(bodyView, bodyFilled, offset, offset + take);
        bodyFilled += take;
        offset += take;
      }
      if (bodyFilled === bodyView.length) {
        const done = bodyOut;
        bodyOut = null;
        bodyView = null;
        bodyFilled = 0;
        finishPending({ ok: true, bytes: done }, [done.buffer]);
      }
      continue;
    }

    const nl = chunk.indexOf(10, offset);
    if (nl < 0) {
      const avail = chunk.length - offset;
      if (headerLen + avail > MAX_HEADER_BYTES) {
        failProtocol("OUTSIDE");
        return;
      }
      chunk.copy(headerScratch, headerLen, offset, chunk.length);
      headerLen += avail;
      return;
    }

    const partLen = nl - offset;
    if (headerLen + partLen > MAX_HEADER_BYTES) {
      failProtocol("OUTSIDE");
      return;
    }
    if (partLen > 0) {
      chunk.copy(headerScratch, headerLen, offset, nl);
      headerLen += partLen;
    }
    offset = nl + 1;
    if (headerLen > 0 && headerScratch[headerLen - 1] === 13) {
      headerLen -= 1;
    }
    const header = headerScratch.toString("utf8", 0, headerLen);
    headerLen = 0;

    if (header.startsWith("ERR\\t")) {
      finishPending({ ok: false, error: header.slice(4) });
      continue;
    }
    if (!header.startsWith("OK\\t")) {
      failProtocol("OUTSIDE");
      return;
    }
    const rest = header.slice(3);
    if (!pending.expectBytes) {
      finishPending({ ok: true, text: rest });
      continue;
    }

    const len = Number(rest);
    if (!Number.isSafeInteger(len) || len < 0) {
      failProtocol("OUTSIDE");
      return;
    }
    if (len > pending.maxBytes) {
      failProtocol("TOO_LARGE");
      return;
    }
    if (len === 0) {
      const empty = new Uint8Array(0);
      finishPending({ ok: true, bytes: empty }, [empty.buffer]);
      continue;
    }
    bodyOut = new Uint8Array(len);
    bodyView = Buffer.from(bodyOut.buffer, 0, len);
    bodyFilled = 0;
  }
}

child.stdout.on("data", consumeStdoutChunk);

child.stderr.on("data", (chunk) => {
  stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
});

function clearParserStateAndPending() {
  headerLen = 0;
  bodyOut = null;
  bodyView = null;
  bodyFilled = 0;
  finishPending({ ok: false, error: stderrTail || "OUTSIDE" });
}

child.on("error", () => {
  protocolBroken = true;
  if (typeof child.pid !== "number" || child.pid <= 0) {
    childExited = true;
    Atomics.store(bootSig, 1, 0);
  }
  clearParserStateAndPending();
});

child.on("exit", () => {
  protocolBroken = true;
  childExited = true;
  Atomics.store(bootSig, 1, 0);
  clearParserStateAndPending();
});

child.on("close", () => {
  protocolBroken = true;
  if (child.exitCode !== null || child.signalCode !== null) {
    childExited = true;
    Atomics.store(bootSig, 1, 0);
  }
  clearParserStateAndPending();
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
    msg.replyPort.postMessage({ ok: false, error: stderrTail || "OUTSIDE" });
    Atomics.store(sig, 0, 1);
    Atomics.notify(sig, 0);
    return;
  }
  const hbTimer = setInterval(() => {
    Atomics.add(sig, 2, 1);
    Atomics.notify(sig, 2);
  }, 25);
  pending = {
    replyPort: msg.replyPort,
    sig,
    hbTimer,
    expectBytes: Boolean(msg.expectBytes),
    maxBytes: typeof msg.maxBytes === "number" ? msg.maxBytes : 0,
  };
  try {
    child.stdin.write(msg.line + "\\n");
  } catch {
    protocolBroken = true;
    killChildHard();
    finishPending({ ok: false, error: "OUTSIDE" });
  }
});

Atomics.store(bootSig, 0, 1);
Atomics.notify(bootSig, 0);
`;

const WIN32_BROKER_WORKER_URL = new URL(
	`data:text/javascript;base64,${Buffer.from(WIN32_BROKER_WORKER_ESM, "utf8").toString("base64")}`,
);

function resolveWindowsPowerShellExecutable(): string {
	const systemRoot = process.env["SystemRoot"] || "C:\\Windows";
	return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

interface Win32BrokerResponse {
	readonly ok: boolean;
	readonly text?: string;
	readonly bytes?: Uint8Array;
	readonly error?: string;
}

export class Win32LiveHandleBroker {
	private worker: Worker | null = null;
	private bootSig: Int32Array | null = null;
	private disposed = false;
	private workerDead = false;
	private forceKillHelper = false;
	private activeSig: Int32Array | null = null;
	private readonly spawnCmd: string;
	private readonly spawnArgs: readonly string[];
	private readonly bootScript: string;
	private readonly defaultTimeoutMs: number;

	public constructor(customSpawn?: {
		readonly command: string;
		readonly args: readonly string[];
		readonly bootScript?: string;
		readonly requestTimeoutMs?: number;
	}) {
		this.spawnCmd = customSpawn?.command ?? resolveWindowsPowerShellExecutable();
		this.spawnArgs = customSpawn?.args ?? [
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			WIN32_PS_STDIN_BOOTSTRAP_ENCODED,
		];
		this.bootScript = customSpawn ? (customSpawn.bootScript ?? "") : WIN32_NT_HANDLE_SERVER_PS;
		this.defaultTimeoutMs =
			typeof customSpawn?.requestTimeoutMs === "number" && customSpawn.requestTimeoutMs > 0
				? customSpawn.requestTimeoutMs
				: 20_000;
	}

	public get helperPid(): number {
		return this.bootSig ? Atomics.load(this.bootSig, 1) : 0;
	}

	private wakeActiveOnFatal(bootSig?: Int32Array): void {
		this.workerDead = true;
		if (bootSig) {
			Atomics.store(bootSig, 0, -1);
			Atomics.notify(bootSig, 0);
		}
		if (this.activeSig) {
			Atomics.store(this.activeSig, 0, -1);
			Atomics.notify(this.activeSig, 0);
		}
	}

	private ensureWorker(): Worker {
		if (this.disposed || this.workerDead) {
			throw new Error("OUTSIDE");
		}
		if (!this.worker) {
			// bootSig[0] = boot state (0=pending, 1=ready, -1=fatal), bootSig[1] = active child PID (0 when exited)
			const bootSigBuf = new SharedArrayBuffer(8);
			const bootSig = new Int32Array(bootSigBuf);
			this.bootSig = bootSig;
			const w = new Worker(WIN32_BROKER_WORKER_URL, {
				workerData: {
					cmd: this.spawnCmd,
					args: [...this.spawnArgs],
					bootScript: this.bootScript,
					bootSigBuf,
				},
			});
			w.on("error", () => {
				this.wakeActiveOnFatal(bootSig);
			});
			w.on("exit", () => {
				this.wakeActiveOnFatal(bootSig);
			});
			w.unref();
			this.worker = w;
			const bootRes = Atomics.wait(bootSig, 0, 0, 5_000);
			if (bootRes === "timed-out" || Atomics.load(bootSig, 0) !== 1 || this.workerDead) {
				this.workerDead = true;
				this.dispose();
				throw new Error("OUTSIDE");
			}
		}
		return this.worker;
	}

	private request(line: string, expectBytes: boolean, maxBytes = 0, timeoutMs = this.defaultTimeoutMs): Win32BrokerResponse {
		let worker: Worker;
		try {
			worker = this.ensureWorker();
		} catch {
			return { ok: false, error: "OUTSIDE" };
		}
		// sig[0] = completion (0=pending, 1=done, -1=fatal), sig[1] = accepted, sig[2] = worker heartbeat
		const sigBuf = new SharedArrayBuffer(12);
		const sig = new Int32Array(sigBuf);
		const { port1, port2 } = new MessageChannel();
		this.activeSig = sig;
		try {
			worker.postMessage({ op: "cmd", line, expectBytes, maxBytes, sigBuf, replyPort: port2 }, [port2]);
			const acceptWindowMs = Math.min(300, timeoutMs);
			if (Atomics.load(sig, 1) === 0 && Atomics.load(sig, 0) === 0) {
				Atomics.wait(sig, 1, 0, acceptWindowMs);
			}
			if (Atomics.load(sig, 1) === 0 && Atomics.load(sig, 0) === 0) {
				this.workerDead = true;
				this.dispose();
				return { ok: false, error: "OUTSIDE" };
			}
			const deadline = Date.now() + timeoutMs;
			let lastTick = Atomics.load(sig, 2);
			let lastTickAt = Date.now();
			while (Atomics.load(sig, 0) === 0) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					// Worker is still alive and ticking heartbeats, while the helper child timed out:
					// keep workerDead=false so dispose() sends forceKill shutdown AND kills helperPid directly.
					this.forceKillHelper = true;
					this.dispose();
					return { ok: false, error: "OUTSIDE" };
				}
				Atomics.wait(sig, 0, 0, Math.min(50, remaining));
				if (Atomics.load(sig, 0) !== 0) break;
				const curTick = Atomics.load(sig, 2);
				const now = Date.now();
				if (curTick !== lastTick) {
					lastTick = curTick;
					lastTickAt = now;
				} else if (now - lastTickAt > 600) {
					this.workerDead = true;
					this.dispose();
					return { ok: false, error: "OUTSIDE" };
				}
			}
			if (Atomics.load(sig, 0) < 0) {
				this.workerDead = true;
				this.dispose();
				return { ok: false, error: "OUTSIDE" };
			}
			const received = receiveMessageOnPort(port1);
			if (!received || !isJsonObject(received.message)) {
				return { ok: false, error: "OUTSIDE" };
			}
			return received.message as unknown as Win32BrokerResponse;
		} catch {
			this.workerDead = true;
			this.dispose();
			return { ok: false, error: "OUTSIDE" };
		} finally {
			this.activeSig = null;
			port1.close();
		}
	}

	public openRoot(driveRoot: string, segments: readonly string[]): number | null {
		const b64Drive = Buffer.from(driveRoot, "utf8").toString("base64");
		const b64Segs = Buffer.from(segments.join("\n"), "utf8").toString("base64");
		const res = this.request(`OPEN\t${b64Drive}\t${b64Segs}`, false);
		if (!res.ok || typeof res.text !== "string") return null;
		const slotId = Number(res.text);
		return Number.isSafeInteger(slotId) && slotId > 0 ? slotId : null;
	}

	public readChild(slotId: number, relParts: readonly string[], limit: number, outsideMessage: string): Buffer {
		const b64Parts = Buffer.from(relParts.join("\n"), "utf8").toString("base64");
		const res = this.request(`READ\t${slotId}\t${limit}\t${b64Parts}`, true, limit);
		if (!res.ok || !(res.bytes instanceof Uint8Array)) {
			if (res.error === "TOO_LARGE") {
				throw new Error("image is too large.");
			}
			if (res.error === "MISSING") {
				throw new Error("image does not exist or is not a regular file.");
			}
			throw new Error(outsideMessage);
		}
		return Buffer.from(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength);
	}

	public closeSlot(slotId: number): void {
		if (this.disposed || this.workerDead || !this.worker) return;
		try {
			this.request(`CLOSE\t${slotId}`, false, 0, Math.min(2_000, this.defaultTimeoutMs));
		} catch {
			// Best-effort slot close; dispose() terminates the helper and closes all slots.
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
		if (w) {
			void w.terminate();
		}
	}
}

interface PinnedDirectoryHandle {
	readonly fd: number | null;
	readonly dev: number;
	readonly ino: number;
	readonly winBroker: Win32LiveHandleBroker | null;
	readonly winSlotId: number | null;
	readonly ownsWinBroker: boolean;
	readonly driveRoot: string;
	readonly realPath: string;
	readonly rootSegments: readonly string[];
}

function closePinnedHandle(handle: PinnedDirectoryHandle | null): void {
	if (!handle) return;
	if (handle.fd !== null) {
		try {
			closeSync(handle.fd);
		} catch {
			// Ignore double-close.
		}
	}
	if (handle.winBroker && handle.winSlotId !== null) {
		handle.winBroker.closeSlot(handle.winSlotId);
	}
	if (handle.ownsWinBroker && handle.winBroker) {
		handle.winBroker.dispose();
	}
}

function openAnchoredDirectory(
	dirPath: string,
	options?: { readonly leafNoFollow?: boolean; readonly winBroker?: Win32LiveHandleBroker | null },
): PinnedDirectoryHandle | null {
	const resolved = resolve(dirPath);
	if (process.platform === "win32") {
		let real: string;
		if (options?.leafNoFollow) {
			const parentReal = tryRealpath(dirname(resolved));
			const leaf = basename(resolved);
			if (!parentReal || !leaf || leaf === "." || leaf === "..") return null;
			real = join(parentReal, leaf);
		} else {
			const resolvedReal = tryRealpath(resolved);
			if (!resolvedReal) return null;
			real = resolvedReal;
		}
		const parsed = parse(real);
		if (!parsed.root) return null;
		const segments = real
			.slice(parsed.root.length)
			.split(/[\\/]+/)
			.filter(Boolean);
		if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.includes(":") || seg.includes("\n") || seg.includes("\r"))) {
			return null;
		}
		const ownsWinBroker = !options?.winBroker;
		const broker = options?.winBroker ?? new Win32LiveHandleBroker();
		try {
			const slotId = broker.openRoot(parsed.root, segments);
			if (slotId === null) {
				if (ownsWinBroker) broker.dispose();
				return null;
			}
			return {
				fd: null,
				dev: 0,
				ino: 0,
				winBroker: broker,
				winSlotId: slotId,
				ownsWinBroker,
				driveRoot: parsed.root,
				realPath: real,
				rootSegments: segments,
			};
		} catch {
			if (ownsWinBroker) broker.dispose();
			return null;
		}
	}

	let real: string;
	if (options?.leafNoFollow) {
		const parentReal = tryRealpath(dirname(resolved));
		const leaf = basename(resolved);
		if (!parentReal || !leaf || leaf === "." || leaf === "..") return null;
		real = parentReal === "/" ? `/${leaf}` : `${parentReal}/${leaf}`;
	} else {
		const resolvedReal = tryRealpath(resolved);
		if (!resolvedReal) return null;
		real = resolvedReal;
	}
	const rootSegments = real.split("/").filter(Boolean);

	if (process.platform === "linux") {
		let fd: number;
		try {
			fd = openLinuxTraverseDir("/");
		} catch {
			return null;
		}
		for (const seg of rootSegments) {
			let nextFd: number;
			try {
				nextFd = openLinuxTraverseDir(`/proc/self/fd/${fd}/${seg}`);
			} catch {
				closeSync(fd);
				return null;
			}
			closeSync(fd);
			fd = nextFd;
		}
		try {
			const st = fstatSync(fd);
			if (!st.isDirectory()) {
				closeSync(fd);
				return null;
			}
			return {
				fd,
				dev: st.dev,
				ino: st.ino,
				winBroker: null,
				winSlotId: null,
				ownsWinBroker: false,
				driveRoot: "/",
				realPath: real,
				rootSegments,
			};
		} catch {
			closeSync(fd);
			return null;
		}
	}

	// macOS: hold `fd` open (`O_SEARCH | O_NOFOLLOW`) so `(dev, ino)` cannot be
	// recycled, and verify `fd` via a component-by-component, descriptor-relative
	// `O_SEARCH | O_NOFOLLOW` walk from `/` (`slashFd` on fd 3) to `fd`'s exact `(dev, ino)`.
	let fd: number;
	try {
		fd = openSync(
			real,
			DARWIN_O_EXEC | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0),
		);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isDirectory()) {
			closeSync(fd);
			return null;
		}
		let slashFd: number;
		try {
			slashFd = openSync("/", DARWIN_O_EXEC | (constants.O_DIRECTORY ?? 0));
		} catch {
			closeSync(fd);
			return null;
		}
		try {
			const slashStat = fstatSync(slashFd);
			if (!slashStat.isDirectory()) {
				closeSync(fd);
				return null;
			}
			execFileSync(
				"/usr/bin/perl",
				[
					"-e",
					DARWIN_VERIFY_DIR_FROM_SLASH_PERL,
					String(slashStat.dev),
					String(slashStat.ino),
					String(st.dev),
					String(st.ino),
					...rootSegments,
				],
				{
					stdio: ["ignore", "pipe", "pipe", slashFd],
					timeout: 15_000,
				},
			);
		} finally {
			closeSync(slashFd);
		}
		return {
			fd,
			dev: st.dev,
			ino: st.ino,
			winBroker: null,
			winSlotId: null,
			ownsWinBroker: false,
			driveRoot: "/",
			realPath: real,
			rootSegments,
		};
	} catch {
		closeSync(fd);
		return null;
	}
}

function readFromOpenRegularFd(fd: number, limit: number): Buffer {
	const fdStat = fstatSync(fd);
	if (!fdStat.isFile()) {
		throw new Error("image does not exist or is not a regular file.");
	}
	if (fdStat.size > limit) {
		throw new Error("image is too large.");
	}
	const maxRead = limit + 1;
	const chunks: Buffer[] = [];
	let total = 0;
	const scratch = Buffer.allocUnsafe(Math.min(65_536, Math.max(4096, fdStat.size + 1)));
	while (total < maxRead) {
		const toRead = Math.min(scratch.length, maxRead - total);
		const n = readSync(fd, scratch, 0, toRead, null);
		if (n <= 0) break;
		chunks.push(Buffer.from(scratch.subarray(0, n)));
		total += n;
	}
	if (total > limit) {
		throw new Error("image is too large.");
	}
	return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function hasPathSeparatorInSegment(part: string): boolean {
	return part.includes("/") || (process.platform === "win32" && part.includes("\\"));
}

function readBoundedFileByHandleWalk(
	pinnedRoot: PinnedDirectoryHandle,
	relParts: readonly string[],
	limit: number,
	outsideMessage: string,
): Buffer {
	if (relParts.length === 0 || relParts.some((p) => !p || p === "." || p === ".." || hasPathSeparatorInSegment(p))) {
		throw new Error(outsideMessage);
	}

	if (process.platform === "linux") {
		if (pinnedRoot.fd === null) {
			throw new Error(outsideMessage);
		}
		let dirFd = pinnedRoot.fd;
		let ownsDirFd = false;
		try {
			for (let i = 0; i < relParts.length - 1; i += 1) {
				let nextFd: number;
				try {
					nextFd = openLinuxTraverseDir(`/proc/self/fd/${dirFd}/${relParts[i]!}`);
				} catch (err) {
					const code = fsErrorCode(err);
					if (code === "ENOENT") {
						throw new Error("image does not exist or is not a regular file.");
					}
					throw new Error(outsideMessage);
				}
				if (ownsDirFd) closeSync(dirFd);
				dirFd = nextFd;
				ownsDirFd = true;
			}
			const leafName = relParts[relParts.length - 1]!;
			let leafFd: number;
			try {
				leafFd = openSync(
					`/proc/self/fd/${dirFd}/${leafName}`,
					constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
				);
			} catch (err) {
				const code = fsErrorCode(err);
				if (code === "ELOOP") {
					throw new Error(outsideMessage);
				}
				throw new Error("image does not exist or is not a regular file.");
			}
			try {
				return readFromOpenRegularFd(leafFd, limit);
			} finally {
				closeSync(leafFd);
			}
		} finally {
			if (ownsDirFd) {
				try {
					closeSync(dirFd);
				} catch {
					// Already closed.
				}
			}
		}
	}

	if (process.platform === "darwin") {
		if (pinnedRoot.fd === null) {
			throw new Error(outsideMessage);
		}
		try {
			return execFileSync(
				"/usr/bin/perl",
				[
					"-e",
					DARWIN_HANDLE_READ_PERL,
					String(pinnedRoot.dev),
					String(pinnedRoot.ino),
					String(limit),
					...relParts,
				],
				{
					encoding: "buffer",
					maxBuffer: limit + 1024 * 1024,
					stdio: ["ignore", "pipe", "pipe", pinnedRoot.fd],
					timeout: 15_000,
				},
			);
		} catch (err) {
			const stderr =
				err && typeof err === "object" && "stderr" in err && Buffer.isBuffer((err as { stderr?: unknown }).stderr)
					? ((err as { stderr: Buffer }).stderr.toString("utf8"))
					: "";
			if (stderr.includes("TOO_LARGE")) {
				throw new Error("image is too large.");
			}
			if (stderr.includes("OUTSIDE")) {
				throw new Error(outsideMessage);
			}
			throw new Error("image does not exist or is not a regular file.");
		}
	}

	if (process.platform === "win32") {
		if (
			!pinnedRoot.winBroker ||
			pinnedRoot.winSlotId === null ||
			relParts.some((p) => p.includes(":") || p.includes("\n") || p.includes("\r") || p.includes("\0"))
		) {
			throw new Error(outsideMessage);
		}
		return pinnedRoot.winBroker.readChild(pinnedRoot.winSlotId, relParts, limit, outsideMessage);
	}

	// Unsupported non-POSIX / non-Windows host: fail closed rather than falling back to unanchored pathnames.
	throw new Error(outsideMessage);
}

interface AuthorizedImageRoot {
	readonly lexicalRoot: string;
	readonly handle: PinnedDirectoryHandle;
	readonly requiredFirstSegment?: string;
}

function isSameOrInsideDir(dirPath: string, candidatePath: string): boolean {
	return resolve(dirPath) === resolve(candidatePath) || isStrictlyInsideDir(dirPath, candidatePath);
}

function buildSessionProtectedPrefixes(sessionDir?: string | null): readonly string[] {
	if (!sessionDir) return [];
	const prefixes = new Set<string>();
	const lexicalSession = resolve(sessionDir);
	prefixes.add(lexicalSession);
	const parentDir = dirname(lexicalSession);
	if (basename(parentDir) === "sessions") {
		prefixes.add(parentDir);
		const parentReal = tryRealpath(parentDir);
		if (parentReal) prefixes.add(parentReal);
		const homeRoot = dirname(parentDir);
		if (homeRoot && homeRoot !== "/" && dirname(homeRoot) !== homeRoot) {
			prefixes.add(homeRoot);
			const homeReal = tryRealpath(homeRoot);
			if (homeReal) prefixes.add(homeReal);
		}
	} else {
		const sessionParentReal = tryRealpath(parentDir);
		if (sessionParentReal) {
			prefixes.add(join(sessionParentReal, basename(lexicalSession)));
		}
	}
	return [...prefixes];
}

function buildAuthorizedImageRoots(
	baseWorkdir: string,
	sessionDir?: string | null,
	winBroker?: Win32LiveHandleBroker | null,
): AuthorizedImageRoot[] {
	const roots: AuthorizedImageRoot[] = [];
	if (sessionDir) {
		const lexicalSession = resolve(sessionDir);
		const handle = openAnchoredDirectory(lexicalSession, { leafNoFollow: true, winBroker });
		if (handle) {
			roots.push({
				lexicalRoot: lexicalSession,
				handle,
				requiredFirstSegment: "images",
			});
		}
	}
	for (const raw of [baseWorkdir, resolve(tmpdir()), resolve("/tmp")]) {
		const handle = openAnchoredDirectory(raw, { leafNoFollow: false, winBroker });
		if (!handle) continue;
		roots.push({ lexicalRoot: raw, handle });
	}
	return roots;
}

function matchAuthorizedRoot(
	roots: readonly AuthorizedImageRoot[],
	targetPath: string,
	useRealRoot: boolean,
	protectedSessionPrefixes: readonly string[],
): { readonly root: AuthorizedImageRoot; readonly relParts: readonly string[] } | null {
	const insideProtectedSessionTree = protectedSessionPrefixes.some((prefix) => isSameOrInsideDir(prefix, targetPath));
	for (const root of roots) {
		if (insideProtectedSessionTree && root.requiredFirstSegment === undefined) {
			// Any path inside the session store / home tree must only be authorized via the
			// active pinned session root (requiring `<sessionDir>/images/...`), never via an
			// enclosing `/tmp` or `workdir` wildcard root.
			continue;
		}
		const base = useRealRoot ? root.handle.realPath : root.lexicalRoot;
		if (!isStrictlyInsideDir(base, targetPath)) continue;
		const parts = relative(base, targetPath).split(sep).filter(Boolean);
		if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) continue;
		if (root.requiredFirstSegment !== undefined) {
			if (parts.length < 2 || parts[0] !== root.requiredFirstSegment) {
				continue;
			}
		}
		return { root, relParts: parts };
	}
	return null;
}

export function readLocalImageBytes(
	rawInput: string,
	workdir: string,
	options?: {
		readonly sessionDir?: string | null;
		readonly maxBytes?: number;
		readonly allowLocalImage?: (resolvedPath: string) => boolean;
	},
): Buffer {
	let raw = rawInput;
	if (raw.toLowerCase().startsWith("file:")) {
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(raw);
		} catch {
			throw new Error("not a local file URL.");
		}
		const host = parsedUrl.hostname.toLowerCase();
		if (parsedUrl.protocol !== "file:" || (host !== "" && host !== "localhost") || !parsedUrl.pathname.startsWith("/")) {
			throw new Error("not a local file URL.");
		}
		try {
			decodeURIComponent(parsedUrl.pathname);
			raw = fileURLToPath(parsedUrl);
		} catch {
			throw new Error("not a local file URL.");
		}
	}
	if (raw.includes("\0")) {
		throw new Error("local image path contains a NUL byte.");
	}

	const outsideMsg = "image is outside the working, attachment and temporary directories.";
	const baseWorkdir = resolve(workdir || "/app");
	const candidate = resolve(baseWorkdir, expandHomePrefix(raw));
	const protectedPrefixes = buildSessionProtectedPrefixes(options?.sessionDir);
	const winBroker = process.platform === "win32" ? new Win32LiveHandleBroker() : null;
	let roots: AuthorizedImageRoot[] = [];
	try {
		roots = buildAuthorizedImageRoots(baseWorkdir, options?.sessionDir, winBroker);
		if (
			!matchAuthorizedRoot(roots, candidate, false, protectedPrefixes) &&
			!matchAuthorizedRoot(roots, candidate, true, protectedPrefixes)
		) {
			throw new Error(outsideMsg);
		}

		const directMatch =
			matchAuthorizedRoot(roots, candidate, true, protectedPrefixes) ??
			matchAuthorizedRoot(roots, candidate, false, protectedPrefixes);
		let walkRoot: AuthorizedImageRoot;
		let walkParts: readonly string[];
		if (directMatch && directMatch.root.requiredFirstSegment !== undefined) {
			walkRoot = directMatch.root;
			walkParts = directMatch.relParts;
		} else {
			let realTarget: string;
			try {
				realTarget = realpathSync(candidate);
			} catch {
				throw new Error("image does not exist or is not a regular file.");
			}
			const resolvedMatch = matchAuthorizedRoot(roots, realTarget, true, protectedPrefixes);
			if (!resolvedMatch) {
				throw new Error(outsideMsg);
			}
			walkRoot = resolvedMatch.root;
			walkParts = resolvedMatch.relParts;
		}

		const canonicalPath = join(walkRoot.handle.realPath, ...walkParts);
		if (options?.allowLocalImage && !options.allowLocalImage(canonicalPath)) {
			throw new Error(outsideMsg);
		}

		const cap = options?.maxBytes;
		const limit =
			typeof cap === "number" && Number.isFinite(cap) && cap > 0
				? Math.min(Math.floor(cap), MAX_LOCAL_IMAGE_BYTES)
				: MAX_LOCAL_IMAGE_BYTES;
		const data = readBoundedFileByHandleWalk(walkRoot.handle, walkParts, limit, outsideMsg);
		if (!imageMime(data)) {
			throw new Error("not a supported PNG, JPEG, GIF or WEBP image.");
		}
		return data;
	} finally {
		for (const root of roots) {
			closePinnedHandle(root.handle);
		}
		winBroker?.dispose();
	}
}

function isVerifiedExistingSnapshotBlob(targetPath: string, expectedBytes: number, expectedDigest: string): boolean {
	let fd = -1;
	try {
		fd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const fst = fstatSync(fd);
		if (!fst.isFile()) {
			throw new Error("invalid image storage directory.");
		}
		if (fst.size !== expectedBytes) {
			return false;
		}
		const hasher = createHash("sha256");
		const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, expectedBytes)));
		let remaining = expectedBytes;
		while (remaining > 0) {
			const chunkLen = Math.min(buf.length, remaining);
			const n = readSync(fd, buf, 0, chunkLen, null);
			if (n <= 0) {
				return false;
			}
			hasher.update(buf.subarray(0, n));
			remaining -= n;
		}
		const extra = readSync(fd, buf, 0, 1, null);
		if (extra !== 0) {
			return false;
		}
		return hasher.digest("hex") === expectedDigest;
	} catch (err) {
		if (err instanceof Error && err.message === "invalid image storage directory.") {
			throw err;
		}
		const code = err && typeof err === "object" && "code" in err ? (err as { code?: string }).code : undefined;
		if (code === "ELOOP" || code === "EISDIR") {
			throw new Error("invalid image storage directory.");
		}
		return false;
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

export function storeImageSnapshot(sessionDir: string, data: Uint8Array): string {
	const sessionStat = lstatSync(sessionDir, { throwIfNoEntry: false });
	if (sessionStat && (sessionStat.isSymbolicLink() || !sessionStat.isDirectory())) {
		throw new Error("invalid image storage directory.");
	}
	const folder = join(sessionDir, IMAGE_SNAPSHOT_DIRECTORY);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const folderStat = lstatSync(folder, { throwIfNoEntry: false });
	if (!folderStat || folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
		throw new Error("invalid image storage directory.");
	}
	const digest = createHash("sha256").update(data).digest("hex");
	const target = join(folder, digest);
	const existing = lstatSync(target, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new Error("invalid image storage directory.");
	}
	const needsWrite = !existing || !isVerifiedExistingSnapshotBlob(target, data.byteLength, digest);
	if (needsWrite) {
		const temp = join(folder, `.img-${randomUUID()}.tmp`);
		const tempFd = openSync(
			temp,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		let tempFdOpen = true;
		let tempRenamed = false;
		try {
			writeFileSync(tempFd, data);
			closeSync(tempFd);
			tempFdOpen = false;
			try {
				renameSync(temp, target);
				tempRenamed = true;
			} catch (renErr) {
				const code = renErr && typeof renErr === "object" && "code" in renErr ? (renErr as { code?: string }).code : undefined;
				if (code === "EACCES" || code === "EPERM") {
					const recheck = lstatSync(target, { throwIfNoEntry: false });
					if (recheck && (recheck.isSymbolicLink() || !recheck.isFile())) {
						throw new Error("invalid image storage directory.");
					}
					let tfd = -1;
					try {
						tfd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
						if (fstatSync(tfd).isFile()) {
							fchmodSync(tfd, 0o600);
						}
					} catch {
						// Re-attempt rename below to surface original error if repair cannot run.
					} finally {
						if (tfd >= 0) {
							try {
								closeSync(tfd);
							} catch {}
						}
					}
					renameSync(temp, target);
					tempRenamed = true;
				} else {
					throw renErr;
				}
			}
		} finally {
			if (tempFdOpen) {
				try {
					closeSync(tempFd);
				} catch {
					// Already closed.
				}
			}
			if (!tempRenamed) {
				try {
					unlinkSync(temp);
				} catch {
					// Already renamed or removed.
				}
			}
		}
	}
	return `${IMAGE_SNAPSHOT_PREFIX}${digest}`;
}

export function readImageSnapshotBytes(
	sessionDir: string,
	refUrl: string,
	maxBytes: number = MAX_LOCAL_IMAGE_BYTES,
): { readonly bytes: Buffer; readonly mime: string } {
	if (!refUrl.startsWith(IMAGE_SNAPSHOT_PREFIX)) {
		throw new Error("invalid image snapshot.");
	}
	const digest = refUrl.slice(IMAGE_SNAPSHOT_PREFIX.length);
	if (!SNAPSHOT_DIGEST_RE.test(digest)) {
		throw new Error("invalid image snapshot.");
	}
	const sessionHandle = openAnchoredDirectory(resolve(sessionDir), { leafNoFollow: true });
	if (!sessionHandle) {
		throw new Error("invalid image snapshot.");
	}
	const limit =
		typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
			? Math.min(Math.floor(maxBytes), MAX_LOCAL_IMAGE_BYTES)
			: MAX_LOCAL_IMAGE_BYTES;
	let bytes: Buffer;
	try {
		try {
			bytes = readBoundedFileByHandleWalk(
				sessionHandle,
				[IMAGE_SNAPSHOT_DIRECTORY, digest],
				limit,
				"invalid image snapshot.",
			);
		} catch (err) {
			if (err instanceof Error && err.message === "image is too large.") {
				throw err;
			}
			throw new Error("invalid image snapshot.");
		}
	} finally {
		closePinnedHandle(sessionHandle);
	}
	if (createHash("sha256").update(bytes).digest("hex") !== digest) {
		throw new Error("image snapshot has changed.");
	}
	const mime = imageMime(bytes);
	if (!mime) {
		throw new Error("not a supported PNG, JPEG, GIF or WEBP image.");
	}
	return { bytes, mime };
}

function extractBlockImageUrl(block: JsonObject, isGeminiPart: boolean): string | null {
	if (isGeminiPart) {
		if (isJsonObject(block["inlineData"]) && block["inlineData"]["data"]) {
			return null;
		}
		if (isJsonObject(block["fileData"]) && typeof block["fileData"]["fileUri"] === "string" && block["fileData"]["fileUri"]) {
			return block["fileData"]["fileUri"];
		}
	}
	const kind = block["type"];
	if (kind === "image") {
		const source = block["source"];
		if (isJsonObject(source)) {
			if (source["type"] === "base64" && typeof source["data"] === "string" && source["data"]) {
				return null;
			}
			if (source["type"] === "url" && typeof source["url"] === "string" && source["url"]) {
				return source["url"];
			}
		}
		return typeof block["path"] === "string" && block["path"] ? block["path"] : null;
	}
	if (kind === "image_url" || kind === "input_image") {
		let raw: JsonValue | undefined = block["image_url"];
		while (isJsonObject(raw)) {
			raw = raw["url"] ?? raw["image_url"];
		}
		if (typeof raw === "string" && raw) return raw;
		return typeof block["path"] === "string" && block["path"] ? block["path"] : null;
	}
	return null;
}

function replaceUserMessageImages(
	items: readonly JsonObject[],
	provider: ProviderName,
	convert: (url: string) => string | null,
): JsonObject[] {
	const isGemini = provider === "gemini";

	const convertPart = (block: JsonValue): JsonValue => {
		if (!isJsonObject(block)) return block;
		if (!isGemini && block["type"] === "tool_result" && Array.isArray(block["content"])) {
			return convertContentMessage(block, "content");
		}
		const url = extractBlockImageUrl(block, isGemini);
		if (typeof url !== "string" || !url) {
			return block;
		}
		const cache = "cache_control" in block && block["cache_control"] !== undefined
			? { cache_control: block["cache_control"] }
			: {};
		let converted: string | null;
		try {
			converted = convert(url);
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			if (isGemini) {
				return { text: `[harness] image not sent: ${reason}` };
			}
			const textKind = provider === "openai-responses" ? "input_text" : "text";
			return { type: textKind, text: `[harness] image not sent: ${reason}`, ...cache };
		}
		if (converted === null) {
			return block;
		}
		let detail: JsonValue | undefined = block["detail"];
		const rawImg = block["image_url"];
		if (isJsonObject(rawImg) && "detail" in rawImg) {
			detail = rawImg["detail"];
		}
		const detailOpt = detail === "auto" || detail === "low" || detail === "high" ? { detail } : {};
		if (isGemini) {
			if (converted.startsWith(IMAGE_SNAPSHOT_PREFIX)) {
				return { fileData: { fileUri: converted } };
			}
			const parsed = parseDataUrl(converted);
			if (!parsed) {
				return { text: "[harness] image not sent: invalid image snapshot." };
			}
			return { inlineData: { mimeType: parsed.mediaType, data: parsed.data } };
		}
		if (provider === "anthropic") {
			if (converted.startsWith(IMAGE_SNAPSHOT_PREFIX)) {
				return { type: "image", source: { type: "url", url: converted }, ...cache };
			}
			const parsed = parseDataUrl(converted);
			if (!parsed) {
				return { type: "text", text: "[harness] image not sent: invalid image snapshot.", ...cache };
			}
			return {
				type: "image",
				source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
				...cache,
			};
		}
		if (provider === "openai-responses") {
			return { type: "input_image", image_url: converted, ...detailOpt };
		}
		return { type: "image_url", image_url: { url: converted, ...detailOpt }, ...cache };
	};

	const convertContentMessage = (item: JsonObject, arrayKey: "content" | "parts"): JsonObject => {
		const oldArr = item[arrayKey];
		if (!Array.isArray(oldArr)) return item;
		let changed = false;
		const nextArr = oldArr.map((part) => {
			const next = convertPart(part);
			if (next !== part) changed = true;
			return next;
		});
		return changed ? { ...item, [arrayKey]: nextArr } : item;
	};

	// Never interpret a path in free text, an assistant response, or a tool's arguments as an attachment.
	let anyChanged = false;
	const result = items.map((item) => {
		if (!isJsonObject(item) || item["role"] !== "user") return item;
		if (Array.isArray(item["content"])) {
			const next = convertContentMessage(item, "content");
			if (next !== item) anyChanged = true;
			return next;
		}
		if (isGemini && Array.isArray(item["parts"])) {
			const next = convertContentMessage(item, "parts");
			if (next !== item) anyChanged = true;
			return next;
		}
		return item;
	});
	return anyChanged ? result : (items as JsonObject[]);
}

export function captureLocalImages(
	items: readonly JsonObject[],
	options: {
		readonly provider: ProviderName;
		readonly sessionDir: string;
		readonly workdir: string;
		readonly imageMaxBytes?: number | null;
		readonly allowLocalImage?: (resolvedPath: string) => boolean;
	},
): JsonObject[] {
	const limit =
		typeof options.imageMaxBytes === "number" && Number.isFinite(options.imageMaxBytes) && options.imageMaxBytes > 0
			? Math.min(Math.floor(options.imageMaxBytes), MAX_LOCAL_IMAGE_BYTES)
			: MAX_LOCAL_IMAGE_BYTES;
	return replaceUserMessageImages(items, options.provider, (url) => {
		if (isNonFileUriScheme(url)) {
			return null;
		}
		const bytes = readLocalImageBytes(url, options.workdir, {
			sessionDir: options.sessionDir,
			maxBytes: limit,
			...(options.allowLocalImage ? { allowLocalImage: options.allowLocalImage } : {}),
		});
		return storeImageSnapshot(options.sessionDir, bytes);
	});
}

export function expandOutgoingImages(
	items: readonly JsonObject[],
	provider: ProviderName,
	sessionDir?: string | null,
	imageMaxBytes?: number | null,
): JsonObject[] {
	const limit =
		typeof imageMaxBytes === "number" && Number.isFinite(imageMaxBytes) && imageMaxBytes > 0
			? Math.min(Math.floor(imageMaxBytes), MAX_LOCAL_IMAGE_BYTES)
			: MAX_LOCAL_IMAGE_BYTES;
	const encoded = new Map<string, string>();
	return replaceUserMessageImages(items, provider, (url) => {
		if (!url.startsWith(IMAGE_SNAPSHOT_PREFIX)) {
			return null;
		}
		if (!sessionDir) {
			throw new Error("invalid image snapshot.");
		}
		const cached = encoded.get(url);
		if (cached !== undefined) {
			return cached;
		}
		const { bytes, mime } = readImageSnapshotBytes(sessionDir, url, limit);
		const dataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
		encoded.set(url, dataUrl);
		return dataUrl;
	});
}
