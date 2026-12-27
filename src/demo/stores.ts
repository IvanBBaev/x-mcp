// Demo mode counts its caps in memory (Q73, docs/07 DEMO-7): the persisted daily and monthly
// budgets and the write limits refuse as they do in real mode, from zero at every start, and
// neither file is read or written.

import type { LedgerEntry, LedgerStore } from '../core/ledger.js';
import type { WriteCountEntry, WriteCountStore } from '../core/writerate.js';

function memoryStore<T>(): {
  readNew(): { readonly reset: boolean; readonly entries: readonly T[] };
  append(entry: T): void;
} {
  let fresh: T[] = [];
  return {
    readNew: () => {
      const entries = fresh;
      fresh = [];
      return { reset: false, entries };
    },
    append: (entry) => {
      fresh.push(entry);
    },
  };
}

export const createDemoLedgerStore = (): LedgerStore => memoryStore<LedgerEntry>();
export const createDemoWriteCountStore = (): WriteCountStore => memoryStore<WriteCountEntry>();
