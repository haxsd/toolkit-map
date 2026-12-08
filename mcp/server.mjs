#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { createProtocolHandler } from './lib/protocol.mjs';
import { createMapBackend } from './lib/backend.mjs';
import { runRedactedSummary } from '../core/readonly.mjs';
import { killActiveChildren } from './lib/runner.mjs';
import { SERVER_NAME, SERVER_TITLE } from './lib/tools.mjs';

const SERVER_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SERVER_PATH), '..');
const MAX_LINE_LENGTH = 1024 * 1024;
// 只读工具允许并发（各自读地图 / 刷地图），但维护类工具会写地图文件，必须串行。
const MAX_READ_ONLY_CONCURRENCY = 4;
const MAINTENANCE_TOOLS = new Set(['toolkit_scan', 'toolkit_update', 'toolkit_add']);
const CANCELLED_NOTIFICATION = 'notifications/cancelled';

function readVersion() {
  try {
    const value = fs.readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim();
    return value || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function assertNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (Number.isFinite(major) && major < 18) {
    process.stderr.write(`toolkit-map MCP requires Node.js 18 or newer; current: ${process.versions.node}\n`);
    process.exit(1);
  }
}

function helpText() {
  return [
    'toolkit-map MCP server',
    '',
    '用法：',
    '  node mcp/server.mjs                 启动 stdio MCP 服务器',
    '  node mcp/server.mjs --check         用当前配置执行一次 status，人类可读',
    '  node mcp/server.mjs --print-config  输出 Cursor / Claude Code 的 mcpServers JSON',
    '  node mcp/server.mjs --print-config codex   输出 Codex TOML 配置',
    '  node mcp/server.mjs --version       输出版本',
    '',
    '选项：',
    '  --project <绝对路径>    写入配置的 TOOLKIT_MAP_PROJECT 默认值',
    '  --client <名称>         cursor（默认）、claude、codex',
    '  --launcher <绝对路径>   指定无控制台启动器（如 toolkit-map-mcp.exe）作为 command',
    '',
    '环境变量：',
    '  TOOLKIT_MAP_SCRIPT        覆盖 scripts/map.ps1 路径',
    '  TOOLKIT_MAP_POWERSHELL    覆盖 PowerShell 宿主',
    '  TOOLKIT_MAP_FILE          覆盖 map.json 路径',
    '  TOOLKIT_MAP_PROJECT       默认项目目录',
    '  TOOLKIT_MAP_TIMEOUT_MS    单次地图调用超时，默认 120000',
    '  TOOLKIT_MAP_ALLOW_UNC     设为 1 才允许 project/rulesFile/path 使用 UNC 路径',
    '  TOOLKIT_MAP_BACKEND       auto（默认：只读走内置 core；Windows 上写动作仍走 map.ps1）、' +
    '                            powershell（全部走 map.ps1）、core（全部走内置内核）',
    ''
  ].join('\n');
}

function tomlString(value) {
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`;
}

function configEntry(project, launcher = '') {
  const entry = launcher
    ? { command: path.resolve(launcher), args: [process.execPath, SERVER_PATH] }
    : { command: process.execPath, args: [SERVER_PATH] };
  if (project) {
    entry.env = { TOOLKIT_MAP_PROJECT: path.resolve(project) };
  }
  return entry;
}

function printConfig(client, project, launcher = '') {
  const entry = configEntry(project, launcher);
  const normalized = String(client || 'cursor').toLowerCase();

  if (normalized === 'codex') {
    const lines = [
      '[mcp_servers.toolkit-map]',
      `command = ${tomlString(entry.command)}`,
      `args = [${entry.args.map(tomlString).join(', ')}]`
    ];
    if (entry.env) {
      const pairs = Object.entries(entry.env).map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`);
      lines.push(`env = { ${pairs.join(', ')} }`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  if (!['cursor', 'claude', 'claude-code'].includes(normalized)) {
    throw new Error(`Unknown client: ${client}. Use cursor, claude or codex.`);
  }

  process.stdout.write(`${JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2)}\n`);
}

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return '';
  const value = argv[index + 1];
  return value && !value.startsWith('-') ? value : '';
}

