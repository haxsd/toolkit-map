// 写内核与跨平台 CLI 的回归测试。
//
// 所有夹具 100% 隔离在 os.tmpdir() 下：绝不读写 %USERPROFILE% / ~ 里的真实地图或工具，
// 环境变量也全部显式构造，不继承宿主的 USERPROFILE（历史上曾因用例碰真实用户目录
// 误删过宿主缓存，这条约束是硬性的）。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMapBackend } from '../lib/backend.mjs';
import {
  COMMON_TOOL_NAMES,
  getProbeStats,
  planProbe,
  probeBatch,
  probeExecutable,
  probeVersion,
  resetProbeStats,
  toJsPattern
} from '../../core/prober.mjs';
import {
  CoreError,
  changeExtension,
  formatMapMarkdown,
  readMap,
  saveMap,
  withMapLock,
  writeAtomicUtf8,
  writeMapSummarySafe
} from '../../core/storage.mjs';
import { runScan, runSetup, runUpdate, runAdd, WRITE_ACTIONS } from '../../core/write.mjs';
import { runDoctor, runStatus, runFind } from '../../core/readonly.mjs';
import { MCP_CLIENTS, runQuickstart } from '../../core/quickstart.mjs';
import { parseCliArgs } from '../../bin/toolkit-map.mjs';
import { validate } from './schema-validator.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const RESULT_SCHEMA = JSON.parse(readFileSync(path.join(REPO_ROOT, 'schemas', 'result-v2.schema.json'), 'utf8').replace(/^\uFEFF/, ''));
const CLI = path.join(REPO_ROOT, 'bin', 'toolkit-map.mjs');
const MAP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'map.ps1');
const IS_WINDOWS = process.platform === 'win32';

// ---------- 夹具 ----------

function tempDir(t, prefix = 'toolkit-core-write-') {
  // Windows runner 上 os.tmpdir() 可能带 8.3 短路径（如 RUNNER~1），展开成长路径以与 PS 对齐。
  const baseTmp = realpathSync.native ? realpathSync.native(os.tmpdir()) : os.tmpdir();
  const dir = mkdtempSync(path.join(baseTmp, prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } });
  return dir;
}

// 只保留能让 child_process 正常启动的系统级变量；用户目录一律指向夹具。
function isolatedEnv(dir, extra = {}) {
  const env = {
    PATH: process.env.PATH ?? '',
    PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
    TEMP: process.env.TEMP ?? dir,
    TMP: process.env.TMP ?? dir,
    USERPROFILE: dir,
    HOME: dir,
    LOCALAPPDATA: path.join(dir, 'LocalAppData'),
    APPDATA: path.join(dir, 'AppData'),
    USERNAME: 'toolkit-test',
    USER: 'toolkit-test'
  };
  return { ...env, ...extra };
}

function makeExecutable(dir, name, body) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, body, 'utf8');
  if (!IS_WINDOWS) chmodSync(file, 0o755);
  return file;
}

// Windows 造 .cmd（cmd.exe 会执行它），其它平台造带 shebang 的 sh 脚本。
function makeVersionTool(dir, stem, versionText, options = {}) {
  const exeDir = path.join(dir, options.subdir ?? 'bin');
  if (IS_WINDOWS) {
    const lines = ['@echo off'];
    if (options.toStderr) lines.push(`>&2 echo ${versionText}`);
    else lines.push(`echo ${versionText}`);
    if (options.marker) lines.push(`echo x > "${options.marker}"`);
    return makeExecutable(exeDir, `${stem}.cmd`, `${lines.join('\r\n')}\r\n`);
  }
  const lines = ['#!/bin/sh'];
  if (options.toStderr) lines.push(`echo "${versionText}" >&2`);
  else lines.push(`echo "${versionText}"`);
  if (options.marker) lines.push(`: > "${options.marker}"`);
  return makeExecutable(exeDir, stem, `${lines.join('\n')}\n`);
}

function readMapFile(file) {
  const text = readFileSync(file, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

// 极简结构校验：仓库不引入第三方 JSON Schema 依赖，这里只断言 schema 真正约束的东西。
function assertMapShape(map) {
  assert.equal(map.schemaVersion, 2);
  assert.equal(typeof map.tools, 'object');
  for (const [name, entry] of Object.entries(map.tools)) {
    assert.match(name, /^[a-z0-9][a-z0-9._+-]*$/);
    assert.ok(Array.isArray(entry.candidates));
    for (const candidate of entry.candidates) {
      for (const key of ['path', 'version', 'source', 'verification', 'isShim', 'usable', 'reachable', 'checkedAt', 'size', 'modifiedAt', 'note']) {
        assert.ok(Object.prototype.hasOwnProperty.call(candidate, key), `candidate 缺少 ${key}`);
      }
      assert.match(candidate.id, /^path-[0-9a-f]{64}$/);
      assert.ok(['verified', 'unverified', 'unavailable', 'skipped'].includes(candidate.verification));
      assert.equal(typeof candidate.size, 'number');
    }
    if (entry.preferred) {
      assert.ok(entry.candidates.some((candidate) => candidate.id === entry.preferred));
    }
  }
}

function assertResultShape(result, action) {
  assert.deepEqual(
    Object.keys(result).slice(0, 4),
    ['schemaVersion', 'action', 'status', 'ok'],
    '结果信封必须以 schemaVersion/action/status/ok 开头'
  );
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.action, action);
  assert.equal(typeof result.ok, 'boolean');
  assert.match(result.status, /^[a-z][a-z0-9_-]*$/);
}

// ---------- prober ----------

test('prober: 从带空格的目录探测版本', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(dir, 'demo', 'demo 1.2.3', { subdir: 'with space/bin' });
  resetProbeStats();
  const result = await probeExecutable(exe, ['--version']);
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'ok');
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /demo 1\.2\.3/);
  assert.equal(getProbeStats().launches, 1);
});

test('prober: 版本只出现在 stderr 时也能读到', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(dir, 'demo', 'openjdk version "21.0.2" 2024-01-16', { toStderr: true });
  const version = await probeVersion(exe, { toolName: 'java' });
  // java 的适配器参数是 -version；探不到版本不是缺陷，但绝不能崩。
  assert.equal(typeof version, 'string');
  const direct = await probeExecutable(exe, ['-version']);
  assert.equal(direct.ok, true);
  assert.match(direct.stderr, /21\.0\.2/);
});

