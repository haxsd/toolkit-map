// Wave 2A 对拍测试：core/（原生只读内核）与 scripts/map.ps1（PowerShell 引擎）
// 必须给出相同的决策结果。
//
// 分五段：
//   1. 版本求值与排序（纯逻辑）
//   2. 多生态声明解析（纯逻辑 + 临时目录）
//   3. Windows 双端真实对拍（status / find / doctor，含 bundle）
//   4. 跨平台模拟（linux / darwin 上下文）
//   5. MCP backend 路由 + 性能基线（< 15 ms/次）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMapBackend } from '../lib/backend.mjs';
import { runMap } from '../lib/runner.mjs';
import {
  canonicalToolName,
  candidateIdForPath,
  classifySource,
  isHostRuntimePath,
  loadToolsConfig,
  normalizePath
} from '../../core/classifier.mjs';
import { getDeclarations, readDeclaredTools } from '../../core/declarations.mjs';
import { runReadOnlyAction, runRedactedSummary } from '../../core/readonly.mjs';
import {
  candidateSatisfiesRequirement,
  isRequirementSupported,
  splitRequirementAlternatives,
  versionSatisfies,
  versionSortKey
} from '../../core/version.mjs';
import { validate } from './schema-validator.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'map.ps1');
const RESULT_SCHEMA = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'result-v2.schema.json'), 'utf8').replace(/^\uFEFF/, ''));
const POWERSHELL = 'powershell.exe';
const windowsOnly = { skip: process.platform !== 'win32' };

function assertSchema(result, label) {
  const errors = validate(RESULT_SCHEMA, result);
  assert.deepEqual(errors, [], `${label} 不符合 result-v2 schema：${JSON.stringify(errors.slice(0, 3))}`);
}

