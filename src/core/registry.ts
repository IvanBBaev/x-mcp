// core/registry.ts — the registry-as-data + the single request-pipeline choke point.
// Owned by T-113 (WP-1.3). References: docs/02 §5 (tool surface) & §6 (the pipeline);
// docs/04 §3.3 (denied-tool resolution, SEC-F10); docs/07 POL-1/POL-5/POL-7, MCP-4.
//
// TWO responsibilities behind ONE choke point (ARCH-F2 — enforcement lives here, never
// per-tool):
//
//   1. Registry-as-data. Tools are collected as `AnyToolDef` values, looked up by name,
//      and projected into an MCP-registration view whose annotations are DERIVED from the
//      policy class (MCP-4) and whose denied entries stay visible + annotated (POL-7).
//
//   2. The pipeline wrapper. Every `tools/call` runs the exact ordered gauntlet
//      (docs/02 §6): zod-validate input -> policy check -> credential-mode check (AUTH-17)
//      -> local write checks (Q64) -> rate-limit preflight -> write-rate guard (Q19) ->
//      in-session sign-in (Q23) -> human confirmation (Q18) -> budget check -> invoke
//      handler -> reserve credit -> attach ResultMeta. Nothing reaches a handler except
//      through this function.
//
// CANCELLATION (MCP-7, T-311): because the pipeline is the only path to a handler, it is also
// the only place cancellation has to be wired. `buildToolContext` BINDS the call's
// AbortSignal to the EndpointInvoker it hands the handler, so every request that handler
// makes — including each segment of a multi-request conversation — is torn down on abort
// without a single endpoint wrapper or tool opting in. A cancelled call always leaves as a
// typed `network` XError, never an unhandled rejection and never a fabricated success.
//
// DECOUPLING: policy (T-111), budget (T-112) and rate-limit (T-115) are built in parallel,
// so this module does NOT import them. It depends on three small COLLABORATOR interfaces
// (PolicyGate / BudgetGate / RateLimitGate) injected at construction; production wires the
// real modules, tests wire fakes. `core` stays pure — all non-determinism/side-effects flow
// through `Ports`, the injected gates, and the `EndpointInvoker` from `ToolContext`.

import type { AuditEvent, AuditOutcome, AuditSink } from './audit.js';
import { auditAction, auditErrorClass, isAuditedCell, resultIds, targetIds } from './audit.js';
import type { ConfirmChannel, ConfirmGate } from './confirm.js';
import {
  CONFIRM_REFUSALS,
  confirmAbortedError,
  confirmMessage,
  confirmRefusalError,
} from './confirm.js';
import type { WriteGuard } from './guards/guard.js';
import { refuseWrite } from './guards/guard.js';
import { InputNeeded } from './inputneeded.js';
import { packageNotEnabledError } from './packages.js';
import type { SignInChannel, SignInGate } from './signin.js';
import type { Ports } from './ports.js';
import type { WriteLimitReport, WriteRateGuard } from './writerate.js';
import { POLICY_CELLS } from './tooldef.js';
import type { ResolveCache } from './resolve.js';
import type {
  AnyToolDef,
  CostEstimate,
  EndpointInvoker,
  Operation,
  ResultMeta,
  ToolAnnotations,
  ToolContext,
  ToolOutput,
  ToolPreview,
  XApiRequest,
} from './tooldef.js';
import {
  apiError,
  authError,
  hadUnansweredAttempt,
  networkError,
  validationError,
  XError,
} from './errors.js';

// --- Injected collaborators (built by sibling tasks; wired by the integrator) --------

/**
 * Policy decision surface (real impl: core/policy, T-111). The registry never re-implements
 * two-axis resolution — it asks the gate. `denyError` OWNS the POL-7 / SEC-F10 message rule:
 * for a sensitive cell (`*:dm`, `destructive:*`, `*:social-graph`) it names the blocked cell
 * WITHOUT the env var/value that would unlock it; low-sensitivity cells (e.g.
 * `write:engagement`) MAY include the unlock hint. Keeping message construction inside the
 * gate is what stops a prompt injection from turning a denial into an escalation recipe.
 */
export interface PolicyGate {
  /** Active preset name (e.g. `read-only`) — appended to denied-tool descriptions (POL-7). */
  readonly preset: string;
  /** `X_MCP_HIDE_DENIED` — drop denied tools from the MCP listing entirely (POL-7). */
  readonly hideDenied: boolean;
  /** Is this tool's policy cell permitted under the resolved matrix? Pure, never throws. */
  isAllowed(tool: AnyToolDef): boolean;
  /** The typed `policy` XError for a denied tool — owns the POL-7 wording (no unlock leak). */
  denyError(tool: AnyToolDef): XError;
}

/** A per-call budget reservation (real impl: core/budget, T-112). Shapes ResultMeta (COST-3). */
export interface BudgetReservation {
  readonly cost_usd: number;
  readonly session_total_usd: number;
  readonly budget_warning?: string;
}

/**
 * Session credit budget (real impl: core/budget, T-112). `check` is the pre-flight gate
 * (pipeline step 4): in `hard` mode it throws the typed `budget` XError when reserving
 * `estimate` would cross the cap; in `warn` mode it never throws. `reserve` is the
 * post-response accounting (step 6, COST-5 / CONC-2) that yields the per-call + session
 * cost, given the number of billable resources the response actually carried.
 *
 * The seam does not say WHICH of the two steps moves the counter, and the shipped gate
 * chooses `check` (INT-2, `mcp/gates`) so that a call which reaches the API and then fails
 * stays charged; `reserve` then settles that reservation to `units`. An implementation that
 * charges at `reserve` instead is still a valid gate — the registry only requires that one
 * tool call produce exactly one charge.
 */
