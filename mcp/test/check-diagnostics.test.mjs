// v2.5.0 新增能力：跨平台诊断告警（core/diagnostics.mjs）与项目预检（check）。
//
// 所有夹具 100% 隔离在 os.tmpdir() 下，环境变量显式构造，
// 绝不读写 %USERPROFILE% / ~ 里的真实地图。

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeScanWarnings } from '../../core/diagnostics.mjs';
import { runCheck, runDoctor, runFind, runRedactedSummary } from '../../core/readonly.mjs';
import { runScan } from '../../core/write.mjs';
import { saveMap } from '../../core/storage.mjs';
import { isWindowsUnixScript } from '../../core/classifier.mjs';
import { planProbe } from '../../core/prober.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const CLI = path.join(REPO_ROOT, 'bin', 'toolkit-map.mjs');
const IS_WINDOWS = process.platform === 'win32';
const PATH_SEP = IS_WINDOWS ? ';' : ':';
const EXE_EXT = IS_WINDOWS ? '.exe' : '';

function tempDir(t, prefix = 'toolkit-check-') {
  const base = realpathSync.native ? realpathSync.native(os.tmpdir()) : os.tmpdir();
  const dir = mkdtempSync(path.join(base, prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } });
  return dir;
}

// 与诊断引擎同口径的假时间戳：只要 size/modifiedAt 与磁盘一致，地图里的 verified 就被认可。
function candidateFor(file, version, extra = {}) {
  const { size, mtimeMs } = statOf(file);
  return {
    id: `path-${'0'.repeat(64)}`,
    path: file,
    version,
    source: 'warehouse',
    verification: 'verified',
    usable: true,
    reachable: true,
    isShim: false,
    size,
    modifiedAt: new Date(mtimeMs).toISOString(),
    note: '',
    checkedAt: new Date().toISOString(),
    ...extra
  };
}

function statOf(file) {
  const info = statSync(file);
  return { size: info.size, mtimeMs: info.mtimeMs };
}

function makeExe(dir, stem) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, stem + EXE_EXT);
  writeFileSync(file, `#!/bin/sh\necho "${stem} 1.0.0"\n`);
  if (!IS_WINDOWS) chmodSync(file, 0o755);
  return file;
}

function envFor(dir, extra = {}) {
  return {
    PATH: '',
    PATHEXT: '.EXE;.CMD',
    USERPROFILE: dir,
    HOME: dir,
    LOCALAPPDATA: path.join(dir, 'LocalAppData'),
    APPDATA: path.join(dir, 'AppData'),
    USERNAME: 'toolkit-test',
    USER: 'toolkit-test',
    // 隔离全局配置：macOS/Linux 上 getDeclarations 会读 $XDG_CONFIG_HOME/mise/config.toml，
    // 不指定的话会落到运行器真实的 ~/.config，测试就受宿主环境影响。
    XDG_CONFIG_HOME: path.join(dir, '.config'),
    MISE_DATA_DIR: path.join(dir, 'mise-data'),
    MISE_CONFIG_DIR: path.join(dir, 'mise-config'),
    ...extra
  };
}

function kindsOf(warnings) {
  return warnings.map((warning) => warning.kind).sort();
}

