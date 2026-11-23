import { spawn } from "node:child_process";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import type { ProcessIdentity } from "./types.js";

/**
 * Inspectable Windows Kernel Job Object containment host (REAUDIT-F02-02).
 *
 * Security & Containment Invariants:
 * 1. Creates a dedicated unnamed Win32 Job Object (`CreateJobObjectW`).
 * 2. Configures `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`0x2000`) ONLY — explicitly NO
 *    `JOB_OBJECT_LIMIT_BREAKAWAY_OK` and NO `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`.
 * 3. Spawns the target child suspended (`CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT`)
 *    via `CreateProcessW` and assigns it via `AssignProcessToJobObject` STRICTLY BEFORE `ResumeThread`.
 * 4. Captures authentic kernel process identity via `GetProcessTimes` + `QueryFullProcessImageNameW`.
 * 5. Never accepts arbitrary external PIDs to terminate: ONLY terminates its own Job Object handle
 *    via `TerminateJobObject(hJob, 1)` and verifies empty membership via
 *    `QueryInformationJobObject(JobObjectBasicProcessIdList)`.
 * 6. Detects ANY surviving descendant (including 2-level non-Git grandchildren whose intermediate
 *    parent already exited!), terminates the entire Job Object, verifies it is empty, and reports
 *    `descendantsSurvivedParentExit: true` so the caller fails closed.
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
    public bool terminationRequested;
    public bool descendantsSurvivedParentExit;
    public uint[] survivingDescendantPids = new uint[0];
    public bool jobEmptyConfirmed;
    public bool kernelContainmentUsed;
  }

  public static class NativeJobRunner {
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectBasicProcessIdList = 3;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint WAIT_TIMEOUT = 0x00000102;
    private const int ERROR_MORE_DATA = 234;
    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const int MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(
      IntPtr hJob,
      int JobObjectInfoClass,
      IntPtr lpJobObjectInfo,
      uint cbJobObjectInfoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryInformationJobObject(
      IntPtr hJob,
      int JobObjectInfoClass,
      IntPtr lpJobObjectInfo,
      uint cbJobObjectInfoLength,
      out uint lpReturnLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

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
      ref STARTUPINFOW lpStartupInfo,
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
    private static extern bool CloseHandle(IntPtr hObject);

    private static string QuoteArg(string arg) {
      if (arg == null) return "\"\"";
      if (arg.Length == 0) return "\"\"";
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
      if (backslashes > 0) {
        sb.Append('\\', backslashes * 2);
      }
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

    private static bool QueryJobProcessIds(IntPtr hJob, out uint assignedCount, out uint[] pids, out int win32Err) {
      assignedCount = 0;
      pids = new uint[0];
      win32Err = 0;
      int bufSize = 4096;
      for (int attempt = 0; attempt < 6; attempt++) {
        IntPtr buf = Marshal.AllocHGlobal(bufSize);
        try {
          uint retLen;
          bool ok = QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, buf, (uint)bufSize, out retLen);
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

    private static bool WaitForJobEmpty(IntPtr hJob, int timeoutMs, out uint[] remainingPids) {
      remainingPids = new uint[0];
      var deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(0, timeoutMs));
      while (true) {
        uint assigned;
        uint[] pids;
        int err;
        if (!QueryJobProcessIds(hJob, out assigned, out pids, out err)) {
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
            if (c < 0x20) {
              sb.AppendFormat("\\u{0:x4}", (int)c);
            } else {
              sb.Append(c);
            }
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
      bool simulateAssignFailure
    ) {
      var outcome = new JobRunOutcome();
      IntPtr hJob = IntPtr.Zero;
      IntPtr hStdoutRead = IntPtr.Zero;
      IntPtr hStdoutWrite = IntPtr.Zero;
      IntPtr hStderrRead = IntPtr.Zero;
      IntPtr hStderrWrite = IntPtr.Zero;
      IntPtr hStdinNul = IntPtr.Zero;
      IntPtr envBlock = IntPtr.Zero;
      PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
      bool processCreated = false;

      try {
        hJob = CreateJobObjectW(IntPtr.Zero, null);
        if (hJob == IntPtr.Zero) {
          outcome.stage = "create_job";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "CreateJobObjectW failed: " + new Win32Exception(outcome.win32Error).Message;
          return outcome;
        }

        var extInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        // Strictly KILL_ON_JOB_CLOSE ONLY: NO BREAKAWAY_OK and NO SILENT_BREAKAWAY_OK.
        extInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int infoSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr infoPtr = Marshal.AllocHGlobal(infoSize);
        try {
          Marshal.StructureToPtr(extInfo, infoPtr, false);
          if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, infoPtr, (uint)infoSize)) {
            outcome.stage = "configure_job";
            outcome.win32Error = Marshal.GetLastWin32Error();
            outcome.errorMessage = "SetInformationJobObject(KILL_ON_JOB_CLOSE) failed: " + new Win32Exception(outcome.win32Error).Message;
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

        var si = new STARTUPINFOW();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFOW));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = hStdinNul;
        si.hStdOutput = hStdoutWrite;
        si.hStdError = hStderrWrite;

        envBlock = BuildUnicodeEnvBlock(envEntries);
        var cmdLine = new StringBuilder(BuildCommandLine(executable, args));
        uint creationFlags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;

        if (!CreateProcessW(
          null,
          cmdLine,
          IntPtr.Zero,
          IntPtr.Zero,
          true,
          creationFlags,
          envBlock,
          cwd,
          ref si,
          out pi
        )) {
          outcome.stage = "create_process";
          outcome.win32Error = Marshal.GetLastWin32Error();
          outcome.errorMessage = "CreateProcessW failed: " + new Win32Exception(outcome.win32Error).Message;
          return outcome;
        }
        processCreated = true;

        // Assign to Job Object STRICTLY BEFORE ResumeThread!
        if (simulateAssignFailure || !AssignProcessToJobObject(hJob, pi.hProcess)) {
          int err = simulateAssignFailure ? 5 : Marshal.GetLastWin32Error();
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

        // Close parent copies of child pipe write ends so EOF works cleanly.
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

        int terminateFlag = 0;
        var controlThread = new Thread(() => {
          try {
            string line;
            while ((line = Console.In.ReadLine()) != null) {
              if (line.Trim() == "TERMINATE") {
                Interlocked.Exchange(ref terminateFlag, 1);
                TerminateJobObject(hJob, 1);
                break;
              }
            }
          } catch {
            Interlocked.Exchange(ref terminateFlag, 1);
            TerminateJobObject(hJob, 1);
          }
        });
        controlThread.IsBackground = true;
        controlThread.Start();

        // Notify Node parent with authentic OS process identity immediately before resuming child!
        Console.Out.WriteLine(
          "{\"type\":\"spawned\",\"pid\":" + outcome.pid +
          ",\"creationTimeMs\":" + outcome.creationTimeMs +
          ",\"imageName\":\"" + JsonEscape(outcome.imageName) + "\"}"
        );
        Console.Out.Flush();

        if (ResumeThread(pi.hThread) == uint.MaxValue) {
          int err = Marshal.GetLastWin32Error();
          TerminateJobObject(hJob, 1);
          outcome.stage = "resume_thread";
          outcome.win32Error = err;
          outcome.errorMessage = "ResumeThread failed: " + new Win32Exception(err).Message;
          return outcome;
        }

        while (true) {
          uint waitRes = WaitForSingleObject(pi.hProcess, 20);
          if (waitRes == WAIT_OBJECT_0) {
            break;
          }
          if (Interlocked.CompareExchange(ref terminateFlag, 0, 0) == 1) {
            outcome.terminationRequested = true;
            TerminateJobObject(hJob, 1);
            WaitForSingleObject(pi.hProcess, (uint)Math.Max(500, killVerifyTimeoutMs));
            break;
          }
        }

        uint rawExitCode = 1;
        if (GetExitCodeProcess(pi.hProcess, out rawExitCode)) {
          outcome.exitCode = unchecked((int)rawExitCode);
        }

        // Release root process handle now that root exited so Job membership reflects strictly live processes.
        CloseHandle(pi.hThread); pi.hThread = IntPtr.Zero;
        CloseHandle(pi.hProcess); pi.hProcess = IntPtr.Zero;

        bool wasInterrupted = Interlocked.CompareExchange(ref terminateFlag, 0, 0) == 1;
        if (wasInterrupted) {
          outcome.terminationRequested = true;
          TerminateJobObject(hJob, 1);
          uint[] remaining;
          outcome.jobEmptyConfirmed = WaitForJobEmpty(hJob, killVerifyTimeoutMs, out remaining);
          outcome.survivingDescendantPids = remaining;
        } else {
          // Normal root exit: allow a brief bounded kernel teardown window (150ms) for Windows
          // console-host (conhost.exe) / wrapper exit cleanup, then require an empty Job Object.
          // Any process STILL alive in the Job Object after teardown (including 2-level non-Git
          // grandchildren whose intermediate parent already exited) triggers TerminateJobObject
          // and fails closed (descendantsSurvivedParentExit = true)!
          uint[] remainingAfterTeardown;
          bool emptyNaturally = WaitForJobEmpty(hJob, 150, out remainingAfterTeardown);
          if (emptyNaturally) {
            outcome.descendantsSurvivedParentExit = false;
            outcome.survivingDescendantPids = new uint[0];
            outcome.jobEmptyConfirmed = true;
          } else {
            var surviving = new List<uint>();
            foreach (uint p in remainingAfterTeardown) {
              if (p != outcome.pid) {
                surviving.Add(p);
              }
            }
            outcome.descendantsSurvivedParentExit = true;
            outcome.survivingDescendantPids = surviving.Count > 0 ? surviving.ToArray() : remainingAfterTeardown;
            outcome.terminationRequested = true;
            TerminateJobObject(hJob, 1);
            uint[] postKillRemaining;
            outcome.jobEmptyConfirmed = WaitForJobEmpty(hJob, killVerifyTimeoutMs, out postKillRemaining);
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
        if (hJob != IntPtr.Zero) {
          // Closing hJob triggers JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE as final kernel guarantee.
          CloseHandle(hJob);
        }
        if (hStdoutWrite != IntPtr.Zero) CloseHandle(hStdoutWrite);
        if (hStderrWrite != IntPtr.Zero) CloseHandle(hStderrWrite);
        if (hStdoutRead != IntPtr.Zero) CloseHandle(hStdoutRead);
        if (hStderrRead != IntPtr.Zero) CloseHandle(hStderrRead);
        if (hStdinNul != IntPtr.Zero) CloseHandle(hStdinNul);
        if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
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
  terminationRequested = $res.terminationRequested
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
  /** Test-only hook to exercise fail-closed `AssignProcessToJobObject` failure. */
  readonly simulateAssignFailure?: boolean;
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
  readonly terminationRequested: boolean;
  readonly descendantsSurvivedParentExit: boolean;
  readonly survivingDescendantPids: readonly number[];
  readonly jobEmptyConfirmed: boolean;
  readonly kernelContainmentUsed: boolean;
  readonly durationMs: number;
}

