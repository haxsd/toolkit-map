# 共享的发现护栏与声明读取。只读，不执行管理器或 shim。
function Get-ToolkitNormalizedPath {
    param([string]$Value)
    if (-not $Value) { return '' }
    return ([IO.Path]::GetFullPath($Value.Trim().Trim('"')) -replace '/', '\').TrimEnd('\').ToLowerInvariant()
}

function Test-ToolkitUnderRoot {
    param([string]$Value, [string]$Root)
    if (-not $Value -or -not $Root) { return $false }
    try {
        $p = Get-ToolkitNormalizedPath $Value
        $r = Get-ToolkitNormalizedPath $Root
        return ($p -eq $r -or $p.StartsWith($r + '\', [StringComparison]::OrdinalIgnoreCase))
    } catch { return $false }
}

function Test-ToolkitShimPath {
    param([string]$Value)
    $p = $Value -replace '\\', '/'
    # shims 是间接层；目录名判断也覆盖非默认的 mise/asdf/pyenv 数据目录。
    if ($p -match '(?i)/shims/') { return $true }
    if ([IO.Path]::GetFileName($Value) -match '(?i)^(node|python|java)[-_]?v?\d.*\.(cmd|bat|ps1|sh)$') { return $true }
    if ($env:MISE_SHIMS_DIR -and (Test-ToolkitUnderRoot $Value $env:MISE_SHIMS_DIR)) { return $true }
    # VOLTA_HOME contains both the shims in bin and real runtimes in tools/image.
    # Excluding the whole root incorrectly made real Volta runtimes unusable.
    if ($env:VOLTA_HOME -and (Test-ToolkitUnderRoot $Value (Join-Path $env:VOLTA_HOME 'bin'))) { return $true }
    if ($env:LOCALAPPDATA -and (Test-ToolkitUnderRoot $Value (Join-Path $env:LOCALAPPDATA 'Volta\bin'))) { return $true }
    if ($env:USERPROFILE -and (Test-ToolkitUnderRoot $Value (Join-Path $env:USERPROFILE '.volta\bin'))) { return $true }
    return $false
}

# 编辑器 / IDE / agent 宿主自带的运行时是宿主私有文件，不是项目工具。即使它出现在 PATH
# 中，也不能默认拿来构建项目：宿主升级或卸载会把这份运行时一起带走。
#
# 分类规则的唯一权威来源是 scripts/tools.json 的 classification 节：PowerShell 侧与
# core/classifier.mjs 都读同一份数据，不会再各写一套正则然后慢慢漂移。独立副本
# （tests/check-data.ps1 只拷贝少数脚本）缺少 tools.json 时回退到与文件内容一致的内置默认值。
$script:ToolkitToolsClassification = $null

function Get-ToolkitToolsClassification {
    if ($script:ToolkitToolsClassification) { return $script:ToolkitToolsClassification }
    $result = $null
    $file = Join-Path $PSScriptRoot 'tools.json'
    if (Test-Path -LiteralPath $file) {
        try {
            $raw = [IO.File]::ReadAllText($file) | ConvertFrom-Json
            if ($raw.PSObject.Properties['classification'] -and $null -ne $raw.classification) {
                $result = $raw.classification
            }
        } catch { $result = $null }
    }
    if (-not $result) {
        $result = [pscustomobject]@{
            canonicalAliases    = [pscustomobject]@{ nodejs = 'node'; python3 = 'python'; golang = 'go'; ripgrep = 'rg' }
            hostRuntimePatterns = @(
                '\\resources\\app\\resources\\helpers\\',
                '\\\.cache\\codex-runtimes\\',
                '\\AppData\\Local\\OpenAI\\Codex\\',
                '\\\.claude\\[^\\]*runtimes\\',
                '\\\.antigravity\\',
                '\\jbr\\',
                '\\(JetBrains|JetBrainsToolbox|IntelliJ[^\\]*|IdeaIC[^\\]*|PyCharm[^\\]*|WebStorm[^\\]*|GoLand[^\\]*|CLion[^\\]*|Rider[^\\]*|PhpStorm[^\\]*|Android[ ]Studio[^\\]*)\\'
            )
            managerSegments     = @('nvm', 'fnm', 'volta', 'asdf', 'pyenv', 'scoop', 'uv', 'rustup', '.sdkman')
        }
    }
    $script:ToolkitToolsClassification = $result
    return $script:ToolkitToolsClassification
}

# 每条规则都必须落到"宿主自己的目录段"上，不能只匹配一个宽泛的词：
#   · C:\Users\x\idea\node.exe 是用户自己的目录，不是 IntelliJ IDEA——旧写法用
#     `IntelliJ|IDEA` 直接匹配整条路径，把它误杀成了 ide-host。
#   · Codex 的运行时缓存（%USERPROFILE%\.cache\codex-runtimes\...）过去没被认出来，
#     落进 manual（优先级高于 system），于是 find node 选中了宿主缓存而不是系统 Node。
function Test-ToolkitHostRuntimePath {
    param([string]$Value)
    if (-not $Value) { return $false }
    $p = $Value -replace '/', '\'
    foreach ($pattern in @((Get-ToolkitToolsClassification).hostRuntimePatterns)) {
        if ($p -match ('(?i)' + $pattern)) { return $true }
    }
    return $false
}

# 包管理器安装目录段（nvm / fnm / uv / SDKMAN …）同样只在这份规则里维护。
function Get-ToolkitManagerSegmentPattern {
    $segments = @((Get-ToolkitToolsClassification).managerSegments |
        ForEach-Object { [regex]::Escape("$_") } | Where-Object { $_ })
    if (-not $segments.Count) { return '(?i)[\\/](nvm|fnm|volta|asdf|pyenv|scoop|uv|rustup|\.sdkman)[\\/]' }
    return '(?i)[\\/](' + ($segments -join '|') + ')[\\/]'
}

# 把版本要求拆成"备选项"列表：每一项内部是必须同时满足的条件集合（AND）。
#   · `||` 与 `;` 是明确的"或者"；
#   · 逗号的含义取决于内容：一旦任一侧带比较符/^/~，它就是 npm 风格的"并且"
#     （`>=18,<22` 过去被拆成两个独立候选，于是任何版本都算满足）；
#     两侧都是纯版本号时仍是"或者"（`20,22` 在 .tool-versions 与 Java 发行版写法里
#     一直表示两个可接受版本）。
function Split-ToolkitRequirementAlternatives {
    param([string]$Wanted)
    $out = New-Object System.Collections.Generic.List[string]
    if ([string]::IsNullOrWhiteSpace($Wanted)) { return $out.ToArray() }
    foreach ($part in @($Wanted -split '\|\||;')) {
        $text = "$part".Trim()
        if (-not $text) { continue }
        $segments = @($text -split ',' | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
        $hasOperator = [bool](@($segments | Where-Object { $_ -match '^[~^<>=!]' }).Count)
        if ($segments.Count -gt 1 -and $hasOperator) { $out.Add(($segments -join ' ')) }
        else { foreach ($segment in $segments) { $out.Add($segment) } }
    }
    return $out.ToArray()
}

# 脚本型启动器（npm/npx/pnpm/yarn/corepack，含 npm22 这类约定名）本身不是 shim，
# 但执行它时会再去调用 node：npm.cmd 与 Unix 的 sh 启动器优先用同目录的 node，没有才走 PATH；
# `#!/usr/bin/env node` 直接走 PATH。PATH 上的 node 恰好是 shim 时，探测启动器版本
# 就等于执行了 shim。与 census.sh 的 probe_safe 保持同一套规则。
$script:ToolkitNodeLauncherPattern = '^(npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)([-_]?v?\d+(\.\d+){0,3})?$'

function Find-ToolkitPathCommand {
    param([string]$Name)
    if (-not $Name) { return '' }
    $exts = @('')
    if ([IO.Path]::DirectorySeparatorChar -eq '\') {
        $exts = @("$env:PATHEXT" -split ';' | Where-Object { $_ })
        if (-not $exts.Count) { $exts = @('.com', '.exe', '.bat', '.cmd') }
        if ([IO.Path]::GetExtension($Name)) { $exts = @('') + $exts }
    }
    foreach ($raw in ("$env:PATH" -split [regex]::Escape([string][IO.Path]::PathSeparator))) {
        $dir = $raw.Trim().Trim('"')
        if (-not $dir) { continue }
        foreach ($ext in $exts) {
            try { $file = Join-Path $dir ($Name + $ext) } catch { continue }
            if ([IO.File]::Exists($file)) { return $file }
        }
    }
    return ''
}

function Get-ToolkitShebang {
    # 只读前 256 字节；不是 #! 脚本时返回空串。
    param([string]$Path)
    $count = 0
    $buffer = New-Object byte[] 256
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { $count = $stream.Read($buffer, 0, $buffer.Length) } finally { $stream.Dispose() }
    } catch { return '' }
    if ($count -lt 3 -or $buffer[0] -ne 0x23 -or $buffer[1] -ne 0x21) { return '' }
    return (([Text.Encoding]::UTF8.GetString($buffer, 2, $count - 2) -split "`r?`n")[0]).Trim()
}

# Windows 上给 Git Bash / WSL 用的无后缀脚本包装（npm、npx、docker、opencode 等）：
# 不是 Win32 可执行格式，不该被当成候选或探测；同目录有同名 .exe/.cmd/.bat 时通常存在伴生包装。
function Test-ToolkitWindowsUnixScript {
    param([string]$Path)
    if (-not $Path) { return $false }
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { return $false }
    if ([IO.Path]::GetExtension($Path) -ne '') { return $false }
    if (Get-ToolkitShebang $Path) { return $true }
    $dir = Split-Path $Path -Parent
    $leaf = Split-Path $Path -Leaf
    foreach ($ext in @('.exe', '.cmd', '.bat')) {
        if ([IO.File]::Exists((Join-Path $dir ($leaf + $ext)))) { return $true }
    }
    return $false
}

function Test-ToolkitProbeSafe {
    # 执行该文件做版本探测是否安全：自身不是 shim，#! 解释器（env 按 PATH 解析）不是 shim，
    # node 启动器实际会用的 node 也必须安全。解析不出解释器时宁可不执行。
    param([string]$Path, [int]$Depth = 0)
    if (-not $Path -or $Depth -gt 3 -or (Test-ToolkitShimPath $Path)) { return $false }
    $shebang = Get-ToolkitShebang $Path
    $isScript = [bool]$shebang -or ([IO.Path]::GetExtension($Path).ToLowerInvariant() -in @('.cmd', '.bat', '.ps1', '.sh'))
    if ($shebang) {
        $words = @($shebang -split '\s+' | Where-Object { $_ })
        if (-not $words.Count) { return $false }
        $interpreter = $words[0]
        if ([IO.Path]::GetFileName($interpreter) -eq 'env') {
            $rest = @($words | Select-Object -Skip 1 | Where-Object { $_ -notmatch '^-' -and $_ -notmatch '=' })
            $interpreter = if ($rest.Count) { Find-ToolkitPathCommand $rest[0] } else { '' }
        }
        if (-not (Test-ToolkitProbeSafe $interpreter ($Depth + 1))) { return $false }
    }
    if ($isScript -and [IO.Path]::GetFileNameWithoutExtension($Path) -match $script:ToolkitNodeLauncherPattern) {
        $node = ''
        $dir = Split-Path $Path -Parent
        foreach ($leaf in @('node.exe', 'node')) {
            $sibling = Join-Path $dir $leaf
            if ([IO.File]::Exists($sibling)) { $node = $sibling; break }
        }
        if (-not $node) { $node = Find-ToolkitPathCommand 'node' }
        if (-not (Test-ToolkitProbeSafe $node ($Depth + 1))) { return $false }
    }
    return $true
}

# ---------- 扫描数据表（census-data.tsv）----------
# 每行 kind<TAB>os<TAB>value；返回 kind -> 值列表（按文件顺序），只保留 os 为 $Os 或 all 的行。
# 用 ReadAllText + 显式 UTF8 读：Windows PowerShell 5.1 的 Get-Content 默认按 ANSI 代码页读。
# 文件是否存在、必需的 kind 是否齐全由调用方检查（census.ps1 缺表时以退出码 2 失败）。
function Read-ToolkitDataTable {
    param([string]$Path, [string]$Os)
    $table = @{}
    foreach ($line in ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) -split "`n")) {
        $line = $line.TrimEnd("`r")
        if ($line.Length -eq 0 -or $line.StartsWith('#')) { continue }
        $parts = $line -split "`t"
        if ($parts.Count -ne 3) { continue }
        if ($parts[1] -ne $Os -and $parts[1] -ne 'all') { continue }
        if (-not $table.ContainsKey($parts[0])) { $table[$parts[0]] = New-Object System.Collections.Generic.List[string] }
        $table[$parts[0]].Add($parts[2])
    }
    return $table
}

# ---------- 统一探测执行器 ----------
# 扫描内核（census.ps1 的 Get-FirstLine / Invoke-CaptureWithTimeout）与地图（map-core.ps1 的
# Get-ProbeText）共用的唯一一处"启动外部进程读输出"。各调用方只是薄封装，按自己的口径取文本。
#
# 返回 @{ ok; stdout; stderr; exitCode; reason; cached }：
#   ok       进程在超时内退出且两个输出流都读完了（不看退出码，退出码由调用方解释）
#   exitCode 进程退出码；超时或没能启动时为 $null
#   reason   ok / timeout / skipped（护栏拒绝执行）/ unsupported_probe（.ps1）/ probe_failed
#   cached   是否来自本进程的探测缓存
#
# 护栏在任何执行之前：Test-ToolkitProbeSafe 不通过就不启动，也不查缓存。
# 缓存只在本进程内存里，键是 路径|长度|修改时间(UTC ticks)|参数：文件被替换（大小或修改时间变化）
# 或换了参数都会重新启动。命中缓存不算进程启动（ToolkitProbeStats.launches 不变）。
# 缓存不落盘；跨次调用的复用只靠地图里 #7 的候选校验信息。
$script:ToolkitProbeCache = @{}
$script:ToolkitProbeStats = @{ launches = 0; ms = [int64]0; cacheHits = 0 }

function Get-ToolkitProbeCacheKey {
    param([string]$Exe, [string[]]$Arguments)
    try {
        $info = New-Object IO.FileInfo $Exe
        if (-not $info.Exists) { return '' }
        return ($info.FullName + '|' + $info.Length + '|' + $info.LastWriteTimeUtc.Ticks + '|' + (@($Arguments) -join [char]0))
    } catch { return '' }
}

# 真正启动进程的那一段，写成自包含的脚本块：只用 .NET，不引用 $script: 变量或外部函数，
# 所以既能在当前线程里 & 调用，也能原样交给 RunspacePool 里的工作线程（runspace 看不到外层的函数和变量）。
# 返回 @{ ok; stdout; stderr; exitCode; reason; launched; ms }。
$script:ToolkitProbeWorker = {
    param([string]$FileName, [string]$ArgLine, [int]$TimeoutMs)
    $r = @{ ok = $false; stdout = ''; stderr = ''; exitCode = $null; reason = 'probe_failed'; launched = $false; ms = [int64]0 }
    $p = $null
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $psi = New-Object Diagnostics.ProcessStartInfo
        $psi.FileName = $FileName
        $psi.Arguments = $ArgLine
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        # 继承当前 PowerShell 已有的控制台，避免为每次探测新建 conhost。
        $psi.CreateNoWindow = $false
        # 探测不该触发 mise 的自动安装 / 自动更新，结果也才可复现
        $psi.EnvironmentVariables['MISE_AUTO_INSTALL'] = '0'
        $psi.EnvironmentVariables['MISE_NOT_FOUND_AUTO_INSTALL'] = '0'
        $psi.EnvironmentVariables['MISE_AUTO_UPDATE'] = '0'
        $p = [Diagnostics.Process]::Start($psi)
        $r.launched = $true
        # 必须同时读两个流：只读一个的话，另一个管道缓冲区写满就会死锁
        $stdout = $p.StandardOutput.ReadToEndAsync()
        $stderr = $p.StandardError.ReadToEndAsync()
        # 超时保护：损坏的安装或等锁的管理器会让 --version 永久挂住
        if (-not $p.WaitForExit($TimeoutMs)) {
            # 尽量连子进程一起结束（.cmd 经由 cmd.exe 启动，真正挂住的常是它的子进程）：
            # PS7 用 Kill($true)；Windows PowerShell 5.1 的 .NET Framework 没有整树结束，
            # 退而用 taskkill /T，失败再只结束直接子进程。
            $killed = $false
            if ($PSVersionTable.PSVersion.Major -ge 7) {
                try { $p.Kill($true); $killed = $true } catch { }
            } elseif ([IO.Path]::DirectorySeparatorChar -eq '\') {
                try {
                    $tk = New-Object Diagnostics.ProcessStartInfo
                    $tk.FileName = 'taskkill.exe'
                    $tk.Arguments = '/PID ' + $p.Id + ' /T /F'
                    $tk.UseShellExecute = $false
                    $tk.CreateNoWindow = $false
                    $tkp = [Diagnostics.Process]::Start($tk)
                    $killed = $tkp.WaitForExit(5000)
                    $tkp.Dispose()
                } catch { }
            }
            if (-not $killed) { try { $p.Kill() } catch { } }
            $r.reason = 'timeout'
        } else {
            $r.exitCode = $p.ExitCode
            # 进程退出了但孙进程还占着管道时不无限等
            if (-not $stdout.Wait(2000) -or -not $stderr.Wait(2000)) {
                $r.reason = 'timeout'
            } else {
                $r.stdout = [string]$stdout.Result
                $r.stderr = [string]$stderr.Result
                $r.ok = $true
                $r.reason = 'ok'
            }
        }
    } catch {
        $r.reason = 'probe_failed'
    } finally {
        $r.ms = [int64]$sw.Elapsed.TotalMilliseconds
        if ($p) { $p.Dispose() }
    }
    return $r
}

