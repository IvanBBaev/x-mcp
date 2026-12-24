// The UI-neutral OAuth 2.0 authorization-code + PKCE sign-in: mint the PKCE material and the
// CSRF state, catch ONE redirect on a loopback listener, exchange the code once. Two front
// ends share it — the `x-mcp-ai authorize` subcommand (cli/authorize.ts) and the in-session
// sign-in over URL-mode elicitation (Q23, docs/07 §27) — so the AUTH-13 invariants hold in
// both by construction. How the human gets the URL, how long the wait is and where the tokens
// go stay with the caller; nothing here prints, logs or persists.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import { apiError, authError, networkError, validationError } from '../../core/errors.js';
import type { XError } from '../../core/errors.js';
import type { Logger } from '../../core/log.js';
import type { Clock, Dispatcher, Random, TokenPair } from '../../core/ports.js';

// --- Constants -----------------------------------------------------------------------

/** X's OAuth 2.0 authorization endpoint (docs/01 §2.1). Overridable per-deps for tests. */
export const DEFAULT_AUTHORIZATION_URL = 'https://x.com/i/oauth2/authorize';

/** X's OAuth 2.0 token endpoint. Overridable per-deps for tests. */
export const DEFAULT_TOKEN_URL = 'https://api.x.com/2/oauth2/token';

/** The redirect listener binds here and NOWHERE else — never 0.0.0.0 (AUTH-13). */
export const LOOPBACK_HOST = '127.0.0.1';

/** The redirect path. Register `http://127.0.0.1:<port>/callback` on the X app. */
export const CALLBACK_PATH = '/callback';

/** Bounded listener lifetime — the capture window cannot stay open (AUTH-13). */
export const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60_000;

/**
 * The scope superset the tool catalog needs (docs/01 §2.1, verbatim). The app's own
 * registered scopes bound what X actually grants; a narrower request can be composed via
 * `AuthorizeOAuthConfig.scopes` (e.g. a future preset→scope mapping).
 */
export const DEFAULT_SCOPES: readonly string[] = [
  'tweet.read',
  'tweet.write',
  'tweet.moderate.write',
  'users.read',
  'follows.read',
  'follows.write',
  'like.read',
  'like.write',
  'list.read',
  'list.write',
  'bookmark.read',
  'bookmark.write',
  'dm.read',
  'dm.write',
  'mute.read',
  'mute.write',
  'block.read',
  'block.write',
  'space.read',
  'media.write',
  'offline.access',
];

/** Timeout for the code-exchange POST in the production fetch adapter. */
const EXCHANGE_TIMEOUT_MS = 30_000;

// --- Injection seams -------------------------------------------------------------------

/** One request received by the loopback listener. `respond` sends the human-facing page. */
export interface LoopbackRequest {
  /** Request target as received, e.g. `/callback?code=...&state=...`. */
  readonly url: string;
  /** Send the response page. The body NEVER contains `code`/`state`/`code_verifier`. */
  readonly respond: (status: number, body: string) => void;
}

export interface LoopbackServer {
  /** The actually-bound port (resolves an ephemeral `0` request). */
  readonly port: number;
  readonly close: () => Promise<void>;
}

/**
 * The listener factory seam. Production binds a real `node:http` server (adapter below);
 * tests hand back an in-memory fake. `host` is always {@link LOOPBACK_HOST}; `port` is
 * `0` for an OS-assigned ephemeral port.
 */
export type LoopbackListen = (
  host: string,
  port: number,
  onRequest: (request: LoopbackRequest) => void,
) => Promise<LoopbackServer>;

/** What the token endpoint answered. `body` is parsed JSON, raw text, or `undefined`. */
export interface TokenEndpointResponse {
  readonly status: number;
  readonly body: unknown;
}

/**
 * The code-exchange HTTP seam — a single form-encoded POST. Production uses global
 * `fetch` with an injectable dispatcher (same idiom as api/http, never a hardcoded
 * undici import); tests inject a fake token endpoint. A transport failure rejects with
 * the raw error, which this module maps to a typed `network` XError.
 */
