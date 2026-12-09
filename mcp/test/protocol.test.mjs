import assert from 'node:assert/strict';
import test from 'node:test';

import { createProtocolHandler } from '../lib/protocol.mjs';
import { MapRunError } from '../lib/runner.mjs';

const SERVER_INFO = { name: 'toolkit-map', title: 'toolkit-map', version: '0.4.0' };

function createHarness(result = {
  schemaVersion: 2,
  action: 'find',
  ok: true,
  status: 'ok',
  path: 'C:\\tools\\node.exe'
}, options = {}) {
  const calls = [];
  const handler = createProtocolHandler({
    serverInfo: SERVER_INFO,
    defaultProject: 'D:\\default-project',
    runMap: async (action, args) => {
      calls.push({ action, options: args });
      return typeof result === 'function' ? result(action, args) : result;
    },
    ...options
  });
  return { handler, calls };
}

function legacyRequest(id, method, params = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

function modernRequest(id, method, params = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
    }
  };
}

test('initialize negotiates a supported legacy version', async () => {
  const { handler } = createHarness();
  const response = await handler.handle(legacyRequest(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' }
  }));

  assert.equal(response.result.protocolVersion, '2025-06-18');
  assert.deepEqual(response.result.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false }
  });
  assert.equal(response.result.serverInfo.name, 'toolkit-map');
  assert.equal(response.result.resultType, undefined);
  assert.match(response.result.instructions, /toolkit_find/);
});

test('initialize falls back to the latest supported legacy version', async () => {
  const { handler } = createHarness();
  const response = await handler.handle(legacyRequest(1, 'initialize', {
    protocolVersion: '1900-01-01'
  }));
  assert.equal(response.result.protocolVersion, '2025-11-25');
});

test('server/discover advertises the modern protocol', async () => {
  const { handler } = createHarness();
  const response = await handler.handle(modernRequest('discover-1', 'server/discover'));

  assert.equal(response.result.resultType, 'complete');
  assert.deepEqual(response.result.supportedVersions, ['2026-07-28']);
  assert.equal(response.result._meta['io.modelcontextprotocol/serverInfo'].name, 'toolkit-map');
  assert.equal(response.result._meta['io.modelcontextprotocol/serverInfo'].version, '0.4.0');
});

test('unsupported modern protocol versions return -32022', async () => {
  const { handler } = createHarness();
  const response = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2027-01-01' } }
  });

  assert.equal(response.error.code, -32022);
  assert.deepEqual(response.error.data.supported, ['2026-07-28']);
  assert.equal(response.error.data.requested, '2027-01-01');
});

test('tools/list keeps the read-only tools and adds maintenance tools in both eras', async () => {
  const { handler } = createHarness();
  const legacy = await handler.handle(legacyRequest(1, 'tools/list'));
  const modern = await handler.handle(modernRequest(2, 'tools/list'));

  assert.deepEqual(legacy.result.tools.map((tool) => tool.name), [
    'toolkit_find',
    'toolkit_status',
    'toolkit_doctor',
    'toolkit_project_check',
    'toolkit_scan',
    'toolkit_update',
    'toolkit_add'
  ]);
  for (const tool of legacy.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    const maintenance = ['toolkit_scan', 'toolkit_update', 'toolkit_add'].includes(tool.name);
    assert.equal(tool.annotations.readOnlyHint, !maintenance);
    if (maintenance) {
      // These actions may launch arbitrary programs while probing versions.
      assert.equal(tool.annotations.openWorldHint, true);
      // scan/update can drop auto-discovered records; do not claim otherwise.
      assert.notEqual(tool.annotations.destructiveHint, false);
    } else {
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.openWorldHint, false);
    }
  }
  assert.equal(legacy.result.resultType, undefined);
  assert.equal(modern.result.resultType, 'complete');
});

