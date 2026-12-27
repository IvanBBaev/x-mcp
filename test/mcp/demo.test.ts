// Demo mode end to end (docs/07 DEMO-3 to DEMO-7): the real composition and a real SDK client.
// The HTTP dispatcher is the undici MockAgent with no route at all and the global fetch throws, so
// any outbound request fails the test; the injected stores count every touch.

import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { pauseFlagReader, writePauseFlag } from '../../src/api/pauseflag.js';
import { parseConfig } from '../../src/core/config.js';
import { DEMO_IDS, DEMO_LISTS, DEMO_POSTS, DEMO_USERS } from '../../src/demo/data.js';
import { composeServer } from '../helpers/compose.js';
import { inMemoryTokenStore, mockHttp } from '../helpers/index.js';

const READ_MARK = /^\[demo\] Not from X: canned data and demo cost figures\./;
const WRITE_MARK = /^\[demo\] Nothing was sent to X: canned answer and demo cost figures\./;

async function harness(t: TestContext, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'x-mcp-demo-'));
  const config = parseConfig({
    X_MCP_DEMO: '1',
    X_MCP_POLICY: 'full',
    X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
    X_MCP_CREDIT_BUDGET: '1000',
    X_MCP_BUDGET_MODE: 'hard',
    X_MCP_MEDIA_DIR: dir,
    XDG_CONFIG_HOME: dir,
    APPDATA: dir,
    ...env,
  });
  const mock = mockHttp();
  const tokens = inMemoryTokenStore();
  const touched: string[] = [];
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => {
    touched.push('fetch');
    return Promise.reject(new Error('demo mode used the global fetch'));
  };
  const composition = composeServer(config, {
    readPause: pauseFlagReader(config.pauseFile),
    dispatcher: mock.dispatcher,
    tokens,
    ledgerStore: {
      readNew: () => {
        touched.push('ledger read');
        return { reset: false, entries: [] };
      },
      append: () => void touched.push('ledger append'),
    },
    writeCounterStore: {
      readNew: () => {
        touched.push('counter read');
        return { reset: false, entries: [] };
      },
      append: () => void touched.push('counter append'),
    },
    warn: () => undefined,
    logSink: () => undefined,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const entry = serveStdio(() => composition.createServer(), { transport: serverTransport });
  const client = new Client(
    { name: 'demo-test', version: '0.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler('elicitation/create', (request) => {
    asked.push(request.params.message);
    return { action: 'accept', content: { confirm: true } };
  });
  await client.connect(clientTransport);
  t.after(async () => {
    globalThis.fetch = realFetch;
    await client.close();
    await entry.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    config,
    composition,
    client,
    asked,
    untouched: () => {
      assert.deepEqual(touched, []);
      assert.equal(tokens.loadCount(), 0);
      assert.equal(tokens.persistCount(), 0);
    },
    call: async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const block = result.content[0];
      assert.ok(block?.type === 'text');
      return { isError: result.isError === true, text: block.text, json: parse(block.text) };
    },
  };
}

interface Answer {
  readonly data?: unknown;
  readonly summary?: string;
  readonly error?: { readonly kind: string; readonly message: string };
}

function parse(text: string): Answer {
  return JSON.parse(text) as Answer;
}

/** One valid input for every tool. A new tool without a line here fails the first test. */
function inputs(image: string): Record<string, Record<string, unknown>> {
  const user = DEMO_USERS[1]?.id ?? '';
  const post = DEMO_POSTS[0]?.id ?? '';
  const list_id = DEMO_LISTS[0]?.id ?? '';
  const query = 'demo';
  return {
    x_auth_status: {},
    x_rate_limit_status: {},
    x_post_get: { ids: [post] },
    x_post_create: { text: 'hello' },
    x_post_delete: { id: post },
    x_post_hide_reply: { reply_id: post, action: 'hide' },
    x_thread_create: { posts: [{ text: 'one' }, { text: 'two' }] },
    x_article_draft_create: { title: 'Demo', blocks: [{ type: 'unstyled', text: 'hello' }] },
    x_article_publish: { article_id: DEMO_IDS.article },
    x_user_get: { users: [user] },
    x_search_recent: { query },
    x_post_counts_recent: { query },
    x_news_search: { query },
    x_news_get: { news_id: DEMO_IDS.news },
    x_like_set: { post, action: 'like' },
    x_repost_set: { post, action: 'repost' },
    x_bookmark_set: { post, action: 'add' },
    x_bookmarks_list: {},
    x_bookmark_folders_list: {},
    x_bookmark_folder_posts: { folder_id: DEMO_IDS.folder },
    x_bookmark_folder_create: { name: 'Demo' },
    x_timeline_home: {},
    x_timeline_mentions: {},
    x_timeline_user: { user },
    x_follow_set: { user, action: 'follow' },
    x_mute_set: { user, action: 'mute' },
    x_block_set: { user, action: 'block' },
    x_followers_list: { user },
    x_following_list: { user },
    x_user_search: { query },
    x_list_create: { name: 'Demo' },
    x_list_update: { list_id, name: 'Demo' },
    x_list_delete: { list_id },
    x_list_get: { list_id },
    x_lists_owned: {},
    x_list_member_set: { list_id, user, action: 'add' },
    x_list_members: { list_id },
    x_list_timeline: { list_id },
    x_list_follow_set: { list_id, action: 'follow' },
    x_list_pin_set: { list_id, action: 'pin' },
    x_media_upload: { path: image },
    x_media_status: { media_id: DEMO_IDS.media },
    x_dm_events_list: {},
    x_dm_conversation_events_list: { conversation_id: DEMO_IDS.dmConversation },
    x_dm_participant_events_list: { participant: user },
    x_dm_send: { participant: user, text: 'hello' },
    x_search_archive: { query },
    x_post_counts_archive: { query },
    x_usage_get: {},
  };
}

test('DEMO-3, DEMO-4, DEMO-7: every tool answers with the mark, no request, no token, no file', async (t) => {
  const h = await harness(t);
  // Two tools accept only an app-only token; that refusal is the same in demo mode.
  const appOnly = await harness(t, { X_MCP_AUTH_MODE: 'app-only' });
  const image = join(h.dir, 'demo.png');
  writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const before = readdirSync(h.dir, { recursive: true });
  const table = inputs(image);
  assert.deepEqual(
    Object.keys(table).sort(),
    h.composition.registry
      .all()
      .map((tool) => tool.name)
      .sort(),
  );
  for (const [name, args] of Object.entries(table)) {
    const { isError, text, json } = await (
      ['x_post_counts_archive', 'x_usage_get'].includes(name) ? appOnly : h
    ).call(name, args);
    assert.equal(isError, false, `${name}: ${text}`);
    const read = h.composition.registry.get(name)?.policy.startsWith('read:') === true;
    assert.match(json.summary ?? '', read ? READ_MARK : WRITE_MARK, name);
    // docs/04 §3: the model is told that this is a demo, never how to leave it.
    assert.doesNotMatch(text, /X_MCP_DEMO/, name);
  }
  h.untouched();
  appOnly.untouched();
  assert.deepEqual(readdirSync(h.dir, { recursive: true }), before, 'demo mode writes no file');
});

test('DEMO-4: x_auth_status says demo and names no account', async (t) => {
  const h = await harness(t);
  const { json, text } = await h.call('x_auth_status', {});
  assert.match(json.summary ?? '', /auth: demo \(no account\)/);
  assert.match(text, /no account is signed in and no token store is open/);
  assert.ok(!text.includes('token_store'));
  assert.ok(!text.includes('demo_account_alpha'), 'the demo profile is not shown as a sign-in');
});

test('DEMO-5: what has no canned answer is refused as such, not as an X outage', async (t) => {
  const h = await harness(t);
  const unknown = await h.call('x_user_get', { users: ['@some_handle'] });
  assert.match(unknown.json.summary ?? '', /^\[demo\] .* 0 user\(s\), 1 missing/);
  const list = await h.call('x_list_get', { list_id: '42' });
  assert.equal(list.isError, true);
  assert.equal(list.json.error?.kind, 'not-found');
  assert.match(list.json.error.message, /^\[demo\] .*is not in the demo data/);
  h.untouched();
});

test('DEMO-6: policy, budget, pause and confirmation behave as with a real account', async (t) => {
  const readonly = await harness(t, { X_MCP_POLICY: 'read-only' });
  const refused = await readonly.call('x_post_create', { text: 'hello' });
  assert.equal(refused.isError, true);
  assert.equal(readonly.composition.budget.total(), 0);

  const poor = await harness(t, { X_MCP_CREDIT_BUDGET: '0.001' });
  const over = await poor.call('x_post_create', { text: 'hello' });
  assert.equal(over.json.error?.kind, 'budget');
  assert.match(over.json.error.message, /^\[demo\] /);
  assert.equal(poor.composition.budget.total(), 0);

  const paused = await harness(t);
  writePauseFlag(paused.config.pauseFile, { since: '2026-12-26T10:00:00.000Z' });
  const stopped = await paused.call('x_post_create', { text: 'hello' });
  assert.equal(stopped.json.error?.kind, 'policy');
  assert.match(stopped.json.error.message, /^\[demo\] .*paused/);
  assert.equal(paused.composition.budget.total(), 0);

  const asking = await harness(t, { X_MCP_CONFIRM_WRITES: 'all' });
  const posted = await asking.call('x_post_delete', { id: DEMO_POSTS[0]?.id ?? '' });
  assert.equal(posted.isError, false, posted.text);
  assert.equal(asking.asked.length, 1);
  assert.match(asking.asked[0] ?? '', /^\[demo\] Nothing will be sent to X\. /);
});

test('DEMO-6: tools/list is the same with demo mode on and off', async (t) => {
  const on = await harness(t);
  const off = composeServer(
    parseConfig({
      X_MCP_AUTH_MODE: 'oauth2',
      X_OAUTH2_CLIENT_ID: 'test-client',
      X_MCP_POLICY: 'full',
      X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
      XDG_CONFIG_HOME: on.dir,
      APPDATA: on.dir,
    }),
    { tokens: inMemoryTokenStore(), warn: () => undefined, logSink: () => undefined },
  );
  assert.equal(
    JSON.stringify(on.composition.registry.listForMcp()),
    JSON.stringify(off.registry.listForMcp()),
  );
});

test('DEMO-7: caps and the session figure count in memory only, and no audit file appears', async (t) => {
  const h = await harness(t, {
    X_MCP_WRITE_LIMITS: 'write:content=1/h',
    X_MCP_DAILY_BUDGET: '5',
    X_MCP_AUDIT_FILE: join(tmpdir(), 'x-mcp-demo-never', 'audit.jsonl'),
  });
  assert.equal(h.config.auditFile, undefined);
  assert.equal((await h.call('x_post_create', { text: 'one' })).isError, false);
  assert.ok(h.composition.budget.total() > 0);
  const second = await h.call('x_post_create', { text: 'two' });
  assert.equal(second.isError, true, 'the cap stops the second write');
  assert.match(second.json.error?.message ?? '', /^\[demo\] /);
  h.untouched();
  assert.deepEqual(readdirSync(h.dir), []);
});
