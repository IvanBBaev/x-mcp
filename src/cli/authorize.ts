// The `x-mcp-ai authorize` subcommand — the one-time OAuth 2.0 authorization-code + PKCE
// dance that mints the initial token pair (docs/04 §4.3 / T12; docs/07 AUTH-13, AUTH-16).
// Owned by T-204.
//
// Security invariants implemented here:
//   • PKCE (S256): the `code_verifier` comes from the injected Random port and lives in
//     memory only — never printed, never echoed to the browser page, never logged.
//   • CSRF `state`: cryptographically random (Random port), carried through the
//     authorization request and STRICTLY verified on the callback (and on the pasted
//     redirect URL in --manual). A mismatch or a late callback is rejected and reported —
//     never silently accepted (AUTH-13).
//   • One-shot loopback listener: bound to 127.0.0.1 only (never 0.0.0.0), on an
//     ephemeral (or configured) port; exactly ONE callback is accepted — any later
//     request is refused — and the listener's lifetime is bounded by a short timeout.
//   • Single-use code: the authorization code is exchanged exactly once, and the token
//     pair is persisted through the TokenStore PORT before the success exit.
//   • `--manual` (AUTH-16): no listener, no browser launch; prints the authorization URL
//     and accepts the full redirect URL pasted back — same state verification. The
//     default browser flow detects launch failure and falls back to manual instructions
//     instead of hanging (the callback wait stays bounded by the timeout).
//
// Everything ambient is injected through `AuthorizeDeps`, so the whole flow runs under
// `node --test` with fakes (in-memory listener, fake token endpoint, scripted stdin).
// The integrator composes the real adapters — fetch/node:http/readline/child_process
// based defaults are exported at the bottom of this module. Routing stays in cli/dispatch.ts and is
// intentionally NOT wired here.

