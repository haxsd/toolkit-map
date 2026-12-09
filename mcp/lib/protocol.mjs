import { MapRunError } from './runner.mjs';
import {
  INSTRUCTIONS,
  LEGACY_PROTOCOL_VERSIONS,
  MODERN_PROTOCOL_VERSION,
  SERVER_NAME,
  RESOURCES,
  SERVER_TITLE,
  SUMMARY_RESOURCE_URI,
  TOOLS,
  findTool
} from './tools.mjs';

// The tool list is static for a given server build and carries no per-user data,
// so any client or intermediary may cache it for an hour.
const TOOLS_LIST_CACHE = Object.freeze({ ttlMs: 3600000, cacheScope: 'public' });
// resources/read returns live local machine summary (per-client private state; never cache stale disk views).
const RESOURCE_READ_CACHE = Object.freeze({ ttlMs: 0, cacheScope: 'private' });

const MAX_TOOL_LENGTH = 64;
const MAX_PATH_LENGTH = 4096;
const MAX_VERSION_LENGTH = 128;
const MAX_NOTE_LENGTH = 4000;
const TOOL_NAME_PATTERN = /^[a-z0-9][a-z0-9._+-]*$/;
const ACTION_PATTERN = /^[a-z][a-z0-9_-]*$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const BOOLEAN_ARGUMENTS = new Set(['confirm', 'prefer', 'bundle', 'compact']);
const TOOL_ARGUMENT_TOOLS = new Set(['toolkit_find', 'toolkit_update', 'toolkit_add']);
const ACTION_BY_TOOL = {
  toolkit_find: 'find',
  toolkit_status: 'status',
  toolkit_doctor: 'doctor',
  toolkit_project_check: 'check',
  toolkit_scan: 'scan',
  toolkit_update: 'update',
  toolkit_add: 'add'
};
// Current success statuses (schemas/statuses.json kinds success). A future
// success status must not be trusted without updating consumers; failures pass
// through unchanged so a newer map.ps1 can still report why it failed.
const SUCCESS_STATUSES = new Set(['ok', 'already_available']);

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function resultResponse(id, result, modern) {
  return {
    jsonrpc: '2.0',
    id,
    result: modern ? { resultType: 'complete', ...result } : result
  };
}

function protocolVersionOf(message) {
  return message?.params?._meta?.['io.modelcontextprotocol/protocolVersion'] || null;
}

function assertSupportedModern(message) {
  const version = protocolVersionOf(message);
  if (version && version !== MODERN_PROTOCOL_VERSION) {
    throw new RpcError(-32022, 'Unsupported protocol version', {
      supported: [MODERN_PROTOCOL_VERSION],
      requested: version
    });
  }
  return Boolean(version);
}

function assertString(value, name, maxLength) {
  if (typeof value !== 'string') {
    throw new RpcError(-32602, `${name} must be a string`);
  }
  if (value.length > maxLength) {
    throw new RpcError(-32602, `${name} is too long (max ${maxLength} characters)`);
  }
  if (CONTROL_CHARACTERS.test(value)) {
    throw new RpcError(-32602, `${name} contains control characters`);
  }
  return value;
}

// 相对路径会按 server 的工作目录解析，所以 project/rulesFile/path 只接受本地绝对路径。
// UNC（\\server\share）会把请求引到网络位置并可能触发 SMB 认证，默认拒绝；
// 需要时用 TOOLKIT_MAP_ALLOW_UNC=1（或 createProtocolHandler 的 allowUnc）显式放开。
const LOCAL_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\/(?!\/))/;
const UNC_PATH = /^\\\\[^\\?.][^\\]*\\[^\\]+/;

function validateAbsolutePath(value, field, allowUnc) {
  if (UNC_PATH.test(value)) {
    if (allowUnc) return value;
    throw new RpcError(
      -32602,
      `${field} cannot be a UNC path unless TOOLKIT_MAP_ALLOW_UNC=1 is set`
    );
  }
  if (!LOCAL_ABSOLUTE_PATH.test(value)) {
    throw new RpcError(-32602, `${field} must be an absolute path`);
  }
  return value;
}

