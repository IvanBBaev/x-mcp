// Tests for core/registry.ts (T-113): the registry-as-data + the single request-pipeline
// choke point. The real policy/budget/rate-limit modules are built by sibling tasks, so
// everything here is exercised through FAKE gates declared in this file — the same
// collaborator interfaces the integrator wires the real modules into.
//
// Required corner cases are named/commented by ID: POL-1, POL-5, POL-7 (docs/04 §3.3),
// and MCP-4 (docs/07).

import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import { createRegistry, deriveAnnotations, withCallSignal } from '../../src/core/registry.js';
import { createResolveCache } from '../../src/core/resolve.js';
import type {
  BudgetGate,
  BudgetReservation,
  CallContext,
  PolicyGate,
  RateLimitGate,
  RegistryDeps,
} from '../../src/core/registry.js';
import {
  XError,
  apiError,
  budgetError,
  policyError,
  rateLimitError,
  validationError,
  markUnansweredAttempt,
} from '../../src/core/errors.js';
import type { WriteGuard } from '../../src/core/guards/guard.js';
import { InputNeeded } from '../../src/core/inputneeded.js';
import { POLICY_CELLS } from '../../src/core/tooldef.js';
import type {
  AnyToolDef,
  AvailabilityClass,
  CostEstimate,
  CostSpec,
  EndpointInvoker,
  PolicyClass,
  ToolAnnotations,
  ToolContext,
  ToolHandler,
  XApiRequest,
} from '../../src/core/tooldef.js';
import type { AuditEvent } from '../../src/core/audit.js';
import { createWriteRateGuard, parseWriteLimits } from '../../src/core/writerate.js';
import type { WriteCountEntry, WriteRateGuard } from '../../src/core/writerate.js';
import { createConfirmGate } from '../../src/core/confirm.js';
import type { ConfirmAnswer, ConfirmChannel, ConfirmFallback } from '../../src/core/confirm.js';
import { createSessionBudget } from '../../src/core/budget.js';
import { createBudgetGate } from '../../src/mcp/gates.js';
import { makePorts } from '../helpers/index.js';

// --- Fixtures & fakes ----------------------------------------------------------------

function makeTool(props: {
  name: string;
  policy: PolicyClass;
  description?: string;
  cost?: CostSpec<unknown>;
  input?: z.ZodType<unknown>;
  handler?: ToolHandler<unknown>;
  annotations?: ToolAnnotations;
  availability?: AvailabilityClass;
  credential?: 'app-only';
}): AnyToolDef {
  return {
    name: props.name,
    title: props.name,
    description: props.description ?? `desc ${props.name}`,
    policy: props.policy,
    availability: props.availability ?? 'app+user',
    ...(props.credential !== undefined ? { credential: props.credential } : {}),
    scopes: [],
    cost: props.cost ?? 'local',
    annotations: props.annotations ?? { title: props.name },
    input: props.input ?? z.object({}),
    phase: 1,
    handler: props.handler ?? (() => Promise.resolve({ data: { ok: true } })),
  };
}

const fakeHttp: EndpointInvoker = {
  send: () => Promise.reject(new Error('no HTTP in registry tests')),
};

function fakePolicy(
  over: Partial<{
    isAllowed: (tool: AnyToolDef) => boolean;
    preset: string;
    hideDenied: boolean;
  }> = {},
): PolicyGate {
  return {
    preset: over.preset ?? 'read-only',
    hideDenied: over.hideDenied ?? false,
    isAllowed: over.isAllowed ?? (() => true),
    denyError: (tool) => {
      const cell = tool.policy;
      // POL-7 / SEC-F10, as narrowed by T-320 F2: a denial NAMES the blocked cell and never
      // the unlock env var — for every cell, sensitive or not. This fake used to branch on
      // sensitivity because the real `deniedToolError` did; it no longer does, and a fake that
      // kept the branch would let a regression in the real one pass unnoticed here.
      return policyError(`Blocked by policy: the "${cell}" capability is disabled.`, {
        data: { cell },
      });
    },
  };
}

function fakeBudget(
  over: Partial<{ reservation: BudgetReservation; checkError: XError }> = {},
): BudgetGate {
  return {
    check: () => {
      if (over.checkError) throw over.checkError;
    },
    reserve: () => over.reservation ?? { cost_usd: 0.005, session_total_usd: 0.005 },
  };
}

function fakeRateLimit(error?: XError): RateLimitGate {
  return {
    preflight: () => {
      if (error) throw error;
    },
  };
}

function deps(over: Partial<RegistryDeps> = {}): RegistryDeps {
  return {
    policy: over.policy ?? fakePolicy(),
    budget: over.budget ?? fakeBudget(),
    rateLimit: over.rateLimit ?? fakeRateLimit(),
    ...(over.credentialMode !== undefined ? { credentialMode: over.credentialMode } : {}),
  };
}

function callCtx(over: Partial<CallContext> = {}): CallContext {
  return { ports: makePorts(), http: fakeHttp, ...over };
}

/** Await a promise expected to reject with an XError and return it for inspection. */
async function rejected(p: Promise<unknown>): Promise<XError> {
  let caught: unknown;
  let threw = false;
  try {
    await p;
  } catch (err) {
    threw = true;
    caught = err;
  }
  assert.ok(threw, 'expected the call to reject');
  assert.ok(XError.is(caught), `expected an XError, got ${String(caught)}`);
  return caught;
}

// --- Registry-as-data ----------------------------------------------------------------

test('POL-1: registry-as-data — lookup/size, duplicate-name and unknown-cell guards fail structurally', () => {
  const a = makeTool({ name: 'x_post_get', policy: 'read:content' });
  const b = makeTool({ name: 'x_post_create', policy: 'write:content' });
  const reg = createRegistry([a, b], deps());

  assert.equal(reg.size, 2);
  assert.equal(reg.get('x_post_get'), a);
  assert.equal(reg.get('missing'), undefined);
  assert.deepEqual(
    reg.all().map((t) => t.name),
    ['x_post_get', 'x_post_create'],
  );

  // A duplicate name is a wiring bug surfaced at construction, never at call time.
  assert.throws(() => createRegistry([a, a], deps()), /duplicate tool name/);

  // POL-1: a tool "missing classification" (an invalid policy cell) cannot register.
  const bad = makeTool({ name: 'x_bad', policy: 'read:nonsense' as PolicyClass });
  assert.throws(() => createRegistry([bad], deps()), /unknown policy cell/);
});

// --- MCP annotations (MCP-4) ---------------------------------------------------------

test('MCP-4: annotations derive from the policy class, overriding a tool’s declared hints', () => {
  // A read tool that lies (declares destructive) still derives readOnly, never destructive.
  const read = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    annotations: { title: 'Get', destructiveHint: true },
  });
  const del = makeTool({ name: 'x_list_delete', policy: 'destructive:content' });
  const bookmark = makeTool({ name: 'x_bookmark_set', policy: 'write:engagement' });
  const write = makeTool({ name: 'x_post_create', policy: 'write:content' });

  assert.deepEqual(deriveAnnotations(read), {
    title: 'Get',
    readOnlyHint: true,
    destructiveHint: false,
  });
  assert.deepEqual(deriveAnnotations(del), {
    title: 'x_list_delete',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false, // destructive:* is destructive & NON-idempotent
  });
  assert.deepEqual(deriveAnnotations(bookmark), {
    title: 'x_bookmark_set',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true, // a merged `*_set` write is idempotent
  });
  assert.deepEqual(deriveAnnotations(write), {
    title: 'x_post_create',
    readOnlyHint: false,
    destructiveHint: false,
  });

  // openWorldHint is the spec default (true) and left out; a tool that DECLARES false keeps
  // it (Q08). A declared `true` changes nothing. listForMcp surfaces the DERIVED set.
  const local = makeTool({
    name: 'x_rate_limit_status',
    policy: 'read:account',
    annotations: { title: 'Rate', openWorldHint: false },
  });
  const openDeclared = makeTool({
    name: 'x_user_get',
    policy: 'read:user',
    annotations: { title: 'User', openWorldHint: true },
  });
  assert.deepEqual(deriveAnnotations(local), {
    title: 'Rate',
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  });
  assert.ok(!('openWorldHint' in deriveAnnotations(openDeclared)));
  const reg = createRegistry([read, del, bookmark, write, local], deps());
  for (const rt of reg.listForMcp()) {
    if (rt.name === 'x_rate_limit_status') assert.equal(rt.annotations.openWorldHint, false);
    else assert.ok(!('openWorldHint' in rt.annotations), rt.name);
  }
});

// --- Destructive-classification consistency (POL-5) ----------------------------------

test('POL-5: destructive classifications stay consistent with the taxonomy', () => {
  // The catalog's destructive tools must classify as destructive:* — the registry derives
  // destructiveHint from that cell, so a drift between a tool's name and its cell is caught.
  const cases: Array<[string, PolicyClass]> = [
    ['x_list_delete', 'destructive:content'],
    ['x_block_set', 'destructive:social-graph'],
    ['x_unfollow', 'destructive:social-graph'],
  ];
  for (const [name, policy] of cases) {
    const ann = deriveAnnotations(makeTool({ name, policy }));
    assert.equal(ann.destructiveHint, true, `${name} must be destructive`);
    assert.equal(ann.idempotentHint, false, `${name} must be non-idempotent`);
    assert.equal(ann.readOnlyHint, false);
  }
});

// --- Denied-tool resolution (POL-7) --------------------------------------------------

test('POL-7: denied tools stay listed + annotated; X_MCP_HIDE_DENIED drops them entirely', () => {
  const allowed = makeTool({ name: 'x_post_get', policy: 'read:content' });
  const denied = makeTool({ name: 'x_dm_send', policy: 'write:dm', description: 'Send a DM.' });
  const policy = fakePolicy({ preset: 'read-only', isAllowed: (t) => t.name !== 'x_dm_send' });

  const reg = createRegistry([allowed, denied], deps({ policy }));
  const listed = reg.listForMcp();
  assert.equal(listed.length, 2); // denied tool stays VISIBLE (POL-1 / POL-7)

  const dm = listed.find((t) => t.name === 'x_dm_send');
  assert.ok(dm);
  assert.equal(dm.denied, true);
  assert.equal(dm.description, 'Send a DM. (disabled by policy `read-only`)');

  const get = listed.find((t) => t.name === 'x_post_get');
  assert.equal(get?.denied, false);
  assert.equal(get?.description, 'desc x_post_get');

  // X_MCP_HIDE_DENIED removes denied tools from registration entirely.
  const hidden = createRegistry(
    [allowed, denied],
    deps({ policy: fakePolicy({ isAllowed: (t) => t.name !== 'x_dm_send', hideDenied: true }) }),
  );
  assert.deepEqual(
    hidden.listForMcp().map((t) => t.name),
    ['x_post_get'],
  );
});

