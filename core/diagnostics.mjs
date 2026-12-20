// 跨平台诊断告警：scan 写进 map.censusSummary.warnings 的那一组条目。
//
// scripts/census.ps1 在 Windows 上做的是完整盘点（会执行候选、探测版本）；
// 这里不是它的替代品，而是"零执行"的等价子集：只用地图里已有的记录、声明文件
// 与 PATH 快照，就能给出同类告警。因此：
//   · 绝不 spawn 任何进程，也绝不写文件；
//   · 每条告警的形状与 census.ps1 的 New-Warning 一致（kind / tool / message / action / detail）；
//   · kind 只使用 census 已有的 ASCII 代码，不发明新的语义。
//
// 告警是给人看的事实陈述，不是选择逻辑：它们不参与 find 的选路，也不改变 ok。

import path from 'node:path';
import {
  canonicalToolName,
  findPathCommand,
  isShimPath,
  isStoreAlias,
  isWindowsPlatform,
  isWindowsUnixScript,
  isHostRuntimePath,
  normalizePath,
  statOrLstat
} from './classifier.mjs';
import { parseTimestampMs } from './storage.mjs';
import { candidateSatisfiesRequirement, isRequirementSupported } from './version.mjs';

// 与 census.ps1 的 bootstrap 文案保持一致：告警的 action 里会引用它。
const BOOTSTRAP_CMD = 'scripts\\map.ps1 bootstrap';

function warning(kind, tool, message, action, detail = '') {
  return { kind, tool, message, action, detail };
}

function toolNameOf(key) {
  const name = canonicalToolName(String(key ?? ''));
  return name || String(key ?? '');
}

