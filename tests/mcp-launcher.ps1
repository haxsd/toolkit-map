$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    Write-Host '  跳过：无窗 MCP 启动器测试只在 Windows 上运行' -ForegroundColor Yellow
    exit 0
}

$repoRoot = Split-Path $PSScriptRoot -Parent
$buildScript = Join-Path $repoRoot 'scripts\build-mcp-launcher.ps1'
$serverPath = Join-Path $repoRoot 'mcp\server.mjs'
$powerShell = (Get-Process -Id $PID).Path
$temp = Join-Path $env:TEMP ('toolkit-launcher-test-' + [guid]::NewGuid().ToString('N').Substring(0, 8))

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

Write-Host ''
Write-Host '  Windows 无窗 MCP 启动器测试' -ForegroundColor White

try {
    New-Item -ItemType Directory -Force -Path $temp | Out-Null
    $nodeCmd = Get-Command node -ErrorAction Stop
    $nodePath = $nodeCmd.Source
    $launcherExe = Join-Path $temp 'toolkit-map-mcp-test.exe'

    $buildJson = & $powerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $buildScript -Output $launcherExe -Json | Out-String
    Check 'build-mcp-launcher.ps1 编译成功' ($LASTEXITCODE -eq 0 -and [IO.File]::Exists($launcherExe)) $buildJson
    $buildInfo = $buildJson | ConvertFrom-Json
    Check '首次构建报告 rebuilt=true' ($buildInfo.ok -and $buildInfo.rebuilt -eq $true)
    $buildJson2 = & $powerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $buildScript -Output $launcherExe -Json | Out-String
    $buildInfo2 = $buildJson2 | ConvertFrom-Json
    Check '二次调用命中哈希缓存并复用' ($LASTEXITCODE -eq 0 -and $buildInfo2.rebuilt -eq $false)

    $probeScript = @'
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');

const [launcher, nodeExe, serverPath, marker] = process.argv.slice(2);

function runGraceful() {
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, [nodeExe, serverPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: false,
      env: { ...process.env, TOOLKIT_MAP_TEST_MARKER: marker }
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let buf = '';
    let stderr = '';
    const msgs = [];
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) msgs.push(JSON.parse(line));
      }
      if (msgs.length === 3) {
        child.stdin.end();
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, 'exit code should be 0, stderr: ' + stderr);
        assert.equal(msgs.length, 3);
        assert.equal(msgs[0].id, 1);
        assert.ok(msgs[0].result.protocolVersion);
        assert.equal(msgs[1].id, 2);
        assert.equal(msgs[1].result.tools.length, 6);
        assert.equal(msgs[2].id, 3);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'launcher-test', version: '1.0' } }
    }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }) + '\n');
  });
}

function listChildNodePids() {
  const cmd = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*" + marker + "*' } | Select-Object -ExpandProperty ProcessId";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', windowsHide: true });
  return out.split(/\r?\n/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
}

function runKillCleanup() {
  return new Promise((resolve, reject) => {
    const markerArg = marker + '-kill';
    const child = spawn(launcher, [nodeExe, serverPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: false,
      env: { ...process.env }
    });
    // Wait until initialize returns so the child node.exe process is definitely alive.
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', async (chunk) => {
      buf += chunk;
      if (!buf.includes('\n')) return;
      child.stdout.removeAllListeners('data');
      const pidsBefore = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process -Filter "ParentProcessId=' + Number(child.pid) + '" | Select-Object -ExpandProperty ProcessId'
      ], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).map(s => Number(s.trim())).filter(Boolean);
      assert.ok(pidsBefore.length >= 1, 'launcher must have a live child node.exe process');
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/F'], { windowsHide: true });
      } catch {}
      await new Promise(r => setTimeout(r, 800));
      const alivePids = [];
      for (const pid of pidsBefore) {
        try {
          process.kill(pid, 0);
          alivePids.push(pid);
        } catch {
          // ESRCH / EPERM after Job Object termination means process is gone.
        }
      }
      try {
        assert.deepEqual(alivePids, [], 'Job Object must terminate child node.exe when launcher is killed');
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'launcher-kill-test', version: '1.0' } }
    }) + '\n');
  });
}

(async () => {
  await runGraceful();
  await runKillCleanup();
  console.log('LAUNCHER_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
'@
    $probeFile = Join-Path $temp 'probe.cjs'
    [IO.File]::WriteAllText($probeFile, $probeScript, (New-Object Text.UTF8Encoding($false)))
    $marker = 'tk-launcher-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $probeOut = & $nodePath $probeFile $launcherExe $nodePath $serverPath $marker 2>&1 | Out-String
        $probeExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousEap
    }
    Check '无窗启动器 stdio 协议通信、正常退出与强杀 Job 清理均通过' ($probeExit -eq 0 -and $probeOut -match 'LAUNCHER_OK') $probeOut
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
if ($fail -eq 0) {
    Write-Host '  全部通过' -ForegroundColor Green
    exit 0
}
Write-Host "  有 $fail 项失败" -ForegroundColor Red
exit 1
