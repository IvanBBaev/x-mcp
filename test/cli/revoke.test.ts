// Tests for the `revoke` subcommand (Q17, docs/07 §25 REVOKE-1..5, REVOKE-7). The token store
// and the revocation endpoint are fakes; the store backends' own `clear()` is covered in
// test/api/oauth2/{filestore,keychain}.test.ts (REVOKE-6).

import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_REVOKE_URL, createRevokeCli } from '../../src/cli/revoke.js';
import type { RevokeDeps } from '../../src/cli/revoke.js';
import type { TokenEndpointResponse } from '../../src/cli/authorize.js';
import { authError } from '../../src/core/errors.js';
import type { ClearableTokenStore, TokenPair } from '../../src/core/ports.js';

const AT = 'at-placeholder-1';
const RT = 'rt-placeholder-1';
const CS = 'cs-placeholder-1';

const PAIR: TokenPair = {
  access_token: AT,
  refresh_token: RT,
  obtained_at: 1_000_000,
  expires_in: 7200,
};

interface Request {
  readonly url: string;
  readonly form: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
}

type FakeStore = ClearableTokenStore & {
  cleared: number;
  pair: TokenPair | null;
  locked: boolean;
  /** Every store operation and HTTP request, tagged with whether the lock was held. */
  trace: string[];
};

interface Harness {
  readonly requests: Request[];
  readonly out: string[];
  readonly err: string[];
  readonly store: FakeStore;
  run(rest?: readonly string[]): Promise<number>;
}

interface HarnessOptions {
  readonly pair?: TokenPair | null;
  readonly loadError?: Error;
  readonly clearError?: Error;
  readonly lockError?: Error;
  readonly clientId?: string;
  readonly clientSecret?: string;
  /** One answer per request, in order; an Error makes the request reject (transport failure). */
  readonly answers?: readonly (TokenEndpointResponse | Error)[];
}

function harness(options: HarnessOptions = {}): Harness {
  const requests: Request[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(options.answers ?? [])];
  const store: FakeStore = {
    pair: options.pair === undefined ? PAIR : options.pair,
    cleared: 0,
    locked: false,
    trace: [],
    load() {
      store.trace.push(`load:${String(store.locked)}`);
      if (options.loadError !== undefined) return Promise.reject(options.loadError);
      return Promise.resolve(store.pair);
    },
    persist() {
      return Promise.reject(new Error('revoke must never persist'));
    },
    async withLock(fn) {
      if (options.lockError !== undefined) throw options.lockError;
      store.locked = true;
      try {
        return await fn();
      } finally {
        store.locked = false;
      }
    },
    clear() {
      store.trace.push(`clear:${String(store.locked)}`);
      if (options.clearError !== undefined) return Promise.reject(options.clearError);
      store.cleared += 1;
      const had = store.pair !== null || options.loadError !== undefined;
      store.pair = null;
      return Promise.resolve(had);
    },
  };
  const deps: RevokeDeps = {
    oauth: {
      clientId: options.clientId ?? 'client-123',
      ...(options.clientSecret !== undefined ? { clientSecret: options.clientSecret } : {}),
    },
    tokenStore: store,
    http: (url, form, headers) => {
      store.trace.push(`http:${String(store.locked)}`);
      requests.push({ url, form, headers });
      const next = answers.shift() ?? { status: 200, body: undefined };
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  };
  const cli = createRevokeCli(deps);
  return { requests, out, err, store, run: (rest = []) => cli(rest) };
}

/** T2: no token value ever reaches either output stream. */
function assertNoSecrets(h: Harness): void {
  const all = [...h.out, ...h.err].join('\n');
  for (const value of [AT, RT, CS]) {
    assert.ok(!all.includes(value), `output leaked a credential: ${all}`);
  }
}

test('REVOKE-1: revokes the refresh token, then the access token, then clears the store', async () => {
  const h = harness();
  assert.equal(await h.run(), 0);
  assert.deepEqual(
    h.requests.map((r) => r.form),
    [
      { token: RT, client_id: 'client-123' },
      { token: AT, client_id: 'client-123' },
    ],
  );
  for (const r of h.requests) {
    assert.equal(r.url, DEFAULT_REVOKE_URL);
    assert.equal(r.headers.authorization, undefined, 'a public client sends no Basic header');
  }
  assert.equal(h.store.cleared, 1);
  assert.equal(h.store.pair, null);
  assert.deepEqual(h.out, [
    'Revoked the refresh token at X.',
    'Revoked the access token at X.',
    'Deleted the stored token from the local token store.',
  ]);
  assert.deepEqual(h.err, []);
  assertNoSecrets(h);
});

test('REVOKE-1: a confidential client authenticates with HTTP Basic', async () => {
  const h = harness({ clientSecret: CS });
  assert.equal(await h.run(), 0);
  const expected = `Basic ${Buffer.from(`client-123:${CS}`).toString('base64')}`;
  assert.equal(h.requests.length, 2);
  for (const r of h.requests) assert.equal(r.headers.authorization, expected);
  assertNoSecrets(h);
});

test('REVOKE-1: a pair without a refresh token revokes only the access token', async () => {
  const accessOnly: TokenPair = { access_token: AT, obtained_at: 1_000_000, expires_in: 7200 };
  const h = harness({ pair: accessOnly });
  assert.equal(await h.run(), 0);
  assert.deepEqual(
    h.requests.map((r) => r.form.token),
    [AT],
  );
});

test('REVOKE-2: nothing stored → no request, nothing to revoke, exit 0', async () => {
  const h = harness({ pair: null });
  assert.equal(await h.run(), 0);
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.cleared, 1);
  assert.deepEqual(h.out, ['No stored token: nothing to revoke.']);
  assert.deepEqual(h.err, []);
});

