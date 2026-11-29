// core/confirm.ts — human confirmation of writes (Q18, docs/07 §24 CONFIRM-*).
//
// Opt-in: `X_MCP_CONFIRM_WRITES` names the write cells (or `all`) whose calls must be
// confirmed by the human before anything is sent or charged. The registry asks after every
// local check of a real call — schema, policy, credential mode, the rate-limit window, the
// write-rate cap and the hard budget cap — and before the budget charge and the first
// request. The question travels over MCP elicitation (form mode, spec 2025-11-25): the client
// shows the message with its own accept / decline / cancel controls, and only `accept` lets
// the call go on. Decline, cancel, no answer in time, a client error or a cancelled call all
// end the call with a typed refusal and nothing charged.
//
// A client that did not declare form elicitation cannot be asked. `X_MCP_CONFIRM_FALLBACK`
// then decides: `refuse` (the default — fail closed) or `proceed` (run the call unconfirmed,
// with one stderr warning per process). A dry run never asks: it sends nothing.
//
// This is a guard against an injected or confused agent, not against the operator: a client
// that auto-answers elicitation (Claude Code's `Elicitation` hook, for one) answers on the
// human's behalf, and the server cannot tell the difference. docs/04 says so.
//
// `core` does no I/O: the question goes out through the per-call {@link ConfirmChannel} the
// protocol adapter (mcp/server) builds, and the warning through an injected sink.

import { policyError, networkError } from './errors.js';
import type { XError } from './errors.js';
import type { PolicyClass } from './tooldef.js';
import type { AnyToolDef } from './tooldef.js';
import { WRITE_CELLS } from './writerate.js';

/**
 * How the question ended: the client's `ElicitResult.action` (`accept` / `decline` /
 * `cancel`), or `timeout` when no answer came within {@link CONFIRM_TIMEOUT_MS}.
 */
export type ConfirmAnswer = 'accept' | 'decline' | 'cancel' | 'timeout';

/**
 * The per-call way to ask the human, built fresh for each `tools/call` by the protocol
 * adapter, and only when the client declared form elicitation. `ask` resolves with the
 * answer, and rejects when the request fails otherwise (a JSON-RPC error, a malformed
 * result, a closed connection, or `signal` firing).
 */
export interface ConfirmChannel {
  ask(message: string, signal?: AbortSignal): Promise<ConfirmAnswer>;
}

/** `X_MCP_CONFIRM_FALLBACK` — what to do when the client cannot be asked. */
export type ConfirmFallback = 'refuse' | 'proceed';
export const CONFIRM_FALLBACKS = ['refuse', 'proceed'] as const;

/** The resolved operator setting (core/config). */
export interface ConfirmWritesConfig {
  /** The write cells whose calls are confirmed; `all` expands to every write cell. */
  readonly cells: readonly PolicyClass[];
  readonly fallback: ConfirmFallback;
}

/** The registry's confirmation gate (mcp/compose builds it from the config). */
export interface ConfirmGate {
  /** Does a call of this cell need a confirmation? */
  covers(cell: PolicyClass): boolean;
  readonly fallback: ConfirmFallback;
  /** The `proceed` fallback's notice; called once per process. */
  warnUnconfirmed(tool: AnyToolDef): void;
}

/** How long the human has to answer before the call is refused (and nothing charged). */
export const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

const WRITE_CELL_SET: ReadonlySet<string> = new Set(WRITE_CELLS);

/**
 * Parse `X_MCP_CONFIRM_WRITES`: `all`, or comma-separated write cells (`write:dm,
 * destructive:content`). A read cell, an unknown cell or `all` mixed with cells is an error.
 */
export function parseConfirmWrites(spec: string): { cells: PolicyClass[] } | { error: string } {
  const parts = spec
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (parts.length === 0) return { error: 'X_MCP_CONFIRM_WRITES has no entries' };
  if (parts.includes('all')) {
    if (parts.length > 1) {
      return { error: 'X_MCP_CONFIRM_WRITES is "all" or a list of write cells, not both' };
    }
    return { cells: [...WRITE_CELLS] };
  }
  const cells: PolicyClass[] = [];
  for (const part of parts) {
    if (!WRITE_CELL_SET.has(part)) {
      return {
        error: `X_MCP_CONFIRM_WRITES entry "${part}" is not "all" or a write cell (${WRITE_CELLS.join(', ')})`,
      };
    }
    if (!cells.includes(part as PolicyClass)) cells.push(part as PolicyClass);
  }
  return { cells };
}

/** Build the registry gate. `warn` receives the `proceed` fallback's one notice. */
export function createConfirmGate(
  config: ConfirmWritesConfig,
  warn: (message: string) => void,
): ConfirmGate {
  const cells: ReadonlySet<PolicyClass> = new Set(config.cells);
  let warned = false;
  return {
    covers: (cell) => cells.has(cell),
    fallback: config.fallback,
    warnUnconfirmed(tool) {
      if (warned) return;
      warned = true;
      warn(
        `X_MCP_CONFIRM_WRITES: the MCP client does not support elicitation (form mode), so ` +
          `"${tool.name}" and every later write it covers run WITHOUT confirmation ` +
          '(X_MCP_CONFIRM_FALLBACK=proceed). This notice is shown once per process.',
      );
    },
  };
}