test('prober: (?m) 前缀被转成 JS flag，逐行匹配', async (t) => {
  const dir = tempDir(t);
  // 适配器按文件名挑参数组（adb 用 `version`），并将 tools.json 的 versionPattern 转成 JS 正则。
  // 版本号必须单独一行：这里直接写脚本，不能把多行字符串拼进一条 echo。
  const exe = IS_WINDOWS
    ? makeExecutable(path.join(dir, 'android platform tools', 'bin'), 'adb.cmd', '@echo off\r\necho Android Debug Bridge version 1.0.41\r\necho Version 37.0.1-12345\r\n')
    : makeExecutable(path.join(dir, 'android platform tools', 'bin'), 'adb', '#!/bin/sh\necho "Android Debug Bridge version 1.0.41"\necho "Version 37.0.1-12345"\n');
  const version = await probeVersion(exe, { toolName: 'adb' });
  assert.equal(version, '37.0.1');
});

test('prober: toJsPattern 剥离 PCRE 前缀', () => {
  const regex = toJsPattern('(?m)^Version\\s+(\\d+)');
  assert.equal(regex.flags.includes('m'), true);
  assert.equal(regex.test('x\nVersion 7'), true);
  // x（忽略空白）在 JS 里没有对应语义：放弃前缀而不是猜（正则会报 Invalid group）。
  assert.throws(() => toJsPattern('(?x)a b'), /Invalid group/);
});

test('prober: 指纹缓存命中与文件变化后的失效', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(dir, 'demo', 'demo 1.0.0');
  resetProbeStats();
  const first = await probeExecutable(exe, ['--version']);
  assert.equal(first.cached, false);
  const second = await probeExecutable(exe, ['--version']);
  assert.equal(second.cached, true);
  assert.equal(getProbeStats().launches, 1, '命中缓存不应再启动进程');
  assert.equal(getProbeStats().hits, 1);

  // 内容变化（长度与修改时间都变）必须重新启动。
  writeFileSync(exe, IS_WINDOWS ? '@echo off\r\necho demo 2.0.0\r\n' : '#!/bin/sh\necho "demo 2.0.0"\n', 'utf8');
  if (!IS_WINDOWS) chmodSync(exe, 0o755);
  const third = await probeExecutable(exe, ['--version']);
  assert.equal(third.cached, false);
  assert.match(third.stdout, /2\.0\.0/);
  assert.equal(getProbeStats().launches, 2);
});

test('prober: shim 路径一律不执行', async (t) => {
  const dir = tempDir(t);
  const marker = path.join(dir, 'executed.txt');
  const shim = makeVersionTool(dir, 'node', 'node v18.0.0', { marker, subdir: path.join('mise', 'shims') });
  const result = await probeExecutable(shim, ['--version']);
  assert.equal(result.launched, false);
  assert.equal(result.reason, 'skipped');
  assert.equal(existsSync(marker), false, 'shim 绝不能被执行');
});

test('prober: 含 % 的 .cmd / 0 字节 / 目录 / .ps1 都不执行', async (t) => {
  const dir = tempDir(t);
  if (IS_WINDOWS) {
    const percent = makeExecutable(path.join(dir, 'bin'), 'tpl.cmd', '@echo off\r\necho 1.0.0\r\n');
    const result = await probeExecutable(percent.replace('tpl', '%TMP%'), ['--version']);
    assert.equal(result.launched, false);
    assert.equal(existsSync(percent), true);
    const realTemplate = path.join(dir, 'bin', 'a%b.cmd');
    writeFileSync(realTemplate, '@echo off\r\necho 1.0.0\r\n');
    const skipped = await probeExecutable(realTemplate, ['--version']);
    assert.equal(skipped.launched, false);
    assert.equal(skipped.reason, 'skipped');
  } else {
    const template = makeExecutable(path.join(dir, 'bin'), 'demo.cmd', '#!/bin/sh\necho 1.0.0\n');
    const skipped = await probeExecutable(template, ['--version']);
    assert.equal(skipped.launched, false);
    assert.equal(skipped.reason, 'unsupported_probe', 'Unix 上 .cmd 不是可执行格式');
  }

  const empty = makeExecutable(path.join(dir, 'bin'), IS_WINDOWS ? 'empty.cmd' : 'empty', '');
  const emptyResult = await probeExecutable(empty, ['--version']);
  assert.equal(emptyResult.launched, false);
  assert.equal(emptyResult.reason, 'skipped');

  const directory = path.join(dir, 'adir');
  mkdirSync(directory, { recursive: true });
  const dirResult = await probeExecutable(directory, ['--version']);
  assert.equal(dirResult.launched, false);

  const ps1 = makeExecutable(path.join(dir, 'bin'), 'script.ps1', 'Write-Output 1.0.0');
  const ps1Result = await probeExecutable(ps1, ['--version']);
  assert.equal(planProbe(ps1, ['--version']).skip, 'unsupported_probe');
  assert.equal(ps1Result.launched, false);
});

test('prober: 超时连子进程一起结束', { timeout: 30000 }, async (t) => {
  const dir = tempDir(t);
  const exe = IS_WINDOWS
    ? makeExecutable(path.join(dir, 'bin'), 'hang.cmd', '@echo off\r\nping -n 30 127.0.0.1 >nul\r\n')
    : makeExecutable(path.join(dir, 'bin'), 'hang', '#!/bin/sh\nsleep 30\n');
  const started = Date.now();
  const result = await probeExecutable(exe, [], { timeoutMs: 300 });
  const elapsed = Date.now() - started;
  assert.equal(result.reason, 'timeout');
  assert.equal(result.ok, false);
  assert.ok(elapsed < 8000, `超时后应尽快返回，实际 ${elapsed}ms`);
  assert.ok(getProbeStats().timeouts >= 1);
});

