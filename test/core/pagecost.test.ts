// What a paged read reserves before it runs, and what it settles to — docs/07 COST-3/CONC-2.
// The second half drives the real registry, budget and follower tool, because the property
// that matters is end to end: a `hard` cap holds whatever page size is asked for.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mapHttpError } from '../../src/api/errors.js';
import { createHttpClient } from '../../src/api/http.js';
import { COST_TABLE, createSessionBudget } from '../../src/core/budget.js';
import { XError } from '../../src/core/errors.js';
import { PAGE_BOUNDS } from '../../src/core/paginate.js';
import { PAGE_DEFAULTS, batchCost, pageCost, pageSize } from '../../src/core/pagecost.js';
import { createRegistry } from '../../src/core/registry.js';
import type { CallContext, Registry } from '../../src/core/registry.js';
import type { EndpointInvoker, XApiRequest } from '../../src/core/tooldef.js';
import { createBudgetGate } from '../../src/mcp/gates.js';
import { xFollowersList } from '../../src/tools/graph.js';
import { makePorts, mockHttp } from '../helpers/index.js';

const PAGE = { bounds: PAGE_BOUNDS.socialGraph, fallback: 100 } as const;
const UNIT = COST_TABLE['r:follows'];

test('COST-3: the reserved page is the page that is sent — default, clamp and raw cap', () => {
  assert.equal(pageSize({}, PAGE), 100);
  assert.equal(pageSize({ max_results: 7 }, PAGE), 7);
  assert.equal(pageSize({ max_results: 50_000 }, PAGE), PAGE.bounds.max);
  assert.equal(pageSize({ max_results: 1000, raw: true }, PAGE), 25);
  assert.equal(pageSize({ max_results: 3, raw: true }, PAGE), 3);
  assert.equal(pageSize({ raw: true }, PAGE), 10);
});

test('COST-3: the page size priced for an omitted max_results, per endpoint family', () => {
  // The first four are X's documented defaults and are not sent (bar user search), so a
  // wrong value here would under-reserve without any request changing.
  assert.deepEqual(PAGE_DEFAULTS, {
    search: 10,
    dm: 100,
    list: 100,
    userSearch: 100,
    homeTimeline: 100,
    userPosts: 10,
    socialGraph: 100,
    bookmarks: 100,
    bookmarkFolders: 20,
  });
});

test('COST-3: a page and a batch reserve every resource they can return, and say so', () => {
  const page = pageCost('r:follows', { max_results: 40 }, PAGE);
  assert.equal(page.class, 'r:follows');
  assert.equal(page.units, 40);
  assert.match(page.note ?? '', /up to 40 × \$0\.01;.*refunded.*`max_results`/);

  assert.equal(batchCost('r:post', 100).units, 100);
  // Never free: an empty batch is refused by the schema, but the price stays a real one.
  assert.equal(batchCost('r:post', 0).units, 1);
});

/** The follower tool behind the real budget gate, capped at `limit` in `hard` mode. */
function capped(
  limit: number,
  http: EndpointInvoker,
): { reg: Registry; ctx: CallContext; spent: () => number } {
  const budget = createSessionBudget({ limit, mode: 'hard' });
  const reg = createRegistry([xFollowersList], {
    policy: {
      preset: 'read-only',
      hideDenied: false,
      isAllowed: () => true,
      denyError: () => new XError('policy', 'denied'),
    },
    budget: createBudgetGate(budget),
    rateLimit: { preflight: () => undefined },
  });
  return { reg, ctx: { ports: makePorts(), http }, spent: () => budget.total() };
}

/** Answers a followers request with exactly as many users as the page asked for. */
function followersApi(): { http: EndpointInvoker; requests: XApiRequest[] } {
  const requests: XApiRequest[] = [];
  return {
    requests,
    http: {
      send<T>(req: XApiRequest): Promise<T> {
        requests.push(req);
        const size = Number(req.query?.['max_results']);
        const data = Array.from({ length: size }, (_, i) => ({ id: String(i + 1) }));
        return Promise.resolve({ data } as T);
      },
    },
  };
}

test('COST-3: a hard cap refuses a page it cannot cover, before anything is sent', async () => {
  const api = followersApi();
  const { reg, ctx, spent } = capped(0.05, api.http);

  await assert.rejects(
    reg.call('x_followers_list', { user: '12', max_results: 1000 }, ctx),
    (err: unknown) => err instanceof XError && err.kind === 'budget',
  );
  assert.equal(api.requests.length, 0);
  assert.equal(spent(), 0);

  // The same cap still covers a page that fits it.
  await reg.call('x_followers_list', { user: '12', max_results: 5 }, ctx);
  assert.equal(api.requests.length, 1);
  assert.ok(Math.abs(spent() - 5 * UNIT) < 1e-9);
});

test('CONC-2: parallel pages cannot pass a hard cap together', async () => {
  const api = followersApi();
  const { reg, ctx, spent } = capped(0.25, api.http);

  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () =>
      reg.call('x_followers_list', { user: '12', max_results: 10 }, ctx),
    ),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  assert.equal(api.requests.length, 2);
  assert.ok(spent() <= 0.25 + 1e-9);
});

test('COST-3: a short page is refunded down to what X returned', async () => {
  const http: EndpointInvoker = {
    send: <T>() => Promise.resolve({ data: [{ id: '1' }, { id: '2' }] } as T),
  };
  const { reg, ctx, spent } = capped(5, http);
  await reg.call('x_followers_list', { user: '12', max_results: 100 }, ctx);
  assert.ok(Math.abs(spent() - 2 * UNIT) < 1e-9);
});

test('COST-3/INT-2: a page X refused keeps one resource, not the whole page', async () => {
  const mock = mockHttp();
  mock.pool
    .intercept({ path: /^\/2\/users\/12\/followers/, method: 'GET' })
    .reply(403, { title: 'Forbidden', status: 403 });
  const ports = makePorts({ dispatcher: mock.dispatcher });
  const http = createHttpClient({
    sleep: ports.sleep,
    random: ports.random,
    dispatcher: mock.dispatcher,
    mapError: mapHttpError,
  });
  const { reg, ctx, spent } = capped(5, http);

  await assert.rejects(reg.call('x_followers_list', { user: '12' }, ctx));
  assert.ok(Math.abs(spent() - UNIT) < 1e-9);
  mock.assertDone();
  await mock.close();
});

test('COST-3/INT-2: a page nobody answered for keeps its whole reservation', async () => {
  const http: EndpointInvoker = {
    send: () => Promise.reject(new XError('network', 'Request timed out.')),
  };
  const { reg, ctx, spent } = capped(5, http);
  await assert.rejects(reg.call('x_followers_list', { user: '12', max_results: 100 }, ctx));
  assert.ok(Math.abs(spent() - 100 * UNIT) < 1e-9);
});
