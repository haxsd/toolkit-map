[CmdletBinding()]
param(
    [string]$Output = '',
    [switch]$Force,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    $msg = 'toolkit-map 无窗 MCP 启动器只支持 Windows。'
    if ($Json) {
        [pscustomobject]@{
            ok      = $false
            status  = 'unsupported_platform'
            message = $msg
        } | ConvertTo-Json -Compress
        exit 1
    }
    throw $msg
}

$repoRoot = Split-Path $PSScriptRoot -Parent
$source = Join-Path $repoRoot 'mcp\win-launcher\ToolkitMapMcpLauncher.cs'
if (-not [IO.File]::Exists($source)) {
    throw "找不到启动器源码：$source"
}

if ([string]::IsNullOrWhiteSpace($Output)) {
    $Output = Join-Path $env:USERPROFILE '.toolkit\bin\toolkit-map-mcp.exe'
}
$target = [IO.Path]::GetFullPath($Output)
$targetDir = Split-Path $target -Parent
if (-not (Test-Path -LiteralPath $targetDir -PathType Container)) {
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
}

$candidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$compiler = $candidates | Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
if (-not $compiler) {
    throw '找不到 .NET Framework 4.x 编译器 (csc.exe)，无法构建无窗 MCP 启动器。'
}

$sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
$stampFile = "$target.sha256"
$rebuilt = $true

if (-not $Force -and [IO.File]::Exists($target) -and [IO.File]::Exists($stampFile)) {
    $recorded = ([IO.File]::ReadAllText($stampFile, [Text.Encoding]::UTF8)).Trim()
    if ([string]::Equals($recorded, $sourceHash, [StringComparison]::OrdinalIgnoreCase)) {
        $rebuilt = $false
    }
}

if ($rebuilt) {
    $tempExe = Join-Path $targetDir ('.' + [IO.Path]::GetFileNameWithoutExtension($target) + '.' + [guid]::NewGuid().ToString('N') + '.tmp.exe')
    $tempStamp = "$tempExe.sha256"
    try {
        $cscOutput = & $compiler '/nologo' '/target:winexe' '/optimize+' ("/out:$tempExe") $source 2>&1
        if ($LASTEXITCODE -ne 0 -or -not [IO.File]::Exists($tempExe)) {
            $detail = ($cscOutput | Out-String).Trim()
            throw "csc.exe 编译失败（退出码 $LASTEXITCODE）：$detail"
        }
        [IO.File]::WriteAllText($tempStamp, "$sourceHash`n", (New-Object Text.UTF8Encoding($false)))
        if ([IO.File]::Exists($target)) {
            [IO.File]::Replace($tempExe, $target, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($tempExe, $target)
        }
        if ([IO.File]::Exists($stampFile)) {
            [IO.File]::Replace($tempStamp, $stampFile, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($tempStamp, $stampFile)
        }
    } finally {
        if ([IO.File]::Exists($tempExe)) { Remove-Item -LiteralPath $tempExe -Force -ErrorAction SilentlyContinue }
        if ([IO.File]::Exists($tempStamp)) { Remove-Item -LiteralPath $tempStamp -Force -ErrorAction SilentlyContinue }
    }
}

if ($Json) {
    [pscustomobject]@{
        ok         = $true
        path       = $target
        sourceHash = $sourceHash
        rebuilt    = $rebuilt
        compiler   = $compiler
    } | ConvertTo-Json -Compress
} else {
    $stateText = if ($rebuilt) { '已构建' } else { '已复用' }
    Write-Host "  $stateText 无窗 MCP 启动器：$target" -ForegroundColor Green
}
exit 0
