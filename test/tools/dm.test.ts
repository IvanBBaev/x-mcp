// Tests for the dm package (T-305): x_dm_events_list / x_dm_conversation_events_list /
// x_dm_participant_events_list / x_dm_send. Each network test builds a REAL http client
// (api/http) over an undici MockAgent and drives the handler end to end. Interceptors pin
// exact paths, methods, queries, and JSON bodies, so they stub AND assert the wire
// contract. Policy gating (POL-3/POL-4) is exercised through the policy engine's public
// API against the real ToolDefs — enforcement lives in core/policy, the tools only
// declare their cells.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

import { mapHttpError } from '../../src/api/errors.js';
import { WRITE_AMBIGUITY, createHttpClient } from '../../src/api/http.js';
import {
  XError,
  apiError,
  forbiddenError,
  hadUnansweredAttempt,
  markUnansweredAttempt,
} from '../../src/core/errors.js';
import {
  POLICY_PRESETS,
  classifyTool,
  deniedToolError,
  isSensitiveCell,
  resolvePolicy,
  resolvePolicyStrings,
} from '../../src/core/policy.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry } from '../../src/core/registry.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import { ZERO_RESULTS_NOTE } from '../../src/core/render-shapes.js';
import type { CompactDm, Page } from '../../src/core/render-shapes.js';
import type { AnyToolDef, ToolContext } from '../../src/core/tooldef.js';
import { renderStructuredResult, toolOutputSchema } from '../../src/mcp/structured.js';
import {
  DM_BODIES_OMITTED_NOTE,
  DM_RETENTION_NOTE,
  DM_XCHAT_NOTE,
  dmTools,
  xDmConversationEventsList,
  xDmEventsList,
  xDmParticipantEventsList,
  xDmSend,
} from '../../src/tools/dm.js';

import { loadFixture, makePorts, mockHttp } from '../helpers/index.js';
import { reservation } from '../helpers/cost.js';
import type { MockHttp } from '../helpers/index.js';

