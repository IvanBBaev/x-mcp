// CLI `revoke` — revoke the stored OAuth 2.0 tokens at X and delete them locally (Q17,
// docs/07 §25 REVOKE-*).
//
// `x-mcp-ai revoke` reads the pair from the configured token store (file or OS keychain),
// asks X to revoke the refresh token and then the access token, and deletes the stored pair.
// The endpoint was fact-checked against docs.x.com on 2026-12-19
// (fundamentals/authentication/oauth-2-0/user-access-token, "Step 6"):
//
//   POST https://api.x.com/2/oauth2/revoke
//   Content-Type: application/x-www-form-urlencoded
//   token=<token>&client_id=<client id>          (public client)
//   Authorization: Basic <id:secret>, token=...   (confidential client)
//   "A revoke token invalidates an access token or refresh token."
//
// The docs show no response body and no `token_type_hint`, so a 2xx answer counts as revoked
// unless the body says `"revoked": false`, and no hint is sent. Revoking one token is not
// documented to revoke the other, so both are sent, refresh token first: it is the long-lived
// credential, and an access token alone stops working within about two hours anyway.
//
// The local delete ALWAYS runs, also when X could not be reached or refused (REVOKE-3): the
// operator asked for the credential to be gone from this machine, and keeping it because X was
// down would be the surprising outcome. Every failure is reported and makes the exit code 1.
//
// Tokens never reach output (T2): lines name which token a step was about, never its value,
// and X's answer is reduced to its HTTP status and a sanitized OAuth error code.

import type { ClearableTokenStore, TokenPair } from '../core/ports.js';
import { XError } from '../core/errors.js';
import type { TokenExchangeHttp } from './authorize.js';

/** The documented revocation endpoint, and its path (resolved against `X_MCP_BASE_URL`). */
export const DEFAULT_REVOKE_URL = 'https://api.x.com/2/oauth2/revoke';
export const REVOKE_ENDPOINT_PATH = '/2/oauth2/revoke';

const USAGE = 'usage: x-mcp-ai revoke';

/** Where an account owner removes an app's access by hand. */
const MANUAL_REVOKE =
  'X Settings and privacy → Security and account access → Apps and sessions → Connected apps';

/** OAuth client parameters, composed by the integrator from `parseConfig`. */
export interface RevokeOAuthConfig {
  /** `X_MCP_CLIENT_ID` — sent in the body, as the docs require for a public client. */
  readonly clientId: string;
  /** `X_MCP_CLIENT_SECRET` — confidential clients only; sent as HTTP Basic. */
  readonly clientSecret?: string;
  /** Defaults to {@link DEFAULT_REVOKE_URL}. */
  readonly revokeUrl?: string;
}

/** Everything `revoke` touches, injected. */
export interface RevokeDeps {
  readonly oauth: RevokeOAuthConfig;
  /** The store the server reads from (shared selector: api/oauth2/store). */
  readonly tokenStore: ClearableTokenStore;
  /** One form-encoded POST; the same seam `authorize` uses for the code exchange. */
  readonly http: TokenExchangeHttp;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

type TokenKind = 'refresh token' | 'access token';

/**
 * Build the `revoke` subcommand. Resolves to the exit code: `0` when every stored token was
 * revoked at X and the store was cleared (or nothing was stored), `1` when any step failed.
 */
export function createRevokeCli(deps: RevokeDeps): (rest: readonly string[]) => Promise<number> {
  return async (rest) => {
    if (rest.length > 0) {
      deps.stderr(`x-mcp-ai revoke: unknown argument "${rest[0] ?? ''}"`);
      deps.stderr(USAGE);
      return 1;
    }

    let failed = false;
    const fail = (line: string): void => {
      failed = true;
      deps.stderr(`x-mcp-ai revoke: ${line}`);
    };

    // The read, the revocations and the delete run under ONE refresh lock: a running server
    // that rotated the pair between an unlocked read and the delete would keep a fresh pair X
    // never saw revoked, while this command reported success (REVOKE-6).
    try {
      await deps.tokenStore.withLock(() => revokeLocked(deps, fail));
    } catch (err) {
      fail(
        `could not take the token store's refresh lock (${describe(err)}); nothing was revoked ` +
          'or deleted — retry when no x-mcp-ai process is refreshing.',
      );
      return 1;
    }
    if (failed) {
      deps.stderr(
        `x-mcp-ai revoke: not everything succeeded (see above). To be sure the app has no access, remove it under ${MANUAL_REVOKE}.`,
      );
    }
    return failed ? 1 : 0;
  };
}

/** The body of `revoke`, run while the refresh lock is held. Failures go through `fail`. */
async function revokeLocked(deps: RevokeDeps, fail: (line: string) => void): Promise<void> {
  let pair: TokenPair | null = null;
  let unreadable = false;
  try {
    pair = await deps.tokenStore.load();
  } catch (err) {
    // A corrupt or unreadable store cannot be revoked at X, but it can still be removed.
    unreadable = true;
    fail(`the stored token could not be read (${describe(err)}); it cannot be revoked at X.`);
  }

  if (pair !== null) {
    const tokens: [TokenKind, string][] = [];
    if (pair.refresh_token !== undefined && pair.refresh_token !== '') {
      tokens.push(['refresh token', pair.refresh_token]);
    }
    tokens.push(['access token', pair.access_token]);
    if (deps.oauth.clientId.trim() === '') {
      fail(
        `X_MCP_CLIENT_ID is not set, so the tokens cannot be revoked at X; remove the app under ${MANUAL_REVOKE}.`,
      );
    } else {
      for (const [kind, token] of tokens) {
        const outcome = await revokeOne(deps, token);
        if (outcome === undefined) deps.stdout(`Revoked the ${kind} at X.`);
        else fail(`X did not revoke the ${kind}: ${outcome}.`);
      }
    }
  }

  let removed: boolean;
  try {
    removed = await deps.tokenStore.clear();
  } catch (err) {
    fail(`the local token store could not be cleared (${describe(err)}).`);
    return;
  }
  if (removed) deps.stdout('Deleted the stored token from the local token store.');
  else if (pair === null && !unreadable) deps.stdout('No stored token: nothing to revoke.');
  else deps.stdout('The local token store holds no token.');
}

/** Revoke one token. Resolves `undefined` on success, otherwise a one-line reason. */
async function revokeOne(deps: RevokeDeps, token: string): Promise<string | undefined> {
  const { clientId, clientSecret } = deps.oauth;
  const headers: Record<string, string> = {};
  if (clientSecret !== undefined && clientSecret !== '') {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    headers.authorization = `Basic ${basic}`;
  }
  let status: number;
  let body: unknown;
  try {
    ({ status, body } = await deps.http(
      deps.oauth.revokeUrl ?? DEFAULT_REVOKE_URL,
      { token, client_id: clientId },
      headers,
    ));
  } catch {
    return 'the connection to X failed before a response was received';
  }
  if (status >= 200 && status < 300) {
    return isRecord(body) && body.revoked === false ? 'X answered "revoked": false' : undefined;
  }
  const code = isRecord(body) ? oauthCode(body.error) : undefined;
  return `HTTP ${String(status)}${code !== undefined ? ` (${code})` : ''}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** OAuth error codes are machine tokens; anything else is dropped, never interpolated. */
function oauthCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,40}$/.test(value) ? value : undefined;
}

/** A store failure, as the line to print: the typed message, or a plain error message. */
function describe(err: unknown): string {
  if (XError.is(err)) return err.message;
  return err instanceof Error ? err.message : String(err);
}