export interface BudgetGate {
  /**
   * `tool` is the called tool's name, for per-tool attribution; it never changes the price.
   * A gate that charges here may return the reservation it took: the write audit (Q16)
   * reports it as the charge of a call that fails after sending. Returning nothing is valid.
   */
  check(estimate: CostEstimate, tool?: string): BudgetReservation | void;
  reserve(estimate: CostEstimate, units?: number): BudgetReservation;
  /**
   * Hand back the reservation `check` took for a call whose handler failed BEFORE it sent a
   * single request through its invoker — a local refusal the platform never saw (a media
   * path outside the media directory, a symlink, an oversized file, a cancellation before
   * the first request). The registry calls it instead of step 6, never in addition to it.
   * Optional: a gate that charges at `reserve` took nothing at `check`, so it has nothing
   * to hand back.
   */
  release?(estimate: CostEstimate): void;
  /**
   * The dry-run price check (Q14): what `check` would charge, WITHOUT charging. It throws the
   * same typed `budget` XError `check` would throw in hard mode, and otherwise returns the
   * projected reservation plus the current session total. It must never move the ledger.
   * Optional so a fake gate need not implement it; the registry refuses a dry run on a gate
   * that lacks it rather than fall through to a real charge.
   */
  quote?(estimate: CostEstimate): BudgetQuote;
}

/** A dry-run price check: the reservation a real call would take, and today's total. */
export interface BudgetQuote {
  readonly projected: BudgetReservation;
  /** The session total right now — unchanged by the quote. */
  readonly total: number;
}

/**
 * Rate-limit preflight (real impl: api/ratelimit, T-115). Pipeline step 3 — ahead of the
 * budget, so a local refusal is never charged: throws the typed
 * `rate-limit` XError when the tracked window for this tool's endpoint class is known to be
 * exhausted (RATE-2); a no-op otherwise. Header-driven table updates happen inside the
 * EndpointInvoker, out of the registry's sight.
 */
export interface RateLimitGate {
  preflight(tool: AnyToolDef): void;
  /**
   * The windows tracked for this tool's bucket right now (Q70, RATE-8), empty when none is.
   * The pipeline reads them once a call has reached X, for `meta.rate_limit`. Optional: a gate
   * without it leaves `meta` as it was.
   */
  windows?(tool: AnyToolDef): readonly RateLimitWindow[];
}

/** One tracked window, as the rate-limit table reports it (api/ratelimit, structurally). */
export interface RateLimitWindow {
  readonly remaining: number;
  /** Reset instant, ISO-8601. */
  readonly reset_at: string;
  readonly seconds_until_reset: number;
}

/**
 * The credential type this process signs with: `app-only` for a bearer-only process, `user`
 * for user-context OAuth (`oauth2`). The server runs ONE credential per process.
 */
export type CredentialMode = 'app-only' | 'user';

/** The three process-scoped gates the pipeline enforces through, plus the credential mode. */
export interface RegistryDeps {
  readonly policy: PolicyGate;
  readonly budget: BudgetGate;
  readonly rateLimit: RateLimitGate;
  /**
   * The process credential mode (AUTH-17, OD-1). When it is set, a tool whose endpoint cannot
   * accept this credential is refused at step 2b. That covers a `user-only` tool under an
   * app-only bearer, and a `credential: 'app-only'` tool under user-context OAuth. The refusal
   * happens before the rate-limit preflight and the budget charge, so nothing is sent or
   * charged. When it is unset, no local check runs, and X's own `unsupported-authentication`
   * refusal (mapped by api/errors) is the only signal.
   */
  readonly credentialMode?: CredentialMode;
  /**
   * Tool name → package, for the tools of an opt-in package the operator did not enable (Q84,
   * ADR 0005, PKG-3). Such a tool is not registered; a call to it is refused as not enabled
   * instead of as an unknown tool, with no unlock hint.
   */
  readonly notEnabled?: ReadonlyMap<string, string>;
  /**
   * The local write checks (Q64, docs/07 §33), in the order they run at step 2c. Built from
   * the configuration by core/guards; empty or absent, no check runs.
   */
  readonly guards?: readonly WriteGuard[];
  /**
   * The write audit (Q16, docs/07 §22). When it is set, every call of a write tool (any cell
   * that is not `read:*`) reports one event once it has ended, whatever the outcome. The sink
   * is called after the outcome is fixed and inside a guard, so it can neither fail nor
   * change a call (AUDIT-6).
   */
  readonly audit?: AuditSink;
  /**
   * The persisted write-rate guard (Q19, docs/07 §23). When it is set, every call of a write
   * tool (any cell that is not `read:*`) is checked against the operator's per-hour/per-day
   * caps and counted at step 3b, after the rate-limit preflight and BEFORE the budget charge,
   * so a capped call is never charged. A dry run is checked but not counted (WRATE-6).
   */
  readonly writeRate?: Pick<WriteRateGuard, 'reserve' | 'quote' | 'release'>;
  /**
   * Human confirmation of writes (Q18, docs/07 §24). When it is set, a real call of a covered
   * write cell asks the human through `CallContext.confirm` at step 3c — after every local
   * check, including the hard budget cap, and BEFORE the charge and the first request. Only
   * an `accept` lets the call go on; anything else is a typed refusal with nothing charged.
   * A dry run never asks (CONFIRM-6). The pipeline also tells the gate when a read returned
   * content from X, which is what `after-read` waits for (Q71, CONFIRM-11).
   */
  readonly confirm?: ConfirmGate;
  /**
   * In-session sign-in (Q23, docs/07 §27). When it is set, a real call that needs a user token
   * while none is stored asks the human to sign in, at step 3b' — after every local refusal
   * and before the write confirmation and the charge.
   */
  readonly signIn?: SignInGate;
}

