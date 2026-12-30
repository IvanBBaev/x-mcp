// Composition wiring for the serve path (T-130; docs/02 §5). Everything the frozen `core`
// must not touch is built here from a validated Config: real ports, the rate-limit tracker
// and its per-bucket recording http clients (INT-3), the session budget behind the atomic
// budget gate (INT-2), the config-derived auth session (INT-6), the resolver seam, the
// registered tools, the registry, and the protocol adapter. `src/index.ts` stays a thin
// entrypoint: parse env → compose → connect stdio.

import { randomBytes, randomUUID } from 'node:crypto';

import type { Server } from '@modelcontextprotocol/server';

import { createFileAuditSink } from '../api/auditlog.js';
import { mapHttpError } from '../api/errors.js';
import { createHttpClient } from '../api/http.js';
import type { AuthorizationProvider, ErrorMapper } from '../api/http.js';
import { createConfiguredTokenStore } from '../api/oauth2/store.js';
import { createFetchRefreshHttp, createOAuth2Auth } from '../api/oauth2/index.js';
import type { OAuth2Auth } from '../api/oauth2/index.js';
import {
  createFetchTokenExchangeHttp,
  createNodeLoopbackListen,
  runLoopbackSignIn,
} from '../api/oauth2/signin.js';
import type { LoopbackListen } from '../api/oauth2/signin.js';
import { persistNewGrant } from '../api/oauth2/grant.js';
import { pauseFlagReader } from '../api/pauseflag.js';
import { createRateLimitTracker, rateLimitKey } from '../api/ratelimit.js';
import type { RateLimitTracker } from '../api/ratelimit.js';
import { createHandleLookup } from '../api/endpoints/users.js';
import { createFileLedgerStore } from '../api/spendledger.js';
import { createFileWriteCountStore } from '../api/writecounter.js';
import type { AuditSink } from '../core/audit.js';
import { createSessionBudget, createSpendByTool } from '../core/budget.js';
import { createConfirmGate } from '../core/confirm.js';
import type { SessionBudget } from '../core/budget.js';
import type { Config } from '../core/config.js';
import type { WriteGuardFactory } from '../core/guards/guard.js';
import { buildWriteGuards } from '../core/guards/index.js';
import type { ReadPause } from '../core/guards/pause.js';
import { createSpendLedger } from '../core/ledger.js';
import { createLogger } from '../core/log.js';
import type { Logger } from '../core/log.js';
import type { LedgerStore, SpendLedger } from '../core/ledger.js';
import { authError } from '../core/errors.js';
import { resolvePolicy } from '../core/policy.js';
import type {
  Clock,
  Dispatcher,
  LogSink,
  Ports,
  Random,
  Sleep,
  TokenStore,
} from '../core/ports.js';
import { withAccountPin } from '../core/accountpin.js';
import { createRegistry } from '../core/registry.js';
import { createSignInGate } from '../core/signin.js';
import type { SignInGate } from '../core/signin.js';
import { createWriteRateGuard } from '../core/writerate.js';
import type { WriteCountStore, WriteRateGuard } from '../core/writerate.js';
import type { Registry } from '../core/registry.js';
import { createResolveCache } from '../core/resolve.js';
import type { HandleLookup, ResolveCache } from '../core/resolve.js';
import type { EndpointInvoker } from '../core/tooldef.js';
import { withDemoMark } from '../demo/registry.js';
import { createDemoLedgerStore, createDemoWriteCountStore } from '../demo/stores.js';
import { createDemoTransport } from '../demo/transport.js';
import { archiveTools } from '../tools/archive.js';
import { createAuthTools } from '../tools/auth.js';
import { communitiesTools } from '../tools/communities.js';
import { dmExtrasTools } from '../tools/dm-extras.js';
import { gateByAvailability } from '../tools/availability.js';
import { gateByPackage } from '../core/packages.js';
import type { ToolPackage } from '../core/packages.js';
import { dmTools } from '../tools/dm.js';
import { engagementTools } from '../tools/engagement.js';
import { graphTools } from '../tools/graph.js';
import { listsTools } from '../tools/lists.js';
import { listsExtrasTools } from '../tools/lists-extras.js';
import { createMediaTools } from '../tools/media.js';
import { postsTools } from '../tools/posts.js';
import { searchTools } from '../tools/search.js';
import { timelinesTools } from '../tools/timelines.js';
import { createUsageTools } from '../tools/usage.js';
import { createUsersTools } from '../tools/users.js';
import { createBudgetGate, createPolicyGate, createRateLimitGate } from './gates.js';
import { createProgressBridge, mediaProgressListener } from './progress.js';
import { createInputRounds } from './rounds.js';
import { buildMcpServer } from './server.js';
import { SHIPPED_SKILLS_DIR, readSkillFolder } from './skills.js';
import { createSessionProvider } from './session.js';
import { assertOutputSchemaCoverage } from './structured.js';

