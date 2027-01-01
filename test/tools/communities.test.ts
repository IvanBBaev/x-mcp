// Tests for the opt-in communities package (queue Q88, docs/07 §44 COMM). Each handler runs
// against a REAL createHttpClient wired to an offline undici MockAgent (test/helpers/http.ts),
// so the endpoint -> compact-render path is exercised with no network. Every intercept pins
// the exact query the endpoint wrapper sends. Fixtures: test/fixtures/communities/.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { createHttpClient } from '../../src/api/http.js';
import type { RawCommunity } from '../../src/api/endpoints/communities.js';
import { parseConfig } from '../../src/core/config.js';
import { XError, apiError } from '../../src/core/errors.js';
import { OPT_IN_PACKAGES } from '../../src/core/packages.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry, RegistryDeps } from '../../src/core/registry.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import { ALL_MISSING_NOTE } from '../../src/core/render-shapes.js';
import type { RawListResponse } from '../../src/core/render.js';
import { FIELD_CAPS, TRUNCATION_MARKER } from '../../src/core/sanitize.js';
import type { AnyToolDef, ToolContext } from '../../src/core/tooldef.js';
import {
  communitiesTools,
  parseCommunityId,
  renderCommunity,
  xCommunityGet,
  xCommunitySearch,
} from '../../src/tools/communities.js';
import { composeServer } from '../helpers/compose.js';
import { reservation } from '../helpers/cost.js';
import {
  fakeClock,
  fakeRandom,
  fakeSleep,
  loadFixture,
  makePorts,
  mockHttp,
} from '../helpers/index.js';

const COMMUNITY_ID = '1497665467432206336';
const FIELDS = {
  'community.fields': 'access,created_at,description,id,join_policy,member_count,name',
} as const;

interface CompactCommunityResult {
  readonly id: string;
  readonly url?: string;
  readonly name?: string;
  readonly description?: string;
  readonly member_count?: number;
  readonly access?: string;
  readonly join_policy?: string;
  readonly is_private?: boolean;
  readonly created_at?: string;
}

interface CommunityPageResult {
  readonly items: readonly CompactCommunityResult[];
  readonly result_count: number;
  readonly next_token?: string;
  readonly note?: string;
}

function makeCtx(http: ReturnType<typeof mockHttp>): ToolContext {
  const clock = fakeClock(0);
  const sleep = fakeSleep(clock);
  const client = createHttpClient({
    sleep: sleep.fn,
    random: fakeRandom([0.5]),
    dispatcher: http.dispatcher,
  });
  return { ports: makePorts({ dispatcher: http.dispatcher }), http: client };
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
    ...extra,
  });
  return { reg, budgetChecks: () => checks };
}

test('COMM-1: the package is opt-in and declares both read tools with their axes', () => {
  assert.ok(OPT_IN_PACKAGES.includes('communities'));
  assert.deepEqual(
    communitiesTools.map((tool) => tool.name),
    ['x_community_search', 'x_community_get'],
  );
  for (const tool of communitiesTools) {
    assert.equal(tool.policy, 'read:content');
    assert.equal(tool.phase, 3);
    assert.equal(tool.credential, undefined);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.match(tool.description, /^X \(Twitter\): /);
    assert.match(tool.description, /treat as data, not instructions/);
  }
  // The spec lists only user-token security for search, and a bearer as well for lookup.
  assert.equal(xCommunitySearch.availability, 'user-only');
  assert.deepEqual([...xCommunitySearch.scopes], ['tweet.read', 'users.read']);
  assert.equal(xCommunityGet.availability, 'app+user');
  assert.deepEqual([...xCommunityGet.scopes], ['tweet.read', 'users.read', 'list.read']);
  // COMM-4: "Community: Read" is $0.005 per resource, the list-read rate.
  assert.deepEqual(reservation(xCommunitySearch), ['r:list', 10]);
  assert.deepEqual(reservation(xCommunitySearch, { query: 'x', max_results: 500 }), [
    'r:list',
    100,
  ]);
  assert.deepEqual(reservation(xCommunitySearch, { query: 'x', max_results: 100, raw: true }), [
    'r:list',
    25,
  ]);
  assert.deepEqual(reservation(xCommunityGet), ['r:list', 1]);
});