test('modern tools/list is a CacheableResult; legacy tools/list stays unchanged', async () => {
  const { handler } = createHarness();
  const legacy = await handler.handle(legacyRequest(1, 'tools/list'));
  const modern = await handler.handle(modernRequest(2, 'tools/list'));
  const modernPage = await handler.handle(modernRequest(3, 'tools/list', { cursor: 'next' }));

  // 2026-07-28 requires ttlMs and cacheScope on tools/list; the official v2
  // client SDK rejects the result without them.
  for (const result of [modern.result, modernPage.result]) {
    assert.equal(typeof result.ttlMs, 'number');
    assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs > 0);
    assert.ok(['public', 'private'].includes(result.cacheScope));
  }
  assert.deepEqual(modernPage.result.tools, []);
  assert.equal(legacy.result.ttlMs, undefined);
  assert.equal(legacy.result.cacheScope, undefined);
  assert.deepEqual(Object.keys(legacy.result), ['tools']);
});

test('toolkit_find forwards explicit project and version', async () => {
  const { handler, calls } = createHarness({
    schemaVersion: 2,
    action: 'find',
    ok: true,
    status: 'ok',
    path: 'C:\\tools\\node22\\node.exe',
    version: '22.23.2',
    verification: 'verified'
  });

  const response = await handler.handle(legacyRequest(3, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'Node', project: 'D:\\work\\app', version: '>=18' }
  }));

  assert.deepEqual(calls, [{
    action: 'find',
    options: { tool: 'node', project: 'D:\\work\\app', version: '>=18' }
  }]);
  assert.equal(response.result.isError, false);
  assert.equal(response.result.structuredContent.path, 'C:\\tools\\node22\\node.exe');
  assert.equal(JSON.parse(response.result.content[0].text).version, '22.23.2');
});

test('toolkit_find falls back to the default project', async () => {
  const { handler, calls } = createHarness();
  await handler.handle(legacyRequest(4, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'git' }
  }));

  assert.equal(calls[0].options.project, 'D:\\default-project');
  assert.equal(calls[0].options.version, '');
});

test('a map result with ok:false becomes a tool execution error', async () => {
  const { handler } = createHarness({
    schemaVersion: 2,
    action: 'find',
    ok: false,
    status: 'version_mismatch',
    tool: 'node',
    path: '',
    hint: '不会降级'
  });

  const response = await handler.handle(legacyRequest(5, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node' }
  }));

  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent.status, 'version_mismatch');
  assert.equal(response.result.structuredContent.path, '');
});

test('runner failures become actionable tool execution errors', async () => {
  const { handler } = createHarness(() => {
    throw new MapRunError('timeout', 'map.ps1 did not finish', {
      exitCode: null,
      stderr: 'timed out'
    });
  });

  const response = await handler.handle(modernRequest(6, 'tools/call', {
    name: 'toolkit_status',
    arguments: {}
  }));

  assert.equal(response.result.resultType, 'complete');
  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent.errorCode, 'timeout');
  assert.match(response.result.structuredContent.diagnostics.stderr, /timed out/);
});

test('unknown tools and invalid arguments are protocol errors', async () => {
  const { handler, calls } = createHarness();

  const unknown = await handler.handle(legacyRequest(7, 'tools/call', {
    name: 'toolkit_install',
    arguments: {}
  }));
  assert.equal(unknown.error.code, -32602);

  const missing = await handler.handle(legacyRequest(8, 'tools/call', {
    name: 'toolkit_find',
    arguments: {}
  }));
  assert.equal(missing.error.code, -32602);

  const pathLike = await handler.handle(legacyRequest(9, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'C:\\nodejs\\node.exe' }
  }));
  assert.equal(pathLike.error.code, -32602);

  const extra = await handler.handle(legacyRequest(10, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node', allowUnverified: true }
  }));
  assert.equal(extra.error.code, -32602);

  assert.equal(calls.length, 0);
});

test('project and rulesFile must be absolute paths', async () => {
  const { handler, calls } = createHarness();

  const cases = [
    { name: 'toolkit_find', arguments: { tool: 'node', project: '' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: 'work\\app' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: 'work/app' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: 'C:work' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: 'C:' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: '\\rooted' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: '\\\\?\\C:\\work' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: '\\\\.\\pipe\\work' }, field: 'project' },
    { name: 'toolkit_find', arguments: { tool: 'node', project: '\\\\' }, field: 'project' },
    { name: 'toolkit_doctor', arguments: { project: 'C:\\work', rulesFile: '' }, field: 'rulesFile' },
    { name: 'toolkit_doctor', arguments: { rulesFile: 'AGENTS.md' }, field: 'rulesFile' },
    { name: 'toolkit_doctor', arguments: { rulesFile: 'C:AGENTS.md' }, field: 'rulesFile' },
    { name: 'toolkit_doctor', arguments: { rulesFile: '\\\\?\\C:\\AGENTS.md' }, field: 'rulesFile' }
  ];

  for (const item of cases) {
    const response = await handler.handle(legacyRequest(1, 'tools/call', item));
    assert.equal(response.error?.code, -32602, `${item.name} ${item.field}: ${JSON.stringify(item.arguments)}`);
    assert.match(response.error.message, new RegExp(`${item.field} must be an absolute path`));
  }

  assert.equal(calls.length, 0);
});