/** The wrapper shape of the error fixtures under test/fixtures/. */
interface ErrorFixture {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** The DM-event projection the endpoint layer sends (must mirror api/endpoints/dm). */
const DM_PROJECTION = {
  'dm_event.fields': 'id,text,event_type,created_at,dm_conversation_id,sender_id,attachments',
  expansions: 'sender_id,attachments.media_keys',
  'user.fields': 'username,name,verified',
  'media.fields': 'type,url,preview_image_url,alt_text',
};

/** The user.fields projection the users endpoints request (must mirror api/endpoints/users). */
const USERS_PROJECTION = {
  'user.fields':
    'created_at,description,location,public_metrics,protected,url,verified,username,name',
};

/** Build a ToolContext over a real http client bound to the mock dispatcher. */
function contextFor(mock: MockHttp): ToolContext {
  const ports = makePorts({ dispatcher: mock.dispatcher });
  const http = createHttpClient({
    sleep: ports.sleep,
    random: ports.random,
    dispatcher: mock.dispatcher,
    mapError: mapHttpError,
  });
  return { ports, http };
}

/** A context whose invoker fails loudly — proves a handler never reached the network. */
function noHttpCtx(): ToolContext {
  return {
    ports: makePorts(),
    http: {
      send: () => Promise.reject(new Error('endpoint must not be called for invalid input')),
    },
  };
}

/**
 * A registry with permissive gates that counts budget checks (pipeline step 4), so a test
 * can prove a local refusal happens at schema validation (step 1) and is never charged.
 */
function chargeCountingRegistry(tool: AnyToolDef): { reg: Registry; budgetChecks: () => number } {
  let checks = 0;
  const reg = createRegistry([tool], {
    policy: {
      preset: 'publish',
      hideDenied: false,
      isAllowed: () => true,
      denyError: () => apiError('unused'),
    },
    budget: {
      check: () => {
        checks += 1;
      },
      reserve: () => ({ cost_usd: 0, session_total_usd: 0 }),
    },
    rateLimit: { preflight: () => {} },
  });
  return { reg, budgetChecks: () => checks };
}

// --- Contract axes ---------------------------------------------------------------

test('dmTools: the three reads share the read:dm axes; the send is write:dm (docs/03 rows)', () => {
  assert.deepEqual(dmTools, [
    xDmEventsList,
    xDmConversationEventsList,
    xDmParticipantEventsList,
    xDmSend,
  ]);
  const reads = [xDmEventsList, xDmConversationEventsList, xDmParticipantEventsList];
  for (const tool of reads) {
    assert.equal(tool.policy, 'read:dm');
    assert.equal(tool.availability, 'user-only');
    assert.deepEqual(reservation(tool), ['r:dm', 100]);
    assert.equal(tool.phase, 3);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.deepEqual([...tool.scopes], ['dm.read', 'tweet.read', 'users.read']);
  }
  assert.equal(xDmSend.policy, 'write:dm');
  assert.equal(xDmSend.availability, 'user-only');
  assert.equal(xDmSend.cost, 'w:dm');
  assert.equal(xDmSend.phase, 3);
  assert.equal(xDmSend.annotations.readOnlyHint, false);
  assert.equal(xDmSend.annotations.destructiveHint, false);
  assert.equal(xDmSend.annotations.idempotentHint, false); // two sends = two messages
  assert.deepEqual([...xDmSend.scopes], ['dm.write', 'tweet.read', 'users.read']);
});

test('DM-1: exactly the three DM-event lookups + send — no conversations-list pretense', () => {
  // v2 has no list-conversations endpoint; the package must not pretend otherwise.
  assert.deepEqual(
    dmTools.map((tool) => tool.name),
    [
      'x_dm_events_list',
      'x_dm_conversation_events_list',
      'x_dm_participant_events_list',
      'x_dm_send',
    ],
  );
  for (const tool of dmTools) {
    assert.doesNotMatch(tool.name, /conversations_list/);
    assert.doesNotMatch(tool.description, /list (of )?conversations/i);
    assert.doesNotMatch(tool.title, /list conversations/i);
  }
});

// --- x_dm_events_list ------------------------------------------------------------

test('x_dm_events_list: GET /2/dm_events renders minimized events — no bodies by default (DM-3)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/dm_events', method: 'GET', query: DM_PROJECTION })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-page.json'));

  const out = await xDmEventsList.handler({}, contextFor(mock));
  const page = out.data as Page<Record<string, unknown>>;

  // DM-3: ids, timestamps, and participants only — no `text`, no `media`.
  assert.deepEqual(page.items, [
    {
      id: '1900000000000000002',
      sender: '@dana_dm',
      created_at: '2026-07-29T10:05:00.000Z',
      conversation_id: '9-777',
    },
    {
      id: '1900000000000000001',
      sender: '@me_handle',
      created_at: '2026-07-29T10:00:00.000Z',
      conversation_id: '9-777',
    },
  ]);
  assert.equal(page.result_count, 2);
  assert.equal(out.units, 2); // COST-3: billed per DM event returned
  assert.equal(page.next_token, 'dmtok1'); // PAGE-1: response cursor surfaced verbatim
  assert.ok(page.note);
  assert.ok(page.note.includes(DM_RETENTION_NOTE)); // DM-2
  assert.ok(page.note.includes(DM_BODIES_OMITTED_NOTE)); // DM-3 opt-in hint
  assert.equal(out.summary, '2 DM event(s), more available.');
  mock.assertDone();
  await mock.close();
});

test('DM-2: the 30-day retention note is on EVERY DM read — even an empty page (REND-1)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/dm_events', method: 'GET', query: DM_PROJECTION })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-empty.json'));

  const out = await xDmEventsList.handler({}, contextFor(mock));
  const page = out.data as Page<unknown>;

  assert.equal(page.result_count, 0);
  assert.deepEqual(page.items, []);
  assert.ok(page.note);
  assert.ok(page.note.includes(ZERO_RESULTS_NOTE)); // REND-1: empty is explicit, not an error
  assert.match(page.note, /X returns at most the last 30 days of DM events/); // DM-2 verbatim
  mock.assertDone();
  await mock.close();
});