/**
 * Executes a child process inside an isolated Windows Kernel Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
 * no breakaway flags, `CREATE_SUSPENDED` + `AssignProcessToJobObject` before `ResumeThread`).
 */
export async function executeInWindowsJobObject(
  input: WindowsJobObjectExecInput
): Promise<WindowsJobObjectExecResult> {
  const startedAtMs = Date.now();
  const scriptB64 = Buffer.from(WIN32_JOB_HOST_PS_SCRIPT, "utf8").toString("base64");
  const bootstrapCmd =
    "$ErrorActionPreference='Stop';$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:GF_JOB_HOST_SCRIPT_B64));Remove-Item Env:GF_JOB_HOST_SCRIPT_B64 -ErrorAction SilentlyContinue;Invoke-Expression $s";

  const hostEnv = {
    ...buildSanitizedSubprocessEnv({
      profile: "static_check",
      parentEnv: input.sourceEnv ?? process.env,
      platform: "win32"
    }),
    GF_JOB_HOST_SCRIPT_B64: scriptB64
  };

  const envEntries: string[] = [];
  for (const [k, v] of Object.entries(input.env)) {
    if (typeof v === "string" && k !== "GF_JOB_HOST_SCRIPT_B64") {
      envEntries.push(`${k}=${v}`);
    }
  }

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
    return {
      ok: false,
      stage: "spawn_job_host",
      win32Error: 0,
      errorMessage: redactSecretsFromText(error instanceof Error ? error.message : String(error)),
      interruptReason: null,
      interruptDetail: "",
      childPid: null,
      processIdentity: null,
      exitCode: null,
      stdout: "",
      stderr: "",
      terminationRequested: false,
      descendantsSurvivedParentExit: false,
      survivingDescendantPids: [],
      jobEmptyConfirmed: false,
      kernelContainmentUsed: false,
      durationMs: Math.max(0, Date.now() - startedAtMs)
    };
  }

  const configPayload = JSON.stringify({
    executable: input.executable,
    args: [...input.args],
    cwd: input.cwd,
    envEntries,
    killVerifyTimeoutMs: input.killVerifyTimeoutMs,
    simulateAssignFailure: input.simulateAssignFailure === true
  });

  return await new Promise<WindowsJobObjectExecResult>((resolvePromise) => {
    let settled = false;
    let stdoutLineBuf = "";
    let hostStderr = "";
    let spawnedPid: number | null = null;
    let spawnedIdentity: ProcessIdentity | null = null;
    let parsedResult: Record<string, unknown> | null = null;
    let interruptReason: "timeout" | "aborted" | "lease_expired" | null = null;
    let interruptDetail = "";
    let terminationSignaled = false;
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
      try {
        if (hostProc.stdin !== null && !hostProc.stdin.destroyed && hostProc.stdin.writable) {
          hostProc.stdin.write("TERMINATE\n");
        }
      } catch {
        // If stdin pipe closed, host close will trigger KILL_ON_JOB_CLOSE.
      }
      // Bounded watchdog: if host doesn't exit cleanly after TerminateJobObject, kill host (which triggers KILL_ON_JOB_CLOSE).
      hostWatchdogTimer = setTimeout(() => {
        try {
          hostProc.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }, Math.max(2_000, input.killVerifyTimeoutMs + 2_000));
      hostWatchdogTimer.unref?.();
    };

    const onAbort = (): void => {
      sendTerminateToHost(
        "aborted",
        `AbortSignal triggered while executing ${input.executable} ${input.args.join(" ")}`
      );
    };

    const startSupervisionTimers = (): void => {
      if (input.abortSignal !== undefined) {
        if (input.abortSignal.aborted) {
          onAbort();
          return;
        }
        input.abortSignal.addEventListener("abort", onAbort, { once: true });
      }
      timeoutTimer = setTimeout(() => {
        sendTerminateToHost(
          "timeout",
          `Supervised subprocess exceeded timeout (${input.timeoutMs}ms): ${input.executable} ${input.args.join(" ")}`
        );
      }, input.timeoutMs);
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
    };

    const handleHostLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (line.length === 0 || !line.startsWith("{")) {
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg["type"] === "spawned") {
        const pidNum = typeof msg["pid"] === "number" && msg["pid"] > 0 ? msg["pid"] : null;
        const creationMs =
          typeof msg["creationTimeMs"] === "number" && Number.isFinite(msg["creationTimeMs"]) && msg["creationTimeMs"] > 0
            ? msg["creationTimeMs"]
            : null;
        const img =
          typeof msg["imageName"] === "string" && msg["imageName"].trim().length > 0
            ? msg["imageName"].trim()
            : null;
        spawnedPid = pidNum;
        if (pidNum !== null) {
          spawnedIdentity = {
            pid: pidNum,
            parentPid: hostProc.pid ?? null,
            imageName: img,
            creationTimeMs: creationMs
          };
          startSupervisionTimers();
          try {
            input.onProcessSpawned?.(pidNum);
          } catch {
            // Observer errors must not break supervision.
          }
        }
      } else if (msg["type"] === "result") {
        parsedResult = msg;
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

      if (parsedResult === null) {
        resolvePromise({
          ok: false,
          stage: "host_protocol_error",
          win32Error: 0,
          errorMessage: redactSecretsFromText(
            errorOverride ??
              (hostStderr.trim().length > 0
                ? `Windows Job Object host failed: ${hostStderr.trim()}`
                : "Windows Job Object host exited without returning a containment result.")
          ),
          interruptReason,
          interruptDetail,
          childPid: spawnedPid,
          processIdentity: spawnedIdentity,
          exitCode: null,
          stdout: "",
          stderr: redactSecretsFromText(hostStderr),
          terminationRequested: terminationSignaled,
          descendantsSurvivedParentExit: false,
          survivingDescendantPids: [],
          jobEmptyConfirmed: false,
          kernelContainmentUsed: false,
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

      resolvePromise({
        ok: parsedResult["ok"] === true,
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
        terminationRequested:
          terminationSignaled || parsedResult["terminationRequested"] === true,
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

    // Startup timeout safety net in case PowerShell/Add-Type hangs before emitting `spawned`.
    const startupGuard = setTimeout(() => {
      if (spawnedPid === null && !settled) {
        sendTerminateToHost(
          "timeout",
          `Windows Job Object host startup exceeded timeout (${Math.max(input.timeoutMs, 15_000)}ms).`
        );
      }
    }, Math.max(input.timeoutMs, 15_000));
    startupGuard.unref?.();
    hostProc.once("close", () => clearTimeout(startupGuard));

    try {
      hostProc.stdin?.write(`${configPayload}\n`);
    } catch (err) {
      finalize(err instanceof Error ? err.message : String(err));
    }
  });
}
