// Auth/session tools (T-120): `x_auth_status` and `x_rate_limit_status`.
//
// These are COMPOSITION-ROOT tools (INT-6): they report on process/session state that is
// NOT reachable through the frozen `ToolContext`. `ToolContext = { ports, http, signal? }`
// and `Ports` carry no config, policy matrix, granted scopes, auth mode, or rate-limit
// table — so these tools cannot be plain `defineTool` constants. Instead a FACTORY closes
// over injected dependencies that the composition root (T-130) supplies:
// `createAuthTools(deps)` returns the two built tools with their handlers bound to `deps`.
// The `AuthToolDeps` interface below is the INT-6 seam the integrator wires.
//
// `x_auth_status` degrades under app-only auth (AUTH-15): no `me`, scopes may be empty, and
// a `note` explains that user-context tools are unavailable — a defined shape, never a 403.
// It also reports the X API version the last response named, and says so when that is newer
// than the one this release was checked against (DRIFT-8).
// `x_rate_limit_status` is pure-local: it dumps the in-process rate-limit table, no API call.
// With operator write caps set it also reports what is left of each (WRATE-11).

import { z } from 'zod';
import { defineTool } from '../core/tooldef.js';
import type { AnyToolDef, ToolContext, ToolOutput } from '../core/tooldef.js';
import type { RateLimitStatus, RateLimitTracker } from '../api/ratelimit.js';
import { CHECKED_API_VERSION, isNewerApiVersion } from '../api/http.js';
import type { WriteLimitReport, WriteRateGuard } from '../core/writerate.js';
import { getMe } from '../api/endpoints/auth.js';

// --- INT-6 dependency seam (wired by the composition root, T-130) ----------------------

/**
 * A read-only snapshot of the process's auth/session state, assembled by the composition
 * root from config, the resolved policy matrix, the active token/auth mode, and the detected
 * availability set. `x_auth_status` renders it; it never mutates it.
 */
export interface AuthSessionInfo {
  /** `user` when a user-context token is active; `app-only` for a bearer-only process. */
  readonly authMode: 'app-only' | 'user';
  /** The authenticated user — present ONLY in user mode (AUTH-15: absent under app-only). */
  readonly me?: { readonly id: string; readonly handle?: string };
  /** Granted OAuth scopes; may be empty or unknown under app-only auth. */
  readonly scopes: readonly string[];
  /** Availability classes currently enabled (per X_MCP_AVAILABILITY + account detection). */
  readonly availability: readonly string[];
  /** The resolved policy matrix: the active preset name and each policy cell's allow bit. */
  readonly policy: {
    readonly preset: string;
    readonly cells: Readonly<Record<string, boolean>>;
  };
  /**
   * Where the active credential lives (docs/04 T1/T17) — the BACKEND only.
   *
   * Deliberately not the path and not the permission bits, and that is a correction to the
   * older T1 wording rather than an omission (T-320 F10):
   *
   *  - The path is an absolute filesystem path, so it carries the operator's account name
   *    and home layout. `x_auth_status` output goes into the model's context and from there
   *    into transcripts, so the path is disclosed by `x-mcp-ai doctor` — an operator-facing
   *    surface reading its own terminal — and not by a tool (docs/12 §"Unlink the account").
   *  - The permission bits are only meaningful when read NOW. This snapshot is built once at
   *    composition time and never refreshed, so a `mode` field here would report the perms
   *    the file had at startup as though they were current — worse than silence. The live
   *    checks are the ones that already act: the file store REFUSES a group/other-writable
   *    token dir and warns once on a wider-than-`0600` token file (SEC-T13/T1), and
   *    `doctor` re-stats both on demand.
   *
   * What is left is exactly the part an agent can act on: which store to tell the operator
   * to look at.
   */
  readonly tokenStore: TokenStoreKind;
  /**
   * The active `X_MCP_BASE_URL`, present ONLY when it differs from the default (CFG-7).
   *
   * The startup banner already warns the operator, but the operator is not the one deciding
   * what to send: an agent reading `x_auth_status` should be able to tell that "X" is
   * actually some other host before it drafts a DM there. Absent means the real API — the
   * report says nothing rather than restating a constant on every call.
   *
   * A host outside `*.x.com` never receives credentials (F1 egress allowlist) and, under
   * oauth2, is refused at startup — so this is a disclosure, not the control.
   */
  readonly baseUrlOverride?: string;
}

/**
 * The credential backend in use: the OAuth2 token file (`X_MCP_TOKEN_FILE`), the OS keychain
 * (`X_MCP_TOKEN_KEYCHAIN=1`), or `env` — an app-only bearer read straight from the process
 * environment, which is the T17 leak surface (`ps e`, `/proc/<pid>/environ`, crash dumps).
 */
