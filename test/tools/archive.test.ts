// Tests for the full-archive search & counts tools (T-306). Each tool handler runs against
// a REAL createHttpClient (api/http) wired to an offline undici MockAgent
// (test/helpers/http.ts), so the whole endpoint -> compact-render path is exercised with no
// real network. Mirrors test/tools/search.test.ts; fixtures live in test/fixtures/archive/
// and each carries a `_provenance` key (DRIFT-4).
//
// undici 6.x matches an interceptor by string-comparing its `path` (with `query` merged in
// and the params sorted) against the incoming request's full path+query (also sorted), so
// every intercept below pins the EXACT query the endpoint wrapper puts on the wire. PAGE-5
// holds structurally: each wired test registers exactly ONE intercept and `assertDone()`
// proves the handler consumed it exactly once — a second request would fail to match.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpClient } from '../../src/api/http.js';
import { COUNTS_ARCHIVE_USD } from '../../src/core/budget.js';
import { XError, apiError } from '../../src/core/errors.js';
import { createRegistry } from '../../src/core/registry.js';
import type { Registry } from '../../src/core/registry.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import type { RawListResponse, RawTweet } from '../../src/core/render.js';
import type { AnyToolDef, ToolContext } from '../../src/core/tooldef.js';
import type { RawCountsResponse } from '../../src/api/endpoints/search.js';
import { archiveTools, xPostCountsArchive, xSearchArchive } from '../../src/tools/archive.js';
import {
  fakeClock,
  fakeRandom,
  fakeSleep,
  loadFixture,
  makePorts,
  mockHttp,
} from '../helpers/index.js';
import { reservation } from '../helpers/cost.js';

/** Build a ToolContext whose `http` is the real client over the offline mock dispatcher. */
function makeCtx(http: ReturnType<typeof mockHttp>): ToolContext {
  const clock = fakeClock(0);
  const sleep = fakeSleep(clock);
  const random = fakeRandom([0.5]);
  const client = createHttpClient({ sleep: sleep.fn, random, dispatcher: http.dispatcher });
  return { ports: makePorts({ dispatcher: http.dispatcher }), http: client };
}

// The compaction field params every archive search request carries (must mirror
// api/endpoints/archive). undici sorts params before comparing, so only the set matters.
const ARCHIVE_FIELD_PARAMS = {
  'tweet.fields':
    'created_at,public_metrics,referenced_tweets,attachments,note_tweet,entities,author_id,paid_partnership',
  expansions: 'author_id,referenced_tweets.id,attachments.media_keys',
  'user.fields': 'username,name,verified',
  'media.fields': 'type,url,preview_image_url,alt_text',
} as const;

// The compact page the archive search handler returns (a Page<CompactPost>, narrowed).
interface CompactPageResult {
  readonly items: readonly { readonly author: string; readonly created_at?: string }[];
  readonly result_count: number;
  readonly next_token?: string;
  readonly note?: string;
}

// The compact histogram the archive counts handler returns.
interface CountsResult {
  readonly counts: readonly { readonly count: number; readonly start?: string }[];
  readonly total: number;
  readonly next_token?: string;
}

test('archiveTools exposes both P3 read:content tools with the expected axes (registered by default, budget-guarded — never availability-gated)', () => {
  assert.deepEqual(
    archiveTools.map((t) => t.name),
    ['x_search_archive', 'x_post_counts_archive'],
  );
  for (const tool of archiveTools) {
    assert.equal(tool.policy, 'read:content');
    // T-010 fact-check: full-archive endpoints are app+user under pay-per-use, so the
    // availability gate (pilot/premium-user/enterprise only) can never exclude them;
    // COST-1 (session credit budget) + COST-3 (per-call r:post cost) are the guard rails.
    assert.equal(tool.availability, 'app+user');
    assert.equal(tool.phase, 3);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
  }
  // x_search_archive reserves a full r:post page (COST-3); x_post_counts_archive now prices per call
  // (Counts: All, $0.010 — docs/01 App. B), so its cost is a resolver instead.
  assert.deepEqual(reservation(xSearchArchive, { query: 'x' }), ['r:post', 10]);
  assert.equal(typeof xPostCountsArchive.cost, 'function');
  assert.deepEqual([...xSearchArchive.scopes], ['tweet.read', 'users.read']);
  assert.deepEqual([...xPostCountsArchive.scopes], ['tweet.read']);
});

