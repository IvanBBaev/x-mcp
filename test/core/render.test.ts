// Unit tests for the compactors (T-117, core/render). Test ids follow docs/07 §11 (the
// authoritative REND-* numbering). Raw JSON samples are inlined; invisible characters are
// built with String.fromCharCode so this source stays pure ASCII.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  billableUnits,
  renderPost,
  renderUser,
  renderDm,
  renderList,
  renderPosts,
  renderUsers,
  renderPostPage,
  renderUserPage,
  renderDmPage,
  renderListPage,
  capRawMaxResults,
  rawMaxResults,
  toIso,
  RAW_DEFAULT_MAX_RESULTS,
  RAW_MAX_RESULTS,
  UNTRUSTED_CONTENT_NOTE,
} from '../../src/core/render.js';
import type { RawListResponse, RawTweet } from '../../src/core/render.js';
import { ALL_MISSING_NOTE, ZERO_RESULTS_NOTE } from '../../src/core/render-shapes.js';

import { loadFixture } from '../helpers/index.js';

test('REND-1: empty result set renders result_count 0 with the zero-results note', () => {
  const page = renderPostPage({ meta: { result_count: 0 } });
  assert.deepEqual(page, { items: [], result_count: 0, note: ZERO_RESULTS_NOTE });
});

test('REND-2: partial failures surface as missing[] with a controlled reason', () => {
  const out = renderPosts({
    data: [{ id: '1', text: 'ok', author_id: 'u1' }],
    includes: { users: [{ id: 'u1', username: 'alice' }] },
    errors: [
      {
        title: 'Not Found Error',
        type: 'https://api.twitter.com/2/problems/resource-not-found',
        resource_id: '2',
        detail: 'Could not find tweet with id: [2].',
      },
      { title: 'Forbidden', resource_id: '3' },
    ],
  });
  assert.equal(out.items.length, 1);
  assert.deepEqual(out.missing, [
    { id: '2', reason: 'not-found' },
    { id: '3', reason: 'protected' },
  ]);
});

test('REND-2: malformed failures keep their usable neighbors, cursor and safe reasons', () => {
  const page = renderPostPage({
    data: [{ id: '1', text: 'ok' }],
    errors: [
      null,
      { resource_id: 2, value: '2', title: 'Forbidden', detail: { toString: 1 } },
      ['deleted'],
      { resource_id: '', value: {}, parameter: '3', type: 'not-found', title: ['suspended'] },
      { resource_id: '4', title: 'Forbidden', detail: 'Suspended: DETAIL_SENTINEL' },
      false,
    ],
    meta: { next_token: 'more' },
  } as never);
  assert.equal(page.result_count, 1);
  assert.equal(page.items[0]?.id, '1');
  assert.equal(page.next_token, 'more');
  assert.equal(page.note, UNTRUSTED_CONTENT_NOTE);
  assert.deepEqual(page.missing, [
    { id: '2', reason: 'protected' },
    { id: '3', reason: 'not-found' },
    { id: '4', reason: 'suspended' },
  ]);
  assert.equal(JSON.stringify(page).includes('DETAIL_SENTINEL'), false);
});

test('REND-2: an unreadable error list keeps an empty page distinct from zero results', () => {
  const page = renderUserPage({ errors: [null, 7, ['suspended']] } as never);
  assert.deepEqual(page, {
    items: [],
    result_count: 0,
    note: ALL_MISSING_NOTE,
    missing: [{ id: '', reason: 'unavailable' }],
  });
  for (const errors of [null, 'deleted', { length: 1 }]) {
    const batch = renderPosts({ data: [{ id: '1' }], errors } as never);
    assert.equal(batch.items.length, 1);
    assert.equal(batch.missing, undefined);
  }
});

test('REND-2: suspended and deleted resources map to their own controlled reasons', () => {
  const out = renderPosts({
    data: [],
    errors: [
      { title: 'User has been suspended', resource_id: '4' },
      { title: 'Tweet deleted by author', resource_id: '5' },
    ],
  });
  assert.deepEqual(out.missing, [
    { id: '4', reason: 'suspended' },
    { id: '5', reason: 'deleted' },
  ]);
});