export type TokenExchangeHttp = (
  url: string,
  form: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>>,
) => Promise<TokenEndpointResponse>;

/** OAuth client + endpoint parameters, composed by the integrator from `parseConfig`. */
export interface AuthorizeOAuthConfig {
  /** `X_MCP_CLIENT_ID` — required; a public PKCE client needs nothing else. */
  readonly clientId: string;
  /** `X_MCP_CLIENT_SECRET` — confidential clients only; sent as HTTP Basic on exchange. */
  readonly clientSecret?: string;
  /** Scopes to request; defaults to {@link DEFAULT_SCOPES}. */
  readonly scopes?: readonly string[];
  /** Defaults to {@link DEFAULT_AUTHORIZATION_URL}. */
  readonly authorizationUrl?: string;
  /** Defaults to {@link DEFAULT_TOKEN_URL}. */
  readonly tokenUrl?: string;
  /** Fixed callback port (when the X app registers an exact redirect URI); `0` = ephemeral. */
  readonly callbackPort?: number;
  /** Listener lifetime; defaults to {@link DEFAULT_CALLBACK_TIMEOUT_MS}. */
  readonly callbackTimeoutMs?: number;
}

/** What the code exchange needs. */
export interface CodeExchangeDeps {
  readonly oauth: AuthorizeOAuthConfig;
  readonly http: TokenExchangeHttp;
  /** Stamps `obtained_at` on the minted pair. */
  readonly clock: Clock;
  /** Receives the operator notes about a token response that lacks a field. */
  readonly note?: (line: string) => void;
}

/** What the listener flow needs on top of the exchange. */
export interface LoopbackSignInDeps extends CodeExchangeDeps {
  readonly random: Random;
  readonly listen: LoopbackListen;
}

export interface LoopbackSignInOptions {
  /** Callback port; `0` = ephemeral. */
  readonly port: number;
  /** What to do when the port cannot be bound; ends the error message. */
  readonly bindHint: string;
  /** Where the callback page sends the human back to, e.g. `the terminal`. */
  readonly returnTo: string;
  /**
   * Called for every callback refused because its `state` is not this run's (a stale tab, or
   * another page or process on this machine). The wait goes on. The received values are
   * untrusted and are not passed on.
   */
  readonly onStateMismatch?: () => void;
  /**
   * Show the human the authorization URL and keep waiting. It never resolves: it rejects when
   * the wait is over without a callback (timeout, refusal), and a callback that arrives first
   * wins. The listener is closed either way.
   */
  readonly present: (authorizationUrl: string, redirectUri: string) => Promise<never>;
}

// --- PKCE material -----------------------------------------------------------------------

export interface PkceMaterial {
  /** RFC 7636 code_verifier — 43 base64url chars from 32 random bytes. In memory ONLY. */
  readonly verifier: string;
  /** S256 code_challenge = base64url(sha256(verifier)). */
  readonly challenge: string;
  /** CSRF state — independent 32 random bytes (AUTH-13). */
  readonly state: string;
}