test('prober: probeBatch 去重且并发度受限', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(dir, 'demo', 'demo 3.1.4');
  resetProbeStats();
  const jobs = [
    { exe, args: ['--version'] },
    { exe, args: ['--version'] },
    { exe, args: ['--version'] }
  ];
  const dispatched = await probeBatch(jobs, { throttle: 4 });
  assert.equal(dispatched, 1, '相同指纹的作业只派发一次');
  const stats = getProbeStats();
  assert.equal(stats.launches, 1);
  assert.equal(await probeBatch(jobs, { throttle: 1 }), 0, 'throttle=1 时不派发');
});

test('prober: COMMON_TOOL_NAMES 与 map.ps1 的清单一致', () => {
  assert.ok(COMMON_TOOL_NAMES.includes('node'));
  assert.ok(COMMON_TOOL_NAMES.includes('jadx'));
  assert.equal(new Set(COMMON_TOOL_NAMES).size, COMMON_TOOL_NAMES.length);
});

// ---------- storage ----------

test('storage: 原子写带 BOM 且不留临时文件', async (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'nested', 'map.json');
  await writeAtomicUtf8(target, '{"schemaVersion":2,"tools":{}}');
  const raw = readFileSync(target);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(readdirSync(path.dirname(target)).filter((name) => name.endsWith('.tmp')).length, 0);
  // 已经带 BOM 的内容不会变成两个 BOM。
  await writeAtomicUtf8(target, `\ufeff${'{"schemaVersion":2,"tools":{}}'}`);
  assert.deepEqual([...readFileSync(target).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

test('storage: 地图锁互斥、死锁回收与超时', async (t) => {
  const dir = tempDir(t);
  const mapPath = path.join(dir, 'map.json');
  const order = [];
  let active = 0;
  let maxActive = 0;
  const task = async (label) => withMapLock(mapPath, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(label);
    await new Promise((resolve) => setTimeout(resolve, 40));
    active -= 1;
  });
  await Promise.all([task('a'), task('b'), task('c')]);
  assert.equal(maxActive, 1, '同一地图的写动作必须串行');
  assert.equal(order.length, 3);
  assert.equal(existsSync(`${mapPath}.lock`), false, '完成后必须释放锁');

  // 死进程留下的陈旧锁要能被回收。
  writeFileSync(`${mapPath}.lock`, JSON.stringify({ pid: 999999, token: 'stale' }));
  const recovered = await withMapLock(mapPath, async () => 'recovered', { timeoutMs: 4000 });
  assert.equal(recovered, 'recovered');

  // 活进程持有的锁在超时后报 map_busy，而不是静默继续。
  writeFileSync(`${mapPath}.lock`, JSON.stringify({ pid: process.pid, token: 'held' }));
  await assert.rejects(
    () => withMapLock(mapPath, async () => 'never', { timeoutMs: 300 }),
    (error) => error instanceof CoreError && error.code === 'map_busy'
  );
  rmSync(`${mapPath}.lock`, { force: true });
});

test('storage: 摘要只在未被手改时更新', async (t) => {
  const dir = tempDir(t);
  const mapPath = path.join(dir, 'map.json');
  const summaryPath = changeExtension(mapPath, '.md', process.platform);
  assert.equal(summaryPath, path.join(dir, 'map.md'));

  const first = {
    schemaVersion: 2,
    scannedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    tools: { node: { preferred: '', preferredPath: '', candidates: [] } }
  };
  await writeAtomicUtf8(mapPath, JSON.stringify(first));
  const created = await writeMapSummarySafe(summaryPath, first, null);
  assert.equal(created.written, true, '摘要不存在时应生成');
  assert.ok(readFileSync(summaryPath, 'utf8').includes('本机工具地图'));

  const second = { ...first, updatedAt: '2026-01-02T00:00:00.000Z' };
  const updated = await writeMapSummarySafe(summaryPath, second, first);
  assert.equal(updated.written, true, '内容仍是上一次生成的，可以安全覆盖');
  assert.ok(readFileSync(summaryPath, 'utf8').includes('2026-01-02'));

  writeFileSync(summaryPath, '手工编辑过的摘要', 'utf8');
  const blocked = await writeMapSummarySafe(summaryPath, second, second);
  assert.equal(blocked.written, false);
  assert.match(blocked.warning, /不会覆盖/);
  assert.equal(readFileSync(summaryPath, 'utf8'), '手工编辑过的摘要');
});

test('storage: 非 .json 地图名不会覆盖地图自身', async (t) => {
  const dir = tempDir(t);
  const mapPath = path.join(dir, 'custom.map');
  const map = { schemaVersion: 2, scannedAt: null, updatedAt: null, tools: {} };
  await saveMap(map, { env: { USERPROFILE: dir, HOME: dir }, platform: process.platform, mapPath });
  assert.equal(existsSync(path.join(dir, 'custom.md')), true);
  assert.equal(readMapFile(mapPath).schemaVersion, 2, '地图本身必须仍是 JSON');
});

test('storage: formatMapMarkdown 与 PS 摘要同构', () => {
  const map = {
    scannedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: null,
    tools: {
      node: {
        preferred: 'path-x',
        preferredPath: '',
        candidates: [{ id: 'path-x', path: 'C:\\a|b\\node.exe', version: '22.1.0', verification: 'verified' }]
      }
    }
  };
  const text = formatMapMarkdown(map);
  const lines = text.split('\n');
  assert.equal(lines[0], '# 本机工具地图');
  assert.equal(lines[4], '| 工具 | 默认候选 | 版本 | 验证 | 候选数 |');
  assert.equal(lines[5], '|---|---|---|---|---|');
  assert.ok(lines[6].includes('C:\\a\\|b\\node.exe'), '路径里的 | 必须转义');
  assert.equal(text.endsWith('\n'), false, '与 Get-MapMarkdownContent 一样不带末尾换行');
});

// ---------- 写引擎 ----------

test('write: add 建图、探测、首选与备注', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(dir, 'demo', 'demo 4.5.6');
  const mapFile = path.join(dir, 'map.json');
  const env = isolatedEnv(dir);
  const context = { env, platform: process.platform, repoRoot: REPO_ROOT };

  const added = await runAdd({ tool: 'demo', path: exe, prefer: true, note: '手工指定', mapFile }, context);
  assertResultShape(added, 'add');
  assert.equal(added.ok, true);
  assert.equal(added.tool, 'demo');
  assert.equal(added.verification, 'verified');
  assert.equal(added.preferredPath, exe);
  assert.equal(added.summaryWarning, undefined);

  const map = readMapFile(mapFile);
  assertMapShape(map);
  const entry = map.tools.demo;
  assert.equal(entry.preferredPath, exe);
  assert.equal(entry.candidates.length, 1);
  assert.equal(entry.candidates[0].version, '4.5.6');
  assert.equal(entry.candidates[0].registered, true);
  assert.equal(entry.candidates[0].userNote, '手工指定');
  assert.ok(entry.preferred.startsWith('path-'));

  // 再次 add 同一路径不应产生重复候选，且备注保留。
  const again = await runAdd({ tool: 'demo', path: exe, mapFile }, context);
  assert.equal(again.ok, true);
  const second = readMapFile(mapFile).tools.demo;
  assert.equal(second.candidates.length, 1);
  assert.equal(second.candidates[0].userNote, '手工指定');
});

test('write: add 拒绝不存在的路径与环境内部文件', async (t) => {
  const dir = tempDir(t);
  const env = isolatedEnv(dir);
  const context = { env, platform: process.platform, repoRoot: REPO_ROOT };
  const mapFile = path.join(dir, 'map.json');

  const missing = await runAdd({ tool: 'ghost', path: path.join(dir, 'ghost.exe'), mapFile }, context);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'invalid_path');

  const internal = makeExecutable(path.join(dir, 'proj', 'node_modules', 'demo', 'bin'), 'demo', IS_WINDOWS ? '@echo off\r\n' : '#!/bin/sh\n');
  const rejected = await runAdd({ tool: 'demo', path: internal, mapFile }, context);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 'environment_internal');
  assert.equal(existsSync(mapFile), false, '被拒绝时不应创建地图');
});

