// core/accountpin.ts — the account pin (Q61, docs/07 PIN-*).
//
// Opt-in: `X_MCP_EXPECT_USER` names the one X account this server may act as. `authorize`
// records the account beside the token; with the setting on, every call that could reach X
// compares that record first and refuses, as a typed `auth` error, a token of another account
// or one with no recorded account. The check reads only the local token store: it makes no
// request, and it runs before the pipeline, so a refusal is never charged or counted.
//
// It wraps the registry instead of being one of its gates: the pre-charge gates are synchronous
// and a token store is read asynchronously. Every call reads the store again, so a sign-in with
// another account while the server runs is refused from the next call on. A call already past
// the check when that happens is not stopped.

import { auditAction, auditErrorClass, isAuditedCell, targetIds } from './audit.js';
import type { AuditSink } from './audit.js';
import { authError } from './errors.js';
import type { TokenAccount, TokenPair, TokenStore } from './ports.js';
import type { Registry } from './registry.js';
import { HANDLE_RE, NUMERIC_ID_RE } from './resolve.js';
import type { AnyToolDef } from './tooldef.js';

/** The parsed `X_MCP_EXPECT_USER`: an account id, or a handle without its `@`. */
export type ExpectedUser =
  | { readonly kind: 'id'; readonly id: string }
  | { readonly kind: 'handle'; readonly handle: string };

/**
 * Parse `X_MCP_EXPECT_USER` (PIN-4): bare digits are an account id, a leading `@` makes it a
 * handle, and anything else is `undefined`. A bare word is not taken as a handle, because a
 * handle may consist of digits only and would then silently mean an id.
 */
export function parseExpectedUser(value: string): ExpectedUser | undefined {
  if (NUMERIC_ID_RE.test(value)) return { kind: 'id', id: value };
  if (value.startsWith('@') && HANDLE_RE.test(value.slice(1))) {
    return { kind: 'handle', handle: value.slice(1) };
  }
  return undefined;
}

/** Whether the recorded account is the expected one. Handles compare without case. */
export function isExpectedUser(expected: ExpectedUser, account: TokenAccount): boolean {
  return expected.kind === 'id'
    ? expected.id === account.id
    : expected.handle.toLowerCase() === account.username.toLowerCase();
}

/** The setting's value as the operator wrote it. */
export function describeExpectedUser(expected: ExpectedUser): string {
  return expected.kind === 'id' ? `account id ${expected.id}` : `@${expected.handle}`;
}

/** A recorded account for a message. Both parts were checked against X's syntax when read. */
export function describeAccount(account: TokenAccount): string {
  return `@${account.username} (id ${account.id})`;
}

/** What is wrong with the stored pair under the pin. */
type PinMismatch =
  | { readonly kind: 'no-token' }
  | { readonly kind: 'no-account' }
  | { readonly kind: 'other-account'; readonly account: TokenAccount };

function pinMismatch(
  expected: ExpectedUser,
  pair: Pick<TokenPair, 'account'> | null,
): PinMismatch | undefined {
  if (pair === null) return { kind: 'no-token' };
  if (pair.account === undefined) return { kind: 'no-account' };
  if (isExpectedUser(expected, pair.account)) return undefined;
  return { kind: 'other-account', account: pair.account };
}

/**
 * Why the stored pair may not be used under the pin, or `undefined` when it may (PIN-1, PIN-3),
 * for the operator: `doctor` prints it in a terminal, so it names the setting and the command.
 */
export function accountPinProblem(
  expected: ExpectedUser,
  pair: Pick<TokenPair, 'account'> | null,
): string | undefined {
  const mismatch = pinMismatch(expected, pair);
  if (mismatch === undefined) return undefined;
  const wanted = `X_MCP_EXPECT_USER expects ${describeExpectedUser(expected)}`;
  switch (mismatch.kind) {
    case 'no-token':
      return `${wanted}, but no token is stored. Run \`npx x-mcp-ai authorize\` and sign in with that account.`;
    case 'no-account':
      return `${wanted}, but the stored token has no account recorded. Run \`npx x-mcp-ai authorize\` again: it records the account beside the token.`;
    case 'other-account':
      return `${wanted}, but the stored token belongs to ${describeAccount(mismatch.account)}. Run \`npx x-mcp-ai authorize\` with the expected account, or correct X_MCP_EXPECT_USER.`;
  }
}

