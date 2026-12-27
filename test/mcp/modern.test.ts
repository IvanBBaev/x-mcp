// MODERN-* — MCP revision 2026-07-28 next to 2025-11-25 (ADR 0004, docs/07 §28), end to end:
// the REAL composition behind the REAL `serveStdio` entry, a real SDK client, an in-memory
// pair instead of stdio. A question ends the call and the client calls again, so most tests
// drive the rounds by hand to send exactly the answer and the `requestState` they want. The
// network is the undici MockAgent: a request without an interceptor fails loudly, so "nothing
// sent" is enforced, not assumed.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Client,
  InMemoryTransport,
  ProtocolError,
  isInputRequiredResult,
  specTypeSchemas,
  withInputRequired,
} from '@modelcontextprotocol/client';
import type {
  CallToolResult,
  ClientCapabilities,
  ElicitResult,
  InputRequiredResult,
  VersionNegotiationOptions,
} from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import type { LoopbackListen, LoopbackRequest } from '../../src/api/oauth2/signin.js';
import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import { CONFIRM_TIMEOUT_MS } from '../../src/core/confirm.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import { PROMPTS } from '../../src/mcp/prompts.js';
import { OPEN_QUESTIONS_CAP, canonicalJson } from '../../src/mcp/rounds.js';
import { composeServer } from '../helpers/compose.js';
import {
  fakeClock,
  inMemoryTokenStore,
  loadFixture,
  mockHttp,
  userContextEnv,
  userTokenStore,
} from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const MODERN = '2026-07-28';
const ASKS: ClientCapabilities = { elicitation: { form: {}, url: {} } };
const CONFIRM_DM = { X_MCP_CONFIRM_WRITES: 'write:dm' };
const DM = { participant: '777', text: 'hello' };
const POST = { text: 'hello' };
const ROUND_RESULT = withInputRequired(specTypeSchemas.CallToolResult);

interface Options {
  readonly env?: Record<string, string>;
  readonly capabilities?: ClientCapabilities;
  readonly negotiation?: VersionNegotiationOptions;
  /** No stored token: a user-context call has to sign in first. */
  readonly signedOut?: boolean;
}

interface Answer {
  readonly state?: string | undefined;
  readonly responses?: Record<string, { action: string; content?: Record<string, unknown> }>;
}

async function harness(options: Options = {}) {
  const mock = mockHttp();
  const clock = fakeClock();
  const warnings: string[] = [];
  const audit: AuditEvent[] = [];
  const writes: WriteCountEntry[] = [];
  let writesRead = 0;
  const store = options.signedOut === true ? inMemoryTokenStore(null) : userTokenStore();
  let listening = 0;
  let onRequest: ((request: LoopbackRequest) => void) | undefined;
  const listen: LoopbackListen = (_host, port, handler) => {
    listening += 1;
    onRequest = handler;
    return Promise.resolve({
      port,
      close: () => {
        listening -= 1;
        return Promise.resolve();
      },
    });
  };
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...options.env }),
    ),
    {
      dispatcher: mock.dispatcher,
      clock,
      tokens: store,
      listen,
      auditSink: { record: (event) => audit.push(event) },
      writeCounterStore: {
        readNew: () => {
          const entries = writes.slice(writesRead);
          writesRead = writes.length;
          return { reset: false, entries };
        },
        append: (entry) => {
          writes.push(entry);
        },
      },
      warn: (m) => warnings.push(m),
      logSink: () => undefined,
    },
  );
  let built = 0;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const entry = serveStdio(
    () => {
      built += 1;
      return composition.createServer();
    },
    { transport: serverTransport },
  );
  const client = new Client(
    { name: 'modern-test', version: '0.0.0' },
    {
      capabilities: options.capabilities ?? ASKS,
      versionNegotiation: options.negotiation ?? { mode: 'auto' },
    },
  );
  await client.connect(clientTransport);

  return {
    client,
    composition,
    mock,
    clock,
    warnings,
    audit,
    writes,
    store,
    built: () => built,
    listening: () => listening,
    /** The browser comes back from X to the loopback listener. */
    redirect: (link: string) => {
      const state = new URL(link).searchParams.get('state') ?? '';
      onRequest?.({
        url: `/callback?code=the-code&state=${encodeURIComponent(state)}`,
        respond: () => undefined,
      });
    },
    /** One `tools/call`, with the answer to the previous round when there is one. */
    round: (name: string, args: object, answer: Answer = {}) =>
      client.request(
        {
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            ...(answer.responses === undefined ? {} : { inputResponses: answer.responses }),
            ...(answer.state === undefined ? {} : { requestState: answer.state }),
          },
        },
        ROUND_RESULT,
        { allowInputRequired: true },
      ),
    close: async () => {
      mock.assertDone();
      await client.close();
      await entry.close();
      await mock.close();
    },
  };
}

