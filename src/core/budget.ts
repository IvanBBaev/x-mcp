// core/budget.ts — the session credit budget with atomic check-and-reserve.
// Owned by T-112 (WP-1.2). Pure and in-process: the running spend counter lives in memory
// for the life of the process and resets on restart. It is priced from a static per-endpoint
// cost table and never seeds from a usage API — per-process, advisory accounting, not a hard
// platform ledger (docs/01 §3.4, docs/02 §7; COST-2, OPS-F10). `core` does no I/O, so this
// module takes no ports; a session budget is time-independent (no Clock needed).
//
// The load-bearing invariant is CONC-2: check-and-reserve is a SINGLE SYNCHRONOUS step.
// `reserve` runs the threshold check and the counter increment with no `await` between them,
// so the event loop can never interleave two concurrently-scheduled tool calls at the
// boundary — this is a check-and-reserve, never a check-then-spend (docs/02 §7, CONC-2).

import { budgetError } from './errors.js';
import type { CostClass, CostEstimate, ResultMeta } from './tooldef.js';

/** Budget enforcement mode (env `X_MCP_BUDGET_MODE`). `warn` never blocks; `hard` refuses. */
export type BudgetMode = 'warn' | 'hard';

/**
 * The authoritative per-class USD price table. Values are the pay-per-use rates verified
 * 2026-09-28 (docs/01 §3.1 + Appendix B) and agree with docs/03's cost-class legend. These
 * are UNIT prices: reads are billed per resource returned, writes per request. A
 * multi-resource read is priced by {@link priceOf} as `unit price × CostEstimate.units`,
 * where `units` is the count the response actually carried — the registry settles the
 * reservation with it once the handler returns (pipeline step 6, COST-3). So this table
 * only ever holds the single-unit price. (Through 0.8.0 nothing supplied that multiplier
 * and every read was charged one unit however many resources came back; the comment here
 * claimed the registry did the multiplication, which it did not.)
 *
 *  - `local`     $0      in-process only, no X API spend
 *  - `owned`     $0.001  own-data read ("Owned Reads" discount)
 *  - `r:post`    $0.005  per post returned
 *  - `r:user`    $0.010  per user returned
 *  - `r:follows` $0.010  per follower/following resource
 *  - `r:list`    $0.005  per list / space / trend resource
 *  - `r:engage`  $0.001  per like/mute/block resource read
 *  - `r:dm`      $0.010  per DM event returned
 *  - `w:post`    $0.015  per post created ($0.20 when the text carries a URL — COST-4, via
 *                        the `CostEstimate.usd` override; the class base stays $0.015)
 *  - `w:dm`      $0.015  per DM sent
 *  - `w:list`    $0.010  per list created
 *  - `w:action`  $0 base engagement / social-graph / list / moderation writes, deletes,
 *                        and media metadata. Verified 2026-09-28, the
 *                        pricing page prices each of these operations separately (docs/01
 *                        App. B) rather than as one flat rate, so every registered
 *                        `w:action` tool now supplies a `cost` resolver that returns its
 *                        own operation's rate via `CostEstimate.usd` (see the
 *                        `*_USD` constants below) instead of relying on this table lookup.
 *                        The $0 base here is an unreachable defensive fallback, not a live
 *                        price — an advisory budget must never under-count, so a future
 *                        `w:action` tool that forgets a resolver fails loud in
 *                        `test/core/budget.test.ts` rather than silently billing $0.
 */
export const COST_TABLE: Readonly<Record<CostClass, number>> = {
  local: 0,
  owned: 0.001,
  'r:post': 0.005,
  'r:user': 0.01,
  'r:follows': 0.01,
  'r:list': 0.005,
  'r:engage': 0.001,
  'r:dm': 0.01,
  'w:post': 0.015,
  'w:dm': 0.015,
  'w:list': 0.01,
  'w:action': 0,
};

/**
 * Per-operation `w:action` prices (verified 2026-09-28, docs/01 App. B), each cited to its
 * pricing-page label. A `cost` resolver returns one of these via `CostEstimate.usd`, never a
 * magic number inline — this is the ONE place a `w:action` rate is written down. Where the
 * platform label is genuinely ambiguous for an operation (noted per constant below), the
 * CONSERVATIVE (higher) plausible price is used, because an advisory budget must never
 * under-count.
 */
