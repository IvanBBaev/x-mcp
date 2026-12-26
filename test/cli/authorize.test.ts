// Tests for the `x-mcp-ai authorize` PKCE flow (T-204, src/cli/authorize.ts).
// Cases: AUTH-13 (CSRF state strictly verified, one-shot 127.0.0.1 listener, bounded
// timeout, secrets never echoed) and AUTH-16 (--manual no-browser mode, browser-launch
// failure falls back to manual instructions) — docs/07-corner-cases.md §2, docs/04 §4.3.
//
// Everything runs over fakes injected through AuthorizeDeps: an in-memory loopback
// listener, a fake token endpoint, a scripted stdin, and the shared deterministic
// clock/random/token-store helpers. No socket is opened, no real time passes — except in
// the final "production adapters" section, which exercises the exported fetch/node:http/
// readline adapters over strictly local resources (a MockAgent dispatcher, a one-shot
// 127.0.0.1 ephemeral-port server, a child process with a piped stdin) and the browser
// opener over a fake spawn — no real browser is ever launched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { text as readAll } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import { parseConfig } from '../../src/core/config.js';
import { createLogger } from '../../src/core/log.js';
import { POLICY_PRESETS, resolvePolicy } from '../../src/core/policy.js';
import { composeServer } from '../../src/mcp/compose.js';
import { fakeClock, inMemoryTokenStore, mockHttp, userContextEnv } from '../helpers/index.js';
import type { ExpectedUser } from '../../src/core/accountpin.js';
import type { Random, Sleep, TokenStore } from '../../src/core/ports.js';
import {
  CALLBACK_PATH,
  DEFAULT_MANUAL_REDIRECT_PORT,
  DEFAULT_SCOPES,
  DEFAULT_TOKEN_URL,
  LOOPBACK_HOST,
  createAuthorizeCli,
  createFetchTokenExchangeHttp,
  createAccountLookup,
  createNodeLoopbackListen,
  createSystemBrowserOpener,
  scopesForPolicy,
  type AuthorizeDeps,
  type BrowserProcess,
  type BrowserSpawn,
  type LoopbackListen,
  type LoopbackRequest,
  type TokenEndpointResponse,
  type TokenExchangeHttp,
} from '../../src/cli/authorize.js';

// --- Local fakes (this file only — test/cli has no shared helpers by design) -----------

/** Deterministic Random whose successive `bytes()` calls differ (verifier ≠ state). */
function seqRandom(): Random {
  let counter = 0;
  return {
    float: () => 0.5,
    uuid: () => '00000000-0000-4000-8000-000000000000',
    bytes: (n) => {
      counter += 1;
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) out[i] = (i * 7 + counter * 13) & 0xff;
      return out;
    },
  };
}

/** A sleep that never resolves — the callback timeout never fires unless a test wants it. */
const neverSleep: Sleep = () => new Promise<void>(() => undefined);

/** A sleep that resolves immediately — the timeout branch wins the race at once. */
const instantSleep: Sleep = () => Promise.resolve();

interface Delivered {
  status: number;
  body: string;
}

/** In-memory loopback listener: records bindings, lets tests inject callback requests. */
function fakeLoopback(assignedPort = 49152) {
  let handler: ((request: LoopbackRequest) => void) | null = null;
  let closeCount = 0;
  const bindings: { host: string; port: number }[] = [];
  const listen: LoopbackListen = (host, port, onRequest) => {
    bindings.push({ host, port });
    handler = onRequest;
    return Promise.resolve({
      port: port === 0 ? assignedPort : port,
      close: () => {
        closeCount += 1;
        return Promise.resolve();
      },
    });
  };
  const deliver = (url: string): Delivered => {
    assert.ok(handler !== null, 'listener was never started');
    const result: Delivered = { status: -1, body: '' };
    handler({
      url,
      respond: (status, body) => {
        result.status = status;
        result.body = body;
      },
    });
    return result;
  };
  return { listen, deliver, bindings, closeCount: () => closeCount };
}

interface ExchangeCall {
  url: string;
  form: Record<string, string>;
  headers: Record<string, string>;
}

/** Fake token endpoint: records every exchange call, answers with a canned result. */
function fakeExchange(result: TokenEndpointResponse | Error) {
  const calls: ExchangeCall[] = [];
  const http: TokenExchangeHttp = (url, form, headers) => {
    calls.push({ url, form: { ...form }, headers: { ...headers } });
    if (result instanceof Error) return Promise.reject(result);
    return Promise.resolve(result);
  };
  return { http, calls };
}

function okTokenResponse(): TokenEndpointResponse {
  return {
    status: 200,
    body: {
      token_type: 'bearer',
      access_token: 'at-secret-1',
      refresh_token: 'rt-secret-1',
      expires_in: 7200,
      scope: 'tweet.read users.read offline.access',
    },
  };
}

interface Bag {
  deps: AuthorizeDeps;
  out: string[];
  errs: string[];
  loopback: ReturnType<typeof fakeLoopback>;
  exchange: ReturnType<typeof fakeExchange>;
  store: ReturnType<typeof inMemoryTokenStore>;
  clock: ReturnType<typeof fakeClock>;
}

function makeDeps(
  opts: { exchange?: TokenEndpointResponse | Error; sleep?: Sleep; clientId?: string } = {},
): Bag {
  const out: string[] = [];
  const errs: string[] = [];
  const loopback = fakeLoopback();
  const exchange = fakeExchange(opts.exchange ?? okTokenResponse());
  const store = inMemoryTokenStore();
  const clock = fakeClock();
  const deps: AuthorizeDeps = {
    oauth: { clientId: opts.clientId ?? 'client-abc' },
    policyScopes: () => assert.fail('the policy set is read only with --scopes policy'),
    tokenStore: store,
    http: exchange.http,
    random: seqRandom(),
    clock,
    sleep: opts.sleep ?? neverSleep,
    listen: loopback.listen,
    readLine: () => Promise.resolve(''),
    stdout: (line) => {
      out.push(line);
    },
    stderr: (line) => {
      errs.push(line);
    },
  };
  return { deps, out, errs, loopback, exchange, store, clock };
}

function stateOf(authorizationUrl: string): string {
  const state = new URL(authorizationUrl).searchParams.get('state');
  assert.ok(state !== null && state !== '', 'authorization URL carries a state');
  return state;
}

