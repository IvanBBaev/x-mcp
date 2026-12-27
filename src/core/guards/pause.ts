// The kill switch (Q68, docs/07 PAUSE-*): while the operator has paused writes, every call
// outside `read:*` is refused. `x-mcp-ai pause` and `x-mcp-ai resume` (cli/pause) set and lift
// it through a flag file (api/pauseflag); this file holds what the flag means.
//
// The state is read again on every call and never cached, so a pause reaches a running server
// on its next write. A flag that is there but cannot be read or understood counts as a pause.
// The messages name the command, never the file: its path shows the operator's home layout.

import { policyError } from '../errors.js';
import type { XError } from '../errors.js';
import { sanitizeOptional } from '../sanitize.js';
import type { WriteGuardFactory } from './guard.js';

/** The longest reason kept, in code points. */
export const PAUSE_REASON_MAX = 200;

/** A pause as the operator set it. */
export interface Pause {
  /** ISO 8601, UTC. */
  readonly since: string;
  /** Already through {@link cleanReason}. */
  readonly reason?: string;
}

/** A flag that exists but says nothing usable: writes are paused all the same. */
export interface BrokenPause {
  /** Why, in a word or an errno code. Never a path. */
  readonly broken: string;
}

/** Reads the flag, once per call; `undefined` = not paused. */
export type ReadPause = () => Pause | BrokenPause | undefined;

/** One line, no control or invisible characters, bounded; `undefined` when nothing is left. */
export function cleanReason(text: string | undefined): string | undefined {
  return sanitizeOptional(text?.replace(/\s+/gu, ' ').trim(), PAUSE_REASON_MAX);
}

/** No unlock hint for the model: no command, setting or path (docs/04 §3). */
function refusal(state: Pause | BrokenPause): XError {
  if ('broken' in state) {
    return policyError(
      `The pause flag is there but cannot be used (${state.broken}), so writes count as paused. ` +
        'Only the operator can lift the pause. Reads still work.',
    );
  }
  const reason = state.reason === undefined ? '' : ` Reason: "${state.reason}".`;
  return policyError(
    `Writes are paused by the operator since ${state.since}.${reason} ` +
      'Only the operator can lift the pause. Reads still work.',
  );
}

/** Always on where a reader is supplied, which the composition root does. */
export const pauseGuard: WriteGuardFactory = ({ readPause }) =>
  readPause === undefined
    ? undefined
    : {
        id: 'pause',
        applies: () => true,
        check: () => {
          const state = readPause();
          return state === undefined ? undefined : refusal(state);
        },
      };