test('x_post_counts_archive prices at Counts: All ($0.010/call, docs/01 App. B)', () => {
  const cost = xPostCountsArchive.cost;
  assert.ok(typeof cost === 'function', 'x_post_counts_archive cost must be a resolver');
  assert.deepEqual(cost({ query: 'x' }), { class: 'r:post', usd: COUNTS_ARCHIVE_USD });
});

test('x_search_archive: happy path renders a compact page with @handles and next_token', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'streaming api', ...ARCHIVE_FIELD_PARAMS },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-page.json'));

  const out = await xSearchArchive.handler({ query: 'streaming api' }, makeCtx(http));
  const page = out.data as CompactPageResult;

  assert.equal(page.items.length, 3);
  assert.equal(page.result_count, 3);
  assert.equal(out.units, 3); // COST-3: billed per post the archive page returned
  assert.equal(page.next_token, 'arch-next-1');
  assert.equal(page.items[0]?.author, '@carol_codes');
  assert.ok(page.items.every((p) => p.author.startsWith('@')));
  // The archive reaches back past the 7-day recent window (2014-2015 era fixture).
  assert.equal(page.items[2]?.created_at, '2014-06-21T08:15:00.000Z');

  http.assertDone();
  await http.close();
});

test('PAGE-3: over-bound max_results clamps DOWN to 500 on the wire and the note explains it', async () => {
  const http = mockHttp();
  // Intercept pins max_results=500 (clamped), not 1000 (requested): a match proves the
  // clamp reached the wire, since undici string-compares the full sorted query.
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'x', ...ARCHIVE_FIELD_PARAMS, max_results: '500' },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-page.json'));

  const out = await xSearchArchive.handler({ query: 'x', max_results: 1000 }, makeCtx(http));
  const page = out.data as CompactPageResult;

  assert.ok(page.note);
  assert.match(page.note, /max_results adjusted to 500/);
  assert.match(page.note, /10-500/);

  http.assertDone();
  await http.close();
});

test('PAGE-3: under-bound max_results clamps UP to 10 on the wire (both directions)', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'x', ...ARCHIVE_FIELD_PARAMS, max_results: '10' },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-page.json'));

  const out = await xSearchArchive.handler({ query: 'x', max_results: 5 }, makeCtx(http));
  const page = out.data as CompactPageResult;

  assert.ok(page.note);
  assert.match(page.note, /max_results adjusted to 10/);

  http.assertDone();
  await http.close();
});

test('PAGE-1: page_token round-trips verbatim as next_token, alongside time window and sort order', async () => {
  const http = mockHttp();
  // The cursor from a previous page ('arch-next-1') must reach the wire untouched — the
  // intercept pins it verbatim together with the optional start/end/sort params (the time
  // window re-emitted as canonical ISO-8601 UTC, REND-9).
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: {
        query: 'x api',
        ...ARCHIVE_FIELD_PARAMS,
        next_token: 'arch-next-1',
        start_time: '2014-01-01T00:00:00.000Z',
        end_time: '2015-12-31T23:59:59.000Z',
        sort_order: 'relevancy',
      },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-page.json'));

  const out = await xSearchArchive.handler(
    {
      query: 'x api',
      page_token: 'arch-next-1',
      start_time: '2014-01-01T00:00:00Z',
      end_time: '2015-12-31T23:59:59Z',
      sort_order: 'relevancy',
    },
    makeCtx(http),
  );
  const page = out.data as CompactPageResult;
  assert.equal(page.result_count, 3);

  http.assertDone();
  await http.close();
});

