// DM extras (docs/03 `x_dm_group_create`, `x_dm_event_delete`; queue Q89, catalogue X14). An
// OPT-IN package (ADR 0005, src/core/packages.ts): registered only when `X_MCP_PACKAGES` names
// `dm-extras` or says `all`, so it costs the standard `tools/list` nothing.
//
// Each tool is DATA (defineTool): a policy cell, availability class, OAuth scopes, cost class,
// MCP annotations, a zod input schema, and one handler. No gating lives here: the registry
// enforces policy, credential mode, the local write checks, budget and rate limits, and
// api/endpoints/dm owns the requests.
//
// Contract (X's OpenAPI 2.175 and docs.x.com direct-messages/manage, read 2026-12-30):
//  - `POST /2/dm_conversations` creates a group: `conversation_type: "Group"` (the only value),
//    2-49 `participant_ids` (numeric; the quickstart says without yourself) and a first
//    `message` with text and/or one attachment. 201 `{dm_conversation_id, dm_event_id}`.
//    Billed as "DM Interaction: Create", $0.015 per request: `w:dm`, as a send (DMX-2).
//  - `DELETE /2/dm_events/{event_id}` deletes an event the signed-in account sent; 200
//    `{deleted}`. The overview calls it "Delete a DM for yourself". No pricing row names it;
//    "Interaction: Delete", $0.010, is the price used (never under-count, DMX-4).
//
// Both are `write:dm`, the cell no preset grants (POL-3), so turning the package on is not
// enough: the operator also allows `write:dm`. Under `X_MCP_DM_ALLOW` a group create is checked
// member by member; a delete names no recipient, so the list cannot clear it and refuses it
// (DMX-5).
//
// X Chat (docs.x.com/xchat/migrate-from-legacy-dms, read 2026-12-26): from 2027-01-01 new 1:1
// messages between accounts with X Chat keys are encrypted and out of reach of `/2/dm_*`. X
// says nothing about legacy groups, so a refused group create says so (DMX-6); a delete takes
// the id of a legacy DM event, as the DM reads list them.
//
// Not built (docs/07 §45): `GET /2/dm_conversations/media/{dm_id}/{media_id}/{resource_id}`
// returns raw bytes the JSON-only http client cannot carry, and X does not define
// `resource_id`; DM block/unblock and get-one-event are not in this item.

import { z } from 'zod';

import { createDmGroup, deleteDmEvent, dmGroupCreateRequest } from '../api/endpoints/dm.js';
import type { DmGroupParams } from '../api/endpoints/dm.js';
import { INTERACTION_DELETE_USD } from '../core/budget.js';
import { defineTool } from '../core/tooldef.js';
import type { ToolPreview } from '../core/tooldef.js';
import { MEDIA_ID_RE, receiptId, withXChatNote } from './dm.js';
import { DRY_RUN_DESC } from './params.js';
import { urlsIn } from './posts.js';

/** A DM event or user id in the spec's pattern `^[0-9]{1,19}$`. */
const ID_RE = /^\d{1,19}$/;

/** The member bounds of `CreateDirectMessagesConversationRequest.participant_ids`. */
export const GROUP_MIN_MEMBERS = 2;
export const GROUP_MAX_MEMBERS = 49;

/**
 * DMX-6: what X does and does not say about groups and the X Chat upgrade. Added to a refused
 * group create, as DM-6 does for a refused send.
 */
export const DM_GROUP_XCHAT_NOTE =
  'X documents the 2027-01-01 X Chat upgrade for 1:1 chats only and does not say how it treats ' +
  'a new group whose members have X Chat keys; the DM tools cannot reach encrypted messages.';

/** DMX-4: what the delete removes, in X's words, so the result does not claim more. */
export const DM_DELETE_NOTE =
  'X describes this as deleting the message for you; it does not say whether the other members ' +
  'still see it.';

// --- x_dm_group_create ---------------------------------------------------------------

const groupInput = z
  .object({
    participant_ids: z
      .array(z.string())
      .min(GROUP_MIN_MEMBERS)
      .max(GROUP_MAX_MEMBERS)
      .describe('Numeric ids of the other members (2-49), without your own.'),
    text: z
      .string()
      .min(1)
      .max(10_000)
      .optional()
      .describe('First message (1-10,000 characters); optional with media_id.'),
    media_id: z.string().optional().describe('One media id from x_media_upload (dm_* category).'),
    dry_run: z.boolean().optional().describe(DRY_RUN_DESC),
  })
  .strict()
  // In the schema, not the handler: validation is pipeline step 1 and the charge step 4, so a
  // locally refused create is never billed (DMX-3). Refinements cost no context bytes.
  .superRefine((input, ctx) => {
    const seen = new Set<string>();
    for (const [index, id] of input.participant_ids.entries()) {
      if (!ID_RE.test(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['participant_ids', index],
          message:
            'participant_ids takes numeric account ids (1-19 digits); look a handle up with x_user_get first.',
        });
      } else if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['participant_ids', index],
          message: 'participant_ids names the same account twice.',
        });
      }
      seen.add(id);
    }
    if (input.text === undefined && input.media_id === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'x_dm_group_create needs a first message: pass text, media_id, or both.',
      });
    }
    if (input.media_id !== undefined && !MEDIA_ID_RE.test(input.media_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['media_id'],
        message: 'media_id must be the numeric media id x_media_upload returned (1-19 digits).',
      });
    }
  });

