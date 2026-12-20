// 地图存储与时间：与 scripts/map-core.ps1 的 Get-MapPath / Read-Map /
// Get-MapAgeHours / Get-MaintenancePolicy / Get-CanonicalMapEntry 对齐。
//
// 与 PS 版的两处有意差异（都是 JS 侧更快但语义不变）：
//   · readMap 在进程内按 (mtimeMs, size) 缓存解析结果，只读命令反复调用不再重复解析；
//     缓存对象**只读**，调用方必须自己 clone 候选，避免污染缓存。
//   · 时间统一按 UTC 毫秒计算，不依赖本地时区。

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { candidateIdForPath, canonicalToolName, envHome, isWindowsPlatform, pathJoin, normalizePath } from './classifier.mjs';

export class CoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
  }
}

const DEFAULT_MAX_AGE_HOURS = 168;
const mapCache = new Map();

export function getMapPath(options = {}, env = process.env, platform = process.platform) {
  const raw = options.mapFile || env.TOOLKIT_MAP_FILE || env.TOOLKIT_MAP || pathJoin(envHome(env, platform), '.toolkit', 'map.json', platform);
  const resolved = isWindowsPlatform(platform) ? path.win32.resolve(String(raw)) : path.posix.resolve(String(raw));
  // 随附的 Markdown 摘要是 map.json → map.md；地图本身不能叫 .md，否则会覆盖自己的摘要。
  if (/\.md$/i.test(resolved)) {
    throw new CoreError('invalid_argument', '地图文件不能使用 .md 扩展名；该扩展名用于 Markdown 摘要。');
  }
  return resolved;
}

export function getWarehouseRoot(env = process.env, platform = process.platform) {
  const value = env.TOOLCHAIN_ROOT || pathJoin(envHome(env, platform), 'toolchains', platform);
  return isWindowsPlatform(platform) ? path.win32.resolve(String(value)) : path.posix.resolve(String(value));
}

function statKey(file) {
  try {
    const info = statSync(file);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}

// v1 地图的 preferred 是候选 id；把它迁移成 preferredPath，note 迁移成 userNote。
function migrateV1(map) {
  for (const entry of Object.values(map.tools ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const candidates = Array.isArray(entry.candidates) ? entry.candidates : [];
    if (entry.preferred && !entry.preferredPath) {
      const selected = candidates.find((candidate) => candidate?.id === entry.preferred);
      if (selected?.path) entry.preferredPath = selected.path;
    }
    for (const candidate of candidates) {
      if (candidate?.note && !candidate.userNote) candidate.userNote = candidate.note;
    }
  }
}

/**
 * 读取地图。文件不存在返回 null。
 * 缓存是按 mapPath 的 (mtimeMs, size)：只读命令连续调用时不再重复 JSON.parse。
 * 返回的是缓存对象，调用方必须 clone 候选后再改，绝不能原地修改。
 */
export function readMap(mapPath) {
  const file = String(mapPath ?? '');
  if (!file || !existsSync(file)) { mapCache.delete(file); return null; }
  const key = statKey(file);
  if (!key) return null;
  const cached = mapCache.get(file);
  if (cached && cached.mtimeMs === key.mtimeMs && cached.size === key.size) return cached.data;

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new CoreError('map_corrupt', `地图无法解析，请备份后修复：${file}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new CoreError('map_corrupt', `地图无法解析，请备份后修复：${file}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new CoreError('map_corrupt', `地图无法解析，请备份后修复：${file}`);
  }
  if (data.schemaVersion !== 1 && data.schemaVersion !== 2) {
    throw new CoreError('schema_unsupported', '不支持的地图格式；不会覆盖原文件。');
  }
  if (!data.tools || typeof data.tools !== 'object' || Array.isArray(data.tools)) {
    throw new CoreError('schema_unsupported', '不支持的地图格式；不会覆盖原文件。');
  }
  if (data.schemaVersion === 1) migrateV1(data);

  mapCache.set(file, { mtimeMs: key.mtimeMs, size: key.size, data });
  return data;
}

export function invalidateMapCache(mapPath) {
  if (mapPath) mapCache.delete(String(mapPath));
  else mapCache.clear();
}

/**
 * PS 写出的时间戳是 .NET round-trip 格式（`2026-12-08T07:12:33.1234567Z`），
 * 带 7 位小数（100ns ticks）；JS Date 只有毫秒精度。解析时保留到毫秒即可，
 * 但比较文件修改时间时必须留 1ms 容差（见 readonly.mjs），否则会误判 unverified。
 */
export function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
}

export function getMapAgeHours(timestamp, nowMs = Date.now()) {
  const ms = parseTimestampMs(timestamp);
  if (ms === null) return null;
  return (nowMs - ms) / 3_600_000;
}

export function getDefaultMaintenancePolicy(options = {}) {
  // 未执行 setup 时不预授权；setup 会显式写入 autoUpdate=true（或用 -NoAutoUpdate 关闭）。
  const maxAge = Number.isFinite(Number(options.maxAgeHours)) && Number(options.maxAgeHours) > 0
    ? Number(options.maxAgeHours)
    : DEFAULT_MAX_AGE_HOURS;
  return { autoUpdate: false, autoScan: false, maxMapAgeHours: maxAge, configured: false };
}

export function getMaintenancePolicy(map) {
  const policy = getDefaultMaintenancePolicy();
  const stored = map?.settings?.maintenance;
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const key of ['autoUpdate', 'autoScan', 'maxMapAgeHours', 'configured']) {
      if (Object.prototype.hasOwnProperty.call(stored, key) && stored[key] !== null && stored[key] !== undefined) {
        policy[key] = stored[key];
      }
    }
  }
  const maxAge = Number(policy.maxMapAgeHours);
  policy.maxMapAgeHours = Number.isFinite(maxAge) && maxAge >= 1 ? maxAge : DEFAULT_MAX_AGE_HOURS;
  policy.autoUpdate = Boolean(policy.autoUpdate);
  policy.autoScan = Boolean(policy.autoScan);
  policy.configured = Boolean(policy.configured);
  return policy;
}