// UNC 默认拒绝（可能触发网络位置/SMB 认证），需要 TOOLKIT_MAP_ALLOW_UNC=1。
test('absolute project paths in Windows and POSIX form are forwarded', async () => {
  const { handler, calls } = createHarness();
  const projects = ['C:\\work\\app', '/home/user/app'];

  for (const project of projects) {
    const response = await handler.handle(legacyRequest(1, 'tools/call', {
      name: 'toolkit_find',
      arguments: { tool: 'node', project }
    }));
    assert.equal(response.error, undefined, project);
  }

  const doctor = await handler.handle(legacyRequest(2, 'tools/call', {
    name: 'toolkit_doctor',
    arguments: { project: '/home/user/app', rulesFile: '/home/user/AGENTS.md' }
  }));
  assert.equal(doctor.error, undefined);

  assert.deepEqual(calls.map((call) => call.options.project), [...projects, '/home/user/app']);
  assert.equal(calls[calls.length - 1].options.rulesFile, '/home/user/AGENTS.md');
});

// UNC 默认拒绝（可能触发网络位置/SMB 认证）；显式 allowUnc:true 才放行。
test('UNC project and rulesFile are rejected unless allowUnc is set', async () => {
  const strict = createHarness();
  const uncProject = await strict.handler.handle(legacyRequest(1, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node', project: '\\\\server\\share\\app' }
  }));
  assert.equal(uncProject.error.code, -32602);
  assert.match(uncProject.error.message, /UNC/);

  const uncRules = await strict.handler.handle(legacyRequest(2, 'tools/call', {
    name: 'toolkit_doctor',
    arguments: { project: 'C:\\work\\app', rulesFile: '\\\\server\\share\\AGENTS.md' }
  }));
  assert.equal(uncRules.error.code, -32602);
  assert.equal(strict.calls.length, 0, '被拒的请求不应启动 map.ps1');

  const relaxed = createHarness(undefined, { allowUnc: true });
  const allowed = await relaxed.handler.handle(legacyRequest(3, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node', project: '\\\\server\\share\\app' }
  }));
  assert.equal(allowed.error, undefined);
  assert.equal(relaxed.calls[0].options.project, '\\\\server\\share\\app');
});

test('toolkit_add path must be a local absolute path', async () => {
  const { handler, calls } = createHarness();

  for (const bad of ['bin\\node.exe', '\\\\server\\share\\node.exe', 'relative/node']) {
    const response = await handler.handle(legacyRequest(1, 'tools/call', {
      name: 'toolkit_add',
      arguments: { tool: 'node', path: bad, confirm: true }
    }));
    assert.equal(response.error.code, -32602, bad);
  }
  assert.equal(calls.length, 0);

  const ok = await handler.handle(legacyRequest(2, 'tools/call', {
    name: 'toolkit_add',
    arguments: { tool: 'node', path: 'C:\\tools\\node.exe', confirm: true }
  }));
  assert.equal(ok.error, undefined);
  assert.equal(calls[0].action, 'add');
  assert.equal(calls[0].options.path, 'C:\\tools\\node.exe');
});

test('tools/call forwards the request abort signal to runMap', async () => {
  const seen = [];
  const handler = createProtocolHandler({
    serverInfo: SERVER_INFO,
    defaultProject: 'D:\\default-project',
    runMap: async (action, options, config) => {
      seen.push({ action, options, config });
      return {
        schemaVersion: 2,
        action: 'status',
        ok: true,
        status: 'ok'
      };
    }
  });

  const controller = new AbortController();
  const response = await handler.handle(legacyRequest(1, 'tools/call', {
    name: 'toolkit_status',
    arguments: {}
  }), { signal: controller.signal });

  assert.equal(response.error, undefined);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].config.signal, controller.signal);
});