type Outcome = CallToolResult | InputRequiredResult;

function question(outcome: Outcome): { state: string; asked: Record<string, unknown> } {
  assert.ok(isInputRequiredResult(outcome), JSON.stringify(outcome));
  assert.ok(outcome.requestState !== undefined);
  return { state: outcome.requestState, asked: { ...outcome.inputRequests } };
}

/** The X link of a sign-in question. */
function linkOf(outcome: Outcome): string {
  const { asked } = question(outcome);
  assert.deepEqual(Object.keys(asked), ['sign_in']);
  const { params } = asked.sign_in as { params: { mode: string; url: string } };
  assert.equal(params.mode, 'url');
  return params.url;
}

function done(outcome: Outcome): CallToolResult {
  assert.ok(!isInputRequiredResult(outcome), 'the call asked instead of finishing');
  return outcome;
}

function succeeded(outcome: Outcome): void {
  const result = done(outcome);
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
}

function errorOf(outcome: Outcome): {
  kind: string;
  message: string;
  confirmation?: string;
  sign_in?: string;
} {
  const result = done(outcome);
  assert.equal(result.isError, true, JSON.stringify(result.content));
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return (JSON.parse(block.text) as { error: ReturnType<typeof errorOf> }).error;
}

const confirmed = (state: string, action = 'accept'): Answer => ({
  state,
  responses: { confirm: { action, ...(action === 'accept' ? { content: {} } : {}) } },
});
const signedIn = (state: string, action = 'accept'): Answer => ({
  state,
  responses: { sign_in: { action } },
});

function interceptDm(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hello"}',
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
}

/** One read of a post; the field list of the query is pinned in test/tools/posts.test.ts. */
function interceptPostGet(mock: MockHttp): void {
  mock.pool
    .intercept({ path: (path) => path.startsWith('/2/tweets?'), method: 'GET' })
    .reply(200, loadFixture<Record<string, unknown>>('posts/two-posts.json'));
}

function interceptToken(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/oauth2/token',
      method: 'POST',
      body: (body) => /code=the-code/.test(body),
    })
    .reply(200, {
      access_token: 'fresh-access',
      refresh_token: 'fresh-refresh',
      expires_in: 7200,
      token_type: 'bearer',
    });
}

function interceptPost(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/tweets',
      method: 'POST',
      headers: { authorization: 'Bearer fresh-access' },
    })
    .reply(201, { data: { id: '1', text: 'hello' } });
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
// Wait for the gate to read the in-memory token store, then let its promise chain
// settle before sending the next round. Transport delivery can take multiple turns.
async function delivered(
  store: ReturnType<typeof inMemoryTokenStore>,
  before: number,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (store.loadCount() === before) {
    assert.ok(Date.now() < deadline, 'the sign-in gate did not read the token store');
    await settle();
  }
  await settle();
}

// --- Serving both revisions --------------------------------------------------------------

test('MODERN-1: a 2026-07-28 client discovers the server, lists and calls without initialize', async () => {
  const h = await harness();
  assert.equal(h.client.getNegotiatedProtocolVersion(), MODERN);
  assert.equal((await h.client.listTools()).tools.length, 49);
  assert.equal((await h.client.listPrompts()).prompts.length, PROMPTS.length);
  assert.match(h.client.getInstructions() ?? '', /X \(Twitter\)/);
  const bad = await h.client.callTool({ name: 'x_post_get', arguments: { nope: 1 } });
  assert.equal(errorOf(bad).kind, 'validation');
  await h.close();
});

test('MODERN-1: the tool list is the same on both revisions and is never shared between users', async () => {
  const modern = await harness();
  const legacy = await harness({ negotiation: { mode: 'legacy' } });
  assert.equal(legacy.client.getNegotiatedProtocolVersion(), '2025-11-25');
  const list = await modern.client.listTools();
  assert.deepEqual(list.tools, (await legacy.client.listTools()).tools);
  const hints = list as { ttlMs?: number; cacheScope?: string };
  assert.ok(hints.cacheScope === undefined || hints.cacheScope === 'private');
  assert.ok((hints.ttlMs ?? 0) === 0);
  await modern.close();
  await legacy.close();
});

