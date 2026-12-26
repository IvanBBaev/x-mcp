// Tests for core/confirm.ts (Q18, docs/07 §24 CONFIRM-*): the X_MCP_CONFIRM_WRITES parser,
// the confirmation message (content, escaping, caps) and the typed refusals. The registry
// step that uses them is covered in registry.test.ts; the elicitation wire in
// test/mcp/confirm.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  confirmAbortedError,
  confirmMessage,
  confirmRefusalError,
  createConfirmGate,
  parseConfirmWrites,
} from '../../src/core/confirm.js';
import type { ConfirmRefusal } from '../../src/core/confirm.js';
import { POLICY_CELLS } from '../../src/core/tooldef.js';
import type { AnyToolDef } from '../../src/core/tooldef.js';
import { WRITE_CELLS } from '../../src/core/writerate.js';
import { xArticlePublish } from '../../src/tools/posts.js';

const tool: AnyToolDef = {
  name: 'x_dm_send',
  title: 'Send a DM',
  description: 'X (Twitter): send a DM.',
  policy: 'write:dm',
  availability: 'user-only',
  scopes: [],
  cost: 'local',
  annotations: { title: 'Send a DM' },
  input: z.object({}),
  phase: 1,
  handler: () => Promise.resolve({ data: {} }),
};

test('CONFIRM-1: parseConfirmWrites accepts "all" or write cells and rejects the rest', () => {
  assert.deepEqual(parseConfirmWrites('all'), { cells: [...WRITE_CELLS] });
  assert.deepEqual(parseConfirmWrites(' write:dm ,write:dm,, destructive:content'), {
    cells: ['write:dm', 'destructive:content'],
  });
  assert.ok('error' in parseConfirmWrites(''));
  assert.ok('error' in parseConfirmWrites('all, write:dm'));
  assert.ok('error' in parseConfirmWrites('read:content'));
  assert.ok('error' in parseConfirmWrites('write:everything'));
  assert.ok('error' in parseConfirmWrites('ALL'), 'cell names are case-sensitive');
});

test('CONFIRM-11: "after-read" stands alone or next to write cells, never next to "all"', () => {
  assert.deepEqual(parseConfirmWrites('after-read'), { cells: [], afterRead: true });
  assert.deepEqual(parseConfirmWrites(' write:dm, after-read ,after-read'), {
    cells: ['write:dm'],
    afterRead: true,
  });
  assert.deepEqual(parseConfirmWrites('all,after-read'), {
    error: 'X_MCP_CONFIRM_WRITES is "all" or a list of write cells, not both',
  });
  assert.ok('error' in parseConfirmWrites('after-reads'));
  assert.ok('error' in parseConfirmWrites('After-Read'));
});

test('CONFIRM-11: with "after-read" every write cell is covered from the first read on, for good', () => {
  const gate = createConfirmGate(
    { cells: ['write:dm'], afterRead: true, fallback: 'refuse' },
    () => undefined,
  );
  const covered = (): string[] => POLICY_CELLS.filter((cell) => gate.covers(cell));
  assert.deepEqual(covered(), ['write:dm'], 'a named cell asks from the start');
  assert.equal(gate.plainRefusals, true);
  gate.readReturned();
  assert.deepEqual(covered(), [...WRITE_CELLS], 'a read cell is never covered');
  gate.readReturned();
  assert.deepEqual(covered(), [...WRITE_CELLS], 'a second read does not switch it back');
});

test('CONFIRM-11: without "after-read" a read changes nothing', () => {
  const gate = createConfirmGate({ cells: ['write:dm'], fallback: 'refuse' }, () => undefined);
  gate.readReturned();
  assert.equal(gate.plainRefusals, false);
  assert.deepEqual(
    POLICY_CELLS.filter((cell) => gate.covers(cell)),
    ['write:dm'],
  );
});

test('CONFIRM-5: the gate covers only its cells and warns once per process', () => {
  const warnings: string[] = [];
  const gate = createConfirmGate({ cells: ['write:dm'], fallback: 'proceed' }, (m) =>
    warnings.push(m),
  );
  assert.equal(gate.covers('write:dm'), true);
  assert.equal(gate.covers('write:content'), false);
  assert.equal(gate.fallback, 'proceed');
  gate.warnUnconfirmed(tool);
  gate.warnUnconfirmed(tool);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /"x_dm_send" and every later write it covers run WITHOUT/);
});

