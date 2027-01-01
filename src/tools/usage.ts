// Platform usage + session-spend tool (docs/03 `x_usage_get`). Owned by the T-317 usage slice
// (WP-3.11), whose go/no-go the T-010 fact-check resolved GO-scoped: docs/01 §3.5 verified
// (2026-07-22) that `GET /2/usage/tweets` still exists under pay-per-use, is gated only on an
// approved developer account (no tier), and reports POST-READ COUNTS against the 3 M/month
// project cap — never dollar or credit spend. So this tool ships as a read-cap reporter, not
// as a credit-spend mirror.
//
// This is a COMPOSITION-ROOT tool (INT-6), like tools/auth: half of what docs/03 promises —
// "local session-spend budget state" — is process state that the frozen `ToolContext`
// (`{ ports, http, signal? }`) does not carry. A factory closes over the injected budget:
// `createUsageTools({ budget })`, wired by the composition root (T-130).
//
// The corner cases this tool exists to keep honest:
//  - COST-1: the credit budget is operator-set and model-immutable. The input schema is
//    `.strict()` and carries NO limit/mode/reset key, so an agent cannot raise or clear the
//    cap by "reporting" on it; the tool only reads.
//  - COST-2: the local session estimate is never seeded from a usage API. These platform
//    counts are rendered ALONGSIDE the estimate, never folded into it — the handler calls
//    `budget.total()` and nothing else; there is no write path from the response to the counter.
//  - COST-7: the 3 M posts/month cap is surfaced as the platform states it (and verbatim as a
//    `billing` error when actually hit). The server does not pre-track it between sessions,
//    which is exactly why an on-demand read of the platform's own number is useful.
//  - DRIFT-1: every response field is optional and the counters come back as JSON strings on
//    this endpoint, so the response is read defensively and a missing block degrades to a
//    stated "unknown", never to a silent zero.

import { z } from 'zod';

import { defineTool } from '../core/tooldef.js';
import type { AnyToolDef, ToolOutput } from '../core/tooldef.js';
import type { BudgetMode, SessionBudget, SpendByTool } from '../core/budget.js';
import type { LedgerSnapshot, SpendLedger } from '../core/ledger.js';
import type { WriteRateGuard, WriteRateSnapshot } from '../core/writerate.js';
import { validationError } from '../core/errors.js';
import { toIso } from '../core/render.js';
import { sanitizePlatformText } from '../core/sanitize.js';
import { getUsage } from '../api/endpoints/usage.js';
import type { RawClientAppUsage, RawDailyUsage, RawUsageResponse } from '../api/endpoints/usage.js';

// --- INT-6 dependency seam (wired by the composition root, T-130) ----------------------

/**
 * Everything this tool needs beyond the frozen `ToolContext`. Only the READ side of the
 * session budget is taken (`limit`, `mode`, `total`) — deliberately not `reserve`, so the
 * seam itself makes it impossible for this tool to mutate the counter (COST-1/COST-2).
 */
export interface UsageToolDeps {
  readonly budget: Pick<SessionBudget, 'limit' | 'mode' | 'total'>;
  /** Read side of the per-tool attribution; absent → `by_tool` is never reported. */
  readonly spend?: Pick<SpendByTool, 'snapshot'>;
  /** Read side of the persisted Q15 ledger; absent (ledger off) → `spend_ledger` is omitted. */
  readonly ledger?: Pick<SpendLedger, 'snapshot'>;
  /** Read side of the Q19 write-rate guard; absent (guard off) → `write_limits` is omitted. */
  readonly writeRate?: Pick<WriteRateGuard, 'snapshot'>;
}

// --- Rendered report shape ------------------------------------------------------------

/** One day of the project-wide read series. */
export interface UsageDaily {
  readonly date: string;
  readonly posts_read: number;
}

/** One client app's share of the reads in the requested window. */
export interface UsageByApp {
  readonly client_app_id: string;
  readonly posts_read: number;
}

/** The platform's own accounting: counts against the monthly project cap, never dollars. */
export interface PlatformUsage {
  readonly project_id?: string;
  readonly posts_read: number;
  readonly cap?: number;
  /** `posts_read` as a percentage of `cap`, 1 dp. Absent when the cap is unknown or zero. */
  readonly percent_used?: number;
  readonly cap_reset_day?: number;
  readonly daily?: readonly UsageDaily[];
  readonly by_app?: readonly UsageByApp[];
}