test('POL-7 / POL-1: a denied tool is visible but its call is rejected with a policy error — no unlock hint for ANY cell', async () => {
  const dm = makeTool({ name: 'x_dm_send', policy: 'write:dm' });
  const reg = createRegistry([dm], deps({ policy: fakePolicy({ isAllowed: () => false }) }));

  // POL-1: the denied tool is still listed.
  assert.equal(reg.listForMcp().length, 1);

  // POL-7: the call is terminal, typed policy, operator-fixable, non-retryable.
  const err = await rejected(reg.call('x_dm_send', {}, callCtx()));
  assert.equal(err.kind, 'policy');
  assert.equal(err.retryable, false);
  assert.equal(err.fix, 'operator');
  assert.equal(err.data.cell, 'write:dm');
  // SEC-F10: the sensitive-cell error must NOT hand back the unlock env var/value.
  assert.doesNotMatch(err.message, /X_MCP_POLICY_ALLOW/);

  // T-320 F2: neither does a LOW-SENSITIVITY one. This assertion used to be the mirror image
  // — `assert.match(..., /X_MCP_POLICY_ALLOW/)`, pinning the hint as intended behaviour. It was
  // the leaking half of a two-call escalation: `x_auth_status` hands over the whole policy
  // matrix, so any denial that spells out the env var and its syntax completes the recipe for a
  // cell the agent could not otherwise unlock. Withholding only counts if it is total.
  const eng = makeTool({ name: 'x_like_set', policy: 'write:engagement' });
  const reg2 = createRegistry([eng], deps({ policy: fakePolicy({ isAllowed: () => false }) }));
  const err2 = await rejected(reg2.call('x_like_set', {}, callCtx()));
  assert.equal(err2.kind, 'policy');
  assert.equal(err2.data.cell, 'write:engagement'); // still actionable via `data.cell`…
  assert.doesNotMatch(err2.message, /X_MCP/); // …without naming any env var.
});

// --- The pipeline gauntlet -----------------------------------------------------------

test('the pipeline runs the gauntlet in order (validate → policy → rate-limit → budget → handler → reserve) and attaches ResultMeta', async () => {
  const order: string[] = [];
  let seenCtx: ToolContext | undefined;
  let checkEstimate: CostEstimate | undefined;
  let reserveEstimate: CostEstimate | undefined;

  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    cost: 'w:post',
    input: z.object({}).transform((v) => {
      order.push('validate');
      return v;
    }),
    handler: (_input, ctx) => {
      order.push('handler');
      seenCtx = ctx;
      return Promise.resolve({ data: { id: '1' }, summary: 'created' });
    },
  });

  const policy: PolicyGate = {
    preset: 'default',
    hideDenied: false,
    isAllowed: () => {
      order.push('policy');
      return true;
    },
    denyError: () => policyError('unused'),
  };
  const budget: BudgetGate = {
    check: (e) => {
      order.push('budget-check');
      checkEstimate = e;
    },
    reserve: (e) => {
      order.push('reserve');
      reserveEstimate = e;
      return { cost_usd: 0.02, session_total_usd: 0.5 };
    },
  };
  const rateLimit: RateLimitGate = {
    preflight: () => {
      order.push('rate');
    },
  };

  const reg = createRegistry([tool], { policy, budget, rateLimit });
  const ctrl = new AbortController();
  const result = await reg.call('x_post_create', {}, callCtx({ signal: ctrl.signal }));

  assert.deepEqual(order, ['validate', 'policy', 'rate', 'budget-check', 'handler', 'reserve']);
  assert.deepEqual(result.data, { id: '1' });
  assert.equal(result.summary, 'created');
  assert.deepEqual(result.meta, { cost_usd: 0.02, session_total_usd: 0.5 });

  // The estimate is resolved once from the cost class and used for both check and reserve.
  assert.deepEqual(checkEstimate, { class: 'w:post' });
  assert.deepEqual(reserveEstimate, { class: 'w:post' });

  // The handler receives a full ToolContext: ports, an invoker, the signal. The invoker is
  // NOT the raw one — MCP-7 binds the call signal to it (see the MCP-7 tests below).
  assert.ok(seenCtx);
  assert.notEqual(seenCtx.http, fakeHttp);
  assert.equal(seenCtx.signal, ctrl.signal);
  assert.equal(typeof seenCtx.ports.clock.now(), 'number');
});

test('REND-8: the call context hands the shared resolve cache through to the handler, with and without a signal', async () => {
  const seen: (ToolContext | undefined)[] = [];
  const tool = makeTool({
    name: 'x_user_get',
    policy: 'read:content',
    handler: (_input, ctx) => {
      seen.push(ctx);
      return Promise.resolve({ data: { ok: true } });
    },
  });
  const reg = createRegistry([tool], deps());
  const resolveCache = createResolveCache();

  await reg.call('x_user_get', {}, callCtx({ resolveCache }));
  await reg.call('x_user_get', {}, callCtx({ resolveCache, signal: new AbortController().signal }));
  await reg.call('x_user_get', {}, callCtx());

  assert.equal(seen[0]?.resolveCache, resolveCache);
  assert.equal(seen[1]?.resolveCache, resolveCache);
  assert.equal(seen[2]?.resolveCache, undefined);
  assert.equal(seen[2] !== undefined && 'resolveCache' in seen[2], false);
});

test('validation runs before any gate; an unknown tool name is a typed validation error', async () => {
  let policyChecked = false;
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    input: z.object({ id: z.string() }),
  });
  const policy = fakePolicy({
    isAllowed: () => {
      policyChecked = true;
      return true;
    },
  });
  const reg = createRegistry([tool], deps({ policy }));

  const err = await rejected(reg.call('x_post_get', { id: 123 }, callCtx()));
  assert.equal(err.kind, 'validation');
  assert.equal(err.fix, 'agent');
  assert.equal(policyChecked, false); // validation short-circuits before the policy gate

  const unknown = await rejected(reg.call('x_nope', {}, callCtx()));
  assert.equal(unknown.kind, 'validation');
});

test('a zod issue with no field path (a whole-input failure) is reported as "(root)", not blank', async () => {
  const tool = makeTool({ name: 'x_whole_input', policy: 'read:content', input: z.string() });
  const reg = createRegistry([tool], deps());

  // The raw input is an object, not a string: zod fails the whole value, so the issue's
  // `path` is `[]` — the empty-path branch this test pins.
  const err = await rejected(reg.call('x_whole_input', {}, callCtx()));
  assert.equal(err.kind, 'validation');
  assert.match(err.message, /\(root\):/);
});

test('budget: hard-mode pre-flight refuses (nothing reserved); warn-mode surfaces budget_warning', async () => {
  let handlerRan = false;
  let reserved = false;
  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    handler: () => {
      handlerRan = true;
      return Promise.resolve({ data: {} });
    },
  });

  // Hard-mode over cap: the pre-flight check throws; the handler never runs; nothing is reserved.
  const hard = createRegistry(
    [tool],
    deps({
      budget: {
        check: () => {
          throw budgetError('Session budget exhausted.');
        },
        reserve: () => {
          reserved = true;
          return { cost_usd: 0, session_total_usd: 0 };
        },
      },
    }),
  );
  const err = await rejected(hard.call('x_post_create', {}, callCtx()));
  assert.equal(err.kind, 'budget');
  assert.equal(handlerRan, false);
  assert.equal(reserved, false);

  // Warn-mode: the reservation carries a warning that flows into ResultMeta.
  const warn = createRegistry(
    [tool],
    deps({
      budget: fakeBudget({
        reservation: {
          cost_usd: 0.02,
          session_total_usd: 0.95,
          budget_warning: 'Approaching cap (95%).',
        },
      }),
    }),
  );
  const res = await warn.call('x_post_create', {}, callCtx());
  assert.equal(res.meta.budget_warning, 'Approaching cap (95%).');
  assert.equal(res.meta.session_total_usd, 0.95);
});

test('rate-limit preflight refuses a known-exhausted window before the handler runs', async () => {
  let handlerRan = false;
  const tool = makeTool({
    name: 'x_search',
    policy: 'read:content',
    handler: () => {
      handlerRan = true;
      return Promise.resolve({ data: {} });
    },
  });
  const reg = createRegistry(
    [tool],
    deps({
      rateLimit: fakeRateLimit(
        rateLimitError('Rate limited; retry after the window resets.', {
          data: { retry_after_seconds: 30 },
        }),
      ),
    }),
  );
  const err = await rejected(reg.call('x_search', {}, callCtx()));
  assert.equal(err.kind, 'rate-limit');
  assert.equal(err.retryable, true);
  assert.equal(handlerRan, false);
});

test('RATE-2/INT-2: a call the rate-limit preflight refuses never reaches the budget check', async () => {
  // The shipped budget gate charges at `check` (INT-2). A local refusal sends nothing to X,
  // so the preflight must run first: otherwise an agent retrying inside an exhausted window
  // drains a hard-mode budget with calls the platform never saw.
  let checks = 0;
  const budget: BudgetGate = {
    check: () => {
      checks += 1;
    },
    reserve: () => ({ cost_usd: 0.005, session_total_usd: 0.005 }),
  };
  const reg = createRegistry(
    [makeTool({ name: 'x_post_get', policy: 'read:content' })],
    deps({ budget, rateLimit: fakeRateLimit(rateLimitError('Rate limited.')) }),
  );

  for (let i = 0; i < 3; i += 1) {
    const err = await rejected(reg.call('x_post_get', {}, callCtx()));
    assert.equal(err.kind, 'rate-limit');
  }
  assert.equal(checks, 0);
});

test('handler errors: an XError propagates unchanged; a non-XError is wrapped as api without leaking its message (REND-7)', async () => {
  const leaky = makeTool({
    name: 'x_a',
    policy: 'read:content',
    handler: () => Promise.reject(new Error('secret @victim bio text')),
  });
  const reg = createRegistry([leaky], deps());
  const err = await rejected(reg.call('x_a', {}, callCtx()));
  assert.equal(err.kind, 'api');
  assert.doesNotMatch(err.message, /secret @victim bio text/);

  const typed = makeTool({
    name: 'x_b',
    policy: 'read:content',
    handler: () => Promise.reject(rateLimitError('too fast')),
  });
  const reg2 = createRegistry([typed], deps());
  const err2 = await rejected(reg2.call('x_b', {}, callCtx()));
  assert.equal(err2.kind, 'rate-limit'); // passed through untouched
});

// --- Cooperative cancellation (MCP-7) -------------------------------------------------
//
// The registry is THE choke point: it binds the `tools/call` signal to the invoker it hands
// the handler, so cancellation reaches every in-flight request of every tool without any
// endpoint or tool opting in (docs/07 MCP-7, generalizing ARCH-F7 beyond media).

