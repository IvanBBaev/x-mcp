// core/confirm.ts — human confirmation of writes (Q18, docs/07 §24 CONFIRM-*).
//
// Opt-in: `X_MCP_CONFIRM_WRITES` names the write cells (or `all`) whose calls must be
// confirmed by the human before anything is sent or charged. The registry asks after every
// local check of a real call — schema, policy, credential mode, the rate-limit window, the
// write-rate cap and the hard budget cap — and before the budget charge and the first
// request. The question travels over MCP elicitation (form mode, spec 2025-11-25): the client
// shows the message with its own accept / decline / cancel controls, and only `accept` lets
// the call go on. Decline, cancel, no answer in time, a client error or a cancelled call all
// end the call with a typed refusal and nothing charged. On revision 2026-07-28 the channel
// ends the call with the question instead of waiting (core/inputneeded), and the retry is
// checked against the exact call that was asked about (mcp/rounds).
//
// A client that did not declare form elicitation cannot be asked. `X_MCP_CONFIRM_FALLBACK`
// then decides: `refuse` (the default — fail closed) or `proceed` (run the call unconfirmed,
// with one stderr warning per process). A dry run never asks: it sends nothing.
//
// `after-read` (Q71, CONFIRM-11) covers every write cell too, but only once this process has
// returned content from X to the client: the registry reports each such read, and the mark
// stays until the process ends. It narrows the window in which an injected instruction can
// write unseen; the policy stays the real control.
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
 * `cancel`), or `timeout` when no answer came within {@link CONFIRM_TIMEOUT_MS}. `stale` is an
 * answer that belongs to no open question for this very call (2026-07-28 only).
 */
export type ConfirmAnswer = 'accept' | 'decline' | 'cancel' | 'timeout' | 'stale';

/**
 * The per-call way to ask the human, built fresh for each `tools/call` by the protocol
 * adapter, and only when the client declared form elicitation. `ask` resolves with the
 * answer, and rejects when the request fails otherwise (a JSON-RPC error, a malformed
 * result, a closed connection, or `signal` firing). It rejects with `InputNeeded` when the
 * question has to leave as the result of the call. `call` is what the answer is good for.
 */
export interface ConfirmChannel {
  ask(
    message: string,
    signal: AbortSignal | undefined,
    call: ConfirmedCall,
  ): Promise<ConfirmAnswer>;
}

/** The call the human is asked about: the tool and its validated arguments. */
export interface ConfirmedCall {
  readonly tool: string;
  readonly input: unknown;
}

/** `X_MCP_CONFIRM_FALLBACK` — what to do when the client cannot be asked. */
export type ConfirmFallback = 'refuse' | 'proceed';
export const CONFIRM_FALLBACKS = ['refuse', 'proceed'] as const;

/** The resolved operator setting (core/config). */
export interface ConfirmWritesConfig {
  /** The write cells whose calls are confirmed; `all` expands to every write cell. */
  readonly cells: readonly PolicyClass[];
  /** `after-read`: every write cell as well, once a read returned content from X (Q71). */
  readonly afterRead?: true;
  readonly fallback: ConfirmFallback;
}

/** The registry's confirmation gate (mcp/compose builds it from the config). */
export interface ConfirmGate {
  /** Does a call of this cell need a confirmation now? With `after-read` it can change. */
  covers(cell: PolicyClass): boolean;
  /**
   * A `read:*` call that reached X succeeded (Q71). One-way and in memory: nothing clears it
   * while the process lives. Without `after-read` it changes nothing.
   */
  readReturned(): void;
  /** Refusals name no setting (`confirmRefusalError`); true exactly with `after-read`. */
  readonly plainRefusals: boolean;
  readonly fallback: ConfirmFallback;
  /** The `proceed` fallback's notice; called once per process. */
  warnUnconfirmed(tool: AnyToolDef): void;
}

/** How long the human has to answer before the call is refused (and nothing charged). */
export const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

const WRITE_CELL_SET: ReadonlySet<string> = new Set(WRITE_CELLS);
const AFTER_READ = 'after-read';

/**
 * Parse `X_MCP_CONFIRM_WRITES`: `all`, or comma-separated write cells (`write:dm,
 * destructive:content`), or `after-read`, alone or in the list: the named cells always ask,
 * every other write cell asks after the first read (Q71). A read cell, an unknown cell or `all`
 * mixed with anything else is an error.
 */
