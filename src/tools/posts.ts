// Post tools: reads (T-121) and writes (T-210). Each tool is DATA: a `defineTool` entry
// declaring its policy cell, availability, scopes, cost, MCP annotations, and a zod input
// schema, plus one handler that maps validated input -> endpoint call -> compact output.
// The registry (core/registry, T-115) enforces policy/budget/rate-limit around this.
//
// The write handlers additionally own the write-specific ERROR MEANING the generic
// status -> XError mapper (api/errors, frozen) cannot know: duplicate-403 (POST-3),
// too-long-400 (POST-2), gone-reply-target-400 (POST-7), non-summoned-reply-403 (POST-10),
// over-long-video-403 (POST-11), and the write-ambiguity
// decoration for timeouts/5xx (POST-4 / NET-4) plus thread-resume guidance (POST-9).

import { z } from 'zod';

import {
  ARTICLE_BLOCK_TYPES,
  REPLY_SETTINGS,
  createArticleDraft,
  createPost,
  createPostRequest,
  deletePost,
  getPosts,
  publishArticle,
  setReplyHidden,
} from '../api/endpoints/posts.js';
import type {
  CreatePostParams,
  RawArticleDraft,
  RawArticlePublished,
  RawCreatedPost,
} from '../api/endpoints/posts.js';
import { WRITE_AMBIGUITY } from '../api/http.js';
import { CONTENT_MANAGE_USD, POST_DELETE_USD } from '../core/budget.js';
import { POST_INCLUDE_GROUPS, describeInclude, selectGroups } from '../core/include/index.js';
import {
  XError,
  apiError,
  forbiddenError,
  notFoundError,
  validationError,
} from '../core/errors.js';
import {
  RAW_MAX_RESULTS,
  billableUnits,
  capRawMaxResults,
  listRows,
  postUrl,
  rawSummary,
  renderPosts,
  withUntrustedNote,
} from '../core/render.js';
import type { RawSingleResponse } from '../core/render.js';
import { batchCost } from '../core/pagecost.js';
import { NUMERIC_ID_RE, parsePostId } from '../core/resolve.js';
import { defineTool } from '../core/tooldef.js';
import { DRY_RUN_DESC } from './params.js';
import { withSelfServeRemovalNote } from './self-serve.js';

const TITLE = 'Get posts';

/**
 * `x_post_get` — batch post lookup (docs/03 posts §). Accepts 1–100 references, each a
 * numeric post id or a full status URL; returns compacted posts plus a `missing[]` list for
 * ids that could not be fetched (deleted / protected / not found — REND-2). `raw: true`
 * bypasses compaction and returns the uncompacted, size-capped API envelope (REND-10).
 * `include` opts into field groups (core/include); the list there drives the enum.
 */
const getInput = z
  .object({
    ids: z
      .array(z.string().min(1))
      .min(1)
      .max(100)
      .describe(
        'Post references to fetch. Each is a numeric post id or a full status URL ' +
          '(e.g. https://x.com/user/status/123). 1-100 per call.',
      ),
    include: z
      .array(z.enum(POST_INCLUDE_GROUPS.map((group) => group.name)))
      .optional()
      .describe(describeInclude(POST_INCLUDE_GROUPS)),
    raw: z.boolean().optional(),
  })
  .strict()
  // Each reference accepts a bare id or a full status URL; anything else is refused here,
  // in the schema rather than the handler, so a locally rejected batch is never billed
  // (delta audit 09 Finding 1 residual, same fix as `x_post_create`'s reply/quote refs above).
  .superRefine((input, ctx) => {
    for (const [index, ref] of input.ids.entries()) {
      try {
        parsePostId(ref);
      } catch (err) {
        if (!(err instanceof XError)) throw err;
        ctx.addIssue({ code: 'custom', path: ['ids', index], message: err.message });
      }
    }
  });

export const xPostGet = defineTool({
  name: 'x_post_get',
  title: TITLE,
  description:
    'Batch-fetch one or more X (Twitter) posts by numeric id or status URL (1-100 per ' +
    'call). Returns compacted posts (author handle, text, metrics, reply/quote refs, media) ' +
    'plus a `missing` list for any ids that could not be fetched (deleted, protected, or not ' +
    'found). Pass `raw: true` for the uncompacted, size-capped API envelope.',
  policy: 'read:content',
  availability: 'app+user',
  scopes: ['tweet.read', 'users.read'],
  // One unit per distinct post asked for; the settlement refunds the ones X did not return.
  cost: (input) => batchCost('r:post', new Set(input.ids.map(parsePostId)).size),
  annotations: { title: TITLE, readOnlyHint: true, openWorldHint: true },
  phase: 1,
  input: getInput,
  handler: async (input, ctx) => {
    // Every reference was validated by the schema, so `parsePostId` cannot throw here; it
    // only normalizes a status URL to its canonical numeric id.
    // POST-8: duplicates are de-duplicated AFTER normalization (so a bare id and a
    // status URL of the same post collapse) and before the request is sent.
    const ids = [...new Set(input.ids.map(parsePostId))];
    const include = selectGroups(POST_INCLUDE_GROUPS, input.include);
    const res = await getPosts(ctx.http, { ids, include });

    // Billed per post X actually returned, not per call and not per id asked for (COST-3):
    // ids that came back in `errors[]` (deleted, protected) returned no resource. Counted
    // from the raw envelope so the REND-10 cap below does not change the price.
    const units = billableUnits(res);

    if (input.raw === true) {
      const all = listRows(res.data);
      const capped = all.slice(0, capRawMaxResults(all.length));
      const truncated = all.length > capped.length;
      return {
        data: { ...res, data: capped },
        summary: rawSummary(
          `${capped.length} raw post(s)${truncated ? ` (capped at ${RAW_MAX_RESULTS})` : ''}`,
        ),
        units,
      };
    }

    const batch = renderPosts(res, include);
    const summary = `${batch.items.length} post(s)${
      batch.missing?.length ? `, ${batch.missing.length} missing` : ''
    }`;
    return {
      data: batch,
      // REND-6: BatchResult has no page-level `note` field, so the untrusted-content
      // warning rides on `summary` instead (only when a post actually came back).
      summary: batch.items.length > 0 ? withUntrustedNote(summary) : summary,
      units,
    };
  },
});

// --- Write helpers (T-210) --------------------------------------------------------