/** An invoker that records the requests it is handed and answers with a fixed payload. */
function recordingHttp(sink: XApiRequest[]): EndpointInvoker {
  return {
    send<T>(req: XApiRequest): Promise<T> {
      sink.push(req);
      return Promise.resolve({ ok: true } as unknown as T);
    },
  };
}

test('MCP-7: the call signal is bound to the invoker — EVERY request a handler sends carries it', async () => {
  const sent: XApiRequest[] = [];
  // A multi-request handler: the media-style INIT → APPEND×2 → FINALIZE conversation is the
  // reason the binding lives on the invoker and not on one call site.
  const tool = makeTool({
    name: 'x_media_upload',
    policy: 'write:content',
    handler: async (_input, ctx) => {
      await ctx.http.send({ method: 'POST', path: '/2/media/upload', body: { command: 'INIT' } });
      await ctx.http.send({ method: 'POST', path: '/2/media/upload', body: { segment: 0 } });
      await ctx.http.send({ method: 'POST', path: '/2/media/upload', body: { segment: 1 } });
      await ctx.http.send({
        method: 'POST',
        path: '/2/media/upload',
        body: { command: 'FINALIZE' },
        scopes: ['media.write'],
      });
      return { data: { ok: true } };
    },
  });

  const ctrl = new AbortController();
  const reg = createRegistry([tool], deps());
  await reg.call('x_media_upload', {}, callCtx({ http: recordingHttp(sent), signal: ctrl.signal }));

  assert.equal(sent.length, 4);
  for (const req of sent) {
    assert.ok(req.signal, 'every request must carry a cancellation signal');
    assert.equal(req.signal.aborted, false);
  }
  // One abort tears down every segment request — including ones already on the wire.
  ctrl.abort();
  for (const req of sent) assert.equal(req.signal?.aborted, true);

  // The wrapper is transparent: it only ADDS `signal`, it never rewrites the request.
  assert.equal(sent[0]?.method, 'POST');
  assert.equal(sent[0]?.path, '/2/media/upload');
  assert.deepEqual(sent[1]?.body, { segment: 0 });
  assert.deepEqual(sent[3]?.scopes, ['media.write']);
});

test('MCP-7: a call with no host signal passes its requests through unchanged — no signal on the wire', async () => {
  // The handler's invoker is a thin send-tracking wrapper (so a refusal before the first
  // request can hand its reservation back), never a signal binding: with no host signal
  // the request reaches the transport exactly as the handler built it.
  const sent: XApiRequest[] = [];
  const raw = recordingHttp(sent);
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    handler: async (_input, ctx) => {
      await ctx.http.send({ method: 'GET', path: '/2/tweets/1' });
      return { data: { ok: true } };
    },
  });

  const reg = createRegistry([tool], deps());
  await reg.call('x_post_get', {}, callCtx({ http: raw }));

  assert.deepEqual(sent, [{ method: 'GET', path: '/2/tweets/1' }]);
  assert.equal(sent[0]?.signal, undefined);
});

test('MCP-7: an explicit per-request signal is COMBINED with the call signal, never replaced', async () => {
  // Either side firing must tear the request down; neither layer can silently disable the
  // other's cancellation. Two independent wrappers, one per direction.
  const callSide = new AbortController();
  const sentA: XApiRequest[] = [];
  const boundA = withCallSignal(recordingHttp(sentA), callSide.signal);
  const ownA = new AbortController();
  await boundA.send({ method: 'GET', path: '/2/tweets/1', signal: ownA.signal });
  const combinedA = sentA[0]?.signal;
  assert.ok(combinedA);
  assert.equal(combinedA.aborted, false);
  callSide.abort(); // the host cancelled the tools/call
  assert.equal(combinedA.aborted, true);

  const callSideB = new AbortController();
  const sentB: XApiRequest[] = [];
  const boundB = withCallSignal(recordingHttp(sentB), callSideB.signal);
  const ownB = new AbortController();
  await boundB.send({ method: 'GET', path: '/2/tweets/2', signal: ownB.signal });
  const combinedB = sentB[0]?.signal;
  assert.ok(combinedB);
  assert.equal(combinedB.aborted, false);
  ownB.abort(); // the endpoint's own sub-timeout fired
  assert.equal(combinedB.aborted, true);
  assert.equal(callSideB.signal.aborted, false); // and it did NOT abort the whole call
});

test('MCP-7: a call cancelled before it starts does nothing at all — no gate, no handler, no charge', async () => {
  const seen: string[] = [];
  let handlerRan = false;
  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    input: z.object({ text: z.string() }),
    handler: () => {
      handlerRan = true;
      return Promise.resolve({ data: {} });
    },
  });
  const policy = fakePolicy({
    isAllowed: () => {
      seen.push('policy');
      return true;
    },
  });
  const budget: BudgetGate = {
    check: () => {
      seen.push('budget-check');
    },
    reserve: () => {
      seen.push('reserve');
      return { cost_usd: 0.015, session_total_usd: 0.015 };
    },
  };
  const rateLimit: RateLimitGate = {
    preflight: () => {
      seen.push('rate');
    },
  };

  const ctrl = new AbortController();
  ctrl.abort();
  const reg = createRegistry([tool], { policy, budget, rateLimit });
  // Note the input is INVALID too: cancellation short-circuits even ahead of validation.
  const err = await rejected(
    reg.call('x_post_create', { text: 7 }, callCtx({ signal: ctrl.signal })),
  );

  assert.equal(err.kind, 'network'); // the frozen taxonomy's answer — no new class invented
  assert.match(err.message, /cancelled by the MCP host/);
  assert.equal(handlerRan, false);
  assert.deepEqual(seen, []); // not a single gate ran, so nothing was charged (INT-2)
});

test('MCP-7: a raw AbortError escaping a handler renders as the cancellation error, not "failed unexpectedly"', async () => {
  const ctrl = new AbortController();
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    handler: (_input, ctx) => {
      ctrl.abort(); // the host cancels while the handler is mid-flight
      ctx.signal?.throwIfAborted(); // a handler that merely honours the signal (MEDIA-7)
      return Promise.resolve({ data: {} });
    },
  });
  const reg = createRegistry([tool], deps());
  const err = await rejected(reg.call('x_post_get', {}, callCtx({ signal: ctrl.signal })));

  assert.equal(err.kind, 'network');
  assert.equal(err.retryable, true); // a cancelled READ is safely re-issuable
  assert.match(err.message, /cancelled by the MCP host/);
  assert.doesNotMatch(err.message, /failed unexpectedly/);
});

test('MCP-7: an AbortError thrown WITHOUT the host signal being aborted is still recognized as a cancellation', async () => {
  // Unlike the test above, the call signal here is never aborted — so the pipeline's
  // `signal?.aborted === true` short-circuit is false and `isAbortError` itself must
  // classify the thrown DOMException. That is the only path that exercises it.
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    handler: () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')),
  });
  const reg = createRegistry([tool], deps());
  const err = await rejected(reg.call('x_post_get', {}, callCtx()));

  assert.equal(err.kind, 'network');
  assert.match(err.message, /cancelled by the MCP host/);
  assert.doesNotMatch(err.message, /failed unexpectedly/);
});

test('MCP-7 → POST-4: a cancelled WRITE is non-retryable and warns the platform may have applied it', async () => {
  const ctrl = new AbortController();
  const write = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    handler: () => {
      ctrl.abort();
      // A `DOMException` named AbortError, exactly as fetch/fs teardown produces it.
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    },
  });
  const reg = createRegistry([write], deps());
  const err = await rejected(reg.call('x_post_create', {}, callCtx({ signal: ctrl.signal })));

  assert.equal(err.kind, 'network');
  assert.equal(err.retryable, false); // POST-4: never blind-retry an ambiguous write
  assert.match(err.message, /may nevertheless have been applied/);
  assert.match(err.message, /POST-4/);
});

test('COST-3: the handler’s resource count reaches the budget gate’s settle step', async () => {
  // Step 6 is the settle step: the gate held ONE resource at check time (it could not know
  // the count), and the registry hands it what the response actually carried.
  const seen: { units?: number; called: number } = { called: 0 };
  const tool = makeTool({
    name: 'x_post_search',
    policy: 'read:content',
    cost: 'r:post',
    handler: () => Promise.resolve({ data: { items: [1, 2, 3] }, units: 3 }),
  });
  const budget: BudgetGate = {
    check: () => {},
    reserve: (_e, units) => {
      seen.called += 1;
      if (units !== undefined) seen.units = units;
      return { cost_usd: 0.015, session_total_usd: 0.015 };
    },
  };

  const reg = createRegistry([tool], deps({ budget }));
  const result = await reg.call('x_post_search', {}, callCtx());

  assert.equal(seen.called, 1);
  assert.equal(seen.units, 3);
  assert.deepEqual(result.meta, { cost_usd: 0.015, session_total_usd: 0.015 });
  // The count is accounting only — it never leaks into the agent-facing payload.
  assert.deepEqual(result.data, { items: [1, 2, 3] });
  assert.equal('units' in result, false);
});

test('a handler that reports no count settles at one resource (undefined, not zero)', async () => {
  // The pre-`units` contract: every single-resource tool keeps charging exactly one unit.
  let seen: number | undefined | 'unset' = 'unset';
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    cost: 'r:post',
    handler: () => Promise.resolve({ data: { id: '1' } }),
  });
  const budget: BudgetGate = {
    check: () => {},
    reserve: (_e, units) => {
      seen = units;
      return { cost_usd: 0.005, session_total_usd: 0.005 };
    },
  };

  const reg = createRegistry([tool], deps({ budget }));
  await reg.call('x_post_get', {}, callCtx());
  assert.equal(seen, undefined); // NOT 0 — an absent count must not read as "nothing billable"
});

test('COST-3: a zero count is forwarded verbatim, so an empty page bills nothing', async () => {
  let seen: number | undefined = undefined;
  const tool = makeTool({
    name: 'x_post_search',
    policy: 'read:content',
    cost: 'r:post',
    handler: () => Promise.resolve({ data: { items: [] }, units: 0 }),
  });
  const budget: BudgetGate = {
    check: () => {},
    reserve: (_e, units) => {
      seen = units;
      return { cost_usd: 0, session_total_usd: 0 };
    },
  };

  const reg = createRegistry([tool], deps({ budget }));
  await reg.call('x_post_search', {}, callCtx());
  assert.equal(seen, 0);
});

test('RATE-2/COST-3: a handler that refuses before its first request has its reservation released', async () => {
  // The shipped gate charges at `check` (step 4). A handler refusal that needs the
  // filesystem (MEDIA-5) cannot move into the schema, so the pipeline hands the
  // reservation back when no request ever left through the invoker.
  const seen: string[] = [];
  const tool = makeTool({
    name: 'x_media_upload',
    policy: 'write:content',
    handler: () => Promise.reject(validationError('Path outside the media directory.')),
  });
  const budget: BudgetGate = {
    check: () => {
      seen.push('check');
    },
    reserve: () => {
      seen.push('reserve');
      return { cost_usd: 0.005, session_total_usd: 0.005 };
    },
    release: () => {
      seen.push('release');
    },
  };

  const reg = createRegistry([tool], deps({ budget }));
  const err = await rejected(reg.call('x_media_upload', {}, callCtx()));
  assert.equal(err.kind, 'validation'); // the handler's own error, unchanged
  assert.deepEqual(seen, ['check', 'release']); // released instead of settled, never both
});

