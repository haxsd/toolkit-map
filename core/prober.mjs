// 版本探测执行器：与 scripts/toolkit-common.ps1 的 Get-ToolkitProbePlan /
// Invoke-ToolkitProbe / Invoke-ToolkitProbeBatch / Get-ExeVersion 对齐。
//
// 三条不可退让的护栏（顺序固定，在任何 spawn 之前）：
//   1. isProbeSafe —— shim、经由 #! 或 npm.cmd 再去执行 PATH 上 shim 的启动器都不执行；
//   2. 0 字节文件 / 目录 / 商店执行别名 / 环境内部文件 —— 只是"不可用"，不是"失败"；
//   3. 带 %VAR% 的 .cmd/.bat —— cmd.exe 会展开变量执行别的东西，与探测这个文件无关。
//
// 探测结果按 (路径|长度|修改时间|参数) 缓存在本进程内存里；命中缓存不算一次进程启动。
// 子进程环境强制关闭 mise 的自动安装/自动更新：探测不该改变机器状态。

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalToolName,
  isEnvInternal,
  isProbeSafe,
  isShimPath,
  isStoreAlias,
  isWindowsPlatform,
  isWindowsUnixScript,
  loadToolsConfig,
  normalizePath,
  statOrLstat
} from './classifier.mjs';

// 与 scripts/map.ps1 的 $CommonToolNames 保持一致：它是"扫描时要去 PATH / 管理器目录
// 里按名字找哪些工具"的清单，不是白名单——目录枚举同样能发现表外的工具。
export const COMMON_TOOL_NAMES = Object.freeze([
  // 语言运行时与包管理器
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'corepack', 'bun', 'deno',
  'python', 'python3', 'pip', 'pipx', 'uv', 'py', 'poetry', 'conda',
  'java', 'javac', 'mvn', 'gradle', 'kotlin', 'scala',
  'go', 'cargo', 'rustc', 'gcc', 'clang', 'dotnet', 'php', 'ruby', 'perl', 'lua',
  // 开发与运维 CLI
  'git', 'gh', 'git-lfs', 'docker', 'kubectl', 'helm', 'terraform', 'aws', 'az',
  'jq', 'yq', 'rg', 'fd', 'fzf', 'bat', 'curl', 'wget', 'openssl', 'make', 'cmake', 'ninja',
  'ffmpeg', 'magick', '7z', 'sqlite3', 'mysql', 'psql', 'redis-cli',
  // 工具管理器本身也是工具
  'mise', 'winget', 'scoop', 'choco', 'nvm', 'fnm', 'volta', 'asdf',
  // 日常会用到的通用命令
  'powershell', 'pwsh', 'bash', 'tar', 'ssh', 'scp', 'vim', 'nvim', 'code', 'unzip', 'ncat',
  // 逆向 / 安全
  'jadx', 'apktool', 'adb', 'frida', 'objection', 'r2', 'rabin2', 'radare2',
  'nmap', 'masscan', 'sqlmap', 'hashcat', 'john', 'tshark', 'yara', 'binwalk',
  'exiftool', 'steghide', 'strings', 'objdump', 'readelf', 'gdb', 'lldb', 'dumpbin'
]);

const DEFAULT_TIMEOUT_MS = 5000;
const STREAM_GRACE_MS = 2000;
const MAX_OUTPUT_BYTES = 65536;
const DEFAULT_ERROR_LINE = /unrecognized|unknown option|invalid|not found|no such|usage|error|cannot be loaded/i;
const DEFAULT_VERSION_PATTERN = '\\d+(?:\\.\\d+)+[A-Za-z0-9._+-]*';

const MISE_GUARDS = Object.freeze({
  MISE_AUTO_INSTALL: '0',
  MISE_NOT_FOUND_AUTO_INSTALL: '0',
  MISE_AUTO_UPDATE: '0'
});

// 键：`<规范化路径>|<长度>|<修改时间ms>|<参数以 NUL 连接>`。文件被替换或换参数就重新启动。
const probeCache = new Map();
const PROBE_CACHE_LIMIT = 2000;
const probeStats = { launches: 0, hits: 0, timeouts: 0, probeMs: 0 };

export function resetProbeStats() {
  probeStats.launches = 0;
  probeStats.hits = 0;
  probeStats.timeouts = 0;
  probeStats.probeMs = 0;
}