# 护栏 + 组装命令行。不能执行时返回 @{ skip = reason }，否则返回 @{ fileName; argLine; key }。
function Get-ToolkitProbePlan {
    param([string]$Exe, [string[]]$Arguments, [switch]$NoCache)
    # 最底层护栏：所有调用方都不能绕过。同时拦住经由 #! 或 npm.cmd 再去执行 PATH 上 node shim 的启动器。
    if (-not $Exe -or -not (Test-ToolkitProbeSafe $Exe)) { return @{ skip = 'skipped' } }
    $ext = [IO.Path]::GetExtension($Exe).ToLowerInvariant()
    # 不探测 PowerShell 脚本的版本：拖慢且结果无意义
    if ($ext -eq '.ps1') { return @{ skip = 'unsupported_probe' } }
    if ($ext -eq '' -and (Test-ToolkitWindowsUnixScript $Exe)) { return @{ skip = 'unsupported_probe' } }
    # 带 %VAR% 的 .cmd/.bat 是模板启动器（常见于 scoop/choco 的 shim），
    # cmd.exe 会展开里面的变量去执行别的东西，结果与"探测这个文件"无关。
    if ($ext -in @('.cmd', '.bat') -and $Exe -match '%') { return @{ skip = 'skipped' } }
    $fileName = $Exe
    $argLine = (@($Arguments) | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
    if ($ext -in @('.cmd', '.bat')) {
        # .cmd/.bat 必须经由 cmd.exe 解释。/d 不跑 AutoRun，/s 让外层引号按字面剥掉。
        $fileName = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
        $argLine = '/d /s /c ""' + $Exe + '" ' + $argLine + '"'
    }
    $key = if ($NoCache) { '' } else { Get-ToolkitProbeCacheKey $Exe $Arguments }
    return @{ skip = ''; fileName = $fileName; argLine = $argLine; key = $key }
}

# 工作线程（或当前线程）跑完一个探测后，在主线程里记账：计数、累计耗时、写缓存。
function Complete-ToolkitProbe {
    param([hashtable]$Plan, [hashtable]$Raw)
    if ($Raw.launched) {
        try { $script:ToolkitProbeStats.launches += 1; $script:ToolkitProbeStats.ms += [int64]$Raw.ms } catch { }
    }
    $result = @{ ok = [bool]$Raw.ok; stdout = [string]$Raw.stdout; stderr = [string]$Raw.stderr; exitCode = $Raw.exitCode; reason = $Raw.reason; cached = $false }
    # 只缓存真的启动过的结果（含超时：同一个未变的文件再等 20 秒也不会有不同结论）
    if ($Plan.key -and $Raw.launched) { $script:ToolkitProbeCache[$Plan.key] = $result.Clone() }
    return $result
}

function Invoke-ToolkitProbe {
    param([string]$Exe, [string[]]$Arguments, [int]$TimeoutMs = 20000, [switch]$NoCache)
    $plan = Get-ToolkitProbePlan -Exe $Exe -Arguments $Arguments -NoCache:$NoCache
    if ($plan.skip) { return @{ ok = $false; stdout = ''; stderr = ''; exitCode = $null; reason = $plan.skip; cached = $false } }
    if ($plan.key -and $script:ToolkitProbeCache.ContainsKey($plan.key)) {
        $hit = $script:ToolkitProbeCache[$plan.key].Clone()
        $hit.cached = $true
        try { $script:ToolkitProbeStats.cacheHits += 1 } catch { }
        return $hit
    }
    $raw = & $script:ToolkitProbeWorker $plan.fileName $plan.argLine $TimeoutMs
    return (Complete-ToolkitProbe $plan $raw)
}

# 并行预热探测缓存（收敛计划 P3）：一批 @{ exe; args } 在 RunspacePool 里同时跑，结果写进
# 与 Invoke-ToolkitProbe 同一个缓存。之后照常串行调用 Invoke-ToolkitProbe 就全部命中缓存，
# 输出与串行完全一致，只是快。
#   - 护栏、去重、查缓存都在主线程、派发之前做；工作线程只跑自包含的 $script:ToolkitProbeWorker。
#   - 计数、写缓存也只在主线程做（工作线程不碰共享状态）。
#   - Throttle <= 1 时什么也不做：调用方随后的串行探测就是原来的行为。
function Invoke-ToolkitProbeBatch {
    param([object[]]$Jobs, [int]$Throttle = 1, [int]$TimeoutMs = 20000)
    if ($Throttle -le 1) { return 0 }
    $plans = New-Object System.Collections.Generic.List[hashtable]
    $queued = @{}
    foreach ($job in @($Jobs)) {
        if (-not $job) { continue }
        $plan = Get-ToolkitProbePlan -Exe $job.exe -Arguments @($job.args)
        if ($plan.skip -or -not $plan.key) { continue }
        if ($queued.ContainsKey($plan.key) -or $script:ToolkitProbeCache.ContainsKey($plan.key)) { continue }
        $queued[$plan.key] = $true
        $plans.Add($plan)
    }
    if ($plans.Count -eq 0) { return 0 }
    $pool = [RunspaceFactory]::CreateRunspacePool(1, [Math]::Min($Throttle, $plans.Count))
    $pool.Open()
    $running = New-Object System.Collections.Generic.List[object]
    try {
        $workerText = $script:ToolkitProbeWorker.ToString()
        foreach ($plan in $plans) {
            $ps = [PowerShell]::Create()
            $ps.RunspacePool = $pool
            [void]$ps.AddScript($workerText).AddArgument($plan.fileName).AddArgument($plan.argLine).AddArgument($TimeoutMs)
            $running.Add(@{ ps = $ps; handle = $ps.BeginInvoke(); plan = $plan })
        }
        foreach ($item in $running) {
            $raw = $null
            try { $raw = @($item.ps.EndInvoke($item.handle)) | Where-Object { $_ -is [hashtable] } | Select-Object -First 1 } catch { }
            if ($raw) { $null = Complete-ToolkitProbe $item.plan $raw }
        }
    } finally {
        foreach ($item in $running) { $item.ps.Dispose() }
        $pool.Close()
        $pool.Dispose()
    }
    return $plans.Count
}

function Get-ToolkitCanonicalName {
    param([string]$Name)
    if (-not $Name) { return '' }
    $key = $Name.ToLowerInvariant()
    if ($script:ToolCatalog) {
        foreach ($name2 in $script:ToolCatalog.Keys) {
            if ($script:ToolCatalog[$name2].aliases -contains $key) { return $name2 }
        }
    }
    $aliases = (Get-ToolkitToolsClassification).canonicalAliases
    if ($aliases) {
        $prop = $aliases.PSObject.Properties[$key]
        if ($prop -and $prop.Value) { return [string]$prop.Value }
    }
    return $key
}

# TOML 的行内注释：`#` 出现在字符串之外才开始注释。
# 旧实现按 `\s+#` 切，所以 `["20", "22"]#comment`（# 前没有空格）会把注释当成值。
# 逐字符扫描：遇到引号就跳到配对引号之后，避免把 `"a#b"` 里的 # 当注释。
function Remove-TomlInlineComment {
    param([string]$Text)
    if (-not $Text) { return '' }
    $chars = $Text.ToCharArray()
    $quote = [char]0
    for ($i = 0; $i -lt $chars.Length; $i++) {
        $c = $chars[$i]
        if ($quote -ne [char]0) {
            if ($c -eq [char]'\' -and $quote -eq [char]'"') { $i++; continue }
            if ($c -eq $quote) { $quote = [char]0 }
            continue
        }
        if ($c -eq [char]'"' -or $c -eq [char]"'") { $quote = $c; continue }
        if ($c -eq [char]'#') { return $Text.Substring(0, $i) }
    }
    return $Text
}

function Read-ToolkitDeclaredTools {
    param([string]$File)
    $tools = @{}
    $unsupported = New-Object System.Collections.Generic.List[string]
    $base = [IO.Path]::GetFileName($File)
    $text = [IO.File]::ReadAllText($File)
    if ($base -eq 'package.json') {
        # package.json is a declaration source for the Node ecosystem. A
        # malformed document or engines value cannot safely be treated as no
        # constraint, but it must not block unrelated tool lookups such as git.
        try { $package = $text | ConvertFrom-Json } catch { $package = $null }
        if ($null -eq $package -or $package -is [array] -or $package -isnot [pscustomobject]) {
            $unsupported.Add('node')
        } else {
            if ($package.PSObject.Properties['engines']) {
                if ($null -eq $package.engines -or $package.engines -is [array] -or $package.engines -isnot [pscustomobject]) {
                    $unsupported.Add('node')
                } else {
                    if ($package.engines.PSObject.Properties['node']) {
                        if ($package.engines.node -is [string] -and -not [string]::IsNullOrWhiteSpace($package.engines.node)) {
                            $tools.node = $package.engines.node
                        } else { $unsupported.Add('node') }
                    }
                    foreach ($manager in @('npm', 'pnpm', 'yarn', 'bun')) {
                        if (-not $package.engines.PSObject.Properties[$manager]) { continue }
                        $managerVersion = $package.engines.$manager
                        if ($managerVersion -is [string] -and -not [string]::IsNullOrWhiteSpace($managerVersion)) { $tools[$manager] = $managerVersion }
                        else { $unsupported.Add($manager) }
                    }
                }
            }
            # packageManager 是 Corepack 的规范写法（pnpm@9.1.0+sha512...），比 engines 同名项更明确。
            if ($package.PSObject.Properties['packageManager']) {
                $managerRaw = $package.packageManager
                if ($managerRaw -is [string] -and $managerRaw.Trim() -match '^(npm|pnpm|yarn|bun)@([^\s+]+)(?:\+[^\s]+)?$') {
                    $tools[$Matches[1].ToLowerInvariant()] = $Matches[2]
                } elseif ($managerRaw -is [string] -and $managerRaw.Trim()) {
                    $managerName = ($managerRaw.Trim() -split '@')[0].ToLowerInvariant()
                    if ($managerName -in @('npm', 'pnpm', 'yarn', 'bun')) { $unsupported.Add($managerName) }
                }
            }
        }
    } elseif ($base -eq 'composer.json') {
        # composer.json 只取 require.php：那是 PHP 运行时约束，其它包版本与工具链无关。
        try { $composer = $text | ConvertFrom-Json } catch { $composer = $null }
        if ($null -eq $composer -or $composer -is [array] -or $composer -isnot [pscustomobject]) {
            $unsupported.Add('php')
        } elseif ($composer.PSObject.Properties['require']) {
            if ($null -eq $composer.require -or $composer.require -is [array] -or $composer.require -isnot [pscustomobject]) {
                $unsupported.Add('php')
            } elseif ($composer.require.PSObject.Properties['php']) {
                if ($composer.require.php -is [string] -and -not [string]::IsNullOrWhiteSpace($composer.require.php)) { $tools['php'] = $composer.require.php }
                else { $unsupported.Add('php') }
            }
        }
    } elseif ($base -in @('.nvmrc', '.node-version', '.python-version', '.java-version', '.ruby-version', '.bun-version', '.terraform-version')) {
        # 空文件不是"声明了空版本"，而是没有任何约束；写进工具表会让 find 拿到空要求。
        $name = switch ($base) {
            '.python-version' { 'python' }
            '.java-version' { 'java' }
            '.ruby-version' { 'ruby' }
            '.bun-version' { 'bun' }
            '.terraform-version' { 'terraform' }
            default { 'node' }
        }
        $lines = @($text -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') })
        if ($base -eq '.python-version' -and $lines.Count -gt 1) {
            # pyenv 允许 .python-version 写多行，逐行是"尝试顺序"（OR 语义），
            # 与 mise 的数组声明一致，统一用 ' || ' 交给版本比较按 OR 处理。
            $tools[$name] = ($lines -join ' || ')
        } elseif ($lines.Count -gt 0) {
            # rbenv 接受 ruby-3.3.0 这种前缀；jruby- 等其它前缀保留，交给版本判定报不支持。
            $tools[$name] = if ($base -eq '.ruby-version') { $lines[0] -replace '^ruby-', '' } else { $lines[0] }
        }
    } elseif ($base -eq 'global.json') {
        # dotnet SDK 的 global.json：只有 sdk.version 是版本约束。
        try { $doc = $text | ConvertFrom-Json } catch { $doc = $null }
        if ($null -eq $doc -or $doc -is [array] -or $doc -isnot [pscustomobject]) {
            $unsupported.Add('dotnet')
        } elseif ($doc.PSObject.Properties['sdk']) {
            if ($null -eq $doc.sdk -or $doc.sdk -is [array] -or $doc.sdk -isnot [pscustomobject]) {
                $unsupported.Add('dotnet')
            } elseif ($doc.sdk.PSObject.Properties['version']) {
                if ($doc.sdk.version -is [string] -and -not [string]::IsNullOrWhiteSpace($doc.sdk.version)) { $tools['dotnet'] = $doc.sdk.version }
                else { $unsupported.Add('dotnet') }
            }
        }
    } elseif ($base -eq 'go.mod') {
        # toolchain 优先于 go 指令；两者都只给主次版本（3.9 这类写法在 Go 里不存在）。
        $goLine = ''
        foreach ($line in ($text -split "`r?`n")) {
            $t = (Remove-TomlInlineComment $line).Trim()
            if ($t -match '^toolchain\s+go(v?\d+(?:\.\d+){1,2})') { $tools['go'] = ($Matches[1] -replace '^v', ''); $goLine = ''; break }
            if (-not $goLine -and $t -match '^go\s+(v?\d+(?:\.\d+){1,2})') { $goLine = $Matches[1] }
        }
        if ($goLine) { $tools['go'] = ($goLine -replace '^v', '') }
    } elseif ($base -eq 'rust-toolchain.toml' -or $base -eq 'rust-toolchain') {
        # 裸文本形态只有一个 toolchain 名；toml 形态在 [toolchain] 里写 channel。
        $channel = ''
        foreach ($line in ($text -split "`r?`n")) {
            $t = (Remove-TomlInlineComment $line).Trim()
            if (-not $t -or $t.StartsWith('#')) { continue }
            if ($t -match '^channel\s*=\s*(["''])(?<v>[^"'']+)\1') { $channel = $Matches['v']; break }
            if ($base -eq 'rust-toolchain' -and $t -notmatch '^\[') { $channel = $t; break }
        }
        if ($channel) { $tools['rustc'] = $channel; $tools['cargo'] = $channel }
        elseif ($base -eq 'rust-toolchain.toml') { $unsupported.Add('rustc') }
    } elseif ($base -eq 'pyproject.toml') {
        # PEP 621 的 requires-python 可写字符串，也可由 build backend 动态生成。
        # 字段缺失不算约束；字段存在却解析不了才必须报"无法判定"。
        $inProject = $false
        $found = $false
        foreach ($line in ($text -split "`r?`n")) {
            $t = (Remove-TomlInlineComment $line).Trim()
            if (-not $t) { continue }
            if ($t -match '^\[\[?(?<section>[^\]]+)\]\]?') { $inProject = ($Matches['section'].Trim() -eq 'project'); continue }
            if (-not $inProject) { continue }
            if ($t -match '^requires-python\s*=\s*(?<v>.+)$') {
                $found = $true
                $value = $Matches['v'].Trim()
                if ($value -match '^(["''])(?<s>[^"'']+)\1$') { $tools['python'] = $Matches['s'] }
                else { $unsupported.Add('python') }
                break
            }
        }
        if (-not $found -and $text -match 'dynamic\s*=\s*\[[^\]]*requires-python') { $unsupported.Add('python') }
    } elseif ($base -eq '.sdkmanrc') {
        # sdkman 的 java=21.0.1-tem 这类写法：只要 java 这一项。
        foreach ($line in ($text -split "`r?`n")) {
            $t = (Remove-TomlInlineComment $line).Trim()
            if ($t -match '^java\s*=\s*(.+)$') {
                $value = $Matches[1].Trim().Trim('"').Trim("'")
                if ($value) { $tools['java'] = $value } else { $unsupported.Add('java') }
                break
            }
        }
    } else {
        $inTools = $false
        $atRoot = $true
        $continuation = ''
        $keyPattern = '(?:[A-Za-z0-9_-]+|"[^"]+"|''[^'']+'')'
        $stringPattern = '(?:"[^"]*"|''[^'']*'')'
        $pairPattern = "(?<key>$keyPattern)\s*=\s*(?<value>$stringPattern)"
        $record = {
            param([string]$RawKey, [string]$RawValue)
            $key = Get-ToolkitCanonicalName ($RawKey.Trim('"').Trim("'"))
            $value = Remove-TomlInlineComment $RawValue
            $value = $value.Trim()
            if ($value -match '^(["''])([^"'']*)\1\s*$') {
                $tools[$key] = $Matches[2]
            } elseif ($value -match '^\[\s*(?:["''][^"'']+["'']\s*,?\s*)*\]\s*$') {
                # 数组是"接受这些版本中的任意一个"：用 || 连接，交给版本比较按 OR 处理。
                $items = @([regex]::Matches($value, '["'']([^"'']+)["'']') | ForEach-Object { $_.Groups[1].Value })
                if ($items.Count) { $tools[$key] = ($items -join ' || ') } else { $unsupported.Add($key) }
            } elseif ($value -match '^\{.*\}$') {
                # 单行内联表：mise 里常见 node = { version = "22", postinstall = "..." }。
                $m = [regex]::Match($value, '(?:^|[{,\s])version\s*=\s*(["''])([^"'']+)\1')
                if ($m.Success) { $tools[$key] = $m.Groups[2].Value } else { $unsupported.Add($key) }
            } else { $unsupported.Add($key) }
        }
        foreach ($line in ($text -split "`r?`n")) {
            $t = (Remove-TomlInlineComment $line).Trim()
            if (-not $t -or $t.StartsWith('#')) { continue }
            if ($base -eq '.tool-versions') {
                if ($t -match '^(\S+)\s+(.+?)(?:\s+#.*)?$') {
                    $name = Get-ToolkitCanonicalName $Matches[1]
                    $tools[$name] = ($Matches[2] -replace '\s+', ',')
                }
                continue
            }
            # A multiline value belongs to its original key; its continuation
            # lines must not make unrelated tools unsupported.
            if ($continuation) {
                if ($t -match '\]\s*(?:#.*)?$') { $continuation = '' }
                continue
            }
            if ($t -match '^\[\[?\s*(.+?)\s*\]\]?') {
                $section = $Matches[1]
                $atRoot = $false
                $inTools = ($section -match '^(tools|"tools"|''tools'')$')
                if ($section -match '^(?:tools|"tools"|''tools'')\s*\.\s*([A-Za-z0-9_-]+|"[^"]+"|''[^'']+'')') {
                    $unsupported.Add((Get-ToolkitCanonicalName ($Matches[1].Trim('"').Trim("'"))))
                }
                continue
            }
            if (-not $inTools) {
                if ($atRoot -and $t -match "^(?:tools|`"tools`"|'tools')\s*\.\s*($keyPattern)\s*=\s*(.+)$") {
                    $rawKey = $Matches[1]; $rawValue = $Matches[2]
                    & $record $rawKey $rawValue
                } elseif ($atRoot -and $t -match '^(?:tools|"tools"|''tools'')\s*=\s*(.+)$') {
                    $inline = $Matches[1].Trim()
                    $inlineBody = Remove-TomlInlineComment $inline
                    if ($inlineBody -match "^\{\s*$pairPattern(?:\s*,\s*$pairPattern)*\s*,?\s*\}\s*$") {
                        foreach ($pair in [regex]::Matches($inlineBody, $pairPattern)) { & $record $pair.Groups['key'].Value $pair.Groups['value'].Value }
                    } else { $unsupported.Add('*') }
                }
                continue
            }
            if ($t -match '^([A-Za-z0-9_-]+|"[^"]+"|''[^'']+'')\s*\.') {
                $unsupported.Add((Get-ToolkitCanonicalName ($Matches[1].Trim('"').Trim("'"))))
                continue
            }
            if ($t -match '^([A-Za-z0-9_-]+|"[^"]+"|''[^'']+'')\s*=\s*(.+)$') {
                $rawKey = $Matches[1]; $rawValue = $Matches[2].Trim()
                if ($rawValue -match '^\[' -and $rawValue -notmatch '\]\s*$') {
                    $continuation = Get-ToolkitCanonicalName ($rawKey.Trim('"').Trim("'"))
                    $unsupported.Add($continuation)
                    continue
                }
                & $record $rawKey $rawValue
            } else { $unsupported.Add('*') }
        }
        if ($continuation) { $unsupported.Add('*') }
    }
    return @{ tools = $tools; unsupported = $unsupported.ToArray() }
}

function Get-ToolkitDeclarations {
    param([string]$ProjectPath = '')
    $out = New-Object System.Collections.Generic.List[object]
    $dir = if ($ProjectPath) { [IO.Path]::GetFullPath($ProjectPath) } else { (Get-Location).Path }
    if (-not [IO.Directory]::Exists($dir)) { throw "项目目录不存在：$dir" }
    $seen = @{}
    # 最近项目优先；标准声明先于传统声明和 engines；全局配置最后。
    # 顺序按 mise 官方的配置文件优先级排列：local 变体覆盖普通文件，mise.* 覆盖 .tool-versions，
    # 之后才是各语言自己的传统声明，最后是 package.json 这类间接来源。
    $projectFiles = @('mise.local.toml', '.mise.local.toml', 'mise.toml', '.mise.toml', '.mise\config.toml', '.tool-versions',
        '.nvmrc', '.node-version', '.python-version', '.java-version', '.ruby-version', '.bun-version', '.terraform-version',
        '.sdkmanrc', 'rust-toolchain.toml', 'rust-toolchain', 'package.json', 'composer.json', 'pyproject.toml', 'go.mod', 'global.json')
    # 声明文件存在但内容没有可用约束时不留条目；但 mise 的标准声明与"无法判定"的条目必须保留，
    # 否则 find 会把"声明看不懂"误当成"没有声明"并降级到别的副本。
    $alwaysRecord = @('mise.local.toml', '.mise.local.toml', 'mise.toml', '.mise.toml', '.mise\config.toml', '.tool-versions')
    while ($dir) {
        foreach ($name in $projectFiles) {
            $file = Join-Path $dir $name
            if ([IO.File]::Exists($file)) {
                $data = Read-ToolkitDeclaredTools $file
                if ($data.tools.Count -gt 0 -or $data.unsupported.Count -gt 0 -or $name -in $alwaysRecord) {
                    $out.Add([pscustomobject]@{ scope = 'project'; path = $file; tools = $data.tools; unsupported = $data.unsupported })
                }
                $seen[(Get-ToolkitNormalizedPath $file)] = $true
            }
        }
        $parent = Split-Path $dir -Parent
        if (-not $parent -or $parent -eq $dir) { break }
        $dir = $parent
    }
    $globalFiles = New-Object System.Collections.Generic.List[string]
    if ($env:MISE_CONFIG_FILE) { $globalFiles.Add($env:MISE_CONFIG_FILE) }
    if ($env:MISE_CONFIG_DIR) { $globalFiles.Add((Join-Path $env:MISE_CONFIG_DIR 'config.toml')) }
    elseif ($env:XDG_CONFIG_HOME) { $globalFiles.Add((Join-Path $env:XDG_CONFIG_HOME 'mise\config.toml')) }
    elseif ($env:USERPROFILE) { $globalFiles.Add((Join-Path $env:USERPROFILE '.config\mise\config.toml')) }
    if ($env:APPDATA) { $globalFiles.Add((Join-Path $env:APPDATA 'mise\config.toml')) }
    if ($env:USERPROFILE) { $globalFiles.Add((Join-Path $env:USERPROFILE '.tool-versions')) }
    foreach ($file in $globalFiles) {
        if ([IO.File]::Exists($file) -and -not $seen.ContainsKey((Get-ToolkitNormalizedPath $file))) {
            $data = Read-ToolkitDeclaredTools $file
            $out.Add([pscustomobject]@{ scope = 'global'; path = $file; tools = $data.tools; unsupported = $data.unsupported })
        }
    }
    return $out.ToArray()
}

# 版本段一律按"去掉前导零的数字串"处理：先比长度再按序数比较，任意长度都不会溢出
# （旧实现用 [int]，遇到 1.2.20240101123456 这类日期型构建号直接抛异常）。
function ConvertTo-ToolkitVersionSegment {
    param([string]$Digits)
    $t = "$Digits".TrimStart('0')
    if (-not $t) { return '0' }
    return $t
}

function Compare-ToolkitVersionParts {
    # 逐段比较两个数字段数组，缺失的段按 0；返回 -1 / 0 / 1。
    param([string[]]$Left, [string[]]$Right)
    $n = [Math]::Max(@($Left).Count, @($Right).Count)
    for ($i = 0; $i -lt $n; $i++) {
        $a = if ($i -lt @($Left).Count) { ConvertTo-ToolkitVersionSegment $Left[$i] } else { '0' }
        $b = if ($i -lt @($Right).Count) { ConvertTo-ToolkitVersionSegment $Right[$i] } else { '0' }
        if ($a.Length -ne $b.Length) { if ($a.Length -lt $b.Length) { return -1 } else { return 1 } }
        $c = [string]::CompareOrdinal($a, $b)
        if ($c -ne 0) { if ($c -lt 0) { return -1 } else { return 1 } }
    }
    return 0
}

function Step-ToolkitVersionSegment {
    # 数字串加一（用于 ^ ~ 与部分版本的上界），同样不经过定长整数。
    param([string]$Digits)
    $chars = (ConvertTo-ToolkitVersionSegment $Digits).ToCharArray()
    for ($i = $chars.Length - 1; $i -ge 0; $i--) {
        if ($chars[$i] -ne [char]'9') { $chars[$i] = [char]([int]$chars[$i] + 1); return (-join $chars) }
        $chars[$i] = [char]'0'
    }
    return '1' + (-join $chars)
}

function Test-ToolkitPrereleaseSuffix {
    # 预发布：semver 的 "-xxx"，以及 Python/JDK 等不带连字符的写法（3.12.0rc1、3.13.0a2、1.0.dev0）。
    # "_392"（Java 更新号）、"+8"（构建元数据）、".windows.1" 等不是预发布。
    param([string]$Suffix)
    if (-not $Suffix) { return $false }
    return ($Suffix -match '^-' -or $Suffix -match '^(?i)[._]?(a|b|c|rc|alpha|beta|pre|preview|dev|ea|nightly|canary|snapshot)(\d|[._-]|$)')
}

function Get-ToolkitVersionSortKey {
    # 可按字符串降序排序的键：前 8 段补零到 24 位，同号时正式版排在预发布之前；解析不了时返回空串（排最后）。
    param([string]$Version)
    if ("$Version" -notmatch '^v?(\d+(?:\.\d+)*)(.*)$') { return '' }
    $suffix = $Matches[2]
    $segments = @($Matches[1].Split('.') | Select-Object -First 8 | ForEach-Object { (ConvertTo-ToolkitVersionSegment $_).PadLeft(24, '0') })
    while ($segments.Count -lt 8) { $segments += ('0' * 24) }
    $flag = if (Test-ToolkitPrereleaseSuffix $suffix) { '0' } else { '1' }
    return (($segments -join '.') + '|' + $flag)
}

function Test-ToolkitVersionSatisfies {
    param([string]$Version, [string]$Wanted)
    if ([string]::IsNullOrWhiteSpace($Wanted)) { return $true }
    $alternatives = @(Split-ToolkitRequirementAlternatives $Wanted)
    if ($alternatives.Count -eq 0) { return $false }
    if ($Version -match '^v?\d+(?:\.\d+)+[A-Za-z0-9._+-]*$' -and $Version.TrimStart('v') -eq $Wanted.TrimStart('v')) { return $true }
    if ($Version -notmatch '^v?(\d+(?:\.\d+)*)(.*)$') { return $false }
    $parts = @($Matches[1].Split('.'))
    # 预发布只在完整精确匹配时满足（上一行）；前缀与范围要求一律不接受，与 npm semver 的默认行为一致。
    $prerelease = Test-ToolkitPrereleaseSuffix $Matches[2]
    # 范围比较沿用 semver 的三段语义：第四段及以后不参与上下界比较。
    $actual = @(@($parts) + @('0', '0', '0'))[0..2]
    foreach ($alternative in $alternatives) {
        $w = "$alternative".Trim()
        if (-not $w) { continue }
        if ($w -in @('latest', 'stable', 'system', 'any', '*')) { return $true }
        if ($w -match '^v?(\d+(?:\.\d+)*)(?:\.([xX*]))?$') {
            $want = @($Matches[1].Split('.'))
            if ($prerelease -or $parts.Count -lt $want.Count) { continue }
            $ok = $true
            for ($i = 0; $i -lt $want.Count; $i++) { if ((Compare-ToolkitVersionParts @($parts[$i]) @($want[$i])) -ne 0) { $ok = $false; break } }
            if ($ok) { return $true }
        } elseif ($w -match '^[~^]v?(\d+(?:\.\d+){0,2})$') {
            if ($prerelease) { continue }
            $operator = $w[0]
            $want = @($Matches[1].Split('.'))
            $pad = @(@($want) + @('0', '0', '0'))[0..2]
            $major = ConvertTo-ToolkitVersionSegment $pad[0]
            $minor = ConvertTo-ToolkitVersionSegment $pad[1]
            $upper = if ($operator -eq '~' -and $want.Count -gt 1) { @($major, (Step-ToolkitVersionSegment $minor), '0') }
                     elseif ($operator -eq '^' -and $major -eq '0' -and $want.Count -gt 1) {
                         if ($minor -ne '0' -or $want.Count -eq 2) { @('0', (Step-ToolkitVersionSegment $minor), '0') } else { @('0', '0', (Step-ToolkitVersionSegment $pad[2])) }
                     } else { @((Step-ToolkitVersionSegment $major), '0', '0') }
            if ((Compare-ToolkitVersionParts $actual $pad) -ge 0 -and (Compare-ToolkitVersionParts $actual $upper) -lt 0) { return $true }
        } elseif ($w -match '^(?:\s*(?:~=\s*v?\d+\.\d+(?:\.\d+)?|(?:>=|<=|!=|==|>|<|=)\s*v?\d+(?:\.\d+){0,2})\s*)+$') {
            $ok = -not $prerelease
            foreach ($term in [regex]::Matches($w, '(~=|>=|<=|!=|==|>|<|=)\s*v?(\d+(?:\.\d+){0,2})')) {
                $digits = @($term.Groups[2].Value.Split('.'))
                $bound = @(@($digits) + @('0', '0', '0'))[0..2]
                $partial = ($digits.Count -lt 3)
                $upper = if ($digits.Count -eq 1) { @((Step-ToolkitVersionSegment $digits[0]), '0', '0') }
                         else { @($digits[0], (Step-ToolkitVersionSegment $digits[1]), '0') }
                $toBound = Compare-ToolkitVersionParts $actual $bound
                $toUpper = Compare-ToolkitVersionParts $actual $upper
                $operator = $term.Groups[1].Value
                switch ($operator) {
                    '>=' { $ok = $ok -and ($toBound -ge 0) }
                    '<=' { $ok = $ok -and $(if ($partial) { $toUpper -lt 0 } else { $toBound -le 0 }) }
                    '>'  { $ok = $ok -and $(if ($partial) { $toUpper -ge 0 } else { $toBound -gt 0 }) }
                    '<'  { $ok = $ok -and ($toBound -lt 0) }
                    '!=' { $ok = $ok -and $(if ($partial) { -not ($toBound -ge 0 -and $toUpper -lt 0) } else { $toBound -ne 0 }) }
                    '~=' {
                        if ($digits.Count -lt 2) { $ok = $false }
                        else {
                            $compatUpper = if ($digits.Count -eq 2) { @((Step-ToolkitVersionSegment $digits[0]), '0', '0') }
                                           else { @($digits[0], (Step-ToolkitVersionSegment $digits[1]), '0') }
                            $ok = $ok -and ($toBound -ge 0) -and ((Compare-ToolkitVersionParts $actual $compatUpper) -lt 0)
                        }
                    }
                    default { $ok = $ok -and $(if ($partial) { $toBound -ge 0 -and $toUpper -lt 0 } else { $toBound -eq 0 }) }
                }
            }
            if ($ok) { return $true }
        }
    }
    return $false
}

function Test-ToolkitRequirementSupported {
    param([string]$Wanted)
    if ([string]::IsNullOrWhiteSpace($Wanted)) { return $true }
    $alternatives = @(Split-ToolkitRequirementAlternatives $Wanted)
    if ($alternatives.Count -eq 0) { return $false }
    foreach ($alternative in $alternatives) {
        $w = "$alternative".Trim()
        if (-not $w) { continue }
        if ($w -in @('latest', 'stable', 'system', 'any', '*')) { continue }
        if ($w -match '^v?\d+(?:\.\d+)*(?:\.[xX*])?$' -or
            $w -match '^v?\d+(?:\.\d+)+[A-Za-z0-9._+-]+$' -or
            $w -match '^[~^]v?\d+(?:\.\d+){0,2}$' -or
            $w -match '^(?:\s*(?:~=\s*v?\d+\.\d+(?:\.\d+)?|(?:>=|<=|!=|==|>|<|=)\s*v?\d+(?:\.\d+){0,2})\s*)+$' -or
            $w -match '^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$') { continue }
        return $false
    }
    return $true
}
