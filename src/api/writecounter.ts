// File-backed WriteCountStore — the persistence half of the Q19 write-rate guard
// (core/writerate, docs/07 §23 WRATE-*). An append-only JSONL file, one
// `{"t":<epoch ms>,"c":"<policy cell>","n":<writes>}` per line, sharing the append/fold mechanics
// of api/jsonltail with the Q15 spend ledger (same O_APPEND, 0600, O_NOFOLLOW and rotation
// rules). A line is only a timestamp, a cell and a signed count — never a tool argument or an id.

import { createJsonlTailStore, isEpochMs, parseJsonObject } from './jsonltail.js';
import type { JsonlFs } from './jsonltail.js';
import { isWriteCell } from '../core/writerate.js';
import type { WriteCountEntry, WriteCountStore } from '../core/writerate.js';
import type { PolicyClass } from '../core/tooldef.js';

/** The largest count one line may carry; far above any real call (a thread has 25 posts). */
const MAX_LINE_UNITS = 1000;

/** Parse one line; `undefined` for anything that is not a well-formed entry. */
export function parseWriteCountLine(line: string): WriteCountEntry | undefined {
  const value = parseJsonObject(line);
  if (value === undefined) return undefined;
  const { t, c, n } = value;
  if (!isEpochMs(t)) return undefined;
  if (typeof c !== 'string' || !isWriteCell(c as PolicyClass)) return undefined;
  if (typeof n !== 'number' || !Number.isInteger(n)) return undefined;
  if (n === 0 || Math.abs(n) > MAX_LINE_UNITS) return undefined;
  return { at: t, cell: c as PolicyClass, n };
}

export function createFileWriteCountStore(path: string, fs?: JsonlFs): WriteCountStore {
  return createJsonlTailStore<WriteCountEntry>(
    path,
    {
      parse: parseWriteCountLine,
      format: (entry) => JSON.stringify({ t: entry.at, c: entry.cell, n: entry.n }),
    },
    fs,
  );
}