export type TokenStoreKind = 'env' | 'file' | 'keychain';

/** Supplies the current {@link AuthSessionInfo}. The composition root (T-130) implements it. */
export interface AuthSessionProvider {
  snapshot(): AuthSessionInfo;
}

/**
 * Everything the auth tools need beyond the frozen `ToolContext`. The composition root
 * (T-130) builds this once and passes it to {@link createAuthTools}. Only the read side of
 * the rate-limit tracker is needed (`status()` and the last seen `apiVersion()`), so a `Pick`
 * keeps the seam minimal — the tools never mutate rate-limit state.
 */
export interface AuthToolDeps {
  readonly session: AuthSessionProvider;
  readonly rateLimit: Pick<RateLimitTracker, 'status' | 'apiVersion'>;
  /** Q19 — the persisted write-rate guard's read side; absent when it is not configured. */
  readonly writeRate?: Pick<WriteRateGuard, 'snapshot'>;
  /** Demo mode (Q73): `x_auth_status` says so instead of naming an account or a token store. */
  readonly demo?: true;
}

// --- Handler report shape --------------------------------------------------------------

/** The rate-limit table, plus the operator's write caps when any is set (undeclared, 0 B). */
interface RateLimitReport extends RateLimitStatus {
  /** WRATE-11 — each cap in the shape a dry run reports. */
  readonly write_limits?: readonly WriteLimitReport[];
  /** Present when the write counter could not be read: the counts are the last ones seen. */
  readonly note?: string;
}

// Mutable builder for the agent-facing report: optional fields (`me`, `api_version`, `note`) are assigned
// only when present, so the emitted object satisfies exactOptionalPropertyTypes.
interface AuthStatusReport {
  auth_mode: AuthSessionInfo['authMode'];
  token_store?: TokenStoreKind;
  scopes: string[];
  availability: readonly string[];
  policy: AuthSessionInfo['policy'];
  base_url_override?: string;
  me?: { id: string; handle?: string };
  api_version?: string;
  note?: string;
}

const DEMO_NOTE =
  'Demo mode: no account is signed in and no token store is open. Answers are ' +
  'canned data and nothing is sent to X.';

const APP_ONLY_NOTE =
  'Running under app-only authentication: there is no authenticated user, so user-context ' +
  'tools (posting, DMs, home timeline, and private reads such as bookmarks/blocks/mutes) are ' +
  'unavailable. Granted scopes reflect the app context and may be empty.';

/** DRIFT-8: X served a newer minor version than the one this release was checked against. */
function newerApiNote(seen: string): string {
  return (
    `Warning: X served API version ${seen}; this release was checked against ${CHECKED_API_VERSION}. ` +
    'Responses may have changed; check for a newer x-mcp-ai release if results look wrong.'
  );
}

// Both tools take no input; a single strict empty schema is shared.
const EMPTY_INPUT = z.object({}).strict();

// --- Factory ---------------------------------------------------------------------------

/**
 * Build the two auth/session tools, binding each handler to `deps`. Returns
 * `[x_auth_status, x_rate_limit_status]` for the registry to collect (T-115).
 */