function validateArguments(tool, rawArguments, allowUnc) {
  const raw = rawArguments === undefined || rawArguments === null ? {} : rawArguments;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RpcError(-32602, 'arguments must be an object');
  }

  const properties = tool.inputSchema.properties || {};
  const allowed = new Set(Object.keys(properties));
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new RpcError(-32602, `Unknown argument for ${tool.name}: ${key}`);
  }

  const args = {};
  for (const [key, value] of Object.entries(raw)) {
    if (BOOLEAN_ARGUMENTS.has(key)) {
      if (value === undefined) continue;
      if (typeof value !== 'boolean') {
        throw new RpcError(-32602, `${key} must be a boolean`);
      }
      args[key] = value;
      continue;
    }
    if (value === undefined || value === null) continue;
    const maxLength = key === 'version'
      ? MAX_VERSION_LENGTH
      : key === 'tool'
        ? MAX_TOOL_LENGTH
        : key === 'note'
          ? MAX_NOTE_LENGTH
          : MAX_PATH_LENGTH;
    args[key] = assertString(value, key, maxLength);
  }

  if ((tool.name === 'toolkit_find' || tool.name === 'toolkit_add') && !args.tool) {
    throw new RpcError(-32602, `${tool.name} requires a tool name`);
  }
  if (tool.name === 'toolkit_add' && !args.path) {
    throw new RpcError(-32602, 'toolkit_add requires a path');
  }

  if (TOOL_ARGUMENT_TOOLS.has(tool.name) && args.tool !== undefined) {
    const name = args.tool.trim().toLowerCase();
    if (!TOOL_NAME_PATTERN.test(name)) {
      throw new RpcError(-32602, 'tool must be a command name, not a path or a name with separators');
    }
    args.tool = name;
  }

  for (const field of ['project', 'rulesFile']) {
    if ((tool.name === 'toolkit_find' || tool.name === 'toolkit_doctor' || tool.name === 'toolkit_project_check')
        && args[field] !== undefined) {
      validateAbsolutePath(args[field], field, allowUnc);
    }
  }
  if (tool.name === 'toolkit_add' && args.path !== undefined) {
    validateAbsolutePath(args.path, 'path', allowUnc);
  }

  return args;
}

function truncate(value, maxLength = 2000) {
  const text = String(value ?? '');
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

// A map result must keep the frozen envelope. Unknown failure statuses pass
// through (a newer map.ps1 may explain the failure); an unknown status paired
// with ok:true is never accepted as success.
function contractProblem(result, expectedAction) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return 'map.ps1 returned a non-object result';
  }
  if (result.schemaVersion !== 2) return 'map.ps1 result is missing schemaVersion 2';
  if (result.action !== expectedAction) {
    return `map.ps1 result action "${String(result.action)}" does not match "${expectedAction}"`;
  }
  if (typeof result.ok !== 'boolean') return 'map.ps1 result is missing a boolean ok';
  if (typeof result.status !== 'string' || !ACTION_PATTERN.test(result.status)) {
    return 'map.ps1 result has an invalid status';
  }
  if (result.ok === true && !SUCCESS_STATUSES.has(result.status)) {
    return `map.ps1 reported success with an unknown status: ${result.status}`;
  }
  return null;
}

function toolError(error, modern, action = 'unknown') {
  const isMapRunError = error?.name === 'MapRunError';
  const safeAction = typeof action === 'string' && ACTION_PATTERN.test(action) ? action : 'unknown';
  const payload = {
    schemaVersion: 2,
    action: safeAction,
    ok: false,
    status: 'operation_failed',
    errorCode: isMapRunError ? error.code || 'operation_failed' : 'operation_failed',
    message: truncate(error?.message || error, 4000)
  };

  if (isMapRunError && error.details) {
    payload.diagnostics = {
      exitCode: error.details.exitCode ?? null,
      stderr: truncate(error.details.stderr, 4000)
    };
    if (error.code === 'unsupported_platform') {
      payload.hint = '完整地图目前只支持 Windows；请使用 Windows PowerShell 5.1 或 PowerShell 7。';
    } else if (error.code === 'map_script_missing') {
      payload.hint = '找不到 scripts/map.ps1；请从仓库根目录启动，或设置 TOOLKIT_MAP_SCRIPT。';
    }
  }

  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
    ...(modern ? { resultType: 'complete' } : {})
  };
}

