// DRIFT-7 (docs/07-corner-cases.md, docs/05 §5): every request the endpoint modules build
// conforms to the parameters and body X's OpenAPI document declares for its operation. A
// parameter name, field, expansion or enum value the document does not list fails here unless
// KNOWN_DIFFERENCES gives a reason for it.
//
// Offline: the builders run against a recording invoker and the declarations come from
// test/schema/x-openapi-extract.json (scripts/fixtures-schema.mjs).

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import * as archive from '../src/api/endpoints/archive.js';
import * as auth from '../src/api/endpoints/auth.js';
import * as communities from '../src/api/endpoints/communities.js';
import * as dm from '../src/api/endpoints/dm.js';
import * as engagement from '../src/api/endpoints/engagement.js';
import * as graph from '../src/api/endpoints/graph.js';
import * as lists from '../src/api/endpoints/lists.js';
import * as media from '../src/api/endpoints/media.js';
import * as posts from '../src/api/endpoints/posts.js';
import * as search from '../src/api/endpoints/search.js';
import * as timelines from '../src/api/endpoints/timelines.js';
import * as usage from '../src/api/endpoints/usage.js';
import * as users from '../src/api/endpoints/users.js';
import { POST_INCLUDE_GROUPS, USER_INCLUDE_GROUPS } from '../src/core/include/index.js';
import type { EndpointInvoker, XApiRequest } from '../src/core/tooldef.js';
import { deviations, readExtract, readOperations } from './helpers/schema.js';
import type { RequestDeclaration, Schema } from './helpers/schema.js';

const MODULES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  archive,
  auth,
  communities,
  dm,
  engagement,
  graph,
  lists,
  media,
  posts,
  search,
  timelines,
  usage,
  users,
};

/** Exported builders without I/O; the function that sends their result is in CALLS. */
const BUILT_AND_SENT_BY: Readonly<Record<string, string>> = {
  'dm.dmToConversationRequest': 'dm.sendDmToConversation',
  'dm.dmToParticipantRequest': 'dm.sendDmToParticipant',
  'dm.dmGroupCreateRequest': 'dm.createDmGroup',
  'posts.createPostRequest': 'posts.createPost',
};

const operations = readOperations('request-operations.json');
const extract = readExtract();

const USER = '2244994945';
const OTHER = '783214';
const POST = '1346889436626259968';
const LIST = '84839422';
const MEDIA = '1146654567674912769';
const PAGE_CURSOR = 'next-page-next-page';
const SINCE = '2026-12-01T00:00:00Z';
const UNTIL = '2026-12-02T00:00:00Z';
const PAGE = { maxResults: 50, paginationToken: PAGE_CURSOR };

type Call = (http: EndpointInvoker) => Promise<unknown>;

/**
 * Per builder, calls that together set every optional argument and every value of a closed enum.
 * Where arguments are optional, one call leaves them out, so that a parameter X requires and the
 * builder treats as optional shows up too.
 */