// --- Per-call and projection shapes --------------------------------------------------

/**
 * Per-call capabilities: the auth-scoped invoker + ports + optional cancellation signal.
 *
 * Every field is supplied FRESH per `tools/call` by the protocol adapter (mcp/server) and is
 * read-only here — the registry keeps no per-call state of its own between calls, which is
 * half of why overlapping calls cannot cross-talk (MCP-8). The other half is that the three
 * gates are process-scoped and atomic (CONC-2/CONC-3).
 *
 * `signal` is the ROOT of cancellation for the whole call: the registry binds it to `http`
 * before the handler sees it, so it reaches every request the call makes (MCP-7).
 */
export interface CallContext {
  readonly ports: Ports;
  readonly http: EndpointInvoker;
  readonly signal?: AbortSignal;
  /** The process-scoped handle → id memo, handed through to the handler untouched. */
  readonly resolveCache?: ResolveCache;
  /**
   * The way to ask the human for a confirmation (Q18). The adapter supplies it only when the
   * client declared form elicitation; absent, a covered write follows the operator's
   * `X_MCP_CONFIRM_FALLBACK` (CONFIRM-4/5).
   */
  readonly confirm?: ConfirmChannel;
  /** The way to show the human a sign-in link (Q23); only with URL-mode elicitation. */
  readonly signIn?: SignInChannel;
}

/** The cost block plus the call's rate-limit state, when it reached X and X reported one. */
export interface CallMeta extends ResultMeta {
  /** The window of the call's bucket with the fewest requests left (Q70, RATE-8). */
  readonly rate_limit?: { readonly remaining: number; readonly reset_at: string };
}

/** The pipeline output: the handler's compact payload plus the always-present cost meta. */
export interface ToolResult {
  readonly data: unknown;
  readonly summary?: string;
  readonly meta: CallMeta;
}

/**
 * An MCP-registration projection of a tool: the raw def, its DERIVED annotations (MCP-4),
 * and a denial-aware description (POL-7). This is what the MCP adapter (T-130) registers.
 */
export interface RegisteredTool {
  readonly def: AnyToolDef;
  readonly name: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  readonly denied: boolean;
}

// --- Annotation derivation (MCP-4) ---------------------------------------------------

/**
 * Derive MCP annotations FROM THE POLICY CLASS (MCP-4), not from the tool's own declared
 * hints — the registry is the single source of truth, so a tool's advertised safety hints
 * can never drift from its classification. Rules:
 *   - `read:*`        -> readOnlyHint: true
 *   - `destructive:*` -> destructiveHint: true, idempotentHint: false (destructive & non-idempotent)
 *   - a merged `*_set` write -> idempotentHint: true (setting a state to a value is idempotent)
 *   - `openWorldHint` is left out: the spec default is `true` and the X API is an open
 *     world, so restating it on every tool only spends `tools/list` bytes (review 13 H2).
 *     The one exception is a tool that DECLARES `openWorldHint: false` (a local-state
 *     read such as `x_rate_limit_status`): it keeps the explicit `false`, because leaving
 *     the key out would advertise the opposite.
 * `destructiveHint: false` stays on read-only tools on purpose (owner call on review 13 H3):
 * a client that reads `destructiveHint` without checking `readOnlyHint` would otherwise see
 * the spec default `true` on a read.
 */
export function deriveAnnotations(tool: AnyToolDef): ToolAnnotations {
  const op = tool.policy.slice(0, tool.policy.indexOf(':')) as Operation;
  const base: ToolAnnotations = {
    title: tool.annotations.title,
    readOnlyHint: op === 'read',
    destructiveHint: op === 'destructive',
    ...(tool.annotations.openWorldHint === false ? { openWorldHint: false } : {}),
  };
  if (op === 'destructive') return { ...base, idempotentHint: false };
  if (tool.name.endsWith('_set')) return { ...base, idempotentHint: true };
  return base;
}

// --- The registry --------------------------------------------------------------------

export interface Registry {
  /** All registered tools as raw data, in registration order. */
  all(): readonly AnyToolDef[];
  /** Look up a tool by its MCP name; `undefined` if absent. */
  get(name: string): AnyToolDef | undefined;
  /** Registered tool count — a tested number that guards against scope creep (docs/08). */
  readonly size: number;
  /**
   * The MCP-registration view: derived annotations (MCP-4); denied tools kept and annotated
   * "(disabled by policy `<preset>`)" (POL-7); and — under `X_MCP_HIDE_DENIED` — dropped
   * entirely (POL-7).
   */
  listForMcp(): readonly RegisteredTool[];
  /**
   * THE choke point (docs/02 §6, ARCH-F2). Runs one `tools/call` through the ordered gauntlet
   * and returns the compact payload + cost meta, or throws a typed XError at the first gate
   * that refuses. Nothing invokes a handler except this method.
   */
  call(name: string, rawInput: unknown, ctx: CallContext): Promise<ToolResult>;
}

