// mcp/rounds.ts — questions that end a call (ADR 0004, docs/07 §28 MODERN-*).
//
// On MCP revision 2026-07-28 the client gets the question as the result of the call and calls
// again with the answer. Everything it sends back is untrusted, so a "yes" proves nothing by
// itself. This table is what makes it count: one open question per id, tied to the tool and to
// a digest of the validated arguments, used up by its first answer. The id travels in
// `requestState`, sealed by the SDK codec with a key of this process, so an altered, invented
// or pre-restart state never reaches a handler (the SDK answers -32602).

import { createHash } from 'node:crypto';

import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
} from '@modelcontextprotocol/server';
import type {
  ClientCapabilities,
  InputRequiredResult,
  RequestStateCodec,
  ServerContext,
} from '@modelcontextprotocol/server';

import { CONFIRM_TIMEOUT_MS } from '../core/confirm.js';
import type { ConfirmAnswer, ConfirmChannel, ConfirmedCall } from '../core/confirm.js';
import { InputNeeded } from '../core/inputneeded.js';
import type { InputQuestion } from '../core/inputneeded.js';
import type { Clock, Random } from '../core/ports.js';
import type { DeferredSignInChannel } from '../core/signin.js';

/** Most confirmation questions open at once; the oldest is dropped for a new one. */
export const OPEN_QUESTIONS_CAP = 100;

/** Longer than any question stays open, so a late answer gets our typed refusal. */
const STATE_TTL_SECONDS = 3600;

/** What `requestState` carries: which question the answer is for. Nothing in it is secret. */
interface RoundState {
  readonly kind: InputQuestion['kind'];
  readonly id: string;
}

interface OpenQuestion {
  readonly digest: string;
  readonly expiresAt: number;
}

/** Process-wide: one instance serves every connection the transport opens. */
export interface InputRounds {
  /** The server's `requestState.verify` hook. */
  readonly verify: RequestStateCodec<RoundState>['verify'];
  /** The channels of one 2026-07-28 request. */
  channels(ctx: ServerContext): {
    readonly confirm: ConfirmChannel;
    readonly signIn: DeferredSignInChannel;
  };
  /** The result that carries the question to the client. */
  ask(question: InputQuestion, ctx: ServerContext): Promise<InputRequiredResult>;
}

/** The capabilities a 2026-07-28 request declares; `undefined` on a 2025-11-25 one. */
export function requestCapabilities(ctx: ServerContext): ClientCapabilities | undefined {
  const envelope: Readonly<Record<string, unknown>> | undefined = ctx.mcpReq.envelope;
  if (envelope === undefined) return undefined;
  return envelope[CLIENT_CAPABILITIES_META_KEY] ?? {};
}

export function createInputRounds(ports: {
  readonly clock: Clock;
  readonly random: Random;
}): InputRounds {
  const { clock, random } = ports;
  const codec = createRequestStateCodec<RoundState>({
    key: random.bytes(32),
    ttlSeconds: STATE_TTL_SECONDS,
    bind: (ctx) => ctx.mcpReq.method,
  });
  // Insertion order is age: every question stays open equally long.
  const open = new Map<string, OpenQuestion>();

  function confirm(ctx: ServerContext): ConfirmChannel {
    return {
      // Everything up to the return is synchronous, so of two parallel retries only one finds
      // the question open.
      // eslint-disable-next-line @typescript-eslint/require-await
      ask: async (message, _signal, call): Promise<ConfirmAnswer> => {
        const digest = callDigest(call);
        const state = ctx.mcpReq.requestState<RoundState>();
        if (state?.kind !== 'confirm') {
          const id = random.uuid();
          for (const oldest of open.keys()) {
            if (open.size < OPEN_QUESTIONS_CAP) break;
            open.delete(oldest);
          }
          open.set(id, { digest, expiresAt: clock.now() + CONFIRM_TIMEOUT_MS });
          throw new InputNeeded({ kind: 'confirm', id, message });
        }
        const { id } = state;
        const question = open.get(id);
        if (question === undefined) return 'stale';
        const answer = answerOf(ctx, 'confirm');
        // The state came back without an answer: the same question is still open.
        if (answer === undefined && question.digest === digest && clock.now() < question.expiresAt)
          throw new InputNeeded({ kind: 'confirm', id, message });
        open.delete(id);
        if (question.digest !== digest) return 'stale';
        if (answer === undefined || clock.now() >= question.expiresAt) return 'timeout';
        return answer;
      },
    };
  }

  function signIn(ctx: ServerContext): DeferredSignInChannel {
    const state = ctx.mcpReq.requestState<RoundState>();
    const answer = answerOf(ctx, 'sign_in');
    return {
      answered:
        state?.kind === 'sign_in' && answer !== undefined ? { id: state.id, answer } : undefined,
    };
  }

  return {
    verify: (state, ctx) => codec.verify(state, ctx),
    channels: (ctx) => ({ confirm: confirm(ctx), signIn: signIn(ctx) }),
    async ask(question, ctx) {
      const { kind, id, message } = question;
      return inputRequired({
        inputRequests: {
          [kind]:
            question.kind === 'sign_in'
              ? inputRequired.elicitUrl({ message, url: question.url })
              : inputRequired.elicit({
                  message,
                  requestedSchema: { type: 'object', properties: {} },
                }),
        },
        requestState: await codec.mint({ kind, id }, ctx),
      });
    },
  };
}

/** The client's answer under our key. Anything that is not a clear yes or no is a dismissal. */
function answerOf(
  ctx: ServerContext,
  kind: InputQuestion['kind'],
): 'accept' | 'decline' | 'cancel' | undefined {
  const responses = ctx.mcpReq.inputResponses;
  if (responses === undefined || !Object.hasOwn(responses, kind)) return undefined;
  const response = responses[kind];
  const action =
    typeof response === 'object' && response !== null && 'action' in response
      ? response.action
      : undefined;
  return action === 'accept' || action === 'decline' ? action : 'cancel';
}

function callDigest(call: ConfirmedCall): string {
  return createHash('sha256')
    .update(canonicalJson([call.tool, call.input]))
    .digest('hex');
}

/**
 * JSON with sorted keys, so the same arguments give the same digest in any order. A value JSON
 * would flatten (a Set, a Date, a class instance) throws: two different calls must never share a
 * digest, and the caller turns the throw into a refusal.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const entries = Object.entries(value)
        .filter(([, inner]) => inner !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`);
      return `{${entries.join(',')}}`;
    }
  }
  throw new TypeError(`cannot canonicalize a ${typeof value}`);
}