type GroupInput = z.infer<typeof groupInput>;

/** The endpoint parameters of a validated input. */
function groupParams(input: GroupInput): DmGroupParams {
  return {
    participantIds: input.participant_ids,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.media_id !== undefined ? { mediaId: input.media_id } : {}),
  };
}

/** Q14: the request a create would send; every member is an id, so the preview is exact. */
function previewGroupCreate(input: GroupInput): ToolPreview {
  return { requests: [dmGroupCreateRequest(groupParams(input))] };
}

export const xDmGroupCreate = defineTool({
  name: 'x_dm_group_create',
  title: 'Create a group DM',
  description:
    'X (Twitter): create a group direct-message conversation with 2-49 other accounts by ' +
    'numeric id, sending its first message (text and/or one media_id). Returns the ' +
    'conversation_id for x_dm_send. Fails with a forbidden error when a member does not ' +
    'accept group invites. Requires user-context auth and the write:dm opt-in.',
  policy: 'write:dm',
  availability: 'user-only',
  scopes: ['dm.write', 'tweet.read', 'users.read'],
  cost: 'w:dm',
  annotations: {
    title: 'Create a group DM',
    readOnlyHint: false,
    destructiveHint: false,
    // A second call creates a second group.
    idempotentHint: false,
    openWorldHint: true,
  },
  phase: 3,
  input: groupInput,
  preview: previewGroupCreate,
  outbound: (input) => {
    const texts = input.text === undefined ? [] : [input.text];
    return {
      texts,
      urls: urlsIn(texts),
      recipients: input.participant_ids.map((id) => ({ kind: 'id' as const, id })),
    };
  },
  handler: async (input, ctx) => {
    let res;
    try {
      res = await createDmGroup(ctx.http, groupParams(input));
    } catch (err) {
      throw withXChatNote(err, DM_GROUP_XCHAT_NOTE); // DMX-6
    }
    // DRIFT-1: the spec requires both ids; a 2xx without them still reports the create.
    const conversationId = receiptId(res?.data?.dm_conversation_id);
    const eventId = receiptId(res?.data?.dm_event_id);
    const members = input.participant_ids.length;
    const created =
      conversationId !== undefined
        ? `Created group conversation ${conversationId} with ${String(members)} other member(s).`
        : `Created a group conversation with ${String(members)} other member(s).`;
    return {
      data: {
        created: true,
        ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
        ...(eventId !== undefined ? { event_id: eventId } : {}),
      },
      summary: created,
    };
  },
});

// --- x_dm_event_delete ---------------------------------------------------------------

const deleteInput = z
  .object({
    event_id: z.string().describe('Id of a DM event you sent, as the DM reads list it.'),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (!ID_RE.test(input.event_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['event_id'],
        message: 'event_id must be a numeric DM event id (1-19 digits).',
      });
    }
  });

export const xDmEventDelete = defineTool({
  name: 'x_dm_event_delete',
  title: 'Delete a DM',
  description:
    'X (Twitter): delete a direct message you sent, by its event id from the DM reads. X ' +
    'describes this as deleting it for you. Requires user-context auth and the write:dm opt-in.',
  policy: 'write:dm',
  availability: 'user-only',
  scopes: ['dm.read', 'dm.write'],
  // No pricing row names a DM delete: "Interaction: Delete" (docs/01 App. B; never under-count).
  cost: () => ({ class: 'w:action', usd: INTERACTION_DELETE_USD }),
  annotations: {
    title: 'Delete a DM',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  phase: 3,
  input: deleteInput,
  handler: async (input, ctx) => {
    const res = await deleteDmEvent(ctx.http, input.event_id);
    // DRIFT-1: only an explicit `deleted: false` is a refusal; a 2xx without it is a delete.
    const deleted = res?.data?.deleted !== false;
    return {
      data: { event_id: input.event_id, deleted },
      summary: deleted
        ? `Deleted DM event ${input.event_id}. ${DM_DELETE_NOTE}`
        : `X answered that DM event ${input.event_id} was not deleted.`,
    };
  },
});

/** The tools of the opt-in `dm-extras` package. */
export const dmExtrasTools = [xDmGroupCreate, xDmEventDelete];
