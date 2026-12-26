// Q69 — the per-call cost ceiling (`X_MCP_MAX_CALL_COST`) end to end through the REAL
// composition and a real SDK client (docs/07 COST-10…13). The network is the undici MockAgent:
// a request without an interceptor fails loudly, so "nothing sent" is enforced, not assumed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import { policyError } from '../../src/core/errors.js';
import type { WriteGuardFactory } from '../../src/core/guards/guard.js';
import type { LedgerEntry } from '../../src/core/ledger.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import { composeServer } from '../../src/mcp/compose.js';
import {
  inMemoryTokenStore,
  loadFixture,
  mockHttp,
  userContextEnv,
  userTokenStore,
} from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const DM = { participant: '777', text: 'hello' };
const CONFIRM_DM = { X_MCP_CONFIRM_WRITES: 'write:dm' };

const RULE: WriteGuardFactory = () => ({
  id: 'test-rule',
  applies: () => true,
  check: () => policyError('Refused by a local rule.'),
});

function memoryStore<T>(entries: T[]) {
  let read = 0;
  return {
    readNew: () => {
      const fresh = entries.slice(read);
      read = entries.length;
      return { reset: false, entries: fresh };
    },
    append: (entry: T) => {
      entries.push(entry);
    },
  };
}

async function harness(
  env: Record<string, string> = {},
  options: { signedOut?: boolean; writeGuards?: readonly WriteGuardFactory[] } = {},
) {
  const mock = mockHttp();
  const audit: AuditEvent[] = [];
  const ledger: LedgerEntry[] = [];
  const writes: WriteCountEntry[] = [];
  let asked = 0;
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...env }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: options.signedOut === true ? inMemoryTokenStore(null) : userTokenStore(),
      listen: () => Promise.reject(new Error('the sign-in listener must not start')),
      auditSink: { record: (event) => audit.push(event) },
      ledgerStore: memoryStore(ledger),
      writeCounterStore: memoryStore(writes),
      warn: () => undefined,
      logSink: () => undefined,
      ...(options.writeGuards !== undefined ? { writeGuards: options.writeGuards } : {}),
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'ceiling-test', version: '0.0.0' },
    { capabilities: { elicitation: { form: {}, url: {} } } },
  );
  client.setRequestHandler('elicitation/create', () => {
    asked += 1;
    return { action: 'accept', content: { confirm: true } };
  });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  return {
    client,
    mock,
    audit,
    ledger,
    call: async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
      await client.callTool({ name, arguments: args }),
    asked: () => asked,
    charged: () => composition.budget.total(),
    /** Write-rate slots still held: a taken slot that was handed back nets to zero. */
    slots: () => writes.reduce((sum, w) => sum + w.n, 0),
    close: async () => {
      mock.assertDone();
      await client.close();
      await mock.close();
    },
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

function errorOf(result: CallToolResult): { kind: string; message: string } {
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  assert.equal(result.isError, true, block.text);
  return (JSON.parse(block.text) as { error: { kind: string; message: string } }).error;
}

/** Refused by the ceiling, with nothing charged, ledgered, held or asked. */
function assertRefused(h: Harness, result: CallToolResult, price: RegExp): void {
  const error = errorOf(result);
  assert.equal(error.kind, 'budget', error.message);
  assert.match(error.message, /over the per-call ceiling of/);
  assert.match(error.message, price);
  assert.equal(h.charged(), 0);
  assert.deepEqual(h.ledger, []);
  assert.equal(h.slots(), 0);
  assert.equal(h.asked(), 0);
}

function interceptSearch(mock: MockHttp): void {
  mock.pool
    .intercept({ path: (p) => p.startsWith('/2/tweets/search/recent'), method: 'GET' })
    .reply(200, loadFixture<Record<string, unknown>>('search/recent-page.json'));
}

function interceptDm(mock: MockHttp): void {
  mock.pool
    .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
}

for (const mode of ['warn', 'hard']) {
  test(`COST-10: a read and a write above the ceiling are refused under ${mode}`, async () => {
    const h = await harness({
      X_MCP_MAX_CALL_COST: '0.01',
      X_MCP_BUDGET_MODE: mode,
      X_MCP_CREDIT_BUDGET: '5',
      X_MCP_DAILY_BUDGET: '5',
      X_MCP_WRITE_LIMITS: 'total=5/h',
    });
    const search = await h.call('x_search_recent', { query: 'mcp', max_results: 100 });
    assertRefused(h, search, /up to \$0\.5,/);
    assertRefused(h, await h.call('x_dm_send', DM), /up to \$0\.015/);
    await h.close();
  });
}

test('COST-10: a call at the ceiling runs, and a refusal before it cost nothing', async () => {
  const h = await harness({ X_MCP_MAX_CALL_COST: '0.05' });
  assertRefused(
    h,
    await h.call('x_search_recent', { query: 'mcp', max_results: 11 }),
    /up to \$0\.055/,
  );
  interceptSearch(h.mock);
  const ok = await h.call('x_search_recent', { query: 'mcp', max_results: 10 });
  assert.notEqual(ok.isError, true, JSON.stringify(ok.content));
  assert.ok(h.charged() > 0);
  await h.close();
});

test('COST-11: every kind of call is judged by the estimate the budget would reserve', async () => {
  const h = await harness({ X_MCP_MAX_CALL_COST: '0.004' });
  for (const [name, args, price] of [
    ['x_search_recent', { query: 'mcp' }, /up to \$0\.05/], // the default page of 10
    ['x_post_get', { ids: ['1', '2', '3'] }, /up to \$0\.015/],
    ['x_thread_create', { posts: ['one', 'two'] }, /up to \$0\.03/],
    ['x_thread_create', { posts: ['one', 'see https://example.com'] }, /up to \$0\.215/],
    ['x_post_create', { text: 'see https://example.com' }, /up to \$0\.2,/],
    ['x_bookmark_set', { action: 'add', post_ids: ['1', '2', '3'] }, /up to \$0\.005/],
  ] as const) {
    assertRefused(h, await h.call(name, args), price);
  }
  const local = await h.call('x_rate_limit_status', {});
  assert.notEqual(local.isError, true, 'a $0 local tool is never refused');
  await h.close();
});

test('COST-12: a dry run reports the refusal the real call would get', async () => {
  const h = await harness({ X_MCP_MAX_CALL_COST: '0.02' });
  const args = { posts: ['one', 'two'] };
  const dry = await h.call('x_thread_create', { ...args, dry_run: true });
  assertRefused(h, dry, /up to \$0\.03/);
  const real = await h.call('x_thread_create', args);
  assert.equal(errorOf(real).message, errorOf(dry).message);
  await h.close();
});

test('COST-12: the ceiling refuses before the confirmation question', async () => {
  const refused = await harness({ ...CONFIRM_DM, X_MCP_MAX_CALL_COST: '0.01' });
  assertRefused(refused, await refused.call('x_dm_send', DM), /up to \$0\.015/);
  await refused.close();

  // The same call under a sufficient ceiling does ask, so the zero above means something.
  const asked = await harness({ ...CONFIRM_DM, X_MCP_MAX_CALL_COST: '0.015' });
  interceptDm(asked.mock);
  const sent = await asked.call('x_dm_send', DM);
  assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
  assert.equal(asked.asked(), 1);
  await asked.close();
});

test('COST-12: the ceiling refuses before a sign-in link is shown', async () => {
  const h = await harness({ X_MCP_SIGN_IN: '1', X_MCP_MAX_CALL_COST: '0.01' }, { signedOut: true });
  assertRefused(h, await h.call('x_post_create', { text: 'hello' }), /up to \$0\.015/);
  await h.close();
});

test('COST-12: a refused write keeps the write-rate allowance for the next one', async () => {
  const h = await harness({ X_MCP_MAX_CALL_COST: '0.02', X_MCP_WRITE_LIMITS: 'total=1/h' });
  assertRefused(
    h,
    await h.call('x_post_create', { text: 'see https://example.com' }),
    /up to \$0\.2,/,
  );
  interceptDm(h.mock);
  const sent = await h.call('x_dm_send', DM);
  assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
  assert.equal(h.slots(), 1);
  await h.close();
});

test('COST-12: policy and a local write check answer before the ceiling', async () => {
  const denied = await harness({
    X_MCP_POLICY: 'read-only',
    X_MCP_POLICY_ALLOW: '',
    X_MCP_MAX_CALL_COST: '0.01',
  });
  assert.equal(errorOf(await denied.call('x_dm_send', DM)).kind, 'policy');
  await denied.close();

  const guarded = await harness({ X_MCP_MAX_CALL_COST: '0.01' }, { writeGuards: [RULE] });
  assert.match(errorOf(await guarded.call('x_dm_send', DM)).message, /local rule/);
  await guarded.close();
});

test('COST-13: with a ceiling nothing reaches, results and tools/list are those without it', async () => {
  const seen: string[] = [];
  for (const env of [{}, { X_MCP_MAX_CALL_COST: '' }, { X_MCP_MAX_CALL_COST: '100' }]) {
    const h = await harness(env);
    interceptSearch(h.mock);
    interceptDm(h.mock);
    seen.push(
      JSON.stringify([
        await h.client.listTools(),
        await h.call('x_search_recent', { query: 'mcp', max_results: 100 }),
        await h.call('x_dm_send', DM),
        await h.call('x_thread_create', { posts: ['one', 'two'], dry_run: true }),
      ]),
    );
    await h.close();
  }
  assert.equal(seen[1], seen[0]);
  assert.equal(seen[2], seen[0]);
});

test('COST-13: no tool takes an input that names the ceiling, and an invented one changes nothing', async () => {
  const h = await harness({ X_MCP_MAX_CALL_COST: '0.01' });
  const { tools } = await h.client.listTools();
  for (const tool of tools) {
    for (const key of Object.keys(tool.inputSchema.properties ?? {})) {
      assert.doesNotMatch(key, /cost|budget|ceiling/i, `${tool.name}.${key}`);
    }
  }
  const result = await h.call('x_search_recent', { query: 'mcp', max_call_cost: 100 });
  assert.equal(result.isError, true);
  assert.equal(h.charged(), 0);
  await h.close();
});