/** A "browser" that immediately hits the callback with the CORRECT state + given code. */
function completingBrowser(bag: Bag, code = 'good-code') {
  const urls: string[] = [];
  const responses: Delivered[] = [];
  return {
    urls,
    responses,
    open: (url: string): Promise<boolean> => {
      urls.push(url);
      responses.push(
        bag.loopback.deliver(
          `${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(url))}&code=${code}`,
        ),
      );
      return Promise.resolve(true);
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// --- Happy path (listener flow) --------------------------------------------------------

test('happy path: callback with matching state → code exchanged once, tokens persisted through the port, exit 0', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  const code = await cli([]);
  assert.equal(code, 0);

  // The listener bound 127.0.0.1 with an ephemeral port request, and was closed exactly once.
  assert.deepEqual(bag.loopback.bindings, [{ host: '127.0.0.1', port: 0 }]);
  assert.equal(bag.loopback.closeCount(), 1);

  // Exactly one exchange, carrying the code, the verifier, and the exact redirect_uri.
  assert.equal(bag.exchange.calls.length, 1);
  const call = bag.exchange.calls[0];
  assert.ok(call);
  assert.equal(call.url, DEFAULT_TOKEN_URL);
  assert.equal(call.form.grant_type, 'authorization_code');
  assert.equal(call.form.code, 'good-code');
  assert.equal(call.form.client_id, 'client-abc');
  assert.equal(call.form.redirect_uri, `http://127.0.0.1:49152${CALLBACK_PATH}`);
  assert.ok((call.form.code_verifier ?? '').length >= 43, 'RFC 7636 verifier length');
  // Public PKCE client: no Basic auth header without a client secret.
  assert.equal(call.headers.authorization, undefined);

  // The pair went through the TokenStore port, stamped by the injected clock.
  assert.equal(bag.store.persistCount(), 1);
  const pair = await bag.store.load();
  assert.ok(pair);
  assert.equal(pair.access_token, 'at-secret-1');
  assert.equal(pair.refresh_token, 'rt-secret-1');
  assert.equal(pair.expires_in, 7200);
  assert.equal(pair.obtained_at, bag.clock.now());

  // Success is reported, with granted scopes shown verbatim.
  assert.ok(bag.out.some((l) => l.includes('Authorization complete')));
  assert.ok(bag.out.some((l) => l.includes('tweet.read users.read offline.access')));
  assert.equal(bag.errs.length, 0);
});

test('AUTH-13: PKCE S256 — authorization URL carries base64url(sha256(verifier)), never the verifier', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });
  assert.equal(await cli([]), 0);

  const authUrl = browser.urls[0];
  assert.ok(authUrl);
  const params = new URL(authUrl).searchParams;
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('code_challenge_method'), 'S256');

  const verifier = bag.exchange.calls[0]?.form.code_verifier;
  assert.ok(verifier);
  const expectedChallenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  assert.equal(params.get('code_challenge'), expectedChallenge);
  assert.notEqual(params.get('state'), verifier, 'state and verifier are independent');
  assert.ok(!authUrl.includes(verifier), 'verifier never appears in the authorization URL');
});

test('AUTH-13: no secret ever reaches stdout, stderr, or the browser success page', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });
  assert.equal(await cli([]), 0);

  const verifier = bag.exchange.calls[0]?.form.code_verifier;
  assert.ok(verifier);
  const page = browser.responses[0];
  assert.ok(page);
  assert.equal(page.status, 200);
  const secrets = ['at-secret-1', 'rt-secret-1', 'good-code', verifier];
  for (const secret of secrets) {
    assert.ok(!page.body.includes(secret), `success page must not contain ${secret.slice(0, 8)}…`);
    for (const line of [...bag.out, ...bag.errs]) {
      assert.ok(!line.includes(secret), `output must not contain ${secret.slice(0, 8)}…`);
    }
  }
});

// --- AUTH-13: CSRF state verification --------------------------------------------------

test('AUTH-13: a callback with a foreign state is refused and never exchanged; the wait runs on to its timeout', async () => {
  const bag = makeDeps({ sleep: instantSleep });
  let page: Delivered | undefined;
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (): Promise<boolean> => {
      page = bag.loopback.deliver(`${CALLBACK_PATH}?state=not-the-state&code=evil-code`);
      bag.loopback.deliver(`${CALLBACK_PATH}?code=evil-code`); // no state at all
      return Promise.resolve(true);
    },
  });

  const code = await cli([]);
  assert.equal(code, 1);

  assert.ok(page);
  assert.equal(page.status, 400);
  assert.ok(!page.body.includes('not-the-state'), 'received state is not echoed back');
  assert.equal(bag.exchange.calls.length, 0, 'the code is NEVER exchanged on state mismatch');
  assert.equal(bag.store.persistCount(), 0, 'nothing is persisted');
  assert.equal(bag.loopback.closeCount(), 1, 'listener is shut down');
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\] timed out/);
  assert.equal(bag.errs.filter((l) => l.includes('state')).length, 1, 'reported once');
  assert.ok(!stderrText.includes('evil-code'), 'attacker-supplied code is not echoed');
  assert.ok(!stderrText.includes('not-the-state'), 'attacker-supplied state is not echoed');
});

test('AUTH-13: forged callbacks cannot end the sign-in — the real redirect after them still lands', async () => {
  const bag = makeDeps();
  const statuses: number[] = [];
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      for (const query of [
        'error=access_denied',
        'error=access_denied&state=forged',
        'code=evil-code&state=forged',
        `code=good-code&state=${encodeURIComponent(stateOf(url))}`,
      ]) {
        statuses.push(bag.loopback.deliver(`${CALLBACK_PATH}?${query}`).status);
      }
      return Promise.resolve(true);
    },
  });

  assert.equal(await cli([]), 0);
  assert.deepEqual(statuses, [400, 400, 400, 200]);
  assert.deepEqual(
    bag.exchange.calls.map((c) => c.form.code),
    ['good-code'],
  );
  assert.equal(bag.store.persistCount(), 1);
});

test('AUTH-13: provider error callback (access_denied) is reported without an exchange', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      bag.loopback.deliver(
        `${CALLBACK_PATH}?error=access_denied&state=${encodeURIComponent(stateOf(url))}`,
      );
      return Promise.resolve(true);
    },
  });
  assert.equal(await cli([]), 1);
  assert.equal(bag.exchange.calls.length, 0);
  assert.equal(bag.store.persistCount(), 0);
  assert.match(bag.errs.join('\n'), /access_denied/);
});

// --- AUTH-13: one-shot listener + bounded lifetime --------------------------------------

test('AUTH-13: the listener is one-shot — a second callback is refused and not exchanged', async () => {
  const bag = makeDeps();
  let second: Delivered | undefined;
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      const query = `${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(url))}&code=good-code`;
      bag.loopback.deliver(query);
      second = bag.loopback.deliver(query); // replayed callback
      return Promise.resolve(true);
    },
  });

  assert.equal(await cli([]), 0);
  assert.ok(second);
  assert.equal(second.status, 410, 'second request is refused');
  assert.equal(bag.exchange.calls.length, 1, 'the code is exchanged exactly once');
  assert.equal(bag.store.persistCount(), 1);
});

test('AUTH-13: a non-callback path (favicon probe) gets 404 and does not consume the one shot', async () => {
  const bag = makeDeps();
  let probe: Delivered | undefined;
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      probe = bag.loopback.deliver('/favicon.ico');
      bag.loopback.deliver(
        `${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(url))}&code=good-code`,
      );
      return Promise.resolve(true);
    },
  });
  assert.equal(await cli([]), 0);
  assert.ok(probe);
  assert.equal(probe.status, 404);
  assert.equal(bag.store.persistCount(), 1, 'the real callback still lands');
});

test('AUTH-13: no callback before the timeout → listener closed, exit 1, manual mode suggested', async () => {
  const bag = makeDeps({ sleep: instantSleep }); // the timeout branch wins immediately
  const cli = createAuthorizeCli(bag.deps);

  assert.equal(await cli([]), 1);
  assert.equal(bag.loopback.closeCount(), 1, 'the capture window is closed');
  assert.equal(bag.exchange.calls.length, 0);
  assert.equal(bag.store.persistCount(), 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /timed out/);
  assert.match(stderrText, /--manual/);
});

// --- AUTH-16: browser launch failure + manual mode --------------------------------------

test('AUTH-16: browser launch failure falls back to manual instructions instead of hanging', async () => {
  const bag = makeDeps();
  let seenUrl = '';
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      seenUrl = url;
      return Promise.reject(new Error('spawn xdg-open ENOENT'));
    },
  });

  const done = cli([]);
  await tick(); // let the flow print, fail the launch, and start waiting
  bag.loopback.deliver(
    `${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(seenUrl))}&code=good-code`,
  );
  assert.equal(await done, 0, 'the flow still completes via the printed URL');
  assert.match(bag.errs.join('\n'), /--manual/, 'fallback instructions were printed');
  assert.equal(bag.store.persistCount(), 1);
});

