// The transport of demo mode (Q73, docs/07 DEMO-3). It stands where the HTTP client stands and
// is a different object: it answers from `data.ts`, and neither it nor anything it imports can
// open a connection, read a token or write a file. It keeps no state: a demo write is answered
// and forgotten, so a later read does not show it.

import { notFoundError, XError } from '../core/errors.js';
import type { RawError, RawTweet, RawUser } from '../core/render.js';
import type { EndpointInvoker, XApiRequest } from '../core/tooldef.js';
import {
  DEMO_COUNTS,
  DEMO_DMS,
  DEMO_IDS,
  DEMO_LISTS,
  DEMO_NEWS,
  DEMO_POSTS,
  DEMO_USAGE,
  DEMO_USERS,
} from './data.js';

/** One route: the captured path segments and the request, to a response envelope. */
type Answer = (params: readonly string[], req: XApiRequest) => unknown;
type Route = readonly [method: XApiRequest['method'], pattern: RegExp, answer: Answer];

const KNOWN_ACCOUNTS = `demo accounts are looked up by id: ${DEMO_USERS.map((u) => u.id).join(', ')}`;

function bodyOf(req: XApiRequest): Readonly<Record<string, unknown>> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Readonly<Record<string, unknown>>)
    : {};
}

/** `max_results`, else everything. Filters and query text are not applied (DEMO-5). */
function page<T>(items: readonly T[], req: XApiRequest): readonly T[] {
  const max = Number(req.query?.['max_results']);
  return Number.isInteger(max) && max > 0 ? items.slice(0, max) : items;
}

function posts(items: readonly RawTweet[], req: XApiRequest): unknown {
  const data = page(items, req);
  return { data, includes: { users: DEMO_USERS }, meta: { result_count: data.length } };
}

function users(items: readonly RawUser[], req: XApiRequest): unknown {
  const data = page(items, req);
  return { data, meta: { result_count: data.length } };
}

function missing(value: string, parameter: string, resource: string, hint: string): RawError {
  return {
    title: 'Not Found Error',
    detail: `${value} is not in the demo data${hint}`,
    resource_id: value,
    value,
    parameter,
    resource_type: resource,
  };
}

/** A batch lookup: the items asked for, and the misses in `errors` as X reports them. */
function batch<T>(
  req: XApiRequest,
  parameter: string,
  resource: string,
  find: (value: string) => T | undefined,
  hint = '',
): { data?: T[]; errors?: RawError[] } {
  const data: T[] = [];
  const errors: RawError[] = [];
  for (const value of String(req.query?.[parameter] ?? '').split(',')) {
    if (value === '') continue;
    const found = find(value);
    if (found === undefined) errors.push(missing(value, parameter, resource, hint));
    else data.push(found);
  }
  return { ...(data.length > 0 ? { data } : {}), ...(errors.length > 0 ? { errors } : {}) };
}

function one<T>(found: T | undefined, what: string, value: string, hint = ''): T {
  if (found === undefined) throw notFoundError(`${what} ${value} is not in the demo data${hint}`);
  return found;
}

const byUserId = (value: string): RawUser | undefined => DEMO_USERS.find((u) => u.id === value);
const byHandle = (value: string): RawUser | undefined =>
  DEMO_USERS.find((u) => u.username === value.toLowerCase());

/** A toggle is two routes: POST to the collection turns it on, DELETE of the member off. */
function toggle(path: string, field: string, extra: Readonly<Record<string, unknown>> = {}) {
  return [
    ['POST', new RegExp(`^${path}$`), () => ({ data: { [field]: true, ...extra } })],
    ['DELETE', new RegExp(`^${path}/[^/]+$`), () => ({ data: { [field]: false, ...extra } })],
  ] as const satisfies readonly Route[];
}

const USER = '/2/users/([^/]+)';