/** Base per-post price (docs/01 §3, mirrored by core/budget's COST_TABLE `w:post`). */
const BASE_POST_USD = 0.015;
/** COST-4: the raised per-post price X charges when the text carries a URL. */
const URL_POST_USD = 0.2;
/** COST-4: why a URL post costs more, shared by the budget refusal and the result note. */
const URL_PRICE_NOTE =
  `The text contains a URL, so X prices this post at $${URL_POST_USD.toFixed(2)} ` +
  `instead of the $${BASE_POST_USD} base price (COST-4).`;

/** POST-2: the platform's fixed weighted width of any URL, and the weighted limit. */
const URL_WEIGHT = 23;
const WEIGHTED_LIMIT = 280;

// COST-4: URL detection ERRS TOWARD WARNING — an explicit http(s):// URL, or anything
// shaped like a bare domain the platform's auto-linker could pick up (dotted labels with
// a 2+-letter TLD, optional path). Labels and TLDs may be non-Latin (IDN, e.g. a Cyrillic
// domain under .rf) or punycode (xn--p1ai); the lookbehind stands in for `\b`, which only knows
// ASCII word characters. A false positive (e.g. "node.js") merely over-warns;
// a miss would silently underquote the $0.20 price. Kept as a SOURCE string so call
// sites build fresh RegExp objects — no shared lastIndex state between `g` users.
const URL_PATTERN =
  'https?:\\/\\/\\S+|(?<![\\p{L}\\p{N}-])[\\p{L}\\p{N}][\\p{L}\\p{N}-]*' +
  '(?:\\.[\\p{L}\\p{N}][\\p{L}\\p{N}-]*)*\\.(?:xn--[a-z0-9-]+|\\p{L}{2,})(?:\\/\\S*)?';

/** COST-4: does the text contain something X would price as a URL post? */
function containsUrl(text: string): boolean {
  return new RegExp(URL_PATTERN, 'iu').test(text);
}

/** Every URL {@link containsUrl} finds in the texts, for a tool's `outbound`. */
export function urlsIn(texts: readonly string[]): string[] {
  return texts.flatMap((text) => text.match(new RegExp(URL_PATTERN, 'giu')) ?? []);
}

/**
 * POST-2: cheap ADVISORY weighted-length estimate — twitter-text is NOT embedded. Every
 * URL-ish token weighs the platform's fixed 23; everything else weighs its code-point
 * count. The X API stays authoritative; this number only decorates the mapped 400.
 */
function weightedLength(text: string): number {
  const collapsed = text.replace(new RegExp(URL_PATTERN, 'giu'), 'x'.repeat(URL_WEIGHT));
  return [...collapsed].length;
}

/**
 * POST-4 / NET-4: a transport failure or 5xx on a WRITE is ambiguous — the platform may
 * have applied the request before the failure. Both classes share one contract.
 */
function isAmbiguousWriteFailure(err: XError): boolean {
  return err.kind === 'network' || (err.kind === 'api' && (err.data.http_status ?? 0) >= 500);
}

// POST-4 / NET-4 guidance for a failed create. The safe probe deliberately does not
// depend on any paid timeline read; RATE-5: a write is never auto-retried.
const CREATE_AMBIGUITY_GUIDANCE =
  ' The post may nevertheless have been created — the failure happened after the request ' +
  'was sent, so the outcome is unknown (POST-4/NET-4). Do NOT auto-retry. The safe probe ' +
  'is re-issuing the IDENTICAL text once: success means the original never landed; a ' +
  'duplicate-content 403 means it did land. No paid timeline read is needed.';

// NET-4 guidance for a failed delete: re-issuing IS safe because deletion is idempotent
// from the agent's perspective (POST-5).
const DELETE_AMBIGUITY_GUIDANCE =
  ' The delete may nevertheless have been applied — the failure happened after the ' +
  'request was sent, so the outcome is unknown (NET-4). Re-issuing this delete is safe: ' +
  'deleting an already-deleted post reports success with `already_deleted: true` (POST-5).';

// POST-9: appended to ANY failed create that carried `reply_to_id`.
const THREAD_RESUME_GUIDANCE =
  ' Thread note: posts already created in this sequence remain live; resume by replying ' +
  'to the last successful id (POST-9) — do not restart the thread from the top.';

/**
 * Rebuild an `XError` with guidance appended, preserving kind/fix/data and chaining the
 * original as `cause`. `retryable` is set explicitly: ambiguous WRITE failures surface
 * as non-retryable so no machinery re-issues them blindly — the probe in the message is
 * a deliberate, interpreted act, not a retry (RATE-5).
 */
function withGuidance(err: XError, guidance: string, retryable: boolean): XError {
  return new XError(err.kind, err.message + guidance, {
    retryable,
    fix: err.fix,
    data: err.data,
    cause: err,
  });
}

/**
 * POST-4 / NET-4: api/http already ends an ambiguous write failure with the generic
 * {@link WRITE_AMBIGUITY} note. These tools know more — a create has a safe probe, a delete
 * or hide is safe to repeat — so their guidance REPLACES that note rather than following a
 * "do not re-issue" it may contradict.
 */
function withAmbiguityGuidance(err: XError, guidance: string): XError {
  const base = err.message.endsWith(WRITE_AMBIGUITY)
    ? err.message.slice(0, -WRITE_AMBIGUITY.length)
    : err.message;
  return new XError(err.kind, base + guidance, {
    retryable: false,
    fix: err.fix,
    data: err.data,
    cause: err,
  });
}

/**
 * POST-10: X's refusal of a reply whose author did not "summon" the replier (self-serve rule,
 * platform changelog 2026-02-23). ASSUMPTION: no capture or published example of this 403
 * body exists in the repo or in X's docs. The matched phrases come from the refusal text X is
 * reported to send ("Reply to this conversation is not allowed because you have not been
 * mentioned or otherwise engaged by the author of the post you are replying to.") plus the
 * changelog's own "summoned" wording. Anything else falls through to the generic `forbidden`.
 */
const NOT_SUMMONED_REPLY = /not been mentioned|otherwise engaged|\bsummon/;

/**
 * POST-11: X refuses a post whose attached video is longer than the account may post (a 403
 * at CREATE, not at upload; platform changelog 2026-09-01). Matched on the documented
 * phrasing "not allowed to post a video longer than N minutes". ASSUMPTION: the exact body
 * shape is not captured, so only the "video ... longer than" core is required.
 */
const VIDEO_TOO_LONG = /\bvideos?\b[^.]*\blonger than\b/;