/** "User Interaction: Create" — like, repost, follow, mute. */
export const USER_INTERACTION_CREATE_USD = 0.015;
/** "Interaction: Delete" — unlike, unrepost, unfollow. Also used, inferred, for unblock. */
export const INTERACTION_DELETE_USD = 0.01;
/** "Mute: Delete" — unmute. */
export const MUTE_DELETE_USD = 0.005;
/**
 * No "Block: Create" row is published; blocking is inferred as the same tier as the other
 * create-type interactions (conservative — see `USER_INTERACTION_CREATE_USD`).
 */
export const BLOCK_CREATE_USD = 0.015;
/** "Content: Manage" — hide/unhide a reply, and (conservative floor) generic content edits. */
export const CONTENT_MANAGE_USD = 0.005;
/**
 * No dedicated "Post: Delete" row is published. Conservative choice between "Content: Manage"
 * ($0.005) and "Interaction: Delete" ($0.010) — the higher of the two, per the never-under-
 * count rule.
 */
export const POST_DELETE_USD = 0.01;
/** "List: Manage" — update, delete, member add/remove, list follow/unfollow, list pin/unpin. */
export const LIST_MANAGE_USD = 0.005;
/** "Bookmark" — add or remove, same rate both directions. */
export const BOOKMARK_USD = 0.005;
/** "Media Metadata" — only charged when `x_media_upload` is asked to set `alt_text`. */
export const MEDIA_METADATA_USD = 0.005;
/** "Counts: All" — `x_post_counts_archive` (full-archive counts), distinct from "Counts: Recent". */
export const COUNTS_ARCHIVE_USD = 0.01;

/** A per-call cost the registry hands the budget: a bare class, or a resolved estimate. */
export type ResolvedCost = CostClass | CostEstimate;

/** Tolerance for the boundary comparisons so binary-float noise can't misjudge the cap. */
const EPSILON = 1e-9;
/** Warn once the running total reaches this fraction of the cap (COST-5: 90%). */
const WARN_FRACTION = 0.9;

/** Round to 6 dp so reported totals stay free of binary-float tails (0.1 + 0.2 = 0.300…04). */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function formatUsd(n: number): string {
  return `$${round6(n)}`;
}

/**
 * Price a resolved cost in USD. A `CostEstimate.usd` override wins over the table lookup —
 * this is how a URL-bearing post is priced at $0.20 rather than the $0.015 base (COST-4) and
 * how a count-multiplied read is priced (unit price × resources). A non-finite or negative
 * override is ignored in favour of the table price (defensive).
 */
export function priceOf(cost: ResolvedCost): number {
  if (typeof cost === 'string') return COST_TABLE[cost];
  const { class: cls, usd, units } = cost;
  if (usd !== undefined && Number.isFinite(usd) && usd >= 0) return usd;
  return COST_TABLE[cls] * unitsOf(units);
}

/**
 * The resource multiplier, defended against nonsense. `undefined` (no count supplied) and
 * any non-finite or negative value fall back to ONE — the pre-`units` behaviour — so a
 * miswired handler can never make a call free. ZERO is honoured: a page that returned no
 * resources was billed for none (REND-1, docs/01 §3.1).
 */
function unitsOf(units: number | undefined): number {
  if (units === undefined || !Number.isFinite(units) || units < 0) return 1;
  return units;
}

/**
 * The per-call cost ceiling (env `X_MCP_MAX_CALL_COST`, docs/07 COST-10…): refuse a call whose
 * worst-case estimate is above `ceilingUsd`. It prices the same estimate the budget is about
 * to reserve — the full page, the whole batch, every post of a thread — so a read is judged
 * by what it may cost, not by what comes back. Independent of the session budget and of its
 * mode: `warn` does not soften it. Pure; throws the typed `budget` XError or returns. An
 * estimate exactly at the ceiling passes. No ceiling → no check. The refusal names no setting
 * (Q95, docs/04 §3): the way out it offers is asking for less, not a higher ceiling.
 */
