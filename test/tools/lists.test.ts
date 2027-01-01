// Tests for the list tools (T-302 / WP-3.2): the ten merged list tools. Each network test
// builds a REAL http client (api/http) over an undici MockAgent and drives the handler end
// to end: list-id/user normalization -> (optional) GET /2/users/me -> the list endpoint ->
// compact output. Interceptors pin exact paths, methods, queries, and JSON bodies, so they
// stub AND assert the wire contract.
//
// undici 6.x matches an interceptor by string-comparing its `path` (with `query` merged in
// and the params sorted) against the incoming request's full path+query (also sorted), so
// every intercept below pins the EXACT query the endpoint wrapper puts on the wire — a
// match proves clamps/caps/cursors reached the wire.
//
// PAGE-5 (no auto-pagination): every test queues exactly ONE list-endpoint interceptor and
// ends with `assertDone()` — a handler that looped for a second page would throw on the
// unmocked request, so the single-request-per-call rule is enforced structurally here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

import { mapHttpError } from '../../src/api/errors.js';
import { createHttpClient } from '../../src/api/http.js';
import { LIST_MANAGE_USD } from '../../src/core/budget.js';
import { XError, apiError } from '../../src/core/errors.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry } from '../../src/core/registry.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import type {
  RawList,
  RawListResponse,
  RawSingleResponse,
  RawTweet,
  RawUser,
} from '../../src/core/render.js';
import type { AnyToolDef, ToolContext } from '../../src/core/tooldef.js';
import { renderStructuredResult, toolOutputSchema } from '../../src/mcp/structured.js';
import {
  listsTools,
  xListCreate,
  xListDelete,
  xListFollowSet,
  xListGet,
  xListMemberSet,
  xListMembers,
  xListPinSet,
  xListTimeline,
  xListUpdate,
  xListsOwned,
} from '../../src/tools/lists.js';

import { loadFixture, makePorts, mockHttp } from '../helpers/index.js';
import { reservation } from '../helpers/cost.js';
import type { MockHttp } from '../helpers/index.js';

/** The wrapper shape of the error fixtures under test/fixtures/errors/. */
interface ErrorFixture {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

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

/** Assert the rejection is a typed `validation` XError whose message matches `re`. */
function isValidation(re: RegExp) {
  return (err: unknown): boolean => {
    assert.ok(XError.is(err), 'expected an XError');
    assert.equal(err.kind, 'validation');
    assert.match(err.message, re);
    return true;
  };
}

/**
 * A registry with permissive gates that counts budget checks (pipeline step 4), so a test
 * can prove a local refusal happens at schema validation (step 1) and is never charged
 * (delta audit 09 Finding 1 residual). Mirrors `test/tools/posts.test.ts`'s helper of the same name.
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

// The list-object projection getList/ownedLists request (must mirror api/endpoints/lists).
const LIST_PROJECTION = {
  'list.fields': 'description,follower_count,member_count,private,owner_id',
  expansions: 'owner_id',
  'user.fields': 'username,name',
} as const;

// The member projection listMembers requests (mirrors api/endpoints/users USER_FIELDS).
const MEMBERS_PROJECTION = {
  'user.fields':
    'created_at,description,location,public_metrics,protected,url,verified,username,name',
} as const;

// The tweet projection listTimeline requests (mirrors api/endpoints/timelines).
const TIMELINE_FIELD_PARAMS = {
  'tweet.fields':
    'created_at,public_metrics,referenced_tweets,attachments,note_tweet,entities,author_id,paid_partnership',
  expansions:
    'author_id,referenced_tweets.id,referenced_tweets.id.author_id,attachments.media_keys',
  'user.fields': 'username,name,verified',
  'media.fields': 'type,url,preview_image_url,alt_text',
} as const;

// The user.fields projection the users-package resolvers request (users/me, by/username).
const USERS_PROJECTION = MEMBERS_PROJECTION;
// The lean projection the auth-package GET /2/users/me requests (selfUserId seam).
const AUTH_ME_QUERY = { 'user.fields': 'username,name' } as const;

/** The list id in test/fixtures/lists/single.json / owned-page.json. */
const LIST_ID = '1900000000000000001';
/** The authenticated user's id in test/fixtures/users/me.json (users projection). */
const USERS_ME_ID = '1526228120226357248';
/** The authenticated user's id in test/fixtures/auth/me.json (lean projection). */
const AUTH_ME_ID = '9';

/** Queue the lean `GET /2/users/me` the follow/pin writes start with (id "9"). */
function interceptAuthMe(mock: MockHttp): void {
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: AUTH_ME_QUERY })
    .reply(200, loadFixture<Record<string, unknown>>('auth/me.json'));
}

// The compact page shape the paginated handlers return, narrowed for asserts.
interface CompactPageResult {
  readonly items: readonly Record<string, unknown>[];
  readonly result_count: number;
  readonly next_token?: string;
  readonly note?: string;
}

// --- Contract axes (MCP-4, POL-5) -------------------------------------------------

