// 跨平台 quickstart：把 setup +（可选）MCP 配置生成/校验/写入收成单命令闭环，
// 与 scripts/quickstart.ps1 对齐，同时支持 Windows / macOS / Linux。
// 退出码约定（同 quickstart.ps1）：0 全部完成；1 项目接入失败；2 接入完成但 MCP 部分未完成。

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envHome, isShimPath, isWindowsPlatform, normalizePath, pathJoin } from './classifier.mjs';
import { runFind } from './readonly.mjs';
import { CoreError, writeAtomicUtf8 } from './storage.mjs';
import { versionSatisfies } from './version.mjs';
import { runSetup } from './write.mjs';

export const MCP_CLIENTS = ['cursor', 'claude', 'codex', 'antigravity', 'both', 'all'];

const DEFAULT_REPO_ROOT = path.dirname(fileURLToPath(new URL('.', import.meta.url)));

function resolvePlatformPath(value, platform) {
  return isWindowsPlatform(platform) ? path.win32.resolve(String(value)) : path.posix.resolve(String(value));
}

function sameNormalizedPath(left, right, platform) {
  if (!left || !right) return false;
  return normalizePath(resolvePlatformPath(left, platform), platform)
    === normalizePath(resolvePlatformPath(right, platform), platform);
}

function formatBackupStamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

export function toTomlString(value) {
  const text = String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${text}"`;
}

export function getMcpTargets(projectDir, mcpClient = 'cursor', env = process.env, platform = process.platform) {
  const client = String(mcpClient || 'cursor').toLowerCase();
  if (!MCP_CLIENTS.includes(client)) {
    throw new CoreError('invalid_argument', `不支持的 --mcp-client：${mcpClient}（可选：${MCP_CLIENTS.join(', ')}）`);
  }
  const targets = [];
  if (client === 'cursor' || client === 'both' || client === 'all') {
    targets.push({
      name: 'Cursor',
      path: pathJoin(projectDir, '.cursor', 'mcp.json', platform),
      format: 'json'
    });
  }
  if (client === 'claude' || client === 'both' || client === 'all') {
    targets.push({
      name: 'Claude Code',
      path: pathJoin(projectDir, '.mcp.json', platform),
      format: 'json'
    });
  }
  if (client === 'codex' || client === 'all') {
    const home = envHome(env, platform);
    const codexPath = env.TOOLKIT_MAP_CODEX_CONFIG
      ? resolvePlatformPath(env.TOOLKIT_MAP_CODEX_CONFIG, platform)
      : pathJoin(home, '.codex', 'config.toml', platform);
    if (!codexPath) {
      throw new CoreError('invalid_argument', '找不到用户主目录，无法确定 Codex config.toml 路径；请设置 TOOLKIT_MAP_CODEX_CONFIG。');
    }
    targets.push({
      name: 'Codex',
      path: codexPath,
      format: 'toml'
    });
  }
  if (client === 'antigravity' || client === 'all') {
    const home = envHome(env, platform);
    const antigravityPath = env.TOOLKIT_MAP_ANTIGRAVITY_CONFIG
      ? resolvePlatformPath(env.TOOLKIT_MAP_ANTIGRAVITY_CONFIG, platform)
      : (home ? pathJoin(home, '.gemini', 'config', 'mcp_config.json', platform) : '');
    if (!antigravityPath) {
      throw new CoreError('invalid_argument', '找不到用户主目录，无法确定 Antigravity mcp_config.json 路径；请设置 TOOLKIT_MAP_ANTIGRAVITY_CONFIG。');
    }
    targets.push({
      name: 'Antigravity',
      path: antigravityPath,
      format: 'json'
    });
  }
  return targets;
}

export function readMcpConfig(filePath) {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8').replace(/^\ufeff/, '');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CoreError('operation_failed', `已有 MCP 配置不是合法 JSON，未写入：${filePath}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CoreError('operation_failed', `已有 MCP 配置的根节点不是对象，未写入：${filePath}`);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'mcpServers')) {
    const servers = parsed.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      throw new CoreError('operation_failed', `已有 MCP 配置的 mcpServers 不是对象，未写入：${filePath}`);
    }
    if (Object.prototype.hasOwnProperty.call(servers, 'toolkit-map')) {
      const entry = servers['toolkit-map'];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new CoreError('operation_failed', `已有 toolkit-map 条目不是对象，未写入：${filePath}`);
      }
    }
  }
  return parsed;
}