test('RATE-2/COST-3: once a request was handed to the invoker, a failing call stays charged', async () => {
  // `fakeHttp` rejects every send: the request "left" and failed in transport, so whether
  // it reached X is unknowable here — the reservation is kept (over-count, never under).
  const seen: string[] = [];
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    handler: async (_input, ctx) => {
      await ctx.http.send({ method: 'GET', path: '/2/tweets' });
      return { data: {} };
    },
  });
  const budget: BudgetGate = {
    check: () => {
      seen.push('check');
    },
    reserve: () => ({ cost_usd: 0.005, session_total_usd: 0.005 }),
    release: () => {
      seen.push('release');
    },
  };

  const reg = createRegistry([tool], deps({ budget }));
  await rejected(reg.call('x_post_get', {}, callCtx()));
  assert.deepEqual(seen, ['check']);
});

test('COST-3: a paged read that ends in an error is refunded only when every attempt was answered', async () => {
  for (const [lostFirst, settled] of [
    [false, [1]],
    [true, []],
  ] as const) {
    const failure = apiError('Not found.', { data: { http_status: 404 } });
    if (lostFirst) markUnansweredAttempt(failure);
    const units: (number | undefined)[] = [];
    const tool = makeTool({
      name: 'x_post_search',
      policy: 'read:content',
      cost: () => ({ class: 'r:post', units: 100 }),
      handler: async (_input, ctx) => {
        await ctx.http.send({ method: 'GET', path: '/2/tweets/search/recent' });
        return { data: {} };
      },
    });
    const budget: BudgetGate = {
      check: () => {},
      reserve: (_e, n) => {
        units.push(n);
        return { cost_usd: 0.005, session_total_usd: 0.005 };
      },
    };
    const reg = createRegistry([tool], deps({ budget }));
    const http = { send: () => Promise.reject(failure) };
    await rejected(reg.call('x_post_search', {}, { ...callCtx(), http }));
    assert.deepEqual(units, settled);
  }
});

test('RATE-2/COST-3: a gate without `release` still surfaces a local handler refusal unchanged', async () => {
  // `release` is optional: a gate that charges at `reserve` took nothing to hand back.
  const tool = makeTool({
    name: 'x_post_get',
    policy: 'read:content',
    handler: () => Promise.reject(validationError('Refused locally.')),
  });
  const reg = createRegistry([tool], deps());
  const err = await rejected(reg.call('x_post_get', {}, callCtx()));
  assert.equal(err.kind, 'validation');
});

// --- AUTH-17 / OD-1: the credential-mode check (step 2b) -----------------------------

/** Gates that record every step they see, and an invoker that records every send. */
function recordingGates(seen: string[]): Pick<RegistryDeps, 'budget' | 'rateLimit'> {
  return {
    budget: {
      check: () => {
        seen.push('check');
      },
      reserve: () => {
        seen.push('reserve');
        return { cost_usd: 0.005, session_total_usd: 0.005 };
      },
      release: () => {
        seen.push('release');
      },
    },
    rateLimit: {
      preflight: () => {
        seen.push('preflight');
      },
    },
  };
}

function credentialTools(handlerRuns: string[]): AnyToolDef[] {
  const handler: ToolHandler<unknown> = async (_input, ctx) => {
    handlerRuns.push('handler');
    await ctx.http.send({ method: 'GET', path: '/2/x' });
    return { data: {} };
  };
  return [
    makeTool({
      name: 'x_usage_get',
      policy: 'read:account',
      credential: 'app-only',
      handler,
    }),
    makeTool({
      name: 'x_user_search',
      policy: 'read:user',
      availability: 'user-only',
      handler,
    }),
    makeTool({ name: 'x_post_get', policy: 'read:content', handler }),
  ];
}

test('AUTH-17/OD-1: an app-only-only tool under user context is refused before any gate or request', async () => {
  const seen: string[] = [];
  const sent: XApiRequest[] = [];
  const reg = createRegistry(
    credentialTools(seen),
    deps({ ...recordingGates(seen), credentialMode: 'user' }),
  );

  const err = await rejected(reg.call('x_usage_get', {}, callCtx({ http: recordingHttp(sent) })));
  assert.equal(err.kind, 'auth');
  assert.equal(err.fix, 'operator');
  assert.equal(err.retryable, false);
  assert.match(err.message, /AUTH-17/);
  assert.match(err.message, /X_MCP_AUTH_MODE=app-only/);
  assert.match(err.message, /X_MCP_BEARER_TOKEN/);
  assert.match(err.message, /nothing was sent or charged/);
  assert.deepEqual(seen, [], 'no preflight, no charge, no reserve/release, no handler');
  assert.equal(sent.length, 0, 'no HTTP request');
});

test('AUTH-17/OD-1: a user-only tool under an app-only bearer is refused before any gate or request', async () => {
  const seen: string[] = [];
  const sent: XApiRequest[] = [];
  const reg = createRegistry(
    credentialTools(seen),
    deps({ ...recordingGates(seen), credentialMode: 'app-only' }),
  );

  const err = await rejected(reg.call('x_user_search', {}, callCtx({ http: recordingHttp(sent) })));
  assert.equal(err.kind, 'auth');
  assert.equal(err.fix, 'operator');
  assert.equal(err.retryable, false);
  assert.match(err.message, /X_MCP_AUTH_MODE=oauth2/);
  assert.match(err.message, /authorize/);
  assert.deepEqual(seen, []);
  assert.equal(sent.length, 0);
});

test('AUTH-17/OD-1: a matching credential, or an app+user tool, passes straight through the full gauntlet', async () => {
  for (const [mode, name] of [
    ['app-only', 'x_usage_get'],
    ['user', 'x_user_search'],
    ['app-only', 'x_post_get'],
    ['user', 'x_post_get'],
  ] as const) {
    const seen: string[] = [];
    const sent: XApiRequest[] = [];
    const reg = createRegistry(
      credentialTools(seen),
      deps({ ...recordingGates(seen), credentialMode: mode }),
    );
    await reg.call(name, {}, callCtx({ http: recordingHttp(sent) }));
    assert.deepEqual(seen, ['preflight', 'check', 'handler', 'reserve'], `${mode} ${name}`);
    assert.equal(sent.length, 1);
  }
});

test('AUTH-17/OD-1: policy still decides first, and no credential mode means no local check', async () => {
  // A tool the policy denies reports `policy`, not `auth`: the operator unlocks the cell
  // first, and only then learns the process runs the wrong credential.
  const denied = createRegistry(
    credentialTools([]),
    deps({ policy: fakePolicy({ isAllowed: () => false }), credentialMode: 'user' }),
  );
  const err = await rejected(denied.call('x_usage_get', {}, callCtx()));
  assert.equal(err.kind, 'policy');

  // Without a credential mode the registry does not guess: the call reaches X, and X's own
  // `unsupported-authentication` refusal (mapped in api/errors) stays the fallback.
  const seen: string[] = [];
  const sent: XApiRequest[] = [];
  const unset = createRegistry(credentialTools(seen), deps(recordingGates(seen)));
  await unset.call('x_user_search', {}, callCtx({ http: recordingHttp(sent) }));
  await unset.call('x_usage_get', {}, callCtx({ http: recordingHttp(sent) }));
  assert.equal(sent.length, 2);
});

// --- Q14: the dry-run short-circuit ---------------------------------------------------

/** A previewable write tool: `dry_run` in its schema, a previewer, and a counting handler. */
function previewableTool(runs: { handler: number; preview: number }): AnyToolDef {
  const base = makeTool({
    name: 'x_preview_me',
    policy: 'write:content',
    cost: 'w:post',
    input: z.object({ text: z.string().min(1), dry_run: z.boolean().optional() }).strict(),
    handler: () => {
      runs.handler += 1;
      return Promise.resolve({ data: { sent: true } });
    },
  });
  return {
    ...base,
    preview: (input) => {
      runs.preview += 1;
      const { text } = input as { text: string };
      return {
        requests: [{ method: 'POST', path: '/2/tweets', body: { text }, scopes: ['tweet.write'] }],
        note: 'preview note',
      };
    },
  };
}

/** A budget gate that counts charges and quotes a fixed projection. */
function quotingBudget(
  counts: { checks: number; quotes: number },
  checkError?: XError,
): BudgetGate {
  return {
    check: () => {
      counts.checks += 1;
    },
    reserve: () => ({ cost_usd: 0.015, session_total_usd: 0.515 }),
    quote: () => {
      counts.quotes += 1;
      if (checkError !== undefined) throw checkError;
      return {
        projected: { cost_usd: 0.015, session_total_usd: 0.515, budget_warning: 'near cap' },
        total: 0.5,
      };
    },
  };
}

test('Q14/DRY-1: dry_run returns the previewed request; no handler, no charge, no HTTP', async () => {
  const runs = { handler: 0, preview: 0 };
  const counts = { checks: 0, quotes: 0 };
  const sent: XApiRequest[] = [];
  const reg = createRegistry([previewableTool(runs)], deps({ budget: quotingBudget(counts) }));
  const out = await reg.call(
    'x_preview_me',
    { text: 'hi', dry_run: true },
    callCtx({ http: recordingHttp(sent) }),
  );
  assert.deepEqual(out.data, {
    dry_run: true,
    // Scopes and the signal are transport details — they are not part of the preview.
    requests: [{ method: 'POST', path: '/2/tweets', body: { text: 'hi' } }],
    cost_usd: 0.015,
    session_total_usd: 0.515,
    budget_warning: 'near cap',
    note: 'preview note',
  });
  assert.equal(
    out.summary,
    'Dry run: 1 request previewed, nothing sent or charged; a real call would cost $0.015.',
  );
  // THIS call cost nothing and left the session total where it was.
  assert.deepEqual(out.meta, { cost_usd: 0, session_total_usd: 0.5 });
  assert.deepEqual(runs, { handler: 0, preview: 1 });
  assert.deepEqual(counts, { checks: 0, quotes: 1 });
  assert.equal(sent.length, 0);
});

test('Q14/DRY-1: dry_run false (or absent) runs the real pipeline and never the previewer', async () => {
  for (const input of [{ text: 'hi', dry_run: false }, { text: 'hi' }]) {
    const runs = { handler: 0, preview: 0 };
    const counts = { checks: 0, quotes: 0 };
    const reg = createRegistry([previewableTool(runs)], deps({ budget: quotingBudget(counts) }));
    const out = await reg.call('x_preview_me', input, callCtx());
    assert.deepEqual(out.data, { sent: true });
    assert.deepEqual(runs, { handler: 1, preview: 0 });
    assert.deepEqual(counts, { checks: 1, quotes: 0 });
  }
});

