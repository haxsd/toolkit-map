// why：解释"agent 敲下 <工具> 时到底会跑到哪一份、为什么是它"。
//
// 这是 find / scan 诊断的人读视图，不是新的选择逻辑：
//   · PATH 解析与 findPathCommand 同口径，逐目录列出全部命中（第一个就是赢家）；
//   · 其余候选来自 discoverToolCandidatePaths 与地图里已登记的副本；
//   · 项目要求走 readonly.getRequirement（与 find / check 同一份声明解析）；
//   · 版本优先取地图里仍由磁盘背书的记录，否则按 isProbeSafe 护栏执行一次版本探测
//     （shim、商店别名、环境内部副本一律不执行）。
// 只读：不写地图、不改 PATH、不安装。

import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  canonicalToolName,
  classifySource,
  fileExists,
  isEnvInternal,
  isHostRuntimePath,
  isProbeSafe,
  isShimPath,
  isStoreAlias,
  isWindowsPlatform,
  isWindowsUnixScript,
  normalizePath,
  statOrLstat
} from './classifier.mjs';
import { buildNoProbeCandidate, discoverToolCandidatePaths } from './discovery.mjs';
import { CoreError, getCanonicalMapEntry, getMapPath, isValidToolName, parseTimestampMs, readMap } from './storage.mjs';
import { probeVersion } from './prober.mjs';
import { candidateSatisfiesRequirement, isRequirementSupported, versionSortKey } from './version.mjs';
import { getRequirement } from './readonly.mjs';

// 一次 why 最多执行多少个候选的版本探测：python 这类工具在开发机上动辄十几份。
const MAX_PROBES = 12;

// PATH 逐目录解析：与 findPathCommand 完全同口径（Windows 按 PATHEXT 顺序取该目录第一个命中），
// 但不在第一个命中处停下。重复目录只保留第一次出现。
function pathChain(command, env, platform) {
  const windows = isWindowsPlatform(platform);
  const separator = windows ? ';' : ':';
  let exts = [''];
  if (windows) {
    exts = String(env.PATHEXT ?? '').split(';').filter(Boolean);
    if (!exts.length) exts = ['.com', '.exe', '.bat', '.cmd'];
    if (path.win32.extname(command)) exts = ['', ...exts];
  }
  const out = [];
  const seenDirs = new Set();
  const dirs = String(env.PATH ?? env.Path ?? '').split(separator);
  for (let index = 0; index < dirs.length; index += 1) {
    const dir = dirs[index].trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const dirKey = normalizePath(dir, platform);
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    for (const ext of exts) {
      const file = windows ? path.win32.join(dir, command + ext) : path.posix.join(dir, command + ext);
      if (fileExists(file, platform)) { out.push({ file, pathIndex: index + 1 }); break; }
    }
  }
  return out;
}

function kindOf(file, env, platform) {
  if (isStoreAlias(file)) return 'alias';
  if (isShimPath(file, env, platform)) return 'shim';
  const info = statOrLstat(file, platform);
  if (!info || info.isDirectory() || info.size === 0) return 'broken';
  return 'binary';
}

function realTarget(file) {
  try {
    const target = realpathSync(file);
    return target !== file ? target : '';
  } catch {
    return '';
  }
}

// 地图里的版本只有在文件大小与修改时间都没变时才可信（与 liveView 同一口径）。
function recordedVersion(recorded, file, platform) {
  if (!recorded?.version || recorded.verification !== 'verified') return '';
  const info = statOrLstat(file, platform);
  const stamp = parseTimestampMs(recorded.modifiedAt);
  if (!info || recorded.size !== info.size || stamp === null || Math.abs(stamp - info.mtimeMs) > 1) return '';
  return String(recorded.version);
}

function compareVersionsDesc(left, right) {
  // versionSortKey 是可按字符串比较的键；解析不了时为空串，自然排在最后。
  const a = versionSortKey(left.version || '');
  const b = versionSortKey(right.version || '');
  return a === b ? 0 : (a < b ? 1 : -1);
}

