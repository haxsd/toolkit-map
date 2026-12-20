// 地图写动作（add / update / scan）：与 scripts/map-core.ps1 的 Invoke-Add /
// Invoke-Update / Invoke-Scan 对齐。这是纯 Node 的写路径：Windows 上由
// TOOLKIT_MAP_BACKEND=core 显式启用，其它平台上默认就是它（因为没有可靠的 PowerShell）。
//
// 三条硬规则：
//   · 读到的地图一律 structuredClone 后再改，绝不污染 readMap 的解析缓存；
//   · 所有落盘都在 withMapLock 里做 read-modify-write，锁外不写；
//   · 候选只在显式写动作里才被探测（probeVersion），只读路径永远不执行文件。

import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  candidateIdForPath,
  candidateNote,
  canonicalToolName,
  classifySource,
  fileExists,
  getMiseDataDir,
  getWarehouseRoot,
  isEnvInternal,
  isHostRuntimePath,
  isShimPath,
  isStoreAlias,
  isWindowsPlatform,
  normalizePath,
  pathJoin,
  statOrLstat
} from './classifier.mjs';
import { getDeclarations, getDeclaredVersions } from './declarations.mjs';
import { computeScanWarnings } from './diagnostics.mjs';
import { buildNoProbeCandidate, discoverToolCandidatePaths, getNormalizedPathDirs } from './discovery.mjs';
import { readProductVersion, selectPreferred, setUniqueCandidateIds } from './readonly.mjs';
import {
  CoreError,
  getCanonicalMapEntry,
  getDefaultMaintenancePolicy,
  getMaintenancePolicy,
  getMapPath,
  isValidToolName,
  readMap,
  saveMap,
  withMapLock,
  writeAtomicUtf8
} from './storage.mjs';
import {
  COMMON_TOOL_NAMES,
  getDefaultThrottle,
  getProbeStats,
  probeBatch,
  probePlanFor,
  probeVersion,
  resetProbeStats
} from './prober.mjs';

export const WRITE_ACTIONS = ['add', 'update', 'scan'];
export const ALL_ACTIONS = ['status', 'find', 'doctor', 'check', ...WRITE_ACTIONS, 'setup'];

const DEFAULT_REPO_ROOT = path.dirname(fileURLToPath(new URL('.', import.meta.url)));
const MAINTENANCE_FILE = 'maintenance';
const PLACEHOLDER_MAP_SCRIPT = 'C:/Users/YOUR_USER/Projects/toolkit-map/scripts/map.ps1';
const PLACEHOLDER_MAP_FILE = 'C:/Users/YOUR_USER/.toolkit/map.json';

function result(action, status, fields = {}, ok = true) {
  return { schemaVersion: 2, action, status, ok, ...fields };
}

function failResult(action, error) {
  const code = error?.code && typeof error.code === 'string' ? error.code : 'operation_failed';
  const fields = { message: error?.message ?? String(error) };
  // find 风格的字段在这里没有意义；只有确定要写文件时才补，保持结果最小。
  if (action === 'add' || action === 'update') Object.assign(fields, { found: false, path: '' });
  return result(action, code, fields, false);
}

function resolvePath(value, platform) {
  return isWindowsPlatform(platform) ? path.win32.resolve(String(value)) : path.posix.resolve(String(value));
}

function currentSnapshot(env) {
  return String(env.PATH ?? env.Path ?? '');
}

function emptyMap(env, platform) {
  return {
    schemaVersion: 2,
    warehouse: getWarehouseRoot(env, platform),
    tools: {},
    scannedAt: null,
    pathSnapshot: currentSnapshot(env),
    settings: { [MAINTENANCE_FILE]: getDefaultMaintenancePolicy() }
  };
}

// readMap 返回的是缓存对象：写路径必须拿副本，否则一次 add 会污染同进程后续的只读结果。
function cloneMap(map) {
  return structuredClone(map);
}

/**
 * 探测一个候选（New-Candidate 的等价实现）。探测后的 verification 只能是
 * verified / unverified / unavailable / skipped —— 与 map-v2.schema.json 的枚举一致。
 */
