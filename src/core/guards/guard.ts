// The local write check contract (Q64, docs/07 §33): one operator rule about what may leave.
//
// The registry runs the list of ./index.ts for every call of a write tool (any cell that is
// not `read:*`), after the credential-mode check and before the rate-limit preflight, the
// write-rate slot, the sign-in, the confirmation and the charge. The first refusal ends the
// call: nothing is sent, counted, asked or charged. A dry run is checked the same way, and on
// MCP 2026-07-28 a call that comes back with an answer is checked again.
//
// Adding a guard:
//   1. one file in this directory that exports a `WriteGuardFactory`;
//   2. one line in ./index.ts;
//   3. its setting in core/config, and its tests.
// The registry, mcp/compose and the tools are not edited.
//
// What a guard must keep to:
//   - The factory returns `undefined` when its setting is off, so an unconfigured server runs
//     no check at all.
//   - `check` is synchronous and local: no request, no file, no wait. A rule that needs one
//     needs a wider contract, not a workaround. The one exception is `readPause` below: a small
//     synchronous read that mcp/compose supplies, for the kill switch (Q68).
//   - It reads `facts`, not the tool's input fields. `facts.outbound` is `undefined` for a
//     write tool that does not declare `outbound`; a guard that needs it decides what that
//     means, in `applies` or in `check`.
//   - The text is untrusted. The error never quotes it, or the part that matched: the message
//     goes to the client. The audit file gets the guard's `id` and the error class only.
//   - The error is an existing kind: `policy` for an operator rule, `budget` for a price
//     rule. The registry adds the `id` to the message and to the error data.
//   - A guard that throws refuses the call. A broken check never lets a write through.

import type { Config } from '../config.js';
import { policyError, XError } from '../errors.js';
import type { ResolveCache } from '../resolve.js';
import type { AnyToolDef, CostEstimate, Outbound } from '../tooldef.js';
import type { ReadPause } from './pause.js';

/** What the pipeline already knows about the call when the checks run. */
export interface WriteFacts {
  /** What the call would send, when the tool declares it. Computed once, on first use. */
  readonly outbound: Outbound | undefined;
  /** The price the call would be charged. Read-only: a check never moves the budget. */
  readonly estimate: CostEstimate;
  /** Handles this process already resolved. A miss is a miss: a check cannot look one up. */
  readonly resolveCache: ResolveCache | undefined;
}

/** One local write check. */
export interface WriteGuard {
  /** Names the check in the refusal and in the audit: lowercase words joined by `-`. */
  readonly id: string;
  /** Does the check cover this tool at all? */
  applies(tool: AnyToolDef): boolean;
  /** The refusal, or `undefined` to let the call go on. `input` is the parsed input. */
  check(tool: AnyToolDef, input: unknown, facts: WriteFacts): XError | undefined;
}

/** What a factory is built from. */
export interface WriteGuardDeps {
  readonly config: Config;
  /** Reads the operator's pause flag (Q68). Absent → no kill switch in this composition. */
  readonly readPause?: ReadPause;
}

/** Builds a guard from the configuration, or `undefined` when its setting is off. */
export type WriteGuardFactory = (deps: WriteGuardDeps) => WriteGuard | undefined;

/** A refusal and the guard it came from. */
export interface WriteRefusal {
  readonly id: string;
  readonly error: XError;
}

/** Run the checks in list order; the first refusal wins. Never throws. */
export function refuseWrite(
  guards: readonly WriteGuard[],
  tool: AnyToolDef,
  input: unknown,
  known: Pick<WriteFacts, 'estimate' | 'resolveCache'>,
): WriteRefusal | undefined {
  if (guards.length === 0) return undefined;
  let outbound: { readonly value: Outbound | undefined } | undefined;
  const facts: WriteFacts = {
    ...known,
    get outbound() {
      outbound ??= { value: tool.outbound?.(input) };
      return outbound.value;
    },
  };
  for (const guard of guards) {
    try {
      if (!guard.applies(tool)) continue;
      const refusal: unknown = guard.check(tool, input, facts);
      if (refusal === undefined) continue;
      if (XError.is(refusal)) return { id: guard.id, error: named(guard.id, refusal) };
    } catch {
      // Refused below. The original error is dropped: its message may quote the text.
    }
    return {
      id: guard.id,
      error: named(guard.id, policyError('The check failed to run, so the write is not allowed.')),
    };
  }
  return undefined;
}

/** The guard's error with its id in the message and in the data. */
function named(id: string, error: XError): XError {
  return new XError(
    error.kind,
    `Refused by the local write check "${id}": ${error.message} Nothing was sent or charged.`,
    { retryable: error.retryable, fix: error.fix, data: { ...error.data, check: id } },
  );
}
