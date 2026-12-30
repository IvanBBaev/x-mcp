// Error taxonomy — FROZEN CONTRACT (docs/02 §5.5). Owned by T-102; consumed by the
// request pipeline (core/registry, T-115), the HTTP→error mapper (api/errors, T-116),
// and the MCP result adapter (mcp/structured, T-125). Do not add or rename classes
// without a corpus revision — every layer switches on `kind`.
//
// Every error the server surfaces is an `XError` carrying:
//   • kind        — one of the 11 taxonomy classes below
//   • retryable   — may the SAME call succeed again unchanged? (GET auto-retry gate)
//   • fix         — who can act: the calling agent, or the human operator?
//   • message     — plain-language remediation (agent- or operator-directed)
//   • data        — optional structured fields (retry_after_seconds, scope, cell, …)
//
// `core` does no I/O and imports nothing from other layers; this module is dependency-free.

/**
 * The 11 error classes. Stable, exhaustive, switch-friendly.
 *
 * - `auth`       — no/invalid/expired credentials; refresh already failed. (operator)
 * - `scope`      — token lacks the OAuth scope this endpoint needs. (operator)
 * - `forbidden`  — authenticated but not permitted (suspended, protected, blocked). (agent)
 * - `rate-limit` — X rate window exhausted; carries reset_at / retry_after_seconds. (agent)
 * - `budget`     — session credit budget would be exceeded in `hard` mode. (operator)
 * - `billing`    — X account lacks the paid tier / entitlement for this endpoint. (operator)
 * - `policy`     — a local policy cell denies this operation:domain. (operator)
 * - `validation` — arguments failed schema/semantic checks before any API call. (agent)
 * - `not-found`  — the requested resource does not exist / is not visible. (agent)
 * - `api`        — X returned an error we cannot map more specifically. (varies)
 * - `network`    — transport failure (DNS, TLS, timeout, reset) before a response. (agent)
 */
export type ErrorClass =
  | 'auth'
  | 'scope'
  | 'forbidden'
  | 'rate-limit'
  | 'budget'
  | 'billing'
  | 'policy'
  | 'validation'
  | 'not-found'
  | 'api'
  | 'network';

/** Who can remediate: the calling agent (adjust the call) or the human operator (change config). */
export type ErrorFix = 'agent' | 'operator';

/**
 * Optional structured fields. Every field is class-specific and omitted when N/A
 * (exactOptionalPropertyTypes — never set to `undefined`, just leave it out).
 */
export interface XErrorData {
  /** Missing OAuth scope, e.g. `tweet.write`. (kind `scope`) */
  readonly scope?: string;
  /**
   * Every missing OAuth scope X listed in its `missing_scopes` problem field (changelog
   * 2026-12-02), validated to the scope-token charset and capped; `scope` is its first entry.
   * (kind `scope`)
   */
  readonly missing_scopes?: readonly string[];
  /** The credential type X says was sent, from `provided_auth_type`. (kind `auth`, AUTH-17) */
  readonly provided_auth_type?: string;
  /** The credential types the endpoint accepts, from `supported_auth_types`. (kind `auth`) */
  readonly supported_auth_types?: readonly string[];
  /**
   * Where to top up credits — X's `billing_url`, kept only when https on exactly `x.com` or
   * `console.x.com`. (kind `billing`)
   */
  readonly billing_url?: string;
  /** Usage consumed in the cap period, from a usage-capped 429's `used`. (kind `billing`) */
  readonly used?: number;
  /** The usage cap that was hit, from a usage-capped 429's `cap`. (kind `billing`) */
  readonly cap?: number;
  /** Rate-limit window reset, ISO-8601. (kind `rate-limit`) */
  readonly reset_at?: string;
  /** Seconds until a retry is sensible. (kind `rate-limit`) */
  readonly retry_after_seconds?: number;
  /** Denied policy cell `operation:domain`, e.g. `write:dm`. (kind `policy`) */
  readonly cell?: string;
  /** The opt-in package that is not enabled (kind `policy`; Q84, PKG-3). */
  readonly package?: string;
  /** Upstream HTTP status, when the error was derived from a response. */
  readonly http_status?: number;
  /**
   * X's `x-request-id` correlation header (16 hex characters, changelog 2026-12-01) of the
   * response the error was derived from — the value X support asks for. Only a well-formed
   * id is kept. Never on a success result.
   */
  readonly request_id?: string;
  /** X API `title`, passed through verbatim. (kind `api` | `billing` | `forbidden`) */
  readonly platform_title?: string;
  /** X API `detail`, passed through verbatim. */
  readonly platform_detail?: string;
  /**
   * X's machine-readable refusal reason, when the problem type names one — the slug of a
   * `https://api.x.com/2/problems/dm-*` type, e.g. `dm-recipient-not-accepting`. Stable
   * enough to branch on; absent for an unexplained (`about:blank`) refusal.
   */
  readonly refusal?: string;
  /**
   * How an operator-required human confirmation ended without a yes (Q18, docs/07 §24):
   * `declined`, `cancelled`, `timeout`, `unavailable` (the client cannot elicit) or
   * `failed`. (kind `policy`; `cancelled` also on the `network` abort while waiting)
   */
  readonly confirmation?: string;
  /**
   * How an in-session sign-in ended without tokens (Q23, docs/07 §27): `declined`,
   * `cancelled`, `timeout` or `failed`. (kind `auth`; `cancelled` also on the `network`
   * abort while waiting)
   */
  readonly sign_in?: string;
  /** The local write check that refused the call (Q64, docs/07 §33), by its `id`. */
  readonly check?: string;
}

