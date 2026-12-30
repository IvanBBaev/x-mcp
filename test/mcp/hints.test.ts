// HINT-* — Claude Code `_meta` hints in `tools/list` (queue Q76, docs/07 §42). The listings come
// from the COMPOSED server over an in-memory pair, so the policy wiring is the real one. The
// network is the undici MockAgent with no interceptor: any request would fail loudly.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Tool } from '@modelcontextprotocol/client';

import {
  ALWAYS_LOAD_KEY,
  ALWAYS_LOAD_TOOLS,
  LARGE_RESULT_CHARS,
  LARGE_RESULT_TOOLS,
  MAX_RESULT_SIZE_CHARS_KEY,
  REQUIRES_USER_INTERACTION_KEY,
  parseRequireApproval,
  toolMeta,
} from '../../src/core/clienthints.js';
import { parseConfig } from '../../src/core/config.js';
import { POLICY_PRESETS } from '../../src/core/policy.js';
import type { Composition } from '../../src/mcp/compose.js';
import { composeServer } from '../helpers/compose.js';
import { mockHttp } from '../helpers/index.js';

const APP_ONLY = {
  X_MCP_AUTH_MODE: 'app-only',
  X_MCP_BEARER_TOKEN: 'AAAA',
  X_MCP_AVAILABILITY: 'pilot,premium-user,enterprise',
};
const FULL = { X_MCP_POLICY: 'full', X_MCP_POLICY_ALLOW: 'read:dm,write:dm' };

async function listTools(
  env: Record<string, string>,
): Promise<{ tools: Tool[]; composition: Composition; call: Client['callTool'] }> {
  const mock = mockHttp();
  const composition = composeServer(parseConfig({ ...APP_ONLY, ...env }), {
    dispatcher: mock.dispatcher,
    logSink: () => undefined,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'hints-test', version: '0.0.0' });
  const server = composition.createServer();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const { tools } = await client.listTools();
    return { tools, composition, call: client.callTool.bind(client) };
  } finally {
    mock.assertDone();
    await client.close();
    await server.close();
    await mock.close();
  }
}

function withKey(tools: readonly Tool[], key: string): string[] {
  return tools.filter((tool) => tool._meta?.[key] !== undefined).map((tool) => tool.name);
}