/**
 * Tool → endpoint-class bucket (INT-3). The bucket names the X API rate-limit family the
 * tool's endpoint(s) belong to; combined with the auth context it forms the tracker key
 * (`rateLimitKey`). `null` marks a local-only tool: no network, nothing to track. Every
 * registered tool MUST appear here — `composeServer` enforces it at startup, the same
 * fail-structurally stance as the registry's own construction guards (POL-1).
 */
const TOOL_BUCKETS: Readonly<Record<string, string | null>> = {
  x_auth_status: 'users', // its only call is GET /2/users/me
  x_rate_limit_status: null,
  x_post_get: 'tweets',
  x_user_get: 'users',
  x_search_recent: 'search',
  x_post_counts_recent: 'counts',
  // Phase-2 writes: POST and DELETE /2/tweets are limited as separate families on X,
  // so create/delete get distinct buckets rather than sharing a coarse 'tweets-write'.
  x_post_create: 'tweets-create',
  x_post_delete: 'tweets-delete',
  x_like_set: 'likes',
  x_repost_set: 'retweets',
  x_bookmark_set: 'bookmarks',
  // Phase-2 timelines: each endpoint carries its own X rate-limit family. The inline
  // GET /2/users/me some handlers issue trains the tool's own bucket, not 'users' —
  // an accepted INT-3 approximation (one client per tool).
  x_timeline_home: 'timeline-home',
  x_timeline_mentions: 'timeline-mentions',
  x_timeline_user: 'timeline-user',
  // Phase-3 social graph: POST/DELETE following, muting and blocking are separate X
  // rate-limit families, as are the two list-reads; user search is its own family too.
  x_follow_set: 'following-write',
  x_mute_set: 'muting',
  x_block_set: 'blocking',
  x_followers_list: 'followers',
  x_following_list: 'following',
  x_user_search: 'users-search',
  // Phase-3 lists: create/update/delete share the list-management family; each read
  // endpoint and each engagement toggle (follow/pin) is its own family.
  x_list_create: 'lists-manage',
  x_list_update: 'lists-manage',
  x_list_delete: 'lists-manage',
  x_list_get: 'lists-lookup',
  x_lists_owned: 'lists-owned',
  x_list_member_set: 'lists-members',
  x_list_members: 'lists-members',
  x_list_timeline: 'lists-timeline',
  x_list_follow_set: 'lists-follow',
  x_list_pin_set: 'lists-pin',
  // Phase-3 media: the chunked upload conversation (INIT/APPEND/FINALIZE) and the STATUS
  // poll are tracked as distinct families.
  x_media_upload: 'media-upload',
  x_media_status: 'media-status',
  // Phase-3 DMs: each lookup route carries its own family; sends are limited separately.
  x_dm_events_list: 'dm-events',
  x_dm_conversation_events_list: 'dm-events-conversation',
  x_dm_participant_events_list: 'dm-events-participant',
  x_dm_send: 'dm-send',
  // Phase-3 archive: full-archive search and counts are distinct families from the
  // recent-search buckets above.
  x_search_archive: 'search-archive',
  x_post_counts_archive: 'counts-archive',
  // Phase-3 usage: GET /2/usage/tweets is its own family, unrelated to any read endpoint.
  x_usage_get: 'usage',
  // Phase-3 completions (decisions/0002): reading bookmarks is a different X family from
  // writing them, and reply moderation is its own family separate from post delete.
  x_bookmarks_list: 'bookmarks-list',
  x_post_hide_reply: 'tweets-hidden',
  // Phase 3 roadmap convenience: internally N calls to POST /2/tweets, the same family as
  // x_post_create, so its preflight and every per-post call share that bucket.
  x_thread_create: 'tweets-create',
  // Q10 bookmark folders (OD-4): the two folder reads and the folder create are each their
  // own X rate-limit family (the reads at 50 / 15 min per user, docs.x.com 2026-11-20).
  x_bookmark_folders_list: 'bookmark-folders',
  x_bookmark_folder_posts: 'bookmark-folder-posts',
  x_bookmark_folder_create: 'bookmark-folders-create',
  // Q11 news: search and lookup are separate X rate-limit families (200 / 15 min per app
  // each; search also 200 / 15 min per user — docs.x.com rate-limits page, 2026-11-20).
  x_news_search: 'news-search',
  x_news_get: 'news-lookup',
  // Q12 articles: draft create and publish are distinct endpoints. X documents no rate limit
  // for either (docs.x.com rate-limits page has no /2/articles rows, 2026-11-20), so each
  // gets its own bucket that learns from the response headers.
  x_article_draft_create: 'articles-draft',
  x_article_publish: 'articles-publish',
  // Q88 communities (opt-in package): lookup and search are separate X rate-limit families
  // (300 / 15 min per app and per user each, docs.x.com rate-limits page, 2026-12-30).
  x_community_search: 'communities-search',
  x_community_get: 'communities-lookup',
  // Q89 dm-extras (opt-in package): the group create and the event delete are their own X
  // rate-limit rows (15 / 15 min and 300 / 15 min per user, docs.x.com rate-limits page,
  // 2026-12-30), apart from the two send routes of x_dm_send.
  x_dm_group_create: 'dm-conversations-create',
  x_dm_event_delete: 'dm-events-delete',
  // Q90 lists-extras (opt-in package): the docs.x.com rate-limits page has no row for
  // GET /2/lists/:id/followers (read 2026-12-31), so it gets its own bucket that learns from the
  // response headers rather than sharing the members family's.
  x_list_followers: 'lists-followers',
};