test('listsTools exposes the ten merged list tools with the docs/03 axes (MCP-4)', () => {
  assert.deepEqual(
    listsTools.map((t) => t.name),
    [
      'x_list_create',
      'x_list_update',
      'x_list_delete',
      'x_list_get',
      'x_lists_owned',
      'x_list_member_set',
      'x_list_members',
      'x_list_timeline',
      'x_list_follow_set',
      'x_list_pin_set',
    ],
  );
  for (const tool of listsTools) {
    assert.equal(tool.phase, 3);
    assert.equal(tool.annotations.openWorldHint, true);
  }

  // Policy cells per docs/03.
  assert.equal(xListCreate.policy, 'write:content');
  assert.equal(xListUpdate.policy, 'write:content');
  assert.equal(xListMemberSet.policy, 'write:content');
  assert.equal(xListDelete.policy, 'destructive:content');
  assert.equal(xListFollowSet.policy, 'write:engagement');
  assert.equal(xListPinSet.policy, 'write:engagement');
  for (const tool of [xListGet, xListsOwned, xListMembers, xListTimeline]) {
    assert.equal(tool.policy, 'read:content');
    assert.equal(tool.availability, 'app+user');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual([...tool.scopes], ['tweet.read', 'users.read', 'list.read']);
  }

  // Cost classes per docs/03.
  assert.equal(xListCreate.cost, 'w:list');
  assert.equal(xListGet.cost, 'r:list');
  assert.deepEqual(reservation(xListsOwned), ['owned', 100]);
  assert.deepEqual(reservation(xListMembers, { list: '1', max_results: 7 }), ['r:user', 7]);
  assert.deepEqual(reservation(xListTimeline, { list: '1' }), ['r:post', 100]);
  for (const tool of [xListUpdate, xListDelete, xListMemberSet, xListFollowSet, xListPinSet]) {
    // Priced flat at List: Manage ($0.005/op, docs/01 App. B) — a resolver, not a class string.
    assert.equal(typeof tool.cost, 'function');
  }

  // Writes: user-only, list.write scope, non-read annotations (MCP-4).
  const writes = [
    xListCreate,
    xListUpdate,
    xListDelete,
    xListMemberSet,
    xListFollowSet,
    xListPinSet,
  ];
  for (const tool of writes) {
    assert.equal(tool.availability, 'user-only');
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.deepEqual([...tool.scopes], ['tweet.read', 'users.read', 'list.write']);
  }
  // Reversible merged writes are idempotent, never destructive.
  for (const tool of [xListUpdate, xListMemberSet, xListFollowSet, xListPinSet]) {
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
  }
  // Plain create: not destructive, and no idempotent claim (repeat calls create more lists).
  assert.equal(xListCreate.annotations.destructiveHint, false);
  assert.equal(xListCreate.annotations.idempotentHint, undefined);
});

test('x_list_update / delete / member_set / follow_set / pin_set price flat at List: Manage (docs/01 App. B)', () => {
  const updateCost = xListUpdate.cost;
  assert.ok(typeof updateCost === 'function', 'x_list_update cost must be a resolver');
  assert.deepEqual(updateCost({ list_id: LIST_ID, private: true }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });

  const deleteCost = xListDelete.cost;
  assert.ok(typeof deleteCost === 'function', 'x_list_delete cost must be a resolver');
  assert.deepEqual(deleteCost({ list_id: LIST_ID }), { class: 'w:action', usd: LIST_MANAGE_USD });

  const memberCost = xListMemberSet.cost;
  assert.ok(typeof memberCost === 'function', 'x_list_member_set cost must be a resolver');
  assert.deepEqual(memberCost({ list_id: LIST_ID, user: '101', action: 'add' }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });
  assert.deepEqual(memberCost({ list_id: LIST_ID, user: '101', action: 'remove' }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });

  const followCost = xListFollowSet.cost;
  assert.ok(typeof followCost === 'function', 'x_list_follow_set cost must be a resolver');
  assert.deepEqual(followCost({ list_id: LIST_ID, action: 'follow' }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });
  assert.deepEqual(followCost({ list_id: LIST_ID, action: 'unfollow' }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });

  const pinCost = xListPinSet.cost;
  assert.ok(typeof pinCost === 'function', 'x_list_pin_set cost must be a resolver');
  assert.deepEqual(pinCost({ list_id: LIST_ID, action: 'pin' }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });
  assert.deepEqual(pinCost({ list_id: LIST_ID, action: 'unpin' }), {
    class: 'w:action',
    usd: LIST_MANAGE_USD,
  });
});

test('POL-5: x_list_delete is standalone destructive:content — never behind an action enum', () => {
  assert.equal(xListDelete.policy, 'destructive:content');
  assert.equal(xListDelete.annotations.destructiveHint, true);
  assert.equal(xListDelete.annotations.idempotentHint, false);
  // Standalone: the input carries ONLY the list id; a smuggled `action` key is refused
  // (.strict()), so deletion can never hide behind an enum.
  assert.equal(xListDelete.input.safeParse({ list_id: '1' }).success, true);
  assert.equal(xListDelete.input.safeParse({ list_id: '1', action: 'delete' }).success, false);
});

// --- x_list_create ---------------------------------------------------------------

test('create: POST /2/lists with name/description/private, returns the new list id', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/lists',
      method: 'POST',
      body: '{"name":"AI builders","description":"People shipping agent tooling.","private":true}',
    })
    .reply(200, { data: { id: LIST_ID, name: 'AI builders' } });

  const out = await xListCreate.handler(
    { name: 'AI builders', description: 'People shipping agent tooling.', private: true },
    contextFor(mock),
  );

  assert.deepEqual(out.data, { list_id: LIST_ID, name: 'AI builders', private: true });
  assert.equal(out.summary, `Created list "AI builders" (id ${LIST_ID}).`);
  mock.assertDone();
  await mock.close();
});

test('DRIFT-1: create with an empty 2xx envelope still succeeds with an empty id', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/lists', method: 'POST', body: '{"name":"Bare"}' }).reply(200, {});

  const out = await xListCreate.handler({ name: 'Bare' }, contextFor(mock));

  assert.deepEqual(out.data, { list_id: '', name: 'Bare', private: false });
  assert.equal(out.summary, 'Created list "Bare".');
  mock.assertDone();
  await mock.close();
});

