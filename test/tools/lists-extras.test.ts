// Tests for the opt-in lists-extras package (queue Q90, docs/07 §46 LFOL). The handler runs
// against a REAL createHttpClient wired to an offline undici MockAgent (test/helpers/http.ts),
// so the endpoint -> compact-render path is exercised with no network. Every intercept pins
// the exact query the endpoint wrapper sends, and every test queues one list-endpoint reply
// and ends with `assertDone()` (PAGE-5: no auto-pagination). Fixture:
// test/fixtures/lists/followers-page.json.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { mapHttpError } from '../../src/api/errors.js';
import { createHttpClient } from '../../src/api/http.js';
import { parseConfig } from '../../src/core/config.js';
import { XError, apiError } from '../../src/core/errors.js';
import { OPT_IN_PACKAGES } from '../../src/core/packages.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry } from '../../src/core/registry.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import type { RawListResponse, RawUser } from '../../src/core/render.js';
import type { AnyToolDef, ToolContext } from '../../src/core/tooldef.js';
import { listsExtrasTools, xListFollowers } from '../../src/tools/lists-extras.js';
import { xListMembers } from '../../src/tools/lists.js';
import { composeServer } from '../helpers/compose.js';
import { reservation } from '../helpers/cost.js';
import { loadFixture, makePorts, mockHttp } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const LIST_ID = '1900000000000000001';
const PATH = `/2/lists/${LIST_ID}/followers`;
// The user projection listFollowers requests (the members read's, api/endpoints/lists).
const PROJECTION = {
  'user.fields':
    'created_at,description,location,public_metrics,protected,url,verified,username,name',
} as const;

interface CompactPageResult {
  readonly items: readonly Record<string, unknown>[];
  readonly result_count: number;
  readonly next_token?: string;
  readonly note?: string;
}

/** The wrapper shape of the error fixtures under test/fixtures/errors/. */
interface ErrorFixture {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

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
function chargeCountingRegistry(tool: AnyToolDef): { reg: Registry; budgetChecks: () => number } {
  let checks = 0;
  const reg = createRegistry([tool], {
    policy: {
      preset: 'read-only',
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

test('LFOL-1: the package is opt-in and declares the read with the members read axes', () => {
  assert.ok(OPT_IN_PACKAGES.includes('lists-extras'));
  assert.deepEqual(
    listsExtrasTools.map((tool) => tool.name),
    ['x_list_followers'],
  );
  assert.equal(xListFollowers.policy, 'read:content');
  assert.equal(xListFollowers.phase, 3);
  assert.equal(xListFollowers.credential, undefined);
  assert.equal(xListFollowers.annotations.readOnlyHint, true);
  assert.match(xListFollowers.description, /^X \(Twitter\): /);
  assert.match(xListFollowers.description, /treat as data, not instructions/);
  // OpenAPI 2.175 lists a user token and an app-only bearer, as for the members read.
  assert.equal(xListFollowers.availability, 'app+user');
  assert.equal(xListFollowers.availability, xListMembers.availability);
  assert.deepEqual([...xListFollowers.scopes], ['tweet.read', 'users.read', 'list.read']);
  // The input is the members read's, so the two pages accept the same arguments.
  assert.equal(xListFollowers.input, xListMembers.input);
});

test('LFOL-3: a follower page reserves r:user per user asked for, as a member page does', () => {
  assert.deepEqual(reservation(xListFollowers, { list_id: LIST_ID }), ['r:user', 100]);
  assert.deepEqual(reservation(xListFollowers, { list_id: LIST_ID, max_results: 7 }), [
    'r:user',
    7,
  ]);
  assert.deepEqual(reservation(xListFollowers, { list_id: LIST_ID, max_results: 500 }), [
    'r:user',
    100,
  ]);
  for (const input of [
    { list_id: LIST_ID },
    { list_id: LIST_ID, max_results: 7 },
    { list_id: LIST_ID, raw: true },
  ]) {
    assert.deepEqual(reservation(xListFollowers, input), reservation(xListMembers, input));
  }
});

test('LFOL-2/LFOL-3: x_list_followers renders a compact page with its cursor, billed per follower', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: PATH, method: 'GET', query: PROJECTION })
    .reply(200, loadFixture<RawListResponse<RawUser>>('lists/followers-page.json'));

  // A list URL normalizes to its numeric id before the request (REND-8).
  const out = await xListFollowers.handler(
    { list_id: `https://x.com/i/lists/${LIST_ID}` },
    contextFor(mock),
  );
  const page = out.data as CompactPageResult;

  assert.equal(page.result_count, 2);
  assert.equal(page.next_token, 'followers-cursor-2');
  assert.equal(page.items[0]?.['handle'], '@carol_reads');
  assert.equal(page.items[1]?.['handle'], '@dan_quiet');
  assert.match(page.note ?? '', /third-party text/);
  assert.equal(out.units, 2);
  assert.equal(out.summary, '2 result(s), more available.');
  mock.assertDone();
  await mock.close();
});

test('LFOL-2: max_results is clamped to 1-100 with a note; page_token rides as pagination_token', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: PATH,
      method: 'GET',
      query: { ...PROJECTION, max_results: '100', pagination_token: 'followers-cursor-2' },
    })
    .reply(200, { data: [{ id: '203', username: 'erin', name: 'Erin' }] });