import { spawn as nodeSpawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { parseTokenAccount, parseTokenScopes } from '../api/oauth2/filestore.js';
import { persistNewGrant } from '../api/oauth2/grant.js';
import {
  CALLBACK_PATH,
  DEFAULT_CALLBACK_TIMEOUT_MS,
  LOOPBACK_HOST,
  buildAuthorizationUrl,
  exchangeCode,
  mintPkce,
  runLoopbackSignIn,
  sanitizeOAuthCode,
} from '../api/oauth2/signin.js';
import type {
  AuthorizeOAuthConfig,
  ExchangeResult,
  LoopbackListen,
  LoopbackSignInDeps,
  TokenExchangeHttp,
  TokenExchangeLog,
} from '../api/oauth2/signin.js';
import { describeAccount, describeExpectedUser, isExpectedUser } from '../core/accountpin.js';
import type { ExpectedUser } from '../core/accountpin.js';
import type { Clock, Dispatcher, Random, Sleep, TokenAccount, TokenStore } from '../core/ports.js';
import { XError, authError, validationError } from '../core/errors.js';
import { classifyTool } from '../core/policy.js';
import type { ResolvedPolicy } from '../core/policy.js';
import { X_OAUTH_SCOPES } from '../core/tooldef.js';
import type { OAuthScope, ToolDef } from '../core/tooldef.js';

// The sign-in core lives in api/oauth2/signin.ts; its surface stays importable from here.
export {
  CALLBACK_PATH,
  DEFAULT_AUTHORIZATION_URL,
  DEFAULT_CALLBACK_TIMEOUT_MS,
  DEFAULT_SCOPES,
  DEFAULT_TOKEN_URL,
  LOOPBACK_HOST,
  createFetchTokenExchangeHttp,
  createNodeLoopbackListen,
} from '../api/oauth2/signin.js';
export type {
  AuthorizeOAuthConfig,
  LoopbackListen,
  LoopbackRequest,
  LoopbackServer,
  TokenEndpointResponse,
  TokenExchangeHttp,
  TokenExchangeLog,
} from '../api/oauth2/signin.js';

// --- Constants -----------------------------------------------------------------------

/**
 * Nominal redirect port used by `--manual` when no port is configured. Nothing listens
 * on it — the browser's navigation to it fails, which is expected; the user pastes the
 * full redirect URL back (AUTH-16). It only has to match a redirect URI registered on
 * the X app.
 */
export const DEFAULT_MANUAL_REDIRECT_PORT = 8371;

/**
 * Shown before the authorization URL in both flows (AUTH-21). The rule is X's own:
 * https://docs.x.com/x-ads-api/mcp, "X keeps one active OAuth grant per `(app, user)`".
 */
const ONE_GRANT_NOTICE =
  'Note: X keeps one active sign-in per app and account. If this account is already signed in with the same client id on another machine or in another program, that sign-in stops working once you approve; use a separate X app for each.';

const USAGE = 'usage: x-mcp-ai authorize [--manual] [--port <port>] [--scopes policy]';

/**
 * What the sign-in itself needs whatever the policy allows (AUTH-22): `offline.access` for the
 * refresh token, the other two for the `GET /2/users/me` that names the account (AUTH-20).
 */
const SIGN_IN_SCOPES: readonly OAuthScope[] = ['tweet.read', 'users.read', 'offline.access'];

/**
 * The scopes `--scopes policy` requests: those the tools allowed by `policy` declare, plus
 * {@link SIGN_IN_SCOPES}. `tools` is the composed registry, so a new tool needs no edit here.
 */
export function scopesForPolicy(
  tools: readonly Pick<ToolDef, 'policy' | 'scopes'>[],
  policy: ResolvedPolicy,
): readonly OAuthScope[] {
  const needed = new Set<OAuthScope>(SIGN_IN_SCOPES);
  for (const tool of tools) {
    if (!classifyTool(policy, tool).allowed) continue;
    for (const scope of tool.scopes) needed.add(scope);
  }
  return X_OAUTH_SCOPES.filter((scope) => needed.has(scope));
}

// --- Injection seams -------------------------------------------------------------------

/**
 * Everything the authorize flow touches, injected (T-204's dictated seam). The
 * integrator composes real adapters; tests compose fakes. NOTE for the composition
 * root: the production `sleep` should `unref()` its timer so a pending callback-timeout
 * never holds the process open after success.
 */
export interface AuthorizeDeps {
  readonly oauth: AuthorizeOAuthConfig;
  /** The set `--scopes policy` requests ({@link scopesForPolicy}); not called without the flag. */
  readonly policyScopes: () => readonly OAuthScope[];
  /** Token persistence PORT — the file store in production (T-202), a fake in tests. */
  readonly tokenStore: TokenStore;
  /** Code-exchange HTTP callable (see {@link TokenExchangeHttp}). */
  readonly http: TokenExchangeHttp;
  /** Source of the PKCE `code_verifier` and the CSRF `state` (AUTH-13). */
  readonly random: Random;
  /** Stamps `obtained_at` on the minted pair. */
  readonly clock: Clock;
  /** Drives the bounded callback wait; tests inject a fake that never really waits. */
  readonly sleep: Sleep;
  /** Loopback listener factory (see {@link LoopbackListen}). */
  readonly listen: LoopbackListen;
  /** Read one line from stdin (`--manual`, AUTH-16). */
  readonly readLine: (prompt: string) => Promise<string>;
  /** Write one informational line (adapter appends the newline). */
  readonly stdout: (line: string) => void;
  /** Write one error/warning line. */
  readonly stderr: (line: string) => void;
  /**
   * Optional browser opener; resolves `false` (or throws) on launch failure, which falls
   * back to manual instructions (AUTH-16). Omit it entirely to only print the URL. The
   * production adapter is {@link createSystemBrowserOpener}, which spawns the platform's
   * own opener — no `open`-style npm dependency exists or is wanted.
   */
  readonly openBrowser?: (url: string) => Promise<boolean>;
  /**
   * Optional: the account behind the new access token (AUTH-20), asked once the tokens are
   * persisted and then stored beside them (PIN-1). `undefined` or a rejection only means the
   * account is neither named nor stored; the run still succeeds. The production adapter is
   * {@link createAccountLookup}.
   */
  readonly lookUpAccount?: (accessToken: string) => Promise<TokenAccount | undefined>;
  /** `X_MCP_EXPECT_USER`: a sign-in with another account is stored, and said (PIN-6). */
  readonly expectUser?: ExpectedUser;
}

// --- CLI entry ---------------------------------------------------------------------------

/**
 * Build the `authorize` subcommand. The returned function takes the argv rest (from
 * cli/dispatch.ts, wired by the integrator) and resolves to the process exit code:
 * `0` = tokens persisted through the port; `1` = any failure (reported on stderr).
 */
export function createAuthorizeCli(
  deps: AuthorizeDeps,
): (rest: readonly string[]) => Promise<number> {
  return async (rest) => {
    try {
      const args = parseAuthorizeArgs(rest);
      if (typeof args === 'string') {
        deps.stderr(`x-mcp-ai authorize: ${args}`);
        deps.stderr(USAGE);
        return 1;
      }
      if (deps.oauth.clientId.trim() === '') {
        throw validationError(
          'X_MCP_CLIENT_ID is required for `authorize` — set it to your X app OAuth 2.0 client id',
        );
      }
      const run = args.policyScopes ? narrowToPolicy(deps) : deps;
      return args.manual ? await runManualFlow(run, args) : await runListenerFlow(run, args);
    } catch (err) {
      reportFailure(deps, err);
      return 1;
    }
  };
}

/** `--scopes policy`: the same run with the narrower set, printed before the link (AUTH-22). */
function narrowToPolicy(deps: AuthorizeDeps): AuthorizeDeps {
  const scopes = deps.policyScopes();
  deps.stdout(`Requesting only the scopes the active policy needs: ${scopes.join(' ')}`);
  return { ...deps, oauth: { ...deps.oauth, scopes } };
}

interface AuthorizeArgs {
  readonly manual: boolean;
  /** `--scopes policy`; absent from the command line → the default set. */
  readonly policyScopes: boolean;
  readonly port?: number;
}

/** Parse the argv rest. Returns the parsed flags or a human-readable error string. */
function parseAuthorizeArgs(rest: readonly string[]): AuthorizeArgs | string {
  let manual = false;
  let policyScopes = false;
  let port: number | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--manual') {
      manual = true;
      continue;
    }
    if (arg === '--scopes' || arg.startsWith('--scopes=')) {
      const value = arg === '--scopes' ? rest[(i += 1)] : arg.slice('--scopes='.length);
      if (value === undefined) return 'missing value for --scopes';
      if (value !== 'policy') return `invalid --scopes value "${value}" (expected "policy")`;
      policyScopes = true;
      continue;
    }
    let portValue: string | undefined;
    if (arg === '--port') {
      i += 1;
      portValue = rest[i];
      if (portValue === undefined) return 'missing value for --port';
    } else if (arg.startsWith('--port=')) {
      portValue = arg.slice('--port='.length);
    } else {
      return `unknown argument "${arg}"`;
    }
    const n = Number(portValue);
    if (!/^\d+$/.test(portValue) || !Number.isInteger(n) || n > 65535) {
      return `invalid --port value "${portValue}" (expected an integer 0-65535)`;
    }
    port = n;
  }
  return { manual, policyScopes, ...(port !== undefined ? { port } : {}) };
}