/** Test seams: override any port; production passes nothing and gets the real adapters. */
export interface ComposeOverrides {
  readonly clock?: Clock;
  readonly sleep?: Sleep;
  readonly random?: Random;
  readonly tokens?: TokenStore;
  readonly dispatcher?: Dispatcher;
  /**
   * AUTH-12 — the entrypoint's own startup check already printed the too-wide
   * token-file-permission warning; forwarded to {@link createConfiguredTokenStore} so the
   * real file-backed store's first `load()` does not print the identical finding again.
   * Ignored when `overrides.tokens` is set — a test-supplied store owns its own warning
   * behavior, if any.
   */
  readonly tokenFilePermissionAlreadyReported?: boolean;
  /** Q15 — replaces the file-backed spend-ledger store; used only when the ledger is on. */
  readonly ledgerStore?: LedgerStore;
  /** Q16 — replaces the file-backed write-audit sink; used only when `auditFile` is set. */
  readonly auditSink?: AuditSink;
  /** Q19 — replaces the file-backed write counter; used only when `writeLimits` is set. */
  readonly writeCounterStore?: WriteCountStore;
  /** Q23 — replaces the real loopback callback listener; used only when `signIn` is set. */
  readonly listen?: LoopbackListen;
  /** Q64 — replaces the shipped list of local write checks (core/guards). */
  readonly writeGuards?: readonly WriteGuardFactory[];
  /** Q68 — replaces the reader of the pause flag. Default: the file at `config.pauseFile`. */
  readonly readPause?: ReadPause;
  /**
   * Runtime stderr notices (the audit's one failure warning, the Q18 `proceed` fallback's one
   * unconfirmed-writes notice); default: a line through the composed logger.
   */
  readonly warn?: (message: string) => void;
  /**
   * Where log lines go (docs/04 §6): every request line and every notice the composed logger
   * writes. Default: `process.stderr`, one line each. Tests capture it here.
   */
  readonly logSink?: LogSink;
  /**
   * Q75 — the skills folder served over the skills extension and read for the search guide.
   * Default: the shipped `plugin/skills/`. `null`: no skills (and no guide).
   */
  readonly skillsDir?: string | null;
}

