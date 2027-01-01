// `include: ["conversation"]` (Q57): the thread a post belongs to and the account it replies
// to. `conversation_id` is the id of the thread's root post, the value the `conversation_id:`
// search operator takes.
//
// X declares `in_reply_to_user_id` as an expansion only, not as a selectable post field
// (OpenAPI 2.175). That expansion returns a user object, and X prices each returned user, so
// it is not requested. The replied-to account is read from the parent post the default
// request already expands: its author is that account. A parent X did not return leaves the
// key out.

import type { RawIncludes, RawTweet } from '../render.js';
import { FIELD_CAPS, sanitizeOptional } from '../sanitize.js';
import { expansionRows, expansionText } from './group.js';
import type { IncludeGroup } from './group.js';

interface ConversationPost extends RawTweet {
  readonly conversation_id?: string;
}

/** `extra.conversation` on a compact post. */
export interface CompactConversation {
  /** Id of the thread's root post; equal to the post's own id when it is the root. */
  readonly conversation_id?: string;
  /** Numeric id of the account this post replies to. */
  readonly in_reply_to_user_id?: string;
}

/** The author of the post `post` replies to, when X returned that post. */
function repliedToUserId(post: RawTweet, includes: RawIncludes): string | undefined {
  // Both spellings of each name are read, the new one first (DRIFT-5).
  const references = expansionRows(post.referenced_posts, post.referenced_tweets);
  const parentId = references.find((r) => r.type === 'replied_to' && typeof r.id === 'string')?.id;
  if (typeof parentId !== 'string') return undefined;
  const expanded = expansionRows(includes.posts, includes.tweets);
  return expansionText(expanded.find((candidate) => candidate.id === parentId)?.author_id);
}

function renderConversation(
  post: ConversationPost,
  includes: RawIncludes,
): CompactConversation | undefined {
  const conversationId = sanitizeOptional(expansionText(post.conversation_id), FIELD_CAPS.handle);
  const userId = sanitizeOptional(repliedToUserId(post, includes), FIELD_CAPS.handle);
  if (conversationId === undefined && userId === undefined) return undefined;
  return {
    ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
    ...(userId !== undefined ? { in_reply_to_user_id: userId } : {}),
  };
}

export const conversation: IncludeGroup<RawTweet> = {
  name: 'conversation',
  adds: 'conversation_id, in_reply_to_user_id',
  request: { 'tweet.fields': ['conversation_id'] },
  render: renderConversation,
};
