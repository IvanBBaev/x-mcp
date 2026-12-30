// Typed endpoint wrappers for X API v2 Communities (docs/03 `x_community_search`,
// `x_community_get`; queue Q88, opt-in package `communities`, ADR 0005).
//
// Each wrapper maps typed args to a single `XApiRequest` and returns the raw response
// envelope for the tool layer to compact. Nothing here owns transport, auth, retries, or
// error mapping — that is the injected `EndpointInvoker` (api/http). Optional query keys are
// OMITTED when their value is undefined, so a blank field never becomes an empty `?key=`.
//
// Contract: X's OpenAPI 2.175 (`searchCommunities`, `getCommunitiesById`, fetched 2026-12-30).
// Every request asks for every `community.fields` value the spec enumerates; the tool layer
// decides what the compact shape keeps. Search pages with the `next_token` request parameter
// (the spec also lists `pagination_token`; both name the response's `meta.next_token`).

import type { EndpointInvoker } from '../../core/tooldef.js';
import type { RawListResponse, RawSingleResponse } from '../../core/render.js';

/** Every `community.fields` value the OpenAPI 2.175 enum lists. */
const COMMUNITY_FIELDS = 'access,created_at,description,id,join_policy,member_count,name';

/**
 * One Community. The spec marks no field required, so every field is optional and read
 * defensively (DRIFT-1). `access` and `join_policy` are strings with no enum in the spec.
 * The docs' lookup introduction also lists `is_private`, which the spec's field enum lacks
 * (docs/07 COMM-6): it is modelled so a response carrying it is not misread, and never asked for.
 */
export interface RawCommunity {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly created_at?: string;
  readonly member_count?: number;
  readonly access?: string;
  readonly join_policy?: string;
  readonly is_private?: boolean;
}

/** Parameters for {@link searchCommunities}. */
export interface SearchCommunitiesParams {
  readonly query: string;
  readonly maxResults?: number;
  readonly nextToken?: string;
}

/** `GET /2/communities/search` — Communities matching a keyword query (docs/03 `x_community_search`). */
export async function searchCommunities(
  http: EndpointInvoker,
  params: SearchCommunitiesParams,
): Promise<RawListResponse<RawCommunity>> {
  return http.send<RawListResponse<RawCommunity>>({
    method: 'GET',
    path: '/2/communities/search',
    query: {
      query: params.query,
      'community.fields': COMMUNITY_FIELDS,
      ...(params.maxResults !== undefined ? { max_results: params.maxResults } : {}),
      ...(params.nextToken !== undefined ? { next_token: params.nextToken } : {}),
    },
    scopes: ['tweet.read', 'users.read'],
  });
}

/** `GET /2/communities/{id}` — one Community by id (docs/03 `x_community_get`). */
export async function getCommunity(
  http: EndpointInvoker,
  communityId: string,
): Promise<RawSingleResponse<RawCommunity>> {
  return http.send<RawSingleResponse<RawCommunity>>({
    method: 'GET',
    path: `/2/communities/${encodeURIComponent(communityId)}`,
    query: { 'community.fields': COMMUNITY_FIELDS },
    scopes: ['tweet.read', 'users.read', 'list.read'],
  });
}