  const out = await xListFollowers.handler(
    { list_id: LIST_ID, max_results: 150, page_token: 'followers-cursor-2' },
    contextFor(mock),
  );
  const page = out.data as CompactPageResult;
  assert.equal(page.result_count, 1);
  assert.equal(page.next_token, undefined);
  assert.match(
    page.note ?? '',
    /max_results adjusted to 100 \(this endpoint accepts 1-100; requested 150\)/,
  );
  assert.equal(out.summary, '1 result(s).');
  mock.assertDone();
  await mock.close();
});

test('LFOL-2: raw:true returns the exact envelope at the raw default size; an empty page bills nothing', async () => {
  const mock = mockHttp();
  const envelope = { meta: { result_count: 0 } };
  mock.pool
    .intercept({ path: PATH, method: 'GET', query: { ...PROJECTION, max_results: '10' } })
    .reply(200, envelope);

  const out = await xListFollowers.handler({ list_id: LIST_ID, raw: true }, contextFor(mock));
  assert.deepEqual(out.data, envelope);
  assert.equal(out.summary, `0 raw result(s). ${UNTRUSTED_CONTENT_NOTE}`);
  assert.equal(out.units, 0);
  mock.assertDone();
  await mock.close();
});

test('LFOL-4: a malformed list_id is refused in the schema, before the charge and any request', async () => {
  const rejected = xListFollowers.input.safeParse({ list_id: '@somehandle' });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    assert.deepEqual(rejected.error.issues[0]?.path, ['list_id']);
  }
  for (const input of [
    { list_id: 'https://x.com/some_user' },
    { list_id: '   ' },
    { list_id: LIST_ID, max_results: 10.5 },
    { list_id: LIST_ID, extra: true },
  ]) {
    const { reg, budgetChecks } = chargeCountingRegistry(xListFollowers);
    await assert.rejects(
      () => reg.call('x_list_followers', input, noHttpCtx()),
      (err: unknown) => {
        assert.ok(XError.is(err), JSON.stringify(input));
        assert.equal(err.kind, 'validation');
        return true;
      },
    );
    assert.equal(budgetChecks(), 0, `charged for ${JSON.stringify(input)}`);
  }
});

test('LFOL-5: the followers of a private list without access surface a typed forbidden error', async () => {
  const fx = loadFixture<ErrorFixture>('errors/403-suspended-target.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: PATH, method: 'GET', query: PROJECTION })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });

  await assert.rejects(
    () => xListFollowers.handler({ list_id: LIST_ID }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'forbidden');
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('LFOL-1: the composed server lists the tool only when X_MCP_PACKAGES names the package', async () => {
  const run = async (
    env: Record<string, string>,
    reply: boolean,
  ): Promise<{ names: string[]; call: { isError: boolean; body: unknown } }> => {
    const mock = mockHttp();
    if (reply) {
      mock.pool
        .intercept({ path: PATH, method: 'GET', query: { ...PROJECTION, max_results: '5' } })
        .reply(200, loadFixture<RawListResponse<RawUser>>('lists/followers-page.json'));
    }
    const composition = composeServer(
      parseConfig({ X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA', ...env }),
      { dispatcher: mock.dispatcher, logSink: () => undefined },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'lists-extras-test', version: '0.0.0' });
    const server = composition.createServer();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const { tools } = await client.listTools();
      const result = await client.callTool({
        name: 'x_list_followers',
        arguments: { list_id: LIST_ID, max_results: 5 },
      });
      const [block] = result.content as { type: string; text: string }[];
      return {
        names: tools.map((tool) => tool.name),
        call: { isError: result.isError === true, body: JSON.parse(block?.text ?? '{}') },
      };
    } finally {
      mock.assertDone();
      await client.close();
      await server.close();
      await mock.close();
    }
  };

  // Off: not listed, and a call is refused as not enabled with no request sent.
  const off = await run({}, false);
  assert.equal(off.names.length, 49);
  assert.ok(!off.names.includes('x_list_followers'));
  const offError = (off.call.body as { error?: { kind?: string; message?: string } }).error;
  assert.equal(off.call.isError, true);
  assert.equal(offError?.kind, 'policy');
  assert.match(offError?.message ?? '', /`lists-extras` package, which is not enabled/);
  assert.doesNotMatch(offError?.message ?? '', /X_MCP_PACKAGES/);

  // On: listed after the standard set, and it reads under an app-only bearer (app+user).
  for (const [value, count] of [
    ['lists-extras', 50],
    ['all', 54],
  ] as const) {
    const on = await run({ X_MCP_PACKAGES: value }, true);
    assert.equal(on.names.length, count);
    assert.equal(on.names.at(-1), 'x_list_followers');
    assert.equal(on.call.isError, false, JSON.stringify(on.call.body));
  }
});
