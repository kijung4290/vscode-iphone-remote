param([switch]$ForceRestart)
# iPhone remote auto start (Tailscale only).
# The remote server listens on 127.0.0.1:7788 and is shared ONLY to devices in my tailnet
# via "tailscale serve". Never use "tailscale funnel" here: funnel exposes it to the whole internet.
$ErrorActionPreference = "SilentlyContinue"
$RemoteDir = "$env:LOCALAPPDATA\vscode-remote"
$CodeExe = "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe"
$StandaloneJs = "$RemoteDir\standalone-server.js"
$StateFile = "$RemoteDir\state.json"
$TailscaleExe = "C:\Program Files\Tailscale\tailscale.exe"
$Port = 7788

New-Item -ItemType Directory -Force -Path $RemoteDir | Out-Null
Start-Transcript -Path "$RemoteDir\auto-start.log" -Force | Out-Null

# 0. The old public tunnel (cloudflared + ntfy) is retired
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Read only the two fields we need with regex. Full JSON parsing breaks when the Korean
# account display name is garbled by the hidden console's code page (it eats a quote).
function Get-TsStatus {
    $raw = & $TailscaleExe status --json 2>$null | Out-String
    if (-not $raw) { return $null }
    $state = if ($raw -match '"BackendState":\s*"([^"]+)"') { $Matches[1] } else { "" }
    $dns = if ($raw -match '"DNSName":\s*"([^"]+)"') { $Matches[1] } else { "" }
    return [pscustomobject]@{ BackendState = $state; Self = [pscustomobject]@{ DNSName = $dns } }
}

function Test-PortListening {
    return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

# 1. Wait up to 60s for Tailscale to be logged in and running after boot
$ts = $null
for ($n = 0; $n -lt 60; $n++) {
    $ts = Get-TsStatus
    if ($ts -and $ts.BackendState -eq "Running") { break }
    Start-Sleep -Seconds 1
}

# 2. Launch VS Code if it is not running (its extension serves the remote with terminal features)
$codeProc = Get-Process Code -ErrorAction SilentlyContinue
if (-not $codeProc -and (Test-Path $CodeExe)) {
    Start-Process -FilePath $CodeExe
}

# 3. Give the VS Code extension up to 60s to bind the port (boot can be slow), then fall back to the standalone server
for ($i = 0; $i -lt 60; $i++) {
    if (Test-PortListening) { break }
    Start-Sleep -Seconds 1
}
if (-not (Test-PortListening) -and (Test-Path $CodeExe) -and (Test-Path $StandaloneJs)) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $CodeExe
    $psi.Arguments = "`"$StandaloneJs`""
    $psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    [System.Diagnostics.Process]::Start($psi) | Out-Null
    Start-Sleep -Seconds 1
}

# 4. Share the port to my tailnet only (HTTPS on 443 -> http://127.0.0.1:7788)
if ($ts -and $ts.BackendState -eq "Running") {
    $job = Start-Job -ScriptBlock { param($exe, $p) & $exe serve --bg $p 2>&1 | Out-String } -ArgumentList $TailscaleExe, $Port
    if (-not (Wait-Job $job -Timeout 20)) { Stop-Job $job }
    Receive-Job $job | Out-File "$RemoteDir\tailscale-serve.log" -Encoding utf8
    Remove-Job $job -Force

    $dns = "$($ts.Self.DNSName)".TrimEnd('.')
    if ($dns) {
        $state = @{ padUrl = "https://$dns"; updatedAt = (Get-Date).ToString("o") } | ConvertTo-Json
        [IO.File]::WriteAllText($StateFile, $state, (New-Object System.Text.UTF8Encoding $false))
    }
}

Stop-Transcript | Out-Null