test('REND-7: third-party error detail text never leaks into the mapped result', () => {
  const out = renderPosts({
    data: [],
    errors: [{ title: 'Not Found Error', resource_id: '2', detail: 'secret content: hunter2' }],
  });
  assert.equal(JSON.stringify(out).includes('hunter2'), false);
  assert.equal(JSON.stringify(out).includes('secret content'), false);
});

// --- REND-2 on paginated reads: errors[] is never dropped from a Page<T> ----------------

/** A 200 page body that carries ONLY `errors[]` — e.g. a timeline of a protected account. */
const ERRORS_ONLY = {
  errors: [
    {
      title: 'Authorization Error',
      type: 'https://api.twitter.com/2/problems/not-authorized-for-resource',
      resource_id: '42',
      detail: 'Sorry, you are not authorized to see the user with id: [42]. PAGE_SENTINEL',
    },
  ],
} as const;

test('REND-2: an errors-only page surfaces missing[] and is not reported as zero results', () => {
  const page = renderPostPage(ERRORS_ONLY);
  assert.deepEqual(page, {
    items: [],
    result_count: 0,
    note: ALL_MISSING_NOTE,
    missing: [{ id: '42', reason: 'protected' }],
  });
  // The REND-1 note would claim nothing matched; the page must say WHY nothing came back.
  assert.equal(page.note?.includes(ZERO_RESULTS_NOTE), false);
});

test('REND-2: every paged renderer carries missing[] from an errors-only page', () => {
  const pages = [
    renderPostPage(ERRORS_ONLY),
    renderUserPage(ERRORS_ONLY),
    renderDmPage(ERRORS_ONLY),
    renderListPage(ERRORS_ONLY),
  ];
  for (const page of pages) {
    assert.equal(page.result_count, 0);
    assert.equal(page.note, ALL_MISSING_NOTE);
    assert.deepEqual(page.missing, [{ id: '42', reason: 'protected' }]);
  }
});

test('COST-3/REND-2: non-array data is not a resource count or a list of rows', () => {
  for (const data of [null, 'unreadable', { length: 7 }, { length: '7' }]) {
    const res = { ...ERRORS_ONLY, data, meta: { next_token: 'n2' } } as never;
    assert.equal(billableUnits(res), 0);
    const missing = [{ id: '42', reason: 'protected' }];
    for (const render of [renderPostPage, renderUserPage, renderDmPage, renderListPage]) {
      assert.deepEqual(render(res), {
        items: [],
        result_count: 0,
        next_token: 'n2',
        note: ALL_MISSING_NOTE,
        missing,
      });
    }
    assert.deepEqual(renderPosts(res), { items: [], missing });
    assert.deepEqual(renderUsers(res), { items: [], missing });
  }
  // Every slot of a real array still counts, even when the record is unusable.
  assert.equal(billableUnits({ data: [null, { length: 7 }] }), 2);
});

test('REND-2: extra notes and next_token survive on an errors-only page', () => {
  const page = renderDmPage({ ...ERRORS_ONLY, meta: { result_count: 0, next_token: 'n2' } }, [
    'DMs are private correspondence.',
  ]);
  assert.equal(page.next_token, 'n2');
  assert.equal(page.note, `${ALL_MISSING_NOTE} DMs are private correspondence.`);
  assert.equal(page.missing?.length, 1);
});

test('REND-2: a page with both data and errors keeps the items and adds missing[]', () => {
  const page = renderPostPage(
    loadFixture<{ body: RawListResponse<RawTweet> }>('errors/200-partial-missing.json').body,
  );
  assert.equal(page.result_count, 1);
  assert.equal(page.items[0]?.id, '1460323737035677698');
  // Non-empty page: the REND-6 untrusted note, not the zero-results/all-missing note.
  assert.equal(page.note, UNTRUSTED_CONTENT_NOTE);
  assert.deepEqual(
    page.missing?.map((m) => m.id),
    ['20', '111111', '999999'],
  );
});

