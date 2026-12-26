// Composition-level tests for the OAuth2 serve path (T-203): `composeServer` in oauth2
// mode must wire the real store + refresh machine so user-context requests sign with
// `Bearer <access token>` from the persisted pair, recover from a 401 via the token
// endpoint, persist the rotation (AUTH-1), and retry the triggering request exactly once
// (AUTH-8) — all through the SAME per-bucket recording clients production uses. The
// network is the undici MockAgent (both the X API and the token endpoint share the
// `api.x.com` origin); the store is the in-memory fake via the `overrides.tokens` seam.

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { join } from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { parseConfig } from '../../src/core/config.js';
import type { TokenPair } from '../../src/core/ports.js';
import type { Composition } from '../../src/mcp/compose.js';
import { TOKEN_ENDPOINT_PATH } from '../../src/api/oauth2/index.js';

import { composeServer } from '../helpers/compose.js';
import {
  fakeClock,
  inMemoryTokenStore,
  loadFixture,
  mockHttp,
  userContextEnv,
  userTokenStore,
} from '../helpers/index.js';

// The exact `user.fields` projection the users endpoints request (pinned in
// test/tools/users.test.ts); undici matches the full query string.
const USER_FIELDS =
  'created_at,description,location,public_metrics,protected,url,verified,username,name';