/**
 * The same verdict as {@link accountPinProblem}, worded for the model (Q95, docs/04 §3): no
 * setting, no command and no syntax, so the refusal holds nothing an agent could relay as a way
 * around the pin. It says who the server may act as, what the token is, and that the operator
 * has to sign in.
 */
export function accountPinRefusal(
  expected: ExpectedUser,
  pair: Pick<TokenPair, 'account'> | null,
): string | undefined {
  const mismatch = pinMismatch(expected, pair);
  if (mismatch === undefined) return undefined;
  const wanted = `This server may act only as ${describeExpectedUser(expected)}`;
  const tail = 'Nothing was sent or charged.';
  switch (mismatch.kind) {
    case 'no-token':
      return `${wanted}, but no token is stored. Only the operator can sign the server in with that account. ${tail}`;
    case 'no-account':
      return `${wanted}, but the stored token has no account recorded. Only the operator can sign in again, which records the account beside the token. ${tail}`;
    case 'other-account':
      return `${wanted}, but the stored token belongs to ${describeAccount(mismatch.account)}. Only the operator can sign the server in with the expected account. ${tail}`;
  }
}

export interface AccountPinDeps {
  /** The configured pin; absent → the registry is returned as it is (PIN-5). */
  readonly expected: ExpectedUser | undefined;
  /** The store the refresh machine signs from. */
  readonly tokens: Pick<TokenStore, 'load'>;
  /** Whether the tool can reach X; a local-only tool needs no account. */
  readonly reachesX: (tool: AnyToolDef) => boolean;
  /** The write audit, so a refused write leaves its one event here too (AUDIT-1). */
  readonly audit: AuditSink | undefined;
}

/**
 * Put the account pin in front of a registry. An unknown tool, a cancelled call and input that
 * fails its schema go through untouched, so they end with the registry's own errors.
 */
export function withAccountPin(registry: Registry, deps: AccountPinDeps): Registry {
  const { expected, tokens, reachesX, audit } = deps;
  if (expected === undefined) return registry;

  const check = async (tool: AnyToolDef): Promise<void> => {
    const pair = await tokens.load();
    // Signed out, `x_auth_status` answers from local state, and saying so is its job.
    if (pair === null && tool.name === 'x_auth_status') return;
    const problem = accountPinRefusal(expected, pair);
    if (problem !== undefined) throw authError(problem);
  };

  return {
    all: () => registry.all(),
    get: (name) => registry.get(name),
    size: registry.size,
    listForMcp: () => registry.listForMcp(),
    call: async (name, rawInput, ctx) => {
      const tool = registry.get(name);
      if (tool === undefined || ctx.signal?.aborted === true || !reachesX(tool)) {
        return registry.call(name, rawInput, ctx);
      }
      const parsed = tool.input.safeParse(rawInput);
      if (!parsed.success) return registry.call(name, rawInput, ctx);
      try {
        await check(tool);
      } catch (err) {
        if (audit !== undefined && isAuditedCell(tool.policy)) {
          recordRefusal(audit, tool, parsed.data, err);
        }
        throw err;
      }
      return registry.call(name, rawInput, ctx);
    },
  };
}

function recordRefusal(audit: AuditSink, tool: AnyToolDef, input: unknown, err: unknown): void {
  try {
    const action = auditAction(input);
    const target = targetIds(input);
    audit.record({
      tool: tool.name,
      cell: tool.policy,
      outcome: 'refused',
      error: auditErrorClass(err),
      cost_usd: 0,
      ...(action !== undefined ? { action } : {}),
      ...(target !== undefined ? { target } : {}),
    });
  } catch {
    // AUDIT-6: the audit never changes the call's outcome.
  }
}