export function parseConfirmWrites(
  spec: string,
): { cells: PolicyClass[]; afterRead?: true } | { error: string } {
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
    if (part === AFTER_READ) continue;
    if (!WRITE_CELL_SET.has(part)) {
      return {
        error: `X_MCP_CONFIRM_WRITES entry "${part}" is not "all" or a write cell (${WRITE_CELLS.join(', ')}) or "${AFTER_READ}"`,
      };
    }
    if (!cells.includes(part as PolicyClass)) cells.push(part as PolicyClass);
  }
  return parts.includes(AFTER_READ) ? { cells, afterRead: true } : { cells };
}

/** Build the registry gate. `warn` receives the `proceed` fallback's one notice. */
export function createConfirmGate(
  config: ConfirmWritesConfig,
  warn: (message: string) => void,
): ConfirmGate {
  const cells: ReadonlySet<PolicyClass> = new Set(config.cells);
  let warned = false;
  let marked = false;
  return {
    covers: (cell) => cells.has(cell) || (marked && WRITE_CELL_SET.has(cell)),
    readReturned() {
      if (config.afterRead === true) marked = true;
    },
    plainRefusals: config.afterRead === true,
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

/** Longest string shown from an argument (also inside an object), in code points. */
const VALUE_CAP = 1000;
/** Longest rendering of one array item or object, in code points. */
const ITEM_CHARS_CAP = 3000;
/** Most array items listed one per line. */
const ITEM_CAP = 25;
/** Longest argument part of the message, in code points; a full 25-post thread fits. */
const ARGS_CAP = 12_000;
/** Most gaps the "not shown" line names one by one. */
const GAP_CAP = 12;

/**
 * The confirmation message: which tool, its policy cell, the price and every argument the
 * model passed. Argument values are the model's own (post text, a DM, ids, a media path),
 * shown so the human sees what would be sent; invisible and control code points are written
 * out as `\u{…}` escapes so nothing can hide in the dialog. No token or secret is ever part
 * of a tool's input, so none can reach the message.
 *
 * What does not fit is never dropped silently (CONFIRM-10): a line ABOVE the arguments names
 * every value that is cut or left out, and the closing line is always present.
 */
export function confirmMessage(tool: AnyToolDef, input: unknown, price?: ConfirmPrice): string {
  const head = [
    `Confirm a write to X (Twitter): ${tool.name} (${tool.policy}).`,
    price === undefined
      ? 'Cost: not quoted.'
      : `Cost: $${price.cost_usd}; session total after it: $${price.session_total_usd}.`,
  ];
  if (price?.budget_warning !== undefined) head.push(`Budget: ${visible(price.budget_warning)}`);
  if (tool.confirmNote !== undefined) head.push(`Note: ${tool.confirmNote}`);
  const { lines, gaps } = renderArgs(input);
  if (gaps.length > 0) {
    const named = gaps.slice(0, GAP_CAP).join('; ');
    const rest = gaps.length > GAP_CAP ? `; and ${gaps.length - GAP_CAP} more` : '';
    head.push(`NOT SHOWN IN FULL: ${named}${rest}. Accept sends these parts too.`);
  }
  return [
    ...head,
    ...lines,
    'Accept sends it now. Decline or cancel refuses it: nothing is sent or charged.',
  ].join('\n');
}

/** The argument lines that fit, and what they leave out, in the caller's own field names. */
function renderArgs(input: unknown): { lines: string[]; gaps: string[] } {
  const lines: string[] = [];
  const gaps: string[] = [];
  let room = ARGS_CAP;
  const add = (label: string, value: unknown): void => {
    const { text, cut } = renderValue(value);
    const line = `${label}: ${text}`;
    const size = length(line) + 1;
    // A line that does not fit is left out whole; a later, shorter one may still fit.
    if (size > room) {
      gaps.push(`${label} (left out)`);
      return;
    }
    room -= size;
    lines.push(line);
    if (cut !== undefined) gaps.push(`${label} (${cut})`);
  };
  if (typeof input !== 'object' || input === null) return { lines, gaps };
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined || key === 'dry_run') continue;
    if (!Array.isArray(value) || value.length === 0) {
      add(key, value);
      continue;
    }
    // Named first, so a crowded list of gaps cannot push the item count out of view.
    if (value.length > ITEM_CAP) {
      gaps.unshift(`${key} (first ${ITEM_CAP} of ${value.length} items)`);
    }
    value.slice(0, ITEM_CAP).forEach((item, i) => {
      add(`${key}[${i + 1}]`, item);
    });
    if (value.length > ITEM_CAP) lines.push(`${key}: … ${value.length - ITEM_CAP} more`);
  }
  return { lines, gaps };
}

