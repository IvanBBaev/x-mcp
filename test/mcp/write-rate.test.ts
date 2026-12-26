// Q19 — the persisted write-rate guard, end to end through the REAL composition: the guard is
// built only when the operator configured it (WRATE-1), a real send is counted (WRATE-5), a
// reached cap refuses before anything is sent or charged (WRATE-3), and a dry run reports the
// caps without counting (WRATE-6) — a thread included, whose posts count one each (WRATE-10). The store is
// the in-memory `overrides.writeCounterStore` seam; the network is the undici MockAgent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import { parseConfig } from '../../src/core/config.js';
import type { LedgerEntry, LedgerStore } from '../../src/core/ledger.js';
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

async function harness(
  env: Record<string, string>,
  store?: WriteCountStore,
  ledgerStore?: LedgerStore,
): Promise<Harness> {
  const mock = mockHttp();
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...env }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: userTokenStore(),
      ...(store !== undefined ? { writeCounterStore: store } : {}),
      ...(ledgerStore !== undefined ? { ledgerStore } : {}),
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'write-rate-test', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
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
  return await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  });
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

// --- Coverage-audit gaps (2026-12-22): WRATE-1 file, WRATE-4 thread and ledger release ----

test('WRATE-1: with the guard off the real composition creates no counter file', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'x-mcp-wrate-'));
  try {
    // The default counter file lives in the x-mcp config dir (XDG / APPDATA → this temp dir).
    const configEnv = { XDG_CONFIG_HOME: dir, APPDATA: dir };
    const counter = path.join(dir, 'x-mcp', 'write-counter.jsonl');
    const off = await harness(configEnv);
    interceptDm(off.mock);
    const sent = await call(off.client, 'x_dm_send', DM);
    assert.notEqual(sent.isError, true, text(sent));
    await off.close();
    assert.equal(existsSync(counter), false, 'no counter file without the guard');
    assert.equal(existsSync(path.join(dir, 'x-mcp')), false, 'not even the config dir');

    // Contrast: the same send with a cap configured does write the default file.
    const on = await harness({ ...configEnv, X_MCP_WRITE_LIMITS: 'total=10/h' });
    interceptDm(on.mock);
    const counted = await call(on.client, 'x_dm_send', DM);
    assert.notEqual(counted.isError, true, text(counted));
    await on.close();
    assert.equal(existsSync(counter), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WRATE-10: a real thread counts each of its posts, in one entry', async () => {
  const lines: WriteCountEntry[] = [];
  const h = await harness({ X_MCP_WRITE_LIMITS: 'total=10/h' }, memStore(lines));
  for (const [text, id] of [
    ['one', '1900000000000000301'],
    ['two', '1900000000000000302'],
    ['three', '1900000000000000303'],
  ] as const) {
    h.mock.pool
      .intercept({
        path: '/2/tweets',
        method: 'POST',
        body: (b: string) => b.includes(`"${text}"`),
      })
      .reply(201, { data: { id, text } });
  }
  const out = await call(h.client, 'x_thread_create', { posts: ['one', 'two', 'three'] });
  assert.notEqual(out.isError, true, text(out));
  assert.deepEqual(
    lines.map((l) => [l.cell, l.n]),
    [['write:content', 3]],
  );
  await h.close();
});

test('WRATE-10: a thread that does not fit is refused whole — nothing sent or charged', async () => {
  const lines: WriteCountEntry[] = [{ at: Date.now(), cell: 'write:content', n: 1 }];
  const h = await harness({ X_MCP_WRITE_LIMITS: 'total=3/d' }, memStore(lines));
  // No interceptor: a request would fail as a network error, not as the refusal.
  const real = await call(h.client, 'x_thread_create', { posts: ['one', 'two', 'three'] });
  assert.equal(real.isError, true);
  assert.match(text(real), /This call makes 3, and 2 are left\./);
  const dry = await call(h.client, 'x_thread_create', {
    posts: ['one', 'two', 'three'],
    dry_run: true,
  });
  assert.match(text(dry), /This call makes 3, and 2 are left\./);
  const long = await call(h.client, 'x_thread_create', { posts: ['1', '2', '3', '4'] });
  assert.match(text(long), /it never fits, even after a reset/);
  assert.equal(net(lines), 1);
  await h.close();
});

