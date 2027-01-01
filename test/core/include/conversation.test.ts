// The `conversation` include group (Q57, docs/07 REND-14).

import test from 'node:test';
import assert from 'node:assert/strict';

import { conversation } from '../../../src/core/include/conversation.js';
import type { RawIncludes, RawTweet } from '../../../src/core/render.js';

const reply = {
  id: '3',
  conversation_id: '1',
  referenced_tweets: [
    { type: 'quoted', id: '9' },
    { type: 'replied_to', id: '2' },
  ],
} as RawTweet;
const parents: RawIncludes = {
  tweets: [
    { id: '9', author_id: '99' },
    { id: '2', author_id: '22' },
  ],
};

test('REND-14: a reply gives the conversation id and the author of its parent post', () => {
  assert.deepEqual(conversation.render(reply, parents), {
    conversation_id: '1',
    in_reply_to_user_id: '22',
  });
});

test('REND-14: malformed expanded parents do not remove the conversation id', () => {
  const fallback = { posts: {}, tweets: [null, { id: '2', author_id: '22' }] };
  assert.deepEqual(conversation.render(reply, fallback as never), {
    conversation_id: '1',
    in_reply_to_user_id: '22',
  });
  const damaged = { posts: [null, { id: '2', author_id: {} }] };
  assert.deepEqual(conversation.render(reply, damaged as never), { conversation_id: '1' });
  const damagedReply = {
    conversation_id: {},
    referenced_tweets: [
      { type: 'replied_to', id: {} },
      { type: 'replied_to', id: '2' },
    ],
  };
  assert.deepEqual(conversation.render(damagedReply as never, parents), {
    in_reply_to_user_id: '22',
  });
});

test('REND-14/DRIFT-5: the renamed reference and expansion keys are read too', () => {
  const renamed = {
    conversation_id: '1',
    referenced_posts: [{ type: 'replied_to', id: '2' }],
  } as RawTweet;
  assert.deepEqual(conversation.render(renamed, { posts: [{ id: '2', author_id: '22' }] }), {
    conversation_id: '1',
    in_reply_to_user_id: '22',
  });
});

test('REND-14/REND-5: a parent X did not return, or a quote, leaves the account out', () => {
  const onlyId = { conversation_id: '1' };
  assert.deepEqual(conversation.render(reply, {}), onlyId);
  assert.deepEqual(conversation.render(reply, { tweets: [{ id: '2' }] }), onlyId);
  const quote = { conversation_id: '1', referenced_tweets: [{ type: 'quoted', id: '9' }] };
  assert.deepEqual(conversation.render(quote as RawTweet, parents), onlyId);
});

test('REND-14/REND-5: a withheld or null conversation id is left out, never null', () => {
  const nulled = { ...reply, conversation_id: null } as unknown as RawTweet;
  assert.deepEqual(conversation.render(nulled, parents), { in_reply_to_user_id: '22' });
  assert.equal(conversation.render(nulled, {}), undefined);
  assert.equal(conversation.render({ id: '1' }, parents), undefined);
});

test('REND-14/REND-6: both ids are sanitized', () => {
  const dirty = { ...reply, conversation_id: '1\u202E\u200B' } as RawTweet;
  assert.deepEqual(conversation.render(dirty, { tweets: [{ id: '2', author_id: '2\u200B2' }] }), {
    conversation_id: '1',
    in_reply_to_user_id: '22',
  });
});

test('REND-14: only the post field is requested, never the priced user expansion', () => {
  assert.deepEqual(conversation.request, { 'tweet.fields': ['conversation_id'] });
});