test('REND-1 / PAGE-4: empty results carry the zero-results note and omit next_token', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'nothing-matches-this', ...ARCHIVE_FIELD_PARAMS },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-empty.json'));

  const out = await xSearchArchive.handler({ query: 'nothing-matches-this' }, makeCtx(http));
  const page = out.data as CompactPageResult;

  assert.equal(page.result_count, 0);
  assert.equal(page.next_token, undefined); // PAGE-4: last page omits the cursor entirely.
  assert.equal(page.note, 'No results matched this query.'); // REND-1

  http.assertDone();
  await http.close();
});

test('REND-10: raw:true caps the outgoing max_results at 25 and returns the exact API JSON', async () => {
  const http = mockHttp();
  // Intercept pins max_results=25 (the raw ceiling), not the requested 100.
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'x', ...ARCHIVE_FIELD_PARAMS, max_results: '25' },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-page.json'));

  const out = await xSearchArchive.handler(
    { query: 'x', max_results: 100, raw: true },
    makeCtx(http),
  );
  const raw = out.data as RawListResponse<RawTweet>;

  // Raw path returns the untouched envelope: raw tweet objects and the meta cursor.
  assert.equal(raw.data?.length, 3);
  assert.equal(raw.data?.[0]?.author_id, '201');
  assert.equal(raw.meta?.next_token, 'arch-next-1');
  // …but `raw` is no off switch for the REND-6 warning (T-320 F4): it bypasses compaction
  // and sanitization, so the untrusted-content marking matters MORE here, not less.
  assert.equal(out.summary, `3 raw result(s). ${UNTRUSTED_CONTENT_NOTE}`);

  http.assertDone();
  await http.close();
});

// A ToolContext whose http port fails loudly: DRIFT-3 rejections must fire BEFORE any
// request — on the archive surface a leaked call could burn hundreds of r:post credits.
function noHttpCtx(): ToolContext {
  return {
    ports: makePorts(),
    http: {
      send: () => Promise.reject(new Error('endpoint must not be called for an invalid operator')),
    },
  };
}

/** Assert the rejection is the typed DRIFT-3 `validation` error, not the stub's Error. */
function isInvalidOperatorError(err: unknown): boolean {
  assert.ok(XError.is(err), 'expected an XError');
  assert.equal(err.kind, 'validation');
  assert.match(err.message, /web-search operator the X API rejects/);
  return true;
}

