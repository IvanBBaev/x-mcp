// The DM recipient allowlist (Q66, docs/07 DMALLOW-*): `X_MCP_DM_ALLOW` names who may get a DM.
//
// The check is local. It never asks X who a handle or a conversation belongs to, so a recipient
// passes only when the list proves it in the form the call used; anything else is refused, with
// the form to add. The refusal repeats neither the list nor the message, and does not name the
// setting: on a DM cell that would hand an injected agent the line to ask for (docs/04 §3.3).

import { policyError } from '../errors.js';
import type { XError } from '../errors.js';
import { HANDLE_RE, NUMERIC_ID_RE } from '../resolve.js';
import type { ResolveCache } from '../resolve.js';
import type { Outbound } from '../tooldef.js';
import type { ExpectedUser } from '../accountpin.js';
import type { WriteGuardFactory } from './guard.js';

/** The parsed `X_MCP_DM_ALLOW`. */
export interface DmAllowList {
  /** Numeric account ids. */
  readonly ids: ReadonlySet<string>;
  /** Handles without `@`, lowercase. */
  readonly handles: ReadonlySet<string>;
  /** 1:1 conversations, the two account ids in a fixed order (see {@link pairKey}). */
  readonly conversations: ReadonlySet<string>;
  /** Group conversation ids. Kept apart from `ids`: both are plain numbers. */
  readonly groups: ReadonlySet<string>;
}

/** More entries than this is a mistake in the setting, not a list a person checks. */
export const DM_ALLOW_MAX = 1000;

const PAIR_RE = /^(\d{1,20})-(\d{1,20})$/;
const GROUP_PREFIX = 'group:';

const SYNTAX =
  'a numeric account id (42), an @handle with its @, a 1:1 conversation id (42-77) ' +
  'or group:<conversation id>';

/** X writes a 1:1 conversation id in one order only; an operator may write either. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

/**
 * Parse `X_MCP_DM_ALLOW` (DMALLOW-1). A malformed entry is named by its position: a value put
 * in the wrong variable is not repeated in the log.
 */
export function parseDmAllow(spec: string): { list: DmAllowList } | { error: string } {
  const ids = new Set<string>();
  const handles = new Set<string>();
  const conversations = new Set<string>();
  const groups = new Set<string>();
  const entries = spec
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.length === 0) return { error: 'X_MCP_DM_ALLOW has no entries' };
  if (entries.length > DM_ALLOW_MAX) {
    return {
      error: `X_MCP_DM_ALLOW has ${String(entries.length)} entries; the most is ${String(DM_ALLOW_MAX)}`,
    };
  }
  for (const [index, entry] of entries.entries()) {
    const pair = PAIR_RE.exec(entry);
    const group = entry.startsWith(GROUP_PREFIX) ? entry.slice(GROUP_PREFIX.length) : '';
    if (NUMERIC_ID_RE.test(entry)) ids.add(entry);
    else if (entry.startsWith('@') && HANDLE_RE.test(entry.slice(1))) {
      handles.add(entry.slice(1).toLowerCase());
    } else if (pair !== null) conversations.add(pairKey(pair[1] ?? '', pair[2] ?? ''));
    else if (NUMERIC_ID_RE.test(group)) groups.add(group);
    else return { error: `X_MCP_DM_ALLOW entry ${String(index + 1)} is not ${SYNTAX}` };
  }
  return { list: { ids, handles, conversations, groups } };
}

type Recipient = Outbound['recipients'][number];

/** What the check knows besides the list. */
interface Known {
  readonly expectUser: ExpectedUser | undefined;
  readonly resolveCache: ResolveCache | undefined;
}

/**
 * The signed-in account's id, when the account pin fixes it. Without the pin nothing local and
 * synchronous says which account signs the request.
 */
function ownId({ expectUser, resolveCache }: Known): string | undefined {
  if (expectUser === undefined) return undefined;
  return expectUser.kind === 'id' ? expectUser.id : resolveCache?.getIdByHandle(expectUser.handle);
}

/** Why the recipient is refused: the form to add. `undefined` when the list covers it. */
function missing(list: DmAllowList, to: Recipient, known: Known): string | undefined {
  if (to.kind === 'id') {
    return list.ids.has(to.id)
      ? undefined
      : "this account's numeric id (an @handle on it does not cover a call that names the id)";
  }
  if (to.kind === 'handle') {
    if (list.handles.has(to.handle.toLowerCase())) return undefined;
    // The send resolves the handle from the same cache, so this is the id it would go to.
    const id = known.resolveCache?.getIdByHandle(to.handle);
    if (id !== undefined && list.ids.has(id)) return undefined;
    return 'this @handle; or the call can name the account by a numeric id already on it';
  }
  const pair = PAIR_RE.exec(to.id);
  if (pair === null) {
    return list.groups.has(to.id)
      ? undefined
      : 'this group conversation, as group:<conversation id> (its members are not enough)';
  }
  const [, a = '', b = ''] = pair;
  if (list.conversations.has(pairKey(a, b))) return undefined;
  const self = ownId(known);
  if (self === a && list.ids.has(b)) return undefined;
  if (self === b && list.ids.has(a)) return undefined;
  return (
    'this conversation id (the numeric id of the other account is enough only when the ' +
    'server is pinned to the signed-in account by numeric id)'
  );
}

function refusal(form: string): XError {
  return policyError(
    `The recipient is not on the operator's list of allowed DM recipients. The list lacks ${form}.`,
  );
}

/** Refuses a DM whose recipient `X_MCP_DM_ALLOW` does not cover. */
export const dmAllow: WriteGuardFactory = ({ config }) => {
  const list = config.dmAllow;
  if (list === undefined) return undefined;
  return {
    id: 'dm-allow',
    // By cell, not by tool name: a later tool that sends a DM is covered from the start.
    applies: (tool) => tool.policy === 'write:dm',
    check: (_tool, _input, { outbound, resolveCache }) => {
      const recipients = outbound?.recipients ?? [];
      if (recipients.length === 0) {
        return policyError(
          'The tool does not say who would get the message, so the list of allowed DM recipients cannot be checked.',
        );
      }
      for (const to of recipients) {
        const form = missing(list, to, { expectUser: config.expectUser, resolveCache });
        if (form !== undefined) return refusal(form);
      }
      return undefined;
    },
  };
};