export function mintPkce(random: Random): PkceMaterial {
  const verifier = base64Url(random.bytes(32));
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const state = base64Url(random.bytes(32));
  return { verifier, challenge, state };
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function buildAuthorizationUrl(
  oauth: AuthorizeOAuthConfig,
  redirectUri: string,
  pkce: PkceMaterial,
): string {
  const url = new URL(oauth.authorizationUrl ?? DEFAULT_AUTHORIZATION_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', oauth.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', (oauth.scopes ?? DEFAULT_SCOPES).join(' '));
  url.searchParams.set('state', pkce.state);
  url.searchParams.set('code_challenge', pkce.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

// --- Listener flow -------------------------------------------------------------------------

type CallbackRejection =
  { readonly kind: 'denied'; readonly errorCode: string } | { readonly kind: 'missing-code' };

type FlowOutcome = { readonly kind: 'code'; readonly code: string } | CallbackRejection;

/** One sign-in through the loopback listener, up to and including the code exchange. */
export async function runLoopbackSignIn(
  deps: LoopbackSignInDeps,
  options: LoopbackSignInOptions,
): Promise<ExchangeResult> {
  const pkce = mintPkce(deps.random);
  let resolveOutcome: (outcome: FlowOutcome) => void = () => undefined;
  const callbackReceived = new Promise<FlowOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  // One-shot guard (AUTH-13): the first callback carrying THIS run's `state` decides the
  // flow's outcome — a code, a denial or a missing code — and every later request is refused.
  // Anyone who can reach the port can send a callback without it, so such a request is
  // refused and changes nothing: it can neither inject a code nor end the sign-in. Requests
  // to other paths (a browser's /favicon.ico probe) get a 404.
  let consumed = false;
  const onRequest = (request: LoopbackRequest): void => {
    const query = parseCallbackQuery(request.url);
    if (query === null) {
      request.respond(404, 'Not found.');
      return;
    }
    if (consumed) {
      request.respond(
        410,
        'This authorization flow already handled a callback. Close this window.',
      );
      return;
    }
    if (query.get('state') !== pkce.state) {
      // The received value is never echoed back.
      request.respond(400, 'State mismatch — this callback was rejected. Close this window.');
      options.onStateMismatch?.();
      return;
    }
    consumed = true;
    const errorCode = query.get('error');
    if (errorCode !== null) {
      request.respond(
        400,
        `Authorization failed. Close this window and return to ${options.returnTo}.`,
      );
      resolveOutcome({ kind: 'denied', errorCode: sanitizeOAuthCode(errorCode) });
      return;
    }
    const code = query.get('code');
    if (code === null || code === '') {
      request.respond(400, 'Missing authorization code — this callback was rejected.');
      resolveOutcome({ kind: 'missing-code' });
      return;
    }
    // The success page carries no code, state, or verifier (AUTH-13).
    request.respond(
      200,
      `Authorization received. Close this window and return to ${options.returnTo}.`,
    );
    resolveOutcome({ kind: 'code', code });
  };

  let server: LoopbackServer;
  try {
    server = await deps.listen(LOOPBACK_HOST, options.port, onRequest);
  } catch (err) {
    throw validationError(
      `could not bind the loopback callback listener on ${LOOPBACK_HOST}:${String(options.port)} — is the port in use? ${options.bindHint}`,
      { cause: err },
    );
  }

  const redirectUri = `http://${LOOPBACK_HOST}:${String(server.port)}${CALLBACK_PATH}`;
  let outcome: FlowOutcome;
  try {
    outcome = await Promise.race([
      callbackReceived,
      options.present(buildAuthorizationUrl(deps.oauth, redirectUri, pkce), redirectUri),
    ]);
  } finally {
    // The capture window closes as soon as the outcome is decided (or on any throw).
    await server.close();
  }

  if (outcome.kind !== 'code') throw rejectionToError(outcome);
  return exchangeCode(deps, outcome.code, pkce.verifier, redirectUri);
}

/** Returns the query for a callback-path request, or `null` for any other path. */
function parseCallbackQuery(rawUrl: string): URLSearchParams | null {
  let url: URL;
  try {
    url = new URL(rawUrl, `http://${LOOPBACK_HOST}`);
  } catch {
    return null;
  }
  return url.pathname === CALLBACK_PATH ? url.searchParams : null;
}

function rejectionToError(rejection: CallbackRejection): XError {
  switch (rejection.kind) {
    case 'denied':
      return authError(
        `the authorization request was refused (${rejection.errorCode}) — no tokens were issued`,
      );
    case 'missing-code':
      return authError(
        'the callback carried no authorization code — the authorization was rejected',
      );
  }
}

// --- Code exchange ---------------------------------------------------------------------------

export interface ExchangeResult {
  readonly pair: TokenPair;
  /** Space-separated granted scopes, verbatim from the token response (docs/01 §2.1). */
  readonly scope?: string;
}

/**
 * Exchange the single-use authorization code for the initial token pair. The verifier
 * and the code travel ONLY in the POST form body — never through argv, logs, or pages.
 */
export async function exchangeCode(
  deps: CodeExchangeDeps,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<ExchangeResult> {
  const oauth = deps.oauth;
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code,
    client_id: oauth.clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  };
  const headers: Record<string, string> = {};
  if (oauth.clientSecret !== undefined && oauth.clientSecret !== '') {
    // Confidential client: HTTP Basic per RFC 6749 §2.3.1. Public PKCE clients send none.
    const basic = Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`).toString('base64');
    headers.authorization = `Basic ${basic}`;
  }

  let response: TokenEndpointResponse;
  try {
    response = await deps.http(oauth.tokenUrl ?? DEFAULT_TOKEN_URL, form, headers);
  } catch (err) {
    throw networkError(
      'the connection to the token endpoint failed before a response was received — check connectivity and try again',
      { cause: err },
    );
  }
  if (response.status < 200 || response.status >= 300) throw mapExchangeFailure(response);
  return toExchangeResult(deps, response.body);
}

/**
 * The exchange failure taxonomy. OAuth error codes are sanitized before they enter a
 * message (REND-7 discipline — no free-form response text in errors), and the body is
 * never echoed.
 */
function mapExchangeFailure(response: TokenEndpointResponse): XError {
  const status = response.status;
  const errorCode = readOAuthErrorCode(response.body);
  if (status >= 500) {
    return apiError(`the token endpoint failed with HTTP ${String(status)} — try again shortly`, {
      retryable: true,
      data: { http_status: status },
    });
  }
  if (errorCode === 'invalid_grant') {
    return authError(
      'the authorization code was rejected (invalid_grant) — it may have expired or already been used; re-run `x-mcp-ai authorize`',
      { data: { http_status: status } },
    );
  }
  if (errorCode === 'invalid_client' || status === 401) {
    return authError(
      'the token endpoint rejected the client credentials (invalid_client) — check X_MCP_CLIENT_ID and X_MCP_CLIENT_SECRET against your X app settings',
      { data: { http_status: status } },
    );
  }
  if (errorCode !== undefined) {
    return authError(
      `the token exchange was refused (${errorCode}) — verify the app's OAuth 2.0 settings and re-run \`x-mcp-ai authorize\``,
      { data: { http_status: status } },
    );
  }
  return apiError(`the token endpoint returned an unexpected HTTP ${String(status)} response`, {
    data: { http_status: status },
  });
}

function readOAuthErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>).error;
  return typeof value === 'string' ? sanitizeOAuthCode(value) : undefined;
}