test('REND-5/DRIFT-1: a degraded event minimizes to id + sender only — no fabricated fields', async () => {
  const mock = mockHttp();
  // The event carries no created_at, no dm_conversation_id, and no user expansion: the
  // minimized item must OMIT the missing fields (never emit null/undefined placeholders)
  // and fall back to the numeric sender id for the handle.
  mock.pool.intercept({ path: '/2/dm_events', method: 'GET', query: DM_PROJECTION }).reply(200, {
    data: [{ id: '1900000000000000003', event_type: 'MessageCreate', sender_id: '777' }],
    meta: { result_count: 1 },
  });

  const out = await xDmEventsList.handler({}, contextFor(mock));
  const page = out.data as Page<Record<string, unknown>>;

  assert.deepEqual(page.items, [{ id: '1900000000000000003', sender: '777' }]);
  assert.equal(out.summary, '1 DM event(s).');
  mock.assertDone();
  await mock.close();
});

test('DM-3: include_text: true returns sanitized bodies under the REND-6 untrusted note', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/dm_events', method: 'GET', query: DM_PROJECTION })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-page.json'));

  const out = await xDmEventsList.handler({ include_text: true }, contextFor(mock));
  const page = out.data as Page<CompactDm>;

  assert.equal(page.items[0]?.text, 'All on track for Friday. Sending the checklist tomorrow.');
  assert.equal(page.items[1]?.text, 'Hey - quick check-in about the launch.');
  assert.ok(page.note);
  // REND-6: bodies and sender names are third-party content — the strongest treatment.
  assert.ok(page.note.includes(UNTRUSTED_CONTENT_NOTE));
  assert.ok(page.note.includes(DM_RETENTION_NOTE)); // DM-2 still present with bodies
  assert.ok(!page.note.includes(DM_BODIES_OMITTED_NOTE));
  mock.assertDone();
  await mock.close();
});

test('PAGE-1/PAGE-3: page_token bridges to pagination_token verbatim; max_results clamps to 100', async () => {
  const mock = mockHttp();
  // Intercept pins max_results=100 (clamped), not 250 (requested): a match proves the
  // clamp reached the wire, since undici string-compares the full sorted query.
  mock.pool
    .intercept({
      path: '/2/dm_events',
      method: 'GET',
      query: { ...DM_PROJECTION, max_results: '100', pagination_token: 'dmtok1' },
    })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-empty.json'));

  const out = await xDmEventsList.handler(
    { max_results: 250, page_token: 'dmtok1' },
    contextFor(mock),
  );
  const page = out.data as Page<unknown>;
  assert.ok(page.note);
  assert.match(page.note, /max_results adjusted to 100/); // PAGE-3 note
  mock.assertDone();
  await mock.close();
});

// --- x_dm_conversation_events_list -----------------------------------------------

test('x_dm_conversation_events_list: GET /2/dm_conversations/:id/dm_events', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/dm_conversations/9-777/dm_events', method: 'GET', query: DM_PROJECTION })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-page.json'));

  const out = await xDmConversationEventsList.handler(
    { conversation_id: '9-777' },
    contextFor(mock),
  );
  const page = out.data as Page<{ conversation_id?: string }>;
  assert.equal(page.result_count, 2);
  assert.equal(page.items[0]?.conversation_id, '9-777');
  assert.ok(page.note);
  assert.ok(page.note.includes(DM_RETENTION_NOTE)); // DM-2
  mock.assertDone();
  await mock.close();
});

test('a malformed conversation_id rejects (validation) before ANY request', async () => {
  // The stub invoker rejects loudly, so a passing test proves nothing was spent.
  for (const bad of ['not-an-id', '123-', '@dana_dm', '1-2-3']) {
    await assert.rejects(
      () => xDmConversationEventsList.handler({ conversation_id: bad }, noHttpCtx()),
      (err: unknown) => {
        assert.ok(XError.is(err));
        assert.equal(err.kind, 'validation');
        return true;
      },
    );
  }
});

// --- x_dm_participant_events_list ------------------------------------------------

test('x_dm_participant_events_list: GET /2/dm_conversations/with/:participant_id/dm_events', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/dm_events',
      method: 'GET',
      query: DM_PROJECTION,
    })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-page.json'));

  const out = await xDmParticipantEventsList.handler({ participant: '777' }, contextFor(mock));
  const page = out.data as Page<unknown>;
  assert.equal(page.result_count, 2);
  mock.assertDone();
  await mock.close();
});

