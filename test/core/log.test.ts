// core/log — the stderr log layer's pure half (docs/04 §6; docs/07 §26 LOG-*): the level
// matrix, the line format, route templates, the redaction pattern set, error sanitising and
// the never-throw rule. Every secret-looking value here is an obvious placeholder.

import test from 'node:test';
import assert from 'node:assert/strict';

import { LOG_LEVELS } from '../../src/core/config.js';
import type { LogLevel } from '../../src/core/config.js';
import {
  MAX_FIELD_CHARS,
  NULL_LOGGER,
  REQUEST_LOG_MSG,
  createLogger,
  formatLogLine,
  redactSecrets,
  requestFields,
  requestSeverity,
  routeTemplate,
  sanitizeErrorForLog,
  shouldLog,
} from '../../src/core/log.js';
import type { LogSeverity, RequestRecord } from '../../src/core/log.js';
import { authError, networkError } from '../../src/core/errors.js';

const SEVERITIES: readonly LogSeverity[] = ['error', 'warn', 'info', 'debug'];
const FIXED_NOW = Date.UTC(2026, 11, 23, 10, 0, 0);

function capture(level: LogLevel, secrets: readonly string[] = []) {
  const lines: string[] = [];
  const logger = createLogger({
    level,
    sink: (line) => lines.push(line),
    clock: { now: () => FIXED_NOW },
    secrets,
  });
  return { logger, lines };
}

// --- LOG-1: level matrix -------------------------------------------------------------------

test('LOG-1: the threshold matrix — silent nothing, error only errors, info no debug, debug all', () => {
  const expected: Record<LogLevel, readonly LogSeverity[]> = {
    silent: [],
    error: ['error'],
    info: ['error', 'warn', 'info'],
    debug: ['error', 'warn', 'info', 'debug'],
  };
  for (const level of LOG_LEVELS) {
    const written = SEVERITIES.filter((severity) => shouldLog(level, severity));
    assert.deepEqual(written, expected[level], `threshold ${level}`);

    const { logger, lines } = capture(level);
    for (const severity of SEVERITIES) logger.log(severity, `a ${severity} line`);
    assert.deepEqual(
      lines.map((line) => (JSON.parse(line) as { level: string }).level),
      expected[level],
      `logger at ${level}`,
    );
    for (const severity of SEVERITIES) {
      assert.equal(logger.enabled(severity), expected[level].includes(severity));
    }
  }
});

test('LOG-1: the convenience methods write their own severity', () => {
  const { logger, lines } = capture('debug');
  logger.error('e');
  logger.warn('w');
  logger.info('i');
  logger.debug('d');
  assert.deepEqual(
    lines.map((line) => (JSON.parse(line) as { level: string }).level),
    ['error', 'warn', 'info', 'debug'],
  );
  assert.equal(logger.level, 'debug');
});

test('LOG-11: a security warning is a redacted warn line at every threshold', () => {
  for (const level of LOG_LEVELS) {
    const lines: string[] = [];
    const logger = createLogger({
      level,
      sink: (line) => void lines.push(line),
      clock: { now: () => 0 },
      secrets: ['known-secret-value'],
    });
    logger.security('readable by others: known-secret-value');
    assert.equal(lines.length, 1, level);
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(record.level, 'warn');
    assert.equal(record.msg, 'readable by others: [redacted]');
  }
});

test('LOG-1: a request line is info for ok and cancelled, error for every failure outcome', () => {
  assert.equal(requestSeverity('ok'), 'info');
  assert.equal(requestSeverity('cancelled'), 'info');
  for (const outcome of [
    'http_error',
    'redirect',
    'network',
    'timeout',
    'oversize',
    'invalid_body',
  ] as const) {
    assert.equal(requestSeverity(outcome), 'error', outcome);
  }
  const ok: RequestRecord = {
    method: 'GET',
    path: '/2/users/me',
    status: 200,
    ms: 5,
    outcome: 'ok',
  };
  const failed: RequestRecord = { ...ok, status: 503, outcome: 'http_error' };
  for (const level of LOG_LEVELS) {
    const { logger, lines } = capture(level);
    logger.request(ok);
    logger.request(failed);
    const expected = level === 'silent' ? 0 : level === 'error' ? 1 : 2;
    assert.equal(lines.length, expected, `request lines at ${level}`);
  }
});

// --- LOG-2: line format --------------------------------------------------------------------

test('LOG-2: a notice is {"ts","level","msg"} in that key order, one line, no newline', () => {
  const line = formatLogLine('warn', 'first\nsecond', '2026-12-23T10:00:00.000Z');
  assert.equal(line, '{"ts":"2026-12-23T10:00:00.000Z","level":"warn","msg":"first\\nsecond"}');
  assert.ok(!line.includes('\n'));
});