export async function buildProbedCandidate(filePath, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const full = resolvePath(filePath, platform);
  const source = classifySource(full, env, platform);
  const shim = isShimPath(full, env, platform);
  const info = statOrLstat(full, platform);
  const isContainer = Boolean(info?.isDirectory());
  const size = info && !isContainer ? info.size : -1;

  let verification;
  let usable;
  let actual = '';
  if (shim || isStoreAlias(full) || isEnvInternal(full, platform)) {
    verification = 'skipped';
    usable = null;
  } else if (!info || isContainer || size === 0) {
    verification = 'unavailable';
    usable = false;
  } else {
    actual = await probeVersion(full, {
      env,
      platform,
      signal: options.signal ?? null,
      timeoutMs: options.timeoutMs,
      toolName: options.toolName ?? ''
    });
    verification = actual ? 'verified' : 'unverified';
    usable = actual ? true : null;
  }

  const dirKey = normalizePath(path.dirname(full), platform);
  return {
    id: candidateIdForPath(full, platform),
    path: full,
    version: actual || String(options.versionHint ?? ''),
    source,
    reachable: getNormalizedPathDirs(env, platform).has(dirKey),
    isShim: shim,
    verification,
    usable,
    checkedAt: new Date().toISOString(),
    size,
    modifiedAt: info ? new Date(info.mtimeMs).toISOString() : '',
    note: candidateNote(source, full, env, platform)
  };
}

/**
 * 刷新一条已登记候选（Refresh-RecordedCandidate）。
 * 文件还在就重新探测；文件不在了，只在"显式登记 / 用户备注 / 当前首选"三种情况下保留，
 * 且标记为 unavailable —— 临时离线的设备不应被当成"用户删掉了"。
 */
export async function refreshRecordedCandidate(candidate, preferredPath, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!candidate?.path) return null;

  if (fileExists(candidate.path, platform)) {
    const fresh = await buildProbedCandidate(candidate.path, {
      ...options,
      env,
      platform,
      versionHint: candidate.version ?? ''
    });
    if (candidate.registered) fresh.registered = true;
    if (candidate.userNote) {
      fresh.userNote = candidate.userNote;
      fresh.note = candidate.userNote;
    }
    return fresh;
  }

  const keep = candidate.registered || candidate.userNote || (preferredPath && candidate.path === preferredPath);
  if (!keep) return null;
  const missing = { ...candidate };
  missing.verification = 'unavailable';
  missing.usable = false;
  missing.reachable = false;
  missing.checkedAt = new Date().toISOString();
  if (missing.source === undefined || missing.source === null) missing.source = 'manual';
  if (isHostRuntimePath(missing.path)) missing.source = 'ide-host';
  if (missing.version === undefined || missing.version === null) missing.version = '';
  if (missing.note === undefined || missing.note === null) missing.note = '';
  if (missing.isShim === undefined || missing.isShim === null) missing.isShim = isShimPath(missing.path, env, platform);
  if (!Number.isFinite(missing.size)) missing.size = -1;
  if (missing.modifiedAt === undefined || missing.modifiedAt === null) missing.modifiedAt = '';
  if (!missing.id && missing.path) missing.id = candidateIdForPath(missing.path, platform);
  return missing;
}

// Merge-Candidates：fresh 优先，existing 只贡献 registered / userNote，绝不丢用户数据。
export function mergeCandidates(fresh, existing, options = {}) {
  const platform = options.platform ?? process.platform;
  const preserveMissing = Boolean(options.preserveMissing);
  const out = [];
  const seen = new Set();
  for (const candidate of [...(fresh ?? []), ...(existing ?? [])]) {
    if (!candidate?.path) continue;
    if (!preserveMissing && !fileExists(candidate.path, platform)) continue;
    const key = normalizePath(candidate.path, platform);
    if (seen.has(key)) continue;
    const previous = (existing ?? []).find((item) => item?.path === candidate.path);
    if (previous) {
      if (previous.registered) candidate.registered = true;
      if (previous.userNote) {
        candidate.userNote = previous.userNote;
        candidate.note = previous.userNote;
      }
    }
    seen.add(key);
    out.push(candidate);
  }
  return setUniqueCandidateIds(out, platform);
}

