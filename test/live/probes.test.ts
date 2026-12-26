// Tests for test/live/harness/probes.ts — the one-off probes. UNGATED: this file runs in the
// normal `node --test` suite, in CI, on every commit.
//
// The probes run rarely, by hand, against a real account, so nobody would notice a broken
// undo until it left something behind. Every path is driven here over a fake X: what is sent
// and in which order, that a refusal is reported and not thrown, that an unclear answer to a
// write still gets its undo, and that the longest run fits both live caps.

import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, inflateSync } from 'node:zlib';

import { parseConfig } from '../../src/core/config.js';

import { mockHttp } from '../helpers/index.js';
import {
  createProber,
  probePng,
  runPeerProbes,
  runReadProbes,
  runWriteProbes,
  withProbeSession,
} from './harness/probes.js';
import { runDraftProbes } from './harness/probe-drafts.js';
import { runNameProbes } from './harness/probe-names.js';
import { runOwnProbes } from './harness/probe-own.js';
import { runPostProbes } from './harness/probe-posts.js';
import { runVideoProbes } from './harness/probe-video.js';
import type { Prober } from './harness/probes.js';
import { LIVE_READ_UNIT_CAP, LIVE_USD_CAP, createLiveSpendGuard } from './harness/spend.js';
import type { LiveSpendGuard } from './harness/spend.js';

const APP_ONLY = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA-live-test' };

interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/** Answers by `METHOD /path`; the query string is not part of the key. */
type Routes = Record<string, Reply | ((query: URLSearchParams, body: string) => Reply)>;

interface FakeX {
  readonly prober: Prober;
  readonly guard: LiveSpendGuard;
  readonly lines: string[];
  /** `METHOD /path` of every request, in order. */
  readonly sent: string[];
  readonly bodies: string[];
  /** The `Idempotency-Key` of every request, or undefined. */
  readonly keys: (string | undefined)[];
}

function fakeDispatcher(t: TestContext, routes: Routes) {
  const mock = mockHttp();
  t.after(() => mock.close());
  const sent: string[] = [];
  const bodies: string[] = [];
  const keys: (string | undefined)[] = [];
  mock.pool
    .intercept({ path: () => true, method: () => true })
    .reply((request) => {
      const url = new URL(request.path, 'https://api.x.com');
      const key = `${request.method} ${url.pathname}`;
      const body = typeof request.body === 'string' ? request.body : '';
      sent.push(key);
      bodies.push(body);
      keys.push(new Headers(request.headers).get('idempotency-key') ?? undefined);
      const route = routes[key];
      // An unplanned request answers 418, which no test expects, instead of hanging.
      const reply: Reply =
        route === undefined
          ? { status: 418, body: { title: `no route for ${key}` } }
          : typeof route === 'function'
            ? route(url.searchParams, body)
            : route;
      return {
        statusCode: reply.status ?? 200,
        data: JSON.stringify(reply.body ?? { data: {} }),
        responseOptions: {
          headers: { 'content-type': 'application/json', ...(reply.headers ?? {}) },
        },
      };
    })
    .persist();
  return { dispatcher: mock.dispatcher, sent, bodies, keys };
}

function fakeX(
  t: TestContext,
  routes: Routes,
  options: { env?: Record<string, string>; guard?: LiveSpendGuard } = {},
): FakeX {
  const { dispatcher, sent, bodies, keys } = fakeDispatcher(t, routes);
  const lines: string[] = [];
  const guard = options.guard ?? createLiveSpendGuard();
  const prober = createProber({
    config: parseConfig(options.env ?? APP_ONLY),
    guard,
    log: (line) => lines.push(line),
    dispatcher,
  });
  return { prober, guard, lines, sent, bodies, keys };
}

const REFUSED: Reply = { status: 403, body: { title: 'Forbidden', detail: 'not permitted' } };
const BROKEN: Reply = { status: 503, body: { title: 'Service Unavailable' } };

const ME = 'GET /2/users/me';
const CREDITS = 'GET /2/usage/credits';
const POST = 'POST /2/tweets';
const LIKE = 'POST /2/users/1/likes';
const UNLIKE = 'DELETE /2/users/1/likes/101';
const FOLLOW = 'POST /2/users/1/following';
const UNFOLLOW = 'DELETE /2/users/1/following/2';
const PEER = 'GET /2/users/by/username/secondtestbed';
const DM = 'POST /2/dm_conversations/with/2/messages';
const DM_READ = 'GET /2/dm_events/900';
const DM_DELETE = 'DELETE /2/dm_events/900';
const UPLOAD = ['POST /2/media/upload/initialize', 'POST /2/media/upload/55/append'];
const FINALIZE = 'POST /2/media/upload/55/finalize';