// 地图条目 → 候选列表（路径去重）。地图可能保留别名键，这里按规范名合并。
function collectEntries(tools, platform) {
  const entries = new Map();
  for (const [key, entry] of Object.entries(tools ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const name = toolNameOf(key);
    if (!entries.has(name)) entries.set(name, { name, candidates: [] });
    const bucket = entries.get(name);
    for (const candidate of Array.isArray(entry.candidates) ? entry.candidates : []) {
      if (candidate?.path) bucket.candidates.push(candidate);
    }
  }
  for (const bucket of entries.values()) {
    const seen = new Set();
    bucket.candidates = bucket.candidates.filter((candidate) => {
      const key = normalizePath(candidate.path, platform);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return entries;
}

// 与 readonly.mjs 的 liveView 同一口径：地图里的 verified 必须由磁盘状态背书。
function liveView(candidate, env, platform, pathDirs) {
  const view = { ...candidate };
  if (!candidate?.path) return view;
  if (isHostRuntimePath(candidate.path)) view.source = 'ide-host';
  view.reachable = pathDirs.has(normalizePath(path.dirname(candidate.path), platform));
  const info = statOrLstat(candidate.path, platform);
  if (!info || info.isDirectory() || info.size === 0) {
    view.verification = 'unavailable';
    view.usable = false;
    return view;
  }
  if (isWindowsPlatform(platform) && (path.extname(candidate.path).toLowerCase() === '.ps1' || isWindowsUnixScript(candidate.path, platform))) {
    view.verification = 'skipped';
    view.usable = null;
    return view;
  }
  if (isShimPath(candidate.path, env, platform) || isStoreAlias(candidate.path)) {
    view.verification = 'skipped';
    view.usable = null;
    return view;
  }
  const recorded = parseTimestampMs(candidate.modifiedAt);
  if (!candidate.verification || candidate.size !== info.size || recorded === null || Math.abs(recorded - info.mtimeMs) > 1) {
    view.verification = 'unverified';
    view.usable = null;
  }
  return view;
}

function pathDirsOf(env, platform) {
  const separator = isWindowsPlatform(platform) ? ';' : ':';
  const out = new Set();
  for (const raw of String(env.PATH ?? env.Path ?? '').split(separator)) {
    const dir = normalizePath(raw.trim().replace(/^"|"$/g, ''), platform);
    if (dir) out.add(dir);
  }
  return out;
}

// ide-host 与 conda-env 是"宿主/环境私有"副本，不算机器的常规安装。
function usableForSelection(candidate) {
  return candidate.verification === 'verified' && !candidate.isShim && candidate.source !== 'ide-host' && candidate.source !== 'conda-env';
}

function sortedPairs(map) {
  return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// 声明里"指定了 node"的专用文件：package.json 的 engines 不算（它只给警告，不切版本）。
const NODE_DECLARATION_FILES = new Set(['.nvmrc', '.node-version', '.tool-versions', 'mise.toml', 'mise.local.toml', '.mise.toml', '.mise.local.toml']);

function declaresNodeElsewhere(declarations) {
  for (const declaration of declarations ?? []) {
    const file = String(declaration?.path ?? '');
    const base = path.basename(file).toLowerCase();
    const parent = path.basename(path.dirname(file)).toLowerCase();
    const dedicated = NODE_DECLARATION_FILES.has(base) || (parent === '.mise' && base === 'config.toml');
    if (dedicated && declaration.tools?.node) return true;
  }
  return false;
}

/**
 * 计算扫描告警（纯只读、零 spawn）。
 *
 * @param {object} params
 * @param {object} params.tools 地图的 tools 对象
 * @param {Array} params.declarations getDeclarations() 的结果
 * @param {object} params.env 环境变量
 * @param {string} params.platform process.platform 或测试模拟平台
 * @returns {Array<{kind: string, tool: string, message: string, action: string, detail: string}>}
 */
export function computeScanWarnings({ tools, declarations = [], env = process.env, platform = process.platform } = {}) {
  const out = [];
  const pathDirs = pathDirsOf(env, platform);
  const entries = collectEntries(tools, platform);

  // --- 1) STUB：命令解析到 Store 别名，或已登记的副本实测不可用 ---
  const commandNames = new Set(entries.keys());
  for (const declaration of declarations) {
    for (const key of Object.keys(declaration.tools ?? {})) commandNames.add(toolNameOf(key));
  }
  const stubbed = new Set();
  for (const name of [...commandNames].sort()) {
    const resolved = findPathCommand(name, env, platform);
    if (!resolved || !isStoreAlias(resolved)) continue;
    out.push(warning(
      'STUB',
      name,
      `命令 '${name}' 解析到 '${resolved}'，这是应用执行别名：目标应用没装时调用会静默失败，而 Get-Command / where.exe 都会把它当成可用命令。`,
      '换用其它命令，或安装该别名对应的应用',
      resolved
    ));
    stubbed.add(name);
  }
  for (const bucket of entries.values()) {
    if (stubbed.has(bucket.name)) continue;
    const broken = bucket.candidates.find((candidate) => {
      if (!pathDirs.has(normalizePath(path.dirname(candidate.path), platform))) return false;
      return liveView(candidate, env, platform, pathDirs).verification === 'unavailable';
    });
    if (!broken) continue;
    out.push(warning(
      'STUB',
      bucket.name,
      `已登记的 '${bucket.name}'（${broken.path}）当前无法执行（文件缺失或 0 字节）；PATH 上仍可能解析到它。`,
      '确认路径或设备恢复后执行 update；确实要换成另一份副本时再 add 登记',
      broken.path
    ));
  }

  // --- 2) PATH_ORDER：项目要求的版本在地图里存在，但 PATH 上先赢的是另一份 ---
  // 合并顺序与 getDeclaredVersions 一致：项目声明优先，先出现的胜出。
  const orderedDeclarations = [
    ...declarations.filter((item) => item.scope === 'project'),
    ...declarations.filter((item) => item.scope !== 'project')
  ];
  const requirements = new Map();
  for (const declaration of orderedDeclarations) {
    for (const [key, value] of Object.entries(declaration.tools ?? {})) {
      const name = toolNameOf(key);
      if (!requirements.has(name)) requirements.set(name, { version: String(value), file: String(declaration.path ?? '') });
    }
  }
  for (const [name, required] of sortedPairs(requirements)) {
    if (!isRequirementSupported(required.version)) continue;
    const bucket = entries.get(name);
    if (!bucket) continue;
    const resolved = findPathCommand(name, env, platform);
    if (!resolved) continue;
    const resolvedKey = normalizePath(resolved, platform);
    const match = bucket.candidates.find((candidate) => normalizePath(candidate.path, platform) === resolvedKey);
    if (!match) continue;
    const view = liveView(match, env, platform, pathDirs);
    if (!usableForSelection(view) || candidateSatisfiesRequirement(view, required.version, name)) continue;
    const satisfying = bucket.candidates
      .map((candidate) => liveView(candidate, env, platform, pathDirs))
      .filter((candidate) => usableForSelection(candidate) && candidateSatisfiesRequirement(candidate, required.version, name));
    if (!satisfying.length) continue;
    out.push(warning(
      'PATH_ORDER',
      name,
      `声明要求 ${name} ${required.version}（${required.file}），地图里有 ${satisfying[0].version || '另一版'}（${satisfying[0].path}），但 '${name}' 解析到 '${resolved}'（${view.version || '未知版本'}）。未激活管理器的场景（cmd、图形程序、IDE 任务、-NoProfile 脚本）会用到错版本。`,
      '交互式会话里激活管理器会把 shims 前置来救场；需要用确定版本时先查地图拿绝对路径，不要依赖 PATH 顺序',
      `${resolved} | ${satisfying.slice(0, 3).map((candidate) => candidate.path).join(' | ')}`
    ));
  }

  // --- 3) SHADOWED：同一工具有多份可用副本，其中一些不在 PATH 上 ---
  for (const bucket of entries.values()) {
    const usable = bucket.candidates
      .map((candidate) => liveView(candidate, env, platform, pathDirs))
      .filter((candidate) => usableForSelection(candidate));
    if (usable.length < 2) continue;
    // 同一目录下的多份（例如 bin/ 与根目录）不算遮蔽，只有真正不同位置才提示。
    const dirs = new Set(usable.map((candidate) => normalizePath(path.dirname(candidate.path), platform)));
    if (dirs.size < 2) continue;
    const hidden = usable.filter((candidate) => !candidate.reachable);
    if (!hidden.length) continue;
    out.push(warning(
      'SHADOWED',
      bucket.name,
      `'${bucket.name}' 在地图里有 ${usable.length} 份可用副本，其中 ${hidden.length} 份不在 PATH 上，无法被直接调用。`,
      '要固定用某一版就写进声明文件（或 add 时加 prefer），不要靠 PATH 顺序记住它',
      hidden.map((candidate) => candidate.path).join(' | ')
    ));
  }

  // --- 4) MISSING：声明要求可判定，但地图里没有任何满足它的可用副本 ---
  for (const [name, required] of sortedPairs(requirements)) {
    if (!isRequirementSupported(required.version)) continue;
    const bucket = entries.get(name);
    const candidates = (bucket?.candidates ?? []).map((candidate) => liveView(candidate, env, platform, pathDirs));
    if (candidates.some((candidate) => usableForSelection(candidate) && candidateSatisfiesRequirement(candidate, required.version, name))) continue;
    out.push(warning(
      'MISSING',
      name,
      `声明文件 '${required.file}' 要求 ${name} ${required.version}，但地图里没有任何满足这一要求的可用副本（既不在 PATH 上，也没有被登记为可用）。`,
      `执行 mise install 把它装上（新机器可直接跑 ${BOOTSTRAP_CMD}），或在明确授权后扫描/登记已有副本`,
      required.file
    ));
  }

  // --- 5) UNDECLARED：只有 package.json 的 engines 提到 node ---
  const projectDeclarations = declarations.filter((item) => item.scope === 'project');
  const packageJson = projectDeclarations.find((item) => path.basename(String(item.path)).toLowerCase() === 'package.json');
  if (packageJson?.tools?.node && !declaresNodeElsewhere(projectDeclarations)) {
    out.push(warning(
      'UNDECLARED',
      'node',
      `当前项目的 package.json 要求 node ${packageJson.tools.node}，但没有任何工具读得到的声明文件。engines 只在版本不符时给警告，不会切换版本。`,
      '在项目根目录建 mise.toml（[tools] node = "22"）或 .tool-versions（nodejs 22）；之后 cd 进项目会自动用对版本',
      String(packageJson.path ?? '')
    ));
  }

  // --- 6) PATH_DIRT：重复条目，以及（Windows）带引号的条目 ---
  const rawParts = String(env.PATH ?? env.Path ?? '').split(isWindowsPlatform(platform) ? ';' : ':');
  const dupes = [];
  const quoted = [];
  const seenDirs = new Set();
  for (const raw of rawParts) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    if (/^".*"$/.test(text)) quoted.push(text);
    const key = normalizePath(text.replace(/^"|"$/g, ''), platform);
    if (!key) continue;
    if (seenDirs.has(key)) dupes.push(text);
    else seenDirs.add(key);
  }
  if (dupes.length || quoted.length) {
    const parts = [];
    if (dupes.length) parts.push(`${dupes.length} 个重复条目`);
    if (quoted.length) parts.push(`${quoted.length} 个带引号的条目`);
    out.push(warning(
      'PATH_DIRT',
      'PATH',
      `PATH 里有 ${parts.join('和')}。它们不改变解析结果，但会挤占 PATH 长度，并让「改了却没生效」这类问题更难查。`,
      '清理这些条目（重复条目可以直接删掉）',
      [...dupes, ...quoted].join(' | ')
    ));
  }

  return out;
}