/**
 * why：解释命令解析链。返回 result('why', status, fields)。
 * context.probeVersion 可注入（测试用）；默认使用 prober.probeVersion。
 */
export async function runWhy(options = {}, context = {}) {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const probe = context.probeVersion ?? probeVersion;
  const base = { schemaVersion: 2, action: 'why' };
  try {
    if (!options.tool) throw new CoreError('invalid_argument', 'why 需要工具名，例如 toolkit-map why node。');
    const command = String(options.tool);
    const name = canonicalToolName(command);
    if (!isValidToolName(name)) throw new CoreError('invalid_argument', '工具名不能是路径或包含分隔符。');

    // 项目要求：声明看不懂时照样给出解析链，只是不做满足判定。
    let requirement = { version: '', source: '', scope: '' };
    let requirementError = '';
    try {
      requirement = getRequirement(options, name, { env, platform });
    } catch (error) {
      if (error?.code !== 'requirement_unsupported') throw error;
      requirementError = error.message;
    }
    if (!requirementError && !isRequirementSupported(requirement.version)) {
      requirementError = '无法判定版本要求：' + requirement.version + (requirement.source && requirement.scope !== 'argument' ? '（' + requirement.source + '）' : '');
    }
    const wanted = requirementError ? '' : requirement.version;

    // 地图可选：没有地图（例如 npx 首次运行）时只靠实时发现 + 探测。
    let mapEntry = null;
    try {
      const map = readMap(getMapPath(options, env, platform));
      if (map) mapEntry = getCanonicalMapEntry(map, name, command.toLowerCase(), platform);
    } catch {
      mapEntry = null;
    }
    const recordedByPath = new Map();
    for (const recorded of mapEntry?.candidates ?? []) {
      if (recorded?.path) recordedByPath.set(normalizePath(recorded.path, platform), recorded);
    }

    const entries = [];
    const seen = new Set();
    const add = (file, extra) => {
      const full = isWindowsPlatform(platform) ? path.win32.resolve(file) : path.posix.resolve(file);
      const key = normalizePath(full, platform);
      if (seen.has(key)) return;
      if (isEnvInternal(full, platform) || isWindowsUnixScript(full, platform)) return;
      // 管理器目录探测偶尔给出目录本身（例如 ~/.nvm/versions/node），它不是可执行副本。
      if (statOrLstat(full, platform)?.isDirectory()) return;
      seen.add(key);
      let source = classifySource(full, env, platform);
      if (isHostRuntimePath(full)) source = 'ide-host';
      entries.push({
        path: full,
        target: realTarget(full),
        version: '',
        source,
        kind: kindOf(full, env, platform),
        onPath: false,
        pathIndex: null,
        winner: false,
        satisfies: null,
        ...extra
      });
    };
    const chain = pathChain(command, env, platform);
    chain.forEach((hit, order) => add(hit.file, { onPath: true, pathIndex: hit.pathIndex, winner: order === 0 }));
    for (const file of discoverToolCandidatePaths(name, env, platform)) add(file, {});
    for (const recorded of mapEntry?.candidates ?? []) {
      if (recorded?.path && fileExists(recorded.path, platform)) add(recorded.path, {});
    }
    // 同一个真实文件（/bin → /usr/bin、Homebrew 链接）只算一份：PATH 上的重复标 sameAs，其余直接并掉。
    const byReal = new Map();
    const kept = [];
    for (const entry of entries) {
      const realKey = normalizePath(entry.target || entry.path, platform);
      const first = byReal.get(realKey);
      if (first) {
        if (!entry.onPath) continue;
        entry.sameAs = first.path;
      } else {
        byReal.set(realKey, entry);
      }
      // discovery 会顺带找 python3 之类的别名：记下它所在目录是否在 PATH 上，修复提示要用。
      if (!entry.onPath) entry.reachable = buildNoProbeCandidate(entry.path, env, platform).reachable;
      kept.push(entry);
    }
    entries.length = 0;
    entries.push(...kept);

    // 版本：地图背书优先，其次探测（有上限，PATH 上的先探）。
    const toProbe = [];
    for (const entry of entries) {
      const recorded = recordedByPath.get(normalizePath(entry.path, platform));
      const known = recordedVersion(recorded, entry.path, platform);
      if (known) { entry.version = known; entry.versionSource = 'map'; continue; }
      if (entry.kind !== 'binary') continue;
      if (!isProbeSafe(entry.path, env, platform)) { entry.versionSource = 'skipped'; continue; }
      toProbe.push(entry);
    }
    await Promise.all(toProbe.slice(0, MAX_PROBES).map(async (entry) => {
      try {
        entry.version = await probe(entry.path, { env, platform, toolName: name });
      } catch {
        entry.version = '';
      }
      entry.versionSource = entry.version ? 'probe' : 'unknown';
    }));

    if (wanted) {
      for (const entry of entries) {
        if (entry.kind === 'binary' && entry.version) entry.satisfies = candidateSatisfiesRequirement(entry, wanted, name);
      }
    }

    // 展示顺序：PATH 链按顺位，其余按版本从高到低。
    const onPath = entries.filter((entry) => entry.onPath);
    const offPath = entries.filter((entry) => !entry.onPath).sort(compareVersionsDesc);
    const ordered = [...onPath, ...offPath];
    const winner = onPath[0] ?? null;

    const verdict = decide({ command, name, winner, ordered, wanted, requirement, requirementError });
    const fields = {
      tool: name,
      requestedTool: command,
      found: Boolean(winner),
      path: winner?.path ?? '',
      version: winner?.version ?? '',
      requirement: { ...requirement, satisfied: winner ? winner.satisfies : null, ...(requirementError ? { unsupported: true, message: requirementError } : {}) },
      verdict: verdict.code,
      summary: verdict.summary,
      fix: verdict.fix,
      chain: ordered,
      project: options.project ? (isWindowsPlatform(platform) ? path.win32.resolve(String(options.project)) : path.posix.resolve(String(options.project))) : '',
      mapUsed: Boolean(mapEntry)
    };
    return { ...base, status: verdict.status, ok: verdict.ok, ...fields };
  } catch (error) {
    const code = error?.code && typeof error.code === 'string' ? error.code : 'operation_failed';
    return { ...base, status: code, ok: false, message: error?.message ?? String(error), found: false, path: '' };
  }
}

