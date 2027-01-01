// Tests for the post read tools (T-121) and write tools (T-210). Each network test
// builds a REAL http client (api/http) wired to an undici MockAgent dispatcher, mirroring
// test/smoke.test.ts, and drives the tool handler end to end: id normalization ->
// /2/tweets -> compaction (reads) or write-specific error meaning (writes).

import test from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

import { WRITE_AMBIGUITY, createHttpClient } from '../../src/api/http.js';
import { mapHttpError } from '../../src/api/errors.js';
import {
  xPostGet,
  xPostCreate,
  xPostDelete,
  xPostHideReply,
  xThreadCreate,
  xArticleDraftCreate,
  xArticlePublish,
  postsTools,
} from '../../src/tools/posts.js';
import { CONTENT_MANAGE_USD, POST_DELETE_USD, createSessionBudget } from '../../src/core/budget.js';
import { createBudgetGate } from '../../src/mcp/gates.js';
import { renderStructuredResult, toolOutputSchema } from '../../src/mcp/structured.js';
import { XError, apiError } from '../../src/core/errors.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry } from '../../src/core/registry.js';
import type { ErrorClass } from '../../src/core/errors.js';
import type { AnyToolDef, ToolContext, XApiRequest } from '../../src/core/tooldef.js';
import type { BatchResult, CompactPost } from '../../src/core/render-shapes.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import type { RawListResponse, RawTweet } from '../../src/core/render.js';

import { makePorts, mockHttp, loadFixture } from '../helpers/index.js';
import { reservation } from '../helpers/cost.js';
import type { MockHttp } from '../helpers/index.js';

// The exact field/expansion query the endpoint sends alongside `ids`. Pinned here so the
// interceptor both stubs the call AND asserts the wire contract: undici matches the full
// (sorted) query string, so any drift in the endpoint's fields fails the match loudly.
const COMMON_QUERY = {
  'tweet.fields':
    'created_at,public_metrics,referenced_tweets,attachments,note_tweet,entities,author_id,paid_partnership',
  expansions:
    'author_id,referenced_tweets.id,referenced_tweets.id.author_id,attachments.media_keys',
  'user.fields': 'username,name,verified',
  'media.fields': 'type,url,preview_image_url,alt_text',
} as const;

