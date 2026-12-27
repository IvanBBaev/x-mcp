// The kill switch end to end (docs/07 PAUSE-2, PAUSE-3, PAUSE-5): the shipped check list, the real
// composition and a real SDK client, with the flag in a temporary directory. The network is
// the undici MockAgent, so an unexpected request fails loudly.

import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { removePauseFlag, writePauseFlag } from '../../src/api/pauseflag.js';
import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
// The production composition on purpose: these tests are about the real flag file, and every
// configuration here points it at a temporary directory.
// eslint-disable-next-line no-restricted-imports
import { composeServer as composeProduction } from '../../src/mcp/compose.js';
import { composeServer } from '../helpers/compose.js';
import { mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';

const SINCE = '2026-12-26T10:00:00.000Z';
const POST = { text: 'hello' };

async function harness(
  t: TestContext,
  compose = composeProduction,
  dir = mkdtempSync(join(tmpdir(), 'x-mcp-pause-mcp-')),
) {
  const mock = mockHttp();
  const audit: AuditEvent[] = [];
  const writes: WriteCountEntry[] = [];
  const lines: string[] = [];
  const config = parseConfig(
    userContextEnv({
      X_MCP_POLICY: 'full',
      X_MCP_AUDIT_FILE: join(dir, 'audit.jsonl'),
      X_MCP_WRITE_LIMITS: 'write:content=100/h',
      XDG_CONFIG_HOME: dir,
      APPDATA: dir,
    }),
  );
  const composition = compose(config, {
    dispatcher: mock.dispatcher,
    tokens: userTokenStore(),
    auditSink: { record: (event) => audit.push(event) },
    writeCounterStore: {
      readNew: () => ({ reset: false, entries: [] }),
      append: (entry) => {
        writes.push(entry);
      },
    },
    warn: () => undefined,
    logSink: (line) => lines.push(line),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const entry = serveStdio(() => composition.createServer(), { transport: serverTransport });
  const client = new Client({ name: 'pause-test', version: '0.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await entry.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    file: config.pauseFile,
    mock,
    audit,
    writes,
    lines,
    composition,
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }),
  };
}

type Result = Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['call']>>;

function refused(result: Result): { kind: string; message: string; check?: string } {
  assert.equal(result.isError, true, JSON.stringify(result.content));
  const block = result.content[0];
  assert.ok(block?.type === 'text');
  return (JSON.parse(block.text) as { error: ReturnType<typeof refused> }).error;
}

/** docs/04 §3: nothing in the result tells the model how to lift the pause. */
const UNLOCK_HINT = /x-mcp-ai|resume|X_MCP_|paused\.json/i;

test('PAUSE-2: a pause stops a running server at its next write, and only its writes', async (t) => {
  const h = await harness(t);
  assert.ok(h.file.startsWith(h.dir), 'the test never looks at the real directory');
  h.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '1', text: 'hello' } })
    .times(2);
  assert.notEqual((await h.call('x_post_create', POST)).isError, true);
  const spent = h.composition.budget.total();
  const counted = h.writes.length;
  const logged = h.lines.length;

  writePauseFlag(h.file, { since: SINCE, reason: 'too many posts' });
  for (const [tool, args] of [
    ['x_post_create', POST],
    ['x_post_create', { ...POST, dry_run: true }],
    ['x_like_set', { post: '1', action: 'like' }],
  ] as const) {
    const result = await h.call(tool, args);
    const error = refused(result);
    assert.equal(error.kind, 'policy');
    assert.equal(error.check, 'pause');
    assert.match(
      error.message,
      /paused by the operator since 2026-12-26T10:00:00\.000Z\. Reason: "too many posts"/,
    );
    assert.match(error.message, /Only the operator can lift the pause\./);
    assert.doesNotMatch(JSON.stringify(result), UNLOCK_HINT);
    assert.ok(!JSON.stringify(result).includes(h.dir), 'no local path in the result');
    const event = h.audit.at(-1);
    assert.equal(event?.outcome, 'refused');
    assert.equal(event.check, 'pause');
    assert.equal(event.cost_usd, 0);
  }
  assert.equal(h.composition.budget.total(), spent, 'nothing charged');
  assert.equal(h.writes.length, counted, 'no write slot taken');
  assert.ok(!h.lines.slice(logged).some((line) => line.includes('"path"')), 'no request');
  assert.notEqual((await h.call('x_auth_status', {})).isError, true, 'reads still work');

  removePauseFlag(h.file);
  assert.notEqual((await h.call('x_post_create', POST)).isError, true, 'resumed at once');
  h.mock.assertDone();
});

test('PAUSE-3: a damaged flag refuses writes without naming the file', async (t) => {
  const h = await harness(t);
  writePauseFlag(h.file, { since: SINCE });
  writeFileSync(h.file, '');
  const result = await h.call('x_post_create', POST);
  const error = refused(result);
  assert.equal(error.check, 'pause');
  assert.match(error.message, /cannot be used \(malformed\), so writes count as paused/);
  assert.ok(!JSON.stringify(result).includes(h.dir));
  assert.doesNotMatch(JSON.stringify(result), UNLOCK_HINT);
  assert.equal(h.composition.budget.total(), 0);
  assert.deepEqual(h.writes, []);
  h.mock.assertDone();
});

test('PAUSE-2: a composed test server does not see the flag of this machine; production does', async (t) => {
  // One config directory for both, with a valid flag at the default place.
  const production = await harness(t);
  assert.equal(production.file, join(production.dir, 'x-mcp', 'paused.json'));
  writePauseFlag(production.file, { since: SINCE });
  assert.equal(refused(await production.call('x_post_create', POST)).check, 'pause');
  assert.equal(production.composition.budget.total(), 0);
  production.mock.assertDone();

  const standard = await harness(t, composeServer, production.dir);
  assert.equal(standard.file, production.file);
  standard.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '1', text: 'hello' } });
  assert.notEqual((await standard.call('x_post_create', POST)).isError, true);
  standard.mock.assertDone();
});
