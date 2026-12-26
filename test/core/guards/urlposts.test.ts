// The URL rule on its own (docs/07 URLP-*). The end-to-end half is test/mcp/urlposts.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseConfig } from '../../../src/core/config.js';
import { refuseWrite } from '../../../src/core/guards/guard.js';
import { buildWriteGuards } from '../../../src/core/guards/index.js';
import type { AnyToolDef } from '../../../src/core/tooldef.js';
import { xDmSend } from '../../../src/tools/dm.js';
import { xBookmarkFolderCreate } from '../../../src/tools/engagement.js';
import { xListCreate, xListUpdate } from '../../../src/tools/lists.js';
import { createMediaTools } from '../../../src/tools/media.js';
import {
  xArticleDraftCreate,
  xArticlePublish,
  xPostCreate,
  xThreadCreate,
} from '../../../src/tools/posts.js';
import { userContextEnv } from '../../helpers/index.js';

function refusalOf(tool: AnyToolDef, raw: unknown, setting = 'refuse') {
  const config = parseConfig(userContextEnv({ X_MCP_URL_POSTS: setting }));
  return refuseWrite(buildWriteGuards({ config }), tool, tool.input.parse(raw), {
    estimate: { class: 'w:post' },
    resolveCache: undefined,
  });
}

test('URLP-1: the shipped list holds the rule only under refuse', () => {
  const ids = (setting: string): string[] =>
    buildWriteGuards({
      config: parseConfig(userContextEnv({ X_MCP_URL_POSTS: setting })),
    }).map((g) => g.id);
  assert.deepEqual(ids(''), []);
  assert.deepEqual(ids('allow'), []);
  assert.deepEqual(ids('refuse'), ['url-posts']);
});

test('URLP-2: a URL anywhere in a post, a thread or an Article draft is refused', () => {
  const cases: readonly (readonly [AnyToolDef, unknown])[] = [
    [xPostCreate, { text: 'https://a.example/x' }],
    [xPostCreate, { text: 'plain a.example domain' }],
    [xPostCreate, { text: 'node.js is priced as a URL too' }],
    [xThreadCreate, { posts: ['one', { text: 'two https://a.example' }] }],
    [xArticleDraftCreate, { title: 'see a.example', blocks: [{ text: 'none' }] }],
    [xArticleDraftCreate, { title: 'none', blocks: [{ text: 'one' }, { text: 'a.example' }] }],
  ];
  for (const [tool, raw] of cases) {
    const refusal = refusalOf(tool, raw);
    assert.equal(refusal?.id, 'url-posts', JSON.stringify(raw));
    assert.equal(refusal.error.kind, 'policy');
    assert.match(
      refusal.error.message,
      /operator set this server to refuse posts that carry a link/,
    );
    assert.ok(!/X_MCP_|=refuse/.test(refusal.error.message), 'no unlock hint (SEC-F10)');
    assert.ok(!/a\.example|node\.js/.test(refusal.error.message));
    assert.equal(refusalOf(tool, raw, 'allow'), undefined);
  }
});

test('URLP-4: no URL, or a URL outside a post text, passes', () => {
  const [upload] = createMediaTools({});
  assert.ok(upload !== undefined);
  const cases: readonly (readonly [AnyToolDef, unknown])[] = [
    [xPostCreate, { text: 'no link here. Really.' }],
    [xPostCreate, { text: 'a', poll: { options: ['a.example', 'no'], duration_minutes: 60 } }],
    [xDmSend, { participant: '777', text: 'https://a.example' }],
    [xArticlePublish, { article_id: '1' }],
    [xListCreate, { name: 'a.example', description: 'https://a.example' }],
    [xListUpdate, { list_id: '1', description: 'https://a.example' }],
    [xBookmarkFolderCreate, { name: 'a.example' }],
    [upload, { path: 'a.png', alt_text: 'https://a.example' }],
  ];
  for (const [tool, raw] of cases) {
    assert.equal(refusalOf(tool, raw), undefined, JSON.stringify(raw));
  }
});