function queryFor(ids: string): Record<string, string> {
  return { ids, ...COMMON_QUERY };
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

test('registry array exposes the post tools', () => {
  assert.deepEqual(postsTools, [
    xPostGet,
    xPostCreate,
    xPostDelete,
    xPostHideReply,
    xThreadCreate,
    xArticleDraftCreate,
    xArticlePublish,
  ]);
  assert.equal(xPostGet.name, 'x_post_get');
  assert.equal(xPostGet.policy, 'read:content');
  assert.equal(xPostGet.availability, 'app+user');
  // COST-3: one resource per DISTINCT post asked for.
  assert.deepEqual(reservation(xPostGet, { ids: ['20', '21', '20'] }), ['r:post', 2]);
  assert.deepEqual([...xPostGet.scopes], ['tweet.read', 'users.read']);
  assert.equal(xPostGet.annotations.readOnlyHint, true);
  assert.equal(xPostGet.annotations.openWorldHint, true);
});

test('two posts compact to items with @handle authors, metrics, and refs', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,222') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/two-posts.json'));

  const out = await xPostGet.handler({ ids: ['111', '222'] }, contextFor(mock));
  const batch = out.data as BatchResult<CompactPost>;

  assert.equal(batch.items.length, 2);
  assert.equal(batch.missing, undefined);

  const [first, second] = batch.items;
  assert.ok(first && second);

  // Authors resolved to @handle form (REND-1).
  assert.equal(first.author, '@author_one');
  assert.equal(second.author, '@author_two');

  // Metrics mapped from public_metrics.
  assert.deepEqual(first.metrics, {
    replies: 4,
    reposts: 12,
    likes: 87,
    quotes: 3,
    bookmarks: 9,
    impressions: 5400,
  });

  // Canonical permalink (REND-4) and media compaction on the first post.
  assert.equal(first.url, 'https://x.com/i/status/111');
  assert.deepEqual(first.media, [
    {
      type: 'photo',
      url: 'https://pbs.twimg.com/media/example111.jpg',
      alt_text: 'A screenshot of the server startup logs.',
    },
  ]);

  // Reply + quote refs on the second post, with authors resolved from includes.tweets.
  assert.deepEqual(second.reply_to, { id: '111', author: '@author_one' });
  assert.deepEqual(second.quoted, { id: '333', author: '@author_three' });

  // REND-6: a batch with at least one item carries the untrusted-content note on `summary`
  // (BatchResult has no page-level `note` field to carry it on).
  assert.equal(out.summary, `2 post(s) ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('partial failure yields one item and one classified missing entry', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,999') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/partial-missing.json'));

  const out = await xPostGet.handler({ ids: ['111', '999'] }, contextFor(mock));
  const batch = out.data as BatchResult<CompactPost>;

  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0]?.id, '111');
  assert.deepEqual(batch.missing, [{ id: '999', reason: 'not-found' }]);
  // REND-6: still carries the note — at least one item came back.
  assert.equal(out.summary, `1 post(s), 1 missing ${UNTRUSTED_CONTENT_NOTE}`);

  mock.assertDone();
  await mock.close();
});

test('REND-2: a malformed failure keeps compact post billing and the raw error list', async () => {
  const mock = mockHttp();
  try {
    const body = {
      data: [{ id: '111', text: 'kept' }],
      errors: [null, { resource_id: {}, value: '999', title: 'Deleted', detail: ['suspended'] }],
    };
    for (const raw of [false, true]) {
      mock.pool
        .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,999') })
        .reply(200, body);
      const out = await xPostGet.handler({ ids: ['111', '999'], raw }, contextFor(mock));
      assert.equal(out.units, 1);
      if (raw) {
        assert.deepEqual(out.data, body);
      } else {
        const batch = out.data as BatchResult<CompactPost>;
        assert.equal(batch.items[0]?.text, 'kept');
        assert.deepEqual(batch.missing, [{ id: '999', reason: 'deleted' }]);
        assert.equal(out.summary, `1 post(s), 1 missing ${UNTRUSTED_CONTENT_NOTE}`);
      }
    }
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('REND-6: an all-missing batch (0 items) carries no untrusted-content note', async () => {
  const mock = mockHttp();
  // No `data` at all — every requested id came back only in `errors[]`. Nothing third-party
  // rendered, so nothing to warn about (unlike the raw path, which warns unconditionally).
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('999') })
    .reply(200, { errors: [{ value: '999', title: 'Not Found Error' }] });

  const out = await xPostGet.handler({ ids: ['999'] }, contextFor(mock));
  const batch = out.data as BatchResult<CompactPost>;

  assert.equal(batch.items.length, 0);
  assert.deepEqual(batch.missing, [{ id: '999', reason: 'not-found' }]);
  assert.equal(out.summary, '0 post(s), 1 missing');

  mock.assertDone();
  await mock.close();
});

test('REND-5: missing author, reply parent, and media expansions degrade per-field, never crash', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,222') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/degraded-includes.json'));

  const out = await xPostGet.handler({ ids: ['111', '222'] }, contextFor(mock));
  const batch = out.data as BatchResult<CompactPost>;

  // Both posts still render; a partial `includes` never drops an item (REND-5).
  assert.equal(batch.items.length, 2);
  assert.equal(batch.missing, undefined);
  const [first, second] = batch.items;
  assert.ok(first && second);

  // Post 111: the attached media key has no matching includes.media entry, so it is
  // dropped from the media array without dropping the post itself.
  assert.equal(first.id, '111');
  assert.equal(first.media, undefined);

  // Post 222: author_id has no matching includes.users entry, so the author degrades to
  // the raw numeric id; the reply parent has no matching includes.tweets entry, so it
  // keeps its id and omits the unresolvable author.
  assert.equal(second.id, '222');
  assert.equal(second.author, '99');
  assert.deepEqual(second.reply_to, { id: '444' });

  mock.assertDone();
  await mock.close();
});

test('status URLs are accepted and normalized to numeric ids', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,222') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/two-posts.json'));

  // A bare id and a full status URL both normalize to the numeric id on the wire.
  const out = await xPostGet.handler(
    { ids: ['111', 'https://x.com/author_two/status/222'] },
    contextFor(mock),
  );
  const batch = out.data as BatchResult<CompactPost>;
  assert.equal(batch.items.length, 2);

  mock.assertDone();
  await mock.close();
});

test('a handle passed as an id rejects before any request', async () => {
  // parsePostId throws a validation error for a handle; no http call is reached, so a
  // stub invoker that would fail loudly proves the handler never touched the network.
  const ctx: ToolContext = {
    ports: makePorts(),
    http: {
      send: () => Promise.reject(new Error('endpoint must not be called for a bad reference')),
    },
  };
  await assert.rejects(() => xPostGet.handler({ ids: ['@jack'] }, ctx));
});

test('raw: true returns the uncompacted, size-capped envelope', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,222') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/two-posts.json'));

  const out = await xPostGet.handler({ ids: ['111', '222'], raw: true }, contextFor(mock));
  const raw = out.data as RawListResponse<RawTweet>;

  // Uncompacted: raw field names survive (author_id, public_metrics), includes preserved.
  assert.equal(raw.data?.length, 2);
  assert.equal(raw.data?.[0]?.author_id, '11');
  assert.ok(raw.data?.[0]?.public_metrics);
  assert.ok(raw.includes?.users);
  // `raw` skips sanitization, so it must NOT skip the REND-6 warning too (T-320 F4).
  assert.equal(out.summary, `2 raw post(s) ${UNTRUSTED_CONTENT_NOTE}`);
  assert.equal(out.units, 2); // COST-3: billed per post returned

  mock.assertDone();
  await mock.close();
});

// --- include (Q48, docs/07 REND-12 / REND-13) -------------------------------------

/** The exact query `include: ["poll"]` sends: the default one plus the poll selectors. */
function pollQueryFor(ids: string): Record<string, string> {
  return {
    ...queryFor(ids),
    expansions: `${COMMON_QUERY.expansions},attachments.poll_ids`,
    'poll.fields': 'options,voting_status,end_datetime,duration_minutes',
  };
}

test('REND-13: include ["poll"] requests the poll and renders it under extra.poll', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: pollQueryFor('501,502') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/poll.json'));

  const out = await xPostGet.handler({ ids: ['501', '502'], include: ['poll'] }, contextFor(mock));
  const [withPoll, without] = (out.data as BatchResult<CompactPost>).items;

  assert.deepEqual(withPoll?.extra, {
    poll: {
      options: [
        { label: 'Tabs', votes: 40 },
        { label: 'Spaces', votes: 60 },
      ],
      status: 'closed',
      ends_at: '2026-12-21T09:00:00.000Z',
    },
  });
  assert.ok(without !== undefined && !('extra' in without), 'a post with no poll has no extra');
  assert.equal(out.units, 2); // still one resource per post: the poll adds no charge

  mock.assertDone();
  await mock.close();
});

test('REND-12: without include the request, the result and the price are unchanged', async () => {
  // The response carries a poll nobody asked for, so a leak into the result would show.
  const results = [];
  for (const include of [undefined, []]) {
    const mock = mockHttp();
    mock.pool
      .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('501,502') })
      .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/poll.json'));
    const input = { ids: ['501', '502'], ...(include === undefined ? {} : { include }) };
    results.push(await xPostGet.handler(input, contextFor(mock)));
    mock.assertDone();
    await mock.close();
  }

  const author = '@author_one';
  const expected = JSON.stringify({
    data: {
      items: [
        {
          id: '501',
          author,
          text: 'Tabs or spaces?',
          url: 'https://x.com/i/status/501',
          created_at: '2026-12-20T09:00:00.000Z',
        },
        {
          id: '502',
          author,
          text: 'No poll here.',
          url: 'https://x.com/i/status/502',
          created_at: '2026-12-20T09:05:00.000Z',
        },
      ],
    },
    summary: `2 post(s) ${UNTRUSTED_CONTENT_NOTE}`,
    units: 2,
  });
  assert.deepEqual(
    results.map((result) => JSON.stringify(result)),
    [expected, expected],
  );
  // The reservation does not depend on `include` either.
  assert.deepEqual(reservation(xPostGet, { ids: ['20', '21'], include: ['poll'] }), ['r:post', 2]);
  assert.deepEqual(reservation(xPostGet, { ids: ['20', '21'] }), ['r:post', 2]);
});

test('REND-12: a repeated group is requested once', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: pollQueryFor('501') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/poll.json'));
  await xPostGet.handler({ ids: ['501'], include: ['poll', 'poll'] }, contextFor(mock));
  mock.assertDone();
  await mock.close();
});

test('REND-12: raw: true with include returns the added fields uncompacted', async () => {
  const mock = mockHttp();
  const fixture = loadFixture<RawListResponse<RawTweet>>('posts/poll.json');
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: pollQueryFor('501,502') })
    .reply(200, fixture);

  const input = { ids: ['501', '502'], include: ['poll'], raw: true };
  const out = await xPostGet.handler(input, contextFor(mock));
  const raw = out.data as RawListResponse<RawTweet>;
  assert.deepEqual(raw.includes, fixture.includes);
  assert.deepEqual(raw.data, fixture.data);

  mock.assertDone();
  await mock.close();
});

test('REND-14: include ["conversation"] adds one post field and renders extra.conversation', async () => {
  const mock = mockHttp();
  const query = {
    ...queryFor('601,603,604'),
    'tweet.fields': `${COMMON_QUERY['tweet.fields']},conversation_id`,
  };
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/conversation.json'));

  const input = { ids: ['601', '603', '604'], include: ['conversation'] };
  const out = await xPostGet.handler(input, contextFor(mock));
  const { items } = out.data as BatchResult<CompactPost>;

  assert.deepEqual(
    items.map((item) => item.extra),
    [
      { conversation: { conversation_id: '601' } },
      { conversation: { conversation_id: '601', in_reply_to_user_id: '22' } },
      { conversation: { conversation_id: '601' } }, // the parent is gone
    ],
  );
  assert.equal(out.units, 3); // one resource per post: the group adds no charge
  assert.deepEqual(reservation(xPostGet, input), ['r:post', 3]);

  mock.assertDone();
  await mock.close();
});

test('REND-12: an unknown include group is refused before any charge or request', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xPostGet);
  const ctx = noHttpCtx();
  for (const include of [['polls'], ['poll', 'owner_metrics'], 'poll']) {
    await assert.rejects(
      () => reg.call('x_post_get', { ids: ['501'], include }, ctx),
      xErrorOf('validation', /include/),
    );
  }
  assert.equal(budgetChecks(), 0);
});

test('POST-8: 101 ids fail input validation before any HTTP; 100 ids pass', () => {
  // The registry runs `tool.input` validation before the handler, so the limit is
  // exercised at the schema boundary — no context (and no network) is ever built.
  const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i + 1));

  const rejected = xPostGet.input.safeParse({ ids: ids(101) });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    // The failure must legibly name the 100-id ceiling.
    assert.match(rejected.error.issues[0]?.message ?? '', /100/);
  }

  assert.equal(xPostGet.input.safeParse({ ids: ids(100) }).success, true);
});

test('x_post_get: a handle in ids fails input validation, naming the array index', () => {
  // Mirrors x_post_create's reply_to_id/quote_id schema check (delta audit 09 Finding 1 residual):
  // `getInput`'s `.superRefine` runs `parsePostId` per entry so a bad reference is refused
  // at the schema boundary, before the registry's budget charge.
  const rejected = xPostGet.input.safeParse({ ids: ['111', '@jack'] });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    const issue = rejected.error.issues[0];
    assert.deepEqual(issue?.path, ['ids', 1]);
    assert.match(issue?.message ?? '', /numeric id or a status URL/);
  }
});

test('x_post_get: a malformed id in ids rejects before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xPostGet);
  await assert.rejects(
    () => reg.call('x_post_get', { ids: ['@jack'] }, noHttpCtx()),
    xErrorOf('validation', /ids\.0: .*numeric id or a status URL/),
  );
  assert.equal(budgetChecks(), 0);
});

test('POST-8: duplicate references collapse to one id on the wire', async () => {
  const mock = mockHttp();
  // The interceptor pins ids=111,222 — undici string-compares the full sorted query, so a
  // match proves the duplicate (a status URL of an already-listed id) was de-duplicated
  // before the request was sent.
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111,222') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/two-posts.json'));

  const out = await xPostGet.handler(
    { ids: ['111', 'https://x.com/author_one/status/111', '222'] },
    contextFor(mock),
  );
  const batch = out.data as BatchResult<CompactPost>;
  assert.equal(batch.items.length, 2);

  mock.assertDone();
  await mock.close();
});

test('POST-8: a single id still goes through the batch endpoint in one request', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('444') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/long-note.json'));

  const out = await xPostGet.handler({ ids: ['444'] }, contextFor(mock));
  const batch = out.data as BatchResult<CompactPost>;
  assert.equal(batch.items.length, 1);

  // assertDone proves exactly the one pending interceptor was consumed — one request.
  mock.assertDone();
  await mock.close();
});

test('a long-form post recovers its full body into note_tweet and marks truncated', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('444') })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('posts/long-note.json'));

  const out = await xPostGet.handler({ ids: ['444'] }, contextFor(mock));
  const batch = out.data as BatchResult<CompactPost>;

  const post = batch.items[0];
  assert.ok(post);
  assert.equal(post.truncated, true);
  assert.ok(post.note_tweet && post.note_tweet.length > post.text.length);
  assert.match(post.note_tweet, /full body lives in note_tweet/);

  mock.assertDone();
  await mock.close();
});

// ---------------------------------------------------------------------------------------
// Write tools (T-210): x_post_create / x_post_delete.
// ---------------------------------------------------------------------------------------

/** A ToolContext whose invoker fails loudly — proves a code path never reached HTTP. */
function noHttpCtx(): ToolContext {
  return {
    ports: makePorts(),
    http: {
      send: () => Promise.reject(new Error('endpoint must not be called before validation passes')),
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

/**
 * Capture the raw JSON request body a POST interceptor receives, while matching any
 * body. Lets a test pin the exact wire body (undici hands the matcher the buffered
 * body string for a string-bodied fetch).
 */
function captureBody(): { matcher: (raw: unknown) => boolean; get: () => string } {
  let captured: string | undefined;
  return {
    matcher: (raw: unknown) => {
      captured = typeof raw === 'string' ? raw : Buffer.from(raw as Uint8Array).toString('utf8');
      return true;
    },
    get: () => {
      assert.ok(captured !== undefined, 'request body was never captured');
      return captured;
    },
  };
}

/** assert.rejects predicate: the rejection is an XError of `kind` whose message matches. */
function xErrorOf(kind: ErrorClass, pattern: RegExp): (err: unknown) => boolean {
  return (err: unknown): boolean => {
    assert.ok(XError.is(err), 'expected an XError');
    assert.equal(err.kind, kind);
    assert.match(err.message, pattern);
    return true;
  };
}

/** Resolve x_post_create's per-call cost — the tool declares a resolver, not a class. */
function createCostFor(text: string): { class: string; usd?: number; note?: string } {
  const spec = xPostCreate.cost;
  assert.ok(typeof spec === 'function', 'x_post_create cost must be an input-dependent resolver');
  return spec({ text });
}

test('x_post_create / x_post_delete declare the docs/03 axes', () => {
  assert.equal(xPostCreate.name, 'x_post_create');
  assert.equal(xPostCreate.policy, 'write:content');
  assert.equal(xPostCreate.availability, 'user-only');
  assert.equal(xPostCreate.phase, 2);
  assert.deepEqual([...xPostCreate.scopes], ['tweet.read', 'tweet.write', 'users.read']);
  assert.match(xPostCreate.description, /^X \(Twitter\): /);
  // COST-4: the raised URL-post price is disclosed up front, in the description.
  assert.match(xPostCreate.description, /\$0\.20/);
  assert.equal(xPostCreate.annotations.readOnlyHint, false);
  assert.equal(xPostCreate.annotations.destructiveHint, false);
  assert.equal(xPostCreate.annotations.openWorldHint, true);

  assert.equal(xPostDelete.name, 'x_post_delete');
  assert.equal(xPostDelete.policy, 'destructive:content');
  assert.equal(xPostDelete.availability, 'user-only');
  assert.equal(xPostDelete.phase, 2);
  // "Interaction: Delete" — no dedicated delete-post row is published (docs/01 App. B).
  const deleteCost = xPostDelete.cost;
  assert.ok(typeof deleteCost === 'function', 'x_post_delete cost must be a resolver');
  assert.deepEqual(deleteCost({ id: '1' }), { class: 'w:action', usd: POST_DELETE_USD });
  assert.deepEqual([...xPostDelete.scopes], ['tweet.read', 'tweet.write', 'users.read']);
  assert.match(xPostDelete.description, /^X \(Twitter\): /);
  // MCP-4: destructive & non-idempotent hints, matching deriveAnnotations.
  assert.equal(xPostDelete.annotations.destructiveHint, true);
  assert.equal(xPostDelete.annotations.idempotentHint, false);
  assert.equal(xPostDelete.annotations.openWorldHint, true);
});

test('x_post_create: happy path returns id + canonical URL and sends a minimal body', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
    .reply(201, { data: { id: '1690', text: 'hello world' } });

  const out = await xPostCreate.handler({ text: 'hello world' }, contextFor(mock));

  // Optional keys are OMITTED from the wire body — only `text` is sent.
  assert.deepEqual(JSON.parse(body.get()), { text: 'hello world' });
  assert.deepEqual(out.data, { id: '1690', url: 'https://x.com/i/status/1690' });
  assert.equal(out.summary, 'Post created: https://x.com/i/status/1690');

  mock.assertDone();
  await mock.close();
});

test('POST-1: unicode text is sent byte-identical — no normalization, no trimming', async () => {
  // NFD combining accent, ZWJ family emoji, RTL Hebrew, and deliberate edge whitespace.
  const text = '  Café \u{1F468}‍\u{1F469}‍\u{1F467} שלום  ';
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
    .reply(201, { data: { id: '42', text } });

  await xPostCreate.handler({ text }, contextFor(mock));

  // Exact string equality against our own serialization proves byte-identity: what the
  // user wrote is what went on the wire.
  assert.equal(body.get(), JSON.stringify({ text }));

  mock.assertDone();
  await mock.close();
});

test('POST-1: whitespace-only text rejects as validation before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xPostCreate);
  await assert.rejects(
    () => reg.call('x_post_create', { text: ' \n\t ' }, noHttpCtx()),
    xErrorOf('validation', /text: Post text is whitespace-only/),
  );
  assert.equal(budgetChecks(), 0);
});

test('POST-6: poll and media_ids are mutually exclusive, refused before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xPostCreate);
  await assert.rejects(
    () =>
      reg.call(
        'x_post_create',
        {
          text: 'pick one',
          media_ids: ['900'],
          poll: { options: ['a', 'b'], duration_minutes: 60 },
        },
        noHttpCtx(),
      ),
    xErrorOf('validation', /poll: poll and media_ids are mutually exclusive/),
  );
  assert.equal(budgetChecks(), 0);
});

test('POST-6: schema pre-validates poll bounds, media count, and the reply_settings enum', () => {
  const base = { text: 'vote' };
  const withPoll = (options: string[], duration_minutes: number) => ({
    ...base,
    poll: { options, duration_minutes },
  });

  // Poll options: 2-4 choices.
  assert.equal(xPostCreate.input.safeParse(withPoll(['only'], 60)).success, false);
  assert.equal(xPostCreate.input.safeParse(withPoll(['a', 'b', 'c', 'd', 'e'], 60)).success, false);
  assert.equal(xPostCreate.input.safeParse(withPoll(['a', 'b'], 60)).success, true);

  // Poll duration: 5..10080 minutes, integer.
  assert.equal(xPostCreate.input.safeParse(withPoll(['a', 'b'], 4)).success, false);
  assert.equal(xPostCreate.input.safeParse(withPoll(['a', 'b'], 10081)).success, false);
  assert.equal(xPostCreate.input.safeParse(withPoll(['a', 'b'], 5)).success, true);
  assert.equal(xPostCreate.input.safeParse(withPoll(['a', 'b'], 10080)).success, true);

  // Media: at most 4 attachments.
  assert.equal(
    xPostCreate.input.safeParse({ ...base, media_ids: ['1', '2', '3', '4', '5'] }).success,
    false,
  );
  assert.equal(
    xPostCreate.input.safeParse({ ...base, media_ids: ['1', '2', '3', '4'] }).success,
    true,
  );

  // reply_settings is a CLOSED enum; "everyone" is expressed by omission, not a value.
  assert.equal(xPostCreate.input.safeParse({ ...base, reply_settings: 'everyone' }).success, false);
  assert.equal(xPostCreate.input.safeParse({ ...base, reply_settings: 'following' }).success, true);

  // Unknown keys are refused (strict schema).
  assert.equal(xPostCreate.input.safeParse({ ...base, surprise: true }).success, false);
});

test('COST-4: the cost resolver prices URL-bearing text at $0.20, plain text at base', () => {
  // Plain text -> class only; the budget layer prices it from the $0.015 table entry.
  assert.deepEqual(createCostFor('plain words, nothing linkable'), { class: 'w:post' });

  // Explicit scheme, bare auto-linkable domains (including IDN and punycode) and a domain
  // glued to a word by `_` all trigger the override (detection errs toward warning).
  for (const text of [
    'read https://example.com/post',
    'read example.com for details',
    'read WWW.EXAMPLE.COM',
    'siehe m\u00fcnchen.de',
    'see \u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444',
    'see xn--e1afmkfd.xn--p1ai',
    'see foo_bar.com',
  ]) {
    const cost = createCostFor(text);
    assert.equal(cost.usd, 0.2, text);
    // The note travels with the estimate, so a hard-mode refusal can name the URL price.
    assert.match(cost.note ?? '', /\$0\.20.*\$0\.015/, text);
  }
});

test('COST-4: the result note states the $0.20 URL price distinctly from the base', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '77', text: 'see https://example.com' } });

  const out = await xPostCreate.handler({ text: 'see https://example.com' }, contextFor(mock));
  const data = out.data as { note?: string };

  // Both prices appear, so the agent can see WHY this post costs more than the base.
  assert.match(data.note ?? '', /\$0\.20/);
  assert.match(data.note ?? '', /\$0\.015/);

  mock.assertDone();
  await mock.close();
});

test('POST-2: the platform 400 "too long" maps to validation with the weighted estimate', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(400, {
    title: 'Invalid Request',
    detail: 'Your Tweet text is too long.',
  });

  // 300 plain code points -> advisory weight ~300/280, shorten by ~20.
  await assert.rejects(
    () => xPostCreate.handler({ text: 'a'.repeat(300) }, contextFor(mock)),
    xErrorOf('validation', /weighs ~300\/280 — URLs count as 23 characters/),
  );

  // When the local estimate does NOT exceed the limit (weighted CJK/emoji count 2 on the
  // platform but 1 here), the message defers to X instead of a misleading "shorten by".
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(400, {
    title: 'Invalid Request',
    detail: 'Your Tweet text is too long.',
  });
  await assert.rejects(
    () => xPostCreate.handler({ text: '字'.repeat(200) }, contextFor(mock)),
    xErrorOf('validation', /X's weighted count is authoritative/),
  );

  mock.assertDone();
  await mock.close();
});

test('POST-3: a duplicate-content 403 maps to a meaningful forbidden', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    detail: 'You are not allowed to create a Tweet with duplicate content.',
  });

  // The message is both the refusal AND the POST-4 ambiguity-resolution signal.
  await assert.rejects(
    () => xPostCreate.handler({ text: 'same again' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('forbidden', /duplicate of a recent identical post/)(err);
      assert.match((err as XError).message, /original post DID land/);
      assert.equal((err as XError).data.http_status, 403);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('F-5: an unexplained 403 on a quote post carries the self-serve note; plain posts and duplicates do not', async () => {
  const mock = mockHttp();
  const generic = { title: 'Forbidden', detail: 'You are not permitted to perform this action.' };
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, generic);
  await assert.rejects(
    () => xPostCreate.handler({ text: 'look', quote_id: '222' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('forbidden', /quote-posts via the API were removed from all self-serve tiers/)(err);
      return true;
    },
  );

  // The same refusal on a plain post is not a quote: no note.
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, generic);
  await assert.rejects(
    () => xPostCreate.handler({ text: 'look' }, contextFor(mock)),
    (err: unknown) => {
      assert.doesNotMatch((err as XError).message, /self-serve/);
      return true;
    },
  );

  // A duplicate-content 403 on a quote is already explained (POST-3): left alone.
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    detail: 'You are not allowed to create a Tweet with duplicate content.',
  });
  await assert.rejects(
    () => xPostCreate.handler({ text: 'look', quote_id: '222' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('forbidden', /duplicate of a recent identical post/)(err);
      assert.doesNotMatch((err as XError).message, /self-serve/);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('POST-4: a timed-out create explains the ambiguity and the identical-text probe', async () => {
  const mock = mockHttp();
  const timeout = Object.assign(new Error('simulated timeout'), { name: 'TimeoutError' });
  // A single interceptor + assertDone proves exactly one attempt: writes never retry.
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).replyWithError(timeout);

  await assert.rejects(
    () => xPostCreate.handler({ text: 'launch update' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('network', /timed out after \d+ms/)(err);
      const xerr = err as XError;
      assert.match(xerr.message, /may nevertheless have been created/);
      assert.match(xerr.message, /re-issuing the IDENTICAL text/);
      assert.match(xerr.message, /duplicate-content 403 means it did land/);
      // Non-retryable: the probe is a deliberate, interpreted act — never a blind retry.
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('NET-4: a 5xx on create surfaces immediately with the ambiguity note', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(503, { title: 'Service Unavailable' });

  await assert.rejects(
    () => xPostCreate.handler({ text: 'launch update' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('api', /may nevertheless have been created/)(err);
      const xerr = err as XError;
      assert.equal(xerr.data.http_status, 503);
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  // assertDone: the single interceptor was consumed exactly once — no write retry.
  mock.assertDone();
  await mock.close();
});

test('POST-7: a gone/hidden reply target maps to not-found (never generic api)', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(400, {
    title: 'Invalid Request',
    detail: 'You attempted to reply to a Tweet that is deleted or not visible to you.',
  });

  await assert.rejects(
    () => xPostCreate.handler({ text: 'nice one', reply_to_id: '111' }, contextFor(mock)),
    xErrorOf('not-found', /target post deleted or protected — verify the id\/URL/),
  );

  // The protected-target leg: a 403 stays a typed `forbidden` (still never generic api).
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    detail: 'You are not permitted to reply to a protected Tweet.',
  });
  await assert.rejects(
    () => xPostCreate.handler({ text: 'nice one', reply_to_id: '111' }, contextFor(mock)),
    xErrorOf('forbidden', /X refused this specific action/),
  );

  mock.assertDone();
  await mock.close();
});

test('POST-10: a non-summoned reply 403 maps to an explained forbidden', async () => {
  // ASSUMPTION: no capture exists; the body follows the RFC-7807 shape of the duplicate-403
  // fixture with the refusal text X is reported to send for a non-summoned reply.
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    type: 'about:blank',
    status: 403,
    detail:
      'Reply to this conversation is not allowed because you have not been mentioned or ' +
      'otherwise engaged by the author of the post you are replying to.',
  });

  await assert.rejects(
    () => xPostCreate.handler({ text: 'nice one', reply_to_id: '111' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('forbidden', /has not summoned this account \(POST-10\)/)(err);
      const xerr = err as XError;
      assert.match(xerr.message, /@mentioned this account or quoted one of its posts/);
      // POST-9 thread guidance still rides on the remapped error.
      assert.match(xerr.message, /resume by replying to the last successful id/);
      assert.equal(xerr.data.http_status, 403);
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  // The changelog's own "summoned" wording is recognised too.
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    detail: 'Replies are only allowed when you have been summoned by the author.',
  });
  await assert.rejects(
    () => xPostCreate.handler({ text: 'nice one', reply_to_id: '111' }, contextFor(mock)),
    xErrorOf('forbidden', /POST-10/),
  );

  // Without reply_to_id the same text is not a reply refusal: generic forbidden.
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    detail: 'You have not been mentioned or otherwise engaged by the author.',
  });
  await assert.rejects(
    () => xPostCreate.handler({ text: 'standalone' }, contextFor(mock)),
    xErrorOf('forbidden', /X refused this specific action/),
  );

  mock.assertDone();
  await mock.close();
});

test('POST-11: an over-long video 403 at create maps to an explained forbidden', async () => {
  // ASSUMPTION: no capture exists; the detail follows the documented phrasing
  // "not allowed to post a video longer than N minutes".
  const mock = mockHttp();
  const detail = 'You are not allowed to post a video longer than 20 minutes.';
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(403, { title: 'Forbidden', detail });

  await assert.rejects(
    () => xPostCreate.handler({ text: 'demo', media_ids: ['1234567890'] }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('forbidden', /attached video is longer than this account's allowed/)(err);
      const xerr = err as XError;
      assert.match(xerr.message, /POST-11/);
      assert.equal(xerr.data.platform_detail, detail);
      return true;
    },
  );

  // An unrelated 403 keeps the generic mapping.
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(403, {
    title: 'Forbidden',
    detail: 'The video has been processed and is no longer pending.',
  });
  await assert.rejects(
    () => xPostCreate.handler({ text: 'demo', media_ids: ['1234567890'] }, contextFor(mock)),
    xErrorOf('forbidden', /X refused this specific action/),
  );

  mock.assertDone();
  await mock.close();
});

test('POST-9: any failed create with reply_to_id carries the thread-resume guidance', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(500, { title: 'Internal Server Error' });

  await assert.rejects(
    () => xPostCreate.handler({ text: 'part 3 of 5', reply_to_id: '222' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.match(err.message, /posts already created in this sequence remain live/);
      assert.match(err.message, /resume by replying to the last successful id/);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('x_post_create: reply/quote/media/reply_settings compose the documented body', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
    .reply(201, { data: { id: '321', text: 'launch' } });

  // reply_to_id arrives as a status URL and must be normalized to the bare id on the wire.
  await xPostCreate.handler(
    {
      text: 'launch',
      reply_to_id: 'https://x.com/someone/status/111',
      quote_id: '222',
      media_ids: ['900', '901'],
      reply_settings: 'following',
    },
    contextFor(mock),
  );

  assert.deepEqual(JSON.parse(body.get()), {
    text: 'launch',
    reply: { in_reply_to_tweet_id: '111' },
    quote_tweet_id: '222',
    media: { media_ids: ['900', '901'] },
    reply_settings: 'following',
  });

  mock.assertDone();
  await mock.close();
});

test('x_post_create: a poll rides the body as options + duration_minutes', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
    .reply(201, { data: { id: '500', text: 'vote' } });

  await xPostCreate.handler(
    { text: 'vote', poll: { options: ['yes', 'no'], duration_minutes: 60 } },
    contextFor(mock),
  );

  assert.deepEqual(JSON.parse(body.get()), {
    text: 'vote',
    poll: { options: ['yes', 'no'], duration_minutes: 60 },
  });

  mock.assertDone();
  await mock.close();
});

test('x_post_create: paid_partnership true rides the body; false is omitted from the wire', async () => {
  for (const [flag, expected] of [
    [true, { text: 'post', paid_partnership: true }],
    [false, { text: 'post' }],
  ] as const) {
    const mock = mockHttp();
    const body = captureBody();
    mock.pool
      .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
      .reply(201, { data: { id: '700', text: 'post' } });

    await xPostCreate.handler({ text: 'post', paid_partnership: flag }, contextFor(mock));
    assert.deepEqual(JSON.parse(body.get()), expected);

    mock.assertDone();
    await mock.close();
  }
  // The flag is a boolean, never a string the API would reject.
  assert.equal(xPostCreate.input.safeParse({ text: 'x', paid_partnership: 'yes' }).success, false);
});

test('POST-13: x_post_create made_with_ai true rides the body; false is omitted from the wire', async () => {
  for (const [flag, expected] of [
    [true, { text: 'post', media: { media_ids: ['900'] }, made_with_ai: true }],
    [false, { text: 'post', media: { media_ids: ['900'] } }],
  ] as const) {
    const mock = mockHttp();
    const body = captureBody();
    mock.pool
      .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
      .reply(201, { data: { id: '701', text: 'post' } });

    const input = xPostCreate.input.parse({ text: 'post', media_ids: ['900'], made_with_ai: flag });
    await xPostCreate.handler(input, contextFor(mock));
    assert.deepEqual(JSON.parse(body.get()), expected);

    mock.assertDone();
    await mock.close();
  }
  // A boolean, never a string; and not refused without media — X documents no such rule.
  assert.equal(xPostCreate.input.safeParse({ text: 'x', made_with_ai: 'yes' }).success, false);
  assert.equal(xPostCreate.input.safeParse({ text: 'x', made_with_ai: true }).success, true);
});

test('x_post_create: a malformed reply_to_id or quote_id rejects before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xPostCreate);
  await assert.rejects(
    () => reg.call('x_post_create', { text: 'hi', reply_to_id: '@jack' }, noHttpCtx()),
    xErrorOf('validation', /reply_to_id: .*numeric id or a status URL/),
  );
  await assert.rejects(
    () => reg.call('x_post_create', { text: 'hi', quote_id: 'not an id' }, noHttpCtx()),
    xErrorOf('validation', /quote_id: Not a recognized X post id or status URL/),
  );
  assert.equal(budgetChecks(), 0);
});

test('x_post_delete: happy path deletes by id', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets/123', method: 'DELETE' })
    .reply(200, { data: { deleted: true } });

  const out = await xPostDelete.handler({ id: '123' }, contextFor(mock));

  // Success shape carries NO already_deleted flag — that marks only the 404 path.
  assert.deepEqual(out.data, { id: '123', deleted: true });
  assert.equal(out.summary, 'Post 123 deleted.');

  mock.assertDone();
  await mock.close();
});

test('x_post_delete: a status URL normalizes to the id on the wire', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets/555', method: 'DELETE' })
    .reply(200, { data: { deleted: true } });

  const out = await xPostDelete.handler(
    { id: 'https://x.com/someone/status/555' },
    contextFor(mock),
  );
  assert.deepEqual(out.data, { id: '555', deleted: true });

  mock.assertDone();
  await mock.close();
});

test('POST-5: deleting an already-deleted post is success with already_deleted: true', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets/123', method: 'DELETE' }).reply(404, {
    title: 'Not Found Error',
    detail: 'Could not find tweet with id: [123].',
  });

  // Resolves — never throws. Deletion is idempotent from the agent's perspective.
  const out = await xPostDelete.handler({ id: '123' }, contextFor(mock));
  const data = out.data as { id: string; deleted: boolean; already_deleted?: boolean };

  assert.equal(data.id, '123');
  assert.equal(data.deleted, true);
  assert.equal(data.already_deleted, true);
  assert.match(out.summary ?? '', /already deleted/);

  mock.assertDone();
  await mock.close();
});

test('NET-4: a 5xx on delete carries the delete-specific ambiguity note', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets/123', method: 'DELETE' })
    .reply(500, { title: 'Internal Server Error' });

  await assert.rejects(
    () => xPostDelete.handler({ id: '123' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('api', /may nevertheless have been applied/)(err);
      const xerr = err as XError;
      // Re-issuing a delete is SAFE (POST-5 makes it idempotent) — the note says so.
      assert.match(xerr.message, /Re-issuing this delete is safe/);
      // The generic "do NOT re-issue" note is replaced, never stacked against the safe advice.
      assert.equal(xerr.message.includes(WRITE_AMBIGUITY), false);
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test("x_post_delete: a 403 (not the caller's post) passes through as forbidden", async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets/123', method: 'DELETE' }).reply(403, {
    title: 'Forbidden',
    detail: 'You are not permitted to delete this Tweet.',
  });

  await assert.rejects(
    () => xPostDelete.handler({ id: '123' }, contextFor(mock)),
    xErrorOf('forbidden', /X refused this specific action/),
  );

  mock.assertDone();
  await mock.close();
});

// --- x_post_hide_reply (decisions/0002) ------------------------------------------

test('x_post_hide_reply declares the docs/03 axes: reversible moderation write', () => {
  assert.equal(xPostHideReply.name, 'x_post_hide_reply');
  assert.equal(xPostHideReply.policy, 'write:moderation');
  assert.equal(xPostHideReply.availability, 'user-only');
  // "Content: Manage" — same rate both directions (docs/01 App. B).
  const hideCost = xPostHideReply.cost;
  assert.ok(typeof hideCost === 'function', 'x_post_hide_reply cost must be a resolver');
  assert.deepEqual(hideCost({ reply_id: '1', action: 'hide' }), {
    class: 'w:action',
    usd: CONTENT_MANAGE_USD,
  });
  assert.deepEqual(hideCost({ reply_id: '1', action: 'unhide' }), {
    class: 'w:action',
    usd: CONTENT_MANAGE_USD,
  });
  assert.equal(xPostHideReply.phase, 3);
  assert.equal(xPostHideReply.annotations.readOnlyHint, false);
  // Hiding is reversible and absolute (not a toggle), so it is neither destructive nor
  // dangerous to re-issue — the two hints that let a client auto-approve it.
  assert.equal(xPostHideReply.annotations.destructiveHint, false);
  assert.equal(xPostHideReply.annotations.idempotentHint, true);
  assert.equal(xPostHideReply.annotations.openWorldHint, true);
  assert.deepEqual(
    [...xPostHideReply.scopes],
    ['tweet.read', 'tweet.moderate.write', 'users.read'],
  );
});

test('x_post_hide_reply: PUT /2/tweets/:id/hidden with {"hidden":true}', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets/777/hidden', method: 'PUT', body: body.matcher })
    .reply(200, { data: { hidden: true } });

  const out = await xPostHideReply.handler({ reply_id: '777', action: 'hide' }, contextFor(mock));

  assert.equal(body.get(), '{"hidden":true}');
  assert.deepEqual(out.data, {
    post_id: '777',
    url: 'https://x.com/i/status/777',
    action: 'hide',
    hidden: true,
  });
  assert.equal(out.summary, 'Hid reply 777.');

  mock.assertDone();
  await mock.close();
});

test('x_post_hide_reply: unhide sends {"hidden":false} and reports the resulting state', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets/777/hidden', method: 'PUT', body: body.matcher })
    .reply(200, { data: { hidden: false } });

  const out = await xPostHideReply.handler({ reply_id: '777', action: 'unhide' }, contextFor(mock));

  assert.equal(body.get(), '{"hidden":false}');
  assert.equal((out.data as { hidden: boolean }).hidden, false);
  assert.equal(out.summary, 'Unhid reply 777.');

  mock.assertDone();
  await mock.close();
});

test('DRIFT-1: a 2xx envelope without data falls back to the requested state', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets/777/hidden', method: 'PUT' }).reply(200, {});

  const out = await xPostHideReply.handler({ reply_id: '777', action: 'hide' }, contextFor(mock));
  assert.equal((out.data as { hidden: boolean }).hidden, true);

  mock.assertDone();
  await mock.close();
});

test('REND-8: a status URL normalizes to the id before HTTP; a handle rejects', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets/888/hidden', method: 'PUT' })
    .reply(200, { data: { hidden: true } });

  const out = await xPostHideReply.handler(
    { reply_id: 'https://twitter.com/someone/status/888', action: 'hide' },
    contextFor(mock),
  );
  assert.equal((out.data as { post_id: string }).post_id, '888');

  mock.assertDone();
  await mock.close();

  // A handle is not a post reference: rejected as validation, with no request attempted.
  await assert.rejects(
    () => xPostHideReply.handler({ reply_id: '@someone', action: 'hide' }, contextFor(mockHttp())),
    xErrorOf('validation', /numeric id or a status URL, not a handle/i),
  );
});

test('x_post_hide_reply: a 403 explains the conversation-owner rule (not a scope typo)', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets/777/hidden', method: 'PUT' }).reply(403, {
    title: 'Forbidden',
    detail: 'You are not permitted to hide this reply.',
  });

  await assert.rejects(
    () => xPostHideReply.handler({ reply_id: '777', action: 'hide' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('forbidden', /author of the post that started the conversation/)(err);
      const xerr = err as XError;
      assert.match(xerr.message, /tweet\.moderate\.write/);
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('NET-4: a 5xx on hide states the ambiguity AND that re-issuing is safe', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets/777/hidden', method: 'PUT' })
    .reply(500, { title: 'Internal Server Error' });

  await assert.rejects(
    () => xPostHideReply.handler({ reply_id: '777', action: 'hide' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('api', /may nevertheless have been applied/)(err);
      const xerr = err as XError;
      // Absolute state, not a toggle: a blind retry cannot flip the reply back.
      assert.match(xerr.message, /absolute state rather than toggling/);
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('a non-XError rejection propagates unchanged through the create and hide catches', async () => {
  // The guidance mappers (mapCreateFailure / withGuidance) only dress TYPED failures; a
  // programming error or torn transport must surface as the SAME object, not be rewrapped
  // into misleading API guidance.
  const sentinel = new Error('socket torn mid-write');
  const ctx: ToolContext = {
    ports: makePorts(),
    http: { send: () => Promise.reject(sentinel) },
  };

  await assert.rejects(
    () => xPostCreate.handler({ text: 'hello' }, ctx),
    (err: unknown) => err === sentinel,
  );
  await assert.rejects(
    () => xPostHideReply.handler({ reply_id: '777', action: 'hide' }, ctx),
    (err: unknown) => err === sentinel,
  );
});

test('raw: an invalid post collection is empty before the local cap is applied', async () => {
  const mock = mockHttp();
  const errors = [{ value: '999', title: 'Not Found Error' }];
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('999') })
    .reply(200, { data: { length: 7 }, errors });
  const out = await xPostGet.handler({ ids: ['999'], raw: true }, contextFor(mock));
  assert.deepEqual(out.data, { data: [], errors });
  assert.equal(out.units, 0);
  assert.equal(out.summary, `0 raw post(s) ${UNTRUSTED_CONTENT_NOTE}`);
  mock.assertDone();
  await mock.close();
});

test('raw: a data-less envelope (all ids missing) counts 0 and keeps the warning', async () => {
  const mock = mockHttp();
  // /2/tweets answers 200 with only `errors[]` when every requested id is gone — no
  // `data` array at all. The raw path must render that as an honest empty list.
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('999') })
    .reply(200, { errors: [{ value: '999', title: 'Not Found Error' }] });

  const out = await xPostGet.handler({ ids: ['999'], raw: true }, contextFor(mock));
  const raw = out.data as RawListResponse<RawTweet>;

  assert.deepEqual(raw.data, []); // normalized to [] for the cap, never a crash
  // Every id came back in `errors[]`: no resource was returned, so nothing is charged.
  assert.equal(out.units, 0);
  // Zero results still carry the REND-6 warning: `errors[]` titles are platform text too.
  assert.equal(out.summary, `0 raw post(s) ${UNTRUSTED_CONTENT_NOTE}`);

  mock.assertDone();
  await mock.close();
});

test('REND-10: a raw batch larger than 25 is capped in order and says so', async () => {
  // The batch endpoint takes up to 100 ids in ONE request, so unlike the paged readers the
  // cap cannot be enforced on the wire — the response itself is truncated to RAW_MAX_RESULTS.
  const ids = Array.from({ length: 30 }, (_, i) => String(i + 1));
  const tweets = ids.map((id) => ({ id, text: `post ${id}` }));

  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor(ids.join(',')) })
    .reply(200, { data: tweets });

  const out = await xPostGet.handler({ ids, raw: true }, contextFor(mock));
  const raw = out.data as RawListResponse<RawTweet>;

  // First 25 in response order survive; the tail is dropped, not sampled.
  assert.equal(raw.data?.length, 25);
  assert.equal(raw.data?.[0]?.id, '1');
  assert.equal(raw.data?.[24]?.id, '25');
  // The summary states the truncation so the agent knows the envelope is not complete.
  assert.equal(out.summary, `25 raw post(s) (capped at 25) ${UNTRUSTED_CONTENT_NOTE}`);
  // …and the price follows what X SENT, not what survived the local cap: 30 posts came
  // back in one request and all 30 were billed, however few we hand on (COST-3/REND-10).
  assert.equal(out.units, 30);

  mock.assertDone();
  await mock.close();
});

test('x_post_create: a degraded 201 without a body id still resolves, never crashes', async () => {
  // NET-4 asymmetry: once the platform says 201 the post EXISTS, so a malformed success
  // envelope must degrade (empty id, base permalink) rather than throw after the write.
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(201, {});

  const out = await xPostCreate.handler({ text: 'hello' }, contextFor(mock));

  assert.deepEqual(out.data, { id: '', url: 'https://x.com/i/status/' });
  assert.equal(out.summary, 'Post created: https://x.com/i/status/');

  mock.assertDone();
  await mock.close();
});

test('NET-4: post creation keeps its URL price even without a usable receipt', async () => {
  const schema: Record<string, unknown> | undefined = toolOutputSchema('x_post_create');
  assert.ok(schema);
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const text = 'see https://example.com';
  const longId = '1900000000000000201';
  const cases: [string, string][] = [
    ['', ''],
    ['null', ''],
    ['{"data":null}', ''],
    ['{"data":{"id":1900000000000000201}}', ''],
    ['{"data":{"id":{"toString":false}}}', ''],
    ['{"data":{"id":"  "}}', ''],
    ['{"data":{"id":"https://x.com/i/status/42"}}', ''],
    ['{"data":{"id":"123456789012345678901"}}', ''],
    [JSON.stringify({ data: { id: longId } }), longId],
  ];
  const mock = mockHttp();
  try {
    for (const [body, id] of cases) {
      mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(201, body);
      const { http, ports } = contextFor(mock);
      let sends = 0;
      const ctx: ToolContext = {
        ports,
        http: {
          send<T>(req: XApiRequest): Promise<T> {
            sends += 1;
            return http.send<T>(req);
          },
        },
      };
      const out = await xPostCreate.handler({ text }, ctx);
      assert.equal(sends, 1);
      const url = `https://x.com/i/status/${id}`;
      assert.deepEqual(out.data, { id, url, note: createCostFor(text).note });
      assert.equal(out.summary, `Post created: ${url}`);
      const meta = { cost_usd: 0.2, session_total_usd: 0.2 };
      const verdict = validate(renderStructuredResult({ ...out, meta }).structuredContent);
      assert.ok(verdict.valid, verdict.errorMessage);
    }
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('NET-4: an api error WITHOUT an http_status is not treated as write-ambiguous', async () => {
  // isAmbiguousWriteFailure keys on `http_status >= 500`; when the status is absent the
  // outcome is NOT unknown-outcome territory, so the error must pass through unchanged —
  // same object, no "may nevertheless have been created" hedge invented for it.
  const original = apiError('malformed platform response');
  const ctx: ToolContext = {
    ports: makePorts(),
    http: { send: () => Promise.reject(original) },
  };

  await assert.rejects(
    () => xPostCreate.handler({ text: 'hello' }, ctx),
    (err: unknown) => {
      assert.equal(err, original); // identity: mapCreateFailure returned it untouched
      assert.ok(XError.is(err));
      assert.doesNotMatch(err.message, /may nevertheless have been created/);
      return true;
    },
  );
});

