// The DM recipient allowlist (`X_MCP_DM_ALLOW`) through the real composition and a real SDK
// client (docs/07 DMALLOW-*), with the shipped guard list. The network is the undici MockAgent:
// a request without an interceptor fails loudly, so "zero requests" is enforced.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import { composeServer } from '../../src/mcp/compose.js';
import { loadFixture, mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';

const TEXT = 'do-not-repeat-me';

async function harness(allow?: string) {
  const mock = mockHttp();
  const audit: AuditEvent[] = [];
  const writes: WriteCountEntry[] = [];
  const lines: string[] = [];
  const effects = { asked: 0 };
  const composition = composeServer(
    parseConfig(
      userContextEnv({
        X_MCP_POLICY: 'full',
        X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
        X_MCP_AUDIT_FILE: '/unused/audit.jsonl',
        X_MCP_WRITE_LIMITS: 'write:dm=100/h',
        X_MCP_CONFIRM_WRITES: 'write:dm',
        ...(allow === undefined ? {} : { X_MCP_DM_ALLOW: allow }),
      }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: userTokenStore(),
      auditSink: { record: (event) => audit.push(event) },
      writeCounterStore: {
        readNew: () => ({ reset: false, entries: [] }),
        append: (entry) => {
          writes.push(entry);
        },
      },
      logSink: (line) => lines.push(line),
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'dmallow-test', version: '0.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler('elicitation/create', () => {
    effects.asked += 1;
    return { action: 'accept' as const, content: {} };
  });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  return {
    client,
    composition,
    mock,
    audit,
    lines,
    effects,
    writes,
    call: async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
      await client.callTool({ name, arguments: args }),
    interceptSend: () => {
      mock.pool
        .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
        .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
    },
    close: async () => {
      mock.assertDone();
      await client.close();
      await mock.close();
    },
  };
}

function errorOf(result: CallToolResult): { kind: string; message: string; check?: string } {
  assert.equal(result.isError, true, JSON.stringify(result.content));
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return (JSON.parse(block.text) as { error: ReturnType<typeof errorOf> }).error;
}

test('DMALLOW-7: a refused DM sends, charges, counts and asks nothing, dry run included', async () => {
  const h = await harness('777,@friend');
  const targets = [
    { participant: '778' },
    { participant: '@stranger' },
    { conversation_id: '42-777' },
    { conversation_id: '777' },
  ];
  for (const target of targets) {
    for (const dry_run of [false, true]) {
      const error = errorOf(await h.call('x_dm_send', { ...target, text: TEXT, dry_run }));
      assert.equal(error.kind, 'policy');
      assert.equal(error.check, 'dm-allow');
      assert.match(error.message, /list of allowed DM recipients/);
      assert.ok(!error.message.includes('X_MCP_'), 'no unlock hint on a DM cell');
      assert.ok(!error.message.includes(TEXT) && !error.message.includes('friend'));
    }
  }
  assert.equal(h.composition.budget.total(), 0, 'nothing charged');
  assert.deepEqual(h.writes, [], 'no write-rate slot taken');
  assert.equal(h.effects.asked, 0, 'nobody asked');
  assert.ok(!h.lines.some((line) => line.includes('"path"')), 'no request line');
  assert.equal(h.audit.length, targets.length * 2);
  assert.ok(h.audit.every((e) => e.outcome === 'refused' && e.check === 'dm-allow'));
  assert.ok(!JSON.stringify([h.audit, h.lines]).includes(TEXT));
  await h.close();
});

test('DMALLOW-7: a listed recipient is asked about and sent to as before', async () => {
  const h = await harness('777');
  h.interceptSend();
  const sent = await h.call('x_dm_send', { participant: '777', text: TEXT });
  assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
  assert.equal(h.effects.asked, 1);
  assert.equal(h.writes.length, 1);
  await h.close();
});

test('DMALLOW-3: a handle resolved earlier in the process is sent to its listed id', async () => {
  const h = await harness('777');
  h.composition.resolver.cache.set({ id: '777', handle: 'Friend' });
  h.interceptSend();
  const sent = await h.call('x_dm_send', { participant: '@friend', text: TEXT });
  assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
  await h.close();
});

test('DMALLOW-8: unset, nothing changes; set, DM reads and tools/list do not either', async () => {
  const off = await harness();
  const on = await harness('42');
  assert.equal(
    JSON.stringify((await off.client.listTools()).tools),
    JSON.stringify((await on.client.listTools()).tools),
  );
  off.interceptSend();
  const sent = await off.call('x_dm_send', { participant: '777', text: TEXT });
  assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
  assert.ok(!('check' in (off.audit[0] ?? {})));

  on.mock.pool
    .intercept({ path: (path) => path.startsWith('/2/dm_conversations/with/777/dm_events') })
    .reply(200, { data: [], meta: { result_count: 0 } });
  const read = await on.call('x_dm_participant_events_list', { participant: '777' });
  assert.notEqual(read.isError, true, JSON.stringify(read.content));
  await off.close();
  await on.close();
});
