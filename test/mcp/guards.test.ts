// The write check seam end to end (docs/07 GUARD-*), and the shipped secret scan (SCAN-*): test-only guards registered through the
// same list mechanism as a shipped one, the real composition, a real SDK client, on both
// protocol revisions. The network is the undici MockAgent: a request without an interceptor
// fails loudly, and every refusal also asserts that no request line was logged.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Client,
  InMemoryTransport,
  isInputRequiredResult,
  specTypeSchemas,
  withInputRequired,
} from '@modelcontextprotocol/client';
import type {
  CallToolResult,
  ElicitResult,
  InputRequiredResult,
} from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import { policyError } from '../../src/core/errors.js';
import type { WriteGuardFactory } from '../../src/core/guards/guard.js';
import { WRITE_GUARDS } from '../../src/core/guards/index.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import { composeServer } from '../../src/mcp/compose.js';
import {
  inMemoryTokenStore,
  loadFixture,
  mockHttp,
  userContextEnv,
  userTokenStore,
} from '../helpers/index.js';
import type { InMemoryTokenStore } from '../helpers/index.js';

const REVISIONS = ['2025-11-25', '2026-07-28'] as const;
type Revision = (typeof REVISIONS)[number];
const ROUND_RESULT = withInputRequired(specTypeSchemas.CallToolResult);
const WORD = 'forbidden-word';
const DM = { participant: '777', text: 'hello' };

/** Needs `outbound`: refuses a text that contains the word. */
const wordGuard: WriteGuardFactory = () => ({
  id: 'test-word',
  applies: () => true,
  check: (_tool, _input, facts) =>
    facts.outbound?.texts.some((text) => text.includes(WORD)) === true
      ? policyError('The text contains a word the operator does not allow.')
      : undefined,
});

/** Does not need `outbound`: refuses by tool while the switch is on. */
function switchGuard(state: { on: boolean }): WriteGuardFactory {
  return () => ({
    id: 'test-switch',
    applies: (tool) => tool.policy.startsWith('write:'),
    check: () => (state.on ? policyError('Writes are switched off.') : undefined),
  });
}

interface Options {
  readonly guards?: readonly WriteGuardFactory[];
  readonly env?: Record<string, string>;
  readonly signedOut?: boolean;
  /** The account id recorded beside the token (`X_MCP_EXPECT_USER`). */
  readonly account?: string;
}

/** Signed in, signed out, or signed in with a recorded account. */
async function tokensFor({ signedOut, account }: Options): Promise<InMemoryTokenStore> {
  if (signedOut === true) return inMemoryTokenStore(null);
  const store = userTokenStore();
  const pair = await store.load();
  if (account === undefined || pair === null) return store;
  return inMemoryTokenStore({ ...pair, account: { id: account, username: 'someone' } });
}