test('x_post_hide_reply: the input schema is strict and the action enum is closed', () => {
  assert.equal(xPostHideReply.input.safeParse({ reply_id: '1', action: 'hide' }).success, true);
  assert.equal(xPostHideReply.input.safeParse({ reply_id: '1', action: 'unhide' }).success, true);
  assert.equal(xPostHideReply.input.safeParse({ reply_id: '1', action: 'delete' }).success, false);
  assert.equal(xPostHideReply.input.safeParse({ reply_id: '1' }).success, false);
  assert.equal(xPostHideReply.input.safeParse({ reply_id: '', action: 'hide' }).success, false);
  assert.equal(
    xPostHideReply.input.safeParse({ reply_id: '1', action: 'hide', force: true }).success,
    false,
  );
});

// --- x_thread_create (roadmap Phase 3) ---------------------------------------------

/** Resolve x_thread_create's per-call cost — the tool declares a resolver, not a class. */
function threadCostFor(posts: string[]): { class: string; usd?: number; note?: string } {
  const spec = xThreadCreate.cost;
  assert.ok(typeof spec === 'function', 'x_thread_create cost must be an input-dependent resolver');
  return spec({ posts });
}

test('x_thread_create declares the docs/03 axes', () => {
  assert.equal(xThreadCreate.name, 'x_thread_create');
  assert.equal(xThreadCreate.policy, 'write:content');
  assert.equal(xThreadCreate.availability, 'user-only');
  assert.equal(xThreadCreate.phase, 3);
  assert.deepEqual([...xThreadCreate.scopes], ['tweet.read', 'tweet.write', 'users.read']);
  assert.match(xThreadCreate.description, /^X \(Twitter\): /);
  assert.equal(xThreadCreate.annotations.readOnlyHint, false);
  assert.equal(xThreadCreate.annotations.destructiveHint, false);
  assert.equal(xThreadCreate.annotations.openWorldHint, true);
});