/** Where every request of a run is accepted. Posts get the ids 101, 102, … */
function acceptingX(overrides: Routes = {}): Routes {
  let nextPost = 101;
  const deletes = Object.fromEntries(
    [101, 102, 103, 104, 105].map((id) => [`DELETE /2/tweets/${String(id)}`, { body: DELETED }]),
  );
  return {
    [ME]: { body: { data: { id: '1', username: 'MyTestbed', name: 'T' } } },
    [CREDITS]: { body: { data: { balance: 12.5 } } },
    [UPLOAD[0] ?? '']: { body: { data: { id: '55' } } },
    [UPLOAD[1] ?? '']: { body: { data: {} } },
    [FINALIZE]: { body: { data: { id: '55' } } },
    [POST]: () => ({ status: 201, body: { data: { id: String(nextPost++), text: 'x' } } }),
    [LIKE]: { body: { data: { liked: true } } },
    [UNLIKE]: { body: { data: { liked: false } } },
    [PEER]: { body: { data: { id: '2', username: 'secondtestbed', connection_status: [] } } },
    [FOLLOW]: { body: { data: { following: true } } },
    [UNFOLLOW]: { body: { data: { following: false } } },
    [DM]: { status: 201, body: { data: { dm_event_id: '900', dm_conversation_id: '1-2' } } },
    [DM_READ]: { body: { data: { id: '900', sender_id: '1' } } },
    [DM_DELETE]: { body: { data: { deleted: true } } },
    ...deletes,
    ...overrides,
  };
}

const DELETED = { data: { deleted: true } };
const WRITE = { account: 'mytestbed' };
const WITH_PEER = { account: 'mytestbed', peer: 'secondtestbed' };

const logged = (text: string, x: FakeX): boolean => x.lines.some((line) => line.includes(text));

// --- The prober itself --------------------------------------------------------------

const PING = { method: 'GET', path: '/2/ping' } as const;

test('an accepted answer logs its shape, not its values; showBody prints it', async (t) => {
  const x = fakeX(t, { 'GET /2/ping': { body: { data: { id: '7', secretish: 'value' } } } });
  await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING));
  assert.ok(logged('probe ping: ACCEPTED', x));
  assert.equal(x.lines.join('\n').includes('value'), false);

  await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING), { showBody: true });
  assert.ok(logged('"secretish":"value"', x));
});

test('partial errors inside a 200 are printed', async (t) => {
  const x = fakeX(t, { 'GET /2/ping': { body: { errors: [{ title: 'Field gone' }] } } });
  await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING));
  assert.ok(logged('errors[]: [{"title":"Field gone"}]', x));
});

test('a 4xx is a recorded answer with secrets redacted; must() turns it into a failure', async (t) => {
  const x = fakeX(t, {
    'GET /2/ping': { ...REFUSED, headers: { 'set-cookie': 'session=hunter2', 'x-id': 'abc' } },
  });
  const outcome = await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING));
  assert.ok(!outcome.ok);
  assert.equal(outcome.rejection.status, 403);
  assert.deepEqual(outcome.rejection.body, REFUSED.body);
  assert.equal(outcome.rejection.headers['x-id'], 'abc');
  assert.equal(JSON.stringify(outcome.rejection).includes('hunter2'), false);
  assert.ok(logged('probe ping: REFUSED 403', x));

  await assert.rejects(
    x.prober.must('ping', { class: 'r:user' }, (http) => http.send(PING)),
    /ping was refused with HTTP 403.*not permitted/,
  );
});

test('a 5xx is not an answer: it is thrown', async (t) => {
  const x = fakeX(t, { 'POST /2/ping': BROKEN });
  await assert.rejects(
    x.prober.probe('ping', { class: 'w:action' }, (http) => http.send({ ...PING, method: 'POST' })),
  );
  assert.equal(logged('REFUSED', x), false);
});

test('a refusal from an earlier request is not blamed for a later failure to send', async (t) => {
  const x = fakeX(t, { 'GET /2/ping': REFUSED });
  await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING));
  await assert.rejects(
    x.prober.probe('local', { class: 'r:user' }, () => Promise.reject(new Error('no socket'))),
    /no socket/,
  );
});

test('nothing is sent once the spend guard refuses', async (t) => {
  const x = fakeX(t, { 'GET /2/ping': {} }, { guard: createLiveSpendGuard({ unitCap: 1 }) });
  await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING));
  await assert.rejects(x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING)));
  assert.equal(x.sent.length, 1);
});

test('a very long body is cut', async (t) => {
  const x = fakeX(t, { 'GET /2/ping': { status: 400, body: { detail: 'y'.repeat(9000) } } });
  await x.prober.probe('ping', { class: 'r:user' }, (http) => http.send(PING));
  assert.ok((x.lines[0] ?? '').length < 4200);
  assert.match(x.lines[0] ?? '', /\(cut\)$/);
});

// --- The generated image --------------------------------------------------------------

test('the generated image is a valid PNG', () => {
  const png = probePng();
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const chunks = new Map<string, Buffer>();
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const typed = png.subarray(at + 4, at + 8 + length);
    assert.equal(png.readUInt32BE(at + 8 + length), crc32(typed), 'chunk checksum');
    chunks.set(typed.subarray(0, 4).toString('latin1'), typed.subarray(4));
    at += 12 + length;
  }
  assert.deepEqual([...chunks.keys()], ['IHDR', 'IDAT', 'IEND']);
  const header = chunks.get('IHDR') ?? Buffer.alloc(0);
  assert.equal(header.readUInt32BE(0), 64);
  assert.equal(header.readUInt32BE(4), 64);
  // 64 rows of one filter byte and 64 one-byte pixels.
  assert.equal(inflateSync(chunks.get('IDAT') ?? Buffer.alloc(0)).length, 64 * 65);
});

