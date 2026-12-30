// Typed X API v2 direct-message endpoint wrappers (docs/03 dm package: `x_dm_events_list`,
// `x_dm_conversation_events_list`, `x_dm_participant_events_list`, `x_dm_send`). Owned by
// the T-305 dm slice. The builders at the end serve the opt-in `dm-extras` package (Q89:
// `x_dm_group_create`, `x_dm_event_delete`).
//
// v2 has NO list-conversations endpoint, so this module exposes exactly the three DM-EVENT
// lookups — all events / by conversation / with participant — plus the two send routes
// behind `x_dm_send` (corner case DM-1). Each wrapper maps typed args to a single
// `XApiRequest` and returns the raw response envelope for the tool layer to compact.
// Nothing here owns transport, auth, retries, or error mapping — that is the injected
// `EndpointInvoker` (api/http, T-114). Optional query keys are OMITTED when their value is
// undefined (exactOptionalPropertyTypes-safe).
//
// Wire note: like timelines, DM events paginate with the `pagination_token` REQUEST
// parameter while the RESPONSE cursor is `meta.next_token` — the PAGE-1 opaque round-trip
// bridges the two names.

import type { RawDmEvent, RawListResponse, RawSingleResponse } from '../../core/render.js';
import type { EndpointInvoker, OAuthScope, XApiRequest } from '../../core/tooldef.js';

// The DM-event projection shared by all three lookups. `text` and `attachments` are always
// requested on the wire; the DM-3 minimization (bodies only on `include_text: true`) is a
// RENDER decision owned by the tool layer, so one projection serves both modes.
const DM_EVENT_FIELDS = 'id,text,event_type,created_at,dm_conversation_id,sender_id,attachments';
const EXPANSIONS = 'sender_id,attachments.media_keys';
const USER_FIELDS = 'username,name,verified';
const MEDIA_FIELDS = 'type,url,preview_image_url,alt_text';

// Scope sets (docs/01 §2.1): X requires `tweet.read` + `users.read` alongside the DM-family
// scope on every DM route.
const DM_READ_SCOPES: readonly OAuthScope[] = ['dm.read', 'tweet.read', 'users.read'];
const DM_WRITE_SCOPES: readonly OAuthScope[] = ['dm.write', 'tweet.read', 'users.read'];

/** Query-string value type accepted by {@link XApiRequest.query}. */
type QueryValue = string | number | boolean | undefined;

/** Pagination parameters shared by the three DM-event lookups. */
export interface DmEventsParams {
  readonly maxResults?: number;
  /** v2 `pagination_token` request cursor (a previous response's `next_token`, PAGE-1). */
  readonly paginationToken?: string;
}

/** Build the query shared by the three lookups; optional keys omitted when undefined. */
function dmEventsQuery(params: DmEventsParams): Record<string, QueryValue> {
  return {
    'dm_event.fields': DM_EVENT_FIELDS,
    expansions: EXPANSIONS,
    'user.fields': USER_FIELDS,
    'media.fields': MEDIA_FIELDS,
    ...(params.maxResults !== undefined ? { max_results: params.maxResults } : {}),
    ...(params.paginationToken !== undefined ? { pagination_token: params.paginationToken } : {}),
  };
}

/**
 * `GET /2/dm_events` — all recent DM events for the authenticated user, newest first
 * (docs/03 `x_dm_events_list`). X retains at most ~30 days of events (DM-2). User-context
 * only; under app-only auth the http layer maps the API's 401 to a typed `auth` error.
 */
export async function dmEventsList(
  http: EndpointInvoker,
  params: DmEventsParams = {},
): Promise<RawListResponse<RawDmEvent>> {
  return http.send<RawListResponse<RawDmEvent>>({
    method: 'GET',
    path: '/2/dm_events',
    query: dmEventsQuery(params),
    scopes: DM_READ_SCOPES,
  });
}

/** Parameters for {@link dmConversationEvents}: the shared set plus the conversation id. */
export interface DmConversationEventsParams extends DmEventsParams {
  /** Canonical v2 DM conversation id (numeric, or two numeric ids joined by `-`). */
  readonly conversationId: string;
}

/**
 * `GET /2/dm_conversations/:dm_conversation_id/dm_events` — events in one conversation
 * (docs/03 `x_dm_conversation_events_list`).
 */
export async function dmConversationEvents(
  http: EndpointInvoker,
  params: DmConversationEventsParams,
): Promise<RawListResponse<RawDmEvent>> {
  return http.send<RawListResponse<RawDmEvent>>({
    method: 'GET',
    path: `/2/dm_conversations/${encodeURIComponent(params.conversationId)}/dm_events`,
    query: dmEventsQuery(params),
    scopes: DM_READ_SCOPES,
  });
}

/** Parameters for {@link dmParticipantEvents}: the shared set plus the participant id. */
export interface DmParticipantEventsParams extends DmEventsParams {
  /** Resolved numeric id of the OTHER participant (never a handle). */
  readonly participantId: string;
}

/**
 * `GET /2/dm_conversations/with/:participant_id/dm_events` — events in the 1:1 conversation
 * with a participant (docs/03 `x_dm_participant_events_list`).
 */
export async function dmParticipantEvents(
  http: EndpointInvoker,
  params: DmParticipantEventsParams,
): Promise<RawListResponse<RawDmEvent>> {
  return http.send<RawListResponse<RawDmEvent>>({
    method: 'GET',
    path: `/2/dm_conversations/with/${encodeURIComponent(params.participantId)}/dm_events`,
    query: dmEventsQuery(params),
    scopes: DM_READ_SCOPES,
  });
}

