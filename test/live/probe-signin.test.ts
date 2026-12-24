// Tests for test/live/harness/probe-signin.ts. UNGATED: this file runs in the normal suite.
//
// The browser and the callback port are faked, X is an undici mock. What matters most is what a
// person could not see during the live run: that every token of the extra sign-in is revoked on
// every way out, and that no token reaches the output.

import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';

import type { LoopbackListen, LoopbackRequest } from '../../src/api/oauth2/signin.js';
import { parseConfig } from '../../src/core/config.js';

import { mockHttp } from '../helpers/index.js';
import { runSignInProbes } from './harness/probe-signin.js';
import { createProber } from './harness/probes.js';
import { LIVE_READ_UNIT_CAP, LIVE_USD_CAP, createLiveSpendGuard } from './harness/spend.js';

interface Reply {
  readonly status?: number;
  readonly body?: unknown;
}

interface Options {
  /** What the person does with each sign-in page, in order; approves when not given. */
  readonly answers?: readonly ('approve' | 'deny' | 'ignore')[];
  /** Overrides by step name; see `stepOf`. */
  readonly replies?: Readonly<Record<string, Reply>>;
  readonly account?: string;
}

const ME: Reply = { body: { data: { id: '1', username: 'MyTestbed' } } };
const DENIED: Reply = { status: 401, body: { title: 'Unauthorized' } };
const BROKEN: Reply = { status: 503, body: { title: 'Service Unavailable' } };
const STORED = 'stored-bearer';

/** Names a request by what it does and by the token it carries. */
function stepOf(method: string, path: string, authorization: string, body: string): string {
  const form = new URLSearchParams(body);
  if (path === '/2/oauth2/revoke') return `revoke ${form.get('token') ?? ''}`;
  if (path === '/2/oauth2/token') return form.get('grant_type') ?? '';
  if (path === '/2/users/me') return `me ${authorization.replace('Bearer ', '')}`;
  return `${method} ${path}`;
}

