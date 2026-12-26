// The stderr log layer (docs/04-security.md §6, docs/02 §9; docs/07 §26 LOG-*). `core` does
// no I/O: this module decides WHAT a line says and WHETHER it is written, and hands the
// finished line to an injected {@link LogSink} (core/ports). The composition root wires the
// sink to `process.stderr` — stdout is the MCP wire and never sees a log line at any level.
// The caller supplies the clock, the same convention `core/timebounds.ts` uses for `now`, so
// formatting stays deterministic under test.
//
// Every line is single-line JSON, `{"ts","level","msg", ...fields}` in that key order. Two
// kinds exist:
//   • notices — the startup and runtime warnings the server has always printed (CFG-6/8/9,
//     AUTH-12, PLAT-2, the audit and confirm notices), now with a severity;
//   • request lines — one per X HTTP request (api/http, the OAuth token endpoint, the
//     `authorize`/`revoke` exchanges): method, a route TEMPLATE, status and latency at
//     `info`; attempt, bucket, rate-limit state and X's request id on top at `debug`.
// The CFG-5 `x-mcp-ai: fatal:` startup line stays plain text and does not go through here.
//
// Privacy rules (§6), in order of strength:
//   1. Lines are never built from secrets or third-party content. A request line carries a
//      route template — every variable path segment becomes `:id`, and the segment after
//      `username` becomes `:username` — never the query string, a body, a header or a
//      token. Errors are reduced to their taxonomy kind, constructor name and system code
//      (`sanitizeErrorForLog`); a free-form error message is never logged, because an undici
//      error can embed the outbound request (and its `Authorization` header) and an X error
//      can quote third-party text.
//   2. Defence in depth: every string that does reach a line passes `redactSecrets` — the
//      expanded §6 pattern set plus the exact secrets the composition root knows about.
//   3. A failing format or sink never throws into the caller: logging cannot fail a tool call.

import type { LogLevel } from './config.js';
import type { Clock, LogSink } from './ports.js';

/** Severity of a single line. `X_MCP_LOG_LEVEL` is the threshold that filters them. */
export type LogSeverity = 'error' | 'warn' | 'info' | 'debug';

/** A line's extra fields. `undefined` values are dropped; strings are redacted. */
export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;

/**
 * The lowest severity each threshold still writes. `silent` writes none of them; only the
 * startup security warnings ({@link Logger.security}) ignore the threshold.
 */
const SEVERITY_RANK: Readonly<Record<LogSeverity, number>> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};
const THRESHOLD_RANK: Readonly<Record<LogLevel, number>> = {
  silent: -1,
  error: 0,
  info: 2,
  debug: 3,
};

/**
 * Whether `threshold` writes a line of `severity`: `silent` nothing, `error` only errors,
 * `info` errors, warnings and info lines, `debug` everything.
 */
export function shouldLog(threshold: LogLevel, severity: LogSeverity): boolean {
  return SEVERITY_RANK[severity] <= THRESHOLD_RANK[threshold];
}

// --- Redaction (defence in depth, §6 F11) ------------------------------------------------

const REDACTED = '[redacted]';

/** Longest string field kept on a line; longer values are cut (a line stays bounded). */
export const MAX_FIELD_CHARS = 2_000;

/** Exact secrets shorter than this are not substituted — they would shred ordinary text. */
const MIN_KNOWN_SECRET_CHARS = 8;

// The credential parameter names of §6: OAuth 2.0 (`access_token`, `refresh_token`, `code`,
// `code_verifier`, `client_secret`, the revoke form's `token`), OAuth 1.0a (`oauth_token`,
// `oauth_token_secret`, `oauth_signature`, `oauth_verifier`) and the env names that carry a
// secret. Longest alternatives first, so `oauth_token_secret` is not cut at `oauth_token`.
const SECRET_KEYS =
  'x_mcp_bearer_token|x_mcp_client_secret|oauth_token_secret|oauth_signature|oauth_verifier|' +
  'oauth_token|code_verifier|refresh_token|access_token|client_secret|bearer_token|' +
  'id_token|password|token|code';

/**
 * `Bearer …` / `Basic …` credentials in an Authorization value. At least 8 credential
 * characters, so prose such as "bearer token" survives.
 */
const AUTH_SCHEME_RE = /\b(Bearer|Basic)(\s+|%20|\+)[A-Za-z0-9._~+/=%-]{8,}/gi;

