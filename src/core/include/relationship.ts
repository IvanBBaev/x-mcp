// `include: ["relationship"]` (Q59): how the signed-in account and a user stand to each other.
// X answers these fields for the account that signs the request, so the group needs a
// user-context token; the tool's schema refuses it under an app-only one.
//
// The values are statements about two people. They are passed on as X sent them: a
// connection X adds later is kept as text, and an absent field stays absent. In particular
// X leaves `receives_your_dm` out when it cannot tell, which is not the same as `false`.

import type { RawUser } from '../render.js';
import { FIELD_CAPS, sanitizeText } from '../sanitize.js';
import type { IncludeGroup } from './group.js';

interface RelationshipUser extends RawUser {
  readonly connection_status?: readonly string[] | null;
  readonly receives_your_dm?: boolean | null;
  readonly subscribes_to_you?: boolean | null;
}

/** `extra.relationship` on a compact user. */
export interface CompactRelationship {
  /** X's list, in its order; documented values are `following`, `followed_by`, `muting`, … */
  readonly connection_status?: readonly string[];
  readonly receives_your_dm?: boolean;
  readonly subscribes_to_you?: boolean;
}

function renderRelationship(user: RelationshipUser): CompactRelationship | undefined {
  const { connection_status: status, receives_your_dm: dm, subscribes_to_you: subscribes } = user;
  const rendered: CompactRelationship = {
    ...(Array.isArray(status)
      ? {
          connection_status: status
            .filter((value) => typeof value === 'string')
            .map((value) => sanitizeText(value, { maxLength: FIELD_CAPS.name })),
        }
      : {}),
    ...(typeof dm === 'boolean' ? { receives_your_dm: dm } : {}),
    ...(typeof subscribes === 'boolean' ? { subscribes_to_you: subscribes } : {}),
  };
  return Object.keys(rendered).length > 0 ? rendered : undefined;
}

export const relationship: IncludeGroup<RawUser> = {
  name: 'relationship',
  adds: 'follow, mute, block, DM; user token only',
  credential: 'user',
  request: {
    'user.fields': ['connection_status', 'receives_your_dm', 'subscribes_to_you'],
  },
  render: renderRelationship,
};