const ROUTES: readonly Route[] = [
  // users
  ['GET', /^\/2\/users$/, (_p, req) => batch(req, 'ids', 'user', byUserId)],
  [
    'GET',
    /^\/2\/users\/by$/,
    (_p, req) => batch(req, 'usernames', 'user', byHandle, `; ${KNOWN_ACCOUNTS}`),
  ],
  ['GET', /^\/2\/users\/me$/, () => ({ data: DEMO_USERS[0] })],
  [
    'GET',
    /^\/2\/users\/by\/username\/([^/]+)$/,
    ([handle = '']) => ({ data: one(byHandle(handle), 'user', handle, `; ${KNOWN_ACCOUNTS}`) }),
  ],
  ['GET', /^\/2\/users\/search$/, (_p, req) => users(DEMO_USERS, req)],
  // posts, articles
  [
    'GET',
    /^\/2\/tweets$/,
    (_p, req) => ({
      ...batch(req, 'ids', 'tweet', (value) => DEMO_POSTS.find((p) => p.id === value)),
      includes: { users: DEMO_USERS },
    }),
  ],
  [
    'POST',
    /^\/2\/tweets$/,
    (_p, req) => ({ data: { id: DEMO_IDS.newPost, text: bodyOf(req)['text'] ?? '' } }),
  ],
  ['DELETE', /^\/2\/tweets\/[^/]+$/, () => ({ data: { deleted: true } })],
  [
    'PUT',
    /^\/2\/tweets\/[^/]+\/hidden$/,
    (_p, req) => ({ data: { hidden: bodyOf(req)['hidden'] === true } }),
  ],
  [
    'POST',
    /^\/2\/articles\/draft$/,
    (_p, req) => ({ data: { id: DEMO_IDS.article, title: bodyOf(req)['title'] ?? '' } }),
  ],
  ['POST', /^\/2\/articles\/[^/]+\/publish$/, () => ({ data: { post_id: DEMO_IDS.newPost } })],
  // search, archive, news
  ['GET', /^\/2\/tweets\/search\/(?:recent|all)$/, (_p, req) => posts(DEMO_POSTS, req)],
  [
    'GET',
    /^\/2\/tweets\/counts\/(?:recent|all)$/,
    () => ({ data: DEMO_COUNTS, meta: { total_tweet_count: DEMO_POSTS.length } }),
  ],
  ['GET', /^\/2\/news\/search$/, () => ({ data: [DEMO_NEWS], meta: { result_count: 1 } })],
  [
    'GET',
    /^\/2\/news\/([^/]+)$/,
    ([news = '']) => ({
      data: one(news === DEMO_NEWS.id ? DEMO_NEWS : undefined, 'news story', news),
    }),
  ],
  // timelines
  [
    'GET',
    new RegExp(`^${USER}/(?:timelines/reverse_chronological|mentions)$`),
    (_p, req) => posts(DEMO_POSTS, req),
  ],
  [
    'GET',
    new RegExp(`^${USER}/tweets$`),
    ([user = ''], req) =>
      posts(
        DEMO_POSTS.filter((p) => p.author_id === one(byUserId(user), 'user', user).id),
        req,
      ),
  ],
  // engagement
  ...toggle(`${USER}/likes`, 'liked'),
  ...toggle(`${USER}/retweets`, 'retweeted'),
  [
    'POST',
    new RegExp(`^${USER}/bookmarks$`),
    (_p, req) => {
      const ids = bodyOf(req)['tweet_ids'];
      return Array.isArray(ids)
        ? { data: ids.map((tweet_id: unknown) => ({ tweet_id, bookmarked: true })) }
        : { data: { bookmarked: true } };
    },
  ],
  ['DELETE', new RegExp(`^${USER}/bookmarks/[^/]+$`), () => ({ data: { bookmarked: false } })],
  ['GET', new RegExp(`^${USER}/bookmarks$`), (_p, req) => posts(DEMO_POSTS.slice(0, 2), req)],
  [
    'GET',
    new RegExp(`^${USER}/bookmarks/folders$`),
    () => ({ data: [{ id: DEMO_IDS.folder, name: 'Demo folder' }] }),
  ],
  [
    'GET',
    new RegExp(`^${USER}/bookmarks/folders/[^/]+$`),
    () => ({ data: [{ id: DEMO_POSTS[0]?.id }] }),
  ],
  [
    'POST',
    new RegExp(`^${USER}/bookmarks/folders$`),
    (_p, req) => ({ data: { id: DEMO_IDS.folder, name: bodyOf(req)['name'] ?? '' } }),
  ],
  // graph
  ...toggle(`${USER}/following`, 'following', { pending_follow: false }),
  ...toggle(`${USER}/muting`, 'muting'),
  ...toggle(`${USER}/blocking`, 'blocking'),
  [
    'GET',
    new RegExp(`^${USER}/(?:followers|following)$`),
    ([user = ''], req) =>
      users(
        DEMO_USERS.filter((u) => u.id !== user),
        req,
      ),
  ],
  // lists
  [
    'POST',
    /^\/2\/lists$/,
    (_p, req) => ({ data: { id: DEMO_IDS.newList, name: bodyOf(req)['name'] ?? '' } }),
  ],
  ['PUT', /^\/2\/lists\/[^/]+$/, () => ({ data: { updated: true } })],
  ['DELETE', /^\/2\/lists\/[^/]+$/, () => ({ data: { deleted: true } })],
  [
    'GET',
    /^\/2\/lists\/([^/]+)$/,
    ([list = '']) => ({
      data: one(
        DEMO_LISTS.find((l) => l.id === list),
        'list',
        list,
      ),
      includes: { users: DEMO_USERS },
    }),
  ],
  ['GET', new RegExp(`^${USER}/owned_lists$`), () => ({ data: DEMO_LISTS })],
  ['GET', /^\/2\/lists\/[^/]+\/members$/, (_p, req) => users(DEMO_USERS.slice(1), req)],
  ['GET', /^\/2\/lists\/[^/]+\/tweets$/, (_p, req) => posts(DEMO_POSTS, req)],
  ...toggle('/2/lists/[^/]+/members', 'is_member'),
  ...toggle(`${USER}/followed_lists`, 'following'),
  ...toggle(`${USER}/pinned_lists`, 'pinned'),
  // dm
  [
    'GET',
    /^\/2\/(?:dm_events|dm_conversations\/(?:with\/)?[^/]+\/dm_events)$/,
    (_p, req) => {
      const data = page(DEMO_DMS, req);
      return { data, includes: { users: DEMO_USERS }, meta: { result_count: data.length } };
    },
  ],
  [
    'POST',
    /^\/2\/dm_conversations\/(?:with\/)?[^/]+\/messages$/,
    () => ({
      data: { dm_conversation_id: DEMO_IDS.dmConversation, dm_event_id: DEMO_IDS.dmEvent },
    }),
  ],
  // media
  [
    'POST',
    /^\/2\/media\/upload\/initialize$/,
    () => ({ data: { id: DEMO_IDS.media, media_key: `3_${DEMO_IDS.media}` } }),
  ],
  ['POST', /^\/2\/media\/upload\/[^/]+\/append$/, () => ({ data: {} })],
  [
    'POST',
    /^\/2\/media\/upload\/[^/]+\/finalize$/,
    () => ({
      data: { id: DEMO_IDS.media, media_key: `3_${DEMO_IDS.media}`, expires_after_secs: 86_400 },
    }),
  ],
  [
    'GET',
    /^\/2\/media\/upload$/,
    (_p, req) => ({
      data: { id: req.query?.['media_id'], processing_info: { state: 'succeeded' } },
    }),
  ],
  ['POST', /^\/2\/media\/metadata$/, () => ({ data: {} })],
  // usage
  ['GET', /^\/2\/usage\/tweets$/, () => ({ data: DEMO_USAGE })],
];

/** The demo mode's {@link EndpointInvoker}. */
export function createDemoTransport(): EndpointInvoker {
  return {
    send: <T>(req: XApiRequest): Promise<T> =>
      new Promise<T>((resolve) => {
        req.signal?.throwIfAborted();
        for (const [method, pattern, answer] of ROUTES) {
          if (method !== req.method) continue;
          const match = pattern.exec(req.path);
          if (match === null) continue;
          resolve(answer(match.slice(1), req) as T);
          return;
        }
        // Typed so that it cannot be read as an outage of X, and not worth a retry.
        throw new XError(
          'validation',
          `not available in demo mode: there is no canned answer for ${req.method} ${req.path}. ` +
            'Nothing was sent to X.',
          { retryable: false, fix: 'operator' },
        );
      }),
  };
}