test('REVOKE-3: an HTTP refusal is reported by status and code, and the local delete still runs', async () => {
  const h = harness({
    answers: [
      { status: 400, body: { error: 'invalid_request', error_description: `bad token ${RT}` } },
      { status: 200, body: { revoked: true } },
    ],
  });
  assert.equal(await h.run(), 1);
  assert.equal(h.requests.length, 2, 'the access token is still attempted');
  assert.equal(h.store.cleared, 1);
  assert.ok(h.err.some((l) => l.includes('refresh token: HTTP 400 (invalid_request)')));
  assert.ok(h.out.includes('Revoked the access token at X.'));
  assert.ok(h.out.includes('Deleted the stored token from the local token store.'));
  assert.match(h.err.at(-1) ?? '', /Connected apps/);
  assertNoSecrets(h);
});

test('REVOKE-3: a transport failure, a 5xx and "revoked": false are each a failure', async () => {
  const h = harness({ answers: [new Error(`ECONNRESET ${AT}`), { status: 503, body: 'down' }] });
  assert.equal(await h.run(), 1);
  assert.ok(h.err.some((l) => l.includes('refresh token: the connection to X failed')));
  assert.ok(h.err.some((l) => l.includes('access token: HTTP 503.')));
  assert.equal(h.store.cleared, 1);
  assertNoSecrets(h);

  const g = harness({ answers: [{ status: 200, body: { revoked: false } }] });
  assert.equal(await g.run(), 1);
  assert.ok(g.err.some((l) => l.includes('"revoked": false')));
});

test('REVOKE-3: an OAuth error code that is not a machine token is dropped, not echoed', async () => {
  const h = harness({ answers: [{ status: 401, body: { error: 'see <a href=x>here</a>' } }] });
  assert.equal(await h.run(), 1);
  const line = h.err.find((l) => l.includes('refresh token')) ?? '';
  assert.match(line, /HTTP 401\.$/);
});

test('REVOKE-4: an unreadable store makes no request, is still cleared, and exits 1', async () => {
  const h = harness({ loadError: authError('Token file /t/tokens.json is not valid JSON.') });
  assert.equal(await h.run(), 1);
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.cleared, 1);
  assert.ok(h.err[0]?.includes('could not be read (Token file /t/tokens.json is not valid JSON.)'));
  assert.ok(h.out.includes('Deleted the stored token from the local token store.'));
});

test('REVOKE-5: without X_MCP_CLIENT_ID nothing is sent, the store is cleared, exit 1', async () => {
  const h = harness({ clientId: '  ' });
  assert.equal(await h.run(), 1);
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.cleared, 1);
  assert.match(h.err[0] ?? '', /X_MCP_CLIENT_ID is not set/);
});

test('REVOKE-6: a failing local delete is reported and exits 1', async () => {
  const h = harness({ clearError: new Error('EACCES') });
  assert.equal(await h.run(), 1);
  assert.equal(h.requests.length, 2);
  assert.ok(h.err.some((l) => /local token store could not be cleared \(EACCES\)/.test(l)));
  assert.match(h.err.at(-1) ?? '', /Connected apps/);
});

test('REVOKE-6: the read, both revocations and the delete all run under one refresh lock', async () => {
  const h = harness();
  assert.equal(await h.run(), 0);
  assert.deepEqual(h.store.trace, ['load:true', 'http:true', 'http:true', 'clear:true']);
  assert.equal(h.store.locked, false, 'the lock is released afterwards');
});

test('REVOKE-6: when the refresh lock cannot be taken nothing is read, sent or deleted', async () => {
  const h = harness({ lockError: new Error('a live x-mcp-ai process holds the refresh lock') });
  assert.equal(await h.run(), 1);
  assert.deepEqual(h.store.trace, []);
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.cleared, 0);
  assert.match(
    h.err[0] ?? '',
    /could not take the token store's refresh lock .*nothing was revoked or deleted/,
  );
});

test('REVOKE-7: an argument is refused with the usage line and touches nothing', async () => {
  const h = harness();
  assert.equal(await h.run(['--force']), 1);
  assert.deepEqual(h.err, [
    'x-mcp-ai revoke: unknown argument "--force"',
    'usage: x-mcp-ai revoke',
  ]);
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.cleared, 0);
});
