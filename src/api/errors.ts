// HTTP → XError mapper (docs/02 §5.5 taxonomy, §6 pipeline; docs/07 DX-F13/REND-2/REND-7,
// DRIFT-2, RATE-2/4/7, COST-6/7 (a usage-capped 429 is billing), AUTH-8, AUTH-17, PAGE-2). Owned by T-116. This module is the single
// place that turns an X API v2 error response into a typed `XError`, and a 200-with-`errors[]`
// batch response into the partial-failure `missing[]` contract. It is PURE: it performs no
// I/O and reads nothing but its arguments (the optional `nowMs` makes the one time-relative
// output — `retry_after_seconds` — deterministic for tests).
//
// What lives HERE vs elsewhere:
//   • `mapHttpError` maps a RESPONSE (a status exists). Transport failures with NO response
//     (DNS/TLS/reset/timeout) map to the `network` class inside api/http (T-114) — never here.
//   • The rate-limit TABLE and preflight refusal live in api/ratelimit (T-115); this module
//     only classifies a 429 that already came back and surfaces its reset window.
//
// Design rules baked in:
//   • DX-F13 — every returned XError carries actionable, agent- or operator-directed
//     remediation prose in `message`; the platform's own `title`/`detail` pass through in
//     `data` (DRIFT-2), never as the primary instruction.
//   • REND-7 — no third-party content and no raw upstream body ever land in a message. An
//     HTML/non-JSON error page is recognised and dropped, never echoed. The `message` text is
//     fixed per class and never interpolates a post/bio/DM string; only OUR own remediation
//     prose plus safe scalar fields (status, reset time, scope name) appear.
//   • REND-6 — the platform prose that DOES pass through (`platform_title`/`platform_detail`)
//     is third-party text and is sanitized and length-capped on ingest exactly like every
//     other third-party string (core/sanitize), because it lands in the tool error the model
//     reads. Only OUR remediation prose is exempt — this codebase authors it, so there is
//     nothing to strip and clipping it would destroy the DX-F13 instructions.
//   • Structured problem fields (X changelog 2026-12-02) — `missing_scopes`,
//     `provided_auth_type`/`supported_auth_types`, `billing_url` and `used`/`cap` are read
//     only when they are well-formed (a token charset, https on an exact x.com host, counts)
//     and capped in count; anything else is dropped, never echoed.
//   • REND-2 — a batch/single lookup that partially fails (HTTP 200 with an `errors[]` array)
//     is NOT an error: `renderMissing` (core/render) turns it into the `missing[]` list so the
//     tool can render found items + why the rest are absent.

import {
  apiError,
  authError,
  billingError,
  forbiddenError,
  notFoundError,
  rateLimitError,
  scopeError,
  type XError,
  type XErrorData,
} from '../core/errors.js';
import { pageTokenError } from '../core/paginate.js';
import { sanitizePlatformText } from '../core/sanitize.js';

// --- Public input types ----------------------------------------------------------

/**
 * A header source. Accepts either a WHATWG `Headers`-like object (a real `Response.headers`)
 * or a plain, case-insensitive record (what a JSON fixture deserialises to). Lookups are
 * always case-insensitive; an array value takes its first element.
 */
export type HeaderSource =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | number | readonly string[] | undefined>>;

// --- Partial-failure (REND-2) contract -------------------------------------------

// The `Missing` / `MissingReason` shapes are the single canonical partial-failure contract,
// defined in core/render-shapes.ts and shared with the batch renderers (core/render, T-117).
// Re-exported here so error-mapping callers can keep importing them from this module (INT-4).
export type { Missing, MissingReason } from '../core/render-shapes.js';

// --- Small, total helpers (no throwing) ------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toFiniteNumber(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text.trim());
  return Number.isFinite(n) ? n : undefined;
}

/** Case-insensitive header read that works for both `Headers` and a plain record. */
function readHeader(headers: HeaderSource, name: string): string | undefined {
  const maybeGet = (headers as { get?: unknown }).get;
  if (typeof maybeGet === 'function') {
    const value = (headers as { get(name: string): string | null }).get(name);
    return value === null ? undefined : value;
  }
  const record = headers as Record<string, string | number | readonly string[] | undefined>;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = record[key];
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (Array.isArray(value)) {
      const first: unknown = value[0];
      return typeof first === 'string' ? first : undefined;
    }
    return undefined;
  }
  return undefined;
}

