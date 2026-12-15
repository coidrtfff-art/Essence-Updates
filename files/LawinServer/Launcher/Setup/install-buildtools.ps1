# Installs Microsoft's free C++ build tools (Visual Studio 2022 Build Tools, "Desktop development with C++").
# The launcher needs them only to rebuild the bots (Erbium.dll) after the bot code changes; playing doesn't.
# About 3-6 GB download. Start it with "Install Build Tools.cmd" in the main Essence folder.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host 'Asking Windows for permission to install (click Yes) ...'
    try {
        Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    } catch {
        Write-Host 'Nothing was installed: Windows permission was not given.' -ForegroundColor Yellow
        Read-Host 'Press Enter to close'
    }
    exit
}

$Host.UI.RawUI.WindowTitle = 'Essence - installing the C++ build tools'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

function Test-BuildTools {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) { return $false }
    $path = & $vswhere -latest -products * -requires Microsoft.Component.MSBuild Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1
    return [bool]$path
}

$ok = $false
try {
    if (Test-BuildTools) {
        Write-Host 'The C++ build tools are already installed.' -ForegroundColor Green
        $ok = $true
    } else {
        $work = Join-Path $env:TEMP 'Essence-BuildTools'
        New-Item -ItemType Directory -Force -Path $work | Out-Null
        $bootstrapper = Join-Path $work 'vs_buildtools.exe'
        Write-Host 'Downloading the Visual Studio Build Tools installer from Microsoft ...'
        try { Invoke-WebRequest -Uri 'https://aka.ms/vs/17/release/vs_buildtools.exe' -OutFile $bootstrapper -UseBasicParsing } catch { Write-Host "  download failed: $($_.Exception.Message)" -ForegroundColor Yellow }
        if (Test-Path $bootstrapper) {
            Write-Host 'Installing "Desktop development with C++" (a Microsoft window shows the progress; this takes a while) ...'
            $p = Start-Process -FilePath $bootstrapper -ArgumentList '--passive', '--wait', '--norestart', '--nocache', '--add', 'Microsoft.VisualStudio.Workload.VCTools', '--includeRecommended' -Wait -PassThru
            if (@(0, 3010) -notcontains $p.ExitCode) { Write-Host "  installer stopped with code $($p.ExitCode)" -ForegroundColor Yellow }
        }
        if (-not (Test-BuildTools)) {
            $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
            if ($winget) {
                Write-Host '  trying winget ...'
                & $winget.Source install --id Microsoft.VisualStudio.2022.BuildTools -e --accept-package-agreements --accept-source-agreements --override '--passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended' | Out-Host
            }
        }
        $ok = Test-BuildTools
        Remove-Item -Recurse -Force -Path $work -ErrorAction SilentlyContinue
    }
} catch {
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
}

Write-Host ''
if ($ok) {
    Write-Host 'All set. Open the launcher and press Play; it rebuilds the bots first (a few minutes the first time).' -ForegroundColor Green
} else {
    Write-Host 'The build tools did not install. Check that the PC is online and run "Install Build Tools.cmd" again,' -ForegroundColor Red
    Write-Host 'or install "Build Tools for Visual Studio" by hand with the "Desktop development with C++" option:'
    Write-Host '  https://visualstudio.microsoft.com/downloads/'
}
Read-Host 'Press Enter to close'
