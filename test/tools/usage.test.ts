// Tests for the platform-usage tool (T-317, WP-3.11). `x_usage_get` is a COMPOSITION-ROOT
// tool (INT-6): it reads the injected session budget, which the frozen `ToolContext` does not
// carry — so every test builds fake `UsageToolDeps`, calls `createUsageTools`, then drives the
// built handler directly against a REAL createHttpClient over an offline undici MockAgent
// (test/helpers/http.ts). Fixtures live in test/fixtures/usage/ and carry `_provenance`
// (DRIFT-4).
//
// undici 6.x matches an interceptor by string-comparing its `path` (with `query` merged in and
// the params sorted) against the incoming request's full path+query, so every intercept below
// pins the EXACT query the endpoint wrapper puts on the wire — including the clamped `days`.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpClient } from '../../src/api/http.js';
import { XError } from '../../src/core/errors.js';
import type { AnyToolDef, EndpointInvoker, ToolContext } from '../../src/core/tooldef.js';
import type { SessionBudget } from '../../src/core/budget.js';
import { USAGE_FIELDS } from '../../src/api/endpoints/usage.js';
import type { RawUsageResponse } from '../../src/api/endpoints/usage.js';
import type { LedgerSnapshot } from '../../src/core/ledger.js';
import type { WriteRateSnapshot } from '../../src/core/writerate.js';
import { createUsageTools } from '../../src/tools/usage.js';
import type { UsageReport, UsageToolDeps } from '../../src/tools/usage.js';
import {
  fakeClock,
  fakeRandom,
  fakeSleep,
  loadFixture,
  makePorts,
  mockHttp,
} from '../helpers/index.js';

/** Build a ToolContext whose `http` is the real client over the offline mock dispatcher. */
function makeCtx(http: ReturnType<typeof mockHttp>): ToolContext {
  const clock = fakeClock(0);
  const client = createHttpClient({
    sleep: fakeSleep(clock).fn,
    random: fakeRandom([0.5]),
    dispatcher: http.dispatcher,
  });
  return { ports: makePorts({ dispatcher: http.dispatcher }), http: client };
}

/** An `EndpointInvoker` that must never be called (validation must reject before any HTTP). */
const NO_HTTP: EndpointInvoker = {
  send: () => {
    throw new Error('handler must not make an API call in this path');
  },
};

/**
 * A fake budget exposing ONLY the read side the tool is allowed to see. `reserve` is
 * deliberately absent from `UsageToolDeps`, so a tool that tried to mutate the counter would
 * not compile (COST-1/COST-2).
 */
function fakeBudget(
  spent: number,
  limit?: number,
  mode: SessionBudget['mode'] = 'warn',
): UsageToolDeps['budget'] {
  return { limit, mode, total: () => spent };
}

function usageTool(deps: UsageToolDeps): AnyToolDef {
  const tools = createUsageTools(deps);
  const tool = tools.find((t) => t.name === 'x_usage_get');
  assert.ok(tool, 'x_usage_get should be built by createUsageTools');
  return tool;
}

/** The `usage.fields` set every request carries (mirrors api/endpoints/usage). */
const FIELD_PARAMS = { 'usage.fields': USAGE_FIELDS } as const;

const FIXTURE = 'usage/usage-tweets.json';
const DEGRADED_FIXTURE = 'usage/usage-degraded.json';

test('x_usage_get ships with the expected axes (P3 read:account, app+user, owned) — WP-3.11 go/no-go resolved GO by the T-010 fact-check', () => {
  const tool = usageTool({ budget: fakeBudget(0) });
  assert.equal(tool.name, 'x_usage_get');
  assert.equal(tool.policy, 'read:account');
  // docs/01 §3.5: the endpoint authenticates with an app bearer token on an approved
  // developer account — no tier gate — so it is app+user and never availability-excluded.
  assert.equal(tool.availability, 'app+user');
  assert.equal(tool.cost, 'owned');
  assert.equal(tool.phase, 3);
  assert.equal(tool.annotations.readOnlyHint, true);
  // The endpoint names no user-level OAuth scope; none is invented.
  assert.deepEqual([...tool.scopes], []);
});

