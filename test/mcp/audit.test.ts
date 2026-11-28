// Q16 — the write audit, end to end through the REAL composition (docs/07 §22): no sink is
// built unless the operator configured one (AUDIT-1), every write call ends in exactly one
// event whatever the outcome (AUDIT-2/4/5), the event carries ids and enums but never the
// text that was sent (AUDIT-3), and a read records nothing. The sink is the in-memory
// `overrides.auditSink` seam; the network is the undici MockAgent.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { formatAuditLine } from '../../src/api/auditlog.js';
import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import { composeServer } from '../../src/mcp/compose.js';
import { loadFixture, mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

interface ErrorFixture {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

interface Harness {
  readonly client: Client;
  readonly mock: MockHttp;
  readonly events: AuditEvent[];
  close(): Promise<void>;
}

async function harness(env: Record<string, string>): Promise<Harness> {
  const mock = mockHttp();
  const events: AuditEvent[] = [];
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...env }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: userTokenStore(),
      auditSink: { record: (event) => events.push(event) },
      warn: () => undefined,
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'audit-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), composition.server.connect(serverTransport)]);
  await client.listTools();
  return {
    client,
    mock,
    events,
    close: async () => {
      mock.assertDone();
      await client.close();
      await mock.close();
    },
  };
}

const AUDIT_ON = { X_MCP_AUDIT_FILE: '/unused/audit.jsonl' };

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function text(result: CallToolResult): string {
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return block.text;
}

function interceptDm(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hello"}',
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
}

test('AUDIT-1: without X_MCP_AUDIT_FILE no event is recorded, even for a write', async () => {
  const h = await harness({});
  interceptDm(h.mock);
  const result = await call(h.client, 'x_dm_send', { participant: '777', text: 'hello' });
  assert.notEqual(result.isError, true, text(result));
  assert.deepEqual(h.events, []);
  await h.close();
});

test('AUDIT-2: a successful send records one ok event with its target, result ids and cost', async () => {
  const h = await harness(AUDIT_ON);
  interceptDm(h.mock);
  const result = await call(h.client, 'x_dm_send', { participant: '777', text: 'hello' });
  assert.notEqual(result.isError, true, text(result));
  assert.deepEqual(h.events, [
    {
      tool: 'x_dm_send',
      cell: 'write:dm',
      outcome: 'ok',
      cost_usd: 0.015,
      target: { participant: '777' },
      result: { conversation_id: '9-777', event_id: '1900000000000000009' },
    },
  ]);
  await h.close();
});

test('AUDIT-3: neither the event nor its file line carries the text that was sent', async () => {
  const h = await harness(AUDIT_ON);
  interceptDm(h.mock);
  await call(h.client, 'x_dm_send', { participant: '777', text: 'hello' });
  const [event] = h.events;
  assert.ok(event !== undefined);
  const line = formatAuditLine(event, '2026-11-28T10:00:00.000Z', 'work', 1);
  assert.doesNotMatch(line, /hello/);
  assert.doesNotMatch(JSON.stringify(event), /hello/);
  await h.close();
});

test('AUDIT-4: local refusals record a refused event with the error class and a zero cost', async () => {
  // Validation (schema), policy (destructive cell off under `publish`), hard budget.
  const h = await harness({ ...AUDIT_ON, X_MCP_CREDIT_BUDGET: '0.1', X_MCP_BUDGET_MODE: 'hard' });
  assert.equal((await call(h.client, 'x_dm_send', { participant: '777' })).isError, true);
  assert.equal(
    (await call(h.client, 'x_block_set', { user: '12345', action: 'block' })).isError,
    true,
  );
  assert.equal(
    (await call(h.client, 'x_post_create', { text: 'see https://example.com' })).isError,
    true,
  );
  assert.deepEqual(
    h.events.map((e) => [e.tool, e.outcome, e.error, e.cost_usd]),
    [
      ['x_dm_send', 'refused', 'validation', 0],
      ['x_block_set', 'refused', 'policy', 0],
      ['x_post_create', 'refused', 'budget', 0],
    ],
  );
  // A refusal after validation still names its target and action; text never appears.
  assert.deepEqual(h.events[1]?.target, { user: '12345' });
  assert.equal(h.events[1]?.action, 'block');
  assert.doesNotMatch(JSON.stringify(h.events), /example\.com/);
  await h.close();
});

test('AUDIT-4: a dry run records a dry_run event at zero cost and no result ids', async () => {
  const h = await harness(AUDIT_ON);
  const result = await call(h.client, 'x_dm_send', {
    participant: '777',
    text: 'hello',
    dry_run: true,
  });
  assert.notEqual(result.isError, true, text(result));
  assert.deepEqual(h.events, [
    {
      tool: 'x_dm_send',
      cell: 'write:dm',
      outcome: 'dry_run',
      cost_usd: 0,
      target: { participant: '777' },
    },
  ]);
  await h.close();
});

test('AUDIT-5: a send that X rejects records a failed event with the charged cost', async () => {
  const fx = loadFixture<ErrorFixture>('dm/403-dm-not-permitted.json');
  const h = await harness(AUDIT_ON);
  h.mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hello"}',
    })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });
  const result = await call(h.client, 'x_dm_send', { participant: '777', text: 'hello' });
  assert.equal(result.isError, true);
  assert.deepEqual(h.events, [
    {
      tool: 'x_dm_send',
      cell: 'write:dm',
      outcome: 'failed',
      error: 'forbidden',
      cost_usd: 0.015,
      target: { participant: '777' },
    },
  ]);
  await h.close();
});

test('AUDIT-2: a read tool records nothing', async () => {
  const h = await harness(AUDIT_ON);
  // Refused locally (schema) so no request is needed; reads are never audited at all.
  assert.equal((await call(h.client, 'x_post_get', {})).isError, true);
  assert.deepEqual(h.events, []);
  await h.close();
});
