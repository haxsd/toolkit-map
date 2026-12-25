// why：解析链、遮蔽、shim、项目要求对照与一句话修复；以及 CLI / npx 入口。
//
// 版本探测通过 context.probeVersion 注入，夹具不必真的可执行，Windows / macOS / Linux 同一套断言。
// 只有"真的起进程"的端到端用例限定在 POSIX（夹具是 sh 脚本）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatWhy, runWhy, shouldColor, displayWidth } from '../../core/why.mjs';

const IS_WINDOWS = process.platform === 'win32';
const EXE_EXT = IS_WINDOWS ? '.exe' : '';
const SEP = IS_WINDOWS ? ';' : ':';
const CLI = fileURLToPath(new URL('../../bin/toolkit-map.mjs', import.meta.url));

function sandbox(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tkm-why-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 写一个"会打印版本"的假可执行文件；version 同时记进探测表。
function makeExe(dir, stem, version, versions) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, stem + EXE_EXT);
  writeFileSync(file, '#!/bin/sh\necho "v' + version + '"\n');
  if (!IS_WINDOWS) chmodSync(file, 0o755);
  if (versions) versions.set(path.resolve(file), version);
  return file;
}

function envFor(dir, pathDirs, extra = {}) {
  return {
    PATH: pathDirs.join(SEP),
    PATHEXT: '.exe;.cmd',
    USERPROFILE: dir,
    HOME: dir,
    LOCALAPPDATA: path.join(dir, 'LocalAppData'),
    APPDATA: path.join(dir, 'AppData'),
    XDG_CONFIG_HOME: path.join(dir, '.config'),
    MISE_DATA_DIR: path.join(dir, 'mise-data'),
    MISE_CONFIG_DIR: path.join(dir, 'mise-config'),
    TOOLCHAIN_ROOT: path.join(dir, 'toolchains'),
    ...extra
  };
}

function probeFrom(versions, calls = []) {
  return async (file) => {
    calls.push(file);
    return versions.get(path.resolve(file)) ?? '';
  };
}

function project(dir, files = {}) {
  const root = path.join(dir, 'app');
  mkdirSync(root, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
  return root;
}

// 用唯一的假工具名，避免宿主机上的同名真实副本（Homebrew / 系统目录）混进结果。
const TOOL = 'tkmfaketool';

test('why: PATH 第一个命中不满足要求，满足要求的副本排在后面被遮蔽', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  const old = makeExe(path.join(dir, 'a'), TOOL, '18.20.4', versions);
  const good = makeExe(path.join(dir, 'b'), TOOL, '22.11.0', versions);
  const res = await runWhy(
    { tool: TOOL, project: project(dir), version: '22' },
    { env: envFor(dir, [path.join(dir, 'a'), path.join(dir, 'empty'), path.join(dir, 'b')]), probeVersion: probeFrom(versions) }
  );
  assert.equal(res.action, 'why');
  assert.equal(res.status, 'version_mismatch');
  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'mismatch');
  assert.equal(res.path, path.resolve(old));
  assert.equal(res.version, '18.20.4');
  assert.equal(res.requirement.satisfied, false);
  const [first, second] = res.chain;
  assert.equal(first.winner, true);
  assert.equal(first.pathIndex, 1);
  assert.equal(second.path, path.resolve(good));
  assert.equal(second.onPath, true);
  assert.equal(second.pathIndex, 3, 'pathIndex 是 PATH 里的原始顺位（含没有命中的目录）');
  assert.equal(second.satisfies, true);
  assert.match(res.fix, /PATH 第 3 位/);
  assert.ok(res.fix.includes(path.resolve(good)));
});

test('why: 项目声明文件里的要求被读出并对照（.tool-versions）', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  makeExe(path.join(dir, 'bin'), TOOL, '3.12.1', versions);
  const root = project(dir, { '.tool-versions': TOOL + ' 3.12\n' });
  const res = await runWhy({ tool: TOOL, project: root }, { env: envFor(dir, [path.join(dir, 'bin')]), probeVersion: probeFrom(versions) });
  assert.equal(res.status, 'ok');
  assert.equal(res.verdict, 'match');
  assert.equal(res.requirement.version, '3.12');
  assert.equal(path.basename(res.requirement.source), '.tool-versions');
  assert.equal(res.requirement.satisfied, true);
  assert.equal(res.fix, '无需处理。');
});