const CALLS: Readonly<Record<string, readonly Call[]>> = {
  'archive.searchArchive': [
    (http) => archive.searchArchive(http, { query: 'x' }),
    ...(['recency', 'relevancy'] as const).map(
      (sortOrder): Call =>
        (http) =>
          archive.searchArchive(http, {
            query: 'x',
            maxResults: 50,
            nextToken: PAGE_CURSOR,
            startTime: SINCE,
            endTime: UNTIL,
            sortOrder,
          }),
    ),
  ],
  'archive.countsArchive': [
    (http) => archive.countsArchive(http, { query: 'x' }),
    ...(['minute', 'hour', 'day'] as const).map(
      (granularity): Call =>
        (http) =>
          archive.countsArchive(http, {
            query: 'x',
            granularity,
            startTime: SINCE,
            endTime: UNTIL,
            nextToken: PAGE_CURSOR,
          }),
    ),
  ],
  'auth.getMe': [(http) => auth.getMe(http)],
  'dm.dmEventsList': [(http) => dm.dmEventsList(http), (http) => dm.dmEventsList(http, PAGE)],
  'dm.dmConversationEvents': [
    (http) => dm.dmConversationEvents(http, { conversationId: `${OTHER}-${USER}`, ...PAGE }),
  ],
  'dm.dmParticipantEvents': [
    (http) => dm.dmParticipantEvents(http, { participantId: OTHER, ...PAGE }),
  ],
  'dm.sendDmToConversation': [
    (http) => dm.sendDmToConversation(http, { conversationId: `${OTHER}-${USER}`, text: 'hi' }),
    (http) => dm.sendDmToConversation(http, { conversationId: '1234567890', mediaId: MEDIA }),
  ],
  'dm.sendDmToParticipant': [
    (http) => dm.sendDmToParticipant(http, { participantId: OTHER, text: 'hi' }),
    (http) => dm.sendDmToParticipant(http, { participantId: OTHER, mediaId: MEDIA }),
  ],
  'dm.createDmGroup': [
    (http) => dm.createDmGroup(http, { participantIds: [OTHER, USER], text: 'hi' }),
    (http) => dm.createDmGroup(http, { participantIds: [OTHER, USER], mediaId: MEDIA }),
  ],
  'dm.deleteDmEvent': [(http) => dm.deleteDmEvent(http, POST)],
  'engagement.createLike': [(http) => engagement.createLike(http, { userId: USER, postId: POST })],
  'engagement.deleteLike': [(http) => engagement.deleteLike(http, { userId: USER, postId: POST })],
  'engagement.createRepost': [
    (http) => engagement.createRepost(http, { userId: USER, postId: POST }),
  ],
  'engagement.deleteRepost': [
    (http) => engagement.deleteRepost(http, { userId: USER, postId: POST }),
  ],
  'engagement.createBookmark': [
    (http) => engagement.createBookmark(http, { userId: USER, postId: POST }),
    (http) => engagement.createBookmark(http, { userId: USER, postId: POST, folderId: OTHER }),
  ],
  'engagement.createBookmarks': [
    (http) => engagement.createBookmarks(http, { userId: USER, postIds: [POST, OTHER] }),
    (http) => engagement.createBookmarks(http, { userId: USER, postIds: [POST], folderId: OTHER }),
  ],
  'engagement.deleteBookmark': [
    (http) => engagement.deleteBookmark(http, { userId: USER, postId: POST }),
  ],
  'engagement.listBookmarks': [
    (http) => engagement.listBookmarks(http, USER),
    (http) => engagement.listBookmarks(http, USER, PAGE),
  ],
  'engagement.listBookmarkFolders': [
    (http) => engagement.listBookmarkFolders(http, USER),
    (http) => engagement.listBookmarkFolders(http, USER, PAGE),
  ],
  'engagement.listBookmarkFolderPosts': [
    (http) => engagement.listBookmarkFolderPosts(http, USER, '1234567890'),
    (http) => engagement.listBookmarkFolderPosts(http, USER, '1234567890', PAGE),
  ],
  'engagement.createBookmarkFolder': [
    (http) => engagement.createBookmarkFolder(http, USER, 'Reading'),
  ],
  'graph.createFollow': [(http) => graph.createFollow(http, { userId: USER, targetUserId: OTHER })],
  'graph.deleteFollow': [(http) => graph.deleteFollow(http, { userId: USER, targetUserId: OTHER })],
  'graph.createMute': [(http) => graph.createMute(http, { userId: USER, targetUserId: OTHER })],
  'graph.deleteMute': [(http) => graph.deleteMute(http, { userId: USER, targetUserId: OTHER })],
  'graph.createBlock': [(http) => graph.createBlock(http, { userId: USER, targetUserId: OTHER })],
  'graph.deleteBlock': [(http) => graph.deleteBlock(http, { userId: USER, targetUserId: OTHER })],
  'graph.followersList': [
    (http) => graph.followersList(http, { userId: USER }),
    (http) => graph.followersList(http, { userId: USER, ...PAGE }),
  ],
  'graph.followingList': [
    (http) => graph.followingList(http, { userId: USER }),
    (http) => graph.followingList(http, { userId: USER, ...PAGE }),
  ],
  'graph.searchUsers': [
    (http) => graph.searchUsers(http, { query: 'x' }),
    (http) => graph.searchUsers(http, { query: 'x', maxResults: 50, nextToken: PAGE_CURSOR }),
  ],
  'lists.createList': [
    (http) => lists.createList(http, { name: 'Friends' }),
    (http) => lists.createList(http, { name: 'Friends', description: 'People', private: true }),
  ],
  'lists.updateList': [
    (http) => lists.updateList(http, LIST, { name: 'F', description: 'P', private: false }),
  ],
  'lists.deleteList': [(http) => lists.deleteList(http, LIST)],
  'lists.getList': [(http) => lists.getList(http, LIST)],
  'lists.ownedLists': [
    (http) => lists.ownedLists(http, USER),
    (http) => lists.ownedLists(http, USER, PAGE),
  ],
  'lists.listMembers': [
    (http) => lists.listMembers(http, LIST),
    (http) => lists.listMembers(http, LIST, PAGE),
  ],
  'lists.listFollowers': [
    (http) => lists.listFollowers(http, LIST),
    (http) => lists.listFollowers(http, LIST, PAGE),
  ],
  'lists.listTimeline': [
    (http) => lists.listTimeline(http, LIST),
    (http) => lists.listTimeline(http, LIST, PAGE),
  ],
  'lists.addListMember': [(http) => lists.addListMember(http, LIST, OTHER)],
  'lists.removeListMember': [(http) => lists.removeListMember(http, LIST, OTHER)],
  'lists.followList': [(http) => lists.followList(http, USER, LIST)],
  'lists.unfollowList': [(http) => lists.unfollowList(http, USER, LIST)],
  'lists.pinList': [(http) => lists.pinList(http, USER, LIST)],
  'lists.unpinList': [(http) => lists.unpinList(http, USER, LIST)],
  'media.initializeUpload': media.MEDIA_CATEGORIES.map(
    (mediaCategory): Call =>
      (http) =>
        media.initializeUpload(http, { totalBytes: 1024, mediaType: 'image/png', mediaCategory }),
  ),
  'media.appendSegment': [
    (http) =>
      media.appendSegment(http, { mediaId: MEDIA, segmentIndex: 0, segment: Buffer.from('x') }),
  ],
  'media.finalizeUpload': [(http) => media.finalizeUpload(http, { mediaId: MEDIA })],
  'media.getUploadStatus': [(http) => media.getUploadStatus(http, { mediaId: MEDIA })],
  'media.setAltText': [(http) => media.setAltText(http, { mediaId: MEDIA, altText: 'A cat' })],
  'posts.getPosts': [
    (http) => posts.getPosts(http, { ids: [POST, USER] }),
    // Every `include` group at once, so a new group's selectors are checked by its index line.
    (http) => posts.getPosts(http, { ids: [POST], include: POST_INCLUDE_GROUPS }),
  ],
  'posts.createPost': [
    (http) => posts.createPost(http, { text: 'hi' }),
    (http) =>
      posts.createPost(http, {
        text: 'hi',
        poll: { options: ['a', 'b'], durationMinutes: 60 },
      }),
    ...posts.REPLY_SETTINGS.map(
      (replySettings): Call =>
        (http) =>
          posts.createPost(http, {
            text: 'hi',
            replyToId: POST,
            quoteId: POST,
            mediaIds: [MEDIA],
            replySettings,
            paidPartnership: true,
            madeWithAi: true,
          }),
    ),
  ],
  'posts.deletePost': [(http) => posts.deletePost(http, { id: POST })],
  'posts.setReplyHidden': [(http) => posts.setReplyHidden(http, { id: POST, hidden: true })],
  'posts.createArticleDraft': [
    (http) =>
      posts.createArticleDraft(http, {
        title: 'T',
        blocks: posts.ARTICLE_BLOCK_TYPES.map((type) => ({ text: 'x', type })),
        coverMediaId: MEDIA,
      }),
  ],
  'posts.publishArticle': [(http) => posts.publishArticle(http, { articleId: POST })],
  'search.searchRecent': [
    (http) => search.searchRecent(http, { query: 'x' }),
    ...(['recency', 'relevancy'] as const).map(
      (sortOrder): Call =>
        (http) =>
          search.searchRecent(http, {
            query: 'x',
            maxResults: 50,
            nextToken: PAGE_CURSOR,
            startTime: SINCE,
            endTime: UNTIL,
            sinceId: POST,
            sortOrder,
          }),
    ),
  ],
  'search.countsRecent': [
    (http) => search.countsRecent(http, { query: 'x' }),
    ...(['minute', 'hour', 'day'] as const).map(
      (granularity): Call =>
        (http) =>
          search.countsRecent(http, {
            query: 'x',
            granularity,
            startTime: SINCE,
            endTime: UNTIL,
            nextToken: PAGE_CURSOR,
          }),
    ),
  ],
  'search.searchNews': [
    (http) => search.searchNews(http, { query: 'x' }),
    (http) => search.searchNews(http, { query: 'x', maxResults: 50, maxAgeHours: 24 }),
  ],
  'search.getNews': [(http) => search.getNews(http, POST)],
  'communities.searchCommunities': [
    (http) => communities.searchCommunities(http, { query: 'x' }),
    (http) =>
      communities.searchCommunities(http, { query: 'x', maxResults: 50, nextToken: PAGE_CURSOR }),
  ],
  'communities.getCommunity': [(http) => communities.getCommunity(http, POST)],
  'timelines.homeTimeline': [
    (http) => timelines.homeTimeline(http, { userId: USER }),
    (http) =>
      timelines.homeTimeline(http, {
        userId: USER,
        ...PAGE,
        ...window(),
        exclude: ['replies', 'retweets'],
      }),
  ],
  'timelines.mentionsTimeline': [
    (http) => timelines.mentionsTimeline(http, { userId: USER }),
    (http) => timelines.mentionsTimeline(http, { userId: USER, ...PAGE, ...window() }),
  ],
  'timelines.userTimeline': [
    (http) => timelines.userTimeline(http, { userId: USER }),
    (http) =>
      timelines.userTimeline(http, {
        userId: USER,
        ...PAGE,
        ...window(),
        exclude: ['replies', 'retweets'],
      }),
  ],
  'usage.getUsage': [(http) => usage.getUsage(http), (http) => usage.getUsage(http, { days: 30 })],
  'users.getUsersByIds': [
    (http) => users.getUsersByIds(http, [USER, OTHER]),
    (http) => users.getUsersByIds(http, [USER], USER_INCLUDE_GROUPS),
  ],
  'users.getUsersByUsernames': [
    (http) => users.getUsersByUsernames(http, ['XDevelopers', 'X']),
    (http) => users.getUsersByUsernames(http, ['X'], USER_INCLUDE_GROUPS),
  ],
  'users.getMe': [(http) => users.getMe(http), (http) => users.getMe(http, USER_INCLUDE_GROUPS)],
  'users.createHandleLookup': [(http) => users.createHandleLookup(http)('@XDevelopers')],
};