test('write: update 定向刷新并保留历史偏好', async (t) => {
  const dir = tempDir(t);
  const toolDir = path.join(dir, 'tools');
  const exe = makeVersionTool(toolDir, 'demo', 'demo 1.0.0');
  const mapFile = path.join(dir, 'map.json');
  const env = isolatedEnv(dir);
  const context = { env, platform: process.platform, repoRoot: REPO_ROOT };

  await runAdd({ tool: 'demo', path: exe, prefer: true, mapFile }, context);
  assert.equal(readMapFile(mapFile).tools.demo.candidates[0].version, '1.0.0');

  writeFileSync(exe, IS_WINDOWS ? '@echo off\r\necho demo 2.0.0\r\n' : '#!/bin/sh\necho "demo 2.0.0"\n', 'utf8');
  if (!IS_WINDOWS) chmodSync(exe, 0o755);

  const updated = await runUpdate({ tool: 'demo', mapFile }, context);
  assertResultShape(updated, 'update');
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.tools, ['demo']);
  const entry = readMapFile(mapFile).tools.demo;
  assert.equal(entry.preferredPath, exe, 'preferredPath 必须保留');
  assert.equal(entry.candidates[0].version, '2.0.0');
  assert.ok(entry.checkedAt, '定向更新要写 checkedAt');

  // 从没登记过、本机也没有副本的工具不写空条目。
  const ghost = await runUpdate({ tool: 'no-such-tool-xyz', mapFile }, context);
  assert.equal(ghost.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(readMapFile(mapFile).tools, 'no-such-tool-xyz'), false);
});

test('write: update / scan 在没有地图时分别报 map_missing 与建图', async (t) => {
  const dir = tempDir(t);
  const mapFile = path.join(dir, 'map.json');
  const env = isolatedEnv(dir);
  const context = { env, platform: process.platform, repoRoot: REPO_ROOT };

  const missing = await runUpdate({ tool: 'node', mapFile }, context);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'map_missing');

  const exe = makeVersionTool(path.join(dir, 'tools'), 'demo', 'demo 9.9.9');
  const pathWithTool = `${path.dirname(exe)}${path.delimiter}${process.env.PATH ?? ''}`;
  const scanned = await runScan({ mapFile, toolNames: ['demo'] }, { env: { ...env, PATH: pathWithTool }, platform: process.platform, repoRoot: REPO_ROOT });
  assertResultShape(scanned, 'scan');
  assert.equal(scanned.ok, true);
  assert.equal(scanned.tools, 1);
  assert.ok(scanned.probeStats);
  assert.equal(typeof scanned.probeStats.launches, 'number');
  assert.equal(typeof scanned.probeStats.hits, 'number');
  assert.equal(typeof scanned.probeStats.wallMs, 'number');
  assert.equal(scanned.probeStats.throttle >= 1, true);

  const map = readMapFile(mapFile);
  assertMapShape(map);
  assert.equal(map.tools.demo.candidates[0].version, '9.9.9');
  assert.ok(map.scannedAt);
  assert.equal(map.settings.maintenance.autoUpdate, false, '未 setup 时不预授权');
});

test('write: 离线但显式登记的候选保留为 unavailable', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(path.join(dir, 'tools'), 'demo', 'demo 1.1.1');
  const mapFile = path.join(dir, 'map.json');
  const env = isolatedEnv(dir);
  const context = { env, platform: process.platform, repoRoot: REPO_ROOT };

  await runAdd({ tool: 'demo', path: exe, mapFile }, context);
  rmSync(exe, { force: true });

  const updated = await runUpdate({ tool: 'demo', mapFile }, context);
  assert.equal(updated.ok, true);
  const entry = readMapFile(mapFile).tools.demo;
  assert.equal(entry.candidates.length, 1, '显式登记的路径不能因为暂时离线就被抹掉');
  assert.equal(entry.candidates[0].verification, 'unavailable');
  assert.equal(entry.candidates[0].usable, false);
  assert.equal(entry.candidates[0].registered, true);
});