// --- Read probes ----------------------------------------------------------------------

const LOOKUP = 'GET /2/tweets';
const FULL_POST = { body: { data: [{ id: '20', created_at: 'then', public_metrics: {} }] } };
const BARE_POST = { body: { data: [{ id: '20', text: 'x' }] } };

const byParameter =
  (tweetFields: Reply, postFields: Reply) =>
  (query: URLSearchParams): Reply =>
    query.has('post.fields') ? postFields : tweetFields;

test('the field-parameter verdict separates honoured, ignored, refused and inconclusive', async (t) => {
  const cases = [
    [FULL_POST, FULL_POST, /post\.fields: HONOURED/],
    [FULL_POST, BARE_POST, /post\.fields: IGNORED/],
    [FULL_POST, REFUSED, /post\.fields: REFUSED$/m],
    [BARE_POST, FULL_POST, /post\.fields: INCONCLUSIVE/],
    [REFUSED, FULL_POST, /post\.fields: INCONCLUSIVE/],
  ] as const;
  for (const [control, renamed, verdict] of cases) {
    const x = fakeX(t, {
      [LOOKUP]: byParameter(control, renamed),
      'GET /2/users/search': { body: { data: [] } },
      [CREDITS]: {},
    });
    await runReadProbes(x.prober);
    assert.match(x.lines.join('\n'), verdict);
    // Whatever one probe answers, the others still run.
    assert.deepEqual(x.sent, [LOOKUP, LOOKUP, 'GET /2/users/search', CREDITS]);
  }
});

test('the app-only question is skipped, out loud, with a user token', async (t) => {
  // No token store is on disk, so the requests themselves cannot be sent in this mode; a
  // prober that records its labels is enough to see which questions are asked.
  const { prober } = fakeX(t, {});
  const asked: string[] = [];
  const lines: string[] = [];
  await runReadProbes({
    ...prober,
    config: { ...prober.config, authMode: 'oauth2' },
    log: (line) => lines.push(line),
    probe: (label) => {
      asked.push(label);
      return Promise.resolve({ ok: false, rejection: { status: 403, headers: {}, body: {} } });
    },
  });
  assert.equal(asked.includes('user search with an app-only token'), false);
  assert.match(lines.join('\n'), /app-only token: SKIPPED/);
});

// --- Write probes ---------------------------------------------------------------------

test('the write probes ask everything and remove everything, newest first', async (t) => {
  const x = fakeX(t, acceptingX());
  await runWriteProbes(x.prober, WRITE);
  assert.deepEqual(x.sent, [
    ME,
    CREDITS,
    ...UPLOAD,
    FINALIZE,
    CREDITS,
    POST,
    POST,
    LIKE,
    POST,
    'DELETE /2/tweets/103',
    UNLIKE,
    'DELETE /2/tweets/102',
    'DELETE /2/tweets/101',
  ]);
  const posts = x.bodies
    .filter((_, i) => x.sent[i] === POST)
    .map((body) => JSON.parse(body) as Record<string, unknown>);
  assert.deepEqual(posts[0]?.['media'], { media_ids: ['55'] });
  assert.equal(posts[0]?.['made_with_ai'], true);
  assert.deepEqual(posts[1]?.['reply'], { in_reply_to_tweet_id: '101' });
  assert.equal(posts[2]?.['quote_tweet_id'], '101');
  // A link would raise the price of the post from $0.015 to $0.20.
  for (const sentPost of posts) assert.doesNotMatch(String(sentPost['text']), /https?:|\w\.\w/);
});

test('the wrong account stops the run before anything is written', async (t) => {
  for (const run of [
    (p: Prober) => runWriteProbes(p, { account: 'someone_else' }),
    (p: Prober) => runWriteProbes(p, { account: undefined }),
    (p: Prober) => runPeerProbes(p, { ...WITH_PEER, account: 'someone_else' }),
  ]) {
    const x = fakeX(t, acceptingX());
    await assert.rejects(run(x.prober));
    assert.deepEqual(x.sent, [ME]);
  }
});

test('refused writes are findings: the run goes on and undoes only what happened', async (t) => {
  let posts = 0;
  const x = fakeX(
    t,
    acceptingX({
      [POST]: () => (posts++ === 1 ? { status: 201, body: { data: { id: '101' } } } : REFUSED),
      [LIKE]: REFUSED,
      [UPLOAD[0] ?? '']: REFUSED,
    }),
  );
  await runWriteProbes(x.prober, WRITE);
  // Labelled post refused, plain post accepted, then a refused reply, like and quote.
  assert.deepEqual(x.sent.slice(-6), [POST, POST, POST, LIKE, POST, 'DELETE /2/tweets/101']);
  assert.equal(x.sent.includes(UNLIKE), false);
  assert.equal(x.sent.includes(UPLOAD[1] ?? ''), false);
  assert.ok(logged('probe like own post: REFUSED 403', x));
});

