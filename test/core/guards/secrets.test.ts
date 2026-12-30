// The outgoing secret scan (docs/07 SCAN-*): the setting's syntax, the built-in rules, the
// operator's patterns, and `outbound` of the tools that gained it for this check. End to end:
// test/mcp/guards.test.ts. Every fake secret is built at run time from parts, so no
// committed string looks like a live credential.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseConfig } from '../../../src/core/config.js';
import { refuseWrite } from '../../../src/core/guards/guard.js';
import { buildWriteGuards } from '../../../src/core/guards/index.js';
import { parseBlockPatterns } from '../../../src/core/guards/secrets.js';
import type { AnyToolDef } from '../../../src/core/tooldef.js';
import { xDmSend } from '../../../src/tools/dm.js';
import { xBookmarkFolderCreate } from '../../../src/tools/engagement.js';
import { xListCreate, xListUpdate } from '../../../src/tools/lists.js';
import { createMediaTools } from '../../../src/tools/media.js';
import { xArticleDraftCreate, xPostCreate, xThreadCreate } from '../../../src/tools/posts.js';
import { userContextEnv } from '../../helpers/index.js';

const KNOWN = { estimate: { class: 'w:post' }, resolveCache: undefined } as const;
const NAME = 'X_MCP_BLOCK_PATTERNS';
const OWN_SECRET = ['own', 'client', 'secret/with+chars'].join('-');
const dashes = '-'.repeat(5);
const pem = (kind: string, edge = 'BEGIN'): string =>
  `${dashes}${edge} ${kind}${['PRIVATE', 'KEY'].join(' ')}${dashes}`;
const APP_BEARER = `${'A'.repeat(22)}fake%2Fbearer%3Dvalue`;
const LONG_RUN = ['fake', 'credential', '0123456789'].join('-');

/** The refusal of one call, or `undefined`. */
function scan(
  value: string,
  tool: AnyToolDef,
  raw: unknown,
  env = userContextEnv({ X_MCP_CLIENT_SECRET: OWN_SECRET }),
): string | undefined {
  const guards = buildWriteGuards({ config: parseConfig({ ...env, [NAME]: value }) });
  assert.equal(guards.filter(({ id }) => id === 'secret-scan').length, 1);
  const refusal = refuseWrite(
    guards.filter(({ id }) => id === 'secret-scan'),
    tool,
    tool.input.parse(raw),
    KNOWN,
  );
  if (refusal !== undefined) {
    assert.equal(refusal.id, 'secret-scan');
    assert.equal(refusal.error.kind, 'policy');
    assert.equal(refusal.error.retryable, false);
  }
  return refusal?.error.message;
}
const post = (value: string, text: string): string | undefined =>
  scan(value, xPostCreate, { text });

test('SCAN-1: unset or blank, there is no scan', () => {
  for (const env of [{}, { [NAME]: '' }, { [NAME]: '  ' }]) {
    const config = parseConfig(userContextEnv(env));
    assert.equal(Object.hasOwn(config, 'blockPatterns'), false);
    assert.ok(!buildWriteGuards({ config }).some(({ id }) => id === 'secret-scan'));
  }
});

test('SCAN-2: entries, escapes and positions', () => {
  assert.deepEqual(parseBlockPatterns('@builtin'), { builtin: true, patterns: [] });
  assert.deepEqual(parseBlockPatterns(' alpha , @builtin,two words '), {
    builtin: true,
    patterns: [
      { entry: 1, text: 'alpha' },
      { entry: 3, text: 'two words' },
    ],
  });
  assert.deepEqual(parseBlockPatterns(String.raw`a\,b,c\\,\@builtin,x@y,\\\,z`), {
    builtin: false,
    patterns: [
      { entry: 1, text: 'a,b' },
      { entry: 2, text: 'c\\' },
      { entry: 3, text: '@builtin' },
      { entry: 4, text: 'x@y' },
      { entry: 5, text: '\\,z' },
    ],
  });
  const most = Array.from({ length: 50 }, (_, i) => `p${i}`).join(',');
  assert.ok(!('error' in parseBlockPatterns(most)));
  assert.ok(!('error' in parseBlockPatterns('x'.repeat(200))));
});

