// Q61 — the account pin (`X_MCP_EXPECT_USER`) end to end through the real composition and a
// real SDK client (docs/07 PIN-*). The network is the undici MockAgent: a request without an
// interceptor fails loudly, so "zero requests" is enforced, not assumed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import { accountPinProblem, accountPinRefusal, withAccountPin } from '../../src/core/accountpin.js';
import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import type { TokenAccount, TokenPair } from '../../src/core/ports.js';
import { composeServer } from '../helpers/compose.js';
import { inMemoryTokenStore, mockHttp, userContextEnv } from '../helpers/index.js';

const MINE: TokenAccount = { id: '42', username: 'some_user' };
const OTHER: TokenAccount = { id: '77', username: 'other_user' };
const POST = { text: 'hello' };

function pairOf(account?: TokenAccount): TokenPair {
  return {
    access_token: `access-of-${account?.id ?? 'nobody'}`,
    refresh_token: 'refresh-fake',
    obtained_at: Date.now(),
    expires_in: 7200,
    ...(account !== undefined ? { account } : {}),
  };
}

async function harness(pair: TokenPair | null, env: Record<string, string>) {
  const mock = mockHttp();
  const store = inMemoryTokenStore(pair);
  const lines: string[] = [];
  const events: AuditEvent[] = [];
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_AUDIT_FILE: '/nonexistent/audit', ...env }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: store,
      logSink: (line) => lines.push(line),
      auditSink: { record: (event) => events.push(event) },
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'pin-test', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  return {
    client,
    composition,
    mock,
    store,
    lines,
    events,
    call: async (name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
      await client.callTool({ name, arguments: args }),
    interceptPost: (bearer: string) => {
      mock.pool
        .intercept({
          path: '/2/tweets',
          method: 'POST',
          headers: { authorization: `Bearer ${bearer}` },
        })
        .reply(201, { data: { id: '1', text: 'hello' } });
    },
    close: async () => {
      mock.assertDone();
      await client.close();
      await mock.close();
    },
  };
}

