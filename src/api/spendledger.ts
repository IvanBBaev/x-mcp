// File-backed LedgerStore — the persistence half of the Q15 spend ledger (core/ledger,
// docs/07 §21 LEDGER-*). An append-only JSONL file, one `{"t":<epoch ms>,"u":<usd>}` per line.
// The append/fold mechanics (O_APPEND, partial-line and rotation handling, 0600, O_NOFOLLOW)
// live in api/jsonltail, shared with the Q19 write-rate counter; this module is the codec.

import { createJsonlTailStore, parseJsonObject } from './jsonltail.js';
import type { JsonlFs } from './jsonltail.js';
import type { LedgerEntry, LedgerStore } from '../core/ledger.js';

/** The filesystem calls the store makes — injectable so tests can simulate failures. */
export type LedgerFs = JsonlFs;

/** Parse one line; `undefined` for anything that is not a well-formed entry. */
export function parseLedgerLine(line: string): LedgerEntry | undefined {
  const value = parseJsonObject(line);
  if (value === undefined) return undefined;
  const { t, u } = value;
  if (
    typeof t !== 'number' ||
    !Number.isFinite(t) ||
    typeof u !== 'number' ||
    !Number.isFinite(u)
  ) {
    return undefined;
  }
  return { at: t, usd: u };
}

export function createFileLedgerStore(path: string, fs?: LedgerFs): LedgerStore {
  return createJsonlTailStore<LedgerEntry>(
    path,
    {
      parse: parseLedgerLine,
      format: (entry) => JSON.stringify({ t: entry.at, u: entry.usd }),
    },
    fs,
  );
}