export function createProtocolHandler({
  runMap,
  serverInfo = {},
  defaultProject = process.env.TOOLKIT_MAP_PROJECT || process.env.CLAUDE_PROJECT_DIR || process.cwd(),
  allowUnc = process.env.TOOLKIT_MAP_ALLOW_UNC === '1',
  // 可选：由 server.mjs 注入 core 的只读摘要实现（零 spawn）。缺省时回退 status。
  readSummary = null
} = {}) {
  if (typeof runMap !== 'function') throw new TypeError('runMap is required');

  const info = {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: '0.0.0',
    ...serverInfo
  };

  function legacyServerInfo() {
    return { name: info.name, title: info.title, version: info.version };
  }

  function modernServerInfo() {
    return { name: info.name, version: info.version };
  }

  function projectFrom(args) {
    const project = args.project || defaultProject;
    return project ? String(project) : process.cwd();
  }

  function describeMaintenance(action, args) {
    const parts = ['map.ps1', action];
    if (args.tool) parts.push(args.tool);
    if (action === 'add') {
      parts.push('-Path', JSON.stringify(args.path));
      if (args.version) parts.push('-Version', JSON.stringify(args.version));
      if (args.note) parts.push('-Note', JSON.stringify(args.note));
      if (args.prefer === true) parts.push('-Prefer');
    }
    return parts.join(' ');
  }

  // Show which map file the confirmed action will write, using the same
  // environment map.ps1 inherits. No path resolution: map.ps1 stays the single
  // authority, and an unresolved value is reported as such instead of guessed.
  function describeMapTarget() {
    const mapFile = String(process.env.TOOLKIT_MAP_FILE || '');
    if (mapFile) return `map: -MapFile ${JSON.stringify(mapFile)}`;
    const mapValue = String(process.env.TOOLKIT_MAP || '');
    if (mapValue) return `map: TOOLKIT_MAP=${JSON.stringify(mapValue)} (resolved by map.ps1)`;
    const home = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
    if (home) {
      const separator = process.platform === 'win32' ? '\\' : '/';
      return `map: ${String(home).replace(/[\\/]+$/, '')}${separator}.toolkit${separator}map.json`;
    }
    return 'map: unresolved; set TOOLKIT_MAP_FILE to an absolute path';
  }

  // confirm 不是 true 时只描述将要执行的动作，不启动 map.ps1。
  function maintenancePreview(action, args) {
    const result = {
      schemaVersion: 2,
      action,
      ok: true,
      status: 'planned',
      executed: false,
      confirmRequired: true,
      preview: `${describeMaintenance(action, args)}; ${describeMapTarget()}`,
      hint: 'No map action was run. Call again with confirm:true to execute; version probing may run programs found on this machine, so get explicit human authorization first.'
    };
    for (const key of ['tool', 'path', 'note', 'version']) if (args[key]) result[key] = args[key];
    if (action === 'add') result.prefer = args.prefer === true;
    return result;
  }

  async function invokeTool(name, args, context) {
    // 取消信号只在调用方提供时下传；undefined 时保持原来的两参调用形式，
    // 免得测试里那些只实现 (action, options) 的 runMap 替身收到多余参数。
    const signal = context?.signal;
    const run = (action, options) => (signal ? runMap(action, options, { signal }) : runMap(action, options));
    if (name === 'toolkit_find') {
      const options = {
        tool: args.tool,
        project: projectFrom(args),
        version: args.version || ''
      };
      // 只在显式 true 时带上，保持既有 mock 断言的 deepEqual 兼容。
      if (args.compact === true) options.compact = true;
      return run('find', options);
    }
    if (name === 'toolkit_status') {
      return run('status', {});
    }
    if (name === 'toolkit_doctor') {
      const options = {
        project: projectFrom(args),
        rulesFile: args.rulesFile || ''
      };
      // 只在显式 true 时带上，保持既有 mock 断言的 deepEqual 兼容。
      if (args.bundle === true) options.bundle = true;
      return run('doctor', options);
    }
    if (name === 'toolkit_project_check') {
      const options = { project: projectFrom(args) };
      // 只在显式 true 时带上，保持既有 mock 断言的 deepEqual 兼容。
      if (args.compact === true) options.compact = true;
      return run('check', options);
    }
    if (name === 'toolkit_scan') {
      if (args.confirm !== true) return maintenancePreview('scan', args);
      return run('scan', {});
    }
    if (name === 'toolkit_update') {
      if (args.confirm !== true) return maintenancePreview('update', args);
      return run('update', { tool: args.tool || '' });
    }
    if (name === 'toolkit_add') {
      if (args.confirm !== true) return maintenancePreview('add', args);
      return run('add', {
        tool: args.tool,
        path: args.path,
        note: args.note || '',
        version: args.version || '',
        prefer: args.prefer === true
      });
    }
    throw new RpcError(-32602, `Unknown tool: ${name}`);
  }

  async function handle(message, context) {
    if (Array.isArray(message)) {
      return errorResponse(null, -32600, 'Batch requests are not supported by MCP');
    }
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return errorResponse(message?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request');
    }

    const { id, method, params } = message;
    if (typeof method !== 'string') {
      return errorResponse(id ?? null, -32600, 'Request method must be a string');
    }

    if (method.startsWith('notifications/')) {
      // The legacy handshake ends with notifications/initialized. Other
      // notifications (cancellation, progress) need no reply.
      return null;
    }

    if (id === undefined) return null;

    try {
      switch (method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          if (typeof requested !== 'string' || !requested) {
            throw new RpcError(-32602, 'initialize requires protocolVersion');
          }
          const version = LEGACY_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LEGACY_PROTOCOL_VERSIONS[0];
          return resultResponse(id, {
            protocolVersion: version,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false }
            },
            serverInfo: legacyServerInfo(),
            instructions: INSTRUCTIONS
          }, false);
        }

        case 'server/discover': {
          assertSupportedModern(message);
          return resultResponse(id, {
            supportedVersions: [MODERN_PROTOCOL_VERSION],
            capabilities: { tools: {}, resources: {} },
            _meta: { 'io.modelcontextprotocol/serverInfo': modernServerInfo() },
            instructions: INSTRUCTIONS,
            ...TOOLS_LIST_CACHE
          }, true);
        }

        case 'ping': {
          const modern = assertSupportedModern(message);
          return resultResponse(id, {}, modern);
        }

        case 'tools/list': {
          const modern = assertSupportedModern(message);
          const tools = params?.cursor ? [] : TOOLS;
          // 2026-07-28 makes tools/list a CacheableResult: ttlMs and cacheScope are
          // required there. Legacy (initialize-era) responses stay unchanged.
          return resultResponse(id, modern ? { tools, ...TOOLS_LIST_CACHE } : { tools }, modern);
        }

        case 'resources/list': {
          const modern = assertSupportedModern(message);
          const resources = params?.cursor ? [] : RESOURCES;
          return resultResponse(id, modern ? { resources, ...TOOLS_LIST_CACHE } : { resources }, modern);
        }

        case 'resources/read': {
          const modern = assertSupportedModern(message);
          const uri = params?.uri;
          if (typeof uri !== 'string' || !uri.trim()) {
            throw new RpcError(-32602, 'resources/read requires a uri');
          }
          if (uri !== SUMMARY_RESOURCE_URI) {
            throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
          }
          let summary;
          if (typeof readSummary === 'function') {
            summary = await readSummary(context);
          } else {
            // 没有 core 实现时退回 status：仍然只读、不启动探测，只是少了逐工具明细。
            const status = await runMap('status', {});
            summary = { schemaVersion: 2, redacted: true, exists: Boolean(status?.exists), status };
          }
          const payload = {
            contents: [{
              uri: SUMMARY_RESOURCE_URI,
              mimeType: 'application/json',
              text: JSON.stringify(summary, null, 2)
            }]
          };
          return resultResponse(id, modern ? { ...payload, ...RESOURCE_READ_CACHE } : payload, modern);
        }

        case 'tools/call': {          const modern = assertSupportedModern(message);
          const name = params?.name;
          if (typeof name !== 'string' || !name) {
            throw new RpcError(-32602, 'tools/call requires a tool name');
          }
          const tool = findTool(name);
          if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
          const args = validateArguments(tool, params?.arguments, allowUnc);
          const action = ACTION_BY_TOOL[name];

          let result;
          try {
            result = await invokeTool(name, args, context);
          } catch (error) {
            if (error instanceof RpcError) throw error;
            return resultResponse(id, toolError(error, modern, action), false);
          }

          if (!result || typeof result !== 'object' || Array.isArray(result)) {
            return resultResponse(id, toolError(new Error('map.ps1 returned a non-object result'), modern, action), false);
          }
          // Previews are produced here, not by map.ps1, and use status planned.
          const problem = result.executed === false ? null : contractProblem(result, action);
          if (problem) {
            return resultResponse(id, toolError(new MapRunError('invalid_output', problem), modern, action), false);
          }

          return resultResponse(id, {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
            isError: result.ok !== true
          }, modern);
        }

        default:
          throw new RpcError(-32601, `Method not found: ${method}`);
      }
    } catch (error) {
      if (error instanceof RpcError) {
        return errorResponse(id, error.code, error.message, error.data);
      }
      return errorResponse(id, -32603, 'Internal error', {
        message: truncate(error?.message || error, 2000)
      });
    }
  }

  return { handle };
}