/** docs/04 §3, Q95: a refusal the model reads names no setting, command or syntax. */
const UNLOCK_HINT = /X_MCP_|x-mcp-ai|npx|authorize|`/;

function errorOf(result: CallToolResult): { kind: string; message: string } {
  assert.equal(result.isError, true, JSON.stringify(result.content));
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return (JSON.parse(block.text) as { error: ReturnType<typeof errorOf> }).error;
}

test('PIN-1: a token of another account is refused before any request or charge', async () => {
  for (const expected of ['42', '@some_user']) {
    const h = await harness(pairOf(OTHER), { X_MCP_EXPECT_USER: expected });
    for (const [tool, args] of [
      ['x_post_create', POST],
      ['x_post_create', { ...POST, dry_run: true }],
      ['x_auth_status', {}],
    ] as const) {
      const error = errorOf(await h.call(tool, args));
      assert.equal(error.kind, 'auth');
      assert.match(
        error.message,
        /may act only as .*but the stored token belongs to @other_user \(id 77\)/,
      );
      assert.doesNotMatch(error.message, UNLOCK_HINT);
      assert.ok(!error.message.includes('access-of-77'));
    }
    assert.equal(h.composition.budget.total(), 0, 'nothing charged');
    assert.ok(!h.lines.some((l) => l.includes('"path"')), 'no request line');
    assert.deepEqual(h.events[0], {
      tool: 'x_post_create',
      cell: 'write:content',
      outcome: 'refused',
      error: 'auth',
      cost_usd: 0,
    });
    assert.equal(h.events.length, 2, 'one event per refused write, none for the read');
    await h.close();
  }
});

test('PIN-1: the expected account works, by id and by handle in any case', async () => {
  for (const expected of ['42', '@SOME_user']) {
    const h = await harness(pairOf(MINE), { X_MCP_EXPECT_USER: expected });
    h.interceptPost('access-of-42');
    assert.notEqual((await h.call('x_post_create', POST)).isError, true);
    assert.ok(h.composition.budget.total() > 0);
    await h.close();
  }
});

test('PIN-1: a sign-in with another account while the server runs is refused, and undone', async () => {
  const h = await harness(pairOf(MINE), { X_MCP_EXPECT_USER: '42' });
  h.interceptPost('access-of-42');
  assert.notEqual((await h.call('x_post_create', POST)).isError, true);
  const spent = h.composition.budget.total();
  h.store.seed(pairOf(OTHER));
  assert.equal(errorOf(await h.call('x_post_create', POST)).kind, 'auth');
  assert.equal(h.composition.budget.total(), spent);
  h.store.seed(pairOf(MINE));
  h.interceptPost('access-of-42');
  assert.notEqual((await h.call('x_post_create', POST)).isError, true);
  await h.close();
});

test('PIN-3: a token with no recorded account is refused, saying so and what to do', async () => {
  const h = await harness(pairOf(), { X_MCP_EXPECT_USER: '42' });
  const error = errorOf(await h.call('x_post_create', POST));
  assert.equal(error.kind, 'auth');
  assert.match(error.message, /has no account recorded\. Only the operator can sign in again/);
  assert.doesNotMatch(error.message, UNLOCK_HINT);
  assert.equal(h.composition.budget.total(), 0);
  await h.close();
});

test('PIN-3: signed out, a call is refused and x_auth_status still answers', async () => {
  const h = await harness(null, { X_MCP_EXPECT_USER: '42' });
  const signedOut = errorOf(await h.call('x_post_create', POST)).message;
  assert.match(signedOut, /but no token is stored/);
  assert.doesNotMatch(signedOut, UNLOCK_HINT);
  const status = await h.call('x_auth_status');
  assert.ok(!JSON.stringify(status.content).includes('X_MCP_EXPECT_USER'));
  assert.equal(h.composition.budget.total(), 0);
  await h.close();
});

test('PIN-1: local-only tools, invalid input and unknown names pass the pin by', async () => {
  const h = await harness(pairOf(OTHER), { X_MCP_EXPECT_USER: '42' });
  assert.notEqual((await h.call('x_rate_limit_status')).isError, true);
  assert.equal(errorOf(await h.call('x_post_create', { text: 7 })).kind, 'validation');
  await assert.rejects(h.composition.registry.call('x_nope', {}, {} as never));
  await h.close();
});

test('PIN-5: without the setting nothing changes: no check, same tools/list', async () => {
  const off = await harness(pairOf(OTHER), {});
  const on = await harness(pairOf(MINE), { X_MCP_EXPECT_USER: '42' });
  assert.deepEqual(await off.client.listTools(), await on.client.listTools());
  off.interceptPost('access-of-77');
  assert.notEqual((await off.call('x_post_create', POST)).isError, true);
  const { registry } = off.composition;
  assert.equal(
    withAccountPin(registry, {
      expected: undefined,
      tokens: off.store,
      reachesX: () => true,
      audit: undefined,
    }),
    registry,
    'the very same registry',
  );
  await off.close();
  await on.close();
});

test('PIN-1: the pin wrapper is transparent, and a failing audit does not change the refusal', async () => {
  const h = await harness(pairOf(OTHER), {});
  const { registry } = h.composition;
  const pinned = withAccountPin(registry, {
    expected: { kind: 'id', id: '42' },
    tokens: h.store,
    reachesX: () => true,
    audit: {
      record: () => {
        throw new Error('disk full');
      },
    },
  });
  assert.equal(pinned.size, registry.size);
  assert.deepEqual(pinned.all(), registry.all());
  assert.equal(pinned.get('x_post_create'), registry.get('x_post_create'));
  await assert.rejects(pinned.call('x_post_create', POST, {} as never), { kind: 'auth' });
  await h.close();
});

test('PIN-1: both wordings are silent only for the expected account', () => {
  for (const wording of [accountPinProblem, accountPinRefusal]) {
    assert.equal(wording({ kind: 'id', id: '42' }, pairOf(MINE)), undefined);
  }
  assert.match(
    accountPinProblem({ kind: 'handle', handle: 'some_user' }, pairOf(OTHER)) ?? '',
    /expects @some_user, but/,
  );
  assert.match(
    accountPinRefusal({ kind: 'handle', handle: 'some_user' }, pairOf(OTHER)) ?? '',
    /may act only as @some_user, but/,
  );
});

test('PIN-7, Q95: doctor keeps the setting and the command, the refusal neither', () => {
  const expected = { kind: 'id', id: '42' } as const;
  for (const pair of [null, pairOf(), pairOf(OTHER)]) {
    const operator = accountPinProblem(expected, pair) ?? '';
    assert.match(operator, /X_MCP_EXPECT_USER expects account id 42/);
    assert.match(operator, /`npx x-mcp-ai authorize`/);
    const model = accountPinRefusal(expected, pair) ?? '';
    assert.match(model, /^This server may act only as account id 42, but /);
    assert.match(model, /Only the operator can sign .*Nothing was sent or charged\.$/);
    assert.doesNotMatch(model, UNLOCK_HINT);
  }
});
