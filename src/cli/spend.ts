// CLI `spend` — print the persisted spend totals and the write-audit summary (Q17,
// docs/07 §25 SPEND-*). No X call, no token read, no write of any kind.
//
//   • Ledger (Q15): today's and this month's totals (UTC) from the spend ledger, with the
//     caps, what is left and the percentage used — the same snapshot `x_usage_get` reports.
//     Off when none of X_MCP_DAILY_BUDGET / X_MCP_MONTHLY_BUDGET / X_MCP_SPEND_LEDGER_FILE is
//     set.
//   • Audit (Q16): when X_MCP_AUDIT_FILE is set, today's and this month's audited write calls
//     by outcome, the cost they charged, and the calls per tool this month. Malformed lines are
//     skipped and counted, never guessed at.
//
// Both figures are the server's own local estimates (COST-2), never X's billed spend. `--json`
// prints one JSON object instead of the text lines, for scripts. Exit code: 0, or 1 when the
// ledger or the audit file could not be read (the text says which) or on a bad argument.

import { dayKey, monthKey } from '../core/ledger.js';
import type { LedgerSnapshot, LedgerWindowReport } from '../core/ledger.js';
import type { Clock } from '../core/ports.js';

const USAGE = 'usage: x-mcp-ai spend [--json]';

/** The audit outcomes Q16 writes (core/audit `AuditOutcome`). */
const OUTCOMES = ['ok', 'refused', 'failed', 'dry_run'] as const;
type Outcome = (typeof OUTCOMES)[number];

/** Everything `spend` touches, injected. */
export interface SpendDeps {
  /** The ledger's current snapshot; absent when the ledger is off. Never throws. */
  readonly ledger?: () => LedgerSnapshot;
  /**
   * Read the audit file; absent when the audit is off. Resolves `null` when the file does not
   * exist yet, and rejects when it cannot be read.
   */
  readonly readAudit?: () => Promise<string | null>;
  readonly clock: Clock;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/** One window of the audit summary. */
export interface AuditWindowSummary {
  readonly period: string;
  readonly calls: number;
  readonly outcomes: Readonly<Record<Outcome, number>>;
  readonly cost_usd: number;
}

/** The audit summary `spend` prints. */
export interface AuditSummary {
  readonly day: AuditWindowSummary;
  readonly month: AuditWindowSummary & { readonly tools: Readonly<Record<string, number>> };
  /** Lines that were not a well-formed audit event. */
  readonly skipped_lines: number;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function usd(n: number): string {
  return `$${String(round6(n))}`;
}

function emptyWindow(period: string): {
  period: string;
  calls: number;
  outcomes: Record<Outcome, number>;
  cost_usd: number;
} {
  return { period, calls: 0, outcomes: { ok: 0, refused: 0, failed: 0, dry_run: 0 }, cost_usd: 0 };
}

function isOutcome(value: unknown): value is Outcome {
  return typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value);
}

/**
 * Fold the audit file's text into today's and this month's summary (UTC, by `now`). Pure.
 * A line counts when it is a JSON object with an ISO `ts`, a `tool` name, a known `outcome`
 * and a finite `cost_usd`; anything else is skipped and counted.
 */
export function summarizeAudit(text: string, now: number): AuditSummary {
  const today = dayKey(now);
  const thisMonth = monthKey(now);
  const day = emptyWindow(today);
  const month = { ...emptyWindow(thisMonth), tools: {} as Record<string, number> };
  let skipped = 0;

  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      skipped += 1;
      continue;
    }
    const { ts, tool, outcome, cost_usd: cost } = value as Record<string, unknown>;
    const at = typeof ts === 'string' ? Date.parse(ts) : Number.NaN;
    if (
      !Number.isFinite(at) ||
      typeof tool !== 'string' ||
      !/^x_[a-z0-9_]{1,60}$/.test(tool) ||
      !isOutcome(outcome) ||
      typeof cost !== 'number' ||
      !Number.isFinite(cost)
    ) {
      skipped += 1;
      continue;
    }
    if (monthKey(at) !== thisMonth) continue;
    month.calls += 1;
    month.outcomes[outcome] += 1;
    month.cost_usd = round6(month.cost_usd + cost);
    month.tools[tool] = (month.tools[tool] ?? 0) + 1;
    if (dayKey(at) !== today) continue;
    day.calls += 1;
    day.outcomes[outcome] += 1;
    day.cost_usd = round6(day.cost_usd + cost);
  }
  return { day, month, skipped_lines: skipped };
}

