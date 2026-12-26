// Q72 — `call`: one tool call from the shell through the REAL composition (docs/07 §31). The
// network is the undici MockAgent with no route unless a test adds one, so a request that
// should not have been sent fails loudly; charges are read from the composition's own budget.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text as readAll } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import type { Server } from '@modelcontextprotocol/server';

import { EXIT_CANCELLED, EXIT_CODES, EXIT_FAILURE, createCallCli } from '../../src/cli/call.js';
import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import { policyError } from '../../src/core/errors.js';
import type { WriteGuardFactory } from '../../src/core/guards/guard.js';
import type { LedgerEntry } from '../../src/core/ledger.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import type { Composition } from '../../src/mcp/compose.js';
import { composeServer } from '../helpers/compose.js';
import { loadFixture, mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));

/** An append-only store over a shared array: the array is the "file". */
function store<T>(lines: T[]): {
  readNew: () => { reset: boolean; entries: T[] };
  append: (entry: T) => void;
} {
  let offset = 0;
  return {
    readNew: () => {
      const entries = lines.slice(offset);
      offset = lines.length;
      return { reset: false, entries };
    },
    append: (entry) => {
      lines.push(entry);
    },
  };
}

interface Outcome {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

interface Harness {
  readonly mock: MockHttp;
  readonly events: AuditEvent[];
  readonly ledger: LedgerEntry[];
  readonly writes: WriteCountEntry[];
  /** One entry per `call` that got as far as composing the server. */
  readonly compositions: Composition[];
  run(rest: readonly string[], signal?: AbortSignal): Promise<Outcome>;
  charged(): number;
  close(): Promise<void>;
}

function harness(
  env: Record<string, string> = {},
  appOnly = false,
  writeGuards: readonly WriteGuardFactory[] = [],
): Harness {
  const mock = mockHttp();
  const events: AuditEvent[] = [];
  const ledger: LedgerEntry[] = [];
  const writes: WriteCountEntry[] = [];
  const compositions: Composition[] = [];
  const settings = {
    X_MCP_POLICY: 'publish',
    X_MCP_POLICY_ALLOW: 'write:dm',
    X_MCP_AUDIT_FILE: '/unused/audit.jsonl',
    ...env,
  };
  const config = parseConfig(
    appOnly
      ? { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'bearer-placeholder', ...settings }
      : userContextEnv(settings),
  );
  return {
    mock,
    events,
    ledger,
    writes,
    compositions,
    run: async (rest, signal) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const cli = createCallCli({
        createServer: () => {
          const composition = composeServer(config, {
            dispatcher: mock.dispatcher,
            tokens: userTokenStore(),
            auditSink: { record: (event) => events.push(event) },
            ledgerStore: store(ledger),
            writeCounterStore: store(writes),
            warn: () => undefined,
            writeGuards,
          });
          compositions.push(composition);
          return composition.createServer();
        },
        ...(signal !== undefined ? { signal } : {}),
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });
      return { code: await cli(rest), stdout, stderr };
    },
    charged: () => compositions.reduce((sum, c) => sum + c.budget.total(), 0),
    close: async () => {
      mock.assertDone();
      await mock.close();
    },
  };
}

const DM = ['x_dm_send', '--json', '{"participant":"777","text":"hello"}'];

function interceptDm(mock: MockHttp): ReturnType<MockHttp['pool']['intercept']> {
  return mock.pool.intercept({
    path: '/2/dm_conversations/with/777/messages',
    method: 'POST',
    body: '{"text":"hello"}',
  });
}

/** The single JSON document on stdout. */
function json(outcome: Outcome): Record<string, unknown> {
  assert.equal(outcome.stdout.length, 1, 'one document on stdout');
  return JSON.parse(outcome.stdout[0] ?? '') as Record<string, unknown>;
}

function errorKind(outcome: Outcome): string {
  return (json(outcome)['error'] as { kind: string }).kind;
}

