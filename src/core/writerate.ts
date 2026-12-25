// core/writerate.ts — the persisted write-rate guard (Q19, docs/07 §23 WRATE-*).
//
// Optional operator-set caps on how many WRITE calls (every tool whose policy cell is not
// `read:*`) may be made per UTC hour and per UTC day — in total, or per policy cell — counted
// across restarts and across every process that shares the counter file. A safety rail
// against a runaway agent, independent of the dollar budget: a $0 write still counts. A call
// that makes several writes (a thread) counts each of them (WRATE-10).
//
// Windows are FIXED UTC calendar windows (hour `YYYY-MM-DDTHH`, day `YYYY-MM-DD`), like the
// Q15 ledger's UTC day, so every refusal can name an exact reset instant. The price of fixed
// windows is the boundary burst: up to 2 × an hourly cap can land within a few minutes that
// straddle the top of an hour (WRATE-2). An operator who needs a tighter bound sets the
// daily cap too.
//
// `core` does no I/O: persistence goes through the {@link WriteCountStore} seam (production
// adapter: api/writecounter, an append-only JSONL file sharing api/jsonltail with the Q15
// ledger), and time comes from the Clock port. Like the ledger, `reserve` folds every entry
// other processes appended, checks the caps and appends its own entry with no `await` in
// between (CONC-2), and the cross-process bound is the ledger's: two processes that check in
// the same instant can each pass, so a cap may be overshot by at most one call (for a thread,
// its posts) per other process (WRATE-5).
//
// A refusal is a typed `rate-limit` XError (fix: operator) carrying `reset_at`,
// `retry_after_seconds` and, for a per-cell cap, `cell` (WRATE-3). With at least one cap
// configured the guard fails CLOSED: a counter it cannot read or write is a cap it cannot
// enforce (WRATE-7). With no cap (counter only) it never refuses.

import { rateLimitError } from './errors.js';
import type { Clock } from './ports.js';
import { POLICY_CELLS } from './tooldef.js';
import type { PolicyClass } from './tooldef.js';

/**
 * One counter line: `at` = epoch ms of the call, `cell` = its policy cell, `n` = writes made
 * (positive) or handed back (negative); never 0. */
export interface WriteCountEntry {
  readonly at: number;
  readonly cell: PolicyClass;
  readonly n: number;
}

/** What {@link WriteCountStore.readNew} returns (same contract as the ledger store). */
export interface WriteCountRead {
  /** `true` when the file was truncated, replaced or removed: drop every folded count. */
  readonly reset: boolean;
  readonly entries: readonly WriteCountEntry[];
}

/** The persistence seam. Both methods are synchronous and throw on an I/O failure. */
export interface WriteCountStore {
  readNew(): WriteCountRead;
  append(entry: WriteCountEntry): void;
}

export type WriteWindow = 'hour' | 'day';
/** `total` counts every write cell together; a cell name counts only that cell. */
export type WriteLimitScope = 'total' | PolicyClass;

/** One operator-set cap. */
export interface WriteLimit {
  readonly scope: WriteLimitScope;
  readonly window: WriteWindow;
  readonly max: number;
}

/** The cells a write cap may name: every cell that is not `read:*`. */
export const WRITE_CELLS: readonly PolicyClass[] = POLICY_CELLS.filter(
  (cell) => !cell.startsWith('read:'),
);

const WRITE_CELL_SET: ReadonlySet<string> = new Set(WRITE_CELLS);

/** Is this cell counted by the guard? (Every non-`read:*` cell, as for the Q16 audit.) */
export function isWriteCell(cell: PolicyClass): boolean {
  return WRITE_CELL_SET.has(cell);
}

const WINDOW_SUFFIX: Readonly<Record<string, WriteWindow>> = { h: 'hour', d: 'day' };

/**
 * Parse `X_MCP_WRITE_LIMITS`: comma-separated `<scope>=<n>/<h|d>` entries, e.g.
 * `total=20/h,total=100/d,write:dm=5/h`. Scope is `total` or a write cell; `n` a positive
 * integer; a scope may appear once per window. Returns the limits or one operator-facing
 * reason (CFG-5 style — the config layer wraps it).
 */