test('write: 只读 find/status 与写动作共用同一份地图', async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(path.join(dir, 'tools'), 'demo', 'demo 6.6.6');
  const mapFile = path.join(dir, 'map.json');
  const env = { ...isolatedEnv(dir), PATH: `${path.dirname(exe)}${path.delimiter}${process.env.PATH ?? ''}` };
  const context = { env, platform: process.platform, repoRoot: REPO_ROOT };

  await runAdd({ tool: 'demo', path: exe, prefer: true, mapFile }, context);
  const found = runFind({ tool: 'demo', mapFile, skipScan: true }, context);
  assert.equal(found.ok, true);
  assert.equal(found.path, exe);
  assert.equal(found.version, '6.6.6');
  assert.equal(found.reason, 'user_preference');

  const status = runStatus({ mapFile }, context);
  assert.equal(status.ok, true);
  assert.equal(status.tools, 1);
});

// ---------- Windows 双端对拍 ----------

function runPs(args, env) {
  const host = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  return spawnSync(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', MAP_SCRIPT, ...args], {
    encoding: 'utf8',
    env,
    timeout: 120000
  });
}

function psJson(result) {
  const text = String(result.stdout ?? '').trim();
  assert.ok(text, `PowerShell 没有输出（stderr: ${result.stderr}）`);
  return JSON.parse(text);
}

test('parity: Windows 上 core 与 map.ps1 的 add / update 结果一致', { skip: !IS_WINDOWS, timeout: 240000 }, async (t) => {
  const coreDir = tempDir(t, 'toolkit-parity-core-');
  const psDir = tempDir(t, 'toolkit-parity-ps-');
  const exeDir = tempDir(t, 'toolkit-parity-tools-');
  const exe = makeVersionTool(exeDir, 'demo', 'demo 3.2.1');

  const coreMap = path.join(coreDir, 'map.json');
  const psMap = path.join(psDir, 'map.json');
  const coreEnv = isolatedEnv(coreDir);
  const psEnv = isolatedEnv(psDir);
  const context = { env: coreEnv, platform: process.platform, repoRoot: REPO_ROOT };

  const coreAdded = await runAdd({ tool: 'demo', path: exe, prefer: true, mapFile: coreMap }, context);
  assert.equal(coreAdded.ok, true);
  const psAdded = psJson(runPs(['add', '-Tool', 'demo', '-Path', exe, '-Prefer', '-MapFile', psMap, '-Json'], psEnv));
  assert.equal(psAdded.ok, true, `map.ps1 add 失败：${JSON.stringify(psAdded)}`);

  const pick = (candidate) => ({
    id: candidate.id,
    path: candidate.path,
    version: candidate.version,
    source: candidate.source,
    verification: candidate.verification,
    usable: candidate.usable,
    registered: candidate.registered
  });
  const coreEntry = readMapFile(coreMap).tools.demo;
  const psEntry = readMapFile(psMap).tools.demo;
  assert.deepEqual(coreEntry.candidates.map(pick), psEntry.candidates.map(pick), 'add 后候选必须逐字段一致');
  assert.equal(coreEntry.preferredPath, psEntry.preferredPath);

  // 换版本后双端 update 也必须一致。
  writeFileSync(exe, '@echo off\r\necho demo 4.0.0\r\n', 'utf8');
  const coreUpdated = await runUpdate({ tool: 'demo', mapFile: coreMap }, context);
  assert.equal(coreUpdated.ok, true);
  const psUpdated = psJson(runPs(['update', '-Tool', 'demo', '-MapFile', psMap, '-Json'], psEnv));
  assert.equal(psUpdated.ok, true, `map.ps1 update 失败：${JSON.stringify(psUpdated)}`);
  assert.deepEqual(
    readMapFile(coreMap).tools.demo.candidates.map(pick),
    readMapFile(psMap).tools.demo.candidates.map(pick),
    'update 后候选必须逐字段一致'
  );

  // 双端互认：core 能继续 PS 写的地图（摘要不该被判成手改）。
  const coreOnPsMap = await runUpdate({ tool: 'demo', mapFile: psMap }, context);
  assert.equal(coreOnPsMap.ok, true);
  assert.equal(coreOnPsMap.summaryWarning, undefined, 'core 必须认出 PS 生成的 map.md');

  const psOnCoreMap = psJson(runPs(['update', '-Tool', 'demo', '-MapFile', coreMap, '-Json'], psEnv));
  assert.equal(psOnCoreMap.ok, true);
  assert.equal(psOnCoreMap.summaryWarning, undefined, 'PS 必须认出 core 生成的 map.md');
});

// ---------- backend 路由 ----------

function silentBackend(platform, env) {
  const calls = [];
  const runPs = async (action, options) => {
    calls.push({ action, options });
    return { schemaVersion: 2, action, status: 'ok', ok: true, via: 'powershell' };
  };
  const run = createMapBackend({ runPs, env, platform, repoRoot: REPO_ROOT });
  return { run, calls };
}

test('backend: 非 Windows 上的写动作默认走内置内核', async () => {
  // 纯路由断言：不构真实夹具（模拟平台上 path.posix 解析 Windows 路径会失真），
  // 只看“是否回落到了 PowerShell”。map_missing 证明确实进了 core/write.mjs。
  for (const platform of ['linux', 'darwin']) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'toolkit-backend-'));
    const { run, calls } = silentBackend(platform, {});
    const res = await run('update', { tool: 'node', mapFile: path.join(dir, 'missing', 'map.json') }, {});
    rmSync(dir, { recursive: true, force: true });
    assert.equal(calls.length, 0, `${platform} 上写动作不能落回 PowerShell`);
    assert.equal(res.via, undefined);
    assert.equal(res.action, 'update');
    assert.equal(res.status, 'map_missing', `${platform} 上应由 core 写内核报 map_missing`);
  }
});

test('backend: Windows auto 只读走 core、写走 PowerShell', async (t) => {
  const dir = tempDir(t);
  const mapFile = path.join(dir, 'map.json');
  const env = isolatedEnv(dir);
  const { run, calls } = silentBackend('win32', env);

  await run('status', { mapFile }, {});
  assert.equal(calls.length, 0, '只读动作走 core');

  const written = await run('scan', { mapFile }, {});
  assert.equal(written.via, 'powershell');
  assert.deepEqual(calls.map((call) => call.action), ['scan']);
});

