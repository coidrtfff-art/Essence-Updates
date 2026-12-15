# Installs the Windows parts that Fortnite 1.7.2 and the OG launcher need on a fresh Windows:
#   1. Microsoft Visual C++ Redistributable (x64)   - vcruntime140.dll, msvcp140.dll
#   2. DirectX End-User Runtime (June 2010)         - xinput1_3.dll, x3daudio1_7.dll, xapofx1_5.dll
#   3. Node.js LTS (x64)                             - runs LawinServer; 1.7.2 parties/Ready need it
#   4. The launcher's sign-in certificate            - trusted for the whole PC, so Windows never shows its
#                                                      "Security Warning" about installing a certificate on Play
# Everything is downloaded straight from Microsoft and nodejs.org. Start it with "Install Requirements.cmd" in the main Essence folder.
param([string]$CertPath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# The launcher sends the game's Epic sign-in traffic to LawinServer through a local proxy (mitmproxy), and Windows
# has to trust that proxy's certificate. The certificate is made on this PC, the first time it is needed, and its
# key never leaves this PC. Trusted for the whole PC (done here, as admin), Windows doesn't ask about it again.
$LauncherData = Join-Path $env:APPDATA 'fortnite-172-launcher\local-routing\mitmproxy'
$Mitmdump = Join-Path $PSScriptRoot '..\LocalRouting\mitmproxy\mitmdump.exe'

function Stop-Tree([int]$RootId) {
    foreach ($child in @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $RootId" -ErrorAction SilentlyContinue)) { Stop-Tree ([int]$child.ProcessId) }
    Stop-Process -Id $RootId -Force -ErrorAction SilentlyContinue
}

# The certificate the launcher uses, made now if this PC doesn't have it yet (mitmproxy makes it when it starts).
function Get-LauncherCertificate {
    $cert = Join-Path $LauncherData 'mitmproxy-ca-cert.cer'
    if (Test-Path -LiteralPath $cert) { return $cert }
    if (-not (Test-Path -LiteralPath $Mitmdump)) { return $null }
    New-Item -ItemType Directory -Force -Path $LauncherData | Out-Null
    $p = Start-Process -FilePath $Mitmdump -ArgumentList @('-n', '--set', "`"confdir=$LauncherData`"") -WindowStyle Hidden -PassThru
    for ($i = 0; $i -lt 60 -and -not (Test-Path -LiteralPath $cert); $i++) { Start-Sleep -Milliseconds 500 }
    Start-Sleep -Milliseconds 500
    Stop-Tree $p.Id
    if (Test-Path -LiteralPath $cert) { return $cert }
    return $null
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    # Made as you (before asking for admin), so it is the same certificate the launcher uses.
    try { $CertPath = Get-LauncherCertificate } catch { $CertPath = $null }
    Write-Host 'Asking Windows for permission to install (click Yes) ...'
    try {
        $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
        if ($CertPath) { $arguments += @('-CertPath', "`"$CertPath`"") }
        Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments
    } catch {
        Write-Host 'Nothing was installed: Windows permission was not given.' -ForegroundColor Yellow
        Read-Host 'Press Enter to close'
    }
    exit
}

$Host.UI.RawUI.WindowTitle = 'Essence - installing requirements'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
$System32 = Join-Path $env:SystemRoot 'System32'
$Work = Join-Path $env:TEMP 'Essence-Requirements'
New-Item -ItemType Directory -Force -Path $Work | Out-Null

function Test-Dlls([string[]]$Names) {
    foreach ($n in $Names) { if (-not (Test-Path (Join-Path $System32 $n))) { return $false } }
    return $true
}

function Save-Download([string[]]$Urls, [string]$OutFile) {
    foreach ($u in $Urls) {
        try {
            Write-Host "  downloading from $u"
            Invoke-WebRequest -Uri $u -OutFile $OutFile -UseBasicParsing
            if ((Test-Path $OutFile) -and (Get-Item $OutFile).Length -gt 1MB) { return $true }
        } catch {
            Write-Host "  download failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    return $false
}

function Install-WithWinget([string]$Id) {
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) { return $false }
    Write-Host "  trying winget ($Id) ..."
    & $winget.Source install --id $Id -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
    return ($LASTEXITCODE -eq 0)
}

$allGood = $true
try {
    Write-Host ''
    Write-Host '1/4  Microsoft Visual C++ Redistributable (x64)' -ForegroundColor Cyan
    $vcDlls = @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')
    if (Test-Dlls $vcDlls) {
        Write-Host '  already installed' -ForegroundColor Green
    } else {
        $installer = Join-Path $Work 'vc_redist.x64.exe'
        $done = $false
        if (Save-Download @('https://aka.ms/vc14/vc_redist.x64.exe', 'https://aka.ms/vs/17/release/vc_redist.x64.exe') $installer) {
            Write-Host '  installing ...'
            $p = Start-Process -FilePath $installer -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru
            # 1638 = a newer version is already installed, 3010 = installed, restart later
            $done = @(0, 1638, 3010) -contains $p.ExitCode
            if (-not $done) { Write-Host "  installer stopped with code $($p.ExitCode)" -ForegroundColor Yellow }
        }
        if (-not $done) { $done = Install-WithWinget 'Microsoft.VCRedist.2015+.x64' }
        if (Test-Dlls $vcDlls) { Write-Host '  installed' -ForegroundColor Green }
        else { Write-Host '  FAILED' -ForegroundColor Red; $allGood = $false }
    }

    Write-Host ''
    Write-Host '2/4  DirectX End-User Runtime (June 2010)' -ForegroundColor Cyan
    $dxDlls = @('xinput1_3.dll', 'x3daudio1_7.dll', 'xapofx1_5.dll')
    if (Test-Dlls $dxDlls) {
        Write-Host '  already installed' -ForegroundColor Green
    } else {
        $package = Join-Path $Work 'directx_Jun2010_redist.exe'
        $done = $false
        if (Save-Download @('https://download.microsoft.com/download/8/4/A/84A35BF1-DAFE-4AE8-82AF-AD2AE20B6B14/directx_Jun2010_redist.exe') $package) {
            $unpacked = Join-Path $Work 'directx'
            New-Item -ItemType Directory -Force -Path $unpacked | Out-Null
            Write-Host '  unpacking ...'
            Start-Process -FilePath $package -ArgumentList '/Q', '/C', "`"/T:$unpacked`"" -Wait | Out-Null
            $setup = Join-Path $unpacked 'DXSETUP.exe'
            if (Test-Path $setup) {
                Write-Host '  installing (this takes a minute) ...'
                $p = Start-Process -FilePath $setup -ArgumentList '/silent' -Wait -PassThru
                $done = ($p.ExitCode -eq 0)
                if (-not $done) { Write-Host "  installer stopped with code $($p.ExitCode)" -ForegroundColor Yellow }
            } else {
                Write-Host '  could not unpack the DirectX package' -ForegroundColor Yellow
            }
        }
        if (-not $done -and -not (Test-Dlls $dxDlls)) { $done = Install-WithWinget 'Microsoft.DirectX' }
        if (Test-Dlls $dxDlls) { Write-Host '  installed' -ForegroundColor Green }
        else { Write-Host '  FAILED' -ForegroundColor Red; $allGood = $false }
    }

    Write-Host ''
    Write-Host '3/4  Node.js LTS (x64)' -ForegroundColor Cyan
    $nodeExe = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if ((Test-Path $nodeExe) -or (Get-Command node.exe -ErrorAction SilentlyContinue)) {
        Write-Host '  already installed' -ForegroundColor Green
    } else {
        $done = $false
        try {
            # Newest LTS release from nodejs.org's own release list.
            $releases = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing
            $lts = $releases | Where-Object { $_.lts } | Select-Object -First 1
            $version = $lts.version
            $msi = Join-Path $Work "node-$version-x64.msi"
            if (Save-Download @("https://nodejs.org/dist/$version/node-$version-x64.msi") $msi) {
                Write-Host "  installing Node.js $version ..."
                $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList '/i', "`"$msi`"", '/qn', '/norestart' -Wait -PassThru
                $done = @(0, 3010) -contains $p.ExitCode
                if (-not $done) { Write-Host "  installer stopped with code $($p.ExitCode)" -ForegroundColor Yellow }
            }
        } catch {
            Write-Host "  could not get Node.js from nodejs.org: $($_.Exception.Message)" -ForegroundColor Yellow
        }
        if (-not (Test-Path $nodeExe)) { $done = Install-WithWinget 'OpenJS.NodeJS.LTS' }
        if (Test-Path $nodeExe) { Write-Host '  installed' -ForegroundColor Green }
        else { Write-Host '  FAILED' -ForegroundColor Red; $allGood = $false }
    }

    Write-Host ''
    Write-Host "4/4  The launcher's sign-in certificate (so Windows doesn't ask about it on Play)" -ForegroundColor Cyan
    if (-not $CertPath -or -not (Test-Path -LiteralPath $CertPath)) { $CertPath = Get-LauncherCertificate }
    if (-not $CertPath) {
        Write-Host '  could not make it here; the first Play asks Windows once instead (click Yes)' -ForegroundColor Yellow
    } else {
        $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($CertPath)
        $basic = $certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' } | Select-Object -First 1
        if ($certificate.Subject -notmatch 'mitmproxy' -or -not $basic -or -not ([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]$basic).CertificateAuthority) {
            Write-Host "  $CertPath is not the launcher's certificate; skipped" -ForegroundColor Yellow
        } else {
            $store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
            $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
            try {
                if ($store.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }) { Write-Host '  already set up' -ForegroundColor Green }
                else { $store.Add($certificate); Write-Host '  set up' -ForegroundColor Green }
            } finally { $store.Close() }
        }
    }
} catch {
    Write-Host ''
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
    $allGood = $false
}

Remove-Item -Recurse -Force -Path $Work -ErrorAction SilentlyContinue
Write-Host ''
if ($allGood) {
    Write-Host 'All set. Close the launcher if it is open, open it again and press Play.' -ForegroundColor Green
} else {
    Write-Host 'Something did not install. Check that the PC is online and run "Install Requirements.cmd" again.' -ForegroundColor Red
    Write-Host 'Or install them by hand:'
    Write-Host '  https://aka.ms/vc14/vc_redist.x64.exe'
    Write-Host '  https://www.microsoft.com/en-us/download/details.aspx?id=8109'
    Write-Host '  https://nodejs.org (the LTS version)'
}
Read-Host 'Press Enter to close'