export function parseWriteLimits(spec: string): { limits: WriteLimit[] } | { error: string } {
  const limits: WriteLimit[] = [];
  const seen = new Set<string>();
  const parts = spec
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (parts.length === 0) return { error: 'X_MCP_WRITE_LIMITS has no entries' };
  for (const part of parts) {
    const match = /^([a-z:-]+)\s*=\s*(\d+)\s*\/\s*([hd])$/.exec(part);
    if (match === null) {
      return {
        error: `X_MCP_WRITE_LIMITS entry "${part}" is not <scope>=<n>/h or <scope>=<n>/d (e.g. total=20/h,write:dm=5/d)`,
      };
    }
    const [, rawScope = '', rawMax = '', rawWindow = ''] = match;
    if (rawScope !== 'total' && !WRITE_CELL_SET.has(rawScope)) {
      return {
        error: `X_MCP_WRITE_LIMITS scope "${rawScope}" is not "total" or a write cell (${WRITE_CELLS.join(', ')})`,
      };
    }
    const max = Number(rawMax);
    if (!Number.isSafeInteger(max) || max <= 0) {
      return {
        error: `X_MCP_WRITE_LIMITS entry "${part}" must allow a positive whole number of calls`,
      };
    }
    const window = WINDOW_SUFFIX[rawWindow] ?? 'hour';
    const key = `${rawScope}/${window}`;
    if (seen.has(key)) {
      return { error: `X_MCP_WRITE_LIMITS sets "${rawScope}" per ${window} more than once` };
    }
    seen.add(key);
    limits.push({ scope: rawScope as WriteLimitScope, window, max });
  }
  return { limits };
}

/**
 * Non-fatal notices about a limit set that cannot behave as written (WRATE-8): a per-cell cap
 * at or above the total cap of the same window never binds, nor does an hourly cap at or
 * above the same scope's daily cap.
 */
export function writeLimitWarnings(limits: readonly WriteLimit[]): string[] {
  const find = (scope: WriteLimitScope, window: WriteWindow): number | undefined =>
    limits.find((l) => l.scope === scope && l.window === window)?.max;
  const warnings: string[] = [];
  for (const l of limits) {
    if (l.scope !== 'total') {
      const total = find('total', l.window);
      if (total !== undefined && l.max >= total) {
        warnings.push(
          `X_MCP_WRITE_LIMITS: ${l.scope}=${l.max} per ${l.window} can never bind before total=${total} per ${l.window}`,
        );
      }
    }
    if (l.window === 'hour') {
      const daily = find(l.scope, 'day');
      if (daily !== undefined && l.max >= daily) {
        warnings.push(
          `X_MCP_WRITE_LIMITS: ${l.scope}=${l.max} per hour can never bind before ${l.scope}=${daily} per day`,
        );
      }
    }
  }
  return warnings;
}

/** UTC `YYYY-MM-DDTHH` of an epoch-ms instant. */
export function hourKey(at: number): string {
  return new Date(at).toISOString().slice(0, 13);
}

/** UTC `YYYY-MM-DD` of an epoch-ms instant. */
export function dayKey(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** Epoch ms at which the window containing `at` ends. */
export function windowEnd(window: WriteWindow, at: number): number {
  const d = new Date(at);
  return window === 'hour'
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1)
    : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** A held write slot: the cell and the instant it is dated to (a release is dated the same). */
export interface WriteSlot {
  readonly at: number;
  readonly cell: PolicyClass;
  /** How many writes the slot holds: 1, or the number of posts of a thread. */
  readonly units: number;
}

/** One cap's state, as `x_usage_get` and the dry-run preview report it. */
export interface WriteLimitReport {
  readonly scope: WriteLimitScope;
  readonly window: WriteWindow;
  /** `YYYY-MM-DDTHH` (hour) or `YYYY-MM-DD` (day), UTC. */
  readonly period: string;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  /** ISO-8601 instant the window resets. */
  readonly resets_at: string;
}

/** One window's counts. */
export interface WriteWindowReport {
  readonly period: string;
  readonly total: number;
  /** Per-cell counts; cells with no call this window are omitted. */
  readonly by_cell: Readonly<Partial<Record<PolicyClass, number>>>;
  readonly resets_at: string;
}

/** The guard's state, as `x_usage_get` reports it (undeclared field `write_limits`, 0 B). */
export interface WriteRateSnapshot {
  readonly hour: WriteWindowReport;
  readonly day: WriteWindowReport;
  /** Every configured cap; empty when the counter runs without caps. */
  readonly limits: readonly WriteLimitReport[];
  /** Present when the counter could not be read: the counts are the last ones this process saw. */
  readonly note?: string;
}

/** The registry seam (core/registry step 3b). Every method is synchronous. */
export interface WriteRateGuard {
  /**
   * Check `cell` against every cap that covers it and count the call's `units` writes (1 when
   * omitted) in one entry — all of them or none (WRATE-10), one synchronous step
   * (CONC-2). Throws the typed `rate-limit` refusal BEFORE anything is written when a cap
   * would be passed, or (with caps configured) when the counter cannot be read or written. Returns
   * the slot to hand back with {@link release}; `undefined` when nothing was counted.
   */
  reserve(cell: PolicyClass, units?: number): WriteSlot | undefined;
  /** What {@link reserve} would do, without counting (Q14 dry run). Same throws. */
  quote(cell: PolicyClass, units?: number): readonly WriteLimitReport[];
  /**
   * Un-count `units` writes of a slot (all of them when omitted) that never reached X: a local
   * refusal after step 3b, or the posts a stopped thread did not send. Never throws.
   */
  release(slot: WriteSlot, units?: number): void;
  /** The current hour's and day's counts, folded from the store. Never throws. */
  snapshot(): WriteRateSnapshot;
}

export interface WriteRateGuardOptions {
  readonly store: WriteCountStore;
  readonly clock: Clock;
  readonly limits: readonly WriteLimit[];
}

/** A thrown store failure, reduced to its error code — never a path or a stack. */
function failureCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = err.code;
    if (typeof code === 'string' && code !== '') return code;
  }
  return 'I/O error';
}