test('REND-7: platform detail prose on a paged errors[] never reaches the rendered page', () => {
  const fromFixture = renderPostPage(
    loadFixture<{ body: RawListResponse<RawTweet> }>('errors/200-partial-missing.json').body,
  );
  const fromInline = renderUserPage(ERRORS_ONLY);
  for (const page of [fromFixture, fromInline]) {
    const json = JSON.stringify(page);
    assert.equal(json.includes('SENTINEL'), false);
    assert.equal(json.includes('Could not find'), false);
    assert.equal(json.includes('not authorized to see'), false);
  }
});

test('REND-1: an empty errors[] array is not a partial failure', () => {
  const page = renderPostPage({ errors: [], meta: { result_count: 0 } });
  assert.deepEqual(page, { items: [], result_count: 0, note: ZERO_RESULTS_NOTE });
  assert.equal(Object.hasOwn(page, 'missing'), false);
});

test('REND-3: long-form posts expose the full body via note_tweet and set truncated', () => {
  const post = renderPost(
    {
      id: '10',
      author_id: 'u1',
      text: 'short display text...',
      note_tweet: { text: 'the complete long body that exceeds the classic limit' },
    },
    { users: [{ id: 'u1', username: 'bob' }] },
  );
  assert.equal(post.note_tweet, 'the complete long body that exceeds the classic limit');
  assert.equal(post.truncated, true);
  assert.equal(post.text, 'short display text...');
});

test('REND-3: reposts join the referenced full text; unrecoverable sets truncated only', () => {
  const recovered = renderPost(
    {
      id: '20',
      author_id: 'u1',
      text: 'RT @orig: clipped...',
      referenced_tweets: [{ type: 'retweeted', id: '99' }],
    },
    {
      users: [{ id: 'u1', username: 'bob' }],
      tweets: [{ id: '99', author_id: 'u2', text: 'full original text' }],
    },
  );
  assert.equal(recovered.note_tweet, 'full original text');
  assert.equal(recovered.truncated, true);

  const unrecoverable = renderPost({
    id: '21',
    author_id: 'u1',
    text: 'RT @orig: clipped...',
    referenced_tweets: [{ type: 'retweeted', id: 'gone' }],
  });
  assert.equal(unrecoverable.truncated, true);
  assert.equal(unrecoverable.note_tweet, undefined);
});

test('REND-3: a repost of a LONG-FORM post prefers the referenced note_tweet body', () => {
  // When the retweeted original is itself long-form, its expanded `text` is still clipped —
  // the full body lives in the referenced tweet's own note_tweet.
  const post = renderPost(
    {
      id: '22',
      author_id: 'u1',
      text: 'RT @orig: clipped...',
      referenced_tweets: [{ type: 'retweeted', id: '88' }],
    },
    {
      users: [{ id: 'u1', username: 'bob' }],
      tweets: [
        {
          id: '88',
          author_id: 'u2',
          text: 'clipped original...',
          note_tweet: { text: 'the complete long-form original body' },
        },
      ],
    },
  );
  assert.equal(post.note_tweet, 'the complete long-form original body');
  assert.equal(post.truncated, true);
});

test('REND-4: every rendered post carries the canonical status permalink', () => {
  const post = renderPost(
    { id: '12345', author_id: 'u1' },
    { users: [{ id: 'u1', username: 'a' }] },
  );
  assert.equal(post.url, 'https://x.com/i/status/12345');
});

test('REND-5: missing author expansion degrades to the numeric id, never crashes', () => {
  const post = renderPost({ id: '1', author_id: '9876', text: 'hi' }); // no includes at all
  assert.equal(post.author, '9876');
  assert.equal(post.text, 'hi');
  assert.equal(post.url, 'https://x.com/i/status/1');
});