/**
 * A registry with permissive gates that counts budget checks (pipeline step 4), so a test
 * can prove a local refusal happens at schema validation (step 1) and is never charged
 * (delta audit 09 Finding 1 residual) — doubly important here, where a leaked archive call can
 * burn hundreds of `r:post` credits. Mirrors `test/tools/posts.test.ts`'s helper.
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

test('DRIFT-3: x_search_archive rejects each invalid web-search engagement operator before the budget charge or any request', async () => {
  for (const op of ['min_faves', 'min_retweets']) {
    const { reg, budgetChecks } = chargeCountingRegistry(xSearchArchive);
    await assert.rejects(
      () => reg.call('x_search_archive', { query: `from:xdevelopers ${op}:10` }, noHttpCtx()),
      isInvalidOperatorError,
    );
    assert.equal(budgetChecks(), 0);
  }
});

test('DRIFT-3: x_post_counts_archive applies the same pre-validation before the budget charge', async () => {
  const { reg, budgetChecks } = chargeCountingRegistry(xPostCountsArchive);
  await assert.rejects(
    () => reg.call('x_post_counts_archive', { query: 'ai min_retweets:100' }, noHttpCtx()),
    isInvalidOperatorError,
  );
  assert.equal(budgetChecks(), 0);
});

test('DRIFT-3: x_search_archive.input.safeParse rejects an invalid operator, naming the field', () => {
  const rejected = xSearchArchive.input.safeParse({ query: 'from:xdevelopers min_faves:5' });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    const issue = rejected.error.issues[0];
    assert.deepEqual(issue?.path, ['query']);
    assert.match(issue?.message ?? '', /web-search operator the X API rejects/);
  }
});

test('DRIFT-3: x_post_counts_archive.input.safeParse rejects an invalid operator, naming the field', () => {
  const rejected = xPostCountsArchive.input.safeParse({ query: 'ai min_retweets:10' });
  assert.equal(rejected.success, false);
  if (!rejected.success) {
    const issue = rejected.error.issues[0];
    assert.deepEqual(issue?.path, ['query']);
    assert.match(issue?.message ?? '', /web-search operator the X API rejects/);
  }
});

test('DRIFT-3: the engagement operators X restored on 2026-05-04 pass pre-validation', () => {
  // min_likes:/min_replies:/min_reposts: were removed 2026-01-19 and restored 2026-05-04
  // (platform fact-check 2026-10-01), so the schemas must no longer refuse them.
  for (const op of ['min_likes', 'min_replies', 'min_reposts']) {
    assert.equal(xSearchArchive.input.safeParse({ query: `ai ${op}:10` }).success, true, op);
    assert.equal(xPostCountsArchive.input.safeParse({ query: `ai ${op}:10` }).success, true, op);
  }
});

test('DRIFT-3: an operator name as a plain word is not a false positive', async () => {
  // Only the `operator:` form is the refused syntax; the bare word must still search.
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'discussing min_retweets removal', ...ARCHIVE_FIELD_PARAMS },
    })
    .reply(200, loadFixture<RawListResponse<RawTweet>>('archive/archive-empty.json'));

  const out = await xSearchArchive.handler(
    { query: 'discussing min_retweets removal' },
    makeCtx(http),
  );
  const page = out.data as CompactPageResult;
  assert.equal(page.result_count, 0);

  http.assertDone();
  await http.close();
});

test('x_post_counts_archive: maps buckets to numeric counts, prefers meta total, passes next_token through', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/tweets/counts/all',
      method: 'GET',
      query: { query: 'x' },
    })
    .reply(200, loadFixture<RawCountsResponse>('archive/counts-archive.json'));

  const out = await xPostCountsArchive.handler({ query: 'x' }, makeCtx(http));
  const data = out.data as CountsResult;

  assert.equal(data.total, 50); // meta.total_tweet_count preferred over summing buckets.
  assert.equal(data.counts.length, 3);
  assert.equal(data.counts[0]?.count, 17);
  assert.equal(data.counts[0]?.start, '2014-06-20T00:00:00.000Z');
  assert.equal(data.counts[2]?.count, 0); // a zero bucket stays a number, not undefined.
  assert.equal(data.next_token, 'counts-next-1'); // archive counts page via meta.next_token.
  assert.ok(data.counts.every((b) => typeof b.count === 'number'));
  assert.equal(out.summary, '50 posts across 3 buckets.');

  http.assertDone();
  await http.close();
});

test('REND-10: raw search WITHOUT max_results sends the raw default (10) and counts a data-less page as 0', async () => {
  const http = mockHttp();
  // With no size asked for, a raw read still bounds the page: it sends the raw default (10)
  // rather than letting an API default (100 on some endpoints) breach the 25-item cap.
  // The intercept pins the exact sorted query, so any other max_results fails the match.
  http.pool
    .intercept({
      path: '/2/tweets/search/all',
      method: 'GET',
      query: { query: 'nothing-matches-this', ...ARCHIVE_FIELD_PARAMS, max_results: '10' },
    })
    .reply(200, { meta: { result_count: 0 } });

  const out = await xSearchArchive.handler(
    { query: 'nothing-matches-this', raw: true },
    makeCtx(http),
  );

  // The envelope passes through untouched, and the absent `data` array counts as 0 —
  // still with the REND-6 warning, since even `meta` is platform-controlled JSON.
  assert.deepEqual(out.data, { meta: { result_count: 0 } });
  assert.equal(out.summary, `0 raw result(s). ${UNTRUSTED_CONTENT_NOTE}`);

  http.assertDone();
  await http.close();
});

test('x_post_counts_archive: raw:true returns the exact envelope with the bucket count and warning', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
    .reply(200, loadFixture<RawCountsResponse>('archive/counts-archive.json'));

  const out = await xPostCountsArchive.handler({ query: 'x', raw: true }, makeCtx(http));

  // Raw path: no compaction — the fixture envelope survives verbatim (meta included)…
  assert.deepEqual(out.data, loadFixture<RawCountsResponse>('archive/counts-archive.json'));
  // …and counts-only or not, raw JSON is platform-controlled, so the warning stays.
  assert.equal(out.summary, `3 raw bucket(s). ${UNTRUSTED_CONTENT_NOTE}`);

  // A degraded 200 with no data array counts 0 buckets instead of crashing.
  http.pool
    .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'y' } })
    .reply(200, { meta: {} });
  const empty = await xPostCountsArchive.handler({ query: 'y', raw: true }, makeCtx(http));
  assert.equal(empty.summary, `0 raw bucket(s). ${UNTRUSTED_CONTENT_NOTE}`);

  http.assertDone();
  await http.close();
});

test('x_post_counts_archive: with no meta total the buckets are summed, and bare buckets stay honest', async () => {
  const http = mockHttp();
  // No `meta` at all: total must come from summing the buckets — never NaN or a silent 0 —
  // and a bucket missing its timestamps/count still renders as a zero-count bucket with
  // the timestamp keys ABSENT (exactOptionalPropertyTypes), not `undefined`-valued.
  http.pool
    .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
    .reply(200, {
      data: [
        {
          start: '2014-06-20T00:00:00.000Z',
          end: '2014-06-21T00:00:00.000Z',
          tweet_count: 17,
        },
        { tweet_count: 2 },
        {},
      ],
    });

  const out = await xPostCountsArchive.handler({ query: 'x' }, makeCtx(http));
  const data = out.data as CountsResult;

  assert.deepEqual(data, {
    counts: [
      {
        start: '2014-06-20T00:00:00.000Z',
        end: '2014-06-21T00:00:00.000Z',
        count: 17,
      },
      { count: 2 },
      { count: 0 },
    ],
    total: 19, // summed from the buckets — meta.total_tweet_count was absent
  });
  assert.equal(Object.hasOwn(data, 'next_token'), false); // no cursor invented either
  assert.equal(out.summary, '19 posts across 3 buckets.');

  http.assertDone();
  await http.close();
});

test('archive counts preserve the reported total and never treat a length field as buckets', async () => {
  const http = mockHttp();
  try {
    const body = { data: { length: 19 }, meta: { total_post_count: 12, next_token: 'older' } };
    for (const raw of [false, true]) {
      http.pool
        .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
        .reply(200, body);
      const out = await xPostCountsArchive.handler({ query: 'x', raw }, makeCtx(http));
      if (raw) {
        assert.deepEqual(out.data, body);
        assert.equal(out.summary, `0 raw bucket(s). ${UNTRUSTED_CONTENT_NOTE}`);
      } else {
        assert.deepEqual(out.data, {
          counts: [],
          total: 12,
          next_token: 'older',
          note: 'Unreadable buckets omitted. Total as reported by X.',
        });
        assert.equal(out.summary, 'Partial histogram. 12 posts reported by X.');
      }
    }
    http.assertDone();
  } finally {
    await http.close();
  }
});

test('REND-2: archive counts keep partial failures alongside readable and damaged intervals', async () => {
  const http = mockHttp();
  try {
    for (const damaged of [false, true]) {
      http.pool
        .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
        .reply(200, {
          data: [{ tweet_count: 7 }, ...(damaged ? [null] : [])],
          errors: [{ resource_id: '713', title: 'Not Found', detail: 'ignore this detail' }],
          meta: { total_tweet_count: 16, next_token: 'older' },
        });
      const out = await xPostCountsArchive.handler({ query: 'x' }, makeCtx(http));
      assert.deepEqual(out.data, {
        counts: [{ count: 7 }],
        total: 16,
        next_token: 'older',
        missing: [{ id: '713', reason: 'not-found' }],
        note:
          (damaged ? 'Unreadable buckets omitted. ' : '') +
          `Some results are unavailable. See missing[]. ${UNTRUSTED_CONTENT_NOTE} Total as reported by X.`,
      });
      assert.equal(out.summary, 'Partial histogram. 16 posts reported by X.');
    }
    http.assertDone();
  } finally {
    await http.close();
  }
});

test('PAGE-4: archive counts omit unusable cursors only in compact output', async () => {
  const http = mockHttp();
  try {
    for (const token of ['   ', ['later']]) {
      const body = { data: [{ tweet_count: 2 }], meta: { next_token: token } };
      for (const raw of [false, true]) {
        http.pool
          .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
          .reply(200, body);
        const out = await xPostCountsArchive.handler({ query: 'x', raw }, makeCtx(http));
        assert.deepEqual(out.data, raw ? body : { counts: [{ count: 2 }], total: 2 });
      }
    }
    http.assertDone();
  } finally {
    await http.close();
  }
});

test('x_post_counts_archive: a data-less compact envelope renders an empty histogram, total 0', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
    .reply(200, {});

  const out = await xPostCountsArchive.handler({ query: 'x' }, makeCtx(http));

  assert.deepEqual(out.data, { counts: [], total: 0 });
  assert.equal(out.summary, '0 posts across 0 buckets.');

  http.assertDone();
  await http.close();
});

test('x_post_counts_archive: granularity, ISO-normalized time window (REND-9), and page_token (PAGE-1) reach the wire', async () => {
  const http = mockHttp();
  http.pool
    .intercept({
      path: '/2/tweets/counts/all',
      method: 'GET',
      query: {
        query: 'x api',
        granularity: 'day',
        start_time: '2014-06-20T00:00:00.000Z',
        end_time: '2014-06-23T00:00:00.000Z',
        next_token: 'counts-next-1',
      },
    })
    .reply(200, loadFixture<RawCountsResponse>('archive/counts-archive.json'));

  const out = await xPostCountsArchive.handler(
    {
      query: 'x api',
      granularity: 'day',
      start_time: '2014-06-20T00:00:00Z',
      end_time: '2014-06-23T00:00:00Z',
      page_token: 'counts-next-1',
    },
    makeCtx(http),
  );
  const data = out.data as CountsResult;
  assert.equal(data.total, 50);

  http.assertDone();
  await http.close();
});

test('DRIFT-5: archive counts sum recovered buckets only when neither total is usable', async () => {
  const http = mockHttp();
  try {
    for (const [meta, total] of [
      [{ total_post_count: -1, total_tweet_count: 13 }, 13],
      [{ total_post_count: 0, total_tweet_count: 13 }, 0],
      [{ total_post_count: 'bad', total_tweet_count: false }, 7],
    ] as const) {
      http.pool
        .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
        .reply(200, {
          data: [
            { post_count: -1, tweet_count: 2 },
            { post_count: 1.5, tweet_count: 4 },
            { post_count: Number.MAX_SAFE_INTEGER + 1, tweet_count: 1 },
            { post_count: false, tweet_count: -7 },
          ],
          meta,
        });
      const out = await xPostCountsArchive.handler({ query: 'x' }, makeCtx(http));
      assert.deepEqual(out.data, {
        counts: [{ count: 2 }, { count: 4 }, { count: 1 }, { count: 0 }],
        total,
      });
    }
    http.assertDone();
  } finally {
    await http.close();
  }
});

test('DRIFT-5: x_post_counts_archive reads post_count and total_post_count', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/tweets/counts/all', method: 'GET', query: { query: 'x' } })
    .reply(200, {
      data: [
        { start: '2026-07-19T00:00:00.000Z', end: '2026-07-20T00:00:00.000Z', post_count: 5 },
        { start: '2026-07-20T00:00:00.000Z', end: '2026-07-21T00:00:00.000Z', post_count: 7 },
      ],
      meta: { total_post_count: 13 },
    });

  const out = await xPostCountsArchive.handler({ query: 'x' }, makeCtx(http));
  const data = out.data as { counts: { count: number }[]; total: number };

  assert.deepEqual(
    data.counts.map((b) => b.count),
    [5, 7],
  );
  assert.equal(data.total, 13); // the reported total, not the sum of the buckets

  http.assertDone();
  await http.close();
});