// --- Problem-body parsing --------------------------------------------------------

/**
 * The fields we care about from an X v2 error body, normalised across the RFC-7807 problem
 * shape (`{title, detail, type}` at top level) and the legacy `{errors:[{message,code}]}`
 * shape. Values are `undefined` when absent (never partially-typed).
 *
 * REND-6: every string in here is SANITIZED — `parseProblem` is the single point at which
 * platform prose is lifted off the wire, so the rest of the module can treat these three
 * fields as safe by construction.
 */
interface ParsedProblem {
  readonly title: string | undefined;
  readonly detail: string | undefined;
  readonly type: string | undefined;
}

function parseProblem(body: unknown): ParsedProblem {
  const obj = asRecord(body);
  if (obj === undefined) {
    // A string body (HTML error page, truncated JSON) or a non-object: nothing safe to read.
    return { title: undefined, detail: undefined, type: undefined };
  }
  let title = asString(obj['title']);
  let detail = asString(obj['detail']);
  const type = asString(obj['type']);

  const errors = obj['errors'];
  if (Array.isArray(errors) && errors.length > 0) {
    const first = asRecord(errors[0]);
    if (first !== undefined) {
      title = title ?? asString(first['title']) ?? asString(first['message']);
      detail = detail ?? asString(first['detail']) ?? asString(first['message']);
    }
  }
  // REND-6/REND-7: `title`/`detail` are surfaced to the agent verbatim in `platform_title` /
  // `platform_detail` (DRIFT-2), so they get the SAME strip-and-cap every third-party string
  // on a success path gets — the error payload is not an exemption from docs/04 §5, it is
  // just the one path that never passes a compactor. Sanitizing HERE rather than in the two
  // `data` builders means a future builder cannot forget it, and the classifiers below
  // benefit too: a zero-width character can no longer be used to break up `scope` or
  // `not enrolled` and steer a response into the wrong error class. `type` is a platform
  // URI that never reaches the agent, but it is wire text like the others and reads cleaner
  // sanitized than carved out by exception.
  return {
    title: sanitizePlatformText(title),
    detail: sanitizePlatformText(detail),
    type: sanitizePlatformText(type),
  };
}

function haystack(problem: ParsedProblem): string {
  return `${problem.title ?? ''} ${problem.detail ?? ''} ${problem.type ?? ''}`.toLowerCase();
}

/** The token lacks an OAuth scope the endpoint requires (401/403 with a scope signal). */
function looksLikeScope(problem: ParsedProblem): boolean {
  const hay = haystack(problem);
  return (
    /scope/.test(problem.type ?? '') ||
    /\bscopes?\b/.test(hay) ||
    hay.includes('oauth1-permissions')
  );
}

/**
 * The endpoint does not accept this credential TYPE (AUTH-17). Some v2 endpoints take only an
 * app-only bearer (`GET /2/tweets/counts/all`, `GET /2/usage/tweets`) and some only a user
 * context (`GET /2/users/search`, `GET /2/users/me`) — OpenAPI 2.174 `security` blocks,
 * fact-checked 2026-11-15 (docs/reviews/12). X answers a mismatch with an
 * `unsupported-authentication` problem ("Supported authentication types are [...]"). It is
 * neither a missing scope nor a refusal of the target, so it gets its own operator remediation.
 */
function looksLikeUnsupportedAuth(problem: ParsedProblem): boolean {
  if (/unsupported-authentication/.test(problem.type ?? '')) return true;
  return /\b(unsupported authentication|supported authentication types?)\b/.test(haystack(problem));
}

const UNSUPPORTED_AUTH_MESSAGE =
  'X refused the credential TYPE for this endpoint, not the request itself (AUTH-17): some ' +
  'endpoints accept only an app-only bearer token (full-archive counts, usage) and others only ' +
  'a user-context token (user search, `me`). This server uses one credential per process, so ' +
  'retrying will not help. Run a process with the credential the endpoint needs ' +
  '(`X_MCP_AUTH_MODE=app-only` + `X_MCP_BEARER_TOKEN` for app-only endpoints, the default ' +
  '`oauth2` mode for user-context ones); see `platform_detail` for the types X accepts.';