/** OAuth error codes are machine tokens; anything else is replaced, never interpolated. */
export function sanitizeOAuthCode(value: string): string {
  return /^[a-zA-Z0-9_.-]{1,40}$/.test(value) ? value : 'unknown_error';
}

function toExchangeResult(deps: CodeExchangeDeps, body: unknown): ExchangeResult {
  if (typeof body !== 'object' || body === null) {
    throw apiError(
      'the token endpoint returned a success response without a JSON body — cannot continue',
    );
  }
  const record = body as Record<string, unknown>;
  const accessToken = record.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw apiError(
      'the token endpoint returned HTTP 200 without an access_token — unexpected response shape',
    );
  }
  const refreshToken =
    typeof record.refresh_token === 'string' && record.refresh_token !== ''
      ? record.refresh_token
      : undefined;
  const expiresIn =
    typeof record.expires_in === 'number' &&
    Number.isFinite(record.expires_in) &&
    record.expires_in > 0
      ? record.expires_in
      : undefined;
  if (expiresIn === undefined) {
    deps.note?.(
      'Note: the token response carried no usable expires_in — the token will not be refreshed ahead of expiry; the first 401 after it expires triggers the refresh.',
    );
  }
  if (refreshToken === undefined) {
    deps.note?.(
      'Note: no refresh_token was issued (is the `offline.access` scope granted?) — the access token cannot be refreshed after it expires.',
    );
  }
  const scope = typeof record.scope === 'string' && record.scope !== '' ? record.scope : undefined;
  const pair: TokenPair = {
    access_token: accessToken,
    ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
    obtained_at: deps.clock.now(),
    // No default lifetime is assumed (AUTH-11): NaN marks it unknown, which disables eager
    // refresh and leaves the reactive 401 path in charge.
    expires_in: expiresIn ?? Number.NaN,
  };
  return scope === undefined ? { pair } : { pair, scope };
}

