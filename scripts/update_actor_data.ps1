<#
一次完成角色資料更新：
  1. 依 cal_power/config.json 批次抓取各帳號的角色（會清空 actors.jsonl，舊檔備份成 .bak）
  2. 解析成網站用的 JSON，並把角色變動記錄到首頁「最近更新」
  3. 從遊戲 media server 補齊缺少的圖片，轉成 WebP 並更新圖片索引
  4. commit 角色資料與圖片（不會 push）
任何一步失敗就停止，不會 commit；修正後加上 -SkipFetch 即可從第 2 步接續。

  -SkipFetch  不重抓，直接使用現有的 cal_power/actors.jsonl
  -DryRun     只列出角色變動與缺少的圖片，不寫網站資料、不 commit（仍會重抓，可搭配 -SkipFetch）
  -NoCommit   更新檔案但不 commit，檢查後再執行 commit_game_data.ps1 -ActorsOnly
#>
[CmdletBinding()]
param(
    [switch]$SkipFetch,
    [switch]$DryRun,
    [switch]$NoCommit
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$actorDir = Join-Path $projectRoot "cal_power"
$venvPython = Join-Path $projectRoot ".venv\Scripts\python.exe"
$python = if (Test-Path $venvPython) {
    $venvPython
} else {
    (Get-Command python -ErrorAction Stop).Source
}
$env:PYTHONIOENCODING = "utf-8"

function Invoke-PythonStep {
    param([string]$Name, [string[]]$Arguments)
    Write-Host ""
    Write-Host "▶ $Name"
    & $python @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Name 失敗（結束碼 $LASTEXITCODE），沒有 commit。"
    }
}

$dryRunArgs = @()
if ($DryRun) { $dryRunArgs += "--dry-run" }

# get_actors.py 會把 actors.jsonl 寫在目前目錄
Push-Location $actorDir
try {
    if (-not $SkipFetch) {
        Invoke-PythonStep "抓取角色資料" @("run_all_get_actors.py", "--config", "config.json")
    }
    Invoke-PythonStep "解析角色資料" (@("resolve_actors.py") + $dryRunArgs)
    Invoke-PythonStep "補齊圖片" (@((Join-Path $PSScriptRoot "download_images.py")) + $dryRunArgs)
} finally {
    Pop-Location
}

if ($DryRun) {
    Write-Host "`nDryRun 模式：沒有寫入網站資料，也沒有 commit。"
    exit 0
}
if ($NoCommit) {
    Write-Host "`n已更新檔案但未 commit；確認後執行 .\scripts\commit_game_data.ps1 -ActorsOnly"
    exit 0
}

Write-Host "`n▶ 提交角色資料"
& (Join-Path $PSScriptRoot "commit_game_data.ps1") -ActorsOnly
exit $LASTEXITCODE