test('AUTH-16: --manual round-trip — full redirect URL pasted back, no listener opened', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: (): Promise<string> => {
      const urlLine = bag.out.find((l) => l.includes('authorize?'));
      assert.ok(urlLine, 'the authorization URL was printed before the prompt');
      const state = stateOf(urlLine.trim());
      return Promise.resolve(
        `http://127.0.0.1:${String(DEFAULT_MANUAL_REDIRECT_PORT)}${CALLBACK_PATH}?state=${encodeURIComponent(state)}&code=manual-code-1`,
      );
    },
  });

  assert.equal(await cli(['--manual']), 0);
  assert.equal(bag.loopback.bindings.length, 0, 'NO listener is opened in manual mode');
  assert.equal(bag.exchange.calls.length, 1);
  const call = bag.exchange.calls[0];
  assert.ok(call);
  assert.equal(call.form.code, 'manual-code-1');
  assert.equal(
    call.form.redirect_uri,
    `http://127.0.0.1:${String(DEFAULT_MANUAL_REDIRECT_PORT)}${CALLBACK_PATH}`,
  );
  assert.equal(bag.store.persistCount(), 1);
  assert.ok(bag.out.some((l) => l.includes('Authorization complete')));
});

test('AUTH-16 + AUTH-13: --manual still verifies state — a stale/foreign URL is rejected', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: () =>
      Promise.resolve(
        `http://127.0.0.1:${String(DEFAULT_MANUAL_REDIRECT_PORT)}${CALLBACK_PATH}?state=stale-state&code=stolen-code`,
      ),
  });

  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0, 'the pasted code is never exchanged');
  assert.equal(bag.store.persistCount(), 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /state/);
  assert.ok(!stderrText.includes('stolen-code'), 'the pasted code is not echoed');
});

test('AUTH-16: --manual rejects a bare code because state cannot be verified', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: () => Promise.resolve('just-a-bare-authorization-code'),
  });
  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  assert.equal(bag.store.persistCount(), 0);
  assert.match(bag.errs.join('\n'), /state/);
});

// --- Exchange failure taxonomy ----------------------------------------------------------

test('exchange failure: invalid_grant maps to a non-retryable [auth] error; nothing persisted', async () => {
  const bag = makeDeps({ exchange: { status: 400, body: { error: 'invalid_grant' } } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  assert.equal(bag.store.persistCount(), 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /invalid_grant/);
});

test('exchange failure: invalid_client points the operator at the client credentials', async () => {
  const bag = makeDeps({ exchange: { status: 401, body: { error: 'invalid_client' } } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /X_MCP_CLIENT_ID/);
  assert.equal(bag.store.persistCount(), 0);
});

test('exchange failure: a 5xx maps to [api] with the status, without echoing the body', async () => {
  const bag = makeDeps({ exchange: { status: 503, body: '<html>upstream oops</html>' } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[api\]/);
  assert.match(stderrText, /503/);
  assert.ok(!stderrText.includes('upstream oops'), 'response body text is never echoed');
  assert.equal(bag.store.persistCount(), 0);
});

test('exchange failure: a transport error maps to [network]; nothing persisted', async () => {
  const bag = makeDeps({ exchange: new Error('connect ECONNREFUSED 104.244.42.1:443') });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  assert.match(bag.errs.join('\n'), /\[network\]/);
  assert.equal(bag.store.persistCount(), 0);
});

test('exchange failure: HTTP 200 without an access_token maps to [api] unexpected shape', async () => {
  const bag = makeDeps({ exchange: { status: 200, body: { token_type: 'bearer' } } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[api\]/);
  assert.match(stderrText, /access_token/);
  assert.equal(bag.store.persistCount(), 0);
});

// --- Persist-before-success ordering ----------------------------------------------------

test('exit 0 implies persisted: a TokenStore.persist failure fails the run with no success line', async () => {
  const bag = makeDeps();
  const failingStore: TokenStore = {
    load: () => Promise.resolve(null),
    persist: () => Promise.reject(new Error('EACCES: permission denied')),
    withLock: (fn) => fn(),
  };
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({
    ...bag.deps,
    tokenStore: failingStore,
    openBrowser: browser.open,
  });

  assert.equal(await cli([]), 1);
  assert.ok(!bag.out.some((l) => l.includes('Authorization complete')), 'no success line');
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /persist/);
});

test('AUTH-19: the new pair is stored under the refresh lock', async () => {
  const bag = makeDeps();
  let locked = false;
  let persistedLocked: boolean | undefined;
  const store: TokenStore = {
    load: () => Promise.resolve(null),
    persist: () => {
      persistedLocked = locked;
      return Promise.resolve();
    },
    withLock: async (fn) => {
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
      }
    },
  };
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, tokenStore: store, openBrowser: browser.open });
  assert.equal(await cli([]), 0);
  assert.equal(persistedLocked, true);
});

test('AUTH-21: authorize says X keeps one grant per app and user before the browser opens', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  let shown: string[] = [];
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url) => {
      shown = [...bag.out];
      return browser.open(url);
    },
  });
  assert.equal(await cli([]), 0);
  assert.match(shown[0] ?? '', /one active sign-in per app and account.*same client id/);
  assert.equal(bag.out.filter((l) => l.includes('one active sign-in')).length, 1);
});

test('AUTH-21: --manual says it too, before the URL and the paste prompt', async () => {
  const bag = makeDeps();
  let shown: string[] = [];
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: () => {
      shown = [...bag.out];
      return Promise.resolve('');
    },
  });
  assert.equal(await cli(['--manual']), 1);
  const notice = shown.findIndex((l) => l.includes('one active sign-in per app and account'));
  assert.equal(notice, 0);
  assert.ok(shown.findIndex((l) => l.includes('authorize?')) > notice);
});

// --- Argument and configuration handling ------------------------------------------------

const ACCOUNT = { id: '42', username: 'some_user' };

test('AUTH-20: authorize names the account, after the tokens are stored and without the token', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const asked: [string, number][] = [];
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: browser.open,
    lookUpAccount: (token) => {
      asked.push([token, bag.store.persistCount()]);
      return Promise.resolve(ACCOUNT);
    },
  });
  assert.equal(await cli([]), 0);
  assert.deepEqual(asked, [['at-secret-1', 1]], 'asked once, after the persist');
  assert.match(bag.out.at(-1) ?? '', /^Signed in as @some_user\. .*x-mcp-ai revoke/);
  assert.ok(![...bag.out, ...bag.errs].join('\n').includes('at-secret-1'));
});

test('AUTH-20: a lookup that fails or finds nothing leaves the sign-in successful', async () => {
  for (const lookUpAccount of [
    () => Promise.resolve(undefined),
    () => Promise.reject(new Error('foreign text')),
  ]) {
    const bag = makeDeps();
    const cli = createAuthorizeCli({
      ...bag.deps,
      openBrowser: completingBrowser(bag).open,
      lookUpAccount,
    });
    assert.equal(await cli([]), 0);
    assert.equal(bag.store.persistCount(), 1);
    assert.match(bag.out.at(-1) ?? '', /did not say which account this is; `x_auth_status`/);
    assert.ok(!bag.out.join('\n').includes('foreign text'));
    assert.deepEqual(bag.errs, []);
  }
});