function tmpDir(t) {
  // Windows runner 的 os.tmpdir() 可能带 8.3 短路径（如 RUNNER~1）；展开成长路径，才能与 PowerShell [IO.Path]::GetFullPath 逐字节对齐。
  const baseTmp = fs.realpathSync.native ? fs.realpathSync.native(os.tmpdir()) : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(baseTmp, 'toolkit-core-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeTool(file, toolName, version) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `@echo off\r\necho ${toolName} ${version}\r\n`, 'utf8');
  return file;
}

function mapAdd(mapFile, tool, toolPath) {
  const output = execFileSync(POWERSHELL, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', MAP_SCRIPT,
    'add', tool, '-Path', toolPath, '-MapFile', mapFile, '-Json'
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(output.replace(/^\uFEFF/, ''));
  assert.equal(parsed.ok, true, `map.ps1 add 失败：${output}`);
  return parsed;
}

// ---------- 1. 版本求值与排序 ----------

test('version: comma means AND for ranges and OR for bare versions', () => {
  assert.deepEqual(splitRequirementAlternatives('>=18,<22'), ['>=18 <22']);
  assert.deepEqual(splitRequirementAlternatives('20, 22'), ['20', '22']);
  assert.deepEqual(splitRequirementAlternatives('>=3.9, !=3.11.0, <3.13'), ['>=3.9 !=3.11.0 <3.13']);
  assert.deepEqual(splitRequirementAlternatives('18 || 20'), ['18', '20']);

  assert.equal(versionSatisfies('20.1.0', '>=18,<22'), true);
  assert.equal(versionSatisfies('24.0.0', '>=18,<22'), false);
  assert.equal(versionSatisfies('14.0.0', '>=18,<22'), false);
  assert.equal(versionSatisfies('22', '20, 22'), true);
  assert.equal(versionSatisfies('21', '20, 22'), false);
  assert.equal(versionSatisfies('3.11.0', '>=3.9, !=3.11.0, <3.13'), false);
  assert.equal(versionSatisfies('3.12.1', '>=3.9, !=3.11.0, <3.13'), true);
});

test('version: caret, tilde, partial ranges and v prefix', () => {
  assert.equal(versionSatisfies('22.3.1', '^22'), true);
  assert.equal(versionSatisfies('23.0.0', '^22'), false);
  assert.equal(versionSatisfies('22.3.9', '~22.3'), true);
  assert.equal(versionSatisfies('22.4.0', '~22.3'), false);
  assert.equal(versionSatisfies('v20.11.1', '>=20'), true);
  assert.equal(versionSatisfies('20.11.1', 'v20'), true);
  assert.equal(versionSatisfies('1.2.3', '1.x'), true);
});

test('version: hugeted digit segments and prereleases', () => {
  assert.equal(versionSortKey('22'), versionSortKey('22.0.0'));
  assert.equal(versionSatisfies('1.2.20240101123456', '>=1.2.20240101123455'), true);
  assert.equal(versionSatisfies('1.2.20240101123456', '>=1.2.9999999999999999999'), false);
  // 预发布只在完整精确匹配时为真。
  assert.equal(versionSatisfies('3.12.0rc1', '3.12.0rc1'), true);
  assert.equal(versionSatisfies('3.12.0rc1', '>=3'), false);
  assert.equal(versionSatisfies('3.12.0rc1', '3.12'), false);
  // 正式版排在预发布之前（降序比较时 key 更大）。
  assert.ok(versionSortKey('3.12.0') > versionSortKey('3.12.0rc1'));
});

test('version: vendor prefixes and java legacy numbering', () => {
  // temurin-21 只是"受支持"，真正的匹配由 candidateSatisfiesRequirement 剥前缀后做子串判断。
  assert.equal(isRequirementSupported('temurin-21'), true);
  assert.equal(versionSatisfies('21.0.1', 'temurin-21'), false);

  const temurin = { path: 'C:/jdk/temurin-21/bin/java.exe', version: '21.0.1' };
  assert.equal(candidateSatisfiesRequirement(temurin, 'temurin-21', 'java'), true);
  const zulu = { path: 'C:/jdk/zulu-21/bin/java.exe', version: '21.0.1' };
  assert.equal(candidateSatisfiesRequirement(zulu, 'temurin-21', 'java'), false);

  const legacyJava = { path: 'C:/jdk8/java.exe', version: '1.8.0_392' };
  assert.equal(candidateSatisfiesRequirement(legacyJava, '8', 'java'), true);

  assert.equal(isRequirementSupported('~> 3'), false);
  assert.equal(isRequirementSupported('>=18,<22'), true);

  // PEP 440 ~= 兼容发行版操作符
  assert.equal(isRequirementSupported('~=3.11'), true);
  assert.equal(isRequirementSupported('~=3.11.2'), true);
  assert.equal(isRequirementSupported('~=3'), false);
  assert.equal(versionSatisfies('3.11.0', '~=3.11'), true);
  assert.equal(versionSatisfies('3.12.5', '~=3.11'), true);
  assert.equal(versionSatisfies('3.10.9', '~=3.11'), false);
  assert.equal(versionSatisfies('4.0.0', '~=3.11'), false);
  assert.equal(versionSatisfies('3.11.2', '~=3.11.2'), true);
  assert.equal(versionSatisfies('3.11.9', '~=3.11.2'), true);
  assert.equal(versionSatisfies('3.11.1', '~=3.11.2'), false);
  assert.equal(versionSatisfies('3.12.0', '~=3.11.2'), false);
  assert.equal(versionSatisfies('3.11.0', '~=3.11, !=3.11.0'), false);
  assert.equal(versionSatisfies('3.11.4', '~=3.11, !=3.11.0'), true);
});

// ---------- 2. 多生态声明解析 ----------

function declared(t) {
  const dir = tmpDir(t);
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), body, 'utf8');
  return { dir, write };
}

test('declarations: mise toml arrays, inline tables and comments', (t) => {
  const { dir, write } = declared(t);
  write('mise.toml', [
    '[tools]',
    'node = "22.5.1" # trailing comment',
    'python = ["3.12", "3.11"]#no-space comment',
    'go = { version = "1.22.3", postinstall = "echo hi" }',
    ''
  ].join('\n'));
  const data = readDeclaredTools(path.join(dir, 'mise.toml'));
  assert.equal(data.tools.node, '22.5.1');
  assert.equal(data.tools.python, '3.12 || 3.11');
  assert.equal(data.tools.go, '1.22.3');
  assert.deepEqual(data.unsupported, []);
});

test('declarations: multiline arrays become unsupported, not silently dropped', (t) => {
  const { dir, write } = declared(t);
  write('mise.toml', ['[tools]', 'node = [', '  "20",', '  "22"', ']', ''].join('\n'));
  const data = readDeclaredTools(path.join(dir, 'mise.toml'));
  assert.equal(data.tools.node, undefined);
  assert.ok(data.unsupported.includes('node'));
});

test('declarations: single-line version files and multi-line python', (t) => {
  const { dir, write } = declared(t);
  write('.nvmrc', '\n# comment only\n');
  assert.deepEqual(readDeclaredTools(path.join(dir, '.nvmrc')).tools, {});

  write('.python-version', '3.12.1\n3.11.9\n');
  assert.equal(readDeclaredTools(path.join(dir, '.python-version')).tools.python, '3.12.1 || 3.11.9');

  write('.java-version', '21.0.2\n');
  assert.equal(readDeclaredTools(path.join(dir, '.java-version')).tools.java, '21.0.2');
});

