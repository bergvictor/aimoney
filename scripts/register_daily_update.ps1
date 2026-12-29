[CmdletBinding()]
param(
    [string]$Python,
    [string]$Config = "C:/coding-projects/_runtime/aimoney-feed/config.json",
    [switch]$Remove,
    [switch]$Print
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$TaskPath = "\AIMoney\"
$TaskName = "DailyUpdate"
$FullTaskName = "\AIMoney\DailyUpdate"

if ($Remove) {
    $existing = Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-Output "Task $FullTaskName is not registered."
        exit 0
    }
    Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false
    Write-Output "Removed task $FullTaskName."
    exit 0
}

if ([string]::IsNullOrWhiteSpace($Python)) {
    throw "Parameter -Python is required and must point to pythonw.exe."
}
if (-not (Test-Path -LiteralPath $Python -PathType Leaf)) {
    throw "Python executable not found: $Python"
}
$ResolvedPython = (Resolve-Path -LiteralPath $Python).Path
if ([System.IO.Path]::GetFileName($ResolvedPython).ToLowerInvariant() -ne "pythonw.exe") {
    throw "Parameter -Python must point to pythonw.exe so no console window opens."
}

$ScriptDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent $ScriptDir
$DailyScript = Join-Path $ScriptDir "daily_update.py"
if (-not (Test-Path -LiteralPath $DailyScript -PathType Leaf)) {
    throw "Daily update script not found: $DailyScript"
}

$Arguments = "`"$DailyScript`" --config `"$Config`""
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

if ($Print) {
    Write-Output "Task: $FullTaskName"
    Write-Output "User: $CurrentUser (Limited rights)"
    Write-Output "Execute: $ResolvedPython"
    Write-Output "Arguments: $Arguments"
    Write-Output "WorkingDirectory: $RepoRoot"
    Write-Output "Schedule: Daily at 07:40 and 15:40"
    Write-Output "Settings: StartWhenAvailable, AllowStartIfOnBatteries, DontStopIfGoingOnBatteries, ExecutionTimeLimit=PT10M, MultipleInstances=IgnoreNew"
    exit 0
}

$Action = New-ScheduledTaskAction -Execute $ResolvedPython -Argument $Arguments -WorkingDirectory $RepoRoot
$Triggers = @(
    New-ScheduledTaskTrigger -Daily -At "07:40"
    New-ScheduledTaskTrigger -Daily -At "15:40"
)
$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -MultipleInstances IgnoreNew
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
    -TaskPath $TaskPath `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Triggers `
    -Settings $Settings `
    -Principal $Principal `
    -Description "Run AIMoney daily update without a console window." `
    -Force | Out-Null

Write-Output "Registered task $FullTaskName."