function runCliProcess(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// ---------- computeScanWarnings ----------

test('diagnostics: 干净环境不产生告警', () => {
  const warnings = computeScanWarnings({ tools: {}, declarations: [], env: envFor(path.join(os.tmpdir(), 'x')), platform: process.platform });
  assert.deepEqual(warnings, []);
});

test('diagnostics: STUB 只在命令解析到 Store 别名时触发', () => {
  const alias = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.EXE';
  const warnings = computeScanWarnings({
    tools: {},
    declarations: [],
    env: { PATH: 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps', PATHEXT: '.EXE' },
    platform: 'win32'
  });
  // 目录里并没有真文件，findPathCommand 找不到任何东西：不应凭空产生 STUB。
  assert.equal(warnings.filter((warning) => warning.kind === 'STUB').length, 0);
  assert.ok(alias.includes('WindowsApps'));
});

test('diagnostics: PATH_ORDER 报告 PATH 先赢但不满足声明的副本', (t) => {
  const dir = tempDir(t);
  const good = makeExe(path.join(dir, 'tools', 'node22'), 'node');
  const bad = makeExe(path.join(dir, 'tools', 'node16'), 'node');
  const tools = { node: { candidates: [candidateFor(good, '22.1.0'), candidateFor(bad, '16.0.0')] } };
  const declarations = [{ scope: 'project', path: path.join(dir, '.nvmrc'), tools: { node: '22' }, unsupported: [] }];
  const warnings = computeScanWarnings({
    tools,
    declarations,
    env: envFor(dir, { PATH: [path.dirname(bad), path.dirname(good)].join(PATH_SEP) }),
    platform: process.platform
  });
  const pathOrder = warnings.filter((warning) => warning.kind === 'PATH_ORDER');
  assert.equal(pathOrder.length, 1, JSON.stringify(warnings));
  assert.equal(pathOrder[0].tool, 'node');
  assert.match(pathOrder[0].message, /22\.1\.0/);

  // 反例：PATH 上先赢的就是满足要求的那份。
  const clean = computeScanWarnings({
    tools,
    declarations,
    env: envFor(dir, { PATH: [path.dirname(good), path.dirname(bad)].join(PATH_SEP) }),
    platform: process.platform
  });
  assert.equal(clean.filter((warning) => warning.kind === 'PATH_ORDER').length, 0);
});

test('diagnostics: SHADOWED 只在多份可用副本且部分不在 PATH 上时触发', (t) => {
  const dir = tempDir(t);
  const visible = makeExe(path.join(dir, 'a'), 'demo');
  const hidden = makeExe(path.join(dir, 'b'), 'demo');
  const tools = { demo: { candidates: [candidateFor(visible, '1.0.0'), candidateFor(hidden, '2.0.0')] } };
  const warnings = computeScanWarnings({ tools, declarations: [], env: envFor(dir, { PATH: path.dirname(visible) }), platform: process.platform });
  const shadowed = warnings.filter((warning) => warning.kind === 'SHADOWED');
  assert.equal(shadowed.length, 1, JSON.stringify(warnings));
  assert.match(shadowed[0].detail, /b/);

  // 反例：唯一副本。
  const single = computeScanWarnings({
    tools: { demo: { candidates: [candidateFor(visible, '1.0.0')] } },
    declarations: [],
    env: envFor(dir, { PATH: path.dirname(visible) }),
    platform: process.platform
  });
  assert.equal(single.filter((warning) => warning.kind === 'SHADOWED').length, 0);
});

test('diagnostics: MISSING 报告声明要求但没有任何可用副本的工具', (t) => {
  const dir = tempDir(t);
  const declarations = [{ scope: 'project', path: path.join(dir, 'mise.toml'), tools: { ruby: '>=3.0' }, unsupported: [] }];
  const warnings = computeScanWarnings({ tools: {}, declarations, env: envFor(dir), platform: process.platform });
  const missing = warnings.filter((warning) => warning.kind === 'MISSING');
  assert.equal(missing.length, 1, JSON.stringify(warnings));
  assert.equal(missing[0].tool, 'ruby');

  // 反例：地图里有满足要求的可用副本。
  const ok = makeExe(path.join(dir, 'ruby'), 'ruby');
  const satisfied = computeScanWarnings({
    tools: { ruby: { candidates: [{ ...candidateFor(ok, '3.2.2'), source: 'system' }] } },
    declarations,
    env: envFor(dir),
    platform: process.platform
  });
  assert.equal(satisfied.filter((warning) => warning.kind === 'MISSING').length, 0);

  // 反例：无法判定的表达式（厂商前缀之外）不冒充 MISSING。
  const unsupported = computeScanWarnings({
    tools: {},
    declarations: [{ scope: 'project', path: path.join(dir, '.ruby-version'), tools: { ruby: 'truffleruby+graalvm-24.0' }, unsupported: [] }],
    env: envFor(dir),
    platform: process.platform
  });
  assert.equal(unsupported.filter((warning) => warning.kind === 'MISSING').length, 0);
});

test('diagnostics: UNDECLARED 只在 package.json engines 单独出现时触发', (t) => {
  const dir = tempDir(t);
  const pkg = path.join(dir, 'package.json');
  writeFileSync(pkg, '{"engines":{"node":">=20"}}');
  const warnings = computeScanWarnings({
    tools: {},
    declarations: [{ scope: 'project', path: pkg, tools: { node: '>=20' }, unsupported: [] }],
    env: envFor(dir),
    platform: process.platform
  });
  // 空地图 + 仅有 engines 时，MISSING 与 UNDECLARED 同时出现是合理行为，
  // 这里只关心 UNDECLARED 本身的目标与内容。
  const undeclared = warnings.filter((warning) => warning.kind === 'UNDECLARED');
  assert.equal(undeclared.length, 1, JSON.stringify(warnings));
  assert.equal(undeclared[0].tool, 'node');
  assert.match(undeclared[0].message, />=20/);

  // 反例：项目另有 .nvmrc 这类专用声明。
  const withNvmrc = computeScanWarnings({
    tools: {},
    declarations: [
      { scope: 'project', path: path.join(dir, '.nvmrc'), tools: { node: '20' }, unsupported: [] },
      { scope: 'project', path: pkg, tools: { node: '>=20' }, unsupported: [] }
    ],
    env: envFor(dir),
    platform: process.platform
  });
  assert.equal(withNvmrc.filter((warning) => warning.kind === 'UNDECLARED').length, 0);
});

test('diagnostics: PATH_DIRT 报告重复条目', (t) => {
  const dir = tempDir(t);
  const warnings = computeScanWarnings({
    tools: {},
    declarations: [],
    env: envFor(dir, { PATH: [`${dir}${path.sep}a`, `${dir}${path.sep}a`].join(PATH_SEP) }),
    platform: process.platform
  });
  const dirt = warnings.filter((warning) => warning.kind === 'PATH_DIRT');
  assert.equal(dirt.length, 1, JSON.stringify(warnings));
  assert.match(dirt[0].message, /重复/);

  // 反例：唯一的 PATH 条目。
  const clean = computeScanWarnings({
    tools: {},
    declarations: [],
    env: envFor(dir, { PATH: `${dir}${path.sep}a` }),
    platform: process.platform
  });
  assert.equal(clean.filter((warning) => warning.kind === 'PATH_DIRT').length, 0);
});

test('diagnostics: runScan 把告警写进 censusSummary，doctor bundle 与 summary resource 脱敏透出', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  // 用不存在的合成工具名：真实工具名（ruby/node/...）在 macOS 上会撞到 Homebrew
  // （core/discovery.mjs 固定扫 /opt/homebrew 与 /usr/local），runScan 会正确发现它而不报 MISSING。
  const ABSENT = 'toolkit-absent-demo';
  writeFileSync(path.join(project, 'mise.toml'), `[tools]\n${ABSENT} = ">=9.0"\n`);
  const mapFile = path.join(dir, 'map.json');
  const env = envFor(dir);

  const scanned = await runScan({ project, mapFile, toolNames: [ABSENT] }, { env, platform: process.platform });
  assert.equal(scanned.action, 'scan');
  const map = JSON.parse(readFileSync(mapFile, 'utf8').replace(/^\uFEFF/, ''));
  const warnings = map.censusSummary.warnings;
  assert.ok(Array.isArray(warnings));
  assert.ok(warnings.some((warning) => warning.kind === 'MISSING' && warning.tool === ABSENT), JSON.stringify(warnings));

  const doctor = runDoctor({ mapFile, project, bundle: true }, { env, platform: process.platform });
  const bundleWarnings = doctor.bundle.map.warnings;
  assert.ok(bundleWarnings.some((warning) => warning.kind === 'MISSING'));

  const summary = runRedactedSummary({ mapFile }, { env, platform: process.platform });
  assert.ok(summary.warnings.some((warning) => warning.kind === 'MISSING'));
  assert.equal(JSON.stringify(summary).includes(dir), false, 'summary resource 不应包含本机绝对路径');
});

// ---------- runCheck ----------

function writeMapFor(mapFile, tools) {
  return saveMap({
    schemaVersion: 2,
    warehouse: path.join(path.dirname(mapFile), 'toolchains'),
    tools,
    scannedAt: new Date().toISOString(),
    pathSnapshot: '',
    settings: { maintenance: { autoUpdate: true, autoScan: false, maxMapAgeHours: 24, configured: true } }
  }, { mapFile, platform: process.platform, env: envFor(path.dirname(mapFile)) });
}

test('check: 全部满足时 ok 且逐工具给出绝对路径', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'mise.toml'), '[tools]\nnode = ">=18"\n');
  const exe = makeExe(path.join(dir, 'tools', 'node'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, { node: { candidates: [candidateFor(exe, '22.5.1')], preferredPath: '' } });

  const result = runCheck({ project, mapFile }, { env: envFor(dir), platform: process.platform });
  assert.equal(result.action, 'check');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.summary, { total: 1, ok: 1, failed: 0, mismatch: 0, missing: 0, unsupported: 0 });
  assert.equal(result.items[0].tool, 'node');
  assert.equal(result.items[0].path, exe);
  assert.equal(result.items[0].reason, 'requirement_match');
  assert.ok(Array.isArray(result.declarations));
  assert.equal(result.declarations[0].tools.node, '>=18');
});