test('CALL-1: a successful call prints the tool result as JSON and exits 0', async () => {
  const h = harness({ X_MCP_DAILY_BUDGET: '1' });
  interceptDm(h.mock).reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  const outcome = await h.run(DM);
  assert.equal(outcome.code, 0);
  assert.deepEqual(outcome.stderr, []);
  assert.ok('data' in json(outcome));
  assert.equal(h.charged(), 0.015);
  assert.deepEqual(
    h.events.map((e) => [e.tool, e.outcome, e.cost_usd]),
    [['x_dm_send', 'ok', 0.015]],
  );
  assert.deepEqual(
    h.ledger.map((e) => e.usd),
    [0.015],
  );
  await h.close();
});

test('CALL-1: without --json the tool gets an empty object', async () => {
  const h = harness();
  const outcome = await h.run(['x_dm_send']);
  assert.equal(outcome.code, EXIT_CODES.validation);
  assert.equal(errorKind(outcome), 'validation');
  await h.close();
});

test('CALL-2: a bad command line composes nothing, sends nothing and charges nothing', async () => {
  const cases: readonly (readonly [readonly string[], RegExp])[] = [
    [[], /tool name is required/],
    [['--json', '{}'], /tool name is required/],
    [['x_dm_send', '--json'], /needs a JSON object/],
    [['x_dm_send', '--json', '{"text":"secret words"'], /not valid JSON/],
    [['x_dm_send', '--json', '[]'], /must be a JSON object/],
    [['x_dm_send', '--json', 'null'], /must be a JSON object/],
    [['x_dm_send', '--json', '"text"'], /must be a JSON object/],
    [['x_dm_send', '--json', '{}', '--json', '{}'], /given twice/],
    [['x_dm_send', '--yes'], /unknown argument "--yes"/],
    [['x_dm_send', 'extra'], /unknown argument "extra"/],
  ];
  const h = harness();
  for (const [rest, message] of cases) {
    const outcome = await h.run(rest);
    assert.equal(outcome.code, 2, rest.join(' '));
    assert.deepEqual(outcome.stdout, []);
    assert.match(outcome.stderr[0] ?? '', message);
    assert.match(outcome.stderr[1] ?? '', /^usage: x-mcp-ai call/);
    assert.doesNotMatch(outcome.stderr.join('\n'), /secret words/);
  }
  assert.equal(h.compositions.length, 0);
  await h.close();
});

test('CALL-3: an unknown tool and refused input fail before any charge or request', async () => {
  const h = harness();
  for (const [rest, message] of [
    [['x_no_such_tool', '--json', '{}'], /Unknown tool/],
    [['x_dm_send', '--json', '{"participant":"777"}'], /Invalid input/],
    [['x_dm_send', '--json', '{"participant":"777","text":"a","nope":1}'], /Invalid input/],
  ] as const) {
    const outcome = await h.run(rest);
    assert.equal(outcome.code, 2, rest.join(' '));
    assert.equal(errorKind(outcome), 'validation');
    assert.equal(outcome.stderr.length, 1);
    assert.match(outcome.stderr[0] ?? '', message);
  }
  assert.equal(h.compositions.length, 3);
  assert.equal(h.charged(), 0);
  assert.deepEqual(h.ledger, []);
  assert.deepEqual(h.writes, []);
  await h.close();
});

test('CALL-4: policy and credential mode refuse as in the server', async () => {
  const policy = harness({ X_MCP_POLICY: 'read-only', X_MCP_POLICY_ALLOW: '' });
  const refused = await policy.run(DM);
  assert.equal(errorKind(refused), 'policy');
  assert.equal(refused.code, 9);
  assert.equal(policy.charged(), 0);
  await policy.close();

  const mode = harness({}, true);
  const appOnly = await mode.run(DM);
  assert.equal(errorKind(appOnly), 'auth');
  assert.equal(appOnly.code, 3);
  assert.equal(mode.charged(), 0);
  await mode.close();
});