test('Q14/DRY-3: a dry run is refused by every local gate exactly like a real call', async () => {
  const runs = { handler: 0, preview: 0 };
  const counts = { checks: 0, quotes: 0 };
  const tool = previewableTool(runs);
  const call = (reg: ReturnType<typeof createRegistry>, input: object): Promise<XError> =>
    rejected(reg.call('x_preview_me', input, callCtx()));

  // Schema: invalid input fails before any gate.
  const schemaReg = createRegistry([tool], deps({ budget: quotingBudget(counts) }));
  assert.equal((await call(schemaReg, { text: '', dry_run: true })).kind, 'validation');
  // Policy: a denied tool cannot be previewed either.
  const policyReg = createRegistry(
    [tool],
    deps({ policy: fakePolicy({ isAllowed: () => false }), budget: quotingBudget(counts) }),
  );
  assert.equal((await call(policyReg, { text: 'hi', dry_run: true })).kind, 'policy');
  // Rate limit: a known-exhausted window refuses the preview as it would the send.
  const rateReg = createRegistry(
    [tool],
    deps({
      rateLimit: fakeRateLimit(rateLimitError('window spent')),
      budget: quotingBudget(counts),
    }),
  );
  assert.equal((await call(rateReg, { text: 'hi', dry_run: true })).kind, 'rate-limit');
  // Hard budget: the quote throws the same budget error `check` would.
  const budgetReg = createRegistry(
    [tool],
    deps({ budget: quotingBudget(counts, budgetError('over the cap')) }),
  );
  assert.equal((await call(budgetReg, { text: 'hi', dry_run: true })).kind, 'budget');

  assert.deepEqual(runs, { handler: 0, preview: 0 });
  assert.equal(counts.checks, 0);
});

test('Q14/DRY-3: AUTH-17 refuses a dry run under the wrong credential before the quote', async () => {
  const runs = { handler: 0, preview: 0 };
  const counts = { checks: 0, quotes: 0 };
  const tool: AnyToolDef = { ...previewableTool(runs), availability: 'user-only' };
  const reg = createRegistry(
    [tool],
    deps({ credentialMode: 'app-only', budget: quotingBudget(counts) }),
  );
  const err = await rejected(reg.call('x_preview_me', { text: 'hi', dry_run: true }, callCtx()));
  assert.equal(err.kind, 'auth');
  assert.deepEqual(runs, { handler: 0, preview: 0 });
  assert.deepEqual(counts, { checks: 0, quotes: 0 });
});

test('Q14/DRY-4: a budget gate that cannot quote refuses the dry run — never a real charge', async () => {
  const runs = { handler: 0, preview: 0 };
  let checks = 0;
  const gate: BudgetGate = {
    check: () => {
      checks += 1;
    },
    reserve: () => ({ cost_usd: 0, session_total_usd: 0 }),
  };
  const reg = createRegistry([previewableTool(runs)], deps({ budget: gate }));
  const err = await rejected(reg.call('x_preview_me', { text: 'hi', dry_run: true }, callCtx()));
  assert.equal(err.kind, 'api');
  assert.match(err.message, /Dry run for "x_preview_me" is unavailable/);
  assert.equal(checks, 0);
  assert.deepEqual(runs, { handler: 0, preview: 0 });
});

test('Q14: a previewer that throws a non-XError surfaces as a generic api error', async () => {
  const counts = { checks: 0, quotes: 0 };
  const tool: AnyToolDef = {
    ...previewableTool({ handler: 0, preview: 0 }),
    preview: () => {
      throw new Error('secret internals');
    },
  };
  const reg = createRegistry([tool], deps({ budget: quotingBudget(counts) }));
  const err = await rejected(reg.call('x_preview_me', { text: 'hi', dry_run: true }, callCtx()));
  assert.equal(err.kind, 'api');
  assert.doesNotMatch(err.message, /secret internals/);
  assert.equal(counts.checks, 0);
});

test('Q14: the previewer sees the call resolve cache', async () => {
  const cache = createResolveCache();
  cache.set({ id: '42', handle: 'alice' });
  let seen: string | undefined;
  const tool: AnyToolDef = {
    ...previewableTool({ handler: 0, preview: 0 }),
    preview: (_input, ctx) => {
      seen = ctx.resolveCache?.getIdByHandle('alice');
      return { requests: [] };
    },
  };
  const reg = createRegistry([tool], deps({ budget: quotingBudget({ checks: 0, quotes: 0 }) }));
  const out = await reg.call(
    'x_preview_me',
    { text: 'hi', dry_run: true },
    callCtx({ resolveCache: cache }),
  );
  assert.equal(seen, '42');
  assert.match(out.summary ?? '', /^Dry run: 0 requests previewed/);
});

// --- Q16: write audit (docs/07 §22 AUDIT-*) ------------------------------------------

function auditDeps(events: AuditEvent[], over: Partial<RegistryDeps> = {}): RegistryDeps {
  return { ...deps(over), audit: { record: (event) => events.push(event) } };
}

const charging: BudgetGate = {
  check: () => ({ cost_usd: 0.015, session_total_usd: 0.015 }),
  reserve: () => ({ cost_usd: 0.015, session_total_usd: 0.015 }),
};

test('AUDIT-2: an ok write records the settled cost, the input targets and the result ids', async () => {
  const events: AuditEvent[] = [];
  const tool = makeTool({
    name: 'x_like_set',
    policy: 'write:engagement',
    input: z.object({ post: z.string(), action: z.string() }),
    handler: () => Promise.resolve({ data: { post_id: '42', url: 'https://x.com/i/42' } }),
  });
  const reg = createRegistry([tool], auditDeps(events, { budget: charging }));
  await reg.call('x_like_set', { post: '42', action: 'like' }, callCtx());
  assert.deepEqual(events, [
    {
      tool: 'x_like_set',
      cell: 'write:engagement',
      outcome: 'ok',
      cost_usd: 0.015,
      action: 'like',
      target: { post: '42' },
      result: { post_id: '42' },
    },
  ]);
});

test('AUDIT-2: reads and unknown tool names record nothing', async () => {
  const events: AuditEvent[] = [];
  const reg = createRegistry(
    [makeTool({ name: 'x_post_get', policy: 'read:content' })],
    auditDeps(events),
  );
  await reg.call('x_post_get', {}, callCtx());
  await rejected(reg.call('x_nope', {}, callCtx()));
  assert.deepEqual(events, []);
});

test('AUDIT-4: a handler refusal before any send is refused at zero cost; an unexpected throw is `api`', async () => {
  const events: AuditEvent[] = [];
  const tool = makeTool({
    name: 'x_media_upload',
    policy: 'write:content',
    handler: () => Promise.reject(new Error('boom')),
  });
  const reg = createRegistry([tool], auditDeps(events, { budget: charging }));
  await assert.rejects(reg.call('x_media_upload', {}, callCtx()), /failed unexpectedly/);
  assert.deepEqual(events, [
    {
      tool: 'x_media_upload',
      cell: 'write:content',
      outcome: 'refused',
      error: 'api',
      cost_usd: 0,
    },
  ]);
});

test('AUDIT-5: a handler failure after a send is failed and keeps the charge taken at check', async () => {
  const events: AuditEvent[] = [];
  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    handler: async (_input, ctx) => {
      await ctx.http.send({ method: 'POST', path: '/2/tweets' });
      return { data: {} };
    },
  });
  const reg = createRegistry([tool], auditDeps(events, { budget: charging }));
  await assert.rejects(reg.call('x_post_create', {}, callCtx()));
  assert.deepEqual(
    events.map((e) => [e.outcome, e.error, e.cost_usd]),
    [['failed', 'api', 0.015]],
  );
});

test('AUDIT-5: a gate whose check returns nothing reports a failed call at zero cost', async () => {
  const events: AuditEvent[] = [];
  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    handler: async (_input, ctx) => {
      await ctx.http.send({ method: 'POST', path: '/2/tweets' });
      return { data: {} };
    },
  });
  const reg = createRegistry([tool], auditDeps(events));
  await assert.rejects(reg.call('x_post_create', {}, callCtx()));
  assert.equal(events[0]?.outcome, 'failed');
  assert.equal(events[0]?.cost_usd, 0);
});

test('AUDIT-6: a throwing sink changes neither a successful call nor a refusal', async () => {
  const tool = makeTool({ name: 'x_post_create', policy: 'write:content' });
  const reg = createRegistry([tool], {
    ...deps(),
    audit: {
      record: () => {
        throw new Error('disk full');
      },
    },
  });
  const out = await reg.call('x_post_create', {}, callCtx());
  assert.deepEqual(out.data, { ok: true });
  const err = await rejected(reg.call('x_post_create', 'not an object', callCtx()));
  assert.equal(err.kind, 'validation');
});

// --- Q19: write-rate guard (docs/07 §23 WRATE-*) -------------------------------------

/** A real guard over an in-memory counter "file", with a fixed clock. */
function writeGuard(spec: string, lines: WriteCountEntry[] = []): WriteRateGuard {
  let offset = 0;
  const parsed = parseWriteLimits(spec);
  assert.ok('limits' in parsed);
  return createWriteRateGuard({
    store: {
      readNew: () => {
        const entries = lines.slice(offset);
        offset = lines.length;
        return { reset: false, entries };
      },
      append: (entry) => {
        lines.push(entry);
      },
    },
    clock: { now: () => Date.UTC(2026, 10, 29, 12, 30) },
    limits: parsed.limits,
  });
}

const net = (lines: readonly WriteCountEntry[]): number => lines.reduce((a, l) => a + l.n, 0);

test('WRATE-3: a reached cap refuses before the budget and the handler — nothing charged', async () => {
  const lines: WriteCountEntry[] = [];
  const events: AuditEvent[] = [];
  const seen: string[] = [];
  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    handler: () => {
      seen.push('handler');
      return Promise.resolve({ data: { id: '1' } });
    },
  });
  const budget: BudgetGate = {
    check: () => {
      seen.push('check');
    },
    reserve: () => ({ cost_usd: 0.015, session_total_usd: 0.015 }),
  };
  const reg = createRegistry([tool], {
    ...auditDeps(events, { budget }),
    writeRate: writeGuard('total=1/h', lines),
  });
  await reg.call('x_post_create', {}, callCtx());
  assert.deepEqual(seen, ['check', 'handler']);
  const err = await rejected(reg.call('x_post_create', {}, callCtx()));
  assert.equal(err.kind, 'rate-limit');
  assert.equal(err.fix, 'operator');
  assert.equal((err.data as { reset_at: string }).reset_at, '2026-11-29T13:00:00.000Z');
  assert.deepEqual(seen, ['check', 'handler'], 'no budget check and no handler on refusal');
  assert.equal(net(lines), 1);
  assert.deepEqual(
    events.map((e) => [e.outcome, e.error]),
    [
      ['ok', undefined],
      ['refused', 'rate-limit'],
    ],
  );
});