/**
 * `key=value` in a query or form, including the URL-encoded (`%3D`) and double-encoded
 * (`%253D`) separators and a quoted OAuth1 header value (`oauth_signature="…"`). The key may
 * follow a percent-encoded delimiter (`%26`, `%253F`, …) as well as a plain one.
 */
const KEY_VALUE_RE = new RegExp(
  `(^|%(?:25)?[0-9A-Fa-f]{2}|[^A-Za-z0-9_])(${SECRET_KEYS})(=|%3D|%253D)(["']|%22)?[^&\\s"',;]+`,
  'gi',
);

/** `"key":"value"` and `"key": "value"` in a JSON fragment. */
const JSON_PAIR_RE = new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*)"[^"]*"`, 'gi');

/** The shape of an X app-only bearer token: a long run of leading `A`s, then the token. */
const APP_BEARER_RE = /A{20,}[A-Za-z0-9%._~+/=-]*/g;

/**
 * Remove credential material from `text`: every exact `secrets` entry (at least 8 characters),
 * `Bearer`/`Basic` credentials, the §6 credential parameters as `key=value` (plain, `%3D` and
 * `%253D` forms) and as JSON pairs, and anything shaped like an X app-only bearer token. The
 * key names stay, so a redacted line still says WHAT was removed.
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < MIN_KNOWN_SECRET_CHARS) continue;
    out = out.split(secret).join(REDACTED);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join(REDACTED);
  }
  return out
    .replace(AUTH_SCHEME_RE, `$1 ${REDACTED}`)
    .replace(KEY_VALUE_RE, `$1$2$3${REDACTED}`)
    .replace(JSON_PAIR_RE, `$1"${REDACTED}"`)
    .replace(APP_BEARER_RE, REDACTED);
}

// --- Error-object sanitising (§6) --------------------------------------------------------

/** The only parts of an error a line may carry. */
export interface SanitizedError {
  /** The `XError` taxonomy kind (`network`, `auth`, …). */
  readonly error_kind?: string;
  /** The constructor name of a non-`XError` (`TypeError`, `DOMException`, …). */
  readonly error_name?: string;
  /** A system error code from the error or its cause chain (`ECONNREFUSED`, …). */
  readonly error_code?: string;
}

const KIND_RE = /^[a-z][a-z-]{0,31}$/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const MAX_CAUSE_DEPTH = 4;

function ownString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' ? field : undefined;
}

/**
 * Reduce an error to fields that cannot carry a secret or third-party text: the `XError`
 * kind, the constructor name of anything else, and the first well-formed system code found
 * on the error or its `cause` chain. Messages, stacks, headers, request options and bodies
 * are dropped, never stripped piecemeal — an undici error can embed the outbound request,
 * Authorization header included, and an X error message can quote a handle.
 */
export function sanitizeErrorForLog(err: unknown): SanitizedError {
  if (typeof err !== 'object' || err === null) return {};
  const out: { error_kind?: string; error_name?: string; error_code?: string } = {};
  const kind = ownString(err, 'kind');
  const isXError = (err as { name?: unknown }).name === 'XError';
  if (isXError && kind !== undefined && KIND_RE.test(kind)) out.error_kind = kind;
  else {
    const name = ownString(err, 'name');
    if (name !== undefined && NAME_RE.test(name)) out.error_name = name;
  }
  let cursor: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cursor !== undefined; depth += 1) {
    const code = ownString(cursor, 'code');
    if (code !== undefined && CODE_RE.test(code)) {
      out.error_code = code;
      break;
    }
    cursor =
      typeof cursor === 'object' && cursor !== null
        ? (cursor as { cause?: unknown }).cause
        : undefined;
  }
  return out;
}

// --- Route templates ---------------------------------------------------------------------

/**
 * Every literal segment of an X API v2 route this server calls (src/api/endpoints, the OAuth
 * token and revoke endpoints). A segment outside this set is a value and becomes `:id`, so a
 * route added later degrades to a safe template rather than leaking what it carries.
 */
const ROUTE_LITERALS: ReadonlySet<string> = new Set([
  '2',
  'all',
  'append',
  'articles',
  'blocking',
  'bookmarks',
  'by',
  'counts',
  'dm_conversations',
  'dm_events',
  'draft',
  'finalize',
  'folders',
  'followed_lists',
  'followers',
  'following',
  'hidden',
  'initialize',
  'likes',
  'lists',
  'me',
  'media',
  'members',
  'mentions',
  'messages',
  'metadata',
  'muting',
  'news',
  'oauth2',
  'owned_lists',
  'pinned_lists',
  'publish',
  'recent',
  'retweets',
  'reverse_chronological',
  'revoke',
  'search',
  'timelines',
  'token',
  'tweets',
  'upload',
  'usage',
  'username',
  'users',
  'with',
]);