test('x_thread_create: happy path chains reply_to_id across all posts', async () => {
  const mock = mockHttp();
  const body1 = captureBody();
  const body2 = captureBody();
  const body3 = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body1.matcher })
    .reply(201, { data: { id: '100', text: 'one' } });
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body2.matcher })
    .reply(201, { data: { id: '101', text: 'two' } });
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body3.matcher })
    .reply(201, { data: { id: '102', text: 'three' } });

  const out = await xThreadCreate.handler({ posts: ['one', 'two', 'three'] }, contextFor(mock));

  // Post 1 stands alone; each following post replies to the id the previous one returned.
  assert.deepEqual(JSON.parse(body1.get()), { text: 'one' });
  assert.deepEqual(JSON.parse(body2.get()), {
    text: 'two',
    reply: { in_reply_to_tweet_id: '100' },
  });
  assert.deepEqual(JSON.parse(body3.get()), {
    text: 'three',
    reply: { in_reply_to_tweet_id: '101' },
  });

  assert.deepEqual(out.data, {
    ok: true,
    posts: [
      { id: '100', url: 'https://x.com/i/status/100' },
      { id: '101', url: 'https://x.com/i/status/101' },
      { id: '102', url: 'https://x.com/i/status/102' },
    ],
  });
  assert.equal(out.summary, 'Thread created: 3 posts, starting at https://x.com/i/status/100');

  mock.assertDone();
  await mock.close();
});