test('x_usage_get: happy path reports posts read vs the cap, the daily series (REND-9 ISO dates) and the per-app split', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  const out = await usageTool({ budget: fakeBudget(0.125, 5) }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;

  assert.equal(report.platform.project_id, '1441234567890123456');
  // The endpoint returns the counters as JSON strings; they surface as numbers (DRIFT-1).
  assert.equal(report.platform.posts_read, 125_000);
  assert.equal(report.platform.cap, 2_000_000);
  assert.equal(report.platform.percent_used, 6.3);
  assert.equal(report.platform.cap_reset_day, 10);
  // REND-9: both a full stamp and a date-only string normalise to ISO-8601 UTC.
  assert.deepEqual(report.platform.daily, [
    { date: '2026-07-29T00:00:00.000Z', posts_read: 80_000 },
    { date: '2026-07-30T00:00:00.000Z', posts_read: 45_000 },
  ]);
  assert.deepEqual(report.platform.by_app, [{ client_app_id: '27847302', posts_read: 125_000 }]);
  assert.equal(out.summary, '125000 of 2000000 posts read (6.3%); local session estimate $0.125.');

  http.assertDone();
  await http.close();
});

test('COST-1: the operator-set credit budget is reported but not settable — the input schema accepts no limit/mode key', async () => {
  const tool = usageTool({ budget: fakeBudget(4.5, 5, 'hard') });

  // A strict schema with only `days`/`raw`: nothing an agent sends can raise, clear, or
  // switch the cap — the tool has no write path to the budget at all.
  for (const attempt of [
    { limit_usd: 999 },
    { budget: { limit: 999 } },
    { mode: 'warn' },
    { reset: true },
  ]) {
    assert.equal(
      tool.input.safeParse(attempt).success,
      false,
      `must reject ${JSON.stringify(attempt)}`,
    );
  }
  assert.equal(tool.input.safeParse({}).success, true);

  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
  const report = (await tool.handler({}, makeCtx(http))).data as UsageReport;

  assert.equal(report.session_budget.limit_usd, 5);
  assert.equal(report.session_budget.mode, 'hard');
  assert.match(report.note, /operator-set and cannot be changed from within this session/);

  http.assertDone();
  await http.close();
});

test('COST-2: platform counts never seed the local session estimate — the two figures stay independent', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  // A fresh process: the platform reports 125 000 posts read this cycle, the local counter is
  // still zero. Reading usage must NOT import the platform figure into the estimate.
  const report = (await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http)))
    .data as UsageReport;

  assert.equal(report.platform.posts_read, 125_000);
  assert.equal(report.session_budget.spent_usd, 0);
  assert.equal(report.session_budget.limit_usd, undefined); // uncapped stays uncapped
  assert.equal(report.session_budget.percent_used, undefined);
  assert.match(report.note, /never seeded or corrected from these platform counts/);

  http.assertDone();
  await http.close();
});

test('COST-3: the session block carries spend, mode, remaining and percent of the cap', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  const report = (
    await usageTool({ budget: fakeBudget(4.5, 5, 'hard') }).handler({}, makeCtx(http))
  ).data as UsageReport;

  assert.deepEqual(report.session_budget, {
    spent_usd: 4.5,
    mode: 'hard',
    limit_usd: 5,
    remaining_usd: 0.5,
    percent_used: 90,
  });

  http.assertDone();
  await http.close();
});

test('session_budget.by_tool reports the per-tool share only once some tool has spent', async () => {
  const http = mockHttp();
  for (let i = 0; i < 2; i += 1) {
    http.pool
      .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
      .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
  }

  const byTool = { x_search_recent: 0.1, x_user_get: 0.02 };
  const capped = (
    await usageTool({
      budget: fakeBudget(0.12, 5),
      spend: { snapshot: () => byTool },
    }).handler({}, makeCtx(http))
  ).data as UsageReport;
  assert.deepEqual(capped.session_budget.by_tool, byTool);

  const idle = (
    await usageTool({ budget: fakeBudget(0), spend: { snapshot: () => ({}) } }).handler(
      {},
      makeCtx(http),
    )
  ).data as UsageReport;
  assert.deepEqual(idle.session_budget, { spent_usd: 0, mode: 'warn' });

  http.assertDone();
  await http.close();
});

test('COST-7: the monthly read cap is reported as the platform states it, and stated to be untracked between sessions', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  const report = (await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http)))
    .data as UsageReport;

  assert.equal(report.platform.cap, 2_000_000);
  assert.match(report.note, /not tracked between sessions/);
  // The platform figures are counts, never money — no dollar field leaks into `platform`.
  assert.equal(
    Object.keys(report.platform).some((k) => k.includes('usd')),
    false,
  );
  assert.match(report.note, /not money/);

  http.assertDone();
  await http.close();
});