/** The local, in-process credit estimate (COST-2/COST-3) — advisory, not a platform ledger. */
export interface SessionBudgetReport {
  readonly spent_usd: number;
  readonly mode: BudgetMode;
  readonly limit_usd?: number;
  readonly remaining_usd?: number;
  /** `spent_usd` as a percentage of `limit_usd`, 1 dp. Absent when uncapped (COST-1). */
  readonly percent_used?: number;
  /** Tool name → USD this session, highest first. Absent until some tool has spent. */
  readonly by_tool?: Readonly<Record<string, number>>;
}

/** The compact `x_usage_get` payload. */
export interface UsageReport {
  readonly platform: PlatformUsage;
  readonly session_budget: SessionBudgetReport;
  /** Q15 — the persisted UTC day/month totals; present only when the operator enabled them. */
  readonly spend_ledger?: LedgerSnapshot;
  /** Q19 — write calls this UTC hour/day and the operator's caps; present only when enabled. */
  readonly write_limits?: WriteRateSnapshot;
  readonly note: string;
}

// --- Notes ----------------------------------------------------------------------------

/**
 * Stated on every compact result so the two halves are never conflated. Deliberately
 * self-contained (no doc paths): the agent reading it cannot open this repo's docs.
 */
const USAGE_NOTE =
  'Platform figures are post-READ COUNTS against the monthly project cap, not money: X ' +
  'exposes no credit- or dollar-spend API, so no tool here can report actual billed spend. ' +
  'session_budget is a local advisory estimate kept by this process — it starts at zero on every ' +
  'restart, is computed from a static per-endpoint price table, and is never seeded or ' +
  'corrected from these platform counts. Its limit is operator-set and cannot be changed from ' +
  'within this session. The monthly cap is reported exactly as the platform states it and is ' +
  'not tracked between sessions.';

/** Added when the persisted ledger (Q15) is on, so the "starts at zero" above is not misread. */
const LEDGER_NOTE =
  'spend_ledger is the same local estimate persisted across restarts, per UTC day and UTC ' +
  'month, and shared by every process that uses the same ledger file; its daily and monthly ' +
  'limits are operator-set too.';

/** Added when the write-rate guard (Q19) is on. */
const WRITE_LIMITS_NOTE =
  'write_limits counts write calls (posts, replies, DMs, deletes, list and bookmark changes — ' +
  'each post of a thread counts as one) per UTC hour and UTC day, persisted across restarts and shared by ' +
  'every process that uses the same counter file; its limits are operator-set too, and a call ' +
  'over one is refused before anything is sent or charged.';

/** DRIFT-1: a report can include a cap and daily rows without the cycle count. */
const DEGRADED_NOTE =
  'The project read count is UNKNOWN, not zero. The required platform.posts_read field ' +
  'uses 0 as a placeholder when X omits the count or returns an unreadable value.';

/**
 * Quote the platform's own reason for an empty report (REND-2: a 200 body may carry
 * `errors[]` instead of `data`), so a degraded result says WHY rather than only that it is
 * degraded. One sentence, first error only.
 *
 * The text is X's, not a user's — but it is still THIRD-PARTY text on its way into the
 * model's context, so it goes through `sanitizePlatformText` (strip C0/C1, bidi and
 * invisible code points, cap at `FIELD_CAPS.errorText`) exactly like the error payload does
 * on the failure path (T-320 F3). "Trusted origin" is not a property of the bytes; assuming
 * it here is what left the error path unguarded in the first place.
 */
function platformReason(res: RawUsageResponse): string[] {
  const first = res?.errors?.[0];
  if (first === undefined || first === null) return [];
  const reason = [first.title, first.detail]
    .map((s) => (typeof s === 'string' ? sanitizePlatformText(s) : undefined))
    .filter((s) => s !== undefined && s !== '')
    .join(': ');
  return reason === '' ? [] : [`Platform reason: ${reason}`];
}

// --- Defensive coercion (DRIFT-1) -----------------------------------------------------

/** Round to 1 dp for percentages. */
function pct(part: number, whole: number): number | undefined {
  if (!Number.isFinite(whole) || whole <= 0) return undefined;
  return Math.round((part / whole) * 1000) / 10;
}

