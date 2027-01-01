// Protocol-level tests for the MCP adapter + composition (T-130). Each test composes the
// REAL serve-path object graph (`composeServer`) from a parsed env — the same wiring
// production uses, minus stdio: the server talks to an SDK Client over a linked
// InMemoryTransport pair (MCP-2), and all network goes through the undici MockAgent
// dispatcher so the per-bucket recording clients (INT-3) are exercised end to end.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';

import { z } from 'zod';

import { parseConfig } from '../../src/core/config.js';
import type { Composition } from '../../src/mcp/compose.js';
import type { InputRounds } from '../../src/mcp/rounds.js';
import { buildMcpServer } from '../../src/mcp/server.js';
import { defineTool } from '../../src/core/tooldef.js';
import type { EndpointInvoker } from '../../src/core/tooldef.js';
import { UNTRUSTED_CONTENT_NOTE } from '../../src/core/render.js';
import type { Dispatcher, Ports } from '../../src/core/ports.js';
import type { Registry } from '../../src/core/registry.js';
import type { RateLimitStatus } from '../../src/api/ratelimit.js';

import { composeServer } from '../helpers/compose.js';
import {
  fakeClock,
  fakeRandom,
  fakeSleep,
  mockHttp,
  loadFixture,
  userContextEnv,
  userTokenStore,
} from '../helpers/index.js';
import type { FakeClock, FakeSleep, MockHttp } from '../helpers/index.js';

// The exact field/expansion query x_post_get sends (pinned in test/tools/posts.test.ts):
// undici matches the full query string, so the interceptor doubles as a wire-contract pin.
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

/** Minimal valid app-only env (CFG-2); tests layer policy/budget overrides on top. */
function appOnlyEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA', ...extra };
}

/** Compose the production object graph over the mock dispatcher. */
function composeFor(mock: MockHttp, extraEnv: Record<string, string> = {}): Composition {
  return composeServer(parseConfig(appOnlyEnv(extraEnv)), { dispatcher: mock.dispatcher });
}

/** The same, signed with a user-context token: `user-only` tools refuse app-only (AUTH-17). */
function composeForUser(mock: MockHttp, extraEnv: Record<string, string> = {}): Composition {
  return composeServer(parseConfig(userContextEnv(extraEnv)), {
    dispatcher: mock.dispatcher,
    tokens: userTokenStore(),
  });
}

/** Connect an SDK client to the composed server over an in-memory pair (MCP-2). */
async function connect(composition: Composition): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-harness', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  return client;
}

async function call(client: Client, name: string, args: object): Promise<CallToolResult> {
  return await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  });
}

/** The Phase-1 rendered success payload (docs/02 §5). */
interface Rendered {
  readonly data: unknown;
  readonly summary?: string;
  readonly meta: { readonly cost_usd: number; readonly session_total_usd: number };
}

/** The rendered XError payload (`XError.toPayload`). */
interface RenderedError {
  readonly error: { readonly kind: string; readonly message: string; readonly retryable: boolean };
}

/** Unwrap the single text content block and parse its JSON payload. */
function textPayload<T>(result: CallToolResult): T {
  assert.equal(result.content.length, 1);
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text', 'expected one text content block');
  return JSON.parse(block.text) as T;
}

// Read-surface tools: everything in a read:* / meta cell → readOnlyHint (MCP-4).
const READ_TOOLS = [
  'x_auth_status',
  'x_bookmark_folder_posts',
  'x_bookmark_folders_list',
  'x_bookmarks_list',
  'x_dm_conversation_events_list',
  'x_dm_events_list',
  'x_dm_participant_events_list',
  'x_followers_list',
  'x_following_list',
  'x_list_get',
  'x_list_members',
  'x_list_timeline',
  'x_lists_owned',
  'x_media_status',
  'x_news_get',
  'x_news_search',
  'x_post_counts_archive',
  'x_post_counts_recent',
  'x_post_get',
  'x_rate_limit_status',
  'x_search_archive',
  'x_search_recent',
  'x_timeline_home',
  'x_timeline_mentions',
  'x_timeline_user',
  'x_usage_get',
  'x_user_get',
  'x_user_search',
];

// Write-surface tools (Phases 2–3): must NOT advertise readOnlyHint.
const WRITE_TOOLS = [
  'x_article_draft_create',
  'x_article_publish',
  'x_block_set',
  'x_bookmark_folder_create',
  'x_bookmark_set',
  'x_dm_send',
  'x_follow_set',
  'x_like_set',
  'x_list_create',
  'x_list_delete',
  'x_list_follow_set',
  'x_list_member_set',
  'x_list_pin_set',
  'x_list_update',
  'x_media_upload',
  'x_mute_set',
  'x_post_create',
  'x_post_delete',
  'x_post_hide_reply',
  'x_repost_set',
  'x_thread_create',
];

// The destructive:* cells → destructiveHint (MCP-4).
const DESTRUCTIVE_TOOLS = new Set(['x_block_set', 'x_list_delete', 'x_post_delete']);

// Tools that declare `openWorldHint: false` (local state only) and must keep it on the wire.
const CLOSED_WORLD_TOOLS = new Set(['x_auth_status', 'x_rate_limit_status']);