test('declarations: tool-versions, sdkmanrc, go.mod, rust-toolchain, global.json, package.json', (t) => {
  const { dir, write } = declared(t);
  write('.tool-versions', 'nodejs 22.1.0\npython 3.11.4 3.12.0\n');
  const tv = readDeclaredTools(path.join(dir, '.tool-versions')).tools;
  assert.equal(tv.node, '22.1.0');
  assert.equal(tv.python, '3.11.4,3.12.0');

  write('.sdkmanrc', '# sdkman\njava=21.0.1-tem\n');
  assert.equal(readDeclaredTools(path.join(dir, '.sdkmanrc')).tools.java, '21.0.1-tem');

  write('go.mod', 'module x\n\ngo 1.21\n\ntoolchain go1.22.3\n');
  assert.equal(readDeclaredTools(path.join(dir, 'go.mod')).tools.go, '1.22.3');

  write('rust-toolchain.toml', '[toolchain]\nchannel = "1.79.0"\n');
  assert.equal(readDeclaredTools(path.join(dir, 'rust-toolchain.toml')).tools.rustc, '1.79.0');

  write('global.json', '{ "sdk": { "version": "8.0.204" } }');
  assert.equal(readDeclaredTools(path.join(dir, 'global.json')).tools.dotnet, '8.0.204');

  write('package.json', '{ "engines": { "node": ">=20" } }');
  assert.equal(readDeclaredTools(path.join(dir, 'package.json')).tools.node, '>=20');

  write('package.json', '{ broken json');
  const broken = readDeclaredTools(path.join(dir, 'package.json'));
  assert.deepEqual(broken.unsupported, ['node']);
  assert.equal(broken.tools.node, undefined);
});

test('declarations: pyproject requires-python (string, dynamic, absent)', (t) => {
  const { dir, write } = declared(t);
  write('pyproject.toml', '[project]\nname = "x"\nrequires-python = ">=3.11,<3.13"\n');
  assert.equal(readDeclaredTools(path.join(dir, 'pyproject.toml')).tools.python, '>=3.11,<3.13');

  write('pyproject.toml', '[project]\nname = "x"\ndynamic = ["version", "requires-python"]\n');
  assert.ok(readDeclaredTools(path.join(dir, 'pyproject.toml')).unsupported.includes('python'));

  write('pyproject.toml', '[project]\nname = "x"\n');
  const absent = readDeclaredTools(path.join(dir, 'pyproject.toml'));
  assert.equal(absent.tools.python, undefined);
  assert.deepEqual(absent.unsupported, []);
});

test('declarations: ruby/bun/terraform version files and composer.json (v2.5.0)', (t) => {
  const { dir, write } = declared(t);
  // rbenv 接受 ruby-3.3.0；jruby- 等其它前缀原样保留，交给版本判定报不支持。
  write('.ruby-version', 'ruby-3.3.0\n');
  assert.equal(readDeclaredTools(path.join(dir, '.ruby-version')).tools.ruby, '3.3.0');
  write('.ruby-version', 'jruby-9.4.5.0\n');
  assert.equal(readDeclaredTools(path.join(dir, '.ruby-version')).tools.ruby, 'jruby-9.4.5.0');

  write('.bun-version', '1.1.30\n');
  assert.equal(readDeclaredTools(path.join(dir, '.bun-version')).tools.bun, '1.1.30');

  write('.terraform-version', '1.7.5\n');
  assert.equal(readDeclaredTools(path.join(dir, '.terraform-version')).tools.terraform, '1.7.5');

  write('composer.json', '{"require":{"php":"^8.2","monolog/monolog":"^3.0"}}');
  const composer = readDeclaredTools(path.join(dir, 'composer.json'));
  assert.equal(composer.tools.php, '^8.2');
  assert.deepEqual(composer.unsupported, []);

  write('composer.json', '{"require":{"monolog/monolog":"^3.0"}}');
  const noPhp = readDeclaredTools(path.join(dir, 'composer.json'));
  assert.deepEqual(noPhp.tools, {});
  assert.deepEqual(noPhp.unsupported, []);

  write('composer.json', '{ broken');
  assert.deepEqual(readDeclaredTools(path.join(dir, 'composer.json')).unsupported, ['php']);
});

