$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent

$fail = 0
function Check {
    param([string]$What, [bool]$Ok, [string]$Hint = '')
    if ($Ok) { Write-Host "  [通过] $What" -ForegroundColor Green }
    else {
        Write-Host "  [失败] $What" -ForegroundColor Red
        if ($Hint) { Write-Host "         $Hint" -ForegroundColor DarkGray }
        Write-Host "::error::$What $(if ($Hint) { $Hint })"
        $script:fail++
    }
}

$statusesPath = Join-Path (Join-Path $repoRoot 'schemas') 'statuses.json'
$resultSchemaPath = Join-Path (Join-Path $repoRoot 'schemas') 'result-v2.schema.json'
$mapSchemaPath = Join-Path (Join-Path $repoRoot 'schemas') 'map-v2.schema.json'
$contractPath = Join-Path (Join-Path $repoRoot 'docs') 'contract.md'

Write-Host ''
Write-Host ' 契约冻结检查（状态枚举、schema 与脚本字面量）' -ForegroundColor White

foreach ($path in @($statusesPath, $resultSchemaPath, $mapSchemaPath, $contractPath)) {
    Check "$([IO.Path]::GetFileName($path)) 存在" ([IO.File]::Exists($path))
}
if (-not [IO.File]::Exists($statusesPath) -or -not [IO.File]::Exists($resultSchemaPath) -or -not [IO.File]::Exists($mapSchemaPath)) {
    Write-Host "  有 $fail 项失败" -ForegroundColor Red
    exit 1
}

$statusDoc = [IO.File]::ReadAllText($statusesPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$resultSchema = [IO.File]::ReadAllText($resultSchemaPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$mapSchema = [IO.File]::ReadAllText($mapSchemaPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$contract = [IO.File]::ReadAllText($contractPath, [Text.Encoding]::UTF8)

$statusNames = @($statusDoc.statuses.PSObject.Properties.Name | Sort-Object)
$schemaEnum = @($resultSchema.'$defs'.status.enum | Sort-Object)
$diff = @(Compare-Object $statusNames $schemaEnum)
Check 'statuses.json 与 result schema 的状态枚举一致' ($diff.Count -eq 0) (($diff | ForEach-Object { "$($_.InputObject)" }) -join ', ')
Check "状态枚举非空（$($statusNames.Count) 项）" ($statusNames.Count -gt 0)

$literals = New-Object System.Collections.Generic.List[string]
foreach ($file in @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'scripts') -Filter '*.ps1' -File)) {
    $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
    foreach ($match in [regex]::Matches($text, '(?:New-MapResult|Throw-MapError)\s+[''"]([a-z_]+)[''"]')) {
        $literals.Add($match.Groups[1].Value)
    }
}
$literalNames = @($literals | Sort-Object -Unique)
$unknown = @($literalNames | Where-Object { $statusNames -notcontains $_ })
Check '脚本中的状态字面量都在 statuses.json 中' ($unknown.Count -eq 0) ($unknown -join ', ')

$notInDoc = @($statusNames | Where-Object { -not $contract.Contains(([string][char]96) + $_ + ([string][char]96)) })
Check '契约文档列出每个状态' ($notInDoc.Count -eq 0) ($notInDoc -join ', ')

Check 'result schema 声明 JSON Schema 2020-12' ($resultSchema.'$schema' -eq 'https://json-schema.org/draft/2020-12/schema')
Check 'result schema 的 schemaVersion 固定为 2' ($resultSchema.properties.schemaVersion.const -eq 2)
Check 'result schema 支持 doctor bundle' ($resultSchema.properties.bundle.type -eq 'object')
Check 'map schema 的 schemaVersion 固定为 2' ($mapSchema.properties.schemaVersion.const -eq 2)
Check 'statuses.json 的 schemaVersion 为 2' ($statusDoc.schemaVersion -eq 2)

$version = ([IO.File]::ReadAllText((Join-Path $repoRoot 'VERSION'), [Text.Encoding]::UTF8)).Trim()
$package = [IO.File]::ReadAllText((Join-Path (Join-Path $repoRoot 'mcp') 'package.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
Check "VERSION 已进入 2.x（当前：$version）" ($version -match '^2\.\d+\.\d+$')
Check 'mcp/package.json 与 VERSION 一致' ($package.version -eq $version) "package：$($package.version)"
# 根 package.json 是 npx / npm i -g 的入口：版本与两个 bin 必须指向真实文件。
$rootPackagePath = Join-Path $repoRoot 'package.json'
Check '根目录 package.json 存在' ([IO.File]::Exists($rootPackagePath))
if ([IO.File]::Exists($rootPackagePath)) {
    $rootPackage = [IO.File]::ReadAllText($rootPackagePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    Check '根 package.json 与 VERSION 一致' ($rootPackage.version -eq $version) "package：$($rootPackage.version)"
    foreach ($binName in @('toolkit-map', 'toolkit-map-mcp')) {
        $relative = [string]$rootPackage.bin.$binName
        Check "根 package.json 声明 $binName 入口" ([bool]$relative)
        if ($relative) {
            $target = Join-Path $repoRoot ($relative -replace '^\./', '')
            Check "$binName 入口文件存在" ([IO.File]::Exists($target)) $relative
        }
    }
}
# Claude Code 插件清单：version 决定插件更新，必须跟 VERSION 走；MCP 入口必须用
# ${CLAUDE_PLUGIN_ROOT} 引用仓库内的 server.mjs，不能写死本机路径。
$pluginDir = Join-Path $repoRoot '.claude-plugin'
$plugin = [IO.File]::ReadAllText((Join-Path $pluginDir 'plugin.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$marketplace = [IO.File]::ReadAllText((Join-Path $pluginDir 'marketplace.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
Check '.claude-plugin/plugin.json 与 VERSION 一致' ($plugin.version -eq $version) "plugin：$($plugin.version)"
Check '插件名与 SKILL.md 的 name 一致（toolkit-map）' ($plugin.name -eq 'toolkit-map')
Check '插件技能指向仓库根目录的 SKILL.md' (@($plugin.skills) -contains '.')
$pluginServer = $plugin.mcpServers.'toolkit-map'
Check '插件 MCP 入口用 ${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs' ($pluginServer -and @($pluginServer.args) -contains '${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs')
Check '本地插件目录只列出仓库根目录这一个插件' (@($marketplace.plugins).Count -eq 1 -and $marketplace.plugins[0].source -eq '.' -and $marketplace.plugins[0].name -eq $plugin.name)

$required = @($resultSchema.required)
foreach ($field in @('schemaVersion', 'action', 'ok', 'status')) {
    Check "result schema 要求 $field" ($required -contains $field)
}

Write-Host ''
if ($fail -eq 0) {
    Write-Host ' 全部通过' -ForegroundColor Green
    Write-Host ''
    exit 0
} else {
    Write-Host " 有 $fail 项失败" -ForegroundColor Red
    Write-Host ''
    exit 1
}
