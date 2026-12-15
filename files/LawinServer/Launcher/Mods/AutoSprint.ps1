# Auto sprint for Fortnite 1.7.2 (OG launcher, Settings > Mods).
# 1.7.2 has no "sprint by default" setting: you hold your sprint key. While Fortnite is the active window and
# you hold the forward key (W), this holds the sprint key for you, and lets it go when you stop moving forward or
# switch to another window. It stops by itself when the game closes.
# The sprint key can be any key or mouse button (right, middle, Mouse 4, Mouse 5): the launcher passes its Windows
# key code.
param(
    [Parameter(Mandatory = $true)][int]$GamePid,
    [int]$SprintVk = 160,   # Windows key code; 160 = Left Shift, 2 = right mouse, 4 = middle, 5/6 = Mouse 4/5
    [int]$ForwardVk = 87    # W
)
$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class OGAutoSprint
{
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public InputUnion u; }

    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1, KEYEVENTF_EXTENDEDKEY = 1, KEYEVENTF_KEYUP = 2;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x08, MOUSEEVENTF_RIGHTUP = 0x10, MOUSEEVENTF_MIDDLEDOWN = 0x20, MOUSEEVENTF_MIDDLEUP = 0x40,
        MOUSEEVENTF_XDOWN = 0x80, MOUSEEVENTF_XUP = 0x100;

    // Keys the game tells apart from their twins by the "extended" flag (Right Ctrl/Alt, arrows, the block above them...).
    static bool Extended(int vk)
    {
        return vk == 163 || vk == 165 || (vk >= 33 && vk <= 40) || vk == 45 || vk == 46 || vk == 44 || vk == 93 || vk == 111 || vk == 144;
    }

    static void Key(int vk, bool down)
    {
        var input = new INPUT[1];
        if (vk == 2 || vk == 4 || vk == 5 || vk == 6)
        {
            // A mouse button: right, middle, Mouse 4 (XBUTTON1), Mouse 5 (XBUTTON2).
            input[0].type = INPUT_MOUSE;
            if (vk == 2) input[0].u.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            else if (vk == 4) input[0].u.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            else { input[0].u.mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; input[0].u.mi.mouseData = (uint)(vk == 5 ? 1 : 2); }
        }
        else
        {
            input[0].type = INPUT_KEYBOARD;
            input[0].u.ki.wVk = (ushort)vk;
            input[0].u.ki.wScan = (ushort)MapVirtualKey((uint)vk, 0);
            input[0].u.ki.dwFlags = (down ? 0u : KEYEVENTF_KEYUP) | (Extended(vk) ? KEYEVENTF_EXTENDEDKEY : 0u);
        }
        SendInput(1, input, Marshal.SizeOf(typeof(INPUT)));
    }

    static bool GameFocused(int gamePid)
    {
        uint pid;
        GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        return pid == (uint)gamePid;
    }

    public static void Run(int gamePid, int sprintVk, int forwardVk)
    {
        Process game;
        try { game = Process.GetProcessById(gamePid); } catch { return; }
        bool held = false;
        try
        {
            while (true)
            {
                bool exited;
                try { exited = game.HasExited; } catch { exited = true; }
                if (exited) break;
                bool forward = (GetAsyncKeyState(forwardVk) & 0x8000) != 0;
                bool want = forward && GameFocused(gamePid);
                // Also press again if the key was let go meanwhile (for example you tapped it yourself).
                if (want && (!held || (GetAsyncKeyState(sprintVk) & 0x8000) == 0)) { Key(sprintVk, true); held = true; }
                else if (!want && held) { Key(sprintVk, false); held = false; }
                Thread.Sleep(15);
            }
        }
        finally
        {
            if (held) Key(sprintVk, false);
        }
    }
}
"@

[OGAutoSprint]::Run($GamePid, $SprintVk, $ForwardVk)