// 只给一句话：要么"无需处理"，要么最直接的只读修法。
function decide({ command, name, winner, ordered, wanted, requirement, requirementError }) {
  const from = requirement.source && requirement.scope !== 'argument' ? path.basename(String(requirement.source)) : '';
  // 只有声明写在 mise 直接读取的文件里时，"mise exec" 才是可靠的修法。
  const viaMise = /^(\.?mise(\.local)?\.toml|config\.toml|\.tool-versions)$/i.test(from) ? '，或 mise exec -- ' + command : '';
  const satisfying = ordered.filter((entry) => entry.satisfies === true);
  const best = satisfying.find((entry) => entry.source !== 'ide-host') ?? satisfying[0] ?? null;
  const usable = ordered.filter((entry) => entry.kind === 'binary');

  if (!winner) {
    if (usable.length) {
      const pick = best ?? usable[0];
      const alias = path.basename(pick.path).replace(/\.(exe|cmd|bat|com)$/i, '');
      const viaAlias = pick.reachable && alias.toLowerCase() !== command.toLowerCase();
      return {
        code: 'not_on_path', status: 'not_found', ok: false,
        summary: 'PATH 上没有 ' + command + '，本机另有 ' + usable.length + ' 份副本。',
        fix: viaAlias ? '改用 ' + alias + '（PATH 上已有），或直接用绝对路径 ' + pick.path + '。'
                      : '直接用绝对路径 ' + pick.path + '，或把它所在目录加入 PATH。'
      };
    }
    return {
      code: 'not_found', status: 'not_found', ok: false,
      summary: '本次搜索范围内没有找到 ' + command + '。',
      fix: wanted ? '先安装满足 ' + wanted + ' 的 ' + name + '（toolkit-map 不替你安装），再运行 toolkit-map why ' + command + '。'
                  : '先安装 ' + name + '（toolkit-map 不替你安装）；装在非常规位置时用 toolkit-map add 登记。'
    };
  }
  if (winner.kind === 'alias') {
    return {
      code: 'stub', status: 'no_usable_candidate', ok: false,
      summary: command + ' 解析到 Windows 商店应用执行别名：目标应用没装时调用会静默失败。',
      fix: best || usable.length ? '改用绝对路径 ' + (best ?? usable[0]).path + '，或在「应用执行别名」设置里关掉 ' + command + '。'
                                 : '在「应用执行别名」设置里关掉 ' + command + '，再安装真正的 ' + name + '。'
    };
  }
  if (winner.kind === 'broken') {
    return {
      code: 'broken', status: 'no_usable_candidate', ok: false,
      summary: 'PATH 第一个命中 ' + winner.path + ' 是空文件或已失效。',
      fix: best || usable.length ? '改用绝对路径 ' + (best ?? usable[0]).path + '，并删掉失效条目。' : '删掉失效条目后重新安装 ' + name + '。'
    };
  }
  if (requirementError) {
    return {
      code: 'requirement_unsupported', status: 'requirement_unsupported', ok: false,
      summary: '命中 ' + winner.path + '，但项目声明的版本写法无法判定。',
      fix: '用 toolkit-map why ' + command + ' --version <版本> 明确要求，或通过管理器执行（mise exec -- ' + command + '）。'
    };
  }
  if (winner.kind === 'shim') {
    return {
      code: 'shim', status: 'ok', ok: true,
      summary: command + ' 命中的是版本管理器的 shim，实际版本由管理器按当前目录决定。',
      fix: best ? '需要确定版本时直接用 ' + best.path + '，或 mise exec -- ' + command + '。'
                : '需要确定版本时用 mise exec -- ' + command + '，或 toolkit-map find ' + name + ' 拿绝对路径。'
    };
  }
  if (!wanted) {
    return {
      code: 'undeclared', status: 'ok', ok: true,
      summary: '项目没有声明 ' + name + ' 版本，agent 会用 PATH 第一个命中' + (winner.version ? ' ' + winner.version : '') + '。',
      fix: '无需处理；要固定版本就在项目里写 mise.toml 或 .tool-versions。'
    };
  }
  if (winner.satisfies === true) {
    return {
      code: 'match', status: 'ok', ok: true,
      summary: '命中的 ' + winner.version + ' 满足项目要求 ' + wanted + (from ? '（' + from + '）' : '') + '。',
      fix: '无需处理。'
    };
  }
  if (winner.satisfies === null) {
    return {
      code: 'unknown', status: 'ok', ok: true,
      summary: '命中 ' + winner.path + '，但没有读到它的版本，无法对照要求 ' + wanted + '。',
      fix: '运行 ' + winner.path + ' --version 手动确认，或 toolkit-map update ' + name + ' 重新登记。'
    };
  }
  const head = '命中的 ' + winner.version + ' 不满足项目要求 ' + wanted + (from ? '（' + from + '）' : '') + '。';
  if (best?.onPath) {
    return {
      code: 'mismatch', status: 'version_mismatch', ok: false,
      summary: head,
      fix: '满足要求的 ' + best.version + ' 在 PATH 第 ' + best.pathIndex + ' 位，被第 ' + winner.pathIndex + ' 位遮蔽；调用时用绝对路径 ' + best.path + viaMise + '。'
    };
  }
  if (best) {
    return {
      code: 'mismatch', status: 'version_mismatch', ok: false,
      summary: head,
      fix: '本机已有满足要求的 ' + best.version + '（不在 PATH 上）；调用时用绝对路径 ' + best.path + '。'
    };
  }
  return {
    code: 'mismatch', status: 'version_mismatch', ok: false,
    summary: head,
    fix: '本机没有满足 ' + wanted + ' 的 ' + name + '；先安装一份（toolkit-map 不替你安装），不要降级使用。'
  };
}

