// The `include` groups each resource offers (contract: ./group.ts). One line per group.

import type { RawTweet, RawUser } from '../render.js';
import { conversation } from './conversation.js';
import type { IncludeGroup } from './group.js';
import { poll } from './poll.js';
import { relationship } from './relationship.js';

/** Groups `x_post_get` accepts, in the order the schema and `extra` list them. */
export const POST_INCLUDE_GROUPS: readonly IncludeGroup<RawTweet>[] = [
  poll, // Q48
  conversation, // Q57
];

/** Groups `x_user_get` accepts, in the order the schema and `extra` list them. */
export const USER_INCLUDE_GROUPS: readonly IncludeGroup<RawUser>[] = [
  relationship, // Q59
];

/** The `include` parameter's description, derived from the groups it accepts. */
export function describeInclude(groups: readonly { name: string; adds: string }[]): string {
  return `Adds under \`extra\`: ${groups.map((g) => `${g.name} (${g.adds})`).join('; ')}.`;
}

/** The groups named in `include`, each once, in list order. */
export function selectGroups<G extends { readonly name: string }>(
  groups: readonly G[],
  include: readonly string[] | undefined,
): readonly G[] {
  return groups.filter((group) => include?.includes(group.name) === true);
}