test('x_usage_get: an over-range `days` is clamped to 90 on the wire and the clamp is stated', async () => {
  const http = mockHttp();
  // The intercept pins days=90 (clamped), not 400 (requested): a match proves the clamp
  // reached the wire, since undici string-compares the full sorted query.
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS, days: '90' } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  const report = (await usageTool({ budget: fakeBudget(0) }).handler({ days: 400 }, makeCtx(http)))
    .data as UsageReport;

  assert.match(report.note, /days 400 lowered to the maximum of 90\./);

  http.assertDone();
  await http.close();
});

test('x_usage_get: an under-range `days` is raised to 1 on the wire', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS, days: '1' } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  const report = (await usageTool({ budget: fakeBudget(0) }).handler({ days: 0 }, makeCtx(http)))
    .data as UsageReport;

  assert.match(report.note, /days 0 raised to the minimum of 1\./);

  http.assertDone();
  await http.close();
});

test('x_usage_get: an in-range `days` rides the wire verbatim with no clamp note', async () => {
  const http = mockHttp();
  // The intercept pins days=30 exactly as requested: nothing was rewritten.
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS, days: '30' } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));

  const report = (await usageTool({ budget: fakeBudget(0) }).handler({ days: 30 }, makeCtx(http)))
    .data as UsageReport;

  // No clamp happened, so the note must not claim one.
  assert.doesNotMatch(report.note, /raised|lowered/);

  http.assertDone();
  await http.close();
});

test('x_usage_get: a fractional `days` is a typed validation error and no request is sent', async () => {
  const tool = usageTool({ budget: fakeBudget(0) });
  const ctx: ToolContext = { ports: makePorts(), http: NO_HTTP };

  await assert.rejects(
    () => tool.handler({ days: 2.5 }, ctx),
    (err: unknown) => {
      assert.ok(err instanceof XError);
      assert.equal(err.kind, 'validation');
      assert.match(err.message, /whole number/);
      return true;
    },
  );
  // The zod schema rejects it too, so the registry never reaches the handler in production.
  assert.equal(tool.input.safeParse({ days: 2.5 }).success, false);
});

test('x_usage_get: raw: true returns the exact API envelope instead of the compact report', async () => {
  const http = mockHttp();
  const fixture = loadFixture<RawUsageResponse>(FIXTURE);
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, fixture);

  const out = await usageTool({ budget: fakeBudget(0) }).handler({ raw: true }, makeCtx(http));

  assert.deepEqual(out.data, fixture);
  assert.equal(out.summary, 'Raw usage response.');

  http.assertDone();
  await http.close();
});

test('DRIFT-1: a 200 without a `data` block degrades to a stated UNKNOWN, never a silent zero', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(DEGRADED_FIXTURE));

  const out = await usageTool({ budget: fakeBudget(0.02, 1) }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;

  assert.equal(report.platform.cap, undefined);
  assert.equal(report.platform.percent_used, undefined);
  assert.equal(report.platform.daily, undefined);
  assert.match(report.note, /UNKNOWN, not zero/);
  // REND-2: the platform's own reason for the empty report is quoted rather than swallowed.
  assert.match(report.note, /Platform reason: Not authorized for usage/);
  // The local estimate is process state, so it still renders while the platform half is blank.
  assert.equal(report.session_budget.spent_usd, 0.02);
  assert.equal(out.summary, 'platform usage unknown; local session estimate $0.02.');

  http.assertDone();
  await http.close();
});

// --- T-320 F3, second half: the SUCCESS path quotes platform text too -------------------
//
// `platformReason` lifts `errors[].title`/`.detail` out of a degraded 200 and into the report
// note, so it is a third-party-text path into the model's context exactly like the error
// payload is — and it gets the same treatment. "It is X's own text, not a user's" is the
// assumption that left the error path unguarded; origin is not a property of the bytes.

/** U+202E RIGHT-TO-LEFT OVERRIDE — reorders everything after it in a rendered transcript. */
const RLO = '‮';
/** U+200B ZERO WIDTH SPACE and a C1 control: invisible, and both survive JSON transport. */
const ZWSP = '​';
const C1 = '';

test('F3: a degraded 200 has its platform reason stripped of bidi and invisible code points', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, {
      errors: [{ title: `Not${RLO}authorized${ZWSP}`, detail: `No${C1}record.` }],
    });

  const out = await usageTool({ budget: fakeBudget(0.02, 1) }).handler({}, makeCtx(http));
  const note = (out.data as UsageReport).note;

  assert.match(note, /Platform reason: Notauthorized: Norecord\./);
  for (const cp of [RLO, ZWSP, C1]) assert.equal(note.includes(cp), false);

  http.assertDone();
  await http.close();
});