export async function writeJsonMcpConfig(filePath, existingConfig, entry) {
  let backup = '';
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, 'utf8');
    backup = `${filePath}.toolkit-map-${formatBackupStamp()}-${randomBytes(2).toString('hex')}.bak`;
    await writeAtomicUtf8(backup, raw, { bom: false });
  }
  const next = existingConfig && typeof existingConfig === 'object' ? structuredClone(existingConfig) : {};
  if (!Object.prototype.hasOwnProperty.call(next, 'mcpServers') || !next.mcpServers || typeof next.mcpServers !== 'object' || Array.isArray(next.mcpServers)) {
    next.mcpServers = {};
  }
  next.mcpServers['toolkit-map'] = structuredClone(entry);
  await writeAtomicUtf8(filePath, `${JSON.stringify(next, null, 2)}\n`, { bom: false });
  return { path: filePath, backup };
}

export async function writeCodexMcpConfig(filePath, entry) {
  const blockLines = [
    '[mcp_servers.toolkit-map]',
    `command = ${toTomlString(entry.command)}`,
    `args = [${(Array.isArray(entry.args) ? entry.args : []).map((arg) => toTomlString(arg)).join(', ')}]`
  ];
  if (entry.env && typeof entry.env === 'object') {
    const pairs = Object.entries(entry.env).map(([k, v]) => `${toTomlString(k)} = ${toTomlString(v)}`);
    if (pairs.length) blockLines.push(`env = { ${pairs.join(', ')} }`);
  }

  let backup = '';
  let existing = '';
  if (existsSync(filePath)) {
    existing = readFileSync(filePath, 'utf8').replace(/^\ufeff/, '');
    backup = `${filePath}.toolkit-map-${formatBackupStamp()}-${randomBytes(2).toString('hex')}.bak`;
    await writeAtomicUtf8(backup, existing, { bom: false });
  }
  const newline = existing.includes('\r\n') ? '\r\n' : '\n';
  const section = blockLines.join(newline);

  const headerPattern = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:toolkit-map|"toolkit-map"|'toolkit-map')(?:[ \t]*\.[^[\]]*)?[ \t]*\](?:[ \t]*#.*)?$/;
  const anyHeaderPattern = /^[ \t]*\[/;
  const lines = existing ? existing.split(/\r?\n/) : [];
  const kept = [];
  let insertAt = -1;
  let skipping = false;
  for (const line of lines) {
    if (headerPattern.test(line)) {
      if (insertAt < 0) insertAt = kept.length;
      skipping = true;
      continue;
    }
    if (skipping) {
      if (anyHeaderPattern.test(line)) skipping = false;
      else continue;
    }
    kept.push(line);
  }

  let next;
  if (insertAt >= 0) {
    while (insertAt < kept.length && !kept[insertAt].trim()) kept.splice(insertAt, 1);
    while (insertAt > 0 && !kept[insertAt - 1].trim()) {
      kept.splice(insertAt - 1, 1);
      insertAt -= 1;
    }
    kept.splice(insertAt, 0, section);
    next = `${kept.join(newline).replace(/[\r\n]+$/, '')}${newline}`;
  } else {
    const trimmed = existing.replace(/[\r\n]+$/, '');
    next = trimmed ? `${trimmed}${newline}${newline}${section}${newline}` : `${section}${newline}`;
  }

  await writeAtomicUtf8(filePath, next, { bom: false });
  return { path: filePath, backup };
}

function isVerifiedNodePath(candidateFull, nodePath, nodeCandidates, platform) {
  if (sameNormalizedPath(candidateFull, nodePath, platform)) return true;
  return (Array.isArray(nodeCandidates) ? nodeCandidates : []).some((item) => item?.path
    && sameNormalizedPath(item.path, candidateFull, platform)
    && item.verification === 'verified'
    && !item.isShim
    && item.source !== 'ide-host'
    && item.source !== 'conda-env'
    && !isShimPath(item.path, platform)
    && versionSatisfies(item.version, '>=18'));
}

export function validateGeneratedMcpEntry(config, {
  expectedNodePath,
  expectedProject,
  expectedServerPath,
  expectedMapFile,
  nodeCandidates = [],
  platform = process.platform
}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new CoreError('operation_failed', 'MCP 配置的根节点不是对象。');
  }
  const servers = config.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new CoreError('operation_failed', 'MCP 配置缺少 mcpServers 对象。');
  }
  const entry = servers['toolkit-map'];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new CoreError('operation_failed', 'MCP 配置缺少 toolkit-map 条目。');
  }
  const command = String(entry.command ?? '');
  if (!command) throw new CoreError('operation_failed', 'MCP 配置缺少 command。');
  const commandFull = resolvePlatformPath(command, platform);
  if (!existsSync(commandFull)) throw new CoreError('operation_failed', `MCP 配置里的 command 不存在：${commandFull}`);
  if (!isVerifiedNodePath(commandFull, expectedNodePath, nodeCandidates, platform)) {
    throw new CoreError('operation_failed', `MCP 配置里的 command 不是已验证的 Node 18+：${commandFull}`);
  }
  const argsList = Array.isArray(entry.args) ? entry.args.map(String) : [];
  if (!argsList.length) throw new CoreError('operation_failed', 'MCP 配置缺少 args。');
  const serverFull = resolvePlatformPath(argsList[0], platform);
  if (!existsSync(serverFull)) throw new CoreError('operation_failed', `MCP 配置里的 args[0] 不存在：${serverFull}`);
  if (!sameNormalizedPath(serverFull, expectedServerPath, platform)) {
    throw new CoreError('operation_failed', `MCP 配置里的 args[0] 不是当前 MCP 服务器：${serverFull}`);
  }
  if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) {
    throw new CoreError('operation_failed', 'MCP 配置缺少 env.TOOLKIT_MAP_PROJECT。');
  }
  const configuredProject = String(entry.env.TOOLKIT_MAP_PROJECT ?? '');
  if (!configuredProject) throw new CoreError('operation_failed', 'MCP 配置缺少 env.TOOLKIT_MAP_PROJECT。');
  if (!sameNormalizedPath(configuredProject, expectedProject, platform)) {
    throw new CoreError('operation_failed', `MCP 配置里的 TOOLKIT_MAP_PROJECT 不是当前项目：${configuredProject}`);
  }

  const out = structuredClone(entry);
  if (expectedMapFile) {
    const configuredMap = String(out.env.TOOLKIT_MAP_FILE ?? '');
    if (configuredMap) {
      if (!sameNormalizedPath(configuredMap, expectedMapFile, platform)) {
        throw new CoreError('operation_failed', `MCP 配置里的 TOOLKIT_MAP_FILE 不是 setup 使用的地图：${configuredMap}`);
      }
    } else {
      out.env.TOOLKIT_MAP_FILE = expectedMapFile;
    }
  }
  return out;
}