test('with both posts refused the dependent questions are skipped, not failed', async (t) => {
  const x = fakeX(t, acceptingX({ [POST]: REFUSED }));
  await runWriteProbes(x.prober, WRITE);
  assert.equal(x.sent.at(-1), POST);
  assert.ok(logged('reply, like and quote: SKIPPED', x));
});

test('a like with an unclear answer is undone, and the run fails', async (t) => {
  const x = fakeX(t, acceptingX({ [LIKE]: BROKEN }));
  await assert.rejects(runWriteProbes(x.prober, WRITE));
  assert.deepEqual(x.sent.slice(-4), [
    LIKE,
    UNLIKE,
    'DELETE /2/tweets/102',
    'DELETE /2/tweets/101',
  ]);
});

test('a post that cannot be deleted by id is named for a check by hand', async (t) => {
  for (const reply of [BROKEN, { status: 201, body: { data: {} } }]) {
    const x = fakeX(t, acceptingX({ [POST]: reply }));
    await assert.rejects(runWriteProbes(x.prober, WRITE));
    const nonce = /probe ([0-9a-f-]{36})/.exec(x.bodies.at(-1) ?? '')?.[1];
    assert.ok(nonce !== undefined);
    assert.ok(x.lines.some((l) => l.startsWith('CHECK BY HAND') && l.includes(nonce)));
  }
});

test('a refused cleanup fails the run, and the other cleanups still happen', async (t) => {
  const x = fakeX(t, acceptingX({ 'DELETE /2/tweets/102': REFUSED }));
  await assert.rejects(runWriteProbes(x.prober, WRITE), /1 live cleanup\(s\) failed/);
  assert.equal(x.sent.at(-1), 'DELETE /2/tweets/101');
});

// --- Peer probes ----------------------------------------------------------------------

test('the peer probes follow, message with an image, delete the message and unfollow', async (t) => {
  const x = fakeX(t, acceptingX());
  await runPeerProbes(x.prober, WITH_PEER);
  assert.deepEqual(x.sent, [
    ME,
    PEER,
    FOLLOW,
    ...UPLOAD,
    FINALIZE,
    DM,
    DM_READ,
    DM_DELETE,
    UNFOLLOW,
  ]);
  const initialize = x.bodies[x.sent.indexOf(UPLOAD[0] ?? '')] ?? '';
  assert.match(initialize, /"media_category":"dm_image"/);
  assert.match(x.bodies[x.sent.indexOf(DM)] ?? '', /"media_id":"55"/);
});

test('a follow the operator already has, or a protected peer, is left alone', async (t) => {
  for (const extra of [{ connection_status: ['following'] }, { protected: true }]) {
    const x = fakeX(t, acceptingX({ [PEER]: { body: { data: { id: '2', ...extra } } } }));
    await runPeerProbes(x.prober, WITH_PEER);
    assert.equal(x.sent.includes(FOLLOW), false);
    assert.equal(x.sent.includes(UNFOLLOW), false);
    assert.ok(logged('follow the peer: SKIPPED', x));
    assert.ok(x.sent.includes(DM));
  }
});

test('a peer that is missing, unnamed or the same account stops the run', async (t) => {
  const cases = [
    [{ body: { errors: [{ title: 'Not Found Error' }] } }, 'secondtestbed', /found no account/],
    [{ body: { data: { id: '1' } } }, 'secondtestbed', /is the signed-in account/],
    [{}, undefined, /no peer account/],
  ] as const;
  for (const [reply, peer, message] of cases) {
    const x = fakeX(t, acceptingX({ [PEER]: reply }));
    await assert.rejects(runPeerProbes(x.prober, { account: 'mytestbed', peer }), message);
    assert.ok(x.sent.every((request) => request.startsWith('GET ')));
  }
});

test('refused peer writes are findings, and nothing is left to undo', async (t) => {
  const x = fakeX(t, acceptingX({ [FOLLOW]: REFUSED, [DM]: REFUSED, [FINALIZE]: REFUSED }));
  await runPeerProbes(x.prober, WITH_PEER);
  assert.equal(x.sent.at(-1), DM);
  assert.doesNotMatch(x.bodies.at(-1) ?? '', /media_id/);
});

test('a message that got no clear answer still leads to the unfollow', async (t) => {
  const x = fakeX(t, acceptingX({ [DM]: BROKEN }));
  await assert.rejects(runPeerProbes(x.prober, WITH_PEER));
  assert.equal(x.sent.at(-1), UNFOLLOW);
});

test('the sender_id verdict, and the message is deleted whatever the lookup answers', async (t) => {
  const cases = [
    [{ body: { data: { id: '900', sender_id: '1' } } }, 'sender_id: HONOURED'],
    [{ body: { data: { id: '900' } } }, 'sender_id: ACCEPTED, NOT RETURNED'],
    [REFUSED, 'sender_id: REFUSED'],
  ] as const;
  for (const [reply, verdict] of cases) {
    const x = fakeX(t, acceptingX({ [DM_READ]: reply }));
    await runPeerProbes(x.prober, WITH_PEER);
    assert.ok(logged(verdict, x), verdict);
    assert.ok(x.sent.includes(DM_DELETE));
  }
  const broken = fakeX(t, acceptingX({ [DM_READ]: BROKEN }));
  await assert.rejects(runPeerProbes(broken.prober, WITH_PEER));
  assert.deepEqual(broken.sent.slice(-2), [DM_DELETE, UNFOLLOW]);
});