// 旧地图可能同时保留 canonical 与历史别名键（python3、ripgrep）以保存各自的偏好/备注。
// 合并时保留 canonical 键的优先顺序与 preferredPath。
export function getCanonicalMapEntry(map, canonicalName, requestedLower = '', platform = process.platform) {
  if (!map || !map.tools || typeof map.tools !== 'object') return null;
  const keys = Object.keys(map.tools).filter((key) => canonicalToolName(key) === canonicalName).sort();
  if (!keys.length) return null;
  const ordered = [];
  if (Object.prototype.hasOwnProperty.call(map.tools, canonicalName)) ordered.push(canonicalName);
  for (const key of keys) if (key !== canonicalName) ordered.push(key);

  let preference = '';
  if (Object.prototype.hasOwnProperty.call(map.tools, canonicalName)) preference = String(map.tools[canonicalName]?.preferredPath ?? '');
  if (!preference && requestedLower && Object.prototype.hasOwnProperty.call(map.tools, requestedLower)) {
    preference = String(map.tools[requestedLower]?.preferredPath ?? '');
  }
  if (!preference) {
    for (const key of ordered) {
      if (map.tools[key]?.preferredPath) { preference = String(map.tools[key].preferredPath); break; }
    }
  }

  // 同一条规范路径只保留一条候选；别名键上的备注要合并到主名上，但不能丢。
  const seen = new Map();
  const candidates = [];
  for (const key of ordered) {
    for (const candidate of Array.isArray(map.tools[key]?.candidates) ? map.tools[key].candidates : []) {
      if (!candidate?.path) continue;
      const pathKey = normalizePath(candidate.path, platform);
      const known = seen.get(pathKey);
      if (known) {
        if (candidate.registered) known.registered = true;
        if (!known.userNote && candidate.userNote) { known.userNote = candidate.userNote; known.note = candidate.userNote; }
        continue;
      }
      const copy = { ...candidate };
      seen.set(pathKey, copy);
      candidates.push(copy);
    }
  }
  return { candidates, preferredPath: preference };
}

// 工具名是否可用作查询目标（不能是路径，也不能带分隔符）。
export function isValidToolName(name) {
  return /^[a-z0-9][a-z0-9._+-]*$/.test(String(name ?? ''));
}

// ---------- 写入 ----------

const LOCK_TIMEOUT_MS = 20000;
const LOCK_STALE_MS = 120000;
const RENAME_DELAYS = [50, 100, 200];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但没有信号权限；ESRCH：确实不在了。
    return error?.code === 'EPERM';
  }
}

/**
 * 原子写：先写同目录临时文件、再 Replace/Move。
 * Windows 上别的进程正在读目标文件时替换会短暂报共享冲突，
 * 直接失败会把一次有效的写入报成错误，退避重试三次即可覆盖。
 * 返回 true 表示写入成功。
 */