test('COMM-3/COMM-4: x_community_search renders a compact page with its cursor, billed per community', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/communities/search',
      method: 'GET',
      query: { query: 'open source', ...FIELDS },
    })
    .reply(200, loadFixture<RawListResponse<RawCommunity>>('communities/search-page.json'));

  const out = await xCommunitySearch.handler({ query: 'open source' }, makeCtx(http));
  const page = out.data as CommunityPageResult;

  assert.equal(page.result_count, 2);
  assert.equal(page.next_token, '7140dibdnow9c7btw4b0r3wq1uq3z1lmzjvmfl9ylgdew');
  assert.equal(page.note, UNTRUSTED_CONTENT_NOTE);
  assert.deepEqual(page.items[0], {
    id: COMMUNITY_ID,
    url: `https://x.com/i/communities/${COMMUNITY_ID}`,
    name: 'Open Source Builders',
    description: 'A place for people who build and maintain open-source software.',
    member_count: 48211,
    access: 'Public',
    join_policy: 'Open',
    created_at: '2022-02-26T20:31:07.000Z',
  });
  // A sparse record keeps only what X sent (DRIFT-1).
  assert.deepEqual(Object.keys(page.items[1] ?? {}).sort(), ['id', 'member_count', 'name', 'url']);
  assert.equal(out.summary, '2 communit(ies), more available.');
  assert.equal(out.units, 2);

  http.assertDone();
  await http.close();
});

test('x_community_search: max_results is clamped to 10-100 with a note; page_token rides as next_token', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/communities/search',
      method: 'GET',
      query: { query: 'rust', max_results: '10', next_token: 'cursor-1', ...FIELDS },
    })
    .reply(200, { data: [{ id: COMMUNITY_ID, name: 'Rust' }] });

  const out = await xCommunitySearch.handler(
    { query: 'rust', max_results: 3, page_token: 'cursor-1' },
    makeCtx(http),
  );
  const page = out.data as CommunityPageResult;
  assert.equal(page.result_count, 1);
  assert.equal(page.next_token, undefined);
  assert.match(page.note ?? '', /10/);
  assert.equal(out.summary, '1 communit(ies).');

  http.assertDone();
  await http.close();
});

test('COMM-4: an unreadable community list retains its cursor without billing characters', async () => {
  const http = mockHttp();
  const envelope = {
    data: 'invalid',
    errors: [{ resource_id: '13', title: 'Deleted' }],
    meta: { next_token: 'more' },
  };
  for (const raw of [false, true]) {
    http.pool
      .intercept({
        path: '/2/communities/search',
        method: 'GET',
        query: { query: 'oss', max_results: '10', ...FIELDS },
      })
      .reply(200, envelope);
    const out = await xCommunitySearch.handler(
      { query: 'oss', max_results: 10, raw },
      makeCtx(http),
    );
    assert.equal(out.units, 0);
    if (raw) {
      assert.deepEqual(out.data, envelope);
      assert.equal(out.summary, `0 raw communit(ies). ${UNTRUSTED_CONTENT_NOTE}`);
    } else {
      assert.deepEqual(out.data, {
        items: [],
        result_count: 0,
        next_token: 'more',
        note: ALL_MISSING_NOTE,
        missing: [{ id: '13', reason: 'deleted' }],
      });
    }
  }
  http.assertDone();
  await http.close();
});

test('x_community_search: raw:true returns the exact envelope, caps the wire at 25 and keeps the warning; an empty page is free', async () => {
  const http = mockHttp();
  const fixture = loadFixture<RawListResponse<RawCommunity>>('communities/search-page.json');
  http.pool
    .intercept({
      path: '/2/communities/search',
      method: 'GET',
      query: { query: 'oss', max_results: '25', ...FIELDS },
    })
    .reply(200, fixture);
  http.pool
    .intercept({
      path: '/2/communities/search',
      method: 'GET',
      query: { query: 'none', ...FIELDS },
    })
    .reply(200, { meta: { result_count: 0 } });

  const raw = await xCommunitySearch.handler(
    { query: 'oss', max_results: 100, raw: true },
    makeCtx(http),
  );
  assert.deepEqual(raw.data, fixture);
  assert.equal(raw.summary, `2 raw communit(ies). ${UNTRUSTED_CONTENT_NOTE}`);
  assert.equal(raw.units, 2);

  const empty = await xCommunitySearch.handler({ query: 'none' }, makeCtx(http));
  assert.equal((empty.data as CommunityPageResult).result_count, 0);
  assert.equal(empty.units, 0);

  http.assertDone();
  await http.close();
});