test('REND-8: a @handle participant resolves to its numeric id before the DM read', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/by/username/dana_dm', method: 'GET', query: USERS_PROJECTION })
    .reply(200, { data: { id: '777', username: 'dana_dm', name: 'Dana' } });
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/dm_events',
      method: 'GET',
      query: DM_PROJECTION,
    })
    .reply(200, loadFixture<Record<string, unknown>>('dm/events-empty.json'));

  const out = await xDmParticipantEventsList.handler({ participant: '@dana_dm' }, contextFor(mock));
  assert.equal((out.data as Page<unknown>).result_count, 0);
  mock.assertDone();
  await mock.close();
});

test('participant "me" rejects (validation) before ANY request — a DM needs the OTHER user', async () => {
  await assert.rejects(
    () => xDmParticipantEventsList.handler({ participant: 'me' }, noHttpCtx()),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /OTHER user/);
      return true;
    },
  );
});

// --- x_dm_send -------------------------------------------------------------------

test('x_dm_send to a participant: POST /2/dm_conversations/with/:id/messages with the text body', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hello"}',
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));

  const out = await xDmSend.handler({ participant: '777', text: 'hello' }, contextFor(mock));
  assert.deepEqual(out.data, {
    sent: true,
    conversation_id: '9-777',
    event_id: '1900000000000000009',
  });
  assert.equal(out.summary, `Sent DM to conversation 9-777. ${DM_XCHAT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('x_dm_send to a conversation: POST /2/dm_conversations/:id/messages', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/9-777/messages',
      method: 'POST',
      body: '{"text":"see you tomorrow"}',
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));

  const out = await xDmSend.handler(
    { conversation_id: '9-777', text: 'see you tomorrow' },
    contextFor(mock),
  );
  const data = out.data as { sent: boolean; conversation_id?: string };
  assert.equal(data.sent, true);
  assert.equal(data.conversation_id, '9-777');
  mock.assertDone();
  await mock.close();
});

test('x_dm_send: a 2xx confirmation without the documented envelope still reports sent (DRIFT-1)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"ping"}',
    })
    .reply(201, {});

  const out = await xDmSend.handler({ participant: '777', text: 'ping' }, contextFor(mock));
  assert.deepEqual(out.data, { sent: true });
  assert.equal(out.summary, `Sent DM. ${DM_XCHAT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('DRIFT-1: an empty or null DM confirmation keeps the sent state and XChat note', async () => {
  for (const [path, target] of [
    ['/2/dm_conversations/with/777/messages', { participant: '777' }],
    ['/2/dm_conversations/9-777/messages', { conversation_id: '9-777' }],
  ] as const) {
    for (const body of ['', 'null']) {
      const mock = mockHttp();
      try {
        mock.pool.intercept({ path, method: 'POST' }).reply(201, body);
        const out = await xDmSend.handler({ ...target, text: 'ping' }, contextFor(mock));
        assert.deepEqual(out.data, { sent: true });
        assert.equal(out.summary, `Sent DM. ${DM_XCHAT_NOTE}`);
        mock.assertDone();
      } finally {
        await mock.close();
      }
    }
  }
});

test('DRIFT-1: malformed receipt IDs cannot invalidate a successful DM send', async () => {
  const schema: Record<string, unknown> | undefined = toolOutputSchema('x_dm_send');
  assert.ok(schema);
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const mock = mockHttp();
  try {
    for (const { data, expected, summary } of [
      {
        data: { dm_conversation_id: null, dm_event_id: '19' },
        expected: { sent: true, event_id: '19' },
        summary: 'Sent DM.',
      },
      {
        data: { dm_conversation_id: '9-777', dm_event_id: 19 },
        expected: { sent: true, conversation_id: '9-777' },
        summary: 'Sent DM to conversation 9-777.',
      },
      {
        data: { dm_conversation_id: { toString: false }, dm_event_id: '   ' },
        expected: { sent: true },
        summary: 'Sent DM.',
      },
    ]) {
      mock.pool
        .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
        .reply(201, { data });
      const out = await xDmSend.handler({ participant: '777', text: 'ping' }, contextFor(mock));
      assert.deepEqual(out.data, expected);
      assert.equal(out.summary, `${summary} ${DM_XCHAT_NOTE}`);
      const meta = { cost_usd: 0, session_total_usd: 0 };
      const verdict = validate(renderStructuredResult({ ...out, meta }).structuredContent);
      assert.ok(verdict.valid, verdict.errorMessage);
    }
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

// These four checks are validated by sendInput's schema (superRefine), which runs at
// pipeline step 1 — before the rate-limit preflight and the budget charge (step 4). Each
// test goes through the registry, not the bare handler, so a passing test proves the
// rejection happens before ANY budget check, not merely before any HTTP call.

test('x_dm_send: both targets reject before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xDmSend);
  await assert.rejects(
    () =>
      reg.call(
        'x_dm_send',
        { participant: '777', conversation_id: '9-777', text: 'hi' },
        noHttpCtx(),
      ),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /exactly ONE target/);
      return true;
    },
  );
  assert.equal(budgetChecks(), 0);
});

test('x_dm_send: no target rejects before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xDmSend);
  await assert.rejects(
    () => reg.call('x_dm_send', { text: 'hi' }, noHttpCtx()),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /conversation_id or participant/);
      return true;
    },
  );
  assert.equal(budgetChecks(), 0);
});

