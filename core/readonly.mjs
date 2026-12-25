// 只读动作（status / find / doctor）：与 scripts/map-core.ps1 的 Invoke-Status /
// Invoke-Find / Invoke-Doctor 对齐。这是 MCP 的原生快路径：不启动 PowerShell、
// 不执行任何候选、不写任何文件。
//
// 与 PS 版唯一的语义差异都在"展示层"：
//   · doctor 的 host 检查显示 `node <version> (core)`，PS 版显示 PowerShell 版本；
//   · bundle.host 改成 node 侧信息。
// 决策字段（status / path / version / reason / maintenance…）必须逐字段一致，
// 双端对拍测试锁定这一点。

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  candidateIdForPath,
  candidateNote,
  canonicalToolName,
  fileExists,
  classifySource,
  envHome,
  getWarehouseRoot,
  isEnvInternal,
  isHostRuntimePath,
  isProbeSafe,
  isShimPath,
  isStoreAlias,
  isWindowsPlatform,
  isWindowsUnixScript,
  loadToolsConfig,
  statOrLstat,
  normalizePath,
  pathJoin
} from './classifier.mjs';
import { getDeclarations, getSubprojectDeclarations } from './declarations.mjs';
import { buildNoProbeCandidate, discoverToolCandidatePaths, getNormalizedPathDirs } from './discovery.mjs';
import { findPathCommand } from './classifier.mjs';
import {
  CoreError,
  getCanonicalMapEntry,
  getMaintenancePolicy,
  getMapAgeHours,
  getMapPath,
  isValidToolName,
  parseTimestampMs,
  readMap
} from './storage.mjs';
import {
  candidateSatisfiesRequirement,
  isRequirementSupported,
  splitRequirementAlternatives,
  versionSortKey
} from './version.mjs';

const PRODUCT_ROOT = path.dirname(fileURLToPath(new URL('.', import.meta.url)));
const HOME_TOKEN_PAIRS = ['USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA'];