test('check: 版本不符 / 找不到副本时返回 attention_required', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'mise.toml'), '[tools]\nnode = "22"\npython = ">=3.12"\n');
  const oldNode = makeExe(path.join(dir, 'tools', 'node16'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, { node: { candidates: [candidateFor(oldNode, '16.20.2')], preferredPath: '' } });

  const result = runCheck({ project, mapFile, skipScan: true }, { env: envFor(dir), platform: process.platform });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'attention_required');
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.failed, 2);
  assert.equal(result.summary.mismatch, 1);
  assert.equal(result.summary.missing, 1);
  const byTool = Object.fromEntries(result.items.map((item) => [item.tool, item]));
  assert.equal(byTool.node.status, 'version_mismatch');
  assert.equal(byTool.python.status, 'not_found');
  assert.equal(result.maintenance.required, true);
});

test('check: 没有声明时是 ok / total 0，compact 省略 hint 与 pathDefault', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'empty');
  mkdirSync(project, { recursive: true });
  const exe = makeExe(path.join(dir, 'tools', 'node'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, { node: { candidates: [candidateFor(exe, '22.5.1')], preferredPath: '' } });

  const empty = runCheck({ project, mapFile }, { env: envFor(dir), platform: process.platform });
  assert.equal(empty.ok, true);
  assert.equal(empty.status, 'ok');
  assert.equal(empty.summary.total, 0);
  assert.deepEqual(empty.items, []);

  writeFileSync(path.join(project, 'mise.toml'), '[tools]\nnode = ">=18"\n');
  const compact = runCheck({ project, mapFile, compact: true }, { env: envFor(dir), platform: process.platform });
  assert.equal(compact.ok, true);
  assert.equal(compact.items[0].hint, undefined);
  assert.equal(compact.items[0].pathDefault, undefined);

  const full = runCheck({ project, mapFile }, { env: envFor(dir), platform: process.platform });
  assert.equal(typeof full.items[0].pathDefault, 'string');
});