export function assertCallCost(cost: ResolvedCost, ceilingUsd: number | undefined): void {
  if (ceilingUsd === undefined) return;
  const price = round6(priceOf(cost));
  if (price <= ceilingUsd + EPSILON) return;
  const why = typeof cost === 'object' && cost.note !== undefined ? ` ${cost.note}` : '';
  throw budgetError(
    `This call may cost up to ${formatUsd(price)}, over the per-call ceiling of ${formatUsd(
      ceilingUsd,
    )}; nothing was sent or charged.${why} Ask for less in one call (a smaller \`max_results\`, ` +
      'fewer items). The ceiling is an operator-set limit; cannot be changed from within this ' +
      'session.',
  );
}

/** Options for {@link createSessionBudget}. */
export interface SessionBudgetOptions {
  /** Operator-set cap in USD (env `X_MCP_CREDIT_BUDGET`). Undefined → no cap (COST-1). */
  readonly limit?: number;
  /** `warn` (default) | `hard` (env `X_MCP_BUDGET_MODE`). */
  readonly mode?: BudgetMode;
}

/** The session credit budget: an atomic counter over the process lifetime. */
export interface SessionBudget {
  /** The operator-set cap in USD, or `undefined` when uncapped. */
  readonly limit: number | undefined;
  readonly mode: BudgetMode;
  /**
   * Atomically price, check, and reserve one call's cost. This is a SINGLE SYNCHRONOUS
   * step (no `await` between the check and the increment), which is what makes it safe under
   * interleaving — two concurrently-scheduled calls near the cap can never both pass in
   * `hard` mode (CONC-2). Returns the per-result cost meta attached to every tool result
   * (`cost_usd`, `session_total_usd`, and `budget_warning` at ≥90%; COST-3/5). In `hard`
   * mode it throws a typed `budget` XError when the reservation would exceed the cap
   * (COST-1); in `warn` mode it never throws — past-cap results carry `budget_warning` and
   * proceed. The counter is only mutated when the reservation is accepted.
   */
  reserve(cost: ResolvedCost): ResultMeta;
  /**
   * What {@link reserve} WOULD return for `cost`, without moving the counter (Q14 dry run).
   * It runs the same pricing and the same hard-mode check, so a call that `reserve` would
   * refuse throws the identical `budget` XError here; otherwise it returns the projected
   * meta (`session_total_usd` is the total AFTER the call, `budget_warning` as `reserve`
   * would attach it). Never mutates anything, in either mode.
   */
  quote(cost: ResolvedCost): ResultMeta;
  /**
   * Adjust an already-taken reservation to what the response actually carried (COST-3).
   * The gate charges at CHECK time (INT-2, `mcp/gates`), before the handler runs and long
   * before anyone knows how many resources a read will return; this is the second half of
   * that bargain — the registry calls it at pipeline step 6 with the real count and the
   * ledger moves by the DIFFERENCE, not by a second full charge.
   *
   * It NEVER throws, in either mode: the resources have already been returned, so refusing
   * them after the fact would bill the operator for a call it could not have prevented.
   * A settle that crosses the cap in `hard` mode instead carries a `budget_warning` saying
   * so — the NEXT call is the one that gets refused. Moving by the difference is also what
   * keeps this correct under interleaving (CONC-2): a settle never overwrites a total that
   * another call incremented in between.
   */
  settle(held: ResultMeta, actual: ResolvedCost): ResultMeta;
  /** The current running session total in USD. */
  total(): number;
}

