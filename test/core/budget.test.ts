// Tests for core/budget.ts (T-112) — the session credit budget with atomic check-and-reserve.
// Corner cases exercised by ID: COST-1 (operator-set, model-immutable, no per-call override),
// COST-2 (unseeded, starts at zero), COST-3 (per-call + session total on every result),
// COST-4 (URL-post $0.20 via CostEstimate.usd override), COST-5 (90% warn / 100% boundaries),
// and CONC-2 (check-and-reserve is atomic — two interleaved calls cannot both pass).

import test from 'node:test';
import assert from 'node:assert/strict';

import { XError } from '../../src/core/errors.js';
import {
  BLOCK_CREATE_USD,
  CONTENT_MANAGE_USD,
  COST_TABLE,
  INTERACTION_DELETE_USD,
  MUTE_DELETE_USD,
  POST_DELETE_USD,
  USER_INTERACTION_CREATE_USD,
  assertCallCost,
  createSessionBudget,
  createSpendByTool,
  priceOf,
} from '../../src/core/budget.js';
import type { AnyToolDef, ResultMeta } from '../../src/core/tooldef.js';
import { archiveTools } from '../../src/tools/archive.js';
import { dmTools } from '../../src/tools/dm.js';
import { engagementTools } from '../../src/tools/engagement.js';
import { graphTools } from '../../src/tools/graph.js';
import { listsTools } from '../../src/tools/lists.js';
import { mediaTools } from '../../src/tools/media.js';
import { postsTools } from '../../src/tools/posts.js';
import { searchTools } from '../../src/tools/search.js';
import { timelinesTools } from '../../src/tools/timelines.js';
import { usersTools } from '../../src/tools/users.js';

test('COST_TABLE prices each class at the verified pay-per-use rate (docs/01 App. B)', () => {
  assert.deepEqual(COST_TABLE, {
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
    // w:action (engagement/graph/moderation writes + deletes) prices per operation via a
    // `cost` resolver on each tool (see the `*_USD` constants below COST_TABLE, verified
    // 2026-09-28, docs/01 App. B) rather than this table lookup. $0 here is an unreachable
    // defensive fallback, never a live price.
    'w:action': 0,
  });
});

test('the per-operation w:action prices match the verified rates (docs/01 App. B)', () => {
  assert.equal(USER_INTERACTION_CREATE_USD, 0.015);
  assert.equal(INTERACTION_DELETE_USD, 0.01);
  assert.equal(MUTE_DELETE_USD, 0.005);
  assert.equal(BLOCK_CREATE_USD, 0.015);
  assert.equal(CONTENT_MANAGE_USD, 0.005);
  assert.equal(POST_DELETE_USD, 0.01);
});

test('priceOf resolves a bare class from the table', () => {
  assert.equal(priceOf('r:post'), 0.005);
  assert.equal(priceOf('w:dm'), 0.015);
  assert.equal(priceOf('local'), 0);
});

test('COST-4: a CostEstimate.usd override wins over the class base (URL post → $0.20)', () => {
  // A URL-bearing post is priced $0.20, not the $0.015 base — via the override, not the table.
  assert.equal(priceOf({ class: 'w:post' }), 0.015);
  assert.equal(priceOf({ class: 'w:post', usd: 0.2 }), 0.2);
  // The same override mechanism prices a count-multiplied read (87 posts × $0.005).
  assert.equal(priceOf({ class: 'r:post', usd: 87 * 0.005 }), 0.435);
  // A non-finite / negative override is ignored in favour of the table price (defensive).
  assert.equal(priceOf({ class: 'r:post', usd: Number.NaN }), 0.005);
  assert.equal(priceOf({ class: 'r:post', usd: -1 }), 0.005);
  // Zero is a LEGITIMATE override, not a missing one: a count-multiplied read that resolved
  // to zero resources costs nothing, and falling back to the table price here would invent a
  // charge for a call that fetched nothing. This is the `>= 0` / `> 0` boundary.
  assert.equal(priceOf({ class: 'r:post', usd: 0 }), 0);
  assert.equal(priceOf({ class: 'w:post', usd: 0 }), 0);
});