/**
 * The loggable form of a request path: the query string and fragment are dropped, the
 * segment after `username` becomes `:username` (a handle is third-party text, and it can be
 * any word, even one that is also a route literal), every other segment outside the route
 * literals becomes `:id`. `/2/users/by/username/jack?user.fields=…` →
 * `/2/users/by/username/:username`; `/2/users/42/likes/7` → `/2/users/:id/likes/:id`.
 */
export function routeTemplate(path: string): string {
  const cut = path.search(/[?#]/);
  const bare = cut === -1 ? path : path.slice(0, cut);
  const segments = bare.split('/');
  return segments
    .map((segment, index) => {
      if (segment === '') return segment;
      if (index > 0 && segments[index - 1] === 'username') return ':username';
      return ROUTE_LITERALS.has(segment) ? segment : ':id';
    })
    .join('/');
}

// --- Line formatting ---------------------------------------------------------------------

const RESERVED_KEYS: ReadonlySet<string> = new Set(['ts', 'level', 'msg']);
const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

function cleanString(value: string, secrets: readonly string[]): string {
  const redacted = redactSecrets(value, secrets);
  return redacted.length > MAX_FIELD_CHARS ? `${redacted.slice(0, MAX_FIELD_CHARS)}…` : redacted;
}

/**
 * Render one single-line JSON record for stderr: `{"ts","level","msg", ...fields}`, in that
 * key order, with no trailing newline (the sink appends one). `msg` and every string field
 * are redacted ({@link redactSecrets}) and bounded; a field with a reserved or malformed key
 * is dropped, as is an `undefined` value. JSON escaping keeps the record on one line.
 */
export function formatLogLine(
  level: LogSeverity,
  msg: string,
  ts: string,
  fields: LogFields = {},
  secrets: readonly string[] = [],
): string {
  const record: Record<string, string | number | boolean | null> = {
    ts,
    level,
    msg: cleanString(msg, secrets),
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || RESERVED_KEYS.has(key) || !FIELD_KEY_RE.test(key)) continue;
    if (typeof value === 'string') record[key] = cleanString(value, secrets);
    else if (typeof value === 'number') record[key] = Number.isFinite(value) ? value : null;
    else record[key] = value;
  }
  return JSON.stringify(record);
}

// --- Request lines -----------------------------------------------------------------------

/** How one HTTP attempt ended. `ok` is a 2xx with a usable body. */
export type RequestOutcome =
  | 'ok'
  | 'http_error'
  | 'redirect'
  | 'network'
  | 'timeout'
  | 'cancelled'
  | 'oversize'
  | 'invalid_body';

/** Why an attempt is followed by another one (api/http's single GET retry). */
export type RetryReason = '5xx' | 'network' | 'rate-limit';

/** Everything a request line may say. The logger picks the fields the threshold allows. */
export interface RequestRecord {
  readonly method: string;
  /** The raw request path; only its {@link routeTemplate} is logged. */
  readonly path: string;
  /** HTTP status, or `null` when no response arrived. */
  readonly status: number | null;
  readonly ms: number;
  readonly outcome: RequestOutcome;
  /** The failure behind a non-`ok` outcome — only its {@link sanitizeErrorForLog} form is logged. */
  readonly error?: unknown;
  /** A sanitized OAuth error code from the token endpoint (`invalid_grant`, …). */
  readonly oauthError?: string;
  // --- debug-only detail ---
  readonly attempt?: number;
  readonly maxAttempts?: number;
  /** The rate-limit tracker key the request is recorded under (`tweets#user`, …). */
  readonly bucket?: string;
  /** X's `x-request-id`, already validated to its documented 16-hex shape. */
  readonly requestId?: string;
  /** X's `api-version` response header (`<major>.<minor>`); any other shape is not logged. */
  readonly apiVersion?: string;
  readonly rateLimitLimit?: number;
  readonly rateLimitRemaining?: number;
  /** The window reset as epoch seconds, as X reports it. */
  readonly rateLimitReset?: number;
  readonly retry?: RetryReason;
  readonly waitMs?: number;
}

/** The message every request line carries. */
export const REQUEST_LOG_MSG = 'X API request';

const OAUTH_CODE_RE = /^[a-zA-Z0-9_.-]{1,40}$/;
const API_VERSION_RE = /^\d{1,3}\.\d{1,6}$/;

/**
 * Severity of a request line: a 2xx and a cancellation (the host withdrew the call — not a
 * failure of the request) are `info`; every other outcome is `error`, so `X_MCP_LOG_LEVEL=error`
 * still shows each failed request.
 */
export function requestSeverity(outcome: RequestOutcome): LogSeverity {
  return outcome === 'ok' || outcome === 'cancelled' ? 'info' : 'error';
}

/** The fields of a request line at `threshold` (`debug` adds the detail block). */
export function requestFields(record: RequestRecord, threshold: LogLevel): LogFields {
  const base: Record<string, string | number | boolean | null | undefined> = {
    method: /^[A-Z]{3,7}$/.test(record.method) ? record.method : 'OTHER',
    path: routeTemplate(record.path),
    status: record.status,
    ms: Math.max(0, Math.round(record.ms)),
  };
  if (record.outcome !== 'ok') {
    base.outcome = record.outcome;
    if (record.error !== undefined) Object.assign(base, sanitizeErrorForLog(record.error));
    if (record.oauthError !== undefined && OAUTH_CODE_RE.test(record.oauthError)) {
      base.oauth_error = record.oauthError;
    }
  }
  if (threshold !== 'debug') return base;
  return {
    ...base,
    attempt: record.attempt,
    max_attempts: record.maxAttempts,
    bucket: record.bucket,
    request_id: record.requestId,
    api_version:
      record.apiVersion !== undefined && API_VERSION_RE.test(record.apiVersion)
        ? record.apiVersion
        : undefined,
    rate_limit_limit: record.rateLimitLimit,
    rate_limit_remaining: record.rateLimitRemaining,
    rate_limit_reset: record.rateLimitReset,
    retry: record.retry,
    wait_ms: record.waitMs === undefined ? undefined : Math.max(0, Math.round(record.waitMs)),
  };
}

// --- The logger --------------------------------------------------------------------------

/** What the rest of the server logs through. Never throws. */
export interface Logger {
  /** The configured threshold (`X_MCP_LOG_LEVEL`). */
  readonly level: LogLevel;
  enabled(severity: LogSeverity): boolean;
  log(severity: LogSeverity, msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  /**
   * A startup security warning (LOG-11): a `warn` line written at EVERY threshold, `silent`
   * included. Quieter logs are a choice about noise, not consent to a readable token file.
   */
  security(msg: string): void;
  /** One request line ({@link requestSeverity}, {@link requestFields}). */
  request(record: RequestRecord): void;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly sink: LogSink;
  readonly clock: Clock;
  /** Exact secret values to redact wherever they appear (bearer token, client secret). */
  readonly secrets?: readonly (string | undefined)[];
}

/**
 * Build a {@link Logger} over an injected sink. A line below the threshold is never built;
 * a line that fails to format or to write is dropped silently — a broken stderr must not
 * turn a successful tool call into a failure.
 */
export function createLogger(options: LoggerOptions): Logger {
  const secrets = (options.secrets ?? []).filter(
    (secret): secret is string => typeof secret === 'string' && secret !== '',
  );
  const enabled = (severity: LogSeverity): boolean => shouldLog(options.level, severity);
  const write = (severity: LogSeverity, msg: string, fields?: LogFields): void => {
    try {
      const ts = new Date(options.clock.now()).toISOString();
      options.sink(formatLogLine(severity, msg, ts, fields, secrets));
    } catch {
      // A log line is never worth a failed call.
    }
  };
  const log = (severity: LogSeverity, msg: string, fields?: LogFields): void => {
    if (enabled(severity)) write(severity, msg, fields);
  };
  return {
    level: options.level,
    enabled,
    log,
    error: (msg, fields) => log('error', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    debug: (msg, fields) => log('debug', msg, fields),
    security: (msg) => write('warn', msg),
    request(record) {
      try {
        const severity = requestSeverity(record.outcome);
        if (!enabled(severity)) return;
        log(severity, REQUEST_LOG_MSG, requestFields(record, options.level));
      } catch {
        // Same rule as `log`: never into the caller.
      }
    },
  };
}

/** A logger that writes nothing — the default where no logger is wired. */
export const NULL_LOGGER: Logger = createLogger({
  level: 'silent',
  sink: () => undefined,
  clock: { now: () => 0 },
});