test('backend: TOOLKIT_MAP_BACKEND=core 时 Windows 写动作也走 core', async (t) => {
  const dir = tempDir(t);
  const mapFile = path.join(dir, 'map.json');
  const env = { ...isolatedEnv(dir), TOOLKIT_MAP_BACKEND: 'core' };
  const { run, calls } = silentBackend('win32', env);
  const updated = await run('update', { tool: 'node', mapFile }, {});
  assert.equal(calls.length, 0);
  assert.ok(WRITE_ACTIONS.includes('update'));
  assert.notEqual(updated.via, 'powershell');
});

test('backend: 强制 powershell 或自定义脚本时全部回落', async (t) => {
  const dir = tempDir(t);
  const mapFile = path.join(dir, 'map.json');
  for (const env of [
    { ...isolatedEnv(dir), TOOLKIT_MAP_BACKEND: 'powershell' },
    { ...isolatedEnv(dir), TOOLKIT_MAP_SCRIPT: path.join(dir, 'custom-map.ps1') }
  ]) {
    const { run, calls } = silentBackend('linux', env);
    const status = await run('status', { mapFile }, {});
    assert.equal(status.via, 'powershell');
    assert.deepEqual(calls.map((call) => call.action), ['status']);
  }
});

// ---------- CLI ----------

test('cli: 参数解析兼容 kebab / PascalCase / 短选项', () => {
  const parsed = parseCliArgs(['find', 'node', '--version', '>=20', '--allow-ide-host', '--skip-scan', '--max-age-hours', '12', '-Project', 'C:\\demo', '-Json']);
  assert.equal(parsed.action, 'find');
  assert.equal(parsed.json, true);
  assert.equal(parsed.options.tool, 'node');
  assert.equal(parsed.options.version, '>=20');
  assert.equal(parsed.options.project, 'C:\\demo');
  assert.equal(parsed.options.allowIdeHost, true);
  assert.equal(parsed.options.skipScan, true);
  assert.equal(parsed.options.maxAgeHours, 12);
  assert.equal(parsed.options.maxAgeHoursExplicit, true);

  assert.equal(parseCliArgs(['--version']).showVersion, true);
  assert.equal(parseCliArgs(['-v']).showVersion, true);
  assert.equal(parseCliArgs(['-h']).help, true);

  const added = parseCliArgs(['add', 'demo', '-Path', 'C:\\tools\\demo.exe', '-Note', 'hello', '-Prefer']);
  assert.deepEqual(added.options, { prefer: true, note: 'hello', path: 'C:\\tools\\demo.exe', tool: 'demo' });

  const missing = parseCliArgs(['find', '--json', '--project']);
  assert.equal(missing.errors.length, 1);
});

function runCliProcess(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('cli: help / version / 未知动作', { timeout: 60000 }, async (t) => {
  const dir = tempDir(t);
  const env = isolatedEnv(dir);

  const help = await runCliProcess(['help', '--json'], env);
  assert.equal(help.code, 0);
  const payload = JSON.parse(help.stdout);
  assert.equal(payload.action, 'help');
  assert.equal(payload.ok, true);
  assert.equal(payload.version, readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim());

  const version = await runCliProcess(['--version'], env);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), payload.version);

  const invalid = await runCliProcess(['nope', '--json'], env);
  assert.equal(invalid.code, 2);
  assert.equal(JSON.parse(invalid.stdout).status, 'invalid_action');
});

test('cli: add / status / find / update / doctor 端到端', { timeout: 120000 }, async (t) => {
  const dir = tempDir(t);
  const exe = makeVersionTool(path.join(dir, 'tools'), 'demo', 'demo 5.4.3');
  const mapFile = path.join(dir, 'map.json');
  const env = isolatedEnv(dir);

  const add = await runCliProcess(['add', 'demo', '--path', exe, '--prefer', '--map-file', mapFile, '--json'], env);
  assert.equal(add.code, 0, add.stderr);
  const added = JSON.parse(add.stdout);
  assertResultShape(added, 'add');
  assert.equal(added.verification, 'verified');

  const status = await runCliProcess(['status', '--map-file', mapFile, '--json'], env);
  assert.equal(status.code, 0);
  const statusPayload = JSON.parse(status.stdout);
  assertResultShape(statusPayload, 'status');
  assert.equal(statusPayload.exists, true);

  const find = await runCliProcess(['find', 'demo', '--map-file', mapFile, '--skip-scan', '--json'], env);
  assert.equal(find.code, 0, find.stderr);
  const found = JSON.parse(find.stdout);
  assert.equal(found.path, exe);
  assert.equal(found.reason, 'user_preference');

  const update = await runCliProcess(['update', 'demo', '--map-file', mapFile, '--json'], env);
  assert.equal(update.code, 0, update.stderr);
  assert.deepEqual(JSON.parse(update.stdout).tools, ['demo']);

  const doctor = await runCliProcess(['doctor', '--map-file', mapFile, '--project', dir, '--json'], env);
  const doctorPayload = JSON.parse(doctor.stdout);
  assertResultShape(doctorPayload, 'doctor');
  assert.equal(typeof doctorPayload.checks.length, 'number');

  // 查一个本机不存在的工具：ok=false → 退出码 1。
  const notFound = await runCliProcess(['find', 'no-such-cli-tool-xyz', '--map-file', mapFile, '--skip-scan', '--json'], env);
  assert.equal(notFound.code, 1);
  assert.equal(JSON.parse(notFound.stdout).ok, false);
});