/**
 * A billing/entitlement rejection — out of prepaid credit, or the account lacks the required
 * product/access level (COST-6/7). Credit exhaustion is documented as a `402` with problem
 * type `.../credits-depleted` carrying a `billing_url` (docs.x.com response-codes-and-errors,
 * changelog 2026-12-02); a 402 maps to billing on its status alone. On a 403 detection stays a
 * conservative type + keyword set that keeps clear of the phrases genuine `forbidden`
 * refusals use (suspended/protected/blocked/duplicate). No live body has been captured yet
 * (H2).
 */
function looksLikeBilling(problem: ParsedProblem): boolean {
  const type = problem.type ?? '';
  if (
    /usage-capped|not-enrolled|payment-required|client-not-enrolled|credits-depleted/.test(type)
  ) {
    return true;
  }
  const hay = haystack(problem);
  return /\b(credit|credits|entitlement|entitled|not enrolled|enrollment|access level|payment required|out of credit|usage cap|usage limit|monthly (post )?cap|quota exceeded|billing)\b/.test(
    hay,
  );
}

/**
 * The platform's monthly usage cap (COST-7) — X answers it with a 429 whose problem type is
 * `usage-capped` (title `UsageCapExceeded`). Narrower than {@link looksLikeBilling} on purpose:
 * an ordinary 429 must stay `rate-limit`, so only the cap's own markers count here.
 */
function looksLikeUsageCap(problem: ParsedProblem): boolean {
  if (/usage-capped/.test(problem.type ?? '')) return true;
  return /\b(usagecapexceeded|usage cap|monthly (product |post )?cap)\b/.test(haystack(problem));
}

// --- Structured problem fields (X changelog 2026-12-02) --------------------------

/** The OAuth scope-token charset (`tweet.write`, `offline.access`), anchored. */
const SCOPE_TOKEN = /^[a-z]+(?:\.[a-z]+)+$/;
/** At most this many `missing_scopes` entries are kept (X has ~20 scopes in all). */
const MAX_MISSING_SCOPES = 16;
/** At most this many `supported_auth_types` entries are kept. */
const MAX_AUTH_TYPES = 8;
/** At most this many array entries are inspected, however long the array X sent. */
const MAX_INSPECTED = 64;
/** A credential-type label (`OAuth2UserToken`, `OAuth 2.0 Application-Only`), anchored. */
const AUTH_TYPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,47}$/;
/** The longest `billing_url` that is kept. */
const MAX_BILLING_URL = 200;
/**
 * The exact hosts a `billing_url` may name — X's apex and its Developer Console (documented
 * value `https://console.x.com`). Exact matches only: no suffix rule, so neither
 * `evil-x.com` nor an arbitrary `*.x.com` label passes.
 */
const BILLING_HOSTS: ReadonlySet<string> = new Set(['x.com', 'console.x.com']);

/**
 * The entries of `value` that match `token`, deduplicated, in order, at most `max` of them.
 * Anything that is not an array, and every entry that is not a matching string, is dropped:
 * these fields are wire text, so only a closed charset passes, never free-form prose.
 */
function tokenList(value: unknown, token: RegExp, max: number): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value.slice(0, MAX_INSPECTED)) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!token.test(trimmed) || out.includes(trimmed)) continue;
    out.push(trimmed);
    if (out.length === max) break;
  }
  return out.length > 0 ? out : undefined;
}

/** The well-formed `missing_scopes` X listed on a missing-scopes problem, if any. */
function missingScopesOf(body: unknown): readonly string[] | undefined {
  return tokenList(asRecord(body)?.['missing_scopes'], SCOPE_TOKEN, MAX_MISSING_SCOPES);
}

