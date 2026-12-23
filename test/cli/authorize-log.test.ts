// Request lines of the CLI token-endpoint adapter (docs/04 §6; docs/07 §26 LOG-9): the
// `authorize` code exchange and each `revoke` POST write one line with the endpoint path,
// status and latency — never the form (code, verifier, tokens), the client credentials in
// the headers, or the free-form OAuth error description. Every value is fake.

import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_TOKEN_URL, createFetchTokenExchangeHttp } from '../../src/cli/authorize.js';
import { DEFAULT_REVOKE_URL } from '../../src/cli/revoke.js';
import { createLogger } from '../../src/core/log.js';
import { fakeClock, mockHttp } from '../helpers/index.js';

const S = {
  code: 'SENTINELauthCODE0101',
  verifier: 'SENTINELcodeVERIFIER0102',
  basic: Buffer.from('fake-client:SENTINELclientSECRET0103').toString('base64'),
  secret: 'SENTINELclientSECRET0103',
  token: 'SENTINELrevokedTOKEN0104',
  issued: 'SENTINELissuedTOKEN0105',
  description: 'SENTINELoauthDESCRIPTION0106',
  transport: 'SENTINELtransportMSG0107',
} as const;

function harness() {
  const mock = mockHttp();
  const clock = fakeClock(0);
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line), clock });
  const http = createFetchTokenExchangeHttp(mock.dispatcher, { logger, clock });
  const records = (): Record<string, unknown>[] =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const assertClean = (): void => {
    for (const line of lines) {
      for (const sentinel of Object.values(S)) {
        assert.ok(!line.includes(sentinel), `log line leaked ${sentinel}: ${line}`);
      }
    }
  };
  return { mock, http, records, assertClean };
}

test('LOG-9: the authorize code exchange logs path, status and ms — not the code, verifier or tokens', async () => {
  const { mock, http, records, assertClean } = harness();
  mock.pool
    .intercept({ path: '/2/oauth2/token', method: 'POST' })
    .reply(200, { access_token: S.issued, refresh_token: S.issued });
  mock.pool
    .intercept({ path: '/2/oauth2/token', method: 'POST' })
    .reply(400, { error: 'invalid_request', error_description: S.description });

  const form = { grant_type: 'authorization_code', code: S.code, code_verifier: S.verifier };
  const headers = { authorization: `Basic ${S.basic}` };
  await http(DEFAULT_TOKEN_URL, form, headers);
  await http(DEFAULT_TOKEN_URL, form, headers);

  assertClean();
  const [ok, refused] = records();
  assert.equal(ok?.level, 'info');
  assert.equal(ok?.method, 'POST');
  assert.equal(ok?.path, '/2/oauth2/token');
  assert.equal(ok?.status, 200);
  assert.equal(typeof ok?.ms, 'number');
  assert.equal(refused?.level, 'error');
  assert.equal(refused?.status, 400);
  assert.equal(refused?.oauth_error, 'invalid_request');
  mock.assertDone();
  await mock.close();
});

test('LOG-9: each revoke POST is logged without the revoked token', async () => {
  const { mock, http, records, assertClean } = harness();
  mock.pool.intercept({ path: '/2/oauth2/revoke', method: 'POST' }).reply(200, { revoked: true });

  await http(DEFAULT_REVOKE_URL, { token: S.token, client_id: 'fake-client' }, {});

  assertClean();
  const [line] = records();
  assert.equal(line?.path, '/2/oauth2/revoke');
  assert.equal(line?.status, 200);
  mock.assertDone();
  await mock.close();
});

test('LOG-9: a transport failure is logged with status null and still rejects raw', async () => {
  const { mock, http, records, assertClean } = harness();
  mock.pool
    .intercept({ path: '/2/oauth2/revoke', method: 'POST' })
    .replyWithError(Object.assign(new Error(S.transport), { code: 'ECONNREFUSED' }));

  await assert.rejects(http(DEFAULT_REVOKE_URL, { token: S.token }, {}));

  assertClean();
  const [line] = records();
  assert.equal(line?.status, null);
  assert.equal(line?.outcome, 'network');
  await mock.close();
});