test('F3: an oversized platform reason is capped rather than flooding the context', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, { errors: [{ title: 'x'.repeat(5_000), detail: 'y'.repeat(5_000) }] });

  const out = await usageTool({ budget: fakeBudget(0, 1) }).handler({}, makeCtx(http));
  const note = (out.data as UsageReport).note;

  // FIELD_CAPS.errorText is 500 code points per field, applied to each independently, so the
  // quoted reason cannot exceed ~1 kB however long the platform's strings are.
  assert.equal(note.includes('x'.repeat(600)), false);
  assert.equal(note.includes('y'.repeat(600)), false);
  assert.match(note, /Platform reason: x+…\[truncated\]: y+…\[truncated\]/u);

  http.assertDone();
  await http.close();
});

// --- DRIFT-1 hard cases: every optional/ill-typed field the endpoint can send ----------

test('DRIFT-1: a degraded 200 with no errors[] at all (or an empty error object) invents no platform reason', async () => {
  // REND-2 quoting is best-effort: when the platform explains nothing, the note must say
  // UNKNOWN and stop — a fabricated "Platform reason:" line would be worse than silence.
  const http = mockHttp();

  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, {});
  const bare = await usageTool({ budget: fakeBudget(0.02, 1) }).handler({}, makeCtx(http));
  assert.match((bare.data as UsageReport).note, /UNKNOWN, not zero/);
  assert.doesNotMatch((bare.data as UsageReport).note, /Platform reason/);
  assert.equal(bare.summary, 'platform usage unknown; local session estimate $0.02.');

  // An `errors: [{}]` entry sanitizes to an empty reason — same outcome as no entry.
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, { errors: [{}] });
  const empty = await usageTool({ budget: fakeBudget(0.02, 1) }).handler({}, makeCtx(http));
  assert.match((empty.data as UsageReport).note, /UNKNOWN, not zero/);
  assert.doesNotMatch((empty.data as UsageReport).note, /Platform reason/);

  http.assertDone();
  await http.close();
});

test('DRIFT-1: an absent project count stays unknown beside a real cap and daily series', async () => {
  const http = mockHttp();
  const response = {
    data: {
      project_cap: '100',
      project_id: '13',
      daily_project_usage: [{ date: '2026-07-18', usage: '7' }],
    },
    errors: [{ title: `No${RLO}count`, detail: { toString: false } }],
  };
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
    .reply(200, response)
    .times(2);
  const tool = usageTool({ budget: fakeBudget(0.02) });
  const ctx = makeCtx(http);
  const out = await tool.handler({}, ctx);
  const report = out.data as UsageReport;
  assert.equal(out.summary, 'platform usage unknown; local session estimate $0.02.');
  assert.match(report.note, /UNKNOWN, not zero/);
  assert.match(report.note, /platform\.posts_read field uses 0 as a placeholder/);
  assert.match(report.note, /Platform reason: Nocount /);
  assert.deepEqual(report.platform, {
    project_id: '13',
    posts_read: 0,
    cap: 100,
    daily: [{ date: '2026-07-18T00:00:00.000Z', posts_read: 7 }],
  });
  assert.deepEqual((await tool.handler({ raw: true }, ctx)).data, response);
  http.assertDone();
  await http.close();
});

test('DRIFT-1: missing envelopes and unusable cycle counts preserve the local estimate', async () => {
  const http = mockHttp();
  const tool = usageTool({ budget: fakeBudget(0.02) });
  const ctx = makeCtx(http);
  for (const body of [
    '',
    'null',
    '{"data":null,"errors":[null]}',
    '{"data":{}}',
    '{"data":{"project_usage":null,"project_id":null}}',
    '{"data":{"project_usage":" "}}',
    '{"data":{"project_usage":"n/a"}}',
    '{"data":{"project_usage":1e999}}',
    '{"data":{"project_usage":-1}}',
    '{"data":{"project_usage":1.5}}',
  ]) {
    http.pool
      .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
      .reply(200, body);
    const out = await tool.handler({}, ctx);
    const report = out.data as UsageReport;
    assert.equal(out.summary, 'platform usage unknown; local session estimate $0.02.', body);
    assert.deepEqual(report.platform, { posts_read: 0 }, body);
    assert.match(report.note, /UNKNOWN, not zero/, body);
    assert.doesNotMatch(report.note, /Platform reason/, body);
  }
  http.assertDone();
  await http.close();
});

