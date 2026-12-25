#!/usr/bin/env node
// 跨平台零依赖 CLI：把 core/ 的同一套内核暴露给终端与 CI。
//
//   toolkit-map find node --project . --json
//   toolkit-map status --json
//   toolkit-map scan --json
//   toolkit-map why node          # 一屏看清 agent 敲 node 会跑到哪一份、为什么
//
// 参数同时接受 --kebab-case、--flag=value 与 PowerShell 风格的 -PascalCase，
// 这样从 README 的 map.ps1 示例复制过来的命令不用改写也能跑。

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PRODUCT_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

const BOOLEAN_FLAGS = new Set([
  'json', 'prefer', 'bundle', 'allow-ide-host', 'skip-scan', 'help',
  'what-if', 'auto-update', 'no-auto-update', 'mcp', 'write-mcp', 'compact'
]);
const VALUE_FLAGS = new Set([
  'project', 'version', 'path', 'note', 'map-file', 'max-age-hours', 'rules-file', 'throttle', 'tool', 'mcp-client'
]);
// 单字母缩写：-h / -v 是所有人都会敲的短形式。
const SHORT_FLAGS = new Map([
  ['h', 'help'],
  ['v', 'version']
]);
const ACTIONS = ['status', 'find', 'why', 'doctor', 'check', 'scan', 'update', 'add', 'setup', 'quickstart', 'help'];

// -PascalCase / -camelCase → kebab-case。
function normalizeFlag(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return '';
  const lowered = raw.replace(/^([A-Z])/, (char) => char.toLowerCase()).replace(/([a-z0-9])([A-Z])/g, '$1-$2');
  return lowered.toLowerCase().replace(/_/g, '-');
}

/**
 * 解析命令行。返回 `{ action, options, json, help, showVersion, errors }`。
 * `options` 直接使用 core 的选项名（camelCase），与 MCP 层同构。
 */
export function parseCliArgs(argv = []) {
  const args = argv.map((value) => String(value));
  const positional = [];
  const raw = {};
  const errors = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (token.length > 1 && (token.startsWith('--') || token.startsWith('-'))) {
      const body = token.replace(/^--?/, '');
      const eq = body.indexOf('=');
      const rawName = eq >= 0 ? body.slice(0, eq) : body;
      const name = SHORT_FLAGS.get(rawName) ?? normalizeFlag(rawName);
      let value = eq >= 0 ? body.slice(eq + 1) : undefined;
      if (!name) { errors.push(`无法识别的参数：${token}`); continue; }
      // `--version` 兼两项职责：没有子命令时是"打印版本号"，find 下是"版本要求"。
      // 用位置参数是否已出现来判断，而不是靠值是否带前导 - 去猜。
      if (name === 'version' && value === undefined && positional.length === 0) {
        raw.__showVersion = true;
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (value === undefined) { raw[name] = true; continue; }
        raw[name] = !/^(false|0|no|off)$/i.test(value);
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        if (value === undefined) {
          const next = args[index + 1];
          // 下一个 token 是另一个选项时说明缺值，而不是把选项名当值吃掉。
          if (next === undefined || (next.length > 1 && next.startsWith('-') && !/^-\d/.test(next))) {
            errors.push(`参数 --${name} 需要一个值。`);
            continue;
          }
          value = next;
          index += 1;
        }
        raw[name] = value;
        continue;
      }
      errors.push(`无法识别的参数：${token}`);
      continue;
    }
    positional.push(token);
  }

  const action = positional.length ? positional[0].toLowerCase() : '';
  const rest = positional.slice(1);
  const options = {};
  if (raw.project !== undefined) options.project = raw.project;
  if (raw['map-file'] !== undefined) options.mapFile = raw['map-file'];
  if (raw['max-age-hours'] !== undefined) {
    options.maxAgeHours = Number(raw['max-age-hours']);
    // 只有显式给出才覆盖策略里的 maxMapAgeHours（与 PS 的 *Explicit 标记同义）。
    options.maxAgeHoursExplicit = true;
  }
  if (raw['rules-file'] !== undefined) options.rulesFile = raw['rules-file'];
  if (raw.throttle !== undefined) options.throttle = Number(raw.throttle);
  if (raw['allow-ide-host']) options.allowIdeHost = true;
  if (raw['skip-scan']) options.skipScan = true;
  if (raw.bundle) options.bundle = true;
  if (raw.prefer) options.prefer = true;
  if (raw.compact) options.compact = true;
  if (raw['what-if']) options.whatIf = true;
  if (raw['auto-update']) options.autoUpdate = true;
  if (raw['no-auto-update']) options.noAutoUpdate = true;
  if (raw.mcp) options.mcp = true;
  if (raw['write-mcp']) options.writeMcp = true;
  if (raw['mcp-client'] !== undefined) options.mcpClient = raw['mcp-client'];
  if (raw.note !== undefined) options.note = raw.note;
  if (raw.path !== undefined) options.path = raw.path;

  // find / update / add 的工具名既可以作位置参数，也可以显式 --tool。
  const needsTool = ['find', 'why', 'update', 'add'].includes(action);
  if (needsTool && rest.length) options.tool = rest[0];
  if (raw.tool !== undefined) options.tool = raw.tool;
  // `--version` 在 find 下是版本要求；没有子命令时才是打印版本号（已先记为 __showVersion）。
  if (raw.version !== undefined && action && action !== 'version' && action !== 'help') {
    options.version = raw.version;
  }

  const showVersion = Boolean(raw.__showVersion);
  return {
    action: action || (showVersion ? 'version' : 'help'),
    options,
    json: Boolean(raw.json),
    help: Boolean(raw.help) || action === 'help',
    showVersion,
    errors
  };
}