test('AUTH-20: nothing is looked up when the tokens could not be stored', async () => {
  const bag = makeDeps();
  const failing: TokenStore = {
    ...bag.store,
    withLock: (fn) => fn(),
    persist: () => Promise.reject(new Error('EACCES')),
  };
  let asked = 0;
  const cli = createAuthorizeCli({
    ...bag.deps,
    tokenStore: failing,
    openBrowser: completingBrowser(bag).open,
    lookUpAccount: () => {
      asked += 1;
      return Promise.resolve(ACCOUNT);
    },
  });
  assert.equal(await cli([]), 1);
  assert.equal(asked, 0);
});

test('AUTH-20: createAccountLookup sends one GET /2/users/me and accepts only a well-formed id and handle', async () => {
  const mock = mockHttp();
  const lines: string[] = [];
  const clock = fakeClock(0);
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line), clock });
  const lookUp = createAccountLookup('https://api.x.com', mock.dispatcher, { logger, clock });
  const me = { path: '/2/users/me', method: 'GET' };
  mock.pool
    .intercept({ ...me, headers: { authorization: 'Bearer at-secret-1' } })
    .reply(200, { data: { id: '42', username: 'some_user' } });
  assert.deepEqual(await lookUp('at-secret-1'), ACCOUNT);

  const unusable: [number, string][] = [
    [200, JSON.stringify({ data: { id: '42', username: 'evil\u001b[2Jtext' } })],
    [200, JSON.stringify({ data: { id: '42', username: 7 } })],
    [200, JSON.stringify({ data: { username: 'some_user' } })],
    [200, JSON.stringify({ data: { id: '42\n', username: 'some_user' } })],
    [200, JSON.stringify({ errors: [] })],
    [200, 'null'],
    [200, '<html>'],
    [302, ''],
    [403, JSON.stringify({ data: { id: '42', username: 'some_user' } })],
  ];
  for (const [status, body] of unusable) {
    mock.pool.intercept(me).reply(status, body);
    assert.equal(await lookUp('at-secret-1'), undefined, `${String(status)} ${body}`);
  }
  mock.pool.intercept(me).replyWithError(new Error('socket hang up'));
  assert.equal(await lookUp('at-secret-1'), undefined);

  const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(records.length, 11, 'one line per request');
  assert.equal(records[0]?.path, '/2/users/me');
  assert.equal(records.at(-1)?.outcome, 'network');
  assert.ok(!/at-secret-1|some_user/.test(lines.join('\n')), 'neither token nor handle is logged');
});

test('PIN-1: authorize stores the account beside the token it has just stored', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: completingBrowser(bag).open,
    lookUpAccount: () => Promise.resolve(ACCOUNT),
  });
  assert.equal(await cli([]), 0);
  assert.equal(bag.store.persistCount(), 2);
  const stored = await bag.store.load();
  assert.equal(stored?.access_token, 'at-secret-1');
  assert.deepEqual(stored.account, ACCOUNT);
  assert.deepEqual(bag.errs, []);
});

test('AUTH-24: authorize records the granted scopes in the same write as the account', async () => {
  const withScope = (scope: string | undefined): TokenEndpointResponse => {
    const reply = okTokenResponse();
    return { ...reply, body: { ...(reply.body as object), scope } };
  };
  const cases: [TokenEndpointResponse, readonly string[] | undefined][] = [
    [okTokenResponse(), ['tweet.read', 'users.read', 'offline.access']],
    [withScope(undefined), undefined],
    [withScope('tweet.read bad\u001b[2J'), undefined],
  ];
  for (const [exchange, scopes] of cases) {
    const bag = makeDeps({ exchange });
    const cli = createAuthorizeCli({
      ...bag.deps,
      openBrowser: completingBrowser(bag).open,
      lookUpAccount: () => Promise.resolve(ACCOUNT),
    });
    assert.equal(await cli([]), 0);
    assert.equal(bag.store.persistCount(), 2);
    const stored = await bag.store.load();
    assert.deepEqual(stored?.account, ACCOUNT);
    assert.deepEqual(stored.scopes, scopes);
    assert.equal(Object.hasOwn(stored, 'scopes'), scopes !== undefined);
  }
});

test('AUTH-24: without an account nothing is recorded, so the file stays version 1', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: completingBrowser(bag).open,
    lookUpAccount: () => Promise.resolve(undefined),
  });
  assert.equal(await cli([]), 0);
  assert.equal(bag.store.persistCount(), 1);
  assert.equal((await bag.store.load())?.scopes, undefined);
});

test('PIN-1: a pair another process stored in between is not labelled', async () => {
  const bag = makeDeps();
  const other = { access_token: 'other-pair', obtained_at: 1, expires_in: 7200 };
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: completingBrowser(bag).open,
    lookUpAccount: () => {
      bag.store.seed(other);
      return Promise.resolve(ACCOUNT);
    },
  });
  assert.equal(await cli([]), 0);
  assert.deepEqual(await bag.store.load(), other);
  assert.match(bag.errs.join('\n'), /account could not be recorded beside the token/);
});

test('PIN-1: a failed second write leaves the sign-in stored and successful', async () => {
  const bag = makeDeps();
  let writes = 0;
  const cli = createAuthorizeCli({
    ...bag.deps,
    tokenStore: {
      ...bag.store,
      persist: (pair) => {
        writes += 1;
        return writes === 1 ? bag.store.persist(pair) : Promise.reject(new Error('ENOSPC'));
      },
    },
    openBrowser: completingBrowser(bag).open,
    lookUpAccount: () => Promise.resolve(ACCOUNT),
  });
  assert.equal(await cli([]), 0);
  assert.equal(writes, 2);
  assert.equal((await bag.store.load())?.account, undefined);
  assert.match(bag.errs.join('\n'), /could not be recorded .*The sign-in itself is stored/);
  assert.match(bag.out.at(-1) ?? '', /^Signed in as @some_user\./);
});

test('PIN-6: authorize warns when it signed in another account than X_MCP_EXPECT_USER', async () => {
  const cases: [ExpectedUser, RegExp | undefined][] = [
    [{ kind: 'id', id: '42' }, undefined],
    [{ kind: 'handle', handle: 'Some_User' }, undefined],
    [
      { kind: 'id', id: '43' },
      /expects account id 43, but this sign-in is @some_user \(id 42\): the server will refuse/,
    ],
  ];
  for (const [expectUser, warning] of cases) {
    const bag = makeDeps();
    const cli = createAuthorizeCli({
      ...bag.deps,
      openBrowser: completingBrowser(bag).open,
      lookUpAccount: () => Promise.resolve(ACCOUNT),
      expectUser,
    });
    assert.equal(await cli([]), 0);
    if (warning === undefined) assert.deepEqual(bag.errs, []);
    else assert.match(bag.errs.join('\n'), warning);
  }
});

test('args: --port pins the listener port and the redirect_uri', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli(['--port', '51234']), 0);
  assert.deepEqual(bag.loopback.bindings, [{ host: '127.0.0.1', port: 51234 }]);
  assert.equal(bag.exchange.calls[0]?.form.redirect_uri, `http://127.0.0.1:51234${CALLBACK_PATH}`);
});

// --- AUTH-22: `--scopes policy` ------------------------------------------------------------

const SCOPE_LINE = /^Requesting only the scopes the active policy needs: (.+)$/;

/** The composed registry under `env`, and the set `--scopes policy` derives from it. */
function policySet(env: Record<string, string>): readonly string[] {
  const config = parseConfig(userContextEnv(env));
  const { registry } = composeServer(config, { tokens: inMemoryTokenStore(null) });
  return scopesForPolicy(registry.all(), resolvePolicy(config.policy));
}