/**
 * Give a failed `POST /2/tweets` its write-specific meaning (POST-2/3/4/7/9/10/11, NET-4).
 * The generic status -> XError mapping already happened in api/errors (frozen); this
 * narrows it using the platform's `title`/`detail` passed through in `data`.
 */
function mapCreateFailure(err: XError, hasReplyTo: boolean, text: string): XError {
  const platformText =
    `${err.data.platform_title ?? ''} ${err.data.platform_detail ?? ''}`.toLowerCase();
  let mapped = err;

  if (err.kind === 'forbidden' && platformText.includes('duplicate')) {
    // POST-3: the duplicate-403 is meaningful in itself AND is the ambiguity-resolution
    // signal for the POST-4 safe probe.
    mapped = forbiddenError(
      'X rejected this as a duplicate of a recent identical post (POST-3). If this call ' +
        'was the safe probe after an ambiguous create failure, the duplicate rejection ' +
        'means the original post DID land. Otherwise, change the text before posting again.',
      { data: err.data, cause: err },
    );
  } else if (err.kind === 'forbidden' && hasReplyTo && NOT_SUMMONED_REPLY.test(platformText)) {
    // POST-10: the self-serve "summoned replies only" rule (or the author's reply_settings).
    mapped = forbiddenError(
      'X refused this reply because the author of the post being replied to has not ' +
        'summoned this account (POST-10). On self-serve API access, a programmatic reply is ' +
        'allowed only when that author @mentioned this account or quoted one of its posts; ' +
        "the author's reply settings can restrict replies the same way. Retrying will not " +
        'help: post without `reply_to_id`, or reply only where this account was summoned.',
      { data: err.data, cause: err },
    );
  } else if (err.kind === 'forbidden' && VIDEO_TOO_LONG.test(platformText)) {
    // POST-11: the attached video exceeds the account's allowed duration.
    mapped = forbiddenError(
      "X refused the post because the attached video is longer than this account's allowed " +
        'video duration (POST-11; see `platform_detail` for the limit X gave). The upload ' +
        'itself succeeded: trim the video, upload it again, and post with the new media id.',
      { data: err.data, cause: err },
    );
  } else if (
    err.kind === 'api' &&
    err.data.http_status === 400 &&
    /not visible/.test(platformText)
  ) {
    // POST-7: the reply/quote target is deleted or hidden — never a generic `api` error.
    mapped = notFoundError(
      'target post deleted or protected — verify the id/URL (POST-7). The referenced ' +
        'reply/quote target does not exist or is not visible to this account.',
      { data: err.data, cause: err },
    );
  } else if (
    err.kind === 'api' &&
    err.data.http_status === 400 &&
    platformText.includes('too long')
  ) {
    // POST-2: the platform's authoritative "too long" becomes a typed `validation` error
    // carrying our advisory weighted estimate.
    const weighed = weightedLength(text);
    const over = weighed - WEIGHTED_LIMIT;
    const hint =
      over > 0
        ? `Shorten by ~${over} characters and retry.`
        : "X's weighted count is authoritative; shorten the text and retry.";
    mapped = validationError(
      `X rejected the post as over the length limit: text weighs ~${weighed}/${WEIGHTED_LIMIT} — ` +
        `URLs count as ${URL_WEIGHT} characters (POST-2). ${hint}`,
      { data: err.data, cause: err },
    );
  } else if (isAmbiguousWriteFailure(err)) {
    // POST-4 / NET-4: decorate, never remap the class.
    mapped = withAmbiguityGuidance(err, CREATE_AMBIGUITY_GUIDANCE);
  }

  // POST-9: thread guidance rides on WHATEVER the failure became.
  if (hasReplyTo) {
    mapped = withGuidance(mapped, THREAD_RESUME_GUIDANCE, mapped.retryable);
  }
  return mapped;
}

// --- x_post_create ----------------------------------------------------------------

const CREATE_TITLE = 'Create post';

/** Uploaded media ids on one post: 1-4, shared by x_post_create and each thread post. */
const mediaIdsSchema = z.array(z.string().min(1)).min(1).max(4);

/**
 * AI-generated media disclosure (`made_with_ai`, OpenAPI 2.175 `CreatePostsRequest`:
 * "Disclose that the tweet contains AI-generated media"). Per post, like `paid_partnership`;
 * sent only when `true`. X documents no rule tying it to attached media, so it is not
 * refused locally without `media_ids` (POST-13).
 */
const madeWithAiSchema = z
  .boolean()
  .optional()
  .describe('true: the post contains AI-generated media.');

/**
 * Paid-promotion disclosure (`paid_partnership`), shared by x_post_create and each thread
 * post (POST-15). Sent only when `true`.
 */
const paidPartnershipSchema = z
  .boolean()
  .optional()
  .describe('true labels the post as a paid promotion (ad disclosure).');

const createInput = z
  .object({
    text: z
      .string()
      .min(1)
      .describe(
        'The post text, sent byte-identical (no normalization or trimming). Note: a URL ' +
          'in the text raises the per-post cost to $0.20.',
      ),
    reply_to_id: z
      .string()
      .optional()
      .describe('Post this replies to: a numeric post id or a full status URL.'),
    quote_id: z
      .string()
      .optional()
      .describe('Post this quotes: a numeric post id or a full status URL.'),
    media_ids: mediaIdsSchema
      .optional()
      .describe(
        'Previously uploaded media ids, max 4. X allows up to 4 images OR a single ' +
          'video/GIF; media types are not knowable from bare ids, so the platform ' +
          'enforces the one-video rule. Mutually exclusive with poll.',
      ),
    poll: z
      .object({
        options: z
          .array(z.string().min(1).max(25))
          .min(2)
          .max(4)
          .describe('2-4 poll choices, each at most 25 characters.'),
        duration_minutes: z
          .number()
          .int()
          .min(5)
          .max(10080)
          .describe('Poll duration in minutes: 5 to 10080 (7 days).'),
      })
      .strict()
      .optional()
      .describe('Attach a poll. Mutually exclusive with media_ids.'),
    reply_settings: z
      .enum(REPLY_SETTINGS)
      .optional()
      .describe('Who may reply. Omit to allow everyone.'),
    paid_partnership: paidPartnershipSchema,
    made_with_ai: madeWithAiSchema,
    dry_run: z.boolean().optional().describe(DRY_RUN_DESC),
  })
  .strict()
  // POST-1 / POST-6 and the reply/quote reference shape, in the schema rather than the
  // handler: schema validation is pipeline step 1 and the budget charge is step 4, so a
  // locally rejected post is never billed (delta audit 09 F1 residual). Refinements do not
  // reach the JSON Schema, so this costs no context bytes.
  .superRefine((input, ctx) => {
    // POST-1: the ONLY local text rule is rejecting whitespace-only. Everything else is
    // sent byte-identical — no trim, no unicode normalization. What the user wrote posts.
    if (input.text !== '' && input.text.trim() === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message:
          'Post text is whitespace-only. Provide non-whitespace text (POST-1: it will be ' +
          'sent byte-identical, with no normalization or trimming).',
      });
    }
    // POST-6: the cross-field exclusivity (poll shape, duration bounds, media count and the
    // reply_settings enum are enforced by the field schemas above).
    if (input.poll !== undefined && input.media_ids !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['poll'],
        message:
          'poll and media_ids are mutually exclusive — an X post carries a poll OR media, ' +
          'never both (POST-6). Drop one of the two and retry; the request was not sent.',
      });
    }
    // Reply/quote references accept a bare id or a full status URL; anything else is refused.
    for (const field of ['reply_to_id', 'quote_id'] as const) {
      const ref = input[field];
      if (ref === undefined) continue;
      try {
        parsePostId(ref);
      } catch (err) {
        if (!(err instanceof XError)) throw err;
        ctx.addIssue({ code: 'custom', path: [field], message: err.message });
      }
    }
  });