test('DRIFT-1: create keeps usable fields of a malformed list receipt', async () => {
  const schema: Record<string, unknown> | undefined = toolOutputSchema('x_list_create');
  assert.ok(schema);
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const mock = mockHttp();
  try {
    for (const { data, listId, name } of [
      { data: { id: LIST_ID, name: { toString: false } }, listId: LIST_ID, name: 'Local' },
      { data: { id: 123, name: 'Re\u202emote' }, listId: '', name: 'Remote' },
      { data: { id: { toString: false }, name: '   ' }, listId: '', name: 'Local' },
      { data: { id: 'not-an-id', name: '\u200b' }, listId: '', name: 'Local' },
    ]) {
      const input = { name: 'Lo\u200bcal', private: true };
      mock.pool
        .intercept({ path: '/2/lists', method: 'POST', body: JSON.stringify(input) })
        .reply(201, { data });
      const out = await xListCreate.handler(input, contextFor(mock));
      assert.deepEqual(out.data, { list_id: listId, name, private: true });
      const suffix = listId === '' ? '' : ` (id ${listId})`;
      assert.equal(out.summary, `Created list "${name}"${suffix}.`);
      const meta = { cost_usd: 0, session_total_usd: 0 };
      const verdict = validate(renderStructuredResult({ ...out, meta }).structuredContent);
      assert.ok(verdict.valid, verdict.errorMessage);
    }
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

// --- x_list_update ---------------------------------------------------------------

test('update: PUT /2/lists/:id sends only the provided fields; accepts a list URL (REND-8)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'PUT', body: '{"name":"Renamed"}' })
    .reply(200, { data: { updated: true } });

  // The list URL form normalizes to the canonical numeric id before the request.
  const out = await xListUpdate.handler(
    { list_id: `https://x.com/i/lists/${LIST_ID}`, name: 'Renamed' },
    contextFor(mock),
  );

  assert.deepEqual(out.data, { list_id: LIST_ID, updated: true });
  mock.assertDone();
  await mock.close();
});

test('update: a description-only change sends exactly that field in the PUT body', async () => {
  const mock = mockHttp();
  // The body pin proves name/private are OMITTED, not sent as null/undefined placeholders.
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}`,
      method: 'PUT',
      body: '{"description":"Now with a blurb."}',
    })
    .reply(200, { data: { updated: true } });

  const out = await xListUpdate.handler(
    { list_id: LIST_ID, description: 'Now with a blurb.' },
    contextFor(mock),
  );

  assert.deepEqual(out.data, { list_id: LIST_ID, updated: true });
  assert.equal(out.summary, `Updated list ${LIST_ID}.`);
  mock.assertDone();
  await mock.close();
});

test('update with no fields is a validation error before any request', async () => {
  await assert.rejects(
    () => xListUpdate.handler({ list_id: LIST_ID }, noHttpCtx()),
    isValidation(/at least one of name, description, or private/),
  );
});

// --- x_list_delete (POL-5: destructive, standalone) ------------------------------

test('POL-5: delete sends DELETE /2/lists/:id and reports the deleted state', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'DELETE' })
    .reply(200, { data: { deleted: true } });

  const out = await xListDelete.handler({ list_id: LIST_ID }, contextFor(mock));

  assert.deepEqual(out.data, { list_id: LIST_ID, deleted: true });
  assert.equal(out.summary, `Deleted list ${LIST_ID}.`);
  mock.assertDone();
  await mock.close();
});

test('delete of a nonexistent list surfaces a typed not-found error', async () => {
  // Deliberately NOT the x_post_delete POST-5 already-deleted mapping: a missing list id
  // more often means a WRONG id than a repeated delete, so the not-found propagates.
  const fx = loadFixture<ErrorFixture>('errors/404-not-found.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/lists/999', method: 'DELETE' })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });

  await assert.rejects(
    () => xListDelete.handler({ list_id: '999' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'not-found');
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

// --- x_list_get ------------------------------------------------------------------

test('get: GET /2/lists/:id renders the compact list with the owner handle', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'GET', query: LIST_PROJECTION })
    .reply(200, loadFixture<RawSingleResponse<RawList>>('lists/single.json'));

  const out = await xListGet.handler({ list_id: LIST_ID }, contextFor(mock));

  assert.deepEqual(out.data, {
    id: LIST_ID,
    name: 'AI builders',
    description: 'People shipping agent tooling.',
    private: false,
    member_count: 42,
    follower_count: 7,
    owner: '@alice_dev',
  });
  // REND-6: a resolved list carries third-party name/description text, so the untrusted-
  // content note rides on `summary` (CompactList has no `note` field of its own).
  assert.equal(out.summary, `List "AI builders" (id ${LIST_ID}). ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('REND-5: a list without owner includes renders with `owner` omitted, no crash', async () => {
  const fixture = loadFixture<RawSingleResponse<RawList>>('lists/single.json');
  const mock = mockHttp();
  // Same list object, but the `includes.users` expansion is missing from the envelope.
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'GET', query: LIST_PROJECTION })
    .reply(200, { data: fixture.data });

  const out = await xListGet.handler({ list_id: LIST_ID }, contextFor(mock));
  const list = out.data as Record<string, unknown>;

  assert.equal(list['name'], 'AI builders');
  assert.ok(!('owner' in list), 'owner must be omitted when unresolvable');
  mock.assertDone();
  await mock.close();
});

test('REND-10: get with raw:true returns the exact API envelope', async () => {
  const fixture = loadFixture<RawSingleResponse<RawList>>('lists/single.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'GET', query: LIST_PROJECTION })
    .reply(200, fixture);

  const out = await xListGet.handler({ list_id: LIST_ID, raw: true }, contextFor(mock));

  assert.deepEqual(out.data, fixture); // exact envelope, includes and all
  // `raw` skips sanitization, so it must NOT skip the REND-6 warning too (T-320 F4).
  assert.equal(out.summary, `Raw list ${LIST_ID}. ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('DRIFT-1: get with a data-less 200 renders an empty compact list, no crash', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'GET', query: LIST_PROJECTION })
    .reply(200, {});

  const out = await xListGet.handler({ list_id: LIST_ID }, contextFor(mock));

  // Every optional field is omitted; the required id/name degrade to empty strings.
  assert.deepEqual(out.data, { id: '', name: '' });
  // REND-6: nothing third-party actually came back (no `data` in the envelope), so no note —
  // matches the batch tools' items.length > 0 gate.
  assert.equal(out.summary, `List "" (id ${LIST_ID}).`);
  mock.assertDone();
  await mock.close();
});

test('REND-2, REND-7: get with a 200 carrying only errors[] is a typed not-found, no detail leak', async () => {
  const fixture = loadFixture<object>('lists/not-found.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'GET', query: LIST_PROJECTION })
    .reply(200, fixture);

  // Rendering `{}` here would report a real, empty list named "" — the missing list must
  // fail typed instead, with only the controlled reason from the fixed vocabulary.
  await assert.rejects(
    () => xListGet.handler({ list_id: LIST_ID }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(err instanceof XError);
      assert.equal(err.kind, 'not-found');
      assert.equal(err.message, `List ${LIST_ID} could not be read (not-found).`);
      assert.doesNotMatch(err.message, /SENTINEL_SECRET|Could not find/);
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('REND-10: get raw:true passes an errors-only 200 through untouched', async () => {
  const fixture = loadFixture<object>('lists/not-found.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'GET', query: LIST_PROJECTION })
    .reply(200, fixture);

  const out = await xListGet.handler({ list_id: LIST_ID, raw: true }, contextFor(mock));

  assert.deepEqual(out.data, fixture); // raw is the exact API JSON, errors[] included
  mock.assertDone();
  await mock.close();
});

// --- x_lists_owned ---------------------------------------------------------------

test('COST-3: owned lists take the Owned Reads price only for "me"', () => {
  const priceOf = (input: { user?: string; max_results?: number }) => {
    const { cost } = xListsOwned;
    assert.ok(typeof cost === 'function');
    return cost({ max_results: 10, ...input });
  };
  assert.deepEqual(priceOf({ user: ' ME ' }), priceOf({}));
  assert.equal(JSON.stringify(priceOf({})).includes('"owned"'), true);
  for (const user of ['@BillGates', '50393960']) {
    assert.equal(JSON.stringify(priceOf({ user })).includes('"r:list"'), true);
  }
});

test('owned: user defaults to "me", renders a compact list page (REND-8/REND-6)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: USERS_PROJECTION })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/me.json'));
  mock.pool
    .intercept({
      path: `/2/users/${USERS_ME_ID}/owned_lists`,
      method: 'GET',
      query: LIST_PROJECTION,
    })
    .reply(200, loadFixture<RawListResponse<RawList>>('lists/owned-page.json'));

  const out = await xListsOwned.handler({}, contextFor(mock));
  const page = out.data as CompactPageResult;

  assert.equal(page.result_count, 2);
  assert.equal(out.units, 2); // COST-3: billed per list the page returned
  assert.equal(page.next_token, 'owned-cursor-2');
  assert.equal(page.items[0]?.['owner'], '@alice_dev');
  assert.equal(page.items[1]?.['private'], true);
  assert.ok(page.note);
  assert.match(page.note, /third-party text/); // REND-6 untrusted-content note
  assert.equal(out.summary, '2 result(s), more available.');
  mock.assertDone();
  await mock.close();
});

test('REND-8/REND-1/PAGE-4: owned resolves a @handle; an empty page has the zero note and no next_token', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/by/username/BillGates', method: 'GET', query: USERS_PROJECTION })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/handle-lookup-hit.json'));
  mock.pool
    .intercept({ path: '/2/users/50393960/owned_lists', method: 'GET', query: LIST_PROJECTION })
    .reply(200, loadFixture<RawListResponse<RawList>>('lists/owned-empty.json'));

  const out = await xListsOwned.handler({ user: '@BillGates' }, contextFor(mock));
  const page = out.data as CompactPageResult;

  assert.equal(page.result_count, 0);
  assert.equal(page.next_token, undefined); // PAGE-4: last page omits the cursor entirely
  assert.equal(page.note, 'No results matched this query.'); // REND-1
  mock.assertDone();
  await mock.close();
});

test('REND-8: an unknown handle is not-found and the owned-lists read is never spent', async () => {
  const mock = mockHttp();
  // ONLY the handle lookup is queued: assertDone() proves no owned_lists request followed.
  mock.pool
    .intercept({ path: '/2/users/by/username/ghost', method: 'GET', query: USERS_PROJECTION })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/handle-lookup-miss.json'));

  await assert.rejects(
    () => xListsOwned.handler({ user: '@ghost' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err), 'expected an XError');
      assert.equal(err.kind, 'not-found');
      assert.match(err.message, /No X user found for handle "@ghost"/);
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('REND-10: owned raw:true without max_results sends the raw default and returns the exact page', async () => {
  const fixture = loadFixture<RawListResponse<RawList>>('lists/owned-page.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: USERS_PROJECTION })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/me.json'));
  // With no size asked for, the raw read sends the raw default (10) — X's own default for
  // owned lists is 100, which would breach the 25-item raw cap.
  mock.pool
    .intercept({
      path: `/2/users/${USERS_ME_ID}/owned_lists`,
      method: 'GET',
      query: { ...LIST_PROJECTION, max_results: '10' },
    })
    .reply(200, fixture);

  const out = await xListsOwned.handler({ raw: true }, contextFor(mock));

  assert.deepEqual(out.data, fixture); // exact envelope: includes/meta and all
  assert.equal(out.summary, `2 raw result(s). ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('owned: a me response without an id maps to a typed api error', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: USERS_PROJECTION })
    .reply(200, {});

  await assert.rejects(
    () => xListsOwned.handler({}, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'api');
      assert.match(err.message, /no user id/);
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

// --- x_list_members --------------------------------------------------------------

test('PAGE-3: members clamps max_results above the 1-100 window down to 100 and notes it', async () => {
  const mock = mockHttp();
  // Intercept pins max_results=100 (clamped), not 150 (requested): a match proves the
  // clamp reached the wire, since undici string-compares the full sorted query.
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}/members`,
      method: 'GET',
      query: { ...MEMBERS_PROJECTION, max_results: '100' },
    })
    .reply(200, loadFixture<RawListResponse<RawUser>>('lists/members-page.json'));

  const out = await xListMembers.handler({ list_id: LIST_ID, max_results: 150 }, contextFor(mock));
  const page = out.data as CompactPageResult;

  assert.equal(page.result_count, 2);
  assert.equal(page.next_token, 'members-cursor-2');
  assert.equal(page.items[0]?.['handle'], '@alice_dev');
  assert.ok(page.note);
  assert.match(
    page.note,
    /max_results adjusted to 100 \(this endpoint accepts 1-100; requested 150\)/,
  );
  assert.match(page.note, /third-party text/); // clamp note is PREFIXED to the REND-6 note
  mock.assertDone();
  await mock.close();
});

test('REND-10: members raw:true returns the envelope; a data-less 200 counts as 0', async () => {
  const mock = mockHttp();
  // DRIFT-1: a degraded envelope with no `data` array still summarizes rather than crash.
  // REND-10: with no size asked for, the raw read sends the raw default (10), not X's 100.
  const envelope = { meta: { result_count: 0 } };
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}/members`,
      method: 'GET',
      query: { ...MEMBERS_PROJECTION, max_results: '10' },
    })
    .reply(200, envelope);

  const out = await xListMembers.handler({ list_id: LIST_ID, raw: true }, contextFor(mock));

  assert.deepEqual(out.data, envelope);
  assert.equal(out.summary, `0 raw result(s). ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('members: a fractional max_results is a validation error before any request', async () => {
  await assert.rejects(
    () => xListMembers.handler({ list_id: LIST_ID, max_results: 10.5 }, noHttpCtx()),
    isValidation(/max_results must be a whole number/),
  );
});

// --- x_list_timeline -------------------------------------------------------------

test('PAGE-1: timeline sends page_token verbatim as pagination_token; posts carry canonical urls (REND-4)', async () => {
  // The `toCursor` bridge maps the tool's `page_token` to the v2 `pagination_token` request
  // cursor and back to the response's `next_token`; X's rejection of a stale cursor is the
  // PAGE-2 test right after this one.
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}/tweets`,
      method: 'GET',
      query: { ...TIMELINE_FIELD_PARAMS, pagination_token: 'cursor==abc' },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('search/recent-page.json'));

  const out = await xListTimeline.handler(
    { list_id: LIST_ID, page_token: 'cursor==abc' },
    contextFor(mock),
  );
  const page = out.data as CompactPageResult;

  assert.equal(page.result_count, 3);
  assert.equal(page.next_token, 'abc');
  // REND-4: every compact post carries the canonical status permalink.
  for (const item of page.items) {
    assert.match(String(item['url']), /^https:\/\/x\.com\/i\/status\/\d+$/);
  }
  assert.ok(page.note);
  assert.match(page.note, /third-party text/); // REND-6
  mock.assertDone();
  await mock.close();
});

test('PAGE-2: X rejecting a stale page_token surfaces as validation (restart), never api', async () => {
  const scenario = loadFixture<{ status: number; headers: Record<string, string>; body: object }>(
    'errors/400-invalid-pagination-token.json',
  );
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}/tweets`,
      method: 'GET',
      query: { ...TIMELINE_FIELD_PARAMS, pagination_token: 'cursor==stale' },
    })
    .reply(scenario.status, scenario.body, { headers: scenario.headers });

  await assert.rejects(
    () =>
      xListTimeline.handler({ list_id: LIST_ID, page_token: 'cursor==stale' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.equal(err.fix, 'agent');
      assert.match(err.message, /restart from the first page/);
      assert.equal(err.data.http_status, 400);
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('REND-10: timeline raw:true returns the exact API JSON and caps max_results at 25', async () => {
  const fixture = loadFixture<RawListResponse<RawTweet>>('search/recent-page.json');
  const mock = mockHttp();
  // Pins max_results=25 (the raw ceiling), not 100 (requested).
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}/tweets`,
      method: 'GET',
      query: { ...TIMELINE_FIELD_PARAMS, max_results: '25' },
    })
    .reply(200, fixture);

  const out = await xListTimeline.handler(
    { list_id: LIST_ID, raw: true, max_results: 100 },
    contextFor(mock),
  );

  assert.deepEqual(out.data, fixture); // exact envelope, includes/meta and all
  assert.equal(out.summary, `3 raw result(s). ${UNTRUSTED_CONTENT_NOTE}`); // T-320 F4
  mock.assertDone();
  await mock.close();
});

