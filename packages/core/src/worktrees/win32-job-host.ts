import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import type { ProcessIdentity } from "./types.js";

const MAX_ENV_CHUNK_CHARS = 12_000;
const MAX_TOTAL_HOST_SCRIPT_B64_CHARS = 65_536;

function normalizeWinPathKey(p: string): string {
  return p.replaceAll("/", "\\").toLowerCase();
}

function isNodeTestRunnerContext(): boolean {
  return (
    process.execArgv.includes("--test") ||
    (typeof process.env["NODE_TEST_CONTEXT"] === "string" &&
      process.env["NODE_TEST_CONTEXT"].length > 0)
  );
}

function collectTrustedPathGitExecutables(
  sourceEnv?: Readonly<Record<string, string | undefined>>
): readonly string[] {
  const env = sourceEnv ?? process.env;
  const rawPath = env["Path"] ?? env["PATH"] ?? process.env["Path"] ?? process.env["PATH"] ?? "";
  const seen = new Set<string>();
  const ordered: string[] = [];

  const registerIfValidGit = (candidatePath: string): void => {
    try {
      if (!existsSync(candidatePath)) {
        return;
      }
      const lstat = lstatSync(candidatePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return;
      }
      const canonical = realpathSync.native(candidatePath);
      if (basename(canonical).toLowerCase() !== "git.exe") {
        return;
      }
      const key = normalizeWinPathKey(canonical);
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(canonical);
      }
    } catch {
      // Ignore inaccessible PATH entry.
    }
  };

  for (const rawEntry of rawPath.split(";")) {
    const dir = rawEntry.trim().replace(/^"|"$/g, "");
    // Strictly require absolute PATH entries (NEVER search cwd or relative PATH entries!).
    if (dir.length === 0 || !isAbsolute(dir) || !/^[A-Za-z]:[\\/]/.test(dir)) {
      continue;
    }
    const candidate = resolve(dir, "git.exe");
    if (!existsSync(candidate)) {
      continue;
    }
    registerIfValidGit(candidate);

    // Also trust canonical sibling Git install directories (e.g. Git\cmd\git.exe <-> Git\mingw64\bin\git.exe).
    const normDir = normalizeWinPathKey(dir).replace(/\\+$/, "");
    let gitRoot: string | null = null;
    if (normDir.endsWith("\\cmd") || normDir.endsWith("\\bin")) {
      gitRoot = dirname(dir);
    } else if (
      normDir.endsWith("\\mingw64\\bin") ||
      normDir.endsWith("\\mingw32\\bin") ||
      normDir.endsWith("\\usr\\bin")
    ) {
      gitRoot = dirname(dirname(dir));
    }
    if (gitRoot !== null) {
      for (const rel of [
        "cmd\\git.exe",
        "bin\\git.exe",
        "mingw64\\bin\\git.exe",
        "mingw32\\bin\\git.exe",
        "usr\\bin\\git.exe"
      ]) {
        registerIfValidGit(resolve(gitRoot, rel));
      }
    }
  }

  return ordered;
}

/**
 * REAUDIT4-F02-02: Resolves and verifies that `executable` refers to a trusted canonical Windows
 * `git.exe` installation discovered via absolute `PATH` entries. Rejects non-Git executables
 * (`cmd.exe`, `powershell.exe`, `node.exe`), relative paths, cwd-hijacked `git.exe`, and arbitrary
 * renamed binaries merely named `git.exe`!
 */