test('check: 失败的条目带 hint 与维护提示；整个声明读不懂时整体报 requirement_unsupported', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, {});

  writeFileSync(path.join(project, 'mise.toml'), '[tools]\nnode = [ "22"\n');
  const broken = runCheck({ project, mapFile }, { env: envFor(dir), platform: process.platform });
  assert.equal(broken.status, 'attention_required');
  assert.equal(broken.ok, false);
  // 声明里同时留下 node 的"读不懂"和整文件级的 *，两者都算 requirement_unsupported。
  assert.ok(broken.summary.unsupported >= 1, JSON.stringify(broken.summary));
  assert.ok(broken.items.some((item) => item.status === 'requirement_unsupported'));
  assert.ok(broken.items.some((item) => /声明/.test(item.hint ?? '')), JSON.stringify(broken.items));

  // 可读的 .nvmrc + 损坏的 mise.toml：两者都必须出现在结果里。
  writeFileSync(path.join(project, '.nvmrc'), '22\n');
  const mixed = runCheck({ project, mapFile, skipScan: true }, { env: envFor(dir), platform: process.platform });
  assert.equal(mixed.ok, false);
  assert.ok(mixed.summary.unsupported >= 1, JSON.stringify(mixed.summary));
  assert.ok(mixed.items.some((item) => item.tool === 'node'));
});