export function createAuthTools(deps: AuthToolDeps): AnyToolDef[] {
  // The handle a /2/users/me call resolved. One profile per process fixes the account for the
  // session (docs/04 T6), so it is fetched once and every later call is free.
  let fetchedHandle: string | undefined;
  const knownMe = (snap: AuthSessionInfo): AuthSessionInfo['me'] =>
    snap.me === undefined || snap.me.handle !== undefined || fetchedHandle === undefined
      ? snap.me
      : { id: snap.me.id, handle: fetchedHandle };

  const xAuthStatus = defineTool({
    name: 'x_auth_status',
    title: 'Auth status',
    description:
      'X (Twitter): report the active auth mode, the authenticated user (in user mode), ' +
      'granted OAuth scopes, the credential backend, detected availability, and the resolved ' +
      'policy matrix. Degrades to a defined shape under app-only auth (no user; a note ' +
      'explains the limitation).',
    policy: 'read:account',
    availability: 'app+user',
    scopes: ['users.read'],
    // Priced by the path the handler will take: only a user-mode session whose handle is not
    // known yet calls GET /2/users/me, which is not an Owned Read (review 11 F-4a). Every
    // other path reads the snapshot (or the cached handle) and makes no X call.
    cost: () => {
      const snap = deps.session.snapshot();
      const me = knownMe(snap);
      const fetchesMe = snap.authMode === 'user' && me !== undefined && me.handle === undefined;
      return { class: fetchesMe ? 'r:user' : 'local' };
    },
    annotations: { title: 'Auth status', readOnlyHint: true, openWorldHint: false },
    input: EMPTY_INPUT,
    phase: 1,
    handler: async (_input, ctx): Promise<ToolOutput> => {
      const snap = deps.session.snapshot();
      const report: AuthStatusReport = {
        auth_mode: snap.authMode,
        ...(deps.demo === true ? {} : { token_store: snap.tokenStore }),
        scopes: [...snap.scopes].sort(),
        availability: snap.availability,
        policy: snap.policy,
      };
      if (deps.demo === true) {
        report.note = DEMO_NOTE;
        return { data: report, summary: 'auth: demo (no account)' };
      }
      // CFG-7: only when it is actually overridden — see AuthSessionInfo.baseUrlOverride.
      if (snap.baseUrlOverride !== undefined) report.base_url_override = snap.baseUrlOverride;
      if (snap.authMode === 'user') {
        // User mode without a `me` snapshot is a degenerate composition-root state; we simply
        // omit `me` rather than invent one.
        const me = knownMe(snap);
        if (me !== undefined) {
          report.me = await resolveMe(me, ctx);
          if (me.handle === undefined) fetchedHandle = report.me.handle;
        }
      } else {
        report.note = APP_ONLY_NOTE; // AUTH-15 degraded shape.
      }
      // Read after resolveMe, whose own request may be the first to report a version.
      const seen = deps.rateLimit.apiVersion();
      if (seen !== undefined) {
        report.api_version = seen;
        if (isNewerApiVersion(seen)) {
          const warning = newerApiNote(seen);
          report.note = report.note === undefined ? warning : `${report.note} ${warning}`;
        }
      }
      return { data: report, summary: authSummary(report) };
    },
  });

  const xRateLimitStatus = defineTool({
    name: 'x_rate_limit_status',
    title: 'Rate-limit status',
    description:
      'X (Twitter): dump the in-process rate-limit table — per bucket (endpoint-class × ' +
      "auth-context), each tracked window's limit, remaining, reset time, and whether it is " +
      'currently exhausted. Reads local state only; makes no API call.',
    policy: 'read:account',
    availability: 'app+user',
    scopes: [],
    cost: 'local',
    annotations: { title: 'Rate-limit status', readOnlyHint: true, openWorldHint: false },
    input: EMPTY_INPUT,
    phase: 1,
    handler: (): Promise<ToolOutput> => {
      const status: RateLimitStatus = deps.rateLimit.status();
      const summary = `rate-limit: ${status.buckets.length} bucket(s) tracked`;
      const writes = deps.writeRate?.snapshot();
      if (writes === undefined || writes.limits.length === 0) {
        return Promise.resolve({ data: status, summary });
      }
      const report: RateLimitReport = {
        ...status,
        write_limits: writes.limits,
        ...(writes.note !== undefined ? { note: writes.note } : {}),
      };
      return Promise.resolve({
        data: report,
        summary: `${summary}; ${writes.limits.length} local write limit(s)`,
      });
    },
  });

  return [xAuthStatus, xRateLimitStatus];
}

/**
 * The one-line summary, which LEADS WITH THE ACTING ACCOUNT in user mode (docs/04 T6).
 *
 * T6 is "wrong-account writes": one profile per process means the account is fixed for the
 * session, so the defence is making it cheap for an agent to check WHICH account before it
 * writes. The summary is the part of a result that survives compaction into a transcript, so
 * the handle goes there and not only into `data.me`. With no handle resolvable (a failed
 * `/2/users/me`, AUTH-15) the id still pins the identity; app-only has no acting account at
 * all, and saying so is the point.
 */
function authSummary(report: AuthStatusReport): string {
  if (report.auth_mode !== 'user') return 'auth: app-only (no acting account)';
  const me = report.me;
  if (me === undefined) return 'auth: user (account unresolved)';
  return me.handle !== undefined ? `auth: user @${me.handle}` : `auth: user id ${me.id}`;
}

/**
 * Resolve the `me` block for user mode. When the snapshot already carries the handle it is
 * used verbatim; otherwise `getMe` enriches it best-effort — an `x_auth_status` read must
 * never hard-fail because the secondary `/2/users/me` call did, so a failure leaves `handle`
 * absent rather than propagating.
 */
async function resolveMe(
  me: NonNullable<AuthSessionInfo['me']>,
  ctx: ToolContext,
): Promise<{ id: string; handle?: string }> {
  if (me.handle !== undefined) return { id: me.id, handle: me.handle };
  try {
    const res = await getMe(ctx.http);
    const username = res.data?.username;
    if (username !== undefined && username !== '') return { id: me.id, handle: username };
  } catch {
    // Best-effort enrichment: a failed /2/users/me leaves the handle absent (AUTH-15-safe).
  }
  return { id: me.id };
}
