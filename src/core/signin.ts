// core/signin.ts — in-session sign-in over URL-mode elicitation (Q23, docs/07 §27 SIGNIN-*).
//
// Opt-in: with `X_MCP_SIGN_IN=1`, a call that needs the user's X account while NO token is
// stored asks the human to sign in, waits, and then goes on — instead of failing with "run
// `x-mcp-ai authorize`". The registry asks after every local check of a real call and before
// the write confirmation, the budget charge and the first request, so a sign-in that does not
// complete sends and charges nothing.
//
// The client shows the human X's own authorization URL (MCP elicitation, URL mode, spec
// 2025-11-25). `accept` only means the human agreed to open it; the redirect to the loopback
// listener is what completes the sign-in. The URL carries `state` and the PKCE challenge,
// never a secret, and no code or token passes through the client.
//
// Concurrent calls share one sign-in. A cancelled call only stops waiting; the sign-in itself
// is abandoned when its last waiting call is gone.
//
// On revision 2026-07-28 the question ends the call (core/inputneeded) and the client calls
// again, so nobody waits between the two calls. Such a sign-in outlives the call that started
// it: it ends with the redirect, a "no", or the same time limit (MODERN-9).
//
// `core` does no I/O: the listener, the exchange and the persistence are behind
// {@link SignInFlow} (mcp/compose), the question behind {@link SignInChannel} (mcp/server).

import { XError, authError, networkError } from './errors.js';
import { InputNeeded } from './inputneeded.js';
import type { AnyToolDef } from './tooldef.js';

/** How long the human has, from the question to the redirect. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

/** The client's `ElicitResult.action`, or `timeout` when no answer came. */
export type SignInAnswer = 'accept' | 'decline' | 'cancel' | 'timeout';

/** Why a sign-in ended without tokens (`error.sign_in`). */
export type SignInRefusal = 'declined' | 'cancelled' | 'timeout' | 'failed';

/**
 * The way to show the human a URL, built per `tools/call` by the protocol adapter and only
 * when the client declared URL-mode elicitation.
 */
export type SignInChannel = WaitingSignInChannel | DeferredSignInChannel;

/** The question of one sign-in. */
export interface SignInQuestion {
  readonly id: string;
  readonly message: string;
  readonly url: string;
}

/** 2025-11-25: the question is a request of its own, answered while the call waits. */
export interface WaitingSignInChannel {
  ask(question: SignInQuestion, signal: AbortSignal): Promise<SignInAnswer>;
  /** Tell the client the sign-in behind `id` is complete. Best effort; never rejects. */
  complete(id: string): Promise<void>;
}

/** 2026-07-28: the question ends the call, and its answer comes with the next one. */
export interface DeferredSignInChannel {
  /** The answer this call carries, and the id of the question it answers. */
  readonly answered:
    { readonly id: string; readonly answer: Exclude<SignInAnswer, 'timeout'> } | undefined;
}

/**
 * Run one whole sign-in: listen, `present` the URL, exchange the code, persist the tokens.
 * `present` never resolves; its rejection ends the wait and is rethrown as is.
 */
export type SignInFlow = (present: (url: string) => Promise<never>) => Promise<void>;

export interface SignInGateDeps {
  /** Does this tool need the user's token at all? */
  readonly covers: (tool: AnyToolDef) => boolean;
  /** Is a token pair stored? A rejection (unreadable store) is left for the call to report. */
  readonly hasToken: () => Promise<boolean>;
  readonly run: SignInFlow;
  /** Resolves after `ms`; never holds the process open. */
  readonly sleep: (ms: number) => Promise<void>;
  /** Unique elicitation id. */
  readonly newId: () => string;
}