// The v2 send confirmation. All fields optional — tolerate envelope drift (DRIFT-1) at the
// type level.
export interface RawDmSendResult {
  readonly dm_conversation_id?: string;
  readonly dm_event_id?: string;
}

/**
 * The message a send carries: text, one media attachment, or both (Q21). X requires at least
 * one of `text` and `attachments` (OpenAPI `anyOf`, docs.x.com "Message requirements") and
 * supports ONE attachment per message ("Only one attachment per message is supported"); the
 * tool schema enforces both before anything is charged.
 */
export interface DmMessage {
  readonly text?: string;
  /** A numeric media id from `POST /2/media/upload` (sent as `attachments[0].media_id`). */
  readonly mediaId?: string;
}

/** The documented send body: `text` and/or `attachments: [{ media_id }]`, omitted when absent. */
function dmBody(message: DmMessage): Record<string, unknown> {
  return {
    ...(message.text !== undefined ? { text: message.text } : {}),
    ...(message.mediaId !== undefined ? { attachments: [{ media_id: message.mediaId }] } : {}),
  };
}

/**
 * `POST /2/dm_conversations/:dm_conversation_id/messages` — send a DM into an existing
 * conversation (docs/03 `x_dm_send`, conversation target). A refusal — recipient does not
 * follow the sender, has DMs closed, or blocked them — comes back as a 403 the error layer
 * maps to `forbidden` with the platform reason (DM-4).
 */
export async function sendDmToConversation(
  http: EndpointInvoker,
  params: DmMessage & { readonly conversationId: string },
): Promise<RawSingleResponse<RawDmSendResult>> {
  return http.send<RawSingleResponse<RawDmSendResult>>(dmToConversationRequest(params));
}

/** The exact request {@link sendDmToConversation} sends — shared with the Q14 dry run. */
export function dmToConversationRequest(
  params: DmMessage & { readonly conversationId: string },
): XApiRequest {
  return {
    method: 'POST',
    path: `/2/dm_conversations/${encodeURIComponent(params.conversationId)}/messages`,
    body: dmBody(params),
    scopes: DM_WRITE_SCOPES,
  };
}

/**
 * `POST /2/dm_conversations/with/:participant_id/messages` — send a DM directly to a user id,
 * creating the 1:1 conversation when none exists (docs/03 `x_dm_send`, participant target).
 * Same DM-4 forbidden semantics as the conversation route.
 */
export async function sendDmToParticipant(
  http: EndpointInvoker,
  params: DmMessage & { readonly participantId: string },
): Promise<RawSingleResponse<RawDmSendResult>> {
  return http.send<RawSingleResponse<RawDmSendResult>>(dmToParticipantRequest(params));
}

/** The exact request {@link sendDmToParticipant} sends — shared with the Q14 dry run. */
export function dmToParticipantRequest(
  params: DmMessage & { readonly participantId: string },
): XApiRequest {
  return {
    method: 'POST',
    path: `/2/dm_conversations/with/${encodeURIComponent(params.participantId)}/messages`,
    body: dmBody(params),
    scopes: DM_WRITE_SCOPES,
  };
}

// --- Opt-in `dm-extras` package (Q89): group conversation create, own event delete ---------
//
// Contract: X's OpenAPI 2.175 (`createDirectMessagesConversation`, `deleteDirectMessagesEvents`,
// fetched 2026-12-30) and docs.x.com direct-messages/manage (read 2026-12-30).

/** The confirmation of a group create: both ids are required by the spec, read defensively. */
export interface RawDmGroupCreateResult {
  readonly dm_conversation_id?: string;
  readonly dm_event_id?: string;
}

/** Parameters for {@link createDmGroup}: the other members and the first message. */
export interface DmGroupParams extends DmMessage {
  /** Numeric ids of the other members, without the signed-in account (2-49 in the spec). */
  readonly participantIds: readonly string[];
}

/**
 * The exact request {@link createDmGroup} sends — shared with the dry run. The body is the
 * spec's `CreateDirectMessagesConversationRequest`: `conversation_type` is `Group` (the only
 * value), and the first message carries text and/or one attachment like a send.
 */
export function dmGroupCreateRequest(params: DmGroupParams): XApiRequest {
  return {
    method: 'POST',
    path: '/2/dm_conversations',
    body: {
      conversation_type: 'Group',
      participant_ids: [...params.participantIds],
      message: dmBody(params),
    },
    scopes: DM_WRITE_SCOPES,
  };
}

/** `POST /2/dm_conversations` — create a group conversation with its first message. */
export async function createDmGroup(
  http: EndpointInvoker,
  params: DmGroupParams,
): Promise<RawSingleResponse<RawDmGroupCreateResult>> {
  return http.send<RawSingleResponse<RawDmGroupCreateResult>>(dmGroupCreateRequest(params));
}

/** The answer of a delete: `deleted` is required by the spec, read defensively. */
export interface RawDmDeleteResult {
  readonly deleted?: boolean;
}

/**
 * `DELETE /2/dm_events/{event_id}` — delete a DM event the signed-in account sent. The spec
 * lists `dm.read` and `dm.write` as the scopes of this route.
 */
export async function deleteDmEvent(
  http: EndpointInvoker,
  eventId: string,
): Promise<RawSingleResponse<RawDmDeleteResult>> {
  return http.send<RawSingleResponse<RawDmDeleteResult>>({
    method: 'DELETE',
    path: `/2/dm_events/${encodeURIComponent(eventId)}`,
    scopes: ['dm.read', 'dm.write'],
  });
}
