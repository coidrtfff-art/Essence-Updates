param(
    [Parameter(Mandatory = $true)][ValidateSet("StartHidden", "Inject", "WaitForPort", "HideWindows")][string]$Action,
    [int]$ProcessId,
    [string]$DllPath,
    [string]$ExePath,
    [string]$Arguments = "",
    [string]$WorkingDirectory,
    [int]$Port = 7777,
    [int]$TimeoutSeconds = 180
)

$ErrorActionPreference = "Stop"

if ($Action -ne "StartHidden") {
    # Only ever touch the Fortnite match-server process the launcher itself started.
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { throw "The match server process ($ProcessId) is not running." }
    if ($process.ProcessName -ne "FortniteClient-Win64-Shipping") {
        throw "Process $ProcessId is '$($process.ProcessName)', not the Fortnite match server; nothing was changed."
    }
}

switch ($Action) {
    "StartHidden" {
        # Starts the match server on its own invisible desktop (the same approach as Syndicate's
        # launcher), so no game window ever appears. Prints PID=<n>, then stays running until the
        # server exits and passes its exit code on; the launcher treats this script's exit as the
        # server's exit. Environment variables are inherited from the launcher.
        if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { throw "The game executable was not found at $ExePath." }
        if (-not ("OGLauncher.HiddenHost" -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace OGLauncher {
public static class HiddenHost {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attributes);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    public static IntPtr Desktop;
    public static IntPtr Process;

    public static int Start(string exe, string args, string dir) {
        string name = "OGLauncherHost_" + Guid.NewGuid().ToString("N");
        Desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0xF01FF, IntPtr.Zero);
        if (Desktop == IntPtr.Zero) throw new Exception("Could not create the hidden desktop (" + Marshal.GetLastWin32Error() + ").");
        var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), lpDesktop = name, dwFlags = 1, wShowWindow = 0 };
        PROCESS_INFORMATION pi;
        var command = new StringBuilder("\"" + exe + "\" " + args);
        if (!CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, dir, ref si, out pi))
            throw new Exception("Could not start the match server (" + Marshal.GetLastWin32Error() + ").");
        CloseHandle(pi.hThread);
        Process = pi.hProcess;
        return pi.dwProcessId;
    }

    public static int WaitForExit() {
        WaitForSingleObject(Process, 0xFFFFFFFF);
        uint code; GetExitCodeProcess(Process, out code);
        CloseHandle(Process);
        CloseDesktop(Desktop);
        return unchecked((int)code);
    }
}
}
"@
        }
        $dir = if ($WorkingDirectory) { $WorkingDirectory } else { Split-Path -Parent $ExePath }
        $serverPid = [OGLauncher.HiddenHost]::Start($ExePath, $Arguments, $dir)
        [Console]::Out.WriteLine("PID=$serverPid")
        [Console]::Out.Flush()
        exit ([OGLauncher.HiddenHost]::WaitForExit())
    }

    "Inject" {
        if (-not $DllPath -or -not (Test-Path -LiteralPath $DllPath -PathType Leaf)) { throw "Erbium.dll was not found at $DllPath." }
        $DllPath = [System.IO.Path]::GetFullPath($DllPath)

        if (-not ("OGLauncher.Loader" -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace OGLauncher {
public static class Loader {
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr VirtualAllocEx(IntPtr proc, IntPtr addr, UIntPtr size, uint type, uint protect);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool VirtualFreeEx(IntPtr proc, IntPtr addr, UIntPtr size, uint type);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteProcessMemory(IntPtr proc, IntPtr addr, byte[] buffer, UIntPtr size, out UIntPtr written);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)] static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateRemoteThread(IntPtr proc, IntPtr attrs, UIntPtr stack, IntPtr start, IntPtr param, uint flags, IntPtr threadId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeThread(IntPtr thread, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);

    public static void Load(int pid, string dllPath) {
        IntPtr proc = OpenProcess(0x043A, false, pid); // CREATE_THREAD | QUERY_INFORMATION | VM_OPERATION | VM_WRITE | VM_READ
        if (proc == IntPtr.Zero) throw new Exception("OpenProcess failed (" + Marshal.GetLastWin32Error() + ").");
        try {
            byte[] bytes = Encoding.Unicode.GetBytes(dllPath + "\0");
            IntPtr remote = VirtualAllocEx(proc, IntPtr.Zero, (UIntPtr)bytes.Length, 0x3000, 0x04);
            if (remote == IntPtr.Zero) throw new Exception("VirtualAllocEx failed (" + Marshal.GetLastWin32Error() + ").");
            try {
                UIntPtr written;
                if (!WriteProcessMemory(proc, remote, bytes, (UIntPtr)bytes.Length, out written)) throw new Exception("WriteProcessMemory failed (" + Marshal.GetLastWin32Error() + ").");
                IntPtr loadLibrary = GetProcAddress(GetModuleHandle("kernel32.dll"), "LoadLibraryW");
                IntPtr thread = CreateRemoteThread(proc, IntPtr.Zero, UIntPtr.Zero, loadLibrary, remote, 0, IntPtr.Zero);
                if (thread == IntPtr.Zero) throw new Exception("CreateRemoteThread failed (" + Marshal.GetLastWin32Error() + ").");
                WaitForSingleObject(thread, 30000);
                uint result;
                GetExitCodeThread(thread, out result);
                CloseHandle(thread);
                if (result == 0) throw new Exception("The game could not load the DLL (LoadLibrary returned 0). Check that it is a 64-bit Erbium build.");
            } finally {
                VirtualFreeEx(proc, remote, UIntPtr.Zero, 0x8000);
            }
        } finally {
            CloseHandle(proc);
        }
    }
}
}
"@
        }

        [OGLauncher.Loader]::Load($ProcessId, $DllPath)
        Write-Output "Loaded $([System.IO.Path]::GetFileName($DllPath)) into the match server (PID $ProcessId)."
    }

    "WaitForPort" {
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        while ((Get-Date) -lt $deadline) {
            if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { throw "The match server closed before it opened port $Port." }
            $endpoint = Get-NetUDPEndpoint -LocalPort $Port -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -eq $ProcessId } | Select-Object -First 1
            if ($endpoint) {
                Write-Output "Match server is listening on UDP $Port."
                return
            }
            Start-Sleep -Milliseconds 500
        }
        throw "The match server did not open UDP port $Port within $TimeoutSeconds seconds."
    }
    "HideWindows" {
        # Keeps the match server's windows out of sight for the whole match: hidden, moved off-screen,
        # and marked as tool windows so they never show in the taskbar or alt-tab (where its black,
        # graphics-less window used to be easy to tab into by mistake).
        if (-not ("OGLauncher.Windows2" -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
namespace OGLauncher {
public static class Windows2 {
    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hWnd, int index, int value);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    const int GWL_EXSTYLE = -20, WS_EX_TOOLWINDOW = 0x80, WS_EX_APPWINDOW = 0x40000;
    public static int HideAll(int processId) {
        int hidden = 0;
        EnumWindows((hWnd, l) => {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid != (uint)processId) return true;
            int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
            int wanted = (ex | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
            if (ex != wanted) SetWindowLong(hWnd, GWL_EXSTYLE, wanted);
            if (IsWindowVisible(hWnd)) {
                // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW
                SetWindowPos(hWnd, IntPtr.Zero, -32000, -32000, 0, 0, 0x0001 | 0x0004 | 0x0010 | 0x0080);
                ShowWindow(hWnd, 0);
                hidden++;
            }
            return true;
        }, IntPtr.Zero);
        return hidden;
    }
}
}
"@
        }
        while (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) {
            [void][OGLauncher.Windows2]::HideAll($ProcessId)
            Start-Sleep -Milliseconds 250
        }
    }
}