test('x_thread_create: posts bounds are validated by the schema (2-25, strict)', () => {
  assert.equal(xThreadCreate.input.safeParse({ posts: ['only one'] }).success, false);
  assert.equal(xThreadCreate.input.safeParse({ posts: ['a', 'b'] }).success, true);
  assert.equal(
    xThreadCreate.input.safeParse({ posts: Array.from({ length: 25 }, (_, i) => `p${i}`) }).success,
    true,
  );
  assert.equal(
    xThreadCreate.input.safeParse({ posts: Array.from({ length: 26 }, (_, i) => `p${i}`) }).success,
    false,
  );
  // An empty-string element is rejected by the per-element min(1), before the whitespace
  // check even runs.
  assert.equal(xThreadCreate.input.safeParse({ posts: ['a', ''] }).success, false);
  // Unknown keys are refused (strict schema) — no x_post_create option rides along.
  assert.equal(
    xThreadCreate.input.safeParse({ posts: ['a', 'b'], reply_settings: 'following' }).success,
    false,
  );
});

test('POST-1: any whitespace-only post in the thread rejects before any HTTP is sent', () => {
  // The bad post is THIRD, not first — proving every post is validated up front, not just
  // the one about to be sent.
  const parsed = xThreadCreate.input.safeParse({ posts: ['fine', 'also fine', '  \n\t '] });
  assert.equal(parsed.success, false);
  assert.match(parsed.error?.issues[0]?.message ?? '', /Post 3 of 3 is whitespace-only/);
  assert.deepEqual(parsed.error?.issues[0]?.path, ['posts', 2]);
});