test('WRATE-3: read tools are never counted or refused by the write guard', async () => {
  const lines: WriteCountEntry[] = [];
  const reg = createRegistry([makeTool({ name: 'x_post_get', policy: 'read:content' })], {
    ...deps(),
    writeRate: writeGuard('total=1/h', lines),
  });
  for (let i = 0; i < 3; i += 1) await reg.call('x_post_get', {}, callCtx());
  assert.equal(lines.length, 0);
});

test('WRATE-4: a budget refusal after the slot was taken hands the slot back', async () => {
  const lines: WriteCountEntry[] = [];
  const reg = createRegistry([makeTool({ name: 'x_post_create', policy: 'write:content' })], {
    ...deps({ budget: fakeBudget({ checkError: budgetError('Over the session cap.') }) }),
    writeRate: writeGuard('total=1/h', lines),
  });
  for (let i = 0; i < 2; i += 1) {
    const err = await rejected(reg.call('x_post_create', {}, callCtx()));
    assert.equal(err.kind, 'budget', 'the second call is not refused by the write cap');
  }
  assert.equal(net(lines), 0);
  assert.deepEqual(
    lines.map((l) => l.n),
    [1, -1, 1, -1],
  );
});

test('WRATE-4: a handler refusal before any send hands the slot back; after a send it stays', async () => {
  const lines: WriteCountEntry[] = [];
  const local = makeTool({
    name: 'x_media_upload',
    policy: 'write:content',
    handler: () => Promise.reject(validationError('Path outside the media directory.')),
  });
  const sent = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    handler: async (_input, ctx) => {
      await ctx.http.send({ method: 'POST', path: '/2/tweets' });
      return { data: {} };
    },
  });
  const reg = createRegistry([local, sent], {
    ...deps(),
    writeRate: writeGuard('total=5/h', lines),
  });
  await rejected(reg.call('x_media_upload', {}, callCtx()));
  assert.equal(net(lines), 0);
  await rejected(reg.call('x_post_create', {}, callCtx())); // fakeHttp rejects the send
  assert.equal(net(lines), 1, 'a call that may have reached X stays counted');
});

test('WRATE-10: a multi-write call takes all its units and hands back the ones never sent', async () => {
  const lines: WriteCountEntry[] = [];
  const okHttp: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  const thread = (sends: number, fail: boolean): AnyToolDef => ({
    ...makeTool({
      name: 'x_thread_create',
      policy: 'write:content',
      handler: async (_input, ctx) => {
        for (let i = 0; i < sends; i += 1)
          await ctx.http.send({ method: 'POST', path: '/2/tweets' });
        if (fail) throw validationError('stopped');
        return { data: {} };
      },
    }),
    writeUnits: () => 4,
  });
  const run = async (sends: number, fail: boolean, budget?: BudgetGate): Promise<number[]> => {
    lines.length = 0;
    const reg = createRegistry([thread(sends, fail)], {
      ...deps(budget === undefined ? {} : { budget }),
      writeRate: writeGuard('total=5/h', lines),
    });
    const call = reg.call('x_thread_create', {}, { ...callCtx(), http: okHttp });
    if (fail || budget !== undefined) await rejected(call);
    else await call;
    return lines.map((l) => l.n);
  };
  assert.deepEqual(await run(4, false), [4]);
  assert.deepEqual(await run(2, false), [4, -2], 'stopped, with a partial result');
  assert.deepEqual(await run(3, true), [4, -1], 'thrown after three requests');
  assert.deepEqual(await run(0, true), [4, -4], 'refused before any request');
  const over = fakeBudget({ checkError: budgetError('Over the session cap.') });
  assert.deepEqual(await run(4, false, over), [4, -4]);
});

test('WRATE-6: a dry run reports the covering caps without counting; a reached cap refuses it', async () => {
  const lines: WriteCountEntry[] = [];
  const runs = { handler: 0, preview: 0 };
  const counts = { checks: 0, quotes: 0 };
  const reg = createRegistry([previewableTool(runs)], {
    ...deps({ budget: quotingBudget(counts) }),
    writeRate: writeGuard('total=1/h,write:dm=3/d', lines),
  });
  const out = await reg.call('x_preview_me', { text: 'hi', dry_run: true }, callCtx());
  assert.deepEqual((out.data as { write_limits: unknown }).write_limits, [
    {
      scope: 'total',
      window: 'hour',
      period: '2026-11-29T12',
      limit: 1,
      used: 0,
      remaining: 1,
      resets_at: '2026-11-29T13:00:00.000Z',
    },
  ]);
  assert.equal(lines.length, 0);
  await reg.call('x_preview_me', { text: 'hi' }, callCtx());
  assert.equal(net(lines), 1);
  const err = await rejected(reg.call('x_preview_me', { text: 'hi', dry_run: true }, callCtx()));
  assert.equal(err.kind, 'rate-limit');
  assert.deepEqual(runs, { handler: 1, preview: 1 });
});

test('WRATE-6: without a covering cap the dry-run preview carries no write_limits field', async () => {
  const runs = { handler: 0, preview: 0 };
  const reg = createRegistry([previewableTool(runs)], {
    ...deps({ budget: quotingBudget({ checks: 0, quotes: 0 }) }),
    writeRate: writeGuard('write:dm=3/d'),
  });
  const out = await reg.call('x_preview_me', { text: 'hi', dry_run: true }, callCtx());
  assert.equal(Object.hasOwn(out.data as object, 'write_limits'), false);
});

// --- Q18: human confirmation of writes (docs/07 §24 CONFIRM-*) --------------------------

/** A channel that answers with a fixed outcome (or throws) and records every question. */
function askingChannel(
  asked: string[],
  answer: ConfirmAnswer | Error | (() => Promise<ConfirmAnswer>),
): ConfirmChannel {
  return {
    ask: (message) => {
      asked.push(message);
      if (answer instanceof Error) return Promise.reject(answer);
      if (typeof answer === 'function') return answer();
      return Promise.resolve(answer);
    },
  };
}

function confirmDeps(
  seen: string[],
  over: {
    cells?: PolicyClass[];
    afterRead?: true;
    fallback?: ConfirmFallback;
    warnings?: string[];
  } = {},
): RegistryDeps {
  const budget: BudgetGate = {
    check: () => {
      seen.push('check');
    },
    reserve: () => ({ cost_usd: 0.015, session_total_usd: 0.015 }),
    quote: () => ({ projected: { cost_usd: 0.015, session_total_usd: 0.515 }, total: 0.5 }),
  };
  return {
    ...deps({ budget }),
    confirm: createConfirmGate(
      {
        cells: over.cells ?? ['write:content', 'write:dm'],
        ...(over.afterRead !== undefined ? { afterRead: over.afterRead } : {}),
        fallback: over.fallback ?? 'refuse',
      },
      (message) => over.warnings?.push(message),
    ),
  };
}

function confirmTool(seen: string[], policy: PolicyClass = 'write:content'): AnyToolDef {
  return makeTool({
    name: 'x_post_create',
    policy,
    cost: 'w:post',
    input: z.object({ text: z.string(), dry_run: z.boolean().optional() }).strict(),
    handler: () => {
      seen.push('handler');
      return Promise.resolve({ data: { id: '1' } });
    },
  });
}

test('CONFIRM-2: an accepted question lets the call charge and run; the question names tool, cell and cost', async () => {
  const seen: string[] = [];
  const asked: string[] = [];
  const reg = createRegistry([confirmTool(seen)], confirmDeps(seen));
  const out = await reg.call(
    'x_post_create',
    { text: 'hello' },
    callCtx({ confirm: askingChannel(asked, 'accept') }),
  );
  assert.deepEqual(out.data, { id: '1' });
  assert.deepEqual(seen, ['check', 'handler']);
  assert.equal(asked.length, 1);
  assert.match(
    asked[0] ?? '',
    /^Confirm a write to X \(Twitter\): x_post_create \(write:content\)\./,
  );
  assert.match(asked[0] ?? '', /Cost: \$0\.015; session total after it: \$0\.515\./);
  assert.match(asked[0] ?? '', /^text: "hello"$/m);
});

for (const [answer, refusal] of [
  ['decline', 'declined'],
  ['cancel', 'cancelled'],
  ['timeout', 'timeout'],
] as const) {
  test(`CONFIRM-3: a "${answer}" answer refuses with confirmation "${refusal}" — nothing charged or sent`, async () => {
    const seen: string[] = [];
    const lines: WriteCountEntry[] = [];
    const events: AuditEvent[] = [];
    const reg = createRegistry([confirmTool(seen)], {
      ...confirmDeps(seen),
      writeRate: writeGuard('total=5/h', lines),
      audit: { record: (event) => events.push(event) },
    });
    const err = await rejected(
      reg.call('x_post_create', { text: 'x' }, callCtx({ confirm: askingChannel([], answer) })),
    );
    assert.equal(err.kind, 'policy');
    assert.equal(err.fix, 'agent');
    assert.deepEqual(err.data, { cell: 'write:content', confirmation: refusal });
    assert.match(err.message, /Nothing was sent or charged/);
    assert.deepEqual(seen, [], 'no budget check, no handler');
    assert.equal(net(lines), 0, 'the write-rate slot is handed back');
    assert.deepEqual(
      events.map((e) => [e.outcome, e.error, e.cost_usd]),
      [['refused', 'policy', 0]],
    );
  });
}

test('MODERN-5: a stale answer refuses the write, agent-fixed, uncharged', async () => {
  const seen: string[] = [];
  const reg = createRegistry([confirmTool(seen)], confirmDeps(seen));
  const err = await rejected(
    reg.call('x_post_create', { text: 'x' }, callCtx({ confirm: askingChannel([], 'stale') })),
  );
  assert.equal(err.fix, 'agent');
  assert.deepEqual(err.data, { cell: 'write:content', confirmation: 'stale' });
  assert.deepEqual(seen, []);
});

test('MODERN-7: a question that ends the call passes through untouched — no charge, no slot, no audit line', async () => {
  const seen: string[] = [];
  const lines: WriteCountEntry[] = [];
  const events: AuditEvent[] = [];
  const reg = createRegistry([confirmTool(seen)], {
    ...confirmDeps(seen),
    writeRate: writeGuard('total=5/h', lines),
    audit: { record: (event) => events.push(event) },
  });
  const needed = new InputNeeded({ kind: 'confirm', id: 'q', message: 'Really?' });
  await assert.rejects(
    reg.call('x_post_create', { text: 'x' }, callCtx({ confirm: askingChannel([], needed) })),
    (err: unknown) => err === needed,
  );
  assert.deepEqual(seen, []);
  assert.equal(net(lines), 0);
  assert.equal(events.length, 0);
});

