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
import type { AnyToolDef } from '../../src/core/tooldef.js';
import { WRITE_CELLS } from '../../src/core/writerate.js';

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

test('CONFIRM-8: long values, long arrays and the whole message are capped', () => {
  const long = confirmMessage(tool, { text: 'é'.repeat(2000) });
  const line = long.split('\n').find((l) => l.startsWith('text: ')) ?? '';
  assert.equal(Array.from(JSON.parse(line.slice('text: '.length)) as string).length, 600);
  assert.ok(line.endsWith('…"'));
  const many = confirmMessage(tool, { ids: Array.from({ length: 40 }, (_, i) => String(i)) });
  assert.match(many, /^ids\[25\]: "24"$/m);
  assert.doesNotMatch(many, /^ids\[26\]/m);
  assert.match(many, /^ids: … 15 more$/m);
  const huge = confirmMessage(
    tool,
    Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'z'.repeat(600)])),
  );
  assert.equal(Array.from(huge).length, 6000);
  assert.ok(huge.endsWith('…'));
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.match(confirmMessage(tool, { c: circular }), /^c: \[unrenderable\]$/m);
});

test('CONFIRM-3/5: every refusal is typed, says nothing was sent or charged, and carries the cell', () => {
  const fixes: Record<ConfirmRefusal, string> = {
    declined: 'agent',
    cancelled: 'agent',
    timeout: 'agent',
    unavailable: 'operator',
    failed: 'operator',
  };
  for (const [refusal, fix] of Object.entries(fixes) as [ConfirmRefusal, string][]) {
    const err = confirmRefusalError(tool, refusal);
    assert.equal(err.kind, 'policy');
    assert.equal(err.retryable, false);
    assert.equal(err.fix, fix, refusal);
    assert.deepEqual(err.data, { cell: 'write:dm', confirmation: refusal });
    assert.match(err.message, /"x_dm_send" needs the user's confirmation/);
    assert.match(err.message, /Nothing was sent or charged\./);
  }
  assert.match(confirmRefusalError(tool, 'timeout').message, /within 5 minutes/);
  assert.match(confirmRefusalError(tool, 'unavailable').message, /X_MCP_CONFIRM_FALLBACK=proceed/);
  const aborted = confirmAbortedError(tool);
  assert.equal(aborted.kind, 'network');
  assert.equal(aborted.retryable, false);
  assert.deepEqual(aborted.data, { cell: 'write:dm', confirmation: 'cancelled' });
});