test('POST-1 / delta audit 09 F1: a whitespace-only thread post is refused before the budget charge', async () => {
  // Schema validation is registry step 1 and the budget charge is step 4, so a rejected
  // thread must reach neither the budget gate nor the network.
  const { reg, budgetChecks } = chargeCountingRegistry(xThreadCreate);
  const posts = [...Array.from({ length: 24 }, (_, i) => `see https://example.com/${i}`), ' '];
  await assert.rejects(
    () => reg.call('x_thread_create', { posts }, noHttpCtx()),
    xErrorOf('validation', /Post 25 of 25 is whitespace-only/),
  );
  assert.equal(budgetChecks(), 0);
});

test('POST-9: verify the post before resuming after a 2xx without a reply ID', async () => {
  const schema: Record<string, unknown> | undefined = toolOutputSchema('x_thread_create');
  assert.ok(schema);
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const mock = mockHttp();
  try {
    for (const body of [
      '',
      'null',
      'not JSON',
      '{"data":{}}',
      '{"data":{"id":"  "}}',
      '{"data":{"id":"200"}}',
      '{"data":{"id":1900000000000000201}}',
      '{"data":{"id":{"toString":false}}}',
      '{"data":{"id":"https://x.com/i/status/201"}}',
      '{"data":{"id":"123456789012345678901"}}',
    ]) {
      const request = { path: '/2/tweets', method: 'POST' };
      mock.pool.intercept(request).reply(201, { data: { id: '200' } });
      mock.pool.intercept(request).reply(201, body);
      const { http, ports } = contextFor(mock);
      const attempts: unknown[] = [];
      const out = await xThreadCreate.handler(
        { posts: ['one', 'two', 'three'] },
        {
          ports,
          http: {
            send<T>(req: XApiRequest): Promise<T> {
              attempts.push(req.body);
              return http.send<T>(req);
            },
          },
        },
      );
      assert.deepEqual(attempts, [
        { text: 'one' },
        { text: 'two', reply: { in_reply_to_tweet_id: '200' } },
      ]);
      const data = out.data as {
        ok: boolean;
        posts: { id: string; url: string }[];
        failed_at: number;
        error: { kind: string; message: string; retryable: boolean };
      };
      assert.equal(data.ok, false);
      assert.equal(data.failed_at, 1);
      assert.deepEqual(data.posts, [{ id: '200', url: 'https://x.com/i/status/200' }]);
      assert.equal(data.error.kind, 'api');
      assert.equal(data.error.retryable, false);
      assert.match(data.error.message, /Post 2 may already be live.*Do not retry.*confirm its ID/);
      assert.equal(out.summary, `Thread stopped at post 2/3: ${data.error.message}`);
      assert.doesNotMatch(out.summary, /reply_to_id|posts from index/);
      const meta = { cost_usd: 0, session_total_usd: 0 };
      const verdict = validate(renderStructuredResult({ ...out, meta }).structuredContent);
      assert.ok(verdict.valid, verdict.errorMessage);
    }
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('POST-9: a thread cannot reuse its starting parent or an earlier receipt', async () => {
  assert.match(xThreadCreate.description, /Verify .* before resuming/);
  assert.doesNotMatch(xThreadCreate.description, /resume with reply_to_id = the last id/);
  const mock = mockHttp();
  try {
    const input = xThreadCreate.input.parse({
      posts: ['one', 'two', 'three', 'four'],
      reply_to_id: 'https://x.com/someone/status/300',
    });
    for (const ids of [
      ['300'],
      ['301', '0300'],
      ['1900000000000000201', '1900000000000000202', '1900000000000000201'],
    ]) {
      for (const id of ids) {
        mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(201, { data: { id } });
      }
      const { http, ports } = contextFor(mock);
      let attempts = 0;
      const out = await xThreadCreate.handler(input, {
        ports,
        http: {
          send<T>(req: XApiRequest): Promise<T> {
            attempts++;
            return http.send<T>(req);
          },
        },
      });
      const data = out.data as {
        ok: boolean;
        posts: { id: string; url: string }[];
        failed_at: number;
        error: { retryable: boolean };
      };
      assert.equal(attempts, ids.length);
      assert.equal(data.ok, false);
      assert.equal(data.failed_at, ids.length - 1);
      assert.deepEqual(
        data.posts,
        ids.slice(0, -1).map((id) => ({ id, url: `https://x.com/i/status/${id}` })),
      );
      assert.equal(data.error.retryable, false);
      assert.ok(out.summary);
      assert.match(out.summary, /may already be live.*Do not retry.*confirm its ID/);
      assert.doesNotMatch(out.summary, /reply_to_id|posts from index/);
    }
    mock.assertDone();
  } finally {
    await mock.close();
  }
});

test('x_thread_create: a mid-thread failure reports published posts, failed_at, and POST-9 resume guidance without throwing', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '200', text: 'one' } });
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(500, {
    title: 'Internal Server Error',
  });

  // The handler must resolve normally (REND-2 precedent) — a partial failure is reported
  // data, never a thrown error.
  const out = await xThreadCreate.handler({ posts: ['one', 'two', 'three'] }, contextFor(mock));

  const data = out.data as {
    ok: boolean;
    posts: { id: string; url: string }[];
    failed_at: number;
    error: { kind: string; message: string; retryable: boolean };
  };
  assert.equal(data.ok, false);
  assert.deepEqual(data.posts, [{ id: '200', url: 'https://x.com/i/status/200' }]);
  assert.equal(data.failed_at, 1);
  assert.equal(data.error.kind, 'api');
  // POST-9: the second post carried a reply_to_id, so the thread-resume guidance rides on
  // the mapped failure exactly as it would for a standalone x_post_create reply failure.
  assert.match(data.error.message, /posts already created in this sequence remain live/);
  assert.match(data.error.message, /resume by replying to the last successful id/);
  assert.equal(
    out.summary,
    `Thread stopped at post 2/3: ${data.error.message} To resume, call again with ` +
      'reply_to_id 200 and posts from index 1.',
  );

  // Only 2 interceptors were queued (for posts 1 and 2): the loop stopped at the failure
  // and never attempted post 3 — assertDone proves that, not just the returned shape.
  mock.assertDone();
  await mock.close();
});

test('x_thread_create: reply_to_id resumes a thread — post 1 replies to it (id or status URL)', async () => {
  const mock = mockHttp();
  const body1 = captureBody();
  const body2 = captureBody();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body1.matcher })
    .reply(201, { data: { id: '301', text: 'two' } });
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: body2.matcher })
    .reply(201, { data: { id: '302', text: 'three' } });

  const input = xThreadCreate.input.parse({
    posts: ['two', 'three'],
    reply_to_id: 'https://x.com/someone/status/300',
  });
  const out = await xThreadCreate.handler(input, contextFor(mock));

  assert.deepEqual(JSON.parse(body1.get()), {
    text: 'two',
    reply: { in_reply_to_tweet_id: '300' },
  });
  assert.deepEqual(JSON.parse(body2.get()), {
    text: 'three',
    reply: { in_reply_to_tweet_id: '301' },
  });
  assert.equal((out.data as { ok: boolean }).ok, true);

  mock.assertDone();
  await mock.close();
});

test('x_thread_create: a malformed reply_to_id is refused by the schema, before the budget charge', async () => {
  const parsed = xThreadCreate.input.safeParse({ posts: ['a', 'b'], reply_to_id: 'not-a-post' });
  assert.equal(parsed.success, false);
  assert.deepEqual(parsed.error?.issues[0]?.path, ['reply_to_id']);

  const { reg, budgetChecks } = chargeCountingRegistry(xThreadCreate);
  await assert.rejects(
    () => reg.call('x_thread_create', { posts: ['a', 'b'], reply_to_id: 'nope' }, noHttpCtx()),
    xErrorOf('validation', /./),
  );
  assert.equal(budgetChecks(), 0);
});

test('x_thread_create: a first-post failure with no reply_to_id has nothing to resume from', async () => {
  const mock = mockHttp();
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(500, {
    title: 'Internal Server Error',
  });
  const out = await xThreadCreate.handler({ posts: ['one', 'two'] }, contextFor(mock));
  assert.equal((out.data as { failed_at: number }).failed_at, 0);
  assert.doesNotMatch(out.summary ?? '', /To resume/);
  mock.assertDone();
  await mock.close();
});

test('COST-4: the cost resolver prices the thread as the sum of each post’s own price', () => {
  const plain = threadCostFor(['plain one', 'plain two']);
  assert.equal(plain.class, 'w:post');
  assert.equal(plain.usd, 0.03); // 2 * $0.015
  // The note discloses the aggregate/no-refund tradeoff, not a per-post dollar figure.
  assert.match(plain.note ?? '', /aggregate/i);
  assert.match(plain.note ?? '', /not.*refunded/i);

  // A URL in even one post raises that post's price; the rest stay at base.
  const mixed = threadCostFor(['plain', 'see https://example.com', 'plain again']);
  assert.equal(mixed.usd, 0.015 + 0.2 + 0.015);

  // All-URL thread: every post prices at the URL rate.
  const allUrls = threadCostFor(['see https://a.example', 'see https://b.example']);
  assert.equal(allUrls.usd, 0.4);
});

test('POST-12: a thread mixes bare-text and {text, media_ids, made_with_ai} posts; bare text sends the old body', async () => {
  const mock = mockHttp();
  const bodies = [captureBody(), captureBody(), captureBody()];
  for (const [i, body] of bodies.entries()) {
    mock.pool
      .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
      .reply(201, { data: { id: String(500 + i), text: 't' } });
  }

  const input = xThreadCreate.input.parse({
    posts: [
      { text: 'one', media_ids: ['900', '901'], made_with_ai: true },
      'two',
      { text: 'three', media_ids: ['902'], made_with_ai: false },
    ],
  });
  const out = await xThreadCreate.handler(input, contextFor(mock));

  assert.deepEqual(JSON.parse(bodies[0]!.get()), {
    text: 'one',
    media: { media_ids: ['900', '901'] },
    made_with_ai: true,
  });
  // A bare string is byte-for-byte the pre-Q20 body: text plus the reply reference only.
  assert.deepEqual(JSON.parse(bodies[1]!.get()), {
    text: 'two',
    reply: { in_reply_to_tweet_id: '500' },
  });
  // made_with_ai is per post: false (or absent) is omitted, it never spreads thread-wide.
  assert.deepEqual(JSON.parse(bodies[2]!.get()), {
    text: 'three',
    reply: { in_reply_to_tweet_id: '501' },
    media: { media_ids: ['902'] },
  });
  assert.equal((out.data as { ok: boolean }).ok, true);

  mock.assertDone();
  await mock.close();
});