test('CALL-4: a hard budget refuses with exit 7, per call and from the shared ledger', async () => {
  const session = harness({ X_MCP_CREDIT_BUDGET: '0.001', X_MCP_BUDGET_MODE: 'hard' });
  assert.equal((await session.run(DM)).code, 7);
  assert.equal(session.charged(), 0);
  await session.close();

  const daily = harness({ X_MCP_DAILY_BUDGET: '0.02', X_MCP_BUDGET_MODE: 'hard' });
  interceptDm(daily.mock).reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  assert.equal((await daily.run(DM)).code, 0);
  assert.equal((await daily.run(DM)).code, 7, 'the first call is in the ledger');
  assert.equal(daily.ledger.length, 1);
  await daily.close();
});

test('CALL-4/COST-10: a call above the per-call ceiling exits 7 with nothing sent or charged', async () => {
  const h = harness({ X_MCP_MAX_CALL_COST: '0.01', X_MCP_DAILY_BUDGET: '5' });
  const outcome = await h.run(DM);
  assert.equal(errorKind(outcome), 'budget');
  assert.equal(outcome.code, 7);
  assert.equal(h.charged(), 0);
  assert.deepEqual(h.ledger, []);
  await h.close();
});

test('CALL-4: the write-rate guard counts across calls', async () => {
  const h = harness({ X_MCP_WRITE_LIMITS: 'write:dm=1/h' });
  interceptDm(h.mock).reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  assert.equal((await h.run(DM)).code, 0);
  const second = await h.run(DM);
  assert.equal(errorKind(second), 'rate-limit');
  assert.equal(second.code, 6);
  assert.deepEqual(
    h.events.map((e) => e.outcome),
    ['ok', 'refused'],
  );
  await h.close();
});

test('CALL-5: a write that needs confirmation follows X_MCP_CONFIRM_FALLBACK', async () => {
  const refuse = harness({ X_MCP_CONFIRM_WRITES: 'write:dm' });
  const refused = await refuse.run(DM);
  assert.equal(errorKind(refused), 'policy');
  assert.equal(refused.code, 9);
  assert.equal(refuse.charged(), 0);
  await refuse.close();

  const proceed = harness({ X_MCP_CONFIRM_WRITES: 'write:dm', X_MCP_CONFIRM_FALLBACK: 'proceed' });
  interceptDm(proceed.mock).reply(
    201,
    loadFixture<Record<string, unknown>>('dm/send-created.json'),
  );
  assert.equal((await proceed.run(DM)).code, 0);
  await proceed.close();
});

test('CONFIRM-12: each call is its own process, so "after-read" never sees an earlier call\'s read', async () => {
  const h = harness({ X_MCP_CONFIRM_WRITES: 'after-read' });
  h.mock.pool
    .intercept({ path: (path) => path.startsWith('/2/tweets?'), method: 'GET' })
    .reply(200, loadFixture<Record<string, unknown>>('posts/two-posts.json'));
  assert.equal((await h.run(['x_post_get', '--json', '{"ids":["1"]}'])).code, 0);
  interceptDm(h.mock).reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  assert.equal((await h.run(DM)).code, 0, 'sent without a question: the documented limit');
  await h.close();
});

test('CALL-6: every error class has its own exit code, none of them a generic one', () => {
  assert.deepEqual(EXIT_CODES, {
    validation: 2,
    auth: 3,
    scope: 4,
    forbidden: 5,
    'rate-limit': 6,
    budget: 7,
    billing: 8,
    policy: 9,
    'not-found': 10,
    api: 11,
    network: 12,
  });
});

