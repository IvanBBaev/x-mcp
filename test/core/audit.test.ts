// Q16 — the write audit's id-only filter (core/audit, docs/07 §22 AUDIT-3). A value reaches
// an event only when it is an all-digits id under an id-shaped key, so text, handles, URLs
// and paths cannot pass whatever field they sit in.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as fc from 'fast-check';

import {
  auditAction,
  auditErrorClass,
  isAuditedCell,
  resultIds,
  targetIds,
} from '../../src/core/audit.js';
import { XError, policyError } from '../../src/core/errors.js';

test('AUDIT-2: every cell but read:* is audited', () => {
  assert.equal(isAuditedCell('read:content'), false);
  assert.equal(isAuditedCell('write:content'), true);
  assert.equal(isAuditedCell('write:dm'), true);
  assert.equal(isAuditedCell('destructive:content'), true);
});

test('AUDIT-3: targets keep digit ids and drop handles, URLs and free text', () => {
  assert.deepEqual(
    targetIds({
      text: '12345',
      reply_to_id: '1800000000000000000',
      user: '@someone',
      post: 'https://x.com/a/status/1800000000000000000',
      participant: '777',
      media_ids: ['11', 'abc', '22', '11'],
      title: 'My draft',
      path: '/home/me/pic.png',
    }),
    { reply_to_id: '1800000000000000000', participant: '777', media_ids: ['11', '22'] },
  );
  assert.equal(targetIds({ text: 'hello' }), undefined);
  assert.equal(targetIds('hello'), undefined);
  assert.equal(targetIds(null), undefined);
});

test('POST-14 / AUDIT-3: thread input media ids are read one level down; post text never is', () => {
  assert.deepEqual(
    targetIds({
      posts: [
        'see 1800000000000000000',
        { text: '42', media_ids: ['11', 'abc'], made_with_ai: true },
        { text: 'two', media_ids: ['12', '11'] },
      ],
      reply_to_id: '7',
    }),
    { 'posts.media_ids': ['11', '12'], reply_to_id: '7' },
  );
  // A poll or article blocks carry no id-shaped key, so nothing is added for them.
  assert.equal(targetIds({ poll: { options: ['1', '2'], duration_minutes: 5 } }), undefined);
  assert.equal(targetIds({ blocks: [{ text: '1', type: 'unstyled' }] }), undefined);
  // Deeper nesting is not walked.
  assert.equal(targetIds({ a: { b: { media_ids: ['1'] } } }), undefined);
});

test('AUDIT-3: result ids are read at the top level and one level down', () => {
  assert.deepEqual(resultIds({ id: '1', url: 'https://x.com/i/1' }), { id: '1' });
  assert.deepEqual(
    resultIds({
      ok: false,
      posts: [
        { id: '1', url: 'u' },
        { id: '2', url: 'u' },
      ],
      failed_at: 2,
    }),
    { 'posts.id': ['1', '2'] },
  );
  assert.deepEqual(resultIds({ sent: true, conversation_id: '9-777', event_id: '5' }), {
    conversation_id: '9-777',
    event_id: '5',
  });
  assert.deepEqual(resultIds({ list_id: '3', name: 'Friends 42', private: true }), {
    list_id: '3',
  });
  // Deeper nesting is not walked: one event stays one short line.
  assert.equal(resultIds({ a: { b: { id: '1' } } }), undefined);
  assert.equal(resultIds([{ id: '1' }]), undefined);
});

test('AUDIT-3: bounds — at most 25 ids per key and 12 keys', () => {
  const many = Array.from({ length: 40 }, (_, i) => String(i + 1));
  const ids = targetIds({ ids: many });
  assert.ok(ids !== undefined && Array.isArray(ids['ids']));
  assert.equal((ids['ids'] as readonly string[]).length, 25);
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}_id`, '1']));
  assert.equal(Object.keys(targetIds(wide) ?? {}).length, 12);
});

test('AUDIT-3: property — no non-id string ever survives the filter', async () => {
  await fc.assert(
    fc.property(
      fc.dictionary(fc.string({ maxLength: 12 }), fc.oneof(fc.string(), fc.array(fc.string()))),
      (input) => {
        const values = [
          ...Object.values(targetIds(input) ?? {}),
          ...Object.values(resultIds(input) ?? {}),
        ].flat();
        return values.every((v) => /^\d{1,20}(?:-\d{1,20})?$/.test(v));
      },
    ),
  );
});

test('AUDIT-2: action is the enum value only', () => {
  assert.equal(auditAction({ action: 'unlike' }), 'unlike');
  assert.equal(auditAction({ action: 'Drop table; --' }), undefined);
  assert.equal(auditAction({}), undefined);
  assert.equal(auditAction('like'), undefined);
});

test('AUDIT-4: the error class is the XError kind, anything else is api', () => {
  assert.equal(auditErrorClass(policyError('no')), 'policy');
  assert.equal(auditErrorClass(new XError('network', 'down')), 'network');
  assert.equal(auditErrorClass(new Error('x')), 'api');
  assert.equal(auditErrorClass('x'), 'api');
});
