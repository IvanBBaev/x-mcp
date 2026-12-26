// The `relationship` include group (Q59, docs/07 REND-15).

import test from 'node:test';
import assert from 'node:assert/strict';

import { relationship } from '../../../src/core/include/relationship.js';
import { FIELD_CAPS } from '../../../src/core/sanitize.js';

const render = (fields: object): object | undefined =>
  relationship.render({ id: '1', ...fields }, {});

test('REND-15: every documented connection value is passed on in the order X sent it', () => {
  const connection_status = [
    'muting',
    'blocking',
    'follow_request_received',
    'follow_request_sent',
    'followed_by',
    'following',
  ];
  const fields = { connection_status, receives_your_dm: true, subscribes_to_you: false };
  assert.deepEqual(render(fields), fields);
});

test('REND-15: an absent or null field is left out, never reported as false or empty', () => {
  assert.equal(render({}), undefined);
  assert.equal(
    render({ connection_status: null, receives_your_dm: null, subscribes_to_you: null }),
    undefined,
  );
  assert.deepEqual(render({ subscribes_to_you: false }), { subscribes_to_you: false });
  // An empty list is an answer from X, so it stays.
  assert.deepEqual(render({ connection_status: [] }), { connection_status: [] });
});

test('REND-15/REND-6: an unknown connection value is kept as sanitized, capped text', () => {
  const rendered = render({ connection_status: ['new\u202E_kind', 'x'.repeat(500), 7] }) as {
    connection_status: string[];
  };
  assert.equal(rendered.connection_status.length, 2);
  assert.equal(rendered.connection_status[0], 'new_kind');
  assert.equal(rendered.connection_status[1]?.length, FIELD_CAPS.name);
});

test('REND-15: the group is marked as needing a user-context token', () => {
  assert.equal(relationship.credential, 'user');
});