test('DRIFT-1: numeric and string zero both report a measured 0% of a known cap', async () => {
  const http = mockHttp();
  const tool = usageTool({ budget: fakeBudget(0) });
  const ctx = makeCtx(http);
  for (const value of [0, '0']) {
    http.pool
      .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
      .reply(200, { data: { project_usage: value, project_cap: '100' } });
    const out = await tool.handler({}, ctx);
    const report = out.data as UsageReport;
    assert.equal(out.summary, '0 of 100 posts read (0%); local session estimate $0.');
    assert.deepEqual(report.platform, { posts_read: 0, cap: 100, percent_used: 0 });
    assert.doesNotMatch(report.note, /UNKNOWN|placeholder/);
  }
  http.assertDone();
  await http.close();
});

test('a zero platform cap (and a zero budget limit) is reported as stated but never divided by', async () => {
  // COST-7 says the cap is surfaced exactly as the platform states it — even a nonsense 0.
  // A 0 denominator must simply drop percent_used (both platform- and budget-side), never
  // yield Infinity/NaN into a JSON report.
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, { data: { project_usage: '125000', project_cap: '0' } });

  const out = await usageTool({ budget: fakeBudget(0.5, 0, 'hard') }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;

  assert.equal(report.platform.posts_read, 125_000);
  assert.equal(report.platform.cap, 0); // stated, not "corrected"
  assert.equal(Object.hasOwn(report.platform, 'percent_used'), false);
  // A limit of $0 renders the full budget block with everything already spent-through —
  // and no percent_used key rather than a division by zero.
  assert.deepEqual(report.session_budget, {
    spent_usd: 0.5,
    mode: 'hard',
    limit_usd: 0,
    remaining_usd: 0,
  });
  // The summary keeps the "of 0" wording and just omits the percentage.
  assert.equal(out.summary, '125000 of 0 posts read; local session estimate $0.5.');

  http.assertDone();
  await http.close();
});

test('DRIFT-1: counters already typed as JSON numbers are accepted; a non-finite one never leaks', async () => {
  const http = mockHttp();

  // The docs say the counters come back as strings, but a number-typed counter must not
  // be refused if the platform drifts to proper JSON numbers.
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, { data: { project_usage: 125, project_cap: 200 } });
  const typed = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
  const typedReport = typed.data as UsageReport;
  assert.equal(typedReport.platform.posts_read, 125);
  assert.equal(typedReport.platform.cap, 200);
  assert.equal(typedReport.platform.percent_used, 62.5);
  assert.equal(typed.summary, '125 of 200 posts read (62.5%); local session estimate $0.');

  // `1e999` parses to Infinity — a raw string body so the mock cannot re-serialize it.
  // Infinity must not surface in the report (it is not JSON-encodable) nor feed a percent.
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, '{"data":{"project_usage":1e999,"project_cap":"200"}}');
  const inf = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
  const infReport = inf.data as UsageReport;
  assert.equal(Number.isFinite(infReport.platform.posts_read), true);
  assert.equal(infReport.platform.posts_read, 0);
  assert.equal(infReport.platform.cap, 200);
  assert.equal(Object.hasOwn(infReport.platform, 'percent_used'), false);

  http.assertDone();
  await http.close();
});

test('DRIFT-1: an unparseable cap string drops the cap — the summary falls back to posts read alone', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, { data: { project_usage: '125000', project_cap: 'unlimited' } });

  const out = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;

  // "unlimited" is not a number: the cap key is ABSENT (never 0, never NaN)…
  assert.equal(Object.hasOwn(report.platform, 'cap'), false);
  assert.equal(report.platform.posts_read, 125_000);
  // …and with data present but no cap, the summary states the count without an "of".
  assert.equal(out.summary, '125000 posts read; local session estimate $0.');

  http.assertDone();
  await http.close();
});

test('DRIFT-1: unusable caps cannot produce non-finite or misleading percentages', async () => {
  const http = mockHttp();
  const tool = usageTool({ budget: fakeBudget(0) });
  const ctx = makeCtx(http);
  for (const cap of ['1e-310', -1, 0.5, '9007199254740992', '0x10']) {
    http.pool
      .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
      .reply(200, { data: { project_usage: '3', project_cap: cap, cap_reset_day: -1 } });
    const out = await tool.handler({}, ctx);
    assert.deepEqual((out.data as UsageReport).platform, { posts_read: 3 });
    assert.equal(out.summary, '3 posts read; local session estimate $0.');
  }
  http.assertDone();
  await http.close();
});