/** Per-period counts: total plus per cell. */
interface Counts {
  total: number;
  readonly byCell: Map<PolicyClass, number>;
}

const OPERATOR_TAIL = 'This is an operator-set limit; cannot be changed from within this session.';

function scopeLabel(scope: WriteLimitScope): string {
  return scope === 'total' ? 'all write calls' : `${scope} write calls`;
}

function inMinutes(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 120) return `${minutes} min`;
  return `${Math.round(minutes / 60)} h`;
}

export function createWriteRateGuard(options: WriteRateGuardOptions): WriteRateGuard {
  const { store, clock, limits } = options;
  const capped = limits.length > 0;
  const byHour = new Map<string, Counts>();
  const byDay = new Map<string, Counts>();
  let lastFailure: string | undefined;

  function bump(map: Map<string, Counts>, period: string, cell: PolicyClass, n: number): void {
    let counts = map.get(period);
    if (counts === undefined) {
      counts = { total: 0, byCell: new Map() };
      map.set(period, counts);
    }
    const next = (counts.byCell.get(cell) ?? 0) + n;
    // A release with no counted call to undo is an orphan — its +1 went to a file the operator
    // has since reset or removed. Folding it would leave -1 behind and make the next write free.
    if (next < 0) return;
    counts.total += n;
    counts.byCell.set(cell, next);
  }

  /** Drop windows that ended: only the current hour and day are ever read. */
  function prune(at: number): void {
    const h = hourKey(at);
    const d = dayKey(at);
    for (const key of byHour.keys()) if (key < h) byHour.delete(key);
    for (const key of byDay.keys()) if (key < d) byDay.delete(key);
  }

  /** Fold everything any process appended. Throws when the store cannot be read. */
  function sync(at: number): void {
    const read = store.readNew();
    if (read.reset) {
      byHour.clear();
      byDay.clear();
    }
    for (const entry of read.entries) {
      bump(byHour, hourKey(entry.at), entry.cell, entry.n);
      bump(byDay, dayKey(entry.at), entry.cell, entry.n);
    }
    prune(at);
  }

  function used(scope: WriteLimitScope, window: WriteWindow, at: number): number {
    const counts = (window === 'hour' ? byHour : byDay).get(
      window === 'hour' ? hourKey(at) : dayKey(at),
    );
    if (counts === undefined) return 0;
    return Math.max(0, scope === 'total' ? counts.total : (counts.byCell.get(scope) ?? 0));
  }

  function report(limit: WriteLimit, at: number): WriteLimitReport {
    const count = used(limit.scope, limit.window, at);
    return {
      scope: limit.scope,
      window: limit.window,
      period: limit.window === 'hour' ? hourKey(at) : dayKey(at),
      limit: limit.max,
      used: count,
      remaining: Math.max(0, limit.max - count),
      resets_at: new Date(windowEnd(limit.window, at)).toISOString(),
    };
  }

  function unavailable(code: string): Error {
    return rateLimitError(
      `The write-rate counter is unavailable (${code}), so the operator-set write limits cannot be checked; write calls are refused until the operator fixes the counter file. ${OPERATOR_TAIL}`,
      { retryable: false, fix: 'operator' },
    );
  }

  /** Sync and check; throws the refusal. Returns the reports of the caps covering `cell`. */
  function check(cell: PolicyClass, at: number, units: number): WriteLimitReport[] {
    try {
      sync(at);
      lastFailure = undefined;
    } catch (err) {
      lastFailure = failureCode(err);
      if (capped) throw unavailable(lastFailure);
      return [];
    }
    const covering = limits.filter((l) => l.scope === 'total' || l.scope === cell);
    const reports = covering.map((l) => report(l, at));
    // A thread longer than a whole cap never fits, so waiting for a reset is the wrong advice.
    const tooSmall = reports.filter((r) => units > r.limit).sort((a, b) => a.limit - b.limit)[0];
    if (tooSmall !== undefined) {
      throw rateLimitError(
        `Write limit too low for this call: it makes ${units} writes, and the operator allows ${
          tooSmall.limit
        } ${scopeLabel(tooSmall.scope)} per UTC ${
          tooSmall.window
        }, so it never fits, even after a reset. Send fewer posts per call. Nothing was sent or charged. ${OPERATOR_TAIL}`,
        {
          retryable: false,
          fix: 'operator',
          data: tooSmall.scope !== 'total' ? { cell: tooSmall.scope } : {},
        },
      );
    }
    // The binding cap is the one whose window resets LAST: retrying before then is refused.
    const reached = reports
      .filter((r) => r.used + units > r.limit)
      .sort((a, b) => b.resets_at.localeCompare(a.resets_at));
    const blocking = reached[0];
    if (blocking !== undefined) {
      const resetMs = Date.parse(blocking.resets_at);
      throw rateLimitError(
        `Write limit reached: the operator allows ${blocking.limit} ${scopeLabel(
          blocking.scope,
        )} per UTC ${blocking.window}, and ${blocking.used} have been made this ${
          blocking.window
        } (${blocking.period}).${
          units > 1 ? ` This call makes ${units}, and ${blocking.remaining} are left.` : ''
        } It resets at ${blocking.resets_at} (in ~${inMinutes(
          resetMs - at,
        )}). Nothing was sent or charged. ${OPERATOR_TAIL}`,
        {
          // WRATE-3: an operator cap, not X's window — retrying before the reset only refuses
          // again, so the agent must not loop on it (the rate-limit class defaults to retryable).
          retryable: false,
          fix: 'operator',
          data: {
            reset_at: blocking.resets_at,
            retry_after_seconds: Math.max(0, Math.ceil((resetMs - at) / 1000)),
            ...(blocking.scope !== 'total' ? { cell: blocking.scope } : {}),
          },
        },
      );
    }
    return reports;
  }

  function windowReport(window: WriteWindow, at: number): WriteWindowReport {
    const period = window === 'hour' ? hourKey(at) : dayKey(at);
    const counts = (window === 'hour' ? byHour : byDay).get(period);
    const byCell: Partial<Record<PolicyClass, number>> = {};
    for (const [cell, n] of counts?.byCell ?? []) if (n > 0) byCell[cell] = n;
    return {
      period,
      total: Math.max(0, counts?.total ?? 0),
      by_cell: byCell,
      resets_at: new Date(windowEnd(window, at)).toISOString(),
    };
  }

  return {
    reserve(cell, units = 1) {
      const at = clock.now();
      check(cell, at, units);
      if (lastFailure !== undefined) return undefined; // counter-only, unreadable: not counted
      const slot: WriteSlot = { at, cell, units };
      try {
        store.append({ at, cell, n: units });
      } catch (err) {
        if (capped) throw unavailable(failureCode(err));
        return undefined;
      }
      // Fold our own line (and anything appended meanwhile). A read failure here is not a
      // refusal — the entry is on disk and the next sync picks it up.
      try {
        sync(at);
      } catch {
        // deliberate: see above
      }
      return slot;
    },
    quote(cell, units = 1) {
      return check(cell, clock.now(), units);
    },
    release(slot, units = slot.units) {
      try {
        // Dated to the slot, so the un-count lands in the same hour and day (cf. LEDGER-4).
        store.append({ at: slot.at, cell: slot.cell, n: -units });
        sync(clock.now());
      } catch {
        // Never fails a call: the counter then over-counts, the safe side of a cap.
      }
    },
    snapshot() {
      const at = clock.now();
      let note: string | undefined;
      try {
        sync(at);
      } catch (err) {
        note = `The write-rate counter is unavailable (${failureCode(
          err,
        )}); the counts below are the last ones this process read.`;
      }
      return {
        hour: windowReport('hour', at),
        day: windowReport('day', at),
        limits: limits.map((l) => report(l, at)),
        ...(note !== undefined ? { note } : {}),
      };
    },
  };
}