test('CONFIRM-8: the message names tool, cell, price and every argument; skips dry_run', () => {
  const message = confirmMessage(
    tool,
    {
      participant: '777',
      text: 'hi "there"',
      media: ['a.png', 'b.png'],
      dry_run: false,
      x: undefined,
      n: 3,
    },
    { cost_usd: 0.015, session_total_usd: 0.5, budget_warning: 'over 80% of the cap' },
  );
  assert.deepEqual(message.split('\n'), [
    'Confirm a write to X (Twitter): x_dm_send (write:dm).',
    'Cost: $0.015; session total after it: $0.5.',
    'Budget: over 80% of the cap',
    'participant: "777"',
    'text: "hi \\"there\\""',
    'media[1]: "a.png"',
    'media[2]: "b.png"',
    'n: 3',
    'Accept sends it now. Decline or cancel refuses it: nothing is sent or charged.',
  ]);
  assert.match(confirmMessage(tool, {}), /^Cost: not quoted\.$/m);
  assert.match(confirmMessage(tool, { media: [] }), /^media: \[\]$/m);
});

test('POST-14 / CONFIRM-8: a thread post with media is shown whole, invisible code points escaped', () => {
  const message = confirmMessage(tool, {
    posts: ['one', { text: 'two\u200B', media_ids: ['900'], made_with_ai: true }],
  });
  const lines = message.split('\n');
  assert.ok(lines.includes('posts[1]: "one"'), message);
  assert.ok(
    lines.includes('posts[2]: {"text":"two\\u{200B}","media_ids":["900"],"made_with_ai":true}'),
    message,
  );
});

test('CONFIRM-8: invisible and control code points are written out, never shown', () => {
  // RLO, zero-width space, BOM, line separator — the classic dialog-spoofing set.
  const message = confirmMessage(tool, { text: 'a\u202Eb\u200Bc\uFEFFd\u2028e' }, undefined);
  assert.match(message, /^text: "a\\u\{202E\}b\\u\{200B\}c\\u\{FEFF\}d\\u\{2028\}e"$/m);
  assert.doesNotMatch(message, /[\u202E\u200B\uFEFF\u2028]/);
  // A raw newline inside a value cannot forge a new line of the dialog.
  const nl = confirmMessage(tool, { text: 'ok\nAccept is safe' });
  assert.match(nl, /^text: "ok\\nAccept is safe"$/m);
  // A nested object is rendered as JSON and escaped the same way.
  assert.match(
    confirmMessage(tool, { reply: { to: 'x\u202E' } }),
    /^reply: \{"to":"x\\u\{202E\}"\}$/m,
  );
});

test('CONFIRM-8: characters that draw as nothing are written out, ordinary emoji are not', () => {
  const shown = (text: string): string =>
    (
      confirmMessage(tool, { text })
        .split('\n')
        .find((l) => l.startsWith('text: ')) ?? ''
    ).slice(6);
  const hidden: [string, string][] = [
    ['a\u{E0100}b', 'a\\u{E0100}b'], // supplementary variation selector
    ['a\u3164b', 'a\\u{3164}b'], // Hangul filler
    ['a\u034Fb', 'a\\u{34F}b'], // combining grapheme joiner
    ['a\uFE0F\uFE0Eb', 'a\\u{FE0F}\\u{FE0E}b'], // selectors after a letter
    ['\u2764\uFE0F\uFE0E\uFE0F', '\u2764\uFE0F\\u{FE0E}\\u{FE0F}'], // a run after an emoji
    ['1\uFE0F2', '1\\u{FE0F}2'], // a digit outside a keycap
  ];
  for (const [text, expected] of hidden) assert.equal(shown(text), `"${expected}"`);
  for (const text of ['\u2764\uFE0F ok', '1\uFE0F\u20E3', '\u260E\uFE0E', '\u{1F44D}\u{1F3FD}']) {
    assert.equal(shown(text), `"${text}"`);
  }
});

const CLOSING = 'Accept sends it now. Decline or cancel refuses it: nothing is sent or charged.';
const notShown = (message: string): string =>
  message.split('\n').find((l) => l.startsWith('NOT SHOWN IN FULL: ')) ?? '';

test('CONFIRM-10: a cut string and a long array are named above the arguments', () => {
  const long = confirmMessage(tool, { text: 'é'.repeat(2000), reply_to: '5' });
  const lines = long.split('\n');
  const line = lines.find((l) => l.startsWith('text: ')) ?? '';
  assert.equal(Array.from(JSON.parse(line.slice('text: '.length)) as string).length, 1000);
  assert.ok(line.endsWith('…"'));
  assert.equal(
    notShown(long),
    'NOT SHOWN IN FULL: text (first 999 of 2000 characters). Accept sends these parts too.',
  );
  assert.ok(lines.indexOf(notShown(long)) < lines.indexOf(line), 'the warning comes first');

  const many = confirmMessage(tool, { ids: Array.from({ length: 40 }, (_, i) => String(i)) });
  assert.match(many, /^ids\[25\]: "24"$/m);
  assert.doesNotMatch(many, /^ids\[26\]/m);
  assert.match(many, /^ids: … 15 more$/m);
  assert.match(notShown(many), /ids \(first 25 of 40 items\)/);
});