export function createSessionBudget(options: SessionBudgetOptions = {}): SessionBudget {
  const limit = options.limit;
  const mode: BudgetMode = options.mode ?? 'warn';
  let spent = 0;

  function warningFor(next: number, settled = false): string | undefined {
    if (limit === undefined || next <= 0) return undefined;
    const threshold = limit > 0 ? WARN_FRACTION * limit : 0;
    if (next < threshold - EPSILON) return undefined;
    if (limit > 0 && next <= limit + EPSILON) {
      const pct = Math.round((next / limit) * 100);
      return `Session spend ${formatUsd(next)} is at ~${pct}% of the operator-set credit budget of ${formatUsd(
        limit,
      )}.`;
    }
    // Over the cap. In `warn` mode this is the ordinary past-cap notice. In `hard` mode a
    // RESERVATION would already have thrown, so the only way here is a settle: the response
    // carried more resources than the reservation priced, and they were already returned.
    if (settled && mode === 'hard') {
      return `Session spend ${formatUsd(next)} has exceeded the operator-set credit budget of ${formatUsd(
        limit,
      )} — the resources this call returned were already delivered when its reservation was settled, so it was not blocked; the next call is.`;
    }
    return `Session spend ${formatUsd(next)} has exceeded the operator-set credit budget of ${formatUsd(
      limit,
    )} (warn mode — call not blocked).`;
  }

  // The pricing + hard-mode refusal shared by `reserve` and `quote`, so a dry run refuses
  // with exactly the message a real call gets. Pure: it never touches `spent`.
  function project(cost: ResolvedCost): ResultMeta {
    const price = round6(priceOf(cost));
    const next = round6(spent + price);
    if (mode === 'hard' && limit !== undefined && next > limit + EPSILON) {
      // COST-1/COST-5: refuse BEFORE mutating the counter, so a blocked reservation
      // spends nothing and the boundary stays exact under interleaving (CONC-2).
      const why = typeof cost === 'object' && cost.note !== undefined ? ` ${cost.note}` : '';
      throw budgetError(
        `This call (${formatUsd(price)}) would bring session spend to ${formatUsd(
          next,
        )}, over the credit budget of ${formatUsd(
          limit,
        )}.${why} This is an operator-set limit; cannot be changed from within this session.`,
      );
    }
    const warning = warningFor(next);
    return warning === undefined
      ? { cost_usd: price, session_total_usd: next }
      : { cost_usd: price, session_total_usd: next, budget_warning: warning };
  }

  return {
    limit,
    mode,
    reserve(cost) {
      const meta = project(cost);
      // Atomic increment — same synchronous tick as the check inside `project` (CONC-2).
      spent = meta.session_total_usd;
      return meta;
    },
    quote(cost) {
      return project(cost);
    },
    settle(held, actual) {
      const price = round6(priceOf(actual));
      // Move by the DIFFERENCE against the live counter, never by overwriting it: another
      // call may have reserved in between (CONC-2). `max(0, …)` is defensive only — a
      // double settle of the same reservation must not drive the ledger negative.
      const delta = round6(price - held.cost_usd);
      if (delta !== 0) spent = round6(Math.max(0, spent + delta));
      const warning = warningFor(spent, true);
      return warning === undefined
        ? { cost_usd: price, session_total_usd: spent }
        : { cost_usd: price, session_total_usd: spent, budget_warning: warning };
    },
    total() {
      return spent;
    },
  };
}

/**
 * Per-tool attribution of the session estimate, so `x_usage_get` can say WHICH tools spent
 * it. Moved by exactly the same amounts as the session ledger — the check-time reservation,
 * the settle difference, the release back to $0 — so its entries always sum to the session
 * total. It only records; it never refuses, so it cannot change what a call is charged.
 */
export interface SpendByTool {
  /** Move `tool`'s running spend by `deltaUsd` (negative for a refund or release). */
  record(tool: string, deltaUsd: number): void;
  /** Tool → USD spent this session, highest first; tools at $0 are left out. */
  snapshot(): Readonly<Record<string, number>>;
}

export function createSpendByTool(): SpendByTool {
  const spent = new Map<string, number>();
  return {
    record(tool, deltaUsd) {
      if (!Number.isFinite(deltaUsd) || deltaUsd === 0) return;
      spent.set(tool, round6(Math.max(0, (spent.get(tool) ?? 0) + deltaUsd)));
    },
    snapshot() {
      return Object.fromEntries(
        [...spent]
          .filter(([, usd]) => usd > 0)
          .sort(([a, x], [b, y]) => y - x || a.localeCompare(b)),
      );
    },
  };
}