test('AUTH-22: without --scopes the authorization URL is byte-identical to the one before the flag', async () => {
  const bag = makeDeps();
  await createAuthorizeCli(bag.deps)(['--manual']);
  // Captured from the build before the flag existed, with the same Random.
  assert.equal(
    bag.out.find((l) => l.includes('authorize?'))?.trim(),
    'https://x.com/i/oauth2/authorize?response_type=code&client_id=client-abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A8371%2Fcallback&scope=tweet.read+tweet.write+tweet.moderate.write+users.read+follows.read+follows.write+like.read+like.write+list.read+list.write+bookmark.read+bookmark.write+dm.read+dm.write+mute.read+mute.write+block.read+block.write+space.read+media.write+offline.access&state=GiEoLzY9REtSWWBnbnV8g4qRmJ-mrbS7wsnQ197l7PM&code_challenge=iWv_H_8nnnY9rc_ZlIVLUsQZd3VSF-3UC2y7lyi2tiQ&code_challenge_method=S256',
  );
  assert.ok(!bag.out.some((l) => SCOPE_LINE.test(l)));
});

test('AUTH-22: --scopes policy requests exactly the policy set and prints it before the link, in both flows', async () => {
  const scopes = ['users.read', 'offline.access'] as const;
  for (const rest of [
    ['--scopes', 'policy'],
    ['--manual', '--scopes=policy'],
  ]) {
    const bag = makeDeps();
    const cli = createAuthorizeCli({
      ...bag.deps,
      policyScopes: () => scopes,
      openBrowser: completingBrowser(bag).open,
    });
    // The pasted answer of `--manual` is empty, so that run ends in a refusal; the link is out.
    assert.equal(await cli(rest), rest.includes('--manual') ? 1 : 0);
    const link = bag.out.findIndex((l) => l.includes('authorize?'));
    const said = bag.out.findIndex((l) => SCOPE_LINE.test(l));
    assert.ok(said >= 0 && said < link, bag.out.join('\n'));
    assert.equal(SCOPE_LINE.exec(bag.out[said] ?? '')?.[1], scopes.join(' '));
    assert.equal(new URL((bag.out[link] ?? '').trim()).searchParams.get('scope'), scopes.join(' '));
  }
});

test('AUTH-22: any other --scopes value is a usage error, with no link and no listener', async () => {
  for (const [rest, message] of [
    [['--scopes'], /missing value for --scopes/],
    [['--scopes='], /invalid --scopes value ""/],
    [['--scopes', 'all'], /invalid --scopes value "all" \(expected "policy"\)/],
    [['--scopes', '--manual'], /invalid --scopes value "--manual"/],
  ] as const) {
    const bag = makeDeps();
    assert.equal(await createAuthorizeCli(bag.deps)(rest), 1);
    assert.match(bag.errs.join('\n'), message);
    assert.match(bag.errs.join('\n'), /usage: .*\[--scopes policy\]/);
    assert.deepEqual(bag.out, []);
    assert.equal(bag.loopback.bindings.length, 0);
  }
});

test('AUTH-22: the set comes from the scopes the registered tools declare, per policy', () => {
  const readOnly = [
    'tweet.read',
    'users.read',
    'follows.read',
    'offline.access',
    'list.read',
    'bookmark.read',
    'media.write',
  ];
  assert.deepEqual(policySet({}), readOnly);
  assert.deepEqual(
    policySet({ X_MCP_POLICY_ALLOW: 'read:dm' }).toSorted(),
    [...readOnly, 'dm.read'].toSorted(),
  );

  const config = parseConfig(userContextEnv());
  const tools = composeServer(config, { tokens: inMemoryTokenStore(null) }).registry.all();
  for (const preset of POLICY_PRESETS) {
    const policy = resolvePolicy({ preset });
    const scopes = scopesForPolicy(tools, policy);
    for (const tool of tools) {
      if (!policy.cells.has(tool.policy)) continue;
      for (const scope of tool.scopes) assert.ok(scopes.includes(scope), `${tool.name}: ${scope}`);
    }
    // Narrower than the default, never beside it.
    assert.ok(scopes.length < DEFAULT_SCOPES.length);
    for (const scope of scopes) assert.ok(DEFAULT_SCOPES.includes(scope), scope);
  }
});

test('AUTH-22: with every cell denied the sign-in still asks for what it needs itself', () => {
  assert.deepEqual(scopesForPolicy([], resolvePolicy({ preset: 'read-only' })), [
    'tweet.read',
    'users.read',
    'offline.access',
  ]);
});

test('AUTH-22: the shipped command reads the policy from the environment', async () => {
  const entry = fileURLToPath(new URL('../../src/index.js', import.meta.url));
  const child = spawn(process.execPath, [entry, 'authorize', '--manual', '--scopes', 'policy'], {
    env: {
      ...userContextEnv({ X_MCP_POLICY_ALLOW: 'read:dm' }),
      X_MCP_TOKEN_FILE: '/nonexistent/x-mcp-tokens.json',
      PATH: process.env.PATH ?? '',
    },
  });
  // An empty pasted line: the run ends before any exchange, store access or request.
  child.stdin.end('\n');
  const exit = once(child, 'exit');
  const [stdout, stderr] = await Promise.all([readAll(child.stdout), readAll(child.stderr)]);
  assert.deepEqual(await exit, [1, null], stderr);
  const scopes = policySet({ X_MCP_POLICY_ALLOW: 'read:dm' });
  assert.ok(scopes.includes('dm.read'));
  assert.ok(stdout.includes(`the active policy needs: ${scopes.join(' ')}\n`), stdout);
  assert.ok(stdout.includes(`scope=${scopes.join('+')}&`), stdout);
});

test('args: an unknown flag prints usage and exits 1 without ever binding a listener', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli(bag.deps);

  assert.equal(await cli(['--frobnicate']), 1);
  assert.equal(bag.loopback.bindings.length, 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /unknown argument/);
  assert.match(stderrText, /usage: x-mcp-ai authorize/);
});

test('config: a missing client id fails fast with a [validation] error before any listener', async () => {
  const bag = makeDeps({ clientId: '' });
  const cli = createAuthorizeCli(bag.deps);

  assert.equal(await cli([]), 1);
  assert.equal(bag.loopback.bindings.length, 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[validation\]/);
  assert.match(stderrText, /X_MCP_CLIENT_ID/);
});

test('config: a client secret switches the exchange to HTTP Basic without leaking it', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({
    ...bag.deps,
    oauth: { clientId: 'client-abc', clientSecret: 'shh-secret' },
    openBrowser: browser.open,
  });

  assert.equal(await cli([]), 0);
  const auth = bag.exchange.calls[0]?.headers.authorization;
  assert.ok(auth);
  assert.equal(auth, `Basic ${Buffer.from('client-abc:shh-secret').toString('base64')}`);
  for (const line of [...bag.out, ...bag.errs]) {
    assert.ok(!line.includes('shh-secret'), 'client secret never reaches output');
  }
});

test('args: --port=<n> inline form pins the listener port like the two-token form', async () => {
  const bag = makeDeps();
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli(['--port=51235']), 0);
  assert.deepEqual(bag.loopback.bindings, [{ host: '127.0.0.1', port: 51235 }]);
  assert.equal(bag.exchange.calls[0]?.form.redirect_uri, `http://127.0.0.1:51235${CALLBACK_PATH}`);
});

test('args: --port without a value prints usage and exits 1', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli(bag.deps);

  assert.equal(await cli(['--port']), 1);
  assert.equal(bag.loopback.bindings.length, 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /missing value for --port/);
  assert.match(stderrText, /usage: x-mcp-ai authorize/);
});