test('why: 满足要求的副本只在地图里、不在 PATH 上；地图背书的版本不再探测', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  makeExe(path.join(dir, 'bin'), TOOL, '1.0.0', versions);
  const hidden = makeExe(path.join(dir, 'opt', 'tool2', 'bin'), TOOL, '2.1.0');
  const info = statSync(hidden);
  const mapFile = path.join(dir, 'map.json');
  writeFileSync(mapFile, JSON.stringify({
    schemaVersion: 2,
    tools: { [TOOL]: { candidates: [{ path: path.resolve(hidden), version: '2.1.0', verification: 'verified', size: info.size, modifiedAt: new Date(info.mtimeMs).toISOString() }] } }
  }));
  const calls = [];
  const res = await runWhy(
    { tool: TOOL, project: project(dir), version: '2', mapFile },
    { env: envFor(dir, [path.join(dir, 'bin')]), probeVersion: probeFrom(versions, calls) }
  );
  assert.equal(res.verdict, 'mismatch');
  assert.equal(res.mapUsed, true);
  const off = res.chain.find((entry) => !entry.onPath);
  assert.equal(off.path, path.resolve(hidden));
  assert.equal(off.version, '2.1.0');
  assert.equal(off.versionSource, 'map');
  assert.equal(off.satisfies, true);
  assert.ok(!calls.map((file) => path.resolve(file)).includes(path.resolve(hidden)), '地图里仍有效的记录不再执行');
  assert.match(res.fix, /不在 PATH 上/);
});

test('why: 没有任何副本满足要求时不降级，提示先安装', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  makeExe(path.join(dir, 'bin'), TOOL, '1.0.0', versions);
  const res = await runWhy({ tool: TOOL, project: project(dir), version: '9' }, { env: envFor(dir, [path.join(dir, 'bin')]), probeVersion: probeFrom(versions) });
  assert.equal(res.status, 'version_mismatch');
  assert.match(res.fix, /先安装/);
});

test('why: shim 命中不执行探测，版本交给管理器', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  const shims = path.join(dir, 'mise-data', 'shims');
  makeExe(shims, TOOL, '99.0.0', versions);
  makeExe(path.join(dir, 'bin'), TOOL, '1.0.0', versions);
  const calls = [];
  const res = await runWhy({ tool: TOOL, project: project(dir) }, { env: envFor(dir, [shims, path.join(dir, 'bin')]), probeVersion: probeFrom(versions, calls) });
  assert.equal(res.verdict, 'shim');
  assert.equal(res.ok, true);
  assert.equal(res.chain[0].kind, 'shim');
  assert.equal(res.chain[0].version, '');
  assert.ok(!calls.some((file) => path.resolve(file).startsWith(path.resolve(shims))), 'shim 不能被执行');
});

test('why: PATH 上同一目录重复出现只算一次；同一真实文件标 sameAs', { skip: IS_WINDOWS && '需要符号链接权限' }, async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  const real = makeExe(path.join(dir, 'real'), TOOL, '5.0.0', versions);
  mkdirSync(path.join(dir, 'link'));
  symlinkSync(real, path.join(dir, 'link', TOOL));
  const res = await runWhy(
    { tool: TOOL, project: project(dir) },
    { env: envFor(dir, [path.join(dir, 'real'), path.join(dir, 'real'), path.join(dir, 'link')]), probeVersion: probeFrom(versions) }
  );
  const onPath = res.chain.filter((entry) => entry.onPath);
  assert.equal(onPath.length, 2);
  assert.deepEqual(onPath.map((entry) => entry.pathIndex), [1, 3]);
  assert.equal(onPath[1].sameAs, path.resolve(real));
});

test('why: 未声明版本、未知工具、非法工具名、无法判定的要求', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  makeExe(path.join(dir, 'bin'), TOOL, '1.2.3', versions);
  const env = envFor(dir, [path.join(dir, 'bin')]);
  const ctx = { env, probeVersion: probeFrom(versions) };

  const undeclared = await runWhy({ tool: TOOL, project: project(dir) }, ctx);
  assert.equal(undeclared.verdict, 'undeclared');
  assert.equal(undeclared.status, 'ok');

  const missing = await runWhy({ tool: 'tkmnosuchtool', project: project(dir) }, ctx);
  assert.equal(missing.status, 'not_found');
  assert.equal(missing.verdict, 'not_found');
  assert.equal(missing.found, false);
  assert.match(missing.fix, /不替你安装/);

  const invalid = await runWhy({ tool: '../evil', project: project(dir) }, ctx);
  assert.equal(invalid.status, 'invalid_argument');
  const empty = await runWhy({}, ctx);
  assert.equal(empty.status, 'invalid_argument');

  const odd = await runWhy({ tool: TOOL, project: project(dir), version: 'banana' }, ctx);
  assert.equal(odd.status, 'requirement_unsupported');
  assert.equal(odd.requirement.unsupported, true);
  assert.equal(odd.chain.length, 1, '要求看不懂时照样给出解析链');
});