async function main() {
  const argv = process.argv.slice(2);

  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(helpText());
    return;
  }

  if (argv.includes('--version')) {
    process.stdout.write(`${readVersion()}\n`);
    return;
  }

  assertNodeVersion();

  const project = optionValue(argv, '--project');
  const client = optionValue(argv, '--client');
  const launcher = optionValue(argv, '--launcher') || process.env.TOOLKIT_MAP_MCP_LAUNCHER || '';

  if (argv.includes('--print-config')) {
    const index = argv.indexOf('--print-config');
    const inlineClient = argv[index + 1] && !argv[index + 1].startsWith('-') ? argv[index + 1] : '';
    printConfig(client || inlineClient || 'cursor', project, launcher);
    return;
  }

  if (argv.includes('--check')) {
    try {
      const result = await createMapBackend()('status', {});
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = result.ok ? 0 : 1;
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      if (error.details?.stderr) process.stderr.write(`${error.details.stderr}\n`);
      process.exitCode = 1;
    }
    return;
  }

  // toolkit://map/summary 直接走内置内核：只读、零 spawn，不会为一个 Resource 启动 PowerShell。
  const summaryMapFile = process.env.TOOLKIT_MAP_FILE || process.env.TOOLKIT_MAP || '';
  const readSummary = async () => runRedactedSummary(summaryMapFile ? { mapFile: summaryMapFile } : {}, {});

  const handler = createProtocolHandler({
    runMap: createMapBackend(),
    readSummary,
    serverInfo: { name: SERVER_NAME, title: SERVER_TITLE, version: readVersion() },
    defaultProject: process.env.TOOLKIT_MAP_PROJECT || process.env.CLAUDE_PROJECT_DIR || process.cwd()
  });

  let closing = false;
  let exiting = false;
  let active = 0;
  // requestId → AbortController：收到 notifications/cancelled 或进程退出时，
  // 用它把对应的 map.ps1 子进程杀掉，而不是让它跑完超时。
  const inFlight = new Map();

  function abortAll() {
    for (const controller of inFlight.values()) {
      try {
        controller.abort();
      } catch {
        // abort 本身不会抛，这里只是防御。
      }
    }
  }

  let readOnlyActive = 0;
  const readOnlyWaiters = [];
  let maintenanceChain = Promise.resolve();

  // 维护类工具串行；只读 tools/call 限并发 4（FIFO 队列，不用轮询）。
  // 非 tools/call 请求（initialize / ping / tools/list）不占槽位。
  async function withSlot(toolName, signal, task) {
    if (MAINTENANCE_TOOLS.has(toolName)) {
      const run = maintenanceChain.then(() => {
        if (signal?.aborted) return null;
        return task();
      });
      maintenanceChain = run.then(() => {}, () => {});
      return run;
    }
    if (!toolName) return task();
    if (readOnlyActive >= MAX_READ_ONLY_CONCURRENCY) {
      await new Promise((resolve) => {
        const waiter = { resolve, cleanup: null };
        const onAbort = () => {
          const index = readOnlyWaiters.indexOf(waiter);
          if (index >= 0) readOnlyWaiters.splice(index, 1);
          resolve();
        };
        waiter.cleanup = () => signal?.removeEventListener?.('abort', onAbort);
        signal?.addEventListener?.('abort', onAbort, { once: true });
        readOnlyWaiters.push(waiter);
      });
      if (signal?.aborted) return null;
    }
    readOnlyActive += 1;
    try {
      return await task();
    } finally {
      readOnlyActive -= 1;
      const next = readOnlyWaiters.shift();
      if (next) {
        next.cleanup?.();
        next.resolve();
      }
    }
  }

  function maybeExit() {
    if (!closing || active > 0 || exiting) return;
    exiting = true;
    process.exit(0);
  }

  function writeMessage(message) {
    if (exiting || !message) return;
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The client closed the pipe; stdin close will end the process.
    }
  }

  async function handleLine(line) {
    active += 1;
    try {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.length > MAX_LINE_LENGTH) {
        writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Request line is too large' }
        });
        return;
      }

      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        });
        return;
      }

      // 取消通知是客户端侧的约定：只 abort 在途请求，不回复任何响应。
      if (message?.method === CANCELLED_NOTIFICATION) {
        const requestId = message.params?.requestId;
        const controller = inFlight.get(requestId);
        if (controller) controller.abort();
        return;
      }

      const hasId = message?.id !== undefined && message?.id !== null;
      const controller = hasId ? new AbortController() : null;
      if (controller) inFlight.set(message.id, controller);
      try {
        const toolName = message?.method === 'tools/call' ? message?.params?.name : null;
        const response = await withSlot(toolName, controller?.signal, () => handler.handle(message, {
          signal: controller?.signal
        }));
        // 被取消的请求不再回包（客户端已经不再等它）。
        if (controller?.signal.aborted) return;
        writeMessage(response);
      } catch (error) {
        if (controller?.signal.aborted) return;
        writeMessage({
          jsonrpc: '2.0',
          id: message?.id ?? null,
          error: {
            code: -32603,
            message: 'Internal error',
            data: { message: String(error?.message || error) }
          }
        });
      } finally {
        if (controller && inFlight.get(message.id) === controller) inFlight.delete(message.id);
      }
    } finally {
      active -= 1;
      maybeExit();
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    void handleLine(line);
  });
  rl.on('close', () => {
    closing = true;
    // Give in-flight tool calls a short window to finish before exiting.
    // Without this, `... | node server.mjs` drops the response.
    // 宽限必须长于单次调用超时，否则排队的请求会被提前砍掉。
    const timeoutMs = Number(process.env.TOOLKIT_MAP_TIMEOUT_MS) > 0
      ? Number(process.env.TOOLKIT_MAP_TIMEOUT_MS)
      : 120_000;
    setTimeout(() => {
      exiting = true;
      abortAll();
      killActiveChildren();
      process.exit(0);
    }, Math.max(5000, timeoutMs + 5000)).unref();
    maybeExit();
  });

  process.stdin.on('error', () => {
    closing = true;
    maybeExit();
  });

  process.stdout.on('error', (error) => {
    if (error?.code === 'EPIPE') process.exit(0);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      closing = true;
      exiting = true;
      // 先杀在途 map.ps1，再退出：否则 Windows 上会留下孤儿进程树。
      abortAll();
      killActiveChildren();
      process.exit(0);
    });
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