/**
 * Map validated `x_post_create` input to the endpoint params. Shared by the handler and the
 * dry-run preview (Q14), so both describe the same request. Text, POST-6 exclusivity and the
 * reference shapes were validated by the schema, so `parsePostId` cannot throw here; it only
 * normalizes a status URL to its id.
 */
function createParams(input: z.infer<typeof createInput>): CreatePostParams {
  const replyToId = input.reply_to_id !== undefined ? parsePostId(input.reply_to_id) : undefined;
  const quoteId = input.quote_id !== undefined ? parsePostId(input.quote_id) : undefined;
  return {
    text: input.text,
    ...(replyToId !== undefined ? { replyToId } : {}),
    ...(quoteId !== undefined ? { quoteId } : {}),
    ...(input.media_ids !== undefined ? { mediaIds: input.media_ids } : {}),
    ...(input.poll !== undefined
      ? {
          poll: {
            options: input.poll.options,
            durationMinutes: input.poll.duration_minutes,
          },
        }
      : {}),
    ...(input.reply_settings !== undefined ? { replySettings: input.reply_settings } : {}),
    ...(input.paid_partnership === true ? { paidPartnership: true } : {}),
    ...(input.made_with_ai === true ? { madeWithAi: true } : {}),
  };
}

/** An empty 201 has no receipt. A JSON number may already have lost precision. */
function createdPostId(
  res: RawSingleResponse<RawCreatedPost> | null | undefined,
): string | undefined {
  const id = res?.data?.id;
  return typeof id === 'string' && NUMERIC_ID_RE.test(id) ? id : undefined;
}

/**
 * `x_post_create` — create a post (docs/03 posts §; POST-1..4/6/7/9, COST-4, NET-4).
 * The cost is a RESOLVER, not a static class: a URL in the text raises the per-post
 * price to $0.20 via the `CostEstimate.usd` override (COST-4), which core/budget's
 * `priceOf` honors over the table price.
 */
