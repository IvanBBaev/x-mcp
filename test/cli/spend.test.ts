// Tests for the `spend` subcommand (Q17, docs/07 §25 SPEND-1..3). The ledger snapshot comes
// from the real core/ledger over an in-memory store; the audit file is text the test writes.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createSpendCli, summarizeAudit } from '../../src/cli/spend.js';
import type { SpendDeps } from '../../src/cli/spend.js';
import { createSpendLedger } from '../../src/core/ledger.js';
import type { LedgerEntry, LedgerStore } from '../../src/core/ledger.js';
import { fakeClock } from '../helpers/index.js';

// 2026-12-19T12:00:00Z
const NOW = Date.UTC(2026, 11, 19, 12);
const YESTERDAY = Date.UTC(2026, 11, 18, 9);
const LAST_MONTH = Date.UTC(2026, 10, 30, 23);

function memoryStore(entries: LedgerEntry[]): LedgerStore & { appended: LedgerEntry[] } {
  let read = false;
  const appended: LedgerEntry[] = [];
  return {
    appended,
    readNew() {
      if (read) return { reset: false, entries: [] };
      read = true;
      return { reset: false, entries };
    },
    append(entry) {
      appended.push(entry);
    },
  };
}

function auditLine(ts: number, tool: string, outcome: string, cost: number): string {
  return JSON.stringify({
    ts: new Date(ts).toISOString(),
    tool,
    cell: 'write:content',
    outcome,
    cost_usd: cost,
    pid: 1,
  });
}

interface Run {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

async function run(deps: Partial<SpendDeps>, rest: readonly string[] = []): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const cli = createSpendCli({
    clock: fakeClock(NOW),
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    ...deps,
  });
  return { code: await cli(rest), out, err };
}

test('SPEND-1: both off → two "off" lines with the variables that turn them on, exit 0', async () => {
  const r = await run({});
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, [
    'Spend ledger: off. Set X_MCP_DAILY_BUDGET, X_MCP_MONTHLY_BUDGET or X_MCP_SPEND_LEDGER_FILE to keep one.',
    'Write audit: off. Set X_MCP_AUDIT_FILE to keep one.',
  ]);
  assert.deepEqual(r.err, []);
});

test('SPEND-1: ledger totals for today and this month, with caps, and nothing is written', async () => {
  const store = memoryStore([
    { at: NOW - 1000, usd: 0.25 },
    { at: YESTERDAY, usd: 1 },
    { at: LAST_MONTH, usd: 7 },
  ]);
  const clock = fakeClock(NOW);
  const ledger = createSpendLedger({ store, clock, mode: 'hard', dailyUsd: 1 });
  const r = await run({ ledger: () => ledger.snapshot() });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.slice(0, 3), [
    'Spend ledger (local estimate, hard mode, UTC):',
    '  today 2026-12-19: $0.25 of $1 (25%), $0.75 left',
    '  month 2026-12: $1.25 (no cap)',
  ]);
  assert.deepEqual(store.appended, [], 'spend never appends to the ledger');
});

test('SPEND-1: an unreadable ledger prints its note on stderr and exits 1', async () => {
  const store: LedgerStore = {
    readNew() {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
    append() {
      throw new Error('never');
    },
  };
  const ledger = createSpendLedger({ store, clock: fakeClock(NOW), mode: 'warn' });
  const r = await run({ ledger: () => ledger.snapshot() });
  assert.equal(r.code, 1);
  assert.match(r.err[0] ?? '', /^x-mcp-ai spend: .*EACCES/);
  assert.equal(r.out[0], 'Spend ledger (local estimate, warn mode, UTC):');
});

test('SPEND-2: the audit summary counts outcomes, cost and tools by UTC day and month', () => {
  const text = [
    auditLine(NOW - 60_000, 'x_post_create', 'ok', 0.015),
    auditLine(NOW - 30_000, 'x_post_create', 'refused', 0),
    auditLine(NOW - 10_000, 'x_dm_send', 'dry_run', 0),
    auditLine(YESTERDAY, 'x_dm_send', 'failed', 0.01),
    auditLine(YESTERDAY, 'x_post_create', 'ok', 0.015),
    auditLine(LAST_MONTH, 'x_post_create', 'ok', 0.015),
    'not json',
    '[1,2]',
    JSON.stringify({ ts: 'yesterday', tool: 'x_post_create', outcome: 'ok', cost_usd: 1 }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), tool: 'rm -rf', outcome: 'ok', cost_usd: 1 }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), tool: 'x_a', outcome: 'maybe', cost_usd: 1 }),
    JSON.stringify({
      ts: new Date(NOW).toISOString(),
      tool: 'x_a',
      outcome: 'ok',
      cost_usd: 'NaN',
    }),
    '',
  ].join('\n');
  const s = summarizeAudit(text, NOW);
  assert.deepEqual(s.day, {
    period: '2026-12-19',
    calls: 3,
    outcomes: { ok: 1, refused: 1, failed: 0, dry_run: 1 },
    cost_usd: 0.015,
  });
  assert.deepEqual(s.month, {
    period: '2026-12',
    calls: 5,
    outcomes: { ok: 2, refused: 1, failed: 1, dry_run: 1 },
    cost_usd: 0.04,
    tools: { x_post_create: 3, x_dm_send: 2 },
  });
  assert.equal(s.skipped_lines, 6);
});

