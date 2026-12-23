// Endpoint wrappers for the media tools (T-303; docs/03 media §). Chunked upload rides
// the DEDICATED v2 paths only (MEDIA-1, FINDING-6): `POST /2/media/upload/initialize`,
// `POST /2/media/upload/{id}/append`, `POST /2/media/upload/{id}/finalize`, plus
// `GET /2/media/upload` (STATUS) and `POST /2/media/metadata` (alt text). The retired
// v1.1 `upload.twitter.com` routes (gone 2025-06-09) must never appear here. Thin, typed
// builders over the injected `EndpointInvoker`; host-scoped auth, no-retry-on-writes
// (RATE-5/NET-4), and error mapping all live in api/http (T-114) — nothing here does I/O.

import type { RawSingleResponse } from '../../core/render.js';
import type { EndpointInvoker, OAuthScope, XApiRequest } from '../../core/tooldef.js';

/**
 * The closed `media_category` enum (MEDIA-1) — the Post and Direct Message categories
 * `POST /2/media/upload/initialize` accepts (OpenAPI 2.175 `InitializeMediaUploadRequest`).
 * `dm_*` media is for `x_dm_send` (MEDIA-8, Q21): docs.x.com names using the wrong category
 * a common reason an upload succeeds and the attach then fails. `amplify_video` (Ads) and
 * `subtitles` are not offered. Single source of truth: the tool schema (src/tools/media)
 * builds its `z.enum` from this tuple.
 */
export const MEDIA_CATEGORIES = [
  'tweet_image',
  'tweet_gif',
  'tweet_video',
  'dm_image',
  'dm_gif',
  'dm_video',
] as const;
export type MediaCategory = (typeof MEDIA_CATEGORIES)[number];

/**
 * Raw bytes per APPEND segment. X caps a segment at 5 MB (MEDIA-1); 4 MiB keeps every
 * raw segment safely under the cap regardless of how the transport encodes it.
 */
export const MEDIA_SEGMENT_BYTES = 4 * 1024 * 1024;

/**
 * Per-type upload size caps, in bytes (MEDIA-2; docs/04 §7 "per-type size caps are
 * enforced locally with the cap stated in the error" — the concrete numbers are carried
 * by the media package). The image (5 MiB) and GIF (15 MiB) caps match X's limits. The
 * 512 MiB video cap is the pre-2026-09-01 limit and is now deliberately stricter than the
 * platform: since 2026-09-01 X accepts a Post video (`tweet_video`) of up to 8 GB and
 * 20 min on a default account, 16 GB and 125 min with X Premium (docs.x.com changelog and
 * media introduction; platform fact-check 2026-10-01). Raising it is an open product
 * decision (a multi-GB upload holds one tool call for its whole duration). The tool layer
 * refuses an over-cap file LOCALLY, before INIT, so a refused upload never spends a
 * single segment.
 *
 * The `dm_*` caps (MEDIA-8) are the Direct Message limits on docs.x.com (media introduction
 * and best practices, 2026-12-23): image 5 MB, GIF 15 MB chunked, video 512 MB on a default
 * account (1 GB and 10 min with X Premium; 140 s by default). Like `tweet_video`, the DM video
 * cap is the default-account limit. The cap is taken from the category the upload is SENT
 * with, so an explicit `media_category` is measured against its own limit.
 */
export const MEDIA_SIZE_CAPS: Readonly<Record<MediaCategory, number>> = {
  tweet_image: 5 * 1024 * 1024,
  tweet_gif: 15 * 1024 * 1024,
  tweet_video: 512 * 1024 * 1024,
  dm_image: 5 * 1024 * 1024,
  dm_gif: 15 * 1024 * 1024,
  dm_video: 512 * 1024 * 1024,
};

/** OAuth scope every media endpoint requires (docs/01 §2.1). */
const MEDIA_SCOPES: readonly OAuthScope[] = ['media.write'];