test('x_dm_send: a malformed conversation_id rejects before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xDmSend);
  await assert.rejects(
    () => reg.call('x_dm_send', { conversation_id: 'nope', text: 'hi' }, noHttpCtx()),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /conversation_id must be a v2 DM conversation id/);
      return true;
    },
  );
  assert.equal(budgetChecks(), 0);
});

test('REND-8: x_dm_send rejects participant "me" before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xDmSend);
  await assert.rejects(
    () => reg.call('x_dm_send', { participant: 'me', text: 'hi' }, noHttpCtx()),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /OTHER user/);
      return true;
    },
  );
  assert.equal(budgetChecks(), 0);
});

test('DM-4: sending to a non-follower / DMs-closed target is a typed forbidden with the platform reason', async () => {
  const fx = loadFixture<ErrorFixture>('dm/403-dm-not-permitted.json');
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hello?"}',
    })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });

  await assert.rejects(
    () => xDmSend.handler({ participant: '777', text: 'hello?' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'forbidden');
      // The platform reason passes through in data (DRIFT-2), never as the message itself.
      assert.match(String(err.data.platform_detail), /not authorized to send a Direct Message/);
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('NET-4: a 5xx on x_dm_send is non-retryable and says the DM may have been sent', async () => {
  const mock = mockHttp();
  // A single interceptor + assertDone proves exactly one attempt: a write never auto-retries.
  mock.pool
    .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
    .reply(503, { title: 'Service Unavailable' });

  await assert.rejects(
    () => xDmSend.handler({ participant: '777', text: 'hello?' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'api');
      assert.equal(err.data.http_status, 503);
      assert.equal(err.retryable, false);
      assert.ok(err.message.endsWith(WRITE_AMBIGUITY));
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('DM-4: the ~1,440/24-h send cap (a RATE-6-style window) is declared on the tool', () => {
  assert.match(xDmSend.description, /1,440/);
  assert.match(xDmSend.description, /24 hours/);
});

// --- Policy gating (POL-3 / POL-4) ------------------------------------------------

test('POL-3/POL-4: NO preset — including full — grants read:dm or write:dm', () => {
  for (const preset of POLICY_PRESETS) {
    const policy = resolvePolicy({ preset });
    for (const tool of dmTools) {
      assert.equal(
        classifyTool(policy, tool).allowed,
        false,
        `${tool.name} must be denied under preset "${preset}"`,
      );
    }
  }
});

test('POL-3: an explicit ALLOW override enables DM cells on any preset; DENY still wins', () => {
  // POL-4: `read:dm` is reachable on the default read-only preset only via explicit opt-in.
  const opted = resolvePolicyStrings({
    policy: 'read-only',
    allow: 'read:dm,write:dm',
  });
  assert.equal(classifyTool(opted, xDmEventsList).allowed, true);
  assert.equal(classifyTool(opted, xDmSend).allowed, true);

  // deny > allow (POL-2/3): the same cell in ALLOW and DENY stays denied, even on `full`.
  const denied = resolvePolicyStrings({ policy: 'full', allow: 'write:dm', deny: 'write:dm' });
  assert.equal(classifyTool(denied, xDmSend).allowed, false);
  assert.equal(classifyTool(denied, xDmEventsList).allowed, false); // read:dm never granted
});

test('POL-7: DM cells are SENSITIVE — a denial never names the unlock env var', () => {
  assert.equal(isSensitiveCell('read:dm'), true);
  assert.equal(isSensitiveCell('write:dm'), true);
  for (const cell of ['read:dm', 'write:dm'] as const) {
    const err = deniedToolError(cell, 'full');
    assert.doesNotMatch(err.message, /X_MCP_POLICY_ALLOW/);
    assert.match(err.message, new RegExp(cell)); // the blocked cell IS named
  }
});

// --- Input schema boundary --------------------------------------------------------

test('input schemas: empty/oversized text, unknown keys, and bad shapes all reject', () => {
  // .strict(): unknown keys are refused, not silently dropped.
  assert.equal(xDmEventsList.input.safeParse({ raw: true }).success, false);
  assert.equal(
    xDmSend.input.safeParse({ participant: '777', text: 'hi', priority: 'high' }).success,
    false,
  );

  // Text bounds: 1..10,000 characters.
  assert.equal(xDmSend.input.safeParse({ participant: '777', text: '' }).success, false);
  assert.equal(
    xDmSend.input.safeParse({ participant: '777', text: 'x'.repeat(10_001) }).success,
    false,
  );
  // Neither text nor media_id (DM-5): there is nothing to send.
  assert.equal(xDmSend.input.safeParse({ participant: '777' }).success, false);

  // Required references.
  assert.equal(xDmConversationEventsList.input.safeParse({}).success, false);
  assert.equal(xDmParticipantEventsList.input.safeParse({ participant: '' }).success, false);

  // The happy shapes parse.
  assert.equal(xDmEventsList.input.safeParse({}).success, true);
  assert.equal(
    xDmEventsList.input.safeParse({ max_results: 50, page_token: 't', include_text: true }).success,
    true,
  );
  assert.equal(
    xDmConversationEventsList.input.safeParse({ conversation_id: '9-777' }).success,
    true,
  );
  assert.equal(xDmSend.input.safeParse({ conversation_id: '9-777', text: 'ok' }).success, true);
});

test('x_dm_send schema: exactly-one-target, conversation_id shape, and "me" all pre-validate', () => {
  // Both targets: flagged on conversation_id, mirroring the handler's original priority.
  const both = xDmSend.input.safeParse({
    participant: '777',
    conversation_id: '9-777',
    text: 'hi',
  });
  assert.equal(both.success, false);
  assert.match(both.error?.issues[0]?.message ?? '', /exactly ONE target/);
  assert.deepEqual(both.error?.issues[0]?.path, ['conversation_id']);

  // No target.
  const none = xDmSend.input.safeParse({ text: 'hi' });
  assert.equal(none.success, false);
  assert.match(none.error?.issues[0]?.message ?? '', /needs a target: pass conversation_id/);
  assert.deepEqual(none.error?.issues[0]?.path, ['conversation_id']);

  // Malformed conversation_id.
  const badId = xDmSend.input.safeParse({ conversation_id: 'nope', text: 'hi' });
  assert.equal(badId.success, false);
  assert.match(
    badId.error?.issues[0]?.message ?? '',
    /conversation_id must be a v2 DM conversation id/,
  );
  assert.deepEqual(badId.error?.issues[0]?.path, ['conversation_id']);

  // A well-formed conversation_id still parses.
  assert.equal(xDmSend.input.safeParse({ conversation_id: '9-777', text: 'hi' }).success, true);

  // REND-8: participant "me" is rejected — a DM needs the OTHER user.
  const me = xDmSend.input.safeParse({ participant: 'me', text: 'hi' });
  assert.equal(me.success, false);
  assert.match(me.error?.issues[0]?.message ?? '', /OTHER user/);
  assert.deepEqual(me.error?.issues[0]?.path, ['participant']);

  // A malformed (non-"me") participant still pre-validates via classifyUserRef.
  const badHandle = xDmSend.input.safeParse({ participant: '@' /* empty handle */, text: 'hi' });
  assert.equal(badHandle.success, false);
  assert.deepEqual(badHandle.error?.issues[0]?.path, ['participant']);

  // A well-formed participant still parses.
  assert.equal(xDmSend.input.safeParse({ participant: '777', text: 'hi' }).success, true);
});

// --- DM-5: one media attachment (Q21) --------------------------------------------

/** A hand-written numeric media id, shaped like the ones x_media_upload returns. */
const MEDIA_ID = '1880000000000000001';

test('DM-5: a participant send with text and media_id carries both in the documented body', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: `{"text":"look","attachments":[{"media_id":"${MEDIA_ID}"}]}`,
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));

  const out = await xDmSend.handler(
    { participant: '777', text: 'look', media_id: MEDIA_ID },
    contextFor(mock),
  );
  assert.deepEqual(out.data, {
    sent: true,
    conversation_id: '9-777',
    event_id: '1900000000000000009',
  });
  mock.assertDone();
  await mock.close();
});

test('DM-5: a conversation send may carry media_id alone — text is optional with an attachment', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations/9-777/messages',
      method: 'POST',
      body: `{"attachments":[{"media_id":"${MEDIA_ID}"}]}`,
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));

  const out = await xDmSend.handler(
    { conversation_id: '9-777', media_id: MEDIA_ID },
    contextFor(mock),
  );
  assert.equal((out.data as { sent: boolean }).sent, true);
  mock.assertDone();
  await mock.close();
});