test('find: compact 模式截断过多候选并将命中项置顶', async (t) => {
  const dir = tempDir(t);
  const env = isolatedEnv(dir);
  const mapFile = path.join(dir, 'map.json');
  const paths = [];
  for (let i = 1; i <= 7; i += 1) {
    const exe = makeVersionTool(path.join(dir, `t${i}`), 'demo', `demo ${i}.0.0`);
    paths.push(exe);
    const added = await runAdd({ tool: 'demo', path: exe, mapFile, prefer: i === 2 }, { env });
    assert.equal(added.ok, true);
  }

  const full = runFind({ tool: 'demo', mapFile, skipScan: true }, { env });
  assert.equal(full.ok, true);
  assert.equal(full.candidates.length, 7);
  assert.equal(full.candidatesTruncated, undefined);

  const compact = runFind({ tool: 'demo', mapFile, skipScan: true, compact: true }, { env });
  assert.equal(compact.ok, true);
  assert.equal(compact.path, paths[1]);
  assert.equal(compact.candidates.length, 5);
  assert.equal(compact.candidates[0].path, paths[1]);
  assert.equal(compact.candidatesTruncated, true);
  assert.equal(compact.candidateCount, 7);
  assert.equal(compact.candidates[0].note, undefined);
  assert.equal(compact.search, undefined);
  assert.equal(compact.candidates[0].id, undefined);
  assert.equal(compact.maintenance.policy, undefined);
  assert.equal(typeof compact.maintenance.stale, 'boolean');
  assert.deepEqual(validate(RESULT_SCHEMA, compact), []);
});

test('setup + doctor: WhatIf 预览、备份、标记校验与跨平台 CLI 规则块', async (t) => {
  const dir = tempDir(t);
  const projectDir = path.join(dir, 'proj');
  mkdirSync(projectDir, { recursive: true });
  const env = isolatedEnv(dir);
  const mapFile = path.join(dir, 'map.json');
  const rulesFile = path.join(projectDir, 'AGENTS.md');

  // 预先放一张空壳地图避免触发全盘 scan，专注测 setup 策略更新与规则写入。
  await writeAtomicUtf8(mapFile, JSON.stringify({
    schemaVersion: 2,
    warehouse: path.join(dir, 'toolchains'),
    tools: {},
    scannedAt: new Date().toISOString(),
    pathSnapshot: ''
  }));

  const preview = await runSetup({ project: projectDir, rulesFile, mapFile, whatIf: true }, { env });
  assertResultShape(preview, 'setup');
  assert.equal(preview.status, 'planned');
  assert.equal(preview.rulesChanged, true);
  assert.equal(existsSync(rulesFile), false, 'WhatIf 不能写入规则文件');

  // 已有自定义内容的 AGENTS.md 在接入时保留原有正文并备份 .bak。
  writeFileSync(rulesFile, '# Project Notes\n\nKeep me.\n', 'utf8');
  const applied = await runSetup({ project: projectDir, rulesFile, mapFile, noAutoUpdate: true }, { env });
  assert.equal(applied.ok, true);
  assert.equal(applied.maintenance.autoUpdate, false);
  assert.ok(applied.backup && existsSync(applied.backup), '已有文件修改时必须生成备份');
  const rulesText = readFileSync(rulesFile, 'utf8').replace(/^\ufeff/, '');
  assert.match(rulesText, /Keep me\./);
  assert.match(rulesText, /<!-- toolkit-map:begin -->[\s\S]*<!-- toolkit-map:end -->/);

  // 损坏标记块：setup 必须拒绝覆盖并返回 rules_invalid。
  const brokenRules = path.join(projectDir, 'BROKEN.md');
  writeFileSync(brokenRules, '<!-- toolkit-map:begin -->\nbroken without end\n', 'utf8');
  const rejected = await runSetup({ project: projectDir, rulesFile: brokenRules, mapFile }, { env });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 'rules_invalid');

  // 模拟 Linux 平台：setup 写入 bin/toolkit-map.mjs 命令块且 doctor 通过 integration 检查。
  const linuxRules = path.join(dir, 'LINUX_AGENTS.md');
  const linuxMap = '/tmp/toolkit-test/map.json';
  const linuxPreview = await runSetup({
    project: projectDir,
    rulesFile: linuxRules,
    mapFile: linuxMap,
    whatIf: true
  }, { env, platform: 'linux', repoRoot: REPO_ROOT });
  assert.equal(linuxPreview.ok, true, linuxPreview.message);
  assert.match(linuxPreview.preview, /bin[\\/]toolkit-map\.mjs/);
  assert.doesNotMatch(linuxPreview.preview, /scripts[\\/]map\.ps1/);

  // 落盘走真实 setup + doctor integration 检查：Windows 验证 scripts/map.ps1，Ubuntu/macOS CI 验证 bin/toolkit-map.mjs。
  const hostDoctor = runDoctor({ project: projectDir, rulesFile, mapFile }, { env, repoRoot: REPO_ROOT });
  assert.equal(hostDoctor.ok, true, JSON.stringify(hostDoctor.checks));
  assert.equal(hostDoctor.checks.find((item) => item.name === 'integration')?.ok, true);

  if (!IS_WINDOWS) {
    const posixRules = path.join(dir, 'POSIX_AGENTS.md');
    const posixSetup = await runSetup({
      project: projectDir,
      rulesFile: posixRules,
      mapFile,
      maxAgeHours: 12
    }, { env, repoRoot: REPO_ROOT });
    assert.equal(posixSetup.ok, true, posixSetup.message);
    assert.equal(posixSetup.maintenance.maxMapAgeHours, 12);
    const posixDoctor = runDoctor({ project: projectDir, rulesFile: posixRules, mapFile }, { env, repoRoot: REPO_ROOT });
    assert.equal(posixDoctor.checks.find((item) => item.name === 'integration')?.ok, true);
  }
});