test('MODERN-2: a client that probes and then falls back is served on 2025-11-25 with the same state', async () => {
  const mock = mockHttp();
  const composition = composeServer(parseConfig(userContextEnv({})), {
    dispatcher: mock.dispatcher,
    tokens: userTokenStore(),
  });
  let built = 0;
  const [near, far] = InMemoryTransport.createLinkedPair();
  const entry = serveStdio(
    () => {
      built += 1;
      return composition.createServer();
    },
    { transport: far },
  );
  const replies = new Map<unknown, Record<string, unknown>>();
  near.onmessage = (message) => {
    if ('id' in message) replies.set(message.id, message);
  };
  await near.start();
  await near.send({ jsonrpc: '2.0', id: 'probe', method: 'server/discover', params: {} });
  await near.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'prober', version: '0' },
    },
  });
  await near.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await near.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  while (!replies.has(2)) await settle();
  assert.ok(replies.has('probe'), 'the probe is answered');
  assert.equal(
    (replies.get(1)?.result as { protocolVersion: string }).protocolVersion,
    '2025-11-25',
  );
  assert.equal((replies.get(2)?.result as { tools: unknown[] }).tools.length, 49);
  assert.ok(built >= 1);
  await entry.close();
  await mock.close();
});

test('MODERN-12: a 2025-11-25 client behind the same entry is still asked while the call waits', async () => {
  const h = await harness({ env: CONFIRM_DM, negotiation: { mode: 'legacy' } });
  let asked = 0;
  h.client.setRequestHandler('elicitation/create', (): ElicitResult => {
    asked += 1;
    return { action: 'accept', content: {} };
  });
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM));
  assert.equal(asked, 1);
  await h.close();
});

// --- Confirmation ------------------------------------------------------------------------

test('MODERN-3: the SDK client answers the question by itself and the write is sent once', async () => {
  const h = await harness({ env: CONFIRM_DM });
  const messages: string[] = [];
  h.client.setRequestHandler('elicitation/create', (request): ElicitResult => {
    messages.push(request.params.message);
    return { action: 'accept', content: {} };
  });
  interceptDm(h.mock);
  const result = await h.client.callTool({ name: 'x_dm_send', arguments: DM });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? '', /x_dm_send/);
  await h.close();
});

test('MODERN-3/MODERN-7: the question charges nothing, writes no audit line and holds no write slot; the accepted retry does all three', async () => {
  const h = await harness({
    env: { ...CONFIRM_DM, X_MCP_AUDIT_FILE: '/unused', X_MCP_WRITE_LIMITS: 'write:dm=1/h' },
  });
  const { state, asked } = question(await h.round('x_dm_send', DM));
  assert.deepEqual(Object.keys(asked), ['confirm']);
  assert.equal(h.composition.budget.total(), 0);
  assert.equal(h.audit.length, 0);
  assert.equal(
    h.writes.reduce((sum, entry) => sum + entry.n, 0),
    0,
  );
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, confirmed(state)));
  assert.ok(h.composition.budget.total() > 0);
  assert.deepEqual(
    h.audit.map((event) => event.outcome),
    ['ok'],
  );
  assert.equal(
    h.writes.reduce((sum, entry) => sum + entry.n, 0),
    1,
  );
  await h.close();
});

for (const [action, refusal] of [
  ['decline', 'declined'],
  ['cancel', 'cancelled'],
  ['something-else', 'cancelled'],
] as const) {
  test(`MODERN-4: "${action}" refuses with confirmation "${refusal}" and uses the question up`, async () => {
    const h = await harness({ env: CONFIRM_DM });
    const { state } = question(await h.round('x_dm_send', DM));
    if (action === 'something-else') {
      // Not a valid answer: whoever rejects it, nothing may be sent.
      const outcome = await h
        .round('x_dm_send', DM, confirmed(state, action))
        .catch((err: unknown) => err);
      if (!(outcome instanceof ProtocolError)) {
        assert.equal(errorOf(outcome as Outcome).confirmation, refusal);
      }
    } else {
      const refused = errorOf(await h.round('x_dm_send', DM, confirmed(state, action)));
      assert.equal(refused.confirmation, refusal);
      const again = errorOf(await h.round('x_dm_send', DM, confirmed(state)));
      assert.equal(again.confirmation, 'stale', 'a later "yes" does not revive it');
    }
    assert.equal(h.composition.budget.total(), 0);
    await h.close();
  });
}