async function run(t: TestContext, options: Options = {}) {
  const mock = mockHttp();
  t.after(() => mock.close());
  const sent: string[] = [];
  const lines: string[] = [];
  const scopes: string[] = [];
  const waits: { ms: number; keepAlive: boolean }[] = [];
  let revoked = false;
  const usual = (step: string): Reply => {
    if (step.startsWith('revoke ')) {
      revoked ||= step === 'revoke access-1';
      return { body: { revoked: true } };
    }
    if (step === 'authorization_code') {
      return {
        body: {
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          token_type: 'bearer',
          expires_in: 7200,
          scope: scopes.at(-1),
        },
      };
    }
    if (step === 'refresh_token') return { status: 400, body: { error: 'invalid_grant' } };
    if (step === 'me access-1') return revoked ? DENIED : ME;
    if (step.startsWith('me ')) return ME;
    if (step.includes('/2/media/upload/')) return { body: { data: { id: '55' } } };
    return { status: 418, body: { title: `no route for ${step}` } };
  };
  mock.pool
    .intercept({ path: () => true, method: () => true })
    .reply((request) => {
      const headers = new Headers(request.headers);
      const body = typeof request.body === 'string' ? request.body : '';
      const path = new URL(request.path, 'https://api.x.com').pathname;
      const step = stepOf(request.method, path, headers.get('authorization') ?? '', body);
      sent.push(step);
      const standard = usual(step);
      const reply = options.replies?.[step] ?? standard;
      return {
        statusCode: reply.status ?? 200,
        data: JSON.stringify(reply.body ?? {}),
        responseOptions: { headers: { 'content-type': 'application/json' } },
      };
    })
    .persist();

  let onRequest: ((request: LoopbackRequest) => void) | undefined;
  const listen: LoopbackListen = (_host, port, handler) => {
    onRequest = handler;
    return Promise.resolve({ port, close: () => Promise.resolve() });
  };
  const answers = [...(options.answers ?? [])];
  let ignored = false;
  const openBrowser = (address: string): Promise<boolean> => {
    const url = new URL(address);
    scopes.push(url.searchParams.get('scope') ?? '');
    const answer = answers.shift() ?? 'approve';
    ignored = answer === 'ignore';
    if (!ignored) {
      const query = new URLSearchParams({ state: url.searchParams.get('state') ?? '' });
      if (answer === 'approve') query.set('code', 'c1');
      else query.set('error', 'invalid_scope');
      onRequest?.({ url: `/callback?${query.toString()}`, respond: () => undefined });
    }
    return Promise.resolve(true);
  };

  const guard = createLiveSpendGuard();
  // The stored sign-in stands in as a plain bearer, so that no token file is needed.
  const config = {
    ...parseConfig({ X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' }),
    authMode: 'app-only',
    bearerToken: STORED,
  } as const;
  const log = (line: string): void => void lines.push(line);
  const prober = createProber({ config, guard, log, dispatcher: mock.dispatcher });
  const failure = await runSignInProbes(prober, {
    account: options.account ?? 'mytestbed',
    guard,
    dispatcher: mock.dispatcher,
    listen,
    openBrowser,
    wait: (ms, keepAlive) => {
      waits.push({ ms, keepAlive });
      // The time limit of an answered sign-in never fires here, as in a real run.
      return keepAlive || ignored ? Promise.resolve() : new Promise<void>(() => undefined);
    },
  }).then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );

  const output = [...lines, failure?.message ?? ''].join('\n');
  for (const token of ['access-1', 'refresh-1', 'access-2', 'refresh-2', STORED]) {
    assert.equal(output.includes(token), false, 'a token reached the output');
  }
  return { sent, lines, scopes, waits, guard, failure, output };
}

const UPLOAD_STEPS = [
  'POST /2/media/upload/initialize',
  'POST /2/media/upload/55/append',
  'POST /2/media/upload/55/finalize',
];

test('the sign-in probes upload, then revoke the refresh token and the access token', async (t) => {
  const x = await run(t);
  assert.equal(x.failure, undefined);
  assert.deepEqual(x.sent, [
    'authorization_code',
    'me access-1',
    ...UPLOAD_STEPS,
    'revoke refresh-1',
    'me access-1',
    'refresh_token',
    'revoke access-1',
    'me access-1',
    `me ${STORED}`,
  ]);
  assert.deepEqual(x.scopes, ['tweet.read users.read media offline.access']);
  // Only the settling waits may hold the process; the sign-in time limit may not.
  assert.deepEqual(
    x.waits.map((wait) => wait.keepAlive),
    [false, true, true],
  );
  assert.match(x.output, /granted scopes: tweet\.read users\.read media offline\.access/);
  assert.match(x.output, /revoking the refresh token LEAVES the access token/);
  assert.match(x.output, /refresh with the revoked token: REFUSED 400 — invalid_grant/);
  assert.match(x.output, /access token after it was revoked: REFUSED 401/);
  assert.match(x.output, /the stored sign-in still works/);
});

test('a refused or unanswered media sign-in is a finding, and media.write is tried', async (t) => {
  for (const answer of ['deny', 'ignore'] as const) {
    const x = await run(t, { answers: [answer] });
    assert.equal(x.failure, undefined);
    assert.match(x.output, /sign-in with the media scope: NOT GRANTED/);
    assert.match(x.scopes[1] ?? '', /\bmedia\.write\b/);
    assert.ok(x.sent.includes('revoke access-1'));
  }
});

test('with neither sign-in granted nothing is probed and the run fails', async (t) => {
  const x = await run(t, { answers: ['deny', 'deny'] });
  assert.match(x.failure?.message ?? '', /neither sign-in was granted/);
  assert.deepEqual(x.sent, []);
});

test('a refused upload is a finding, and the tokens are still revoked', async (t) => {
  const x = await run(t, {
    replies: { [UPLOAD_STEPS[0] ?? '']: { status: 403, body: { title: 'Forbidden' } } },
  });
  assert.equal(x.failure, undefined);
  assert.match(x.output, /REFUSED 403/);
  assert.ok(x.sent.includes('revoke refresh-1') && x.sent.includes('revoke access-1'));
});

test('the wrong account or a broken step stops the run, and both tokens are revoked', async (t) => {
  for (const options of [
    { account: 'someone_else' },
    { replies: { [UPLOAD_STEPS[0] ?? '']: BROKEN } },
  ]) {
    const x = await run(t, options);
    assert.ok(x.failure !== undefined);
    assert.deepEqual(x.sent.slice(-2).sort(), ['revoke access-1', 'revoke refresh-1']);
  }
});

test('a pair that a revoked refresh token still buys is revoked as well', async (t) => {
  const x = await run(t, {
    replies: {
      refresh_token: { body: { access_token: 'access-2', refresh_token: 'refresh-2' } },
    },
  });
  assert.equal(x.failure, undefined);
  assert.deepEqual(x.sent.slice(-2).sort(), ['revoke access-2', 'revoke refresh-2']);
});

test('a revocation X does not confirm fails the run and says what to do by hand', async (t) => {
  for (const reply of [BROKEN, { body: { revoked: false } }, { status: 400, body: {} }]) {
    const x = await run(t, { replies: { 'revoke refresh-1': reply } });
    assert.ok(x.failure !== undefined);
    // Tried again on the way out, and the other token does not wait for it.
    assert.equal(x.sent.filter((step) => step === 'revoke refresh-1').length, 2);
    assert.ok(x.sent.includes('revoke access-1'));
    assert.match(x.output, /Connected apps/);
  }
});

test('a stored sign-in that ended with the probe sign-in is reported', async (t) => {
  const x = await run(t, { replies: { [`me ${STORED}`]: DENIED } });
  assert.equal(x.failure, undefined);
  assert.match(x.output, /the stored sign-in no longer works: run `npx x-mcp-ai authorize`/);
});

test('the longest sign-in run fits both live caps, end-of-run summary included', async (t) => {
  const x = await run(t, {
    answers: ['deny'],
    replies: {
      refresh_token: { body: { access_token: 'access-2', refresh_token: 'refresh-2' } },
    },
  });
  assert.equal(x.failure, undefined);
  x.guard.authorize({ tool: 'x_usage_get', units: 1, cost: { class: 'owned' } });
  assert.equal(x.guard.report().unitsUsed, 15);
  assert.ok(x.guard.report().unitsUsed <= LIVE_READ_UNIT_CAP);
  assert.ok(x.guard.report().usdUsed < LIVE_USD_CAP);
});