test('declarations: package.json engine managers and Corepack packageManager (v2.5.0)', (t) => {
  const { dir, write } = declared(t);
  write('package.json', '{"engines":{"node":">=18","npm":"10","pnpm":"9"}}');
  const base = readDeclaredTools(path.join(dir, 'package.json')).tools;
  assert.equal(base.node, '>=18');
  assert.equal(base.npm, '10');
  assert.equal(base.pnpm, '9');

  // Corepack 写法带完整性哈希：值只取版本号。
  write('package.json', '{"packageManager":"yarn@4.1.0+sha512.abc123"}');
  assert.equal(readDeclaredTools(path.join(dir, 'package.json')).tools.yarn, '4.1.0');

  // packageManager 比 engines 里的同名校验更明确。
  write('package.json', '{"engines":{"npm":"10"},"packageManager":"pnpm@9.1.0"}');
  assert.equal(readDeclaredTools(path.join(dir, 'package.json')).tools.pnpm, '9.1.0');

  // 能认出包管理器名却解析不出版本 -> unsupported；认不出的名字保持静默。
  write('package.json', '{"packageManager":"npm@"}');
  assert.deepEqual(readDeclaredTools(path.join(dir, 'package.json')).unsupported, ['npm']);
  write('package.json', '{"packageManager":"other@1.0.0"}');
  const other = readDeclaredTools(path.join(dir, 'package.json'));
  assert.deepEqual(other.unsupported, []);
  assert.deepEqual(other.tools, {});

  // engines 里的非法值不能拖累无关工具。
  write('package.json', '{"engines":{"node":">=20","bun":12}}');
  const invalidBun = readDeclaredTools(path.join(dir, 'package.json'));
  assert.equal(invalidBun.tools.node, '>=20');
  assert.deepEqual(invalidBun.unsupported, ['bun']);
});

test('declarations: mise.local.toml wins over mise.toml; empty .nvmrc does not hide the parent', (t) => {
  const root = tmpDir(t);
  const child = path.join(root, 'app');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(root, 'mise.toml'), '[tools]\nnode = "20.0.0"\n', 'utf8');
  fs.writeFileSync(path.join(child, 'mise.local.toml'), '[tools]\nnode = "22.0.0"\n', 'utf8');
  fs.writeFileSync(path.join(child, '.nvmrc'), '\n', 'utf8');

  const env = { USERPROFILE: root, HOME: root, MISE_CONFIG_FILE: '', MISE_CONFIG_DIR: '', XDG_CONFIG_HOME: '', APPDATA: '' };
  const declarations = getDeclarations(child, env, process.platform);
  const local = declarations.find((item) => item.path.endsWith('mise.local.toml'));
  assert.equal(local.tools.node, '22.0.0');
  // 声明顺序：local 变体先于普通文件，所以取第一个命中的就是 22。
  assert.equal(declarations[0].tools.node, '22.0.0');
});

// ---------- 3. Windows 双端真实对拍 ----------

function snapshotFind(result) {
  return {
    ok: result.ok,
    status: result.status,
    found: result.found,
    path: result.path,
    version: result.version,
    source: result.source,
    verification: result.verification,
    reason: result.reason,
    requirement: result.requirement,
    executable: result.invocation?.executable,
    maintenance: {
      required: result.maintenance?.required,
      recommended: result.maintenance?.recommended,
      reason: result.maintenance?.reason,
      autoAllowed: result.maintenance?.autoAllowed,
      pending: result.maintenance?.pending?.count
    }
  };
}

function snapshotStatus(result) {
  return {
    ok: result.ok,
    status: result.status,
    exists: result.exists,
    stale: result.stale,
    tools: result.tools,
    deadCandidates: result.deadCandidates
  };
}

function buildFixture(t) {
  const dir = tmpDir(t);
  const bin = path.join(dir, 'bin');
  const node16 = writeFakeTool(path.join(bin, 'runtime-a.cmd'), 'node', 'v16.99.1');
  const node22 = writeFakeTool(path.join(bin, 'runtime-b.cmd'), 'node', 'v22.99.2');
  const mapFile = path.join(dir, 'map.json');
  mapAdd(mapFile, 'node', node16);
  mapAdd(mapFile, 'node', node22);
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  return { dir, mapFile, project, node16, node22 };
}

async function both(t, { action, options, mapFile }) {
  // 两端必须收到同一份参数：否则 core 会在 find 时真去扫磁盘，maintenance / search 就对不上。
  const effective = action === 'find' ? { ...options, skipScan: true } : { ...options };
  const ps = await runMap(action, effective, { script: MAP_SCRIPT, mapFile, powershell: POWERSHELL });
  const core = runReadOnlyAction(action, { ...effective, mapFile }, { env: process.env, platform: process.platform, repoRoot: REPO_ROOT });
  assertSchema(ps, `map.ps1 ${action}`);
  assertSchema(core, `core ${action}`);
  return { ps, core };
}

