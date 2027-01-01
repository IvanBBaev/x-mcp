// `include: ["poll"]` (Q48): the poll attached to a post. The options are third-party text
// and go through the sanitizer like the post body. `duration_minutes` is requested so that
// `raw: true` carries it; the compact shape keeps `ends_at`, which says the same thing.

import { toIso } from '../render.js';
import type { RawAttachments, RawIncludes, RawTweet } from '../render.js';
import { FIELD_CAPS, sanitizeOptional, sanitizeText } from '../sanitize.js';
import { expansionRows, expansionText } from './group.js';
import type { IncludeGroup } from './group.js';

interface RawPollOption {
  readonly position?: number;
  readonly label?: string;
  readonly votes?: number;
}

interface RawPoll {
  readonly id?: string;
  readonly options?: readonly RawPollOption[];
  readonly voting_status?: string;
  readonly end_datetime?: string;
  readonly duration_minutes?: number;
}

interface PollPost extends RawTweet {
  readonly attachments?: RawAttachments & { readonly poll_ids?: readonly string[] | null };
}

interface PollIncludes extends RawIncludes {
  readonly polls?: readonly RawPoll[];
}

/** `extra.poll` on a compact post. */
export interface CompactPoll {
  /** In ballot order. `votes` is left out when X withheld the count. */
  readonly options: readonly { readonly label: string; readonly votes?: number }[];
  /** X's `voting_status`, e.g. `open` or `closed`. */
  readonly status?: string;
  /** ISO-8601 UTC. */
  readonly ends_at?: string;
}

function renderPoll(post: PollPost, includes: PollIncludes): CompactPoll | undefined {
  const ids = post.attachments?.poll_ids;
  if (!Array.isArray(ids)) return undefined;
  // A post holds at most one poll. An id with no expansion object degrades to no poll (REND-5).
  const matches = (poll: RawPoll) => typeof poll.id === 'string' && ids.includes(poll.id);
  const raw = expansionRows(includes.polls).find(matches);
  if (raw === undefined) return undefined;

  const position = (option: RawPollOption) =>
    typeof option.position === 'number' ? option.position : 0;
  const status = sanitizeOptional(expansionText(raw.voting_status), FIELD_CAPS.name);
  const endsAt = toIso(expansionText(raw.end_datetime));
  return {
    options: expansionRows(raw.options)
      .sort((a, b) => position(a) - position(b))
      .map((option) => ({
        label: sanitizeText(expansionText(option.label) ?? '', { maxLength: FIELD_CAPS.name }),
        ...(Number.isFinite(option.votes) ? { votes: option.votes as number } : {}),
      })),
    ...(status !== undefined ? { status } : {}),
    ...(endsAt !== undefined ? { ends_at: endsAt } : {}),
  };
}

export const poll: IncludeGroup<RawTweet> = {
  name: 'poll',
  adds: 'options with votes, status, end time',
  request: {
    expansions: ['attachments.poll_ids'],
    'poll.fields': ['options', 'voting_status', 'end_datetime', 'duration_minutes'],
  },
  render: renderPoll,
};