function reportFailure(deps: AuthorizeDeps, err: unknown): void {
  if (XError.is(err)) {
    deps.stderr(`x-mcp-ai authorize: [${err.kind}] ${err.message}`);
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  deps.stderr(`x-mcp-ai authorize: [api] unexpected failure — ${message}`);
}

// --- Browser (listener) flow ---------------------------------------------------------------

async function runListenerFlow(deps: AuthorizeDeps, args: AuthorizeArgs): Promise<number> {
  const timeoutMs = deps.oauth.callbackTimeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
  let mismatchReported = false;
  const exchanged = await runLoopbackSignIn(exchangeDeps(deps), {
    port: args.port ?? deps.oauth.callbackPort ?? 0,
    bindHint: 'Try --port <n> or --manual',
    returnTo: 'the terminal',
    onStateMismatch: () => {
      if (mismatchReported) return;
      mismatchReported = true;
      deps.stderr(
        'Rejected a callback whose state does not match this run (a stale browser tab, or another program on this machine) — still waiting for the real one.',
      );
    },
    present: async (authorizationUrl, redirectUri) => {
      deps.stdout(ONE_GRANT_NOTICE);
      deps.stdout('Open this URL in your browser to authorize x-mcp-ai:');
      deps.stdout(`  ${authorizationUrl}`);
      deps.stdout(
        `Waiting for the OAuth callback on ${redirectUri} (times out in ${String(Math.round(timeoutMs / 1000))} s)...`,
      );
      await tryOpenBrowser(deps, authorizationUrl);
      await deps.sleep(timeoutMs);
      // AUTH-13: a callback arriving after the timeout is rejected and reported.
      throw authError(
        `timed out after ${String(Math.round(timeoutMs / 1000))} s waiting for the OAuth callback — nothing was authorized; if this machine has no local browser, re-run with \`x-mcp-ai authorize --manual\``,
      );
    },
  });
  return persistAndReport(deps, exchanged);
}

/** The shared sign-in core reports its notes on this CLI's stdout. */
function exchangeDeps(deps: AuthorizeDeps): LoopbackSignInDeps {
  return {
    oauth: deps.oauth,
    http: deps.http,
    clock: deps.clock,
    random: deps.random,
    listen: deps.listen,
    note: deps.stdout,
  };
}

async function tryOpenBrowser(deps: AuthorizeDeps, url: string): Promise<void> {
  if (deps.openBrowser === undefined) return; // default: the URL is already printed
  let launched: boolean;
  try {
    launched = await deps.openBrowser(url);
  } catch {
    launched = false;
  }
  if (launched) return;
  // AUTH-16: launch failure falls back to manual instructions instead of hanging — the
  // wait below stays bounded by the callback timeout either way.
  deps.stderr(
    'Could not launch a browser — open the URL above manually; if this machine has no browser at all, re-run with `x-mcp-ai authorize --manual`.',
  );
}

// --- Manual (no-browser) flow (AUTH-16) -----------------------------------------------------

async function runManualFlow(deps: AuthorizeDeps, args: AuthorizeArgs): Promise<number> {
  const oauth = deps.oauth;
  const pkce = mintPkce(deps.random);
  const configuredPort = args.port ?? oauth.callbackPort ?? DEFAULT_MANUAL_REDIRECT_PORT;
  const nominalPort = configuredPort === 0 ? DEFAULT_MANUAL_REDIRECT_PORT : configuredPort;
  // No listener is opened (AUTH-16) — the redirect URI is nominal; the browser's
  // navigation to it fails and the user pastes the full URL back.
  const redirectUri = `http://${LOOPBACK_HOST}:${String(nominalPort)}${CALLBACK_PATH}`;
  const authorizationUrl = buildAuthorizationUrl(oauth, redirectUri, pkce);

  deps.stdout(ONE_GRANT_NOTICE);
  deps.stdout('Manual authorization (no browser is launched, no listener is opened):');
  deps.stdout('  1. Open this URL in any browser:');
  deps.stdout(`     ${authorizationUrl}`);
  deps.stdout(
    '  2. Approve the app. The browser will fail to load the redirect — that is expected.',
  );
  deps.stdout('  3. Copy the FULL redirect URL from the address bar and paste it below.');

  const input = (await deps.readLine('Redirect URL: ')).trim();
  if (input === '') {
    throw validationError(
      'no redirect URL was provided — re-run `x-mcp-ai authorize --manual` and paste the full redirect URL',
    );
  }
  const query = parseManualInput(input);
  if (query === null) {
    // A bare code is NOT accepted: without the query string the CSRF `state` cannot be
    // verified, and state verification is mandatory in manual mode too (AUTH-13/16).
    throw validationError(
      'could not parse the pasted value — paste the FULL redirect URL (a bare authorization code is not accepted because the `state` parameter must be verified)',
    );
  }
  const errorCode = query.get('error');
  if (errorCode !== null) {
    throw authError(
      `the authorization request was refused (${sanitizeOAuthCode(errorCode)}) — no tokens were issued`,
    );
  }
  if (query.get('state') !== pkce.state) {
    // AUTH-13 in manual clothing: same strict verification, same rejection.
    throw authError(
      'the pasted redirect URL carries a state that does not match this run (possible CSRF, or a URL from an older attempt) — the authorization was rejected; re-run `x-mcp-ai authorize --manual`',
    );
  }
  const code = query.get('code');
  if (code === null || code === '') {
    throw authError(
      'the pasted redirect URL carries no authorization code — the authorization was rejected',
    );
  }
  const exchanged = await exchangeCode(exchangeDeps(deps), code, pkce.verifier, redirectUri);
  return persistAndReport(deps, exchanged);
}

/**
 * Accepts a full redirect URL or its raw query string (`code=...&state=...`, with or
 * without the leading `?`). Returns `null` for anything else — notably a bare code.
 */
function parseManualInput(input: string): URLSearchParams | null {
  try {
    return new URL(input).searchParams;
  } catch {
    // Not an absolute URL — fall through to the query-string form.
  }
  const qs = input.startsWith('?') ? input.slice(1) : input;
  if (!qs.includes('=')) return null;
  const params = new URLSearchParams(qs);
  return params.has('code') || params.has('state') || params.has('error') ? params : null;
}

// --- Persistence ------------------------------------------------------------------------------

/**
 * Persist THROUGH THE PORT, then report success. The pair itself never reaches
 * stdout/stderr (T2 — tokens never enter output); a persist failure fails the run,
 * so exit code 0 always implies the tokens are on disk (or wherever the store puts them).
 */
async function persistAndReport(deps: AuthorizeDeps, exchanged: ExchangeResult): Promise<number> {
  try {
    await persistNewGrant(deps.tokenStore, exchanged.pair);
  } catch (err) {
    throw authError(
      'the tokens could not be persisted to the token store — nothing was saved; fix the token file location/permissions and re-run `x-mcp-ai authorize`',
      { cause: err },
    );
  }
  deps.stdout('Authorization complete — tokens persisted to the token store.');
  if (exchanged.scope !== undefined) deps.stdout(`Granted scopes: ${exchanged.scope}`);
  if (deps.lookUpAccount !== undefined) {
    const account = await deps.lookUpAccount(exchanged.pair.access_token).catch(() => undefined);
    if (account === undefined) {
      deps.stdout(
        'X did not say which account this is; `x_auth_status` in your MCP client shows it. No account is recorded beside the token, so a server with X_MCP_EXPECT_USER refuses it until you authorize again.',
      );
      return 0;
    }
    if (!(await recordGrant(deps.tokenStore, exchanged, account))) {
      deps.stderr(
        'The account could not be recorded beside the token, so a server with X_MCP_EXPECT_USER refuses it until you authorize again. The sign-in itself is stored.',
      );
    }
    deps.stdout(
      `Signed in as @${account.username}. Not the account you meant? Run \`x-mcp-ai revoke\`, switch accounts on x.com, then authorize again.`,
    );
    if (deps.expectUser !== undefined && !isExpectedUser(deps.expectUser, account)) {
      deps.stderr(
        `X_MCP_EXPECT_USER expects ${describeExpectedUser(deps.expectUser)}, but this sign-in is ${describeAccount(account)}: the server will refuse every X call with it.`,
      );
    }
  }
  return 0;
}

/**
 * Store the account and the granted scopes beside the pair this run has just persisted (PIN-1,
 * AUTH-24). Under the refresh lock, and only while that very pair is still the stored one: a pair
 * another process put there in between is not ours to label. `false` when nothing was recorded.
 */
async function recordGrant(
  store: TokenStore,
  minted: ExchangeResult,
  account: TokenAccount,
): Promise<boolean> {
  const scopes = parseTokenScopes(minted.scope?.split(' ').filter((scope) => scope !== ''));
  try {
    return await store.withLock(async () => {
      const current = await store.load();
      if (current?.access_token !== minted.pair.access_token) return false;
      await store.persist({ ...current, account, ...(scopes !== undefined ? { scopes } : {}) });
      return true;
    });
  } catch {
    return false;
  }
}

// --- Production adapters (composed by the integrator; NOT wired here) ------------------------

/** How long {@link createAccountLookup} waits; the tokens are already stored by then. */
const HANDLE_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * Production account lookup (AUTH-20): one `GET /2/users/me` with the new access token, sent
 * only to `baseUrl`; a redirect is not followed and nothing is retried. Anything but a 200
 * with a well-formed id and handle is `undefined`, so no foreign text reaches the terminal. The
 * request log line carries the path and status, never the token or the handle.
 */
export function createAccountLookup(
  baseUrl: string,
  dispatcher?: Dispatcher,
  requestLog?: TokenExchangeLog,
): (accessToken: string) => Promise<TokenAccount | undefined> {
  return async (accessToken) => {
    const url = new URL('/2/users/me', baseUrl);
    const startedAt = requestLog?.clock.now() ?? 0;
    const log = (status: number | null, error?: unknown): void => {
      requestLog?.logger.request({
        method: 'GET',
        path: url.pathname,
        status,
        ms: requestLog.clock.now() - startedAt,
        outcome: status === null ? 'network' : status === 200 ? 'ok' : 'http_error',
        ...(error !== undefined ? { error } : {}),
      });
    };
    let status: number;
    let text: string;
    try {
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(HANDLE_LOOKUP_TIMEOUT_MS),
        ...(dispatcher !== undefined ? { dispatcher } : {}),
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      log(null, err);
      return undefined;
    }
    log(status);
    if (status !== 200) return undefined;
    try {
      return parseTokenAccount((JSON.parse(text) as { data?: unknown } | null)?.data);
    } catch {
      return undefined;
    }
  };
}

/** Production stdin reader for `--manual` over `node:readline`. One question, one answer. */
export function createStdinReadLine(): (prompt: string) => Promise<string> {
  return (prompt) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(prompt, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
}

/** The slice of a spawned `ChildProcess` the browser opener relies on. */
export interface BrowserProcess {
  once(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  unref(): void;
}

/** The slice of `child_process.spawn` the browser opener relies on. */
export type BrowserSpawn = (
  command: string,
  args: readonly string[],
  options: { stdio: 'ignore'; detached: boolean },
) => BrowserProcess;

/** Injection points for {@link createSystemBrowserOpener}; each defaults to the real one. */
export interface SystemBrowserOpenerDeps {
  readonly spawn?: BrowserSpawn;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * How long an opener that has neither exited nor failed is given before it counts as
   * launched (default {@link BROWSER_LAUNCH_GRACE_MS}).
   */
  readonly graceMs?: number;
}

/**
 * `open` and most `xdg-open` backends hand the URL off and exit within milliseconds; some
 * `xdg-open` fallbacks (a `$BROWSER` set to a terminal browser) instead run the browser in
 * the foreground. An opener still alive after this grace has not failed to launch, so it
 * counts as launched — the wait stays bounded either way (AUTH-16).
 */
export const BROWSER_LAUNCH_GRACE_MS = 2_000;

/**
 * Production `openBrowser` (AUTH-16): spawns the platform's own URL opener, detached and
 * unref'd with stdio ignored, and resolves `false` on any launch failure so the flow falls
 * back to manual instructions instead of waiting out the callback timeout.
 *
 *   • darwin → `open <url>`, but not over SSH: an SSH session (`SSH_CONNECTION`/`SSH_TTY`)
 *     resolves `false` without spawning. Over SSH to a Mac, `open` launches a browser on
 *     the *remote* machine's own screen — a session the SSH user cannot see — and the
 *     loopback redirect it would produce never reaches the local listener either way, so
 *     spawning it only wastes the callback timeout. Unlike the `xdg-open` branch below,
 *     no `DISPLAY`/`WAYLAND_DISPLAY` check applies: macOS has no such notion, and a local
 *     (non-SSH) macOS session always has a real console to open into.
 *   • win32 → `rundll32 url.dll,FileProtocolHandler <url>`. Not `cmd /c start`: cmd would
 *     split the URL at every `&` of its query string, and escaping for cmd's parser on top
 *     of Node's own argv quoting is fragile. rundll32 takes the URL as a plain argument.
 *     No SSH check here — an `ssh`-to-Windows session is rare enough, and remote-launched
 *     GUI behavior varies enough across Windows SSH servers, that AUTH-16 leaves it to the
 *     generic launch-failure/timeout fallback instead of a platform-specific guess.
 *   • anything else → `xdg-open <url>`, but only with a graphical session: no `DISPLAY` and
 *     no `WAYLAND_DISPLAY`, or an SSH session (`SSH_CONNECTION`/`SSH_TTY`), resolves `false`
 *     without spawning — a browser there would open on the wrong machine, or not at all.
 *
 * The URL is a single argv element and is visible in the process table, which is why it
 * only ever carries `state` and the `code_challenge` — never the code or the verifier
 * (AUTH-13).
 */
export function createSystemBrowserOpener(
  deps: SystemBrowserOpenerDeps = {},
): (url: string) => Promise<boolean> {
  const spawn: BrowserSpawn = deps.spawn ?? nodeSpawn;
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const graceMs = deps.graceMs ?? BROWSER_LAUNCH_GRACE_MS;
  return (url) => {
    const command = browserCommand(platform, env, url);
    if (command === null) return Promise.resolve(false);
    return new Promise((resolve) => {
      // Armed first so every path below settles through `settle`, which disarms it.
      const timer = setTimeout(() => {
        settle(true);
      }, graceMs);
      const settle = (launched: boolean): void => {
        clearTimeout(timer);
        resolve(launched);
      };
      let child: BrowserProcess;
      try {
        child = spawn(command.file, command.args, { stdio: 'ignore', detached: true });
      } catch {
        settle(false);
        return;
      }
      // ENOENT (no `xdg-open` installed) and friends arrive here, asynchronously.
      child.once('error', () => {
        settle(false);
      });
      child.once('exit', (code) => {
        settle(code === 0);
      });
      child.unref();
    });
  };
}

function browserCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  url: string,
): { file: string; args: string[] } | null {
  const overSsh = isSet(env['SSH_CONNECTION']) || isSet(env['SSH_TTY']);
  if (platform === 'darwin') {
    // Over SSH, `open` launches a browser on the remote Mac's own screen — unreachable by
    // the SSH user — and the loopback redirect it produces can never reach this process's
    // listener either. Fall back to manual instructions instead of spawning it.
    return overSsh ? null : { file: 'open', args: [url] };
  }
  if (platform === 'win32') {
    return { file: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  }
  const graphical = isSet(env['DISPLAY']) || isSet(env['WAYLAND_DISPLAY']);
  if (!graphical || overSsh) return null;
  return { file: 'xdg-open', args: [url] };
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== '';
}
