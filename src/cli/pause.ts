// CLI `pause` and `resume` — the kill switch for writes (Q68, docs/07 PAUSE-*).
//
//   • `pause [--reason <text>]` sets the flag that every running server and `call` process
//     checks before each write. Already paused: the start time stays, and a new reason replaces
//     the old one. A flag that cannot be read is replaced by a good one.
//   • `resume` removes the flag, a damaged one included. Not paused: nothing to do.
//
// Neither reads the rest of the configuration, so a broken setting does not stand in the way.
// The output names the file, because a server with another ledger directory looks elsewhere.
// No X call. Exit code: 0, also when there was nothing to change; 1 on a bad argument or when
// the flag could not be written or removed.

import { cleanReason } from '../core/guards/pause.js';
import type { Pause, ReadPause } from '../core/guards/pause.js';
import type { Clock } from '../core/ports.js';

const PAUSE_USAGE = 'usage: x-mcp-ai pause [--reason <text>]';
const RESUME_USAGE = 'usage: x-mcp-ai resume';

/** Everything the two commands touch, injected. */
export interface PauseDeps {
  /** The flag file, for the output only. */
  readonly file: string;
  readonly read: ReadPause;
  readonly write: (pause: Pause) => void;
  /** `false` when there was no flag. */
  readonly remove: () => boolean;
  readonly clock: Clock;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function because(reason: string | undefined): string {
  return reason === undefined ? '' : ` Reason: "${reason}".`;
}

export function createPauseCli(deps: PauseDeps): (rest: readonly string[]) => number {
  return (rest) => {
    const [flag, text, ...extra] = rest;
    if (rest.length > 0 && (flag !== '--reason' || text === undefined || extra.length > 0)) {
      deps.stderr(`${PAUSE_USAGE} (quote a reason of several words). Nothing was changed.`);
      return 1;
    }
    const reason = cleanReason(text);
    const current = deps.read();
    const paused = current !== undefined && !('broken' in current) ? current : undefined;
    if (paused !== undefined && (reason === undefined || reason === paused.reason)) {
      deps.stdout(`Writes are already paused since ${paused.since}.${because(paused.reason)}`);
      deps.stdout(`Flag: ${deps.file}`);
      return 0;
    }
    const since = paused?.since ?? new Date(deps.clock.now()).toISOString();
    try {
      deps.write({ since, ...(reason !== undefined ? { reason } : {}) });
    } catch (error) {
      deps.stderr(`Could not write the pause flag: ${message(error)}`);
      deps.stderr(
        current === undefined
          ? 'Writes are NOT paused.'
          : 'The flag that was there is unchanged, so writes stay paused.',
      );
      return 1;
    }
    deps.stdout(
      paused === undefined
        ? `Writes are paused since ${since}.${because(reason)}`
        : `Writes were already paused since ${since}; the reason is updated.${because(reason)}`,
    );
    deps.stdout(`Flag: ${deps.file}`);
    deps.stdout('Lift it with: x-mcp-ai resume');
    return 0;
  };
}

export function createResumeCli(
  deps: Pick<PauseDeps, 'file' | 'remove' | 'stdout' | 'stderr'>,
): (rest: readonly string[]) => number {
  return (rest) => {
    if (rest.length > 0) {
      deps.stderr(`${RESUME_USAGE}. Nothing was changed.`);
      return 1;
    }
    try {
      deps.stdout(deps.remove() ? 'Writes are resumed.' : 'Writes were not paused.');
    } catch (error) {
      deps.stderr(`Could not remove the pause flag: ${message(error)}`);
      deps.stderr('Writes stay paused.');
      return 1;
    }
    deps.stdout(`Flag: ${deps.file}`);
    return 0;
  };
}