test('DRIFT-1: invalid app counts never offset valid reads or round unsafe totals', async () => {
  const http = mockHttp();
  const response = {
    data: {
      project_usage: '5',
      daily_project_usage: [
        { date: '2026-07-17', usage: '-2' },
        { date: '2026-07-18', usage: '0' },
        { date: '2026-07-19', usage: 5 },
      ],
      daily_client_app_usage: [
        { client_app_id: 'a', usage: [{ usage: '5' }, { usage: '-2' }, { usage: 1.5 }] },
        { client_app_id: 'b', usage: [{ usage: Number.MAX_SAFE_INTEGER }, { usage: 1 }] },
        { client_app_id: 'c', usage: [{ usage: '0' }] },
        { client_app_id: 'd', usage: [{ usage: -1 }] },
      ],
    },
  };
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
    .reply(200, response)
    .times(2);
  const tool = usageTool({ budget: fakeBudget(0) });
  const ctx = makeCtx(http);
  const out = await tool.handler({}, ctx);
  assert.deepEqual((out.data as UsageReport).platform, {
    posts_read: 5,
    daily: [
      { date: '2026-07-18T00:00:00.000Z', posts_read: 0 },
      { date: '2026-07-19T00:00:00.000Z', posts_read: 5 },
    ],
    by_app: [
      { client_app_id: 'a', posts_read: 5 },
      { client_app_id: 'c', posts_read: 0 },
    ],
  });
  assert.deepEqual((await tool.handler({ raw: true }, ctx)).data, response);
  http.assertDone();
  await http.close();
});

test('REND-9 / DRIFT-1: malformed daily and per-app entries are skipped or zeroed, never invented', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, {
      data: {
        project_usage: '10',
        daily_project_usage: [
          { date: 'not-a-date', usage: '5' }, // no ISO date → the whole entry is dropped
          { date: '2026-08-30' }, // valid date, absent usage → an honest 0
        ],
        daily_client_app_usage: [
          { usage: [{ date: '2026-08-30', usage: '7' }] }, // no client_app_id → dropped
          { client_app_id: 'app-1' }, // no usage array → total 0
          {
            client_app_id: 'app-2',
            usage: [{ date: '2026-08-30' }, { date: '2026-08-31', usage: '3' }],
          }, // a day without usage adds 0, the parseable day still counts
        ],
      },
    });

  const report = (await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http)))
    .data as UsageReport;

  // REND-9: only the entry with a real date survives, normalised to ISO-8601 UTC.
  assert.deepEqual(report.platform.daily, [{ date: '2026-08-30T00:00:00.000Z', posts_read: 0 }]);
  // An unattributable per-app row is dropped; missing usage never becomes NaN.
  assert.deepEqual(report.platform.by_app, [
    { client_app_id: 'app-1', posts_read: 0 },
    { client_app_id: 'app-2', posts_read: 3 },
  ]);

  http.assertDone();
  await http.close();
});

test('REND-9: an impossible date cannot move reads into the following month', async () => {
  const http = mockHttp();
  const response = {
    data: {
      project_usage: '17',
      daily_project_usage: {
        usage: [
          { date: '2026-02-29', usage: '4' },
          { date: '2026-03-01', usage: '5' },
          { date: '2026-04-31T12:00:00Z', usage: '6' },
          { date: '2026-05', usage: '2' },
        ],
      },
    },
  };
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
    .reply(200, response)
    .times(2);
  const tool = usageTool({ budget: fakeBudget(0) });
  const ctx = makeCtx(http);
  const out = await tool.handler({}, ctx);
  assert.deepEqual((out.data as UsageReport).platform, {
    posts_read: 17,
    daily: [{ date: '2026-03-01T00:00:00.000Z', posts_read: 5 }],
  });
  assert.deepEqual((await tool.handler({ raw: true }, ctx)).data, response);
  http.assertDone();
  await http.close();
});