test('WRATE-10: a stopped thread hands back the posts it never sent', async () => {
  const lines: WriteCountEntry[] = [];
  const h = await harness({ X_MCP_WRITE_LIMITS: 'total=10/h' }, memStore(lines));
  h.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: (b: string) => b.includes('"one"') })
    .reply(201, { data: { id: '1900000000000000301', text: 'one' } });
  h.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: (b: string) => b.includes('"two"') })
    .reply(403, { title: 'Forbidden', detail: 'duplicate content', status: 403 });
  const out = await call(h.client, 'x_thread_create', { posts: ['one', 'two', 'three', 'four'] });
  assert.match(text(out), /Thread stopped at post 2\/4/);
  assert.deepEqual(
    lines.map((l) => l.n),
    [4, -2],
    'post one and the failed post two stay counted',
  );
  await h.close();
});

test('WRATE-4: a hard ledger-cap refusal hands the write-rate slot back', async () => {
  const lines: WriteCountEntry[] = [];
  const ledgerLines: LedgerEntry[] = [{ at: Date.now(), usd: 0.995 }];
  let offset = 0;
  const ledgerStore: LedgerStore = {
    readNew: () => {
      const entries = ledgerLines.slice(offset);
      offset = ledgerLines.length;
      return { reset: false, entries };
    },
    append: (entry) => {
      ledgerLines.push(entry);
    },
  };
  const h = await harness(
    { X_MCP_WRITE_LIMITS: 'write:dm=5/h', X_MCP_DAILY_BUDGET: '1', X_MCP_BUDGET_MODE: 'hard' },
    memStore(lines),
    ledgerStore,
  );
  const refused = await call(h.client, 'x_dm_send', DM); // no interceptor: nothing may be sent
  assert.equal(refused.isError, true);
  assert.match(text(refused), /daily budget of \$1/);
  assert.deepEqual(
    lines.map((l) => l.n),
    [1, -1],
  );
  assert.equal(net(lines), 0);
  await h.close();
});

// --- Q70: what is left, under a user-context credential ----------------------------------

test('WRATE-11/RATE-8: x_rate_limit_status shows the caps after a send, whose meta has its window', async () => {
  const lines: WriteCountEntry[] = [];
  const h = await harness({ X_MCP_WRITE_LIMITS: 'write:dm=5/h,total=20/d' }, memStore(lines));
  const reset = Math.floor(Date.now() / 1000) + 900;
  h.mock.pool
    .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'), {
      headers: { 'x-rate-limit-remaining': '14', 'x-rate-limit-reset': String(reset) },
    });
  const sent = JSON.parse(text(await call(h.client, 'x_dm_send', DM))) as {
    meta: { rate_limit?: unknown };
  };
  assert.deepEqual(sent.meta.rate_limit, {
    remaining: 14,
    reset_at: new Date(reset * 1000).toISOString(),
  });

  const status = JSON.parse(text(await call(h.client, 'x_rate_limit_status', {}))) as {
    data: { write_limits: { scope: string; window: string; remaining: number }[] };
    meta: object;
  };
  assert.deepEqual(
    status.data.write_limits.map((l) => [l.scope, l.window, l.remaining]),
    [
      ['write:dm', 'hour', 4],
      ['total', 'day', 19],
    ],
  );
  assert.equal(Object.hasOwn(status.meta, 'rate_limit'), false); // a local tool sent nothing
  assert.equal(lines.length, 1);
  await h.close();
});

test('WRATE-11/RATE-8: no caps and no rate-limit headers leave both results as they were', async () => {
  const h = await harness({});
  interceptDm(h.mock);
  const sent = JSON.parse(text(await call(h.client, 'x_dm_send', DM))) as { meta: object };
  assert.deepEqual(Object.keys(sent.meta), ['cost_usd', 'session_total_usd']);
  const status = JSON.parse(text(await call(h.client, 'x_rate_limit_status', {}))) as object;
  assert.deepEqual(status, {
    data: { buckets: [] },
    summary: 'rate-limit: 0 bucket(s) tracked',
    meta: { cost_usd: 0, session_total_usd: h.composition.budget.total() },
  });
  await h.close();
});