/** `provided_auth_type` / `supported_auth_types` of an unsupported-authentication problem. */
function authTypeData(body: unknown): Partial<XErrorData> {
  const obj = asRecord(body);
  const provided = asString(obj?.['provided_auth_type'])?.trim();
  const supported = tokenList(obj?.['supported_auth_types'], AUTH_TYPE_TOKEN, MAX_AUTH_TYPES);
  return {
    ...(provided !== undefined && AUTH_TYPE_TOKEN.test(provided)
      ? { provided_auth_type: provided }
      : {}),
    ...(supported !== undefined ? { supported_auth_types: supported } : {}),
  };
}

/**
 * X's `billing_url`, kept only when it parses (WHATWG `URL`) as https on one of the exact
 * {@link BILLING_HOSTS}, with no credentials or port. Anything else — another scheme, another
 * host, a lookalike such as `x.com.evil.example` or `evil-x.com`, a userinfo trick such as
 * `https://console.x.com@evil.example`, control characters — is dropped, so the error can
 * never point the operator at a foreign page.
 */
function billingUrlOf(body: unknown): string | undefined {
  const raw = asString(asRecord(body)?.['billing_url']);
  if (raw === undefined || raw.length > MAX_BILLING_URL || !/^[\x21-\x7e]+$/.test(raw)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== 'https:' ||
    !BILLING_HOSTS.has(url.hostname.toLowerCase()) ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== ''
  ) {
    return undefined;
  }
  return url.href;
}

/** A non-negative safe-integer count (finite by construction), or `undefined`. */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** `used` / `cap` of a usage-capped 429 (non-negative safe integers only). */
function usageCapData(body: unknown): Partial<XErrorData> {
  const obj = asRecord(body);
  const used = countOf(obj?.['used']);
  const cap = countOf(obj?.['cap']);
  return {
    ...(used !== undefined ? { used } : {}),
    ...(cap !== undefined ? { cap } : {}),
  };
}

/** The billing `data`: the base fields plus a well-formed `billing_url`. */
function billingData(data: XErrorData, body: unknown): XErrorData {
  const billingUrl = billingUrlOf(body);
  return billingUrl !== undefined ? { ...data, billing_url: billingUrl } : data;
}

/**
 * Best-effort scope name (e.g. `tweet.write`) from the detail — the fallback when X sent no
 * well-formed `missing_scopes` array.
 */
function extractScope(problem: ParsedProblem): string | undefined {
  const match = /\b([a-z]+(?:\.[a-z]+)+)\b/.exec(problem.detail ?? '');
  return match?.[1];
}

/** The request-cursor parameter names the v2 endpoints take (`pagination_token`, `next_token`). */
const CURSOR_PARAM = /\b(?:pagination_token|next_token)\b/;

/**
 * A 400 that rejects the pagination cursor (PAGE-2). X's invalid-request body names the
 * offending parameter per entry in `errors[]` — as a `parameters` key and in the `message`
 * ("The `pagination_token` query parameter value [...] is not valid"). Every entry is
 * checked, not only the first, because a request can fail on several parameters at once and
 * the cursor is the one the agent can fix by restarting. The raw entry text is only matched
 * against our own parameter names here; it never reaches the error message.
 */
function rejectsPageToken(body: unknown): boolean {
  const errors = asRecord(body)?.['errors'];
  if (!Array.isArray(errors)) return false;
  return errors.some((raw) => {
    const entry = asRecord(raw);
    if (entry === undefined) return false;
    const params = asRecord(entry['parameters']);
    if (params !== undefined && Object.keys(params).some((key) => CURSOR_PARAM.test(key))) {
      return true;
    }
    return CURSOR_PARAM.test(asString(entry['message']) ?? '');
  });
}

function looksLikeHtml(body: unknown, headers: HeaderSource): boolean {
  if (typeof body !== 'string') return false;
  const contentType = (readHeader(headers, 'content-type') ?? '').toLowerCase();
  if (contentType.includes('html')) return true;
  const head = body.trimStart().slice(0, 14).toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<');
}

// --- data builders (exactOptionalPropertyTypes-safe: never write `undefined`) -----

function baseData(status: number, problem: ParsedProblem): XErrorData {
  return {
    http_status: status,
    ...(problem.title !== undefined ? { platform_title: problem.title } : {}),
    ...(problem.detail !== undefined ? { platform_detail: problem.detail } : {}),
  };
}