test('POST-12: every thread post is validated before the first is sent — media, keys, text', async () => {
  // Each refusal is matched as the registry renders it (`<path>: <message>`). zod reports a
  // post that fails only inside the object form either at the post (the union message names
  // the field) or at the field itself; both name the post index and the failing field.
  const bad: [unknown[], RegExp][] = [
    // Five media ids on the LAST post: refused although posts 1-2 are fine.
    [
      ['a', 'b', { text: 'c', media_ids: ['1', '2', '3', '4', '5'] }],
      /^posts\.2\b.*media_ids.*Too big/,
    ],
    [['a', { text: 'b', media_ids: [] }], /^posts\.1\b.*media_ids.*Too small/],
    [['a', { text: 'b', media_ids: [''] }], /^posts\.1\b.*media_ids\.0.*Too small/],
    // x_post_create options that are not per-thread-post stay refused (strict object).
    [
      ['a', { text: 'b', poll: { options: ['x', 'y'], duration_minutes: 5 } }],
      /^posts\.1\b.*"poll"/,
    ],
    [['a', { text: 'b', made_with_ai: 'yes' }], /^posts\.1\b.*made_with_ai.*boolean/],
    [['a', { media_ids: ['1'] }], /^posts\.1\b.*text/],
    [['a', { text: '' }], /^posts\.1\b.*text.*Too small/],
    [
      ['a', 42],
      /^posts\.1: A thread post is a non-empty text or \{text, media_ids \(1-4\), paid_partnership, made_with_ai\}\.$/,
    ],
  ];
  for (const [posts, expected] of bad) {
    const parsed = xThreadCreate.input.safeParse({ posts });
    assert.equal(parsed.success, false, JSON.stringify(posts));
    const issue = parsed.error?.issues[0];
    const line = `${(issue?.path ?? []).join('.')}: ${issue?.message ?? ''}`;
    assert.match(line, expected, JSON.stringify(posts));
  }
  // POST-1 on the object form names the text field.
  const blank = xThreadCreate.input.safeParse({ posts: ['a', { text: ' \n ', media_ids: ['1'] }] });
  assert.equal(blank.success, false);
  assert.deepEqual(blank.error?.issues[0]?.path, ['posts', 1, 'text']);
  assert.match(blank.error?.issues[0]?.message ?? '', /Post 2 of 2 is whitespace-only/);

  // Refused in the schema, so the budget is never charged and nothing is sent.
  const { reg, budgetChecks } = chargeCountingRegistry(xThreadCreate);
  await assert.rejects(
    () =>
      reg.call(
        'x_thread_create',
        { posts: ['a', 'b', { text: 'c', media_ids: ['1', '2', '3', '4', '5'] }] },
        noHttpCtx(),
      ),
    xErrorOf('validation', /posts\.2: A thread post is .*media_ids: Too big/),
  );
  assert.equal(budgetChecks(), 0);
});

test('POST-12 / COST-4: an object post is priced by its own text', () => {
  const spec = xThreadCreate.cost;
  assert.ok(typeof spec === 'function');
  const result = spec({
    posts: ['plain', { text: 'see https://example.com', media_ids: ['1'] }, { text: 'plain' }],
  });
  assert.equal(result.usd, 0.015 + 0.2 + 0.015);
});

test('POST-12 / POST-9: a failure on a media post stops the thread and names the resume index', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '600', text: 'one' } });
  mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(400, {
    title: 'Invalid Request',
    detail: 'Your media IDs are invalid.',
  });
  const input = xThreadCreate.input.parse({
    posts: ['one', { text: 'two', media_ids: ['999'] }, { text: 'three', media_ids: ['998'] }],
  });
  const out = await xThreadCreate.handler(input, contextFor(mock));
  const data = out.data as { ok: boolean; failed_at: number; posts: { id: string }[] };
  assert.equal(data.ok, false);
  assert.equal(data.failed_at, 1);
  assert.deepEqual(
    data.posts.map((p) => p.id),
    ['600'],
  );
  assert.match(
    out.summary ?? '',
    /To resume, call again with reply_to_id 600 and posts from index 1\.$/,
  );
  mock.assertDone(); // post 3 was never attempted
  await mock.close();
});

test('POST-12: the dry-run preview carries each post’s media and made_with_ai', () => {
  const preview = xThreadCreate.preview;
  assert.ok(preview !== undefined);
  const input = xThreadCreate.input.parse({
    posts: [{ text: 'one', media_ids: ['900'], made_with_ai: true }, 'two'],
  });
  const out = preview(input, {});
  assert.deepEqual(
    out.requests.map((r) => r.body),
    [
      { text: 'one', media: { media_ids: ['900'] }, made_with_ai: true },
      { text: 'two', reply: { in_reply_to_tweet_id: '<id of post 1>' } },
    ],
  );
});

test('POST-15: paid_partnership labels only the thread post it is set on; false is omitted', async () => {
  const mock = mockHttp();
  const bodies = [captureBody(), captureBody(), captureBody()];
  for (const [i, body] of bodies.entries()) {
    mock.pool
      .intercept({ path: '/2/tweets', method: 'POST', body: body.matcher })
      .reply(201, { data: { id: String(500 + i), text: 't' } });
  }
  const input = xThreadCreate.input.parse({
    posts: [
      { text: 'one', paid_partnership: true },
      { text: 'two', paid_partnership: false },
      'three',
    ],
  });
  const expected = (parent: (k: number) => string) => [
    { text: 'one', paid_partnership: true },
    { text: 'two', reply: { in_reply_to_tweet_id: parent(1) } },
    { text: 'three', reply: { in_reply_to_tweet_id: parent(2) } },
  ];

  await xThreadCreate.handler(input, contextFor(mock));
  assert.deepEqual(
    bodies.map((body) => JSON.parse(body.get()) as unknown),
    expected((k) => String(499 + k)),
  );
  // The dry run describes the same requests.
  assert.deepEqual(
    xThreadCreate.preview?.(input, {}).requests.map((r) => r.body),
    expected((k) => `<id of post ${k}>`),
  );
  mock.assertDone();
  await mock.close();

  // A non-boolean is refused in the schema, before any post is sent or charged.
  const bad = xThreadCreate.input.safeParse({
    posts: ['one', { text: 'two', paid_partnership: 'yes' }],
  });
  assert.equal(bad.success, false);
  assert.match(bad.error?.issues[0]?.message ?? '', /paid_partnership/);
});

test('COST-4: the cost resolver never throws on an empty/partial input (docs-gen costClass probe)', () => {
  // scripts/docs-gen.mjs's costClass() calls the resolver without a `posts` field at
  // doc-check time; it must degrade to a zero-cost estimate instead of throwing.
  const spec = xThreadCreate.cost;
  assert.ok(typeof spec === 'function', 'x_thread_create cost must be an input-dependent resolver');
  const result = spec({} as unknown as { posts: string[] });
  assert.equal(result.class, 'w:post');
  assert.equal(result.usd, 0);
  assert.match(result.note ?? '', /aggregate/i);
});

// ---------------------------------------------------------------------------------------
// Articles (Q12): x_article_draft_create / x_article_publish — docs/07 §19 ART.
// ---------------------------------------------------------------------------------------

test('ART-5: the article tools declare the docs/03 axes — publish cell, user-only, w:post', () => {
  for (const tool of [xArticleDraftCreate, xArticlePublish]) {
    assert.equal(tool.policy, 'write:content');
    assert.equal(tool.availability, 'user-only');
    assert.equal(tool.credential, undefined);
    assert.equal(tool.phase, 3);
    assert.deepEqual([...tool.scopes], ['tweet.read', 'tweet.write', 'users.read']);
    assert.match(tool.description, /^X \(Twitter\): /);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, false);
    assert.equal(tool.annotations.openWorldHint, true);
  }
  assert.equal(xArticleDraftCreate.name, 'x_article_draft_create');
  assert.equal(xArticlePublish.name, 'x_article_publish');
  // Publish never sees the body, so it stays at the flat class price.
  assert.equal(xArticlePublish.cost, 'w:post');
});

test('ART-5 / COST-4: a URL in the article title or any block counts the draft at $0.20', () => {
  const spec = xArticleDraftCreate.cost;
  assert.ok(typeof spec === 'function', 'x_article_draft_create cost must be a resolver');
  const priced = (input: unknown) => spec(input as Parameters<typeof spec>[0]);

  // Plain text -> class only; the budget layer prices it at the $0.015 table entry.
  assert.deepEqual(priced({ title: 'Plain title', blocks: [{ text: 'no links here' }] }), {
    class: 'w:post',
  });

  // A URL in the title, or in any one block, raises the estimate and carries the note.
  for (const input of [
    { title: 'See example.com', blocks: [{ text: 'plain' }] },
    { title: 'Plain', blocks: [{ text: 'plain' }, { text: 'read https://example.com/a' }] },
  ]) {
    const cost = priced(input);
    assert.equal(cost.class, 'w:post');
    assert.equal(cost.usd, 0.2);
    assert.match(cost.note ?? '', /\$0\.20.*\$0\.015/);
  }

  // A partial input (scripts/docs-gen.mjs costClass() passes none of its fields) never throws.
  assert.deepEqual(priced({}), { class: 'w:post' });
});

test('x_article_draft_create: sends the documented content_state body and returns the article id', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/articles/draft', method: 'POST', body: body.matcher })
    .reply(201, loadFixture<object>('posts/article-draft.json'));

  const out = await xArticleDraftCreate.handler(
    {
      title: 'Notes on building an MCP server',
      blocks: [
        { text: 'Why', type: 'header-one' },
        { text: 'Because tools.' },
        { text: '' },
        { text: 'Fast', type: 'unordered-list-item' },
      ],
      cover_media_id: '1880000000000000000',
    },
    contextFor(mock),
  );

  assert.deepEqual(JSON.parse(body.get()), {
    title: 'Notes on building an MCP server',
    content_state: {
      blocks: [
        { text: 'Why', type: 'header-one' },
        { text: 'Because tools.', type: 'unstyled' },
        { text: '', type: 'unstyled' },
        { text: 'Fast', type: 'unordered-list-item' },
      ],
      entities: [],
    },
    cover_media: { media_category: 'tweet_image', media_id: '1880000000000000000' },
  });
  const data = out.data as { article_id: string; title: string; note: string };
  assert.equal(data.article_id, '1991000000000000001');
  assert.equal(data.title, 'Notes on building an MCP server');
  assert.match(data.note, /private.*x_article_publish/);
  assert.equal(out.summary, 'Article draft created: 1991000000000000001');

  mock.assertDone();
  await mock.close();
});