test('DM-5: a send with neither text nor media_id rejects before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xDmSend);
  await assert.rejects(
    () => reg.call('x_dm_send', { participant: '777' }, noHttpCtx()),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /pass text, media_id, or both/);
      return true;
    },
  );
  assert.equal(budgetChecks(), 0);
});

test('DM-5: a malformed media_id rejects before the budget charge or any HTTP', async () => {
  for (const media_id of ['', 'abc', ' 123', '12345678901234567890', '1e9', '-5']) {
    const { reg, budgetChecks } = chargeCountingRegistry(xDmSend);
    await assert.rejects(
      () => reg.call('x_dm_send', { participant: '777', text: 'hi', media_id }, noHttpCtx()),
      (err: unknown) => {
        assert.ok(XError.is(err));
        assert.equal(err.kind, 'validation');
        assert.match(err.message, /media_id must be the numeric media id/);
        return true;
      },
      `media_id ${JSON.stringify(media_id)} must be refused`,
    );
    assert.equal(budgetChecks(), 0);
  }
  // One attachment per message: an array is not a media_id.
  assert.equal(
    xDmSend.input.safeParse({ participant: '777', media_id: [MEDIA_ID, MEDIA_ID] }).success,
    false,
  );
  // The boundary: a 19-digit id parses, alone or with text.
  assert.equal(
    xDmSend.input.safeParse({ participant: '777', media_id: '1234567890123456789' }).success,
    true,
  );
  assert.equal(
    xDmSend.input.safeParse({ conversation_id: '9-777', text: 'hi', media_id: MEDIA_ID }).success,
    true,
  );
});