export function getProbeStats() {
  return { ...probeStats };
}

export function clearProbeCache() {
  probeCache.clear();
}

export function getDefaultThrottle(cpuCount = os.cpus()?.length ?? 1) {
  return Math.max(1, Math.min(8, Number(cpuCount) || 1));
}

function fileIdentity(file) {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

function probeCacheKey(file, args, platform) {
  const info = fileIdentity(file);
  if (!info) return '';
  return `${normalizePath(file, platform)}|${info.size}|${info.mtimeMs}|${args.join('\0')}`;
}

function quoteWindowsArgument(argument) {
  if (!/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/"/g, '\\"')}"`;
}

/**
 * 护栏 + 命令行组装。不能执行时返回 `{ skip: reason }`；
 * 否则返回 `{ fileName, args, verbatim, exe, key }`（key 为空表示不缓存）。
 */
export function planProbe(exe, args = [], options = {}) {
  const {
    env = process.env,
    platform = process.platform,
    noCache = false
  } = options;

  if (!exe || !isProbeSafe(exe, env, platform)) return { skip: 'skipped' };
  if (isStoreAlias(exe) || isEnvInternal(exe, platform)) return { skip: 'skipped' };
  const extension = path.extname(String(exe)).toLowerCase();
  if (extension === '.ps1') return { skip: 'unsupported_probe' };
  if (extension === '' && isWindowsUnixScript(exe, platform)) return { skip: 'unsupported_probe' };
  if ((extension === '.cmd' || extension === '.bat') && !isWindowsPlatform(platform)) {
    // Unix 上 .cmd/.bat 本身不是可执行格式；必须在 % 模板检查之前拒绝，保持统一状态。
    return { skip: 'unsupported_probe' };
  }
  // 带 %VAR% 的 .cmd/.bat 是模板启动器，cmd.exe 会按环境展开执行别的东西。
  if ((extension === '.cmd' || extension === '.bat') && String(exe).includes('%')) return { skip: 'skipped' };
  // 直接调用执行器时同样要拦住目录 / 0 字节 / 不存在的文件：那是"不可用"，不是"探测失败"。
  const stat = statOrLstat(exe, platform);
  if (!stat || stat.isDirectory() || stat.size === 0) return { skip: 'skipped' };

  const argv = args.map((argument) => String(argument));
  let fileName = exe;
  let spawnArgs = argv;
  let verbatim = false;

  if (extension === '.cmd' || extension === '.bat') {
    // /d 不跑 AutoRun，/s 让外层引号按字面剥掉；整个命令行是一个参数，
    // 因此必须 windowsVerbatimArguments，否则 Node 会再转义一遍引号。
    fileName = env.ComSpec || 'cmd.exe';
    const argPart = argv.map(quoteWindowsArgument).join(' ');
    // /s 只剥最外层一对引号：必须自己再包一层，路径含空格时第一个参数才完整。
    spawnArgs = ['/d', '/s', '/c', `""${exe}"${argPart ? ` ${argPart}` : ''}"`];
    verbatim = true;
  }

  const key = noCache ? '' : probeCacheKey(exe, argv, platform);
  return { skip: '', fileName, args: spawnArgs, verbatim, exe, key };
}

function appendLimited(chunks, chunk) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  const current = chunks.total;
  if (current >= MAX_OUTPUT_BYTES) return;
  const remaining = MAX_OUTPUT_BYTES - current;
  const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
  chunks.parts.push(slice);
  chunks.total += slice.length;
}

function collectedText(chunks) {
  if (!chunks.parts.length) return '';
  return Buffer.concat(chunks.parts, chunks.total).toString('utf8');
}

function killTree(child, platform) {
  if (!child?.pid) return;
  if (isWindowsPlatform(platform)) {
    // .cmd 经 cmd.exe 启动，真正挂住的常是它的子进程：/T 结束整棵树。
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.on('error', () => {});
      killer.unref();
    } catch { /* 没有 taskkill 时退回只结束直接子进程 */ }
    try { child.kill(); } catch { /* 已退出 */ }
    return;
  }
  // Unix：detached 的子进程自成进程组，负 pid 能一次带走整组。
  try { process.kill(-child.pid, 'SIGKILL'); } catch {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

/**
 * 执行一次探测。返回 `{ ok, stdout, stderr, exitCode, reason, cached, launched }`。
 * reason ∈ ok | skipped | unsupported_probe | probe_failed | timeout | cancelled
 */
export async function probeExecutable(exe, args = [], options = {}) {
  const {
    env = process.env,
    platform = process.platform,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
    noCache = false
  } = options;

  const plan = planProbe(exe, args, { env, platform, noCache });
  if (plan.skip) {
    return { ok: false, stdout: '', stderr: '', exitCode: null, reason: plan.skip, cached: false, launched: false };
  }
  if (plan.key) {
    const hit = probeCache.get(plan.key);
    if (hit) {
      probeStats.hits += 1;
      return { ...hit, cached: true };
    }
  }
  if (signal?.aborted) {
    return { ok: false, stdout: '', stderr: '', exitCode: null, reason: 'cancelled', cached: false, launched: false };
  }

  const started = Date.now();
  const result = await new Promise((resolve) => {
    const stdout = { parts: [], total: 0 };
    const stderr = { parts: [], total: 0 };
    let child;
    try {
      child = spawn(plan.fileName, plan.args, {
        env: { ...env, ...MISE_GUARDS },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: plan.verbatim,
        // Unix 下自建进程组，超时才能连孙进程一起结束。
        detached: !isWindowsPlatform(platform)
      });
    } catch {
      probeStats.launches += 1;
      probeStats.probeMs += Date.now() - started;
      resolve({ ok: false, stdout: '', stderr: '', exitCode: null, reason: 'probe_failed', cached: false, launched: true });
      return;
    }

    probeStats.launches += 1;
    let settled = false;
    let timedOut = false;
    let exitCode = null;
    let graceTimer = null;

    const finish = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (signal) signal.removeEventListener?.('abort', onAbort);
      const elapsed = Date.now() - started;
      probeStats.probeMs += elapsed;
      if (reason === 'timeout') probeStats.timeouts += 1;
      resolve({
        ok: reason === 'ok',
        stdout: collectedText(stdout),
        stderr: collectedText(stderr),
        exitCode,
        reason,
        cached: false,
        launched: true
      });
    };

    const onAbort = () => {
      killTree(child, platform);
      finish('cancelled');
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, platform);
      finish('timeout');
    }, Math.max(1, timeoutMs));

    if (signal) signal.addEventListener?.('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk) => appendLimited(stdout, chunk));
    child.stderr?.on('data', (chunk) => appendLimited(stderr, chunk));
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    child.on('error', () => finish('probe_failed'));
    child.on('close', (code) => {
      exitCode = code;
      finish(timedOut ? 'timeout' : 'ok');
    });
    child.on('exit', (code) => {
      // 进程退出了但孙进程还占着管道时不能无限等：留一个小窗口收尾。
      exitCode = code;
      if (!settled) graceTimer = setTimeout(() => finish(timedOut ? 'timeout' : 'ok'), STREAM_GRACE_MS);
    });
  });

  if (plan.key && result.launched) {
    probeCache.set(plan.key, result);
    if (probeCache.size > PROBE_CACHE_LIMIT) {
      const oldest = probeCache.keys().next().value;
      if (oldest !== undefined) probeCache.delete(oldest);
    }
  }
  return result;
}