test('x_article_draft_create: no cover omits cover_media; a body-less 201 falls back (DRIFT-1)', async () => {
  const mock = mockHttp();
  const body = captureBody();
  mock.pool
    .intercept({ path: '/2/articles/draft', method: 'POST', body: body.matcher })
    .reply(201, {});

  const out = await xArticleDraftCreate.handler(
    { title: 'T', blocks: [{ text: 'x' }] },
    contextFor(mock),
  );
  assert.equal('cover_media' in (JSON.parse(body.get()) as object), false);
  assert.deepEqual(
    { ...(out.data as object), note: undefined },
    { article_id: '', title: 'T', note: undefined },
  );

  mock.assertDone();
  await mock.close();
});

test('ART-1: a whitespace-only title or an all-blank body is refused before the budget charge or any HTTP', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xArticleDraftCreate);
  await assert.rejects(
    () =>
      reg.call(
        'x_article_draft_create',
        { title: ' \t ', blocks: [{ text: 'body' }] },
        noHttpCtx(),
      ),
    xErrorOf('validation', /title: Article title is whitespace-only/),
  );
  await assert.rejects(
    () =>
      reg.call(
        'x_article_draft_create',
        { title: 'T', blocks: [{ text: '' }, { text: ' \n ' }] },
        noHttpCtx(),
      ),
    xErrorOf('validation', /blocks: Article body is empty/),
  );
  assert.equal(budgetChecks(), 0);
});

test('ART-1: the schema is strict — closed block types (no atomic), 1-1000 blocks, digit-only ids', () => {
  const schema = xArticleDraftCreate.input;
  const ok = { title: 'T', blocks: [{ text: 'x' }] };
  assert.equal(schema.safeParse(ok).success, true);
  for (const type of ['header-one', 'header-two', 'blockquote', 'ordered-list-item']) {
    assert.equal(schema.safeParse({ ...ok, blocks: [{ text: 'x', type }] }).success, true);
  }
  assert.equal(schema.safeParse({ ...ok, blocks: [{ text: 'x', type: 'atomic' }] }).success, false);
  assert.equal(schema.safeParse({ ...ok, blocks: [] }).success, false);
  const many = Array.from({ length: 1001 }, () => ({ text: 'x' }));
  assert.equal(schema.safeParse({ ...ok, blocks: many }).success, false);
  assert.equal(schema.safeParse({ ...ok, blocks: many.slice(1) }).success, true);
  assert.equal(schema.safeParse({ ...ok, cover_media_id: 'abc' }).success, false);
  assert.equal(schema.safeParse({ ...ok, cover_media_id: '1'.repeat(20) }).success, false);
  assert.equal(schema.safeParse({ ...ok, title: '' }).success, false);
  assert.equal(schema.safeParse({ ...ok, extra: 1 }).success, false);
  assert.equal(schema.safeParse({ ...ok, blocks: [{ text: 'x', style: 'bold' }] }).success, false);
});

test('ART-2: a body certainly over 10,000 weighted characters is refused before the charge', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xArticleDraftCreate);
  await assert.rejects(
    () =>
      reg.call(
        'x_article_draft_create',
        { title: 'T', blocks: [{ text: 'a'.repeat(6_000) }, { text: 'b'.repeat(4_001) }] },
        noHttpCtx(),
      ),
    xErrorOf('validation', /weighs at least 10001 — over X's 10000 weighted limit.*by at least 1 /),
  );
  assert.equal(budgetChecks(), 0);
});

test('ART-2: the local length check is a lower bound — it never refuses what X may accept', () => {
  const schema = xArticleDraftCreate.input;
  // Exactly at the limit passes.
  assert.equal(
    schema.safeParse({ title: 'T', blocks: [{ text: 'a'.repeat(10_000) }] }).success,
    true,
  );
  // A body whose raw length is over 10,000 only because of long URLs passes: X weighs each
  // URL as 23, and so does the floor.
  const url = `https://example.com/${'p'.repeat(100)}`;
  const urls = Array.from({ length: 80 }, () => url).join(' ');
  assert.ok(urls.length > 8_000);
  assert.equal(
    schema.safeParse({ title: 'T', blocks: [{ text: urls }, { text: 'a'.repeat(5_000) }] }).success,
    true,
  );
  // A ZWJ family emoji is one grapheme (X weighs it 2), so 10,000 of them pass locally.
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
  assert.equal(
    schema.safeParse({ title: 'T', blocks: [{ text: family.repeat(10_000) }] }).success,
    true,
  );
  // A short bare token the URL pattern over-matches (node.js) still counts its own length.
  assert.equal(
    schema.safeParse({ title: 'T', blocks: [{ text: 'node.js '.repeat(1_250) }] }).success,
    true,
  );
});

test('x_article_publish: POSTs to the draft publish path and returns the post id + URL', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/articles/1991000000000000001/publish', method: 'POST' })
    .reply(200, loadFixture<object>('posts/article-publish.json'));

  const out = await xArticlePublish.handler(
    { article_id: '1991000000000000001' },
    contextFor(mock),
  );
  assert.deepEqual(out.data, {
    article_id: '1991000000000000001',
    post_id: '1991000000000000099',
    url: 'https://x.com/i/status/1991000000000000099',
  });
  assert.equal(out.summary, 'Article published: https://x.com/i/status/1991000000000000099');

  mock.assertDone();
  await mock.close();
});

test('ART-3: a malformed article_id is refused before the charge; an unknown draft is not-found', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xArticlePublish);
  for (const article_id of ['', 'abc', '12a', '1'.repeat(20), 'https://x.com/i/article/1']) {
    await assert.rejects(
      () => reg.call('x_article_publish', { article_id }, noHttpCtx()),
      xErrorOf('validation', /article_id/),
    );
  }
  assert.equal(budgetChecks(), 0);

  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/articles/42/publish', method: 'POST' })
    .reply(404, { title: 'Not Found Error', detail: 'Could not find article with id: [42].' });
  await assert.rejects(
    () => xArticlePublish.handler({ article_id: '42' }, contextFor(mock)),
    xErrorOf('not-found', /No Article draft 42 for this account \(ART-3\)/),
  );
  mock.assertDone();
  await mock.close();
});

test('ART-4: an ambiguous draft or publish failure is never auto-retried and says how to check', async () => {
  const mock = mockHttp();
  const timeout = Object.assign(new Error('simulated timeout'), { name: 'TimeoutError' });
  // One interceptor each + assertDone proves exactly one attempt: writes never retry.
  mock.pool.intercept({ path: '/2/articles/draft', method: 'POST' }).replyWithError(timeout);
  mock.pool
    .intercept({ path: '/2/articles/7/publish', method: 'POST' })
    .reply(503, { title: 'Service Unavailable' });

  await assert.rejects(
    () => xArticleDraftCreate.handler({ title: 'T', blocks: [{ text: 'x' }] }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('network', /draft may nevertheless have been created/)(err);
      const xerr = err as XError;
      assert.match(xerr.message, /no API to list or delete drafts/);
      assert.doesNotMatch(
        xerr.message,
        new RegExp(WRITE_AMBIGUITY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
      assert.equal(xerr.retryable, false);
      return true;
    },
  );
  await assert.rejects(
    () => xArticlePublish.handler({ article_id: '7' }, contextFor(mock)),
    (err: unknown) => {
      xErrorOf('api', /article may nevertheless have been published/)(err);
      const xerr = err as XError;
      assert.equal(xerr.data.http_status, 503);
      assert.match(xerr.message, /x_timeline_user/);
      assert.equal(xerr.retryable, false);
      return true;
    },
  );

  mock.assertDone();
  await mock.close();
});

test('ART-4: a non-ambiguous failure passes through unchanged (e.g. a 403 on draft or publish)', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/articles/draft', method: 'POST' })
    .reply(403, { title: 'Forbidden', detail: 'You are not permitted to create Articles.' });
  mock.pool
    .intercept({ path: '/2/articles/8/publish', method: 'POST' })
    .reply(403, { title: 'Forbidden', detail: 'You are not permitted to publish Articles.' });

  await assert.rejects(
    () => xArticleDraftCreate.handler({ title: 'T', blocks: [{ text: 'x' }] }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'forbidden');
      assert.doesNotMatch(err.message, /nevertheless/);
      return true;
    },
  );
  await assert.rejects(
    () => xArticlePublish.handler({ article_id: '8' }, contextFor(mock)),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'forbidden');
      return true;
    },
  );
  mock.assertDone();
  await mock.close();
});

test('ART-6: no draft edit/get/list endpoint exists — the surface is create + publish and says so', async () => {
  const articleTools = postsTools.filter((tool) => tool.name.startsWith('x_article_'));
  assert.deepEqual(
    articleTools.map((tool) => tool.name),
    ['x_article_draft_create', 'x_article_publish'],
  );
  assert.match(xArticleDraftCreate.description, /cannot be edited via the API/);
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/articles/draft', method: 'POST' })
    .reply(201, { data: { id: '5', title: 'T' } });
  const out = await xArticleDraftCreate.handler(
    { title: 'T', blocks: [{ text: 'x' }] },
    contextFor(mock),
  );
  assert.match((out.data as { note: string }).note, /no API to edit or list drafts/);
  mock.assertDone();
  await mock.close();
});

test('a non-XError rejection propagates unchanged through both article catches', async () => {
  const boom = new Error('boom');
  const ctx: ToolContext = { ports: makePorts(), http: { send: () => Promise.reject(boom) } };
  await assert.rejects(
    () => xArticleDraftCreate.handler({ title: 'T', blocks: [{ text: 'x' }] }, ctx),
    (err: unknown) => err === boom,
  );
  await assert.rejects(
    () => xArticlePublish.handler({ article_id: '1' }, ctx),
    (err: unknown) => err === boom,
  );
});

// --- Coverage-audit gaps (2026-12-22): ART-3, ART-5 ---------------------------

test('ART-3: the unknown-draft error names the id and says drafts cannot be listed through the API', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/articles/1991000000000000042/publish', method: 'POST' })
    .reply(404, { title: 'Not Found Error', detail: 'Could not find article.' });
  await assert.rejects(
    () => xArticlePublish.handler({ article_id: '1991000000000000042' }, contextFor(mock)),
    xErrorOf('not-found', /1991000000000000042.*drafts cannot be listed through the API\./s),
  );
  mock.assertDone();
  await mock.close();
});

test('ART-5: plain-text article writes settle at one w:post ($0.015) through the real budget gate', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/articles/draft', method: 'POST' })
    .reply(201, loadFixture<object>('posts/article-draft.json'));
  mock.pool
    .intercept({ path: '/2/articles/1991000000000000001/publish', method: 'POST' })
    .reply(200, loadFixture<object>('posts/article-publish.json'));

  const budget = createSessionBudget();
  const reg = createRegistry([xArticleDraftCreate, xArticlePublish], {
    policy: {
      preset: 'publish',
      hideDenied: false,
      isAllowed: () => true,
      denyError: () => apiError('unused'),
    },
    budget: createBudgetGate(budget),
    rateLimit: { preflight: () => {} },
  });
  const ctx = contextFor(mock);
  const draft = await reg.call(
    'x_article_draft_create',
    { title: 'Plain title', blocks: [{ text: 'No links in this body.' }] },
    ctx,
  );
  assert.equal(draft.meta.cost_usd, 0.015);
  const published = await reg.call('x_article_publish', { article_id: '1991000000000000001' }, ctx);
  assert.equal(published.meta.cost_usd, 0.015);
  assert.equal(budget.total(), 0.03);

  mock.assertDone();
  await mock.close();
});