test('args: non-numeric, out-of-range, and overflowing --port values are all rejected', async () => {
  // Three parse rejections: regex failure, > 65535, and a digit string so long that
  // Number() overflows to Infinity (the Number.isInteger guard).
  for (const value of ['abc', '70000', '9'.repeat(400)]) {
    const bag = makeDeps();
    const cli = createAuthorizeCli(bag.deps);
    assert.equal(await cli([`--port=${value}`]), 1);
    assert.equal(bag.loopback.bindings.length, 0, 'no listener for a rejected value');
    const stderrText = bag.errs.join('\n');
    assert.match(stderrText, /invalid --port value/);
    assert.match(stderrText, /usage: x-mcp-ai authorize/);
  }
});

// --- Listener flow: bind failure, malformed requests, code-less callbacks ---------------

test('a loopback bind failure maps to [validation] pointing at --port/--manual', async () => {
  const bag = makeDeps();
  const failingListen: LoopbackListen = () =>
    Promise.reject(new Error('listen EADDRINUSE: address already in use 127.0.0.1:51234'));
  const cli = createAuthorizeCli({ ...bag.deps, listen: failingListen });

  assert.equal(await cli(['--port', '51234']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[validation\]/);
  assert.match(stderrText, /could not bind the loopback callback listener/);
  assert.match(stderrText, /--manual/);
});

test('AUTH-13: a request whose target does not even parse gets 404 without consuming the shot', async () => {
  const bag = makeDeps();
  let probe: Delivered | undefined;
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      // `new URL('http://[bad', base)` throws — the request is treated like any non-callback path.
      probe = bag.loopback.deliver('http://[bad');
      bag.loopback.deliver(
        `${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(url))}&code=good-code`,
      );
      return Promise.resolve(true);
    },
  });
  assert.equal(await cli([]), 0);
  assert.ok(probe);
  assert.equal(probe.status, 404);
  assert.equal(bag.store.persistCount(), 1, 'the real callback still lands');
});

test('AUTH-13: a callback with a matching state but no code is rejected without an exchange', async () => {
  const bag = makeDeps();
  let page: Delivered | undefined;
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      page = bag.loopback.deliver(`${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(url))}`);
      return Promise.resolve(true);
    },
  });

  assert.equal(await cli([]), 1);
  assert.ok(page);
  assert.equal(page.status, 400);
  assert.equal(bag.exchange.calls.length, 0);
  assert.equal(bag.store.persistCount(), 0);
  assert.match(bag.errs.join('\n'), /carried no authorization code/);
});

test('AUTH-13: a callback with an EMPTY code is rejected the same way', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    openBrowser: (url): Promise<boolean> => {
      bag.loopback.deliver(`${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(url))}&code=`);
      return Promise.resolve(true);
    },
  });

  assert.equal(await cli([]), 1);
  assert.equal(bag.exchange.calls.length, 0);
  assert.match(bag.errs.join('\n'), /carried no authorization code/);
});

// --- Failure reporting for non-XError throws --------------------------------------------

test('an unexpected Error surfaces as [api] unexpected failure with its message', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: () => Promise.reject(new Error('stdin closed unexpectedly')),
  });

  assert.equal(await cli(['--manual']), 1);
  assert.match(bag.errs.join('\n'), /\[api\] unexpected failure — stdin closed unexpectedly/);
});

test('an unexpected non-Error throw is stringified into the [api] failure line', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the non-Error arm is the point
    readLine: () => Promise.reject('raw-string-rejection'),
  });

  assert.equal(await cli(['--manual']), 1);
  assert.match(bag.errs.join('\n'), /\[api\] unexpected failure — raw-string-rejection/);
});

// --- AUTH-16: manual-flow input variants -------------------------------------------------

test('AUTH-16: --manual with an empty paste fails with [validation] and exchanges nothing', async () => {
  const bag = makeDeps(); // the default scripted readLine answers ''
  const cli = createAuthorizeCli(bag.deps);

  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[validation\]/);
  assert.match(stderrText, /no redirect URL was provided/);
});

test('AUTH-16: a pasted `?error=...` query string is accepted as input and reported as refusal', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: () => Promise.resolve('?error=access_denied'),
  });

  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /access_denied/);
});

test('AUTH-16: a pasted query string with a matching state but an empty code is rejected', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: (): Promise<string> => {
      const urlLine = bag.out.find((l) => l.includes('authorize?'));
      assert.ok(urlLine, 'the authorization URL was printed before the prompt');
      // Raw query-string form, no leading `?` — also accepted (AUTH-16).
      return Promise.resolve(`state=${encodeURIComponent(stateOf(urlLine.trim()))}&code=`);
    },
  });

  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  assert.match(bag.errs.join('\n'), /carries no authorization code/);
});

test('AUTH-16: a pasted query string carrying only the state is rejected for its missing code', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: (): Promise<string> => {
      const urlLine = bag.out.find((l) => l.includes('authorize?'));
      assert.ok(urlLine, 'the authorization URL was printed before the prompt');
      return Promise.resolve(`state=${encodeURIComponent(stateOf(urlLine.trim()))}`);
    },
  });

  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  assert.match(bag.errs.join('\n'), /carries no authorization code/);
});

test('AUTH-16: a pasted query string without code/state/error is not parseable input', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: () => Promise.resolve('foo=bar&baz=1'),
  });

  assert.equal(await cli(['--manual']), 1);
  assert.equal(bag.exchange.calls.length, 0);
  assert.match(bag.errs.join('\n'), /could not parse the pasted value/);
});

test('AUTH-16: --manual --port=0 falls back to the nominal manual redirect port', async () => {
  const bag = makeDeps();
  const cli = createAuthorizeCli({
    ...bag.deps,
    readLine: (): Promise<string> => {
      const urlLine = bag.out.find((l) => l.includes('authorize?'));
      assert.ok(urlLine, 'the authorization URL was printed before the prompt');
      const state = stateOf(urlLine.trim());
      // `?`-prefixed query-string paste — the third accepted input shape (AUTH-16).
      return Promise.resolve(`?state=${encodeURIComponent(state)}&code=manual-qs-code`);
    },
  });

  assert.equal(await cli(['--manual', '--port=0']), 0);
  assert.equal(bag.loopback.bindings.length, 0, 'NO listener is opened in manual mode');
  const call = bag.exchange.calls[0];
  assert.ok(call);
  assert.equal(call.form.code, 'manual-qs-code');
  assert.equal(
    call.form.redirect_uri,
    `http://127.0.0.1:${String(DEFAULT_MANUAL_REDIRECT_PORT)}${CALLBACK_PATH}`,
  );
  assert.equal(bag.store.persistCount(), 1);
});

// --- Exchange failure taxonomy: remaining arms ------------------------------------------