test('check: 不存在的项目报 invalid_project，缺少地图报 map_missing', (t) => {
  const dir = tempDir(t);
  const mapFile = path.join(dir, 'map.json');
  const invalid = runCheck({ project: path.join(dir, 'nope'), mapFile }, { env: envFor(dir), platform: process.platform });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 'invalid_project');

  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const missing = runCheck({ project, mapFile }, { env: envFor(dir), platform: process.platform });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'map_missing');
});

test('check: 纯只读且足够快（不执行任何候选）', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'mise.toml'), '[tools]\nnode = ">=18"\n');
  const exe = makeExe(path.join(dir, 'tools', 'node'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, { node: { candidates: [candidateFor(exe, '22.5.1')], preferredPath: '' } });

  const env = envFor(dir);
  const started = process.hrtime.bigint();
  const result = runCheck({ project, mapFile, skipScan: true }, { env, platform: process.platform });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(result.ok, true);
  assert.ok(elapsedMs < 200, `check 用了 ${elapsedMs.toFixed(1)} ms`);
});

test('cli: check 端到端（JSON 与人类可读输出）', { timeout: 60000 }, async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'mise.toml'), '[tools]\nnode = ">=18"\n');
  const exe = makeExe(path.join(dir, 'tools', 'node'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, { node: { candidates: [candidateFor(exe, '22.5.1')], preferredPath: '' } });

  const env = envFor(dir, { PATH: `${path.dirname(exe)}${PATH_SEP}` });
  const json = await runCliProcess(['check', '--project', project, '--map-file', mapFile, '--json'], env);
  assert.equal(json.code, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.action, 'check');
  assert.equal(payload.ok, true);
  assert.equal(payload.summary.ok, 1);

  const human = await runCliProcess(['check', '--project', project, '--map-file', mapFile], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /check: ok/);
  assert.match(human.stdout, /node/);

  const help = await runCliProcess(['help', '--json'], env);
  assert.ok(JSON.parse(help.stdout).actions.includes('check'));
});


// ---------- v2.5.x 真实调用驱动的增强 ----------