test('CONFIRM-3: a failing elicitation request refuses as "failed", operator-fixed, uncharged', async () => {
  const seen: string[] = [];
  const reg = createRegistry([confirmTool(seen)], confirmDeps(seen));
  const err = await rejected(
    reg.call(
      'x_post_create',
      { text: 'x' },
      callCtx({ confirm: askingChannel([], new Error('client exploded')) }),
    ),
  );
  assert.equal(err.kind, 'policy');
  assert.equal(err.fix, 'operator');
  assert.equal((err.data as { confirmation: string }).confirmation, 'failed');
  assert.doesNotMatch(err.message, /exploded/, 'client error text is not echoed');
  assert.deepEqual(seen, []);
});

test('CONFIRM-4: a call cancelled while the question is open ends as a network abort, uncharged', async () => {
  const seen: string[] = [];
  const controller = new AbortController();
  const reg = createRegistry([confirmTool(seen)], confirmDeps(seen));
  // An accept that arrives after the cancel does not resurrect the call.
  const late = askingChannel([], () => {
    controller.abort();
    return Promise.resolve('accept');
  });
  const err = await rejected(
    reg.call('x_post_create', { text: 'x' }, callCtx({ confirm: late, signal: controller.signal })),
  );
  assert.equal(err.kind, 'network');
  assert.equal(err.retryable, false);
  assert.equal((err.data as { confirmation: string }).confirmation, 'cancelled');
  assert.match(err.message, /Nothing was sent or charged/);
  assert.deepEqual(seen, []);

  const controller2 = new AbortController();
  const rejecting = askingChannel([], () => {
    controller2.abort();
    return Promise.reject(new Error('aborted'));
  });
  const err2 = await rejected(
    reg.call(
      'x_post_create',
      { text: 'x' },
      callCtx({ confirm: rejecting, signal: controller2.signal }),
    ),
  );
  assert.equal(err2.kind, 'network');
  assert.deepEqual(seen, []);
});

test('CONFIRM-5: without a channel the default fallback refuses as "unavailable", uncharged', async () => {
  const seen: string[] = [];
  const reg = createRegistry([confirmTool(seen)], confirmDeps(seen));
  const err = await rejected(reg.call('x_post_create', { text: 'x' }, callCtx()));
  assert.equal(err.kind, 'policy');
  assert.equal(err.fix, 'operator');
  assert.equal((err.data as { confirmation: string }).confirmation, 'unavailable');
  assert.match(err.message, /X_MCP_CONFIRM_FALLBACK=proceed/);
  assert.deepEqual(seen, []);
});

test('CONFIRM-5: the "proceed" fallback runs unconfirmed and warns once per process', async () => {
  const seen: string[] = [];
  const warnings: string[] = [];
  const reg = createRegistry(
    [confirmTool(seen)],
    confirmDeps(seen, { fallback: 'proceed', warnings }),
  );
  await reg.call('x_post_create', { text: 'a' }, callCtx());
  await reg.call('x_post_create', { text: 'b' }, callCtx());
  assert.deepEqual(seen, ['check', 'handler', 'check', 'handler']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /WITHOUT confirmation/);
});

test('CONFIRM-6: a dry run never asks; an uncovered cell and a read never ask', async () => {
  const seen: string[] = [];
  const asked: string[] = [];
  const runs = { handler: 0, preview: 0 };
  const read = makeTool({ name: 'x_post_get', policy: 'read:content' });
  const engage = makeTool({ name: 'x_like_set', policy: 'write:engagement' });
  const reg = createRegistry([previewableTool(runs), read, engage], {
    ...confirmDeps(seen),
    budget: quotingBudget({ checks: 0, quotes: 0 }),
  });
  const ctx = callCtx({ confirm: askingChannel(asked, 'decline') });
  const out = await reg.call('x_preview_me', { text: 'hi', dry_run: true }, ctx);
  assert.equal((out.data as { dry_run: boolean }).dry_run, true);
  await reg.call('x_post_get', {}, ctx);
  await reg.call('x_like_set', {}, ctx);
  assert.deepEqual(asked, []);
  // The same covered tool without dry_run is asked (and declined).
  const err = await rejected(reg.call('x_preview_me', { text: 'hi' }, ctx));
  assert.equal((err.data as { confirmation: string }).confirmation, 'declined');
  assert.equal(asked.length, 1);
  assert.equal(runs.handler, 0);
});

test('CONFIRM-7: every earlier local refusal comes first — nobody is asked for a call that would be refused', async () => {
  const asked: string[] = [];
  const ctx = callCtx({ confirm: askingChannel(asked, 'accept') });
  const seen: string[] = [];
  // Schema.
  const reg = createRegistry([confirmTool(seen)], confirmDeps(seen));
  assert.equal((await rejected(reg.call('x_post_create', { text: 1 }, ctx))).kind, 'validation');
  // Policy.
  const denied = createRegistry([confirmTool(seen)], {
    ...confirmDeps(seen),
    policy: fakePolicy({ isAllowed: () => false }),
  });
  assert.equal((await rejected(denied.call('x_post_create', { text: 'x' }, ctx))).kind, 'policy');
  // Rate-limit window.
  const limited = createRegistry([confirmTool(seen)], {
    ...confirmDeps(seen),
    rateLimit: fakeRateLimit(rateLimitError('Window exhausted.')),
  });
  assert.equal(
    (await rejected(limited.call('x_post_create', { text: 'x' }, ctx))).kind,
    'rate-limit',
  );
  // Write-rate cap.
  const capped = createRegistry([confirmTool(seen)], {
    ...confirmDeps(seen),
    writeRate: writeGuard('total=1/h', [
      { at: Date.UTC(2026, 10, 29, 12, 10), cell: 'write:content', n: 1 },
    ]),
  });
  assert.equal(
    (await rejected(capped.call('x_post_create', { text: 'x' }, ctx))).kind,
    'rate-limit',
  );
  // Hard budget cap: the quote refuses before the question.
  const counts = { checks: 0, quotes: 0 };
  const broke = createRegistry([confirmTool(seen)], {
    ...confirmDeps(seen),
    budget: quotingBudget(counts, budgetError('Over the session cap.')),
  });
  assert.equal((await rejected(broke.call('x_post_create', { text: 'x' }, ctx))).kind, 'budget');
  assert.deepEqual(asked, [], 'no refused call ever reached the question');
  assert.equal(counts.checks, 0);
});

// --- Q71: confirmation after a read (docs/07 §24 CONFIRM-11/12) ---------------------------

/** A read of one policy cell that sends `sends` requests and then succeeds or throws. */
function readTool(over: { policy?: PolicyClass; sends?: number; fails?: true } = {}): AnyToolDef {
  return makeTool({
    name: 'x_read_it',
    policy: over.policy ?? 'read:content',
    input: z.object({ id: z.string() }).strict(),
    handler: async (_input, ctx) => {
      for (let i = 0; i < (over.sends ?? 1); i += 1) {
        await ctx.http.send({ method: 'GET', path: '/2/tweets' });
      }
      if (over.fails === true) throw validationError('X said no.');
      return { data: { text: 'from X' } };
    },
  });
}

/** An `after-read` registry with one read and one write; `asked` collects the questions. */
function afterReadSetup(
  read: AnyToolDef = readTool(),
  over: Partial<RegistryDeps> = {},
  config: Parameters<typeof confirmDeps>[1] = {},
) {
  const seen: string[] = [];
  const asked: string[] = [];
  const http: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  const ctx = callCtx({ http, confirm: askingChannel(asked, 'accept') });
  const reg = createRegistry([read, confirmTool(seen)], {
    ...confirmDeps(seen, { cells: [], afterRead: true, ...config }),
    ...over,
  });
  return {
    seen,
    asked,
    read: (args: object = { id: '1' }) => reg.call('x_read_it', args, ctx),
    write: (args: object = { text: 'hi' }) => reg.call('x_post_create', args, ctx),
  };
}

test('CONFIRM-11: a write before any read runs unasked; after one read every write asks, for good', async () => {
  const s = afterReadSetup();
  await s.write();
  await s.write();
  assert.deepEqual(s.asked, [], 'a write and its own result do not mark the process');
  await s.read();
  assert.deepEqual(s.asked, [], 'a read is never asked about');
  await s.write();
  await s.write();
  assert.equal(s.asked.length, 2, 'an accepted question does not clear the mark');
  assert.match(s.asked[0] ?? '', /^Confirm a write to X \(Twitter\): x_post_create/);
});

for (const policy of POLICY_CELLS.filter((cell) => cell.startsWith('read:'))) {
  test(`CONFIRM-11: a ${policy} call that reached X marks the process`, async () => {
    const s = afterReadSetup(readTool({ policy }));
    await s.read();
    await s.write();
    assert.equal(s.asked.length, 1);
  });
}

test('CONFIRM-12: a failed read, one answered locally and one refused locally do not mark', async () => {
  const failed = afterReadSetup(readTool({ fails: true }));
  await rejected(failed.read());
  await failed.write();
  assert.deepEqual(failed.asked, []);

  const local = afterReadSetup(readTool({ sends: 0 }));
  await local.read();
  await local.write();
  assert.deepEqual(local.asked, []);

  const invalid = afterReadSetup();
  assert.equal((await rejected(invalid.read({ id: 1 }))).kind, 'validation');
  await invalid.write();
  assert.deepEqual(invalid.asked, []);

  const denied = afterReadSetup(readTool(), {
    policy: fakePolicy({ isAllowed: (tool) => tool.policy !== 'read:content' }),
  });
  assert.equal((await rejected(denied.read())).kind, 'policy');
  await denied.write();
  assert.deepEqual(denied.asked, []);
});

test('CONFIRM-11: after a read a locally refused write asks nothing and charges nothing', async () => {
  const guard: WriteGuard = {
    id: 'test-guard',
    applies: () => true,
    check: () => policyError('Refused by the test guard.', {}),
  };
  const cases: [XError['kind'], Partial<RegistryDeps>, object?][] = [
    ['validation', {}, { text: 1 }],
    ['policy', { policy: fakePolicy({ isAllowed: (tool) => tool.policy === 'read:content' }) }],
    ['policy', { guards: [guard] }],
    [
      'rate-limit',
      {
        writeRate: writeGuard('total=1/h', [
          { at: Date.UTC(2026, 10, 29, 12, 10), cell: 'write:content', n: 1 },
        ]),
      },
    ],
    ['budget', { budget: quotingBudget({ checks: 0, quotes: 0 }, budgetError('Over the cap.')) }],
  ];
  for (const [kind, over, args] of cases) {
    const s = afterReadSetup(readTool(), over);
    await s.read();
    s.seen.length = 0;
    assert.equal((await rejected(s.write(args))).kind, kind);
    assert.deepEqual([s.asked, s.seen], [[], []], `${kind}: no question, no charge, no handler`);
  }
});