// --- Name probes ----------------------------------------------------------------------

const SEARCH = 'GET /2/tweets/search/recent';
const LIST = 'GET /2/lists/84839422';
const FOUND: Reply = {
  body: { data: [{ id: '30' }, { id: '31', note_tweet: { text: 'long' } }, { id: '32' }] },
};
const OLDER = { id: '31', note_tweet: {}, referenced_tweets: [{ id: '9' }] };
const NEWER = { id: '31', note_post: {}, referenced_posts: [{ id: '9' }] };

/** X as the name probes see it; each lookup is told apart by the field it asks for. */
function namesX(replies: Partial<Record<'older' | 'newer' | 'author' | 'nonsense', Reply>>) {
  const one = (post: object): Reply => ({ body: { data: [post] } });
  return {
    [SEARCH]: FOUND,
    [LIST]: { body: { data: { id: '84839422', owner_id: '5' } } },
    [LOOKUP]: (query: URLSearchParams): Reply => {
      const asked = query.get('post.fields');
      if (asked === null) return replies.older ?? one(OLDER);
      if (asked.includes('note_post')) return replies.newer ?? one(NEWER);
      if (asked === 'author_id') return replies.author ?? one({ id: '31', author_id: '5' });
      return replies.nonsense ?? { status: 400, body: { title: 'Invalid Request' } };
    },
  } satisfies Routes;
}

test('the name probes ask about a long quote post and report every name', async (t) => {
  const ids: (string | null)[] = [];
  const routes = namesX({});
  const x = fakeX(t, {
    ...routes,
    [LOOKUP]: (query) => {
      ids.push(query.get('ids'));
      return routes[LOOKUP](query);
    },
  });
  await runNameProbes(x.prober);
  assert.deepEqual(x.sent, [SEARCH, LOOKUP, LOOKUP, LOOKUP, LOOKUP, LIST]);
  assert.deepEqual(ids, ['31', '31', '31', '31']);
  for (const name of [
    'tweet.fields=note_tweet',
    'tweet.fields=referenced_tweets',
    'post.fields=note_post',
    'post.fields=referenced_posts',
    'post.fields=author_id',
    'list.fields=owner_id',
  ]) {
    assert.ok(logged(`${name}: HONOURED`, x), name);
  }
  assert.ok(logged('unknown field values are REFUSED', x));
});

test('a name that is accepted but not returned counts only when the control had it', async (t) => {
  const bare: Reply = { body: { data: [{ id: '31' }] } };
  const dropped = fakeX(t, namesX({ newer: bare, author: bare, nonsense: bare }));
  await runNameProbes(dropped.prober);
  assert.ok(logged('post.fields=note_post: ACCEPTED, NOT RETURNED', dropped));
  assert.ok(logged('post.fields=author_id: ACCEPTED, NOT RETURNED', dropped));
  assert.ok(logged('unknown field values are ACCEPTED', dropped));

  const unknown = fakeX(t, namesX({ older: bare, newer: bare }));
  await runNameProbes(unknown.prober);
  assert.ok(logged('post.fields=note_post: INCONCLUSIVE', unknown));
  assert.ok(logged('post.fields=referenced_posts: INCONCLUSIVE', unknown));
});

test('refused names, a refused search and a missing list do not stop the name probes', async (t) => {
  const x = fakeX(t, {
    ...namesX({ newer: REFUSED }),
    [SEARCH]: REFUSED,
    [LIST]: { status: 404, body: { title: 'Not Found Error' } },
  });
  await runNameProbes(x.prober);
  assert.equal(x.sent.length, 6);
  assert.ok(logged('no quote post was found', x));
  assert.ok(logged('post.fields=note_post: REFUSED 403', x));
  assert.ok(logged('list.fields=owner_id: INCONCLUSIVE', x));
});

// --- Drafts ---------------------------------------------------------------------------

const DRAFT = 'POST /2/posts/drafts';
const DRAFTS = 'GET /2/posts/drafts';
const deleteDraft = (id: number): string => `DELETE /2/posts/drafts/${String(id)}`;

/** Drafts get the ids 201, 202; the operator has one of their own, saved as a thread. */
function draftsX(): Routes {
  let next = 201;
  return {
    [DRAFT]: () => ({ status: 201, body: { data: { id: String(next++), text: 'x' } } }),
    [DRAFTS]: {
      body: { data: [{ id: '201' }, { id: '7', text: 'private words', thread: [{ text: 'b' }] }] },
    },
    [deleteDraft(201)]: { body: DELETED },
    [deleteDraft(202)]: { body: DELETED },
  };
}

/** A route that answers `replies` in turn, then the last one again. */
function inTurn(...replies: Reply[]): () => Reply {
  let calls = 0;
  return () => replies[Math.min(calls++, replies.length - 1)] ?? {};
}

const created = (id: number): Reply => ({ status: 201, body: { data: { id: String(id) } } });
const deletesIn = (x: FakeX): string[] => x.sent.filter((line) => line.startsWith('DELETE'));