test('COST-2: a fresh budget starts at zero and is never seeded', () => {
  const budget = createSessionBudget({ limit: 1, mode: 'warn' });
  assert.equal(budget.total(), 0);
  // Uncapped budgets, too — no usage API is consulted to seed the counter.
  assert.equal(createSessionBudget().total(), 0);
});

test('COST-3: every reservation reports cost_usd and the running session total', () => {
  const budget = createSessionBudget(); // uncapped
  const a: ResultMeta = budget.reserve('r:post'); // 0.005
  assert.deepEqual(a, { cost_usd: 0.005, session_total_usd: 0.005 });
  const b: ResultMeta = budget.reserve('r:user'); // +0.010
  assert.deepEqual(b, { cost_usd: 0.01, session_total_usd: 0.015 });
  const c: ResultMeta = budget.reserve({ class: 'w:post', usd: 0.2 }); // +0.200
  assert.deepEqual(c, { cost_usd: 0.2, session_total_usd: 0.215 });
  assert.equal(budget.total(), 0.215);
});

test('COST-3: below the warn threshold no budget_warning field is present', () => {
  const budget = createSessionBudget({ limit: 1, mode: 'warn' });
  const meta = budget.reserve({ class: 'local', usd: 0.5 }); // 50%
  assert.equal('budget_warning' in meta, false);
  assert.equal(meta.budget_warning, undefined);
});

test('COST-5: warning appears exactly at 90% of the cap, not before', () => {
  const budget = createSessionBudget({ limit: 1, mode: 'warn' });
  const below = budget.reserve({ class: 'local', usd: 0.89 }); // 89%
  assert.equal('budget_warning' in below, false);
  const at = budget.reserve({ class: 'local', usd: 0.01 }); // → 0.90 exactly = 90%
  assert.equal(at.session_total_usd, 0.9);
  assert.match(at.budget_warning ?? '', /~90%/);
});

test('COST-5: hard mode passes exactly at 100% and blocks only past it', () => {
  const budget = createSessionBudget({ limit: 1, mode: 'hard' });
  const at = budget.reserve({ class: 'local', usd: 1 }); // → 100% exactly: allowed
  assert.equal(at.session_total_usd, 1);
  assert.match(at.budget_warning ?? '', /~100%/);
  // Any further non-zero reservation would exceed the cap → blocked.
  assert.throws(
    () => budget.reserve('owned'),
    (err: unknown) => XError.is(err) && err.kind === 'budget',
  );
  // A blocked reservation spends nothing — the counter is untouched.
  assert.equal(budget.total(), 1);
});

test('COST-4: a hard-mode refusal carries the estimate note naming why the call costs more', () => {
  const budget = createSessionBudget({ limit: 0.1, mode: 'hard' });
  const note = 'The text contains a URL, so X prices this post at $0.20 instead of $0.015.';
  assert.throws(
    () => budget.reserve({ class: 'w:post', usd: 0.2, note }),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'budget');
      assert.ok(err.message.includes(note));
      assert.match(err.message, /operator-set limit/);
      return true;
    },
  );
  assert.equal(budget.total(), 0);
});

test('COST-1: hard-mode block is a typed budget error the model cannot override', () => {
  const budget = createSessionBudget({ limit: 0.01, mode: 'hard' });
  assert.throws(
    () => budget.reserve({ class: 'w:post', usd: 0.5 }),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'budget');
      assert.equal(err.fix, 'operator'); // operator-fixable, not agent-fixable
      assert.equal(err.retryable, false);
      // COST-1: the cap is operator-set and immutable from inside the session.
      assert.match(err.message, /operator-set limit; cannot be changed from within this session/);
      return true;
    },
  );
});