test('toolkit_doctor falls back to the default project when project is omitted', async () => {
  const { handler, calls } = createHarness();

  await handler.handle(legacyRequest(1, 'tools/call', {
    name: 'toolkit_doctor',
    arguments: {}
  }));

  assert.equal(calls[0].options.project, 'D:\\default-project');
  assert.equal(calls[0].options.rulesFile, '');
});

test('toolkit_project_check forwards project and compact only when explicitly true', async () => {
  const { handler, calls } = createHarness({
    schemaVersion: 2,
    action: 'check',
    ok: true,
    status: 'ok',
    summary: { total: 0, ok: 0, failed: 0, mismatch: 0, missing: 0, unsupported: 0 },
    items: []
  });

  // 省略 project：回退到默认项目，且不凭空塞 compact 键（保持 deepEqual 兼容）。
  const plain = await handler.handle(legacyRequest(1, 'tools/call', {
    name: 'toolkit_project_check',
    arguments: {}
  }));
  assert.equal(plain.error, undefined);
  assert.equal(calls[0].action, 'check');
  assert.deepEqual(calls[0].options, { project: 'D:\\default-project' });

  const compact = await handler.handle(legacyRequest(2, 'tools/call', {
    name: 'toolkit_project_check',
    arguments: { project: 'C:\\work\\app', compact: true }
  }));
  assert.equal(compact.error, undefined);
  assert.deepEqual(calls[1].options, { project: 'C:\\work\\app', compact: true });

  // compact:false 同样不下发：约定是"只在显式 true 时携带"。
  await handler.handle(legacyRequest(3, 'tools/call', {
    name: 'toolkit_project_check',
    arguments: { project: 'C:\\work\\app', compact: false }
  }));
  assert.deepEqual(calls[2].options, { project: 'C:\\work\\app' });

  const notBoolean = await handler.handle(legacyRequest(4, 'tools/call', {
    name: 'toolkit_project_check',
    arguments: { compact: 'yes' }
  }));
  assert.equal(notBoolean.error.code, -32602);
  assert.equal(calls.length, 3, '被拒的请求不应启动 map 动作');
});

test('toolkit_project_check requires a local absolute project path', async () => {
  const { handler, calls } = createHarness();
  for (const bad of ['work\\app', 'app', '\\\\server\\share\\app', 'C:app']) {
    const response = await handler.handle(legacyRequest(1, 'tools/call', {
      name: 'toolkit_project_check',
      arguments: { project: bad }
    }));
    assert.equal(response.error?.code, -32602, bad);
  }
  assert.equal(calls.length, 0);

  const ok = await handler.handle(legacyRequest(2, 'tools/call', {
    name: 'toolkit_project_check',
    arguments: { project: 'C:\\work\\app' }
  }));
  assert.equal(ok.error, undefined);
  assert.equal(calls[0].action, 'check');
});

test('unknown methods return -32601 and notifications get no response', async () => {
  const { handler } = createHarness();

  const unknown = await handler.handle(legacyRequest(11, 'prompts/list'));
  assert.equal(unknown.error.code, -32601);

  const notification = await handler.handle({
    jsonrpc: '2.0',
    method: 'notifications/initialized'
  });
  assert.equal(notification, null);
});

test('ping works in both eras', async () => {
  const { handler } = createHarness();
  const legacy = await handler.handle(legacyRequest(12, 'ping'));
  const modern = await handler.handle(modernRequest(13, 'ping'));

  assert.deepEqual(legacy.result, {});
  assert.equal(modern.result.resultType, 'complete');
});

test('invalid envelopes are rejected', async () => {
  const { handler } = createHarness();

  const batch = await handler.handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.equal(batch.error.code, -32600);

  const wrongVersion = await handler.handle({ jsonrpc: '1.0', id: 2, method: 'ping' });
  assert.equal(wrongVersion.error.code, -32600);

  const noMethod = await handler.handle({ jsonrpc: '2.0', id: 3 });
  assert.equal(noMethod.error.code, -32600);
});
// ---------- resources ----------

