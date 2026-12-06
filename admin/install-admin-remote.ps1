# One-time setup for the iPhone remote's admin features (asks for admin once via UAC).
# 1. VSCodeRemote-InputAgent: elevated input helper started at every logon, so taps and
#    keys from the iPhone also reach admin windows (Windows blocks them otherwise).
# 2. VSCodeRemote-PressNo: on-demand task that presses "No" on AhnLab dialogs.
# Scripts are copied to Program Files so only admins can change what runs elevated.
param([string]$SourceDir = $PSScriptRoot)

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    # Stage to an ASCII-only temp folder so ShellExecute("runas") never mangles Korean paths
    $stage = Join-Path $env:TEMP "vscode-remote-setup"
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    Copy-Item -Path $PSCommandPath -Destination (Join-Path $stage "install-admin-remote.ps1") -Force
    Copy-Item -Path (Join-Path $SourceDir "pc-control.ps1") -Destination (Join-Path $stage "pc-control.ps1") -Force
    Copy-Item -Path (Join-Path $SourceDir "press-no-admin.ps1") -Destination (Join-Path $stage "press-no-admin.ps1") -Force
    Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @(
        "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", "`"$(Join-Path $stage 'install-admin-remote.ps1')`"",
        "-SourceDir", "`"$stage`"")
    exit
}

$dir = Join-Path $env:ProgramFiles "VSCodeRemote"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$agentPs1 = Join-Path $dir "pc-agent.ps1"
$pressNoPs1 = Join-Path $dir "press-no.ps1"
Copy-Item -Path (Join-Path $SourceDir "pc-control.ps1") -Destination $agentPs1 -Force
Copy-Item -Path (Join-Path $SourceDir "press-no-admin.ps1") -Destination $pressNoPs1 -Force

$user = "$env:USERDOMAIN\$env:USERNAME"
# Interactive logon: tasks must run in my desktop session to reach my windows
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest

$agentAction = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$agentPs1`" -Cmd agent"
$agentSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$agentTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
Register-ScheduledTask -TaskName "VSCodeRemote-InputAgent" -Action $agentAction -Principal $principal `
    -Settings $agentSettings -Trigger $agentTrigger -Force | Out-Null

$noAction = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$pressNoPs1`""
$noSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "VSCodeRemote-PressNo" -Action $noAction -Principal $principal `
    -Settings $noSettings -Force | Out-Null

# Restart the helper so it runs the script just copied
Stop-ScheduledTask -TaskName "VSCodeRemote-InputAgent" -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*pc-agent.ps1*-Cmd agent*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName "VSCodeRemote-InputAgent"

Write-Host "VSCodeRemote-InputAgent and VSCodeRemote-PressNo registered in $dir"
Start-Sleep -Seconds 2