function window(): { startTime: string; endTime: string; sinceId: string } {
  return { startTime: SINCE, endTime: UNTIL, sinceId: POST };
}

/**
 * Names the server sends and the document does not list. X's guides still use the older names and
 * announce no removal, so nothing is renamed before a live answer (docs/14 §7). An entry that no
 * request needs any more fails the test, so the list cannot outlive its reason.
 */
const KNOWN_DIFFERENCES: Readonly<Record<string, string>> = {
  'query.tweet.fields: undeclared': 'the document names this parameter post.fields',
  'query.tweet.fields=note_tweet: not in enum': 'the document names this field note_post',
  'query.tweet.fields=referenced_tweets: not in enum':
    'the document names this field referenced_posts',
  'query.tweet.fields=author_id: not in enum': 'the document lists author_id as an expansion only',
  'query.expansions=referenced_tweets.id: not in enum':
    'the document names this expansion referenced_posts',
  'query.expansions=referenced_tweets.id.author_id: not in enum':
    'the document has no expansion for the author of a referenced post',
  'query.dm_event.fields=sender_id: not in enum':
    'the document lists sender_id as an expansion only',
  'query.list.fields=owner_id: not in enum': 'the document lists owner_id as an expansion only',
};

/** Parameters sent under an older name; their values are checked against the newer one. */
const RENAMED_PARAMETERS: Readonly<Record<string, string>> = { 'tweet.fields': 'post.fields' };