/** Per-class defaults for `retryable`/`fix`. A factory may override either. */
const DEFAULTS: Readonly<Record<ErrorClass, { retryable: boolean; fix: ErrorFix }>> = {
  auth: { retryable: false, fix: 'operator' },
  scope: { retryable: false, fix: 'operator' },
  forbidden: { retryable: false, fix: 'agent' },
  'rate-limit': { retryable: true, fix: 'agent' },
  budget: { retryable: false, fix: 'operator' },
  billing: { retryable: false, fix: 'operator' },
  policy: { retryable: false, fix: 'operator' },
  validation: { retryable: false, fix: 'agent' },
  'not-found': { retryable: false, fix: 'agent' },
  api: { retryable: false, fix: 'agent' },
  network: { retryable: true, fix: 'agent' },
};

export interface XErrorOptions {
  /** Override the class default. */
  readonly retryable?: boolean;
  /** Override the class default. */
  readonly fix?: ErrorFix;
  /** Structured, class-specific fields. */
  readonly data?: XErrorData;
  /** Underlying cause (network stack, parse error). Never surfaced to the agent. */
  readonly cause?: unknown;
}

/**
 * The single error type the whole server throws and renders. Construct via the
 * factories below (they apply the taxonomy defaults) or `new XError(...)` directly.
 */
export class XError extends Error {
  readonly kind: ErrorClass;
  readonly retryable: boolean;
  readonly fix: ErrorFix;
  readonly data: Readonly<XErrorData>;

  constructor(kind: ErrorClass, message: string, opts: XErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'XError';
    this.kind = kind;
    this.retryable = opts.retryable ?? DEFAULTS[kind].retryable;
    this.fix = opts.fix ?? DEFAULTS[kind].fix;
    this.data = opts.data ?? {};
  }

  /** Type guard — errors cross async/catch boundaries as `unknown`. */
  static is(value: unknown): value is XError {
    return value instanceof XError;
  }

  /**
   * The structured payload the MCP adapter renders into a tool error result.
   * Contains only agent-safe fields — `cause` and stack are never included.
   */
  toPayload(): XErrorPayload {
    return {
      error: {
        kind: this.kind,
        message: this.message,
        retryable: this.retryable,
        fix: this.fix,
        ...this.data,
      },
    };
  }
}

/** The wire shape of a rendered error (mcp/structured turns this into an MCP error result). */
export interface XErrorPayload {
  readonly error: {
    readonly kind: ErrorClass;
    readonly message: string;
    readonly retryable: boolean;
    readonly fix: ErrorFix;
  } & XErrorData;
}

// --- Factories -------------------------------------------------------------------
// One per class. They exist so call sites read as remediation, not construction, and
// so the taxonomy defaults are applied uniformly. `message` is always the caller's
// remediation prose; structured fields go through `data`.
//
// NOTE (POL-7 / SEC-F10): for a `policy` denial on a SENSITIVE cell (dm, destructive:*,
// social-graph), the caller MUST pass a message that does NOT name the unlock env var.
// The taxonomy does not enforce this — the policy layer (T-111) owns the message text.

export const authError = (message: string, opts?: XErrorOptions): XError =>
  new XError('auth', message, opts);

export const scopeError = (message: string, opts?: XErrorOptions): XError =>
  new XError('scope', message, opts);

export const forbiddenError = (message: string, opts?: XErrorOptions): XError =>
  new XError('forbidden', message, opts);

export const rateLimitError = (message: string, opts?: XErrorOptions): XError =>
  new XError('rate-limit', message, opts);

export const budgetError = (message: string, opts?: XErrorOptions): XError =>
  new XError('budget', message, opts);

export const billingError = (message: string, opts?: XErrorOptions): XError =>
  new XError('billing', message, opts);

export const policyError = (message: string, opts?: XErrorOptions): XError =>
  new XError('policy', message, opts);

export const validationError = (message: string, opts?: XErrorOptions): XError =>
  new XError('validation', message, opts);

export const notFoundError = (message: string, opts?: XErrorOptions): XError =>
  new XError('not-found', message, opts);

export const apiError = (message: string, opts?: XErrorOptions): XError =>
  new XError('api', message, opts);

export const networkError = (message: string, opts?: XErrorOptions): XError =>
  new XError('network', message, opts);

// --- Unanswered attempts ------------------------------------------------------------------
// Kept outside `data`, which reaches the model: only the budget settlement reads this.

const unansweredAttempts = new WeakSet<XError>();

/** Record that an earlier attempt of the failed request got no answer from X (COST-3). */
export function markUnansweredAttempt(err: XError): void {
  unansweredAttempts.add(err);
}

/** Did any attempt of the request that failed with `err` get no answer from X? */
export function hadUnansweredAttempt(err: XError): boolean {
  return unansweredAttempts.has(err);
}