// --- Production adapters ----------------------------------------------------------------------

// The exact shape of `fetch`'s second argument — structurally includes the non-standard
// `dispatcher` option (same derivation as core/ports and api/http; no undici import).
type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

/** The request-log seam of {@link createFetchTokenExchangeHttp} (docs/04 §6). */
export interface TokenExchangeLog {
  readonly logger: Logger;
  readonly clock: Clock;
}

/**
 * Production {@link TokenExchangeHttp} over global `fetch`. The dispatcher stays
 * injectable exactly like api/http's (undefined in production → the default dispatcher,
 * which ignores proxy env vars, CFG-7); redirects are never followed. With `requestLog`,
 * each POST — the `authorize` code exchange and each `revoke` call alike — writes one line:
 * method, the endpoint's path, status, latency and the sanitized OAuth error code. The form
 * (code, verifier, tokens) and the headers (client credentials) never reach it.
 */
export function createFetchTokenExchangeHttp(
  dispatcher?: Dispatcher,
  requestLog?: TokenExchangeLog,
): TokenExchangeHttp {
  return async (url, form, headers) => {
    const init: FetchInit = {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(form).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    };
    if (dispatcher !== undefined) init.dispatcher = dispatcher;
    const startedAt = requestLog?.clock.now() ?? 0;
    const log = (status: number | null, error: unknown, body: unknown): void => {
      if (requestLog === undefined) return;
      try {
        const ok = status !== null && status >= 200 && status < 300;
        const oauthError = ok ? undefined : readOAuthErrorCode(body);
        requestLog.logger.request({
          method: 'POST',
          path: new URL(url).pathname,
          status,
          ms: requestLog.clock.now() - startedAt,
          outcome: ok
            ? 'ok'
            : status === null
              ? isTimeout(error)
                ? 'timeout'
                : 'network'
              : 'http_error',
          ...(error !== undefined ? { error } : {}),
          ...(oauthError !== undefined ? { oauthError } : {}),
        });
      } catch {
        // Logging never fails the exchange.
      }
    };
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, init);
      text = await response.text();
    } catch (err) {
      log(null, err, undefined);
      throw err;
    }
    const body = tryParseJson(text);
    log(response.status, undefined, body);
    return { status: response.status, body };
  };
}

/** Production {@link LoopbackListen} over `node:http`. Binds exactly the host it is given. */
export function createNodeLoopbackListen(): LoopbackListen {
  return (host, port, onRequest) =>
    new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        onRequest({
          url: req.url ?? '/',
          respond: (status, body) => {
            res.writeHead(status, {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': 'no-store',
              connection: 'close',
            });
            res.end(body);
          },
        });
      });
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address();
        const boundPort = typeof address === 'object' && address !== null ? address.port : port;
        resolve({
          port: boundPort,
          close: () =>
            new Promise<void>((done) => {
              server.closeAllConnections();
              server.close(() => {
                done();
              });
            }),
        });
      });
    });
}

// AbortSignal.timeout aborts with a DOMException named 'TimeoutError'; fetch surfaces it
// directly or as the `cause` of its own TypeError — same detection as api/http's.
function isTimeout(err: unknown): boolean {
  const name = (value: unknown): unknown =>
    typeof value === 'object' && value !== null ? (value as { name?: unknown }).name : undefined;
  if (name(err) === 'TimeoutError') return true;
  return err instanceof Error && name(err.cause) === 'TimeoutError';
}

// Tolerant JSON parse for token-endpoint bodies (same discipline as api/http, NET-1):
// empty → undefined, invalid → the raw string. Never throws.
function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
}