function resolve(schema: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  const target = extract.schemas[schema.$ref];
  assert.ok(target, `extract lacks schema "${schema.$ref}"`);
  return resolve(target);
}

/** A comma-separated list is checked value by value, so that a finding names the value. */
function queryDeviations(name: string, schema: Schema, value: unknown): string[] {
  const declared = resolve(schema);
  if (declared.type !== 'array') return deviations(extract, declared, value, `query.${name}`);
  assert.equal(typeof value, 'string', `${name} must be sent comma-separated`);
  const values = (value as string).split(',');
  const { items, ...list } = declared;
  return [
    ...deviations(extract, list, values, `query.${name}`),
    ...values.flatMap((item) =>
      items === undefined ? [] : deviations(extract, items, item, `query.${name}=${item}`),
    ),
  ];
}

/** Every way a request departs from its declaration, as `where: reason`. */
function requestDeviations(
  operation: string,
  declared: RequestDeclaration,
  req: XApiRequest,
): string[] {
  const [method, template = ''] = operation.split(' ');
  const wanted = template.split('/');
  const sent = req.path.split('/');
  const matches =
    req.method === method &&
    wanted.length === sent.length &&
    wanted.every((part, i) => part.startsWith('{') || part === sent[i]);
  if (!matches) return [`${req.method} ${req.path}: not ${operation}`];

  const found: string[] = [];
  wanted.forEach((part, i) => {
    if (!part.startsWith('{')) return;
    const name = part.slice(1, -1);
    const parameter = declared.path[name];
    if (parameter === undefined) found.push(`path.${name}: undeclared`);
    else {
      const value = decodeURIComponent(sent[i] ?? '');
      found.push(...deviations(extract, parameter.schema, value, `path.${name}`));
    }
  });

  const query = Object.entries(req.query ?? {}).filter(([, value]) => value !== undefined);
  for (const [name, value] of query) {
    if (declared.query[name] === undefined) found.push(`query.${name}: undeclared`);
    const parameter = declared.query[name] ?? declared.query[RENAMED_PARAMETERS[name] ?? name];
    if (parameter !== undefined) found.push(...queryDeviations(name, parameter.schema, value));
  }
  for (const [name, parameter] of Object.entries(declared.query)) {
    if (parameter.required === true && !query.some(([sentName]) => sentName === name)) {
      found.push(`query.${name}: missing`);
    }
  }

  if (req.body === undefined) {
    if (declared.body?.required === true) found.push('body: missing');
  } else if (declared.body === undefined) found.push('body: undeclared');
  else found.push(...deviations(extract, declared.body.schema, req.body, 'body'));
  return found;
}