/** Everything the entrypoint (and the integrator) needs a handle on. */
export interface Composition {
  /** A protocol adapter for one connection. Everything it serves from is shared (ADR 0004). */
  readonly createServer: () => Server;
  readonly registry: Registry;
  readonly tracker: RateLimitTracker;
  readonly budget: SessionBudget;
  /** The stderr log layer every request line and notice goes through (docs/04 §6). */
  readonly logger: Logger;
  /**
   * The session-scoped user resolver seam (core/resolve): the memo cache plus the
   * `@handle` → id lookup over the users-bucket client. The cache is handed to every call
   * (`ToolContext.resolveCache`), so each tool that resolves a handle inline — timelines,
   * graph, lists, DMs — pays its by-username lookup once per process.
   */
  readonly resolver: { readonly cache: ResolveCache; readonly lookup: HandleLookup };
}

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** For a wait that may outlive its purpose: never holds the process open. */
const unrefSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** Production log sink: stderr only — stdout is the MCP wire (MCP-1). */
const stderrSink: LogSink = (line) => {
  process.stderr.write(`${line}\n`);
};

function defaultRandom(): Random {
  return {
    float: () => Math.random(),
    uuid: () => randomUUID(),
    bytes: (n) => new Uint8Array(randomBytes(n)),
  };
}

/**
 * Stand-in store for modes with nothing to persist: app-only never touches
 * `ports.tokens`. Both oauth2 backends — file (T-202) and keychain (T-308) — wire a REAL
 * store below. `withLock` still honours the single-flight contract shape.
 */
function stubTokenStore(): TokenStore {
  return {
    load: () => Promise.resolve(null),
    persist: () => Promise.resolve(),
    withLock: (fn) => fn(),
  };
}

/**
 * The host-scoped credential provider (AUTH-14). App-only mode signs with the operator's
 * bearer verbatim; oauth2 mode is handled by the machine-backed provider from
 * `createOAuth2Auth` (composed in `composeServer`); a user-context mode that resolves no
 * token store at all returns no provider — those requests then go out unauthenticated and
 * map to clean `auth` errors rather than crashing.
 */
function createAuthorizationProvider(config: Config): AuthorizationProvider | undefined {
  if (config.authMode === 'app-only' && config.bearerToken !== undefined) {
    const header = `Bearer ${config.bearerToken}`;
    return () => Promise.resolve(header);
  }
  return undefined;
}

/**
 * Wire the OAuth2 user-context auth surface (T-201/T-202/T-203) when the config resolves
 * a token store: the T-202 file backend or the T-308 keychain backend, chosen by
 * `createConfiguredTokenStore`. The store honours the test seam (`overrides.tokens`),
 * which is consulted FIRST so a test never has to own a real backend. Returns `undefined`
 * for every other mode — their behavior is unchanged.
 */
function composeOAuth2(
  config: Config,
  overrides: ComposeOverrides,
  clock: Clock,
  sleep: Sleep,
  dispatcher: Dispatcher | undefined,
  logger: Logger,
): OAuth2Auth | undefined {
  const store =
    overrides.tokens ??
    createConfiguredTokenStore(config, clock, sleep, {
      ...(overrides.tokenFilePermissionAlreadyReported !== undefined
        ? { permissionWarningAlreadyReported: overrides.tokenFilePermissionAlreadyReported }
        : {}),
      warn: (message) => logger.warn(message),
    });
  if (store === undefined || config.authMode !== 'oauth2') return undefined;
  return createOAuth2Auth({
    clock,
    store,
    refreshHttp: createFetchRefreshHttp({
      baseUrl: config.baseUrl,
      ...(config.oauth2.clientId !== undefined ? { clientId: config.oauth2.clientId } : {}),
      ...(config.oauth2.clientSecret !== undefined
        ? { clientSecret: config.oauth2.clientSecret }
        : {}),
      ...(dispatcher !== undefined ? { dispatcher } : {}),
      requestLog: { logger, clock },
    }),
  });
}

/**
 * The in-session sign-in's callback port (Q23). Fixed, because X only redirects to a callback
 * URL registered on the app, and this is the one the guides register.
 */
export const SIGN_IN_PORT = 8371;