test('REND-9: validate the local leap day before applying the timestamp offset', async () => {
  const http = mockHttp();
  http.pool.intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS }).reply(200, {
    data: {
      project_usage: '10',
      daily_project_usage: [
        { date: '2024-02-29T23:30:00-02:00', usage: '3' },
        { date: '2024-03-02T00:30:00+02:00', usage: '4' },
        { date: '2024-03-03T25:30:00Z', usage: '2' },
        { date: 0, usage: '1' },
      ],
    },
  });
  const out = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
  assert.deepEqual((out.data as UsageReport).platform.daily, [
    { date: '2024-03-01T01:30:00.000Z', posts_read: 3 },
    { date: '2024-03-01T22:30:00.000Z', posts_read: 4 },
    { date: '1970-01-01T00:00:00.000Z', posts_read: 1 },
  ]);
  http.assertDone();
  await http.close();
});

test('DRIFT-1: malformed breakdown rows do not hide usage totals or intact siblings', async () => {
  const http = mockHttp();
  const response = {
    data: {
      project_usage: '15',
      project_cap: '100',
      daily_project_usage: {
        usage: [
          null,
          { date: null, usage: '4' },
          { date: { toString: false }, usage: '7' },
          { date: '2026-07-19', usage: '11' },
        ],
      },
      daily_client_app_usage: [
        null,
        { client_app_id: 7, usage: [] },
        { client_app_id: ' ', usage: [] },
        { client_app_id: 'invalid', usage: { count: '9' } },
        { client_app_id: 'unavailable', usage: null },
        { client_app_id: 'overflow', usage: [{ usage: '1e308' }, { usage: '1e308' }] },
        { client_app_id: 'app-1', usage: [{ usage: '2' }, null, { usage: 3 }] },
        { client_app_id: 'app-2', usage: [{ usage: '10' }] },
      ],
    },
  };
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
    .reply(200, response)
    .times(2);
  const tool = usageTool({ budget: fakeBudget(0.02) });
  const ctx = makeCtx(http);
  const out = await tool.handler({}, ctx);
  assert.equal(out.summary, '15 of 100 posts read (15%); local session estimate $0.02.');
  assert.deepEqual((out.data as UsageReport).platform, {
    posts_read: 15,
    cap: 100,
    percent_used: 15,
    daily: [{ date: '2026-07-19T00:00:00.000Z', posts_read: 11 }],
    by_app: [
      { client_app_id: 'app-1', posts_read: 5 },
      { client_app_id: 'app-2', posts_read: 10 },
    ],
  });
  assert.deepEqual((await tool.handler({ raw: true }, ctx)).data, response);
  http.assertDone();
  await http.close();
});

test('DRIFT-1: a non-array app breakdown leaves the project series intact', async () => {
  const http = mockHttp();
  http.pool.intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS }).reply(200, {
    data: {
      project_usage: '3',
      daily_project_usage: [null, { date: '2026-07-18', usage: '3' }],
      daily_client_app_usage: { usage: [] },
    },
  });
  const out = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
  assert.deepEqual((out.data as UsageReport).platform, {
    posts_read: 3,
    daily: [{ date: '2026-07-18T00:00:00.000Z', posts_read: 3 }],
  });
  http.assertDone();
  await http.close();
});

// --- Q15: the persisted ledger block (docs/07 §21 LEDGER-1/2) ---------------------------

test('LEDGER-1: no ledger configured → no spend_ledger block and the summary is unchanged', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
  const out = await usageTool({ budget: fakeBudget(0.125, 5) }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;
  assert.equal(Object.hasOwn(report, 'spend_ledger'), false);
  assert.doesNotMatch(report.note, /spend_ledger/);
  http.assertDone();
  await http.close();
});

test('LEDGER-2: with the ledger on, the report carries its snapshot and the summary today’s total', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
  const snapshot: LedgerSnapshot = {
    mode: 'hard',
    day: {
      period: '2026-11-26',
      spent_usd: 0.75,
      limit_usd: 1,
      remaining_usd: 0.25,
      percent_used: 75,
    },
    month: { period: '2026-11', spent_usd: 4.5 },
  };
  const out = await usageTool({
    budget: fakeBudget(0.125, 5),
    ledger: { snapshot: () => snapshot },
  }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;
  assert.deepEqual(report.spend_ledger, snapshot);
  assert.match(report.note, /spend_ledger is the same local estimate persisted across restarts/);
  assert.equal(
    out.summary,
    '125000 of 2000000 posts read (6.3%); local session estimate $0.125; persisted today $0.75.',
  );
  http.assertDone();
  await http.close();
});

// --- Q19: the write-rate block (docs/07 §23 WRATE-9) ------------------------------------

