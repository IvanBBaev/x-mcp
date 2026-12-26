// Tests for the auth/session tools (T-120). The tools are composition-root tools (INT-6):
// they read injected `AuthToolDeps`, not the frozen `ToolContext`. So each test builds fake
// deps — a fake `AuthSessionProvider` and a fake rate-limit tracker — calls `createAuthTools`,
// then drives the built handlers directly.
//
// The `x_auth_status` user-mode test exercises the real `getMe` me-enrichment path over the
// global-fetch mock (mirroring smoke.test.ts): the snapshot omits the handle, so the handler
// calls `/2/users/me` and fills it in.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuthTools } from '../../src/tools/auth.js';
import type { AuthSessionInfo, AuthToolDeps } from '../../src/tools/auth.js';
import type { AnyToolDef, EndpointInvoker, ToolContext } from '../../src/core/tooldef.js';
import { createRateLimitTracker } from '../../src/api/ratelimit.js';
import type { RateLimitStatus, RateLimitTracker } from '../../src/api/ratelimit.js';
import { createHttpClient } from '../../src/api/http.js';

import { makePorts, fakeRandom, fakeSleep, mockHttp, loadFixture } from '../helpers/index.js';

// The agent-facing shape `x_auth_status` returns in `data` (structural view for assertions).
interface AuthStatusData {
  readonly auth_mode: string;
  readonly token_store: string;
  readonly base_url_override?: string;
  readonly scopes: readonly string[];
  readonly availability: readonly string[];
  readonly policy: { readonly preset: string; readonly cells: Record<string, boolean> };
  readonly me?: { readonly id: string; readonly handle?: string };
  readonly api_version?: string;
  readonly note?: string;
}