/** Round money to 6 dp so binary-float tails never surface in the report. */
function usd(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Read a counter that the endpoint may return as a number, as a numeric string, or not at
 * all. Anything unparseable becomes `undefined` — never a fabricated 0.
 */
function toCount(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Missing usage defaults to zero. A malformed observation contributes no measurement. */
function dayCount(day: RawDailyUsage | null): number | undefined {
  if (!day || typeof day !== 'object' || Array.isArray(day)) return undefined;
  return day.usage === undefined ? 0 : toCount(day.usage);
}

/**
 * Date can roll February 29 into March in a non-leap year. Check the source day before
 * converting the full timestamp, since an offset can move a valid reading across midnight UTC.
 */
function dailyInstant(value: unknown): string | undefined {
  if (typeof value === 'number') return toIso(value);
  if (typeof value !== 'string') return undefined;
  const stamp = value.trim();
  const day = stamp.slice(0, 10);
  if (toIso(day)?.slice(0, 10) !== day) return undefined;
  return toIso(stamp);
}

function appCount(days: readonly (RawDailyUsage | null)[]): number | undefined {
  let total = 0;
  let measured = days.length === 0;
  for (const day of days) {
    const count = dayCount(day);
    if (count === undefined) continue;
    total += count;
    if (!Number.isSafeInteger(total)) return undefined;
    measured = true;
  }
  return measured ? total : undefined;
}

// --- days clamp -----------------------------------------------------------------------

const DAYS_MIN = 1;
const DAYS_MAX = 90;

/**
 * Clamp the daily-breakdown window into the documented 1-90 range. `days` is not a paging
 * `max_results`, so core/paginate's PAGE_BOUNDS does not model it; the clamp is local and
 * reports itself in the note rather than silently rewriting the caller's intent.
 */
function clampDays(requested: number): { value: number; note?: string } {
  if (!Number.isInteger(requested)) throw validationError('days must be a whole number.');
  if (requested < DAYS_MIN) {
    return { value: DAYS_MIN, note: `days ${requested} raised to the minimum of ${DAYS_MIN}.` };
  }
  if (requested > DAYS_MAX) {
    return { value: DAYS_MAX, note: `days ${requested} lowered to the maximum of ${DAYS_MAX}.` };
  }
  return { value: requested };
}

/** A malformed breakdown must not discard the totals or unrelated rows (DRIFT-1). */
function usageRows<T>(value: unknown): readonly (T | null)[] | undefined {
  return Array.isArray(value) ? (value as readonly (T | null)[]) : undefined;
}

/**
 * The project's daily series in either shape (DRIFT-5): the `{project_id, usage[]}` object of
 * X's OpenAPI document or a bare array. Anything else is an absent breakdown, not a failure.
 */
function dailySeries(
  daily: NonNullable<RawUsageResponse['data']>['daily_project_usage'],
): readonly (RawDailyUsage | null)[] {
  if (typeof daily !== 'object' || daily === null) return [];
  const series: unknown = 'usage' in daily ? daily.usage : daily;
  return usageRows<RawDailyUsage>(series) ?? [];
}

// --- Rendering ------------------------------------------------------------------------

function renderPlatform(
  data: RawUsageResponse['data'],
  postsRead: number | undefined,
): PlatformUsage {
  const cap = toCount(data?.project_cap);
  const capResetDay = toCount(data?.cap_reset_day);

  const daily: UsageDaily[] = [];
  for (const day of dailySeries(data?.daily_project_usage)) {
    const date = dailyInstant(day?.date);
    const count = dayCount(day);
    if (date === undefined || count === undefined) continue;
    daily.push({ date, posts_read: count });
  }

  const byApp: UsageByApp[] = [];
  for (const app of usageRows<RawClientAppUsage>(data?.daily_client_app_usage) ?? []) {
    if (typeof app?.client_app_id !== 'string' || app.client_app_id.trim() === '') continue;
    // An omitted series defaults to empty. An explicit null is a malformed breakdown.
    const days = app.usage === undefined ? [] : usageRows<RawDailyUsage>(app.usage);
    if (days === undefined) continue;
    const total = appCount(days);
    if (total === undefined) continue;
    byApp.push({ client_app_id: app.client_app_id, posts_read: total });
  }

  const percent = postsRead !== undefined && cap !== undefined ? pct(postsRead, cap) : undefined;
  return {
    ...(typeof data?.project_id === 'string' ? { project_id: data.project_id } : {}),
    posts_read: postsRead ?? 0,
    ...(cap !== undefined ? { cap } : {}),
    ...(percent !== undefined ? { percent_used: percent } : {}),
    ...(capResetDay !== undefined ? { cap_reset_day: capResetDay } : {}),
    ...(daily.length > 0 ? { daily } : {}),
    ...(byApp.length > 0 ? { by_app: byApp } : {}),
  };
}

function renderBudget(deps: UsageToolDeps): SessionBudgetReport {
  const { budget } = deps;
  const spent = usd(budget.total());
  const byTool = deps.spend?.snapshot() ?? {};
  const attribution = Object.keys(byTool).length > 0 ? { by_tool: byTool } : {};
  const limit = budget.limit;
  if (limit === undefined) return { spent_usd: spent, mode: budget.mode, ...attribution };
  const percent = pct(spent, limit);
  return {
    spent_usd: spent,
    mode: budget.mode,
    limit_usd: usd(limit),
    remaining_usd: usd(Math.max(0, limit - spent)),
    ...(percent !== undefined ? { percent_used: percent } : {}),
    ...attribution,
  };
}

// --- Factory --------------------------------------------------------------------------

/**
 * Build the usage tools, binding the handler to `deps`. Returns `[x_usage_get]` for the
 * registry to collect (T-115); the composition root spreads it like `createAuthTools`.
 */
export function createUsageTools(deps: UsageToolDeps): AnyToolDef[] {
  const xUsageGet = defineTool({
    name: 'x_usage_get',
    title: 'Usage and spend',
    description:
      'X (Twitter): report the post-read consumption of the current billing cycle against the ' +
      'monthly project cap (with an optional per-day and per-app breakdown), alongside the ' +
      'local credit-spend estimate for this session. The platform numbers are READ COUNTS, ' +
      'not money — X ' +
      'publishes no spend API — and the session estimate is a local, advisory figure that ' +
      'resets when the server restarts. Use it to check headroom before a high-volume read.',
    policy: 'read:account',
    availability: 'app+user',
    // `GET /2/usage/tweets` accepts ONLY an app-only bearer (OpenAPI 2.174 `security`,
    // reviews/12 F-1). Under `oauth2` the registry refuses the call locally, before the
    // charge (AUTH-17, OD-1).
    credential: 'app-only',
    // The endpoint authenticates with the app bearer token on an approved developer account
    // and names no user-level OAuth scope, so none is declared rather than inventing one.
    scopes: [],
    cost: 'owned',
    annotations: { title: 'Usage and spend', readOnlyHint: true, openWorldHint: true },
    phase: 3,
    input: z
      .object({
        days: z
          .number()
          .int()
          .optional()
          .describe(
            'Days of daily breakdown to return (1-90; the API defaults to 7). Out-of-range ' +
              'values are clamped.',
          ),
        raw: z
          .boolean()
          .optional()
          .describe('Return the exact API JSON instead of the compact report.'),
      })
      .strict(),
    handler: async (input, ctx): Promise<ToolOutput> => {
      const clamp = input.days !== undefined ? clampDays(input.days) : undefined;
      const res = await getUsage(ctx.http, clamp !== undefined ? { days: clamp.value } : {});

      if (input.raw === true) {
        return { data: res, summary: 'Raw usage response.' };
      }

      // Keep absence distinct from a measured zero until the compact schema needs a number.
      const postsRead = toCount(res?.data?.project_usage);
      const platform = renderPlatform(res?.data, postsRead);
      const notes = [
        ...(postsRead === undefined ? [DEGRADED_NOTE, ...platformReason(res)] : []),
        ...(clamp?.note !== undefined ? [clamp.note] : []),
        USAGE_NOTE,
        ...(deps.ledger !== undefined ? [LEDGER_NOTE] : []),
        ...(deps.writeRate !== undefined ? [WRITE_LIMITS_NOTE] : []),
      ];
      const ledger = deps.ledger?.snapshot();
      const writeLimits = deps.writeRate?.snapshot();
      const report: UsageReport = {
        platform,
        session_budget: renderBudget(deps),
        ...(ledger !== undefined ? { spend_ledger: ledger } : {}),
        ...(writeLimits !== undefined ? { write_limits: writeLimits } : {}),
        note: notes.join(' '),
      };

      const capPart =
        postsRead === undefined
          ? 'platform usage unknown'
          : platform.cap !== undefined
            ? `${postsRead} of ${platform.cap} posts read` +
              (platform.percent_used !== undefined ? ` (${platform.percent_used}%)` : '')
            : `${postsRead} posts read`;
      return {
        data: report,
        summary:
          `${capPart}; local session estimate $${report.session_budget.spent_usd}` +
          (ledger !== undefined ? `; persisted today $${ledger.day.spent_usd}` : '') +
          (writeLimits !== undefined
            ? `; write calls this hour ${writeLimits.hour.total}, today ${writeLimits.day.total}.`
            : '.'),
      };
    },
  });

  return [xUsageGet];
}