test('DM-5: the dry-run preview shows the attachment on both routes', () => {
  const preview = xDmSend.preview;
  assert.ok(preview !== undefined);
  const conv = preview({ conversation_id: '9-777', media_id: MEDIA_ID }, {});
  assert.deepEqual(
    conv.requests.map((r) => ({ path: r.path, body: r.body })),
    [
      {
        path: '/2/dm_conversations/9-777/messages',
        body: { attachments: [{ media_id: MEDIA_ID }] },
      },
    ],
  );
  const handle = preview({ participant: '@alice', text: 'hi', media_id: MEDIA_ID }, {});
  assert.deepEqual(
    handle.requests.map((r) => ({ path: r.path, body: r.body })),
    [
      {
        path: '/2/dm_conversations/with/<id of @alice>/messages',
        body: { text: 'hi', attachments: [{ media_id: MEDIA_ID }] },
      },
    ],
  );
});

// --- DM-6: what the X Chat cutover hides (Q45) ------------------------------------

test('DM-6: the note names the date, the condition and the limit of the DM tools', () => {
  assert.match(DM_XCHAT_NOTE, /2027-01-01 00:00 UTC/);
  assert.match(DM_XCHAT_NOTE, /1:1 chat between two accounts that both have X Chat keys/);
  assert.match(DM_XCHAT_NOTE, /neither list nor send/);
});