test('the draft probes delete only their own draft and print no draft of the operator', async (t) => {
  const refusal: Reply = { status: 400, body: { detail: 'reply_settings is not supported' } };
  const x = fakeX(t, acceptingX({ ...draftsX(), [DRAFT]: inTurn(created(201), refusal) }));
  await runDraftProbes(x.prober, WRITE);
  assert.deepEqual(deletesIn(x), [deleteDraft(201)]);
  assert.ok(logged('drafts listed: 2; the new one is among them; with thread: 1', x));
  assert.ok(logged('drafts with an unsupported field: REFUSED', x));
  assert.ok(logged('reply_settings is not supported', x));
  assert.equal(x.lines.join('\n').includes('private words'), false);
  assert.equal(x.sent.at(-1), CREDITS);
});

test('a draft X should have refused is deleted too, and a refused run deletes nothing', async (t) => {
  const accepted = fakeX(t, acceptingX(draftsX()));
  await runDraftProbes(accepted.prober, WRITE);
  assert.deepEqual(deletesIn(accepted), [deleteDraft(202), deleteDraft(201)]);
  assert.ok(logged('drafts with an unsupported field: ACCEPTED', accepted));

  const refused = fakeX(t, acceptingX({ [DRAFT]: REFUSED, [DRAFTS]: REFUSED }));
  await runDraftProbes(refused.prober, WRITE);
  assert.deepEqual(deletesIn(refused), []);
});

test('a draft with no clear answer is named for a check by hand; the first is still deleted', async (t) => {
  const x = fakeX(t, acceptingX({ ...draftsX(), [DRAFT]: inTurn(created(201), BROKEN) }));
  await assert.rejects(runDraftProbes(x.prober, WRITE));
  assert.ok(logged('CHECK BY HAND: draft with reply_settings', x));
  assert.deepEqual(deletesIn(x), [deleteDraft(201)]);
});

test('the four writing probes stop before any write on another account', async (t) => {
  for (const run of [runDraftProbes, runOwnProbes, runPostProbes, runVideoProbes]) {
    const x = fakeX(t, acceptingX());
    await assert.rejects(run(x.prober, { account: 'someoneelse' }));
    assert.deepEqual(x.sent, [ME]);
  }
});

// --- Own data -------------------------------------------------------------------------

const FOLLOWERS = 'GET /2/users/1/followers';
const POST_ANALYTICS = 'GET /2/tweets/analytics';
const MEDIA_ANALYTICS = 'GET /2/media/analytics';
const OWN = {
  id: '101',
  attachments: { media_keys: ['3_55'] },
  non_public_metrics: { impression_count: 0 },
  organic_metrics: { impression_count: 0 },
  edit_controls: { edits_remaining: 5 },
};

const ownX = (): Routes => ({
  [FOLLOWERS]: { body: { data: [{ id: '9' }] } },
  [SEARCH]: { body: { data: [{ id: '30' }, { id: '31', article: { title: 'A' } }] } },
  [LOOKUP]: { body: { data: [OWN] } },
  [POST_ANALYTICS]: { body: { data: [{ id: '101' }] } },
  [MEDIA_ANALYTICS]: { body: { data: [{ media_key: '3_55' }] } },
});