test('REND-5: broken expansions keep the post and each usable field', () => {
  const page = renderPostPage({
    data: [
      {
        id: '1',
        author_id: '41',
        text: 'preview',
        attachments: { media_keys: [null, 'img'] },
        referenced_tweets: [
          null,
          { type: 'retweeted', id: {} },
          { type: 'retweeted', id: '2' },
          { type: 'quoted', id: 2 },
          { type: 'quoted', id: '3' },
        ],
      },
      { id: '3', author_id: '42', text: 'next' },
    ],
    includes: {
      users: [null, { id: '41', username: {} }, { id: '42', username: 'other' }],
      posts: { length: 1 },
      tweets: [false, { id: '2', note_tweet: { text: [] }, text: 'expanded' }],
      media: [
        null,
        {
          media_key: 'img',
          type: 'photo',
          url: {},
          preview_image_url: 'https://example.invalid/photo',
          alt_text: 7,
        },
      ],
    },
    meta: { next_token: 'more' },
  } as never);
  assert.equal(page.result_count, 2);
  assert.equal(page.note, UNTRUSTED_CONTENT_NOTE);
  assert.equal(page.next_token, 'more');
  assert.equal(page.items[0]?.author, '41');
  assert.deepEqual(page.items[0]?.quoted, { id: '3' });
  assert.equal(page.items[0]?.note_tweet, 'expanded');
  assert.deepEqual(page.items[0]?.media, [{ type: 'photo', url: 'https://example.invalid/photo' }]);
  assert.equal(page.items[1]?.author, '@other');
});

test('REND-5: an empty renamed expansion wins and unusable buckets do not throw', () => {
  const post = renderPost(
    {
      id: '1',
      text: 'preview',
      attachments: { media_keys: {} },
      referenced_posts: [{ type: 'retweeted', id: '2' }],
    } as never,
    {
      users: 'unknown',
      posts: [],
      tweets: [{ id: '2', text: 'obsolete' }],
      media: { length: 1 },
    } as never,
  );
  assert.equal(post.truncated, true);
  assert.equal(post.note_tweet, undefined);
  assert.equal(post.media, undefined);
});

test('REND-5: a reply whose parent is absent from includes keeps the id and omits the author', () => {
  // The parent is neither in `includes.tweets` nor resolvable to a user: the reference must
  // still carry the id (the caller can fetch it), with no author rather than a crash or a
  // fabricated handle. The post's own author id is also absent here — the compactor must
  // degrade to an empty handle, not throw.
  const post = renderPost(
    {
      id: '31',
      text: 'a reply',
      referenced_tweets: [{ type: 'replied_to', id: '77' }],
    },
    { users: [{ id: 'u1', username: 'bob' }] },
  );
  assert.deepEqual(post.reply_to, { id: '77' });
  assert.equal(post.author, '');
});

test('a quote-tweet reference is compacted onto `quoted`, resolving the quoted author’s handle', () => {
  const post = renderPost(
    {
      id: '31',
      text: 'quoting',
      referenced_tweets: [{ type: 'quoted', id: '88' }],
    },
    {
      tweets: [{ id: '88', text: 'original', author_id: 'u2' }],
      users: [{ id: 'u2', username: 'carol' }],
    },
  );
  assert.deepEqual(post.quoted, { id: '88', author: '@carol' });
});

test('REND-5: an unknown media type is dropped without dropping the whole post', () => {
  const post = renderPost(
    { id: '1', author_id: 'u1', attachments: { media_keys: ['k1', 'k2'] } },
    {
      users: [{ id: 'u1', username: 'a' }],
      media: [
        { media_key: 'k1', type: 'photo', url: 'https://pic.example/1.jpg' },
        { media_key: 'k2', type: 'some_new_type' },
      ],
    },
  );
  assert.equal(post.media?.length, 1);
  assert.equal(post.media?.[0]?.type, 'photo');
  assert.equal(post.media?.[0]?.url, 'https://pic.example/1.jpg');
});

test('REND-6: third-party text is sanitized in-shape and non-empty pages carry the untrusted note', () => {
  const zwsp = String.fromCharCode(0x200b);
  const page = renderPostPage({
    data: [{ id: '1', author_id: 'u1', text: `he${zwsp}llo` }],
    includes: { users: [{ id: 'u1', username: 'a' }] },
    meta: { next_token: 'NT' },
  });
  assert.equal(page.items[0]?.text, 'hello');
  assert.equal(page.result_count, 1);
  assert.equal(page.next_token, 'NT');
  assert.ok(page.note?.includes('third-party text'));
});

test('REND-9: timestamps normalise to ISO-8601 UTC', () => {
  const post = renderPost(
    { id: '1', author_id: 'u1', created_at: '2021-03-04T12:34:56.000Z' },
    { users: [{ id: 'u1', username: 'a' }] },
  );
  assert.equal(post.created_at, '2021-03-04T12:34:56.000Z');
  assert.equal(toIso(0), '1970-01-01T00:00:00.000Z');
  assert.equal(toIso('not-a-date'), undefined);
  assert.equal(toIso(undefined), undefined);
});

