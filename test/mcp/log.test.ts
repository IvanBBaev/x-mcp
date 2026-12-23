// The log layer through the REAL composition (docs/04 §6; docs/07 §26 LOG-*): real tool calls
// over an in-memory MCP client, the undici MockAgent for X, and the `overrides.logSink` seam
// capturing every line. The sentinel tests plant a distinct marker in every secret and every
// piece of content a call touches — tokens, client secret, handle, search query, post and DM
// text, display name, bio, error detail, transport error message — and prove none reaches a
// log line, on success and on error paths, at the most verbose level. Every value is fake.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { TOKEN_ENDPOINT_PATH } from '../../src/api/oauth2/index.js';
import { parseConfig } from '../../src/core/config.js';
import type { LogLevel } from '../../src/core/config.js';
import { REQUEST_LOG_MSG } from '../../src/core/log.js';
import { composeServer } from '../../src/mcp/compose.js';
import { inMemoryTokenStore, mockHttp } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const S = {
  access: 'SENTINELaccessTOKEN0001',
  refresh: 'SENTINELrefreshTOKEN0002',
  rotatedAccess: 'SENTINELrotatedACCESS0003',
  rotatedRefresh: 'SENTINELrotatedREFRESH0004',
  clientSecret: 'SENTINELclientSECRET0005',
  bearer: 'SENTINELappBEARER0006',
  handle: 'SntlHandle07',
  query: 'SENTINELqueryTEXT0008',
  postText: 'SENTINELpostTEXT0009',
  dmText: 'SENTINELdmTEXT0010',
  displayName: 'SENTINELdisplayNAME0011',
  bio: 'SENTINELbioTEXT0012',
  detail: 'SENTINELerrorDETAIL0013',
  transport: 'SENTINELtransportMSG0014',
  oauthDescription: 'SENTINELoauthDESCRIPTION0015',
} as const;
const SENTINELS: readonly string[] = Object.values(S);

/** Every line must be one JSON record and carry none of the sentinels, nor a query string. */
function assertClean(lines: readonly string[]): void {
  for (const line of lines) {
    assert.ok(!line.includes('\n'), 'a log line spans one line');
    const record = JSON.parse(line) as Record<string, unknown>;
    assert.equal(typeof record.ts, 'string');
    for (const sentinel of SENTINELS) {
      assert.ok(!line.includes(sentinel), `log line leaked ${sentinel}: ${line}`);
    }
    if (record.msg === REQUEST_LOG_MSG) {
      assert.ok(!String(record.path).includes('?'), `query string on a line: ${line}`);
    }
  }
}

function requestLines(lines: readonly string[]): Record<string, unknown>[] {
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record.msg === REQUEST_LOG_MSG);
}

const CONTENT_BODY = {
  data: [
    {
      id: '101',
      text: `${S.postText} ${S.dmText}`,
      author_id: '7',
      name: S.displayName,
      username: S.handle,
      description: S.bio,
    },
  ],
  includes: { users: [{ id: '7', name: S.displayName, username: S.handle, description: S.bio }] },
};
const ERROR_BODY = { title: S.detail, detail: S.detail, errors: [{ message: S.detail }] };

type Reply = (mock: MockHttp) => void;

const replyAll =
  (status: number, body: unknown): Reply =>
  (mock) => {
    mock.pool
      .intercept({ path: () => true, method: () => true })
      .reply(status, body as Record<string, unknown>, {
        headers: { 'x-request-id': '0123456789abcdef', 'x-rate-limit-remaining': '5' },
      })
      .persist();
  };

const failAll: Reply = (mock) => {
  mock.pool
    .intercept({ path: () => true, method: () => true })
    .replyWithError(
      Object.assign(new Error(`${S.transport} Bearer ${S.access}`), { code: 'ECONNRESET' }),
    )
    .persist();
};

async function run(
  env: Record<string, string>,
  level: LogLevel,
  reply: Reply,
  calls: ReadonlyArray<readonly [string, Record<string, unknown>]>,
): Promise<string[]> {
  const mock = mockHttp();
  reply(mock);
  const lines: string[] = [];
  const composition = composeServer(parseConfig({ ...env, X_MCP_LOG_LEVEL: level }), {
    dispatcher: mock.dispatcher,
    sleep: () => Promise.resolve(),
    tokens: inMemoryTokenStore({
      access_token: S.access,
      refresh_token: S.refresh,
      obtained_at: Date.now(),
      expires_in: 7200,
      version: 1,
    }),
    logSink: (line) => lines.push(line),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'log-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), composition.server.connect(serverTransport)]);
  for (const [name, args] of calls) await client.callTool({ name, arguments: args });
  await client.close();
  await mock.close();
  return lines;
}

const USER_ENV = {
  X_MCP_AUTH_MODE: 'oauth2',
  X_MCP_CLIENT_ID: 'fake-client-id',
  X_MCP_CLIENT_SECRET: S.clientSecret,
  X_MCP_POLICY: 'publish',
  X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
};
const APP_ENV = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: S.bearer };

const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['x_user_get', { users: [`@${S.handle}`] }],
  ['x_search_recent', { query: S.query }],
  ['x_post_create', { text: S.postText }],
  ['x_dm_send', { participant: '777', text: S.dmText }],
];

