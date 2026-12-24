<#
提交本機更新好的資料，只 commit 下列檔案，不會帶到其他修改，也不會 push：
  預設         國策 / 城鎮 / 卡池 + 角色資料 + 圖片
  -ActorsOnly  只提交角色資料 + 圖片（update_actor_data.ps1 用）
  -GameOnly    只提交國策 / 城鎮 / 卡池 + 圖片（排程用，避免把還沒檢查的角色資料自動推上線）
  -PoolsOnly   只提交卡池 + 圖片（排程用）
圖片包含索引 image_index.json；只會提交新增或更新的 .webp，刪除的圖片要自己 commit。
#>
[CmdletBinding(DefaultParameterSetName = "All")]
param(
    [string]$MessagePrefix,
    [Parameter(ParameterSetName = "Actors")]
    [switch]$ActorsOnly,
    [Parameter(ParameterSetName = "Game")]
    [switch]$GameOnly,
    [Parameter(ParameterSetName = "Pools")]
    [switch]$PoolsOnly
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$changelogFile = "return_data_example/changelog.json"
$gameFiles = @(
    "return_data_example/nation.json",
    "return_data_example/cities.json",
    "return_data_example/city_sites.json",
    "return_data_example/gacha_pools.json",
    "return_data_example/update_metadata.json"
)
$actorFiles = @(
    "cal_power/parsed_actors.json",
    "cal_power/parsed_actors_skill.json",
    "cal_power/unique_actors.json",
    "cal_power/visit_plots.json"
)

switch ($PSCmdlet.ParameterSetName) {
    "Actors" {
        $dataFiles = $actorFiles + $changelogFile
        $defaultPrefix = "chore(data): update actor data"
    }
    "Game" {
        $dataFiles = $gameFiles + $changelogFile
        $defaultPrefix = "chore(data): update game data"
    }
    "Pools" {
        $dataFiles = @("return_data_example/gacha_pools.json")
        $defaultPrefix = "chore(data): update gacha pools"
    }
    default {
        $dataFiles = $gameFiles + $actorFiles + $changelogFile
        $defaultPrefix = "chore(data): update game data"
    }
}
$dataFiles += "cal_power/image_index.json"
if (-not $MessagePrefix) {
    $MessagePrefix = $defaultPrefix
}

Push-Location $projectRoot
try {
    git add -- @dataFiles
    if ($LASTEXITCODE -ne 0) {
        throw "無法暫存遊戲資料。"
    }

    git add --ignore-removal -- ":(glob)passionfruit/images/**/*.webp"
    if ($LASTEXITCODE -ne 0) {
        throw "無法暫存圖片。"
    }
    $images = @(git -c core.quotepath=off diff --cached --name-only --diff-filter=AM -- ":(glob)passionfruit/images/**/*.webp")
    if ($LASTEXITCODE -ne 0) {
        throw "無法列出已暫存的圖片。"
    }
    $dataFiles += $images

    git diff --cached --quiet -- @dataFiles
    if ($LASTEXITCODE -eq 0) {
        Write-Host "沒有可提交的遊戲資料變更。"
        exit 0
    }
    if ($LASTEXITCODE -ne 1) {
        throw "無法檢查已暫存的遊戲資料。"
    }

    $today = Get-Date -Format "yyyy-MM-dd"
    git commit -m "$MessagePrefix ($today)" -- @dataFiles
    if ($LASTEXITCODE -ne 0) {
        throw "Git commit 失敗。"
    }
} finally {
    Pop-Location
}