/** Find a built tool by its public name, failing loudly when absent. */
function getTool(tools: readonly AnyToolDef[], name: string): AnyToolDef {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} should be registered`);
  return tool;
}

/** A fake `AuthSessionProvider` returning a fixed snapshot. */
function fakeDeps(
  info: AuthSessionInfo,
  status: RateLimitStatus,
  apiVersion?: string,
): AuthToolDeps {
  return {
    session: { snapshot: () => info },
    rateLimit: { status: () => status, apiVersion: () => apiVersion },
  };
}

/** A tracker status with a single tracked bucket/window, for the rate-limit test. */
const SAMPLE_RATE_LIMIT: RateLimitStatus = {
  buckets: [
    {
      key: 'tweets#user',
      windows: [
        {
          kind: 'standard',
          limit: 900,
          remaining: 42,
          reset_at: '2026-07-23T12:00:00.000Z',
          seconds_until_reset: 120,
          exhausted: false,
        },
      ],
    },
  ],
};

/** An `EndpointInvoker` that must never be called (app-only / local paths make no request). */
const NO_HTTP: EndpointInvoker = {
  send: () => {
    throw new Error('handler must not make an API call in this path');
  },
};

test('x_auth_status (user mode) surfaces the session and enriches the handle via /2/users/me', async () => {
  const info: AuthSessionInfo = {
    authMode: 'user',
    me: { id: '9' }, // handle omitted → the handler enriches it from /2/users/me
    scopes: ['users.read', 'tweet.read'],
    availability: ['app+user', 'user-only'],
    policy: { preset: 'default-write', cells: { 'read:account': true, 'write:content': true } },
    tokenStore: 'file',
  };
  const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));

  const mock = mockHttp();
  mock.pool
    .intercept({ path: /^\/2\/users\/me/, method: 'GET' })
    .reply(200, loadFixture<{ data: { id: string; username: string } }>('auth/me.json'));
  const http = createHttpClient({
    sleep: fakeSleep().fn,
    random: fakeRandom(),
    dispatcher: mock.dispatcher,
  });
  const ctx: ToolContext = { ports: makePorts(), http };

  const result = await getTool(tools, 'x_auth_status').handler({}, ctx);
  const data = result.data as AuthStatusData;

  assert.equal(data.auth_mode, 'user');
  assert.deepEqual(data.me, { id: '9', handle: 'me_handle' });
  assert.deepEqual(data.scopes, ['tweet.read', 'users.read']); // sorted
  assert.deepEqual(data.availability, ['app+user', 'user-only']);
  assert.equal(data.policy.preset, 'default-write');
  assert.equal(data.policy.cells['read:account'], true);
  assert.equal(data.note, undefined); // user mode carries no degradation note
  assert.equal(data.token_store, 'file');
  // T6: the summary — the part that survives into a transcript — leads with the account.
  assert.equal(result.summary, 'auth: user @me_handle');

  mock.assertDone();
  await mock.close();
});

const APP_ONLY_INFO: AuthSessionInfo = {
  authMode: 'app-only',
  scopes: [],
  availability: ['app+user'],
  policy: { preset: 'read-only', cells: { 'read:account': true } },
  tokenStore: 'env',
};

async function appOnlyReport(apiVersion?: string): Promise<AuthStatusData> {
  const tools = createAuthTools(fakeDeps(APP_ONLY_INFO, SAMPLE_RATE_LIMIT, apiVersion));
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };
  return (await getTool(tools, 'x_auth_status').handler({}, ctx)).data as AuthStatusData;
}

test('DRIFT-8: x_auth_status reports the last seen API version and warns only when it is newer', async () => {
  const none = await appOnlyReport();
  assert.ok(!('api_version' in none));

  for (const known of ['2.175', '2.99', '1.999']) {
    const data = await appOnlyReport(known);
    assert.equal(data.api_version, known);
    assert.equal(data.note, none.note);
  }

  const newer = await appOnlyReport('2.176');
  assert.equal(newer.api_version, '2.176');
  // The warning is added to the AUTH-15 note, not written over it.
  assert.ok(newer.note?.startsWith(`${none.note ?? ''} Warning: `));
  assert.match(newer.note ?? '', /API version 2\.176; .* checked against 2\.175/);
});

test("DRIFT-8: the status call's own /2/users/me response already counts as seen", async () => {
  const info: AuthSessionInfo = { ...APP_ONLY_INFO, authMode: 'user', me: { id: '9' } };
  const tracker = createRateLimitTracker({ now: () => 0 });
  const tools = createAuthTools({ session: { snapshot: () => info }, rateLimit: tracker });
  const mock = mockHttp();
  mock.pool
    .intercept({ path: /^\/2\/users\/me/, method: 'GET' })
    .reply(200, loadFixture<object>('auth/me.json'), { headers: { 'api-version': '2.180' } });
  const http = createHttpClient({
    sleep: fakeSleep().fn,
    random: fakeRandom(),
    dispatcher: mock.dispatcher,
    onResponse: (status, headers) => tracker.record('users#user', headers, status),
  });

  const result = await getTool(tools, 'x_auth_status').handler({}, { ports: makePorts(), http });
  const data = result.data as AuthStatusData;
  assert.equal(data.api_version, '2.180');
  assert.match(data.note ?? '', /^Warning: X served API version 2\.180/);
  await mock.close();
});

test('x_auth_status (app-only mode) omits `me` and adds the AUTH-15 degradation note', async () => {
  const info: AuthSessionInfo = {
    authMode: 'app-only',
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'read-only', cells: { 'read:account': true } },
    tokenStore: 'env',
  };
  const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

  const result = await getTool(tools, 'x_auth_status').handler({}, ctx);
  const data = result.data as AuthStatusData;

  assert.equal(data.auth_mode, 'app-only');
  assert.equal(data.me, undefined); // no authenticated user under app-only
  assert.equal(typeof data.note, 'string');
  assert.match(data.note ?? '', /app-only/);
  assert.deepEqual(data.scopes, []);
  // T17: the app-only bearer arrives on the environment, and the report says so rather
  // than leaving the backend blank.
  assert.equal(data.token_store, 'env');
  assert.equal(result.summary, 'auth: app-only (no acting account)');
});

// --- docs/04 T6: the acting account leads the summary (T-320 F10) ----------------------
//
// One profile per process fixes the account for the session, so the defence against a
// wrong-account write is making the account cheap to CHECK. `data.me` alone is not enough:
// the summary is what survives compaction into a transcript.

test('T6: a user-mode summary whose handle cannot be resolved still pins the identity', async () => {
  const info: AuthSessionInfo = {
    authMode: 'user',
    me: { id: '9' }, // no handle in the snapshot…
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'default-write', cells: { 'read:account': true } },
    tokenStore: 'file',
  };
  const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));

  // …and /2/users/me fails, so the AUTH-15 best-effort enrichment gives up (never throws).
  const mock = mockHttp();
  mock.pool.intercept({ path: /^\/2\/users\/me/, method: 'GET' }).reply(503, {});
  const http = createHttpClient({
    sleep: fakeSleep().fn,
    random: fakeRandom(),
    dispatcher: mock.dispatcher,
  });
  const ctx: ToolContext = { ports: makePorts(), http };

  const result = await getTool(tools, 'x_auth_status').handler({}, ctx);
  assert.deepEqual((result.data as AuthStatusData).me, { id: '9' });
  // The id is a worse label than a handle but an unambiguous one — better than a summary
  // that says nothing about WHICH account the next write would hit.
  assert.equal(result.summary, 'auth: user id 9');

  await mock.close();
});

test('T6: a user-mode session with no `me` at all says so instead of implying an account', async () => {
  const info: AuthSessionInfo = {
    authMode: 'user',
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'default-write', cells: { 'read:account': true } },
    tokenStore: 'keychain',
  };
  const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

  const result = await getTool(tools, 'x_auth_status').handler({}, ctx);
  assert.equal((result.data as AuthStatusData).me, undefined);
  assert.equal(result.summary, 'auth: user (account unresolved)');
});

// --- docs/04 T1/T17: the BACKEND is reported; the path and the perms are not ------------

test('token_store names the backend and the report never carries a filesystem path', async () => {
  for (const backend of ['env', 'file', 'keychain'] as const) {
    const info: AuthSessionInfo = {
      authMode: 'app-only',
      scopes: [],
      availability: ['app+user'],
      policy: { preset: 'read-only', cells: { 'read:account': true } },
      tokenStore: backend,
    };
    const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));
    const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

    const result = await getTool(tools, 'x_auth_status').handler({}, ctx);
    assert.equal((result.data as AuthStatusData).token_store, backend);

    // The path and the permission bits belong to `doctor`, not to a tool whose output lands
    // in the model's context: an absolute token path carries the operator's account name and
    // home layout (docs/12), and a mode read once at composition time would be reported as
    // current long after it stopped being true. The key set is pinned exactly, so a later
    // "just add the path, it's useful" fails here rather than shipping.
    assert.deepEqual(Object.keys(result.data as object).sort(), [
      'auth_mode',
      'availability',
      'note',
      'policy',
      'scopes',
      'token_store',
    ]);
  }
});

// --- CFG-7: a non-default API host is disclosed to the AGENT, not only to the operator ---

test('base_url_override is absent on the real API and present when overridden', async () => {
  const base: AuthSessionInfo = {
    authMode: 'app-only',
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'read-only', cells: { 'read:account': true } },
    tokenStore: 'env',
  };
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

  // Against api.x.com the field is ABSENT rather than echoing a constant on every call.
  const plain = await getTool(
    createAuthTools(fakeDeps(base, SAMPLE_RATE_LIMIT)),
    'x_auth_status',
  ).handler({}, ctx);
  assert.equal((plain.data as AuthStatusData).base_url_override, undefined);
  assert.equal(Object.hasOwn(plain.data as object, 'base_url_override'), false);

  // Under an override the agent can see that "X" is some other host before it drafts a DM
  // there. The startup banner already told the operator; this is the other half (CFG-7).
  const proxied = await getTool(
    createAuthTools(
      fakeDeps({ ...base, baseUrlOverride: 'https://proxy.example' }, SAMPLE_RATE_LIMIT),
    ),
    'x_auth_status',
  ).handler({}, ctx);
  assert.equal((proxied.data as AuthStatusData).base_url_override, 'https://proxy.example');
});

test('x_rate_limit_status returns the tracker status verbatim', async () => {
  const info: AuthSessionInfo = {
    authMode: 'user',
    me: { id: '9', handle: 'me_handle' },
    scopes: ['users.read'],
    availability: ['app+user'],
    policy: { preset: 'default-write', cells: { 'read:account': true } },
    tokenStore: 'keychain',
  };
  const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

  const result = await getTool(tools, 'x_rate_limit_status').handler({}, ctx);
  const status = result.data as RateLimitStatus;

  assert.deepEqual(status, SAMPLE_RATE_LIMIT);
  const window = status.buckets[0]?.windows[0];
  assert.equal(window?.remaining, 42);
  assert.equal(window?.limit, 900);
  assert.equal(window?.exhausted, false);
  assert.equal(result.summary, 'rate-limit: 1 bucket(s) tracked');
});

test('a snapshot that already carries the handle is used verbatim — no /2/users/me call', async () => {
  const info: AuthSessionInfo = {
    authMode: 'user',
    me: { id: '9', handle: 'preset_handle' }, // handle known at composition time
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'default-write', cells: { 'read:account': true } },
    tokenStore: 'file',
  };
  const tools = createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT));
  // NO_HTTP proves the short-circuit: with the handle already in the snapshot the handler
  // must not spend a request (or a rate-limit hit, or a failure risk) on enrichment.
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

  const result = await getTool(tools, 'x_auth_status').handler({}, ctx);
  assert.deepEqual((result.data as AuthStatusData).me, { id: '9', handle: 'preset_handle' });
  assert.equal(result.summary, 'auth: user @preset_handle');
});

test('F-4a: x_auth_status is priced r:user only when it will call /2/users/me', () => {
  const base = {
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'default-write', cells: { 'read:account': true } },
    tokenStore: 'file',
  } satisfies Omit<AuthSessionInfo, 'authMode' | 'me'>;
  const costOf = (info: AuthSessionInfo): unknown => {
    const { cost } = getTool(createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT)), 'x_auth_status');
    assert.equal(typeof cost, 'function');
    return typeof cost === 'function' ? cost({}) : cost;
  };
  // The handle is unknown, so the handler enriches it via GET /2/users/me — not an Owned Read.
  assert.deepEqual(costOf({ ...base, authMode: 'user', me: { id: '9' } }), { class: 'r:user' });
  // Every other path reads the snapshot only and makes no X call.
  assert.deepEqual(costOf({ ...base, authMode: 'user', me: { id: '9', handle: 'h' } }), {
    class: 'local',
  });
  assert.deepEqual(costOf({ ...base, authMode: 'user' }), { class: 'local' });
  assert.deepEqual(costOf({ ...base, authMode: 'app-only' }), { class: 'local' });
});

test('F-4a: a handle fetched once is cached — the next call is local and sends nothing', async () => {
  const info: AuthSessionInfo = {
    authMode: 'user',
    me: { id: '9' },
    scopes: [],
    availability: ['app+user'],
    policy: { preset: 'default-write', cells: { 'read:account': true } },
    tokenStore: 'file',
  };
  const tool = getTool(createAuthTools(fakeDeps(info, SAMPLE_RATE_LIMIT)), 'x_auth_status');
  const costNow = (): unknown => (typeof tool.cost === 'function' ? tool.cost({}) : tool.cost);

  const mock = mockHttp();
  mock.pool
    .intercept({ path: /^\/2\/users\/me/, method: 'GET' })
    .reply(200, loadFixture<{ data: { id: string; username: string } }>('auth/me.json'));
  const http = createHttpClient({
    sleep: fakeSleep().fn,
    random: fakeRandom(),
    dispatcher: mock.dispatcher,
  });
  assert.deepEqual(costNow(), { class: 'r:user' });
  const first = await tool.handler({}, { ports: makePorts(), http });
  assert.equal(first.summary, 'auth: user @me_handle');
  mock.assertDone();
  await mock.close();

  // NO_HTTP proves the second call reuses the cached handle instead of re-fetching it.
  assert.deepEqual(costNow(), { class: 'local' });
  const second = await tool.handler({}, { ports: makePorts(), http: NO_HTTP });
  assert.deepEqual((second.data as AuthStatusData).me, { id: '9', handle: 'me_handle' });
});

// Statically pins the INT-6 dependency contract the integrator (T-130) must satisfy.
test('AuthToolDeps shape is the INT-6 seam createAuthTools consumes', () => {
  const tracker: Pick<RateLimitTracker, 'status' | 'apiVersion'> = {
    status: () => SAMPLE_RATE_LIMIT,
    apiVersion: () => undefined,
  };
  const deps: AuthToolDeps = {
    session: {
      snapshot: (): AuthSessionInfo => ({
        authMode: 'app-only',
        scopes: [],
        availability: [],
        policy: { preset: 'read-only', cells: {} },
        tokenStore: 'env',
      }),
    },
    rateLimit: tracker,
  };
  const tools = createAuthTools(deps);
  assert.deepEqual(
    tools.map((t) => t.name),
    ['x_auth_status', 'x_rate_limit_status'],
  );
});

// --- WRATE-11 (Q70): the operator's write caps -------------------------------------------

test("WRATE-11: x_rate_limit_status adds the guard's own cap reports, and a note when unreadable", async () => {
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };
  const cap = {
    scope: 'total' as const,
    window: 'hour' as const,
    period: '2026-12-26T12',
    limit: 10,
    used: 4,
    remaining: 6,
    resets_at: '2026-12-26T13:00:00.000Z',
  };
  const counts = { period: '', total: 4, by_cell: {}, resets_at: '' };
  const run = async (limits: (typeof cap)[], note?: string) =>
    await getTool(
      createAuthTools({
        ...fakeDeps(APP_ONLY_INFO, SAMPLE_RATE_LIMIT),
        writeRate: {
          snapshot: () => ({
            hour: counts,
            day: counts,
            limits,
            ...(note !== undefined ? { note } : {}),
          }),
        },
      }),
      'x_rate_limit_status',
    ).handler({}, ctx);

  const capped = await run([cap]);
  assert.deepEqual(capped.data, { ...SAMPLE_RATE_LIMIT, write_limits: [cap] });
  assert.equal(capped.summary, 'rate-limit: 1 bucket(s) tracked; 1 local write limit(s)');
  assert.equal(((await run([cap], 'stale')).data as { note?: string }).note, 'stale');

  // Count-only mode has no cap to report: the result is the one without a guard.
  const countOnly = await run([], 'stale');
  assert.equal(JSON.stringify(countOnly.data), JSON.stringify(SAMPLE_RATE_LIMIT));
  assert.equal(countOnly.summary, 'rate-limit: 1 bucket(s) tracked');
});