test('LOG-8: sentinel — a successful session at debug logs requests but no secret or content', async () => {
  const lines = await run(USER_ENV, 'debug', replyAll(200, CONTENT_BODY), CALLS);
  assertClean(lines);
  const requests = requestLines(lines);
  assert.ok(requests.length >= CALLS.length, `expected request lines, got ${lines.join('\n')}`);
  assert.ok(
    requests.some((r) => r.path === '/2/users/by/username/:username' || r.path === '/2/users/by'),
  );
  assert.ok(requests.some((r) => r.path === '/2/tweets/search/recent'));
  assert.ok(requests.some((r) => r.method === 'POST' && r.path === '/2/tweets'));
  assert.ok(requests.every((r) => typeof r.ms === 'number' && typeof r.bucket === 'string'));
});

test('LOG-8: sentinel — HTTP error paths (4xx, 5xx) at debug leak nothing', async () => {
  for (const status of [400, 403, 404, 500, 503]) {
    const lines = await run(USER_ENV, 'debug', replyAll(status, ERROR_BODY), CALLS);
    assertClean(lines);
    const requests = requestLines(lines);
    assert.ok(requests.length > 0);
    assert.ok(requests.every((r) => r.level === 'error' && r.status === status));
  }
});

test('LOG-8: sentinel — transport failures at debug leak neither the message nor the token', async () => {
  const lines = await run(USER_ENV, 'debug', failAll, CALLS);
  assertClean(lines);
  const requests = requestLines(lines);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((r) => r.status === null && r.outcome === 'network'));
});

test('LOG-8: sentinel — app-only bearer never reaches a line, success or error', async () => {
  for (const reply of [replyAll(200, CONTENT_BODY), replyAll(401, ERROR_BODY), failAll]) {
    const lines = await run(APP_ENV, 'debug', reply, CALLS.slice(0, 2));
    assertClean(lines);
    assert.ok(requestLines(lines).length > 0);
  }
});

test('LOG-9: sentinel — the token endpoint (refresh rotation and refusal) is logged without tokens', async () => {
  // Rotation: the first API call is a 401, the refresh succeeds, the retry succeeds.
  const rotate: Reply = (mock) => {
    mock.pool.intercept({ path: TOKEN_ENDPOINT_PATH, method: 'POST' }).reply(200, {
      access_token: S.rotatedAccess,
      refresh_token: S.rotatedRefresh,
      expires_in: 7200,
    });
    mock.pool.intercept({ path: () => true, method: 'GET' }).reply(401, ERROR_BODY);
    mock.pool
      .intercept({ path: () => true, method: 'GET' })
      .reply(200, CONTENT_BODY)
      .persist();
  };
  const rotated = await run(USER_ENV, 'debug', rotate, CALLS.slice(0, 1));
  assertClean(rotated);
  const token = requestLines(rotated).filter((r) => r.path === TOKEN_ENDPOINT_PATH);
  assert.equal(token.length, 1);
  assert.equal(token[0]?.status, 200);
  assert.equal(token[0]?.method, 'POST');

  // Refusal: invalid_grant with a free-form description — the code is logged, never the text.
  const refuse: Reply = (mock) => {
    mock.pool
      .intercept({ path: TOKEN_ENDPOINT_PATH, method: 'POST' })
      .reply(400, { error: 'invalid_grant', error_description: S.oauthDescription })
      .persist();
    mock.pool
      .intercept({ path: () => true, method: 'GET' })
      .reply(401, ERROR_BODY)
      .persist();
  };
  const refused = await run(USER_ENV, 'debug', refuse, CALLS.slice(0, 1));
  assertClean(refused);
  const failed = requestLines(refused).filter((r) => r.path === TOKEN_ENDPOINT_PATH);
  assert.ok(failed.length >= 1);
  assert.equal(failed[0]?.status, 400);
  assert.equal(failed[0]?.oauth_error, 'invalid_grant');
  assert.equal(failed[0]?.level, 'error');
});

test('LOG-1: through the composition, the level gates every request line', async () => {
  const success = replyAll(200, CONTENT_BODY);
  const failure = replyAll(500, ERROR_BODY);
  const read = CALLS.slice(1, 2);
  assert.equal((await run(APP_ENV, 'silent', success, read)).length, 0);
  assert.equal((await run(APP_ENV, 'silent', failure, read)).length, 0);
  assert.equal(requestLines(await run(APP_ENV, 'error', success, read)).length, 0);
  assert.ok(requestLines(await run(APP_ENV, 'error', failure, read)).length > 0);
  const info = requestLines(await run(APP_ENV, 'info', success, read));
  assert.equal(info.length, 1);
  assert.deepEqual(Object.keys(info[0] ?? {}), [
    'ts',
    'level',
    'msg',
    'method',
    'path',
    'status',
    'ms',
  ]);
});

test('LOG-6: a throwing log sink never fails a tool call', async () => {
  const mock = mockHttp();
  replyAll(200, CONTENT_BODY)(mock);
  const composition = composeServer(parseConfig({ ...APP_ENV, X_MCP_LOG_LEVEL: 'debug' }), {
    dispatcher: mock.dispatcher,
    logSink: () => {
      throw new Error('EPIPE');
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'log-test', version: '0.0.0' });
  await Promise.all([client.connect(clientTransport), composition.server.connect(serverTransport)]);
  const result = await client.callTool({ name: 'x_search_recent', arguments: { query: 'cats' } });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  await client.close();
  await mock.close();
});