test('a hard-mode budget accumulates a priced w:action write across repeated calls and blocks once the cap is crossed', () => {
  // Simulates x_like_set's "like" resolver (User Interaction: Create, $0.015 — docs/01 App. B)
  // reserving repeatedly, the way a real session would as an agent likes several posts.
  const budget = createSessionBudget({ limit: 0.05, mode: 'hard' });
  budget.reserve({ class: 'w:action', usd: USER_INTERACTION_CREATE_USD });
  budget.reserve({ class: 'w:action', usd: USER_INTERACTION_CREATE_USD });
  const third = budget.reserve({ class: 'w:action', usd: USER_INTERACTION_CREATE_USD });
  assert.equal(third.session_total_usd, 0.045);
  assert.match(third.budget_warning ?? '', /~90%/);
  // A fourth like would push the total to $0.06, past the $0.05 cap — refused before spend.
  assert.throws(
    () => budget.reserve({ class: 'w:action', usd: USER_INTERACTION_CREATE_USD }),
    (err: unknown) => XError.is(err) && err.kind === 'budget',
  );
  assert.equal(budget.total(), 0.045);
});

test('COST-1: no cap set → hard mode never blocks (X_MCP_CREDIT_BUDGET unset = no cap)', () => {
  const budget = createSessionBudget({ mode: 'hard' }); // limit undefined
  for (let i = 0; i < 1000; i += 1) budget.reserve({ class: 'w:post', usd: 0.2 });
  assert.equal(budget.limit, undefined);
  assert.equal(budget.total(), 200);
  // Uncapped means no percentage to report — never a warning.
  assert.equal('budget_warning' in budget.reserve('w:post'), false);
});

test('warn mode never blocks: past-100% results carry a warning and still return', () => {
  const budget = createSessionBudget({ limit: 0.01, mode: 'warn' });
  const meta = budget.reserve({ class: 'w:post', usd: 0.5 }); // way over the cap
  assert.equal(meta.session_total_usd, 0.5);
  assert.match(meta.budget_warning ?? '', /exceeded the operator-set credit budget/);
  assert.equal(budget.total(), 0.5); // spend was recorded, not refused
});

test('spending EXACTLY the cap reads as 100% of it, not as exceeding it', () => {
  // The `next <= limit` boundary. Landing precisely on the cap is the last legal state, so
  // the wording must still be the percentage one — "exceeded" would tell the operator they
  // overspent when they did not, and in hard mode the same boundary decides whether the call
  // is allowed at all.
  const budget = createSessionBudget({ limit: 0.015, mode: 'warn' });
  const meta = budget.reserve('w:post'); // $0.015 against a $0.015 cap
  assert.equal(meta.session_total_usd, 0.015);
  assert.match(meta.budget_warning ?? '', /is at ~100% of the operator-set credit budget/);
  assert.doesNotMatch(meta.budget_warning ?? '', /exceeded/);
});

test('hard mode allows the call that lands exactly on the cap and refuses the next one', () => {
  const budget = createSessionBudget({ limit: 0.015, mode: 'hard' });
  assert.equal(budget.reserve('w:post').session_total_usd, 0.015); // exactly the cap: allowed
  assert.throws(
    () => budget.reserve('w:post'),
    (err: unknown) => XError.is(err) && err.kind === 'budget',
  );
  assert.equal(budget.total(), 0.015, 'the refused call must not have been charged');
});

test('COST-5: a zero cap in warn mode flags the very first paid call as exceeded', () => {
  // limit: 0 is a legitimate operator setting ("spend nothing") — the warn threshold
  // degenerates to 0, so any non-free reservation is immediately past the cap.
  const budget = createSessionBudget({ limit: 0, mode: 'warn' });
  const meta = budget.reserve('r:post'); // $0.005 against a $0 cap
  assert.equal(meta.session_total_usd, 0.005);
  assert.match(meta.budget_warning ?? '', /exceeded the operator-set credit budget/);
  // A free call on a FRESH zero-cap budget stays warning-free (total is still $0) —
  // the warning tracks the session total, so any spent budget would flag it.
  const fresh = createSessionBudget({ limit: 0, mode: 'warn' });
  assert.equal('budget_warning' in fresh.reserve('local'), false);
});