test('DM-6: all three reads carry the X Chat note, on empty pages and with bodies', async () => {
  const mock = mockHttp();
  const routes = [
    '/2/dm_events',
    '/2/dm_conversations/9-777/dm_events',
    '/2/dm_conversations/with/777/dm_events',
  ];
  for (const fixture of ['dm/events-empty.json', 'dm/events-page.json']) {
    for (const path of routes) {
      mock.pool
        .intercept({ path, method: 'GET', query: DM_PROJECTION })
        .reply(200, loadFixture<Record<string, unknown>>(fixture));
    }
  }
  for (const include_text of [false, true]) {
    const outs = [
      await xDmEventsList.handler({ include_text }, contextFor(mock)),
      await xDmConversationEventsList.handler(
        { conversation_id: '9-777', include_text },
        contextFor(mock),
      ),
      await xDmParticipantEventsList.handler(
        { participant: '777', include_text },
        contextFor(mock),
      ),
    ];
    for (const out of outs) {
      const page = out.data as Page<unknown>;
      assert.ok(page.note?.includes(DM_XCHAT_NOTE));
    }
  }
  mock.assertDone();
  await mock.close();
});

test('DM-6: a refused send keeps its class and data and gains the X Chat note, on both routes', async () => {
  const cases = [
    { status: 403, kind: 'forbidden' },
    { status: 404, kind: 'not-found' },
    { status: 400, kind: 'api' },
  ] as const;
  const targets = [
    { path: '/2/dm_conversations/with/777/messages', input: { participant: '777' } },
    { path: '/2/dm_conversations/9-777/messages', input: { conversation_id: '9-777' } },
  ];
  for (const { status, kind } of cases) {
    for (const { path, input } of targets) {
      const mock = mockHttp();
      mock.pool
        .intercept({ path, method: 'POST' })
        .reply(status, { title: 'Refused', detail: 'No delivery.', status, type: 'about:blank' });
      await assert.rejects(
        () => xDmSend.handler({ ...input, text: 'hi' }, contextFor(mock)),
        (err: unknown) => {
          assert.ok(XError.is(err));
          assert.equal(err.kind, kind);
          assert.equal(err.retryable, false);
          assert.equal(err.data.http_status, status);
          assert.equal(err.data.platform_detail, 'No delivery.');
          assert.ok(err.message.endsWith(` ${DM_XCHAT_NOTE}`));
          return true;
        },
      );
      mock.assertDone();
      await mock.close();
    }
  }
});

test('DM-6: errors the encrypted chat cannot explain are left as they are', async () => {
  for (const status of [401, 429, 503]) {
    const mock = mockHttp();
    mock.pool
      .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
      .reply(status, { title: 'Failed', status });
    await assert.rejects(
      () => xDmSend.handler({ participant: '777', text: 'hi' }, contextFor(mock)),
      (err: unknown) => {
        assert.ok(XError.is(err));
        assert.ok(!err.message.includes(DM_XCHAT_NOTE), `HTTP ${status}`);
        return true;
      },
    );
    await mock.close();
  }
});

test('DM-6: the note keeps the "unanswered attempt" mark the budget settlement reads', async () => {
  for (const marked of [true, false]) {
    const refusal = forbiddenError('Refused.', { fix: 'operator', data: { http_status: 403 } });
    if (marked) markUnansweredAttempt(refusal);
    const ctx: ToolContext = {
      ports: makePorts(),
      http: { send: () => Promise.reject(refusal) },
    };
    await assert.rejects(
      () => xDmSend.handler({ participant: '777', text: 'hi' }, ctx),
      (err: unknown) => {
        assert.ok(XError.is(err));
        assert.equal(err.message, `Refused. ${DM_XCHAT_NOTE}`);
        assert.equal(err.fix, 'operator');
        assert.equal(hadUnansweredAttempt(err), marked);
        return true;
      },
    );
  }
});