function canonicalNames(names) {
  const out = [];
  const seen = new Set();
  for (const name of names) {
    const canonical = canonicalToolName(name);
    if (!isValidToolName(canonical) || seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

function sortedNames(names) {
  return canonicalNames(names).sort();
}

async function probePrefetch(pathsByTool, options) {
  const jobs = [];
  for (const paths of pathsByTool.values()) {
    for (const file of paths) {
      const job = probePlanFor(file, options.env, options.platform);
      if (job) jobs.push(job);
    }
  }
  if (!jobs.length) return 0;
  return probeBatch(jobs, {
    env: options.env,
    platform: options.platform,
    signal: options.signal ?? null,
    throttle: options.throttle
  });
}

async function buildToolCandidates(name, paths, options) {
  const out = [];
  for (const file of paths) {
    out.push(await buildProbedCandidate(file, { ...options, toolName: name }));
  }
  return setUniqueCandidateIds(out, options.platform);
}

async function refreshEntry(entry, options) {
  const preferredPath = String(entry?.preferredPath ?? '');
  const refreshed = [];
  for (const candidate of Array.isArray(entry?.candidates) ? entry.candidates : []) {
    const next = await refreshRecordedCandidate(candidate, preferredPath, options);
    if (next) refreshed.push(next);
  }
  return refreshed;
}

function recordPaths(name, map, options) {
  const paths = discoverToolCandidatePaths(name, options.env, options.platform);
  const entry = getCanonicalMapEntry(map, name, '', options.platform);
  const existing = Array.isArray(entry?.candidates) ? entry.candidates : [];
  const known = new Set(paths.map((file) => normalizePath(file, options.platform)));
  for (const candidate of existing) {
    if (!candidate?.path) continue;
    if (!fileExists(candidate.path, options.platform)) continue;
    const key = normalizePath(candidate.path, options.platform);
    if (known.has(key)) continue;
    known.add(key);
    paths.push(candidate.path);
  }
  return paths;
}

// ---------- add ----------

export async function runAdd(options = {}, context = {}) {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  try {
    if (!options.tool || !options.path) throw new CoreError('invalid_argument', 'add 需要工具名和 -Path。');
    const absolute = resolvePath(options.path, platform);
    if (!fileExists(absolute, platform)) throw new CoreError('invalid_path', `文件不存在：${absolute}`);
    if (isEnvInternal(absolute, platform)) throw new CoreError('environment_internal', '依赖特定环境的路径不进地图。');
    const name = canonicalToolName(options.tool);
    if (!isValidToolName(name)) throw new CoreError('invalid_argument', '工具名不能是路径或包含分隔符。');

    const mapPath = getMapPath(options, env, platform);
    return await withMapLock(mapPath, async () => {
      const raw = readMap(mapPath);
      const map = raw ? cloneMap(raw) : emptyMap(env, platform);
      map.tools = map.tools && typeof map.tools === 'object' ? map.tools : {};
      const entry = map.tools[name] ?? { candidates: [], preferred: '', preferredPath: '' };
      map.tools[name] = entry;
      const previous = (Array.isArray(entry.candidates) ? entry.candidates : [])
        .find((candidate) => candidate?.path === absolute) ?? null;

      const candidate = await buildProbedCandidate(absolute, { ...context, env, platform, versionHint: options.version ?? '', toolName: name });
      candidate.registered = true;
      if (options.note) {
        candidate.userNote = String(options.note);
        candidate.note = candidate.userNote;
      } else if (previous?.userNote) {
        candidate.userNote = previous.userNote;
        candidate.note = previous.userNote;
      }

      entry.candidates = [...(Array.isArray(entry.candidates) ? entry.candidates.filter((item) => item?.path !== absolute) : []), candidate];
      if (options.prefer) entry.preferredPath = absolute;

      const saved = await saveMap(map, {
        env,
        platform,
        mapPath,
        previousMap: raw,
        selectPreferred
      });
      const fields = {
        tool: name,
        path: absolute,
        verification: candidate.verification,
        preferredPath: entry.preferredPath ?? '',
        mapFile: mapPath
      };
      if (saved.warning) fields.summaryWarning = saved.warning;
      return result('add', 'ok', fields);
    });
  } catch (error) {
    return failResult('add', error);
  }
}

// ---------- update ----------

export async function runUpdate(options = {}, context = {}) {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  try {
    let requested = '';
    if (options.tool) {
      requested = canonicalToolName(options.tool);
      if (!isValidToolName(requested)) throw new CoreError('invalid_argument', '工具名不能是路径或包含分隔符。');
    }
    const mapPath = getMapPath(options, env, platform);
    const throttle = Number(options.throttle) >= 1 ? Number(options.throttle) : getDefaultThrottle();

    return await withMapLock(mapPath, async () => {
      const raw = readMap(mapPath);
      if (!raw) throw new CoreError('map_missing', '先执行 setup 或 scan。');
      const map = cloneMap(raw);
      map.tools = map.tools && typeof map.tools === 'object' ? map.tools : {};

      const targets = requested ? [requested] : sortedNames(Object.keys(map.tools));

      // 先把所有候选的版本探测并行跑完、写进探测缓存；随后逐个建候选时全部命中缓存，
      // 输出与串行完全一致，只是快。
      const pathsByTool = new Map();
      for (const name of targets) pathsByTool.set(name, recordPaths(name, map, { env, platform }));
      await probePrefetch(pathsByTool, { ...context, env, platform, throttle });

      const written = [];
      for (const name of targets) {
        const entry = getCanonicalMapEntry(map, name, '', platform);
        const existing = await refreshEntry(entry, { ...context, env, platform });
        const fresh = await buildToolCandidates(name, pathsByTool.get(name) ?? [], { ...context, env, platform });
        const candidates = mergeCandidates(fresh, existing, { preserveMissing: true, platform });
        // 显式点名一个从没登记过、本机也没有任何副本的工具时不写空条目：
        // 否则地图里会多出 tools.<未知工具> = { candidates: [] } 的幽灵键。
        if (!candidates.length && requested && !entry) continue;
        map.tools[name] = {
          candidates,
          preferred: '',
          preferredPath: String(entry?.preferredPath ?? ''),
          checkedAt: new Date().toISOString()
        };
        written.push(name);
      }

      let saved = { warning: '' };
      if (written.length) {
        saved = await saveMap(map, { env, platform, mapPath, previousMap: raw, selectPreferred });
      }
      const fields = {
        tools: written,
        updatedAt: map.updatedAt ?? null,
        scannedAt: map.scannedAt ?? null,
        mapFile: mapPath
      };
      if (saved.warning) fields.summaryWarning = saved.warning;
      return result('update', 'ok', fields);
    });
  } catch (error) {
    return failResult('update', error);
  }
}

// ---------- scan ----------

function directoryNames(dir, platform) {
  if (!dir) return [];
  try {
    // 只在目录确实存在时枚举；缺目录就是没有，不是错误。
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function scanTargets(options, env, platform, map) {
  if (Array.isArray(options.toolNames) && options.toolNames.length) {
    return sortedNames(options.toolNames);
  }
  const names = [...COMMON_TOOL_NAMES];
  try {
    names.push(...Object.keys(getDeclaredVersions(getDeclarations(options.project, env, platform))));
  } catch {
    // 项目目录不存在时不阻断扫描：声明只是"额外要点名扫描的工具"。
  }
  names.push(...directoryNames(getWarehouseRoot(env, platform), platform));
  names.push(...directoryNames(pathJoin(getMiseDataDir(env, platform), 'installs', platform), platform));
  if (map?.tools) names.push(...Object.keys(map.tools));
  return sortedNames(names);
}

export async function runScan(options = {}, context = {}) {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  try {
    const mapPath = getMapPath(options, env, platform);
    const throttle = Number(options.throttle) >= 1 ? Number(options.throttle) : getDefaultThrottle();
    const before = getProbeStats();
    const startedAt = Date.now();

    return await withMapLock(mapPath, async () => {
      const raw = readMap(mapPath);
      const previous = raw ? cloneMap(raw) : null;
      const map = previous ? cloneMap(previous) : emptyMap(env, platform);
      map.tools = map.tools && typeof map.tools === 'object' ? map.tools : {};

      const targets = scanTargets(options, env, platform, previous);
      const pathsByTool = new Map();
      for (const name of targets) {
        const paths = new Set(discoverToolCandidatePaths(name, env, platform));
        const entry = previous ? getCanonicalMapEntry(previous, name, '', platform) : null;
        for (const candidate of Array.isArray(entry?.candidates) ? entry.candidates : []) {
          if (candidate?.path && fileExists(candidate.path, platform)) paths.add(candidate.path);
        }
        pathsByTool.set(name, [...paths]);
      }
      await probePrefetch(pathsByTool, { ...context, env, platform, throttle });

      const tools = {};
      let candidateTotal = 0;
      for (const name of targets) {
        const entry = previous ? getCanonicalMapEntry(previous, name, '', platform) : null;
        const existing = await refreshEntry(entry, { ...context, env, platform });
        const fresh = await buildToolCandidates(name, pathsByTool.get(name) ?? [], { ...context, env, platform });
        const candidates = mergeCandidates(fresh, existing, { preserveMissing: true, platform });
        if (!candidates.length) continue;
        candidateTotal += candidates.length;
        tools[name] = {
          candidates,
          preferred: '',
          preferredPath: String(entry?.preferredPath ?? '')
        };
      }

      // 历史别名键（python3 / ripgrep）各自可能带不同的偏好或用户备注：保留，不合并到主名。
      if (previous?.tools) {
        for (const legacyName of Object.keys(previous.tools)) {
          if (canonicalToolName(legacyName) === legacyName || tools[legacyName]) continue;
          const legacy = previous.tools[legacyName];
          const candidates = await refreshEntry(legacy, { ...context, env, platform });
          tools[legacyName] = {
            candidates,
            preferred: '',
            preferredPath: String(legacy?.preferredPath ?? '')
          };
        }
      }

      map.tools = tools;
      map.scannedAt = new Date().toISOString();
      map.warehouse = getWarehouseRoot(env, platform);
      map.pathSnapshot = currentSnapshot(env);
      const settings = map.settings && typeof map.settings === 'object' && !Array.isArray(map.settings) ? map.settings : {};
      if (options.maintenancePolicy && typeof options.maintenancePolicy === 'object') {
        settings[MAINTENANCE_FILE] = { ...options.maintenancePolicy };
      } else if (!settings[MAINTENANCE_FILE]) {
        settings[MAINTENANCE_FILE] = getDefaultMaintenancePolicy();
      }
      map.settings = settings;
      let declarations = [];
      try {
        declarations = getDeclarations(options.project, env, platform);
      } catch {
        // 项目目录不存在时不阻断扫描：没有声明就只是少了 MISSING / UNDECLARED 这类告警。
        declarations = [];
      }
      map.censusSummary = {
        warnings: computeScanWarnings({ tools, declarations, env, platform }),
        counts: {
          runtimes: candidateTotal,
          declarations: declarations.length
        }
      };

      const saved = await saveMap(map, { env, platform, mapPath, previousMap: previous, selectPreferred });
      const after = getProbeStats();
      const toolCount = new Set(Object.keys(tools).map((name) => canonicalToolName(name).toLowerCase())).size;
      const fields = {
        mapFile: mapPath,
        tools: toolCount,
        scannedAt: map.scannedAt,
        warnings: map.censusSummary.warnings,
        probeStats: {
          launches: after.launches - before.launches,
          hits: after.hits - before.hits,
          timeouts: after.timeouts - before.timeouts,
          probeMs: after.probeMs - before.probeMs,
          wallMs: Date.now() - startedAt,
          throttle
        }
      };
      if (saved.warning) fields.summaryWarning = saved.warning;
      return result('scan', 'ok', fields);
    });
  } catch (error) {
    return failResult('scan', error);
  }
}

// ---------- setup ----------

function formatBackupStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function getSetupRulesPath(options, platform) {
  if (options.rulesFile) return resolvePath(options.rulesFile, platform);
  const projectDir = options.project ? resolvePath(options.project, platform) : process.cwd();
  if (options.project && !existsSync(projectDir)) {
    throw new CoreError('invalid_project', `项目目录不存在：${projectDir}`);
  }
  return pathJoin(projectDir, 'AGENTS.md', platform);
}

export function buildRulesBlock({ repoRoot = DEFAULT_REPO_ROOT, mapPath, mapScript = '', platform = process.platform } = {}) {
  const templatePath = pathJoin(repoRoot, 'templates', 'agent-tool-rules.md', platform);
  if (!existsSync(templatePath)) {
    throw new CoreError('operation_failed', `缺少规则模板：${templatePath}`);
  }
  const template = readFileSync(templatePath, 'utf8').replace(/^\ufeff/, '');
  const match = /<!-- toolkit-map:begin -->[\s\S]*?<!-- toolkit-map:end -->/.exec(template);
  if (!match) {
    throw new CoreError('operation_failed', `规则模板中没有找到规则标记块：${templatePath}`);
  }
  let block = match[0];

  if (isWindowsPlatform(platform)) {
    const scriptPath = mapScript ? String(mapScript) : pathJoin(repoRoot, 'scripts', 'map.ps1', platform);
    const quotedScript = scriptPath.replace(/'/g, "''");
    const quotedMap = String(mapPath).replace(/'/g, "''");
    return block
      .split(`'${PLACEHOLDER_MAP_SCRIPT}'`).join(`'${quotedScript}'`)
      .split(PLACEHOLDER_MAP_SCRIPT).join(scriptPath)
      .split(`'${PLACEHOLDER_MAP_FILE}'`).join(`'${quotedMap}'`)
      .split(PLACEHOLDER_MAP_FILE).join(String(mapPath));
  }

  const cliPath = mapScript ? String(mapScript) : pathJoin(repoRoot, 'bin', 'toolkit-map.mjs', platform);
  const quotedCli = cliPath.replace(/'/g, "'\\''");
  const quotedMap = String(mapPath).replace(/'/g, "'\\''");
  block = block.replace(
    /```powershell[\s\S]*?```/,
    [
      '```bash',
      `node '${quotedCli}' status --map-file '${quotedMap}' --json`,
      `node '${quotedCli}' find <工具> --project '<当前项目目录>' --map-file '${quotedMap}' --json`,
      '```'
    ].join('\n')
  );
  block = block.replace('在 PowerShell 中执行（每次将项目参数替换成当前项目目录）：', '在终端中执行（每次将项目参数替换成当前项目目录）：');
  block = block.replace(`地图脚本绝对路径：${PLACEHOLDER_MAP_SCRIPT}`, `地图 CLI 绝对路径：node '${quotedCli}'`);
  return block
    .split(`'${PLACEHOLDER_MAP_SCRIPT}'`).join(`'${quotedCli}'`)
    .split(PLACEHOLDER_MAP_SCRIPT).join(cliPath)
    .split(`'${PLACEHOLDER_MAP_FILE}'`).join(`'${quotedMap}'`)
    .split(PLACEHOLDER_MAP_FILE).join(String(mapPath));
}

export async function runSetup(options = {}, context = {}) {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const repoRoot = context.repoRoot ?? DEFAULT_REPO_ROOT;
  try {
    if (options.autoUpdate && options.noAutoUpdate) {
      throw new CoreError('invalid_argument', 'autoUpdate 与 noAutoUpdate 不能同时使用。');
    }
    const maxAgeProvided = options.maxAgeHours !== undefined && options.maxAgeHours !== null && options.maxAgeHours !== '';
    let maxAgeHours = null;
    if (maxAgeProvided) {
      const parsedMaxAge = Number(options.maxAgeHours);
      if (!Number.isInteger(parsedMaxAge) || parsedMaxAge < 1) {
        throw new CoreError('invalid_argument', 'maxAgeHours 必须是正整数。');
      }
      maxAgeHours = parsedMaxAge;
    }

    const rulesPath = getSetupRulesPath(options, platform);
    const mapPath = getMapPath(options, env, platform);
    const block = buildRulesBlock({ repoRoot, mapPath, mapScript: options.mapScript || '', platform });
    const previousRaw = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : '';
    const previous = previousRaw.charCodeAt(0) === 0xfeff ? previousRaw.slice(1) : previousRaw;
    const hasBegin = previous.includes('<!-- toolkit-map:begin -->');
    const hasEnd = previous.includes('<!-- toolkit-map:end -->');
    const markerPattern = /<!-- toolkit-map:begin -->[\s\S]*?<!-- toolkit-map:end -->/;
    const markerMatch = markerPattern.exec(previous);
    if ((hasBegin || hasEnd) && !markerMatch) {
      throw new CoreError('rules_invalid', '接入规则标记不完整；请先修复，setup 不会覆盖。');
    }

    const trimmedBlock = block.trim();
    const next = markerMatch
      ? previous.replace(markerPattern, () => trimmedBlock)
      : previous
        ? `${previous.replace(/\s+$/, '')}\n\n${trimmedBlock}\n`
        : `${trimmedBlock}\n`;

    const existingMap = readMap(mapPath);
    const existingPolicy = getMaintenancePolicy(existingMap);
    const hadPolicy = Boolean(
      existingMap && typeof existingMap === 'object'
      && existingMap.settings && typeof existingMap.settings === 'object'
      && Object.prototype.hasOwnProperty.call(existingMap.settings, MAINTENANCE_FILE)
    );
    const hadExplicitPolicy = Boolean(existingPolicy.configured);
    const policy = {
      autoUpdate: options.noAutoUpdate ? false : options.autoUpdate ? true : hadExplicitPolicy ? Boolean(existingPolicy.autoUpdate) : true,
      autoScan: Boolean(existingPolicy.autoScan),
      maxMapAgeHours: maxAgeHours !== null ? maxAgeHours : Number(existingPolicy.maxMapAgeHours),
      configured: true
    };
    const policyChanged = !hadPolicy || !hadExplicitPolicy
      || Boolean(existingPolicy.autoUpdate) !== policy.autoUpdate
      || Boolean(existingPolicy.autoScan) !== policy.autoScan
      || Number(existingPolicy.maxMapAgeHours) !== policy.maxMapAgeHours
      || Boolean(existingPolicy.configured) !== policy.configured;

    const rulesChanged = previous !== next;
    const fields = {
      rulesFile: rulesPath,
      mapFile: mapPath,
      rulesChanged,
      preview: block,
      agentVerified: false,
      maintenance: policy,
      maintenanceChanged: policyChanged
    };

    if (options.whatIf) return result('setup', 'planned', fields);

    if (!existingMap) {
      const scanRes = await runScan({ ...options, maintenancePolicy: policy }, { ...context, env, platform, repoRoot });
      if (!scanRes.ok) {
        return result('setup', scanRes.status || 'operation_failed', {
          message: scanRes.message || '建图失败，未写入维护策略。',
          mapFile: mapPath,
          rulesFile: rulesPath
        }, false);
      }
    } else if (policyChanged || !existingPolicy.configured) {
      await withMapLock(mapPath, async () => {
        const raw = readMap(mapPath);
        if (!raw) throw new CoreError('operation_failed', '建图失败，未写入维护策略。');
        const map = cloneMap(raw);
        map.settings = map.settings && typeof map.settings === 'object' && !Array.isArray(map.settings) ? map.settings : {};
        map.settings[MAINTENANCE_FILE] = { ...policy };
        await saveMap(map, { env, platform, mapPath, previousMap: raw, selectPreferred });
      });
    }

    if (rulesChanged) {
      if (previous) {
        const backup = `${rulesPath}.toolkit-map-${formatBackupStamp()}-${randomBytes(3).toString('hex')}.bak`;
        await writeAtomicUtf8(backup, previous, { bom: isWindowsPlatform(platform) });
        fields.backup = backup;
      }
      await writeAtomicUtf8(rulesPath, next, { bom: isWindowsPlatform(platform) });
    }

    fields.hint = policy.autoUpdate
      ? '配置已写入。agent 可在 find 返回 maintenance.autoAllowed 时自动定向 update；scan / install / add 仍需确认。新开 agent 会话验证它实际先查询地图。'
      : '配置已写入，但自动 update 已关闭；agent 遇到地图维护需求时会先询问。新开 agent 会话验证它实际先查询地图。';
    return result('setup', 'ok', fields);
  } catch (error) {
    return failResult('setup', error);
  }
}

// ---------- dispatchers ----------

export async function runWriteAction(action, options = {}, context = {}) {
  const name = String(action ?? '').toLowerCase();
  if (name === 'add') return runAdd(options, context);
  if (name === 'update') return runUpdate(options, context);
  if (name === 'scan') return runScan(options, context);
  return failResult(name || 'unknown', new CoreError('invalid_action', `写内核不支持该动作：${action}`));
}

export async function runAction(action, options = {}, context = {}) {
  const name = String(action ?? '').toLowerCase();
  if (name === 'setup') return runSetup(options, context);
  if (WRITE_ACTIONS.includes(name)) return runWriteAction(name, options, context);
  if (['status', 'find', 'doctor', 'check'].includes(name)) {
    const { runReadOnlyAction } = await import('./readonly.mjs');
    return runReadOnlyAction(name, options, context);
  }
  return failResult(name || 'unknown', new CoreError('invalid_action', `不支持的动作：${action}`));
}

// 扫描前清空计数，避免常驻进程把上一轮的数字带进本次 probeStats。
export function beginProbeMeasurement() {
  resetProbeStats();
}

export { readProductVersion };