// tools.json 里的 versionPattern 是 .NET 正则（PCRE 前缀 (?m)），要剥掉并转成 JS flag。
export function toJsPattern(source, flags = '') {
  let body = String(source ?? '');
  let extraFlags = '';
  const prefix = /^\(\?([imsx]+)\)/.exec(body);
  if (prefix) {
    // JS 没有 x（忽略空白）模式，遇到就放弃前缀而不是猜。
    if (!prefix[1].includes('x')) {
      extraFlags = prefix[1].replace(/[^ims]/g, '');
      body = body.slice(prefix[0].length);
    }
  }
  for (const flag of extraFlags) if (!flags.includes(flag)) flags += flag;
  return new RegExp(body, flags);
}

function toolAdapter(name) {
  const { tools } = loadToolsConfig();
  return tools?.[name] ?? tools?.[canonicalToolName(name)] ?? null;
}

export function getProbeArguments(name) {
  const adapter = toolAdapter(name);
  const probes = adapter?.probe;
  // 每个参数组必须完整保留：扁平化会把多参数探测拆坏。
  if (Array.isArray(probes) && probes.length) {
    return probes.every((group) => Array.isArray(group)) ? probes : [probes];
  }
  return [['--version']];
}

function extractVersion(text, adapter) {
  const pattern = adapter?.versionPattern ?? DEFAULT_VERSION_PATTERN;
  let regex;
  try {
    regex = toJsPattern(pattern);
  } catch {
    regex = toJsPattern(DEFAULT_VERSION_PATTERN);
  }
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (DEFAULT_ERROR_LINE.test(line)) continue;
    const match = regex.exec(line);
    if (!match) continue;
    return match[1] ?? match[0];
  }
  return '';
}