// --- The question -----------------------------------------------------------------------

/**
 * The price lines of the question: the budget gate's quoted reservation (the same shape as
 * the registry's `BudgetReservation`; absent when the gate cannot quote).
 */
export interface ConfirmPrice {
  readonly cost_usd: number;
  readonly session_total_usd: number;
  readonly budget_warning?: string;
}

/** Longest rendering of one input value, in code points. */
const VALUE_CAP = 600;
/** Most array items listed one per line. */
const ITEM_CAP = 25;
/** Longest message, in code points. */
const MESSAGE_CAP = 6000;

/**
 * The confirmation message: which tool, its policy cell, the price and every argument the
 * model passed. Argument values are the model's own (post text, a DM, ids, a media path),
 * shown so the human sees what would be sent; invisible and control code points are written
 * out as `\u{…}` escapes so nothing can hide in the dialog. No token or secret is ever part
 * of a tool's input, so none can reach the message.
 */
export function confirmMessage(tool: AnyToolDef, input: unknown, price?: ConfirmPrice): string {
  const lines = [
    `Confirm a write to X (Twitter): ${tool.name} (${tool.policy}).`,
    price === undefined
      ? 'Cost: not quoted.'
      : `Cost: $${price.cost_usd}; session total after it: $${price.session_total_usd}.`,
  ];
  if (price?.budget_warning !== undefined) lines.push(`Budget: ${visible(price.budget_warning)}`);
  if (typeof input === 'object' && input !== null) {
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (value === undefined || key === 'dry_run') continue;
      lines.push(...renderArg(key, value));
    }
  }
  lines.push('Accept sends it now. Decline or cancel refuses it: nothing is sent or charged.');
  return cap(lines.join('\n'), MESSAGE_CAP);
}

function renderArg(key: string, value: unknown): string[] {
  if (!Array.isArray(value)) return [`${key}: ${renderValue(value)}`];
  if (value.length === 0) return [`${key}: []`];
  const shown = value.slice(0, ITEM_CAP).map((item, i) => `${key}[${i + 1}]: ${renderValue(item)}`);
  if (value.length > ITEM_CAP) shown.push(`${key}: … ${value.length - ITEM_CAP} more`);
  return shown;
}

function renderValue(value: unknown): string {
  const json = typeof value === 'string' ? JSON.stringify(cap(value, VALUE_CAP)) : json1(value);
  return visible(typeof value === 'string' ? json : cap(json, VALUE_CAP));
}

function json1(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '[unrenderable]';
  }
}

// Control (Cc), format (Cf: bidi marks, zero-width characters, BOM) and line/paragraph
// separator code points, written out instead of shown, so the dialog cannot be spoofed.
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function visible(text: string): string {
  return text.replace(
    INVISIBLE_RE,
    (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`,
  );
}

function cap(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

// --- The refusals -------------------------------------------------------------------------

/** How a confirmation ended without a yes. */
export type ConfirmRefusal = 'declined' | 'cancelled' | 'unavailable' | 'timeout' | 'failed';

/**
 * The typed refusal. `policy` class: an operator-set rule stopped the call. Every variant
 * says that nothing was sent or charged. `declined` / `cancelled` tell the agent not to retry
 * on its own; `unavailable` and `failed` are the operator's to fix.
 */
export function confirmRefusalError(tool: AnyToolDef, refusal: ConfirmRefusal): XError {
  const head = `"${tool.name}" needs the user's confirmation (X_MCP_CONFIRM_WRITES covers ${tool.policy})`;
  const tail = 'Nothing was sent or charged.';
  const data = { cell: tool.policy, confirmation: refusal } as const;
  switch (refusal) {
    case 'declined':
      return policyError(
        `${head}, and the user declined it. ${tail} Do not retry it unless the user asks again.`,
        { fix: 'agent', data },
      );
    case 'cancelled':
      return policyError(
        `${head}, and the user dismissed the question without accepting. ${tail} ` +
          'Ask the user before retrying.',
        { fix: 'agent', data },
      );
    case 'timeout':
      return policyError(
        `${head}, and no answer came within ${CONFIRM_TIMEOUT_MS / 60000} minutes. ${tail} ` +
          'Ask the user before retrying.',
        { fix: 'agent', data },
      );
    case 'unavailable':
      return policyError(
        `${head}, and this MCP client does not support elicitation (form mode), so it cannot ` +
          `ask. ${tail} Use a client that supports elicitation, or set ` +
          'X_MCP_CONFIRM_FALLBACK=proceed to run such calls unconfirmed.',
        { data },
      );
    case 'failed':
      return policyError(`${head}, and the client failed the confirmation request. ${tail}`, {
        data,
      });
  }
}

/** The call was cancelled while the question was open: typed like MCP-7, but nothing sent. */
export function confirmAbortedError(tool: AnyToolDef): XError {
  return networkError(
    `The "${tool.name}" call was cancelled by the MCP host while waiting for the user's ` +
      'confirmation. Nothing was sent or charged.',
    { retryable: false, data: { cell: tool.policy, confirmation: 'cancelled' } },
  );
}