/**
 * One value as escaped JSON. Long strings are cut one by one, so the fields next to a long
 * text (`media_ids`, `made_with_ai`) stay in view. `cut` says what is missing, if anything.
 */
function renderValue(value: unknown): { text: string; cut?: string } {
  if (typeof value === 'string') {
    const total = length(value);
    const text = visible(JSON.stringify(cap(value, VALUE_CAP)));
    return total <= VALUE_CAP
      ? { text }
      : { text, cut: `first ${VALUE_CAP - 1} of ${total} characters` };
  }
  let cutString = false;
  const json = json1(value, (_key, inner) => {
    if (typeof inner !== 'string' || length(inner) <= VALUE_CAP) return inner;
    cutString = true;
    return cap(inner, VALUE_CAP);
  });
  const text = visible(cap(json, ITEM_CHARS_CAP));
  return cutString || length(json) > ITEM_CHARS_CAP ? { text, cut: 'cut' } : { text };
}

function json1(value: unknown, replacer: (key: string, inner: unknown) => unknown): string {
  try {
    return JSON.stringify(value, replacer) ?? String(value);
  } catch {
    return '[unrenderable]';
  }
}

// Control (Cc), format (Cf: bidi marks, zero-width characters, BOM) and line/paragraph
// separator code points, and every other one a font draws as nothing (variation selectors,
// fillers, joiners), written out instead of shown, so the dialog cannot be spoofed and hides no
// text. One emoji/text selector in its ordinary place, after an emoji or inside a keycap, stays.
const INVISIBLE_RE =
  /(?!(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[0-9#*])\uFE0F\u20E3)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

function visible(text: string): string {
  return text.replace(
    INVISIBLE_RE,
    (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`,
  );
}

function length(text: string): number {
  return Array.from(text).length;
}

function cap(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

// --- The refusals -------------------------------------------------------------------------

/** How a confirmation ended without a yes. */
export type ConfirmRefusal =
  'declined' | 'cancelled' | 'unavailable' | 'timeout' | 'stale' | 'failed';

/** The refusal each answer other than `accept` ends in. */
export const CONFIRM_REFUSALS: Readonly<Record<Exclude<ConfirmAnswer, 'accept'>, ConfirmRefusal>> =
  { decline: 'declined', cancel: 'cancelled', timeout: 'timeout', stale: 'stale' };

/**
 * The typed refusal. `policy` class: an operator-set rule stopped the call. Every variant
 * says that nothing was sent or charged. `declined` / `cancelled` tell the agent not to retry
 * on its own; `unavailable` and `failed` are the operator's to fix. With `plain` the message
 * names no variable or value, so it gives the model no recipe for turning the question off
 * (docs/04 §3); `after-read` always uses it (Q71).
 */
export function confirmRefusalError(
  tool: AnyToolDef,
  refusal: ConfirmRefusal,
  plain = false,
): XError {
  const why = plain
    ? `an operator-set rule covers ${tool.policy} now`
    : `X_MCP_CONFIRM_WRITES covers ${tool.policy}`;
  const head = `"${tool.name}" needs the user's confirmation (${why})`;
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
    case 'stale':
      return policyError(
        `${head}, and the answer sent with this call belongs to no open question for it: it was ` +
          `already used, or the arguments changed. ${tail} An earlier call may have used the ` +
          'answer, so check whether the write already happened before calling again.',
        { fix: 'agent', data },
      );
    case 'unavailable':
      return policyError(
        `${head}, and this MCP client does not support elicitation (form mode), so it cannot ` +
          `ask. ${tail} ` +
          (plain
            ? 'Tell the user that this write was not made.'
            : 'Use a client that supports elicitation, or set ' +
              'X_MCP_CONFIRM_FALLBACK=proceed to run such calls unconfirmed.'),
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