test('MODERN-4: an answer after five minutes is a timeout; one just before it counts', async () => {
  const h = await harness({ env: CONFIRM_DM });
  const late = question(await h.round('x_dm_send', DM));
  h.clock.advance(CONFIRM_TIMEOUT_MS);
  assert.equal(
    errorOf(await h.round('x_dm_send', DM, confirmed(late.state))).confirmation,
    'timeout',
  );
  assert.equal(h.composition.budget.total(), 0);
  const inTime = question(await h.round('x_dm_send', DM));
  h.clock.advance(CONFIRM_TIMEOUT_MS - 1);
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, confirmed(inTime.state)));
  await h.close();
});

test('MODERN-5: a "yes" without a state asks again; a state without an answer repeats the same question', async () => {
  const h = await harness({ env: CONFIRM_DM });
  question(await h.round('x_dm_send', DM, { responses: { confirm: { action: 'accept' } } }));
  const first = question(await h.round('x_dm_send', DM));
  const repeated = question(await h.round('x_dm_send', DM, { state: first.state }));
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, confirmed(repeated.state)));
  // Same question, so the first copy is used up too.
  const reused = errorOf(await h.round('x_dm_send', DM, confirmed(first.state)));
  assert.equal(reused.confirmation, 'stale');
  await h.close();
});

test('MODERN-5: an altered, invented or other-process state is refused before any handler', async () => {
  const h = await harness({ env: CONFIRM_DM });
  const other = await harness({ env: CONFIRM_DM });
  const { state } = question(await h.round('x_dm_send', DM));
  const foreign = question(await other.round('x_dm_send', DM)).state;
  const middle = Math.floor(state.length / 2);
  const altered =
    state.slice(0, middle) + (state[middle] === 'A' ? 'B' : 'A') + state.slice(middle + 1);
  for (const forged of [altered, 'made-up', foreign]) {
    await assert.rejects(
      h.round('x_dm_send', DM, confirmed(forged)),
      (err: unknown) => err instanceof ProtocolError && err.code === -32602,
    );
  }
  assert.equal(h.composition.budget.total(), 0);
  await h.close();
  await other.close();
});

test('MODERN-5: an answer counts for its own arguments and tool only', async () => {
  const h = await harness({
    env: { X_MCP_CONFIRM_WRITES: 'write:dm,write:content' },
  });
  for (const [name, args] of [
    ['x_dm_send', { ...DM, text: 'something else' }],
    ['x_dm_send', { ...DM, participant: '778' }],
    ['x_post_create', POST],
  ] as const) {
    const { state } = question(await h.round('x_dm_send', DM));
    assert.equal(errorOf(await h.round(name, args, confirmed(state))).confirmation, 'stale', name);
    // The mismatch used it up: the original call has to be confirmed again as well.
    assert.equal(
      errorOf(await h.round('x_dm_send', DM, confirmed(state))).confirmation,
      'stale',
      name,
    );
  }
  // The order of the keys is not a difference.
  const { state } = question(await h.round('x_dm_send', DM));
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', { text: 'hello', participant: '777' }, confirmed(state)));
  await h.close();
});

test('MODERN-6: two parallel retries with one answer send one write', async () => {
  const h = await harness({ env: CONFIRM_DM });
  const { state } = question(await h.round('x_dm_send', DM));
  interceptDm(h.mock); // one: a second request would fail loudly
  const outcomes = await Promise.all([
    h.round('x_dm_send', DM, confirmed(state)),
    h.round('x_dm_send', DM, confirmed(state)),
  ]);
  const refusals = outcomes.map(done).filter((result) => result.isError === true);
  assert.equal(refusals.length, 1);
  assert.equal(errorOf(refusals[0] as CallToolResult).confirmation, 'stale');
  await h.close();
});

test('MODERN-6: the oldest open question is dropped at the cap; the newest still counts', async () => {
  const h = await harness({ env: CONFIRM_DM });
  const states: string[] = [];
  for (let i = 0; i <= OPEN_QUESTIONS_CAP; i += 1) {
    states.push(question(await h.round('x_dm_send', DM)).state);
  }
  const at = (index: number): Answer => confirmed(states[index] ?? '');
  assert.equal(errorOf(await h.round('x_dm_send', DM, at(0))).confirmation, 'stale');
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, at(1)));
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, at(OPEN_QUESTIONS_CAP)));
  await h.close();
});

