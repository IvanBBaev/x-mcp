// File-backed WriteCountStore — the persistence half of the Q19 write-rate guard
// (core/writerate, docs/07 §23 WRATE-*). An append-only JSONL file, one
// `{"t":<epoch ms>,"c":"<policy cell>","n":1|-1}` per line, sharing the append/fold mechanics
// of api/jsonltail with the Q15 spend ledger (same O_APPEND, 0600, O_NOFOLLOW and rotation
// rules). A line is only a timestamp, a cell and a ±1 — never a tool argument or an id.

import { createJsonlTailStore, parseJsonObject } from './jsonltail.js';
import type { JsonlFs } from './jsonltail.js';
import { isWriteCell } from '../core/writerate.js';
import type { WriteCountEntry, WriteCountStore } from '../core/writerate.js';
import type { PolicyClass } from '../core/tooldef.js';

/** Parse one line; `undefined` for anything that is not a well-formed entry. */
export function parseWriteCountLine(line: string): WriteCountEntry | undefined {
  const value = parseJsonObject(line);
  if (value === undefined) return undefined;
  const { t, c, n } = value;
  if (typeof t !== 'number' || !Number.isFinite(t)) return undefined;
  if (typeof c !== 'string' || !isWriteCell(c as PolicyClass)) return undefined;
  if (n !== 1 && n !== -1) return undefined;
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