test('parity: status reports the same map shape on both engines', windowsOnly, async (t) => {
  const { mapFile } = buildFixture(t);
  const { ps, core } = await both(t, { action: 'status', options: {}, mapFile });
  assert.deepEqual(snapshotStatus(core), snapshotStatus(ps));

  const missingMap = path.join(path.dirname(mapFile), 'absent.json');
  const missing = await both(t, { action: 'status', options: {}, mapFile: missingMap });
  assert.equal(missing.core.status, 'map_missing');
  assert.deepEqual(snapshotStatus(missing.core), snapshotStatus(missing.ps));
});

test('parity: find honors a project declaration without downgrading', windowsOnly, async (t) => {
  const { mapFile, project, node22 } = buildFixture(t);
  fs.writeFileSync(path.join(project, '.nvmrc'), '22.99.2\n', 'utf8');

  const { ps, core } = await both(t, { action: 'find', options: { tool: 'node', project }, mapFile });
  assert.equal(core.status, 'ok');
  assert.equal(core.version, '22.99.2');
  assert.equal(core.reason, 'requirement_match');
  assert.deepEqual(snapshotFind(core), snapshotFind(ps));
  assert.equal(ps.path, core.path);
  assert.ok(path.basename(core.path).startsWith('runtime-b'), `实际选中 ${core.path}，期望 node22`);
  assert.equal(core.requirement.scope, 'project');
  assert.ok(node22);

  // 要求一个不存在的版本：两端都必须 version_mismatch，且绝不降级。
  fs.writeFileSync(path.join(project, '.nvmrc'), '18.0.0\n', 'utf8');
  const mismatch = await both(t, { action: 'find', options: { tool: 'node', project }, mapFile });
  assert.equal(mismatch.core.status, 'version_mismatch');
  assert.equal(mismatch.core.found, false);
  assert.deepEqual(snapshotFind(mismatch.core), snapshotFind(mismatch.ps));
});

test('parity: find reports not_found for an unknown tool', windowsOnly, async (t) => {
  const { mapFile } = buildFixture(t);
  const { ps, core } = await both(t, { action: 'find', options: { tool: 'nonexistenttool' }, mapFile });
  assert.equal(core.status, 'not_found');
  assert.deepEqual(snapshotFind(core), snapshotFind(ps));
});

test('parity: doctor checks and redacted bundle', windowsOnly, async (t) => {
  const { mapFile, project } = buildFixture(t);
  const plain = await both(t, { action: 'doctor', options: { project }, mapFile });
  assert.deepEqual(
    plain.core.checks.map((check) => [check.name, check.ok]),
    plain.ps.checks.map((check) => [check.name, check.ok])
  );
  assert.equal(plain.core.agentVerified, false);
  assert.equal(plain.ps.agentVerified, false);
  assert.equal(plain.core.status, plain.ps.status);

  const bundled = await both(t, { action: 'doctor', options: { project, bundle: true }, mapFile });
  assert.equal(bundled.core.bundle.redacted, true);
  assert.equal(bundled.ps.bundle.redacted, true);
  assert.equal(bundled.core.bundle.formatVersion, 1);
  assert.equal(bundled.core.bundle.agentVerified, false);
  // 只检查 bundle 本身（顶层 checks 是未脱敏视图）；JSON.stringify 会把 \ 转义成 \\，反转义后再查。
  for (const [label, bundle] of [['core', bundled.core.bundle], ['ps', bundled.ps.bundle]]) {
    const serialized = JSON.stringify(bundle).replace(/\\\\/g, '\\');
    for (const secret of [process.env.USERPROFILE, process.env.USERNAME].filter((value) => value && value.length > 3)) {
      assert.equal(serialized.includes(secret), false, `${label} bundle 泄露了本机信息：${secret}`);
    }
  }
});

test('parity: host runtime paths are classified as ide-host on both engines', windowsOnly, async (t) => {
  const { dir, mapFile, project } = buildFixture(t);
  // 伪造一个 Codex 缓存路径下的 node：完全放在临时目录内，绝不触碰真实 %USERPROFILE%。
  const codexNode = writeFakeTool(
    path.join(dir, '.cache', 'codex-runtimes', 'parity-test', 'runtime-codex.cmd'),
    'node', 'v23.1.0'
  );
  mapAdd(mapFile, 'node', codexNode);

  assert.equal(isHostRuntimePath(codexNode), true);
  const { core, ps } = await both(t, { action: 'find', options: { tool: 'node', project }, mapFile });
  assert.notEqual(core.path, codexNode, '宿主私有运行时不能默认当选');
  assert.deepEqual(snapshotFind(core), snapshotFind(ps));
  assert.equal(core.candidates.find((candidate) => candidate.path === codexNode)?.source, 'ide-host');
});

