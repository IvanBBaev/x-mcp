// Tests for the opt-in dm-extras package (queue Q89, docs/07 §45 DMX): `x_dm_group_create` and
// `x_dm_event_delete`. Handlers run against a REAL createHttpClient over an offline undici
// MockAgent; interceptors pin the exact path, method and JSON body, so they stub AND assert the
// wire contract. The composed-server tests use the shipped guard list and a real SDK client.
// Fixtures: test/fixtures/dm/group-created.json, event-deleted.json (hand-written, H2 pending).

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import { mapHttpError } from '../../src/api/errors.js';
import { createHttpClient } from '../../src/api/http.js';
import { INTERACTION_DELETE_USD } from '../../src/core/budget.js';
import { parseConfig } from '../../src/core/config.js';
import { XError, apiError } from '../../src/core/errors.js';
import { refuseWrite } from '../../src/core/guards/guard.js';
import { buildWriteGuards } from '../../src/core/guards/index.js';
import { OPT_IN_PACKAGES } from '../../src/core/packages.js';
import { POLICY_PRESETS } from '../../src/core/policy.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry, RegistryDeps } from '../../src/core/registry.js';
import type { AnyToolDef, ToolContext } from '../../src/core/tooldef.js';
import {
  DM_DELETE_NOTE,
  DM_GROUP_XCHAT_NOTE,
  GROUP_MAX_MEMBERS,
  dmExtrasTools,
  xDmEventDelete,
  xDmGroupCreate,
} from '../../src/tools/dm-extras.js';
import { composeServer } from '../helpers/compose.js';
import { reservation } from '../helpers/cost.js';
import {
  loadFixture,
  makePorts,
  mockHttp,
  userContextEnv,
  userTokenStore,
} from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const A = '783214';
const B = '2244994945';
const C = '1234567';
const EVENT = '1900000000000000104';
const MEDIA = '1146654567674912769';
const TEXT = 'do-not-repeat-me';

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

function noHttpCtx(): ToolContext {
  return {
    ports: makePorts(),
    http: { send: () => Promise.reject(new Error('the endpoint must not be called')) },
  };
}

/** A registry with permissive gates that counts budget checks (pipeline step 4). */
function chargeCountingRegistry(
  tool: AnyToolDef,
  extra: Partial<RegistryDeps> = {},
): { reg: Registry; budgetChecks: () => number } {
  let checks = 0;
  const reg = createRegistry([tool], {
    policy: {
      preset: 'full',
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
    ...extra,
  });
  return { reg, budgetChecks: () => checks };
}

// --- DMX-1: the package and its axes -------------------------------------------------

test('DMX-1: the package is opt-in and declares two write:dm tools with their axes', () => {
  assert.ok(OPT_IN_PACKAGES.includes('dm-extras'));
  assert.deepEqual(
    dmExtrasTools.map((tool) => tool.name),
    ['x_dm_group_create', 'x_dm_event_delete'],
  );
  for (const tool of dmExtrasTools) {
    assert.equal(tool.policy, 'write:dm');
    assert.equal(tool.availability, 'user-only');
    assert.equal(tool.phase, 3);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.match(tool.description, /^X \(Twitter\): /);
    assert.match(tool.description, /write:dm opt-in/);
  }
  assert.deepEqual([...xDmGroupCreate.scopes], ['dm.write', 'tweet.read', 'users.read']);
  assert.deepEqual([...xDmEventDelete.scopes], ['dm.read', 'dm.write']);
  assert.equal(xDmGroupCreate.annotations.destructiveHint, false);
  assert.equal(xDmEventDelete.annotations.destructiveHint, true);
  // POL-3: no preset, `full` included, grants the cell.
  for (const [preset, cells] of Object.entries(POLICY_PRESETS)) {
    assert.ok(!cells.includes('write:dm'), preset);
  }
});

test('DMX-2/DMX-4: a group create is a DM send; a delete is priced as "Interaction: Delete"', () => {
  assert.deepEqual(reservation(xDmGroupCreate, { participant_ids: [A, B], text: 'hi' }), [
    'w:dm',
    1,
  ]);
  const estimate =
    typeof xDmEventDelete.cost === 'function' ? xDmEventDelete.cost({ event_id: EVENT }) : null;
  assert.deepEqual(estimate, { class: 'w:action', usd: INTERACTION_DELETE_USD });
  assert.equal(INTERACTION_DELETE_USD, 0.01);
});

// --- DMX-2: group create ---------------------------------------------------------------

test('DMX-2: x_dm_group_create sends the documented body and returns both ids', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/dm_conversations',
      method: 'POST',
      body: JSON.stringify({
        conversation_type: 'Group',
        participant_ids: [A, B, C],
        message: { text: 'Welcome' },
      }),
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/group-created.json'));

  const out = await xDmGroupCreate.handler(
    { participant_ids: [A, B, C], text: 'Welcome' },
    contextFor(mock),
  );
  assert.deepEqual(out.data, {
    created: true,
    conversation_id: '1900000000000000100',
    event_id: '1900000000000000104',
  });
  assert.equal(
    out.summary,
    'Created group conversation 1900000000000000100 with 3 other member(s).',
  );
  mock.assertDone();
  await mock.close();
});