const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS].sort();

test('MCP-2: tools/list exposes the registered tools with object input schemas', async () => {
  const mock = mockHttp();
  const client = await connect(composeFor(mock));

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ALL_TOOLS);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} must advertise an object schema`);
    assert.ok(tool.description !== undefined && tool.description.length > 0);
    // Q08 (review 13 H1): no `$schema` dialect stamp on either schema — it is optional in MCP.
    assert.ok(!('$schema' in tool.inputSchema), `${tool.name} inputSchema carries $schema`);
    if (tool.outputSchema !== undefined) {
      assert.ok(!('$schema' in tool.outputSchema), `${tool.name} outputSchema carries $schema`);
      // Q09 and Q43 (review 13 c1, c2): `meta` and `summary` are documented once, not declared
      // per tool; the open root keeps every result that carries them conforming.
      assert.deepEqual(Object.keys(tool.outputSchema.properties ?? {}), ['data'], tool.name);
      assert.ok(!('additionalProperties' in tool.outputSchema), `${tool.name} closes the root`);
    }
  }

  await client.close();
  await mock.close();
});

test('MCP-4: listed annotations are derived from the policy class', async () => {
  const mock = mockHttp();
  const client = await connect(composeFor(mock));

  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  // Read-surface tools sit in read:* / meta cells -> readOnlyHint. `openWorldHint` is the
  // spec default (true) and left out, except on the closed-world tools that declare false.
  // Read-only tools keep an explicit `destructiveHint: false` (Q08, owner call on review 13 H3).
  for (const name of READ_TOOLS) {
    const tool = byName.get(name);
    assert.ok(tool?.annotations, `${name} must carry annotations`);
    assert.equal(tool.annotations.readOnlyHint, true, name);
    assert.equal(
      tool.annotations.openWorldHint,
      CLOSED_WORLD_TOOLS.has(name) ? false : undefined,
      name,
    );
    assert.equal(tool.annotations.destructiveHint, false, name);
  }
  // Write-surface tools must never claim to be read-only; only destructive:* cells carry
  // destructiveHint.
  for (const name of WRITE_TOOLS) {
    const tool = byName.get(name);
    assert.ok(tool?.annotations, `${name} must carry annotations`);
    assert.notEqual(tool.annotations.readOnlyHint, true, name);
    assert.ok(!('openWorldHint' in tool.annotations), name);
    assert.equal(tool.annotations.destructiveHint, DESTRUCTIVE_TOOLS.has(name), name);
  }
  assert.equal(byName.get('x_post_get')?.annotations?.title, 'Get posts');

  await client.close();
  await mock.close();
});

test('MCP-5: server identity and instructions cover identifiers, pagination, raw, and policy', async () => {
  const mock = mockHttp();
  const client = await connect(composeFor(mock));

  assert.equal(client.getServerVersion()?.name, 'x-mcp-ai');
  const instructions = client.getInstructions();
  assert.ok(instructions !== undefined);
  assert.match(instructions, /page_token/); // the next_token -> page_token bridge
  assert.match(instructions, /`raw`|raw: true/); // raw-mode semantics + cost warning
  assert.match(instructions, /policy/); // the operator policy model
  assert.match(instructions, /x_auth_status/); // the call-auth-status-first hint

  await client.close();
  await mock.close();
});

test('POL-7: denied tools stay listed with the disabled-by-policy suffix and refuse calls', async () => {
  const mock = mockHttp();
  const composition = composeFor(mock, { X_MCP_POLICY_DENY: 'read:content' });
  const client = await connect(composition);

  const { tools } = await client.listTools();
  const postGet = tools.find((t) => t.name === 'x_post_get');
  assert.ok(postGet !== undefined, 'denied tool must stay listed');
  assert.match(postGet.description ?? '', /\(disabled by policy `read-only`\)$/);

  const result = await call(client, 'x_post_get', { ids: ['111'] });
  assert.equal(result.isError, true);
  const payload = textPayload<RenderedError>(result);
  assert.equal(payload.error.kind, 'policy');
  // The deny happens BEFORE the budget gate: nothing is charged for a refused call.
  assert.equal(composition.budget.total(), 0);

  mock.assertDone(); // no network was touched
  await client.close();
  await mock.close();
});

test('POL-2: the engage preset opens write:engagement but keeps content writes denied', async () => {
  const mock = mockHttp();
  const composition = composeFor(mock, { X_MCP_POLICY: 'engage' });
  const client = await connect(composition);

  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  // write:engagement is granted by `engage`: no disabled-by-policy suffix.
  for (const name of ['x_like_set', 'x_repost_set', 'x_bookmark_set']) {
    assert.doesNotMatch(byName.get(name)?.description ?? '', /disabled by policy/, name);
  }
  // write:content / destructive:content stay denied under `engage` (POL-2), and the
  // suffix names the ACTIVE preset.
  for (const name of ['x_post_create', 'x_post_delete']) {
    assert.match(byName.get(name)?.description ?? '', /\(disabled by policy `engage`\)$/, name);
  }

  // A denied write refuses BEFORE budget and network: typed policy error, nothing charged.
  const result = await call(client, 'x_post_create', { text: 'hello' });
  assert.equal(result.isError, true);
  assert.equal(textPayload<RenderedError>(result).error.kind, 'policy');
  assert.equal(composition.budget.total(), 0);

  mock.assertDone(); // no network was touched
  await client.close();
  await mock.close();
});

test('POL-7: X_MCP_HIDE_DENIED drops denied tools from the listing entirely', async () => {
  const mock = mockHttp();
  const client = await connect(
    composeFor(mock, { X_MCP_POLICY_DENY: 'read:content', X_MCP_HIDE_DENIED: '1' }),
  );

  // Under the default `read-only` preset with read:content denied and hidden, what
  // survives is meta + read:user + read:account + read:social-graph; DM reads sit in no
  // preset (POL-3).
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'x_auth_status',
    'x_followers_list',
    'x_following_list',
    'x_rate_limit_status',
    'x_usage_get',
    'x_user_get',
    'x_user_search',
  ]);

  await client.close();
  await mock.close();
});

test('MCP-2: tools/call round-trips a read tool through the full composed pipeline', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({
      path: '/2/tweets',
      method: 'GET',
      query: queryFor('111,222'),
      // The composed app-only client must sign with the operator bearer (AUTH-14).
      headers: { authorization: 'Bearer AAAA' },
    })
    .reply(200, loadFixture<object>('posts/two-posts.json'));

  const composition = composeFor(mock);
  const client = await connect(composition);

  const result = await call(client, 'x_post_get', { ids: ['111', '222'] });
  assert.notEqual(result.isError, true);
  const payload = textPayload<Rendered>(result);
  const batch = payload.data as { items: unknown[] };
  assert.equal(batch.items.length, 2);
  // REND-6: the untrusted-content note rides on `summary` for BatchResult shapes.
  assert.equal(payload.summary, `2 post(s) ${UNTRUSTED_CONTENT_NOTE}`);
  // ResultMeta (COST-3) flows from the real budget through the registry envelope.
  assert.ok(payload.meta.cost_usd > 0);
  assert.equal(payload.meta.session_total_usd, payload.meta.cost_usd);
  assert.equal(composition.budget.total(), payload.meta.cost_usd);
  // Q09: structuredContent still carries meta, and the SDK client (which validates it against
  // the cached, meta-less outputSchema on every call) accepted it.
  assert.deepEqual((result.structuredContent as Rendered).meta, payload.meta);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('INT-2/INT-3/RATE-2: a 429 charges at check time, trains the tracker, and blocks the retry uncharged', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111') })
    .reply(429, loadFixture<object>('errors/429-rate-limit.json'), {
      headers: {
        'x-rate-limit-limit': '15',
        'x-rate-limit-remaining': '0',
        'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 900),
      },
    });

  const composition = composeFor(mock);
  const client = await connect(composition);

  // Call 1: reaches the API, gets 429. The budget gate charged at check time (INT-2), so
  // the failed-but-attempted call stays charged — the honest accounting.
  const first = await call(client, 'x_post_get', { ids: ['111'] });
  assert.equal(first.isError, true);
  assert.equal(textPayload<RenderedError>(first).error.kind, 'rate-limit');
  const chargedOnce = composition.budget.total();
  assert.ok(chargedOnce > 0, 'the failed call must stay charged (INT-2)');

  // Call 2: NO interceptor is queued — the recorded headers must make the preflight gate
  // refuse locally (RATE-2) before any network attempt (a network attempt would surface as
  // a loud MockAgent failure, not a typed rate-limit error). Nothing reached X, so nothing
  // is charged: the preflight runs before the budget check.
  const second = await call(client, 'x_post_get', { ids: ['111'] });
  assert.equal(second.isError, true);
  assert.equal(textPayload<RenderedError>(second).error.kind, 'rate-limit');
  assert.equal(composition.budget.total(), chargedOnce);

  // The recording client filed the headers under the composed bucket key (INT-3).
  const status = await call(client, 'x_rate_limit_status', {});
  const table = textPayload<Rendered>(status).data as RateLimitStatus;
  assert.deepEqual(
    table.buckets.map((b) => b.key),
    ['tweets#app'],
  );

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('DM-4/RATE-6: the ~1,440/24-h send cap is tracked as an app-24h window that blocks the next send', async () => {
  // DM-4's cap is declared on the tool description (test/tools/dm.test.ts), but the cap
  // itself is enforced by the SAME generic app-24h mechanism RATE-6 proves for other write
  // buckets — this exercises it end to end for `dm-send` specifically: a response reporting
  // the window exhausted must make the recording client's NEXT send refuse locally.
  const mock = mockHttp();
  const appResetSec = Math.floor(Date.now() / 1000) + 3_600;
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hi"}',
    })
    .reply(201, loadFixture<object>('dm/send-created.json'), {
      headers: {
        'x-app-limit-24hour-limit': '1440',
        'x-app-limit-24hour-remaining': '0',
        'x-app-limit-24hour-reset': String(appResetSec),
      },
    });

  // write:dm is reachable only via an explicit ALLOW override (POL-3/POL-4) — never a preset.
  const composition = composeForUser(mock, { X_MCP_POLICY_ALLOW: 'write:dm' });
  const client = await connect(composition);

  // Call 1: reaches the API and succeeds, but the response headers report the 24-h app cap
  // as already exhausted — the recording client files that under the `dm-send` bucket.
  const first = await call(client, 'x_dm_send', { participant: '777', text: 'hi' });
  assert.notEqual(first.isError, true);

  // Call 2: NO interceptor is queued — the recorded headers must make the preflight gate
  // refuse locally (RATE-6) before any network attempt.
  const second = await call(client, 'x_dm_send', { participant: '777', text: 'hi' });
  assert.equal(second.isError, true);
  const err = textPayload<RenderedError>(second).error;
  assert.equal(err.kind, 'rate-limit');
  assert.match(err.message, /24-hour app window/);

  // The recording client filed the headers under the composed bucket key (INT-3).
  const status = await call(client, 'x_rate_limit_status', {});
  const table = textPayload<Rendered>(status).data as RateLimitStatus;
  assert.deepEqual(
    table.buckets.map((b) => b.key),
    ['dm-send#user'],
  );

  mock.assertDone();
  await client.close();
  await mock.close();
});

/** A minimal `GET /2/tweets` envelope whose contents are derivable from the requested ids. */
function postsEnvelope(ids: readonly string[]): object {
  return {
    data: ids.map((id) => ({
      id,
      text: `post ${id}`,
      created_at: '2026-07-20T14:30:00.000Z',
      author_id: `a${id}`,
    })),
    includes: {
      users: ids.map((id) => ({
        id: `a${id}`,
        username: `author_${id}`,
        name: `Author ${id}`,
        verified: false,
      })),
    },
  };
}

/** Identical rate-limit headers on every reply, so the shared bucket has ONE settled value. */
const SHARED_RATE_HEADERS = {
  'x-rate-limit-limit': '15',
  'x-rate-limit-remaining': '10',
  'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 900),
};

test('MCP-8/CONC-2: parallel tools/call requests interleave safely with no cross-talk and atomic accounting', async () => {
  const mock = mockHttp();
  // Three overlapping calls with DISTINCT arguments, answered OUT OF ORDER: the call issued
  // first is answered last. If the adapter kept any per-request global mutable state — a
  // "current" tool, args, or invoker — the payloads would land on the wrong promise here.
  const calls = [
    { ids: ['111'], delayMs: 60 },
    { ids: ['222'], delayMs: 30 },
    { ids: ['111', '222'], delayMs: 1 },
  ] as const;
  for (const c of calls) {
    mock.pool
      .intercept({ path: '/2/tweets', method: 'GET', query: queryFor(c.ids.join(',')) })
      .reply(200, postsEnvelope(c.ids), { headers: SHARED_RATE_HEADERS })
      .delay(c.delayMs);
  }

  const composition = composeFor(mock);
  const client = await connect(composition);

  const results = await Promise.all(calls.map((c) => call(client, 'x_post_get', { ids: c.ids })));
  const payloads = results.map((r) => {
    assert.notEqual(r.isError, true);
    return textPayload<Rendered>(r);
  });

  // (1) No cross-talk: every result carries exactly the posts ITS OWN arguments asked for.
  payloads.forEach((payload, i) => {
    const expected = calls[i]?.ids ?? [];
    const batch = payload.data as { items: Array<{ id: string; author: string; text: string }> };
    assert.deepEqual(
      batch.items.map((p) => p.id),
      [...expected],
      `call ${i} must receive only its own posts`,
    );
    for (const post of batch.items) {
      assert.equal(post.text, `post ${post.id}`);
      assert.equal(post.author, `@author_${post.id}`);
    }
    // REND-6: every one of these calls returns at least one post, so each carries the note.
    assert.equal(payload.summary, `${expected.length} post(s) ${UNTRUSTED_CONTENT_NOTE}`);
  });

  // (2) Atomic check-and-reserve (CONC-2): the price is per RESOURCE returned (COST-3), so
  //     the two-id call costs twice what the one-id calls cost. What pins "no update was
  //     lost" is that the final ledger is EXACTLY the sum of the three charges: every
  //     reserve and every settle moved the shared counter by its own amount and none
  //     overwrote another's — which is why the settle moves by the difference rather than
  //     writing an absolute total. Each call's own snapshot is somewhere between its own
  //     charge and that final sum, depending on where the interleaving put it.
  const unit = payloads[0]?.meta.cost_usd ?? 0;
  assert.ok(unit > 0);
  payloads.forEach((payload, i) => {
    assert.equal(payload.meta.cost_usd, unit * (calls[i]?.ids.length ?? 0));
  });
  const charged = payloads.reduce((sum, p) => sum + p.meta.cost_usd, 0);
  assert.equal(charged, unit * 4); // 1 + 1 + 2 posts
  assert.equal(composition.budget.total(), charged);
  for (const payload of payloads) {
    assert.ok(payload.meta.session_total_usd >= payload.meta.cost_usd);
    assert.ok(payload.meta.session_total_usd <= charged);
  }

  // (3) Three concurrent SUCCESSES train the table too (T-320 F6, closed): every reply
  //     passes through the shared bucket's response observer (INT-3), so three interleaved
  //     writes to one key must settle into ONE bucket holding ONE window whose remaining is
  //     the headers' 10 — never three entries, never a torn read (CONC-3). The 429 variant
  //     of this claim is the next test; this one pins the success path it used to exclude.
  const status = await call(client, 'x_rate_limit_status', {});
  const table = textPayload<Rendered>(status).data as RateLimitStatus;
  assert.deepEqual(
    table.buckets.map((b) => b.key),
    ['tweets#app'],
  );
  assert.deepEqual(
    table.buckets[0]?.windows.map((w) => w.remaining),
    [10],
  );

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('MCP-8/CONC-3: concurrent limited responses on one bucket settle into a single entry', async () => {
  const mock = mockHttp();
  // Three overlapping calls whose replies all carry rate-limit headers and land out of order.
  // They share ONE per-bucket recording client, so the tracker sees three interleaved writes
  // to the same key — the table must end with one bucket holding one settled window, never
  // three entries and never a torn read.
  const calls = [
    { ids: ['111'], delayMs: 60 },
    { ids: ['222'], delayMs: 30 },
    { ids: ['333'], delayMs: 1 },
  ] as const;
  for (const c of calls) {
    mock.pool
      .intercept({ path: '/2/tweets', method: 'GET', query: queryFor(c.ids.join(',')) })
      .reply(429, loadFixture<object>('errors/429-rate-limit.json'), {
        headers: SHARED_RATE_HEADERS,
      })
      .delay(c.delayMs);
  }

  const composition = composeFor(mock);
  const client = await connect(composition);

  const results = await Promise.all(calls.map((c) => call(client, 'x_post_get', { ids: c.ids })));
  for (const result of results) {
    assert.equal(result.isError, true);
    assert.equal(textPayload<RenderedError>(result).error.kind, 'rate-limit');
  }

  const status = await call(client, 'x_rate_limit_status', {});
  const table = textPayload<Rendered>(status).data as RateLimitStatus;
  assert.deepEqual(
    table.buckets.map((b) => b.key),
    ['tweets#app'],
  );
  // ONE window, and its remaining is 0, not the header's 10: a 429 means the window is spent
  // whatever the header claims, and the tracker clamps it (RATE-1). Three interleaved writes
  // therefore converge on one settled value rather than racing to the last header seen.
  assert.deepEqual(
    table.buckets[0]?.windows.map((w) => w.remaining),
    [0],
  );

  mock.assertDone();
  await client.close();
  await mock.close();
});

// --- RATE-5: the 429 retry, wired through the composed tracker --------------------
//
// These pin the compose-level wiring of the http client's `rateLimitRetryDelay` seam: the
// REAL tracker (recording the 429 through the bucket's observer), a fake clock it reads
// the reset against, and a fake sleep that advances that clock. The retry happens inside
// api/http, below the registry — so the tool-layer preflight runs once per tool call and
// never sees the retry.

/** Fixed start instant, a whole epoch second so `x-rate-limit-reset` deltas are exact. */
const RATE5_NOW_MS = 1_900_000_000_000;

/** The 429 problem body (the fixture's `body`; its headers are set per test below). */
const RATE_LIMIT_BODY = loadFixture<{ body: object }>('errors/429-rate-limit.json').body;

/** A 429's standard-window headers with the reset `resetInSeconds` after `now`. */
function exhaustedHeaders(clock: FakeClock, resetInSeconds: number): Record<string, string> {
  return {
    'x-rate-limit-limit': '15',
    'x-rate-limit-remaining': '0',
    'x-rate-limit-reset': String(clock.now() / 1000 + resetInSeconds),
  };
}

interface TimedComposition {
  readonly composition: Composition;
  readonly clock: FakeClock;
  readonly sleep: FakeSleep;
  /** Requests that actually reached the dispatcher (retries included). */
  readonly requests: () => number;
}

/**
 * Compose over the mock with injected time: sleep advances the clock, and a constant
 * random stream (0.5) makes the retry jitter exactly 250 + 0.5 × 500 = 500 ms whichever
 * consumer draws first. The dispatcher is wrapped to count every request sent.
 */
function composeTimed(
  mock: MockHttp,
  extraEnv: Record<string, string> = {},
  userContext = false,
): TimedComposition {
  const clock = fakeClock(RATE5_NOW_MS);
  const sleep = fakeSleep(clock);
  let sent = 0;
  const inner = mock.dispatcher as unknown as { dispatch(...args: unknown[]): boolean };
  const counting = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop !== 'dispatch') return Reflect.get(target, prop, receiver) as unknown;
      return (...args: unknown[]) => {
        sent += 1;
        return target.dispatch(...args);
      };
    },
  }) as unknown as Dispatcher;
  const env = userContext ? userContextEnv(extraEnv) : appOnlyEnv(extraEnv);
  const composition = composeServer(parseConfig(env), {
    dispatcher: counting,
    clock,
    sleep: sleep.fn,
    random: fakeRandom([0.5]),
    ...(userContext ? { tokens: userTokenStore(RATE5_NOW_MS) } : {}),
  });
  return { composition, clock, sleep, requests: () => sent };
}

test('RATE-5: a GET 429 whose reset is 3 s away waits it out and retries once through the composed tracker', async () => {
  const mock = mockHttp();
  const { composition, clock, sleep, requests } = composeTimed(mock);
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111') })
    .reply(429, RATE_LIMIT_BODY, { headers: exhaustedHeaders(clock, 3) });
  // The retry's reply opens a fresh window, as X's would once the old one rolled over.
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111') })
    .reply(200, postsEnvelope(['111']), {
      headers: {
        'x-rate-limit-limit': '15',
        'x-rate-limit-remaining': '14',
        'x-rate-limit-reset': String(clock.now() / 1000 + 900),
      },
    });
  const client = await connect(composition);

  const result = await call(client, 'x_post_get', { ids: ['111'] });
  assert.notEqual(result.isError, true);
  const payload = textPayload<Rendered>(result);
  assert.deepEqual(
    (payload.data as { items: Array<{ id: string }> }).items.map((p) => p.id),
    ['111'],
  );
  assert.equal(requests(), 2);
  // One wait: the tracker's 3000 ms to the recorded reset (the 429 was filed BEFORE the
  // client asked) plus the fixed 500 ms jitter. Nothing else in the call slept.
  assert.deepEqual(sleep.calls, [3_500]);
  assert.equal(clock.now(), RATE5_NOW_MS + 3_500);

  // The retry's 200 trained the bucket too: the spent window was replaced by the new one,
  // so the table reads 14 remaining rather than the 429's 0.
  const status = await call(client, 'x_rate_limit_status', {});
  const table = textPayload<Rendered>(status).data as RateLimitStatus;
  assert.deepEqual(
    table.buckets.map((b) => [b.key, b.windows.map((w) => w.remaining)]),
    [['tweets#app', [14]]],
  );

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('RATE-5: a GET 429 whose reset is 60 s away surfaces the typed rate-limit error without waiting', async () => {
  const mock = mockHttp();
  const { composition, clock, sleep, requests } = composeTimed(mock);
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111') })
    .reply(429, RATE_LIMIT_BODY, { headers: exhaustedHeaders(clock, 60) });
  const client = await connect(composition);

  const result = await call(client, 'x_post_get', { ids: ['111'] });
  assert.equal(result.isError, true);
  assert.equal(textPayload<RenderedError>(result).error.kind, 'rate-limit');
  assert.equal(requests(), 1);
  assert.deepEqual(sleep.calls, []);
  assert.equal(clock.now(), RATE5_NOW_MS);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('RATE-5/RATE-7: a later retry-after pushes a near reset past 5 s, so the GET does not retry', async () => {
  const mock = mockHttp();
  const { composition, clock, sleep, requests } = composeTimed(mock);
  // `x-rate-limit-reset` alone (2 s) would qualify for the retry; the tracker reconciles it
  // with `retry-after: 30` to the LATER instant, and that is what the client is told.
  mock.pool
    .intercept({ path: '/2/tweets', method: 'GET', query: queryFor('111') })
    .reply(429, RATE_LIMIT_BODY, {
      headers: { ...exhaustedHeaders(clock, 2), 'retry-after': '30' },
    });
  const client = await connect(composition);

  const result = await call(client, 'x_post_get', { ids: ['111'] });
  assert.equal(result.isError, true);
  assert.equal(textPayload<RenderedError>(result).error.kind, 'rate-limit');
  assert.equal(requests(), 1);
  assert.deepEqual(sleep.calls, []);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('RATE-5: a write 429 never auto-retries, even with the reset 1 s away', async () => {
  const mock = mockHttp();
  const { composition, clock, sleep, requests } = composeTimed(
    mock,
    { X_MCP_POLICY: 'publish' },
    true, // a post write is `user-only` (AUTH-17)
  );
  mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(429, RATE_LIMIT_BODY, { headers: exhaustedHeaders(clock, 1) });
  const client = await connect(composition);

  const result = await call(client, 'x_post_create', { text: 'hello' });
  assert.equal(result.isError, true);
  assert.equal(textPayload<RenderedError>(result).error.kind, 'rate-limit');
  assert.equal(requests(), 1);
  assert.deepEqual(sleep.calls, []);
  assert.equal(clock.now(), RATE5_NOW_MS);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('INT-6: x_auth_status reports the config-derived snapshot without a network call', async () => {
  const mock = mockHttp();
  const client = await connect(composeFor(mock));

  const result = await call(client, 'x_auth_status', {});
  assert.notEqual(result.isError, true);
  const report = textPayload<Rendered>(result).data as {
    auth_mode: string;
    scopes: string[];
    availability: string[];
    policy: { preset: string; cells: Record<string, boolean> };
    me?: unknown;
    note?: string;
  };
  assert.equal(report.auth_mode, 'app-only');
  assert.deepEqual(report.scopes, []);
  assert.equal(report.policy.preset, 'read-only');
  assert.equal(report.policy.cells['read:content'], true);
  assert.equal(report.policy.cells['write:content'], false);
  assert.equal(report.me, undefined); // AUTH-15: no user under app-only
  assert.match(report.note ?? '', /app-only/);

  mock.assertDone(); // the app-only path must NOT fall back to GET /2/users/me
  await client.close();
  await mock.close();
});

test('INT-3: x_rate_limit_status is local-only — no bucket, no charge, empty table', async () => {
  const mock = mockHttp();
  const composition = composeFor(mock);
  const client = await connect(composition);

  const result = await call(client, 'x_rate_limit_status', {});
  assert.notEqual(result.isError, true);
  const payload = textPayload<Rendered>(result);
  assert.deepEqual((payload.data as RateLimitStatus).buckets, []);
  assert.equal(payload.summary, 'rate-limit: 0 bucket(s) tracked');
  assert.equal(payload.meta.cost_usd, 0);
  assert.equal(composition.budget.total(), 0);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('REND-8: the composed server resolves a handle once per process across tools', async () => {
  const mock = mockHttp();
  // ONE by-username interceptor: a second lookup would find no match and fail the call.
  mock.pool
    .intercept({ path: (p) => p.startsWith('/2/users/by/username/BillGates?'), method: 'GET' })
    .reply(200, loadFixture<object>('users/handle-lookup-hit.json'));
  for (const segment of ['mentions', 'tweets']) {
    mock.pool
      .intercept({ path: (p) => p.startsWith(`/2/users/50393960/${segment}?`), method: 'GET' })
      .reply(200, loadFixture<object>('search/recent-empty.json'));
  }
  const composition = composeFor(mock);
  const client = await connect(composition);

  const first = await call(client, 'x_timeline_mentions', { user: '@BillGates' });
  const second = await call(client, 'x_timeline_user', { user: 'billgates' });

  assert.notEqual(first.isError, true);
  assert.notEqual(second.isError, true);
  assert.equal(composition.resolver.cache.getIdByHandle('billgates'), '50393960');
  mock.assertDone();
  await client.close();
  await mock.close();
});

test('MCP-2: unknown arguments surface as a typed validation tool result, not a protocol error', async () => {
  const mock = mockHttp();
  const client = await connect(composeFor(mock));

  // The low-level adapter must let the REGISTRY validate (ARCH-F2): a bad input renders as
  // an isError tool result with the `validation` taxonomy, never a ProtocolError -32602 throw.
  const result = await call(client, 'x_post_get', { ids: ['111'], bogus: true });
  assert.equal(result.isError, true);
  assert.equal(textPayload<RenderedError>(result).error.kind, 'validation');

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('MCP-2: a non-XError escapes as a JSON-RPC internal error, and a schema-less tool lists without outputSchema', async () => {
  // The adapter's two defensive arms need a registry the real catalog cannot produce: a
  // tool with no published output schema, whose call throws a plain Error. Both are wiring
  // bugs by definition (REND-11 pins schema coverage; the choke point only throws XError),
  // so the adapter must NOT disguise them as tool outcomes — the SDK surfaces the throw as
  // a protocol-level internal error instead.
  const probe = defineTool({
    name: 'x_probe_stub',
    title: 'probe',
    description: 'Test stand-in tool outside the real catalog.',
    policy: 'read:content',
    availability: 'app+user',
    scopes: [],
    cost: 'local',
    annotations: { title: 'probe', readOnlyHint: true },
    input: z.object({}).strict(),
    handler: () => Promise.resolve({ data: null }),
    phase: 1,
  });
  const registry: Registry = {
    all: () => [probe],
    get: (name) => (name === probe.name ? probe : undefined),
    size: 1,
    listForMcp: () => [
      {
        def: probe,
        name: probe.name,
        description: probe.description,
        annotations: probe.annotations,
        denied: false,
      },
    ],
    call: () => Promise.reject(new Error('wiring bug')),
  };
  // The stubbed call never reaches ports or the invoker — empty casts keep the stub honest
  // about what the adapter actually touches.
  const server = buildMcpServer({
    registry,
    ports: {} as Ports,
    invokerFor: () =>
      (() => Promise.reject(new Error('unreachable'))) as unknown as EndpointInvoker,
    rounds: {} as InputRounds,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-harness', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  // tools/list: no outputSchema key at all for a tool the T-310 table does not know.
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 1);
  assert.ok(listed[0] !== undefined);
  assert.equal(listed[0].name, 'x_probe_stub');
  assert.ok(!('outputSchema' in listed[0]));

  // tools/call WITHOUT an arguments field (`?? {}`), and the plain-Error rethrow: the SDK
  // wraps the escape as a JSON-RPC internal error, never an isError tool result.
  await assert.rejects(client.callTool({ name: 'x_probe_stub' }), /wiring bug/);

  await client.close();
});

// --- AUTH-17 / OD-1: credential-mode mismatches refused locally, before the charge ----

test('AUTH-17/OD-1: under oauth2 the app-only-only tools stay listed but refuse locally — no request, no charge', async () => {
  // No interceptor is queued and the MockAgent refuses net-connect: any request would fail
  // the call with a transport error instead of the typed `auth` refusal asserted here.
  const mock = mockHttp();
  const composition = composeForUser(mock);
  const client = await connect(composition);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('x_usage_get'), 'still registered (0 B tools/list delta)');
  assert.ok(names.includes('x_post_counts_archive'));

  for (const [name, args] of [
    ['x_usage_get', {}],
    ['x_post_counts_archive', { query: 'from:xdevelopers' }],
  ] as const) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, name);
    const err = textPayload<RenderedError>(result).error;
    assert.equal(err.kind, 'auth', name);
    assert.equal(err.retryable, false);
    assert.match(err.message, /X_MCP_AUTH_MODE=app-only/);
  }
  assert.equal(composition.budget.total(), 0, 'nothing charged');

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('AUTH-17/OD-1: under an app-only bearer a user-only tool stays listed but refuses locally — no request, no charge', async () => {
  const mock = mockHttp();
  const composition = composeFor(mock);
  const client = await connect(composition);

  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === 'x_user_search'));

  const result = await call(client, 'x_user_search', { query: 'devs' });
  assert.equal(result.isError, true);
  const err = textPayload<RenderedError>(result).error;
  assert.equal(err.kind, 'auth');
  assert.match(err.message, /X_MCP_AUTH_MODE=oauth2/);
  assert.equal(composition.budget.total(), 0);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('AUTH-17: app-only self lookups refuse the batch before charging or dispatch', async () => {
  const mock = mockHttp();
  const { composition, requests } = composeTimed(mock);
  const client = await connect(composition);

  for (const users of [['me'], ['12', ' ME '], ['@other', 'me']]) {
    const result = await call(client, 'x_user_get', { users });
    assert.equal(result.isError, true);
    const err = textPayload<RenderedError>(result).error;
    assert.equal(err.kind, 'auth');
    assert.equal(err.retryable, false);
    assert.match(err.message, /`me`/);
    assert.match(err.message, /X_MCP_AUTH_MODE=oauth2/);
  }
  const invalid = await call(client, 'x_user_get', { users: ['me', 'bad handle'] });
  assert.equal(textPayload<RenderedError>(invalid).error.kind, 'validation');
  assert.equal(composition.budget.total(), 0);
  assert.equal(requests(), 0);

  await client.close();
  await mock.close();
});

test('AUTH-17: policy still decides before the self lookup credential check', async () => {
  const mock = mockHttp();
  const { composition, requests } = composeTimed(mock, { X_MCP_POLICY_DENY: 'read:user' });
  const client = await connect(composition);

  const result = await call(client, 'x_user_get', { users: ['me'] });
  assert.equal(textPayload<RenderedError>(result).error.kind, 'policy');
  assert.equal(requests(), 0);
  assert.equal(composition.budget.total(), 0);

  await client.close();
  await mock.close();
});

test('AUTH-17: app-only @me uses the handle route and a user token can read me', async () => {
  const fields = {
    'user.fields':
      'created_at,description,location,public_metrics,protected,url,verified,username,name',
  };
  const profile = { id: '12', username: 'me', name: 'Example' };
  for (const userContext of [false, true]) {
    const mock = mockHttp();
    if (userContext) {
      mock.pool
        .intercept({ path: '/2/users/me', method: 'GET', query: fields })
        .reply(200, { data: profile });
    } else {
      mock.pool
        .intercept({ path: '/2/users/by', method: 'GET', query: { usernames: 'me', ...fields } })
        .reply(200, { data: [profile] });
    }
    const { composition, requests } = composeTimed(mock, {}, userContext);
    const client = await connect(composition);
    const users = userContext ? ['me'] : ['@me'];
    const result = await call(client, 'x_user_get', { users });
    assert.notEqual(result.isError, true);
    assert.equal(requests(), 1);
    assert.ok(composition.budget.total() > 0);
    mock.assertDone();
    await client.close();
    await mock.close();
  }
});

test('ART-5/AUTH-17: under an app-only bearer the article writes refuse locally — no request, no charge', async () => {
  const mock = mockHttp();
  const composition = composeFor(mock, { X_MCP_POLICY: 'publish' });
  const client = await connect(composition);

  const calls: ReadonlyArray<readonly [string, object]> = [
    ['x_article_draft_create', { title: 'T', blocks: [{ text: 'x' }] }],
    ['x_article_publish', { article_id: '1' }],
  ];
  for (const [name, args] of calls) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true);
    const err = textPayload<RenderedError>(result).error;
    assert.equal(err.kind, 'auth');
    assert.match(err.message, /X_MCP_AUTH_MODE=oauth2/);
  }
  assert.equal(composition.budget.total(), 0);

  mock.assertDone();
  await client.close();
  await mock.close();
});

test('AUTH-17: X-side `unsupported-authentication` still maps to the typed auth refusal as the fallback', async () => {
  // An endpoint the registry has no local knowledge of (an unmarked `app+user` tool) can
  // still answer with the platform refusal: the http layer's mapping stays the backstop.
  const fixture = loadFixture<{ status: number; body: object }>(
    'errors/403-unsupported-authentication.json',
  );
  const mock = mockHttp();
  mock.pool
    .intercept({ path: (p: string) => p.startsWith('/2/tweets?'), method: 'GET' })
    .reply(fixture.status, fixture.body);
  const composition = composeFor(mock);
  const client = await connect(composition);

  const result = await call(client, 'x_post_get', { ids: ['1'] });
  assert.equal(result.isError, true);
  const err = textPayload<RenderedError>(result).error;
  assert.equal(err.kind, 'auth');
  assert.equal(err.retryable, false);

  mock.assertDone();
  await client.close();
  await mock.close();
});