test('REND-9: malformed dates neither invent an instant nor discard the page', () => {
  const iso = '2026-07-19T00:00:00.000Z';
  const page = renderPostPage({
    data: [
      { id: '1', created_at: null },
      { id: '2', created_at: false },
      { id: '3', created_at: [iso] },
      { id: '4', created_at: { toString: 1 } },
      { id: '5', created_at: 0 },
      { id: '6', created_at: iso },
    ],
  } as never);
  assert.equal(page.result_count, 6);
  for (const post of page.items.slice(0, 4)) assert.equal(Object.hasOwn(post, 'created_at'), false);
  assert.equal(page.items[4]?.created_at, '1970-01-01T00:00:00.000Z');
  assert.equal(page.items[5]?.created_at, iso);
});

test('REND-10: raw:true max_results is capped at 25', () => {
  assert.equal(capRawMaxResults(100), 25);
  assert.equal(capRawMaxResults(25), 25);
  assert.equal(capRawMaxResults(10), 10);
  assert.equal(capRawMaxResults(0), 1);
  assert.equal(RAW_MAX_RESULTS, 25);
});

test('REND-10: a raw read with no requested size sends the raw default, never the API default', () => {
  assert.equal(rawMaxResults(undefined), RAW_DEFAULT_MAX_RESULTS);
  assert.equal(RAW_DEFAULT_MAX_RESULTS, 10);
  // An endpoint-clamped request (PAGE-3) is still capped at the raw ceiling.
  assert.equal(rawMaxResults(100), 25);
  assert.equal(rawMaxResults(10), 10);
  assert.equal(rawMaxResults(5), 5);
});

test('DRIFT-1: unknown fields on a raw post are tolerated and never reach the output', () => {
  // The Raw* interfaces are TypeScript-only (no closed-object runtime validation), so a
  // new field X ships tomorrow must neither crash the compactor nor leak through it.
  // The casts model exactly that: a payload wider than the declared raw shape.
  const post = renderPost(
    {
      id: '1',
      author_id: 'u1',
      text: 'hello',
      community_id: 'c-MARKER-1',
      edit_history_tweet_ids: ['1', '2'],
      public_metrics: { like_count: 3, brand_new_metric: 777 },
    } as never,
    {
      users: [{ id: 'u1', username: 'a', subscription_type: 'MARKER-2' } as never],
      unknown_include_kind: [{ id: 'MARKER-3' }],
    } as never,
  );
  assert.equal(post.author, '@a');
  assert.equal(post.text, 'hello');
  assert.equal(post.metrics?.likes, 3);
  const json = JSON.stringify(post);
  assert.equal(json.includes('community_id'), false);
  assert.equal(json.includes('edit_history_tweet_ids'), false);
  assert.equal(json.includes('brand_new_metric'), false);
  assert.equal(json.includes('MARKER'), false);
});

test('DRIFT-1: unknown fields on a raw page envelope are tolerated and never leak', () => {
  const page = renderPostPage({
    data: [{ id: '1', author_id: 'u1', text: 'hi', brand_new_field: 'MARKER-4' } as never],
    includes: { users: [{ id: 'u1', username: 'a' }] },
    meta: { result_count: 1, next_token: 'NT', newest_id: 'MARKER-5' } as never,
    injected_top_level: { secret: 'MARKER-6' },
  } as never);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.author, '@a');
  assert.equal(page.next_token, 'NT');
  assert.equal(JSON.stringify(page).includes('MARKER'), false);
});

test('DRIFT-1: unknown fields on a raw user are tolerated and never leak', () => {
  const user = renderUser({
    id: 'u1',
    username: 'alice',
    name: 'Alice',
    connection_status: ['MARKER-7'],
    public_metrics: { followers_count: 10, media_count: 999 },
  } as never);
  assert.equal(user.handle, '@alice');
  assert.equal(user.metrics?.followers, 10);
  const json = JSON.stringify(user);
  assert.equal(json.includes('connection_status'), false);
  assert.equal(json.includes('media_count'), false);
  assert.equal(json.includes('MARKER'), false);
});