function formatHuman(res) {
  if (!res || typeof res !== 'object') return String(res);
  const lines = [];
  lines.push(`${res.action}: ${res.status}${res.ok ? '' : '（未成功）'}`);
  if (res.message) lines.push(`  ${res.message}`);
  if (res.tool) lines.push(`  工具：${res.tool}`);
  if (res.path) lines.push(`  路径：${res.path}`);
  if (res.version) lines.push(`  版本：${res.version}`);
  if (res.reason) lines.push(`  依据：${res.reason}`);
  if (res.requirement?.version) {
    lines.push(`  要求：${res.requirement.version}${res.requirement.source ? `（来源：${res.requirement.source}）` : ''}`);
  }
  if (Number.isInteger(res.tools)) lines.push(`  工具数：${res.tools}`);
  if (Array.isArray(res.tools)) lines.push(`  已更新：${res.tools.join(', ') || '（无）'}`);
  if (res.mapFile) lines.push(`  地图：${res.mapFile}`);
  if (res.rulesFile) lines.push(`  规则：${res.rulesFile}`);
  if (res.backup) lines.push(`  备份：${res.backup}`);
  if (res.maintenance?.policy && res.action === 'status') {
    lines.push(`  策略：autoUpdate=${Boolean(res.maintenance.policy.autoUpdate)}`);
  } else if (res.action === 'setup' && res.maintenance) {
    lines.push(`  策略：autoUpdate=${Boolean(res.maintenance.autoUpdate)} · maxMapAgeHours=${res.maintenance.maxMapAgeHours}`);
  }
  if (Array.isArray(res.checks) && res.checks.length) {
    lines.push('  检查项：');
    for (const check of res.checks) {
      const icon = check.ok ? '✓' : '✗';
      lines.push(`    ${icon} ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
    }
  }
  if (res.action === 'find' && Array.isArray(res.candidates) && res.candidates.length) {
    const shown = res.candidates.slice(0, 8);
    const total = Number.isInteger(res.candidateCount) ? res.candidateCount : res.candidates.length;
    lines.push(`  候选（显示 ${shown.length}/${total}）：`);
    for (const candidate of shown) {
      const picked = res.path && candidate.path === res.path ? '*' : ' ';
      const flags = [candidate.verification || 'unknown'];
      if (candidate.isShim) flags.push('shim');
      if (candidate.source) flags.push(candidate.source);
      lines.push(`   ${picked} ${candidate.version || '?'} [${flags.join(', ')}] ${candidate.path}`);
    }
  }
  if (res.action === 'check') {
    const summary = res.summary ?? {};
    lines.push(`  项目：${summary.total ?? 0} 个声明工具，通过 ${summary.ok ?? 0}，未通过 ${summary.failed ?? 0}`);
    if (summary.mismatch) lines.push(`  版本不符：${summary.mismatch}`);
    if (summary.missing) lines.push(`  找不到副本：${summary.missing}`);
    if (summary.unsupported) lines.push(`  无法判定：${summary.unsupported}`);
    for (const item of Array.isArray(res.items) ? res.items : []) {
      const icon = item.ok ? '✓' : '✗';
      const wanted = item.requirement?.version ? ` 要求 ${item.requirement.version}` : '';
      const actual = item.ok ? ` → ${item.version || '?'} ${item.path}` : ` — ${item.status}`;
      let source = '';
      if (item.requirement?.scope === 'subproject' && item.requirement?.source) {
        const rel = path.relative(res.project || '', item.requirement.source) || item.requirement.source;
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) source = `（${rel.split(path.sep).join('/')}）`;
      }
      lines.push(`    ${icon} ${item.tool || '（声明）'}${wanted}${actual}${source}`);
    }
  }
  if (res.action === 'quickstart' && res.mcp?.enabled) {
    lines.push(`  MCP 客户端：${res.mcp.client}${res.mcp.write ? '（写入）' : '（仅预览）'}`);
    if (res.mcp.node?.path) lines.push(`  MCP Node：${res.mcp.node.path}（${res.mcp.node.version}）`);
    for (const item of Array.isArray(res.mcp.written) ? res.mcp.written : []) {
      lines.push(`    ✓ 已写入 ${item.name}：${item.path}${item.backup ? `（备份：${item.backup}）` : ''}`);
    }
    if (!res.mcp.written?.length && Array.isArray(res.mcp.targets)) {
      for (const target of res.mcp.targets) {
        lines.push(`    · 目标 ${target.name}：${target.path}`);
      }
    }
  }
  if (res.hint) lines.push(`  提示：${res.hint}`);
  if (res.summaryWarning) lines.push(`  警告：${res.summaryWarning}`);
  return lines.join('\n');
}

const HELP_TEXT = [
  'toolkit-map —— 本机工具地图（跨平台 CLI）',
  '',
  '用法：',
  '  toolkit-map status     [--json]',
  '  toolkit-map why        <工具> [--project <目录>] [--version <要求>] [--json]',
  '  toolkit-map find       <工具> [--project <目录>] [--version <要求>] [--compact] [--json]',
  '  toolkit-map doctor     [--project <目录>] [--rules-file <路径>] [--bundle] [--json]',
  '  toolkit-map check      [--project <目录>] [--compact] [--json]',
  '  toolkit-map scan       [--throttle <n>] [--json]',
  '  toolkit-map update     [工具] [--json]',
  '  toolkit-map add        <工具> --path <绝对路径> [--note <备注>] [--prefer] [--json]',
  '  toolkit-map setup      [--project <目录>] [--rules-file <路径>] [--no-auto-update] [--what-if] [--json]',
  '  toolkit-map quickstart [--project <目录>] [--mcp [--mcp-client cursor|claude|codex|antigravity|both|all] [--write-mcp]] [--what-if] [--json]',
  '',
  '通用：--map-file <路径>、--max-age-hours <n>、--allow-ide-host、--skip-scan',
  'why 只读：按 PATH 顺位解释命中哪一份、为什么、与项目要求差在哪；会以 --version 探测候选，不写地图。',
  '颜色：终端下自动着色，NO_COLOR=1 关闭，非终端输出纯文本。',
  '参数也接受 PowerShell 风格：-Project、-Version、-Path、-MapFile、-Json …'
].join('\n');

async function loadKernel() {
  const [readonlyModule, writeModule, storageModule, quickstartModule] = await Promise.all([
    import('../core/readonly.mjs'),
    import('../core/write.mjs'),
    import('../core/storage.mjs'),
    import('../core/quickstart.mjs')
  ]);
  return { ...readonlyModule, ...writeModule, ...storageModule, ...quickstartModule };
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const parsed = parseCliArgs(argv);
  const kernel = await loadKernel();

  if (parsed.errors.length) {
    if (parsed.json) {
      const failure = { schemaVersion: 2, action: parsed.action || 'help', status: 'invalid_argument', ok: false, message: parsed.errors.join(' ') };
      stdout.write(`${JSON.stringify(failure)}\n`);
      return 2;
    }
    for (const error of parsed.errors) stderr.write(`${error}\n`);
    stderr.write(`\n${HELP_TEXT}\n`);
    return 2;
  }

  if (parsed.showVersion) {
    stdout.write(`${kernel.readProductVersion()}\n`);
    return 0;
  }

  if (parsed.help || parsed.action === 'help') {
    const payload = {
      schemaVersion: 2,
      action: 'help',
      status: 'ok',
      ok: true,
      version: kernel.readProductVersion(),
      actions: ACTIONS
    };
    if (parsed.json) stdout.write(`${JSON.stringify(payload)}\n`);
    else stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }

  if (!ACTIONS.includes(parsed.action)) {
    const payload = { schemaVersion: 2, action: parsed.action || 'help', status: 'invalid_action', ok: false, message: `不支持的动作：${parsed.action}` };
    if (parsed.json) stdout.write(`${JSON.stringify(payload)}\n`);
    else stderr.write(`${payload.message}\n\n${HELP_TEXT}\n`);
    return 2;
  }

  const context = { env, platform, repoRoot: PRODUCT_ROOT };
  if (parsed.action === 'why') {
    const { runWhy, formatWhy, shouldColor } = await import('../core/why.mjs');
    const result = await runWhy(parsed.options, context);
    if (parsed.json) stdout.write(`${JSON.stringify(result)}\n`);
    else stdout.write(`${formatWhy(result, { color: shouldColor(stdout, env), env, platform })}\n`);
    return result.ok ? 0 : 1;
  }
  const result = parsed.action === 'quickstart'
    ? await kernel.runQuickstart(parsed.options, context)
    : await kernel.runAction(parsed.action, parsed.options, context);
  if (parsed.json) stdout.write(`${JSON.stringify(result)}\n`);
  else stdout.write(`${formatHuman(result)}\n`);
  if (Number.isInteger(result?.exitCode)) return result.exitCode;
  return result.ok ? 0 : 1;
}

// 只在作为入口脚本执行时跑：被测试 import 时不应产生副作用。
// Windows 上盘符 / 目录名大小写不固定（C: vs c:），比较前统一折叠。
// npx / npm i -g 在 macOS / Linux 上经 node_modules/.bin 的符号链接启动：argv[1] 是链接本身，
// 必须先解析真实路径再比较，否则整个 CLI 静默不执行、退出码还是 0。
function realOrResolved(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function isMain() {
  try {
    if (!process.argv[1]) return false;
    const self = realOrResolved(fileURLToPath(import.meta.url));
    const invoked = realOrResolved(process.argv[1]);
    if (process.platform !== 'win32') return invoked === self;
    return invoked.toLowerCase() === path.resolve(self).toLowerCase();
  } catch {
    return false;
  }
}

if (isMain()) {
  runCli().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