export function readProductVersion() {
  try {
    return readFileSync(path.join(PRODUCT_ROOT, 'VERSION'), 'utf8').trim();
  } catch {
    return '';
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

function fileInfo(file) {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

// 结果信封：与 New-MapResult 一致（schemaVersion/action/status/ok 打头）。
function result(action, status, fields = {}, ok = true) {
  return { schemaVersion: 2, action, status, ok, ...fields };
}

function failResult(action, error) {
  const code = error?.code && typeof error.code === 'string' ? error.code : 'operation_failed';
  return result(action, code, { message: error?.message ?? String(error), found: false, path: '' }, false);
}

export function setUniqueCandidateIds(candidates, platform) {
  for (const candidate of candidates) candidate.id = candidateIdForPath(candidate.path, platform);
  return candidates;
}

// 与 map.ps1 的 Invoke-Status 同一口径：$map.tools.Keys | Get-ToolkitCanonicalName | Sort -Unique。
// 注意 PS 的 Sort-Object -Unique 是大小写不敏感的，python/Python 会被并成一条；
// 这里用 Set 的去重（区分大小写）后再按大小写不敏感合并一次，保证计数一致。
export function countCanonicalTools(map) {
  const names = Object.keys(map.tools ?? {}).map((name) => canonicalToolName(name));
  const folded = new Map();
  for (const name of [...names].sort()) {
    const key = name.toLowerCase();
    if (!folded.has(key)) folded.set(key, name);
  }
  return folded.size;
}

// ---------- status ----------

function statusResult(options, context, mapPath, map) {
  const { env, platform } = context;
  const ifMissing = result('status', 'map_missing', { exists: false, mapFile: mapPath, hint: '先执行 setup 或 scan。' }, false);
  if (!map) return ifMissing;

  const age = getMapAgeHours(map.scannedAt);
  // 旧地图可能同时保留 canonical 与历史别名键；状态按路径去重，避免同一离线路径重复抬高告警数量。
  const dead = new Set();
  for (const entry of Object.values(map.tools ?? {})) {
    for (const candidate of Array.isArray(entry?.candidates) ? entry.candidates : []) {
      if (candidate?.path && !fileExists(candidate.path, platform)) dead.add(normalizePath(candidate.path, platform));
    }
  }
  const toolCount = countCanonicalTools(map);
  const PATH = String(env.PATH ?? env.Path ?? '');
  const changed = String(map.pathSnapshot ?? '') !== PATH;
  const policy = getMaintenancePolicy(map);
  const maxAge = options.maxAgeHoursExplicit && Number(options.maxAgeHours) > 0 ? Number(options.maxAgeHours) : Number(policy.maxMapAgeHours);
  const stale = age === null || age > maxAge;

  const hints = [];
  if (stale) {
    hints.push(policy.autoUpdate
      ? '完整扫描已过期；agent 可按策略对具体工具执行 update，完整 scan 仍建议确认。'
      : '完整扫描已过期；经用户确认后可执行 scan。');
  }
  if (dead.size) hints.push('存在暂时不可访问的登记；确认路径或设备恢复后可执行 update。');
  if (changed) hints.push('当前进程 PATH 与最近扫描时不同，可能是会话激活造成；find 按当前进程 PATH 判断。');
  if (!hints.length) hints.push('地图可用。');

  return result('status', 'ok', {
    exists: true,
    mapFile: mapPath,
    scannedAt: map.scannedAt ?? null,
    updatedAt: map.updatedAt ?? null,
    ageHours: round1(age),
    maxAgeHours: maxAge,
    stale,
    tools: toolCount,
    deadCandidates: dead.size,
    pathChanged: changed,
    maintenance: policy,
    hint: hints.join(' ')
  });
}

export function runStatus(options = {}, context = {}) {
  const ctx = normalizeContext(context);
  try {
    const mapPath = getMapPath(options, ctx.env, ctx.platform);
    const map = readMap(mapPath);
    return statusResult(options, ctx, mapPath, map);
  } catch (error) {
    return failResult('status', error);
  }
}

// ---------- requirement ----------

const UNSUPPORTED_ALTERNATIVE = 'declaration';

export function getRequirement(options, toolName, context) {
  const { env, platform } = context;
  if (options.project) {
    const projectPath = isWindowsPlatform(platform) ? path.win32.resolve(String(options.project)) : path.posix.resolve(String(options.project));
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw new CoreError('invalid_project', `项目目录不存在：${projectPath}`);
    }
  }
  if (options.version) return { version: String(options.version), source: 'argument', scope: 'argument' };

  // 声明看不懂时必须报 requirement_unsupported，不能当成"没有约束"再降级到别的副本。
  const declarations = getDeclarations(options.project, env, platform);
  const key = toolName === 'py' ? 'python' : canonicalToolName(toolName);
  for (const declaration of declarations) {
    if (declaration.unsupported.includes(key) || declaration.unsupported.includes('*')) {
      throw new CoreError('requirement_unsupported', `声明语法尚不支持：${declaration.path} 的 ${key}；请用 -Version 明确指定。`);
    }
    if (Object.prototype.hasOwnProperty.call(declaration.tools, key)) {
      return { version: String(declaration.tools[key]), source: declaration.path, scope: declaration.scope };
    }
  }
  return { version: '', source: '', scope: '' };
}

// ---------- selection ----------

const SOURCE_ORDER = { warehouse: 0, manager: 1, manual: 2, system: 3, 'ide-host': 4, 'conda-base': 5 };

function isEligible(candidate, env, platform, allowIdeHost) {
  if (!candidate?.path) return false;
  if (candidate.isShim || isShimPath(candidate.path, env, platform)) return false;
  if (isEnvInternal(candidate.path, platform)) return false;
  if (candidate.source === 'conda-env') return false;
  if (candidate.source === 'ide-host' && !allowIdeHost) return false;
  return candidate.verification === 'verified';
}

export function selectPreferred(toolName, candidates, declaredVersion, preferredPath, env, platform, allowIdeHost) {
  const wanted = declaredVersion ?? '';
  const list = candidates.filter((candidate) => isEligible(candidate, env, platform, allowIdeHost)
    && candidateSatisfiesRequirement(candidate, wanted, toolName));
  if (!list.length) return '';

  const compare = (a, b) => {
    const rank = (candidate) => (preferredPath && candidate.path === preferredPath ? 0 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const verified = (candidate) => (candidate.verification === 'verified' ? 0 : 1);
    if (verified(a) !== verified(b)) return verified(a) - verified(b);
    const warehouse = (candidate) => (candidate.source === 'warehouse' ? 0 : 1);
    if (warehouse(a) !== warehouse(b)) return warehouse(a) - warehouse(b);
    const reach = (candidate) => (candidate.reachable ? 0 : 1);
    if (reach(a) !== reach(b)) return reach(a) - reach(b);
    const orderA = SOURCE_ORDER[a.source] ?? 9;
    const orderB = SOURCE_ORDER[b.source] ?? 9;
    if (orderA !== orderB) return orderA - orderB;
    // 版本排序键支持单段版本（22）、超长数字段与预发布（正式版优先），降序比较。
    const keyA = versionSortKey(a.version);
    const keyB = versionSortKey(b.version);
    if (keyA !== keyB) return keyA < keyB ? 1 : -1;
    return String(a.path).toLowerCase() < String(b.path).toLowerCase() ? -1 : String(a.path).toLowerCase() > String(b.path).toLowerCase() ? 1 : 0;
  };
  const sorted = [...list].sort(compare);
  return sorted[0]?.id ?? '';
}

// 没有要求也没有显式偏好时，PATH 上的赢家才配叫 machine_default。
function selectFindCandidate(toolName, candidates, declared, preferredPath, pathDefault, env, platform, allowIdeHost) {
  const selected = selectPreferred(toolName, candidates, declared[toolName], preferredPath, env, platform, allowIdeHost);
  if (Object.prototype.hasOwnProperty.call(declared, toolName) || !pathDefault) return selected;
  const chosen = candidates.find((candidate) => candidate.id === selected);
  if (chosen?.path && preferredPath && normalizePath(chosen.path, platform) === normalizePath(preferredPath, platform)) return selected;
  const defaultKey = normalizePath(pathDefault, platform);
  const defaults = candidates.filter((candidate) => normalizePath(candidate.path, platform) === defaultKey);
  if (defaults.length) {
    const defaultSelection = selectPreferred(toolName, defaults, '', '', env, platform, allowIdeHost);
    if (defaultSelection) return defaultSelection;
  }
  // PATH 指向被排除的环境（shim／未验证）时，独立验证过的候选仍有价值，
  // 但不能被描述成 PATH 默认（上层会给出 available_candidate）。
  return selected;
}

function maintenanceEligible(candidate, env, platform, allowIdeHost) {
  if (!candidate?.path) return false;
  if (candidate.isShim || isShimPath(candidate.path, env, platform)) return false;
  if (isEnvInternal(candidate.path, platform)) return false;
  if (candidate.source === 'conda-env') return false;
  if (candidate.source === 'ide-host' && !allowIdeHost) return false;
  return !['unavailable', 'skipped'].includes(candidate.verification);
}

// ---------- find ----------

// pathDirs 由调用方传进来：一次 find 里有几十条候选，逐条拆 PATH 是纯浪费。
// 每次都按真实磁盘状态判定：常驻 MCP 进程不能缓存 stat 结果，否则二进制被删/被替换
// 而地图还没刷新时，会一直回报陈旧的 verified。statOrLstat 已经是零异常实现。
function liveView(candidate, env, platform, pathDirs) {
  const view = { ...candidate };
  if (!candidate?.path) return view;
  // 旧地图里可能把宿主目录（如 .cache\codex-runtimes）标成 manual；按路径规则即时修正（包括已被删除的缓存）。
  if (isHostRuntimePath(candidate.path)) view.source = 'ide-host';
  const dirKey = normalizePath(path.dirname(candidate.path), platform);
  view.reachable = pathDirs.has(dirKey);

  const info = statOrLstat(candidate.path, platform);
  if (!info || info.isDirectory()) {
    view.verification = 'unavailable'; view.usable = false; view.reachable = false;
    return view;
  }
  if (info.size === 0) {
    view.verification = 'unavailable'; view.usable = false;
    return view;
  }
  if (isWindowsPlatform(platform) && (path.extname(candidate.path).toLowerCase() === '.ps1' || isWindowsUnixScript(candidate.path, platform))) {
    view.verification = 'skipped'; view.usable = null;
    return view;
  }
  if (isShimPath(candidate.path, env, platform) || isStoreAlias(candidate.path) || isEnvInternal(candidate.path, platform)
    || !isProbeSafe(candidate.path, env, platform)) {
    view.verification = 'skipped'; view.usable = null;
    return view;
  }
  // PS 写出的 modifiedAt 是 7 位小数（.NET ticks，100ns），JS 只有毫秒精度：
  // 直接比较会差出最多 1ms，于是每条候选都被误判成 unverified。留 1ms 容差。
  const recorded = parseTimestampMs(candidate.modifiedAt);
  if (!candidate.verification || candidate.size !== info.size || recorded === null || Math.abs(recorded - info.mtimeMs) > 1) {
    view.verification = 'unverified'; view.usable = null;
  }
  return view;
}

function compactCandidateView(candidate) {
  return {
    path: candidate.path,
    version: candidate.version,
    source: candidate.source,
    verification: candidate.verification,
    reachable: Boolean(candidate.reachable),
    isShim: Boolean(candidate.isShim),
    unusable: Boolean(candidate.unusable)
  };
}

function projectCompactCandidates(allCandidates, chosen, limit = 5) {
  const ordered = [];
  const seen = new Set();
  if (chosen) {
    ordered.push(compactCandidateView(chosen));
    seen.add(chosen.id);
  }
  for (const candidate of allCandidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    ordered.push(compactCandidateView(candidate));
    if (ordered.length >= limit) break;
  }
  return ordered;
}

function compactFindFields(fields, maintenance, requirement, allCandidates, chosen) {
  delete fields.search;
  if (!fields.note) delete fields.note;
  if (!requirement.version) delete fields.requirement;
  const compactMaintenance = {
    required: maintenance.required,
    recommended: maintenance.recommended,
    reason: maintenance.reason,
    autoAllowed: maintenance.autoAllowed,
    actions: maintenance.actions,
    stale: maintenance.map.stale,
    pendingCount: maintenance.pending.count
  };
  if (maintenance.pending.paths.length) compactMaintenance.pendingPaths = maintenance.pending.paths;
  fields.maintenance = compactMaintenance;
  fields.candidates = projectCompactCandidates(allCandidates, chosen);
  if (allCandidates.length > fields.candidates.length) {
    fields.candidatesTruncated = true;
    fields.candidateCount = allCandidates.length;
  }
}

export function runFind(options = {}, context = {}) {
  const ctx = normalizeContext(context);
  const { env, platform } = ctx;
  try {
    if (!options.tool) throw new CoreError('invalid_argument', 'find 需要工具名。');
    const name = canonicalToolName(options.tool);
    if (!isValidToolName(name)) throw new CoreError('invalid_argument', '工具名不能是路径或包含分隔符。');
    if (options.allowUnverified) {
      throw new CoreError('invalid_argument', 'find 只返回已验证候选，不再支持 -AllowUnverified；请先明确授权 update、scan 或 add。');
    }
    const mapPath = getMapPath(options, env, platform);
    const map = readMap(mapPath);
    if (!map) throw new CoreError('map_missing', '还没有地图，请明确授权后执行 scan。');

    const allowIdeHost = Boolean(options.allowIdeHost);
    const entry = getCanonicalMapEntry(map, name, String(options.tool).toLowerCase(), platform);
    const existing = entry?.candidates ?? [];
    const pathDirs = getNormalizedPathDirs(env, platform);
    const candidates = setUniqueCandidateIds(existing.map((candidate) => liveView(candidate, env, platform, pathDirs)), platform);

    const policy = getMaintenancePolicy(map);
    const age = getMapAgeHours(map.scannedAt);
    const stale = age === null || age > Number(policy.maxMapAgeHours);
    // 完整扫描过期后，定向 update 过的工具在 maxMapAgeHours 内不再每次 find 都重新搜磁盘。
    const toolCheckedAt = map.tools?.[name]?.checkedAt;
    const checkedAge = toolCheckedAt ? getMapAgeHours(toolCheckedAt) : null;
    const toolFresh = checkedAge !== null && checkedAge <= Number(policy.maxMapAgeHours);
    const searchStale = stale && !toolFresh;

    const recordedByPath = new Map();
    for (const recorded of existing) {
      if (recorded?.path) recordedByPath.set(normalizePath(recorded.path, platform), recorded);
    }

    const requirement = getRequirement(options, name, ctx);
    if (!isRequirementSupported(requirement.version)) {
      throw new CoreError('requirement_unsupported', `无法判定版本要求：${requirement.version}（${requirement.source}）；请用支持的 -Version 或通过管理器执行。`);
    }
    const declared = {};
    if (requirement.version) declared[name] = requirement.version;
    const preferredPath = String(entry?.preferredPath ?? '');
    const pathDefault = findPathCommand(String(options.tool), env, platform);

    let selected = selectFindCandidate(name, candidates, declared, preferredPath, pathDefault, env, platform, allowIdeHost);
    let searched = false;
    // candidates 用 let：发现阶段会把只读探测到的新路径并入，后面所有统计都必须看到同一份列表。
    let allCandidates = candidates;
    if (!options.skipScan && (!selected || searchStale)) {
      // 发现只读文件元数据；新候选在 agent 显式执行 update/scan/add 之前一律不验证。
      const found = discoverToolCandidatePaths(name, env, platform).map((file) => buildNoProbeCandidate(file, env, platform));
      if (pathDefault && !found.some((candidate) => normalizePath(candidate.path, platform) === normalizePath(pathDefault, platform))) {
        found.push(buildNoProbeCandidate(pathDefault, env, platform));
      }
      const seen = new Set();
      const combined = [];
      for (const candidate of [...allCandidates, ...found]) {
        const key = normalizePath(candidate.path, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        combined.push(candidate);
      }
      allCandidates = setUniqueCandidateIds(combined, platform);
      searched = true;
      if (!selected) selected = selectFindCandidate(name, allCandidates, declared, preferredPath, pathDefault, env, platform, allowIdeHost);
    }

    const chosen = allCandidates.find((candidate) => candidate.id === selected) ?? null;
    const verified = allCandidates.filter((candidate) => candidate.verification === 'verified' && !candidate.isShim);
    const status = chosen ? 'ok' : requirement.version && verified.length ? 'version_mismatch' : allCandidates.length || pathDefault ? 'no_usable_candidate' : 'not_found';

    const newCandidates = allCandidates.filter((candidate) => candidate.path && !recordedByPath.has(normalizePath(candidate.path, platform))
      && maintenanceEligible(candidate, env, platform, allowIdeHost));
    const changedCandidates = allCandidates.filter((candidate) => {
      if (!candidate.path) return false;
      const recorded = recordedByPath.get(normalizePath(candidate.path, platform));
      return recorded && recorded.verification === 'verified' && candidate.verification === 'unverified'
        && maintenanceEligible(candidate, env, platform, allowIdeHost);
    });
    const unverifiedCandidates = allCandidates.filter((candidate) => {
      if (!candidate.path) return false;
      const recorded = recordedByPath.get(normalizePath(candidate.path, platform));
      return recorded && candidate.verification === 'unverified' && maintenanceEligible(candidate, env, platform, allowIdeHost);
    });

    const pendingPaths = new Set();
    for (const candidate of [...newCandidates, ...changedCandidates, ...unverifiedCandidates]) {
      if (candidate.path) pendingPaths.add(normalizePath(candidate.path, platform));
    }
    const pendingCount = pendingPaths.size;
    const pendingList = [...pendingPaths].slice(0, 5);

    const required = !chosen;
    const recommended = required || stale || pendingCount > 0;
    const maintenanceReason = required ? status : changedCandidates.length ? 'candidate_changed' : newCandidates.length ? 'new_candidates' : stale ? 'map_stale' : '';
    const actions = [];
    if (pendingCount > 0 || required) actions.push({ action: 'update', tool: name, autoAllowed: Boolean(policy.autoUpdate) });
    if (stale || status === 'not_found' || status === 'no_usable_candidate') actions.push({ action: 'scan', autoAllowed: Boolean(policy.autoScan) });
    if (required) {
      actions.push({ action: 'add', tool: name, autoAllowed: false });
      actions.push({ action: 'install', tool: name, autoAllowed: false });
    }
    const maintenance = {
      required,
      recommended,
      reason: maintenanceReason,
      actions,
      autoAllowed: actions.some((action) => action.autoAllowed),
      policy,
      map: { scannedAt: map.scannedAt ?? null, updatedAt: map.updatedAt ?? null, ageHours: round1(age), stale },
      pending: { count: pendingCount, new: newCandidates.length, changed: changedCandidates.length, unverified: unverifiedCandidates.length, paths: pendingList }
    };

    const fields = {
      tool: name,
      requestedTool: String(options.tool),
      found: Boolean(chosen),
      path: '',
      version: '',
      source: '',
      note: '',
      requirement,
      candidates: allCandidates,
      maintenance,
      // 与 PowerShell 一致：search.performed 只描述"真的扫了磁盘"，无法完整扫描。
      search: { performed: searched, complete: false, scope: ['map', 'PATH', 'warehouse', 'mise-installs', 'managers', 'adapter-locations'] },
      reason: '',
      verification: '',
      invocation: null
    };

    if (chosen) {
      for (const key of ['path', 'version', 'source', 'note', 'verification']) fields[key] = chosen[key] ?? '';
      if (preferredPath && preferredPath === chosen.path) fields.reason = 'user_preference';
      else if (requirement.version) fields.reason = 'requirement_match';
      else if (pathDefault && normalizePath(pathDefault, platform) === normalizePath(chosen.path, platform)) fields.reason = 'machine_default';
      else fields.reason = 'available_candidate';
      const cwd = options.project ? (isWindowsPlatform(platform) ? path.win32.resolve(String(options.project)) : path.posix.resolve(String(options.project))) : process.cwd();
      fields.invocation = { executable: chosen.path, arguments: [], cwd };
      if (requirement.scope === 'project') fields.environmentHint = '需要项目环境变量或配套工具时，通过已登记的 mise 执行 mise exec -- <命令>。';
      if (recommended && pendingCount > 0) fields.hint = maintenance.autoAllowed ? '地图有可维护项；agent 可先执行 update 并重试。' : '地图有可维护项；确认后可执行 update 或 scan。';
      if (options.compact) compactFindFields(fields, maintenance, requirement, allCandidates, chosen);
      return result('find', 'ok', fields);
    }

    fields.hint = status === 'version_mismatch'
      ? '没有满足要求的已验证候选；不会降级。确认后可使用 update、scan 或 add 验证已有副本。'
      : '没有符合条件的已验证候选；find 不执行候选或修改地图。确认后可使用 update、scan 或 add 验证已有副本。';
    if (maintenance.autoAllowed) fields.hint += ' 已允许定向 update：agent 可先执行 update 并重试。';
    if (options.compact) compactFindFields(fields, maintenance, requirement, allCandidates, null);
    return result('find', status, fields, false);
  } catch (error) {
    return failResult('find', error);
  }
}

// ---------- doctor ----------

// bundle 会被人贴进 issue，本机用户名与目录不该跟着出去。
export function protectDoctorText(text, env = process.env) {
  if (!text) return text ?? '';
  const pairs = HOME_TOKEN_PAIRS
    .filter((key) => env[key])
    .map((key) => ({ value: env[key], token: `<${key}>` }))
    .sort((a, b) => b.value.length - a.value.length);
  let out = String(text);
  for (const pair of pairs) {
    out = out.split(pair.value).join(pair.token);
    out = out.split(pair.value.replace(/\\/g, '/')).join(pair.token);
  }
  const userName = env.USERNAME || env.USER;
  if (userName) {
    const escaped = userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`([\\\\/])${escaped}(?=[\\\\/])`, 'gi'), '$1<USER>');
  }
  return out;
}

function getRulesPath(options, env, platform) {
  if (options.rulesFile) {
    return isWindowsPlatform(platform) ? path.win32.resolve(String(options.rulesFile)) : path.posix.resolve(String(options.rulesFile));
  }
  const dir = options.project
    ? (isWindowsPlatform(platform) ? path.win32.resolve(String(options.project)) : path.posix.resolve(String(options.project)))
    : process.cwd();
  if (!existsSync(dir)) throw new CoreError('invalid_project', `项目目录不存在：${dir}`);
  return pathJoin(dir, 'AGENTS.md', platform);
}

export function runDoctor(options = {}, context = {}) {
  const ctx = normalizeContext(context);
  const { env, platform } = ctx;
  try {
    const mapPath = getMapPath(options, env, platform);
    const map = readMap(mapPath);
    const checks = [];
    checks.push({ name: 'host', ok: true, detail: `node ${process.version} (core)` });
    checks.push({ name: 'map', ok: Boolean(map), detail: mapPath });

    const rulesPath = getRulesPath(options, env, platform);
    let rules = '';
    try { rules = readFileSync(rulesPath, 'utf8'); } catch { rules = ''; }
    // 规则块里的路径大小写可能被用户/编辑器改过（Windows 路径不区分大小写），按序数无视大小写比对。
    // 非 Windows 上 setup 写入 bin/toolkit-map.mjs；也兼容手工复制模板留下的 scripts/map.ps1。
    const mapScript = options.mapScript || pathJoin(ctx.repoRoot ?? PRODUCT_ROOT, 'scripts', 'map.ps1', platform);
    const cliScript = options.mapScript || pathJoin(ctx.repoRoot ?? PRODUCT_ROOT, 'bin', 'toolkit-map.mjs', platform);
    const candidatesToMatch = isWindowsPlatform(platform) ? [mapScript] : [cliScript, mapScript];
    const block = /<!-- toolkit-map:begin -->[\s\S]*?<!-- toolkit-map:end -->/.exec(rules);
    const variants = candidatesToMatch.flatMap((item) => [item, item.replace(/\\/g, '/')]);
    const integrationOk = Boolean(block) && variants.some((variant) => block[0].toLowerCase().includes(variant.toLowerCase()));
    checks.push({ name: 'integration', ok: integrationOk, detail: rulesPath });

    let state = null;
    let blocked = 0;
    if (map) {
      state = statusResult(options, ctx, mapPath, map);
      checks.push({ name: 'freshness', ok: !state.stale && state.deadCandidates === 0, detail: state.hint });
      checks.push({
        name: 'path_context',
        ok: true,
        detail: state.pathChanged ? '当前进程 PATH 与扫描时不同；可能只是不同会话的激活状态。' : '当前进程 PATH 与扫描时一致。'
      });
      const blockedPaths = new Set();
      const pathDirs = getNormalizedPathDirs(env, platform);
      for (const entry of Object.values(map.tools ?? {})) {
        for (const candidate of Array.isArray(entry?.candidates) ? entry.candidates : []) {
          if (!candidate?.path) continue;
          const view = liveView(candidate, env, platform, pathDirs);
          if (view.source === 'ide-host' || view.verification === 'skipped') continue;
          if (view.verification === 'verified') continue;
          blockedPaths.add(normalizePath(candidate.path, platform));
        }
      }
      blocked = blockedPaths.size;
    }

    const ok = checks.every((check) => check.ok);
    const fields = { checks, unverifiedCandidates: blocked, agentVerified: false, hint: 'doctor 只检查本机配置；用一次真实的工具查询验证 agent 行为。' };
    if (options.bundle === true) {
      const warnings = Array.isArray(map?.censusSummary?.warnings) ? map.censusSummary.warnings : [];
      fields.bundle = {
        formatVersion: 1,
        generatedAt: new Date().toISOString(),
        version: readProductVersion(),
        redacted: true,
        checks: checks.map((check) => ({ ...check, detail: protectDoctorText(check.detail, env) })),
        host: { nodeVersion: process.version, platform: process.platform, arch: process.arch, backend: 'core' },
        rulesFile: protectDoctorText(rulesPath, env),
        map: {
          exists: Boolean(map),
          file: protectDoctorText(mapPath, env),
          tools: state ? state.tools : 0,
          scannedAt: map?.scannedAt ?? null,
          updatedAt: map?.updatedAt ?? null,
          ageHours: state ? state.ageHours : null,
          stale: state ? state.stale : null,
          pathChanged: state ? state.pathChanged : null,
          deadCandidates: state ? state.deadCandidates : null,
          warnings: warnings.map((warning) => ({
            kind: warning?.kind,
            tool: warning?.tool,
            message: protectDoctorText(warning?.message, env),
            action: protectDoctorText(warning?.action, env),
            detail: protectDoctorText(warning?.detail, env)
          }))
        },
        unverifiedCandidates: blocked,
        agentVerified: false
      };
    }
    return result('doctor', ok ? 'ok' : 'attention_required', fields, ok);
  } catch (error) {
    return failResult('doctor', error);
  }
}

// ---------- check ----------

// 一次性项目预检：把所有项目声明的工具在一次只读过程里跑一遍，
// 回答 agent 真正关心的问题——
//   "这个项目要求的那些工具，现在都就位了吗？"
//
// 约束与 find 完全一致：只读、零 spawn（除非调用方允许只读发现）、
// 不降级、不安装。区别只是它把所有工具聚在一个结果里，
// 且用 summary 给出可直接汇报的统计。
//
// 状态字面量只能用 statuses.json 里已有的值：
//   · 全部就位 → status=ok, ok=true
//   · 任一项不满足 → status=attention_required, ok=false
//
// 输出形状与 find 保持一致，item 字段名沿用 find 的决策字段。

function projectDeclarations(declarations) {
  if (!Array.isArray(declarations)) return [];
  return declarations.filter((item) => item && item.scope === 'project');
}

// 项目声明 → 工具名 → { version, source, scope }。项目声明优先，先出现的胜出
// （与 getDeclaredVersions / getRequirement 同口径）。
function collectProjectRequirements(projectDecl) {
  const requirements = new Map();
  const unsupported = new Map();
  const wildcardFiles = [];
  const extra = [];
  const extraKeys = new Set();
  for (const declaration of projectDecl) {
    const isSubproject = declaration.scope === 'subproject';
    for (const name of Array.isArray(declaration.unsupported) ? declaration.unsupported : []) {
      if (name && name !== '*') unsupported.set(name, { source: declaration.path });
    }
    // 整个文件都看不懂时（unsupported 含 *），里的工具名必须暴露出来，
    // 否则 check 会把"声明看不懂"当成"没有声明"。
    if (Array.isArray(declaration.unsupported) && declaration.unsupported.includes('*')) {
      wildcardFiles.push(String(declaration.path ?? ''));
    }
    for (const [key, value] of Object.entries(declaration.tools ?? {})) {
      const name = canonicalToolName(key);
      const version = String(value);
      if (!isSubproject) {
        if (!requirements.has(name)) requirements.set(name, { version, source: String(declaration.path ?? ''), scope: declaration.scope });
      } else {
        // 子项目与根目录相同约束不重复；不同约束（如根 node >=18、apps/desktop node >=22.12.0）单独成项。
        const rootReq = requirements.get(name);
        if (rootReq && rootReq.version === version) continue;
        const key2 = `${name}\0${version}`;
        if (extraKeys.has(key2)) continue;
        extraKeys.add(key2);
        extra.push({ name, version, source: String(declaration.path ?? ''), scope: 'subproject' });
      }
    }
  }
  return { requirements, unsupported, wildcardFiles, extra };
}

// 一个工具在项目上下文下的判定。复用 find 的 liveView / 候选合并 / 选择策略，
// 但候选来自已加载的地图，不重复读盘。
function evaluateCheckItem(name, requirement, options, context, map, pathDirs) {
  const { env, platform } = context;
  const allowIdeHost = Boolean(options.allowIdeHost);
  const entry = getCanonicalMapEntry(map, name, name, platform);
  const existing = entry?.candidates ?? [];
  const candidates = setUniqueCandidateIds(existing.map((candidate) => liveView(candidate, env, platform, pathDirs)), platform);
  const declared = requirement.version ? { [name]: requirement.version } : {};
  const preferredPath = String(entry?.preferredPath ?? '');
  const pathDefault = findPathCommand(name, env, platform);

  let selected = selectFindCandidate(name, candidates, declared, preferredPath, pathDefault, env, platform, allowIdeHost);
  let allCandidates = candidates;
  if (!selected && !options.skipScan) {
    // 与 find 一致：只读发现只读文件元数据，新候选未经 update 一律不标记 verified。
    const found = discoverToolCandidatePaths(name, env, platform).map((file) => buildNoProbeCandidate(file, env, platform));
    if (pathDefault && !found.some((candidate) => normalizePath(candidate.path, platform) === normalizePath(pathDefault, platform))) {
      found.push(buildNoProbeCandidate(pathDefault, env, platform));
    }
    const seen = new Set();
    const combined = [];
    for (const candidate of [...allCandidates, ...found]) {
      const key = normalizePath(candidate.path, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(candidate);
    }
    allCandidates = setUniqueCandidateIds(combined, platform);
    if (!selected) selected = selectFindCandidate(name, allCandidates, declared, preferredPath, pathDefault, env, platform, allowIdeHost);
  }

  const chosen = allCandidates.find((candidate) => candidate.id === selected) ?? null;
  const verified = allCandidates.filter((candidate) => candidate.verification === 'verified' && !candidate.isShim);
  const status = chosen
    ? 'ok'
    : requirement.version && verified.length ? 'version_mismatch' : allCandidates.length || pathDefault ? 'no_usable_candidate' : 'not_found';

  const item = {
    tool: name,
    ok: status === 'ok',
    status,
    found: Boolean(chosen),
    requirement: { version: requirement.version, source: requirement.source, scope: requirement.scope },
    path: chosen?.path ?? '',
    version: chosen?.version ?? '',
    source: chosen?.source ?? '',
    verification: chosen?.verification ?? '',
    reason: chosen
      ? preferredPath && preferredPath === chosen.path ? 'user_preference' : requirement.version ? 'requirement_match' : pathDefault && normalizePath(pathDefault, platform) === normalizePath(chosen.path, platform) ? 'machine_default' : 'available_candidate'
      : ''
  };
  if (!options.compact) item.pathDefault = pathDefault;
  if (status !== 'ok') {
    item.maintenanceRequired = true;
    item.maintenanceAutoAllowed = Boolean(requirement.autoAllowed);
    const candidatesSeen = allCandidates.length ? `当前有 ${allCandidates.length} 份副本，但没有满足要求的已验证副本。` : '地图里没有这个工具的候选。';
    if (!options.compact) {
      item.hint = status === 'version_mismatch'
        ? '没有满足要求的已验证副本；不会降级。确认后可使用 update、scan 或 add 验证已有副本。'
        : `没有符合条件的已验证候选；${candidatesSeen}确认后可使用 update、scan 或 add 验证已有副本。`;
    }
  }
  return item;
}

export function runCheck(options = {}, context = {}) {
  const ctx = normalizeContext(context);
  const { env, platform } = ctx;
  try {
    const mapPath = getMapPath(options, env, platform);
    // 项目校验先行：项目不存在时报 invalid_project，而不是把它当成"没有声明"。
    let projectPath = '';
    if (options.project) {
      projectPath = isWindowsPlatform(platform) ? path.win32.resolve(String(options.project)) : path.posix.resolve(String(options.project));
      if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
        throw new CoreError('invalid_project', `项目目录不存在：${projectPath}`);
      }
    }
    const map = readMap(mapPath);
    if (!map) throw new CoreError('map_missing', '还没有地图，请明确授权后执行 scan。');

    const rootDeclarations = projectDeclarations(getDeclarations(projectPath || undefined, env, platform));
    const subDeclarations = projectPath ? getSubprojectDeclarations(projectPath, env, platform) : [];
    const declarations = [...rootDeclarations, ...subDeclarations];
    const { requirements, unsupported, wildcardFiles, extra } = collectProjectRequirements(declarations);
    const policy = getMaintenancePolicy(map);
    const age = getMapAgeHours(map.scannedAt);
    const stale = age === null || age > Number(policy.maxMapAgeHours);
    const pathDirs = getNormalizedPathDirs(env, platform);

    const names = [...new Set([...requirements.keys(), ...unsupported.keys()])].sort();
    // 整个声明文件都读不懂时没有可信工具名：先放一条整体项，其余具名工具照常评估。
    const items = [];
    for (const file of wildcardFiles) {
      const wildcardRequirement = { version: '', source: file, scope: 'project' };
      items.push({
        tool: '',
        ok: false,
        status: 'requirement_unsupported',
        found: false,
        requirement: wildcardRequirement,
        path: '',
        version: '',
        source: '',
        verification: '',
        reason: '',
        maintenanceRequired: false,
        maintenanceAutoAllowed: false,
        ...(options.compact ? {} : { pathDefault: '', hint: `声明语法尚不支持：${file}；请用显式版本或通过管理器执行。` })
      });
    }
    for (const name of names) {
      const requirement = requirements.get(name) ?? { version: '', source: unsupported.get(name)?.source ?? '', scope: 'project' };
      if (unsupported.has(name) && !requirements.has(name)) {
        const detail = unsupported.get(name);
        items.push({
          tool: name,
          ok: false,
          status: 'requirement_unsupported',
          found: false,
          requirement: { version: '', source: detail.source, scope: 'project' },
          path: '',
          version: '',
          source: '',
          verification: '',
          reason: '',
          maintenanceRequired: false,
          maintenanceAutoAllowed: false,
          ...(options.compact ? {} : { pathDefault: '', hint: `声明语法尚不支持：${detail.source}；请用显式版本或通过管理器执行。` })
        });
        continue;
      }
      if (!isRequirementSupported(requirement.version)) {
        items.push({
          tool: name,
          ok: false,
          status: 'requirement_unsupported',
          found: false,
          requirement,
          path: '',
          version: '',
          source: '',
          verification: '',
          reason: '',
          maintenanceRequired: false,
          maintenanceAutoAllowed: false,
          ...(options.compact ? {} : { pathDefault: '', hint: `无法判定版本要求：${requirement.version}（${requirement.source}）；请用支持的 -Version 或通过管理器执行。` })
        });
        continue;
      }
      const item = evaluateCheckItem(name, requirement, options, ctx, map, pathDirs);
      // 定向 update 的授权来自维护策略；这里只描述，不执行。
      if (item.status !== 'ok') item.maintenanceAutoAllowed = Boolean(policy.autoUpdate);
      items.push(item);
    }
    for (const entry of extra) {
      const requirement = { version: entry.version, source: entry.source, scope: 'subproject' };
      if (!isRequirementSupported(requirement.version)) {
        items.push({
          tool: entry.name,
          ok: false,
          status: 'requirement_unsupported',
          found: false,
          requirement,
          path: '',
          version: '',
          source: '',
          verification: '',
          reason: '',
          maintenanceRequired: false,
          maintenanceAutoAllowed: false,
          ...(options.compact ? {} : { pathDefault: '', hint: `无法判定版本要求：${requirement.version}（${requirement.source}）；请用支持的 -Version 或通过管理器执行。` })
        });
        continue;
      }
      const item = evaluateCheckItem(entry.name, requirement, options, ctx, map, pathDirs);
      if (item.status !== 'ok') item.maintenanceAutoAllowed = Boolean(policy.autoUpdate);
      items.push(item);
    }

    const summary = { total: items.length, ok: 0, failed: 0, mismatch: 0, missing: 0, unsupported: 0 };
    const autoUpdateTools = [];
    for (const item of items) {
      if (item.ok) summary.ok += 1;
      if (item.status === 'version_mismatch') summary.mismatch += 1;
      else if (item.status === 'not_found' || item.status === 'no_usable_candidate') summary.missing += 1;
      else if (item.status === 'requirement_unsupported') summary.unsupported += 1;
      if (!item.ok && item.maintenanceAutoAllowed) autoUpdateTools.push(item.tool);
    }
    summary.failed = summary.total - summary.ok;

    const allOk = summary.failed === 0;
    const maintenance = {
      required: !allOk,
      recommended: !allOk || stale,
      autoAllowed: autoUpdateTools.length > 0,
      autoUpdateTools,
      stale,
      ageHours: round1(age)
    };

    const fields = {
      project: projectPath,
      mapFile: mapPath,
      declarations: declarations.map((item) => ({ path: item.path, tools: item.tools ?? {}, unsupported: item.unsupported ?? [] })),
      summary,
      items,
      maintenance
    };
    if (allOk) {
      fields.hint = summary.total
        ? `项目声明的 ${summary.total} 个工具都能满足要求；用返回的绝对路径调用，勿依赖 PATH。`
        : '本项目没有工具读得到的版本声明；需要查工具时直接用 find。';
      return result('check', 'ok', fields);
    }
    fields.hint = '有工具不满足项目声明：不会降级、不会自行安装。确认后可执行 update / scan，或由用户安装缺失版本后再查。';
    return result('check', 'attention_required', fields, false);
  } catch (error) {
    return failResult('check', error);
  }
}

// ---------- summary resource ----------

// MCP Resource `toolkit://map/summary` 的数据源：纯只读、零 spawn、不含用户名。
// 客户端可以把整段 JSON 贴出去，所以 mapFile、候选路径、告警文字全部过 protectDoctorText。
export function runRedactedSummary(options = {}, context = {}) {
  const ctx = normalizeContext(context);
  const { env, platform } = ctx;
  let mapPath;
  try {
    mapPath = getMapPath(options, env, platform);
  } catch (error) {
    return {
      schemaVersion: 2,
      redacted: true,
      exists: false,
      mapFile: '',
      scannedAt: null,
      updatedAt: null,
      ageHours: null,
      stale: null,
      pathChanged: null,
      deadCandidates: 0,
      toolCount: 0,
      tools: [],
      warnings: [],
      hint: protectDoctorText(String(error?.message ?? error), env)
    };
  }
  const mapFile = protectDoctorText(mapPath, env);
  let map = null;
  let failure = null;
  try {
    map = readMap(mapPath);
  } catch (error) {
    failure = error;
  }
  if (!map) {
    return {
      schemaVersion: 2,
      redacted: true,
      exists: false,
      mapFile,
      scannedAt: null,
      updatedAt: null,
      ageHours: null,
      stale: null,
      pathChanged: null,
      deadCandidates: 0,
      toolCount: 0,
      tools: [],
      warnings: [],
      hint: failure ? `地图无法读取：${protectDoctorText(failure.message, env)}` : '先执行 setup 或 scan。'
    };
  }

  const state = statusResult(options, ctx, mapPath, map);
  const pathDirs = getNormalizedPathDirs(env, platform);
  const entries = new Map();
  for (const [key, entry] of Object.entries(map.tools ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const name = canonicalToolName(key);
    const previous = entries.get(name);
    if (!previous) { entries.set(name, { key, entry }); continue; }
    // 旧地图可能同时保留 canonical 与别名键：按名称排序后取第一个，保证输出稳定。
    if (key < previous.key) entries.set(name, { key, entry });
  }

  const names = [...entries.keys()].sort();
  const tools = [];
  for (const name of names) {
    const source = entries.get(name);
    const merged = getCanonicalMapEntry(map, name, '', platform);
    const candidates = (merged?.candidates ?? (Array.isArray(source.entry.candidates) ? source.entry.candidates : []))
      .map((candidate) => liveView(candidate, env, platform, pathDirs));
    // 手工维护的地图可能缺 id：先按路径重算，否则 selectPreferred 选不中。
    setUniqueCandidateIds(candidates, platform);
    const preferredPath = merged?.preferredPath ?? String(source.entry.preferredPath ?? '');
    const preferredId = selectPreferred(name, candidates, '', preferredPath, env, platform, false);
    const preferred = candidates.find((candidate) => candidate.id === preferredId) ?? null;
    const verifiedCount = candidates.filter((candidate) => candidate.verification === 'verified'
      && !candidate.isShim && !isShimPath(candidate.path, env, platform)).length;
    tools.push({
      name,
      preferredVersion: String(preferred?.version ?? ''),
      preferredSource: String(preferred?.source ?? ''),
      preferredPath: preferred?.path ? protectDoctorText(String(preferred.path), env) : '',
      verification: String(preferred?.verification ?? ''),
      verifiedCount,
      candidateCount: candidates.length
    });
  }

  const rawWarnings = Array.isArray(map.censusSummary?.warnings) ? map.censusSummary.warnings : [];
  return {
    schemaVersion: 2,
    redacted: true,
    exists: true,
    mapFile,
    scannedAt: map.scannedAt ?? null,
    updatedAt: map.updatedAt ?? null,
    ageHours: state.ageHours ?? null,
    stale: state.stale ?? null,
    pathChanged: state.pathChanged ?? null,
    deadCandidates: state.deadCandidates ?? 0,
    toolCount: tools.length,
    tools,
    warnings: rawWarnings.map((warning) => ({
      kind: warning?.kind,
      tool: warning?.tool,
      message: protectDoctorText(warning?.message, env),
      action: protectDoctorText(warning?.action, env),
      detail: protectDoctorText(warning?.detail, env)
    }))
  };
}

// ---------- dispatcher ----------

export const READ_ONLY_ACTIONS = ['status', 'find', 'doctor', 'check'];

function normalizeContext(context = {}) {
  return {
    env: context.env ?? process.env,
    platform: context.platform ?? process.platform,
    repoRoot: context.repoRoot ?? PRODUCT_ROOT
  };
}

export function runReadOnlyAction(action, options = {}, context = {}) {
  const name = String(action ?? '').toLowerCase();
  if (!READ_ONLY_ACTIONS.includes(name)) {
    return failResult(name || 'unknown', new CoreError('invalid_action', `只读内核不支持该动作：${action}`));
  }
  if (name === 'status') return runStatus(options, context);
  if (name === 'find') return runFind(options, context);
  if (name === 'check') return runCheck(options, context);
  return runDoctor(options, context);
}

export { candidateNote, classifySource, getWarehouseRoot, isHostRuntimePath, envHome, loadToolsConfig, splitRequirementAlternatives };