test('LOG-2: fields follow the envelope; reserved, malformed and undefined keys are dropped', () => {
  const line = formatLogLine('info', 'm', 'T', {
    ts: 'spoofed',
    level: 'spoofed',
    msg: 'spoofed',
    'Bad Key': 'x',
    status: 200,
    ms: Number.NaN,
    flag: true,
    none: null,
    skipped: undefined,
  });
  assert.equal(
    line,
    '{"ts":"T","level":"info","msg":"m","status":200,"ms":null,"flag":true,"none":null}',
  );
});

test('LOG-2: a long string field is bounded', () => {
  const record = JSON.parse(formatLogLine('info', 'x'.repeat(MAX_FIELD_CHARS + 50), 'T')) as {
    msg: string;
  };
  assert.equal(record.msg.length, MAX_FIELD_CHARS + 1);
  assert.ok(record.msg.endsWith('…'));
});

test('LOG-2: the logger stamps ts from the injected clock', () => {
  const { logger, lines } = capture('info');
  logger.info('hello');
  assert.equal(lines[0], '{"ts":"2026-12-23T10:00:00.000Z","level":"info","msg":"hello"}');
});

test('LOG-2: the request line at info carries method, path, status and ms — nothing else', () => {
  const { logger, lines } = capture('info');
  logger.request({
    method: 'GET',
    path: '/2/users/42/tweets?max_results=10',
    status: 200,
    ms: 181.6,
    outcome: 'ok',
    attempt: 1,
    maxAttempts: 2,
    bucket: 'timeline-user#user',
    requestId: '0123456789abcdef',
    rateLimitLimit: 900,
    rateLimitRemaining: 899,
    rateLimitReset: 1_766_484_000,
  });
  assert.deepEqual(lines, [
    `{"ts":"2026-12-23T10:00:00.000Z","level":"info","msg":"${REQUEST_LOG_MSG}","method":"GET","path":"/2/users/:id/tweets","status":200,"ms":182}`,
  ]);
});

test('LOG-2: the request line at debug adds attempt, bucket, request id and rate-limit state', () => {
  const fields = requestFields(
    {
      method: 'GET',
      path: '/2/tweets/search/recent',
      status: 429,
      ms: 12,
      outcome: 'http_error',
      attempt: 1,
      maxAttempts: 2,
      bucket: 'search#app',
      requestId: '0123456789abcdef',
      apiVersion: '2.175',
      rateLimitLimit: 450,
      rateLimitRemaining: 0,
      rateLimitReset: 1_766_484_000,
      retry: 'rate-limit',
      waitMs: 1_234.4,
    },
    'debug',
  );
  assert.deepEqual(fields, {
    method: 'GET',
    path: '/2/tweets/search/recent',
    status: 429,
    ms: 12,
    outcome: 'http_error',
    attempt: 1,
    max_attempts: 2,
    bucket: 'search#app',
    request_id: '0123456789abcdef',
    api_version: '2.175',
    rate_limit_limit: 450,
    rate_limit_remaining: 0,
    rate_limit_reset: 1_766_484_000,
    retry: 'rate-limit',
    wait_ms: 1_234,
  });
});

test('LOG-2: a failed request names its outcome and the sanitized error; no response means status null', () => {
  const fields = requestFields(
    {
      method: 'POST',
      path: '/2/oauth2/token',
      status: null,
      ms: -3,
      outcome: 'network',
      error: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
        }),
      }),
      oauthError: 'not a machine code',
    },
    'info',
  );
  assert.deepEqual(fields, {
    method: 'POST',
    path: '/2/oauth2/token',
    status: null,
    ms: 0,
    outcome: 'network',
    error_name: 'TypeError',
    error_code: 'ECONNREFUSED',
  });
  const oauth = requestFields(
    {
      method: 'POST',
      path: '/2/oauth2/token',
      status: 400,
      ms: 1,
      outcome: 'http_error',
      oauthError: 'invalid_grant',
    },
    'info',
  );
  assert.equal(oauth.oauth_error, 'invalid_grant');
  const odd = requestFields(
    { method: 'get /x', path: '/2/users/me', status: 200, ms: 1, outcome: 'ok' },
    'info',
  );
  assert.equal(odd.method, 'OTHER');
});

// --- LOG-3: route templates ------------------------------------------------------------------