test('T-203/INT: oauth2 mode signs from the store, refreshes on 401, persists, and retries once', async () => {
  const mock = mockHttp();
  const clock = fakeClock();
  const pair: TokenPair = {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    obtained_at: clock.now(),
    expires_in: 7200,
    version: 1,
  };
  const tokens = inMemoryTokenStore(pair);

  // 1. The first attempt signs with the persisted access token — and X rejects it.
  mock.pool
    .intercept({
      path: '/2/users/by/username/alice',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
      headers: { authorization: 'Bearer access-1' },
    })
    .reply(401, { title: 'Unauthorized' });
  // 2. The reactive refresh POSTs the stored refresh token to the token endpoint.
  mock.pool
    .intercept({
      path: TOKEN_ENDPOINT_PATH,
      method: 'POST',
      body: 'grant_type=refresh_token&refresh_token=refresh-1&client_id=client-1',
    })
    .reply(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 });
  // 3. The single retry signs with the rotated token.
  mock.pool
    .intercept({
      path: '/2/users/by/username/alice',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
      headers: { authorization: 'Bearer access-2' },
    })
    .reply(200, { data: { id: '42', username: 'alice', name: 'Alice' } });

  const config = parseConfig({ X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' });
  const composition = composeServer(config, { dispatcher: mock.dispatcher, clock, tokens });

  // The resolver's handle lookup rides the composed users-bucket client — the same
  // wrapped invoker every user-context tool gets.
  assert.deepEqual(await composition.resolver.lookup('@alice'), { id: '42', handle: 'alice' });
  // Persist-before-use through the REAL wiring: the rotation reached the store (AUTH-1).
  assert.equal(tokens.persistCount(), 1);
  const stored = await tokens.load();
  assert.equal(stored?.access_token, 'access-2');
  assert.equal(stored?.refresh_token, 'refresh-2');

  mock.assertDone();
  await mock.close();
});

test('T-203/INT: oauth2 mode without stored tokens surfaces the typed re-authorize error', async () => {
  const mock = mockHttp();
  const config = parseConfig({ X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' });
  const composition = composeServer(config, {
    dispatcher: mock.dispatcher,
    clock: fakeClock(),
    tokens: inMemoryTokenStore(null),
  });

  // No interceptor is queued: the machine must refuse BEFORE any network attempt (a
  // network attempt would surface as a loud MockAgent failure, not a typed auth error).
  await assert.rejects(composition.resolver.lookup('@alice'), (err: unknown) => {
    assert.ok(err instanceof Error);
    return /authorize/.test(err.message);
  });

  mock.assertDone();
  await mock.close();
});

test('T-203/INT: a confidential client refreshes with HTTP Basic through the composed wiring', async () => {
  const mock = mockHttp();
  const clock = fakeClock();
  const pair: TokenPair = {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    obtained_at: clock.now(),
    expires_in: 7200,
    version: 1,
  };
  const tokens = inMemoryTokenStore(pair);

  mock.pool
    .intercept({
      path: '/2/users/by/username/alice',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
      headers: { authorization: 'Bearer access-1' },
    })
    .reply(401, { title: 'Unauthorized' });
  // The client secret must reach the refresh adapter: confidential clients authenticate
  // the token-endpoint POST with HTTP Basic on top of the client_id in the form.
  mock.pool
    .intercept({
      path: TOKEN_ENDPOINT_PATH,
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=refresh_token&refresh_token=refresh-1&client_id=client-1',
    })
    .reply(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 });
  mock.pool
    .intercept({
      path: '/2/users/by/username/alice',
      method: 'GET',
      query: { 'user.fields': USER_FIELDS },
      headers: { authorization: 'Bearer access-2' },
    })
    .reply(200, { data: { id: '42', username: 'alice', name: 'Alice' } });

  const config = parseConfig({
    X_MCP_AUTH_MODE: 'oauth2',
    X_MCP_CLIENT_ID: 'client-1',
    X_MCP_CLIENT_SECRET: 'secret-1',
  });
  const composition = composeServer(config, { dispatcher: mock.dispatcher, clock, tokens });

  assert.deepEqual(await composition.resolver.lookup('@alice'), { id: '42', handle: 'alice' });
  assert.equal(tokens.persistCount(), 1);

  mock.assertDone();
  await mock.close();
});

test('T-203: production defaults compose without overrides — pure wiring, no I/O', () => {
  // No overrides at all: the default clock/sleep/random are taken, no dispatcher is
  // spread into the ports or clients, and the oauth2 store is the REAL file backend at
  // the configured path (constructing it touches nothing on disk). A public client
  // (no client id/secret) exercises the omit arms of the refresh-adapter spreads.
  const config = parseConfig({
    X_MCP_AUTH_MODE: 'oauth2',
    X_MCP_TOKEN_FILE: join(os.tmpdir(), 'x-mcp-compose-defaults', 'tokens.json'),
  });
  const composition = composeServer(config);

  assert.ok(composition.createServer() !== undefined);
  assert.ok(composition.registry.size > 0);
  assert.ok(composition.tracker !== undefined);
  assert.ok(composition.budget !== undefined);
  assert.equal(typeof composition.resolver.lookup, 'function');
});

test('AUTH-23: a policy widened after a narrow sign-in ends in the typed `scope` refusal', async () => {
  const mock = mockHttp();
  // The policy allows the write; the token was minted by `authorize --scopes policy` before.
  // One interceptor each, and none for the token endpoint: a retry or a refresh would fail.
  for (const status of [401, 403]) {
    mock.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(status, {
      type: 'https://api.x.com/2/problems/missing-scopes',
      title: 'Forbidden',
      detail: 'One or more of your requested scopes are missing.',
      missing_scopes: ['tweet.write'],
    });
  }
  const composition = composeServer(parseConfig(userContextEnv({ X_MCP_POLICY: 'publish' })), {
    dispatcher: mock.dispatcher,
    tokens: userTokenStore(),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'scope-test', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  for (const text of ['first', 'second']) {
    const result = await client.callTool({ name: 'x_post_create', arguments: { text } });
    assert.equal(result.isError, true);
    const shown = JSON.stringify(result.content);
    assert.match(shown, /kind\W+scope\W/);
    assert.match(shown, /tweet\.write/);
    assert.match(shown, /run `npx x-mcp-ai authorize`/);
  }
  mock.assertDone();
  await client.close();
  await mock.close();
});

// --- REND-15: the credential mode reaches x_user_get through the composition root -----

/** One x_user_get call through the composed server, over a real MCP client. */
async function getUsers(
  composition: Composition,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly text: string }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'compose-test', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  const result = await client.callTool({ name: 'x_user_get', arguments: args });
  await client.close();
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return { isError: result.isError === true, text: block.text };
}

test('REND-15: with a user token the composed server serves include ["relationship"]', async () => {
  const mock = mockHttp();
  const clock = fakeClock();
  mock.pool
    .intercept({
      path: '/2/users',
      method: 'GET',
      query: {
        ids: '601,602',
        'user.fields': `${USER_FIELDS},connection_status,receives_your_dm,subscribes_to_you`,
      },
      headers: { authorization: 'Bearer access-1' },
    })
    .reply(200, loadFixture<object>('users/relationship.json'));
  const composition = composeServer(
    parseConfig({ X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' }),
    {
      dispatcher: mock.dispatcher,
      clock,
      tokens: inMemoryTokenStore({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        obtained_at: clock.now(),
        expires_in: 7200,
        version: 1,
      }),
    },
  );

  const { isError, text } = await getUsers(composition, {
    users: ['601', '602'],
    include: ['relationship'],
  });
  assert.equal(isError, false, text);
  const { data } = JSON.parse(text) as {
    data: { items: ReadonlyArray<{ readonly extra?: object }> };
  };
  assert.deepEqual(
    data.items.map((user) => user.extra),
    [
      {
        relationship: {
          connection_status: ['followed_by', 'following', 'muting'],
          receives_your_dm: true,
          subscribes_to_you: false,
        },
      },
      undefined,
    ],
  );

  mock.assertDone();
  await mock.close();
});

test('REND-15: under an app-only bearer the composed server refuses include ["relationship"] — no request, no charge', async () => {
  // No interceptor is queued: a request would fail with a transport error, not this refusal.
  const mock = mockHttp();
  const composition = composeServer(
    parseConfig({ X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' }),
    { dispatcher: mock.dispatcher },
  );

  const { isError, text } = await getUsers(composition, {
    users: ['601'],
    include: ['relationship'],
  });
  assert.equal(isError, true);
  assert.match(text, /needs a user-context token/);
  assert.equal(composition.budget.total(), 0, 'nothing charged');

  mock.assertDone();
  await mock.close();
});