/**
 * Build the registry from a list of tool defs and the injected gates. Structural invariants
 * (POL-1) are checked at construction so a mis-declared catalog fails fast, never silently at
 * call time.
 */
export function createRegistry(tools: readonly AnyToolDef[], deps: RegistryDeps): Registry {
  const byName = new Map<string, AnyToolDef>();
  for (const tool of tools) {
    // POL-1 (structural): a duplicate name or an unclassified policy cell is a wiring bug
    // surfaced at startup — a tool "missing classification" cannot register.
    if (byName.has(tool.name)) {
      throw new Error(`registry: duplicate tool name "${tool.name}"`);
    }
    if (!POLICY_CELLS.includes(tool.policy)) {
      throw new Error(`registry: tool "${tool.name}" has an unknown policy cell "${tool.policy}"`);
    }
    byName.set(tool.name, tool);
  }

  const listForMcp = (): readonly RegisteredTool[] => {
    const out: RegisteredTool[] = [];
    for (const def of tools) {
      const denied = !deps.policy.isAllowed(def);
      // POL-7: X_MCP_HIDE_DENIED removes denied tools from registration entirely.
      if (denied && deps.policy.hideDenied) continue;
      // POL-7: denied tools stay listed with a self-documenting "(disabled by policy ...)".
      const description = denied
        ? `${def.description} (disabled by policy \`${deps.policy.preset}\`)`
        : def.description;
      out.push({ def, name: def.name, description, annotations: deriveAnnotations(def), denied });
    }
    return out;
  };

  const call = async (name: string, rawInput: unknown, ctx: CallContext): Promise<ToolResult> => {
    const tool = byName.get(name);
    if (tool === undefined) {
      const pkg = deps.notEnabled?.get(name);
      if (pkg !== undefined) throw packageNotEnabledError(name, pkg);
      // An unknown tool name is a malformed request (the name is an argument).
      throw validationError(`Unknown tool "${name}".`);
    }
    const audit = deps.audit;
    if (audit === undefined || !isAuditedCell(tool.policy)) return run(tool, rawInput, ctx, {});

    // Q16 — the write audit. `run` fills the trace in as the call advances, so the event can
    // tell a local refusal from a failure after sending, and name what was charged.
    const trace: CallTrace = {};
    try {
      const result = await run(tool, rawInput, ctx, trace);
      emitAudit(audit, tool, trace, trace.dryRun === true ? 'dry_run' : 'ok', {
        cost_usd: trace.dryRun === true ? 0 : result.meta.cost_usd,
        data: result.data,
      });
      return result;
    } catch (err) {
      // MODERN-7: the call ends with a question, not with an outcome; the retry is audited.
      if (err instanceof InputNeeded) throw err;
      const failed = trace.sent === true;
      emitAudit(audit, tool, trace, failed ? 'failed' : 'refused', {
        cost_usd: failed ? (trace.charged?.cost_usd ?? 0) : 0,
        error: err,
      });
      throw err;
    }
  };

  const run = async (
    tool: AnyToolDef,
    rawInput: unknown,
    ctx: CallContext,
    trace: CallTrace,
  ): Promise<ToolResult> => {
    const name = tool.name;

    // (0) MCP-7: a call the host already cancelled does NOTHING — no validation, no gate,
    //     no handler, no reservation. It leaves as a typed error like every other refusal.
    if (ctx.signal?.aborted === true) throw cancelledError(tool);

    // (1) zod-validate input -> typed `validation` error on failure (before any gate/side effect).
    const parsed = tool.input.safeParse(rawInput);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map(
          (issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`,
        )
        .join('; ');
      throw validationError(`Invalid input for "${name}": ${detail}`);
    }
    const input: unknown = parsed.data;
    trace.input = input;

    // (2) policy check (POL-1/POL-2/POL-7). Denied tools stay LISTED but the call is terminal;
    //     the gate owns the message so no unlock hint leaks for sensitive cells (SEC-F10).
    if (!deps.policy.isAllowed(tool)) {
      throw deps.policy.denyError(tool);
    }

    // (2b) credential mode (AUTH-17, OD-1). One credential per process, so a tool whose
    //      endpoint rejects that credential type is a guaranteed failure. It is refused here,
    //      before steps 3-4: no request, no rate-limit slot, no budget reservation ("charge
    //      before refuse is a bug"). Policy runs first, so a denied tool still reports `policy`.
    if (deps.credentialMode !== undefined) {
      const needed = requiredCredential(tool);
      if (needed !== undefined && needed !== deps.credentialMode) {
        throw credentialModeError(tool, needed);
      }
      if (deps.credentialMode === 'app-only') {
        const option = tool.userOnlyFor?.(input);
        if (option !== undefined) throw credentialModeError(tool, 'user', option);
      }
    }

    // The price is a pure function of the input. One estimate object serves the whole call:
    // the budget gate matches `check` and `reserve` by its identity.
    const estimate = resolveCost(tool, input);

    // (2c) local write checks (Q64, GUARD-1) — the operator's rules about what may leave. They
    //      run before anything is counted, asked or charged, for a dry run too, and again
    //      when a call comes back with an answer (MCP 2026-07-28 runs this function anew).
    if (deps.guards !== undefined && isAuditedCell(tool.policy)) {
      const refusal = refuseWrite(deps.guards, tool, input, {
        estimate,
        resolveCache: ctx.resolveCache,
      });
      if (refusal !== undefined) {
        trace.check = refusal.id;
        throw refusal.error;
      }
    }

    // (3) rate-limit preflight — a known-exhausted window -> typed `rate-limit` error. It runs
    //     BEFORE the budget because a call refused here never reaches X (RATE-2), so it must
    //     not be charged; the shipped budget gate charges at `check` (INT-2).
    deps.rateLimit.preflight(tool);

    // (3b) write-rate guard (Q19, WRATE-3) — an operator cap reached -> typed `rate-limit`
    //      error, nothing counted, nothing charged. A real call takes its slot here (check +
    //      count in one synchronous step, CONC-2); the slot is handed back below on every
    //      path that ends before a request was sent. A dry run only quotes (WRATE-6). A
    //      thread takes one unit per post, all or nothing (WRATE-10).
    const writeRate =
      deps.writeRate !== undefined && isAuditedCell(tool.policy) ? deps.writeRate : undefined;
    const dryRun = tool.preview !== undefined && isDryRun(input);
    const writeUnits = tool.writeUnits?.(input) ?? 1;
    const writeLimits = dryRun ? writeRate?.quote(tool.policy, writeUnits) : undefined;
    const slot = dryRun ? undefined : writeRate?.reserve(tool.policy, writeUnits);
    const releaseSlot = (): void => {
      if (slot !== undefined) writeRate?.release(slot);
    };
    /** WRATE-10: hand back the writes a stopped thread never sent; the failed one stays. */
    const releaseUnsent = (requests: number): void => {
      const unsent = writeUnits - Math.max(1, requests);
      if (slot !== undefined && unsent > 0) writeRate?.release(slot, unsent);
    };

    // Q14 — the dry-run short-circuit. Every local refusal above (schema, policy, credential
    // mode, rate-limit window) has already run exactly as for a real call; the price is QUOTED
    // with the same hard-mode refusal `check` applies, but nothing is charged. The handler and
    // the invoker are never reached, so no request is sent and no token is loaded or
    // refreshed. A gate that cannot quote refuses the dry run rather than fall through to a
    // charge.
    if (dryRun) {
      if (deps.budget.quote === undefined) {
        throw apiError(`Dry run for "${tool.name}" is unavailable: the budget gate cannot quote.`);
      }
      const quote = deps.budget.quote(estimate);
      trace.dryRun = true;
      return previewResult(runPreviewer(tool, input, ctx), estimate, quote, writeLimits);
    }

    // (3b') in-session sign-in (Q23, SIGNIN-2) — before the confirmation, so nobody confirms a
    //       write that cannot be sent. The price is quoted first: a call the hard cap refuses
    //       must not make the human sign in for nothing (SIGNIN-6).
    if (deps.signIn !== undefined && ctx.signIn !== undefined) {
      try {
        deps.budget.quote?.(estimate);
        await deps.signIn.ensure(tool, ctx.signIn, ctx.signal);
      } catch (err) {
        releaseSlot();
        throw err;
      }
    }

    // (3c) human confirmation (Q18, CONFIRM-2) — a covered write asks the human after every
    //      local check and before the charge. A refusal of any kind sends and charges
    //      nothing, and hands the write-rate slot back (CONFIRM-3).
    if (deps.confirm?.covers(tool.policy) === true) {
      try {
        await confirmWrite(deps.confirm, tool, input, estimate, ctx, deps.budget);
      } catch (err) {
        releaseSlot();
        throw err;
      }
    }

    // (4) budget pre-flight — `hard` mode over cap -> typed `budget` error, nothing reserved.
    //     The check itself is one synchronous step (CONC-2). Only the human confirmation
    //     (step 3c) may await before it; the write-rate slot stays held across that await.
    let charged: ReturnType<BudgetGate['check']>;
    try {
      charged = deps.budget.check(estimate, tool.name);
    } catch (err) {
      releaseSlot(); // WRATE-4 — a budget refusal sent nothing, so it does not count either
      throw err;
    }
    if (charged !== undefined) trace.charged = charged;

    // (5) invoke the handler through its ToolContext (the only place a handler ever runs).
    //     A handler that throws BEFORE its first request left through the invoker refused
    //     the call locally, after step 4 had already charged it. Schema refinements cover
    //     every refusal that is a pure function of the input, but some are not: media's
    //     path-security battery (MEDIA-5) has to realpath/open/stat the file. So the
    //     reservation is handed back here, which keeps "a local refusal is never charged"
    //     true for those too (as for RATE-2). This cannot under-count, even in `hard`
    //     mode: the full reservation was held for the whole handler run (CONC-2), and a
    //     call that sent nothing cost nothing on the platform. Once any request has been
    //     handed to the invoker the call stays charged, whatever fails afterwards —
    //     whether it reached X is then unknowable from here, and over-counting is the safe
    //     side of an advisory budget.
    const invoker = trackSends(ctx.http);
    let output: ToolOutput;
    try {
      output = await invokeHandler(tool, input, buildToolContext(ctx, invoker.http), ctx.signal);
    } catch (err) {
      if (invoker.sent() > 0) {
        trace.sent = true;
        releaseUnsent(invoker.sent());
        // COST-3: a read holds its whole page. When X answered every request, what it
        // delivered is known, so a refused page is not kept at the price of a full one. It
        // never goes under one resource (INT-2), and a request without an answer (timeout,
        // dropped connection, cancellation) keeps the whole reservation.
        const delivered = invoker.delivered();
        if (delivered !== undefined && (estimate.units ?? 1) > 1) {
          trace.charged = deps.budget.reserve(estimate, Math.max(1, delivered));
        }
      } else {
        deps.budget.release?.(estimate);
        releaseSlot();
      }
      throw err;
    }
    releaseUnsent(invoker.sent());

    // (6) settle the credit cost against what the response actually carried (COST-3).
    //     WHO CHARGES, AND WHEN: the shipped gate takes the money at step 4's `check`
    //     (INT-2, `mcp/gates`), NOT here — so a call that reaches the API and then fails
    //     stays charged, which is the honest accounting for a request the platform already
    //     served. This step hands that reservation the real resource count, so a read of
    //     100 posts is priced as 100 unit prices and not the full page held
    //     at step 4 (docs/01 §3.1); a handler that reports no count keeps the estimate.
    //     Still ONE TOOL CALL, not one HTTP request: `x_media_upload`'s chunked
    //     INIT/APPEND×N/FINALIZE is a single `w:action` estimate (docs/02 §7, T-320 F9).
    const reservation = deps.budget.reserve(estimate, output.units);

    // (7) attach ResultMeta (COST-3). Compaction/sanitization already happened inside the
    //     handler (core/render + sanitize, T-117); the registry only envelopes payload + cost.
    //     A call that reached X also reports its bucket's rate-limit state (Q70, RATE-8).
    const rateLimit = invoker.sent() > 0 ? rateLimitMeta(deps.rateLimit, tool) : undefined;
    //     Every successful read that reached X is content from X, whoever wrote it (Q71,
    //     CONFIRM-11): from here on `after-read` asks before each write.
    if (invoker.sent() > 0 && !isAuditedCell(tool.policy)) deps.confirm?.readReturned();
    return buildResult(output, reservation, rateLimit);
  };

  return {
    all: () => tools,
    get: (name) => byName.get(name),
    get size() {
      return tools.length;
    },
    listForMcp,
    call,
  };
}

// --- Write audit (Q16) ---------------------------------------------------------------

/** What `run` learned about one call, for its audit event. Written only by `run`. */
interface CallTrace {
  /** The validated input, once step 1 passed. */
  input?: unknown;
  /** The id of the local write check that refused the call. */
  check?: string;
  /** The reservation step 4 took, when the gate returned one. */
  charged?: BudgetReservation;
  /** The handler failed after handing at least one request to its invoker. */
  sent?: boolean;
  /** The call returned a dry-run preview. */
  dryRun?: boolean;
}

/**
 * Build and hand over one audit event. Ids come only from the validated input and the result
 * data, through core/audit's id-only filter; an error is reduced to its class. A throwing
 * sink is swallowed here: the audit records the call and is never a part of it (AUDIT-6).
 */
function emitAudit(
  sink: AuditSink,
  tool: AnyToolDef,
  trace: CallTrace,
  outcome: AuditOutcome,
  end: { cost_usd: number; data?: unknown; error?: unknown },
): void {
  try {
    const target = trace.input === undefined ? undefined : targetIds(trace.input);
    const action = trace.input === undefined ? undefined : auditAction(trace.input);
    const result = outcome === 'ok' ? resultIds(end.data) : undefined;
    const event: AuditEvent = {
      tool: tool.name,
      cell: tool.policy,
      outcome,
      ...(end.error !== undefined ? { error: auditErrorClass(end.error) } : {}),
      ...(trace.check !== undefined ? { check: trace.check } : {}),
      cost_usd: end.cost_usd,
      ...(action !== undefined ? { action } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(result !== undefined ? { result } : {}),
    };
    sink.record(event);
  } catch {
    // AUDIT-6: never fail or alter the call because the audit could not be written.
  }
}

// --- Credential mode (AUTH-17, OD-1) -------------------------------------------------

/**
 * The only credential type a tool's endpoint accepts, or `undefined` when it accepts either.
 * A `user-only` tool needs user context. A tool marked `credential: 'app-only'` needs the
 * app-only bearer (full-archive counts, usage; OpenAPI 2.174 `security`, reviews/12 F-1).
 */
export function requiredCredential(tool: AnyToolDef): CredentialMode | undefined {
  if (tool.credential === 'app-only') return 'app-only';
  if (tool.availability === 'user-only') return 'user';
  return undefined;
}

/**
 * The typed local refusal for a credential mismatch. It is the `auth` class (operator fix,
 * not retryable), the same class as X's own AUTH-17 mapping, and it names the mode to run.
 * It also says that nothing was sent or charged.
 */
export function credentialModeError(
  tool: AnyToolDef,
  needed: CredentialMode,
  option?: string,
): XError {
  const subject = option === undefined ? `"${tool.name}"` : `"${tool.name}" with ${option}`;
  const message =
    needed === 'app-only'
      ? `"${tool.name}" accepts only an app-only bearer token, and this process signs with a ` +
        'user-context token (`X_MCP_AUTH_MODE=oauth2`). Refused locally (AUTH-17): nothing was ' +
        'sent or charged, and retrying will not help. Run a process with ' +
        '`X_MCP_AUTH_MODE=app-only` and `X_MCP_BEARER_TOKEN` for this tool.'
      : `${subject} needs a user-context token, and this process signs with an app-only ` +
        'bearer token (`X_MCP_AUTH_MODE=app-only`). Refused locally (AUTH-17): nothing was ' +
        'sent or charged, and retrying will not help. Run a process in the default ' +
        '`X_MCP_AUTH_MODE=oauth2` mode (after the `authorize` subcommand) for this tool.';
  return authError(message);
}

// --- Internals -----------------------------------------------------------------------

/** Resolve the per-call cost estimate from the (validated) input. */
function resolveCost(tool: AnyToolDef, input: unknown): CostEstimate {
  return typeof tool.cost === 'function' ? tool.cost(input) : { class: tool.cost };
}

/**
 * MCP-7 — THE cancellation choke point. Bind the `tools/call` signal to the invoker the
 * handler receives, so EVERY request it sends is cancellable without any endpoint wrapper or
 * tool opting in. This is what makes the guarantee structural rather than a convention: a
 * new tool cannot forget to be cancellable, and a multi-request conversation (media's
 * chunked INIT/APPEND×N/FINALIZE) gets the signal on every single segment request, because
 * the binding is on the invoker, not on one call site.
 *
 * PRECEDENCE: an explicit `req.signal` set by an endpoint wrapper is COMBINED with the call
 * signal (`AbortSignal.any`), never replaced by it and never allowed to replace it —
 * whichever fires first tears the request down. "Wins" semantics were rejected deliberately:
 * either direction of override would let one layer silently disable the other's cancellation.
 */
export function withCallSignal(inner: EndpointInvoker, signal: AbortSignal): EndpointInvoker {
  return {
    send<T>(req: XApiRequest): Promise<T> {
      const combined = req.signal === undefined ? signal : AbortSignal.any([req.signal, signal]);
      return inner.send<T>({ ...req, signal: combined });
    },
  };
}

/** The resources in one response body: list items, or one for a single object. */
function resourceCount(body: unknown): number {
  const data = (body as { readonly data?: unknown } | null | undefined)?.data;
  if (Array.isArray(data)) return data.length;
  return data === undefined || data === null ? 0 : 1;
}

/**
 * Wrap the call's invoker so the pipeline can tell how many requests the handler sent.
 * The count rises when `send` is entered, before the request is built or awaited, so a
 * request that fails in transport (or is cancelled mid-flight) still counts as sent.
 *
 * `delivered` is how many resources X returned over all the call's requests, or `undefined`
 * while any of them has no answer from X: still in flight, failed without an HTTP error
 * status (or with one, after an attempt that got no answer), or answered with a success
 * status and an unusable body.
 */
function trackSends(inner: EndpointInvoker): {
  http: EndpointInvoker;
  sent: () => number;
  delivered: () => number | undefined;
} {
  let sent = 0;
  let unanswered = 0;
  let resources = 0;
  return {
    http: {
      async send<T>(req: XApiRequest): Promise<T> {
        sent += 1;
        unanswered += 1;
        try {
          const body = await inner.send<T>(req);
          unanswered -= 1;
          resources += resourceCount(body);
          return body;
        } catch (err) {
          if (
            err instanceof XError &&
            (err.data.http_status ?? 0) >= 400 &&
            !hadUnansweredAttempt(err)
          ) {
            unanswered -= 1;
          }
          throw err;
        }
      },
    },
    sent: () => sent,
    delivered: () => (unanswered === 0 ? resources : undefined),
  };
}

/** Thread ports + the (cancellation-bound) invoker + the signal itself into a ToolContext. */
function buildToolContext(ctx: CallContext, http: EndpointInvoker): ToolContext {
  const cache = ctx.resolveCache === undefined ? {} : { resolveCache: ctx.resolveCache };
  return ctx.signal === undefined
    ? { ports: ctx.ports, http, ...cache }
    : { ports: ctx.ports, http: withCallSignal(http, ctx.signal), signal: ctx.signal, ...cache };
}

/**
 * MCP-7: the taxonomy answer for a cancelled call. `network` — no new class is invented; the
 * call ended before a usable response, which is exactly what `network` means, and api/http
 * already reports an aborted request that way. A cancelled WRITE is non-retryable and says
 * the platform may have applied it anyway (POST-4); a cancelled read keeps the `network`
 * default and is safely re-issuable.
 */
/**
 * Q18 step 3c. Without a channel the client cannot be asked: the operator's fallback refuses
 * (the default) or lets the call go on after one stderr notice. With one, the price is quoted
 * first, so a call over a hard budget cap is refused before the human is bothered; then the
 * question goes out, and only `accept` returns. The budget is charged later, by the caller,
 * so a concurrent call that spent the budget while the human read is still refused there.
 */
async function confirmWrite(
  gate: ConfirmGate,
  tool: AnyToolDef,
  input: unknown,
  estimate: CostEstimate,
  ctx: CallContext,
  budget: BudgetGate,
): Promise<void> {
  const channel = ctx.confirm;
  if (channel === undefined) {
    if (gate.fallback === 'refuse')
      throw confirmRefusalError(tool, 'unavailable', gate.plainRefusals);
    gate.warnUnconfirmed(tool);
    return;
  }
  const price = budget.quote?.(estimate).projected;
  let answer: Awaited<ReturnType<ConfirmChannel['ask']>>;
  try {
    answer = await channel.ask(confirmMessage(tool, input, price), ctx.signal, {
      tool: tool.name,
      input,
    });
  } catch (err) {
    if (err instanceof InputNeeded) throw err;
    if (ctx.signal?.aborted === true) throw confirmAbortedError(tool);
    throw confirmRefusalError(tool, 'failed', gate.plainRefusals);
  }
  if (ctx.signal?.aborted === true) throw confirmAbortedError(tool);
  if (answer === 'accept') return;
  throw confirmRefusalError(tool, CONFIRM_REFUSALS[answer], gate.plainRefusals);
}

function cancelledError(tool: AnyToolDef): XError {
  const isWrite = !tool.policy.startsWith('read:');
  const message = `The "${tool.name}" call was cancelled by the MCP host.`;
  if (!isWrite) return networkError(message);
  return networkError(
    `${message} It may nevertheless have been applied by X — the outcome is unknown ` +
      `(POST-4). Do NOT blindly re-issue it; verify the effect first.`,
    { retryable: false },
  );
}

/**
 * Run the handler, letting already-typed XErrors propagate unchanged. A non-XError escaping
 * a handler is a bug: surface a generic `api` error WITHOUT the original message (which may
 * embed third-party text — REND-7) while preserving the cause for operator logs.
 *
 * MCP-7 exception: when the call was cancelled, a raw abort reason (a `DOMException` named
 * `AbortError` from `signal.throwIfAborted()`, a fetch teardown, an aborted file read) is NOT
 * "failed unexpectedly" — it is the cancellation, and it renders as the typed cancellation
 * error. So a handler that merely honours `ctx.signal` gets the right taxonomy for free.
 */
async function invokeHandler(
  tool: AnyToolDef,
  input: unknown,
  toolCtx: ToolContext,
  signal: AbortSignal | undefined,
): Promise<ToolOutput> {
  try {
    return await tool.handler(input, toolCtx);
  } catch (err) {
    if (XError.is(err)) throw err;
    if (signal?.aborted === true || isAbortError(err)) throw cancelledError(tool);
    throw apiError(`Tool "${tool.name}" failed unexpectedly.`, { cause: err });
  }
}

/** `AbortController.abort()` rejects with a `DOMException` named `AbortError`. */
function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

/** True when the validated input asks for a dry run (`dry_run: true`, Q14). */
function isDryRun(input: unknown): boolean {
  return (
    typeof input === 'object' && input !== null && (input as { dry_run?: unknown }).dry_run === true
  );
}

/**
 * Run a tool's previewer. It is pure and synchronous, so like a handler a typed XError
 * passes through unchanged and anything else is a bug surfaced as a generic `api` error.
 */
function runPreviewer(tool: AnyToolDef, input: unknown, ctx: CallContext): ToolPreview {
  const preview = tool.preview;
  if (preview === undefined) throw apiError(`Tool "${tool.name}" has no dry run.`);
  try {
    return preview(input, ctx.resolveCache === undefined ? {} : { resolveCache: ctx.resolveCache });
  } catch (err) {
    if (XError.is(err)) throw err;
    throw apiError(`Tool "${tool.name}" failed unexpectedly.`, { cause: err });
  }
}

/**
 * The dry-run result (Q14). `data` carries the requests a real call would send (method,
 * path, query and body only — scopes and the signal are transport details), the quoted
 * price and the projected session total, plus any budget warning the real call would get.
 * `meta` reports what THIS call cost: nothing, with the session total unchanged.
 */
function previewResult(
  preview: ToolPreview,
  estimate: CostEstimate,
  quote: BudgetQuote,
  writeLimits?: readonly WriteLimitReport[],
): ToolResult {
  const requests = preview.requests.map((req) => ({
    method: req.method,
    path: req.path,
    ...(req.query !== undefined ? { query: req.query } : {}),
    ...(req.body !== undefined ? { body: req.body } : {}),
  }));
  const notes = [preview.note, estimate.note].filter((n): n is string => n !== undefined);
  const { projected } = quote;
  const data = {
    dry_run: true,
    requests,
    cost_usd: projected.cost_usd,
    session_total_usd: projected.session_total_usd,
    ...(projected.budget_warning !== undefined ? { budget_warning: projected.budget_warning } : {}),
    // Q19 — the caps this call is under, as a real call would find them (undeclared, 0 B).
    ...(writeLimits !== undefined && writeLimits.length > 0 ? { write_limits: writeLimits } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
  const count = requests.length === 1 ? '1 request' : `${requests.length} requests`;
  return {
    data,
    summary: `Dry run: ${count} previewed, nothing sent or charged; a real call would cost $${projected.cost_usd}.`,
    meta: { cost_usd: 0, session_total_usd: quote.total },
  };
}

/**
 * RATE-8 — the state of the call's bucket: of its windows that have not reset yet, the one with
 * the fewest requests left (a tie goes to the later reset, the longer wait). `undefined` when
 * nothing current is tracked. The call has already succeeded and been charged, so a table that
 * cannot be read (an absurd reset header has no ISO form) costs the field, never the result.
 */
function rateLimitMeta(gate: RateLimitGate, tool: AnyToolDef): CallMeta['rate_limit'] {
  try {
    const current = (gate.windows?.(tool) ?? []).filter((w) => w.seconds_until_reset > 0);
    const [tightest] = current.sort(
      (a, b) => a.remaining - b.remaining || b.seconds_until_reset - a.seconds_until_reset,
    );
    return tightest && { remaining: tightest.remaining, reset_at: tightest.reset_at };
  } catch {
    return undefined;
  }
}

/** Envelope the handler output with its meta, honoring exactOptionalPropertyTypes. */
function buildResult(
  output: ToolOutput,
  reservation: BudgetReservation,
  rateLimit: CallMeta['rate_limit'],
): ToolResult {
  const meta: CallMeta = {
    cost_usd: reservation.cost_usd,
    session_total_usd: reservation.session_total_usd,
    ...(reservation.budget_warning !== undefined
      ? { budget_warning: reservation.budget_warning }
      : {}),
    ...(rateLimit !== undefined ? { rate_limit: rateLimit } : {}),
  };
  return output.summary === undefined
    ? { data: output.data, meta }
    : { data: output.data, summary: output.summary, meta };
}