test('CONFIRM-11/12: a dry run asks nothing after a read and is not a read itself', async () => {
  const runs = { handler: 0, preview: 0 };
  const asked: string[] = [];
  const http: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  const reg = createRegistry([readTool(), previewableTool(runs)], {
    ...confirmDeps([], { cells: [], afterRead: true }),
    budget: quotingBudget({ checks: 0, quotes: 0 }),
  });
  const ctx = callCtx({ http, confirm: askingChannel(asked, 'decline') });
  await reg.call('x_preview_me', { text: 'hi', dry_run: true }, ctx);
  await reg.call('x_preview_me', { text: 'hi' }, ctx);
  assert.deepEqual([asked.length, runs.handler], [0, 1], 'the dry run did not mark');
  await reg.call('x_read_it', { id: '1' }, ctx);
  await reg.call('x_preview_me', { text: 'hi', dry_run: true }, ctx);
  assert.equal(asked.length, 0);
  await rejected(reg.call('x_preview_me', { text: 'hi' }, ctx));
  assert.deepEqual([asked.length, runs.handler], [1, 1]);
});

test('CONFIRM-11: a client that cannot ask has its writes refused after a read, uncharged', async () => {
  const seen: string[] = [];
  const http: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  const reg = createRegistry(
    [readTool(), confirmTool(seen)],
    confirmDeps(seen, { cells: [], afterRead: true }),
  );
  await reg.call('x_post_create', { text: 'a' }, callCtx({ http }));
  await reg.call('x_read_it', { id: '1' }, callCtx({ http }));
  seen.length = 0;
  const err = await rejected(reg.call('x_post_create', { text: 'b' }, callCtx({ http })));
  assert.equal((err.data as { confirmation: string }).confirmation, 'unavailable');
  assert.deepEqual(seen, []);
});

test('CONFIRM-11: a refusal under "after-read" gives the model no recipe', async () => {
  const http: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  const channels: [string, Partial<CallContext>][] = [
    ['declined', { confirm: askingChannel([], 'decline') }],
    ['failed', { confirm: { ask: () => Promise.reject(new Error('client error')) } }],
    ['unavailable', {}],
  ];
  for (const [confirmation, over] of channels) {
    const reg = createRegistry(
      [readTool(), confirmTool([])],
      confirmDeps([], { cells: [], afterRead: true }),
    );
    const ctx = callCtx({ http, ...over });
    await reg.call('x_read_it', { id: '1' }, ctx);
    const err = await rejected(reg.call('x_post_create', { text: 'x' }, ctx));
    assert.equal((err.data as { confirmation: string }).confirmation, confirmation);
    assert.doesNotMatch(err.message, /X_MCP|after-read|proceed/);
  }
});

test('CONFIRM-11: named cells without "after-read" are unaffected by a read', async () => {
  const seen: string[] = [];
  const asked: string[] = [];
  const http: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  const reg = createRegistry(
    [readTool(), confirmTool(seen)],
    confirmDeps(seen, { cells: ['write:dm'] }),
  );
  const ctx = callCtx({ http, confirm: askingChannel(asked, 'accept') });
  await reg.call('x_read_it', { id: '1' }, ctx);
  await reg.call('x_post_create', { text: 'x' }, ctx);
  assert.deepEqual(asked, []);
});

// --- Coverage-audit gaps (2026-12-22): DRY-5, AUDIT-4, WRATE-3, CONFIRM-7 -----------------

test('DRY-5: a previewer that throws is never retried as a real call — the handler runs 0 times', async () => {
  for (const failure of [new Error('previewer bug'), validationError('Bad preview input.')]) {
    const runs = { handler: 0, preview: 0 };
    const counts = { checks: 0, quotes: 0 };
    const sent: XApiRequest[] = [];
    const tool: AnyToolDef = {
      ...previewableTool(runs),
      preview: () => {
        runs.preview += 1;
        throw failure;
      },
    };
    const reg = createRegistry([tool], deps({ budget: quotingBudget(counts) }));
    const err = await rejected(
      reg.call(
        'x_preview_me',
        { text: 'hi', dry_run: true },
        callCtx({ http: recordingHttp(sent) }),
      ),
    );
    assert.equal(err.kind, failure instanceof XError ? 'validation' : 'api');
    assert.deepEqual(runs, { handler: 0, preview: 1 });
    assert.equal(counts.checks, 0, 'never charged');
    assert.equal(sent.length, 0, 'never sent');
  }
});

test('AUDIT-4: a typed XError a handler throws before sending is audited refused with its own class', async () => {
  const events: AuditEvent[] = [];
  const tool = makeTool({
    name: 'x_media_upload',
    policy: 'write:content',
    handler: () => Promise.reject(validationError('Path outside the media directory.')),
  });
  const reg = createRegistry([tool], auditDeps(events, { budget: charging }));
  assert.equal((await rejected(reg.call('x_media_upload', {}, callCtx()))).kind, 'validation');
  assert.deepEqual(
    events.map((e) => [e.outcome, e.error, e.cost_usd]),
    [['refused', 'validation', 0]],
  );
});

test('AUDIT-4: an ok call whose settled price differs from the check-time price records the settled cost', async () => {
  const events: AuditEvent[] = [];
  const budget = createSessionBudget();
  const tool = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    cost: 'w:post',
    // Three billable resources: check holds one unit ($0.015), the settle moves it to three.
    handler: () => Promise.resolve({ data: { id: '1' }, units: 3 }),
  });
  const reg = createRegistry([tool], auditDeps(events, { budget: createBudgetGate(budget) }));
  const out = await reg.call('x_post_create', {}, callCtx());
  assert.equal(out.meta.cost_usd, 0.045);
  assert.equal(budget.total(), 0.045);
  assert.deepEqual(
    events.map((e) => [e.outcome, e.cost_usd]),
    [['ok', 0.045]],
  );
});

test('WRATE-3: a policy, AUTH-17 or rate-limit preflight refusal comes first — the counter stays at 0', async () => {
  const lines: WriteCountEntry[] = [];
  const seen: string[] = [];
  const write = makeTool({
    name: 'x_post_create',
    policy: 'write:content',
    availability: 'user-only',
    handler: () => {
      seen.push('handler');
      return Promise.resolve({ data: {} });
    },
  });
  const guard = writeGuard('total=5/h', lines);
  const refusals: readonly [string, RegistryDeps][] = [
    ['policy', { ...deps({ policy: fakePolicy({ isAllowed: () => false }) }), writeRate: guard }],
    ['auth', { ...deps({ credentialMode: 'app-only' }), writeRate: guard }],
    [
      'rate-limit',
      {
        ...deps({ rateLimit: fakeRateLimit(rateLimitError('Window exhausted.')) }),
        writeRate: guard,
      },
    ],
  ];
  for (const [kind, registryDeps] of refusals) {
    const reg = createRegistry([write], registryDeps);
    assert.equal((await rejected(reg.call('x_post_create', {}, callCtx()))).kind, kind);
  }
  assert.deepEqual(lines, [], 'nothing counted, nothing released');
  assert.deepEqual(seen, []);
});

test('CONFIRM-7: an AUTH-17 credential refusal comes before the question — nobody is asked', async () => {
  const seen: string[] = [];
  const asked: string[] = [];
  const tool: AnyToolDef = { ...confirmTool(seen), availability: 'user-only' };
  const reg = createRegistry([tool], { ...confirmDeps(seen), credentialMode: 'app-only' });
  const err = await rejected(
    reg.call('x_post_create', { text: 'x' }, callCtx({ confirm: askingChannel(asked, 'accept') })),
  );
  assert.equal(err.kind, 'auth');
  assert.deepEqual(asked, []);
  assert.deepEqual(seen, [], 'no budget check, no handler');
});

// --- RATE-8 (Q70): meta.rate_limit -------------------------------------------------------

const COST_META = { cost_usd: 0.005, session_total_usd: 0.005 };
const FIFTEEN = { remaining: 7, reset_at: '2026-12-26T12:15:00.000Z', seconds_until_reset: 900 };
const DAY = { remaining: 3, reset_at: '2026-12-27T12:00:00.000Z', seconds_until_reset: 86_400 };

/** Call a tool that sends `sends` requests, over a gate that tracks `windows`. */
async function metaOf(windows: RateLimitGate['windows'], sends = 1): Promise<unknown> {
  const tool = makeTool({
    name: 'x_reads',
    policy: 'read:content',
    handler: async (_input, ctx) => {
      for (let i = 0; i < sends; i += 1) await ctx.http.send({ method: 'GET', path: '/2/tweets' });
      return { data: {} };
    },
  });
  const gate: RateLimitGate = {
    preflight: () => {},
    ...(windows !== undefined ? { windows } : {}),
  };
  const http: EndpointInvoker = { send: () => Promise.resolve({} as never) };
  return (
    await createRegistry([tool], deps({ rateLimit: gate })).call('x_reads', {}, callCtx({ http }))
  ).meta;
}

test('RATE-8: a call that reached X carries remaining and reset_at of its bucket, nothing more', async () => {
  assert.deepEqual(await metaOf(() => [FIFTEEN]), {
    ...COST_META,
    rate_limit: { remaining: 7, reset_at: FIFTEEN.reset_at },
  });
});

test('RATE-8: of two windows the tighter one is reported; a tie goes to the later reset', async () => {
  const reset = async (...w: (typeof DAY)[]): Promise<unknown> =>
    ((await metaOf(() => w)) as { rate_limit: { reset_at: string } }).rate_limit.reset_at;
  assert.equal(await reset(FIFTEEN, DAY), DAY.reset_at);
  assert.equal(await reset(FIFTEEN, { ...DAY, remaining: 8 }), FIFTEEN.reset_at);
  assert.equal(await reset(FIFTEEN, { ...DAY, remaining: 7 }), DAY.reset_at);
  assert.equal(await reset({ ...DAY, remaining: 7 }, FIFTEEN), DAY.reset_at);
  // A window that has already reset says nothing about now.
  assert.equal(await reset(FIFTEEN, { ...DAY, seconds_until_reset: 0 }), FIFTEEN.reset_at);
});

test('RATE-8: nothing known, nothing sent or an unreadable table leaves meta as it was', async () => {
  const same = JSON.stringify(COST_META);
  assert.equal(JSON.stringify(await metaOf(undefined)), same);
  assert.equal(JSON.stringify(await metaOf(() => [])), same);
  assert.equal(JSON.stringify(await metaOf(() => [{ ...DAY, seconds_until_reset: 0 }])), same);
  assert.equal(JSON.stringify(await metaOf(() => [FIFTEEN], 0)), same);
  const broken = (): never => {
    throw new RangeError('Invalid time value');
  };
  assert.equal(JSON.stringify(await metaOf(broken)), same);
});