/**
 * 探测一个可执行文件的版本（与 Get-ExeVersion 同口径：退出码非 0 视为失败，
 * 成功时取 stdout + stderr 的前若干非空行，逐行套 versionPattern）。
 * 返回 `''` 表示没有得到可识别的版本。
 */
export async function probeVersion(exe, options = {}) {
  const {
    env = process.env,
    platform = process.platform,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
    toolName = ''
  } = options;

  // 与 Get-ExeVersion 相同的前置护栏：不做这些检查就 spawn 会把"不可用"报成"探测失败"。
  if (!exe) return '';
  const extension = path.extname(String(exe)).toLowerCase();
  if (extension === '.ps1') return '';
  if (isShimPath(exe, env, platform) || isStoreAlias(exe) || isEnvInternal(exe, platform)) return '';
  const info = fileIdentity(exe);
  if (!info || info.size === 0) return '';

  const name = toolName || canonicalToolName(path.basename(String(exe), extension));
  const adapter = toolAdapter(name);

  for (const group of getProbeArguments(name)) {
    const probe = await probeExecutable(exe, group, { env, platform, timeoutMs, signal });
    if (!probe.launched || probe.exitCode !== 0) continue;
    const text = `${probe.stdout}\n${probe.stderr}`.split(/\r?\n/).filter((line) => line.trim()).slice(0, 4).join('\n');
    if (!text.trim()) continue;
    const version = extractVersion(text, adapter);
    if (version) return version;
  }
  return '';
}

// 版本探测的"预热"计划：只取第一组参数，与 Get-ExeVersionProbeJob 一致
// （后备参数只在第一组失败后串行补跑，进程数不变）。
export function probePlanFor(exe, env = process.env, platform = process.platform) {
  if (!exe) return null;
  const extension = path.extname(String(exe)).toLowerCase();
  const name = canonicalToolName(path.basename(String(exe), extension));
  const args = getProbeArguments(name)[0] ?? ['--version'];
  const plan = planProbe(exe, args, { env, platform });
  if (plan.skip) return null;
  return { exe, args };
}

/**
 * 并行预热探测缓存。护栏、去重、查缓存都在派发之前完成；
 * 返回实际派发的作业数。`throttle <= 1` 时不做任何事（随后串行探测行为不变）。
 */
export async function probeBatch(jobs, options = {}) {
  const {
    env = process.env,
    platform = process.platform,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
    throttle = getDefaultThrottle()
  } = options;

  if (!Array.isArray(jobs) || !jobs.length || throttle <= 1) return 0;

  const queued = new Set();
  const plans = [];
  for (const job of jobs) {
    if (!job?.exe) continue;
    const args = Array.isArray(job.args) ? job.args : [job.args ?? '--version'];
    const plan = planProbe(job.exe, args, { env, platform });
    if (plan.skip || !plan.key) continue;
    if (queued.has(plan.key) || probeCache.has(plan.key)) continue;
    queued.add(plan.key);
    plans.push({ exe: job.exe, args });
  }
  if (!plans.length) return 0;

  const width = Math.max(1, Math.min(Number(throttle) || 1, plans.length));
  let cursor = 0;
  const worker = async () => {
    while (cursor < plans.length) {
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      const plan = plans[index];
      await probeExecutable(plan.exe, plan.args, { env, platform, timeoutMs, signal });
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  return plans.length;
}

export const PROBE_DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
export const PROBE_MAX_OUTPUT_BYTES = MAX_OUTPUT_BYTES;