test('SCAN-2: a malformed value stops the start and is not echoed', () => {
  const cases: readonly (readonly [string, RegExp])[] = [
    ['hush-hush,,b1', /entry 2 is empty/],
    ['hush-hush,', /entry 2 is empty/],
    ['@hush-hush', /entry 1 starts with @ but is not @builtin/],
    ['@Builtin', /entry 1 starts with @/],
    ['hush-hush,builtin', /entry 2 is the built-in set without its @/],
    [String.raw`hush\-hush`, /entry 1 has a backslash/],
    ['hush-hush\\', /entry 1 has a backslash/],
    ['h', /entry 1 must be 2 to 200 characters long/],
    [`hush-hush${'x'.repeat(200)}`, /entry 1 must be 2 to 200 characters long/],
    [Array.from({ length: 51 }, () => 'hush-hush').join(','), /takes at most 50 entries/],
  ];
  for (const [value, reason] of cases) {
    assert.throws(
      () => parseConfig(userContextEnv({ [NAME]: value })),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, reason);
        assert.ok(!err.message.includes('hush'), 'the value is not echoed');
        return true;
      },
    );
  }
});

test('SCAN-3: @builtin refuses key blocks, token formats and the configured secrets', () => {
  const refused: readonly (readonly [string, RegExp])[] = [
    [`${pem('RSA ')}\nMIIfake`, /a private key block/],
    [pem(''), /a private key block/],
    [pem('OPENSSH ', 'END'), /a private key block/],
    [`x ${OWN_SECRET} y`, /own configured secrets/],
    [`x ${encodeURIComponent(OWN_SECRET)} y`, /own configured secrets/],
    [`header: Bearer ${LONG_RUN}`, /a token or key format/],
    [`token was ${APP_BEARER}`, /a token or key format/],
    ['{"refresh_token": "fake"}', /a token or key format/],
    ['https://a.example/cb?code=fake', /a token or key format/],
    ['client_secret=fake', /a token or key format/],
  ];
  for (const [text, rule] of refused) {
    const message = post('@builtin', text) ?? assert.fail(`not refused: ${text}`);
    assert.match(message, rule);
    assert.match(message, /The field "text" matches/);
    for (const part of [OWN_SECRET, LONG_RUN, 'fake', 'MII']) assert.ok(!message.includes(part));
  }
  const bearer = ['app', 'only', 'bearer', 'value'].join('-');
  assert.match(
    scan(
      '@builtin',
      xPostCreate,
      { text: bearer },
      { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: bearer },
    ) ?? '',
    /own configured secrets/,
  );
});

test('SCAN-4: ordinary writing passes the built-in set', () => {
  for (const text of [
    'Basic principles of design, and the bearer responsibilities they bring',
    'A'.repeat(60),
    `${'A'.repeat(30)}rgh!`,
    'How to store a private key: never in a post. BEGIN with a vault.',
    'Rotate your token and your password today',
    'barcode=123',
    'https://a.example/x?id=1',
  ]) {
    assert.equal(post('@builtin', text), undefined, text);
  }
  // A secret under 8 characters would match ordinary words, so it is not looked for.
  const short = userContextEnv({ X_MCP_CLIENT_SECRET: 'word' });
  assert.equal(scan('@builtin', xPostCreate, { text: 'a word' }, short), undefined);
});