test('DMX-2: the first message may be one attachment alone, or text with it', async () => {
  for (const [input, message] of [
    [{ media_id: MEDIA }, { attachments: [{ media_id: MEDIA }] }],
    [
      { text: 'hi', media_id: MEDIA },
      { text: 'hi', attachments: [{ media_id: MEDIA }] },
    ],
  ] as const) {
    const mock = mockHttp();
    mock.pool
      .intercept({
        path: '/2/dm_conversations',
        method: 'POST',
        body: JSON.stringify({ conversation_type: 'Group', participant_ids: [A, B], message }),
      })
      .reply(201, loadFixture<Record<string, unknown>>('dm/group-created.json'));
    await xDmGroupCreate.handler({ participant_ids: [A, B], ...input }, contextFor(mock));
    mock.assertDone();
    await mock.close();
  }
});

test('DMX-2/DRIFT-1: a 2xx without the documented ids still reports the create', async () => {
  for (const body of ['', 'null', {}, { data: { dm_conversation_id: 42, dm_event_id: ' ' } }]) {
    const mock = mockHttp();
    mock.pool.intercept({ path: '/2/dm_conversations', method: 'POST' }).reply(201, body);
    const out = await xDmGroupCreate.handler(
      { participant_ids: [A, B], text: 'hi' },
      contextFor(mock),
    );
    assert.deepEqual(out.data, { created: true });
    assert.equal(out.summary, 'Created a group conversation with 2 other member(s).');
    mock.assertDone();
    await mock.close();
  }
});

test('DMX-2: the dry-run preview is the exact request', () => {
  const preview = xDmGroupCreate.preview;
  assert.ok(preview !== undefined);
  assert.deepEqual(preview({ participant_ids: [A, B], text: 'hi', media_id: MEDIA }, {}), {
    requests: [
      {
        method: 'POST',
        path: '/2/dm_conversations',
        body: {
          conversation_type: 'Group',
          participant_ids: [A, B],
          message: { text: 'hi', attachments: [{ media_id: MEDIA }] },
        },
        scopes: ['dm.write', 'tweet.read', 'users.read'],
      },
    ],
  });
});

test('DMX-3: locally-invalid input is refused by the schema, before the charge or any request', async () => {
  const many = Array.from({ length: GROUP_MAX_MEMBERS + 1 }, (_, i) => String(1000 + i));
  const cases: ReadonlyArray<readonly [AnyToolDef, Record<string, unknown>]> = [
    [xDmGroupCreate, { participant_ids: [A], text: 'hi' }],
    [xDmGroupCreate, { participant_ids: many, text: 'hi' }],
    [xDmGroupCreate, { participant_ids: [A, '@alice'], text: 'hi' }],
    [xDmGroupCreate, { participant_ids: [A, '1'.repeat(20)], text: 'hi' }],
    [xDmGroupCreate, { participant_ids: [A, A], text: 'hi' }],
    [xDmGroupCreate, { participant_ids: [A, B] }],
    [xDmGroupCreate, { participant_ids: [A, B], text: '' }],
    [xDmGroupCreate, { participant_ids: [A, B], text: 'x'.repeat(10_001) }],
    [xDmGroupCreate, { participant_ids: [A, B], media_id: 'abc' }],
    [xDmGroupCreate, { participant_ids: [A, B], text: 'hi', conversation_type: 'Group' }],
    [xDmEventDelete, { event_id: '' }],
    [xDmEventDelete, { event_id: 'abc' }],
    [xDmEventDelete, { event_id: '1'.repeat(20) }],
    [xDmEventDelete, { event_id: EVENT, extra: true }],
  ];
  for (const [tool, input] of cases) {
    const { reg, budgetChecks } = chargeCountingRegistry(tool);
    await assert.rejects(
      () => reg.call(tool.name, input, noHttpCtx()),
      (err: unknown) => {
        assert.ok(XError.is(err), `${tool.name} ${JSON.stringify(input).slice(0, 60)}`);
        assert.equal(err.kind, 'validation');
        return true;
      },
    );
    assert.equal(
      budgetChecks(),
      0,
      `${tool.name} charged for ${JSON.stringify(input).slice(0, 60)}`,
    );
  }
  const most = Array.from({ length: GROUP_MAX_MEMBERS }, (_, i) => String(1000 + i));
  assert.ok(xDmGroupCreate.input.safeParse({ participant_ids: most, text: 'hi' }).success);
  assert.ok(xDmEventDelete.input.safeParse({ event_id: '1'.repeat(19) }).success);
});