test('SPEND-2: the audit lines print per window, tools by count, and the skipped count', async () => {
  const text = [
    auditLine(NOW, 'x_dm_send', 'ok', 0.01),
    auditLine(NOW, 'x_post_create', 'ok', 0.015),
    auditLine(YESTERDAY, 'x_post_create', 'ok', 0.015),
    'garbage',
  ].join('\n');
  const r = await run({ readAudit: () => Promise.resolve(text) });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.slice(1), [
    'Write audit (UTC):',
    '  today 2026-12-19: 2 write calls (ok 2, refused 0, failed 0, dry_run 0), $0.025 charged',
    '  month 2026-12: 3 write calls (ok 3, refused 0, failed 0, dry_run 0), $0.04 charged',
    '  by tool this month: x_post_create 2, x_dm_send 1',
    '  1 malformed line(s) skipped',
  ]);
});

test('SPEND-2: an audit file that does not exist yet reads as zero calls', async () => {
  const r = await run({ readAudit: () => Promise.resolve(null) });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.slice(1), [
    'Write audit (UTC):',
    '  today 2026-12-19: 0 write calls (ok 0, refused 0, failed 0, dry_run 0), $0 charged',
    '  month 2026-12: 0 write calls (ok 0, refused 0, failed 0, dry_run 0), $0 charged',
  ]);
});

test('SPEND-3: an unreadable audit file is reported by error code only, exit 1', async () => {
  const r = await run({
    readAudit: () =>
      Promise.reject(Object.assign(new Error('/secret/path denied'), { code: 'EACCES' })),
  });
  assert.equal(r.code, 1);
  assert.equal(r.out.at(-1), 'Write audit: unavailable.');
  assert.deepEqual(r.err, ['x-mcp-ai spend: The write audit file could not be read (EACCES).']);
});

test('SPEND-3: --json prints one object with the ledger snapshot and the audit summary', async () => {
  const ledger = createSpendLedger({
    store: memoryStore([{ at: NOW, usd: 0.5 }]),
    clock: fakeClock(NOW),
    mode: 'hard',
    monthlyUsd: 10,
  });
  const r = await run(
    {
      ledger: () => ledger.snapshot(),
      readAudit: () => Promise.resolve(auditLine(NOW, 'x_post_create', 'ok', 0.015)),
    },
    ['--json'],
  );
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 1);
  const parsed = JSON.parse(r.out[0] ?? '') as {
    ledger: { mode: string; day: { spent_usd: number }; month: { limit_usd: number } };
    audit: { day: { calls: number } };
  };
  assert.equal(parsed.ledger.mode, 'hard');
  assert.equal(parsed.ledger.day.spent_usd, 0.5);
  assert.equal(parsed.ledger.month.limit_usd, 10);
  assert.equal(parsed.audit.day.calls, 1);

  const off = await run({}, ['--json']);
  assert.deepEqual(JSON.parse(off.out[0] ?? ''), { ledger: null, audit: null });

  const broken = await run({ readAudit: () => Promise.reject(new Error('x')) }, ['--json']);
  assert.equal(broken.code, 1);
  assert.deepEqual(JSON.parse(broken.out[0] ?? ''), {
    ledger: null,
    audit: { note: 'The write audit file could not be read (I/O error).' },
  });
});

test('SPEND-3: an unknown argument is refused with the usage line', async () => {
  const r = await run({}, ['--today']);
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, [
    'x-mcp-ai spend: unknown argument "--today"',
    'usage: x-mcp-ai spend [--json]',
  ]);
  assert.deepEqual(r.out, []);
});