test('HINT-1: the parser takes all or write cells and names a bad entry', () => {
  assert.deepEqual(parseRequireApproval('write:dm , write:dm'), { cells: ['write:dm'] });
  assert.deepEqual(parseRequireApproval(' '), { error: 'X_MCP_REQUIRE_APPROVAL has no entries' });
  const bad = parseRequireApproval('write:dm,read:public');
  assert.ok('error' in bad);
  assert.match(bad.error, /entry "read:public" is not "all" or a write cell \(write:/);
});

test('HINT-2: the approval hint marks exactly the named, allowed write cells', async () => {
  const off = await listTools(FULL);
  assert.deepEqual(withKey(off.tools, REQUIRES_USER_INTERACTION_KEY), []);

  const named = await listTools({
    ...FULL,
    X_MCP_REQUIRE_APPROVAL: 'write:dm,destructive:content',
  });
  const registry = named.composition.registry;
  const expected = named.tools
    .filter((tool) => ['write:dm', 'destructive:content'].includes(registry.get(tool.name)!.policy))
    .map((tool) => tool.name);
  assert.ok(expected.includes('x_dm_send'));
  assert.ok(expected.includes('x_post_delete'));
  assert.deepEqual(withKey(named.tools, REQUIRES_USER_INTERACTION_KEY), expected);
  for (const tool of named.tools) {
    const value = tool._meta?.[REQUIRES_USER_INTERACTION_KEY];
    if (value !== undefined) assert.equal(value, true);
  }

  const all = await listTools({ ...FULL, X_MCP_REQUIRE_APPROVAL: 'all' });
  const writes = all.tools
    .filter((tool) => !all.composition.registry.get(tool.name)!.policy.startsWith('read:'))
    .map((tool) => tool.name);
  assert.ok(writes.length > 10);
  assert.deepEqual(withKey(all.tools, REQUIRES_USER_INTERACTION_KEY), writes);

  // read-only denies every write: a prompt for a call that is refused anyway is not sent.
  const readOnly = await listTools({ X_MCP_REQUIRE_APPROVAL: 'all' });
  assert.deepEqual(withKey(readOnly.tools, REQUIRES_USER_INTERACTION_KEY), []);
});

test('HINT-3: the post-page reads raise the result threshold, nothing else does', async () => {
  const { tools, composition } = await listTools(FULL);
  for (const name of LARGE_RESULT_TOOLS) {
    assert.ok(composition.registry.get(name) !== undefined, `${name} is registered`);
    assert.ok(composition.registry.get(name)!.policy.startsWith('read:'), `${name} is a read`);
  }
  assert.deepEqual(
    withKey(tools, MAX_RESULT_SIZE_CHARS_KEY).sort(),
    [...LARGE_RESULT_TOOLS].sort(),
  );
  assert.ok(LARGE_RESULT_CHARS > 50_000 && LARGE_RESULT_CHARS <= 500_000);
  for (const name of LARGE_RESULT_TOOLS) {
    const tool = tools.find((t) => t.name === name);
    assert.equal(tool?._meta?.[MAX_RESULT_SIZE_CHARS_KEY], LARGE_RESULT_CHARS);
  }
});

test('HINT-4: x_auth_status loads upfront under every preset', async () => {
  assert.deepEqual([...ALWAYS_LOAD_TOOLS], ['x_auth_status']);
  for (const preset of POLICY_PRESETS) {
    const { tools } = await listTools({ X_MCP_POLICY: preset });
    assert.deepEqual(withKey(tools, ALWAYS_LOAD_KEY), ['x_auth_status'], preset);
    assert.equal(tools.find((t) => t.name === 'x_auth_status')?._meta?.[ALWAYS_LOAD_KEY], true);
  }
});

test('HINT-5: a tool without a hint has no _meta, and the rest of each entry is unchanged', async () => {
  const plain = await listTools(FULL);
  const hinted = await listTools({ ...FULL, X_MCP_REQUIRE_APPROVAL: 'all' });
  for (const tool of plain.tools) {
    const hinted = LARGE_RESULT_TOOLS.has(tool.name) || ALWAYS_LOAD_TOOLS.has(tool.name);
    assert.equal(Object.hasOwn(tool, '_meta'), hinted, tool.name);
  }
  const strip = (tools: readonly Tool[]) => tools.map(({ _meta: _ignored, ...rest }) => rest);
  assert.deepEqual(strip(hinted.tools), strip(plain.tools));
});

test('HINT-5: a flagged tool calls as before, and its result carries no hint', async () => {
  const mock = mockHttp();
  const composition = composeServer(
    parseConfig({ ...APP_ONLY, ...FULL, X_MCP_REQUIRE_APPROVAL: 'all' }),
    { dispatcher: mock.dispatcher, logSink: () => undefined },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'hints-test', version: '0.0.0' });
  const server = composition.createServer();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    // A write in a flagged cell is refused by its schema before anything is charged.
    const refused = await client.callTool({ name: 'x_post_create', arguments: {} });
    assert.equal(refused.isError, true);
    assert.equal(composition.budget.total(), 0);
    // A flagged read runs; the hints live in tools/list only.
    const status = await client.callTool({ name: 'x_auth_status', arguments: {} });
    assert.notEqual(status.isError, true);
    assert.equal(JSON.stringify(status).includes('anthropic/'), false);
  } finally {
    mock.assertDone();
    await client.close();
    await server.close();
    await mock.close();
  }
});

test('HINT-2: toolMeta gives a denied write no approval hint', () => {
  const cells = ['write:dm'] as const;
  assert.deepEqual(toolMeta({ name: 'x_dm_send', policy: 'write:dm', denied: false }, cells), {
    [REQUIRES_USER_INTERACTION_KEY]: true,
  });
  assert.equal(toolMeta({ name: 'x_dm_send', policy: 'write:dm', denied: true }, cells), undefined);
  assert.equal(toolMeta({ name: 'x_dm_send', policy: 'write:dm', denied: false }), undefined);
});