test('CONC-2: check-and-reserve is atomic — two interleaved calls cannot both pass', async () => {
  // Remaining ≈ one r:post credit ($0.005); two concurrently-scheduled calls each cost $0.005.
  // A check-then-spend budget (read remaining, yield, then increment) would let BOTH pass;
  // a synchronous check-and-reserve cannot — the event loop can't interleave a sync function,
  // so exactly one reservation succeeds and the other is refused.
  const budget = createSessionBudget({ limit: 0.005, mode: 'hard' });
  const call = async (): Promise<ResultMeta> => {
    await Promise.resolve(); // schedule both on the microtask queue "at the same time"
    return budget.reserve('r:post');
  };
  const results = await Promise.allSettled([call(), call()]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(XError.is((rejected[0] as PromiseRejectedResult).reason));
  assert.equal(budget.total(), 0.005); // only the winning reservation is counted
});

test('a $0 local call never blocks and never warns, even at the cap', () => {
  const budget = createSessionBudget({ limit: 1, mode: 'hard' });
  budget.reserve({ class: 'local', usd: 1 }); // sit exactly at the cap
  const free = budget.reserve('local'); // $0 — does not exceed the cap
  assert.equal(free.cost_usd, 0);
  assert.equal(free.session_total_usd, 1);
  assert.equal(budget.total(), 1);
});

// --- per-resource pricing: unit price × resources returned (docs/01 §3.1, COST-3) ---------

test('COST-3: a read is priced per resource returned, not per call', () => {
  // The platform bills reads per resource; a page of 100 posts costs 100 unit prices.
  assert.equal(priceOf({ class: 'r:post', units: 100 }), 0.5);
  assert.equal(priceOf({ class: 'r:user', units: 3 }), 0.03);
  // One resource is the same price as the bare class — the pre-`units` behaviour.
  assert.equal(priceOf({ class: 'r:post', units: 1 }), priceOf('r:post'));
  assert.equal(priceOf({ class: 'r:post' }), priceOf('r:post'));
});

test('a page that returned nothing bills nothing (units: 0 is honoured, not defaulted)', () => {
  assert.equal(priceOf({ class: 'r:post', units: 0 }), 0);
  assert.equal(priceOf({ class: 'r:user', units: 0 }), 0);
});

test('a nonsense unit count falls back to ONE so nothing can ride free', () => {
  // Defensive: a miswired handler must never make a call cheaper than one resource.
  assert.equal(priceOf({ class: 'r:post', units: -5 }), 0.005);
  assert.equal(priceOf({ class: 'r:post', units: Number.NaN }), 0.005);
  assert.equal(priceOf({ class: 'r:post', units: Number.POSITIVE_INFINITY }), 0.005);
});

test('COST-4: a usd override is an ABSOLUTE per-call price and is never multiplied', () => {
  // A URL-bearing post is $0.20 for the call — a `units` count alongside it changes nothing.
  assert.equal(priceOf({ class: 'w:post', usd: 0.2, units: 4 }), 0.2);
});

test('settle tops up a reservation when the response carried more than one resource', () => {
  const budget = createSessionBudget();
  const held = budget.reserve('r:post'); // check time: one resource priced, $0.005
  assert.equal(held.cost_usd, 0.005);
  const settled = budget.settle(held, { class: 'r:post', units: 25 });
  assert.equal(settled.cost_usd, 0.125);
  assert.equal(settled.session_total_usd, 0.125);
  assert.equal(budget.total(), 0.125); // moved by the difference, not charged twice
});

test('settle refunds down to zero when the page came back empty (REND-1)', () => {
  const budget = createSessionBudget();
  const held = budget.reserve('r:post');
  const settled = budget.settle(held, { class: 'r:post', units: 0 });
  assert.equal(settled.cost_usd, 0);
  assert.equal(settled.session_total_usd, 0);
  assert.equal(budget.total(), 0);
});

test('CONC-2: settle moves the ledger by the difference, never overwriting a concurrent total', () => {
  const budget = createSessionBudget();
  const held = budget.reserve('r:post'); // call A holds $0.005
  budget.reserve('r:user'); // call B reserves $0.010 in between
  assert.equal(budget.total(), 0.015);
  const settled = budget.settle(held, { class: 'r:post', units: 3 }); // A: $0.005 → $0.015
  assert.equal(settled.cost_usd, 0.015);
  // B's $0.010 survives A's settlement: 0.015 (B + A's original) + 0.010 (A's top-up).
  assert.equal(settled.session_total_usd, 0.025);
  assert.equal(budget.total(), 0.025);
});

test('settle never throws in hard mode — the resources were already delivered', () => {
  const budget = createSessionBudget({ limit: 0.01, mode: 'hard' });
  const held = budget.reserve('r:post'); // $0.005, comfortably under the $0.01 cap
  // The response carried 10 posts: $0.05, five times the cap. It cannot be un-returned.
  const settled = budget.settle(held, { class: 'r:post', units: 10 });
  assert.equal(settled.cost_usd, 0.05);
  assert.equal(settled.session_total_usd, 0.05);
  assert.match(settled.budget_warning ?? '', /already delivered/);
  assert.match(settled.budget_warning ?? '', /the next call is/);
  // …and the NEXT call is the one that gets refused (COST-1).
  assert.throws(() => budget.reserve('r:post'), XError);
});

test('settle past the cap in warn mode carries the ordinary past-cap notice', () => {
  const budget = createSessionBudget({ limit: 0.01 });
  const held = budget.reserve('r:post');
  const settled = budget.settle(held, { class: 'r:post', units: 10 });
  assert.match(settled.budget_warning ?? '', /call not blocked/);
  assert.equal(budget.total(), 0.05);
});

test('COST-5: a settle that crosses the 90% line warns like any other charge', () => {
  const budget = createSessionBudget({ limit: 0.1 });
  const held = budget.reserve('r:post');
  assert.equal('budget_warning' in held, false);
  const settled = budget.settle(held, { class: 'r:post', units: 19 }); // $0.095 = 95%
  assert.match(settled.budget_warning ?? '', /~95% of the operator-set credit budget/);
});

test('settling to the same price leaves the ledger untouched', () => {
  const budget = createSessionBudget();
  const held = budget.reserve('r:post');
  const settled = budget.settle(held, { class: 'r:post', units: 1 });
  assert.equal(settled.cost_usd, 0.005);
  assert.equal(budget.total(), 0.005);
  assert.equal('budget_warning' in settled, false);
});

test('a double settle of the same reservation cannot drive the ledger negative', () => {
  // Defensive: unreachable through the gate (the reservation is consumed once), but the
  // counter must stay a plausible total if a future caller settles twice.
  const budget = createSessionBudget();
  const held = budget.reserve('r:post');
  budget.settle(held, { class: 'r:post', units: 0 }); // → $0
  const again = budget.settle(held, { class: 'r:post', units: 0 });
  assert.equal(again.session_total_usd, 0);
  assert.equal(budget.total(), 0);
});

test('no X-calling tool prices a w:action write through the $0 table fallback', () => {
  // COST_TABLE['w:action'] is 0 by design: every w:action write has its own per-operation
  // rate and must supply it through a `cost` resolver. A static `'w:action'` cost would bill
  // $0 and silently under-count the advisory budget. (auth/usage are local/owned factories.)
  const tools: AnyToolDef[] = [
    ...postsTools,
    ...usersTools,
    ...searchTools,
    ...engagementTools,
    ...timelinesTools,
    ...graphTools,
    ...listsTools,
    ...mediaTools,
    ...dmTools,
    ...archiveTools,
  ];
  assert.equal(tools.length, 46);
  const staticActions = tools.filter((tool) => tool.cost === 'w:action').map((tool) => tool.name);
  assert.deepEqual(staticActions, []);
});

test('SpendByTool sorts by spend, drops $0 tools and ignores non-finite deltas', () => {
  const spend = createSpendByTool();
  spend.record('x_b', 0.01);
  spend.record('x_a', 0.01);
  spend.record('x_c', 0.2);
  spend.record('x_d', 0.005);
  spend.record('x_d', -0.005); // released back to $0
  spend.record('x_e', -1); // never below zero
  spend.record('x_a', Number.NaN);
  spend.record('x_a', 0);
  assert.deepEqual(Object.entries(spend.snapshot()), [
    ['x_c', 0.2],
    ['x_a', 0.01],
    ['x_b', 0.01],
  ]);
});

// --- Q14: quote (the dry-run price check) -------------------------------------------

test('Q14/DRY-2: quote prices exactly as reserve would but never moves the counter', () => {
  const budget = createSessionBudget({ limit: 1, mode: 'warn' });
  budget.reserve({ class: 'local', usd: 0.885 });
  const quoted = budget.quote({ class: 'w:post', usd: 0.015 }); // → 0.90 = 90%
  assert.equal(quoted.cost_usd, 0.015);
  assert.equal(quoted.session_total_usd, 0.9); // the total AFTER a real call
  assert.match(quoted.budget_warning ?? '', /~90%/); // the warning the real call would get
  assert.equal(budget.total(), 0.885); // ...and nothing was spent
  // Quoting twice gives the same answer — there is no hidden state.
  assert.deepEqual(budget.quote({ class: 'w:post', usd: 0.015 }), quoted);
  // The real reservation then matches the quote to the cent.
  assert.deepEqual(budget.reserve({ class: 'w:post', usd: 0.015 }), quoted);
});

test('Q14/DRY-2: in hard mode quote refuses with the identical budget error reserve throws', () => {
  const budget = createSessionBudget({ limit: 0.1, mode: 'hard' });
  const cost = { class: 'w:post' as const, usd: 0.2, note: 'URL post.' };
  let fromQuote: unknown;
  let fromReserve: unknown;
  try {
    budget.quote(cost);
  } catch (err) {
    fromQuote = err;
  }
  try {
    budget.reserve(cost);
  } catch (err) {
    fromReserve = err;
  }
  assert.ok(XError.is(fromQuote) && XError.is(fromReserve));
  assert.equal(fromQuote.kind, 'budget');
  assert.equal(fromQuote.message, fromReserve.message);
  assert.equal(budget.total(), 0);
});

// --- Q69: the per-call ceiling ---------------------------------------------------------

test('COST-10: assertCallCost refuses above the ceiling and names the estimate and the way out', () => {
  let refused: unknown;
  try {
    assertCallCost({ class: 'r:post', units: 100, note: 'A full page.' }, 0.25);
  } catch (err) {
    refused = err;
  }
  assert.ok(XError.is(refused));
  assert.equal(refused.kind, 'budget');
  assert.match(refused.message, /may cost up to \$0\.5, over the per-call ceiling of \$0\.25/);
  assert.match(refused.message, /nothing was sent or charged/);
  assert.match(refused.message, /A full page\./);
  assert.match(refused.message, /smaller `max_results`/);
  // Q95, SEC-F10: the way out is asking for less; no setting, command or higher ceiling.
  assert.doesNotMatch(refused.message, /X_MCP_|x-mcp-ai|npx|raise/);
  assert.match(refused.message, /The ceiling is an operator-set limit/);
  assert.match(refused.message, /cannot be changed from within this session/);
});

test('COST-10: an estimate exactly at the ceiling passes, one unit more does not', () => {
  assert.doesNotThrow(() => {
    assertCallCost({ class: 'r:post', units: 20 }, 0.1);
  });
  // 0.001 x 3 is not exactly 0.003 in binary; the boundary must hold anyway.
  assert.doesNotThrow(() => {
    assertCallCost({ class: 'owned', units: 3 }, 0.003);
  });
  assert.throws(() => {
    assertCallCost({ class: 'r:post', units: 21 }, 0.1);
  }, XError);
  assert.throws(() => {
    assertCallCost({ class: 'owned', units: 4 }, 0.003);
  }, XError);
});

test('COST-11/COST-13: a local call is never refused, and no ceiling means no check', () => {
  assert.doesNotThrow(() => {
    assertCallCost('local', 0.000001);
    assertCallCost({ class: 'r:user', units: 1000 }, undefined);
  });
});