export function resolveApprovedGitExecutablePath(
  executable: string,
  sourceEnv?: Readonly<Record<string, string | undefined>>
): { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = executable.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Empty executable path." };
  }

  const trustedList = collectTrustedPathGitExecutables(sourceEnv);
  if (trustedList.length === 0) {
    return {
      ok: false,
      reason: "No trusted git.exe installation found in absolute PATH directories."
    };
  }

  if (/^git(?:\.exe)?$/i.test(trimmed)) {
    return { ok: true, resolvedPath: trustedList[0]! };
  }

  if (!isAbsolute(trimmed) || !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return {
      ok: false,
      reason: `Refusing non-canonical or relative executable "${trimmed}".`
    };
  }

  try {
    if (!existsSync(trimmed)) {
      return { ok: false, reason: `Executable "${trimmed}" does not exist.` };
    }
    const stat = lstatSync(trimmed);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, reason: `Executable "${trimmed}" is a symlink or not a regular file.` };
    }
    const canonical = realpathSync.native(trimmed);
    if (basename(canonical).toLowerCase() !== "git.exe") {
      return { ok: false, reason: `Executable "${canonical}" is not git.exe.` };
    }
    const trustedKeys = new Set(trustedList.map(normalizeWinPathKey));
    if (!trustedKeys.has(normalizeWinPathKey(canonical))) {
      return {
        ok: false,
        reason: `Refusing untrusted binary "${canonical}": not part of a trusted PATH Git installation.`
      };
    }
    return { ok: true, resolvedPath: canonical };
  } catch (err) {
    return {
      ok: false,
      reason: `Failed to verify Git executable "${trimmed}": ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

/**
 * Inspectable Windows Kernel Job Object containment host (REAUDIT-F02-02 + REAUDIT3-F02-01/02/04).
 *
 * Security & Containment Invariants:
 * 1. Creates a dedicated unnamed, non-inheritable Win32 Job Object (`CreateJobObjectW(IntPtr.Zero, null)`).
 * 2. Configures `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`0x2000`) ONLY — explicitly NO breakaway flags.
 * 3. Uses `STARTUPINFOEXW` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` (`EXTENDED_STARTUPINFO_PRESENT`) so
 *    ONLY child stdio handles (`hStdinNul`, `hStdoutWrite`, `hStderrWrite`) are inherited — child
 *    cannot inherit `hJob` or the Node–PowerShell control pipes.
 * 4. Two-phase startup handshake: spawns child `CREATE_SUSPENDED`, calls `AssignProcessToJobObject`
 *    strictly before emitting `spawned_suspended`, and keeps child suspended until Node verifies
 *    fencing/abort/timeout and sends a single-use `RESUME <nonce>` authorization.
 * 5. Synchronizes all Job handle operations (`Assign`, `Terminate`, `Query`, `Close`) through
 *    `JobHandleGuard` (zero use-after-close, double-close, or recycled-handle termination).
 * 6. Treats `Console.In.ReadLine() == null` (stdin EOF / supervisor disconnect) as a terminal
 *    disconnect event that aborts pending `RESUME` and calls `TerminateJobObject`.
 * 7. Detects non-`conhost.exe` surviving descendants IMMEDIATELY after root exit (zero 150ms blind
 *    window for non-console-host descendants!), terminates the Job, verifies empty membership,
 *    and fails closed.
 */
export const WIN32_JOB_HOST_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$csharpSource = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace GameFactoryWin32JobHost {
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFOW {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFOEXW {
    public STARTUPINFOW StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  public sealed class JobRunOutcome {
    public bool ok;
    public string stage = "";
    public int win32Error;
    public string errorMessage = "";
    public uint pid;
    public long creationTimeMs;
    public string imageName = "";
    public int exitCode = -1;
    public string stdout = "";
    public string stderr = "";
    public bool resumed;
    public bool terminationRequested;
    public bool supervisorDisconnected;
    public bool protocolViolation;
    public bool descendantsSurvivedParentExit;
    public uint[] survivingDescendantPids = new uint[0];
    public bool jobEmptyConfirmed;
    public bool kernelContainmentUsed;
  }

  internal sealed class JobHandleGuard : IDisposable {
    private const int JobObjectBasicProcessIdList = 3;
    private const int JobObjectExtendedLimitInformation = 9;
    private const int ERROR_MORE_DATA = 234;
    private readonly object _sync = new object();
    private IntPtr _hJob;
    private bool _closed;

    public JobHandleGuard(IntPtr hJob) {
      _hJob = hJob;
      _closed = hJob == IntPtr.Zero;
    }

    public bool SetExtendedLimit(IntPtr infoPtr, uint infoSize, out int win32Err) {
      win32Err = 0;
      lock (_sync) {
        if (_closed || _hJob == IntPtr.Zero) return false;
        bool ok = NativeJobRunner.SetInformationJobObject(_hJob, JobObjectExtendedLimitInformation, infoPtr, infoSize);
        if (!ok) win32Err = Marshal.GetLastWin32Error();
        return ok;
      }
    }

    public bool Assign(IntPtr hProcess, out int win32Err) {
      win32Err = 0;
      lock (_sync) {
        if (_closed || _hJob == IntPtr.Zero) return false;
        bool ok = NativeJobRunner.AssignProcessToJobObject(_hJob, hProcess);
        if (!ok) win32Err = Marshal.GetLastWin32Error();
        return ok;
      }
    }

    public bool Terminate(uint exitCode) {
      lock (_sync) {
        if (_closed || _hJob == IntPtr.Zero) return false;
        return NativeJobRunner.TerminateJobObject(_hJob, exitCode);
      }
    }

    public bool QueryProcessIds(out uint assignedCount, out uint[] pids, out int win32Err) {
      assignedCount = 0;
      pids = new uint[0];
      win32Err = 0;
      lock (_sync) {
        if (_closed || _hJob == IntPtr.Zero) return false;
        int bufSize = 4096;
        for (int attempt = 0; attempt < 6; attempt++) {
          IntPtr buf = Marshal.AllocHGlobal(bufSize);
          try {
            uint retLen;
            bool ok = NativeJobRunner.QueryInformationJobObject(_hJob, JobObjectBasicProcessIdList, buf, (uint)bufSize, out retLen);
            if (!ok) {
              int err = Marshal.GetLastWin32Error();
              if (err == ERROR_MORE_DATA) {
                bufSize *= 2;
                continue;
              }
              win32Err = err;
              return false;
            }
            assignedCount = (uint)Marshal.ReadInt32(buf, 0);
            uint listCount = (uint)Marshal.ReadInt32(buf, 4);
            var list = new List<uint>((int)listCount);
            int offset = 8;
            int ptrSize = IntPtr.Size;
            for (uint i = 0; i < listCount; i++) {
              long raw = ptrSize == 8
                ? Marshal.ReadInt64(buf, offset)
                : (long)(uint)Marshal.ReadInt32(buf, offset);
              if (raw > 0 && raw <= uint.MaxValue) {
                list.Add((uint)raw);
              }
              offset += ptrSize;
            }
            pids = list.ToArray();
            return true;
          } finally {
            Marshal.FreeHGlobal(buf);
          }
        }
        win32Err = ERROR_MORE_DATA;
        return false;
      }
    }

    public void Dispose() {
      lock (_sync) {
        if (!_closed && _hJob != IntPtr.Zero) {
          _closed = true;
          IntPtr handle = _hJob;
          _hJob = IntPtr.Zero;
          NativeJobRunner.CloseHandle(handle);
        }
      }
    }
  }

  public static class NativeJobRunner {
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const int MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);

    private const int STATE_SUSPENDED = 0;
    private const int STATE_RUNNING = 1;
    private const int STATE_TERMINATING = 2;
    private const int STATE_COMPLETED_CLEAN = 3;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool SetInformationJobObject(
      IntPtr hJob,
      int JobObjectInfoClass,
      IntPtr lpJobObjectInfo,
      uint cbJobObjectInfoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool QueryInformationJobObject(
      IntPtr hJob,
      int JobObjectInfoClass,
      IntPtr lpJobObjectInfo,
      uint cbJobObjectInfoLength,
      out uint lpReturnLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreatePipe(
      out IntPtr hReadPipe,
      out IntPtr hWritePipe,
      ref SECURITY_ATTRIBUTES lpPipeAttributes,
      uint nSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(
      string lpFileName,
      uint dwDesiredAccess,
      uint dwShareMode,
      ref SECURITY_ATTRIBUTES lpSecurityAttributes,
      uint dwCreationDisposition,
      uint dwFlagsAndAttributes,
      IntPtr hTemplateFile
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeProcThreadAttributeList(
      IntPtr lpAttributeList,
      int dwAttributeCount,
      int dwFlags,
      ref IntPtr lpSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateProcThreadAttribute(
      IntPtr lpAttributeList,
      uint dwFlags,
      IntPtr Attribute,
      IntPtr lpValue,
      IntPtr cbSize,
      IntPtr lpPreviousValue,
      IntPtr lpReturnSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(
      string lpApplicationName,
      StringBuilder lpCommandLine,
      IntPtr lpProcessAttributes,
      IntPtr lpThreadAttributes,
      [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
      uint dwCreationFlags,
      IntPtr lpEnvironment,
      string lpCurrentDirectory,
      ref STARTUPINFOEXW lpStartupInfo,
      out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetProcessTimes(
      IntPtr hProcess,
      out FILETIME lpCreationTime,
      out FILETIME lpExitTime,
      out FILETIME lpKernelTime,
      out FILETIME lpUserTime
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageNameW(
      IntPtr hProcess,
      uint dwFlags,
      StringBuilder lpExeName,
      ref uint lpdwSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReadFile(
      IntPtr hFile,
      byte[] lpBuffer,
      uint nNumberOfBytesToRead,
      out uint lpNumberOfBytesRead,
      IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool CloseHandle(IntPtr hObject);

    private static string QuoteArg(string arg) {
      if (string.IsNullOrEmpty(arg)) return "\"\"";
      bool needsQuotes = false;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\r') {
          needsQuotes = true;
          break;
        }
      }
      if (!needsQuotes) return arg;
      var sb = new StringBuilder();
      sb.Append('"');
      int backslashes = 0;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == '\\') {
          backslashes++;
        } else if (c == '"') {
          sb.Append('\\', backslashes * 2 + 1);
          sb.Append('"');
          backslashes = 0;
        } else {
          if (backslashes > 0) {
            sb.Append('\\', backslashes);
            backslashes = 0;
          }
          sb.Append(c);
        }
      }
      if (backslashes > 0) sb.Append('\\', backslashes * 2);
      sb.Append('"');
      return sb.ToString();
    }

    private static string BuildCommandLine(string executable, string[] args) {
      var sb = new StringBuilder();
      sb.Append(QuoteArg(executable));
      if (args != null) {
        for (int i = 0; i < args.Length; i++) {
          sb.Append(' ');
          sb.Append(QuoteArg(args[i]));
        }
      }
      return sb.ToString();
    }

    private static IntPtr BuildUnicodeEnvBlock(string[] envEntries) {
      var sb = new StringBuilder();
      if (envEntries != null) {
        foreach (string entry in envEntries) {
          if (!string.IsNullOrEmpty(entry)) {
            sb.Append(entry);
            sb.Append('\0');
          }
        }
      }
      sb.Append('\0');
      byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
      IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
      Marshal.Copy(bytes, 0, ptr, bytes.Length);
      return ptr;
    }

    private const uint STILL_ACTIVE = 259;
    private const int ERROR_INVALID_PARAMETER = 87;

    private static bool IsPermittedTeardownPid(uint pid) {
      IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (hProc == IntPtr.Zero) {
        // ERROR_INVALID_PARAMETER (87) means the PID already exited and is only awaiting kernel
        // Job list removal (e.g., Git-for-Windows shim child mingw64/bin/git.exe). Any other error
        // (such as ACCESS_DENIED) fails CLOSED immediately!
        return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER;
      }
      try {
        uint exitCode;
        if (GetExitCodeProcess(hProc, out exitCode) && exitCode != STILL_ACTIVE) {
          // Process has already exited (not STILL_ACTIVE); allow bounded <=150ms kernel Job drain.
          return true;
        }
        uint len = 1024;
        var sb = new StringBuilder((int)len);
        if (QueryFullProcessImageNameW(hProc, 0, sb, ref len)) {
          string fullPath = sb.ToString();
          string expectedConhost = Path.Combine(Environment.SystemDirectory, "conhost.exe");
          if (string.Equals(fullPath, expectedConhost, StringComparison.OrdinalIgnoreCase)) {
            return true;
          }
        }
        return false;
      } finally {
        CloseHandle(hProc);
      }
    }

    private static bool WaitForJobEmpty(JobHandleGuard jobGuard, int timeoutMs, out uint[] remainingPids) {
      remainingPids = new uint[0];
      var deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(0, timeoutMs));
      while (true) {
        uint assigned;
        uint[] pids;
        int err;
        if (!jobGuard.QueryProcessIds(out assigned, out pids, out err)) {
          return false;
        }
        remainingPids = pids;
        if (assigned == 0 && pids.Length == 0) {
          return true;
        }
        if (DateTime.UtcNow >= deadline) {
          return false;
        }
        Thread.Sleep(15);
      }
    }

    private static string DrainPipe(IntPtr hReadPipe) {
      var ms = new MemoryStream();
      byte[] buf = new byte[8192];
      uint bytesRead;
      while (ReadFile(hReadPipe, buf, (uint)buf.Length, out bytesRead, IntPtr.Zero) && bytesRead > 0) {
        int remaining = MAX_CAPTURE_BYTES - (int)ms.Length;
        if (remaining > 0) {
          ms.Write(buf, 0, Math.Min((int)bytesRead, remaining));
        }
      }
      return Encoding.UTF8.GetString(ms.ToArray());
    }

    private static string JsonEscape(string value) {
      if (value == null) return "";
      var sb = new StringBuilder(value.Length + 8);
      for (int i = 0; i < value.Length; i++) {
        char c = value[i];
        switch (c) {
          case '\\': sb.Append("\\\\"); break;
          case '"': sb.Append("\\\""); break;
          case '\b': sb.Append("\\b"); break;
          case '\f': sb.Append("\\f"); break;
          case '\n': sb.Append("\\n"); break;
          case '\r': sb.Append("\\r"); break;
          case '\t': sb.Append("\\t"); break;
          default:
            if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
            break;
        }
      }
      return sb.ToString();
    }

    public static JobRunOutcome RunContained(
      string executable,
      string[] args,
      string cwd,
      string[] envEntries,
      int killVerifyTimeoutMs,
      int startupResumeTimeoutMs,
      string resumeNonce,
      bool simulateAssignFailure
    ) {
      var outcome = new JobRunOutcome();
      JobHandleGuard jobGuard = null;
      IntPtr hStdoutRead = IntPtr.Zero;
      IntPtr hStdoutWrite = IntPtr.Zero;
      IntPtr hStderrRead = IntPtr.Zero;
      IntPtr hStderrWrite = IntPtr.Zero;
      IntPtr hStdinNul = IntPtr.Zero;
      IntPtr envBlock = IntPtr.Zero;
      IntPtr attrList = IntPtr.Zero;
      bool attrListInit = false;
      GCHandle handleListPin = default(GCHandle);
      bool handleListPinned = false;
      PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
      bool processCreated = false;
      var resumeGate = new ManualResetEventSlim(false);
      var gateSync = new object();
      bool gateDisposed = false;
      Action signalResumeGate = () => {
        lock (gateSync) {
          if (!gateDisposed) {
            resumeGate.Set();
          }
        }
      };

      try {
        IntPtr rawJob = CreateJobObjectW(IntPtr.Zero, null);
        if (rawJob == IntPtr.Zero) {
          outcome.stage = "create_job";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "CreateJobObjectW failed: " + new Win32Exception(outcome.win32Error).Message;
          return outcome;
        }
        jobGuard = new JobHandleGuard(rawJob);

        var extInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        extInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int infoSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr infoPtr = Marshal.AllocHGlobal(infoSize);
        try {
          Marshal.StructureToPtr(extInfo, infoPtr, false);
          int cfgErr;
          if (!jobGuard.SetExtendedLimit(infoPtr, (uint)infoSize, out cfgErr)) {
            outcome.stage = "configure_job";
            outcome.win32Error = cfgErr;
            outcome.errorMessage = "SetInformationJobObject(KILL_ON_JOB_CLOSE) failed: " + new Win32Exception(cfgErr).Message;
            return outcome;
          }
        } finally {
          Marshal.FreeHGlobal(infoPtr);
        }

        var sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.lpSecurityDescriptor = IntPtr.Zero;
        sa.bInheritHandle = true;

        if (!CreatePipe(out hStdoutRead, out hStdoutWrite, ref sa, 0) ||
            !SetHandleInformation(hStdoutRead, HANDLE_FLAG_INHERIT, 0)) {
          outcome.stage = "create_stdout_pipe";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "CreatePipe(stdout) failed.";
          return outcome;
        }

        if (!CreatePipe(out hStderrRead, out hStderrWrite, ref sa, 0) ||
            !SetHandleInformation(hStderrRead, HANDLE_FLAG_INHERIT, 0)) {
          outcome.stage = "create_stderr_pipe";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "CreatePipe(stderr) failed.";
          return outcome;
        }

        hStdinNul = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hStdinNul == new IntPtr(-1)) {
          hStdinNul = IntPtr.Zero;
        }

        // Restrict inherited handles strictly to child stdio via PROC_THREAD_ATTRIBUTE_HANDLE_LIST!
        var inheritHandles = new List<IntPtr>();
        if (hStdinNul != IntPtr.Zero) inheritHandles.Add(hStdinNul);
        inheritHandles.Add(hStdoutWrite);
        inheritHandles.Add(hStderrWrite);
        IntPtr[] handleArr = inheritHandles.ToArray();
        handleListPin = GCHandle.Alloc(handleArr, GCHandleType.Pinned);
        handleListPinned = true;

        IntPtr lpSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
        attrList = Marshal.AllocHGlobal(lpSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) {
          outcome.stage = "init_attr_list";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "InitializeProcThreadAttributeList failed.";
          return outcome;
        }
        attrListInit = true;

        if (!UpdateProcThreadAttribute(
          attrList,
          0,
          PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          handleListPin.AddrOfPinnedObject(),
          new IntPtr(handleArr.Length * IntPtr.Size),
          IntPtr.Zero,
          IntPtr.Zero
        )) {
          outcome.stage = "update_attr_list";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "UpdateProcThreadAttribute(HANDLE_LIST) failed.";
          return outcome;
        }

        var siEx = new STARTUPINFOEXW();
        siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEXW));
        siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        siEx.StartupInfo.hStdInput = hStdinNul;
        siEx.StartupInfo.hStdOutput = hStdoutWrite;
        siEx.StartupInfo.hStdError = hStderrWrite;
        siEx.lpAttributeList = attrList;

        envBlock = BuildUnicodeEnvBlock(envEntries);
        var cmdLine = new StringBuilder(BuildCommandLine(executable, args));
        uint creationFlags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;

        if (!CreateProcessW(
          null,
          cmdLine,
          IntPtr.Zero,
          IntPtr.Zero,
          true,
          creationFlags,
          envBlock,
          cwd,
          ref siEx,
          out pi
        )) {
          outcome.stage = "create_process";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "CreateProcessW failed: " + new Win32Exception(outcome.win32Error).Message;
          return outcome;
        }
        processCreated = true;

        int assignErr = 0;
        if (simulateAssignFailure || !jobGuard.Assign(pi.hProcess, out assignErr)) {
          int err = simulateAssignFailure ? 5 : assignErr;
          TerminateProcess(pi.hProcess, 1);
          outcome.stage = "assign_job";
          outcome.win32Error = err;
          outcome.errorMessage = simulateAssignFailure
            ? "Simulated AssignProcessToJobObject failure (fail-closed test)."
            : "AssignProcessToJobObject failed before ResumeThread: " + new Win32Exception(err).Message;
          return outcome;
        }

        outcome.kernelContainmentUsed = true;
        outcome.pid = pi.dwProcessId;

        FILETIME ftCreate, ftExit, ftKernel, ftUser;
        if (GetProcessTimes(pi.hProcess, out ftCreate, out ftExit, out ftKernel, out ftUser)) {
          long ticks = ((long)ftCreate.dwHighDateTime << 32) | (uint)ftCreate.dwLowDateTime;
          outcome.creationTimeMs = (ticks - 116444736000000000L) / 10000L;
        }

        uint nameLen = 1024;
        var nameBuf = new StringBuilder((int)nameLen);
        if (QueryFullProcessImageNameW(pi.hProcess, 0, nameBuf, ref nameLen)) {
          outcome.imageName = Path.GetFileName(nameBuf.ToString());
        }

        CloseHandle(hStdoutWrite); hStdoutWrite = IntPtr.Zero;
        CloseHandle(hStderrWrite); hStderrWrite = IntPtr.Zero;
        if (hStdinNul != IntPtr.Zero) { CloseHandle(hStdinNul); hStdinNul = IntPtr.Zero; }

        string capturedStdout = "";
        string capturedStderr = "";
        var stdoutThread = new Thread(() => { capturedStdout = DrainPipe(hStdoutRead); });
        var stderrThread = new Thread(() => { capturedStderr = DrainPipe(hStderrRead); });
        stdoutThread.IsBackground = true;
        stderrThread.IsBackground = true;
        stdoutThread.Start();
        stderrThread.Start();

        int state = STATE_SUSPENDED;
        string controlError = "";
        int disconnectedFlag = 0;
        int protocolViolationFlag = 0;
        int terminateFlag = 0;

        var controlThread = new Thread(() => {
          try {
            string line;
            while ((line = Console.In.ReadLine()) != null) {
              string trimmed = line.Trim();
              if (trimmed.Length == 0) continue;
              if (trimmed == "TERMINATE") {
                Interlocked.Exchange(ref terminateFlag, 1);
                Interlocked.Exchange(ref state, STATE_TERMINATING);
                signalResumeGate();
                jobGuard.Terminate(1);
                return;
              }
              if (trimmed.StartsWith("RESUME ", StringComparison.Ordinal)) {
                string suppliedNonce = trimmed.Substring("RESUME ".Length).Trim();
                if (suppliedNonce == resumeNonce && Interlocked.CompareExchange(ref state, STATE_RUNNING, STATE_SUSPENDED) == STATE_SUSPENDED) {
                  signalResumeGate();
                  continue;
                }
                controlError = "Duplicate, stale, or invalid RESUME command.";
                Interlocked.Exchange(ref protocolViolationFlag, 1);
                Interlocked.Exchange(ref terminateFlag, 1);
                Interlocked.Exchange(ref state, STATE_TERMINATING);
                signalResumeGate();
                jobGuard.Terminate(1);
                return;
              }
              controlError = "Unrecognized control protocol command.";
              Interlocked.Exchange(ref protocolViolationFlag, 1);
              Interlocked.Exchange(ref terminateFlag, 1);
              Interlocked.Exchange(ref state, STATE_TERMINATING);
              signalResumeGate();
              jobGuard.Terminate(1);
              return;
            }
            // EOF (ReadLine() == null): supervisor disconnected/crashed!
            int prev = Volatile.Read(ref state);
            if (prev != STATE_COMPLETED_CLEAN) {
              Interlocked.Exchange(ref disconnectedFlag, 1);
              Interlocked.Exchange(ref terminateFlag, 1);
              Interlocked.Exchange(ref state, STATE_TERMINATING);
              signalResumeGate();
              jobGuard.Terminate(1);
            }
          } catch {
            if (Volatile.Read(ref state) != STATE_COMPLETED_CLEAN) {
              Interlocked.Exchange(ref disconnectedFlag, 1);
              Interlocked.Exchange(ref terminateFlag, 1);
              Interlocked.Exchange(ref state, STATE_TERMINATING);
              signalResumeGate();
              jobGuard.Terminate(1);
            }
          }
        });
        controlThread.IsBackground = true;
        controlThread.Start();

        // Phase 1: emit spawned_suspended and HOLD child suspended until explicit single-use RESUME!
        Console.Out.WriteLine(
          "{\"type\":\"spawned_suspended\",\"pid\":" + outcome.pid +
          ",\"creationTimeMs\":" + outcome.creationTimeMs +
          ",\"imageName\":\"" + JsonEscape(outcome.imageName) +
          "\",\"jobAssigned\":true,\"token\":\"" + JsonEscape(resumeNonce) + "\"}"
        );
        Console.Out.Flush();

        bool signaled = resumeGate.Wait(Math.Max(50, startupResumeTimeoutMs));
        if (!signaled || Volatile.Read(ref state) != STATE_RUNNING) {
          Interlocked.Exchange(ref state, STATE_TERMINATING);
          outcome.resumed = false;
          outcome.terminationRequested = true;
          outcome.supervisorDisconnected = Volatile.Read(ref disconnectedFlag) == 1;
          outcome.protocolViolation = Volatile.Read(ref protocolViolationFlag) == 1;
          outcome.stage = outcome.protocolViolation
            ? "protocol_violation_before_resume"
            : outcome.supervisorDisconnected
              ? "supervisor_eof_before_resume"
              : signaled
                ? "terminated_before_resume"
                : "startup_resume_timeout";
          outcome.errorMessage = !string.IsNullOrEmpty(controlError)
            ? controlError
            : "Suspended child was terminated before RESUME authorization.";
          jobGuard.Terminate(1);
          WaitForSingleObject(pi.hProcess, (uint)Math.Max(500, killVerifyTimeoutMs));
          CloseHandle(pi.hThread); pi.hThread = IntPtr.Zero;
          CloseHandle(pi.hProcess); pi.hProcess = IntPtr.Zero;
          uint[] remBeforeResume;
          outcome.jobEmptyConfirmed = WaitForJobEmpty(jobGuard, killVerifyTimeoutMs, out remBeforeResume);
          outcome.survivingDescendantPids = remBeforeResume;
          outcome.ok = true;
          return outcome;
        }

        // Phase 2: RESUME authorized once — resume suspended child!
        if (ResumeThread(pi.hThread) == uint.MaxValue) {
          int err = Marshal.GetLastWin32Error();
          Interlocked.Exchange(ref state, STATE_TERMINATING);
          jobGuard.Terminate(1);
          outcome.stage = "resume_thread";
          outcome.win32Error = err;
          outcome.errorMessage = "ResumeThread failed: " + new Win32Exception(err).Message;
          return outcome;
        }
        outcome.resumed = true;

        while (true) {
          uint waitRes = WaitForSingleObject(pi.hProcess, 20);
          if (waitRes == WAIT_OBJECT_0) {
            break;
          }
          if (Volatile.Read(ref state) == STATE_TERMINATING) {
            outcome.terminationRequested = true;
            jobGuard.Terminate(1);
            WaitForSingleObject(pi.hProcess, (uint)Math.Max(500, killVerifyTimeoutMs));
            break;
          }
        }

        uint rawExitCode = 1;
        if (GetExitCodeProcess(pi.hProcess, out rawExitCode)) {
          outcome.exitCode = unchecked((int)rawExitCode);
        }

        CloseHandle(pi.hThread); pi.hThread = IntPtr.Zero;
        CloseHandle(pi.hProcess); pi.hProcess = IntPtr.Zero;

        outcome.supervisorDisconnected = Volatile.Read(ref disconnectedFlag) == 1;
        outcome.protocolViolation = Volatile.Read(ref protocolViolationFlag) == 1;
        if (outcome.protocolViolation && !string.IsNullOrEmpty(controlError)) {
          outcome.stage = "protocol_violation";
          outcome.errorMessage = controlError;
        }

        bool wasInterrupted = Volatile.Read(ref state) == STATE_TERMINATING || Volatile.Read(ref terminateFlag) == 1;
        if (wasInterrupted) {
          outcome.terminationRequested = true;
          jobGuard.Terminate(1);
          uint[] remaining;
          outcome.jobEmptyConfirmed = WaitForJobEmpty(jobGuard, killVerifyTimeoutMs, out remaining);
          outcome.survivingDescendantPids = remaining;
        } else {
          // Strict post-exit Job inspection (REAUDIT3-F02-04 D2):
          // IMMEDIATELY detect any non-conhost.exe descendant (zero 150ms blind window!).
          // Only allow bounded <=150ms teardown wait when 100% of remaining PIDs are positively conhost.exe.
          var teardownDeadline = DateTime.UtcNow.AddMilliseconds(150);
          bool emptyNaturally = false;
          uint[] survivingNonConhost = new uint[0];

          while (true) {
            uint assigned;
            uint[] livePids;
            int qErr;
            if (!jobGuard.QueryProcessIds(out assigned, out livePids, out qErr)) {
              outcome.stage = "query_job_post_exit";
              outcome.win32Error = qErr;
              outcome.errorMessage = "QueryInformationJobObject failed after root exit.";
              jobGuard.Terminate(1);
              uint[] postErrRem;
              outcome.jobEmptyConfirmed = WaitForJobEmpty(jobGuard, killVerifyTimeoutMs, out postErrRem);
              outcome.survivingDescendantPids = postErrRem;
              break;
            }
            if (assigned == 0 && livePids.Length == 0) {
              emptyNaturally = true;
              break;
            }
            var nonConhost = new List<uint>();
            foreach (uint p in livePids) {
              if (p == outcome.pid) continue;
              if (!IsPermittedTeardownPid(p)) {
                nonConhost.Add(p);
              }
            }
            if (nonConhost.Count > 0) {
              survivingNonConhost = nonConhost.ToArray();
              break;
            }
            if (DateTime.UtcNow >= teardownDeadline) {
              survivingNonConhost = livePids;
              break;
            }
            Thread.Sleep(15);
          }

          if (emptyNaturally) {
            Interlocked.CompareExchange(ref state, STATE_COMPLETED_CLEAN, STATE_RUNNING);
            outcome.descendantsSurvivedParentExit = false;
            outcome.survivingDescendantPids = new uint[0];
            outcome.jobEmptyConfirmed = true;
          } else if (string.IsNullOrEmpty(outcome.stage)) {
            outcome.descendantsSurvivedParentExit = true;
            outcome.survivingDescendantPids = survivingNonConhost;
            outcome.terminationRequested = true;
            jobGuard.Terminate(1);
            uint[] postKillRemaining;
            outcome.jobEmptyConfirmed = WaitForJobEmpty(jobGuard, killVerifyTimeoutMs, out postKillRemaining);
          }
        }

        stdoutThread.Join(1500);
        stderrThread.Join(1500);
        outcome.stdout = capturedStdout;
        outcome.stderr = capturedStderr;
        outcome.ok = true;
        return outcome;
      } finally {
        if (processCreated) {
          if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
          if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
        }
        if (jobGuard != null) {
          jobGuard.Dispose();
        }
        if (attrListInit) DeleteProcThreadAttributeList(attrList);
        if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
        if (handleListPinned) handleListPin.Free();
        if (hStdoutWrite != IntPtr.Zero) CloseHandle(hStdoutWrite);
        if (hStderrWrite != IntPtr.Zero) CloseHandle(hStderrWrite);
        if (hStdoutRead != IntPtr.Zero) CloseHandle(hStdoutRead);
        if (hStderrRead != IntPtr.Zero) CloseHandle(hStderrRead);
        if (hStdinNul != IntPtr.Zero) CloseHandle(hStdinNul);
        if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
        lock (gateSync) {
          gateDisposed = true;
          resumeGate.Dispose();
        }
      }
    }
  }
}
'@

Add-Type -TypeDefinition $csharpSource -Language CSharp

$configLine = [Console]::In.ReadLine()
if ([string]::IsNullOrWhiteSpace($configLine)) {
  [Console]::Out.WriteLine('{"type":"result","ok":false,"stage":"read_config","errorMessage":"Missing JSON config on stdin"}')
  exit 1
}
$cfg = $configLine | ConvertFrom-Json
[string[]]$argArr = @()
if ($null -ne $cfg.args) {
  $argArr = @($cfg.args | ForEach-Object { [string]$_ })
}
[string[]]$envArr = @()
if ($null -ne $cfg.envEntries) {
  $envArr = @($cfg.envEntries | ForEach-Object { [string]$_ })
}
$killVerifyMs = 5000
if ($null -ne $cfg.killVerifyTimeoutMs) {
  $killVerifyMs = [int]$cfg.killVerifyTimeoutMs
}
$startupResumeMs = 15000
if ($null -ne $cfg.startupResumeTimeoutMs) {
  $startupResumeMs = [int]$cfg.startupResumeTimeoutMs
}
$nonce = ""
if ($null -ne $cfg.resumeNonce) {
  $nonce = [string]$cfg.resumeNonce
}
$simFail = $false
if ($null -ne $cfg.simulateAssignFailure) {
  $simFail = [bool]$cfg.simulateAssignFailure
}

$res = [GameFactoryWin32JobHost.NativeJobRunner]::RunContained(
  [string]$cfg.executable,
  $argArr,
  [string]$cfg.cwd,
  $envArr,
  $killVerifyMs,
  $startupResumeMs,
  $nonce,
  $simFail
)

$payload = [ordered]@{
  type = 'result'
  ok = $res.ok
  stage = $res.stage
  win32Error = $res.win32Error
  errorMessage = $res.errorMessage
  pid = $res.pid
  creationTimeMs = $res.creationTimeMs
  imageName = $res.imageName
  exitCode = $res.exitCode
  stdout = $res.stdout
  stderr = $res.stderr
  resumed = $res.resumed
  terminationRequested = $res.terminationRequested
  supervisorDisconnected = $res.supervisorDisconnected
  protocolViolation = $res.protocolViolation
  descendantsSurvivedParentExit = $res.descendantsSurvivedParentExit
  survivingDescendantPids = @($res.survivingDescendantPids)
  jobEmptyConfirmed = $res.jobEmptyConfirmed
  kernelContainmentUsed = $res.kernelContainmentUsed
}
[Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 4))
[Console]::Out.Flush()
`;

export interface WindowsJobObjectExecInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly killVerifyTimeoutMs: number;
  readonly leaseCheckIntervalMs: number;
  readonly abortSignal?: AbortSignal;
  readonly verifyLeaseStillValid?: () => Promise<boolean>;
  readonly onProcessSpawned?: (pid: number) => void;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * Internal-only test harness input (NEVER re-exported from `worktrees/index.ts` or `@game-factory/core`
 * and guarded at runtime by `isNodeTestRunnerContext()`).
 */
export interface WindowsJobObjectTestExecInput extends WindowsJobObjectExecInput {
  readonly allowNonGitExecutableInTest?: boolean;
  readonly simulateAssignFailureInTest?: boolean;
  readonly beforeResumeHookInTest?: (info: {
    readonly pid: number;
    readonly sendRawControlLine: (line: string) => void;
    readonly closeStdin: () => void;
    readonly killHost: () => void;
  }) => Promise<void>;
}

export interface WindowsJobObjectExecResult {
  readonly ok: boolean;
  readonly stage: string;
  readonly win32Error: number;
  readonly errorMessage: string;
  readonly interruptReason: "timeout" | "aborted" | "lease_expired" | null;
  readonly interruptDetail: string;
  readonly childPid: number | null;
  readonly processIdentity: ProcessIdentity | null;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly resumed: boolean;
  readonly terminationRequested: boolean;
  readonly supervisorDisconnected: boolean;
  readonly protocolViolation: boolean;
  readonly controlChannelError: string | null;
  readonly descendantsSurvivedParentExit: boolean;
  readonly survivingDescendantPids: readonly number[];
  readonly jobEmptyConfirmed: boolean;
  readonly kernelContainmentUsed: boolean;
  readonly durationMs: number;
}

function buildChunkedHostScriptEnv(script: string): {
  readonly envChunks: Record<string, string>;
  readonly bootstrapCmd: string;
} {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  if (b64.length > MAX_TOTAL_HOST_SCRIPT_B64_CHARS) {
    throw new Error(
      `Win32 Job host script payload (${b64.length} chars) exceeds bounded safety limit (${MAX_TOTAL_HOST_SCRIPT_B64_CHARS}).`
    );
  }
  const envChunks: Record<string, string> = {};
  let chunkIndex = 0;
  for (let i = 0; i < b64.length; i += MAX_ENV_CHUNK_CHARS) {
    envChunks[`GF_JH_${chunkIndex}`] = b64.slice(i, i + MAX_ENV_CHUNK_CHARS);
    chunkIndex += 1;
  }
  const bootstrapCmd = [
    "$ErrorActionPreference='Stop'",
    `$n=${chunkIndex}`,
    "$b=''",
    "for($i=0;$i -lt $n;$i++){$k='GF_JH_'+$i;$v=[Environment]::GetEnvironmentVariable($k);if([string]::IsNullOrEmpty($v)){throw ('Missing chunk '+$k)};$b+=$v;Remove-Item \"Env:$k\" -ErrorAction SilentlyContinue}",
    `if($b.Length -ne ${b64.length}){throw 'Chunked Job host payload length mismatch'}`,
    "$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))",
    "Invoke-Expression $s"
  ].join(";");
  return { envChunks, bootstrapCmd };
}

/**
 * Production entrypoint (REAUDIT4-F02-02): strictly enforces `resolveApprovedGitExecutablePath`
 * with ZERO bypass flags, ZERO test hooks, and fail-closed pre-aborted short-circuiting.
 */
export async function executeGitInWindowsJobObject(
  input: WindowsJobObjectExecInput
): Promise<WindowsJobObjectExecResult> {
  return runWin32JobHostInternal(input, {
    allowNonGitExecutableInTest: false,
    simulateAssignFailureInTest: false
  });
}

/**
 * Unexported-from-index internal test harness for exercising Windows Kernel Job Object
 * containment with test-owned Node subprocesses under `node --test` ONLY (REAUDIT4-F02-02).
 * Refuses execution outside the Node test runner context!
 */
export async function executeInWindowsJobObjectForTest(
  input: WindowsJobObjectTestExecInput
): Promise<WindowsJobObjectExecResult> {
  if (!isNodeTestRunnerContext()) {
    return {
      ok: false,
      stage: "test_harness_outside_test_runner",
      win32Error: 0,
      errorMessage: "executeInWindowsJobObjectForTest is strictly restricted to the Node test runner.",
      interruptReason: null,
      interruptDetail: "",
      childPid: null,
      processIdentity: null,
      exitCode: null,
      stdout: "",
      stderr: "",
      resumed: false,
      terminationRequested: false,
      supervisorDisconnected: false,
      protocolViolation: false,
      controlChannelError: null,
      descendantsSurvivedParentExit: false,
      survivingDescendantPids: [],
      jobEmptyConfirmed: false,
      kernelContainmentUsed: false,
      durationMs: 0
    };
  }
  return runWin32JobHostInternal(input, {
    allowNonGitExecutableInTest: input.allowNonGitExecutableInTest === true,
    simulateAssignFailureInTest: input.simulateAssignFailureInTest === true,
    ...(input.beforeResumeHookInTest !== undefined
      ? { beforeResumeHookInTest: input.beforeResumeHookInTest }
      : {})
  });
}

async function runWin32JobHostInternal(
  input: WindowsJobObjectExecInput,
  internalOpts: {
    readonly allowNonGitExecutableInTest: boolean;
    readonly simulateAssignFailureInTest: boolean;
    readonly beforeResumeHookInTest?: WindowsJobObjectTestExecInput["beforeResumeHookInTest"];
  }
): Promise<WindowsJobObjectExecResult> {
  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + Math.max(1, input.timeoutMs);

  const failImmediate = (
    stage: string,
    errorMessage: string,
    overrides?: Partial<WindowsJobObjectExecResult>
  ): WindowsJobObjectExecResult => ({
    ok: false,
    stage,
    win32Error: 0,
    errorMessage: redactSecretsFromText(errorMessage),
    interruptReason: null,
    interruptDetail: "",
    childPid: null,
    processIdentity: null,
    exitCode: null,
    stdout: "",
    stderr: "",
    resumed: false,
    terminationRequested: false,
    supervisorDisconnected: false,
    protocolViolation: false,
    controlChannelError: null,
    descendantsSurvivedParentExit: false,
    survivingDescendantPids: [],
    jobEmptyConfirmed: false,
    kernelContainmentUsed: false,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    ...overrides
  });

  // REAUDIT4-F02-02: Enforce trusted canonical Git executable allowlist unconditionally in production!
  let resolvedExecutable = input.executable;
  if (!internalOpts.allowNonGitExecutableInTest) {
    const check = resolveApprovedGitExecutablePath(input.executable, input.sourceEnv);
    if (!check.ok) {
      return failImmediate(
        "executable_not_allowed",
        `Refusing to execute unapproved executable "${input.executable}" inside Windows Job Object host: ${check.reason}`
      );
    }
    resolvedExecutable = check.resolvedPath;
  }

  // REAUDIT4-F02-03 (E2): Short-circuit BEFORE spawning PowerShell if AbortSignal is already aborted!
  if (input.abortSignal?.aborted === true) {
    return failImmediate(
      "aborted_before_spawn",
      `AbortSignal was already aborted before starting Windows Job Object host for ${resolvedExecutable}.`,
      {
        interruptReason: "aborted",
        interruptDetail: `AbortSignal already aborted before host startup for ${resolvedExecutable} ${input.args.join(" ")}`,
        jobEmptyConfirmed: true,
        kernelContainmentUsed: true
      }
    );
  }

  let envChunks: Record<string, string>;
  let bootstrapCmd: string;
  try {
    const built = buildChunkedHostScriptEnv(WIN32_JOB_HOST_PS_SCRIPT);
    envChunks = built.envChunks;
    bootstrapCmd = built.bootstrapCmd;
  } catch (error) {
    return failImmediate(
      "host_script_limit",
      error instanceof Error ? error.message : String(error)
    );
  }

  const hostEnv = {
    ...buildSanitizedSubprocessEnv({
      profile: "static_check",
      parentEnv: input.sourceEnv ?? process.env,
      platform: "win32"
    }),
    ...envChunks
  };

  const envEntries: string[] = [];
  for (const [k, v] of Object.entries(input.env)) {
    if (typeof v === "string" && !k.startsWith("GF_JH_")) {
      envEntries.push(`${k}=${v}`);
    }
  }

  const resumeNonce = randomBytes(16).toString("hex");

  let hostProc;
  try {
    hostProc = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", bootstrapCmd],
      {
        cwd: input.cwd,
        env: hostEnv,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      }
    );
  } catch (error) {
    return failImmediate(
      "spawn_job_host",
      error instanceof Error ? error.message : String(error)
    );
  }

  const configPayload = JSON.stringify({
    executable: resolvedExecutable,
    args: [...input.args],
    cwd: input.cwd,
    envEntries,
    killVerifyTimeoutMs: input.killVerifyTimeoutMs,
    startupResumeTimeoutMs: Math.max(200, Math.min(input.timeoutMs, 30_000)),
    resumeNonce,
    simulateAssignFailure: internalOpts.simulateAssignFailureInTest === true
  });

  return await new Promise<WindowsJobObjectExecResult>((resolvePromise) => {
    let settled = false;
    let stdoutLineBuf = "";
    let hostStderr = "";
    let spawnedPid: number | null = null;
    let spawnedIdentity: ProcessIdentity | null = null;
    let spawnedSuspendedSeen = false;
    let resumeSent = false;
    let parsedResult: Record<string, unknown> | null = null;
    let interruptReason: "timeout" | "aborted" | "lease_expired" | null = null;
    let interruptDetail = "";
    let terminationSignaled = false;
    let controlChannelError: string | null = null;
    let hostProtocolError: string | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let leaseTimer: ReturnType<typeof setInterval> | undefined;
    let hostWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let leaseCheckInFlight = false;

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (leaseTimer !== undefined) {
        clearInterval(leaseTimer);
        leaseTimer = undefined;
      }
      if (hostWatchdogTimer !== undefined) {
        clearTimeout(hostWatchdogTimer);
        hostWatchdogTimer = undefined;
      }
      if (input.abortSignal !== undefined) {
        input.abortSignal.removeEventListener("abort", onAbort);
      }
    };

    const armHostWatchdog = (): void => {
      if (hostWatchdogTimer !== undefined) {
        return;
      }
      hostWatchdogTimer = setTimeout(() => {
        try {
          hostProc.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }, Math.max(2_000, input.killVerifyTimeoutMs + 2_000));
      hostWatchdogTimer.unref?.();
    };

    const handleStdinError = (err: Error | null | undefined): void => {
      if (err === null || err === undefined) {
        return;
      }
      if (controlChannelError === null) {
        controlChannelError = redactSecretsFromText(err.message);
      }
      armHostWatchdog();
      if (!settled && parsedResult === null) {
        try {
          hostProc.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }
    };

    // REAUDIT3-F02-02 (C4): Register permanent error listener on hostProc.stdin BEFORE any write!
    hostProc.stdin?.on("error", handleStdinError);

    const safeWriteStdinLine = (line: string): boolean => {
      if (hostProc.stdin === null || hostProc.stdin.destroyed || !hostProc.stdin.writable) {
        handleStdinError(new Error("Control channel stdin is closed or destroyed."));
        return false;
      }
      try {
        hostProc.stdin.write(`${line}\n`, (err) => {
          if (err) {
            handleStdinError(err);
          }
        });
        return true;
      } catch (err) {
        handleStdinError(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
    };

    const sendTerminateToHost = (
      reasonCode: "timeout" | "aborted" | "lease_expired",
      detail: string
    ): void => {
      if (interruptReason !== null || settled) {
        return;
      }
      interruptReason = reasonCode;
      interruptDetail = detail;
      terminationSignaled = true;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (leaseTimer !== undefined) {
        clearInterval(leaseTimer);
        leaseTimer = undefined;
      }
      safeWriteStdinLine("TERMINATE");
      armHostWatchdog();
    };

    const onAbort = (): void => {
      sendTerminateToHost(
        "aborted",
        `AbortSignal triggered while executing ${input.executable} ${input.args.join(" ")}`
      );
    };

    // REAUDIT3-F02-01 (C1/C2): Start abort, timeout, and lease supervision IMMEDIATELY upon host spawn
    // (zero startup-window blind spot during PowerShell + Add-Type initialization!).
    if (input.abortSignal !== undefined) {
      if (input.abortSignal.aborted) {
        onAbort();
      } else {
        input.abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }

    timeoutTimer = setTimeout(() => {
      sendTerminateToHost(
        "timeout",
        `Supervised subprocess exceeded timeout (${input.timeoutMs}ms): ${input.executable} ${input.args.join(" ")}`
      );
    }, Math.max(1, input.timeoutMs));
    timeoutTimer.unref?.();

    if (input.verifyLeaseStillValid !== undefined) {
      leaseTimer = setInterval(() => {
        if (leaseCheckInFlight || settled || interruptReason !== null) {
          return;
        }
        leaseCheckInFlight = true;
        Promise.resolve()
          .then(() => input.verifyLeaseStillValid!())
          .then((valid) => {
            leaseCheckInFlight = false;
            if (!valid) {
              sendTerminateToHost(
                "lease_expired",
                `Lease fencing became invalid while executing ${input.executable} ${input.args.join(" ")}`
              );
            }
          })
          .catch((err) => {
            leaseCheckInFlight = false;
            const detail = err instanceof Error ? err.message : String(err);
            sendTerminateToHost(
              "lease_expired",
              `Lease fencing check failed: ${redactSecretsFromText(detail)}`
            );
          });
      }, input.leaseCheckIntervalMs);
      leaseTimer.unref?.();
    }

    const handleSpawnedSuspended = async (msg: Record<string, unknown>): Promise<void> => {
      if (spawnedSuspendedSeen) {
        hostProtocolError = "Duplicate spawned_suspended message from Job host.";
        sendTerminateToHost("aborted", hostProtocolError);
        return;
      }
      spawnedSuspendedSeen = true;

      const pidNum = typeof msg["pid"] === "number" && Number.isInteger(msg["pid"]) && msg["pid"] > 0 ? msg["pid"] : null;
      const creationMs =
        typeof msg["creationTimeMs"] === "number" && Number.isFinite(msg["creationTimeMs"]) && msg["creationTimeMs"] > 0
          ? msg["creationTimeMs"]
          : null;
      const img =
        typeof msg["imageName"] === "string" && msg["imageName"].trim().length > 0
          ? msg["imageName"].trim()
          : null;
      const jobAssigned = msg["jobAssigned"] === true;
      const echoedToken = typeof msg["token"] === "string" ? msg["token"] : null;

      spawnedPid = pidNum;
      if (pidNum !== null) {
        spawnedIdentity = {
          pid: pidNum,
          parentPid: hostProc.pid ?? null,
          imageName: img,
          creationTimeMs: creationMs
        };
      }

      // Validate protocol integrity + authentic OS identity BEFORE authorizing RESUME!
      if (
        pidNum === null ||
        creationMs === null ||
        img === null ||
        !jobAssigned ||
        echoedToken !== resumeNonce
      ) {
        hostProtocolError = "Invalid spawned_suspended handshake (missing identity, Job confirmation, or nonce mismatch).";
        sendTerminateToHost("aborted", hostProtocolError);
        return;
      }

      try {
        input.onProcessSpawned?.(pidNum);
      } catch {
        // Observer errors must not break supervision.
      }

      if (internalOpts.beforeResumeHookInTest !== undefined) {
        try {
          await internalOpts.beforeResumeHookInTest({
            pid: pidNum,
            sendRawControlLine: (line) => {
              safeWriteStdinLine(line);
            },
            closeStdin: () => {
              try {
                hostProc.stdin?.end();
              } catch {
                // Ignore.
              }
            },
            killHost: () => {
              try {
                hostProc.kill("SIGKILL");
              } catch {
                // Ignore.
              }
            }
          });
        } catch (err) {
          hostProtocolError = redactSecretsFromText(err instanceof Error ? err.message : String(err));
          sendTerminateToHost("aborted", hostProtocolError);
          return;
        }
      }

      // Re-verify abort, timeout, control channel, and lease fencing at the closest boundary before RESUME!
      if (settled || interruptReason !== null || controlChannelError !== null) {
        return;
      }
      if (input.abortSignal?.aborted === true) {
        onAbort();
        return;
      }
      if (Date.now() >= deadlineMs) {
        sendTerminateToHost(
          "timeout",
          `Supervised subprocess timed out before RESUME (${input.timeoutMs}ms).`
        );
        return;
      }
      if (input.verifyLeaseStillValid !== undefined) {
        let validAtResume = false;
        try {
          validAtResume = await input.verifyLeaseStillValid();
        } catch {
          validAtResume = false;
        }
        if (!validAtResume) {
          sendTerminateToHost(
            "lease_expired",
            `Lease fencing invalid at pre-RESUME boundary for ${input.executable} ${input.args.join(" ")}.`
          );
          return;
        }
      }

      if (settled || interruptReason !== null || controlChannelError !== null || resumeSent) {
        return;
      }
      if (Boolean(input.abortSignal?.aborted)) {
        onAbort();
        return;
      }
      if (Date.now() >= deadlineMs) {
        sendTerminateToHost(
          "timeout",
          `Supervised subprocess timed out immediately prior to RESUME (${input.timeoutMs}ms).`
        );
        return;
      }

      // Authorize single-use RESUME only if control channel write succeeded!
      if (safeWriteStdinLine(`RESUME ${resumeNonce}`)) {
        resumeSent = true;
      }
    };

    const handleHostLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (line.length === 0) {
        return;
      }
      if (!line.startsWith("{")) {
        hostProtocolError = `Unexpected non-JSON control output from Windows Job host.`;
        sendTerminateToHost("aborted", hostProtocolError);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        hostProtocolError = `Malformed JSON control output from Windows Job host.`;
        sendTerminateToHost("aborted", hostProtocolError);
        return;
      }
      if (msg["type"] === "spawned_suspended") {
        void handleSpawnedSuspended(msg);
      } else if (msg["type"] === "result") {
        parsedResult = msg;
      } else {
        hostProtocolError = `Unknown control message type "${String(msg["type"])}" from Windows Job host.`;
        sendTerminateToHost("aborted", hostProtocolError);
      }
    };

    hostProc.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutLineBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx = stdoutLineBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutLineBuf.slice(0, idx);
        stdoutLineBuf = stdoutLineBuf.slice(idx + 1);
        handleHostLine(line);
        idx = stdoutLineBuf.indexOf("\n");
      }
    });

    hostProc.stderr?.on("data", (chunk: Buffer | string) => {
      if (hostStderr.length < 64 * 1024) {
        hostStderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    const finalize = (errorOverride?: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (stdoutLineBuf.trim().length > 0) {
        handleHostLine(stdoutLineBuf);
        stdoutLineBuf = "";
      }
      const durationMs = Math.max(0, Date.now() - startedAtMs);

      if (parsedResult === null || hostProtocolError !== null || controlChannelError !== null) {
        const errMsg =
          errorOverride ??
          hostProtocolError ??
          controlChannelError ??
          (hostStderr.trim().length > 0
            ? `Windows Job Object host failed: ${hostStderr.trim()}`
            : "Windows Job Object host exited without returning a valid containment result.");
        resolvePromise({
          ok: false,
          stage:
            controlChannelError !== null
              ? "control_channel_error"
              : hostProtocolError !== null
                ? "host_protocol_error"
                : "host_protocol_error",
          win32Error: 0,
          errorMessage: redactSecretsFromText(errMsg),
          interruptReason,
          interruptDetail,
          childPid: spawnedPid,
          processIdentity: spawnedIdentity,
          exitCode: null,
          stdout: "",
          stderr: redactSecretsFromText(hostStderr),
          resumed: parsedResult !== null ? parsedResult["resumed"] === true : resumeSent,
          terminationRequested:
            terminationSignaled || (parsedResult !== null && parsedResult["terminationRequested"] === true),
          supervisorDisconnected:
            parsedResult !== null && parsedResult["supervisorDisconnected"] === true,
          protocolViolation:
            hostProtocolError !== null ||
            (parsedResult !== null && parsedResult["protocolViolation"] === true),
          controlChannelError,
          descendantsSurvivedParentExit:
            parsedResult !== null && parsedResult["descendantsSurvivedParentExit"] === true,
          survivingDescendantPids: [],
          jobEmptyConfirmed:
            parsedResult !== null && parsedResult["jobEmptyConfirmed"] === true,
          kernelContainmentUsed:
            parsedResult !== null && parsedResult["kernelContainmentUsed"] === true,
          durationMs
        });
        return;
      }

      const rawSurviving = Array.isArray(parsedResult["survivingDescendantPids"])
        ? (parsedResult["survivingDescendantPids"] as unknown[]).filter(
          (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0
        )
        : [];
      const pidNum =
        typeof parsedResult["pid"] === "number" && parsedResult["pid"] > 0
          ? parsedResult["pid"]
          : spawnedPid;
      const creationMs =
        typeof parsedResult["creationTimeMs"] === "number" &&
          Number.isFinite(parsedResult["creationTimeMs"]) &&
          parsedResult["creationTimeMs"] > 0
          ? parsedResult["creationTimeMs"]
          : spawnedIdentity?.creationTimeMs ?? null;
      const imageName =
        typeof parsedResult["imageName"] === "string" && parsedResult["imageName"].trim().length > 0
          ? parsedResult["imageName"].trim()
          : spawnedIdentity?.imageName ?? null;
      const protocolViolation = parsedResult["protocolViolation"] === true;
      const supervisorDisconnected = parsedResult["supervisorDisconnected"] === true;

      resolvePromise({
        ok: parsedResult["ok"] === true && !protocolViolation && !supervisorDisconnected,
        stage: typeof parsedResult["stage"] === "string" ? parsedResult["stage"] : "",
        win32Error: typeof parsedResult["win32Error"] === "number" ? parsedResult["win32Error"] : 0,
        errorMessage:
          typeof parsedResult["errorMessage"] === "string"
            ? redactSecretsFromText(parsedResult["errorMessage"])
            : "",
        interruptReason,
        interruptDetail,
        childPid: pidNum,
        processIdentity:
          pidNum !== null
            ? {
              pid: pidNum,
              parentPid: hostProc.pid ?? null,
              imageName,
              creationTimeMs: creationMs
            }
            : null,
        exitCode: typeof parsedResult["exitCode"] === "number" ? parsedResult["exitCode"] : null,
        stdout: typeof parsedResult["stdout"] === "string" ? parsedResult["stdout"] : "",
        stderr: typeof parsedResult["stderr"] === "string" ? parsedResult["stderr"] : "",
        resumed: parsedResult["resumed"] === true,
        terminationRequested:
          terminationSignaled || parsedResult["terminationRequested"] === true,
        supervisorDisconnected,
        protocolViolation,
        controlChannelError,
        descendantsSurvivedParentExit: parsedResult["descendantsSurvivedParentExit"] === true,
        survivingDescendantPids: rawSurviving,
        jobEmptyConfirmed: parsedResult["jobEmptyConfirmed"] === true,
        kernelContainmentUsed: parsedResult["kernelContainmentUsed"] === true,
        durationMs
      });
    };

    hostProc.once("error", (err: Error) => {
      finalize(err.message);
    });
    hostProc.once("close", () => {
      finalize();
    });

    // Send initial config line immediately over protected stdin!
    safeWriteStdinLine(configPayload);
  });
}