test('CALL-6: an error answer from X exits by its class', async () => {
  for (const [fixture, kind] of [
    ['403-insufficient-scope', 'scope'],
    ['403-duplicate-content', 'forbidden'],
    ['429-rate-limit', 'rate-limit'],
    ['402-payment-required', 'billing'],
    ['404-not-found', 'not-found'],
    ['500-json', 'api'],
  ] as const) {
    const h = harness();
    const reply = loadFixture<{ status: number; headers: Record<string, string>; body: object }>(
      `errors/${fixture}.json`,
    );
    interceptDm(h.mock).reply(reply.status, reply.body, { headers: reply.headers });
    const outcome = await h.run(DM);
    assert.equal(errorKind(outcome), kind, fixture);
    assert.equal(outcome.code, EXIT_CODES[kind]);
    assert.ok(outcome.stderr[0]?.startsWith(`x-mcp-ai call: ${kind}: `));
    await h.close();
  }
  const h = harness();
  interceptDm(h.mock).replyWithError(new Error('socket hang up'));
  assert.equal((await h.run(DM)).code, 12);
  await h.close();
});

test('CALL-6: a failure without an error class exits 1 with nothing on stdout', async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cli = createCallCli({
    createServer: (): Server => {
      throw new Error('cannot\ncompose');
    },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  assert.equal(await cli(['x_usage_get']), EXIT_FAILURE);
  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, ['x-mcp-ai call: internal error: cannot compose']);
});

test('CALL-7: an interrupt cancels the call, exits 130 and still leaves one audit event', async () => {
  const h = harness();
  const interrupt = new AbortController();
  interceptDm(h.mock)
    .reply(() => {
      interrupt.abort();
      return {
        statusCode: 201,
        data: loadFixture<Record<string, unknown>>('dm/send-created.json'),
      };
    })
    .delay(50);
  const outcome = await h.run(DM, interrupt.signal);
  assert.equal(outcome.code, EXIT_CANCELLED);
  assert.deepEqual(outcome.stdout, []);
  assert.match(outcome.stderr[0] ?? '', /cancelled/);
  for (let i = 0; i < 100 && h.events.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]?.cost_usd, h.charged());
  await h.close();
});

test('CALL-7: an interrupt before the call sends nothing', async () => {
  const h = harness();
  assert.equal((await h.run(DM, AbortSignal.abort())).code, EXIT_CANCELLED);
  assert.deepEqual(h.events, []);
  assert.equal(h.charged(), 0);
  await h.close();
});

test('CALL-8: the built command routes `call`, keeps stdout for the result and sets the exit code', async () => {
  const env: NodeJS.ProcessEnv = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' };
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('X_MCP_')) env[key] = value;
  }
  // Only calls that are refused locally: a real process has the real network.
  for (const [rest, code, lines] of [
    [['x_no_such_tool'], 2, 1],
    [['x_usage_get', '--json', '{'], 2, 0],
  ] as const) {
    const child = spawn(process.execPath, [ENTRY, 'call', ...rest], { env });
    const exit = once(child, 'exit');
    const [stdout, stderr] = await Promise.all([readAll(child.stdout), readAll(child.stderr)]);
    assert.deepEqual(await exit, [code, null], stderr);
    assert.equal(stdout.split('\n').filter((line) => line !== '').length, lines);
    if (lines === 1) assert.match(stdout, /"kind":\s*"validation"/);
    assert.match(stderr, /x-mcp-ai call: /);
  }
});

test('GUARD-9: a call from the shell runs the write checks', async () => {
  const refuseAll: WriteGuardFactory = () => ({
    id: 'test-refuse-all',
    applies: () => true,
    check: () => policyError('Not allowed.'),
  });
  const h = harness({}, false, [refuseAll]);
  const outcome = await h.run(DM);
  assert.equal(outcome.code, EXIT_CODES.policy);
  assert.equal((json(outcome)['error'] as { check?: string }).check, 'test-refuse-all');
  assert.equal(h.charged(), 0);
  assert.deepEqual([h.ledger, h.writes], [[], []]);
  assert.deepEqual(
    h.events.map((e) => [e.outcome, e.error, e.check]),
    [['refused', 'policy', 'test-refuse-all']],
  );
  await h.close();
});