// The v2 media envelopes. All fields optional — tolerate envelope drift (DRIFT-1) at the
// type level; the tool layer decides what is load-bearing (a missing INIT id is fatal).
export interface RawProcessingError {
  readonly code?: number;
  readonly name?: string;
  readonly message?: string;
}
export interface RawProcessingInfo {
  readonly state?: string;
  readonly check_after_secs?: number;
  readonly progress_percent?: number;
  readonly error?: RawProcessingError;
}
export interface RawMediaUpload {
  readonly id?: string;
  readonly media_key?: string;
  readonly expires_after_secs?: number;
  readonly size?: number;
  readonly processing_info?: RawProcessingInfo;
}

/** `POST /2/media/upload/initialize` — open a chunked upload session (MEDIA-1). */
export async function initializeUpload(
  http: EndpointInvoker,
  params: {
    readonly totalBytes: number;
    readonly mediaType: string;
    readonly mediaCategory: MediaCategory;
  },
): Promise<RawSingleResponse<RawMediaUpload>> {
  const req: XApiRequest = {
    method: 'POST',
    path: '/2/media/upload/initialize',
    body: {
      media_category: params.mediaCategory,
      media_type: params.mediaType,
      total_bytes: params.totalBytes,
    },
    scopes: MEDIA_SCOPES,
  };
  return http.send<RawSingleResponse<RawMediaUpload>>(req);
}

/**
 * `POST /2/media/upload/{id}/append` — upload one raw segment (< 5 MB, MEDIA-1).
 *
 * WIRE-ENCODING SEAM: the frozen transport (api/http, T-114) JSON-stringifies every
 * request body, so this builder targets the JSON request variant of APPEND — the chunk
 * rides as a base64 `media` field alongside `segment_index`. This function is the ONE
 * place that encoding decision lives; if live verification shows the endpoint accepts
 * only multipart/form-data, swapping the encoding means changing this builder (and the
 * transport contract) and nothing else.
 */
export async function appendSegment(
  http: EndpointInvoker,
  params: {
    readonly mediaId: string;
    readonly segmentIndex: number;
    readonly segment: Buffer;
  },
): Promise<void> {
  const req: XApiRequest = {
    method: 'POST',
    path: `/2/media/upload/${encodeURIComponent(params.mediaId)}/append`,
    body: {
      segment_index: params.segmentIndex,
      media: params.segment.toString('base64'),
    },
    scopes: MEDIA_SCOPES,
  };
  await http.send<unknown>(req);
}

/** `POST /2/media/upload/{id}/finalize` — close the session; may return `processing_info`. */
export async function finalizeUpload(
  http: EndpointInvoker,
  params: { readonly mediaId: string },
): Promise<RawSingleResponse<RawMediaUpload>> {
  const req: XApiRequest = {
    method: 'POST',
    path: `/2/media/upload/${encodeURIComponent(params.mediaId)}/finalize`,
    scopes: MEDIA_SCOPES,
  };
  return http.send<RawSingleResponse<RawMediaUpload>>(req);
}

/** `GET /2/media/upload?command=STATUS` — poll async processing for a finalized upload. */
export async function getUploadStatus(
  http: EndpointInvoker,
  params: { readonly mediaId: string },
): Promise<RawSingleResponse<RawMediaUpload>> {
  const req: XApiRequest = {
    method: 'GET',
    path: '/2/media/upload',
    query: { command: 'STATUS', media_id: params.mediaId },
    scopes: MEDIA_SCOPES,
  };
  return http.send<RawSingleResponse<RawMediaUpload>>(req);
}

/** `POST /2/media/metadata` — attach alt text to an uploaded media (accessibility). */
export async function setAltText(
  http: EndpointInvoker,
  params: { readonly mediaId: string; readonly altText: string },
): Promise<void> {
  const req: XApiRequest = {
    method: 'POST',
    path: '/2/media/metadata',
    body: {
      id: params.mediaId,
      metadata: { alt_text: { text: params.altText } },
    },
    scopes: MEDIA_SCOPES,
  };
  await http.send<unknown>(req);
}