test('check: monorepo 与 Tauri 子项目声明被发现，vendor 等目录被跳过', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(path.join(project, 'apps', 'desktop'), { recursive: true });
  mkdirSync(path.join(project, 'apps', 'devin', 'vendor', 'demo'), { recursive: true });
  writeFileSync(path.join(project, 'Cargo.toml'), '[workspace]\nmembers = [\n  "apps/desktop/src-tauri"\n]\n');
  writeFileSync(path.join(project, 'apps', 'desktop', 'package.json'), JSON.stringify({ engines: { node: '>=22.12.0' } }));
  writeFileSync(path.join(project, 'apps', 'devin', 'vendor', 'demo', 'package.json'), JSON.stringify({ engines: { node: '>=12' } }));
  const exe = makeExe(path.join(dir, 'tools', 'node'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await writeMapFor(mapFile, { node: { candidates: [candidateFor(exe, '24.15.0')], preferredPath: '' } });

  const result = runCheck({ project, mapFile, skipScan: true }, { env: envFor(dir), platform: process.platform });
  assert.equal(result.ok, true, JSON.stringify(result));
  const subItem = result.items.find((item) => item.requirement?.scope === 'subproject');
  assert.ok(subItem, JSON.stringify(result.items));
  assert.equal(subItem.tool, 'node');
  assert.equal(subItem.requirement.version, '>=22.12.0');
  assert.match(subItem.requirement.source.replace(/\\/g, '/'), /apps\/desktop\/package\.json$/);
  assert.equal(result.declarations.some((d) => /vendor/i.test(d.path)), false, JSON.stringify(result.declarations));
  assert.equal(result.declarations.some((d) => /apps[\\/]desktop[\\/]package\.json$/i.test(d.path)), true);
});

test('windows: 无后缀 Unix 脚本与 .ps1 被跳过，旧 codex-runtimes 记录重分类为 ide-host', async (t) => {
  // 非 Windows 上该判定必须是 no-op，不能误杀正常的 #! 可执行脚本。
  assert.equal(isWindowsUnixScript('/tmp/bin/npm', 'linux'), false);
  if (!IS_WINDOWS) return;

  const dir = tempDir(t);
  const bin = path.join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const npmUnix = path.join(bin, 'npm');
  writeFileSync(npmUnix, '#!/bin/sh\necho 11.0.0\n');
  const npmCmd = path.join(bin, 'npm.cmd');
  writeFileSync(npmCmd, '@echo off\r\necho 11.0.0\r\n');
  const ps1 = path.join(bin, 'tool.ps1');
  writeFileSync(ps1, 'Write-Output 1.0.0');
  // npm 是 node 启动器：给同目录一个 node.exe 伴生，让护栏走到 Windows Unix 脚本判定分支。
  writeFileSync(path.join(bin, 'node.exe'), 'MZfake');
  assert.equal(isWindowsUnixScript(npmUnix), true);
  assert.equal(isWindowsUnixScript(npmCmd), false);
  assert.equal(planProbe(npmUnix, ['--version'], { env: envFor(dir, { PATH: bin }), platform: 'win32' }).skip, 'unsupported_probe');

  const mapFile = path.join(dir, 'map.json');
  const goneCodex = path.join(dir, '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'bin', 'fallback', 'pnpm.cmd');
  const legacyCandidate = {
    id: `path-${'1'.repeat(64)}`,
    path: goneCodex,
    version: '11.25.0',
    source: 'manual',
    verification: 'verified',
    usable: true,
    reachable: false,
    isShim: false,
    size: 123,
    modifiedAt: new Date().toISOString(),
    note: '',
    checkedAt: new Date().toISOString()
  };
  await saveMap({
    schemaVersion: 2,
    warehouse: path.join(dir, 'toolchains'),
    tools: {
      npm: {
        candidates: [
          { ...candidateFor(npmCmd, '11.0.0'), source: 'system' },
          { ...candidateFor(npmUnix, ''), source: 'system', verification: 'unverified' }
        ],
        preferredPath: ''
      },
      tool: {
        candidates: [{ ...candidateFor(ps1, ''), source: 'system', verification: 'unverified' }],
        preferredPath: ''
      },
      pnpm: { candidates: [legacyCandidate], preferredPath: '' }
    },
    scannedAt: new Date().toISOString(),
    pathSnapshot: '',
    settings: { maintenance: { autoUpdate: false, autoScan: false, maxMapAgeHours: 168, configured: true } }
  }, { mapFile, platform: process.platform, env: envFor(dir) });

  const env = envFor(dir, { PATH: bin });
  const npmFind = runFind({ tool: 'npm', mapFile, project: dir, skipScan: true }, { env, platform: process.platform });
  assert.equal(npmFind.ok, true, JSON.stringify(npmFind));
  assert.equal(npmFind.maintenance.pending.count, 0, JSON.stringify(npmFind.maintenance));
  const unixView = npmFind.candidates.find((candidate) => candidate.path === npmUnix);
  assert.equal(unixView.verification, 'skipped');

  const ps1Find = runFind({ tool: 'tool', mapFile, project: dir, skipScan: true }, { env, platform: process.platform });
  assert.equal(ps1Find.candidates.find((candidate) => candidate.path === ps1).verification, 'skipped');

  const pnpmFind = runFind({ tool: 'pnpm', mapFile, project: dir, skipScan: true }, { env, platform: process.platform });
  assert.equal(pnpmFind.candidates.find((candidate) => candidate.path === goneCodex).source, 'ide-host');
});

test('find: 默认过期阈值为 168h，命中且仅 map_stale 时不输出噪音 hint', async (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const exe = makeExe(path.join(dir, 'tools', 'node'), 'node');
  const mapFile = path.join(dir, 'map.json');
  await saveMap({
    schemaVersion: 2,
    warehouse: path.join(dir, 'toolchains'),
    tools: { node: { candidates: [candidateFor(exe, '22.5.1')], preferredPath: '' } },
    scannedAt: new Date(Date.now() - 200 * 3_600_000).toISOString(),
    pathSnapshot: '',
    settings: { maintenance: { autoUpdate: false, autoScan: false, configured: true } }
  }, { mapFile, platform: process.platform, env: envFor(dir) });

  const env = envFor(dir, { PATH: path.dirname(exe) });
  const result = runFind({ tool: 'node', mapFile, project, skipScan: true }, { env, platform: process.platform });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.maintenance.policy.maxMapAgeHours, 168);
  assert.equal(result.maintenance.map.stale, true);
  assert.equal(result.maintenance.pending.count, 0);
  assert.equal(result.hint, undefined);
});
