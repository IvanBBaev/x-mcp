// api/http request lines (docs/04 §6; docs/07 §26 LOG-*): one line per attempt through the
// `requestLog` seam, the route template instead of the path, no query, body, header or token
// on any line, the debug detail block, and a logger that cannot fail a request. The network
// is the undici MockAgent; every credential is an obvious placeholder.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpClient } from '../../src/api/http.js';
import type { HttpClientConfig } from '../../src/api/http.js';
import type { LogLevel } from '../../src/core/config.js';
import { XError } from '../../src/core/errors.js';
import { createLogger } from '../../src/core/log.js';
import { fakeClock, fakeRandom, fakeSleep, mockHttp } from '../helpers/index.js';

const FAKE_TOKEN = 'fake-access-token-for-log-tests';
const RATE_HEADERS = {
  'x-rate-limit-limit': '900',
  'x-rate-limit-remaining': '899',
  'x-rate-limit-reset': '1766484000',
  'x-request-id': '0123456789abcdef',
};

function harness(level: LogLevel, overrides: Partial<HttpClientConfig> = {}) {
  const http = mockHttp();
  const clock = fakeClock(0);
  const sleep = fakeSleep(clock);
  const lines: string[] = [];
  const logger = createLogger({ level, sink: (line) => lines.push(line), clock });
  const client = createHttpClient({
    sleep: sleep.fn,
    random: fakeRandom([0.5]),
    dispatcher: http.dispatcher,
    authorization: () => Promise.resolve(`Bearer ${FAKE_TOKEN}`),
    requestLog: { logger, clock, bucket: 'users#user' },
    ...overrides,
  });
  const records = (): Record<string, unknown>[] =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { http, client, lines, records };
}

test('LOG-7: a successful GET writes one info line — method, template, status, ms', async () => {
  const { http, client, lines, records } = harness('info');
  http.pool
    .intercept({ path: '/2/users/by/username/fakehandle?user.fields=name', method: 'GET' })
    .reply(200, { data: { id: '1', name: 'Fake Display Name' } }, { headers: RATE_HEADERS });

  await client.send({
    method: 'GET',
    path: '/2/users/by/username/fakehandle',
    query: { 'user.fields': 'name' },
  });

  assert.equal(lines.length, 1);
  const [record] = records();
  assert.deepEqual(Object.keys(record ?? {}), [
    'ts',
    'level',
    'msg',
    'method',
    'path',
    'status',
    'ms',
  ]);
  assert.equal(record?.level, 'info');
  assert.equal(record?.method, 'GET');
  assert.equal(record?.path, '/2/users/by/username/:username');
  assert.equal(record?.status, 200);
  for (const leak of ['fakehandle', 'user.fields', 'Fake Display Name', FAKE_TOKEN, '?']) {
    assert.ok(!(lines[0] ?? '').includes(leak), `line leaked ${leak}`);
  }
  await http.close();
});

test('LOG-7: at debug the line adds attempt, bucket, request id and rate-limit state', async () => {
  const { http, client, records } = harness('debug');
  http.pool
    .intercept({ path: '/2/users/me', method: 'GET' })
    .reply(200, { data: { id: '1' } }, { headers: RATE_HEADERS });

  await client.send({ method: 'GET', path: '/2/users/me' });

  const [record] = records();
  assert.equal(record?.attempt, 1);
  assert.equal(record?.max_attempts, 2);
  assert.equal(record?.bucket, 'users#user');
  assert.equal(record?.request_id, '0123456789abcdef');
  assert.equal(record?.rate_limit_limit, 900);
  assert.equal(record?.rate_limit_remaining, 899);
  assert.equal(record?.rate_limit_reset, 1_766_484_000);
  await http.close();
});

test('LOG-12: the debug line names the API version that served the request; a malformed one is dropped', async () => {
  const cases: [string, string | undefined][] = [
    ['2.175', '2.175'],
    ['2.175; fake-injected-text', undefined],
    ['2', undefined],
    ['9'.repeat(5_000), undefined],
  ];
  for (const [header, expected] of cases) {
    const { http, client, lines, records } = harness('debug');
    http.pool
      .intercept({ path: '/2/users/me', method: 'GET' })
      .reply(200, { data: { id: '1' } }, { headers: { 'api-version': header } });
    await client.send({ method: 'GET', path: '/2/users/me' });
    assert.equal(records()[0]?.api_version, expected);
    assert.ok(!(lines[0] ?? '').includes('injected'));
    await http.close();
  }
});

test('LOG-12: at info the line keeps its four fields', async () => {
  const { http, client, records } = harness('info');
  http.pool
    .intercept({ path: '/2/users/me', method: 'GET' })
    .reply(200, { data: { id: '1' } }, { headers: { 'api-version': '2.175' } });
  await client.send({ method: 'GET', path: '/2/users/me' });
  assert.ok(!('api_version' in (records()[0] ?? {})));
  await http.close();
});