async function record(call: Call): Promise<XApiRequest> {
  const sent: XApiRequest[] = [];
  const http: EndpointInvoker = {
    send: <T>(req: XApiRequest): Promise<T> => {
      sent.push(req);
      return Promise.resolve({} as T);
    },
  };
  await call(http);
  const [req] = sent;
  assert.ok(req !== undefined && sent.length === 1, 'a builder sends exactly one request');
  return req;
}

function declarationOf(operation: string): RequestDeclaration {
  const declared = extract.requests[operation];
  assert.ok(declared, `no request for ${operation}: run scripts/fixtures-schema.mjs`);
  return declared;
}

test('DRIFT-7: every endpoint module and every exported function is covered', () => {
  const files = readdirSync(join(process.cwd(), 'src', 'api', 'endpoints'));
  assert.deepEqual(files.map((file) => file.replace(/\.ts$/, '')).sort(), Object.keys(MODULES));

  const exported = Object.entries(MODULES).flatMap(([name, module]) =>
    Object.keys(module)
      .filter((key) => typeof module[key] === 'function')
      .map((key) => `${name}.${key}`),
  );
  assert.deepEqual(
    exported.sort(),
    [...Object.keys(CALLS), ...Object.keys(BUILT_AND_SENT_BY)].sort(),
  );
  for (const sender of Object.values(BUILT_AND_SENT_BY)) assert.ok(CALLS[sender], sender);
  assert.deepEqual(Object.keys(CALLS).sort(), Object.keys(operations).sort());
});

