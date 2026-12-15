param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("TrustCertificate", "EnableProxy", "RestoreProxy", "RemoveCertificate", "StopProxy", "StopStaleProxies")]
    [string]$Action,
    [string]$StatePath,
    [string]$CertificatePath,
    [int]$ProcessId,
    [string]$ExecutablePath,
    [int]$Port = 8877
)

$ErrorActionPreference = "Stop"
$settingsSubKey = "Software\Microsoft\Windows\CurrentVersion\Internet Settings"
$proxyNames = @("ProxyEnable", "ProxyServer", "ProxyOverride", "AutoConfigURL", "AutoDetect")

function Update-WinInet {
    if (-not ("LawinLocalRouting.WinInet" -as [type])) {
        Add-Type -Namespace LawinLocalRouting -Name WinInet -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("wininet.dll", SetLastError = true)]
public static extern bool InternetSetOption(System.IntPtr hInternet, int dwOption, System.IntPtr lpBuffer, int dwBufferLength);
"@
    }
    [LawinLocalRouting.WinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
    [LawinLocalRouting.WinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
}

function Stop-ProcessTree([int]$RootId) {
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $RootId" -ErrorAction SilentlyContinue
    foreach ($child in $children) { Stop-ProcessTree ([int]$child.ProcessId) }
    Stop-Process -Id $RootId -Force -ErrorAction SilentlyContinue
}

function Get-LocalMitmCertificate {
    if (-not $CertificatePath -or -not (Test-Path -LiteralPath $CertificatePath -PathType Leaf)) {
        throw "The local proxy certificate was not found."
    }

    $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($CertificatePath)
    $extension = $certificate.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.19" } | Select-Object -First 1
    $constraints = if ($extension) { [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]$extension } else { $null }
    if ($certificate.Subject -notmatch "mitmproxy" -or -not $constraints -or -not $constraints.CertificateAuthority) {
        throw "The certificate is not mitmproxy's local CA certificate."
    }
    return $certificate
}

switch ($Action) {
    "TrustCertificate" {
        $certificate = Get-LocalMitmCertificate
        # Trusted for the whole PC already ("Install Requirements.cmd" does that, as admin, with no Windows warning):
        # nothing to do. Otherwise it goes in this user's store, which makes Windows ask once; it stays there after
        # the game closes, so it is only asked the first time.
        $machine = [System.Security.Cryptography.X509Certificates.X509Store]::new("Root", "LocalMachine")
        $machine.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
        try { $machineTrusted = $machine.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint } } finally { $machine.Close() }
        if (-not $machineTrusted) {
            $store = [System.Security.Cryptography.X509Certificates.X509Store]::new("Root", "CurrentUser")
            $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
            try {
                $alreadyTrusted = $store.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }
                if (-not $alreadyTrusted) {
                    try { $store.Add($certificate) }
                    catch { throw "Windows asked to trust the launcher's sign-in certificate and it was not allowed. Press Play again and click Yes, or run Install Requirements.cmd once so Windows never asks." }
                }
            } finally {
                $store.Close()
            }
        }
        Write-Output $certificate.Thumbprint
    }

    "EnableProxy" {
        if (-not $StatePath) { throw "A proxy settings backup path is required." }
        if (Test-Path -LiteralPath $StatePath) { throw "A saved proxy state already exists; restore it before enabling routing again." }

        $registry = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($settingsSubKey, $true)
        if (-not $registry) { throw "Could not open the current user's Internet Settings." }
        try {
            $snapshot = [ordered]@{}
            $existingNames = $registry.GetValueNames()
            foreach ($name in $proxyNames) {
                if ($existingNames -contains $name) {
                    $snapshot[$name] = [ordered]@{
                        Exists = $true
                        Kind = $registry.GetValueKind($name).ToString()
                        Value = $registry.GetValue($name)
                    }
                } else {
                    $snapshot[$name] = [ordered]@{ Exists = $false }
                }
            }
            $snapshot.ProxyProcessId = $ProcessId
            $snapshot.ProxyExecutablePath = $ExecutablePath

            $parent = Split-Path -Parent $StatePath
            if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            [System.IO.File]::WriteAllText($StatePath, ($snapshot | ConvertTo-Json -Depth 4 -Compress), [System.Text.UTF8Encoding]::new($false))

            $registry.SetValue("ProxyEnable", 1, [Microsoft.Win32.RegistryValueKind]::DWord)
            $registry.SetValue("ProxyServer", "127.0.0.1:$Port", [Microsoft.Win32.RegistryValueKind]::String)
            $registry.SetValue("ProxyOverride", "<local>;localhost;127.0.0.1", [Microsoft.Win32.RegistryValueKind]::String)
            $registry.DeleteValue("AutoConfigURL", $false)
            $registry.SetValue("AutoDetect", 0, [Microsoft.Win32.RegistryValueKind]::DWord)
            $registry.Flush()
        } finally {
            $registry.Close()
        }
        Update-WinInet
    }

    "RestoreProxy" {
        if (-not $StatePath -or -not (Test-Path -LiteralPath $StatePath -PathType Leaf)) { break }
        $snapshot = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
        $registry = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($settingsSubKey, $true)
        if (-not $registry) { throw "Could not open the current user's Internet Settings." }
        try {
            foreach ($name in $proxyNames) {
                $entry = $snapshot.$name
                if ($entry -and $entry.Exists) {
                    $kind = [System.Enum]::Parse([Microsoft.Win32.RegistryValueKind], [string]$entry.Kind)
                    $value = $entry.Value
                    if ($kind -eq [Microsoft.Win32.RegistryValueKind]::DWord) { $value = [int]$value }
                    if ($kind -eq [Microsoft.Win32.RegistryValueKind]::QWord) { $value = [long]$value }
                    $registry.SetValue($name, $value, $kind)
                } else {
                    $registry.DeleteValue($name, $false)
                }
            }
            $registry.Flush()
        } finally {
            $registry.Close()
        }
        Remove-Item -LiteralPath $StatePath -Force
        Update-WinInet
    }

    "RemoveCertificate" {
        $certificate = Get-LocalMitmCertificate
        if (-not $StatePath) { throw "A certificate ownership marker path is required." }
        $markerPath = "$($StatePath).cert-added"
        if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { break }
        $ownedThumbprint = (Get-Content -LiteralPath $markerPath -Raw).Trim()
        if ($ownedThumbprint -ne $certificate.Thumbprint) { throw "The local CA ownership marker did not match this certificate." }
        $store = [System.Security.Cryptography.X509Certificates.X509Store]::new("Root", "CurrentUser")
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        try {
            $matching = $store.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }
            foreach ($item in $matching) { $store.Remove($item) }
        } finally {
            $store.Close()
        }
        Remove-Item -LiteralPath $markerPath -Force
    }

    "StopProxy" {
        if ($ProcessId -gt 0 -and $ExecutablePath) {
            $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
            if ($process) {
                if ($process.ProcessName -ne "mitmdump") {
                    throw "Saved proxy PID $ProcessId now belongs to '$($process.ProcessName)', not mitmdump; it was left running."
                }
                try {
                    $actualPath = [System.IO.Path]::GetFullPath($process.Path)
                    $expectedPath = [System.IO.Path]::GetFullPath($ExecutablePath)
                } catch {
                    throw "Could not verify the executable path for saved proxy PID $ProcessId."
                }
                if ($actualPath -ine $expectedPath) {
                    throw "Saved proxy PID $ProcessId points to a different executable; it was left running."
                }

                Stop-ProcessTree $ProcessId
                for ($attempt = 0; $attempt -lt 20; $attempt++) {
                    if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { break }
                    Start-Sleep -Milliseconds 100
                }
                if (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) {
                    throw "Saved proxy PID $ProcessId did not stop."
                }
                Write-Output "Stopped the launcher-owned mitmdump process $ProcessId."
            }
        }
    }
    "StopStaleProxies" {
        if (-not $ExecutablePath) { throw "The bundled mitmdump path is required." }
        $expectedPath = [System.IO.Path]::GetFullPath($ExecutablePath)
        $stopped = 0
        $candidates = Get-CimInstance Win32_Process -Filter "Name = 'mitmdump.exe'" -ErrorAction SilentlyContinue
        foreach ($candidate in $candidates) {
            if (-not $candidate.ExecutablePath) { continue }
            if ([System.IO.Path]::GetFullPath($candidate.ExecutablePath) -ine $expectedPath) { continue }
            Stop-Process -Id $candidate.ProcessId -Force -ErrorAction SilentlyContinue
            $stopped++
        }
        if ($stopped -gt 0) { Write-Output "Stopped $stopped leftover launcher-owned mitmdump process(es)." }
    }
}