// ---------- 终端渲染 ----------

const SOURCE_LABEL = {
  warehouse: '统一仓库',
  manager: '管理器',
  system: '系统',
  manual: '',
  'ide-host': 'IDE 私有',
  'conda-base': 'conda',
  'conda-env': 'conda 环境'
};

const VERDICT_BADGE = {
  match: ['✓', '符合要求', 'green'],
  undeclared: ['✓', '未声明版本', 'green'],
  shim: ['~', '经 shim 转发', 'yellow'],
  unknown: ['?', '版本未知', 'yellow'],
  requirement_unsupported: ['?', '要求无法判定', 'yellow'],
  mismatch: ['✗', '版本不符', 'red'],
  not_on_path: ['✗', '不在 PATH 上', 'red'],
  not_found: ['✗', '没有找到', 'red'],
  stub: ['✗', '商店别名', 'red'],
  broken: ['✗', '副本失效', 'red']
};

const ANSI = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39] };

// 终端显示宽度：CJK 与全角字符占两列（不追求完整的 East Asian Width，只覆盖本输出用到的范围）。
export function displayWidth(text) {
  let width = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    width += (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6))) ? 2 : 1;
  }
  return width;
}

function pad(text, width) {
  return String(text) + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** 是否输出颜色：与 Node 自身一致，FORCE_COLOR 优先，其次 NO_COLOR；非 TTY 与 TERM=dumb 降级为纯文本。 */
export function shouldColor(stream, env = process.env) {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') return env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false';
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  return Boolean(stream?.isTTY);
}

/**
 * why 的人读输出：一屏看清命中谁、为什么、差在哪、怎么修。
 * @param {object} res runWhy 的结果
 * @param {{color?: boolean, env?: object, platform?: string}} options
 */
export function formatWhy(res, { color = false, env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const paint = (style, text) => {
    if (!color || !text) return String(text ?? '');
    return style.split('+').reduce((out, name) => '\u001b[' + ANSI[name][0] + 'm' + out + '\u001b[' + ANSI[name][1] + 'm', String(text));
  };
  if (!res || res.action !== 'why' || !Array.isArray(res.chain)) {
    return paint('red', '✗ ') + (res?.message || 'why 没有得到结果。');
  }
  const home = isWindowsPlatform(platform) ? (env.USERPROFILE || '') : (env.HOME || '');
  const tidy = (file) => {
    const text = String(file ?? '');
    if (!home || home.length < 2) return text;
    const lowerText = isWindowsPlatform(platform) ? text.toLowerCase() : text;
    const lowerHome = isWindowsPlatform(platform) ? home.toLowerCase() : home;
    if (lowerText === lowerHome) return '~';
    const sep = isWindowsPlatform(platform) ? '\\' : '/';
    return lowerText.startsWith(lowerHome + sep) ? '~' + text.slice(home.length) : text;
  };
  const [glyph, label, tone] = VERDICT_BADGE[res.verdict] ?? ['·', res.verdict, 'yellow'];
  const wanted = res.requirement?.unsupported ? '' : String(res.requirement?.version ?? '');
  const lines = [''];
  lines.push('  ' + paint('bold', res.requestedTool || res.tool) + '  ' + paint(tone + '+bold', glyph + ' ' + label));
  lines.push('  ' + paint('dim', res.summary));
  lines.push('');

  const winner = res.chain.find((entry) => entry.winner);
  const LABEL = 6;
  if (winner) {
    lines.push('  ' + paint('dim', pad('命中', LABEL)) + tidy(winner.path) + (winner.version ? paint('dim', '  ·  ') + paint('bold', winner.version) : ''));
    if (winner.target) lines.push('  ' + pad('', LABEL) + paint('dim', '→ ' + tidy(winner.target)));
  }
  if (wanted) {
    const base = res.project || cwd;
    let from = '';
    if (res.requirement?.source) {
      if (res.requirement.scope === 'argument') from = '--version';
      else {
        const pathApi = isWindowsPlatform(platform) ? path.win32 : path.posix;
        const rel = pathApi.relative(base, res.requirement.source);
        from = rel && !rel.startsWith('..') && !pathApi.isAbsolute(rel) ? rel : tidy(res.requirement.source);
      }
    }
    lines.push('  ' + paint('dim', pad('要求', LABEL)) + paint('bold', wanted) + (from ? paint('dim', '  ·  ' + from) : ''));
  } else if (res.requirement?.unsupported) {
    lines.push('  ' + paint('dim', pad('要求', LABEL)) + paint('yellow', '无法判定') + paint('dim', '  ·  ' + tidy(res.requirement.source || '')));
  }

  const onPath = res.chain.filter((entry) => entry.onPath);
  const offPath = res.chain.filter((entry) => !entry.onPath);
  const MAX_OFF = 6;
  const shownOff = offPath.slice(0, MAX_OFF);
  const rows = [...onPath, ...shownOff];
  if (rows.length) {
    const versionText = (entry) => entry.version || (entry.kind === 'shim' ? 'shim' : entry.kind === 'alias' ? '别名' : entry.kind === 'broken' ? '失效' : '?');
    const posText = (entry) => (entry.onPath ? '#' + entry.pathIndex : '');
    const wPos = Math.max(...rows.map((entry) => displayWidth(posText(entry))), 2);
    const wVer = Math.max(...rows.map((entry) => displayWidth(versionText(entry))), 4);
    const row = (entry) => {
      const marker = entry.winner ? paint(tone, '●') : entry.onPath ? '○' : paint('dim', '·');
      let mark = ' ';
      if (entry.satisfies === true) mark = paint('green', '✓');
      else if (entry.satisfies === false) mark = paint('red', '✗');
      const version = entry.version
        ? (entry.satisfies === false ? paint('red', versionText(entry)) : entry.satisfies === true ? paint('green', versionText(entry)) : versionText(entry))
        : paint('dim', versionText(entry));
      const padVersion = version + ' '.repeat(Math.max(0, wVer - displayWidth(versionText(entry))));
      const notes = [];
      const sourceLabel = SOURCE_LABEL[entry.source] ?? entry.source ?? '';
      if (entry.winner) notes.push('← 命中');
      else if (entry.sameAs) notes.push('同一文件');
      else if (entry.onPath) notes.push('被 #' + (winner?.pathIndex ?? '?') + ' 遮蔽');
      if (entry.kind === 'shim' && !entry.winner) notes.push('shim');
      if (sourceLabel) notes.push(sourceLabel);
      const body = '  ' + marker + ' ' + paint('dim', pad(posText(entry), wPos)) + '  ' + padVersion + ' ' + mark + '  ' + tidy(entry.path);
      const text = notes.length ? body + '  ' + paint(entry.winner ? tone : 'dim', notes.join(' · ')) : body;
      return text;
    };
    lines.push('');
    if (onPath.length) {
      lines.push('  ' + paint('bold', '解析链') + paint('dim', '  按 PATH 顺位，第一个命中的就是 agent 会用的'));
      for (const entry of onPath) lines.push(row(entry));
    }
    if (shownOff.length) {
      if (onPath.length) lines.push('');
      lines.push('  ' + paint('bold', '不在 PATH 上') + paint('dim', '  直接敲 ' + (res.requestedTool || res.tool) + ' 轮不到它们'));
      for (const entry of shownOff) lines.push(row(entry));
      if (offPath.length > shownOff.length) lines.push('  ' + paint('dim', '  … 另有 ' + (offPath.length - shownOff.length) + ' 份，--json 查看全部'));
    }
  }
  lines.push('');
  // 修复提示按"；"断行，路径里的家目录折成 ~，长句也能一屏放下。
  const fixParts = String(res.fix ?? '').split('；').map((part, index, all) => part + (index < all.length - 1 ? '；' : ''));
  const homeText = home && home.length > 1 ? home : '';
  fixParts.forEach((part, index) => {
    const text = homeText ? part.split(homeText + (isWindowsPlatform(platform) ? '\\' : '/')).join('~' + (isWindowsPlatform(platform) ? '\\' : '/')) : part;
    lines.push('  ' + (index === 0 ? paint('cyan+bold', '修复') : '    ') + '  ' + text);
  });
  lines.push('');
  // 某些段落为空时会留下连续空行，收成一行。
  return lines.filter((line, index) => !(line === '' && lines[index - 1] === '')).join('\n');
}