// --- The mapper ------------------------------------------------------------------

/**
 * Map an X API v2 error RESPONSE to a typed `XError`.
 *
 * @param status  HTTP status of the response (expected ≥ 400).
 * @param headers Response headers (`Headers` or a case-insensitive record).
 * @param body    Parsed JSON body, OR a raw string when the body was non-JSON (HTML/truncated).
 * @param nowMs   Epoch millis used only to turn a rate-limit reset into `retry_after_seconds`;
 *                defaults to `Date.now()`. Pass a fixed value in tests for determinism.
 */
export function mapHttpError(
  status: number,
  headers: HeaderSource,
  body: unknown,
  nowMs: number = Date.now(),
): XError {
  const problem = parseProblem(body);
  const data = baseData(status, problem);

  // COST-9: X's OpenAPI document names this problem without a status, so the type decides alone:
  // as a 429 it would otherwise read as a rate limit to wait out, as a 403 as a refused target.
  if (/\/problems\/spend-cap-reached\/?$/.test(problem.type ?? '')) {
    return billingError(SPEND_CAP_MESSAGE, { data: billingData(data, body) });
  }

  if (status === 429) {
    // COST-7: the monthly usage cap also answers 429, but no rate-limit window will lift it —
    // waiting for `x-rate-limit-reset` and retrying only burns calls against the same cap.
    if (looksLikeUsageCap(problem)) {
      return billingError(USAGE_CAP_MESSAGE, { data: { ...data, ...usageCapData(body) } });
    }
    return mapRateLimit(status, headers, problem, nowMs);
  }

  if (status === 402) {
    return billingError(BILLING_MESSAGE, { data: billingData(data, body) });
  }

  if (status === 401) {
    if (looksLikeUnsupportedAuth(problem)) return mapUnsupportedAuth(data, body);
    if (looksLikeScope(problem)) return mapScope(problem, data, body);
    return authError(
      'The X API rejected the request credentials as missing, invalid, or expired, and an ' +
        'automatic token refresh did not recover (AUTH-8). Re-authorize by running ' +
        '`npx x-mcp-ai authorize`, then retry.',
      { data },
    );
  }

  if (status === 403) {
    // Checked first: a typed DM refusal is the platform naming the cause outright, so no
    // keyword heuristic below may reclassify it (a `detail` mentioning "verified" or
    // "access" must not turn a recipient-side refusal into `billing`).
    const dmRefusal = dmRefusalOf(problem);
    if (dmRefusal !== undefined) return mapDmRefusal(dmRefusal, data);
    if (looksLikeUnsupportedAuth(problem)) return mapUnsupportedAuth(data, body);
    if (looksLikeScope(problem)) return mapScope(problem, data, body);
    if (looksLikeBilling(problem)) {
      return billingError(BILLING_MESSAGE, { data: billingData(data, body) });
    }
    return forbiddenError(
      'X refused this specific action. Typical causes: the target is suspended, protected, ' +
        'or blocked, or a write duplicates existing content — the action will not succeed as ' +
        'issued. Adjust the target or arguments; see `platform_detail` for the reason X gave. ' +
        '(A platform refusal, distinct from an unexpected `api` error — DRIFT-2.)',
      { data },
    );
  }

  if (status === 404) {
    return notFoundError(
      'The requested resource does not exist or is not visible with the current credentials. ' +
        'Check the id or handle and retry; the same call will not succeed unless the resource ' +
        'becomes available.',
      { data },
    );
  }

  // PAGE-2: a stale or bad cursor is agent-fixable (restart from the first page), so it is a
  // `validation` error — the one API-returned 400 that is not left to degrade to `api`.
  if (status === 400 && rejectsPageToken(body)) {
    return pageTokenError({ data });
  }

  // Everything else (5xx, and any unmapped 4xx) → `api` (DRIFT-2). A 5xx is often transient,
  // so it is retryable — the GET-retry-once gate (NET-3) lives in api/http and honours method.
  const retryable = status >= 500;
  if (looksLikeHtml(body, headers)) {
    // REND-7 / NET-1: recognise the HTML error page (Cloudflare/gateway 502) and DROP it —
    // the raw markup is never placed in the message or in `platform_detail`.
    return apiError(
      `X or an upstream gateway returned a non-JSON HTML error page with HTTP ${status}. This ` +
        `is usually a transient gateway problem; ${
          retryable ? 'an idempotent read may retry once after a short backoff' : 'do not retry'
        }. The raw HTML page is intentionally omitted (REND-7).`,
      { retryable, data: { http_status: status } },
    );
  }
  return apiError(
    `X returned an error (HTTP ${status}) that this server could not map to a specific cause. ` +
      `See \`platform_title\`/\`platform_detail\` for what X reported${
        retryable ? '; a 5xx is often transient, so a single retry may succeed' : ''
      }.`,
    { retryable, data },
  );
}

