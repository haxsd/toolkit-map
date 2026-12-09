// Regression test against the official MCP TypeScript client SDK (v2, the
// 2026-07-28 line). Before this test existed, `versionNegotiation: auto`
// rejected our tools/list result because ttlMs and cacheScope were missing.
// Run from this directory after `npm ci`; the server itself has no dependencies.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(here, '..', '..', 'server.mjs');
const TOOL_NAMES = ['toolkit_find', 'toolkit_status', 'toolkit_doctor', 'toolkit_project_check', 'toolkit_scan', 'toolkit_update', 'toolkit_add'];

async function withClient(options, run) {
  // A throwaway map path: nothing in this test may read or write a real map.
  const scratch = mkdtempSync(path.join(tmpdir(), 'tkm-sdk-'));
  const client = new Client({ name: 'toolkit-map-sdk-compat', version: '1.0.0' }, options);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, TOOLKIT_MAP_FILE: path.join(scratch, 'map.json') },
    stderr: 'pipe'
  });
  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    await client.close().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const [label, options] of [
  ['legacy handshake (default)', {}],
  ['auto negotiation (2026-07-28)', { versionNegotiation: { mode: 'auto' } }]
]) {
  test(`SDK lists all tools over ${label}`, async () => {
    await withClient(options, async (client) => {
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map((tool) => tool.name), TOOL_NAMES);
      assert.match(client.getInstructions() ?? '', /toolkit_find/);
    });
  });

  test(`SDK reads the toolkit://map/summary resource over ${label}`, async () => {
    await withClient(options, async (client) => {
      const listed = await client.listResources();
      const summary = listed.resources.find((resource) => resource.uri === 'toolkit://map/summary');
      assert.ok(summary, 'expected toolkit://map/summary in resources/list');
      assert.equal(summary.mimeType, 'application/json');

      // The throwaway map does not exist yet: the resource still answers read-only.
      const read = await client.readResource({ uri: 'toolkit://map/summary' });
      assert.equal(read.contents.length, 1);
      const payload = JSON.parse(read.contents[0].text);
      assert.equal(payload.schemaVersion, 2);
      assert.equal(payload.redacted, true);
      assert.equal(payload.exists, false);
      assert.deepEqual(payload.tools, []);
    });
  });
  test(`SDK calls a maintenance preview over ${label}`, async () => {
    await withClient(options, async (client) => {
      // No confirm: the server answers with a planned preview and runs nothing.
      const result = await client.callTool({ name: 'toolkit_scan', arguments: {} });
      assert.equal(result.structuredContent.schemaVersion, 2);
      assert.equal(result.structuredContent.action, 'scan');
      assert.equal(result.structuredContent.executed, false);
    });
  });
}

test('auto negotiation really lands on the modern protocol', async () => {
  await withClient({ versionNegotiation: { mode: 'auto' } }, async (client) => {
    await client.listTools();
    const discover = client.getDiscoverResult?.();
    assert.ok(discover, 'expected a server/discover result under auto negotiation');
    assert.ok(discover.supportedVersions.includes('2026-07-28'));
  });
});
