// The URL rule through the real composition (docs/07 URLP-*): `X_MCP_URL_POSTS` alone turns it
// on, with a budget, a write cap and a confirmation behind it that must all stay untouched. The
// network is the undici MockAgent: a request without an interceptor fails loudly.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { ElicitResult } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import { buildWriteGuards } from '../../src/core/guards/index.js';
import { composeServer } from '../../src/mcp/compose.js';
import { loadFixture, mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';

const HOST = 'secret-host.example';
const LINK = `https://${HOST}/path`;
const REVISIONS = ['2025-11-25', '2026-07-28'] as const;

async function harness(revision: (typeof REVISIONS)[number], env: Record<string, string>) {
  const mock = mockHttp();
  const audit: AuditEvent[] = [];
  const writes: WriteCountEntry[] = [];
  const lines: string[] = [];
  const asked = { count: 0 };
  const composition = composeServer(
    parseConfig(
      userContextEnv({
        X_MCP_POLICY: 'full',
        X_MCP_POLICY_ALLOW: 'write:dm',
        X_MCP_AUDIT_FILE: '/unused/audit.jsonl',
        X_MCP_WRITE_LIMITS: 'total=100/h',
        X_MCP_CONFIRM_WRITES: 'write:content',
        X_MCP_LOG_LEVEL: 'debug',
        // No pause flag of this machine is read.
        XDG_CONFIG_HOME: '/unused',
        APPDATA: '/unused',
        ...env,
      }),
    ),
    {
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
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const entry = serveStdio(() => composition.createServer(), { transport: serverTransport });
  const client = new Client(
    { name: 'urlposts-test', version: '0.0.0' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: revision === '2025-11-25' ? 'legacy' : 'auto' },
    },
  );
  client.setRequestHandler('elicitation/create', (): ElicitResult => {
    asked.count += 1;
    return { action: 'accept', content: {} };
  });
  await client.connect(clientTransport);
  assert.equal(client.getNegotiatedProtocolVersion(), revision);
  return {
    client,
    composition,
    mock,
    audit,
    writes,
    lines,
    asked,
    call: async (name: string, args: object) => {
      const result = await client.callTool({ name, arguments: { ...args } });
      const block = result.content[0];
      assert.ok(block !== undefined && block.type === 'text');
      return { isError: result.isError === true, text: block.text };
    },
    close: async () => {
      mock.assertDone();
      await client.close();
      await entry.close();
      await mock.close();
    },
  };
}

const WITH_URL: readonly (readonly [string, object])[] = [
  ['x_post_create', { text: `see ${LINK}` }],
  ['x_post_create', { text: `see ${LINK}`, dry_run: true }],
  ['x_thread_create', { posts: ['fine', `then ${LINK}`] }],
  ['x_thread_create', { posts: ['fine', `then ${LINK}`], dry_run: true }],
  ['x_article_draft_create', { title: 'fine', blocks: [{ text: LINK }] }],
];

for (const revision of REVISIONS) {
  test(`URLP-2/URLP-3: refuse stops a URL before any effect (${revision})`, async () => {
    const h = await harness(revision, { X_MCP_URL_POSTS: 'refuse' });
    for (const [tool, args] of WITH_URL) {
      const { isError, text } = await h.call(tool, args);
      assert.ok(isError, text);
      const { error } = JSON.parse(text) as {
        error: { kind: string; check?: string; message: string };
      };
      assert.equal(error.kind, 'policy');
      assert.equal(error.check, 'url-posts');
      assert.match(error.message, /operator set this server to refuse posts that carry a link/);
      assert.ok(!text.includes('X_MCP_'), 'no unlock hint (SEC-F10)');
      assert.ok(!text.includes(HOST), 'the URL is not echoed');
    }
    assert.equal(h.composition.budget.total(), 0, 'nothing charged');
    assert.deepEqual(h.writes, [], 'no write-rate slot taken');
    assert.equal(h.asked.count, 0, 'nobody asked');
    assert.ok(!h.lines.some((line) => line.includes('"path"')), 'no request line');
    assert.equal(h.audit.length, WITH_URL.length);
    assert.ok(h.audit.every((e) => e.outcome === 'refused' && e.check === 'url-posts'));
    assert.ok(!JSON.stringify([h.audit, h.lines]).includes(HOST), 'never logged');
    await h.close();
  });
}

test('URLP-4: under refuse a post without a URL and a DM with one are sent', async () => {
  const h = await harness('2025-11-25', { X_MCP_URL_POSTS: 'refuse' });
  h.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST' })
    .reply(201, { data: { id: '1', text: 'hello' } });
  h.mock.pool
    .intercept({ path: '/2/dm_conversations/with/777/messages', method: 'POST' })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  for (const [tool, args] of [
    ['x_post_create', { text: 'hello' }],
    ['x_dm_send', { participant: '777', text: LINK }],
  ] as const) {
    const { isError, text } = await h.call(tool, args);
    assert.ok(!isError, text);
  }
  await h.close();
});

test('URLP-4: the rule covers three tools of the catalog and no others', async () => {
  const h = await harness('2025-11-25', { X_MCP_URL_POSTS: 'refuse' });
  const guard = buildWriteGuards({
    config: parseConfig(userContextEnv({ X_MCP_URL_POSTS: 'refuse' })),
  }).find((g) => g.id === 'url-posts');
  assert.ok(guard !== undefined);
  const withText = h.composition.registry.all().filter((tool) => tool.outbound !== undefined);
  const names = (covered: boolean): string[] =>
    withText
      .filter((tool) => guard.applies(tool) === covered)
      .map((tool) => tool.name)
      .sort();
  assert.deepEqual(names(true), ['x_article_draft_create', 'x_post_create', 'x_thread_create']);
  // A new tool that sends text lands here: decide whether it makes a post.
  assert.deepEqual(names(false), [
    'x_bookmark_folder_create',
    'x_dm_send',
    'x_list_create',
    'x_list_update',
    'x_media_upload',
  ]);
  await h.close();
});

test('URLP-1: unset and allow give the same surface and the same URL post', async () => {
  const seen: string[] = [];
  for (const env of [{}, { X_MCP_URL_POSTS: 'allow' }, { X_MCP_URL_POSTS: 'refuse' }]) {
    const h = await harness('2025-11-25', env);
    const surface = JSON.stringify((await h.client.listTools()).tools);
    if (env.X_MCP_URL_POSTS === 'refuse') {
      assert.ok(seen[0]?.startsWith(surface), 'refuse does not change tools/list either');
    } else {
      h.mock.pool
        .intercept({ path: '/2/tweets', method: 'POST' })
        .reply(201, { data: { id: '1', text: 'x' } });
      const sent = await h.call('x_post_create', { text: `see ${LINK}` });
      assert.ok(!sent.isError, sent.text);
      assert.equal(h.composition.budget.total(), 0.2);
      seen.push(surface + sent.text);
    }
    await h.close();
  }
  assert.equal(seen[0], seen[1]);
});