const WRITE_SNAPSHOT: WriteRateSnapshot = {
  hour: {
    period: '2026-11-29T12',
    total: 3,
    by_cell: { 'write:content': 2, 'write:dm': 1 },
    resets_at: '2026-11-29T13:00:00.000Z',
  },
  day: {
    period: '2026-11-29',
    total: 7,
    by_cell: { 'write:content': 6, 'write:dm': 1 },
    resets_at: '2026-11-30T00:00:00.000Z',
  },
  limits: [
    {
      scope: 'total',
      window: 'hour',
      period: '2026-11-29T12',
      limit: 20,
      used: 3,
      remaining: 17,
      resets_at: '2026-11-29T13:00:00.000Z',
    },
  ],
};

test('WRATE-9: no write guard → no write_limits block and the summary is unchanged', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
  const out = await usageTool({ budget: fakeBudget(0.125, 5) }).handler({}, makeCtx(http));
  const report = out.data as UsageReport;
  assert.equal(Object.hasOwn(report, 'write_limits'), false);
  assert.doesNotMatch(report.note, /write_limits/);
  assert.doesNotMatch(out.summary ?? '', /write calls/);
  http.assertDone();
  await http.close();
});

test('WRATE-9: with the guard on, the report carries its counts and the summary this hour and day', async () => {
  for (const ledger of [false, true]) {
    const http = mockHttp();
    http.pool
      .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
      .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
    const out = await usageTool({
      budget: fakeBudget(0.125, 5),
      writeRate: { snapshot: () => WRITE_SNAPSHOT },
      ...(ledger
        ? {
            ledger: {
              snapshot: (): LedgerSnapshot => ({
                mode: 'warn',
                day: { period: '2026-11-29', spent_usd: 0.75 },
                month: { period: '2026-11', spent_usd: 4.5 },
              }),
            },
          }
        : {}),
    }).handler({}, makeCtx(http));
    const report = out.data as UsageReport;
    assert.deepEqual(report.write_limits, WRITE_SNAPSHOT);
    assert.match(
      report.note,
      /write_limits counts write calls .* each post of a thread counts as one/,
    );
    assert.equal(
      out.summary,
      '125000 of 2000000 posts read (6.3%); local session estimate $0.125' +
        (ledger ? '; persisted today $0.75' : '') +
        '; write calls this hour 3, today 7.',
    );
    http.assertDone();
    await http.close();
  }
});

// --- Coverage-audit gap (2026-12-22): LEDGER-1 summary --------------------------------

test('LEDGER-1: with the ledger off the summary is exactly the pre-ledger one (no persisted part)', async () => {
  const http = mockHttp();
  http.pool
    .intercept({ path: '/2/usage/tweets', method: 'GET', query: { ...FIELD_PARAMS } })
    .reply(200, loadFixture<RawUsageResponse>(FIXTURE));
  const out = await usageTool({ budget: fakeBudget(0.125, 5) }).handler({}, makeCtx(http));
  assert.equal(out.summary, '125000 of 2000000 posts read (6.3%); local session estimate $0.125.');
  assert.doesNotMatch(out.summary ?? '', /persisted/);
  http.assertDone();
  await http.close();
});

test('DRIFT-5: the daily project series is read from the documented {project_id, usage[]} object', async () => {
  const http = mockHttp();
  http.pool.intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS }).reply(200, {
    data: {
      project_usage: '15',
      daily_project_usage: {
        project_id: '1',
        usage: [
          { date: '2026-07-18T00:00:00.000Z', usage: '4' },
          { date: '2026-07-19T00:00:00.000Z', usage: '11' },
        ],
      },
    },
  });

  const out = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
  assert.deepEqual((out.data as UsageReport).platform.daily, [
    { date: '2026-07-18T00:00:00.000Z', posts_read: 4 },
    { date: '2026-07-19T00:00:00.000Z', posts_read: 11 },
  ]);

  http.assertDone();
  await http.close();
});

test('DRIFT-5: an unreadable daily project series drops the breakdown, not the report', async () => {
  for (const daily of [{ project_id: '1' }, { usage: 'n/a' }, null, 'n/a']) {
    const http = mockHttp();
    http.pool
      .intercept({ path: '/2/usage/tweets', method: 'GET', query: FIELD_PARAMS })
      .reply(200, { data: { project_usage: '15', daily_project_usage: daily } });

    const out = await usageTool({ budget: fakeBudget(0) }).handler({}, makeCtx(http));
    const { platform } = out.data as UsageReport;
    assert.equal(platform.posts_read, 15);
    assert.equal(platform.daily, undefined);

    http.assertDone();
    await http.close();
  }
});
