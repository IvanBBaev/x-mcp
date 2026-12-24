// Behavioural tests for the `x_user_get` tool and the `createHandleLookup` endpoint
// (T-122). Every request is served by an undici MockAgent injected as the http
// dispatcher — no real network. The intercepts pass the EXACT query object each endpoint
// sends (undici 6 string-compares the full path + sorted query, so a query-less intercept
// never matches a request that carries one); this doubles as the wire-contract assertion
// for the `user.fields` projection and the `ids`/`usernames` params. Canned bodies come
// from typed fixtures under test/fixtures/users; only the single-user id-`12` response has
// no fitting fixture and is built inline.

import test from 'node:test';
import assert from 'node:assert/strict';

import { mapHttpError } from '../../src/api/errors.js';
import { createHttpClient } from '../../src/api/http.js';
import { createHandleLookup } from '../../src/api/endpoints/users.js';
import { xUserGet, usersTools } from '../../src/tools/users.js';
import type { ToolContext, EndpointInvoker } from '../../src/core/tooldef.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import type { RawListResponse, RawSingleResponse, RawUser } from '../../src/core/render.js';
import type { BatchResult, CompactUser } from '../../src/core/render-shapes.js';

import { fakeRandom, fakeSleep, loadFixture, makePorts, mockHttp } from '../helpers/index.js';
import { reservation } from '../helpers/cost.js';
import type { MockHttp } from '../helpers/index.js';

// The `user.fields` projection every user endpoint requests — MUST match the private
// constant in src/api/endpoints/users.ts exactly, or the intercepts below will not match.
const USER_FIELDS =
  'created_at,description,location,public_metrics,protected,url,verified,username,name';

/** A one-item raw list holding NASA (id `12`) — the id-branch body no single fixture fits. */
const NASA_BODY: RawListResponse<RawUser> = {
  data: [
    {
      id: '12',
      name: 'NASA',
      username: 'NASA',
      created_at: '2007-12-19T20:30:39.000Z',
      description: "There's space for everybody.",
      location: 'Pale Blue Dot',
      url: 'https://t.co/nasa',
      verified: true,
      protected: false,
      public_metrics: {
        followers_count: 74_000_000,
        following_count: 180,
        tweet_count: 65_000,
        listed_count: 92_000,
      },
    },
  ],
};

/** The wrapper shape of the error fixtures under test/fixtures/errors/. */
interface ErrorFixture {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** Build a real `EndpointInvoker` over the mock dispatcher. */
function invokerFor(mock: MockHttp): EndpointInvoker {
  return createHttpClient({
    sleep: fakeSleep().fn,
    random: fakeRandom(),
    dispatcher: mock.dispatcher,
  });
}

/** Same, but with the production error mapper — needed where a typed 404 must surface. */
function mappedInvokerFor(mock: MockHttp): EndpointInvoker {
  return createHttpClient({
    sleep: fakeSleep().fn,
    random: fakeRandom(),
    dispatcher: mock.dispatcher,
    mapError: mapHttpError,
  });
}

/** …plus a bare tool context around it. */
function ctxFor(mock: MockHttp): ToolContext {
  return { ports: makePorts(), http: invokerFor(mock) };
}

test('x_user_get carries the frozen contract axes', () => {
  assert.equal(xUserGet.name, 'x_user_get');
  assert.equal(xUserGet.policy, 'read:user');
  assert.equal(xUserGet.availability, 'app+user');
  // COST-3: one resource per account asked for, `me` included.
  assert.deepEqual(reservation(xUserGet, { users: ['12', '13', '@jack', 'me'] }), ['r:user', 4]);
  assert.deepEqual(xUserGet.scopes, ['users.read']);
  assert.equal(xUserGet.annotations.readOnlyHint, true);
  assert.equal(xUserGet.phase, 1);
  assert.deepEqual(usersTools, [xUserGet]);
});

test('x_user_get merges id, @handle and me into one batch of distinct users', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/users',
      method: 'GET',
      query: { ids: '12', 'user.fields': USER_FIELDS },
    })
    .reply(200, NASA_BODY);
  mock.pool
    .intercept({
      path: '/2/users/by',
      method: 'GET',
      query: { usernames: 'jack', 'user.fields': USER_FIELDS },
    })
    .reply(200, loadFixture<RawListResponse<RawUser>>('users/by-username.json'));
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: { 'user.fields': USER_FIELDS } })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/me.json'));

  const out = await xUserGet.handler({ users: ['12', '@jack', 'me'] }, ctxFor(mock));
  const batch = out.data as BatchResult<CompactUser>;

  assert.equal(batch.items.length, 3);
  assert.deepEqual(
    batch.items.map((u) => u.handle),
    ['@NASA', '@jack', '@self_bot'],
  );
  assert.equal(batch.missing, undefined);
  // REND-6: at least one item came back, so the untrusted-content note rides on `summary`
  // (BatchResult has no page-level `note` field of its own).
  assert.equal(out.summary, `3 user(s) ${UNTRUSTED_CONTENT_NOTE}`);
  // COST-3: three user records came back across the three requests this one call made,
  // so three units are charged — the fan-out is billed by resources, not by requests.
  assert.equal(out.units, 3);
  mock.assertDone();
  await mock.close();
});