// --- x_list_member_set -----------------------------------------------------------

test('member add: resolves the @handle then POSTs /2/lists/:id/members with user_id', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/by/username/BillGates', method: 'GET', query: USERS_PROJECTION })
    .reply(200, loadFixture<RawSingleResponse<RawUser>>('users/handle-lookup-hit.json'));
  mock.pool
    .intercept({
      path: `/2/lists/${LIST_ID}/members`,
      method: 'POST',
      body: '{"user_id":"50393960"}',
    })
    .reply(200, { data: { is_member: true } });

  const out = await xListMemberSet.handler(
    { list_id: LIST_ID, user: '@BillGates', action: 'add' },
    contextFor(mock),
  );

  assert.deepEqual(out.data, {
    list_id: LIST_ID,
    user_id: '50393960',
    action: 'add',
    is_member: true,
  });
  assert.equal(out.summary, `Added user 50393960 to list ${LIST_ID}.`);
  mock.assertDone();
  await mock.close();
});

test('member remove: a numeric user id passes through to DELETE /2/lists/:id/members/:user_id', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}/members/101`, method: 'DELETE' })
    .reply(200, { data: { is_member: false } });

  const out = await xListMemberSet.handler(
    { list_id: LIST_ID, user: '101', action: 'remove' },
    contextFor(mock),
  );

  assert.deepEqual(out.data, {
    list_id: LIST_ID,
    user_id: '101',
    action: 'remove',
    is_member: false,
  });
  mock.assertDone();
  await mock.close();
});

// --- x_list_follow_set / x_list_pin_set ------------------------------------------

test('follow: GET /2/users/me then POST /2/users/:id/followed_lists with the list_id body', async () => {
  const mock = mockHttp();
  interceptAuthMe(mock);
  mock.pool
    .intercept({
      path: `/2/users/${AUTH_ME_ID}/followed_lists`,
      method: 'POST',
      body: `{"list_id":"${LIST_ID}"}`,
    })
    .reply(200, { data: { following: true } });

  const out = await xListFollowSet.handler(
    { list_id: LIST_ID, action: 'follow' },
    contextFor(mock),
  );

  assert.deepEqual(out.data, { list_id: LIST_ID, action: 'follow', following: true });
  assert.equal(out.summary, `Followed list ${LIST_ID}.`);
  mock.assertDone();
  await mock.close();
});

test('unfollow: DELETE /2/users/:id/followed_lists/:list_id', async () => {
  const mock = mockHttp();
  interceptAuthMe(mock);
  mock.pool
    .intercept({ path: `/2/users/${AUTH_ME_ID}/followed_lists/${LIST_ID}`, method: 'DELETE' })
    .reply(200, { data: { following: false } });

  const out = await xListFollowSet.handler(
    { list_id: LIST_ID, action: 'unfollow' },
    contextFor(mock),
  );

  assert.deepEqual(out.data, { list_id: LIST_ID, action: 'unfollow', following: false });
  mock.assertDone();
  await mock.close();
});

test('pin/unpin: POST and DELETE /2/users/:id/pinned_lists', async () => {
  const mock = mockHttp();
  interceptAuthMe(mock);
  mock.pool
    .intercept({
      path: `/2/users/${AUTH_ME_ID}/pinned_lists`,
      method: 'POST',
      body: `{"list_id":"${LIST_ID}"}`,
    })
    .reply(200, { data: { pinned: true } });
  const pinOut = await xListPinSet.handler({ list_id: LIST_ID, action: 'pin' }, contextFor(mock));
  assert.deepEqual(pinOut.data, { list_id: LIST_ID, action: 'pin', pinned: true });

  interceptAuthMe(mock);
  mock.pool
    .intercept({ path: `/2/users/${AUTH_ME_ID}/pinned_lists/${LIST_ID}`, method: 'DELETE' })
    .reply(200, { data: { pinned: false } });
  const unpinOut = await xListPinSet.handler(
    { list_id: LIST_ID, action: 'unpin' },
    contextFor(mock),
  );
  assert.deepEqual(unpinOut.data, { list_id: LIST_ID, action: 'unpin', pinned: false });
  assert.equal(unpinOut.summary, `Unpinned list ${LIST_ID}.`);
  mock.assertDone();
  await mock.close();
});

// --- DRIFT-1 across the write family ---------------------------------------------

test('DRIFT-1: missing list write bodies retain the documented success fallbacks', async () => {
  const mock = mockHttp();
  try {
    mock.pool.intercept({ path: '/2/lists', method: 'POST' }).reply(201, '');
    const created = await xListCreate.handler({ name: 'Local' }, contextFor(mock));
    assert.deepEqual(created.data, { list_id: '', name: 'Local', private: false });
    mock.pool.intercept({ path: `/2/lists/${LIST_ID}`, method: 'PUT' }).reply(200, 'null');
    const input = { list_id: LIST_ID, private: true };
    const updated = await xListUpdate.handler(input, contextFor(mock));
    assert.deepEqual(updated.data, { list_id: LIST_ID, updated: true });
    mock.pool.intercept({ path: `/2/lists/${LIST_ID}`, method: 'DELETE' }).reply(204);
    const deleted = await xListDelete.handler({ list_id: LIST_ID }, contextFor(mock));
    assert.deepEqual(deleted.data, { list_id: LIST_ID, deleted: true });
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('a list update or deletion with a negative receipt never claims success', async () => {
  const mock = mockHttp();
  try {
    mock.pool
      .intercept({ path: `/2/lists/${LIST_ID}`, method: 'PUT' })
      .reply(200, { data: { updated: false } });
    const input = { list_id: LIST_ID, private: true };
    const updated = await xListUpdate.handler(input, contextFor(mock));
    assert.deepEqual(updated.data, { list_id: LIST_ID, updated: false });
    assert.equal(updated.summary, `List ${LIST_ID} was not updated.`);
    mock.pool
      .intercept({ path: `/2/lists/${LIST_ID}`, method: 'DELETE' })
      .reply(200, { data: { deleted: false } });
    const deleted = await xListDelete.handler({ list_id: LIST_ID }, contextFor(mock));
    assert.deepEqual(deleted.data, { list_id: LIST_ID, deleted: false });
    assert.equal(deleted.summary, `List ${LIST_ID} was not deleted.`);
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('list toggles report the actual state when X did not apply the change', async () => {
  const mock = mockHttp();
  try {
    mock.pool
      .intercept({ path: `/2/lists/${LIST_ID}/members/101`, method: 'DELETE' })
      .reply(200, { data: { is_member: true } });
    const member = await xListMemberSet.handler(
      { list_id: LIST_ID, user: '101', action: 'remove' },
      contextFor(mock),
    );
    assert.equal(member.summary, `User 101 is still a member of list ${LIST_ID}.`);
    mock.pool
      .intercept({ path: `/2/lists/${LIST_ID}/members`, method: 'POST' })
      .reply(200, { data: { is_member: false } });
    const added = await xListMemberSet.handler(
      { list_id: LIST_ID, user: '101', action: 'add' },
      contextFor(mock),
    );
    assert.equal(added.summary, `User 101 is not a member of list ${LIST_ID}.`);
    interceptAuthMe(mock);
    mock.pool
      .intercept({ path: `/2/users/${AUTH_ME_ID}/followed_lists`, method: 'POST' })
      .reply(200, { data: { following: false } });
    const follow = await xListFollowSet.handler(
      { list_id: LIST_ID, action: 'follow' },
      contextFor(mock),
    );
    assert.equal(follow.summary, `Not following list ${LIST_ID}.`);
    interceptAuthMe(mock);
    mock.pool
      .intercept({ path: `/2/users/${AUTH_ME_ID}/followed_lists/${LIST_ID}`, method: 'DELETE' })
      .reply(200, { data: { following: true } });
    const unfollow = await xListFollowSet.handler(
      { list_id: LIST_ID, action: 'unfollow' },
      contextFor(mock),
    );
    assert.equal(unfollow.summary, `Still following list ${LIST_ID}.`);
    interceptAuthMe(mock);
    mock.pool
      .intercept({ path: `/2/users/${AUTH_ME_ID}/pinned_lists/${LIST_ID}`, method: 'DELETE' })
      .reply(200, { data: { pinned: true } });
    const pin = await xListPinSet.handler({ list_id: LIST_ID, action: 'unpin' }, contextFor(mock));
    assert.equal(pin.summary, `List ${LIST_ID} is still pinned.`);
    interceptAuthMe(mock);
    mock.pool
      .intercept({ path: `/2/users/${AUTH_ME_ID}/pinned_lists`, method: 'POST' })
      .reply(200, { data: { pinned: false } });
    const pinInput = { list_id: LIST_ID, action: 'pin' } as const;
    const requested = await xListPinSet.handler(pinInput, contextFor(mock));
    assert.equal(requested.summary, `List ${LIST_ID} is not pinned.`);
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('an unreadable list outcome calls for verification instead of a retry', async () => {
  const mock = mockHttp();
  try {
    mock.pool
      .intercept({ path: `/2/lists/${LIST_ID}`, method: 'DELETE' })
      .reply(200, { data: { deleted: 'false' } });
    await assert.rejects(
      () => xListDelete.handler({ list_id: LIST_ID }, contextFor(mock)),
      (err: unknown) =>
        XError.is(err) && err.kind === 'api' && !err.retryable && /Verify/.test(err.message),
    );
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('DRIFT-1: empty 2xx envelopes fall back to the requested state across the list writes', async () => {
  const mock = mockHttp();

  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}`, method: 'PUT', body: '{"private":true}' })
    .reply(200, {});
  const upd = await xListUpdate.handler({ list_id: LIST_ID, private: true }, contextFor(mock));
  assert.deepEqual(upd.data, { list_id: LIST_ID, updated: true });

  mock.pool.intercept({ path: `/2/lists/${LIST_ID}`, method: 'DELETE' }).reply(200, {});
  const del = await xListDelete.handler({ list_id: LIST_ID }, contextFor(mock));
  assert.deepEqual(del.data, { list_id: LIST_ID, deleted: true });

  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}/members`, method: 'POST', body: '{"user_id":"101"}' })
    .reply(200, {});
  const mem = await xListMemberSet.handler(
    { list_id: LIST_ID, user: '101', action: 'add' },
    contextFor(mock),
  );
  assert.deepEqual(mem.data, {
    list_id: LIST_ID,
    user_id: '101',
    action: 'add',
    is_member: true,
  });

  interceptAuthMe(mock);
  mock.pool
    .intercept({
      path: `/2/users/${AUTH_ME_ID}/followed_lists`,
      method: 'POST',
      body: `{"list_id":"${LIST_ID}"}`,
    })
    .reply(200, {});
  const fol = await xListFollowSet.handler(
    { list_id: LIST_ID, action: 'follow' },
    contextFor(mock),
  );
  assert.deepEqual(fol.data, { list_id: LIST_ID, action: 'follow', following: true });

  interceptAuthMe(mock);
  mock.pool
    .intercept({ path: `/2/users/${AUTH_ME_ID}/pinned_lists/${LIST_ID}`, method: 'DELETE' })
    .reply(200, {});
  const pin = await xListPinSet.handler({ list_id: LIST_ID, action: 'unpin' }, contextFor(mock));
  assert.deepEqual(pin.data, { list_id: LIST_ID, action: 'unpin', pinned: false });

  mock.assertDone();
  await mock.close();
});

// --- Normalization before HTTP (REND-8) ------------------------------------------

test('REND-8: malformed list references are validation errors before any request', async () => {
  await assert.rejects(
    () => xListGet.handler({ list_id: 'not a list!!' }, noHttpCtx()),
    isValidation(/Not a recognized X list id or list URL/),
  );
  await assert.rejects(
    () => xListDelete.handler({ list_id: '@somehandle' }, noHttpCtx()),
    isValidation(/Not a recognized X list id or list URL/),
  );
  await assert.rejects(
    () => xListTimeline.handler({ list_id: '   ' }, noHttpCtx()),
    isValidation(/Empty list reference/),
  );
  // An overlong garbage value is echoed truncated (77 chars + '...'), never verbatim.
  await assert.rejects(
    () => xListGet.handler({ list_id: `garbage-${'x'.repeat(100)}` }, noHttpCtx()),
    isValidation(/garbage-x{69}\.\.\./),
  );
  // A profile URL is not a list reference.
  await assert.rejects(
    () => xListMembers.handler({ list_id: 'https://x.com/some_user' }, noHttpCtx()),
    isValidation(/Not a recognized X list id or list URL/),
  );
});

test('x_list_get.input.safeParse rejects a malformed list_id, naming the field', () => {
  const rejected = xListGet.input.safeParse({ list_id: 'not a list!!' });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    const issue = rejected.error.issues[0];
    assert.deepEqual(issue?.path, ['list_id']);
    assert.match(issue?.message ?? '', /Not a recognized X list id or list URL/);
  }
});

test('x_list_members.input.safeParse rejects a malformed list_id, naming the field', () => {
  const rejected = xListMembers.input.safeParse({ list_id: '@somehandle' });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    const issue = rejected.error.issues[0];
    assert.deepEqual(issue?.path, ['list_id']);
    assert.match(issue?.message ?? '', /Not a recognized X list id or list URL/);
  }
});

test('x_list_timeline.input.safeParse rejects a malformed list_id, naming the field', () => {
  const rejected = xListTimeline.input.safeParse({ list_id: '   ' });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    const issue = rejected.error.issues[0];
    assert.deepEqual(issue?.path, ['list_id']);
    assert.match(issue?.message ?? '', /Empty list reference/);
  }
});

test('a malformed list_id rejects before the budget charge or any HTTP (get/members/timeline)', async () => {
  for (const tool of [xListGet, xListMembers, xListTimeline] as const) {
    const { reg, budgetChecks } = chargeCountingRegistry(tool);
    await assert.rejects(
      () => reg.call(tool.name, { list_id: 'not a list!!' }, noHttpCtx()),
      isValidation(/Not a recognized X list id or list URL/),
    );
    assert.equal(budgetChecks(), 0);
  }
});

test('REND-8: a malformed member reference is a validation error before any request', async () => {
  await assert.rejects(
    () =>
      xListMemberSet.handler(
        { list_id: LIST_ID, user: 'not a user!!', action: 'add' },
        noHttpCtx(),
      ),
    isValidation(/Not a recognized X user id/),
  );
});

// --- Auth seam failures (writes abort before the list call) ----------------------

test('a failing GET /2/users/me aborts BEFORE the follow write: auth error, no write sent', async () => {
  const fx = loadFixture<ErrorFixture>('errors/401-invalid-token.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: AUTH_ME_QUERY })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });

  await assert.rejects(
    () => xListFollowSet.handler({ list_id: LIST_ID, action: 'follow' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'auth');
      return true;
    },
  );
  // assertDone: the me-interceptor was the ONLY request — no followed_lists call went out.
  mock.assertDone();
  await mock.close();
});

test('pin: a me-response without an id yields a typed api error and sends no write', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/users/me', method: 'GET', query: AUTH_ME_QUERY })
    .reply(200, { data: {} });

  await assert.rejects(
    () => xListPinSet.handler({ list_id: LIST_ID, action: 'pin' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'api');
      assert.match(err.message, /no user id/);
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

// --- Error mapping on reads ------------------------------------------------------

test('members of a private list without access surface a typed forbidden error', async () => {
  const fx = loadFixture<ErrorFixture>('errors/403-suspended-target.json');
  const mock = mockHttp();
  mock.pool
    .intercept({ path: `/2/lists/${LIST_ID}/members`, method: 'GET', query: MEMBERS_PROJECTION })
    .reply(fx.status, fx.body as Record<string, unknown>, { headers: fx.headers });

  await assert.rejects(
    () => xListMembers.handler({ list_id: LIST_ID }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'forbidden');
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

// --- Input schema boundaries (.strict()) -----------------------------------------

test('input schemas: strict shapes, name/description caps, enum vocabulary', () => {
  // .strict(): unknown keys are refused, not silently dropped.
  assert.equal(xListCreate.input.safeParse({ name: 'ok', extra: 1 }).success, false);
  assert.equal(
    xListMemberSet.input.safeParse({ list_id: '1', user: '2', action: 'add', force: true }).success,
    false,
  );

  // Name and description caps (X limits: 25 / 100 chars).
  assert.equal(xListCreate.input.safeParse({ name: '' }).success, false);
  assert.equal(xListCreate.input.safeParse({ name: 'x'.repeat(26) }).success, false);
  assert.equal(xListCreate.input.safeParse({ name: 'x'.repeat(25) }).success, true);
  assert.equal(
    xListUpdate.input.safeParse({ list_id: '1', description: 'x'.repeat(101) }).success,
    false,
  );

  // Enum vocabulary is closed per tool.
  assert.equal(
    xListMemberSet.input.safeParse({ list_id: '1', user: '2', action: 'invite' }).success,
    false,
  );
  assert.equal(xListFollowSet.input.safeParse({ list_id: '1', action: 'pin' }).success, false);
  assert.equal(xListPinSet.input.safeParse({ list_id: '1', action: 'follow' }).success, false);

  // The happy shapes parse.
  assert.equal(xListCreate.input.safeParse({ name: 'ok', private: true }).success, true);
  assert.equal(xListUpdate.input.safeParse({ list_id: '1', name: 'renamed' }).success, true);
  assert.equal(
    xListMemberSet.input.safeParse({ list_id: '1', user: '@a', action: 'remove' }).success,
    true,
  );
  assert.equal(xListFollowSet.input.safeParse({ list_id: '1', action: 'unfollow' }).success, true);
  assert.equal(xListPinSet.input.safeParse({ list_id: '1', action: 'unpin' }).success, true);
  assert.equal(
    xListsOwned.input.safeParse({ user: 'me', max_results: 50, page_token: 't', raw: true })
      .success,
    true,
  );
  assert.equal(
    xListTimeline.input.safeParse({ list_id: '1', max_results: 10, page_token: 'abc' }).success,
    true,
  );
});