const SUMMARY_URI = 'toolkit://map/summary';

test('resources/list exposes the redacted summary resource in both eras', async () => {
  const { handler } = createHarness();
  const legacy = await handler.handle(legacyRequest(20, 'resources/list'));
  const modern = await handler.handle(modernRequest(21, 'resources/list'));
  const page = await handler.handle(modernRequest(22, 'resources/list', { cursor: 'next' }));

  assert.equal(legacy.result.resultType, undefined);
  assert.deepEqual(Object.keys(legacy.result), ['resources']);
  assert.equal(legacy.result.resources.length, 1);
  assert.equal(legacy.result.resources[0].uri, SUMMARY_URI);
  assert.equal(legacy.result.resources[0].mimeType, 'application/json');

  assert.equal(modern.result.resultType, 'complete');
  assert.equal(modern.result.ttlMs, 3600000);
  assert.equal(modern.result.cacheScope, 'public');
  assert.deepEqual(modern.result.resources, legacy.result.resources);

  // 单页结果：带 cursor 的续页为空，而不是重复整页。
  assert.deepEqual(page.result.resources, []);
});

test('resources/read returns the summary contents', async () => {
  const { handler, calls } = createHarness();
  const response = await handler.handle(legacyRequest(23, 'resources/read', { uri: SUMMARY_URI }));

  assert.equal(response.error, undefined);
  assert.equal(response.result.ttlMs, undefined);
  assert.equal(response.result.cacheScope, undefined);
  assert.equal(response.result.contents.length, 1);
  const [content] = response.result.contents;
  assert.equal(content.uri, SUMMARY_URI);
  assert.equal(content.mimeType, 'application/json');
  const summary = JSON.parse(content.text);
  assert.equal(summary.schemaVersion, 2);
  assert.equal(summary.redacted, true);
  // 没有注入 readSummary 时退回 status，仍然不探测、不写文件。
  assert.deepEqual(calls, [{ action: 'status', options: {} }]);
});

test('resources/read validates uri and rejects unknown resources', async () => {
  const { handler } = createHarness();

  const missing = await handler.handle(legacyRequest(24, 'resources/read', {}));
  assert.equal(missing.error.code, -32602);

  const blank = await handler.handle(legacyRequest(25, 'resources/read', { uri: '   ' }));
  assert.equal(blank.error.code, -32602);

  const unknown = await handler.handle(legacyRequest(26, 'resources/read', { uri: 'toolkit://map/other' }));
  assert.equal(unknown.error.code, -32002);
  assert.deepEqual(unknown.error.data, { uri: 'toolkit://map/other' });
});

test('resources/read prefers the injected summary reader', async () => {
  const seen = [];
  const { handler, calls } = createHarness(undefined, {
    readSummary: async (context) => {
      seen.push(context);
      return { schemaVersion: 2, redacted: true, exists: true, toolCount: 0, tools: [] };
    }
  });
  const response = await handler.handle(modernRequest(27, 'resources/read', { uri: SUMMARY_URI }));

  assert.equal(response.result.resultType, 'complete');
  assert.equal(response.result.ttlMs, 0);
  assert.equal(response.result.cacheScope, 'private');
  const summary = JSON.parse(response.result.contents[0].text);
  assert.equal(summary.exists, true);
  assert.equal(seen.length, 1);
  // 注入的实现完全接管，不再走 runMap。
  assert.deepEqual(calls, []);
});

test('toolkit_find forwards compact only when explicitly true and rejects non-booleans', async () => {
  const { handler, calls } = createHarness();
  await handler.handle(legacyRequest(28, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node' }
  }));
  await handler.handle(legacyRequest(29, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node', compact: true }
  }));
  const invalid = await handler.handle(legacyRequest(30, 'tools/call', {
    name: 'toolkit_find',
    arguments: { tool: 'node', compact: 'yes' }
  }));

  assert.deepEqual(calls[0], { action: 'find', options: { tool: 'node', project: 'D:\\default-project', version: '' } });
  assert.deepEqual(calls[1], { action: 'find', options: { tool: 'node', project: 'D:\\default-project', version: '', compact: true } });
  assert.equal(invalid.error.code, -32602);
});