test('x_user_get surfaces an unresolved id in missing[] (partial batch, REND-2)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/users',
      method: 'GET',
      query: { ids: '12,404999', 'user.fields': USER_FIELDS },
    })
    .reply(200, loadFixture<RawListResponse<RawUser>>('users/missing-user.json'));

  const out = await xUserGet.handler({ users: ['12', '404999'] }, ctxFor(mock));
  const batch = out.data as BatchResult<CompactUser>;

  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0]?.handle, '@NASA');
  assert.equal(batch.missing?.length, 1);
  assert.equal(batch.missing?.[0]?.id, '404999');
  assert.equal(batch.missing?.[0]?.reason, 'not-found');
  // REND-6: still carries the note — at least one item came back.
  assert.equal(out.summary, `1 user(s), 1 missing ${UNTRUSTED_CONTENT_NOTE}`);
  // The id that came back in errors[] returned no resource, so only one unit is charged.
  assert.equal(out.units, 1);
  mock.assertDone();
  await mock.close();
});

test('x_user_get de-dupes a user reached by both id and @handle', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/users',
      method: 'GET',
      query: { ids: '12', 'user.fields': USER_FIELDS },
    })
    .reply(200, NASA_BODY);
  mock.pool
    .intercept({
      path: '/2/users/by',
      method: 'GET',
      query: { usernames: 'NASA', 'user.fields': USER_FIELDS },
    })
    .reply(200, NASA_BODY);

  const out = await xUserGet.handler({ users: ['12', '@NASA'] }, ctxFor(mock));
  const batch = out.data as BatchResult<CompactUser>;

  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0]?.id, '12');
  assert.equal(out.summary, `1 user(s) ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('x_user_get raw:true returns the uncompacted envelope, capped', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/users',
      method: 'GET',
      query: { ids: '12,34', 'user.fields': USER_FIELDS },
    })
    .reply(200, loadFixture<RawListResponse<RawUser>>('users/two-by-id.json'));

  const out = await xUserGet.handler({ users: ['12', '34'], raw: true }, ctxFor(mock));
  const envelope = out.data as RawListResponse<RawUser>;

  assert.equal(envelope.data?.length, 2);
  assert.equal(envelope.data?.[0]?.id, '12');
  // Uncompacted: the raw `public_metrics` block survives (a compact user would have `metrics`).
  assert.ok(envelope.data?.[0]?.public_metrics);
  // `raw` skips sanitization, so it must NOT skip the REND-6 warning too (T-320 F4).
  assert.equal(out.summary, `2 raw user record(s) ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('x_user_get raw:true merges @handle + me batches and carries the API errors[]', async () => {
  const mock = mockHttp();
  // No plain ids in the input at all — only the /by and /me endpoints may fire.
  const byFixture = loadFixture<RawListResponse<RawUser>>('users/missing-user.json');
  const meFixture = loadFixture<RawSingleResponse<RawUser>>('users/me.json');
  mock.pool
    .intercept({
      path: '/2/users/by',
      method: 'GET',
      query: { usernames: 'jack', 'user.fields': USER_FIELDS },
    })
    .reply(200, byFixture);
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: { 'user.fields': USER_FIELDS } })
    .reply(200, meFixture);

  const out = await xUserGet.handler({ users: ['@jack', 'me'], raw: true }, ctxFor(mock));
  const envelope = out.data as RawListResponse<RawUser>;

  // The by-handle records and the single me record are concatenated, uncompacted…
  assert.deepEqual(
    envelope.data?.map((u) => u.username),
    ['NASA', 'self_bot'],
  );
  assert.ok(envelope.data?.[0]?.public_metrics);
  // …and the partial-failure errors[] from the response survive into the merged envelope.
  assert.deepEqual(envelope.errors, byFixture.errors);
  assert.equal(out.summary, `2 raw user record(s) ${UNTRUSTED_CONTENT_NOTE}`);
  assert.equal(out.units, 2); // one by-handle record + the me record
  mock.assertDone();
  await mock.close();
});

test('x_user_get: a degraded me response (errors[], no data) lands in missing[], not items', async () => {
  const mock = mockHttp();
  // DRIFT-1: a 200 whose body carries only errors[] must not fabricate a user — the entry
  // is reported through the REND-2 missing[] channel instead.
  const errors = loadFixture<RawListResponse<RawUser>>('users/missing-user.json').errors;
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: { 'user.fields': USER_FIELDS } })
    .reply(200, { errors });

  const out = await xUserGet.handler({ users: ['me'] }, ctxFor(mock));
  const batch = out.data as BatchResult<CompactUser>;

  assert.equal(batch.items.length, 0);
  assert.equal(batch.missing?.length, 1);
  assert.equal(batch.missing?.[0]?.reason, 'not-found');
  assert.equal(out.summary, '0 user(s), 1 missing');
  mock.assertDone();
  await mock.close();
});

test('createHandleLookup resolves a handle to an identity on a hit', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/users/by/username/BillGates',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
    })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/handle-lookup-hit.json'));

  // The leading `@` is stripped before the request path is built.
  const identity = await createHandleLookup(invokerFor(mock))('@BillGates');

  assert.deepEqual(identity, { id: '50393960', handle: 'BillGates' });
  mock.assertDone();
  await mock.close();
});

test('createHandleLookup returns null for a not-found handle (200 + errors[])', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/users/by/username/ghost',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
    })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/handle-lookup-miss.json'));

  const identity = await createHandleLookup(invokerFor(mock))('ghost');

  assert.equal(identity, null);
  mock.assertDone();
  await mock.close();
});

test('createHandleLookup returns null for a hard HTTP 404 (typed not-found)', async () => {
  const mock = mockHttp();
  const fx = loadFixture<ErrorFixture>('errors/404-not-found.json');
  mock.pool
    .intercept({
      path: '/2/users/by/username/ghost',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
    })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });

  // The production mapper turns the 404 into a typed `not-found` XError, which the lookup
  // swallows into `null` — a missing user is a resolution miss, never a thrown failure.
  const identity = await createHandleLookup(mappedInvokerFor(mock))('ghost');

  assert.equal(identity, null);
  mock.assertDone();
  await mock.close();
});