test('the own-data probes report each field and both analytics endpoints, then delete the post', async (t) => {
  const asked: URLSearchParams[] = [];
  let balance = 10;
  const x = fakeX(
    t,
    acceptingX({
      ...ownX(),
      [CREDITS]: () => ({ body: { data: { total_balance: (balance -= 0.25) } } }),
      [POST_ANALYTICS]: (query) => (asked.push(query), { body: { data: [] } }),
      [MEDIA_ANALYTICS]: (query) => (asked.push(query), { body: { data: [] } }),
    }),
  );
  await runOwnProbes(x.prober, WRITE);
  assert.ok(logged('balance change after nothing but a balance reading: -0.2500 USD', x));
  assert.ok(logged('tweet.fields=article: HONOURED, keys title', x));
  assert.ok(logged('tweet.fields=non_public_metrics: HONOURED {"impression_count":0}', x));
  assert.ok(logged('tweet.fields=organic_metrics: HONOURED', x));
  assert.ok(logged('tweet.fields=edit_controls: HONOURED {"edits_remaining":5}', x));
  const [posts, media] = asked;
  assert.equal(posts?.get('ids'), '101');
  assert.equal(media?.get('media_keys'), '3_55');
  for (const query of asked) {
    assert.match(query.get('start_time') ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok((query.get('start_time') ?? '') < (query.get('end_time') ?? ''));
  }
  assert.deepEqual(deletesIn(x), ['DELETE /2/tweets/101']);
});

test('refusals do not stop the own-data probes, and a missing media key skips one', async (t) => {
  const refused = fakeX(
    t,
    acceptingX({
      ...ownX(),
      [FOLLOWERS]: REFUSED,
      [SEARCH]: { body: { data: [{ id: '30' }] } },
      [LOOKUP]: REFUSED,
      [POST_ANALYTICS]: REFUSED,
    }),
  );
  await runOwnProbes(refused.prober, WRITE);
  assert.ok(logged('tweet.fields=article: INCONCLUSIVE', refused));
  assert.ok(logged('tweet.fields=organic_metrics: REFUSED 403', refused));
  assert.ok(logged('probe post analytics: REFUSED 403', refused));
  assert.ok(logged('probe media analytics: SKIPPED', refused));
  assert.deepEqual(deletesIn(refused), ['DELETE /2/tweets/101']);

  const noPost = fakeX(t, acceptingX({ ...ownX(), [POST]: REFUSED }));
  await runOwnProbes(noPost.prober, WRITE);
  assert.ok(logged('own metrics and analytics: SKIPPED', noPost));
  assert.deepEqual(deletesIn(noPost), []);
});

// --- Posting --------------------------------------------------------------------------

const deletePosts = (...ids: number[]): string[] =>
  ids.map((id) => `DELETE /2/tweets/${String(id)}`);

test('a replayed key is recognised by the id and the header, and deleted once', async (t) => {
  const original = globalThis.fetch;
  const replay = { ...created(101), headers: { 'idempotency-replayed': 'true' } };
  const x = fakeX(
    t,
    acceptingX({ [POST]: inTurn(created(101), replay, REFUSED, REFUSED, created(102)) }),
  );
  await runPostProbes(x.prober, WRITE);
  assert.ok(logged('Idempotency-Key: REPLAYED', x));
  assert.ok(logged('idempotency-replayed header: true', x));
  assert.ok(logged('duplicate post: REFUSED', x));
  assert.ok(logged('post with two cashtags: REFUSED', x));
  assert.ok(logged('edit within the edit window: ACCEPTED', x));
  assert.deepEqual(deletesIn(x), deletePosts(102, 101));

  const posts = x.sent.flatMap((line, i) => (line === POST ? [i] : []));
  const keys = posts.map((i) => x.keys[i]);
  assert.ok(keys[0] !== undefined);
  assert.deepEqual(keys, [keys[0], keys[0], undefined, undefined, undefined]);
  // The key is sent with posts only, and the global fetch is put back.
  assert.equal(x.keys.filter((key) => key !== undefined).length, 2);
  assert.equal(globalThis.fetch, original);

  const [first, second, duplicate, cashtags, edit] = posts.map(
    (i) => JSON.parse(x.bodies[i] ?? '') as { text: string; edit_options?: object },
  );
  assert.equal(second?.text, first?.text);
  assert.equal(duplicate?.text, first?.text);
  assert.match(cashtags?.text ?? '', /\$AAPL \$MSFT$/);
  assert.deepEqual(edit?.edit_options, { previous_post_id: '101' });
});

test('an ignored key leaves two posts, and every accepted post is deleted', async (t) => {
  const x = fakeX(t, acceptingX());
  await runPostProbes(x.prober, WRITE);
  assert.ok(logged('Idempotency-Key: IGNORED', x));
  assert.ok(logged('idempotency-replayed header: absent', x));
  assert.deepEqual(deletesIn(x), deletePosts(105, 104, 103, 102, 101));
});

test('a first post that is refused skips what builds on it; the cashtags are still asked', async (t) => {
  const x = fakeX(t, acceptingX({ [POST]: REFUSED }));
  await runPostProbes(x.prober, WRITE);
  assert.equal(x.sent.filter((line) => line === POST).length, 2);
  assert.ok(logged('replay, duplicate and edit: SKIPPED', x));
  assert.deepEqual(deletesIn(x), []);
});

test('an older version gone with its edit is no failed cleanup; any other refusal is', async (t) => {
  const gone: Reply = { status: 404, body: { title: 'Not Found Error' } };
  const x = fakeX(t, acceptingX({ 'DELETE /2/tweets/101': gone }));
  await runPostProbes(x.prober, WRITE);

  const stuck = fakeX(t, acceptingX({ 'DELETE /2/tweets/103': REFUSED }));
  await assert.rejects(runPostProbes(stuck.prober, WRITE), AggregateError);
  assert.ok(logged('LIVE CLEANUP FAILED — delete duplicate post without a key 103', stuck));
  assert.equal(deletesIn(stuck).length, 5);
});

test('a keyed post with no clear answer restores fetch and is named for a check', async (t) => {
  const original = globalThis.fetch;
  const x = fakeX(t, acceptingX({ [POST]: BROKEN }));
  await assert.rejects(runPostProbes(x.prober, WRITE));
  assert.ok(logged('CHECK BY HAND: post with an idempotency key', x));
  assert.equal(globalThis.fetch, original);
});

// --- Clip and bookmarks -----------------------------------------------------------------

const BOOKMARK = 'POST /2/users/1/bookmarks';
const UNBOOKMARK = ['DELETE /2/users/1/bookmarks/42', 'DELETE /2/users/1/bookmarks/41'];
const videos = (duration: number): Reply => ({
  body: {
    data: [
      { id: '41', attachments: { media_keys: ['7_1'] } },
      { id: '42', attachments: { media_keys: ['7_2'] } },
      { id: '43', attachments: { media_keys: ['7_1', '7_2'] } },
    ],
    includes: {
      media: [
        { media_key: '7_1', duration_ms: 30_000 },
        { media_key: '7_2', duration_ms: duration },
      ],
    },
  },
});
const VIDEO: Routes = {
  [SEARCH]: videos(180_000),
  [BOOKMARK]: { body: { data: [{ tweet_id: '41', bookmarked: true }] } },
  [UNBOOKMARK[0] ?? '']: { body: { data: { bookmarked: false } } },
  [UNBOOKMARK[1] ?? '']: { body: { data: { bookmarked: false } } },
};

test('the video probes clip a long video, bookmark two posts at once and undo both', async (t) => {
  const x = fakeX(t, acceptingX(VIDEO));
  await runVideoProbes(x.prober, WRITE);
  const sentBody = (key: string): unknown => JSON.parse(x.bodies[x.sent.indexOf(key)] ?? '');
  assert.deepEqual((sentBody(POST) as { clip: object }).clip, {
    post_id: '42',
    start_seconds: 0,
    end_seconds: 5,
  });
  assert.deepEqual(sentBody(BOOKMARK), { tweet_ids: ['41', '42'] });
  assert.deepEqual(deletesIn(x), [...UNBOOKMARK, ...deletePosts(101)]);
});

test('no long video skips the clip; no posts skip the bookmarks; a refusal undoes nothing', async (t) => {
  const short = fakeX(t, acceptingX({ ...VIDEO, [SEARCH]: videos(60_000), [BOOKMARK]: REFUSED }));
  await runVideoProbes(short.prober, WRITE);
  assert.ok(logged('probe clip: SKIPPED', short));
  assert.ok(short.sent.includes(BOOKMARK));
  assert.deepEqual(deletesIn(short), []);

  const none = fakeX(t, acceptingX({ [SEARCH]: REFUSED }));
  await runVideoProbes(none.prober, WRITE);
  assert.ok(logged('probe bulk bookmark: SKIPPED', none));
  assert.equal(none.sent.includes(BOOKMARK), false);
});

test('bookmarks with no clear answer are removed all the same', async (t) => {
  const x = fakeX(t, acceptingX({ ...VIDEO, [BOOKMARK]: BROKEN }));
  await assert.rejects(runVideoProbes(x.prober, WRITE));
  assert.deepEqual(deletesIn(x), [...UNBOOKMARK, ...deletePosts(101)]);
});

test('the peer lookup prints the relationship values, and names one that is missing', async (t) => {
  const peer = { id: '2', connection_status: ['followed_by'], receives_your_dm: true };
  const x = fakeX(t, acceptingX({ [PEER]: { body: { data: peer } } }));
  await runPeerProbes(x.prober, WITH_PEER);
  assert.ok(logged('user.fields=connection_status: ["followed_by"]', x));
  assert.ok(logged('user.fields=receives_your_dm: true', x));
  assert.ok(logged('user.fields=receives_your_chat: NOT RETURNED', x));
});

// --- Spend and session ------------------------------------------------------------------

test('the longest run of each probe file fits both live caps, end-of-run summary included', async (t) => {
  const runs = [
    { units: 5, run: runReadProbes, routes: { [LOOKUP]: FULL_POST, 'GET /2/users/search': {} } },
    {
      units: 16,
      // The labelled post refused adds the fallback post: the longest path there is.
      run: (p: Prober) => runWriteProbes(p, WRITE),
      routes: firstPostRefused(),
    },
    { units: 11, run: (p: Prober) => runPeerProbes(p, WITH_PEER), routes: {} },
    { units: 7, run: runNameProbes, routes: { [SEARCH]: FOUND, [LOOKUP]: FULL_POST } },
    // For these four, X accepting what it should refuse is the longest path: more to delete.
    { units: 12, run: (p: Prober) => runDraftProbes(p, WRITE), routes: draftsX() },
    { units: 18, run: (p: Prober) => runOwnProbes(p, WRITE), routes: ownX() },
    { units: 18, run: (p: Prober) => runPostProbes(p, WRITE), routes: {} },
    { units: 11, run: (p: Prober) => runVideoProbes(p, WRITE), routes: VIDEO },
  ];
  for (const { units, run, routes } of runs) {
    const x = fakeX(t, acceptingX(routes));
    await run(x.prober);
    x.guard.authorize({ tool: 'x_usage_get', units: 1, cost: { class: 'owned' } });
    assert.equal(x.guard.report().unitsUsed, units);
    assert.ok(units <= LIVE_READ_UNIT_CAP);
    assert.ok(x.guard.report().usdUsed < LIVE_USD_CAP);
  }
});

function firstPostRefused(): Routes {
  let calls = 0;
  return {
    [POST]: () => {
      calls += 1;
      return calls === 1 ? REFUSED : { status: 201, body: { data: { id: String(99 + calls) } } };
    },
  };
}

test('withProbeSession prints the summary and rethrows when a probe run fails', async (t) => {
  const { dispatcher } = fakeDispatcher(t, {});
  const lines: string[] = [];
  await assert.rejects(
    withProbeSession(() => Promise.reject(new Error('probe broke')), {
      env: APP_ONLY,
      dispatcher,
      log: (line) => lines.push(line),
    }),
    /probe broke/,
  );
  assert.ok(lines.some((line) => line.includes('server budget: hard mode')));
});