test('exchange failure: a bare 401 without an OAuth error code still maps to invalid_client', async () => {
  const bag = makeDeps({ exchange: { status: 401, body: '<html>nope</html>' } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /X_MCP_CLIENT_ID/);
  assert.ok(!stderrText.includes('nope'), 'response body text is never echoed');
});

test('exchange failure: an unrecognized OAuth error code is reported as a refusal, sanitized', async () => {
  // The code fails the machine-token shape check, so it is REPLACED, never interpolated.
  const bag = makeDeps({ exchange: { status: 400, body: { error: 'bad code <script>' } } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[auth\]/);
  assert.match(stderrText, /token exchange was refused \(unknown_error\)/);
  assert.ok(!stderrText.includes('<script>'), 'the raw code never enters the message');
});

test('exchange failure: a 4xx with a non-string error field maps to [api] unexpected status', async () => {
  const bag = makeDeps({ exchange: { status: 418, body: { error: 123 } } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[api\]/);
  assert.match(stderrText, /unexpected HTTP 418/);
});

// --- Token response shape: remaining arms ------------------------------------------------

test('exchange: HTTP 200 with a non-JSON body maps to [api] missing-JSON-body', async () => {
  const bag = makeDeps({ exchange: { status: 200, body: 'plain text, not JSON' } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  assert.match(bag.errs.join('\n'), /without a JSON body/);
  assert.equal(bag.store.persistCount(), 0);
});

test('exchange: a minimal body (access_token only) succeeds with notes, assuming nothing', async () => {
  const bag = makeDeps({ exchange: { status: 200, body: { access_token: 'at-min-1' } } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 0);
  const pair = await bag.store.load();
  assert.ok(pair);
  assert.equal(pair.access_token, 'at-min-1');
  assert.equal(pair.refresh_token, undefined, 'no refresh token is fabricated');
  // AUTH-11: no default lifetime is assumed — unknown disables eager refresh.
  assert.ok(Number.isNaN(pair.expires_in), 'the lifetime stays unknown');
  const stdoutText = bag.out.join('\n');
  assert.match(stdoutText, /no usable expires_in/);
  assert.match(stdoutText, /first 401 after it expires triggers the refresh/);
  assert.ok(!stdoutText.includes('assuming'), 'no assumed lifetime is announced');
  assert.match(stdoutText, /no refresh_token was issued/);
  assert.ok(!stdoutText.includes('Granted scopes'), 'no scope line without a scope');
});

test('exchange: empty refresh_token/scope and a non-positive expires_in are all dropped', async () => {
  const bag = makeDeps({
    exchange: {
      status: 200,
      body: { access_token: 'at-deg-1', refresh_token: '', expires_in: -5, scope: '' },
    },
  });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 0);
  const pair = await bag.store.load();
  assert.ok(pair);
  assert.equal(pair.refresh_token, undefined);
  assert.ok(Number.isNaN(pair.expires_in)); // AUTH-11: unknown, never a default
  assert.ok(!bag.out.some((l) => l.includes('Granted scopes')));
});

test('exchange: a non-finite expires_in and a non-string scope are dropped too', async () => {
  const bag = makeDeps({
    exchange: {
      status: 200,
      body: { access_token: 'at-nf-1', expires_in: Number.POSITIVE_INFINITY, scope: 42 },
    },
  });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 0);
  const pair = await bag.store.load();
  assert.ok(pair);
  assert.ok(Number.isNaN(pair.expires_in)); // AUTH-11: unknown, never a default
  assert.ok(!bag.out.some((l) => l.includes('Granted scopes')));
});

// --- Production adapters (real fetch/node:http/readline, strictly local) -----------------

test('createFetchTokenExchangeHttp: posts the form, parses JSON, tolerates empty and non-JSON bodies', async () => {
  const mock = mockHttp();
  const http = createFetchTokenExchangeHttp(mock.dispatcher);

  // 1. JSON body, with the exact wire-format form and headers pinned by the matcher.
  mock.pool
    .intercept({
      path: '/2/oauth2/token',
      method: 'POST',
      headers: {
        authorization: 'Basic Zm9vOmJhcg==',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=authorization_code&code=code-1',
    })
    .reply(200, { access_token: 'at-fetch-1' });
  const okResponse = await http(
    DEFAULT_TOKEN_URL,
    { grant_type: 'authorization_code', code: 'code-1' },
    { authorization: 'Basic Zm9vOmJhcg==' },
  );
  assert.equal(okResponse.status, 200);
  assert.deepEqual(okResponse.body, { access_token: 'at-fetch-1' });

  // 2. Empty body → undefined (NET-1 tolerant parse).
  mock.pool.intercept({ path: '/2/oauth2/token', method: 'POST' }).reply(204, '');
  const emptyResponse = await http(DEFAULT_TOKEN_URL, {}, {});
  assert.equal(emptyResponse.status, 204);
  assert.equal(emptyResponse.body, undefined);

  // 3. Non-JSON body → the raw text, never a throw.
  mock.pool.intercept({ path: '/2/oauth2/token', method: 'POST' }).reply(502, '<html>bad</html>');
  const rawResponse = await http(DEFAULT_TOKEN_URL, {}, {});
  assert.equal(rawResponse.status, 502);
  assert.equal(rawResponse.body, '<html>bad</html>');

  mock.assertDone();
  await mock.close();
});

test('AUTH-14: createFetchTokenExchangeHttp does not follow a 3xx — the code and verifier never chase Location', async () => {
  const mock = mockHttp();
  const http = createFetchTokenExchangeHttp(mock.dispatcher);
  // One interceptor per status: a followed redirect would need a second request to the
  // Location host, which — net connect disabled — would reject instead of resolving.
  for (const status of [301, 302, 307, 308]) {
    mock.pool
      .intercept({ path: '/2/oauth2/token', method: 'POST' })
      .reply(status, '', { headers: { location: 'https://evil.example/token' } });
  }
  for (const status of [301, 302, 307, 308]) {
    const response = await http(
      DEFAULT_TOKEN_URL,
      { grant_type: 'authorization_code', code: 'code-1', code_verifier: 'verifier-1' },
      { authorization: 'Basic Zm9vOmJhcg==' },
    );
    assert.equal(response.status, status);
  }
  mock.assertDone();
  await mock.close();
});

test('AUTH-14: a 3xx token-exchange response fails the run as [api]; nothing persisted', async () => {
  const bag = makeDeps({ exchange: { status: 307, body: undefined } });
  const browser = completingBrowser(bag);
  const cli = createAuthorizeCli({ ...bag.deps, openBrowser: browser.open });

  assert.equal(await cli([]), 1);
  const stderrText = bag.errs.join('\n');
  assert.match(stderrText, /\[api\]/);
  assert.match(stderrText, /307/);
  assert.equal(bag.store.persistCount(), 0);
});

test('createFetchTokenExchangeHttp: without a dispatcher, a transport failure rejects raw', async () => {
  // No dispatcher → the default-dispatcher arm; an unparseable URL rejects inside fetch
  // itself, before any network I/O.
  const http = createFetchTokenExchangeHttp();
  await assert.rejects(http('http://', {}, {}));
});

test('createNodeLoopbackListen: binds 127.0.0.1 on an ephemeral port and serves one response', async () => {
  const listen = createNodeLoopbackListen();
  const seen: string[] = [];
  const server = await listen(LOOPBACK_HOST, 0, (request) => {
    seen.push(request.url);
    request.respond(200, 'adapter says hello');
  });
  try {
    assert.ok(server.port > 0, 'an ephemeral port was actually assigned');
    const response = await fetch(
      `http://${LOOPBACK_HOST}:${String(server.port)}${CALLBACK_PATH}?probe=1`,
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'adapter says hello');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(seen, [`${CALLBACK_PATH}?probe=1`]);
  } finally {
    await server.close();
  }
});

test('createStdinReadLine: prompts on stdout and resolves the first stdin line', async () => {
  // The reader talks to the REAL process.stdin, so it runs in a child process with a
  // piped stdin. The module URL is handed over as an argument — portable on Windows,
  // where a bare path would not be a valid ESM specifier.
  const moduleHref = new URL('../../src/cli/authorize.js', import.meta.url).href;
  const script = [
    'const { createStdinReadLine } = await import(process.argv[1]);',
    "const answer = await createStdinReadLine()('Redirect URL: ');",
    "process.stdout.write('ANSWER:' + answer);",
  ].join('\n');

  const child = spawn(process.execPath, ['--input-type=module', '-e', script, moduleHref], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin.write('  https://127.0.0.1/cb?code=x  \n');
  child.stdin.end();

  const exitCode = await new Promise<number | null>((resolve) => child.once('close', resolve));
  assert.equal(exitCode, 0, `child failed: ${stderr}`);
  assert.ok(stdout.includes('Redirect URL: '), 'the prompt reached stdout');
  assert.ok(stdout.includes('ANSWER:  https://127.0.0.1/cb?code=x  '), 'the raw line came back');
});

// --- createSystemBrowserOpener (AUTH-16) over a fake spawn ------------------------------

const OPEN_URL =
  'https://x.com/i/oauth2/authorize?response_type=code&client_id=cid&state=st-1&code_challenge=cc-1&code_challenge_method=S256';

interface SpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: { stdio: 'ignore'; detached: boolean };
}

/**
 * Fake spawn: records every call and hands back an EventEmitter child whose fate the
 * `script` decides on the next tick (`'hang'` = never exits, never errors).
 */
function fakeSpawn(script: { exitCode: number | null } | { error: string } | 'hang'): {
  readonly spawn: BrowserSpawn;
  readonly calls: SpawnCall[];
  unrefCount(): number;
} {
  const calls: SpawnCall[] = [];
  let unrefs = 0;
  const spawn: BrowserSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => {
      if (script === 'hang') return;
      if ('error' in script) {
        child.emit('error', Object.assign(new Error(script.error), { code: 'ENOENT' }));
      } else {
        child.emit('exit', script.exitCode);
      }
    });
    const proc: BrowserProcess = Object.assign(child, {
      unref: () => {
        unrefs += 1;
      },
    });
    return proc;
  };
  return { spawn, calls, unrefCount: () => unrefs };
}

const GRAPHICAL_ENV = { DISPLAY: ':0' };

test('AUTH-16: createSystemBrowserOpener — opener ENOENT resolves false (manual fallback)', async () => {
  const fake = fakeSpawn({ error: 'spawn xdg-open ENOENT' });
  const open = createSystemBrowserOpener({
    spawn: fake.spawn,
    platform: 'linux',
    env: GRAPHICAL_ENV,
  });
  assert.equal(await open(OPEN_URL), false);
  assert.equal(fake.calls.length, 1);
});

test('AUTH-16: createSystemBrowserOpener — a non-zero opener exit resolves false', async () => {
  const fake = fakeSpawn({ exitCode: 3 });
  const open = createSystemBrowserOpener({
    spawn: fake.spawn,
    platform: 'linux',
    env: GRAPHICAL_ENV,
  });
  assert.equal(await open(OPEN_URL), false);
});

test("AUTH-16: createSystemBrowserOpener — exit 0 resolves true; detached, unref'd, stdio ignored", async () => {
  const fake = fakeSpawn({ exitCode: 0 });
  const open = createSystemBrowserOpener({
    spawn: fake.spawn,
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
  });
  assert.equal(await open(OPEN_URL), true);
  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.command, 'xdg-open');
  assert.deepEqual(call.args, [OPEN_URL]);
  assert.deepEqual(call.options, { stdio: 'ignore', detached: true });
  assert.equal(fake.unrefCount(), 1, 'the opener never holds the CLI process open');
});

test('AUTH-16: createSystemBrowserOpener — an opener still running after the grace counts as launched', async () => {
  const fake = fakeSpawn('hang');
  const open = createSystemBrowserOpener({
    spawn: fake.spawn,
    platform: 'linux',
    env: GRAPHICAL_ENV,
    graceMs: 5,
  });
  assert.equal(await open(OPEN_URL), true, 'bounded — resolves instead of hanging');
});

test('AUTH-16: createSystemBrowserOpener — a synchronous spawn throw resolves false', async () => {
  const open = createSystemBrowserOpener({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
    platform: 'darwin',
  });
  assert.equal(await open(OPEN_URL), false);
});

test('AUTH-16: createSystemBrowserOpener — headless linux (no DISPLAY/WAYLAND_DISPLAY) resolves false without spawning', async () => {
  const fake = fakeSpawn({ exitCode: 0 });
  const open = createSystemBrowserOpener({
    spawn: fake.spawn,
    platform: 'linux',
    env: { DISPLAY: '', PATH: '/usr/bin' },
  });
  assert.equal(await open(OPEN_URL), false);
  assert.equal(fake.calls.length, 0, 'nothing was spawned');
});

test('AUTH-16: createSystemBrowserOpener — an SSH session resolves false without spawning, even with a DISPLAY', async () => {
  for (const sshVar of ['SSH_CONNECTION', 'SSH_TTY']) {
    const fake = fakeSpawn({ exitCode: 0 });
    const open = createSystemBrowserOpener({
      spawn: fake.spawn,
      platform: 'linux',
      env: { DISPLAY: 'localhost:10.0', [sshVar]: '10.0.0.1 51234 10.0.0.2 22' },
    });
    assert.equal(await open(OPEN_URL), false, sshVar);
    assert.equal(fake.calls.length, 0, `${sshVar}: nothing was spawned`);
  }
});

test('AUTH-16: createSystemBrowserOpener — darwin runs `open` with the URL as one argv element', async () => {
  const fake = fakeSpawn({ exitCode: 0 });
  // darwin needs no DISPLAY, and this is a local (non-SSH) session: no regression from the
  // darwin SSH check below — a plain local macOS run still launches the browser.
  const open = createSystemBrowserOpener({ spawn: fake.spawn, platform: 'darwin', env: {} });
  assert.equal(await open(OPEN_URL), true);
  assert.deepEqual(
    fake.calls.map((c) => [c.command, ...c.args]),
    [['open', OPEN_URL]],
  );
});

test('AUTH-16: createSystemBrowserOpener — an SSH session on darwin resolves false without spawning', async () => {
  // Over SSH to a Mac, `open` would launch a browser on the remote machine's own screen —
  // unreachable by the SSH user — and the loopback redirect could never reach this process's
  // listener either. Previously darwin had no SSH check at all (unlike the xdg-open branch);
  // this pins the fix.
  for (const sshVar of ['SSH_CONNECTION', 'SSH_TTY']) {
    const fake = fakeSpawn({ exitCode: 0 });
    const open = createSystemBrowserOpener({
      spawn: fake.spawn,
      platform: 'darwin',
      env: { [sshVar]: '10.0.0.1 51234 10.0.0.2 22' },
    });
    assert.equal(await open(OPEN_URL), false, sshVar);
    assert.equal(fake.calls.length, 0, `${sshVar}: nothing was spawned`);
  }
});

test('AUTH-16 + AUTH-13: createSystemBrowserOpener — win32 uses rundll32, the `&`-laden URL intact in one argv element', async () => {
  const fake = fakeSpawn({ exitCode: 0 });
  const open = createSystemBrowserOpener({ spawn: fake.spawn, platform: 'win32', env: {} });
  assert.equal(await open(OPEN_URL), true);
  const call = fake.calls[0];
  assert.ok(call);
  assert.equal(call.command, 'rundll32');
  assert.deepEqual(call.args, ['url.dll,FileProtocolHandler', OPEN_URL]);
  // AUTH-13 argv clause: the URL on argv carries only state + code_challenge.
  const onArgv = new URL(call.args[1] ?? '');
  assert.equal(onArgv.searchParams.get('state'), 'st-1');
  assert.equal(onArgv.searchParams.has('code'), false);
  assert.equal(onArgv.searchParams.has('code_verifier'), false);
});