test('DMX-6: a refused group create keeps its class and data and gains the group note', async () => {
  for (const [status, kind] of [
    [403, 'forbidden'],
    [400, 'api'],
  ] as const) {
    const mock = mockHttp();
    mock.pool
      .intercept({ path: '/2/dm_conversations', method: 'POST' })
      .reply(status, { title: 'Refused', detail: 'No invites.', status, type: 'about:blank' });
    await assert.rejects(
      () => xDmGroupCreate.handler({ participant_ids: [A, B], text: 'hi' }, contextFor(mock)),
      (err: unknown) => {
        assert.ok(XError.is(err));
        assert.equal(err.kind, kind);
        assert.equal(err.data.http_status, status);
        assert.ok(err.message.endsWith(` ${DM_GROUP_XCHAT_NOTE}`));
        return true;
      },
    );
    mock.assertDone();
    await mock.close();
  }
  // A 5xx may have created the group: it keeps its own text.
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/dm_conversations', method: 'POST' })
    .reply(503, { title: 'Unavailable', status: 503, type: 'about:blank' });
  await assert.rejects(
    () => xDmGroupCreate.handler({ participant_ids: [A, B], text: 'hi' }, contextFor(mock)),
    (err: unknown) => XError.is(err) && !err.message.includes(DM_GROUP_XCHAT_NOTE),
  );
  mock.assertDone();
  await mock.close();
});

// --- DMX-4: event delete ---------------------------------------------------------------