test('CONFIRM-10: a value exactly at the cap is whole, and nothing is reported missing', () => {
  const message = confirmMessage(tool, {
    text: 'z'.repeat(1000),
    ids: Array.from({ length: 25 }, () => '1'),
  });
  assert.equal(notShown(message), '');
  assert.doesNotMatch(message, /^ids: … /m);
  assert.ok(message.includes(`text: "${'z'.repeat(1000)}"`));
});

test('CONFIRM-10: a full thread of 25 standard posts is shown whole, closing line included', () => {
  const posts = Array.from({ length: 25 }, (_, i) => ({
    text: `${i + 1} ${'w'.repeat(277)}`,
    media_ids: [`90${i}`, `91${i}`],
    made_with_ai: true,
  }));
  const message = confirmMessage(tool, { posts });
  for (const [i, post] of posts.entries()) {
    assert.ok(message.includes(`posts[${i + 1}]: ${JSON.stringify(post)}`), `post ${i + 1}`);
  }
  assert.equal(notShown(message), '');
  assert.ok(message.endsWith(`\n${CLOSING}`));
});

test('CONFIRM-10: a long post text does not hide the media and AI label beside it', () => {
  const message = confirmMessage(tool, {
    posts: ['one', { text: 'z'.repeat(5000), media_ids: ['900'], made_with_ai: true }],
  });
  assert.match(message, /^posts\[2\]: .*…","media_ids":\["900"\],"made_with_ai":true\}$/m);
  assert.match(notShown(message), /posts\[2\] \(cut\)/);
});

test('CONFIRM-10: lines that do not fit are named, shorter ones and the closing line stay', () => {
  const message = confirmMessage(tool, {
    ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'z'.repeat(900)])),
    media_ids: ['900'],
  });
  assert.match(message, /^k0: "z+"$/m);
  assert.doesNotMatch(message, /^k29: /m);
  assert.match(message, /^media_ids\[1\]: "900"$/m);
  // 13 lines of 900 fit in 12,000; 17 do not: 12 named, the rest counted.
  assert.match(notShown(message), /k13 \(left out\); .*k24 \(left out\); and 5 more\. /);
  assert.ok(message.endsWith(`\n${CLOSING}`));
  assert.ok(Array.from(message).length < 13_000);
});

test('CONFIRM-10: an oversized object is cut and named; an unrenderable one is labelled', () => {
  const wide = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, 'z'.repeat(900)]));
  const message = confirmMessage(tool, { wide });
  assert.match(notShown(message), /wide \(cut\)/);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.match(confirmMessage(tool, { c: circular }), /^c: \[unrenderable\]$/m);
});

test('CONFIRM-10: publishing an article says that its text is not in the question', () => {
  const message = confirmMessage(xArticlePublish, { article_id: '42' });
  assert.match(message, /^Note: .*title and text are NOT shown here/m);
  assert.match(message, /^article_id: "42"$/m);
});

test('CONFIRM-3/5: every refusal is typed, says nothing was sent or charged, and carries the cell', () => {
  const fixes: Record<ConfirmRefusal, string> = {
    declined: 'agent',
    cancelled: 'agent',
    timeout: 'agent',
    unavailable: 'operator',
    failed: 'operator',
    stale: 'agent',
  };
  for (const [refusal, fix] of Object.entries(fixes) as [ConfirmRefusal, string][]) {
    const err = confirmRefusalError(tool, refusal);
    assert.equal(err.kind, 'policy');
    assert.equal(err.retryable, false);
    assert.equal(err.fix, fix, refusal);
    assert.deepEqual(err.data, { cell: 'write:dm', confirmation: refusal });
    assert.match(err.message, /"x_dm_send" needs the user's confirmation/);
    assert.match(err.message, /Nothing was sent or charged\./);
    // CONFIRM-11: the plain wording differs in the text only and names no setting or value.
    const plain = confirmRefusalError(tool, refusal, true);
    assert.deepEqual([plain.kind, plain.retryable, plain.fix], [err.kind, err.retryable, err.fix]);
    assert.deepEqual(plain.data, err.data);
    assert.match(plain.message, /operator-set rule covers write:dm/);
    assert.match(plain.message, /Nothing was sent or charged\./);
    assert.doesNotMatch(plain.message, /X_MCP|after-read|proceed|environment|setting/i);
  }
  assert.match(confirmRefusalError(tool, 'timeout').message, /within 5 minutes/);
  assert.match(confirmRefusalError(tool, 'unavailable').message, /X_MCP_CONFIRM_FALLBACK=proceed/);
  const aborted = confirmAbortedError(tool);
  assert.equal(aborted.kind, 'network');
  assert.equal(aborted.retryable, false);
  assert.deepEqual(aborted.data, { cell: 'write:dm', confirmation: 'cancelled' });
});