/**
 * Q23: the sign-in gate over the same store the refresh machine reads, so the pair persisted
 * here is what the waiting call signs with. `undefined` unless `X_MCP_SIGN_IN=1` in oauth2 mode.
 */
function composeSignIn(
  config: Config,
  overrides: ComposeOverrides,
  ports: Ports,
  oauth2: OAuth2Auth | undefined,
  logger: Logger,
): SignInGate | undefined {
  const clientId = config.oauth2.clientId;
  if (config.signIn !== true || oauth2 === undefined || clientId === undefined) return undefined;
  const { store } = oauth2;
  const { clock, random } = ports;
  return createSignInGate({
    // A local-only tool never needs a token, and x_auth_status reports the session as it is:
    // it must answer without one, not ask for one (SIGNIN-3).
    covers: (tool) => TOOL_BUCKETS[tool.name] != null && tool.name !== 'x_auth_status',
    hasToken: async () => (await store.load()) !== null,
    newId: () => random.uuid(),
    sleep: overrides.sleep ?? unrefSleep,
    run: async (present) => {
      let mismatchReported = false;
      const { pair } = await runLoopbackSignIn(
        {
          oauth: {
            clientId,
            ...(config.oauth2.clientSecret !== undefined
              ? { clientSecret: config.oauth2.clientSecret }
              : {}),
            tokenUrl: new URL('/2/oauth2/token', config.baseUrl).toString(),
          },
          http: createFetchTokenExchangeHttp(ports.dispatcher, { logger, clock }),
          clock,
          random,
          listen: overrides.listen ?? createNodeLoopbackListen(),
          note: (line) => logger.warn(line),
        },
        {
          port: SIGN_IN_PORT,
          bindHint: 'Free the port, or sign in with `x-mcp-ai authorize --port <n>`',
          returnTo: 'your MCP client',
          onStateMismatch: () => {
            if (mismatchReported) return;
            mismatchReported = true;
            logger.warn(
              'Sign-in: rejected a callback whose state does not match this sign-in; still waiting for the real one.',
            );
          },
          present,
        },
      );
      try {
        await persistNewGrant(store, pair);
      } catch (err) {
        throw authError(
          'the tokens could not be persisted to the token store; fix the token file location or permissions',
          { cause: err },
        );
      }
      logger.info('Signed in to X from the session; the tokens are in the token store.');
    },
  });
}