// ---------- 4. 跨平台模拟 ----------

for (const platform of ['linux', 'darwin']) {
  test(`cross-platform: read-only actions work under a simulated ${platform} context`, (t) => {
    const dir = tmpDir(t);
    const mapFile = path.join(dir, 'map.json');
    fs.writeFileSync(mapFile, JSON.stringify({
      schemaVersion: 2,
      scannedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      pathSnapshot: '/usr/local/bin:/usr/bin',
      tools: { node: { preferred: '', preferredPath: '', candidates: [{ path: '/usr/local/bin/node', version: '22.1.0', source: 'manager', verification: 'verified', isShim: false, reachable: true, size: 1024, modifiedAt: new Date().toISOString(), usable: true, note: '' }] } },
      settings: { maintenance: { autoUpdate: true, autoScan: false, maxMapAgeHours: 24, configured: true } }
    }), 'utf8');
    const env = { PATH: '/usr/local/bin:/usr/bin', HOME: dir, USERPROFILE: dir, USERNAME: 'someone' };
    for (const action of ['status', 'find', 'doctor']) {
      const options = action === 'find' ? { tool: 'node', mapFile } : { mapFile };
      const result = runReadOnlyAction(action, options, { env, platform, repoRoot: REPO_ROOT });
      assertSchema(result, `${platform}/${action}`);
      assert.equal(result.schemaVersion, 2);
      assert.equal(typeof result.ok, 'boolean');
    }
  });
}

// ---------- 5. backend 路由与性能基线 ----------

test('backend: routes read-only actions to core and maintenance to PowerShell', async () => {
  const calls = [];
  const runPs = async (action, options) => { calls.push(action); return { schemaVersion: 2, action, status: 'ok', ok: true, via: 'ps' }; };
  const backend = createMapBackend({ runPs, env: {}, platform: 'win32', repoRoot: REPO_ROOT });

  const status = await backend('status', {}, {});
  assert.equal(status.via, undefined, 'status 应走内置 core');
  await backend('scan', {}, {});
  assert.deepEqual(calls, ['scan']);

  const forced = createMapBackend({ runPs, env: { TOOLKIT_MAP_BACKEND: 'powershell' }, repoRoot: REPO_ROOT });
  assert.equal((await forced('status', {}, {})).via, 'ps');

  const scripted = createMapBackend({ runPs, env: { TOOLKIT_MAP_SCRIPT: 'C:/custom/map.ps1' }, repoRoot: REPO_ROOT });
  assert.equal((await scripted('status', {}, {})).via, 'ps');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => backend('find', { tool: 'node' }, { signal: controller.signal }), (error) => error.code === 'cancelled');
});

