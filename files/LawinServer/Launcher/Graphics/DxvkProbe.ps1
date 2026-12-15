# Checks whether a DXVK build can run on this PC's graphics driver, without starting the game.
# Loads that DXVK's dxgi.dll, creates a DXGI factory and asks it for the first graphics adapter -
# the same step that fails with "DX11 feature level 10.0 is required" when DXVK and the driver
# don't fit together. Prints "ok" or the reason it failed. DXVK's own log goes to -LogDir.
param(
    [Parameter(Mandatory = $true)][string]$DxgiPath,
    [string]$LogDir
)

$ErrorActionPreference = "Stop"
if ($LogDir) {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    $env:DXVK_LOG_PATH = $LogDir
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class OGDxvkProbe {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr LoadLibraryW(string path);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
    static extern IntPtr GetProcAddress(IntPtr module, string name);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int CreateFactory1(ref Guid riid, out IntPtr factory);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int EnumAdapters1(IntPtr self, uint index, out IntPtr adapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate uint Release(IntPtr self);

    public static string Run(string dxgiPath) {
        IntPtr module = LoadLibraryW(dxgiPath);
        if (module == IntPtr.Zero) return "load-failed " + Marshal.GetLastWin32Error();
        IntPtr proc = GetProcAddress(module, "CreateDXGIFactory1");
        if (proc == IntPtr.Zero) return "no-export";

        CreateFactory1 create = (CreateFactory1)Marshal.GetDelegateForFunctionPointer(proc, typeof(CreateFactory1));
        Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387"); // IDXGIFactory1
        IntPtr factory;
        int hr = create(ref iid, out factory);
        if (hr < 0 || factory == IntPtr.Zero) return "factory-failed 0x" + hr.ToString("X8");

        // IDXGIFactory1 vtable: IUnknown (0-2), IDXGIObject (3-6), IDXGIFactory (7-11), EnumAdapters1 = 12.
        IntPtr vtable = Marshal.ReadIntPtr(factory);
        EnumAdapters1 enumAdapters = (EnumAdapters1)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtable, 12 * IntPtr.Size), typeof(EnumAdapters1));
        Release release = (Release)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtable, 2 * IntPtr.Size), typeof(Release));

        IntPtr adapter;
        hr = enumAdapters(factory, 0, out adapter);
        if (adapter != IntPtr.Zero) release(adapter);
        release(factory);
        return hr < 0 ? "no-adapter 0x" + hr.ToString("X8") : "ok";
    }
}
"@

try {
    Write-Output ([OGDxvkProbe]::Run((Resolve-Path -LiteralPath $DxgiPath).Path))
} catch {
    Write-Output ("error " + $_.Exception.Message)
}