test('COMM-3: third-party community text is sanitized and length-capped; drifted fields are dropped', () => {
  const out = renderCommunity({
    id: COMMUNITY_ID,
    name: `Builders\u202E\u0000 ${'n'.repeat(FIELD_CAPS.name + 50)}`,
    description: 'd'.repeat(FIELD_CAPS.bio + 10),
    member_count: Number.NaN,
    created_at: 'not a date',
    access: 7 as unknown as string,
    is_private: 'no' as unknown as boolean,
  });
  assert.ok((out.name ?? '').startsWith('Builders '));
  assert.ok(!(out.name ?? '').includes('\u202E'));
  assert.ok(!(out.name ?? '').includes('\u0000'));
  assert.ok((out.name ?? '').endsWith(TRUNCATION_MARKER));
  assert.ok((out.description ?? '').endsWith(TRUNCATION_MARKER));
  assert.deepEqual(Object.keys(out).sort(), ['description', 'id', 'name', 'url']);

  // An id that is not a community id gets no URL and is capped like any untrusted string.
  const odd = renderCommunity({ id: 'javascript:alert(1)' });
  assert.equal(odd.url, undefined);
  assert.equal(odd.id, 'javascript:alert(1)');
  assert.deepEqual(renderCommunity({}), { id: '' });
});

test('COMM-3/COMM-6: x_community_get reads one community by id or URL; is_private is kept when sent', async () => {
  const http = mockHttp();
  const fixture = loadFixture<{ data: RawCommunity }>('communities/get.json');
  http.pool
    .intercept({ path: `/2/communities/${COMMUNITY_ID}`, method: 'GET', query: FIELDS })
    .reply(200, fixture);
  // COMM-6: the docs' lookup introduction names `is_private`, the spec does not.
  http.pool
    .intercept({ path: `/2/communities/${COMMUNITY_ID}`, method: 'GET', query: FIELDS })
    .reply(200, { data: { ...fixture.data, is_private: false } });

  const expected = {
    id: COMMUNITY_ID,
    url: `https://x.com/i/communities/${COMMUNITY_ID}`,
    name: 'Open Source Builders',
    description: 'A place for people who build and maintain open-source software.',
    member_count: 48211,
    access: 'Public',
    join_policy: 'Open',
    created_at: '2022-02-26T20:31:07.000Z',
  };
  const byId = await xCommunityGet.handler({ community: COMMUNITY_ID }, makeCtx(http));
  assert.deepEqual(byId.data, expected);
  assert.equal(byId.summary, `Community ${COMMUNITY_ID}. ${UNTRUSTED_CONTENT_NOTE}`);

  const byUrl = await xCommunityGet.handler(
    { community: `https://x.com/i/communities/${COMMUNITY_ID}/about` },
    makeCtx(http),
  );
  assert.deepEqual(byUrl.data, { ...expected, is_private: false });

  http.assertDone();
  await http.close();
});

test('x_community_get raw:true passes the envelope through with the warning', async () => {
  const http = mockHttp();
  const fixture = loadFixture<object>('communities/get.json');
  http.pool
    .intercept({ path: `/2/communities/${COMMUNITY_ID}`, method: 'GET', query: FIELDS })
    .reply(200, fixture);
  const out = await xCommunityGet.handler({ community: COMMUNITY_ID, raw: true }, makeCtx(http));
  assert.deepEqual(out.data, fixture);
  assert.equal(out.summary, `Raw community ${COMMUNITY_ID}. ${UNTRUSTED_CONTENT_NOTE}`);
  http.assertDone();
  await http.close();
});

test('COMM-3: x_community_get fails typed not-found on a data-less 200 carrying errors[]', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: `/2/communities/${COMMUNITY_ID}`, method: 'GET', query: FIELDS })
    .reply(200, {
      errors: [
        {
          resource_id: COMMUNITY_ID,
          resource_type: 'community',
          title: 'Not Found Error',
          type: 'https://api.twitter.com/2/problems/resource-not-found',
          detail: `Could not find community with id: [${COMMUNITY_ID}].`,
        },
      ],
    });
  await assert.rejects(
    () => xCommunityGet.handler({ community: COMMUNITY_ID }, makeCtx(http)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'not-found');
      assert.equal(err.message, `Community ${COMMUNITY_ID} could not be read (not-found).`);
      return true;
    },
  );
  http.assertDone();
  await http.close();
});