/** Build the whole serve-path object graph from a validated Config. Pure wiring, no I/O. */
export function composeServer(config: Config, overrides: ComposeOverrides = {}): Composition {
  const clock = overrides.clock ?? { now: () => Date.now() };
  const sleep = overrides.sleep ?? defaultSleep;
  const random = overrides.random ?? defaultRandom();
  const dispatcher = overrides.dispatcher; // production: undefined → default dispatcher (CFG-7)
  // docs/04 §6: one logger for the whole serve path. The configured secrets are redacted by
  // value wherever they might appear, on top of the pattern set — defence in depth, since no
  // line is ever built from them.
  const logger = createLogger({
    level: config.logLevel,
    sink: overrides.logSink ?? stderrSink,
    clock,
    secrets: [config.bearerToken, config.oauth2.clientSecret],
  });
  // Q73 — demo mode: no token store, no authorization and no HTTP client is ever created, and an
  // injected one is ignored (DEMO-3).
  const demo = config.demo === true ? createDemoTransport() : undefined;
  const oauth2 =
    demo !== undefined
      ? undefined
      : composeOAuth2(config, overrides, clock, sleep, dispatcher, logger);
  // The oauth2 facade and `ports.tokens` must share ONE store instance (single-flight
  // locking, AUTH-2); other modes keep the inert stub unless a test injected its own.
  const tokens =
    demo !== undefined ? stubTokenStore() : (oauth2?.store ?? overrides.tokens ?? stubTokenStore());

  const ports: Ports = {
    clock,
    sleep,
    random,
    tokens,
    ...(dispatcher !== undefined ? { dispatcher } : {}),
  };

  const tracker = createRateLimitTracker(clock);
  const authContext: 'app' | 'user' = config.authMode === 'app-only' ? 'app' : 'user';
  const authorization =
    demo !== undefined ? undefined : (oauth2?.authorization ?? createAuthorizationProvider(config));

  const mapError: ErrorMapper = (status, headers, body) =>
    mapHttpError(status, headers, body, clock.now());

  // Each bucket's client signs via the provider; in oauth2 mode it is additionally
  // wrapped with the 401 → refresh → retry-once orchestration (§4A step 6, AUTH-8).
  // A bucket key wires both rate-limit seams to the tracker: the observer records every
  // response under it, and the 429 delay query reads the same bucket back (RATE-5).
  function clientFor(key?: string): EndpointInvoker {
    if (demo !== undefined) return demo;
    const client = createHttpClient({
      sleep,
      random,
      baseUrl: config.baseUrl,
      timeoutMs: config.timeoutMs,
      mapError,
      requestLog: { logger, clock, ...(key !== undefined ? { bucket: key } : {}) },
      ...(key !== undefined
        ? {
            onResponse: (status: number, headers: Headers) => tracker.record(key, headers, status),
            rateLimitRetryDelay: () => tracker.retryDelayMs(key),
          }
        : {}),
      ...(dispatcher !== undefined ? { dispatcher } : {}),
      ...(authorization !== undefined ? { authorization } : {}),
    });
    return oauth2 === undefined ? client : oauth2.withAuthRetry(client);
  }

  // One http client per endpoint-class bucket (INT-3): its response observer records every
  // response's rate-limit headers into the tracker under the bucket key — a 200 that says
  // `remaining: 0` trains the preflight table exactly as the 429 after it would (RATE-1),
  // so the refusal is a look-ahead, not a repeat suppressor (T-320 F6, closed). The error
  // mapper stays pure: mapping and tracking are separate seams of api/http. After a 429 the
  // client asks the tracker how far the bucket's reset is — the 429 itself already recorded
  // — and a GET within 5 s of it waits and retries once (RATE-5).
  const invokers = new Map<string, EndpointInvoker>();
  for (const bucket of new Set(Object.values(TOOL_BUCKETS))) {
    if (bucket === null) continue;
    invokers.set(bucket, clientFor(rateLimitKey(bucket, authContext)));
  }
  // Local-only tools still receive a working (non-recording, never-429-retrying) invoker,
  // defensively.
  const fallback = clientFor();
  const invokerFor = (toolName: string): EndpointInvoker => {
    const bucket = TOOL_BUCKETS[toolName];
    return (bucket != null ? invokers.get(bucket) : undefined) ?? fallback;
  };

  const policy = resolvePolicy({
    preset: config.policy.preset,
    allow: config.policy.allow,
    deny: config.policy.deny,
  });
  const budget = createSessionBudget({
    mode: config.budget.mode,
    ...(config.budget.creditUsd !== undefined ? { limit: config.budget.creditUsd } : {}),
  });
  // Per-tool share of the same estimate: written only by the budget gate, read by x_usage_get.
  const spend = createSpendByTool();
  // Q15 — the persisted daily/monthly ledger, only when the operator configured it (LEDGER-1).
  const ledgerFile = config.budget.ledgerFile;
  const ledger: SpendLedger | undefined =
    ledgerFile === undefined
      ? undefined
      : createSpendLedger({
          store:
            demo !== undefined
              ? createDemoLedgerStore()
              : (overrides.ledgerStore ?? createFileLedgerStore(ledgerFile)),
          clock,
          mode: config.budget.mode,
          ...(config.budget.dailyUsd !== undefined ? { dailyUsd: config.budget.dailyUsd } : {}),
          ...(config.budget.monthlyUsd !== undefined
            ? { monthlyUsd: config.budget.monthlyUsd }
            : {}),
        });

  // Q16 — the write audit, only when the operator configured a file (AUDIT-1). Its one failure
  // notice is an `error` line (a lost audit record is a real failure, so `X_MCP_LOG_LEVEL=error`
  // still shows it); the confirm fallback's notice below is a `warn` line. Neither is written
  // under `silent`.
  const warn = overrides.warn ?? ((message: string): void => logger.warn(message));
  const auditFailure = overrides.warn ?? ((message: string): void => logger.error(message));
  const audit: AuditSink | undefined =
    config.auditFile === undefined
      ? undefined
      : (overrides.auditSink ??
        createFileAuditSink(config.auditFile, {
          now: () => clock.now(),
          warn: auditFailure,
          ...(config.profile !== undefined ? { profile: config.profile.name } : {}),
        }));

  // Q19 — the persisted write-rate guard, only when the operator configured it (WRATE-1).
  const writeLimits = config.writeLimits;
  const writeRate: WriteRateGuard | undefined =
    writeLimits === undefined
      ? undefined
      : createWriteRateGuard({
          store:
            demo !== undefined
              ? createDemoWriteCountStore()
              : (overrides.writeCounterStore ?? createFileWriteCountStore(writeLimits.file)),
          clock,
          limits: writeLimits.limits,
        });

  const session = createSessionProvider(config, policy);
  // WP-3.3 bridge: the media package's per-segment events reach the client as
  // notifications/progress, but only for a tools/call that sent a progressToken — the
  // adapter binds that call's signal, the listener routes each event by the signal it carries.
  const progress = createProgressBridge();
  // Q84 (ADR 0005) — one entry per `src/tools/<package>.ts` module, in registration order. The
  // standard packages are always registered; an opt-in package only when `X_MCP_PACKAGES`
  // names it (core/packages).
  const packages: readonly ToolPackage[] = [
    {
      name: 'auth',
      tools: createAuthTools({
        session,
        rateLimit: tracker,
        ...(demo !== undefined ? { demo: true } : {}),
        ...(writeRate !== undefined ? { writeRate } : {}),
      }),
    },
    { name: 'posts', tools: postsTools },
    {
      name: 'users',
      tools: createUsersTools({
        credentialMode: config.authMode === 'app-only' ? 'app-only' : 'user',
      }),
    },
    { name: 'search', tools: searchTools },
    { name: 'engagement', tools: engagementTools },
    { name: 'timelines', tools: timelinesTools },
    { name: 'graph', tools: graphTools },
    { name: 'lists', tools: listsTools },
    // INT-6 factory, NOT the default-deny `mediaTools` export: `X_MCP_MEDIA_DIR` lives in
    // Config, and `ToolContext` deliberately carries no config, so the directory can only
    // reach x_media_upload by being closed over here. Registering the unbound instances
    // would make every upload refuse with "no media directory is configured" even when the
    // operator set one (MEDIA-5's fail-closed default, misapplied).
    {
      name: 'media',
      tools: createMediaTools({
        ...(config.mediaDir !== undefined ? { mediaDir: config.mediaDir } : {}),
        onProgress: mediaProgressListener(progress),
        warn: (message) => logger.warn(message),
      }),
    },
    { name: 'dm', tools: dmTools },
    { name: 'archive', tools: archiveTools },
    // INT-6, like createAuthTools: the report reads process state (the session credit
    // estimate) that the frozen ToolContext does not carry, so the budget is injected here.
    // Only the READ side of the budget is in the seam's type — the tool cannot charge.
    {
      name: 'usage',
      tools: createUsageTools({
        budget,
        spend,
        ...(ledger !== undefined ? { ledger } : {}),
        ...(writeRate !== undefined ? { writeRate } : {}),
      }),
    },
    // Opt-in packages (registered only when X_MCP_PACKAGES names them).
    { name: 'communities', tools: communitiesTools },
    { name: 'dm-extras', tools: dmExtrasTools },
    { name: 'lists-extras', tools: listsExtrasTools },
  ];
  const tools = packages.flatMap((pkg) => pkg.tools);
  for (const tool of tools) {
    if (!(tool.name in TOOL_BUCKETS)) {
      // Same fail-at-construction stance as the registry's duplicate/unknown-cell guards.
      throw new Error(`no rate-limit bucket mapping for tool "${tool.name}" (INT-3)`);
    }
  }
  // REND-11: a tool that renders structured content without a published schema is a wiring
  // bug. Asserted over EVERY built tool, not just the registered ones, so a tool that is
  // merely gated out today cannot ship schema-less and surface later.
  assertOutputSchemaCoverage(tools.map((tool) => tool.name));

  // Availability class-gating (docs/01 §3.3, T-306): tools whose availability class is not
  // in the operator-resolved set are dropped BEFORE registration — never listed, never
  // callable (contrast POL-7, where denied tools stay listed + annotated). Every v1 tool
  // declares a base class (`app+user` / `user-only`), so `gate.excluded` is empty today;
  // the partition is wired now so future gated-class tools cannot bypass it.
  // Q84 — the package filter runs first and decides what exists; availability then drops the
  // tools the account cannot reach. A tool of an opt-in package that is off is neither listed
  // nor callable, and its call is refused as not enabled (PKG-2, PKG-3).
  const enabled = gateByPackage(packages, config.packages ?? []);
  const gate = gateByAvailability(enabled.registered, config.availability);

  const signIn = composeSignIn(config, overrides, ports, oauth2, logger);

  const bucketKey = (tool: { readonly name: string }): string | null => {
    const bucket = TOOL_BUCKETS[tool.name];
    return bucket == null ? null : rateLimitKey(bucket, authContext);
  };
  const pipeline = createRegistry(gate.registered, {
    ...(signIn !== undefined ? { signIn } : {}),
    policy: createPolicyGate(policy, config.policy.hideDenied),
    budget: createBudgetGate(budget, spend, ledger, config.budget.maxCallUsd),
    rateLimit: {
      ...createRateLimitGate(tracker, bucketKey),
      // Q70 — the same bucket, read back after the call for `meta.rate_limit`.
      windows: (tool) => {
        const key = bucketKey(tool);
        return tracker.status().buckets.find((b) => b.key === key)?.windows ?? [];
      },
    },
    // AUTH-17 / OD-1: a call whose endpoint cannot take this process's credential is refused
    // locally, before the budget charge. The tools stay registered (no surface change).
    credentialMode: config.authMode === 'app-only' ? 'app-only' : 'user',
    ...(enabled.notEnabled.size > 0 ? { notEnabled: enabled.notEnabled } : {}),
    // Q64 — the local write checks the configuration turns on, after the kill switch (Q68).
    guards: buildWriteGuards(
      { config, readPause: overrides.readPause ?? pauseFlagReader(config.pauseFile) },
      overrides.writeGuards,
    ),
    ...(audit !== undefined ? { audit } : {}),
    ...(writeRate !== undefined ? { writeRate } : {}),
    // Q18 — human confirmation of writes, only when the operator configured it (CONFIRM-1).
    // The `proceed` fallback's one notice goes to stderr like the audit's.
    ...(config.confirmWrites !== undefined
      ? { confirm: createConfirmGate(config.confirmWrites, warn) }
      : {}),
  });
  // Q61 — the account pin; without `X_MCP_EXPECT_USER` this is the pipeline itself (PIN-5).
  const pinned = withAccountPin(pipeline, {
    expected: config.expectUser,
    tokens,
    reachesX: (tool) => TOOL_BUCKETS[tool.name] != null,
    audit,
  });
  const registry = demo !== undefined ? withDemoMark(pinned) : pinned;

  const resolver = {
    cache: createResolveCache(),
    lookup: createHandleLookup(invokerFor('x_user_get')),
  };
  const rounds = createInputRounds({ clock, random });
  // Q75 — the shipped skills, read once for every connection. A package without the folder is
  // broken, not configured: say so once, and serve no skills.
  const skillsDir = overrides.skillsDir === undefined ? SHIPPED_SKILLS_DIR : overrides.skillsDir;
  const skills =
    skillsDir === null
      ? undefined
      : readSkillFolder(skillsDir, (name) => registry.get(name) !== undefined);
  if (skillsDir !== null && skills === undefined) {
    warn(`skills: no skill found in ${skillsDir}; the skills extension is off`);
  }
  const createServer = (): Server =>
    buildMcpServer({
      registry,
      ports,
      invokerFor,
      rounds,
      resolveCache: resolver.cache,
      progress,
      ...(config.requireApproval !== undefined ? { requireApproval: config.requireApproval } : {}),
      // Q74 — the resources read the same state as the auth and usage tools, never X.
      resources: {
        registry,
        session,
        budget,
        spend,
        rateLimit: tracker,
        ...(ledger !== undefined ? { ledger } : {}),
        ...(writeRate !== undefined ? { writeRate } : {}),
        ...(demo !== undefined ? { demo: true } : {}),
        ...(skills !== undefined ? { skills } : {}),
      },
    });

  return { createServer, registry, tracker, budget, logger, resolver };
}