test('SCAN-5: an operator pattern is a substring in any case, never an expression', () => {
  const message = post('@builtin,Project-Falcon', 'about project-FALCON today') ?? '';
  assert.match(
    message,
    /The field "text" matches operator pattern 2, which the operator's secret scan does not/,
  );
  assert.doesNotMatch(message, /X_MCP_|x-mcp-ai|npx|`/, 'no unlock hint (Q95, SEC-F10)');
  assert.ok(!/falcon/i.test(message), 'neither the pattern nor the text');
  assert.equal(post('a.c', 'abc'), undefined);
  assert.equal(post('(a+)+$', 'aaaaaaaa'), undefined);
  assert.match(post('a.c', 'xA.Cx') ?? '', /operator pattern 1/);
  // Composed and decomposed spellings are the same text.
  assert.match(post('caf\u00e9', 'CAFE\u0301') ?? '', /operator pattern 1/);
  // Patterns alone do not turn the built-in set on.
  assert.equal(post('falcon', pem('RSA ')), undefined);
});

test('SCAN-6: the refusal names the field', () => {
  const field = (tool: AnyToolDef, raw: unknown): string | undefined =>
    /The field "([^"]+)"/.exec(scan('falcon', tool, raw) ?? '')?.[1];
  const poll = { options: ['yes', 'falcon'], duration_minutes: 60 };
  assert.equal(field(xPostCreate, { text: 'a', poll }), 'poll.options[1]');
  assert.equal(field(xThreadCreate, { posts: ['a', 'falcon'] }), 'posts[1]');
  assert.equal(field(xThreadCreate, { posts: ['a', { text: 'falcon' }] }), 'posts[1].text');
  assert.equal(field(xDmSend, { text: 'falcon', participant: '7' }), 'text');
  assert.equal(
    field(xArticleDraftCreate, { title: 'a', blocks: [{ text: 'falcon' }] }),
    'blocks[0].text',
  );
  assert.equal(field(xListCreate, { name: 'falcon' }), 'name');
  assert.equal(field(xListUpdate, { list_id: '1', description: 'falcon' }), 'description');
  assert.equal(field(xBookmarkFolderCreate, { name: 'falcon' }), 'name');
  const [upload] = createMediaTools({});
  assert.ok(upload !== undefined);
  assert.equal(field(upload, { path: 'a.png', alt_text: 'falcon' }), 'alt_text');
  // The file is not text of the call: its name stays on this machine.
  assert.equal(field(upload, { path: 'falcon.png' }), undefined);
  // A text the input does not hold as is falls back to its position.
  const derived = (outbound: { texts: string[]; urls: string[] }): AnyToolDef => ({
    ...xPostCreate,
    outbound: () => ({ ...outbound, recipients: [] }),
  });
  assert.equal(field(derived({ texts: ['a', 'falcon'], urls: [] }), { text: 'x' }), 'text 2');
  assert.equal(field(derived({ texts: ['a'], urls: ['falcon.example'] }), { text: 'x' }), 'URL 1');
});

test('SCAN-7: lists, folders and media alt text declare what they send', () => {
  const outboundOf = (tool: AnyToolDef, raw: unknown): unknown =>
    tool.outbound?.(tool.input.parse(raw));
  const both = { texts: ['n', 'see a.example'], urls: ['a.example'], recipients: [] };
  const none = { texts: [], urls: [], recipients: [] };
  assert.deepEqual(outboundOf(xListCreate, { name: 'n', description: 'see a.example' }), both);
  assert.deepEqual(
    outboundOf(xListUpdate, { list_id: '1', name: 'n', description: 'see a.example' }),
    both,
  );
  assert.deepEqual(outboundOf(xListUpdate, { list_id: '1', private: true }), none);
  assert.deepEqual(outboundOf(xBookmarkFolderCreate, { name: 'n' }), { ...none, texts: ['n'] });
  const [upload] = createMediaTools({});
  assert.ok(upload !== undefined);
  assert.deepEqual(outboundOf(upload, { path: 'a.png' }), none);
  assert.deepEqual(outboundOf(upload, { path: 'a.png', alt_text: 'a.example' }), {
    texts: ['a.example'],
    urls: ['a.example'],
    recipients: [],
  });
});
