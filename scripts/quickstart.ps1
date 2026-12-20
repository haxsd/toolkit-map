# 退出码：0 完成；1 项目接入失败；2 项目接入完成但 MCP 配置未完成（部分成功）。
[CmdletBinding()]
param(
    [string]$Project = (Get-Location).Path,
    [string]$RulesFile = '',
    [switch]$Mcp,
    [ValidateSet('cursor', 'claude', 'codex', 'antigravity', 'both', 'all')]
    [string]$McpClient = 'cursor',
    [switch]$WriteMcp,
    [switch]$NoWindowLauncher,
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
$mapPath = Join-Path $repoRoot 'scripts\map.ps1'
$serverPath = Join-Path $repoRoot 'mcp\server.mjs'
$launcherBuildPath = Join-Path $repoRoot 'scripts\build-mcp-launcher.ps1'
$powerShell = (Get-Process -Id $PID).Path
# Reuse the map's version and shim checks when a verified launcher resolves to
# a different, independently verified Node executable.
. (Join-Path $PSScriptRoot 'toolkit-common.ps1')

if (-not (Test-Path -LiteralPath $Project -PathType Container)) {
    throw "项目目录不存在：$Project"
}
if (-not (Test-Path -LiteralPath $mapPath)) {
    throw "找不到地图脚本：$mapPath"
}
if ($WriteMcp -and -not $Mcp) {
    throw '-WriteMcp 必须与 -Mcp 一起使用。'
}
$Project = [IO.Path]::GetFullPath($Project)
$script:McpFailure = ''

function Set-McpFailure {
    param([string]$Message)
    $script:McpFailure = $Message
    Write-Host "  MCP 未完成：$Message" -ForegroundColor Yellow
}

# setup 返回的地图是本次接入的权威目标；缺失或不合法时不能猜，直接算 MCP 部分失败。
function Get-SetupMapFile {
    param([object]$Setup)
    if ($null -eq $Setup) { throw 'setup 没有返回地图信息。' }
    $value = "$($Setup.mapFile)"
    if (-not $value) { throw 'setup 没有返回地图路径。' }
    if (-not [IO.Path]::IsPathRooted($value)) { throw "setup 返回的地图路径不是绝对路径：$value" }
    $full = [IO.Path]::GetFullPath($value)
    if (-not [IO.File]::Exists($full)) { throw "setup 返回的地图文件不存在：$full" }
    return $full
}

function ConvertTo-TomlString {
    param([string]$Value)
    return '"' + ($Value.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n')) + '"'
}

function Invoke-Map {
    param([string[]]$Arguments)
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        # 地图的告警走 stderr；JSON 结果只在 stdout，分开收集避免污染解析。
        $output = & $powerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $mapPath @Arguments -Json 2>$null
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousEap
    }
    $text = $output | Out-String
    try {
        $parsed = $text | ConvertFrom-Json
    } catch {
        throw "地图动作返回的不是合法 JSON：$($Arguments -join ' ')"
    }
    if ($null -eq $parsed -or $parsed -is [array] -or -not ($parsed -is [pscustomobject])) {
        throw "地图动作的 JSON 根节点不是对象：$($Arguments -join ' ')"
    }
    if ($exitCode -ne 0 -or -not $parsed.ok) {
        $detail = if ($parsed.message) { $parsed.message } else { $parsed.status }
        throw "地图动作失败：$($Arguments -join ' ')（$detail）"
    }
    if ($parsed.summaryWarning) { Write-Host "  提醒：$($parsed.summaryWarning)" -ForegroundColor Yellow }
    return $parsed
}

function Invoke-NodeCommand {
    param([string]$NodePath, [string[]]$Arguments, [string]$Label, [string]$MapFile = '')
    $stderrFile = [IO.Path]::GetTempFileName()
    $previousEap = $ErrorActionPreference
    $previousMap = $env:TOOLKIT_MAP
    $previousMapFile = $env:TOOLKIT_MAP_FILE
    $ErrorActionPreference = 'Continue'
    try {
        if ($MapFile) {
            # 只把 setup 实际用的地图交给子进程，覆盖继承来的 TOOLKIT_MAP_FILE / TOOLKIT_MAP。
            # 本进程环境在 finally 里恢复原值，不把固定值泄漏给后续调用或调用方。
            $env:TOOLKIT_MAP = $MapFile
            $env:TOOLKIT_MAP_FILE = $MapFile
        }
        $output = & $NodePath @Arguments 2> $stderrFile | Out-String
        $exitCode = $LASTEXITCODE
        $stderr = ''
        if ([IO.File]::Exists($stderrFile)) {
            $stderr = ([IO.File]::ReadAllText($stderrFile, [Text.Encoding]::UTF8)).Trim()
        }
        return [pscustomobject]@{
            ExitCode = $exitCode
            Output   = $output.Trim()
            Stderr   = $stderr
            Label    = $Label
        }
    } finally {
        $ErrorActionPreference = $previousEap
        if ($null -eq $previousMap) { Remove-Item Env:\TOOLKIT_MAP -ErrorAction SilentlyContinue }
        else { $env:TOOLKIT_MAP = $previousMap }
        if ($null -eq $previousMapFile) { Remove-Item Env:\TOOLKIT_MAP_FILE -ErrorAction SilentlyContinue }
        else { $env:TOOLKIT_MAP_FILE = $previousMapFile }
        Remove-Item -LiteralPath $stderrFile -Force -ErrorAction SilentlyContinue
    }
}

function Read-McpConfig {
    param([string]$Path)
    if (-not [IO.File]::Exists($Path)) { return $null }
    $text = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    if ([string]::IsNullOrWhiteSpace($text)) { return [pscustomobject]@{} }
    try {
        $config = $text | ConvertFrom-Json
    } catch {
        throw "已有 MCP 配置不是合法 JSON，未写入：$Path"
    }
    if ($null -eq $config -or $config -is [array] -or -not ($config -is [pscustomobject])) {
        throw "已有 MCP 配置的根节点不是对象，未写入：$Path"
    }
    if ($config.PSObject.Properties['mcpServers']) {
        $servers = $config.mcpServers
        if ($null -eq $servers -or -not ($servers -is [pscustomobject])) {
            throw "已有 MCP 配置的 mcpServers 不是对象，未写入：$Path"
        }
        if ($servers.PSObject.Properties['toolkit-map']) {
            $entry = $servers.'toolkit-map'
            if ($null -eq $entry -or -not ($entry -is [pscustomobject])) {
                throw "已有 toolkit-map 条目不是对象，未写入：$Path"
            }
        }
    }
    return $config
}

function Write-McpConfig {
    param([string]$Path, [object]$Existing, [object]$Entry)
    $directory = Split-Path $Path -Parent
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
        New-Item -ItemType Directory -Force -Path $directory | Out-Null
    }

    $backup = ''
    if ([IO.File]::Exists($Path)) {
        $backup = "$Path.toolkit-map-" + (Get-Date).ToString('yyyyMMdd-HHmmss-fff') + '.bak'
        Copy-Item -LiteralPath $Path -Destination $backup -Force
    }

    $config = if ($Existing) { $Existing } else { [pscustomobject]@{} }
    if (-not $config.PSObject.Properties['mcpServers']) {
        $config | Add-Member -MemberType NoteProperty -Name mcpServers -Value ([pscustomobject]@{}) -Force
    } elseif ($null -eq $config.mcpServers -or -not ($config.mcpServers -is [pscustomobject])) {
        throw "已有 MCP 配置的 mcpServers 不是对象，未写入：$Path"
    }
    $config.mcpServers | Add-Member -MemberType NoteProperty -Name 'toolkit-map' -Value $Entry -Force

    $json = $config | ConvertTo-Json -Depth 20
    $temp = Join-Path $directory ('.' + [IO.Path]::GetFileName($Path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $json + "`n", (New-Object Text.UTF8Encoding($false)))
        # 同目录内的原子替换：Move-Item -Force 在目标存在时可能先删后建，
        # 中途失败会让用户丢失原有 MCP 配置；File.Replace 是单步原子操作。
        if ([IO.File]::Exists($Path)) {
            [IO.File]::Replace($temp, $Path, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($temp, $Path)
        }
    } finally {
        if ([IO.File]::Exists($temp)) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
    return [pscustomobject]@{ path = $Path; backup = $backup }
}

function Write-CodexMcpConfig {
    param([string]$Path, [object]$Entry)
    $directory = Split-Path $Path -Parent
    if ($directory -and -not (Test-Path -LiteralPath $directory -PathType Container)) {
        New-Item -ItemType Directory -Force -Path $directory | Out-Null
    }

    $block = New-Object System.Collections.Generic.List[string]
    $block.Add('[mcp_servers.toolkit-map]')
    $block.Add('command = ' + (ConvertTo-TomlString "$($Entry.command)"))
    $block.Add('args = [' + ((@($Entry.args) | ForEach-Object { ConvertTo-TomlString "$_" }) -join ', ') + ']')
    if ($Entry.env) {
        $pairs = @()
        foreach ($property in $Entry.env.PSObject.Properties) {
            $pairs += ((ConvertTo-TomlString $property.Name) + ' = ' + (ConvertTo-TomlString "$($property.Value)"))
        }
        if ($pairs.Count) { $block.Add('env = { ' + ($pairs -join ', ') + ' }') }
    }

    $backup = ''
    $existing = ''
    if ([IO.File]::Exists($Path)) {
        $backup = "$Path.toolkit-map-" + (Get-Date).ToString('yyyyMMdd-HHmmss-fff') + '.bak'
        Copy-Item -LiteralPath $Path -Destination $backup -Force
        $existing = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    }
    $newline = if ($existing -match "`r`n") { "`r`n" } else { "`n" }
    $section = ($block -join $newline)

    # Codex 的 config.toml 是用户级共享文件：只替换 [mcp_servers.toolkit-map] 这一节，
    # 其余节与注释原样保留。重复追加同名 TOML 表会让 Codex 直接解析失败，幂等是硬要求。
    #
    # 整个 toolkit-map 命名空间归我们管理：`[mcp_servers.toolkit-map]`、
    # `[mcp_servers."toolkit-map"]` 以及 `[mcp_servers.toolkit-map.env]` 这类子表一并替换。
    # 若保留旧子表，它会与新写的内联 `env = { ... }` 撞成"重复键"，TOML 直接报错。
    $header = '^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:toolkit-map|"toolkit-map"|''toolkit-map'')(?:[ \t]*\.[^\[\]]*)?[ \t]*\](?:[ \t]*#.*)?$'
    $anyHeader = '^[ \t]*\['
    $lines = @($existing -split "`r?`n")
    $kept = New-Object System.Collections.Generic.List[string]
    $insertAt = -1
    $skipping = $false
    foreach ($line in $lines) {
        if ($line -match $header) {
            if ($insertAt -lt 0) { $insertAt = $kept.Count }
            $skipping = $true
            continue
        }
        if ($skipping) {
            # 子表/段内内容一直算这一段，直到遇到下一个不属于 toolkit-map 的表头。
            if ($line -match $anyHeader) { $skipping = $false }
            else { continue }
        }
        $kept.Add($line)
    }

    if ($insertAt -ge 0) {
        # 清掉段前后多出来的空行，避免反复执行把空行越堆越多。
        while ($insertAt -lt $kept.Count -and -not $kept[$insertAt].Trim()) { $kept.RemoveAt($insertAt) }
        while ($insertAt -gt 0 -and -not $kept[$insertAt - 1].Trim()) { $kept.RemoveAt($insertAt - 1); $insertAt-- }
        $kept.Insert($insertAt, $section)
        $next = (($kept -join $newline).TrimEnd("`r", "`n")) + $newline
    } else {
        $trimmed = $existing.TrimEnd("`r", "`n")
        $next = if ($trimmed) { $trimmed + $newline + $newline + $section + $newline } else { $section + $newline }
    }

    $temp = Join-Path $directory ('.' + [IO.Path]::GetFileName($Path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $next, (New-Object Text.UTF8Encoding($false)))
        # 同目录原子替换：目标存在时用 File.Replace，避免"先删后建"的中断窗口丢配置。
        if ([IO.File]::Exists($Path)) {
            [IO.File]::Replace($temp, $Path, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($temp, $Path)
        }
    } finally {
        if ([IO.File]::Exists($temp)) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
    return [pscustomobject]@{ path = $Path; backup = $backup }
}

function Test-VerifiedNodePath {
    param([string]$CandidateFull, [string]$NodePath, [object[]]$NodeCandidates = @())
    $nodeFull = [IO.Path]::GetFullPath($NodePath)
    if ([string]::Equals($CandidateFull, $nodeFull, [StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }
    # Node's process.execPath may resolve a launcher to the real executable.
    # Accept that executable only when find independently reports this exact
    # path as verified and suitable; never trust the launcher's output alone.
    $matching = @($NodeCandidates | Where-Object {
        $_.path -and (Get-ToolkitNormalizedPath $_.path) -eq (Get-ToolkitNormalizedPath $CandidateFull) -and
        $_.verification -eq 'verified' -and -not $_.isShim -and
        $_.source -notin @('ide-host', 'conda-env') -and
        -not (Test-ToolkitShimPath $_.path) -and
        (Test-ToolkitVersionSatisfies "$($_.version)" '>=18')
    })
    return ($matching.Count -gt 0 -and [IO.Path]::GetExtension($CandidateFull) -ieq '.exe')
}

function Get-ValidatedMcpEntry {
    param([object]$Config, [string]$NodePath, [string]$MapFile = '', [object[]]$NodeCandidates = @(), [string]$LauncherPath = '')
    if ($null -eq $Config -or $Config -is [array] -or -not ($Config -is [pscustomobject])) {
        throw 'MCP 配置的根节点不是对象。'
    }
    $servers = $Config.mcpServers
    if ($null -eq $servers -or -not ($servers -is [pscustomobject])) {
        throw 'MCP 配置缺少 mcpServers 对象。'
    }
    $entry = $servers.'toolkit-map'
    if ($null -eq $entry -or -not ($entry -is [pscustomobject])) {
        throw 'MCP 配置缺少 toolkit-map 条目。'
    }

    $command = "$($entry.command)"
    if (-not $command) { throw 'MCP 配置缺少 command。' }
    $commandFull = [IO.Path]::GetFullPath($command)
    if (-not [IO.File]::Exists($commandFull)) { throw "MCP 配置里的 command 不存在：$commandFull" }

    $argumentList = @($entry.args)
    if ($LauncherPath) {
        $expectedLauncher = [IO.Path]::GetFullPath($LauncherPath)
        if (-not [string]::Equals($commandFull, $expectedLauncher, [StringComparison]::OrdinalIgnoreCase)) {
            throw "MCP 配置里的 command 不是预期的无窗启动器：$commandFull"
        }
        if ($argumentList.Count -lt 2) { throw '启用无窗启动器时，MCP 配置缺少 node 与 server.mjs 参数。' }
        $nodeArgFull = [IO.Path]::GetFullPath([string]$argumentList[0])
        if (-not [IO.File]::Exists($nodeArgFull)) { throw "MCP 配置里的 args[0] 不存在：$nodeArgFull" }
        if (-not (Test-VerifiedNodePath -CandidateFull $nodeArgFull -NodePath $NodePath -NodeCandidates $NodeCandidates)) {
            throw "MCP 配置里的 args[0] 不是已验证的 Node 18+：$nodeArgFull；请确认并登记实际 Node 可执行文件。"
        }
        $serverArgIndex = 1
    } else {
        if (-not (Test-VerifiedNodePath -CandidateFull $commandFull -NodePath $NodePath -NodeCandidates $NodeCandidates)) {
            throw "MCP 配置里的 command 不是已验证的 Node 18+：$commandFull；请确认并登记实际 Node 可执行文件。"
        }
        if ($argumentList.Count -lt 1) { throw 'MCP 配置缺少 args。' }
        $serverArgIndex = 0
    }

    $serverFull = [IO.Path]::GetFullPath([string]$argumentList[$serverArgIndex])
    if (-not [IO.File]::Exists($serverFull)) { throw "MCP 配置里的 args[$serverArgIndex] 不存在：$serverFull" }
    $expectedServer = [IO.Path]::GetFullPath($serverPath)
    if (-not [string]::Equals($serverFull, $expectedServer, [StringComparison]::OrdinalIgnoreCase)) {
        throw "MCP 配置里的 args[$serverArgIndex] 不是当前 MCP 服务器：$serverFull"
    }

    if ($null -eq $entry.env -or -not ($entry.env -is [pscustomobject])) {
        throw 'MCP 配置缺少 env.TOOLKIT_MAP_PROJECT。'
    }
    $configuredProject = "$($entry.env.TOOLKIT_MAP_PROJECT)"
    if (-not $configuredProject) { throw 'MCP 配置缺少 env.TOOLKIT_MAP_PROJECT。' }
    $configuredProjectKey = ([IO.Path]::GetFullPath($configuredProject)).TrimEnd('\', '/')
    $projectKey = ([IO.Path]::GetFullPath($Project)).TrimEnd('\', '/')
    if (-not [string]::Equals($configuredProjectKey, $projectKey, [StringComparison]::OrdinalIgnoreCase)) {
        throw "MCP 配置里的 TOOLKIT_MAP_PROJECT 不是当前项目：$configuredProject"
    }

    if ($MapFile) {
        # 配置里显式带地图路径：客户端启动服务器时不必依赖继承的环境变量。
        # 生成端已经给了不同的值就当作冲突，不静默改写。
        $configuredMap = ''
        if ($entry.env.PSObject.Properties['TOOLKIT_MAP_FILE']) {
            $configuredMap = "$($entry.env.TOOLKIT_MAP_FILE)"
        }
        if ($configuredMap) {
            $configuredMapFull = $null
            try { $configuredMapFull = [IO.Path]::GetFullPath($configuredMap) } catch {
                throw "MCP 配置里的 TOOLKIT_MAP_FILE 不是合法路径：$configuredMap"
            }
            if (-not [string]::Equals($configuredMapFull, $MapFile, [StringComparison]::OrdinalIgnoreCase)) {
                throw "MCP 配置里的 TOOLKIT_MAP_FILE 不是 setup 使用的地图：$configuredMap"
            }
        } else {
            $entry.env | Add-Member -MemberType NoteProperty -Name 'TOOLKIT_MAP_FILE' -Value $MapFile -Force
        }
    }
    return $entry
}

function Get-McpTargets {
    $targets = @()
    if ($McpClient -in @('cursor', 'both', 'all')) {
        $targets += [pscustomobject]@{
            name = 'Cursor'
            path = Join-Path (Join-Path $Project '.cursor') 'mcp.json'
            format = 'json'
        }
    }
    if ($McpClient -in @('claude', 'both', 'all')) {
        $targets += [pscustomobject]@{
            name = 'Claude Code'
            path = Join-Path $Project '.mcp.json'
            format = 'json'
        }
    }
    if ($McpClient -in @('codex', 'all')) {
        # Codex 只有用户级配置；TOOLKIT_MAP_CODEX_CONFIG 让测试能指到临时文件，
        # 不至于写进真实 ~/.codex/config.toml。
        $codexPath = if ($env:TOOLKIT_MAP_CODEX_CONFIG) { $env:TOOLKIT_MAP_CODEX_CONFIG } else { Join-Path (Join-Path $env:USERPROFILE '.codex') 'config.toml' }
        $targets += [pscustomobject]@{
            name = 'Codex'
            path = $codexPath
            format = 'toml'
        }
    }
    if ($McpClient -in @('antigravity', 'all')) {
        # Antigravity 全局 MCP 配置：~/.gemini/config/mcp_config.json；TOOLKIT_MAP_ANTIGRAVITY_CONFIG 用于隔离测试。
        $antigravityPath = if ($env:TOOLKIT_MAP_ANTIGRAVITY_CONFIG) { $env:TOOLKIT_MAP_ANTIGRAVITY_CONFIG } else { Join-Path (Join-Path (Join-Path $env:USERPROFILE '.gemini') 'config') 'mcp_config.json' }
        $targets += [pscustomobject]@{
            name = 'Antigravity'
            path = $antigravityPath
            format = 'json'
        }
    }
    return $targets
}

Write-Host ''
Write-Host '  toolkit-map quickstart' -ForegroundColor White
Write-Host "  项目：$Project" -ForegroundColor DarkGray
Write-Host "  源码：$repoRoot" -ForegroundColor DarkGray

$setup = $null
$setupArgs = @('setup', '-Project', $Project)
if ($RulesFile) { $setupArgs += @('-RulesFile', $RulesFile) }
Write-Host ''
Write-Host '  [1/2] 项目规则与地图' -ForegroundColor Cyan
if ($WhatIf) {
    $preview = Invoke-Map ($setupArgs + @('-WhatIf'))
    Write-Host "  将写入：$($preview.rulesFile)" -ForegroundColor Yellow
    Write-Host '  -WhatIf 不建图、不写文件、不生成 MCP 配置。' -ForegroundColor DarkGray
} else {
    Write-Host '  首次建图可能需要几十秒；不安装运行时、不改 PATH。' -ForegroundColor DarkGray
    $setup = Invoke-Map $setupArgs
    Write-Host "  规则文件：$($setup.rulesFile)" -ForegroundColor Green
    if ($setup.backup) { Write-Host "  已备份：$($setup.backup)" -ForegroundColor DarkGray }
    Write-Host "  地图：$($setup.mapFile)" -ForegroundColor Green
}

if ($Mcp) {
    Write-Host ''
    Write-Host '  [2/2] MCP 配置' -ForegroundColor Cyan
    $targets = @(Get-McpTargets)
    if ($WhatIf) {
        Write-Host '  将用地图查找 Node 18+，验证 --print-config 输出和 --check 启动检查后再写配置。' -ForegroundColor Yellow
        if ($WriteMcp) {
            foreach ($target in $targets) {
                Write-Host "  将写入 $($target.name)：$($target.path)" -ForegroundColor Yellow
            }
        } else {
            Write-Host '  未加 -WriteMcp：只打印配置，不写客户端文件。' -ForegroundColor DarkGray
        }
    } else {
        $mapFile = ''
        try {
            $mapFile = Get-SetupMapFile $setup
        } catch {
            Set-McpFailure $_.Exception.Message
        }

        $node = $null
        if ($mapFile) {
            try {
                # 严格只读：setup 已经建图；不在查询阶段现场探测新候选或改写地图。
                # -MapFile 显式钉住 setup 用的地图，不依赖继承的环境变量。
                $node = Invoke-Map @('find', 'node', '-Version', '>=18', '-Project', $Project, '-SkipScan', '-MapFile', $mapFile)
            } catch {
                Set-McpFailure "找不到可用的 Node 18+：$($_.Exception.Message)"
            }
        }

        if ($node) {
            Write-Host "  Node 18+：$($node.path)（$($node.version)）" -ForegroundColor Green
            Write-Host "  MCP 地图：$mapFile" -ForegroundColor Green
            try {
                $launcherPath = ''
                if ($NoWindowLauncher) {
                    if (-not [IO.File]::Exists($launcherBuildPath)) {
                        throw "找不到无窗启动器构建脚本：$launcherBuildPath"
                    }
                    $launcherOut = & $powerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $launcherBuildPath -Json | Out-String
                    if ($LASTEXITCODE -ne 0) {
                        throw "构建无窗 MCP 启动器失败：$launcherOut"
                    }
                    $launcherInfo = $launcherOut | ConvertFrom-Json
                    if (-not $launcherInfo -or -not $launcherInfo.ok -or -not $launcherInfo.path) {
                        throw "构建无窗 MCP 启动器未返回有效路径：$launcherOut"
                    }
                    $launcherPath = "$($launcherInfo.path)"
                    Write-Host "  无窗启动器：$launcherPath" -ForegroundColor Green
                }

                $printArgs = @($serverPath, '--print-config', '--project', $Project)
                if ($launcherPath) {
                    $printArgs += @('--launcher', $launcherPath)
                }
                $configRun = Invoke-NodeCommand -NodePath $node.path -MapFile $mapFile -Arguments $printArgs -Label '生成 MCP 配置'
                if ($configRun.ExitCode -ne 0) {
                    throw "生成 MCP 配置失败（退出码 $($configRun.ExitCode)）：$($configRun.Stderr)"
                }
                try {
                    $generated = $configRun.Output | ConvertFrom-Json
                } catch {
                    throw "生成 MCP 配置返回的不是合法 JSON：$($_.Exception.Message)"
                }
                $entry = Get-ValidatedMcpEntry -Config $generated -NodePath $node.path -MapFile $mapFile -NodeCandidates @($node.candidates) -LauncherPath $launcherPath

                # Check the actual command that will be written, not merely a
                # launcher that happened to generate the configuration.
                $checkArgs = if ($launcherPath) { @([string]$entry.args[0], $serverPath, '--check') } else { @($serverPath, '--check') }
                $checkRun = Invoke-NodeCommand -NodePath $entry.command -MapFile $mapFile -Arguments $checkArgs -Label '启动检查'
                if ($checkRun.ExitCode -ne 0) {
                    throw "MCP 启动检查失败（退出码 $($checkRun.ExitCode)）：$($checkRun.Stderr)"
                }
                try {
                    $check = $checkRun.Output | ConvertFrom-Json
                } catch {
                    throw "MCP 启动检查未返回合法 JSON：$($_.Exception.Message)"
                }
                if ($null -eq $check -or -not ($check -is [pscustomobject]) -or -not $check.ok) {
                    $checkStatus = if ($check -and $check.status) { $check.status } else { 'unknown' }
                    throw "MCP 启动检查未通过：$checkStatus"
                }
                Write-Host '  启动检查通过。' -ForegroundColor Green

                # 打印的就是最终写入的配置：显式带 TOOLKIT_MAP_FILE，和 --check 用同一张地图。
                $finalJson = ([pscustomobject]@{ mcpServers = [pscustomobject]@{ 'toolkit-map' = $entry } } | ConvertTo-Json -Depth 20)
                Write-Host ''
                Write-Host $finalJson
                Write-Host ''

                if ($WriteMcp) {
                    $configs = @()
                    $entryJson = $entry | ConvertTo-Json -Depth 20
                    foreach ($target in $targets) {
                        # 先读并校验所有目标，任何一个已有文件损坏都不写任何客户端配置。
                        if ($target.format -eq 'toml') {
                            # TOML 目标（Codex）由 Write-CodexMcpConfig 自己做节级校验，
                            # 不套用 JSON 的 mcpServers 形状检查。
                            $configs += [pscustomobject]@{ target = $target; existing = $null }
                        } else {
                            $configs += [pscustomobject]@{
                                target   = $target
                                existing = Read-McpConfig $target.path
                            }
                        }
                    }
                    foreach ($item in $configs) {
                        $targetEntry = $entryJson | ConvertFrom-Json
                        $written = if ($item.target.format -eq 'toml') {
                            Write-CodexMcpConfig -Path $item.target.path -Entry $targetEntry
                        } else {
                            Write-McpConfig -Path $item.target.path -Existing $item.existing -Entry $targetEntry
                        }
                        Write-Host "  已写入 $($item.target.name)：$($written.path)" -ForegroundColor Green
                        if ($written.backup) { Write-Host "  已备份：$($written.backup)" -ForegroundColor DarkGray }
                    }
                    Write-Host '  已有 mcpServers 保留；只替换 toolkit-map 条目。' -ForegroundColor DarkGray
                } else {
                    Write-Host '  把上面的 JSON 合并进 Cursor / Claude Code 的 mcpServers。' -ForegroundColor DarkGray
                    Write-Host '  Codex 替换已有的 [mcp_servers.toolkit-map] 段，不要重复追加 TOML 表：' -ForegroundColor DarkGray
                    Write-Host '    [mcp_servers.toolkit-map]' -ForegroundColor DarkGray
                    Write-Host ('    command = {0}' -f (ConvertTo-TomlString $entry.command)) -ForegroundColor DarkGray
                    Write-Host ('    args = [{0}]' -f (ConvertTo-TomlString $serverPath)) -ForegroundColor DarkGray
                    Write-Host ('    env = {{ "TOOLKIT_MAP_PROJECT" = {0}, "TOOLKIT_MAP_FILE" = {1} }}' -f
                        (ConvertTo-TomlString $Project), (ConvertTo-TomlString $mapFile)) -ForegroundColor DarkGray
                    Write-Host '  加 -WriteMcp 可写入项目级配置（修改前备份）。' -ForegroundColor DarkGray
                }
            } catch {
                Set-McpFailure $_.Exception.Message
            }
        }
    }
} else {
    Write-Host ''
    Write-Host '  [2/2] MCP 未启用（加 -Mcp 生成配置）' -ForegroundColor DarkGray
}

if ($script:McpFailure) {
    Write-Host ''
    Write-Host '  部分完成：项目规则已接入；MCP 配置未完成。' -ForegroundColor Yellow
    if ($setup) {
        Write-Host "  规则文件：$($setup.rulesFile)" -ForegroundColor Yellow
        Write-Host "  地图：$($setup.mapFile)" -ForegroundColor Yellow
    }
    Write-Host "  原因：$script:McpFailure" -ForegroundColor DarkGray
    Write-Host '  修复后重新执行本命令；已经写入的 MCP 配置不会被自动回滚。' -ForegroundColor DarkGray
    Write-Host ''
    exit 2
}

Write-Host ''
if ($WhatIf) {
    Write-Host '  预览完成：未建图、未写文件、未生成 MCP 配置。去掉 -WhatIf 后执行。' -ForegroundColor White
} else {
    Write-Host '  下一步：新开 agent 会话，要求它先查地图再执行工具。' -ForegroundColor White
    Write-Host '  验收与故障排查：docs\mcp.md、docs\troubleshooting.md' -ForegroundColor DarkGray
}
Write-Host ''
exit 0