const BILLING_MESSAGE =
  'X rejected the call for a billing or entitlement reason: out of prepaid credit, or the ' +
  'account lacks the required product / access level for this endpoint (COST-6). This is NOT ' +
  'the local session budget — add credit or enable the entitlement on the X developer ' +
  'account, then retry.';

const SPEND_CAP_MESSAGE =
  'The X developer account reached the spending cap set for it in the Developer Console ' +
  '(COST-9) — a platform limit, NOT the local session budget and NOT a rate-limit window, so ' +
  'retrying will not help. The account owner has to raise the cap in the console, or wait ' +
  'until it renews.';

const USAGE_CAP_MESSAGE =
  'X refused the call because the account hit its monthly usage cap (COST-7) — a platform ' +
  'limit, NOT the local session budget and NOT a rate-limit window, so waiting a few minutes ' +
  'and retrying will not help. See `platform_detail` for the cap X reported. The cap lifts ' +
  'when the monthly usage period renews, or sooner if the operator raises it on the X ' +
  'developer account.';

/**
 * The `dm-*` slug of a typed DM refusal (X API changelog 2026-10-26). DM sends still answer
 * HTTP 403, but the problem `type` now names the refusal with a URI under
 * `https://api.x.com/2/problems/dm-…`; an unexplained refusal keeps `about:blank`.
 */
function dmRefusalOf(problem: ParsedProblem): string | undefined {
  return /\/problems\/(dm-[a-z0-9-]+)\/?$/.exec(problem.type ?? '')?.[1];
}

/** Refusal slugs that mean the target itself is gone or invisible — `not-found`, not `forbidden`. */
const DM_NOT_FOUND = new Set([
  'dm-not-found',
  'dm-conversation-not-found',
  'dm-recipient-not-found',
  'dm-participant-not-found',
]);

/** Refusal slugs the agent fixes by changing the message itself (content / arguments). */
const DM_CONTENT =
  /^dm-(?:bad-[a-z-]+|text-empty|text-too-long|unsupported-message|duplicate|conversation-name-too-long|too-few-participants|too-many-participants)$/;

/**
 * Map a typed DM refusal to the class and remediation its cause calls for. The slug rides
 * along as `data.refusal` so an agent can branch on it without parsing prose; `detail`
 * stays in `platform_detail` as X worded it.
 */
function mapDmRefusal(refusal: string, base: XErrorData): XError {
  const data: XErrorData = { ...base, refusal };
  const tag = `(\`${refusal}\`; see \`platform_detail\`.)`;
  if (DM_NOT_FOUND.has(refusal)) {
    return notFoundError(
      `The DM recipient, participant or conversation does not exist or is not visible to ` +
        `this account. Check the id and retry. ${tag}`,
      { data },
    );
  }
  if (refusal === 'dm-rate-limited') {
    return rateLimitError(
      `X is throttling direct messages from this account. Wait before sending more; a DM ` +
        `send is a write and must not auto-retry (RATE-5). ${tag}`,
      { data },
    );
  }
  if (DM_CONTENT.test(refusal)) {
    return forbiddenError(
      `X refused the direct message because of its content or arguments (text, media, ` +
        `attachment, URL or participant list). Fix the message and send again. ${tag}`,
      { data },
    );
  }
  if (refusal.startsWith('dm-safety-')) {
    return forbiddenError(
      `X's safety systems refused this direct message. Do not resend or reword it to get ` +
        `around the refusal. ${tag}`,
      { data },
    );
  }
  if (refusal.startsWith('dm-sender-')) {
    return forbiddenError(
      `The authenticated account may not send this direct message (for example its DMs are ` +
        `closed, it is read-only, unverified or needs a phone number, or it blocks the ` +
        `recipient). Only the account owner can change that on X; resending will not help. ${tag}`,
      { data, fix: 'operator' },
    );
  }
  if (refusal.startsWith('dm-recipient-') || refusal.startsWith('dm-participant-')) {
    return forbiddenError(
      `The recipient cannot or will not receive this direct message (they block the sender, ` +
        `do not accept DMs from this account, or are unavailable). Resending will not help; ` +
        `reach them another way. ${tag}`,
      { data },
    );
  }
  return forbiddenError(
    `X refused this direct message. Resending it unchanged will not succeed. ${tag}`,
    { data },
  );
}