async function harness(revision: Revision, options: Options = {}) {
  const mock = mockHttp();
  const audit: AuditEvent[] = [];
  const writes: WriteCountEntry[] = [];
  const lines: string[] = [];
  const effects = { asked: 0, listened: 0 };
  const composition = composeServer(
    parseConfig(
      userContextEnv({
        X_MCP_POLICY: 'full',
        X_MCP_POLICY_ALLOW: 'write:dm',
        X_MCP_AUDIT_FILE: '/unused/audit.jsonl',
        X_MCP_WRITE_LIMITS: 'write:content=100/h,write:dm=100/h',
        X_MCP_CONFIRM_WRITES: 'write:dm,write:content',
        X_MCP_SIGN_IN: '1',
        ...options.env,
      }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: await tokensFor(options),
      listen: (_host, port) => {
        effects.listened += 1;
        return Promise.resolve({ port, close: () => Promise.resolve() });
      },
      auditSink: { record: (event) => audit.push(event) },
      writeCounterStore: {
        readNew: () => ({ reset: false, entries: [] }),
        append: (entry) => {
          writes.push(entry);
        },
      },
      warn: () => undefined,
      logSink: (line) => lines.push(line),
      writeGuards: options.guards ?? [wordGuard],
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const entry = serveStdio(() => composition.createServer(), { transport: serverTransport });
  const client = new Client(
    { name: 'guards-test', version: '0.0.0' },
    {
      capabilities: { elicitation: { form: {}, url: {} } },
      versionNegotiation: { mode: revision === '2025-11-25' ? 'legacy' : 'auto' },
    },
  );
  client.setRequestHandler('elicitation/create', (): ElicitResult => {
    effects.asked += 1;
    return { action: 'accept', content: {} };
  });
  await client.connect(clientTransport);
  assert.equal(client.getNegotiatedProtocolVersion(), revision);

  return {
    client,
    composition,
    mock,
    audit,
    writes,
    lines,
    effects,
    /** One `tools/call`; on 2026-07-28 a question comes back as the result. */
    call: (name: string, args: object, state?: string) =>
      client.request(
        {
          method: 'tools/call',
          params: {
            name,
            arguments: { ...args },
            ...(state === undefined
              ? {}
              : {
                  requestState: state,
                  inputResponses: { confirm: { action: 'accept', content: {} } },
                }),
          },
        },
        ROUND_RESULT,
        { allowInputRequired: true },
      ),
    /** Zero requests, charge, write slot, question and sign-in. */
    nothingHappened: () => {
      assert.equal(composition.budget.total(), 0, 'nothing charged');
      assert.deepEqual(writes, [], 'no write-rate slot taken');
      assert.deepEqual(effects, { asked: 0, listened: 0 }, 'nobody asked, no sign-in started');
      assert.ok(!lines.some((line) => line.includes('"path"')), 'no request line');
    },
    close: async () => {
      mock.assertDone();
      await client.close();
      await entry.close();
      await mock.close();
    },
  };
}

type Outcome = CallToolResult | InputRequiredResult;

function refused(outcome: Outcome): { kind: string; message: string; check?: string } {
  assert.ok(!isInputRequiredResult(outcome), 'the refused call opened a question');
  assert.equal(outcome.isError, true, JSON.stringify(outcome.content));
  const block = outcome.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  assert.ok(!block.text.includes(WORD), 'the refused text is not echoed');
  return (JSON.parse(block.text) as { error: ReturnType<typeof refused> }).error;
}

const WITH_WORD: readonly (readonly [string, object])[] = [
  ['x_post_create', { text: `a ${WORD}` }],
  ['x_post_create', { text: 'a', poll: { options: ['yes', WORD], duration_minutes: 60 } }],
  ['x_thread_create', { posts: ['fine', { text: `then ${WORD}` }] }],
  ['x_dm_send', { ...DM, text: WORD }],
  ['x_article_draft_create', { title: 'fine', blocks: [{ text: WORD }] }],
];

for (const revision of REVISIONS) {
  test(`GUARD-1/GUARD-2: a refused write has no effect at all (${revision})`, async () => {
    for (const signedOut of [false, true]) {
      const h = await harness(revision, { signedOut });
      for (const [tool, args] of WITH_WORD) {
        const error = refused(await h.call(tool, args));
        assert.equal(error.kind, 'policy');
        assert.equal(error.check, 'test-word');
        assert.match(error.message, /local write check "test-word"/);
      }
      h.nothingHappened();
      assert.equal(h.audit.length, WITH_WORD.length);
      for (const event of h.audit) {
        assert.equal(event.outcome, 'refused');
        assert.equal(event.error, 'policy');
        assert.equal(event.check, 'test-word');
        assert.equal(event.cost_usd, 0);
      }
      assert.ok(!JSON.stringify([h.audit, h.lines]).includes(WORD), 'never logged');
      await h.close();
    }
  });

  test(`GUARD-7: a dry run reports the refusal instead of a quote (${revision})`, async () => {
    const h = await harness(revision);
    for (const [tool, args] of WITH_WORD) {
      if (tool === 'x_article_draft_create') continue; // no dry run on this tool
      assert.equal(refused(await h.call(tool, { ...args, dry_run: true })).check, 'test-word');
    }
    h.nothingHappened();
    assert.ok(h.audit.every((event) => event.outcome === 'refused'));
    const quoted = await h.call('x_dm_send', { ...DM, dry_run: true });
    assert.ok(!isInputRequiredResult(quoted) && quoted.isError !== true);
    await h.close();
  });

  test(`GUARD-8: a guard without outbound covers every write tool and no read (${revision})`, async () => {
    const h = await harness(revision, { guards: [wordGuard, switchGuard({ on: true })] });
    assert.equal(
      refused(await h.call('x_like_set', { post: '1', action: 'like' })).check,
      'test-switch',
    );
    assert.equal(refused(await h.call('x_dm_send', DM)).check, 'test-switch');
    assert.equal(refused(await h.call('x_dm_send', { ...DM, text: WORD })).check, 'test-word');
    h.nothingHappened();
    const read = await h.call('x_auth_status', {});
    assert.ok(!isInputRequiredResult(read) && read.isError !== true);
    await h.close();
  });

  test(`GUARD-9: the account pin stands in front of the checks, not around them (${revision})`, async () => {
    for (const id of ['42', '43']) {
      const h = await harness(revision, { env: { X_MCP_EXPECT_USER: '42' }, account: id });
      const error = refused(await h.call('x_dm_send', { ...DM, text: WORD }));
      // The expected account reaches the check; another one is refused before it.
      assert.equal(error.kind, id === '42' ? 'policy' : 'auth');
      assert.equal(error.check, id === '42' ? 'test-word' : undefined);
      h.nothingHappened();
      await h.close();
    }
  });
}

test('GUARD-10: a call confirmed in a round is checked again when it comes back', async () => {
  const state = { on: false };
  const h = await harness('2026-07-28', { guards: [switchGuard(state)] });
  const asked = await h.call('x_dm_send', DM);
  assert.ok(isInputRequiredResult(asked) && asked.requestState !== undefined);
  // The question gave its write-rate slot back; from here on nothing may move.
  assert.equal(
    h.writes.reduce((sum, entry) => sum + entry.n, 0),
    0,
  );
  h.writes.length = 0;
  state.on = true;
  assert.equal(refused(await h.call('x_dm_send', DM, asked.requestState)).check, 'test-switch');
  h.nothingHappened();

  state.on = false;
  h.mock.pool
    .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  const again = await h.call('x_dm_send', DM, asked.requestState);
  // The refusal came before the answer was read, so the human's yes still counts.
  assert.ok(!isInputRequiredResult(again) && again.isError !== true, JSON.stringify(again));
  assert.equal(h.writes.length, 1);
  await h.close();
});

// --- Q67: the outgoing secret scan, through the shipped guard list --------------------------

/** The pattern an operator set, and a text that contains it in another case. */
const PATTERN = 'Project-Falcon';
const LEAK = 'about PROJECT-falcon today';
const KEY_BLOCK = `${'-'.repeat(5)}BEGIN ${['PRIVATE', 'KEY'].join(' ')}${'-'.repeat(5)} fake-body`;
const SCAN_ENV = { X_MCP_BLOCK_PATTERNS: `@builtin,${PATTERN}` };

for (const revision of REVISIONS) {
  test(`SCAN-8: a refused text costs nothing and is written nowhere (${revision})`, async () => {
    const h = await harness(revision, { guards: WRITE_GUARDS, env: SCAN_ENV });
    const calls: readonly (readonly [string, object, RegExp])[] = [
      ['x_post_create', { text: LEAK }, /"text" matches operator pattern 2/],
      ['x_post_create', { text: LEAK, dry_run: true }, /operator pattern 2/],
      ['x_thread_create', { posts: ['fine', KEY_BLOCK] }, /"posts\[1\]" matches a private key/],
      ['x_dm_send', { ...DM, text: KEY_BLOCK }, /a private key block/],
      ['x_list_create', { name: 'n', description: LEAK }, /"description" matches/],
      ['x_list_update', { list_id: '1', name: PATTERN }, /"name" matches/],
      ['x_bookmark_folder_create', { name: PATTERN }, /"name" matches/],
      ['x_media_upload', { path: 'a.png', alt_text: LEAK }, /"alt_text" matches/],
    ];
    const answers: unknown[] = [];
    for (const [tool, args, rule] of calls) {
      const error = refused(await h.call(tool, args));
      assert.equal(error.kind, 'policy', tool);
      assert.equal(error.check, 'secret-scan', tool);
      assert.match(error.message, rule);
      answers.push(error);
    }
    h.nothingHappened();
    assert.equal(h.audit.length, calls.length);
    assert.ok(h.audit.every((e) => e.outcome === 'refused' && e.check === 'secret-scan'));
    const written = JSON.stringify([answers, h.audit, h.lines]);
    assert.ok(!/falcon|fake-body|BEGIN/i.test(written), 'neither the text nor the pattern');
    await h.close();
  });
}

test('SCAN-1: with the setting unset, the same text is sent and the surface is the same', async () => {
  const off = await harness('2025-11-25', { guards: WRITE_GUARDS });
  const on = await harness('2025-11-25', { guards: WRITE_GUARDS, env: SCAN_ENV });
  assert.equal(
    JSON.stringify((await off.client.listTools()).tools),
    JSON.stringify((await on.client.listTools()).tools),
  );
  off.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: JSON.stringify({ text: KEY_BLOCK }) })
    .reply(201, { data: { id: '1', text: 'x' } });
  const sent = await off.call('x_post_create', { text: KEY_BLOCK });
  assert.ok(!isInputRequiredResult(sent) && sent.isError !== true, JSON.stringify(sent));
  await off.close();
  await on.close();
});

test('SCAN-7: the write tools without outbound are the ones that send no free text', async () => {
  const h = await harness('2025-11-25');
  const silent = h.composition.registry
    .all()
    .filter((tool) => !tool.policy.startsWith('read:') && tool.outbound === undefined)
    .map((tool) => tool.name)
    .sort();
  // A new write tool lands here: give it `outbound`, or list it once it carries no text.
  assert.deepEqual(silent, [
    'x_article_publish',
    'x_block_set',
    'x_bookmark_set',
    'x_follow_set',
    'x_like_set',
    'x_list_delete',
    'x_list_follow_set',
    'x_list_member_set',
    'x_list_pin_set',
    'x_mute_set',
    'x_post_delete',
    'x_post_hide_reply',
    'x_repost_set',
  ]);
  await h.close();
});

test('GUARD-5: without a configured guard the surface and a write are unchanged', async () => {
  const none = await harness('2025-11-25', { guards: [] });
  const some = await harness('2025-11-25');
  assert.equal(
    JSON.stringify((await none.client.listTools()).tools),
    JSON.stringify((await some.client.listTools()).tools),
  );
  none.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '1', text: WORD } });
  const sent = await none.call('x_post_create', { text: WORD });
  assert.ok(!isInputRequiredResult(sent) && sent.isError !== true, JSON.stringify(sent));
  assert.equal(none.audit[0]?.outcome, 'ok');
  assert.ok(!('check' in (none.audit[0] ?? {})));
  await none.close();
  await some.close();
});