function ledgerLine(label: string, w: LedgerWindowReport): string {
  if (w.limit_usd === undefined) return `  ${label} ${w.period}: ${usd(w.spent_usd)} (no cap)`;
  return (
    `  ${label} ${w.period}: ${usd(w.spent_usd)} of ${usd(w.limit_usd)}` +
    ` (${String(w.percent_used ?? 0)}%), ${usd(w.remaining_usd ?? 0)} left`
  );
}

function auditLine(label: string, w: AuditWindowSummary): string {
  const o = w.outcomes;
  return (
    `  ${label} ${w.period}: ${String(w.calls)} write call${w.calls === 1 ? '' : 's'}` +
    ` (ok ${String(o.ok)}, refused ${String(o.refused)}, failed ${String(o.failed)},` +
    ` dry_run ${String(o.dry_run)}), ${usd(w.cost_usd)} charged`
  );
}

function errorCode(err: unknown): string {
  const code =
    typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'I/O error';
}

/** Build the `spend` subcommand; resolves to the exit code. */
export function createSpendCli(deps: SpendDeps): (rest: readonly string[]) => Promise<number> {
  return async (rest) => {
    let json = false;
    for (const arg of rest) {
      if (arg === '--json') {
        json = true;
        continue;
      }
      deps.stderr(`x-mcp-ai spend: unknown argument "${arg}"`);
      deps.stderr(USAGE);
      return 1;
    }

    let failed = false;
    const snapshot = deps.ledger?.();
    if (snapshot?.note !== undefined) failed = true;

    let audit: AuditSummary | undefined;
    let auditNote: string | undefined;
    if (deps.readAudit !== undefined) {
      try {
        const text = await deps.readAudit();
        audit = summarizeAudit(text ?? '', deps.clock.now());
      } catch (err) {
        failed = true;
        auditNote = `The write audit file could not be read (${errorCode(err)}).`;
      }
    }

    if (json) {
      deps.stdout(
        JSON.stringify({
          ledger: snapshot ?? null,
          audit: deps.readAudit === undefined ? null : (audit ?? { note: auditNote }),
        }),
      );
      return failed ? 1 : 0;
    }

    if (snapshot === undefined) {
      deps.stdout(
        'Spend ledger: off. Set X_MCP_DAILY_BUDGET, X_MCP_MONTHLY_BUDGET or ' +
          'X_MCP_SPEND_LEDGER_FILE to keep one.',
      );
    } else {
      if (snapshot.note !== undefined) deps.stderr(`x-mcp-ai spend: ${snapshot.note}`);
      deps.stdout(`Spend ledger (local estimate, ${snapshot.mode} mode, UTC):`);
      deps.stdout(ledgerLine('today', snapshot.day));
      deps.stdout(ledgerLine('month', snapshot.month));
    }

    if (deps.readAudit === undefined) {
      deps.stdout('Write audit: off. Set X_MCP_AUDIT_FILE to keep one.');
    } else if (audit === undefined) {
      deps.stdout('Write audit: unavailable.');
      deps.stderr(`x-mcp-ai spend: ${auditNote ?? ''}`);
    } else {
      deps.stdout('Write audit (UTC):');
      deps.stdout(auditLine('today', audit.day));
      deps.stdout(auditLine('month', audit.month));
      const tools = Object.entries(audit.month.tools).sort(
        ([a, x], [b, y]) => y - x || a.localeCompare(b),
      );
      if (tools.length > 0) {
        deps.stdout(
          `  by tool this month: ${tools.map(([t, n]) => `${t} ${String(n)}`).join(', ')}`,
        );
      }
      if (audit.skipped_lines > 0) {
        deps.stdout(`  ${String(audit.skipped_lines)} malformed line(s) skipped`);
      }
    }
    return failed ? 1 : 0;
  };
}