test('LOG-7: a retried GET logs each attempt; the first says why it is retried (debug)', async () => {
  const { http, client, records } = harness('debug');
  http.pool.intercept({ path: '/2/users/me', method: 'GET' }).reply(503, 'upstream says Fake Text');
  http.pool.intercept({ path: '/2/users/me', method: 'GET' }).reply(200, { data: { id: '1' } });

  await client.send({ method: 'GET', path: '/2/users/me' });

  const lines = records();
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.level, 'error');
  assert.equal(lines[0]?.status, 503);
  assert.equal(lines[0]?.outcome, 'http_error');
  assert.equal(lines[0]?.retry, '5xx');
  assert.equal(lines[0]?.attempt, 1);
  assert.equal(lines[1]?.level, 'info');
  assert.equal(lines[1]?.attempt, 2);
  assert.equal(lines[1]?.retry, undefined);
  await http.close();
});

test('LOG-7: a failed write is one error line with the error kind — never its message or body', async () => {
  const { http, client, lines, records } = harness('debug');
  http.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(403, { title: 'Forbidden', detail: 'Fake third-party detail @fakehandle' });

  const err = await client
    .send({ method: 'POST', path: '/2/tweets', body: { text: 'fake post text' } })
    .then(
      () => assert.fail('expected a rejection'),
      (e: unknown) => e,
    );
  assert.ok(XError.is(err));

  assert.equal(lines.length, 1);
  const [record] = records();
  assert.equal(record?.level, 'error');
  assert.equal(record?.status, 403);
  assert.equal(record?.outcome, 'http_error');
  assert.equal(record?.error_kind, 'api');
  assert.equal(record?.max_attempts, 1);
  for (const leak of [
    'fake post text',
    'Fake third-party',
    'fakehandle',
    'Forbidden',
    FAKE_TOKEN,
  ]) {
    assert.ok(!(lines[0] ?? '').includes(leak), `line leaked ${leak}`);
  }
  await http.close();
});

test('LOG-7: a transport failure is logged with status null and the sanitized cause code only', async () => {
  const { http, client, lines, records } = harness('info');
  const transport = Object.assign(new Error(`socket hang up Bearer ${FAKE_TOKEN}`), {
    code: 'ECONNRESET',
  });
  http.pool.intercept({ path: '/2/tweets', method: 'POST' }).replyWithError(transport);

  await assert.rejects(client.send({ method: 'POST', path: '/2/tweets', body: { text: 'x' } }));

  assert.equal(lines.length, 1);
  const [record] = records();
  assert.equal(record?.status, null);
  assert.equal(record?.outcome, 'network');
  assert.equal(record?.error_code, 'ECONNRESET');
  assert.ok(!(lines[0] ?? '').includes(FAKE_TOKEN));
  assert.ok(!(lines[0] ?? '').includes('hang up'));
  await http.close();
});

test('LOG-7: a refused redirect and a non-JSON success are error lines with their own outcome', async () => {
  const { http, client, records } = harness('info');
  http.pool
    .intercept({ path: '/2/users/me', method: 'GET' })
    .reply(302, '', { headers: { location: 'https://evil.example/' } });
  http.pool.intercept({ path: '/2/users/me', method: 'GET' }).reply(200, 'not json');

  await assert.rejects(client.send({ method: 'GET', path: '/2/users/me' }));
  await assert.rejects(client.send({ method: 'GET', path: '/2/users/me' }));

  assert.deepEqual(
    records().map((r) => [r.level, r.outcome, r.status]),
    [
      ['error', 'redirect', 302],
      ['error', 'invalid_body', 200],
    ],
  );
  await http.close();
});

test('LOG-7: the level gates request lines — silent none, error only failures, info both', async () => {
  for (const [level, expected] of [
    ['silent', 0],
    ['error', 1],
    ['info', 2],
    ['debug', 2],
  ] as const) {
    const { http, client, lines } = harness(level);
    http.pool.intercept({ path: '/2/users/me', method: 'GET' }).reply(200, { data: {} });
    http.pool.intercept({ path: '/2/tweets', method: 'POST' }).reply(400, { title: 'Bad' });
    await client.send({ method: 'GET', path: '/2/users/me' });
    await assert.rejects(client.send({ method: 'POST', path: '/2/tweets', body: {} }));
    assert.equal(lines.length, expected, `lines at ${level}`);
    await http.close();
  }
});

test('LOG-6: a sink that throws never fails the request', async () => {
  const http = mockHttp();
  const clock = fakeClock(0);
  const client = createHttpClient({
    sleep: fakeSleep(clock).fn,
    random: fakeRandom([0.5]),
    dispatcher: http.dispatcher,
    requestLog: {
      logger: createLogger({
        level: 'debug',
        sink: () => {
          throw new Error('EPIPE');
        },
        clock,
      }),
      clock,
    },
  });
  http.pool.intercept({ path: '/2/users/me', method: 'GET' }).reply(200, { data: { id: '1' } });
  assert.deepEqual(await client.send({ method: 'GET', path: '/2/users/me' }), {
    data: { id: '1' },
  });
  await http.close();
});

test('LOG-7: without the seam nothing is logged and nothing breaks', async () => {
  const http = mockHttp();
  const clock = fakeClock(0);
  const client = createHttpClient({
    sleep: fakeSleep(clock).fn,
    random: fakeRandom([0.5]),
    dispatcher: http.dispatcher,
  });
  http.pool.intercept({ path: '/2/users/me', method: 'GET' }).reply(200, { data: { id: '1' } });
  await client.send({ method: 'GET', path: '/2/users/me' });
  await http.close();
});