function mapScope(problem: ParsedProblem, data: XErrorData, body: unknown): XError {
  // X's structured `missing_scopes` wins over the regex on the detail (changelog 2026-12-02).
  const structured = missingScopesOf(body);
  const fallback = structured === undefined ? extractScope(problem) : undefined;
  const scopes = structured ?? (fallback !== undefined ? [fallback] : undefined);
  const scopedData: XErrorData =
    structured?.[0] !== undefined
      ? { ...data, scope: structured[0], missing_scopes: structured }
      : fallback !== undefined
        ? { ...data, scope: fallback }
        : data;
  // Only validated scope tokens reach the message (SCOPE_TOKEN), never X's prose.
  const named = scopes !== undefined ? ` (${scopes.map((s) => `\`${s}\``).join(', ')})` : '';
  return scopeError(
    `The access token is missing an OAuth scope this endpoint requires${named}. Re-authorize ` +
      'with the needed scopes (run `npx x-mcp-ai authorize`) and retry.',
    { data: scopedData },
  );
}

function mapUnsupportedAuth(data: XErrorData, body: unknown): XError {
  return authError(UNSUPPORTED_AUTH_MESSAGE, { data: { ...data, ...authTypeData(body) } });
}

function mapRateLimit(
  status: number,
  headers: HeaderSource,
  problem: ParsedProblem,
  nowMs: number,
): XError {
  const nowSec = Math.floor(nowMs / 1000);
  const resetEpoch = toFiniteNumber(readHeader(headers, 'x-rate-limit-reset'));
  const retryAfter = toFiniteNumber(readHeader(headers, 'retry-after'));

  // RATE-7: when both a relative `retry-after` and an absolute `x-rate-limit-reset` are present
  // and disagree, the LATER time wins (conservative). RATE-4: neither header → no window fields.
  const candidates: number[] = [];
  if (resetEpoch !== undefined) candidates.push(resetEpoch);
  if (retryAfter !== undefined) candidates.push(nowSec + retryAfter);

  let resetAtIso: string | undefined;
  let retryAfterSeconds: number | undefined;
  if (candidates.length > 0) {
    const chosen = Math.max(...candidates);
    resetAtIso = new Date(chosen * 1000).toISOString();
    retryAfterSeconds = Math.max(0, chosen - nowSec);
  }

  const data: XErrorData = {
    http_status: status,
    ...(resetAtIso !== undefined ? { reset_at: resetAtIso } : {}),
    ...(retryAfterSeconds !== undefined ? { retry_after_seconds: retryAfterSeconds } : {}),
    ...(problem.title !== undefined ? { platform_title: problem.title } : {}),
    ...(problem.detail !== undefined ? { platform_detail: problem.detail } : {}),
  };

  const when =
    resetAtIso !== undefined
      ? ` Wait until the window resets at ${resetAtIso} (~${retryAfterSeconds}s) before retrying.`
      : ' Retry after a short backoff.';
  return rateLimitError(
    `The X rate-limit window for this endpoint is exhausted.${when} Idempotent reads may retry ` +
      'once when the reset is imminent; writes must not auto-retry (RATE-5).',
    { data },
  );
}