test('MODERN-8: a request without form elicitation is refused, or runs unconfirmed under "proceed"', async () => {
  const refuse = await harness({ env: CONFIRM_DM, capabilities: {} });
  assert.equal(errorOf(await refuse.round('x_dm_send', DM)).confirmation, 'unavailable');
  assert.equal(refuse.composition.budget.total(), 0);
  await refuse.close();

  const env = { ...CONFIRM_DM, X_MCP_CONFIRM_FALLBACK: 'proceed' };
  const proceed = await harness({ env, capabilities: {} });
  interceptDm(proceed.mock);
  succeeded(await proceed.round('x_dm_send', DM));
  assert.equal(proceed.warnings.length, 1);
  await proceed.close();

  // A client that can ask is asked, whatever the fallback says.
  const capable = await harness({ env });
  question(await capable.round('x_dm_send', DM));
  assert.deepEqual(capable.warnings, []);
  await capable.close();
});

test('MODERN-7: a cap reached between the rounds refuses the confirmed write, nothing charged', async () => {
  const h = await harness({ env: { ...CONFIRM_DM, X_MCP_WRITE_LIMITS: 'write:dm=1/h' } });
  const first = question(await h.round('x_dm_send', DM));
  const second = question(await h.round('x_dm_send', DM));
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, confirmed(first.state)));
  const spent = h.composition.budget.total();
  const refused = errorOf(await h.round('x_dm_send', DM, confirmed(second.state)));
  assert.equal(refused.confirmation, undefined);
  assert.match(refused.message, /write:dm/);
  assert.equal(h.composition.budget.total(), spent);
  await h.close();
});

// --- Sign-in -----------------------------------------------------------------------------

test('CONFIRM-11: "after-read" is read on every round: a read opens the question, the answer sends', async () => {
  const h = await harness({ env: { X_MCP_CONFIRM_WRITES: 'after-read' } });
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM));
  interceptPostGet(h.mock);
  succeeded(await h.round('x_post_get', { ids: ['1'] }));
  const { state } = question(await h.round('x_dm_send', DM));
  // The retry runs the whole pipeline again and is still covered: a "no" refuses it.
  assert.equal(
    errorOf(await h.round('x_dm_send', DM, confirmed(state, 'decline'))).confirmation,
    'declined',
  );
  const again = question(await h.round('x_dm_send', DM));
  interceptDm(h.mock);
  succeeded(await h.round('x_dm_send', DM, confirmed(again.state)));
  await h.close();
});

test('CONFIRM-11: a client cannot answer ahead: after a read an answer without a question asks', async () => {
  const h = await harness({ env: { X_MCP_CONFIRM_WRITES: 'after-read' } });
  interceptPostGet(h.mock);
  succeeded(await h.round('x_post_get', { ids: ['1'] }));
  question(await h.round('x_dm_send', DM, { ...confirmed(''), state: undefined }));
  await h.close();
});

const SIGN_IN = { X_MCP_SIGN_IN: '1' };

test('MODERN-9: the sign-in outlives its call: the retry finds the redirect already done', async () => {
  const h = await harness({ env: SIGN_IN, signedOut: true });
  const asked = await h.round('x_post_create', POST);
  const link = linkOf(asked);
  assert.equal(new URL(link).host, 'x.com');
  assert.equal(h.listening(), 1, 'no call is waiting, the listener is');
  assert.equal(h.composition.budget.total(), 0);
  interceptToken(h.mock);
  interceptPost(h.mock);
  h.redirect(link);
  while (h.listening() > 0) await settle();
  succeeded(await h.round('x_post_create', POST, signedIn(question(asked).state)));
  assert.equal((await h.store.load())?.access_token, 'fresh-access');
  await h.close();
});

test('MODERN-9: an accept waits for the redirect; other calls get the same link before it and wait after it', async () => {
  const h = await harness({ env: SIGN_IN, signedOut: true });
  const asked = await h.round('x_post_create', POST);
  const link = linkOf(asked);
  assert.equal(linkOf(await h.round('x_post_create', { text: 'other' })), link);
  assert.equal(h.listening(), 1);

  interceptToken(h.mock);
  interceptPost(h.mock);
  interceptPost(h.mock);
  const beforeRetry = h.store.loadCount();
  const retry = h.round('x_post_create', POST, signedIn(question(asked).state));
  await delivered(h.store, beforeRetry);
  const beforeJoin = h.store.loadCount();
  const joined = h.round('x_post_create', POST);
  await delivered(h.store, beforeJoin);
  h.redirect(link);
  succeeded(await retry);
  succeeded(await joined);
  assert.equal(h.listening(), 0);
  await h.close();
});