test('LOG-3: route templates keep the literals and replace every value', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['/2/users/me', '/2/users/me'],
    ['/2/users/by/username/jack', '/2/users/by/username/:username'],
    // A handle that is also a route literal, or all digits, is still a handle.
    ['/2/users/by/username/tweets', '/2/users/by/username/:username'],
    ['/2/users/by/username/12345', '/2/users/by/username/:username'],
    ['/2/users/by?usernames=jack,jill', '/2/users/by'],
    ['/2/tweets/search/recent?query=secret%20words', '/2/tweets/search/recent'],
    ['/2/tweets/123#frag', '/2/tweets/:id'],
    ['/2/users/42/likes/7', '/2/users/:id/likes/:id'],
    ['/2/users/42/bookmarks/folders/9', '/2/users/:id/bookmarks/folders/:id'],
    ['/2/dm_conversations/1-2/dm_events', '/2/dm_conversations/:id/dm_events'],
    ['/2/dm_conversations/with/777/messages', '/2/dm_conversations/with/:id/messages'],
    ['/2/media/upload/55/append', '/2/media/upload/:id/append'],
    ['/2/oauth2/token', '/2/oauth2/token'],
    ['/2/oauth2/revoke', '/2/oauth2/revoke'],
    ['/2/news/1234', '/2/news/:id'],
    ['/2/lists/9/members/42', '/2/lists/:id/members/:id'],
    ['/2/users/42/timelines/reverse_chronological', '/2/users/:id/timelines/reverse_chronological'],
    // An unknown segment is a value, never echoed.
    ['/2/someday/new_route/Ab%20Cd', '/2/:id/:id/:id'],
    ['', ''],
  ];
  for (const [path, template] of cases) assert.equal(routeTemplate(path), template, path);
});

test('LOG-3: every literal segment of every endpoint path this server calls survives templating', () => {
  // One representative path per endpoint wrapper (src/api/endpoints, the OAuth endpoints).
  const routes = [
    '/2/users',
    '/2/users/by',
    '/2/users/search',
    '/2/users/:id/following',
    '/2/users/:id/followers',
    '/2/users/:id/muting',
    '/2/users/:id/blocking',
    '/2/users/:id/retweets',
    '/2/users/:id/bookmarks',
    '/2/users/:id/owned_lists',
    '/2/users/:id/followed_lists',
    '/2/users/:id/pinned_lists',
    '/2/users/:id/mentions',
    '/2/users/:id/tweets',
    '/2/tweets',
    '/2/tweets/:id/hidden',
    '/2/tweets/search/all',
    '/2/tweets/counts/all',
    '/2/tweets/counts/recent',
    '/2/articles/draft',
    '/2/articles/:id/publish',
    '/2/lists/:id/tweets',
    '/2/dm_events',
    '/2/media/upload/initialize',
    '/2/media/upload/:id/finalize',
    '/2/media/upload',
    '/2/media/metadata',
    '/2/news/search',
    '/2/usage/tweets',
  ];
  for (const route of routes) {
    assert.equal(routeTemplate(route.replaceAll(':id', '42')), route, route);
  }
});

// --- LOG-4: redaction pattern set ------------------------------------------------------------

test('LOG-4: Authorization credentials are redacted, prose survives', () => {
  assert.equal(
    redactSecrets('authorization: Bearer placeholder-access-token-0001'),
    'authorization: Bearer [redacted]',
  );
  assert.equal(redactSecrets('Basic cGxhY2Vob2xkZXI6cGxhY2Vob2xkZXI='), 'Basic [redacted]');
  assert.equal(redactSecrets('Bearer%20placeholderTOKEN000'), 'Bearer [redacted]');
  assert.equal(
    redactSecrets('the app-only bearer token is not set'),
    'the app-only bearer token is not set',
  );
});

test('LOG-4: every §6 credential parameter is redacted as key=value, encoded or quoted', () => {
  const keys = [
    'access_token',
    'refresh_token',
    'code',
    'code_verifier',
    'client_secret',
    'token',
    'oauth_token',
    'oauth_token_secret',
    'oauth_signature',
    'oauth_verifier',
  ];
  const value = 'fake-value';
  for (const key of keys) {
    assert.equal(redactSecrets(`a=1&${key}=${value}&b=2`), `a=1&${key}=[redacted]&b=2`);
    assert.equal(redactSecrets(`x?${key}%3D${value}`), `x?${key}%3D[redacted]`);
    assert.equal(
      redactSecrets(`n%3Fa%3D1%26${key}%253D${value}`),
      `n%3Fa%3D1%26${key}%253D[redacted]`,
    );
    assert.equal(redactSecrets(`{"${key}":"${value}"}`), `{"${key}":"[redacted]"}`);
    assert.equal(redactSecrets(`{"${key}" : "${value}"}`), `{"${key}" : "[redacted]"}`);
  }
  // An OAuth 1.0a header value is quoted.
  const sigKey = 'oauth_signature';
  assert.equal(
    redactSecrets(`OAuth ${sigKey}="${value}", oauth_nonce="n"`),
    `OAuth ${sigKey}=[redacted]", oauth_nonce="n"`,
  );
  for (const envName of ['X_MCP_CLIENT_SECRET', 'X_MCP_BEARER_TOKEN']) {
    assert.equal(redactSecrets(`${envName}=${value}`), `${envName}=[redacted]`);
  }
  // A key that merely ends in a credential name is not one.
  assert.equal(redactSecrets('barcode=123'), 'barcode=123');
});