test('DMX-4: x_dm_event_delete sends DELETE /2/dm_events/:id and says what X deletes', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/dm_events/${EVENT}`, method: 'DELETE' })
    .reply(200, loadFixture<Record<string, unknown>>('dm/event-deleted.json'));
  const out = await xDmEventDelete.handler({ event_id: EVENT }, contextFor(mock));
  assert.deepEqual(out.data, { event_id: EVENT, deleted: true });
  assert.equal(out.summary, `Deleted DM event ${EVENT}. ${DM_DELETE_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('DMX-4/DRIFT-1: deleted:false is reported as such; a 2xx without it is a delete', async () => {
  const cases = [
    [200, { data: { deleted: false } }, false],
    [200, {}, true],
    [200, 'null', true],
    [204, '', true],
  ] as const;
  for (const [status, body, deleted] of cases) {
    const mock = mockHttp();
    mock.pool.intercept({ path: `/2/dm_events/${EVENT}`, method: 'DELETE' }).reply(status, body);
    const out = await xDmEventDelete.handler({ event_id: EVENT }, contextFor(mock));
    assert.deepEqual(out.data, { event_id: EVENT, deleted });
    if (deleted) assert.equal(out.summary, `Deleted DM event ${EVENT}. ${DM_DELETE_NOTE}`);
    else assert.equal(out.summary, `X answered that DM event ${EVENT} was not deleted.`);
    mock.assertDone();
    await mock.close();
  }
});

test('DMX-4: a not-found or not-owned answer stays a typed error (no "already deleted" claim)', async () => {
  for (const [status, kind] of [
    [404, 'not-found'],
    [403, 'forbidden'],
  ] as const) {
    const mock = mockHttp();
    mock.pool
      .intercept({ path: `/2/dm_events/${EVENT}`, method: 'DELETE' })
      .reply(status, { title: 'No', detail: 'Not yours.', status, type: 'about:blank' });
    await assert.rejects(
      () => xDmEventDelete.handler({ event_id: EVENT }, contextFor(mock)),
      (err: unknown) => XError.is(err) && err.kind === kind,
    );
    mock.assertDone();
    await mock.close();
  }
});

// --- DMX-5: the DM allowlist -----------------------------------------------------------

test('DMX-5: X_MCP_DM_ALLOW checks every member of a group; a delete cannot be cleared', () => {
  const verdict = (allow: string, tool: AnyToolDef, input: unknown): string | undefined => {
    const config = parseConfig(userContextEnv({ X_MCP_DM_ALLOW: allow }));
    const refusal = refuseWrite(
      buildWriteGuards({ config }).filter((guard) => guard.id === 'dm-allow'),
      tool,
      tool.input.parse(input),
      { estimate: { class: 'w:dm' }, resolveCache: undefined },
    );
    if (refusal === undefined) return undefined;
    assert.equal(refusal.error.kind, 'policy');
    assert.ok(!refusal.error.message.includes(TEXT), 'the message text is not repeated');
    assert.ok(!refusal.error.message.includes('X_MCP_'), 'no unlock hint on a DM cell');
    return refusal.error.message;
  };
  const group = { participant_ids: [A, B], text: TEXT };
  assert.equal(verdict(`${A},${B}`, xDmGroupCreate, group), undefined);
  assert.match(verdict(A, xDmGroupCreate, group) ?? '', /numeric id/);
  // A handle on the list does not cover the id a group create names.
  assert.match(verdict(`${A},@friend`, xDmGroupCreate, group) ?? '', /numeric id/);
  assert.match(
    verdict(`${A},${B}`, xDmEventDelete, { event_id: EVENT }) ?? '',
    /does not say who would get the message/,
  );
});

// --- DMX-1/DMX-5: through the composed server ----------------------------------------------

async function composed(env: Record<string, string>) {
  const mock = mockHttp();
  const composition = composeServer(parseConfig(userContextEnv(env)), {
    dispatcher: mock.dispatcher,
    tokens: userTokenStore(),
    logSink: () => undefined,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'dm-extras-test', version: '0.0.0' });
  const server = composition.createServer();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    mock,
    names: async (): Promise<string[]> => (await client.listTools()).tools.map((t) => t.name),
    call: async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
      await client.callTool({ name, arguments: args }),
    close: async () => {
      mock.assertDone();
      await client.close();
      await server.close();
      await mock.close();
    },
  };
}

function errorOf(result: CallToolResult): { kind: string; message: string } {
  assert.equal(result.isError, true, JSON.stringify(result.content));
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return (JSON.parse(block.text) as { error: ReturnType<typeof errorOf> }).error;
}

const GROUP_ARGS = { participant_ids: [A, B], text: TEXT };

test('DMX-1: off unless X_MCP_PACKAGES names it; on, write:dm is still needed', async () => {
  const off = await composed({ X_MCP_POLICY: 'full', X_MCP_POLICY_ALLOW: 'write:dm' });
  const offNames = await off.names();
  assert.equal(offNames.length, 49);
  assert.ok(!offNames.includes('x_dm_group_create'));
  const notEnabled = errorOf(await off.call('x_dm_group_create', GROUP_ARGS));
  assert.equal(notEnabled.kind, 'policy');
  assert.match(notEnabled.message, /`dm-extras` package, which is not enabled/);
  await off.close();

  const noCell = await composed({ X_MCP_PACKAGES: 'dm-extras', X_MCP_POLICY: 'full' });
  assert.deepEqual((await noCell.names()).slice(49), ['x_dm_group_create', 'x_dm_event_delete']);
  for (const [name, args] of [
    ['x_dm_group_create', GROUP_ARGS],
    ['x_dm_event_delete', { event_id: EVENT }],
  ] as const) {
    const denied = errorOf(await noCell.call(name, args));
    assert.equal(denied.kind, 'policy');
    assert.match(denied.message, /write:dm/);
  }
  await noCell.close();
});

test('DMX-5: under the allowlist a group of listed members is created, an unlisted one is refused before any request, a delete is refused', async () => {
  const h = await composed({
    X_MCP_PACKAGES: 'dm-extras',
    X_MCP_POLICY: 'full',
    X_MCP_POLICY_ALLOW: 'write:dm',
    X_MCP_DM_ALLOW: `${A},${B}`,
  });
  // Refused: no interceptor is registered, so a request would fail the test loudly.
  const unlisted = errorOf(
    await h.call('x_dm_group_create', { participant_ids: [A, C], text: TEXT }),
  );
  assert.equal(unlisted.kind, 'policy');
  assert.ok(!unlisted.message.includes(TEXT));
  const deletion = errorOf(await h.call('x_dm_event_delete', { event_id: EVENT }));
  assert.equal(deletion.kind, 'policy');

  h.mock.pool
    .intercept({ path: '/2/dm_conversations', method: 'POST' })
    .reply(201, loadFixture<Record<string, unknown>>('dm/group-created.json'));
  const created = await h.call('x_dm_group_create', GROUP_ARGS);
  assert.equal(created.isError, undefined);
  const content = created.structuredContent as { data: { created: boolean } };
  assert.equal(content.data.created, true);
  await h.close();
});

test('DMX-4: without the allowlist a delete runs through the composed server', async () => {
  const h = await composed({
    X_MCP_PACKAGES: 'all',
    X_MCP_POLICY: 'read-only',
    X_MCP_POLICY_ALLOW: 'write:dm',
  });
  h.mock.pool
    .intercept({ path: `/2/dm_events/${EVENT}`, method: 'DELETE' })
    .reply(200, loadFixture<Record<string, unknown>>('dm/event-deleted.json'));
  const out = await h.call('x_dm_event_delete', { event_id: EVENT });
  const content = out.structuredContent as { data: { event_id: string; deleted: boolean } };
  assert.deepEqual(content.data, { event_id: EVENT, deleted: true });
  await h.close();
});