/** The registry's sign-in gate. */
export interface SignInGate {
  /**
   * Resolves when the call may go on: nothing to sign in for, the client cannot show a URL
   * (the call then fails with the usual "run authorize" error), or the sign-in completed.
   * Rejects with a typed refusal otherwise.
   */
  ensure(
    tool: AnyToolDef,
    channel: SignInChannel | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void>;
}

interface Flight {
  readonly done: Promise<void>;
  readonly abort: AbortController;
  waiting: number;
}

/** A sign-in that no call has to wait for (2026-07-28). */
interface DeferredFlight {
  readonly done: Promise<void>;
  /** The question, once the listener is up; rejects when the sign-in fails before that. */
  readonly question: Promise<SignInQuestion>;
  readonly answer: (answer: SignInAnswer) => void;
  /** The human agreed to open the link, so later calls wait instead of asking again. */
  accepted: boolean;
}

export function createSignInGate(deps: SignInGateDeps): SignInGate {
  // Latched: once a token was seen, the store is not read again on every call. A token that
  // disappears or is revoked later is the refresh machine's to report.
  let signedIn = false;
  let flight: Flight | undefined;
  let deferred: DeferredFlight | undefined;
  // How the last deferred sign-in ended, for the answer that arrives after the end.
  let ended: { readonly id: string; readonly error: unknown } | undefined;

  function startDeferred(): DeferredFlight {
    let shown: (question: SignInQuestion) => void = () => undefined;
    let answer: (answer: SignInAnswer) => void = () => undefined;
    const question = new Promise<SignInQuestion>((resolve) => {
      shown = resolve;
    });
    const answered = new Promise<SignInAnswer>((resolve) => {
      answer = resolve;
    });
    let id: string | undefined;
    const channel: WaitingSignInChannel = {
      ask: (asked) => {
        id = asked.id;
        shown(asked);
        return answered;
      },
      complete: () => Promise.resolve(),
    };
    const done = signInOnce(deps, channel, new AbortController().signal).then(
      () => {
        signedIn = true;
        deferred = undefined;
      },
      (error: unknown) => {
        deferred = undefined;
        if (id !== undefined) ended = { id, error };
        throw error;
      },
    );
    // Nobody may be waiting when it settles.
    done.catch(() => undefined);
    // `done` settling first means the listener never came up.
    const ready = Promise.race([question, done.then(() => question)]);
    ready.catch(() => undefined);
    return { done, question: ready, answer, accepted: false };
  }

  async function ensureDeferred(
    tool: AnyToolDef,
    channel: DeferredSignInChannel,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const aborted = (): XError => signInAbortedError(tool);
    const answered = channel.answered;
    if (deferred === undefined && answered !== undefined) {
      if (ended?.id === answered.id) throw ended.error;
      throw signInRefusalError('failed', 'that sign-in is no longer open');
    }
    deferred ??= startDeferred();
    const joined = deferred;
    const question = await untilAborted(joined.question, signal, aborted);
    if (answered?.id === question.id) {
      if (answered.answer === 'accept') joined.accepted = true;
      else joined.answer(answered.answer);
    } else if (!joined.accepted) {
      throw new InputNeeded({ kind: 'sign_in', ...question });
    }
    await untilAborted(joined.done, signal, aborted);
  }

  function start(channel: WaitingSignInChannel): Flight {
    const abort = new AbortController();
    const started: Flight = {
      abort,
      waiting: 0,
      done: signInOnce(deps, channel, abort.signal).then(
        () => {
          signedIn = true;
          if (flight === started) flight = undefined;
        },
        (err: unknown) => {
          if (flight === started) flight = undefined;
          throw err;
        },
      ),
    };
    // Every waiting call may be gone by the time it settles.
    started.done.catch(() => undefined);
    return started;
  }

  return {
    async ensure(tool, channel, signal) {
      if (signedIn || channel === undefined || !deps.covers(tool)) return;
      if (flight === undefined) {
        let stored: boolean;
        try {
          stored = await deps.hasToken();
        } catch {
          return;
        }
        if (stored || signedIn) {
          signedIn = true;
          // Signed in elsewhere (`authorize` in a terminal): nobody needs this listener.
          if (deferred?.accepted === false) deferred.answer('cancel');
          return;
        }
        if (signal?.aborted === true) throw signInAbortedError(tool);
      }
      if ('answered' in channel) return ensureDeferred(tool, channel, signal);
      flight ??= start(channel);
      const joined = flight;
      joined.waiting += 1;
      try {
        await untilAborted(joined.done, signal, () => signInAbortedError(tool));
      } finally {
        joined.waiting -= 1;
        if (joined.waiting === 0 && flight === joined) {
          // Nobody waits any more: close the listener, and let a later call start afresh.
          flight = undefined;
          joined.abort.abort();
        }
      }
    },
  };
}

async function signInOnce(
  deps: SignInGateDeps,
  channel: WaitingSignInChannel,
  signal: AbortSignal,
): Promise<void> {
  const id = deps.newId();
  // Takes the question down in the client if the sign-in ends while it is still open.
  const question = new AbortController();
  const present = async (url: string): Promise<never> => {
    const expired = deps.sleep(SIGN_IN_TIMEOUT_MS).then((): never => {
      throw signInRefusalError('timeout');
    });
    const abandoned = new Promise<never>((_resolve, reject) => {
      const fail = (): void => {
        reject(signInRefusalError('cancelled'));
      };
      if (signal.aborted) fail();
      else signal.addEventListener('abort', fail, { once: true });
    });
    const asked = channel.ask({ id, message: SIGN_IN_MESSAGE, url }, question.signal).then(
      (answer): Promise<never> => {
        if (answer === 'accept') return new Promise<never>(() => undefined);
        throw signInRefusalError(
          answer === 'decline' ? 'declined' : answer === 'cancel' ? 'cancelled' : 'timeout',
        );
      },
      (): never => {
        throw signInRefusalError('failed', 'the client could not show the sign-in link');
      },
    );
    return Promise.race([expired, abandoned, asked]);
  };
  try {
    await deps.run(present);
  } catch (err) {
    if (XError.is(err) && err.data?.sign_in !== undefined) throw err;
    throw signInRefusalError(
      'failed',
      // Only our own typed messages are repeated; anything else may embed foreign text.
      XError.is(err) ? err.message.replace(/\.$/, '') : 'an unexpected error occurred',
      err,
    );
  } finally {
    question.abort();
  }
  await channel.complete(id);
}

/** Settle with `work`, or reject as soon as `signal` fires. Removes its listener. */
async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  error: () => XError,
): Promise<T> {
  if (signal === undefined) return work;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(error());
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export const SIGN_IN_MESSAGE =
  'x-mcp-ai needs access to your X (Twitter) account and no sign-in is stored yet. Open the ' +
  'link in a browser on this computer, check that it is x.com, and approve the app. The ' +
  'waiting call then continues by itself.';

const REASONS: Readonly<Record<SignInRefusal, string>> = {
  declined: 'the human declined to sign in to X',
  cancelled: 'the sign-in to X was dismissed',
  timeout: `the sign-in to X was not completed within ${String(SIGN_IN_TIMEOUT_MS / 60_000)} minutes`,
  failed: 'the sign-in to X did not complete',
};

function signInRefusalError(refusal: SignInRefusal, detail?: string, cause?: unknown): XError {
  return authError(
    `No X account is signed in: ${REASONS[refusal]}${detail === undefined ? '' : ` — ${detail}`}. ` +
      'Nothing was sent or charged. Do not retry unless the human asks; they can also run ' +
      '`x-mcp-ai authorize` in a terminal (`--manual` when the browser is on another computer).',
    { data: { sign_in: refusal }, ...(cause === undefined ? {} : { cause }) },
  );
}

function signInAbortedError(tool: AnyToolDef): XError {
  return networkError(
    `The "${tool.name}" call was cancelled by the MCP host while it waited for the sign-in to X. ` +
      'Nothing was sent or charged.',
    { retryable: false, data: { sign_in: 'cancelled' } },
  );
}
