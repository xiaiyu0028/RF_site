<#
註冊每週日 21:00 的卡池更新排程：抓取卡池 → commit → push。
以目前使用者登入時執行（鎖定螢幕也算登入），不需要輸入 Windows 密碼。
加上 -DryRun 則註冊成只驗證、不寫檔的版本，用來測試排程環境。
#>
[CmdletBinding()]
param(
    [string]$TaskName = "RF_site_pools_update",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$runnerScript = Join-Path $PSScriptRoot "scheduled_update.ps1"
if (-not (Test-Path $runnerScript)) {
    throw "找不到排程腳本：$runnerScript"
}

$arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runnerScript`" -PoolsOnly"
if ($DryRun) { $arguments += " -DryRun" }

$task = @{
    TaskName = $TaskName
    Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments -WorkingDirectory $projectRoot
    Trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At "21:00"
    Principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
    Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Description = "每週日更新 RF 攻略網站的 PU 卡池，完成後自動 commit 並 push。"
    Force = $true
}
Register-ScheduledTask @task | Out-Null
Write-Host "已建立排程：$TaskName（每週日 21:00）。"
