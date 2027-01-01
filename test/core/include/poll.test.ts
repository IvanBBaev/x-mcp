// The `poll` include group (Q48, docs/07 REND-13).

import test from 'node:test';
import assert from 'node:assert/strict';

import { poll } from '../../../src/core/include/poll.js';
import { FIELD_CAPS, TRUNCATION_MARKER } from '../../../src/core/sanitize.js';
import type { RawIncludes, RawTweet } from '../../../src/core/render.js';

const post = { id: '1', attachments: { poll_ids: ['9'] } } as RawTweet;
const withPoll = (fields: object): RawIncludes =>
  ({ polls: [{ id: '9', ...fields }] }) as RawIncludes;

test('REND-13: options come in ballot order with votes, status and an ISO end time', () => {
  const rendered = poll.render(
    post,
    withPoll({
      options: [
        { position: 2, label: 'No', votes: 0 },
        { position: 1, label: 'Yes', votes: 3 },
      ],
      voting_status: 'open',
      end_datetime: '2026-12-21T11:00:00+02:00',
    }),
  );
  assert.deepEqual(rendered, {
    options: [
      { label: 'Yes', votes: 3 },
      { label: 'No', votes: 0 },
    ],
    status: 'open',
    ends_at: '2026-12-21T09:00:00.000Z',
  });
});

test('REND-13: a partial poll keeps its usable options without changing their raw order', () => {
  const valid = { position: 2, label: 'Yes', votes: 4 };
  const options = [valid, null, { position: {}, label: {}, votes: 1 }];
  const polls = [null, { id: '9', options, voting_status: [], end_datetime: {} }];
  assert.deepEqual(poll.render(post, { polls } as never), {
    options: [
      { label: '', votes: 1 },
      { label: 'Yes', votes: 4 },
    ],
  });
  assert.equal(options[0], valid);
  assert.equal(poll.render(post, { polls: {} } as never), undefined);
});

test('REND-13/REND-6: option labels and the status are sanitized and capped', () => {
  const rendered = poll.render(
    post,
    withPoll({
      options: [
        { position: 1, label: 'Y\u202Ee\u200Bs' },
        { position: 2, label: 'x'.repeat(500) },
      ],
      voting_status: 'op\u202Een',
    }),
  ) as { options: { label: string }[]; status: string };
  assert.equal(rendered.options[0]?.label, 'Yes');
  const long = rendered.options[1]?.label ?? '';
  assert.equal(long.length, FIELD_CAPS.name);
  assert.ok(long.endsWith(TRUNCATION_MARKER));
  assert.equal(rendered.status, 'open');
});

test('REND-13/REND-5: withheld poll fields are left out, never null', () => {
  assert.deepEqual(poll.render(post, withPoll({ options: [{ label: 'Yes' }, {}] })), {
    options: [{ label: 'Yes' }, { label: '' }],
  });
  assert.deepEqual(poll.render(post, withPoll({ end_datetime: 'soon' })), { options: [] });
});

test('REND-13/REND-5: an unresolved, null or absent poll id renders nothing', () => {
  assert.equal(poll.render(post, {}), undefined);
  assert.equal(poll.render(post, { polls: [{ id: '8' }] } as RawIncludes), undefined);
  assert.equal(
    poll.render({ attachments: { poll_ids: null } } as unknown as RawTweet, withPoll({})),
    undefined,
  );
  assert.equal(poll.render({ id: '1' }, withPoll({})), undefined);
});