test('LOG-4: an app-only bearer shape and every exact configured secret are redacted', () => {
  const appBearer = `${'A'.repeat(22)}fake%2Fbearer%3Dvalue`;
  assert.equal(redactSecrets(`token was ${appBearer} here`), 'token was [redacted] here');
  const secret = 'fake secret/with+chars';
  assert.equal(
    redactSecrets(`a ${secret} b ${encodeURIComponent(secret)} c`, [secret]),
    'a [redacted] b [redacted] c',
  );
  // Short "secrets" would shred ordinary text, so they are ignored.
  assert.equal(redactSecrets('a b c', ['a']), 'a b c');
});

test('LOG-4: the logger redacts msg and every string field, including its configured secrets', () => {
  const { logger, lines } = capture('debug', ['fake-known-secret']);
  logger.warn('saw Bearer fake-access-token-0001 and fake-known-secret', {
    detail: 'refresh_token=fake-refresh',
  });
  const line = lines[0] ?? '';
  assert.ok(!line.includes('fake-access-token-0001'));
  assert.ok(!line.includes('fake-known-secret'));
  assert.ok(!line.includes('fake-refresh'));
  assert.match(line, /Bearer \[redacted\]/);
});

// --- LOG-5: error sanitising -----------------------------------------------------------------

test('LOG-5: an error is reduced to kind, name and code — messages and request options never survive', () => {
  // The shape undici errors can take: the outbound request, Authorization header included.
  const undiciLike = Object.assign(new TypeError('fetch failed: Bearer fake-token-0001'), {
    cause: Object.assign(new Error('socket hang up'), {
      code: 'UND_ERR_SOCKET',
      request: { headers: { authorization: 'Bearer fake-token-0001' } },
    }),
    headers: { authorization: 'Bearer fake-token-0001' },
  });
  const sanitized = sanitizeErrorForLog(undiciLike);
  assert.deepEqual(sanitized, { error_name: 'TypeError', error_code: 'UND_ERR_SOCKET' });
  assert.ok(!JSON.stringify(sanitized).includes('fake'));

  assert.deepEqual(sanitizeErrorForLog(authError('Could not find @fakehandle')), {
    error_kind: 'auth',
  });
  assert.deepEqual(
    sanitizeErrorForLog(
      networkError('x', { cause: Object.assign(new Error('y'), { code: 'ETIMEDOUT' }) }),
    ),
    { error_kind: 'network', error_code: 'ETIMEDOUT' },
  );
  assert.deepEqual(sanitizeErrorForLog('a string'), {});
  assert.deepEqual(sanitizeErrorForLog(null), {});
  // A malformed name or code is dropped rather than echoed.
  assert.deepEqual(
    sanitizeErrorForLog({ name: 'has spaces and @handle', code: 'lower case code' }),
    {},
  );
});

// --- LOG-6: never throws --------------------------------------------------------------------

test('LOG-6: a throwing sink or clock never reaches the caller', () => {
  const throwingSink = createLogger({
    level: 'debug',
    sink: () => {
      throw new Error('EPIPE');
    },
    clock: { now: () => FIXED_NOW },
  });
  assert.doesNotThrow(() => throwingSink.error('x'));
  assert.doesNotThrow(() =>
    throwingSink.request({ method: 'GET', path: '/2/users/me', status: 200, ms: 1, outcome: 'ok' }),
  );
  const throwingClock = createLogger({
    level: 'debug',
    sink: () => undefined,
    clock: {
      now: () => {
        throw new Error('clock');
      },
    },
  });
  assert.doesNotThrow(() => throwingClock.info('x'));
});

test('LOG-6: the null logger writes nothing and reports every severity as disabled', () => {
  for (const severity of SEVERITIES) assert.equal(NULL_LOGGER.enabled(severity), false);
  assert.doesNotThrow(() => NULL_LOGGER.error('x'));
});
