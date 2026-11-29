// Q19 — the persisted write-rate guard, end to end through the REAL composition: the guard is
// built only when the operator configured it (WRATE-1), a real send is counted (WRATE-5), a
// reached cap refuses before anything is sent or charged (WRATE-3), and a dry run reports the
// caps without counting (WRATE-6) — a thread included, which counts as one call. The store is
// the in-memory `overrides.writeCounterStore` seam; the network is the undici MockAgent.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { parseConfig } from '../../src/core/config.js';
import type { WriteCountEntry, WriteCountStore } from '../../src/core/writerate.js';
import { composeServer } from '../../src/mcp/compose.js';
import type { Composition } from '../../src/mcp/compose.js';
import { loadFixture, mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

/** A shared in-memory "file": every store over the same array sees every append. */
function memStore(lines: WriteCountEntry[]): WriteCountStore & { readonly touched: () => number } {
  let offset = 0;
  let touched = 0;
  return {
    readNew: () => {
      touched += 1;
      const entries = lines.slice(offset);
      offset = lines.length;
      return { reset: false, entries };
    },
    append: (entry) => {
      touched += 1;
      lines.push(entry);
    },
    touched: () => touched,
  };
}

interface Harness {
  readonly client: Client;
  readonly composition: Composition;
  readonly mock: MockHttp;
  close(): Promise<void>;
}

async function harness(env: Record<string, string>, store: WriteCountStore): Promise<Harness> {
  const mock = mockHttp();
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...env }),
    ),
    { dispatcher: mock.dispatcher, tokens: userTokenStore(), writeCounterStore: store },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'write-rate-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), composition.server.connect(serverTransport)]);
  await client.listTools();
  return {
    client,
    composition,
    mock,
    close: async () => {
      mock.assertDone();
      await client.close();
      await mock.close();
    },
  };
}

async function call(client: Client, name: string, args: object): Promise<CallToolResult> {
  return (await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  })) as CallToolResult;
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

const DM = { participant: '777', text: 'hello' };
const net = (lines: readonly WriteCountEntry[]): number => lines.reduce((a, l) => a + l.n, 0);

test('WRATE-1: without either variable the composition never touches a write counter', async () => {
  const store = memStore([]);
  const h = await harness({}, store);
  interceptDm(h.mock);
  const result = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(result.isError, true, text(result));
  assert.equal(store.touched(), 0);
  await h.close();
});

test('WRATE-3/5: a real send is counted; the next one over the cap is refused, unsent and uncharged', async () => {
  const lines: WriteCountEntry[] = [];
  const h = await harness({ X_MCP_WRITE_LIMITS: 'write:dm=1/h' }, memStore(lines));
  interceptDm(h.mock);
  const ok = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(ok.isError, true, text(ok));
  assert.deepEqual(
    lines.map((l) => [l.cell, l.n]),
    [['write:dm', 1]],
  );
  const charged = h.composition.budget.total();
  const refused = await call(h.client, 'x_dm_send', DM); // no interceptor: a send fails loudly
  assert.equal(refused.isError, true);
  const error = (
    JSON.parse(text(refused)) as {
      error: { kind: string; message: string; reset_at?: string; cell?: string };
    }
  ).error;
  assert.equal(error.kind, 'rate-limit');
  assert.match(error.message, /allows 1 write:dm write calls per UTC hour/);
  assert.match(error.message, /Nothing was sent or charged/);
  assert.equal(h.composition.budget.total(), charged);
  assert.equal(net(lines), 1);
  await h.close();
});

test('WRATE-6: a dry run (a thread too) reports write_limits and counts nothing', async () => {
  const lines: WriteCountEntry[] = [];
  const h = await harness({ X_MCP_WRITE_LIMITS: 'total=10/h,total=50/d' }, memStore(lines));
  const out = await call(h.client, 'x_thread_create', {
    posts: ['one', 'two', 'three'],
    dry_run: true,
  });
  assert.notEqual(out.isError, true, text(out));
  const data = (JSON.parse(text(out)) as { data: { requests: unknown[]; write_limits: unknown[] } })
    .data;
  assert.equal(data.requests.length, 3);
  assert.deepEqual(
    (data.write_limits as { window: string; used: number; limit: number }[]).map((r) => [
      r.window,
      r.used,
      r.limit,
    ]),
    [
      ['hour', 0, 10],
      ['day', 0, 50],
    ],
  );
  assert.equal(lines.length, 0);
  await h.close();
});