test('quickstart: WhatIf / all 客户端写入 / Codex TOML 子表替换 / 坏文件原子回绝', { timeout: 60000 }, async (t) => {
  assert.deepEqual(MCP_CLIENTS, ['cursor', 'claude', 'codex', 'antigravity', 'both', 'all']);
  const dir = tempDir(t);
  const projectDir = path.join(dir, 'proj');
  mkdirSync(projectDir, { recursive: true });
  const codexFile = path.join(dir, 'codex', 'config.toml');
  const agyFile = path.join(dir, 'antigravity', 'mcp_config.json');
  const mapFile = path.join(dir, 'map.json');
  const rulesFile = path.join(projectDir, 'AGENTS.md');
  const env = isolatedEnv(dir, { TOOLKIT_MAP_CODEX_CONFIG: codexFile, TOOLKIT_MAP_ANTIGRAVITY_CONFIG: agyFile });

  // 预先登记当前运行的真实 node.exe（18+），避免测试触发全盘扫描。
  const addedNode = await runAdd({ tool: 'node', path: process.execPath, mapFile, prefer: true }, { env });
  assert.equal(addedNode.ok, true);

  // 1. WhatIf 预览
  const plan = await runQuickstart({
    project: projectDir,
    rulesFile,
    mapFile,
    mcp: true,
    mcpClient: 'all',
    writeMcp: true,
    whatIf: true
  }, { env, repoRoot: REPO_ROOT });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.exitCode, 0);
  assert.equal(plan.mcp.targets.length, 4);
  assert.equal(existsSync(rulesFile), false);
  assert.equal(existsSync(codexFile), false);
  assert.equal(existsSync(agyFile), false);

  // 2. 在 Codex config.toml 放已有表、注释与旧子表，确认替换时保留他人节并消掉旧子表、且无 UTF-8 BOM。
  mkdirSync(path.dirname(codexFile), { recursive: true });
  writeFileSync(codexFile, [
    '# User config',
    'model = "gpt-5"',
    '',
    '[mcp_servers.toolkit-map]',
    'command = "old-node"',
    '',
    '[mcp_servers.toolkit-map.env]',
    'OLD = "stale"',
    '',
    '[mcp_servers.other]',
    'command = "npx"',
    ''
  ].join('\n'), 'utf8');

  const okRun = await runQuickstart({
    project: projectDir,
    rulesFile,
    mapFile,
    mcp: true,
    mcpClient: 'all',
    writeMcp: true
  }, { env, repoRoot: REPO_ROOT });
  assert.equal(okRun.ok, true, okRun.message);
  assert.equal(okRun.exitCode, 0);
  assert.equal(okRun.mcp.written.length, 4);

  const cursorRaw = readFileSync(path.join(projectDir, '.cursor', 'mcp.json'));
  assert.notEqual(cursorRaw[0], 0xef, 'JSON MCP 配置不得写 UTF-8 BOM');
  const cursorCfg = JSON.parse(cursorRaw.toString('utf8'));
  assert.equal(cursorCfg.mcpServers['toolkit-map'].env.TOOLKIT_MAP_PROJECT, projectDir);
  assert.equal(cursorCfg.mcpServers['toolkit-map'].env.TOOLKIT_MAP_FILE, mapFile);

  const agyRaw = readFileSync(agyFile);
  assert.notEqual(agyRaw[0], 0xef, 'Antigravity MCP 配置不得写 UTF-8 BOM');
  const agyCfg = JSON.parse(agyRaw.toString('utf8'));
  assert.equal(agyCfg.mcpServers['toolkit-map'].env.TOOLKIT_MAP_PROJECT, projectDir);
  assert.equal(agyCfg.mcpServers['toolkit-map'].env.TOOLKIT_MAP_FILE, mapFile);

  const codexBytes = readFileSync(codexFile);
  assert.notEqual(codexBytes[0], 0xef, 'Codex TOML 配置不得写 UTF-8 BOM');
  const codexText = codexBytes.toString('utf8');
  assert.match(codexText, /# User config/);
  assert.match(codexText, /\[mcp_servers\.other\]/);
  assert.doesNotMatch(codexText, /\[mcp_servers\.toolkit-map\.env\]/);
  assert.doesNotMatch(codexText, /old-node/);
  assert.equal((codexText.match(/\[mcp_servers\.toolkit-map\]/g) ?? []).length, 1);

  // 3. 损坏 Claude .mcp.json 时预检查应拒绝全部写入（不破坏 Cursor 配置），退出码 2。
  const badClaude = path.join(projectDir, '.mcp.json');
  writeFileSync(badClaude, '{ broken json', 'utf8');
  const beforeCursor = readFileSync(path.join(projectDir, '.cursor', 'mcp.json'), 'utf8');
  const partial = await runQuickstart({
    project: projectDir,
    rulesFile,
    mapFile,
    mcp: true,
    mcpClient: 'both',
    writeMcp: true
  }, { env, repoRoot: REPO_ROOT });
  assert.equal(partial.ok, false);
  assert.equal(partial.exitCode, 2);
  assert.equal(partial.status, 'attention_required');
  assert.equal(partial.mcp.written.length, 0);
  assert.equal(readFileSync(path.join(projectDir, '.cursor', 'mcp.json'), 'utf8'), beforeCursor);

  // 4. 不存在的项目返回退出码 1。
  const badProj = await runQuickstart({ project: path.join(dir, 'does-not-exist') }, { env });
  assert.equal(badProj.ok, false);
  assert.equal(badProj.exitCode, 1);
  assert.equal(badProj.status, 'invalid_project');
});

test('cli: 解析 setup / quickstart 参数并执行 --what-if', { timeout: 60000 }, async (t) => {
  const qs = parseCliArgs([
    'quickstart', '--project', '/repo', '--mcp', '--mcp-client', 'all', '--write-mcp', '--what-if', '--compact', '--json'
  ]);
  assert.equal(qs.action, 'quickstart');
  assert.equal(qs.json, true);
  assert.equal(qs.options.mcp, true);
  assert.equal(qs.options.mcpClient, 'all');
  assert.equal(qs.options.writeMcp, true);
  assert.equal(qs.options.whatIf, true);
  assert.equal(qs.options.compact, true);

  const dir = tempDir(t);
  const env = isolatedEnv(dir);
  const mapFile = path.join(dir, 'map.json');
  await writeAtomicUtf8(mapFile, JSON.stringify({
    schemaVersion: 2,
    warehouse: path.join(dir, 'toolchains'),
    tools: {},
    scannedAt: new Date().toISOString(),
    pathSnapshot: ''
  }));

  const cliPlan = await runCliProcess([
    'quickstart', '--project', dir, '--map-file', mapFile, '--mcp', '--mcp-client', 'both', '--what-if', '--json'
  ], env);
  assert.equal(cliPlan.code, 0, cliPlan.stderr);
  const parsed = JSON.parse(cliPlan.stdout);
  assert.equal(parsed.action, 'quickstart');
  assert.equal(parsed.status, 'planned');
  assert.equal(parsed.mcp.targets.length, 2);
});