for (const [action, refusal] of [
  ['decline', 'declined'],
  ['cancel', 'cancelled'],
] as const) {
  test(`MODERN-10: "${action}" closes the listener with sign_in "${refusal}"; a later call may ask again`, async () => {
    const h = await harness({ env: SIGN_IN, signedOut: true });
    const asked = await h.round('x_post_create', POST);
    const answer = signedIn(question(asked).state, action);
    assert.equal(errorOf(await h.round('x_post_create', POST, answer)).sign_in, refusal);
    assert.equal(h.listening(), 0);
    // The same answer again is told how it ended, not asked a new question.
    assert.equal(errorOf(await h.round('x_post_create', POST, answer)).sign_in, refusal);
    assert.notEqual(linkOf(await h.round('x_post_create', POST)), linkOf(asked));
    assert.equal(h.composition.budget.total(), 0);
    await h.close();
  });
}

test('MODERN-10: a request without URL elicitation keeps the "run authorize" error', async () => {
  const h = await harness({
    env: SIGN_IN,
    signedOut: true,
    capabilities: { elicitation: { form: {} } },
  });
  const refused = errorOf(await h.round('x_post_create', POST));
  assert.equal(refused.sign_in, undefined);
  assert.match(refused.message, /authorize/);
  assert.equal(h.listening(), 0);
  await h.close();
});

test('MODERN-11: sign-in and then confirmation in one call; no secret passes through the client', async () => {
  const h = await harness({
    env: { ...SIGN_IN, X_MCP_CONFIRM_WRITES: 'write:content', X_MCP_CLIENT_SECRET: 'app-secret' },
    signedOut: true,
  });
  const seen: unknown[] = [];
  const first = await h.round('x_post_create', POST);
  const link = linkOf(first);
  interceptToken(h.mock);
  h.redirect(link);
  const second = await h.round('x_post_create', POST, signedIn(question(first).state));
  const { state, asked } = question(second);
  assert.deepEqual(Object.keys(asked), ['confirm']);
  interceptPost(h.mock);
  const last = await h.round('x_post_create', POST, confirmed(state));
  succeeded(last);
  seen.push(first, second, last);
  for (const secret of ['app-secret', 'the-code', 'fresh-access', 'fresh-refresh']) {
    assert.ok(!JSON.stringify(seen).includes(secret), secret);
  }
  await h.close();
});

test('MODERN-11: the state of one kind of question does not answer the other', async () => {
  const h = await harness({
    env: { ...SIGN_IN, X_MCP_CONFIRM_WRITES: 'write:content' },
    signedOut: true,
  });
  const asked = await h.round('x_post_create', POST);
  const { state } = question(asked);
  // The human only signed in: a "confirm" sent along with it confirms nothing.
  interceptToken(h.mock);
  h.redirect(linkOf(asked));
  const next = await h.round('x_post_create', POST, {
    state,
    responses: { sign_in: { action: 'accept' }, confirm: { action: 'accept', content: {} } },
  });
  assert.deepEqual(Object.keys(question(next).asked), ['confirm']);
  assert.equal(h.composition.budget.total(), 0);
  await h.close();
});

// --- The digest --------------------------------------------------------------------------

test('MODERN-5: canonicalJson ignores key order and absent keys, and nothing else', () => {
  assert.equal(
    canonicalJson({ b: [1, 'x', null], a: { d: true, c: undefined } }),
    '{"a":{"d":true},"b":[1,"x",null]}',
  );
  assert.notEqual(canonicalJson(['a', 'b']), canonicalJson(['b', 'a']));
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: '1' }));
  assert.notEqual(canonicalJson({ a: null }), canonicalJson({}));
  assert.equal(canonicalJson(Object.create(null)), '{}');
  for (const flattened of [new Set([1]), new Date(0), new Map(), NaN, Infinity, undefined, 1n]) {
    assert.throws(() => canonicalJson({ a: [flattened] }), TypeError);
  }
});