test('renderPost maps public_metrics into the compact metrics shape', () => {
  const post = renderPost(
    {
      id: '1',
      author_id: 'u1',
      public_metrics: {
        reply_count: 1,
        retweet_count: 2,
        like_count: 3,
        quote_count: 4,
        bookmark_count: 5,
        impression_count: 6,
      },
    },
    { users: [{ id: 'u1', username: 'a' }] },
  );
  assert.deepEqual(post.metrics, {
    replies: 1,
    reposts: 2,
    likes: 3,
    quotes: 4,
    bookmarks: 5,
    impressions: 6,
  });

  // A metrics object with no usable numeric field compacts to NO metrics key at all,
  // not an empty `{}` — absent beats hollow in the compact shape.
  const hollow = renderPost(
    { id: '2', author_id: 'u1', public_metrics: {} },
    { users: [{ id: 'u1', username: 'a' }] },
  );
  assert.equal(hollow.metrics, undefined);
});

test('renderUser resolves @handle, maps metrics, and omits absent optionals', () => {
  const user = renderUser({
    id: 'u1',
    username: '@Alice',
    name: 'Alice',
    public_metrics: { followers_count: 10, following_count: 5, tweet_count: 100, listed_count: 2 },
  });
  assert.equal(user.handle, '@Alice');
  assert.equal(user.name, 'Alice');
  assert.deepEqual(user.metrics, { followers: 10, following: 5, posts: 100, listed: 2 });
  assert.equal(Object.hasOwn(user, 'description'), false);
  assert.equal(Object.hasOwn(user, 'verified'), false);
});

test('REND-6: a user’s free-text location is sanitized through and included when present', () => {
  const user = renderUser({ id: 'u1', username: 'alice', location: 'San Francisco, CA' });
  assert.equal(user.location, 'San Francisco, CA');

  const noLocation = renderUser({ id: 'u2', username: 'bob' });
  assert.equal(Object.hasOwn(noLocation, 'location'), false);
});

test('renderDm resolves sender handle and conversation/created fields', () => {
  const dm = renderDm(
    {
      id: 'd1',
      sender_id: 'u1',
      text: 'hey',
      dm_conversation_id: 'c1',
      created_at: '2022-01-01T00:00:00.000Z',
    },
    { users: [{ id: 'u1', username: 'sender' }] },
  );
  assert.equal(dm.sender, '@sender');
  assert.equal(dm.text, 'hey');
  assert.equal(dm.conversation_id, 'c1');
  assert.equal(dm.created_at, '2022-01-01T00:00:00.000Z');
});

test('renderList omits owner when the expansion is unresolvable (REND-5)', () => {
  const list = renderList({ id: 'l1', name: 'My List', owner_id: 'u9' }); // no includes
  assert.equal(list.name, 'My List');
  assert.equal(Object.hasOwn(list, 'owner'), false);
});

test('PAGE-4: only a usable string can continue a compact page', () => {
  for (const token of [null, 7, false, ['a'], { trim: 1 }, '', ' \t ']) {
    const page = renderUserPage({ data: [{ id: '1' }], meta: { next_token: token } } as never);
    assert.equal(page.result_count, 1);
    assert.equal(Object.hasOwn(page, 'next_token'), false);
  }
  const cursor = ' opaque+/= ';
  assert.equal(renderUserPage({ meta: { next_token: cursor } }).next_token, cursor);
});

test('a page omits next_token on the last page', () => {
  const page = renderUserPage({ data: [{ id: 'u1', username: 'a' }], meta: { result_count: 1 } });
  assert.equal(Object.hasOwn(page, 'next_token'), false);
  assert.equal(page.result_count, 1);
});

test('renderDmPage compacts DM events with resolved senders and threads extra notes', () => {
  const page = renderDmPage(
    {
      data: [
        { id: 'd1', sender_id: 'u1', text: 'first', dm_conversation_id: 'c1' },
        { id: 'd2', sender_id: 'u9', text: 'second' }, // sender expansion missing (REND-5)
      ],
      includes: { users: [{ id: 'u1', username: 'sender' }] },
      meta: { result_count: 2, next_token: 'dm-next' },
    },
    ['DMs are private correspondence.'],
  );
  assert.equal(page.result_count, 2);
  assert.equal(page.next_token, 'dm-next');
  assert.deepEqual(
    page.items.map((d) => d.sender),
    ['@sender', 'u9'],
  );
  assert.match(page.note ?? '', /DMs are private correspondence\./);
});