test('why: 不在 PATH 上但有副本时给出绝对路径', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  const hidden = makeExe(path.join(dir, 'toolchains', TOOL), TOOL, '3.0.0', versions);
  const res = await runWhy({ tool: TOOL, project: project(dir) }, { env: envFor(dir, []), probeVersion: probeFrom(versions) });
  assert.equal(res.verdict, 'not_on_path');
  assert.equal(res.status, 'not_found');
  assert.ok(res.fix.includes(path.resolve(hidden)));
});

test('why: 人读输出——纯文本无转义、着色时有转义，家目录折成 ~', async (t) => {
  const dir = sandbox(t);
  const versions = new Map();
  makeExe(path.join(dir, 'a'), TOOL, '18.0.0', versions);
  makeExe(path.join(dir, 'b'), TOOL, '22.0.0', versions);
  const env = envFor(dir, [path.join(dir, 'a'), path.join(dir, 'b')]);
  const res = await runWhy({ tool: TOOL, project: project(dir), version: '22' }, { env, probeVersion: probeFrom(versions) });
  const plain = formatWhy(res, { color: false, env, platform: process.platform });
  assert.ok(!plain.includes('\u001b['));
  for (const part of ['版本不符', '解析链', '← 命中', '被 #1 遮蔽', '修复', '~']) assert.ok(plain.includes(part), part);
  const colored = formatWhy(res, { color: true, env, platform: process.platform });
  assert.ok(colored.includes('\u001b['));
  assert.equal(colored.replace(/\u001b\[\d+m/g, ''), plain);
  assert.match(formatWhy({ action: 'why', status: 'invalid_argument', message: '坏参数' }), /坏参数/);
});

test('why: 颜色开关与显示宽度', () => {
  assert.equal(shouldColor({ isTTY: true }, {}), true);
  assert.equal(shouldColor({ isTTY: false }, {}), false);
  assert.equal(shouldColor({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(shouldColor({ isTTY: true }, { TERM: 'dumb' }), false);
  assert.equal(shouldColor({ isTTY: false }, { FORCE_COLOR: '1' }), true);
  assert.equal(shouldColor({ isTTY: true }, { FORCE_COLOR: '0' }), false);
  assert.equal(displayWidth('node'), 4);
  assert.equal(displayWidth('命中'), 4);
});

function runNode(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI: why --json 与纯文本输出、退出码', { skip: IS_WINDOWS && '夹具是 sh 脚本' }, async (t) => {
  const dir = sandbox(t);
  makeExe(path.join(dir, 'a'), TOOL, '18.0.0');
  makeExe(path.join(dir, 'b'), TOOL, '22.0.0');
  const env = { ...envFor(dir, [path.join(dir, 'a'), path.join(dir, 'b'), '/bin', '/usr/bin']), NO_COLOR: '1' };
  const root = project(dir);
  const json = await runNode([CLI, 'why', TOOL, '--project', root, '--version', '22', '--json'], env);
  assert.equal(json.code, 1);
  const res = JSON.parse(json.stdout);
  assert.equal(res.verdict, 'mismatch');
  assert.equal(res.chain[0].version, '18.0.0', '真实探测');
  const human = await runNode([CLI, 'why', TOOL, '--project', root, '--version', '18'], env);
  assert.equal(human.code, 0);
  assert.ok(human.stdout.includes('符合要求'));
  assert.ok(!human.stdout.includes('\u001b['), '非 TTY 输出纯文本');
  const help = await runNode([CLI, 'help', '--json'], env);
  assert.ok(JSON.parse(help.stdout).actions.includes('why'));
});

test('CLI: 经符号链接启动（npx / npm i -g 的 .bin）照常执行', { skip: IS_WINDOWS && 'Windows 的 .bin 是 cmd 包装，不经符号链接' }, async (t) => {
  const dir = sandbox(t);
  const link = path.join(dir, 'toolkit-map');
  symlinkSync(CLI, link);
  const res = await runNode([link, '--version'], { PATH: process.env.PATH ?? '' });
  assert.equal(res.code, 0);
  assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
});