function defaultSpawnNode(command, args, env) {
  return spawnSync(command, args, {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
}

function runNodeJson({ command, args, mapFile, label, env, spawnFn }) {
  const childEnv = { ...env };
  if (mapFile) {
    childEnv.TOOLKIT_MAP = mapFile;
    childEnv.TOOLKIT_MAP_FILE = mapFile;
  }
  const proc = spawnFn(command, args, childEnv);
  const code = proc?.status ?? 1;
  if (proc?.error || code !== 0) {
    const detail = (proc?.stderr || proc?.error?.message || '').trim();
    throw new CoreError('operation_failed', `${label}失败（退出码 ${code}）${detail ? `：${detail}` : ''}`);
  }
  try {
    return JSON.parse(String(proc.stdout ?? '').trim());
  } catch (error) {
    throw new CoreError('operation_failed', `${label}返回的不是合法 JSON：${error.message}`);
  }
}

export async function runQuickstart(options = {}, context = {}) {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const repoRoot = context.repoRoot ?? DEFAULT_REPO_ROOT;
  const spawnFn = context.spawnSync ?? defaultSpawnNode;

  const projectRaw = options.project ? String(options.project) : process.cwd();
  const project = resolvePlatformPath(projectRaw, platform);
  let projectIsDir = false;
  try {
    projectIsDir = existsSync(project) && statSync(project).isDirectory();
  } catch {
    projectIsDir = false;
  }
  if (!projectIsDir) {
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'invalid_project',
      ok: false,
      exitCode: 1,
      message: `项目目录不存在：${project}`
    };
  }

  const mcpClient = String(options.mcpClient || 'cursor').toLowerCase();
  if (!MCP_CLIENTS.includes(mcpClient)) {
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'invalid_argument',
      ok: false,
      exitCode: 1,
      message: `不支持的 --mcp-client：${options.mcpClient}（可选：${MCP_CLIENTS.join(', ')}）`
    };
  }
  if (options.writeMcp && !options.mcp) {
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'invalid_argument',
      ok: false,
      exitCode: 1,
      message: '--write-mcp 必须与 --mcp 一起使用。'
    };
  }

  const serverPath = pathJoin(repoRoot, 'mcp', 'server.mjs', platform);
  const setupOptions = { ...options, project };
  let targets = [];
  if (options.mcp) {
    try {
      targets = getMcpTargets(project, mcpClient, env, platform);
    } catch (error) {
      return {
        schemaVersion: 2,
        action: 'quickstart',
        status: error?.code || 'invalid_argument',
        ok: false,
        exitCode: 1,
        message: error.message
      };
    }
  }

  if (options.whatIf) {
    const setupPreview = await runSetup({ ...setupOptions, whatIf: true }, { ...context, env, platform, repoRoot });
    if (!setupPreview.ok) return { ...setupPreview, action: 'quickstart', exitCode: 1 };
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'planned',
      ok: true,
      exitCode: 0,
      project,
      rulesFile: setupPreview.rulesFile,
      mapFile: setupPreview.mapFile,
      setup: setupPreview,
      mcp: {
        enabled: Boolean(options.mcp),
        client: mcpClient,
        write: Boolean(options.writeMcp),
        targets
      },
      hint: options.mcp
        ? 'what-if 仅预览规则、地图与目标 MCP 文件；未扫描、未写盘。'
        : 'what-if 仅预览规则与地图变更；未扫描、未写盘。'
    };
  }

  const setup = await runSetup(setupOptions, { ...context, env, platform, repoRoot });
  if (!setup.ok) {
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: setup.status || 'operation_failed',
      ok: false,
      exitCode: 1,
      project,
      rulesFile: setup.rulesFile || '',
      mapFile: setup.mapFile || '',
      setup,
      message: setup.message || '项目接入失败。'
    };
  }

  if (!options.mcp) {
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'ok',
      ok: true,
      exitCode: 0,
      project,
      rulesFile: setup.rulesFile,
      mapFile: setup.mapFile,
      setup,
      hint: setup.hint
    };
  }

  // [2/2] MCP：独立 try/catch，任何异常走退出码 2（项目接入完成，MCP 部分未完成）。
  const mcpState = {
    enabled: true,
    client: mcpClient,
    write: Boolean(options.writeMcp),
    node: null,
    config: null,
    targets,
    written: []
  };

  try {
    const mapFile = String(setup.mapFile ?? '');
    if (!mapFile || !path.isAbsolute(mapFile) || !existsSync(mapFile)) {
      throw new CoreError('map_missing', `setup 返回的地图不可用：${mapFile || '（空）'}`);
    }
    if (!existsSync(serverPath)) {
      throw new CoreError('operation_failed', `找不到 MCP 服务器入口：${serverPath}`);
    }

    const nodeResult = runFind(
      { tool: 'node', version: '>=18', project, skipScan: true, mapFile },
      { ...context, env, platform, repoRoot }
    );
    if (!nodeResult.ok || !nodeResult.found || !nodeResult.path) {
      throw new CoreError(nodeResult.status || 'not_found', `找不到可用的 Node 18+：${nodeResult.message || nodeResult.hint || nodeResult.status}`);
    }
    mcpState.node = { path: nodeResult.path, version: nodeResult.version, source: nodeResult.source };

    const generated = runNodeJson({
      command: nodeResult.path,
      args: [serverPath, '--print-config', '--project', project],
      mapFile,
      label: '生成 MCP 配置',
      env,
      spawnFn
    });
    const entry = validateGeneratedMcpEntry(generated, {
      expectedNodePath: nodeResult.path,
      expectedProject: project,
      expectedServerPath: serverPath,
      expectedMapFile: mapFile,
      nodeCandidates: nodeResult.candidates,
      platform
    });

    const check = runNodeJson({
      command: entry.command,
      args: [serverPath, '--check'],
      mapFile,
      label: 'MCP 启动检查',
      env,
      spawnFn
    });
    if (!check || typeof check !== 'object' || !check.ok) {
      throw new CoreError('operation_failed', `MCP 启动检查未通过：${check?.status || 'unknown'}`);
    }
    mcpState.config = { mcpServers: { 'toolkit-map': entry } };

    if (options.writeMcp) {
      const staged = [];
      for (const target of targets) {
        if (target.format === 'toml') staged.push({ target, existing: null });
        else staged.push({ target, existing: readMcpConfig(target.path) });
      }
      for (const item of staged) {
        const res = item.target.format === 'toml'
          ? await writeCodexMcpConfig(item.target.path, entry)
          : await writeJsonMcpConfig(item.target.path, item.existing, entry);
        mcpState.written.push({ name: item.target.name, format: item.target.format, ...res });
      }
    }

    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'ok',
      ok: true,
      exitCode: 0,
      project,
      rulesFile: setup.rulesFile,
      mapFile,
      setup,
      mcp: mcpState,
      hint: options.writeMcp ? '项目接入与 MCP 客户端配置已全部完成。' : '项目接入与 MCP 校验已完成；加 --write-mcp 可直接写入客户端配置。'
    };
  } catch (error) {
    return {
      schemaVersion: 2,
      action: 'quickstart',
      status: 'attention_required',
      ok: false,
      exitCode: 2,
      project,
      rulesFile: setup.rulesFile,
      mapFile: setup.mapFile,
      setup,
      mcp: mcpState,
      message: error?.message ?? String(error),
      hint: '项目规则与地图已完成，但 MCP 配置尚未完成；请修复上面的原因后重新执行 quickstart。'
    };
  }
}