test('renderListPage compacts lists and resolves owner handles from includes', () => {
  const page = renderListPage({
    data: [{ id: 'l1', name: 'Reading', member_count: 3, owner_id: 'u1' }],
    includes: { users: [{ id: 'u1', username: 'owner' }] },
    meta: { result_count: 1 },
  });
  assert.equal(page.result_count, 1);
  assert.deepEqual(page.items[0], { id: 'l1', name: 'Reading', member_count: 3, owner: '@owner' });
  assert.equal(Object.hasOwn(page, 'next_token'), false);
});

test('paid_partnership: a disclosed paid promotion surfaces; an undisclosed post omits the key', () => {
  const disclosed = renderPost({ id: '1', author_id: '9', text: 'ad', paid_partnership: true });
  assert.equal(disclosed.paid_partnership, true);

  // false and absent both keep the compact shape free of the key.
  const declined = renderPost({ id: '2', author_id: '9', text: 'hi', paid_partnership: false });
  assert.equal('paid_partnership' in declined, false);
  const absent = renderPost({ id: '3', author_id: '9', text: 'hi' });
  assert.equal('paid_partnership' in absent, false);
});

test('DRIFT-5: a post in the renamed fields renders exactly like one in the older names', () => {
  const metrics = { reply_count: 1, like_count: 2, quote_count: 3 };
  const author = { id: 'u1', username: 'alice' };
  const parent = { id: '7', text: 'parent', author_id: 'u1' };
  const refs = [
    { type: 'replied_to', id: '7' },
    { type: 'quoted', id: '7' },
  ];
  const older = renderPostPage({
    data: [
      {
        id: '1',
        text: 'short',
        author_id: 'u1',
        public_metrics: { ...metrics, retweet_count: 9 },
        referenced_tweets: refs,
        note_tweet: { text: 'the full long-form body' },
      },
    ],
    includes: { users: [author], tweets: [parent] },
  });
  const newer = renderPostPage({
    data: [
      {
        id: '1',
        text: 'short',
        author_id: 'u1',
        public_metrics: { ...metrics, repost_count: 9 },
        referenced_posts: refs,
        note_post: { text: 'the full long-form body' },
      },
    ],
    includes: { users: [author], posts: [parent] },
  });
  assert.deepEqual(newer, older);
  const post = newer.items[0];
  assert.equal(post?.metrics?.reposts, 9);
  assert.equal(post?.note_tweet, 'the full long-form body');
  assert.deepEqual(post?.reply_to, { id: '7', author: '@alice' });
  assert.deepEqual(post?.quoted, { id: '7', author: '@alice' });
});

test('DRIFT-5: a repost recovers its full text through includes.posts and note_post', () => {
  const repost = { id: '2', text: 'RT @alice: the fu…', author_id: 'u1' };
  const page = renderPostPage({
    data: [{ ...repost, referenced_posts: [{ type: 'retweeted', id: '7' }] }],
    includes: { posts: [{ id: '7', text: 'the fu…', note_post: { text: 'the full body' } }] },
  });
  assert.equal(page.items[0]?.note_tweet, 'the full body');
  assert.equal(page.items[0]?.truncated, true);
});

test('DRIFT-5: when both names are present the new one wins, zero included', () => {
  const page = renderPostPage({
    data: [{ id: '1', text: 't', public_metrics: { repost_count: 0, retweet_count: 4 } }],
  });
  assert.equal(page.items[0]?.metrics?.reposts, 0);
});

test('DRIFT-5: a user post count is read under either name', () => {
  const user = { id: 'u1', username: 'alice' };
  assert.equal(renderUser({ ...user, public_metrics: { post_count: 5 } }).metrics?.posts, 5);
  assert.equal(renderUser({ ...user, public_metrics: { tweet_count: 5 } }).metrics?.posts, 5);
});