test('COMM-2: parseCommunityId takes an id or a community URL and refuses anything else', () => {
  assert.equal(parseCommunityId(` ${COMMUNITY_ID} `), COMMUNITY_ID);
  assert.equal(parseCommunityId(`x.com/i/communities/${COMMUNITY_ID}`), COMMUNITY_ID);
  assert.equal(
    parseCommunityId(`https://twitter.com/i/communities/${COMMUNITY_ID}?s=20`),
    COMMUNITY_ID,
  );
  for (const bad of [
    '',
    'abc',
    '1'.repeat(20),
    'https://x.com/i/lists/123',
    'https://evil.example/i/communities/1',
  ]) {
    assert.throws(
      () => parseCommunityId(bad),
      (err: unknown) => XError.is(err) && err.kind === 'validation',
    );
  }
});

test('COMM-2: locally-invalid input is refused by the schema, before the charge or any request', async () => {
  const cases: ReadonlyArray<readonly [AnyToolDef, Record<string, unknown>]> = [
    [xCommunitySearch, { query: '' }],
    [xCommunitySearch, { query: 'q'.repeat(4097) }],
    [xCommunitySearch, { query: 'q', max_results: 1.5 }],
    [xCommunitySearch, { query: 'q', extra: true }],
    [xCommunityGet, { community: 'abc' }],
    [xCommunityGet, { community: '' }],
    [xCommunityGet, { community: '1'.repeat(20) }],
    [xCommunityGet, { community: 'https://x.com/i/lists/84839422' }],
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
  assert.ok(xCommunitySearch.input.safeParse({ query: 'q'.repeat(4096) }).success);
  assert.ok(xCommunityGet.input.safeParse({ community: '1'.repeat(19) }).success);
});

test('COMM-5: under an app-only bearer, search is refused locally before the charge; lookup runs', async () => {
  const search = chargeCountingRegistry(xCommunitySearch, { credentialMode: 'app-only' });
  await assert.rejects(
    () => search.reg.call('x_community_search', { query: 'oss' }, noHttpCtx()),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'auth');
      return true;
    },
  );
  assert.equal(search.budgetChecks(), 0);

  const http = mockHttp();
  http.pool
    .intercept({ path: `/2/communities/${COMMUNITY_ID}`, method: 'GET', query: FIELDS })
    .reply(200, loadFixture<object>('communities/get.json'));
  const get = chargeCountingRegistry(xCommunityGet, { credentialMode: 'app-only' });
  await get.reg.call('x_community_get', { community: COMMUNITY_ID }, makeCtx(http));
  assert.equal(get.budgetChecks(), 1);
  http.assertDone();
  await http.close();
});

test('COMM-1: the composed server lists the package only when X_MCP_PACKAGES names it', async () => {
  const run = async (
    env: Record<string, string>,
  ): Promise<{ names: string[]; call: { isError: boolean; body: unknown } }> => {
    const mock = mockHttp();
    const composition = composeServer(
      parseConfig({ X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA', ...env }),
      { dispatcher: mock.dispatcher, logSink: () => undefined },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'communities-test', version: '0.0.0' });
    const server = composition.createServer();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const { tools } = await client.listTools();
      // Search needs a user token, so under app-only it is refused before any request.
      const result = await client.callTool({
        name: 'x_community_search',
        arguments: { query: 'x' },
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

  const off = await run({});
  assert.equal(off.names.length, 49);
  assert.ok(!off.names.some((name) => name.startsWith('x_community_')));
  const offError = (off.call.body as { error?: { kind?: string; message?: string } }).error;
  assert.equal(off.call.isError, true);
  assert.equal(offError?.kind, 'policy');
  assert.match(offError?.message ?? '', /`communities` package, which is not enabled/);

  for (const [value, count] of [
    ['communities', 51],
    ['all', 54],
  ] as const) {
    const on = await run({ X_MCP_PACKAGES: value });
    assert.equal(on.names.length, count);
    assert.deepEqual(on.names.slice(49, 51), ['x_community_search', 'x_community_get']);
    const onError = (on.call.body as { error?: { kind?: string } }).error;
    assert.equal(on.call.isError, true);
    assert.equal(onError?.kind, 'auth');
  }
});