export const xPostCreate = defineTool({
  name: 'x_post_create',
  title: CREATE_TITLE,
  description:
    'X (Twitter): create a post — text, optional reply_to_id, quote_id, media_ids[], ' +
    'poll {options[], duration_minutes}, reply_settings. Returns id + URL. Note: a URL ' +
    'in the text raises the per-post cost to $0.20.',
  policy: 'write:content',
  availability: 'user-only',
  scopes: ['tweet.read', 'tweet.write', 'users.read'],
  cost: (input) =>
    containsUrl(input.text)
      ? { class: 'w:post', usd: URL_POST_USD, note: URL_PRICE_NOTE }
      : { class: 'w:post' },
  annotations: {
    title: CREATE_TITLE,
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  phase: 2,
  input: createInput,
  // Only a URL in the text raises the price (COST-4), so a poll option is not searched.
  outbound: (input) => ({
    texts: [input.text, ...(input.poll?.options ?? [])],
    urls: urlsIn([input.text]),
    recipients: [],
  }),
  // Q14: `dry_run: true` returns this request instead of sending it (core/registry).
  preview: (input) => ({ requests: [createPostRequest(createParams(input))] }),
  handler: async (input, ctx) => {
    const params = createParams(input);

    let res: RawSingleResponse<RawCreatedPost>;
    try {
      res = await createPost(ctx.http, params);
    } catch (err) {
      if (XError.is(err)) {
        const mapped = mapCreateFailure(err, params.replyToId !== undefined, input.text);
        // F-5: a quote-post `forbidden` that no create rule explained gets the self-serve note.
        throw params.quoteId !== undefined && mapped === err
          ? withSelfServeRemovalNote(mapped, 'quote')
          : mapped;
      }
      throw err;
    }

    const id = createdPostId(res) ?? '';
    const url = postUrl(id);
    // COST-4: the RESULT restates the raised URL-post price distinctly from the base
    // price (the budget meta shows only the number; this explains why it is higher).
    const data = {
      id,
      url,
      ...(containsUrl(input.text) ? { note: URL_PRICE_NOTE } : {}),
    };
    return { data, summary: `Post created: ${url}` };
  },
});

// --- x_post_delete ----------------------------------------------------------------

const DELETE_TITLE = 'Delete post';

/**
 * `x_post_delete` — delete an own post (docs/03 posts §; POST-5, NET-4). Standalone by
 * design: destructive content deletion is NEVER hidden behind an action enum (docs/03
 * conventions), so a policy preset can deny exactly this tool. Idempotent from the
 * agent's perspective: a 404 renders as success with `already_deleted: true` (POST-5).
 */
export const xPostDelete = defineTool({
  name: 'x_post_delete',
  title: DELETE_TITLE,
  description:
    'X (Twitter): delete own post by id. Standalone (never behind an enum). Accepts a ' +
    'numeric post id or a full status URL. Deleting an already-deleted post reports ' +
    'success with `already_deleted: true` rather than an error.',
  policy: 'destructive:content',
  availability: 'user-only',
  scopes: ['tweet.read', 'tweet.write', 'users.read'],
  // No dedicated "Post: Delete" pricing-page row — priced at the conservative
  // `POST_DELETE_USD` (docs/01 App. B; never under-count).
  cost: () => ({ class: 'w:action', usd: POST_DELETE_USD }),
  annotations: {
    title: DELETE_TITLE,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  phase: 2,
  input: z
    .object({
      id: z
        .string()
        .min(1)
        .describe('The post to delete: a numeric post id or a full status URL. Own posts only.'),
    })
    .strict(),
  handler: async (input, ctx) => {
    // Normalize a bare id or status URL; garbage throws typed validation before HTTP.
    const id = parsePostId(input.id);
    try {
      await deletePost(ctx.http, { id });
    } catch (err) {
      if (XError.is(err) && err.kind === 'not-found') {
        // POST-5: deleting an already-deleted post is SUCCESS, not an error — deletion
        // is idempotent from the agent's perspective.
        return {
          data: {
            id,
            deleted: true,
            already_deleted: true,
            note: 'The post was already gone; deletion is idempotent, so this reports success (POST-5).',
          },
          summary: `Post ${id} was already deleted.`,
        };
      }
      if (XError.is(err) && isAmbiguousWriteFailure(err)) {
        // NET-4 on a destructive write: decorate with the (delete-safe) ambiguity note.
        throw withAmbiguityGuidance(err, DELETE_AMBIGUITY_GUIDANCE);
      }
      throw err;
    }
    return { data: { id, deleted: true }, summary: `Post ${id} deleted.` };
  },
});

// --- x_post_hide_reply ------------------------------------------------------------

const HIDE_TITLE = 'Hide / unhide a reply';

// The 403 this endpoint returns has one dominant cause that the generic mapper cannot
// know: reply moderation is authorized only inside a conversation the acting user
// STARTED. Naming it saves the agent an otherwise inevitable second attempt.
const HIDE_FORBIDDEN_GUIDANCE =
  ' A reply can only be hidden by the author of the post that started the conversation, ' +
  "so this fails if the root post is not the authenticated account's. Check that " +
  '`reply_id` is a reply TO one of your own posts (not the root post itself, and not a ' +
  "reply in somebody else's thread), and that the token carries `tweet.moderate.write`.";

// NET-4 guidance: re-issuing is safe because the endpoint SETS a state rather than
// toggling it, so a repeated call converges on the same result (RATE-5 still forbids an
// automatic retry — the re-issue is a deliberate act).
const HIDE_AMBIGUITY_GUIDANCE =
  ' The change may nevertheless have been applied — the failure happened after the ' +
  'request was sent, so the outcome is unknown (NET-4). Re-issuing this call is safe: it ' +
  'sets an absolute state rather than toggling, so the result is the same either way.';

/**
 * `x_post_hide_reply` — hide or unhide a reply to own post (docs/03 posts §). The write
 * half of moderation: it sets an absolute state, so it is idempotent, and it is reversible,
 * so it merges into an action enum rather than staying standalone (docs/03 conventions —
 * the destructive-op rule covers irreversible deletion only).
 */
export const xPostHideReply = defineTool({
  name: 'x_post_hide_reply',
  title: HIDE_TITLE,
  description:
    'X (Twitter): hide or unhide a reply to one of your own posts. `reply_id` is the ' +
    "REPLY's own numeric id or status URL (not the root post); `action` selects `hide` or " +
    '`unhide`. Only works inside a conversation the authenticated account started. ' +
    'Reversible and idempotent — the result reports the resulting `hidden` state.',
  policy: 'write:moderation',
  availability: 'user-only',
  scopes: ['tweet.read', 'tweet.moderate.write', 'users.read'],
  // "Content: Manage" — same rate both directions (docs/01 App. B).
  cost: () => ({ class: 'w:action', usd: CONTENT_MANAGE_USD }),
  annotations: {
    title: HIDE_TITLE,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  phase: 3,
  input: z
    .object({
      reply_id: z
        .string()
        .min(1)
        .describe(
          "The reply to hide or unhide: the REPLY's own numeric post id or status URL, " +
            'inside a conversation started by the authenticated account.',
        ),
      action: z.enum(['hide', 'unhide']).describe('Whether to hide or unhide the reply.'),
    })
    .strict(),
  handler: async (input, ctx) => {
    // Normalize BEFORE any network call (REND-8): a handle or garbage reference throws a
    // typed `validation` error here and no write is ever spent.
    const id = parsePostId(input.reply_id);
    const hidden = input.action === 'hide';
    let res;
    try {
      res = await setReplyHidden(ctx.http, { id, hidden });
    } catch (err) {
      if (XError.is(err) && err.kind === 'forbidden') {
        throw withGuidance(err, HIDE_FORBIDDEN_GUIDANCE, false);
      }
      if (XError.is(err) && isAmbiguousWriteFailure(err)) {
        throw withAmbiguityGuidance(err, HIDE_AMBIGUITY_GUIDANCE);
      }
      throw err;
    }
    // The 2xx envelope echoes the resulting state; if X omits it (DRIFT-1), the write
    // still succeeded, so fall back to the state the action requested.
    const resulting = res.data?.hidden ?? hidden;
    return {
      data: { post_id: id, url: postUrl(id), action: input.action, hidden: resulting },
      summary: hidden ? `Hid reply ${id}.` : `Unhid reply ${id}.`,
    };
  },
});

// --- x_thread_create ----------------------------------------------------------------

const THREAD_TITLE = 'Create thread';

/**
 * The message for a thread post that matches neither form. zod's own union message is a bare
 * "Invalid input"; for an object post this names the field that failed (a fifth media id, a
 * missing `text`, an unknown key), so the model can fix exactly that post (POST-12).
 */
function threadPostError(issue: z.core.$ZodRawIssue): string {
  const base =
    'A thread post is a non-empty text or {text, media_ids (1-4), paid_partnership, made_with_ai}';
  const input = issue.input;
  if (issue.code !== 'invalid_union' || typeof input !== 'object' || input === null) {
    return `${base}.`;
  }
  const detail = (issue.errors[1] ?? [])
    .map((inner) => (inner.path.length > 0 ? `${inner.path.join('.')}: ` : '') + inner.message)
    .join('; ');
  return detail === '' ? `${base}.` : `${base}; ${detail}.`;
}

/**
 * One thread post (Q20, Q39): a bare text, as before, or `{text, media_ids?,
 * paid_partnership?, made_with_ai?}` when the post carries media or a disclosure. The
 * bare-string form keeps every existing call valid; the object form takes exactly the
 * per-post options of `x_post_create` that make sense inside a thread.
 * `made_with_ai` is per post, not thread-wide: X defines it as "the post contains
 * AI-generated media", so it belongs to the post whose media it describes (POST-13).
 * `paid_partnership` is a field of one post at X as well, so it labels only the post it is set
 * on (POST-15).
 */
const threadPostSchema = z.union(
  [
    z.string().min(1),
    z
      .object({
        text: z.string().min(1),
        media_ids: mediaIdsSchema.optional(),
        paid_partnership: paidPartnershipSchema,
        made_with_ai: madeWithAiSchema,
      })
      .strict(),
  ],
  { error: threadPostError },
);

type ThreadPost = z.infer<typeof threadPostSchema>;

/** The text of one thread post, whichever form it was given in. */
function threadPostText(post: ThreadPost): string {
  return typeof post === 'string' ? post : post.text;
}

/**
 * Map one validated thread post to the endpoint params — shared by the handler and the
 * dry-run preview, so both describe the same request. A bare string sends exactly the body
 * it always did (`text` plus the reply reference).
 */
function threadPostParams(post: ThreadPost, replyToId: string | undefined): CreatePostParams {
  const reply = replyToId !== undefined ? { replyToId } : {};
  if (typeof post === 'string') return { text: post, ...reply };
  return {
    text: post.text,
    ...reply,
    ...(post.media_ids !== undefined ? { mediaIds: post.media_ids } : {}),
    ...(post.paid_partnership === true ? { paidPartnership: true } : {}),
    ...(post.made_with_ai === true ? { madeWithAi: true } : {}),
  };
}

const threadInput = z
  .object({
    posts: z
      .array(threadPostSchema)
      .min(2)
      .max(25)
      // POST-1 per post, in the schema rather than the handler: schema validation is
      // pipeline step 1, the budget charge is step 4, so a rejected thread is never billed
      // (delta audit 09 F1). Every post is checked before the first one is sent (POST-12).
      // Refinements do not reach the JSON Schema, so this costs no bytes.
      .superRefine((posts, ctx) => {
        for (const [index, post] of posts.entries()) {
          const text = threadPostText(post);
          if (text !== '' && text.trim() === '') {
            ctx.addIssue({
              code: 'custom',
              path: typeof post === 'string' ? [index] : [index, 'text'],
              message:
                `Post ${index + 1} of ${posts.length} is whitespace-only. Provide ` +
                'non-whitespace text for every post (POST-1); nothing was sent or charged.',
            });
          }
        }
      })
      .describe(
        'Posts in order (2-25), each replying to the previous; the object form adds media and disclosures.',
      ),
    reply_to_id: z
      .string()
      .optional()
      .describe('Post the first one replies to (id or status URL); resumes a stopped thread.'),
    dry_run: z.boolean().optional().describe(DRY_RUN_DESC),
  })
  .strict()
  // Same reference shape as x_post_create, refused in the schema so it is never charged.
  .superRefine((input, ctx) => {
    if (input.reply_to_id === undefined) return;
    try {
      parsePostId(input.reply_to_id);
    } catch (err) {
      if (!(err instanceof XError)) throw err;
      ctx.addIssue({ code: 'custom', path: ['reply_to_id'], message: err.message });
    }
  });

/** COST-4 applies per post; the whole thread is priced and charged as one aggregate. */
const THREAD_COST_NOTE =
  "Aggregate of each post's own price (COST-4 applies per post); charged upfront and not " +
  'refunded if the thread stops early.';

/**
 * `x_thread_create` — roadmap Phase 3 convenience (docs/03, docs/06): post a thread as one
 * call instead of N manual `x_post_create` calls. Built on `x_post_create`'s own internals
 * unchanged — post 1 standalone, each following post replies to the previous id, and EVERY
 * post goes through the same per-post rate/cost/policy checks (no bypass). A mid-thread
 * failure returns the confirmed posts and where the thread stopped (POST-9). Verify
 * uncertain receipts before resuming. No posted item is auto-deleted. Gated at `write:content`,
 * the same cell as `x_post_create` — callable only from the `publish` preset and above.
 */
export const xThreadCreate = defineTool({
  name: 'x_thread_create',
  title: THREAD_TITLE,
  description:
    'X (Twitter): post a thread — posts[] (2-25), each replying to the previous. ' +
    'Same per-post checks as x_post_create. On failure, check confirmed posts and the failed ' +
    'index. Verify any uncertain posts on X before resuming. Never auto-deletes.',
  policy: 'write:content',
  availability: 'user-only',
  scopes: ['tweet.read', 'tweet.write', 'users.read'],
  cost: (input) => {
    const posts = input.posts ?? [];
    const usd = posts.reduce(
      (sum, post) => sum + (containsUrl(threadPostText(post)) ? URL_POST_USD : BASE_POST_USD),
      0,
    );
    return { class: 'w:post', usd, note: THREAD_COST_NOTE };
  },
  // WRATE-10: every post counts toward the operator's write caps.
  writeUnits: (input) => input.posts.length,
  outbound: (input) => {
    const texts = input.posts.map(threadPostText);
    return { texts, urls: urlsIn(texts), recipients: [] };
  },
  annotations: {
    title: THREAD_TITLE,
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  phase: 3,
  input: threadInput,
  // Q14: one request per post. From the second post on, the parent id only exists once the
  // previous post is created, so the preview names it with a `<id of post k>` placeholder.
  preview: (input) => {
    const first = input.reply_to_id !== undefined ? parsePostId(input.reply_to_id) : undefined;
    // The schema guarantees at least two posts, so there is always a placeholder to explain.
    return {
      requests: input.posts.map((post, index) =>
        createPostRequest(threadPostParams(post, index === 0 ? first : `<id of post ${index}>`)),
      ),
      note: 'Each later post replies to the id X assigns the previous one; shown as <id of post k>.',
    };
  },
  handler: async (input, ctx) => {
    const posts: { id: string; url: string }[] = [];
    // A 2xx without an ID may already have published this post. Resuming at
    // the last confirmed ID could duplicate it or fork the thread (POST-9).
    const missingReceipt = (index: number, cause?: XError) => {
      const error = apiError(
        `X reported success without a usable post ID. Post ${index + 1} may already be live. ` +
          'Do not retry. Check the post on X and confirm its ID before resuming.',
        cause && { cause, data: cause.data },
      ).toPayload().error;
      return {
        data: { ok: false, posts, failed_at: index, error },
        summary: `Thread stopped at post ${index + 1}/${input.posts.length}: ${error.message}`,
      };
    };
    // Validated by the schema; parsePostId only normalizes a status URL to its id here.
    let replyToId = input.reply_to_id !== undefined ? parsePostId(input.reply_to_id) : undefined;
    // A new post cannot reuse a parent or earlier receipt. Compare decimal IDs exactly
    // even with leading zeroes, but keep the original strings in receipts and replies.
    const seen = new Set<bigint>();
    if (replyToId !== undefined) seen.add(BigInt(replyToId));
    for (const [index, post] of input.posts.entries()) {
      const text = threadPostText(post);
      let res: RawSingleResponse<RawCreatedPost>;
      try {
        res = await createPost(ctx.http, threadPostParams(post, replyToId));
      } catch (err) {
        if (!XError.is(err)) throw err;
        // The HTTP client reports a non-JSON success body as an API error.
        const status = err.data.http_status ?? 0;
        if (err.kind === 'api' && status >= 200 && status < 300) return missingReceipt(index, err);
        // Reuses x_post_create's own failure mapping (POST-2/3/4/7/9/10/11, NET-4) unchanged:
        // `hasReplyTo` is true from the second post on, so POST-9 thread-resume guidance
        // rides on the mapped error exactly as it would for a standalone reply failure.
        const mapped = mapCreateFailure(err, replyToId !== undefined, text);
        const resume =
          replyToId !== undefined
            ? ` To resume, call again with reply_to_id ${replyToId} and posts from index ${index}.`
            : '';
        return {
          data: { ok: false, posts, failed_at: index, error: mapped.toPayload().error },
          summary: `Thread stopped at post ${index + 1}/${input.posts.length}: ${mapped.message}${resume}`,
        };
      }
      const id = createdPostId(res);
      if (id === undefined) return missingReceipt(index);
      const key = BigInt(id);
      if (seen.has(key)) return missingReceipt(index);
      seen.add(key);
      posts.push({ id, url: postUrl(id) });
      replyToId = id;
    }
    return {
      data: { ok: true, posts },
      summary: `Thread created: ${posts.length} posts, starting at ${posts[0]?.url ?? ''}`,
    };
  },
});

// --- Articles (Q12): x_article_draft_create, x_article_publish ----------------------
//
// X Articles: long-form posts drafted privately, then published as a post (X changelog
// 2026-06-11; docs.x.com x-api/articles, fetched 2026-11-20). The API has exactly two
// endpoints — create a draft, publish a draft. There is no draft update, get or list
// endpoint, so a draft cannot be edited, found or checked through the API (docs/07 ART-6).
// Both are user-context only (OAuth 2.0 user token or OAuth 1.0a) with the ordinary post
// scopes, so the tools are `user-only` (the registry refuses them under app-only before any
// charge, AUTH-17) and sit in the publish preset's `write:content` cell beside x_post_create.
//
// Price ASSUMPTION: the pricing page (fetched 2026-11-20) has no Articles row. Each call is
// billed at the "Post: Create" rate (`w:post`, $0.015) — conservative for the draft, which
// creates no public post, and the base rate for the publish (docs/07 ART-5).

/** An article id: the spec's path pattern `^[0-9]{1,19}$` (also a media id's shape). */
const ARTICLE_ID_RE = /^\d{1,19}$/;

/** "Max weighted length is enforced by the Articles backend (10,000 per article)." */
const ARTICLE_WEIGHTED_LIMIT = 10_000;

/** Local guard on the block count — a bound for the payload, far above any real article. */
const ARTICLE_MAX_BLOCKS = 1_000;

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * ART-2: a LOWER BOUND on X's weighted length of one block, so the local refusal can never
 * reject an article X would accept. X weighs a URL as 23 and every other character as 1 or
 * more (twitter-text weighs CJK and emoji as 2); counting each URL-ish token as at most 23
 * and every other grapheme as exactly 1 can only under-count. Sums of these floors over
 * the blocks above 10,000 are certainly over the limit; anything below is X's to judge.
 */
function weightFloor(text: string): number {
  const collapsed = text.replace(new RegExp(URL_PATTERN, 'giu'), (url) =>
    'x'.repeat(Math.min([...url].length, URL_WEIGHT)),
  );
  return Array.from(GRAPHEMES.segment(collapsed)).length;
}

const ARTICLE_DRAFT_TITLE = 'Create article draft';

const articleDraftInput = z
  .object({
    title: z.string().min(1).describe('Article title.'),
    blocks: z
      .array(
        z
          .object({
            text: z.string().describe('Block text (plain; empty for a blank line).'),
            type: z.enum(ARTICLE_BLOCK_TYPES).optional().describe('Default unstyled.'),
          })
          .strict(),
      )
      .min(1)
      .max(ARTICLE_MAX_BLOCKS)
      .describe('Body in order: paragraphs, headings, list items, quotes.'),
    cover_media_id: z
      .string()
      .regex(ARTICLE_ID_RE)
      .optional()
      .describe('Cover image: a media id from x_media_upload.'),
  })
  .strict()
  // ART-1 / ART-2 in the schema, not the handler: schema validation runs before the budget
  // charge, so a locally refused draft is never billed. Refinements add no context bytes.
  .superRefine((input, ctx) => {
    if (input.title.trim() === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['title'],
        message: 'Article title is whitespace-only. Provide a title (ART-1).',
      });
    }
    if (input.blocks.every((b) => b.text.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['blocks'],
        message:
          'Article body is empty: every block is blank or whitespace-only. Add text (ART-1).',
      });
    }
    const floor = input.blocks.reduce((sum, b) => sum + weightFloor(b.text), 0);
    if (floor > ARTICLE_WEIGHTED_LIMIT) {
      ctx.addIssue({
        code: 'custom',
        path: ['blocks'],
        message:
          `Article body weighs at least ${floor} — over X's ${ARTICLE_WEIGHTED_LIMIT} weighted ` +
          `limit per article (URLs count as ${URL_WEIGHT}). Shorten by at least ` +
          `${floor - ARTICLE_WEIGHTED_LIMIT} characters (ART-2); the request was not sent.`,
      });
    }
  });

// ART-4: a transport failure or 5xx after the draft request left. Drafts are private, so
// the worst case of re-issuing is a second unpublished draft — but X has no list endpoint
// to check, and drafts cannot be deleted through the API either.
const DRAFT_AMBIGUITY_GUIDANCE =
  ' The draft may nevertheless have been created — the failure happened after the request ' +
  'was sent, so the outcome is unknown (ART-4). X has no API to list or delete drafts, so ' +
  'this cannot be checked here. Do NOT auto-retry: re-issuing at worst leaves a second ' +
  'private, unpublished draft; ask the user before doing so.';

/** COST-4 for Articles: the URL-rate note, worded for a draft rather than a post. */
const ARTICLE_URL_PRICE_NOTE =
  `The article contains a URL, so this call is counted at the $${URL_POST_USD.toFixed(2)} ` +
  `URL-post rate instead of the $${BASE_POST_USD} base price (COST-4). X publishes no ` +
  'Articles price; the higher rate is assumed so the session budget never under-counts.';

/** COST-4 for Articles: does the title or any block carry something X could price as a URL? */
function articleContainsUrl(input: {
  readonly title?: string;
  readonly blocks?: readonly { readonly text?: string }[];
}): boolean {
  const texts = [input.title ?? '', ...(input.blocks ?? []).map((b) => b.text ?? '')];
  return texts.some((t) => containsUrl(t));
}

/**
 * `x_article_draft_create` — create a private Article draft (docs/03 posts §; ART-1..6).
 * The draft is never public; `x_article_publish` turns it into a post.
 */
export const xArticleDraftCreate = defineTool({
  name: 'x_article_draft_create',
  title: ARTICLE_DRAFT_TITLE,
  description:
    'X (Twitter): create a private Article (long-form) draft — title, text blocks ' +
    '(paragraph, heading, list item, quote; 10,000 weighted chars max), optional cover ' +
    'image. Returns the article_id for x_article_publish. Drafts cannot be edited via the API.',
  policy: 'write:content',
  availability: 'user-only',
  scopes: ['tweet.read', 'tweet.write', 'users.read'],
  // COST-4 / ART-5: the draft is the only call that sees the article text, so a URL in the
  // title or any block counts it at the $0.20 URL rate — erring toward over-counting until X
  // prices Articles. Tolerates a partial input (the docs-gen costClass probe calls cost({})).
  cost: (input) =>
    articleContainsUrl(input)
      ? { class: 'w:post', usd: URL_POST_USD, note: ARTICLE_URL_PRICE_NOTE }
      : { class: 'w:post' },
  annotations: {
    title: ARTICLE_DRAFT_TITLE,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  phase: 3,
  input: articleDraftInput,
  outbound: (input) => {
    const texts = [input.title, ...input.blocks.map((b) => b.text)];
    return { texts, urls: urlsIn(texts), recipients: [] };
  },
  handler: async (input, ctx) => {
    let res: RawSingleResponse<RawArticleDraft>;
    try {
      res = await createArticleDraft(ctx.http, {
        title: input.title,
        blocks: input.blocks.map((b) => ({ text: b.text, type: b.type ?? 'unstyled' })),
        ...(input.cover_media_id !== undefined ? { coverMediaId: input.cover_media_id } : {}),
      });
    } catch (err) {
      if (XError.is(err) && isAmbiguousWriteFailure(err)) {
        throw withAmbiguityGuidance(err, DRAFT_AMBIGUITY_GUIDANCE);
      }
      throw err;
    }
    const articleId = res.data?.id ?? '';
    return {
      data: {
        article_id: articleId,
        title: res.data?.title ?? input.title,
        note: 'The draft is private. Publish it with x_article_publish; X offers no API to edit or list drafts.',
      },
      summary: `Article draft created: ${articleId}`,
    };
  },
});

const ARTICLE_PUBLISH_TITLE = 'Publish article';

// ART-4: an ambiguous publish may have made the article public.
const PUBLISH_AMBIGUITY_GUIDANCE =
  ' The article may nevertheless have been published — the failure happened after the ' +
  'request was sent, so the outcome is unknown (ART-4). Do NOT auto-retry: check the ' +
  "account's own recent posts (x_timeline_user) for the article before re-issuing.";

/**
 * `x_article_publish` — publish an Article draft as a post (docs/03 posts §; ART-3/4/5).
 * A separate tool from the draft create, so the draft can be reviewed on X before it goes
 * public. Both sit in the `write:content` cell: a policy cannot allow only one of them.
 */
export const xArticlePublish = defineTool({
  name: 'x_article_publish',
  title: ARTICLE_PUBLISH_TITLE,
  description:
    'X (Twitter): publish an Article draft by article_id (from x_article_draft_create) — ' +
    'it becomes a public post. Returns the post id + URL.',
  policy: 'write:content',
  availability: 'user-only',
  scopes: ['tweet.read', 'tweet.write', 'users.read'],
  cost: 'w:post',
  annotations: {
    title: ARTICLE_PUBLISH_TITLE,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  phase: 3,
  // X has no endpoint that reads a draft back, so the question can only show the id.
  confirmNote:
    'this makes the whole article public. Its title and text are NOT shown here, only the ' +
    'draft id: read the draft on X before you accept.',
  input: z
    .object({
      article_id: z.string().regex(ARTICLE_ID_RE).describe('The draft to publish.'),
    })
    .strict(),
  handler: async (input, ctx) => {
    let res: RawSingleResponse<RawArticlePublished>;
    try {
      res = await publishArticle(ctx.http, { articleId: input.article_id });
    } catch (err) {
      if (XError.is(err) && err.kind === 'not-found') {
        // ART-3: no such draft for this account (never created, or another account's).
        throw notFoundError(
          `No Article draft ${input.article_id} for this account (ART-3). Check the id ` +
            'returned by x_article_draft_create; drafts cannot be listed through the API.',
          { data: err.data, cause: err },
        );
      }
      if (XError.is(err) && isAmbiguousWriteFailure(err)) {
        throw withAmbiguityGuidance(err, PUBLISH_AMBIGUITY_GUIDANCE);
      }
      throw err;
    }
    const postId = res.data?.post_id ?? '';
    const url = postUrl(postId);
    return {
      data: { article_id: input.article_id, post_id: postId, url },
      summary: `Article published: ${url}`,
    };
  },
});

/** Every tool this module contributes to the registry. */
export const postsTools = [
  xPostGet,
  xPostCreate,
  xPostDelete,
  xPostHideReply,
  xThreadCreate,
  xArticleDraftCreate,
  xArticlePublish,
];