for (const [name, operation] of Object.entries(operations)) {
  test(`DRIFT-7: ${name} conforms to ${operation}`, async () => {
    const declared = declarationOf(operation);
    for (const call of CALLS[name] ?? []) {
      const found = requestDeviations(operation, declared, await record(call));
      assert.deepEqual(
        found.filter((entry) => KNOWN_DIFFERENCES[entry] === undefined),
        [],
      );
    }
  });
}

test('DRIFT-7: every known difference still occurs', async () => {
  const seen = new Set<string>();
  for (const [name, operation] of Object.entries(operations)) {
    const declared = declarationOf(operation);
    for (const call of CALLS[name] ?? []) {
      for (const entry of requestDeviations(operation, declared, await record(call))) {
        seen.add(entry);
      }
    }
  }
  assert.deepEqual(
    Object.keys(KNOWN_DIFFERENCES).filter((entry) => !seen.has(entry)),
    [],
  );
});

test('DRIFT-7: the checker reports what it is there to catch', () => {
  const check = (operation: string, req: XApiRequest): string[] =>
    requestDeviations(operation, declarationOf(operation), req);

  assert.deepEqual(check('GET /2/tweets', { method: 'GET', path: '/2/posts' }), [
    'GET /2/posts: not GET /2/tweets',
  ]);
  assert.deepEqual(
    check('GET /2/tweets/search/recent', {
      method: 'GET',
      path: '/2/tweets/search/recent',
      query: { max_results: 5, sort_order: 'newest', 'user.fields': 'username,nope', page: 1 },
    }),
    [
      'query.max_results: below minimum',
      'query.sort_order: not in enum',
      'query.user.fields=nope: not in enum',
      'query.page: undeclared',
      'query.query: missing',
    ],
  );
  assert.deepEqual(
    check('PUT /2/tweets/{tweet_id}/hidden', { method: 'PUT', path: '/2/tweets/abc/hidden' }),
    ['path.tweet_id: breaks pattern', 'body: missing'],
  );
  assert.deepEqual(
    check('POST /2/lists', { method: 'POST', path: '/2/lists', body: { title: 'x' } }),
    ['body.name: missing', 'body.title: undeclared'],
  );
  assert.deepEqual(
    check('POST /2/dm_conversations/with/{participant_id}/messages', {
      method: 'POST',
      path: `/2/dm_conversations/with/${OTHER}/messages`,
      body: {},
    }),
    ['body: matches no anyOf branch'],
  );
});