export async function writeAtomicUtf8(target, content, { bom = true } = {}) {
  const file = String(target ?? '');
  if (!file) throw new CoreError('invalid_argument', '写入路径为空。');
  const dir = path.dirname(path.resolve(file));
  mkdirSync(dir, { recursive: true });
  const temp = pathJoin(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`, process.platform);
  try {
    // PS 写出的地图是带 BOM 的 UTF-8；写地图保持带 BOM，写 MCP/TOML 等第三方配置传 bom:false。
    const body = String(content ?? '');
    const stripped = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
    const payload = bom ? `\ufeff${stripped}` : stripped;
    writeFileSync(temp, payload, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temp, file);
        return true;
      } catch (error) {
        if (attempt >= RENAME_DELAYS.length) throw error;
        await sleep(RENAME_DELAYS[attempt]);
      }
    }
  } finally {
    try { if (existsSync(temp)) rmSync(temp, { force: true }); } catch { /* 尽力清理 */ }
  }
}

function readLock(lockPath) {
  try {
    const text = readFileSync(lockPath, 'utf8');
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function removeLockIfOwned(lockPath, token) {
  try {
    const current = readLock(lockPath);
    if (current && current.token !== token) return;
    rmSync(lockPath, { force: true });
  } catch { /* 已不存在 */ }
}

/**
 * 地图写锁：与 PS 的 `Enter-MapLock`（Local\ OS mutex）是两套机制，
 * 但都不允许两个写者同时 read-modify-write。
 *   · 用 `wx` 创建 `.lock`，创建成功即拿到锁；
 *   · 持锁进程崩溃会留下陈旧锁：120 秒后或 PID 已不存在时回收；
 *   · 超时抛 CoreError('map_busy')，不静默继续。
 */
export async function withMapLock(mapPath, fn, options = {}) {
  const file = String(mapPath ?? '');
  if (!file) throw new CoreError('invalid_argument', '地图路径为空。');
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(Number(options.staleMs)) && Number(options.staleMs) > 0
    ? Number(options.staleMs)
    : LOCK_STALE_MS;
  const lockPath = `${file}.lock`;
  const token = `${process.pid}-${Date.now().toString(16)}-${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  // 不在这里建目录：与 PS 的 Enter-MapLock 一致（它只拿 OS mutex，不碰文件系统）。
  // 目录由真正写盘的 writeAtomicUtf8 创建；目录不存在 = 地图也不存在，没有可竞争的写。
  for (;;) {
    let handle = null;
    try {
      handle = openSync(lockPath, 'wx');
    } catch (error) {
      // 父目录不存在：读地图必然得到 map_missing，不需要锁，也不该为此建目录。
      if (error?.code === 'ENOENT') return await fn();
      if (error?.code !== 'EEXIST') throw error;
      // 锁已存在：判断是不是陈旧的（持锁进程已死或持有太久）。
      let stale = false;
      try {
        const info = statSync(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) stale = true;
      } catch {
        // 刚好被释放：直接重试。
        continue;
      }
      if (!stale) {
        const owner = readLock(lockPath);
        if (owner && owner.pid && !isProcessAlive(Number(owner.pid))) stale = true;
      }
      if (stale) {
        try { rmSync(lockPath, { force: true }); } catch { /* 别人抢先回收 */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CoreError('map_busy', '地图正在由其他进程更新；稍后重试。');
      }
      await sleep(50);
      continue;
    }

    try {
      writeSync(handle, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
    } catch {
      // 写不进持锁信息也不影响互斥：锁文件本身已经独占创建。
    } finally {
      closeSync(handle);
    }
    break;
  }

  try {
    return await fn();
  } finally {
    removeLockIfOwned(lockPath, token);
  }
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// 等价于 .NET 的 Path.ChangeExtension：只改最后一个扩展名，没有扩展名时直接追加。
// 不能用 replace(/\.json$/i)：地图名不叫 *.json 时（如 foo.map）会反过来覆盖地图本身。
export function changeExtension(file, extension, platform = process.platform) {
  const value = String(file ?? '');
  if (!value) return value;
  const separator = isWindowsPlatform(platform) ? '\\' : '/';
  const cut = value.lastIndexOf(separator);
  const base = cut >= 0 ? value.slice(cut + 1) : value;
  const dot = base.lastIndexOf('.');
  const wanted = String(extension ?? '');
  // 前导点算作扩展名的一部分；没有点则保持原样（与 .NET 一致）。
  const suffix = wanted.startsWith('.') ? wanted : `.${wanted}`;
  if (dot <= 0) return value + suffix;
  return value.slice(0, cut >= 0 ? cut + 1 + dot : dot) + suffix;
}

// 与 Format-MapSummaryTimestamp 同口径：DateTime 输出 round-trip，其余原样输出字符串。
// 不能把字符串重新格式化成秒级：PS 写出的时间带 7 位小数 ticks，重格式化会让
// 双端对同一份 map.md 的"是否被手改"判定不一致。
function formatTimestamp(value) {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * 地图摘要（map.md）。只列"默认候选"：与 Save-Map 里的 preferred 同口径，
 * 因此这里假定传入的 map 已经算好 preferred / preferredPath。
 */
export function formatMapMarkdown(map) {
  const lines = [];
  lines.push('# 本机工具地图');
  lines.push('');
  lines.push(`完整扫描：${formatTimestamp(map?.scannedAt)}　最近更新：${formatTimestamp(map?.updatedAt)}`);
  lines.push('');
  lines.push('| 工具 | 默认候选 | 版本 | 验证 | 候选数 |');
  lines.push('|---|---|---|---|---|');
  const tools = map?.tools && typeof map.tools === 'object' ? map.tools : {};
  for (const name of Object.keys(tools).sort()) {
    const entry = tools[name] ?? {};
    const candidates = Array.isArray(entry.candidates) ? entry.candidates : [];
    const chosen = candidates.find((candidate) => candidate?.id === entry.preferred) ?? null;
    if (chosen) {
      const displayPath = String(chosen.path ?? '').replace(/\|/g, '\\|');
      lines.push(`| ${name} | \`${displayPath}\` | ${chosen.version ?? ''} | ${chosen.verification ?? ''} | ${candidates.length} |`);
    } else {
      lines.push(`| ${name} | （无已验证的默认候选） | | | ${candidates.length} |`);
    }
  }
  lines.push('');
  lines.push('> 这是机器清单；项目内的最终选择由 find 按当前项目声明计算。');
  // 与 PS 的 Get-MapMarkdownContent 逐字节一致（无末尾换行），双端互认摘要。
  return lines.join('\n');
}

/**
 * 只在摘要不存在、或仍是上一次生成的完全相同内容时才覆盖；
 * 用户手工改过的 .md 保留并返回 warning，绝不覆盖。
 * 返回 `{ written, warning }`。
 */
export async function writeMapSummarySafe(summaryPath, map, previousMap) {
  const target = String(summaryPath ?? '');
  if (!target) return { written: false, warning: '' };
  try {
    if (existsSync(target)) {
      if (!previousMap) {
        return { written: false, warning: `Markdown 摘要未能安全更新；检测到手工修改或占用时不会覆盖，请检查：${target}` };
      }
      let existing = '';
      try { existing = readFileSync(target, 'utf8'); } catch { existing = ''; }
      if (existing.charCodeAt(0) === 0xfeff) existing = existing.slice(1);
      if (existing !== formatMapMarkdown(previousMap)) {
        return { written: false, warning: `Markdown 摘要未能安全更新；检测到手工修改或占用时不会覆盖，请检查：${target}` };
      }
    }
    await writeAtomicUtf8(target, formatMapMarkdown(map));
    return { written: true, warning: '' };
  } catch {
    return { written: false, warning: `Markdown 摘要未能安全更新；检测到手工修改或占用时不会覆盖，请检查：${target}` };
  }
}

/**
 * 落盘：算 preferred、写 map.json、再安全更新 map.md。
 * `map` 会被就地更新（schemaVersion / updatedAt / preferred），调用方应传自己的副本。
 * 返回 `{ mapPath, summaryPath, warning }`。
 */
export async function saveMap(map, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const mapPath = options.mapPath ?? getMapPath(options, env, platform);
  if (/\.md$/i.test(mapPath)) {
    throw new CoreError('invalid_argument', '地图文件不能使用 .md 扩展名；该扩展名用于 Markdown 摘要。');
  }
  const summaryPath = changeExtension(mapPath, '.md', platform);
  const previous = options.previousMap ?? null;

  map.schemaVersion = 2;
  map.updatedAt = new Date().toISOString();
  map.tools = map.tools && typeof map.tools === 'object' ? map.tools : {};

  // 摘要的默认候选不能受某次查询的放宽策略影响：这里固定 allowIdeHost=false。
  const selectPreferred = options.selectPreferred;
  for (const name of Object.keys(map.tools)) {
    const entry = map.tools[name];
    if (!entry || typeof entry !== 'object') continue;
    const candidates = Array.isArray(entry.candidates) ? entry.candidates : [];
    entry.candidates = candidates;
    // candidate.id 是 schema 里的必需字段（^path-[0-9a-f]{64}$）：落盘前统一重算，
    // 避免手工构造的候选或旧版记录因缺 id 被地图校验拒绝。
    for (const candidate of candidates) {
      if (candidate?.path) candidate.id = candidateIdForPath(candidate.path, platform);
    }
    if (typeof selectPreferred === 'function') {
      entry.preferred = selectPreferred(name, candidates, '', String(entry.preferredPath ?? ''), env, platform, false);
    }
  }

  const payload = `${JSON.stringify(map, null, 2)}\n`;
  await writeAtomicUtf8(mapPath, payload);
  invalidateMapCache(mapPath);
  const summary = options.writeSummary === false
    ? { written: false, warning: '' }
    : await writeMapSummarySafe(summaryPath, map, previous);
  return { mapPath, summaryPath, warning: summary.warning };
}