test('performance: core find and status stay well under 15 ms per call', (t) => {
  const { mapFile, project } = (() => {
    const dir = tmpDir(t);
    const mapFile = path.join(dir, 'map.json');
    const now = new Date().toISOString();
    fs.writeFileSync(mapFile, JSON.stringify({
      schemaVersion: 2,
      scannedAt: now,
      updatedAt: now,
      pathSnapshot: process.env.PATH,
      tools: {
        node: {
          preferred: '', preferredPath: '',
          candidates: [{
            path: process.execPath, version: process.versions.node, source: 'manual', verification: 'verified',
            isShim: false, reachable: true, size: fs.statSync(process.execPath).size,
            modifiedAt: new Date(fs.statSync(process.execPath).mtimeMs).toISOString(), usable: true, note: ''
          }]
        }
      },
      settings: { maintenance: { autoUpdate: true, autoScan: false, maxMapAgeHours: 24, configured: true } }
    }), 'utf8');
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    return { mapFile, project };
  })();

  const context = { env: process.env, platform: process.platform, repoRoot: REPO_ROOT };
  // 预热：第一次调用要读地图 + 建立缓存 + 让 JIT 编译热路径。
  for (let i = 0; i < 10; i += 1) {
    runReadOnlyAction('find', { tool: 'node', project, mapFile, skipScan: true }, context);
    runReadOnlyAction('status', { mapFile }, context);
  }

  // find 每次都会对候选做真实 stat + 前缀规则判定，比 status 重得多；
  // 并行跑测试时 CI 磁盘可能抖动，所以取多轮中位数，而不是单轮平均（避免一次 GC 卡顿就打翻基线）。
  const rounds = (action, options) => {
    const samples = [];
    for (let round = 0; round < 5; round += 1) {
      const started = process.hrtime.bigint();
      for (let i = 0; i < 20; i += 1) runReadOnlyAction(action, options, context);
      samples.push(Number(process.hrtime.bigint() - started) / 1e6 / 20);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  };
  const findMs = rounds('find', { tool: 'node', project, mapFile, skipScan: true });
  const statusMs = rounds('status', { mapFile });
  console.log(`  [perf] core find 中位 ${findMs.toFixed(2)} ms/次，status 中位 ${statusMs.toFixed(2)} ms/次（5 轮 × 20 次取样）`);
  assert.ok(findMs < 15, `find 中位 ${findMs.toFixed(2)} ms，超过 15 ms 基线`);
  assert.ok(statusMs < 15, `status 中位 ${statusMs.toFixed(2)} ms，超过 15 ms 基线`);
});

test('classifier: path normalization and candidate ids match the PowerShell engine', () => {
  assert.equal(normalizePath('C:/Program Files/NodeJS/', 'win32'), 'c:\\program files\\nodejs');
  assert.equal(normalizePath('C:\\', 'win32'), 'c:\\');
  assert.equal(normalizePath('/usr/local/bin/', 'linux'), '/usr/local/bin');
  assert.equal(normalizePath('/', 'linux'), '/');
  assert.equal(canonicalToolName('python3'), 'python');
  assert.equal(canonicalToolName('py'), 'py');
  assert.equal(canonicalToolName('ripgrep'), 'rg');
  // 与 map.ps1 的 Set-UniqueCandidateIds 逐字节一致。
  assert.equal(
    candidateIdForPath('C:\\Program Files\\nodejs\\node.exe', 'win32'),
    'path-cfef83d46ea5e69b511ea30aaf1b6ab8fbf7caa6bcfef169d4993fed7c675c20'
  );
});
// ---------- 6. tools.json v2 单一分类规则源 ----------

test('tools.json v2 carries the shared classification rules', () => {
  const config = loadToolsConfig();
  assert.equal(config.raw.schemaVersion, 2);
  const classification = config.raw.classification;
  assert.ok(classification, 'tools.json 必须有 classification 节');
  assert.deepEqual(Object.keys(classification.canonicalAliases).sort(), ['golang', 'nodejs', 'python3', 'ripgrep']);
  assert.equal(classification.canonicalAliases.nodejs, 'node');
  assert.equal(classification.canonicalAliases.python3, 'python');
  assert.equal(classification.canonicalAliases.golang, 'go');
  assert.equal(classification.canonicalAliases.ripgrep, 'rg');
  // 7 条宿主运行时规则 + 9 个管理器目录段（含 .sdkman）
  assert.equal(config.hostRuntimePatterns.length, 7);
  assert.equal(config.managerSegments.length, 9);
  assert.ok(config.managerSegments.includes('.sdkman'));
  // 编译结果与 PS 侧共用同一份数据：两侧都不再写死正则。
  assert.match(config.managerSegmentRegex.source, /\.sdkman/);
});

test('classification: host runtimes and manager installs are classified from tools.json', () => {
  const hostPaths = [
    'C:\\Users\\u\\.cache\\codex-runtimes\\codex-primary-runtime\\node.exe',
    'C:\\Users\\u\\AppData\\Local\\OpenAI\\Codex\\node.exe',
    'C:\\Program Files\\Microsoft VS Code\\resources\\app\\resources\\helpers\\node.exe',
    'C:\\Users\\u\\AppData\\Local\\JetBrains\\Toolbox\\apps\\IDEA\\jbr\\bin\\java.exe',
    'C:\\Users\\u\\.antigravity\\bin\\node.exe'
  ];
  for (const value of hostPaths) {
    assert.equal(isHostRuntimePath(value), true, `${value} 应判为宿主运行时`);
    assert.equal(classifySource(value, {}, 'win32'), 'ide-host', `${value} 应归 ide-host`);
  }

  // 用户自己的 idea 目录不是 IntelliJ IDEA：宽泛匹配会把它误杀。
  assert.equal(isHostRuntimePath('C:\\Users\\idea\\node.exe'), false);
  assert.equal(classifySource('C:\\Users\\idea\\node.exe', {}, 'win32'), 'manual');
  assert.equal(isHostRuntimePath('C:\\tools\\jetbrains-cli\\node.exe'), false);

  const managerPaths = [
    'C:\\Users\\u\\AppData\\Roaming\\nvm\\v20.11.0\\node.exe',
    'C:\\Users\\u\\.sdkman\\candidates\\java\\21.0.1-tem\\bin\\java.exe',
    'C:\\Users\\u\\.local\\share\\fnm\\node-versions\\v22.0.0\\node.exe',
    'C:\\Users\\u\\AppData\\Roaming\\uv\\python\\cpython-3.12\\python.exe'
  ];
  for (const value of managerPaths) {
    assert.equal(classifySource(value, {}, 'win32'), 'manager', `${value} 应归 manager`);
  }
});

// ---------- 7. toolkit://map/summary 的数据源 ----------

function summaryMapFile(t) {
  const dir = tmpDir(t);
  const mapFile = path.join(dir, 'map.json');
  const fakeUser = 'fakeuser99';
  const toolPath = path.join(dir, 'home', fakeUser, 'bin', 'node.exe');
  fs.mkdirSync(path.dirname(toolPath), { recursive: true });
  fs.writeFileSync(toolPath, 'x'.repeat(64), 'utf8');
  const info = fs.statSync(toolPath);
  fs.writeFileSync(mapFile, JSON.stringify({
    schemaVersion: 2,
    scannedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
    pathSnapshot: path.dirname(toolPath),
    tools: {
      node: {
        preferred: '',
        preferredPath: '',
        candidates: [{
          path: toolPath, version: '22.1.0', source: 'manual', verification: 'verified',
          isShim: false, reachable: true, size: info.size,
          modifiedAt: new Date(info.mtimeMs).toISOString(), usable: true, note: ''
        }]
      },
      ripgrep: { preferred: '', preferredPath: '', candidates: [] }
    },
    censusSummary: {
      warnings: [{ kind: 'missing', tool: 'fd', message: `未找到 ${toolPath}`, action: 'install', detail: toolPath }]
    },
    settings: { maintenance: { autoUpdate: false, autoScan: false, maxMapAgeHours: 24, configured: true } }
  }), 'utf8');
  const env = {
    USERPROFILE: path.join(dir, 'home', fakeUser),
    LOCALAPPDATA: path.join(dir, 'home', fakeUser, 'AppData', 'Local'),
    APPDATA: path.join(dir, 'home', fakeUser, 'AppData', 'Roaming'),
    HOME: path.join(dir, 'home', fakeUser),
    USERNAME: fakeUser,
    USER: fakeUser,
    PATH: path.dirname(toolPath)
  };
  return { dir, mapFile, env, fakeUser };
}

test('runRedactedSummary reports a missing map without throwing', (t) => {
  const dir = tmpDir(t);
  const env = { USERPROFILE: dir, HOME: dir, LOCALAPPDATA: dir, APPDATA: dir, USERNAME: 'fakeuser99', USER: 'fakeuser99', PATH: '' };
  const summary = runRedactedSummary({ mapFile: path.join(dir, 'absent.json') }, { env, platform: process.platform, repoRoot: REPO_ROOT });
  assert.equal(summary.schemaVersion, 2);
  assert.equal(summary.redacted, true);
  assert.equal(summary.exists, false);
  assert.equal(summary.toolCount, 0);
  assert.deepEqual(summary.tools, []);
  assert.deepEqual(summary.warnings, []);
  assert.equal(typeof summary.hint, 'string');
  assert.ok(!JSON.stringify(summary).includes('fakeuser99'));
});

test('runRedactedSummary redacts usernames and summarizes every canonical tool', (t) => {
  const { mapFile, env, fakeUser } = summaryMapFile(t);
  const summary = runRedactedSummary({ mapFile }, { env, platform: process.platform, repoRoot: REPO_ROOT });

  assert.equal(summary.exists, true);
  assert.equal(summary.redacted, true);
  // 别名键 ripgrep 合并到 rg，输出按规范名排序。
  assert.deepEqual(summary.tools.map((tool) => tool.name), ['node', 'rg']);
  assert.equal(summary.toolCount, 2);

  const node = summary.tools.find((tool) => tool.name === 'node');
  assert.equal(node.preferredVersion, '22.1.0');
  assert.equal(node.verification, 'verified');
  assert.equal(node.verifiedCount, 1);
  assert.equal(node.candidateCount, 1);
  assert.equal(node.preferredSource, 'manual');
  assert.ok(node.preferredPath, '应给出选中的路径');
  assert.ok(!node.preferredPath.includes(fakeUser), '首选路径必须脱敏');

  const rg = summary.tools.find((tool) => tool.name === 'rg');
  assert.equal(rg.candidateCount, 0);
  assert.equal(rg.preferredVersion, '');
  assert.equal(rg.verification, '');

  // 整段 JSON 不得出现测试用户名或绝对家目录。
  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes(fakeUser), 'summary 不得泄露用户名');
  assert.equal(summary.warnings.length, 1);
  assert.ok(!JSON.stringify(summary.warnings).includes(fakeUser));
});